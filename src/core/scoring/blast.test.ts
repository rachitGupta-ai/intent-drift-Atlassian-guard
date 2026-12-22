/**
 * Sanity tests for the Blast_Radius component and its score (Req 7.1–7.5).
 *
 * Two layers. `blastScore` is checked as arithmetic: 0 at the origin, monotone in each count,
 * saturating towards 1, never outside [0, 1]. The component is checked as a boundary: what it
 * does with the contract's own owning team, repeated ARIs, a resolver that cannot see ownership,
 * a resolver that throws, and a deadline that is already spent.
 *
 * The universal monotonicity statement over arbitrary impacted-team supersets belongs to the
 * property test for Req 7.5 (Property 6); the worked examples here pin the individual rules that
 * property cannot name.
 */

import { describe, expect, it, vi } from 'vitest';

import { defaultConfiguration } from '../config';
import { createDeadline, type Deadline } from '../deadline';
import { EXCLUDED, isExcluded, type Actor, type ChangeSet, type IntentContract } from '../types';
import {
  blastScore,
  createBlastRadiusComponent,
  type BlastRadiusDetail,
  type BlastRadiusResolution,
  type BlastResolver,
  type ImpactedDependent,
  type ImpactedTeam,
} from './blast';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const cfg = defaultConfiguration();
const { teamK, depK } = cfg.blastRadiusSaturation;

const OWNING_TEAM = 'ari:cloud:identity::team/owning-team';
const PAYMENTS_TEAM = 'ari:cloud:identity::team/payments';
const GATEWAY_TEAM = 'ari:cloud:identity::team/gateway';

const actor: Actor = { accountId: '5b10a2844c20165700ede21g', origin: 'HUMAN_UI' };

/** An active deadline driven by a frozen clock: pure, and never flaky. */
const live = (budgetMs = 10_000): Deadline => createDeadline(0, budgetMs, () => 0);

/** A deadline whose budget is already gone. */
const spent = (): Deadline => createDeadline(0, 0, () => 0);

const contract = (owningTeamAri?: string): IntentContract => ({
  workItemKey: 'IDG-12',
  version: 3,
  contentHash: 'a'.repeat(64),
  status: 'OK',
  intentSources: [],
  acceptanceCriteria: [],
  declaredAreas: [],
  owningTeamAri,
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
});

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

const team = (ari: string, name?: string): ImpactedTeam => (name == null ? { ari } : { ari, name });

const dependent = (ari: string, kind: ImpactedDependent['kind'] = 'WORK_ITEM'): ImpactedDependent => ({
  ari,
  kind,
});

const resolution = (overrides: Partial<BlastRadiusResolution> = {}): BlastRadiusResolution => ({
  impactedTeams: [],
  dependents: [],
  ownership: { state: 'RETRIEVED', reason: null },
  dependencies: { state: 'RETRIEVED', reason: null },
  ...overrides,
});

/** A resolver that always returns the same resolution. */
const stubResolver = (value: BlastRadiusResolution): BlastResolver => ({
  resolve: () => Promise.resolve(value),
});

/** Scores one resolution against a contract, and returns the result. */
const scoreWith = async (
  value: BlastRadiusResolution,
  owningTeamAri: string = OWNING_TEAM,
  deadline: Deadline = live(),
) =>
  createBlastRadiusComponent(stubResolver(value)).score(
    contract(owningTeamAri),
    changeSet,
    cfg,
    deadline,
    actor,
  );

/** The component's evidence, narrowed. */
const detailOf = (value: unknown): BlastRadiusDetail => value as BlastRadiusDetail;

/* -------------------------------------------------------------------------- */
/* blastScore: the saturating curve (Req 7.2, 7.5)                           */
/* -------------------------------------------------------------------------- */

describe('blastScore', () => {
  it('is 0 exactly when nothing outside the owning team is touched', () => {
    expect(blastScore(0, 0, cfg.blastRadiusSaturation)).toBe(0);
    expect(blastScore(1, 0, cfg.blastRadiusSaturation)).toBeGreaterThan(0);
    expect(blastScore(0, 1, cfg.blastRadiusSaturation)).toBeGreaterThan(0);
  });

  it('matches 1 - exp(-(t/teamK + d/depK)) at the configured constants', () => {
    expect(blastScore(1, 0, cfg.blastRadiusSaturation)).toBeCloseTo(1 - Math.exp(-1 / teamK), 12);
    expect(blastScore(0, 2, cfg.blastRadiusSaturation)).toBeCloseTo(1 - Math.exp(-2 / depK), 12);
    expect(blastScore(2, 3, cfg.blastRadiusSaturation)).toBeCloseTo(
      1 - Math.exp(-(2 / teamK + 3 / depK)),
      12,
    );
  });

  it('never decreases as the impacted-team count grows', () => {
    for (const deps of [0, 1, 7]) {
      for (let teams = 0; teams < 40; teams += 1) {
        expect(blastScore(teams + 1, deps, cfg.blastRadiusSaturation)).toBeGreaterThanOrEqual(
          blastScore(teams, deps, cfg.blastRadiusSaturation),
        );
      }
    }
  });

  it('never decreases as the dependent count grows', () => {
    for (const teams of [0, 1, 7]) {
      for (let deps = 0; deps < 40; deps += 1) {
        expect(blastScore(teams, deps + 1, cfg.blastRadiusSaturation)).toBeGreaterThanOrEqual(
          blastScore(teams, deps, cfg.blastRadiusSaturation),
        );
      }
    }
  });

  it('saturates: large counts approach 1 without exceeding it, and gains shrink', () => {
    expect(blastScore(100, 100, cfg.blastRadiusSaturation)).toBeGreaterThan(0.999);
    expect(blastScore(100, 100, cfg.blastRadiusSaturation)).toBeLessThanOrEqual(1);
    expect(blastScore(10_000, 10_000, cfg.blastRadiusSaturation)).toBe(1);
    expect(blastScore(Number.POSITIVE_INFINITY, 0, cfg.blastRadiusSaturation)).toBe(1);

    const firstStep = blastScore(1, 0, cfg.blastRadiusSaturation) - blastScore(0, 0, cfg.blastRadiusSaturation);
    const tenthStep = blastScore(10, 0, cfg.blastRadiusSaturation) - blastScore(9, 0, cfg.blastRadiusSaturation);

    expect(tenthStep).toBeLessThan(firstStep);
  });

  it('stays inside [0, 1] across counts and saturation constants', () => {
    for (const saturation of [
      { teamK: 1, depK: 1 },
      { teamK: 0.25, depK: 0.5 },
      { teamK: 10, depK: 20 },
      cfg.blastRadiusSaturation,
    ]) {
      for (const teams of [0, 1, 3, 25, 500]) {
        for (const deps of [0, 1, 3, 25, 500]) {
          const score = blastScore(teams, deps, saturation);

          expect(score).toBeGreaterThanOrEqual(0);
          expect(score).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it('is deterministic: the same counts and constants give the same score', () => {
    expect(blastScore(4, 6, cfg.blastRadiusSaturation)).toBe(blastScore(4, 6, cfg.blastRadiusSaturation));
  });

  it('stays bounded on unusable counts and constants instead of returning NaN', () => {
    // Unusable counts read as nothing found; an unusable constant saturates a non-zero count.
    expect(blastScore(Number.NaN, Number.NaN, cfg.blastRadiusSaturation)).toBe(0);
    expect(blastScore(-5, -5, cfg.blastRadiusSaturation)).toBe(0);
    expect(blastScore(0, 0, { teamK: 0, depK: 0 })).toBe(0);
    expect(blastScore(1, 0, { teamK: 0, depK: 5 })).toBe(1);
    expect(blastScore(2, 2, undefined as never)).toBe(1);
  });

  it('counts whole entities: a fractional count floors', () => {
    expect(blastScore(2.9, 0, cfg.blastRadiusSaturation)).toBe(blastScore(2, 0, cfg.blastRadiusSaturation));
  });
});

/* -------------------------------------------------------------------------- */
/* The component: scoring path (Req 7.1, 7.2, 7.3)                           */
/* -------------------------------------------------------------------------- */

describe('BlastRadiusComponent', () => {
  it('occupies the blast slot of the scorer', () => {
    expect(createBlastRadiusComponent(stubResolver(resolution())).key).toBe('blast');
  });

  it('scores 0 when ownership and dependencies both answered with nothing', async () => {
    const result = await scoreWith(
      resolution({
        ownership: { state: 'EMPTY', reason: null },
        dependencies: { state: 'EMPTY', reason: null },
      }),
    );

    expect(result.value).toBe(0);
    expect(result.reason).toBeUndefined();

    const detail = detailOf(result.detail);

    expect(detail.teamCount).toBe(0);
    expect(detail.dependentCount).toBe(0);
    expect(detail.impactedTeams).toEqual([]);
    expect(detail.dependents).toEqual([]);
  });

  it('scores from the resolved counts and returns the teams and dependents with ARIs', async () => {
    const result = await scoreWith(
      resolution({
        impactedTeams: [team(PAYMENTS_TEAM, 'Payments'), team(GATEWAY_TEAM)],
        dependents: [dependent('ari:cloud:jira::issue/9001'), dependent('ari:cloud:compass::service/checkout', 'SERVICE')],
      }),
    );

    expect(result.value).toBeCloseTo(blastScore(2, 2, cfg.blastRadiusSaturation), 12);

    const detail = detailOf(result.detail);

    expect(detail.teamCount).toBe(2);
    expect(detail.dependentCount).toBe(2);
    expect(detail.impactedTeams).toEqual([team(GATEWAY_TEAM), team(PAYMENTS_TEAM, 'Payments')]);
    expect(detail.dependents).toEqual([
      dependent('ari:cloud:compass::service/checkout', 'SERVICE'),
      dependent('ari:cloud:jira::issue/9001'),
    ]);
  });

  it('excludes the contract owning team: changes inside your own area have no cross-team reach', async () => {
    const result = await scoreWith(
      resolution({ impactedTeams: [team(OWNING_TEAM), team(PAYMENTS_TEAM)] }),
    );

    expect(detailOf(result.detail).impactedTeams).toEqual([team(PAYMENTS_TEAM)]);
    expect(result.value).toBeCloseTo(blastScore(1, 0, cfg.blastRadiusSaturation), 12);
  });

  it('counts a team once however many times the graph listed it', async () => {
    const result = await scoreWith(
      resolution({
        impactedTeams: [team(PAYMENTS_TEAM), team(PAYMENTS_TEAM, 'Payments'), team(` ${PAYMENTS_TEAM} `)],
        dependents: [dependent('ari:cloud:jira::issue/1'), dependent('ari:cloud:jira::issue/1', 'SERVICE')],
      }),
    );

    expect(detailOf(result.detail).teamCount).toBe(1);
    expect(detailOf(result.detail).dependentCount).toBe(1);
  });

  it('is order-independent: page order cannot change the score or the evidence', async () => {
    const teams = [team(PAYMENTS_TEAM), team(GATEWAY_TEAM), team('ari:cloud:identity::team/billing')];

    const forwards = await scoreWith(resolution({ impactedTeams: teams }));
    const backwards = await scoreWith(resolution({ impactedTeams: [...teams].reverse() }));

    expect(backwards.value).toBe(forwards.value);
    expect(detailOf(backwards.detail).impactedTeams).toEqual(detailOf(forwards.detail).impactedTeams);
  });

  it('never scores a superset of impacted teams below its subset (Req 7.5)', async () => {
    const subset = await scoreWith(resolution({ impactedTeams: [team(PAYMENTS_TEAM)] }));
    const superset = await scoreWith(
      resolution({
        impactedTeams: [team(PAYMENTS_TEAM), team(GATEWAY_TEAM)],
        dependents: [dependent('ari:cloud:jira::issue/1')],
      }),
    );

    expect(superset.value as number).toBeGreaterThanOrEqual(subset.value as number);
  });

  it('scores on what it can see when only one category was omitted', async () => {
    const result = await scoreWith(
      resolution({
        dependents: [dependent('ari:cloud:jira::issue/1'), dependent('ari:cloud:jira::issue/2')],
        ownership: { state: 'POSSIBLY_OMITTED', reason: 'MISSING_SCOPE' },
        dependencies: { state: 'RETRIEVED', reason: null },
      }),
    );

    expect(result.value).toBeCloseTo(blastScore(0, 2, cfg.blastRadiusSaturation), 12);
    expect(detailOf(result.detail).ownership).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'MISSING_SCOPE',
    });
  });

  /* ------------------------------------------------------------------------ */
  /* The component: missing graph data (Req 7.4)                              */
  /* ------------------------------------------------------------------------ */

  it.each([
    ['MISSING_SCOPE', 'NO_PERMISSION'],
    ['NO_PERMISSION', 'TRANSIENT_ERROR'],
    ['TRANSIENT_ERROR', 'MISSING_SCOPE'],
  ] as const)(
    'excludes with BLAST_RADIUS_UNAVAILABLE when ownership (%s) and dependencies (%s) were both omitted',
    async (ownershipReason, dependencyReason) => {
      const result = await scoreWith(
        resolution({
          impactedTeams: [team(PAYMENTS_TEAM)],
          ownership: { state: 'POSSIBLY_OMITTED', reason: ownershipReason },
          dependencies: { state: 'POSSIBLY_OMITTED', reason: dependencyReason },
        }),
      );

      expect(isExcluded(result.value)).toBe(true);
      expect(result.value).toBe(EXCLUDED);
      expect(result.reason).toBe('BLAST_RADIUS_UNAVAILABLE');

      const detail = detailOf(result.detail);

      expect(detail.teamCount).toBe(0);
      expect(detail.ownership.reason).toBe(ownershipReason);
      expect(detail.dependencies.reason).toBe(dependencyReason);
    },
  );

  it('excludes when the resolver throws, without leaking the error', async () => {
    const resolver: BlastResolver = {
      resolve: () => Promise.reject(new Error('TWG 429 for https://example.atlassian.net')),
    };

    const result = await createBlastRadiusComponent(resolver).score(
      contract(OWNING_TEAM),
      changeSet,
      cfg,
      live(),
      actor,
    );

    expect(result.value).toBe(EXCLUDED);
    expect(result.reason).toBe('BLAST_RADIUS_UNAVAILABLE');
    expect(JSON.stringify(result.detail)).not.toContain('example.atlassian.net');
    expect(detailOf(result.detail).ownership).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'TRANSIENT_ERROR',
    });
  });

  it('excludes without calling the resolver once the budget is spent', async () => {
    const resolve = vi.fn(() => Promise.resolve(resolution()));

    const result = await createBlastRadiusComponent({ resolve }).score(
      contract(OWNING_TEAM),
      changeSet,
      cfg,
      spent(),
      actor,
    );

    expect(resolve).not.toHaveBeenCalled();
    expect(result.value).toBe(EXCLUDED);
    expect(result.reason).toBe('BLAST_RADIUS_UNAVAILABLE');
  });

  it('treats an unrecognizable resolution as unavailable rather than throwing', async () => {
    const malformed = await scoreWith({
      impactedTeams: undefined,
      dependents: null,
      ownership: { state: 'MAYBE' as never, reason: null },
      dependencies: undefined,
    } as unknown as BlastRadiusResolution);

    expect(malformed.value).toBe(EXCLUDED);
    expect(malformed.reason).toBe('BLAST_RADIUS_UNAVAILABLE');

    const missingLists = await scoreWith({
      ownership: { state: 'RETRIEVED', reason: null },
      dependencies: { state: 'RETRIEVED', reason: null },
    } as unknown as BlastRadiusResolution);

    expect(missingLists.value).toBe(0);
  });

  it('drops entities the graph could not identify', async () => {
    const result = await scoreWith(
      resolution({
        impactedTeams: [team('   '), team(PAYMENTS_TEAM), { name: 'Nameless' } as ImpactedTeam],
        dependents: [{ kind: 'SERVICE' } as ImpactedDependent],
      }),
    );

    expect(detailOf(result.detail).teamCount).toBe(1);
    expect(detailOf(result.detail).dependentCount).toBe(0);
  });

  it('counts every team when the contract records no owning team', async () => {
    const teamless = contract();
    const resolved = resolution({ impactedTeams: [team(OWNING_TEAM), team(PAYMENTS_TEAM)] });

    const result = await createBlastRadiusComponent(stubResolver(resolved)).score(
      teamless,
      changeSet,
      cfg,
      live(),
      actor,
    );

    expect(teamless.owningTeamAri).toBeUndefined();
    expect(detailOf(result.detail).teamCount).toBe(2);
  });

  it('passes the deadline and actor through to the resolver', async () => {
    const deadline = live(5_000);
    const resolve = vi.fn(() => Promise.resolve(resolution()));

    await createBlastRadiusComponent({ resolve }).score(
      contract(OWNING_TEAM),
      changeSet,
      cfg,
      deadline,
      actor,
    );

    expect(resolve).toHaveBeenCalledWith(contract(OWNING_TEAM), changeSet, deadline, actor);
  });
});
