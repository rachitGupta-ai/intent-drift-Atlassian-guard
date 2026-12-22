/**
 * Property 29: Budget exhaustion never loosens the verdict (Req 6.3, 6.4, 8.1, 11.5).
 *
 * Design statement: *for any* component scores, decision input, and configuration, the Verdict
 * produced when the coverage provider is denied by the spend guard or fails (whether the
 * DETERMINISTIC fallback is used under the fallback floor, or the component is EXCLUDED) is at
 * least as restrictive, under ALLOW < ASK < BLOCK, as the Verdict produced with the coverage
 * component EXCLUDED.
 *
 * The property is stated across the whole composition, not one layer of it:
 *
 *   STUB fault mode -> Criteria_Coverage component (real fallback chain) -> DriftScorer
 *     (`compositeScore`, fallback floor, Authorship_Risk_Adjuster) -> `decide`
 *
 * The primary provider is the real fault-injecting STUB from `test/support/stubCoverage.ts`,
 * registered as `FORGE_LLM`, so every mode in `STUB_FAULT_SCRIPTS` is reached — including
 * `LLM_BUDGET_EXHAUSTED` and `LLM_DAILY_CAP`, the two codes the spend guard produces (Req 6.5).
 * Around it the generator varies everything that could interact with the outcome: the scope and
 * blast scores (numbers or EXCLUDED), the weights, the thresholds, `llmEnabled`,
 * `deterministicFallbackEnabled`, ablation, authorship and risk markers, and every post-threshold
 * input to `decide` (policy matches, protected-area hit, Calibration_Mode, blast-radius count,
 * degradation flags).
 *
 * The oracle is the baseline run: the same contract, change, configuration, and decision inputs
 * with the Criteria_Coverage component replaced by a component that returns EXCLUDED. Nothing in
 * the baseline calls a provider, so it is what "the component was dropped" means (Req 8.1).
 *
 * Scope: the composed fail-safe ordering only. Each layer's own properties are 8, 9, 10, 12, and
 * 27; the fallback floor's worked examples are in `driftScorer.test.ts`.
 *
 * **Validates: Requirements 6.3, 6.4, 8.1, 11.5**
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  changeSetArb,
  driftConfigurationArb,
  intentContractArb,
  surfaceArb,
} from '../../test/arbitraries';
import {
  STUB_FAULT_SCRIPTS,
  createStubCoverageProvider,
  stubScripts,
  type StubCoverageScript,
} from '../../test/support/stubCoverage';
import { createCoverageProviderRegistry } from './coverage/registry';
import {
  asScoringComponent,
  createCriteriaCoverageComponent,
} from './coverage/criteriaCoverage';
import type { CoverageContext } from './coverage/types';
import { createDeadline } from './deadline';
import { decide, type DecisionInput } from './decisionEngine';
import type { PolicyMatch } from './policy';
import { createDriftScorer, type ScoringComponent } from './scoring/driftScorer';
import {
  EXCLUDED,
  POLICY_RULE_ACTIONS,
  actionRank,
  type Actor,
  type ComponentResult,
  type DriftConfiguration,
} from './types';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

const CREATED_AT = '2026-03-01T09:00:00.000Z';

const CTX: CoverageContext = {
  installationId: 'ari:cloud:ecosystem::installation/idg-29',
  environment: 'development',
  eventTimestamp: CREATED_AT,
};

const ACTOR: Actor = { accountId: 'acct-29', origin: 'HUMAN_UI' };

/* -------------------------------------------------------------------------- */
/* Generation                                                                 */
/* -------------------------------------------------------------------------- */

/** A component result: a bounded score, or EXCLUDED with a reason. */
const componentResultArb = (): fc.Arbitrary<ComponentResult> =>
  fc.oneof(
    fc.double({ min: 0, max: 1, noNaN: true }).map((value): ComponentResult => ({ value })),
    fc.constant<ComponentResult>({ value: EXCLUDED, reason: 'SCORE_UNAVAILABLE' }),
  );

/** Every way the primary can fail, reported failures and the spend guard's two codes included. */
const faultScriptArb = (): fc.Arbitrary<StubCoverageScript> =>
  fc.oneof(
    fc.constantFrom(...STUB_FAULT_SCRIPTS),
    fc.constantFrom(stubScripts.budgetExhausted(), stubScripts.dailyCap()),
  );

const policyMatchArb = (): fc.Arbitrary<PolicyMatch> =>
  fc.record({
    ruleId: fc.constantFrom('rule-a', 'rule-b', 'rule-c'),
    action: fc.constantFrom(...POLICY_RULE_ACTIONS),
    pattern: fc.constant('src/**'),
    target: fc.constant<PolicyMatch['target']>('PATH'),
    matchedValues: fc.constant(['src/a.ts']),
  });

interface Scenario {
  readonly cfg: DriftConfiguration;
  readonly script: StubCoverageScript;
  /** 0 spends the coverage allotment before the call (Req 6.4); otherwise the budget is live. */
  readonly spentAllotment: boolean;
  readonly scope: ComponentResult;
  readonly blast: ComponentResult;
  readonly decision: Omit<DecisionInput, 'scoreResult' | 'cfg'>;
}

const scenarioArb = (): fc.Arbitrary<Scenario> =>
  fc
    .record({
      // FORGE_LLM is the only provider with a primary to fail, so it is the one under test.
      cfg: driftConfigurationArb({ coverageProvider: 'FORGE_LLM' }),
      script: faultScriptArb(),
      spentAllotment: fc.boolean(),
      scope: componentResultArb(),
      blast: componentResultArb(),
      contract: intentContractArb({ minCriteria: 1 }),
      changeSet: changeSetArb(),
      policyMatches: fc.array(policyMatchArb(), { maxLength: 3 }),
      protectedAreaHit: fc.boolean(),
      calibrationMode: fc.option(fc.boolean(), { nil: undefined }),
      blastTeamCount: fc.option(fc.nat({ max: 10 }), { nil: undefined }),
      budgetExceeded: fc.boolean(),
      engineError: fc.boolean(),
      surface: surfaceArb(),
    })
    .map(
      ({
        cfg,
        script,
        spentAllotment,
        scope,
        blast,
        contract,
        changeSet,
        policyMatches,
        protectedAreaHit,
        calibrationMode,
        blastTeamCount,
        budgetExceeded,
        engineError,
        surface,
      }): Scenario => ({
        cfg,
        script,
        spentAllotment,
        scope,
        blast,
        decision: {
          contract,
          changeSet,
          policyMatches,
          protectedAreaHit,
          calibrationMode,
          blastTeamCount,
          budgetExceeded,
          engineError,
          verdictId: 'verdict-p29',
          createdAt: CREATED_AT,
          surface,
        },
      }),
    );

/* -------------------------------------------------------------------------- */
/* Composition                                                                */
/* -------------------------------------------------------------------------- */

const fixed = (key: ScoringComponent['key'], result: ComponentResult): ScoringComponent => ({
  key,
  score: async () => result,
});

/**
 * Scores the scenario with `criteria` as the coverage component and decides on the result.
 * Everything else is shared between the degraded run and the baseline.
 */
const verdictWith = async (scenario: Scenario, criteria: ScoringComponent) => {
  const { cfg, decision } = scenario;
  const deadline = createDeadline(0, scenario.spentAllotment ? 0 : cfg.decisionBudgetMs, () => 0);

  const scoreResult = await createDriftScorer([
    fixed('scope', scenario.scope),
    criteria,
    fixed('blast', scenario.blast),
  ]).score(decision.contract, decision.changeSet, cfg, deadline, ACTOR);

  return { scoreResult, verdict: decide({ ...decision, cfg, scoreResult }) };
};

/** The real coverage component, with the scenario's fault as the registered FORGE_LLM provider. */
const degradedCoverage = (scenario: Scenario): ScoringComponent => {
  const stub = createStubCoverageProvider({ script: scenario.script });
  const registry = createCoverageProviderRegistry({
    environment: 'development',
    allowTestProviders: true,
  });
  registry.register('FORGE_LLM', () => stub);

  return asScoringComponent(createCriteriaCoverageComponent({ registry }), CTX);
};

const excludedCoverage = (): ScoringComponent =>
  fixed('criteria', { value: EXCLUDED, reason: 'LLM_BUDGET_EXHAUSTED' });

/* -------------------------------------------------------------------------- */
/* Property 29                                                                */
/* -------------------------------------------------------------------------- */

describe('Property 29: Budget exhaustion never loosens the verdict', () => {
  // Feature: intent-drift-guard, Property 29: Budget exhaustion never loosens the verdict
  it('a failed or fallback coverage verdict is never less restrictive than the coverage-EXCLUDED verdict', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb(), async (scenario) => {
        const degraded = await verdictWith(scenario, degradedCoverage(scenario));
        const baseline = await verdictWith(scenario, excludedCoverage());

        expect(actionRank(degraded.verdict.action)).toBeGreaterThanOrEqual(
          actionRank(baseline.verdict.action),
        );
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 29: Budget exhaustion never loosens the verdict
  it('holds for the spend guard denials LLM_BUDGET_EXHAUSTED and LLM_DAILY_CAP specifically', async () => {
    await fc.assert(
      fc.asyncProperty(
        scenarioArb(),
        fc.constantFrom(stubScripts.budgetExhausted(), stubScripts.dailyCap()),
        async (generated, script) => {
          // Live budget, LLM switched on: the denial is the only thing wrong with the primary.
          const scenario: Scenario = {
            ...generated,
            script,
            spentAllotment: false,
            cfg: { ...generated.cfg, llmEnabled: true },
          };

          const degraded = await verdictWith(scenario, degradedCoverage(scenario));
          const baseline = await verdictWith(scenario, excludedCoverage());

          expect(actionRank(degraded.verdict.action)).toBeGreaterThanOrEqual(
            actionRank(baseline.verdict.action),
          );
        },
      ),
      RUNS,
    );
  });
});
