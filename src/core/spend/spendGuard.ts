/**
 * `LlmSpendGuard`: the cap on Forge LLM spend and per-installation call volume (Req 6.5, 22.6).
 *
 * The guard decides one thing: whether a `FORGE_LLM` coverage call may happen. It sits beside the
 * deterministic scorer rather than inside it, so a denial never changes the arithmetic of a
 * Drift_Score — it only routes Criteria_Coverage down the fallback chain with
 * `LLM_BUDGET_EXHAUSTED` or `LLM_DAILY_CAP`, which can make a verdict stricter but never looser.
 *
 * ## The money model
 *
 * Two buckets per request, named from the caller-supplied event timestamp in UTC:
 *
 * - `spend:{environment}:{YYYY-MM}` — dollars, capped by `llmMonthlyBudgetUsd` (default 15), one
 *   bucket per app environment per calendar month.
 * - `calls:{installationId}:{YYYY-MM-DD}` — a call count, capped by
 *   `llmDailyCallCapPerInstall` (default 200, where 0 disables Forge LLM calls entirely), one
 *   bucket per installation per calendar day.
 *
 * A call is paid for in two steps. `reserve` prices the **worst case** from the token caps and
 * admits the call only if the worst case still fits under the budget; `reconcile` then swaps that
 * reservation for what the call actually cost (or releases it when the request was never sent).
 * Reserve-then-reconcile is what keeps concurrent Forge invocations honest: every in-flight call
 * is already charged at its maximum while it runs, so two calls can never both be admitted
 * against the same remaining dollar.
 *
 * ## The safety invariant
 *
 * > `spentUsd + Σ outstanding reservations ≤ budgetUsd` holds after every transition, for every
 * > interleaving of reserve, reconcile, and expiry.
 *
 * Four design choices carry that invariant (it is Property 28's subject, and the reason this
 * module is written as a state transition rather than as read-then-write logic):
 *
 * 1. **Admission is a single test over the full committed-plus-reserved total.** A reservation is
 *    granted only when `spent + reserved + worstCase ≤ budget`, and granting is the same step as
 *    recording the reservation. There is no window in which a call has been admitted but not yet
 *    accounted for.
 * 2. **`reservedUsd` is derived, never accumulated.** Every transition recomputes it as the sum of
 *    the outstanding reservations, so a dropped, duplicated, or half-applied update cannot leave a
 *    counter that under-reports what is in flight.
 * 3. **Reconciliation can only lower the total.** The actual cost is capped at the reservation it
 *    replaces (`chargedUsd ≤ releasedUsd`). An LLM that reports more tokens than its own caps
 *    allow therefore cannot push committed spend past the budget after the fact; the shortfall is
 *    reported as `clamped` for visibility instead of being billed.
 * 4. **Money is counted in integer micro-dollars.** Admission compares integers, so the invariant
 *    is exact rather than true-up-to-floating-point-error, and repeated reserve/reconcile cycles
 *    cannot drift a bucket upward one epsilon at a time. Costs round *up* to the micro-dollar, so
 *    a reservation never under-prices the call it admits.
 *
 * ## The pure/impure boundary
 *
 * Everything above {@link CounterStore} is a pure function: a current-state snapshot plus an
 * injected instant in, a new snapshot plus an outcome out. No clock, no randomness, no platform
 * imports (Req 8.5, 8.7) — the reservation id and the event timestamp are supplied by the caller.
 *
 * {@link CounterStore} is the whole of the impure surface, and it owns exactly two
 * responsibilities the core cannot provide: **persistence** and **atomicity**. The Forge SQL store
 * (`src/adapters/storage/sqlCounterStore.ts`) implements it with one row per bucket and a single
 * conditional `UPDATE` per bucket inside a transaction, where zero affected rows is the denial —
 * the SQL expression of {@link applyReserve}'s admission test. The KVS fallback implements the
 * same interface over sharded counters with compare-and-set retries.
 *
 * {@link createInMemoryCounterStore} and {@link createShardedCounterStore} are in-process models
 * of those two stores, built from the same pure transitions. They mirror the conditional-update
 * semantics the adapters must reproduce, which makes them both the reference for the adapter and
 * the system under test for the model-based property.
 *
 * Deviation from the design pseudocode, deliberately: reservation expiry **commits** even when the
 * reservation that triggered it is then denied. The pseudocode rolls the whole transaction back on
 * denial, which would make exhaustion self-perpetuating — stale reservations would hold the budget
 * closed, and every attempt to reclaim them would be rolled back by the denial it caused. The
 * two-phase rollback the pseudocode exists for is kept: a money reservation granted before the
 * daily-cap check fails is released, not committed.
 */

import type {
  DriftConfiguration,
  Environment,
  ModelRate,
  ReasonCode,
  SpendBucket,
  SpendReservation,
  SpendSummary,
} from '../types';

/* -------------------------------------------------------------------------- */
/* Money                                                                      */
/* -------------------------------------------------------------------------- */

/** Micro-dollars per dollar. All accounting arithmetic happens in this integer unit. */
const MICROS_PER_USD = 1_000_000;

/** Forge credit prices: $0.10 per input credit, $0.50 per output credit (design, Req 6.5). */
export const USD_PER_INPUT_CREDIT = 0.1;
export const USD_PER_OUTPUT_CREDIT = 0.5;

/** Credits are quoted per million tokens. */
const TOKENS_PER_RATE_UNIT = 1_000_000;

/** Dollars as integer micro-dollars; a non-finite or negative amount counts as nothing. */
const toMicros = (usd: number): number =>
  typeof usd === 'number' && Number.isFinite(usd) && usd > 0 ? Math.round(usd * MICROS_PER_USD) : 0;

/** Integer micro-dollars back to dollars. */
const fromMicros = (micros: number): number => micros / MICROS_PER_USD;

/** A token count from a provider or a configuration field; anything unusable counts as zero. */
const tokenCount = (value: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

/* -------------------------------------------------------------------------- */
/* Rates                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The per-model credit rates in force, and where they came from: `LIVE` when `@forge/llm`
 * pricing was readable, `STATIC` when `llmStaticRates` was used instead. The source is shown on
 * the admin page, because a stale static table is the one way a correctly enforced budget can
 * still mis-price a call.
 */
export interface RateTable {
  rates: Record<string, ModelRate>;
  source: SpendSummary['rateSource'];
}

/**
 * How the guard obtains the rate table. The adapter's loader caches `@forge/llm` pricing for
 * `llmRateCacheTtlMs` and falls back to `cfg.llmStaticRates`, so it may be async and may fail;
 * a failure denies the call rather than guessing a price (see {@link createLlmSpendGuard}).
 */
export type RateTableSource = () => RateTable | Promise<RateTable>;

/** A rate table built from the configured fallback rates. */
export const staticRateTable = (cfg: DriftConfiguration): RateTable => ({
  rates: cfg.llmStaticRates ?? {},
  source: 'STATIC',
});

/**
 * The dollar cost of a call: `in × inCreditsPer1M / 1e6 × $0.10 + out × outCreditsPer1M / 1e6 ×
 * $0.50` (design, Req 6.5).
 *
 * Returns `null` when the model is absent from the rate table. A call the guard cannot price is a
 * call it cannot bound, so the caller denies rather than admitting unpriced spend;
 * `validateConfiguration` already requires the static table to price both configured models
 * (Req 9.2), which makes a `null` here either a live table missing an entry or a model id the app
 * did not choose.
 *
 * The result is rounded **up** to the micro-dollar. Worst-case pricing that rounded down would
 * admit a call whose actual cost could exceed its reservation, and rounding is what makes repeated
 * costs identical rather than drifting with floating-point error.
 */
export const cost = (
  model: string,
  inputTokens: number,
  outputTokens: number,
  rates: Record<string, ModelRate> | null | undefined,
): number | null => {
  const rate = rates == null ? undefined : rates[model];
  if (rate == null) return null;

  const inCredits = tokenCount(rate.inCreditsPer1M);
  const outCredits = tokenCount(rate.outCreditsPer1M);
  const usd =
    (tokenCount(inputTokens) * inCredits * USD_PER_INPUT_CREDIT) / TOKENS_PER_RATE_UNIT +
    (tokenCount(outputTokens) * outCredits * USD_PER_OUTPUT_CREDIT) / TOKENS_PER_RATE_UNIT;

  return fromMicros(Math.ceil(usd * MICROS_PER_USD));
};

/* -------------------------------------------------------------------------- */
/* Instants and bucket keys                                                   */
/* -------------------------------------------------------------------------- */

/**
 * An ISO-8601 instant: `YYYY-MM-DD` with an optional time, optional fractional seconds, and an
 * optional `Z` or `±HH:MM` offset. A bare date or a time without an offset is read as UTC.
 */
const ISO_INSTANT =
  /^(\d{4,})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?(Z|z|[+-]\d{2}:?\d{2})?$/;

const MS_PER_DAY = 86_400_000;

/** Floor division, so negative epoch days (instants before 1970) land on the earlier day. */
const floorDiv = (value: number, divisor: number): number => Math.floor(value / divisor);

/**
 * Days between 1970-01-01 and the given proleptic-Gregorian date (Howard Hinnant's
 * `days_from_civil`). Hand-rolled rather than taken from `Date`, because the core may not
 * construct one (Req 8.7) and because integer arithmetic over civil fields is exactly reproducible.
 * Out-of-range day or month values normalize, the way a calendar does: month 13 is the next
 * January, 31 June is 1 July.
 */
const daysFromCivil = (year: number, month: number, day: number): number => {
  const shiftedYear = month <= 2 ? year - 1 : year;
  const era = floorDiv(shiftedYear, 400);
  const yearOfEra = shiftedYear - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + floorDiv(yearOfEra, 4) - floorDiv(yearOfEra, 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
};

/** The inverse of {@link daysFromCivil} (Hinnant's `civil_from_days`). */
const civilFromDays = (epochDays: number): { year: number; month: number; day: number } => {
  const shifted = epochDays + 719_468;
  const era = floorDiv(shifted, 146_097);
  const dayOfEra = shifted - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36_524) -
      Math.floor(dayOfEra / 146_096)) /
      365,
  );
  const year = yearOfEra + era * 400;
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const monthPrime = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * monthPrime + 2) / 5) + 1;
  const month = monthPrime + (monthPrime < 10 ? 3 : -9);
  return { year: month <= 2 ? year + 1 : year, month, day };
};

/** A caller-supplied instant, resolved to UTC. */
export interface UtcInstant {
  epochMs: number;
  /** UTC calendar fields, which is what the bucket keys are named from. */
  year: number;
  month: number;
  day: number;
}

const digits = (value: string | undefined, fallback = 0): number =>
  value == null || value === '' ? fallback : Number.parseInt(value, 10);

/** Milliseconds from an ISO fractional-second group of any length, truncated (not rounded). */
const fractionMs = (fraction: string | undefined): number =>
  fraction == null ? 0 : Math.floor(Number.parseInt(fraction.padEnd(3, '0').slice(0, 3), 10));

/** The UTC offset of an ISO zone designator, in milliseconds. */
const offsetMs = (zone: string | undefined): number => {
  if (zone == null || zone === 'Z' || zone === 'z') return 0;
  const sign = zone.startsWith('-') ? -1 : 1;
  const body = zone.slice(1).replace(':', '');
  return sign * (digits(body.slice(0, 2)) * 3_600_000 + digits(body.slice(2, 4)) * 60_000);
};

/**
 * Parse an ISO-8601 instant into epoch milliseconds plus its UTC calendar fields, or `null` when
 * the string is not an instant at all.
 *
 * Pure: a string in, a number and three integers out. This is the only time handling the guard
 * does — the instant itself always arrives from the request (`ctx.eventTimestamp`), never from the
 * clock, which is what lets a replayed request land in exactly the same buckets as the original
 * (Req 18.5, 22.6).
 */
export const parseInstant = (iso: string): UtcInstant | null => {
  if (typeof iso !== 'string') return null;
  const match = ISO_INSTANT.exec(iso.trim());
  if (match == null) return null;

  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  const monthValue = digits(month);
  const dayValue = digits(day);
  if (monthValue < 1 || monthValue > 12 || dayValue < 1 || dayValue > 31) return null;

  const hours = digits(hour);
  const minutes = digits(minute);
  const seconds = digits(second);
  if (hours > 24 || minutes > 59 || seconds > 60) return null;

  const epochMs =
    daysFromCivil(digits(year), monthValue, dayValue) * MS_PER_DAY +
    hours * 3_600_000 +
    minutes * 60_000 +
    seconds * 1000 +
    fractionMs(fraction) -
    offsetMs(zone);

  // Recomputed from the resolved instant rather than taken from the literal, so an offset that
  // crosses midnight (or a month boundary) names the UTC bucket the design asks for.
  return { epochMs, ...civilFromDays(floorDiv(epochMs, MS_PER_DAY)) };
};

const pad = (value: number, width: number): string => String(value).padStart(width, '0');

/** `YYYY-MM` in UTC. */
export const utcMonth = (instant: UtcInstant): string =>
  `${pad(instant.year, 4)}-${pad(instant.month, 2)}`;

/** `YYYY-MM-DD` in UTC. */
export const utcDay = (instant: UtcInstant): string =>
  `${utcMonth(instant)}-${pad(instant.day, 2)}`;

/** The monthly money bucket key, or `null` when the instant is unusable. */
export const spendBucketKey = (environment: Environment, eventTimestamp: string): string | null => {
  const instant = parseInstant(eventTimestamp);
  return instant == null ? null : `spend:${environment}:${utcMonth(instant)}`;
};

/** The daily per-installation call bucket key, or `null` when the instant is unusable. */
export const callsBucketKey = (installationId: string, eventTimestamp: string): string | null => {
  const instant = parseInstant(eventTimestamp);
  return instant == null ? null : `calls:${installationId}:${utcDay(instant)}`;
};

/** The installation id embedded in a `calls:{installationId}:{YYYY-MM-DD}` key, if it is one. */
export const installationOfCallsBucket = (bucket: string): string | null => {
  const parts = typeof bucket === 'string' ? bucket.split(':') : [];
  if (parts.length < 3 || parts[0] !== 'calls') return null;
  return parts.slice(1, -1).join(':');
};

/** The day key embedded in a `calls:{installationId}:{YYYY-MM-DD}` key, if it is one. */
const dayOfCallsBucket = (bucket: string): string | null => {
  const parts = typeof bucket === 'string' ? bucket.split(':') : [];
  if (parts.length < 3 || parts[0] !== 'calls') return null;
  return parts[parts.length - 1] ?? null;
};

/* -------------------------------------------------------------------------- */
/* Bucket state                                                               */
/* -------------------------------------------------------------------------- */

/** An empty bucket, which is what an absent row or key means (buckets are created lazily). */
export const emptyBucket = (bucket: string): SpendBucket => ({
  bucket,
  spentUsd: 0,
  reservedUsd: 0,
  calls: 0,
  reservations: [],
});

/**
 * A bucket with its derived fields recomputed and its stored numbers made safe: `reservedUsd` is
 * the sum of the outstanding reservations, counters are non-negative, and reservations carrying an
 * unusable amount are dropped.
 *
 * Deriving `reservedUsd` instead of trusting it is invariant 2 from the module note. A stored
 * counter that had drifted below the true outstanding total — a lost update, a half-applied
 * retry — would quietly grant budget that is already committed; here it cannot, because the
 * counter is rebuilt from the reservations themselves on every transition.
 */
const normalizeBucket = (bucket: SpendBucket): SpendBucket => {
  // A zero-dollar reservation is kept: a free model, or a call capped at no tokens, still has to
  // be reconcilable by id. Only unusable rows are dropped.
  const reservations = (bucket.reservations ?? []).filter(
    (reservation) =>
      reservation != null &&
      typeof reservation.id === 'string' &&
      reservation.id !== '' &&
      Number.isFinite(reservation.usd) &&
      reservation.usd >= 0,
  );
  const reservedMicros = reservations.reduce(
    (total, reservation) => total + toMicros(reservation.usd),
    0,
  );

  return {
    bucket: bucket.bucket,
    spentUsd: fromMicros(toMicros(bucket.spentUsd)),
    reservedUsd: fromMicros(reservedMicros),
    calls: Number.isFinite(bucket.calls) && bucket.calls > 0 ? Math.floor(bucket.calls) : 0,
    reservations,
  };
};

/**
 * Drop reservations older than `ttlMs` relative to `instant`, reclaiming the budget they hold.
 *
 * Stale reservations are the cost of reserving before the call: a Forge invocation that is killed
 * between `reserve` and `reconcile` leaves its worst-case charge outstanding forever otherwise.
 * `llmReservationTtlMs` (default 120 s) is the bound on how long a coverage call can plausibly
 * still be in flight, so anything older is certainly finished and certainly unreconciled.
 *
 * A reservation whose `at` cannot be parsed is **kept**, not reclaimed: releasing a reservation
 * whose age is unknown could release a live one and over-grant against it, and a month-keyed
 * bucket rolls over on its own, so corrupt data self-heals within the month instead of being
 * cleared by a guess.
 */
export const expireReservations = (
  bucket: SpendBucket,
  instant: string,
  ttlMs: number,
): { bucket: SpendBucket; expired: SpendReservation[] } => {
  const normalized = normalizeBucket(bucket);
  const now = parseInstant(instant);
  const ttl = typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : null;
  if (now == null || ttl == null) return { bucket: normalized, expired: [] };

  const expired: SpendReservation[] = [];
  const live: SpendReservation[] = [];
  for (const reservation of normalized.reservations) {
    const takenAt = parseInstant(reservation.at);
    if (takenAt != null && now.epochMs - takenAt.epochMs > ttl) expired.push(reservation);
    else live.push(reservation);
  }

  if (expired.length === 0) return { bucket: normalized, expired: [] };
  return { bucket: normalizeBucket({ ...normalized, reservations: live }), expired };
};

/* -------------------------------------------------------------------------- */
/* Reserve and reconcile: the pure transitions                                */
/* -------------------------------------------------------------------------- */

/** The two ways a reservation can be refused, both of them Verdict reason codes. */
export type SpendDenialReason = Extract<ReasonCode, 'LLM_BUDGET_EXHAUSTED' | 'LLM_DAILY_CAP'>;

/**
 * The pair of buckets one reservation touches: the environment's month of dollars and the
 * installation's day of calls. This is the whole state the transitions read and rewrite.
 */
export interface SpendState {
  spend: SpendBucket;
  calls: SpendBucket;
}

/** Everything {@link applyReserve} needs beyond the state: the price, the caps, and the instant. */
export interface ReserveTransitionInput {
  /** Caller-supplied, because the core has no random source; must be unique per reservation. */
  reservationId: string;
  /** Worst-case cost of the call being admitted, from {@link cost} over the token caps. */
  worstCaseUsd: number;
  budgetUsd: number;
  dailyCallCap: number;
  reservationTtlMs: number;
  /** `ctx.eventTimestamp`: names the buckets, ages the reservations, stamps the new one. */
  instant: string;
}

/** The outcome of {@link applyReserve}, carrying the state to commit in either branch. */
export type ReserveTransition =
  | { granted: true; reservationId: string; reservedUsd: number; state: SpendState }
  | { granted: false; reason: SpendDenialReason; state: SpendState };

const cap = (value: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

/**
 * Expire stale reservations, then admit or refuse one call (Req 6.5).
 *
 * The admission test, in integer micro-dollars:
 * `spent + reserved + worstCase ≤ budget` and `calls + 1 ≤ dailyCap`. The money check runs first
 * and the call check second, matching the adapter's two conditional statements; when the second
 * refuses, the first is **not** committed, which is the rollback the design's transaction
 * provides. Expiry commits in both branches (see the module note).
 *
 * Refusals, all of them fail-safe rather than best-effort:
 *
 * - worst case over the remaining budget → `LLM_BUDGET_EXHAUSTED`
 * - call count at the daily cap, which a cap of 0 reaches immediately → `LLM_DAILY_CAP`
 * - an unusable worst-case price, or a reservation id already outstanding in this bucket →
 *   `LLM_BUDGET_EXHAUSTED`, because accounting that cannot be trusted must not authorize spend. A
 *   duplicate id in particular would make reconciliation release the wrong reservation, so the
 *   call is refused rather than admitted into ambiguous bookkeeping.
 *
 * Neither argument is mutated; the returned state is a fresh pair of buckets.
 */
export const applyReserve = (
  state: SpendState,
  input: ReserveTransitionInput,
): ReserveTransition => {
  const expiry = expireReservations(state.spend, input.instant, input.reservationTtlMs);
  const spend = expiry.bucket;
  const calls = normalizeBucket(state.calls);
  const settled: SpendState = { spend, calls };

  const worstMicros = toMicros(input.worstCaseUsd);
  const budgetMicros = toMicros(input.budgetUsd);
  const duplicate = spend.reservations.some(
    (reservation) => reservation.id === input.reservationId,
  );

  if (typeof input.reservationId !== 'string' || input.reservationId === '' || duplicate) {
    return { granted: false, reason: 'LLM_BUDGET_EXHAUSTED', state: settled };
  }
  if (!Number.isFinite(input.worstCaseUsd) || input.worstCaseUsd < 0) {
    return { granted: false, reason: 'LLM_BUDGET_EXHAUSTED', state: settled };
  }
  if (toMicros(spend.spentUsd) + toMicros(spend.reservedUsd) + worstMicros > budgetMicros) {
    return { granted: false, reason: 'LLM_BUDGET_EXHAUSTED', state: settled };
  }
  if (calls.calls + 1 > Math.floor(cap(input.dailyCallCap))) {
    return { granted: false, reason: 'LLM_DAILY_CAP', state: settled };
  }

  const reservation: SpendReservation = {
    id: input.reservationId,
    usd: fromMicros(worstMicros),
    at: input.instant,
  };

  return {
    granted: true,
    reservationId: input.reservationId,
    reservedUsd: reservation.usd,
    state: {
      spend: normalizeBucket({ ...spend, reservations: [...spend.reservations, reservation] }),
      calls: { ...calls, calls: calls.calls + 1 },
    },
  };
};

/**
 * Charge the reservation its worst case, for a call that was sent but whose usage never came back.
 * A timed-out call may still have been billed, so the conservative reading is that it cost the
 * maximum it was allowed to.
 */
export const WORST_CASE = 'WORST_CASE' as const;

/**
 * What a reservation is reconciled to: a dollar amount priced from the returned token usage,
 * {@link WORST_CASE} for a call that was sent but did not report usage, or `null` to release the
 * reservation because the request never left the app.
 */
export type ReconcileCharge = number | typeof WORST_CASE | null;

/** Input to {@link applyReconcile}. */
export interface ReconcileTransitionInput {
  reservationId: string;
  charge: ReconcileCharge;
}

/** The outcome of {@link applyReconcile}. */
export interface ReconcileTransition {
  state: SpendState;
  /** False when the id is not outstanding: already reconciled, or expired by TTL. */
  applied: boolean;
  /** The reservation amount returned to the budget. */
  releasedUsd: number;
  /** What was committed to `spentUsd`; never more than `releasedUsd`. */
  chargedUsd: number;
  /** True when an actual cost above the reservation was capped at it (invariant 3). */
  clamped: boolean;
}

/**
 * Replace an outstanding reservation with what the call actually cost (Req 6.5).
 *
 * `null` releases it outright (the request was never sent, so it cost nothing), {@link WORST_CASE}
 * commits the full reservation, and a number commits that amount **capped at the reservation**.
 * The cap is invariant 3: the reservation is the only amount admission ever tested against the
 * budget, so committing more than it would retroactively break the budget. When the cap bites,
 * `clamped` says so rather than the overage being billed silently.
 *
 * Unknown ids are a no-op, which makes reconciliation idempotent and safe after a TTL expiry:
 * reconciling twice, or reconciling a reservation the next `reserve` already reclaimed, cannot
 * double-release budget or charge a reservation that is no longer held.
 *
 * The daily call count is deliberately not refunded. The cap counts calls the guard *authorized*,
 * which is the quantity the design's `reconcile` leaves untouched; refunding would need a second
 * conditional statement whose retry could double-apply, for the sake of returning a call slot the
 * day's bucket will drop at midnight anyway.
 */
export const applyReconcile = (
  state: SpendState,
  input: ReconcileTransitionInput,
): ReconcileTransition => {
  const spend = normalizeBucket(state.spend);
  const calls = normalizeBucket(state.calls);
  const reservation = spend.reservations.find(
    (candidate) => candidate.id === input.reservationId,
  );

  if (reservation == null) {
    return {
      state: { spend, calls },
      applied: false,
      releasedUsd: 0,
      chargedUsd: 0,
      clamped: false,
    };
  }

  const reservedMicros = toMicros(reservation.usd);
  const requestedMicros =
    input.charge === WORST_CASE
      ? reservedMicros
      : input.charge == null
        ? 0
        : toMicros(input.charge);
  const chargedMicros = Math.min(requestedMicros, reservedMicros);

  return {
    state: {
      spend: normalizeBucket({
        ...spend,
        spentUsd: fromMicros(toMicros(spend.spentUsd) + chargedMicros),
        reservations: spend.reservations.filter(
          (candidate) => candidate.id !== input.reservationId,
        ),
      }),
      calls,
    },
    applied: true,
    releasedUsd: fromMicros(reservedMicros),
    chargedUsd: fromMicros(chargedMicros),
    clamped: requestedMicros > reservedMicros,
  };
};

/**
 * Committed plus outstanding dollars in a bucket — the quantity the budget bounds, and what the
 * over-grant property asserts against.
 */
export const committedUsd = (bucket: SpendBucket): number => {
  const normalized = normalizeBucket(bucket);
  return fromMicros(toMicros(normalized.spentUsd) + toMicros(normalized.reservedUsd));
};

/* -------------------------------------------------------------------------- */
/* Summary                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The admin page and dashboard view of spend (Req 9.1, 19.4): month-to-date dollars, dollars
 * reserved right now, the budget they are measured against, today's call count per installation,
 * and whether the prices behind all of it were live or static.
 *
 * Installation keys are inserted in sorted order so the rendered summary — and any snapshot of it
 * — is identical for identical input.
 */
export const summarize = (input: {
  spend: SpendBucket;
  calls: readonly SpendBucket[];
  budgetUsd: number;
  rateSource: SpendSummary['rateSource'];
}): SpendSummary => {
  const spend = normalizeBucket(input.spend);
  const callsByInstall = new Map<string, number>();

  for (const bucket of input.calls ?? []) {
    if (bucket == null) continue;
    const installationId = installationOfCallsBucket(bucket.bucket);
    if (installationId == null) continue;
    const normalized = normalizeBucket(bucket);
    callsByInstall.set(
      installationId,
      (callsByInstall.get(installationId) ?? 0) + normalized.calls,
    );
  }

  const callsTodayByInstall: Record<string, number> = {};
  for (const installationId of [...callsByInstall.keys()].sort()) {
    callsTodayByInstall[installationId] = callsByInstall.get(installationId) ?? 0;
  }

  return {
    monthToDateUsd: spend.spentUsd,
    reservedUsd: spend.reservedUsd,
    budgetUsd: fromMicros(toMicros(input.budgetUsd)),
    callsTodayByInstall,
    rateSource: input.rateSource,
  };
};

/* -------------------------------------------------------------------------- */
/* The impure boundary: CounterStore                                          */
/* -------------------------------------------------------------------------- */

/** A reserve request as it crosses into storage: bucket keys, the price, and the caps. */
export interface CounterStoreReserveRequest extends ReserveTransitionInput {
  spendBucket: string;
  callsBucket: string;
}

/** A reserve outcome as it comes back from storage, without the state the store keeps. */
export type CounterStoreReserveOutcome =
  | { granted: true; reservedUsd: number }
  | { granted: false; reason: SpendDenialReason };

export interface CounterStoreReconcileRequest extends ReconcileTransitionInput {
  spendBucket: string;
}

/** Which buckets {@link CounterStore.read} should return. */
export interface CounterStoreReadRequest {
  spendBucket: string;
  /** `YYYY-MM-DD`; when set, only call buckets for that day are returned. */
  day?: string;
}

export interface CounterStoreReadResult {
  spend: SpendBucket;
  calls: SpendBucket[];
}

/**
 * Persistence and atomicity for the spend buckets — the entire impure surface of the guard.
 *
 * The contract an implementation must honour, because the safety invariant rests on it:
 *
 * - `reserve` applies {@link applyReserve} **atomically** against the current stored state. Read,
 *   decide, and write must not be separable by a concurrent invocation: in Forge SQL that is one
 *   conditional `UPDATE` per bucket inside a transaction, where zero affected rows is the denial
 *   and the money update is rolled back if the call-count update then refuses. Expiry commits
 *   regardless of the outcome.
 * - Buckets are created lazily; an absent bucket reads as {@link emptyBucket}.
 * - `reconcile` applies {@link applyReconcile} atomically and is idempotent in the reservation id.
 * - Every method may reject. The guard treats a rejection from `reserve` as a denial (it cannot
 *   prove there is budget left) and a rejection from `reconcile` as survivable (the TTL reclaims
 *   the reservation). Nothing here may throw synchronously in a way the guard cannot catch.
 */
export interface CounterStore {
  reserve(request: CounterStoreReserveRequest): Promise<CounterStoreReserveOutcome>;
  reconcile(request: CounterStoreReconcileRequest): Promise<void>;
  read(request: CounterStoreReadRequest): Promise<CounterStoreReadResult>;
}

/** A {@link CounterStore} that keeps its buckets in process, for models and tests. */
export interface InMemoryCounterStore extends CounterStore {
  /** The stored buckets, cloned, keyed as stored. */
  snapshot(): Record<string, SpendBucket>;
}

const cloneBucket = (bucket: SpendBucket): SpendBucket => ({
  ...bucket,
  reservations: bucket.reservations.map((reservation) => ({ ...reservation })),
});

/** Stands in for the call bucket in reconciliation, which only ever touches the money bucket. */
const CALLS_PLACEHOLDER = 'calls:none:0000-00-00';

/**
 * A single-row-per-bucket counter store held in memory: the reference model for the Forge SQL
 * store (Req 6.5, 22.6).
 *
 * It mirrors the conditional-update semantics the SQL adapter must reproduce, which is what makes
 * it worth having in the core rather than in test support: the model-based property drives this
 * and the adapter through the same command sequences and compares them. Each method decides and
 * writes without an intervening `await`, so on a single-threaded runtime the whole transition is
 * atomic — the same guarantee the SQL transaction gives across concurrent invocations.
 *
 * It never over-grants, by construction: every transition goes through {@link applyReserve}.
 */
export const createInMemoryCounterStore = (
  seed: readonly SpendBucket[] = [],
): InMemoryCounterStore => {
  const buckets = new Map<string, SpendBucket>();
  for (const bucket of seed) buckets.set(bucket.bucket, normalizeBucket(cloneBucket(bucket)));

  const load = (key: string): SpendBucket => buckets.get(key) ?? emptyBucket(key);

  return {
    reserve: async (request) => {
      const transition = applyReserve(
        { spend: load(request.spendBucket), calls: load(request.callsBucket) },
        request,
      );
      buckets.set(request.spendBucket, transition.state.spend);
      buckets.set(request.callsBucket, transition.state.calls);
      return transition.granted
        ? { granted: true, reservedUsd: transition.reservedUsd }
        : { granted: false, reason: transition.reason };
    },

    reconcile: async (request) => {
      // Reconciliation touches the money bucket only — the daily call count is not refunded — so
      // the transition is handed a placeholder call bucket and its (unchanged) result is dropped.
      const transition = applyReconcile(
        { spend: load(request.spendBucket), calls: emptyBucket(CALLS_PLACEHOLDER) },
        request,
      );
      buckets.set(request.spendBucket, transition.state.spend);
    },

    read: async (request) => ({
      spend: cloneBucket(load(request.spendBucket)),
      calls: [...buckets.values()]
        .filter((bucket) => {
          const day = dayOfCallsBucket(bucket.bucket);
          return day != null && (request.day == null || day === request.day);
        })
        .map(cloneBucket)
        .sort((left, right) => left.bucket.localeCompare(right.bucket)),
    }),

    snapshot: () =>
      Object.fromEntries(
        [...buckets.entries()]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, bucket]) => [key, cloneBucket(bucket)]),
      ),
  };
};

/** How a reservation is assigned to a shard. Deterministic, so a replayed id lands identically. */
export type ShardSelector = (reservationId: string, shards: number) => number;

/** FNV-1a over the reservation id: no clock, no randomness, even spread across shards. */
export const hashShardSelector: ShardSelector = (reservationId, shards) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < reservationId.length; index += 1) {
    hash ^= reservationId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return shards <= 1 ? 0 : hash % shards;
};

/**
 * Split an integer total across `shards`, giving the remainder to the lowest-numbered shards, so
 * the shard budgets sum to **exactly** the total. A plain `floor(total / shards)` would under-use
 * the budget; a `ceil` would let the shards collectively exceed it.
 */
const shardShare = (total: number, shards: number, shard: number): number => {
  const base = Math.floor(total / shards);
  return base + (shard < total % shards ? 1 : 0);
};

/**
 * The KVS fallback model: N shards per bucket, each enforcing its own slice of the budget and of
 * the daily cap (Req 6.5).
 *
 * Sharding exists because KVS has no transaction: concurrent invocations contend on one key, and
 * compare-and-set retries on a single counter serialize every call in the app. Splitting the
 * bucket into N keys spreads the contention, at the cost of utilization — a reservation routed to
 * an exhausted shard is refused even when another shard still has room. Because the slices sum to
 * exactly the budget, the global invariant survives sharding: each shard caps its own committed
 * plus outstanding total, so the sum across shards cannot exceed the budget.
 *
 * What this model does not reproduce is the real KVS store's compare-and-set window. Per the
 * design, that path can overshoot a shard by at most one in-flight worst case under a lost update
 * (bounded by `N × maxReservationUsd` overall, surfaced on the admin page); the adapter's retry
 * loop narrows it and the model, being atomic per shard, closes it entirely.
 *
 * `read` merges the shards back into the logical bucket the caller asked about, so a summary over
 * a sharded store reads the same as one over the single-row store. `snapshot` is the raw view and
 * is keyed per shard (`{bucket}#{n}`).
 */
export const createShardedCounterStore = (options: {
  shards: number;
  shardFor?: ShardSelector;
  seed?: readonly SpendBucket[];
}): InMemoryCounterStore => {
  const shards = Math.max(1, Math.floor(cap(options.shards)) || 1);
  const shardFor = options.shardFor ?? hashShardSelector;
  const inner = createInMemoryCounterStore(options.seed);
  const shardKey = (bucket: string, shard: number): string => `${bucket}#${shard}`;

  /** Merge shard rows back into the one logical bucket a caller asked about. */
  const merge = (bucket: string, rows: readonly SpendBucket[]): SpendBucket =>
    normalizeBucket({
      bucket,
      spentUsd: fromMicros(rows.reduce((total, row) => total + toMicros(row.spentUsd), 0)),
      reservedUsd: 0,
      calls: rows.reduce((total, row) => total + row.calls, 0),
      reservations: rows.flatMap((row) => row.reservations),
    });

  const logicalKey = (shardedKey: string): string => shardedKey.split('#')[0] ?? shardedKey;

  return {
    reserve: async (request) => {
      const shard = Math.abs(Math.floor(shardFor(request.reservationId, shards))) % shards;
      return inner.reserve({
        ...request,
        spendBucket: shardKey(request.spendBucket, shard),
        callsBucket: shardKey(request.callsBucket, shard),
        budgetUsd: fromMicros(shardShare(toMicros(request.budgetUsd), shards, shard)),
        dailyCallCap: shardShare(Math.floor(cap(request.dailyCallCap)), shards, shard),
      });
    },

    reconcile: async (request) => {
      // The reservation lives on whichever shard admitted it; the selector is deterministic, but
      // a changed shard count must not orphan a reservation, so every shard is offered the id and
      // the unknown-id no-op makes the misses harmless.
      for (let shard = 0; shard < shards; shard += 1) {
        await inner.reconcile({ ...request, spendBucket: shardKey(request.spendBucket, shard) });
      }
    },

    read: async (request) => {
      const stored = Object.values(inner.snapshot());
      const spendRows = stored.filter(
        (row) => logicalKey(row.bucket) === request.spendBucket,
      );
      const callRows = new Map<string, SpendBucket[]>();
      for (const row of stored) {
        const logical = logicalKey(row.bucket);
        const day = dayOfCallsBucket(logical);
        if (day == null || (request.day != null && day !== request.day)) continue;
        callRows.set(logical, [...(callRows.get(logical) ?? []), row]);
      }

      return {
        spend: merge(request.spendBucket, spendRows),
        calls: [...callRows.keys()]
          .sort()
          .map((logical) => merge(logical, callRows.get(logical) ?? [])),
      };
    },

    snapshot: inner.snapshot,
  };
};

/* -------------------------------------------------------------------------- */
/* The guard                                                                  */
/* -------------------------------------------------------------------------- */

/** Where a call is being made from, and when (design: `CoverageContext`). */
export interface SpendContext {
  installationId: string;
  environment: Environment;
  /** From the request, never the clock: names the buckets and stamps the reservation (Req 22.6). */
  eventTimestamp: string;
}

/** The call being priced: the model it will run on and the token caps it will run under. */
export interface ReserveRequest {
  model: string;
  maxInputTokens: number;
  maxOutputTokens: number;
}

/** Token usage as the LLM reports it. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/**
 * A granted reservation. Everything `reconcile` needs travels on this handle — bucket, model, and
 * the amount held — so the guard keeps no state between the two calls and a replayed or retried
 * invocation cannot reconcile against the wrong bucket.
 */
export interface GrantedReservation {
  granted: true;
  reservationId: string;
  reservedUsd: number;
  model: string;
  spendBucket: string;
}

/** A refused reservation; `reason` becomes the Verdict reason code for the coverage fallback. */
export interface DeniedReservation {
  granted: false;
  reason: SpendDenialReason;
}

export type ReserveResult = GrantedReservation | DeniedReservation;

/** What `reconcile` is told about the call: actual usage, sent-but-unknown, or never sent. */
export type ReconcileUsage = TokenUsage | typeof WORST_CASE | null;

/**
 * The spend gate in front of the `FORGE_LLM` coverage provider (design: `LlmSpendGuard`).
 *
 * Reserve before the call, reconcile after it, always — a reservation that is never reconciled
 * holds its worst case until the TTL reclaims it, which costs the budget real headroom in the
 * meantime.
 */
export interface LlmSpendGuard {
  reserve(request: ReserveRequest, ctx: SpendContext): Promise<ReserveResult>;
  reconcile(reservation: GrantedReservation, usage: ReconcileUsage): Promise<void>;
  usage(ctx: { environment: Environment; month: string; day?: string }): Promise<SpendSummary>;
}

/** Everything the guard needs from outside the core. */
export interface SpendGuardDeps {
  store: CounterStore;
  cfg: DriftConfiguration;
  /** The rate table in force; may be async and may fail. */
  rates: RateTableSource;
  /** Unique id per reservation, from the adapter (the core has no random source). */
  newReservationId: () => string;
}

const denied = (reason: SpendDenialReason): DeniedReservation => ({ granted: false, reason });

/**
 * Build the guard over a {@link CounterStore} (Req 6.5, 22.6).
 *
 * `reserve` prices the worst case from the token caps, names the two buckets from
 * `ctx.eventTimestamp`, and asks the store to apply the transition atomically. It refuses — never
 * throws — whenever it cannot establish that there is budget: an unreadable rate table, a model
 * the table does not price, an unparsable event timestamp, or a store that rejects. All of those
 * surface as `LLM_BUDGET_EXHAUSTED`, which routes Criteria_Coverage to the DETERMINISTIC provider
 * or to EXCLUDED, so an unavailable spend ledger degrades the score instead of spending blind.
 *
 * The worst case is priced at the larger of the request's token caps and the configured ones. The
 * request value governs the call and the configured value is what the adapter truncates to, so
 * taking the larger of the two cannot under-reserve whichever one actually binds — and a
 * reservation that bounds the call is what invariant 3 needs to be able to cap the actual charge.
 *
 * `reconcile` prices the reported usage with the model recorded on the handle, falls back to the
 * full worst case when it cannot price it, and swallows store failures: the coverage result is
 * already computed by then, and failing the request over a bookkeeping write would turn a
 * successful assessment into a degraded verdict. The reservation's TTL is the backstop.
 */
export const createLlmSpendGuard = (deps: SpendGuardDeps): LlmSpendGuard => {
  const { store, cfg, rates, newReservationId } = deps;

  return {
    reserve: async (request, ctx) => {
      try {
        const table = await rates();
        const maxInputTokens = Math.max(
          tokenCount(request.maxInputTokens),
          tokenCount(cfg.llmMaxInputTokens),
        );
        const maxOutputTokens = Math.max(
          tokenCount(request.maxOutputTokens),
          tokenCount(cfg.llmMaxOutputTokens),
        );
        const worstCaseUsd = cost(request.model, maxInputTokens, maxOutputTokens, table?.rates);
        const spendBucket = spendBucketKey(ctx.environment, ctx.eventTimestamp);
        const callsBucket = callsBucketKey(ctx.installationId, ctx.eventTimestamp);

        if (worstCaseUsd == null || spendBucket == null || callsBucket == null) {
          return denied('LLM_BUDGET_EXHAUSTED');
        }

        const reservationId = newReservationId();
        const outcome = await store.reserve({
          spendBucket,
          callsBucket,
          reservationId,
          worstCaseUsd,
          budgetUsd: cfg.llmMonthlyBudgetUsd,
          dailyCallCap: cfg.llmDailyCallCapPerInstall,
          reservationTtlMs: cfg.llmReservationTtlMs,
          instant: ctx.eventTimestamp,
        });

        return outcome.granted
          ? {
              granted: true,
              reservationId,
              reservedUsd: outcome.reservedUsd,
              model: request.model,
              spendBucket,
            }
          : denied(outcome.reason);
      } catch {
        return denied('LLM_BUDGET_EXHAUSTED');
      }
    },

    reconcile: async (reservation, usage) => {
      try {
        let charge: ReconcileCharge;
        if (usage == null) {
          charge = null;
        } else if (usage === WORST_CASE) {
          charge = WORST_CASE;
        } else {
          const table = await rates();
          charge =
            cost(reservation.model, usage.inputTokens, usage.outputTokens, table?.rates) ??
            WORST_CASE;
        }

        await store.reconcile({
          spendBucket: reservation.spendBucket,
          reservationId: reservation.reservationId,
          charge,
        });
      } catch {
        // Bookkeeping only: the assessment is already in hand, and the reservation's TTL releases
        // what this write would have released.
      }
    },

    usage: async (ctx) => {
      const spendBucket = `spend:${ctx.environment}:${ctx.month}`;
      try {
        const state = await store.read({ spendBucket, day: ctx.day });
        const table = await rates();
        return summarize({
          spend: state.spend,
          calls: state.calls,
          budgetUsd: cfg.llmMonthlyBudgetUsd,
          rateSource: table?.source ?? 'STATIC',
        });
      } catch {
        // An unreadable ledger is reported as an empty one against the real budget rather than
        // failing the admin page; the caps themselves are enforced by `reserve`, not by this view.
        return summarize({
          spend: emptyBucket(spendBucket),
          calls: [],
          budgetUsd: cfg.llmMonthlyBudgetUsd,
          rateSource: 'STATIC',
        });
      }
    },
  };
};
