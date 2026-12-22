/**
 * What the issue panel says, checked as data (spec task 24.2, Req 15.1–15.6).
 *
 * `static/panel/src/view.ts` holds every sentence the panel renders, which is what makes the
 * claims worth testing checkable without a DOM: the six that follow are the ones a reviewer
 * cannot verify by reading the JSX, because each is about a *distinction* the page must preserve.
 *
 * | Claim | Why it matters |
 * |---|---|
 * | The three refusal kinds render distinctly, and none carries an action or a score | A page that renders "something went wrong" over "you may not do this" hides a permission answer, and only `VerdictService` may produce a `VerdictAction` (Req 11.5, 15.6) |
 * | A truncated or budget-cut list is labelled partial | Four readable decisions presented as the whole history is a lie by omission (Req 15.2) |
 * | Withheld records are surfaced | `AuditStore` counts what it dropped; a panel that drops the counters hides the gap (Req 18.4) |
 * | A contract-version mismatch is flagged | The explanation quotes the version in force, which may not be the version scored |
 * | A `PARTIAL_CONTEXT` verdict names the omitted categories | "Decided on incomplete intent" is not actionable without knowing what was missing (Req 3.4) |
 * | Labels exist and actions read as text | Req 15.5: verdict states carry text, not colour alone |
 *
 * It also pins the mirror in `static/panel/src/types.ts` to the resolver's own types, so a
 * backend field that changes shape fails `npm run build` rather than rendering `undefined`.
 */

import { describe, expect, it } from 'vitest';

import type {
  PanelApprovalDecisionResult as ResolverApprovalDecisionResult,
  PanelApprovalRequestResult as ResolverApprovalRequestResult,
  PanelData as ResolverPanelData,
  PanelPullRequestList as ResolverPullRequestList,
  PanelRefreshResult as ResolverRefreshResult,
  PanelRefusal as ResolverRefusal,
  PanelScoreResult as ResolverScoreResult,
} from '../../src/surfaces/panel/resolver';

import { NO_DATA, SCORE_UNAVAILABLE, formatScore } from '../../static/panel/src/format';
import type {
  PanelApprovalDecisionResult,
  PanelApprovalRequestResult,
  PanelApprovalView,
  PanelBudgetView,
  PanelCompletenessView,
  PanelContractView,
  PanelData,
  PanelHistoryView,
  PanelPullRequestList,
  PanelRefreshResult,
  PanelRefusal,
  PanelScoreResult,
  PanelVerdictView,
  PathToAllowView,
} from '../../static/panel/src/types';
import {
  COMPLETENESS_CATEGORY_ORDER,
  COMPONENT_ORDER,
  MIN_JUSTIFICATION_LENGTH,
  PANEL_INPUTS,
  actionView,
  approvalDecisionNotices,
  approvalRequestNotices,
  completenessView,
  contractSectionView,
  historyNoticeView,
  justificationCounterView,
  loadNotices,
  partialContextView,
  pathToAllowSectionView,
  pullRequestListView,
  refusalView,
  scoreResultView,
  verdictCardView,
  verdictCardWithApproval,
  type NoticeView,
  type TableView,
} from '../../static/panel/src/view';

/* -------------------------------------------------------------------------- */
/* The mirror cannot drift from the resolver                                  */
/* -------------------------------------------------------------------------- */

/**
 * Compile-time only: every resolver response assigns into the type the UI renders.
 *
 * These are never called. A backend field that changed type, lost a member, or disappeared turns
 * into a build error here rather than an `undefined` on the page.
 */
const mirrors = {
  panelData: (real: ResolverPanelData): PanelData => real,
  refresh: (real: ResolverRefreshResult): PanelRefreshResult => real,
  pullRequests: (real: ResolverPullRequestList): PanelPullRequestList => real,
  score: (real: ResolverScoreResult): PanelScoreResult => real,
  approvalRequest: (real: ResolverApprovalRequestResult): PanelApprovalRequestResult => real,
  approvalDecision: (real: ResolverApprovalDecisionResult): PanelApprovalDecisionResult => real,
  refusal: (real: ResolverRefusal): PanelRefusal => real,
};

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const completeCategories = (): PanelCompletenessView['categories'] =>
  Object.fromEntries(
    COMPLETENESS_CATEGORY_ORDER.map((category) => [category, { state: 'RETRIEVED', reason: null }]),
  ) as PanelCompletenessView['categories'];

const aCompleteness = (
  overrides: Partial<PanelCompletenessView> = {},
): PanelCompletenessView => ({
  partial: false,
  categories: completeCategories(),
  omitted: [],
  warning: null,
  ...overrides,
});

const aContract = (overrides: Partial<PanelContractView> = {}): PanelContractView => ({
  workItemKey: 'IDG-42',
  version: 5,
  contentHash: '9f2c1ab4e7d08c15',
  status: 'OK',
  intentSources: [
    { ref: 'https://example.atlassian.net/browse/IDG-42', category: 'WORK_ITEM', title: 'Add refunds', retrievedAt: '2026-02-01T10:00:00.000Z' },
  ],
  acceptanceCriteria: [{ id: 'AC-1', text: 'A refund reverses the charge', sourceRef: 'https://example.atlassian.net/browse/IDG-42' }],
  declaredAreas: [{ kind: 'PATH_GLOB', value: 'src/payments/**', sourceRef: 'https://example.atlassian.net/browse/IDG-42' }],
  goals: [],
  dependencies: [],
  priorDecisionRecordIds: [],
  completeness: aCompleteness(),
  assembledAt: '2026-02-01T10:00:00.000Z',
  provenance: 'CACHE',
  hashVerified: true,
  previousVersion: 4,
  ...overrides,
});

const anExplanation = (
  partialContextCategories: readonly string[] = [],
): NonNullable<PanelVerdictView['explanation']> => ({
  template: 'Two changed paths fall outside the declared areas.',
  citations: [],
  suggestions: ['Declare src/billing/** on the work item, or move the change out of it.'],
  evidence: {
    outOfScopePaths: ['src/billing/tax.ts'],
    outOfScopePathTotal: 1,
    unaddressedCriteria: [],
    unaddressedCriteriaTotal: 0,
    partialCriteria: [],
    partialCriteriaTotal: 0,
    impactedTeams: [],
    impactedTeamTotal: 0,
    partialContextCategories,
  },
});

const aVerdict = (overrides: Partial<PanelVerdictView> = {}): PanelVerdictView => ({
  verdictId: 'v-1',
  recordId: 'rec-1',
  action: 'ASK',
  driftScore: 0.62,
  componentScores: {
    scope: { value: 0.8 },
    criteria: { value: 0.4 },
    blast: { value: 'EXCLUDED', reason: 'BLAST_RADIUS_UNAVAILABLE' },
  },
  reasonCodes: ['POLICY_REQUIRE_APPROVAL'],
  matchedRules: ['rule-payments'],
  decidingRule: 'THRESHOLD',
  authorshipType: 'AGENT',
  preflight: false,
  surface: 'PANEL',
  coverageProvider: 'FORGE_LLM',
  coverageModel: 'claude-haiku',
  contractVersion: 5,
  configVersion: 3,
  createdAt: '2026-02-01T11:00:00.000Z',
  writeBackState: 'DONE',
  linkedPreflightIds: [],
  explanation: anExplanation(),
  explanationMatchesContractVersion: true,
  approval: null,
  ...overrides,
});

const anApproval = (overrides: Partial<PanelApprovalView> = {}): PanelApprovalView => ({
  requestId: 'req-1',
  verdictId: 'v-1',
  status: 'PENDING',
  requester: 'acct-author',
  justification: 'The refund path has to ship with the tax fix for the release train.',
  originalAction: 'BLOCK',
  fromProtectedArea: false,
  createdAt: '2026-02-01T11:05:00.000Z',
  expiresAt: '2026-02-02T11:05:00.000Z',
  approvers: ['acct-lead'],
  routedToProjectAdmins: false,
  excluded: ['acct-author'],
  viewerInApproverPool: true,
  eligibilityResolved: true,
  ...overrides,
});

const aHistory = (overrides: Partial<PanelHistoryView> = {}): PanelHistoryView => ({
  scanned: 9,
  readable: 9,
  rendered: 9,
  truncated: false,
  withheldRecords: 0,
  deniedWorkItems: 0,
  undeterminedWorkItems: 0,
  unattributedRecords: 0,
  recordsWithheld: false,
  loaded: true,
  ...overrides,
});

const aBudget = (overrides: Partial<PanelBudgetView> = {}): PanelBudgetView => ({
  budgetMs: 20_000,
  remainingMs: 14_000,
  exceeded: false,
  ...overrides,
});

const aScoreResult = (overrides: Partial<PanelScoreResult> = {}): PanelScoreResult => ({
  workItemKey: 'IDG-42',
  verdict: {
    id: 'v-2',
    action: 'BLOCK',
    driftScore: 0.91,
    componentScores: { scope: { value: 1 }, criteria: { value: 0.5 }, blast: { value: 0.3 } },
    matchedRules: ['protected-payments'],
    reasonCodes: ['PROTECTED_AREA'],
    decidingRule: 'PROTECTED_AREA',
    contractVersion: 5,
    contractHash: 'abc',
    changeSetHash: 'def',
    configVersion: 3,
    authorshipType: 'AGENT',
    preflight: true,
    coverageProvider: 'DETERMINISTIC',
    surface: 'PANEL',
    createdAt: '2026-02-01T12:00:00.000Z',
  },
  explanation: anExplanation(),
  action: 'BLOCK',
  driftScore: 0.91,
  componentScores: { scope: { value: 1 }, criteria: { value: 0.5 }, blast: { value: 0.3 } },
  reasonCodes: ['PROTECTED_AREA'],
  contractVersion: 5,
  contractStatus: 'OK',
  completeness: aCompleteness(),
  changedPathsCompleteness: null,
  changedPathCount: 3,
  source: 'PREFLIGHT',
  recordId: 'rec-2',
  persisted: true,
  writeBackQueued: true,
  budgetExceeded: false,
  engineError: false,
  elapsedMs: 4_200,
  ...overrides,
});

/** Every string a view model would put on the page, flattened for phrase assertions. */
const allText = (value: unknown): string => JSON.stringify(value);

const ACTION_WORD = /\b(ALLOW|ASK|BLOCK)\b/;

const bodies = (notices: readonly NoticeView[]): string =>
  notices.map((item) => `${item.title} ${item.body}`).join(' ');

const cells = (table: TableView): string => table.rows.map((row) => row.cells.join(' ')).join(' | ');

/* -------------------------------------------------------------------------- */
/* Refusals: three kinds, three renderings, no action and no score            */
/* -------------------------------------------------------------------------- */

describe('refusalView', () => {
  const denied: PanelRefusal = {
    ok: false,
    outcome: 'DENIED',
    denial: 'BROWSE_DENIED',
    workItemKey: 'IDG-42',
    message: 'You do not have permission to view this work item.',
  };

  const refused: PanelRefusal = {
    ok: false,
    outcome: 'REFUSED',
    refusal: 'JUSTIFICATION_TOO_SHORT',
    message: 'An override justification must be at least 20 characters.',
  };

  const failed: PanelRefusal = {
    ok: false,
    outcome: 'FAILED',
    failure: 'ENGINE_ERROR',
    message: 'The panel could not complete this action. The attempt was logged.',
  };

  it('renders the three kinds distinctly', () => {
    const views = [refusalView(denied), refusalView(refused), refusalView(failed)];

    expect(views.map((view) => view.kind)).toEqual(['DENIED', 'REFUSED', 'FAILED']);
    // Title, explanatory sentence and appearance all differ, so the three are distinguishable
    // whether the page is read, heard, or seen without colour.
    expect(new Set(views.map((view) => view.title)).size).toBe(3);
    expect(new Set(views.map((view) => view.meaning)).size).toBe(3);
    expect(views.map((view) => view.appearance)).toEqual(['error', 'warning', 'error']);
    expect(views.map((view) => view.code)).toEqual([
      'BROWSE_DENIED',
      'JUSTIFICATION_TOO_SHORT',
      'ENGINE_ERROR',
    ]);
  });

  it('says what each kind means about the caller, the workflow, and a fault', () => {
    expect(refusalView(denied).meaning).toMatch(/permission/i);
    expect(refusalView(denied).meaning).toMatch(/nothing about the change was decided/i);
    expect(refusalView(refused).title).toMatch(/override workflow/i);
    expect(refusalView(refused).meaning).toMatch(/expected and final/i);
    expect(refusalView(failed).meaning).toMatch(/fault, not a decision/i);
  });

  it('carries neither a verdict action nor a score, in any kind', () => {
    for (const refusal of [denied, refused, failed]) {
      const view = refusalView(refusal);

      expect(Object.keys(view)).not.toContain('action');
      expect(Object.keys(view)).not.toContain('driftScore');
      expect(Object.keys(view)).not.toContain('score');
      // The resolver's own sentence is rendered verbatim; everything this module *authors* about
      // a refusal names no action and no score, because a refusal is not a verdict (Req 11.5).
      expect(`${view.title} ${view.meaning} ${view.detail ?? ''}`).not.toMatch(ACTION_WORD);
      expect(`${view.title} ${view.meaning} ${view.detail ?? ''}`).not.toMatch(/drift score/i);
      expect(view.code).not.toMatch(ACTION_WORD);
    }
  });

  it('names the work item on a denial and the unusable fields on invalid input', () => {
    expect(refusalView(denied).detail).toContain('IDG-42');
    expect(
      refusalView({
        ok: false,
        outcome: 'FAILED',
        failure: 'INVALID_INPUT',
        message: 'The request did not name the work item or fields this panel action needs.',
        fields: ['verdictId', 'justification'],
      }).detail,
    ).toContain('verdictId');
  });

  it('reports an agent mutation rejection as a denial, with its reason code', () => {
    const view = refusalView({
      ok: false,
      outcome: 'DENIED',
      denial: 'AGENT_MUTATION_REJECTED',
      reasonCode: 'AGENT_CONTRACT_MUTATION_REJECTED',
      workItemKey: 'IDG-42',
      message: 'Intent contracts can only be amended by a person working in the UI.',
    });

    expect(view.kind).toBe('DENIED');
    expect(view.code).toBe('AGENT_MUTATION_REJECTED');
    expect(view.detail).toContain('AGENT_CONTRACT_MUTATION_REJECTED');
  });

  it('reports an unreadable response as unreadable rather than as the nearest kind', () => {
    for (const malformed of [null, undefined, { ok: false, outcome: 'SOMETHING_NEW' }]) {
      const view = refusalView(malformed as PanelRefusal | null | undefined);

      expect(view.kind).toBe('FAILED');
      expect(view.code).toBe('UNREADABLE_RESPONSE');
    }
  });
});

/* -------------------------------------------------------------------------- */
/* History: partial is said out loud                                         */
/* -------------------------------------------------------------------------- */

describe('historyNoticeView', () => {
  it('labels a whole list complete', () => {
    const view = historyNoticeView(aHistory(), aBudget());

    expect(view.complete).toBe(true);
    expect(view.label).toBe('Complete history');
    expect(view.notices).toHaveLength(0);
  });

  it('labels a truncated list partial and says how much is missing', () => {
    const view = historyNoticeView(
      aHistory({ readable: 9, rendered: 4, truncated: true }),
      aBudget(),
    );

    expect(view.complete).toBe(false);
    expect(view.label).toBe('Partial history');
    expect(bodies(view.notices)).toMatch(/partial/i);
    expect(bodies(view.notices)).toContain('4 of 9 decision records');
    expect(bodies(view.notices)).toMatch(/older decisions exist/i);
  });

  it('attributes a short list to the spent budget when the budget ran out', () => {
    const view = historyNoticeView(
      aHistory({ readable: 9, rendered: 2, truncated: true }),
      aBudget({ exceeded: true, remainingMs: 0 }),
    );

    expect(view.complete).toBe(false);
    expect(bodies(view.notices)).toMatch(/ran out of its .* budget/i);
  });

  it('is partial when the budget was exceeded even if nothing was dropped by the cap', () => {
    const view = historyNoticeView(aHistory(), aBudget({ exceeded: true }));

    expect(view.complete).toBe(false);
    expect(view.label).toBe('Partial history');
  });

  it('surfaces every class of withheld record', () => {
    const view = historyNoticeView(
      aHistory({
        scanned: 9,
        readable: 4,
        rendered: 4,
        withheldRecords: 3,
        deniedWorkItems: 2,
        undeterminedWorkItems: 1,
        unattributedRecords: 2,
        recordsWithheld: true,
      }),
      aBudget(),
    );

    const text = bodies(view.notices);

    expect(view.complete).toBe(false);
    expect(text).toMatch(/withheld/i);
    expect(text).toContain('3 records');
    expect(text).toContain('2 records name no work item');
    expect(text).toContain('2 work items');
    expect(text).toContain('1 work item could not be checked');
    expect(text).toMatch(/rather than assuming access/i);
  });

  it('says the trail was never read when the budget was spent before the query', () => {
    const view = historyNoticeView(aHistory({ loaded: false, scanned: 0, readable: 0, rendered: 0 }), aBudget());

    expect(view.complete).toBe(false);
    expect(bodies(view.notices)).toMatch(/was not read/i);
  });
});

/* -------------------------------------------------------------------------- */
/* Contract-version mismatch                                                  */
/* -------------------------------------------------------------------------- */

describe('verdictCardView', () => {
  it('flags an explanation rendered against a newer contract than the verdict cites', () => {
    const card = verdictCardView(
      aVerdict({ contractVersion: 3, explanationMatchesContractVersion: false }),
      5,
    );

    const text = bodies(card.notices);

    expect(text).toMatch(/earlier contract version/i);
    expect(text).toContain('version 3');
    expect(text).toContain('version 5');
    expect(text).toMatch(/not the ones this verdict was scored against/i);
    // The facts table says it too, so the flag survives a reader who skips the notices.
    expect(cells(card.facts)).toContain('version 5 is now in force');
  });

  it('says nothing about a mismatch when the verdict cites the version in force', () => {
    const card = verdictCardView(aVerdict({ contractVersion: 5 }), 5);

    expect(bodies(card.notices)).not.toMatch(/earlier contract version/i);
    expect(cells(card.facts)).toContain('(in force)');
  });

  it('renders the action as text as well as a lozenge appearance', () => {
    const card = verdictCardView(aVerdict({ action: 'BLOCK' }), 5);

    expect(card.action.text).toBe('BLOCK');
    expect(card.action.label).toContain('BLOCK');
    expect(card.action.label.length).toBeGreaterThan('BLOCK'.length);
    expect(card.action.sentence).not.toBe('');
    expect(card.action.appearance).toBe('removed');
    expect(cells(card.facts)).toContain('BLOCK');
  });

  it('reports an unavailable score as unavailable rather than as zero', () => {
    const card = verdictCardView(aVerdict({ driftScore: 'UNAVAILABLE' }), 5);

    expect(card.scoreText).toBe(SCORE_UNAVAILABLE);
    expect(card.scoreText).not.toContain('0');
    expect(bodies(card.notices)).toMatch(/not a score of zero/i);
  });

  it('names an excluded component as excluded, not as a zero score', () => {
    const card = verdictCardView(aVerdict(), 5);
    const blast = card.components.rows.find((row) => row.key === 'blast');

    expect(blast?.cells[1]).toBe('Excluded');
    expect(blast?.cells[2]).toContain('Blast radius unavailable');
  });

  it('renders every component in a fixed order, with a gap reported as no data', () => {
    const card = verdictCardView(aVerdict({ componentScores: { scope: { value: 0.5 } } }), 5);

    expect(card.components.rows.map((row) => row.key)).toEqual([...COMPONENT_ORDER]);
    expect(card.components.rows[1]?.cells[1]).toBe(NO_DATA);
    expect(card.components.rows[2]?.cells[1]).toBe(NO_DATA);
  });

  it('offers an override for an ASK or BLOCK with nothing on file, and not for an ALLOW', () => {
    expect(verdictCardView(aVerdict({ action: 'ASK' }), 5).canRequestOverride).toBe(true);
    expect(verdictCardView(aVerdict({ action: 'BLOCK' }), 5).canRequestOverride).toBe(true);
    expect(verdictCardView(aVerdict({ action: 'ALLOW' }), 5).canRequestOverride).toBe(false);
    expect(
      verdictCardView(aVerdict({ action: 'ASK', approval: anApproval() }), 5).canRequestOverride,
    ).toBe(false);
    expect(
      verdictCardView(aVerdict({ action: 'ASK', approval: anApproval({ status: 'EXPIRED' }) }), 5)
        .canRequestOverride,
    ).toBe(true);
  });

  it('says the explanation is missing without implying the verdict is', () => {
    const card = verdictCardView(aVerdict({ explanation: null }), 5);

    expect(card.explanation).toBeNull();
    expect(bodies(card.notices)).toMatch(/explanation could not be rendered/i);
    expect(bodies(card.notices)).toMatch(/reason codes are unaffected/i);
    expect(card.action.text).toBe('ASK');
  });
});

/* -------------------------------------------------------------------------- */
/* PARTIAL_CONTEXT: which categories were omitted                             */
/* -------------------------------------------------------------------------- */

describe('partialContextView', () => {
  it('names the omitted completeness categories behind a PARTIAL_CONTEXT verdict', () => {
    const view = partialContextView(
      aVerdict({
        reasonCodes: ['PARTIAL_CONTEXT', 'POLICY_REQUIRE_APPROVAL'],
        explanation: anExplanation(['CONFLUENCE_PAGES', 'DEPENDENCIES']),
      }),
    );

    expect(view.flagged).toBe(true);
    expect(view.categories).toEqual(['Confluence pages', 'Dependencies']);
    expect(view.notice?.body).toContain('Confluence pages');
    expect(view.notice?.body).toContain('Dependencies');
    expect(view.notice?.title).toMatch(/partial context/i);
  });

  it('surfaces the omitted categories on the card as well', () => {
    const card = verdictCardView(
      aVerdict({
        reasonCodes: ['PARTIAL_CONTEXT'],
        explanation: anExplanation(['GOALS']),
      }),
      5,
    );

    expect(card.partialContext.flagged).toBe(true);
    expect(bodies(card.notices)).toContain('Goals');
  });

  it('admits the categories were not recorded when the explanation is missing', () => {
    const view = partialContextView(
      aVerdict({ reasonCodes: ['PARTIAL_CONTEXT'], explanation: null }),
    );

    expect(view.flagged).toBe(true);
    expect(view.categories).toEqual([]);
    expect(view.notice?.body).toMatch(/was not recorded with it/i);
    // It must not silently claim completeness, and it must not invent a category list.
    expect(view.notice?.body).toMatch(/incomplete intent/i);
  });

  it('says a category list from a newer contract is not the list that was scored', () => {
    const view = partialContextView(
      aVerdict({
        reasonCodes: ['PARTIAL_CONTEXT'],
        explanation: anExplanation(['TEAM_OWNERSHIP']),
        explanationMatchesContractVersion: false,
      }),
    );

    expect(view.asScored).toBe(false);
    expect(view.notice?.body).toMatch(/contract version in force, not the version/i);
  });

  it('stays silent when the verdict was decided on whole context', () => {
    const view = partialContextView(aVerdict());

    expect(view.flagged).toBe(false);
    expect(view.notice).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Context_Completeness table                                                 */
/* -------------------------------------------------------------------------- */

describe('completenessView', () => {
  it('reports a category the report never mentioned as no data, not as retrieved', () => {
    const view = completenessView(
      { partial: false, categories: {}, omitted: [], warning: null },
      'IDG-42 version 5',
    );

    expect(view.table.rows).toHaveLength(COMPLETENESS_CATEGORY_ORDER.length);
    for (const row of view.table.rows) {
      expect(row.cells[1]).toBe(NO_DATA);
    }
    expect(cells(view.table)).not.toMatch(/retrieved/i);
  });

  it('renders the partial-context warning in the resolver own words', () => {
    const warning =
      'Partial context: one category could not be retrieved in full (CONFLUENCE_PAGES). This verdict was decided on incomplete intent.';
    const view = completenessView(
      aCompleteness({
        partial: true,
        omitted: [{ category: 'CONFLUENCE_PAGES', reason: 'NO_PERMISSION' }],
        warning,
        categories: {
          ...completeCategories(),
          CONFLUENCE_PAGES: { state: 'POSSIBLY_OMITTED', reason: 'NO_PERMISSION' },
        },
      }),
      'IDG-42 version 5',
    );

    expect(view.partial).toBe(true);
    expect(view.label).toBe('Partial context');
    expect(view.warning?.body).toBe(warning);
    expect(view.omittedCategories).toEqual(['Confluence pages']);
    expect(cells(view.table)).toMatch(/possibly omitted/i);
    expect(cells(view.table)).toMatch(/you cannot read it/i);
  });

  it('distinguishes an empty source from one that was possibly omitted', () => {
    const view = completenessView(
      aCompleteness({
        categories: {
          ...completeCategories(),
          GOALS: { state: 'EMPTY', reason: null },
          DEPENDENCIES: { state: 'POSSIBLY_OMITTED', reason: 'MISSING_SCOPE' },
        },
      }),
      'IDG-42',
    );

    const goals = view.table.rows.find((row) => row.key === 'GOALS');
    const dependencies = view.table.rows.find((row) => row.key === 'DEPENDENCIES');

    expect(goals?.cells[1]).toMatch(/empty/i);
    expect(dependencies?.cells[1]).toMatch(/possibly omitted/i);
    expect(dependencies?.cells[2]).toMatch(/no scope/i);
  });
});

/* -------------------------------------------------------------------------- */
/* Approvals: the pool is a hint, not a gate                                  */
/* -------------------------------------------------------------------------- */

describe('approvalSectionView', () => {
  const sectionFor = (approval: PanelApprovalView, viewer = 'acct-lead') => {
    const card = verdictCardWithApproval(aVerdict({ approval }), 5, viewer);

    if (card.approval === null) {
      throw new Error('expected an approval section');
    }

    return card.approval;
  };

  it('shows the controls for a pending request even when the viewer is absent from the pool', () => {
    const section = sectionFor(
      anApproval({ viewerInApproverPool: false, approvers: ['acct-other'] }),
      'acct-admin',
    );

    // `viewerInApproverPool` is a display hint. A project administrator is absent from the
    // recomputed pool and can still approve, and `ApprovalService` is the only authority, so the
    // control stays available and the hint explains what to expect (Req 12.3, 12.6, 15.3).
    expect(section.controlsVisible).toBe(true);
    expect(section.pool.hint).toMatch(/not in the recomputed approver pool/i);
    expect(section.pool.hint).toMatch(/project administrator/i);
    expect(section.pool.hint).toMatch(/checked when you submit/i);
  });

  it('shows the controls when the pool could not be recomputed at all', () => {
    const section = sectionFor(
      anApproval({ eligibilityResolved: false, approvers: [], viewerInApproverPool: false }),
    );

    expect(section.controlsVisible).toBe(true);
    expect(section.pool.hint).toMatch(/could not be recomputed/i);
    expect(bodies(section.notices)).toMatch(/not because nobody is eligible/i);
    expect(cells(section.pool.table)).toMatch(/could not be recomputed/i);
  });

  it('confirms the viewer is in the pool when they are', () => {
    const section = sectionFor(anApproval({ viewerInApproverPool: true }), 'acct-lead');

    expect(section.controlsVisible).toBe(true);
    expect(section.pool.hint).toMatch(/you are in the recomputed approver pool/i);
  });

  it('hides the controls once the request is settled or lapsed', () => {
    for (const status of ['APPROVED', 'REJECTED', 'EXPIRED'] as const) {
      expect(sectionFor(anApproval({ status })).controlsVisible).toBe(false);
    }
  });

  it('gives the approve and reject controls unique accessible names that name the verdict', () => {
    const section = sectionFor(anApproval());

    expect(section.approveControl.name).toContain('v-1');
    expect(section.rejectControl.name).toContain('v-1');
    expect(section.approveControl.name).not.toBe(section.rejectControl.name);
    expect(section.approveControl.name).toMatch(/approve/i);
    expect(section.rejectControl.name).toMatch(/reject/i);
  });

  it('says a protected-area override needs a project administrator', () => {
    const section = sectionFor(anApproval({ fromProtectedArea: true }));

    expect(bodies(section.notices)).toMatch(/project administrator must settle it/i);
    expect(cells(section.table)).toMatch(/protected area/i);
  });

  it('explains an empty pool that was routed to the administrators', () => {
    const section = sectionFor(
      anApproval({ routedToProjectAdmins: true, approvers: ['acct-admin'] }),
    );

    expect(cells(section.pool.table)).toMatch(/falls to the project administrators/i);
  });

  it('reports a status as text, not as a lozenge colour alone', () => {
    for (const status of ['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED'] as const) {
      const section = sectionFor(anApproval({ status }));

      expect(section.statusText.toUpperCase()).toContain(status);
      expect(section.statusText.length).toBeGreaterThan(status.length);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* The justification counter                                                  */
/* -------------------------------------------------------------------------- */

describe('justificationCounterView', () => {
  it('counts the trimmed length against the core rule', () => {
    expect(justificationCounterView('').length).toBe(0);
    expect(justificationCounterView('   '.repeat(10)).meetsMinimum).toBe(false);
    expect(justificationCounterView('x'.repeat(MIN_JUSTIFICATION_LENGTH)).meetsMinimum).toBe(true);
    expect(
      justificationCounterView('x'.repeat(MIN_JUSTIFICATION_LENGTH - 1)).meetsMinimum,
    ).toBe(false);
  });

  it('says how many characters are still needed, and why', () => {
    const view = justificationCounterView('too short');

    expect(view.remaining).toBe(MIN_JUSTIFICATION_LENGTH - 'too short'.length);
    expect(view.counterText).toContain(`of at least ${MIN_JUSTIFICATION_LENGTH} characters`);
    expect(view.message).toMatch(/more needed/i);
    expect(view.appearance).toBe('error');
  });

  it('says the text is recorded once it is long enough', () => {
    const view = justificationCounterView('A long enough justification for the override.');

    expect(view.appearance).toBe('helper');
    expect(view.message).toMatch(/audit trail/i);
  });
});

/* -------------------------------------------------------------------------- */
/* Scoring                                                                    */
/* -------------------------------------------------------------------------- */

describe('scoreResultView', () => {
  it('renders the action as text and names the path it took', () => {
    const view = scoreResultView(aScoreResult());

    expect(view.action.text).toBe('BLOCK');
    expect(view.action.label).toMatch(/BLOCK/);
    expect(view.sourceText).toMatch(/pre-flight/i);
    expect(view.sourceText).toContain('3 planned paths');
    expect(view.overridable).toBe(true);
  });

  it('says a pull-request score came from the pull request', () => {
    const view = scoreResultView(aScoreResult({ source: 'PULL_REQUEST', changedPathCount: 1 }));

    expect(view.sourceText).toMatch(/linked pull request/i);
    expect(view.sourceText).toContain('1 changed path');
  });

  it('flags a degraded run rather than presenting it as a clean one', () => {
    const view = scoreResultView(
      aScoreResult({ budgetExceeded: true, engineError: true, persisted: false }),
    );

    const text = bodies(view.notices);

    expect(text).toMatch(/budget ran out/i);
    expect(text).toMatch(/internal error/i);
    expect(text).toMatch(/was not recorded/i);
  });

  it('says an incomplete changed-path list may be incomplete', () => {
    const view = scoreResultView(
      aScoreResult({
        changedPathsCompleteness: { state: 'POSSIBLY_OMITTED', reason: 'MISSING_SCOPE' },
      }),
    );

    expect(bodies(view.notices)).toMatch(/changed-path list may be incomplete/i);
    expect(bodies(view.notices)).toMatch(/paste the paths/i);
  });

  it('carries the partial-context warning from the contract it scored against', () => {
    const view = scoreResultView(
      aScoreResult({
        completeness: aCompleteness({
          partial: true,
          omitted: [{ category: 'GOALS', reason: 'TRANSIENT_ERROR' }],
          warning: 'Partial context: one category could not be retrieved in full (GOALS).',
        }),
      }),
    );

    expect(bodies(view.notices)).toContain('GOALS');
    expect(view.completeness?.partial).toBe(true);
  });

  it('reports an unavailable score as unavailable', () => {
    const view = scoreResultView(aScoreResult({ driftScore: 'UNAVAILABLE' }));

    expect(view.scoreText).toBe(SCORE_UNAVAILABLE);
    expect(bodies(view.notices)).toMatch(/not a score of zero/i);
  });
});

/* -------------------------------------------------------------------------- */
/* Linked pull requests                                                       */
/* -------------------------------------------------------------------------- */

describe('pullRequestListView', () => {
  it('distinguishes a failed read from an empty list', () => {
    const view = pullRequestListView({
      issueId: '10001',
      pullRequests: [],
      truncated: false,
      omitted: true,
      omissionReason: 'MISSING_SCOPE',
    });

    expect(view.available).toBe(false);
    expect(bodies(view.notices)).toMatch(/could not be read/i);
    expect(bodies(view.notices)).toMatch(/not the same as there being none/i);
    expect(view.table.empty).toMatch(/no pull requests are linked/i);
  });

  it('says which pull requests exposed no paths', () => {
    const view = pullRequestListView({
      issueId: '10001',
      pullRequests: [
        {
          ref: { provider: 'github', repository: 'payments', id: '7', url: 'https://example.test/pr/7' },
          title: 'Add refunds',
          status: 'OPEN',
          lastUpdate: '2026-02-01T09:00:00.000Z',
          changedPaths: [],
          changedPathTotal: 0,
          changedPathsExposed: false,
        },
      ],
      truncated: false,
      omitted: false,
      omissionReason: null,
    });

    expect(view.available).toBe(true);
    expect(view.options[0]?.label).toContain('payments #7');
    expect(cells(view.table)).toMatch(/not exposed/i);
    expect(bodies(view.notices)).toMatch(/exposed no file paths/i);
  });
});

/* -------------------------------------------------------------------------- */
/* Outcomes of the write actions                                              */
/* -------------------------------------------------------------------------- */

describe('approval outcome notices', () => {
  it('says an idempotent request was not duplicated', () => {
    const text = bodies(
      approvalRequestNotices({
        approval: anApproval(),
        created: false,
        adminsUnresolved: false,
        membershipUnresolved: false,
      }),
    );

    expect(text).toMatch(/already on file/i);
    expect(text).toMatch(/nothing was duplicated/i);
  });

  it('warns that a pool read failure may have narrowed the pool', () => {
    const text = bodies(
      approvalRequestNotices({
        approval: anApproval(),
        created: true,
        adminsUnresolved: true,
        membershipUnresolved: true,
      }),
    );

    expect(text).toMatch(/administrator list could not be read/i);
    expect(text).toMatch(/membership could not be read/i);
    expect(text).toMatch(/re-checked when a decision is submitted/i);
  });

  it('says the original verdict stands when an override is rejected', () => {
    const text = bodies(
      approvalDecisionNotices({
        approval: anApproval({ status: 'REJECTED' }),
        outcome: 'REJECTED',
        approver: 'acct-lead',
        at: '2026-02-01T12:00:00.000Z',
        authority: 'PROJECT_ADMIN',
        recordId: 'rec-3',
        recorded: true,
        writeBackEnqueued: true,
      }),
    );

    expect(text).toMatch(/original verdict stands/i);
    expect(text).toMatch(/project admin/i);
  });

  it('warns when the audit append did not complete', () => {
    const text = bodies(
      approvalDecisionNotices({
        approval: anApproval({ status: 'APPROVED' }),
        outcome: 'APPROVED',
        approver: 'acct-lead',
        at: '2026-02-01T12:00:00.000Z',
        authority: 'OWNING_TEAM',
        recordId: null,
        recorded: false,
        writeBackEnqueued: false,
      }),
    );

    expect(text).toMatch(/audit append did not complete/i);
    expect(text).toMatch(/not on the audit trail yet/i);
  });
});

/* -------------------------------------------------------------------------- */
/* Accessibility: labels everywhere, meaning never in colour alone            */
/* -------------------------------------------------------------------------- */

describe('accessibility of the panel view models', () => {
  it('gives every table a caption and named columns', () => {
    const card = verdictCardWithApproval(
      aVerdict({ approval: anApproval() }),
      5,
      'acct-lead',
    );
    const contract = contractSectionView(aContract());
    const score = scoreResultView(aScoreResult());
    const pulls = pullRequestListView({
      issueId: '1',
      pullRequests: [],
      truncated: false,
      omitted: false,
      omissionReason: null,
    });

    const tables: readonly TableView[] = [
      card.facts,
      card.components,
      card.explanation?.evidenceTable as TableView,
      card.approval?.table as TableView,
      card.approval?.pool.table as TableView,
      contract.facts,
      contract.sources,
      contract.criteria,
      contract.areas,
      contract.completeness.table,
      score.facts,
      score.components,
      pulls.table,
    ];

    for (const table of tables) {
      expect(table.caption.trim()).not.toBe('');
      expect(table.columns.length).toBeGreaterThan(1);
      for (const column of table.columns) {
        expect(column.trim()).not.toBe('');
      }
      // An empty table says what is absent; it never shows a bare zero.
      expect(table.empty.trim()).not.toBe('');
      expect(table.empty.trim()).not.toBe('0');
    }
  });

  it('renders every verdict action as a readable word, not only a colour', () => {
    for (const action of ['ALLOW', 'ASK', 'BLOCK'] as const) {
      const view = actionView(action);

      expect(view.text).toBe(action);
      expect(view.label).toContain(action);
      expect(view.sentence.trim()).not.toBe('');
      expect(view.appearance).not.toBe('');
    }

    // Two actions never share an appearance *or* a word, so neither cue alone is load-bearing.
    const appearances = (['ALLOW', 'ASK', 'BLOCK'] as const).map((a) => actionView(a).appearance);
    expect(new Set(appearances).size).toBe(3);
  });

  it('reports an unrecognised action instead of defaulting it to something benign', () => {
    const view = actionView('SOMETHING_ELSE');

    expect(view.code).toBe('UNKNOWN');
    expect(view.text).toBe('UNKNOWN');
    expect(view.appearance).toBe('default');
    expect(view.label).toMatch(/did not name an action/i);
  });

  it('binds every input to a visible label and helper text', () => {
    for (const [field, input] of Object.entries(PANEL_INPUTS)) {
      expect(input.id, field).toMatch(/^idg-[a-z-]+$/);
      expect(input.label.trim(), field).not.toBe('');
      expect(input.helper.trim(), field).not.toBe('');
    }

    const ids = Object.values(PANEL_INPUTS).map((input) => input.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('gives every notice a title as well as a body', () => {
    const card = verdictCardWithApproval(
      aVerdict({
        driftScore: 'UNAVAILABLE',
        explanationMatchesContractVersion: false,
        reasonCodes: ['PARTIAL_CONTEXT'],
        explanation: anExplanation(['GOALS']),
        writeBackState: 'WRITE_BACK_PENDING',
        approval: anApproval({ fromProtectedArea: true, eligibilityResolved: false }),
      }),
      7,
      'acct-lead',
    );

    const notices = [
      ...card.notices,
      ...(card.approval?.notices ?? []),
      ...loadNotices(true, aBudget({ exceeded: true })),
    ];

    expect(notices.length).toBeGreaterThan(4);
    for (const item of notices) {
      expect(item.title.trim()).not.toBe('');
      expect(item.body.trim()).not.toBe('');
      expect(['information', 'warning', 'error', 'success']).toContain(item.appearance);
    }
    // Keys are unique, so React renders them all and none is silently dropped.
    expect(new Set(notices.map((item) => item.key)).size).toBe(notices.length);
  });
});

/* -------------------------------------------------------------------------- */
/* An empty population is never a zero                                        */
/* -------------------------------------------------------------------------- */

describe('empty populations', () => {
  it('renders an absent score, list and instant as no data rather than as zero', () => {
    expect(formatScore('UNAVAILABLE')).toBe(SCORE_UNAVAILABLE);
    expect(formatScore(undefined)).toBe(SCORE_UNAVAILABLE);
    expect(formatScore(0)).toBe('0.00');

    const contract = contractSectionView(
      aContract({ intentSources: [], acceptanceCriteria: [], declaredAreas: [], goals: [] }),
    );

    expect(contract.sources.rows).toHaveLength(0);
    expect(contract.sources.empty).toMatch(/no intent sources/i);
    expect(contract.criteria.empty).toMatch(/no acceptance criteria/i);
    expect(contract.areas.empty).toMatch(/every changed path counts as out of scope/i);
    expect(cells(contract.facts)).toContain(NO_DATA);
  });

  it('reports an insufficient-intent contract and a damaged hash', () => {
    const contract = contractSectionView(
      aContract({ status: 'INSUFFICIENT_INTENT', hashVerified: false, provenance: 'UNPERSISTED' }),
    );

    const text = bodies(contract.notices);

    expect(text).toMatch(/declares too little to score against/i);
    expect(text).toMatch(/does not match its own hash/i);
    expect(text).toMatch(/was not stored/i);
    expect(contract.statusLabel).toBe('Insufficient intent');
    expect(contract.statusText).toMatch(/nothing to score against/i);
    // The lozenge word and the sentence beside it both carry the status, so neither the colour
    // nor the short label is load-bearing on its own (Req 15.5).
    expect(contractSectionView(aContract()).statusLabel).toBe('Intent declared');
  });

  it('keeps the compile-time mirror referenced so it cannot be dropped', () => {
    expect(Object.keys(mirrors)).toHaveLength(7);
    expect(allText(aBudget())).toContain('20000');
  });
});

/* -------------------------------------------------------------------------- */
/* Path_To_Allow (Req 25.16)                                                  */
/* -------------------------------------------------------------------------- */
describe('the Path_To_Allow section', () => {
  const ADVISORY = 'Advisory and plan-level.';
  const alternatives = (overrides: Partial<Extract<PathToAllowView, { status: 'ALTERNATIVES' }>> = {}): PathToAllowView => ({
    status: 'ALTERNATIVES',
    held: ['criteria', 'blast'],
    truncatedCandidates: false,
    advisory: ADVISORY,
    alternatives: [
      {
        removedPaths: ['infra/deploy.yaml', 'infra/net.yaml'],
        remainingPathCount: 1,
        driftScore: 0.2,
        action: 'ALLOW',
        reachesAllow: true,
        decidingRule: 'THRESHOLD',
      },
      {
        removedPaths: ['infra/deploy.yaml'],
        remainingPathCount: 2,
        driftScore: 0.5,
        action: 'ASK',
        reachesAllow: false,
        decidingRule: 'THRESHOLD',
      },
    ],
    ...overrides,
  });

  it('is absent for ALLOW and for a response that carried no field', () => {
    expect(pathToAllowSectionView(null, 'ALLOW', 'verdict v-1')).toBeNull();
    expect(pathToAllowSectionView(undefined, 'BLOCK', 'verdict v-1')).toBeNull();
    expect(verdictCardView(aVerdict({ action: 'ALLOW' }), 3).pathToAllow).toBeNull();
  });

  it('lists each alternative with the paths, the resulting action in words, the score, and paths left', () => {
    const section = pathToAllowSectionView(alternatives(), 'BLOCK', 'verdict v-1');

    expect(section?.status).toBe('ALTERNATIVES');
    expect(section?.summary).toMatch(/2 ways to make this block less restrictive/i);
    expect(section?.alternatives?.columns).toEqual([
      'Remove these paths',
      'Result',
      'Drift score after',
      'Paths left',
    ]);
    expect(section?.alternatives?.rows[0]?.cells[0]).toBe('infra/deploy.yaml and infra/net.yaml');
    expect(section?.alternatives?.rows[0]?.cells[1]).toMatch(/allow/i);
    expect(section?.alternatives?.rows[0]?.cells[3]).toBe('1');
    expect(section?.alternatives?.caption).toContain('verdict v-1');
  });

  it('names the held components in words and carries the advisory', () => {
    const section = pathToAllowSectionView(alternatives(), 'ASK', 'verdict v-1');

    expect(section?.heldText).toMatch(/criteria coverage and blast radius/);
    expect(section?.heldText).toMatch(/not re-evaluated/);
    expect(section?.advisory).toBe(ADVISORY);
  });

  it('says the search was bounded when candidates were truncated', () => {
    const section = pathToAllowSectionView(
      alternatives({ truncatedCandidates: true }),
      'ASK',
      'verdict v-1',
    );

    expect(section?.notices.map((item) => item.key)).toEqual(['path-to-allow-bounded']);
  });

  it('says "no path to ALLOW" with the deciding rule and reason codes, and no table', () => {
    const section = pathToAllowSectionView(
      {
        status: 'NO_PATH_TO_ALLOW',
        held: ['criteria', 'blast'],
        decidingRule: 'BLAST_RADIUS',
        reasonCodes: ['BLAST_RADIUS_UNAVAILABLE'],
        advisory: ADVISORY,
      },
      'ASK',
      'verdict v-1',
    );

    expect(section?.status).toBe('NO_PATH_TO_ALLOW');
    expect(section?.summary).toMatch(/^No path to ALLOW/);
    expect(section?.summary).toContain('Blast radius');
    expect(section?.summary).toContain('Blast radius unavailable');
    expect(section?.alternatives).toBeNull();
  });

  it('says "not available" rather than implying there is no path', () => {
    const section = pathToAllowSectionView(
      { status: 'NOT_AVAILABLE', message: 'not available', advisory: ADVISORY },
      'BLOCK',
      'verdict v-1',
    );

    expect(section?.status).toBe('NOT_AVAILABLE');
    expect(section?.summary).toMatch(/not available/);
    expect(section?.summary).not.toMatch(/^No path to ALLOW/);
    expect(section?.alternatives).toBeNull();
  });

  it('appears on a verdict card and on a scoring result', () => {
    const card = verdictCardView(aVerdict({ action: 'BLOCK', pathToAllow: alternatives() }), 3);
    const score = scoreResultView(aScoreResult({ action: 'BLOCK', pathToAllow: alternatives() }));

    expect(card.pathToAllow?.status).toBe('ALTERNATIVES');
    expect(score.pathToAllow?.status).toBe('ALTERNATIVES');
    expect(scoreResultView(aScoreResult({ action: 'ALLOW' })).pathToAllow).toBeNull();
  });
});
