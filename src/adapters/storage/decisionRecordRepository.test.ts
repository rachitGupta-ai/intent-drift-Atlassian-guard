/**
 * Tests for the append-only Decision_Record store: the app's audit trail
 * (Req 13.5, 17.4, 18.1, 18.3, 18.4, 19.1, 22.3, 22.5).
 *
 * The audit trail has two jobs, and both are tested here as properties of the store rather than as
 * single examples:
 *
 * - **Nothing can rewrite it.** The repository has no update and no delete method; an append is a
 *   conditional write, so a repeated id converges and a divergent one is a reported conflict; and
 *   the one mutable thing about a record — its write-back progress — lives under its own key, so
 *   the record document is never touched after it is written.
 * - **It can be read back in the shapes the core consumes.** `aggregateMetrics(records, scope)`
 *   and `replayDecisions(records, configFor)` both take `readonly DecisionRecord[]`, so the tests
 *   feed the repository's own query results straight into both and assert the figures and the
 *   replay statuses that come out. A query that returned a near-miss shape would be caught here
 *   rather than three tasks later.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

import { defaultConfiguration } from '../../core/config';
import { aggregateMetrics } from '../../core/metrics';
import { REPLAY_FIELDS, replayDecisions } from '../../core/replay';
import type { DecisionRecord, Verdict } from '../../core/types';
import { decisionRecordArb } from '../../../test/arbitraries';

import { createInMemoryKvs, type InMemoryKvs } from './inMemoryKvs';
import {
  RECORD_NAMESPACE,
  RECORD_PENDING_INDEX,
  RECORD_PROJECT_INDEX,
  RECORD_VERDICT_INDEX,
  RECORD_WRITEBACK_NAMESPACE,
  createDecisionRecordRepository,
  projectDecisionRecord,
  projectVerdict,
  type DecisionRecordRepository,
} from './decisionRecordRepository';
import { kvsKey, type StoredDocument } from './kvsRepository';

const forgeKvs = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), delete: vi.fn(), query: vi.fn() }));
vi.mock('@forge/kvs', () => ({ kvs: forgeKvs, default: forgeKvs }));

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const INSTANT = '2025-03-10T12:00:00.000Z';
const CONFIG = defaultConfiguration();

const verdict = (overrides: Partial<Verdict> = {}): Verdict => ({
  id: 'v-1',
  action: 'ASK',
  driftScore: 0.5,
  componentScores: {
    scope: { value: 0.5 },
    criteria: { value: 0.5 },
    blast: { value: 0.5 },
  },
  matchedRules: [],
  reasonCodes: [],
  decidingRule: 'THRESHOLD',
  contractVersion: 1,
  contractHash: 'a'.repeat(64),
  changeSetHash: 'b'.repeat(64),
  configVersion: CONFIG.version,
  authorshipType: 'HUMAN',
  preflight: false,
  coverageProvider: 'DETERMINISTIC',
  surface: 'PANEL',
  createdAt: INSTANT,
  ...overrides,
});

const record = (overrides: Partial<DecisionRecord> = {}): DecisionRecord => ({
  id: 'r-1',
  kind: 'VERDICT',
  workItemKey: 'PAY-137',
  verdict: verdict(),
  writeBackState: 'WRITE_BACK_PENDING',
  actor: 'acct-1',
  createdAt: INSTANT,
  ...overrides,
});

/** A record at `offsetMs` past the fixture instant, with a distinct id and verdict. */
const at = (offsetMs: number, overrides: Partial<DecisionRecord> = {}): DecisionRecord => {
  const createdAt = new Date(Date.parse(INSTANT) + offsetMs).toISOString();
  return record({
    id: `r-${offsetMs}`,
    createdAt,
    verdict: verdict({ id: `v-${offsetMs}`, createdAt }),
    ...overrides,
  });
};

let kvs: InMemoryKvs;
let repo: DecisionRecordRepository;

beforeEach(() => {
  kvs = createInMemoryKvs();
  repo = createDecisionRecordRepository({ client: kvs.client, now: () => INSTANT });
});

/* -------------------------------------------------------------------------- */
/* Append-only                                                               */
/* -------------------------------------------------------------------------- */

describe('append-only (Req 18.3)', () => {
  it('exposes no way to update or delete a record', () => {
    expect(Object.keys(repo).sort()).toEqual([
      'append',
      'byPreflight',
      'byProject',
      'byVerdictId',
      'byWorkItem',
      'get',
      'pendingWriteBack',
      'setWriteBackState',
    ]);
  });

  it('stores a record and reads it back whole', async () => {
    const appended = await repo.append(record());
    expect(appended.stored).toBe(true);
    expect(await repo.get('r-1')).toEqual(appended.record);
  });

  it('is idempotent in the record id, so a retried append converges', async () => {
    await repo.append(record());
    const retry = await repo.append(record());

    expect(retry.stored).toBe(false);
    expect(retry.record.id).toBe('r-1');
    expect(await repo.byWorkItem('PAY-137')).toHaveLength(1);
  });

  it('reports a divergent re-append as a conflict rather than replacing history', async () => {
    await repo.append(record());

    await expect(repo.append(record({ actor: 'acct-999' }))).rejects.toMatchObject({
      name: 'KvsRepositoryError',
      fault: 'CONFLICT',
    });
    // The original stands.
    expect((await repo.get('r-1'))?.actor).toBe('acct-1');
  });

  it('leaves the record document untouched when the write-back state advances (Req 13.5)', async () => {
    await repo.append(record());
    const before = kvs.raw<StoredDocument<DecisionRecord>>(kvsKey(RECORD_NAMESPACE, ['r-1']));

    await repo.setWriteBackState('r-1', 'DONE');

    const after = kvs.raw<StoredDocument<DecisionRecord>>(kvsKey(RECORD_NAMESPACE, ['r-1']));
    expect(after).toEqual(before);
    // The mutation went somewhere else entirely.
    expect(kvs.keys()).toContain(kvsKey(RECORD_WRITEBACK_NAMESPACE, ['r-1']));
    expect((await repo.get('r-1'))?.writeBackState).toBe('DONE');
  });

  it('merges the separately stored write-back state over the stored record on read', async () => {
    await repo.append(record({ writeBackState: 'WRITE_BACK_PENDING' }));
    await repo.setWriteBackState('r-1', 'DONE');

    const read = await repo.get('r-1');
    expect(read?.writeBackState).toBe('DONE');
    expect(read?.verdict?.id).toBe('v-1');
  });

  it('refuses an unknown write-back state', async () => {
    await repo.append(record());
    await expect(
      repo.setWriteBackState('r-1', 'SOMETHING_ELSE' as never),
    ).rejects.toMatchObject({ fault: 'MALFORMED' });
  });

  it('returns null for a record that was never appended', async () => {
    expect(await repo.get('r-absent')).toBeNull();
  });

  it('rejects a record id that cannot form a key segment', async () => {
    await expect(repo.append(record({ id: 'r:1' }))).rejects.toMatchObject({
      fault: 'INVALID_KEY',
    });
    await expect(repo.get('r:1')).rejects.toMatchObject({ fault: 'INVALID_KEY' });
  });
});

/* -------------------------------------------------------------------------- */
/* Indexes and queries                                                       */
/* -------------------------------------------------------------------------- */

describe('indexes and queries', () => {
  it('returns records for one work item, oldest first (Req 18.4)', async () => {
    await repo.append(at(2000));
    await repo.append(at(0));
    await repo.append(at(1000));

    const found = await repo.byWorkItem('PAY-137');
    expect(found.map((entry) => entry.id)).toEqual(['r-0', 'r-1000', 'r-2000']);
  });

  it('returns records for one project, matching the case-insensitive metrics scope (Req 19.1)', async () => {
    await repo.append(at(0));
    await repo.append(at(1000, { id: 'ops-1', workItemKey: 'OPS-4' }));

    expect((await repo.byProject('PAY')).map((entry) => entry.id)).toEqual(['r-0']);
    expect((await repo.byProject('pay')).map((entry) => entry.id)).toEqual(['r-0']);
    expect(kvs.keys().some((key) => key.startsWith(`${RECORD_PROJECT_INDEX}:PAY:`))).toBe(true);
  });

  it('indexes preflight records separately (Req 17.4)', async () => {
    await repo.append(at(0, { preflight: true, verdict: verdict({ id: 'v-pre', preflight: true }) }));
    await repo.append(at(1000));

    expect((await repo.byPreflight()).map((entry) => entry.id)).toEqual(['r-0']);
  });

  it('narrows a query to an instant window, inclusive of from and exclusive of to', async () => {
    await repo.append(at(0));
    await repo.append(at(1000));
    await repo.append(at(2000));

    const found = await repo.byWorkItem('PAY-137', {
      fromInstant: new Date(Date.parse(INSTANT) + 1000).toISOString(),
      toInstant: new Date(Date.parse(INSTANT) + 2000).toISOString(),
    });
    expect(found.map((entry) => entry.id)).toEqual(['r-1000']);
  });

  it('honours a query limit', async () => {
    await repo.append(at(0));
    await repo.append(at(1000));
    await repo.append(at(2000));

    expect(await repo.byWorkItem('PAY-137', { limit: 2 })).toHaveLength(2);
  });

  it('queues records whose write-back has not completed, and drains them on DONE', async () => {
    await repo.append(at(0));
    await repo.append(at(1000, { writeBackState: 'DONE' }));

    expect((await repo.pendingWriteBack()).map((entry) => entry.id)).toEqual(['r-0']);

    await repo.setWriteBackState('r-0', 'DONE');
    expect(await repo.pendingWriteBack()).toEqual([]);
    // Leaving the queue removes a pointer, never the record.
    expect(await repo.get('r-0')).not.toBeNull();
    expect(kvs.keys().some((key) => key.startsWith(`${RECORD_PENDING_INDEX}:`))).toBe(false);
  });

  it('skips an index pointer whose record is gone rather than inventing one', async () => {
    await repo.append(at(0));
    await repo.append(at(1000));
    await kvs.client.delete(kvsKey(RECORD_NAMESPACE, ['r-0']));

    const found = await repo.byWorkItem('PAY-137');
    expect(found.map((entry) => entry.id)).toEqual(['r-1000']);
  });

  it('indexes a record whose createdAt is unreadable rather than dropping it from the trail', async () => {
    await repo.append(record({ id: 'r-undated', createdAt: 'not an instant' }));

    const found = await repo.byWorkItem('PAY-137');
    expect(found.map((entry) => entry.id)).toEqual(['r-undated']);
  });

  it('gives no project index entry to a key that cannot be attributed to a project', async () => {
    // `projectKeyOf` returns null here, which is the same reading the aggregation applies.
    await repo.append(record({ id: 'r-odd', workItemKey: 'NOPROJECT' }));

    expect(kvs.keys().some((key) => key.startsWith(`${RECORD_PROJECT_INDEX}:`))).toBe(false);
    expect(await repo.byWorkItem('NOPROJECT')).toHaveLength(1);
  });

  it('walks every page of a paginated index scan', async () => {
    const paged = createInMemoryKvs({ pageSize: 2 });
    const repository = createDecisionRecordRepository({ client: paged.client, now: () => INSTANT });
    for (let index = 0; index < 7; index += 1) await repository.append(at(index * 1000));

    expect(await repository.byWorkItem('PAY-137')).toHaveLength(7);
  });

  it('rejects a query scope that cannot form a key segment', async () => {
    await expect(repo.byProject('PAY:X')).rejects.toMatchObject({ fault: 'INVALID_KEY' });
  });
});

/* -------------------------------------------------------------------------- */
/* The Verdict-id index (Req 12.3, 18.2, 18.3)                               */
/* -------------------------------------------------------------------------- */

describe('lookup by Verdict id (Req 12.3, 18.2)', () => {
  it('finds the record carrying a Verdict from the Verdict id alone', async () => {
    // The record id and the Verdict id are deliberately different here: that they are usually
    // the same string is a convention of `AuditStore`, not a guarantee, and this lookup exists
    // precisely for the cases where they are not.
    await repo.append(record({ id: 'dr-7', verdict: verdict({ id: 'v-7' }) }));

    const found = await repo.byVerdictId('v-7');

    expect(found.map((entry) => entry.id)).toEqual(['dr-7']);
    expect(found[0]?.verdict?.id).toBe('v-7');
    expect(found[0]?.workItemKey).toBe('PAY-137');
    expect(found[0]?.actor).toBe('acct-1');
  });

  it('returns nothing for a Verdict id no record carries', async () => {
    await repo.append(record());

    expect(await repo.byVerdictId('v-absent')).toEqual([]);
  });

  it('returns every record for one Verdict oldest first, so the first is always the same one', async () => {
    const shared = verdict({ id: 'v-shared' });
    await repo.append(at(2000, { id: 'dr-late', verdict: shared }));
    await repo.append(at(0, { id: 'dr-early', verdict: shared }));

    expect((await repo.byVerdictId('v-shared')).map((entry) => entry.id)).toEqual([
      'dr-early',
      'dr-late',
    ]);
  });

  it('answers with nothing, rather than faulting, for a Verdict id that is not a key segment', async () => {
    // `v:1` is a storable Verdict id — the projection only requires it to be non-blank — but it
    // cannot be a key segment, so it is never indexed. A lookup for it is a miss, not an error.
    await repo.append(record({ id: 'dr-colon', verdict: verdict({ id: 'v:1' }) }));

    expect(kvs.keys().some((key) => key.startsWith(`${RECORD_VERDICT_INDEX}:`))).toBe(false);
    await expect(repo.byVerdictId('v:1')).resolves.toEqual([]);
    // Still a readable record by every other route; the index is additive.
    expect(await repo.get('dr-colon')).not.toBeNull();
    expect(await repo.byWorkItem('PAY-137')).toHaveLength(1);
  });

  it('answers with nothing for a blank Verdict id', async () => {
    await repo.append(record());

    await expect(repo.byVerdictId('')).resolves.toEqual([]);
    await expect(repo.byVerdictId('   ')).resolves.toEqual([]);
  });

  it('misses a record stored before the index existed, and backfills it on an identical re-append', async () => {
    await repo.append(record());
    const indexed = kvs.keys().filter((key) => key.startsWith(`${RECORD_VERDICT_INDEX}:`));
    expect(indexed).toHaveLength(1);

    // What a record written by an earlier version of this module looks like: the document and the
    // indexes that existed at the time, and no Verdict-id entry.
    for (const key of indexed) await kvs.client.delete(key);

    expect(await repo.byVerdictId('v-1')).toEqual([]);
    // A miss, not a loss: the record is still there by id, by work item, and by project.
    expect(await repo.get('r-1')).not.toBeNull();
    expect(await repo.byWorkItem('PAY-137')).toHaveLength(1);

    const before = kvs.raw<StoredDocument<DecisionRecord>>(kvsKey(RECORD_NAMESPACE, ['r-1']));
    const retry = await repo.append(record());

    // The re-append re-asserted the indexes and wrote nothing to the record document.
    expect(retry.stored).toBe(false);
    expect(kvs.raw<StoredDocument<DecisionRecord>>(kvsKey(RECORD_NAMESPACE, ['r-1']))).toEqual(
      before,
    );
    expect((await repo.byVerdictId('v-1')).map((entry) => entry.id)).toEqual(['r-1']);
  });

  it('is not a way to rewrite a stored record: a divergent re-append is still a conflict', async () => {
    await repo.append(record());

    await expect(repo.append(record({ actor: 'acct-999' }))).rejects.toMatchObject({
      fault: 'CONFLICT',
    });

    const found = await repo.byVerdictId('v-1');
    expect(found).toHaveLength(1);
    expect(found[0]?.actor).toBe('acct-1');
  });

  it('indexes nothing for a VERDICT record whose Verdict cannot be replayed (Req 18.5)', async () => {
    // The projection refuses the record outright, so there is no id under which the index could
    // have answered — the one thing it must never do is point at a record that was never stored.
    await expect(
      repo.append(record({ verdict: verdict({ decidingRule: '' }) })),
    ).rejects.toMatchObject({ fault: 'MALFORMED' });

    expect(kvs.keys().some((key) => key.startsWith(`${RECORD_VERDICT_INDEX}:`))).toBe(false);
    expect(await repo.byVerdictId('v-1')).toEqual([]);
  });

  it('skips a pointer whose record is gone rather than answering with a different record', async () => {
    await repo.append(record({ id: 'dr-a', verdict: verdict({ id: 'v-a' }) }));
    await kvs.client.delete(kvsKey(RECORD_NAMESPACE, ['dr-a']));

    expect(await repo.byVerdictId('v-a')).toEqual([]);
  });

  it('leaves the Verdict-id entry in place when the write-back state advances', async () => {
    await repo.append(record());
    await repo.setWriteBackState('r-1', 'DONE');

    const found = await repo.byVerdictId('v-1');
    expect(found.map((entry) => entry.writeBackState)).toEqual(['DONE']);
  });
});

/* -------------------------------------------------------------------------- */
/* The shapes metrics and replay consume                                      */
/* -------------------------------------------------------------------------- */

describe('the shapes metrics and replay consume (Req 18.5, 19.1)', () => {
  it('feeds a project query straight into aggregateMetrics', async () => {
    await repo.append(at(0, { verdict: verdict({ id: 'v-a', action: 'ALLOW', createdAt: INSTANT }) }));
    await repo.append(at(1000, { verdict: verdict({ id: 'v-b', action: 'ASK', createdAt: new Date(Date.parse(INSTANT) + 1000).toISOString() }) }));
    await repo.append(at(2000, { verdict: verdict({ id: 'v-c', action: 'BLOCK', createdAt: new Date(Date.parse(INSTANT) + 2000).toISOString() }) }));

    const records = await repo.byProject('PAY');
    const metrics = aggregateMetrics(records, { projectKey: 'PAY' });

    // Every record the query returned is in scope and carries a payload the aggregation can read.
    expect(metrics.totals.scopedRecords).toBe(3);
    expect(metrics.totals.verdicts).toBe(3);
    expect(metrics.totals.verdictRecordsMissingPayload).toBe(0);
    expect(metrics.verdictActions.counts).toMatchObject({ ALLOW: 1, ASK: 1, BLOCK: 1 });
    expect(metrics.rates.driftRate).toBeCloseTo(2 / 3);
  });

  it('feeds a work-item query straight into replayDecisions', async () => {
    await repo.append(at(0));
    await repo.append(at(1000));

    const records = await repo.byWorkItem('PAY-137');
    const results = replayDecisions(records, (version) =>
      version === CONFIG.version ? CONFIG : undefined,
    );

    // One result per record, in input order, each attributable to its record.
    expect(results).toHaveLength(2);
    expect(results.map((result) => result.recordId)).toEqual(['r-0', 'r-1000']);
    for (const result of results) {
      // `REPRODUCED`, named rather than merely "not an error": `ReplayStatus` has no `ERROR`
      // member, so a `not.toBe('ERROR')` assertion held for every status including MISMATCH, and
      // read as a passing replay while the store was dropping a field the replay compares.
      expect(result.status).toBe('REPRODUCED');
      expect(result.differences).toEqual([]);
    }
  });

  it('replays a stored clean Verdict as REPRODUCED: a false flag is persisted, not dropped', async () => {
    // Regression: `coverageFallbackFloorApplied` is `false` on every non-degraded Verdict `decide`
    // produces, and `REPLAY_FIELDS` compares it with `absent` distinct from `false`. While the
    // projection kept the field only when it was `true`, every clean Verdict read back out of
    // storage replayed as MISMATCH on that one field — with `safeAction` floored to ASK — even
    // though the action, the Drift_Score, and the deciding rule all re-derived exactly (Req 18.5).
    await repo.append(
      record({ verdict: verdict({ coverageFallbackFloorApplied: false }) }),
    );

    // Read back out of the store, not handed straight to the replay: the round trip is the test.
    const stored = await repo.get('r-1');
    expect(stored).not.toBeNull();
    expect(stored?.verdict?.coverageFallbackFloorApplied).toBe(false);

    const [result] = replayDecisions(stored === null ? [] : [stored], (version) =>
      version === CONFIG.version ? CONFIG : undefined,
    );

    expect(result?.status).toBe('REPRODUCED');
    expect(result?.differences).toEqual([]);
    // A reproduced record is safe to act on as itself; a mismatch would have floored this at ASK.
    expect(result?.safeAction).toBe('ASK');
  });

  it('persists the fallback floor flag either way, so the replay can compare it', () => {
    expect(projectVerdict({ ...verdict(), coverageFallbackFloorApplied: false })).toMatchObject({
      coverageFallbackFloorApplied: false,
    });
    expect(projectVerdict({ ...verdict(), coverageFallbackFloorApplied: true })).toMatchObject({
      coverageFallbackFloorApplied: true,
    });
    // A Verdict that never came from `decide` carries no flag; `false` is the non-degraded
    // reading, and it is stored rather than left absent so the record stays replayable.
    expect(projectVerdict(verdict())).toMatchObject({ coverageFallbackFloorApplied: false });
  });

  // Both polarities of the fallback flag, because a `true`-only fixture was exactly how the
  // dropped `false` went unnoticed: every field the projection keeps unconditionally survived it.
  for (const fallbackFloorApplied of [true, false]) {
    it(`keeps a stored Verdict replayable with the fallback floor ${fallbackFloorApplied}: no field the replay compares is lost`, async () => {
      const original = verdict({
        matchedRules: ['rule-a', 'rule-b'],
        reasonCodes: ['PARTIAL_CONTEXT', 'COVERAGE_DETERMINISTIC_FALLBACK'],
        componentScores: {
          scope: { value: 0.25 },
          criteria: { value: 'EXCLUDED', reason: 'LLM_TIMEOUT' },
          blast: { value: 0.75 },
        },
        coverageProvider: 'FORGE_LLM',
        coverageModel: 'claude-haiku-5-5',
        coverageFallbackFloorApplied: fallbackFloorApplied,
      });
      await repo.append(record({ verdict: original }));

      const stored = (await repo.get('r-1'))?.verdict;
      expect(stored).toEqual(original);
      // Stated field by field as well, so a field the replay compares cannot go missing without
      // this naming it.
      for (const field of REPLAY_FIELDS) {
        expect(stored?.[field]).toEqual(original[field]);
      }
    });
  }

  it('refuses a VERDICT record whose Verdict could not be replayed', async () => {
    // No deciding rule: the replay property could never be satisfied for such a record, so
    // creating one would be manufacturing an audit entry that cannot be checked.
    await expect(
      repo.append(record({ verdict: verdict({ decidingRule: '' }) })),
    ).rejects.toMatchObject({ fault: 'MALFORMED' });

    await expect(
      repo.append(
        record({
          verdict: verdict({
            componentScores: { scope: { value: 0.5 }, blast: { value: 0.5 } } as never,
          }),
        }),
      ),
    ).rejects.toMatchObject({ fault: 'MALFORMED' });
  });

  it('refuses an APPROVAL_OUTCOME record with no approval outcome', async () => {
    await expect(
      repo.append(record({ kind: 'APPROVAL_OUTCOME', verdict: undefined })),
    ).rejects.toMatchObject({ fault: 'MALFORMED' });

    const ok = await repo.append(
      record({
        id: 'r-approval',
        kind: 'APPROVAL_OUTCOME',
        verdict: undefined,
        approval: { approver: 'acct-7', outcome: 'APPROVED', at: INSTANT },
      }),
    );
    expect(ok.record.approval?.outcome).toBe('APPROVED');
  });

  it('refuses a record with no actor or an unknown kind', async () => {
    await expect(repo.append(record({ actor: '' }))).rejects.toMatchObject({ fault: 'MALFORMED' });
    await expect(repo.append(record({ kind: 'MYSTERY' as never }))).rejects.toMatchObject({
      fault: 'MALFORMED',
    });
  });

  it('round-trips any generated record through append and query', async () => {
    await fc.assert(
      fc.asyncProperty(
        decisionRecordArb({ kind: 'VERDICT', workItemKey: 'PAY-137' }),
        async (generated) => {
          const store = createInMemoryKvs();
          const repository = createDecisionRecordRepository({
            client: store.client,
            now: () => INSTANT,
          });

          const appended = await repository.append(generated);
          const found = await repository.byWorkItem('PAY-137');

          // What a query returns is what metrics and replay are handed, so it must be exactly the
          // record that was stored.
          const metrics = aggregateMetrics(found, { projectKey: 'PAY' });
          return (
            found.length === 1 &&
            found[0]?.id === appended.record.id &&
            found[0]?.verdict?.action === appended.record.verdict?.action &&
            metrics.totals.verdicts === 1 &&
            metrics.totals.verdictRecordsMissingPayload === 0
          );
        },
      ),
      { numRuns: 50 },
    );
  });

  it('reads an unrecognized write-back state as pending, never as done', async () => {
    const projected = projectDecisionRecord(record({ writeBackState: 'MYSTERY' as never }));
    // Claiming a write-back finished when it may not have would silently drop a Jira comment.
    expect(projected.writeBackState).toBe('WRITE_BACK_PENDING');
  });

  it('reads an unreadable authorship type as AGENT, the reading that cannot understate risk', () => {
    const projected = projectVerdict({ ...verdict(), authorshipType: 'MYSTERY' });
    expect(projected?.authorshipType).toBe('AGENT');
  });
});

/* -------------------------------------------------------------------------- */
/* What reaches storage                                                       */
/* -------------------------------------------------------------------------- */

describe('what reaches storage (Req 22.3, 22.5)', () => {
  it('drops any field the data model does not declare, including raw diff content', async () => {
    const smuggled = {
      ...record(),
      rawDiff: '--- a/src/payment.ts\n+++ b/src/payment.ts',
      patch: 'diff --git a/src/auth.ts b/src/auth.ts',
      verdict: {
        ...verdict(),
        promptSent: 'here are the criteria and the full diff',
        diffSummary: 'changed 40 lines in src/payment.ts',
      },
    } as unknown as DecisionRecord;

    await repo.append(smuggled);

    const everything = JSON.stringify(kvs.keys().map((key) => kvs.raw(key)));
    expect(everything).not.toContain('rawDiff');
    expect(everything).not.toContain('diff --git');
    expect(everything).not.toContain('--- a/src/payment.ts');
    expect(everything).not.toContain('promptSent');
    expect(everything).not.toContain('changed 40 lines');
  });

  it('redacts a secret out of the Verdict\'s admin-authored rule text', async () => {
    await repo.append(
      record({
        verdict: verdict({
          decidingRule: 'POLICY_DENY token=ghp_abcdefghij1234567890',
          matchedRules: ['deny-secrets api_key=AKIAIOSFODNN7EXAMPLE'],
        }),
      }),
    );

    const everything = JSON.stringify(kvs.keys().map((key) => kvs.raw(key)));
    expect(everything).not.toContain('ghp_abcdefghij1234567890');
    expect(everything).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(everything).toContain('[REDACTED:');
  });

  it('writes only record, write-back, and index keys', async () => {
    await repo.append(at(0, { preflight: true, verdict: verdict({ id: 'v-pre', preflight: true }) }));
    await repo.setWriteBackState('r-0', 'DONE');

    for (const key of kvs.keys()) {
      expect(key.startsWith('record:') || key.startsWith('record.')).toBe(true);
    }
  });

  it('surfaces a storage failure rather than an empty audit trail', async () => {
    kvs.failOnce('scan');
    await expect(repo.byProject('PAY')).rejects.toMatchObject({ fault: 'STORAGE' });
  });
});
