/**
 * MCP-specific response shaping for the single `rovo:mcp` module, `idg-mcp`
 * (Req 3.4, 17.2, 17.3, 17.4, 17.6).
 *
 * The manifest declares the four actions once and references the same four keys from
 * `rovo:agent.actions` and `rovo:mcp.tools`, so there is one handler per tool and this module adds
 * no second implementation of anything. It takes what a handler already answered and reshapes it
 * for a reader that is not Rovo: an external client — Kiro, Cursor, Claude Code, MCP Inspector —
 * that gets JSON and no conversation, and that has to branch on it without a human in the loop.
 *
 * ## What "shaping" means here, and what it is not
 *
 * Every field below is read off a handler's answer. Nothing is re-derived, nothing is recomputed,
 * and no service is called: {@link shapePreflight} takes `buildScoreView`'s output and the other
 * three take their handler's view. The three things the shaping actually does are:
 *
 * 1. **Lift Req 17.3's lists to the top level.** The out-of-scope paths, the unaddressed
 *    criteria, and the corrective suggestions live on `explanation.evidence`, which the
 *    explanation generator populated precisely so no surface has to parse prose back into data.
 *    An MCP client reads them at the root of the result rather than two levels down.
 * 2. **Say what the client should do next.** {@link MCP_NEXT_STEPS} is the ALLOW / ASK / BLOCK
 *    branch of the design's pre-flight flow, in words, next to the Verdict that selected it.
 * 3. **Name itself.** Every response carries the tool, the manifest key, the envelope version,
 *    the surface, and the budget that applied, and every by-nature-optional field is present as
 *    `null` rather than absent. A client that pins {@link MCP_ENVELOPE_VERSION} can rely on the
 *    shape; a client that does not can still discriminate on `ok` and `outcome`.
 *
 * ## An agent reaching this surface is still an agent
 *
 * The containment rules are upstream of this file and stay there. There is no field on any shape
 * below through which a caller could declare authorship, supply its own intent or criteria, widen
 * the declared scope, grade its own change, or nominate an approver — because the only inputs to
 * these functions are a handler's own answer and the installation's configuration. The payload
 * never reaches them.
 *
 * What the responses *do* carry is the app's reading of those rules, stated out loud, so a client
 * cannot mistake what happened: `authorship.assignedBy: 'APP'` with `declaredByCaller: false`
 * (Req 17.2), `mutable: false` on the contract result (Req 2.5, 16.8),
 * `approvableByThisTool: false` with `approvalHappensIn: 'JIRA_ISSUE_PANEL'` on the approval
 * result (Req 12.4), and `agentSuppliedCoverage: null` on the pre-flight result (Req 6.1, 8.4).
 *
 * {@link createMcpTools} wraps the four handlers with the channel pinned to `MCP`, which is the
 * one place the composition root needs for this surface: the channel decides the budget and the
 * recorded surface, and it comes from the manifest's knowledge of how a function was reached, not
 * from anything a caller sent.
 *
 * ## Three ways to say no, carried through unchanged
 *
 * The handlers answer with one {@link ActionFailure} vocabulary, and the panel resolver's reading
 * of a refusal is the right one for a machine client too, so the same three kinds appear here:
 *
 * - **DENIED** — the caller may not do this. `UNAUTHENTICATED` (the platform named no account, and
 *   every read runs as the caller — Req 17.6) and `FORBIDDEN` (a permission denial from the
 *   contract or audit layer).
 * - **REFUSED** — the workflow said no, and the answer is final and expected: not found on this
 *   installation, a Verdict that is not overridable, a request already on file.
 * - **FAILED** — a fault. The message is a fixed string chosen from {@link McpFailure}, never a
 *   thrown error's message, never its stack, and never the handler's own prose; no `detail` is
 *   carried either. The failing inputs are named for `INVALID_INPUT`, because an input error the
 *   client can correct is useless without the field names (Req 16.7, 22.4).
 *
 * None of the three carries a Verdict, an action, or a Drift_Score — structurally, since no
 * refusal type below has such a field. An MCP tool that could not answer says so; it does not
 * report an ALLOW it never earned (Req 11.5).
 *
 * ## Nothing secret, on no path
 *
 * The handler responses arrive redacted: `succeed` and `fail` pass everything through
 * `redactSecretsDeep` before it leaves a handler (Req 22.5). This module adds no path around
 * that — it has no access to the pipeline, the payload, or storage — and finishes by running the
 * shaped envelope through `redactSecretsDeep` once more. That second pass is additive: it can
 * only remove, so it cannot reintroduce anything, and it means a future handler change that
 * loosened its own redaction would still not leak through the MCP surface.
 *
 * {@link McpApprovalResult} goes further than redaction: it has no `justification` field at all.
 * The handler's {@link ApprovalRequestView} does not expose one either, and this shape is built
 * field by field rather than by spreading the view, so a field added to the view later cannot
 * appear here by accident.
 */

import { defaultConfiguration } from '../../core/config';
import { surfaceBudgetMs } from '../../core/deadline';
import { redactSecretsDeep, type SecretPattern } from '../../core/redact';
import type {
  AccountId,
  ApprovalStatus,
  DriftConfiguration,
  DriftScoreValue,
  ReasonCode,
  Surface,
  Verdict,
  VerdictAction,
} from '../../core/types';
import type {
  CriterionReference,
  Explanation,
  ExplanationEvidence,
} from '../../services/explanationGenerator';
import type { ExplainVerdictAction, ExplainVerdictView } from './explainVerdict';
import type { GetIntentContractAction } from './getIntentContract';
import {
  actionContextFrom,
  type ActionContext,
  type ActionErrorCode,
  type ActionFailure,
  type ActionFieldError,
  type ActionResult,
} from './invocation';
import type { APPROVAL_SURFACE, RequestApprovalAction, ApprovalRequestView } from './requestApproval';
import type { ScoreChangeDriftAction, ScoreDegradation, ScoreView } from './scoreChangeDrift';
import type {
  ChangeSetView,
  ComponentScoreView,
  ContractRefView,
  IntentContractView,
  PathToAllowView,
} from './views';

/* -------------------------------------------------------------------------- */
/* The surface                                                                */
/* -------------------------------------------------------------------------- */

/** The `rovo:mcp` module key in `manifest.yml`. Exactly one such module may be declared. */
export const MCP_MODULE_KEY = 'idg-mcp' as const;

/** Which surface budget an MCP tool call gets, and which surface a Verdict records (Req 11.1). */
export const MCP_SURFACE = 'MCP' as const satisfies Surface;

/**
 * The envelope version an external client can pin.
 *
 * Bumped only for a change a client could not have tolerated — a removed field, a renamed
 * discriminant, a changed meaning. Adding a field does not bump it.
 */
export const MCP_ENVELOPE_VERSION = 1 as const;

/** The four tools, by the `name` each `action` module declares (Req 17.1). */
export const MCP_TOOLS = [
  'get_intent_contract',
  'score_change_drift',
  'request_approval',
  'explain_verdict',
] as const;
export type McpTool = (typeof MCP_TOOLS)[number];

/** The manifest `action` key behind each tool, which is what `rovo:mcp.tools` references. */
export const MCP_TOOL_KEYS: Record<McpTool, string> = Object.freeze({
  get_intent_contract: 'get-intent-contract',
  score_change_drift: 'score-change-drift',
  request_approval: 'request-approval',
  explain_verdict: 'explain-verdict',
});

/**
 * The MCP budget: `min(actionBudgetMs, decisionBudgetMs)` for the configuration in force
 * (Req 11.1).
 *
 * The same value `surfaceFor`/`openActionRequest` give an `MCP` caller — read from the same
 * function rather than restated, so a site that lowered `actionBudgetMs` is reported honestly.
 */
export const mcpBudgetMs = (cfg: DriftConfiguration = defaultConfiguration()): number =>
  surfaceBudgetMs(MCP_SURFACE, cfg);

/** The default MCP budget: 12 s, against the panel's 20 s. */
export const MCP_BUDGET_MS = mcpBudgetMs();

/**
 * What a client should do with each Verdict, as the design's pre-flight branch (Req 17.3, 17.7).
 *
 * The shipped agent instruction says the same thing; this field says it in the response, so a
 * client that never read the instruction still branches correctly. Note what ASK does *not* say:
 * an agent is never told to approve, because it cannot (Req 12.4).
 */
export const MCP_NEXT_STEPS: Record<VerdictAction, string> = Object.freeze({
  ALLOW: 'Proceed. The planned change is consistent with the declared intent; open the pull request.',
  ASK: 'Pause. Show this rationale to the human you are working for and let them decide. An override is requested and approved in the Jira issue panel; you cannot approve it.',
  BLOCK: 'Stop. Do not open the pull request. Revise the plan to remove the drift listed in outOfScopePaths and unaddressedCriteria, then call score_change_drift again.',
});

/* -------------------------------------------------------------------------- */
/* The envelope                                                               */
/* -------------------------------------------------------------------------- */

/** Present on every response, successful or not, so a client can read it without branching. */
export interface McpEnvelopeHead {
  readonly tool: McpTool;
  /** The manifest `action` key, for a client correlating a result with the declared tool. */
  readonly toolKey: string;
  readonly envelopeVersion: typeof MCP_ENVELOPE_VERSION;
  readonly mcpModule: typeof MCP_MODULE_KEY;
  readonly surface: typeof MCP_SURFACE;
  /** `min(actionBudgetMs, decisionBudgetMs)` for the configuration in force (Req 11.1). */
  readonly budgetMs: number;
}

/** The caller may not do this. Never a Verdict, and never an action (Req 17.6, 18.4). */
export const MCP_DENIALS = ['UNAUTHENTICATED', 'FORBIDDEN'] as const;
export type McpDenial = (typeof MCP_DENIALS)[number];

/** The workflow said no, and the answer is final and expected (Req 12.1–12.6, 16.6). */
export const MCP_REFUSALS = ['NOT_FOUND', 'REFUSED'] as const;
export type McpRefusalCode = (typeof MCP_REFUSALS)[number];

/** A fault. The message comes from {@link MCP_FAILURE_MESSAGES}, never from an error. */
export const MCP_FAILURES = ['INVALID_INPUT', 'ENGINE_ERROR'] as const;
export type McpFailure = (typeof MCP_FAILURES)[number];

/**
 * Which of the three kinds each handler error code is.
 *
 * Exhaustive over {@link ActionErrorCode} by type, so adding a code to the handler vocabulary
 * fails this build rather than falling into a default arm that could mis-describe it.
 *
 * `INVALID_INPUT` is a fault rather than a refusal because the call itself was malformed: the
 * workflow never ran, so there is nothing for it to have said no to. The client corrects the
 * named fields and calls again.
 */
const OUTCOME_OF: Record<ActionErrorCode, 'DENIED' | 'REFUSED' | 'FAILED'> = Object.freeze({
  INVALID_INPUT: 'FAILED',
  UNAUTHENTICATED: 'DENIED',
  FORBIDDEN: 'DENIED',
  NOT_FOUND: 'REFUSED',
  REFUSED: 'REFUSED',
  ENGINE_ERROR: 'FAILED',
});

/**
 * The fixed message for each fault.
 *
 * Chosen from the code, which is the point: a thrown collaborator's message may name a host, a
 * query, or a payload fragment, and none of that crosses this boundary. Only the error's category
 * is logged, by the handler, and nothing of it is returned (Req 22.4).
 */
export const MCP_FAILURE_MESSAGES: Record<McpFailure, string> = Object.freeze({
  INVALID_INPUT:
    'This tool call did not carry the inputs the tool declares. Each unusable input is named in fields; correct them and call again.',
  ENGINE_ERROR:
    'This tool could not answer. No verdict was produced and nothing was changed. Try again.',
});

/** The fallback wording for a denial or refusal that arrived without a message of its own. */
export const MCP_REFUSAL_MESSAGES: Record<McpDenial | McpRefusalCode, string> = Object.freeze({
  UNAUTHENTICATED:
    'This tool call carries no authenticated Atlassian account. Every read runs as the calling user, so there is no one to run it as.',
  FORBIDDEN: 'Your Atlassian account may not read what this tool call asked for.',
  NOT_FOUND:
    'Nothing with that id is stored on this installation. Tool calls are stateless and read only what this site has stored.',
  REFUSED: 'This installation refused the request.',
});

export interface McpOk<T> extends McpEnvelopeHead {
  readonly ok: true;
  readonly outcome: 'OK';
  readonly result: T;
}

/** The caller may not do this. Carries no action and no Drift_Score (Req 11.5). */
export interface McpDenied extends McpEnvelopeHead {
  readonly ok: false;
  readonly outcome: 'DENIED';
  readonly denial: McpDenial;
  readonly message: string;
  /** Categorical context only — a denial name, a reason code, an id. Never free-form content. */
  readonly detail: Readonly<Record<string, string | number | boolean>> | null;
}

/** The workflow said no. Carries no action and no Drift_Score (Req 11.5). */
export interface McpRefused extends McpEnvelopeHead {
  readonly ok: false;
  readonly outcome: 'REFUSED';
  readonly refusal: McpRefusalCode;
  readonly message: string;
  readonly detail: Readonly<Record<string, string | number | boolean>> | null;
}

/**
 * A fault. Carries no action, no Drift_Score, and no `detail`: the code and its fixed message are
 * the whole answer, plus the named fields when the inputs were the problem (Req 16.7, 22.4).
 */
export interface McpFailed extends McpEnvelopeHead {
  readonly ok: false;
  readonly outcome: 'FAILED';
  readonly failure: McpFailure;
  /** Always `MCP_FAILURE_MESSAGES[failure]`. */
  readonly message: string;
  readonly fields: readonly ActionFieldError[] | null;
}

export type McpRefusal = McpDenied | McpRefused | McpFailed;

/** Either the tool's result or one of the three refusals. */
export type McpResponse<T> = McpOk<T> | McpRefusal;

/** Narrows an {@link McpResponse} to its success arm. */
export const isMcpOk = <T>(response: McpResponse<T>): response is McpOk<T> => response.ok;

/* -------------------------------------------------------------------------- */
/* Result shapes                                                              */
/* -------------------------------------------------------------------------- */

/** `get_intent_contract`, for a client about to plan against the contract (Req 16.3, 3.4). */
export interface McpContractResult {
  readonly workItemKey: string;
  /** 0 when no version could be stored; such a contract is not the stored lineage (Req 2.1). */
  readonly contractVersion: number;
  readonly versioned: boolean;
  /** False when the stored hash does not describe the stored content (Req 2.1). */
  readonly lineageVerified: boolean;
  /** The contract as the action answered it, unchanged. */
  readonly contract: IntentContractView;
  /** True when some intent source could not be read: findings may be incomplete (Req 3.4). */
  readonly partialContext: boolean;
  /** Non-null exactly when `partialContext`; names the categories and why (Req 3.4, 3.5). */
  readonly partialContextWarning: string | null;
  /** True when the sources held no intent at all (Req 1.7). */
  readonly insufficientIntent: boolean;
  /** Always false: no tool on this surface creates, amends, or deletes a contract (Req 2.5, 16.8). */
  readonly mutable: false;
  readonly note: string;
}

/** How the app read the Change_Set's authorship. The caller's claim is not an input (Req 17.2). */
export interface McpAuthorshipView {
  /**
   * The Authorship_Type the ingestor assigned: `AGENT` for a pre-flight call, or `MIXED` when
   * human evidence was also present. Never `HUMAN` on this surface (Req 4.3, 8.4).
   *
   * Carried as the string the handler's {@link ChangeSetView} reports rather than narrowed back
   * to the enum, because narrowing would mean re-deciding here what the app already decided.
   */
  readonly type: string;
  /** The authenticated caller, or `UNRESOLVED` when no accountable human was found (Req 4.4). */
  readonly agentOperator: string | null;
  /** Always `'APP'`: the app assigned this, from the invocation's origin. */
  readonly assignedBy: 'APP';
  /** Always false: the tool declares no authorship input, so none was read. */
  readonly declaredByCaller: false;
}

/** The Decision_Record this call appended, marked PREFLIGHT (Req 17.4, 18.1). */
export interface McpDecisionRecordView {
  /** A `VERDICT` record's id is its Verdict id, which is what `explain_verdict` takes. */
  readonly id: string;
  readonly kind: 'VERDICT';
  /** True when the record is marked PREFLIGHT, which a pre-flight Verdict always is (Req 17.4). */
  readonly preflight: boolean;
  /** False when the append failed; the Verdict still stands and is still returned (Req 18.1). */
  readonly persisted: boolean;
}

/** The Change_Set the Verdict was decided against, as the app read it (Req 4.3). */
export interface McpChangeSetView {
  readonly changeSetHash: string;
  readonly workItemKey: string | null;
  readonly changedPaths: readonly string[];
  readonly changedPathTotal: number;
  readonly changedPathsTruncated: boolean;
  /** The sanitized summary: secrets redacted, diff structure stripped (Req 22.3, 22.5). */
  readonly diffSummary: string;
  /** `PREFLIGHT` for this surface. */
  readonly source: string;
}

/** The explanation, as the deterministic template plus its citations (Req 14.1, 14.4). */
export interface McpExplanationView {
  readonly template: string;
  /** The LLM summary when one was produced; `null` otherwise (Req 14.2). */
  readonly narrative: string | null;
  readonly citations: Explanation['citations'];
}

/**
 * `score_change_drift` over MCP: the pre-flight envelope of Req 17.3.
 *
 * `decision`, `driftScore`, `reasonCodes`, and `decidingRule` are lifted off the Verdict so a
 * client can branch without walking into it; `verdict` is the recorded Verdict itself, so nothing
 * is lost by the lifting.
 */
export interface McpPreflightResult {
  /** ALLOW, ASK, or BLOCK — the branch the client takes. */
  readonly decision: VerdictAction;
  /** What to do about it, from {@link MCP_NEXT_STEPS}. */
  readonly nextStep: string;
  readonly driftScore: DriftScoreValue;
  readonly reasonCodes: readonly ReasonCode[];
  /** The chain step that produced the decision, e.g. `THRESHOLD`, `PROTECTED_AREA`. */
  readonly decidingRule: string;
  /** The Verdict as recorded, including its contract and configuration lineage (Req 18.2). */
  readonly verdict: Verdict;
  /** The recorded Component_Scores, in fixed order and without component detail (Req 22.3). */
  readonly components: readonly ComponentScoreView[];
  /** Changed paths matching no Declared_Area (Req 5.1, 17.3). */
  readonly outOfScopePaths: readonly string[];
  /** How many there were, which may exceed what is listed. */
  readonly outOfScopePathTotal: number;
  /** Acceptance_Criteria assessed NOT_ADDRESSED (Req 6.2, 17.3). */
  readonly unaddressedCriteria: readonly CriterionReference[];
  readonly unaddressedCriteriaTotal: number;
  /** Acceptance_Criteria assessed PARTIAL: addressed, but not fully. */
  readonly partialCriteria: readonly CriterionReference[];
  readonly partialCriteriaTotal: number;
  /** Corrective hints derived from the evidence (Req 17.3). */
  readonly suggestions: readonly string[];
  readonly explanation: McpExplanationView;
  /** True for a pre-flight call, which every call on this surface is (Req 17.2). */
  readonly preflight: boolean;
  readonly decisionRecord: McpDecisionRecordView;
  readonly authorship: McpAuthorshipView;
  readonly changeSet: McpChangeSetView;
  /** What the Verdict was decided against (Req 2.1). */
  readonly contract: ContractRefView;
  /** Non-null exactly when some intent source could not be read (Req 3.4, 3.5). */
  readonly partialContextWarning: string | null;
  /** The Context_Completeness categories reported POSSIBLY_OMITTED (Req 3.1, 3.5). */
  readonly partialContextCategories: readonly string[];
  /** Always null: the app graded this change itself (Req 6.1, 8.4). */
  readonly agentSuppliedCoverage: null;
  /**
   * For ASK and BLOCK only; absent for ALLOW (Req 25.15). The smallest removals from the plan that
   * would make the decision less restrictive, with the `held` components the advice assumed, or
   * `NO_PATH_TO_ALLOW` with the deciding rule, or `NOT_AVAILABLE`. Apply a listed removal only by
   * also not making that change, then call this tool again with every path you now intend to touch.
   */
  readonly pathToAllow?: PathToAllowView;
  /** Each flag can only have tightened the Verdict (Req 11.1, 11.2). */
  readonly degraded: ScoreDegradation;
}

/**
 * `request_approval` over MCP (Req 12.1, 12.2, 12.9, 16.5).
 *
 * Built field by field from {@link ApprovalRequestView} rather than by spreading it. The view has
 * no `justification`, and neither does this shape: the override's text is between the requester
 * and the human approver in the issue panel, and a field that is absent cannot be returned by a
 * client that asks for everything.
 */
export interface McpApprovalResult {
  readonly requestId: string;
  readonly verdictId: string;
  /** `PENDING`, always: this tool raises a request and nothing here settles one (Req 12.4). */
  readonly status: ApprovalStatus;
  /** The action being overridden. Preserved if the request expires (Req 12.8). */
  readonly originalAction: VerdictAction;
  /** Who may approve: team members and, failing that, project administrators (Req 12.2, 12.9). */
  readonly eligibleApprovers: readonly AccountId[];
  readonly routedToProjectAdmins: boolean;
  /** Who was removed from the pool — author, operator, requester, agent accounts (Req 12.3). */
  readonly excludedCandidates: readonly AccountId[];
  /** True when the Verdict came from a protected area: needs a project admin (Req 12.6). */
  readonly fromProtectedArea: boolean;
  /** The authenticated caller. Taken from the invocation, never from the payload. */
  readonly requester: AccountId;
  readonly createdAt: string;
  readonly expiresAt: string;
  /** False when an identical request already existed: a repeated call converges (Req 12.1). */
  readonly created: boolean;
  /** True when membership could not be fully read, so the pool may be smaller than it is. */
  readonly membershipUnresolved: boolean;
  readonly adminsUnresolved: boolean;
  /** Where a human resolves this request (Req 12.4, 16.8). */
  readonly approvalHappensIn: typeof APPROVAL_SURFACE;
  /** Always false. There is no MCP tool that approves, and an agent could not be an approver. */
  readonly approvableByThisTool: false;
  readonly note: string;
}

/** `explain_verdict` over MCP (Req 14.1, 16.6, 17.3, 18.5). */
export interface McpExplanationResult {
  readonly verdictId: string;
  readonly decision: VerdictAction;
  readonly decidingRule: string;
  readonly driftScore: DriftScoreValue;
  readonly reasonCodes: readonly ReasonCode[];
  readonly components: readonly ComponentScoreView[];
  readonly explanation: McpExplanationView;
  /** Lifted from the explanation's evidence, as on the pre-flight result (Req 17.3). */
  readonly outOfScopePaths: readonly string[];
  readonly outOfScopePathTotal: number;
  readonly unaddressedCriteria: readonly CriterionReference[];
  readonly unaddressedCriteriaTotal: number;
  readonly suggestions: readonly string[];
  /**
   * The stored Path_To_Allow for an ASK or BLOCK Verdict, or `NOT_AVAILABLE` when none is stored;
   * absent for ALLOW (Req 25.17). Read from storage, never recomputed.
   */
  readonly pathToAllow?: PathToAllowView;
  /** The contract version the Verdict cites, as far as it could be read (Req 18.5). */
  readonly contract: ContractRefView;
  /** False when that version could not be read back; the evidence above is incomplete. */
  readonly contractVersionAvailable: boolean;
  readonly preflight: boolean;
  /** Which surface produced the Verdict, which is not necessarily this one. */
  readonly verdictSurface: string;
  readonly createdAt: string;
  readonly partialContextWarning: string | null;
  /** Anything a reader should know about how complete this explanation is. */
  readonly warnings: readonly string[];
}

/* -------------------------------------------------------------------------- */
/* Shaping                                                                    */
/* -------------------------------------------------------------------------- */

export interface McpShapeOptions {
  /** The Drift_Configuration in force, for the reported budget. Defaults to the published one. */
  readonly cfg?: DriftConfiguration;
  /** Site-configured secret patterns, for the additive second redaction pass (Req 22.5). */
  readonly secretPatterns?: readonly SecretPattern[];
}

const headOf = (tool: McpTool, options: McpShapeOptions): McpEnvelopeHead => ({
  tool,
  toolKey: MCP_TOOL_KEYS[tool],
  envelopeVersion: MCP_ENVELOPE_VERSION,
  mcpModule: MCP_MODULE_KEY,
  surface: MCP_SURFACE,
  budgetMs: mcpBudgetMs(options.cfg),
});

const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const detailOf = (failure: ActionFailure): Readonly<Record<string, string | number | boolean>> | null =>
  failure.detail === undefined ? null : failure.detail;

/**
 * The refusal arm: one handler failure, read as DENIED, REFUSED, or FAILED.
 *
 * The `FAILED` branch takes its message from the code and drops `detail` and the handler's prose
 * entirely; the other two pass the app-authored message through, falling back to
 * {@link MCP_REFUSAL_MESSAGES} when there was none. No branch can produce an action or a score:
 * none of the three types has a field for one.
 */
const refusalOf = (tool: McpTool, failure: ActionFailure, options: McpShapeOptions): McpRefusal => {
  const head = headOf(tool, options);
  const outcome = OUTCOME_OF[failure.code];
  const message = trimmed(failure.message);

  if (outcome === 'FAILED') {
    const code: McpFailure = failure.code === 'INVALID_INPUT' ? 'INVALID_INPUT' : 'ENGINE_ERROR';

    return {
      ...head,
      ok: false,
      outcome: 'FAILED',
      failure: code,
      message: MCP_FAILURE_MESSAGES[code],
      fields: failure.fields === undefined ? null : failure.fields,
    };
  }

  if (outcome === 'DENIED') {
    const denial: McpDenial = failure.code === 'UNAUTHENTICATED' ? 'UNAUTHENTICATED' : 'FORBIDDEN';

    return {
      ...head,
      ok: false,
      outcome: 'DENIED',
      denial,
      message: message === '' ? MCP_REFUSAL_MESSAGES[denial] : message,
      detail: detailOf(failure),
    };
  }

  const refusal: McpRefusalCode = failure.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'REFUSED';

  return {
    ...head,
    ok: false,
    outcome: 'REFUSED',
    refusal,
    message: message === '' ? MCP_REFUSAL_MESSAGES[refusal] : message,
    detail: detailOf(failure),
  };
};

/**
 * One shaper: a handler result in, an MCP envelope out, redacted once more on the way (Req 22.5).
 *
 * The projection never sees a failure, so no shape below has to carry a "maybe there is no
 * verdict" case, and none of them can accidentally report one on a refusal.
 */
const shaped = <View, Result>(
  tool: McpTool,
  result: ActionResult<View>,
  project: (view: View) => Result,
  options: McpShapeOptions,
): McpResponse<Result> => {
  const response: McpResponse<Result> = result.ok
    ? { ...headOf(tool, options), ok: true, outcome: 'OK', result: project(result.data) }
    : refusalOf(tool, result, options);

  return redactSecretsDeep(response, options.secretPatterns ?? []);
};

/** An empty evidence reading, for an explanation that arrived without one. */
const NO_EVIDENCE: ExplanationEvidence = Object.freeze({
  outOfScopePaths: [],
  outOfScopePathTotal: 0,
  unaddressedCriteria: [],
  unaddressedCriteriaTotal: 0,
  partialCriteria: [],
  partialCriteriaTotal: 0,
  impactedTeams: [],
  impactedTeamTotal: 0,
  partialContextCategories: [],
});

const evidenceOf = (explanation: Explanation): ExplanationEvidence =>
  explanation.evidence ?? NO_EVIDENCE;

const explanationView = (explanation: Explanation): McpExplanationView => ({
  template: explanation.template,
  narrative: explanation.narrative ?? null,
  citations: explanation.citations,
});

const changeSetViewOf = (changeSet: ChangeSetView): McpChangeSetView => ({
  changeSetHash: changeSet.changeSetHash,
  workItemKey: changeSet.workItemKey ?? null,
  changedPaths: changeSet.changedPaths,
  changedPathTotal: changeSet.changedPathTotal,
  changedPathsTruncated: changeSet.changedPathsTruncated,
  diffSummary: changeSet.diffSummary,
  source: changeSet.source,
});

/** `get_intent_contract` shaped for an MCP client (Req 16.3, 3.4). */
export const shapeContract = (
  result: ActionResult<IntentContractView>,
  options: McpShapeOptions = {},
): McpResponse<McpContractResult> =>
  shaped(
    'get_intent_contract',
    result,
    (view) => ({
      workItemKey: view.workItemKey,
      contractVersion: view.version,
      versioned: view.version > 0,
      lineageVerified: view.hashVerified,
      contract: view,
      partialContext: view.completeness.partial,
      partialContextWarning: view.partialContextWarning,
      insufficientIntent: view.insufficientIntent,
      mutable: false as const,
      note: 'This contract is read-only over MCP. It is assembled from Jira and Confluence as the calling user; no tool on this surface creates, amends, or deletes it.',
    }),
    options,
  );

/**
 * `score_change_drift` shaped as the pre-flight envelope of Req 17.3.
 *
 * Takes `buildScoreView`'s output, which already carries everything this needs: the Verdict, the
 * recorded components, the explanation with its evidence, the Change_Set as the app read it, and
 * the partial-context warning. Nothing is asked of the pipeline a second time.
 */
export const shapePreflight = (
  result: ActionResult<ScoreView>,
  options: McpShapeOptions = {},
): McpResponse<McpPreflightResult> =>
  shaped(
    'score_change_drift',
    result,
    (view) => {
      const evidence = evidenceOf(view.explanation);

      return {
        decision: view.verdict.action,
        nextStep: MCP_NEXT_STEPS[view.verdict.action],
        driftScore: view.verdict.driftScore,
        reasonCodes: view.reasonCodes,
        decidingRule: view.verdict.decidingRule,
        verdict: view.verdict,
        components: view.components,
        outOfScopePaths: evidence.outOfScopePaths,
        outOfScopePathTotal: evidence.outOfScopePathTotal,
        unaddressedCriteria: evidence.unaddressedCriteria,
        unaddressedCriteriaTotal: evidence.unaddressedCriteriaTotal,
        partialCriteria: evidence.partialCriteria,
        partialCriteriaTotal: evidence.partialCriteriaTotal,
        suggestions: view.explanation.suggestions,
        explanation: explanationView(view.explanation),
        preflight: view.preflight,
        decisionRecord: {
          id: view.verdict.id,
          kind: 'VERDICT' as const,
          preflight: view.preflight,
          persisted: view.degraded.persisted,
        },
        authorship: {
          type: view.changeSet.authorshipType,
          agentOperator: view.changeSet.agentOperator,
          assignedBy: 'APP' as const,
          declaredByCaller: false as const,
        },
        changeSet: changeSetViewOf(view.changeSet),
        contract: view.contract,
        partialContextWarning: view.partialContextWarning,
        partialContextCategories: evidence.partialContextCategories,
        agentSuppliedCoverage: null,
        ...(view.pathToAllow === undefined ? {} : { pathToAllow: view.pathToAllow }),
        degraded: view.degraded,
      };
    },
    options,
  );

/** `request_approval` shaped for an MCP client. No `justification`, by construction (Req 12.1). */
export const shapeApproval = (
  result: ActionResult<ApprovalRequestView>,
  options: McpShapeOptions = {},
): McpResponse<McpApprovalResult> =>
  shaped(
    'request_approval',
    result,
    (view) => ({
      requestId: view.requestId,
      verdictId: view.verdictId,
      status: view.status,
      originalAction: view.originalAction,
      eligibleApprovers: view.eligibleApprovers,
      routedToProjectAdmins: view.routedToProjectAdmins,
      excludedCandidates: view.excludedCandidates,
      fromProtectedArea: view.fromProtectedArea,
      requester: view.requester,
      createdAt: view.createdAt,
      expiresAt: view.expiresAt,
      created: view.created,
      membershipUnresolved: view.membershipUnresolved,
      adminsUnresolved: view.adminsUnresolved,
      approvalHappensIn: view.approvalHappensIn,
      approvableByThisTool: false as const,
      note: view.note,
    }),
    options,
  );

/** `explain_verdict` shaped for an MCP client (Req 16.6, 17.3). */
export const shapeExplanation = (
  result: ActionResult<ExplainVerdictView>,
  options: McpShapeOptions = {},
): McpResponse<McpExplanationResult> =>
  shaped(
    'explain_verdict',
    result,
    (view) => {
      const evidence = evidenceOf(view.explanation);

      return {
        verdictId: view.verdictId,
        decision: view.action,
        decidingRule: view.decidingRule,
        driftScore: view.driftScore,
        reasonCodes: view.reasonCodes,
        components: view.components,
        explanation: explanationView(view.explanation),
        outOfScopePaths: evidence.outOfScopePaths,
        outOfScopePathTotal: evidence.outOfScopePathTotal,
        unaddressedCriteria: evidence.unaddressedCriteria,
        unaddressedCriteriaTotal: evidence.unaddressedCriteriaTotal,
        suggestions: view.explanation.suggestions,
        ...(view.pathToAllow === undefined ? {} : { pathToAllow: view.pathToAllow }),
        contract: view.contract,
        contractVersionAvailable: view.contractVersionAvailable,
        preflight: view.preflight,
        verdictSurface: view.surface,
        createdAt: view.createdAt,
        partialContextWarning: view.partialContextWarning,
        warnings: view.warnings,
      };
    },
    options,
  );

/* -------------------------------------------------------------------------- */
/* The four tools                                                             */
/* -------------------------------------------------------------------------- */

/** The four handlers this surface shapes. Narrowed to what `rovo:mcp.tools` references. */
export interface McpHandlers {
  readonly getContract: GetIntentContractAction;
  readonly score: ScoreChangeDriftAction;
  readonly requestApproval: RequestApprovalAction;
  readonly explain: ExplainVerdictAction;
}

/**
 * The four tools as an MCP client reaches them: `(payload, forgeContext)`.
 *
 * `forgeContext` is the platform's invocation context, and the channel is pinned to `MCP` here
 * rather than read out of it. That is the one thing this wrapper is for: the channel decides the
 * budget and the recorded surface, so it must come from the manifest's knowledge of how the
 * function was reached — a value lifted from an untyped object is exactly what must not be able
 * to widen a caller's standing (Req 11.1, 17.2, 17.6).
 */
export interface McpToolSurface {
  readonly getIntentContract: (
    payload: unknown,
    forgeContext: unknown,
  ) => Promise<McpResponse<McpContractResult>>;
  readonly scoreChangeDrift: (
    payload: unknown,
    forgeContext: unknown,
  ) => Promise<McpResponse<McpPreflightResult>>;
  readonly requestApproval: (
    payload: unknown,
    forgeContext: unknown,
  ) => Promise<McpResponse<McpApprovalResult>>;
  readonly explainVerdict: (
    payload: unknown,
    forgeContext: unknown,
  ) => Promise<McpResponse<McpExplanationResult>>;
}

/**
 * Wraps the four handlers for the MCP surface.
 *
 * Stateless, like the handlers themselves: nothing is carried between calls, which is what lets a
 * Rovo or MCP session that resolves to an installation with empty storage answer "not found on
 * this installation" rather than a guess (Req 16.3, 16.6).
 */
export const createMcpTools = (
  handlers: McpHandlers,
  options: McpShapeOptions = {},
): McpToolSurface => {
  const ctxOf = (forgeContext: unknown): ActionContext =>
    actionContextFrom(forgeContext, MCP_SURFACE);

  return {
    getIntentContract: async (payload, forgeContext) =>
      shapeContract(await handlers.getContract(payload, ctxOf(forgeContext)), options),
    scoreChangeDrift: async (payload, forgeContext) =>
      shapePreflight(await handlers.score(payload, ctxOf(forgeContext)), options),
    requestApproval: async (payload, forgeContext) =>
      shapeApproval(await handlers.requestApproval(payload, ctxOf(forgeContext)), options),
    explainVerdict: async (payload, forgeContext) =>
      shapeExplanation(await handlers.explain(payload, ctxOf(forgeContext)), options),
  };
};
