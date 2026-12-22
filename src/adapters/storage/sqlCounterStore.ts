/**
 * The Forge SQL implementation of {@link CounterStore}: persistence and atomicity for the LLM
 * spend buckets (Req 6.5, 22.3).
 *
 * The core's `LlmSpendGuard` is pure — a state snapshot in, a new snapshot and an outcome out.
 * This module is the whole of the impure surface underneath it, and it owns exactly the two things
 * the core cannot provide: durable buckets, and the guarantee that read-decide-write cannot be
 * split apart by a concurrent Forge invocation.
 *
 * ## The safety invariant, in SQL
 *
 * > `spentUsd + Σ outstanding reservations ≤ budgetUsd` holds after every transition, for every
 * > interleaving of reserve, reconcile, and expiry.
 *
 * Three statements carry it, and the shape of each is load-bearing:
 *
 * 1. **The claim.** `INSERT ... ON DUPLICATE KEY UPDATE reservation_id = reservation_id` on
 *    `(bucket, reservation_id)`. The primary key makes this an exclusive claim: one affected row
 *    means this invocation owns the reservation, zero means the id is already outstanding and the
 *    call is refused rather than admitted into bookkeeping where reconciliation could release the
 *    wrong amount.
 * 2. **The admission.** One conditional `UPDATE` whose `WHERE` clause *is* the budget test:
 *    ```sql
 *    WHERE s.bucket = ? AND s.spent_micros + (SELECT COALESCE(SUM(r.usd_micros), 0) ...) <= ?
 *    ```
 *    Zero affected rows is the denial. This is the one thing that must not be substituted with a
 *    read-then-write: `SELECT` the total, compare it in TypeScript, then `UPDATE` leaves a window
 *    in which two invocations both read the same remaining dollar and both admit a call. Inside a
 *    single statement there is no window — the engine evaluates the predicate and applies the
 *    write without an interleaving point, so of two concurrent calls that cannot both fit, exactly
 *    one sees a non-zero affected-row count.
 * 3. **The call cap.** `UPDATE llm_calls SET calls = calls + 1 WHERE bucket = ? AND calls + 1 <= ?`
 *    — the same pattern over the daily per-installation count. A cap of 0 makes the predicate
 *    unsatisfiable, which is how a cap of 0 disables Forge LLM calls entirely.
 *
 * The reservation is counted by the admission test because it was already inserted: the claim row
 * is inside the `SUM`, so `spent + Σ reservations ≤ budget` is literally the core's
 * `spent + reserved + worstCase ≤ budget`. Outstanding spend is therefore **derived** on every
 * transition, never accumulated, which is the core's second invariant expressed in the schema (see
 * {@link ./spendSchema}).
 *
 * ## Why there is no `BEGIN`/`COMMIT` by default
 *
 * The design wraps the two conditional updates in a transaction. Forge SQL does not support
 * multi-statement transactions, and limits each statement to a single query, so `START TRANSACTION`
 * and `COMMIT` cannot be relied on to bracket anything — at best they are no-ops on a connection
 * the next statement may not even use, and at worst `COMMIT` errors and fails an otherwise-sound
 * reservation.
 *
 * So atomicity here is **statement-scoped**, and the rollback the transaction existed for is a
 * compensating release instead: {@link SPEND_STATEMENTS.releaseReservation} deletes the claim row
 * by id. That is strictly stronger than relying on a rollback, because it is correct whether or
 * not transaction semantics hold, and it is idempotent — if a real rollback already removed the
 * row, the delete matches nothing. {@link SqlTransactionMode} `'EXPLICIT'` additionally brackets
 * the critical section with `START TRANSACTION` / `COMMIT` / `ROLLBACK` for a platform that gains
 * transaction support; the compensation still runs, so the two modes are behaviourally identical.
 *
 * Every failure direction is chosen so that it closes the budget rather than opening it. A claim
 * that is inserted but never admitted holds its worst case until the TTL reclaims it; a charge
 * that commits before its claim row is deleted is briefly counted twice. Both make the next
 * reservation *more* likely to be refused, never less.
 *
 * ## Expiry is committed even when the reservation that triggered it is denied
 *
 * This is the one place where following the design's pseudocode literally would be a bug, and it
 * is worth being explicit about because the failure is self-perpetuating rather than transient.
 *
 * The pseudocode expires stale reservations inside the transaction and rolls the whole transaction
 * back on denial. But a bucket is normally denied *because* of the stale reservations holding it
 * closed — so the denial would undo the only thing that could ever reopen it. Every subsequent
 * reserve would expire the same stale rows, be denied by what it just reclaimed, and roll the
 * reclaim back. The budget would stay closed for the rest of the calendar month with no spend
 * behind it.
 *
 * {@link SPEND_STATEMENTS.expireReservations} therefore runs as its own statement **before** the
 * critical section, outside anything a denial unwinds, and its errors are swallowed because it is
 * housekeeping rather than part of the admission decision. The two-phase rollback the design
 * actually needs is kept and is tested: when the daily-cap check refuses after the money
 * reservation was granted, the money reservation is released, not committed.
 */

import { sql } from '@forge/sql';

import {
  emptyBucket,
  parseInstant,
  type CounterStore,
  type CounterStoreReadRequest,
  type CounterStoreReadResult,
  type CounterStoreReconcileRequest,
  type CounterStoreReserveOutcome,
  type CounterStoreReserveRequest,
  type SpendDenialReason,
  WORST_CASE,
} from '../../core/spend/spendGuard';
import type { SpendBucket, SpendReservation } from '../../core/types';

import {
  LLM_CALLS_TABLE,
  LLM_SPEND_RESERVATION_TABLE,
  LLM_SPEND_TABLE,
  REVISION_COLUMN,
} from './spendSchema';

/* -------------------------------------------------------------------------- */
/* Money                                                                      */
/* -------------------------------------------------------------------------- */

/** Micro-dollars per dollar; the unit every stored amount and every comparison uses. */
const MICROS_PER_USD = 1_000_000;

/**
 * Dollars as integer micro-dollars, mirroring the core's conversion exactly so a bucket written
 * here and a bucket modelled by `createInMemoryCounterStore` hold the same integers. A non-finite
 * or negative amount counts as nothing.
 */
const toMicros = (usd: number): number =>
  typeof usd === 'number' && Number.isFinite(usd) && usd > 0 ? Math.round(usd * MICROS_PER_USD) : 0;

/** Integer micro-dollars back to dollars. */
const fromMicros = (micros: number): number => micros / MICROS_PER_USD;

/** A count or cap from configuration; anything unusable counts as zero. */
const cap = (value: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/** A `BIGINT` as the driver hands it back: a number, or a string when it exceeds 2^53. */
const asInteger = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
};

/* -------------------------------------------------------------------------- */
/* The SQL                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Outstanding micro-dollars for the row being updated, recomputed from the reservation rows.
 *
 * Inlined into both the `SET` and the `WHERE` of the admission statement so that the figure the
 * budget is tested against and the figure written back are evaluated in the same statement, from
 * the same snapshot. Stale rows are not excluded here: by the time the admission runs, expiry has
 * already deleted them (or deliberately left them, when the request instant was unreadable).
 */
const OUTSTANDING_MICROS = `(SELECT COALESCE(SUM(r.usd_micros), 0)
     FROM ${LLM_SPEND_RESERVATION_TABLE} r
    WHERE r.bucket = s.bucket)`;

/**
 * Every statement the store issues, named so tests can assert the shape that carries the safety
 * invariant rather than only the outcome.
 */
export const SPEND_STATEMENTS = {
  /** Lazy bucket creation: an absent bucket is an empty bucket, so first touch materializes it. */
  ensureSpendBucket: `INSERT INTO ${LLM_SPEND_TABLE} (bucket) VALUES (?)
 ON DUPLICATE KEY UPDATE bucket = bucket`,

  ensureCallsBucket: `INSERT INTO ${LLM_CALLS_TABLE} (bucket) VALUES (?)
 ON DUPLICATE KEY UPDATE bucket = bucket`,

  /**
   * Reclaim reservations older than the TTL. `taken_at_ms IS NOT NULL` keeps a reservation whose
   * instant could not be parsed: releasing one whose age is unknown could release a live call and
   * over-grant against it.
   */
  expireReservations: `DELETE FROM ${LLM_SPEND_RESERVATION_TABLE}
 WHERE bucket = ? AND taken_at_ms IS NOT NULL AND taken_at_ms < ?`,

  /** Rewrite the mirrored outstanding total after rows were added or removed out of band. */
  resyncReserved: `UPDATE ${LLM_SPEND_TABLE} s
   SET s.${REVISION_COLUMN} = s.${REVISION_COLUMN} + 1,
       s.reserved_micros = ${OUTSTANDING_MICROS}
 WHERE s.bucket = ?`,

  /** The exclusive claim. Zero affected rows means the id is already outstanding. */
  claimReservation: `INSERT INTO ${LLM_SPEND_RESERVATION_TABLE}
   (bucket, reservation_id, usd_micros, taken_at, taken_at_ms)
 VALUES (?, ?, ?, ?, ?)
 ON DUPLICATE KEY UPDATE reservation_id = reservation_id`,

  /**
   * The admission gate. Zero affected rows is the denial, and `rev` is bumped so that a matched
   * row always reports as changed — otherwise a recomputed total identical to the stored one would
   * be indistinguishable from a predicate that did not match.
   */
  admitReservation: `UPDATE ${LLM_SPEND_TABLE} s
   SET s.${REVISION_COLUMN} = s.${REVISION_COLUMN} + 1,
       s.reserved_micros = ${OUTSTANDING_MICROS}
 WHERE s.bucket = ?
   AND s.spent_micros + ${OUTSTANDING_MICROS} <= ?`,

  /** The daily cap gate. A cap of 0 makes the predicate unsatisfiable. */
  countCall: `UPDATE ${LLM_CALLS_TABLE}
   SET calls = calls + 1
 WHERE bucket = ? AND calls + 1 <= ?`,

  /** The compensating release: the two-phase rollback, idempotent in the reservation id. */
  releaseReservation: `DELETE FROM ${LLM_SPEND_RESERVATION_TABLE}
 WHERE bucket = ? AND reservation_id = ?`,

  /** Read one reservation's amount, to clamp the actual charge to what was reserved. */
  selectReservation: `SELECT usd_micros
   FROM ${LLM_SPEND_RESERVATION_TABLE}
  WHERE bucket = ? AND reservation_id = ?`,

  /** Commit the reconciled charge. Deliberately does not touch the daily call count. */
  chargeSpend: `UPDATE ${LLM_SPEND_TABLE} s
   SET s.${REVISION_COLUMN} = s.${REVISION_COLUMN} + 1,
       s.spent_micros = s.spent_micros + ?
 WHERE s.bucket = ?`,

  selectSpend: `SELECT bucket, spent_micros
   FROM ${LLM_SPEND_TABLE}
  WHERE bucket = ?`,

  selectReservations: `SELECT reservation_id, usd_micros, taken_at
   FROM ${LLM_SPEND_RESERVATION_TABLE}
  WHERE bucket = ?
  ORDER BY reservation_id`,

  selectCalls: `SELECT bucket, calls
   FROM ${LLM_CALLS_TABLE}
  WHERE bucket LIKE ?
  ORDER BY bucket`,

  startTransaction: 'START TRANSACTION',
  commit: 'COMMIT',
  rollback: 'ROLLBACK',
} as const;

/* -------------------------------------------------------------------------- */
/* The executor port                                                          */
/* -------------------------------------------------------------------------- */

/** What a bound parameter may be. `null` stands for an unparsable reservation instant. */
export type SqlParameter = string | number | null;

/**
 * The three operations the store needs from Forge SQL, narrowed so the store's logic can be driven
 * by a recording fake in tests and so affected-row extraction lives in exactly one place.
 */
export interface SqlExecutor {
  /** Run a write and return its affected-row count — the signal every gate here reads. */
  update(statement: string, params?: readonly SqlParameter[]): Promise<number>;
  select<Row>(statement: string, params?: readonly SqlParameter[]): Promise<Row[]>;
  /** Run a parameterless statement (the transaction keywords). */
  raw(statement: string): Promise<void>;
}

/** The slice of the `@forge/sql` client this adapter uses. */
export interface ForgeSqlClient {
  prepare(statement: string): {
    bindParams(...params: SqlParameter[]): { execute(): Promise<unknown> };
  };
  executeRaw(statement: string): Promise<unknown>;
}

/**
 * The affected-row count of a write, or 0 when the response cannot be read.
 *
 * Zero is the fail-safe reading: every caller treats it as "the condition did not hold", so an
 * unrecognizable response denies a reservation rather than admitting one it cannot account for.
 */
const affectedRows = (payload: unknown): number => {
  const record = Array.isArray(payload) ? payload[0] : payload;
  const value = (record as { affectedRows?: unknown } | null | undefined)?.affectedRows;
  if (value == null) return 0;
  const parsed = asInteger(value);
  return parsed > 0 ? parsed : 0;
};

/** The row list of a read, or an empty list when the response cannot be read. */
const resultRows = <Row>(payload: unknown): Row[] => {
  if (Array.isArray(payload)) return payload as Row[];
  const rows = (payload as { rows?: unknown } | null | undefined)?.rows;
  return Array.isArray(rows) ? (rows as Row[]) : [];
};

/** The `@forge/sql`-backed executor used in the app. */
export const createForgeSqlExecutor = (client: ForgeSqlClient = sql): SqlExecutor => {
  const run = async (statement: string, params: readonly SqlParameter[]): Promise<unknown> => {
    const prepared = client.prepare(statement).bindParams(...params);
    return prepared.execute();
  };

  return {
    update: async (statement, params = []) => {
      const result = await run(statement, params);
      return affectedRows((result as { rows?: unknown } | null | undefined)?.rows ?? result);
    },
    select: async (statement, params = []) => resultRows(await run(statement, params)),
    raw: async (statement) => {
      await client.executeRaw(statement);
    },
  };
};

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

/** Which store operation failed; carried on the error so a log line can name it. */
export type SqlCounterStoreOperation = 'reserve' | 'reconcile' | 'read';

/**
 * A storage failure, raised after any claim this invocation made has been compensated.
 *
 * The {@link CounterStore} contract defines what each rejection means to the guard: a `reserve`
 * rejection is a denial (the store could not prove there is budget left), a `reconcile` rejection
 * is survivable (the reservation's TTL reclaims what the write would have released), and a `read`
 * rejection shows the admin page an empty ledger rather than failing the page.
 *
 * The message names the operation only. Bucket keys embed installation ids, and parameters are not
 * log-safe material (Req 22.4, 22.5), so neither is interpolated.
 */
export class SqlCounterStoreError extends Error {
  readonly operation: SqlCounterStoreOperation;

  constructor(operation: SqlCounterStoreOperation, cause: unknown) {
    super(`Forge SQL spend counter ${operation} failed`);
    this.name = 'SqlCounterStoreError';
    this.operation = operation;
    this.cause = cause;
  }
}

/* -------------------------------------------------------------------------- */
/* Options                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Whether the critical section is bracketed by transaction keywords.
 *
 * - `'STATEMENT'` (default) — atomicity comes from each conditional statement plus the
 *   compensating release. This is what Forge SQL actually supports today.
 * - `'EXPLICIT'` — additionally issues `START TRANSACTION` / `COMMIT` / `ROLLBACK`. The
 *   compensating release still runs, so behaviour is unchanged whether or not the platform honours
 *   the keywords; a failed `COMMIT` is treated as a failed reservation, never as a granted one.
 */
export type SqlTransactionMode = 'STATEMENT' | 'EXPLICIT';

export interface SqlCounterStoreOptions {
  /** Defaults to {@link createForgeSqlExecutor}. */
  executor?: SqlExecutor;
  /** Defaults to `'STATEMENT'`. */
  transactionMode?: SqlTransactionMode;
}

/* -------------------------------------------------------------------------- */
/* Internals                                                                  */
/* -------------------------------------------------------------------------- */

/** Column width of the key columns; an id that would be truncated is refused instead. */
const KEY_MAX_LENGTH = 191;

/** `YYYY-MM-DD`, validated before it is interpolated into a `LIKE` pattern. */
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Every call bucket, for a `read` that did not name a day. */
const ALL_CALL_BUCKETS = 'calls:%';

const denied = (reason: SpendDenialReason): CounterStoreReserveOutcome => ({
  granted: false,
  reason,
});

const usableKey = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= KEY_MAX_LENGTH;

interface ReservationRow {
  reservation_id?: unknown;
  usd_micros?: unknown;
  taken_at?: unknown;
}

interface SpendRow {
  spent_micros?: unknown;
}

interface CallsRow {
  bucket?: unknown;
  calls?: unknown;
}

/**
 * The instant below which a reservation is stale, or `null` when staleness cannot be established.
 *
 * `null` suppresses expiry entirely rather than guessing a cutoff — the same choice the core's
 * `expireReservations` makes when the request instant or the TTL is unreadable.
 */
const staleBefore = (instant: string, ttlMs: number): number | null => {
  const now = parseInstant(instant);
  const ttl = typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : null;
  return now == null || ttl == null ? null : now.epochMs - ttl;
};

/* -------------------------------------------------------------------------- */
/* The store                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Build the Forge SQL counter store (Req 6.5, 22.3).
 *
 * Behaviourally identical to the core's `createInMemoryCounterStore`, which is the reference model
 * for this adapter: the same command sequence produces the same grants, denials, reasons, and
 * bucket contents. The difference is only that the transition is expressed as conditional SQL, so
 * it holds across concurrent Forge invocations rather than within one event loop.
 */
export const createSqlCounterStore = (options: SqlCounterStoreOptions = {}): CounterStore => {
  const exec = options.executor ?? createForgeSqlExecutor();
  const mode = options.transactionMode ?? 'STATEMENT';

  /** Bracket the critical section, when the mode asks for it. `commit` may throw; `rollback` never does. */
  const openScope = async (): Promise<{ commit: () => Promise<void>; rollback: () => Promise<void> }> => {
    if (mode !== 'EXPLICIT') {
      return { commit: async () => {}, rollback: async () => {} };
    }
    await exec.raw(SPEND_STATEMENTS.startTransaction);
    return {
      commit: () => exec.raw(SPEND_STATEMENTS.commit),
      rollback: async () => {
        try {
          await exec.raw(SPEND_STATEMENTS.rollback);
        } catch {
          // Nothing better to do: the compensating release below is what actually undoes the
          // claim, and it is correct whether or not this keyword reached a live transaction.
        }
      },
    };
  };

  /**
   * Reclaim stale reservations, as a committed statement of its own.
   *
   * Errors are swallowed deliberately. Expiry is housekeeping, not part of the admission decision,
   * and a bucket held closed by stale rows must still get the chance to be reopened by the next
   * reserve — failing the reservation here would be the self-perpetuating exhaustion described in
   * the module note.
   */
  const expire = async (spendBucket: string, cutoffMs: number | null): Promise<void> => {
    if (cutoffMs == null) return;
    try {
      const expired = await exec.update(SPEND_STATEMENTS.expireReservations, [
        spendBucket,
        cutoffMs,
      ]);
      if (expired > 0) await exec.update(SPEND_STATEMENTS.resyncReserved, [spendBucket]);
    } catch {
      // Stale rows keep holding their worst case until the next attempt or the month rolls over:
      // over-restrictive, never over-granting.
    }
  };

  /**
   * Undo a claim this invocation made. Idempotent, and quiet: if it fails, the reservation's TTL
   * reclaims the amount, so there is nothing worth failing the caller over.
   */
  const release = async (spendBucket: string, reservationId: string): Promise<void> => {
    try {
      await exec.update(SPEND_STATEMENTS.releaseReservation, [spendBucket, reservationId]);
      await exec.update(SPEND_STATEMENTS.resyncReserved, [spendBucket]);
    } catch {
      // See above.
    }
  };

  const reserve = async (
    request: CounterStoreReserveRequest,
  ): Promise<CounterStoreReserveOutcome> => {
    const { spendBucket, callsBucket, reservationId } = request;
    let claimed = false;

    try {
      // Lazy creation first, so both conditional updates below have a row to match.
      await exec.update(SPEND_STATEMENTS.ensureSpendBucket, [spendBucket]);
      await exec.update(SPEND_STATEMENTS.ensureCallsBucket, [callsBucket]);

      // Outside the critical section, and never unwound by the denial it may cause.
      await expire(spendBucket, staleBefore(request.instant, request.reservationTtlMs));

      // Accounting that cannot be trusted must not authorize spend. An over-long id or bucket key
      // would be truncated by the key columns, which could make two distinct reservations collide
      // and let reconciliation release the wrong amount.
      if (!usableKey(reservationId) || !usableKey(spendBucket) || !usableKey(callsBucket)) {
        return denied('LLM_BUDGET_EXHAUSTED');
      }
      if (!Number.isFinite(request.worstCaseUsd) || request.worstCaseUsd < 0) {
        return denied('LLM_BUDGET_EXHAUSTED');
      }

      const worstCaseMicros = toMicros(request.worstCaseUsd);
      const budgetMicros = toMicros(request.budgetUsd);
      const takenAtMs = parseInstant(request.instant)?.epochMs ?? null;
      const scope = await openScope();

      try {
        // 1. The claim. Zero rows means the id is already outstanding — and the row is then not
        //    ours, so it must not be released.
        const claim = await exec.update(SPEND_STATEMENTS.claimReservation, [
          spendBucket,
          reservationId,
          worstCaseMicros,
          request.instant,
          takenAtMs,
        ]);
        if (claim === 0) {
          await scope.rollback();
          return denied('LLM_BUDGET_EXHAUSTED');
        }
        claimed = true;

        // 2. The admission. Zero rows is the denial: the claim just made does not fit under the
        //    budget, so it is released rather than left holding headroom.
        const admitted = await exec.update(SPEND_STATEMENTS.admitReservation, [
          spendBucket,
          budgetMicros,
        ]);
        if (admitted === 0) {
          await scope.rollback();
          await release(spendBucket, reservationId);
          return denied('LLM_BUDGET_EXHAUSTED');
        }

        // 3. The daily cap. The money reservation is already granted at this point, so a refusal
        //    here is the two-phase release the design's transaction exists for.
        const counted = await exec.update(SPEND_STATEMENTS.countCall, [
          callsBucket,
          cap(request.dailyCallCap),
        ]);
        if (counted === 0) {
          await scope.rollback();
          await release(spendBucket, reservationId);
          return denied('LLM_DAILY_CAP');
        }

        await scope.commit();
        return { granted: true, reservedUsd: fromMicros(worstCaseMicros) };
      } catch (error) {
        await scope.rollback();
        throw error;
      }
    } catch (error) {
      // A claim that may have landed is released before the rejection surfaces, so a failed
      // reserve never leaves budget held by a call that was never made.
      if (claimed && usableKey(spendBucket) && usableKey(reservationId)) {
        await release(spendBucket, reservationId);
      }
      throw new SqlCounterStoreError('reserve', error);
    }
  };

  /**
   * Replace an outstanding reservation with what the call actually cost.
   *
   * An unknown id is a no-op, which is what makes this idempotent: reconciling twice, or
   * reconciling a reservation the TTL already reclaimed, cannot double-release budget.
   *
   * The charge commits *before* the claim row is deleted. The other order would, if the second
   * statement failed, release a reservation that was never billed — real spend with nothing
   * recording it. This order's failure mode instead counts the amount twice for as long as the
   * stale claim survives, which closes the budget rather than opening it.
   */
  const reconcile = async (request: CounterStoreReconcileRequest): Promise<void> => {
    const { spendBucket, reservationId } = request;
    if (!usableKey(spendBucket) || !usableKey(reservationId)) return;

    try {
      await exec.update(SPEND_STATEMENTS.ensureSpendBucket, [spendBucket]);
      const rows = await exec.select<ReservationRow>(SPEND_STATEMENTS.selectReservation, [
        spendBucket,
        reservationId,
      ]);
      const row = rows[0];
      if (row == null) return;

      const reservedMicros = Math.max(0, asInteger(row.usd_micros));
      const requestedMicros =
        request.charge === WORST_CASE
          ? reservedMicros
          : request.charge == null
            ? 0
            : toMicros(request.charge);
      // The reservation is the only amount admission ever tested against the budget, so the actual
      // cost is capped at it; an LLM that reports more tokens than its caps allow cannot push
      // committed spend past the budget after the fact.
      const chargeMicros = Math.min(requestedMicros, reservedMicros);

      const scope = await openScope();
      try {
        if (chargeMicros > 0) {
          await exec.update(SPEND_STATEMENTS.chargeSpend, [chargeMicros, spendBucket]);
        }
        await exec.update(SPEND_STATEMENTS.releaseReservation, [spendBucket, reservationId]);
        await exec.update(SPEND_STATEMENTS.resyncReserved, [spendBucket]);
        await scope.commit();
      } catch (error) {
        await scope.rollback();
        throw error;
      }
    } catch (error) {
      throw new SqlCounterStoreError('reconcile', error);
    }
  };

  const read = async (request: CounterStoreReadRequest): Promise<CounterStoreReadResult> => {
    const { spendBucket } = request;
    if (!usableKey(spendBucket)) {
      return { spend: emptyBucket(String(spendBucket)), calls: [] };
    }

    try {
      const [spendRows, reservationRows] = await Promise.all([
        exec.select<SpendRow>(SPEND_STATEMENTS.selectSpend, [spendBucket]),
        exec.select<ReservationRow>(SPEND_STATEMENTS.selectReservations, [spendBucket]),
      ]);

      // A day is validated before it reaches the pattern: `LIKE` metacharacters belong to the
      // pattern, never to caller-supplied text. An unreadable day matches nothing, which is what
      // the in-memory model does with a day that matches no bucket.
      const dayFilter =
        request.day == null
          ? ALL_CALL_BUCKETS
          : DAY_PATTERN.test(request.day)
            ? `calls:%:${request.day}`
            : null;
      const callRows =
        dayFilter == null
          ? []
          : await exec.select<CallsRow>(SPEND_STATEMENTS.selectCalls, [dayFilter]);

      const reservations: SpendReservation[] = reservationRows.flatMap((row) => {
        const id = typeof row.reservation_id === 'string' ? row.reservation_id : '';
        if (id === '') return [];
        return [
          {
            id,
            usd: fromMicros(Math.max(0, asInteger(row.usd_micros))),
            at: typeof row.taken_at === 'string' ? row.taken_at : '',
          },
        ];
      });

      // Outstanding spend is summed from the reservations rather than read from the mirrored
      // column, so a drifted mirror can never under-report what is in flight.
      const reservedMicros = reservations.reduce(
        (total, reservation) => total + toMicros(reservation.usd),
        0,
      );

      const spend: SpendBucket = {
        bucket: spendBucket,
        spentUsd: fromMicros(Math.max(0, asInteger(spendRows[0]?.spent_micros))),
        reservedUsd: fromMicros(reservedMicros),
        calls: 0,
        reservations,
      };

      const calls: SpendBucket[] = callRows
        .flatMap((row) => {
          const bucket = typeof row.bucket === 'string' ? row.bucket : '';
          if (bucket === '') return [];
          return [{ ...emptyBucket(bucket), calls: Math.max(0, asInteger(row.calls)) }];
        })
        .sort((left, right) => left.bucket.localeCompare(right.bucket));

      return { spend, calls };
    } catch (error) {
      throw new SqlCounterStoreError('read', error);
    }
  };

  return { reserve, reconcile, read };
};
