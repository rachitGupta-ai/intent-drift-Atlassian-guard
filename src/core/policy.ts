/**
 * Policy_Rule and Protected_Area matching (Req 10.2, 10.3, 10.8).
 *
 * This module answers the two questions the decision chain asks before it looks at any score:
 * *does this change touch something nobody may touch?* and *does an admin-authored rule have
 * something to say about it?* Both answers are hard rules — the protected-area override and a
 * `DENY` rule short-circuit to BLOCK no matter how low the Drift_Score is (Req 10.10) — so the
 * matching here is deliberately narrow, explicit, and strict about input it cannot understand.
 *
 * Three exported answers:
 *
 * - {@link matchPolicyRules} — every Policy_Rule that matches a Change_Set, in a stable order,
 *   plus the rules it could not evaluate.
 * - {@link matchProtectedAreas} / {@link protectedAreaHit} — whether the change touches an
 *   admin-defined protected glob or one of the app's own implicitly protected paths (Req 10.2).
 * - {@link denyMatch}, {@link requiresApproval}, {@link matchedRuleIds} — the three readings the
 *   decision chain takes of a match list, so steps 2 and 7 of the chain and `Verdict.matchedRules`
 *   all agree about what "matched" means.
 *
 * ## What a pattern may say
 *
 * A Policy_Rule pattern is a glob "over file paths or change attributes" (Req 9.1 glossary). The
 * two are told apart by a single leading character:
 *
 * | Pattern | Reading |
 * |---|---|
 * | `src/payments/**` | a **path glob**, matched against the change's normalized paths |
 * | `@risk/CICD_CONFIG` | a **change attribute**, matched against that attribute's values |
 *
 * Path globs use the engine the Scope_Mismatch component already uses
 * ({@link compileGlob}) — one glob dialect for the whole app, pinned by one set of tests, so an
 * admin who writes `src/**` in a Declared_Area and in a Policy_Rule gets the same matching both
 * times.
 *
 * An attribute pattern is `@<attribute>/<value-glob>`. The attributes are the enum-valued facts
 * about a change that the app derives deterministically ({@link POLICY_ATTRIBUTES}):
 *
 * | Attribute | Values |
 * |---|---|
 * | `@authorship/` | `HUMAN`, `AGENT`, `MIXED` (Req 4.3) |
 * | `@source/` | `PULL_REQUEST`, `PREFLIGHT` (Req 4.2) |
 * | `@origin/` | `DEV_INFO`, `PANEL`, `COMPANION_APP`; no value when the change is not from a PR |
 * | `@operator/` | `RESOLVED`, `UNRESOLVED`; no value for a HUMAN change (Req 4.4) |
 * | `@risk/` | the detected Agent_Risk_Markers, e.g. `CICD_CONFIG` (Req 8.3) |
 *
 * So `@risk/*` matches any change carrying a risk marker, and `@authorship/AGENT` matches an
 * agent-authored one. Attribute *names* and *values* are matched case-insensitively — every value
 * is an upper-case enum token, and an admin typing `@risk/cicd_config` means the marker. Paths
 * stay case-sensitive, because repository paths are.
 *
 * Free-form values are deliberately not exposed as attributes. `validatePolicyRule` admits no
 * whitespace and no `:` in a pattern, so an Atlassian account id or most repository names could
 * never be written as one: an attribute nobody can spell is dead surface, not a feature.
 *
 * ## Scope
 *
 * A rule may narrow itself to a project, an Authorship_Type, or both; both must hold for the rule
 * to match. The project key is the prefix of the Change_Set's `workItemKey` (`IDG-14` → `IDG`), or
 * whatever the caller passes in {@link PolicyMatchContext}. A project-scoped rule does not match a
 * change with no work item: the chain has already answered that change with ASK +
 * `NO_LINKED_INTENT` (Req 4.5), and a rule whose scope cannot be verified should not be guessed at.
 *
 * ## Strictness: a pattern this module cannot read matches nothing, and says so
 *
 * Every rule is put through {@link validatePolicyRule} — the same validation the admin page
 * applies on save (Req 9.3) — and the attribute grammar rejects a pattern it cannot read. A
 * rejected rule produces a {@link PolicyRuleFault} in {@link PolicyEvaluation.faults} and
 * **no match**. A path glob that is syntactically acceptable but compiles to nothing (`[z-a]`)
 * simply matches nothing, exactly as it does in a Declared_Area.
 *
 * That is the safe direction. Of the three actions, only `DENY` and `REQUIRE_APPROVAL` affect the
 * verdict, and both only ever tighten it (Req 10.3, 10.8); `ALLOW` is recorded on the Verdict but
 * grants nothing the chain would not have reached on its own. An unreadable pattern therefore
 * cannot widen authorization whichever action it carries — and because the fault is returned
 * rather than swallowed, an admin rule that stopped working is visible instead of silent.
 *
 * The same reasoning drives two narrower rules:
 *
 * - A pattern starting with `!` is **rejected**, not matched literally. In a Declared_Area a
 *   leading `!` means "exclude" (see {@link ./scoring/scope}); an admin writing `!src/**` in a
 *   Policy_Rule means negation, and quietly matching a file literally named `!src/...` would
 *   answer a question nobody asked.
 * - A `!`-prefixed glob in a Protected_Area is **ignored**. Honouring it as an exemption is the
 *   one thing a pattern must never do: shrink what is protected (Req 10.2).
 *
 * ## Determinism and order-independence
 *
 * Matches are deduplicated by rule id and sorted by action restrictiveness (`DENY` first) and then
 * by rule id, so the result is a function of the *set* of rules, not of the order they were stored
 * or read in (Req 8.5, 8.7). This is also what makes {@link denyMatch} well defined: when several
 * `DENY` rules match, the chain names the lowest rule id, every time. Faults are sorted the same
 * way. Paths are normalized through {@link normalizePaths} before matching, so the result does not
 * depend on how the ingestor happened to spell them (Req 4.6).
 *
 * Pure and platform-free: no `@forge/*`, no clock, no randomness (Req 8.5, 8.7).
 */

import { detectRiskMarkers, normalize, normalizePaths } from './changeSet';
import { validatePolicyRule } from './config';
import { compileGlob } from './scoring/scope';
import {
  POLICY_RULE_ACTIONS,
  type AgentRiskMarker,
  type ChangeSet,
  type PolicyRule,
  type PolicyRuleAction,
  type PolicyScope,
  type ProtectedArea,
} from './types';

/* -------------------------------------------------------------------------- */
/* Shared helpers                                                             */
/* -------------------------------------------------------------------------- */

/** Tolerates a non-array arriving from storage, a resolver payload, or an untyped boundary. */
const asArray = <T>(value: readonly T[] | undefined | null): readonly T[] =>
  Array.isArray(value) ? value : [];

/** Code-unit string order. Not `localeCompare`, which would make ordering locale-dependent. */
const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/** A trimmed string, or undefined when the value is absent, not a string, or blank. */
const trimmed = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const result = value.trim();
  return result.length === 0 ? undefined : result;
};

/* -------------------------------------------------------------------------- */
/* Change attributes                                                          */
/* -------------------------------------------------------------------------- */

/**
 * The change attributes a Policy_Rule pattern may address, written `@<attribute>/<value-glob>`.
 *
 * Every one is enum-valued and derived deterministically from the Change_Set, so a rule written
 * against it means the same thing on every invocation (Req 8.5).
 */
export const POLICY_ATTRIBUTES = ['authorship', 'source', 'origin', 'operator', 'risk'] as const;
export type PolicyAttribute = (typeof POLICY_ATTRIBUTES)[number];

/** The marker that starts an attribute pattern. Anything else is read as a path glob. */
const ATTRIBUTE_PREFIX = '@';

/** The values of each attribute for one change. An empty list means the attribute does not apply. */
const attributeValues = (
  change: ChangeSet,
  markers: readonly AgentRiskMarker[],
): Record<PolicyAttribute, readonly string[]> => ({
  authorship: [change.authorshipType],
  source: [change.source],
  origin: change.prOrigin === undefined ? [] : [change.prOrigin],
  // The account id itself is not exposed: it cannot be written as a pattern (see the header).
  operator:
    change.agentOperator === null
      ? []
      : [change.agentOperator === 'UNRESOLVED' ? 'UNRESOLVED' : 'RESOLVED'],
  risk: markers,
});

const isPolicyAttribute = (value: string): value is PolicyAttribute =>
  (POLICY_ATTRIBUTES as readonly string[]).includes(value);

/* -------------------------------------------------------------------------- */
/* Results                                                                    */
/* -------------------------------------------------------------------------- */

/** Which side of a Change_Set a rule matched on. */
export type PolicyMatchTarget = 'PATH' | 'ATTRIBUTE';

/** One Policy_Rule that matched, with the evidence behind the match (Req 10.3). */
export interface PolicyMatch {
  /** The rule's id — what a BLOCK Verdict names (Req 10.3) and what `matchedRules` records. */
  readonly ruleId: string;
  readonly action: PolicyRuleAction;
  readonly pattern: string;
  readonly target: PolicyMatchTarget;
  /** The attribute addressed, for an `ATTRIBUTE` match. */
  readonly attribute?: PolicyAttribute;
  /** The matching paths, or the matching attribute values. Deduplicated and sorted. */
  readonly matchedValues: string[];
}

/** Why a Policy_Rule could not be evaluated. A faulted rule never matches (see the header). */
export const POLICY_FAULT_REASONS = [
  /** `validatePolicyRule` rejected the rule: bad id, action, scope, or pattern syntax (Req 9.3). */
  'INVALID_RULE',
  /** `@something/...` where `something` is not a known attribute. */
  'UNKNOWN_ATTRIBUTE',
  /** `@` with no attribute name, no `/`, or no value glob after it. */
  'MALFORMED_ATTRIBUTE_PATTERN',
  /** A leading `!`: negation is not a Policy_Rule concept. */
  'UNSUPPORTED_NEGATION',
] as const;
export type PolicyFaultReason = (typeof POLICY_FAULT_REASONS)[number];

/** A rule that was skipped, with enough detail for the admin page to name it. */
export interface PolicyRuleFault {
  /** The rule's id, or `''` when the rule did not carry a usable one. */
  readonly ruleId: string;
  readonly pattern: string;
  readonly reason: PolicyFaultReason;
  readonly message: string;
}

/** The outcome of matching a rule set against one Change_Set. */
export interface PolicyEvaluation {
  /** Matching rules, deduplicated by id, most restrictive first (see the header). */
  readonly matches: PolicyMatch[];
  /** Rules that could not be evaluated, sorted by id. Each one matched nothing. */
  readonly faults: PolicyRuleFault[];
}

/** Optional facts about the change that the matcher cannot derive on its own. */
export interface PolicyMatchContext {
  /**
   * The Jira project key the change belongs to. Defaults to the prefix of the Change_Set's
   * `workItemKey`, which is where it comes from in every current call path.
   */
  readonly projectKey?: string;
  /**
   * Agent_Risk_Markers already detected for this change. Recomputed with
   * {@link detectRiskMarkers} when absent, so the caller may pass the markers the scorer already
   * has rather than paying for them twice.
   */
  readonly riskMarkers?: readonly AgentRiskMarker[];
}

/* -------------------------------------------------------------------------- */
/* Pattern parsing                                                            */
/* -------------------------------------------------------------------------- */

/** A pattern read as a path glob, an attribute test, or a fault. */
type ParsedPattern =
  | { readonly kind: 'PATH' }
  | { readonly kind: 'ATTRIBUTE'; readonly attribute: PolicyAttribute; readonly value: string }
  | { readonly kind: 'FAULT'; readonly reason: PolicyFaultReason; readonly message: string };

/**
 * Reads a pattern as an attribute test or a path glob.
 *
 * Only called on a pattern `validatePolicyRule` already accepted, so it is non-blank, bounded in
 * length, free of whitespace, and bracket-balanced; what is left to decide is what it *addresses*.
 */
const parsePattern = (pattern: string): ParsedPattern => {
  if (pattern.startsWith('!')) {
    return {
      kind: 'FAULT',
      reason: 'UNSUPPORTED_NEGATION',
      message:
        'a Policy_Rule pattern may not start with ! ; write the rule the rules it should match, not the ones it should not',
    };
  }
  if (!pattern.startsWith(ATTRIBUTE_PREFIX)) {
    return { kind: 'PATH' };
  }

  const separator = pattern.indexOf('/');
  const name = pattern.slice(ATTRIBUTE_PREFIX.length, separator === -1 ? undefined : separator);
  const value = separator === -1 ? '' : pattern.slice(separator + 1);
  if (name.length === 0 || value.length === 0) {
    return {
      kind: 'FAULT',
      reason: 'MALFORMED_ATTRIBUTE_PATTERN',
      message: `an attribute pattern is @<attribute>/<value>, e.g. @risk/CICD_CONFIG; attributes: ${POLICY_ATTRIBUTES.join(', ')}`,
    };
  }

  const attribute = name.toLowerCase();
  if (!isPolicyAttribute(attribute)) {
    return {
      kind: 'FAULT',
      reason: 'UNKNOWN_ATTRIBUTE',
      message: `unknown change attribute '${name}'; attributes: ${POLICY_ATTRIBUTES.join(', ')}`,
    };
  }
  return { kind: 'ATTRIBUTE', attribute, value };
};

/* -------------------------------------------------------------------------- */
/* Scope                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The Jira project key a work item key belongs to: `IDG-14` → `IDG`. A key with no numeric
 * suffix is returned whole, which is the honest reading of a key this module does not recognize.
 */
export const projectKeyOf = (workItemKey: string | undefined | null): string | null => {
  const key = trimmed(workItemKey);
  if (key === undefined) {
    return null;
  }
  const match = /^(.+)-\d+$/.exec(key);
  return (match?.[1] ?? key).toUpperCase();
};

/** True when a rule's scope admits this change. An unverifiable scope does not (see the header). */
const scopeAdmits = (
  scope: PolicyScope | undefined,
  change: ChangeSet,
  projectKey: string | null,
): boolean => {
  if (scope == null) {
    return true;
  }
  if (scope.projectKey !== undefined) {
    const wanted = trimmed(scope.projectKey)?.toUpperCase();
    if (wanted === undefined || projectKey === null || projectKey !== wanted) {
      return false;
    }
  }
  if (scope.authorshipType !== undefined && scope.authorshipType !== change.authorshipType) {
    return false;
  }
  return true;
};

/* -------------------------------------------------------------------------- */
/* Rule matching                                                              */
/* -------------------------------------------------------------------------- */

/** Everything one rule evaluation needs about the change. */
interface MatchSubject {
  readonly change: ChangeSet;
  readonly paths: readonly string[];
  readonly attributes: Record<PolicyAttribute, readonly string[]>;
  readonly projectKey: string | null;
}

/** A match, a fault, or `null` for a rule that simply had nothing to say. */
type RuleOutcome = { match: PolicyMatch } | { fault: PolicyRuleFault } | null;

const fault = (
  ruleId: string,
  pattern: string,
  reason: PolicyFaultReason,
  message: string,
): { fault: PolicyRuleFault } => ({ fault: { ruleId, pattern, reason, message } });

/**
 * Attribute values matching a value glob, deduplicated and sorted.
 *
 * Both sides are upper-cased before matching because every attribute value is an upper-case enum
 * token; `@risk/cicd_config` and `@risk/CICD_CONFIG` are the same rule.
 */
const matchAttribute = (values: readonly string[], valueGlob: string): string[] => {
  const matcher = compileGlob(valueGlob.toUpperCase());
  return [...new Set(values.filter((value) => matcher(value.toUpperCase())))].sort(compareStrings);
};

/** Evaluates one rule against one change. */
const evaluateRule = (rule: PolicyRule, subject: MatchSubject): RuleOutcome => {
  // A rule reaches here from stored JSON, so its own fields are read defensively; `trimmed`
  // answers undefined for anything that is not a usable string.
  const stored = rule as Partial<PolicyRule> | null | undefined;
  const ruleId = trimmed(stored?.id) ?? '';
  const pattern = trimmed(stored?.pattern) ?? '';

  // Validity is independent of the change, so it is checked before scope: a malformed rule is
  // reported even when it was scoped to another project. The same validation the admin page
  // applies on save (Req 9.3) — reused, not restated.
  const errors = validatePolicyRule(rule);
  if (errors.length > 0) {
    return fault(
      ruleId,
      pattern,
      'INVALID_RULE',
      errors.map((error) => `${error.field}: ${error.message}`).join('; '),
    );
  }

  if (!scopeAdmits(rule.scope, subject.change, subject.projectKey)) {
    return null;
  }

  const parsed = parsePattern(pattern);
  if (parsed.kind === 'FAULT') {
    return fault(ruleId, pattern, parsed.reason, parsed.message);
  }

  if (parsed.kind === 'ATTRIBUTE') {
    const matchedValues = matchAttribute(subject.attributes[parsed.attribute], parsed.value);
    if (matchedValues.length === 0) {
      return null;
    }
    return {
      match: {
        ruleId,
        action: rule.action,
        pattern,
        target: 'ATTRIBUTE',
        attribute: parsed.attribute,
        matchedValues,
      },
    };
  }

  // A glob `compileGlob` cannot read matches nothing (`[z-a]`, say), which here is an ordinary
  // non-match: the pattern authorizes nothing and denies nothing.
  const matcher = compileGlob(pattern);
  const matchedValues = subject.paths.filter((path) => matcher(path));
  if (matchedValues.length === 0) {
    return null;
  }
  return {
    match: { ruleId, action: rule.action, pattern, target: 'PATH', matchedValues },
  };
};

/** Restrictiveness order: `DENY` < `REQUIRE_APPROVAL` < `ALLOW` by index (Req 10.3, 10.8). */
const actionOrder = (action: PolicyRuleAction): number => POLICY_RULE_ACTIONS.indexOf(action);

/**
 * Every Policy_Rule that matches `changeSet`, most restrictive first, plus the rules that could
 * not be evaluated (Req 10.3, 10.8).
 *
 * The result is a function of the *set* of rules: matches are deduplicated by rule id and sorted
 * by action and then id, so reordering `rules` cannot change the outcome and cannot change which
 * `DENY` rule {@link denyMatch} names (Req 8.5). A rule whose pattern or shape this module cannot
 * read appears in `faults` and matches nothing — it can only fail to restrict, never widen
 * (see the module header).
 *
 * @param changeSet The change to match. Normalized here, so an un-normalized draft matches
 *   exactly as its normalized form does (Req 4.6).
 * @param rules The admin-authored rule set, in any order.
 * @param context Facts the matcher cannot derive: an explicit project key, or risk markers the
 *   caller already computed.
 */
export const matchPolicyRules = (
  changeSet: ChangeSet,
  rules: readonly PolicyRule[] | undefined | null,
  context: PolicyMatchContext = {},
): PolicyEvaluation => {
  const change = normalize(changeSet);
  const markers: readonly AgentRiskMarker[] =
    context.riskMarkers === undefined ? detectRiskMarkers(change) : asArray(context.riskMarkers);
  const subject: MatchSubject = {
    change,
    paths: change.changedPaths,
    attributes: attributeValues(change, markers),
    projectKey: trimmed(context.projectKey)?.toUpperCase() ?? projectKeyOf(change.workItemKey),
  };

  const matches = new Map<string, PolicyMatch>();
  const faults = new Map<string, PolicyRuleFault>();

  for (const rule of asArray(rules)) {
    const outcome = evaluateRule(rule, subject);
    if (outcome === null) {
      continue;
    }
    if ('fault' in outcome) {
      const key = `${outcome.fault.ruleId}\u0000${outcome.fault.pattern}\u0000${outcome.fault.reason}`;
      if (!faults.has(key)) {
        faults.set(key, outcome.fault);
      }
      continue;
    }
    const existing = matches.get(outcome.match.ruleId);
    // Two entries sharing an id are one rule as far as the Verdict is concerned; keep the more
    // restrictive reading rather than whichever was stored last.
    if (existing === undefined || actionOrder(outcome.match.action) < actionOrder(existing.action)) {
      matches.set(outcome.match.ruleId, outcome.match);
    }
  }

  return {
    matches: [...matches.values()].sort(
      (left, right) =>
        actionOrder(left.action) - actionOrder(right.action) ||
        compareStrings(left.ruleId, right.ruleId) ||
        compareStrings(left.pattern, right.pattern),
    ),
    faults: [...faults.values()].sort(
      (left, right) =>
        compareStrings(left.ruleId, right.ruleId) ||
        compareStrings(left.pattern, right.pattern) ||
        compareStrings(left.reason, right.reason),
    ),
  };
};

/* -------------------------------------------------------------------------- */
/* Readings the decision chain takes                                          */
/* -------------------------------------------------------------------------- */

/**
 * The `DENY` rule the chain should name, or null when none matched (Req 10.3).
 *
 * `matches` is sorted most-restrictive-first by {@link matchPolicyRules}, so this is the first
 * entry when it is a `DENY` — and with several `DENY` rules matching, it is deterministically the
 * lowest rule id.
 */
export const denyMatch = (matches: readonly PolicyMatch[]): PolicyMatch | null =>
  asArray(matches).find((match) => match.action === 'DENY') ?? null;

/** True when a `REQUIRE_APPROVAL` rule matched, which raises an ALLOW to ASK (Req 10.8). */
export const requiresApproval = (matches: readonly PolicyMatch[]): boolean =>
  asArray(matches).some((match) => match.action === 'REQUIRE_APPROVAL');

/** The ids a Verdict records in `matchedRules`, in the order the matches came back (Req 10.3). */
export const matchedRuleIds = (matches: readonly PolicyMatch[]): string[] =>
  asArray(matches).map((match) => match.ruleId);

/* -------------------------------------------------------------------------- */
/* Protected areas                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Paths protected whatever the admin configuration says (Req 10.2): the app's own policy surface
 * and Intent_Contracts checked into a repository.
 *
 * A change that rewrites the guard's manifest, its policy files, or a committed contract is a
 * change to the rules the guard is enforcing, which is precisely the case the protected-area
 * override exists for. There is no toggle: the glossary makes these protected by definition, so
 * disabling them is not a configuration an admin can express.
 */
export const IMPLICIT_PROTECTED_GLOBS: readonly string[] = [
  // The Forge descriptor: scopes, modules, and the permissions the app runs with.
  'manifest.yml',
  'manifest.yaml',
  // The app's policy and configuration surface, at the repository root or vendored anywhere.
  '**/.idg/**',
  '**/.intent-drift-guard/**',
  '**/drift-policy.{yml,yaml,json}',
  // Intent_Contracts committed alongside the code they authorize.
  '**/intent-contract.{yml,yaml,json}',
  '**/intent-contracts/**',
];

/** Whether a change touches a Protected_Area, and which paths and globs said so. */
export interface ProtectedAreaMatch {
  /** True when at least one changed path matched: the protected-area override (Req 10.2). */
  readonly hit: boolean;
  /** The protected paths the change touches, deduplicated and sorted. */
  readonly matchedPaths: string[];
  /** The globs that matched, deduplicated and sorted. Includes implicit globs. */
  readonly matchedGlobs: string[];
}

/** The Change_Set fields protected-area matching reads. A {@link ChangeSet} satisfies it as-is. */
export interface ProtectedAreaChange {
  readonly changedPaths?: readonly string[] | null;
}

/** One `ProtectedArea`, a list of them, or nothing. */
export type ProtectedAreaInput =
  | readonly ProtectedArea[]
  | ProtectedArea
  | undefined
  | null;

/** The configured globs plus the implicit ones, deduplicated; `!`-prefixed globs dropped. */
const protectedGlobs = (areas: ProtectedAreaInput): string[] => {
  const list = Array.isArray(areas) ? areas : areas == null ? [] : [areas as ProtectedArea];
  const globs = new Set<string>(IMPLICIT_PROTECTED_GLOBS);
  for (const area of list) {
    for (const raw of asArray(area?.globs)) {
      const glob = trimmed(raw);
      // A `!glob` would be an exemption, and an exemption can only shrink what is protected
      // (Req 10.2). Dropped rather than honoured, and never matched literally.
      if (glob !== undefined && !glob.startsWith('!')) {
        globs.add(glob);
      }
    }
  }
  return [...globs].sort(compareStrings);
};

/**
 * Which protected paths a change touches (Req 10.2).
 *
 * Matching is over the admin-defined globs *and* {@link IMPLICIT_PROTECTED_GLOBS}, so the app's
 * own policy files and committed Intent_Contracts are protected even against an empty
 * configuration. A change listing no paths — a pull request whose development information exposes
 * no file list — cannot be shown to touch anything, so it does not hit; the Drift_Score path
 * answers that change instead.
 *
 * @param change The Change_Set being checked. Paths are normalized here (Req 4.6).
 * @param areas The admin-defined Protected_Areas, as a list, a single area, or nothing.
 */
export const matchProtectedAreas = (
  change: ProtectedAreaChange,
  areas: ProtectedAreaInput = [],
): ProtectedAreaMatch => {
  const paths = normalizePaths(change?.changedPaths);
  const matchedPaths = new Set<string>();
  const matchedGlobs = new Set<string>();

  for (const glob of protectedGlobs(areas)) {
    const matcher = compileGlob(glob);
    for (const path of paths) {
      if (matcher(path)) {
        matchedPaths.add(path);
        matchedGlobs.add(glob);
      }
    }
  }

  return {
    hit: matchedPaths.size > 0,
    matchedPaths: [...matchedPaths].sort(compareStrings),
    matchedGlobs: [...matchedGlobs].sort(compareStrings),
  };
};

/**
 * True when the Change_Set touches a Protected_Area, which the decision chain answers with BLOCK
 * and reason code `PROTECTED_AREA` (Req 10.2).
 *
 * The boolean `DecisionInput.protectedAreaHit` the chain consumes; use
 * {@link matchProtectedAreas} when the explanation layer needs to say *which* paths.
 */
export const protectedAreaHit = (
  change: ProtectedAreaChange,
  areas: ProtectedAreaInput = [],
): boolean => matchProtectedAreas(change, areas).hit;

/* -------------------------------------------------------------------------- */
/* The policy inputs of one decision                                          */
/* -------------------------------------------------------------------------- */

/** What the decision chain reads from the policy layer for one Change_Set (Req 10.2, 10.3, 10.8). */
export interface PolicyDecisionInputs {
  /** The Agent_Risk_Markers the Policy_Rules were matched against. */
  readonly riskMarkers: readonly AgentRiskMarker[];
  /** Matches (most restrictive first) and the rules that could not be evaluated. */
  readonly evaluation: PolicyEvaluation;
  /** The Protected_Area reading; `hit` is `DecisionInput.protectedAreaHit`. */
  readonly protectedMatch: ProtectedAreaMatch;
}

/**
 * The policy, Protected_Area, and risk-marker inputs the decision chain takes for `changeSet`.
 *
 * The one place those three are put together, so the VerdictService's real decision and the
 * Counterfactual_Analyzer's rescoring cannot read a Change_Set differently (Req 25.4, 25.6): an
 * `@risk/<MARKER>` Policy_Rule matches against exactly the markers named here, and a path removal
 * that clears a marker clears it for the rule as well.
 *
 * `riskMarkers` is for a caller that already holds the markers of *this* Change_Set (the
 * ingestor's); when absent they are detected from the Change_Set's own paths, summary, and commit
 * messages, which is what the ingestor does. A caller that has changed the paths must not pass the
 * markers of the original set.
 */
export const policyInputsFor = (
  changeSet: ChangeSet,
  rules: readonly PolicyRule[] | undefined | null,
  areas: ProtectedAreaInput = [],
  riskMarkers?: readonly AgentRiskMarker[],
): PolicyDecisionInputs => {
  const markers = riskMarkers === undefined ? detectRiskMarkers(changeSet) : asArray(riskMarkers);

  return {
    riskMarkers: markers,
    evaluation: matchPolicyRules(changeSet, rules, { riskMarkers: markers }),
    protectedMatch: matchProtectedAreas(changeSet, areas),
  };
};
