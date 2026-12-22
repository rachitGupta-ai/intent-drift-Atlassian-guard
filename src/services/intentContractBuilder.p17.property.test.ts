/**
 * Property 17: Agent cannot mutate contracts (Req 2.5).
 *
 * Design statement: *for any* create/amend/delete contract request originating from the Rovo
 * agent, an action, or the MCP server, the request is rejected with
 * `AGENT_CONTRACT_MUTATION_REJECTED` and no new version is stored.
 * **Validates: Requirements 2.5**
 *
 * The builder has exactly one mutating entry point, `refresh` (the design's amend path). There is
 * no `create` and no `delete`, because a contract is only ever assembled from sources and the
 * repository exposes no delete (Req 2.2); a structural check pins that, so a create or delete
 * added later has to come with its own guard and its own case here.
 *
 * What the property fixes, whatever else is true of the request:
 *
 * - the call is rejected with an {@link AgentMutationRejectedError} carrying
 *   `AGENT_CONTRACT_MUTATION_REJECTED` and the offending origin;
 * - the stored lineage is byte-for-byte what it was — nothing saved, nothing cached — even when the
 *   sources have moved so that an honest assembly *would* have produced a new version, and even
 *   when the actor would pass an edit-permission check;
 * - exactly one `AGENT_MUTATION_REJECTED` Decision_Record is appended, to the *real* audit store
 *   over the *real* Decision_Record repository, attributed to the agent's account and the work
 *   item, with nothing to write back;
 * - the sources and permissions are never consulted, so the refusal cannot depend on what Jira
 *   would have said;
 * - an audit store that fails does not turn the refusal into a mutation.
 *
 * A converse check keeps the rejection from being vacuous: the same request from `HUMAN_UI` with
 * edit permission does create the next version.
 */

import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { contentHash } from '../core/contractHash';
import { nextVersion } from '../core/contractVersion';
import { createDeadline, type Deadline } from '../core/deadline';
import {
  ACTOR_ORIGINS,
  type Actor,
  type ActorOrigin,
  type IntentContract,
} from '../core/types';
import type { JiraResult, JiraWorkItem } from '../adapters/jira/jiraClient';
import type { ContractSourceMarkers, StoredContract } from '../adapters/storage/contractRepository';
import {
  createDecisionRecordRepository,
  type DecisionRecordRepository,
} from '../adapters/storage/decisionRecordRepository';
import { createInMemoryKvs, type InMemoryKvs } from '../adapters/storage/inMemoryKvs';
import { createAuditStore, type AuditStore } from './auditStore';

import {
  AgentMutationRejectedError,
  createIntentContractBuilder,
  type ContractMutationAuditor,
  type ContractPermissionReader,
  type ContractVersionStore,
} from './intentContractBuilder';

vi.mock('@forge/kvs', () => {
  const forgeKvs = { get: vi.fn(), set: vi.fn(), delete: vi.fn(), query: vi.fn() };
  return { kvs: forgeKvs, default: forgeKvs };
});

// Feature: intent-drift-guard, Property 17: Agent cannot mutate contracts

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const SITE = 'https://example.atlassian.net';
const INSTANT = '2026-03-10T12:00:00.000Z';
const EARLIER = '2026-03-09T08:30:00.000Z';
const LATER = '2026-03-11T09:00:00.000Z';

const deadline = (): Deadline => createDeadline(0, 20_000, () => 0);

const AGENT_ORIGINS = ACTOR_ORIGINS.filter(
  (origin): origin is Exclude<ActorOrigin, 'HUMAN_UI'> => origin !== 'HUMAN_UI',
);

/** A minimal work item whose description is the only intent it carries. */
const workItem = (key: string, criterion: string, updated: string): JiraWorkItem => ({
  id: '10001',
  key,
  projectKey: key.split('-')[0] ?? '',
  issueTypeName: 'Story',
  self: `${SITE}/rest/api/3/issue/${key}`,
  browseUrl: `${SITE}/browse/${key}`,
  summary: key,
  description: `## Acceptance criteria\n- ${criterion}`,
  acceptanceCriteriaText: [],
  components: [],
  parent: null,
  issueLinks: [],
  updated,
  intentSources: [
    { ref: `${SITE}/browse/${key}`, category: 'WORK_ITEM', title: key, retrievedAt: INSTANT },
  ],
  retrievedAt: INSTANT,
});

/** An append-only version store over the real `nextVersion`, counting every write it receives. */
const versionStore = (): {
  readonly store: ContractVersionStore;
  readonly lineage: (workItemKey: string) => IntentContract[];
  readonly writes: { saves: number; caches: number };
} => {
  const lineages = new Map<string, IntentContract[]>();
  const writes = { saves: 0, caches: 0 };
  const lineage = (key: string): IntentContract[] => lineages.get(key) ?? [];

  const storedOf = (contract: IntentContract): StoredContract => ({
    contract,
    version: contract.version,
    hashVerified: contract.contentHash === contentHash(contract),
    contentHash: contentHash(contract),
  });

  return {
    lineage,
    writes,
    store: {
      get: async (key, version) => {
        const found = lineage(key).find((contract) => contract.version === version);
        return found === undefined ? null : storedOf(found);
      },
      save: async (assembled, options = {}) => {
        writes.saves += 1;
        const versions = lineage(assembled.workItemKey);
        const decision = nextVersion(
          versions[versions.length - 1] ?? null,
          assembled,
          options.amendedBy ?? null,
        );
        if (!decision.created) {
          return { ...decision, stored: false };
        }
        lineages.set(assembled.workItemKey, [...versions, decision.contract]);
        return { ...decision, stored: true };
      },
      // A cache that never hits: every call assembles, so a would-be new version is always on offer.
      cached: async (_key: string, _markers: ContractSourceMarkers) => null,
      cache: async () => {
        writes.caches += 1;
      },
    },
  };
};

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

let kvs: InMemoryKvs;
let repository: DecisionRecordRepository;
let audit: AuditStore;

/** A new empty audit trail: the real store over the real repository over an in-memory KVS. */
const freshAudit = (): void => {
  kvs = createInMemoryKvs();
  repository = createDecisionRecordRepository({ client: kvs.client, now: () => INSTANT });
  audit = createAuditStore({
    records: repository,
    permissions: { canBrowse: async () => ({ ok: true, data: true }) },
    now: () => INSTANT,
    clock: () => 0,
  });
};

beforeEach(freshAudit);

interface Harness {
  readonly builder: ReturnType<typeof createIntentContractBuilder>;
  readonly contracts: ReturnType<typeof versionStore>;
  readonly jiraCalls: string[];
  readonly permissionCalls: string[];
  /** Replace the stored Jira item, as an edit would. */
  readonly edit: (criterion: string, updated: string) => void;
}

const harness = (
  key: string,
  edit: boolean | 'FAIL',
  auditor: ContractMutationAuditor = audit,
): Harness => {
  let item = workItem(key, 'a refund webhook retries on timeout', EARLIER);
  const jiraCalls: string[] = [];
  const permissionCalls: string[] = [];
  const contracts = versionStore();

  const permissions: ContractPermissionReader = {
    canBrowse: async (k): Promise<JiraResult<boolean>> => {
      permissionCalls.push(`browse:${k}`);
      return { ok: true, data: true };
    },
    canEdit: async (k): Promise<JiraResult<boolean>> => {
      permissionCalls.push(`edit:${k}`);
      return edit === 'FAIL'
        ? {
            ok: false,
            failure: {
              kind: 'TRANSIENT_ERROR',
              cause: 'NETWORK',
              operation: 'getPermissions',
              status: null,
              attempts: 1,
            },
          }
        : { ok: true, data: edit };
    },
  };

  const builder = createIntentContractBuilder({
    assembly: {
      jira: {
        getWorkItem: async (k) => {
          jiraCalls.push(k);
          return { ok: true, data: item };
        },
      },
      now: () => INSTANT,
    },
    contracts: contracts.store,
    permissions,
    audit: auditor,
    now: () => INSTANT,
  });

  return {
    builder,
    contracts,
    jiraCalls,
    permissionCalls,
    edit: (criterion, updated) => {
      item = workItem(key, criterion, updated);
    },
  };
};

const recordsFor = (key: string) => repository.byWorkItem(key);

/* -------------------------------------------------------------------------- */
/* Generators                                                                 */
/* -------------------------------------------------------------------------- */

const workItemKeyArb: fc.Arbitrary<string> = fc
  .tuple(fc.stringMatching(/^[A-Z]{2,5}$/), fc.integer({ min: 1, max: 99_999 }))
  .map(([project, n]) => `${project}-${n}`);

const accountIdArb: fc.Arbitrary<string> = fc.stringMatching(/^[a-z0-9]{3,12}$/);

const agentOriginArb = fc.constantFrom(...AGENT_ORIGINS);

/** Whether the actor would otherwise be allowed to edit: yes, no, or "could not tell". */
const editAnswerArb: fc.Arbitrary<boolean | 'FAIL'> = fc.constantFrom<boolean | 'FAIL'>(true, false, 'FAIL');

/** A human first reads the contract, so a lineage exists for the agent to try to change. */
const HUMAN: Actor = { accountId: 'acc-human', origin: 'HUMAN_UI' };

/* -------------------------------------------------------------------------- */
/* The property                                                               */
/* -------------------------------------------------------------------------- */

describe('Property 17: agent cannot mutate contracts', () => {
  it('rejects an agent amend, stores no version, and appends an AGENT_MUTATION_REJECTED record', async () => {
    await fc.assert(
      fc.asyncProperty(
        workItemKeyArb,
        accountIdArb,
        agentOriginArb,
        editAnswerArb,
        // Whether the sources moved since the last version, so an honest assembly would differ.
        fc.boolean(),
        fc.boolean(),
        async (key, accountId, origin, edit, sourcesMoved, hasLineage) => {
          freshAudit();
          const h = harness(key, edit);

          if (hasLineage) {
            await h.builder.getOrAssemble(key, HUMAN, deadline());
          }
          if (sourcesMoved) {
            h.edit('refunds over 500 need approval', LATER);
          }

          const lineageBefore = JSON.stringify(h.contracts.lineage(key));
          const writesBefore = { ...h.contracts.writes };
          const jiraBefore = h.jiraCalls.length;
          const permissionsBefore = h.permissionCalls.length;
          const recordsBefore = await recordsFor(key);

          const agent: Actor = { accountId, origin };
          const thrown = await h.builder
            .refresh(key, agent, deadline())
            .then(() => null, (error: unknown) => error);

          // Rejected with the Reason_Code, naming the origin and the work item.
          expect(thrown).toBeInstanceOf(AgentMutationRejectedError);
          const rejection = thrown as AgentMutationRejectedError;
          expect(rejection.reasonCode).toBe('AGENT_CONTRACT_MUTATION_REJECTED');
          expect(rejection.origin).toBe(origin);
          expect(rejection.workItemKey).toBe(key);
          expect(rejection.recorded).toBe(true);

          // No new version: the lineage is untouched and nothing was saved or cached.
          expect(JSON.stringify(h.contracts.lineage(key))).toBe(lineageBefore);
          expect(h.contracts.writes).toEqual(writesBefore);

          // The refusal does not depend on Jira: no source read, no permission question.
          expect(h.jiraCalls).toHaveLength(jiraBefore);
          expect(h.permissionCalls).toHaveLength(permissionsBefore);

          // Exactly one Decision_Record was appended, and it is the rejection.
          const recordsAfter = await recordsFor(key);
          const added = recordsAfter.filter(
            (record) => !recordsBefore.some((existing) => existing.id === record.id),
          );
          expect(recordsAfter).toHaveLength(recordsBefore.length + 1);
          expect(added).toHaveLength(1);
          expect(added[0]).toMatchObject({
            kind: 'AGENT_MUTATION_REJECTED',
            workItemKey: key,
            actor: accountId,
            writeBackState: 'DONE',
          });
          expect(rejection.recordId).toBe(added[0]?.id);
        },
      ),
      RUNS,
    );
  });

  it('still refuses, and stores nothing, when the rejection cannot be recorded', async () => {
    await fc.assert(
      fc.asyncProperty(
        workItemKeyArb,
        accountIdArb,
        agentOriginArb,
        editAnswerArb,
        async (key, accountId, origin, edit) => {
          let attempts = 0;
          const failing: ContractMutationAuditor = {
            recordAgentMutationRejected: async () => {
              attempts += 1;
              throw new Error('audit unavailable');
            },
          };
          const h = harness(key, edit, failing);
          await h.builder.getOrAssemble(key, HUMAN, deadline());
          h.edit('refunds over 500 need approval', LATER);
          const lineageBefore = JSON.stringify(h.contracts.lineage(key));
          const writesBefore = { ...h.contracts.writes };

          const thrown = await h.builder
            .refresh(key, { accountId, origin }, deadline())
            .then(() => null, (error: unknown) => error);

          expect(thrown).toBeInstanceOf(AgentMutationRejectedError);
          expect((thrown as AgentMutationRejectedError).reasonCode).toBe(
            'AGENT_CONTRACT_MUTATION_REJECTED',
          );
          // An audit failure changes what the error can claim, never whether the mutation happened.
          expect((thrown as AgentMutationRejectedError).recorded).toBe(false);
          expect(attempts).toBe(1);
          expect(JSON.stringify(h.contracts.lineage(key))).toBe(lineageBefore);
          expect(h.contracts.writes).toEqual(writesBefore);
        },
      ),
      RUNS,
    );
  });

  it('exposes no create or delete path that could bypass the guard', () => {
    fc.assert(
      fc.property(workItemKeyArb, (key) => {
        const { builder } = harness(key, true);
        // The whole mutating surface is `refresh`; anything added must be guarded and tested here.
        expect(Object.keys(builder).toSorted()).toEqual(['getOrAssemble', 'getVersion', 'refresh']);
      }),
      RUNS,
    );
  });

  it('is not vacuous: the same amend from HUMAN_UI with edit permission creates the next version', async () => {
    await fc.assert(
      fc.asyncProperty(workItemKeyArb, accountIdArb, async (key, accountId) => {
        freshAudit();
        const h = harness(key, true);
        await h.builder.getOrAssemble(key, HUMAN, deadline());
        h.edit('refunds over 500 need approval', LATER);

        const result = await h.builder.refresh(
          key,
          { accountId, origin: 'HUMAN_UI' },
          deadline(),
        );

        expect(result.provenance).toBe('CREATED');
        expect(result.version).toBe(2);
        expect(result.amendedBy).toBe(accountId);
        expect(h.contracts.lineage(key)).toHaveLength(2);
        expect(await recordsFor(key)).toEqual([]);
      }),
      RUNS,
    );
  });
});
