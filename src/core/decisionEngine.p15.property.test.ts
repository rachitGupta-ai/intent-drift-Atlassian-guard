/**
 * Property 15: Threshold map correctness (Req 10.5).
 *
 * Design statement: *for any* valid Drift_Configuration (`0 <= ask < block <= 1`) and any available
 * Drift_Score, when no other rule applies the Verdict is ALLOW if `score < ask`, ASK if
 * `ask <= score < block`, and BLOCK if `score >= block`.
 * **Validates: Requirements 10.5**
 *
 * "No other rule applies" is built literally: a human-authored change linked to a Work_Item, an OK
 * contract, no policy matches, no protected-area hit, no impacted teams, no degradation flags, and
 * Calibration_Mode off. The expected action is computed here from the raw thresholds, not through
 * `mapScoreToAction`, so the test is an independent statement of the rule rather than a mirror of
 * the implementation. Scores deliberately cluster on and around both thresholds, because the
 * boundaries (`<` versus `<=`) are where a threshold map goes wrong.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { defaultConfiguration } from './config';
import { decide, mapScoreToAction, type DecisionInput, type DecisionScore } from './decisionEngine';
import type {
  ChangeSet,
  DriftConfiguration,
  IntentContract,
  VerdictAction,
} from './types';

// Feature: intent-drift-guard, Property 15: Threshold map correctness

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CREATED_AT = '2026-03-01T09:00:00.000Z';

const contract: IntentContract = {
  workItemKey: 'IDG-15',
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

const humanChangeSet: ChangeSet = {
  changeSetHash: 'b'.repeat(64),
  workItemKey: 'IDG-15',
  changedPaths: ['src/payments/charge.ts'],
  diffSummary: 'adjusts the charge path',
  commitMessages: ['IDG-15 adjust charge path'],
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

/** An input on which no rule other than the threshold map can apply. */
const thresholdOnlyInput = (cfg: DriftConfiguration, driftScore: number): DecisionInput => ({
  contract,
  changeSet: humanChangeSet,
  cfg,
  scoreResult: { driftScore, components: placeholderComponents() },
  policyMatches: [],
  protectedAreaHit: false,
  calibrationMode: false,
  budgetExceeded: false,
  engineError: false,
  blastTeamCount: 0,
  verdictId: 'verdict-15',
  createdAt: CREATED_AT,
  surface: 'PANEL',
});

/* -------------------------------------------------------------------------- */
/* Generators                                                                 */
/* -------------------------------------------------------------------------- */

/** Valid thresholds: `0 <= ask < block <= 1` (Req 9.2). */
const thresholdsArb = fc
  .tuple(fc.double({ min: 0, max: 1, noNaN: true }), fc.double({ min: 0, max: 1, noNaN: true }))
  .map(([a, b]) => ({ ask: Math.min(a, b), block: Math.max(a, b) }))
  .filter(({ ask, block }) => ask < block);

const configWith = (ask: number, block: number): DriftConfiguration => ({
  ...defaultConfiguration(),
  askThreshold: ask,
  blockThreshold: block,
});

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

/** An available score: anywhere in [0, 1], and on or immediately beside either threshold. */
const scoreArb = (ask: number, block: number): fc.Arbitrary<number> =>
  fc.oneof(
    { arbitrary: fc.double({ min: 0, max: 1, noNaN: true }), weight: 4 },
    { arbitrary: fc.constantFrom(0, 1, ask, block), weight: 2 },
    {
      arbitrary: fc
        .tuple(fc.constantFrom(ask, block), fc.constantFrom(-1e-9, 1e-9))
        .map(([edge, delta]) => clamp01(edge + delta)),
      weight: 2,
    },
  );

/** The rule of Req 10.5, stated from the raw thresholds. */
const expectedAction = (score: number, ask: number, block: number): VerdictAction => {
  if (score < ask) {
    return 'ALLOW';
  }

  return score < block ? 'ASK' : 'BLOCK';
};

/* -------------------------------------------------------------------------- */
/* Property                                                                   */
/* -------------------------------------------------------------------------- */

describe('Property 15: Threshold map correctness (Req 10.5)', () => {
  it('answers ALLOW below ask, ASK in [ask, block), and BLOCK at or above block when no other rule applies', () => {
    fc.assert(
      fc.property(
        thresholdsArb.chain(({ ask, block }) =>
          fc.record({
            ask: fc.constant(ask),
            block: fc.constant(block),
            score: scoreArb(ask, block),
          }),
        ),
        ({ ask, block, score }) => {
          const verdict = decide(thresholdOnlyInput(configWith(ask, block), score));

          expect(verdict.action).toBe(expectedAction(score, ask, block));
          expect(verdict.decidingRule).toBe('THRESHOLD');
          expect(verdict.driftScore).toBe(score);
        },
      ),
      RUNS,
    );
  });

  it('agrees with mapScoreToAction, and the map is monotonic in the score', () => {
    fc.assert(
      fc.property(
        thresholdsArb,
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        ({ ask, block }, a, b) => {
          const cfg = configWith(ask, block);
          const [low, high] = a <= b ? [a, b] : [b, a];
          const rank: Record<VerdictAction, number> = { ALLOW: 0, ASK: 1, BLOCK: 2 };

          expect(mapScoreToAction(low, cfg)).toBe(expectedAction(low, ask, block));
          expect(mapScoreToAction(high, cfg)).toBe(expectedAction(high, ask, block));
          expect(rank[mapScoreToAction(low, cfg)]).toBeLessThanOrEqual(
            rank[mapScoreToAction(high, cfg)],
          );
        },
      ),
      RUNS,
    );
  });

  it('leaves the ALLOW and ASK bands untouched by Calibration_Mode, which only softens a threshold BLOCK', () => {
    fc.assert(
      fc.property(
        thresholdsArb.chain(({ ask, block }) =>
          fc.record({
            ask: fc.constant(ask),
            block: fc.constant(block),
            score: scoreArb(ask, block).filter((score) => score < block),
          }),
        ),
        ({ ask, block, score }) => {
          const verdict = decide({
            ...thresholdOnlyInput(configWith(ask, block), score),
            calibrationMode: true,
          });

          expect(verdict.action).toBe(expectedAction(score, ask, block));
          expect(verdict.decidingRule).toBe('THRESHOLD');
        },
      ),
      RUNS,
    );
  });
});
