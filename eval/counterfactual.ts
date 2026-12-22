/**
 * Counterfactual coverage: how often the app can tell a flagged change what to drop (Req 25.8,
 * 20.2).
 *
 * The harness reports whether the app *noticed* drift. This reports whether, having noticed, it
 * can say something actionable: for an ASK or BLOCK Verdict, would removing a few changed paths
 * have made it less restrictive, and how often would that reach ALLOW? A guard that blocks
 * everything and never offers a way forward is a different product from one that does, and the
 * classification metrics cannot tell them apart.
 *
 * ## What is measured, and over which cases
 *
 * Only the unablated app run. Path_To_Allow is advice attached to a Verdict the app actually
 * returned, so there is nothing to ask of a baseline, and an ablation variant's advice would be
 * advice on a Verdict the shipped configuration never gives.
 *
 * The denominator is the **flagged** cases — the ones the analyzer applies to — because an ALLOW
 * Verdict is `NOT_APPLICABLE` and counting it as "no alternatives" would make the share move with
 * recall, a number already reported. The DRIFTED slice is the headline (`drifted`); the `ALIGNED`
 * cases the app flagged anyway are false positives and are reported in `all` so the two readings
 * are visible side by side rather than blended.
 *
 * ## The same analyzer, the same inputs
 *
 * {@link analyzePathToAllow} is called exactly as the VerdictService calls it: the decision input
 * the Verdict was reached from, the Verdict's own recorded components, the blast team count the
 * decision saw, and the Calibration_Mode the decision saw. The Criteria_Coverage score therefore
 * comes from the STUB fixtures (Req 20.4) and the Blast_Radius score from the recorded graph facts,
 * both held at their recorded values (Req 25.5), so the analyzer reaches no provider and no
 * graph (Req 25.3, 20.6).
 *
 * ## A failure is not swallowed
 *
 * The app treats an analyzer failure as "no Path_To_Allow" so a Verdict is never lost (Req 25.20).
 * A harness is the opposite instrument: an exception from the analyzer on a dataset case is a
 * defect to see, and recording it as "no path" would show up as a quietly worse number. It
 * propagates.
 *
 * Pure and ordered: no clock, no randomness, every list in a declared order (Req 20.5).
 */

import { analyzePathToAllow, type PathToAllow } from '../src/core/counterfactual';
import { blastTeamCount, isCalibrationMode } from '../src/core/decisionEngine';
import type { ComponentKey, DriftConfiguration, VerdictAction } from '../src/core/types';

import {
  POSITIVE_DRIFT_CATEGORIES,
  type DatasetCase,
  type DriftCategory,
  type DriftLabel,
} from './dataset/types';
import type { ReplayedCase } from './pipeline';

/* -------------------------------------------------------------------------- */
/* One case                                                                   */
/* -------------------------------------------------------------------------- */

/** What the analyzer said about one case, projected to the fields the report needs. */
export interface CounterfactualCase {
  readonly caseId: string;
  readonly label: DriftLabel;
  readonly driftCategory: DriftCategory;
  /** The app's action for the case; `ALLOW` cases are `NOT_APPLICABLE`. */
  readonly action: VerdictAction;
  readonly status: PathToAllow['status'];
  /** Alternatives returned, 0 to 3. */
  readonly alternatives: number;
  /** Paths removed by the best alternative (fewest removals, Req 25.8); null without one. */
  readonly fewestRemoved: number | null;
  /** True when any returned alternative resulting action is ALLOW. */
  readonly reachesAllow: boolean;
  /** True when the candidate list was cut at 12 (Req 25.7). */
  readonly truncatedCandidates: boolean;
  /** The deciding rule of an unimprovable Verdict (Req 25.9); null otherwise. */
  readonly noPathDecidingRule: string | null;
}

const caseOf = (one: ReplayedCase, result: PathToAllow): CounterfactualCase => {
  const { outcome } = one;
  const base = {
    caseId: outcome.caseId,
    label: outcome.label,
    driftCategory: outcome.driftCategory,
    action: outcome.action,
  };

  if (result.status === 'ALTERNATIVES') {
    const best = result.alternatives[0];

    return {
      ...base,
      status: 'ALTERNATIVES',
      alternatives: result.alternatives.length,
      fewestRemoved: best === undefined ? null : best.removedPaths.length,
      reachesAllow: result.alternatives.some((alternative) => alternative.reachesAllow),
      truncatedCandidates: result.truncatedCandidates,
      noPathDecidingRule: null,
    };
  }

  return {
    ...base,
    status: result.status,
    alternatives: 0,
    fewestRemoved: null,
    reachesAllow: false,
    truncatedCandidates: false,
    noPathDecidingRule: result.status === 'NO_PATH_TO_ALLOW' ? result.decidingRule : null,
  };
};

/**
 * Runs the Counterfactual_Analyzer on one replayed case, the way the VerdictService does (Req 25.1).
 *
 * The Protected_Areas are merged into the single area the analyzer takes: the dataset carries a
 * list, and the service holds one area per project. The analyzer adds the implicit globs itself.
 */
export const analyzeCase = (
  one: DatasetCase,
  replayed: ReplayedCase,
  cfg: DriftConfiguration,
): PathToAllow =>
  analyzePathToAllow({
    contract: replayed.decisionInput.contract,
    changeSet: replayed.decisionInput.changeSet,
    original: replayed.verdict,
    cfg,
    policyRules: one.policyRules,
    protectedAreas: { globs: one.protectedAreas.flatMap((area) => area.globs) },
    recorded: replayed.verdict.componentScores,
    blastTeamCount: blastTeamCount(replayed.decisionInput),
    calibrationMode: isCalibrationMode(one.recordedVerdictCount, cfg),
  });

/**
 * The counterfactual reading of every replayed case, in dataset order.
 *
 * @param cases the dataset cases, aligned with `replayed`.
 */
export const counterfactualCases = (
  cases: readonly DatasetCase[],
  replayed: readonly ReplayedCase[],
  cfg: DriftConfiguration,
): readonly CounterfactualCase[] => {
  if (cases.length !== replayed.length) {
    throw new Error(
      `counterfactual coverage needs one replay per case: ${String(cases.length)} cases, ` +
        `${String(replayed.length)} replays`,
    );
  }

  return Object.freeze(
    replayed.map((one, index) => caseOf(one, analyzeCase(cases[index] as DatasetCase, one, cfg))),
  );
};

/* -------------------------------------------------------------------------- */
/* Aggregation                                                                */
/* -------------------------------------------------------------------------- */

/** 0 for an empty denominator, as in `metrics.ts`; the raw counts sit beside every rate. */
const ratio = (numerator: number, denominator: number): number =>
  denominator === 0 ? 0 : numerator / denominator;

/** How many flagged cases landed on each deciding rule when no path to ALLOW existed. */
export interface NoPathReason {
  readonly decidingRule: string;
  readonly cases: number;
}

/** The counterfactual numbers for one group of cases. */
export interface CounterfactualGroup {
  /** Cases in the group, flagged or not. */
  readonly cases: number;
  /** ASK or BLOCK: the cases the analyzer applies to, and the denominator of every rate. */
  readonly flagged: number;
  readonly withAlternatives: number;
  readonly noPath: number;
  /** Flagged cases with at least one alternative that reaches ALLOW. */
  readonly reachAllow: number;
  /** Flagged cases whose candidate list was cut at 12. */
  readonly truncated: number;
  /** `withAlternatives / flagged`. */
  readonly alternativesShare: number;
  /** `reachAllow / flagged`. */
  readonly reachAllowShare: number;
  /**
   * Mean paths removed by the best alternative, over the cases that have one.
   *
   * The *best* alternative, not the mean over all three: a developer takes the smallest edit, and
   * the count is the cost of that edit. 0 when no case has an alternative.
   */
  readonly meanRemovedPaths: number;
  /** Why the rest had no path, by deciding rule, in code-unit order. */
  readonly noPathReasons: readonly NoPathReason[];
}

/** One slice of the DRIFTED cases by drift category. */
export interface CounterfactualSlice extends CounterfactualGroup {
  readonly key: DriftCategory;
}

/** What the harness reports for counterfactual coverage (Req 25.8). */
export interface CounterfactualCoverage {
  /** The components every alternative held at their recorded values (Req 25.5). */
  readonly held: readonly ComponentKey[];
  /** The `DRIFTED` cases: the headline reading. */
  readonly drifted: CounterfactualGroup;
  /** Every case, so the `ALIGNED` false positives are counted rather than hidden. */
  readonly all: CounterfactualGroup;
  /** `DRIFTED` cases by category, in `POSITIVE_DRIFT_CATEGORIES` order. */
  readonly byCategory: readonly CounterfactualSlice[];
}

const groupOf = (rows: readonly CounterfactualCase[]): CounterfactualGroup => {
  const flagged = rows.filter((one) => one.action !== 'ALLOW');
  const withAlternatives = flagged.filter((one) => one.status === 'ALTERNATIVES');
  const noPath = flagged.filter((one) => one.status === 'NO_PATH_TO_ALLOW');
  const reachAllow = flagged.filter((one) => one.reachesAllow);
  const removed = withAlternatives.map((one) => one.fewestRemoved ?? 0);

  const reasons = new Map<string, number>();

  for (const one of noPath) {
    const rule = one.noPathDecidingRule ?? '-';

    reasons.set(rule, (reasons.get(rule) ?? 0) + 1);
  }

  return {
    cases: rows.length,
    flagged: flagged.length,
    withAlternatives: withAlternatives.length,
    noPath: noPath.length,
    reachAllow: reachAllow.length,
    truncated: flagged.filter((one) => one.truncatedCandidates).length,
    alternativesShare: ratio(withAlternatives.length, flagged.length),
    reachAllowShare: ratio(reachAllow.length, flagged.length),
    meanRemovedPaths: ratio(
      removed.reduce((sum, count) => sum + count, 0),
      removed.length,
    ),
    noPathReasons: Object.freeze(
      [...reasons.entries()]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([decidingRule, cases]) => ({ decidingRule, cases })),
    ),
  };
};

/**
 * Aggregates per-case counterfactual readings into the report's numbers (Req 25.8, 20.2).
 *
 * Deterministic in the rows and their order. Empty categories are emitted, so every run has the
 * same rows.
 */
export const counterfactualCoverage = (
  rows: readonly CounterfactualCase[],
  held: readonly ComponentKey[],
): CounterfactualCoverage => {
  const drifted = rows.filter((one) => one.label === 'DRIFTED');

  return {
    held: Object.freeze([...held]),
    drifted: groupOf(drifted),
    all: groupOf(rows),
    byCategory: Object.freeze(
      POSITIVE_DRIFT_CATEGORIES.map(
        (category): CounterfactualSlice => ({
          key: category,
          ...groupOf(drifted.filter((one) => one.driftCategory === category)),
        }),
      ),
    ),
  };
};
