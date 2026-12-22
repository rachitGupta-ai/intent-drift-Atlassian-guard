/**
 * Sanity tests for the issue panel resolver (Req 3.4, 4.1, 4.2, 12.1, 15.1–15.4, 15.6).
 *
 * The resolver owns no rule, so these tests are about the seams it holds together: that each
 * definition reaches the service that owns the question, that the three refusal kinds stay
 * distinguishable, and that nothing a collaborator does — denying, throwing, or handing back
 * evidence — can turn into an action the resolver invented.
 *
 * Four cases carry the weight:
 *
 * - a **denied browse** arriving as `ContractAccessDeniedError`, which must read as a statement
 *   about the caller rather than as an empty panel or a generic error (Req 15.6);
 * - a **thrown service**, which must produce no action at all — the fail-safe property that
 *   matters most, because the alternative to an error here is a fabricated ALLOW (Req 11.5);
 * - **withheld records**, where the trail answered with fewer rows than it scanned and the panel
 *   must say so (Req 15.6, 18.4);
 * - **secrets in free text**, which reach the panel from a pull-request title and an override
 *   justification and must not leave it.
 *
 * Every collaborator is a fake: no network, no KVS, no LLM. The one real collaborator is the
 * explanation generator, bound with no LLM client, because its deterministic template is pure and
 * a hand-written fake would be free to produce words the real one never would.
 */

import { describe, expect, it, vi } from 'vitest';

import { defaultConfiguration } from '../../core/config';
import { REDACTION_PREFIX } from '../../core/redact';
import type {
  Actor,
  ApprovalRequest,
  CompletenessCategory,
  CompletenessEntry,
  DecisionRecord,
  DriftConfiguration,
  IntentContract,
  PullRequestRef,
  Verdict,
} from '../../core/types';

import type { JiraPullRequestLink, JiraResult } from '../../adapters/jira/jiraClient';
import {
  createInMemoryPathToAllowStore,
  type PathToAllowStore,
} from '../../adapters/storage/pathToAllowStore';
import type { PathToAllow } from '../../core/counterfactual';
import type {
  ApprovalDecisionResult,
  ApprovalRequestResult,
} from '../../services/approvalService';
import { requestIdFor } from '../../services/approvalService';
import type { AuditQueryResult } from '../../services/auditStore';
import { createExplanationGenerator } from '../../services/explanationGenerator';
import {
  AgentMutationRejectedError,
  ContractAccessDeniedError,
  type ContractResult,
} from '../../services/intentContractBuilder';
import type { VerdictOutcome } from '../../services/verdictService';

import {
  PANEL_DEFINITION_KEYS,
  createPanelHandlers,
  createPanelResolver,
  type PanelApprovalReader,
  type PanelApprovalService,
  type PanelAuditStore,
  type PanelContractSource,
  type PanelData,
  type PanelHandlers,
  type PanelRequest,
  type PanelResolverDeps,
  type PanelVerdictService,
} from './resolver';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const WORK_ITEM = 'IDG-42';
const ISSUE_ID = '10042';
const VIEWER = 'acct-viewer';
const AUTHOR = 'acct-author';
const AT = '2025-03-10T12:00:00.000Z';

/** A github token shape the built-in patterns remove; recognisable in an assertion. */
const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123';

const CFG: DriftConfiguration = defaultConfiguration();

const RETRIEVED: CompletenessEntry = { state: 'RETRIEVED', reason: null };

const categories = (
  overrides: Partial<Record<CompletenessCategory, CompletenessEntry>> = {},
): Record<CompletenessCategory, CompletenessEntry> => ({
  WORK_ITEM: RETRIEVED,
  PARENT_EPIC: RETRIEVED,
  CONFLUENCE_PAGES: RETRIEVED,
  LINKED_WORK_ITEMS: RETRIEVED,
  GOALS: RETRIEVED,
  TEAM_OWNERSHIP: RETRIEVED,
  DEPENDENCIES: RETRIEVED,
  ...overrides,
});

const contractOf = (overrides: Partial<IntentContract> = {}): IntentContract => ({
  workItemKey: WORK_ITEM,
  version: 3,
  contentHash: 'a'.repeat(64),
  status: 'OK',
  intentSources: [
    {
      ref: `jira:${WORK_ITEM}`,
      category: 'WORK_ITEM',
      title: 'Add rate limiting to the public API',
      retrievedAt: AT,
    },
  ],
  acceptanceCriteria: [
    { id: 'ac-1', text: 'Requests above the limit return 429', sourceRef: `jira:${WORK_ITEM}` },
  ],
  declaredAreas: [{ kind: 'PATH_GLOB', value: 'src/api/**', sourceRef: `jira:${WORK_ITEM}` }],
  dependencies: [],
  goals: [],
  priorDecisionRecordIds: [],
  contextCompleteness: { categories: categories(), partial: false },
  assembledAt: AT,
  ...overrides,
});

const contractResultOf = (overrides: Partial<ContractResult> = {}): ContractResult => ({
  contract: contractOf(),
  provenance: 'REUSED',
  contentHash: 'a'.repeat(64),
  version: 3,
  previousVersion: 2,
  markers: {},
  hashVerified: true,
  ...overrides,
});

const verdictOf = (overrides: Partial<Verdict> = {}): Verdict => ({
  id: 'v-1',
  action: 'ASK',
  driftScore: 0.52,
  componentScores: {
    scope: { value: 0.7 },
    criteria: { value: 0.4 },
    blast: { value: 0.3 },
  },
  matchedRules: [],
  reasonCodes: [],
  decidingRule: 'THRESHOLD',
  contractVersion: 3,
  contractHash: 'a'.repeat(64),
  changeSetHash: 'b'.repeat(64),
  configVersion: CFG.version,
  authorshipType: 'AGENT',
  preflight: false,
  coverageProvider: 'DETERMINISTIC',
  surface: 'PANEL',
  createdAt: AT,
  ...overrides,
});

const recordOf = (verdict: Verdict, overrides: Partial<DecisionRecord> = {}): DecisionRecord => ({
  id: `rec.${verdict.id}`,
  kind: 'VERDICT',
  workItemKey: WORK_ITEM,
  verdict,
  writeBackState: 'DONE',
  actor: AUTHOR,
  createdAt: verdict.createdAt,
  ...overrides,
});

const approvalOf = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  id: requestIdFor('v-1'),
  verdictId: 'v-1',
  requester: VIEWER,
  justification: 'the rollback plan is documented and the migration was reviewed',
  eligibleApprovers: ['acct-lead'],
  status: 'PENDING',
  originalAction: 'ASK',
  fromProtectedArea: false,
  createdAt: AT,
  expiresAt: '2025-03-11T12:00:00.000Z',
  ...overrides,
});

const explanations = createExplanationGenerator({});

const outcomeOf = (overrides: Partial<VerdictOutcome> = {}): VerdictOutcome => {
  const verdict = overrides.verdict ?? verdictOf();
  const contract = overrides.contract === undefined ? contractOf() : overrides.contract;

  return {
    verdict,
    explanation: explanations.explain(verdict, contract ?? contractOf(), CFG),
    changeSet: {
      changeSetHash: 'b'.repeat(64),
      workItemKey: WORK_ITEM,
      changedPaths: ['src/api/limiter.ts', 'infra/deploy.yaml'],
      diffSummary: 'adds a token-bucket limiter',
      commitMessages: [],
      authorshipType: 'AGENT',
      agentOperator: VIEWER,
      source: 'PULL_REQUEST',
      ...overrides.changeSet,
    },
    contract,
    contractProvenance: 'REUSED',
    // In-memory evidence, with `detail` the panel must not echo back (Req 22.3).
    components: {
      scope: { value: 0.7, detail: { unmatchedPaths: ['infra/deploy.yaml'] } },
      criteria: { value: 0.4 },
      blast: { value: 0.3 },
    },
    changedPathsCompleteness: { state: 'RETRIEVED', reason: null },
    record: recordOf(verdict),
    persisted: true,
    writeBackQueued: true,
    budgetExceeded: false,
    engineError: false,
    elapsedMs: 120,
    ...overrides,
  };
};

const queryResultOf = (
  records: readonly DecisionRecord[],
  overrides: Partial<AuditQueryResult> = {},
): AuditQueryResult => ({
  scope: {},
  records,
  scanned: records.length,
  permissions: {
    readableWorkItems: 1,
    deniedWorkItems: 0,
    undeterminedWorkItems: 0,
    withheldRecords: 0,
    unattributedRecords: 0,
    ...overrides.permissions,
  },
  ...overrides,
});

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

interface Harness {
  readonly handlers: PanelHandlers;
  readonly contracts: {
    getOrAssemble: ReturnType<typeof vi.fn>;
    refresh: ReturnType<typeof vi.fn>;
  };
  readonly verdicts: {
    evaluatePullRequest: ReturnType<typeof vi.fn>;
    evaluatePreflight: ReturnType<typeof vi.fn>;
  };
  readonly approvals: {
    request: ReturnType<typeof vi.fn>;
    eligibleApprovers: ReturnType<typeof vi.fn>;
    approve: ReturnType<typeof vi.fn>;
    reject: ReturnType<typeof vi.fn>;
  };
  readonly approvalRequests: { byVerdict: ReturnType<typeof vi.fn> };
  readonly audit: { query: ReturnType<typeof vi.fn> };
  readonly pullRequests: { getLinkedPullRequests: ReturnType<typeof vi.fn> };
  readonly warnings: string[];
}

const harness = (overrides: Partial<PanelResolverDeps> = {}): Harness => {
  const contracts = {
    getOrAssemble: vi.fn(async () => contractResultOf()),
    refresh: vi.fn(async () => contractResultOf({ provenance: 'CREATED', version: 4 })),
  };

  const verdicts = {
    evaluatePullRequest: vi.fn(async () => outcomeOf()),
    evaluatePreflight: vi.fn(async () =>
      outcomeOf({ verdict: verdictOf({ id: 'v-pre', preflight: true }) }),
    ),
  };

  const approvals = {
    request: vi.fn(
      async (): Promise<ApprovalRequestResult> => ({
        ok: true,
        request: approvalOf(),
        eligibility: {
          approvers: ['acct-lead'],
          routedToProjectAdmins: false,
          excluded: [AUTHOR],
        },
        created: true,
        adminsUnresolved: false,
        membershipUnresolved: false,
      }),
    ),
    eligibleApprovers: vi.fn(async () => ({
      approvers: ['acct-lead', VIEWER],
      routedToProjectAdmins: false,
      excluded: [AUTHOR],
    })),
    approve: vi.fn(
      async (): Promise<ApprovalDecisionResult> => ({
        ok: true,
        request: approvalOf({ status: 'APPROVED' }),
        outcome: { approver: VIEWER, outcome: 'APPROVED', at: AT },
        authority: 'OWNING_TEAM',
        record: recordOf(verdictOf(), { id: 'rec.approval', kind: 'APPROVAL_OUTCOME' }),
        recorded: true,
        writeBackEnqueued: true,
      }),
    ),
    reject: vi.fn(
      async (): Promise<ApprovalDecisionResult> => ({
        ok: true,
        request: approvalOf({ status: 'REJECTED' }),
        outcome: { approver: VIEWER, outcome: 'REJECTED', at: AT },
        authority: 'PROJECT_ADMIN',
        recorded: true,
        writeBackEnqueued: false,
      }),
    ),
  };

  const approvalRequests = { byVerdict: vi.fn(async () => null) };
  const audit = { query: vi.fn(async () => queryResultOf([])) };
  const pullRequests = {
    getLinkedPullRequests: vi.fn(
      async (): Promise<JiraResult<readonly JiraPullRequestLink[]>> => ({ ok: true, data: [] }),
    ),
  };

  const warnings: string[] = [];

  const handlers = createPanelHandlers({
    contracts: contracts as unknown as PanelContractSource,
    verdicts: verdicts as unknown as PanelVerdictService,
    explanations,
    approvals: approvals as unknown as PanelApprovalService,
    approvalRequests: approvalRequests as unknown as PanelApprovalReader,
    audit: audit as unknown as PanelAuditStore,
    pullRequests,
    config: () => CFG,
    now: () => AT,
    clock: () => 1_000,
    logger: { warn: (event) => void warnings.push(event) },
    ...overrides,
  });

  return {
    handlers,
    contracts,
    verdicts,
    approvals,
    approvalRequests,
    audit,
    pullRequests,
    warnings,
  };
};

const panelRequest = <P>(payload: P): PanelRequest<P> => ({
  payload,
  context: { accountId: VIEWER, extension: { issue: { key: WORK_ITEM, id: ISSUE_ID } } },
});

const PR: PullRequestRef = {
  provider: 'bitbucket',
  repository: 'acme/api',
  id: '77',
  url: 'https://bitbucket.org/acme/api/pull-requests/77',
};

/** Every string in a response, so an assertion can look for what must not be anywhere in it. */
const serialized = (value: unknown): string => JSON.stringify(value);

/* -------------------------------------------------------------------------- */
/* getPanelData (Req 15.1, 15.2, 15.3, 15.6)                                  */
/* -------------------------------------------------------------------------- */

describe('getPanelData', () => {
  it('returns the contract, the verdict rows, and the approval pool', async () => {
    const verdict = verdictOf();
    const h = harness();
    h.audit.query.mockResolvedValue(queryResultOf([recordOf(verdict)]));
    h.approvalRequests.byVerdict.mockResolvedValue(approvalOf());

    const response = await h.handlers.getPanelData(panelRequest({}));

    expect(response.ok).toBe(true);
    const data = response as { ok: true } & PanelData;

    expect(data.workItemKey).toBe(WORK_ITEM);
    expect(data.contract.version).toBe(3);
    expect(data.contract.acceptanceCriteria).toHaveLength(1);
    expect(data.contract.declaredAreas[0]?.value).toBe('src/api/**');
    expect(data.contract.completeness.partial).toBe(false);
    expect(data.contract.completeness.warning).toBeNull();

    expect(data.verdicts).toHaveLength(1);
    const row = data.verdicts[0];
    expect(row?.verdictId).toBe('v-1');
    expect(row?.action).toBe('ASK');
    expect(row?.componentScores.scope.value).toBe(0.7);
    expect(row?.explanation?.template).toContain('ASK');
    expect(row?.explanationMatchesContractVersion).toBe(true);

    // Req 15.3: the viewer is in the recomputed pool, so the UI may offer the controls.
    expect(row?.approval?.status).toBe('PENDING');
    expect(row?.approval?.viewerInApproverPool).toBe(true);
    expect(row?.approval?.eligibilityResolved).toBe(true);

    expect(data.history.recordsWithheld).toBe(false);
    expect(data.configFallback).toBe(false);
    expect(h.audit.query).toHaveBeenCalledWith(
      expect.objectContaining({ workItemKey: WORK_ITEM }),
      { accountId: VIEWER, origin: 'HUMAN_UI' } satisfies Actor,
    );
  });

  it('surfaces the partial-context warning when a category was not retrieved (Req 3.4)', async () => {
    const h = harness();
    h.contracts.getOrAssemble.mockResolvedValue(
      contractResultOf({
        contract: contractOf({
          contextCompleteness: {
            categories: categories({
              CONFLUENCE_PAGES: { state: 'POSSIBLY_OMITTED', reason: 'MISSING_SCOPE' },
            }),
            partial: true,
          },
        }),
      }),
    );

    const response = (await h.handlers.getPanelData(panelRequest({}))) as { ok: true } & PanelData;

    expect(response.ok).toBe(true);
    expect(response.contract.completeness.partial).toBe(true);
    expect(response.contract.completeness.omitted).toEqual([
      { category: 'CONFLUENCE_PAGES', reason: 'MISSING_SCOPE' },
    ]);
    expect(response.contract.completeness.warning).toContain('Partial context');
  });

  it('reports withheld records rather than a silently short list (Req 15.6, 18.4)', async () => {
    const readable = recordOf(verdictOf());
    const h = harness();
    h.audit.query.mockResolvedValue(
      queryResultOf([readable], {
        scanned: 9,
        permissions: {
          readableWorkItems: 1,
          deniedWorkItems: 2,
          undeterminedWorkItems: 1,
          withheldRecords: 6,
          unattributedRecords: 2,
        },
      }),
    );

    const response = (await h.handlers.getPanelData(panelRequest({}))) as { ok: true } & PanelData;

    expect(response.history).toMatchObject({
      scanned: 9,
      readable: 1,
      rendered: 1,
      withheldRecords: 6,
      deniedWorkItems: 2,
      undeterminedWorkItems: 1,
      unattributedRecords: 2,
      recordsWithheld: true,
      loaded: true,
    });
  });

  it('denies, rather than empties, when the viewer may not browse the work item (Req 15.6)', async () => {
    const h = harness();
    h.contracts.getOrAssemble.mockRejectedValue(
      new ContractAccessDeniedError(WORK_ITEM, 'BROWSE_DENIED'),
    );

    const response = await h.handlers.getPanelData(panelRequest({}));

    expect(response).toMatchObject({
      ok: false,
      outcome: 'DENIED',
      denial: 'BROWSE_DENIED',
      workItemKey: WORK_ITEM,
    });
    expect(serialized(response)).not.toContain('ALLOW');
    // A denied browse is a statement about the caller, so no history was read for them.
    expect(h.audit.query).not.toHaveBeenCalled();
  });

  it('fails without a verdict when the trail throws, and renders the contract it has', async () => {
    const h = harness();
    h.audit.query.mockRejectedValue(new Error('kvs exploded with token ' + SECRET));

    const response = (await h.handlers.getPanelData(panelRequest({}))) as { ok: true } & PanelData;

    expect(response.ok).toBe(true);
    expect(response.verdicts).toEqual([]);
    expect(response.history.loaded).toBe(false);
    expect(serialized(response)).not.toContain(SECRET);
    expect(h.warnings).toContain('panel.history.failed');
  });

  it('stops rendering rows when the panel budget is spent, and says so (Req 11.1)', async () => {
    // The trail read answers, and spends the whole budget doing it.
    let nowMs = 0;
    const h = harness({ clock: () => nowMs });
    h.audit.query.mockImplementation(async () => {
      nowMs = CFG.panelBudgetMs + 1;
      return queryResultOf([recordOf(verdictOf())]);
    });

    const response = (await h.handlers.getPanelData(panelRequest({}))) as { ok: true } & PanelData;

    expect(response.ok).toBe(true);
    expect(response.contract.version).toBe(3);
    expect(response.verdicts).toEqual([]);
    expect(response.history.truncated).toBe(true);
    expect(response.budget.exceeded).toBe(true);
    expect(response.budget.remainingMs).toBe(0);
  });

  it('rejects an invocation with no viewer and one with no work item key', async () => {
    const h = harness();

    await expect(
      h.handlers.getPanelData({ payload: {}, context: { extension: { issue: { key: WORK_ITEM } } } }),
    ).resolves.toMatchObject({ ok: false, outcome: 'FAILED', failure: 'VIEWER_UNRESOLVED' });

    await expect(
      h.handlers.getPanelData({ payload: {}, context: { accountId: VIEWER } }),
    ).resolves.toMatchObject({
      ok: false,
      outcome: 'FAILED',
      failure: 'INVALID_INPUT',
      fields: ['workItemKey'],
    });
  });
});

/* -------------------------------------------------------------------------- */
/* refreshContract (Req 2.4, 2.5, 15.4)                                       */
/* -------------------------------------------------------------------------- */

describe('refreshContract', () => {
  it('returns the amended contract', async () => {
    const h = harness();

    const response = await h.handlers.refreshContract(panelRequest({}));

    expect(response).toMatchObject({ ok: true, amended: true });
    expect(h.contracts.refresh).toHaveBeenCalledWith(
      WORK_ITEM,
      { accountId: VIEWER, origin: 'HUMAN_UI' },
      expect.objectContaining({ budgetMs: CFG.panelBudgetMs }),
    );
  });

  it('surfaces a missing edit permission as denied (Req 15.4)', async () => {
    const h = harness();
    h.contracts.refresh.mockRejectedValue(
      new ContractAccessDeniedError(WORK_ITEM, 'EDIT_DENIED'),
    );

    await expect(h.handlers.refreshContract(panelRequest({}))).resolves.toMatchObject({
      ok: false,
      outcome: 'DENIED',
      denial: 'EDIT_DENIED',
    });
  });

  it('surfaces a rejected agent mutation as denied, with its reason code (Req 2.5)', async () => {
    const h = harness();
    h.contracts.refresh.mockRejectedValue(
      new AgentMutationRejectedError(WORK_ITEM, 'ROVO_AGENT', true, 'rec.1'),
    );

    await expect(h.handlers.refreshContract(panelRequest({}))).resolves.toMatchObject({
      ok: false,
      outcome: 'DENIED',
      denial: 'AGENT_MUTATION_REJECTED',
      reasonCode: 'AGENT_CONTRACT_MUTATION_REJECTED',
    });
  });
});

/* -------------------------------------------------------------------------- */
/* listLinkedPullRequests (Req 4.1)                                           */
/* -------------------------------------------------------------------------- */

describe('listLinkedPullRequests', () => {
  it('lists pull requests with their paths, and redacts a secret in the title', async () => {
    const h = harness();
    h.pullRequests.getLinkedPullRequests.mockResolvedValue({
      ok: true,
      data: [
        {
          ref: PR,
          title: `rotate the deploy key ${SECRET}`,
          status: 'OPEN',
          lastUpdate: AT,
          changedPaths: ['src/api/limiter.ts'],
        },
      ],
    } satisfies JiraResult<readonly JiraPullRequestLink[]>);

    const response = await h.handlers.listLinkedPullRequests(panelRequest({}));

    expect(response).toMatchObject({ ok: true, issueId: ISSUE_ID, omitted: false });
    const body = serialized(response);
    expect(body).not.toContain(SECRET);
    expect(body).toContain(REDACTION_PREFIX);
    expect(h.pullRequests.getLinkedPullRequests).toHaveBeenCalledWith(
      ISSUE_ID,
      expect.objectContaining({ budgetMs: CFG.panelBudgetMs }),
    );
  });

  it('reports an unreadable dev-info response as an omission, not an empty list (Req 3.2)', async () => {
    const h = harness();
    h.pullRequests.getLinkedPullRequests.mockResolvedValue({
      ok: false,
      failure: {
        kind: 'MISSING_SCOPE',
        cause: 'CLIENT',
        operation: 'getLinkedPullRequests',
        status: null,
        attempts: 0,
      },
    } satisfies JiraResult<readonly JiraPullRequestLink[]>);

    await expect(h.handlers.listLinkedPullRequests(panelRequest({}))).resolves.toMatchObject({
      ok: true,
      pullRequests: [],
      omitted: true,
      omissionReason: 'MISSING_SCOPE',
    });
  });

  it('reports UNAVAILABLE when no pull-request reader is wired', async () => {
    const h = harness({ pullRequests: null });

    await expect(h.handlers.listLinkedPullRequests(panelRequest({}))).resolves.toMatchObject({
      ok: false,
      outcome: 'FAILED',
      failure: 'UNAVAILABLE',
    });
  });
});

/* -------------------------------------------------------------------------- */
/* scorePullRequest (Req 4.1, 4.2, 11.1, 15.2)                                */
/* -------------------------------------------------------------------------- */

describe('scorePullRequest', () => {
  it('scores a pull request on the panel budget and returns the verdict and explanation', async () => {
    const h = harness();

    const response = await h.handlers.scorePullRequest(
      panelRequest({ pullRequest: PR, changedPaths: 'src/api/limiter.ts, infra/deploy.yaml' }),
    );

    expect(response).toMatchObject({ ok: true, action: 'ASK', source: 'PULL_REQUEST' });
    const scored = response as { ok: true; explanation: { template: string } };
    expect(scored.explanation.template.length).toBeGreaterThan(0);

    const [ref, extra, actor, surface, instant, options] =
      h.verdicts.evaluatePullRequest.mock.calls[0] ?? [];
    expect(ref).toEqual(PR);
    expect(extra).toMatchObject({
      workItemKey: WORK_ITEM,
      issueId: ISSUE_ID,
      changedPaths: 'src/api/limiter.ts, infra/deploy.yaml',
    });
    expect(actor).toEqual({ accountId: VIEWER, origin: 'HUMAN_UI' });
    expect(surface).toBe('PANEL');
    expect(instant).toBe(AT);
    expect(options).toMatchObject({ startMs: 1_000, cfg: CFG });
    expect(h.verdicts.evaluatePreflight).not.toHaveBeenCalled();
  });

  it('takes the preflight path with caller-supplied paths when no pull request is named (Req 4.2)', async () => {
    const h = harness();

    const response = await h.handlers.scorePullRequest(
      panelRequest({
        changedPaths: ['src/api/limiter.ts', 'infra/deploy.yaml'],
        diffSummary: 'plan: add a token-bucket limiter',
      }),
    );

    expect(response).toMatchObject({ ok: true });
    expect(h.verdicts.evaluatePullRequest).not.toHaveBeenCalled();

    const [request, actor, surface] = h.verdicts.evaluatePreflight.mock.calls[0] ?? [];
    expect(request).toEqual({
      workItemKey: WORK_ITEM,
      changedPaths: ['src/api/limiter.ts', 'infra/deploy.yaml'],
      changeSummary: 'plan: add a token-bucket limiter',
    });
    expect(actor).toEqual({ accountId: VIEWER, origin: 'HUMAN_UI' });
    expect(surface).toBe('PANEL');
  });

  it('returns the recorded breakdown, never the in-memory component evidence (Req 22.3)', async () => {
    const h = harness();

    const response = await h.handlers.scorePullRequest(panelRequest({ pullRequest: PR }));
    const body = serialized(response);

    expect(response).toMatchObject({ ok: true });
    expect(body).not.toContain('detail');
    expect(body).not.toContain('unmatchedPaths');
  });

  it('produces no action when the scoring service throws (Req 11.5)', async () => {
    const h = harness();
    h.verdicts.evaluatePullRequest.mockRejectedValue(
      new Error(`provider refused with key ${SECRET}`),
    );

    const response = await h.handlers.scorePullRequest(panelRequest({ pullRequest: PR }));

    expect(response).toMatchObject({
      ok: false,
      outcome: 'FAILED',
      failure: 'ENGINE_ERROR',
    });
    const body = serialized(response);
    expect(body).not.toContain('ALLOW');
    // No Verdict was produced, so the response carries neither an action nor a score.
    expect(body).not.toContain('"action"');
    expect(body).not.toContain('"verdict"');
    expect(body).not.toContain('"driftScore"');
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain('provider refused');
    expect(h.warnings).toContain('panel.score.failed');
  });

  it('surfaces a denied browse from the scoring path as denied, not as a verdict', async () => {
    const h = harness();
    h.verdicts.evaluatePullRequest.mockRejectedValue(
      new ContractAccessDeniedError(WORK_ITEM, 'BROWSE_DENIED'),
    );

    const response = await h.handlers.scorePullRequest(panelRequest({ pullRequest: PR }));

    expect(response).toMatchObject({ ok: false, outcome: 'DENIED', denial: 'BROWSE_DENIED' });
    expect(serialized(response)).not.toContain('ALLOW');
  });

  it('rejects a malformed pull request rather than quietly scoring a preflight', async () => {
    const h = harness();

    await expect(
      h.handlers.scorePullRequest(
        panelRequest({ pullRequest: { provider: 'bitbucket' } as PullRequestRef }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      outcome: 'FAILED',
      failure: 'INVALID_INPUT',
      fields: ['pullRequest'],
    });
    expect(h.verdicts.evaluatePreflight).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* The override flow (Req 12.1-12.7, 15.3)                                    */
/* -------------------------------------------------------------------------- */

describe('the override flow', () => {
  it('requests and then approves an override, with HUMAN_UI origin throughout', async () => {
    const h = harness();

    const requested = await h.handlers.requestApproval(
      panelRequest({
        verdictId: 'v-1',
        justification: 'the rollback plan is documented and the migration was reviewed',
      }),
    );

    expect(requested).toMatchObject({ ok: true, created: true });
    expect(h.approvals.request).toHaveBeenCalledWith(
      'v-1',
      { accountId: VIEWER, origin: 'HUMAN_UI' },
      'the rollback plan is documented and the migration was reviewed',
      expect.objectContaining({ now: AT, cfg: CFG }),
    );

    const approved = await h.handlers.approve(panelRequest({ verdictId: 'v-1' }));

    expect(approved).toMatchObject({
      ok: true,
      outcome: 'APPROVED',
      approver: VIEWER,
      authority: 'OWNING_TEAM',
      recorded: true,
    });
    // The request id is derived from the verdict id, so a double-submitted form converges.
    expect(h.approvals.approve).toHaveBeenCalledWith(
      requestIdFor('v-1'),
      { accountId: VIEWER, origin: 'HUMAN_UI' },
      expect.objectContaining({ now: AT }),
    );
  });

  it('passes a workflow refusal through as REFUSED, not as a fault (Req 12.3)', async () => {
    const h = harness();
    h.approvals.approve.mockResolvedValue({
      ok: false,
      rejection: 'SELF_APPROVAL_REJECTED',
      reasonCode: 'SELF_APPROVAL_REJECTED',
      message: 'An override cannot be approved by the person whose change was scored.',
      request: approvalOf(),
    } satisfies ApprovalDecisionResult);

    await expect(
      h.handlers.approve(panelRequest({ requestId: requestIdFor('v-1') })),
    ).resolves.toMatchObject({
      ok: false,
      outcome: 'REFUSED',
      refusal: 'SELF_APPROVAL_REJECTED',
      reasonCode: 'SELF_APPROVAL_REJECTED',
    });
  });

  it('routes resolveApproval to the verb the payload names, and rejects any other value', async () => {
    const h = harness();

    await expect(
      h.handlers.resolveApproval(panelRequest({ verdictId: 'v-1', decision: 'REJECT' })),
    ).resolves.toMatchObject({ ok: true, outcome: 'REJECTED' });
    expect(h.approvals.reject).toHaveBeenCalledTimes(1);
    expect(h.approvals.approve).not.toHaveBeenCalled();

    await expect(
      h.handlers.resolveApproval(
        panelRequest({ verdictId: 'v-1', decision: 'MAYBE' as 'APPROVE' }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      outcome: 'FAILED',
      failure: 'INVALID_INPUT',
      fields: ['decision'],
    });
  });

  it('refuses an approval decision that names neither a request nor a verdict', async () => {
    const h = harness();

    await expect(h.handlers.approve(panelRequest({}))).resolves.toMatchObject({
      ok: false,
      outcome: 'FAILED',
      failure: 'INVALID_INPUT',
      fields: ['requestId'],
    });
    expect(h.approvals.approve).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* Redaction and the Forge binding                                            */
/* -------------------------------------------------------------------------- */

describe('the panel response boundary', () => {
  it('carries no secret out of a justification a human typed (Req 22.5)', async () => {
    const h = harness();
    h.audit.query.mockResolvedValue(queryResultOf([recordOf(verdictOf())]));
    h.approvalRequests.byVerdict.mockResolvedValue(
      approvalOf({ justification: `we need the hotfix; use token ${SECRET} to verify` }),
    );

    const response = await h.handlers.getPanelData(panelRequest({}));
    const body = serialized(response);

    expect(response.ok).toBe(true);
    expect(body).not.toContain(SECRET);
    // Not even a prefix of it: a partially echoed token is still a leaked token.
    expect(body).not.toContain(SECRET.slice(0, 12));
    expect(body).toContain(REDACTION_PREFIX);
  });

  it('exposes exactly the definition keys it declares, so the manifest wiring cannot drift', () => {
    const h = harness();

    expect(Object.keys(h.handlers).sort()).toEqual([...PANEL_DEFINITION_KEYS].sort());
  });

  it('wires every definition key through @forge/resolver', async () => {
    const definitions = createPanelResolver({
      contracts: {
        getOrAssemble: async () => contractResultOf(),
        refresh: async () => contractResultOf(),
      },
      verdicts: {
        evaluatePullRequest: async () => outcomeOf(),
        evaluatePreflight: async () => outcomeOf(),
      },
      explanations,
      approvals: {
        request: async () => ({ ok: false, failure: 'VERDICT_NOT_FOUND', message: 'no' }),
        eligibleApprovers: async () => ({
          approvers: [],
          routedToProjectAdmins: false,
          excluded: [],
        }),
        approve: async () => ({ ok: false, rejection: 'NOT_FOUND', message: 'no' }),
        reject: async () => ({ ok: false, rejection: 'NOT_FOUND', message: 'no' }),
      } as unknown as PanelApprovalService,
      approvalRequests: { byVerdict: async () => null },
      audit: { query: async () => queryResultOf([]) },
      config: () => CFG,
      now: () => AT,
      clock: () => 1_000,
      logger: { warn: () => undefined },
    });

    const invoked = await definitions(
      {
        call: { functionKey: 'getPanelData', payload: {} },
        context: { extension: { issue: { key: WORK_ITEM, id: ISSUE_ID } } },
      },
      { principal: { accountId: VIEWER } },
    );

    expect(invoked).toMatchObject({ ok: true, workItemKey: WORK_ITEM });
  });
});

/* -------------------------------------------------------------------------- */
/* Task 24.3 additions: approve visibility and scoring without paths          */
/* (Req 15.3, 15.4, 15.6)                                                     */
/* -------------------------------------------------------------------------- */

describe('approve control visibility (Req 15.3)', () => {
  const loadRow = async (h: Harness) => {
    h.audit.query.mockResolvedValue(queryResultOf([recordOf(verdictOf())]));
    const response = (await h.handlers.getPanelData(panelRequest({}))) as { ok: true } & PanelData;

    expect(response.ok).toBe(true);

    return response.verdicts[0]?.approval;
  };

  it('does not mark the viewer eligible when they are outside the recomputed pool', async () => {
    const h = harness();
    h.approvalRequests.byVerdict.mockResolvedValue(approvalOf());
    h.approvals.eligibleApprovers.mockResolvedValue({
      approvers: ['acct-lead'],
      routedToProjectAdmins: false,
      excluded: [AUTHOR],
    });

    const approval = await loadRow(h);

    expect(approval?.status).toBe('PENDING');
    expect(approval?.eligibilityResolved).toBe(true);
    expect(approval?.viewerInApproverPool).toBe(false);
    expect(approval?.approvers).toEqual(['acct-lead']);
  });

  it('does not mark the original author eligible even when listed as excluded', async () => {
    const h = harness();
    h.approvalRequests.byVerdict.mockResolvedValue(approvalOf({ requester: AUTHOR }));
    h.approvals.eligibleApprovers.mockResolvedValue({
      approvers: ['acct-lead'],
      routedToProjectAdmins: false,
      excluded: [VIEWER],
    });

    const approval = await loadRow(h);

    expect(approval?.viewerInApproverPool).toBe(false);
    expect(approval?.excluded).toContain(VIEWER);
  });

  it('does not recompute the pool for a settled request, so no controls are offered', async () => {
    const h = harness();
    h.approvalRequests.byVerdict.mockResolvedValue(approvalOf({ status: 'APPROVED' }));

    const approval = await loadRow(h);

    expect(approval?.status).toBe('APPROVED');
    expect(approval?.viewerInApproverPool).toBe(false);
    expect(approval?.eligibilityResolved).toBe(false);
    expect(h.approvals.eligibleApprovers).not.toHaveBeenCalled();
  });

  it('reports an unresolved pool, not an empty one, when eligibility cannot be recomputed', async () => {
    const h = harness();
    h.approvalRequests.byVerdict.mockResolvedValue(approvalOf());
    h.approvals.eligibleApprovers.mockRejectedValue(new Error('membership read failed ' + SECRET));

    const approval = await loadRow(h);

    expect(approval?.status).toBe('PENDING');
    expect(approval?.eligibilityResolved).toBe(false);
    expect(approval?.viewerInApproverPool).toBe(false);
    expect(h.warnings).toContain('panel.approval.eligibility.failed');
  });

  it('flags a team pool that fell back to project administrators (Req 12.9)', async () => {
    const h = harness();
    h.approvalRequests.byVerdict.mockResolvedValue(approvalOf());
    h.approvals.eligibleApprovers.mockResolvedValue({
      approvers: [VIEWER],
      routedToProjectAdmins: true,
      excluded: [],
    });

    const approval = await loadRow(h);

    expect(approval?.routedToProjectAdmins).toBe(true);
    expect(approval?.viewerInApproverPool).toBe(true);
  });

  it('returns no approval view when the verdict has no override request', async () => {
    const h = harness();

    const approval = await loadRow(h);

    expect(approval).toBeNull();
    expect(h.approvals.eligibleApprovers).not.toHaveBeenCalled();
  });
});

describe('permission-scoped loading (Req 15.6)', () => {
  it('denies, with the caller-specific reason, when permission could not be established', async () => {
    const h = harness();
    h.contracts.getOrAssemble.mockRejectedValue(
      new ContractAccessDeniedError(WORK_ITEM, 'PERMISSION_UNDETERMINED'),
    );

    await expect(h.handlers.getPanelData(panelRequest({}))).resolves.toMatchObject({
      ok: false,
      outcome: 'DENIED',
      denial: 'PERMISSION_UNDETERMINED',
    });
    expect(h.audit.query).not.toHaveBeenCalled();
  });

  it('reads the contract as the viewer with a human origin', async () => {
    const h = harness();

    await h.handlers.getPanelData(panelRequest({}));

    expect(h.contracts.getOrAssemble).toHaveBeenCalledWith(
      WORK_ITEM,
      { accountId: VIEWER, origin: 'HUMAN_UI' },
      expect.anything(),
    );
  });
});

describe('refreshContract without edit permission (Req 15.4)', () => {
  it('does not return a contract or claim an amendment when edit is denied', async () => {
    const h = harness();
    h.contracts.refresh.mockRejectedValue(new ContractAccessDeniedError(WORK_ITEM, 'EDIT_DENIED'));

    const response = await h.handlers.refreshContract(panelRequest({}));

    expect(response).toMatchObject({ ok: false, outcome: 'DENIED', denial: 'EDIT_DENIED' });
    expect(serialized(response)).not.toContain('"contract"');
    expect(serialized(response)).not.toContain('"amended"');
    expect(h.warnings).not.toContain('panel.refresh.failed');
  });

  it('rejects a refresh with no viewer before calling the builder', async () => {
    const h = harness();

    await expect(
      h.handlers.refreshContract({
        payload: {},
        context: { extension: { issue: { key: WORK_ITEM } } },
      }),
    ).resolves.toMatchObject({ ok: false, outcome: 'FAILED', failure: 'VIEWER_UNRESOLVED' });
    expect(h.contracts.refresh).not.toHaveBeenCalled();
  });
});

describe('scorePullRequest with and without paths (Req 4.1, 4.2)', () => {
  it('scores a named pull request without pasted paths, leaving ingestion to read them', async () => {
    const h = harness();

    const response = await h.handlers.scorePullRequest(panelRequest({ pullRequest: PR }));

    expect(response).toMatchObject({ ok: true, source: 'PULL_REQUEST' });
    const [ref, extra] = h.verdicts.evaluatePullRequest.mock.calls[0] ?? [];
    expect(ref).toEqual(PR);
    expect(extra).not.toHaveProperty('changedPaths');
    expect(extra).not.toHaveProperty('diffSummary');
    expect(h.verdicts.evaluatePreflight).not.toHaveBeenCalled();
  });

  it('takes the preflight path with no paths at all when nothing is named or pasted', async () => {
    const h = harness();

    const response = await h.handlers.scorePullRequest(panelRequest({}));

    expect(response).toMatchObject({ ok: true });
    const [request, , surface] = h.verdicts.evaluatePreflight.mock.calls[0] ?? [];
    expect(request).toEqual({ workItemKey: WORK_ITEM });
    expect(request).not.toHaveProperty('changedPaths');
    expect(surface).toBe('PANEL');
    expect(h.verdicts.evaluatePullRequest).not.toHaveBeenCalled();
  });

  it('forwards a pasted path list and diff summary alongside a named pull request', async () => {
    const h = harness();

    await h.handlers.scorePullRequest(
      panelRequest({
        pullRequest: PR,
        changedPaths: 'src/api/limiter.ts\ninfra/deploy.yaml',
        diffSummary: 'adds a token-bucket limiter',
      }),
    );

    const [, extra] = h.verdicts.evaluatePullRequest.mock.calls[0] ?? [];
    expect(extra).toMatchObject({
      changedPaths: 'src/api/limiter.ts\ninfra/deploy.yaml',
      diffSummary: 'adds a token-bucket limiter',
    });
  });

  it('forces the preflight path when preflight is set, even with a pull request named', async () => {
    const h = harness();

    await h.handlers.scorePullRequest(
      panelRequest({ pullRequest: PR, preflight: true, changedPaths: ['src/api/limiter.ts'] }),
    );

    expect(h.verdicts.evaluatePullRequest).not.toHaveBeenCalled();
    expect(h.verdicts.evaluatePreflight).toHaveBeenCalledTimes(1);
  });
});

/* -------------------------------------------------------------------------- */
/* Path_To_Allow (Req 25.16)                                                  */
/* -------------------------------------------------------------------------- */
describe('Path_To_Allow on the panel (Req 25.16)', () => {
  const alternatives: PathToAllow = {
    status: 'ALTERNATIVES',
    held: ['criteria', 'blast'],
    truncatedCandidates: false,
    alternatives: [
      {
        removedPaths: ['infra/deploy.yaml'],
        remainingPathCount: 1,
        driftScore: 0.2,
        action: 'ALLOW',
        reachesAllow: true,
        decidingRule: 'THRESHOLD',
      },
    ],
  };
  const noPath: PathToAllow = {
    status: 'NO_PATH_TO_ALLOW',
    held: ['criteria', 'blast'],
    decidingRule: 'BLAST_RADIUS',
    reasonCodes: ['BLAST_RADIUS_UNAVAILABLE'],
  };
  const stored = async (
    result: PathToAllow,
    verdictId = 'v-1',
  ): Promise<ReturnType<typeof createInMemoryPathToAllowStore>> => {
    const store = createInMemoryPathToAllowStore();
    await store.put({
      verdictId,
      workItemKey: WORK_ITEM,
      result: result as never,
      computedAt: AT,
    });
    return store;
  };
  const rowFor = async (
    verdict: Verdict,
    pathToAllow: Pick<PathToAllowStore, 'get'> | null | undefined,
  ) => {
    const h = harness(pathToAllow === undefined ? {} : { pathToAllow });
    h.audit.query.mockResolvedValue(queryResultOf([recordOf(verdict)]));
    const response = await h.handlers.getPanelData(panelRequest({}));
    return (response as { ok: true } & PanelData).verdicts[0];
  };

  it('shows the stored alternatives, with the held components, on an ASK row', async () => {
    const row = await rowFor(verdictOf({ action: 'ASK' }), await stored(alternatives));

    expect(row?.pathToAllow).toMatchObject({
      status: 'ALTERNATIVES',
      held: ['criteria', 'blast'],
    });
  });

  it('shows "no path to ALLOW" with the deciding rule', async () => {
    const row = await rowFor(verdictOf({ action: 'BLOCK' }), await stored(noPath));

    expect(row?.pathToAllow).toMatchObject({
      status: 'NO_PATH_TO_ALLOW',
      decidingRule: 'BLAST_RADIUS',
    });
  });

  it('says not available when nothing is stored, or when no store is wired', async () => {
    const empty = await rowFor(verdictOf({ action: 'ASK' }), createInMemoryPathToAllowStore());
    const unwired = await rowFor(verdictOf({ action: 'ASK' }), undefined);

    expect(empty?.pathToAllow?.status).toBe('NOT_AVAILABLE');
    expect(unwired?.pathToAllow?.status).toBe('NOT_AVAILABLE');
  });

  it('keeps the row, and logs a category only, when the store read fails', async () => {
    const failing = {
      get: vi.fn(async () => {
        throw new Error('kvs down: token=abc');
      }),
    };
    const h = harness({ pathToAllow: failing });
    h.audit.query.mockResolvedValue(queryResultOf([recordOf(verdictOf({ action: 'BLOCK' }))]));

    const response = await h.handlers.getPanelData(panelRequest({}));
    const row = (response as { ok: true } & PanelData).verdicts[0];

    expect(row?.action).toBe('BLOCK');
    expect(row?.pathToAllow?.status).toBe('NOT_AVAILABLE');
    expect(h.warnings).toContain('panel.pathToAllow.failed');
    expect(JSON.stringify(response)).not.toContain('token=abc');
  });

  it('is null for ALLOW and never reads the store', async () => {
    const store = await stored(alternatives);
    const get = vi.spyOn(store, 'get');

    const row = await rowFor(verdictOf({ action: 'ALLOW' }), store);

    expect(row?.pathToAllow).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it('returns the Path_To_Allow computed with a fresh scoring run', async () => {
    const h = harness();
    h.verdicts.evaluatePreflight.mockResolvedValue(
      outcomeOf({ verdict: verdictOf({ action: 'BLOCK' }), pathToAllow: alternatives }),
    );

    const response = await h.handlers.scorePullRequest(
      panelRequest({ changedPaths: ['src/api/limiter.ts', 'infra/deploy.yaml'] }),
    );

    expect(response).toMatchObject({
      ok: true,
      action: 'BLOCK',
      pathToAllow: { status: 'ALTERNATIVES', held: ['criteria', 'blast'] },
    });
  });

  it('is null in a fresh scoring result for ALLOW', async () => {
    const h = harness();
    h.verdicts.evaluatePreflight.mockResolvedValue(
      outcomeOf({ verdict: verdictOf({ action: 'ALLOW' }) }),
    );

    const response = await h.handlers.scorePullRequest(panelRequest({}));

    expect(response).toMatchObject({ ok: true, action: 'ALLOW', pathToAllow: null });
  });
});
