/**
 * Unit tests for the Drift_Configuration defaults, validation, versioned update, and Policy_Rule
 * validation (Req 9.2, 9.3, 9.4, 9.6).
 *
 * These are example-based: the documented default values, one case per validation rule, and the
 * accept/reject behaviour of an update. The generator-driven checks that every valid
 * configuration validates clean and every single-field defect is reported live in
 * `test/arbitraries/arbitraries.test.ts`; the numbered correctness properties 16 and 31 are
 * separate tasks.
 */

import { describe, expect, it } from 'vitest';

import {
  PANEL_BUDGET_CEILING_MS,
  SYSTEM_EDITOR,
  applyConfigUpdate,
  defaultConfiguration,
  validateConfiguration,
  validatePolicyRule,
  type ConfigValidationError,
} from './config';
import { ENVIRONMENTS, type DriftConfiguration, type Environment, type PolicyRule } from './types';

const ADMIN = 'a'.repeat(24);

const fields = (errors: ConfigValidationError[]): string[] => errors.map((error) => error.field);

const valid = (overrides: Partial<DriftConfiguration> = {}): DriftConfiguration => ({
  ...defaultConfiguration(ADMIN),
  ...overrides,
});

describe('defaultConfiguration', () => {
  it('uses the documented install-time values (Req 9.6)', () => {
    const cfg = defaultConfiguration();

    expect(cfg.askThreshold).toBe(0.4);
    expect(cfg.blockThreshold).toBe(0.75);
    expect(cfg.calibrationMinimum).toBe(20);
    expect(cfg.decisionBudgetMs).toBe(20_000);
    expect(cfg.panelBudgetMs).toBe(20_000);
    expect(cfg.actionBudgetMs).toBe(12_000);
    expect(cfg.coverageShare).toBe(0.6);
    expect(cfg.coverageProvider).toBe('FORGE_LLM');
    expect(cfg.forgeLlmDefaultModel).toBe('claude-haiku-5-5');
    expect(cfg.forgeLlmEscalationModel).toBe('claude-sonnet-5');
    expect(cfg.escalationCriteriaCount).toBe(8);
    expect(cfg.escalationCriteriaTokens).toBe(1500);
    expect(cfg.deterministicFallbackEnabled).toBe(true);
    expect(cfg.llmEnabled).toBe(true);
    expect(cfg.detAddressedThreshold).toBe(0.5);
    expect(cfg.detPartialThreshold).toBe(0.2);
    expect(cfg.llmMonthlyBudgetUsd).toBe(15);
    expect(cfg.llmDailyCallCapPerInstall).toBe(200);
    expect(cfg.llmMaxInputTokens).toBe(4000);
    expect(cfg.llmMaxOutputTokens).toBe(600);
    expect(cfg.llmRateCacheTtlMs).toBe(86_400_000);
    expect(cfg.llmReservationTtlMs).toBe(120_000);
    expect(cfg.version).toBe(1);
    expect(cfg.editedBy).toBe(SYSTEM_EDITOR);
    expect(cfg.disabledComponents).toEqual([]);
    expect(cfg.registeredAgentAccountIds).toEqual([]);
  });

  it('defaults the Transition_Gate to fail-closed with the stale check on (Req 24.6, 24.7)', () => {
    const cfg = defaultConfiguration();
    expect(cfg.gateUnscoredPolicy).toBe('FAIL');
    expect(cfg.gateStaleVerdictCheck).toBe(true);
  });

  it('prices both default models in the fallback rate table', () => {
    const cfg = defaultConfiguration();
    expect(cfg.llmStaticRates[cfg.forgeLlmDefaultModel]).toEqual({
      inCreditsPer1M: 5,
      outCreditsPer1M: 5,
    });
    expect(cfg.llmStaticRates[cfg.forgeLlmEscalationModel]).toEqual({
      inCreditsPer1M: 20,
      outCreditsPer1M: 20,
    });
  });

  it('validates clean in every environment', () => {
    for (const environment of ENVIRONMENTS) {
      expect(validateConfiguration(defaultConfiguration(), environment)).toEqual([]);
    }
  });

  it('returns an independent object graph on every call', () => {
    const first = defaultConfiguration();
    first.weights.scope = 99;
    first.disabledComponents.push('blast');
    first.llmStaticRates['claude-haiku-5-5'] = { inCreditsPer1M: 0, outCreditsPer1M: 0 };

    const second = defaultConfiguration();
    expect(second.weights.scope).toBe(1);
    expect(second.disabledComponents).toEqual([]);
    expect(second.llmStaticRates['claude-haiku-5-5']).toEqual({
      inCreditsPer1M: 5,
      outCreditsPer1M: 5,
    });
  });

  it('records the editing administrator when one is given (Req 9.4)', () => {
    expect(defaultConfiguration(ADMIN).editedBy).toBe(ADMIN);
  });
});

describe('validateConfiguration', () => {
  const cases: ReadonlyArray<{
    name: string;
    overrides: Partial<DriftConfiguration>;
    environment?: Environment;
    field: string;
  }> = [
    // Req 9.2: weights
    { name: 'no positive weight', overrides: { weights: { scope: 0, criteria: 0, blast: 0 } }, field: 'weights' },
    { name: 'negative weight', overrides: { weights: { scope: -1, criteria: 1, blast: 1 } }, field: 'weights' },
    // Req 9.2: 0 <= ask < block <= 1
    { name: 'negative ask threshold', overrides: { askThreshold: -0.1 }, field: 'askThreshold' },
    { name: 'ask equal to block', overrides: { askThreshold: 0.75 }, field: 'askThreshold' },
    { name: 'ask above block', overrides: { askThreshold: 0.9 }, field: 'askThreshold' },
    { name: 'block above 1', overrides: { blockThreshold: 1.5 }, field: 'blockThreshold' },
    // provider enum, STUB only outside production
    { name: 'STUB provider in production', overrides: { coverageProvider: 'STUB' }, environment: 'production', field: 'coverageProvider' },
    { name: 'unknown provider', overrides: { coverageProvider: 'OPENAI' as never }, field: 'coverageProvider' },
    // 0 <= detPartial < detAddressed <= 1
    { name: 'det thresholds equal', overrides: { detAddressedThreshold: 0.2 }, field: 'detAddressedThreshold' },
    { name: 'det addressed above 1', overrides: { detAddressedThreshold: 1.2 }, field: 'detAddressedThreshold' },
    { name: 'negative det partial', overrides: { detPartialThreshold: -0.2 }, field: 'detPartialThreshold' },
    // non-negative caps, positive token limits
    { name: 'negative monthly budget', overrides: { llmMonthlyBudgetUsd: -1 }, field: 'llmMonthlyBudgetUsd' },
    { name: 'negative daily cap', overrides: { llmDailyCallCapPerInstall: -5 }, field: 'llmDailyCallCapPerInstall' },
    { name: 'zero input token limit', overrides: { llmMaxInputTokens: 0 }, field: 'llmMaxInputTokens' },
    { name: 'negative output token limit', overrides: { llmMaxOutputTokens: -10 }, field: 'llmMaxOutputTokens' },
    // surface budgets
    { name: 'action budget above decision budget', overrides: { actionBudgetMs: 20_001 }, field: 'actionBudgetMs' },
    { name: 'zero action budget', overrides: { actionBudgetMs: 0 }, field: 'actionBudgetMs' },
    { name: 'panel budget above the resolver ceiling', overrides: { decisionBudgetMs: 30_000, panelBudgetMs: 24_001 }, field: 'panelBudgetMs' },
    { name: 'panel budget above the decision budget', overrides: { decisionBudgetMs: 10_000, panelBudgetMs: 12_000 }, field: 'panelBudgetMs' },
    { name: 'zero panel budget', overrides: { panelBudgetMs: 0 }, field: 'panelBudgetMs' },
    // 0 < coverageShare < 1
    { name: 'coverage share at 0', overrides: { coverageShare: 0 }, field: 'coverageShare' },
    { name: 'coverage share at 1', overrides: { coverageShare: 1 }, field: 'coverageShare' },
    // non-empty model ids
    { name: 'empty default model', overrides: { forgeLlmDefaultModel: '' }, field: 'forgeLlmDefaultModel' },
    { name: 'blank escalation model', overrides: { forgeLlmEscalationModel: '   ' }, field: 'forgeLlmEscalationModel' },
    // Req 24.15: gate policy is exactly PASS/FAIL, stale check is a boolean
    { name: 'unknown gate policy', overrides: { gateUnscoredPolicy: 'MAYBE' as never }, field: 'gateUnscoredPolicy' },
    { name: 'lower-case gate policy', overrides: { gateUnscoredPolicy: 'pass' as never }, field: 'gateUnscoredPolicy' },
    { name: 'missing gate policy', overrides: { gateUnscoredPolicy: undefined as never }, field: 'gateUnscoredPolicy' },
    { name: 'string stale-verdict check', overrides: { gateStaleVerdictCheck: 'true' as never }, field: 'gateStaleVerdictCheck' },
    { name: 'missing stale-verdict check', overrides: { gateStaleVerdictCheck: undefined as never }, field: 'gateStaleVerdictCheck' },
    // provenance and safety knobs
    { name: 'blank editor', overrides: { editedBy: '' }, field: 'editedBy' },
    { name: 'zero version', overrides: { version: 0 }, field: 'version' },
    { name: 'negative uplift', overrides: { authorshipUpliftPerMarker: -0.1 }, field: 'authorshipUpliftPerMarker' },
    { name: 'zero blast saturation', overrides: { blastRadiusSaturation: { teamK: 0, depK: 5 } }, field: 'blastRadiusSaturation' },
    { name: 'unknown disabled component', overrides: { disabledComponents: ['coverage' as never] }, field: 'disabledComponents' },
    { name: 'unpriced configured model', overrides: { llmStaticRates: {} }, field: 'llmStaticRates' },
    { name: 'not-a-number threshold', overrides: { askThreshold: Number.NaN }, field: 'askThreshold' },
  ];

  for (const testCase of cases) {
    it(`rejects ${testCase.name} on field ${testCase.field}`, () => {
      const errors = validateConfiguration(
        valid(testCase.overrides),
        testCase.environment ?? 'staging',
      );
      expect(fields(errors)).toContain(testCase.field);
      for (const error of errors) {
        expect(error.message.length).toBeGreaterThan(0);
      }
    });
  }

  it('permits the STUB provider outside production (Req 20.4)', () => {
    for (const environment of ['development', 'staging'] as const) {
      expect(validateConfiguration(valid({ coverageProvider: 'STUB' }), environment)).toEqual([]);
    }
    expect(fields(validateConfiguration(valid({ coverageProvider: 'STUB' }), 'production'))).toEqual(
      ['coverageProvider'],
    );
  });

  it('bounds the panel budget by min(decisionBudgetMs, 24000)', () => {
    expect(
      validateConfiguration(
        valid({ decisionBudgetMs: 30_000, panelBudgetMs: PANEL_BUDGET_CEILING_MS }),
        'staging',
      ),
    ).toEqual([]);
    expect(
      validateConfiguration(
        valid({ decisionBudgetMs: 10_000, panelBudgetMs: 10_000, actionBudgetMs: 10_000 }),
        'staging',
      ),
    ).toEqual([]);
  });

  it('accepts every valid gate policy combination (Req 24.6, 24.7)', () => {
    for (const gateUnscoredPolicy of ['PASS', 'FAIL'] as const) {
      for (const gateStaleVerdictCheck of [true, false]) {
        expect(
          validateConfiguration(valid({ gateUnscoredPolicy, gateStaleVerdictCheck }), 'staging'),
        ).toEqual([]);
      }
    }
  });
  it('accepts a zero daily call cap, which disables LLM calls', () => {
    expect(validateConfiguration(valid({ llmDailyCallCapPerInstall: 0 }), 'staging')).toEqual([]);
  });

  it('accepts every component disabled for ablation (Req 8.8)', () => {
    expect(
      validateConfiguration(valid({ disabledComponents: ['scope', 'criteria', 'blast'] }), 'staging'),
    ).toEqual([]);
  });

  it('reports every offending field at once rather than stopping at the first', () => {
    const errors = validateConfiguration(
      valid({ askThreshold: -1, coverageShare: 0, llmMaxInputTokens: 0 }),
      'staging',
    );
    expect(new Set(fields(errors))).toEqual(
      new Set(['askThreshold', 'coverageShare', 'llmMaxInputTokens']),
    );
  });
});

describe('applyConfigUpdate', () => {
  const lastValid = defaultConfiguration(ADMIN);
  const editor = 'b'.repeat(24);

  it('assigns the next version and records the editor on a valid update (Req 9.4)', () => {
    const result = applyConfigUpdate(
      lastValid,
      { ...lastValid, askThreshold: 0.3, blockThreshold: 0.8 },
      editor,
      'production',
    );

    expect(result.accepted).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.configuration.version).toBe(lastValid.version + 1);
    expect(result.configuration.editedBy).toBe(editor);
    expect(result.configuration.askThreshold).toBe(0.3);
    expect(result.configuration.blockThreshold).toBe(0.8);
  });

  it('ignores a submitted version and editor', () => {
    const result = applyConfigUpdate(
      { ...lastValid, version: 7 },
      { ...lastValid, version: 99, editedBy: 'someone-else' },
      editor,
      'staging',
    );

    expect(result.configuration.version).toBe(8);
    expect(result.configuration.editedBy).toBe(editor);
  });

  it('retains the last valid version and returns the errors on rejection (Req 9.3)', () => {
    const result = applyConfigUpdate(
      lastValid,
      { ...lastValid, askThreshold: 0.9, llmMaxOutputTokens: 0 },
      editor,
      'staging',
    );

    expect(result.accepted).toBe(false);
    expect(result.configuration).toEqual(lastValid);
    expect(new Set(fields(result.errors))).toEqual(new Set(['askThreshold', 'llmMaxOutputTokens']));
  });

  it('retains the last valid version when the gate policy is invalid (Req 24.15)', () => {
    const result = applyConfigUpdate(
      lastValid,
      { ...lastValid, gateUnscoredPolicy: 'SKIP' as never, gateStaleVerdictCheck: 1 as never },
      editor,
      'staging',
    );
    expect(result.accepted).toBe(false);
    expect(result.configuration).toEqual(lastValid);
    expect(new Set(fields(result.errors))).toEqual(
      new Set(['gateUnscoredPolicy', 'gateStaleVerdictCheck']),
    );
  });
  it('stores a submitted gate policy on a valid update (Req 24.6, 24.7)', () => {
    const result = applyConfigUpdate(
      lastValid,
      { ...lastValid, gateUnscoredPolicy: 'PASS', gateStaleVerdictCheck: false },
      editor,
      'staging',
    );
    expect(result.accepted).toBe(true);
    expect(result.configuration.gateUnscoredPolicy).toBe('PASS');
    expect(result.configuration.gateStaleVerdictCheck).toBe(false);
  });
  it('rejects a STUB provider submitted against production but accepts it in staging', () => {
    const submitted = { ...lastValid, coverageProvider: 'STUB' as const };

    expect(applyConfigUpdate(lastValid, submitted, editor, 'production').accepted).toBe(false);
    expect(applyConfigUpdate(lastValid, submitted, editor, 'staging').accepted).toBe(true);
  });

  it('rejects an update with no editing administrator', () => {
    const result = applyConfigUpdate(lastValid, lastValid, '  ', 'staging');

    expect(result.accepted).toBe(false);
    expect(fields(result.errors)).toContain('editedBy');
    expect(result.configuration).toEqual(lastValid);
  });

  it('restarts the version sequence when the stored version is corrupt', () => {
    const corrupt = { ...lastValid, version: Number.NaN };
    const result = applyConfigUpdate(corrupt, lastValid, editor, 'staging');

    expect(result.accepted).toBe(true);
    expect(result.configuration.version).toBe(1);
  });

  it('leaves the submitted configuration untouched', () => {
    const submitted = { ...lastValid, askThreshold: 0.25 };
    applyConfigUpdate(lastValid, submitted, editor, 'staging');

    expect(submitted.version).toBe(lastValid.version);
    expect(submitted.editedBy).toBe(ADMIN);
  });
});

describe('validatePolicyRule', () => {
  const rule = (overrides: Partial<PolicyRule> = {}): PolicyRule => ({
    id: 'rule-1',
    pattern: 'src/payment/**',
    action: 'DENY',
    ...overrides,
  });

  it('accepts the glob forms the matcher supports', () => {
    for (const pattern of [
      'src/payment/**',
      'src/**/*.ts',
      '*.yml',
      'infra/{prod,stage}/*.tf',
      'src/auth/[abc]*.java',
      '!src/generated/**',
      'services/checkout-api/schema.json',
    ]) {
      expect(validatePolicyRule(rule({ pattern }))).toEqual([]);
    }
  });

  it('accepts every action in the enum, with and without a scope', () => {
    for (const action of ['DENY', 'REQUIRE_APPROVAL', 'ALLOW'] as const) {
      expect(validatePolicyRule(rule({ action }))).toEqual([]);
      expect(
        validatePolicyRule(rule({ action, scope: { projectKey: 'IDG', authorshipType: 'AGENT' } })),
      ).toEqual([]);
    }
  });

  const patternCases: ReadonlyArray<{ name: string; pattern: string }> = [
    { name: 'empty', pattern: '' },
    { name: 'whitespace only', pattern: '   ' },
    { name: 'embedded whitespace', pattern: 'src/pay ment/**' },
    { name: 'a traversal segment', pattern: '../../etc/**' },
    { name: 'a triple star', pattern: 'src/***' },
    { name: 'an empty character class', pattern: 'src/[]*.ts' },
    { name: 'an empty alternation', pattern: 'src/{}/*.ts' },
    { name: 'an unterminated character class', pattern: 'src/[abc*.ts' },
    { name: 'an unmatched closing bracket', pattern: 'src/abc]*.ts' },
    { name: 'an unterminated alternation', pattern: 'infra/{prod,stage/*.tf' },
    { name: 'a nested character class', pattern: 'src/[a[b]]*.ts' },
    { name: 'an over-long pattern', pattern: `src/${'a'.repeat(300)}/**` },
  ];

  for (const patternCase of patternCases) {
    it(`rejects ${patternCase.name} as a pattern`, () => {
      const errors = validatePolicyRule(rule({ pattern: patternCase.pattern }));
      expect(fields(errors)).toContain('pattern');
    });
  }

  it('rejects an action outside the enum', () => {
    expect(fields(validatePolicyRule(rule({ action: 'SHRUG' as never })))).toEqual(['action']);
  });

  it('rejects a blank id and a blank scope project key', () => {
    expect(fields(validatePolicyRule(rule({ id: '' })))).toContain('id');
    expect(fields(validatePolicyRule(rule({ scope: { projectKey: ' ' } })))).toContain('scope');
    expect(
      fields(validatePolicyRule(rule({ scope: { authorshipType: 'ROBOT' as never } }))),
    ).toContain('scope');
  });
});
