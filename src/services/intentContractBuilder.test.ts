/**
 * Tests for Intent_Contract source retrieval and assembly (task 16.1; Req 1.1–1.7, 3.1–3.3), and
 * for the versioning, caching, and mutation-guard half that composes it (task 16.2; Req 2.1–2.5,
 * 15.4, 15.6) — see the second half of this file.
 *
 * Every adapter is a hand-written fake injected through the service's ports: a Jira reader backed
 * by a fixture map, a Confluence reader returning a prepared `readIntentPages` result, a Teamwork
 * Graph reader returning prepared classifications, and a Decision_Record reader returning a list.
 * Nothing here contacts a platform, and the fakes are asserted on directly — which work items were
 * fetched, and in what shape the results were folded.
 *
 * The question under test throughout is whether a *failure* and an *absence* stay distinguishable
 * (Req 3.2, 3.3): a refused Confluence body, a transient Jira fault, and a truncated fan-out all
 * have to leave `POSSIBLY_OMITTED` behind, while a work item that genuinely links nothing leaves
 * `EMPTY`. The Jira fixtures mirror what `createJiraClient` returns, including the `intentSources`
 * it builds, so the `sourceRef` linkage the extractor produces is checked against real refs.
 */

import { describe, expect, it } from 'vitest';

import { defaultConfiguration } from '../core/config';
import { contentHash, serializeContract } from '../core/contractHash';
import { nextVersion } from '../core/contractVersion';
import { createDeadline, type Deadline } from '../core/deadline';
import {
  COMPLETENESS_CATEGORIES,
  type AccountId,
  type Actor,
  type ActorOrigin,
  type CompletenessEntry,
  type DecisionRecord,
  type IntentContract,
  type IntentSource,
} from '../core/types';
import type { ImpactedDependent, ImpactedTeam } from '../core/scoring/blast';
import type {
  JiraFailureKind,
  JiraIssueLink,
  JiraResult,
  JiraWorkItem,
} from '../adapters/jira/jiraClient';
import type {
  ConfluenceIntentPage,
  ConfluenceIntentPagesRead,
  ConfluenceOmitted,
  ConfluencePageSummary,
  ConfluenceResult,
} from '../adapters/confluence/confluenceClient';
import type { TwgClassification } from '../adapters/twg/twgClient';
import {
  markerDigest,
  type ContractSourceMarkers,
  type StoredContract,
} from '../adapters/storage/contractRepository';
import { KvsRepositoryError } from '../adapters/storage/kvsRepository';
import type { AgentMutationRecordInput } from './auditStore';

import {
  AgentMutationRejectedError,
  ContractAccessDeniedError,
  DEFAULT_ASSEMBLY_LIMITS,
  UNVERSIONED,
  createIntentContractAssembler,
  createIntentContractBuilder,
  extractAcceptanceCriteria,
  isAgentOrigin,
  type ConfluenceSourceReader,
  type ContractMutationAuditor,
  type ContractPermissionReader,
  type ContractVersionStore,
  type GoalReader,
  type IntentContractAssemblerDeps,
  type JiraSourceReader,
  type PriorDecisionReader,
  type TwgSourceReader,
} from './intentContractBuilder';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const SITE = 'https://example.atlassian.net';
const BROWSE = `${SITE}/browse`;
const INSTANT = '2026-03-10T12:00:00.000Z';
const UPDATED = '2026-03-09T08:30:00.000Z';
const ACTOR: Actor = { accountId: 'acc-human', origin: 'HUMAN_UI' };

const RETRIEVED: CompletenessEntry = { state: 'RETRIEVED', reason: null };
const EMPTY: CompletenessEntry = { state: 'EMPTY', reason: null };

/** A 20 s PANEL-sized deadline over a clock the test drives. */
const deadlineOf = (budgetMs = 20_000, elapsed = 0): Deadline =>
  createDeadline(0, budgetMs, () => elapsed);

interface JiraItemInput {
  readonly key: string;
  readonly summary?: string;
  readonly description?: string;
  readonly criteria?: readonly string[];
  readonly components?: readonly string[];
  readonly parent?: { readonly key: string; readonly summary: string };
  readonly links?: readonly { readonly key: string; readonly summary: string }[];
  readonly updated?: string;
}

/**
 * A `JiraWorkItem` shaped exactly as `createJiraClient` returns one, `intentSources` included —
 * the refs the extractor links criteria to come from here, so getting them right is the point.
 */
const jiraItem = (input: JiraItemInput): JiraWorkItem => {
  const links: JiraIssueLink[] = (input.links ?? []).map((link) => ({
    key: link.key,
    summary: link.summary,
    linkTypeName: 'Relates',
    direction: 'OUTWARD',
    self: `${SITE}/rest/api/3/issue/${link.key}`,
  }));

  const sources: IntentSource[] = [
    {
      ref: `${BROWSE}/${input.key}`,
      category: 'WORK_ITEM',
      title: input.summary ?? input.key,
      retrievedAt: INSTANT,
    },
    ...(input.parent === undefined
      ? []
      : [
          {
            ref: `${BROWSE}/${input.parent.key}`,
            category: 'PARENT_EPIC' as const,
            title: input.parent.summary,
            retrievedAt: INSTANT,
          },
        ]),
    ...links.map((link) => ({
      ref: `${BROWSE}/${link.key}`,
      category: 'LINKED_WORK_ITEM' as const,
      title: link.summary,
      retrievedAt: INSTANT,
    })),
  ];

  return {
    id: '10001',
    key: input.key,
    projectKey: input.key.split('-')[0] ?? '',
    issueTypeName: 'Story',
    self: `${SITE}/rest/api/3/issue/${input.key}`,
    browseUrl: `${BROWSE}/${input.key}`,
    summary: input.summary ?? input.key,
    description: input.description ?? '',
    acceptanceCriteriaText: input.criteria ?? [],
    components: input.components ?? [],
    parent:
      input.parent === undefined
        ? null
        : {
            key: input.parent.key,
            summary: input.parent.summary,
            issueTypeName: 'Epic',
            self: `${SITE}/rest/api/3/issue/${input.parent.key}`,
          },
    issueLinks: links,
    updated: input.updated ?? UPDATED,
    intentSources: sources,
    retrievedAt: INSTANT,
  };
};

const jiraFailure = (kind: JiraFailureKind, status: number | null = null): JiraResult<JiraWorkItem> => ({
  ok: false,
  failure: { kind, cause: status === null ? 'NETWORK' : 'HTTP', operation: 'getWorkItem', status, attempts: 3 },
});

/** A Jira reader over a fixture map, recording every key it was asked for. */
const fakeJira = (
  items: Readonly<Record<string, JiraResult<JiraWorkItem>>>,
): JiraSourceReader & { readonly calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    getWorkItem: async (key: string) => {
      calls.push(key);
      return items[key] ?? jiraFailure('NOT_FOUND', 404);
    },
  };
};

const confluencePage = (input: {
  readonly id: string;
  readonly title: string;
  readonly ref: string;
  readonly bodyText: string | null;
  readonly bodyOmission?: ConfluenceOmitted;
  readonly version?: number;
}): ConfluenceIntentPage => ({
  summary: { id: input.id, title: input.title, spaceKey: 'ENG', version: input.version ?? 4 },
  source: { ref: input.ref, category: 'CONFLUENCE_PAGE', title: input.title, retrievedAt: INSTANT },
  bodyText: input.bodyText,
  bodyOmission: input.bodyOmission ?? null,
});

const fakeConfluence = (
  read: ConfluenceIntentPagesRead,
): ConfluenceSourceReader & { readonly calls: string[][] } => {
  const calls: string[][] = [];
  return {
    calls,
    readIntentPages: async (refs: readonly string[]) => {
      calls.push([...refs]);
      return read;
    },
  };
};

const classified = <T>(rows: readonly T[], entry?: CompletenessEntry): TwgClassification<T> => ({
  outcome: rows.length > 0 ? 'FOUND' : 'NOT_FOUND',
  entry: entry ?? (rows.length > 0 ? RETRIEVED : EMPTY),
  rows,
  pagesRead: 1,
  complete: true,
  failures: [],
});

const fakeTwg = (
  teams: readonly ImpactedTeam[],
  dependents: readonly ImpactedDependent[],
): TwgSourceReader => ({
  teamOwnership: async () => classified(teams),
  dependents: async () => classified(dependents),
});

const fakeGoals = (goals: readonly { ari: string; title: string }[]): GoalReader => ({
  goals: async () => classified(goals),
});

const decisionRecord = (id: string, workItemKey: string): DecisionRecord => ({
  id,
  kind: 'VERDICT',
  workItemKey,
  writeBackState: 'DONE',
  actor: 'acc-human',
  createdAt: INSTANT,
});

const fakePriorDecisions = (
  byKey: Readonly<Record<string, readonly DecisionRecord[]>>,
): PriorDecisionReader => ({
  byWorkItem: async (workItemKey: string) => [...(byKey[workItemKey] ?? [])],
});

const assembler = (deps: IntentContractAssemblerDeps) =>
  createIntentContractAssembler({ now: () => INSTANT, ...deps });

/* -------------------------------------------------------------------------- */
/* Assembly from Jira plus Confluence                                         */
/* -------------------------------------------------------------------------- */

describe('createIntentContractAssembler.assemble', () => {
  const PAGE_REF = `${SITE}/wiki/spaces/ENG/pages/12345/Refund+policy`;

  const story = jiraItem({
    key: 'PAY-137',
    summary: 'Retry refund webhooks',
    description: [
      'Refund webhooks must survive a timeout. Policy lives at',
      `${PAGE_REF}.`,
      'Touch src/payment/** and src/payment/refund.ts only. Service: payments-api',
      '',
      '## Acceptance criteria',
      '- [ ] a refund webhook retries on timeout',
      '- [x] the refund ledger records a reversal',
      'AC-2: refunds over 500 need approval',
      '- Given a timed-out webhook',
      '- When the retry budget is exhausted',
      '- Then the refund is parked for review',
    ].join('\n'),
    components: ['payments'],
    parent: { key: 'PAY-100', summary: 'Refund reliability' },
    links: [{ key: 'PAY-140', summary: 'Ledger reversal' }],
  });

  const epic = jiraItem({
    key: 'PAY-100',
    summary: 'Refund reliability',
    description: '## Acceptance criteria\n- the refund ledger reconciles nightly',
    components: ['ledger'],
    updated: '2026-03-08T07:00:00.000Z',
  });

  const linked = jiraItem({
    key: 'PAY-140',
    summary: 'Ledger reversal',
    description: '## Criteria\n- a reversal is written within one business day',
    updated: '2026-03-07T06:00:00.000Z',
  });

  const pagesRead: ConfluenceIntentPagesRead = {
    pages: [
      confluencePage({
        id: '12345',
        title: 'Refund policy',
        ref: PAGE_REF,
        bodyText: '## Acceptance criteria\n- a refund older than 90 days is rejected',
      }),
    ],
    sources: [],
    completeness: RETRIEVED,
    omissions: [],
  };

  const fullyWired = () => {
    const jira = fakeJira({ 'PAY-137': { ok: true, data: story }, 'PAY-100': { ok: true, data: epic }, 'PAY-140': { ok: true, data: linked } });
    const confluence = fakeConfluence(pagesRead);
    return {
      jira,
      confluence,
      deps: {
        jira,
        confluence,
        twg: fakeTwg([{ ari: 'ari:cloud:teams::team/payments' }], [{ ari: 'ari:cloud:jira::issue/999', kind: 'WORK_ITEM' as const }]),
        goals: fakeGoals([{ ari: 'ari:cloud:townsquare::goal/q1', title: 'Cut refund MTTR' }]),
        priorDecisions: fakePriorDecisions({ 'PAY-137': [decisionRecord('dr-1', 'PAY-137')] }),
        workItemAri: () => 'ari:cloud:jira::issue/10001',
        now: () => INSTANT,
      } satisfies IntentContractAssemblerDeps,
    };
  };

  it('assembles Jira and Confluence sources into one contract', async () => {
    const { jira, confluence, deps } = fullyWired();

    const { contract, markers } = await assembler(deps).assemble('PAY-137', ACTOR, deadlineOf());

    // Every linked source category was followed, once each (Req 1.1).
    expect(jira.calls).toEqual(['PAY-137', 'PAY-100', 'PAY-140']);
    expect(confluence.calls).toEqual([[PAGE_REF]]);

    const categoriesOf = (category: IntentSource['category']): IntentSource[] =>
      contract.intentSources.filter((source) => source.category === category);

    // Each source carries its ARI/URL, category, and retrieval timestamp (Req 1.3).
    expect(categoriesOf('WORK_ITEM')).toEqual([
      { ref: `${BROWSE}/PAY-137`, category: 'WORK_ITEM', title: 'Retry refund webhooks', retrievedAt: INSTANT },
    ]);
    expect(categoriesOf('PARENT_EPIC').map((source) => source.ref)).toEqual([`${BROWSE}/PAY-100`]);
    expect(categoriesOf('LINKED_WORK_ITEM').map((source) => source.ref)).toEqual([`${BROWSE}/PAY-140`]);
    expect(categoriesOf('CONFLUENCE_PAGE').map((source) => source.ref)).toEqual([PAGE_REF]);
    expect(categoriesOf('GOAL').map((source) => source.ref)).toEqual(['ari:cloud:townsquare::goal/q1']);

    // Prior Decision_Records for the work item and its epic (Req 1.6).
    expect(contract.priorDecisionRecordIds).toEqual(['dr-1']);

    // Declared_Areas from paths, components, and an explicit service name (Req 1.5).
    expect(contract.declaredAreas).toEqual(
      expect.arrayContaining([
        { kind: 'PATH_GLOB', value: 'src/payment/**', sourceRef: `${BROWSE}/PAY-137` },
        { kind: 'PATH_GLOB', value: 'src/payment/refund.ts', sourceRef: `${BROWSE}/PAY-137` },
        { kind: 'COMPONENT', value: 'payments', sourceRef: `${BROWSE}/PAY-137` },
        { kind: 'COMPONENT', value: 'ledger', sourceRef: `${BROWSE}/PAY-100` },
        { kind: 'SERVICE', value: 'payments-api', sourceRef: `${BROWSE}/PAY-137` },
      ]),
    );
    // The page URL is a reference, not a repository path.
    expect(contract.declaredAreas.map((area) => area.value)).not.toContain('spaces/ENG/pages/12345/Refund+policy');

    // Criteria came from the work item, the epic, the linked issue, and the page.
    expect(contract.acceptanceCriteria.map((criterion) => criterion.text)).toEqual(
      expect.arrayContaining([
        'a refund webhook retries on timeout',
        'the refund ledger records a reversal',
        'refunds over 500 need approval',
        'Given a timed-out webhook When the retry budget is exhausted Then the refund is parked for review',
        'the refund ledger reconciles nightly',
        'a reversal is written within one business day',
        'a refund older than 90 days is rejected',
      ]),
    );

    expect(contract.status).toBe('OK');
    expect(contract.owningTeamAri).toBe('ari:cloud:teams::team/payments');
    expect(contract.dependencies).toEqual([{ workItemAri: 'ari:cloud:jira::issue/999' }]);
    expect(contract.goals).toEqual([{ ari: 'ari:cloud:townsquare::goal/q1', title: 'Cut refund MTTR' }]);

    // The seam for task 16.2: unversioned, self-consistent hash, and source change markers.
    expect(contract.version).toBe(UNVERSIONED);
    expect(contract.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(markers).toEqual({
      workItemUpdatedAt: UPDATED,
      parentUpdatedAt: '2026-03-08T07:00:00.000Z',
      pageVersions: { '12345': 4 },
      linkedUpdatedAt: { 'PAY-140': '2026-03-07T06:00:00.000Z' },
    });
  });

  it('extracts criteria with stable ids linked to a recorded source', async () => {
    const { deps } = fullyWired();

    const first = await assembler(deps).assemble('PAY-137', ACTOR, deadlineOf());
    const again = await assembler(deps).assemble('PAY-137', ACTOR, deadlineOf());

    const ids = first.contract.acceptanceCriteria.map((criterion) => criterion.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => /^AC-\d+$/.test(id))).toBe(true);

    // An explicit `AC-n` label is honoured verbatim rather than renumbered.
    expect(
      first.contract.acceptanceCriteria.find((criterion) => criterion.text === 'refunds over 500 need approval')?.id,
    ).toBe('AC-2');

    // Every sourceRef resolves to a source the contract actually records (Req 1.4).
    const refs = new Set(first.contract.intentSources.map((source) => source.ref));
    for (const criterion of first.contract.acceptanceCriteria) {
      expect(refs.has(criterion.sourceRef)).toBe(true);
    }
    expect(
      first.contract.acceptanceCriteria.find((criterion) => criterion.text === 'a refund older than 90 days is rejected')
        ?.sourceRef,
    ).toBe(PAGE_REF);

    // Re-assembling unchanged sources reproduces the ids and the hash, which is what lets task
    // 16.2 reuse a version instead of minting one (Req 2.3).
    expect(again.contract.acceptanceCriteria).toEqual(first.contract.acceptanceCriteria);
    expect(again.contract.contentHash).toBe(first.contract.contentHash);
  });

  it('derives the partial flag from the categories', async () => {
    const { deps } = fullyWired();

    const complete = await assembler(deps).assemble('PAY-137', ACTOR, deadlineOf());
    for (const category of COMPLETENESS_CATEGORIES) {
      expect(complete.contract.contextCompleteness.categories[category].state).not.toBe('POSSIBLY_OMITTED');
    }
    expect(complete.contract.contextCompleteness.partial).toBe(false);

    // One unreadable linked issue is enough to put the contract in Partial_Context (Req 3.4).
    const degraded = await assembler({
      ...deps,
      jira: fakeJira({
        'PAY-137': { ok: true, data: story },
        'PAY-100': { ok: true, data: epic },
        'PAY-140': jiraFailure('NO_PERMISSION', 403),
      }),
    }).assemble('PAY-137', ACTOR, deadlineOf());

    expect(degraded.contract.contextCompleteness.categories.LINKED_WORK_ITEMS).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'NO_PERMISSION',
    });
    expect(degraded.contract.contextCompleteness.partial).toBe(true);
    // Content from the unreadable issue is excluded, not guessed (Req 3.3).
    expect(degraded.contract.acceptanceCriteria.map((criterion) => criterion.text)).not.toContain(
      'a reversal is written within one business day',
    );
  });

  it('records a Confluence body refused by scope as POSSIBLY_OMITTED / MISSING_SCOPE', async () => {
    const { deps } = fullyWired();
    const refused: ConfluenceOmitted = { omitted: true, reason: 'MISSING_SCOPE', code: 'MISSING_SCOPE', status: 401 };

    const result = await assembler({
      ...deps,
      confluence: fakeConfluence({
        pages: [
          confluencePage({
            id: '12345',
            title: 'Refund policy',
            ref: PAGE_REF,
            bodyText: null,
            bodyOmission: refused,
          }),
        ],
        sources: [],
        completeness: { state: 'POSSIBLY_OMITTED', reason: 'MISSING_SCOPE' },
        omissions: [refused],
      }),
    }).assemble('PAY-137', ACTOR, deadlineOf());

    expect(result.contract.contextCompleteness.categories.CONFLUENCE_PAGES).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'MISSING_SCOPE',
    });
    expect(result.contract.contextCompleteness.partial).toBe(true);

    // The page is still a reference — but it contributed no criterion, because it had no text.
    expect(result.contract.intentSources.map((source) => source.ref)).toContain(PAGE_REF);
    expect(result.contract.acceptanceCriteria.some((criterion) => criterion.sourceRef === PAGE_REF)).toBe(false);
    expect(result.contract.acceptanceCriteria.map((criterion) => criterion.text)).not.toContain(
      'a refund older than 90 days is rejected',
    );
  });

  it('excludes a Confluence page the user may not read as POSSIBLY_OMITTED / NO_PERMISSION (Req 3.2, 3.3)', async () => {
    const { deps } = fullyWired();
    const forbidden: ConfluenceOmitted = { omitted: true, reason: 'NO_PERMISSION', code: 'FORBIDDEN', status: 403 };

    const result = await assembler({
      ...deps,
      confluence: fakeConfluence({
        pages: [
          confluencePage({ id: '12345', title: 'Refund policy', ref: PAGE_REF, bodyText: null, bodyOmission: forbidden }),
        ],
        sources: [],
        completeness: { state: 'POSSIBLY_OMITTED', reason: 'NO_PERMISSION' },
        omissions: [forbidden],
      }),
    }).assemble('PAY-137', ACTOR, deadlineOf());

    expect(result.contract.contextCompleteness.categories.CONFLUENCE_PAGES).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'NO_PERMISSION',
    });
    expect(result.contract.contextCompleteness.partial).toBe(true);
    // Content from the unreadable page is excluded, not guessed (Req 3.3).
    expect(result.contract.acceptanceCriteria.map((criterion) => criterion.text)).not.toContain(
      'a refund older than 90 days is rejected',
    );
  });

  it('treats an unreadable work item as INSUFFICIENT_INTENT, not as an empty one (Req 1.7, 3.2)', async () => {
    const jira = fakeJira({ 'PAY-137': jiraFailure('NO_PERMISSION', 403) });

    const { contract } = await assembler({ jira }).assemble('PAY-137', ACTOR, deadlineOf());

    expect(contract.status).toBe('INSUFFICIENT_INTENT');
    expect(contract.contextCompleteness.categories.WORK_ITEM).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'NO_PERMISSION',
    });
    expect(contract.contextCompleteness.partial).toBe(true);
    expect(contract.acceptanceCriteria).toEqual([]);
  });

  it('keeps a failed Teamwork Graph read distinguishable from an empty one (Req 3.2)', async () => {
    const { deps } = fullyWired();
    const omitted: CompletenessEntry = { state: 'POSSIBLY_OMITTED', reason: 'MISSING_SCOPE' };
    const failedTwg: TwgSourceReader = {
      teamOwnership: async () => ({
        outcome: 'FAILED',
        entry: omitted,
        rows: [],
        pagesRead: 0,
        complete: false,
        failures: [],
      }) as unknown as TwgClassification<ImpactedTeam>,
      dependents: async () => classified<ImpactedDependent>([]),
    };

    const { contract } = await assembler({ ...deps, twg: failedTwg }).assemble('PAY-137', ACTOR, deadlineOf());

    expect(contract.contextCompleteness.categories.TEAM_OWNERSHIP).toEqual(omitted);
    expect(contract.contextCompleteness.categories.DEPENDENCIES).toEqual(EMPTY);
    expect(contract.contextCompleteness.partial).toBe(true);
  });

  it('reports linked pages as omitted rather than empty when Confluence is not wired', async () => {
    const { deps } = fullyWired();
    const { confluence: _unused, ...withoutConfluence } = deps;

    const result = await assembler(withoutConfluence).assemble('PAY-137', ACTOR, deadlineOf());

    expect(result.contract.contextCompleteness.categories.CONFLUENCE_PAGES).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'MISSING_SCOPE',
    });
  });

  it('records a transient Jira failure without fabricating sources or criteria', async () => {
    const jira = fakeJira({ 'PAY-137': jiraFailure('TRANSIENT_ERROR', 503) });

    const { contract, markers } = await assembler({ jira }).assemble('PAY-137', ACTOR, deadlineOf());

    for (const category of COMPLETENESS_CATEGORIES) {
      expect(contract.contextCompleteness.categories[category]).toEqual({
        state: 'POSSIBLY_OMITTED',
        reason: 'TRANSIENT_ERROR',
      });
    }
    expect(contract.contextCompleteness.partial).toBe(true);
    expect(contract.status).toBe('INSUFFICIENT_INTENT');
    expect(contract.intentSources).toEqual([]);
    expect(contract.acceptanceCriteria).toEqual([]);
    expect(contract.declaredAreas).toEqual([]);
    expect(contract.workItemKey).toBe('PAY-137');
    expect(markers).toEqual({});
  });

  it('records an exhausted budget as a transient omission instead of calling Jira', async () => {
    const jira = fakeJira({ 'PAY-137': { ok: true, data: story } });

    const { contract } = await assembler({ jira }).assemble('PAY-137', ACTOR, deadlineOf(20_000, 20_000));

    expect(jira.calls).toEqual([]);
    expect(contract.contextCompleteness.categories.WORK_ITEM).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'TRANSIENT_ERROR',
    });
    expect(contract.status).toBe('INSUFFICIENT_INTENT');
  });

  it('marks a truncated linked-work-item fan-out as omitted', async () => {
    const many = jiraItem({
      key: 'PAY-137',
      summary: 'Retry refund webhooks',
      description: 'Refund webhooks must survive a timeout.',
      links: [
        { key: 'PAY-140', summary: 'One' },
        { key: 'PAY-141', summary: 'Two' },
      ],
    });
    const jira = fakeJira({
      'PAY-137': { ok: true, data: many },
      'PAY-140': { ok: true, data: linked },
      'PAY-141': { ok: true, data: jiraItem({ key: 'PAY-141', summary: 'Two' }) },
    });

    const { contract } = await assembler({ jira, limits: { maxLinkedWorkItems: 1 } }).assemble(
      'PAY-137',
      ACTOR,
      deadlineOf(),
    );

    expect(jira.calls).toEqual(['PAY-137', 'PAY-140']);
    expect(contract.contextCompleteness.categories.LINKED_WORK_ITEMS).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'TRANSIENT_ERROR',
    });
  });

  it('represents a work item with no usable intent', async () => {
    const bare = jiraItem({ key: 'PAY-200', summary: 'Spike' });
    const jira = fakeJira({ 'PAY-200': { ok: true, data: bare } });

    const { contract } = await assembler({
      jira,
      confluence: fakeConfluence({ pages: [], sources: [], completeness: EMPTY, omissions: [] }),
      twg: fakeTwg([], []),
      goals: fakeGoals([]),
      workItemAri: () => 'ari:cloud:jira::issue/10001',
    }).assemble('PAY-200', ACTOR, deadlineOf());

    // No description, no criteria, no linked sources (Req 1.7).
    expect(contract.status).toBe('INSUFFICIENT_INTENT');
    expect(contract.acceptanceCriteria).toEqual([]);
    // And none of that is a retrieval gap: the categories are empty, not omitted.
    expect(contract.contextCompleteness.categories.WORK_ITEM).toEqual(EMPTY);
    expect(contract.contextCompleteness.categories.PARENT_EPIC).toEqual(EMPTY);
    expect(contract.contextCompleteness.categories.LINKED_WORK_ITEMS).toEqual(EMPTY);
    expect(contract.contextCompleteness.categories.TEAM_OWNERSHIP).toEqual(EMPTY);
    expect(contract.contextCompleteness.partial).toBe(false);
  });

  it('lets no secret reach the assembled contract', async () => {
    const TOKEN = 'ghp_abcdefghijklmnopqrstuv012345';
    const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';
    const leaky = jiraItem({
      key: 'PAY-300',
      summary: `Rotate ${AWS_KEY}`,
      description: [
        `Deploy with api_key=${TOKEN}.`,
        `Runbook: ${SITE}/wiki/spaces/ENG/pages/777/Runbook`,
        '## Acceptance criteria',
        `- [ ] the webhook signs requests with ${TOKEN}`,
        '- [ ] the password=hunter2hunter2 entry is removed',
      ].join('\n'),
    });
    const jira = fakeJira({ 'PAY-300': { ok: true, data: leaky } });

    const { contract } = await assembler({
      jira,
      confluence: fakeConfluence({
        pages: [
          confluencePage({
            id: '777',
            title: `Runbook ${AWS_KEY}`,
            ref: `${SITE}/wiki/spaces/ENG/pages/777/Runbook`,
            bodyText: `## Acceptance criteria\n- the rotation script revokes ${TOKEN}`,
          }),
        ],
        sources: [],
        completeness: RETRIEVED,
        omissions: [],
      }),
    }).assemble('PAY-300', ACTOR, deadlineOf());

    const serialized = serializeContract(contract);
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain(AWS_KEY);
    expect(serialized).not.toContain('hunter2hunter2');
    expect(serialized).toContain('[REDACTED:API_KEY]');
    expect(serialized).toContain('[REDACTED:PASSWORD]');
    // Redaction replaced the value; the criterion itself survives.
    expect(contract.acceptanceCriteria.length).toBeGreaterThanOrEqual(3);
  });
});

/* -------------------------------------------------------------------------- */
/* Extraction, directly                                                       */
/* -------------------------------------------------------------------------- */

describe('extractAcceptanceCriteria', () => {
  const REF = `${BROWSE}/PAY-1`;

  it('reads a checklist item wherever it sits, and prose only inside a criteria section', () => {
    const criteria = extractAcceptanceCriteria([
      {
        ref: REF,
        text: [
          'Background: refunds are slow today.',
          '- an unrelated bullet outside any section',
          '- [ ] a checklist item outside any section',
          '## Acceptance criteria',
          '- a bullet inside the section',
          'a plain line inside the section',
          '## Notes',
          '- a bullet after the section closed',
        ].join('\n'),
      },
    ]);

    expect(criteria.map((criterion) => criterion.text)).toEqual([
      'a checklist item outside any section',
      'a bullet inside the section',
      'a plain line inside the section',
    ]);
    expect(criteria.every((criterion) => criterion.sourceRef === REF)).toBe(true);
  });

  it('groups a Given/When/Then scenario into one criterion', () => {
    const criteria = extractAcceptanceCriteria([
      {
        ref: REF,
        text: [
          'Given a timed-out webhook',
          'And the retry budget is spent',
          'When the operator retries',
          'Then the refund is parked',
          'Given a successful webhook',
          'Then the ledger is updated',
        ].join('\n'),
      },
    ]);

    expect(criteria.map((criterion) => criterion.text)).toEqual([
      'Given a timed-out webhook And the retry budget is spent When the operator retries Then the refund is parked',
      'Given a successful webhook Then the ledger is updated',
    ]);
  });

  it('keeps explicit labels and fills the rest without collision', () => {
    const criteria = extractAcceptanceCriteria([
      {
        ref: REF,
        text: ['- [ ] first', 'AC-1: labelled first', '- [ ] second', 'AC 3 labelled third'].join('\n'),
      },
    ]);

    expect(criteria).toEqual([
      { id: 'AC-2', text: 'first', sourceRef: REF },
      { id: 'AC-1', text: 'labelled first', sourceRef: REF },
      { id: 'AC-4', text: 'second', sourceRef: REF },
      { id: 'AC-3', text: 'labelled third', sourceRef: REF },
    ]);
  });

  it('drops duplicate statements and keeps the first source', () => {
    const criteria = extractAcceptanceCriteria([
      { ref: REF, text: '- [ ] refunds retry on timeout' },
      { ref: `${BROWSE}/PAY-2`, text: '- [x] Refunds retry on timeout' },
    ]);

    expect(criteria).toEqual([{ id: 'AC-1', text: 'refunds retry on timeout', sourceRef: REF }]);
  });

  it('truncates at the configured limit', () => {
    const text = Array.from({ length: 10 }, (_, index) => `- [ ] criterion number ${index}`).join('\n');

    expect(extractAcceptanceCriteria([{ ref: REF, text }], [], 3)).toHaveLength(3);
    expect(extractAcceptanceCriteria([{ ref: REF, text }])).toHaveLength(10);
    expect(DEFAULT_ASSEMBLY_LIMITS.maxAcceptanceCriteria).toBeGreaterThan(10);
  });
});

/* ========================================================================== */
/* Versioning, caching, and the mutation guard (task 16.2)                    */
/* ========================================================================== */

/**
 * Tests for the builder half (Req 2.1–2.5, 15.4, 15.6).
 *
 * The version store is an in-memory fake that runs the *real* `nextVersion` over a per-work-item
 * lineage and keys its cache with the *real* `markerDigest`, so the reuse-versus-append decision
 * and the marker digest under test are the production ones — only the KVS is missing. The Jira
 * fixture map is mutable, which is what makes "the sources moved" a thing a test can do.
 */

/** A page summary reader for the cache probe, counting calls so a cache hit can be proved. */
const fakeSummaries = (
  versions: Record<string, number>,
): {
  readonly calls: string[];
  readonly reader: { readPageSummary: (pageId: string) => Promise<ConfluenceResult<ConfluencePageSummary>> };
} => {
  const calls: string[] = [];
  return {
    calls,
    reader: {
      readPageSummary: async (pageId: string): Promise<ConfluenceResult<ConfluencePageSummary>> => {
        calls.push(pageId);
        const version = versions[pageId];
        return version === undefined
          ? { omitted: true, reason: 'NO_PERMISSION', code: 'FORBIDDEN' }
          : { omitted: false, data: { id: pageId, title: 'Refund policy', spaceKey: 'ENG', version } };
      },
    },
  };
};

/** A Jira reader over a mutable fixture map; `set` replaces an item the way an edit would. */
const mutableJira = (
  items: readonly JiraWorkItem[],
): {
  readonly calls: string[];
  readonly set: (item: JiraWorkItem) => void;
  readonly reader: JiraSourceReader;
} => {
  const calls: string[] = [];
  const store = new Map(items.map((item) => [item.key, item] as const));

  return {
    calls,
    set: (item: JiraWorkItem) => {
      store.set(item.key, item);
    },
    reader: {
      getWorkItem: async (key: string): Promise<JiraResult<JiraWorkItem>> => {
        calls.push(key);
        const item = store.get(key);
        return item === undefined ? jiraFailure('NOT_FOUND', 404) : { ok: true, data: item };
      },
    },
  };
};

const permissionFailure: JiraResult<boolean> = {
  ok: false,
  failure: {
    kind: 'TRANSIENT_ERROR',
    cause: 'NETWORK',
    operation: 'getPermissions',
    status: null,
    attempts: 3,
  },
};

/** Browse and edit answers, with every check recorded. `'FAIL'` is "could not tell". */
const fakePermissions = (
  answers: { readonly browse?: boolean | 'FAIL'; readonly edit?: boolean | 'FAIL' } = {},
): { readonly calls: string[]; readonly reader: ContractPermissionReader } => {
  const calls: string[] = [];
  const answer = (value: boolean | 'FAIL' | undefined, fallback: boolean): JiraResult<boolean> =>
    value === 'FAIL' ? permissionFailure : { ok: true, data: value ?? fallback };

  return {
    calls,
    reader: {
      canBrowse: async (workItemKey: string) => {
        calls.push(`browse:${workItemKey}`);
        return answer(answers.browse, true);
      },
      canEdit: async (workItemKey: string) => {
        calls.push(`edit:${workItemKey}`);
        return answer(answers.edit, false);
      },
    },
  };
};

/** The audit sink for refused agent mutations, plus a switch to make the append fail. */
const fakeAudit = (): {
  readonly records: AgentMutationRecordInput[];
  readonly control: { fail: boolean };
  readonly store: ContractMutationAuditor;
} => {
  const records: AgentMutationRecordInput[] = [];
  const control = { fail: false };

  return {
    records,
    control,
    store: {
      recordAgentMutationRejected: async (input: AgentMutationRecordInput) => {
        records.push(input);
        if (control.fail) {
          throw new Error('audit unavailable');
        }
        const record: DecisionRecord = {
          id: `${input.workItemKey}.rejected`,
          kind: 'AGENT_MUTATION_REJECTED',
          workItemKey: input.workItemKey,
          writeBackState: 'DONE',
          actor: typeof input.actor === 'string' ? input.actor : input.actor.accountId,
          createdAt: input.createdAt ?? INSTANT,
        };
        return { record, stored: true };
      },
    },
  };
};

/**
 * An in-memory {@link ContractVersionStore}: append-only lineages, the real `nextVersion`, and a
 * marker-digest-keyed cache.
 */
const fakeContracts = (): {
  readonly control: { conflictAtVersion: number | null; failCacheRead: boolean };
  readonly lineage: (workItemKey: string) => IntentContract[];
  readonly cacheWrites: { readonly digest: string; readonly version: number }[];
  readonly store: ContractVersionStore;
} => {
  const lineages = new Map<string, IntentContract[]>();
  const cache = new Map<string, IntentContract>();
  const cacheWrites: { digest: string; version: number }[] = [];
  const control = { conflictAtVersion: null as number | null, failCacheRead: false };

  const lineage = (workItemKey: string): IntentContract[] => lineages.get(workItemKey) ?? [];

  const storedOf = (contract: IntentContract): StoredContract => ({
    contract,
    version: contract.version,
    hashVerified: contract.contentHash === contentHash(contract),
    contentHash: contentHash(contract),
  });

  const cacheEntryKey = (workItemKey: string, markers: ContractSourceMarkers): string =>
    `${workItemKey}|${markerDigest(markers)}`;

  return {
    control,
    lineage,
    cacheWrites,
    store: {
      get: async (workItemKey: string, version: number) => {
        const found = lineage(workItemKey).find((contract) => contract.version === version);
        return found === undefined ? null : storedOf(found);
      },

      save: async (assembled, options = {}) => {
        const versions = lineage(assembled.workItemKey);
        const latest = versions[versions.length - 1] ?? null;
        const decision = nextVersion(latest, assembled, options.amendedBy ?? null);

        if (!decision.created) {
          return { ...decision, stored: false };
        }
        if (control.conflictAtVersion === decision.contract.version) {
          throw new KvsRepositoryError(
            'Intent_Contract',
            'write',
            'CONFLICT',
            'a different contract is already stored at this version',
            { workItemKey: assembled.workItemKey, version: decision.contract.version },
          );
        }

        lineages.set(assembled.workItemKey, [...versions, decision.contract]);
        return { ...decision, stored: true };
      },

      cached: async (workItemKey: string, markers: ContractSourceMarkers) => {
        if (control.failCacheRead) {
          throw new KvsRepositoryError('Intent_Contract', 'read', 'MALFORMED', 'damaged entry');
        }
        const entry = cache.get(cacheEntryKey(workItemKey, markers));
        if (entry === undefined) {
          return null;
        }
        // Mirrors the repository: an entry the version store does not confirm is a miss.
        const stored = lineage(workItemKey).find((contract) => contract.version === entry.version);
        return stored === undefined || contentHash(stored) !== contentHash(entry)
          ? null
          : storedOf(stored);
      },

      cache: async (contract: IntentContract, markers: ContractSourceMarkers) => {
        const digest = markerDigest(markers);
        cache.set(cacheEntryKey(contract.workItemKey, markers), contract);
        cacheWrites.push({ digest, version: contract.version });
      },
    },
  };
};

describe('createIntentContractBuilder', () => {
  const KEY = 'PAY-200';
  const EPIC = 'PAY-100';
  const LINK = 'PAY-201';
  const PAGE_ID = '12345';
  const PAGE_REF = `${SITE}/wiki/spaces/ENG/pages/${PAGE_ID}/Refund+policy`;
  const AMENDER: AccountId = 'acc-human';
  const AGENT_ORIGINS: readonly ActorOrigin[] = ['ROVO_AGENT', 'ACTION', 'MCP'];

  /**
   * The work item at a given `updated` instant, optionally carrying extra criteria.
   *
   * The page reference and the declared path stay put across every variant, so "the item was
   * edited" moves the marker and the content without quietly removing a *source* — which would
   * change which adapters get called and make a call-count assertion say the wrong thing.
   */
  const storyAt = (updated: string, extraCriteria: readonly string[] = []): JiraWorkItem =>
    jiraItem({
      key: KEY,
      summary: 'Retry refunds',
      description: [
        'Refund webhooks must survive a timeout.',
        PAGE_REF,
        'Touch src/payment/** only.',
        '',
        '## Acceptance criteria',
        '- a refund webhook retries on timeout',
        ...extraCriteria.map((criterion) => `- ${criterion}`),
      ].join('\n'),
      components: ['payments'],
      parent: { key: EPIC, summary: 'Refund reliability' },
      links: [{ key: LINK, summary: 'Ledger reversal' }],
      updated,
    });

  const epic = jiraItem({
    key: EPIC,
    summary: 'Refund reliability',
    description: '## Acceptance criteria\n- the refund ledger reconciles nightly',
    updated: '2026-03-08T07:00:00.000Z',
  });

  const linkedItem = jiraItem({
    key: LINK,
    summary: 'Ledger reversal',
    description: '## Criteria\n- a reversal is written within one business day',
    updated: '2026-03-07T06:00:00.000Z',
  });

  /**
   * A page reader over the same mutable version map the summary probe reads.
   *
   * Sharing the map is what makes the fixture honest: a page edit has to move the version both
   * places, exactly as Confluence would, or the probe and the assembly would disagree about a
   * source and the test would be measuring the inconsistency rather than the cache.
   */
  const mutablePages = (
    versions: Record<string, number>,
  ): ConfluenceSourceReader & { readonly calls: string[][] } => {
    const calls: string[][] = [];
    return {
      calls,
      readIntentPages: async (refs: readonly string[]): Promise<ConfluenceIntentPagesRead> => {
        calls.push([...refs]);
        return {
          pages: [
            confluencePage({
              id: PAGE_ID,
              title: 'Refund policy',
              ref: PAGE_REF,
              bodyText: '## Acceptance criteria\n- a refund older than 90 days is rejected',
              version: versions[PAGE_ID] ?? 4,
            }),
          ],
          sources: [],
          completeness: RETRIEVED,
          omissions: [],
        };
      },
    };
  };

  /** A counting Teamwork Graph reader: a cache hit must not spend a traversal. */
  const countingTwg = (): { readonly calls: string[]; readonly reader: TwgSourceReader } => {
    const calls: string[] = [];
    return {
      calls,
      reader: {
        teamOwnership: async () => {
          calls.push('teamOwnership');
          return classified([{ ari: 'ari:cloud:teams::team/payments' }] as readonly ImpactedTeam[]);
        },
        dependents: async () => {
          calls.push('dependents');
          return classified([] as readonly ImpactedDependent[]);
        },
      },
    };
  };

  interface Harness {
    readonly jira: ReturnType<typeof mutableJira>;
    readonly confluence: ReturnType<typeof mutablePages>;
    readonly summaries: ReturnType<typeof fakeSummaries>;
    readonly twg: ReturnType<typeof countingTwg>;
    readonly permissions: ReturnType<typeof fakePermissions>;
    readonly audit: ReturnType<typeof fakeAudit>;
    readonly contracts: ReturnType<typeof fakeContracts>;
    readonly builder: ReturnType<typeof createIntentContractBuilder>;
  }

  const harness = (
    over: {
      readonly browse?: boolean | 'FAIL';
      readonly edit?: boolean | 'FAIL';
      readonly items?: readonly JiraWorkItem[];
      /** Mutable on purpose: a test edits it to move a page version between requests. */
      readonly pageVersions?: Record<string, number>;
      readonly now?: () => string;
      readonly cacheTtlMs?: number;
    } = {},
  ): Harness => {
    const jira = mutableJira(over.items ?? [storyAt(UPDATED), epic, linkedItem]);
    const pageVersions = over.pageVersions ?? { [PAGE_ID]: 4 };
    const confluence = mutablePages(pageVersions);
    const summaries = fakeSummaries(pageVersions);
    const twg = countingTwg();
    const permissions = fakePermissions({
      ...(over.browse === undefined ? {} : { browse: over.browse }),
      ...(over.edit === undefined ? {} : { edit: over.edit }),
    });
    const audit = fakeAudit();
    const contracts = fakeContracts();

    const builder = createIntentContractBuilder({
      assembly: {
        jira: jira.reader,
        confluence,
        twg: twg.reader,
        workItemAri: () => 'ari:cloud:jira::issue/10001',
        now: () => INSTANT,
      },
      contracts: contracts.store,
      permissions: permissions.reader,
      audit: audit.store,
      confluenceSummaries: summaries.reader,
      ...(over.cacheTtlMs === undefined
        ? {}
        : { cfg: { ...defaultConfiguration(), llmRateCacheTtlMs: over.cacheTtlMs } }),
      now: over.now ?? (() => INSTANT),
    });

    return { jira, confluence, summaries, twg, permissions, audit, contracts, builder };
  };

  /* ---------------------------------------------------------------------- */
  /* Versioning (Req 2.1, 2.2, 2.3)                                         */
  /* ---------------------------------------------------------------------- */

  it('stores a first assembly as version 1 (Req 2.1)', async () => {
    const { builder, contracts } = harness();

    const result = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());

    expect(result.provenance).toBe('CREATED');
    expect(result.version).toBe(1);
    expect(result.previousVersion).toBeNull();
    expect(result.contentHash).toBe(result.contract.contentHash);
    expect(result.contract.version).not.toBe(UNVERSIONED);
    expect(contracts.lineage(KEY).map((contract) => contract.version)).toEqual([1]);
  });

  it('reuses the stored version when re-assembled content is identical (Req 2.3)', async () => {
    const { builder, contracts, jira } = harness();

    const first = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());
    // The item was touched in Jira but says the same thing: the markers move, so the cache misses
    // and the sources are read again — and the *content* decides the version, not the read.
    jira.set(storyAt('2026-03-11T09:00:00.000Z'));
    const second = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());

    expect(second.provenance).toBe('REUSED');
    expect(second.version).toBe(1);
    expect(second.contentHash).toBe(first.contentHash);
    expect(contracts.lineage(KEY)).toHaveLength(1);
  });

  it('appends a new version when the content changed (Req 2.1, 2.2)', async () => {
    const { builder, contracts, jira } = harness();

    await builder.getOrAssemble(KEY, ACTOR, deadlineOf());
    jira.set(storyAt('2026-03-11T09:00:00.000Z', ['refunds over 500 need approval']));
    const second = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());

    expect(second.provenance).toBe('CREATED');
    expect(second.version).toBe(2);
    expect(second.previousVersion).toBe(1);
    expect(contracts.lineage(KEY).map((contract) => contract.version)).toEqual([1, 2]);
    // Version 1 is untouched by the append (Req 2.2): it still says what it said, and its hash
    // still describes it.
    const stored = await builder.getVersion(KEY, 1, deadlineOf());
    expect(stored?.hashVerified).toBe(true);
    expect(stored?.contract.contentHash).not.toBe(second.contentHash);
    expect(stored?.contract.acceptanceCriteria.map((criterion) => criterion.text)).not.toContain(
      'refunds over 500 need approval',
    );
    expect(second.contract.acceptanceCriteria.map((criterion) => criterion.text)).toContain(
      'refunds over 500 need approval',
    );
  });

  it('returns the assembled contract unpersisted when the work item cannot be read (Req 1.7)', async () => {
    const { builder, contracts } = harness({ items: [epic, linkedItem] });

    const result = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());

    expect(result.provenance).toBe('UNPERSISTED');
    expect(result.version).toBe(UNVERSIONED);
    expect(result.contract.status).toBe('INSUFFICIENT_INTENT');
    // Nothing was appended: an empty version at the head of the lineage would read as "this work
    // item authorizes nothing".
    expect(contracts.lineage(KEY)).toEqual([]);
    expect(contracts.cacheWrites).toEqual([]);
  });

  it('surfaces a repository CONFLICT rather than swallowing it (Req 2.2)', async () => {
    const { builder, contracts, jira } = harness();

    await builder.getOrAssemble(KEY, ACTOR, deadlineOf());
    contracts.control.conflictAtVersion = 2;
    jira.set(storyAt('2026-03-11T09:00:00.000Z', ['something else entirely']));

    const thrown = await builder.getOrAssemble(KEY, ACTOR, deadlineOf()).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(KvsRepositoryError);
    expect((thrown as KvsRepositoryError).fault).toBe('CONFLICT');
    expect(contracts.lineage(KEY).map((contract) => contract.version)).toEqual([1]);
  });

  /* ---------------------------------------------------------------------- */
  /* Caching                                                                */
  /* ---------------------------------------------------------------------- */

  it('serves a cache hit without re-reading page bodies, ownership, or dependents', async () => {
    const { builder, jira, confluence, summaries, twg } = harness();

    const first = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());
    const jiraReads = jira.calls.length;

    const second = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());

    expect(second.provenance).toBe('CACHE');
    expect(second.version).toBe(first.version);
    expect(second.contentHash).toBe(first.contentHash);
    expect(second.hashVerified).toBe(true);
    // The enriched reads happened once, for the assembly that filled the cache.
    expect(confluence.calls).toHaveLength(1);
    expect(twg.calls.toSorted()).toEqual(['dependents', 'teamOwnership']);
    // The probe read only the cheap version-bearing fields, and memoization kept the work item,
    // its epic, and its link to one Jira call each per request.
    expect(jira.calls.length - jiraReads).toBe(3);
    expect(summaries.calls).toEqual([PAGE_ID, PAGE_ID]);
  });

  it('misses the cache when a source moved, and re-assembles (Req 2.3)', async () => {
    const { builder, jira, confluence, contracts } = harness();

    await builder.getOrAssemble(KEY, ACTOR, deadlineOf());
    jira.set(storyAt('2026-03-11T09:00:00.000Z', ['the operator is notified']));
    const second = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());

    expect(second.provenance).toBe('CREATED');
    // The enriched reads ran again: a changed source means the cached assembly describes something
    // the work item no longer says.
    expect(confluence.calls).toHaveLength(2);
    expect(contracts.cacheWrites.map((write) => write.version)).toEqual([1, 2]);
  });

  it('misses the cache when a referenced page version moved', async () => {
    const pageVersions: Record<string, number> = { [PAGE_ID]: 4 };
    const { builder, confluence, contracts } = harness({ pageVersions });

    const first = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());
    // The page was edited between requests. Jira's `updated` says nothing about that, so the page
    // version is the only marker that can catch it.
    pageVersions[PAGE_ID] = 5;
    const second = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());

    expect(first.provenance).toBe('CREATED');
    expect(second.provenance).not.toBe('CACHE');
    expect(confluence.calls).toHaveLength(2);
    const [firstWrite, secondWrite] = contracts.cacheWrites;
    expect(secondWrite?.digest).not.toBe(firstWrite?.digest);
  });

  it('refuses a cache entry older than the configured TTL', async () => {
    const stale = { value: INSTANT };
    const { builder, confluence } = harness({ cacheTtlMs: 60_000, now: () => stale.value });

    await builder.getOrAssemble(KEY, ACTOR, deadlineOf());
    // Two hours on: the markers still match, but a Teamwork Graph change moves no marker, so the
    // TTL is what bounds the staleness.
    stale.value = '2026-03-10T14:00:00.000Z';
    const second = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());

    expect(second.provenance).toBe('REUSED');
    expect(confluence.calls).toHaveLength(2);
  });

  it('treats a damaged cache entry as a miss rather than a failure', async () => {
    const { builder, contracts } = harness();

    await builder.getOrAssemble(KEY, ACTOR, deadlineOf());
    contracts.control.failCacheRead = true;

    await expect(builder.getOrAssemble(KEY, ACTOR, deadlineOf())).resolves.toMatchObject({
      provenance: 'REUSED',
      version: 1,
    });
  });

  it('does not consult the cache when page versions cannot be established', async () => {
    // No summary reader wired, and the work item references a page: the markers would be partial,
    // so the lookup is skipped instead of made on them.
    const jira = mutableJira([storyAt(UPDATED), epic, linkedItem]);
    const confluence = mutablePages({ [PAGE_ID]: 4 });
    const contracts = fakeContracts();
    const builder = createIntentContractBuilder({
      assembly: { jira: jira.reader, confluence, now: () => INSTANT },
      contracts: contracts.store,
      permissions: fakePermissions().reader,
      audit: fakeAudit().store,
      now: () => INSTANT,
    });

    await builder.getOrAssemble(KEY, ACTOR, deadlineOf());
    const second = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());

    expect(second.provenance).toBe('REUSED');
    expect(confluence.calls).toHaveLength(2);
  });

  /* ---------------------------------------------------------------------- */
  /* Permission (Req 15.4, 15.6)                                            */
  /* ---------------------------------------------------------------------- */

  it('refuses every read when the user may not browse the work item (Req 15.6)', async () => {
    const { builder, jira, contracts } = harness({ browse: false });

    const thrown = await builder.getOrAssemble(KEY, ACTOR, deadlineOf()).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(ContractAccessDeniedError);
    expect((thrown as ContractAccessDeniedError).denial).toBe('BROWSE_DENIED');
    // Neither the sources nor storage were touched.
    expect(jira.calls).toEqual([]);
    expect(contracts.lineage(KEY)).toEqual([]);

    await expect(builder.getVersion(KEY, 1, deadlineOf())).rejects.toBeInstanceOf(
      ContractAccessDeniedError,
    );
  });

  it('skips the cache but still assembles when the permission check itself failed', async () => {
    const { builder, confluence } = harness({ browse: 'FAIL' });

    const first = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());
    const second = await builder.getOrAssemble(KEY, ACTOR, deadlineOf());

    // Assembly reads as the user, so Jira remains the authority; what must not happen is stored
    // content served without a positive answer.
    expect(first.provenance).toBe('CREATED');
    expect(second.provenance).toBe('REUSED');
    expect(confluence.calls).toHaveLength(2);
  });

  /* ---------------------------------------------------------------------- */
  /* Amend (Req 2.4, 15.4)                                                  */
  /* ---------------------------------------------------------------------- */

  it('records the amending user on the version a human refresh creates (Req 2.4)', async () => {
    const { builder, jira, contracts } = harness({ edit: true });
    const human: Actor = { accountId: AMENDER, origin: 'HUMAN_UI' };

    await builder.getOrAssemble(KEY, ACTOR, deadlineOf());
    jira.set(storyAt('2026-03-11T09:00:00.000Z', ['refunds over 500 need approval']));
    const amended = await builder.refresh(KEY, human, deadlineOf());

    expect(amended.provenance).toBe('CREATED');
    expect(amended.version).toBe(2);
    expect(amended.amendedBy).toBe(AMENDER);
    expect(contracts.lineage(KEY)[1]?.amendedBy).toBe(AMENDER);
    // The amender is not retro-stamped on the version that was already stored.
    expect(contracts.lineage(KEY)[0]?.amendedBy).toBeUndefined();
  });

  it('records no amender when a refresh changes nothing (Req 2.3 over Req 2.4)', async () => {
    const { builder, contracts } = harness({ edit: true });
    const human: Actor = { accountId: AMENDER, origin: 'HUMAN_UI' };

    await builder.getOrAssemble(KEY, ACTOR, deadlineOf());
    const amended = await builder.refresh(KEY, human, deadlineOf());

    // `amendedBy` is outside the content hash, so there is no new version to record it on; a
    // caller that wants to say "nothing has changed since v1" branches on this.
    expect(amended.provenance).toBe('REUSED');
    expect(amended.version).toBe(1);
    expect(amended.amendedBy).toBeUndefined();
    expect(contracts.lineage(KEY)).toHaveLength(1);
  });

  it('refuses a refresh without edit permission, and stores nothing (Req 15.4)', async () => {
    const { builder, contracts, permissions } = harness({ edit: false });
    const human: Actor = { accountId: AMENDER, origin: 'HUMAN_UI' };

    const thrown = await builder.refresh(KEY, human, deadlineOf()).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(ContractAccessDeniedError);
    expect((thrown as ContractAccessDeniedError).denial).toBe('EDIT_DENIED');
    expect(permissions.calls).toEqual([`edit:${KEY}`]);
    expect(contracts.lineage(KEY)).toEqual([]);
  });

  it('refuses a refresh when edit permission could not be established', async () => {
    const { builder } = harness({ edit: 'FAIL' });
    const human: Actor = { accountId: AMENDER, origin: 'HUMAN_UI' };

    const thrown = await builder.refresh(KEY, human, deadlineOf()).catch((error: unknown) => error);

    expect((thrown as ContractAccessDeniedError).denial).toBe('PERMISSION_UNDETERMINED');
  });

  /* ---------------------------------------------------------------------- */
  /* The agent-mutation guard (Req 2.5)                                     */
  /* ---------------------------------------------------------------------- */

  it.each(AGENT_ORIGINS)('rejects and records an amend from origin %s (Req 2.5)', async (origin) => {
    const { builder, audit, contracts, permissions, jira } = harness({ edit: true });
    const agent: Actor = { accountId: 'acc-agent', origin };

    const thrown = await builder.refresh(KEY, agent, deadlineOf()).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(AgentMutationRejectedError);
    const rejection = thrown as AgentMutationRejectedError;
    expect(rejection.reasonCode).toBe('AGENT_CONTRACT_MUTATION_REJECTED');
    expect(rejection.origin).toBe(origin);
    expect(rejection.recorded).toBe(true);

    // The refusal is in the audit trail, not merely in the thrown error (Req 2.5, 18.1).
    expect(audit.records).toEqual([
      { workItemKey: KEY, actor: agent, createdAt: INSTANT },
    ]);
    // Nothing was read, nothing was stored, and edit permission was never even consulted: Req 2.5
    // does not depend on what Jira would have said.
    expect(permissions.calls).toEqual([]);
    expect(jira.calls).toEqual([]);
    expect(contracts.lineage(KEY)).toEqual([]);
  });

  it('still refuses the mutation when the rejection cannot be recorded', async () => {
    const { builder, audit, contracts } = harness({ edit: true });
    audit.control.fail = true;

    const thrown = await builder
      .refresh(KEY, { accountId: 'acc-agent', origin: 'MCP' }, deadlineOf())
      .catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(AgentMutationRejectedError);
    // An audit failure changes what the error can claim, never whether the mutation happened.
    expect((thrown as AgentMutationRejectedError).recorded).toBe(false);
    expect(audit.records).toHaveLength(1);
    expect(contracts.lineage(KEY)).toEqual([]);
  });

  it('lets an agent read a contract, and never stamps it as the amender', async () => {
    const { builder, audit, contracts } = harness();

    // The read path is open to agents (design: action / MCP flow): the content is a projection of
    // sources read as the calling user, and no field carries agent input.
    const result = await builder.getOrAssemble(KEY, { accountId: 'acc-agent', origin: 'MCP' }, deadlineOf());

    expect(result.provenance).toBe('CREATED');
    expect(result.contract.amendedBy).toBeUndefined();
    expect(result.amendedBy).toBeUndefined();
    expect(audit.records).toEqual([]);
    expect(contracts.lineage(KEY)).toHaveLength(1);
  });

  it('treats every origin but HUMAN_UI as unable to amend', () => {
    expect(isAgentOrigin('HUMAN_UI')).toBe(false);
    for (const origin of AGENT_ORIGINS) {
      expect(isAgentOrigin(origin)).toBe(true);
    }
    expect(isAgentOrigin(undefined)).toBe(true);
  });
});
