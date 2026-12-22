/**
 * `request_approval` — raises an override request and returns the eligible approvers
 * (Req 12.1, 12.2, 12.9, 16.5, 16.8).
 *
 * The only non-GET action in the manifest, and the one that has to be read carefully: it
 * *requests* an approval. It does not grant one, and it structurally cannot.
 *
 * ## Why approving is unreachable from here
 *
 * {@link ApprovalRequestPort} is `Pick<ApprovalService, 'request'>`. `approve` and `reject` are
 * not on the port, so there is no expression in this file — or in any future edit to it that does
 * not also widen the port — that settles an Approval_Request. That is the first of three
 * independent barriers, and the other two are already in place beneath it:
 *
 * 1. **This port.** `approve`/`reject` are not reachable by type.
 * 2. **`checkApproval`'s agent gate.** It refuses every non-`HUMAN_UI` origin, and refuses a
 *    registered agent account even when it arrives through `HUMAN_UI`, with
 *    `AGENT_APPROVAL_REJECTED` (Req 12.4). Nothing this surface can construct carries a human
 *    origin — an `AgentCaller` is one of three agent origins — so even a wired-up `approve` would
 *    be refused.
 * 3. **One settlement path.** `ApprovalService` has exactly one `checkApproval` call and one
 *    `approvals.settle` call; this action adds no second path to either.
 *
 * The response says the same thing in words, through {@link ApprovalRequestView.approvalHappensIn}:
 * the request is pending, and a human resolves it in the Jira issue panel. The Rovo agent prompt
 * (task 27.2) is told never to claim it approved anything; this field is what it grounds that in.
 *
 * ## What the requester may and may not influence
 *
 * The verdict id and the justification, and nothing else. The approver pool is computed by the
 * service from Teamwork Graph membership and the project's administrators, with the change
 * author, the Agent_Operator, the requester themselves, and every registered agent account
 * excluded (Req 12.2, 12.3, 12.9). There is no field here for nominating an approver, and the
 * requester is taken from the invocation context rather than the payload — so an agent cannot
 * request on someone else's behalf, and cannot put itself in the pool it is asking to be judged
 * by.
 *
 * ## Refusals
 *
 * Every refusal the service can return is mapped to a typed error, because each means something
 * different to the caller and "it did not work" means nothing:
 *
 * | service failure | action error |
 * |---|---|
 * | `JUSTIFICATION_TOO_SHORT` | `INVALID_INPUT`, naming `justification` (Req 16.7) |
 * | `VERDICT_NOT_FOUND` | `NOT_FOUND` — "not found on this installation" (Req 16.6) |
 * | `BROWSE_DENIED`, `PERMISSION_UNRESOLVED` | `FORBIDDEN` |
 * | `NOT_OVERRIDABLE`, `NO_WORK_ITEM`, `ALREADY_REQUESTED` | `REFUSED`, with the reason |
 * | `STORAGE_ERROR`, `INVALID_REQUEST_ID`, `INVALID_REQUESTER` | `ENGINE_ERROR` |
 */

import type { SecretPattern } from '../../core/redact';
import type { AccountId, ApprovalStatus, VerdictAction } from '../../core/types';
import type {
  ApprovalRequestFailure,
  ApprovalRequestResult,
  ApprovalService,
} from '../../services/approvalService';
import {
  callerFor,
  categoryOf,
  defaultActionLogger,
  fail,
  invalidInput,
  logSafely,
  notFoundOnInstallation,
  openActionRequest,
  succeed,
  surfaceFor,
  unauthenticated,
  type ActionContext,
  type ActionFailure,
  type ActionRequestDeps,
  type ActionResult,
} from './invocation';
import { parseRequestApproval } from './inputs';

/**
 * Raising an override request, as the one method this action calls (Req 16.8).
 *
 * `approve` and `reject` are deliberately out of reach. An action may ask for a human decision
 * and may not be one (Req 12.4).
 */
export type ApprovalRequestPort = Pick<ApprovalService, 'request'>;

export interface RequestApprovalDeps extends ActionRequestDeps {
  readonly approvals: ApprovalRequestPort;
  /** The request instant, ISO-8601. Supplied by the composition root, never by the caller. */
  readonly now?: () => string;
}

/** Where a pending Approval_Request is resolved. Never an action, and never an agent (Req 12.4). */
export const APPROVAL_SURFACE = 'JIRA_ISSUE_PANEL' as const;

/** The answer to `request_approval` (Req 16.5). */
export interface ApprovalRequestView {
  readonly requestId: string;
  readonly verdictId: string;
  readonly status: ApprovalStatus;
  /** The action being overridden. Preserved if the request expires (Req 12.8). */
  readonly originalAction: VerdictAction;
  /** Who may approve: team members and, failing that, project administrators (Req 12.2, 12.9). */
  readonly eligibleApprovers: readonly AccountId[];
  /** True when no team member was eligible and the request fell to the administrators (Req 12.9). */
  readonly routedToProjectAdmins: boolean;
  /** Who was removed from the pool — author, operator, requester, agent accounts (Req 12.3). */
  readonly excludedCandidates: readonly AccountId[];
  /** True when the Verdict came from a protected area: needs a project admin (Req 12.6). */
  readonly fromProtectedArea: boolean;
  readonly requester: AccountId;
  readonly createdAt: string;
  readonly expiresAt: string;
  /** False when an identical request already existed: a repeated call converges (Req 12.1). */
  readonly created: boolean;
  /** True when team membership could not be fully read, so the pool may be smaller than it is. */
  readonly membershipUnresolved: boolean;
  /** True when the administrator list could not be read. */
  readonly adminsUnresolved: boolean;
  /** Where a human resolves this request. An action never approves (Req 12.4, 16.8). */
  readonly approvalHappensIn: typeof APPROVAL_SURFACE;
  /** Plain-language restatement of the line above, for a conversational surface (Req 16.1). */
  readonly note: string;
}

/** Which typed error a service refusal becomes. */
const FAILURE_CODES: Record<ApprovalRequestFailure, 'FORBIDDEN' | 'REFUSED' | 'ENGINE_ERROR'> = {
  JUSTIFICATION_TOO_SHORT: 'REFUSED', // remapped to INVALID_INPUT below, which names the field
  INVALID_REQUESTER: 'ENGINE_ERROR',
  INVALID_REQUEST_ID: 'ENGINE_ERROR',
  VERDICT_NOT_FOUND: 'REFUSED', // remapped to NOT_FOUND below
  NOT_OVERRIDABLE: 'REFUSED',
  NO_WORK_ITEM: 'REFUSED',
  PERMISSION_UNRESOLVED: 'FORBIDDEN',
  BROWSE_DENIED: 'FORBIDDEN',
  ALREADY_REQUESTED: 'REFUSED',
  STORAGE_ERROR: 'ENGINE_ERROR',
};

const refusalOf = (
  result: Extract<ApprovalRequestResult, { ok: false }>,
  patterns: readonly SecretPattern[],
): ActionFailure => {
  if (result.failure === 'JUSTIFICATION_TOO_SHORT') {
    return invalidInput([{ field: 'justification', message: result.message }], patterns);
  }

  if (result.failure === 'VERDICT_NOT_FOUND') {
    return notFoundOnInstallation('verdict with that id', patterns);
  }

  return fail(
    FAILURE_CODES[result.failure],
    result.message,
    {
      detail: {
        failure: result.failure,
        ...(result.existing === undefined ? {} : { existingRequestId: result.existing.id }),
      },
    },
    patterns,
  );
};

/**
 * The handler the composition root exports as `index.requestApproval`
 * (manifest `act-request-approval`, `actionVerb: CREATE`).
 */
export type RequestApprovalAction = (
  payload: unknown,
  ctx: ActionContext,
) => Promise<ActionResult<ApprovalRequestView>>;

export const createRequestApprovalAction = (deps: RequestApprovalDeps): RequestApprovalAction => {
  const logger = deps.logger ?? defaultActionLogger;
  const patterns = deps.secretPatterns ?? [];

  return async (payload, ctx) => {
    const caller = callerFor(ctx);

    if (caller === null) {
      return unauthenticated(patterns);
    }

    const parsed = parseRequestApproval(payload);

    if (!parsed.ok) {
      return invalidInput(parsed.fields, patterns);
    }

    const { verdictId, justification } = parsed.value;
    const request = await openActionRequest(caller, deps);

    try {
      const result = await deps.approvals.request(verdictId, caller, justification, {
        deadline: request.deadline,
        cfg: request.cfg,
        ...(deps.now === undefined ? {} : { now: deps.now() }),
      });

      if (!result.ok) {
        logSafely(
          logger,
          'debug',
          'action.requestApproval.refused',
          { surface: surfaceFor(caller), origin: caller.origin, verdictId, failure: result.failure },
          patterns,
        );

        return refusalOf(result, patterns);
      }

      logSafely(
        logger,
        'debug',
        'action.requestApproval.raised',
        {
          surface: surfaceFor(caller),
          origin: caller.origin,
          verdictId,
          requestId: result.request.id,
          originalAction: result.request.originalAction,
          approvers: result.eligibility.approvers.length,
          routedToProjectAdmins: result.eligibility.routedToProjectAdmins,
          created: result.created,
          configDegraded: request.degraded,
        },
        patterns,
      );

      return succeed(
        {
          requestId: result.request.id,
          verdictId: result.request.verdictId,
          // PENDING, always: this call raised a request, and nothing here can settle one.
          status: result.request.status,
          originalAction: result.request.originalAction,
          eligibleApprovers: result.eligibility.approvers,
          routedToProjectAdmins: result.eligibility.routedToProjectAdmins,
          excludedCandidates: result.eligibility.excluded,
          fromProtectedArea: result.request.fromProtectedArea,
          requester: result.request.requester,
          createdAt: result.request.createdAt,
          expiresAt: result.request.expiresAt,
          created: result.created,
          membershipUnresolved: result.membershipUnresolved,
          adminsUnresolved: result.adminsUnresolved,
          approvalHappensIn: APPROVAL_SURFACE,
          note: 'This request is pending. One of the eligible approvers must approve it in the Jira issue panel; this action cannot approve it.',
        },
        patterns,
      );
    } catch (error) {
      logSafely(
        logger,
        'warn',
        'action.requestApproval.failed',
        { verdictId, error: categoryOf(error) },
        patterns,
      );

      return fail(
        'ENGINE_ERROR',
        'the Approval_Request could not be raised; try again',
        { detail: { verdictId } },
        patterns,
      );
    }
  };
};
