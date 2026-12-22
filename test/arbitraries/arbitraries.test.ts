/**
 * Two things are checked here.
 *
 * 1. The pure helpers in `src/core/types.ts`: the ALLOW < ASK < BLOCK ordering that the decision
 *    chain's floors depend on (Req 10.9), and the EXCLUDED marker.
 * 2. The generators themselves. Every later property test takes these arbitraries as a given, so
 *    a generator that can emit an impossible model — a HUMAN Change_Set with an Agent_Operator,
 *    a Context_Completeness report whose `partial` flag disagrees with its categories, a
 *    Drift_Configuration that validation would reject — would quietly weaken those tests. The
 *    checks below sample each generator with a fixed seed and assert the invariants hold.
 *
 * These are not the design's numbered correctness properties; those live next to the code they
 * validate and are added by their own tasks.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { validateConfiguration } from '../../src/core/config';
import {
  COMPLETENESS_CATEGORIES,
  COMPONENT_KEYS,
  EXCLUDED,
  REASON_CODES,
  VERDICT_ACTIONS,
  actionRank,
  isAtLeastAsRestrictive,
  isExcluded,
  maxAction,
  type DriftConfiguration,
  type Environment,
  type VerdictAction,
} from '../../src/core/types';
import {
  approvalRequestArb,
  changeSetArb,
  decisionRecordArb,
  driftConfigurationArb,
  intentContractArb,
  invalidDriftConfigurationArb,
  policyRuleArb,
  protectedAreaArb,
  spendBucketArb,
  spendSummaryArb,
  verdictArb,
  type InvalidConfigurationField,
} from './index';

/** Fixed seed: every sample below is reproducible and independent of when the suite runs. */
const SAMPLE = { numRuns: 60, seed: 20_260_101 } as const;

const sample = <T>(arbitrary: fc.Arbitrary<T>, numRuns: number = SAMPLE.numRuns): T[] =>
  fc.sample(arbitrary, { ...SAMPLE, numRuns });

describe('verdict action ordering', () => {
  it('ranks ALLOW < ASK < BLOCK', () => {
    expect(VERDICT_ACTIONS).toEqual(['ALLOW', 'ASK', 'BLOCK']);
    expect(VERDICT_ACTIONS.map(actionRank)).toEqual([0, 1, 2]);
  });

  it('returns the single action unchanged', () => {
    for (const action of VERDICT_ACTIONS) {
      expect(maxAction(action)).toBe(action);
    }
  });

  it('picks the most restrictive action regardless of argument order', () => {
    expect(maxAction('ALLOW', 'ASK')).toBe('ASK');
    expect(maxAction('ASK', 'ALLOW')).toBe('ASK');
    expect(maxAction('BLOCK', 'ALLOW')).toBe('BLOCK');
    expect(maxAction('ALLOW', 'ASK', 'BLOCK')).toBe('BLOCK');
    expect(maxAction('ALLOW', 'ALLOW')).toBe('ALLOW');
  });

  it('never returns an action looser than any of its inputs', () => {
    for (const a of VERDICT_ACTIONS) {
      for (const b of VERDICT_ACTIONS) {
        const result = maxAction(a, b);
        expect(isAtLeastAsRestrictive(result, a)).toBe(true);
        expect(isAtLeastAsRestrictive(result, b)).toBe(true);
      }
    }
  });

  it('treats equal actions as at least as restrictive', () => {
    for (const action of VERDICT_ACTIONS) {
      expect(isAtLeastAsRestrictive(action, action)).toBe(true);
    }
    expect(isAtLeastAsRestrictive('ALLOW', 'ASK')).toBe(false);
  });
});

describe('EXCLUDED marker', () => {
  it('is a symbol that no score or serialized value can collide with', () => {
    expect(typeof EXCLUDED).toBe('symbol');
    expect(isExcluded(EXCLUDED)).toBe(true);
    expect(isExcluded(0)).toBe(false);
    expect(isExcluded(1)).toBe(false);
    // The persisted form is the string 'EXCLUDED'; the marker itself is not that string.
    expect(String(EXCLUDED)).not.toBe('EXCLUDED');
  });
});

describe('enum tuples', () => {
  it('fixes the component order the scorer iterates (Req 8.7)', () => {
    expect(COMPONENT_KEYS).toEqual(['scope', 'criteria', 'blast']);
  });

  it('covers the seven Context_Completeness categories (Req 3.1)', () => {
    expect(COMPLETENESS_CATEGORIES).toHaveLength(7);
    expect(new Set(COMPLETENESS_CATEGORIES).size).toBe(7);
  });

  it('includes the spend and fallback reason codes', () => {
    expect(REASON_CODES).toContain('LLM_BUDGET_EXHAUSTED');
    expect(REASON_CODES).toContain('LLM_DAILY_CAP');
    expect(REASON_CODES).toContain('COVERAGE_DETERMINISTIC_FALLBACK');
    expect(new Set(REASON_CODES).size).toBe(REASON_CODES.length);
  });
});

describe('intentContractArb', () => {
  it('links every criterion and declared area to a source the contract holds', () => {
    for (const contract of sample(intentContractArb())) {
      const refs = new Set(contract.intentSources.map((source) => source.ref));
      for (const criterion of contract.acceptanceCriteria) {
        expect(refs.has(criterion.sourceRef)).toBe(true);
      }
      for (const area of contract.declaredAreas) {
        expect(refs.has(area.sourceRef)).toBe(true);
      }
      expect(new Set(contract.acceptanceCriteria.map((c) => c.id)).size).toBe(
        contract.acceptanceCriteria.length,
      );
    }
  });

  it('keeps the Context_Completeness report consistent with its partial flag', () => {
    for (const contract of sample(intentContractArb())) {
      const { categories, partial } = contract.contextCompleteness;
      expect(Object.keys(categories).sort()).toEqual([...COMPLETENESS_CATEGORIES].sort());
      const omitted = COMPLETENESS_CATEGORIES.filter(
        (category) => categories[category].state === 'POSSIBLY_OMITTED',
      );
      expect(partial).toBe(omitted.length > 0);
      for (const category of COMPLETENESS_CATEGORIES) {
        const entry = categories[category];
        expect(entry.reason === null).toBe(entry.state !== 'POSSIBLY_OMITTED');
      }
    }
  });

  it('honours the status, partial-context, and minimum-size constraints', () => {
    for (const contract of sample(intentContractArb({ status: 'INSUFFICIENT_INTENT' }))) {
      expect(contract.status).toBe('INSUFFICIENT_INTENT');
      expect(contract.acceptanceCriteria).toEqual([]);
      expect(contract.declaredAreas).toEqual([]);
    }
    for (const contract of sample(
      intentContractArb({ status: 'OK', partialContext: false, minCriteria: 2, minDeclaredAreas: 1 }),
    )) {
      expect(contract.contextCompleteness.partial).toBe(false);
      expect(contract.acceptanceCriteria.length).toBeGreaterThanOrEqual(2);
      expect(contract.declaredAreas.length).toBeGreaterThanOrEqual(1);
    }
    for (const contract of sample(intentContractArb({ partialContext: true }))) {
      expect(contract.contextCompleteness.partial).toBe(true);
    }
  });
});

describe('changeSetArb', () => {
  it('pairs Authorship_Type with a coherent Agent_Operator (Req 4.3, 4.4)', () => {
    for (const changeSet of sample(changeSetArb())) {
      if (changeSet.authorshipType === 'HUMAN') {
        expect(changeSet.agentOperator).toBeNull();
      } else {
        expect(changeSet.agentOperator).not.toBeNull();
      }
    }
    for (const changeSet of sample(
      changeSetArb({ authorshipType: 'AGENT', unresolvedOperator: true }),
    )) {
      expect(changeSet.agentOperator).toBe('UNRESOLVED');
    }
  });

  it('carries pull-request metadata only for pull-request sources (Req 4.1, 4.2)', () => {
    for (const changeSet of sample(changeSetArb())) {
      if (changeSet.source === 'PULL_REQUEST') {
        expect(changeSet.prRef).toBeDefined();
        expect(changeSet.prOrigin).toBeDefined();
      } else {
        expect(changeSet.prRef).toBeUndefined();
        expect(changeSet.prOrigin).toBeUndefined();
        expect(changeSet.commitMessages).toEqual([]);
      }
    }
  });

  it('emits distinct, sorted changed paths, as normalize leaves them (Req 4.6)', () => {
    for (const changeSet of sample(changeSetArb({ minPaths: 1 }))) {
      expect(changeSet.changedPaths.length).toBeGreaterThanOrEqual(1);
      expect(new Set(changeSet.changedPaths).size).toBe(changeSet.changedPaths.length);
      expect(changeSet.changedPaths).toEqual(
        [...changeSet.changedPaths].sort((a, b) => a.localeCompare(b)),
      );
    }
  });

  it('can generate the no-linked-intent case (Req 4.5)', () => {
    for (const changeSet of sample(changeSetArb({ withWorkItem: false }))) {
      expect(changeSet.workItemKey).toBeUndefined();
    }
    for (const changeSet of sample(changeSetArb({ workItemKey: 'PAY-7' }))) {
      expect(changeSet.workItemKey).toBe('PAY-7');
    }
  });
});

describe('verdictArb', () => {
  it('keeps the recorded score, components, and coverage metadata consistent', () => {
    for (const verdict of sample(verdictArb())) {
      if (verdict.driftScore === 'UNAVAILABLE') {
        for (const key of COMPONENT_KEYS) {
          expect(verdict.componentScores[key].value).toBe('EXCLUDED');
        }
        expect(verdict.reasonCodes).toContain('SCORE_UNAVAILABLE');
        expect(verdict.coverageProvider).toBe('EXCLUDED');
      } else {
        expect(verdict.driftScore).toBeGreaterThanOrEqual(0);
        expect(verdict.driftScore).toBeLessThanOrEqual(1);
      }

      if (verdict.coverageProvider === 'FORGE_LLM') {
        expect(verdict.coverageModel).toBeDefined();
      } else {
        expect(verdict.coverageModel).toBeUndefined();
      }
      if (verdict.coverageProvider === 'EXCLUDED') {
        expect(verdict.componentScores.criteria.value).toBe('EXCLUDED');
      }
    }
  });

  it('honours the unavailable and surface constraints', () => {
    for (const verdict of sample(verdictArb({ unavailable: false, surface: 'MCP' }))) {
      expect(verdict.driftScore).not.toBe('UNAVAILABLE');
      expect(verdict.surface).toBe('MCP');
    }
  });
});

/**
 * The fields the real validator reports for `cfg` (Req 9.2, 9.3 plus the design's configuration
 * additions). Checking the generators against `validateConfiguration` itself keeps the two from
 * drifting apart: a generated "valid" configuration the validator rejects is a generator bug.
 */
const violations = (cfg: DriftConfiguration, environment: Environment): string[] =>
  validateConfiguration(cfg, environment).map((error) => error.field);

describe('driftConfigurationArb', () => {
  it('only generates configurations that satisfy every validation rule', () => {
    for (const environment of ['development', 'staging', 'production'] as const) {
      for (const cfg of sample(driftConfigurationArb({ environment }))) {
        expect(violations(cfg, environment)).toEqual([]);
      }
    }
  });

  it('never offers the STUB provider for a production environment', () => {
    for (const cfg of sample(driftConfigurationArb({ environment: 'production' }))) {
      expect(cfg.coverageProvider).not.toBe('STUB');
    }
  });

  it('prices both configured models in the static rate table', () => {
    for (const cfg of sample(driftConfigurationArb())) {
      expect(cfg.llmStaticRates[cfg.forgeLlmDefaultModel]).toBeDefined();
      expect(cfg.llmStaticRates[cfg.forgeLlmEscalationModel]).toBeDefined();
    }
  });

  it('honours the ablation constraint (Req 8.8)', () => {
    for (const cfg of sample(driftConfigurationArb({ disabledComponents: ['criteria'] }))) {
      expect(cfg.disabledComponents).toEqual(['criteria']);
    }
  });
});

describe('invalidDriftConfigurationArb', () => {
  it('breaks exactly the field it reports', () => {
    for (const { configuration, brokenField, environment } of sample(
      invalidDriftConfigurationArb(),
      120,
    )) {
      expect(violations(configuration, environment)).toContain(brokenField);
    }
  });

  it('exercises every documented validation rule across a run', () => {
    const fields = new Set<InvalidConfigurationField>(
      sample(invalidDriftConfigurationArb(), 300).map((s) => s.brokenField),
    );
    const expected: InvalidConfigurationField[] = [
      'weights',
      'askThreshold',
      'blockThreshold',
      'coverageProvider',
      'detAddressedThreshold',
      'detPartialThreshold',
      'llmMonthlyBudgetUsd',
      'llmDailyCallCapPerInstall',
      'llmMaxInputTokens',
      'llmMaxOutputTokens',
      'actionBudgetMs',
      'panelBudgetMs',
      'coverageShare',
      'forgeLlmDefaultModel',
      'forgeLlmEscalationModel',
      'gateUnscoredPolicy',
      'gateStaleVerdictCheck',
    ];
    expect([...fields].sort()).toEqual([...expected].sort());
  });
});

describe('policy arbitraries', () => {
  it('generates rules with a pattern, an action, and an optional scope', () => {
    for (const rule of sample(policyRuleArb())) {
      expect(rule.pattern.length).toBeGreaterThan(0);
      expect(['DENY', 'REQUIRE_APPROVAL', 'ALLOW']).toContain(rule.action);
      if (rule.scope !== undefined) {
        expect(
          rule.scope.projectKey !== undefined || rule.scope.authorshipType !== undefined,
        ).toBe(true);
      }
    }
    for (const rule of sample(policyRuleArb({ action: 'DENY', projectKey: 'IDG' }))) {
      expect(rule.action).toBe('DENY');
      expect(rule.scope?.projectKey).toBe('IDG');
    }
  });

  it('generates non-empty protected-area glob sets', () => {
    for (const area of sample(protectedAreaArb())) {
      expect(area.globs.length).toBeGreaterThan(0);
      expect(new Set(area.globs).size).toBe(area.globs.length);
    }
  });
});

describe('approval and audit arbitraries', () => {
  it('generates overridable requests with a valid justification and expiry (Req 12.1, 12.8)', () => {
    for (const request of sample(approvalRequestArb())) {
      expect(request.justification.length).toBeGreaterThanOrEqual(20);
      expect(Date.parse(request.expiresAt)).toBeGreaterThan(Date.parse(request.createdAt));
      expect<VerdictAction[]>(['ASK', 'BLOCK']).toContain(request.originalAction);
    }
    for (const request of sample(
      approvalRequestArb({ status: 'PENDING', noEligibleApprovers: true, fromProtectedArea: true }),
    )) {
      expect(request.status).toBe('PENDING');
      expect(request.eligibleApprovers).toEqual([]);
      expect(request.fromProtectedArea).toBe(true);
    }
  });

  it('matches each Decision_Record payload to its kind (Req 18.1, 18.2)', () => {
    for (const record of sample(decisionRecordArb())) {
      if (record.kind === 'VERDICT') {
        expect(record.verdict).toBeDefined();
        expect(record.approval).toBeUndefined();
      } else if (record.kind === 'APPROVAL_OUTCOME') {
        expect(record.approval).toBeDefined();
        expect(record.verdict).toBeUndefined();
      } else {
        expect(record.verdict).toBeUndefined();
        expect(record.approval).toBeUndefined();
      }
    }
    for (const record of sample(
      decisionRecordArb({ kind: 'VERDICT', preflight: true, writeBackState: 'WRITE_BACK_PENDING' }),
    )) {
      expect(record.preflight).toBe(true);
      expect(record.verdict?.preflight).toBe(true);
      expect(record.writeBackState).toBe('WRITE_BACK_PENDING');
    }
  });
});

describe('spend arbitraries', () => {
  it('keeps reservedUsd equal to the outstanding reservations', () => {
    for (const bucket of sample(spendBucketArb())) {
      const outstanding = bucket.reservations.reduce((total, r) => total + r.usd, 0);
      expect(bucket.reservedUsd).toBeCloseTo(outstanding, 2);
      expect(bucket.bucket.startsWith('spend:') || bucket.bucket.startsWith('calls:')).toBe(true);
      if (bucket.bucket.startsWith('calls:')) {
        expect(bucket.reservations).toEqual([]);
        expect(bucket.spentUsd).toBe(0);
      } else {
        expect(bucket.calls).toBe(0);
      }
    }
  });

  it('generates non-negative spend summaries', () => {
    for (const summary of sample(spendSummaryArb())) {
      expect(summary.monthToDateUsd).toBeGreaterThanOrEqual(0);
      expect(summary.reservedUsd).toBeGreaterThanOrEqual(0);
      expect(summary.budgetUsd).toBeGreaterThanOrEqual(0);
      expect(['LIVE', 'STATIC']).toContain(summary.rateSource);
      for (const calls of Object.values(summary.callsTodayByInstall)) {
        expect(calls).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
