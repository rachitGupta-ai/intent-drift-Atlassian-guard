/**
 * The shapes `src/surfaces/panel/resolver.ts` returns, as the panel UI consumes them
 * (Req 15.1–15.6).
 *
 * This mirrors the resolver rather than importing it, for the same reason
 * `static/dashboard/src/types.ts` does: the UI is bundled separately from the backend by the
 * Forge CLI, and importing a module that pulls in the contract builder, the audit store and the
 * verdict service would drag the whole service layer into the browser bundle.
 *
 * The mirror is not maintained by hand-checking. `test/panel/panelView.test.ts` assigns the real
 * resolver response types into these ones, so a backend field that changed type or disappeared
 * fails `npm run build` instead of rendering `undefined` on the page.
 *
 * Two deliberate differences from the resolver's own types:
 *
 * - **Records are `Partial`.** `PanelCompletenessView.categories` is typed
 *   `Record<CompletenessCategory, CompletenessEntry>` in the resolver but is `{}` when the
 *   contract carried no completeness report, and `componentScores` can likewise arrive short of a
 *   key. A total record would tell this code every key is present and let a missing one render as
 *   `undefined`; `Partial` makes the renderer handle the gap.
 * - **Open vocabularies are `string`.** Reason codes, deciding rules, approval refusal codes and
 *   source categories are formatted, never switched on, and a new backend code must render as
 *   prose rather than fail to typecheck here.
 */

/* -------------------------------------------------------------------------- */
/* Closed vocabularies the UI switches on                                     */
/* -------------------------------------------------------------------------- */

/** Ordered least to most restrictive, as the core orders them. */
export type VerdictAction = 'ALLOW' | 'ASK' | 'BLOCK';

/** A composite score in [0, 1], or `UNAVAILABLE` when no score could be computed (Req 11.5). */
export type DriftScoreValue = number | 'UNAVAILABLE';

export type ComponentKey = 'scope' | 'criteria' | 'blast';

/** The seven categories the Context_Completeness report covers (Req 3.1). */
export type CompletenessCategory =
  | 'WORK_ITEM'
  | 'PARENT_EPIC'
  | 'CONFLUENCE_PAGES'
  | 'LINKED_WORK_ITEMS'
  | 'GOALS'
  | 'TEAM_OWNERSHIP'
  | 'DEPENDENCIES';

export type CompletenessState = 'RETRIEVED' | 'EMPTY' | 'POSSIBLY_OMITTED';

export type OmissionReason = 'MISSING_SCOPE' | 'NO_PERMISSION' | 'TRANSIENT_ERROR' | null;

export type ContractStatus = 'OK' | 'INSUFFICIENT_INTENT';

export type ContractProvenance = 'CACHE' | 'REUSED' | 'CREATED' | 'UNPERSISTED';

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED';

export type AuthorshipType = 'HUMAN' | 'AGENT' | 'MIXED';

export type Surface = 'PANEL' | 'ACTION' | 'MCP' | 'ASYNC';

export type WriteBackState = 'DONE' | 'WRITE_BACK_PENDING';

export type CoverageProviderKind = 'FORGE_LLM' | 'DETERMINISTIC' | 'STUB';

export type ChangeSetSource = 'PULL_REQUEST' | 'PREFLIGHT';

/** The three refusal kinds, which the page must never collapse into one (Req 15.6). */
export type PanelOutcome = 'DENIED' | 'REFUSED' | 'FAILED';

export type PanelDenial =
  | 'BROWSE_DENIED'
  | 'EDIT_DENIED'
  | 'PERMISSION_UNDETERMINED'
  | 'AGENT_MUTATION_REJECTED';

export type PanelFailure = 'INVALID_INPUT' | 'VIEWER_UNRESOLVED' | 'UNAVAILABLE' | 'ENGINE_ERROR';

/* -------------------------------------------------------------------------- */
/* Contract                                                                   */
/* -------------------------------------------------------------------------- */

export interface IntentSourceView {
  readonly ref: string;
  readonly category: string;
  readonly title: string;
  readonly retrievedAt: string;
}

export interface AcceptanceCriterionView {
  readonly id: string;
  readonly text: string;
  readonly sourceRef: string;
}

export interface DeclaredAreaView {
  readonly kind: string;
  readonly value: string;
  readonly sourceRef: string;
}

export interface IntentGoalView {
  readonly ari: string;
  readonly title: string;
}

export interface IntentDependencyView {
  readonly workItemAri?: string;
  readonly serviceAri?: string;
}

export interface CompletenessEntryView {
  readonly state: CompletenessState;
  readonly reason: OmissionReason;
}

export interface PanelOmission {
  readonly category: CompletenessCategory;
  readonly reason: OmissionReason;
}

export interface PanelCompletenessView {
  readonly partial: boolean;
  readonly categories: Partial<Record<CompletenessCategory, CompletenessEntryView>>;
  readonly omitted: readonly PanelOmission[];
  /** The sentence every surface shows for a partial retrieval, or null (Req 3.4). */
  readonly warning: string | null;
}

export interface PanelContractView {
  readonly workItemKey: string;
  readonly version: number;
  readonly contentHash: string;
  readonly status: ContractStatus;
  readonly intentSources: readonly IntentSourceView[];
  readonly acceptanceCriteria: readonly AcceptanceCriterionView[];
  readonly declaredAreas: readonly DeclaredAreaView[];
  readonly goals: readonly IntentGoalView[];
  readonly dependencies: readonly IntentDependencyView[];
  readonly owningTeamAri?: string;
  readonly priorDecisionRecordIds: readonly string[];
  readonly completeness: PanelCompletenessView;
  readonly amendedBy?: string;
  readonly assembledAt: string;
  readonly provenance: ContractProvenance;
  /** False when a stored version's hash does not describe its content. */
  readonly hashVerified: boolean;
  readonly previousVersion: number | null;
}

/* -------------------------------------------------------------------------- */
/* Explanation                                                                */
/* -------------------------------------------------------------------------- */

export interface SourceCitationView {
  readonly ref: string;
  readonly title: string;
  readonly category: string;
  /** Set only when `ref` is an http(s) link; an ARI is an identity, not a destination. */
  readonly url?: string;
  readonly criterionIds: readonly string[];
}

export interface CriterionReferenceView {
  readonly id: string;
  readonly text: string;
  readonly sourceRef?: string;
}

export interface ExplanationEvidenceView {
  readonly outOfScopePaths: readonly string[];
  readonly outOfScopePathTotal: number;
  readonly unaddressedCriteria: readonly CriterionReferenceView[];
  readonly unaddressedCriteriaTotal: number;
  readonly partialCriteria: readonly CriterionReferenceView[];
  readonly partialCriteriaTotal: number;
  readonly impactedTeams: readonly string[];
  readonly impactedTeamTotal: number;
  /** Completeness categories reported `POSSIBLY_OMITTED` behind a PARTIAL_CONTEXT verdict. */
  readonly partialContextCategories: readonly string[];
  readonly coverageProvider?: CoverageProviderKind;
  readonly coverageModel?: string;
}

export interface ExplanationView {
  readonly template: string;
  readonly narrative?: string;
  readonly citations: readonly SourceCitationView[];
  readonly suggestions: readonly string[];
  readonly evidence: ExplanationEvidenceView;
  readonly narrativeOmittedReason?: string;
}

/* -------------------------------------------------------------------------- */
/* Verdicts and approvals                                                     */
/* -------------------------------------------------------------------------- */

export interface ComponentScoreView {
  readonly value: number | 'EXCLUDED';
  readonly reason?: string;
}

export interface PanelApprovalView {
  readonly requestId: string;
  readonly verdictId: string;
  readonly status: ApprovalStatus;
  readonly requester: string;
  readonly justification: string;
  readonly originalAction: VerdictAction;
  readonly fromProtectedArea: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly approvers: readonly string[];
  readonly routedToProjectAdmins: boolean;
  readonly excluded: readonly string[];
  /**
   * A display hint, never an authorization (Req 15.3). A project administrator may be absent from
   * the recomputed pool and still able to approve, so the page may not use this to withhold a
   * control: `ApprovalService.approve` re-checks and is the only thing that decides.
   */
  readonly viewerInApproverPool: boolean;
  /** False when the pool could not be recomputed, which is not the same as an empty pool. */
  readonly eligibilityResolved: boolean;
}

/** One removal that would make a verdict less restrictive (Req 25.8). */
export interface PathAlternativeView {
  readonly removedPaths: readonly string[];
  readonly remainingPathCount: number;
  readonly driftScore: DriftScoreValue;
  readonly action: VerdictAction;
  readonly reachesAllow: boolean;
  readonly decidingRule: string;
}

/**
 * The Path_To_Allow for an ASK or BLOCK verdict (Req 25.16): alternatives, "no path to ALLOW" with
 * the deciding rule, or not available. `held` names the components the advice assumed.
 */
export type PathToAllowView =
  | {
      readonly status: 'ALTERNATIVES';
      readonly held: readonly ComponentKey[];
      readonly alternatives: readonly PathAlternativeView[];
      readonly truncatedCandidates: boolean;
      readonly advisory: string;
    }
  | {
      readonly status: 'NO_PATH_TO_ALLOW';
      readonly held: readonly ComponentKey[];
      readonly decidingRule: string;
      readonly reasonCodes: readonly string[];
      readonly advisory: string;
    }
  | {
      readonly status: 'NOT_AVAILABLE';
      readonly message: string;
      readonly advisory: string;
    };

export interface PanelVerdictView {
  readonly verdictId: string;
  readonly recordId: string;
  readonly action: VerdictAction;
  readonly driftScore: DriftScoreValue;
  readonly componentScores: Partial<Record<ComponentKey, ComponentScoreView>>;
  readonly reasonCodes: readonly string[];
  readonly matchedRules: readonly string[];
  readonly decidingRule: string;
  readonly authorshipType: AuthorshipType;
  readonly preflight: boolean;
  readonly surface: Surface;
  readonly coverageProvider: CoverageProviderKind | 'EXCLUDED';
  readonly coverageModel?: string;
  readonly contractVersion: number;
  readonly configVersion: number;
  readonly createdAt: string;
  readonly writeBackState: WriteBackState;
  readonly linkedPreflightIds: readonly string[];
  readonly explanation: ExplanationView | null;
  /** False when the explanation quotes a newer contract than the Verdict was scored against. */
  readonly explanationMatchesContractVersion: boolean;
  /** Null for ALLOW. Optional so a response from before this field existed still renders. */
  readonly pathToAllow?: PathToAllowView | null;
  readonly approval: PanelApprovalView | null;
}

export interface PanelHistoryView {
  readonly scanned: number;
  readonly readable: number;
  readonly rendered: number;
  readonly truncated: boolean;
  readonly withheldRecords: number;
  readonly deniedWorkItems: number;
  readonly undeterminedWorkItems: number;
  readonly unattributedRecords: number;
  readonly recordsWithheld: boolean;
  /** False when the budget was spent before the trail was read. */
  readonly loaded: boolean;
}

export interface PanelBudgetView {
  readonly budgetMs: number;
  readonly remainingMs: number;
  readonly exceeded: boolean;
}

export interface PanelData {
  readonly workItemKey: string;
  readonly viewerAccountId: string;
  readonly contract: PanelContractView;
  readonly verdicts: readonly PanelVerdictView[];
  readonly history: PanelHistoryView;
  readonly configVersion: number;
  readonly configFallback: boolean;
  readonly budget: PanelBudgetView;
}

export interface PanelRefreshResult {
  readonly workItemKey: string;
  readonly contract: PanelContractView;
  readonly amended: boolean;
}

/* -------------------------------------------------------------------------- */
/* Pull requests and scoring                                                  */
/* -------------------------------------------------------------------------- */

export interface PullRequestRefView {
  readonly provider: 'bitbucket' | 'github' | 'other';
  readonly repository: string;
  readonly id: string;
  readonly url: string;
  readonly ari?: string;
}

export interface PanelPullRequestView {
  readonly ref: PullRequestRefView;
  readonly title: string | null;
  readonly status: string | null;
  readonly lastUpdate: string | null;
  readonly changedPaths: readonly string[];
  readonly changedPathTotal: number;
  /** False when development information exposed no paths, so the panel must ask for them. */
  readonly changedPathsExposed: boolean;
}

export interface PanelPullRequestList {
  readonly issueId: string;
  readonly pullRequests: readonly PanelPullRequestView[];
  readonly truncated: boolean;
  readonly omitted: boolean;
  readonly omissionReason: OmissionReason;
}

export interface VerdictRecordView {
  readonly id: string;
  readonly action: VerdictAction;
  readonly driftScore: DriftScoreValue;
  readonly componentScores: Partial<Record<ComponentKey, ComponentScoreView>>;
  readonly matchedRules: readonly string[];
  readonly reasonCodes: readonly string[];
  readonly decidingRule: string;
  readonly contractVersion: number;
  readonly contractHash: string;
  readonly changeSetHash: string;
  readonly configVersion: number;
  readonly authorshipType: AuthorshipType;
  readonly preflight: boolean;
  readonly coverageProvider: CoverageProviderKind | 'EXCLUDED';
  readonly coverageModel?: string;
  readonly coverageFallbackFloorApplied?: boolean;
  readonly surface: Surface;
  readonly createdAt: string;
}

export interface PanelScoreResult {
  readonly workItemKey: string;
  readonly verdict: VerdictRecordView;
  readonly explanation: ExplanationView;
  readonly action: VerdictAction;
  readonly driftScore: DriftScoreValue;
  readonly componentScores: Partial<Record<ComponentKey, ComponentScoreView>>;
  readonly reasonCodes: readonly string[];
  readonly contractVersion: number;
  readonly contractStatus: ContractStatus | null;
  readonly completeness: PanelCompletenessView | null;
  readonly changedPathsCompleteness: CompletenessEntryView | null;
  readonly changedPathCount: number;
  readonly source: ChangeSetSource;
  readonly recordId: string | null;
  readonly persisted: boolean;
  readonly writeBackQueued: boolean;
  /** Null for ALLOW. Optional so a response from before this field existed still renders. */
  readonly pathToAllow?: PathToAllowView | null;
  readonly budgetExceeded: boolean;
  readonly engineError: boolean;
  readonly elapsedMs: number;
}

/* -------------------------------------------------------------------------- */
/* The override flow                                                          */
/* -------------------------------------------------------------------------- */

export interface PanelApprovalRequestResult {
  readonly approval: PanelApprovalView;
  readonly created: boolean;
  readonly adminsUnresolved: boolean;
  readonly membershipUnresolved: boolean;
}

export interface PanelApprovalDecisionResult {
  readonly approval: PanelApprovalView;
  readonly outcome: 'APPROVED' | 'REJECTED';
  readonly approver: string;
  readonly at: string;
  readonly authority: string;
  readonly recordId: string | null;
  readonly recorded: boolean;
  readonly writeBackEnqueued: boolean;
}

/* -------------------------------------------------------------------------- */
/* Refusals                                                                   */
/* -------------------------------------------------------------------------- */

/** The caller may not do this. */
export interface PanelDenied {
  readonly ok: false;
  readonly outcome: 'DENIED';
  readonly denial: PanelDenial;
  readonly reasonCode?: string;
  readonly workItemKey: string;
  readonly message: string;
}

/** The override workflow said no, and the answer is expected and final. */
export interface PanelRefused {
  readonly ok: false;
  readonly outcome: 'REFUSED';
  readonly refusal: string;
  readonly reasonCode?: string;
  readonly message: string;
  readonly approval?: PanelApprovalView;
}

/** A fault. The message is a fixed string chosen from `failure`, never an error's own. */
export interface PanelFailed {
  readonly ok: false;
  readonly outcome: 'FAILED';
  readonly failure: PanelFailure;
  readonly message: string;
  readonly fields?: readonly string[];
}

export type PanelRefusal = PanelDenied | PanelRefused | PanelFailed;

export type PanelResponse<T> = ({ readonly ok: true } & T) | PanelRefusal;

/* -------------------------------------------------------------------------- */
/* Payloads                                                                   */
/* -------------------------------------------------------------------------- */

export interface GetPanelDataPayload {
  readonly workItemKey?: string;
  readonly verdictLimit?: number;
}

export interface WorkItemPayload {
  readonly workItemKey?: string;
}

export interface ListPullRequestsPayload {
  readonly workItemKey?: string;
  readonly issueId?: string;
}

export interface ScorePullRequestPayload {
  readonly workItemKey?: string;
  readonly issueId?: string;
  readonly pullRequest?: PullRequestRefView | null;
  /** Comma- or newline-separated, or already split. */
  readonly changedPaths?: string | readonly string[] | null;
  readonly diffSummary?: string;
  readonly commitMessages?: readonly string[];
  readonly authorshipType?: AuthorshipType;
  readonly preflight?: boolean;
  readonly narrative?: boolean;
}

export interface RequestApprovalPayload {
  readonly verdictId: string;
  readonly justification: string;
}

export interface ResolveApprovalPayload {
  readonly requestId?: string;
  readonly verdictId?: string;
  readonly decision: 'APPROVE' | 'REJECT';
}
