/**
 * The evaluation harness: load the dataset, replay it, score it against three baselines and five
 * ablation variants, and write the two artifacts (Req 20.2, 20.3, 20.4, 20.5, 20.6).
 *
 * `run.ts` is the thin command-line wrapper around {@link runEvaluation}; everything measurable
 * lives here so a test can drive a whole run in-process and compare two of them byte for byte.
 *
 * ## The five runs, and the one that is not a measurement
 *
 * `intent-drift-guard` is the app: the real pipeline, with the coverage provider answering from
 * recorded fixtures and the Teamwork Graph answering from recorded facts (see `pipeline.ts`).
 * Beside it run the three naive checks in `baselines.ts`. With `--ablation`, four more variants run
 * with one piece of the scorer removed each (Req 20.3).
 *
 * The app's own agreement with `expectedAction` is the run that is *not* a measurement, and
 * {@link CONSTRUCTION_CAVEAT} says so in both artifacts: the dataset's generator already rejected
 * any case whose data did not produce the action its family authored, so the app agreeing is a
 * consistency check. What the baselines and the ablations report is new information, because
 * nothing about them was consulted while the dataset was built.
 *
 * ## Counterfactual coverage
 *
 * Beside the classification numbers the app run also reports how often a flagged Verdict comes
 * with a Path_To_Allow (Req 25.8): the share of ASK/BLOCK cases with alternatives, the mean paths
 * the best alternative removes, and the share that reach ALLOW. It calls the shipped
 * `analyzePathToAllow` over each replayed Verdict, so the Criteria_Coverage score it holds comes
 * from the STUB fixtures and the Blast_Radius score from the recorded graph facts. See
 * `counterfactual.ts`.
 *
 * ## No Forge environment, and an assertion that keeps it that way
 *
 * The import graph reaches `src/core/**`, `test/support/stubCoverage.ts`, `eval/**`, and two node
 * built-ins. It deliberately does not reach `src/container.ts` or `src/index.ts`: `@forge/llm`
 * constructs its client at import time and reading the Forge runtime outside a sandbox throws
 * `Forge runtime not found`, which would make `npm run eval` unrunnable on a laptop (Req 20.6).
 *
 * Keeping that true by inspection is not enough — it is one convenience import away from being
 * false, and the failure would show up as a crash in CI rather than as a review comment. So
 * {@link assertNoForgeRuntime} checks the module cache and fails the run with an explanation. It is
 * cheap, it runs before and after the measurement, and it is the only guard that cannot be
 * satisfied by a comment.
 *
 * ## Determinism
 *
 * Every ordering is declared rather than observed: cases in dataset order, baselines in
 * {@link BASELINES} order, variants in {@link ABLATION_VARIANTS} order, slices in the dataset
 * vocabulary's order. Nothing reads a clock, a random source, or an environment variable, and the
 * artifact carries no timestamp (Req 20.5). The replay itself runs on a frozen clock — see
 * `pipeline.ts`.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { validateConfiguration } from '../src/core/config';
import { HELD_COMPONENTS } from '../src/core/counterfactual';
import { COMPONENT_KEYS, type ComponentKey, type DriftConfiguration } from '../src/core/types';

import { BASELINES } from './baselines';
import {
  coverageFixtures,
  loadDatasetBundle,
  type DatasetCase,
  type DatasetVersion,
  type LabelledDataset,
} from './dataset/index';
import { CURRENT_DATASET_VERSION } from './dataset/types';
import {
  reasonCodeAgreement,
  scoreRun,
  type Prediction,
  type ReasonCodeObservation,
} from './metrics';
import { counterfactualCases, counterfactualCoverage } from './counterfactual';
import { createCoverageFixtures, replayCases, scoreCases, type CaseOutcome } from './pipeline';
import {
  CONSTRUCTION_CAVEAT,
  caseRow,
  renderMarkdown,
  serializeArtifact,
  type ConfigurationIdentity,
  type DatasetIdentity,
  type EvaluationArtifact,
  type RunReport,
} from './report';

/* -------------------------------------------------------------------------- */
/* The no-Forge guard (Req 20.6)                                              */
/* -------------------------------------------------------------------------- */

/** A resolved module path inside an installed `@forge/*` package, on either path separator. */
const FORGE_MODULE_PATTERN = /[/\\]node_modules[/\\]@forge[/\\]/;

/** The `@forge/*` entries among some module ids, sorted. Split out so it can be tested directly. */
export const forgeModulesIn = (moduleIds: readonly string[]): readonly string[] =>
  Object.freeze(moduleIds.filter((id) => FORGE_MODULE_PATTERN.test(id)).sort());

/**
 * Every `@forge/*` module currently in the CommonJS require cache, sorted.
 *
 * Empty is the expected answer, and the only acceptable one for a harness run. Returns empty when
 * there is no require cache to read — under an ESM loader or a bundler's own module registry —
 * because a guard that cannot see is not entitled to claim anything either way. `npm run eval`
 * goes through tsx in CommonJS, where the cache is real, and the runner prints the count so the
 * claim is visible in the output rather than taken on trust.
 */
export const loadedForgeModules = (): readonly string[] => {
  const cache = typeof require === 'undefined' ? undefined : require.cache;

  return cache == null ? Object.freeze([]) : forgeModulesIn(Object.keys(cache));
};

/**
 * Fails the run when a `@forge/*` module has been loaded (Req 20.6).
 *
 * The message names the offenders and the fix, because the person who trips this will be someone
 * who added an innocuous-looking import three modules away and has no reason to know that
 * `@forge/llm` reads the Forge runtime at import time.
 *
 * @param loaded the modules to judge; defaults to the live require cache.
 */
export const assertNoForgeRuntime = (
  loaded: readonly string[] = loadedForgeModules(),
): void => {
  if (loaded.length === 0) {
    return;
  }

  throw new Error(
    `the evaluation harness loaded ${String(loaded.length)} @forge/* module(s), which Req 20.6 ` +
      `forbids: @forge/llm builds its client at import time and throws outside a Forge sandbox, ` +
      `so npm run eval would stop working locally. Import only src/core/**, ` +
      `test/support/stubCoverage.ts, and eval/**. Loaded: ${loaded.join(', ')}`,
  );
};

/* -------------------------------------------------------------------------- */
/* Ablation (Req 20.3)                                                        */
/* -------------------------------------------------------------------------- */

/** One ablation variant: a configuration edit, and what removing that piece is expected to cost. */
export interface AblationVariant {
  readonly id: string;
  readonly description: string;
  apply(cfg: DriftConfiguration): DriftConfiguration;
}

/**
 * Switches one scoring component off through `disabledComponents` (Req 8.8).
 *
 * The real ablation knob, not a harness-only shortcut: `createDriftScorer` does not even invoke a
 * disabled component, the composite renormalizes over the two that remain, and — for `blast` — the
 * decision chain's ASK floor finds no `teamCount` to read, because the floor reads the component's
 * own detail. That last part is worth stating: ablating `blast` removes the floor as well as the
 * score, which is why it is the variant the cross-team family is most sensitive to.
 */
const withoutComponent = (key: ComponentKey): AblationVariant => ({
  id: `no-${key}`,
  description: `${key} component disabled through disabledComponents (Req 8.8)`,

  apply: (cfg): DriftConfiguration => ({
    ...cfg,
    disabledComponents: [...new Set([...(cfg.disabledComponents ?? []), key])],
  }),
});

/**
 * Disables the Authorship_Risk_Adjuster by setting its per-marker uplift to zero (Req 8.3).
 *
 * Zero rather than a flag because zero is what the adjuster itself reads: `adjustAuthorshipRisk`
 * returns the base score untouched when the uplift is not positive, so the step runs and
 * contributes nothing. Agent_Risk_Markers are still detected and still reported on the Verdict —
 * the ablation removes the *cost* of a marker, not the observation, which is exactly the
 * distinction Req 8.3 draws.
 *
 * Agent containment (Req 10.7) is untouched, because it is a decision-chain floor rather than a
 * score adjustment: an agent change with no accountable human is still raised off ALLOW.
 */
const withoutAuthorshipAdjuster: AblationVariant = {
  id: 'no-authorship',
  description: 'Authorship_Risk_Adjuster disabled: authorshipUpliftPerMarker = 0 (Req 8.3)',

  apply: (cfg): DriftConfiguration => ({ ...cfg, authorshipUpliftPerMarker: 0 }),
};

/**
 * Each scoring component disabled in turn, then the Authorship_Risk_Adjuster — the exact list
 * Req 20.3 asks for, in `COMPONENT_KEYS` order so the report's rows never move.
 */
export const ABLATION_VARIANTS: readonly AblationVariant[] = Object.freeze([
  ...COMPONENT_KEYS.map(withoutComponent),
  withoutAuthorshipAdjuster,
]);

/* -------------------------------------------------------------------------- */
/* Scoring a run                                                              */
/* -------------------------------------------------------------------------- */

/** The prediction shape the metrics consume, read off a replayed case. */
const predictionOf = (outcome: CaseOutcome): Prediction => ({
  caseId: outcome.caseId,
  label: outcome.label,
  driftCategory: outcome.driftCategory,
  conditions: outcome.conditions,
  expectedAction: outcome.expectedAction,
  action: outcome.action,
});

const observationOf = (outcome: CaseOutcome): ReasonCodeObservation => ({
  caseId: outcome.caseId,
  expectedReasonCodes: outcome.expectedReasonCodes,
  reasonCodes: outcome.reasonCodes,
});

/** A replayed run as a report row: classification, agreement, slices, Reason_Code containment. */
const reportOf = (
  id: string,
  kind: RunReport['kind'],
  description: string,
  outcomes: readonly CaseOutcome[],
): RunReport => ({
  id,
  kind,
  description,
  metrics: scoreRun(outcomes.map(predictionOf)),
  reasonCodes: reasonCodeAgreement(outcomes.map(observationOf)),
});

/**
 * A baseline as a report row.
 *
 * The baseline predicts an action per case and is then scored by the same {@link scoreRun} the app
 * run goes through. No Reason_Codes: a baseline produces a number and a threshold comparison, not
 * a Verdict, and inventing codes for it would make the agreement column meaningless.
 */
const baselineReport = (
  baseline: (typeof BASELINES)[number],
  cases: readonly DatasetCase[],
  cfg: DriftConfiguration,
): RunReport => ({
  id: baseline.id,
  kind: 'BASELINE',
  description: baseline.description,
  metrics: scoreRun(
    cases.map((one) => ({
      caseId: one.id,
      label: one.label,
      driftCategory: one.driftCategory,
      conditions: one.conditions,
      expectedAction: one.expectedAction,
      action: baseline.predict(one, cfg),
    })),
  ),
});

/* -------------------------------------------------------------------------- */
/* Identity recorded in the artifact                                          */
/* -------------------------------------------------------------------------- */

const datasetIdentity = (dataset: LabelledDataset): DatasetIdentity => ({
  version: dataset.version,
  seed: dataset.seed,
  generator: dataset.generator,
  coverageFixtures: dataset.coverageFixtures,
  caseCount: dataset.caseCount,
  labelCounts: dataset.labelCounts,
  categoryCounts: dataset.categoryCounts,
});

const configurationIdentity = (cfg: DriftConfiguration): ConfigurationIdentity => ({
  version: cfg.version,
  weights: { ...cfg.weights },
  askThreshold: cfg.askThreshold,
  blockThreshold: cfg.blockThreshold,
  blastRadiusTeamFloor: cfg.blastRadiusTeamFloor,
  authorshipUpliftPerMarker: cfg.authorshipUpliftPerMarker,
  calibrationMinimum: cfg.calibrationMinimum,
  coverageProvider: cfg.coverageProvider,
  deterministicFallbackEnabled: cfg.deterministicFallbackEnabled,
});

/* -------------------------------------------------------------------------- */
/* The run                                                                    */
/* -------------------------------------------------------------------------- */

/** The id the app's own run is reported under. */
export const APP_RUN_ID = 'intent-drift-guard';

const APP_RUN_DESCRIPTION =
  'the full pipeline: Scope_Mismatch + Criteria_Coverage (STUB fixtures) + Blast_Radius, ' +
  'composed and renormalized, authorship uplift, then the ordered decision chain';

export interface EvaluationOptions {
  /** Which dataset version to replay. Defaults to {@link CURRENT_DATASET_VERSION}. */
  readonly version?: DatasetVersion;
  /** Run the ablation variants as well (Req 20.3). */
  readonly ablation?: boolean;
}

/** A completed run: the artifact, both serializations, and the coverage calls it made. */
export interface EvaluationResult {
  readonly artifact: EvaluationArtifact;
  readonly json: string;
  readonly markdown: string;
  /** Per-case outcomes of the unablated app run, in dataset order. */
  readonly outcomes: readonly CaseOutcome[];
  /** STUB `assess` calls made by the app run: one per case with Acceptance_Criteria. */
  readonly coverageCalls: number;
}

/**
 * Loads a dataset version, replays it, and scores everything (Req 20.2, 20.3, 20.4).
 *
 * The configuration is validated against the environment the dataset declares before anything is
 * scored. A harness that measured a configuration the app would have rejected measures nothing,
 * and this is also where `coverageProvider: 'STUB'` outside production is confirmed rather than
 * assumed (Req 9.2).
 *
 * Each run gets its own STUB provider so the call log of the unablated app run is exactly its own,
 * which is what makes {@link EvaluationResult.coverageCalls} a usable assertion.
 */
export const runEvaluation = async (
  options: EvaluationOptions = {},
): Promise<EvaluationResult> => {
  assertNoForgeRuntime();

  const version = options.version ?? CURRENT_DATASET_VERSION;
  const { dataset, recorded } = loadDatasetBundle(version);
  const cfg = dataset.configuration;
  const { environment } = dataset;

  const invalid = validateConfiguration(cfg, environment);

  if (invalid.length > 0) {
    throw new Error(
      `${dataset.version} declares a Drift_Configuration that is invalid in ${environment}: ` +
        invalid.map((error) => `${error.field}: ${error.message}`).join('; '),
    );
  }

  const scripts = coverageFixtures(dataset, recorded);
  const appFixtures = createCoverageFixtures(scripts);
  const replayed = await replayCases(dataset.cases, cfg, appFixtures, environment);
  const outcomes = Object.freeze(replayed.map((one) => one.outcome));

  // Advice on the Verdicts the app actually returned, so the unablated run only (Req 25.8).
  const counterfactuals = counterfactualCases(dataset.cases, replayed, cfg);

  const runs: RunReport[] = [
    reportOf(APP_RUN_ID, 'APP', APP_RUN_DESCRIPTION, outcomes),
    ...BASELINES.map((baseline) => baselineReport(baseline, dataset.cases, cfg)),
  ];

  const ablation: RunReport[] = [];

  if (options.ablation === true) {
    for (const variant of ABLATION_VARIANTS) {
      const variantOutcomes = await scoreCases(
        dataset.cases,
        variant.apply(cfg),
        createCoverageFixtures(scripts),
        environment,
      );

      ablation.push(reportOf(variant.id, 'ABLATION', variant.description, variantOutcomes));
    }
  }

  const artifact: EvaluationArtifact = {
    harness: 'eval/run.ts',
    environment,
    dataset: datasetIdentity(dataset),
    configuration: configurationIdentity(cfg),
    measurement: {
      positiveClass: 'DRIFTED',
      flaggedActions: ['ASK', 'BLOCK'],
      caveat: CONSTRUCTION_CAVEAT,
    },
    runs: Object.freeze(runs),
    ablation: Object.freeze(ablation),
    counterfactual: counterfactualCoverage(counterfactuals, HELD_COMPONENTS),
    cases: Object.freeze(
      outcomes.map((outcome, index) => caseRow(outcome, counterfactuals[index])),
    ),
  };

  assertNoForgeRuntime();

  return {
    artifact,
    json: serializeArtifact(artifact),
    markdown: renderMarkdown(artifact),
    outcomes,
    coverageCalls: appFixtures.provider.callCount(),
  };
};

/* -------------------------------------------------------------------------- */
/* Writing the artifacts                                                      */
/* -------------------------------------------------------------------------- */

/** Where results go, relative to the repository root. Git-ignored: results are reproducible. */
export const DEFAULT_RESULTS_DIRECTORY = 'eval/results';

/** `<dataset>-<seed>`, the stem the implementation plan names. */
export const resultsBasename = (identity: DatasetIdentity): string =>
  `${identity.version}-${String(identity.seed)}`;

/** The repository root, relative to this module. */
const repositoryRoot = (): string => resolve(__dirname, '..');

export interface WrittenResults {
  readonly jsonPath: string;
  readonly markdownPath: string;
}

/**
 * Writes `<out>/<dataset>-<seed>.json` and `.md`, creating the directory if needed.
 *
 * The stem carries the dataset version and seed rather than a run index or an instant, so a rerun
 * of the same dataset overwrites its own file. That is deliberate: two runs of the same inputs are
 * byte-identical (Req 20.5), so keeping both would only invite someone to diff a file against
 * itself.
 */
export const writeResults = (
  result: EvaluationResult,
  outDirectory: string = DEFAULT_RESULTS_DIRECTORY,
): WrittenResults => {
  const directory = resolve(repositoryRoot(), outDirectory);
  const stem = resultsBasename(result.artifact.dataset);

  mkdirSync(directory, { recursive: true });

  const jsonPath = resolve(directory, `${stem}.json`);
  const markdownPath = resolve(directory, `${stem}.md`);

  writeFileSync(jsonPath, result.json, 'utf8');
  writeFileSync(markdownPath, result.markdown, 'utf8');

  return { jsonPath, markdownPath };
};
