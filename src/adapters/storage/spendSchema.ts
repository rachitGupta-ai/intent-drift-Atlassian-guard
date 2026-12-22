/**
 * The Forge SQL schema behind the LLM spend counters (Req 6.5, 22.3).
 *
 * Three tables, one purpose: let {@link ../../core/spend/spendGuard.CounterStore} be implemented
 * with single conditional statements rather than read-then-write logic, so that no interleaving of
 * concurrent Forge invocations can over-grant the budget.
 *
 * ## The tables
 *
 * - `llm_spend` — one row per `spend:{env}:{YYYY-MM}` bucket: dollars committed, dollars
 *   outstanding, and a revision counter.
 * - `llm_calls` — one row per `calls:{installationId}:{YYYY-MM-DD}` bucket: the authorized call
 *   count the daily cap bounds.
 * - `llm_spend_reservation` — one row per outstanding worst-case reservation, keyed
 *   `(bucket, reservation_id)`.
 *
 * ## Why reservations get their own table
 *
 * The design sketches `llm_spend` alone, with `reserved_usd` accumulated by
 * `SET reserved_usd = reserved_usd + ?`. Reservations are split out into rows because the guard
 * needs three things an accumulator cannot give atomically:
 *
 * 1. **TTL expiry.** A reservation abandoned between `reserve` and `reconcile` has to be
 *    reclaimable by age, which needs its timestamp (`taken_at_ms`) stored per reservation.
 * 2. **Reconcile by id, idempotently.** `reconcile` has to find *this* reservation's amount and
 *    then remove it exactly once. `DELETE ... WHERE reservation_id = ?` is an exclusive claim:
 *    whichever invocation gets the row back gets to charge, and a second attempt is a no-op.
 * 3. **Derived rather than accumulated outstanding spend.** The guard's second safety invariant
 *    is that `reservedUsd` is recomputed from the outstanding reservations on every transition, so
 *    a lost or half-applied update cannot leave a counter that under-reports what is in flight.
 *    With rows, `COALESCE(SUM(usd_micros), 0)` *is* that recomputation, and it runs inside the
 *    same conditional statement that admits the call.
 *
 * `llm_spend.reserved_micros` is still maintained, rewritten from that sum by every statement that
 * touches the bucket, so a row reads as a complete picture for an operator or the admin page. It
 * is a mirror, not a source of truth: nothing in the admission test or in
 * {@link ./sqlCounterStore.createSqlCounterStore}'s `read` trusts it.
 *
 * ## Why micro-dollars
 *
 * Money is stored as `BIGINT` micro-dollars, not as the design's `_usd` decimals, because the
 * guard's fourth safety invariant requires admission to compare **integers**. A float column would
 * make `spent + reserved + worst <= budget` true only up to representation error, and would let
 * repeated reserve/reconcile cycles drift a bucket upward an epsilon at a time. The column names
 * say `_micros` so the unit is impossible to misread at a call site.
 *
 * ## Forge SQL constraints this schema respects
 *
 * Foreign keys are unsupported, so `llm_spend_reservation` carries no FK to `llm_spend` and
 * nothing cascades — the store deletes reservation rows explicitly. Each statement may contain
 * only one query, which is why every statement in the store is standalone. `VARCHAR(191)` keeps
 * the keys inside the index-length limit under a 4-byte charset.
 */

import { migrationRunner } from '@forge/sql';

/** The committed/outstanding dollar counters, one row per monthly spend bucket. */
export const LLM_SPEND_TABLE = 'llm_spend';

/** The authorized call counts, one row per installation-day bucket. */
export const LLM_CALLS_TABLE = 'llm_calls';

/** The outstanding worst-case reservations, one row each. */
export const LLM_SPEND_RESERVATION_TABLE = 'llm_spend_reservation';

/**
 * `rev` exists so that "zero affected rows" means "the condition was false" and nothing else.
 *
 * MySQL reports `affectedRows = 0` for an `UPDATE` that matched a row but wrote values identical
 * to the ones already there. The admission statement would then be indistinguishable from a
 * denial whenever the recomputed `reserved_micros` happened to equal the stored one. Bumping `rev`
 * in the same `SET` guarantees the row changes whenever the `WHERE` clause matched, which is what
 * makes the conditional-update-returns-zero-rows pattern sound.
 */
export const REVISION_COLUMN = 'rev';

/**
 * A named DDL migration. Forge's `migrationRunner` records applied names in `__migrations`, so
 * each statement runs once per installation however often {@link runSpendMigrations} is called.
 */
export interface SpendMigration {
  name: string;
  statement: string;
}

/**
 * The spend schema, in application order.
 *
 * Names are versioned and must never be reused or re-ordered: the runner skips a name it has
 * already applied, so editing a statement in place would leave existing installations on the old
 * shape. Schema changes get a new numbered entry.
 */
export const SPEND_MIGRATIONS: readonly SpendMigration[] = [
  {
    name: '001-create-llm-spend',
    statement: `CREATE TABLE IF NOT EXISTS ${LLM_SPEND_TABLE} (
  bucket          VARCHAR(191) NOT NULL,
  spent_micros    BIGINT       NOT NULL DEFAULT 0,
  reserved_micros BIGINT       NOT NULL DEFAULT 0,
  ${REVISION_COLUMN}             BIGINT       NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket)
)`,
  },
  {
    name: '002-create-llm-calls',
    statement: `CREATE TABLE IF NOT EXISTS ${LLM_CALLS_TABLE} (
  bucket VARCHAR(191) NOT NULL,
  calls  BIGINT       NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket)
)`,
  },
  {
    name: '003-create-llm-spend-reservation',
    statement: `CREATE TABLE IF NOT EXISTS ${LLM_SPEND_RESERVATION_TABLE} (
  bucket         VARCHAR(191) NOT NULL,
  reservation_id VARCHAR(191) NOT NULL,
  usd_micros     BIGINT       NOT NULL DEFAULT 0,
  taken_at       VARCHAR(64)  NOT NULL,
  taken_at_ms    BIGINT       NULL,
  PRIMARY KEY (bucket, reservation_id),
  KEY idx_llm_spend_reservation_age (bucket, taken_at_ms)
)`,
  },
] as const;

/**
 * Apply the spend schema, returning the names of the migrations this call actually ran.
 *
 * `taken_at_ms` is nullable on purpose: a reservation stamped with an instant the guard cannot
 * parse stores `NULL` and is therefore never selected by the age predicate. Releasing a
 * reservation whose age is unknown could release a live one and over-grant against it, so the
 * store keeps it and lets the month-keyed bucket roll over instead — the same choice
 * `expireReservations` makes in the core.
 */
export const runSpendMigrations = async (): Promise<string[]> => {
  for (const migration of SPEND_MIGRATIONS) {
    migrationRunner.enqueue(migration.name, migration.statement);
  }
  return migrationRunner.run();
};
