/**
 * The `jira:issuePanel` resolver (Req 3.4, 4.1, 12.1, 15.1–15.4, 15.6).
 *
 * The panel is where a human meets the governance: it shows the Intent_Contract the work item
 * declares, the Verdicts already decided against it, and the two controls a human has — refresh
 * the contract, and raise or settle an override. It is also the only surface from which a person
 * can score work that does not exist yet, by pasting the paths they are about to touch.
 *
 * ## This file is thin on purpose
 *
 * Everything it reports was decided somewhere else. It validates what the client sent, opens one
 * deadline for the invocation, calls services that are already finished and already tested, and
 * shapes what comes back into something a UI Kit page can render. There is no scoring here, no
 * threshold, no permission rule, no `@forge/api` call: the one platform import is
 * `@forge/resolver`, and it appears in exactly one function ({@link createPanelResolver}).
 *
 * | Definition | Calls | Notes |
 * |---|---|---|
 * | `getPanelData` | `IntentContractBuilder.getOrAssemble`, `AuditStore.query`, `ExplanationGenerator.explain`, `ApprovalService.eligibleApprovers` | Req 15.1, 15.2, 15.3, 15.6 |
 * | `refreshContract` | `IntentContractBuilder.refresh` | Req 2.4, 15.4 — the builder owns the edit-permission gate |
 * | `listLinkedPullRequests` | `JiraClient.getLinkedPullRequests` (through a one-method port) | Req 4.1 |
 * | `scorePullRequest` | `VerdictService.evaluatePullRequest` / `evaluatePreflight` | Req 4.1, 4.2, 11.1 — always `surface: 'PANEL'` |
 * | `requestApproval` | `ApprovalService.request` | Req 12.1 |
 * | `approve` / `reject` / `resolveApproval` | `ApprovalService.approve` / `reject` | Req 12.3–12.7, with `origin: 'HUMAN_UI'` |
 *
 * ## Three ways to say no, and they are not interchangeable
 *
 * A surface that collapses its refusals into one error shape teaches the UI to render "something
 * went wrong" over a statement about the *caller*. So the responses carry three distinct kinds:
 *
 * - **DENIED** — the caller may not do this. {@link ContractAccessDeniedError} (browse or edit
 *   denied, or a permission that could not be established) and {@link AgentMutationRejectedError}
 *   (an agent tried to amend a contract) land here, unchanged and un-Verdict-ified (Req 15.6,
 *   18.4, 2.5).
 * - **REFUSED** — the workflow said no, and the answer is final and expected: a justification
 *   under 20 characters, a self-approval, an override against an ALLOW (Req 12.1–12.6).
 * - **FAILED** — a fault. Bad input, an unwired dependency, or a thrown collaborator. The message
 *   is a fixed string chosen from the failure code; the error's own message, stack, and payload
 *   never cross this boundary, and only its category is logged (Req 22.4).
 *
 * None of the three can be mistaken for a Verdict, and none of them carries an action. The only
 * `VerdictAction` in a panel response comes out of {@link VerdictService}, which is the one
 * component allowed to produce one (Req 11.5).
 *
 * ## The budget is the panel's budget
 *
 * One deadline is opened per invocation over `panelBudgetMs` (20 s against the platform's 25 s
 * resolver limit) and handed to every collaborator that takes one, so no chain of reads can
 * outlive the invocation (Req 11.1, 22.6). `getPanelData` degrades rather than fails when it runs
 * out: the contract it already has is returned with `budget.exceeded` set and the history it did
 * not reach reported as unread. For scoring, the deadline arithmetic belongs to
 * {@link VerdictService}; the panel only passes `startMs` so that the time it already spent is
 * charged to the same budget rather than extending it.
 *
 * ## Only what the viewer may read, and never a secret
 *
 * Every read runs as the viewer, through services that already check permission:
 * `getOrAssemble` re-checks browse access even on a cache hit, and `AuditStore.query` drops
 * records whose work item the viewer may not browse. The second one *counts* what it dropped, and
 * this resolver surfaces those counters ({@link PanelHistoryView.withheldRecords}) rather than
 * quietly handing the UI a short list — a panel that shows four of nine decisions without saying
 * so is lying by omission (Req 15.6, 18.4).
 *
 * Redaction is likewise not reimplemented here. The explanation arrives redacted from the
 * generator, the Verdict carries no component `detail`, and the scoring response projects
 * {@link Verdict.componentScores} — the recorded value/reason shape — rather than the in-memory
 * evidence {@link VerdictOutcome.components} holds. The free text that reaches the panel straight
 * off a platform read or a human form (a pull-request title, an override justification) is passed
 * through {@link redactSecrets}, which is additive: it can only remove, and it bypasses nothing.
 */

import Resolver from '@forge/resolver';

import { defaultConfiguration } from '../../core/config';
import { createSurfaceDeadline, type Clock, type Deadline } from '../../core/deadline';
import { redactSecrets, type SecretPattern } from '../../core/redact';
import type {
  AccountId,
  Actor,
  ApprovalRequest,
  ApprovalStatus,
  AuthorshipType,
  ComponentKey,
  CompletenessCategory,
  CompletenessEntry,
  CoverageProviderKind,
  DecisionRecord,
  DeclaredArea,
  DriftConfiguration,
  DriftScoreValue,
  IntentContract,
  OmissionReason,
  PullRequestRef,
  ReasonCode,
  RecordedComponentScore,
  Surface,
  VerdictAction,
  Verdict,
  WriteBackState,
} from '../../core/types';

import { omissionReasonFor, type JiraPullRequestLink } from '../../adapters/jira/jiraClient';
import type { ApprovalRepository } from '../../adapters/storage/approvalRepository';
import type { PathToAllowStore } from '../../adapters/storage/pathToAllowStore';
import {
  requestIdFor,
  type ApprovalDecisionRejection,
  type ApprovalRequestFailure,
  type ApprovalService,
} from '../../services/approvalService';
import type { AuditStore } from '../../services/auditStore';
import type { PathListInput, PullRequestReader } from '../../services/changeSetIngestor';
import type { Explanation, ExplanationGenerator } from '../../services/explanationGenerator';
import {
  AgentMutationRejectedError,
  ContractAccessDeniedError,
  type ContractProvenance,
  type IntentContractBuilder,
} from '../../services/intentContractBuilder';
import type { VerdictService } from '../../services/verdictService';
import { pathToAllowView, type PathToAllowView } from '../actions/views';

/* -------------------------------------------------------------------------- */
/* Ports                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Contract assembly and the human-initiated refresh (Req 2.3, 2.4, 15.1, 15.4).
 *
 * `getVersion` is left out: the panel renders the version in force, and a history browser that
 * can fetch arbitrary past versions is not part of Req 15.
 */
export type PanelContractSource = Pick<IntentContractBuilder, 'getOrAssemble' | 'refresh'>;

/** The two scoring entry points the panel offers (Req 4.1, 4.2, 15.2). */
export type PanelVerdictService = Pick<
  VerdictService,
  'evaluatePullRequest' | 'evaluatePreflight'
>;

/**
 * Deterministic explanation rendering only (Req 14.1, 14.3).
 *
 * `explainWithNarrative` is deliberately out of reach for the list view: rendering a narrative per
 * stored Verdict would spend the LLM budget on a page load. A narrative is available on the
 * scoring path, where {@link VerdictService} asks for one on request.
 */
export type PanelExplainer = Pick<ExplanationGenerator, 'explain'>;

/** The override workflow, minus the expiry sweep, which belongs to the async consumer (Req 12). */
export type PanelApprovalService = Pick<
  ApprovalService,
  'request' | 'eligibleApprovers' | 'approve' | 'reject'
>;

/**
 * The one approval read the panel makes: the request raised against a Verdict (Req 15.2).
 *
 * `ApprovalRepository` satisfies it structurally. The repository applies expiry on read, so a
 * lapsed override shows as `EXPIRED` without the panel computing anything (Req 12.8).
 */
export type PanelApprovalReader = Pick<ApprovalRepository, 'byVerdict'>;

/** The one audit read the panel makes (Req 15.2, 18.4). */
export type PanelAuditStore = Pick<AuditStore, 'query'>;

/**
 * The one Path_To_Allow read the panel makes: the stored result for a Verdict (Req 25.16).
 *
 * `get` alone. The panel shows what the VerdictService stored when it decided; it cannot write an
 * entry and it never recomputes one.
 */
export type PanelPathToAllowReader = Pick<PathToAllowStore, 'get'>;

/** The Drift_Configuration in force (Req 9.5): the panel budget, and the explanation weights. */
export type PanelConfigSource = () => DriftConfiguration | Promise<DriftConfiguration>;

/** Where this module's categorical diagnostics go. Messages carry no payload (Req 22.4). */
export interface PanelLogger {
  warn(event: string, detail: Readonly<Record<string, string | number | boolean>>): void;
}

const defaultLogger: PanelLogger = {
  warn: (event, detail) => console.warn(event, detail),
};

export interface PanelResolverDeps {
  readonly contracts: PanelContractSource;
  readonly verdicts: PanelVerdictService;
  readonly explanations: PanelExplainer;
  readonly approvals: PanelApprovalService;
  readonly approvalRequests: PanelApprovalReader;
  readonly audit: PanelAuditStore;
  readonly config: PanelConfigSource;
  /**
   * The write-once Path_To_Allow store (Req 25.16). Optional: without one, every ASK or BLOCK row
   * reports the Path_To_Allow as not available rather than failing the load.
   */
  readonly pathToAllow?: PanelPathToAllowReader | null;
  /**
   * Pull requests linked through Jira development information (Req 4.1).
   *
   * Optional, because the dev-info scope is still unverified on the demo site: without it
   * `listLinkedPullRequests` reports `UNAVAILABLE` and the panel falls back to the paste-paths
   * flow, which is the same degradation the design describes.
   */
  readonly pullRequests?: PullRequestReader | null;
  /** Site-configured redaction patterns, applied on top of the built-ins (Req 22.5). */
  readonly secretPatterns?: readonly SecretPattern[];
  /** Millisecond readings for the invocation deadline. Defaults to the wall clock. */
  readonly clock?: Clock;
  /** The instant stamped on a scored request, ISO-8601. Defaults to the wall clock. */
  readonly now?: () => string;
  /** Verdicts rendered, newest first. Defaults to {@link DEFAULT_MAX_VERDICTS}. */
  readonly maxVerdicts?: number;
  /** Decision_Records scanned before permission filtering. Defaults to {@link DEFAULT_AUDIT_SCAN}. */
  readonly auditScanLimit?: number;
  readonly logger?: PanelLogger;
}

/** Verdicts shown in the panel list. Ten is a page, not a history (Req 15.2). */
export const DEFAULT_MAX_VERDICTS = 10;

/** Records scanned per panel load. Bounded so one noisy work item cannot spend the budget. */
export const DEFAULT_AUDIT_SCAN = 200;

/** Changed paths echoed back per pull request. The rest are reported as a count. */
export const MAX_LISTED_PR_PATHS = 50;

/** Pull requests listed per work item. */
export const MAX_LISTED_PULL_REQUESTS = 25;

/* -------------------------------------------------------------------------- */
/* Response shapes                                                            */
/* -------------------------------------------------------------------------- */

/** Why a request was refused as a statement about the caller (Req 15.6, 18.4, 2.5). */
export const PANEL_DENIALS = [
  'BROWSE_DENIED',
  'EDIT_DENIED',
  'PERMISSION_UNDETERMINED',
  'AGENT_MUTATION_REJECTED',
] as const;
export type PanelDenial = (typeof PANEL_DENIALS)[number];

/** Why a request could not be served at all. Never an outcome, always a fault. */
export const PANEL_FAILURES = [
  /** The payload did not name what the definition needs; `fields` says which. */
  'INVALID_INPUT',
  /** No `accountId` in the invocation context, so no caller to run as. */
  'VIEWER_UNRESOLVED',
  /** A dependency this definition needs was not wired into the installation. */
  'UNAVAILABLE',
  /** A collaborator threw. The category is logged; nothing else leaves this module. */
  'ENGINE_ERROR',
] as const;
export type PanelFailure = (typeof PANEL_FAILURES)[number];

/** The caller may not do this (Req 15.6). */
export interface PanelDenied {
  readonly ok: false;
  readonly outcome: 'DENIED';
  readonly denial: PanelDenial;
  /** `AGENT_CONTRACT_MUTATION_REJECTED` for a refused agent mutation (Req 2.5). */
  readonly reasonCode?: ReasonCode;
  readonly workItemKey: string;
  readonly message: string;
}

/** The workflow said no, and the answer is expected and final (Req 12.1–12.6). */
export interface PanelRefused {
  readonly ok: false;
  readonly outcome: 'REFUSED';
  readonly refusal: ApprovalRequestFailure | ApprovalDecisionRejection;
  readonly reasonCode?: ReasonCode;
  readonly message: string;
  /** The request already on file, when the refusal was about one. */
  readonly approval?: PanelApprovalView;
}

/** A fault. The message is derived from {@link PanelFailed.failure}, never from an error. */
export interface PanelFailed {
  readonly ok: false;
  readonly outcome: 'FAILED';
  readonly failure: PanelFailure;
  readonly message: string;
  /** Payload fields that were missing or unusable, for `INVALID_INPUT`. */
  readonly fields?: readonly string[];
}

export type PanelRefusal = PanelDenied | PanelRefused | PanelFailed;

/** Either the definition's payload, or one of the three refusals. */
export type PanelResponse<T> = ({ readonly ok: true } & T) | PanelRefusal;

/** One retrieval category that did not come back whole (Req 3.1–3.4). */
export interface PanelOmission {
  readonly category: CompletenessCategory;
  readonly reason: OmissionReason;
}

/** The Context_Completeness report, with the partial-context warning spelled out (Req 3.4). */
export interface PanelCompletenessView {
  readonly partial: boolean;
  readonly categories: Record<CompletenessCategory, CompletenessEntry>;
  readonly omitted: readonly PanelOmission[];
  /**
   * The warning the panel must show when any category is `POSSIBLY_OMITTED` (Req 3.4), or null
   * when the retrieval was whole. A sentence rather than a boolean, so the UI renders the same
   * words the Rovo and MCP surfaces do.
   */
  readonly warning: string | null;
}

/** The Intent_Contract in force, as the panel renders it (Req 15.1). */
export interface PanelContractView {
  readonly workItemKey: string;
  readonly version: number;
  readonly contentHash: string;
  readonly status: IntentContract['status'];
  readonly intentSources: IntentContract['intentSources'];
  readonly acceptanceCriteria: IntentContract['acceptanceCriteria'];
  readonly declaredAreas: readonly DeclaredArea[];
  readonly goals: IntentContract['goals'];
  readonly dependencies: IntentContract['dependencies'];
  readonly owningTeamAri?: string;
  readonly priorDecisionRecordIds: readonly string[];
  readonly completeness: PanelCompletenessView;
  readonly amendedBy?: AccountId;
  readonly assembledAt: string;
  /** Where this version came from: cache, reuse, a fresh assembly, or unpersisted (Req 2.3). */
  readonly provenance: ContractProvenance;
  /** False when a stored version's hash does not describe its content; the lineage is damaged. */
  readonly hashVerified: boolean;
  readonly previousVersion: number | null;
}

/** A pending or settled override, and who may act on it (Req 12.2, 12.9, 15.3). */
export interface PanelApprovalView {
  readonly requestId: string;
  readonly verdictId: string;
  readonly status: ApprovalStatus;
  readonly requester: AccountId;
  readonly justification: string;
  readonly originalAction: VerdictAction;
  readonly fromProtectedArea: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
  /** The recomputed approver pool (Req 12.2). Empty when it could not be recomputed. */
  readonly approvers: readonly AccountId[];
  /** True when the team pool was empty and the request falls to the administrators (Req 12.9). */
  readonly routedToProjectAdmins: boolean;
  /** Candidates removed from the pool, so a small pool can be explained (Req 12.2, 12.3). */
  readonly excluded: readonly AccountId[];
  /**
   * Whether the viewer is in the recomputed pool — a hint for showing the approve and reject
   * controls (Req 15.3), not an authorization. The pool is one of three authorities the core's
   * gate accepts, so a project administrator may be absent from it and still able to approve;
   * either way {@link ApprovalService.approve} re-checks and is the only thing that decides.
   */
  readonly viewerInApproverPool: boolean;
  /** False when the pool could not be recomputed (budget spent, or a read failed). */
  readonly eligibilityResolved: boolean;
}

/** One stored Verdict, with its breakdown, explanation, and approval status (Req 15.2). */
export interface PanelVerdictView {
  readonly verdictId: string;
  readonly recordId: string;
  readonly action: VerdictAction;
  readonly driftScore: DriftScoreValue;
  /** The recorded value/reason shape. Component `detail` is never persisted or shown (Req 22.3). */
  readonly componentScores: Record<ComponentKey, RecordedComponentScore>;
  readonly reasonCodes: readonly ReasonCode[];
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
  /** PREFLIGHT records this Verdict follows on from (Req 17.5). */
  readonly linkedPreflightIds: readonly string[];
  /** The deterministic explanation, or null when rendering it failed (Req 14.1). */
  readonly explanation: Explanation | null;
  /**
   * False when the explanation was rendered against a newer contract than the Verdict cites.
   * The template quotes contract content, and the panel holds only the version in force, so a
   * Verdict decided against version 3 and read under version 5 must say so rather than present
   * the newer criteria as the ones that were scored.
   */
  readonly explanationMatchesContractVersion: boolean;
  /**
   * The stored Path_To_Allow for an ASK or BLOCK Verdict (Req 25.16): alternatives with the held
   * components, or "no path to ALLOW" with the deciding rule, or `NOT_AVAILABLE`. `null` for an
   * ALLOW Verdict, which has nothing to improve.
   */
  readonly pathToAllow: PathToAllowView | null;
  readonly approval: PanelApprovalView | null;
}

/** What the trail answered, including what it withheld (Req 15.6, 18.4). */
export interface PanelHistoryView {
  /** Records scanned before permission filtering. */
  readonly scanned: number;
  /** Records the viewer may read. */
  readonly readable: number;
  /** Verdicts rendered, after the newest-first cap. */
  readonly rendered: number;
  /** Readable records dropped because `maxVerdicts` was reached. */
  readonly truncated: boolean;
  /**
   * Records withheld because the viewer may not browse their work item, or because the check did
   * not answer. Surfaced so the panel can say the list is short, rather than implying it is whole.
   */
  readonly withheldRecords: number;
  readonly deniedWorkItems: number;
  readonly undeterminedWorkItems: number;
  /** Records with no work item key, which cannot be permission-checked and are withheld. */
  readonly unattributedRecords: number;
  /** True when anything at all was withheld; the UI's cue to show the notice (Req 15.6). */
  readonly recordsWithheld: boolean;
  /** False when the budget was spent before the trail was read. */
  readonly loaded: boolean;
}

/** How much of the invocation budget the panel load used (Req 11.1). */
export interface PanelBudgetView {
  readonly budgetMs: number;
  readonly remainingMs: number;
  readonly exceeded: boolean;
}

/** Everything the panel renders on load (Req 15.1, 15.2, 15.6). */
export interface PanelData {
  readonly workItemKey: string;
  readonly viewerAccountId: AccountId;
  readonly contract: PanelContractView;
  readonly verdicts: readonly PanelVerdictView[];
  readonly history: PanelHistoryView;
  readonly configVersion: number;
  /** True when the Drift_Configuration could not be read and defaults were used for rendering. */
  readonly configFallback: boolean;
  readonly budget: PanelBudgetView;
}

/** The contract produced by a human-initiated refresh (Req 2.4, 15.4). */
export interface PanelRefreshResult {
  readonly workItemKey: string;
  readonly contract: PanelContractView;
  /** True when the refresh appended a new version rather than reusing the one in force. */
  readonly amended: boolean;
}

/** One pull request the panel can offer for scoring (Req 4.1). */
export interface PanelPullRequestView {
  readonly ref: PullRequestRef;
  readonly title: string | null;
  readonly status: string | null;
  readonly lastUpdate: string | null;
  /** Paths development information exposed, capped at {@link MAX_LISTED_PR_PATHS}. */
  readonly changedPaths: readonly string[];
  readonly changedPathTotal: number;
  /** False when dev-info exposed no file paths, so the panel must prompt for them. */
  readonly changedPathsExposed: boolean;
}

/**
 * Linked pull requests, or the reason there are none to show (Req 4.1, 3.2, 3.3).
 *
 * A failed read is reported as an omission with its reason, not as an empty list: "development
 * information exposed nothing" and "we could not ask" are different facts, and only one of them
 * means the user should paste paths instead.
 */
export interface PanelPullRequestList {
  readonly issueId: string;
  readonly pullRequests: readonly PanelPullRequestView[];
  readonly truncated: boolean;
  readonly omitted: boolean;
  readonly omissionReason: OmissionReason;
}

/** One scored Change_Set, as the panel renders it (Req 15.2, 11.1). */
export interface PanelScoreResult {
  readonly workItemKey: string;
  readonly verdict: Verdict;
  readonly explanation: Explanation;
  readonly action: VerdictAction;
  readonly driftScore: DriftScoreValue;
  /** The recorded value/reason shape; in-memory component evidence is not returned (Req 22.3). */
  readonly componentScores: Record<ComponentKey, RecordedComponentScore>;
  readonly reasonCodes: readonly ReasonCode[];
  readonly contractVersion: number;
  readonly contractStatus: IntentContract['status'] | null;
  readonly completeness: PanelCompletenessView | null;
  /** Retrieval outcome for the changed-path list, when ingestion reported one (Req 3.1, 4.1). */
  readonly changedPathsCompleteness: CompletenessEntry | null;
  readonly changedPathCount: number;
  readonly source: 'PULL_REQUEST' | 'PREFLIGHT';
  readonly recordId: string | null;
  readonly persisted: boolean;
  readonly writeBackQueued: boolean;
  /**
   * The Path_To_Allow computed with this Verdict (Req 25.16), shown without a second read. `null`
   * for ALLOW; `NOT_AVAILABLE` for ASK or BLOCK when the analyzer failed or was skipped (Req 25.20).
   */
  readonly pathToAllow: PathToAllowView | null;
  readonly budgetExceeded: boolean;
  readonly engineError: boolean;
  readonly elapsedMs: number;
}

/** An accepted override request (Req 12.1, 12.9). */
export interface PanelApprovalRequestResult {
  readonly approval: PanelApprovalView;
  /** False when an identical request was already on file; the form is idempotent. */
  readonly created: boolean;
  /** True when the administrator list could not be read, so the pool may be narrower than it is. */
  readonly adminsUnresolved: boolean;
  /** True when team membership could not be read, with the same consequence. */
  readonly membershipUnresolved: boolean;
}

/** A settled override (Req 12.7). */
export interface PanelApprovalDecisionResult {
  readonly approval: PanelApprovalView;
  readonly outcome: 'APPROVED' | 'REJECTED';
  readonly approver: AccountId;
  readonly at: string;
  /** Which authority the approver acted under (Req 12.3, 12.6). */
  readonly authority: string;
  readonly recordId: string | null;
  readonly recorded: boolean;
  readonly writeBackEnqueued: boolean;
}

/* -------------------------------------------------------------------------- */
/* Payloads                                                                   */
/* -------------------------------------------------------------------------- */

/** What a UI Kit page passes as the resolver invocation context. Only two fields are read. */
export interface PanelContext {
  readonly accountId?: string;
  readonly extension?: {
    readonly issue?: { readonly key?: string; readonly id?: string | number };
  };
  readonly [key: string]: unknown;
}

/** One resolver invocation: the client's payload and the platform's context. */
export interface PanelRequest<P> {
  readonly payload: P;
  readonly context: PanelContext;
}

export interface WorkItemPayload {
  /** Defaults to the issue key in the invocation context. */
  readonly workItemKey?: string;
}

export interface GetPanelDataPayload extends WorkItemPayload {
  /** Verdicts to render, newest first. Clamped to {@link PanelResolverDeps.maxVerdicts}. */
  readonly verdictLimit?: number;
}

export interface ListPullRequestsPayload extends WorkItemPayload {
  /** Numeric Jira issue id. Defaults to the issue id in the invocation context. */
  readonly issueId?: string;
}

export interface ScorePullRequestPayload extends WorkItemPayload {
  readonly issueId?: string;
  /** The pull request to score. Absent means the Preflight path (Req 4.2). */
  readonly pullRequest?: PullRequestRef | null;
  /** Paths the user pasted, comma- or newline-separated, or already split. */
  readonly changedPaths?: PathListInput;
  /** A summary of the change. Never a diff; the ingestor strips a pasted one (Req 22.3). */
  readonly diffSummary?: string;
  readonly commitMessages?: readonly string[];
  /** Declared Authorship_Type — evidence for the classifier, not an answer (Req 4.3). */
  readonly authorshipType?: AuthorshipType;
  /** Forces the Preflight path even when a pull request is supplied (Req 17.4). */
  readonly preflight?: boolean;
  /** Ask for the optional LLM narrative (Req 14.2). Off by default. */
  readonly narrative?: boolean;
}

export interface RequestApprovalPayload {
  readonly verdictId: string;
  /** At least 20 characters, enforced by the core's rule (Req 12.1). */
  readonly justification: string;
}

export interface ApprovalDecisionPayload {
  /** The request id. Derived from `verdictId` when absent. */
  readonly requestId?: string;
  readonly verdictId?: string;
}

export interface ResolveApprovalPayload extends ApprovalDecisionPayload {
  readonly decision: 'APPROVE' | 'REJECT';
}

/* -------------------------------------------------------------------------- */
/* Small local helpers                                                        */
/* -------------------------------------------------------------------------- */

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** An error's category, which is all a log line may carry (Req 22.4). */
const categoryOf = (error: unknown): string =>
  error instanceof Error && text(error.name) !== '' ? error.name : 'UnknownError';

/** `IDG-42`: a Jira work-item key, which is the only thing a panel is ever mounted on. */
const WORK_ITEM_KEY = /^[A-Za-z][A-Za-z0-9_]{0,254}-\d{1,19}$/;

const isWorkItemKey = (value: unknown): boolean => WORK_ITEM_KEY.test(text(value));

/** A numeric Jira issue id, the key the development-information endpoint is addressed by. */
const ISSUE_ID = /^\d{1,19}$/;

const positiveInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : null;

const FAILURE_MESSAGES: Record<PanelFailure, string> = {
  INVALID_INPUT: 'The request did not name the work item or fields this panel action needs.',
  VIEWER_UNRESOLVED: 'The invocation carried no account id, so no reads could be made as you.',
  UNAVAILABLE: 'This panel action is not available on this installation.',
  ENGINE_ERROR: 'The panel could not complete this action. The attempt was logged.',
};

const DENIAL_MESSAGES: Record<PanelDenial, string> = {
  BROWSE_DENIED: 'You do not have permission to view this work item.',
  EDIT_DENIED: 'Refreshing the intent contract needs edit permission on this work item.',
  PERMISSION_UNDETERMINED: 'Your permission on this work item could not be established.',
  AGENT_MUTATION_REJECTED:
    'Intent contracts can only be amended by a person working in the UI, never by an agent.',
};

const failed = (failure: PanelFailure, fields?: readonly string[]): PanelFailed => ({
  ok: false,
  outcome: 'FAILED',
  failure,
  message: FAILURE_MESSAGES[failure],
  ...(fields === undefined || fields.length === 0 ? {} : { fields }),
});

const deniedWith = (
  denial: PanelDenial,
  workItemKey: string,
  reasonCode?: ReasonCode,
): PanelDenied => ({
  ok: false,
  outcome: 'DENIED',
  denial,
  ...(reasonCode === undefined ? {} : { reasonCode }),
  workItemKey,
  message: DENIAL_MESSAGES[denial],
});

/**
 * The two errors that are statements about the caller, mapped to a denial (Req 2.5, 15.6, 18.4).
 *
 * Returns null for anything else, which is what keeps an unrelated fault from being dressed up as
 * a permission answer.
 */
const denialFor = (error: unknown, workItemKey: string): PanelDenied | null => {
  if (error instanceof ContractAccessDeniedError) {
    return deniedWith(error.denial, text(error.workItemKey) || workItemKey);
  }

  if (error instanceof AgentMutationRejectedError) {
    return deniedWith(
      'AGENT_MUTATION_REJECTED',
      text(error.workItemKey) || workItemKey,
      error.reasonCode,
    );
  }

  return null;
};

/** The categories that did not come back whole, in the report's own order (Req 3.1). */
const omissionsOf = (contract: IntentContract): PanelOmission[] => {
  const categories = contract.contextCompleteness?.categories ?? {};
  const omitted: PanelOmission[] = [];

  for (const [category, entry] of Object.entries(categories)) {
    if (entry?.state === 'POSSIBLY_OMITTED') {
      omitted.push({ category: category as CompletenessCategory, reason: entry.reason ?? null });
    }
  }

  return omitted;
};

/** The partial-context warning, in the words every surface uses (Req 3.4). */
const warningFor = (omitted: readonly PanelOmission[]): string | null => {
  if (omitted.length === 0) {
    return null;
  }

  const names = omitted.map((entry) => entry.category).join(', ');

  return `Partial context: ${omitted.length === 1 ? 'one category' : `${omitted.length} categories`} could not be retrieved in full (${names}). This verdict was decided on incomplete intent.`;
};

const completenessView = (contract: IntentContract): PanelCompletenessView => {
  const omitted = omissionsOf(contract);

  return {
    partial: contract.contextCompleteness?.partial === true,
    categories: contract.contextCompleteness?.categories ?? ({} as Record<
      CompletenessCategory,
      CompletenessEntry
    >),
    omitted,
    warning: warningFor(omitted),
  };
};

/* -------------------------------------------------------------------------- */
/* Construction                                                               */
/* -------------------------------------------------------------------------- */

/** The definition keys this resolver registers, in the order the panel calls them. */
export const PANEL_DEFINITION_KEYS = [
  'getPanelData',
  'refreshContract',
  'listLinkedPullRequests',
  'scorePullRequest',
  'requestApproval',
  'approve',
  'reject',
  'resolveApproval',
] as const;

export type PanelDefinitionKey = (typeof PANEL_DEFINITION_KEYS)[number];

/** Every panel definition, as plain functions. Tested directly; wired in {@link createPanelResolver}. */
export interface PanelHandlers {
  getPanelData(request: PanelRequest<GetPanelDataPayload>): Promise<PanelResponse<PanelData>>;
  refreshContract(
    request: PanelRequest<WorkItemPayload>,
  ): Promise<PanelResponse<PanelRefreshResult>>;
  listLinkedPullRequests(
    request: PanelRequest<ListPullRequestsPayload>,
  ): Promise<PanelResponse<PanelPullRequestList>>;
  scorePullRequest(
    request: PanelRequest<ScorePullRequestPayload>,
  ): Promise<PanelResponse<PanelScoreResult>>;
  requestApproval(
    request: PanelRequest<RequestApprovalPayload>,
  ): Promise<PanelResponse<PanelApprovalRequestResult>>;
  approve(
    request: PanelRequest<ApprovalDecisionPayload>,
  ): Promise<PanelResponse<PanelApprovalDecisionResult>>;
  reject(
    request: PanelRequest<ApprovalDecisionPayload>,
  ): Promise<PanelResponse<PanelApprovalDecisionResult>>;
  /** `approve` or `reject`, chosen by the payload; the key the UI stub was written against. */
  resolveApproval(
    request: PanelRequest<ResolveApprovalPayload>,
  ): Promise<PanelResponse<PanelApprovalDecisionResult>>;
}

/** Builds the panel's definitions (Req 15.1–15.4, 15.6). */
export const createPanelHandlers = (deps: PanelResolverDeps): PanelHandlers => {
  const logger = deps.logger ?? defaultLogger;
  const patterns = deps.secretPatterns ?? [];
  const clock: Clock = deps.clock ?? ((): number => Date.now());
  const now = deps.now ?? ((): string => new Date().toISOString());
  const maxVerdicts = positiveInt(deps.maxVerdicts) ?? DEFAULT_MAX_VERDICTS;
  const auditScanLimit = positiveInt(deps.auditScanLimit) ?? DEFAULT_AUDIT_SCAN;

  const warn = (event: string, detail: Readonly<Record<string, string | number | boolean>>): void => {
    logger.warn(event, detail);
  };

  /** Free text from a platform read or a human form, with secrets removed (Req 22.5). */
  const clean = (value: unknown): string => redactSecrets(text(value), patterns);

  /* ---------------------------------------------------------------------- */
  /* Invocation preamble                                                    */
  /* ---------------------------------------------------------------------- */

  /**
   * The viewer, as the platform named them.
   *
   * `origin` is always `HUMAN_UI`, because that is what an issue panel invocation *is*: a person
   * in a browser. It is not taken from the payload, so a client cannot claim an origin — and the
   * approval workflow still catches a registered agent account arriving this way (Req 12.4).
   */
  const viewerOf = (context: PanelContext | undefined): Actor | null => {
    const accountId = text(context?.accountId);

    return accountId === '' ? null : { accountId, origin: 'HUMAN_UI' };
  };

  /**
   * The numeric Jira issue id, from the payload or the invocation context.
   *
   * The panel always has it from its own context, and the development-information endpoint is
   * addressed by it rather than by the work-item key — so forwarding it is what lets the ingestor
   * probe for changed paths at all (Req 4.1).
   */
  const issueIdOf = (
    supplied: unknown,
    context: PanelContext | undefined,
  ): string => {
    const fromPayload = text(supplied);

    if (ISSUE_ID.test(fromPayload)) {
      return fromPayload;
    }

    const fromContext = text(context?.extension?.issue?.id);

    return ISSUE_ID.test(fromContext) ? fromContext : '';
  };

  /** The work item the panel is mounted on, from the payload or the invocation context. */
  const workItemKeyOf = (
    payload: WorkItemPayload | undefined,
    context: PanelContext | undefined,
  ): string => {
    const supplied = text(payload?.workItemKey);

    if (supplied !== '') {
      return isWorkItemKey(supplied) ? supplied : '';
    }

    const fromContext = text(context?.extension?.issue?.key);

    return isWorkItemKey(fromContext) ? fromContext : '';
  };

  /**
   * The configuration in force, and the invocation deadline (Req 9.5, 11.1).
   *
   * A failed read falls back to the defaults and says so. The panel's reads produce no Verdict,
   * so defaults cannot soften one; what they do affect is the budget and the weight shares in a
   * rendered explanation, and {@link PanelData.configFallback} is how a reader learns the shares
   * are not the installation's own.
   */
  const openInvocation = async (
    event: string,
  ): Promise<{
    cfg: DriftConfiguration;
    deadline: Deadline;
    startMs: number;
    fallback: boolean;
  }> => {
    const startMs = clock();

    try {
      const loaded = await deps.config();

      if (loaded != null) {
        return {
          cfg: loaded,
          deadline: createSurfaceDeadline('PANEL', loaded, startMs, clock),
          startMs,
          fallback: false,
        };
      }

      warn(`${event}.config.empty`, { surface: 'PANEL' });
    } catch (error) {
      warn(`${event}.config.failed`, { surface: 'PANEL', error: categoryOf(error) });
    }

    const cfg = defaultConfiguration();

    return {
      cfg,
      deadline: createSurfaceDeadline('PANEL', cfg, startMs, clock),
      startMs,
      fallback: true,
    };
  };

  /* ---------------------------------------------------------------------- */
  /* Projections                                                            */
  /* ---------------------------------------------------------------------- */

  const contractView = (result: {
    contract: IntentContract;
    provenance: ContractProvenance;
    hashVerified: boolean;
    previousVersion: number | null;
    amendedBy?: AccountId;
  }): PanelContractView => {
    const contract = result.contract;

    return {
      workItemKey: contract.workItemKey,
      version: contract.version,
      contentHash: contract.contentHash,
      status: contract.status,
      intentSources: contract.intentSources ?? [],
      acceptanceCriteria: contract.acceptanceCriteria ?? [],
      declaredAreas: contract.declaredAreas ?? [],
      goals: contract.goals ?? [],
      dependencies: contract.dependencies ?? [],
      ...(contract.owningTeamAri === undefined ? {} : { owningTeamAri: contract.owningTeamAri }),
      priorDecisionRecordIds: contract.priorDecisionRecordIds ?? [],
      completeness: completenessView(contract),
      ...(contract.amendedBy === undefined ? {} : { amendedBy: contract.amendedBy }),
      assembledAt: contract.assembledAt,
      provenance: result.provenance,
      hashVerified: result.hashVerified,
      previousVersion: result.previousVersion,
    };
  };

  const approvalView = (
    request: ApprovalRequest,
    viewer: Actor,
    eligibility: { approvers: AccountId[]; routedToProjectAdmins: boolean; excluded: AccountId[] } | null,
  ): PanelApprovalView => {
    const approvers = eligibility?.approvers ?? [];

    return {
      requestId: request.id,
      verdictId: request.verdictId,
      status: request.status,
      requester: request.requester,
      justification: clean(request.justification),
      originalAction: request.originalAction,
      fromProtectedArea: request.fromProtectedArea === true,
      createdAt: request.createdAt,
      expiresAt: request.expiresAt,
      approvers,
      routedToProjectAdmins: eligibility?.routedToProjectAdmins === true,
      excluded: eligibility?.excluded ?? [],
      viewerInApproverPool: approvers.includes(viewer.accountId),
      eligibilityResolved: eligibility !== null,
    };
  };

  /**
   * The override on a Verdict, with its pool recomputed when it is still pending (Req 12.2).
   *
   * Only `PENDING` requests cost a recomputation: a settled or lapsed one has no controls to show,
   * so the pool behind it is of no interest. A read that fails, or one there is no budget left
   * for, yields `eligibilityResolved: false` rather than an empty pool that would read as
   * "nobody may approve".
   */
  const approvalFor = async (
    verdictId: string,
    viewer: Actor,
    cfg: DriftConfiguration,
    deadline: Deadline,
    instant: string,
  ): Promise<PanelApprovalView | null> => {
    const read = async (): Promise<ApprovalRequest | null> => {
      try {
        return await deps.approvalRequests.byVerdict(verdictId, { now: instant });
      } catch (error) {
        warn('panel.approval.read.failed', { verdictId, error: categoryOf(error) });
        return null;
      }
    };

    const request = await read();

    if (request == null) {
      return null;
    }

    if (request.status !== 'PENDING' || deadline.expired()) {
      return approvalView(request, viewer, null);
    }

    try {
      const eligibility = await deps.approvals.eligibleApprovers(request, viewer, {
        deadline,
        cfg,
        now: instant,
      });

      return approvalView(request, viewer, eligibility);
    } catch (error) {
      warn('panel.approval.eligibility.failed', { verdictId, error: categoryOf(error) });
      return approvalView(request, viewer, null);
    }
  };

  /**
   * The stored Path_To_Allow for one Verdict (Req 25.16), or `NOT_AVAILABLE` when there is none.
   *
   * A store that is missing, empty for this Verdict, unreadable, or failing is the same answer, and
   * none of them costs the row: the Verdict above is the decision, this is advice about it.
   */
  const pathToAllowFor = async (
    verdict: Verdict,
    deadline: Deadline,
  ): Promise<PathToAllowView | null> => {
    if (verdict.action === 'ALLOW') {
      return null;
    }

    const store = deps.pathToAllow;

    if (store == null || deadline.expired()) {
      return pathToAllowView(verdict.action, null);
    }

    try {
      const stored = await store.get(verdict.id);

      return pathToAllowView(verdict.action, stored?.result ?? null);
    } catch (error) {
      warn('panel.pathToAllow.failed', { verdictId: verdict.id, error: categoryOf(error) });

      return pathToAllowView(verdict.action, null);
    }
  };

  /**
   * One `VERDICT` record as a panel row (Req 15.2).
   *
   * The explanation is rendered from the contract version in force, which is the only one the
   * panel holds; `explanationMatchesContractVersion` reports when that is not the version the
   * Verdict cites. A generator that throws costs the row its words, not the row.
   */
  const verdictView = async (
    record: DecisionRecord,
    verdict: Verdict,
    contract: IntentContract,
    viewer: Actor,
    cfg: DriftConfiguration,
    deadline: Deadline,
    instant: string,
  ): Promise<PanelVerdictView> => {
    let explanation: Explanation | null = null;

    try {
      explanation = deps.explanations.explain(verdict, contract, cfg);
    } catch (error) {
      warn('panel.explanation.failed', { verdictId: verdict.id, error: categoryOf(error) });
    }

    return {
      verdictId: verdict.id,
      recordId: record.id,
      action: verdict.action,
      driftScore: verdict.driftScore,
      componentScores: verdict.componentScores,
      reasonCodes: verdict.reasonCodes ?? [],
      matchedRules: verdict.matchedRules ?? [],
      decidingRule: verdict.decidingRule,
      authorshipType: verdict.authorshipType,
      preflight: verdict.preflight === true,
      surface: verdict.surface,
      coverageProvider: verdict.coverageProvider,
      ...(verdict.coverageModel === undefined ? {} : { coverageModel: verdict.coverageModel }),
      contractVersion: verdict.contractVersion,
      configVersion: verdict.configVersion,
      createdAt: verdict.createdAt,
      writeBackState: record.writeBackState,
      linkedPreflightIds: record.linkedPreflightIds ?? [],
      explanation,
      explanationMatchesContractVersion: verdict.contractVersion === contract.version,
      pathToAllow: await pathToAllowFor(verdict, deadline),
      approval: await approvalFor(verdict.id, viewer, cfg, deadline, instant),
    };
  };

  /* ---------------------------------------------------------------------- */
  /* getPanelData (Req 15.1, 15.2, 15.3, 15.6)                              */
  /* ---------------------------------------------------------------------- */

  const getPanelData = async (
    request: PanelRequest<GetPanelDataPayload>,
  ): Promise<PanelResponse<PanelData>> => {
    const viewer = viewerOf(request?.context);

    if (viewer === null) {
      return failed('VIEWER_UNRESOLVED');
    }

    const workItemKey = workItemKeyOf(request?.payload, request?.context);

    if (workItemKey === '') {
      return failed('INVALID_INPUT', ['workItemKey']);
    }

    const { cfg, deadline, fallback } = await openInvocation('panel.getPanelData');
    const instant = now();

    let assembled;

    try {
      assembled = await deps.contracts.getOrAssemble(workItemKey, viewer, deadline);
    } catch (error) {
      const denial = denialFor(error, workItemKey);

      if (denial !== null) {
        return denial;
      }

      warn('panel.contract.failed', { workItemKey, error: categoryOf(error) });

      return failed('ENGINE_ERROR');
    }

    const contract = assembled.contract;
    const limit = Math.min(positiveInt(request?.payload?.verdictLimit) ?? maxVerdicts, maxVerdicts);

    let readable: readonly DecisionRecord[] = [];
    let scanned = 0;
    let permissions = {
      withheldRecords: 0,
      deniedWorkItems: 0,
      undeterminedWorkItems: 0,
      unattributedRecords: 0,
    };
    let loaded = false;

    if (!deadline.expired()) {
      try {
        const result = await deps.audit.query(
          { workItemKey, limit: auditScanLimit, deadline },
          viewer,
        );

        readable = result.records;
        scanned = result.scanned;
        permissions = result.permissions;
        loaded = true;
      } catch (error) {
        warn('panel.history.failed', { workItemKey, error: categoryOf(error) });
      }
    }

    // Newest first, which is the order a panel reads in. `query` scans oldest first, and a record
    // with no instant sorts last rather than jumping to the top of the list.
    const verdictRecords = readable
      .filter((record) => record.kind === 'VERDICT' && record.verdict != null)
      .sort((left, right) => text(right.createdAt).localeCompare(text(left.createdAt)));

    const views: PanelVerdictView[] = [];

    for (const record of verdictRecords.slice(0, limit)) {
      const verdict = record.verdict;

      if (verdict == null) {
        continue;
      }

      // A spent budget stops the rendering rather than making further platform calls for rows
      // nobody will see in time (Req 11.1). The rows not reached are reported as `truncated`
      // alongside `budget.exceeded`, so a short list is never presented as a whole one.
      if (deadline.expired()) {
        break;
      }

      views.push(
        await verdictView(record, verdict, contract, viewer, cfg, deadline, instant),
      );
    }

    const withheld =
      permissions.withheldRecords +
      permissions.unattributedRecords +
      permissions.deniedWorkItems +
      permissions.undeterminedWorkItems;

    return {
      ok: true,
      workItemKey,
      viewerAccountId: viewer.accountId,
      contract: contractView(assembled),
      verdicts: views,
      history: {
        scanned,
        readable: readable.length,
        rendered: views.length,
        truncated: verdictRecords.length > views.length,
        withheldRecords: permissions.withheldRecords,
        deniedWorkItems: permissions.deniedWorkItems,
        undeterminedWorkItems: permissions.undeterminedWorkItems,
        unattributedRecords: permissions.unattributedRecords,
        recordsWithheld: withheld > 0,
        loaded,
      },
      configVersion: cfg.version,
      configFallback: fallback,
      budget: {
        budgetMs: deadline.budgetMs,
        remainingMs: deadline.remainingMs(),
        exceeded: deadline.expired(),
      },
    };
  };

  /* ---------------------------------------------------------------------- */
  /* refreshContract (Req 2.4, 2.5, 15.4)                                   */
  /* ---------------------------------------------------------------------- */

  /**
   * The human-initiated refresh.
   *
   * No permission is checked here: `refresh` checks `canEdit` itself, and rejects any non-human
   * origin after recording the attempt. Re-checking would be a second, weaker copy of a rule that
   * already exists — and a copy is exactly where the two answers drift apart.
   */
  const refreshContract = async (
    request: PanelRequest<WorkItemPayload>,
  ): Promise<PanelResponse<PanelRefreshResult>> => {
    const viewer = viewerOf(request?.context);

    if (viewer === null) {
      return failed('VIEWER_UNRESOLVED');
    }

    const workItemKey = workItemKeyOf(request?.payload, request?.context);

    if (workItemKey === '') {
      return failed('INVALID_INPUT', ['workItemKey']);
    }

    const { deadline } = await openInvocation('panel.refreshContract');

    try {
      const refreshed = await deps.contracts.refresh(workItemKey, viewer, deadline);

      return {
        ok: true,
        workItemKey,
        contract: contractView(refreshed),
        amended: refreshed.provenance === 'CREATED',
      };
    } catch (error) {
      const denial = denialFor(error, workItemKey);

      if (denial !== null) {
        return denial;
      }

      warn('panel.refresh.failed', { workItemKey, error: categoryOf(error) });

      return failed('ENGINE_ERROR');
    }
  };

  /* ---------------------------------------------------------------------- */
  /* listLinkedPullRequests (Req 4.1)                                       */
  /* ---------------------------------------------------------------------- */

  const pullRequestView = (link: JiraPullRequestLink): PanelPullRequestView => {
    const paths = link.changedPaths ?? null;

    return {
      ref: link.ref,
      title: link.title == null ? null : clean(link.title),
      status: link.status == null ? null : clean(link.status),
      lastUpdate: link.lastUpdate ?? null,
      changedPaths: (paths ?? []).slice(0, MAX_LISTED_PR_PATHS),
      changedPathTotal: paths?.length ?? 0,
      changedPathsExposed: paths != null,
    };
  };

  const listLinkedPullRequests = async (
    request: PanelRequest<ListPullRequestsPayload>,
  ): Promise<PanelResponse<PanelPullRequestList>> => {
    const viewer = viewerOf(request?.context);

    if (viewer === null) {
      return failed('VIEWER_UNRESOLVED');
    }

    const reader = deps.pullRequests;

    if (reader == null) {
      return failed('UNAVAILABLE');
    }

    const issueId = issueIdOf(request?.payload?.issueId, request?.context);

    if (issueId === '') {
      return failed('INVALID_INPUT', ['issueId']);
    }

    const { deadline } = await openInvocation('panel.listLinkedPullRequests');

    try {
      const result = await reader.getLinkedPullRequests(issueId, deadline);

      if (!result.ok) {
        return {
          ok: true,
          issueId,
          pullRequests: [],
          truncated: false,
          omitted: true,
          omissionReason: omissionReasonFor(result.failure),
        };
      }

      return {
        ok: true,
        issueId,
        pullRequests: result.data.slice(0, MAX_LISTED_PULL_REQUESTS).map(pullRequestView),
        truncated: result.data.length > MAX_LISTED_PULL_REQUESTS,
        omitted: false,
        omissionReason: null,
      };
    } catch (error) {
      warn('panel.pullRequests.failed', { issueId, error: categoryOf(error) });

      return failed('ENGINE_ERROR');
    }
  };

  /* ---------------------------------------------------------------------- */
  /* scorePullRequest (Req 4.1, 4.2, 11.1, 15.2)                            */
  /* ---------------------------------------------------------------------- */

  /** A usable {@link PullRequestRef}, or null when the payload named no pull request. */
  const prRefOf = (value: unknown): PullRequestRef | null => {
    if (typeof value !== 'object' || value === null) {
      return null;
    }

    const candidate = value as Partial<PullRequestRef>;
    const repository = text(candidate.repository);
    const id = text(candidate.id);
    const url = text(candidate.url);
    const provider = text(candidate.provider);

    if (repository === '' || id === '' || url === '') {
      return null;
    }

    return {
      provider:
        provider === 'bitbucket' || provider === 'github' ? provider : 'other',
      repository,
      id,
      url,
      ...(text(candidate.ari) === '' ? {} : { ari: text(candidate.ari) }),
    };
  };

  /**
   * Scores a pull request, or the work the viewer is about to do.
   *
   * The Preflight path is taken when the payload asks for it *or* names no usable pull request,
   * which is what makes "paste the paths you are about to touch" reachable from the panel without
   * a flag (Req 4.2). A supplied pull request is never silently dropped: a payload that names one
   * takes the PR path, and one that names a broken one with `preflight` unset is invalid input
   * rather than a quietly different request.
   */
  const scorePullRequest = async (
    request: PanelRequest<ScorePullRequestPayload>,
  ): Promise<PanelResponse<PanelScoreResult>> => {
    const viewer = viewerOf(request?.context);

    if (viewer === null) {
      return failed('VIEWER_UNRESOLVED');
    }

    const payload = request?.payload ?? {};
    const workItemKey = workItemKeyOf(payload, request?.context);

    if (workItemKey === '') {
      return failed('INVALID_INPUT', ['workItemKey']);
    }

    const named = payload.pullRequest != null;
    const pr = prRefOf(payload.pullRequest);
    const preflight = payload.preflight === true || !named;

    if (!preflight && pr === null) {
      return failed('INVALID_INPUT', ['pullRequest']);
    }

    const { cfg, startMs, fallback } = await openInvocation('panel.scorePullRequest');
    const instant = now();
    // No deadline is passed: the scoring path builds its own from `surface: 'PANEL'` and the
    // configuration in force, which is the same `panelBudgetMs` this invocation opened over.
    // `startMs` is what keeps the two in step — the time already spent reading the configuration
    // is charged to that budget rather than extending it past the resolver limit (Req 11.1).
    //
    // A configuration that could not be read is not passed on either: `VerdictService` has its
    // own guarded read and reports the fallback on the Verdict, which is a truer record than a
    // default configuration handed over as though it were the installation's own.
    const options = {
      startMs,
      narrative: payload.narrative === true,
      ...(fallback ? {} : { cfg }),
    };

    try {
      const outcome =
        preflight || pr === null
          ? await deps.verdicts.evaluatePreflight(
              {
                workItemKey,
                ...(payload.changedPaths === undefined
                  ? {}
                  : { changedPaths: payload.changedPaths }),
                ...(text(payload.diffSummary) === ''
                  ? {}
                  : { changeSummary: text(payload.diffSummary) }),
                ...(payload.authorshipType === undefined
                  ? {}
                  : { authorshipType: payload.authorshipType }),
              },
              viewer,
              'PANEL',
              instant,
              options,
            )
          : await deps.verdicts.evaluatePullRequest(
              pr,
              {
                workItemKey,
                ...(issueIdOf(payload.issueId, request?.context) === ''
                  ? {}
                  : { issueId: issueIdOf(payload.issueId, request?.context) }),
                ...(payload.changedPaths === undefined
                  ? {}
                  : { changedPaths: payload.changedPaths }),
                ...(text(payload.diffSummary) === ''
                  ? {}
                  : { diffSummary: text(payload.diffSummary) }),
                ...(payload.commitMessages === undefined
                  ? {}
                  : { commitMessages: payload.commitMessages }),
                ...(payload.authorshipType === undefined
                  ? {}
                  : { authorshipType: payload.authorshipType }),
              },
              viewer,
              'PANEL',
              instant,
              options,
            );

      return {
        ok: true,
        workItemKey,
        verdict: outcome.verdict,
        explanation: outcome.explanation,
        action: outcome.verdict.action,
        driftScore: outcome.verdict.driftScore,
        componentScores: outcome.verdict.componentScores,
        reasonCodes: outcome.verdict.reasonCodes ?? [],
        contractVersion: outcome.verdict.contractVersion,
        contractStatus: outcome.contract?.status ?? null,
        completeness: outcome.contract === null ? null : completenessView(outcome.contract),
        changedPathsCompleteness: outcome.changedPathsCompleteness,
        changedPathCount: outcome.changeSet?.changedPaths?.length ?? 0,
        source: outcome.changeSet?.source ?? (preflight ? 'PREFLIGHT' : 'PULL_REQUEST'),
        recordId: outcome.record?.id ?? null,
        persisted: outcome.persisted,
        writeBackQueued: outcome.writeBackQueued,
        pathToAllow: pathToAllowView(outcome.verdict.action, outcome.pathToAllow),
        budgetExceeded: outcome.budgetExceeded,
        engineError: outcome.engineError,
        elapsedMs: outcome.elapsedMs,
      };
    } catch (error) {
      const denial = denialFor(error, workItemKey);

      if (denial !== null) {
        return denial;
      }

      warn('panel.score.failed', {
        workItemKey,
        preflight,
        error: categoryOf(error),
      });

      // No Verdict, and therefore no action: a scoring path that failed outright reports the
      // fault and nothing else. The one thing it must never do is answer ALLOW (Req 11.5).
      return failed('ENGINE_ERROR');
    }
  };

  /* ---------------------------------------------------------------------- */
  /* The override flow (Req 12.1–12.7, 15.3)                                */
  /* ---------------------------------------------------------------------- */

  const requestApproval = async (
    request: PanelRequest<RequestApprovalPayload>,
  ): Promise<PanelResponse<PanelApprovalRequestResult>> => {
    const viewer = viewerOf(request?.context);

    if (viewer === null) {
      return failed('VIEWER_UNRESOLVED');
    }

    const verdictId = text(request?.payload?.verdictId);
    const justification = text(request?.payload?.justification);

    if (verdictId === '') {
      return failed('INVALID_INPUT', ['verdictId']);
    }

    // Length is the core's rule (Req 12.1), not this module's: an empty field is invalid input, a
    // short one is a refusal the service words for itself.
    if (justification === '') {
      return failed('INVALID_INPUT', ['justification']);
    }

    const { cfg, deadline, fallback } = await openInvocation('panel.requestApproval');
    const instant = now();

    try {
      const result = await deps.approvals.request(verdictId, viewer, justification, {
        deadline,
        now: instant,
        ...(fallback ? {} : { cfg }),
      });

      if (!result.ok) {
        return {
          ok: false,
          outcome: 'REFUSED',
          refusal: result.failure,
          message: result.message,
          ...(result.existing === undefined
            ? {}
            : { approval: approvalView(result.existing, viewer, null) }),
        };
      }

      return {
        ok: true,
        approval: approvalView(result.request, viewer, result.eligibility),
        created: result.created,
        adminsUnresolved: result.adminsUnresolved,
        membershipUnresolved: result.membershipUnresolved,
      };
    } catch (error) {
      warn('panel.requestApproval.failed', { verdictId, error: categoryOf(error) });

      return failed('ENGINE_ERROR');
    }
  };

  /**
   * Approve or decline, through the identical gate (Req 12.3–12.7).
   *
   * The verb is the only difference, and it is chosen by the caller of this helper rather than by
   * anything in the payload, so neither definition can be made to run the other.
   */
  const settle = async (
    verb: 'approve' | 'reject',
    request: PanelRequest<ApprovalDecisionPayload>,
  ): Promise<PanelResponse<PanelApprovalDecisionResult>> => {
    const viewer = viewerOf(request?.context);

    if (viewer === null) {
      return failed('VIEWER_UNRESOLVED');
    }

    const supplied = text(request?.payload?.requestId);
    const verdictId = text(request?.payload?.verdictId);
    const requestId = supplied !== '' ? supplied : verdictId === '' ? '' : requestIdFor(verdictId);

    if (requestId === '') {
      return failed('INVALID_INPUT', ['requestId']);
    }

    const { cfg, deadline, fallback } = await openInvocation(`panel.${verb}`);
    const instant = now();
    const options = {
      deadline,
      now: instant,
      ...(fallback ? {} : { cfg }),
    };

    try {
      const result =
        verb === 'approve'
          ? await deps.approvals.approve(requestId, viewer, options)
          : await deps.approvals.reject(requestId, viewer, options);

      if (!result.ok) {
        return {
          ok: false,
          outcome: 'REFUSED',
          refusal: result.rejection,
          ...(result.reasonCode === undefined ? {} : { reasonCode: result.reasonCode }),
          message: result.message,
          ...(result.request === undefined
            ? {}
            : { approval: approvalView(result.request, viewer, null) }),
        };
      }

      return {
        ok: true,
        approval: approvalView(result.request, viewer, null),
        outcome: result.outcome.outcome,
        approver: result.outcome.approver,
        at: result.outcome.at,
        authority: result.authority,
        recordId: result.record?.id ?? null,
        recorded: result.recorded,
        writeBackEnqueued: result.writeBackEnqueued,
      };
    } catch (error) {
      warn(`panel.${verb}.failed`, { requestId, error: categoryOf(error) });

      return failed('ENGINE_ERROR');
    }
  };

  const approve = (
    request: PanelRequest<ApprovalDecisionPayload>,
  ): Promise<PanelResponse<PanelApprovalDecisionResult>> => settle('approve', request);

  const reject = (
    request: PanelRequest<ApprovalDecisionPayload>,
  ): Promise<PanelResponse<PanelApprovalDecisionResult>> => settle('reject', request);

  const resolveApproval = async (
    request: PanelRequest<ResolveApprovalPayload>,
  ): Promise<PanelResponse<PanelApprovalDecisionResult>> => {
    const decision = text(request?.payload?.decision).toUpperCase();

    if (decision !== 'APPROVE' && decision !== 'REJECT') {
      return failed('INVALID_INPUT', ['decision']);
    }

    return settle(decision === 'APPROVE' ? 'approve' : 'reject', request);
  };

  return {
    getPanelData,
    refreshContract,
    listLinkedPullRequests,
    scorePullRequest,
    requestApproval,
    approve,
    reject,
    resolveApproval,
  };
};

/* -------------------------------------------------------------------------- */
/* The Forge binding                                                          */
/* -------------------------------------------------------------------------- */

/**
 * The `panel-resolver` function body (manifest: `index.panel`).
 *
 * The only place in this module that touches the platform. Each definition is handed the payload
 * and context as a plain {@link PanelRequest}, so every handler in {@link PanelHandlers} is
 * callable — and tested — without a Forge invocation envelope.
 *
 * Returned as the definitions handler rather than the `Resolver` instance, which is what
 * `src/index.ts` re-exports once the composition root wires it (spec task 29.1).
 */
export const createPanelResolver = (deps: PanelResolverDeps): ReturnType<Resolver['getDefinitions']> => {
  const handlers = createPanelHandlers(deps);
  const resolver = new Resolver();

  resolver.define<GetPanelDataPayload, PanelResponse<PanelData>>('getPanelData', (request) =>
    handlers.getPanelData({ payload: request.payload, context: request.context }),
  );

  resolver.define<WorkItemPayload, PanelResponse<PanelRefreshResult>>(
    'refreshContract',
    (request) => handlers.refreshContract({ payload: request.payload, context: request.context }),
  );

  resolver.define<ListPullRequestsPayload, PanelResponse<PanelPullRequestList>>(
    'listLinkedPullRequests',
    (request) =>
      handlers.listLinkedPullRequests({ payload: request.payload, context: request.context }),
  );

  resolver.define<ScorePullRequestPayload, PanelResponse<PanelScoreResult>>(
    'scorePullRequest',
    (request) => handlers.scorePullRequest({ payload: request.payload, context: request.context }),
  );

  resolver.define<RequestApprovalPayload, PanelResponse<PanelApprovalRequestResult>>(
    'requestApproval',
    (request) => handlers.requestApproval({ payload: request.payload, context: request.context }),
  );

  resolver.define<ApprovalDecisionPayload, PanelResponse<PanelApprovalDecisionResult>>(
    'approve',
    (request) => handlers.approve({ payload: request.payload, context: request.context }),
  );

  resolver.define<ApprovalDecisionPayload, PanelResponse<PanelApprovalDecisionResult>>(
    'reject',
    (request) => handlers.reject({ payload: request.payload, context: request.context }),
  );

  resolver.define<ResolveApprovalPayload, PanelResponse<PanelApprovalDecisionResult>>(
    'resolveApproval',
    (request) => handlers.resolveApproval({ payload: request.payload, context: request.context }),
  );

  return resolver.getDefinitions();
};
