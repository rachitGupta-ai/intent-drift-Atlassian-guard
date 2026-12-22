/**
 * Sanity tests for the override workflow (Req 12.1–12.9).
 *
 * The rules themselves are tested in `src/core/approvalRules.test.ts`, so these tests are about
 * the *seams*: that the service reaches the core's gate for both verbs, that nothing it resolves
 * from a dependency can turn a refusal into an acceptance, and that a settled override leaves
 * exactly the two traces Req 12.7 asks for — the persisted status and the `APPROVAL_OUTCOME`
 * Decision_Record.
 *
 * Three cases carry most of the weight, because they are the ones an attacker or a careless
 * refactor would reach for:
 *
 * - **self-approval**, which must fail even though the requester is the person in front of us and
 *   the request is otherwise perfectly valid;
 * - **agents**, in all four disguises — the three non-`HUMAN_UI` origins and a registered agent
 *   account arriving through the human UI;
 * - **unresolved authority**, where Jira did not answer. The interesting part is not that it
 *   fails, it is that it fails *rather than passing* a user who would have been an administrator
 *   had the read succeeded.
 *
 * Persistence is the real `createApprovalRepository` bound to the in-memory KVS double, because
 * the two behaviours this service leans on — expiry applied on every read, and a second
 * settlement refused — belong to the repository, and a hand-written fake would be free to get
 * them wrong in exactly the direction that matters. Jira, the Teamwork Graph, the subject
 * resolver, the audit store, and the write-back queue are fakes: nothing here touches a network.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_APPROVAL_EXPIRY_MS, MIN_JUSTIFICATION_LENGTH } from '../core/approvalRules';
import { defaultConfiguration } from '../core/config';
import { createDeadline, type Deadline } from '../core/deadline';
import type {
  AccountId,
  Actor,
  ActorOrigin,
  ApprovalRequest,
  DecisionRecord,
  DriftConfiguration,
  Verdict,
  VerdictAction,
} from '../core/types';

import type { JiraPermissions, JiraProjectAdmins, JiraResult } from '../adapters/jira/jiraClient';
import {
  createApprovalRepository,
  type ApprovalRepository,
} from '../adapters/storage/approvalRepository';
import {
  RECORD_NAMESPACE,
  createDecisionRecordRepository,
  type DecisionRecordRepository,
} from '../adapters/storage/decisionRecordRepository';
import { createInMemoryKvs, type InMemoryKvs } from '../adapters/storage/inMemoryKvs';
import { kvsKey } from '../adapters/storage/kvsRepository';
import type { ApprovalRecordInput, AuditAppendResult } from './auditStore';
import {
  EPOCH_INSTANT,
  createApprovalService,
  createApprovalSubjectResolver,
  fromProtectedArea,
  projectKeyOf,
  requestIdFor,
  unresolvedApprovalTeamReader,
  type ApprovalJiraReader,
  type ApprovalLogger,
  type ApprovalService,
  type ApprovalSubject,
  type ApprovalSubjectResolver,
  type ApprovalTeamMembership,
} from './approvalService';

const forgeKvs = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), delete: vi.fn(), query: vi.fn() }));
vi.mock('@forge/kvs', () => ({ kvs: forgeKvs, default: forgeKvs }));

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const WORK_ITEM = 'IDG-42';
const VERDICT_ID = 'v-1';
const REQUEST_ID = requestIdFor(VERDICT_ID);

const AUTHOR: AccountId = 'acct-author';
const OPERATOR: AccountId = 'acct-operator';
const REQUESTER: AccountId = 'acct-requester';
const LEAD: AccountId = 'acct-lead';
const PEER: AccountId = 'acct-peer';
const ADMIN: AccountId = 'acct-admin';
const AGENT: AccountId = 'acct-agent';

const AT = '2025-03-10T12:00:00.000Z';
const AT_MS = Date.parse(AT);
/** The configured window, so the boundary tests read off the same number the service stamps. */
const EXPIRY_MS = defaultConfiguration().approvalExpiryMs;

const at = (offsetMs: number): string => new Date(AT_MS + offsetMs).toISOString();

const JUSTIFICATION = 'the rollback plan is documented and the migration was reviewed';

const human = (accountId: AccountId): Actor => ({ accountId, origin: 'HUMAN_UI' });

const verdictOf = (overrides: Partial<Verdict> = {}): Verdict => ({
  id: VERDICT_ID,
  action: 'ASK',
  driftScore: 0.55,
  componentScores: {
    scope: { value: 0.6 },
    criteria: { value: 0.5 },
    blast: { value: 0.4 },
  },
  matchedRules: [],
  reasonCodes: [],
  decidingRule: 'THRESHOLD',
  contractVersion: 3,
  contractHash: 'a'.repeat(64),
  changeSetHash: 'b'.repeat(64),
  configVersion: 1,
  authorshipType: 'AGENT',
  preflight: false,
  coverageProvider: 'DETERMINISTIC',
  surface: 'PANEL',
  createdAt: AT,
  ...overrides,
});

const subjectOf = (overrides: Partial<ApprovalSubject> = {}): ApprovalSubject => ({
  verdict: verdictOf(),
  workItemKey: WORK_ITEM,
  author: AUTHOR,
  operator: OPERATOR,
  ...overrides,
});

const permissions = (over: Partial<JiraPermissions> = {}): JiraPermissions => ({
  workItemKey: WORK_ITEM,
  granted: {},
  canBrowse: true,
  canEdit: true,
  isProjectAdmin: false,
  ...over,
});

const jiraFailure = <T>(operation: string): JiraResult<T> => ({
  ok: false,
  failure: {
    kind: 'NO_PERMISSION',
    cause: 'HTTP',
    operation,
    status: 403,
    attempts: 1,
  },
});

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

interface Harness {
  /** Assigned once the fakes are closed over; mutable only because it is wired after `state`. */
  service: ApprovalService;
  readonly approvals: ApprovalRepository;
  readonly kvs: InMemoryKvs;
  /** Appended `APPROVAL_OUTCOME` records, in order (Req 12.7). */
  readonly records: ApprovalRecordInput[];
  /** Records handed to the write-back queue (Req 13.2). */
  readonly enqueued: DecisionRecord[];
  readonly calls: { permissions: number; admins: number; members: number };
  subject: ApprovalSubject | null;
  membership: ApprovalTeamMembership;
  permissionResult: JiraResult<JiraPermissions>;
  adminResult: JiraResult<JiraProjectAdmins>;
  cfg: DriftConfiguration;
}

/** Everything wired but nothing yet exercised. Overrides are set on the returned harness. */
const harness = (over: { readonly now?: string } = {}): Harness => {
  const kvs = createInMemoryKvs();
  const approvals = createApprovalRepository({ client: kvs.client, now: () => over.now ?? AT });
  const records: ApprovalRecordInput[] = [];
  const enqueued: DecisionRecord[] = [];
  const calls = { permissions: 0, admins: 0, members: 0 };

  const state: Harness = {
    service: undefined as unknown as ApprovalService,
    approvals,
    kvs,
    records,
    enqueued,
    calls,
    subject: subjectOf(),
    membership: { owningTeamMembers: [LEAD], impactedTeamMembers: [PEER], complete: true },
    permissionResult: { ok: true, data: permissions() },
    adminResult: {
      ok: true,
      data: { projectKey: 'IDG', roleName: 'Administrators', accountIds: [ADMIN], groupNames: [] },
    },
    cfg: { ...defaultConfiguration(), registeredAgentAccountIds: [AGENT] },
  };

  const jira: ApprovalJiraReader = {
    getPermissions: async () => {
      calls.permissions += 1;
      return state.permissionResult;
    },
    isProjectAdmin: async () => {
      const result = state.permissionResult;
      return result.ok ? { ok: true, data: result.data.isProjectAdmin } : jiraFailure('isProjectAdmin');
    },
    listProjectAdmins: async () => {
      calls.admins += 1;
      return state.adminResult;
    },
  };

  // The fakes close over `state`, and `state` is what the caller gets back — so a test that sets
  // `h.membership` changes what the next call reads. Returning a spread copy would not.
  state.service = createApprovalService({
    approvals,
    subjects: { forVerdict: async () => state.subject },
    teams: {
      teamMembers: async () => {
        calls.members += 1;
        return state.membership;
      },
    },
    jira,
    audit: {
      recordApprovalOutcome: async (input: ApprovalRecordInput): Promise<AuditAppendResult> => {
        records.push(input);
        const record: DecisionRecord = {
          id: `${input.approvalRequestId ?? input.verdictId}.approval`,
          kind: 'APPROVAL_OUTCOME',
          ...(input.workItemKey === undefined ? {} : { workItemKey: input.workItemKey }),
          approval: input.approval,
          writeBackState: input.writeBackState ?? 'WRITE_BACK_PENDING',
          actor: typeof input.actor === 'string' ? input.actor : input.actor.accountId,
          createdAt: input.createdAt ?? AT,
        };
        return { record, stored: true };
      },
    },
    writeBack: {
      enqueue: async (record) => {
        enqueued.push(record);
      },
    },
    config: () => state.cfg,
    now: () => AT,
    clock: () => 0,
    logger: { debug: () => undefined, warn: () => undefined },
  });

  return state;
};

/** A deadline over a frozen clock: pure, and never flaky. */
const live = (budgetMs = 10_000): Deadline => createDeadline(0, budgetMs, () => 0);

/** Raise the request the decision tests then act on. */
const raise = async (
  h: Harness,
  action: VerdictAction = 'ASK',
  subjectOver: Partial<ApprovalSubject> = {},
): Promise<ApprovalRequest> => {
  h.subject = subjectOf({ verdict: verdictOf({ action }), ...subjectOver });
  const result = await h.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
    deadline: live(),
    now: AT,
  });
  if (!result.ok) {
    throw new Error(`fixture request failed: ${result.failure}`);
  }
  return result.request;
};

let h: Harness;

beforeEach(() => {
  h = harness();
});

/* -------------------------------------------------------------------------- */
/* request (Req 12.1, 12.2, 12.9)                                             */
/* -------------------------------------------------------------------------- */

describe('request', () => {
  it('raises a PENDING request for an ASK Verdict with an expiry window (Req 12.1, 12.8)', async () => {
    const result = await h.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.request).toMatchObject({
      id: REQUEST_ID,
      verdictId: VERDICT_ID,
      requester: REQUESTER,
      status: 'PENDING',
      originalAction: 'ASK',
      fromProtectedArea: false,
      createdAt: AT,
      expiresAt: at(EXPIRY_MS),
    });
    expect(result.created).toBe(true);
    // Req 12.2: the pool is the two team members; the author, operator, and requester are out.
    expect(result.request.eligibleApprovers).toEqual([LEAD, PEER]);
    expect(result.eligibility.routedToProjectAdmins).toBe(false);
    // It is persisted, not just returned: the panel reads it back on the next render.
    await expect(h.approvals.get(REQUEST_ID, { now: AT })).resolves.toMatchObject({
      status: 'PENDING',
    });
  });

  it('raises a request for a BLOCK Verdict and keeps the original action (Req 12.1, 12.8)', async () => {
    h.subject = subjectOf({ verdict: verdictOf({ action: 'BLOCK' }) });

    const result = await h.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request.originalAction).toBe('BLOCK');
    expect(result.request.status).toBe('PENDING');
  });

  it('refuses a justification below the 20-character floor (Req 12.1)', async () => {
    const short = 'x'.repeat(MIN_JUSTIFICATION_LENGTH - 1);

    const result = await h.service.request(VERDICT_ID, human(REQUESTER), short, {
      deadline: live(),
      now: AT,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('JUSTIFICATION_TOO_SHORT');
    expect(result.justificationLength).toBe(MIN_JUSTIFICATION_LENGTH - 1);
    // Nothing reached storage, and nothing asked the graph or Jira about a request that was
    // refused on its own text.
    await expect(h.approvals.get(REQUEST_ID, { now: AT })).resolves.toBeNull();
    expect(h.calls.permissions).toBe(0);
    expect(h.calls.members).toBe(0);
  });

  it('refuses an ALLOW Verdict: there is nothing to override (Req 12.1)', async () => {
    h.subject = subjectOf({ verdict: verdictOf({ action: 'ALLOW' }) });

    const result = await h.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('NOT_OVERRIDABLE');
  });

  it('routes to the administrators when no team member is eligible (Req 12.9)', async () => {
    // The only "team member" is the author, who is excluded, so the team pool empties out.
    h.membership = { owningTeamMembers: [AUTHOR], impactedTeamMembers: [], complete: true };

    const result = await h.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.eligibility.routedToProjectAdmins).toBe(true);
    expect(result.request.eligibleApprovers).toEqual([ADMIN]);
    expect(result.eligibility.excluded).toContain(AUTHOR);
  });

  it('still raises the request when the administrator list is unreadable (Req 12.9)', async () => {
    // Jira exposes role actors only to an administrator, so an ordinary requester gets a denial.
    // "Unknown" must not read as "nobody": the request stands and an administrator can still act.
    h.membership = { owningTeamMembers: [], impactedTeamMembers: [], complete: true };
    h.adminResult = jiraFailure('listProjectAdmins');

    const result = await h.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.adminsUnresolved).toBe(true);
    expect(result.eligibility.routedToProjectAdmins).toBe(true);
    expect(result.request.eligibleApprovers).toEqual([]);
    expect(result.request.status).toBe('PENDING');
  });

  it('refuses when the requester may not read the Work_Item', async () => {
    h.permissionResult = { ok: true, data: permissions({ canBrowse: false }) };

    const result = await h.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('BROWSE_DENIED');
  });

  it('converges on a re-submitted identical request and refuses a divergent one (Req 12.1)', async () => {
    const first = await h.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });
    const again = await h.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });
    const other = await h.service.request(
      VERDICT_ID,
      human(LEAD),
      'a different reason entirely, stated at length',
      { deadline: live(), now: AT },
    );

    expect(first.ok && again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.created).toBe(false);

    expect(other.ok).toBe(false);
    if (other.ok) return;
    expect(other.failure).toBe('ALREADY_REQUESTED');
    expect(other.existing?.requester).toBe(REQUESTER);
  });
});

/* -------------------------------------------------------------------------- */
/* Self-approval and agents (Req 12.3, 12.4)                                  */
/* -------------------------------------------------------------------------- */

describe('independence gates', () => {
  it('rejects the requester approving their own override (Req 12.3)', async () => {
    await raise(h);

    const result = await h.service.approve(REQUEST_ID, human(REQUESTER), {
      deadline: live(),
      now: AT,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe('SELF_APPROVAL_REJECTED');
    expect(result.reasonCode).toBe('SELF_APPROVAL_REJECTED');
    // The request is untouched and no outcome was recorded.
    expect(result.request?.status).toBe('PENDING');
    expect(h.records).toHaveLength(0);
  });

  it('rejects the author and the Agent_Operator too (Req 12.3)', async () => {
    await raise(h);

    for (const accountId of [AUTHOR, OPERATOR]) {
      const result = await h.service.approve(REQUEST_ID, human(accountId), {
        deadline: live(),
        now: AT,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.rejection).toBe('SELF_APPROVAL_REJECTED');
    }
  });

  it('rejects self-approval even for an administrator who authored the change (Req 12.3)', async () => {
    await raise(h, 'BLOCK', { author: ADMIN });
    h.permissionResult = { ok: true, data: permissions({ isProjectAdmin: true }) };

    const result = await h.service.approve(REQUEST_ID, human(ADMIN), { deadline: live(), now: AT });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    // Authority does not buy independence: the author is the author.
    expect(result.rejection).toBe('SELF_APPROVAL_REJECTED');
  });

  it.each<ActorOrigin>(['ROVO_AGENT', 'ACTION', 'MCP'])(
    'rejects an approval arriving via %s (Req 12.4)',
    async (origin) => {
      await raise(h);

      const result = await h.service.approve(
        REQUEST_ID,
        { accountId: LEAD, origin },
        { deadline: live(), now: AT },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.rejection).toBe('AGENT_APPROVAL_REJECTED');
      expect(result.reasonCode).toBe('AGENT_APPROVAL_REJECTED');
      expect(h.records).toHaveLength(0);
    },
  );

  it('rejects a registered agent account arriving through the human UI (Req 12.4)', async () => {
    // The pool is widened to include the agent account, so the only thing refusing it is the
    // registered-agent check rather than a missing membership.
    await raise(h);
    h.membership = { owningTeamMembers: [AGENT, LEAD], impactedTeamMembers: [], complete: true };

    const result = await h.service.approve(REQUEST_ID, human(AGENT), { deadline: live(), now: AT });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe('AGENT_APPROVAL_REJECTED');
    expect(result.reasonCode).toBe('AGENT_APPROVAL_REJECTED');
  });

  it('rejects an agent origin for the reject verb as well (Req 12.4)', async () => {
    await raise(h);

    const result = await h.service.reject(
      REQUEST_ID,
      { accountId: LEAD, origin: 'MCP' },
      { deadline: live(), now: AT },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe('AGENT_APPROVAL_REJECTED');
  });

  it('keeps the agent account out of the eligible-approver pool (Req 12.2, 12.4)', async () => {
    h.membership = { owningTeamMembers: [AGENT, LEAD], impactedTeamMembers: [], complete: true };

    const result = await h.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request.eligibleApprovers).toEqual([LEAD]);
    expect(result.eligibility.excluded).toContain(AGENT);
  });
});

/* -------------------------------------------------------------------------- */
/* Authority (Req 12.5, 12.6)                                                 */
/* -------------------------------------------------------------------------- */

describe('authority', () => {
  it('settles an ASK override for a listed eligible approver (Req 12.2, 12.7)', async () => {
    await raise(h);

    const result = await h.service.approve(REQUEST_ID, human(PEER), { deadline: live(), now: AT });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request.status).toBe('APPROVED');
    expect(result.authority).toBe('ELIGIBLE_APPROVER');
    expect(result.outcome).toEqual({ approver: PEER, outcome: 'APPROVED', at: AT });
    await expect(h.approvals.get(REQUEST_ID, { now: AT })).resolves.toMatchObject({
      status: 'APPROVED',
    });
  });

  it('requires an owning-team member or administrator for a BLOCK (Req 12.5)', async () => {
    // PEER is on an impacted team and listed, which is enough for an ASK and not for a BLOCK.
    await raise(h, 'BLOCK');

    const refused = await h.service.approve(REQUEST_ID, human(PEER), { deadline: live(), now: AT });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.rejection).toBe('OWNING_TEAM_OR_ADMIN_REQUIRED');

    const allowed = await h.service.approve(REQUEST_ID, human(LEAD), { deadline: live(), now: AT });
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;
    expect(allowed.authority).toBe('OWNING_TEAM');
  });

  it('requires an administrator for a protected-area BLOCK (Req 12.6)', async () => {
    await raise(h, 'BLOCK', {
      verdict: verdictOf({
        action: 'BLOCK',
        decidingRule: 'PROTECTED_AREA',
        reasonCodes: ['PROTECTED_AREA'],
      }),
    });

    const refused = await h.service.approve(REQUEST_ID, human(LEAD), { deadline: live(), now: AT });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    // An owning-team member is not enough here, even though they could override a plain BLOCK.
    expect(refused.rejection).toBe('PROJECT_ADMIN_REQUIRED');

    h.permissionResult = { ok: true, data: permissions({ isProjectAdmin: true }) };
    const allowed = await h.service.approve(REQUEST_ID, human(ADMIN), {
      deadline: live(),
      now: AT,
    });
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;
    expect(allowed.authority).toBe('PROJECT_ADMIN');
  });

  it('refuses rather than passes when the permission read does not come back (Req 11.5, 12.6)', async () => {
    await raise(h, 'BLOCK', {
      verdict: verdictOf({
        action: 'BLOCK',
        decidingRule: 'PROTECTED_AREA',
        reasonCodes: ['PROTECTED_AREA'],
      }),
    });
    // ADMIN really is an administrator — Jira simply did not answer. The approval must not land
    // on the strength of the stored list that named them at request time.
    h.permissionResult = jiraFailure('getPermissions');

    const result = await h.service.approve(REQUEST_ID, human(ADMIN), { deadline: live(), now: AT });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe('PROJECT_ADMIN_REQUIRED');
    expect(result.authorityUnresolved).toBe(true);
    expect(result.request?.status).toBe('PENDING');
    expect(h.records).toHaveLength(0);
  });

  it('refuses when the subject cannot be resolved, so the self gate cannot be evaluated (Req 12.3)', async () => {
    await raise(h);
    h.subject = null;

    const result = await h.service.approve(REQUEST_ID, human(LEAD), { deadline: live(), now: AT });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe('SUBJECT_UNAVAILABLE');
    expect(result.authorityUnresolved).toBe(true);
  });

  it('refuses an unknown request id', async () => {
    const result = await h.service.approve('ar.missing', human(LEAD), {
      deadline: live(),
      now: AT,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe('REQUEST_NOT_FOUND');
  });
});

/* -------------------------------------------------------------------------- */
/* Decision_Records and write-back (Req 12.7, 13.2)                           */
/* -------------------------------------------------------------------------- */

describe('decision records', () => {
  it('appends an APPROVAL_OUTCOME record and enqueues write-back for an approval (Req 12.7)', async () => {
    await raise(h);

    const result = await h.service.approve(REQUEST_ID, human(LEAD), { deadline: live(), now: AT });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.recorded).toBe(true);
    expect(h.records).toHaveLength(1);
    expect(h.records[0]).toMatchObject({
      workItemKey: WORK_ITEM,
      verdictId: VERDICT_ID,
      approvalRequestId: REQUEST_ID,
      approval: { approver: LEAD, outcome: 'APPROVED', at: AT },
      writeBackState: 'WRITE_BACK_PENDING',
    });
    expect(result.writeBackEnqueued).toBe(true);
    expect(h.enqueued.map((record) => record.kind)).toEqual(['APPROVAL_OUTCOME']);
  });

  it('appends a record for a rejection too (Req 12.7)', async () => {
    await raise(h);

    const result = await h.service.reject(REQUEST_ID, human(LEAD), { deadline: live(), now: AT });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request.status).toBe('REJECTED');
    expect(h.records).toHaveLength(1);
    expect(h.records[0]?.approval).toEqual({ approver: LEAD, outcome: 'REJECTED', at: AT });
    expect(h.enqueued).toHaveLength(1);
  });

  it('keeps the settlement when the audit append fails, and says so (Req 12.7, 13.5)', async () => {
    await raise(h);
    const failing = createApprovalService({
      approvals: h.approvals,
      subjects: { forVerdict: async () => h.subject },
      teams: { teamMembers: async () => h.membership },
      jira: {
        getPermissions: async () => h.permissionResult,
        isProjectAdmin: async () => ({ ok: true, data: false }),
        listProjectAdmins: async () => h.adminResult,
      },
      audit: {
        recordApprovalOutcome: async () => {
          throw new Error('storage down');
        },
      },
      config: () => h.cfg,
      now: () => AT,
      clock: () => 0,
      logger: { debug: () => undefined, warn: () => undefined },
    });

    const result = await failing.approve(REQUEST_ID, human(LEAD), { deadline: live(), now: AT });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The override is settled and the hole in the trail is reported rather than swallowed.
    expect(result.recorded).toBe(false);
    expect(result.record).toBeUndefined();
    expect(result.request.status).toBe('APPROVED');
  });
});

/* -------------------------------------------------------------------------- */
/* Lifecycle: expiry and second settlements (Req 12.8)                        */
/* -------------------------------------------------------------------------- */

describe('lifecycle', () => {
  it('expires on the inclusive boundary and keeps the original Verdict (Req 12.8)', async () => {
    const request = await raise(h, 'BLOCK');
    expect(request.expiresAt).toBe(at(EXPIRY_MS));

    // One millisecond before: still live, and approvable.
    const justBefore = await h.service.approve(REQUEST_ID, human(LEAD), {
      deadline: live(),
      now: at(EXPIRY_MS - 1),
    });
    expect(justBefore.ok).toBe(true);
  });

  it('refuses a decision exactly at the expiry instant (Req 12.8)', async () => {
    await raise(h, 'BLOCK');

    const onBoundary = await h.service.approve(REQUEST_ID, human(LEAD), {
      deadline: live(),
      now: at(EXPIRY_MS),
    });

    expect(onBoundary.ok).toBe(false);
    if (onBoundary.ok) return;
    expect(onBoundary.rejection).toBe('REQUEST_EXPIRED');
    // Req 12.8: the Verdict the request was raised against is untouched by the lapse.
    const stored = await h.approvals.get(REQUEST_ID, { now: at(EXPIRY_MS) });
    expect(stored).toMatchObject({ status: 'EXPIRED', originalAction: 'BLOCK' });
    expect(h.records).toHaveLength(0);
  });

  it('persists EXPIRED for lapsed requests in a sweep and leaves live ones alone (Req 12.8)', async () => {
    await raise(h);

    const early = await h.service.expireDue(at(EXPIRY_MS - 1));
    expect(early).toMatchObject({ expired: 0, scanned: 1 });

    const sweep = await h.service.expireDue(at(EXPIRY_MS));
    expect(sweep.expired).toBe(1);

    // Persisted, not merely derived: the request is gone from the pending index now.
    await expect(h.approvals.pending({ now: EPOCH_INSTANT })).resolves.toEqual([]);
    await expect(h.approvals.get(REQUEST_ID, { now: AT })).resolves.toMatchObject({
      status: 'EXPIRED',
    });

    // Idempotent: a second sweep finds nothing left to write.
    await expect(h.service.expireDue(at(EXPIRY_MS))).resolves.toMatchObject({ expired: 0 });
  });

  it('refuses a second settlement of an already-settled request (Req 12.7)', async () => {
    await raise(h);

    const first = await h.service.approve(REQUEST_ID, human(LEAD), { deadline: live(), now: AT });
    expect(first.ok).toBe(true);

    const second = await h.service.reject(REQUEST_ID, human(PEER), { deadline: live(), now: AT });

    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.rejection).toBe('REQUEST_NOT_PENDING');
    // One decision, one record: the outcome cannot be rewritten by a later approver.
    expect(h.records).toHaveLength(1);
    await expect(h.approvals.get(REQUEST_ID, { now: AT })).resolves.toMatchObject({
      status: 'APPROVED',
    });
  });

  it('recomputes the approver pool for a stored request (Req 12.2)', async () => {
    const request = await raise(h);
    // Membership moved on since the request was raised.
    h.membership = { owningTeamMembers: [ADMIN], impactedTeamMembers: [], complete: true };

    const pool = await h.service.eligibleApprovers(request, human(LEAD), { deadline: live() });

    expect(pool.approvers).toEqual([ADMIN]);
    expect(pool.routedToProjectAdmins).toBe(false);
  });

  it('reports an empty pool routed to administrators when nothing resolves (Req 12.9)', async () => {
    const request = await raise(h);
    h.subject = null;

    const pool = await h.service.eligibleApprovers(request, human(LEAD), { deadline: live() });

    expect(pool).toEqual({ approvers: [], routedToProjectAdmins: true, excluded: [] });
  });
});

/* -------------------------------------------------------------------------- */
/* Derivations                                                                */
/* -------------------------------------------------------------------------- */

describe('derivations', () => {
  it('derives a stable request id and project key', () => {
    expect(requestIdFor(VERDICT_ID)).toBe('ar.v-1');
    expect(projectKeyOf(WORK_ITEM)).toBe('IDG');
    expect(projectKeyOf('not-a-key')).toBe('');
    expect(projectKeyOf(null)).toBe('');
  });

  it('reads a protected-area origin from either signal (Req 10.2, 12.6)', () => {
    expect(fromProtectedArea(verdictOf())).toBe(false);
    expect(fromProtectedArea(verdictOf({ decidingRule: 'PROTECTED_AREA' }))).toBe(true);
    // Floored by a later step, but the reason code still declares where it came from.
    expect(
      fromProtectedArea(
        verdictOf({ decidingRule: 'BLAST_RADIUS_FLOOR', reasonCodes: ['PROTECTED_AREA'] }),
      ),
    ).toBe(true);
  });

  it('stamps the window from the configuration, not from a default (Req 12.8)', async () => {
    h.cfg = { ...h.cfg, approvalExpiryMs: 60_000 };

    const result = await h.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request.expiresAt).toBe(at(60_000));
    expect(EXPIRY_MS).toBe(DEFAULT_APPROVAL_EXPIRY_MS);
  });
});

/* -------------------------------------------------------------------------- */
/* Subject resolution over the real Decision_Record trail (Req 12.3, 18.2)    */
/* -------------------------------------------------------------------------- */

/**
 * These are the tests the rest of the file could not write.
 *
 * Everything above binds a fake resolver, so it proves the service *reaches* the gate but says
 * nothing about whether anything in the app can answer the question the gate depends on. Until
 * `createApprovalSubjectResolver` existed, nothing could: `settle` had no way to learn who was
 * behind a Verdict id, so it refused every approval with `SUBJECT_UNAVAILABLE` and no override
 * could ever be granted.
 *
 * So the wiring here is real on both sides of the seam — the append-only Decision_Record
 * repository over the in-memory KVS, the real approval repository, the real resolver, and the
 * fail-safe team reader — and the question each test asks is whether an eligible approver can now
 * actually approve, and whether every refusal that mattered before still refuses.
 */

describe('subject resolution (Req 12.3, 18.2)', () => {
  const silent: ApprovalLogger = { debug: () => undefined, warn: () => undefined };

  interface Trail {
    readonly service: ApprovalService;
    readonly resolver: ApprovalSubjectResolver;
    readonly records: DecisionRecordRepository;
    readonly kvs: InMemoryKvs;
    readonly appended: ApprovalRecordInput[];
    readonly enqueued: DecisionRecord[];
  }

  /** The whole override path over real storage, with one VERDICT record already in the trail. */
  const trail = async (
    over: {
      readonly recordId?: string;
      readonly verdict?: Partial<Verdict>;
      readonly actor?: AccountId;
      readonly workItemKey?: string;
    } = {},
  ): Promise<Trail> => {
    const kvs = createInMemoryKvs();
    const records = createDecisionRecordRepository({ client: kvs.client, now: () => AT });
    const approvals = createApprovalRepository({ client: kvs.client, now: () => AT });
    const resolver = createApprovalSubjectResolver({ records, logger: silent });
    const appended: ApprovalRecordInput[] = [];
    const enqueued: DecisionRecord[] = [];

    await records.append({
      id: over.recordId ?? 'dr-1',
      kind: 'VERDICT',
      workItemKey: over.workItemKey ?? WORK_ITEM,
      verdict: verdictOf(over.verdict),
      // Whoever ran the check: the one identity the trail holds for a Verdict.
      actor: over.actor ?? AUTHOR,
      writeBackState: 'WRITE_BACK_PENDING',
      createdAt: AT,
    });

    const service = createApprovalService({
      approvals,
      subjects: resolver,
      // No membership read exists yet, so the pool falls to the administrators (Req 12.9).
      teams: unresolvedApprovalTeamReader,
      jira: {
        // Every caller browses, and every caller's own permission read says administrator — which
        // is what makes the self-approval test below meaningful: the author *is* an administrator
        // here and is still refused.
        getPermissions: async () => ({ ok: true, data: permissions({ isProjectAdmin: true }) }),
        isProjectAdmin: async () => ({ ok: true, data: true }),
        listProjectAdmins: async () => ({
          ok: true,
          data: {
            projectKey: 'IDG',
            roleName: 'Administrators',
            accountIds: [ADMIN],
            groupNames: [],
          },
        }),
      },
      audit: {
        recordApprovalOutcome: async (input): Promise<AuditAppendResult> => {
          appended.push(input);
          return {
            record: {
              id: `${input.approvalRequestId ?? input.verdictId}.approval`,
              kind: 'APPROVAL_OUTCOME',
              ...(input.workItemKey === undefined ? {} : { workItemKey: input.workItemKey }),
              approval: input.approval,
              writeBackState: 'WRITE_BACK_PENDING',
              actor: typeof input.actor === 'string' ? input.actor : input.actor.accountId,
              createdAt: input.createdAt ?? AT,
            },
            stored: true,
          };
        },
      },
      writeBack: {
        enqueue: async (record) => {
          enqueued.push(record);
        },
      },
      config: () => ({ ...defaultConfiguration(), registeredAgentAccountIds: [AGENT] }),
      now: () => AT,
      clock: () => 0,
      logger: silent,
    });

    return { service, resolver, records, kvs, appended, enqueued };
  };

  it('resolves the Verdict, the Work_Item, and the recorded identity from the Verdict id', async () => {
    const t = await trail({ verdict: { authorshipType: 'HUMAN' } });

    const subject = await t.resolver.forVerdict(VERDICT_ID, human(REQUESTER), live());

    expect(subject?.verdict.id).toBe(VERDICT_ID);
    expect(subject?.verdict.action).toBe('ASK');
    expect(subject?.workItemKey).toBe(WORK_ITEM);
    // A HUMAN Change_Set: the recorded identity is reported as the author.
    expect(subject?.author).toBe(AUTHOR);
    expect(subject?.operator).toBeNull();
    // Left to the service, so there is one reading of Req 12.6.
    expect(subject?.fromProtectedArea).toBeUndefined();
  });

  it('reports the recorded identity as the Agent_Operator for an agent change (Req 4.4, 17.2)', async () => {
    const t = await trail({ actor: OPERATOR, verdict: { authorshipType: 'AGENT' } });

    const subject = await t.resolver.forVerdict(VERDICT_ID, human(REQUESTER), live());

    expect(subject?.author).toBeNull();
    expect(subject?.operator).toBe(OPERATOR);
  });

  it('lets an eligible approver approve end to end (Req 12.2, 12.3, 12.7, 12.9)', async () => {
    const t = await trail();

    const raised = await t.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });

    expect(raised.ok).toBe(true);
    if (!raised.ok) return;
    // No team membership to read, so the request belongs to the administrators (Req 12.9), and
    // the service says the pool was computed without the graph.
    expect(raised.eligibility.routedToProjectAdmins).toBe(true);
    expect(raised.request.eligibleApprovers).toEqual([ADMIN]);
    expect(raised.membershipUnresolved).toBe(true);

    const decided = await t.service.approve(raised.request.id, human(ADMIN), {
      deadline: live(),
      now: AT,
    });

    expect(decided.ok).toBe(true);
    if (!decided.ok) return;
    expect(decided.request.status).toBe('APPROVED');
    expect(decided.outcome).toEqual({ approver: ADMIN, outcome: 'APPROVED', at: AT });
    // Req 12.7: the two traces a settled override leaves.
    expect(t.appended).toHaveLength(1);
    expect(t.appended[0]).toMatchObject({ verdictId: VERDICT_ID, workItemKey: WORK_ITEM });
    expect(t.enqueued.map((entry) => entry.kind)).toEqual(['APPROVAL_OUTCOME']);
  });

  it('still refuses the identity on the record, administrator or not (Req 12.3)', async () => {
    const t = await trail({ verdict: { authorshipType: 'HUMAN' } });
    const raised = await t.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) return;

    const decided = await t.service.approve(raised.request.id, human(AUTHOR), {
      deadline: live(),
      now: AT,
    });

    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.rejection).toBe('SELF_APPROVAL_REJECTED');
    expect(decided.reasonCode).toBe('SELF_APPROVAL_REJECTED');
    expect(t.appended).toEqual([]);
  });

  it('still refuses the Agent_Operator behind an agent change (Req 12.3)', async () => {
    const t = await trail({ actor: OPERATOR, verdict: { authorshipType: 'AGENT' } });
    const raised = await t.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) return;
    expect(raised.request.eligibleApprovers).toEqual([ADMIN]);

    const decided = await t.service.approve(raised.request.id, human(OPERATOR), {
      deadline: live(),
      now: AT,
    });

    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.rejection).toBe('SELF_APPROVAL_REJECTED');
  });

  it('still refuses an agent, through a resolvable subject (Req 12.4)', async () => {
    const t = await trail();
    const raised = await t.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) return;

    for (const origin of ['ROVO_AGENT', 'ACTION', 'MCP'] as ActorOrigin[]) {
      const decided = await t.service.approve(
        raised.request.id,
        { accountId: ADMIN, origin },
        { deadline: live(), now: AT },
      );
      expect(decided.ok).toBe(false);
      if (decided.ok) return;
      expect(decided.rejection).toBe('AGENT_APPROVAL_REJECTED');
    }

    // And a registered agent account arriving through the human UI.
    const asHuman = await t.service.approve(raised.request.id, human(AGENT), {
      deadline: live(),
      now: AT,
    });
    expect(asHuman.ok).toBe(false);
    if (asHuman.ok) return;
    expect(asHuman.rejection).toBe('AGENT_APPROVAL_REJECTED');
  });

  it('refuses a Verdict id no record carries (Req 12.3)', async () => {
    const t = await trail();

    expect(await t.resolver.forVerdict('v-absent', human(REQUESTER), live())).toBeNull();

    const raised = await t.service.request('v-absent', human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });

    expect(raised.ok).toBe(false);
    if (raised.ok) return;
    expect(raised.failure).toBe('VERDICT_NOT_FOUND');
  });

  it('refuses a Verdict id that is not a usable key segment rather than throwing', async () => {
    // Storable as a Verdict id, unusable as a key segment, so never indexed: a miss.
    const t = await trail({ recordId: 'dr-colon', verdict: { id: 'v:1' } });

    await expect(t.resolver.forVerdict('v:1', human(REQUESTER), live())).resolves.toBeNull();

    const raised = await t.service.request('v:1', human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });

    expect(raised.ok).toBe(false);
    if (raised.ok) return;
    // The service never gets as far as the resolver: the same id that cannot be an index segment
    // cannot be an Approval_Request id either, so the derived-id gate refuses first. Both are
    // refusals, which is the property that matters — nothing about an unusable id can approve.
    expect(raised.failure).toBe('INVALID_REQUEST_ID');
  });

  it('refuses a settlement whose subject has become unresolvable (Req 12.3)', async () => {
    const t = await trail();
    const raised = await t.service.request(VERDICT_ID, human(REQUESTER), JUSTIFICATION, {
      deadline: live(),
      now: AT,
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) return;

    // The index pointer survives; the record document it names does not. The repository skips a
    // dangling pointer rather than inventing a record, so the resolver answers null.
    await t.kvs.client.delete(kvsKey(RECORD_NAMESPACE, ['dr-1']));

    const decided = await t.service.approve(raised.request.id, human(ADMIN), {
      deadline: live(),
      now: AT,
    });

    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.rejection).toBe('SUBJECT_UNAVAILABLE');
    expect(decided.authorityUnresolved).toBe(true);
    expect(decided.request?.status).toBe('PENDING');
  });

  it('refuses a record whose stored Verdict disagrees with the pointer that found it', async () => {
    // A damaged index: the pointer answered, the payload is somebody else's Verdict. A miss is
    // acceptable here; a wrong subject would mean evaluating the self gate against the wrong
    // person, so the payload has the final say.
    const resolver = createApprovalSubjectResolver({
      records: {
        byVerdictId: async () => [
          {
            id: 'dr-other',
            kind: 'VERDICT',
            workItemKey: WORK_ITEM,
            verdict: verdictOf({ id: 'v-other' }),
            writeBackState: 'WRITE_BACK_PENDING',
            actor: AUTHOR,
            createdAt: AT,
          },
        ],
      },
      logger: silent,
    });

    expect(await resolver.forVerdict(VERDICT_ID, human(REQUESTER), live())).toBeNull();
  });

  it('refuses a blank Verdict id without reading storage', async () => {
    let reads = 0;
    const resolver = createApprovalSubjectResolver({
      records: {
        byVerdictId: async () => {
          reads += 1;
          return [];
        },
      },
      logger: silent,
    });

    expect(await resolver.forVerdict('   ', human(REQUESTER), live())).toBeNull();
    expect(reads).toBe(0);
  });

  it('reports no membership and nothing else, so the pool can only narrow (Req 12.9)', async () => {
    const membership = await unresolvedApprovalTeamReader.teamMembers(
      subjectOf(),
      human(REQUESTER),
      live(),
    );

    expect(membership).toEqual({ complete: false });
    expect(membership.owningTeamMembers ?? []).toEqual([]);
    expect(membership.impactedTeamMembers ?? []).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Task 19.2 coverage: admin routing, protected area, expiry, record contents */
/* -------------------------------------------------------------------------- */

describe('admin routing and protected areas (Req 12.6, 12.9)', () => {
  const protectedVerdict = (): Verdict =>
    verdictOf({
      action: 'BLOCK',
      decidingRule: 'PROTECTED_AREA',
      reasonCodes: ['PROTECTED_AREA'],
    });

  it('persists the protected-area origin and the original BLOCK on the request (Req 12.6, 12.8)', async () => {
    const request = await raise(h, 'BLOCK', { verdict: protectedVerdict() });

    expect(request).toMatchObject({ originalAction: 'BLOCK', fromProtectedArea: true });
    await expect(h.approvals.get(REQUEST_ID, { now: AT })).resolves.toMatchObject({
      originalAction: 'BLOCK',
      fromProtectedArea: true,
    });
  });

  it('lets a routed-to administrator settle a protected-area BLOCK (Req 12.6, 12.9)', async () => {
    // No team members at all, so the request is routed to the administrators.
    h.membership = { owningTeamMembers: [], impactedTeamMembers: [], complete: true };
    const request = await raise(h, 'BLOCK', { verdict: protectedVerdict() });
    expect(request.eligibleApprovers).toEqual([ADMIN]);

    h.permissionResult = { ok: true, data: permissions({ isProjectAdmin: true }) };
    const result = await h.service.approve(REQUEST_ID, human(ADMIN), { deadline: live(), now: AT });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.authority).toBe('PROJECT_ADMIN');
    expect(result.request.status).toBe('APPROVED');
  });

  it('applies the administrator requirement to the reject verb as well (Req 12.6)', async () => {
    await raise(h, 'BLOCK', { verdict: protectedVerdict() });

    const result = await h.service.reject(REQUEST_ID, human(LEAD), { deadline: live(), now: AT });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe('PROJECT_ADMIN_REQUIRED');
    expect(result.request?.status).toBe('PENDING');
    expect(h.records).toHaveLength(0);
    expect(h.enqueued).toHaveLength(0);
  });

  it('does not let a listed administrator approve without a live admin answer (Req 12.6)', async () => {
    // ADMIN is in the stored pool, but Jira says they are not an administrator right now.
    h.membership = { owningTeamMembers: [], impactedTeamMembers: [], complete: true };
    await raise(h, 'BLOCK', { verdict: protectedVerdict() });
    h.permissionResult = { ok: true, data: permissions({ isProjectAdmin: false }) };

    const result = await h.service.approve(REQUEST_ID, human(ADMIN), { deadline: live(), now: AT });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe('PROJECT_ADMIN_REQUIRED');
  });
});

describe('expiry keeps the original Verdict (Req 12.8)', () => {
  it('keeps the original action and protected-area flag through a sweep, with no record or write-back', async () => {
    await raise(h, 'BLOCK', {
      verdict: verdictOf({
        action: 'BLOCK',
        decidingRule: 'PROTECTED_AREA',
        reasonCodes: ['PROTECTED_AREA'],
      }),
    });

    const sweep = await h.service.expireDue(at(EXPIRY_MS + 1));

    expect(sweep.expired).toBe(1);
    await expect(h.approvals.get(REQUEST_ID, { now: at(EXPIRY_MS + 1) })).resolves.toMatchObject({
      status: 'EXPIRED',
      originalAction: 'BLOCK',
      fromProtectedArea: true,
    });
    // Nobody decided anything, so nothing is recorded or enqueued.
    expect(h.records).toHaveLength(0);
    expect(h.enqueued).toHaveLength(0);
  });

  it('refuses a reject on a lapsed request and leaves it EXPIRED (Req 12.8)', async () => {
    await raise(h, 'ASK');

    const result = await h.service.reject(REQUEST_ID, human(LEAD), {
      deadline: live(),
      now: at(EXPIRY_MS + 1),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection).toBe('REQUEST_EXPIRED');
    expect(result.request?.status).toBe('EXPIRED');
    expect(result.request?.originalAction).toBe('ASK');
    expect(h.records).toHaveLength(0);
  });
});

describe('Decision_Record contents (Req 12.7)', () => {
  it('records the approver as actor with the outcome, instant, and derived id', async () => {
    await raise(h, 'BLOCK');
    const decidedAt = at(1_000);

    const result = await h.service.approve(REQUEST_ID, human(LEAD), {
      deadline: live(),
      now: decidedAt,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.record).toMatchObject({
      id: `${REQUEST_ID}.approval`,
      kind: 'APPROVAL_OUTCOME',
      workItemKey: WORK_ITEM,
      actor: LEAD,
      createdAt: decidedAt,
      writeBackState: 'WRITE_BACK_PENDING',
      approval: { approver: LEAD, outcome: 'APPROVED', at: decidedAt },
    });
    // What was enqueued is exactly what was appended.
    expect(h.enqueued).toEqual([result.record]);
  });

  it('records a rejection with outcome REJECTED and the rejecting actor', async () => {
    await raise(h, 'ASK');

    const result = await h.service.reject(REQUEST_ID, human(PEER), { deadline: live(), now: AT });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.record).toMatchObject({
      kind: 'APPROVAL_OUTCOME',
      actor: PEER,
      approval: { approver: PEER, outcome: 'REJECTED', at: AT },
    });
  });

  it('writes no record when the decision is refused', async () => {
    await raise(h, 'BLOCK');

    const result = await h.service.approve(REQUEST_ID, human(PEER), { deadline: live(), now: AT });

    expect(result.ok).toBe(false);
    expect(h.records).toHaveLength(0);
    expect(h.enqueued).toHaveLength(0);
  });
});
