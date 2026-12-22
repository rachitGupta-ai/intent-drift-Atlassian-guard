/**
 * Property 31: Provider and budget configuration validation (Req 9.2, 9.3).
 *
 * Design statement: *for any* submitted Drift_Configuration, it is rejected (and the last valid
 * version retained) if `coverageProvider` is STUB in the production environment, if
 * `detPartialThreshold >= detAddressedThreshold` or either is outside [0, 1], if a spend cap is
 * negative, if token limits are non-positive, or if `actionBudgetMs` / `panelBudgetMs` violate
 * their bounds; otherwise these fields are accepted.
 *
 * Both directions are tested, so neither can be satisfied vacuously:
 *
 * - *necessity* — a submission that breaks one of these rules is always rejected, the error is
 *   reported against the offending field, and the stored configuration is left exactly as it was
 *   (Req 9.3);
 * - *sufficiency* — a submission that keeps every rule is accepted and those field values are
 *   what take effect, which is what makes the rejection side meaningful rather than a validator
 *   that refuses everything.
 *
 * Scope: the provider, deterministic-threshold, spend-cap, token-limit, surface-budget,
 * coverage-share, and model-id fields named by Property 31. The weight and threshold invariants
 * are Property 16 (`config.p16.property.test.ts`).
 *
 * The invariants are restated here from the design statement rather than imported from
 * `config.ts`, so the test cannot agree with a wrong implementation by construction. The panel
 * ceiling (24 000 ms — the Forge resolver hard limit with a margin) is likewise written as a
 * literal rather than read from the module under test.
 *
 * Generated configurations come from `driftConfigurationArb`, which only produces configurations
 * satisfying every documented rule; each violation below is applied to one of those as a single
 * known defect, so an assertion failure points at one rule rather than a pile of them.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { applyConfigUpdate, validateConfiguration, type ConfigValidationError } from './config';
import {
  COVERAGE_PROVIDER_KINDS,
  ENVIRONMENTS,
  type CoverageProviderKind,
  type DriftConfiguration,
  type Environment,
} from './types';
import { accountIdArb, driftConfigurationArb } from '../../test/arbitraries';

/** Every property in this file runs the plan's minimum of 100 cases. */
const RUNS = { numRuns: 100 } as const;

/** The documented `panelBudgetMs` ceiling, restated independently of `config.ts`. */
const PANEL_CEILING_MS = 24_000;

const environmentArb = (): fc.Arbitrary<Environment> => fc.constantFrom(...ENVIRONMENTS);

/** Environments in which the STUB coverage provider is a legitimate choice. */
const nonProductionEnvironmentArb = (): fc.Arbitrary<Environment> =>
  fc.constantFrom(...ENVIRONMENTS.filter((environment) => environment !== 'production'));

const fieldsOf = (errors: ConfigValidationError[]): string[] => errors.map((error) => error.field);

/* -------------------------------------------------------------------------- */
/* The invariants, restated independently of the implementation               */
/* -------------------------------------------------------------------------- */

/**
 * Written against `unknown` values throughout: a submission is untrusted input from an admin form
 * or from stored JSON, so a field the type calls `number` can arrive as NaN, a string, or absent.
 */
const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const nonBlank = (value: unknown): boolean => typeof value === 'string' && value.trim() !== '';

/** The provider is a known kind, and STUB — a test double — is never permitted in production. */
const providerInvariantHolds = (cfg: DriftConfiguration, environment: Environment): boolean =>
  (COVERAGE_PROVIDER_KINDS as readonly unknown[]).includes(cfg.coverageProvider) &&
  !(cfg.coverageProvider === 'STUB' && environment === 'production');

/** `0 <= detPartialThreshold < detAddressedThreshold <= 1`. */
const detThresholdInvariantHolds = (cfg: DriftConfiguration): boolean =>
  finite(cfg.detPartialThreshold) &&
  finite(cfg.detAddressedThreshold) &&
  cfg.detPartialThreshold >= 0 &&
  cfg.detPartialThreshold < cfg.detAddressedThreshold &&
  cfg.detAddressedThreshold <= 1;

/** Spend caps are non-negative; token limits are strictly positive. */
const spendInvariantHolds = (cfg: DriftConfiguration): boolean =>
  finite(cfg.llmMonthlyBudgetUsd) &&
  cfg.llmMonthlyBudgetUsd >= 0 &&
  finite(cfg.llmDailyCallCapPerInstall) &&
  cfg.llmDailyCallCapPerInstall >= 0 &&
  finite(cfg.llmMaxInputTokens) &&
  cfg.llmMaxInputTokens > 0 &&
  finite(cfg.llmMaxOutputTokens) &&
  cfg.llmMaxOutputTokens > 0;

/**
 * `0 < actionBudgetMs <= decisionBudgetMs`, `0 < panelBudgetMs <= min(decisionBudgetMs, 24000)`,
 * and `0 < coverageShare < 1`.
 */
const budgetInvariantHolds = (cfg: DriftConfiguration): boolean =>
  finite(cfg.decisionBudgetMs) &&
  cfg.decisionBudgetMs > 0 &&
  finite(cfg.actionBudgetMs) &&
  cfg.actionBudgetMs > 0 &&
  cfg.actionBudgetMs <= cfg.decisionBudgetMs &&
  finite(cfg.panelBudgetMs) &&
  cfg.panelBudgetMs > 0 &&
  cfg.panelBudgetMs <= Math.min(cfg.decisionBudgetMs, PANEL_CEILING_MS) &&
  finite(cfg.coverageShare) &&
  cfg.coverageShare > 0 &&
  cfg.coverageShare < 1;

/** Both configured model ids are non-empty, since the spend guard prices calls by model id. */
const modelIdInvariantHolds = (cfg: DriftConfiguration): boolean =>
  nonBlank(cfg.forgeLlmDefaultModel) && nonBlank(cfg.forgeLlmEscalationModel);

/** Every rule Property 31 names, as one predicate. */
const property31InvariantHolds = (cfg: DriftConfiguration, environment: Environment): boolean =>
  providerInvariantHolds(cfg, environment) &&
  detThresholdInvariantHolds(cfg) &&
  spendInvariantHolds(cfg) &&
  budgetInvariantHolds(cfg) &&
  modelIdInvariantHolds(cfg);

/* -------------------------------------------------------------------------- */
/* Single-rule violations                                                     */
/* -------------------------------------------------------------------------- */

/** The fields a Property 31 violation may be blamed on. */
const BLAMEABLE_FIELDS: readonly string[] = [
  'coverageProvider',
  'detPartialThreshold',
  'detAddressedThreshold',
  'llmMonthlyBudgetUsd',
  'llmDailyCallCapPerInstall',
  'llmMaxInputTokens',
  'llmMaxOutputTokens',
  'actionBudgetMs',
  'panelBudgetMs',
  'coverageShare',
  'forgeLlmDefaultModel',
  'forgeLlmEscalationModel',
];

interface Violation {
  /** Shown in the fast-check counterexample, so a failure names the rule that broke. */
  readonly label: string;
  /** The field the error must be reported against, so the admin page can place it (Req 9.3). */
  readonly field: (typeof BLAMEABLE_FIELDS)[number];
  /** Pinned when the mutation is only a violation in a particular environment. */
  readonly environment?: Environment;
  readonly apply: (cfg: DriftConfiguration) => DriftConfiguration;
}

const VIOLATIONS: readonly Violation[] = [
  // Provider (Req 9.2): enum membership, and STUB barred from production.
  {
    label: 'STUB coverage provider in production',
    field: 'coverageProvider',
    environment: 'production',
    apply: (cfg) => ({ ...cfg, coverageProvider: 'STUB' }),
  },
  {
    label: 'coverage provider outside the enum',
    field: 'coverageProvider',
    apply: (cfg) => ({
      ...cfg,
      coverageProvider: 'OLLAMA' as unknown as CoverageProviderKind,
    }),
  },
  {
    label: 'coverage provider absent',
    field: 'coverageProvider',
    apply: (cfg) => ({
      ...cfg,
      coverageProvider: undefined as unknown as CoverageProviderKind,
    }),
  },

  // Deterministic coverage thresholds: ordered, and both inside [0, 1].
  {
    label: 'deterministic thresholds equal',
    field: 'detAddressedThreshold',
    apply: (cfg) => ({ ...cfg, detAddressedThreshold: cfg.detPartialThreshold }),
  },
  {
    label: 'partial threshold above addressed threshold',
    // Clamped to 1 so this stays an ordering violation rather than also leaving the range.
    field: 'detAddressedThreshold',
    apply: (cfg) => ({
      ...cfg,
      detPartialThreshold: Math.min(1, cfg.detAddressedThreshold + 0.05),
    }),
  },
  {
    label: 'partial threshold below 0',
    field: 'detPartialThreshold',
    apply: (cfg) => ({ ...cfg, detPartialThreshold: -0.01 }),
  },
  {
    label: 'addressed threshold above 1',
    field: 'detAddressedThreshold',
    apply: (cfg) => ({ ...cfg, detAddressedThreshold: 1.01 }),
  },
  {
    label: 'addressed threshold not a number',
    field: 'detAddressedThreshold',
    apply: (cfg) => ({ ...cfg, detAddressedThreshold: Number.NaN }),
  },

  // Spend caps: non-negative.
  {
    label: 'negative monthly budget',
    field: 'llmMonthlyBudgetUsd',
    apply: (cfg) => ({ ...cfg, llmMonthlyBudgetUsd: -0.01 }),
  },
  {
    label: 'monthly budget not a number',
    field: 'llmMonthlyBudgetUsd',
    apply: (cfg) => ({ ...cfg, llmMonthlyBudgetUsd: Number.NaN }),
  },
  {
    label: 'negative daily call cap',
    field: 'llmDailyCallCapPerInstall',
    apply: (cfg) => ({ ...cfg, llmDailyCallCapPerInstall: -1 }),
  },

  // Token limits: strictly positive.
  {
    label: 'zero input token limit',
    field: 'llmMaxInputTokens',
    apply: (cfg) => ({ ...cfg, llmMaxInputTokens: 0 }),
  },
  {
    label: 'negative input token limit',
    field: 'llmMaxInputTokens',
    apply: (cfg) => ({ ...cfg, llmMaxInputTokens: -4000 }),
  },
  {
    label: 'zero output token limit',
    field: 'llmMaxOutputTokens',
    apply: (cfg) => ({ ...cfg, llmMaxOutputTokens: 0 }),
  },
  {
    label: 'output token limit not a number',
    field: 'llmMaxOutputTokens',
    apply: (cfg) => ({ ...cfg, llmMaxOutputTokens: Number.NaN }),
  },

  // Surface budgets: 0 < action <= decision, 0 < panel <= min(decision, 24000).
  {
    label: 'action budget above the decision budget',
    field: 'actionBudgetMs',
    apply: (cfg) => ({ ...cfg, actionBudgetMs: cfg.decisionBudgetMs + 1 }),
  },
  {
    label: 'zero action budget',
    field: 'actionBudgetMs',
    apply: (cfg) => ({ ...cfg, actionBudgetMs: 0 }),
  },
  {
    label: 'panel budget above the resolver ceiling',
    field: 'panelBudgetMs',
    apply: (cfg) => ({ ...cfg, panelBudgetMs: PANEL_CEILING_MS + 1 }),
  },
  {
    label: 'panel budget above the decision budget',
    field: 'panelBudgetMs',
    apply: (cfg) => ({ ...cfg, panelBudgetMs: cfg.decisionBudgetMs + 1 }),
  },
  {
    label: 'negative panel budget',
    field: 'panelBudgetMs',
    apply: (cfg) => ({ ...cfg, panelBudgetMs: -1 }),
  },

  // Coverage share: strictly inside (0, 1), since it apportions the decision budget.
  {
    label: 'coverage share at 0',
    field: 'coverageShare',
    apply: (cfg) => ({ ...cfg, coverageShare: 0 }),
  },
  {
    label: 'coverage share at 1',
    field: 'coverageShare',
    apply: (cfg) => ({ ...cfg, coverageShare: 1 }),
  },
  {
    label: 'coverage share above 1',
    field: 'coverageShare',
    apply: (cfg) => ({ ...cfg, coverageShare: 1.4 }),
  },

  // Model ids: non-empty.
  {
    label: 'empty default model id',
    field: 'forgeLlmDefaultModel',
    apply: (cfg) => ({ ...cfg, forgeLlmDefaultModel: '' }),
  },
  {
    label: 'whitespace-only escalation model id',
    field: 'forgeLlmEscalationModel',
    apply: (cfg) => ({ ...cfg, forgeLlmEscalationModel: '   ' }),
  },
];

interface Submission {
  /** The version currently in force; always valid for `environment`. */
  readonly lastValid: DriftConfiguration;
  readonly submitted: DriftConfiguration;
  readonly editor: string;
  readonly environment: Environment;
  /** Present when `submitted` breaks exactly one Property 31 rule. */
  readonly violation?: Violation;
}

/** A valid last-valid version, a valid submission, and the administrator submitting it. */
const validSubmissionArb = (
  environmentSource: fc.Arbitrary<Environment> = environmentArb(),
): fc.Arbitrary<Submission> =>
  environmentSource.chain((environment) =>
    fc
      .record({
        lastValid: driftConfigurationArb({ environment }),
        submitted: driftConfigurationArb({ environment }),
        editor: accountIdArb(),
      })
      .map((parts) => ({ ...parts, environment })),
  );

/** The same, with exactly one Property 31 rule broken in the submission. */
const violatingSubmissionArb = (): fc.Arbitrary<Submission> =>
  fc.constantFrom(...VIOLATIONS).chain((violation) =>
    validSubmissionArb(
      violation.environment === undefined
        ? environmentArb()
        : fc.constant(violation.environment),
    ).map((submission) => ({
      ...submission,
      submitted: violation.apply(submission.submitted),
      violation,
    })),
  );

/* -------------------------------------------------------------------------- */
/* Property 31                                                                */
/* -------------------------------------------------------------------------- */

// Feature: intent-drift-guard, Property 31: Provider and budget configuration validation
describe('Property 31: Provider and budget configuration validation', () => {
  it('accepts a submission only if every provider, threshold, cap, and budget rule holds (Req 9.2)', () => {
    fc.assert(
      fc.property(
        fc.oneof(validSubmissionArb(), violatingSubmissionArb()),
        ({ lastValid, submitted, editor, environment }) => {
          const result = applyConfigUpdate(lastValid, submitted, editor, environment);
          if (!result.accepted) return;

          // Acceptance implies every Property 31 rule on the configuration now in force.
          expect(providerInvariantHolds(result.configuration, environment)).toBe(true);
          expect(detThresholdInvariantHolds(result.configuration)).toBe(true);
          expect(spendInvariantHolds(result.configuration)).toBe(true);
          expect(budgetInvariantHolds(result.configuration)).toBe(true);
          expect(modelIdInvariantHolds(result.configuration)).toBe(true);

          // An accepted result reports no errors and the stored version validates clean.
          expect(result.errors).toEqual([]);
          expect(validateConfiguration(result.configuration, environment)).toEqual([]);
        },
      ),
      RUNS,
    );
  });

  it('rejects a broken rule, reports the field, and retains the last valid version (Req 9.3)', () => {
    fc.assert(
      fc.property(
        violatingSubmissionArb(),
        ({ lastValid, submitted, editor, environment, violation }) => {
          // `violatingSubmissionArb` always carries one; narrow for the type checker.
          expect(violation).toBeDefined();
          const broken = violation as Violation;

          // The rule really is broken, independently of the validator under test.
          expect(property31InvariantHolds(submitted, environment)).toBe(false);

          const result = applyConfigUpdate(lastValid, submitted, editor, environment);

          expect(result.accepted).toBe(false);
          expect(result.errors.length).toBeGreaterThan(0);
          expect(fieldsOf(result.errors)).toContain(broken.field);
          // Nothing outside the Property 31 fields was broken by this violation, so the test
          // cannot pass because of an unrelated defect.
          expect(fieldsOf(result.errors).every((field) => BLAMEABLE_FIELDS.includes(field))).toBe(
            true,
          );

          // The last valid version stays in force, unchanged and still valid: no partial apply.
          expect(result.configuration).toEqual(lastValid);
          expect(result.configuration.version).toBe(lastValid.version);
          expect(result.configuration.editedBy).toBe(lastValid.editedBy);
          expect(validateConfiguration(result.configuration, environment)).toEqual([]);
        },
      ),
      RUNS,
    );
  });

  it('accepts a submission that keeps every rule, and those field values take effect (Req 9.4)', () => {
    fc.assert(
      fc.property(validSubmissionArb(), ({ lastValid, submitted, editor, environment }) => {
        // Guard against a generator that stops producing valid configurations.
        expect(property31InvariantHolds(submitted, environment)).toBe(true);

        const result = applyConfigUpdate(lastValid, submitted, editor, environment);

        expect(result.errors).toEqual([]);
        expect(result.accepted).toBe(true);
        expect(result.configuration.version).toBe(lastValid.version + 1);
        expect(result.configuration.editedBy).toBe(editor);

        // The submitted provider, threshold, cap, budget, and model fields are what took effect.
        expect(result.configuration.coverageProvider).toBe(submitted.coverageProvider);
        expect(result.configuration.detPartialThreshold).toBe(submitted.detPartialThreshold);
        expect(result.configuration.detAddressedThreshold).toBe(submitted.detAddressedThreshold);
        expect(result.configuration.llmMonthlyBudgetUsd).toBe(submitted.llmMonthlyBudgetUsd);
        expect(result.configuration.llmDailyCallCapPerInstall).toBe(
          submitted.llmDailyCallCapPerInstall,
        );
        expect(result.configuration.llmMaxInputTokens).toBe(submitted.llmMaxInputTokens);
        expect(result.configuration.llmMaxOutputTokens).toBe(submitted.llmMaxOutputTokens);
        expect(result.configuration.actionBudgetMs).toBe(submitted.actionBudgetMs);
        expect(result.configuration.panelBudgetMs).toBe(submitted.panelBudgetMs);
        expect(result.configuration.coverageShare).toBe(submitted.coverageShare);
        expect(result.configuration.forgeLlmDefaultModel).toBe(submitted.forgeLlmDefaultModel);
        expect(result.configuration.forgeLlmEscalationModel).toBe(
          submitted.forgeLlmEscalationModel,
        );
      }),
      RUNS,
    );
  });

  it('rejects STUB coverage only in production, and accepts it elsewhere (Req 9.2)', () => {
    fc.assert(
      fc.property(
        validSubmissionArb(nonProductionEnvironmentArb()),
        ({ lastValid, submitted, editor, environment }) => {
          const withStub: DriftConfiguration = { ...submitted, coverageProvider: 'STUB' };

          // The same configuration, judged against two environments: only production objects, and
          // it objects on the provider field alone.
          const inProduction = applyConfigUpdate(lastValid, withStub, editor, 'production');
          expect(inProduction.accepted).toBe(false);
          expect(fieldsOf(inProduction.errors)).toEqual(['coverageProvider']);
          expect(inProduction.configuration).toEqual(lastValid);

          const outsideProduction = applyConfigUpdate(lastValid, withStub, editor, environment);
          expect(outsideProduction.errors).toEqual([]);
          expect(outsideProduction.accepted).toBe(true);
          expect(outsideProduction.configuration.coverageProvider).toBe('STUB');
        },
      ),
      RUNS,
    );
  });
});
