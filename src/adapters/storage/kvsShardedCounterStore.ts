/**
 * The KVS implementation of {@link CounterStore}: the SQL-unavailable fallback for the LLM spend
 * buckets (Req 6.5, 22.3).
 *
 * `src/adapters/storage/sqlCounterStore.ts` is the primary store, and it is the better one — Forge
 * SQL gives a conditional `UPDATE` whose zero-affected-rows case *is* the admission denial, with
 * no window between deciding and writing. This module exists for the installations where the SQL
 * module is unavailable, and it has to reproduce the same {@link CounterStore} contract over a
 * store that offers no conditional write and no transaction across keys.
 *
 * ## Why sharding, and what it costs
 *
 * KVS has no compare-and-set on a plain key. The only way to apply a transition is
 * read-modify-write, and concurrent Forge invocations contending on one key would have to be
 * serialized by retries — which, on a single hot bucket, serializes every coverage call the app
 * makes. So each logical bucket is split across N keys (`{bucket}#{shard}`), a reservation is
 * routed to one of them by a hash of its id, and each shard enforces its own slice of the budget
 * and of the daily cap.
 *
 * The cost is utilization, not safety: a reservation routed to an exhausted shard is refused even
 * when a sibling shard still has room. That is the trade the design accepts in exchange for
 * spreading contention.
 *
 * ## The global bound survives the split
 *
 * > `Σ over shards (spent + outstanding) ≤ budget`
 *
 * This holds because {@link shardShare} splits the budget and the daily cap with **remainder
 * distribution**: `floor(total / N)` to every shard, plus one extra unit to the lowest-numbered
 * `total mod N` shards, so the slices sum to *exactly* the total. Neither rounding direction is
 * acceptable here — a plain `floor` would strand up to `N - 1` micro-dollars of budget unusable,
 * and a `ceil` would hand the shards collectively more than the configured total, which is an
 * over-grant of exactly the kind the guard exists to prevent. The split runs in integer
 * micro-dollars, matching the core's fourth safety invariant, so "sums to exactly the total" is an
 * exact statement rather than one that is true up to floating-point error.
 *
 * Each shard then caps its own committed-plus-outstanding total against its slice, by running the
 * core's {@link applyReserve} unchanged. Shard-local bounds that sum to the budget give the global
 * bound. This module deliberately does not re-implement the admission arithmetic: the transition
 * is the core's pure function, and the only thing added here is persistence, shard routing, and
 * the retry loop that stands in for atomicity. That is what makes this store behaviourally
 * identical to the core's in-process model, `createShardedCounterStore`, which is its reference.
 *
 * ## Compare-and-set, emulated
 *
 * Each shard record carries a revision and the token of the invocation that last wrote it. A
 * transition reads the record, computes the new state from it, writes the record stamped
 * `rev + 1` with its own token, and then **reads the record back**. If the readback shows that
 * revision and that token, the write survived and the transition is committed. If it shows
 * anything else, a concurrent invocation overwrote it, so this invocation's write is simply lost —
 * it is discarded and the whole transition is retried from the fresh state.
 *
 * The convergence argument: of two invocations that race, the one whose write landed last sees its
 * own token and proceeds; the other sees a foreign token and retries against a state that already
 * includes the winner's effect. So a lost write is never silently treated as applied, and a
 * reservation is never counted twice.
 *
 * The residual window is the one the design names and accepts: if the readback itself is served
 * stale, both invocations could believe they committed, and a shard can overshoot by at most one
 * in-flight worst-case reservation (`≤ N × maxReservationUsd` overall, surfaced on the admin
 * page). The SQL path has no such window, which is why it is the primary.
 *
 * ## Fail-safe directions
 *
 * Every failure here closes the budget rather than opening it:
 *
 * - Retries exhausted, or KVS rejects → the reserve **rejects**, which the {@link CounterStore}
 *   contract defines as a denial (the store could not prove there is budget left). Any claim this
 *   invocation managed to write is released first, so a failed reserve never leaves budget held by
 *   a call that was never made.
 * - The daily cap refusing after the money reservation was granted → the money reservation is
 *   released, which is the two-phase rollback the design's SQL transaction provides.
 * - Expiry **commits in both branches**, granted and denied. Following the design's pseudocode —
 *   expire inside the transaction, roll the transaction back on denial — would be self-perpetuating
 *   here exactly as it would in SQL: a bucket is normally denied *because* stale reservations hold
 *   it closed, so undoing the reclaim on denial would keep it closed for the rest of the month with
 *   no spend behind it. Committing the reclaimed state on the denial path is what lets a stalled
 *   bucket reopen.
 * - A housekeeping write that fails (committing an expiry on a denial, or releasing a claim) is
 *   swallowed: the stale rows keep holding their worst case until the next attempt or until the
 *   month-keyed bucket rolls over. Over-restrictive, never over-granting.
 */

import { kvs } from '@forge/kvs';

import {
  applyReconcile,
  applyReserve,
  emptyBucket,
  hashShardSelector,
  type CounterStore,
  type CounterStoreReadRequest,
  type CounterStoreReadResult,
  type CounterStoreReconcileRequest,
  type CounterStoreReserveOutcome,
  type CounterStoreReserveRequest,
  type ShardSelector,
  type SpendDenialReason,
} from '../../core/spend/spendGuard';
import type { SpendBucket, SpendReservation } from '../../core/types';

/* -------------------------------------------------------------------------- */
/* Money                                                                      */
/* -------------------------------------------------------------------------- */

/** Micro-dollars per dollar; the unit every stored amount and every split uses. */
const MICROS_PER_USD = 1_000_000;

/**
 * Dollars as integer micro-dollars, mirroring the core's conversion exactly so that a bucket
 * written here and a bucket modelled by `createShardedCounterStore` hold the same integers. A
 * non-finite or negative amount counts as nothing.
 */
const toMicros = (usd: number): number =>
  typeof usd === 'number' && Number.isFinite(usd) && usd > 0 ? Math.round(usd * MICROS_PER_USD) : 0;

/** Integer micro-dollars back to dollars. */
const fromMicros = (micros: number): number => micros / MICROS_PER_USD;

/** A count or cap from configuration; anything unusable counts as zero. */
const cap = (value: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/** An integer as storage hands it back, defensively: anything unreadable counts as zero. */
const asInteger = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
};

/* -------------------------------------------------------------------------- */
/* The shard split                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Shard `shard`'s slice of an integer `total` across `shards` shards: `floor(total / shards)`,
 * plus one extra unit for each of the lowest-numbered `total mod shards` shards.
 *
 * The property that matters, and the reason this is exported rather than inlined:
 *
 * > `Σ over shard ∈ [0, shards) shardShare(total, shards, shard) === total`
 *
 * exactly, for every non-negative integer total and every shard count. The global no-over-grant
 * bound is shard-local bounds summed, so a split that summed to more than the total would let the
 * shards collectively grant more than the configured budget, and a split that summed to less would
 * strand budget the operator paid for. Mirrors the core's private `shardShare`, which is what
 * `createShardedCounterStore` splits with.
 *
 * A non-positive or unusable total is nothing to split, and a shard index outside the range gets
 * nothing.
 */
export const shardShare = (total: number, shards: number, shard: number): number => {
  const count = Math.max(1, Math.floor(cap(shards)) || 1);
  const amount = cap(total);
  if (!Number.isInteger(shard) || shard < 0 || shard >= count) return 0;
  return Math.floor(amount / count) + (shard < amount % count ? 1 : 0);
};

/** The KVS key of one shard of a logical bucket. `#` is inside the KVS key charset. */
export const shardKey = (bucket: string, shard: number): string => `${bucket}#${shard}`;

/** The logical bucket a shard key belongs to. */
const logicalKey = (key: string): string => key.split('#')[0] ?? key;

/** The day key embedded in a `calls:{installationId}:{YYYY-MM-DD}` bucket, if it is one. */
const dayOfCallsBucket = (bucket: string): string | null => {
  const parts = typeof bucket === 'string' ? bucket.split(':') : [];
  if (parts.length < 3 || parts[0] !== 'calls') return null;
  return parts[parts.length - 1] ?? null;
};

/** The prefix every call bucket key shares, for the `read` scan. */
const CALL_BUCKET_PREFIX = 'calls:';

/* -------------------------------------------------------------------------- */
/* The stored record                                                          */
/* -------------------------------------------------------------------------- */

/** A reservation as stored: integer micro-dollars, and the instant it was taken. */
interface StoredReservation {
  id: string;
  usdMicros: number;
  at: string;
}

/**
 * One shard of one logical bucket, as persisted under `{bucket}#{shard}`.
 *
 * Money is stored in integer micro-dollars for the same reason the SQL schema does it: admission
 * compares integers, so the safety invariant is exact rather than true-up-to-representation-error.
 *
 * `rev` and `writer` are the compare-and-set apparatus. `writer` is what makes a readback
 * conclusive: `rev` alone cannot distinguish "my write survived" from "a concurrent write landed
 * on the same revision", and treating the latter as success is how a lost update would silently
 * become an over-grant.
 *
 * Outstanding spend is deliberately **not** stored. It is derived from `reservations` on every
 * read, which is the core's second safety invariant: a counter that had drifted below the true
 * outstanding total would quietly grant budget that is already committed.
 */
interface ShardRecord {
  rev: number;
  writer: string;
  spentMicros: number;
  calls: number;
  reservations: StoredReservation[];
}

/** A record that was read, or the empty shard an absent key stands for (lazy bucket creation). */
interface LoadedShard {
  key: string;
  rev: number;
  bucket: SpendBucket;
}

/**
 * A stored record as the core's transitions want it: a {@link SpendBucket} with `reservedUsd`
 * derived from the reservations, counters floored at zero, and unusable reservation rows dropped.
 */
const toBucket = (key: string, record: ShardRecord | undefined): SpendBucket => {
  const reservations: SpendReservation[] = (record?.reservations ?? []).flatMap((stored) => {
    const id = typeof stored?.id === 'string' ? stored.id : '';
    if (id === '') return [];
    return [
      {
        id,
        usd: fromMicros(Math.max(0, asInteger(stored.usdMicros))),
        at: typeof stored.at === 'string' ? stored.at : '',
      },
    ];
  });

  return {
    bucket: key,
    spentUsd: fromMicros(Math.max(0, asInteger(record?.spentMicros))),
    reservedUsd: fromMicros(
      reservations.reduce((total, reservation) => total + toMicros(reservation.usd), 0),
    ),
    calls: Math.max(0, asInteger(record?.calls)),
    reservations,
  };
};

/** A {@link SpendBucket} back into a record, stamped with the revision and token being written. */
const toRecord = (bucket: SpendBucket, rev: number, writer: string): ShardRecord => ({
  rev,
  writer,
  spentMicros: toMicros(bucket.spentUsd),
  calls: Math.max(0, Math.floor(bucket.calls)),
  reservations: bucket.reservations.map((reservation) => ({
    id: reservation.id,
    usdMicros: toMicros(reservation.usd),
    at: reservation.at,
  })),
});

/**
 * A comparable summary of a bucket's accounting state, used to tell whether a transition actually
 * changed anything worth a write. Reservation ids are sorted, so insertion order alone never looks
 * like a change.
 */
const signature = (bucket: SpendBucket): string =>
  [
    toMicros(bucket.spentUsd),
    Math.floor(bucket.calls),
    ...bucket.reservations
      .map((reservation) => `${reservation.id}:${toMicros(reservation.usd)}`)
      .sort(),
  ].join('|');

/* -------------------------------------------------------------------------- */
/* The KVS port                                                               */
/* -------------------------------------------------------------------------- */

/** One page of a prefix scan. */
export interface KvsPage<T> {
  results: { key: string; value: T }[];
  nextCursor?: string;
}

/**
 * The three operations this store needs from KVS, narrowed so the store's logic can be driven by a
 * recording fake in tests and so the SDK's shape is adapted in exactly one place.
 */
export interface KvsClient {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  /** Keys beginning with `prefix`, one page at a time. */
  scan<T>(prefix: string, cursor?: string): Promise<KvsPage<T>>;
}

/** The query builder slice of `@forge/kvs` this adapter uses. */
interface ForgeKvsQueryBuilder {
  where(
    property: 'key',
    condition: { condition: 'BEGINS_WITH'; values: [string] },
  ): ForgeKvsQueryBuilder;
  cursor(cursor: string): ForgeKvsQueryBuilder;
  limit(limit: number): ForgeKvsQueryBuilder;
  getMany<T>(): Promise<KvsPage<T>>;
}

/** The slice of the `@forge/kvs` client this adapter uses. */
export interface ForgeKvsApi {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  query(): ForgeKvsQueryBuilder;
}

/** How many keys one page of the `read` scan asks for. */
const SCAN_PAGE_SIZE = 100;

/** The `@forge/kvs`-backed client used in the app. */
export const createForgeKvsClient = (client: ForgeKvsApi = kvs): KvsClient => ({
  get: (key) => client.get(key),
  set: (key, value) => client.set(key, value),
  scan: async (prefix, cursor) => {
    const base = client
      .query()
      .where('key', { condition: 'BEGINS_WITH', values: [prefix] })
      .limit(SCAN_PAGE_SIZE);
    return (cursor == null ? base : base.cursor(cursor)).getMany();
  },
});

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

/** Which store operation failed; carried on the error so a log line can name it. */
export type KvsCounterStoreOperation = 'reserve' | 'reconcile' | 'read';

/**
 * A storage failure, raised after any claim this invocation made has been compensated.
 *
 * The {@link CounterStore} contract defines what each rejection means to the guard: a `reserve`
 * rejection is a denial (the store could not prove there is budget left), a `reconcile` rejection
 * is survivable (the reservation's TTL reclaims what the write would have released), and a `read`
 * rejection shows the admin page an empty ledger rather than failing the page.
 *
 * The message names the operation only. Bucket keys embed installation ids, and keys are not
 * log-safe material (Req 22.4, 22.5), so none is interpolated.
 */
export class KvsCounterStoreError extends Error {
  readonly operation: KvsCounterStoreOperation;

  constructor(operation: KvsCounterStoreOperation, cause: unknown) {
    super(`KVS spend counter ${operation} failed`);
    this.name = 'KvsCounterStoreError';
    this.operation = operation;
    this.cause = cause;
  }
}

/* -------------------------------------------------------------------------- */
/* Options                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Shards per logical bucket. Eight spreads contention across the Forge invocations one
 * installation realistically runs concurrently, while keeping each shard's slice of the default
 * $15 budget large enough ($1.875) to admit many worst-case calls — a shard slice smaller than one
 * worst-case reservation would refuse every call routed to it.
 */
export const DEFAULT_SHARDS = 8;

/**
 * How many times a transition re-reads and re-applies after a lost write. Contention on a single
 * shard is the only thing that triggers a retry, and a handful of attempts is far more than enough
 * for the sharded key space; the point of the bound is that a pathologically contended shard
 * denies rather than spinning inside the caller's deadline (Req 11.1).
 */
export const DEFAULT_MAX_ATTEMPTS = 4;

export interface KvsShardedCounterStoreOptions {
  /** Defaults to {@link createForgeKvsClient}. */
  client?: KvsClient;
  /** Defaults to {@link DEFAULT_SHARDS}. */
  shards?: number;
  /** Defaults to the core's `hashShardSelector`: FNV-1a over the reservation id. */
  shardFor?: ShardSelector;
  /** Defaults to {@link DEFAULT_MAX_ATTEMPTS}. */
  maxAttempts?: number;
  /** Max pages the `read` scan will walk, so a huge key space cannot run unbounded. */
  maxScanPages?: number;
}

/** Enough pages to cover every installation's call shards for a day at {@link SCAN_PAGE_SIZE}. */
const DEFAULT_MAX_SCAN_PAGES = 50;

const denied = (reason: SpendDenialReason): CounterStoreReserveOutcome => ({
  granted: false,
  reason,
});

/* -------------------------------------------------------------------------- */
/* The store                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Build the KVS sharded counter store (Req 6.5, 22.3).
 *
 * Behaviourally identical to the core's `createShardedCounterStore`, which is the reference model
 * for this adapter: the same command sequence produces the same grants, denials, reasons, and
 * merged bucket contents. The difference is only that the state is persisted and that the
 * read-modify-write is guarded by a revision check, so it survives across Forge invocations
 * instead of living in one event loop.
 */
export const createKvsShardedCounterStore = (
  options: KvsShardedCounterStoreOptions = {},
): CounterStore => {
  const client = options.client ?? createForgeKvsClient();
  const shards = Math.max(1, Math.floor(cap(options.shards ?? DEFAULT_SHARDS)) || 1);
  const shardFor = options.shardFor ?? hashShardSelector;
  const maxAttempts = Math.max(1, Math.floor(cap(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)) || 1);
  const maxScanPages = Math.max(
    1,
    Math.floor(cap(options.maxScanPages ?? DEFAULT_MAX_SCAN_PAGES)) || 1,
  );

  /** Which shard a reservation belongs to. Deterministic, so a replayed id lands identically. */
  const shardOf = (reservationId: string): number =>
    Math.abs(Math.floor(shardFor(reservationId, shards))) % shards;

  const load = async (key: string): Promise<LoadedShard> => {
    const record = await client.get<ShardRecord>(key);
    return { key, rev: Math.max(0, asInteger(record?.rev)), bucket: toBucket(key, record) };
  };

  /**
   * Write a shard and confirm the write survived.
   *
   * The readback is the whole of the atomicity story: a concurrent invocation that overwrote this
   * one leaves a different token behind, and reporting `false` means the caller discards its
   * computed transition and starts over from the fresh state rather than assuming an effect it no
   * longer has.
   */
  const compareAndSet = async (
    shard: LoadedShard,
    next: SpendBucket,
    writer: string,
  ): Promise<boolean> => {
    const rev = shard.rev + 1;
    await client.set<ShardRecord>(shard.key, toRecord(next, rev, writer));
    const after = await client.get<ShardRecord>(shard.key);
    return asInteger(after?.rev) === rev && after?.writer === writer;
  };

  /**
   * Remove one reservation from a shard, as the compensation for a claim that was granted money
   * but then refused by a later gate.
   *
   * Quiet and best-effort: if every attempt loses its write, the reservation's TTL reclaims the
   * amount on the next reserve against this bucket, so there is nothing worth failing the caller
   * over. It removes only the named id, so an expiry committed by the same transition stays
   * committed.
   */
  const release = async (key: string, reservationId: string): Promise<void> => {
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const shard = await load(key);
        const transition = applyReconcile(
          { spend: shard.bucket, calls: emptyBucket(key) },
          { reservationId, charge: null },
        );
        if (!transition.applied) return;
        const writer = `rel:${reservationId}#${attempt}`;
        if (await compareAndSet(shard, transition.state.spend, writer)) return;
      }
    } catch {
      // See above: the TTL is the backstop.
    }
  };

  const reserve = async (
    request: CounterStoreReserveRequest,
  ): Promise<CounterStoreReserveOutcome> => {
    const shard = shardOf(request.reservationId);
    const spendKey = shardKey(request.spendBucket, shard);
    const callsKey = shardKey(request.callsBucket, shard);

    // Each shard enforces its own slice. The slices sum to exactly the configured total, so the
    // global `spent + reserved ≤ budget` bound is the shard-local bounds added up.
    const shardedRequest: CounterStoreReserveRequest = {
      ...request,
      spendBucket: spendKey,
      callsBucket: callsKey,
      budgetUsd: fromMicros(shardShare(toMicros(request.budgetUsd), shards, shard)),
      dailyCallCap: shardShare(cap(request.dailyCallCap), shards, shard),
    };

    let claimed = false;

    try {
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const spendShard = await load(spendKey);
        const callsShard = await load(callsKey);
        const transition = applyReserve(
          { spend: spendShard.bucket, calls: callsShard.bucket },
          shardedRequest,
        );

        if (!transition.granted) {
          // Expiry commits even though this reservation is refused. The reclaimed headroom is
          // what lets a bucket held closed by stale reservations ever reopen; a failure to write
          // it is housekeeping, not part of the decision.
          if (signature(transition.state.spend) !== signature(spendShard.bucket)) {
            try {
              await compareAndSet(
                spendShard,
                transition.state.spend,
                `exp:${request.reservationId}#${attempt}`,
              );
            } catch {
              // Stale rows keep holding their worst case until the next attempt or the month
              // rolls over: over-restrictive, never over-granting.
            }
          }
          return denied(transition.reason);
        }

        // The claim. Nothing is written yet if this loses, so the retry is a clean re-read.
        if (
          !(await compareAndSet(
            spendShard,
            transition.state.spend,
            `res:${request.reservationId}#${attempt}`,
          ))
        ) {
          continue;
        }
        claimed = true;

        // The daily cap. The money reservation is already granted at this point, so a lost write
        // here has to be undone before retrying — otherwise the re-read would see this
        // invocation's own reservation outstanding and refuse it as a duplicate id.
        if (
          await compareAndSet(
            callsShard,
            transition.state.calls,
            `cnt:${request.reservationId}#${attempt}`,
          )
        ) {
          return { granted: true, reservedUsd: transition.reservedUsd };
        }

        await release(spendKey, request.reservationId);
        claimed = false;
      }

      // Contention this store could not resolve is not proof that there is budget left, so it
      // denies. Nothing is outstanding here: the last iteration either never claimed or released.
      throw new Error(`exhausted ${maxAttempts} compare-and-set attempts`);
    } catch (error) {
      // A claim that may have landed is released before the rejection surfaces, so a failed
      // reserve never leaves budget held by a call that was never made.
      if (claimed) await release(spendKey, request.reservationId);
      throw new KvsCounterStoreError('reserve', error);
    }
  };

  /**
   * Replace an outstanding reservation with what the call actually cost.
   *
   * The id is offered to every shard rather than only to the one the selector names. The selector
   * is deterministic, but a change to the configured shard count would otherwise orphan every
   * reservation taken under the old count — and {@link applyReconcile}'s unknown-id no-op makes
   * the misses free, which is also what keeps this idempotent: reconciling twice, or reconciling a
   * reservation the TTL already reclaimed, cannot double-release budget.
   */
  const reconcile = async (request: CounterStoreReconcileRequest): Promise<void> => {
    try {
      for (let shard = 0; shard < shards; shard += 1) {
        const key = shardKey(request.spendBucket, shard);

        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          const spendShard = await load(key);
          const transition = applyReconcile(
            { spend: spendShard.bucket, calls: emptyBucket(key) },
            request,
          );
          // Not this shard's reservation: no write, so a reconcile costs one read per shard that
          // does not hold the id rather than a write to every shard.
          if (!transition.applied) break;

          const writer = `rec:${request.reservationId}#${shard}#${attempt}`;
          if (await compareAndSet(spendShard, transition.state.spend, writer)) break;

          if (attempt === maxAttempts - 1) {
            throw new Error(`exhausted ${maxAttempts} compare-and-set attempts`);
          }
        }
      }
    } catch (error) {
      throw new KvsCounterStoreError('reconcile', error);
    }
  };

  /**
   * Merge shard records back into the one logical bucket a caller asked about, so a summary over
   * this store reads the same as one over the single-row SQL store.
   *
   * Outstanding dollars are summed from the merged reservations rather than from any stored
   * counter, for the same reason the SQL store's `read` does it: a drifted mirror must never be
   * able to under-report what is in flight.
   */
  const merge = (bucket: string, rows: readonly SpendBucket[]): SpendBucket => {
    const reservations = rows.flatMap((row) => row.reservations);
    return {
      bucket,
      spentUsd: fromMicros(rows.reduce((total, row) => total + toMicros(row.spentUsd), 0)),
      reservedUsd: fromMicros(
        reservations.reduce((total, reservation) => total + toMicros(reservation.usd), 0),
      ),
      calls: rows.reduce((total, row) => total + row.calls, 0),
      reservations,
    };
  };

  const read = async (request: CounterStoreReadRequest): Promise<CounterStoreReadResult> => {
    try {
      // The money shards are addressed directly: the shard count is known, so the logical bucket
      // needs no scan.
      const spendRows: SpendBucket[] = [];
      for (let shard = 0; shard < shards; shard += 1) {
        spendRows.push((await load(shardKey(request.spendBucket, shard))).bucket);
      }

      // Call buckets are keyed per installation and per day, so the set of them is not known
      // ahead of time and has to be scanned. The page guard bounds a key space that grows with
      // installations and days.
      const callRows = new Map<string, SpendBucket[]>();
      let cursor: string | undefined;
      for (let page = 0; page < maxScanPages; page += 1) {
        const batch = await client.scan<ShardRecord>(CALL_BUCKET_PREFIX, cursor);
        for (const entry of batch.results ?? []) {
          const key = typeof entry?.key === 'string' ? entry.key : '';
          if (key === '') continue;
          const logical = logicalKey(key);
          const day = dayOfCallsBucket(logical);
          if (day == null || (request.day != null && day !== request.day)) continue;
          callRows.set(logical, [...(callRows.get(logical) ?? []), toBucket(key, entry.value)]);
        }
        cursor = batch.nextCursor;
        if (cursor == null) break;
      }

      return {
        spend: merge(request.spendBucket, spendRows),
        calls: [...callRows.keys()]
          .sort()
          .map((logical) => merge(logical, callRows.get(logical) ?? [])),
      };
    } catch (error) {
      throw new KvsCounterStoreError('read', error);
    }
  };

  return { reserve, reconcile, read };
};
