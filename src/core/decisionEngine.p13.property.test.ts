/**
 * Property 13: Calibration clamp only softens threshold BLOCKs (Req 10.6, 10.10).
 *
 * Design statement: *for any* inputs in Calibration_Mode, a BLOCK that the threshold map produced
 * becomes ASK with the `CALIBRATION_CLAMP` reason code, while a BLOCK produced by a protected-area
 * hit or a Policy_Rule `DENY` stays BLOCK.
 *
 * Four properties pin that down, each over a generated Drift_Configuration so the thresholds, the
 * Calibration_Minimum, and the blast-radius floor all vary:
 *
 * 1. **Threshold BLOCK is softened.** A score at or above the BLOCK threshold, with no hard rule
 *    and no fail-safe degradation, answers ASK + `CALIBRATION_CLAMP` in Calibration_Mode — however
 *    many tightening floors (blast radius, agent containment, REQUIRE_APPROVAL) also apply, since
 *    every one of them can only raise the action to ASK, never back to BLOCK.
 * 2. **Hard-rule BLOCKs are untouched.** A protected-area hit and/or a `DENY` match answers BLOCK,
 *    names its own rule, and never carries `CALIBRATION_CLAMP`, whatever the score (including
 *    `'UNAVAILABLE'`) and whatever else the request reported.
 * 3. **Outside Calibration_Mode nothing is clamped.** The same threshold BLOCK stays BLOCK with
 *    `THRESHOLD` as its deciding rule.
 * 4. **The clamp is exactly as narrow as stated.** Over fully unconstrained inputs,
 *    `CALIBRATION_CLAMP` appears if and only if the project is calibrating, no hard rule or
 *    fail-safe applied, and the threshold map said BLOCK; and in Calibration_Mode the only BLOCKs
 *    left are the two hard rules.
 *
 * Calibration_Mode is reached both ways the engine accepts it: an explicit flag, and a recorded
 * Verdict count below `calibrationMinimum`.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  changeSetArb,
  driftConfigurationArb,
  intentContractArb,
  isoInstantArb,
  policyRuleActionArb,
  surfaceArb,
  wordArb,
} from '../../test/arbitraries';
import {
  DECIDING_RULES,
  decide,
  mapScoreToAction,
  policyDenyRule,
  type DecisionInput,
  type DecisionScore,
} from './decisionEngine';
import type { PolicyMatch } from './policy';
import type { ChangeSet, DriftConfiguration, DriftScoreValue, IntentContract } from './types';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/** How the project's Calibration_Mode state is handed to the engine. */
type CalibrationInput = Pick<DecisionInput, 'calibrationMode' | 'recordedVerdictCount'>;

/** A score the threshold map reads as BLOCK: at or above the BLOCK threshold, within [0, 1]. */
const blockScoreArb = (cfg: DriftConfiguration): fc.Arbitrary<number> =>
  fc
    .double({ min: 0, max: 1, noNaN: true })
    .map((fraction) => Math.min(1, cfg.blockThreshold + fraction * (1 - cfg.blockThreshold)));

/** Any Drift_Score the engine could be handed, with a bias towards the BLOCK band. */
const anyScoreArb = (cfg: DriftConfiguration): fc.Arbitrary<DriftScoreValue> =>
  fc.oneof(
    fc.double({ min: 0, max: 1, noNaN: true }),
    blockScoreArb(cfg),
    fc.constant<DriftScoreValue>('UNAVAILABLE'),
  );

const scoreResult = (driftScore: DriftScoreValue): DecisionScore => ({
  driftScore,
  components: { scope: { value: 0 }, criteria: { value: 0 }, blast: { value: 0 } },
  coverageProvider: 'FORGE_LLM',
  coverageModel: 'claude-haiku-5-5',
  coverageFallbackFloorApplied: false,
});

/** Calibration_Mode, via the explicit flag or a recorded count below the minimum. */
const calibratingArb = (cfg: DriftConfiguration): fc.Arbitrary<CalibrationInput> => {
  const explicit = fc.constant<CalibrationInput>({ calibrationMode: true });

  return cfg.calibrationMinimum > 0
    ? fc.oneof(
        explicit,
        fc
          .integer({ min: 0, max: cfg.calibrationMinimum - 1 })
          .map((recordedVerdictCount): CalibrationInput => ({ recordedVerdictCount })),
      )
    : explicit;
};

/** A calibrated project, via the explicit flag or a recorded count at or above the minimum. */
const calibratedArb = (cfg: DriftConfiguration): fc.Arbitrary<CalibrationInput> =>
  fc.oneof(
    fc.constant<CalibrationInput>({ calibrationMode: false }),
    fc
      .integer({ min: cfg.calibrationMinimum, max: cfg.calibrationMinimum + 50 })
      .map((recordedVerdictCount): CalibrationInput => ({ recordedVerdictCount })),
  );

const policyMatchArb = (
  actions: fc.Arbitrary<PolicyMatch['action']> = policyRuleActionArb(),
): fc.Arbitrary<PolicyMatch> =>
  fc
    .tuple(wordArb(), fc.integer({ min: 1, max: 99 }), actions)
    .map(([word, n, action]) => ({
      ruleId: `${word}-${n}`,
      action,
      pattern: 'src/**',
      target: 'PATH' as const,
      matchedValues: ['src/a.ts'],
    }));

/** Matches that include no DENY: any mix of the other actions. */
const nonDenyMatchesArb = (): fc.Arbitrary<PolicyMatch[]> =>
  fc.array(
    policyMatchArb(policyRuleActionArb().filter((action) => action !== 'DENY')),
    { maxLength: 3 },
  );

/** Matches that include at least one DENY, mixed with others in any order. */
const denyMatchesArb = (): fc.Arbitrary<PolicyMatch[]> =>
  fc
    .tuple(
      fc.array(policyMatchArb(), { maxLength: 2 }),
      policyMatchArb(fc.constant('DENY' as const)),
      fc.array(policyMatchArb(), { maxLength: 2 }),
    )
    .map(([before, deny, after]) => [...before, deny, ...after]);

/** A contract with usable intent and a Change_Set linked to a Work_Item: no fail-safe applies. */
const healthyRequestArb = (): fc.Arbitrary<{ contract: IntentContract; changeSet: ChangeSet }> =>
  intentContractArb({ status: 'OK' }).chain((contract) =>
    changeSetArb({ withWorkItem: true }).map((changeSet) => ({ contract, changeSet })),
  );

const hasClamp = (verdict: { reasonCodes: readonly string[] }): boolean =>
  verdict.reasonCodes.includes('CALIBRATION_CLAMP');

describe('Property 13: Calibration clamp only softens threshold BLOCKs (Req 10.6)', () => {
  it('softens a threshold-derived BLOCK to ASK with CALIBRATION_CLAMP in Calibration_Mode', () => {
    // Feature: intent-drift-guard, Property 13: Calibration clamp only softens threshold BLOCKs
    fc.assert(
      fc.property(
        driftConfigurationArb().chain((cfg) =>
          fc.record({
            cfg: fc.constant(cfg),
            request: healthyRequestArb(),
            score: blockScoreArb(cfg),
            calibration: calibratingArb(cfg),
            // Floors may apply; each one can only raise the clamped ASK, never restore BLOCK.
            policyMatches: nonDenyMatchesArb(),
            blastTeamCount: fc.integer({ min: 0, max: 12 }),
            verdictId: wordArb(),
            createdAt: isoInstantArb(),
            surface: surfaceArb(),
          }),
        ),
        ({ cfg, request, score, calibration, policyMatches, blastTeamCount, ...identity }) => {
          // Precondition the generator is meant to establish: the threshold map says BLOCK.
          expect(mapScoreToAction(score, cfg)).toBe('BLOCK');

          const verdict = decide({
            ...request,
            ...calibration,
            ...identity,
            cfg,
            scoreResult: scoreResult(score),
            policyMatches,
            blastTeamCount,
          });

          expect(verdict.action).toBe('ASK');
          expect(verdict.reasonCodes).toContain('CALIBRATION_CLAMP');
          expect(verdict.decidingRule).toBe(DECIDING_RULES.CALIBRATION_CLAMP);
        },
      ),
      RUNS,
    );
  });

  it('keeps a protected-area or DENY BLOCK a BLOCK in Calibration_Mode', () => {
    // Feature: intent-drift-guard, Property 13: Calibration clamp only softens threshold BLOCKs
    fc.assert(
      fc.property(
        driftConfigurationArb().chain((cfg) =>
          fc.record({
            cfg: fc.constant(cfg),
            contract: intentContractArb(),
            changeSet: changeSetArb(),
            score: anyScoreArb(cfg),
            calibration: calibratingArb(cfg),
            hardRule: fc.constantFrom<'PROTECTED' | 'DENY' | 'BOTH'>('PROTECTED', 'DENY', 'BOTH'),
            denyMatches: denyMatchesArb(),
            otherMatches: nonDenyMatchesArb(),
            // Degradations that would answer ASK on their own must not soften a hard BLOCK.
            engineError: fc.boolean(),
            budgetExceeded: fc.boolean(),
            verdictId: wordArb(),
            createdAt: isoInstantArb(),
            surface: surfaceArb(),
          }),
        ),
        ({
          cfg,
          score,
          calibration,
          hardRule,
          denyMatches,
          otherMatches,
          contract,
          changeSet,
          ...rest
        }) => {
          const protectedAreaHit = hardRule !== 'DENY';
          const policyMatches = hardRule === 'PROTECTED' ? otherMatches : denyMatches;

          const verdict = decide({
            contract,
            changeSet,
            ...calibration,
            ...rest,
            cfg,
            scoreResult: scoreResult(score),
            policyMatches,
            protectedAreaHit,
          });

          expect(verdict.action).toBe('BLOCK');
          expect(verdict.reasonCodes).not.toContain('CALIBRATION_CLAMP');
          expect(verdict.decidingRule).not.toBe(DECIDING_RULES.CALIBRATION_CLAMP);

          // The verdict names the hard rule that produced it: protected area first, then the
          // first DENY match.
          if (protectedAreaHit) {
            expect(verdict.decidingRule).toBe(DECIDING_RULES.PROTECTED_AREA);
          } else {
            const firstDeny = policyMatches.find((match) => match.action === 'DENY');
            expect(verdict.decidingRule).toBe(policyDenyRule(firstDeny?.ruleId));
          }
        },
      ),
      RUNS,
    );
  });

  it('leaves a threshold-derived BLOCK alone outside Calibration_Mode', () => {
    // Feature: intent-drift-guard, Property 13: Calibration clamp only softens threshold BLOCKs
    fc.assert(
      fc.property(
        driftConfigurationArb().chain((cfg) =>
          fc.record({
            cfg: fc.constant(cfg),
            request: healthyRequestArb(),
            score: blockScoreArb(cfg),
            calibration: calibratedArb(cfg),
            policyMatches: nonDenyMatchesArb(),
            verdictId: wordArb(),
            createdAt: isoInstantArb(),
            surface: surfaceArb(),
          }),
        ),
        ({ cfg, request, score, calibration, policyMatches, ...identity }) => {
          const verdict = decide({
            ...request,
            ...calibration,
            ...identity,
            cfg,
            scoreResult: scoreResult(score),
            policyMatches,
          });

          expect(verdict.action).toBe('BLOCK');
          expect(verdict.decidingRule).toBe(DECIDING_RULES.THRESHOLD);
          expect(verdict.reasonCodes).not.toContain('CALIBRATION_CLAMP');
        },
      ),
      RUNS,
    );
  });

  it('clamps if and only if the BLOCK came from the threshold map, and leaves only hard BLOCKs', () => {
    // Feature: intent-drift-guard, Property 13: Calibration clamp only softens threshold BLOCKs
    fc.assert(
      fc.property(
        driftConfigurationArb().chain((cfg) =>
          fc.record({
            cfg: fc.constant(cfg),
            contract: intentContractArb(),
            changeSet: changeSetArb(),
            score: anyScoreArb(cfg),
            calibration: fc.oneof(calibratingArb(cfg), calibratedArb(cfg)),
            policyMatches: fc.oneof(nonDenyMatchesArb(), denyMatchesArb()),
            protectedAreaHit: fc.boolean(),
            engineError: fc.boolean(),
            budgetExceeded: fc.boolean(),
            blastTeamCount: fc.integer({ min: 0, max: 12 }),
            verdictId: wordArb(),
            createdAt: isoInstantArb(),
            surface: surfaceArb(),
          }),
        ),
        ({ calibration, score, ...rest }) => {
          const { cfg, contract, changeSet, policyMatches, protectedAreaHit } = rest;

          const verdict = decide({ ...rest, ...calibration, scoreResult: scoreResult(score) });

          const calibrating =
            calibration.calibrationMode ??
            (calibration.recordedVerdictCount !== undefined &&
              calibration.recordedVerdictCount < cfg.calibrationMinimum);
          const hardRule =
            protectedAreaHit || policyMatches.some((match) => match.action === 'DENY');
          const failSafe =
            rest.engineError ||
            rest.budgetExceeded ||
            contract.status === 'INSUFFICIENT_INTENT' ||
            changeSet.workItemKey === undefined;
          const thresholdBlock =
            !hardRule &&
            !failSafe &&
            score !== 'UNAVAILABLE' &&
            mapScoreToAction(score, cfg) === 'BLOCK';

          expect(hasClamp(verdict)).toBe(calibrating && thresholdBlock);

          if (hasClamp(verdict)) {
            expect(verdict.action).toBe('ASK');
          }

          // In Calibration_Mode every BLOCK that survives is a hard rule's.
          if (calibrating && verdict.action === 'BLOCK') {
            expect(hardRule).toBe(true);
            expect(
              verdict.decidingRule === DECIDING_RULES.PROTECTED_AREA ||
                verdict.decidingRule.startsWith(DECIDING_RULES.POLICY_DENY),
            ).toBe(true);
          }
        },
      ),
      RUNS,
    );
  });
});
