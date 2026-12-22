/**
 * The ordered decision chain (Req 10, 11).
 *
 * One pure, synchronous function turns a Drift_Score, a policy match list, and a handful of facts
 * about the request into a {@link Verdict}. It is the only place in the app that decides ALLOW,
 * ASK, or BLOCK, and it is deliberately the dullest kind of code: no I/O, no clock, no provider,
 * no retries. Everything it needs has already been computed by the time it runs, which is what
 * makes a Verdict replayable from its Decision_Record without calling anything (Req 18.5), and
 * what makes "identical inputs, identical verdict" a property of the code's shape rather than a
 * promise (Req 8.5, 8.7).
 *
 * ## The chain
 *
 * | # | Step | Effect |
 * |---|---|---|
 * | 0 | fail-safe preamble | engine error, budget exceeded, `INSUFFICIENT_INTENT`, no linked Work_Item → ASK (Req 11.1, 11.2, 11.4, 4.5) |
 * | 1 | protected-area override | BLOCK + `PROTECTED_AREA` (Req 10.2) |
 * | 2 | Policy_Rule `DENY` | BLOCK, naming the rule (Req 10.3) |
 * | 3 | blast-radius floor | ASK floor at `blastRadiusTeamFloor` impacted teams (Req 10.4) |
 * | 4 | threshold map | ALLOW / ASK / BLOCK, or ASK + `SCORE_UNAVAILABLE` (Req 10.5, 11.3) |
 * | 5 | Calibration_Mode clamp | a *threshold-derived* BLOCK softens to ASK (Req 10.6) |
 * | 6 | agent containment | ALLOW → ASK for an unaccountable agent change (Req 10.7) |
 * | 7 | `REQUIRE_APPROVAL` floor | ALLOW → ASK (Req 10.8) |
 * | 8 | final floor | the most restrictive of everything above (Req 10.9) |
 *
 * ## Why the floor operator is the whole design
 *
 * Steps 3 and 6–8 are expressed as {@link maxAction} applications against the running action, so a
 * post-threshold rule can only ever *tighten* the verdict — not by convention but because the
 * operator it is written with has no way to loosen one (Req 10.9). Three of the chain's invariants
 * fall straight out of that: a higher Drift_Score can never buy a looser action, an agent change
 * cannot be talked down to a silent ALLOW (Req 10.7), and a degraded or budget-exhausted run is
 * never looser than the same run with the component dropped (Req 11.5).
 *
 * The one deliberate softener is the Calibration_Mode clamp, and it is confined by construction:
 * it rewrites the *threshold map's own contribution* from BLOCK to ASK and then lets the floors
 * re-apply, so it can only touch a BLOCK the score produced. A BLOCK from the protected-area
 * override or a `DENY` rule never reaches it — both short-circuit several steps earlier (Req 10.6,
 * 10.10).
 *
 * ## Failing safe without letting go of the hard rules
 *
 * Every degradation path answers ASK, never ALLOW (Req 11.5): an engine error, a spent
 * Decision_Budget, an `INSUFFICIENT_INTENT` contract, a Change_Set with no Work_Item, and a
 * Drift_Score of `'UNAVAILABLE'`. `'UNAVAILABLE'` is a different kind of answer from a low score,
 * never a 0 — {@link normalizeScore} is the only place a score becomes a number, and it maps
 * everything it cannot read to `'UNAVAILABLE'` rather than to a value the threshold map would
 * happily call ALLOW.
 *
 * Two deliberate deviations from the design's pseudocode, both in the tightening direction:
 *
 * - **The hard rules outlive the preamble.** The pseudocode returns ASK on the first degradation
 *   it meets. Here the preamble and the two hard rules are both evaluated and the most restrictive
 *   wins, so a protected-area change still BLOCKs when the engine also reported an error. A known
 *   protected-area hit is not something an unrelated failure should be able to downgrade
 *   (Req 10.2, 10.10).
 * - **`PARTIAL_CONTEXT` is stamped on every path.** Req 3.5 asks for the code on *every* Verdict
 *   computed against a Partial_Context contract, so it is attached while the Verdict is assembled
 *   rather than at step 8, where the early returns would skip it.
 *
 * Reason codes are additive and ordered: the decision's own reasons first, then the context stamps
 * (`PARTIAL_CONTEXT`, `PREFLIGHT`), then the component diagnostics the dashboard counts
 * (`LLM_BUDGET_EXHAUSTED`, `COVERAGE_DETERMINISTIC_FALLBACK`, `BLAST_RADIUS_UNAVAILABLE`, …). The
 * two codes with a chain-level meaning — `ENGINE_ERROR` and `SCORE_UNAVAILABLE` — are *not*
 * propagated from a component, because a component that excluded itself is a handled outcome, not
 * an engine error, and the composite scorer renormalized around it. Those per-component reasons
 * stay visible in {@link Verdict.componentScores}.
 *
 * ## What the caller supplies
 *
 * Identity and time are inputs, not something a pure function can mint: `verdictId`, `createdAt`,
 * and `surface` come from the service that opened the request, and replay passes the recorded ones
 * straight back in. `Calibration_Mode` may be handed over as a boolean (as the design states) or
 * derived here from the project's recorded Verdict count against `calibrationMinimum`; see
 * {@link isCalibrationMode}.
 */

import { denyMatch, matchedRuleIds, requiresApproval, type PolicyMatch } from './policy';
import {
  COMPONENT_MISSING_REASON,
  COMPONENT_UNUSABLE_REASON,
  COVERAGE_FALLBACK_REASON,
  readCoverageProvenance,
  type ComponentScores,
} from './scoring/driftScorer';
import {
  AUTHORSHIP_TYPES,
  COMPONENT_KEYS,
  COVERAGE_PROVIDER_KINDS,
  SURFACES,
  isExcluded,
  maxAction,
  type AuthorshipType,
  type ChangeSet,
  type ComponentKey,
  type ComponentResult,
  type CoverageProviderKind,
  type DriftConfiguration,
  type DriftScoreValue,
  type IntentContract,
  type ReasonCode,
  type RecordedComponentScore,
  type Surface,
  type Verdict,
  type VerdictAction,
} from './types';

/* -------------------------------------------------------------------------- */
/* Deciding rules                                                             */
/* -------------------------------------------------------------------------- */

/**
 * The chain step a Verdict names in {@link Verdict.decidingRule} (Req 10.1).
 *
 * One constant per step that can produce the final action, so the explanation layer, the metrics
 * dashboard's `decidingRules` breakdown, and the tests all match on the same token instead of
 * three hand-written strings. A `DENY` decision carries the rule id alongside the step name — see
 * {@link policyDenyRule}.
 */
export const DECIDING_RULES = {
  /** An unhandled error was reported for this request (Req 11.2). */
  ENGINE_ERROR: 'ENGINE_ERROR',
  /** The Decision_Budget was spent before a Verdict was reached (Req 11.1). */
  DECISION_TIMEOUT: 'DECISION_TIMEOUT',
  /** The Intent_Contract holds no usable intent (Req 11.4). */
  INSUFFICIENT_INTENT: 'INSUFFICIENT_INTENT',
  /** The Change_Set references no Work_Item (Req 4.5). */
  NO_LINKED_INTENT: 'NO_LINKED_INTENT',
  /** The change touches a Protected_Area (Req 10.2). */
  PROTECTED_AREA: 'PROTECTED_AREA',
  /** A Policy_Rule with action `DENY` matched (Req 10.3). */
  POLICY_DENY: 'POLICY_DENY',
  /** Impacted non-owning teams reached `blastRadiusTeamFloor` (Req 10.4). */
  BLAST_RADIUS_FLOOR: 'BLAST_RADIUS_FLOOR',
  /** The Drift_Score mapped onto the configured thresholds (Req 10.5). */
  THRESHOLD: 'THRESHOLD',
  /** No component produced a score (Req 11.3). */
  SCORE_UNAVAILABLE: 'SCORE_UNAVAILABLE',
  /** A threshold-derived BLOCK was softened in Calibration_Mode (Req 10.6). */
  CALIBRATION_CLAMP: 'CALIBRATION_CLAMP',
  /** An unaccountable agent change was raised off ALLOW (Req 10.7). */
  AGENT_CONTAINMENT: 'AGENT_CONTAINMENT',
  /** A Policy_Rule with action `REQUIRE_APPROVAL` matched (Req 10.8). */
  POLICY_REQUIRE_APPROVAL: 'POLICY_REQUIRE_APPROVAL',
} as const;

export type DecidingRule = (typeof DECIDING_RULES)[keyof typeof DECIDING_RULES];

/** Longest rule id embedded in a deciding rule; it is a dashboard label, not an audit field. */
const MAX_NAMED_RULE_LENGTH = 80;

/**
 * The deciding rule for a `DENY` decision, naming the Policy_Rule that produced it (Req 10.3):
 * `POLICY_DENY:payments-protected`.
 *
 * The id is also recorded in {@link Verdict.matchedRules}; naming it here is what lets a reader of
 * a single BLOCK see *which* rule spoke without correlating two fields. An id longer than
 * {@link MAX_NAMED_RULE_LENGTH} is truncated, and a rule with no usable id yields the bare step
 * name, because `POLICY_DENY:` names nothing.
 */
export const policyDenyRule = (ruleId: string | undefined | null): string => {
  const id = trimmed(ruleId);

  return id === undefined
    ? DECIDING_RULES.POLICY_DENY
    : `${DECIDING_RULES.POLICY_DENY}:${id.slice(0, MAX_NAMED_RULE_LENGTH)}`;
};

/* -------------------------------------------------------------------------- */
/* Inputs                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * What the chain reads off a scoring run. A `DriftScoreResult` from the DriftScorer satisfies it
 * as-is; replay builds one from a Decision_Record's recorded Component_Scores (Req 18.2, 18.5).
 *
 * Every field is optional because the chain must still answer when scoring never happened — an
 * engine error or a spent budget can arrive before any component ran. A missing or unreadable
 * `driftScore` reads as `'UNAVAILABLE'`, which the chain answers with ASK (Req 11.3), never with a
 * score of 0.
 */
export interface DecisionScore {
  /** The composite Drift_Score, or `'UNAVAILABLE'` when every component was excluded (Req 8.2). */
  readonly driftScore?: DriftScoreValue;
  /** What each component returned; a missing key reads exactly like EXCLUDED. */
  readonly components?: ComponentScores;
  /** Which provider produced the Criteria_Coverage score, recorded on the Verdict. */
  readonly coverageProvider?: CoverageProviderKind | 'EXCLUDED';
  /** The coverage model id, when an LLM provider answered. */
  readonly coverageModel?: string;
  /** True when the fallback floor chose the coverage-excluded composite. */
  readonly coverageFallbackFloorApplied?: boolean;
}

/**
 * Everything one decision needs (Req 10, 11).
 *
 * The first four fields are the subject of the decision; the rest are facts the caller has already
 * established — policy matches from `matchPolicyRules`, the protected-area hit from
 * `protectedAreaHit`, the two degradation flags from the service that ran the request, and the
 * Verdict's identity, which a pure function cannot mint for itself.
 */
export interface DecisionInput {
  /** The contract the change is judged against. Its `status` and Context_Completeness are read. */
  readonly contract: IntentContract;
  /** The normalized Change_Set. Authorship, operator, source, and hash are read. */
  readonly changeSet: ChangeSet;
  /** The scoring run, when there was one. */
  readonly scoreResult?: DecisionScore;
  /** The Drift_Configuration in force; its version is recorded on the Verdict (Req 9.5). */
  readonly cfg: DriftConfiguration;
  /** Policy_Rules that matched, most restrictive first (Req 10.3, 10.8). */
  readonly policyMatches?: readonly PolicyMatch[];
  /** True when the change touches a Protected_Area (Req 10.2). */
  readonly protectedAreaHit?: boolean;
  /**
   * Whether the project is in Calibration_Mode (Req 10.6). When omitted it is derived from
   * {@link DecisionInput.recordedVerdictCount}; when neither is given, the project is treated as
   * calibrated, because the clamp is the one rule that softens a verdict.
   */
  readonly calibrationMode?: boolean;
  /** Verdicts already recorded for the project, compared against `calibrationMinimum`. */
  readonly recordedVerdictCount?: number;
  /** True when the Decision_Budget was exceeded (Req 11.1). */
  readonly budgetExceeded?: boolean;
  /** True when an unhandled error was caught while producing the Verdict (Req 11.2). */
  readonly engineError?: boolean;
  /**
   * Impacted non-owning teams, when the caller already knows the count. Defaults to the
   * `teamCount` the Blast_Radius component reported in its detail (Req 10.4).
   */
  readonly blastTeamCount?: number;
  /** The id the Verdict is stored under. */
  readonly verdictId: string;
  /** ISO instant for the Verdict; supplied by the caller, never read from a clock. */
  readonly createdAt: string;
  /** Which surface ran the request, and therefore which budget applied. */
  readonly surface: Surface;
  /** Overrides the Preflight_Request reading taken from `changeSet.source` (Req 17.4). */
  readonly preflight?: boolean;
}

/** The ordered decision chain: pure, synchronous, deterministic (Req 8.7, 10). */
export interface DecisionEngine {
  decide(input: DecisionInput): Verdict;
}

/* -------------------------------------------------------------------------- */
/* Reading inputs that may be damaged                                         */
/* -------------------------------------------------------------------------- */

/** A trimmed string, or undefined when the value is absent, not a string, or blank. */
function trimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const text = value.trim();

  return text.length === 0 ? undefined : text;
}

/** Keeps a score inside [0, 1] through float noise (Req 8.6). */
const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** A non-negative integer, or 0 — used for the version fields a Verdict records. */
const versionOf = (value: unknown): number =>
  isFiniteNumber(value) && value > 0 ? Math.floor(value) : 0;

const asArray = <T>(value: readonly T[] | undefined | null): readonly T[] =>
  Array.isArray(value) ? value : [];

/**
 * The Drift_Score as the chain reads it: a number in [0, 1], or `'UNAVAILABLE'`.
 *
 * Everything that is not a finite number becomes `'UNAVAILABLE'` — absent, `NaN`, `Infinity`, a
 * string, the literal `'UNAVAILABLE'` itself. This is the only conversion of a score into a number
 * in the module, which is what guarantees an unavailable score is never read as 0 and never
 * reaches the threshold map (Req 11.3).
 */
export const normalizeScore = (value: DriftScoreValue | undefined | null): DriftScoreValue =>
  isFiniteNumber(value) ? clamp01(value) : 'UNAVAILABLE';

/* -------------------------------------------------------------------------- */
/* Step 4: the threshold map (Req 10.5)                                       */
/* -------------------------------------------------------------------------- */

/**
 * The ASK and BLOCK thresholds as the map applies them.
 *
 * `validateConfiguration` already guarantees `0 <= ask < block <= 1` (Req 9.2), so this only has
 * to decide what an unvalidated or half-migrated configuration means. Both fallbacks go in the
 * tightening direction: an unreadable ASK threshold becomes 0, so any available score is at least
 * ASK, and an unreadable or non-greater BLOCK threshold collapses onto ASK, so the ASK band
 * vanishes rather than widening. A damaged configuration can make the guard stricter than its
 * admin intended; it cannot make it wave a change through.
 */
const thresholdsOf = (cfg: DriftConfiguration): { ask: number; block: number } => {
  const ask = isFiniteNumber(cfg?.askThreshold) ? clamp01(cfg.askThreshold) : 0;
  const configured = cfg?.blockThreshold;
  const block = isFiniteNumber(configured) ? clamp01(configured) : ask;

  return { ask, block: Math.max(ask, block) };
};

/**
 * The threshold map: ALLOW below the ASK threshold, ASK in `[ask, block)`, BLOCK at or above the
 * BLOCK threshold (Req 10.5).
 *
 * Monotonically non-decreasing in `score` under ALLOW < ASK < BLOCK, which is the half of
 * post-threshold monotonicity the map itself owns (Req 10.9). `'UNAVAILABLE'` is not a score and
 * is not accepted here — the chain answers it with ASK + `SCORE_UNAVAILABLE` before reaching the
 * map (Req 11.3).
 */
export const mapScoreToAction = (score: number, cfg: DriftConfiguration): VerdictAction => {
  const { ask, block } = thresholdsOf(cfg);
  const value = isFiniteNumber(score) ? clamp01(score) : 1;

  if (value < ask) {
    return 'ALLOW';
  }

  return value < block ? 'ASK' : 'BLOCK';
};

/* -------------------------------------------------------------------------- */
/* Step 5: Calibration_Mode (Req 10.6)                                        */
/* -------------------------------------------------------------------------- */

/**
 * Whether a project with `recordedVerdictCount` Verdicts is still in Calibration_Mode: fewer
 * recorded Verdicts than `calibrationMinimum` (default 20).
 *
 * An unreadable count answers `false`. Calibration_Mode is the only state that *softens* a verdict,
 * so "we do not know how much history this project has" must not be the state that softens it.
 */
export const isCalibrationMode = (
  recordedVerdictCount: number | undefined | null,
  cfg: DriftConfiguration,
): boolean => {
  if (!isFiniteNumber(recordedVerdictCount) || recordedVerdictCount < 0) {
    return false;
  }

  const minimum = cfg?.calibrationMinimum;

  return isFiniteNumber(minimum) && Math.floor(recordedVerdictCount) < minimum;
};

/** An explicit `calibrationMode` wins; otherwise the recorded count decides. */
const calibrating = (input: DecisionInput): boolean =>
  typeof input.calibrationMode === 'boolean'
    ? input.calibrationMode
    : isCalibrationMode(input.recordedVerdictCount, input.cfg);

/* -------------------------------------------------------------------------- */
/* Step 3: the blast-radius floor (Req 10.4)                                  */
/* -------------------------------------------------------------------------- */

/** The `teamCount` the Blast_Radius component reported, read structurally off its detail. */
const reportedTeamCount = (components: ComponentScores | undefined): number => {
  const detail = components?.blast?.detail;

  if (typeof detail !== 'object' || detail === null) {
    return 0;
  }

  const count = (detail as { teamCount?: unknown }).teamCount;

  return isFiniteNumber(count) && count > 0 ? Math.floor(count) : 0;
};

/**
 * Impacted non-owning teams for this decision: the caller's count when it supplied one, otherwise
 * the `teamCount` in the Blast_Radius component's detail, which the component states explicitly
 * for exactly this purpose (Req 10.4).
 */
export const blastTeamCount = (input: DecisionInput): number =>
  isFiniteNumber(input.blastTeamCount) && input.blastTeamCount > 0
    ? Math.floor(input.blastTeamCount)
    : reportedTeamCount(input.scoreResult?.components);

/**
 * True when impacted non-owning teams reach `blastRadiusTeamFloor`, which floors the verdict at
 * ASK (Req 10.4).
 *
 * `validateConfiguration` requires a positive integer (Req 9.2); an unreadable or non-positive one
 * is read as 1, so *any* cross-team reach floors at ASK. Zero impacted teams never floors whatever
 * the configuration says: there is no cross-team reach to floor on, and a floor that fires on a
 * change nobody else owns would make every Verdict an ASK.
 */
const blastFloorBinds = (teamCount: number, cfg: DriftConfiguration): boolean => {
  const configured = cfg?.blastRadiusTeamFloor;
  const floor = isFiniteNumber(configured) && configured >= 1 ? Math.floor(configured) : 1;

  return teamCount >= 1 && teamCount >= floor;
};

/* -------------------------------------------------------------------------- */
/* Step 6: agent containment (Req 10.7)                                       */
/* -------------------------------------------------------------------------- */

const isAuthorshipType = (value: unknown): value is AuthorshipType =>
  (AUTHORSHIP_TYPES as readonly unknown[]).includes(value);

/**
 * The Change_Set's Authorship_Type. An unreadable value is recorded as `MIXED`: the chain must put
 * *something* on the Verdict, and of the three readings the one that keeps agent containment in
 * play is the only safe guess (Req 10.7).
 */
const authorshipOf = (changeSet: ChangeSet | undefined): AuthorshipType =>
  isAuthorshipType(changeSet?.authorshipType) ? changeSet.authorshipType : 'MIXED';

/**
 * True when the change is agent-authored with no accountable human: Authorship_Type AGENT or
 * MIXED and an Agent_Operator of `UNRESOLVED` (Req 4.4, 10.7).
 *
 * A null or blank operator on an AGENT/MIXED set reads the same way. `null` is the HUMAN reading
 * (see {@link ChangeSet.agentOperator}), so on an agent change it means no operator was recorded
 * at all — which is what `UNRESOLVED` says in words.
 *
 * Note what this does *not* read: the actor's origin. A Rovo action or MCP tool call asking about
 * someone else's human-authored pull request is a read, not an agent change, and the ingestor
 * already marks genuinely agent-sourced work AGENT with the authenticated caller as its operator
 * (Req 17.2). Containment keys on the change, not on who asked about it.
 */
const agentUnaccountable = (changeSet: ChangeSet | undefined): boolean => {
  const authorship = authorshipOf(changeSet);

  if (authorship === 'HUMAN') {
    return false;
  }

  const operator = changeSet?.agentOperator;

  return operator === 'UNRESOLVED' || trimmed(operator) === undefined;
};

/* -------------------------------------------------------------------------- */
/* Reason codes                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Component reasons that are propagated onto the Verdict.
 *
 * These describe a *provider* outcome — the LLM timed out, the spend guard refused the call, the
 * Teamwork Graph would not answer — and the dashboard counts them (Req 19). `ENGINE_ERROR` and
 * `SCORE_UNAVAILABLE` are deliberately absent: both have a chain-level meaning (Req 11.2, 11.3),
 * and a single component excluding itself is a handled outcome the composite renormalized around,
 * not a failure of the decision. Those reasons remain on
 * {@link Verdict.componentScores}, where they describe the component they belong to.
 */
const PROPAGATED_COMPONENT_REASONS: readonly ReasonCode[] = [
  'LLM_TIMEOUT',
  'LLM_INVALID_RESPONSE',
  'LLM_DISABLED',
  'LLM_BUDGET_EXHAUSTED',
  'LLM_DAILY_CAP',
  'BLAST_RADIUS_UNAVAILABLE',
  COVERAGE_FALLBACK_REASON,
];

/** Diagnostics from the scoring run, in `COMPONENT_KEYS` order (Req 8.7). */
const componentDiagnostics = (score: DecisionScore | undefined): ReasonCode[] => {
  const components = score?.components;
  const codes: ReasonCode[] = [];

  for (const key of COMPONENT_KEYS) {
    const reason = components?.[key]?.reason;

    if (reason !== undefined && PROPAGATED_COMPONENT_REASONS.includes(reason)) {
      codes.push(reason);
    }
  }

  // The fallback is also signalled through the coverage component's detail, and the fallback floor
  // only arms when it was used, so both readings are honoured (see `readCoverageProvenance`).
  if (
    readCoverageProvenance(components?.criteria).fallbackUsed ||
    score?.coverageFallbackFloorApplied === true
  ) {
    codes.push(COVERAGE_FALLBACK_REASON);
  }

  return codes;
};

/** Deduplicated, insertion-ordered: a code repeated by two steps is recorded once. */
const orderedUnique = (codes: readonly ReasonCode[]): ReasonCode[] => [...new Set(codes)];

/* -------------------------------------------------------------------------- */
/* Recorded Component_Scores                                                  */
/* -------------------------------------------------------------------------- */

const recordOne = (result: ComponentResult | undefined): RecordedComponentScore => {
  if (result == null) {
    return { value: 'EXCLUDED', reason: COMPONENT_MISSING_REASON };
  }

  const { value, reason } = result;

  if (isExcluded(value) || !isFiniteNumber(value)) {
    return {
      value: 'EXCLUDED',
      reason: reason ?? (isExcluded(value) ? COMPONENT_MISSING_REASON : COMPONENT_UNUSABLE_REASON),
    };
  }

  return reason === undefined ? { value: clamp01(value) } : { value: clamp01(value), reason };
};

/**
 * The JSON-safe Component_Score breakdown a Verdict carries (Req 18.2).
 *
 * All three keys are always present, in `COMPONENT_KEYS` order, with the in-memory `EXCLUDED`
 * symbol rendered as the string `'EXCLUDED'`. Component `detail` is dropped: the Verdict is
 * persisted and rendered, and the evidence behind a score belongs to the request that computed it,
 * not to the audit record (Req 22.3).
 */
export const recordComponentScores = (
  components: ComponentScores | undefined,
): Record<ComponentKey, RecordedComponentScore> => {
  const recorded = {} as Record<ComponentKey, RecordedComponentScore>;

  for (const key of COMPONENT_KEYS) {
    recorded[key] = recordOne(components?.[key]);
  }

  return recorded;
};

/* -------------------------------------------------------------------------- */
/* The chain                                                                  */
/* -------------------------------------------------------------------------- */

/** One step's contribution: the action it argues for, the rule that names it, and why. */
interface ChainStep {
  readonly action: VerdictAction;
  readonly rule: string;
  readonly reason?: ReasonCode;
}

/**
 * The step that decided a set of simultaneous steps: the most restrictive, and on a tie the
 * earliest in chain order, so the Verdict names the first rule that reached that action.
 */
const decidingStep = (steps: readonly ChainStep[]): ChainStep =>
  steps.reduce((worst, next) =>
    maxAction(worst.action, next.action) === worst.action ? worst : next,
  );

const KNOWN_PROVIDERS: readonly unknown[] = [...COVERAGE_PROVIDER_KINDS, 'EXCLUDED'];
const KNOWN_SURFACES: readonly unknown[] = SURFACES;

/**
 * Produces the Verdict for one decision (Req 10, 11).
 *
 * Pure and synchronous: the same `input` always yields the same Verdict, field for field, which is
 * what replay relies on (Req 18.5). See the module header for the chain, the floor discipline, and
 * the two deviations from the design's pseudocode.
 */
export const decide = (input: DecisionInput): Verdict => {
  const { cfg, contract, changeSet } = input;
  const matches = asArray(input.policyMatches);
  const score = normalizeScore(input.scoreResult?.driftScore);

  /** Reasons in the order the chain produced them; stamps and diagnostics are appended last. */
  const reasons: ReasonCode[] = [];

  const finish = (step: ChainStep, action: VerdictAction): Verdict => {
    const preflight = input.preflight ?? changeSet?.source === 'PREFLIGHT';
    const provider = input.scoreResult?.coverageProvider;
    const model = trimmed(input.scoreResult?.coverageModel);
    const surface = KNOWN_SURFACES.includes(input.surface) ? input.surface : 'ASYNC';

    const verdict: Verdict = {
      id: trimmed(input.verdictId) ?? '',
      action,
      driftScore: score,
      componentScores: recordComponentScores(input.scoreResult?.components),
      matchedRules: matchedRuleIds(matches),
      reasonCodes: orderedUnique([
        ...reasons,
        // Req 3.5: on every Verdict computed against a Partial_Context contract, failure paths
        // included — which is why it is stamped here rather than at step 8 of the pseudocode.
        ...(contract?.contextCompleteness?.partial === true
          ? (['PARTIAL_CONTEXT'] as ReasonCode[])
          : []),
        ...(preflight ? (['PREFLIGHT'] as ReasonCode[]) : []),
        ...componentDiagnostics(input.scoreResult),
      ]),
      decidingRule: step.rule,
      contractVersion: versionOf(contract?.version),
      contractHash: trimmed(contract?.contentHash) ?? '',
      changeSetHash: trimmed(changeSet?.changeSetHash) ?? '',
      configVersion: versionOf(cfg?.version),
      authorshipType: authorshipOf(changeSet),
      preflight,
      coverageProvider: KNOWN_PROVIDERS.includes(provider)
        ? (provider as CoverageProviderKind | 'EXCLUDED')
        : 'EXCLUDED',
      coverageFallbackFloorApplied: input.scoreResult?.coverageFallbackFloorApplied === true,
      surface,
      createdAt: trimmed(input.createdAt) ?? '',
    };

    return model === undefined ? verdict : { ...verdict, coverageModel: model };
  };

  /* --- Steps 1–2: the hard rules (Req 10.2, 10.3, 10.10) ------------------ */

  const deny = denyMatch(matches);
  const hardRules: ChainStep[] = [];

  if (input.protectedAreaHit === true) {
    hardRules.push({
      action: 'BLOCK',
      rule: DECIDING_RULES.PROTECTED_AREA,
      reason: 'PROTECTED_AREA',
    });
  }

  if (deny !== null) {
    hardRules.push({
      action: 'BLOCK',
      rule: policyDenyRule(deny.ruleId),
      reason: 'POLICY_DENY',
    });
  }

  /* --- Step 0: the fail-safe preamble (Req 4.5, 11.1, 11.2, 11.4) --------- */

  const failSafe: ChainStep[] = [];

  if (input.engineError === true) {
    failSafe.push({ action: 'ASK', rule: DECIDING_RULES.ENGINE_ERROR, reason: 'ENGINE_ERROR' });
  }

  if (input.budgetExceeded === true) {
    failSafe.push({
      action: 'ASK',
      rule: DECIDING_RULES.DECISION_TIMEOUT,
      reason: 'DECISION_TIMEOUT',
    });
  }

  if (contract?.status === 'INSUFFICIENT_INTENT') {
    failSafe.push({
      action: 'ASK',
      rule: DECIDING_RULES.INSUFFICIENT_INTENT,
      reason: 'INSUFFICIENT_INTENT',
    });
  }

  if (trimmed(changeSet?.workItemKey) === undefined) {
    failSafe.push({
      action: 'ASK',
      rule: DECIDING_RULES.NO_LINKED_INTENT,
      reason: 'NO_LINKED_INTENT',
    });
  }

  // A degraded request stops scoring — the score it would read cannot be trusted — but the hard
  // rules still apply, and the most restrictive answer wins. Every branch here is ASK or BLOCK
  // (Req 11.5), and each applicable degradation is recorded, not only the first.
  if (failSafe.length > 0 || hardRules.length > 0) {
    const steps = [...failSafe, ...hardRules];

    for (const step of steps) {
      if (step.reason !== undefined) {
        reasons.push(step.reason);
      }
    }

    const step = decidingStep(steps);

    return finish(step, step.action);
  }

  /* --- Step 4: the threshold map, or an unavailable score (Req 10.5, 11.3) */

  const base: ChainStep =
    score === 'UNAVAILABLE'
      ? {
          action: 'ASK',
          rule: DECIDING_RULES.SCORE_UNAVAILABLE,
          reason: 'SCORE_UNAVAILABLE',
        }
      : { action: mapScoreToAction(score, cfg), rule: DECIDING_RULES.THRESHOLD };

  /* --- Step 5: the Calibration_Mode clamp (Req 10.6) ---------------------- */

  // The one softening rule in the chain, and the only place a BLOCK becomes an ASK. It rewrites
  // the threshold map's own contribution, so the floors below still apply to the softened value
  // and a BLOCK from any other source is structurally out of its reach (Req 10.6, 10.10).
  const clamp =
    base.action === 'BLOCK' && base.rule === DECIDING_RULES.THRESHOLD && calibrating(input);

  const effectiveBase: ChainStep = clamp
    ? {
        action: 'ASK',
        rule: DECIDING_RULES.CALIBRATION_CLAMP,
        reason: 'CALIBRATION_CLAMP',
      }
    : base;

  if (effectiveBase.reason !== undefined) {
    reasons.push(effectiveBase.reason);
  }

  /* --- Steps 3, 6–8: floors, which can only tighten (Req 10.4, 10.7–10.9) - */

  let action = effectiveBase.action;
  let deciding = effectiveBase;

  /** Applies one floor. A floor that does not raise the action changes nothing, not even a reason. */
  const applyFloor = (floor: ChainStep | null): void => {
    if (floor === null) {
      return;
    }

    const tightened = maxAction(action, floor.action);

    if (tightened === action) {
      return;
    }

    action = tightened;
    deciding = floor;

    if (floor.reason !== undefined) {
      reasons.push(floor.reason);
    }
  };

  applyFloor(
    blastFloorBinds(blastTeamCount(input), cfg)
      ? { action: 'ASK', rule: DECIDING_RULES.BLAST_RADIUS_FLOOR }
      : null,
  );

  applyFloor(
    agentUnaccountable(changeSet)
      ? {
          action: 'ASK',
          rule: DECIDING_RULES.AGENT_CONTAINMENT,
          reason: 'AGENT_CONTAINMENT',
        }
      : null,
  );

  applyFloor(
    requiresApproval(matches)
      ? {
          action: 'ASK',
          rule: DECIDING_RULES.POLICY_REQUIRE_APPROVAL,
          reason: 'POLICY_REQUIRE_APPROVAL',
        }
      : null,
  );

  return finish(deciding, action);
};

/** The chain behind the {@link DecisionEngine} interface, for the composition root to inject. */
export const createDecisionEngine = (): DecisionEngine => ({ decide });
