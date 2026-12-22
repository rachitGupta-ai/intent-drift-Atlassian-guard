/**
 * The composite Drift_Score and the Drift_Scorer (Req 8).
 *
 * Three components measure three different kinds of divergence — how far a change strays from the
 * Declared_Areas its work item authorizes (`scope`), how much of the Acceptance_Criteria it leaves
 * unaddressed (`criteria`), and how far outside its own team it reaches (`blast`). This module
 * turns whichever of them answered into one number in [0, 1], and that number is the only thing
 * the decision chain's threshold map reads.
 *
 * ## Renormalization, not substitution
 *
 * A component that cannot answer returns `EXCLUDED` rather than a score (Req 8.2). The composite
 * then drops its weight and divides by the weights that remain, so an unavailable component widens
 * the influence of the others instead of contributing a made-up value (Req 8.1). The alternative —
 * substituting 0 for a component that did not run — would read as *no drift detected*, which is
 * precisely the reading a degraded run has not earned.
 *
 * The same reasoning decides the all-excluded case. When nothing answered, the score is
 * `'UNAVAILABLE'` (Req 8.2), never 0: the decision chain reads an unavailable score as ASK with
 * `SCORE_UNAVAILABLE` (Req 11.3), while a 0 would map straight to ALLOW.
 *
 * ## What each layer owns
 *
 * The design states the composite as one block of pseudocode. It is split here into three pure
 * steps so each can be tested, replayed, and reasoned about on its own:
 *
 * | Step | Function | What it decides |
 * |---|---|---|
 * | 1 | {@link compositeScore} | the renormalized weighted mean over components that contributed |
 * | 2 | {@link computeDriftScore} | the fallback floor, then the Authorship_Risk_Adjuster |
 * | 3 | {@link createDriftScorer} | running the components concurrently under a shared deadline |
 *
 * Step 2 is what replay re-runs (Req 18.5): a Decision_Record carries the recorded Component_Scores
 * and the configuration version, which is everything {@link computeDriftScore} needs, so a verdict
 * can be recomputed without calling a provider or re-reading the Teamwork Graph.
 *
 * ## The fallback floor
 *
 * When the Criteria_Coverage score came from the DETERMINISTIC fallback — the LLM timed out,
 * returned malformed JSON, or the spend guard refused the call — the composite is computed twice,
 * once with the fallback score and once with coverage `EXCLUDED`, and the more restrictive value
 * wins (`'UNAVAILABLE'` outranks every number — see {@link computeDriftScore}). A
 * degraded run therefore never produces a *looser* verdict than the plain excluded-component
 * behaviour it replaced (Req 11.5). Without the floor, a cheap token-overlap assessment that
 * happened to score low could pull a composite down past the ASK threshold, and a budget outage
 * would read as an improvement.
 *
 * ## Components are injected
 *
 * The scorer holds {@link ScoringComponent}s handed to it, never modules it imports. Scope,
 * criteria, and blast each need something different — nothing, a coverage provider plus a cache
 * and a spend guard, a Teamwork Graph resolver — and wiring them is the composition root's job.
 * Injection is also what makes ablation and the evaluation harness cheap: swap one component for a
 * stub and the rest of the pipeline is untouched.
 *
 * Pure and platform-free. Components are awaited but time is only ever read through the injected
 * {@link Deadline}'s clock, iteration follows the fixed `COMPONENT_KEYS` order rather than any
 * object's key order, and no sort is locale-dependent — so identical inputs always produce an
 * identical score (Req 8.5, 8.7).
 */

import type { ChangeSetDraft } from '../changeSet';
import { componentAllotment, type Deadline } from '../deadline';
import {
  COMPONENT_KEYS,
  COVERAGE_PROVIDER_KINDS,
  EXCLUDED,
  isExcluded,
  type Actor,
  type AgentRiskMarker,
  type ChangeSet,
  type ComponentKey,
  type ComponentResult,
  type CoverageProviderKind,
  type DriftConfiguration,
  type DriftScoreValue,
  type IntentContract,
  type ReasonCode,
} from '../types';
import { adjustDriftScore } from './authorshipRisk';

/* -------------------------------------------------------------------------- */
/* Contracts                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * One member of the three-component scorer (Req 8.1).
 *
 * Every component receives the same five inputs whether it needs them or not, which is what lets
 * the scorer treat them uniformly: `scopeMismatchComponent` ignores the configuration, the
 * deadline, and the actor, and satisfies this interface by declaring only the parameters it reads.
 *
 * Two obligations, both of which the scorer enforces anyway because a component is allowed to be
 * imperfect and a verdict is not:
 *
 * - **Resolve, do not reject.** A component converts its own failures into `EXCLUDED` with a
 *   Reason_Code. The scorer catches a thrown error and reads it the same way (Req 8.2), so a
 *   defect in one component costs its weight rather than the whole request.
 * - **Respect the deadline.** The shared {@link Deadline} is the request's Decision_Budget
 *   (Req 11.1). Criteria_Coverage is handed a narrowed deadline covering its allotment of that
 *   budget (Req 6.4); the other two are pure arithmetic and get the full one.
 */
export interface ScoringComponent {
  readonly key: ComponentKey;
  score(
    contract: IntentContract,
    changeSet: ChangeSet,
    cfg: DriftConfiguration,
    deadline: Deadline,
    actor: Actor,
  ): Promise<ComponentResult>;
}

/**
 * Component_Scores keyed by component, as produced by a scoring run or read back from a
 * Decision_Record for replay (Req 18.5). A missing key reads exactly like `EXCLUDED`: the
 * component contributed nothing.
 */
export type ComponentScores = Readonly<Partial<Record<ComponentKey, ComponentResult>>>;

/**
 * What the Criteria_Coverage component reports about *how* its score was produced, read off its
 * `ComponentResult.detail` (Req 6.1).
 *
 * The scorer needs three facts from it: which provider answered and which model it used, both of
 * which are recorded on the Verdict so a replay knows what it is reproducing, and whether the
 * score came from the fallback, which is what arms the fallback floor.
 */
export interface CoverageProvenance {
  /** The provider that produced the assessment, when the component named one. */
  provider?: CoverageProviderKind;
  /** The model id, when an LLM provider answered; absent for DETERMINISTIC and STUB. */
  model?: string;
  /** True when the score came from the DETERMINISTIC fallback rather than the primary provider. */
  fallbackUsed: boolean;
}

/** A Drift_Score with everything the Verdict records about how it was reached (Req 8.1–8.6). */
export interface DriftScoreComputation {
  /** The final score the threshold map reads: post-floor, post-adjuster (Req 8.1, 8.2). */
  driftScore: DriftScoreValue;
  /** The score handed to the Authorship_Risk_Adjuster; `driftScore >= this` always (Req 8.4). */
  preAdjustmentScore: DriftScoreValue;
  /** Agent_Risk_Markers on the Change_Set, reported whether or not they cost anything (Req 8.3). */
  riskMarkers: AgentRiskMarker[];
  /** Recorded on the Verdict; `'EXCLUDED'` when no coverage score reached the composite. */
  coverageProvider: CoverageProviderKind | 'EXCLUDED';
  /** Recorded on the Verdict; absent for DETERMINISTIC, STUB, and EXCLUDED coverage. */
  coverageModel?: string;
  /**
   * True when the fallback floor chose the coverage-excluded composite over the fallback score,
   * including when that composite is `'UNAVAILABLE'`.
   */
  coverageFallbackFloorApplied: boolean;
}

/** A completed scoring run: the computation, plus what each component returned. */
export interface DriftScoreResult extends DriftScoreComputation {
  /** Every key is present; a component that did not run reads as `EXCLUDED` with a reason. */
  components: Record<ComponentKey, ComponentResult>;
}

/** Runs the three scoring components and composes their scores into one Drift_Score (Req 8). */
export interface DriftScorer {
  score(
    contract: IntentContract,
    changeSet: ChangeSet,
    cfg: DriftConfiguration,
    deadline: Deadline,
    actor: Actor,
  ): Promise<DriftScoreResult>;
}

/* -------------------------------------------------------------------------- */
/* Reason codes                                                               */
/* -------------------------------------------------------------------------- */

/**
 * `ReasonCode` has no member for "this component was switched off", "the composition root never
 * wired it", or "it returned something that is not a score". All three mean the same thing to a
 * reader of the Verdict — the component produced no usable score — so all three cite
 * `SCORE_UNAVAILABLE`, and they are named separately here so the scorer's reasoning stays legible
 * and the decision and explanation layers can match on a constant rather than a string.
 */
export const COMPONENT_DISABLED_REASON: ReasonCode = 'SCORE_UNAVAILABLE';

/** EXCLUDED because no component was registered for the key (Req 8.2). */
export const COMPONENT_MISSING_REASON: ReasonCode = 'SCORE_UNAVAILABLE';

/** EXCLUDED because the component returned a value that is not a Component_Score. */
export const COMPONENT_UNUSABLE_REASON: ReasonCode = 'SCORE_UNAVAILABLE';

/**
 * EXCLUDED because the component threw. A component is contracted to report failure rather than
 * raise it, so reaching here is a defect in the component — `ENGINE_ERROR` says so, and keeps it
 * distinguishable in the audit trail from an orderly exclusion.
 */
export const COMPONENT_ERROR_REASON: ReasonCode = 'ENGINE_ERROR';

/**
 * The canonical signal that a coverage score came from the DETERMINISTIC fallback: the chain tags
 * its outcome with this Reason_Code (see the design's fallback chain), and it is what arms the
 * fallback floor.
 */
export const COVERAGE_FALLBACK_REASON: ReasonCode = 'COVERAGE_DETERMINISTIC_FALLBACK';

/* -------------------------------------------------------------------------- */
/* Reading a configuration that may be damaged                                */
/* -------------------------------------------------------------------------- */

const KNOWN_KEYS: readonly string[] = COMPONENT_KEYS;
const KNOWN_PROVIDERS: readonly string[] = COVERAGE_PROVIDER_KINDS;

/** Keeps a score inside [0, 1] through float noise and non-finite arithmetic (Req 8.6). */
const clamp01 = (value: number): number => {
  if (!Number.isFinite(value)) {
    return value === Number.POSITIVE_INFINITY ? 1 : 0;
  }

  return Math.min(1, Math.max(0, value));
};

/**
 * The components switched off for ablation (Req 8.8).
 *
 * A `disabledComponents` that is not an array, or that names something outside `COMPONENT_KEYS`,
 * disables nothing rather than throwing: `validateConfiguration` already rejects both, and a
 * configuration that slipped past it should still produce a verdict.
 */
const disabledKeys = (cfg: DriftConfiguration): ReadonlySet<ComponentKey> => {
  const configured = cfg?.disabledComponents;

  if (!Array.isArray(configured)) {
    return new Set();
  }

  return new Set(configured.filter((key): key is ComponentKey => KNOWN_KEYS.includes(key)));
};

/**
 * A component's configured weight as a usable non-negative number; anything else reads as 0.
 *
 * A zero weight says the installation assigned this component no influence, which is
 * arithmetically the same statement as excluding it: it contributes nothing to the numerator and
 * nothing to the denominator. Treating it as a contributor would make `0 / 0` reachable, and
 * answering that with a mean the admin explicitly weighted away would be worse than answering
 * `'UNAVAILABLE'`.
 */
const weightOf = (cfg: DriftConfiguration, key: ComponentKey): number => {
  const weight = cfg?.weights?.[key];

  return typeof weight === 'number' && Number.isFinite(weight) && weight > 0 ? weight : 0;
};

/**
 * The bounded numeric value a Component_Score contributes, or `null` when it contributes nothing:
 * the component is absent, it returned `EXCLUDED` (Req 8.2), or it returned something that is not
 * a finite number.
 *
 * An out-of-range number is clamped rather than dropped. A value outside [0, 1] is a defect in the
 * component, not a signal, and clamping keeps the composite bounded (Req 8.6) without discarding
 * evidence the component did mean to report.
 */
const contributedValue = (result: ComponentResult | undefined): number | null => {
  if (result == null) {
    return null;
  }

  const { value } = result;

  if (isExcluded(value) || typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }

  return clamp01(value);
};

/** True when `key` reaches the composite: enabled, weighted, and carrying a usable score. */
const contributes = (
  components: ComponentScores,
  cfg: DriftConfiguration,
  key: ComponentKey,
  disabled: ReadonlySet<ComponentKey> = disabledKeys(cfg),
): boolean =>
  !disabled.has(key) && weightOf(cfg, key) > 0 && contributedValue(components[key]) !== null;

/* -------------------------------------------------------------------------- */
/* Step 1: the renormalized weighted mean (Req 8.1, 8.2, 8.6, 8.8)            */
/* -------------------------------------------------------------------------- */

/**
 * The composite Drift_Score: the weighted sum of the Component_Scores that contributed, divided by
 * the sum of *their* weights (Req 8.1).
 *
 * A component is dropped when it returned `EXCLUDED` (Req 8.2), when `disabledComponents` switched
 * it off for ablation (Req 8.8), or when its configured weight is 0 — see {@link weightOf}. When
 * nothing is left, the result is `'UNAVAILABLE'` rather than a number, which the decision chain
 * reads as ASK with `SCORE_UNAVAILABLE` (Req 11.3).
 *
 * Deterministic by construction (Req 8.5, 8.7): the sum walks `COMPONENT_KEYS` in declaration
 * order rather than the argument's key order, so floating-point accumulation is identical for
 * records built in any order; nothing here reads a clock, a random source, or a hash's iteration
 * order. The result is bounded in [0, 1] because it is a convex combination of values already
 * clamped to that range (Req 8.6).
 *
 * This is the plain mean only. The fallback floor and the Authorship_Risk_Adjuster are applied by
 * {@link computeDriftScore}, which keeps the pre-adjustment score visible for the invariant in
 * Req 8.4.
 */
export const compositeScore = (
  components: ComponentScores,
  cfg: DriftConfiguration,
): DriftScoreValue => {
  const disabled = disabledKeys(cfg);
  let weighted = 0;
  let weights = 0;

  for (const key of COMPONENT_KEYS) {
    if (disabled.has(key)) {
      continue;
    }

    const value = contributedValue(components[key]);
    const weight = weightOf(cfg, key);

    if (value === null || weight === 0) {
      continue;
    }

    weighted += weight * value;
    weights += weight;
  }

  return weights > 0 ? clamp01(weighted / weights) : 'UNAVAILABLE';
};

/* -------------------------------------------------------------------------- */
/* Coverage provenance                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Field names {@link readCoverageProvenance} accepts for each fact.
 *
 * The Criteria_Coverage component owns the shape of its own `detail`, and `detail` is typed
 * `unknown` precisely so a component can carry evidence the scorer does not model. Reading a small
 * set of names structurally keeps the two modules independent: the scorer never imports the
 * coverage chain, and the coverage chain is free to name its detail fields in its own idiom.
 *
 * The fallback signal has a reliable fallback of its own — the `COVERAGE_DETERMINISTIC_FALLBACK`
 * Reason_Code the design requires the chain to attach — so a boolean under an unrecognized name
 * costs nothing.
 */
const PROVIDER_FIELDS: readonly string[] = ['coverageProvider', 'provider'];
const MODEL_FIELDS: readonly string[] = ['coverageModel', 'model'];
const FALLBACK_FIELDS: readonly string[] = [
  'coverageFallbackApplied',
  'coverageFallbackUsed',
  'fallbackApplied',
  'fallbackUsed',
];
const REASON_FIELDS: readonly string[] = ['reasonCodes', 'reasons'];

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** The first of `names` the record actually carries, skipping `null` and `undefined`. */
const firstOf = (record: Record<string, unknown> | null, names: readonly string[]): unknown => {
  if (record === null) {
    return undefined;
  }

  for (const name of names) {
    const value = record[name];

    if (value !== undefined && value !== null) {
      return value;
    }
  }

  return undefined;
};

const trimmed = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const text = value.trim();

  return text.length > 0 ? text : undefined;
};

/**
 * Reads the coverage provenance off a Criteria_Coverage `ComponentResult` (Req 6.1).
 *
 * Nothing here is required: a component that reports only a score yields an empty provenance, and
 * the scorer then records the configured provider and applies no floor. Unrecognized provider
 * strings are dropped rather than passed through, so the Verdict's `coverageProvider` always holds
 * a real `CoverageProviderKind` or `'EXCLUDED'`.
 */
export const readCoverageProvenance = (
  result: ComponentResult | undefined,
): CoverageProvenance => {
  const detail = asRecord(result?.detail);

  const provider = trimmed(firstOf(detail, PROVIDER_FIELDS));
  const reasons = firstOf(detail, REASON_FIELDS);
  const taggedFallback =
    result?.reason === COVERAGE_FALLBACK_REASON ||
    (Array.isArray(reasons) && reasons.includes(COVERAGE_FALLBACK_REASON));

  return {
    provider:
      provider !== undefined && KNOWN_PROVIDERS.includes(provider)
        ? (provider as CoverageProviderKind)
        : undefined,
    model: trimmed(firstOf(detail, MODEL_FIELDS)),
    fallbackUsed: firstOf(detail, FALLBACK_FIELDS) === true || taggedFallback,
  };
};

/* -------------------------------------------------------------------------- */
/* Step 2: fallback floor and authorship uplift (Req 8.3, 8.4)                */
/* -------------------------------------------------------------------------- */

/**
 * The Drift_Score from a set of Component_Scores: the composite, the fallback floor, then the
 * Authorship_Risk_Adjuster (Req 8.1–8.6).
 *
 * Pure and synchronous over recorded data, which is what makes it the replay entry point: a
 * Decision_Record's component scores plus the Drift_Configuration version it cites reproduce the
 * original `driftScore` exactly, with no provider call (Req 18.5).
 *
 * The three steps, in order:
 *
 * 1. **Composite** — {@link compositeScore} over the components that contributed.
 * 2. **Fallback floor** — when the coverage score came from the DETERMINISTIC fallback, the
 *    composite is recomputed with coverage `EXCLUDED` and the more restrictive of the two wins, so
 *    a degraded LLM path cannot score looser than dropping the component would have (Req 11.5).
 *    No floor applies when `DETERMINISTIC` is the configured primary provider: nothing failed, so
 *    there is no degradation to protect against. `'UNAVAILABLE'` ranks above every number, since
 *    the decision chain turns it into ASK with `SCORE_UNAVAILABLE` and never ALLOW: when the
 *    coverage-excluded composite is `'UNAVAILABLE'` — coverage was the only contributor — the
 *    floor makes the score `'UNAVAILABLE'` too, rather than letting a cheap fallback assessment
 *    be the sole basis for a verdict that excluding coverage would have held at ASK. The fallback
 *    assessment is not lost: it stays on `components.criteria`, and `coverageProvider` and
 *    `coverageModel` still describe it.
 * 3. **Authorship uplift** — {@link adjustDriftScore}, which raises the score for an AGENT/MIXED
 *    Change_Set carrying Agent_Risk_Markers and never lowers it (Req 8.3, 8.4). It runs last so
 *    the uplift applies to the floored composite rather than being diluted by renormalization, and
 *    `preAdjustmentScore` is returned alongside so the never-lowers invariant stays checkable.
 *
 * @param components Component_Scores from a scoring run or a Decision_Record.
 * @param changeSet the Change_Set being scored; read only for authorship and risk markers. A
 *   normalized `ChangeSet` satisfies the draft type as-is.
 * @param cfg the Drift_Configuration in force, whose version the Verdict records (Req 9.5).
 */
export const computeDriftScore = (
  components: ComponentScores,
  changeSet: ChangeSetDraft,
  cfg: DriftConfiguration,
): DriftScoreComputation => {
  const disabled = disabledKeys(cfg);
  const withFallback = compositeScore(components, cfg);

  const provenance = readCoverageProvenance(components.criteria);
  const coverageContributed = contributes(components, cfg, 'criteria', disabled);

  let preAdjustmentScore = withFallback;
  let coverageFallbackFloorApplied = false;

  if (
    coverageContributed &&
    provenance.fallbackUsed &&
    cfg?.coverageProvider !== 'DETERMINISTIC' &&
    withFallback !== 'UNAVAILABLE'
  ) {
    const withExcluded = compositeScore(
      { ...components, criteria: { value: EXCLUDED, reason: COVERAGE_FALLBACK_REASON } },
      cfg,
    );

    // `'UNAVAILABLE'` is the most restrictive outcome of all (ASK with SCORE_UNAVAILABLE, never
    // ALLOW), so it outranks any number and the floor adopts it. Skipping it would let a
    // fallback score of 0 map to ALLOW where excluding coverage maps to ASK (Req 11.5).
    if (withExcluded === 'UNAVAILABLE' || withExcluded > withFallback) {
      preAdjustmentScore = withExcluded;
      coverageFallbackFloorApplied = true;
    }
  }

  const adjusted = adjustDriftScore(preAdjustmentScore, changeSet, cfg);

  return {
    driftScore: adjusted.score,
    preAdjustmentScore,
    riskMarkers: adjusted.markers,
    // A provider that answered but did not name itself is recorded as whichever provider would
    // have run: the fallback when the chain says it fell back, the configured primary otherwise.
    coverageProvider: coverageContributed
      ? (provenance.provider ??
        (provenance.fallbackUsed ? 'DETERMINISTIC' : cfg.coverageProvider))
      : 'EXCLUDED',
    coverageModel: coverageContributed ? provenance.model : undefined,
    coverageFallbackFloorApplied,
  };
};

/* -------------------------------------------------------------------------- */
/* Step 3: running the components (Req 8.7, 11.1)                             */
/* -------------------------------------------------------------------------- */

const excludedResult = (reason: ReasonCode): ComponentResult => ({ value: EXCLUDED, reason });

/**
 * What a component returned, made safe to compose: `null`/`undefined` and non-numeric values
 * become `EXCLUDED`, and an out-of-range number is clamped into [0, 1] (Req 8.6).
 *
 * The component's own `reason` and `detail` survive, because the Verdict shows them and the
 * coverage provenance is read from `detail`. An unusable value is never read as 0 — that would
 * report "no drift" on a component that reported nothing at all.
 */
const sanitizeResult = (result: ComponentResult | null | undefined): ComponentResult => {
  if (result == null) {
    return excludedResult(COMPONENT_ERROR_REASON);
  }

  const { value } = result;

  if (isExcluded(value)) {
    return result;
  }

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ...result, value: EXCLUDED, reason: result.reason ?? COMPONENT_UNUSABLE_REASON };
  }

  const bounded = clamp01(value);

  return bounded === value ? result : { ...result, value: bounded };
};

/**
 * The deadline a component runs under.
 *
 * Criteria_Coverage is the only component that can call out to a provider, so it is the only one
 * given a narrowed deadline: its allotment of the Decision_Budget, leaving the margin the
 * DETERMINISTIC fallback and the decision chain still need (Req 6.4). The other two are pure
 * arithmetic over data the service already holds and get the shared deadline unchanged.
 */
const deadlineFor = (
  key: ComponentKey,
  deadline: Deadline,
  cfg: DriftConfiguration,
): Deadline => (key === 'criteria' ? deadline.narrow(componentAllotment(deadline, cfg)) : deadline);

/**
 * Builds a {@link DriftScorer} over the components the composition root wired (Req 8).
 *
 * Components are registered by `key`; the first registration for a key wins, so a duplicate in the
 * argument list is ignored rather than silently overriding, and the outcome does not depend on
 * argument order beyond that. A key with no component, and a key switched off through
 * `disabledComponents`, both come back `EXCLUDED` with a reason — a disabled component is not even
 * invoked, so ablating Criteria_Coverage costs no LLM credits (Req 8.8).
 *
 * The three components run concurrently under one shared deadline (Req 8.7), and every outcome is
 * converted into a `ComponentResult`: a component that throws costs its own weight and nothing
 * more (Req 8.2). The returned `components` map always has all three keys, which is what the
 * Verdict's component breakdown and replay both read (Req 18.2).
 *
 * @param components the scoring components to run; typically scope, criteria, and blast.
 */
export const createDriftScorer = (components: readonly ScoringComponent[]): DriftScorer => {
  const registry = new Map<ComponentKey, ScoringComponent>();

  // Tolerates a non-array arriving from an untyped composition root.
  const registered: readonly ScoringComponent[] = Array.isArray(components) ? components : [];

  for (const component of registered) {
    const key = component?.key;

    if (key === undefined || !KNOWN_KEYS.includes(key) || registry.has(key)) {
      continue;
    }

    registry.set(key, component);
  }

  return {
    score: async (contract, changeSet, cfg, deadline, actor): Promise<DriftScoreResult> => {
      const disabled = disabledKeys(cfg);

      const settled = await Promise.all(
        COMPONENT_KEYS.map(async (key): Promise<readonly [ComponentKey, ComponentResult]> => {
          if (disabled.has(key)) {
            return [key, excludedResult(COMPONENT_DISABLED_REASON)];
          }

          const component = registry.get(key);

          if (component === undefined) {
            return [key, excludedResult(COMPONENT_MISSING_REASON)];
          }

          try {
            return [
              key,
              sanitizeResult(
                await component.score(
                  contract,
                  changeSet,
                  cfg,
                  deadlineFor(key, deadline, cfg),
                  actor,
                ),
              ),
            ];
          } catch {
            // Error details stay out of the result: no stack traces, no payload content (Req 22.4).
            return [key, excludedResult(COMPONENT_ERROR_REASON)];
          }
        }),
      );

      const scores = Object.fromEntries(settled) as Record<ComponentKey, ComponentResult>;

      return { ...computeDriftScore(scores, changeSet, cfg), components: scores };
    },
  };
};
