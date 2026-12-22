/**
 * The write-once store for computed Path_To_Allow results (Req 25.17, 25.18, 25.19).
 *
 * ```
 * idg:p2a:{verdictId}      one StoredPathToAllow, written once, never updated
 * ```
 *
 * A Path_To_Allow is *derived* data: the Counterfactual_Analyzer produces it from a Verdict that
 * already exists, and it is advisory (Req 25.18). It is therefore kept apart from the
 * Decision_Record rather than added to it, so the record shape, the replay property, and the
 * append-only rule of Req 18.3 are untouched by this feature. The key is the Verdict id, which is
 * what `explain_verdict` has in hand.
 *
 * ## Written once
 *
 * The write uses the platform's `FAIL_IF_EXISTS` policy. A second write for the same Verdict is
 * reported as `'EXISTS'` and changes nothing: an advisory that a reader has already seen must not
 * change under them, and a retried request that re-derives the same advice must not be able to
 * overwrite the first. There is no update and no delete in this port.
 *
 * ## Paths, scores, and actions only (Req 25.19)
 *
 * Every entry is *projected* before it is stored, and projected again when it is read. The
 * projection copies a fixed set of fields, each checked against its own shape: removed paths and
 * the held component keys, the Drift_Score, the action and the deciding rule, and the original
 * reason codes. Nothing else survives, so an input that arrived carrying a diff, a commit message,
 * a contract excerpt, or a prompt cannot get any of it into storage (Req 22.3, 22.5).
 *
 * `NOT_APPLICABLE` is not stored: an ALLOW Verdict has no advice to keep, and an absent entry is
 * already how a reader learns that none is available.
 *
 * ## An unreadable entry is "not available"
 *
 * Unlike the immutable record stores, a stored entry that cannot be read back as the declared
 * shape reads as absent rather than as a `MALFORMED` fault. The consumer is `explain_verdict`,
 * which must answer "not available" rather than recompute from anything else (Req 25.17), so for
 * this store unreadable and absent are the same answer. A *storage* failure still throws.
 */

import {
  COMPONENT_KEYS,
  REASON_CODES,
  VERDICT_ACTIONS,
  actionRank,
  type ComponentKey,
  type DriftScoreValue,
  type ReasonCode,
  type VerdictAction,
} from '../../core/types';
import type { PathAlternative, PathToAllow } from '../../core/counterfactual';

import {
  isKeySegment,
  kvsKey,
  readDocument,
  systemInstant,
  writeDocument,
  type InstantSource,
  type RepositoryKvsClient,
} from './kvsRepository';

/* -------------------------------------------------------------------------- */
/* Namespace                                                                  */
/* -------------------------------------------------------------------------- */

/** The app-wide key prefix, followed by {@link PATH_TO_ALLOW_NAMESPACE}. */
export const IDG_KEY_PREFIX = 'idg';

/** Stored Path_To_Allow results: `idg:p2a:{verdictId}`. */
export const PATH_TO_ALLOW_NAMESPACE = 'p2a';

const ENTITY = 'Path_To_Allow';

/** The KVS key for one Verdict's Path_To_Allow, or a thrown `INVALID_KEY` fault. */
export const pathToAllowKvsKey = (verdictId: string): string =>
  kvsKey(IDG_KEY_PREFIX, [PATH_TO_ALLOW_NAMESPACE, verdictId]);

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

/** A result worth keeping: everything the analyzer returns except `NOT_APPLICABLE`. */
export type StorablePathToAllow = Exclude<PathToAllow, { status: 'NOT_APPLICABLE' }>;

/** One stored entry (design: `StoredPathToAllow`). */
export interface StoredPathToAllow {
  readonly verdictId: string;
  readonly workItemKey: string;
  readonly result: StorablePathToAllow;
  /** The request's ISO instant, never a wall-clock reading made here. */
  readonly computedAt: string;
}

/**
 * What a write answered: stored now, already present and left as it was, or not a storable entry
 * (and so not written).
 */
export type PathToAllowWriteOutcome = 'WRITTEN' | 'EXISTS' | 'REJECTED';

/** The write-once port. There is deliberately no update and no delete. */
export interface PathToAllowStore {
  /** Stores `entry` under its Verdict id unless one is already there. */
  put(entry: StoredPathToAllow): Promise<PathToAllowWriteOutcome>;
  /** The stored entry for a Verdict, or null when none exists or it cannot be read. */
  get(verdictId: string): Promise<StoredPathToAllow | null>;
}

/* -------------------------------------------------------------------------- */
/* Projection                                                                 */
/* -------------------------------------------------------------------------- */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const member = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : null;

const nonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

/** A list of non-empty strings, or null when any element is not one. */
const stringList = (value: unknown): string[] | null => {
  if (!Array.isArray(value)) return null;
  const items: string[] = [];
  for (const item of value) {
    const text = nonEmptyString(item);
    if (text === null) return null;
    items.push(text);
  }
  return items;
};

const heldList = (value: unknown): ComponentKey[] | null => {
  if (!Array.isArray(value)) return null;
  const keys: ComponentKey[] = [];
  for (const item of value) {
    const key = member<ComponentKey>(item, COMPONENT_KEYS);
    if (key === null) return null;
    keys.push(key);
  }
  return keys;
};

const reasonList = (value: unknown): ReasonCode[] | null => {
  if (!Array.isArray(value)) return null;
  const codes: ReasonCode[] = [];
  for (const item of value) {
    const code = member<ReasonCode>(item, REASON_CODES);
    if (code === null) return null;
    codes.push(code);
  }
  return codes;
};

const scoreOf = (value: unknown): DriftScoreValue | null =>
  value === 'UNAVAILABLE' || (typeof value === 'number' && Number.isFinite(value))
    ? (value as DriftScoreValue)
    : null;

const projectAlternative = (value: unknown): PathAlternative | null => {
  if (!isRecord(value)) return null;

  const removedPaths = stringList(value.removedPaths);
  const driftScore = scoreOf(value.driftScore);
  const action = member<VerdictAction>(value.action, VERDICT_ACTIONS);
  const decidingRule = nonEmptyString(value.decidingRule);
  const remaining = value.remainingPathCount;

  if (
    removedPaths === null ||
    removedPaths.length === 0 ||
    driftScore === null ||
    action === null ||
    decidingRule === null ||
    typeof remaining !== 'number' ||
    !Number.isInteger(remaining) ||
    remaining < 1
  ) {
    return null;
  }

  return {
    removedPaths,
    remainingPathCount: remaining,
    driftScore,
    action,
    // Derived rather than copied, so a stored flag cannot disagree with the stored action.
    reachesAllow: actionRank(action) === actionRank('ALLOW'),
    decidingRule,
  };
};

/**
 * A result reduced to paths, scores, actions, and the identifiers that explain them (Req 25.19),
 * or null when it is not a storable result.
 */
export const projectPathToAllow = (value: unknown): StorablePathToAllow | null => {
  if (!isRecord(value)) return null;

  const held = heldList(value.held);
  if (held === null) return null;

  if (value.status === 'ALTERNATIVES') {
    if (!Array.isArray(value.alternatives) || typeof value.truncatedCandidates !== 'boolean') {
      return null;
    }

    const alternatives: PathAlternative[] = [];
    for (const item of value.alternatives) {
      const alternative = projectAlternative(item);
      if (alternative === null) return null;
      alternatives.push(alternative);
    }

    return alternatives.length === 0
      ? null
      : { status: 'ALTERNATIVES', held, alternatives, truncatedCandidates: value.truncatedCandidates };
  }

  if (value.status === 'NO_PATH_TO_ALLOW') {
    const decidingRule = nonEmptyString(value.decidingRule);
    const reasonCodes = reasonList(value.reasonCodes);

    return decidingRule === null || reasonCodes === null
      ? null
      : { status: 'NO_PATH_TO_ALLOW', held, decidingRule, reasonCodes };
  }

  return null;
};

/** An entry as it will be persisted, or null when it is not storable. */
export const projectStoredPathToAllow = (value: unknown): StoredPathToAllow | null => {
  if (!isRecord(value)) return null;

  const verdictId = value.verdictId;
  const result = projectPathToAllow(value.result);

  if (!isKeySegment(verdictId) || result === null || typeof value.computedAt !== 'string') {
    return null;
  }

  return {
    verdictId,
    workItemKey: typeof value.workItemKey === 'string' ? value.workItemKey : '',
    result,
    computedAt: value.computedAt,
  };
};

/* -------------------------------------------------------------------------- */
/* The repository                                                             */
/* -------------------------------------------------------------------------- */

export interface PathToAllowStoreOptions {
  readonly client: RepositoryKvsClient;
  /** Stamps the envelope. Defaults to the wall clock; the entry's own `computedAt` is separate. */
  readonly now?: InstantSource;
}

/** Builds the write-once store over KVS (Req 25.19). */
export const createPathToAllowStore = (options: PathToAllowStoreOptions): PathToAllowStore => {
  const client = options.client;
  const clock = options.now ?? systemInstant;

  return {
    put: async (entry) => {
      const projected = projectStoredPathToAllow(entry);

      if (projected === null) {
        // Nothing storable, and nothing is written: an empty entry would read as "no path" when
        // no advice was computed at all.
        return 'REJECTED';
      }

      const key = pathToAllowKvsKey(projected.verdictId);

      return writeDocument<StoredPathToAllow>(client, ENTITY, key, projected, {
        storedAt: clock(),
        failIfExists: true,
      });
    },

    get: async (verdictId) => {
      if (!isKeySegment(verdictId)) return null;

      const document = await readDocument<unknown>(client, ENTITY, pathToAllowKvsKey(verdictId));
      if (document.payload == null) return null;

      const stored = projectStoredPathToAllow(document.payload);
      // The key is the identity: an entry that names another Verdict is not this one's advice.
      return stored !== null && stored.verdictId === verdictId ? stored : null;
    },
  };
};

/**
 * A process-local {@link PathToAllowStore} for tests and the evaluation harness.
 *
 * Same write-once rule and same projection as the KVS-backed store, with `failOnce` to make the
 * next write reject so a caller's store-failure path can be driven.
 */
export interface InMemoryPathToAllowStore extends PathToAllowStore {
  /** Every entry held, in write order. */
  entries(): StoredPathToAllow[];
  /** Makes the next `put` reject once. */
  failNextPut(error?: Error): void;
}

export const createInMemoryPathToAllowStore = (): InMemoryPathToAllowStore => {
  const held = new Map<string, StoredPathToAllow>();
  let pendingFailure: Error | null = null;

  return {
    put: async (entry) => {
      if (pendingFailure !== null) {
        const failure = pendingFailure;
        pendingFailure = null;
        throw failure;
      }

      const projected = projectStoredPathToAllow(entry);
      if (projected === null) return 'REJECTED';
      if (held.has(projected.verdictId)) return 'EXISTS';

      held.set(projected.verdictId, JSON.parse(JSON.stringify(projected)) as StoredPathToAllow);
      return 'WRITTEN';
    },

    get: async (verdictId) => {
      const found = held.get(verdictId);
      return found === undefined ? null : (JSON.parse(JSON.stringify(found)) as StoredPathToAllow);
    },

    entries: () => [...held.values()].map((entry) => JSON.parse(JSON.stringify(entry)) as StoredPathToAllow),

    failNextPut: (error = new Error('Path_To_Allow store unavailable')) => {
      pendingFailure = error;
    },
  };
};
