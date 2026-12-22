/**
 * `score_change_drift` — the Verdict for a planned change (Req 16.4, 17.2, 17.3, 17.4, 8.4).
 *
 * The thinnest of the four, and the one where thinness is the point: it parses three fields,
 * hands them to `VerdictService.evaluatePreflight`, and projects the outcome. No scoring, no
 * thresholds, no policy, no decision — every one of those lives behind the service, which is the
 * only place in the app that produces a Verdict.
 *
 * ## Why the port is `evaluatePreflight` alone
 *
 * {@link ScoreVerdictPort} is `Pick<VerdictService, 'evaluatePreflight'>`. Neither `evaluate`
 * (which takes a caller-built Change_Set) nor `evaluatePullRequest` is reachable from here, and
 * that is the structural form of Req 17.2: a change that arrives through an action or an MCP tool
 * *is* a Preflight_Request, with `AGENT` authorship and the caller as Agent_Operator, because the
 * only entry point available treats it as one. There is no flag to set and no branch to take.
 *
 * The three consequences all follow from the ingestor, which this handler relies on rather than
 * re-implements (Req 4.3):
 *
 * - A Preflight_Request from any non-`HUMAN_UI` origin carries `PREFLIGHT_SOURCE`, which is agent
 *   evidence, so the Change_Set is `AGENT`.
 * - A declared `HUMAN` can only *add* human evidence on top of that, producing `MIXED` — which is
 *   as restricted as `AGENT` — and never `HUMAN`. The schema has no authorship field at all, so
 *   the declaration never even arrives; the ingestor's rule is the second line of the same
 *   defence (Req 8.4).
 * - The caller becomes the Agent_Operator, or `UNRESOLVED` if they are themselves a registered
 *   agent account, which the decision chain answers with the containment floor (Req 4.4, 10.7).
 *
 * ## What the agent cannot influence
 *
 * Exactly what the design says it may send: `workItemKey`, `changedPaths`, `changeSummary`. The
 * Intent_Contract is assembled from Jira and Confluence as the calling user; the Acceptance_
 * Criteria coverage is computed by the app's own provider; the declared areas, the protected
 * areas, the policy rules, the weights, and the thresholds all come from the installation. The
 * agent supplies the Change_Set under evaluation and nothing else — see `inputs.ts` for the
 * field-by-field account, and {@link ScoreView.agentSuppliedCoverage}, which is always `null`.
 *
 * ## The budget
 *
 * `surfaceFor(caller)` is `ACTION` or `MCP`, and both resolve to
 * `min(actionBudgetMs, decisionBudgetMs)` — 12 s by default, against the panel's 20 s (Req 11.1).
 * The service opens the deadline from that surface, so this handler sets no budget of its own; it
 * only names the surface honestly.
 *
 * MCP-specific response shaping — the pre-flight envelope of Req 17.3 — is task 28.1, in
 * `mcpResponse.ts`. {@link buildScoreView} is its input: everything that envelope needs is
 * already on the view, so the MCP path reshapes one answer rather than asking for a second.
 */

import type { Clock } from '../../core/deadline';
import type { ReasonCode, Verdict } from '../../core/types';
import type { Explanation } from '../../services/explanationGenerator';
import {
  AgentMutationRejectedError,
  ContractAccessDeniedError,
} from '../../services/intentContractBuilder';
import {
  absentContract,
  type VerdictOutcome,
  type VerdictService,
} from '../../services/verdictService';
import { NO_AGENT_COVERAGE, type AgentCoverageAssessment } from './agentCoverage';
import {
  callerFor,
  categoryOf,
  defaultActionLogger,
  fail,
  invalidInput,
  logSafely,
  succeed,
  surfaceFor,
  unauthenticated,
  type ActionContext,
  type ActionLogger,
  type ActionResult,
} from './invocation';
import { parseScoreChangeDrift } from './inputs';
import {
  changeSetView,
  componentViews,
  contractRefView,
  partialContextWarning,
  pathToAllowView,
  type ChangeSetView,
  type ComponentScoreView,
  type ContractRefView,
  type PathToAllowView,
} from './views';
import type { SecretPattern } from '../../core/redact';

/**
 * Pre-flight evaluation, as the one entry point this action calls (Req 17.2).
 *
 * `evaluate` and `evaluatePullRequest` are out of reach on purpose: an action cannot score a
 * Change_Set it assembled itself, and it cannot claim to be scoring someone's pull request.
 */
export type ScoreVerdictPort = Pick<VerdictService, 'evaluatePreflight'>;

/** The request instant, ISO-8601. Supplied by the composition root, never by the caller. */
export type InstantSource = () => string;

export interface ScoreChangeDriftDeps {
  readonly verdicts: ScoreVerdictPort;
  /** Stamped on the Verdict and used for the spend buckets (Req 22.6). */
  readonly now?: InstantSource;
  readonly clock?: Clock;
  readonly logger?: ActionLogger;
  readonly secretPatterns?: readonly SecretPattern[];
}

/** How the request was degraded, if it was. Each flag can only have tightened the Verdict. */
export interface ScoreDegradation {
  /** The Decision_Budget was spent before the Verdict was reached; answered ASK (Req 11.1). */
  readonly budgetExceeded: boolean;
  /** A step failed and the chain was told so; answered ASK (Req 11.2). */
  readonly engineError: boolean;
  /** Every component was excluded, so there is no Drift_Score to report (Req 8.2). */
  readonly scoreUnavailable: boolean;
  /** False when the Decision_Record could not be appended; the Verdict stands (Req 18.1). */
  readonly persisted: boolean;
}

/** The answer to `score_change_drift` (Req 16.4, 17.3). */
export interface ScoreView {
  /** The Verdict as recorded: action, Drift_Score, reason codes, deciding rule, lineage. */
  readonly verdict: Verdict;
  /** The recorded Component_Scores, in fixed order and without component detail (Req 22.3). */
  readonly components: readonly ComponentScoreView[];
  readonly reasonCodes: readonly ReasonCode[];
  /** The deterministic explanation: template, citations, suggestions, bounded evidence (Req 14). */
  readonly explanation: Explanation;
  /** The Change_Set as the app read it — including the authorship it assigned (Req 17.2). */
  readonly changeSet: ChangeSetView;
  /** What the Verdict was decided against (Req 2.1). */
  readonly contract: ContractRefView;
  /** True for a Preflight_Request; the Decision_Record is marked PREFLIGHT (Req 17.4). */
  readonly preflight: boolean;
  /** Non-null exactly when some intent source could not be read (Req 3.4, 3.5). */
  readonly partialContextWarning: string | null;
  /**
   * Always `null`: no action accepts an agent-supplied coverage assessment, so the app graded
   * this change itself (Req 6.1, 8.4). `agentCoverage.ts` holds the rule for any future path.
   */
  readonly agentSuppliedCoverage: AgentCoverageAssessment | null;
  /**
   * The Path_To_Allow for an ASK or BLOCK Verdict, with the components it held (Req 25.15): the
   * smallest path removals that would make the Verdict less restrictive, or "no path to ALLOW"
   * with the deciding rule. `NOT_AVAILABLE` when the analyzer failed or was skipped for lack of
   * budget (Req 25.20). Omitted for ALLOW. Advisory: it never changes the Verdict above.
   */
  readonly pathToAllow?: PathToAllowView;
  readonly degraded: ScoreDegradation;
}

/**
 * Projects an evaluated request into the action's answer.
 *
 * Exported for `mcpResponse.ts` (task 28.1), which shapes the MCP pre-flight envelope from this
 * view. Pure: it reads the outcome and nothing else.
 */
export const buildScoreView = (outcome: VerdictOutcome): ScoreView => {
  // The contract the Verdict was decided against. `absentContract` is the pipeline's own stand-in
  // for a request that had none — no Work_Item referenced, or assembly ran out of budget — and
  // reusing it keeps the view describing the same subject the decision chain saw: every
  // completeness category `POSSIBLY_OMITTED`, which is why such a Verdict carries
  // `PARTIAL_CONTEXT` (Req 3.5, 4.5, 11.1).
  const subject = outcome.contract ?? absentContract(outcome.changeSet.workItemKey);
  const pathToAllow = pathToAllowView(outcome.verdict.action, outcome.pathToAllow);

  return {
    verdict: outcome.verdict,
    components: componentViews(outcome.verdict),
    reasonCodes: outcome.verdict.reasonCodes,
    explanation: outcome.explanation,
    changeSet: changeSetView(outcome.changeSet),
    contract: contractRefView(subject),
    preflight: outcome.verdict.preflight,
    partialContextWarning: partialContextWarning(subject.contextCompleteness),
    agentSuppliedCoverage: NO_AGENT_COVERAGE,
    ...(pathToAllow === null ? {} : { pathToAllow }),
    degraded: {
      budgetExceeded: outcome.budgetExceeded,
      engineError: outcome.engineError,
      scoreUnavailable: outcome.verdict.driftScore === 'UNAVAILABLE',
      persisted: outcome.persisted,
    },
  };
};

/** The handler the composition root exports as `index.score` (manifest `act-score`). */
export type ScoreChangeDriftAction = (
  payload: unknown,
  ctx: ActionContext,
) => Promise<ActionResult<ScoreView>>;

export const createScoreChangeDriftAction = (
  deps: ScoreChangeDriftDeps,
): ScoreChangeDriftAction => {
  const logger = deps.logger ?? defaultActionLogger;
  const patterns = deps.secretPatterns ?? [];
  const clock: Clock = deps.clock ?? ((): number => Date.now());
  const now: InstantSource = deps.now ?? ((): string => new Date(clock()).toISOString());

  return async (payload, ctx) => {
    const caller = callerFor(ctx);

    if (caller === null) {
      return unauthenticated(patterns);
    }

    const parsed = parseScoreChangeDrift(payload);

    if (!parsed.ok) {
      return invalidInput(parsed.fields, patterns);
    }

    const { workItemKey, changedPaths } = parsed.value;
    const surface = surfaceFor(caller);

    try {
      const outcome = await deps.verdicts.evaluatePreflight(
        // A fresh object built from the parsed fields alone. Whatever else the payload carried is
        // not dropped here — it was never read (see `inputs.ts`). In particular there is no
        // `authorshipType`: the ingestor decides authorship from the caller's origin (Req 17.2).
        {
          workItemKey,
          changedPaths,
          ...(parsed.value.changeSummary === undefined
            ? {}
            : { changeSummary: parsed.value.changeSummary }),
        },
        caller,
        surface,
        now(),
      );

      const view = buildScoreView(outcome);

      logSafely(
        logger,
        'debug',
        'action.scoreChangeDrift.decided',
        {
          surface,
          origin: caller.origin,
          workItemKey,
          verdictId: outcome.verdict.id,
          action: outcome.verdict.action,
          decidingRule: outcome.verdict.decidingRule,
          driftScore: outcome.verdict.driftScore,
          authorshipType: outcome.changeSet.authorshipType,
          preflight: outcome.verdict.preflight,
          changedPaths: outcome.changeSet.changedPaths.length,
          persisted: outcome.persisted,
          budgetExceeded: outcome.budgetExceeded,
          engineError: outcome.engineError,
          elapsedMs: outcome.elapsedMs,
        },
        patterns,
      );

      return succeed(view, patterns);
    } catch (error) {
      if (error instanceof ContractAccessDeniedError) {
        return fail(
          'FORBIDDEN',
          `you may not read the Intent_Contract for ${workItemKey}, so the change cannot be scored`,
          { detail: { denial: error.denial, workItemKey } },
          patterns,
        );
      }

      if (error instanceof AgentMutationRejectedError) {
        return fail(
          'FORBIDDEN',
          'an action may not create or amend an Intent_Contract',
          { detail: { reasonCode: error.reasonCode, origin: error.origin, workItemKey } },
          patterns,
        );
      }

      logSafely(
        logger,
        'warn',
        'action.scoreChangeDrift.failed',
        { surface, workItemKey, error: categoryOf(error) },
        patterns,
      );

      // No Verdict is invented, and in particular no ALLOW: an action that could not reach a
      // decision says so, and the caller is left where they were (Req 11.5).
      return fail(
        'ENGINE_ERROR',
        `the change for ${workItemKey} could not be scored; try again`,
        { detail: { workItemKey } },
        patterns,
      );
    }
  };
};
