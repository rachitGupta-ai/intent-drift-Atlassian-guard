/**
 * Property 38: Gate_Verdict selection prefers the latest pull request verdict regardless of
 * order (Req 24.2).
 *
 * Design statement: *for any* set of Decision_Records, `selectGateVerdict` returns the latest
 * `VERDICT` record whose `preflight` is false when one exists, otherwise the latest pre-flight
 * `VERDICT` record, otherwise null, with ties on `createdAt` broken by record id, and returns the
 * same record for every ordering of the input.
 *
 * The tests below check the selection against an independent reference (a descending sort over
 * `(instant, id)`), then the two consequences the design leans on: the pull request preference
 * (a later pre-flight can never displace a pull request verdict) and order independence.
 *
 * Generated record sets draw `createdAt` from a handful of instants, so equal-instant ties occur
 * in most cases rather than almost never, and every record has a unique id as a store guarantees.
 *
 * Preflight flag reading: a record counts as pre-flight when `record.preflight` or
 * `record.verdict.preflight` is true (the rule `metrics.ts` uses). Req 24 defines the Gate_Verdict
 * by the Change_Set source being a pull request, and `Verdict.preflight` is the source of that
 * flag (the record flag is denormalized from it), so the either-flag reading is the faithful one
 * and the safe one: it cannot let a plan stand in for a pull request.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { selectGateVerdict } from './gate';
import type { DecisionRecord } from './types';
import { decisionRecordArb } from '../../test/arbitraries';

/** Every property in this file runs the plan's minimum of 100 cases. */
const RUNS = { numRuns: 100 } as const;

/** A few instants, so ties on `createdAt` are common. */
const INSTANTS = [
  '2026-03-01T10:00:00.000Z',
  '2026-03-01T10:00:00.001Z',
  '2026-03-02T00:00:00.000Z',
  '2026-04-15T12:30:00.000Z',
] as const;

/** The same instant written with an offset; it must compare equal to its UTC form. */
const OFFSET_FORM: Readonly<Record<string, string>> = {
  '2026-03-01T10:00:00.000Z': '2026-03-01T11:00:00.000+01:00',
};

/** The flag readings that make a record pre-flight; `consistent` sets both flags together. */
const isPreflight = (record: DecisionRecord): boolean =>
  record.preflight === true || record.verdict?.preflight === true;

const instantMs = (record: DecisionRecord): number => Date.parse(record.createdAt);

/**
 * Reference: sort by instant then id, latest first, and take the first match of the preferred
 * class. Deliberately a different algorithm from the linear scan in `gate.ts`.
 */
const referenceSelect = (records: readonly DecisionRecord[]): DecisionRecord | null => {
  const verdicts = records
    .filter((record) => record.kind === 'VERDICT' && record.verdict !== undefined)
    .sort((a, b) => {
      const byInstant = instantMs(b) - instantMs(a);
      if (byInstant !== 0) return byInstant;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });
  return (
    verdicts.find((record) => !isPreflight(record)) ??
    verdicts.find((record) => isPreflight(record)) ??
    null
  );
};

/** One record with a consistent preflight flag on record and verdict, at a pooled instant. */
const recordArb = (preflight: boolean | undefined): fc.Arbitrary<DecisionRecord> =>
  fc
    .tuple(
      decisionRecordArb(preflight === undefined ? {} : { preflight }),
      fc.constantFrom(...INSTANTS),
      fc.boolean(),
    )
    .map(([record, instant, useOffset]) => ({
      ...record,
      createdAt: useOffset ? (OFFSET_FORM[instant] ?? instant) : instant,
    }));

/**
 * A set of records of every kind and both sources, with unique ids. The record flag and the
 * verdict flag agree, which is how the app writes them.
 */
const recordSetArb = (maxLength = 10): fc.Arbitrary<DecisionRecord[]> =>
  fc.uniqueArray(
    fc.oneof(recordArb(true), recordArb(false)),
    { minLength: 0, maxLength, selector: (record) => record.id },
  );

/** Record sets that are guaranteed to hold at least one VERDICT record of each class. */
const mixedSetArb: fc.Arbitrary<DecisionRecord[]> = fc
  .tuple(
    recordSetArb(8),
    decisionRecordArb({ kind: 'VERDICT', preflight: false }),
    decisionRecordArb({ kind: 'VERDICT', preflight: true }),
  )
  .map(([rest, pullRequest, plan]) => {
    const taken = new Set<string>();
    const unique: DecisionRecord[] = [];
    for (const record of [pullRequest, plan, ...rest]) {
      if (!taken.has(record.id)) {
        taken.add(record.id);
        unique.push(record);
      }
    }
    return unique.map((record, index) => ({
      ...record,
      createdAt: INSTANTS[index % INSTANTS.length] as string,
    }));
  });

/** A record set and a permutation of it. */
const withPermutationArb = (
  setArb: fc.Arbitrary<DecisionRecord[]>,
): fc.Arbitrary<[DecisionRecord[], DecisionRecord[]]> =>
  setArb.chain((records) =>
    fc
      .shuffledSubarray(records, { minLength: records.length, maxLength: records.length })
      .map((shuffled): [DecisionRecord[], DecisionRecord[]] => [records, shuffled]),
  );

const idOf = (record: DecisionRecord | null): string | null => (record === null ? null : record.id);

describe('Property 38: Gate_Verdict selection prefers the latest pull request verdict regardless of order', () => {
  // Feature: intent-drift-guard, Property 38: Gate_Verdict selection prefers the latest pull request verdict regardless of order
  it('Validates: Requirements 24.2 — returns what the reference selection returns', () => {
    fc.assert(
      fc.property(recordSetArb(), (records) => {
        expect(idOf(selectGateVerdict(records))).toBe(idOf(referenceSelect(records)));
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 38: Gate_Verdict selection prefers the latest pull request verdict regardless of order
  it('Validates: Requirements 24.2 — returns the same record for every ordering of the input', () => {
    fc.assert(
      fc.property(withPermutationArb(recordSetArb()), ([records, shuffled]) => {
        expect(idOf(selectGateVerdict(shuffled))).toBe(idOf(selectGateVerdict(records)));
      }),
      RUNS,
    );
    fc.assert(
      fc.property(withPermutationArb(mixedSetArb), ([records, shuffled]) => {
        expect(idOf(selectGateVerdict(shuffled))).toBe(idOf(selectGateVerdict(records)));
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 38: Gate_Verdict selection prefers the latest pull request verdict regardless of order
  it('Validates: Requirements 24.2 — a pull request verdict wins over any later pre-flight verdict', () => {
    fc.assert(
      fc.property(mixedSetArb, (records) => {
        const selected = selectGateVerdict(records);
        expect(selected).not.toBeNull();
        expect(selected?.kind).toBe('VERDICT');
        expect(selected === null ? true : isPreflight(selected)).toBe(false);
        // It is the latest of the pull request verdicts, whatever the pre-flights' instants.
        const pullRequests = records.filter(
          (record) => record.kind === 'VERDICT' && record.verdict !== undefined && !isPreflight(record),
        );
        expect(pullRequests.map((record) => record.id)).toContain(selected?.id);
        for (const other of pullRequests) {
          expect(instantMs(other)).toBeLessThanOrEqual(instantMs(selected as DecisionRecord));
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 38: Gate_Verdict selection prefers the latest pull request verdict regardless of order
  it('Validates: Requirements 24.2 — falls back to the latest pre-flight verdict, else null', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(recordArb(true), { minLength: 1, maxLength: 8, selector: (r) => r.id }),
        (plans) => {
          const verdictPlans = plans.filter((r) => r.kind === 'VERDICT');
          const selected = selectGateVerdict(plans);
          if (verdictPlans.length === 0) {
            expect(selected).toBeNull();
          } else {
            expect(selected).not.toBeNull();
            expect(idOf(selected)).toBe(idOf(referenceSelect(plans)));
            expect(selected === null ? false : isPreflight(selected)).toBe(true);
          }
        },
      ),
      RUNS,
    );
    // No VERDICT record at all: null.
    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.constantFrom('APPROVAL_OUTCOME', 'AGENT_MUTATION_REJECTED', 'CONFIG_CHANGE').chain((kind) =>
            decisionRecordArb({ kind }),
          ),
          { maxLength: 6, selector: (r) => r.id },
        ),
        (records) => {
          expect(selectGateVerdict(records)).toBeNull();
        },
      ),
      RUNS,
    );
    expect(selectGateVerdict([])).toBeNull();
  });

  // Feature: intent-drift-guard, Property 38: Gate_Verdict selection prefers the latest pull request verdict regardless of order
  it('Validates: Requirements 24.2 — ties on createdAt break on the greater record id', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.uniqueArray(fc.stringMatching(/^[a-z0-9]{4,10}$/), { minLength: 2, maxLength: 6 }),
        fc.constantFrom(...INSTANTS),
        fc.infiniteStream(decisionRecordArb({ kind: 'VERDICT' })),
        (preflight, ids, instant, template) => {
          const base = template.next().value;
          const records = ids.map((id) => ({
            ...base,
            id,
            preflight,
            verdict: { ...(base.verdict as NonNullable<DecisionRecord['verdict']>), preflight },
            createdAt: instant,
          }));
          const greatest = [...ids].sort().at(-1);
          expect(selectGateVerdict(records)?.id).toBe(greatest);
          expect(selectGateVerdict([...records].reverse())?.id).toBe(greatest);
        },
      ),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 38: Gate_Verdict selection prefers the latest pull request verdict regardless of order
  it('Validates: Requirements 24.2 — either preflight flag marks a record as pre-flight, and the input is untouched', () => {
    fc.assert(
      fc.property(
        decisionRecordArb({ kind: 'VERDICT', preflight: false }),
        decisionRecordArb({ kind: 'VERDICT', preflight: false }),
        fc.constantFrom<'record' | 'verdict'>('record', 'verdict'),
        (pullRequest, other, flagOn) => {
          const older = { ...pullRequest, id: 'pr', createdAt: INSTANTS[0] };
          // `other` is newer but pre-flight by one flag only.
          const newer: DecisionRecord = {
            ...other,
            id: 'plan',
            createdAt: INSTANTS[3],
            preflight: flagOn === 'record',
            verdict: { ...(other.verdict as NonNullable<DecisionRecord['verdict']>), preflight: flagOn === 'verdict' },
          };
          const input = [older, newer];
          const snapshot = JSON.stringify(input);
          expect(selectGateVerdict(input)?.id).toBe('pr');
          expect(JSON.stringify(input)).toBe(snapshot);
        },
      ),
      RUNS,
    );
  });

  it('keeps a VERDICT record without a verdict out of the selection', () => {
    fc.assert(
      fc.property(decisionRecordArb({ kind: 'VERDICT', preflight: false }), (record) => {
        const { verdict: _dropped, ...bare } = record;
        expect(selectGateVerdict([bare])).toBeNull();
      }),
      RUNS,
    );
  });
});
