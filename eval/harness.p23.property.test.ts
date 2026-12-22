/**
 * Property 23: Evaluation harness determinism (Req 20.5).
 *
 * Design statement: *for any* run with the same dataset version, seed, fixtures, and
 * Drift_Configuration, the Evaluation_Harness produces identical results.
 *
 * The harness has two surfaces, and each gets its own property:
 *
 * 1. **The whole run.** `runEvaluation` over the committed dataset, with and without the ablation
 *    variants, repeated and also run concurrently with a sibling. The serialized JSON and Markdown
 *    have to agree byte for byte with a reference run, which also covers the metrics, the baselines,
 *    the per-case rows, and the STUB call count. Concurrency is in the mix because a module-level
 *    counter or cache shared between runs would pass every sequential rerun and fail here.
 * 2. **The per-example results under any Drift_Configuration.** `scoreCases` over a random subset
 *    of the dataset, in a random order, under a random valid configuration (weights, thresholds,
 *    disabled components, authorship uplift). Two replays with fresh fixtures must agree, and each
 *    case's outcome must equal the one the full dataset replay produces under the same
 *    configuration: a case's result depends on the case and the configuration, not on its
 *    neighbours or its position. The configuration space includes every component disabled, so the
 *    `UNAVAILABLE` score (Req 8.2) and the fallback floor that now propagates it are replayed too.
 *
 * ## Why 100 runs is affordable
 *
 * A replay of the whole dataset is pure computation: no network, no clock, no filesystem beyond
 * the two committed files already loaded. The heaviest property (ablated runs, some concurrent)
 * finishes in about ten seconds at 100 runs, so the plan's `numRuns: 100` fits and nothing is cut.
 *
 * The dataset itself is the fixed input: Property 23 is about the harness, not the generator, whose
 * own reproducibility is asserted in `dataset/dataset.test.ts`.
 *
 * **Validates: Requirements 20.5**
 */
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';

import { validateConfiguration } from '../src/core/config';
import { COMPONENT_KEYS, type ComponentKey, type DriftConfiguration } from '../src/core/types';

import { coverageFixtures, loadDatasetBundle, type DatasetCase } from './dataset/index';
import { runEvaluation } from './harness';
import { createCoverageFixtures, scoreCases, type CaseOutcome } from './pipeline';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

const { dataset, recorded } = loadDatasetBundle();
const scripts = coverageFixtures(dataset, recorded);
const baseConfiguration = dataset.configuration;
const { environment } = dataset;

/** A fresh STUB provider per replay, so no call log or state is shared between two of them. */
const replay = (
  cases: readonly DatasetCase[],
  cfg: DriftConfiguration,
): Promise<readonly CaseOutcome[]> =>
  scoreCases(cases, cfg, createCoverageFixtures(scripts), environment);

/* -------------------------------------------------------------------------- */
/* Generators                                                                 */
/* -------------------------------------------------------------------------- */

/** Weight vectors with at least one positive entry, zeros included (a zero weight drops a component). */
const WEIGHT_VECTORS: readonly Readonly<Record<ComponentKey, number>>[] = [
  { scope: 1, criteria: 1, blast: 1 },
  { scope: 2, criteria: 1, blast: 1 },
  { scope: 1, criteria: 3, blast: 0 },
  { scope: 0, criteria: 0, blast: 1 },
  { scope: 0.5, criteria: 0.25, blast: 4 },
  { scope: 0, criteria: 1, blast: 0 },
];

/** `0 <= ask < block <= 1`, the only thresholds the app would accept (Req 9.2). */
const THRESHOLD_PAIRS: readonly (readonly [number, number])[] = [
  [0.4, 0.75],
  [0.2, 0.6],
  [0.5, 0.9],
  [0, 1],
  [0.3, 0.31],
];

/** A valid configuration derived from the dataset's own, differing in the knobs a run is sensitive to. */
const configurationArb = (): fc.Arbitrary<DriftConfiguration> =>
  fc
    .record({
      weights: fc.constantFrom(...WEIGHT_VECTORS),
      thresholds: fc.constantFrom(...THRESHOLD_PAIRS),
      disabled: fc.subarray([...COMPONENT_KEYS]),
      uplift: fc.constantFrom(0, 0.05, 0.1, 0.2),
    })
    .map(
      ({ weights, thresholds, disabled, uplift }): DriftConfiguration => ({
        ...baseConfiguration,
        weights: { ...weights },
        askThreshold: thresholds[0],
        blockThreshold: thresholds[1],
        disabledComponents: disabled,
        authorshipUpliftPerMarker: uplift,
      }),
    );

/** A non-empty subset of the dataset's cases, in an arbitrary order. */
const casesArb = (): fc.Arbitrary<readonly DatasetCase[]> =>
  fc.shuffledSubarray([...dataset.cases], { minLength: 1 });

/* -------------------------------------------------------------------------- */
/* Reference runs                                                             */
/* -------------------------------------------------------------------------- */

/** Full-dataset replays by configuration, so the order-independence property compares against one. */
const referenceOutcomes = new Map<string, Promise<ReadonlyMap<string, CaseOutcome>>>();

const referenceFor = (cfg: DriftConfiguration): Promise<ReadonlyMap<string, CaseOutcome>> => {
  const key = JSON.stringify(cfg);
  const cached = referenceOutcomes.get(key);

  if (cached !== undefined) {
    return cached;
  }

  const pending = replay(dataset.cases, cfg).then(
    (outcomes) => new Map(outcomes.map((one) => [one.caseId, one] as const)),
  );

  referenceOutcomes.set(key, pending);

  return pending;
};

/** The serialized artifacts of one run, which is what a reader of `eval/results/` actually sees. */
const artifactsOf = async (ablation: boolean): Promise<{ json: string; markdown: string; calls: number }> => {
  const result = await runEvaluation({ ablation });

  return { json: result.json, markdown: result.markdown, calls: result.coverageCalls };
};

let references: Record<'plain' | 'ablated', { json: string; markdown: string; calls: number }>;

beforeAll(async () => {
  references = { plain: await artifactsOf(false), ablated: await artifactsOf(true) };
});

/* -------------------------------------------------------------------------- */
/* The properties                                                             */
/* -------------------------------------------------------------------------- */

describe('Property 23: Evaluation harness determinism', () => {
  // Feature: intent-drift-guard, Property 23: Evaluation harness determinism
  it('reruns of the same dataset and configuration serialize to identical bytes, alone or concurrent', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        async (ablation, concurrent) => {
          const reference = ablation ? references.ablated : references.plain;

          // A sibling run in flight at the same time, with the opposite ablation setting, is the
          // case a shared mutable module-level value would corrupt.
          const [run, sibling] = concurrent
            ? await Promise.all([artifactsOf(ablation), artifactsOf(!ablation)])
            : [await artifactsOf(ablation), undefined];

          expect(run.json).toBe(reference.json);
          expect(run.markdown).toBe(reference.markdown);
          expect(run.calls).toBe(reference.calls);

          if (sibling !== undefined) {
            const siblingReference = ablation ? references.plain : references.ablated;

            expect(sibling.json).toBe(siblingReference.json);
            expect(sibling.markdown).toBe(siblingReference.markdown);
          }
        },
      ),
      RUNS,
    );
  }, 120_000);

  // Feature: intent-drift-guard, Property 23: Evaluation harness determinism
  it('replays any cases under any valid configuration to identical per-example results', async () => {
    await fc.assert(
      fc.asyncProperty(configurationArb(), casesArb(), async (cfg, cases) => {
        // The generator only produces configurations the app would accept (Req 9.2).
        expect(validateConfiguration(cfg, environment)).toEqual([]);

        const first = await replay(cases, cfg);
        const second = await replay(cases, cfg);

        // Same order in, same order out, and every field of every outcome equal.
        expect(second).toEqual(first);
        expect(JSON.stringify(second)).toBe(JSON.stringify(first));
        expect(first.map((one) => one.caseId)).toEqual(cases.map((one) => one.id));
      }),
      RUNS,
    );
  }, 120_000);

  // Feature: intent-drift-guard, Property 23: Evaluation harness determinism
  it('gives each case the same result whatever else is replayed with it and in whatever order', async () => {
    await fc.assert(
      fc.asyncProperty(configurationArb(), casesArb(), async (cfg, cases) => {
        const reference = await referenceFor(cfg);
        const outcomes = await replay(cases, cfg);

        for (const outcome of outcomes) {
          expect(outcome, outcome.caseId).toEqual(reference.get(outcome.caseId));
        }
      }),
      RUNS,
    );
  }, 120_000);
});
