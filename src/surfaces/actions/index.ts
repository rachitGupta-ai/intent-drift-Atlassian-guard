/**
 * The four Rovo actions, which are also the four MCP tools (Req 16.2, 17.1).
 *
 * `manifest.yml` declares the four `action` modules once and references the same keys from both
 * `rovo:agent.actions` and the single `rovo:mcp.tools`, so there is one handler per key and no
 * second implementation for the MCP path:
 *
 * | manifest action key  | function key           | `src/index.ts` export | handler |
 * |----------------------|------------------------|-----------------------|---------|
 * | `get-intent-contract`| `act-get-contract`     | `getContract`         | {@link createGetIntentContractAction} |
 * | `score-change-drift` | `act-score`            | `score`               | {@link createScoreChangeDriftAction} |
 * | `request-approval`   | `act-request-approval` | `requestApproval`     | {@link createRequestApprovalAction} |
 * | `explain-verdict`    | `act-explain`          | `explain`             | {@link createExplainVerdictAction} |
 *
 * Every handler has the same two-parameter shape, `(payload, context)`, and the split is load
 * bearing: `payload` is what the agent said, `context` is what the platform says about the
 * invocation, and the {@link AgentCaller} is built from the context alone. The composition root
 * (task 29.1) adapts the Forge invocation with {@link actionContextFrom}, passing the channel the
 * manifest knows the function was reached through.
 *
 * None of the four creates, amends, or deletes an Intent_Contract, and none approves an
 * Approval_Request (Req 16.8). That is enforced by the ports each handler holds rather than by
 * checks it performs — see the header of each module.
 *
 * Still to come on this surface: `mcpResponse.ts` (task 28.1), which shapes the MCP pre-flight
 * envelope of Req 17.3 from {@link buildScoreView}'s output.
 */

export {
  ACTION_ERROR_CODES,
  AGENT_CHANNELS,
  actionContextFrom,
  callerFor,
  channelOf,
  defaultActionLogger,
  fail,
  invalidInput,
  isOk,
  notFoundOnInstallation,
  openActionRequest,
  succeed,
  surfaceFor,
  unauthenticated,
  type ActionConfigSource,
  type ActionContext,
  type ActionErrorCode,
  type ActionFailure,
  type ActionFieldError,
  type ActionLogger,
  type ActionRequest,
  type ActionRequestDeps,
  type ActionResult,
  type ActionSuccess,
  type AgentCaller,
  type AgentChannel,
} from './invocation';

export {
  MAX_ID_INPUT_CHARS,
  MAX_JUSTIFICATION_INPUT_CHARS,
  MAX_PATH_INPUT_CHARS,
  MAX_SUMMARY_INPUT_CHARS,
  parseExplainVerdict,
  parseGetIntentContract,
  parseRequestApproval,
  parseScoreChangeDrift,
  type ExplainVerdictInput,
  type GetIntentContractInput,
  type Parsed,
  type RequestApprovalInput,
  type ScoreChangeDriftInput,
} from './inputs';

export {
  MAX_VIEW_PATHS,
  changeSetView,
  completenessView,
  componentViews,
  contractRefView,
  contractView,
  partialContextWarning,
  PATH_TO_ALLOW_ADVISORY,
  PATH_TO_ALLOW_NOT_AVAILABLE,
  PATH_TO_ALLOW_UNAVAILABLE,
  pathToAllowView,
  type AcceptanceCriterionView,
  type ChangeSetView,
  type CompletenessCategoryView,
  type CompletenessView,
  type ComponentScoreView,
  type ContractRefView,
  type DeclaredAreaView,
  type IntentContractView,
  type IntentSourceView,
  type PathAlternativeView,
  type PathToAllowView,
} from './views';

export {
  NO_AGENT_COVERAGE,
  combineAgentCoverage,
  combineAgentDriftScore,
  recordAgentCoverage,
  usableScore,
  type AgentCoverageAssessment,
} from './agentCoverage';

export {
  createGetIntentContractAction,
  type ContractReadPort,
  type GetIntentContractAction,
  type GetIntentContractDeps,
} from './getIntentContract';

export {
  buildScoreView,
  createScoreChangeDriftAction,
  type ScoreChangeDriftAction,
  type ScoreChangeDriftDeps,
  type ScoreDegradation,
  type ScoreVerdictPort,
  type ScoreView,
} from './scoreChangeDrift';

export {
  APPROVAL_SURFACE,
  createRequestApprovalAction,
  type ApprovalRequestPort,
  type ApprovalRequestView,
  type RequestApprovalAction,
  type RequestApprovalDeps,
} from './requestApproval';

export {
  createExplainVerdictAction,
  type ExplainAuditPort,
  type ExplainContractPort,
  type ExplainGeneratorPort,
  type ExplainPathToAllowPort,
  type ExplainVerdictAction,
  type ExplainVerdictDeps,
  type ExplainVerdictView,
} from './explainVerdict';

import type { Clock } from '../../core/deadline';
import type { ActionRequestDeps } from './invocation';
import {
  createGetIntentContractAction,
  type ContractReadPort,
  type GetIntentContractAction,
} from './getIntentContract';
import {
  createScoreChangeDriftAction,
  type ScoreChangeDriftAction,
  type ScoreVerdictPort,
} from './scoreChangeDrift';
import {
  createRequestApprovalAction,
  type ApprovalRequestPort,
  type RequestApprovalAction,
} from './requestApproval';
import {
  createExplainVerdictAction,
  type ExplainAuditPort,
  type ExplainContractPort,
  type ExplainGeneratorPort,
  type ExplainPathToAllowPort,
  type ExplainVerdictAction,
} from './explainVerdict';

/**
 * Everything the four handlers need, as one object for the composition root.
 *
 * `contracts` is the intersection of the two read ports — `getOrAssemble` for
 * `get_intent_contract`, `getVersion` for `explain_verdict` — and still excludes `refresh`, so
 * the amend path remains unreachable from this surface however it is wired (Req 2.5, 16.8).
 */
export interface ActionSurfaceDeps extends ActionRequestDeps {
  readonly contracts: ContractReadPort & ExplainContractPort;
  readonly verdicts: ScoreVerdictPort;
  readonly approvals: ApprovalRequestPort;
  readonly audit: ExplainAuditPort;
  readonly explanations: ExplainGeneratorPort;
  /** The write-once Path_To_Allow store `explain_verdict` reads; read-only here (Req 25.17). */
  readonly pathToAllow?: ExplainPathToAllowPort | null;
  /** The request instant, ISO-8601. Supplied here, never by a caller. */
  readonly now?: () => string;
  readonly clock?: Clock;
}

/** The four handlers, keyed by the `src/index.ts` export each one backs. */
export interface ActionSurface {
  readonly getContract: GetIntentContractAction;
  readonly score: ScoreChangeDriftAction;
  readonly requestApproval: RequestApprovalAction;
  readonly explain: ExplainVerdictAction;
}

/**
 * Builds all four handlers from one dependency set.
 *
 * A convenience for task 29.1, not a requirement: each factory stands on its own, and a
 * composition root that wants to wire them separately — with a narrower port set per handler —
 * can. Handlers are stateless, so building them once per cold start and reusing them across
 * invocations is safe; nothing is carried between calls (Req 16.3).
 */
export const createActionSurface = (deps: ActionSurfaceDeps): ActionSurface => ({
  getContract: createGetIntentContractAction(deps),
  score: createScoreChangeDriftAction(deps),
  requestApproval: createRequestApprovalAction(deps),
  explain: createExplainVerdictAction(deps),
});
