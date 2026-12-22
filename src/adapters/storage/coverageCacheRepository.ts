/**
 * The Criteria_Coverage dedup cache over KVS (Req 6.6, 22.3).
 *
 * `createCriteriaCoverageComponent` looks an assessment up in a {@link CoverageCache} *before* it
 * resolves a provider, and therefore before the spend guard is consulted at all: a repeat check of
 * the same contract against the same change costs $0 and makes no LLM call. The core defines the
 * key — `(contractHash, changeSetHash, provider, model)`, flattened by `coverageCacheKey` — and
 * ships a process-local implementation for tests and the harness. This module is the one that
 * survives a Forge invocation, which is what makes the dedup worth anything in production.
 *
 * ```
 * coverage:<digest>      one cached assessment; digest = sha256 of the core's flat cache key
 * ```
 *
 * ## Why the key is hashed
 *
 * The core's flat key is `<contractHash>::<changeSetHash>::<provider>::<model>`. `:` is legal in a
 * KVS key but it is also this directory's segment separator, so the flat key cannot be passed
 * through as a segment without giving a contract hash the ability to address another namespace.
 * Hashing it sidesteps that entirely and bounds the key length at 64 characters whatever the model
 * id looks like. The digest is a pure function of the core's key, so two requests that the core
 * says are the same request land on the same KVS key — which is the only property the dedup needs.
 *
 * ## A cache may lose an entry; it may not invent one
 *
 * Both directions of failure are safe here, but for different reasons, and they are handled
 * differently:
 *
 * - **An unreadable stored entry reads as a miss**, not as a `MALFORMED` fault. This is the one
 *   place in this directory that does not report malformed storage, and the reason is that for a
 *   cache there is nothing to guess at: "I cannot read what was cached" and "nothing was cached"
 *   are the same answer, and the consequence of either is one provider call. Every other
 *   repository here holds data that has no other copy.
 * - **An entry is projected before it is stored.** Assessments are reduced to `{criterionId:
 *   Assessment}` with the judgement checked against its enum members, the provider against
 *   {@link COVERAGE_PROVIDER_KINDS}, and reason codes against {@link REASON_CODES}. There is no
 *   free-text field in a {@link CoverageCacheEntry} at all, and the projection is what keeps it
 *   that way: an entry that arrived carrying criterion *text*, a diff, or a prompt cannot get any
 *   of it into storage (Req 22.3, 22.5). An entry that projects to no assessments is not written,
 *   because serving it back would claim an assessment that says nothing.
 *
 * The TTL is {@link DEFAULT_COVERAGE_CACHE_TTL_MS}, taken from `defaultConfiguration()` rather
 * than written as a literal so the two cannot drift apart. Expiry is hygiene rather than
 * correctness: the key pins the contract hash, the change hash, the provider, and the model, so a
 * surviving entry cannot be *wrong* — it can only be for a check nobody will run again.
 */

import { defaultConfiguration } from '../../core/config';
import { sha256Hex } from '../../core/contractHash';
import {
  coverageCacheKey,
  type CoverageCache,
  type CoverageCacheEntry,
  type CoverageCacheKey,
} from '../../core/coverage/criteriaCoverage';
import {
  ASSESSMENTS,
  COVERAGE_PROVIDER_KINDS,
  REASON_CODES,
  type Assessment,
  type CoverageProviderKind,
  type ReasonCode,
} from '../../core/types';

import {
  deleteDocument,
  kvsKey,
  nowMsOf,
  readDocument,
  systemInstant,
  writeDocument,
  type InstantSource,
  type RepositoryKvsClient,
} from './kvsRepository';

/* -------------------------------------------------------------------------- */
/* Namespace and TTL                                                          */
/* -------------------------------------------------------------------------- */

/** Cached coverage assessments. */
export const COVERAGE_CACHE_NAMESPACE = 'coverage';

const ENTITY = 'Criteria_Coverage';

/**
 * How long a cached assessment is kept: one day, read from `defaultConfiguration()`'s
 * `llmRateCacheTtlMs` so the app's two day-scale caches cannot drift apart.
 */
export const DEFAULT_COVERAGE_CACHE_TTL_MS = defaultConfiguration().llmRateCacheTtlMs;

/* -------------------------------------------------------------------------- */
/* Keys                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The KVS key for one coverage cache key: `coverage:<sha256(flat key)>`.
 *
 * See the module header for why the core's flat key is hashed rather than split into segments.
 */
export const coverageCacheKvsKey = (key: string): string =>
  kvsKey(COVERAGE_CACHE_NAMESPACE, [sha256Hex(typeof key === 'string' ? key : '')]);

/* -------------------------------------------------------------------------- */
/* Projection                                                                 */
/* -------------------------------------------------------------------------- */

const member = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : null;

/**
 * Per-criterion judgements reduced to the declared shape: a map from criterion id to a member of
 * {@link ASSESSMENTS}. An entry whose judgement is not one of the three is dropped, which the
 * component then sees as a shape mismatch for that criterion and treats as a miss.
 */
const projectAssessments = (value: unknown): Record<string, Assessment> => {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  const projected: Record<string, Assessment> = {};

  for (const id of Object.keys(source).sort()) {
    const assessment = member<Assessment>(source[id], ASSESSMENTS);
    if (id.length > 0 && assessment !== null) projected[id] = assessment;
  }
  return projected;
};

/**
 * A cache entry as it will be persisted: assessments, provider, model, and reason codes, with
 * nothing else carried through (Req 22.3).
 *
 * Returns null when the entry says nothing useful — no assessments, or no recognizable provider.
 * Storing such an entry would turn a cache hit into an assertion that the criteria were assessed
 * when they were not.
 */
export const projectCoverageEntry = (entry: CoverageCacheEntry): CoverageCacheEntry | null => {
  const source = (entry ?? {}) as unknown as Record<string, unknown>;

  const assessments = projectAssessments(source.assessments);
  const provider = member<CoverageProviderKind>(source.provider, COVERAGE_PROVIDER_KINDS);
  if (Object.keys(assessments).length === 0 || provider === null) return null;

  const model = typeof source.model === 'string' ? source.model.trim() : '';
  const reasonCodes = (Array.isArray(source.reasonCodes) ? source.reasonCodes : []).flatMap(
    (code) => {
      const reason = member<ReasonCode>(code, REASON_CODES);
      return reason === null ? [] : [reason];
    },
  );

  return {
    assessments,
    provider,
    ...(model === '' ? {} : { model }),
    ...(reasonCodes.length === 0 ? {} : { reasonCodes }),
  };
};

/* -------------------------------------------------------------------------- */
/* The repository                                                             */
/* -------------------------------------------------------------------------- */

/** The {@link CoverageCache} plus the key helper a caller needs to build a lookup (Req 6.6). */
export interface CoverageCacheRepository extends CoverageCache {
  get(key: string): Promise<CoverageCacheEntry | null>;
  set(key: string, entry: CoverageCacheEntry): Promise<void>;
  /** The core's flat cache key for these four parts, as `coverageCacheKey` computes it. */
  keyFor(parts: CoverageCacheKey): string;
  /** Drop one cached assessment. */
  invalidate(key: string): Promise<void>;
}

export interface CoverageCacheRepositoryOptions {
  readonly client: RepositoryKvsClient;
  /** Defaults to {@link DEFAULT_COVERAGE_CACHE_TTL_MS}. */
  readonly ttlMs?: number;
  /** Defaults to the wall clock. Injectable so the harness and tests can pin instants. */
  readonly now?: InstantSource;
}

/** Build the coverage dedup cache over KVS (Req 6.6, 22.3). */
export const createCoverageCacheRepository = (
  options: CoverageCacheRepositoryOptions,
): CoverageCacheRepository => {
  const client = options.client;
  const clock = options.now ?? systemInstant;
  const ttlMs =
    typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : DEFAULT_COVERAGE_CACHE_TTL_MS;

  return {
    get: async (key) => {
      const document = await readDocument<CoverageCacheEntry>(
        client,
        ENTITY,
        coverageCacheKvsKey(key),
        // The envelope's own expiry is authoritative: KVS eviction is eventual and second-grained,
        // so an entry past its TTL must read as a miss while its key is still there.
        nowMsOf(undefined, clock),
      );
      if (document.payload == null) return null;
      // A miss, not a fault. See the module header: for a cache, unreadable and absent are the
      // same answer, and the cost of either is one provider call.
      return projectCoverageEntry(document.payload);
    },

    set: async (key, entry) => {
      const projected = projectCoverageEntry(entry);
      if (projected === null) return;

      await writeDocument<CoverageCacheEntry>(
        client,
        ENTITY,
        coverageCacheKvsKey(key),
        projected,
        { storedAt: clock(), ttlMs },
      );
    },

    keyFor: (parts) => coverageCacheKey(parts),

    invalidate: async (key) => deleteDocument(client, ENTITY, coverageCacheKvsKey(key)),
  };
};
