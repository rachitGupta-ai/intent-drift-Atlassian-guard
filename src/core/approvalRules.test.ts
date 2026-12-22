/**
 * Unit tests for the four-eyes approval rules (Req 12.1–12.6, 12.8, 12.9).
 *
 * The rules are pure, so every test is a plain input/output assertion: no clock, no storage, no
 * team lookups. Instants are written out as literals and `now` is handed in, which is what lets a
 * request's whole life — created, approved, expired — be exercised without a millisecond passing.
 *
 * `Date.UTC` appears in a couple of expectations as an independent check on the module's own
 * calendar arithmetic. It is a pure function of its arguments, so it stays inside the core's
 * determinism rules (Req 8.5, 8.7); `Date.now()` and `new Date()` do not and are absent.
 */

import { describe, expect, it } from 'vitest';

import {
  APPROVAL_REJECTIONS,
  DEFAULT_APPROVAL_EXPIRY_MS,
  MIN_JUSTIFICATION_LENGTH,
  approvalExpiresAt,
  approvalExpiryMs,
  checkApproval,
  eligibleApprovers,
  expireIfDue,
  isExpired,
  isoInstantFromEpochMs,
  parseInstant,
  validateJustification,
  type ApprovalContext,
} from './approvalRules';
import { ACTOR_ORIGINS, type Actor, type ActorOrigin, type ApprovalRequest } from './types';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CREATED_AT = '2026-03-01T09:00:00.000Z';
const WITHIN_WINDOW = '2026-03-01T15:00:00.000Z';
const AT_EXPIRY = '2026-03-02T09:00:00.000Z';
const AFTER_EXPIRY = '2026-03-02T09:00:00.001Z';

const AUTHOR = 'author-1';
const OPERATOR = 'operator-1';
const REQUESTER = 'requester-1';
const REVIEWER = 'reviewer-1';
const OWNER = 'owner-1';
const ADMIN = 'admin-1';
const AGENT = 'agent-1';

const request = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  id: 'approval-1',
  verdictId: 'verdict-1',
  requester: REQUESTER,
  justification: 'The migration touches two services on purpose; both teams agreed.',
  eligibleApprovers: [REVIEWER, OWNER],
  status: 'PENDING',
  originalAction: 'ASK',
  fromProtectedArea: false,
  createdAt: CREATED_AT,
  expiresAt: AT_EXPIRY,
  ...overrides,
});

const human = (accountId: string): Actor => ({ accountId, origin: 'HUMAN_UI' });

const context = (overrides: Partial<ApprovalContext> = {}): ApprovalContext => ({
  now: WITHIN_WINDOW,
  author: AUTHOR,
  operator: OPERATOR,
  owningTeamMembers: [OWNER],
  projectAdmins: [ADMIN],
  agentAccountIds: [AGENT],
  ...overrides,
});

/* -------------------------------------------------------------------------- */
/* Justification (Req 12.1)                                                   */
/* -------------------------------------------------------------------------- */

describe('validateJustification (Req 12.1)', () => {
  it('accepts exactly 20 characters and rejects 19', () => {
    const atBoundary = 'a'.repeat(MIN_JUSTIFICATION_LENGTH);
    const belowBoundary = 'a'.repeat(MIN_JUSTIFICATION_LENGTH - 1);

    expect(validateJustification(atBoundary)).toEqual({
      valid: true,
      justification: atBoundary,
      length: 20,
    });
    expect(validateJustification(belowBoundary).valid).toBe(false);
    expect(validateJustification(belowBoundary).length).toBe(19);
    expect(validateJustification(belowBoundary).message).toContain('at least 20');
  });

  it('measures length after trimming, so padding is not a reason', () => {
    const padded = `  ${'a'.repeat(19)}   `;

    expect(validateJustification(padded).valid).toBe(false);
    expect(validateJustification(padded).justification).toBe('a'.repeat(19));
    expect(validateJustification(' '.repeat(50)).valid).toBe(false);
  });

  it('rejects anything that is not a string', () => {
    for (const value of [undefined, null, 42, {}, ['a'.repeat(30)]]) {
      const check = validateJustification(value);
      expect(check.valid).toBe(false);
      expect(check.justification).toBe('');
      expect(check.length).toBe(0);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Eligible approvers (Req 12.2, 12.9)                                        */
/* -------------------------------------------------------------------------- */

describe('eligibleApprovers (Req 12.2, 12.9)', () => {
  it('unions the owning and impacted teams, excluding author, operator, and requester', () => {
    const eligibility = eligibleApprovers({
      owningTeamMembers: [OWNER, AUTHOR],
      impactedTeamMembers: [REVIEWER, OPERATOR, REQUESTER],
      author: AUTHOR,
      operator: OPERATOR,
      requester: REQUESTER,
    });

    expect(eligibility.approvers).toEqual([OWNER, REVIEWER]);
    expect(eligibility.routedToProjectAdmins).toBe(false);
    expect(eligibility.excluded).toEqual([AUTHOR, OPERATOR, REQUESTER]);
  });

  it('excludes every registered agent account (Req 12.4)', () => {
    const eligibility = eligibleApprovers({
      owningTeamMembers: [OWNER, AGENT, 'agent-2'],
      agentAccountIds: [AGENT, 'agent-2'],
    });

    expect(eligibility.approvers).toEqual([OWNER]);
    expect(eligibility.excluded).toEqual([AGENT, 'agent-2']);
  });

  it('routes to the project administrators when no team member is eligible (Req 12.9)', () => {
    const eligibility = eligibleApprovers({
      owningTeamMembers: [AUTHOR],
      impactedTeamMembers: [REQUESTER],
      projectAdmins: [ADMIN],
      author: AUTHOR,
      requester: REQUESTER,
    });

    expect(eligibility.approvers).toEqual([ADMIN]);
    expect(eligibility.routedToProjectAdmins).toBe(true);
  });

  it('applies the same exclusions to the administrator fallback, which can leave nobody', () => {
    const eligibility = eligibleApprovers({
      owningTeamMembers: [AUTHOR],
      projectAdmins: [AUTHOR, AGENT],
      author: AUTHOR,
      agentAccountIds: [AGENT],
    });

    expect(eligibility.approvers).toEqual([]);
    expect(eligibility.routedToProjectAdmins).toBe(true);
  });

  it('treats an UNRESOLVED operator as a sentinel that excludes nobody (Req 4.4)', () => {
    const eligibility = eligibleApprovers({
      owningTeamMembers: [OWNER, 'UNRESOLVED'],
      operator: 'UNRESOLVED',
    });

    expect(eligibility.approvers).toEqual(['UNRESOLVED', OWNER]);
    expect(eligibility.excluded).toEqual([]);
  });

  it('deduplicates, sorts, and drops blank ids, so member order cannot change the result', () => {
    const first = eligibleApprovers({
      owningTeamMembers: [` ${REVIEWER} `, OWNER, REVIEWER, '', '   '],
      impactedTeamMembers: [OWNER],
    });
    const permuted = eligibleApprovers({
      owningTeamMembers: [OWNER],
      impactedTeamMembers: [REVIEWER, OWNER, REVIEWER],
    });

    expect(first.approvers).toEqual([OWNER, REVIEWER]);
    expect(permuted).toEqual(first);
  });

  it('returns an empty pool for absent inputs rather than guessing', () => {
    expect(eligibleApprovers({})).toEqual({
      approvers: [],
      routedToProjectAdmins: true,
      excluded: [],
    });
    expect(
      eligibleApprovers({ owningTeamMembers: null, impactedTeamMembers: undefined }).approvers,
    ).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Agent and self approval (Req 12.3, 12.4)                                   */
/* -------------------------------------------------------------------------- */

describe('checkApproval: agent origin (Req 12.4)', () => {
  const agentOrigins = ACTOR_ORIGINS.filter(
    (origin): origin is Exclude<ActorOrigin, 'HUMAN_UI'> => origin !== 'HUMAN_UI',
  );

  it('rejects every non-human origin, even for an otherwise eligible approver', () => {
    expect(agentOrigins).toEqual(['ROVO_AGENT', 'ACTION', 'MCP']);

    for (const origin of agentOrigins) {
      const check = checkApproval(request(), { accountId: REVIEWER, origin }, context());

      expect(check).toEqual({
        allowed: false,
        rejection: 'AGENT_APPROVAL_REJECTED',
        reasonCode: 'AGENT_APPROVAL_REJECTED',
        message: expect.stringContaining(origin),
      });
    }
  });

  it('rejects a registered agent account arriving through the human UI', () => {
    const check = checkApproval(
      request({ eligibleApprovers: [AGENT] }),
      human(AGENT),
      context({ agentAccountIds: [AGENT] }),
    );

    expect(check).toMatchObject({
      allowed: false,
      rejection: 'AGENT_APPROVAL_REJECTED',
      reasonCode: 'AGENT_APPROVAL_REJECTED',
    });
  });

  it('rejects an unknown origin and a blank account id', () => {
    expect(
      checkApproval(request(), { accountId: REVIEWER, origin: 'SOMETHING' as ActorOrigin }, context()),
    ).toMatchObject({ rejection: 'AGENT_APPROVAL_REJECTED' });
    expect(checkApproval(request(), { accountId: '   ', origin: 'HUMAN_UI' }, context())).toMatchObject(
      { rejection: 'INVALID_APPROVER' },
    );
    expect(checkApproval(request(), undefined, context())).toMatchObject({
      rejection: 'INVALID_APPROVER',
    });
    expect(checkApproval(null, human(REVIEWER), context())).toMatchObject({
      rejection: 'INVALID_REQUEST',
    });
  });
});

describe('checkApproval: self approval (Req 12.3)', () => {
  it('rejects the author, the Agent_Operator, and the requester', () => {
    for (const accountId of [AUTHOR, OPERATOR, REQUESTER]) {
      const check = checkApproval(
        request({ eligibleApprovers: [accountId] }),
        human(accountId),
        context({ owningTeamMembers: [accountId], projectAdmins: [accountId] }),
      );

      expect(check).toMatchObject({
        allowed: false,
        rejection: 'SELF_APPROVAL_REJECTED',
        reasonCode: 'SELF_APPROVAL_REJECTED',
      });
    }
  });

  it('accepts an independent approver on the same request', () => {
    expect(checkApproval(request(), human(REVIEWER), context())).toEqual({
      allowed: true,
      approver: REVIEWER,
      authority: 'ELIGIBLE_APPROVER',
    });
  });

  it('does not treat an UNRESOLVED operator as an identity', () => {
    const check = checkApproval(
      request({ eligibleApprovers: ['UNRESOLVED'] }),
      human('UNRESOLVED'),
      context({ operator: 'UNRESOLVED' }),
    );

    expect(check).toMatchObject({ allowed: true });
  });
});

/* -------------------------------------------------------------------------- */
/* Authority (Req 12.5, 12.6)                                                 */
/* -------------------------------------------------------------------------- */

describe('checkApproval: authority (Req 12.5, 12.6)', () => {
  it('requires an owning-team member or administrator for a BLOCK', () => {
    const blocked = request({ originalAction: 'BLOCK', eligibleApprovers: [REVIEWER, OWNER] });

    expect(checkApproval(blocked, human(OWNER), context())).toEqual({
      allowed: true,
      approver: OWNER,
      authority: 'OWNING_TEAM',
    });
    expect(checkApproval(blocked, human(ADMIN), context())).toEqual({
      allowed: true,
      approver: ADMIN,
      authority: 'PROJECT_ADMIN',
    });
    // Listed as an eligible approver, but on an impacted team rather than the owning team.
    expect(checkApproval(blocked, human(REVIEWER), context())).toMatchObject({
      allowed: false,
      rejection: 'OWNING_TEAM_OR_ADMIN_REQUIRED',
    });
  });

  it('requires an administrator for a protected-area override', () => {
    const protectedBlock = request({
      originalAction: 'BLOCK',
      fromProtectedArea: true,
      eligibleApprovers: [REVIEWER, OWNER, ADMIN],
    });

    expect(checkApproval(protectedBlock, human(ADMIN), context())).toEqual({
      allowed: true,
      approver: ADMIN,
      authority: 'PROJECT_ADMIN',
    });
    for (const accountId of [OWNER, REVIEWER]) {
      expect(checkApproval(protectedBlock, human(accountId), context())).toMatchObject({
        allowed: false,
        rejection: 'PROJECT_ADMIN_REQUIRED',
      });
    }
  });

  it('accepts an owning-team member or administrator for an ASK even when unlisted', () => {
    const unlisted = request({ eligibleApprovers: [] });

    expect(checkApproval(unlisted, human(OWNER), context())).toMatchObject({
      allowed: true,
      authority: 'OWNING_TEAM',
    });
    expect(checkApproval(unlisted, human(ADMIN), context())).toMatchObject({
      allowed: true,
      authority: 'PROJECT_ADMIN',
    });
    expect(checkApproval(unlisted, human('stranger-1'), context())).toMatchObject({
      allowed: false,
      rejection: 'NOT_ELIGIBLE_APPROVER',
    });
  });

  it('refuses when authority cannot be evidenced, rather than reading unknown as authorized', () => {
    const blocked = request({ originalAction: 'BLOCK', eligibleApprovers: [OWNER] });
    const unresolved = context({ owningTeamMembers: null, projectAdmins: undefined });

    expect(checkApproval(blocked, human(OWNER), unresolved)).toMatchObject({
      allowed: false,
      rejection: 'OWNING_TEAM_OR_ADMIN_REQUIRED',
    });
  });

  it('refuses to override an ALLOW Verdict (Req 12.1)', () => {
    const notOverridable = request({ originalAction: 'ALLOW' });

    expect(checkApproval(notOverridable, human(REVIEWER), context())).toMatchObject({
      allowed: false,
      rejection: 'NOT_OVERRIDABLE',
    });
  });

  it('refuses a request that is no longer pending', () => {
    for (const status of ['APPROVED', 'REJECTED'] as const) {
      expect(checkApproval(request({ status }), human(REVIEWER), context())).toMatchObject({
        allowed: false,
        rejection: 'REQUEST_NOT_PENDING',
      });
    }
  });

  it('declares every rejection it can return', () => {
    const returned = [
      checkApproval(null, human(REVIEWER), context()).allowed,
      checkApproval(request(), { accountId: '', origin: 'HUMAN_UI' }, context()).allowed,
    ];

    expect(returned).toEqual([false, false]);
    expect(APPROVAL_REJECTIONS).toContain('NOT_ELIGIBLE_APPROVER');
    expect(new Set(APPROVAL_REJECTIONS).size).toBe(APPROVAL_REJECTIONS.length);
  });
});

/* -------------------------------------------------------------------------- */
/* Expiry (Req 12.8)                                                          */
/* -------------------------------------------------------------------------- */

describe('isExpired (Req 12.8)', () => {
  it('is false before expiry, true at the boundary, and true after', () => {
    const pending = request();

    expect(isExpired(pending, WITHIN_WINDOW)).toBe(false);
    expect(isExpired(pending, '2026-03-02T08:59:59.999Z')).toBe(false);
    expect(isExpired(pending, AT_EXPIRY)).toBe(true);
    expect(isExpired(pending, AFTER_EXPIRY)).toBe(true);
  });

  it('reads an unusable instant as expired', () => {
    expect(isExpired(request({ expiresAt: 'not-an-instant' }), WITHIN_WINDOW)).toBe(true);
    // No offset: the instant would depend on the host's zone, so it is not accepted.
    expect(isExpired(request({ expiresAt: '2026-03-02T09:00:00' }), WITHIN_WINDOW)).toBe(true);
    expect(isExpired(request(), 'yesterday')).toBe(true);
    expect(isExpired(undefined, WITHIN_WINDOW)).toBe(true);
  });

  it('treats an already-EXPIRED request as expired whatever its timestamps say', () => {
    expect(isExpired(request({ status: 'EXPIRED', expiresAt: '2099-01-01T00:00:00Z' }), CREATED_AT)).toBe(
      true,
    );
  });

  it('compares instants, not strings, across offsets', () => {
    const pending = request({ expiresAt: '2026-03-02T09:00:00.000Z' });

    expect(isExpired(pending, '2026-03-02T10:30:00.000+02:00')).toBe(false);
    expect(isExpired(pending, '2026-03-02T11:00:00.000+02:00')).toBe(true);
  });
});

describe('expireIfDue (Req 12.8)', () => {
  it('marks a due request EXPIRED and keeps the original Verdict', () => {
    const pending = request({ originalAction: 'BLOCK', fromProtectedArea: true });
    const expired = expireIfDue(pending, AT_EXPIRY);

    expect(expired.status).toBe('EXPIRED');
    expect(expired.originalAction).toBe('BLOCK');
    expect(expired.fromProtectedArea).toBe(true);
    expect(expired.verdictId).toBe(pending.verdictId);
    expect(expired.eligibleApprovers).toEqual(pending.eligibleApprovers);
  });

  it('returns the request untouched when it is not due or not pending', () => {
    const pending = request();
    const settled = request({ status: 'APPROVED', expiresAt: CREATED_AT });

    expect(expireIfDue(pending, WITHIN_WINDOW)).toBe(pending);
    expect(expireIfDue(settled, AFTER_EXPIRY)).toBe(settled);
  });

  it('refuses an approval once the request has expired', () => {
    expect(checkApproval(request(), human(REVIEWER), context({ now: AT_EXPIRY }))).toMatchObject({
      allowed: false,
      rejection: 'REQUEST_EXPIRED',
    });
  });
});

describe('approvalExpiryMs and approvalExpiresAt (Req 12.8)', () => {
  it('uses the configured window and falls back to 24 hours for an unusable one', () => {
    expect(approvalExpiryMs({ approvalExpiryMs: 3_600_000 })).toBe(3_600_000);
    expect(DEFAULT_APPROVAL_EXPIRY_MS).toBe(86_400_000);

    for (const approvalExpiryMsValue of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(approvalExpiryMs({ approvalExpiryMs: approvalExpiryMsValue })).toBe(
        DEFAULT_APPROVAL_EXPIRY_MS,
      );
    }
  });

  it('adds the window to createdAt, crossing month, year, and leap-day boundaries', () => {
    const cfg = { approvalExpiryMs: DEFAULT_APPROVAL_EXPIRY_MS };

    expect(approvalExpiresAt(CREATED_AT, cfg)).toBe(AT_EXPIRY);
    expect(approvalExpiresAt('2026-01-31T23:30:00.000Z', cfg)).toBe('2026-02-01T23:30:00.000Z');
    expect(approvalExpiresAt('2026-12-31T12:00:00.000Z', cfg)).toBe('2027-01-01T12:00:00.000Z');
    expect(approvalExpiresAt('2028-02-28T06:15:30.250Z', cfg)).toBe('2028-02-29T06:15:30.250Z');
    expect(approvalExpiresAt('2026-03-01T09:00:00.000+02:00', { approvalExpiryMs: 1_000 })).toBe(
      '2026-03-01T07:00:01.000Z',
    );
  });

  it('throws for a createdAt that is not an instant, rather than persisting an unbounded request', () => {
    expect(() => approvalExpiresAt('nope', { approvalExpiryMs: 1_000 })).toThrow(RangeError);
    expect(() => approvalExpiresAt('2026-03-01T09:00:00', { approvalExpiryMs: 1_000 })).toThrow(
      RangeError,
    );
  });
});

describe('instant helpers', () => {
  it('parses offset-qualified ISO instants and nothing else', () => {
    expect(parseInstant('1970-01-01T00:00:00.000Z')).toBe(0);
    expect(parseInstant(' 2026-03-01T09:00:00Z ')).toBe(Date.UTC(2026, 2, 1, 9, 0, 0, 0));
    expect(parseInstant('2026-03-01T09:00Z')).toBe(Date.UTC(2026, 2, 1, 9, 0, 0, 0));
    expect(parseInstant('2026-03-01T11:00:00+02:00')).toBe(Date.UTC(2026, 2, 1, 9, 0, 0, 0));

    for (const value of [
      '2026-03-01',
      '2026-03-01T09:00:00',
      '2026-03-01T09:00:00.1234567Z',
      '01/03/2026',
      '',
      undefined,
      null,
      1_772_355_600_000,
    ]) {
      expect(parseInstant(value)).toBeNull();
    }
  });

  it('round-trips epoch milliseconds through the UTC ISO form', () => {
    for (const iso of [
      '1970-01-01T00:00:00.000Z',
      '2026-03-01T09:00:00.000Z',
      '2028-02-29T23:59:59.999Z',
      '2027-01-01T12:00:00.500Z',
    ]) {
      const epochMs = parseInstant(iso);
      expect(epochMs).not.toBeNull();
      expect(isoInstantFromEpochMs(epochMs as number)).toBe(iso);
    }

    expect(isoInstantFromEpochMs(Date.UTC(2026, 11, 31, 23, 59, 59, 999))).toBe(
      '2026-12-31T23:59:59.999Z',
    );
    expect(() => isoInstantFromEpochMs(Number.NaN)).toThrow(RangeError);
    expect(() => isoInstantFromEpochMs(-1e15)).toThrow(RangeError);
  });
});

/* -------------------------------------------------------------------------- */
/* Determinism (Req 8.5, 8.7)                                                 */
/* -------------------------------------------------------------------------- */

describe('determinism (Req 8.5, 8.7)', () => {
  it('returns identical results for identical inputs, and ignores list order', () => {
    const req = request({ eligibleApprovers: [OWNER, REVIEWER] });
    const permutedReq = request({ eligibleApprovers: [REVIEWER, OWNER, REVIEWER] });
    const ctx = context();
    const permutedCtx = context({
      owningTeamMembers: [OWNER, OWNER],
      projectAdmins: [ADMIN],
      agentAccountIds: [AGENT],
    });

    expect(checkApproval(req, human(REVIEWER), ctx)).toEqual(
      checkApproval(req, human(REVIEWER), ctx),
    );
    expect(checkApproval(permutedReq, human(REVIEWER), permutedCtx)).toEqual(
      checkApproval(req, human(REVIEWER), ctx),
    );
    expect(
      eligibleApprovers({ owningTeamMembers: [REVIEWER, OWNER], author: AUTHOR }).approvers,
    ).toEqual(eligibleApprovers({ owningTeamMembers: [OWNER, REVIEWER], author: AUTHOR }).approvers);
  });

  it('does not mutate its inputs', () => {
    const req = request();
    const snapshot = structuredClone(req);
    const members = [OWNER];

    checkApproval(req, human(REVIEWER), context({ owningTeamMembers: members }));
    expireIfDue(req, AT_EXPIRY);
    eligibleApprovers({ owningTeamMembers: members, author: OWNER });

    expect(req).toEqual(snapshot);
    expect(members).toEqual([OWNER]);
  });
});
