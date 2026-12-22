/**
 * Persistence for the Drift_Configuration, Policy_Rules, Protected_Areas, and the registered
 * agent accounts (Req 9.4, 9.6, 10.2, 10.3, 22.3).
 *
 * The configuration is the only stored thing in the app that *decides* rather than records:
 * thresholds, weights, budgets, and the calibration minimum are read on the path that produces a
 * Verdict, and a Verdict cites the `configVersion` that was in force so that replay can re-derive
 * it (Req 9.5, 18.5). Two consequences shape this module.
 *
 * **Versions are immutable, like contracts and records.** A configuration version is written once,
 * with a conditional put, under `config:<version>`. There is no update and no delete for a
 * version; an admin edit mints the next one. If a stored version could be rewritten, every Verdict
 * that cites it would become unreplayable, because replay would score against a configuration
 * that is not the one that ran.
 *
 * **A stored configuration is never trusted on sight.** Every read runs the stored document
 * through `validateConfiguration` for the current environment, and a version that fails is
 * *reported* — in {@link ConfigurationInForce.rejected}, or as `undefined` from
 * {@link ConfigRepository.resolver} — never handed to a caller. This is Req 9.3 applied to the
 * read side: the rule that "a rejected update leaves the stored configuration as it was" is worth
 * nothing if a configuration that became invalid later (a field dropped by a bad migration, or
 * `STUB` coverage surviving a promotion to production) is then used anyway. {@link
 * ConfigRepository.current} walks back from the newest version to the newest *valid* one and falls
 * back to `defaultConfiguration()`, reporting everything it skipped.
 *
 * ```
 * config:<version>        the immutable configuration version document
 * config:latest           pointer: { version }
 * policy:<digest>         one Policy_Rule, keyed by the digest of its admin-authored id
 * protected:areas         the admin-defined Protected_Areas
 * ```
 *
 * The registered agent accounts are not a fourth key. `registeredAgentAccountIds` is a
 * `DriftConfiguration` field, so it is already versioned, already validated, and already cited by
 * the Verdicts whose Authorship_Type it decided (Req 4.3). {@link ConfigRepository.registeredAgents}
 * reads it from the version in force, and {@link ConfigRepository.setRegisteredAgents} changes it
 * through `applyConfigUpdate` like any other field — which is what keeps "who counts as an agent"
 * auditable instead of being a side table that no Verdict points at.
 *
 * ## Why Policy_Rules are keyed by a digest
 *
 * A rule id is admin-authored free text. It cannot be a key segment: `:` would splice the rule
 * into another namespace, and `/` is outside the KVS charset entirely. Rejecting any id that is
 * not already a clean segment would make a perfectly reasonable id like `api/*-deny` unstorable,
 * so the key is `sha256(id)` and the id itself lives in the value, where no character is special.
 * The digest is a pure function of the id, so `get` recomputes it rather than needing an index.
 *
 * Policy_Rules and Protected_Areas are mutable working state, not history: an admin adds, edits,
 * and removes them, and the audit trail of *that* is a `CONFIG_CHANGE` Decision_Record. So unlike
 * configuration versions they are written with an overwriting put and can be deleted.
 *
 * ## Failing closed
 *
 * A malformed Protected_Areas document is reported, not read as "nothing is protected". The
 * difference matters: an empty list would silently retire the protected-area override (Req 10.2)
 * and the implicit globs in `src/core/policy` would be all that is left. The same reasoning
 * applies to a Policy_Rule that will not parse — it comes back in
 * {@link PolicyRuleRead.rejected} rather than being dropped, because a `DENY` rule that quietly
 * disappears is indistinguishable from one that was never written.
 */

import {
  applyConfigUpdate,
  defaultConfiguration,
  validateConfiguration,
  validatePolicyRule,
  type ConfigValidationError,
  type SubmittedConfiguration,
} from '../../core/config';
import { sha256Hex } from '../../core/contractHash';
import {
  POLICY_RULE_ACTIONS,
  type AccountId,
  type DriftConfiguration,
  type Environment,
  type PolicyRule,
  type PolicyRuleAction,
  type PolicyScope,
  type ProtectedArea,
} from '../../core/types';

import {
  KvsRepositoryError,
  deleteDocument,
  kvsKey,
  kvsPrefix,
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

/** Immutable configuration versions and the latest pointer. */
export const CONFIG_NAMESPACE = 'config';
/** One Policy_Rule per key, keyed by the digest of its id. */
export const POLICY_NAMESPACE = 'policy';
/** The single Protected_Areas document. */
export const PROTECTED_NAMESPACE = 'protected';
/** The reserved final segment of the latest pointer; not a version number, so it cannot collide. */
export const LATEST_SEGMENT = 'latest';
/** The reserved segment the one Protected_Areas document lives under. */
export const AREAS_SEGMENT = 'areas';

const ENTITY = 'Drift_Configuration';
const POLICY_ENTITY = 'Policy_Rule';
const PROTECTED_ENTITY = 'Protected_Area';

/**
 * How many versions back {@link ConfigRepository.current} will walk looking for one that
 * validates.
 *
 * Bounded because the walk is one read per version on a user-facing path. A run of ten
 * consecutive invalid versions is not a configuration problem this repository can read its way
 * out of — it falls back to `defaultConfiguration()` and reports every version it rejected, which
 * is the answer an operator can act on.
 */
export const MAX_CONFIG_LOOKBACK = 10;

/* -------------------------------------------------------------------------- */
/* Stored shapes                                                              */
/* -------------------------------------------------------------------------- */

/** The immutable version document. */
interface ConfigDocument {
  readonly configuration: DriftConfiguration;
}

/** The latest pointer; a cache over the version keys, never the authority. */
interface LatestPointer {
  readonly version: number;
}

/** One stored Policy_Rule. */
interface PolicyDocument {
  readonly rule: PolicyRule;
}

/** The stored Protected_Areas. */
interface ProtectedDocument {
  readonly globs: string[];
}

/* -------------------------------------------------------------------------- */
/* Public shapes                                                              */
/* -------------------------------------------------------------------------- */

/** A stored configuration version that did not validate, and why. */
export interface RejectedConfiguration {
  readonly version: number;
  readonly errors: readonly ConfigValidationError[];
}

/**
 * The configuration a caller should use, and what was skipped to get there.
 *
 * `configuration` has always passed `validateConfiguration` for the environment it was asked
 * about. `rejected` is non-empty when a newer stored version failed — that is a fault an operator
 * needs to see on the admin page, and it is reported here rather than thrown because the app must
 * keep deciding on the last valid configuration (Req 9.3).
 */
export interface ConfigurationInForce {
  readonly configuration: DriftConfiguration;
  /** True when `configuration` came from storage, false when it is `defaultConfiguration()`. */
  readonly stored: boolean;
  /** Newest first. Every entry is a version that exists in storage and was *not* used. */
  readonly rejected: readonly RejectedConfiguration[];
}

/** One stored version, with its validation verdict reported rather than applied. */
export interface StoredConfiguration {
  readonly configuration: DriftConfiguration;
  readonly version: number;
  /** True exactly when `errors` is empty. */
  readonly valid: boolean;
  readonly errors: readonly ConfigValidationError[];
}

/** What {@link ConfigRepository.update} did (Req 9.3, 9.4). */
export interface ConfigUpdateOutcome {
  /** True when a new version was validated and stored. */
  readonly accepted: boolean;
  /** The version now in force: the new one, or the unchanged previous one on rejection. */
  readonly configuration: DriftConfiguration;
  /** Empty exactly when `accepted` is true. */
  readonly errors: readonly ConfigValidationError[];
  /** True when this call wrote the document; false for a rejected or already-identical update. */
  readonly stored: boolean;
}

/** A stored Policy_Rule that could not be read, and why. */
export interface RejectedPolicyRule {
  /** The id as stored, when it was readable at all; `null` when even that was not. */
  readonly id: string | null;
  readonly errors: readonly ConfigValidationError[];
}

/**
 * The stored Policy_Rules, plus the ones that would not parse.
 *
 * `rules` is what `matchPolicyRules` consumes. `rejected` exists so a caller can fail closed: a
 * `DENY` rule that will not parse must not look like a rule that was never written (Req 10.3).
 */
export interface PolicyRuleRead {
  readonly rules: PolicyRule[];
  readonly rejected: readonly RejectedPolicyRule[];
}

/** What {@link ConfigRepository.putPolicyRule} did (Req 9.3, 10.3). */
export interface PolicyRuleWriteOutcome {
  readonly accepted: boolean;
  /** The projected rule as stored, or null when it was rejected. */
  readonly rule: PolicyRule | null;
  readonly errors: readonly ConfigValidationError[];
}

/** Storage for the configuration and the admin-authored policy state. */
export interface ConfigRepository {
  /**
   * The newest stored version that validates for `environment`, or `defaultConfiguration()` when
   * none does — with every version it skipped reported (Req 9.3, 9.6).
   */
  current(environment: Environment): Promise<ConfigurationInForce>;
  /** One stored version with its validation verdict, or null when it was never stored. */
  get(version: number, environment: Environment): Promise<StoredConfiguration | null>;
  /** Every stored version number, ascending. */
  versions(): Promise<number[]>;
  /**
   * Store `defaultConfiguration()` as version 1 when the installation has none (Req 9.6).
   * Idempotent, and safe against two concurrent installs: the write is conditional.
   */
  install(environment: Environment, options?: { readonly now?: string }): Promise<ConfigurationInForce>;
  /**
   * Validate `submitted` as the successor of the version in force and store it when it passes
   * (Req 9.3, 9.4). A rejected submission writes nothing.
   */
  update(
    submitted: SubmittedConfiguration,
    editor: AccountId,
    environment: Environment,
    options?: { readonly now?: string },
  ): Promise<ConfigUpdateOutcome>;
  /** Replace the registered agent accounts, as a normal versioned configuration edit (Req 4.3). */
  setRegisteredAgents(
    accountIds: readonly AccountId[],
    editor: AccountId,
    environment: Environment,
    options?: { readonly now?: string },
  ): Promise<ConfigUpdateOutcome>;
  /** The registered agent accounts from the version in force (Req 4.3). */
  registeredAgents(environment: Environment): Promise<AccountId[]>;
  /**
   * A synchronous version resolver for `replayDecisions` (Req 18.5). Versions that are absent or
   * that fail validation resolve to `undefined`, which replay reports as `CONFIG_UNAVAILABLE`
   * rather than scoring against a configuration it cannot trust.
   */
  resolver(
    versions: readonly number[],
    environment: Environment,
  ): Promise<(version: number) => DriftConfiguration | undefined>;
  /** Every stored Policy_Rule, by id, plus the ones that would not parse (Req 10.3). */
  policyRules(): Promise<PolicyRuleRead>;
  /** Validate and store one Policy_Rule, replacing any rule with the same id (Req 9.3, 10.3). */
  putPolicyRule(rule: PolicyRule, options?: { readonly now?: string }): Promise<PolicyRuleWriteOutcome>;
  /** Remove one Policy_Rule. Removing an absent rule is not an error. */
  deletePolicyRule(id: string): Promise<void>;
  /** The admin-defined Protected_Areas (Req 10.2). */
  protectedAreas(): Promise<ProtectedArea>;
  /** Replace the admin-defined Protected_Areas (Req 10.2). */
  setProtectedAreas(areas: ProtectedArea, options?: { readonly now?: string }): Promise<ProtectedArea>;
}

export interface ConfigRepositoryOptions {
  readonly client: RepositoryKvsClient;
  /** Defaults to the wall clock. Injectable so the harness and tests can pin instants. */
  readonly now?: InstantSource;
  /** Defaults to {@link MAX_CONFIG_LOOKBACK}. */
  readonly maxLookback?: number;
  /** Max pages a version or rule scan walks. */
  readonly maxScanPages?: number;
}

/* -------------------------------------------------------------------------- */
/* Keys                                                                       */
/* -------------------------------------------------------------------------- */

/** A positive integer version as a key segment. */
const versionSegment = (version: number, operation: KvsRepositoryOperation): string => {
  if (!Number.isInteger(version) || version <= 0) {
    throw new KvsRepositoryError(
      ENTITY,
      operation,
      'INVALID_KEY',
      'version must be a positive integer',
    );
  }
  return String(version);
};

const versionKey = (version: number, operation: KvsRepositoryOperation): string =>
  kvsKey(CONFIG_NAMESPACE, [versionSegment(version, operation)]);

const latestKey = (): string => kvsKey(CONFIG_NAMESPACE, [LATEST_SEGMENT]);

/**
 * The digest an admin-authored rule id is keyed by. See the module header: a rule id is free text,
 * and hashing it is what lets any id be stored without letting any id address another namespace.
 */
export const policyRuleDigest = (id: unknown): string =>
  sha256Hex(typeof id === 'string' ? id.trim() : '');

const policyKey = (id: string): string => kvsKey(POLICY_NAMESPACE, [policyRuleDigest(id)]);

const protectedKey = (): string => kvsKey(PROTECTED_NAMESPACE, [AREAS_SEGMENT]);

/* -------------------------------------------------------------------------- */
/* Projection                                                                 */
/* -------------------------------------------------------------------------- */

const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * JSON with object keys sorted at every depth, for comparing two configurations by content.
 *
 * Plain `JSON.stringify` would make the comparison depend on the key order of the object the admin
 * form happened to build, so a retried identical submission could look like a divergent one and be
 * reported as a conflict. Only used for equality; nothing is stored in this form.
 */
const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value != null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};

/** The defaults a legacy version is read with; equal to `defaultConfiguration()` (Req 24.6, 24.7). */
const LEGACY_GATE_UNSCORED_POLICY = 'FAIL' as const;
const LEGACY_GATE_STALE_VERDICT_CHECK = true;

/**
 * Legacy read normalization for the Transition_Gate fields (Req 24.6, 24.7, 24.15).
 *
 * Versions stored before the gate fields existed carry neither `gateUnscoredPolicy` nor
 * `gateStaleVerdictCheck`. Strict validation rejects a missing field, which would make every such
 * version unreadable and silently reset the installation to defaults. On the READ path only, an
 * *absent* (`undefined`) field is filled with the default the gate would have applied anyway
 * (`'FAIL'`, `true`) so the version validates.
 *
 * Deliberately narrow:
 * - Only `undefined` is filled. A present-but-invalid value (`null`, `'MAYBE'`, `"true"`) is left
 *   alone and still rejected by `validateConfiguration`.
 * - It is applied in memory to the object a read returns. Nothing is written back: the stored
 *   version document stays byte-for-byte as it was, so versions remain immutable and append-only,
 *   and `storeVersion`'s collision check compares raw stored bytes (see `readStoredVersion`).
 * - The submitted/admin path (`update`, `applyConfigUpdate`, `validateConfiguration`) never calls
 *   this, so a submission missing a gate field is still rejected.
 * - Replay is unaffected: the defaults equal the behaviour in force when the version was written
 *   (there was no gate then), and the same normalization yields the same configuration on every
 *   read. Config versions have no content hash; the version number is the identity a Verdict
 *   cites, and it is unchanged. The next edit builds on the normalized baseline, so the new
 *   version is stored with explicit gate fields.
 */
const normalizeLegacyGate = (configuration: DriftConfiguration): DriftConfiguration => {
  const partial = configuration as Partial<DriftConfiguration>;
  if (partial.gateUnscoredPolicy !== undefined && partial.gateStaleVerdictCheck !== undefined) {
    return configuration;
  }
  return {
    ...configuration,
    // `=== undefined`, not `??`: an explicit `null` is a present-but-invalid value and must stay.
    gateUnscoredPolicy:
      partial.gateUnscoredPolicy === undefined
        ? LEGACY_GATE_UNSCORED_POLICY
        : partial.gateUnscoredPolicy,
    gateStaleVerdictCheck:
      partial.gateStaleVerdictCheck === undefined
        ? LEGACY_GATE_STALE_VERDICT_CHECK
        : partial.gateStaleVerdictCheck,
  };
};

/**
 * A Policy_Rule as it will be persisted: declared fields only, with the action checked against
 * its members and an empty scope dropped rather than stored as `{}` (Req 22.3).
 */
const projectPolicyRule = (rule: PolicyRule): PolicyRule => {
  const source = (rule ?? {}) as unknown as Record<string, unknown>;
  const scope = source.scope as PolicyScope | null | undefined;
  const projectKey = trimmed(scope?.projectKey);
  const authorshipType = scope?.authorshipType;

  const narrowed: PolicyScope = {
    ...(projectKey === '' ? {} : { projectKey }),
    ...(authorshipType === undefined ? {} : { authorshipType }),
  };

  return {
    id: trimmed(source.id),
    pattern: typeof source.pattern === 'string' ? source.pattern : '',
    action: (POLICY_RULE_ACTIONS as readonly string[]).includes(source.action as string)
      ? (source.action as PolicyRuleAction)
      : ('DENY' as PolicyRuleAction),
    ...(Object.keys(narrowed).length === 0 ? {} : { scope: narrowed }),
  };
};

/**
 * Protected_Area globs as they will be persisted: trimmed, de-duplicated, and sorted.
 *
 * Sorting is for the admin page's benefit only — `matchProtectedAreas` is order-independent — but
 * a stable stored order means two edits that change nothing produce an identical document.
 */
const projectGlobs = (globs: unknown): string[] => {
  const list = Array.isArray(globs) ? globs : [];
  return [...new Set(list.map(trimmed).filter((glob) => glob !== ''))].sort();
};

/* -------------------------------------------------------------------------- */
/* The repository                                                             */
/* -------------------------------------------------------------------------- */

/** Build the configuration repository (Req 9.4, 9.6, 10.2, 10.3, 22.3). */
export const createConfigRepository = (options: ConfigRepositoryOptions): ConfigRepository => {
  const client = options.client;
  const clock = options.now ?? systemInstant;
  const maxLookback = Math.max(
    1,
    Math.trunc(
      typeof options.maxLookback === 'number' && Number.isFinite(options.maxLookback)
        ? options.maxLookback
        : MAX_CONFIG_LOOKBACK,
    ),
  );
  const maxScanPages = options.maxScanPages;

  /**
   * One stored version exactly as persisted (plus the authoritative version number). No legacy
   * normalization: the write path's collision check compares against these bytes.
   */
  const readStoredVersion = async (version: number): Promise<DriftConfiguration | null> => {
    const read = await readDocument<ConfigDocument>(client, ENTITY, versionKey(version, 'read'));
    const configuration = read.payload?.configuration;
    if (configuration == null || typeof configuration !== 'object') return null;
    // The version number on the key is authoritative: a document whose body disagrees with the key
    // it is stored under would make `configVersion` on a Verdict point at the wrong content.
    return { ...configuration, version };
  };

  /**
   * One stored version as the decision, admin-display, and replay read paths see it: the stored
   * document with {@link normalizeLegacyGate} applied in memory.
   */
  const readVersion = async (version: number): Promise<DriftConfiguration | null> => {
    const stored = await readStoredVersion(version);
    return stored === null ? null : normalizeLegacyGate(stored);
  };

  /** Every stored version number, ascending, read by scan. */
  const scanVersions = async (): Promise<number[]> => {
    const prefix = kvsPrefix(CONFIG_NAMESPACE, []);
    const entries = await scanDocuments<ConfigDocument>(client, ENTITY, prefix, {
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
   * The scan fallback is what keeps the pointer a cache. A lost pointer must not read as "this
   * installation has no configuration", because that reading would mint a second version 1
   * alongside an existing lineage and leave two different configurations claiming the same
   * `configVersion`.
   */
  const latestVersionNumber = async (): Promise<number | null> => {
    const pointer = await readDocument<LatestPointer>(client, ENTITY, latestKey());
    const pointed = pointer.payload?.version;
    if (typeof pointed === 'number' && Number.isInteger(pointed) && pointed > 0) return pointed;

    const versions = await scanVersions();
    return versions.length === 0 ? null : (versions[versions.length - 1] as number);
  };

  /** Move the pointer forward. Never backward: an older edit must not unwind the lineage. */
  const advancePointer = async (version: number, now: string): Promise<void> => {
    const current = await readDocument<LatestPointer>(client, ENTITY, latestKey());
    const pointed = current.payload?.version;
    if (typeof pointed === 'number' && pointed >= version) return;
    await writeDocument<LatestPointer>(client, ENTITY, latestKey(), { version }, { storedAt: now });
  };

  const currentInForce = async (environment: Environment): Promise<ConfigurationInForce> => {
    const newest = await latestVersionNumber();
    const rejected: RejectedConfiguration[] = [];

    for (let version = newest ?? 0; version > 0 && newest !== null; version -= 1) {
      if (newest - version >= maxLookback) break;

      const configuration = await readVersion(version);
      if (configuration === null) continue;

      const errors = validateConfiguration(configuration, environment);
      if (errors.length === 0) {
        return { configuration, stored: true, rejected };
      }
      // Reported, never used. A version that no longer validates — a field lost to a bad
      // migration, or `STUB` coverage surviving a promotion to production — must not decide a
      // Verdict just because it is the newest thing in storage (Req 9.3).
      rejected.push({ version, errors });
    }

    return { configuration: defaultConfiguration(), stored: false, rejected };
  };

  /** Write one version document conditionally, reporting a divergent collision as a conflict. */
  const storeVersion = async (
    configuration: DriftConfiguration,
    now: string,
  ): Promise<boolean> => {
    const outcome = await writeDocument<ConfigDocument>(
      client,
      ENTITY,
      versionKey(configuration.version, 'write'),
      { configuration },
      { storedAt: now, failIfExists: true },
    );

    if (outcome === 'EXISTS') {
      // Another admin's edit landed on this version number first. An identical submission is
      // simply already done; a different one must re-apply against the new version in force,
      // because overwriting would rewrite the configuration a stored Verdict cites (Req 9.5).
      // Raw read: a legacy document (no gate fields) is *not* identical to a submission that
      // carries them, even at the default values, because the stored bytes differ.
      const existing = await readStoredVersion(configuration.version);
      if (existing !== null && stableJson(existing) === stableJson(configuration)) {
        await advancePointer(configuration.version, now);
        return false;
      }

      throw new KvsRepositoryError(
        ENTITY,
        'write',
        'CONFLICT',
        'a different configuration is already stored at this version; re-apply against the version now in force',
        { version: configuration.version },
      );
    }

    await advancePointer(configuration.version, now);
    return true;
  };

  /**
   * Make sure version 1 exists before an edit is counted off it.
   *
   * Without this, the first edit on a fresh installation would be stored as version 2 — the
   * successor of the in-memory default — and nothing would answer for version 1, so every Verdict
   * decided before that edit would replay as `CONFIG_UNAVAILABLE`. Storing the default first keeps
   * the lineage `applyConfigUpdate` produces contiguous in storage (Req 9.4, 9.6).
   */
  const ensureBaseline = async (
    environment: Environment,
    now: string,
  ): Promise<ConfigurationInForce> => {
    const inForce = await currentInForce(environment);
    if (inForce.stored) return inForce;

    const baseline = inForce.configuration;
    const errors = validateConfiguration(baseline, environment);
    if (errors.length > 0) {
      // The install-time default failing its own validation is a defect in `defaultConfiguration`,
      // not something to store and discover later on the decision path.
      throw new KvsRepositoryError(
        ENTITY,
        'write',
        'MALFORMED',
        'the default configuration does not validate for this environment',
        { environment, fields: errors.map((error) => error.field) },
      );
    }

    await storeVersion(baseline, now);
    return { configuration: baseline, stored: true, rejected: inForce.rejected };
  };

  const update: ConfigRepository['update'] = async (
    submitted,
    editor,
    environment,
    updateOptions = {},
  ) => {
    const now = updateOptions.now ?? clock();
    const baseline = await ensureBaseline(environment, now);
    const result = applyConfigUpdate(baseline.configuration, submitted, editor, environment);

    if (!result.accepted) {
      // Nothing is written. The last valid version stays in force, which is the whole of Req 9.3.
      return {
        accepted: false,
        configuration: result.configuration,
        errors: result.errors,
        stored: false,
      };
    }

    const stored = await storeVersion(result.configuration, now);
    return { accepted: true, configuration: result.configuration, errors: [], stored };
  };

  const registeredAgents = async (environment: Environment): Promise<AccountId[]> => {
    const inForce = await currentInForce(environment);
    const ids = inForce.configuration.registeredAgentAccountIds;
    return Array.isArray(ids) ? [...new Set(ids.map(trimmed).filter((id) => id !== ''))].sort() : [];
  };

  const policyRules = async (): Promise<PolicyRuleRead> => {
    const prefix = kvsPrefix(POLICY_NAMESPACE, []);
    const entries = await scanDocuments<PolicyDocument>(client, POLICY_ENTITY, prefix, {
      ...(maxScanPages === undefined ? {} : { maxPages: maxScanPages }),
    });

    const rules: PolicyRule[] = [];
    const rejected: RejectedPolicyRule[] = [];

    for (const entry of entries) {
      const stored = entry.payload?.rule;
      if (stored == null || typeof stored !== 'object') {
        rejected.push({ id: null, errors: [{ field: 'rule', message: 'stored rule is unreadable' }] });
        continue;
      }

      const rule = projectPolicyRule(stored);
      const errors = validatePolicyRule(rule);
      if (errors.length > 0) {
        // Surfaced rather than skipped: a DENY rule that quietly vanished would look exactly like
        // a rule that was never authored, and the caller needs to be able to fail closed.
        rejected.push({ id: rule.id === '' ? null : rule.id, errors });
        continue;
      }
      rules.push(rule);
    }

    rules.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    return { rules, rejected };
  };

  const putPolicyRule: ConfigRepository['putPolicyRule'] = async (rule, writeOptions = {}) => {
    const projected = projectPolicyRule(rule);
    const errors = validatePolicyRule(projected);
    if (errors.length > 0) {
      return { accepted: false, rule: null, errors };
    }

    await writeDocument<PolicyDocument>(
      client,
      POLICY_ENTITY,
      policyKey(projected.id),
      { rule: projected },
      { storedAt: writeOptions.now ?? clock() },
    );
    return { accepted: true, rule: projected, errors: [] };
  };

  const protectedAreas = async (): Promise<ProtectedArea> => {
    const read = await readDocument<ProtectedDocument>(client, PROTECTED_ENTITY, protectedKey());
    if (read.payload == null) return { globs: [] };

    const globs = read.payload.globs;
    if (!Array.isArray(globs)) {
      // Not read as "nothing is protected": an empty list would retire the protected-area
      // override, which is a fail-open (Req 10.2). The caller is told instead.
      throw new KvsRepositoryError(
        PROTECTED_ENTITY,
        'read',
        'MALFORMED',
        'stored Protected_Areas document does not hold a glob list',
      );
    }
    return { globs: projectGlobs(globs) };
  };

  return {
    current: currentInForce,
    get: async (version, environment) => {
      const configuration = await readVersion(version);
      if (configuration === null) return null;
      const errors = validateConfiguration(configuration, environment);
      return { configuration, version, valid: errors.length === 0, errors };
    },
    versions: scanVersions,
    install: (environment, installOptions = {}) =>
      ensureBaseline(environment, installOptions.now ?? clock()),
    update,
    setRegisteredAgents: async (accountIds, editor, environment, writeOptions = {}) => {
      const now = writeOptions.now ?? clock();
      const baseline = await ensureBaseline(environment, now);
      const ids = Array.isArray(accountIds) ? accountIds.map(trimmed) : [];
      return update(
        { ...baseline.configuration, registeredAgentAccountIds: ids },
        editor,
        environment,
        { now },
      );
    },
    registeredAgents,
    resolver: async (versions, environment) => {
      const resolved = new Map<number, DriftConfiguration>();
      const wanted = [...new Set((Array.isArray(versions) ? versions : []).map(Math.trunc))];

      for (const version of wanted) {
        if (!Number.isInteger(version) || version <= 0) continue;
        const configuration = await readVersion(version);
        if (configuration === null) continue;
        // A version that no longer validates resolves to `undefined`, so replay reports
        // CONFIG_UNAVAILABLE rather than re-deriving a Verdict from a configuration this
        // repository would refuse to hand to the decision path (Req 9.3, 18.5).
        if (validateConfiguration(configuration, environment).length > 0) continue;
        resolved.set(version, configuration);
      }

      return (version: number) => resolved.get(Math.trunc(version));
    },
    policyRules,
    putPolicyRule,
    deletePolicyRule: async (id) => deleteDocument(client, POLICY_ENTITY, policyKey(id)),
    protectedAreas,
    setProtectedAreas: async (areas, writeOptions = {}) => {
      const globs = projectGlobs(areas?.globs);
      await writeDocument<ProtectedDocument>(
        client,
        PROTECTED_ENTITY,
        protectedKey(),
        { globs },
        { storedAt: writeOptions.now ?? clock() },
      );
      return { globs };
    },
  };
};
