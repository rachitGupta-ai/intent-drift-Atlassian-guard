/**
 * The four-eyes override workflow (Req 12.1–12.9).
 *
 * This is the orchestration half of approvals. Every *rule* already exists, pure and tested, in
 * `src/core/approvalRules.ts`: the twenty-character justification gate, the eligible-approver
 * pool and its administrator fallback, the fixed-order approval check, and the inclusive expiry
 * boundary. Nothing here re-decides any of it. What this service owns is the I/O around those
 * rules — resolving the Verdict being overridden, resolving who is on the owning and impacted
 * teams, asking Jira what authority the approver actually holds, persisting the request,
 * appending the `APPROVAL_OUTCOME` Decision_Record, and handing the record to write-back.
 *
 * ```
 *  request  →  validateJustification ─ eligibleApprovers ─ approvals.create(PENDING, expiresAt)
 *  approve  →  approvals.get (expiry applied) ─ checkApproval ─ approvals.settle
 *  reject   ↗                                                 └ audit.recordApprovalOutcome
 *  expireDue → approvals.expire, which keeps the original Verdict (Req 12.8)
 * ```
 *
 * ## One gate, and no way round it
 *
 * `checkApproval` is the only thing that can turn a submitted approval into a settlement, and it
 * is called in exactly one place for both verbs. `reject` goes through the identical gate on
 * purpose: declining an override is also a four-eyes decision that closes the window and gets
 * recorded, so the same independence rules apply to it.
 *
 * Three invariants are structural rather than conditional, which is to say there is no branch in
 * this file that could be configured, mocked, or argued into skipping them:
 *
 * - **Self-approval is impossible.** The author, the Agent_Operator, and the requester are
 *   excluded from the pool at request time *and* rejected at approval time (Req 12.2, 12.3).
 * - **Agents cannot approve.** All three non-`HUMAN_UI` origins are rejected, and so is a
 *   registered agent account arriving through the human UI (Req 12.4).
 * - **Unresolved is not authorized.** Team membership the app could not read, an administrator
 *   list it could not list, a permission check that failed: each contributes *nothing* to the
 *   approver's authority, so the request falls back to the administrators (Req 12.9) or the
 *   approval is refused. The one direction this service never takes is treating a question it
 *   could not answer as a yes.
 *
 * The pre-gates this service adds — an unresolvable Verdict, a missing Work_Item, an unverifiable
 * browse permission — only ever *narrow* the outcome. They run around `checkApproval`, never
 * instead of it, and the agent and self rejections are still evaluated first so that the audit
 * trail names what was actually attempted rather than whichever obstacle was hit first.
 *
 * ## What the dependencies are expected to be
 *
 * Every read runs **as the requesting user** (Req 1.2, 22.1); this service cannot verify that and
 * does not pretend to, so the identity a permission answer describes is whichever one the
 * injected client is bound to. Two consequences are worth stating plainly:
 *
 * - `listProjectAdmins` needs the *caller* to be a project administrator, so a request raised by
 *   an ordinary developer usually comes back `NO_PERMISSION`. That reads as "unknown", never as
 *   "nobody": the request is still created and still routed to the administrators, who can then
 *   approve it on the strength of their own live `getPermissions` answer.
 * - Administrator authority is therefore only ever granted from a live permission read for the
 *   approver in front of us. A stored `eligibleApprovers` list can satisfy an ASK override, but
 *   it can never satisfy the protected-area rule, which `checkApproval` restricts to
 *   `ctx.projectAdmins` (Req 12.6).
 *
 * Two of the three are bound at the bottom of this file, because they are small enough that a
 * separate module would be indirection rather than structure: {@link
 * createApprovalSubjectResolver} answers "what is this Verdict id about?" from the Decision_Record
 * trail, and {@link unresolvedApprovalTeamReader} is the fail-safe membership binding for as long
 * as the Teamwork Graph has no membership query to wrap.
 *
 * ## Failure and logging
 *
 * Expected conditions are returned, not thrown: a too-short justification, a lapsed request, an
 * agent attempt, and a storage conflict are all values the surface can render. The only thrown
 * values that reach the caller are programming errors. Diagnostics are categorical and pass
 * through `sanitizeForLog` — the justification, which is the one free-text field in the workflow,
 * is never logged, and it is secret-redacted before it is persisted (Req 22.4, 22.5).
 */

import {
  approvalExpiresAt,
  checkApproval,
  eligibleApprovers as computeEligibleApprovers,
  validateJustification,
  type ApprovalAuthority,
  type ApprovalContext,
  type ApprovalRejection,
  type ApproverEligibility,
  type ApproverPool,
} from '../core/approvalRules';
import { createDeadline, type Clock, type Deadline } from '../core/deadline';
import { redactSecrets, sanitizeForLog } from '../core/redact';
import type {
  AccountId,
  Actor,
  ApprovalOutcomeRecord,
  ApprovalRequest,
  ApprovalStatus,
  DecisionRecord,
  DriftConfiguration,
  ReasonCode,
  Verdict,
  VerdictAction,
} from '../core/types';

import type { JiraClient } from '../adapters/jira/jiraClient';
import type { ApprovalRepository } from '../adapters/storage/approvalRepository';
import type { DecisionRecordRepository } from '../adapters/storage/decisionRecordRepository';
import {
  KvsRepositoryError,
  isKeySegment,
  systemInstant,
  type InstantSource,
} from '../adapters/storage/kvsRepository';
import type { AuditStore } from './auditStore';

/* -------------------------------------------------------------------------- */
/* Ports                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * What is being overridden, resolved from a Verdict id.
 *
 * The Verdict itself records neither its Work_Item nor the identity of the person whose change
 * was scored — it carries a `changeSetHash` and an `authorshipType`, not an account id — so the
 * caller that has both the Verdict and the Change_Set in hand supplies them here. They are not
 * conveniences: without `author` and `operator` the self-approval gate cannot be evaluated
 * (Req 12.3), and without `workItemKey` no permission can be checked, which is why an
 * unresolvable subject refuses rather than proceeds.
 */
export interface ApprovalSubject {
  /** The Verdict the override is raised against. */
  readonly verdict: Verdict;
  /** The Work_Item the Verdict belongs to; what authority is checked against. */
  readonly workItemKey?: string | null;
  /** The Change_Set author (Req 12.2, 12.3). */
  readonly author?: AccountId | null;
  /** The Agent_Operator; `'UNRESOLVED'` is a sentinel and matches nobody (Req 4.4). */
  readonly operator?: AccountId | 'UNRESOLVED' | null;
  /**
   * Whether the Verdict came from the protected-area override, which restricts approval to a
   * project administrator (Req 12.6). Derived from the Verdict when the caller leaves it out.
   */
  readonly fromProtectedArea?: boolean;
}

/**
 * Resolves the subject of an override from a Verdict id.
 *
 * Returning `null` means "this Verdict cannot be overridden through this installation", which is
 * the same answer for a Verdict that never existed, one the user may not read, and one whose
 * Change_Set is no longer resolvable. All three must refuse, so they need no separate codes.
 *
 * @see createApprovalSubjectResolver — the implementation over the Decision_Record trail.
 */
export interface ApprovalSubjectResolver {
  forVerdict(
    verdictId: string,
    actor: Actor,
    deadline: Deadline,
  ): Promise<ApprovalSubject | null>;
}

/**
 * Owning-team and impacted-team membership for one subject, read through the Teamwork Graph
 * (Req 12.2).
 *
 * `complete` is reported but never relied on for a decision: an incomplete read contributes the
 * members it did find and nothing more, so a narrower pool is the worst it can produce. An empty
 * pool is what routes the request to the administrators (Req 12.9).
 */
export interface ApprovalTeamMembership {
  readonly owningTeamMembers?: readonly AccountId[] | null;
  readonly impactedTeamMembers?: readonly AccountId[] | null;
  /** False when the graph read was partial, denied, or unavailable. Diagnostic only. */
  readonly complete?: boolean;
}

/**
 * Reads team membership as the requesting user (Req 1.2, 12.2).
 *
 * @see unresolvedApprovalTeamReader — the fail-safe binding, and why there is not yet a real one.
 */
export interface ApprovalTeamReader {
  teamMembers(
    subject: ApprovalSubject,
    actor: Actor,
    deadline: Deadline,
  ): Promise<ApprovalTeamMembership>;
}

/**
 * The Jira reads this service needs, narrowed to three methods.
 *
 * `JiraClient` satisfies it structurally. Narrowing is deliberate: the approval workflow must not
 * be able to read a work item's content, write a property, or post a comment — write-back owns
 * all three — and a test satisfies this with a few lines instead of a whole client.
 */
export type ApprovalJiraReader = Pick<
  JiraClient,
  'getPermissions' | 'isProjectAdmin' | 'listProjectAdmins'
>;

/** The one audit write this service performs (Req 12.7). */
export type ApprovalAuditRecorder = Pick<AuditStore, 'recordApprovalOutcome'>;

/**
 * The write-back queue, as the one method this service calls (Req 13.2).
 *
 * `WriteBackService` satisfies it structurally. Optional: a settled override is already persisted
 * and its Decision_Record is already `WRITE_BACK_PENDING`, so an installation with no queue wired
 * loses the fast path to a Jira comment, not the record.
 */
export interface ApprovalWriteBackQueue {
  enqueue(record: DecisionRecord): Promise<void>;
}

/**
 * The Drift_Configuration in force.
 *
 * Required rather than defaulted. Two fields matter here — `approvalExpiryMs`, which sets the
 * override window (Req 12.8), and `registeredAgentAccountIds`, which is how a human-looking
 * approval from an agent account is caught (Req 12.4) — and silently falling back to a default
 * configuration would quietly empty the second one.
 */
export type ApprovalConfigSource = () => DriftConfiguration | Promise<DriftConfiguration>;

/** Where this module's categorical diagnostics go. */
export interface ApprovalLogger {
  debug(message: string, payload: unknown): void;
  warn(message: string, payload: unknown): void;
}

const defaultLogger: ApprovalLogger = {
  debug: (message, payload) => console.debug(message, payload),
  warn: (message, payload) => console.warn(message, payload),
};

export interface ApprovalServiceDeps {
  /** Persistence. Applies the core's expiry rule on every read and refuses a second settlement. */
  readonly approvals: ApprovalRepository;
  readonly subjects: ApprovalSubjectResolver;
  readonly teams: ApprovalTeamReader;
  readonly jira: ApprovalJiraReader;
  readonly audit: ApprovalAuditRecorder;
  readonly config: ApprovalConfigSource;
  /** Optional: settlement is complete without it (see {@link ApprovalWriteBackQueue}). */
  readonly writeBack?: ApprovalWriteBackQueue;
  /** ISO instants. Defaults to the wall clock; injected so tests and replay can pin them. */
  readonly now?: InstantSource;
  /** Millisecond readings for default deadlines. Defaults to the wall clock. */
  readonly clock?: Clock;
  readonly logger?: ApprovalLogger;
}

export interface ApprovalServiceOptions {
  /** Budget for one call's reads when the caller passes no deadline. */
  readonly budgetMs: number;
  /** Requests examined by one {@link ApprovalService.expireDue} sweep. */
  readonly expiryScanLimit: number;
}

/** Budget for one call's Jira and graph reads when the caller hands over no deadline. */
export const DEFAULT_APPROVAL_BUDGET_MS = 10_000;

/**
 * Requests examined by one expiry sweep.
 *
 * The sweep is a correctness convenience, not the mechanism: every read already applies
 * `expireIfDue`, so a request that has lapsed reads as `EXPIRED` whether or not the sweep has
 * reached it. A bounded sweep therefore cannot miss anything that matters, and an unbounded one
 * would risk a Forge invocation timeout on a backlog.
 */
export const DEFAULT_EXPIRY_SCAN_LIMIT = 200;

export const DEFAULT_APPROVAL_SERVICE_OPTIONS: ApprovalServiceOptions = Object.freeze({
  budgetMs: DEFAULT_APPROVAL_BUDGET_MS,
  expiryScanLimit: DEFAULT_EXPIRY_SCAN_LIMIT,
});

/* -------------------------------------------------------------------------- */
/* Results                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Why an override could not be requested.
 *
 * `PERMISSION_UNRESOLVED` is the fail-safe reading of a Jira permission read that did not come
 * back: the app has no evidence the requester may even see the Work_Item, and "could not tell" is
 * not "may" (Req 11.5).
 */
export const APPROVAL_REQUEST_FAILURES = [
  'JUSTIFICATION_TOO_SHORT',
  'INVALID_REQUESTER',
  'INVALID_REQUEST_ID',
  'VERDICT_NOT_FOUND',
  'NOT_OVERRIDABLE',
  'NO_WORK_ITEM',
  'PERMISSION_UNRESOLVED',
  'BROWSE_DENIED',
  'ALREADY_REQUESTED',
  'STORAGE_ERROR',
] as const;
export type ApprovalRequestFailure = (typeof APPROVAL_REQUEST_FAILURES)[number];

/** A raised Approval_Request, with the pool it was computed against (Req 12.1, 12.2, 12.9). */
export interface ApprovalRequestAccepted {
  readonly ok: true;
  readonly request: ApprovalRequest;
  readonly eligibility: ApproverEligibility;
  /** False when an identical request was already stored: a double-submitted form converges. */
  readonly created: boolean;
  /** True when the administrator list could not be read, so the fallback pool is unknown. */
  readonly adminsUnresolved: boolean;
  /** True when team membership was partial or unavailable. Diagnostic; never loosens anything. */
  readonly membershipUnresolved: boolean;
}

export interface ApprovalRequestRefused {
  readonly ok: false;
  readonly failure: ApprovalRequestFailure;
  readonly message: string;
  /** The request already raised against this Verdict, when the failure is `ALREADY_REQUESTED`. */
  readonly existing?: ApprovalRequest;
  /** Justification length as measured, for `JUSTIFICATION_TOO_SHORT` (Req 12.1). */
  readonly justificationLength?: number;
}

export type ApprovalRequestResult = ApprovalRequestAccepted | ApprovalRequestRefused;

/**
 * Rejections this service adds to the core's vocabulary.
 *
 * Every one of them is a refusal. None of them can turn into an acceptance, which is the property
 * that keeps the guarantee in `checkApproval` intact however this service is wired.
 */
export const APPROVAL_SERVICE_REJECTIONS = [
  'REQUEST_NOT_FOUND',
  'SUBJECT_UNAVAILABLE',
  'NO_WORK_ITEM',
  'PERMISSION_UNRESOLVED',
  'BROWSE_DENIED',
  'STORAGE_CONFLICT',
  'STORAGE_ERROR',
] as const;
export type ApprovalServiceRejection = (typeof APPROVAL_SERVICE_REJECTIONS)[number];

/** Every reason a submitted decision can be refused: the core's plus this service's. */
export type ApprovalDecisionRejection = ApprovalRejection | ApprovalServiceRejection;

/** A settled override (Req 12.7). */
export interface ApprovalDecisionAccepted {
  readonly ok: true;
  readonly request: ApprovalRequest;
  readonly outcome: ApprovalOutcomeRecord;
  /** How the approver qualified: administrator, owning team, or listed approver. */
  readonly authority: ApprovalAuthority;
  /** The `APPROVAL_OUTCOME` Decision_Record, when the append succeeded (Req 12.7). */
  readonly record?: DecisionRecord;
  /** False when the audit append failed; the settlement stands and the append is retryable. */
  readonly recorded: boolean;
  /** False when no queue is wired or the enqueue failed; the record stays WRITE_BACK_PENDING. */
  readonly writeBackEnqueued: boolean;
}

export interface ApprovalDecisionRefused {
  readonly ok: false;
  readonly rejection: ApprovalDecisionRejection;
  /** Present for the two rejections Req 12.3 and Req 12.4 give reason codes. */
  readonly reasonCode?: ReasonCode;
  readonly message: string;
  /** The request as it stands, unchanged, when one was found. */
  readonly request?: ApprovalRequest;
  /**
   * True when a permission or membership read did not come back, so the approver's authority was
   * evaluated against less evidence than exists. The refusal stands either way.
   */
  readonly authorityUnresolved?: boolean;
}

export type ApprovalDecisionResult = ApprovalDecisionAccepted | ApprovalDecisionRefused;

/** What one expiry sweep did (Req 12.8). */
export interface ApprovalExpirySweep {
  /** Requests whose `EXPIRED` status this sweep persisted. */
  readonly expired: number;
  /** Requests examined. */
  readonly scanned: number;
  /** True when the scan limit was reached, so another sweep has work left. */
  readonly truncated: boolean;
}

/** Per-call overrides. */
export interface ApprovalCallOptions {
  /** The caller's budget. Defaults to {@link ApprovalServiceOptions.budgetMs}. */
  readonly deadline?: Deadline;
  /** The instant of the action, ISO-8601 with an offset. Defaults to the injected clock. */
  readonly now?: string;
  /** The configuration in force. Defaults to the injected {@link ApprovalConfigSource}. */
  readonly cfg?: DriftConfiguration;
}

export interface ApprovalRequestOptions extends ApprovalCallOptions {
  /** Overrides the derived request id. Must be a single usable key segment. */
  readonly requestId?: string;
}

/**
 * The override workflow (Req 12).
 *
 * No method throws for an expected condition. `now` flows in from the caller wherever one is
 * available, so a surface, the write-back consumer, and a test all drive the same arithmetic.
 */
export interface ApprovalService {
  /** Raise an override request against an ASK or BLOCK Verdict (Req 12.1, 12.2, 12.9). */
  request(
    verdictId: string,
    requester: Actor,
    justification: string,
    options?: ApprovalRequestOptions,
  ): Promise<ApprovalRequestResult>;

  /**
   * Recompute the approver pool for a stored request (Req 12.2, 12.9).
   *
   * A read, for the panel: it decides nothing and persists nothing. Membership changes between
   * the request and the decision, so the pool shown to a viewer is recomputed rather than read
   * back off the request.
   */
  eligibleApprovers(
    request: ApprovalRequest,
    actor: Actor,
    options?: ApprovalCallOptions,
  ): Promise<ApproverEligibility>;

  /** Approve an override (Req 12.3–12.7). */
  approve(
    requestId: string,
    approver: Actor,
    options?: ApprovalCallOptions,
  ): Promise<ApprovalDecisionResult>;

  /** Decline an override, through the identical gate (Req 12.3–12.7). */
  reject(
    requestId: string,
    approver: Actor,
    options?: ApprovalCallOptions,
  ): Promise<ApprovalDecisionResult>;

  /** Mark lapsed requests EXPIRED, keeping their original Verdicts (Req 12.8). */
  expireDue(now?: string, options?: ApprovalCallOptions): Promise<ApprovalExpirySweep>;
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Prefix for a derived request id, so `approval:ar.<verdictId>` reads as what it is. */
export const REQUEST_ID_PREFIX = 'ar.';

/**
 * The request id for a Verdict: one id per Verdict, derived rather than generated.
 *
 * Deriving it is what makes a double-submitted override form idempotent — the repository's
 * `create` converges on an identical request and refuses a divergent one — and it keeps the
 * derived Decision_Record id (`<requestId>.approval`) stable across a retried settlement.
 */
export const requestIdFor = (verdictId: string): string => `${REQUEST_ID_PREFIX}${text(verdictId)}`;

/** `IDG-42` → `IDG`, or `''` when the key is not a Jira work-item key. */
export const projectKeyOf = (workItemKey: string | null | undefined): string => {
  const match = /^([A-Za-z][A-Za-z0-9_]{0,254})-\d{1,19}$/.exec(text(workItemKey));
  return match?.[1] ?? '';
};

/**
 * Whether a Verdict came from the protected-area override (Req 10.2, 12.6).
 *
 * Both signals are read, and either one is enough. The deciding rule is the direct evidence, and
 * the reason code is what `src/core/replay.ts` reads — so a Verdict whose action was later floored
 * by another step still declares its protected-area origin. Over-detecting here costs an
 * administrator's click; under-detecting would let a protected-area BLOCK be waved through by
 * someone Req 12.6 excludes.
 */
export const fromProtectedArea = (verdict: Verdict | null | undefined): boolean =>
  verdict?.decidingRule === 'PROTECTED_AREA' ||
  (verdict?.reasonCodes ?? []).includes('PROTECTED_AREA');

/** Verdicts an override can be raised against: ASK and BLOCK, never ALLOW (Req 12.1). */
const OVERRIDABLE: readonly VerdictAction[] = ['ASK', 'BLOCK'];

/** An instant before every request, so an expiry sweep can see requests that have lapsed. */
export const EPOCH_INSTANT = '1970-01-01T00:00:00.000Z';

/** What a Jira read answered, with "could not tell" kept apart from "no". */
interface Resolved<T> {
  readonly value: T | null;
}

const unresolved = <T>(): Resolved<T> => ({ value: null });

/* -------------------------------------------------------------------------- */
/* The service                                                                */
/* -------------------------------------------------------------------------- */

/** Build the {@link ApprovalService} (Req 12). */
export const createApprovalService = (
  deps: ApprovalServiceDeps,
  overrides: Partial<ApprovalServiceOptions> = {},
): ApprovalService => {
  const { approvals, subjects, teams, jira, audit } = deps;
  const instant = deps.now ?? systemInstant;
  const clock = deps.clock ?? ((): number => Date.now());
  const logger = deps.logger ?? defaultLogger;
  const options: ApprovalServiceOptions = { ...DEFAULT_APPROVAL_SERVICE_OPTIONS, ...overrides };

  const deadlineFor = (deadline: Deadline | undefined): Deadline =>
    deadline ?? createDeadline(clock(), options.budgetMs, clock);

  const configFor = async (cfg: DriftConfiguration | undefined): Promise<DriftConfiguration> =>
    cfg ?? (await deps.config());

  /* ---------------------------------------------------------------------- */
  /* Dependency reads, each of which degrades to "unknown"                  */
  /* ---------------------------------------------------------------------- */

  /**
   * The subject of an override, or `null`.
   *
   * A resolver that throws reads the same as one that answered `null`. A thrown error has no safe
   * interpretation here — the self-approval gate needs the author — and its message could carry
   * content that must not reach a log (Req 22.4).
   */
  const subjectFor = async (
    verdictId: string,
    actor: Actor,
    deadline: Deadline,
  ): Promise<ApprovalSubject | null> => {
    try {
      return (await subjects.forVerdict(verdictId, actor, deadline)) ?? null;
    } catch {
      logger.warn('approval.subject.failed', sanitizeForLog({ accountId: actor.accountId }));
      return null;
    }
  };

  /** Owning and impacted team membership; an unreadable graph contributes no members. */
  const membershipFor = async (
    subject: ApprovalSubject,
    actor: Actor,
    deadline: Deadline,
  ): Promise<ApprovalTeamMembership> => {
    try {
      const membership = await teams.teamMembers(subject, actor, deadline);
      return membership ?? { complete: false };
    } catch {
      logger.warn('approval.membership.failed', sanitizeForLog({ accountId: actor.accountId }));
      return { complete: false };
    }
  };

  /**
   * The calling user's browse and administrator standing on the Work_Item.
   *
   * `null` means the question was not answered — a failed read, a thrown client, or no Work_Item
   * to ask about. It is never substituted with `false`, because the two are read differently: a
   * denial is a fact about the user, an unanswered read is a fact about the app.
   */
  const permissionsFor = async (
    workItemKey: string,
    deadline: Deadline,
  ): Promise<Resolved<{ canBrowse: boolean; isProjectAdmin: boolean }>> => {
    if (workItemKey === '') {
      return unresolved();
    }
    try {
      const result = await jira.getPermissions(workItemKey, deadline);
      return result.ok
        ? { value: { canBrowse: result.data.canBrowse, isProjectAdmin: result.data.isProjectAdmin } }
        : unresolved();
    } catch {
      logger.warn('approval.permissions.failed', sanitizeForLog({ workItemKey }));
      return unresolved();
    }
  };

  /**
   * The project's administrators, for the fallback pool (Req 12.9).
   *
   * Jira exposes role actors only to a caller who is themselves an administrator, so an ordinary
   * requester gets `NO_PERMISSION` and this answers `null`. The request is still raised and still
   * routed to the administrators — an administrator's own `getPermissions` answer is what lets
   * them approve it, so an unknown list delays nothing.
   */
  const projectAdminsFor = async (
    workItemKey: string,
    deadline: Deadline,
  ): Promise<Resolved<readonly AccountId[]>> => {
    const projectKey = projectKeyOf(workItemKey);
    if (projectKey === '') {
      return unresolved();
    }
    try {
      const result = await jira.listProjectAdmins(projectKey, deadline);
      return result.ok ? { value: result.data.accountIds } : unresolved();
    } catch {
      logger.warn('approval.admins.failed', sanitizeForLog({ projectKey }));
      return unresolved();
    }
  };

  /** The pool {@link computeEligibleApprovers} is applied to, assembled from the resolved reads. */
  const poolFor = (
    subject: ApprovalSubject,
    membership: ApprovalTeamMembership,
    admins: readonly AccountId[],
    requester: AccountId | null,
    cfg: DriftConfiguration,
  ): ApproverPool => ({
    owningTeamMembers: membership.owningTeamMembers ?? [],
    impactedTeamMembers: membership.impactedTeamMembers ?? [],
    projectAdmins: admins,
    author: subject.author ?? null,
    operator: subject.operator ?? null,
    requester,
    agentAccountIds: cfg.registeredAgentAccountIds,
  });

  /* ---------------------------------------------------------------------- */
  /* request (Req 12.1, 12.2, 12.9)                                         */
  /* ---------------------------------------------------------------------- */

  const refuseRequest = (
    failure: ApprovalRequestFailure,
    message: string,
    extra: Omit<ApprovalRequestRefused, 'ok' | 'failure' | 'message'> = {},
  ): ApprovalRequestRefused => ({ ok: false, failure, message, ...extra });

  const request: ApprovalService['request'] = async (
    verdictId,
    requester,
    justification,
    requestOptions = {},
  ) => {
    const deadline = deadlineFor(requestOptions.deadline);
    const now = text(requestOptions.now) || instant();
    const cfg = await configFor(requestOptions.cfg);

    // Req 12.1: the justification gate runs first and on the *raw* text, because its length is
    // what the user wrote. Redaction happens afterwards, for storage.
    const checked = validateJustification(justification);
    if (!checked.valid) {
      return refuseRequest(
        'JUSTIFICATION_TOO_SHORT',
        checked.message ?? 'justification is too short',
        { justificationLength: checked.length },
      );
    }

    const requesterId = text(requester?.accountId);
    if (requesterId === '') {
      return refuseRequest('INVALID_REQUESTER', 'the requester must carry an account id');
    }

    const id = text(requestOptions.requestId) || requestIdFor(verdictId);
    if (!isKeySegment(id)) {
      return refuseRequest(
        'INVALID_REQUEST_ID',
        'the Verdict id does not yield a usable Approval_Request id',
      );
    }

    const subject = await subjectFor(text(verdictId), requester, deadline);
    if (subject === null) {
      return refuseRequest('VERDICT_NOT_FOUND', 'no readable Verdict for this id');
    }

    const action = subject.verdict?.action;
    if (!OVERRIDABLE.includes(action)) {
      return refuseRequest(
        'NOT_OVERRIDABLE',
        `only ASK and BLOCK Verdicts can be overridden, got ${String(action)}`,
      );
    }

    const workItemKey = text(subject.workItemKey);
    if (workItemKey === '') {
      // No Work_Item means no permission to check and no administrators to route to, so there is
      // no way to tell an eligible approver from anyone at all.
      return refuseRequest('NO_WORK_ITEM', 'the Verdict is not linked to a Work_Item');
    }

    const permissions = await permissionsFor(workItemKey, deadline);
    if (permissions.value === null) {
      return refuseRequest(
        'PERMISSION_UNRESOLVED',
        'could not verify the requester may read the Work_Item',
      );
    }
    if (!permissions.value.canBrowse) {
      return refuseRequest('BROWSE_DENIED', 'the requester may not read the Work_Item');
    }

    const [membership, admins] = await Promise.all([
      membershipFor(subject, requester, deadline),
      projectAdminsFor(workItemKey, deadline),
    ]);

    const eligibility = computeEligibleApprovers(
      poolFor(subject, membership, admins.value ?? [], requesterId, cfg),
    );

    const stored: ApprovalRequest = {
      id,
      verdictId: text(verdictId),
      requester: requesterId,
      // Req 22.5: the one free-text field in the workflow, redacted before it is persisted. The
      // repository redacts again on write; this keeps the object the caller gets back clean too.
      justification: redactSecrets(checked.justification),
      eligibleApprovers: [...eligibility.approvers],
      status: 'PENDING',
      originalAction: action,
      fromProtectedArea: subject.fromProtectedArea ?? fromProtectedArea(subject.verdict),
      createdAt: now,
      // Req 12.8: the window the core computes from `approvalExpiryMs`, stamped once at creation.
      expiresAt: approvalExpiresAt(now, cfg),
    };

    try {
      const created = await approvals.create(stored, { now });
      logger.debug(
        'approval.requested',
        sanitizeForLog({
          requestId: created.request.id,
          originalAction: created.request.originalAction,
          fromProtectedArea: created.request.fromProtectedArea,
          approvers: created.request.eligibleApprovers.length,
          routedToProjectAdmins: eligibility.routedToProjectAdmins,
          excluded: eligibility.excluded.length,
          created: created.stored,
        }),
      );
      return {
        ok: true,
        request: created.request,
        eligibility,
        created: created.stored,
        adminsUnresolved: admins.value === null,
        membershipUnresolved: membership.complete !== true,
      };
    } catch (error) {
      const fault = error instanceof KvsRepositoryError ? error.fault : 'STORAGE';
      if (fault === 'CONFLICT') {
        // A different request already occupies this Verdict's id: someone got there first with a
        // different justification. The first one stands; a second override is not raised.
        const existing = await approvals.get(id, { now }).catch(() => null);
        return refuseRequest(
          'ALREADY_REQUESTED',
          'an Approval_Request has already been raised against this Verdict',
          existing === null ? {} : { existing },
        );
      }
      logger.warn('approval.request.storage_failed', sanitizeForLog({ requestId: id, fault }));
      return refuseRequest('STORAGE_ERROR', `the Approval_Request could not be stored (${fault})`);
    }
  };

  /* ---------------------------------------------------------------------- */
  /* eligibleApprovers (Req 12.2, 12.9)                                     */
  /* ---------------------------------------------------------------------- */

  const resolveEligibleApprovers: ApprovalService['eligibleApprovers'] = async (
    storedRequest,
    actor,
    callOptions = {},
  ) => {
    const deadline = deadlineFor(callOptions.deadline);
    const cfg = await configFor(callOptions.cfg);
    const subject = await subjectFor(text(storedRequest?.verdictId), actor, deadline);

    if (subject === null) {
      // Nothing resolved, so nothing can be claimed about who may approve. An empty pool routed
      // to the administrators is the fail-safe reading of "we could not work it out".
      return { approvers: [], routedToProjectAdmins: true, excluded: [] };
    }

    const workItemKey = text(subject.workItemKey);
    const [membership, admins] = await Promise.all([
      membershipFor(subject, actor, deadline),
      projectAdminsFor(workItemKey, deadline),
    ]);

    return computeEligibleApprovers(
      poolFor(
        subject,
        membership,
        admins.value ?? [],
        text(storedRequest?.requester) || null,
        cfg,
      ),
    );
  };

  /* ---------------------------------------------------------------------- */
  /* approve / reject (Req 12.3, 12.4, 12.5, 12.6, 12.7)                    */
  /* ---------------------------------------------------------------------- */

  const refuseDecision = (
    rejection: ApprovalDecisionRejection,
    message: string,
    extra: Omit<ApprovalDecisionRefused, 'ok' | 'rejection' | 'message'> = {},
  ): ApprovalDecisionRefused => ({ ok: false, rejection, message, ...extra });

  /**
   * Settles one Approval_Request.
   *
   * The order is the point of this function:
   *
   * 1. read the request — the repository applies `expireIfDue`, so a lapsed one arrives `EXPIRED`
   *    and will be refused by the gate below (Req 12.8);
   * 2. resolve the subject, the membership, and the approver's live permissions, each of which
   *    degrades to "no evidence" rather than to "allowed";
   * 3. run `checkApproval` **once**, with everything resolved, so the fixed check order in the
   *    core is what decides — and an agent or a self-approval is named as such even when the
   *    request had also expired or the approver lacked authority;
   * 4. require positive evidence of browse permission. This runs after the gate because it can
   *    only narrow an acceptance, never widen a refusal;
   * 5. persist the transition, then record it, then enqueue the write-back.
   *
   * Steps 2 and 3 are not interchangeable: resolving first is what keeps the decision to a single
   * call of the one function that is allowed to make it.
   */
  const settle = async (
    requestId: string,
    approver: Actor,
    status: Extract<ApprovalStatus, 'APPROVED' | 'REJECTED'>,
    callOptions: ApprovalCallOptions,
  ): Promise<ApprovalDecisionResult> => {
    const deadline = deadlineFor(callOptions.deadline);
    const now = text(callOptions.now) || instant();
    const cfg = await configFor(callOptions.cfg);
    const id = text(requestId);

    let current: ApprovalRequest | null;
    try {
      current = await approvals.get(id, { now });
    } catch (error) {
      const fault = error instanceof KvsRepositoryError ? error.fault : 'STORAGE';
      logger.warn('approval.read.failed', sanitizeForLog({ requestId: id, fault }));
      return refuseDecision('STORAGE_ERROR', `the Approval_Request could not be read (${fault})`);
    }
    if (current === null) {
      return refuseDecision('REQUEST_NOT_FOUND', 'no such Approval_Request');
    }

    const subject = await subjectFor(current.verdictId, approver, deadline);
    if (subject === null) {
      // Without the subject there is no author and no Agent_Operator, and therefore no way to
      // evaluate Req 12.3. Refusing is the only answer that cannot approve the wrong person.
      return refuseDecision(
        'SUBJECT_UNAVAILABLE',
        'the Verdict behind this request could not be resolved',
        { request: current, authorityUnresolved: true },
      );
    }

    const workItemKey = text(subject.workItemKey);
    if (workItemKey === '') {
      return refuseDecision('NO_WORK_ITEM', 'the Verdict is not linked to a Work_Item', {
        request: current,
        authorityUnresolved: true,
      });
    }

    const [membership, permissions] = await Promise.all([
      membershipFor(subject, approver, deadline),
      permissionsFor(workItemKey, deadline),
    ]);

    const owningTeamMembers = membership.owningTeamMembers ?? [];
    // Administrator authority comes from one place only: a live permission answer about the
    // approver in front of us. A stored list, a cached role, or an unanswered read grant nothing
    // (Req 12.5, 12.6).
    const projectAdmins =
      permissions.value?.isProjectAdmin === true ? [text(approver?.accountId)] : [];
    const authorityUnresolved = permissions.value === null || membership.complete !== true;

    const ctx: ApprovalContext = {
      now,
      author: subject.author ?? null,
      operator: subject.operator ?? null,
      owningTeamMembers,
      projectAdmins,
      agentAccountIds: cfg.registeredAgentAccountIds,
    };

    const verdict = checkApproval(current, approver, ctx);
    if (!verdict.allowed) {
      logger.debug(
        'approval.refused',
        sanitizeForLog({
          requestId: current.id,
          intent: status,
          rejection: verdict.rejection,
          authorityUnresolved,
        }),
      );
      return refuseDecision(verdict.rejection, verdict.message, {
        ...(verdict.reasonCode === undefined ? {} : { reasonCode: verdict.reasonCode }),
        request: current,
        ...(authorityUnresolved ? { authorityUnresolved: true } : {}),
      });
    }

    // Narrowing only: an approver the gate accepted still has to be able to see the Work_Item,
    // and an unverifiable permission read is not evidence that they can.
    if (permissions.value === null) {
      return refuseDecision(
        'PERMISSION_UNRESOLVED',
        'could not verify the approver may read the Work_Item',
        { request: current, authorityUnresolved: true },
      );
    }
    if (!permissions.value.canBrowse) {
      return refuseDecision('BROWSE_DENIED', 'the approver may not read the Work_Item', {
        request: current,
      });
    }

    let settled: ApprovalRequest;
    try {
      settled = await approvals.settle(current.id, status, { now });
    } catch (error) {
      const fault = error instanceof KvsRepositoryError ? error.fault : 'STORAGE';
      if (fault === 'CONFLICT') {
        // The gate saw PENDING and the write did not: another approver settled it in between, or
        // it lapsed on the boundary. Either way this decision does not land (Req 12.8).
        return refuseDecision(
          'STORAGE_CONFLICT',
          'the Approval_Request was settled or expired by another decision',
          { request: current },
        );
      }
      logger.warn('approval.settle.failed', sanitizeForLog({ requestId: current.id, fault }));
      return refuseDecision('STORAGE_ERROR', `the decision could not be stored (${fault})`, {
        request: current,
      });
    }

    const outcome: ApprovalOutcomeRecord = {
      approver: verdict.approver,
      outcome: status,
      at: now,
    };

    // Req 12.7: the settlement is persisted first and recorded second, because the record is a
    // statement about something that happened. A failed append is reported rather than swallowed,
    // and converges on retry: the record id is derived from the request id.
    let record: DecisionRecord | undefined;
    try {
      const appended = await audit.recordApprovalOutcome({
        ...(workItemKey === '' ? {} : { workItemKey }),
        actor: approver,
        verdictId: current.verdictId,
        approvalRequestId: current.id,
        approval: outcome,
        createdAt: now,
        writeBackState: 'WRITE_BACK_PENDING',
      });
      record = appended.record;
    } catch (error) {
      const fault = error instanceof KvsRepositoryError ? error.fault : 'STORAGE';
      logger.warn('approval.record.failed', sanitizeForLog({ requestId: current.id, fault }));
    }

    let writeBackEnqueued = false;
    if (record !== undefined && deps.writeBack !== undefined) {
      try {
        await deps.writeBack.enqueue(record);
        writeBackEnqueued = true;
      } catch {
        // The record is already WRITE_BACK_PENDING, so the consumer's sweep picks it up. Losing
        // the fast path is not worth failing a decision that is already persisted (Req 13.5).
        logger.warn('approval.writeback.enqueue_failed', sanitizeForLog({ recordId: record.id }));
      }
    }

    logger.debug(
      'approval.settled',
      sanitizeForLog({
        requestId: settled.id,
        outcome: status,
        authority: verdict.authority,
        originalAction: settled.originalAction,
        recorded: record !== undefined,
        writeBackEnqueued,
      }),
    );

    return {
      ok: true,
      request: settled,
      outcome,
      authority: verdict.authority,
      ...(record === undefined ? {} : { record }),
      recorded: record !== undefined,
      writeBackEnqueued,
    };
  };

  /* ---------------------------------------------------------------------- */
  /* expireDue (Req 12.8)                                                   */
  /* ---------------------------------------------------------------------- */

  /**
   * Persists the `EXPIRED` status of every request whose window has closed (Req 12.8).
   *
   * The candidates are read with `now` pinned to the epoch, which is what makes them visible at
   * all: `pending` applies the core's expiry rule and drops anything that reads as lapsed, so
   * asking "what was pending before time began" is how the sweep sees the requests that need
   * writing. Each candidate is then expired at the *real* instant, and the repository no-ops for
   * one that is still live.
   *
   * Nothing is recorded in the audit trail for an expiry, and nothing is enqueued: Req 12.8 asks
   * for the status and for the original Verdict to stand, and no human decided anything.
   */
  const expireDue: ApprovalService['expireDue'] = async (sweepNow, callOptions = {}) => {
    const now = text(sweepNow) || text(callOptions.now) || instant();
    const limit = options.expiryScanLimit;

    let candidates: ApprovalRequest[];
    try {
      candidates = await approvals.pending({ now: EPOCH_INSTANT, limit });
    } catch (error) {
      const fault = error instanceof KvsRepositoryError ? error.fault : 'STORAGE';
      logger.warn('approval.expiry.scan_failed', sanitizeForLog({ fault }));
      return { expired: 0, scanned: 0, truncated: false };
    }

    let expired = 0;
    for (const candidate of candidates) {
      try {
        const after = await approvals.expire(candidate.id, { now });
        if (after?.status === 'EXPIRED') {
          expired += 1;
        }
      } catch (error) {
        const fault = error instanceof KvsRepositoryError ? error.fault : 'STORAGE';
        // One unwritable request must not stop the sweep: it still reads as EXPIRED everywhere,
        // because every read applies the rule.
        logger.warn(
          'approval.expiry.write_failed',
          sanitizeForLog({ requestId: candidate.id, fault }),
        );
      }
    }

    if (expired > 0) {
      logger.debug(
        'approval.expired',
        sanitizeForLog({ expired, scanned: candidates.length, limit }),
      );
    }

    return { expired, scanned: candidates.length, truncated: candidates.length >= limit };
  };

  return {
    request,
    eligibleApprovers: resolveEligibleApprovers,
    approve: (requestId, approver, callOptions = {}) =>
      settle(requestId, approver, 'APPROVED', callOptions),
    reject: (requestId, approver, callOptions = {}) =>
      settle(requestId, approver, 'REJECTED', callOptions),
    expireDue,
  };
};

/* -------------------------------------------------------------------------- */
/* Subject resolution                                                         */
/* -------------------------------------------------------------------------- */

/**
 * The one Decision_Record read the override workflow needs: the records carrying a given Verdict
 * (Req 12.3, 18.2).
 *
 * `DecisionRecordRepository` satisfies it structurally. Narrowed to one method for the same reason
 * {@link ApprovalJiraReader} is narrowed to three: the approval workflow must not be able to
 * append to the audit trail through this port — it appends through {@link ApprovalAuditRecorder},
 * which is the single place Req 12.7 is satisfied — and a test satisfies this with two lines.
 */
export type ApprovalRecordReader = Pick<DecisionRecordRepository, 'byVerdictId'>;

export interface ApprovalSubjectResolverDeps {
  readonly records: ApprovalRecordReader;
  /** Records examined per lookup. Defaults to {@link DEFAULT_SUBJECT_SCAN_LIMIT}. */
  readonly scanLimit?: number;
  readonly logger?: ApprovalLogger;
}

/**
 * Records examined for one subject lookup.
 *
 * A Verdict id normally has exactly one record behind it. The limit exists so that a damaged index
 * — many pointers under one Verdict id — costs a bounded number of reads inside a Forge
 * invocation rather than an unbounded walk.
 */
export const DEFAULT_SUBJECT_SCAN_LIMIT = 20;

/**
 * Resolves the subject of an override from the append-only Decision_Record trail (Req 12.3, 18.2).
 *
 * This is the implementation of {@link ApprovalSubjectResolver}, and it is what makes the override
 * workflow complete: without it `settle` can only ever answer `SUBJECT_UNAVAILABLE`, because the
 * self-approval gate needs the identity behind the scored change and nothing else in the app can
 * produce it from a Verdict id.
 *
 * ```
 *  verdictId → records.byVerdictId → the record whose payload agrees → ApprovalSubject
 * ```
 *
 * ## What it can and cannot know
 *
 * A `Verdict` records a `changeSetHash` and an `authorshipType`, not an account id, and a
 * Change_Set is deliberately not persisted (Req 22.3). The one identity the trail holds for a
 * Verdict is the record's `actor`: whoever ran the check the Verdict came out of. That identity is
 * reported here — in the `author` slot for a HUMAN Change_Set, in the `operator` slot for an
 * AGENT or MIXED one, which is where the MCP pre-flight path records its caller (Req 17.2) — and
 * both slots feed the same exclusion set in `checkApproval`, so the effect is identical: **the
 * identity on the record can never approve the override raised against it**.
 *
 * What that does not cover is a Change_Set whose author is neither the recorded actor nor the
 * requester — someone scoring a colleague's pull request from the panel, say. `checkApproval`
 * still excludes the requester and still requires owning-team or administrator authority for a
 * BLOCK (Req 12.5, 12.6), so such an approval is independent in every sense the trail can
 * evidence; closing the remaining gap would mean recording the author's account id on the Verdict,
 * which is a change to the data model and to replay, not to this resolver. Until then this is the
 * strictest reading the recorded facts support, and it errs towards excluding people rather than
 * admitting them.
 *
 * ## Misses, and why none of them guesses
 *
 * `null` — the answer the service reads as "refuse" — covers a Verdict id with no record, an id
 * that is not a usable key segment, a record appended before the Verdict index existed, and a
 * record whose stored payload does not agree with the index pointer that led to it. The last one
 * is the reason the payload is re-checked: a damaged pointer must produce a refusal, never a
 * *different* Verdict's subject.
 *
 * A storage fault is *not* caught here. It propagates to the service, which logs it categorically
 * and refuses — the same outcome, reached without this module pretending the trail was readable.
 *
 * ## Identity
 *
 * The record read is app storage, not a user-scoped product read, so `actor` and `deadline` are
 * unused: there is no as-user identity to apply to it and no outbound call to bound. Req 18.4's
 * read-side rule is enforced around this resolver, not inside it — `ApprovalService.request` and
 * `settle` both require a positive Jira browse answer for the Work_Item before anything is raised
 * or settled.
 */
export const createApprovalSubjectResolver = (
  deps: ApprovalSubjectResolverDeps,
): ApprovalSubjectResolver => {
  const logger = deps.logger ?? defaultLogger;
  const limit = Math.max(1, Math.trunc(deps.scanLimit ?? DEFAULT_SUBJECT_SCAN_LIMIT));

  return {
    forVerdict: async (verdictId, _actor, _deadline) => {
      const id = text(verdictId);
      if (id === '') {
        return null;
      }

      const found = await deps.records.byVerdictId(id, { limit });
      // Oldest first, and the payload has to agree with the pointer that produced it.
      const record = found.find((candidate) => text(candidate.verdict?.id) === id);
      const verdict = record?.verdict;
      if (record === undefined || verdict === undefined) {
        logger.debug('approval.subject.miss', sanitizeForLog({ scanned: found.length }));
        return null;
      }

      const workItemKey = text(record.workItemKey);
      const recorded = text(record.actor);
      const authoredByHuman = verdict.authorshipType === 'HUMAN';

      return {
        verdict,
        ...(workItemKey === '' ? {} : { workItemKey }),
        // One identity, reported in the slot that describes it. Both slots exclude it from
        // approving; `'UNRESOLVED'` is the sentinel for an agent change with no accountable
        // human, and it matches nobody (Req 4.4).
        author: authoredByHuman && recorded !== '' ? recorded : null,
        operator: authoredByHuman ? null : recorded === '' ? 'UNRESOLVED' : recorded,
        // `fromProtectedArea` is deliberately absent: the service derives it from the Verdict, so
        // there is one reading of Req 12.6 rather than two that could disagree.
      };
    },
  };
};

/**
 * An {@link ApprovalTeamReader} that resolves no membership.
 *
 * Not a placeholder for "we have not got round to it" — it is the fail-safe binding, and it is
 * wired deliberately until there is a membership read to wrap. The Teamwork Graph client's query
 * registry holds exactly two queries: `twg.teamOwnership.v1`, which answers the *teams* owning a
 * Declared_Area, and `twg.workItemDependents.v1`, which answers dependent work items and
 * services. Neither returns member account ids, so an owning-team *membership* reader needs a new
 * persisted query against a curated schema that is still in Preview — a Teamwork Graph change,
 * not a wrapper, and so task 29.1's to wire.
 *
 * Reporting no members cannot widen anything. `eligibleApprovers` reads an empty team pool as
 * "nobody independent on the teams" and routes the request to the project administrators
 * (Req 12.9), and `checkApproval` grants `OWNING_TEAM` authority only from a non-empty list, so
 * a BLOCK override still needs an administrator whose standing came from a live permission read.
 * `complete: false` is what makes the service report `membershipUnresolved`, so a panel can say
 * the pool it is showing was computed without the graph.
 */
export const unresolvedApprovalTeamReader: ApprovalTeamReader = {
  teamMembers: async () => ({ complete: false }),
};
