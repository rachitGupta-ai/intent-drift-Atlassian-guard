/**
 * Property 11: Hard rules force BLOCK (Req 10.2, 10.3, 10.10).
 *
 * Design statement: *for any* decision input where a protected area is touched or a DENY policy
 * matches, the final Verdict is BLOCK regardless of the Drift_Score.
 *
 * "Regardless" is taken broadly. Everything else the chain reads is generated freely around the
 * hard rule: the score (in range, out of range, `'UNAVAILABLE'`, missing, `NaN`), the thresholds,
 * Calibration_Mode as a flag or as a recorded count, the fail-safe degradations (engine error,
 * spent budget, `INSUFFICIENT_INTENT`, no linked Work_Item), authorship and operator, the
 * Blast_Radius team count, and any mix of other Policy_Rule matches. None of it may soften the
 * BLOCK (Req 10.10), and a `DENY` BLOCK must name the rule that produced it (Req 10.3).
 *
 * When both hard rules apply the protected-area step is earlier in the chain, so it is the one
 * named as the deciding rule; the denying rule is still recorded in `matchedRules`.
 *
 * Scope: the hard-rule override only. Worked examples are in `decisionEngine.test.ts`.
 *
 * **Validates: Requirements 10.2, 10.3, 10.10**
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { defaultConfiguration } from './config';
import { DECIDING_RULES, decide, type DecisionInput, type DecisionScore } from './decisionEngine';
import type { PolicyMatch } from './policy';
import {
  AUTHORSHIP_TYPES,
  COMPLETENESS_CATEGORIES,
  CONTRACT_STATUSES,
  COVERAGE_PROVIDER_KINDS,
  POLICY_RULE_ACTIONS,
  SURFACES,
  type ChangeSet,
  type ContextCompleteness,
  type DriftConfiguration,
  type IntentContract,
  type PolicyRuleAction,
} from './types';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

const CREATED_AT = '2026-03-01T09:00:00.000Z';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

/* -------------------------------------------------------------------------- */
/* Generators                                                                 */
/* -------------------------------------------------------------------------- */

/** A Policy_Rule id with something to name: non-blank after trimming, sometimes over-long. */
const ruleIdArb = (): fc.Arbitrary<string> =>
  fc.oneof(
    fc.stringMatching(/^[a-z][a-z0-9-]{0,24}$/),
    fc.string({ minLength: 1, maxLength: 120 }).filter((id) => id.trim().length > 0),
  );

const matchArb = (action: fc.Arbitrary<PolicyRuleAction>): fc.Arbitrary<PolicyMatch> =>
  fc.record({
    ruleId: ruleIdArb(),
    action,
    pattern: fc.constant('src/payments/**'),
    target: fc.constant<'PATH'>('PATH'),
    matchedValues: fc.constant(['src/payments/charge.ts']),
  });

const anyActionArb = (): fc.Arbitrary<PolicyRuleAction> => fc.constantFrom(...POLICY_RULE_ACTIONS);

/** Any mix of other matches, none of them a DENY. */
const nonDenyMatchesArb = (): fc.Arbitrary<PolicyMatch[]> =>
  fc.array(matchArb(fc.constantFrom<PolicyRuleAction>('REQUIRE_APPROVAL', 'ALLOW')), {
    maxLength: 4,
  });

/** Any mix of matches, DENY included; may be empty. */
const anyMatchesArb = (): fc.Arbitrary<PolicyMatch[]> =>
  fc.array(matchArb(anyActionArb()), { maxLength: 5 });

/** At least one DENY somewhere in a list of other matches, in any position. */
const denyingMatchesArb = (): fc.Arbitrary<PolicyMatch[]> =>
  fc
    .tuple(
      anyMatchesArb(),
      matchArb(fc.constant<PolicyRuleAction>('DENY')),
      anyMatchesArb(),
    )
    .map(([before, deny, after]) => [...before, deny, ...after]);

/** Every score reading the chain accepts or must survive, including the unreadable ones. */
const scoreArb = (): fc.Arbitrary<unknown> =>
  fc.oneof(
    fc.double({ min: 0, max: 1, noNaN: true }),
    fc.constantFrom(0, 0.399, 0.4, 0.749, 0.75, 1),
    fc.double({ min: -5, max: 5, noNaN: true }),
    fc.constantFrom('UNAVAILABLE', Number.NaN, Number.POSITIVE_INFINITY, undefined, null),
  );

const completeness = (partial: boolean): ContextCompleteness => ({
  categories: Object.fromEntries(
    COMPLETENESS_CATEGORIES.map((category) => [
      category,
      partial ? { state: 'POSSIBLY_OMITTED', reason: 'NO_PERMISSION' } : { state: 'RETRIEVED', reason: null },
    ]),
  ) as ContextCompleteness['categories'],
  partial,
});

const contractArb = (): fc.Arbitrary<IntentContract> =>
  fc
    .record({
      status: fc.constantFrom(...CONTRACT_STATUSES),
      partial: fc.boolean(),
      version: fc.integer({ min: 1, max: 50 }),
    })
    .map(({ status, partial, version }) => ({
      workItemKey: 'IDG-14',
      version,
      contentHash: HASH_A,
      status,
      intentSources: [],
      acceptanceCriteria: [],
      declaredAreas: [],
      dependencies: [],
      goals: [],
      priorDecisionRecordIds: [],
      contextCompleteness: completeness(partial),
      assembledAt: CREATED_AT,
    }));

const changeSetArb = (): fc.Arbitrary<ChangeSet> =>
  fc
    .record({
      workItemKey: fc.constantFrom<string | undefined>('IDG-14', '', '   ', undefined),
      authorshipType: fc.constantFrom(...AUTHORSHIP_TYPES),
      agentOperator: fc.constantFrom<ChangeSet['agentOperator']>(
        null,
        'UNRESOLVED',
        'operator-1',
        '   ',
      ),
      source: fc.constantFrom<ChangeSet['source']>('PULL_REQUEST', 'PREFLIGHT'),
    })
    .map(({ workItemKey, authorshipType, agentOperator, source }) => ({
      changeSetHash: HASH_B,
      workItemKey,
      changedPaths: ['src/payments/charge.ts'],
      diffSummary: 'adjusts the charge path',
      commitMessages: ['IDG-14 adjust charge path'],
      authorAccountId: 'author-1',
      authorshipType,
      agentOperator,
      source,
      prOrigin: 'DEV_INFO',
    }));

/** A valid configuration with free thresholds, calibration minimum, and blast floor. */
const cfgArb = (): fc.Arbitrary<DriftConfiguration> =>
  fc
    .record({
      ask: fc.double({ min: 0, max: 0.9, noNaN: true }),
      gap: fc.double({ min: 0.01, max: 0.1, noNaN: true }),
      calibrationMinimum: fc.integer({ min: 0, max: 50 }),
      blastRadiusTeamFloor: fc.integer({ min: 1, max: 5 }),
    })
    .map(({ ask, gap, calibrationMinimum, blastRadiusTeamFloor }) => ({
      ...defaultConfiguration(),
      askThreshold: ask,
      blockThreshold: Math.min(1, ask + gap),
      calibrationMinimum,
      blastRadiusTeamFloor,
    }));

const scoreResultArb = (): fc.Arbitrary<DecisionScore | undefined> =>
  fc.option(
    fc
      .record({
        driftScore: scoreArb(),
        teamCount: fc.integer({ min: 0, max: 8 }),
        coverageProvider: fc.constantFrom(...COVERAGE_PROVIDER_KINDS),
      })
      .map(
        ({ driftScore, teamCount, coverageProvider }): DecisionScore => ({
          driftScore: driftScore as DecisionScore['driftScore'],
          components: {
            scope: { value: 0 },
            criteria: { value: 0 },
            blast: { value: 0.4, detail: { teamCount, dependentCount: 0 } },
          },
          coverageProvider,
          coverageFallbackFloorApplied: false,
        }),
      ),
    { nil: undefined },
  );

/**
 * Everything the chain reads other than the two hard rules: the fields a hard rule must outlive.
 * `policyMatches` and `protectedAreaHit` are layered on per property.
 */
const baseInputArb = (): fc.Arbitrary<DecisionInput> =>
  fc
    .record({
      contract: contractArb(),
      changeSet: changeSetArb(),
      cfg: cfgArb(),
      scoreResult: scoreResultArb(),
      calibrationMode: fc.option(fc.boolean(), { nil: undefined }),
      recordedVerdictCount: fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
      budgetExceeded: fc.option(fc.boolean(), { nil: undefined }),
      engineError: fc.option(fc.boolean(), { nil: undefined }),
      blastTeamCount: fc.option(fc.integer({ min: 0, max: 8 }), { nil: undefined }),
      surface: fc.constantFrom(...SURFACES),
      preflight: fc.option(fc.boolean(), { nil: undefined }),
    })
    .map((fields) => ({ ...fields, verdictId: 'verdict-1', createdAt: CREATED_AT }));

/* -------------------------------------------------------------------------- */
/* Expected naming                                                              */
/* -------------------------------------------------------------------------- */

/** The rule id as a DENY decision names it: trimmed, then cut at 80 characters. */
const namedRule = (ruleId: string): string => `POLICY_DENY:${ruleId.trim().slice(0, 80)}`;

describe('Property 11: Hard rules force BLOCK', () => {
  // Feature: intent-drift-guard, Property 11: Hard rules force BLOCK
  it('BLOCKs every protected-area hit, whatever else the input says', () => {
    fc.assert(
      fc.property(baseInputArb(), anyMatchesArb(), (base, matches) => {
        const verdict = decide({ ...base, protectedAreaHit: true, policyMatches: matches });

        expect(verdict.action).toBe('BLOCK');
        expect(verdict.reasonCodes).toContain('PROTECTED_AREA');
        expect(verdict.reasonCodes).not.toContain('CALIBRATION_CLAMP');
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 11: Hard rules force BLOCK
  it('BLOCKs every Policy_Rule DENY and names the denying rule', () => {
    fc.assert(
      fc.property(baseInputArb(), denyingMatchesArb(), (base, matches) => {
        const verdict = decide({ ...base, protectedAreaHit: false, policyMatches: matches });
        const denying = matches.find((match) => match.action === 'DENY');

        expect(denying).toBeDefined();
        expect(verdict.action).toBe('BLOCK');
        expect(verdict.decidingRule).toBe(namedRule(denying?.ruleId ?? ''));
        expect(verdict.reasonCodes).toContain('POLICY_DENY');
        expect(verdict.reasonCodes).not.toContain('CALIBRATION_CLAMP');
        expect(verdict.matchedRules).toContain(denying?.ruleId);
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 11: Hard rules force BLOCK
  it('BLOCKs when both hard rules apply, naming the protected area and still recording the DENY', () => {
    fc.assert(
      fc.property(baseInputArb(), denyingMatchesArb(), (base, matches) => {
        const verdict = decide({ ...base, protectedAreaHit: true, policyMatches: matches });
        const denying = matches.find((match) => match.action === 'DENY');

        expect(verdict.action).toBe('BLOCK');
        expect(verdict.decidingRule).toBe(DECIDING_RULES.PROTECTED_AREA);
        expect(verdict.reasonCodes).toEqual(
          expect.arrayContaining(['PROTECTED_AREA', 'POLICY_DENY']),
        );
        expect(verdict.matchedRules).toContain(denying?.ruleId);
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 11: Hard rules force BLOCK
  it('does not BLOCK on the hard-rule step alone when neither rule applies', () => {
    // Control for the cases above: with no hard rule the same generated inputs never name one, so
    // the BLOCKs above are caused by the rules and not by the generators.
    fc.assert(
      fc.property(baseInputArb(), nonDenyMatchesArb(), (base, matches) => {
        const verdict = decide({ ...base, protectedAreaHit: false, policyMatches: matches });

        expect(verdict.decidingRule).not.toBe(DECIDING_RULES.PROTECTED_AREA);
        expect(verdict.decidingRule.startsWith(DECIDING_RULES.POLICY_DENY)).toBe(false);
        expect(verdict.reasonCodes).not.toContain('PROTECTED_AREA');
        expect(verdict.reasonCodes).not.toContain('POLICY_DENY');
      }),
      RUNS,
    );
  });
});
