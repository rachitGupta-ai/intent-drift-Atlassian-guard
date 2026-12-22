/**
 * Canonicalization, content hashing, and (de)serialization of the Intent_Contract
 * (Req 2.1, 2.6).
 *
 * One idea carries this module: an Intent_Contract has *content* — what the work item authorizes —
 * and it has *bookkeeping* — which version this is, when it was assembled, when each source was
 * read. Two assemblies of an unchanged work item agree on the content and differ on the
 * bookkeeping. {@link canonicalize} projects a contract onto its content alone and renders it as
 * byte-stable JSON; {@link contentHash} takes sha256 of that projection. Everything downstream
 * follows:
 *
 * - **Versioning** (Req 2.1, 2.3). A re-assembly whose hash equals the stored one reuses that
 *   version instead of appending a new one. Without the projection, every poll would mint a
 *   version, because `assembledAt` and the per-source `retrievedAt` move on every read.
 * - **Round-trip identity** (Req 2.6). `deserializeContract(serializeContract(c))` is equivalent
 *   to `c` and hashes to the same value.
 * - **Coverage dedup** (Req 6.6). The Criteria_Coverage cache is keyed by
 *   `(contractHash, changeSetHash, provider, model)`, so a stable hash is what makes a repeated
 *   check free rather than a repeated LLM call.
 *
 * ## What the hash covers
 *
 * Omitted, per the design's `canonicalize` rules: `version`, `contentHash` (it cannot cover
 * itself), `assembledAt`, and every source's `retrievedAt`.
 *
 * Also omitted: `amendedBy`. It names the human who stored a version, which is bookkeeping about
 * the version in exactly the way `version` itself is, not a statement of what the work item
 * authorizes. Including it would make the "hashes match, so reuse the stored version" branch of
 * the version decision unreachable on the amend path — any amend would differ from an
 * app-assembled predecessor by the author field alone and mint a version with identical content,
 * which is what Req 2.3 exists to prevent.
 *
 * Everything else is content and is hashed, `contextCompleteness` included: a contract assembled
 * while a scope was switched off says something different about the work item than one assembled
 * with full visibility, even when the data retrieved happens to coincide (Req 3.2).
 *
 * ## Why collections are sorted
 *
 * Sources, criteria, declared areas, dependencies, goals, and prior decision ids are all *sets*;
 * nothing downstream reads meaning into their order, and the Teamwork Graph, Jira, and Confluence
 * are free to return them in a different order on every call. Each is sorted by a total,
 * locale-independent key before hashing, so order churn upstream cannot mint a version. Sorting
 * happens on a copy: a contract's stored field order is never disturbed, and the serialized form
 * preserves it.
 *
 * The module is pure: no clock, no randomness, no platform imports (Req 8.5, 8.7). `node:crypto`
 * is a deterministic, side-effect-free hash primitive, not a platform dependency.
 */

import { createHash } from 'node:crypto';

import {
  COMPLETENESS_CATEGORIES,
  COMPLETENESS_STATES,
  CONTRACT_STATUSES,
  DECLARED_AREA_KINDS,
  INTENT_SOURCE_CATEGORIES,
  OMISSION_REASONS,
  type AcceptanceCriterion,
  type AccountId,
  type CompletenessCategory,
  type CompletenessEntry,
  type ContextCompleteness,
  type ContractStatus,
  type DeclaredArea,
  type DeclaredAreaKind,
  type IntentContract,
  type IntentDependency,
  type IntentGoal,
  type IntentSource,
  type IntentSourceCategory,
  type OmissionReason,
} from './types';

/**
 * Contract fields that carry no content and are therefore outside the hash. Exported so the
 * decision is testable and visible at the call sites that care (the version decision, the
 * coverage cache key).
 */
export const HASH_EXCLUDED_FIELDS = [
  'version',
  'contentHash',
  'assembledAt',
  'retrievedAt',
  'amendedBy',
] as const;

/* -------------------------------------------------------------------------- */
/* Stable JSON                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Code-unit string order. Deliberately not `localeCompare`: that is locale- and
 * ICU-version-dependent, which would make a hash depend on where it was computed.
 */
const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/** Lexicographic comparison of composite sort keys, shorter keys padded with the empty string. */
const compareKeys = (left: readonly string[], right: readonly string[]): number => {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const result = compareStrings(left[index] ?? '', right[index] ?? '');
    if (result !== 0) {
      return result;
    }
  }
  return 0;
};

/** Sorts a copy by a composite key, leaving the caller's array untouched. */
const sortedBy = <T>(items: readonly T[], key: (item: T) => readonly string[]): T[] =>
  [...items].sort((left, right) => compareKeys(key(left), key(right)));

/** Tolerates a non-array arriving from storage or an untyped boundary. */
const asArray = <T>(value: readonly T[] | undefined): readonly T[] =>
  Array.isArray(value) ? value : [];

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * JSON with object keys in code-unit order at every depth, and `undefined`-valued keys dropped.
 *
 * Dropping them is what makes the round-trip hash hold: `JSON.parse` cannot produce a key whose
 * value is `undefined`, so an in-memory contract carrying `owningTeamAri: undefined` has to
 * render identically to a deserialized one that simply lacks the key.
 *
 * Non-JSON values are given the same readings `JSON.stringify` gives them — a function or symbol
 * property disappears, `NaN` and `±Infinity` become `null` — so this never throws on data that
 * `JSON.stringify` would accept. A `bigint`, which `JSON.stringify` rejects, is written as its
 * decimal string rather than taking the whole hash down.
 */
const stableStringify = (value: unknown): string | undefined => {
  if (value === null) {
    return 'null';
  }

  switch (typeof value) {
    case 'string':
    case 'number':
    case 'boolean':
      return JSON.stringify(value);
    case 'bigint':
      return JSON.stringify(value.toString());
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
    default:
      break;
  }

  if (Array.isArray(value)) {
    // An array slot is positional: an omitted element becomes `null`, as in JSON.stringify.
    const items = value.map((item) => stableStringify(item) ?? 'null');
    return `[${items.join(',')}]`;
  }

  if (isPlainObject(value)) {
    const parts: string[] = [];
    for (const key of Object.keys(value).sort(compareStrings)) {
      const rendered = stableStringify(value[key]);
      if (rendered !== undefined) {
        parts.push(`${JSON.stringify(key)}:${rendered}`);
      }
    }
    return `{${parts.join(',')}}`;
  }

  // A Date, Map, Set, or class instance: honour `toJSON` where there is one, else give up on the
  // value rather than guess at it. Contract data is JSON-shaped, so this is a backstop only.
  const withToJson = value as { toJSON?: () => unknown };
  return typeof withToJson.toJSON === 'function'
    ? stableStringify(withToJson.toJSON())
    : undefined;
};

/** Renders a JSON-shaped value with sorted keys; a top-level `undefined` becomes `null`. */
const stableJson = (value: unknown): string => stableStringify(value) ?? 'null';

/* -------------------------------------------------------------------------- */
/* Canonical form                                                             */
/* -------------------------------------------------------------------------- */

/** An Intent_Source stripped of its retrieval timestamp (Req 1.3). */
interface CanonicalSource {
  ref: string;
  category: IntentSourceCategory;
  title: string;
}

/** The content projection of an Intent_Contract: what the hash covers. */
interface CanonicalContract {
  workItemKey: string;
  status: ContractStatus;
  intentSources: CanonicalSource[];
  acceptanceCriteria: AcceptanceCriterion[];
  declaredAreas: DeclaredArea[];
  owningTeamAri?: string;
  dependencies: IntentDependency[];
  goals: IntentGoal[];
  priorDecisionRecordIds: string[];
  contextCompleteness: {
    categories: Partial<Record<CompletenessCategory, CompletenessEntry>>;
    partial: boolean;
  };
}

/** Sources by `ref`; category and title break a tie so the order is total. */
const canonicalSources = (sources: readonly IntentSource[]): CanonicalSource[] =>
  sortedBy(sources, (source) => [source.ref, source.category, source.title]).map((source) => ({
    ref: source.ref,
    category: source.category,
    title: source.title,
  }));

/** Criteria by `id`; text and source break a tie (Req 1.4). */
const canonicalCriteria = (
  criteria: readonly AcceptanceCriterion[],
): AcceptanceCriterion[] =>
  sortedBy(criteria, (criterion) => [criterion.id, criterion.text, criterion.sourceRef]).map(
    (criterion) => ({ id: criterion.id, text: criterion.text, sourceRef: criterion.sourceRef }),
  );

/** Declared areas by `(kind, value)`; source breaks a tie (Req 1.5). */
const canonicalDeclaredAreas = (areas: readonly DeclaredArea[]): DeclaredArea[] =>
  sortedBy(areas, (area) => [area.kind, area.value, area.sourceRef]).map((area) => ({
    kind: area.kind,
    value: area.value,
    sourceRef: area.sourceRef,
  }));

const canonicalDependencies = (
  dependencies: readonly IntentDependency[],
): IntentDependency[] =>
  sortedBy(dependencies, (dependency) => [
    dependency.workItemAri ?? '',
    dependency.serviceAri ?? '',
  ]).map((dependency) => ({
    ...(dependency.workItemAri === undefined ? {} : { workItemAri: dependency.workItemAri }),
    ...(dependency.serviceAri === undefined ? {} : { serviceAri: dependency.serviceAri }),
  }));

const canonicalGoals = (goals: readonly IntentGoal[]): IntentGoal[] =>
  sortedBy(goals, (goal) => [goal.ari, goal.title]).map((goal) => ({
    ari: goal.ari,
    title: goal.title,
  }));

/**
 * The completeness report over the seven fixed categories (Req 3.1). Iterating the declared
 * tuple rather than the object's own keys keeps an unexpected extra key out of the hash and
 * normalizes a missing `reason` to `null`.
 */
const canonicalCompleteness = (
  completeness: ContextCompleteness | undefined,
): CanonicalContract['contextCompleteness'] => {
  const categories: Partial<Record<CompletenessCategory, CompletenessEntry>> = {};

  for (const category of COMPLETENESS_CATEGORIES) {
    const entry = completeness?.categories?.[category];
    if (entry !== undefined) {
      categories[category] = { state: entry.state, reason: entry.reason ?? null };
    }
  }

  return { categories, partial: completeness?.partial === true };
};

/** The content projection: hashed fields only, every set-like collection in sorted order. */
const canonicalForm = (contract: IntentContract): CanonicalContract => ({
  workItemKey: contract.workItemKey,
  status: contract.status,
  intentSources: canonicalSources(asArray(contract.intentSources)),
  acceptanceCriteria: canonicalCriteria(asArray(contract.acceptanceCriteria)),
  declaredAreas: canonicalDeclaredAreas(asArray(contract.declaredAreas)),
  ...(contract.owningTeamAri === undefined ? {} : { owningTeamAri: contract.owningTeamAri }),
  dependencies: canonicalDependencies(asArray(contract.dependencies)),
  goals: canonicalGoals(asArray(contract.goals)),
  priorDecisionRecordIds: [...asArray(contract.priorDecisionRecordIds)].sort(compareStrings),
  contextCompleteness: canonicalCompleteness(contract.contextCompleteness),
});

/**
 * The canonical content string of a contract: sorted-key JSON over the content projection
 * described in this module's header (Req 2.1).
 *
 * Two contracts produce the same string exactly when they authorize the same thing, whatever
 * their version, assembly time, source retrieval times, amending user, or collection order.
 */
export const canonicalize = (contract: IntentContract): string =>
  stableJson(canonicalForm(contract));

/* -------------------------------------------------------------------------- */
/* Hashing                                                                    */
/* -------------------------------------------------------------------------- */

/** Lowercase hex sha256 of the UTF-8 bytes of `text`. */
export const sha256Hex = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * `sha256(canonicalize(contract))` — the value belonging in `contract.contentHash` (Req 2.1).
 *
 * Comparing this against a stored contract's `contentHash` is how the version decision tells an
 * unchanged re-assembly from a genuine amendment (Req 2.3).
 */
export const contentHash = (contract: IntentContract): string => sha256Hex(canonicalize(contract));

/** The contract with its `contentHash` field set to match its content. */
export const withContentHash = <T extends IntentContract>(contract: T): T => ({
  ...contract,
  contentHash: contentHash(contract),
});

/* -------------------------------------------------------------------------- */
/* Serialization                                                              */
/* -------------------------------------------------------------------------- */

/**
 * The contract as a storage string (Req 2.6).
 *
 * Unlike {@link canonicalize} this keeps *everything*: version, content hash, assembly and
 * retrieval instants, amending user, and each collection in the order the contract holds it. Only
 * object key order is normalized, which makes the output byte-stable for a given contract without
 * changing what it says.
 */
export const serializeContract = (contract: IntentContract): string => stableJson(contract);

/* --- parse helpers -------------------------------------------------------- */

const fail = (path: string, expectation: string): never => {
  throw new TypeError(`Malformed Intent_Contract: ${path} ${expectation}`);
};

const requireRecord = (value: unknown, path: string): Record<string, unknown> =>
  isPlainObject(value) ? value : fail(path, 'must be an object');

const requireString = (value: unknown, path: string): string =>
  typeof value === 'string' ? value : fail(path, 'must be a string');

const requireNumber = (value: unknown, path: string): number =>
  typeof value === 'number' && Number.isFinite(value)
    ? value
    : fail(path, 'must be a finite number');

const requireBoolean = (value: unknown, path: string): boolean =>
  typeof value === 'boolean' ? value : fail(path, 'must be a boolean');

const requireArray = (value: unknown, path: string): unknown[] =>
  Array.isArray(value) ? value : fail(path, 'must be an array');

const requireMember = <T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fail(path, `must be one of ${allowed.join(' | ')}`);

/** An absent or null optional string; anything else present must be a string. */
const optionalString = (value: unknown, path: string): string | undefined =>
  value === undefined || value === null ? undefined : requireString(value, path);

const parseSource = (value: unknown, path: string): IntentSource => {
  const record = requireRecord(value, path);
  return {
    ref: requireString(record.ref, `${path}.ref`),
    category: requireMember<IntentSourceCategory>(
      record.category,
      INTENT_SOURCE_CATEGORIES,
      `${path}.category`,
    ),
    title: requireString(record.title, `${path}.title`),
    retrievedAt: requireString(record.retrievedAt, `${path}.retrievedAt`),
  };
};

const parseCriterion = (value: unknown, path: string): AcceptanceCriterion => {
  const record = requireRecord(value, path);
  return {
    id: requireString(record.id, `${path}.id`),
    text: requireString(record.text, `${path}.text`),
    sourceRef: requireString(record.sourceRef, `${path}.sourceRef`),
  };
};

const parseDeclaredArea = (value: unknown, path: string): DeclaredArea => {
  const record = requireRecord(value, path);
  return {
    kind: requireMember<DeclaredAreaKind>(record.kind, DECLARED_AREA_KINDS, `${path}.kind`),
    value: requireString(record.value, `${path}.value`),
    sourceRef: requireString(record.sourceRef, `${path}.sourceRef`),
  };
};

const parseDependency = (value: unknown, path: string): IntentDependency => {
  const record = requireRecord(value, path);
  const workItemAri = optionalString(record.workItemAri, `${path}.workItemAri`);
  const serviceAri = optionalString(record.serviceAri, `${path}.serviceAri`);
  return {
    ...(workItemAri === undefined ? {} : { workItemAri }),
    ...(serviceAri === undefined ? {} : { serviceAri }),
  };
};

const parseGoal = (value: unknown, path: string): IntentGoal => {
  const record = requireRecord(value, path);
  return {
    ari: requireString(record.ari, `${path}.ari`),
    title: requireString(record.title, `${path}.title`),
  };
};

/**
 * The completeness report. Every one of the seven categories is required: a missing category is
 * genuinely ambiguous — unread, or read and empty — and inventing either reading would put a
 * fabricated confidence level into a Verdict (Req 3.1, 3.2).
 */
const parseCompleteness = (value: unknown, path: string): ContextCompleteness => {
  const record = requireRecord(value, path);
  const categoryRecord = requireRecord(record.categories, `${path}.categories`);
  const categories = {} as Record<CompletenessCategory, CompletenessEntry>;

  for (const category of COMPLETENESS_CATEGORIES) {
    const entryPath = `${path}.categories.${category}`;
    const entry = requireRecord(categoryRecord[category], entryPath);
    const reason = entry.reason;
    categories[category] = {
      state: requireMember(entry.state, COMPLETENESS_STATES, `${entryPath}.state`),
      reason:
        reason === undefined || reason === null
          ? null
          : requireMember<Exclude<OmissionReason, null>>(
              reason,
              OMISSION_REASONS,
              `${entryPath}.reason`,
            ),
    };
  }

  return { categories, partial: requireBoolean(record.partial, `${path}.partial`) };
};

/**
 * Parses a serialized contract back into an `IntentContract` (Req 2.6).
 *
 * Validation is structural and strict: every field is checked against the type it is declared as,
 * unions are checked against their declared members, and anything unrecognized is dropped rather
 * than carried along. A malformed document throws a `TypeError` naming the offending path, which
 * is the right failure for storage that cannot be trusted — the alternative is a contract with
 * holes in it silently scoring a change.
 *
 * `contentHash` is read back as stored, not recomputed. Verifying it is a separate decision, made
 * by the caller that cares, with {@link contentHash}.
 */
export const deserializeContract = (serialized: string): IntentContract => {
  if (typeof serialized !== 'string' || serialized.trim().length === 0) {
    fail('document', 'must be a non-empty JSON string');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch (error) {
    throw new TypeError(
      `Malformed Intent_Contract: document is not valid JSON (${
        error instanceof Error ? error.message : String(error)
      })`,
      { cause: error },
    );
  }

  const record = requireRecord(parsed, 'document');
  const owningTeamAri = optionalString(record.owningTeamAri, 'owningTeamAri');
  const amendedBy: AccountId | undefined = optionalString(record.amendedBy, 'amendedBy');

  return {
    workItemKey: requireString(record.workItemKey, 'workItemKey'),
    version: requireNumber(record.version, 'version'),
    contentHash: requireString(record.contentHash, 'contentHash'),
    status: requireMember<ContractStatus>(record.status, CONTRACT_STATUSES, 'status'),
    intentSources: requireArray(record.intentSources, 'intentSources').map((source, index) =>
      parseSource(source, `intentSources[${index}]`),
    ),
    acceptanceCriteria: requireArray(record.acceptanceCriteria, 'acceptanceCriteria').map(
      (criterion, index) => parseCriterion(criterion, `acceptanceCriteria[${index}]`),
    ),
    declaredAreas: requireArray(record.declaredAreas, 'declaredAreas').map((area, index) =>
      parseDeclaredArea(area, `declaredAreas[${index}]`),
    ),
    ...(owningTeamAri === undefined ? {} : { owningTeamAri }),
    dependencies: requireArray(record.dependencies, 'dependencies').map((dependency, index) =>
      parseDependency(dependency, `dependencies[${index}]`),
    ),
    goals: requireArray(record.goals, 'goals').map((goal, index) => parseGoal(goal, `goals[${index}]`)),
    priorDecisionRecordIds: requireArray(
      record.priorDecisionRecordIds,
      'priorDecisionRecordIds',
    ).map((id, index) => requireString(id, `priorDecisionRecordIds[${index}]`)),
    contextCompleteness: parseCompleteness(record.contextCompleteness, 'contextCompleteness'),
    ...(amendedBy === undefined ? {} : { amendedBy }),
    assembledAt: requireString(record.assembledAt, 'assembledAt'),
  };
};
