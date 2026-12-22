/**
 * Sanity tests for the blast-radius resolver (Req 7.1, 7.3, 7.4).
 *
 * The service is pure assembly, so the tests are about the seams rather than about arithmetic.
 * A fake `TwgClient` stands in for the graph — nothing here touches the network — and the cases
 * pin the five readings that matter: both categories answering, one wall, two walls, a `PARTIAL`
 * read whose rows must survive its `POSSIBLY_OMITTED` entry, and a spent budget that degrades
 * instead of throwing.
 *
 * The last test wires the resolution into the real `createBlastRadiusComponent`, which is the
 * only way to prove the two halves still line up: the component consumes the shape this service
 * produces, excludes on two walls, and scores on one.
 *
 * What is deliberately *not* tested here: de-duplication, owning-team removal, and the saturating
 * curve. Those belong to `src/core/scoring/blast.ts` and are covered by its own tests.
 */
import { describe, expect, it, vi } from 'vitest';
import { defaultConfiguration } from '../core/config';
import { createDeadline, type Deadline } from '../core/deadline';
import {
  createBlastRadiusComponent,
  type ImpactedDependent,
  type ImpactedTeam,
} from '../core/scoring/blast';
import {
  isExcluded,
  type Actor,
  type ChangeSet,
  type CompletenessEntry,
  type DeclaredArea,
  type IntentContract,
  type OmissionReason,
} from '../core/types';
import type { TwgClassification, TwgClient } from '../adapters/twg/twgClient';
import {
  CHANGE_SET_AREA_SOURCE,
  MAX_OWNERSHIP_AREAS,
  UNANSWERED,
  createBlastResolver,
  deriveOwnershipAreas,
  workItemAriOf,
  type BlastResolverLogger,
} from './blastResolver';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const actor: Actor = { accountId: '5b10a2844c20165700ede21g', origin: 'HUMAN_UI' };

/** A deadline driven by a frozen clock: pure, and never flaky. */
const live = (budgetMs = 10_000): Deadline => createDeadline(0, budgetMs, () => 0);
/** A deadline whose budget is already gone. */
const spent = (): Deadline => createDeadline(0, 0, () => 0);

const WORK_ITEM_ARI = 'ari:cloud:jira:site::issue/10042';
const OWNING_TEAM = 'ari:cloud:identity::team/gateway';
const PAYMENTS_TEAM = 'ari:cloud:identity::team/payments';
const SEARCH_TEAM = 'ari:cloud:identity::team/search';

const contract = (
  overrides: Partial<Pick<IntentContract, 'intentSources' | 'owningTeamAri'>> = {},
): IntentContract => ({
  workItemKey: 'IDG-12',
  version: 3,
  contentHash: 'a'.repeat(64),
  status: 'OK',
  intentSources: [
    {
      ref: WORK_ITEM_ARI,
      category: 'WORK_ITEM',
      title: 'Add a per-tenant rate limit',
      retrievedAt: '2026-02-01T00:00:00.000Z',
    },
  ],
  acceptanceCriteria: [],
  declaredAreas: [{ kind: 'PATH_GLOB', value: 'src/gateway/**', sourceRef: WORK_ITEM_ARI }],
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
  ...overrides,
});

const changeSet = (changedPaths: string[] = ['src/gateway/limit.ts']): ChangeSet => ({
  changeSetHash: 'b'.repeat(64),
  workItemKey: 'IDG-12',
  changedPaths,
  diffSummary: 'add a per-tenant rate limit',
  commitMessages: ['feat(gateway): add a per-tenant rate limit'],
  authorAccountId: actor.accountId,
  authorshipType: 'HUMAN',
  agentOperator: null,
  source: 'PULL_REQUEST',
  prOrigin: 'DEV_INFO',
});

const team = (ari: string): ImpactedTeam => ({ ari, name: ari.split('/').at(-1) });
const dependent = (ari: string): ImpactedDependent => ({ ari, kind: 'WORK_ITEM' });

/* -------------------------------------------------------------------------- */
/* Fake graph reads                                                           */
/* -------------------------------------------------------------------------- */

/** A clean, complete read. Rows present means `FOUND`/`RETRIEVED`; none means `NOT_FOUND`/`EMPTY`. */
const complete = <T>(rows: T[]): TwgClassification<T> => ({
  outcome: rows.length > 0 ? 'FOUND' : 'NOT_FOUND',
  entry: rows.length > 0 ? { state: 'RETRIEVED', reason: null } : { state: 'EMPTY', reason: null },
  rows,
  pagesRead: 1,
  complete: true,
  failures: [],
});

/** Some pages read, the rest not: rows *and* a `POSSIBLY_OMITTED` entry. */
const partial = <T>(rows: T[]): TwgClassification<T> => ({
  outcome: 'PARTIAL',
  entry: { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' },
  rows,
  pagesRead: 1,
  complete: false,
  failures: [{ kind: 'RATE_LIMITED', status: 429, retryable: true }],
});

/** Nothing read at all: a scope switched off, a permission denial, or a transient wall. */
const wall = <T>(reason: NonNullable<OmissionReason>): TwgClassification<T> => ({
  outcome: reason === 'TRANSIENT_ERROR' ? 'ERROR' : 'UNAVAILABLE',
  entry: { state: 'POSSIBLY_OMITTED', reason },
  rows: [],
  pagesRead: 0,
  complete: false,
  failures: [
    {
      kind: reason === 'TRANSIENT_ERROR' ? 'TRANSIENT' : reason,
      retryable: reason === 'TRANSIENT_ERROR',
    },
  ],
});

type OwnershipRead = () => Promise<TwgClassification<ImpactedTeam>>;
type DependentsRead = () => Promise<TwgClassification<ImpactedDependent>>;

interface Fake {
  readonly client: TwgClient;
  readonly teamOwnership: ReturnType<typeof vi.fn>;
  readonly dependents: ReturnType<typeof vi.fn>;
  /** Areas sent on the last ownership read. */
  readonly areasSent: () => readonly DeclaredArea[];
}

const fakeTwg = (ownership: OwnershipRead, dependentsRead: DependentsRead): Fake => {
  const teamOwnership = vi.fn(
    (_areas: readonly DeclaredArea[], _actor: Actor, _deadline: Deadline) => ownership(),
  );
  const dependents = vi.fn((_ari: string, _actor: Actor, _deadline: Deadline) => dependentsRead());

  return {
    client: {
      runPersisted: () => Promise.reject(new Error('the resolver uses the typed reads only')),
      teamOwnership,
      dependents,
    },
    teamOwnership,
    dependents,
    areasSent: () => (teamOwnership.mock.calls.at(-1)?.[0] ?? []) as readonly DeclaredArea[],
  };
};

const silent: BlastResolverLogger = { debug: () => undefined, warn: () => undefined };

interface Captured {
  readonly logger: BlastResolverLogger;
  readonly lines: { level: 'debug' | 'warn'; message: string; payload: unknown }[];
}

const capturing = (): Captured => {
  const lines: Captured['lines'] = [];

  return {
    lines,
    logger: {
      debug: (message, payload) => lines.push({ level: 'debug', message, payload }),
      warn: (message, payload) => lines.push({ level: 'warn', message, payload }),
    },
  };
};

const omitted = (entry: CompletenessEntry, reason: NonNullable<OmissionReason>): boolean =>
  entry.state === 'POSSIBLY_OMITTED' && entry.reason === reason;

/* -------------------------------------------------------------------------- */
/* Deriving the question                                                      */
/* -------------------------------------------------------------------------- */

describe('deriveOwnershipAreas', () => {
  it('turns the changed paths into PATH_GLOB areas, order-independently', () => {
    const forward = deriveOwnershipAreas(changeSet(['src/b.ts', 'src/a.ts']));
    const reversed = deriveOwnershipAreas(changeSet(['src/a.ts', 'src/b.ts']));

    expect(forward.areas).toEqual([
      { kind: 'PATH_GLOB', value: 'src/a.ts', sourceRef: 'b'.repeat(64) },
      { kind: 'PATH_GLOB', value: 'src/b.ts', sourceRef: 'b'.repeat(64) },
    ]);
    expect(forward.areas).toEqual(reversed.areas);
    expect(forward.truncated).toBe(false);
  });

  it('caps the question and says so', () => {
    const paths = Array.from({ length: MAX_OWNERSHIP_AREAS + 5 }, (_, i) => `src/f${i}.ts`);
    const derived = deriveOwnershipAreas(changeSet(paths));

    expect(derived.areas).toHaveLength(MAX_OWNERSHIP_AREAS);
    expect(derived.truncated).toBe(true);
  });

  it('falls back to a constant source ref and tolerates a missing change set', () => {
    const { areas } = deriveOwnershipAreas({ ...changeSet(), changeSetHash: '' });

    expect(areas[0]?.sourceRef).toBe(CHANGE_SET_AREA_SOURCE);
    expect(deriveOwnershipAreas(null).areas).toEqual([]);
  });
});

describe('workItemAriOf', () => {
  it('reads the ARI off the WORK_ITEM intent source', () => {
    expect(workItemAriOf(contract())).toBe(WORK_ITEM_ARI);
  });

  it('returns null for a URL-only source, a non-work-item source, or no contract', () => {
    const url = contract({
      intentSources: [
        {
          ref: 'https://site.atlassian.net/browse/IDG-12',
          category: 'WORK_ITEM',
          title: 'IDG-12',
          retrievedAt: '2026-02-01T00:00:00.000Z',
        },
      ],
    });
    const epicOnly = contract({
      intentSources: [
        {
          ref: 'ari:cloud:jira:site::issue/99',
          category: 'PARENT_EPIC',
          title: 'Epic',
          retrievedAt: '2026-02-01T00:00:00.000Z',
        },
      ],
    });

    expect(workItemAriOf(url)).toBeNull();
    expect(workItemAriOf(epicOnly)).toBeNull();
    expect(workItemAriOf(null)).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Resolution                                                                 */
/* -------------------------------------------------------------------------- */

describe('createBlastResolver', () => {
  it('assembles both categories when the graph answers', async () => {
    const fake = fakeTwg(
      () => Promise.resolve(complete([team(PAYMENTS_TEAM), team(SEARCH_TEAM)])),
      () => Promise.resolve(complete([dependent('ari:cloud:jira:site::issue/7')])),
    );
    const resolver = createBlastResolver({ twg: fake.client, logger: silent });

    const resolution = await resolver.resolve(contract(), changeSet(), live(), actor);

    expect(resolution.ownership).toEqual({ state: 'RETRIEVED', reason: null });
    expect(resolution.dependencies).toEqual({ state: 'RETRIEVED', reason: null });
    expect(resolution.impactedTeams.map((t) => t.ari)).toEqual([PAYMENTS_TEAM, SEARCH_TEAM]);
    expect(resolution.dependents).toHaveLength(1);

    // Read as the requesting user, on the caller's deadline, over the changed areas.
    expect(fake.teamOwnership).toHaveBeenCalledTimes(1);
    expect(fake.teamOwnership.mock.calls[0]?.[1]).toBe(actor);
    expect(fake.areasSent()).toEqual([
      { kind: 'PATH_GLOB', value: 'src/gateway/limit.ts', sourceRef: 'b'.repeat(64) },
    ]);
    expect(fake.dependents).toHaveBeenCalledWith(WORK_ITEM_ARI, actor, expect.anything());
  });

  it('reports an EMPTY category as empty rather than omitted', async () => {
    const fake = fakeTwg(
      () => Promise.resolve(complete<ImpactedTeam>([])),
      () => Promise.resolve(complete<ImpactedDependent>([])),
    );
    const resolver = createBlastResolver({ twg: fake.client, logger: silent });

    const resolution = await resolver.resolve(contract(), changeSet(), live(), actor);

    expect(resolution.ownership).toEqual({ state: 'EMPTY', reason: null });
    expect(resolution.dependencies).toEqual({ state: 'EMPTY', reason: null });
  });

  it('keeps one category when the other is unavailable, with its own reason', async () => {
    const fake = fakeTwg(
      () => Promise.resolve(wall<ImpactedTeam>('MISSING_SCOPE')),
      () => Promise.resolve(complete([dependent('ari:cloud:jira:site::issue/7')])),
    );
    const resolver = createBlastResolver({ twg: fake.client, logger: silent });

    const resolution = await resolver.resolve(contract(), changeSet(), live(), actor);

    expect(omitted(resolution.ownership, 'MISSING_SCOPE')).toBe(true);
    expect(resolution.impactedTeams).toEqual([]);
    expect(resolution.dependencies).toEqual({ state: 'RETRIEVED', reason: null });
    expect(resolution.dependents).toHaveLength(1);
  });

  it('reports both categories omitted when the graph answers neither', async () => {
    const fake = fakeTwg(
      () => Promise.resolve(wall<ImpactedTeam>('NO_PERMISSION')),
      () => Promise.resolve(wall<ImpactedDependent>('TRANSIENT_ERROR')),
    );
    const resolver = createBlastResolver({ twg: fake.client, logger: silent });

    const resolution = await resolver.resolve(contract(), changeSet(), live(), actor);

    expect(omitted(resolution.ownership, 'NO_PERMISSION')).toBe(true);
    expect(omitted(resolution.dependencies, 'TRANSIENT_ERROR')).toBe(true);
    expect(resolution.impactedTeams).toEqual([]);
    expect(resolution.dependents).toEqual([]);
  });

  it('hands over the rows a PARTIAL read found, and still marks the category omitted', async () => {
    const fake = fakeTwg(
      () => Promise.resolve(partial([team(PAYMENTS_TEAM)])),
      () => Promise.resolve(partial([dependent('ari:cloud:jira:site::issue/7')])),
    );
    const resolver = createBlastResolver({ twg: fake.client, logger: silent });

    const resolution = await resolver.resolve(contract(), changeSet(), live(), actor);

    expect(resolution.impactedTeams.map((t) => t.ari)).toEqual([PAYMENTS_TEAM]);
    expect(resolution.dependents).toHaveLength(1);
    expect(omitted(resolution.ownership, 'TRANSIENT_ERROR')).toBe(true);
    expect(omitted(resolution.dependencies, 'TRANSIENT_ERROR')).toBe(true);
  });

  it('marks a truncated ownership question omitted while keeping what it found', async () => {
    const fake = fakeTwg(
      () => Promise.resolve(complete([team(PAYMENTS_TEAM)])),
      () => Promise.resolve(complete<ImpactedDependent>([])),
    );
    const resolver = createBlastResolver({ twg: fake.client, logger: silent }, { maxOwnershipAreas: 1 });

    const resolution = await resolver.resolve(
      contract(),
      changeSet(['src/a.ts', 'src/b.ts']),
      live(),
      actor,
    );

    expect(fake.areasSent()).toHaveLength(1);
    expect(resolution.impactedTeams.map((t) => t.ari)).toEqual([PAYMENTS_TEAM]);
    expect(omitted(resolution.ownership, 'TRANSIENT_ERROR')).toBe(true);
  });

  it('never reports a question it could not ask as EMPTY', async () => {
    const fake = fakeTwg(
      () => Promise.resolve(complete<ImpactedTeam>([])),
      () => Promise.resolve(complete<ImpactedDependent>([])),
    );
    const resolver = createBlastResolver({ twg: fake.client, logger: silent });

    // No file list, and no ARI to ask dependents of: neither category is answerable.
    const resolution = await resolver.resolve(
      contract({ intentSources: [] }),
      changeSet([]),
      live(),
      actor,
    );

    expect(resolution.ownership).toEqual(UNANSWERED);
    expect(resolution.dependencies).toEqual(UNANSWERED);
    expect(fake.teamOwnership).not.toHaveBeenCalled();
    expect(fake.dependents).not.toHaveBeenCalled();
  });

  it('degrades rather than throwing when the budget is already spent, and skips the graph', async () => {
    const fake = fakeTwg(
      () => Promise.resolve(complete([team(PAYMENTS_TEAM)])),
      () => Promise.resolve(complete([dependent('ari:cloud:jira:site::issue/7')])),
    );
    const resolver = createBlastResolver({ twg: fake.client, logger: silent });

    const resolution = await resolver.resolve(contract(), changeSet(), spent(), actor);

    expect(resolution.ownership).toEqual(UNANSWERED);
    expect(resolution.dependencies).toEqual(UNANSWERED);
    expect(resolution.impactedTeams).toEqual([]);
    expect(fake.teamOwnership).not.toHaveBeenCalled();
    expect(fake.dependents).not.toHaveBeenCalled();
  });

  it('degrades rather than throwing when a read rejects', async () => {
    const fake = fakeTwg(
      () => Promise.reject(new Error('socket hang up at https://user:pw@graph.internal')),
      () => Promise.resolve(complete([dependent('ari:cloud:jira:site::issue/7')])),
    );
    const captured = capturing();
    const resolver = createBlastResolver({ twg: fake.client, logger: captured.logger });

    const resolution = await resolver.resolve(contract(), changeSet(), live(), actor);

    expect(omitted(resolution.ownership, 'TRANSIENT_ERROR')).toBe(true);
    expect(resolution.dependents).toHaveLength(1);
    expect(JSON.stringify(captured.lines)).not.toContain('socket hang up');
  });

  it('logs categories only: counts and states, no ARIs, titles, or paths', async () => {
    const fake = fakeTwg(
      () => Promise.resolve(partial([team(PAYMENTS_TEAM)])),
      () => Promise.resolve(complete([dependent('ari:cloud:jira:site::issue/7')])),
    );
    const captured = capturing();
    const resolver = createBlastResolver({ twg: fake.client, logger: captured.logger });

    await resolver.resolve(contract(), changeSet(), live(), actor);

    const line = captured.lines.at(-1);

    expect(line?.level).toBe('warn');
    expect(line?.message).toBe('blast.resolve.incomplete');
    expect(line?.payload).toMatchObject({
      workItemKey: 'IDG-12',
      accountId: actor.accountId,
      areaCount: 1,
      areasTruncated: false,
      workItemAriKnown: true,
      ownership: { outcome: 'PARTIAL', state: 'POSSIBLY_OMITTED', rows: 1 },
      dependencies: { outcome: 'FOUND', state: 'RETRIEVED', rows: 1 },
    });

    const serialized = JSON.stringify(line?.payload);

    expect(serialized).not.toContain('ari:');
    expect(serialized).not.toContain('src/gateway');
  });
});

/* -------------------------------------------------------------------------- */
/* The seam: the real component over this resolver                            */
/* -------------------------------------------------------------------------- */

describe('the Blast_Radius component over this resolver', () => {
  const cfg = defaultConfiguration();

  it('scores the assembled resolution, dropping the contract own owning team', async () => {
    const fake = fakeTwg(
      () => Promise.resolve(complete([team(OWNING_TEAM), team(PAYMENTS_TEAM), team(PAYMENTS_TEAM)])),
      () => Promise.resolve(complete([dependent('ari:cloud:jira:site::issue/7')])),
    );
    const component = createBlastRadiusComponent(
      createBlastResolver({ twg: fake.client, logger: silent }),
    );

    const result = await component.score(contract(), changeSet(), cfg, live(), actor);

    expect(isExcluded(result.value)).toBe(false);
    expect(result.value).toBeGreaterThan(0);
    expect(result.detail).toMatchObject({ teamCount: 1, dependentCount: 1 });
  });

  it('scores on the one category that answered', async () => {
    const fake = fakeTwg(
      () => Promise.resolve(wall<ImpactedTeam>('MISSING_SCOPE')),
      () => Promise.resolve(complete([dependent('ari:cloud:jira:site::issue/7')])),
    );
    const component = createBlastRadiusComponent(
      createBlastResolver({ twg: fake.client, logger: silent }),
    );

    const result = await component.score(contract(), changeSet(), cfg, live(), actor);

    expect(isExcluded(result.value)).toBe(false);
    expect(result.detail).toMatchObject({
      teamCount: 0,
      dependentCount: 1,
      ownership: { state: 'POSSIBLY_OMITTED', reason: 'MISSING_SCOPE' },
    });
  });

  it('excludes with BLAST_RADIUS_UNAVAILABLE when neither category answered', async () => {
    const fake = fakeTwg(
      () => Promise.resolve(wall<ImpactedTeam>('NO_PERMISSION')),
      () => Promise.resolve(wall<ImpactedDependent>('TRANSIENT_ERROR')),
    );
    const component = createBlastRadiusComponent(
      createBlastResolver({ twg: fake.client, logger: silent }),
    );

    const result = await component.score(contract(), changeSet(), cfg, live(), actor);

    expect(isExcluded(result.value)).toBe(true);
    expect(result.reason).toBe('BLAST_RADIUS_UNAVAILABLE');
  });

  it('excludes when the change exposed no paths and no Work_Item ARI was known', async () => {
    const fake = fakeTwg(
      () => Promise.resolve(complete<ImpactedTeam>([])),
      () => Promise.resolve(complete<ImpactedDependent>([])),
    );
    const component = createBlastRadiusComponent(
      createBlastResolver({ twg: fake.client, logger: silent }),
    );

    const result = await component.score(
      contract({ intentSources: [] }),
      changeSet([]),
      cfg,
      live(),
      actor,
    );

    expect(isExcluded(result.value)).toBe(true);
    expect(result.reason).toBe('BLAST_RADIUS_UNAVAILABLE');
  });
});
