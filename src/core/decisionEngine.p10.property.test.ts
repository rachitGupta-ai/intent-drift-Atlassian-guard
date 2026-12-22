/**
 * Property 10: Decision chain fails safe (Req 11.1, 11.2, 11.3, 11.4, 11.5).
 *
 * Design statement: *for any* decision input on a failure or degradation path (budget exceeded,
 * engine error, score unavailable, insufficient intent, no linked intent), the resulting Verdict
 * action is ASK or BLOCK, never ALLOW.
 *
 * The generators build a complete, otherwise-healthy `DecisionInput` and then force one or more
 * degradations onto it. Everything that could interact with the degradation is left free: the
 * Drift_Configuration, the policy matches (including `ALLOW` and `REQUIRE_APPROVAL` rules that must
 * not rescue a degraded request), Calibration_Mode, the blast-radius count, the authorship, and the
 * surface. Free hard rules (protected area, `DENY`) are deliberate. Degradation answers ASK, and a
 * hard rule outranks it with BLOCK (Req 10.10), so the property is "ASK or BLOCK, exactly BLOCK
 * when a hard rule applies", not "always ASK".
 *
 * What is asserted for each path:
 *
 * - the action is never `ALLOW` (Req 11.5);
 * - the action is `ASK` when no hard rule applies and `BLOCK` when one does;
 * - the path's own reason code is on the Verdict (`DECISION_TIMEOUT` 11.1, `ENGINE_ERROR` 11.2,
 *   `SCORE_UNAVAILABLE` 11.3, `INSUFFICIENT_INTENT` 11.4, `NO_LINKED_INTENT` Req 4.5);
 * - with no hard rule, the deciding rule names the first applicable step in chain order.
 *
 * `SCORE_UNAVAILABLE` is only asserted when no preamble degradation is also present: the preamble
 * stops scoring, so it answers first and the score is never read (see the chain's module header).
 * Whatever the score is on those requests, the action is still never ALLOW.
 *
 * Scope: the fail-safe property only. Worked examples are in `decisionEngine.test.ts`.
 *
 * **Validates: Requirements 11.1, 11.2, 11.3, 11.4, 11.5**
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  changeSetArb,
  driftConfigurationArb,
  intentContractArb,
  surfaceArb,
} from '../../test/arbitraries';
import { DECIDING_RULES, decide, type DecisionInput } from './decisionEngine';
import type { PolicyMatch } from './policy';
import { POLICY_RULE_ACTIONS, type DriftScoreValue, type ReasonCode } from './types';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

const CREATED_AT = '2026-03-01T09:00:00.000Z';

/** Which degradations are present on a generated request. */
interface Degradations {
  readonly engineError: boolean;
  readonly budgetExceeded: boolean;
  readonly insufficientIntent: boolean;
  readonly noLinkedIntent: boolean;
  readonly scoreUnavailable: boolean;
}

interface Sample {
  readonly input: DecisionInput;
  readonly degradations: Degradations;
  /** True when a protected-area hit or a `DENY` match is present (Req 10.2, 10.3). */
  readonly hardRule: boolean;
}

/** Every value the chain must read as "no score", never as a low one (Req 11.3). */
const unavailableScoreArb = (): fc.Arbitrary<DriftScoreValue | undefined> =>
  fc.constantFrom<DriftScoreValue | undefined>(
    'UNAVAILABLE',
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  );

const policyMatchArb = (): fc.Arbitrary<PolicyMatch> =>
  fc.record({
    ruleId: fc.constantFrom('rule-a', 'rule-b', 'rule-c'),
    action: fc.constantFrom(...POLICY_RULE_ACTIONS),
    pattern: fc.constant('src/**'),
    target: fc.constant<PolicyMatch['target']>('PATH'),
    matchedValues: fc.constant(['src/a.ts']),
  });

/** A work item key the chain must read as absent (Req 4.5): missing, empty, or blank. */
const absentWorkItemKeyArb = (): fc.Arbitrary<string | undefined> =>
  fc.constantFrom<string | undefined>(undefined, '', '   ');

/**
 * A full `DecisionInput` with the degradations in `force` pinned and every other degradation drawn
 * freely. A pinned `false` keeps the corresponding input healthy.
 */
const sampleArb = (force: Partial<Degradations> = {}): fc.Arbitrary<Sample> =>
  fc
    .record({
      engineError: fc.boolean(),
      budgetExceeded: fc.boolean(),
      insufficientIntent: fc.boolean(),
      noLinkedIntent: fc.boolean(),
      scoreUnavailable: fc.boolean(),
    })
    .map((free): Degradations => ({ ...free, ...force }))
    .chain((degradations) =>
      fc
        .record({
          contract: intentContractArb({
            status: degradations.insufficientIntent ? 'INSUFFICIENT_INTENT' : 'OK',
          }),
          changeSet: changeSetArb(),
          absentKey: absentWorkItemKeyArb(),
          presentKey: fc.constant('IDG-14'),
          cfg: driftConfigurationArb(),
          healthyScore: fc.double({ min: 0, max: 1, noNaN: true }),
          unavailableScore: unavailableScoreArb(),
          policyMatches: fc.array(policyMatchArb(), { maxLength: 4 }),
          protectedAreaHit: fc.boolean(),
          calibrationMode: fc.option(fc.boolean(), { nil: undefined }),
          recordedVerdictCount: fc.option(fc.nat({ max: 60 }), { nil: undefined }),
          blastTeamCount: fc.option(fc.nat({ max: 10 }), { nil: undefined }),
          surface: surfaceArb(),
        })
        .map((generated): Sample => {
          const workItemKey = degradations.noLinkedIntent
            ? generated.absentKey
            : generated.presentKey;
          const { workItemKey: _dropped, ...rest } = generated.changeSet;
          const changeSet = workItemKey === undefined ? rest : { ...rest, workItemKey };
          const driftScore = degradations.scoreUnavailable
            ? generated.unavailableScore
            : generated.healthyScore;

          const input: DecisionInput = {
            contract: generated.contract,
            changeSet,
            cfg: generated.cfg,
            scoreResult: driftScore === undefined ? {} : { driftScore },
            policyMatches: generated.policyMatches,
            protectedAreaHit: generated.protectedAreaHit,
            calibrationMode: generated.calibrationMode,
            recordedVerdictCount: generated.recordedVerdictCount,
            blastTeamCount: generated.blastTeamCount,
            engineError: degradations.engineError,
            budgetExceeded: degradations.budgetExceeded,
            verdictId: 'verdict-p10',
            createdAt: CREATED_AT,
            surface: generated.surface,
          };

          return {
            input,
            degradations,
            hardRule:
              generated.protectedAreaHit ||
              generated.policyMatches.some((match) => match.action === 'DENY'),
          };
        }),
    );

/** The reason codes the preamble must record, in chain order. */
const expectedPreambleCodes = (degradations: Degradations): ReasonCode[] => [
  ...(degradations.engineError ? (['ENGINE_ERROR'] as const) : []),
  ...(degradations.budgetExceeded ? (['DECISION_TIMEOUT'] as const) : []),
  ...(degradations.insufficientIntent ? (['INSUFFICIENT_INTENT'] as const) : []),
  ...(degradations.noLinkedIntent ? (['NO_LINKED_INTENT'] as const) : []),
];

const PREAMBLE_RULES = {
  ENGINE_ERROR: DECIDING_RULES.ENGINE_ERROR,
  DECISION_TIMEOUT: DECIDING_RULES.DECISION_TIMEOUT,
  INSUFFICIENT_INTENT: DECIDING_RULES.INSUFFICIENT_INTENT,
  NO_LINKED_INTENT: DECIDING_RULES.NO_LINKED_INTENT,
} as const;

/** The shared assertions for a sample that has at least one degradation. */
const expectFailsSafe = ({ input, degradations, hardRule }: Sample): void => {
  const verdict = decide(input);

  // Req 11.5: never ALLOW on a degraded path. BLOCK only when a hard rule outranks the ASK.
  expect(verdict.action).not.toBe('ALLOW');
  expect(verdict.action).toBe(hardRule ? 'BLOCK' : 'ASK');

  const preamble = expectedPreambleCodes(degradations);

  for (const code of preamble) {
    expect(verdict.reasonCodes).toContain(code);
  }

  if (preamble.length === 0 && degradations.scoreUnavailable) {
    // Req 11.3: the score is the only degradation, so it is the one the Verdict names.
    if (!hardRule) {
      expect(verdict.reasonCodes).toContain('SCORE_UNAVAILABLE');
      expect(verdict.decidingRule).toBe(DECIDING_RULES.SCORE_UNAVAILABLE);
    }

    // An unavailable score is never recorded as a number the threshold map could have used.
    expect(verdict.driftScore).toBe('UNAVAILABLE');
  }

  if (!hardRule && preamble.length > 0) {
    const first = preamble[0] as keyof typeof PREAMBLE_RULES;
    expect(verdict.decidingRule).toBe(PREAMBLE_RULES[first]);
  }
};

describe('Property 10: Decision chain fails safe', () => {
  // Feature: intent-drift-guard, Property 10: Decision chain fails safe
  it('never ALLOWs on any combination of degradations', () => {
    fc.assert(
      fc.property(
        sampleArb().filter(
          ({ degradations: d }) =>
            d.engineError ||
            d.budgetExceeded ||
            d.insufficientIntent ||
            d.noLinkedIntent ||
            d.scoreUnavailable,
        ),
        expectFailsSafe,
      ),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 10: Decision chain fails safe
  it('engine error answers ASK (or BLOCK under a hard rule) with ENGINE_ERROR (Req 11.2)', () => {
    fc.assert(fc.property(sampleArb({ engineError: true }), expectFailsSafe), RUNS);
  });

  // Feature: intent-drift-guard, Property 10: Decision chain fails safe
  it('budget exceeded answers ASK (or BLOCK under a hard rule) with DECISION_TIMEOUT (Req 11.1)', () => {
    fc.assert(fc.property(sampleArb({ budgetExceeded: true }), expectFailsSafe), RUNS);
  });

  // Feature: intent-drift-guard, Property 10: Decision chain fails safe
  it('INSUFFICIENT_INTENT answers ASK (or BLOCK under a hard rule) with its reason code (Req 11.4)', () => {
    fc.assert(fc.property(sampleArb({ insufficientIntent: true }), expectFailsSafe), RUNS);
  });

  // Feature: intent-drift-guard, Property 10: Decision chain fails safe
  it('a missing work item answers ASK (or BLOCK under a hard rule) with NO_LINKED_INTENT (Req 4.5)', () => {
    fc.assert(fc.property(sampleArb({ noLinkedIntent: true }), expectFailsSafe), RUNS);
  });

  // Feature: intent-drift-guard, Property 10: Decision chain fails safe
  it('an unavailable score alone answers ASK with SCORE_UNAVAILABLE, never a low score (Req 11.3)', () => {
    fc.assert(
      fc.property(
        sampleArb({
          engineError: false,
          budgetExceeded: false,
          insufficientIntent: false,
          noLinkedIntent: false,
          scoreUnavailable: true,
        }),
        expectFailsSafe,
      ),
      RUNS,
    );
  });
});
