/**
 * Shared KVS persistence machinery for the app's repositories (Req 22.3).
 *
 * The five repositories in this directory — contracts, Decision_Records, configuration,
 * approvals, and the coverage dedup cache — all want the same four things from Forge KVS, and
 * none of them is interesting enough to be written five times:
 *
 * 1. **Keys that the platform will accept.** KVS keys are constrained to
 *    `/^(?!\s+$)[a-zA-Z0-9:._\s#-]+$/` (the constraint `./kvsShardedCounterStore` documents) with
 *    a length ceiling. `/` is *not* in that set, which is why no key here ever carries a file path
 *    or a glob — those are values. {@link kvsKey} refuses a key it cannot prove is acceptable
 *    rather than letting the platform reject it at write time, and refuses a segment containing
 *    the `:` separator, so a crafted work item key or record id cannot forge a key in someone
 *    else's namespace.
 * 2. **An envelope with an expiry.** KVS does support a native TTL, but only to second
 *    granularity and with eventual eviction, so "the platform will delete it eventually" is not
 *    the same statement as "a reader must not use it". Every document therefore carries
 *    {@link StoredDocument.expiresAtMs}, which {@link readDocument} treats as authoritative: an
 *    entry past its expiry reads as absent even while the key still exists. The native TTL is set
 *    as well, so storage is reclaimed rather than accumulating forever.
 * 3. **An append-only write.** {@link writeDocument} with `failIfExists` uses the SDK's
 *    `FAIL_IF_EXISTS` key policy, which is a real conditional write rather than a read-then-write.
 *    It reports {@link KvsPutOutcome} `'EXISTS'` instead of throwing, because for the immutable
 *    stores "it is already there" is a normal answer that the caller compares content against —
 *    an identical re-append is idempotent, a divergent one is a conflict (Req 2.2, 18.3).
 * 4. **Index keys instead of index lists.** An index held as a list in one value grows without
 *    bound and has to be read-modify-written under contention. Instead, each index entry is its
 *    own tiny key, `<index>:<scope>:<paddedEpochMs>:<id>`, and a query is a prefix scan. The
 *    instant is zero-padded epoch milliseconds precisely so that lexicographic key order *is*
 *    chronological order, and so a window filter can be applied to the key itself before anything
 *    is fetched. ISO instants would have been readable but they contain `:`, which is the key
 *    separator.
 *
 * ## The port
 *
 * {@link RepositoryKvsClient} extends the `KvsClient` port that `./kvsShardedCounterStore`
 * already defines — same `get` / `set` / prefix `scan`, and the same `createForgeKvsClient`
 * adapter underneath — and adds only the two operations the counter store had no use for: a
 * conditional/TTL `put`, and `delete`. Extending rather than redeclaring keeps one description of
 * KVS in the codebase, and keeps the SDK's shape adapted in one place.
 *
 * `delete` exists because not everything here is append-only. Contract versions, Decision_Records,
 * and configuration versions are immutable; Policy_Rules, Protected_Areas, approvals, and index
 * entries are working state that an admin edits and the app maintains.
 *
 * ## Failure direction
 *
 * A storage failure surfaces as {@link KvsRepositoryError}, naming the entity and the operation
 * and nothing else: keys embed work item keys and record ids, and keys are not log-safe material
 * (Req 22.4, 22.5), so no key or value is interpolated into a message. Diagnostic detail goes
 * through `sanitizeForLog` first.
 *
 * A malformed stored document is reported, never guessed at. Every repository here parses storage
 * as untrusted input and rejects a shape it cannot read, because the alternative — a half-read
 * contract scoring a change, or a half-read configuration deciding one — is worse than an error.
 */

import {
  createForgeKvsClient,
  type ForgeKvsApi,
  type KvsClient,
  type KvsPage,
} from './kvsShardedCounterStore';

import { parseInstant } from '../../core/approvalRules';
import { sanitizeForLog } from '../../core/redact';

export type { KvsClient, KvsPage };

/* -------------------------------------------------------------------------- */
/* Keys                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The character set a Forge KVS key may use. Note the absence of `/`: no file path, glob, or URL
 * is ever a key segment here.
 *
 * This is the same set `./kvsShardedCounterStore` documents, written with the `-` last so the
 * class cannot be misread as containing a range.
 */
export const KVS_KEY_PATTERN = /^(?!\s+$)[a-zA-Z0-9:._\s#-]+$/;

/** Conservative key length ceiling; a longer key is refused rather than silently truncated. */
export const KVS_KEY_MAX_LENGTH = 500;

/** What separates the parts of a key. Deliberately excluded from {@link SEGMENT_PATTERN}. */
export const KEY_SEPARATOR = ':';

/**
 * What one key segment may contain: alphanumerics, `.`, `_`, and `-`.
 *
 * Stricter than the KVS charset by design. A segment carrying `:` could splice itself into the
 * next position of the key and address a document the caller was not entitled to name — a work
 * item key of `A:latest` would otherwise collide with a latest-version pointer. Whitespace and
 * `#` are excluded for the same reason (`#` is the counter store's shard separator).
 */
export const SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

/** Longest accepted segment. Long enough for a sha256 digest (64) with room to spare. */
export const SEGMENT_MAX_LENGTH = 128;

/** True when `value` is usable as one key segment. */
export const isKeySegment = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= SEGMENT_MAX_LENGTH &&
  SEGMENT_PATTERN.test(value);

/** True when `value` is a key the platform will accept. */
export const isKvsKey = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= KVS_KEY_MAX_LENGTH &&
  KVS_KEY_PATTERN.test(value);

/** Digits in a padded epoch-millisecond segment: enough for any instant through year 33658. */
export const EPOCH_SEGMENT_DIGITS = 15;

/**
 * An epoch-millisecond instant as a fixed-width, zero-padded segment, so that lexicographic
 * ordering of keys matches chronological ordering of the documents behind them.
 *
 * A negative or unusable instant becomes all zeroes, which sorts first: a record whose timestamp
 * could not be read is still indexed and still queryable, rather than being dropped from the
 * audit trail because its clock was wrong.
 */
export const epochSegment = (epochMs: number): string => {
  const safe =
    typeof epochMs === 'number' && Number.isFinite(epochMs) && epochMs > 0
      ? Math.min(Math.trunc(epochMs), 10 ** EPOCH_SEGMENT_DIGITS - 1)
      : 0;
  return String(safe).padStart(EPOCH_SEGMENT_DIGITS, '0');
};

/** An ISO instant as a padded epoch segment; an unreadable instant sorts first (see above). */
export const instantSegment = (instant: unknown): string =>
  epochSegment(parseInstant(instant) ?? 0);

/**
 * Builds a key from a namespace and segments, or throws {@link KvsRepositoryError} when any
 * segment is unusable.
 *
 * Throwing is the point. A repository that quietly sanitized a bad segment would map two distinct
 * work items onto one key; one that passed it through would have the platform reject the write
 * with a message that names neither the entity nor the field at fault.
 */
export const kvsKey = (namespace: string, segments: readonly string[] = []): string => {
  const parts = [namespace, ...segments];
  const offending = parts.findIndex((part) => !isKeySegment(part));
  if (offending >= 0) {
    throw new KvsRepositoryError(namespace, 'write', 'INVALID_KEY', 'unusable key segment', {
      position: offending,
    });
  }

  const key = parts.join(KEY_SEPARATOR);
  // The length is read before the guard narrows `key`: on the failing branch `isKvsKey`'s type
  // predicate leaves nothing to read it from.
  const length = key.length;
  if (!isKvsKey(key)) {
    throw new KvsRepositoryError(namespace, 'write', 'INVALID_KEY', 'unusable key', { length });
  }
  return key;
};

/** The prefix a scan uses for one index scope, including the trailing separator. */
export const kvsPrefix = (namespace: string, segments: readonly string[] = []): string =>
  `${kvsKey(namespace, segments)}${KEY_SEPARATOR}`;

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

/** Which store operation failed. */
export type KvsRepositoryOperation = 'read' | 'write' | 'delete' | 'scan';

/**
 * Why a repository operation failed, as a code a caller can branch on:
 *
 * - `STORAGE` — KVS itself rejected or was unreachable.
 * - `INVALID_KEY` — the caller's identifiers cannot form a key (see {@link kvsKey}).
 * - `MALFORMED` — what was stored could not be read back as the declared shape.
 * - `CONFLICT` — an immutable document already exists with different content (Req 2.2, 18.3).
 * - `INTEGRITY` — a document contradicts its own hash or its pointer (Req 2.1).
 */
export const KVS_REPOSITORY_FAULTS = [
  'STORAGE',
  'INVALID_KEY',
  'MALFORMED',
  'CONFLICT',
  'INTEGRITY',
] as const;
export type KvsRepositoryFault = (typeof KVS_REPOSITORY_FAULTS)[number];

/**
 * A repository failure.
 *
 * The message names the entity, the operation, and the fault — never a key, a value, or a
 * parameter, because keys embed identifiers and values may embed anything (Req 22.4, 22.5).
 * {@link KvsRepositoryError.detail} is passed through `sanitizeForLog` so that even a caller that
 * logs the whole error cannot leak a secret, a diff, or an email address through it.
 */
export class KvsRepositoryError extends Error {
  readonly entity: string;
  readonly operation: KvsRepositoryOperation;
  readonly fault: KvsRepositoryFault;
  readonly detail: unknown;

  constructor(
    entity: string,
    operation: KvsRepositoryOperation,
    fault: KvsRepositoryFault,
    reason: string,
    detail?: unknown,
    cause?: unknown,
  ) {
    super(`${entity} ${operation} failed (${fault}): ${reason}`);
    this.name = 'KvsRepositoryError';
    this.entity = entity;
    this.operation = operation;
    this.fault = fault;
    this.detail = detail === undefined ? undefined : sanitizeForLog(detail);
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

/** Wraps an arbitrary thrown value as a `STORAGE` fault, preserving an existing repository error. */
const asStorageError = (
  entity: string,
  operation: KvsRepositoryOperation,
  cause: unknown,
): KvsRepositoryError =>
  cause instanceof KvsRepositoryError
    ? cause
    : new KvsRepositoryError(entity, operation, 'STORAGE', 'KVS rejected the operation', undefined, cause);

/* -------------------------------------------------------------------------- */
/* The port                                                                   */
/* -------------------------------------------------------------------------- */

/** What a conditional / expiring write asks for. */
export interface KvsPutOptions {
  /** Native KVS expiry. Rounded up to whole seconds, the platform's granularity. */
  readonly ttlMs?: number;
  /** Refuse the write when the key already holds a value (the append-only stores). */
  readonly failIfExists?: boolean;
}

/** `'EXISTS'` only ever comes back from a `failIfExists` write. */
export type KvsPutOutcome = 'WRITTEN' | 'EXISTS';

/**
 * KVS as the repositories need it: the `KvsClient` port from `./kvsShardedCounterStore`, plus a
 * conditional/expiring {@link RepositoryKvsClient.put} and {@link RepositoryKvsClient.delete}.
 */
export interface RepositoryKvsClient extends KvsClient {
  put<T>(key: string, value: T, options?: KvsPutOptions): Promise<KvsPutOutcome>;
  delete(key: string): Promise<void>;
}

/** Native KVS TTL units; seconds is the finest the platform offers. */
interface ForgeTtl {
  value: number;
  unit: 'SECONDS' | 'MINUTES' | 'HOURS' | 'DAYS';
}

/** The slice of the `@forge/kvs` client these repositories use, beyond {@link ForgeKvsApi}. */
export interface ForgeKvsRepositoryApi extends ForgeKvsApi {
  set<T>(
    key: string,
    value: T,
    options?: { ttl?: ForgeTtl; keyPolicy?: 'OVERRIDE' | 'FAIL_IF_EXISTS' },
  ): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Milliseconds as a whole-second TTL; anything under a second still gets one second. */
const asTtl = (ttlMs: number | undefined): ForgeTtl | undefined =>
  typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0
    ? { value: Math.max(1, Math.ceil(ttlMs / 1000)), unit: 'SECONDS' }
    : undefined;

/**
 * True when a thrown SDK error means "the key already held a value" rather than a real failure.
 *
 * The SDK surfaces a `FAIL_IF_EXISTS` refusal as a `ForgeKvsAPIError` carrying an HTTP status and
 * a code, and the exact code string is not part of its published type. So the classification is
 * deliberately broad on the *conflict* side and the repositories do not rely on it alone: an
 * immutable store that gets `'EXISTS'` goes on to read the stored document and compare content, so
 * a misclassified genuine failure becomes a read error rather than a silent no-op.
 *
 * `NOT_EXISTS` is explicitly not a conflict; it is the condition's opposite.
 */
const isAlreadyExists = (error: unknown): boolean => {
  const record = error as
    | { code?: unknown; message?: unknown; responseDetails?: { status?: unknown } }
    | null
    | undefined;
  if (record?.responseDetails?.status === 409) return true;

  const text = `${typeof record?.code === 'string' ? record.code : ''} ${
    typeof record?.message === 'string' ? record.message : ''
  }`.toUpperCase();
  if (text.includes('NOT_EXIST')) return false;
  return /ALREADY_EXIST|CONDITION|PRECONDITION|KEY_POLICY/.test(text);
};

/**
 * The `@forge/kvs`-backed {@link RepositoryKvsClient}.
 *
 * `get` and `scan` are delegated to `createForgeKvsClient`, the adapter the spend counter store
 * already uses, so there is exactly one place where the SDK's query builder is translated.
 */
export const createForgeRepositoryKvsClient = (
  client: ForgeKvsRepositoryApi,
): RepositoryKvsClient => {
  const base = createForgeKvsClient(client);

  return {
    get: base.get,
    set: base.set,
    scan: base.scan,
    put: async (key, value, options = {}) => {
      const ttl = asTtl(options.ttlMs);
      const setOptions = {
        ...(ttl === undefined ? {} : { ttl }),
        ...(options.failIfExists === true ? ({ keyPolicy: 'FAIL_IF_EXISTS' } as const) : {}),
      };

      try {
        await client.set(key, value, setOptions);
        return 'WRITTEN';
      } catch (error) {
        if (options.failIfExists === true && isAlreadyExists(error)) {
          return 'EXISTS';
        }
        throw error;
      }
    },
    delete: (key) => client.delete(key),
  };
};

/* -------------------------------------------------------------------------- */
/* The envelope                                                               */
/* -------------------------------------------------------------------------- */

/** Envelope version, so a later shape change can be told apart from this one. */
export const DOCUMENT_SCHEMA = 1;

/**
 * What is actually written under a key: the payload, when it was written, and when it stops being
 * readable.
 *
 * `expiresAtMs` is the authoritative expiry. The native KVS TTL set alongside it reclaims the key
 * eventually, but eviction is not instantaneous and its granularity is one second, so a reader
 * that trusted key presence alone could serve an entry the configured TTL says is gone.
 */
export interface StoredDocument<T> {
  readonly schema: number;
  readonly storedAt: string;
  readonly expiresAtMs: number | null;
  readonly payload: T;
}

/** The outcome of a {@link readDocument}: a live payload, an expired entry, or nothing at all. */
export interface DocumentRead<T> {
  readonly found: boolean;
  readonly expired: boolean;
  readonly payload: T | null;
  readonly storedAt: string | null;
}

const MISSING: DocumentRead<never> = Object.freeze({
  found: false,
  expired: false,
  payload: null,
  storedAt: null,
});

/** Narrows an unknown stored value to the envelope, or null when it is not one. */
const asEnvelope = <T>(value: unknown): StoredDocument<T> | null => {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!('payload' in record)) return null;

  const expiresAtMs = record.expiresAtMs;
  return {
    schema: typeof record.schema === 'number' ? record.schema : 0,
    storedAt: typeof record.storedAt === 'string' ? record.storedAt : '',
    expiresAtMs:
      typeof expiresAtMs === 'number' && Number.isFinite(expiresAtMs) ? expiresAtMs : null,
    payload: record.payload as T,
  };
};

/**
 * Reads one document, applying the envelope's expiry.
 *
 * An expired entry is reported as `{ found: true, expired: true, payload: null }` rather than as
 * absent, so a caller that wants to distinguish "never written" from "written and timed out" can,
 * while a caller that only checks `payload` treats both as a miss.
 *
 * A stored value that is not an envelope is a `MALFORMED` fault, not an empty read: storage that
 * cannot be parsed is a problem to report, and reporting it as "nothing here" is how a repository
 * quietly loses an audit trail.
 */
export const readDocument = async <T>(
  client: KvsClient,
  entity: string,
  key: string,
  nowMs: number | null = null,
): Promise<DocumentRead<T>> => {
  let raw: unknown;
  try {
    raw = await client.get<unknown>(key);
  } catch (error) {
    throw asStorageError(entity, 'read', error);
  }

  if (raw === undefined || raw === null) return MISSING;

  const envelope = asEnvelope<T>(raw);
  if (envelope === null) {
    throw new KvsRepositoryError(entity, 'read', 'MALFORMED', 'stored value is not a document');
  }

  const expired =
    envelope.expiresAtMs !== null && nowMs !== null && nowMs >= envelope.expiresAtMs;

  return {
    found: true,
    expired,
    payload: expired ? null : envelope.payload,
    storedAt: envelope.storedAt,
  };
};

/** What a {@link writeDocument} needs to know beyond the payload. */
export interface WriteDocumentOptions {
  /** The instant the caller is writing at; recorded, and the base for `ttlMs`. */
  readonly storedAt: string;
  /** Lifetime from `storedAt`; omitted means the document never expires. */
  readonly ttlMs?: number;
  /** Refuse to overwrite (the append-only stores). */
  readonly failIfExists?: boolean;
}

/** Writes one document in its envelope, with the native TTL mirrored from `ttlMs`. */
export const writeDocument = async <T>(
  client: RepositoryKvsClient,
  entity: string,
  key: string,
  payload: T,
  options: WriteDocumentOptions,
): Promise<KvsPutOutcome> => {
  const startedMs = parseInstant(options.storedAt);
  const ttlMs =
    typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : undefined;

  const document: StoredDocument<T> = {
    schema: DOCUMENT_SCHEMA,
    storedAt: typeof options.storedAt === 'string' ? options.storedAt : '',
    // An unreadable `storedAt` yields no expiry rather than an expiry in 1970: a document that
    // read as already expired would be unreachable the moment it was written.
    expiresAtMs: startedMs !== null && ttlMs !== undefined ? startedMs + ttlMs : null,
    payload,
  };

  try {
    return await client.put(key, document, {
      ...(ttlMs === undefined ? {} : { ttlMs }),
      ...(options.failIfExists === true ? { failIfExists: true } : {}),
    });
  } catch (error) {
    throw asStorageError(entity, 'write', error);
  }
};

/** Deletes a key, reporting a storage failure as a `delete` fault. */
export const deleteDocument = async (
  client: RepositoryKvsClient,
  entity: string,
  key: string,
): Promise<void> => {
  try {
    await client.delete(key);
  } catch (error) {
    throw asStorageError(entity, 'delete', error);
  }
};

/* -------------------------------------------------------------------------- */
/* Scanning                                                                   */
/* -------------------------------------------------------------------------- */

/** How many pages a prefix scan will walk before it stops. */
export const DEFAULT_MAX_SCAN_PAGES = 50;

/** One scanned entry: its key, and its payload when the envelope was readable and live. */
export interface ScannedDocument<T> {
  readonly key: string;
  readonly payload: T | null;
  readonly expired: boolean;
}

/** What a scan may be narrowed by, beyond the prefix. */
export interface ScanOptions {
  /** Keys strictly below this are skipped; compared against the whole key. */
  readonly fromKey?: string;
  /** Keys at or above this are skipped. */
  readonly toKey?: string;
  /** Stop after this many entries. */
  readonly limit?: number;
  /** Defaults to {@link DEFAULT_MAX_SCAN_PAGES}. */
  readonly maxPages?: number;
  /** The instant the scan reads at, for the envelope's expiry; null disables logical expiry. */
  readonly nowMs?: number | null;
}

/**
 * Every live document under `prefix`, in ascending key order.
 *
 * The window is applied to the *key*, which is what the padded-epoch index segment is for: a time
 * range becomes a key range, so a bounded scan can answer a windowed query. Results are sorted
 * here rather than trusted from the platform, because the scan order of a paginated query is not
 * part of its contract and the dashboard wants a stable order (Req 19.1).
 *
 * A malformed entry is skipped rather than fatal: an index scan that threw on one damaged pointer
 * would make every record in the project unreadable. Expired entries are reported with
 * `payload: null` so an index sweep can clean them up.
 */
export const scanDocuments = async <T>(
  client: KvsClient,
  entity: string,
  prefix: string,
  options: ScanOptions = {},
): Promise<ScannedDocument<T>[]> => {
  const maxPages = Math.max(1, Math.trunc(options.maxPages ?? DEFAULT_MAX_SCAN_PAGES));
  const found: ScannedDocument<T>[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    let batch: KvsPage<unknown>;
    try {
      batch = await client.scan<unknown>(prefix, cursor);
    } catch (error) {
      throw asStorageError(entity, 'scan', error);
    }

    for (const entry of batch?.results ?? []) {
      const key = typeof entry?.key === 'string' ? entry.key : '';
      if (key === '' || !key.startsWith(prefix)) continue;
      if (options.fromKey !== undefined && key < options.fromKey) continue;
      if (options.toKey !== undefined && key >= options.toKey) continue;

      const envelope = asEnvelope<T>(entry.value);
      if (envelope === null) continue;

      const nowMs = options.nowMs ?? null;
      const expired =
        envelope.expiresAtMs !== null && nowMs !== null && nowMs >= envelope.expiresAtMs;

      found.push({ key, payload: expired ? null : envelope.payload, expired });
    }

    cursor = batch?.nextCursor;
    if (cursor == null) break;
  }

  found.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  return typeof options.limit === 'number' && options.limit >= 0
    ? found.slice(0, Math.trunc(options.limit))
    : found;
};

/**
 * A scan narrowed by an instant window, inclusive of `fromInstant` and exclusive of `toInstant`,
 * over an index whose keys embed {@link instantSegment} immediately after `prefix`.
 *
 * An unreadable bound is ignored rather than treated as the epoch: silently narrowing a query to
 * nothing is indistinguishable from "there are no records", which is the one answer an audit
 * trail must never fake.
 */
export const scanWindow = async <T>(
  client: KvsClient,
  entity: string,
  prefix: string,
  window: {
    fromInstant?: string;
    toInstant?: string;
    limit?: number;
    maxPages?: number;
    nowMs?: number | null;
  } = {},
): Promise<ScannedDocument<T>[]> => {
  const from = parseInstant(window.fromInstant);
  const to = parseInstant(window.toInstant);

  return scanDocuments<T>(client, entity, prefix, {
    ...(from === null ? {} : { fromKey: `${prefix}${epochSegment(from)}` }),
    ...(to === null ? {} : { toKey: `${prefix}${epochSegment(to)}` }),
    ...(window.limit === undefined ? {} : { limit: window.limit }),
    ...(window.maxPages === undefined ? {} : { maxPages: window.maxPages }),
    ...(window.nowMs === undefined ? {} : { nowMs: window.nowMs }),
  });
};

/* -------------------------------------------------------------------------- */
/* Small shared shapes                                                        */
/* -------------------------------------------------------------------------- */

/**
 * What an index entry holds: the id of the document it points at, and nothing else.
 *
 * Pointers are deliberately contentless. An index that duplicated record fields would be a second
 * copy of the audit trail that could disagree with the first, and would have to be migrated
 * whenever the record shape changed.
 */
export interface IndexPointer {
  readonly id: string;
}

/** Narrows a scanned pointer payload to a usable id. */
export const pointerId = (payload: unknown): string | null => {
  const id = (payload as IndexPointer | null | undefined)?.id;
  return isKeySegment(id) ? id : null;
};

/** A clock for the adapter layer. Injectable so tests and replay can pin it. */
export type InstantSource = () => string;

/** The default clock. Adapters may read the wall clock; `src/core` may not (Req 8.7). */
export const systemInstant: InstantSource = () => new Date().toISOString();

/** The caller's instant, or the injected clock's, as epoch milliseconds. */
export const nowMsOf = (instant: string | undefined, clock: InstantSource): number | null =>
  parseInstant(instant ?? clock());
