/**
 * Property 8: Drift score is a bounded, deterministic renormalized mean (Req 8.1, 8.5, 8.6).
 *
 * Design statement: *for any* set of Component_Scores and any valid configuration, the composite
 * lies in [0, 1], is identical across repeated computation, and equals the weighted sum of the
 * non-excluded, non-disabled components divided by the sum of *their* weights.
 * **Validates: Requirements 8.1, 8.5, 8.6**
 *
 * The example tests in `driftScorer.test.ts` pin individual rules. This file states the universal
 * claim at the three layers the module is built from: `compositeScore` (the arithmetic),
 * `computeDriftScore` (floor and uplift on top of it), and `createDriftScorer` (components run
 * concurrently). The formula is checked against an independent reference implementation written
 * here rather than against `compositeScore` itself, so the property cannot be satisfied by the
 * implementation agreeing with itself.
 *
 * Generated component values are always finite and in [0, 1], which is what a well-behaved
 * component returns. A separate property feeds hostile values (out of range, NaN, infinite) to
 * show boundedness holds even when a component is defective.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  actorArb,
  changeSetArb,
  componentResultsArb,
  driftConfigurationArb,
  intentContractArb,
} from '../../../test/arbitraries';
import { createDeadline } from '../deadline';
import {
  COMPONENT_KEYS,
  EXCLUDED,
  type ComponentKey,
  type ComponentResult,
  type DriftConfiguration,
} from '../types';
import {
  compositeScore,
  computeDriftScore,
  createDriftScorer,
  type ScoringComponent,
} from './driftScorer';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/** Tolerance for comparing against the independent reference: far below any meaningful drift. */
const EPSILON = 1e-9;

/* -------------------------------------------------------------------------- */
/* Independent reference                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The spec statement, restated: weighted sum of components that are neither EXCLUDED nor disabled
 * (and carry a positive weight), divided by the sum of those weights; `'UNAVAILABLE'` when none.
 */
const referenceMean = (
  components: Record<ComponentKey, ComponentResult>,
  cfg: DriftConfiguration,
): number | 'UNAVAILABLE' => {
  const active = COMPONENT_KEYS.filter((key) => {
    const { value } = components[key];

    return (
      !cfg.disabledComponents.includes(key) &&
      cfg.weights[key] > 0 &&
      value !== EXCLUDED &&
      typeof value === 'number'
    );
  });

  const totalWeight = active.reduce((sum, key) => sum + cfg.weights[key], 0);

  if (totalWeight === 0) {
    return 'UNAVAILABLE';
  }

  const weighted = active.reduce((sum, key) => {
    const { value } = components[key];

    return sum + cfg.weights[key] * (value as number);
  }, 0);

  return weighted / totalWeight;
};

/* -------------------------------------------------------------------------- */
/* Generators                                                                 */
/* -------------------------------------------------------------------------- */

/** A component result a defective component might return: out of range, NaN, or infinite. */
const hostileResultArb = (): fc.Arbitrary<ComponentResult> =>
  fc.oneof(
    fc.double({ min: -1e6, max: 1e6, noNaN: true }).map((value) => ({ value })),
    fc.constantFrom(
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      2,
    ).map((value) => ({ value })),
    fc.constant<ComponentResult>({ value: EXCLUDED, reason: 'SCORE_UNAVAILABLE' }),
  );

const hostileResultsArb = (): fc.Arbitrary<Record<ComponentKey, ComponentResult>> =>
  fc.record({
    scope: hostileResultArb(),
    criteria: hostileResultArb(),
    blast: hostileResultArb(),
  });

/** A scoring component that returns a fixed result, so the scorer's composition is what varies. */
const fixedComponent = (key: ComponentKey, result: ComponentResult): ScoringComponent => ({
  key,
  score: async () => result,
});

/* -------------------------------------------------------------------------- */
/* Property 8                                                                 */
/* -------------------------------------------------------------------------- */

// Feature: intent-drift-guard, Property 8: Drift score is a bounded, deterministic renormalized mean
describe('Property 8: Drift score is a bounded, deterministic renormalized mean', () => {
  it('equals the weighted sum of contributing components over their weights, or UNAVAILABLE (Req 8.1)', () => {
    fc.assert(
      fc.property(componentResultsArb(), driftConfigurationArb(), (components, cfg) => {
        const expected = referenceMean(components, cfg);
        const actual = compositeScore(components, cfg);

        if (expected === 'UNAVAILABLE') {
          expect(actual).toBe('UNAVAILABLE');
        } else {
          expect(actual).not.toBe('UNAVAILABLE');
          expect(Math.abs((actual as number) - expected)).toBeLessThanOrEqual(EPSILON);
        }
      }),
      RUNS,
    );
  });

  it('lies in [0, 1] for any valid input (Req 8.6)', () => {
    fc.assert(
      fc.property(componentResultsArb(), driftConfigurationArb(), (components, cfg) => {
        const score = compositeScore(components, cfg);

        if (score !== 'UNAVAILABLE') {
          expect(Number.isFinite(score)).toBe(true);
          expect(score).toBeGreaterThanOrEqual(0);
          expect(score).toBeLessThanOrEqual(1);
        }
      }),
      RUNS,
    );
  });

  it('stays in [0, 1] even when components return out-of-range or non-finite values (Req 8.6)', () => {
    fc.assert(
      fc.property(hostileResultsArb(), driftConfigurationArb(), (components, cfg) => {
        const score = compositeScore(components, cfg);

        if (score !== 'UNAVAILABLE') {
          expect(Number.isFinite(score)).toBe(true);
          expect(score).toBeGreaterThanOrEqual(0);
          expect(score).toBeLessThanOrEqual(1);
        }
      }),
      RUNS,
    );
  });

  it('is deterministic: repeated computation, and any key insertion order, give the same score (Req 8.5)', () => {
    fc.assert(
      fc.property(componentResultsArb(), driftConfigurationArb(), (components, cfg) => {
        const first = compositeScore(components, cfg);
        const second = compositeScore(components, cfg);

        // The same components, inserted in the opposite key order.
        const reversed = Object.fromEntries(
          [...COMPONENT_KEYS].reverse().map((key) => [key, components[key]]),
        ) as Record<ComponentKey, ComponentResult>;

        expect(second).toBe(first);
        expect(compositeScore(reversed, cfg)).toBe(first);
      }),
      RUNS,
    );
  });

  it('the full Drift_Score is bounded, deterministic, and never below the composite (Req 8.1, 8.5, 8.6)', () => {
    fc.assert(
      fc.property(
        componentResultsArb(),
        changeSetArb(),
        driftConfigurationArb(),
        (components, changeSet, cfg) => {
          const first = computeDriftScore(components, changeSet, cfg);
          const second = computeDriftScore(components, changeSet, cfg);

          expect(second).toEqual(first);

          // Generated results carry no coverage provenance, so no fallback floor applies and the
          // pre-adjustment score is exactly the composite.
          expect(first.preAdjustmentScore).toBe(compositeScore(components, cfg));

          if (first.driftScore === 'UNAVAILABLE') {
            expect(first.preAdjustmentScore).toBe('UNAVAILABLE');
          } else {
            expect(first.driftScore).toBeGreaterThanOrEqual(0);
            expect(first.driftScore).toBeLessThanOrEqual(1);
            expect(first.driftScore).toBeGreaterThanOrEqual(first.preAdjustmentScore as number);
          }
        },
      ),
      RUNS,
    );
  });

  it('DriftScorer.score returns the same bounded score on repeated runs over concurrent components (Req 8.1, 8.5, 8.6)', async () => {
    await fc.assert(
      fc.asyncProperty(
        componentResultsArb(),
        intentContractArb(),
        changeSetArb(),
        driftConfigurationArb(),
        actorArb('HUMAN_UI'),
        async (components, contract, changeSet, cfg, actor) => {
          const scorer = createDriftScorer(
            COMPONENT_KEYS.map((key) => fixedComponent(key, components[key])),
          );
          const deadline = () => createDeadline(0, cfg.decisionBudgetMs, () => 0);

          const first = await scorer.score(contract, changeSet, cfg, deadline(), actor);
          const second = await scorer.score(contract, changeSet, cfg, deadline(), actor);

          expect(second).toEqual(first);

          // Disabled components are not invoked, so they read as EXCLUDED in the breakdown.
          const effective = Object.fromEntries(
            COMPONENT_KEYS.map((key) => [
              key,
              cfg.disabledComponents.includes(key) ? first.components[key] : components[key],
            ]),
          ) as Record<ComponentKey, ComponentResult>;

          expect(first.preAdjustmentScore).toBe(compositeScore(effective, cfg));

          if (first.driftScore !== 'UNAVAILABLE') {
            expect(first.driftScore).toBeGreaterThanOrEqual(0);
            expect(first.driftScore).toBeLessThanOrEqual(1);
          }
        },
      ),
      RUNS,
    );
  });
});
