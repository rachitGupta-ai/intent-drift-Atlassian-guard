/**
 * Property 12: Post-threshold monotonicity (Req 10.9).
 *
 * Design statement: *for any* decision input, each rule that runs after the threshold map, other
 * than the Calibration_Mode clamp, yields a verdict at least as restrictive as the verdict it was
 * handed, under ALLOW < ASK < BLOCK. Those rules are the blast-radius floor, agent containment,
 * the `REQUIRE_APPROVAL` floor, and the final floor.
 * **Validates: Requirements 10.9**
 *
 * `decide` is a single pure function and does not expose the verdict between steps, so the
 * property is observed from the outside. A scenario fixes everything the chain reads (score,
 * configuration, Calibration_Mode, authorship, components) and varies only which post-threshold
 * rules are *armed*:
 *
 * - blast floor: impacted teams reach `blastRadiusTeamFloor`;
 * - agent containment: an AGENT/MIXED change with an `UNRESOLVED` operator;
 * - approval floor: a matching `REQUIRE_APPROVAL` Policy_Rule.
 *
 * With none armed, `decide` returns the threshold map's contribution after the clamp, which is the
 * input every floor receives. Arming any set of rules, in any combination and order, must never
 * produce a looser action than that, and arming one more rule on top of any armed set must never
 * loosen it either. The third test pins the other end: the final action is never looser than the
 * threshold map's own answer, except by exactly the clamp, and the clamp cannot go below ASK.
 *
 * The scenarios stay on the post-threshold path (a usable contract, a linked Work_Item, no engine
 * error, no spent budget, no protected area, no `DENY`), because the hard rules and the fail-safe
 * preamble short-circuit the chain before the threshold map runs and are covered by Properties 10
 * and 11.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  agentAuthorshipTypeArb,
  changeSetArb,
  componentResultsArb,
  driftConfigurationArb,
  intentContractArb,
  unitIntervalArb,
} from '../../test/arbitraries';
import { decide, mapScoreToAction, type DecisionInput } from './decisionEngine';
import type { PolicyMatch } from './policy';
import {
  actionRank,
  type AuthorshipType,
  type ChangeSet,
  type DriftConfiguration,
  type DriftScoreValue,
  type VerdictAction,
} from './types';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/* -------------------------------------------------------------------------- */
/* Scenarios                                                                  */
/* -------------------------------------------------------------------------- */

/** Which post-threshold rules are armed for one decision. */
interface Armed {
  readonly blast: boolean;
  readonly agent: boolean;
  readonly approval: boolean;
}

/** Everything a decision reads that is not one of the three armed rules. */
interface Scenario {
  readonly base: DecisionInput;
  readonly cfg: DriftConfiguration;
  readonly score: DriftScoreValue;
  readonly calibrationMode: boolean;
  /** How many teams to report when the blast floor is armed (at least the configured floor). */
  readonly blastTeams: number;
  /** The Change_Set when agent containment is armed: AGENT or MIXED, operator `UNRESOLVED`. */
  readonly unaccountableChange: ChangeSet;
  /** The Change_Set when it is not: HUMAN, or an agent change with an accountable operator. */
  readonly accountableChange: ChangeSet;
}

/** The three armed flags in every combination, `{}` first. */
const ALL_ARMED: readonly Armed[] = [false, true].flatMap((blast) =>
  [false, true].flatMap((agent) => [false, true].map((approval) => ({ blast, agent, approval }))),
);

const NONE_ARMED: Armed = { blast: false, agent: false, approval: false };

const REQUIRE_APPROVAL_MATCH: PolicyMatch = {
  ruleId: 'require-review',
  action: 'REQUIRE_APPROVAL',
  pattern: 'src/**',
  target: 'PATH',
  matchedValues: ['src/index.ts'],
};

/** A score anywhere in [0, 1], on either threshold exactly, or UNAVAILABLE (Req 10.5, 11.3). */
const scoreArb = (cfg: DriftConfiguration): fc.Arbitrary<DriftScoreValue> =>
  fc.oneof(
    unitIntervalArb(),
    fc.double({ min: 0, max: 1, noNaN: true }),
    fc.constantFrom<DriftScoreValue>(0, 1, cfg.askThreshold, cfg.blockThreshold),
    fc.constant<DriftScoreValue>('UNAVAILABLE'),
  );

/** An accountable change: HUMAN, or an agent change whose operator is a real account. */
const accountableChangeArb = (workItemKey: string): fc.Arbitrary<ChangeSet> =>
  fc.oneof(
    changeSetArb({ authorshipType: 'HUMAN', workItemKey }),
    agentAuthorshipTypeArb().chain((authorshipType: AuthorshipType) =>
      changeSetArb({ authorshipType, workItemKey, unresolvedOperator: false }),
    ),
  );

const unaccountableChangeArb = (workItemKey: string): fc.Arbitrary<ChangeSet> =>
  agentAuthorshipTypeArb().chain((authorshipType: AuthorshipType) =>
    changeSetArb({ authorshipType, workItemKey, unresolvedOperator: true }),
  );

const scenarioArb = (): fc.Arbitrary<Scenario> =>
  fc
    .tuple(driftConfigurationArb(), intentContractArb({ status: 'OK' }))
    .chain(([cfg, contract]) => {
      const workItemKey = contract.workItemKey;

      return fc
        .record({
          score: scoreArb(cfg),
          calibrationMode: fc.boolean(),
          blastTeams: fc.integer({ min: cfg.blastRadiusTeamFloor, max: cfg.blastRadiusTeamFloor + 5 }),
          components: componentResultsArb(),
          unaccountableChange: unaccountableChangeArb(workItemKey),
          accountableChange: accountableChangeArb(workItemKey),
          verdictId: fc.uuid(),
        })
        .map(
          ({
            score,
            calibrationMode,
            blastTeams,
            components,
            unaccountableChange,
            accountableChange,
            verdictId,
          }): Scenario => ({
            cfg,
            score,
            calibrationMode,
            blastTeams,
            unaccountableChange,
            accountableChange,
            base: {
              contract,
              changeSet: accountableChange,
              cfg,
              scoreResult: {
                driftScore: score,
                components,
                coverageProvider: 'EXCLUDED',
                coverageFallbackFloorApplied: false,
              },
              calibrationMode,
              verdictId,
              createdAt: '2026-03-01T09:00:00.000Z',
              surface: 'PANEL',
            },
          }),
        );
    });

/** The same scenario with exactly the named post-threshold rules armed. */
const withArmed = (scenario: Scenario, armed: Armed): DecisionInput => ({
  ...scenario.base,
  changeSet: armed.agent ? scenario.unaccountableChange : scenario.accountableChange,
  blastTeamCount: armed.blast ? scenario.blastTeams : 0,
  policyMatches: armed.approval ? [REQUIRE_APPROVAL_MATCH] : [],
});

const actionOf = (scenario: Scenario, armed: Armed): VerdictAction =>
  decide(withArmed(scenario, armed)).action;

const key = (armed: Armed): string =>
  `{blast:${armed.blast},agent:${armed.agent},approval:${armed.approval}}`;

/* -------------------------------------------------------------------------- */
/* The property                                                               */
/* -------------------------------------------------------------------------- */

describe('Property 12: Post-threshold monotonicity', () => {
  // Feature: intent-drift-guard, Property 12: Post-threshold monotonicity
  it('arming any post-threshold rule never loosens the verdict it receives', () => {
    fc.assert(
      fc.property(scenarioArb(), (scenario) => {
        // What every floor receives: the threshold map after the clamp, no floor armed.
        const received = actionOf(scenario, NONE_ARMED);

        for (const armed of ALL_ARMED) {
          const result = actionOf(scenario, armed);

          expect(
            actionRank(result),
            `${key(armed)} turned ${received} into ${result}`,
          ).toBeGreaterThanOrEqual(actionRank(received));
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 12: Post-threshold monotonicity
  it('arming one more rule on top of any armed set never loosens the verdict', () => {
    fc.assert(
      fc.property(scenarioArb(), (scenario) => {
        for (const armed of ALL_ARMED) {
          const before = actionOf(scenario, armed);

          for (const rule of ['blast', 'agent', 'approval'] as const) {
            if (armed[rule]) {
              continue;
            }

            const more: Armed = { ...armed, [rule]: true };
            const after = actionOf(scenario, more);

            expect(
              actionRank(after),
              `arming ${rule} on ${key(armed)} turned ${before} into ${after}`,
            ).toBeGreaterThanOrEqual(actionRank(before));
          }
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 12: Post-threshold monotonicity
  it('the final verdict is never looser than the threshold map, except by the clamp to ASK', () => {
    fc.assert(
      fc.property(scenarioArb(), (scenario) => {
        const { cfg, score, calibrationMode } = scenario;

        // An unavailable score is ASK (Req 11.3); otherwise the map answers (Req 10.5).
        const thresholdAction: VerdictAction =
          score === 'UNAVAILABLE' ? 'ASK' : mapScoreToAction(score, cfg);

        // The clamp is the one rule allowed to soften, and only a threshold-derived BLOCK, to ASK.
        const clamped = thresholdAction === 'BLOCK' && calibrationMode && score !== 'UNAVAILABLE';
        const floor: VerdictAction = clamped ? 'ASK' : thresholdAction;

        for (const armed of ALL_ARMED) {
          const result = actionOf(scenario, armed);

          expect(
            actionRank(result),
            `${key(armed)}: threshold ${thresholdAction}${clamped ? ' (clamped)' : ''}, got ${result}`,
          ).toBeGreaterThanOrEqual(actionRank(floor));
        }
      }),
      RUNS,
    );
  });
});
