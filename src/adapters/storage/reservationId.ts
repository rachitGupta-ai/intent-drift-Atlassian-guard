/**
 * The reservation id source: the random segment `LlmSpendGuard` cannot generate for itself
 * (Req 6.5, 8.5, 8.7).
 *
 * `SpendGuardDeps.newReservationId` is required and has no default, for the same reason
 * `VerdictServiceDeps.newVerdictId` is injected with `systemVerdictId` standing behind it: the
 * core is deterministic by construction and holds no random source, so the one place a random id
 * can be minted is an adapter. This module is the spend ledger's half of that pair.
 *
 * ## It is a storage key, not just an id
 *
 * The id is written into both ledgers as a key: a `(bucket, reservation_id)` primary key in the
 * SQL store, and the input to the shard selector plus a shard record field in the KVS store. So
 * it has to satisfy Forge's key format — {@link KVS_KEY_PATTERN}, `/^(?!\s+$)[a-zA-Z0-9:._\s#-]+$/`
 * — and stay inside the SQL column width. A UUID satisfies both (hex digits and hyphens), which
 * is why it is the primary shape; the check is still applied rather than assumed, because an id
 * that failed it would not be rejected loudly — it would be rejected by `usableKey` inside the
 * store, which denies the reservation and silently degrades coverage to DETERMINISTIC.
 *
 * ## Uniqueness, and the fallback that does not pretend to be random
 *
 * `globalThis.crypto.randomUUID()` is present in every runtime this app targets (Node 24, and the
 * Forge sandbox). The fallback exists for the case where it is not, and it is deliberately
 * *honest* about what it is: a cold-start marker, the wall clock, and a per-process sequence. That
 * is unique within a process and across processes started at different milliseconds, and it is
 * not unguessable. Nothing about the reservation needs to be — it is a bookkeeping handle, never
 * an authorization — but a collision would let two concurrent reservations share one row, so the
 * sequence is what keeps two ids minted in the same millisecond apart.
 */

import { KVS_KEY_PATTERN } from './kvsRepository';

/** A fresh reservation id per `reserve`. */
export type ReservationIdSource = () => string;

/**
 * Longest id this module emits.
 *
 * The SQL ledger's `reservation_id` column is `VARCHAR(191)` and refuses anything longer, so the
 * cap is a property of the id rather than a hope about the generator.
 */
export const MAX_RESERVATION_ID_CHARS = 191;

/** Whether `value` can be written into both ledgers as a key segment. */
export const isReservationIdUsable = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_RESERVATION_ID_CHARS &&
  KVS_KEY_PATTERN.test(value);

/** Marks an id minted by the fallback, so one can be told from a UUID in a ledger row. */
export const FALLBACK_RESERVATION_ID_PREFIX = 'res.';

/** Per-process counter; see the module header on why the fallback needs one. */
let sequence = 0;

/** `crypto.randomUUID()`, or null in a runtime that has none. */
const randomUuid = (): string | null => {
  const source = globalThis.crypto;

  if (typeof source?.randomUUID !== 'function') {
    return null;
  }

  try {
    return source.randomUUID();
  } catch {
    return null;
  }
};

/**
 * A base-36 instant and sequence. Letters, digits, and dots only, so it is a legal key segment by
 * construction rather than by check.
 */
const fallbackReservationId = (): string => {
  sequence = (sequence + 1) % 1_000_000;

  return `${FALLBACK_RESERVATION_ID_PREFIX}${Date.now().toString(36)}.${sequence.toString(36)}`;
};

/**
 * The production {@link ReservationIdSource}: a UUID, checked to be a usable key segment.
 *
 * A UUID that somehow failed the check falls through to {@link fallbackReservationId} rather than
 * being handed to the store, because an unusable id costs a denied reservation and a degraded
 * Criteria_Coverage score — a failure that is invisible at the point it is caused.
 */
export const systemReservationId: ReservationIdSource = (): string => {
  const uuid = randomUuid();

  return isReservationIdUsable(uuid) ? uuid : fallbackReservationId();
};
