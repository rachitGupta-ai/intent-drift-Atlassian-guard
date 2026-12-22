/**
 * What the issue panel says, as data (Req 15.1–15.6).
 *
 * `index.tsx` renders these view models and derives nothing of its own. Everything the panel
 * reports was decided in `src/surfaces/panel/resolver.ts` and the services behind it, so the one
 * job left is to say it accurately — and *that* is the part worth testing, which is why it lives
 * in a module with no React and no `@forge/bridge` import.
 *
 * ## The five things a governance panel can quietly get wrong
 *
 * - **Collapsing the refusals.** The resolver answers a refusal in three kinds and they are not
 *   interchangeable: `DENIED` is a statement about the caller, `REFUSED` is the override workflow
 *   declining, `FAILED` is a fault. {@link refusalView} gives each its own title, appearance and
 *   explanatory sentence, and none of the three can carry a verdict action or a Drift_Score —
 *   {@link RefusalView} has no field to put one in. The only `VerdictAction` on this page comes
 *   from a Verdict (Req 11.5, 15.6).
 * - **Presenting a short list as a whole one.** `history.truncated`, `history.loaded` and
 *   `budget.exceeded` each mean the decision list is partial. {@link historyNoticeView} reports
 *   partial as partial, with the reason (Req 15.2).
 * - **Hiding what was withheld.** Records the viewer may not browse are dropped by `AuditStore`,
 *   which counts them. Those counters are surfaced, because a panel showing four of nine
 *   decisions without saying so is lying by omission (Req 15.6, 18.4).
 * - **Implying the explanation agrees with the contract.** An explanation is rendered against the
 *   contract version in force, which may be newer than the one the Verdict cites. When
 *   `explanationMatchesContractVersion` is false the panel says the quoted criteria are not the
 *   ones that were scored.
 * - **Letting a display hint act as an authorization.** `viewerInApproverPool` is recomputed for
 *   display only. A project administrator can approve while absent from the pool, so the controls
 *   are shown for every pending request and the hint only explains what to expect:
 *   `ApprovalService.approve` re-checks and is the sole authority (Req 12.3, 12.6, 15.3).
 *
 * ## Accessibility
 *
 * Nothing on this page is conveyed by colour or position alone. Every verdict action is an
 * {@link ActionView} carrying `text` and `label` strings, so the Lozenge colour is decoration over
 * a readable word; every table arrives with a caption and column names; every control has an
 * accessible `name`; every input has an id and a visible label bound to it through
 * {@link PANEL_INPUTS}.
 */

import {
  COMPONENT_EXCLUDED,
  NO_DATA,
  formatBucketLabel,
  formatCategoryList,
  formatComponentValue,
  formatContractVersion,
  formatCount,
  formatDurationMs,
  formatHash,
  formatInstant,
  formatList,
  formatPlural,
  formatScore,
} from './format';
import type {
  ApprovalStatus,
  ComponentKey,
  CompletenessCategory,
  CompletenessEntryView,
  PanelApprovalDecisionResult,
  PanelApprovalRequestResult,
  PanelApprovalView,
  PanelBudgetView,
  PanelCompletenessView,
  PanelContractView,
  PanelHistoryView,
  PanelOutcome,
  PanelPullRequestList,
  PanelRefusal,
  PanelScoreResult,
  PanelVerdictView,
  PathToAllowView,
  VerdictAction,
} from './types';

/* -------------------------------------------------------------------------- */
/* Presentation primitives                                                    */
/* -------------------------------------------------------------------------- */

/** UI Kit Lozenge appearances. Colour is always redundant with the text beside it. */
export type LozengeAppearance = 'default' | 'inprogress' | 'moved' | 'new' | 'removed' | 'success';

/** UI Kit SectionMessage appearances. */
export type MessageAppearance = 'information' | 'warning' | 'error' | 'success';

/** One thing the page has to say in its own words, with a title a screen reader announces. */
export interface NoticeView {
  readonly key: string;
  readonly appearance: MessageAppearance;
  readonly title: string;
  readonly body: string;
}

/** An interactive control, with the accessible name it must carry. */
export interface ControlView {
  readonly id: string;
  /** The visible text on the control. */
  readonly label: string;
  /** The accessible name, which names the subject the control acts on. */
  readonly name: string;
}

/** A labelled table. `caption` is the accessible name; no table on this page is anonymous. */
export interface TableView {
  readonly caption: string;
  readonly columns: readonly string[];
  readonly rows: readonly TableRowView[];
  /** What to render instead of an empty body. Never a zero. */
  readonly empty: string;
}

export interface TableRowView {
  readonly key: string;
  readonly cells: readonly string[];
}

const notice = (
  key: string,
  appearance: MessageAppearance,
  title: string,
  body: string,
): NoticeView => ({ key, appearance, title, body });

const row = (key: string, cells: readonly string[]): TableRowView => ({ key, cells });

const table = (
  caption: string,
  columns: readonly string[],
  rows: readonly TableRowView[],
  empty = NO_DATA,
): TableView => ({ caption, columns, rows, empty });

/* -------------------------------------------------------------------------- */
/* Inputs, bound to visible labels                                            */
/* -------------------------------------------------------------------------- */

/**
 * Every input on the page: its id, the visible label bound to it, and its helper text.
 *
 * Held here rather than inline in the JSX so the binding is checkable: the label and the control
 * cannot drift apart, and `test/panel/panelUi.test.ts` asserts that every id rendered by
 * `index.tsx` appears in a `Label labelFor`.
 */
export const PANEL_INPUTS = {
  changedPaths: {
    id: 'idg-changed-paths',
    label: 'Paths you are about to change',
    helper: 'One path per line, or comma-separated. Used to score the change before it exists.',
  },
  diffSummary: {
    id: 'idg-diff-summary',
    label: 'Change summary',
    helper: 'A sentence about what the change does. Never paste a diff; it is stripped.',
  },
  authorship: {
    id: 'idg-authorship',
    label: 'Who authored the change',
    helper: 'Declared authorship is evidence for the classifier, not the answer it records.',
  },
  pullRequest: {
    id: 'idg-pull-request',
    label: 'Linked pull request to score',
    helper: 'Pull requests Jira development information exposes for this work item.',
  },
  narrative: {
    id: 'idg-narrative',
    label: 'Add the AI summary to the explanation',
    helper: 'The deterministic explanation is always produced; the summary is optional.',
  },
  justification: {
    id: 'idg-justification',
    label: 'Why this override is needed',
    helper: 'At least 20 characters. Recorded on the audit trail with your account id.',
  },
} as const;

/** Minimum justification length, as `src/core/approvalRules.ts` enforces it (Req 12.1). */
export const MIN_JUSTIFICATION_LENGTH = 20;

/* -------------------------------------------------------------------------- */
/* Verdict actions, readable without colour                                   */
/* -------------------------------------------------------------------------- */

/** A verdict action as text first and colour second (Req 15.5). */
export interface ActionView {
  readonly code: VerdictAction | 'UNKNOWN';
  /** The action word itself, which is what a screen reader reads out. */
  readonly text: string;
  /** The word plus what it means, so the Lozenge is never the only cue. */
  readonly label: string;
  readonly sentence: string;
  readonly appearance: LozengeAppearance;
}

const ACTION_VIEWS: Record<VerdictAction, ActionView> = {
  ALLOW: {
    code: 'ALLOW',
    text: 'ALLOW',
    label: 'ALLOW — no action needed',
    sentence: 'The change stays within what this work item declares.',
    appearance: 'success',
  },
  ASK: {
    code: 'ASK',
    text: 'ASK',
    label: 'ASK — approval needed',
    sentence: 'The change diverges from the declared intent and needs a human decision.',
    appearance: 'moved',
  },
  BLOCK: {
    code: 'BLOCK',
    text: 'BLOCK',
    label: 'BLOCK — not permitted without an override',
    sentence: 'The change is outside what this work item authorizes.',
    appearance: 'removed',
  },
};

const UNKNOWN_ACTION: ActionView = {
  code: 'UNKNOWN',
  text: 'UNKNOWN',
  label: 'UNKNOWN — the response did not name an action',
  sentence: 'The stored verdict carried no action this panel recognises.',
  appearance: 'default',
};

/** The action view for a verdict action; an unrecognised value is reported, never defaulted. */
export const actionView = (action: unknown): ActionView =>
  action === 'ALLOW' || action === 'ASK' || action === 'BLOCK'
    ? ACTION_VIEWS[action]
    : UNKNOWN_ACTION;

/* -------------------------------------------------------------------------- */
/* Refusals: three kinds, three renderings                                    */
/* -------------------------------------------------------------------------- */

/**
 * A refusal, as the panel renders it.
 *
 * There is deliberately no `action` and no `score` field. A refusal is not a Verdict: the only
 * component allowed to produce a `VerdictAction` is `VerdictService`, and a scoring path that
 * failed outright must report the fault and nothing else (Req 11.5). `message` is the resolver's
 * own sentence, rendered verbatim — the fixed string for a `FAILED` fault, the service's wording
 * for a `REFUSED` override — while `title` and `meaning` are this module's words for the *kind*,
 * which is what makes the three visually and audibly distinct.
 */
export interface RefusalView {
  readonly kind: PanelOutcome;
  readonly title: string;
  readonly appearance: MessageAppearance;
  /** The machine code, shown as text so the kind is never carried by colour alone. */
  readonly code: string;
  /** The resolver's message, verbatim. */
  readonly message: string;
  /** What this kind of refusal means, in this module's words. */
  readonly meaning: string;
  /** Extra specifics: the work item, the invalid fields, the reason code. */
  readonly detail: string | null;
  /** True when a settled or pending override accompanies the refusal and can be shown. */
  readonly hasApproval: boolean;
}

const UNREADABLE: RefusalView = {
  kind: 'FAILED',
  title: 'The response could not be read',
  appearance: 'error',
  code: 'UNREADABLE_RESPONSE',
  message: 'The panel received a response it could not interpret, so nothing is shown.',
  meaning: 'A fault on the way back from the app, not a decision about your change.',
  detail: null,
  hasApproval: false,
};

/**
 * The three refusal kinds, each rendered as itself.
 *
 * A response this function does not recognise is reported as unreadable rather than shaped into
 * the nearest kind: "we could not read the answer" and "you may not do this" are different facts.
 */
export const refusalView = (refusal: PanelRefusal | null | undefined): RefusalView => {
  if (refusal == null || typeof refusal !== 'object') {
    return UNREADABLE;
  }

  if (refusal.outcome === 'DENIED') {
    const reason =
      typeof refusal.reasonCode === 'string' && refusal.reasonCode.trim() !== ''
        ? ` Recorded as ${refusal.reasonCode}.`
        : '';

    return {
      kind: 'DENIED',
      title: 'You are not permitted to do this',
      appearance: 'error',
      code: refusal.denial,
      message: refusal.message,
      meaning:
        'A statement about your permissions, checked as you. Nothing about the change was decided.',
      detail: `Work item ${refusal.workItemKey || NO_DATA}.${reason}`,
      hasApproval: false,
    };
  }

  if (refusal.outcome === 'REFUSED') {
    const reason =
      typeof refusal.reasonCode === 'string' && refusal.reasonCode.trim() !== ''
        ? `Recorded as ${refusal.reasonCode}.`
        : null;

    return {
      kind: 'REFUSED',
      title: 'The override workflow declined this request',
      appearance: 'warning',
      code: refusal.refusal,
      message: refusal.message,
      meaning:
        'An expected and final answer from the override rules. Retrying it unchanged will be declined again.',
      detail: reason,
      hasApproval: refusal.approval != null,
    };
  }

  if (refusal.outcome === 'FAILED') {
    const fields = refusal.fields ?? [];

    return {
      kind: 'FAILED',
      title: 'This action could not be completed',
      appearance: 'error',
      code: refusal.failure,
      message: refusal.message,
      meaning: 'A fault, not a decision. The attempt was logged and can be retried.',
      detail:
        fields.length === 0 ? null : `Unusable ${fields.length === 1 ? 'field' : 'fields'}: ${formatList(fields)}.`,
      hasApproval: false,
    };
  }

  return UNREADABLE;
};

/** True when a resolver response is one of the three refusals. */
export const isRefusal = (response: { readonly ok: boolean } | null | undefined): boolean =>
  response != null && response.ok === false;

/* -------------------------------------------------------------------------- */
/* History: what the trail answered, and what it withheld                     */
/* -------------------------------------------------------------------------- */

export interface HistoryNoticeView {
  readonly complete: boolean;
  /** `Complete history` or `Partial history`, as text beside the lozenge colour. */
  readonly label: string;
  readonly appearance: LozengeAppearance;
  readonly summary: string;
  readonly notices: readonly NoticeView[];
}

/**
 * The decision list's coverage (Req 15.2, 15.6).
 *
 * Four separate facts can make the list partial, and each gets its own sentence: the newest-first
 * cap (`truncated`), a spent invocation budget (`budget.exceeded`), a trail that was never read
 * (`loaded: false`), and records withheld from this viewer (`recordsWithheld`). Any one of them
 * means the list is not the whole history, so `complete` requires all four to be clear.
 */
export const historyNoticeView = (
  history: PanelHistoryView,
  budget: PanelBudgetView,
): HistoryNoticeView => {
  const notices: NoticeView[] = [];

  if (!history.loaded) {
    notices.push(
      notice(
        'history-unread',
        'warning',
        'The decision trail was not read',
        `The panel's ${formatDurationMs(budget.budgetMs)} budget was spent assembling the contract, so no verdicts were loaded. Reopen the panel to try again.`,
      ),
    );
  }

  if (history.truncated || budget.exceeded) {
    const reason = budget.exceeded
      ? `the panel ran out of its ${formatDurationMs(budget.budgetMs)} budget before rendering the rest`
      : 'this list shows the newest decisions only';

    notices.push(
      notice(
        'history-truncated',
        'information',
        'This list is partial',
        `Showing ${formatCount(history.rendered)} of ${formatPlural(history.readable, 'decision record')} you can read, because ${reason}. Older decisions exist and are not shown.`,
      ),
    );
  }

  if (history.recordsWithheld) {
    notices.push(
      notice(
        'history-withheld',
        'warning',
        'Some records were withheld from you',
        `${formatPlural(history.withheldRecords, 'record')} ${history.withheldRecords === 1 ? 'was' : 'were'} withheld because you cannot browse ${history.withheldRecords === 1 ? 'its' : 'their'} work item, and ${formatPlural(history.unattributedRecords, 'record')} name no work item to check. ${formatPlural(history.deniedWorkItems, 'work item')} ${history.deniedWorkItems === 1 ? 'was' : 'were'} denied and ${formatPlural(history.undeterminedWorkItems, 'work item')} could not be checked; an undetermined check withholds the record rather than assuming access.`,
      ),
    );
  }

  const complete =
    history.loaded && !history.truncated && !history.recordsWithheld && !budget.exceeded;

  return {
    complete,
    label: complete ? 'Complete history' : 'Partial history',
    appearance: complete ? 'success' : 'moved',
    summary: `${formatCount(history.rendered)} of ${formatPlural(history.readable, 'readable record')} shown, from ${formatPlural(history.scanned, 'record')} scanned.`,
    notices,
  };
};

/* -------------------------------------------------------------------------- */
/* Context_Completeness                                                       */
/* -------------------------------------------------------------------------- */

/** The report's own category order (Req 3.1), so the table reads the same on every load. */
export const COMPLETENESS_CATEGORY_ORDER: readonly CompletenessCategory[] = [
  'WORK_ITEM',
  'PARENT_EPIC',
  'CONFLUENCE_PAGES',
  'LINKED_WORK_ITEMS',
  'GOALS',
  'TEAM_OWNERSHIP',
  'DEPENDENCIES',
];

const COMPLETENESS_STATE_TEXT: Record<string, string> = {
  RETRIEVED: 'Retrieved',
  EMPTY: 'Empty — the source holds nothing',
  POSSIBLY_OMITTED: 'Possibly omitted — silence cannot be read as absence',
};

const OMISSION_REASON_TEXT: Record<string, string> = {
  MISSING_SCOPE: 'The app has no scope to read it',
  NO_PERMISSION: 'You cannot read it',
  TRANSIENT_ERROR: 'The read failed and retries did not recover',
};

const entryText = (entry: CompletenessEntryView | undefined): readonly [string, string] => {
  if (entry == null) {
    return [NO_DATA, NO_DATA];
  }

  return [
    COMPLETENESS_STATE_TEXT[entry.state] ?? formatBucketLabel(entry.state),
    entry.reason == null ? '—' : (OMISSION_REASON_TEXT[entry.reason] ?? formatBucketLabel(entry.reason)),
  ];
};

export interface CompletenessView {
  readonly partial: boolean;
  readonly label: string;
  readonly appearance: LozengeAppearance;
  readonly table: TableView;
  /** The omitted category names as prose, for the one-line summary. */
  readonly omittedCategories: readonly string[];
  readonly warning: NoticeView | null;
}

/**
 * The completeness report as a labelled table plus its warning (Req 3.4, 15.1).
 *
 * A category the report does not mention renders as {@link NO_DATA}, not as "retrieved": the
 * resolver hands over `{}` when a contract carried no report at all, and filling that in with the
 * benign state would claim a retrieval nobody performed.
 */
export const completenessView = (
  completeness: PanelCompletenessView | null | undefined,
  subject: string,
): CompletenessView => {
  const categories = completeness?.categories ?? {};
  const omitted = (completeness?.omitted ?? []).map((entry) => formatBucketLabel(entry.category));
  const partial = completeness?.partial === true;

  return {
    partial,
    label: partial ? 'Partial context' : 'Context complete',
    appearance: partial ? 'moved' : 'success',
    table: table(
      `Context completeness for ${subject}: what was retrieved and what was not`,
      ['Source category', 'Retrieval', 'Reason'],
      COMPLETENESS_CATEGORY_ORDER.map((category) => {
        const [state, reason] = entryText(categories[category]);

        return row(category, [formatBucketLabel(category), state, reason]);
      }),
    ),
    omittedCategories: omitted,
    warning:
      completeness?.warning == null
        ? null
        : notice(
            'completeness-warning',
            'warning',
            'This intent was assembled from incomplete context',
            completeness.warning,
          ),
  };
};

/* -------------------------------------------------------------------------- */
/* Component scores                                                           */
/* -------------------------------------------------------------------------- */

const COMPONENT_LABELS: Record<ComponentKey, string> = {
  scope: 'Scope divergence — changed paths outside the declared areas',
  criteria: 'Criteria coverage — acceptance criteria the change does not address',
  blast: 'Blast radius — teams and dependencies the change reaches',
};

export const COMPONENT_ORDER: readonly ComponentKey[] = ['scope', 'criteria', 'blast'];

/**
 * The Component_Score breakdown as a labelled table (Req 15.2).
 *
 * An `EXCLUDED` component is named as excluded rather than scored zero: exclusion renormalizes
 * the remaining weights, so a zero would read as "this component found nothing wrong".
 */
export const componentTable = (
  components: Partial<Record<ComponentKey, { readonly value: number | 'EXCLUDED'; readonly reason?: string }>>,
  subject: string,
): TableView =>
  table(
    `Component score breakdown for ${subject}`,
    ['Component', 'Score', 'Note'],
    COMPONENT_ORDER.map((key) => {
      const component = components[key];

      return row(key, [
        COMPONENT_LABELS[key],
        component == null ? NO_DATA : formatComponentValue(component.value),
        component?.reason == null
          ? component?.value === 'EXCLUDED'
            ? 'Excluded from the composite; the remaining weights were renormalized.'
            : '—'
          : formatBucketLabel(component.reason),
      ]);
    }),
  );

/* -------------------------------------------------------------------------- */
/* Partial context behind one verdict                                         */
/* -------------------------------------------------------------------------- */

export interface PartialContextView {
  readonly flagged: boolean;
  /** The omitted categories as prose. Empty when the verdict did not record them. */
  readonly categories: readonly string[];
  readonly categoryCodes: readonly string[];
  /** False when the categories come from a newer contract than the one that was scored. */
  readonly asScored: boolean;
  readonly notice: NoticeView | null;
}

/**
 * Which completeness categories were omitted behind a `PARTIAL_CONTEXT` verdict (Req 3.4, 3.5).
 *
 * The categories come from the explanation's own evidence, which is the Verdict's record of what
 * was missing. Two honest caveats are carried rather than smoothed over: a verdict flagged
 * `PARTIAL_CONTEXT` whose explanation could not be rendered has no recorded category list and
 * says so, and a list rendered against a newer contract than the Verdict cites is reported as
 * current rather than as-scored.
 */
export const partialContextView = (verdict: PanelVerdictView): PartialContextView => {
  const flagged = verdict.reasonCodes.includes('PARTIAL_CONTEXT');
  const codes = (verdict.explanation?.evidence.partialContextCategories ?? []).filter(
    (category) => typeof category === 'string' && category.trim() !== '',
  );
  const categories = codes.map((category) => formatBucketLabel(category));
  const asScored = verdict.explanationMatchesContractVersion;

  if (!flagged && categories.length === 0) {
    return { flagged: false, categories, categoryCodes: codes, asScored, notice: null };
  }

  const body =
    categories.length === 0
      ? 'This verdict was decided on incomplete intent. Which source categories were missing was not recorded with it, so the omission cannot be listed here.'
      : `${categories.length === 1 ? 'One category' : `${formatCount(categories.length)} categories`} could not be retrieved in full when this verdict was decided: ${formatCategoryList(codes)}.${
          asScored
            ? ''
            : ' These categories are from the contract version in force, not the version this verdict was scored against.'
        }`;

  return {
    flagged,
    categories,
    categoryCodes: codes,
    asScored,
    notice: notice(
      'partial-context',
      'warning',
      flagged ? 'Decided on partial context' : 'Context was incomplete',
      body,
    ),
  };
};

/* -------------------------------------------------------------------------- */
/* Approvals                                                                  */
/* -------------------------------------------------------------------------- */

const APPROVAL_STATUS_TEXT: Record<ApprovalStatus, string> = {
  PENDING: 'Pending — awaiting a decision',
  APPROVED: 'Approved — the override was granted',
  REJECTED: 'Rejected — the original verdict stands',
  EXPIRED: 'Expired — the window closed and the original verdict stands',
};

const APPROVAL_STATUS_APPEARANCE: Record<ApprovalStatus, LozengeAppearance> = {
  PENDING: 'inprogress',
  APPROVED: 'success',
  REJECTED: 'removed',
  EXPIRED: 'default',
};

export interface ApproverPoolView {
  readonly resolved: boolean;
  readonly approvers: readonly string[];
  readonly excluded: readonly string[];
  readonly routedToProjectAdmins: boolean;
  /** What the recomputed pool means for this viewer. A hint, never a gate. */
  readonly hint: string;
  readonly table: TableView;
}

export interface ApprovalSectionView {
  readonly requestId: string;
  readonly verdictId: string;
  readonly status: ApprovalStatus;
  readonly statusText: string;
  readonly statusAppearance: LozengeAppearance;
  readonly summary: string;
  readonly justification: string;
  readonly table: TableView;
  readonly pool: ApproverPoolView;
  /**
   * Shown for every pending request, whatever the pool says.
   *
   * `viewerInApproverPool` is a display hint: the core's gate accepts a project administrator, the
   * owning team, or a listed approver, so a viewer absent from the recomputed pool may still be
   * able to approve. Hiding the control on the hint would contradict `ApprovalService`, which is
   * the only authority (Req 12.3, 12.6, 15.3).
   */
  readonly controlsVisible: boolean;
  readonly approveControl: ControlView;
  readonly rejectControl: ControlView;
  readonly notices: readonly NoticeView[];
}

const poolView = (approval: PanelApprovalView, viewerAccountId: string): ApproverPoolView => {
  const hint = !approval.eligibilityResolved
    ? 'The approver pool could not be recomputed for this view, which is not the same as nobody being eligible. Submitting a decision is still checked against the live rules.'
    : approval.viewerInApproverPool
      ? 'You are in the recomputed approver pool for this request.'
      : 'You are not in the recomputed approver pool. A project administrator or a member of the owning team can still approve, so the controls stay available and your decision is checked when you submit it.';

  return {
    resolved: approval.eligibilityResolved,
    approvers: approval.approvers,
    excluded: approval.excluded,
    routedToProjectAdmins: approval.routedToProjectAdmins,
    hint,
    table: table(
      `Approver pool recomputed for override request ${approval.requestId}`,
      ['Pool', 'Accounts'],
      [
        row('eligible', [
          'Eligible approvers',
          approval.eligibilityResolved ? formatList(approval.approvers) : 'Could not be recomputed',
        ]),
        row('excluded', [
          'Excluded from the pool',
          approval.eligibilityResolved ? formatList(approval.excluded) : NO_DATA,
        ]),
        row('routing', [
          'Routing',
          approval.routedToProjectAdmins
            ? 'The team pool was empty, so this request falls to the project administrators.'
            : 'The owning team supplied the pool.',
        ]),
        row('viewer', [
          'You',
          approval.eligibilityResolved
            ? approval.viewerInApproverPool
              ? `${viewerAccountId || 'Your account'} is in the pool`
              : `${viewerAccountId || 'Your account'} is not in the pool`
            : NO_DATA,
        ]),
      ],
    ),
  };
};

/** A pending or settled override, and the controls that go with it (Req 12.2, 12.9, 15.3). */
export const approvalSectionView = (
  approval: PanelApprovalView,
  viewerAccountId: string,
): ApprovalSectionView => {
  const notices: NoticeView[] = [];
  const original = actionView(approval.originalAction);

  if (approval.fromProtectedArea) {
    notices.push(
      notice(
        'approval-protected',
        'warning',
        'This override touches a protected area',
        'A project administrator must settle it; the owning team and the listed approvers are not sufficient.',
      ),
    );
  }

  if (!approval.eligibilityResolved && approval.status === 'PENDING') {
    notices.push(
      notice(
        'approval-pool-unresolved',
        'information',
        'The approver pool could not be recomputed',
        'The pool shown is empty because it could not be read, not because nobody is eligible. Your decision is checked against the live rules when you submit it.',
      ),
    );
  }

  if (approval.status === 'EXPIRED') {
    notices.push(
      notice(
        'approval-expired',
        'information',
        'The override window has closed',
        `This request expired at ${formatInstant(approval.expiresAt)} and the ${original.text} verdict it sought to override stands. Raising a new request starts a new window.`,
      ),
    );
  }

  return {
    requestId: approval.requestId,
    verdictId: approval.verdictId,
    status: approval.status,
    statusText: APPROVAL_STATUS_TEXT[approval.status] ?? formatBucketLabel(approval.status),
    statusAppearance: APPROVAL_STATUS_APPEARANCE[approval.status] ?? 'default',
    summary: `Raised by ${approval.requester || NO_DATA} at ${formatInstant(approval.createdAt)}, over the ${original.text} verdict.`,
    justification: approval.justification,
    table: table(
      `Override request ${approval.requestId} for verdict ${approval.verdictId}`,
      ['Field', 'Value'],
      [
        row('status', ['Status', APPROVAL_STATUS_TEXT[approval.status] ?? formatBucketLabel(approval.status)]),
        row('requester', ['Requested by', approval.requester || NO_DATA]),
        row('original', ['Verdict being overridden', original.label]),
        row('protected', [
          'Protected area',
          approval.fromProtectedArea ? 'Yes — a project administrator must settle it' : 'No',
        ]),
        row('created', ['Raised at', formatInstant(approval.createdAt)]),
        row('expires', ['Window closes', formatInstant(approval.expiresAt)]),
        row('justification', ['Justification', approval.justification || NO_DATA]),
      ],
    ),
    pool: poolView(approval, viewerAccountId),
    controlsVisible: approval.status === 'PENDING',
    approveControl: {
      id: `idg-approve-${approval.requestId}`,
      label: 'Approve override',
      name: `Approve the override of the ${original.text} verdict ${approval.verdictId}`,
    },
    rejectControl: {
      id: `idg-reject-${approval.requestId}`,
      label: 'Reject override',
      name: `Reject the override of the ${original.text} verdict ${approval.verdictId}`,
    },
    notices,
  };
};

/* -------------------------------------------------------------------------- */
/* The justification counter                                                  */
/* -------------------------------------------------------------------------- */

export interface JustificationCounterView {
  readonly length: number;
  readonly minimum: number;
  readonly remaining: number;
  readonly meetsMinimum: boolean;
  /** The counter as text, bound to the field through its helper message. */
  readonly counterText: string;
  readonly message: string;
  readonly appearance: 'helper' | 'error';
}

/**
 * The live character counter on the override form (Req 12.1, 15.3).
 *
 * The count is over the trimmed value, because that is what the core measures; a field of twenty
 * spaces would otherwise show as satisfied and then be refused `JUSTIFICATION_TOO_SHORT`.
 * The counter never blocks submission on its own — the service's rule is the one that decides —
 * it just stops the form from inviting a refusal.
 */
export const justificationCounterView = (value: string): JustificationCounterView => {
  const length = (typeof value === 'string' ? value : '').trim().length;
  const remaining = Math.max(0, MIN_JUSTIFICATION_LENGTH - length);
  const meetsMinimum = length >= MIN_JUSTIFICATION_LENGTH;

  return {
    length,
    minimum: MIN_JUSTIFICATION_LENGTH,
    remaining,
    meetsMinimum,
    counterText: `${formatCount(length)} of at least ${formatCount(MIN_JUSTIFICATION_LENGTH)} characters`,
    message: meetsMinimum
      ? 'Long enough. This text is recorded on the audit trail with your account id.'
      : `${formatPlural(remaining, 'character')} more needed. The override rules refuse a justification under ${formatCount(MIN_JUSTIFICATION_LENGTH)} characters.`,
    appearance: meetsMinimum ? 'helper' : 'error',
  };
};

/* -------------------------------------------------------------------------- */
/* One verdict, as a card                                                     */
/* -------------------------------------------------------------------------- */

export interface ExplanationSectionView {
  readonly template: string;
  readonly narrative: string | null;
  readonly narrativeNotice: NoticeView | null;
  readonly suggestions: readonly string[];
  readonly citations: readonly { readonly key: string; readonly title: string; readonly url: string | null; readonly detail: string }[];
  readonly evidenceTable: TableView;
}

/**
 * The Path_To_Allow for an ASK or BLOCK verdict, as the panel says it (Req 25.16).
 *
 * Exactly one of three readings, each in words: removals that would make the verdict less
 * restrictive (with what was held), "no path to ALLOW" with the rule that decided, or "not
 * available". The panel never works one out itself; it reports what the backend stored.
 */
export interface PathToAllowSectionView {
  readonly heading: string;
  readonly status: PathToAllowView['status'];
  /** One sentence that states the reading, readable without the table. */
  readonly summary: string;
  /** The alternatives, in the order the analyzer ranked them; null unless there are some. */
  readonly alternatives: TableView | null;
  /** The components held at their recorded values, spelled out; null when none were named. */
  readonly heldText: string | null;
  readonly notices: readonly NoticeView[];
  /** Always present: this is advice about a plan, not a decision. */
  readonly advisory: string;
}

export interface VerdictCardView {
  readonly verdictId: string;
  readonly recordId: string;
  readonly action: ActionView;
  readonly scoreText: string;
  /** The score as a sentence, so it is readable without reading the table header. */
  readonly scoreLabel: string;
  readonly heading: string;
  readonly facts: TableView;
  readonly components: TableView;
  readonly reasonCodes: readonly string[];
  readonly reasonCodeText: string;
  readonly partialContext: PartialContextView;
  readonly explanation: ExplanationSectionView | null;
  /** Null for ALLOW; for ASK and BLOCK, the alternatives, "no path to ALLOW", or "not available". */
  readonly pathToAllow: PathToAllowSectionView | null;
  readonly approval: ApprovalSectionView | null;
  readonly notices: readonly NoticeView[];
  /** True when the viewer can raise an override: an ASK or BLOCK with nothing on file yet. */
  readonly canRequestOverride: boolean;
  readonly requestControl: ControlView;
}

const HELD_COMPONENT_NAMES: Record<ComponentKey, string> = {
  scope: 'scope divergence',
  criteria: 'criteria coverage',
  blast: 'blast radius',
};

/**
 * The Path_To_Allow section for one verdict (Req 25.16), or null when there is none to show
 * (an ALLOW verdict, or a response that carried no field).
 *
 * Every number and path is read off the stored result. The one sentence of interpretation is the
 * "less restrictive" claim, which is the analyzer's own invariant: each listed action ranks below
 * the verdict's.
 */
export const pathToAllowSectionView = (
  pathToAllow: PathToAllowView | null | undefined,
  verdictAction: VerdictAction,
  subject: string,
): PathToAllowSectionView | null => {
  if (pathToAllow == null) {
    return null;
  }
  const original = actionView(verdictAction);
  const heading = 'Path to ALLOW';
  if (pathToAllow.status === 'NOT_AVAILABLE') {
    return {
      heading,
      status: 'NOT_AVAILABLE',
      summary: `Path to ALLOW: ${pathToAllow.message}. No path was computed or stored for this ${original.text} verdict.`,
      alternatives: null,
      heldText: null,
      notices: [],
      advisory: pathToAllow.advisory,
    };
  }
  const held = (pathToAllow.held ?? []).map((key) => HELD_COMPONENT_NAMES[key] ?? key);
  const heldText =
    held.length === 0
      ? null
      : `Held at the values recorded for this verdict: ${formatList(held)}. These were not re-evaluated.`;
  if (pathToAllow.status === 'NO_PATH_TO_ALLOW') {
    return {
      heading,
      status: 'NO_PATH_TO_ALLOW',
      summary: `No path to ALLOW: removing changed paths does not make this ${original.text} less restrictive. It was decided by ${formatBucketLabel(pathToAllow.decidingRule)}${
        pathToAllow.reasonCodes.length === 0
          ? '.'
          : `, with reason codes ${formatList(pathToAllow.reasonCodes.map((code) => formatBucketLabel(code)))}.`
      }`,
      alternatives: null,
      heldText,
      notices: [],
      advisory: pathToAllow.advisory,
    };
  }
  const notices: NoticeView[] = [];
  if (pathToAllow.truncatedCandidates) {
    notices.push(
      notice(
        'path-to-allow-bounded',
        'information',
        'The search was bounded',
        'More than 12 changed paths were candidates for removal, so only the first 12 in alphabetical order were searched. Other removals may also help.',
      ),
    );
  }
  const count = pathToAllow.alternatives.length;
  return {
    heading,
    status: 'ALTERNATIVES',
    summary: `Path to ALLOW: ${formatPlural(count, 'way')} to make this ${original.text} less restrictive by removing changed paths from the plan.`,
    alternatives: table(
      `Ways to make ${subject} less restrictive`,
      ['Remove these paths', 'Result', 'Drift score after', 'Paths left'],
      pathToAllow.alternatives.map((alternative, index) =>
        row(`alternative-${index}`, [
          formatList(alternative.removedPaths),
          actionView(alternative.action).label,
          formatScore(alternative.driftScore),
          formatCount(alternative.remainingPathCount),
        ]),
      ),
      'No alternatives were stored.',
    ),
    heldText,
    notices,
    advisory: pathToAllow.advisory,
  };
};

const explanationSection = (
  verdict: PanelVerdictView,
): ExplanationSectionView | null => {
  const explanation = verdict.explanation;

  if (explanation == null) {
    return null;
  }

  const evidence = explanation.evidence;

  return {
    template: explanation.template,
    narrative: explanation.narrative ?? null,
    narrativeNotice:
      explanation.narrative == null && explanation.narrativeOmittedReason != null
        ? notice(
            'narrative-omitted',
            'information',
            'No AI summary for this verdict',
            `The deterministic explanation above is complete. The optional summary was not produced: ${formatBucketLabel(explanation.narrativeOmittedReason)}.`,
          )
        : null,
    suggestions: explanation.suggestions,
    citations: explanation.citations.map((citation) => ({
      key: citation.ref,
      title: citation.title,
      url: citation.url ?? null,
      detail: `${formatBucketLabel(citation.category)}${
        citation.criterionIds.length === 0
          ? ''
          : ` · ${formatPlural(citation.criterionIds.length, 'criterion', 'criteria')}`
      }`,
    })),
    evidenceTable: table(
      `Evidence behind verdict ${verdict.verdictId}`,
      ['Evidence', 'Found', 'Detail'],
      [
        row('out-of-scope', [
          'Changed paths outside the declared areas',
          formatCount(evidence.outOfScopePathTotal),
          formatList(evidence.outOfScopePaths),
        ]),
        row('unaddressed', [
          'Acceptance criteria not addressed',
          formatCount(evidence.unaddressedCriteriaTotal),
          formatList(evidence.unaddressedCriteria.map((criterion) => criterion.id)),
        ]),
        row('partial-criteria', [
          'Acceptance criteria partly addressed',
          formatCount(evidence.partialCriteriaTotal),
          formatList(evidence.partialCriteria.map((criterion) => criterion.id)),
        ]),
        row('teams', [
          'Non-owning teams reached',
          formatCount(evidence.impactedTeamTotal),
          formatList(evidence.impactedTeams),
        ]),
        row('coverage', [
          'Criteria coverage assessed by',
          evidence.coverageProvider == null ? NO_DATA : formatBucketLabel(evidence.coverageProvider),
          evidence.coverageModel ?? '—',
        ]),
      ],
    ),
  };
};

/**
 * One stored Verdict as the panel renders it (Req 15.2).
 *
 * `contractVersionInForce` is the version the page is showing. When the Verdict cites an older
 * one, the explanation beside it quotes criteria that were not the ones scored, and that is a
 * notice rather than a footnote: the whole point of the explanation is to say what the decision
 * rested on.
 */
export const verdictCardView = (
  verdict: PanelVerdictView,
  contractVersionInForce: number,
): VerdictCardView => {
  const action = actionView(verdict.action);
  const notices: NoticeView[] = [];
  const partialContext = partialContextView(verdict);

  if (!verdict.explanationMatchesContractVersion) {
    notices.push(
      notice(
        'contract-version-mismatch',
        'warning',
        'This verdict was scored against an earlier contract version',
        `The verdict cites contract version ${formatCount(verdict.contractVersion)}; version ${formatCount(contractVersionInForce)} is in force. The explanation and criteria shown here are rendered from the version in force, so they are not the ones this verdict was scored against.`,
      ),
    );
  }

  if (verdict.driftScore === 'UNAVAILABLE') {
    notices.push(
      notice(
        'score-unavailable',
        'information',
        'No drift score could be computed',
        `The composite score was unavailable, so this ${action.text} came from the decision chain's fallback rather than from a threshold. It is not a score of zero.`,
      ),
    );
  }

  if (verdict.explanation == null) {
    notices.push(
      notice(
        'explanation-missing',
        'information',
        'The explanation could not be rendered',
        'The verdict, its score and its reason codes are unaffected; only the written explanation is missing.',
      ),
    );
  }

  if (verdict.writeBackState === 'WRITE_BACK_PENDING') {
    notices.push(
      notice(
        'write-back-pending',
        'information',
        'The Jira comment for this verdict is still queued',
        'The decision is recorded. Writing it back to the work item has not completed yet.',
      ),
    );
  }

  if (partialContext.notice !== null) {
    notices.push(partialContext.notice);
  }

  const reasonCodes = verdict.reasonCodes.map((code) => formatBucketLabel(code));

  return {
    verdictId: verdict.verdictId,
    recordId: verdict.recordId,
    action,
    scoreText: formatScore(verdict.driftScore),
    scoreLabel: `Drift score ${formatScore(verdict.driftScore)}`,
    heading: `${action.label} · drift score ${formatScore(verdict.driftScore)} · ${formatInstant(verdict.createdAt)}`,
    facts: table(
      `Verdict ${verdict.verdictId}: how it was decided`,
      ['Field', 'Value'],
      [
        row('action', ['Verdict', action.label]),
        row('score', ['Drift score', formatScore(verdict.driftScore)]),
        row('rule', ['Decided by', formatBucketLabel(verdict.decidingRule)]),
        row('authorship', ['Authorship', formatBucketLabel(verdict.authorshipType)]),
        row('phase', [
          'Phase',
          verdict.preflight ? 'Pre-flight — scored before the change existed' : 'On a change',
        ]),
        row('surface', ['Requested from', formatBucketLabel(verdict.surface)]),
        row('coverage', [
          'Criteria coverage by',
          verdict.coverageProvider === 'EXCLUDED'
            ? COMPONENT_EXCLUDED
            : `${formatBucketLabel(verdict.coverageProvider)}${verdict.coverageModel == null ? '' : ` (${verdict.coverageModel})`}`,
        ]),
        row('contract', [
          'Contract version scored',
          `${formatCount(verdict.contractVersion)}${
            verdict.explanationMatchesContractVersion
              ? ' (in force)'
              : ` (version ${formatCount(contractVersionInForce)} is now in force)`
          }`,
        ]),
        row('config', ['Configuration version', formatCount(verdict.configVersion)]),
        row('created', ['Decided at', formatInstant(verdict.createdAt)]),
        row('matched', ['Policy rules matched', formatList(verdict.matchedRules)]),
        row('preflight-links', [
          'Linked pre-flight decisions',
          formatList(verdict.linkedPreflightIds),
        ]),
        row('record', ['Decision record', verdict.recordId || NO_DATA]),
      ],
    ),
    components: componentTable(verdict.componentScores, `verdict ${verdict.verdictId}`),
    reasonCodes,
    reasonCodeText: formatList(reasonCodes),
    partialContext,
    explanation: explanationSection(verdict),
    pathToAllow: pathToAllowSectionView(
      verdict.pathToAllow,
      verdict.action,
      `verdict ${verdict.verdictId}`,
    ),
    approval: null,
    notices,
    canRequestOverride:
      (verdict.action === 'ASK' || verdict.action === 'BLOCK') &&
      (verdict.approval == null || verdict.approval.status === 'EXPIRED'),
    requestControl: {
      id: `idg-request-${verdict.verdictId}`,
      label: 'Request an override',
      name: `Request an override of the ${action.text} verdict ${verdict.verdictId}`,
    },
  };
};

/** The card with its approval section attached, which needs the viewer to render the pool. */
export const verdictCardWithApproval = (
  verdict: PanelVerdictView,
  contractVersionInForce: number,
  viewerAccountId: string,
): VerdictCardView => {
  const card = verdictCardView(verdict, contractVersionInForce);

  return {
    ...card,
    approval:
      verdict.approval == null ? null : approvalSectionView(verdict.approval, viewerAccountId),
  };
};

/* -------------------------------------------------------------------------- */
/* The contract                                                               */
/* -------------------------------------------------------------------------- */

const PROVENANCE_TEXT: Record<string, string> = {
  CACHE: 'Served from the cache — nothing has changed since this version',
  REUSED: 'Reused — a fresh assembly produced the same content as this version',
  CREATED: 'Newly appended — this assembly added a version to the lineage',
  UNPERSISTED: 'Not stored — the work item read came back incomplete, so this version was not kept',
};

export interface ContractSectionView {
  readonly heading: string;
  /** The short form for the lozenge. The lozenge content is always this word, never a colour. */
  readonly statusLabel: string;
  /** The same status spelled out, rendered as text beside the lozenge. */
  readonly statusText: string;
  readonly statusAppearance: LozengeAppearance;
  readonly facts: TableView;
  readonly sources: TableView;
  readonly criteria: TableView;
  readonly areas: TableView;
  readonly completeness: CompletenessView;
  readonly notices: readonly NoticeView[];
}

/** The Intent_Contract in force, with its sources, criteria and declared areas (Req 15.1). */
export const contractSectionView = (contract: PanelContractView): ContractSectionView => {
  const notices: NoticeView[] = [];
  const subject = formatContractVersion(contract.workItemKey, contract.version);

  if (contract.status === 'INSUFFICIENT_INTENT') {
    notices.push(
      notice(
        'insufficient-intent',
        'warning',
        'This work item declares too little to score against',
        'No description, no acceptance criteria and no linked sources were found, so there is nothing for a change to diverge from. Add intent to the work item, then refresh.',
      ),
    );
  }

  if (!contract.hashVerified) {
    notices.push(
      notice(
        'hash-unverified',
        'error',
        'This stored version does not match its own hash',
        'The content hash does not describe the content, so the lineage is damaged. Treat the contract below as unverified and report this.',
      ),
    );
  }

  if (contract.provenance === 'UNPERSISTED') {
    notices.push(
      notice(
        'unpersisted',
        'warning',
        'This contract was not stored',
        'The work item read came back incomplete, so the assembly was returned for display but not added to the lineage. Refresh once the read recovers.',
      ),
    );
  }

  return {
    heading: subject,
    statusLabel: contract.status === 'OK' ? 'Intent declared' : 'Insufficient intent',
    statusText:
      contract.status === 'OK'
        ? 'Intent declared: there is something here for a change to diverge from.'
        : 'Insufficient intent — nothing to score against.',
    statusAppearance: contract.status === 'OK' ? 'success' : 'moved',
    facts: table(
      `Intent contract facts for ${subject}`,
      ['Field', 'Value'],
      [
        row('version', [
          'Version',
          `${formatCount(contract.version)}${
            contract.previousVersion == null
              ? ' (the first version)'
              : ` (previous: ${formatCount(contract.previousVersion)})`
          }`,
        ]),
        row('status', [
          'Status',
          contract.status === 'OK' ? 'Intent declared' : 'Insufficient intent',
        ]),
        row('provenance', [
          'Where this version came from',
          PROVENANCE_TEXT[contract.provenance] ?? formatBucketLabel(contract.provenance),
        ]),
        row('hash', [
          'Content hash',
          `${formatHash(contract.contentHash)}${contract.hashVerified ? ' (verified)' : ' (NOT VERIFIED)'}`,
        ]),
        row('assembled', ['Assembled at', formatInstant(contract.assembledAt)]),
        row('amended', ['Amended by', contract.amendedBy ?? '— never amended by hand']),
        row('team', ['Owning team', contract.owningTeamAri ?? NO_DATA]),
        row('goals', ['Goals', formatList(contract.goals.map((goal) => goal.title))]),
        row('dependencies', [
          'Dependencies',
          formatList(
            contract.dependencies.map(
              (dependency) => dependency.workItemAri ?? dependency.serviceAri ?? '',
            ),
          ),
        ]),
        row('prior', [
          'Prior decisions considered',
          formatCount(contract.priorDecisionRecordIds.length),
        ]),
      ],
    ),
    sources: table(
      `Intent sources for ${subject}`,
      ['Source', 'Category', 'Read at'],
      contract.intentSources.map((source, index) =>
        row(`${source.ref}-${index}`, [
          source.title || source.ref,
          formatBucketLabel(source.category),
          formatInstant(source.retrievedAt),
        ]),
      ),
      'No intent sources were retrieved for this work item.',
    ),
    criteria: table(
      `Acceptance criteria for ${subject}`,
      ['Id', 'Criterion', 'From source'],
      contract.acceptanceCriteria.map((criterion, index) =>
        row(`${criterion.id}-${index}`, [criterion.id, criterion.text, criterion.sourceRef]),
      ),
      'No acceptance criteria were extracted from this work item.',
    ),
    areas: table(
      `Declared areas for ${subject}`,
      ['Kind', 'Area', 'From source'],
      contract.declaredAreas.map((area, index) =>
        row(`${area.value}-${index}`, [
          formatBucketLabel(area.kind),
          area.value,
          area.sourceRef,
        ]),
      ),
      'No declared areas, so every changed path counts as out of scope.',
    ),
    completeness: completenessView(contract.completeness, subject),
    notices,
  };
};

/* -------------------------------------------------------------------------- */
/* Scoring                                                                    */
/* -------------------------------------------------------------------------- */

export interface ScoreResultView {
  readonly action: ActionView;
  readonly scoreText: string;
  readonly heading: string;
  readonly sourceText: string;
  readonly facts: TableView;
  readonly components: TableView;
  readonly reasonCodes: readonly string[];
  readonly completeness: CompletenessView | null;
  readonly template: string;
  readonly narrative: string | null;
  readonly suggestions: readonly string[];
  /** Null for ALLOW; for ASK and BLOCK, the alternatives, "no path to ALLOW", or "not available". */
  readonly pathToAllow: PathToAllowSectionView | null;
  readonly notices: readonly NoticeView[];
  /** True when an ASK or BLOCK was returned, so the override form is worth offering. */
  readonly overridable: boolean;
  readonly verdictId: string;
}

/** One scoring run, as the panel renders it (Req 15.2, 4.1, 4.2). */
export const scoreResultView = (result: PanelScoreResult): ScoreResultView => {
  const action = actionView(result.action);
  const notices: NoticeView[] = [];
  const subject = `verdict ${result.verdict.id}`;

  if (result.driftScore === 'UNAVAILABLE') {
    notices.push(
      notice(
        'score-unavailable',
        'information',
        'No drift score could be computed',
        `This ${action.text} came from the decision chain's fallback rather than from a threshold. It is not a score of zero.`,
      ),
    );
  }

  if (result.budgetExceeded) {
    notices.push(
      notice(
        'budget-exceeded',
        'warning',
        'The scoring budget ran out',
        'Part of the pipeline was skipped and the verdict was decided on what had been gathered. The reason codes say which part.',
      ),
    );
  }

  if (result.engineError) {
    notices.push(
      notice(
        'engine-error',
        'warning',
        'The scoring run hit an internal error',
        'A verdict was still produced, by the fail-safe path rather than the full pipeline. It never resolves to ALLOW on an error.',
      ),
    );
  }

  if (!result.persisted) {
    notices.push(
      notice(
        'not-persisted',
        'warning',
        'This verdict was not recorded',
        'The decision record could not be stored, so this result will not appear in the history below or on the dashboard.',
      ),
    );
  }

  if (result.contractStatus === 'INSUFFICIENT_INTENT') {
    notices.push(
      notice(
        'insufficient-intent',
        'warning',
        'There was too little declared intent to score against',
        'The work item declares no description, criteria or linked sources, so this verdict rests on the absence of intent rather than on a divergence from it.',
      ),
    );
  }

  if (result.changedPathsCompleteness?.state === 'POSSIBLY_OMITTED') {
    notices.push(
      notice(
        'paths-omitted',
        'warning',
        'The changed-path list may be incomplete',
        `Development information did not return the full list (${formatBucketLabel(result.changedPathsCompleteness.reason)}). Paste the paths you know about to score the change on a complete list.`,
      ),
    );
  }

  const completeness =
    result.completeness == null ? null : completenessView(result.completeness, subject);

  if (completeness?.warning != null) {
    notices.push(completeness.warning);
  }

  return {
    action,
    scoreText: formatScore(result.driftScore),
    heading: `${action.label} · drift score ${formatScore(result.driftScore)}`,
    sourceText:
      result.source === 'PULL_REQUEST'
        ? `Scored from the linked pull request, over ${formatPlural(result.changedPathCount, 'changed path')}.`
        : `Scored as pre-flight, over ${formatPlural(result.changedPathCount, 'planned path')}. No change exists yet.`,
    facts: table(
      `Scoring result for ${subject}`,
      ['Field', 'Value'],
      [
        row('action', ['Verdict', action.label]),
        row('score', ['Drift score', formatScore(result.driftScore)]),
        row('rule', ['Decided by', formatBucketLabel(result.verdict.decidingRule)]),
        row('authorship', ['Authorship', formatBucketLabel(result.verdict.authorshipType)]),
        row('source', [
          'Scored from',
          result.source === 'PULL_REQUEST' ? 'The linked pull request' : 'Pasted pre-flight paths',
        ]),
        row('paths', ['Paths scored', formatCount(result.changedPathCount)]),
        row('contract', ['Contract version', formatCount(result.contractVersion)]),
        row('elapsed', ['Time taken', formatDurationMs(result.elapsedMs)]),
        row('record', [
          'Decision record',
          result.persisted ? (result.recordId ?? NO_DATA) : 'Not recorded',
        ]),
        row('writeback', [
          'Jira comment',
          result.writeBackQueued ? 'Queued' : 'Not queued',
        ]),
      ],
    ),
    components: componentTable(result.componentScores, subject),
    reasonCodes: result.reasonCodes.map((code) => formatBucketLabel(code)),
    completeness,
    template: result.explanation.template,
    narrative: result.explanation.narrative ?? null,
    suggestions: result.explanation.suggestions,
    pathToAllow: pathToAllowSectionView(result.pathToAllow, result.action, subject),
    notices,
    overridable: result.action === 'ASK' || result.action === 'BLOCK',
    verdictId: result.verdict.id,
  };
};

/* -------------------------------------------------------------------------- */
/* Linked pull requests                                                       */
/* -------------------------------------------------------------------------- */

export interface PullRequestListView {
  readonly options: readonly { readonly label: string; readonly value: string }[];
  readonly table: TableView;
  readonly notices: readonly NoticeView[];
  readonly available: boolean;
}

/**
 * The linked pull requests, or why there are none to show (Req 4.1).
 *
 * An omission is reported with its reason rather than as an empty list: "development information
 * exposed nothing" and "we could not ask" are different facts, and only one of them means the
 * viewer should paste paths instead.
 */
export const pullRequestListView = (list: PanelPullRequestList): PullRequestListView => {
  const notices: NoticeView[] = [];

  if (list.omitted) {
    notices.push(
      notice(
        'pr-omitted',
        'information',
        'Linked pull requests could not be read',
        `${formatBucketLabel(list.omissionReason ?? 'UNKNOWN')}. This is not the same as there being none. Paste the changed paths below to score the change anyway.`,
      ),
    );
  }

  if (list.truncated) {
    notices.push(
      notice(
        'pr-truncated',
        'information',
        'This list is partial',
        'More pull requests are linked to this work item than the panel lists. The newest are shown.',
      ),
    );
  }

  const unexposed = list.pullRequests.filter((pr) => !pr.changedPathsExposed).length;

  if (unexposed > 0) {
    notices.push(
      notice(
        'pr-paths-unexposed',
        'information',
        'Some pull requests exposed no file paths',
        `${formatPlural(unexposed, 'pull request')} came back without a changed-path list, so scoring one of those needs the paths pasted in.`,
      ),
    );
  }

  return {
    available: list.pullRequests.length > 0,
    options: list.pullRequests.map((pr) => ({
      label: `${pr.ref.repository} #${pr.ref.id}${pr.title == null ? '' : ` — ${pr.title}`}`,
      value: `${pr.ref.repository}#${pr.ref.id}`,
    })),
    table: table(
      `Pull requests linked to this work item`,
      ['Pull request', 'Status', 'Changed paths', 'Last update'],
      list.pullRequests.map((pr) =>
        row(`${pr.ref.repository}#${pr.ref.id}`, [
          `${pr.ref.repository} #${pr.ref.id}${pr.title == null ? '' : ` — ${pr.title}`}`,
          pr.status == null ? NO_DATA : formatBucketLabel(pr.status),
          pr.changedPathsExposed
            ? formatPlural(pr.changedPathTotal, 'path')
            : 'Not exposed — paste them to score this one',
          formatInstant(pr.lastUpdate),
        ]),
      ),
      'No pull requests are linked to this work item yet.',
    ),
    notices,
  };
};

/* -------------------------------------------------------------------------- */
/* Outcomes of the two write actions                                          */
/* -------------------------------------------------------------------------- */

/** What raising an override produced (Req 12.1, 12.9). */
export const approvalRequestNotices = (
  result: PanelApprovalRequestResult,
): readonly NoticeView[] => {
  const notices: NoticeView[] = [
    notice(
      'approval-raised',
      result.created ? 'success' : 'information',
      result.created ? 'Override request raised' : 'This request was already on file',
      result.created
        ? `Request ${result.approval.requestId} is pending until ${formatInstant(result.approval.expiresAt)}. ${
            result.approval.approvers.length === 0
              ? 'The approver pool came back empty.'
              : `${formatPlural(result.approval.approvers.length, 'approver')} can settle it.`
          }`
        : `An identical request for this verdict already exists, so nothing was duplicated. Its status is ${result.approval.status}.`,
    ),
  ];

  if (result.approval.routedToProjectAdmins) {
    notices.push(
      notice(
        'routed-admins',
        'information',
        'This request went to the project administrators',
        'The owning team supplied no approver pool, so the administrators are the fallback.',
      ),
    );
  }

  if (result.adminsUnresolved) {
    notices.push(
      notice(
        'admins-unresolved',
        'warning',
        'The administrator list could not be read',
        'The pool shown may be narrower than the people who can actually settle this. Eligibility is re-checked when a decision is submitted.',
      ),
    );
  }

  if (result.membershipUnresolved) {
    notices.push(
      notice(
        'membership-unresolved',
        'warning',
        'Team membership could not be read in full',
        'The pool shown may be narrower than the people who can actually settle this. Eligibility is re-checked when a decision is submitted.',
      ),
    );
  }

  return notices;
};

/** What settling an override produced (Req 12.7). */
export const approvalDecisionNotices = (
  result: PanelApprovalDecisionResult,
): readonly NoticeView[] => {
  const notices: NoticeView[] = [
    notice(
      'decision-settled',
      result.outcome === 'APPROVED' ? 'success' : 'information',
      result.outcome === 'APPROVED' ? 'Override approved' : 'Override rejected',
      `${result.outcome === 'APPROVED' ? 'Approved' : 'Rejected'} by ${result.approver || NO_DATA} at ${formatInstant(result.at)}, under ${formatBucketLabel(result.authority)} authority.${
        result.outcome === 'APPROVED'
          ? ''
          : ' The original verdict stands.'
      }`,
    ),
  ];

  if (!result.recorded) {
    notices.push(
      notice(
        'decision-unrecorded',
        'warning',
        'The audit append did not complete',
        'The decision stands, but it is not on the audit trail yet. The append is retried; report it if the decision does not appear in the history.',
      ),
    );
  }

  if (!result.writeBackEnqueued) {
    notices.push(
      notice(
        'decision-writeback',
        'information',
        'The Jira comment is not queued',
        'The decision is settled. Writing it back to the work item has not been queued, so the comment may not appear.',
      ),
    );
  }

  return notices;
};

/* -------------------------------------------------------------------------- */
/* Page-level notices                                                         */
/* -------------------------------------------------------------------------- */

/** Notices about the load itself: a fallback configuration, a spent budget (Req 9.5, 11.1). */
export const loadNotices = (
  configFallback: boolean,
  budget: PanelBudgetView,
): readonly NoticeView[] => {
  const notices: NoticeView[] = [];

  if (configFallback) {
    notices.push(
      notice(
        'config-fallback',
        'information',
        'The site configuration could not be read',
        'The weights and thresholds quoted in the explanations below are the shipped defaults, not this installation\u2019s own.',
      ),
    );
  }

  if (budget.exceeded) {
    notices.push(
      notice(
        'budget-spent',
        'warning',
        'The panel ran out of time while loading',
        `The ${formatDurationMs(budget.budgetMs)} budget for one panel load was spent, so part of what you asked for was not read. What is shown is accurate; it is not complete.`,
      ),
    );
  }

  return notices;
};
