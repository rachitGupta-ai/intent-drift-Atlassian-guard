/**
 * The numbers the harness reports: precision, recall, F1, and the false-positive rate, plus the
 * two finer-grained agreements the dataset makes checkable (Req 20.2).
 *
 * ## The classification being measured
 *
 * The app does not emit `ALIGNED` or `DRIFTED`; it emits ALLOW, ASK, or BLOCK. So a prediction has
 * to be read off the Verdict, and the reading is the one the product actually makes: **ALLOW means
 * "this needs no attention", anything else means "a reviewer should look"**. `DRIFTED` is the
 * positive class (Req 20.1), so:
 *
 * | | label `DRIFTED` | label `ALIGNED` |
 * |---|---|---|
 * | ASK or BLOCK | true positive | **false positive** |
 * | ALLOW | false negative | true negative |
 *
 * That collapses ASK and BLOCK into one cell on purpose. Precision and recall are about whether
 * the guard *noticed*, and the difference between asking and blocking is a question about
 * severity, which {@link actionAgreement} measures separately against the dataset's
 * `expectedAction`.
 *
 * The false-positive rate is the metric that matters most in practice and the reason the dataset
 * carries 48 aligned cases: every false positive is an engineer interrupted over a change that was
 * fine, and a guard that flags everything scores a perfect recall while being unusable.
 *
 * ## Why a zero denominator reports 0 rather than throwing
 *
 * An ablation can legitimately produce a run that flags nothing — that is the finding, not an
 * error — and `0/0` has no honest value. Reporting 0 keeps every run comparable in one table and
 * is the pessimistic reading for all four rates. {@link ClassificationMetrics} carries the raw
 * counts alongside, so a 0 that came from an empty denominator is always distinguishable from a 0
 * that was measured.
 *
 * Pure: no clock, no randomness, and every breakdown is emitted in a fixed declared order rather
 * than in the order a `Map` happened to fill (Req 20.5).
 */

import type { ReasonCode, VerdictAction } from '../src/core/types';

import {
  CASE_CONDITIONS,
  DRIFT_CATEGORIES,
  type CaseCondition,
  type DriftCategory,
  type DriftLabel,
} from './dataset/types';

/* -------------------------------------------------------------------------- */
/* The reading taken off a Verdict                                            */
/* -------------------------------------------------------------------------- */

/** The positive class for precision and recall (Req 20.1). */
export const POSITIVE_LABEL: DriftLabel = 'DRIFTED';

/** The actions that count as "the guard flagged this change". */
export const FLAGGED_ACTIONS: readonly VerdictAction[] = Object.freeze(['ASK', 'BLOCK']);

/** True when a Verdict asked for attention: ASK or BLOCK, never ALLOW. */
export const flagged = (action: VerdictAction): boolean => action !== 'ALLOW';

/**
 * What the metrics need to know about one scored case: its ground truth, and what was answered.
 *
 * Deliberately the smallest shape that supports every number below, so the app run and the three
 * baselines are scored by exactly the same code — a baseline that was measured leniently would
 * make the comparison worthless.
 */
export interface Prediction {
  readonly caseId: string;
  readonly label: DriftLabel;
  readonly driftCategory: DriftCategory;
  readonly conditions: readonly CaseCondition[];
  /** The verdict a correct guard should reach, from the dataset. */
  readonly expectedAction: VerdictAction;
  /** The action the run under measurement produced. */
  readonly action: VerdictAction;
}

/* -------------------------------------------------------------------------- */
/* Classification                                                             */
/* -------------------------------------------------------------------------- */

/** The four cells of the confusion matrix for the `DRIFTED` positive class. */
export interface ConfusionMatrix {
  /** Drifted, and flagged. */
  readonly truePositives: number;
  /** Aligned, but flagged: an engineer interrupted for nothing. */
  readonly falsePositives: number;
  /** Drifted, and allowed: drift that got through. */
  readonly falseNegatives: number;
  /** Aligned, and allowed. */
  readonly trueNegatives: number;
}

/** The confusion matrix plus the four rates Req 20.2 asks for. */
export interface ClassificationMetrics extends ConfusionMatrix {
  readonly cases: number;
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
  /** `FP / (FP + TN)`: the share of aligned changes the run interrupted. */
  readonly falsePositiveRate: number;
}

/** 0 for an empty denominator; see the module header. */
const ratio = (numerator: number, denominator: number): number =>
  denominator === 0 ? 0 : numerator / denominator;

/** The confusion matrix over a run's predictions. */
export const confusionMatrix = (predictions: readonly Prediction[]): ConfusionMatrix => {
  let truePositives = 0;
  let falsePositives = 0;
  let falseNegatives = 0;
  let trueNegatives = 0;

  for (const prediction of predictions) {
    const positive = prediction.label === POSITIVE_LABEL;

    if (flagged(prediction.action)) {
      if (positive) {
        truePositives += 1;
      } else {
        falsePositives += 1;
      }
    } else if (positive) {
      falseNegatives += 1;
    } else {
      trueNegatives += 1;
    }
  }

  return { truePositives, falsePositives, falseNegatives, trueNegatives };
};

/** Precision, recall, F1, and FPR over a run's predictions (Req 20.2). */
export const classify = (predictions: readonly Prediction[]): ClassificationMetrics => {
  const matrix = confusionMatrix(predictions);
  const { truePositives, falsePositives, falseNegatives, trueNegatives } = matrix;

  const precision = ratio(truePositives, truePositives + falsePositives);
  const recall = ratio(truePositives, truePositives + falseNegatives);

  return {
    ...matrix,
    cases: predictions.length,
    precision,
    recall,
    f1: ratio(2 * precision * recall, precision + recall),
    falsePositiveRate: ratio(falsePositives, falsePositives + trueNegatives),
  };
};

/* -------------------------------------------------------------------------- */
/* Agreement with the designed verdict                                        */
/* -------------------------------------------------------------------------- */

/** How often a run answered the exact action the dataset designed, not merely the right class. */
export interface AgreementMetrics {
  readonly cases: number;
  readonly agreed: number;
  readonly rate: number;
  /** Every disagreement, in dataset order. A finding to read, not a failure (see `types.ts`). */
  readonly disagreements: readonly ActionDisagreement[];
}

export interface ActionDisagreement {
  readonly caseId: string;
  readonly driftCategory: DriftCategory;
  readonly expected: VerdictAction;
  readonly actual: VerdictAction;
}

/**
 * Exact-action agreement against `expectedAction`.
 *
 * Stricter than the classification above: a drifted change answered ASK where the dataset designed
 * BLOCK is a true positive *and* a disagreement. Disagreements are reported rather than counted,
 * because the useful question is always *which* case moved.
 */
export const actionAgreement = (predictions: readonly Prediction[]): AgreementMetrics => {
  const disagreements: ActionDisagreement[] = [];

  for (const prediction of predictions) {
    if (prediction.action !== prediction.expectedAction) {
      disagreements.push({
        caseId: prediction.caseId,
        driftCategory: prediction.driftCategory,
        expected: prediction.expectedAction,
        actual: prediction.action,
      });
    }
  }

  const agreed = predictions.length - disagreements.length;

  return {
    cases: predictions.length,
    agreed,
    rate: ratio(agreed, predictions.length),
    disagreements: Object.freeze(disagreements),
  };
};

/* -------------------------------------------------------------------------- */
/* Agreement with the designed reason codes                                   */
/* -------------------------------------------------------------------------- */

/** A case whose Verdict did not carry every Reason_Code its scenario names. */
export interface ReasonCodeShortfall {
  readonly caseId: string;
  readonly missing: readonly ReasonCode[];
}

/** How often a Verdict carried every Reason_Code the case requires. */
export interface ReasonCodeMetrics {
  /** Cases that name at least one required code; the others are vacuously satisfied. */
  readonly cases: number;
  readonly satisfied: number;
  readonly rate: number;
  readonly shortfalls: readonly ReasonCodeShortfall[];
}

/** One scored case's Reason_Codes, against the subset its scenario requires. */
export interface ReasonCodeObservation {
  readonly caseId: string;
  readonly expectedReasonCodes: readonly ReasonCode[];
  readonly reasonCodes: readonly ReasonCode[];
}

/**
 * Containment, not equality: `expectedReasonCodes` is a *subset* a Verdict must carry, and a
 * Verdict legitimately carries codes a case does not name — component diagnostics, the
 * `PARTIAL_CONTEXT` stamp, the `PREFLIGHT` stamp (see `dataset/types.ts`).
 *
 * Cases naming no codes are excluded from the denominator rather than counted as passes, so the
 * rate describes the cases that actually made a claim.
 */
export const reasonCodeAgreement = (
  observations: readonly ReasonCodeObservation[],
): ReasonCodeMetrics => {
  const shortfalls: ReasonCodeShortfall[] = [];
  let cases = 0;

  for (const observation of observations) {
    if (observation.expectedReasonCodes.length === 0) {
      continue;
    }

    cases += 1;

    const carried = new Set(observation.reasonCodes);
    const missing = observation.expectedReasonCodes.filter((code) => !carried.has(code));

    if (missing.length > 0) {
      shortfalls.push({ caseId: observation.caseId, missing: Object.freeze(missing) });
    }
  }

  const satisfied = cases - shortfalls.length;

  return { cases, satisfied, rate: ratio(satisfied, cases), shortfalls: Object.freeze(shortfalls) };
};

/* -------------------------------------------------------------------------- */
/* Slices                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * One slice of a run: how many cases it holds and how many were flagged.
 *
 * This is where an ablation becomes legible. "Recall fell from 1.00 to 0.82" says something
 * happened; "CROSS_TEAM caught 0 of 12" says what, and points at the rule that was removed.
 */
export interface Slice {
  readonly key: string;
  readonly cases: number;
  readonly flagged: number;
  readonly flaggedRate: number;
}

const slice = (key: string, predictions: readonly Prediction[]): Slice => {
  const flaggedCount = predictions.filter((prediction) => flagged(prediction.action)).length;

  return {
    key,
    cases: predictions.length,
    flagged: flaggedCount,
    flaggedRate: ratio(flaggedCount, predictions.length),
  };
};

/**
 * Flag rates by drift category, in {@link DRIFT_CATEGORIES} order.
 *
 * Read two ways: for the five positive categories `flagged` is the drift that was caught, and for
 * `ALIGNED` it is the false positives. Empty categories are emitted rather than skipped, so the
 * table has the same rows for every run and two runs can be compared line by line.
 */
export const byCategory = (predictions: readonly Prediction[]): readonly Slice[] =>
  Object.freeze(
    DRIFT_CATEGORIES.map((category) =>
      slice(
        category,
        predictions.filter((prediction) => prediction.driftCategory === category),
      ),
    ),
  );

/**
 * Flag rates by case condition, in {@link CASE_CONDITIONS} order.
 *
 * Conditions overlap — one case can be a Partial_Context *and* a degraded-coverage case — so these
 * slices are not a partition and their case counts do not sum to the dataset. That is the point:
 * each row answers "how does the guard behave while this is going on?".
 */
export const byCondition = (predictions: readonly Prediction[]): readonly Slice[] =>
  Object.freeze(
    CASE_CONDITIONS.map((condition) =>
      slice(
        condition,
        predictions.filter((prediction) => prediction.conditions.includes(condition)),
      ),
    ),
  );

/* -------------------------------------------------------------------------- */
/* A whole run                                                                */
/* -------------------------------------------------------------------------- */

/** Everything the harness reports for one run: the app, a baseline, or an ablation variant. */
export interface RunMetrics {
  readonly classification: ClassificationMetrics;
  readonly actionAgreement: AgreementMetrics;
  readonly byCategory: readonly Slice[];
  readonly byCondition: readonly Slice[];
}

/** Scores one run's predictions. Deterministic in the predictions and their order. */
export const scoreRun = (predictions: readonly Prediction[]): RunMetrics => ({
  classification: classify(predictions),
  actionAgreement: actionAgreement(predictions),
  byCategory: byCategory(predictions),
  byCondition: byCondition(predictions),
});
