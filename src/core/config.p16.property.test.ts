/**
 * Property 16: Configuration validation invariants (Req 9.2, 9.3).
 *
 * Design statement: *for any* submitted Drift_Configuration, it is accepted only if all weights
 * are non-negative, at least one weight is positive, and `0 <= ASK threshold < BLOCK threshold
 * <= 1`; otherwise the last valid version is retained.
 *
 * That statement has two directions and this file tests both, so neither can be satisfied
 * vacuously:
 *
 * - *necessity* — a submission that breaks a weight or threshold rule is always rejected, the
 *   error is reported against the offending field, and the stored configuration is left exactly
 *   as it was (Req 9.3);
 * - *sufficiency* — a submission that keeps every rule is accepted, with a new version number
 *   and the editing administrator recorded (Req 9.4), which is what makes the rejection side
 *   meaningful rather than a validator that refuses everything.
 *
 * Scope: the weight and threshold invariants named by Property 16. The provider, budget, and
 * spend-cap fields are Property 31 (`config.p31.property.test.ts`).
 *
 * Generated configurations come from `driftConfigurationArb`, which only produces configurations
 * satisfying every documented rule; each violation below is applied to one of those as a single
 * known defect, so an assertion failure points at one rule rather than a pile of them.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { applyConfigUpdate, validateConfiguration, type ConfigValidationError } from './config';
import {
  COMPONENT_KEYS,
  ENVIRONMENTS,
  type ComponentKey,
  type DriftConfiguration,
  type Environment,
} from './types';
import { accountIdArb, driftConfigurationArb } from '../../test/arbitraries';

/** Every property in this file runs the plan's minimum of 100 cases. */
const RUNS = { numRuns: 100 } as const;

const environmentArb = (): fc.Arbitrary<Environment> => fc.constantFrom(...ENVIRONMENTS);

const fieldsOf = (errors: ConfigValidationError[]): string[] =>
  errors.map((error) => error.field);

/* -------------------------------------------------------------------------- */
/* The invariants, restated independently of the implementation               */
/* -------------------------------------------------------------------------- */

/**
 * Req 9.2, first half: every weight is a non-negative number and at least one is strictly
 * positive. Written against `unknown` values because a submission is untrusted input — a stored
 * or form-supplied `weights` object can be absent, short a key, or carry NaN.
 */
const weightInvariantHolds = (cfg: DriftConfiguration): boolean => {
  const weights = cfg.weights as Partial<Record<ComponentKey, number>> | null | undefined;
  if (weights == null) return false;

  const values: unknown[] = COMPONENT_KEYS.map((key) => weights[key]);
  const numeric = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value);

  return values.every((value) => numeric(value) && value >= 0) && values.some((value) => numeric(value) && value > 0);
};

/** Req 9.2, second half: `0 <= askThreshold < blockThreshold <= 1`. */
const thresholdInvariantHolds = (cfg: DriftConfiguration): boolean =>
  typeof cfg.askThreshold === 'number' &&
  typeof cfg.blockThreshold === 'number' &&
  Number.isFinite(cfg.askThreshold) &&
  Number.isFinite(cfg.blockThreshold) &&
  cfg.askThreshold >= 0 &&
  cfg.askThreshold < cfg.blockThreshold &&
  cfg.blockThreshold <= 1;

/* -------------------------------------------------------------------------- */
/* Single-rule violations                                                     */
/* -------------------------------------------------------------------------- */

interface Violation {
  /** Shown in the fast-check counterexample, so a failure names the rule that broke. */
  readonly label: string;
  /** The field the error must be reported against, so the admin page can place it (Req 9.3). */
  readonly field: 'weights' | 'askThreshold' | 'blockThreshold';
  readonly apply: (cfg: DriftConfiguration) => DriftConfiguration;
}

/**
 * The only fields these violations may be blamed on. Asserting the reported set stays inside this
 * list catches a violation that accidentally breaks an unrelated rule, which would make the test
 * pass for the wrong reason. `blockThreshold: NaN` legitimately reports both threshold fields,
 * since a non-finite block threshold makes the ordering check unanswerable too.
 */
const BLAMEABLE_FIELDS: readonly string[] = ['weights', 'askThreshold', 'blockThreshold'];

const VIOLATIONS: readonly Violation[] = [
  {
    label: 'no positive weight',
    field: 'weights',
    apply: (cfg) => ({ ...cfg, weights: { scope: 0, criteria: 0, blast: 0 } }),
  },
  {
    label: 'negative weight',
    field: 'weights',
    apply: (cfg) => ({ ...cfg, weights: { ...cfg.weights, scope: -0.1 } }),
  },
  {
    label: 'negative weight beside a positive one',
    field: 'weights',
    apply: (cfg) => ({ ...cfg, weights: { ...cfg.weights, blast: -5, criteria: 1 } }),
  },
  {
    label: 'non-finite weight',
    field: 'weights',
    apply: (cfg) => ({ ...cfg, weights: { ...cfg.weights, criteria: Number.NaN } }),
  },
  {
    label: 'weight missing for a component',
    field: 'weights',
    apply: (cfg) => {
      const { criteria: _dropped, ...rest } = cfg.weights;
      return { ...cfg, weights: rest as Record<ComponentKey, number> };
    },
  },
  {
    label: 'weights absent entirely',
    field: 'weights',
    apply: (cfg) => ({
      ...cfg,
      weights: undefined as unknown as Record<ComponentKey, number>,
    }),
  },
  {
    label: 'ask threshold below 0',
    field: 'askThreshold',
    apply: (cfg) => ({ ...cfg, askThreshold: -0.01 }),
  },
  {
    label: 'ask threshold equal to block threshold',
    field: 'askThreshold',
    apply: (cfg) => ({ ...cfg, askThreshold: cfg.blockThreshold }),
  },
  {
    label: 'ask threshold above block threshold',
    field: 'askThreshold',
    // Clamped to 1 so this stays an ordering violation rather than also exceeding the range.
    apply: (cfg) => ({ ...cfg, askThreshold: Math.min(1, cfg.blockThreshold + 0.05) }),
  },
  {
    label: 'ask threshold not a number',
    field: 'askThreshold',
    apply: (cfg) => ({ ...cfg, askThreshold: Number.NaN }),
  },
  {
    label: 'block threshold above 1',
    field: 'blockThreshold',
    apply: (cfg) => ({ ...cfg, blockThreshold: 1.01 }),
  },
  {
    label: 'block threshold not a number',
    field: 'blockThreshold',
    apply: (cfg) => ({ ...cfg, blockThreshold: Number.NaN }),
  },
];

interface Submission {
  /** The version currently in force; always valid for `environment`. */
  readonly lastValid: DriftConfiguration;
  readonly submitted: DriftConfiguration;
  readonly editor: string;
  readonly environment: Environment;
  /** Present when `submitted` breaks exactly one weight or threshold rule. */
  readonly violation?: Violation;
}

/** A valid last-valid version, a valid submission, and the administrator submitting it. */
const validSubmissionArb = (): fc.Arbitrary<Submission> =>
  environmentArb().chain((environment) =>
    fc
      .record({
        lastValid: driftConfigurationArb({ environment }),
        submitted: driftConfigurationArb({ environment }),
        editor: accountIdArb(),
      })
      .map((parts) => ({ ...parts, environment })),
  );

/** The same, with exactly one weight or threshold rule broken in the submission. */
const violatingSubmissionArb = (): fc.Arbitrary<Submission> =>
  fc
    .tuple(validSubmissionArb(), fc.constantFrom(...VIOLATIONS))
    .map(([submission, violation]) => ({
      ...submission,
      submitted: violation.apply(submission.submitted),
      violation,
    }));

/* -------------------------------------------------------------------------- */
/* Property 16                                                                */
/* -------------------------------------------------------------------------- */

// Feature: intent-drift-guard, Property 16: Configuration validation invariants
describe('Property 16: Configuration validation invariants', () => {
  it('accepts a submission only if the weight and threshold invariants hold (Req 9.2)', () => {
    fc.assert(
      fc.property(
        fc.oneof(validSubmissionArb(), violatingSubmissionArb()),
        ({ lastValid, submitted, editor, environment }) => {
          const result = applyConfigUpdate(lastValid, submitted, editor, environment);
          if (!result.accepted) return;

          // Acceptance implies both halves of Req 9.2 on the configuration now in force.
          expect(weightInvariantHolds(result.configuration)).toBe(true);
          expect(thresholdInvariantHolds(result.configuration)).toBe(true);

          // An accepted result reports no errors and the stored version validates clean.
          expect(result.errors).toEqual([]);
          expect(validateConfiguration(result.configuration, environment)).toEqual([]);
        },
      ),
      RUNS,
    );
  });

  it('rejects a broken invariant, reports the field, and retains the last valid version (Req 9.3)', () => {
    fc.assert(
      fc.property(violatingSubmissionArb(), ({ lastValid, submitted, editor, environment, violation }) => {
        // `violatingSubmissionArb` always carries one; narrow for the type checker.
        expect(violation).toBeDefined();
        const broken = violation as Violation;

        // The invariant really is broken, independently of the validator under test.
        expect(weightInvariantHolds(submitted) && thresholdInvariantHolds(submitted)).toBe(false);

        const result = applyConfigUpdate(lastValid, submitted, editor, environment);

        expect(result.accepted).toBe(false);
        expect(result.errors.length).toBeGreaterThan(0);
        expect(fieldsOf(result.errors)).toContain(broken.field);
        // Nothing but the weight or threshold rules was broken by this violation.
        expect(fieldsOf(result.errors).every((field) => BLAMEABLE_FIELDS.includes(field))).toBe(true);

        // The last valid version stays in force, unchanged and still valid: no partial apply.
        expect(result.configuration).toEqual(lastValid);
        expect(result.configuration.version).toBe(lastValid.version);
        expect(result.configuration.editedBy).toBe(lastValid.editedBy);
        expect(validateConfiguration(result.configuration, environment)).toEqual([]);
      }),
      RUNS,
    );
  });

  it('accepts a submission that keeps every invariant, with a new version and the editor (Req 9.4)', () => {
    fc.assert(
      fc.property(validSubmissionArb(), ({ lastValid, submitted, editor, environment }) => {
        // Guard against a generator that stops producing valid configurations.
        expect(weightInvariantHolds(submitted)).toBe(true);
        expect(thresholdInvariantHolds(submitted)).toBe(true);

        const result = applyConfigUpdate(lastValid, submitted, editor, environment);

        expect(result.errors).toEqual([]);
        expect(result.accepted).toBe(true);
        expect(result.configuration.version).toBe(lastValid.version + 1);
        expect(result.configuration.editedBy).toBe(editor);

        // The submitted weights and thresholds are what took effect.
        expect(result.configuration.weights).toEqual(submitted.weights);
        expect(result.configuration.askThreshold).toBe(submitted.askThreshold);
        expect(result.configuration.blockThreshold).toBe(submitted.blockThreshold);
      }),
      RUNS,
    );
  });
});
