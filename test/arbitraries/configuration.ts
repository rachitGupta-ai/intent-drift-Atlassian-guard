/**
 * Arbitraries for Drift_Configuration, Policy_Rules, and Protected_Areas (Req 9, 10).
 *
 * `driftConfigurationArb` generates only configurations that satisfy every documented validation
 * rule, so a test can use one as a given without first asserting it is well formed. The ordered
 * pairs are generated as `(lower, lower + delta)` rather than generated-then-filtered, so there
 * is no rejection and shrinking stays well behaved.
 *
 * `invalidDriftConfigurationArb` takes the opposite tack: it starts from a valid configuration
 * and breaks exactly one rule, reporting which field it broke. That is the shape the validation
 * tests need — a single known defect rather than a pile of them.
 */

import fc from 'fast-check';

import {
  COMPONENT_KEYS,
  COVERAGE_PROVIDER_KINDS,
  GATE_UNSCORED_POLICIES,
  POLICY_RULE_ACTIONS,
  type AuthorshipType,
  type ComponentKey,
  type CoverageProviderKind,
  type DriftConfiguration,
  type Environment,
  type ModelRate,
  type PolicyRule,
  type PolicyRuleAction,
  type PolicyScope,
  type ProtectedArea,
} from '../../src/core/types';
import {
  accountIdArb,
  accountIdsArb,
  idArb,
  pathGlobArb,
  projectKeyArb,
  wordArb,
} from './primitives';
import { authorshipTypeArb } from './changeSet';

/** Two hundredths-precision values with `lower < upper`, both inside [0, 1]. */
const orderedPairArb = (): fc.Arbitrary<{ lower: number; upper: number }> =>
  fc
    .integer({ min: 0, max: 99 })
    .chain((lower) =>
      fc
        .integer({ min: lower + 1, max: 100 })
        .map((upper) => ({ lower: lower / 100, upper: upper / 100 })),
    );

/**
 * Component weights: all non-negative, at least one strictly positive (Req 9.2). One key is
 * chosen and floored at 0.1 so the "at least one positive" rule holds without filtering.
 */
const weightsArb = (): fc.Arbitrary<Record<ComponentKey, number>> =>
  fc
    .tuple(
      fc.integer({ min: 0, max: 50 }),
      fc.integer({ min: 0, max: 50 }),
      fc.integer({ min: 0, max: 50 }),
      fc.constantFrom(...COMPONENT_KEYS),
    )
    .map(([scope, criteria, blast, positiveKey]) => {
      const weights: Record<ComponentKey, number> = {
        scope: scope / 10,
        criteria: criteria / 10,
        blast: blast / 10,
      };
      weights[positiveKey] = Math.max(weights[positiveKey], 0.1);
      return weights;
    });

const modelRateArb = (): fc.Arbitrary<ModelRate> =>
  fc.record({
    inCreditsPer1M: fc.integer({ min: 1, max: 50 }),
    outCreditsPer1M: fc.integer({ min: 1, max: 50 }),
  });

export interface DriftConfigurationConstraints {
  /** Environment the configuration must be valid for; production forbids the STUB provider. */
  environment?: Environment;
  coverageProvider?: CoverageProviderKind;
  llmEnabled?: boolean;
  /** Components to mark disabled for ablation (Req 8.8). */
  disabledComponents?: ComponentKey[];
}

/** A Drift_Configuration that satisfies every validation rule in the design. */
export const driftConfigurationArb = (
  constraints: DriftConfigurationConstraints = {},
): fc.Arbitrary<DriftConfiguration> => {
  const providerArb =
    constraints.coverageProvider !== undefined
      ? fc.constant(constraints.coverageProvider)
      : constraints.environment === 'production'
        ? fc.constantFrom<CoverageProviderKind>('FORGE_LLM', 'DETERMINISTIC')
        : fc.constantFrom(...COVERAGE_PROVIDER_KINDS);

  return fc
    .tuple(
      orderedPairArb(), // ask / block thresholds
      orderedPairArb(), // deterministic partial / addressed thresholds
      fc.integer({ min: 1000, max: 30000 }), // decisionBudgetMs
      fc.constantFrom('claude-haiku-5-5', 'claude-3-5-haiku'),
      fc.constantFrom('claude-sonnet-5', 'claude-3-7-sonnet'),
    )
    .chain(([thresholds, detThresholds, decisionBudgetMs, defaultModel, escalationModel]) =>
      fc
        .record({
          version: fc.integer({ min: 1, max: 40 }),
          weights: weightsArb(),
          calibrationMinimum: fc.integer({ min: 0, max: 100 }),
          // 0 < panelBudgetMs <= min(decisionBudgetMs, 24000); 0 < actionBudgetMs <= decisionBudgetMs
          panelBudgetMs: fc.integer({ min: 1, max: Math.min(decisionBudgetMs, 24000) }),
          actionBudgetMs: fc.integer({ min: 1, max: decisionBudgetMs }),
          coverageShare: fc.integer({ min: 5, max: 95 }).map((pct) => pct / 100),
          authorshipUpliftPerMarker: fc.integer({ min: 0, max: 50 }).map((v) => v / 100),
          blastRadiusTeamFloor: fc.integer({ min: 1, max: 10 }),
          blastRadiusSaturation: fc.record({
            teamK: fc.integer({ min: 1, max: 10 }),
            depK: fc.integer({ min: 1, max: 20 }),
          }),
          approvalExpiryMs: fc.integer({ min: 60_000, max: 7 * 24 * 60 * 60 * 1000 }),
          llmEnabled:
            constraints.llmEnabled === undefined ? fc.boolean() : fc.constant(constraints.llmEnabled),
          coverageProvider: providerArb,
          escalationCriteriaCount: fc.integer({ min: 1, max: 50 }),
          escalationCriteriaTokens: fc.integer({ min: 100, max: 8000 }),
          deterministicFallbackEnabled: fc.boolean(),
          llmMonthlyBudgetUsd: fc.integer({ min: 0, max: 200 }),
          llmDailyCallCapPerInstall: fc.integer({ min: 0, max: 1000 }),
          llmMaxInputTokens: fc.integer({ min: 1, max: 8000 }),
          llmMaxOutputTokens: fc.integer({ min: 1, max: 2000 }),
          llmRateCacheTtlMs: fc.integer({ min: 1000, max: 86_400_000 }),
          llmReservationTtlMs: fc.integer({ min: 1000, max: 600_000 }),
          disabledComponents:
            constraints.disabledComponents === undefined
              ? fc.subarray([...COMPONENT_KEYS])
              : fc.constant(constraints.disabledComponents),
          registeredAgentAccountIds: accountIdsArb(0, 3),
          gateUnscoredPolicy: fc.constantFrom(...GATE_UNSCORED_POLICIES),
          gateStaleVerdictCheck: fc.boolean(),
          editedBy: accountIdArb(),
          staticRates: fc.tuple(modelRateArb(), modelRateArb()),
        })
        .map((generated) => {
          const { staticRates, ...rest } = generated;
          const [defaultRate, escalationRate] = staticRates;
          return {
            ...rest,
            askThreshold: thresholds.lower,
            blockThreshold: thresholds.upper,
            decisionBudgetMs,
            detPartialThreshold: detThresholds.lower,
            detAddressedThreshold: detThresholds.upper,
            forgeLlmDefaultModel: defaultModel,
            forgeLlmEscalationModel: escalationModel,
            llmStaticRates: {
              [defaultModel]: defaultRate,
              [escalationModel]: escalationRate,
            },
          } satisfies DriftConfiguration;
        }),
    );
};

/** Field names `validateConfiguration` reports errors against. */
export type InvalidConfigurationField =
  | 'weights'
  | 'askThreshold'
  | 'blockThreshold'
  | 'coverageProvider'
  | 'detAddressedThreshold'
  | 'detPartialThreshold'
  | 'llmMonthlyBudgetUsd'
  | 'llmDailyCallCapPerInstall'
  | 'llmMaxInputTokens'
  | 'llmMaxOutputTokens'
  | 'actionBudgetMs'
  | 'panelBudgetMs'
  | 'coverageShare'
  | 'forgeLlmDefaultModel'
  | 'forgeLlmEscalationModel'
  | 'gateUnscoredPolicy'
  | 'gateStaleVerdictCheck';

export interface InvalidConfigurationSample {
  configuration: DriftConfiguration;
  /** The one field that was broken; validation must report at least this field. */
  brokenField: InvalidConfigurationField;
  /** The environment the configuration must be validated against. */
  environment: Environment;
}

type Mutation = {
  field: InvalidConfigurationField;
  /** Environments in which the mutation is actually a violation. */
  environment?: Environment;
  apply: (cfg: DriftConfiguration) => DriftConfiguration;
};

const MUTATIONS: readonly Mutation[] = [
  { field: 'weights', apply: (c) => ({ ...c, weights: { scope: 0, criteria: 0, blast: 0 } }) },
  { field: 'weights', apply: (c) => ({ ...c, weights: { ...c.weights, scope: -1 } }) },
  { field: 'askThreshold', apply: (c) => ({ ...c, askThreshold: -0.1 }) },
  { field: 'blockThreshold', apply: (c) => ({ ...c, blockThreshold: 1.5 }) },
  // ask must be strictly below block
  { field: 'askThreshold', apply: (c) => ({ ...c, askThreshold: c.blockThreshold }) },
  {
    field: 'coverageProvider',
    environment: 'production',
    apply: (c) => ({ ...c, coverageProvider: 'STUB' }),
  },
  {
    field: 'detAddressedThreshold',
    apply: (c) => ({ ...c, detAddressedThreshold: c.detPartialThreshold }),
  },
  { field: 'detPartialThreshold', apply: (c) => ({ ...c, detPartialThreshold: -0.2 }) },
  { field: 'llmMonthlyBudgetUsd', apply: (c) => ({ ...c, llmMonthlyBudgetUsd: -1 }) },
  { field: 'llmDailyCallCapPerInstall', apply: (c) => ({ ...c, llmDailyCallCapPerInstall: -5 }) },
  { field: 'llmMaxInputTokens', apply: (c) => ({ ...c, llmMaxInputTokens: 0 }) },
  { field: 'llmMaxOutputTokens', apply: (c) => ({ ...c, llmMaxOutputTokens: -10 }) },
  {
    field: 'actionBudgetMs',
    apply: (c) => ({ ...c, actionBudgetMs: c.decisionBudgetMs + 1 }),
  },
  { field: 'actionBudgetMs', apply: (c) => ({ ...c, actionBudgetMs: 0 }) },
  { field: 'panelBudgetMs', apply: (c) => ({ ...c, panelBudgetMs: 24_001 }) },
  { field: 'panelBudgetMs', apply: (c) => ({ ...c, panelBudgetMs: 0 }) },
  { field: 'coverageShare', apply: (c) => ({ ...c, coverageShare: 0 }) },
  { field: 'coverageShare', apply: (c) => ({ ...c, coverageShare: 1 }) },
  { field: 'forgeLlmDefaultModel', apply: (c) => ({ ...c, forgeLlmDefaultModel: '' }) },
  { field: 'forgeLlmEscalationModel', apply: (c) => ({ ...c, forgeLlmEscalationModel: '   ' }) },
  // Req 24.15: the gate policy must be exactly PASS/FAIL and the stale check a boolean.
  {
    field: 'gateUnscoredPolicy',
    apply: (c) => ({ ...c, gateUnscoredPolicy: 'MAYBE' as unknown as DriftConfiguration['gateUnscoredPolicy'] }),
  },
  {
    field: 'gateUnscoredPolicy',
    apply: (c) => ({ ...c, gateUnscoredPolicy: 'pass' as unknown as DriftConfiguration['gateUnscoredPolicy'] }),
  },
  {
    field: 'gateStaleVerdictCheck',
    apply: (c) => ({ ...c, gateStaleVerdictCheck: 'true' as unknown as boolean }),
  },
  {
    field: 'gateStaleVerdictCheck',
    apply: (c) => ({ ...c, gateStaleVerdictCheck: undefined as unknown as boolean }),
  },
];

/**
 * A valid configuration with exactly one validation rule broken, plus the field that was broken
 * and the environment to validate against.
 */
export const invalidDriftConfigurationArb = (): fc.Arbitrary<InvalidConfigurationSample> =>
  fc.constantFrom(...MUTATIONS).chain((mutation) => {
    const environment: Environment = mutation.environment ?? 'staging';
    return driftConfigurationArb({ environment, coverageProvider: 'FORGE_LLM' }).map(
      (configuration) => ({
        configuration: mutation.apply(configuration),
        brokenField: mutation.field,
        environment,
      }),
    );
  });

export const policyRuleActionArb = (): fc.Arbitrary<PolicyRuleAction> =>
  fc.constantFrom(...POLICY_RULE_ACTIONS);

export const policyScopeArb = (): fc.Arbitrary<PolicyScope> =>
  fc.oneof(
    fc.record({ projectKey: projectKeyArb() }),
    fc.record({ authorshipType: authorshipTypeArb() }),
    fc.record({ projectKey: projectKeyArb(), authorshipType: authorshipTypeArb() }),
  );

export interface PolicyRuleConstraints {
  action?: PolicyRuleAction;
  projectKey?: string;
  authorshipType?: AuthorshipType;
}

/** A Policy_Rule with a path-glob pattern and an optional project/authorship scope. */
export const policyRuleArb = (constraints: PolicyRuleConstraints = {}): fc.Arbitrary<PolicyRule> => {
  const scopeArb: fc.Arbitrary<PolicyScope | undefined> =
    constraints.projectKey === undefined && constraints.authorshipType === undefined
      ? fc.option(policyScopeArb(), { nil: undefined })
      : fc.constant({
          ...(constraints.projectKey === undefined ? {} : { projectKey: constraints.projectKey }),
          ...(constraints.authorshipType === undefined
            ? {}
            : { authorshipType: constraints.authorshipType }),
        });

  return fc
    .record({
      id: idArb(),
      pattern: pathGlobArb(),
      action:
        constraints.action === undefined ? policyRuleActionArb() : fc.constant(constraints.action),
      scope: scopeArb,
    })
    .map(({ id, pattern, action, scope }) => (scope === undefined
      ? { id, pattern, action }
      : { id, pattern, action, scope }));
};

export const policyRulesArb = (minLength = 0, maxLength = 4): fc.Arbitrary<PolicyRule[]> =>
  fc.uniqueArray(policyRuleArb(), { selector: (rule) => rule.id, minLength, maxLength });

/** Admin-defined protected globs. The app's own files are protected implicitly (Req 10.2). */
export const protectedAreaArb = (): fc.Arbitrary<ProtectedArea> =>
  fc.record({
    globs: fc.uniqueArray(fc.oneof(pathGlobArb(), wordArb().map((word) => `${word}/**`)), {
      minLength: 1,
      maxLength: 4,
    }),
  });
