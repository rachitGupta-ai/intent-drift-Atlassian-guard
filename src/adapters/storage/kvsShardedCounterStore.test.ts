/**
 * Sanity tests for the KVS sharded spend counter store (Req 6.5, 22.3).
 *
 * This store is the SQL-unavailable fallback, and the thing worth testing is that falling back
 * does not loosen the budget. So these tests check the mechanism rather than only the outcome: the
 * shard slices sum to exactly the configured total, a shard refuses once its own slice is gone,
 * the compare-and-set readback makes a lost write retry rather than count, a later gate's refusal
 * releases the money reservation it already granted, and expiry survives the denial it causes.
 *
 * Two kinds of fake are used, deliberately:
 *
 * - {@link createFakeKvs} is a key-value map that can be told to lose a write (another invocation
 *   landing last on the same revision), to reject an operation, and to paginate a prefix scan. It
 *   lets a real command sequence run against the store's real logic and be compared against the
 *   core's in-process reference model, `createShardedCounterStore`.
 * - `vi.mock('@forge/kvs')` covers the thin SDK seam: `get` / `set` / `query`. No KVS is contacted.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createShardedCounterStore,
  emptyBucket,
  hashShardSelector,
  WORST_CASE,
  type CounterStore,
  type CounterStoreReserveRequest,
  type ShardSelector,
} from '../../core/spend/spendGuard';
import type { SpendBucket } from '../../core/types';

import {
  DEFAULT_SHARDS,
  KvsCounterStoreError,
  createForgeKvsClient,
  createKvsShardedCounterStore,
  shardKey,
  shardShare,
  type KvsClient,
  type KvsPage,
} from './kvsShardedCounterStore';

const forgeKvs = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@forge/kvs', () => ({ kvs: forgeKvs, default: forgeKvs }));

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const SPEND_BUCKET = 'spend:production:2025-03';
const CALLS_BUCKET = 'calls:abc123:2025-03-10';
const DAY = '2025-03-10';
const INSTANT = '2025-03-10T12:00:00.000Z';
const TTL_MS = 120_000;

/** Worst case for one default-model call: 4000 in / 600 out on Haiku at 5 credits per 1M. */
const WORST = 0.0035;

/** One micro-dollar, the smallest amount the accounting can represent. */
const MICRO = 0.000001;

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

/**
 * Routes a reservation by the number its id starts with, so a test can place a reservation on a
 * chosen shard: `'0-a'` lands on shard 0. Deterministic, like the production selector.
 */
const explicitSelector: ShardSelector = (reservationId, shards) => {
  const prefix = Number.parseInt(reservationId.split('-')[0] ?? '', 10);
  return Number.isFinite(prefix) ? prefix % shards : 0;
};

/* -------------------------------------------------------------------------- */
/* A KVS fake with a losable write and a paginated scan                       */
/* -------------------------------------------------------------------------- */

interface StoredRecord {
  rev: number;
  writer: string;
  spentMicros: number;
  calls: number;
  reservations: { id: string; usdMicros: number; at: string }[];
}

interface FakeKvs {
  client: KvsClient;
  store: Map<string, StoredRecord>;
  /** Every operation issued, in order. */
  log: { op: 'get' | 'set' | 'scan'; key: string }[];
  /** Keys written, in order, deduplicated to the set actually touched. */
  written(): string[];
  /**
   * Make the next `n` writes to `key` be lost: the value is replaced by what was there before,
   * stamped with the same revision and a foreign writer token — a concurrent invocation that read
   * the same revision and landed last.
   */
  loseWrites(key: string, n: number): void;
  /** Make the next execution of `op` reject once. */
  failOnce(op: 'get' | 'set' | 'scan', error?: Error): void;
}

const createFakeKvs = (
  seed: Record<string, Partial<StoredRecord>> = {},
  pageSize = 100,
): FakeKvs => {
  const store = new Map<string, StoredRecord>();
  const log: { op: 'get' | 'set' | 'scan'; key: string }[] = [];
  const lose = new Map<string, number>();
  const failures = new Map<string, Error>();

  for (const [key, record] of Object.entries(seed)) {
    store.set(key, {
      rev: 0,
      writer: 'seed',
      spentMicros: 0,
      calls: 0,
      reservations: [],
      ...record,
    });
  }

  const tripFailure = (op: 'get' | 'set' | 'scan'): void => {
    const error = failures.get(op);
    if (error == null) return;
    failures.delete(op);
    throw error;
  };

  const client: KvsClient = {
    get: async <T>(key: string): Promise<T | undefined> => {
      log.push({ op: 'get', key });
      tripFailure('get');
      const record = store.get(key);
      return record == null ? undefined : ({ ...record } as unknown as T);
    },

    set: async <T>(key: string, value: T): Promise<void> => {
      log.push({ op: 'set', key });
      tripFailure('set');
      const before = store.get(key);
      const next = value as unknown as StoredRecord;
      const remaining = lose.get(key) ?? 0;
      if (remaining > 0) {
        lose.set(key, remaining - 1);
        // Our write is overwritten by a concurrent invocation that had read the same revision.
        store.set(key, {
          ...(before ?? {
            spentMicros: 0,
            calls: 0,
            reservations: [],
            rev: 0,
            writer: 'seed',
          }),
          rev: next.rev,
          writer: 'concurrent-invocation',
        });
        return;
      }
      store.set(key, { ...next });
    },

    scan: async <T>(prefix: string, cursor?: string): Promise<KvsPage<T>> => {
      log.push({ op: 'scan', key: prefix });
      tripFailure('scan');
      const keys = [...store.keys()].filter((key) => key.startsWith(prefix)).sort();
      const start = cursor == null ? 0 : Number.parseInt(cursor, 10);
      const page = keys.slice(start, start + pageSize);
      const end = start + page.length;
      return {
        results: page.map((key) => ({
          key,
          value: { ...(store.get(key) as StoredRecord) } as unknown as T,
        })),
        nextCursor: end < keys.length ? String(end) : undefined,
      };
    },
  };

  return {
    client,
    store,
    log,
    written: () => [...new Set(log.filter((entry) => entry.op === 'set').map((e) => e.key))],
    loseWrites: (key, n) => lose.set(key, n),
    failOnce: (op, error = new Error('kvs unavailable')) => failures.set(op, error),
  };
};

/** Committed plus outstanding micro-dollars across every shard of a logical bucket. */
const committedMicros = (fake: FakeKvs, bucket: string): number =>
  [...fake.store.entries()]
    .filter(([key]) => key.split('#')[0] === bucket)
    .reduce(
      (total, [, record]) =>
        total +
        record.spentMicros +
        record.reservations.reduce((sum, reservation) => sum + reservation.usdMicros, 0),
      0,
    );

/* -------------------------------------------------------------------------- */
/* The shard split                                                            */
/* -------------------------------------------------------------------------- */

describe('shardShare', () => {
  /**
   * The arithmetic the global no-over-grant bound rests on. Each shard caps its own
   * committed-plus-outstanding total against its slice, so the sum of the slices *is* the global
   * budget — a split that rounded up would hand the shards collectively more than the operator
   * configured, and a split that rounded down would strand budget as permanently unusable.
   */
  it('splits a total so the slices sum to exactly the total, for every shard count', () => {
    const totals = [
      ...Array.from({ length: 201 }, (_, index) => index),
      999,
      1_000,
      1_001,
      3_500,
      14_999_999,
      15_000_000, // the default $15 budget in micro-dollars
      Number.MAX_SAFE_INTEGER - 1,
    ];

    // Counterexamples are collected and asserted once: the point is to sweep the whole grid, and
    // an assertion per case would make the sweep the slowest test in the suite.
    const mismatchedSums: string[] = [];
    const unevenSlices: string[] = [];

    for (let shards = 1; shards <= 64; shards += 1) {
      for (const total of totals) {
        const even = Math.floor(total / shards);
        let sum = 0;
        for (let shard = 0; shard < shards; shard += 1) {
          const slice = shardShare(total, shards, shard);
          sum += slice;
          // No shard may be handed more than one unit above the even share.
          if (slice < even || slice > even + 1) {
            unevenSlices.push(`${total}/${shards}#${shard}=${slice}`);
          }
        }
        if (sum !== total) mismatchedSums.push(`${total}/${shards}=${sum}`);
      }
    }

    expect(mismatchedSums).toEqual([]);
    expect(unevenSlices).toEqual([]);
  });

  it('gives the remainder to the lowest-numbered shards', () => {
    expect([0, 1, 2, 3].map((shard) => shardShare(7, 4, shard))).toEqual([2, 2, 2, 1]);
    expect([0, 1, 2].map((shard) => shardShare(2, 3, shard))).toEqual([1, 1, 0]);
  });

  it('matches the core model: a single shard takes the whole total', () => {
    expect(shardShare(15_000_000, 1, 0)).toBe(15_000_000);
  });

  it('gives nothing for a shard index outside the range or an unusable total', () => {
    expect(shardShare(10, 4, 4)).toBe(0);
    expect(shardShare(10, 4, -1)).toBe(0);
    expect(shardShare(10, 4, 1.5)).toBe(0);
    expect(shardShare(0, 4, 0)).toBe(0);
    expect(shardShare(Number.NaN, 4, 0)).toBe(0);
    expect(shardShare(-10, 4, 0)).toBe(0);
  });
});

describe('shardKey', () => {
  it('appends the shard index with a separator KVS accepts in keys', () => {
    const key = shardKey(SPEND_BUCKET, 3);
    expect(key).toBe('spend:production:2025-03#3');
    // Forge's documented key format: /^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/, up to 500 characters.
    expect(key).toMatch(/^(?!\s+$)[a-zA-Z0-9:._\s#-]+$/);
    expect(key.length).toBeLessThanOrEqual(500);
  });
});

/* -------------------------------------------------------------------------- */
/* reserve                                                                    */
/* -------------------------------------------------------------------------- */

describe('reserve', () => {
  it('grants a call that fits inside its shard slice and records the reservation', async () => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({ client: fake.client, shards: 4 });

    const outcome = await store.reserve(reserveRequest());

    expect(outcome).toEqual({ granted: true, reservedUsd: WORST });

    const read = await store.read({ spendBucket: SPEND_BUCKET, day: DAY });
    expect(read.spend.spentUsd).toBe(0);
    expect(read.spend.reservedUsd).toBe(WORST);
    expect(read.spend.reservations).toEqual([{ id: 'r1', usd: WORST, at: INSTANT }]);
    expect(read.calls).toEqual([{ ...emptyBucket(CALLS_BUCKET), calls: 1 }]);
  });

  it('writes only shard keys, never the bare logical bucket', async () => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({
      client: fake.client,
      shards: 4,
      shardFor: explicitSelector,
    });

    await store.reserve(reserveRequest({ reservationId: '2-a' }));

    expect(fake.written()).toEqual([shardKey(SPEND_BUCKET, 2), shardKey(CALLS_BUCKET, 2)]);
    expect(fake.store.has(SPEND_BUCKET)).toBe(false);
    expect(fake.store.has(CALLS_BUCKET)).toBe(false);
  });

  it('refuses once the shard slice is spent, even though sibling shards still have room', async () => {
    const fake = createFakeKvs();
    // 4 shards over a $0.004 budget: $0.001 each. Two $0.0005 calls fit a shard, a third does not.
    const store = createKvsShardedCounterStore({
      client: fake.client,
      shards: 4,
      shardFor: explicitSelector,
    });
    const request = (id: string) =>
      reserveRequest({ reservationId: id, worstCaseUsd: 0.0005, budgetUsd: 0.004 });

    expect(await store.reserve(request('0-a'))).toEqual({ granted: true, reservedUsd: 0.0005 });
    expect(await store.reserve(request('0-b'))).toEqual({ granted: true, reservedUsd: 0.0005 });
    expect(await store.reserve(request('0-c'))).toEqual({
      granted: false,
      reason: 'LLM_BUDGET_EXHAUSTED',
    });
    // The refusal is shard-local utilization loss, not a global exhaustion: shard 1 is untouched.
    expect(await store.reserve(request('1-a'))).toEqual({ granted: true, reservedUsd: 0.0005 });
  });

  /**
   * The property the remainder split exists for: an indivisible budget is granted down to its last
   * micro-dollar and not one micro-dollar further. 7 micros over 4 shards slices as [2, 2, 2, 1],
   * so exactly seven $0.000001 calls can ever be outstanding.
   */
  it('never grants more than the configured total when the budget does not divide evenly', async () => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({
      client: fake.client,
      shards: 4,
      shardFor: explicitSelector,
    });
    const budgetUsd = 7 * MICRO;
    const request = (id: string) =>
      reserveRequest({ reservationId: id, worstCaseUsd: MICRO, budgetUsd, dailyCallCap: 100 });

    let granted = 0;
    for (const shard of [0, 1, 2, 3]) {
      // Three attempts per shard: more than any slice allows, so each shard is driven to refusal.
      for (const attempt of ['a', 'b', 'c']) {
        const outcome = await store.reserve(request(`${shard}-${attempt}`));
        if (outcome.granted) granted += 1;
        else expect(outcome.reason).toBe('LLM_BUDGET_EXHAUSTED');
      }
    }

    expect(granted).toBe(7);
    expect(committedMicros(fake, SPEND_BUCKET)).toBe(7);
    const read = await store.read({ spendBucket: SPEND_BUCKET });
    expect(read.spend.spentUsd + read.spend.reservedUsd).toBeLessThanOrEqual(budgetUsd);
  });

  it('splits the daily cap the same way, and a cap of 0 refuses every call', async () => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({
      client: fake.client,
      shards: 4,
      shardFor: explicitSelector,
    });
    // Cap 5 over 4 shards slices as [2, 2, 1, 1]: shard 2 admits one call and refuses the second.
    const request = (id: string) => reserveRequest({ reservationId: id, dailyCallCap: 5 });

    expect((await store.reserve(request('2-a'))).granted).toBe(true);
    expect(await store.reserve(request('2-b'))).toEqual({
      granted: false,
      reason: 'LLM_DAILY_CAP',
    });

    const zeroCap = createKvsShardedCounterStore({ client: createFakeKvs().client, shards: 4 });
    expect(await zeroCap.reserve(reserveRequest({ dailyCallCap: 0 }))).toEqual({
      granted: false,
      reason: 'LLM_DAILY_CAP',
    });
  });

  it('releases the money reservation when the daily cap then refuses', async () => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({
      client: fake.client,
      shards: 4,
      shardFor: explicitSelector,
    });

    expect((await store.reserve(reserveRequest({ reservationId: '1-a', dailyCallCap: 4 }))).granted)
      .toBe(true);
    expect(await store.reserve(reserveRequest({ reservationId: '1-b', dailyCallCap: 4 }))).toEqual({
      granted: false,
      reason: 'LLM_DAILY_CAP',
    });

    // The two-phase release: the refused call holds no budget, only the granted one does.
    const read = await store.read({ spendBucket: SPEND_BUCKET });
    expect(read.spend.reservations.map((reservation) => reservation.id)).toEqual(['1-a']);
  });

  it('refuses a reservation id that is already outstanding', async () => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({ client: fake.client, shards: 4 });

    expect((await store.reserve(reserveRequest())).granted).toBe(true);
    // A duplicate id would make reconciliation release the wrong amount, so it is refused rather
    // than admitted into ambiguous bookkeeping.
    expect(await store.reserve(reserveRequest())).toEqual({
      granted: false,
      reason: 'LLM_BUDGET_EXHAUSTED',
    });
    expect(committedMicros(fake, SPEND_BUCKET)).toBe(3_500);
  });

  it('retries and still grants when a concurrent invocation lands last on the money shard', async () => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({
      client: fake.client,
      shards: 4,
      shardFor: explicitSelector,
    });
    fake.loseWrites(shardKey(SPEND_BUCKET, 0), 1);

    expect(await store.reserve(reserveRequest({ reservationId: '0-a' }))).toEqual({
      granted: true,
      reservedUsd: WORST,
    });
    // Exactly once, not twice: the lost write was discarded, not counted.
    expect(committedMicros(fake, SPEND_BUCKET)).toBe(3_500);
  });

  it('releases its claim before retrying when the call-count write is lost', async () => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({
      client: fake.client,
      shards: 4,
      shardFor: explicitSelector,
    });
    fake.loseWrites(shardKey(CALLS_BUCKET, 0), 1);

    expect(await store.reserve(reserveRequest({ reservationId: '0-a' }))).toEqual({
      granted: true,
      reservedUsd: WORST,
    });
    const read = await store.read({ spendBucket: SPEND_BUCKET, day: DAY });
    // Without the release, the retry would have seen its own id outstanding and refused it as a
    // duplicate; and the money must be held exactly once.
    expect(read.spend.reservations.map((reservation) => reservation.id)).toEqual(['0-a']);
    expect(read.calls).toEqual([{ ...emptyBucket(CALLS_BUCKET), calls: 1 }]);
  });

  it('rejects when contention outlasts the retry budget, holding nothing', async () => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({
      client: fake.client,
      shards: 4,
      shardFor: explicitSelector,
      maxAttempts: 2,
    });
    fake.loseWrites(shardKey(SPEND_BUCKET, 0), 10);

    // Contention the store could not resolve is not proof that there is budget left, so it
    // rejects — which the CounterStore contract defines as a denial.
    await expect(store.reserve(reserveRequest({ reservationId: '0-a' }))).rejects.toThrow(
      KvsCounterStoreError,
    );
    expect(committedMicros(fake, SPEND_BUCKET)).toBe(0);
  });

  it('rejects when KVS fails, naming the operation and keeping the cause', async () => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({ client: fake.client, shards: 4 });
    const cause = new Error('kvs unavailable');
    fake.failOnce('get', cause);

    const error = await store.reserve(reserveRequest()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(KvsCounterStoreError);
    expect((error as KvsCounterStoreError).operation).toBe('reserve');
    expect((error as KvsCounterStoreError).cause).toBe(cause);
    // The message names the operation only: bucket keys embed installation ids (Req 22.4, 22.5).
    expect((error as KvsCounterStoreError).message).not.toContain('abc123');
  });

  it('releases a claim that landed before a later failure surfaced', async () => {
    const fake = createFakeKvs();
    // Fail on the write of the call count, after the money claim has already been committed.
    const failing: KvsClient = {
      ...fake.client,
      set: async (key, value) => {
        if (key === shardKey(CALLS_BUCKET, 0)) throw new Error('kvs unavailable');
        return fake.client.set(key, value);
      },
    };
    const store = createKvsShardedCounterStore({
      client: failing,
      shards: 4,
      shardFor: explicitSelector,
    });

    await expect(store.reserve(reserveRequest({ reservationId: '0-a' }))).rejects.toThrow(
      KvsCounterStoreError,
    );
    // A grant the caller was never told about must not hold budget the next call could be denied by.
    expect(committedMicros(fake, SPEND_BUCKET)).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Expiry                                                                     */
/* -------------------------------------------------------------------------- */

describe('reservation expiry', () => {
  const staleShard = (shard: number) => ({
    [shardKey(SPEND_BUCKET, shard)]: {
      reservations: [{ id: 'old', usdMicros: 9_000, at: '2025-03-10T11:00:00.000Z' }],
    },
  });

  it('reclaims a reservation older than the TTL and reuses its headroom', async () => {
    const fake = createFakeKvs(staleShard(0));
    const store = createKvsShardedCounterStore({
      client: fake.client,
      shards: 1,
      shardFor: explicitSelector,
    });

    // $0.009 outstanding against a $0.01 budget leaves no room for $0.005 — unless the stale
    // reservation (one hour old, TTL two minutes) is reclaimed first.
    expect(
      await store.reserve(
        reserveRequest({ reservationId: '0-fresh', worstCaseUsd: 0.005, budgetUsd: 0.01 }),
      ),
    ).toEqual({ granted: true, reservedUsd: 0.005 });

    const read = await store.read({ spendBucket: SPEND_BUCKET });
    expect(read.spend.reservations.map((reservation) => reservation.id)).toEqual(['0-fresh']);
  });

  it('commits the reclaim even when the reservation that triggered it is refused', async () => {
    const fake = createFakeKvs(staleShard(0));
    const store = createKvsShardedCounterStore({
      client: fake.client,
      shards: 1,
      shardFor: explicitSelector,
    });

    // Refused on its own merits ($0.02 over a $0.01 budget), but the stale row is still reclaimed.
    expect(
      await store.reserve(
        reserveRequest({ reservationId: '0-big', worstCaseUsd: 0.02, budgetUsd: 0.01 }),
      ),
    ).toEqual({ granted: false, reason: 'LLM_BUDGET_EXHAUSTED' });

    // Had the reclaim been rolled back with the denial, the bucket would stay closed for the rest
    // of the month with no spend behind it.
    expect(committedMicros(fake, SPEND_BUCKET)).toBe(0);
    expect(
      await store.reserve(
        reserveRequest({ reservationId: '0-fresh', worstCaseUsd: 0.009, budgetUsd: 0.01 }),
      ),
    ).toEqual({ granted: true, reservedUsd: 0.009 });
  });

  it('keeps a reservation whose instant cannot be read rather than guessing its age', async () => {
    const fake = createFakeKvs({
      [shardKey(SPEND_BUCKET, 0)]: {
        reservations: [{ id: 'corrupt', usdMicros: 9_000, at: 'not-an-instant' }],
      },
    });
    const store = createKvsShardedCounterStore({
      client: fake.client,
      shards: 1,
      shardFor: explicitSelector,
    });

    // Releasing a reservation whose age is unknown could release a live call and over-grant
    // against it; the month-keyed bucket rolls over instead.
    expect(
      await store.reserve(
        reserveRequest({ reservationId: '0-fresh', worstCaseUsd: 0.005, budgetUsd: 0.01 }),
      ),
    ).toEqual({ granted: false, reason: 'LLM_BUDGET_EXHAUSTED' });
  });
});

/* -------------------------------------------------------------------------- */
/* reconcile                                                                  */
/* -------------------------------------------------------------------------- */

describe('reconcile', () => {
  const grant = async (): Promise<{ fake: FakeKvs; store: CounterStore }> => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({
      client: fake.client,
      shards: 4,
      shardFor: explicitSelector,
    });
    await store.reserve(reserveRequest({ reservationId: '2-a' }));
    return { fake, store };
  };

  it('commits the actual cost and releases the reservation', async () => {
    const { store } = await grant();

    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: '2-a', charge: 0.001 });

    const read = await store.read({ spendBucket: SPEND_BUCKET });
    expect(read.spend.spentUsd).toBe(0.001);
    expect(read.spend.reservedUsd).toBe(0);
    expect(read.spend.reservations).toEqual([]);
  });

  it('caps an actual cost above the reservation at the reservation', async () => {
    const { store } = await grant();

    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: '2-a', charge: 99 });

    // The reservation is the only amount admission ever tested against the budget, so a provider
    // reporting more tokens than its caps allow cannot push committed spend past it after the fact.
    expect((await store.read({ spendBucket: SPEND_BUCKET })).spend.spentUsd).toBe(WORST);
  });

  it('commits the full worst case for a call that was sent but reported no usage', async () => {
    const { store } = await grant();

    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: '2-a', charge: WORST_CASE });

    expect((await store.read({ spendBucket: SPEND_BUCKET })).spend.spentUsd).toBe(WORST);
  });

  it('releases without charging when the request was never sent', async () => {
    const { store } = await grant();

    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: '2-a', charge: null });

    const read = await store.read({ spendBucket: SPEND_BUCKET });
    expect(read.spend.spentUsd).toBe(0);
    expect(read.spend.reservations).toEqual([]);
  });

  it('is idempotent in the reservation id', async () => {
    const { fake, store } = await grant();

    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: '2-a', charge: 0.001 });
    const afterFirst = await store.read({ spendBucket: SPEND_BUCKET });

    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: '2-a', charge: 0.001 });
    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: '2-a', charge: WORST_CASE });

    // A retried reconcile, or one racing the TTL that already reclaimed the reservation, must not
    // charge twice or release budget twice.
    expect(await store.read({ spendBucket: SPEND_BUCKET })).toEqual(afterFirst);
    expect(committedMicros(fake, SPEND_BUCKET)).toBe(1_000);
  });

  it('leaves an unknown id alone, without writing anything', async () => {
    const { fake, store } = await grant();
    const writesBefore = fake.log.filter((entry) => entry.op === 'set').length;

    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: 'ghost', charge: 0.5 });

    expect(fake.log.filter((entry) => entry.op === 'set').length).toBe(writesBefore);
    expect((await store.read({ spendBucket: SPEND_BUCKET })).spend.spentUsd).toBe(0);
  });

  it('finds a reservation taken under a different shard count', async () => {
    const fake = createFakeKvs();
    const eight = createKvsShardedCounterStore({ client: fake.client, shards: 8 });
    await eight.reserve(reserveRequest({ reservationId: 'r1' }));

    // The selector is deterministic, but a change to the configured shard count must not orphan a
    // reservation, so every shard is offered the id.
    const four = createKvsShardedCounterStore({ client: fake.client, shards: 8, shardFor: () => 0 });
    await four.reconcile({ spendBucket: SPEND_BUCKET, reservationId: 'r1', charge: 0.002 });

    const read = await eight.read({ spendBucket: SPEND_BUCKET });
    expect(read.spend.spentUsd).toBe(0.002);
    expect(read.spend.reservations).toEqual([]);
  });

  it('retries a lost write and rejects when contention outlasts the retry budget', async () => {
    const { fake, store } = await grant();
    fake.loseWrites(shardKey(SPEND_BUCKET, 2), 1);

    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: '2-a', charge: 0.001 });
    expect((await store.read({ spendBucket: SPEND_BUCKET })).spend.spentUsd).toBe(0.001);

    const second = await grant();
    second.fake.loseWrites(shardKey(SPEND_BUCKET, 2), 10);
    await expect(
      second.store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: '2-a', charge: 0.001 }),
    ).rejects.toThrow(KvsCounterStoreError);
  });

  it('rejects with the operation named when KVS fails', async () => {
    const { fake, store } = await grant();
    fake.failOnce('get');

    const error = await store
      .reconcile({ spendBucket: SPEND_BUCKET, reservationId: '2-a', charge: 0.001 })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(KvsCounterStoreError);
    expect((error as KvsCounterStoreError).operation).toBe('reconcile');
  });
});

/* -------------------------------------------------------------------------- */
/* read                                                                       */
/* -------------------------------------------------------------------------- */

describe('read', () => {
  it('merges the shards back into the one logical bucket the caller asked about', async () => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({
      client: fake.client,
      shards: 4,
      shardFor: explicitSelector,
    });
    for (const id of ['0-a', '1-a', '2-a', '3-a']) {
      await store.reserve(reserveRequest({ reservationId: id }));
    }
    await store.reconcile({ spendBucket: SPEND_BUCKET, reservationId: '0-a', charge: 0.001 });

    const read = await store.read({ spendBucket: SPEND_BUCKET, day: DAY });

    expect(read.spend.bucket).toBe(SPEND_BUCKET);
    expect(read.spend.spentUsd).toBe(0.001);
    expect(read.spend.reservedUsd).toBe(3 * WORST);
    expect(read.spend.reservations.map((reservation) => reservation.id).sort()).toEqual([
      '1-a',
      '2-a',
      '3-a',
    ]);
    // Four shard rows, one logical call bucket.
    expect(read.calls).toEqual([{ ...emptyBucket(CALLS_BUCKET), calls: 4 }]);
  });

  it('returns an empty bucket for a month nothing was ever spent in', async () => {
    const store = createKvsShardedCounterStore({ client: createFakeKvs().client, shards: 4 });

    expect(await store.read({ spendBucket: 'spend:production:1999-01' })).toEqual({
      spend: emptyBucket('spend:production:1999-01'),
      calls: [],
    });
  });

  it('filters call buckets to the requested day, across installations', async () => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({ client: fake.client, shards: 2 });

    await store.reserve(reserveRequest({ reservationId: 'a' }));
    await store.reserve(
      reserveRequest({ reservationId: 'b', callsBucket: 'calls:other:2025-03-10' }),
    );
    await store.reserve(
      reserveRequest({ reservationId: 'c', callsBucket: 'calls:abc123:2025-03-11' }),
    );

    const today = await store.read({ spendBucket: SPEND_BUCKET, day: DAY });
    expect(today.calls.map((bucket) => bucket.bucket)).toEqual([
      'calls:abc123:2025-03-10',
      'calls:other:2025-03-10',
    ]);

    const everything = await store.read({ spendBucket: SPEND_BUCKET });
    expect(everything.calls.map((bucket) => bucket.bucket)).toEqual([
      'calls:abc123:2025-03-10',
      'calls:abc123:2025-03-11',
      'calls:other:2025-03-10',
    ]);
  });

  it('walks every page of the scan, and stops at the page guard', async () => {
    const fake = createFakeKvs({}, 1); // one key per page
    const store = createKvsShardedCounterStore({ client: fake.client, shards: 1 });
    for (const installation of ['i1', 'i2', 'i3']) {
      await store.reserve(
        reserveRequest({
          reservationId: installation,
          callsBucket: `calls:${installation}:${DAY}`,
        }),
      );
    }

    expect((await store.read({ spendBucket: SPEND_BUCKET, day: DAY })).calls).toHaveLength(3);

    // A key space larger than the guard allows is truncated rather than walked unbounded; the
    // caps themselves are enforced by reserve, not by this view.
    const guarded = createKvsShardedCounterStore({
      client: fake.client,
      shards: 1,
      maxScanPages: 2,
    });
    expect((await guarded.read({ spendBucket: SPEND_BUCKET, day: DAY })).calls).toHaveLength(2);
  });

  it('rejects with the operation named when the scan fails', async () => {
    const fake = createFakeKvs();
    const store = createKvsShardedCounterStore({ client: fake.client, shards: 1 });
    fake.failOnce('scan');

    const error = await store
      .read({ spendBucket: SPEND_BUCKET })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(KvsCounterStoreError);
    expect((error as KvsCounterStoreError).operation).toBe('read');
  });
});

/* -------------------------------------------------------------------------- */
/* Parity with the core's reference model                                     */
/* -------------------------------------------------------------------------- */

describe('parity with createShardedCounterStore', () => {
  /** Reservations sorted by id, so insertion order does not make equal states look different. */
  const comparable = (bucket: SpendBucket): SpendBucket => ({
    ...bucket,
    reservations: [...bucket.reservations].sort((left, right) => left.id.localeCompare(right.id)),
  });

  it('produces the same outcomes and the same merged state on an identical command sequence', async () => {
    const shards = 4;
    const fake = createFakeKvs();
    const adapter = createKvsShardedCounterStore({
      client: fake.client,
      shards,
      shardFor: hashShardSelector,
    });
    const model = createShardedCounterStore({ shards, shardFor: hashShardSelector });

    const commands: Partial<CounterStoreReserveRequest>[] = [
      { reservationId: 'a', worstCaseUsd: 0.002, budgetUsd: 0.01 },
      { reservationId: 'b', worstCaseUsd: 0.002, budgetUsd: 0.01 },
      { reservationId: 'c', worstCaseUsd: 0.008, budgetUsd: 0.01 },
      // Refused: 'a' is still outstanding.
      { reservationId: 'a', worstCaseUsd: 0.001, budgetUsd: 0.01 },
      // Drives the daily-cap gate after the money gate has already granted.
      { reservationId: 'd', worstCaseUsd: 0.001, budgetUsd: 0.01, dailyCallCap: 2 },
      { reservationId: 'e', worstCaseUsd: 0.001, budgetUsd: 0.01, dailyCallCap: 2 },
      { reservationId: 'f', worstCaseUsd: 0.001, budgetUsd: 0.01 },
      // A different installation's day bucket.
      { reservationId: 'g', worstCaseUsd: 0.001, budgetUsd: 0.01, callsBucket: 'calls:other:2025-03-10' },
    ];

    for (const command of commands) {
      const request = reserveRequest(command);
      expect(await adapter.reserve(request)).toEqual(await model.reserve(request));
    }

    // Every branch of the charge semantics: actual usage, an overage, a call never sent,
    // sent-but-unknown, and an id neither store has ever seen.
    const reconciles = [
      { reservationId: 'a', charge: 0.001 },
      { reservationId: 'b', charge: 99 },
      { reservationId: 'c', charge: null },
      { reservationId: 'f', charge: WORST_CASE },
      { reservationId: 'ghost', charge: WORST_CASE },
    ] as const;
    for (const reconcile of reconciles) {
      await adapter.reconcile({ spendBucket: SPEND_BUCKET, ...reconcile });
      await model.reconcile({ spendBucket: SPEND_BUCKET, ...reconcile });
    }

    const fromAdapter = await adapter.read({ spendBucket: SPEND_BUCKET, day: DAY });
    const fromModel = await model.read({ spendBucket: SPEND_BUCKET, day: DAY });

    expect(comparable(fromAdapter.spend)).toEqual(comparable(fromModel.spend));
    expect(fromAdapter.calls).toEqual(fromModel.calls);
    // And the invariant both stores exist to protect, which sharding preserves because the slices
    // sum to exactly the budget.
    expect(fromAdapter.spend.spentUsd + fromAdapter.spend.reservedUsd).toBeLessThanOrEqual(0.01);
  });

  it('reclaims stale reservations the same way the model does', async () => {
    const shards = 2;
    const stale = { id: 'old', usd: 0.009, at: '2025-03-10T11:00:00.000Z' };
    const shard = Math.abs(hashShardSelector('old', shards)) % shards;

    const fake = createFakeKvs({
      [shardKey(SPEND_BUCKET, shard)]: {
        reservations: [{ id: stale.id, usdMicros: 9_000, at: stale.at }],
      },
    });
    const adapter = createKvsShardedCounterStore({ client: fake.client, shards });
    const model = createShardedCounterStore({
      shards,
      seed: [{ ...emptyBucket(shardKey(SPEND_BUCKET, shard)), reservations: [stale] }],
    });

    const request = reserveRequest({ reservationId: 'fresh', worstCaseUsd: 0.005, budgetUsd: 0.02 });
    expect(await adapter.reserve(request)).toEqual(await model.reserve(request));

    const fromAdapter = await adapter.read({ spendBucket: SPEND_BUCKET });
    const fromModel = await model.read({ spendBucket: SPEND_BUCKET });
    expect(comparable(fromAdapter.spend)).toEqual(comparable(fromModel.spend));
  });

  it('routes with the same default shard count and selector as the model', async () => {
    const fake = createFakeKvs();
    const adapter = createKvsShardedCounterStore({ client: fake.client });

    await adapter.reserve(reserveRequest({ reservationId: 'r1' }));

    const shard = hashShardSelector('r1', DEFAULT_SHARDS) % DEFAULT_SHARDS;
    expect(fake.store.has(shardKey(SPEND_BUCKET, shard))).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* The @forge/kvs seam                                                        */
/* -------------------------------------------------------------------------- */

describe('createForgeKvsClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const queryBuilder = (page: KvsPage<unknown>) => {
    const getMany = vi.fn().mockResolvedValue(page);
    const builder = {
      where: vi.fn(),
      cursor: vi.fn(),
      limit: vi.fn(),
      getMany,
    };
    builder.where.mockReturnValue(builder);
    builder.cursor.mockReturnValue(builder);
    builder.limit.mockReturnValue(builder);
    forgeKvs.query.mockReturnValue(builder);
    return builder;
  };

  it('reads and writes through the SDK by key', async () => {
    forgeKvs.get.mockResolvedValue({ rev: 3 });
    const client = createForgeKvsClient();

    expect(await client.get('spend:production:2025-03#1')).toEqual({ rev: 3 });
    expect(forgeKvs.get).toHaveBeenCalledWith('spend:production:2025-03#1');

    await client.set('spend:production:2025-03#1', { rev: 4 });
    expect(forgeKvs.set).toHaveBeenCalledWith('spend:production:2025-03#1', { rev: 4 });
  });

  it('scans by key prefix with a page limit and no cursor on the first page', async () => {
    const builder = queryBuilder({ results: [], nextCursor: 'next' });

    const page = await createForgeKvsClient().scan('calls:');

    expect(builder.where).toHaveBeenCalledWith('key', {
      condition: 'BEGINS_WITH',
      values: ['calls:'],
    });
    expect(builder.limit).toHaveBeenCalledWith(100);
    expect(builder.cursor).not.toHaveBeenCalled();
    expect(page.nextCursor).toBe('next');
  });

  it('passes the cursor through on subsequent pages', async () => {
    const builder = queryBuilder({ results: [{ key: 'calls:a:2025-03-10#0', value: { rev: 1 } }] });

    const page = await createForgeKvsClient().scan('calls:', 'next');

    expect(builder.cursor).toHaveBeenCalledWith('next');
    expect(page.results).toHaveLength(1);
  });
});
