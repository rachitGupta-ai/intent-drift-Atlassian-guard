/**
 * Sanity tests for the Forge SQL spend counter store (Req 6.5, 22.3).
 *
 * The store's job is to make one decision atomically — may this LLM call be admitted — so these
 * tests check the mechanism, not just the outcome: the admission is a single conditional statement
 * whose zero-affected-rows case *is* the denial, the claim row is released when a later gate
 * refuses, and expiry survives the denial it causes.
 *
 * Two kinds of fake are used, deliberately:
 *
 * - {@link createFakeSqlEngine} interprets this store's statements with MySQL's semantics
 *   (primary-key conflicts, conditional `UPDATE` affected-row counts, correlated sums). It lets a
 *   real command sequence run against real statement shapes and be compared against the core's
 *   in-process reference model, `createInMemoryCounterStore`.
 * - `vi.mock('@forge/sql')` covers the thin SDK seam: `prepare` / `bindParams` / `execute`,
 *   affected-row extraction, and the migration runner. No database is contacted.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createInMemoryCounterStore,
  emptyBucket,
  WORST_CASE,
  type CounterStore,
  type CounterStoreReserveRequest,
} from '../../core/spend/spendGuard';
import type { SpendBucket } from '../../core/types';

import {
  SPEND_STATEMENTS,
  SqlCounterStoreError,
  createForgeSqlExecutor,
  createSqlCounterStore,
  type SqlExecutor,
  type SqlParameter,
} from './sqlCounterStore';
import { SPEND_MIGRATIONS, runSpendMigrations } from './spendSchema';

const forgeSql = vi.hoisted(() => ({
  prepare: vi.fn(),
  executeRaw: vi.fn(),
  enqueue: vi.fn(),
  run: vi.fn(),
}));

vi.mock('@forge/sql', () => ({
  sql: { prepare: forgeSql.prepare, executeRaw: forgeSql.executeRaw },
  migrationRunner: { enqueue: forgeSql.enqueue, run: forgeSql.run },
}));

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const SPEND_BUCKET = 'spend:production:2025-03';
const CALLS_BUCKET = 'calls:abc123:2025-03-10';
const INSTANT = '2025-03-10T12:00:00.000Z';
const TTL_MS = 120_000;

/** Worst case for one default-model call: 4000 in / 600 out on Haiku at 5 credits per 1M. */
const WORST = 0.0035;

const reserveRequest = (
  overrides: Partial<CounterStoreReserveRequest> = {},
): CounterStoreReserveRequest => ({
  spendBucket: SPEND_BUCKET,
  callsBucket: CALLS_BUCKET,
  reservationId: 'r1',
  worstCaseUsd: WORST,
  budgetUsd: 15,
  dailyCallCap: 200,
  reservationTtlMs: TTL_MS,
  instant: INSTANT,
  ...overrides,
});

/* -------------------------------------------------------------------------- */
/* A MySQL-semantics fake for this store's statements                         */
/* -------------------------------------------------------------------------- */

interface SpendRowState {
  spentMicros: number;
  reservedMicros: number;
  rev: number;
}

interface ReservationRowState {
  bucket: string;
  id: string;
  usdMicros: number;
  takenAt: string;
  takenAtMs: number | null;
}

interface FakeEngine {
  executor: SqlExecutor;
  /** Every statement issued, in order, as `{ statement, params }`. */
  log: { statement: string; params: readonly SqlParameter[] }[];
  /** Statement labels in order, for asserting sequence and transaction boundaries. */
  labels(): string[];
  /** Make the next execution of `statement` reject once. */
  failOnce(statement: string, error?: Error): void;
  spend: Map<string, SpendRowState>;
  calls: Map<string, { calls: number }>;
  reservations: Map<string, ReservationRowState>;
}

const reservationKey = (bucket: string, id: string): string => `${bucket}\u0000${id}`;

/** A `LIKE` pattern as a regular expression, with `%` and `_` as the only metacharacters. */
const likeToRegExp = (pattern: string): RegExp =>
  new RegExp(
    `^${pattern
      .split('')
      .map((character) => {
        if (character === '%') return '.*';
        if (character === '_') return '.';
        return character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      })
      .join('')}$`,
  );

const label = (statement: string): string => {
  const entry = Object.entries(SPEND_STATEMENTS).find(([, value]) => value === statement);
  return entry?.[0] ?? 'UNKNOWN';
};

const asNumber = (value: SqlParameter | undefined): number =>
  typeof value === 'number' ? value : Number(value ?? 0);

const asText = (value: SqlParameter | undefined): string => (typeof value === 'string' ? value : '');

/**
 * An in-process engine that applies this store's statements the way MySQL would: unique-key
 * conflicts on the claim, affected-row counts that reflect whether a conditional `UPDATE` matched
 * and changed a row, and correlated `SUM` over the reservation rows.
 *
 * Writing the fake at the statement level rather than stubbing the store's internals is what makes
 * these tests about the SQL: if the admission statement stopped testing the budget in its `WHERE`
 * clause, the engine would stop denying.
 */
const createFakeSqlEngine = (seed: {
  spend?: Record<string, Partial<SpendRowState>>;
  calls?: Record<string, number>;
  reservations?: ReservationRowState[];
} = {}): FakeEngine => {
  const spend = new Map<string, SpendRowState>();
  const calls = new Map<string, { calls: number }>();
  const reservations = new Map<string, ReservationRowState>();
  const log: { statement: string; params: readonly SqlParameter[] }[] = [];
  const failures = new Map<string, Error>();

  for (const [bucket, row] of Object.entries(seed.spend ?? {})) {
    spend.set(bucket, { spentMicros: 0, reservedMicros: 0, rev: 0, ...row });
  }
  for (const [bucket, count] of Object.entries(seed.calls ?? {})) {
    calls.set(bucket, { calls: count });
  }
  for (const row of seed.reservations ?? []) {
    reservations.set(reservationKey(row.bucket, row.id), { ...row });
  }

  const outstanding = (bucket: string): number =>
    [...reservations.values()]
      .filter((row) => row.bucket === bucket)
      .reduce((total, row) => total + row.usdMicros, 0);

  const run = (statement: string, params: readonly SqlParameter[]): unknown => {
    log.push({ statement, params });
    const failure = failures.get(statement);
    if (failure != null) {
      failures.delete(statement);
      throw failure;
    }

    switch (statement) {
      case SPEND_STATEMENTS.ensureSpendBucket: {
        const bucket = asText(params[0]);
        if (spend.has(bucket)) return 0;
        spend.set(bucket, { spentMicros: 0, reservedMicros: 0, rev: 0 });
        return 1;
      }

      case SPEND_STATEMENTS.ensureCallsBucket: {
        const bucket = asText(params[0]);
        if (calls.has(bucket)) return 0;
        calls.set(bucket, { calls: 0 });
        return 1;
      }

      case SPEND_STATEMENTS.expireReservations: {
        const bucket = asText(params[0]);
        const cutoff = asNumber(params[1]);
        let deleted = 0;
        for (const [key, row] of [...reservations.entries()]) {
          if (row.bucket === bucket && row.takenAtMs != null && row.takenAtMs < cutoff) {
            reservations.delete(key);
            deleted += 1;
          }
        }
        return deleted;
      }

      case SPEND_STATEMENTS.resyncReserved: {
        const row = spend.get(asText(params[0]));
        if (row == null) return 0;
        row.reservedMicros = outstanding(asText(params[0]));
        row.rev += 1;
        return 1;
      }

      case SPEND_STATEMENTS.claimReservation: {
        const bucket = asText(params[0]);
        const id = asText(params[1]);
        const key = reservationKey(bucket, id);
        if (reservations.has(key)) return 0;
        reservations.set(key, {
          bucket,
          id,
          usdMicros: asNumber(params[2]),
          takenAt: asText(params[3]),
          takenAtMs: params[4] == null ? null : asNumber(params[4]),
        });
        return 1;
      }

      case SPEND_STATEMENTS.admitReservation: {
        const bucket = asText(params[0]);
        const budget = asNumber(params[1]);
        const row = spend.get(bucket);
        if (row == null) return 0;
        const reserved = outstanding(bucket);
        if (row.spentMicros + reserved > budget) return 0;
        row.reservedMicros = reserved;
        row.rev += 1;
        return 1;
      }

      case SPEND_STATEMENTS.countCall: {
        const row = calls.get(asText(params[0]));
        if (row == null) return 0;
        if (row.calls + 1 > asNumber(params[1])) return 0;
        row.calls += 1;
        return 1;
      }

      case SPEND_STATEMENTS.releaseReservation:
        return reservations.delete(reservationKey(asText(params[0]), asText(params[1]))) ? 1 : 0;

      case SPEND_STATEMENTS.chargeSpend: {
        const row = spend.get(asText(params[1]));
        if (row == null) return 0;
        row.spentMicros += asNumber(params[0]);
        row.rev += 1;
        return 1;
      }

      case SPEND_STATEMENTS.selectReservation: {
        const row = reservations.get(reservationKey(asText(params[0]), asText(params[1])));
        return row == null ? [] : [{ usd_micros: row.usdMicros }];
      }

      case SPEND_STATEMENTS.selectSpend: {
        const bucket = asText(params[0]);
        const row = spend.get(bucket);
        return row == null ? [] : [{ bucket, spent_micros: row.spentMicros }];
      }

      case SPEND_STATEMENTS.selectReservations: {
        const bucket = asText(params[0]);
        return [...reservations.values()]
          .filter((row) => row.bucket === bucket)
          .sort((left, right) => left.id.localeCompare(right.id))
          .map((row) => ({
            reservation_id: row.id,
            usd_micros: row.usdMicros,
            taken_at: row.takenAt,
          }));
      }

      case SPEND_STATEMENTS.selectCalls: {
        const matcher = likeToRegExp(asText(params[0]));
        return [...calls.entries()]
          .filter(([bucket]) => matcher.test(bucket))
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([bucket, row]) => ({ bucket, calls: row.calls }));
      }

      default:
        throw new Error(`fake engine received an unknown statement: ${statement}`);
    }
  };

  return {
    executor: {
      update: async (statement, params = []) => {
        const result = run(statement, params);
        return typeof result === 'number' ? result : 0;
      },
      select: async (statement, params = []) => {
        const result = run(statement, params);
        return (Array.isArray(result) ? result : []) as never[];
      },
      raw: async (statement) => {
        log.push({ statement, params: [] });
        const failure = failures.get(statement);
        if (failure != null) {
          failures.delete(statement);
          throw failure;
        }
      },
    },
    log,
    labels: () => log.map((entry) => label(entry.statement)),
    failOnce: (statement, error = new Error('sql unavailable')) => {
      failures.set(statement, error);
    },
    spend,
    calls,
    reservations,
  };
};

const storeOver = (engine: FakeEngine, transactionMode?: 'STATEMENT' | 'EXPLICIT'): CounterStore =>
  createSqlCounterStore({ executor: engine.executor, transactionMode });

/* -------------------------------------------------------------------------- */
/* Statement shape                                                            */
/* -------------------------------------------------------------------------- */

describe('statement shape', () => {
  it('admits a reservation with one conditional UPDATE whose WHERE clause is the budget test', () => {
    const statement = SPEND_STATEMENTS.admitReservation;

    // The predicate — committed plus outstanding against the budget — lives in the statement, not
    // in TypeScript. This is what makes zero affected rows a denial rather than a coincidence.
    expect(statement).toContain('UPDATE llm_spend s');
    expect(statement).toContain('s.spent_micros + (SELECT COALESCE(SUM(r.usd_micros), 0)');
    expect(statement).toMatch(/<= \?/);
    // Outstanding spend is summed from the reservation rows, never read from the mirrored column.
    expect(statement).not.toMatch(/WHERE[\s\S]*s\.reserved_micros/);
    // A row that matches always changes, so a matched predicate always reports one affected row.
    expect(statement).toContain('s.rev = s.rev + 1');
  });

  it('gates the daily cap with the same conditional-update pattern', () => {
    expect(SPEND_STATEMENTS.countCall).toContain('SET calls = calls + 1');
    expect(SPEND_STATEMENTS.countCall).toContain('WHERE bucket = ? AND calls + 1 <= ?');
  });

  it('claims a reservation id exclusively and creates buckets lazily', () => {
    expect(SPEND_STATEMENTS.claimReservation).toContain('ON DUPLICATE KEY UPDATE reservation_id');
    expect(SPEND_STATEMENTS.ensureSpendBucket).toContain('ON DUPLICATE KEY UPDATE bucket = bucket');
    expect(SPEND_STATEMENTS.ensureCallsBucket).toContain('ON DUPLICATE KEY UPDATE bucket = bucket');
  });

  it('keeps a reservation whose instant could not be parsed out of the expiry predicate', () => {
    expect(SPEND_STATEMENTS.expireReservations).toContain('taken_at_ms IS NOT NULL');
    expect(SPEND_STATEMENTS.expireReservations).toContain('taken_at_ms < ?');
  });

  it('uses one query per statement and binds every value, per Forge SQL limits', () => {
    for (const [name, statement] of Object.entries(SPEND_STATEMENTS)) {
      expect(statement, name).not.toContain(';');
      // No string interpolation of caller data: every variable is a bound parameter. The only
      // interpolated identifiers are the table and column names from the schema module.
      expect(statement, name).not.toMatch(/'\s*\$\{/);
    }
    for (const migration of SPEND_MIGRATIONS) {
      expect(migration.statement, migration.name).not.toContain(';');
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Reserve                                                                    */
/* -------------------------------------------------------------------------- */

describe('reserve', () => {
  it('grants a reservation that fits under the budget and the daily cap', async () => {
    const engine = createFakeSqlEngine();
    const store = storeOver(engine);

    const outcome = await store.reserve(reserveRequest());

    expect(outcome).toEqual({ granted: true, reservedUsd: WORST });
    expect(engine.labels()).toEqual([
      'ensureSpendBucket',
      'ensureCallsBucket',
      // Stale reservations are reclaimed by the next reserve on the bucket, before the gates.
      'expireReservations',
      'claimReservation',
      'admitReservation',
      'countCall',
    ]);
    expect(engine.spend.get(SPEND_BUCKET)).toMatchObject({ spentMicros: 0, reservedMicros: 3500 });
    expect(engine.calls.get(CALLS_BUCKET)).toEqual({ calls: 1 });
  });

  it('creates both buckets lazily on first touch', async () => {
    const engine = createFakeSqlEngine();
    expect(engine.spend.size).toBe(0);
    expect(engine.calls.size).toBe(0);

    await storeOver(engine).reserve(reserveRequest());

    expect([...engine.spend.keys()]).toEqual([SPEND_BUCKET]);
    expect([...engine.calls.keys()]).toEqual([CALLS_BUCKET]);
  });

  it('denies when the admission UPDATE affects zero rows, and releases the claim', async () => {
    // $0.004 committed against a $0.005 budget leaves $0.001: less than the $0.0035 worst case.
    const engine = createFakeSqlEngine({ spend: { [SPEND_BUCKET]: { spentMicros: 4000 } } });
    const store = storeOver(engine);

    const outcome = await store.reserve(reserveRequest({ budgetUsd: 0.005 }));

    expect(outcome).toEqual({ granted: false, reason: 'LLM_BUDGET_EXHAUSTED' });
    expect(engine.labels()).toContain('admitReservation');
    // The claim row must not survive its own denial, or it would hold headroom for a call that
    // never happened until the TTL reclaimed it.
    expect(engine.reservations.size).toBe(0);
    expect(engine.spend.get(SPEND_BUCKET)).toMatchObject({ reservedMicros: 0 });
  });

  it('never admits two calls that cannot both fit, whichever order they arrive in', async () => {
    // A budget of exactly one worst case: the second reservation must be refused.
    const engine = createFakeSqlEngine();
    const store = storeOver(engine);

    const first = await store.reserve(reserveRequest({ reservationId: 'a', budgetUsd: WORST }));
    const second = await store.reserve(reserveRequest({ reservationId: 'b', budgetUsd: WORST }));

    expect(first).toEqual({ granted: true, reservedUsd: WORST });
    expect(second).toEqual({ granted: false, reason: 'LLM_BUDGET_EXHAUSTED' });

    const state = await store.read({ spendBucket: SPEND_BUCKET });
    expect(state.spend.spentUsd + state.spend.reservedUsd).toBeLessThanOrEqual(WORST);
  });

  it('releases the money reservation when the daily cap refuses after it was granted', async () => {
    const engine = createFakeSqlEngine({ calls: { [CALLS_BUCKET]: 200 } });
    const store = storeOver(engine);

    const outcome = await store.reserve(reserveRequest({ dailyCallCap: 200 }));

    expect(outcome).toEqual({ granted: false, reason: 'LLM_DAILY_CAP' });
    // The two-phase release: the money gate passed and wrote, then the call gate refused, so the
    // money must come back rather than be committed.
    expect(engine.reservations.size).toBe(0);
    expect(engine.spend.get(SPEND_BUCKET)).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
    expect(engine.calls.get(CALLS_BUCKET)).toEqual({ calls: 200 });
    expect(engine.labels()).toEqual([
      'ensureSpendBucket',
      'ensureCallsBucket',
      'expireReservations',
      'claimReservation',
      'admitReservation',
      'countCall',
      'releaseReservation',
      'resyncReserved',
    ]);
  });

  it('refuses every call when the daily cap is zero', async () => {
    const engine = createFakeSqlEngine();

    const outcome = await storeOver(engine).reserve(reserveRequest({ dailyCallCap: 0 }));

    expect(outcome).toEqual({ granted: false, reason: 'LLM_DAILY_CAP' });
    expect(engine.reservations.size).toBe(0);
  });

  it('denies a reservation id that is already outstanding without releasing it', async () => {
    const engine = createFakeSqlEngine();
    const store = storeOver(engine);

    await store.reserve(reserveRequest({ reservationId: 'dup' }));
    const outcome = await store.reserve(reserveRequest({ reservationId: 'dup' }));

    expect(outcome).toEqual({ granted: false, reason: 'LLM_BUDGET_EXHAUSTED' });
    // The row belongs to the first, still-live reservation. Releasing it here would hand its
    // budget to someone else while the original call is still in flight.
    expect(engine.reservations.size).toBe(1);
    expect(engine.labels().filter((entry) => entry === 'releaseReservation')).toEqual([]);
  });

  it('denies an unusable worst-case price or reservation id without touching the ledger', async () => {
    const engine = createFakeSqlEngine();
    const store = storeOver(engine);

    expect(await store.reserve(reserveRequest({ worstCaseUsd: Number.NaN }))).toEqual({
      granted: false,
      reason: 'LLM_BUDGET_EXHAUSTED',
    });
    expect(await store.reserve(reserveRequest({ worstCaseUsd: -1 }))).toEqual({
      granted: false,
      reason: 'LLM_BUDGET_EXHAUSTED',
    });
    expect(await store.reserve(reserveRequest({ reservationId: '' }))).toEqual({
      granted: false,
      reason: 'LLM_BUDGET_EXHAUSTED',
    });
    // An id longer than the key column would be truncated, which could make two reservations
    // collide and let reconciliation release the wrong amount.
    expect(await store.reserve(reserveRequest({ reservationId: 'x'.repeat(192) }))).toEqual({
      granted: false,
      reason: 'LLM_BUDGET_EXHAUSTED',
    });
    expect(engine.reservations.size).toBe(0);
  });

  it('rejects after releasing its claim when a statement fails mid-reservation', async () => {
    const engine = createFakeSqlEngine();
    engine.failOnce(SPEND_STATEMENTS.countCall);

    await expect(storeOver(engine).reserve(reserveRequest())).rejects.toBeInstanceOf(
      SqlCounterStoreError,
    );
    // The guard turns this rejection into a denial; the claim must not outlive it.
    expect(engine.reservations.size).toBe(0);
  });

  it('names the operation on a rejection without leaking bucket keys', async () => {
    const engine = createFakeSqlEngine();
    engine.failOnce(SPEND_STATEMENTS.ensureSpendBucket);

    let error: unknown;
    try {
      await storeOver(engine).reserve(reserveRequest());
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(SqlCounterStoreError);
    const failure = error as SqlCounterStoreError;
    expect(failure.operation).toBe('reserve');
    expect(failure.message).not.toContain(CALLS_BUCKET);
    expect(failure.cause).toBeInstanceOf(Error);
  });
});

/* -------------------------------------------------------------------------- */
/* Expiry                                                                     */
/* -------------------------------------------------------------------------- */

describe('expiry', () => {
  const stale = (id: string, usdMicros: number): ReservationRowState => ({
    bucket: SPEND_BUCKET,
    id,
    usdMicros,
    takenAt: '2025-03-10T11:00:00.000Z',
    takenAtMs: Date.parse('2025-03-10T11:00:00.000Z'),
  });

  it('reclaims reservations older than the TTL before the admission test', async () => {
    const engine = createFakeSqlEngine({
      spend: { [SPEND_BUCKET]: { reservedMicros: 3500 } },
      reservations: [stale('old', 3500)],
    });

    // Without expiry the stale $0.0035 would fill a $0.005 budget and refuse this call.
    const outcome = await storeOver(engine).reserve(reserveRequest({ budgetUsd: 0.005 }));

    expect(outcome).toEqual({ granted: true, reservedUsd: WORST });
    expect([...engine.reservations.values()].map((row) => row.id)).toEqual(['r1']);
  });

  it('keeps a reservation whose instant could not be parsed', async () => {
    const engine = createFakeSqlEngine({
      reservations: [{ ...stale('unreadable', 3500), takenAt: 'yesterday', takenAtMs: null }],
    });

    await storeOver(engine).reserve(reserveRequest({ budgetUsd: 15 }));

    // Releasing a reservation whose age is unknown could release a live call and over-grant.
    expect([...engine.reservations.keys()]).toHaveLength(2);
  });

  it('commits expiry even when the reservation that triggered it is denied', async () => {
    // $0.0035 of stale reservations under a $0.004 budget, and a new call priced at $0.005: the
    // new call cannot fit even after the reclaim, so it is denied — and the reclaim must stand.
    const engine = createFakeSqlEngine({
      spend: { [SPEND_BUCKET]: { reservedMicros: 3500 } },
      reservations: [stale('old', 3500)],
    });
    const store = storeOver(engine);

    const denial = await store.reserve(
      reserveRequest({ reservationId: 'big', worstCaseUsd: 0.005, budgetUsd: 0.004 }),
    );

    expect(denial).toEqual({ granted: false, reason: 'LLM_BUDGET_EXHAUSTED' });
    // If expiry were rolled back with the denial, this stale row would hold the budget closed for
    // the rest of the month and every attempt to reclaim it would be undone by the denial it
    // caused. It is gone, so the next affordable call is admitted.
    expect(engine.reservations.size).toBe(0);
    expect(engine.spend.get(SPEND_BUCKET)).toMatchObject({ reservedMicros: 0 });

    const next = await store.reserve(
      reserveRequest({ reservationId: 'small', worstCaseUsd: 0.001, budgetUsd: 0.004 }),
    );
    expect(next).toEqual({ granted: true, reservedUsd: 0.001 });
  });

  it('commits expiry outside the scope an explicit rollback would unwind', async () => {
    const engine = createFakeSqlEngine({
      spend: { [SPEND_BUCKET]: { reservedMicros: 3500 } },
      reservations: [stale('old', 3500)],
    });

    await storeOver(engine, 'EXPLICIT').reserve(
      reserveRequest({ worstCaseUsd: 0.005, budgetUsd: 0.004 }),
    );

    const labels = engine.labels();
    // Structural guarantee, not a timing one: the expiry statements are issued before the
    // transaction opens, so the rollback cannot reach them.
    expect(labels.indexOf('expireReservations')).toBeLessThan(labels.indexOf('startTransaction'));
    expect(labels.indexOf('resyncReserved')).toBeLessThan(labels.indexOf('startTransaction'));
    expect(labels).toContain('rollback');
  });

  it('admits the call anyway when the expiry statement itself fails', async () => {
    const engine = createFakeSqlEngine();
    engine.failOnce(SPEND_STATEMENTS.expireReservations);

    // Expiry is housekeeping: failing the reservation over it would make an exhausted bucket
    // impossible to reopen.
    await expect(storeOver(engine).reserve(reserveRequest())).resolves.toEqual({
      granted: true,
      reservedUsd: WORST,
    });
  });

  it('skips expiry entirely when the request instant cannot be read', async () => {
    const engine = createFakeSqlEngine();

    await storeOver(engine).reserve(reserveRequest({ instant: 'yesterday' }));

    expect(engine.labels()).not.toContain('expireReservations');
    // The reservation is still stamped with what the caller supplied, and stored with no age.
    expect([...engine.reservations.values()][0]).toMatchObject({
      takenAt: 'yesterday',
      takenAtMs: null,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Reconcile                                                                  */
/* -------------------------------------------------------------------------- */

describe('reconcile', () => {
  const granted = async (store: CounterStore, engine: FakeEngine): Promise<void> => {
    await store.reserve(reserveRequest());
    engine.log.length = 0;
  };

  it('commits the actual cost and releases the reservation', async () => {
    const engine = createFakeSqlEngine();
    const store = storeOver(engine);
    await granted(store, engine);

    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: 'r1', charge: 0.001 });

    expect(engine.spend.get(SPEND_BUCKET)).toMatchObject({
      spentMicros: 1000,
      reservedMicros: 0,
    });
    expect(engine.reservations.size).toBe(0);
  });

  it('caps the actual cost at the reservation it replaces', async () => {
    const engine = createFakeSqlEngine();
    const store = storeOver(engine);
    await granted(store, engine);

    // An LLM reporting more tokens than its own caps allow must not push committed spend past the
    // budget after the fact: the reservation is the only figure admission ever tested.
    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: 'r1', charge: 99 });

    expect(engine.spend.get(SPEND_BUCKET)).toMatchObject({ spentMicros: 3500 });
  });

  it('charges the full reservation for a call that was sent but never reported usage', async () => {
    const engine = createFakeSqlEngine();
    const store = storeOver(engine);
    await granted(store, engine);

    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: 'r1', charge: WORST_CASE });

    expect(engine.spend.get(SPEND_BUCKET)).toMatchObject({ spentMicros: 3500 });
  });

  it('releases without charging when the request was never sent', async () => {
    const engine = createFakeSqlEngine();
    const store = storeOver(engine);
    await granted(store, engine);

    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: 'r1', charge: null });

    expect(engine.spend.get(SPEND_BUCKET)).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
    expect(engine.labels()).not.toContain('chargeSpend');
  });

  it('is idempotent in the reservation id', async () => {
    const engine = createFakeSqlEngine();
    const store = storeOver(engine);
    await granted(store, engine);

    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: 'r1', charge: 0.001 });
    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: 'r1', charge: 0.001 });
    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: 'r1', charge: WORST_CASE });

    // The second and third attempts find no row, so they cannot charge again or double-release.
    expect(engine.spend.get(SPEND_BUCKET)).toMatchObject({ spentMicros: 1000 });
  });

  it('is a no-op for an id the TTL already reclaimed', async () => {
    const engine = createFakeSqlEngine({ spend: { [SPEND_BUCKET]: { spentMicros: 7 } } });

    await storeOver(engine).reconcile({
      spendBucket: SPEND_BUCKET,
      reservationId: 'expired-long-ago',
      charge: WORST_CASE,
    });

    expect(engine.spend.get(SPEND_BUCKET)).toMatchObject({ spentMicros: 7 });
    expect(engine.labels()).not.toContain('chargeSpend');
  });

  it('rejects when a statement fails, leaving the TTL as the backstop', async () => {
    const engine = createFakeSqlEngine();
    const store = storeOver(engine);
    await granted(store, engine);
    engine.failOnce(SPEND_STATEMENTS.releaseReservation);

    await expect(
      store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: 'r1', charge: 0.001 }),
    ).rejects.toMatchObject({ operation: 'reconcile' });
  });
});

/* -------------------------------------------------------------------------- */
/* Read                                                                       */
/* -------------------------------------------------------------------------- */

describe('read', () => {
  it('reports an untouched bucket as empty rather than missing', async () => {
    const engine = createFakeSqlEngine();

    const state = await storeOver(engine).read({ spendBucket: SPEND_BUCKET });

    expect(state.spend).toEqual(emptyBucket(SPEND_BUCKET));
    expect(state.calls).toEqual([]);
  });

  it('derives outstanding spend from the reservation rows, not the mirrored column', async () => {
    // A mirror that has drifted low is exactly the failure that would silently grant budget which
    // is already committed, so nothing reads it.
    const engine = createFakeSqlEngine({
      spend: { [SPEND_BUCKET]: { spentMicros: 1000, reservedMicros: 0 } },
      reservations: [
        { bucket: SPEND_BUCKET, id: 'r2', usdMicros: 2000, takenAt: INSTANT, takenAtMs: 1 },
        { bucket: SPEND_BUCKET, id: 'r1', usdMicros: 500, takenAt: INSTANT, takenAtMs: 1 },
      ],
    });

    const state = await storeOver(engine).read({ spendBucket: SPEND_BUCKET });

    expect(state.spend.spentUsd).toBe(0.001);
    expect(state.spend.reservedUsd).toBe(0.0025);
    expect(state.spend.reservations.map((reservation) => reservation.id)).toEqual(['r1', 'r2']);
  });

  it('returns call buckets for one day when a day is named', async () => {
    const engine = createFakeSqlEngine({
      calls: {
        'calls:install-a:2025-03-10': 3,
        'calls:install-b:2025-03-10': 5,
        'calls:install-a:2025-03-11': 7,
      },
    });

    const today = await storeOver(engine).read({ spendBucket: SPEND_BUCKET, day: '2025-03-10' });

    expect(today.calls.map((bucket) => [bucket.bucket, bucket.calls])).toEqual([
      ['calls:install-a:2025-03-10', 3],
      ['calls:install-b:2025-03-10', 5],
    ]);
  });

  it('returns every call bucket when no day is named', async () => {
    const engine = createFakeSqlEngine({
      calls: { 'calls:install-a:2025-03-10': 3, 'calls:install-a:2025-03-11': 7 },
    });

    const all = await storeOver(engine).read({ spendBucket: SPEND_BUCKET });

    expect(all.calls).toHaveLength(2);
    expect(engine.log.at(-1)?.params).toEqual(['calls:%']);
  });

  it('matches nothing for a day it cannot read, rather than building a wildcard pattern', async () => {
    const engine = createFakeSqlEngine({ calls: { 'calls:install-a:2025-03-10': 3 } });

    const state = await storeOver(engine).read({ spendBucket: SPEND_BUCKET, day: '%' });

    expect(state.calls).toEqual([]);
    expect(engine.labels()).not.toContain('selectCalls');
  });

  it('rejects on a storage failure so the caller can fall back to an empty summary', async () => {
    const engine = createFakeSqlEngine();
    engine.failOnce(SPEND_STATEMENTS.selectSpend);

    await expect(storeOver(engine).read({ spendBucket: SPEND_BUCKET })).rejects.toMatchObject({
      operation: 'read',
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Transaction boundaries                                                     */
/* -------------------------------------------------------------------------- */

describe('transaction boundaries', () => {
  it('issues no transaction keywords in the default statement-scoped mode', async () => {
    const engine = createFakeSqlEngine();

    await storeOver(engine).reserve(reserveRequest());

    // Forge SQL has no multi-statement transactions; atomicity comes from each conditional
    // statement, and the compensating release stands in for the rollback.
    expect(engine.labels()).not.toContain('startTransaction');
    expect(engine.labels()).not.toContain('commit');
  });

  it('brackets the critical section and commits a grant in explicit mode', async () => {
    const engine = createFakeSqlEngine();

    await storeOver(engine, 'EXPLICIT').reserve(reserveRequest());

    expect(engine.labels()).toEqual([
      'ensureSpendBucket',
      'ensureCallsBucket',
      // Expiry sits ahead of the transaction, so a rollback cannot undo the reclaim.
      'expireReservations',
      'startTransaction',
      'claimReservation',
      'admitReservation',
      'countCall',
      'commit',
    ]);
  });

  it('rolls back and still compensates when a gate refuses in explicit mode', async () => {
    const engine = createFakeSqlEngine({ calls: { [CALLS_BUCKET]: 1 } });

    const outcome = await storeOver(engine, 'EXPLICIT').reserve(
      reserveRequest({ dailyCallCap: 1 }),
    );

    expect(outcome).toEqual({ granted: false, reason: 'LLM_DAILY_CAP' });
    const labels = engine.labels();
    // The explicit rollback may be a no-op on a platform that does not honour it, so the release
    // runs regardless — and is idempotent if the rollback did work.
    expect(labels.indexOf('rollback')).toBeLessThan(labels.indexOf('releaseReservation'));
    expect(engine.reservations.size).toBe(0);
  });

  it('treats a failed commit as a failed reservation, never as a granted one', async () => {
    const engine = createFakeSqlEngine();
    engine.failOnce(SPEND_STATEMENTS.commit);

    await expect(
      storeOver(engine, 'EXPLICIT').reserve(reserveRequest()),
    ).rejects.toBeInstanceOf(SqlCounterStoreError);
    // A grant the caller was told about but that may not be durable would let the next call spend
    // the same dollar, so the claim is released and the caller denies.
    expect(engine.reservations.size).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Parity with the core's reference model                                     */
/* -------------------------------------------------------------------------- */

describe('parity with createInMemoryCounterStore', () => {
  /** Reservations sorted by id, so insertion order does not make equal states look different. */
  const comparable = (bucket: SpendBucket): SpendBucket => ({
    ...bucket,
    reservations: [...bucket.reservations].sort((left, right) => left.id.localeCompare(right.id)),
  });

  it('produces the same outcomes and the same bucket state on an identical command sequence', async () => {
    const sqlStore = storeOver(createFakeSqlEngine());
    const model = createInMemoryCounterStore();

    const commands: ({ kind: 'reserve' } & Partial<CounterStoreReserveRequest>)[] = [
      { kind: 'reserve', reservationId: 'a', worstCaseUsd: 0.002, budgetUsd: 0.01 },
      { kind: 'reserve', reservationId: 'b', worstCaseUsd: 0.002, budgetUsd: 0.01 },
      // Refused: 0.002 + 0.002 + 0.008 would exceed the 0.01 budget.
      { kind: 'reserve', reservationId: 'c', worstCaseUsd: 0.008, budgetUsd: 0.01 },
      // Refused: 'a' is still outstanding.
      { kind: 'reserve', reservationId: 'a', worstCaseUsd: 0.001, budgetUsd: 0.01 },
      // Refused by the daily cap, after the money gate had already granted.
      { kind: 'reserve', reservationId: 'd', worstCaseUsd: 0.001, budgetUsd: 0.01, dailyCallCap: 2 },
    ];

    const outcomes: unknown[][] = [];
    for (const command of commands) {
      const request = reserveRequest(command);
      outcomes.push([await sqlStore.reserve(request), await model.reserve(request)]);
    }
    for (const [fromSql, fromModel] of outcomes) expect(fromSql).toEqual(fromModel);

    // Reconcile one with actual usage, one over its reservation, one that was never sent, and one
    // unknown id — every branch of the charge semantics.
    const reconciles = [
      { reservationId: 'a', charge: 0.001 },
      { reservationId: 'b', charge: 99 },
      { reservationId: 'c', charge: null },
      { reservationId: 'ghost', charge: WORST_CASE },
    ] as const;
    for (const reconcile of reconciles) {
      await sqlStore.reconcile({ spendBucket: SPEND_BUCKET, ...reconcile });
      await model.reconcile({ spendBucket: SPEND_BUCKET, ...reconcile });
    }

    const fromSql = await sqlStore.read({ spendBucket: SPEND_BUCKET, day: '2025-03-10' });
    const fromModel = await model.read({ spendBucket: SPEND_BUCKET, day: '2025-03-10' });

    expect(comparable(fromSql.spend)).toEqual(comparable(fromModel.spend));
    expect(fromSql.calls).toEqual(fromModel.calls);
    // And the invariant both stores exist to protect.
    expect(fromSql.spend.spentUsd + fromSql.spend.reservedUsd).toBeLessThanOrEqual(0.01);
  });

  it('reclaims stale reservations the same way the model does', async () => {
    const seed: SpendBucket = {
      ...emptyBucket(SPEND_BUCKET),
      reservations: [{ id: 'old', usd: 0.009, at: '2025-03-10T11:00:00.000Z' }],
    };
    const sqlStore = storeOver(
      createFakeSqlEngine({
        spend: { [SPEND_BUCKET]: { reservedMicros: 9000 } },
        reservations: [
          {
            bucket: SPEND_BUCKET,
            id: 'old',
            usdMicros: 9000,
            takenAt: '2025-03-10T11:00:00.000Z',
            takenAtMs: Date.parse('2025-03-10T11:00:00.000Z'),
          },
        ],
      }),
    );
    const model = createInMemoryCounterStore([seed]);

    const request = reserveRequest({ reservationId: 'fresh', worstCaseUsd: 0.005, budgetUsd: 0.01 });
    expect(await sqlStore.reserve(request)).toEqual(await model.reserve(request));

    const fromSql = await sqlStore.read({ spendBucket: SPEND_BUCKET });
    const fromModel = await model.read({ spendBucket: SPEND_BUCKET });
    expect(comparable(fromSql.spend)).toEqual(comparable(fromModel.spend));
  });
});

/* -------------------------------------------------------------------------- */
/* The @forge/sql seam                                                        */
/* -------------------------------------------------------------------------- */

describe('createForgeSqlExecutor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const prepared = (result: unknown) => {
    const execute = vi.fn().mockResolvedValue(result);
    const bindParams = vi.fn().mockReturnValue({ execute });
    forgeSql.prepare.mockReturnValue({ bindParams });
    return { bindParams, execute };
  };

  it('prepares the statement and binds every parameter positionally', async () => {
    const { bindParams } = prepared({ rows: { affectedRows: 1 } });

    const affected = await createForgeSqlExecutor().update(SPEND_STATEMENTS.admitReservation, [
      SPEND_BUCKET,
      3500,
    ]);

    expect(forgeSql.prepare).toHaveBeenCalledWith(SPEND_STATEMENTS.admitReservation);
    expect(bindParams).toHaveBeenCalledWith(SPEND_BUCKET, 3500);
    expect(affected).toBe(1);
  });

  it('reads the affected-row count through the shapes the driver may return it in', async () => {
    const executor = createForgeSqlExecutor();

    prepared({ rows: { affectedRows: 2 } });
    expect(await executor.update('UPDATE x SET y = 1')).toBe(2);

    // A BIGINT count can arrive as a string.
    prepared({ rows: [{ affectedRows: '3' }] });
    expect(await executor.update('UPDATE x SET y = 1')).toBe(3);

    prepared({ rows: { affectedRows: 0 } });
    expect(await executor.update('UPDATE x SET y = 1')).toBe(0);
  });

  it('reads an unrecognizable response as zero affected rows, which denies', async () => {
    const executor = createForgeSqlExecutor();

    prepared({});
    expect(await executor.update('UPDATE x SET y = 1')).toBe(0);

    prepared(null);
    expect(await executor.update('UPDATE x SET y = 1')).toBe(0);
  });

  it('returns selected rows and an empty list for an unreadable response', async () => {
    const executor = createForgeSqlExecutor();

    prepared({ rows: [{ usd_micros: 3500 }] });
    expect(await executor.select('SELECT 1')).toEqual([{ usd_micros: 3500 }]);

    prepared({ rows: 'nonsense' });
    expect(await executor.select('SELECT 1')).toEqual([]);
  });

  it('sends a parameterless statement through executeRaw', async () => {
    forgeSql.executeRaw.mockResolvedValue(undefined);

    await createForgeSqlExecutor().raw(SPEND_STATEMENTS.startTransaction);

    expect(forgeSql.executeRaw).toHaveBeenCalledWith('START TRANSACTION');
  });
});

describe('runSpendMigrations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('enqueues every migration by name and runs the pending ones', async () => {
    forgeSql.run.mockResolvedValue(['001-create-llm-spend']);

    const applied = await runSpendMigrations();

    expect(forgeSql.enqueue.mock.calls.map(([name]) => name)).toEqual([
      '001-create-llm-spend',
      '002-create-llm-calls',
      '003-create-llm-spend-reservation',
    ]);
    expect(applied).toEqual(['001-create-llm-spend']);
  });

  it('creates the three tables the counters need, with money as integer micro-dollars', () => {
    const ddl = SPEND_MIGRATIONS.map((migration) => migration.statement).join('\n');

    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS llm_spend');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS llm_calls');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS llm_spend_reservation');
    // Admission compares integers, so the budget invariant is exact rather than true up to
    // floating-point error.
    expect(ddl).toContain('spent_micros    BIGINT');
    expect(ddl).toContain('reserved_micros BIGINT');
    expect(ddl).not.toMatch(/\b(FLOAT|DOUBLE|DECIMAL)\b/);
    // The claim is exclusive because the reservation id is part of the primary key.
    expect(ddl).toContain('PRIMARY KEY (bucket, reservation_id)');
    // Forge SQL does not support foreign keys.
    expect(ddl).not.toContain('FOREIGN KEY');
  });

  it('never reuses or reorders a migration name', () => {
    const names = SPEND_MIGRATIONS.map((migration) => migration.name);

    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([...names].sort());
  });
});
