/**
 * Property 6: Blast radius monotonicity (Req 7.5).
 *
 * Design statement: *for any* pair of Change_Sets where one's impacted-team set is a superset of
 * the other's (with dependents held equal or also superset), the Blast_Radius score of the
 * superset is ≥ that of the subset.
 *
 * Checked at two levels, because Req 7.5 is a statement about the *component*, and the component
 * is more than the curve:
 *
 * - `blastScore` — the arithmetic. Adding teams or dependents to the counts never lowers the
 *   score, whatever positive saturation constants are configured, and the score stays in [0, 1].
 * - `createBlastRadiusComponent` — the boundary. A resolver returning a superset of another's
 *   teams and dependents (padded with repeated ARIs, and with the contract's own owning team
 *   thrown in, which the component must drop) produces a score no lower than the subset's,
 *   inside [0, 1], and with counts that grow in step with the evidence.
 *
 * Worked examples for the individual rules (owning-team exclusion, de-duplication, exclusion on
 * unavailable categories) are in `blast.test.ts`.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { createDeadline } from '../deadline';
import {
  type Actor,
  type ChangeSet,
  type CompletenessEntry,
  type DriftConfiguration,
  type IntentContract,
  isExcluded,
} from '../types';
import { defaultConfiguration } from '../config';
import { driftConfigurationArb } from '../../../test/arbitraries';
import {
  blastScore,
  createBlastRadiusComponent,
  type BlastRadiusDetail,
  type BlastRadiusResolution,
  type ImpactedDependent,
  type ImpactedTeam,
} from './blast';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const OWNING_TEAM = 'ari:cloud:identity::team/owning';

const actor: Actor = { accountId: '5b10a2844c20165700ede21g', origin: 'HUMAN_UI' };

const changeSet: ChangeSet = {
  changeSetHash: 'b'.repeat(64),
  workItemKey: 'IDG-12',
  changedPaths: ['src/gateway/limit.ts'],
  diffSummary: 'add a per-tenant rate limit',
  commitMessages: ['feat(gateway): add a per-tenant rate limit'],
  authorAccountId: actor.accountId,
  authorshipType: 'HUMAN',
  agentOperator: null,
  source: 'PULL_REQUEST',
  prOrigin: 'DEV_INFO',
};

const contract: IntentContract = {
  workItemKey: 'IDG-12',
  version: 1,
  contentHash: 'a'.repeat(64),
  status: 'OK',
  intentSources: [],
  acceptanceCriteria: [],
  declaredAreas: [],
  owningTeamAri: OWNING_TEAM,
  dependencies: [],
  goals: [],
  priorDecisionRecordIds: [],
  contextCompleteness: {
    categories: {
      WORK_ITEM: { state: 'RETRIEVED', reason: null },
      PARENT_EPIC: { state: 'EMPTY', reason: null },
      CONFLUENCE_PAGES: { state: 'EMPTY', reason: null },
      LINKED_WORK_ITEMS: { state: 'EMPTY', reason: null },
      GOALS: { state: 'EMPTY', reason: null },
      TEAM_OWNERSHIP: { state: 'RETRIEVED', reason: null },
      DEPENDENCIES: { state: 'RETRIEVED', reason: null },
    },
    partial: false,
  },
  assembledAt: '2026-02-01T00:00:00.000Z',
};

const withSaturation = (
  base: DriftConfiguration,
  saturation: DriftConfiguration['blastRadiusSaturation'],
): DriftConfiguration => ({ ...base, blastRadiusSaturation: saturation });

/* -------------------------------------------------------------------------- */
/* Generation                                                                 */
/* -------------------------------------------------------------------------- */

/** A count in the range a real graph produces, plus the zero corner. */
const countArb = (): fc.Arbitrary<number> => fc.integer({ min: 0, max: 60 });

/** Positive, finite saturation constants — everything `validateConfiguration` admits (Req 9.2). */
const saturationArb = (): fc.Arbitrary<DriftConfiguration['blastRadiusSaturation']> =>
  fc.record({
    teamK: fc.double({ min: 0.1, max: 50, noNaN: true }),
    depK: fc.double({ min: 0.1, max: 50, noNaN: true }),
  });

/** Distinct team ARIs, none of them the contract's owning team. */
const teamPoolArb = (): fc.Arbitrary<ImpactedTeam[]> =>
  fc
    .uniqueArray(fc.integer({ min: 0, max: 40 }), { maxLength: 12 })
    .map((ids) => ids.map((id) => ({ ari: `ari:cloud:identity::team/t-${id}` })));

/** Distinct dependent ARIs of either kind. */
const dependentPoolArb = (): fc.Arbitrary<ImpactedDependent[]> =>
  fc
    .uniqueArray(fc.integer({ min: 0, max: 40 }), { maxLength: 12 })
    .chain((ids) =>
      fc
        .array(fc.constantFrom<ImpactedDependent['kind']>('WORK_ITEM', 'SERVICE'), {
          minLength: ids.length,
          maxLength: ids.length,
        })
        .map((kinds) =>
          ids.map((id, index) => ({ ari: `ari:cloud:jira::item/d-${id}`, kind: kinds[index]! })),
        ),
    );

/**
 * A completeness pair in which at least one side answered, so the component scores rather than
 * excludes. Monotonicity is a statement about scored results; the exclusion rule is Req 7.4.
 */
const completenessArb = (): fc.Arbitrary<{
  ownership: CompletenessEntry;
  dependencies: CompletenessEntry;
}> => {
  const answered = fc.constantFrom<CompletenessEntry>(
    { state: 'RETRIEVED', reason: null },
    { state: 'EMPTY', reason: null },
  );
  const omitted = fc.constant<CompletenessEntry>({
    state: 'POSSIBLY_OMITTED',
    reason: 'TRANSIENT_ERROR',
  });

  return fc.oneof(
    fc.record({ ownership: answered, dependencies: answered }),
    fc.record({ ownership: answered, dependencies: omitted }),
    fc.record({ ownership: omitted, dependencies: answered }),
  );
};

/**
 * Two raw resolutions where `larger` ⊇ `smaller` in teams and in dependents. The larger one is
 * shuffled, padded with repeated ARIs, and may name the owning team — noise the component must
 * see through, none of which may lower the score.
 */
const nestedResolutionsArb = (): fc.Arbitrary<{
  smaller: BlastRadiusResolution;
  larger: BlastRadiusResolution;
}> =>
  fc
    .tuple(teamPoolArb(), dependentPoolArb(), completenessArb())
    .chain(([teams, dependents, completeness]) =>
      fc
        .record({
          keptTeams: fc.subarray(teams),
          keptDependents: fc.subarray(dependents),
          teamNoise: fc.array(fc.constantFrom(...teams, { ari: OWNING_TEAM }), { maxLength: 6 }),
          dependentNoise: fc.array(
            dependents.length === 0
              ? fc.constant<ImpactedDependent | undefined>(undefined)
              : fc.constantFrom<ImpactedDependent | undefined>(...dependents),
            { maxLength: 6 },
          ),
          owningInSmaller: fc.boolean(),
        })
        .chain((picked) =>
          fc
            .tuple(
              fc.shuffledSubarray([...teams, ...picked.teamNoise], {
                minLength: teams.length + picked.teamNoise.length,
              }),
              fc.shuffledSubarray([...dependents, ...picked.dependentNoise.filter(isDefined)], {
                minLength: dependents.length + picked.dependentNoise.filter(isDefined).length,
              }),
            )
            .map(([largerTeams, largerDependents]) => ({
              smaller: {
                impactedTeams: picked.owningInSmaller
                  ? [...picked.keptTeams, { ari: OWNING_TEAM }]
                  : picked.keptTeams,
                dependents: picked.keptDependents,
                ...completeness,
              },
              larger: {
                impactedTeams: largerTeams,
                dependents: largerDependents,
                ...completeness,
              },
            })),
        ),
    );

const isDefined = <T>(value: T | undefined): value is T => value !== undefined;

const scoreResolution = async (resolution: BlastRadiusResolution, cfg: DriftConfiguration) =>
  createBlastRadiusComponent({ resolve: () => Promise.resolve(resolution) }).score(
    contract,
    changeSet,
    cfg,
    createDeadline(0, 10_000, () => 0),
    actor,
  );

/* -------------------------------------------------------------------------- */
/* Property 6                                                                 */
/* -------------------------------------------------------------------------- */

// Feature: intent-drift-guard, Property 6: Blast radius monotonicity
describe('Property 6: Blast radius monotonicity', () => {
  it('blastScore never decreases when teams or dependents are added, and stays in [0, 1] (Req 7.5)', () => {
    fc.assert(
      fc.property(
        countArb(),
        countArb(),
        countArb(),
        countArb(),
        saturationArb(),
        (teams, dependents, extraTeams, extraDependents, saturation) => {
          const subset = blastScore(teams, dependents, saturation);
          const superset = blastScore(teams + extraTeams, dependents + extraDependents, saturation);

          expect(superset).toBeGreaterThanOrEqual(subset);

          for (const score of [subset, superset]) {
            expect(Number.isFinite(score)).toBe(true);
            expect(score).toBeGreaterThanOrEqual(0);
            expect(score).toBeLessThanOrEqual(1);
          }
        },
      ),
      RUNS,
    );
  });

  it('blastScore is monotone under every configuration the generators admit (Req 7.5, 9.2)', () => {
    fc.assert(
      fc.property(
        driftConfigurationArb(),
        countArb(),
        countArb(),
        countArb(),
        countArb(),
        (cfg, teams, dependents, extraTeams, extraDependents) => {
          const { blastRadiusSaturation: saturation } = cfg;

          expect(blastScore(teams + extraTeams, dependents + extraDependents, saturation)).toBeGreaterThanOrEqual(
            blastScore(teams, dependents, saturation),
          );
        },
      ),
      RUNS,
    );
  });

  it('a superset of impacted teams and dependents scores at least as high as the subset (Req 7.5)', async () => {
    await fc.assert(
      fc.asyncProperty(nestedResolutionsArb(), saturationArb(), async ({ smaller, larger }, saturation) => {
        const cfg = withSaturation(defaultConfiguration(), saturation);

        const subsetResult = await scoreResolution(smaller, cfg);
        const supersetResult = await scoreResolution(larger, cfg);

        expect(isExcluded(subsetResult.value)).toBe(false);
        expect(isExcluded(supersetResult.value)).toBe(false);

        const subsetScore = subsetResult.value as number;
        const supersetScore = supersetResult.value as number;

        expect(supersetScore).toBeGreaterThanOrEqual(subsetScore);

        for (const score of [subsetScore, supersetScore]) {
          expect(Number.isFinite(score)).toBe(true);
          expect(score).toBeGreaterThanOrEqual(0);
          expect(score).toBeLessThanOrEqual(1);
        }

        // The evidence moves in step with the score: a superset never reports fewer entities.
        const subsetDetail = subsetResult.detail as BlastRadiusDetail;
        const supersetDetail = supersetResult.detail as BlastRadiusDetail;

        expect(supersetDetail.teamCount).toBeGreaterThanOrEqual(subsetDetail.teamCount);
        expect(supersetDetail.dependentCount).toBeGreaterThanOrEqual(subsetDetail.dependentCount);
      }),
      RUNS,
    );
  });

  it('holding dependents equal, adding teams alone never lowers the score (Req 7.5)', async () => {
    await fc.assert(
      fc.asyncProperty(nestedResolutionsArb(), async ({ smaller, larger }) => {
        const cfg = defaultConfiguration();
        const sameDependents = { ...larger, dependents: smaller.dependents };

        const subsetResult = await scoreResolution(smaller, cfg);
        const supersetResult = await scoreResolution(sameDependents, cfg);

        expect(supersetResult.value as number).toBeGreaterThanOrEqual(subsetResult.value as number);
      }),
      RUNS,
    );
  });
});
