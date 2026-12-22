/**
 * Arbitraries for the LLM spend-accounting models (Req 6.5).
 *
 * Bucket keys are built from a generated UTC month or day rather than from the clock, matching
 * the guard's rule that buckets derive from the caller-supplied event timestamp. A spend bucket
 * carries money and no calls; a daily-cap bucket carries calls and no money. `reservedUsd`
 * always equals the sum of the outstanding reservations, which is the invariant `reserve` and
 * `reconcile` have to preserve.
 */

import fc from 'fast-check';

import type { Environment, SpendBucket, SpendReservation, SpendSummary } from '../../src/core/types';
import { ENVIRONMENTS } from '../../src/core/types';
import { idArb, installationIdArb, isoInstantArb } from './primitives';

export const environmentArb = (): fc.Arbitrary<Environment> => fc.constantFrom(...ENVIRONMENTS);

const pad = (value: number): string => String(value).padStart(2, '0');

/** A `YYYY-MM` month key. */
export const monthKeyArb = (): fc.Arbitrary<string> =>
  fc
    .tuple(fc.integer({ min: 2025, max: 2027 }), fc.integer({ min: 1, max: 12 }))
    .map(([year, month]) => `${year}-${pad(month)}`);

/** A `YYYY-MM-DD` day key; days stay at or below 28 so every month is valid. */
export const dayKeyArb = (): fc.Arbitrary<string> =>
  fc
    .tuple(monthKeyArb(), fc.integer({ min: 1, max: 28 }))
    .map(([month, day]) => `${month}-${pad(day)}`);

/** A `spend:{env}:{YYYY-MM}` bucket key. */
export const spendBucketKeyArb = (): fc.Arbitrary<string> =>
  fc.tuple(environmentArb(), monthKeyArb()).map(([environment, month]) => `spend:${environment}:${month}`);

/** A `calls:{installationId}:{YYYY-MM-DD}` bucket key. */
export const callsBucketKeyArb = (): fc.Arbitrary<string> =>
  fc
    .tuple(installationIdArb(), dayKeyArb())
    .map(([installationId, day]) => `calls:${installationId}:${day}`);

/** An outstanding worst-case reservation in cents-precision dollars. */
export const spendReservationArb = (): fc.Arbitrary<SpendReservation> =>
  fc.record({
    id: idArb(),
    usd: fc.integer({ min: 1, max: 500 }).map((cents) => cents / 100),
    at: isoInstantArb(),
  });

const roundCents = (usd: number): number => Math.round(usd * 100) / 100;

/** A monthly spend bucket: money and reservations, no calls. */
export const spendMoneyBucketArb = (): fc.Arbitrary<SpendBucket> =>
  fc
    .tuple(
      spendBucketKeyArb(),
      fc.integer({ min: 0, max: 1500 }),
      fc.array(spendReservationArb(), { maxLength: 4 }),
    )
    .map(([bucket, spentCents, reservations]) => ({
      bucket,
      spentUsd: spentCents / 100,
      reservedUsd: roundCents(reservations.reduce((total, r) => total + r.usd, 0)),
      calls: 0,
      reservations,
    }));

/** A daily call-cap bucket: calls only. */
export const callsBucketArb = (): fc.Arbitrary<SpendBucket> =>
  fc.tuple(callsBucketKeyArb(), fc.integer({ min: 0, max: 400 })).map(([bucket, calls]) => ({
    bucket,
    spentUsd: 0,
    reservedUsd: 0,
    calls,
    reservations: [],
  }));

export const spendBucketArb = (): fc.Arbitrary<SpendBucket> =>
  fc.oneof(spendMoneyBucketArb(), callsBucketArb());

/** What the admin page shows: month-to-date spend against the budget, plus today's calls. */
export const spendSummaryArb = (): fc.Arbitrary<SpendSummary> =>
  fc
    .tuple(
      fc.integer({ min: 0, max: 2000 }),
      fc.integer({ min: 0, max: 500 }),
      fc.integer({ min: 0, max: 20_000 }),
      fc.array(fc.tuple(installationIdArb(), fc.integer({ min: 0, max: 400 })), { maxLength: 3 }),
      fc.constantFrom<SpendSummary['rateSource']>('LIVE', 'STATIC'),
    )
    .map(([spentCents, reservedCents, budgetCents, calls, rateSource]) => ({
      monthToDateUsd: spentCents / 100,
      reservedUsd: reservedCents / 100,
      budgetUsd: budgetCents / 100,
      callsTodayByInstall: Object.fromEntries(calls),
      rateSource,
    }));
