/**
 * Property 18: Self-approval and agent-approval rejected (Req 12.3, 12.4).
 *
 * Design statement: *for any* Approval_Request, an approval whose origin is not `HUMAN_UI` is
 * rejected with `AGENT_APPROVAL_REJECTED`, and an approval by the change author, the
 * Agent_Operator, or the requester is rejected with `SELF_APPROVAL_REJECTED`.
 * **Validates: Requirements 12.3, 12.4**
 *
 * The example tests in `approvalRules.test.ts` pin individual rules. This file states the
 * universal claim: the two rejections hold whatever else is true of the request — its status,
 * original Verdict, protected-area flag, expiry, eligible-approver list, and whatever authority
 * (owning team, project administrator) the approver would otherwise carry. Authority is
 * deliberately granted to the rejected approver in most cases, so the property cannot be satisfied
 * by an implementation that only rejects people who would have been refused anyway.
 *
 * A converse check keeps the rejections from being vacuous: an independent human approver with
 * authority, on a live pending request, is accepted.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { checkApproval, type ApprovalContext } from './approvalRules';
import {
  ACTOR_ORIGINS,
  APPROVAL_STATUSES,
  VERDICT_ACTIONS,
  type Actor,
  type ActorOrigin,
  type ApprovalRequest,
} from './types';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/* -------------------------------------------------------------------------- */
/* Generators                                                                 */
/* -------------------------------------------------------------------------- */

/** Non-blank account ids that are already trimmed. */
const idArb: fc.Arbitrary<string> = fc.stringMatching(/^[a-z0-9]{3,12}$/);

/** Origins other than the human UI: Rovo agent, Rovo action, MCP. */
const nonHumanOriginArb: fc.Arbitrary<Exclude<ActorOrigin, 'HUMAN_UI'>> = fc.constantFrom(
  ...ACTOR_ORIGINS.filter((o): o is Exclude<ActorOrigin, 'HUMAN_UI'> => o !== 'HUMAN_UI'),
);

/** Instants a request might carry, including expired, live, and unreadable ones. */
const instantArb: fc.Arbitrary<string> = fc.constantFrom(
  '2026-03-01T09:00:00.000Z',
  '2026-03-01T15:00:00.000Z',
  '2026-03-02T09:00:00.000Z',
  '2026-03-03T09:00:00.000Z',
  'not-an-instant',
  '',
);

/** Distinct ids for each role, so one role's rule cannot be masked by another's. */
interface Roles {
  author: string;
  operator: string;
  requester: string;
  agentAccount: string;
  independent: string;
  owner: string;
  admin: string;
}

const rolesArb: fc.Arbitrary<Roles> = fc
  .uniqueArray(idArb, { minLength: 7, maxLength: 7 })
  .map((ids) => ({
    author: ids[0] as string,
    operator: ids[1] as string,
    requester: ids[2] as string,
    agentAccount: ids[3] as string,
    independent: ids[4] as string,
    owner: ids[5] as string,
    admin: ids[6] as string,
  }));

/** Any request shape: every status, Verdict, protected flag, expiry, and approver list. */
const requestArb = (roles: Roles): fc.Arbitrary<ApprovalRequest> =>
  fc.record({
    id: fc.constant('approval-1'),
    verdictId: fc.constant('verdict-1'),
    requester: fc.constant(roles.requester),
    justification: fc.constant('A justification that is comfortably long enough.'),
    eligibleApprovers: fc.subarray(
      [roles.author, roles.operator, roles.requester, roles.agentAccount, roles.independent, roles.owner, roles.admin],
    ),
    status: fc.constantFrom(...APPROVAL_STATUSES),
    originalAction: fc.constantFrom(...VERDICT_ACTIONS),
    fromProtectedArea: fc.boolean(),
    createdAt: instantArb,
    expiresAt: instantArb,
  });

/** A context that grants every role authority, so only the rule under test can reject. */
const contextArb = (roles: Roles): fc.Arbitrary<ApprovalContext> =>
  fc.record({
    now: instantArb,
    author: fc.constant(roles.author),
    operator: fc.constant(roles.operator),
    owningTeamMembers: fc.constant([
      roles.owner,
      roles.author,
      roles.operator,
      roles.requester,
      roles.agentAccount,
    ]),
    projectAdmins: fc.constant([
      roles.admin,
      roles.author,
      roles.operator,
      roles.requester,
      roles.agentAccount,
    ]),
    agentAccountIds: fc.constant([roles.agentAccount]),
  });

/** Everything the property quantifies over, generated together so roles stay consistent. */
const scenarioArb = rolesArb.chain((roles) =>
  fc.record({
    roles: fc.constant(roles),
    req: requestArb(roles),
    ctx: contextArb(roles),
  }),
);

/* -------------------------------------------------------------------------- */
/* Properties                                                                 */
/* -------------------------------------------------------------------------- */

describe('Property 18: Self-approval and agent-approval rejected', () => {
  // Feature: intent-drift-guard, Property 18: Self-approval and agent-approval rejected
  it('rejects every approval whose origin is not HUMAN_UI with AGENT_APPROVAL_REJECTED (Req 12.4)', () => {
    fc.assert(
      fc.property(scenarioArb, nonHumanOriginArb, fc.boolean(), (scenario, origin, useIndependent) => {
        const { roles, req, ctx } = scenario;
        // The approver may be an otherwise perfectly eligible person, or an admin, or the author:
        // the non-human origin decides the outcome in every case.
        const accountId = useIndependent ? roles.independent : roles.admin;
        const approver: Actor = { accountId, origin };

        const check = checkApproval(req, approver, ctx);

        expect(check.allowed).toBe(false);
        if (!check.allowed) {
          expect(check.rejection).toBe('AGENT_APPROVAL_REJECTED');
          expect(check.reasonCode).toBe('AGENT_APPROVAL_REJECTED');
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 18: Self-approval and agent-approval rejected
  it('rejects a registered agent account even through the human UI (Req 12.4)', () => {
    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        const { roles, req, ctx } = scenario;

        const check = checkApproval(req, { accountId: roles.agentAccount, origin: 'HUMAN_UI' }, ctx);

        expect(check).toMatchObject({
          allowed: false,
          rejection: 'AGENT_APPROVAL_REJECTED',
          reasonCode: 'AGENT_APPROVAL_REJECTED',
        });
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 18: Self-approval and agent-approval rejected
  it('rejects the author, the Agent_Operator, and the requester with SELF_APPROVAL_REJECTED (Req 12.3)', () => {
    fc.assert(
      fc.property(
        scenarioArb,
        fc.constantFrom('author', 'operator', 'requester'),
        fc.boolean(),
        (scenario, role, padded) => {
          const { roles, req, ctx } = scenario;
          const id = roles[role];
          // Surrounding whitespace must not let a person slip past the identity comparison.
          const approver: Actor = { accountId: padded ? `  ${id} ` : id, origin: 'HUMAN_UI' };

          const check = checkApproval(req, approver, ctx);

          expect(check.allowed).toBe(false);
          if (!check.allowed) {
            expect(check.rejection).toBe('SELF_APPROVAL_REJECTED');
            expect(check.reasonCode).toBe('SELF_APPROVAL_REJECTED');
          }
        },
      ),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 18: Self-approval and agent-approval rejected
  it('accepts an independent human with authority on a live pending request (non-vacuity)', () => {
    fc.assert(
      fc.property(
        rolesArb,
        fc.constantFrom('ASK', 'BLOCK') as fc.Arbitrary<'ASK' | 'BLOCK'>,
        fc.constantFrom('owner', 'admin'),
        (roles, originalAction, authorityRole) => {
          const req: ApprovalRequest = {
            id: 'approval-1',
            verdictId: 'verdict-1',
            requester: roles.requester,
            justification: 'A justification that is comfortably long enough.',
            eligibleApprovers: [roles.owner, roles.admin],
            status: 'PENDING',
            originalAction,
            fromProtectedArea: false,
            createdAt: '2026-03-01T09:00:00.000Z',
            expiresAt: '2026-03-02T09:00:00.000Z',
          };
          const ctx: ApprovalContext = {
            now: '2026-03-01T15:00:00.000Z',
            author: roles.author,
            operator: roles.operator,
            owningTeamMembers: [roles.owner],
            projectAdmins: [roles.admin],
            agentAccountIds: [roles.agentAccount],
          };

          const check = checkApproval(
            req,
            { accountId: roles[authorityRole], origin: 'HUMAN_UI' },
            ctx,
          );

          expect(check.allowed).toBe(true);
        },
      ),
      RUNS,
    );
  });
});
