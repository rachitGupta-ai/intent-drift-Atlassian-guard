/**
 * Property 39: Governance insights are order-independent and consistent (Req 26.1, 26.2, 26.3,
 * 26.5).
 *
 * Design statement: *for any* set of Decision_Records, the Governance_Insights computed over any
 * permutation of the records are deep-equal; the rapid-approval count never exceeds the approval
 * count; the approver-concentration flag is set exactly when the project has at least 5 approvals
 * and the top approver's share is at least 0.6; and the repeat drifters are ordered by Verdict
 * count descending then account ID, each with at least 3 qualifying Verdicts.
 *
 * Records are drawn from small pools (two drafting accounts, three approvers weighted toward one,
 * a handful of work item keys including a lower-case variant, a three-minute instant window at
 * one-second resolution) so the interesting cases — concentration at and around the 5 / 0.6
 * boundary, accounts reaching 3 flagged agent Verdicts, approvals inside and outside the 60-second
 * window, equal instants — are common rather than rare. "Consistent with the metrics" is checked
 * against `aggregateMetrics` over the same records (approval and drift counts) and against
 * independent counts taken straight from the records.
 *
 * **Validates: Requirements 26.1, 26.2, 26.3, 26.5**
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { idArb } from '../../test/arbitraries/primitives';
import { verdictArb } from '../../test/arbitraries/verdict';
import {
  CONCENTRATION_MIN_APPROVALS,
  CONCENTRATION_MIN_SHARE,
  REPEAT_DRIFTER_MIN_VERDICTS,
  approverConcentration,
  driftTrend,
  rapidApprovals,
  repeatDrifters,
  type ApprovalRequestTiming,
} from './insights';
import { aggregateMetrics } from './metrics';
import type { DecisionRecord } from './types';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

const ACTORS = ['a1'.padEnd(24, '0'), 'a2'.padEnd(24, '0')] as const;
const APPROVERS = ['b1'.padEnd(24, '0'), 'b2'.padEnd(24, '0'), 'b3'.padEnd(24, '0')] as const;
const WORK_ITEMS = ['PAY-1', 'pay-1', 'PAY-2', 'ORD-7'] as const;
const REQUEST_IDS = ['req-1', 'req-2', 'req-3', 'req-4'] as const;

const two = (n: number): string => String(n).padStart(2, '0');
/** Whole seconds across three minutes: equal instants and sub-/over-60-second gaps both occur. */
const instantArb = (): fc.Arbitrary<string> =>
  fc
    .integer({ min: 0, max: 180 })
    .map((s) => `2025-06-01T00:${two(Math.floor(s / 60))}:${two(s % 60)}.000Z`);

const workItemArb = (): fc.Arbitrary<string | undefined> =>
  fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom<string | undefined>(...WORK_ITEMS) },
    { weight: 1, arbitrary: fc.constant<string | undefined>(undefined) },
  );

/** Weighted toward one account so it reaches the repeat-drifter count more often. */
const operatorArb = (): fc.Arbitrary<string> =>
  fc.oneof(
    { weight: 4, arbitrary: fc.constant(ACTORS[0]) },
    { weight: 1, arbitrary: fc.constant(ACTORS[1]) },
  );

const verdictRecordArb = (): fc.Arbitrary<DecisionRecord> =>
  fc
    .tuple(verdictArb(), instantArb(), operatorArb(), workItemArb(), idArb())
    .map(([verdict, createdAt, actor, workItemKey, id]) => {
      const record: DecisionRecord = {
        id,
        kind: 'VERDICT',
        verdict: { ...verdict, createdAt },
        preflight: verdict.preflight,
        writeBackState: 'DONE',
        actor,
        createdAt,
      };
      if (workItemKey !== undefined) record.workItemKey = workItemKey;
      return record;
    });

const approverArb = (): fc.Arbitrary<string> =>
  fc.oneof(
    { weight: 3, arbitrary: fc.constant(APPROVERS[0]) },
    { weight: 1, arbitrary: fc.constant(APPROVERS[1]) },
    { weight: 1, arbitrary: fc.constant(APPROVERS[2]) },
  );

/** An approval outcome; the record id is sometimes the `{requestId}.approval` form. */
const approvalRecordArb = (): fc.Arbitrary<DecisionRecord> =>
  fc
    .tuple(
      fc.oneof(
        idArb(),
        fc.constantFrom(...REQUEST_IDS).map((request) => `${request}.approval`),
      ),
      approverArb(),
      fc.constantFrom<'APPROVED' | 'REJECTED'>('APPROVED', 'APPROVED', 'APPROVED', 'REJECTED'),
      instantArb(),
      fc.constantFrom(...ACTORS),
      workItemArb(),
    )
    .map(([id, approver, outcome, at, actor, workItemKey]) => {
      const record: DecisionRecord = {
        id,
        kind: 'APPROVAL_OUTCOME',
        approval: { approver, outcome, at },
        writeBackState: 'DONE',
        actor,
        createdAt: at,
      };
      if (workItemKey !== undefined) record.workItemKey = workItemKey;
      return record;
    });

const recordsArb = (): fc.Arbitrary<DecisionRecord[]> =>
  fc.array(fc.oneof(verdictRecordArb(), approvalRecordArb()), { maxLength: 60 }).chain((records) =>
    // Exact duplicates exercise the serialized-record tie-break.
    fc
      .array(fc.constantFrom(...(records.length === 0 ? [undefined] : records)), { maxLength: 4 })
      .map((copies) => [...records, ...copies.filter((c): c is DecisionRecord => c !== undefined)]),
  );

const requestsArb = (): fc.Arbitrary<ApprovalRequestTiming[]> =>
  fc.array(
    fc.record({ id: fc.constantFrom(...REQUEST_IDS), createdAt: instantArb() }),
    { maxLength: 8 },
  );

const permutationOf = <T>(items: readonly T[]): fc.Arbitrary<T[]> =>
  fc.shuffledSubarray([...items], { minLength: items.length, maxLength: items.length });

/** Records, a permutation of them, requests, and a permutation of those. */
const shuffledArb = () =>
  fc
    .tuple(recordsArb(), requestsArb())
    .chain(([records, requests]) =>
      fc.tuple(
        fc.constant(records),
        permutationOf(records),
        fc.constant(requests),
        permutationOf(requests),
      ),
    );

const isApproved = (record: DecisionRecord): boolean =>
  record.kind === 'APPROVAL_OUTCOME' && record.approval?.outcome === 'APPROVED';

const isFlaggedAgentVerdict = (record: DecisionRecord): boolean =>
  record.kind === 'VERDICT' &&
  record.verdict?.authorshipType === 'AGENT' &&
  (record.verdict.action === 'ASK' || record.verdict.action === 'BLOCK');

describe('Property 39: Governance insights are order-independent and consistent', () => {
  // Feature: intent-drift-guard, Property 39: Governance insights are order-independent and consistent
  it('every insight is deep-equal over any permutation of the records', () => {
    fc.assert(
      fc.property(shuffledArb(), ([records, shuffled, requests, shuffledRequests]) => {
        expect(rapidApprovals(shuffled, undefined, shuffledRequests)).toEqual(
          rapidApprovals(records, undefined, requests),
        );
        expect(approverConcentration(shuffled)).toEqual(approverConcentration(records));
        expect(repeatDrifters(shuffled)).toEqual(repeatDrifters(records));
        expect(repeatDrifters(shuffled, 1)).toEqual(repeatDrifters(records, 1));
        for (const key of WORK_ITEMS) {
          expect(driftTrend(shuffled, key)).toEqual(driftTrend(records, key));
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 39: Governance insights are order-independent and consistent
  it('does not mutate the records it is given', () => {
    fc.assert(
      fc.property(recordsArb(), (records) => {
        const before = JSON.parse(JSON.stringify(records)) as DecisionRecord[];
        rapidApprovals(records);
        approverConcentration(records);
        repeatDrifters(records);
        driftTrend(records, 'PAY-1');
        expect(records).toEqual(before);
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 39: Governance insights are order-independent and consistent
  it('rapid approvals never exceed approvals, and approvals agree with the metrics', () => {
    fc.assert(
      fc.property(recordsArb(), requestsArb(), (records, requests) => {
        const result = rapidApprovals(records, undefined, requests);
        const metrics = aggregateMetrics(records);

        expect(result.approvals).toBe(records.filter(isApproved).length);
        expect(result.approvals).toBe(metrics.approvalOutcomes.counts.APPROVED);
        expect(result.rapid).toBeLessThanOrEqual(result.approvals);
        expect(result.unpaired).toBeLessThanOrEqual(result.approvals);
        expect(result.rapid + result.unpaired).toBeLessThanOrEqual(result.approvals);
        expect(result.share).toBe(result.approvals === 0 ? 0 : result.rapid / result.approvals);
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 39: Governance insights are order-independent and consistent
  it('the rapid count is monotone in the threshold: none at 0, every paired approval when unbounded', () => {
    fc.assert(
      fc.property(
        recordsArb(),
        requestsArb(),
        fc.integer({ min: 0, max: 200_000 }),
        fc.integer({ min: 0, max: 200_000 }),
        (records, requests, a, b) => {
          const [low, high] = a <= b ? [a, b] : [b, a];
          const atLow = rapidApprovals(records, low, requests);
          const atHigh = rapidApprovals(records, high, requests);
          const none = rapidApprovals(records, 0, requests);
          const unbounded = rapidApprovals(records, Number.MAX_SAFE_INTEGER, requests);

          expect(atLow.rapid).toBeLessThanOrEqual(atHigh.rapid);
          // Threshold changes only reclassify paired approvals; pairing itself is unchanged.
          expect(atLow.approvals).toBe(atHigh.approvals);
          expect(atLow.unpaired).toBe(atHigh.unpaired);
          expect(none.rapid).toBe(0);
          expect(unbounded.rapid).toBe(unbounded.approvals - unbounded.unpaired);
        },
      ),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 39: Governance insights are order-independent and consistent
  it('the concentration flag is set exactly at >= 5 approvals and a top share >= 0.6', () => {
    fc.assert(
      fc.property(recordsArb(), (records) => {
        const result = approverConcentration(records);
        const metrics = aggregateMetrics(records);

        // Independent tally straight from the records.
        const tally = new Map<string, number>();
        for (const record of records.filter(isApproved)) {
          const approver = record.approval?.approver as string;
          tally.set(approver, (tally.get(approver) ?? 0) + 1);
        }
        const total = [...tally.values()].reduce((sum, n) => sum + n, 0);
        const top = Math.max(0, ...tally.values());
        const leaders = [...tally].filter(([, n]) => n === top).map(([id]) => id).sort();

        expect(result.approvals).toBe(total);
        expect(result.approvals).toBe(metrics.approvalOutcomes.counts.APPROVED);
        expect(result.topShare).toBe(total === 0 ? 0 : top / total);
        if (total === 0) {
          expect(result.topApprover).toBeNull();
        } else {
          expect(result.topApprover).toEqual({ accountId: leaders[0], approvals: top });
        }
        expect(result.flagged).toBe(
          total >= CONCENTRATION_MIN_APPROVALS && top / total >= CONCENTRATION_MIN_SHARE,
        );
        expect(result.minApprovals).toBe(CONCENTRATION_MIN_APPROVALS);
        expect(result.minShare).toBe(CONCENTRATION_MIN_SHARE);
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 39: Governance insights are order-independent and consistent
  it('repeat drifters are ordered by count descending then account ID, each with >= 3 Verdicts', () => {
    fc.assert(
      fc.property(recordsArb(), (records) => {
        const drifters = repeatDrifters(records);

        const tally = new Map<string, number>();
        for (const record of records.filter(isFlaggedAgentVerdict)) {
          tally.set(record.actor, (tally.get(record.actor) ?? 0) + 1);
        }
        const expected = [...tally]
          .filter(([, n]) => n >= REPEAT_DRIFTER_MIN_VERDICTS)
          .map(([accountId, verdictCount]) => ({ accountId, verdictCount }))
          .sort((a, b) => b.verdictCount - a.verdictCount || (a.accountId < b.accountId ? -1 : 1));

        expect(drifters).toEqual(expected);
        for (const drifter of drifters) {
          expect(drifter.verdictCount).toBeGreaterThanOrEqual(REPEAT_DRIFTER_MIN_VERDICTS);
        }
        for (let i = 1; i < drifters.length; i += 1) {
          const prev = drifters[i - 1]!;
          const next = drifters[i]!;
          expect(
            prev.verdictCount > next.verdictCount ||
              (prev.verdictCount === next.verdictCount && prev.accountId < next.accountId),
          ).toBe(true);
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 39: Governance insights are order-independent and consistent
  it('drifter counts add up to the metrics\' drifted AGENT verdicts when every account qualifies', () => {
    fc.assert(
      fc.property(recordsArb(), (records) => {
        const everyone = repeatDrifters(records, 1);
        const metrics = aggregateMetrics(records);
        const sum = everyone.reduce((acc, d) => acc + d.verdictCount, 0);

        expect(sum).toBe(metrics.authorshipSplit.AGENT.drifted);
        // Raising the bar can only drop accounts, never change another account's count.
        const strict = repeatDrifters(records);
        for (const drifter of strict) {
          expect(everyone).toContainEqual(drifter);
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 39: Governance insights are order-independent and consistent
  it('the drift trend is ascending, case-insensitive on the key, and accounts for every Verdict of the item', () => {
    fc.assert(
      fc.property(recordsArb(), (records) => {
        const metrics = aggregateMetrics(records);
        let unscoredAcrossItems = 0;
        const seen = new Set<string>();

        for (const key of WORK_ITEMS) {
          const group = key.toUpperCase();
          if (seen.has(group)) continue;
          seen.add(group);

          const trend = driftTrend(records, key);
          const forItem = records.filter(
            (r) => r.kind === 'VERDICT' && r.verdict != null && r.workItemKey?.toUpperCase() === group,
          );

          expect(trend.points.length + trend.unscored).toBe(forItem.length);
          expect(trend.unscored).toBe(
            forItem.filter((r) => r.verdict?.driftScore === 'UNAVAILABLE').length,
          );
          unscoredAcrossItems += trend.unscored;

          for (let i = 1; i < trend.points.length; i += 1) {
            expect(Date.parse(trend.points[i - 1]!.createdAt)).toBeLessThanOrEqual(
              Date.parse(trend.points[i]!.createdAt),
            );
          }
          const { points, unscored } = driftTrend(records, key.toLowerCase());
          expect({ points, unscored }).toEqual({ points: trend.points, unscored: trend.unscored });
        }

        // Verdicts with a work item key are exactly the ones the per-item trends can see.
        const keyed = records.filter((r) => r.kind === 'VERDICT' && r.workItemKey !== undefined);
        expect(keyed.filter((r) => r.verdict?.driftScore === 'UNAVAILABLE').length).toBe(
          unscoredAcrossItems,
        );
        expect(unscoredAcrossItems).toBeLessThanOrEqual(metrics.scoreAvailability.counts.UNAVAILABLE);
      }),
      RUNS,
    );
  });
});
