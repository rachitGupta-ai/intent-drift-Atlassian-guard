/**
 * Property 19: Eligible approvers exclude author and operator (Req 12.2).
 *
 * Design statement: *for any* override request, the eligible approver set never includes the
 * change author or the Agent_Operator, and when that set is empty the request is routed to the
 * project administrators (Req 12.9).
 *
 * Account ids are drawn from a deliberately tiny alphabet. With 24-hex ids a generated author
 * would almost never appear in a generated team, and the exclusion rule would be satisfied
 * vacuously on nearly every run. Eight ids across seven overlapping roles make "the author is
 * also on the owning team, and also an administrator" the common case rather than the rare one.
 *
 * The same exclusions cover the requester and registered agent accounts (Req 12.3, 12.4); they are
 * checked here too because they share the exclusion set the property is about.
 *
 * Scope: the pool arithmetic only. Worked examples and the approval check itself are in
 * `approvalRules.test.ts`.
 *
 * **Validates: Requirements 12.2**
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { eligibleApprovers, type ApproverPool } from './approvalRules';
import type { AccountId } from './types';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/** A small id alphabet, so roles overlap often. */
const IDS: readonly AccountId[] = ['u0', 'u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7'];

const idArb = (): fc.Arbitrary<AccountId> => fc.constantFrom(...IDS);
const idsArb = (): fc.Arbitrary<AccountId[]> => fc.array(idArb(), { maxLength: 8 });
const maybeIdArb = (): fc.Arbitrary<AccountId | null> => fc.option(idArb(), { nil: null });

/** The operator may also be the `'UNRESOLVED'` sentinel, which excludes nobody (Req 4.4). */
const operatorArb = (): fc.Arbitrary<AccountId | 'UNRESOLVED' | null> =>
  fc.oneof(idArb(), fc.constant<'UNRESOLVED'>('UNRESOLVED'), fc.constant(null));

const poolArb = (): fc.Arbitrary<ApproverPool> =>
  fc.record({
    owningTeamMembers: idsArb(),
    impactedTeamMembers: idsArb(),
    projectAdmins: idsArb(),
    author: maybeIdArb(),
    operator: operatorArb(),
    requester: maybeIdArb(),
    agentAccountIds: idsArb(),
  });

/** Every identity the pool says may not approve. */
const excludedIds = (pool: ApproverPool): Set<AccountId> => {
  const excluded = new Set<AccountId>(pool.agentAccountIds ?? []);
  for (const id of [pool.author, pool.operator, pool.requester]) {
    if (id != null && id !== 'UNRESOLVED') {
      excluded.add(id);
    }
  }
  return excluded;
};

describe('Property 19: Eligible approvers exclude author and operator', () => {
  // Feature: intent-drift-guard, Property 19: Eligible approvers exclude author and operator
  it('never includes the author or the operator in the approver set', () => {
    fc.assert(
      fc.property(poolArb(), (pool) => {
        const { approvers } = eligibleApprovers(pool);

        if (pool.author != null) {
          expect(approvers).not.toContain(pool.author);
        }
        if (pool.operator != null && pool.operator !== 'UNRESOLVED') {
          expect(approvers).not.toContain(pool.operator);
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 19: Eligible approvers exclude author and operator
  it('also excludes the requester and registered agent accounts, on the team and admin paths alike', () => {
    fc.assert(
      fc.property(poolArb(), (pool) => {
        const excluded = excludedIds(pool);
        const { approvers } = eligibleApprovers(pool);

        for (const approver of approvers) {
          expect(excluded.has(approver)).toBe(false);
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 19: Eligible approvers exclude author and operator
  it('routes to the project administrators exactly when no team member is eligible', () => {
    fc.assert(
      fc.property(poolArb(), (pool) => {
        const excluded = excludedIds(pool);
        const teamEligible = new Set(
          [...(pool.owningTeamMembers ?? []), ...(pool.impactedTeamMembers ?? [])].filter(
            (id) => !excluded.has(id),
          ),
        );
        const adminEligible = new Set((pool.projectAdmins ?? []).filter((id) => !excluded.has(id)));

        const result = eligibleApprovers(pool);

        if (teamEligible.size === 0) {
          expect(result.routedToProjectAdmins).toBe(true);
          expect(new Set(result.approvers)).toEqual(adminEligible);
        } else {
          expect(result.routedToProjectAdmins).toBe(false);
          expect(new Set(result.approvers)).toEqual(teamEligible);
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 19: Eligible approvers exclude author and operator
  it('yields an empty pool, not an excluded identity, when the administrators are all excluded', () => {
    fc.assert(
      fc.property(poolArb(), (pool) => {
        // Force the fallback: every team member is the author, and every admin is excluded too.
        const author = pool.author ?? 'u0';
        const forced: ApproverPool = {
          ...pool,
          author,
          owningTeamMembers: [author],
          impactedTeamMembers: [],
          projectAdmins: [author, ...(pool.agentAccountIds ?? [])],
        };
        const result = eligibleApprovers(forced);

        expect(result.routedToProjectAdmins).toBe(true);
        expect(result.approvers).toEqual([]);
      }),
      RUNS,
    );
  });
});
