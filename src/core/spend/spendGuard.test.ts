/**
 * Sanity tests for the LLM spend guard (Req 6.5, 22.6).
 *
 * These pin the behaviour the rest of the coverage path depends on: a call within budget is
 * admitted, a call that would breach the monthly budget or the daily call cap is refused with the
 * reason code the fallback chain expects, reconciliation commits or releases what was reserved,
 * abandoned reservations are reclaimed by their TTL, and no interleaving of those operations lets
 * committed plus outstanding spend past the budget.
 *
 * Every instant here is a literal the test chooses, which is the point of injecting it: the guard
 * reads no clock, so a reservation can be aged three minutes without three minutes passing. The
 * full model-based interleaving search is Property 28; the fixed sequence below is its smoke test.
 */

import { describe, expect, it } from 'vitest';

import { defaultConfiguration } from '../config';
import type { DriftConfiguration, SpendBucket } from '../types';
import {
  WORST_CASE,
  applyReconcile,
  applyReserve,
  callsBucketKey,
  committedUsd,
  cost,
  createInMemoryCounterStore,
  createLlmSpendGuard,
  createShardedCounterStore,
  emptyBucket,
  expireReservations,
  installationOfCallsBucket,
  parseInstant,
  spendBucketKey,
  staticRateTable,
  summarize,
  type CounterStore,
  type GrantedReservation,
  type SpendState,
} from './spendGuard';

const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5';

/** The default rate table: Haiku 5 credits per 1M, Sonnet 20, at $0.10 in / $0.50 out. */
const RATES = defaultConfiguration().llmStaticRates;

/** Worst case for one default-model call under the default token caps: 4000 in, 600 out. */
const HAIKU_WORST_CASE = 0.0035;

const cfg = (overrides: Partial<DriftConfiguration> = {}): DriftConfiguration => ({
  ...defaultConfiguration(),
  ...overrides,
});

const MONTH_INSTANT = '2025-03-10T12:00:00.000Z';
const SPEND_BUCKET = 'spend:production:2025-03';
const CALLS_BUCKET = 'calls:abc123abc123:2025-03-10';

/** A state with the two buckets a reservation touches, optionally pre-loaded. */
const state = (spend: Partial<SpendBucket> = {}, calls: Partial<SpendBucket> = {}): SpendState => ({
  spend: { ...emptyBucket(SPEND_BUCKET), ...spend },
  calls: { ...emptyBucket(CALLS_BUCKET), ...calls },
});

const reserveInput = (overrides: Partial<Parameters<typeof applyReserve>[1]> = {}) => ({
  reservationId: 'r1',
  worstCaseUsd: HAIKU_WORST_CASE,
  budgetUsd: 15,
  dailyCallCap: 200,
  reservationTtlMs: 120_000,
  instant: MONTH_INSTANT,
  ...overrides,
});

describe('cost', () => {
  it('prices a call at $0.10 per input credit and $0.50 per output credit (Req 6.5)', () => {
    // 4000 × 5 / 1e6 credits × $0.10 = $0.002 in; 600 × 5 / 1e6 × $0.50 = $0.0015 out.
    expect(cost(HAIKU, 4000, 600, RATES)).toBeCloseTo(0.0035, 9);
    // Sonnet is four times the credit rate.
    expect(cost(SONNET, 4000, 600, RATES)).toBeCloseTo(0.014, 9);
  });

  it('is zero for a call with no tokens and ignores unusable token counts', () => {
    expect(cost(HAIKU, 0, 0, RATES)).toBe(0);
    expect(cost(HAIKU, Number.NaN, -10, RATES)).toBe(0);
  });

  it('refuses to price a model the rate table does not cover', () => {
    expect(cost('claude-opus-9', 4000, 600, RATES)).toBeNull();
    expect(cost(HAIKU, 4000, 600, {})).toBeNull();
    expect(cost(HAIKU, 4000, 600, null)).toBeNull();
  });

  it('rounds up to the micro-dollar so a reservation never under-prices its call', () => {
    // 1 token × 5 / 1e6 × $0.10 = $0.0000005, which rounds up to $0.000001.
    expect(cost(HAIKU, 1, 0, RATES)).toBe(0.000001);
  });
});

describe('bucket keys', () => {
  it('names the monthly and daily buckets from the UTC event timestamp', () => {
    expect(spendBucketKey('production', MONTH_INSTANT)).toBe(SPEND_BUCKET);
    expect(callsBucketKey('abc123abc123', MONTH_INSTANT)).toBe(CALLS_BUCKET);
  });

  it('resolves a zone offset to UTC before naming the bucket', () => {
    // 23:30 on 31 March at -05:00 is 04:30 on 1 April UTC: the next month's bucket.
    expect(spendBucketKey('staging', '2025-03-31T23:30:00-05:00')).toBe('spend:staging:2025-04');
    expect(callsBucketKey('i1', '2025-03-31T23:30:00-05:00')).toBe('calls:i1:2025-04-01');

    // 00:30 on 1 January at +05:30 is 19:00 on 31 December UTC: the previous year's bucket.
    expect(spendBucketKey('production', '2025-01-01T00:30:00+05:30')).toBe(
      'spend:production:2024-12',
    );
  });

  it('returns null for an instant it cannot read, so the caller denies instead of guessing', () => {
    expect(spendBucketKey('production', 'yesterday')).toBeNull();
    expect(callsBucketKey('i1', '')).toBeNull();
    expect(parseInstant('2025-13-01T00:00:00Z')).toBeNull();
  });

  it('reads the installation id back out of a calls bucket key', () => {
    expect(installationOfCallsBucket(CALLS_BUCKET)).toBe('abc123abc123');
    expect(installationOfCallsBucket(SPEND_BUCKET)).toBeNull();
  });
});

describe('applyReserve', () => {
  it('grants a reservation that fits under the budget and counts the call', () => {
    const transition = applyReserve(state(), reserveInput());

    expect(transition.granted).toBe(true);
    if (!transition.granted) return;

    expect(transition.reservedUsd).toBe(HAIKU_WORST_CASE);
    expect(transition.state.spend.reservations).toEqual([
      { id: 'r1', usd: HAIKU_WORST_CASE, at: MONTH_INSTANT },
    ]);
    expect(transition.state.spend.reservedUsd).toBe(HAIKU_WORST_CASE);
    expect(transition.state.spend.spentUsd).toBe(0);
    expect(transition.state.calls.calls).toBe(1);
  });

  it('refuses a reservation that would breach the monthly budget (LLM_BUDGET_EXHAUSTED)', () => {
    // Two reservations fit in $0.01; the third would reach $0.0105.
    const budgetUsd = 0.01;
    const first = applyReserve(state(), reserveInput({ budgetUsd, reservationId: 'r1' }));
    const second = applyReserve(first.state, reserveInput({ budgetUsd, reservationId: 'r2' }));
    const third = applyReserve(second.state, reserveInput({ budgetUsd, reservationId: 'r3' }));

    expect(first.granted).toBe(true);
    expect(second.granted).toBe(true);
    expect(third.granted).toBe(false);
    if (third.granted) return;

    expect(third.reason).toBe('LLM_BUDGET_EXHAUSTED');
    // The refusal changes nothing: still two reservations, still one dollar amount outstanding.
    expect(third.state.spend.reservations).toHaveLength(2);
    expect(third.state.spend.reservedUsd).toBeCloseTo(0.007, 9);
    expect(third.state.calls.calls).toBe(2);
  });

  it('counts already-committed spend against the budget, not just reservations', () => {
    const transition = applyReserve(
      state({ spentUsd: 0.0099 }),
      reserveInput({ budgetUsd: 0.01 }),
    );

    expect(transition.granted).toBe(false);
    if (transition.granted) return;
    expect(transition.reason).toBe('LLM_BUDGET_EXHAUSTED');
  });

  it('refuses a reservation at the daily call cap (LLM_DAILY_CAP) without committing money', () => {
    const transition = applyReserve(
      state({}, { calls: 3 }),
      reserveInput({ dailyCallCap: 3 }),
    );

    expect(transition.granted).toBe(false);
    if (transition.granted) return;

    expect(transition.reason).toBe('LLM_DAILY_CAP');
    // The money phase ran first and must be rolled back when the call phase refuses.
    expect(transition.state.spend.reservations).toEqual([]);
    expect(transition.state.spend.reservedUsd).toBe(0);
    expect(transition.state.calls.calls).toBe(3);
  });

  it('treats a daily cap of 0 as "no Forge LLM calls"', () => {
    const transition = applyReserve(state(), reserveInput({ dailyCallCap: 0 }));

    expect(transition.granted).toBe(false);
    if (transition.granted) return;
    expect(transition.reason).toBe('LLM_DAILY_CAP');
  });

  it('refuses a reservation id that is already outstanding', () => {
    const first = applyReserve(state(), reserveInput());
    const duplicate = applyReserve(first.state, reserveInput());

    expect(duplicate.granted).toBe(false);
    if (duplicate.granted) return;
    expect(duplicate.reason).toBe('LLM_BUDGET_EXHAUSTED');
    expect(duplicate.state.spend.reservations).toHaveLength(1);
  });

  it('does not mutate the state it was given', () => {
    const before = state();
    const snapshot = structuredClone(before);
    applyReserve(before, reserveInput());

    expect(before).toEqual(snapshot);
  });
});

describe('applyReconcile', () => {
  const granted = (): SpendState => {
    const transition = applyReserve(state(), reserveInput());
    if (!transition.granted) throw new Error('reservation should have been granted');
    return transition.state;
  };

  it('commits the actual cost and releases the reservation', () => {
    const actual = cost(HAIKU, 1200, 300, RATES);
    const transition = applyReconcile(granted(), { reservationId: 'r1', charge: actual });

    expect(transition.applied).toBe(true);
    expect(transition.releasedUsd).toBe(HAIKU_WORST_CASE);
    expect(transition.chargedUsd).toBeCloseTo(actual ?? 0, 9);
    expect(transition.clamped).toBe(false);
    expect(transition.state.spend.reservations).toEqual([]);
    expect(transition.state.spend.reservedUsd).toBe(0);
    expect(transition.state.spend.spentUsd).toBeCloseTo(actual ?? 0, 9);
  });

  it('releases without charge when the request was never sent', () => {
    const transition = applyReconcile(granted(), { reservationId: 'r1', charge: null });

    expect(transition.chargedUsd).toBe(0);
    expect(transition.releasedUsd).toBe(HAIKU_WORST_CASE);
    expect(transition.state.spend.spentUsd).toBe(0);
    expect(transition.state.spend.reservedUsd).toBe(0);
  });

  it('charges the full worst case for a sent call that reported no usage', () => {
    const transition = applyReconcile(granted(), { reservationId: 'r1', charge: WORST_CASE });

    expect(transition.chargedUsd).toBe(HAIKU_WORST_CASE);
    expect(transition.state.spend.spentUsd).toBe(HAIKU_WORST_CASE);
    expect(transition.state.spend.reservedUsd).toBe(0);
  });

  it('caps an actual cost above the reservation and says so', () => {
    const transition = applyReconcile(granted(), { reservationId: 'r1', charge: 1 });

    expect(transition.clamped).toBe(true);
    expect(transition.chargedUsd).toBe(HAIKU_WORST_CASE);
    expect(transition.state.spend.spentUsd).toBe(HAIKU_WORST_CASE);
  });

  it('is a no-op for an id that is not outstanding, so reconciling twice is safe', () => {
    const once = applyReconcile(granted(), { reservationId: 'r1', charge: WORST_CASE });
    const twice = applyReconcile(once.state, { reservationId: 'r1', charge: WORST_CASE });

    expect(twice.applied).toBe(false);
    expect(twice.chargedUsd).toBe(0);
    expect(twice.releasedUsd).toBe(0);
    expect(twice.state.spend.spentUsd).toBe(HAIKU_WORST_CASE);
  });

  it('leaves the daily call count alone', () => {
    const transition = applyReconcile(granted(), { reservationId: 'r1', charge: null });
    expect(transition.state.calls.calls).toBe(1);
  });
});

describe('expireReservations', () => {
  const stale: SpendBucket = {
    ...emptyBucket(SPEND_BUCKET),
    reservations: [{ id: 'abandoned', usd: HAIKU_WORST_CASE, at: MONTH_INSTANT }],
    reservedUsd: HAIKU_WORST_CASE,
  };

  it('keeps a reservation that is still inside its TTL', () => {
    const result = expireReservations(stale, '2025-03-10T12:01:00.000Z', 120_000);

    expect(result.expired).toEqual([]);
    expect(result.bucket.reservedUsd).toBe(HAIKU_WORST_CASE);
  });

  it('reclaims a reservation older than its TTL', () => {
    const result = expireReservations(stale, '2025-03-10T12:03:00.000Z', 120_000);

    expect(result.expired.map((reservation) => reservation.id)).toEqual(['abandoned']);
    expect(result.bucket.reservations).toEqual([]);
    expect(result.bucket.reservedUsd).toBe(0);
  });

  it('keeps a reservation whose timestamp cannot be read rather than guessing it is stale', () => {
    const corrupt: SpendBucket = {
      ...emptyBucket(SPEND_BUCKET),
      reservations: [{ id: 'corrupt', usd: HAIKU_WORST_CASE, at: 'not-an-instant' }],
      reservedUsd: HAIKU_WORST_CASE,
    };

    const result = expireReservations(corrupt, '2026-01-01T00:00:00.000Z', 120_000);
    expect(result.expired).toEqual([]);
    expect(result.bucket.reservedUsd).toBe(HAIKU_WORST_CASE);
  });

  it('lets the next reserve reuse budget an abandoned invocation was holding', () => {
    // A budget with room for exactly one call, already held by an abandoned reservation.
    const budgetUsd = HAIKU_WORST_CASE;
    const blocked = applyReserve(
      { spend: stale, calls: emptyBucket(CALLS_BUCKET) },
      reserveInput({ budgetUsd, instant: '2025-03-10T12:01:00.000Z', reservationId: 'r2' }),
    );
    expect(blocked.granted).toBe(false);

    const afterTtl = applyReserve(
      { spend: stale, calls: emptyBucket(CALLS_BUCKET) },
      reserveInput({ budgetUsd, instant: '2025-03-10T12:03:00.000Z', reservationId: 'r2' }),
    );
    expect(afterTtl.granted).toBe(true);
    expect(afterTtl.state.spend.reservations.map((r) => r.id)).toEqual(['r2']);
  });

  it('commits the expiry even when the reservation that triggered it is then refused', () => {
    // Budget fully committed by past spend: the new reservation cannot fit, but the stale one it
    // expired must still be released, or exhaustion would never clear.
    const transition = applyReserve(
      { spend: { ...stale, spentUsd: 0.01 }, calls: emptyBucket(CALLS_BUCKET) },
      reserveInput({ budgetUsd: 0.01, instant: '2025-03-10T12:05:00.000Z', reservationId: 'r2' }),
    );

    expect(transition.granted).toBe(false);
    if (transition.granted) return;
    expect(transition.reason).toBe('LLM_BUDGET_EXHAUSTED');
    expect(transition.state.spend.reservations).toEqual([]);
    expect(transition.state.spend.reservedUsd).toBe(0);
  });
});

describe('the over-grant invariant', () => {
  const BUDGET = 0.01;

  /** `spentUsd + Σ outstanding reservations`, which must never exceed the budget. */
  const committed = (store: ReturnType<typeof createInMemoryCounterStore>): number => {
    const bucket = store.snapshot()[SPEND_BUCKET];
    return bucket == null ? 0 : committedUsd(bucket);
  };

  it('holds across a fixed interleaving of reserve, reconcile, and expiry', async () => {
    const store = createInMemoryCounterStore();
    const reserve = (reservationId: string, instant = MONTH_INSTANT) =>
      store.reserve({
        spendBucket: SPEND_BUCKET,
        callsBucket: CALLS_BUCKET,
        ...reserveInput({ reservationId, budgetUsd: BUDGET, instant }),
      });
    const reconcile = (reservationId: string, charge: number | typeof WORST_CASE | null) =>
      store.reconcile({ spendBucket: SPEND_BUCKET, reservationId, charge });

    const steps: { label: string; run: () => Promise<unknown> }[] = [
      { label: 'reserve r1', run: () => reserve('r1') },
      { label: 'reserve r2', run: () => reserve('r2') },
      { label: 'reserve r3 (should be refused)', run: () => reserve('r3') },
      { label: 'reconcile r1 with a cheap actual cost', run: () => reconcile('r1', 0.0001) },
      { label: 'reserve r4 in the freed room', run: () => reserve('r4') },
      { label: 'reconcile r2 at worst case', run: () => reconcile('r2', WORST_CASE) },
      { label: 'reconcile r2 again', run: () => reconcile('r2', WORST_CASE) },
      { label: 'reconcile r4 with an inflated actual cost', run: () => reconcile('r4', 5) },
      { label: 'reserve r5 after an expiry window', run: () => reserve('r5', '2025-03-10T12:10:00.000Z') },
      { label: 'release r5 unsent', run: () => reconcile('r5', null) },
    ];

    for (const step of steps) {
      await step.run();
      expect(committed(store), `after ${step.label}`).toBeLessThanOrEqual(BUDGET);
    }

    // The ledger settles: nothing outstanding, and spend is the sum of what was actually charged
    // (r1's $0.0001 + r2's worst case + r4 clamped to its worst case).
    const bucket = store.snapshot()[SPEND_BUCKET];
    expect(bucket?.reservedUsd).toBe(0);
    expect(bucket?.spentUsd).toBeCloseTo(0.0001 + HAIKU_WORST_CASE + HAIKU_WORST_CASE, 9);
  });

  it('holds for the sharded fallback, whose shard budgets sum to the whole budget', async () => {
    const shards = 4;
    const store = createShardedCounterStore({ shards, shardFor: () => 0 });

    // Every reservation is routed to shard 0, which owns a quarter of the budget: $0.0025, room
    // for exactly one $0.0035 call... none, in fact, so the first reservation is already refused.
    const first = await store.reserve({
      spendBucket: SPEND_BUCKET,
      callsBucket: CALLS_BUCKET,
      ...reserveInput({ reservationId: 'r1', budgetUsd: BUDGET }),
    });
    expect(first.granted).toBe(false);

    // Spread across shards, each shard admits what its own slice allows and the total stays under
    // the whole budget.
    const spread = createShardedCounterStore({
      shards,
      shardFor: (reservationId) => Number.parseInt(reservationId.slice(1), 10) % shards,
    });
    for (const id of ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7']) {
      await spread.reserve({
        spendBucket: SPEND_BUCKET,
        callsBucket: CALLS_BUCKET,
        ...reserveInput({ reservationId: id, budgetUsd: 0.02 }),
      });
    }

    const merged = await spread.read({ spendBucket: SPEND_BUCKET });
    expect(committedUsd(merged.spend)).toBeLessThanOrEqual(0.02);
    expect(merged.spend.reservations).toHaveLength(4);
  });
});

describe('summarize', () => {
  it('reports month-to-date spend, outstanding reservations, and calls per installation', () => {
    const summary = summarize({
      spend: {
        ...emptyBucket(SPEND_BUCKET),
        spentUsd: 1.25,
        reservations: [{ id: 'r1', usd: HAIKU_WORST_CASE, at: MONTH_INSTANT }],
      },
      calls: [
        { ...emptyBucket('calls:bbb:2025-03-10'), calls: 7 },
        { ...emptyBucket('calls:aaa:2025-03-10'), calls: 3 },
      ],
      budgetUsd: 15,
      rateSource: 'LIVE',
    });

    expect(summary).toEqual({
      monthToDateUsd: 1.25,
      reservedUsd: HAIKU_WORST_CASE,
      budgetUsd: 15,
      callsTodayByInstall: { aaa: 3, bbb: 7 },
      rateSource: 'LIVE',
    });
    // Installation keys are emitted in sorted order, so the rendered summary is stable.
    expect(Object.keys(summary.callsTodayByInstall)).toEqual(['aaa', 'bbb']);
  });
});

describe('createLlmSpendGuard', () => {
  const ctx = {
    installationId: 'abc123abc123',
    environment: 'production' as const,
    eventTimestamp: MONTH_INSTANT,
  };

  const guardOver = (store: CounterStore, configuration = cfg()) => {
    let next = 0;
    return createLlmSpendGuard({
      store,
      cfg: configuration,
      rates: () => staticRateTable(configuration),
      newReservationId: () => `res-${(next += 1)}`,
    });
  };

  const request = { model: HAIKU, maxInputTokens: 4000, maxOutputTokens: 600 };

  it('reserves the worst case, then commits the actual cost on reconcile', async () => {
    const store = createInMemoryCounterStore();
    const guard = guardOver(store);

    const reservation = await guard.reserve(request, ctx);
    expect(reservation.granted).toBe(true);
    if (!reservation.granted) return;

    expect(reservation.reservedUsd).toBe(HAIKU_WORST_CASE);
    expect(reservation.spendBucket).toBe(SPEND_BUCKET);
    expect(store.snapshot()[SPEND_BUCKET]?.reservedUsd).toBe(HAIKU_WORST_CASE);
    expect(store.snapshot()[CALLS_BUCKET]?.calls).toBe(1);

    await guard.reconcile(reservation, { inputTokens: 1000, outputTokens: 200 });

    const bucket = store.snapshot()[SPEND_BUCKET];
    expect(bucket?.reservedUsd).toBe(0);
    expect(bucket?.spentUsd).toBeCloseTo(cost(HAIKU, 1000, 200, RATES) ?? 0, 9);
  });

  it('charges the worst case for a sent call that never reported usage', async () => {
    const store = createInMemoryCounterStore();
    const guard = guardOver(store);

    const reservation = await guard.reserve(request, ctx);
    if (!reservation.granted) throw new Error('expected a grant');
    await guard.reconcile(reservation, WORST_CASE);

    expect(store.snapshot()[SPEND_BUCKET]?.spentUsd).toBe(HAIKU_WORST_CASE);
  });

  it('refuses once the monthly budget is spent, with LLM_BUDGET_EXHAUSTED', async () => {
    const store = createInMemoryCounterStore([
      { ...emptyBucket(SPEND_BUCKET), spentUsd: 0.009 },
    ]);
    const guard = guardOver(store, cfg({ llmMonthlyBudgetUsd: 0.01 }));

    const reservation = await guard.reserve(request, ctx);
    expect(reservation).toEqual({ granted: false, reason: 'LLM_BUDGET_EXHAUSTED' });
  });

  it('refuses once the installation hits its daily call cap, with LLM_DAILY_CAP', async () => {
    const store = createInMemoryCounterStore([{ ...emptyBucket(CALLS_BUCKET), calls: 2 }]);
    const guard = guardOver(store, cfg({ llmDailyCallCapPerInstall: 2 }));

    const reservation = await guard.reserve(request, ctx);
    expect(reservation).toEqual({ granted: false, reason: 'LLM_DAILY_CAP' });
  });

  it('denies when the ledger cannot be reached, rather than spending blind', async () => {
    const broken: CounterStore = {
      reserve: () => Promise.reject(new Error('sql unavailable')),
      reconcile: () => Promise.reject(new Error('sql unavailable')),
      read: () => Promise.reject(new Error('sql unavailable')),
    };
    const guard = guardOver(broken);

    expect(await guard.reserve(request, ctx)).toEqual({
      granted: false,
      reason: 'LLM_BUDGET_EXHAUSTED',
    });

    // A failed reconcile is survivable: the reservation's TTL releases it.
    const reservation: GrantedReservation = {
      granted: true,
      reservationId: 'res-1',
      reservedUsd: HAIKU_WORST_CASE,
      model: HAIKU,
      spendBucket: SPEND_BUCKET,
    };
    await expect(guard.reconcile(reservation, null)).resolves.toBeUndefined();

    // And an unreadable ledger still renders, against the real budget.
    expect(await guard.usage({ environment: 'production', month: '2025-03' })).toMatchObject({
      monthToDateUsd: 0,
      budgetUsd: 15,
      callsTodayByInstall: {},
    });
  });

  it('denies a model the rate table cannot price, and an unusable event timestamp', async () => {
    const guard = guardOver(createInMemoryCounterStore());

    expect(await guard.reserve({ ...request, model: 'claude-opus-9' }, ctx)).toEqual({
      granted: false,
      reason: 'LLM_BUDGET_EXHAUSTED',
    });
    expect(await guard.reserve(request, { ...ctx, eventTimestamp: 'whenever' })).toEqual({
      granted: false,
      reason: 'LLM_BUDGET_EXHAUSTED',
    });
  });

  it('reports usage for the admin page', async () => {
    const store = createInMemoryCounterStore();
    const guard = guardOver(store);

    const reservation = await guard.reserve(request, ctx);
    if (!reservation.granted) throw new Error('expected a grant');
    await guard.reconcile(reservation, { inputTokens: 4000, outputTokens: 600 });
    const second = await guard.reserve(request, ctx);
    if (!second.granted) throw new Error('expected a grant');

    const summary = await guard.usage({
      environment: 'production',
      month: '2025-03',
      day: '2025-03-10',
    });

    expect(summary.monthToDateUsd).toBe(HAIKU_WORST_CASE);
    expect(summary.reservedUsd).toBe(HAIKU_WORST_CASE);
    expect(summary.budgetUsd).toBe(15);
    expect(summary.callsTodayByInstall).toEqual({ abc123abc123: 2 });
    expect(summary.rateSource).toBe('STATIC');
  });
});

/**
 * Task 8.3: the spend-guard edge cases, exercised through the guard and the stores as the
 * coverage path sees them (Req 6.5). The pure transitions are pinned above; these pin the four
 * fail-safe behaviours that matter when something goes wrong.
 */
describe('spend guard edge cases (Req 6.5)', () => {
  const ctxAt = (eventTimestamp: string) => ({
    installationId: 'abc123abc123',
    environment: 'production' as const,
    eventTimestamp,
  });

  const request = { model: HAIKU, maxInputTokens: 4000, maxOutputTokens: 600 };

  const guardOver = (
    store: CounterStore,
    configuration: DriftConfiguration = cfg(),
    rates: () => ReturnType<typeof staticRateTable> | Promise<ReturnType<typeof staticRateTable>> = () =>
      staticRateTable(configuration),
  ) => {
    let next = 0;
    return createLlmSpendGuard({
      store,
      cfg: configuration,
      rates,
      newReservationId: () => `res-${(next += 1)}`,
    });
  };

  describe('stale reservation expiry', () => {
    const stale: SpendBucket = {
      ...emptyBucket(SPEND_BUCKET),
      reservations: [{ id: 'abandoned', usd: HAIKU_WORST_CASE, at: MONTH_INSTANT }],
    };

    it('keeps a reservation at exactly its TTL and reclaims it one millisecond later', () => {
      const atTtl = expireReservations(stale, '2025-03-10T12:02:00.000Z', 120_000);
      expect(atTtl.expired).toEqual([]);
      expect(atTtl.bucket.reservedUsd).toBe(HAIKU_WORST_CASE);

      const pastTtl = expireReservations(stale, '2025-03-10T12:02:00.001Z', 120_000);
      expect(pastTtl.expired.map((reservation) => reservation.id)).toEqual(['abandoned']);
      expect(pastTtl.bucket.reservedUsd).toBe(0);
    });

    it('reclaims only the stale reservations and keeps the live ones', () => {
      const mixed: SpendBucket = {
        ...emptyBucket(SPEND_BUCKET),
        reservations: [
          { id: 'old', usd: 0.002, at: '2025-03-10T12:00:00.000Z' },
          { id: 'fresh', usd: 0.003, at: '2025-03-10T12:04:00.000Z' },
        ],
      };

      const result = expireReservations(mixed, '2025-03-10T12:05:00.000Z', 120_000);

      expect(result.expired.map((reservation) => reservation.id)).toEqual(['old']);
      expect(result.bucket.reservations.map((reservation) => reservation.id)).toEqual(['fresh']);
      expect(result.bucket.reservedUsd).toBe(0.003);
    });

    it('releases nothing when the current instant or the TTL is unusable', () => {
      expect(expireReservations(stale, 'later', 120_000).expired).toEqual([]);
      expect(expireReservations(stale, '2025-03-10T13:00:00.000Z', Number.NaN).expired).toEqual([]);
      expect(expireReservations(stale, '2025-03-10T13:00:00.000Z', -1).expired).toEqual([]);
    });

    it('frees an abandoned guard reservation for the next call once the TTL has passed', async () => {
      const store = createInMemoryCounterStore();
      // Room for exactly one worst-case call.
      const guard = guardOver(store, cfg({ llmMonthlyBudgetUsd: HAIKU_WORST_CASE }));

      // The invocation is killed before reconcile: the reservation is never released.
      const abandoned = await guard.reserve(request, ctxAt('2025-03-10T12:00:00.000Z'));
      expect(abandoned.granted).toBe(true);

      const inside = await guard.reserve(request, ctxAt('2025-03-10T12:01:00.000Z'));
      expect(inside).toEqual({ granted: false, reason: 'LLM_BUDGET_EXHAUSTED' });

      const after = await guard.reserve(request, ctxAt('2025-03-10T12:03:00.000Z'));
      expect(after.granted).toBe(true);
      expect(store.snapshot()[SPEND_BUCKET]?.reservations).toHaveLength(1);
    });

    it('does not charge an expired reservation, and a late reconcile of it is a no-op', async () => {
      const store = createInMemoryCounterStore();
      const guard = guardOver(store, cfg({ llmMonthlyBudgetUsd: HAIKU_WORST_CASE }));

      const abandoned = await guard.reserve(request, ctxAt('2025-03-10T12:00:00.000Z'));
      if (!abandoned.granted) throw new Error('expected a grant');
      const replacement = await guard.reserve(request, ctxAt('2025-03-10T12:05:00.000Z'));
      if (!replacement.granted) throw new Error('expected a grant');

      // The straggler reports in after its reservation was reclaimed.
      await guard.reconcile(abandoned, WORST_CASE);

      const bucket = store.snapshot()[SPEND_BUCKET];
      expect(bucket?.spentUsd).toBe(0);
      expect(bucket?.reservations.map((reservation) => reservation.id)).toEqual([
        replacement.reservationId,
      ]);
    });
  });

  describe('worst-case charge on timeout', () => {
    it('keeps the worst case committed, so the budget is not handed back to the next call', async () => {
      const store = createInMemoryCounterStore();
      const guard = guardOver(store, cfg({ llmMonthlyBudgetUsd: HAIKU_WORST_CASE }));

      const timedOut = await guard.reserve(request, ctxAt(MONTH_INSTANT));
      if (!timedOut.granted) throw new Error('expected a grant');
      await guard.reconcile(timedOut, WORST_CASE);

      const bucket = store.snapshot()[SPEND_BUCKET];
      expect(bucket?.spentUsd).toBe(HAIKU_WORST_CASE);
      expect(bucket?.reservedUsd).toBe(0);

      // Committed, not released: the sent-but-unanswered call may have been billed in full.
      expect(await guard.reserve(request, ctxAt(MONTH_INSTANT))).toEqual({
        granted: false,
        reason: 'LLM_BUDGET_EXHAUSTED',
      });
    });

    it('releases the budget when the request was never sent, in contrast', async () => {
      const store = createInMemoryCounterStore();
      const guard = guardOver(store, cfg({ llmMonthlyBudgetUsd: HAIKU_WORST_CASE }));

      const unsent = await guard.reserve(request, ctxAt(MONTH_INSTANT));
      if (!unsent.granted) throw new Error('expected a grant');
      await guard.reconcile(unsent, null);

      expect(store.snapshot()[SPEND_BUCKET]?.spentUsd).toBe(0);
      expect((await guard.reserve(request, ctxAt(MONTH_INSTANT))).granted).toBe(true);
    });

    it('falls back to the worst case when the reported usage cannot be priced', async () => {
      const store = createInMemoryCounterStore();
      const guard = guardOver(store);

      const reservation = await guard.reserve(request, ctxAt(MONTH_INSTANT));
      if (!reservation.granted) throw new Error('expected a grant');

      // The handle names a model the rate table does not cover, so the usage cannot be priced.
      await guard.reconcile(
        { ...reservation, model: 'claude-opus-9' },
        { inputTokens: 10, outputTokens: 10 },
      );

      expect(store.snapshot()[SPEND_BUCKET]?.spentUsd).toBe(HAIKU_WORST_CASE);
      expect(store.snapshot()[SPEND_BUCKET]?.reservedUsd).toBe(0);
    });

    it('never charges more than the reservation, even for usage above the token caps', async () => {
      const store = createInMemoryCounterStore();
      const guard = guardOver(store);

      const reservation = await guard.reserve(request, ctxAt(MONTH_INSTANT));
      if (!reservation.granted) throw new Error('expected a grant');
      await guard.reconcile(reservation, { inputTokens: 5_000_000, outputTokens: 5_000_000 });

      expect(store.snapshot()[SPEND_BUCKET]?.spentUsd).toBe(HAIKU_WORST_CASE);
    });
  });

  describe('denial on store error', () => {
    const failing = (fail: () => never | Promise<never>): CounterStore => ({
      reserve: fail,
      reconcile: fail,
      read: fail,
    });

    it('denies with LLM_BUDGET_EXHAUSTED when the store rejects', async () => {
      const guard = guardOver(failing(() => Promise.reject(new Error('sql unavailable'))));
      expect(await guard.reserve(request, ctxAt(MONTH_INSTANT))).toEqual({
        granted: false,
        reason: 'LLM_BUDGET_EXHAUSTED',
      });
    });

    it('denies instead of throwing when the store throws synchronously', async () => {
      const guard = guardOver(
        failing(() => {
          throw new Error('driver crashed');
        }),
      );
      await expect(guard.reserve(request, ctxAt(MONTH_INSTANT))).resolves.toEqual({
        granted: false,
        reason: 'LLM_BUDGET_EXHAUSTED',
      });
    });

    it('denies without touching the store when the rate table cannot be read', async () => {
      let storeCalls = 0;
      const counting: CounterStore = {
        reserve: async () => {
          storeCalls += 1;
          return { granted: true, reservedUsd: 0 };
        },
        reconcile: async () => undefined,
        read: async () => ({ spend: emptyBucket(SPEND_BUCKET), calls: [] }),
      };
      const guard = guardOver(counting, cfg(), () => Promise.reject(new Error('no pricing')));

      expect(await guard.reserve(request, ctxAt(MONTH_INSTANT))).toEqual({
        granted: false,
        reason: 'LLM_BUDGET_EXHAUSTED',
      });
      expect(storeCalls).toBe(0);
    });

    it('survives a failing reconcile and leaves the reservation for the TTL to reclaim', async () => {
      const real = createInMemoryCounterStore();
      const flaky: CounterStore = {
        reserve: (req) => real.reserve(req),
        reconcile: () => Promise.reject(new Error('sql unavailable')),
        read: (req) => real.read(req),
      };
      const guard = guardOver(flaky);

      const reservation = await guard.reserve(request, ctxAt(MONTH_INSTANT));
      if (!reservation.granted) throw new Error('expected a grant');
      await expect(
        guard.reconcile(reservation, { inputTokens: 100, outputTokens: 100 }),
      ).resolves.toBeUndefined();

      // Still held at its worst case: the budget is not silently handed back.
      expect(real.snapshot()[SPEND_BUCKET]?.reservedUsd).toBe(HAIKU_WORST_CASE);
    });

    it('survives a rate table that fails while pricing the reconcile', async () => {
      const store = createInMemoryCounterStore();
      let reads = 0;
      const guard = guardOver(store, cfg(), () => {
        reads += 1;
        if (reads > 1) throw new Error('pricing went away');
        return staticRateTable(cfg());
      });

      const reservation = await guard.reserve(request, ctxAt(MONTH_INSTANT));
      if (!reservation.granted) throw new Error('expected a grant');
      await expect(
        guard.reconcile(reservation, { inputTokens: 100, outputTokens: 100 }),
      ).resolves.toBeUndefined();
    });
  });

  describe('a daily cap of 0 disables Forge LLM calls', () => {
    it('denies every call with LLM_DAILY_CAP and reserves no money', async () => {
      const store = createInMemoryCounterStore();
      const guard = guardOver(store, cfg({ llmDailyCallCapPerInstall: 0 }));

      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect(await guard.reserve(request, ctxAt(MONTH_INSTANT))).toEqual({
          granted: false,
          reason: 'LLM_DAILY_CAP',
        });
      }

      const snapshot = store.snapshot();
      expect(snapshot[SPEND_BUCKET]?.reservations ?? []).toEqual([]);
      expect(snapshot[SPEND_BUCKET]?.reservedUsd ?? 0).toBe(0);
      expect(snapshot[SPEND_BUCKET]?.spentUsd ?? 0).toBe(0);
      expect(snapshot[CALLS_BUCKET]?.calls ?? 0).toBe(0);
    });

    it('still reports the daily cap, not the budget, when the budget is also exhausted', async () => {
      // Money is checked first, so an exhausted budget wins; with money available, cap 0 decides.
      const store = createInMemoryCounterStore();
      const guard = guardOver(store, cfg({ llmDailyCallCapPerInstall: 0, llmMonthlyBudgetUsd: 15 }));
      const result = await guard.reserve(request, ctxAt(MONTH_INSTANT));
      expect(result).toEqual({ granted: false, reason: 'LLM_DAILY_CAP' });
    });

    it('disables calls on the sharded fallback store as well', async () => {
      const store = createShardedCounterStore({ shards: 4 });
      const guard = guardOver(store, cfg({ llmDailyCallCapPerInstall: 0 }));

      expect(await guard.reserve(request, ctxAt(MONTH_INSTANT))).toEqual({
        granted: false,
        reason: 'LLM_DAILY_CAP',
      });
      const merged = await store.read({ spendBucket: SPEND_BUCKET });
      expect(merged.spend.reservations).toEqual([]);
    });

    it('treats a negative or non-numeric daily cap the same way, never as unlimited', () => {
      for (const dailyCallCap of [-5, Number.NaN]) {
        const transition = applyReserve(state(), reserveInput({ dailyCallCap }));
        expect(transition.granted).toBe(false);
        if (transition.granted) return;
        expect(transition.reason).toBe('LLM_DAILY_CAP');
      }
    });
  });
});
