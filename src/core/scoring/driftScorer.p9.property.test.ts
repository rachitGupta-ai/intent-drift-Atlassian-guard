/**
 * Property 9: All-excluded yields UNAVAILABLE (Req 8.2, 8.8).
 *
 * Design statement: *for any* Component_Scores in which every component is EXCLUDED or switched
 * off through `disabledComponents`, the composite Drift_Score is `'UNAVAILABLE'` — never 0, which
 * would read as "no drift detected" and map straight to ALLOW.
 *
 * Each key lands in one of three states, and the generator mixes them freely across the three
 * keys under any valid Drift_Configuration (including zero weights):
 *
 * - `EXCLUDED` — the component answered `EXCLUDED` with a reason (Req 8.2).
 * - `MISSING`  — the component has no entry in the scores record, which reads the same way.
 * - `DISABLED` — the component carries a perfectly good number, but ablation switched it off
 *   (Req 8.8), so the number must not reach the composite.
 *
 * A control property confirms the generator is not vacuous: as soon as one component is enabled,
 * weighted, and carrying a number, the result is a number.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { driftConfigurationArb, changeSetArb, reasonCodeArb } from '../../../test/arbitraries';
import {
  COMPONENT_KEYS,
  EXCLUDED,
  type ComponentKey,
  type ComponentResult,
  type DriftConfiguration,
} from '../types';
import { compositeScore, computeDriftScore, type ComponentScores } from './driftScorer';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

type KeyState = 'EXCLUDED' | 'MISSING' | 'DISABLED';

interface AllExcludedSample {
  components: ComponentScores;
  cfg: DriftConfiguration;
}

/** A score a component could legitimately report. */
const scoreArb = (): fc.Arbitrary<number> => fc.double({ min: 0, max: 1, noNaN: true });

/**
 * Component_Scores and a configuration in which no component can contribute: each key is
 * independently excluded, absent, or disabled while carrying a real number.
 */
const allExcludedArb = (): fc.Arbitrary<AllExcludedSample> =>
  fc
    .tuple(
      fc.array(fc.constantFrom<KeyState>('EXCLUDED', 'MISSING', 'DISABLED'), {
        minLength: COMPONENT_KEYS.length,
        maxLength: COMPONENT_KEYS.length,
      }),
      fc.array(scoreArb(), { minLength: COMPONENT_KEYS.length, maxLength: COMPONENT_KEYS.length }),
      fc.array(reasonCodeArb(), {
        minLength: COMPONENT_KEYS.length,
        maxLength: COMPONENT_KEYS.length,
      }),
    )
    .chain(([states, scores, reasons]) => {
      const disabledComponents = COMPONENT_KEYS.filter((_, i) => states[i] === 'DISABLED');
      const components: Partial<Record<ComponentKey, ComponentResult>> = {};

      COMPONENT_KEYS.forEach((key, i) => {
        if (states[i] === 'EXCLUDED') {
          components[key] = { value: EXCLUDED, reason: reasons[i]! };
        } else if (states[i] === 'DISABLED') {
          components[key] = { value: scores[i]! };
        }
      });

      return driftConfigurationArb({ disabledComponents }).map((cfg) => ({ components, cfg }));
    });

// Feature: intent-drift-guard, Property 9: All-excluded yields UNAVAILABLE
describe('Property 9: All-excluded yields UNAVAILABLE', () => {
  it('composite is UNAVAILABLE when every component is EXCLUDED, missing, or disabled (Req 8.2, 8.8)', () => {
    fc.assert(
      fc.property(allExcludedArb(), ({ components, cfg }) => {
        expect(compositeScore(components, cfg)).toBe('UNAVAILABLE');
      }),
      RUNS,
    );
  });

  it('composite is UNAVAILABLE when every component is EXCLUDED, whatever the configuration (Req 8.2)', () => {
    fc.assert(
      fc.property(
        driftConfigurationArb(),
        fc.array(reasonCodeArb(), { minLength: 3, maxLength: 3 }),
        (cfg, reasons) => {
          const components: ComponentScores = {
            scope: { value: EXCLUDED, reason: reasons[0]! },
            criteria: { value: EXCLUDED, reason: reasons[1]! },
            blast: { value: EXCLUDED, reason: reasons[2]! },
          };

          expect(compositeScore(components, cfg)).toBe('UNAVAILABLE');
        },
      ),
      RUNS,
    );
  });

  it('composite is UNAVAILABLE when every component is disabled, however good their scores (Req 8.8)', () => {
    fc.assert(
      fc.property(
        driftConfigurationArb({ disabledComponents: [...COMPONENT_KEYS] }),
        scoreArb(),
        scoreArb(),
        scoreArb(),
        (cfg, scope, criteria, blast) => {
          const components: ComponentScores = {
            scope: { value: scope },
            criteria: { value: criteria },
            blast: { value: blast },
          };

          expect(compositeScore(components, cfg)).toBe('UNAVAILABLE');
        },
      ),
      RUNS,
    );
  });

  it('the unavailable score survives the fallback floor and the authorship adjuster (Req 8.2)', () => {
    fc.assert(
      fc.property(allExcludedArb(), changeSetArb(), ({ components, cfg }, changeSet) => {
        const computation = computeDriftScore(components, changeSet, cfg);

        expect(computation.preAdjustmentScore).toBe('UNAVAILABLE');
        expect(computation.driftScore).toBe('UNAVAILABLE');
        expect(computation.coverageProvider).toBe('EXCLUDED');
      }),
      RUNS,
    );
  });

  it('control: one enabled, weighted, numeric component makes the score a number in [0, 1]', () => {
    fc.assert(
      fc.property(
        driftConfigurationArb({ disabledComponents: [] }),
        fc.constantFrom(...COMPONENT_KEYS),
        scoreArb(),
        (base, live, score) => {
          const cfg: DriftConfiguration = {
            ...base,
            weights: { ...base.weights, [live]: Math.max(base.weights[live], 0.1) },
          };
          const result = compositeScore({ [live]: { value: score } }, cfg);

          expect(result).not.toBe('UNAVAILABLE');
          expect(result).toBeGreaterThanOrEqual(0);
          expect(result).toBeLessThanOrEqual(1);
        },
      ),
      RUNS,
    );
  });
});
