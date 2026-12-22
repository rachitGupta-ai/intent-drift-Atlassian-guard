/**
 * Persistence for Approval_Requests: the override workflow's working state (Req 12, 22.3).
 *
 * An Approval_Request is the one thing in this directory that is genuinely mutable. A contract
 * version and a Decision_Record are facts about the past; a request moves `PENDING →
 * APPROVED | REJECTED | EXPIRED`, and the surface that shows it has to see the current state. So
 * this repository has an overwriting write — and the audit trail of *what* an approver decided
 * lives where it cannot be rewritten, as an `APPROVAL_OUTCOME` Decision_Record (Req 12.7, 18.3).
 * The two stores answer different questions: this one answers "may this change proceed now", the
 * record answers "who allowed it, and when".
 *
 * ```
 * approval:<id>                        the request document
 * approval.verdict:<verdictId>         pointer: the request raised against one Verdict
 * approval.pending:<epoch>:<id>        index: requests awaiting a decision
 * ```
 *
 * ## Expiry is decided, not evicted
 *
 * `approvalExpiryMs` (default 24 h, from `defaultConfiguration()`) is the request's *lifetime as a
 * decision*, and the core owns it: `approvalExpiresAt` stamps `expiresAt`, `isExpired` and
 * `expireIfDue` read it, and an expired request keeps its `originalAction` so the Verdict it was
 * raised against still stands (Req 12.8). Every read here runs `expireIfDue`, so a request that
 * has timed out reads as `EXPIRED` even if nothing has written to it since.
 *
 * The native KVS TTL is therefore *not* set to `approvalExpiryMs`. If it were, a request would
 * disappear from storage at the very moment it became interesting — the panel could no longer
 * explain that an override lapsed and the original BLOCK is back in force, and an operator
 * reviewing yesterday's escalations would find nothing. Storage is kept for
 * {@link DEFAULT_RETENTION_FACTOR} times the expiry instead, so an expired request remains
 * readable for a while after it stops being actionable and is then reclaimed rather than
 * accumulating forever. The authoritative expiry is `expiresAt`; the TTL is only housekeeping.
 *
 * ## What reaches storage
 *
 * A request is projected field by field before it is written. `justification` is admin- and
 * user-authored free text — the one free-text field in the whole workflow — so it goes through
 * `redactSecrets` on the way in (Req 22.5): a user pasting a token into the box that explains why
 * they need an override must not get it persisted. Nothing else carries content: ids, account ids,
 * a status, an action, and two instants.
 */

import {
  DEFAULT_APPROVAL_EXPIRY_MS,
  expireIfDue,
  parseInstant,
} from '../../core/approvalRules';
import { redactSecrets } from '../../core/redact';
import {
  APPROVAL_STATUSES,
  VERDICT_ACTIONS,
  type AccountId,
  type ApprovalRequest,
  type ApprovalStatus,
  type VerdictAction,
} from '../../core/types';

import {
  KvsRepositoryError,
  deleteDocument,
  instantSegment,
  isKeySegment,
  kvsKey,
  kvsPrefix,
  pointerId,
  readDocument,
  scanWindow,
  systemInstant,
  writeDocument,
  type IndexPointer,
  type InstantSource,
  type KvsRepositoryOperation,
  type RepositoryKvsClient,
} from './kvsRepository';

/* -------------------------------------------------------------------------- */
/* Namespaces                                                                 */
/* -------------------------------------------------------------------------- */

/** The request documents. */
export const APPROVAL_NAMESPACE = 'approval';
/** Pointer from a Verdict to the request raised against it (Req 12.1). */
export const APPROVAL_VERDICT_INDEX = 'approval.verdict';
/** Index of requests still awaiting a decision. */
export const APPROVAL_PENDING_INDEX = 'approval.pending';

const ENTITY = 'Approval_Request';

/**
 * How many expiry periods a request is *stored* for, beyond the point at which it stops being
 * actionable. Two, so a lapsed override is still explainable on the panel and still visible to an
 * operator reviewing the previous day, without keeping settled requests forever.
 */
export const DEFAULT_RETENTION_FACTOR = 2;

/* -------------------------------------------------------------------------- */
/* Public shapes                                                              */
/* -------------------------------------------------------------------------- */

/** How a pending-request query is narrowed. The window is `[fromInstant, toInstant)`. */
export interface ApprovalQuery {
  /** Window start, inclusive, over `createdAt`. */
  readonly fromInstant?: string;
  /** Window end, exclusive. */
  readonly toInstant?: string;
  /** At most this many requests, oldest first. */
  readonly limit?: number;
  /** Max index pages to walk. */
  readonly maxPages?: number;
  /** The instant to evaluate expiry at; defaults to the injected clock. */
  readonly now?: string;
}

/** What {@link ApprovalRepository.create} did. */
export interface ApprovalCreateResult {
  /** The request as stored, with expiry already applied. */
  readonly request: ApprovalRequest;
  /** True when this call wrote the document; false when an identical request was already there. */
  readonly stored: boolean;
}

/**
 * Storage for Approval_Requests (Req 12).
 *
 * `create` is append-only in the request id so a retried submission cannot raise a second request
 * against the same Verdict; `settle` is the deliberate mutation, and it refuses to move a request
 * that is no longer pending.
 */
export interface ApprovalRepository {
  /** Raise a request. Idempotent in the id; a divergent re-create is a conflict (Req 12.1). */
  create(request: ApprovalRequest, options?: { readonly now?: string }): Promise<ApprovalCreateResult>;
  /** One request by id, with expiry applied, or null (Req 12.8). */
  get(id: string, options?: { readonly now?: string }): Promise<ApprovalRequest | null>;
  /** The request raised against one Verdict, with expiry applied, or null. */
  byVerdict(verdictId: string, options?: { readonly now?: string }): Promise<ApprovalRequest | null>;
  /** Requests still awaiting a decision, oldest first. Lapsed ones are excluded (Req 12.8). */
  pending(query?: ApprovalQuery): Promise<ApprovalRequest[]>;
  /**
   * Record an approver's decision (Req 12.7). Refuses to settle a request that is not pending —
   * including one that has lapsed — so a decision can never land on an expired override.
   */
  settle(
    id: string,
    status: Extract<ApprovalStatus, 'APPROVED' | 'REJECTED'>,
    options?: { readonly now?: string },
  ): Promise<ApprovalRequest>;
  /**
   * Persist the `EXPIRED` status of a request that has lapsed, and drop it from the pending index.
   * A no-op for a request that is still live or already settled.
   */
  expire(id: string, options?: { readonly now?: string }): Promise<ApprovalRequest | null>;
}

export interface ApprovalRepositoryOptions {
  readonly client: RepositoryKvsClient;
  /** Defaults to the wall clock. Injectable so the harness and tests can pin instants. */
  readonly now?: InstantSource;
  /** The configured Approval_Request lifetime; defaults to `defaultConfiguration()`'s 24 h. */
  readonly expiryMs?: number;
  /** Defaults to {@link DEFAULT_RETENTION_FACTOR}. */
  readonly retentionFactor?: number;
  /** Default max index pages per query. */
  readonly maxScanPages?: number;
}

/* -------------------------------------------------------------------------- */
/* Projection                                                                 */
/* -------------------------------------------------------------------------- */

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const member = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : null;

/**
 * An Approval_Request as it will be persisted: declared fields only, enums checked against their
 * members, and the free-text justification secret-redacted (Req 22.3, 22.5).
 *
 * @throws KvsRepositoryError when the request cannot be stored — no usable id, no verdict id, or
 *   an unreadable status or original action. A request with a hole in it would either block a
 *   change that nobody can approve or authorize one that nobody did.
 */
export const projectApprovalRequest = (request: ApprovalRequest): ApprovalRequest => {
  const source = (request ?? {}) as unknown as Record<string, unknown>;

  const id = text(source.id);
  if (!isKeySegment(id)) {
    throw new KvsRepositoryError(
      ENTITY,
      'write',
      'INVALID_KEY',
      'request id is missing or is not a usable key segment',
    );
  }

  const verdictId = text(source.verdictId);
  if (!isKeySegment(verdictId)) {
    throw new KvsRepositoryError(
      ENTITY,
      'write',
      'INVALID_KEY',
      'verdictId is missing or is not a usable key segment',
      { id },
    );
  }

  const status = member<ApprovalStatus>(source.status, APPROVAL_STATUSES);
  const originalAction = member<VerdictAction>(source.originalAction, VERDICT_ACTIONS);
  if (status === null || originalAction === null) {
    throw new KvsRepositoryError(
      ENTITY,
      'write',
      'MALFORMED',
      'request must carry a known status and the original Verdict action',
      { id },
    );
  }

  const requester = text(source.requester);
  if (requester === '') {
    throw new KvsRepositoryError(ENTITY, 'write', 'MALFORMED', 'request must name its requester', {
      id,
    });
  }

  const justification = text(source.justification);
  const approvers = (Array.isArray(source.eligibleApprovers) ? source.eligibleApprovers : [])
    .map(text)
    .filter((approver): approver is AccountId => approver !== '');

  return {
    id,
    verdictId,
    requester,
    // The one free-text field in the workflow, so the one that needs redacting (Req 22.5).
    justification: justification === '' ? '' : redactSecrets(justification),
    eligibleApprovers: [...new Set(approvers)].sort(),
    status,
    originalAction,
    fromProtectedArea: source.fromProtectedArea === true,
    createdAt: text(source.createdAt),
    expiresAt: text(source.expiresAt),
  };
};

/* -------------------------------------------------------------------------- */
/* Keys                                                                       */
/* -------------------------------------------------------------------------- */

const requireSegment = (
  value: string,
  operation: KvsRepositoryOperation,
  what: string,
): string => {
  const trimmed = text(value);
  if (!isKeySegment(trimmed)) {
    throw new KvsRepositoryError(
      ENTITY,
      operation,
      'INVALID_KEY',
      `${what} is not a usable key segment`,
    );
  }
  return trimmed;
};

const approvalKey = (id: string, operation: KvsRepositoryOperation): string =>
  kvsKey(APPROVAL_NAMESPACE, [requireSegment(id, operation, 'request id')]);

const verdictKey = (verdictId: string, operation: KvsRepositoryOperation): string =>
  kvsKey(APPROVAL_VERDICT_INDEX, [requireSegment(verdictId, operation, 'verdictId')]);

/** `approval.pending:<paddedEpoch>:<id>` — the instant is in the key so a scan is chronological. */
const pendingKey = (createdAt: string, id: string): string =>
  kvsKey(APPROVAL_PENDING_INDEX, [instantSegment(createdAt), id]);

/* -------------------------------------------------------------------------- */
/* The repository                                                             */
/* -------------------------------------------------------------------------- */

/** Build the Approval_Request repository (Req 12, 22.3). */
export const createApprovalRepository = (
  options: ApprovalRepositoryOptions,
): ApprovalRepository => {
  const client = options.client;
  const clock = options.now ?? systemInstant;
  const expiryMs =
    typeof options.expiryMs === 'number' && Number.isFinite(options.expiryMs) && options.expiryMs > 0
      ? options.expiryMs
      : DEFAULT_APPROVAL_EXPIRY_MS;
  const retentionFactor = Math.max(
    1,
    typeof options.retentionFactor === 'number' &&
      Number.isFinite(options.retentionFactor) &&
      options.retentionFactor > 0
      ? options.retentionFactor
      : DEFAULT_RETENTION_FACTOR,
  );
  const maxScanPages = options.maxScanPages;

  /**
   * How long a request is kept in storage: its decision lifetime, times the retention factor.
   *
   * Derived from `expiresAt` when the request carries a usable one, so a request whose expiry the
   * core computed from a non-default `approvalExpiryMs` is retained in proportion to *its own*
   * lifetime rather than to this repository's default.
   */
  const retentionMs = (request: ApprovalRequest): number => {
    const createdMs = parseInstant(request.createdAt);
    const expiresMs = parseInstant(request.expiresAt);
    const lifetime =
      createdMs !== null && expiresMs !== null && expiresMs > createdMs
        ? expiresMs - createdMs
        : expiryMs;
    return lifetime * retentionFactor;
  };

  /** Read one request and apply the core's expiry rule to it (Req 12.8). */
  const read = async (key: string, now: string): Promise<ApprovalRequest | null> => {
    const document = await readDocument<ApprovalRequest>(client, ENTITY, key);
    const stored = document.payload;
    if (stored == null) return null;
    // `expireIfDue` returns the same object when nothing is due, so this costs nothing on the
    // common path and never persists anything by itself.
    return expireIfDue(stored, now);
  };

  const get: ApprovalRepository['get'] = async (id, readOptions = {}) =>
    read(approvalKey(id, 'read'), readOptions.now ?? clock());

  const create: ApprovalRepository['create'] = async (request, writeOptions = {}) => {
    const projected = projectApprovalRequest(request);
    const now = writeOptions.now ?? clock();
    const key = approvalKey(projected.id, 'write');

    const outcome = await writeDocument<ApprovalRequest>(client, ENTITY, key, projected, {
      storedAt: projected.createdAt === '' ? now : projected.createdAt,
      ttlMs: retentionMs(projected),
      failIfExists: true,
    });

    if (outcome === 'EXISTS') {
      const existing = await readDocument<ApprovalRequest>(client, ENTITY, key);
      const stored = existing.payload;

      // Idempotence is what makes a double-submitted override form safe: the same request
      // re-created is the request that is already there, not a second one.
      if (stored != null && JSON.stringify(stored) === JSON.stringify(projected)) {
        return { request: expireIfDue(stored, now), stored: false };
      }

      throw new KvsRepositoryError(
        ENTITY,
        'write',
        'CONFLICT',
        'a different Approval_Request is already stored under this id',
        { id: projected.id },
      );
    }

    // The Verdict pointer lets the panel ask "is there already an override for this verdict"
    // without a scan, and is what stops a second request being raised against the same Verdict.
    await writeDocument<IndexPointer>(
      client,
      ENTITY,
      verdictKey(projected.verdictId, 'write'),
      { id: projected.id },
      { storedAt: now, ttlMs: retentionMs(projected) },
    );

    if (projected.status === 'PENDING') {
      await writeDocument<IndexPointer>(
        client,
        ENTITY,
        pendingKey(projected.createdAt, projected.id),
        { id: projected.id },
        { storedAt: now, ttlMs: retentionMs(projected) },
      );
    }

    return { request: projected, stored: true };
  };

  /** Drop the pending-index entry for a request that is no longer awaiting a decision. */
  const clearPending = async (request: ApprovalRequest): Promise<void> => {
    await deleteDocument(client, ENTITY, pendingKey(request.createdAt, request.id));
  };

  /** Write a status transition, keeping every other field exactly as it was stored. */
  const store = async (
    request: ApprovalRequest,
    status: ApprovalStatus,
    now: string,
  ): Promise<ApprovalRequest> => {
    const next: ApprovalRequest = { ...request, status };
    await writeDocument<ApprovalRequest>(client, ENTITY, approvalKey(next.id, 'write'), next, {
      storedAt: now,
      ttlMs: retentionMs(next),
    });
    await clearPending(next);
    return next;
  };

  const settle: ApprovalRepository['settle'] = async (id, status, writeOptions = {}) => {
    const now = writeOptions.now ?? clock();
    const resolved = member<ApprovalStatus>(status, APPROVAL_STATUSES);
    if (resolved !== 'APPROVED' && resolved !== 'REJECTED') {
      throw new KvsRepositoryError(
        ENTITY,
        'write',
        'MALFORMED',
        'a decision must be APPROVED or REJECTED',
        { id },
      );
    }

    const current = await get(id, { now });
    if (current === null) {
      throw new KvsRepositoryError(ENTITY, 'write', 'MALFORMED', 'no such Approval_Request', { id });
    }

    // A lapsed request reads as EXPIRED, so this is also the gate that stops a decision landing on
    // an override whose window has closed: the original Verdict stands (Req 12.8).
    if (current.status !== 'PENDING') {
      throw new KvsRepositoryError(
        ENTITY,
        'write',
        'CONFLICT',
        'Approval_Request is no longer pending',
        { id, status: current.status },
      );
    }

    return store(current, resolved, now);
  };

  return {
    create,
    get,
    settle,
    byVerdict: async (verdictId, readOptions = {}) => {
      const now = readOptions.now ?? clock();
      const pointer = await readDocument<IndexPointer>(
        client,
        ENTITY,
        verdictKey(verdictId, 'read'),
      );
      const id = pointerId(pointer.payload);
      return id === null ? null : get(id, { now });
    },
    pending: async (query = {}) => {
      const now = query.now ?? clock();
      const prefix = kvsPrefix(APPROVAL_PENDING_INDEX, []);
      const pages = query.maxPages ?? maxScanPages;
      const pointers = await scanWindow<IndexPointer>(client, ENTITY, prefix, {
        ...(query.fromInstant === undefined ? {} : { fromInstant: query.fromInstant }),
        ...(query.toInstant === undefined ? {} : { toInstant: query.toInstant }),
        ...(query.limit === undefined ? {} : { limit: query.limit }),
        ...(pages === undefined ? {} : { maxPages: pages }),
      });

      const requests: ApprovalRequest[] = [];
      const seen = new Set<string>();
      for (const pointer of pointers) {
        const id = pointerId(pointer.payload);
        if (id === null || seen.has(id)) continue;
        seen.add(id);

        const request = await get(id, { now });
        // A pointer whose request is gone is a damaged index, and a request that has lapsed or
        // been settled is not awaiting anything: neither belongs in the queue the panel renders.
        if (request !== null && request.status === 'PENDING') requests.push(request);
      }
      return requests;
    },
    expire: async (id, writeOptions = {}) => {
      const now = writeOptions.now ?? clock();
      const document = await readDocument<ApprovalRequest>(client, ENTITY, approvalKey(id, 'read'));
      const stored = document.payload;
      if (stored == null) return null;

      const expired = expireIfDue(stored, now);
      // `expireIfDue` returns *the same object* when nothing is due, so identity is exactly the
      // test "the rule fired and the stored status has not caught up with it yet". Comparing
      // statuses instead would rewrite an already-expired request on every sweep.
      if (expired === stored) return stored;
      return store(expired, 'EXPIRED', now);
    },
  };
};
