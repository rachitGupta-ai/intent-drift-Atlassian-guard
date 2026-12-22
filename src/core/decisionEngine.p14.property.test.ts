/**
 * Property 14: Agent containment floor (Req 10.7).
 *
 * Design statement: *for any* Change_Set whose Authorship_Type is AGENT or MIXED and whose
 * Agent_Operator is `UNRESOLVED`, the Verdict is never ALLOW; and when every earlier step of the
 * chain would have answered ALLOW, the action is raised to ASK and the Verdict carries
 * `AGENT_CONTAINMENT`.
 * **Validates: Requirements 10.7**
 *
 * The example tests in `decisionEngine.test.ts` pin individual cases. This file states the
 * universal claim: containment holds whatever the score (including `'UNAVAILABLE'`), thresholds,
 * Calibration_Mode, policy matches, protected-area hit, and degradation flags happen to be.
 * Converse checks keep the floor from being vacuous: an agent change with an accountable operator,
 * and a human change, are *not* contained and still ALLOW under the same conditions.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { defaultConfiguration } from './config';
import { decide, type DecisionInput, type DecisionScore } from './decisionEngine';
import type { PolicyMatch } from './policy';
import {
  POLICY_RULE_ACTIONS,
  SURFACES,
  type ChangeSet,
  type DriftConfiguration,
  type DriftScoreValue,
  type IntentContract,
  type PolicyRuleAction,
} from './types';

// Feature: intent-drift-guard, Property 14: Agent containment floor

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CREATED_AT = '2026-03-01T09:00:00.000Z';

const contract: IntentContract = {
  workItemKey: 'IDG-14',
  version: 1,
  contentHash: 'a'.repeat(64),
  status: 'OK',
  intentSources: [],
  acceptanceCriteria: [],
  declaredAreas: [],
  dependencies: [],
  goals: [],
  priorDecisionRecordIds: [],
  contextCompleteness: {
    categories: {} as IntentContract['contextCompleteness']['categories'],
    partial: false,
  },
  assembledAt: CREATED_AT,
};

const baseChangeSet: ChangeSet = {
  changeSetHash: 'b'.repeat(64),
  workItemKey: 'IDG-14',
  changedPaths: ['src/payments/charge.ts'],
  diffSummary: 'adjusts the charge path',
  commitMessages: ['IDG-14 adjust charge path'],
  authorAccountId: 'author-1',
  authorshipType: 'HUMAN',
  agentOperator: null,
  source: 'PULL_REQUEST',
  prOrigin: 'DEV_INFO',
};

const placeholderComponents = (): NonNullable<DecisionScore['components']> => ({
  scope: { value: 0 },
  criteria: { value: 0 },
  blast: { value: 0 },
});

/* -------------------------------------------------------------------------- */
/* Generators                                                                 */
/* -------------------------------------------------------------------------- */

/** MIXED or AGENT: the two authorship types containment applies to. */
const agentAuthorshipArb = fc.constantFrom<'AGENT' | 'MIXED'>('AGENT', 'MIXED');

/** The unaccountable operator readings: the explicit sentinel, or no operator recorded at all. */
const unresolvedOperatorArb = fc.constantFrom<ChangeSet['agentOperator']>('UNRESOLVED', null);

/** An accountable operator's account id. */
const accountIdArb = fc.stringMatching(/^[a-z0-9]{3,12}$/);

/** A Drift_Score a scorer could hand over, including the unavailable case. */
const scoreArb: fc.Arbitrary<DriftScoreValue> = fc.oneof(
  fc.double({ min: 0, max: 1, noNaN: true }),
  fc.constant<DriftScoreValue>('UNAVAILABLE'),
);

/** Valid thresholds: `0 <= ask < block <= 1` (Req 9.2), ask strictly positive so ALLOW exists. */
const thresholdsArb = fc
  .tuple(fc.double({ min: 0.05, max: 0.9, noNaN: true }), fc.double({ min: 0.01, max: 0.1, noNaN: true }))
  .map(([ask, gap]) => ({ ask, block: Math.min(1, ask + gap) }))
  .filter(({ ask, block }) => ask < block);

const configWith = (ask: number, block: number): DriftConfiguration => ({
  ...defaultConfiguration(),
  askThreshold: ask,
  blockThreshold: block,
});

const policyMatchArb: fc.Arbitrary<PolicyMatch> = fc
  .tuple(fc.constantFrom<PolicyRuleAction>(...POLICY_RULE_ACTIONS), fc.stringMatching(/^[a-z]{3,10}$/))
  .map(([action, ruleId]) => ({
    ruleId,
    action,
    pattern: 'src/**',
    target: 'PATH' as const,
    matchedValues: ['src/payments/charge.ts'],
  }));

const buildInput = (overrides: Partial<DecisionInput>): DecisionInput => ({
  contract,
  changeSet: baseChangeSet,
  cfg: defaultConfiguration(),
  scoreResult: { driftScore: 0, components: placeholderComponents() },
  verdictId: 'verdict-1',
  createdAt: CREATED_AT,
  surface: 'PANEL',
  ...overrides,
});

/* -------------------------------------------------------------------------- */
/* Property                                                                   */
/* -------------------------------------------------------------------------- */

describe('Property 14: Agent containment floor (Req 10.7)', () => {
  it('never answers ALLOW for an AGENT/MIXED change with an UNRESOLVED operator, whatever else is true', () => {
    fc.assert(
      fc.property(
        agentAuthorshipArb,
        unresolvedOperatorArb,
        scoreArb,
        thresholdsArb,
        fc.array(policyMatchArb, { maxLength: 4 }),
        fc.record({
          protectedAreaHit: fc.boolean(),
          calibrationMode: fc.boolean(),
          budgetExceeded: fc.boolean(),
          engineError: fc.boolean(),
          blastTeamCount: fc.integer({ min: 0, max: 6 }),
          preflight: fc.boolean(),
          surface: fc.constantFrom(...SURFACES),
        }),
        (authorshipType, agentOperator, driftScore, { ask, block }, policyMatches, facts) => {
          const verdict = decide(
            buildInput({
              ...facts,
              changeSet: { ...baseChangeSet, authorshipType, agentOperator },
              cfg: configWith(ask, block),
              scoreResult: { driftScore, components: placeholderComponents() },
              policyMatches,
            }),
          );

          expect(verdict.action).not.toBe('ALLOW');
          expect(['ASK', 'BLOCK']).toContain(verdict.action);
        },
      ),
      RUNS,
    );
  });

  it('raises an otherwise-ALLOW verdict to ASK with AGENT_CONTAINMENT', () => {
    fc.assert(
      fc.property(
        agentAuthorshipArb,
        unresolvedOperatorArb,
        thresholdsArb,
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        fc.boolean(),
        fc.constantFrom(...SURFACES),
        // Policy matches that cannot raise the action: `ALLOW` rules only (Req 10.3, 10.8).
        fc.array(
          policyMatchArb.map((match): PolicyMatch => ({ ...match, action: 'ALLOW' })),
          { maxLength: 3 },
        ),
        (authorshipType, agentOperator, { ask, block }, fraction, calibrationMode, surface, policyMatches) => {
          // Strictly below the ASK threshold, so the threshold map alone answers ALLOW.
          const driftScore = fraction * ask * 0.999;

          const verdict = decide(
            buildInput({
              changeSet: { ...baseChangeSet, authorshipType, agentOperator },
              cfg: configWith(ask, block),
              scoreResult: { driftScore, components: placeholderComponents() },
              policyMatches,
              calibrationMode,
              surface,
            }),
          );

          expect(verdict.action).toBe('ASK');
          expect(verdict.decidingRule).toBe('AGENT_CONTAINMENT');
          expect(verdict.reasonCodes).toContain('AGENT_CONTAINMENT');
        },
      ),
      RUNS,
    );
  });

  it('does not contain an agent change with an accountable operator, or a human change', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.record({ authorshipType: agentAuthorshipArb, agentOperator: accountIdArb }),
          fc.record({
            authorshipType: fc.constant<'HUMAN'>('HUMAN'),
            agentOperator: fc.constant<ChangeSet['agentOperator']>(null),
          }),
        ),
        thresholdsArb,
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        ({ authorshipType, agentOperator }, { ask, block }, fraction) => {
          const driftScore = fraction * ask * 0.999;

          const verdict = decide(
            buildInput({
              changeSet: { ...baseChangeSet, authorshipType, agentOperator },
              cfg: configWith(ask, block),
              scoreResult: { driftScore, components: placeholderComponents() },
            }),
          );

          expect(verdict.action).toBe('ALLOW');
          expect(verdict.reasonCodes).not.toContain('AGENT_CONTAINMENT');
        },
      ),
      RUNS,
    );
  });
});
