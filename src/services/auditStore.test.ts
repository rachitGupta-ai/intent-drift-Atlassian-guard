/**
 * Sanity tests for the AuditStore service (Req 10.6, 17.4, 17.5, 18.1–18.5, 22.3, 22.5).
 *
 * The store is orchestration, so these tests run it against the *real* Decision_Record repository
 * over the in-memory KVS and against Verdicts produced by the *real* scorer and decision chain.
 * A fixture Verdict that happened to satisfy the repository's projection would prove nothing about
 * what the app stores; one that came out of `computeDriftScore` then `decide` is what the app
 * stores, and it is what `replayDecisions` has to be able to re-derive.
 *
 * The five guarantees asserted here are the ones the service exists to preserve rather than to
 * implement: a Verdict is recorded with its payload intact, the recorded Verdict is byte-identical
 * after a write-back transition, a Verdict missing a replay-critical field is refused rather than
 * stored, query results drop straight into `aggregateMetrics` and `replayDecisions`, and nothing
 * secret-shaped or diff-shaped survives the write path.
 *
 * The exhaustive unit tests for preflight linkage, permission filtering, and the calibration count
 * are task 18.2; the single-example versions below are here so a regression in any of them shows
 * up with this task rather than later.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { normalize } from '../core/changeSet';
import { defaultConfiguration } from '../core/config';
import { createDeadline } from '../core/deadline';
import { decide, type DecisionInput } from '../core/decisionEngine';
import { aggregateMetrics } from '../core/metrics';
import { isReproduced, replayDecisions } from '../core/replay';
import { computeDriftScore } from '../core/scoring/driftScorer';
import {
  COMPLETENESS_CATEGORIES,
  type Actor,
  type ChangeSet,
  type ComponentKey,
  type ComponentResult,
  type ContextCompleteness,
  type DriftConfiguration,
  type IntentContract,
  type Verdict,
} from '../core/types';
import { withContentHash } from '../core/contractHash';

import type { JiraResult } from '../adapters/jira/jiraClient';
import {
  RECORD_NAMESPACE,
  createDecisionRecordRepository,
  type DecisionRecordRepository,
} from '../adapters/storage/decisionRecordRepository';
import { createInMemoryKvs, type InMemoryKvs } from '../adapters/storage/inMemoryKvs';
import { kvsKey } from '../adapters/storage/kvsRepository';

import {
  createAuditStore,
  type AuditPermissionReader,
  type AuditStore,
  type VerdictRecordInput,
} from './auditStore';

const forgeKvs = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), delete: vi.fn(), query: vi.fn() }));
vi.mock('@forge/kvs', () => ({ kvs: forgeKvs, default: forgeKvs }));

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CONFIG: DriftConfiguration = defaultConfiguration();
const WORK_ITEM = 'IDG-1';
const PROJECT = 'IDG';
const AT = '2026-02-01T10:00:00.000Z';
const AUTHOR = 'acct-author';

const VIEWER: Actor = { accountId: 'acct-viewer', origin: 'HUMAN_UI' };

/** A deadline driven by a counter, so nothing in these tests depends on the wall clock. */
const DEADLINE = createDeadline(0, 10_000, () => 0);

const completeness = (): ContextCompleteness => ({
  categories: Object.fromEntries(
    COMPLETENESS_CATEGORIES.map((category) => [
      category,
      { state: 'RETRIEVED' as const, reason: null },
    ]),
  ) as ContextCompleteness['categories'],
  partial: false,
});

const contractOf = (): IntentContract =>
  withContentHash({
    workItemKey: WORK_ITEM,
    version: 3,
    contentHash: '',
    status: 'OK',
    intentSources: [],
    acceptanceCriteria: [],
    declaredAreas: [{ kind: 'PATH_GLOB', value: 'src/app/**', sourceRef: 'jira:IDG-1' }],
    dependencies: [],
    goals: [],
    priorDecisionRecordIds: [],
    contextCompleteness: completeness(),
    assembledAt: AT,
  });

const changeSetOf = (over: Partial<ChangeSet> = {}): ChangeSet =>
  normalize({
    workItemKey: WORK_ITEM,
    changedPaths: ['src/app/service.ts'],
    diffSummary: 'tidy the service',
    commitMessages: ['chore: tidy the service'],
    authorshipType: 'HUMAN',
    agentOperator: null,
    source: 'PULL_REQUEST',
    ...over,
  });

const componentsOf = (): Record<ComponentKey, ComponentResult> => ({
  scope: { value: 0.2 },
  criteria: {
    value: 0.5,
    detail: {
      coverageProvider: 'FORGE_LLM',
      coverageFallbackApplied: false,
      coverageModel: 'claude-haiku-5-5',
    },
  },
  blast: { value: 0.1 },
});

/**
 * Components whose coverage score came from the DETERMINISTIC fallback after FORGE_LLM failed, and
 * where the fallback floor `max(withFallback, withExcluded)` binds: `(1 + 0 + 1) / 3` against `1`.
 */
const degradedComponentsOf = (): Record<ComponentKey, ComponentResult> => ({
  scope: { value: 1 },
  criteria: {
    value: 0,
    detail: { coverageProvider: 'DETERMINISTIC', coverageFallbackApplied: true },
  },
  blast: { value: 1 },
});

/** A Verdict from the real pipeline: whatever `decide` produces for these inputs. */
const verdictOf = (
  over: Partial<DecisionInput> = {},
  components: Record<ComponentKey, ComponentResult> = componentsOf(),
): Verdict => {
  const changeSet = (over.changeSet as ChangeSet | undefined) ?? changeSetOf();

  return decide({
    contract: contractOf(),
    changeSet,
    cfg: CONFIG,
    scoreResult: { ...computeDriftScore(components, changeSet, CONFIG), components },
    calibrationMode: false,
    verdictId: 'v-1',
    createdAt: AT,
    surface: 'PANEL',
    ...over,
  });
};

/* -------------------------------------------------------------------------- */
/* Permission reader                                                          */
/* -------------------------------------------------------------------------- */

const jiraFailure = (): JiraResult<boolean> => ({
  ok: false,
  failure: {
    kind: 'TRANSIENT_ERROR',
    cause: 'DEADLINE',
    operation: 'canBrowse',
    status: null,
    attempts: 1,
  },
});

/**
 * A browse check over a fixed answer table: `true` readable, `false` denied, `'FAIL'` unanswerable.
 * An unlisted key is denied, which is the fail-closed reading Req 18.4 asks for.
 */
const readerOf = (
  answers: Record<string, boolean | 'FAIL'> = { [WORK_ITEM]: true },
): AuditPermissionReader & { calls: string[] } => {
  const calls: string[] = [];

  return {
    calls,
    canBrowse: async (workItemKey: string): Promise<JiraResult<boolean>> => {
      calls.push(workItemKey);
      const answer = answers[workItemKey.toUpperCase()];
      return answer === 'FAIL' ? jiraFailure() : { ok: true, data: answer === true };
    },
  };
};

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

let kvs: InMemoryKvs;
let repository: DecisionRecordRepository;

const storeWith = (
  permissions: AuditPermissionReader = readerOf(),
  over: Partial<Parameters<typeof createAuditStore>[0]> = {},
): AuditStore =>
  createAuditStore({
    records: repository,
    permissions,
    now: () => AT,
    clock: () => 0,
    configFor: async (versions) => (version) =>
      versions.includes(version) ? CONFIG : undefined,
    ...over,
  });

const verdictInput = (over: Partial<VerdictRecordInput> = {}): VerdictRecordInput => ({
  verdict: verdictOf(),
  workItemKey: WORK_ITEM,
  actor: AUTHOR,
  ...over,
});

/** The raw stored record document, straight out of the KVS. */
const storedRecord = (id: string): unknown => kvs.raw(kvsKey(RECORD_NAMESPACE, [id]));

const recordKeys = (): string[] =>
  kvs.keys().filter((key) => key.startsWith(`${RECORD_NAMESPACE}:`));

beforeEach(() => {
  kvs = createInMemoryKvs();
  repository = createDecisionRecordRepository({ client: kvs.client, now: () => AT });
});

/* -------------------------------------------------------------------------- */
/* Appending a Verdict (Req 18.1, 18.2)                                       */
/* -------------------------------------------------------------------------- */

describe('recordVerdict', () => {
  it('appends a VERDICT record carrying the Verdict and enqueues it for write-back', async () => {
    const store = storeWith();
    const verdict = verdictOf();

    const result = await store.recordVerdict(verdictInput({ verdict }));

    expect(result.stored).toBe(true);
    expect(result.record.kind).toBe('VERDICT');
    expect(result.record.id).toBe(verdict.id);
    expect(result.record.workItemKey).toBe(WORK_ITEM);
    expect(result.record.actor).toBe(AUTHOR);
    expect(result.record.createdAt).toBe(AT);
    expect(result.record.preflight).toBe(false);
    // Req 13.5: a fresh record is pending until the Jira and Confluence writes land.
    expect(result.record.writeBackState).toBe('WRITE_BACK_PENDING');

    // Req 18.2: every recorded field, as decided — field for field, with nothing dropped on the
    // way in. `coverageFallbackFloorApplied` is `false` on this clean Verdict and is stored as
    // `false`, which is what keeps the record replayable; see the replay round trip below.
    expect(result.record.verdict).toEqual(verdict);
    expect(storedRecord(verdict.id)).toMatchObject({ payload: { verdict } });
  });

  it('marks a Preflight_Request and links a later PR Verdict back to it (Req 17.4, 17.5)', async () => {
    const store = storeWith();

    const preflight = await store.recordVerdict(
      verdictInput({
        verdict: verdictOf({
          verdictId: 'v-pre',
          preflight: true,
          surface: 'MCP',
          createdAt: '2026-02-01T09:00:00.000Z',
          changeSet: changeSetOf({ source: 'PREFLIGHT' }),
        }),
        createdAt: '2026-02-01T09:00:00.000Z',
      }),
    );

    expect(preflight.record.preflight).toBe(true);
    // A pre-flight check does not follow on from the pre-flight checks before it.
    expect(preflight.record.linkedPreflightIds).toBeUndefined();

    const pr = await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-pr' }) }));

    expect(pr.record.preflight).toBe(false);
    expect(pr.record.linkedPreflightIds).toEqual(['v-pre']);
  });

  it('refuses a Verdict missing a replay-critical field rather than storing it (Req 18.5)', async () => {
    const store = storeWith();
    const verdict = verdictOf();
    const { blast: _dropped, ...withoutBlast } = verdict.componentScores;

    await expect(
      store.recordVerdict(
        verdictInput({
          verdict: { ...verdict, componentScores: withoutBlast as Verdict['componentScores'] },
        }),
      ),
    ).rejects.toMatchObject({ fault: 'MALFORMED' });

    // Not stored with a hole in it, and not stored at all.
    expect(recordKeys()).toEqual([]);
    expect(storedRecord(verdict.id)).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* Append-only (Req 18.3)                                                     */
/* -------------------------------------------------------------------------- */

describe('append-only behaviour', () => {
  it('leaves the recorded Verdict byte-identical across a write-back transition', async () => {
    const store = storeWith();
    const verdict = verdictOf();
    await store.recordVerdict(verdictInput({ verdict }));

    const before = JSON.stringify(storedRecord(verdict.id));

    await store.markWriteBack(verdict.id, 'DONE', AT);

    expect(JSON.stringify(storedRecord(verdict.id))).toBe(before);

    // The state moved for readers even though the record document did not.
    const read = await store.get(verdict.id, VIEWER, { deadline: DEADLINE });
    expect(read?.writeBackState).toBe('DONE');
    expect(read?.verdict).toEqual(verdict);

    // And the pending queue drained without the record leaving the trail.
    expect(await store.pendingWriteBack()).toEqual([]);
    expect(recordKeys()).toEqual([kvsKey(RECORD_NAMESPACE, [verdict.id])]);
  });

  it('exposes no update or delete', () => {
    const store = storeWith() as unknown as Record<string, unknown>;

    expect(store['update']).toBeUndefined();
    expect(store['delete']).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* Queries feed the core (Req 18.4, 18.5, 19.1)                               */
/* -------------------------------------------------------------------------- */

describe('query', () => {
  it('returns only readable records and reports what it withheld', async () => {
    const store = storeWith(readerOf({ [WORK_ITEM]: true, 'IDG-2': false, 'IDG-3': 'FAIL' }));

    await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-ok' }) }));
    await store.recordVerdict(
      verdictInput({ verdict: verdictOf({ verdictId: 'v-denied' }), workItemKey: 'IDG-2' }),
    );
    await store.recordVerdict(
      verdictInput({ verdict: verdictOf({ verdictId: 'v-unknown' }), workItemKey: 'IDG-3' }),
    );
    await store.recordConfigChange({ configVersion: 2, actor: 'acct-admin' });

    const result = await store.query({ projectKey: PROJECT, deadline: DEADLINE }, VIEWER);

    expect(result.records.map((record) => record.id)).toEqual(['v-ok']);
    expect(result.scanned).toBe(3);
    expect(result.permissions).toEqual({
      readableWorkItems: 1,
      deniedWorkItems: 1,
      undeterminedWorkItems: 1,
      withheldRecords: 2,
      unattributedRecords: 0,
    });
    // The CONFIG_CHANGE record names no Work_Item, so the project index never offered it.
    expect(result.scope).toEqual({ projectKey: PROJECT });
  });

  it('feeds aggregateMetrics and replayDecisions without reshaping', async () => {
    const store = storeWith();
    const first = verdictOf({ verdictId: 'v-1' });
    const second = verdictOf({ verdictId: 'v-2', createdAt: '2026-02-01T11:00:00.000Z' });

    await store.recordVerdict(verdictInput({ verdict: first }));
    await store.recordVerdict(
      verdictInput({ verdict: second, createdAt: '2026-02-01T11:00:00.000Z' }),
    );

    const result = await store.query({ workItemKey: WORK_ITEM, deadline: DEADLINE }, VIEWER);
    expect(result.records).toHaveLength(2);

    const metrics = aggregateMetrics(result.records, result.scope);
    expect(metrics.totals.verdicts).toBe(2);
    expect(metrics.totals.verdictRecordsMissingPayload).toBe(0);
    expect(metrics.verdictActions.total).toBe(2);
    expect(metrics.verdictActions.counts[first.action]).toBe(2);

    const replayed = replayDecisions(result.records, (version) =>
      version === CONFIG.version ? CONFIG : undefined,
    );

    // One result per record, attributable, and the three fields Req 18.5 names re-derived.
    expect(replayed).toHaveLength(2);
    expect(replayed.map((entry) => entry.recordId)).toEqual(['v-1', 'v-2']);
    for (const entry of replayed) {
      expect(entry.status).toBe('REPRODUCED');
      expect(entry.replayed?.action).toBe(entry.recorded?.action);
      expect(entry.replayed?.driftScore).toBe(entry.recorded?.driftScore);
      expect(entry.replayed?.decidingRule).toBe(entry.recorded?.decidingRule);
      expect(entry.reasons).toEqual([]);
    }

    // The same two compositions, pre-wired on the store, over the same records.
    expect(
      (await store.metrics({ workItemKey: WORK_ITEM, deadline: DEADLINE }, VIEWER)).totals,
    ).toEqual(metrics.totals);
    const viaStore = await store.replay({ workItemKey: WORK_ITEM, deadline: DEADLINE }, VIEWER);
    expect(viaStore.map((entry) => entry.status)).toEqual(
      replayed.map((entry) => entry.status),
    );
  });

  it('replays a stored clean Verdict as REPRODUCED, fallback flag included (Req 18.5)', async () => {
    // This was the finding that `projectVerdict` kept `coverageFallbackFloorApplied` only when it
    // was `true`, while `decide` always sets it to a boolean and `REPLAY_FIELDS` compares it with
    // `absent` distinct from `false` — so every clean Verdict read back out of storage replayed as
    // MISMATCH on that one field, with `safeAction` floored to ASK, even though the action, the
    // Drift_Score, and the deciding rule all re-derived exactly. The projection now stores the
    // boolean either way, and the whole round trip reproduces.
    const store = storeWith();
    const verdict = verdictOf();
    expect(verdict.coverageFallbackFloorApplied).toBe(false);

    await store.recordVerdict(verdictInput({ verdict }));

    const [entry] = await store.replay({ workItemKey: WORK_ITEM, deadline: DEADLINE }, VIEWER);

    expect(entry?.status).toBe('REPRODUCED');
    expect(entry?.differences).toEqual([]);
    expect(entry?.recorded?.coverageFallbackFloorApplied).toBe(false);
    expect(entry?.replayed?.coverageFallbackFloorApplied).toBe(false);
    expect(entry?.recorded?.driftScore).toBe(verdict.driftScore);
    expect(entry?.replayed?.driftScore).toBe(verdict.driftScore);
    // A reproduced record reads as its own action rather than being floored to ASK (Req 11.5).
    expect(entry?.safeAction).toBe(verdict.action);
  });

  it('replays a stored Verdict that uses every recorded field (Req 18.5)', async () => {
    const store = storeWith();
    const verdict = verdictOf({ verdictId: 'v-degraded' }, degradedComponentsOf());
    expect(verdict.coverageFallbackFloorApplied).toBe(true);

    await store.recordVerdict(verdictInput({ verdict }));

    const replayed = await store.replay({ workItemKey: WORK_ITEM, deadline: DEADLINE }, VIEWER);

    expect(replayed).toHaveLength(1);
    expect(replayed.every(isReproduced)).toBe(true);
    expect(replayed[0]?.differences).toEqual([]);
    expect(replayed[0]?.safeAction).toBe(verdict.action);
  });

  it('rejects a query that names neither a Work_Item nor a project', async () => {
    await expect(storeWith().query({ deadline: DEADLINE }, VIEWER)).rejects.toThrow(TypeError);
  });

  it('rejects an unreadable window bound instead of widening the window', async () => {
    await expect(
      storeWith().query({ projectKey: PROJECT, fromInstant: 'last tuesday' }, VIEWER),
    ).rejects.toThrow(/fromInstant/);
  });
});

/* -------------------------------------------------------------------------- */
/* Calibration_Mode (Req 10.6)                                                */
/* -------------------------------------------------------------------------- */

describe('calibrationMode', () => {
  it('is true while the project has fewer recorded Verdicts than the minimum', async () => {
    const store = storeWith();
    await store.recordVerdict(verdictInput());

    expect(await store.verdictCount(PROJECT)).toEqual({
      projectKey: PROJECT,
      verdicts: 1,
      records: 1,
      truncated: false,
    });
    expect(await store.calibrationMode(PROJECT)).toBe(true);
    expect(await store.calibrationMode(PROJECT, { ...CONFIG, calibrationMinimum: 1 })).toBe(false);
  });

  it('counts only Verdict records', async () => {
    const store = storeWith();
    await store.recordApprovalOutcome({
      verdictId: 'v-1',
      workItemKey: WORK_ITEM,
      actor: 'acct-approver',
      approval: { approver: 'acct-approver', outcome: 'APPROVED', at: AT },
    });

    const count = await store.verdictCount(PROJECT);
    expect(count.records).toBe(1);
    expect(count.verdicts).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* What reaches storage (Req 22.3, 22.5)                                      */
/* -------------------------------------------------------------------------- */

describe('persistence boundary', () => {
  it('persists no raw diff content and no secret-shaped text', async () => {
    const store = storeWith();
    const verdict = verdictOf();
    const smuggled = {
      ...verdict,
      decidingRule: 'THRESHOLD aws_secret_access_key=AKIAIOSFODNN7EXAMPLE',
      // Fields the data model does not declare, hung on the Verdict by a careless caller.
      rawDiff: '--- a/src/app/service.ts\n+++ b/src/app/service.ts\n-const key = "hunter2"',
      patch: 'diff --git a/secrets.env b/secrets.env',
      diffSummary: 'password=hunter2',
    } as unknown as Verdict;

    await store.recordVerdict(verdictInput({ verdict: smuggled }));

    const stored = JSON.stringify(storedRecord(verdict.id));

    expect(stored).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(stored).toContain('[REDACTED:API_KEY]');
    expect(stored).not.toContain('rawDiff');
    expect(stored).not.toContain('diff --git');
    expect(stored).not.toContain('hunter2');

    // The whole store, not just the record document: no index entry carries content either.
    const everything = JSON.stringify(kvs.keys().map((key) => kvs.raw(key)));
    expect(everything).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(everything).not.toContain('hunter2');
  });
});

/* ========================================================================== */
/* Task 18.2: preflight linkage, permission filtering, calibration, append-only */
/* ========================================================================== */

const at = (time: string): string => `2026-02-01T${time}:00.000Z`;

/** A Preflight_Request Verdict, the way the MCP surface produces one (Req 17.4). */
const preflightVerdictOf = (id: string, createdAt: string): Verdict =>
  verdictOf({
    verdictId: id,
    preflight: true,
    surface: 'MCP',
    createdAt,
    changeSet: changeSetOf({ source: 'PREFLIGHT' }),
  });

const recordPreflight = (
  store: AuditStore,
  id: string,
  createdAt: string,
  workItemKey: string = WORK_ITEM,
): Promise<Awaited<ReturnType<AuditStore['recordVerdict']>>> =>
  store.recordVerdict(verdictInput({ verdict: preflightVerdictOf(id, createdAt), workItemKey, createdAt }));

/* -------------------------------------------------------------------------- */
/* Preflight linkage (Req 17.4, 17.5)                                         */
/* -------------------------------------------------------------------------- */

describe('preflight linkage', () => {
  it('links every prior PREFLIGHT record for the Work_Item, oldest first', async () => {
    const store = storeWith();
    await recordPreflight(store, 'v-pre-1', at('08:00'));
    await recordPreflight(store, 'v-pre-2', at('09:00'));

    const pr = await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-pr' }) }));

    expect(pr.record.linkedPreflightIds).toEqual(['v-pre-1', 'v-pre-2']);
    // The link is on the stored record, not only on the append result.
    const read = await store.get('v-pr', VIEWER, { deadline: DEADLINE });
    expect(read?.linkedPreflightIds).toEqual(['v-pre-1', 'v-pre-2']);
  });

  it('links only pre-flight records of the same Work_Item', async () => {
    const store = storeWith(readerOf({ [WORK_ITEM]: true, 'IDG-2': true }));
    await recordPreflight(store, 'v-pre-mine', at('08:00'));
    await recordPreflight(store, 'v-pre-other', at('08:30'), 'IDG-2');

    const pr = await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-pr' }) }));

    expect(pr.record.linkedPreflightIds).toEqual(['v-pre-mine']);
  });

  it('does not link earlier non-pre-flight records', async () => {
    const store = storeWith();
    await store.recordVerdict(
      verdictInput({
        verdict: verdictOf({ verdictId: 'v-pr-0', createdAt: at('08:00') }),
        createdAt: at('08:00'),
      }),
    );

    const pr = await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-pr' }) }));

    expect(pr.record.linkedPreflightIds).toBeUndefined();
  });

  it('links only pre-flight records strictly before the Verdict instant', async () => {
    const store = storeWith();
    await recordPreflight(store, 'v-pre-before', at('09:59'));
    await recordPreflight(store, 'v-pre-same', AT);
    await recordPreflight(store, 'v-pre-after', at('10:30'));

    const pr = await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-pr' }) }));

    expect(pr.record.linkedPreflightIds).toEqual(['v-pre-before']);
  });

  it('keeps the newest ids when the cap bites', async () => {
    const store = storeWith(readerOf(), { maxLinkedPreflightIds: 2 });
    await recordPreflight(store, 'v-pre-1', at('07:00'));
    await recordPreflight(store, 'v-pre-2', at('08:00'));
    await recordPreflight(store, 'v-pre-3', at('09:00'));

    const pr = await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-pr' }) }));

    expect(pr.record.linkedPreflightIds).toEqual(['v-pre-2', 'v-pre-3']);
  });

  it('links nothing when the cap is zero', async () => {
    const store = storeWith(readerOf(), { maxLinkedPreflightIds: 0 });
    await recordPreflight(store, 'v-pre-1', at('08:00'));

    const pr = await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-pr' }) }));

    expect(pr.record.linkedPreflightIds).toBeUndefined();
  });

  it('does not link a pre-flight record to earlier pre-flight records', async () => {
    const store = storeWith();
    await recordPreflight(store, 'v-pre-1', at('08:00'));

    const second = await recordPreflight(store, 'v-pre-2', at('09:00'));

    expect(second.record.preflight).toBe(true);
    expect(second.record.linkedPreflightIds).toBeUndefined();
  });

  it('honours linkPreflights: false and pre-resolved linkedPreflightIds', async () => {
    const store = storeWith();
    await recordPreflight(store, 'v-pre-1', at('08:00'));

    const unlinked = await store.recordVerdict(
      verdictInput({ verdict: verdictOf({ verdictId: 'v-a' }), linkPreflights: false }),
    );
    expect(unlinked.record.linkedPreflightIds).toBeUndefined();

    // Pre-resolved ids are taken as given (blank entries dropped) and skip the lookup.
    const explicit = await store.recordVerdict(
      verdictInput({
        verdict: verdictOf({ verdictId: 'v-b' }),
        linkedPreflightIds: ['v-pre-x', ' ', ''],
      }),
    );
    expect(explicit.record.linkedPreflightIds).toEqual(['v-pre-x']);

    const none = await store.recordVerdict(
      verdictInput({ verdict: verdictOf({ verdictId: 'v-c' }), linkedPreflightIds: [] }),
    );
    expect(none.record.linkedPreflightIds).toBeUndefined();
  });

  it('links nothing for a Verdict that names no Work_Item (Req 4.5)', async () => {
    const store = storeWith();
    await recordPreflight(store, 'v-pre-1', at('08:00'));

    const result = await store.recordVerdict({
      verdict: verdictOf({ verdictId: 'v-nokey' }),
      actor: AUTHOR,
    });

    expect(result.record.workItemKey).toBeUndefined();
    expect(result.record.linkedPreflightIds).toBeUndefined();
  });

  it('computes the same link set on a retried append, so the retry is idempotent', async () => {
    const store = storeWith();
    await recordPreflight(store, 'v-pre-1', at('08:00'));

    const first = await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-pr' }) }));
    // A pre-flight arriving after the Verdict is not "prior" and must not change the retry.
    await recordPreflight(store, 'v-pre-late', at('10:30'));
    const retry = await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-pr' }) }));

    expect(first.stored).toBe(true);
    expect(retry.stored).toBe(false);
    expect(retry.record.linkedPreflightIds).toEqual(['v-pre-1']);
  });
});

/* -------------------------------------------------------------------------- */
/* Permission filtering (Req 18.4)                                            */
/* -------------------------------------------------------------------------- */

describe('permission filtering', () => {
  const seed = async (store: AuditStore): Promise<void> => {
    await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-ok' }) }));
    await store.recordVerdict(
      verdictInput({ verdict: verdictOf({ verdictId: 'v-denied' }), workItemKey: 'IDG-2' }),
    );
    await store.recordVerdict(
      verdictInput({ verdict: verdictOf({ verdictId: 'v-unknown' }), workItemKey: 'IDG-3' }),
    );
  };

  it('does not consult permissions when recording', async () => {
    const reader = readerOf();
    await seed(storeWith(reader));

    expect(reader.calls).toEqual([]);
  });

  it('withholds a denied Work_Item and counts it', async () => {
    const store = storeWith(readerOf({ [WORK_ITEM]: false }));
    await store.recordVerdict(verdictInput());

    const result = await store.query({ workItemKey: WORK_ITEM, deadline: DEADLINE }, VIEWER);

    expect(result.records).toEqual([]);
    expect(result.scanned).toBe(1);
    expect(result.permissions).toMatchObject({
      readableWorkItems: 0,
      deniedWorkItems: 1,
      undeterminedWorkItems: 0,
      withheldRecords: 1,
    });
  });

  it('treats a failed permission check as a denial, not as permission', async () => {
    const store = storeWith(readerOf({ [WORK_ITEM]: 'FAIL' }));
    await store.recordVerdict(verdictInput());

    const result = await store.query({ workItemKey: WORK_ITEM, deadline: DEADLINE }, VIEWER);

    expect(result.records).toEqual([]);
    expect(result.permissions).toMatchObject({
      deniedWorkItems: 0,
      undeterminedWorkItems: 1,
      withheldRecords: 1,
    });
  });

  it('treats a reader that throws as undetermined and withholds the record', async () => {
    const thrower: AuditPermissionReader = {
      canBrowse: async () => {
        throw new Error('jira exploded');
      },
    };
    const store = storeWith(thrower);
    await store.recordVerdict(verdictInput());

    const result = await store.query({ workItemKey: WORK_ITEM, deadline: DEADLINE }, VIEWER);

    expect(result.records).toEqual([]);
    expect(result.permissions.undeterminedWorkItems).toBe(1);
  });

  it('asks once per distinct Work_Item, however many records it has', async () => {
    const reader = readerOf({ [WORK_ITEM]: true, 'IDG-2': true });
    const store = storeWith(reader);
    await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-1' }) }));
    await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-2' }) }));
    await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-3' }) }));
    await store.recordVerdict(
      verdictInput({ verdict: verdictOf({ verdictId: 'v-4' }), workItemKey: 'IDG-2' }),
    );

    const result = await store.query({ projectKey: PROJECT, deadline: DEADLINE }, VIEWER);

    expect(result.records).toHaveLength(4);
    expect(reader.calls.slice().sort()).toEqual([WORK_ITEM, 'IDG-2']);
  });

  it('does not carry a permission answer from one read to the next', async () => {
    const reader = readerOf();
    const store = storeWith(reader);
    await store.recordVerdict(verdictInput());

    await store.query({ workItemKey: WORK_ITEM, deadline: DEADLINE }, VIEWER);
    await store.query({ workItemKey: WORK_ITEM, deadline: DEADLINE }, VIEWER);

    expect(reader.calls).toEqual([WORK_ITEM, WORK_ITEM]);
  });

  it('passes the caller deadline to the reader, and opens one when none is given', async () => {
    const seen: unknown[] = [];
    const reader: AuditPermissionReader = {
      canBrowse: async (_key, deadline) => {
        seen.push(deadline);
        return { ok: true, data: true };
      },
    };
    const store = storeWith(reader);
    await store.recordVerdict(verdictInput());

    await store.query({ workItemKey: WORK_ITEM, deadline: DEADLINE }, VIEWER);
    await store.query({ workItemKey: WORK_ITEM }, VIEWER);

    expect(seen[0]).toBe(DEADLINE);
    expect(seen[1]).toBeDefined();
    expect(seen[1]).not.toBe(DEADLINE);
  });

  it('narrows a project query to the Work_Item and requires the project to match', async () => {
    const reader = readerOf();
    const store = storeWith(reader);
    await store.recordVerdict(verdictInput());

    const matching = await store.query(
      { workItemKey: WORK_ITEM, projectKey: PROJECT, deadline: DEADLINE },
      VIEWER,
    );
    expect(matching.records).toHaveLength(1);

    const mismatched = await store.query(
      { workItemKey: WORK_ITEM, projectKey: 'OTH', deadline: DEADLINE },
      VIEWER,
    );
    expect(mismatched.records).toEqual([]);
    expect(mismatched.scanned).toBe(0);
    expect(mismatched.scope).toEqual({ projectKey: 'OTH' });
  });

  it('applies the instant window before permission checks and echoes it in the scope', async () => {
    const store = storeWith();
    for (const [id, time] of [
      ['v-early', '08:00'],
      ['v-mid', '10:00'],
      ['v-late', '12:00'],
    ] as const) {
      await store.recordVerdict(
        verdictInput({
          verdict: verdictOf({ verdictId: id, createdAt: at(time) }),
          createdAt: at(time),
        }),
      );
    }

    const result = await store.query(
      {
        projectKey: PROJECT,
        fromInstant: at('09:00'),
        toInstant: at('12:00'),
        deadline: DEADLINE,
      },
      VIEWER,
    );

    expect(result.records.map((record) => record.id)).toEqual(['v-mid']);
    expect(result.scope).toEqual({
      projectKey: PROJECT,
      fromInstant: at('09:00'),
      toInstant: at('12:00'),
    });
  });

  describe('get', () => {
    it('returns a readable record', async () => {
      const store = storeWith();
      await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-ok' }) }));

      const record = await store.get('v-ok', VIEWER, { deadline: DEADLINE });

      expect(record?.id).toBe('v-ok');
    });

    it('returns null for a denied, undetermined, or absent record', async () => {
      const reader = readerOf({ [WORK_ITEM]: true, 'IDG-2': false, 'IDG-3': 'FAIL' });
      const store = storeWith(reader);
      await seed(store);

      expect(await store.get('v-denied', VIEWER, { deadline: DEADLINE })).toBeNull();
      expect(await store.get('v-unknown', VIEWER, { deadline: DEADLINE })).toBeNull();

      reader.calls.length = 0;
      expect(await store.get('v-missing', VIEWER, { deadline: DEADLINE })).toBeNull();
      expect(reader.calls).toEqual([]);
    });

    it('withholds a record that names no Work_Item without asking Jira', async () => {
      const reader = readerOf();
      const store = storeWith(reader);
      await store.recordConfigChange({ configVersion: 2, actor: 'acct-admin' });

      expect(await store.get('config.v2', VIEWER, { deadline: DEADLINE })).toBeNull();
      expect(reader.calls).toEqual([]);
    });
  });

  it('feeds only readable records to metrics and replay', async () => {
    const store = storeWith(readerOf({ [WORK_ITEM]: true, 'IDG-2': false, 'IDG-3': 'FAIL' }));
    await seed(store);

    const metrics = await store.metrics({ projectKey: PROJECT, deadline: DEADLINE }, VIEWER);
    expect(metrics.totals.verdicts).toBe(1);

    const replayed = await store.replay({ projectKey: PROJECT, deadline: DEADLINE }, VIEWER);
    expect(replayed.map((entry) => entry.recordId)).toEqual(['v-ok']);
  });

  it('logs what it withheld through the sanitized logger, and stays quiet otherwise', async () => {
    const warn = vi.fn();
    const store = storeWith(readerOf({ [WORK_ITEM]: true, 'IDG-2': false }), { logger: { warn } });
    await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-ok' }) }));

    await store.query({ projectKey: PROJECT, deadline: DEADLINE }, VIEWER);
    expect(warn).not.toHaveBeenCalled();

    await store.recordVerdict(
      verdictInput({ verdict: verdictOf({ verdictId: 'v-denied' }), workItemKey: 'IDG-2' }),
    );
    await store.query({ projectKey: PROJECT, deadline: DEADLINE }, VIEWER);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'auditStore.recordsWithheld',
      expect.objectContaining({ withheldRecords: 1, deniedWorkItems: 1 }),
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Calibration count (Req 10.6)                                               */
/* -------------------------------------------------------------------------- */

describe('calibration count', () => {
  const cfgWithMinimum = (calibrationMinimum: number): DriftConfiguration => ({
    ...CONFIG,
    calibrationMinimum,
  });

  const recordVerdicts = async (store: AuditStore, count: number, workItemKey = WORK_ITEM) => {
    for (let index = 0; index < count; index += 1) {
      await store.recordVerdict(
        verdictInput({ verdict: verdictOf({ verdictId: `${workItemKey}-v-${index}` }), workItemKey }),
      );
    }
  };

  it('is in calibration with no recorded Verdicts', async () => {
    const store = storeWith();

    expect(await store.verdictCount(PROJECT)).toEqual({
      projectKey: PROJECT,
      verdicts: 0,
      records: 0,
      truncated: false,
    });
    expect(await store.calibrationMode(PROJECT)).toBe(true);
  });

  it('leaves calibration exactly when the count reaches calibrationMinimum', async () => {
    const store = storeWith();
    const cfg = cfgWithMinimum(3);

    await recordVerdicts(store, 2);
    expect(await store.calibrationMode(PROJECT, cfg)).toBe(true);

    await recordVerdicts(store, 1, 'IDG-9');
    expect((await store.verdictCount(PROJECT)).verdicts).toBe(3);
    expect(await store.calibrationMode(PROJECT, cfg)).toBe(false);
  });

  it('is never in calibration when calibrationMinimum is zero', async () => {
    expect(await storeWith().calibrationMode(PROJECT, cfgWithMinimum(0))).toBe(false);
  });

  it('counts across Work_Items of the project and ignores other projects', async () => {
    const store = storeWith();
    await recordVerdicts(store, 1, 'IDG-1');
    await recordVerdicts(store, 1, 'IDG-2');
    await recordVerdicts(store, 3, 'OTH-1');

    expect((await store.verdictCount('IDG')).verdicts).toBe(2);
    expect((await store.verdictCount('OTH')).verdicts).toBe(3);
    expect(await store.calibrationMode('IDG', cfgWithMinimum(3))).toBe(true);
    expect(await store.calibrationMode('OTH', cfgWithMinimum(3))).toBe(false);
  });

  it('counts pre-flight Verdicts, which are recorded Verdicts', async () => {
    const store = storeWith();
    await recordPreflight(store, 'v-pre-1', at('08:00'));

    expect((await store.verdictCount(PROJECT)).verdicts).toBe(1);
  });

  it('counts only VERDICT records, not approvals, rejections, or config changes', async () => {
    const store = storeWith();
    await store.recordApprovalOutcome({
      verdictId: 'v-1',
      workItemKey: WORK_ITEM,
      actor: 'acct-approver',
      approval: { approver: 'acct-approver', outcome: 'APPROVED', at: AT },
    });
    await store.recordAgentMutationRejected({
      workItemKey: WORK_ITEM,
      actor: 'acct-agent',
      createdAt: AT,
    });
    await store.recordConfigChange({
      configVersion: 2,
      workItemKey: WORK_ITEM,
      actor: 'acct-admin',
    });
    await recordVerdicts(store, 1);

    expect(await store.verdictCount(PROJECT)).toMatchObject({ verdicts: 1, records: 4 });
  });

  it('reports a truncated scan and does not call it calibration', async () => {
    const store = storeWith(readerOf(), { calibrationScanRecords: 1 });
    await recordVerdicts(store, 2);

    const limited = await store.verdictCount(PROJECT, { limit: 1 });
    expect(limited).toMatchObject({ verdicts: 1, records: 1, truncated: true });

    // 1 or 2 verdicts is below the minimum of 5, but a short count must not soften a verdict.
    expect(await store.calibrationMode(PROJECT, cfgWithMinimum(5))).toBe(false);
    expect(await storeWith().calibrationMode(PROJECT, cfgWithMinimum(5))).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Append-only (Req 18.3)                                                     */
/* -------------------------------------------------------------------------- */

describe('append-only, further', () => {
  it('treats an identical re-append as the same record, not a second entry', async () => {
    const store = storeWith();
    const input = verdictInput({ verdict: verdictOf({ verdictId: 'v-1' }) });

    const first = await store.recordVerdict(input);
    const before = JSON.stringify(storedRecord('v-1'));
    const keysBefore = kvs.keys();

    const second = await store.recordVerdict(input);

    expect(first.stored).toBe(true);
    expect(second.stored).toBe(false);
    expect(JSON.stringify(storedRecord('v-1'))).toBe(before);
    expect(kvs.keys()).toEqual(keysBefore);
  });

  it('refuses to overwrite a record with a different one under the same id', async () => {
    const store = storeWith();
    await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-1' }) }));
    const before = JSON.stringify(storedRecord('v-1'));

    await expect(
      store.recordVerdict(
        verdictInput({ verdict: verdictOf({ verdictId: 'v-1' }), actor: 'acct-someone-else' }),
      ),
    ).rejects.toMatchObject({ fault: 'CONFLICT' });

    expect(JSON.stringify(storedRecord('v-1'))).toBe(before);
  });

  it('leaves earlier records untouched as later ones are appended and write-back advances', async () => {
    const store = storeWith();
    await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-1' }) }));
    const before = JSON.stringify(storedRecord('v-1'));

    await store.recordVerdict(
      verdictInput({ verdict: verdictOf({ verdictId: 'v-2', createdAt: at('11:00') }), createdAt: at('11:00') }),
    );
    await store.recordApprovalOutcome({
      verdictId: 'v-1',
      workItemKey: WORK_ITEM,
      actor: 'acct-approver',
      approval: { approver: 'acct-approver', outcome: 'APPROVED', at: at('12:00') },
    });
    await store.markWriteBack('v-1', 'DONE', at('12:30'));

    expect(JSON.stringify(storedRecord('v-1'))).toBe(before);
  });

  it('records one entry per kind, with the write-back defaults of each', async () => {
    const store = storeWith();
    const verdict = await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-1' }) }));
    const approval = await store.recordApprovalOutcome({
      verdictId: 'v-1',
      workItemKey: WORK_ITEM,
      actor: 'acct-approver',
      approval: { approver: 'acct-approver', outcome: 'APPROVED', at: AT },
    });
    const rejection = await store.recordAgentMutationRejected({
      workItemKey: WORK_ITEM,
      actor: { accountId: 'acct-agent', origin: 'ROVO_AGENT' },
      createdAt: AT,
    });
    const config = await store.recordConfigChange({ configVersion: 2, actor: 'acct-admin' });

    expect(verdict.record).toMatchObject({ kind: 'VERDICT', writeBackState: 'WRITE_BACK_PENDING' });
    expect(approval.record).toMatchObject({
      id: 'v-1.approval',
      kind: 'APPROVAL_OUTCOME',
      writeBackState: 'WRITE_BACK_PENDING',
    });
    expect(rejection.record).toMatchObject({
      kind: 'AGENT_MUTATION_REJECTED',
      actor: 'acct-agent',
      writeBackState: 'DONE',
    });
    expect(config.record).toMatchObject({
      id: 'config.v2',
      kind: 'CONFIG_CHANGE',
      writeBackState: 'DONE',
    });

    // Only the kinds with something to write back are queued.
    expect((await store.pendingWriteBack()).map((record) => record.id)).toEqual([
      'v-1',
      'v-1.approval',
    ]);
  });

  it('converges a retried approval or config-change append instead of adding a second entry', async () => {
    const store = storeWith();
    const approval = {
      verdictId: 'v-1',
      workItemKey: WORK_ITEM,
      actor: 'acct-approver',
      approval: { approver: 'acct-approver', outcome: 'APPROVED' as const, at: AT },
    };

    expect((await store.recordApprovalOutcome(approval)).stored).toBe(true);
    expect((await store.recordApprovalOutcome(approval)).stored).toBe(false);

    const config = { configVersion: 2, actor: 'acct-admin', createdAt: AT };
    expect((await store.recordConfigChange(config)).stored).toBe(true);
    expect((await store.recordConfigChange(config)).stored).toBe(false);

    expect(recordKeys()).toHaveLength(2);
  });

  it('rejects an unknown write-back state and leaves the record pending', async () => {
    const store = storeWith();
    await store.recordVerdict(verdictInput({ verdict: verdictOf({ verdictId: 'v-1' }) }));

    await expect(store.markWriteBack('v-1', 'BOGUS' as never, AT)).rejects.toMatchObject({
      fault: 'MALFORMED',
    });

    expect((await store.pendingWriteBack()).map((record) => record.id)).toEqual(['v-1']);
  });
});
