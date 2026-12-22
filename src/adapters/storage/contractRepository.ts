/**
 * Persistence for Intent_Contract versions and the assembled-contract cache (Req 2.1, 2.2, 2.3).
 *
 * Contract versions are the app's immutable record of what a Work_Item authorized at the moment a
 * Verdict was decided. Every Verdict cites a version and a content hash (Req 18.2), and replay
 * re-derives a decision against that exact version (Req 18.5), so a version that could be
 * rewritten after the fact would make the whole audit trail unfalsifiable. This repository is
 * therefore append-only by construction: it exposes no update and no delete, and each version is
 * written with a conditional put that refuses to overwrite.
 *
 * ## The lineage, and who owns it
 *
 * The version *decision* is not made here. `src/core/contractVersion`'s `nextVersion` already
 * decides whether a freshly assembled contract reuses the stored latest or becomes the next
 * version — including refusing to reuse a stored version whose `contentHash` disagrees with its own
 * content — and it is pure, so it is the part that is property-tested. This repository supplies
 * the two things it needs (the stored latest, and somewhere to put a new version) and preserves
 * the invariant `nextVersion` assumes: **versions are counted per work item**. Nothing here can
 * reach another work item's lineage, because the work item key is a validated key segment and
 * cannot contain the `:` that separates it from the version.
 *
 * ```
 * contract:<workItemKey>:<version>        the immutable version document
 * contract:<workItemKey>:latest           pointer: { version, contentHash }
 * contract.cache:<workItemKey>:<hash>     cached assembly, with its source change markers
 * contract.marker:<workItemKey>:<digest>  pointer from a marker digest to a content hash
 * ```
 *
 * The `latest` pointer is a cache over the version keys, not the authority: a lost or stale
 * pointer is recovered by scanning the version keys for the highest number, and the pointer only
 * ever moves forward. Reading the highest version by scan alone would cost a paginated query on
 * every panel load, which is why the pointer exists at all.
 *
 * ## Why documents are stored serialized
 *
 * A version is persisted as `serializeContract`'s output and read back with
 * `deserializeContract`, rather than as a plain object. Three things fall out of that, all of
 * which are the reason for the choice:
 *
 * - **Round-trip integrity** (Req 2.6). What is written is exactly what the hash was taken over,
 *   so a stored version can be re-hashed and checked against the `contentHash` it claims. Every
 *   read reports {@link StoredContract.hashVerified} rather than assuming it.
 * - **A field whitelist** (Req 22.3). `deserializeContract` constructs the contract from declared
 *   fields only and drops everything else, and the document stored is the *re-serialization of
 *   that parse*. So a caller that attaches `rawDiff` or `patch` to a contract cannot get it into
 *   storage: the field is gone before the bytes are written. This is what makes "no raw diff in
 *   persistence" a structural property here rather than a convention.
 * - **A strict parse on the way out.** Storage is untrusted input. A document that cannot be read
 *   as a contract is reported as `MALFORMED`, not quietly returned with holes in it, because a
 *   contract with holes would go on to score a change.
 *
 * Contract *content* is stored verbatim. Redaction of criteria and description text belongs where
 * the text is assembled and where it leaves the boundary (`buildCoverageInput`, Req 6.7) — not
 * here, because altering content after it was hashed would invalidate the hash that every Verdict
 * cites, which is precisely the integrity this module is protecting.
 *
 * ## The cache
 *
 * A cache entry is keyed by `(workItemKey, contentHash)` and records the **source change
 * markers** the assembly was built from: the work item's Jira `updated` instant, the parent epic's,
 * and the version of each linked Confluence page. A lookup happens *before* assembly, when the
 * content hash is not yet known, so a second tiny key maps the digest of those markers to the
 * content hash. A hit means every source is still at the version it was read at; any marker moving
 * produces a different digest and therefore a miss (Req 6.6 is the coverage cache; this is the
 * contract cache the design describes for Rovo-credit economy).
 *
 * A cache hit does **not** imply the caller may read the contract. Permission is re-checked by
 * `IntentContractBuilder.getOrAssemble` on every call (Req 15.6, 18.4); this repository knows
 * nothing about actors and must not be read as an authorization boundary.
 */

import {
  contentHash,
  deserializeContract,
  serializeContract,
  sha256Hex,
} from '../../core/contractHash';
import { nextVersion, type VersionDecision } from '../../core/contractVersion';
import type { AccountId, IntentContract } from '../../core/types';

import {
  KvsRepositoryError,
  deleteDocument,
  isKeySegment,
  kvsKey,
  kvsPrefix,
  nowMsOf,
  readDocument,
  scanDocuments,
  systemInstant,
  writeDocument,
  type InstantSource,
  type KvsRepositoryOperation,
  type RepositoryKvsClient,
} from './kvsRepository';

/* -------------------------------------------------------------------------- */
/* Namespaces                                                                 */
/* -------------------------------------------------------------------------- */

/** Immutable version documents and the latest pointer. */
export const CONTRACT_NAMESPACE = 'contract';
/** Cached assemblies, keyed by content hash. */
export const CONTRACT_CACHE_NAMESPACE = 'contract.cache';
/** Marker-digest pointers into the cache. */
export const CONTRACT_MARKER_NAMESPACE = 'contract.marker';
/** The reserved final segment of the latest pointer; not a version number, so it cannot collide. */
export const LATEST_SEGMENT = 'latest';

/** The entity name repository errors are raised under. */
const ENTITY = 'Intent_Contract';

/**
 * How long a cached assembly is kept. One day, matching the day-scale cache TTL
 * `defaultConfiguration().llmRateCacheTtlMs` sets for the other read-through cache in the app.
 *
 * The TTL is storage hygiene, not correctness: a cache entry is only ever served when its source
 * markers match, so an entry cannot go stale in the sense of being wrong. Expiry just stops
 * entries for long-dead work items accumulating forever.
 */
export const DEFAULT_CONTRACT_CACHE_TTL_MS = 86_400_000;

/* -------------------------------------------------------------------------- */
/* Stored shapes                                                              */
/* -------------------------------------------------------------------------- */

/** The immutable version document: the serialized contract, and nothing else. */
interface ContractDocument {
  readonly document: string;
}

/** The latest pointer. `contentHash` lets a reader spot a pointer that has drifted. */
interface LatestPointer {
  readonly version: number;
  readonly contentHash: string;
}

/** A marker-digest pointer into the cache. */
interface MarkerPointer {
  readonly contentHash: string;
  readonly version: number;
}

/** A cache entry: which version was assembled, and the markers it was assembled from. */
interface CacheEntry {
  readonly version: number;
  readonly contentHash: string;
  readonly markers: ContractSourceMarkers;
}

/* -------------------------------------------------------------------------- */
/* Public shapes                                                              */
/* -------------------------------------------------------------------------- */

/**
 * The source-level change detection the contract cache keys off (design: "Contract caching").
 *
 * Every field is a *version marker*, never content: a Jira `updated` instant or a Confluence page
 * version. Two assemblies whose markers agree read the same sources at the same versions.
 */
export interface ContractSourceMarkers {
  /** The Work_Item's Jira `updated` instant. */
  readonly workItemUpdatedAt?: string;
  /** The parent epic's Jira `updated` instant, when there is a parent. */
  readonly parentUpdatedAt?: string;
  /** Confluence page version by page id or ARI. */
  readonly pageVersions?: Readonly<Record<string, number>>;
  /** Linked work items' Jira `updated` instants, by key. */
  readonly linkedUpdatedAt?: Readonly<Record<string, string>>;
}

/**
 * A contract as it came out of storage, with the integrity of its own hash reported rather than
 * assumed.
 *
 * `hashVerified` false means the stored `contentHash` does not describe the stored content. That
 * is a fact a caller needs: `nextVersion` will refuse to reuse such a version, the explanation
 * surface should not cite it as authoritative, and an operator should know. It is reported instead
 * of thrown because a damaged old version must not make the current work item unscoreable.
 */
export interface StoredContract {
  readonly contract: IntentContract;
  readonly version: number;
  /** True when `contract.contentHash` equals the hash of the stored content (Req 2.1). */
  readonly hashVerified: boolean;
  /** The hash recomputed from the stored content. */
  readonly contentHash: string;
}

/** What {@link ContractRepository.save} did. */
export interface ContractSaveResult extends VersionDecision {
  /** True when a new immutable version document was written by this call. */
  readonly stored: boolean;
}

/**
 * Append-only storage for Intent_Contract versions, plus the assembled-contract cache.
 *
 * There is deliberately no `update` and no `delete` for versions (Req 2.2). The only mutable keys
 * this repository writes are the latest pointer, which moves forward only, and cache entries,
 * which are derived data.
 */
export interface ContractRepository {
  /** The highest stored version for a work item, or null when it has none. */
  latest(workItemKey: string): Promise<StoredContract | null>;
  /** One specific version, or null when it was never stored. */
  get(workItemKey: string, version: number): Promise<StoredContract | null>;
  /** Every stored version number for a work item, ascending. */
  versions(workItemKey: string): Promise<number[]>;
  /**
   * Store `assembled` as the next version, or reuse the stored latest when the content is
   * unchanged (Req 2.1, 2.3). `amendedBy` records the human on the amend path (Req 2.4).
   */
  save(
    assembled: IntentContract,
    options?: { readonly amendedBy?: AccountId | null; readonly now?: string },
  ): Promise<ContractSaveResult>;
  /** The cached assembly for these source markers, or null when any source has moved. */
  cached(
    workItemKey: string,
    markers: ContractSourceMarkers,
    options?: { readonly now?: string },
  ): Promise<StoredContract | null>;
  /** Record `contract` as the assembly produced by `markers`. */
  cache(
    contract: IntentContract,
    markers: ContractSourceMarkers,
    options?: { readonly now?: string },
  ): Promise<void>;
  /** Drop the cache entry and marker pointer for one assembly. */
  invalidate(workItemKey: string, markers: ContractSourceMarkers): Promise<void>;
}

export interface ContractRepositoryOptions {
  readonly client: RepositoryKvsClient;
  /** Defaults to {@link DEFAULT_CONTRACT_CACHE_TTL_MS}. */
  readonly cacheTtlMs?: number;
  /** Defaults to the wall clock. Injectable so the harness and tests can pin instants. */
  readonly now?: InstantSource;
  /** Max pages a version scan walks. */
  readonly maxScanPages?: number;
}

/* -------------------------------------------------------------------------- */
/* Keys                                                                       */
/* -------------------------------------------------------------------------- */

/** A positive integer version as a key segment. */
const versionSegment = (version: number, operation: KvsRepositoryOperation): string => {
  if (!Number.isInteger(version) || version <= 0) {
    throw new KvsRepositoryError(ENTITY, operation, 'INVALID_KEY', 'version must be a positive integer');
  }
  return String(version);
};

const versionKey = (
  workItemKey: string,
  version: number,
  operation: KvsRepositoryOperation,
): string => kvsKey(CONTRACT_NAMESPACE, [workItemKey, versionSegment(version, operation)]);

const latestKey = (workItemKey: string): string =>
  kvsKey(CONTRACT_NAMESPACE, [workItemKey, LATEST_SEGMENT]);

const cacheKey = (workItemKey: string, hash: string): string =>
  kvsKey(CONTRACT_CACHE_NAMESPACE, [workItemKey, hash]);

const markerKey = (workItemKey: string, digest: string): string =>
  kvsKey(CONTRACT_MARKER_NAMESPACE, [workItemKey, digest]);

/**
 * A stable digest of the source markers.
 *
 * Built by hand rather than with `JSON.stringify` so the record key order the caller happened to
 * use cannot change the digest — two assemblies that read the same sources at the same versions
 * have to hit the same cache entry whichever order their marker maps were built in.
 */
export const markerDigest = (markers: ContractSourceMarkers): string => {
  const source = markers ?? {};
  const pages = Object.entries(source.pageVersions ?? {})
    .map(([id, version]) => `${id}=${Number.isFinite(version) ? version : ''}`)
    .sort();
  const linked = Object.entries(source.linkedUpdatedAt ?? {})
    .map(([key, instant]) => `${key}=${typeof instant === 'string' ? instant : ''}`)
    .sort();

  return sha256Hex(
    [
      `item=${typeof source.workItemUpdatedAt === 'string' ? source.workItemUpdatedAt : ''}`,
      `parent=${typeof source.parentUpdatedAt === 'string' ? source.parentUpdatedAt : ''}`,
      `pages=[${pages.join(',')}]`,
      `linked=[${linked.join(',')}]`,
    ].join('|'),
  );
};

/* -------------------------------------------------------------------------- */
/* Documents                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * The bytes to store for `contract`: its serialization, parsed and re-serialized.
 *
 * The round trip is not redundant. `deserializeContract` builds the contract from declared fields
 * only, so re-serializing its result is what guarantees the stored document carries no field the
 * data model does not declare — no raw diff, no patch, no smuggled token (Req 22.3). It also
 * fails loudly here, at write time, rather than on the read that a Verdict depends on.
 */
const toDocument = (contract: IntentContract): { document: string; hash: string } => {
  let projected: IntentContract;
  try {
    projected = deserializeContract(serializeContract(contract));
  } catch (error) {
    throw new KvsRepositoryError(
      ENTITY,
      'write',
      'MALFORMED',
      'contract does not round-trip through its serialized form',
      undefined,
      error,
    );
  }

  const hash = contentHash(projected);
  if (projected.contentHash !== hash) {
    throw new KvsRepositoryError(
      ENTITY,
      'write',
      'INTEGRITY',
      'contract contentHash does not describe its own content',
      { workItemKey: projected.workItemKey, version: projected.version },
    );
  }

  return { document: serializeContract(projected), hash };
};

/** A stored document as a {@link StoredContract}, or a `MALFORMED` fault. */
const fromDocument = (payload: ContractDocument | null, version: number): StoredContract | null => {
  const document = payload?.document;
  if (typeof document !== 'string' || document.length === 0) return null;

  let contract: IntentContract;
  try {
    contract = deserializeContract(document);
  } catch (error) {
    throw new KvsRepositoryError(
      ENTITY,
      'read',
      'MALFORMED',
      'stored contract could not be parsed',
      { version },
      error,
    );
  }

  const hash = contentHash(contract);
  return {
    contract,
    version: contract.version,
    hashVerified: contract.contentHash === hash,
    contentHash: hash,
  };
};

/* -------------------------------------------------------------------------- */
/* The repository                                                             */
/* -------------------------------------------------------------------------- */

/** Build the contract repository (Req 2.2, 22.3). */
export const createContractRepository = (
  options: ContractRepositoryOptions,
): ContractRepository => {
  const client = options.client;
  const clock = options.now ?? systemInstant;
  const cacheTtlMs =
    typeof options.cacheTtlMs === 'number' && Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs > 0
      ? options.cacheTtlMs
      : DEFAULT_CONTRACT_CACHE_TTL_MS;
  const maxScanPages = options.maxScanPages;

  const requireWorkItemKey = (
    workItemKey: string,
    operation: KvsRepositoryOperation,
  ): string => {
    if (!isKeySegment(workItemKey)) {
      throw new KvsRepositoryError(
        ENTITY,
        operation,
        'INVALID_KEY',
        'workItemKey is not a usable key segment',
      );
    }
    return workItemKey;
  };

  const readVersion = async (
    workItemKey: string,
    version: number,
  ): Promise<StoredContract | null> => {
    const read = await readDocument<ContractDocument>(
      client,
      ENTITY,
      versionKey(workItemKey, version, 'read'),
    );
    return fromDocument(read.payload, version);
  };

  /** Every stored version number, newest first, read by scan. */
  const scanVersions = async (workItemKey: string): Promise<number[]> => {
    const prefix = kvsPrefix(CONTRACT_NAMESPACE, [workItemKey]);
    const entries = await scanDocuments<ContractDocument>(client, ENTITY, prefix, {
      ...(maxScanPages === undefined ? {} : { maxPages: maxScanPages }),
    });

    return entries
      .map((entry) => Number.parseInt(entry.key.slice(prefix.length), 10))
      .filter((version) => Number.isInteger(version) && version > 0)
      .sort((left, right) => left - right);
  };

  /**
   * The latest version number: the pointer when it is readable, otherwise the highest version key.
   *
   * Falling back to the scan is what keeps the pointer a cache rather than the authority. A lost
   * pointer must not look like "this work item has no contract", because that reading would mint a
   * version 1 alongside an existing lineage.
   */
  const latestVersionNumber = async (workItemKey: string): Promise<number | null> => {
    const pointer = await readDocument<LatestPointer>(client, ENTITY, latestKey(workItemKey));
    const pointed = pointer.payload?.version;
    if (typeof pointed === 'number' && Number.isInteger(pointed) && pointed > 0) {
      return pointed;
    }

    const versions = await scanVersions(workItemKey);
    return versions.length === 0 ? null : (versions[versions.length - 1] as number);
  };

  const latest = async (workItemKey: string): Promise<StoredContract | null> => {
    const key = requireWorkItemKey(workItemKey, 'read');
    const version = await latestVersionNumber(key);
    if (version === null) return null;

    const stored = await readVersion(key, version);
    if (stored !== null) return stored;

    // The pointer named a version that is not there. Recover by scan rather than reporting the
    // work item as uncontracted: a stale pointer is a cache fault, not an absence of history.
    const versions = await scanVersions(key);
    for (let index = versions.length - 1; index >= 0; index -= 1) {
      const candidate = await readVersion(key, versions[index] as number);
      if (candidate !== null) return candidate;
    }
    return null;
  };

  /** Move the pointer forward. Never backward: an older assembly must not unwind the lineage. */
  const advancePointer = async (
    workItemKey: string,
    version: number,
    hash: string,
    now: string,
  ): Promise<void> => {
    const current = await readDocument<LatestPointer>(client, ENTITY, latestKey(workItemKey));
    const pointed = current.payload?.version;
    if (typeof pointed === 'number' && pointed >= version) return;

    await writeDocument<LatestPointer>(
      client,
      ENTITY,
      latestKey(workItemKey),
      { version, contentHash: hash },
      { storedAt: now },
    );
  };

  const save: ContractRepository['save'] = async (assembled, saveOptions = {}) => {
    const workItemKey = requireWorkItemKey(assembled?.workItemKey, 'write');
    const now = saveOptions.now ?? clock();

    const stored = await latest(workItemKey);
    const decision = nextVersion(stored?.contract ?? null, assembled, saveOptions.amendedBy ?? null);

    if (!decision.created) {
      return { ...decision, stored: false };
    }

    const { document, hash } = toDocument(decision.contract);
    const outcome = await writeDocument<ContractDocument>(
      client,
      ENTITY,
      versionKey(workItemKey, decision.contract.version, 'write'),
      { document },
      { storedAt: now, failIfExists: true },
    );

    if (outcome === 'EXISTS') {
      // Another invocation wrote this version number first. If it wrote the same content, this
      // call's work is simply already done and the result is that version. If it wrote something
      // else, immutability forbids replacing it — the caller must re-assemble against the new
      // latest, which is a conflict to report rather than a write to force (Req 2.2).
      const existing = await readVersion(workItemKey, decision.contract.version);
      if (existing !== null && existing.contentHash === hash) {
        await advancePointer(workItemKey, existing.version, existing.contentHash, now);
        return { ...decision, created: false, contract: existing.contract, stored: false };
      }

      throw new KvsRepositoryError(
        ENTITY,
        'write',
        'CONFLICT',
        'a different contract is already stored at this version; re-assemble against the new latest',
        { workItemKey, version: decision.contract.version },
      );
    }

    await advancePointer(workItemKey, decision.contract.version, hash, now);
    return { ...decision, stored: true };
  };

  const cached: ContractRepository['cached'] = async (workItemKey, markers, readOptions = {}) => {
    const key = requireWorkItemKey(workItemKey, 'read');
    const nowMs = nowMsOf(readOptions.now, clock);

    const pointer = await readDocument<MarkerPointer>(
      client,
      ENTITY,
      markerKey(key, markerDigest(markers)),
      nowMs,
    );
    const hash = pointer.payload?.contentHash;
    if (typeof hash !== 'string' || hash.length === 0) return null;

    const entry = await readDocument<CacheEntry>(client, ENTITY, cacheKey(key, hash), nowMs);
    const version = entry.payload?.version;
    if (typeof version !== 'number' || !Number.isInteger(version) || version <= 0) return null;

    const stored = await readVersion(key, version);
    // A cache entry that points at content the version store does not confirm is a miss, not a
    // best guess: the contract a Verdict cites has to be the one that was actually stored.
    if (stored === null || stored.contentHash !== hash || !stored.hashVerified) return null;
    return stored;
  };

  const cache: ContractRepository['cache'] = async (contract, markers, writeOptions = {}) => {
    const workItemKey = requireWorkItemKey(contract?.workItemKey, 'write');
    const now = writeOptions.now ?? clock();
    const hash = contentHash(contract);
    const digest = markerDigest(markers);

    await writeDocument<CacheEntry>(
      client,
      ENTITY,
      cacheKey(workItemKey, hash),
      { version: contract.version, contentHash: hash, markers: markers ?? {} },
      { storedAt: now, ttlMs: cacheTtlMs },
    );
    await writeDocument<MarkerPointer>(
      client,
      ENTITY,
      markerKey(workItemKey, digest),
      { contentHash: hash, version: contract.version },
      { storedAt: now, ttlMs: cacheTtlMs },
    );
  };

  const invalidate: ContractRepository['invalidate'] = async (workItemKey, markers) => {
    const key = requireWorkItemKey(workItemKey, 'delete');
    const digest = markerDigest(markers);
    const pointer = await readDocument<MarkerPointer>(client, ENTITY, markerKey(key, digest));
    const hash = pointer.payload?.contentHash;

    await deleteDocument(client, ENTITY, markerKey(key, digest));
    if (typeof hash === 'string' && hash.length > 0) {
      await deleteDocument(client, ENTITY, cacheKey(key, hash));
    }
  };

  return {
    latest,
    get: async (workItemKey, version) =>
      readVersion(requireWorkItemKey(workItemKey, 'read'), version),
    versions: async (workItemKey) => scanVersions(requireWorkItemKey(workItemKey, 'read')),
    save,
    cached,
    cache,
    invalidate,
  };
};
