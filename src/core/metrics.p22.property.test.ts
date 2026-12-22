/**
 * Property 22: Metrics counts partition the total (Req 19.6).
 *
 * Design statement: *for any* set of Decision_Records and any scope, the ALLOW, ASK, and BLOCK
 * counts sum to the verdict count, and the authorship partitions sum to the same total. Every
 * other dimension `aggregateMetrics` reports is checked through `partitionChecks`, which pairs
 * each one with the population it must account for.
 *
 * Records come from `decisionRecordArb`, which keeps payloads consistent with `kind`. Scopes are
 * drawn so that filtering is the common case rather than the rare one: the project key is taken
 * from a generated work item key (so some records match), and the window is a random pair of
 * instants (so some fall outside it). A final property corrupts enum fields on verdict records to
 * show the `UNKNOWN` bucket keeps the partition total instead of letting a record vanish.
 *
 * Scope: the partition arithmetic only. Worked examples and the figures that involve sequence
 * (latency, drift caught before review) are in `metrics.test.ts`.
 *
 * **Validates: Requirements 19.6**
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { decisionRecordArb } from '../../test/arbitraries/audit';
import { isoInstantArb, workItemKeyArb } from '../../test/arbitraries/primitives';
import {
  aggregateMetrics,
  partitionChecks,
  projectKeyOf,
  type MetricsScope,
} from './metrics';
import type { DecisionRecord } from './types';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/**
 * Work item keys come from a small pool, so a project-scoped aggregation matches some records and
 * excludes others rather than excluding nearly all of them.
 */
const KEY_POOL = ['PAY-1', 'PAY-2', 'ORD-7', 'ORD-8', 'WEB-3'] as const;

const recordsArb = (): fc.Arbitrary<DecisionRecord[]> =>
  fc.array(
    decisionRecordArb().chain((record) =>
      fc.constantFrom(...KEY_POOL, undefined).map((workItemKey) => {
        const { workItemKey: _dropped, ...rest } = record;
        return workItemKey === undefined ? rest : { ...rest, workItemKey };
      }),
    ),
    { maxLength: 40 },
  );

/** No filter, a project filter, a time window, or both. */
const scopeArb = (): fc.Arbitrary<MetricsScope> =>
  fc
    .record({
      projectKey: fc.option(
        fc.oneof(
          fc.constantFrom(...KEY_POOL).map((key) => projectKeyOf(key) as string),
          workItemKeyArb().map((key) => projectKeyOf(key) as string),
        ),
        { nil: undefined },
      ),
      window: fc.option(fc.tuple(isoInstantArb(), isoInstantArb()), { nil: undefined }),
    })
    .map(({ projectKey, window }): MetricsScope => {
      const [from, to] =
        window === undefined ? [undefined, undefined] : window[0] <= window[1] ? window : [window[1], window[0]];
      return {
        ...(projectKey !== undefined ? { projectKey } : {}),
        ...(from !== undefined && to !== undefined ? { fromInstant: from, toInstant: to } : {}),
      };
    });

describe('Property 22: Metrics counts partition the total', () => {
  // Feature: intent-drift-guard, Property 22: Metrics counts partition the total
  it('ALLOW + ASK + BLOCK equals the verdict count, and the rates sum to 1 or 0', () => {
    fc.assert(
      fc.property(recordsArb(), scopeArb(), (records, scope) => {
        const metrics = aggregateMetrics(records, scope);
        const { ALLOW, ASK, BLOCK, UNKNOWN } = metrics.verdictActions.counts;

        expect(ALLOW + ASK + BLOCK).toBe(metrics.totals.verdicts);
        expect(UNKNOWN).toBe(0);
        expect(metrics.verdictActions.total).toBe(metrics.totals.verdicts);

        const { allowRate, askRate, blockRate, driftRate } = metrics.rates;
        if (metrics.totals.verdicts === 0) {
          expect([allowRate, askRate, blockRate, driftRate]).toEqual([0, 0, 0, 0]);
        } else {
          expect(allowRate + askRate + blockRate).toBeCloseTo(1, 9);
          expect(driftRate).toBeCloseTo(askRate + blockRate, 9);
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 22: Metrics counts partition the total
  it('the authorship partitions sum to the verdict count', () => {
    fc.assert(
      fc.property(recordsArb(), scopeArb(), (records, scope) => {
        const metrics = aggregateMetrics(records, scope);
        const { HUMAN, AGENT, MIXED, UNKNOWN } = metrics.authorship.counts;

        expect(HUMAN + AGENT + MIXED + UNKNOWN).toBe(metrics.totals.verdicts);

        // The per-authorship split is the same partition, with drift/block counts that fit inside it.
        let splitTotal = 0;
        for (const bucket of metrics.authorship.keys) {
          const split = metrics.authorshipSplit[bucket];
          expect(split.verdicts).toBe(metrics.authorship.counts[bucket]);
          expect(split.blocked).toBeLessThanOrEqual(split.drifted);
          expect(split.drifted).toBeLessThanOrEqual(split.verdicts);
          splitTotal += split.verdicts;
        }
        expect(splitTotal).toBe(metrics.totals.verdicts);
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 22: Metrics counts partition the total
  it('every dimension sums to the population it partitions, and the input is fully accounted for', () => {
    fc.assert(
      fc.property(recordsArb(), scopeArb(), (records, scope) => {
        const metrics = aggregateMetrics(records, scope);

        expect(metrics.totals.inputRecords).toBe(records.length);
        expect(metrics.totals.scopedRecords + metrics.totals.outOfScopeRecords).toBe(
          records.length,
        );

        for (const check of partitionChecks(metrics)) {
          let sum = 0;
          for (const key of check.partition.keys) {
            sum += check.partition.counts[key] ?? 0;
          }
          expect(sum, `${check.dimension} bucket sum`).toBe(check.expectedTotal);
          expect(check.partition.total, `${check.dimension} total`).toBe(check.expectedTotal);
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 22: Metrics counts partition the total
  it('records with corrupt enum fields land in UNKNOWN rather than dropping out of the total', () => {
    const corruptArb = recordsArb().chain((records) =>
      fc.array(fc.boolean(), { minLength: records.length, maxLength: records.length }).map(
        (flags) =>
          records.map((record, index): DecisionRecord => {
            if (!flags[index] || record.verdict == null) {
              return record;
            }
            return {
              ...record,
              verdict: {
                ...record.verdict,
                action: 'CORRUPT' as never,
                authorshipType: 'CORRUPT' as never,
                coverageProvider: 'CORRUPT' as never,
                surface: 'CORRUPT' as never,
              },
            };
          }),
      ),
    );

    fc.assert(
      fc.property(corruptArb, (records) => {
        const metrics = aggregateMetrics(records);
        const corrupted = records.filter((r) => r.verdict?.action === ('CORRUPT' as never)).length;

        expect(metrics.verdictActions.counts.UNKNOWN).toBe(corrupted);
        expect(metrics.authorship.counts.UNKNOWN).toBe(corrupted);

        for (const check of partitionChecks(metrics)) {
          expect(check.partition.total, `${check.dimension} total`).toBe(check.expectedTotal);
        }
        const { ALLOW, ASK, BLOCK, UNKNOWN } = metrics.verdictActions.counts;
        expect(ALLOW + ASK + BLOCK + UNKNOWN).toBe(metrics.totals.verdicts);
      }),
      RUNS,
    );
  });
});
