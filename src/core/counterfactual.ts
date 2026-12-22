/**
 * The Counterfactual_Analyzer: which of the changed paths, if removed, would make an ASK or BLOCK
 * Verdict less restrictive (Req 25).
 *
 * A developer or an agent that receives ASK or BLOCK wants a next step, not only a reason. The
 * only lever this analyzer offers is the one a plan can actually pull: *drop some of the files the
 * change touches*. It re-scores the Change_Set with a bounded set of paths removed, runs the same
 * ordered decision chain over the result, and reports the smallest removals that land on a
 * strictly less restrictive action (Req 25.1, 25.6, 25.8).
 *
 * ## What varies, and what is held
 *
 * Only the set of changed paths varies (Req 25.2). The Intent_Contract, the Drift_Configuration,
 * the Policy_Rules, the Protected_Areas, and the Authorship_Type are passed through unchanged, so
 * the analyzer can never suggest editing a contract, loosening a policy, or moving a threshold.
 *
 * From the remaining paths it *recomputes* the Scope_Mismatch component, the Agent_Risk_Markers
 * (inside {@link computeDriftScore}), the Protected_Area hit, and the Policy_Rule matches
 * (Req 25.4). The last two come from {@link policyInputsFor}, the same helper the VerdictService
 * calls for the real decision, with the Agent_Risk_Markers re-detected from the remaining paths, so
 * an `@risk/...` Policy_Rule sees the markers of the change as it would be, not as it was. It *holds* the Criteria_Coverage and Blast_Radius components at the values the
 * Verdict recorded, because both need a provider or the Teamwork Graph and this function calls
 * neither (Req 25.3, 25.5). The held components are named in every result, so a reader sees what
 * the advice assumed. An ASK that comes from the blast-radius floor therefore stays an ASK in
 * every candidate, and the answer is `NO_PATH_TO_ALLOW` with the deciding rule rather than an
 * invented alternative (Req 25.9).
 *
 * ## Search
 *
 * Candidates are the changed paths that are outside every Declared_Area, hit a Protected_Area,
 * match a `DENY` Policy_Rule, or carry an Agent_Risk_Marker (Req 25.7). At most
 * {@link MAX_CANDIDATES} are searched, taken in code-unit order, and `truncatedCandidates` says
 * when the list was cut. Removal sets hold 1 to {@link MAX_REMOVALS} candidates and never the
 * whole change (Req 25.11), which bounds the search at 12 + 66 + 220 = 298 pure evaluations.
 *
 * Every evaluated set is kept, and a set is returned only when it is *minimal*: no proper subset
 * of it reaches an action at most as restrictive as its own (Req 25.13). Checking against every
 * evaluated subset, rather than only the sets already accepted, is what keeps that true when a
 * smaller set improves on the original but not by as much.
 *
 * ## Results that are not a search
 *
 * - An ALLOW Verdict has nothing to improve: `NOT_APPLICABLE`.
 * - A Verdict carrying `DECISION_TIMEOUT`, `ENGINE_ERROR`, `INSUFFICIENT_INTENT`,
 *   `NO_LINKED_INTENT`, or `SCORE_UNAVAILABLE` came from a degraded run, not from the paths.
 *   Removing paths cannot repair a missing contract, a spent budget, or a score that no component
 *   produced, so the answer is `NO_PATH_TO_ALLOW` without searching (Req 25.10).
 *
 * The same rule applies to a *candidate*: a rescore whose coverage-excluded baseline is
 * `UNAVAILABLE` yields an `UNAVAILABLE` score and the chain answers ASK with `SCORE_UNAVAILABLE`,
 * exactly as it would for a real request. That is reported as it is; it is never read as ALLOW.
 *
 * ## Purity
 *
 * No Forge imports, no I/O, no clock, no randomness (Req 25.3). Inputs are read, never mutated:
 * every list is copied before it is sorted, and every Change_Set handed to the scoring functions
 * is a fresh object. All ordering is code-unit order, never `localeCompare`, and the changed paths
 * are normalized and sorted first, so equal inputs, including a permutation of the paths or the
 * commit messages, give deep-equal results (Req 25.14). The result is advisory: nothing here
 * touches a stored Verdict or Decision_Record (Req 25.18).
 */

import { detectRiskMarkers, normalizePaths } from './changeSet';
import { decide } from './decisionEngine';
import { policyInputsFor } from './policy';
import { rebuildComponentScores } from './replay';
import { computeDriftScore, type ComponentScores } from './scoring/driftScorer';
import { scoreScopeMismatch, type ScopeMismatchDetail } from './scoring/scope';
import {
  actionRank,
  type ChangeSet,
  type ComponentKey,
  type ComponentResult,
  type DriftConfiguration,
  type DriftScoreValue,
  type IntentContract,
  type PolicyRule,
  type ProtectedArea,
  type ReasonCode,
  type RecordedComponentScore,
  type Verdict,
  type VerdictAction,
} from './types';

/* -------------------------------------------------------------------------- */
/* Bounds and constants                                                       */
/* -------------------------------------------------------------------------- */

/** Most candidate paths searched (Req 25.7). */
export const MAX_CANDIDATES = 12;

/** Most paths one removal set may hold (Req 25.7). */
export const MAX_REMOVALS = 3;

/** Most alternatives returned (Req 25.8). */
export const MAX_ALTERNATIVES = 3;

/**
 * Reason codes that mark a Verdict produced by a degraded run. No path removal can change any of
 * them, so the analyzer answers without searching (Req 25.10).
 */
export const NON_PATH_REASON_CODES: readonly ReasonCode[] = [
  'DECISION_TIMEOUT',
  'ENGINE_ERROR',
  'INSUFFICIENT_INTENT',
  'NO_LINKED_INTENT',
  'SCORE_UNAVAILABLE',
];

/** The components held at their recorded values, in `COMPONENT_KEYS` order (Req 25.5). */
export const HELD_COMPONENTS: readonly ComponentKey[] = ['criteria', 'blast'];

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

/** Everything the analyzer needs; all of it is already known to the service that decided. */
export interface CounterfactualRequest {
  readonly contract: IntentContract;
  readonly changeSet: ChangeSet;
  /** The ASK or BLOCK Verdict being improved on. */
  readonly original: Verdict;
  readonly cfg: DriftConfiguration;
  readonly policyRules: readonly PolicyRule[];
  readonly protectedAreas: ProtectedArea;
  /** `criteria` and `blast` are held at these values (Req 25.5). */
  readonly recorded: Readonly<Record<ComponentKey, RecordedComponentScore>>;
  /** Impacted non-owning teams, as the original decision saw them (Req 10.4). */
  readonly blastTeamCount: number;
  readonly calibrationMode: boolean;
}

/** One way to reach a less restrictive action by removing paths (Req 25.8). */
export interface PathAlternative {
  /** The removed paths, in code-unit order. */
  readonly removedPaths: string[];
  /** Changed paths left after the removal; always at least 1 (Req 25.11). */
  readonly remainingPathCount: number;
  readonly driftScore: DriftScoreValue;
  /** Strictly less restrictive than the original action. */
  readonly action: VerdictAction;
  /** True when {@link action} is ALLOW. */
  readonly reachesAllow: boolean;
  readonly decidingRule: string;
}

/** The analyzer's result (Req 25.1, 25.8, 25.9). */
export type PathToAllow =
  | {
      readonly status: 'ALTERNATIVES';
      readonly held: ComponentKey[];
      readonly alternatives: PathAlternative[];
      readonly truncatedCandidates: boolean;
    }
  | {
      readonly status: 'NO_PATH_TO_ALLOW';
      readonly held: ComponentKey[];
      readonly decidingRule: string;
      readonly reasonCodes: ReasonCode[];
    }
  | { readonly status: 'NOT_APPLICABLE' };

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** Code-unit string order. Not `localeCompare`, which would make ordering locale-dependent. */
const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/** Element-wise code-unit order over two sorted path lists. */
const comparePathLists = (left: readonly string[], right: readonly string[]): number => {
  const shared = Math.min(left.length, right.length);

  for (let index = 0; index < shared; index += 1) {
    const order = compareStrings(left[index] as string, right[index] as string);

    if (order !== 0) {
      return order;
    }
  }

  return left.length - right.length;
};

/** `'UNAVAILABLE'` ranks above every number: it is the more restrictive reading (Req 11.3). */
const scoreOrder = (score: DriftScoreValue): number =>
  typeof score === 'number' ? score : Number.POSITIVE_INFINITY;

const compareScores = (left: DriftScoreValue, right: DriftScoreValue): number => {
  const a = scoreOrder(left);
  const b = scoreOrder(right);

  return a < b ? -1 : a > b ? 1 : 0;
};

/** A stable map key for a sorted path list; NUL cannot occur in a normalized path. */
const keyOf = (paths: readonly string[]): string => paths.join('\u0000');

/** The sets of exactly `size` items from `items`, in lexicographic order of index. */
const combinations = <T>(items: readonly T[], size: number): T[][] => {
  const result: T[][] = [];
  const chosen: T[] = [];

  const extend = (start: number): void => {
    if (chosen.length === size) {
      result.push([...chosen]);
      return;
    }

    for (let index = start; index < items.length; index += 1) {
      chosen.push(items[index] as T);
      extend(index + 1);
      chosen.pop();
    }
  };

  extend(0);

  return result;
};

/** Every non-empty proper subset of `items`, as sorted lists (`items` is at most 3 long). */
const properSubsets = (items: readonly string[]): string[][] => {
  const subsets: string[][] = [];

  for (let size = 1; size < items.length; size += 1) {
    subsets.push(...combinations(items, size));
  }

  return subsets;
};

/* -------------------------------------------------------------------------- */
/* Re-scoring                                                                 */
/* -------------------------------------------------------------------------- */

/** What one candidate removal set resolves to. */
interface Evaluation {
  readonly verdict: Verdict;
  readonly remainingPathCount: number;
}

/**
 * The Verdict the decision chain gives `request.changeSet` once `removed` paths are taken out,
 * with Criteria_Coverage and Blast_Radius held at their recorded values (Req 25.4–25.6).
 *
 * The recorded components are rebuilt through the same function replay uses, over a copy of the
 * original Verdict whose breakdown is `request.recorded`, so the coverage provenance that arms the
 * fallback floor is read exactly as replay reads it. Only the held keys are taken from it; the
 * scope component is recomputed from the remaining paths.
 */
const evaluate = (
  request: CounterfactualRequest,
  allPaths: readonly string[],
  held: Readonly<Record<'criteria' | 'blast', ComponentResult>>,
  removed: ReadonlySet<string>,
): Evaluation => {
  const remaining = allPaths.filter((path) => !removed.has(path));
  const changeSet: ChangeSet = { ...request.changeSet, changedPaths: remaining };

  const components: ComponentScores = {
    scope: scoreScopeMismatch(request.contract, changeSet),
    criteria: held.criteria,
    blast: held.blast,
  };

  const score = computeDriftScore(components, changeSet, request.cfg);

  // The helper the VerdictService's real decision uses. No markers are passed, so they are
  // detected from the remaining paths (and the unchanged summary and commit messages): removing
  // `.github/workflows/ci.yml` clears CICD_CONFIG for an `@risk/CICD_CONFIG` rule too, and
  // TEST_DELETION stays, because it is read from text and the text is held.
  const policy = policyInputsFor(changeSet, request.policyRules, request.protectedAreas);

  const verdict = decide({
    contract: request.contract,
    changeSet,
    scoreResult: {
      driftScore: score.driftScore,
      components,
      coverageProvider: score.coverageProvider,
      coverageModel: score.coverageModel,
      coverageFallbackFloorApplied: score.coverageFallbackFloorApplied,
    },
    cfg: request.cfg,
    policyMatches: policy.evaluation.matches,
    protectedAreaHit: policy.protectedMatch.hit,
    calibrationMode: request.calibrationMode,
    blastTeamCount: request.blastTeamCount,
    verdictId: request.original.id,
    createdAt: request.original.createdAt,
    surface: request.original.surface,
    preflight: request.original.preflight,
  });

  return { verdict, remainingPathCount: remaining.length };
};

/* -------------------------------------------------------------------------- */
/* Candidates                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The changed paths worth trying to remove, sorted and deduplicated (Req 25.7): outside every
 * Declared_Area, inside a Protected_Area, matched by a `DENY` Policy_Rule's path pattern, or
 * carrying an Agent_Risk_Marker on their own.
 *
 * Markers are read per path from the path alone. `TEST_DELETION` comes from the summary and the
 * commit text rather than from any one path, so no path can carry it and removing paths never
 * clears it; the rescore keeps it because the summary and commit messages are unchanged.
 */
const candidatePaths = (request: CounterfactualRequest, allPaths: readonly string[]): string[] => {
  const changeSet: ChangeSet = { ...request.changeSet, changedPaths: [...allPaths] };
  const candidates = new Set<string>();

  const scope = scoreScopeMismatch(request.contract, changeSet);
  const detail = scope.detail as ScopeMismatchDetail | undefined;

  for (const path of detail?.unmatchedPaths ?? []) {
    candidates.add(path);
  }

  const policy = policyInputsFor(changeSet, request.policyRules, request.protectedAreas);

  for (const path of policy.protectedMatch.matchedPaths) {
    candidates.add(path);
  }

  for (const match of policy.evaluation.matches) {
    if (match.action === 'DENY' && match.target === 'PATH') {
      for (const path of match.matchedValues) {
        candidates.add(path);
      }
    }
  }

  for (const path of allPaths) {
    if (detectRiskMarkers({ changedPaths: [path] }).length > 0) {
      candidates.add(path);
    }
  }

  return [...candidates].filter((path) => allPaths.includes(path)).sort(compareStrings);
};

/* -------------------------------------------------------------------------- */
/* The analyzer                                                               */
/* -------------------------------------------------------------------------- */

const noPathToAllow = (original: Verdict): PathToAllow => ({
  status: 'NO_PATH_TO_ALLOW',
  held: [...HELD_COMPONENTS],
  decidingRule: original.decidingRule,
  reasonCodes: [...(Array.isArray(original.reasonCodes) ? original.reasonCodes : [])],
});

/**
 * Finds the smallest sets of changed paths whose removal makes `request.original` less
 * restrictive (Req 25).
 *
 * @returns `NOT_APPLICABLE` for ALLOW; `NO_PATH_TO_ALLOW` for a degraded Verdict (without
 *   searching) or when no bounded removal improves the action; otherwise up to
 *   {@link MAX_ALTERNATIVES} alternatives ordered by fewest removed paths, then lowest resulting
 *   Drift_Score, then removed paths in code-unit order.
 */
export const analyzePathToAllow = (request: CounterfactualRequest): PathToAllow => {
  const { original } = request;

  if (original.action === 'ALLOW') {
    return { status: 'NOT_APPLICABLE' };
  }

  const reasons: readonly ReasonCode[] = Array.isArray(original.reasonCodes)
    ? original.reasonCodes
    : [];

  if (NON_PATH_REASON_CODES.some((code) => reasons.includes(code))) {
    return noPathToAllow(original);
  }

  const allPaths = normalizePaths(request.changeSet.changedPaths);
  const found = candidatePaths(request, allPaths);
  const truncatedCandidates = found.length > MAX_CANDIDATES;
  const candidates = found.slice(0, MAX_CANDIDATES);

  const recorded = rebuildComponentScores({ ...original, componentScores: { ...request.recorded } });
  const held = { criteria: recorded.criteria, blast: recorded.blast };

  const originalRank = actionRank(original.action);
  const evaluated = new Map<string, Evaluation>();

  // Sizes ascend, so every proper subset of a set has been evaluated before the set itself. A set
  // that would remove every changed path is never evaluated (Req 25.11).
  const largest = Math.min(MAX_REMOVALS, candidates.length, allPaths.length - 1);

  for (let size = 1; size <= largest; size += 1) {
    for (const subset of combinations(candidates, size)) {
      evaluated.set(keyOf(subset), evaluate(request, allPaths, held, new Set(subset)));
    }
  }

  const accepted: PathAlternative[] = [];

  for (const [key, evaluation] of evaluated) {
    const { verdict, remainingPathCount } = evaluation;

    if (actionRank(verdict.action) >= originalRank) {
      continue;
    }

    const removedPaths = key.split('\u0000');

    // Minimal: no proper subset reaches an action at most as restrictive as this one (Req 25.13).
    const minimal = properSubsets(removedPaths).every((subset) => {
      const smaller = evaluated.get(keyOf(subset));

      return smaller !== undefined && actionRank(smaller.verdict.action) > actionRank(verdict.action);
    });

    if (!minimal) {
      continue;
    }

    accepted.push({
      removedPaths,
      remainingPathCount,
      driftScore: verdict.driftScore,
      action: verdict.action,
      reachesAllow: verdict.action === 'ALLOW',
      decidingRule: verdict.decidingRule,
    });
  }

  if (accepted.length === 0) {
    return noPathToAllow(original);
  }

  accepted.sort(
    (left, right) =>
      left.removedPaths.length - right.removedPaths.length ||
      compareScores(left.driftScore, right.driftScore) ||
      comparePathLists(left.removedPaths, right.removedPaths),
  );

  return {
    status: 'ALTERNATIVES',
    held: [...HELD_COMPONENTS],
    alternatives: accepted.slice(0, MAX_ALTERNATIVES),
    truncatedCandidates,
  };
};
