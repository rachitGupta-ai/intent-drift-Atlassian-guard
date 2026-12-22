/**
 * The Gate_Evaluation_Entry log: an append-only record of every Gate_Decision (Req 24.12, 24.14).
 *
 * Entries are kept apart from Decision_Records on purpose. A gate evaluation is not a Verdict, so
 * it must not enter the metrics partition (Req 19.6), replay (Req 18.5), or write-back; keeping it
 * in its own namespace leaves all three untouched and means recording a gate decision can never
 * add a Jira comment.
 *
 * ```
 * gate:<projectKey>:<YYYYMMDD>:<id>      one entry per evaluation
 * ```
 *
 * The project and the UTC day are in the key so that the dashboard's question — "how many gate
 * failures in this project over this range" — is a prefix scan narrowed by a key range, with no
 * index to maintain and nothing to read-modify-write under contention. The exact instant is
 * checked against the payload afterwards, because a day granularity in the key is coarser than
 * the range a caller may ask for.
 *
 * ## Append-only by construction
 *
 * The {@link GateEvaluationLog} type has `append` and `countFailures` and nothing else, and
 * `append` is a conditional write (`FAIL_IF_EXISTS`): a retried append of the same entry converges
 * on it, and a different entry under a used id is a reported conflict rather than an overwrite.
 *
 * ## Best effort, and not a compliance record
 *
 * Jira may evaluate a validator more than once for a single user action, and the service appends
 * on a best-effort basis, so the count is "gate failures", not "blocked transitions" (Req 24.12).
 *
 * ## What reaches storage
 *
 * An entry is projected field by field: a work item key, a project key, optional transition ids,
 * an account id, an outcome, a reason code, and an instant. No verdict content, score, path, or
 * message text is stored (Req 22.3).
 */

import { parseInstant } from '../../core/approvalRules';
import type { GateOutcome, GateReasonCode } from '../../core/gate';
import type { AccountId } from '../../core/types';

import {
  KvsRepositoryError,
  isKeySegment,
  kvsKey,
  kvsPrefix,
  readDocument,
  scanDocuments,
  systemInstant,
  writeDocument,
  type InstantSource,
  type RepositoryKvsClient,
} from './kvsRepository';

/* -------------------------------------------------------------------------- */
/* Namespace and shapes                                                       */
/* -------------------------------------------------------------------------- */

/** The key namespace of gate evaluation entries. */
export const GATE_NAMESPACE = 'gate';

const ENTITY = 'Gate_Evaluation_Entry';

const GATE_OUTCOMES: readonly GateOutcome[] = ['PASS', 'FAIL'];

const GATE_REASON_CODES: readonly GateReasonCode[] = [
  'GATE_VERDICT_ALLOW',
  'GATE_APPROVED',
  'GATE_NOT_APPROVED',
  'GATE_NO_VERDICT',
  'GATE_STALE_VERDICT',
  'GATE_UNAVAILABLE',
];

/**
 * How long an entry is kept, from its `createdAt`: 400 days, a year of dashboard ranges plus a
 * margin. Entries are one per transition attempt, so they are reclaimed rather than accumulated
 * forever.
 */
export const DEFAULT_GATE_LOG_RETENTION_MS = 400 * 86_400_000;

/** One Gate_Decision, as recorded (Req 24.12). */
export interface GateEvaluationEntry {
  readonly id: string;
  readonly workItemKey: string;
  readonly projectKey: string;
  readonly transitionFromId?: string;
  readonly transitionToId?: string;
  readonly actor: AccountId;
  readonly outcome: GateOutcome;
  readonly reasonCode: GateReasonCode;
  /** ISO instant supplied by the caller's clock, never read here. */
  readonly createdAt: string;
}

/**
 * Append-only storage of gate evaluations. There is deliberately no update and no delete (it
 * mirrors Req 18.3).
 */
export interface GateEvaluationLog {
  /** Record one evaluation. Idempotent in the entry id; a divergent re-append is a conflict. */
  append(entry: GateEvaluationEntry): Promise<void>;
  /**
   * The FAIL entries of one project whose `createdAt` is in `[fromIso, toIso)`, oldest first, as
   * the work item each one concerned. One element per entry, so a work item that failed twice
   * appears twice; the caller filters to what its viewer may read (Req 24.14).
   *
   * An unreadable bound is ignored rather than narrowing the range to nothing.
   */
  countFailures(
    projectKey: string,
    fromIso: string,
    toIso: string,
  ): Promise<{ workItemKey: string }[]>;
}

export interface GateEvaluationLogOptions {
  readonly client: RepositoryKvsClient;
  /** Defaults to the wall clock; used only to apply the envelope expiry on reads. */
  readonly now?: InstantSource;
  /** Defaults to {@link DEFAULT_GATE_LOG_RETENTION_MS}. */
  readonly retentionMs?: number;
  /** Default max index pages per query. */
  readonly maxScanPages?: number;
}

/* -------------------------------------------------------------------------- */
/* Ids                                                                        */
/* -------------------------------------------------------------------------- */

/** A fresh entry id: `crypto.randomUUID()`, a legal key segment. Adapters may use a random source. */
export const systemGateEntryId = (): string => globalThis.crypto.randomUUID();

/* -------------------------------------------------------------------------- */
/* Projection and keys                                                        */
/* -------------------------------------------------------------------------- */

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const member = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : null;

/** `YYYYMMDD` of the UTC day of an epoch instant. */
const daySegmentOf = (epochMs: number): string =>
  new Date(epochMs).toISOString().slice(0, 10).replace(/-/g, '');

/**
 * An entry as it will be persisted: declared fields only, enums checked against their members.
 *
 * @throws KvsRepositoryError when the entry cannot be stored: an unusable id or project key, an
 *   unreadable instant, or an unknown outcome or reason code.
 */
export const projectGateEntry = (entry: GateEvaluationEntry): GateEvaluationEntry => {
  const source = (entry ?? {}) as unknown as Record<string, unknown>;

  const id = text(source.id);
  const projectKey = text(source.projectKey);
  if (!isKeySegment(id) || !isKeySegment(projectKey)) {
    throw new KvsRepositoryError(
      ENTITY,
      'write',
      'INVALID_KEY',
      'entry id or project key is not a usable key segment',
    );
  }

  const outcome = member<GateOutcome>(source.outcome, GATE_OUTCOMES);
  const reasonCode = member<GateReasonCode>(source.reasonCode, GATE_REASON_CODES);
  const workItemKey = text(source.workItemKey);
  const actor = text(source.actor);
  const createdAt = text(source.createdAt);
  if (
    outcome === null ||
    reasonCode === null ||
    workItemKey === '' ||
    actor === '' ||
    parseInstant(createdAt) === null
  ) {
    throw new KvsRepositoryError(
      ENTITY,
      'write',
      'MALFORMED',
      'entry must carry a work item, an actor, an outcome, a reason code, and an ISO instant',
      { id },
    );
  }

  const fromId = text(source.transitionFromId);
  const toId = text(source.transitionToId);

  return {
    id,
    workItemKey,
    projectKey,
    ...(fromId === '' ? {} : { transitionFromId: fromId }),
    ...(toId === '' ? {} : { transitionToId: toId }),
    actor,
    outcome,
    reasonCode,
    createdAt,
  };
};

/** The key of an entry: `gate:<projectKey>:<YYYYMMDD>:<id>`. */
export const gateEntryKey = (entry: GateEvaluationEntry): string => {
  const createdMs = parseInstant(entry.createdAt);
  if (createdMs === null) {
    throw new KvsRepositoryError(ENTITY, 'write', 'MALFORMED', 'entry instant is unreadable');
  }
  return kvsKey(GATE_NAMESPACE, [entry.projectKey, daySegmentOf(createdMs), entry.id]);
};

/** Narrows a scanned payload to a FAIL entry, or null when it is anything else. */
const asFailure = (payload: unknown): GateEvaluationEntry | null => {
  if (payload == null || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (record.outcome !== 'FAIL') return null;
  if (typeof record.workItemKey !== 'string' || record.workItemKey === '') return null;
  if (parseInstant(record.createdAt) === null) return null;
  return payload as GateEvaluationEntry;
};

/* -------------------------------------------------------------------------- */
/* The log                                                                    */
/* -------------------------------------------------------------------------- */

/** Build the gate evaluation log (Req 24.12, 24.14). */
export const createGateEvaluationLog = (options: GateEvaluationLogOptions): GateEvaluationLog => {
  const client = options.client;
  const clock = options.now ?? systemInstant;
  const retentionMs =
    typeof options.retentionMs === 'number' &&
    Number.isFinite(options.retentionMs) &&
    options.retentionMs > 0
      ? options.retentionMs
      : DEFAULT_GATE_LOG_RETENTION_MS;

  const append: GateEvaluationLog['append'] = async (entry) => {
    const projected = projectGateEntry(entry);
    const outcome = await writeDocument<GateEvaluationEntry>(
      client,
      ENTITY,
      gateEntryKey(projected),
      projected,
      { storedAt: projected.createdAt, ttlMs: retentionMs, failIfExists: true },
    );

    if (outcome === 'EXISTS') {
      // A retried append of the same entry is the entry that is already there; a different entry
      // under a used id must not overwrite it.
      const existing = await readDocument<GateEvaluationEntry>(
        client,
        ENTITY,
        gateEntryKey(projected),
      );
      const stored = existing.payload;
      if (stored !== null && JSON.stringify(stored) === JSON.stringify(projected)) return;
      throw new KvsRepositoryError(
        ENTITY,
        'write',
        'CONFLICT',
        'a different Gate_Evaluation_Entry is already stored under this id',
        { id: projected.id },
      );
    }
  };

  const countFailures: GateEvaluationLog['countFailures'] = async (projectKey, fromIso, toIso) => {
    const project = text(projectKey).toUpperCase();
    if (!isKeySegment(project)) {
      throw new KvsRepositoryError(
        ENTITY,
        'scan',
        'INVALID_KEY',
        'project key is not a usable key segment',
      );
    }

    const prefix = kvsPrefix(GATE_NAMESPACE, [project]);
    const fromMs = parseInstant(fromIso);
    const toMs = parseInstant(toIso);

    const scanned = await scanDocuments<GateEvaluationEntry>(client, ENTITY, prefix, {
      // Day granularity in the key: from the first day through the day *after* the last one, so
      // every entry that could fall inside the range is read and the exact instant decides below.
      ...(fromMs === null ? {} : { fromKey: `${prefix}${daySegmentOf(fromMs)}` }),
      ...(toMs === null ? {} : { toKey: `${prefix}${daySegmentOf(toMs + 86_400_000)}` }),
      nowMs: parseInstant(clock()),
      ...(options.maxScanPages === undefined ? {} : { maxPages: options.maxScanPages }),
    });

    const failures: GateEvaluationEntry[] = [];
    for (const document of scanned) {
      const entry = asFailure(document.payload);
      if (entry === null) continue;
      const createdMs = parseInstant(entry.createdAt);
      if (createdMs === null) continue;
      if (fromMs !== null && createdMs < fromMs) continue;
      if (toMs !== null && createdMs >= toMs) continue;
      failures.push(entry);
    }

    failures.sort((left, right) => {
      const delta = (parseInstant(left.createdAt) ?? 0) - (parseInstant(right.createdAt) ?? 0);
      return delta !== 0 ? delta : left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });
    return failures.map((entry) => ({ workItemKey: entry.workItemKey }));
  };

  return { append, countFailures };
};
