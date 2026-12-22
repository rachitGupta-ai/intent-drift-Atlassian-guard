/**
 * The naive comparators the app is measured against (Req 20.2).
 *
 * The harness exists to answer one question a judge is entitled to ask: *is the scoring doing real
 * work?* Metrics on their own cannot answer it — any number looks respectable until something
 * simpler is put beside it. So the dataset is also replayed through three checks that are
 * deliberately crude, and the app's claim is the *gap*, not the absolute figure.
 *
 * | Baseline | What it measures | What it is blind to |
 * |---|---|---|
 * | {@link scopeOnlyBaseline} | changed paths against the Declared_Areas | criteria, cross-team reach, authorship, policy, protected areas |
 * | {@link keywordOverlapBaseline} | word overlap between criteria and the change | scope, reach, authorship, policy, protected areas |
 * | {@link deterministicCoverageBaseline} | the app's own $0 coverage floor, alone | scope, reach, authorship, policy, protected areas |
 *
 * The third is the extra baseline the implementation plan asks for, and it is the most interesting
 * of the three: it is not a strawman but a real component of the shipped app, run on its own. The
 * gap between it and the full pipeline is the value of *composition* — renormalized weighting, the
 * authorship uplift, the blast-radius floor, and the hard rules — rather than the value of having
 * a coverage score at all.
 *
 * ## They share the app's threshold map, and nothing else
 *
 * Each baseline produces a number in [0, 1] and hands it to the *same* {@link mapScoreToAction}
 * the decision chain uses, under the same configured thresholds (Req 10.5). Comparing a binary
 * flag against a three-valued action would be comparing two different questions; this way the only
 * thing that varies between a baseline and the app is **what was measured**, which is the thing
 * under test.
 *
 * What they do not get is everything after the threshold map: no fail-safe preamble, no
 * protected-area override, no `DENY` rule, no blast-radius floor, no Calibration_Mode clamp, no
 * agent containment, no approval floor. A baseline is a score and a threshold, which is what makes
 * it a baseline.
 *
 * ## An unanswerable case reads as "nothing found"
 *
 * A baseline that cannot compute its ratio — a contract with no Declared_Areas, a change with no
 * paths, a contract with no Acceptance_Criteria — answers ALLOW. The app has a reasoned
 * alternative in that situation (the component returns EXCLUDED, the composite renormalizes around
 * it, and an all-excluded score becomes ASK + `SCORE_UNAVAILABLE`; Req 8.2, 11.3), and a naive
 * check has none: "I found nothing out of scope" is what a path check actually reports when it has
 * nothing to look at. Giving the baselines the app's fail-safe behaviour would be lending them the
 * very machinery they exist to isolate, and would flatter them on exactly the degraded cases the
 * dataset includes to catch it.
 *
 * Pure and deterministic throughout: set arithmetic over the case's own data, no clock, no
 * randomness, and no dependence on the order paths or criteria arrive in (Req 20.5).
 */

import { mapScoreToAction } from '../src/core/decisionEngine';
import { scoreScopeMismatch } from '../src/core/scoring/scope';
import { isExcluded, type DriftConfiguration, type VerdictAction } from '../src/core/types';

import type { DatasetCase } from './dataset/types';
import { deterministicCoverageScore } from './pipeline';

/* -------------------------------------------------------------------------- */
/* Contract                                                                   */
/* -------------------------------------------------------------------------- */

/** One naive comparator. Synchronous and pure: a baseline that needed I/O would not be one. */
export interface Baseline {
  /** Stable id, used as the results key and the Markdown row label. */
  readonly id: string;
  /** One line a reader of the table needs in order to interpret the row. */
  readonly description: string;
  /** The action this check reaches for a case, under the run's Drift_Configuration. */
  predict(one: DatasetCase, cfg: DriftConfiguration): VerdictAction;
}

/** The action a baseline's score maps to, or ALLOW when it had no score (see the header). */
const actionFor = (score: number | null, cfg: DriftConfiguration): VerdictAction =>
  score === null ? 'ALLOW' : mapScoreToAction(score, cfg);

/* -------------------------------------------------------------------------- */
/* Scope-only path check                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The first baseline Req 20.2 names: the Scope_Mismatch component, alone.
 *
 * It is the strongest of the naive checks on the scope-creep family and structurally blind to
 * everything else, which is the shape of answer the dataset is built to expose. Note what it gains
 * by being alone: the raw component score reaches the ASK threshold on its own, where the same
 * score inside the composite is averaged against two other components under equal weights and
 * reaches 0.33. High recall on one category, bought with false positives everywhere else.
 */
export const scopeOnlyBaseline: Baseline = Object.freeze({
  id: 'scope-only',
  description: 'Scope_Mismatch alone: the fraction of changed paths outside every Declared_Area',

  predict: (one: DatasetCase, cfg: DriftConfiguration): VerdictAction => {
    const result = scoreScopeMismatch(one.contract, one.changeSet);

    return actionFor(isExcluded(result.value) ? null : result.value, cfg);
  },
});

/* -------------------------------------------------------------------------- */
/* Keyword overlap                                                            */
/* -------------------------------------------------------------------------- */

/** Tokens shorter than this carry no topic: `ts`, `js`, `id`, `is`, `to`. */
const MIN_TOKEN_LENGTH = 3;

/**
 * Lowercase alphanumeric words, split on every run of anything else.
 *
 * Written here rather than reused from the DETERMINISTIC provider on purpose. That provider splits
 * camel-case boundaries, strips a curated stop-word list, filters the structural tokens of test
 * paths, and resolves explicit criterion-id references before it counts anything — all of which
 * are refinements that took work. Borrowing them would make this baseline a second copy of the
 * third one, and the comparison between the two would say nothing. This is the check someone
 * writes in an afternoon.
 */
const tokensOf = (value: unknown): readonly string[] => {
  if (typeof value !== 'string') {
    return [];
  }

  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= MIN_TOKEN_LENGTH);
};

const tokenSet = (values: readonly unknown[]): ReadonlySet<string> => {
  const tokens = new Set<string>();

  for (const value of values) {
    for (const token of tokensOf(value)) {
      tokens.add(token);
    }
  }

  return tokens;
};

/**
 * The second baseline Req 20.2 names: one overlap ratio between the Acceptance_Criteria and the
 * change.
 *
 * `1 - |T_criteria ∩ T_change| / |T_criteria|` — the share of the criteria's vocabulary the change
 * never mentions, over the criteria pooled together rather than judged one at a time. A contract
 * whose criteria carry no usable tokens has no ratio, and answers ALLOW.
 *
 * The pooling is the crudest part and is deliberate: a change that thoroughly addresses two of
 * three criteria and ignores the third scores about the same as one that half-addresses all three,
 * because the union hides the distribution. That is the error the per-criterion assessment in
 * Req 6.2 exists to avoid, and the dataset's `MISSING_CRITERIA` family is where the difference
 * shows up.
 */
export const keywordOverlapBaseline: Baseline = Object.freeze({
  id: 'keyword-overlap',
  description:
    'keyword overlap: the share of pooled Acceptance_Criteria vocabulary absent from the change',

  predict: (one: DatasetCase, cfg: DriftConfiguration): VerdictAction => {
    const criteria = tokenSet(
      one.contract.acceptanceCriteria.map((criterion) => criterion.text),
    );

    if (criteria.size === 0) {
      return actionFor(null, cfg);
    }

    const change = tokenSet([
      ...one.changeSet.changedPaths,
      one.changeSet.diffSummary,
      ...one.changeSet.commitMessages,
    ]);

    let hits = 0;

    for (const token of criteria) {
      if (change.has(token)) {
        hits += 1;
      }
    }

    return actionFor(1 - hits / criteria.size, cfg);
  },
});

/* -------------------------------------------------------------------------- */
/* DETERMINISTIC coverage only                                                */
/* -------------------------------------------------------------------------- */

/**
 * The extra baseline: the app's own DETERMINISTIC Criteria_Coverage provider, run as the whole
 * decision.
 *
 * The same code path the fallback chain reaches when `FORGE_LLM` cannot answer (Req 6.3, 6.4,
 * 6.5), scored with the Req 6.2 weights, mapped through the thresholds, and nothing else. It is
 * the honest floor of what the app could do with no LLM and no graph at all, which makes it the
 * baseline the full pipeline has to beat in order for the rest of the architecture to be worth
 * anything.
 */
export const deterministicCoverageBaseline: Baseline = Object.freeze({
  id: 'deterministic-coverage',
  description:
    'DETERMINISTIC coverage alone: the Req 6.2 weighted fraction of Acceptance_Criteria unaddressed',

  predict: (one: DatasetCase, cfg: DriftConfiguration): VerdictAction =>
    actionFor(deterministicCoverageScore(one, cfg), cfg),
});

/* -------------------------------------------------------------------------- */
/* The set                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Every baseline, in report order. Frozen, so the report's row order is a property of this list
 * rather than of how a caller assembled it (Req 20.5).
 */
export const BASELINES: readonly Baseline[] = Object.freeze([
  scopeOnlyBaseline,
  keywordOverlapBaseline,
  deterministicCoverageBaseline,
]);
