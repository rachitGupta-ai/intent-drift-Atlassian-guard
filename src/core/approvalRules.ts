/**
 * Four-eyes approval rules (Req 12).
 *
 * Overriding an ASK or BLOCK Verdict is the one place where a human can set the app's judgement
 * aside, so it is also the place where the app has to be hardest to talk round. This module holds
 * the rules that decide whether a particular person, arriving through a particular surface, at a
 * particular instant, is allowed to do that:
 *
 * - {@link validateJustification} — an override needs a stated reason of at least
 *   {@link MIN_JUSTIFICATION_LENGTH} characters (Req 12.1).
 * - {@link eligibleApprovers} — the independent approvers for a request: owning-team and
 *   impacted-team members, minus the change author, the Agent_Operator, the requester, and any
 *   registered agent account; routed to the project administrators when nobody is left
 *   (Req 12.2, 12.9).
 * - {@link checkApproval} — whether one submitted approval stands: rejected for an agent-origin
 *   or agent-account approver (Req 12.4), for self-approval (Req 12.3), for an expired or
 *   already-settled request (Req 12.8), and for insufficient authority over a BLOCK or a
 *   protected-area BLOCK (Req 12.5, 12.6).
 * - {@link isExpired} / {@link expireIfDue} — expiry, which marks the request EXPIRED and leaves
 *   the original Verdict exactly as it was (Req 12.8).
 * - {@link approvalExpiresAt} / {@link approvalExpiryMs} — the expiry instant a new request
 *   carries, from `DriftConfiguration.approvalExpiryMs`.
 *
 * ## Ambiguity denies
 *
 * Every function here fails towards *not approving*. A missing authority list, an unreadable
 * instant, a blank account id, a request whose original action was not an override candidate: all
 * of them reject rather than guess, because a wrong rejection costs a second click and a wrong
 * approval costs the guarantee the whole feature exists to provide. The one asymmetry worth
 * naming: an approver's authority must be *positively* evidenced by a list the caller supplies, so
 * an empty `owningTeamMembers` cannot approve a BLOCK even though "we could not resolve the team"
 * and "the approver is not on the team" are different facts.
 *
 * ## Purity
 *
 * Pure and platform-free: no `@forge/*`, no clock, no randomness (Req 8.5, 8.7). Instants arrive
 * as ISO-8601 strings from the caller — `now` is the instant the approval was submitted, not a
 * reading this module takes — so a test can drive a request through its whole life, and a replay
 * re-derives the same outcome from recorded values. Account ids are compared as exact strings
 * after trimming, and every returned list is deduplicated and sorted, so the same inputs always
 * produce the same output regardless of the order they arrived in.
 *
 * Writing the Decision_Record for a settled request (Req 12.7) and the storage, TWG lookups, and
 * lazy expiry sweep around these rules belong to the `ApprovalService`, not here.
 */

import type {
  AccountId,
  Actor,
  ApprovalRequest,
  DriftConfiguration,
  ReasonCode,
  VerdictAction,
} from './types';

/* -------------------------------------------------------------------------- */
/* Account id handling                                                        */
/* -------------------------------------------------------------------------- */

/**
 * An account id as a usable string, or `undefined`.
 *
 * Anything that is not a non-blank string is not an identity: it cannot be excluded from a pool
 * and it cannot be granted authority. Returning `undefined` rather than `''` keeps "no id" from
 * accidentally matching another absent id further down.
 */
const accountId = (value: unknown): AccountId | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

/**
 * The `agentOperator` field as an account id.
 *
 * `'UNRESOLVED'` marks an AGENT/MIXED Change_Set with no accountable human (Req 4.4). It is a
 * sentinel, not an account, so it never excludes anyone and never matches an approver.
 */
const operatorAccountId = (
  value: AccountId | 'UNRESOLVED' | null | undefined,
): AccountId | undefined => (value === 'UNRESOLVED' ? undefined : accountId(value));

/** A membership set from a possibly-absent list, with blank entries dropped. */
const memberSet = (values: readonly AccountId[] | null | undefined): ReadonlySet<AccountId> => {
  const members = new Set<AccountId>();
  if (!Array.isArray(values)) {
    return members;
  }
  for (const candidate of values) {
    const id = accountId(candidate);
    if (id !== undefined) {
      members.add(id);
    }
  }
  return members;
};

/** Deduplicated, code-unit-sorted ids: a stable list whatever order the inputs arrived in. */
const sortedIds = (ids: Iterable<AccountId>): AccountId[] => [...new Set(ids)].sort();

/* -------------------------------------------------------------------------- */
/* Instants                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * ISO-8601 instants this module accepts: a calendar date, a time to at least minute precision, an
 * optional fraction of up to three digits, and a *mandatory* `Z` or `±HH:MM` offset.
 *
 * The offset is mandatory on purpose. A zone-less string such as `2026-03-01T12:00` means a
 * different instant depending on where the code runs, which would make expiry depend on the host
 * rather than on the request (Req 8.5). The fraction is capped at three digits because that is
 * what the ECMAScript date-time format defines; longer fractions are parsed by extension and are
 * not guaranteed to agree between runtimes.
 */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?([Zz]|[+-]\d{2}:\d{2})$/;

/**
 * An ISO-8601 instant as epoch milliseconds, or `null` when the value is not one.
 *
 * `Date.parse` is a pure function of its argument — it reads no clock and no zone for an
 * offset-qualified string — and the pattern above restricts input to the subset the language
 * specifies, so the same string always yields the same number.
 */
export const parseInstant = (value: unknown): number | null => {
  if (typeof value !== 'string') {
    return null;
  }
  const text = value.trim();
  if (!ISO_INSTANT.test(text)) {
    return null;
  }
  const epochMs = Date.parse(text);
  return Number.isFinite(epochMs) ? epochMs : null;
};

const MS_PER_DAY = 86_400_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_MINUTE = 60_000;
const MS_PER_SECOND = 1_000;

const pad = (value: number, width: number): string => String(value).padStart(width, '0');

/**
 * The proleptic Gregorian date for a count of days since 1970-01-01 (Howard Hinnant's
 * `civil_from_days`).
 *
 * Shifting the era to start in March puts the leap day at the end of the year, which is what lets
 * the month and day fall out of two integer divisions with no table and no branching on leap
 * years. Pure integer arithmetic, so it cannot drift from the parsing side.
 */
const civilFromDays = (days: number): { year: number; month: number; day: number } => {
  const shifted = days + 719_468;
  const era = Math.floor(shifted / 146_097);
  const dayOfEra = shifted - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1_460) +
      Math.floor(dayOfEra / 36_524) -
      Math.floor(dayOfEra / 146_096)) /
      365,
  );
  const year = yearOfEra + era * 400;
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const monthShifted = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * monthShifted + 2) / 5) + 1;
  const month = monthShifted < 10 ? monthShifted + 3 : monthShifted - 9;

  return { year: month <= 2 ? year + 1 : year, month, day };
};

/**
 * Epoch milliseconds back as a UTC ISO-8601 instant, `YYYY-MM-DDTHH:MM:SS.mmmZ`.
 *
 * Written out by hand rather than through a `Date`, because the core may not construct one
 * (Req 8.7) — and the arithmetic is the same arithmetic either way. A reading that would fall
 * outside the four-digit year range is rejected rather than rendered as something no parser would
 * read back.
 */
export const isoInstantFromEpochMs = (epochMs: number): string => {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) {
    throw new RangeError(`Instant must be finite epoch milliseconds, got ${epochMs}`);
  }

  const total = Math.floor(epochMs);
  const days = Math.floor(total / MS_PER_DAY);
  const msOfDay = total - days * MS_PER_DAY;
  const { year, month, day } = civilFromDays(days);

  if (year < 1 || year > 9_999) {
    throw new RangeError(`Instant ${epochMs} falls outside the representable year range`);
  }

  const hour = Math.floor(msOfDay / MS_PER_HOUR);
  const minute = Math.floor((msOfDay % MS_PER_HOUR) / MS_PER_MINUTE);
  const second = Math.floor((msOfDay % MS_PER_MINUTE) / MS_PER_SECOND);
  const milli = msOfDay % MS_PER_SECOND;

  return (
    `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}` +
    `T${pad(hour, 2)}:${pad(minute, 2)}:${pad(second, 2)}.${pad(milli, 3)}Z`
  );
};

/* -------------------------------------------------------------------------- */
/* Justification (Req 12.1)                                                   */
/* -------------------------------------------------------------------------- */

/** Minimum justification length for an override request (Req 12.1). */
export const MIN_JUSTIFICATION_LENGTH = 20;

/** The outcome of {@link validateJustification}. */
export interface JustificationCheck {
  /** True when the trimmed justification is at least {@link MIN_JUSTIFICATION_LENGTH} long. */
  valid: boolean;
  /** The trimmed text to persist on the Approval_Request; `''` for unusable input. */
  justification: string;
  /** Length of {@link justification}, so a UI can show "17 / 20". */
  length: number;
  /** Set exactly when `valid` is false. */
  message?: string;
}

/**
 * Checks the justification an override request must carry (Req 12.1).
 *
 * Length is measured after trimming, so twenty spaces is not a reason. It is measured in UTF-16
 * code units — the same count `String.length` and a character counter in the panel report — which
 * keeps the boundary the user sees and the boundary the app enforces the same number.
 */
export const validateJustification = (raw: unknown): JustificationCheck => {
  const justification = typeof raw === 'string' ? raw.trim() : '';
  const length = justification.length;

  if (length >= MIN_JUSTIFICATION_LENGTH) {
    return { valid: true, justification, length };
  }

  return {
    valid: false,
    justification,
    length,
    message: `justification must be at least ${MIN_JUSTIFICATION_LENGTH} characters, got ${length}`,
  };
};

/* -------------------------------------------------------------------------- */
/* Eligible approvers (Req 12.2, 12.9)                                        */
/* -------------------------------------------------------------------------- */

/**
 * Everything {@link eligibleApprovers} needs, resolved by the caller.
 *
 * The owning and impacted team members come from the Teamwork Graph, read as the requesting user
 * (Req 1.2, 12.2); the project administrators are the fallback pool (Req 12.9); the author,
 * operator, and requester are the three identities that may not approve their own override
 * (Req 12.3); `agentAccountIds` is `DriftConfiguration.registeredAgentAccountIds`, the accounts
 * the installation has declared to be agents (Req 4.3).
 */
export interface ApproverPool {
  /** Members of the Work_Item's owning team (Req 12.2). */
  owningTeamMembers?: readonly AccountId[] | null;
  /** Members of the teams the change impacts (Req 12.2). */
  impactedTeamMembers?: readonly AccountId[] | null;
  /** Jira project administrators: the fallback when no team member is eligible (Req 12.9). */
  projectAdmins?: readonly AccountId[] | null;
  /** The Change_Set author (Req 12.2, 12.3). */
  author?: AccountId | null;
  /** The Agent_Operator; `'UNRESOLVED'` is a sentinel and excludes nobody (Req 4.4, 12.2). */
  operator?: AccountId | 'UNRESOLVED' | null;
  /** Whoever asked for the override: they cannot approve it themselves (Req 12.3). */
  requester?: AccountId | null;
  /** Registered agent accounts, which are never eligible approvers (Req 12.4). */
  agentAccountIds?: readonly AccountId[] | null;
}

/** The approver pool for one Approval_Request. */
export interface ApproverEligibility {
  /** Who may approve, deduplicated and sorted. Empty means nobody can (fail-safe). */
  approvers: AccountId[];
  /** True when the team pool was empty and the request falls to the administrators (Req 12.9). */
  routedToProjectAdmins: boolean;
  /**
   * Candidates removed from the pool — author, operator, requester, agent accounts — so the panel
   * and the audit trail can show *why* a small pool is small. Deduplicated and sorted.
   */
  excluded: AccountId[];
}

/** The identities that can never approve a given request, as a set. */
const exclusionSet = (pool: ApproverPool): ReadonlySet<AccountId> => {
  const excluded = new Set<AccountId>();

  for (const candidate of [
    accountId(pool.author),
    operatorAccountId(pool.operator),
    accountId(pool.requester),
  ]) {
    if (candidate !== undefined) {
      excluded.add(candidate);
    }
  }
  for (const agent of memberSet(pool.agentAccountIds)) {
    excluded.add(agent);
  }

  return excluded;
};

/**
 * The eligible approvers for an override request (Req 12.2), routed to the project administrators
 * when the team pool is empty (Req 12.9).
 *
 * The team pool is the union of the owning team and every impacted team, which is the "ideally
 * from an impacted team" part of four-eyes: the people who carry the consequences of the change
 * are the people who get to wave it through. Out of that pool come the author, the Agent_Operator,
 * the requester, and any registered agent account — the first three because approving your own
 * change is not review (Req 12.3), the last because an agent is not a second pair of human eyes
 * (Req 12.4).
 *
 * The same exclusions are applied to the administrator fallback. An administrator who authored the
 * change does not become an independent approver by virtue of being an administrator, so a request
 * can legitimately come back with an empty pool: nobody is able to approve it, and the original
 * Verdict stands.
 */
export const eligibleApprovers = (pool: ApproverPool): ApproverEligibility => {
  const excluded = exclusionSet(pool);
  const eligible = (candidates: ReadonlySet<AccountId>): AccountId[] =>
    sortedIds([...candidates].filter((candidate) => !excluded.has(candidate)));

  const teamPool = new Set<AccountId>([
    ...memberSet(pool.owningTeamMembers),
    ...memberSet(pool.impactedTeamMembers),
  ]);
  const removed = sortedIds(
    [...teamPool, ...memberSet(pool.projectAdmins)].filter((candidate) => excluded.has(candidate)),
  );

  const fromTeams = eligible(teamPool);
  if (fromTeams.length > 0) {
    return { approvers: fromTeams, routedToProjectAdmins: false, excluded: removed };
  }

  // No team member is eligible: the request belongs to the project administrators (Req 12.9).
  return {
    approvers: eligible(memberSet(pool.projectAdmins)),
    routedToProjectAdmins: true,
    excluded: removed,
  };
};

/* -------------------------------------------------------------------------- */
/* Expiry (Req 12.8)                                                          */
/* -------------------------------------------------------------------------- */

/** Fallback Approval_Request lifetime: 24 hours, matching `defaultConfiguration()`. */
export const DEFAULT_APPROVAL_EXPIRY_MS = 86_400_000;

/**
 * The configured Approval_Request lifetime in whole milliseconds (Req 12.8).
 *
 * Configuration validation already rejects a non-positive `approvalExpiryMs`, so this only matters
 * for a configuration that reached the rules without passing validation — a partially-migrated
 * stored document, say. An unusable value reads as {@link DEFAULT_APPROVAL_EXPIRY_MS} rather than
 * as zero (which would expire every request on arrival) or as infinity (which would never expire
 * one).
 */
export const approvalExpiryMs = (cfg: Pick<DriftConfiguration, 'approvalExpiryMs'>): number => {
  const configured = cfg?.approvalExpiryMs;
  return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : DEFAULT_APPROVAL_EXPIRY_MS;
};

/**
 * The instant a request created at `createdAt` expires: `createdAt + approvalExpiryMs` (Req 12.8).
 *
 * Throws a `RangeError` for a `createdAt` that is not an ISO-8601 instant with an explicit offset.
 * There is no safe reading of an unusable creation instant: returning the input unchanged would
 * persist a request that is already expired, and inventing an instant would mean reading a clock.
 * The caller supplies `createdAt`, so this is a programming error, not an input the user can
 * cause.
 */
export const approvalExpiresAt = (
  createdAt: string,
  cfg: Pick<DriftConfiguration, 'approvalExpiryMs'>,
): string => {
  const createdMs = parseInstant(createdAt);
  if (createdMs === null) {
    throw new RangeError(
      `Approval_Request createdAt must be an ISO-8601 instant with an offset, got ${String(createdAt)}`,
    );
  }
  return isoInstantFromEpochMs(createdMs + approvalExpiryMs(cfg));
};

/**
 * True when the request is past its expiry at `now` (Req 12.8).
 *
 * The boundary is inclusive: a request whose `expiresAt` equals `now` is expired. Expiry is a
 * deadline, and the restrictive reading of "the deadline has arrived" is the one that cannot hand
 * out an approval the configuration no longer authorizes.
 *
 * An unreadable `expiresAt` or `now` also reads as expired. Neither can be evaluated, and the only
 * fail-safe answer to "may this approval still be accepted?" is no (Req 11.5). A request already
 * marked `EXPIRED` is expired whatever its timestamps say.
 */
export const isExpired = (
  req: Pick<ApprovalRequest, 'expiresAt' | 'status'> | null | undefined,
  now: string,
): boolean => {
  if (req == null) {
    return true;
  }
  if (req.status === 'EXPIRED') {
    return true;
  }

  const expiresMs = parseInstant(req.expiresAt);
  const nowMs = parseInstant(now);
  if (expiresMs === null || nowMs === null) {
    return true;
  }

  return nowMs >= expiresMs;
};

/**
 * Marks a pending request EXPIRED when its expiry has arrived, keeping the original Verdict
 * (Req 12.8).
 *
 * `originalAction` and `fromProtectedArea` are carried through untouched: expiry decides nothing
 * about the change, it only closes the override window, so the Verdict the request was trying to
 * override remains in force. A request that is not pending, or not yet due, is returned unchanged
 * — the same object, so a caller can use identity to decide whether anything needs persisting.
 */
export const expireIfDue = (req: ApprovalRequest, now: string): ApprovalRequest =>
  req.status === 'PENDING' && isExpired(req, now) ? { ...req, status: 'EXPIRED' } : req;

/* -------------------------------------------------------------------------- */
/* Approval check (Req 12.3, 12.4, 12.5, 12.6, 12.8)                          */
/* -------------------------------------------------------------------------- */

/** How an accepted approver qualified. Recorded so the audit trail shows the authority used. */
export const APPROVAL_AUTHORITIES = ['PROJECT_ADMIN', 'OWNING_TEAM', 'ELIGIBLE_APPROVER'] as const;
export type ApprovalAuthority = (typeof APPROVAL_AUTHORITIES)[number];

/**
 * Why a submitted approval was not accepted.
 *
 * `SELF_APPROVAL_REJECTED` and `AGENT_APPROVAL_REJECTED` are the two cases Req 12.3 and Req 12.4
 * name, and carry the matching {@link ReasonCode} so they can be stamped on a Decision_Record. The
 * rest are authority and lifecycle rejections, which the shared reason-code vocabulary does not
 * cover; they are reported to the surface that submitted the approval.
 */
export const APPROVAL_REJECTIONS = [
  'INVALID_REQUEST',
  'INVALID_APPROVER',
  'AGENT_APPROVAL_REJECTED',
  'SELF_APPROVAL_REJECTED',
  'REQUEST_EXPIRED',
  'REQUEST_NOT_PENDING',
  'NOT_OVERRIDABLE',
  'PROJECT_ADMIN_REQUIRED',
  'OWNING_TEAM_OR_ADMIN_REQUIRED',
  'NOT_ELIGIBLE_APPROVER',
] as const;
export type ApprovalRejection = (typeof APPROVAL_REJECTIONS)[number];

/** An accepted approval, with the authority the approver qualified under. */
export interface ApprovalAccepted {
  allowed: true;
  /** The trimmed account id to record as the approver (Req 12.7). */
  approver: AccountId;
  authority: ApprovalAuthority;
}

/** A refused approval. The request keeps its status and the original Verdict stands. */
export interface ApprovalRefused {
  allowed: false;
  rejection: ApprovalRejection;
  /** Set for the two rejections Req 12.3 and Req 12.4 give reason codes. */
  reasonCode?: ReasonCode;
  message: string;
}

export type ApprovalCheck = ApprovalAccepted | ApprovalRefused;

/**
 * Everything {@link checkApproval} needs beyond the request and the approver.
 *
 * `now` is the instant the approval was submitted, passed in by the caller (Req 8.5, 8.7). The
 * author and operator repeat what the Change_Set recorded, because a request stored before the
 * Change_Set was re-normalized must still be checked against the identities in force now.
 */
export interface ApprovalContext {
  /** ISO-8601 instant of the approval attempt, with an explicit offset. */
  now: string;
  /** The Change_Set author (Req 12.3). */
  author?: AccountId | null;
  /** The Agent_Operator; `'UNRESOLVED'` matches nobody (Req 12.3). */
  operator?: AccountId | 'UNRESOLVED' | null;
  /** Members of the owning team, for the BLOCK authority rule (Req 12.5). */
  owningTeamMembers?: readonly AccountId[] | null;
  /** Jira project administrators, for the BLOCK and protected-area rules (Req 12.5, 12.6). */
  projectAdmins?: readonly AccountId[] | null;
  /** Registered agent accounts, which may never approve (Req 12.4). */
  agentAccountIds?: readonly AccountId[] | null;
}

const refuse = (
  rejection: ApprovalRejection,
  message: string,
  reasonCode?: ReasonCode,
): ApprovalRefused => ({
  allowed: false,
  rejection,
  message,
  ...(reasonCode ? { reasonCode } : {}),
});

/** Verdicts an Approval_Request can override: ASK and BLOCK, never ALLOW (Req 12.1). */
const OVERRIDABLE_ACTIONS: readonly VerdictAction[] = ['ASK', 'BLOCK'];

/**
 * Whether one submitted approval stands (Req 12.3, 12.4, 12.5, 12.6, 12.8).
 *
 * The checks run in a fixed order, so the same inputs always produce the same rejection rather
 * than whichever of several applicable rules happened to be looked at first:
 *
 * 1. the request and the approver id are usable at all;
 * 2. the approver reached the app through a human UI interaction, and is not a registered agent
 *    account — anything arriving from the Rovo agent, a Rovo action, or the MCP server is
 *    `AGENT_APPROVAL_REJECTED` (Req 12.4);
 * 3. the approver is not the author, the Agent_Operator, or the requester —
 *    `SELF_APPROVAL_REJECTED` (Req 12.3);
 * 4. the request is still open: not expired, not already settled (Req 12.8);
 * 5. the request overrides an ASK or a BLOCK (Req 12.1);
 * 6. the approver has the authority that this request needs (Req 12.5, 12.6).
 *
 * Steps 2 and 3 come before the lifecycle and authority checks deliberately. An agent trying to
 * approve, or a developer trying to wave through their own change, is the thing this feature
 * exists to stop, and it should be named as such in the audit trail even when the request had also
 * expired.
 *
 * Authority, step 6, is the part that varies by request:
 *
 * | Request | Who may approve |
 * |---|---|
 * | Protected-area override | a Jira project administrator only (Req 12.6) |
 * | Original Verdict BLOCK | an owning-team member or a project administrator (Req 12.5) |
 * | Original Verdict ASK | a listed eligible approver, owning-team member, or administrator |
 *
 * Authority has to be positively evidenced by `ctx`. A caller that cannot resolve the owning team
 * or the administrators gets a rejection, not a pass: "unknown" is not "authorized".
 */
export const checkApproval = (
  req: ApprovalRequest | null | undefined,
  approver: Actor | null | undefined,
  ctx: ApprovalContext,
): ApprovalCheck => {
  if (req == null || typeof req !== 'object') {
    return refuse('INVALID_REQUEST', 'no Approval_Request to approve');
  }

  const approverId = accountId(approver?.accountId);
  if (approverId === undefined) {
    return refuse('INVALID_APPROVER', 'approver must carry an account id');
  }

  // Req 12.4: approvals are a human UI interaction. Rovo, actions, and MCP never qualify, and
  // neither does a registered agent account, whatever surface it arrived through.
  if (approver?.origin !== 'HUMAN_UI') {
    return refuse(
      'AGENT_APPROVAL_REJECTED',
      `approval must arrive from a human UI interaction, got origin ${String(approver?.origin)}`,
      'AGENT_APPROVAL_REJECTED',
    );
  }
  if (memberSet(ctx?.agentAccountIds).has(approverId)) {
    return refuse(
      'AGENT_APPROVAL_REJECTED',
      `${approverId} is a registered agent account and cannot approve`,
      'AGENT_APPROVAL_REJECTED',
    );
  }

  // Req 12.3: the author, the Agent_Operator, and the requester cannot approve their own override.
  const self = new Set<AccountId>();
  for (const candidate of [
    accountId(ctx?.author),
    operatorAccountId(ctx?.operator),
    accountId(req.requester),
  ]) {
    if (candidate !== undefined) {
      self.add(candidate);
    }
  }
  if (self.has(approverId)) {
    return refuse(
      'SELF_APPROVAL_REJECTED',
      `${approverId} requested or authored this change and cannot approve it`,
      'SELF_APPROVAL_REJECTED',
    );
  }

  // Req 12.8: an expired request keeps its original Verdict and can no longer be approved.
  if (isExpired(req, ctx?.now)) {
    return refuse('REQUEST_EXPIRED', 'the Approval_Request has expired');
  }
  if (req.status !== 'PENDING') {
    return refuse('REQUEST_NOT_PENDING', `the Approval_Request is already ${String(req.status)}`);
  }
  if (!OVERRIDABLE_ACTIONS.includes(req.originalAction)) {
    return refuse(
      'NOT_OVERRIDABLE',
      `only ASK and BLOCK Verdicts can be overridden, got ${String(req.originalAction)}`,
    );
  }

  const isAdmin = memberSet(ctx?.projectAdmins).has(approverId);
  const isOwningMember = memberSet(ctx?.owningTeamMembers).has(approverId);
  const isListed = memberSet(req.eligibleApprovers).has(approverId);

  // Req 12.6: a protected-area BLOCK is the strictest case — administrators only.
  if (req.fromProtectedArea) {
    return isAdmin
      ? { allowed: true, approver: approverId, authority: 'PROJECT_ADMIN' }
      : refuse(
          'PROJECT_ADMIN_REQUIRED',
          'a protected-area override requires a Jira project administrator',
        );
  }

  // Req 12.5: a BLOCK needs an owning-team member or an administrator; being listed is not enough.
  if (req.originalAction === 'BLOCK') {
    if (isAdmin) {
      return { allowed: true, approver: approverId, authority: 'PROJECT_ADMIN' };
    }
    if (isOwningMember) {
      return { allowed: true, approver: approverId, authority: 'OWNING_TEAM' };
    }
    return refuse(
      'OWNING_TEAM_OR_ADMIN_REQUIRED',
      'overriding a BLOCK requires an owning-team member or a Jira project administrator',
    );
  }

  // An ASK override: any independent approver the request resolved, plus the two authority roles.
  if (isListed) {
    return { allowed: true, approver: approverId, authority: 'ELIGIBLE_APPROVER' };
  }
  if (isOwningMember) {
    return { allowed: true, approver: approverId, authority: 'OWNING_TEAM' };
  }
  if (isAdmin) {
    return { allowed: true, approver: approverId, authority: 'PROJECT_ADMIN' };
  }

  return refuse('NOT_ELIGIBLE_APPROVER', `${approverId} is not an eligible approver`);
};
