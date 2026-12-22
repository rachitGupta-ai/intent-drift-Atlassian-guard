/**
 * Property 37: Gate decision matches the reference decision table (Req 24.2 to 24.7, 24.11).
 *
 * Design statement: *for any* GateState (a Gate_Verdict that is absent or has action ALLOW, ASK, or
 * BLOCK; any multiset of approval statuses drawn from PENDING, APPROVED, REJECTED, and EXPIRED; a
 * latest contract version that is absent, lower than, equal to, or higher than the Gate_Verdict's
 * contract version; any `gateUnscoredPolicy`; the stale check on or off), `evaluateGate` returns the
 * outcome and reason code of the five-row decision order, and returns PASS for a state that has a
 * Gate_Verdict only when that verdict is ALLOW or an APPROVED approval exists.
 * **Validates: Requirements 24.2, 24.3, 24.4, 24.5, 24.6, 24.7, 24.11**
 *
 * The expected outcome is computed here from the spec's decision table as a list of
 * (condition, outcome, reason) rows scanned in order, not by calling or copying `evaluateGate`.
 * The invariant of Req 24.11 is checked separately, as a second statement of the same rule.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { evaluateGate, type GateDecision, type GateReasonCode, type GateState } from './gate';
import {
  APPROVAL_STATUSES,
  VERDICT_ACTIONS,
  type ApprovalStatus,
  type VerdictAction,
} from './types';

// Feature: intent-drift-guard, Property 37: Gate decision matches the reference decision table

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/* -------------------------------------------------------------------------- */
/* Reference decision table (design.md "Decision order", Req 24.3 to 24.7)    */
/* -------------------------------------------------------------------------- */

interface TableRow {
  readonly matches: (s: GateState) => boolean;
  readonly outcome: (s: GateState) => 'PASS' | 'FAIL';
  readonly reason: GateReasonCode;
}

const TABLE: readonly TableRow[] = [
  // 1. no Gate_Verdict -> the configured policy, GATE_NO_VERDICT (Req 24.6)
  {
    matches: (s) => s.gateVerdict === null,
    outcome: (s) => (s.cfg.gateUnscoredPolicy === 'PASS' ? 'PASS' : 'FAIL'),
    reason: 'GATE_NO_VERDICT',
  },
  // 2. stale check on and latest contract version above the verdict's -> FAIL (Req 24.7)
  {
    matches: (s) =>
      s.cfg.gateStaleVerdictCheck &&
      s.latestContractVersion !== null &&
      s.gateVerdict !== null &&
      s.latestContractVersion > s.gateVerdict.contractVersion,
    outcome: () => 'FAIL',
    reason: 'GATE_STALE_VERDICT',
  },
  // 3. the Gate_Verdict is ALLOW -> PASS (Req 24.3)
  {
    matches: (s) => s.gateVerdict !== null && s.gateVerdict.action === 'ALLOW',
    outcome: () => 'PASS',
    reason: 'GATE_VERDICT_ALLOW',
  },
  // 4. any approval is APPROVED -> PASS (Req 24.4)
  {
    matches: (s) => s.approvalStatuses.some((status) => status === 'APPROVED'),
    outcome: () => 'PASS',
    reason: 'GATE_APPROVED',
  },
  // 5. otherwise -> FAIL (Req 24.5)
  {
    matches: () => true,
    outcome: () => 'FAIL',
    reason: 'GATE_NOT_APPROVED',
  },
];

const expectedFor = (
  state: GateState,
): { outcome: 'PASS' | 'FAIL'; reasonCode: GateReasonCode } => {
  const row = TABLE.find((candidate) => candidate.matches(state));
  if (row === undefined) {
    throw new Error('reference table has no matching row');
  }
  return { outcome: row.outcome(state), reasonCode: row.reason };
};

/* -------------------------------------------------------------------------- */
/* Generators                                                                 */
/* -------------------------------------------------------------------------- */

type VersionRelation = 'ABSENT' | 'LOWER' | 'EQUAL' | 'HIGHER';

const REASON_CODE_SAMPLE = ['INSUFFICIENT_INTENT', 'PARTIAL_CONTEXT'] as const;

const actionArb: fc.Arbitrary<VerdictAction> = fc.constantFrom(...VERDICT_ACTIONS);
const statusArb: fc.Arbitrary<ApprovalStatus> = fc.constantFrom(...APPROVAL_STATUSES);
const relationArb: fc.Arbitrary<VersionRelation> = fc.constantFrom<VersionRelation>(
  'ABSENT',
  'LOWER',
  'EQUAL',
  'HIGHER',
);

/** A verdict (or none) plus a contract version related to it as the design enumerates. */
const stateArb: fc.Arbitrary<GateState> = fc
  .record({
    hasVerdict: fc.boolean(),
    action: actionArb,
    verdictVersion: fc.integer({ min: 1, max: 50 }),
    relation: relationArb,
    gap: fc.integer({ min: 1, max: 20 }),
    // Absent-verdict states still carry a version, so row 1 is shown to ignore it.
    freeVersion: fc.option(fc.integer({ min: 0, max: 70 }), { nil: null }),
    approvalStatuses: fc.array(statusArb, { maxLength: 6 }),
    gateUnscoredPolicy: fc.constantFrom<'PASS' | 'FAIL'>('PASS', 'FAIL'),
    gateStaleVerdictCheck: fc.boolean(),
  })
  .map((g): GateState => {
    const cfg = {
      gateUnscoredPolicy: g.gateUnscoredPolicy,
      gateStaleVerdictCheck: g.gateStaleVerdictCheck,
    };
    if (!g.hasVerdict) {
      return {
        gateVerdict: null,
        approvalStatuses: g.approvalStatuses,
        latestContractVersion: g.freeVersion,
        cfg,
      };
    }
    let latest: number | null;
    switch (g.relation) {
      case 'ABSENT':
        latest = null;
        break;
      case 'LOWER':
        latest = g.verdictVersion - g.gap;
        break;
      case 'EQUAL':
        latest = g.verdictVersion;
        break;
      case 'HIGHER':
        latest = g.verdictVersion + g.gap;
        break;
    }
    return {
      gateVerdict: {
        id: 'verdict-1',
        action: g.action,
        reasonCodes: REASON_CODE_SAMPLE.slice(0, g.gap % 3),
        contractVersion: g.verdictVersion,
      },
      approvalStatuses: g.approvalStatuses,
      latestContractVersion: latest,
      cfg,
    };
  });

const describeState = (s: GateState): string => JSON.stringify(s);

/* -------------------------------------------------------------------------- */
/* Property                                                                   */
/* -------------------------------------------------------------------------- */

describe('Property 37: Gate decision matches the reference decision table', () => {
  it('returns the outcome and reason code of the five-row decision order', () => {
    fc.assert(
      fc.property(stateArb, (state) => {
        const actual = evaluateGate(state);
        const expected = expectedFor(state);
        expect(actual.outcome, describeState(state)).toBe(expected.outcome);
        expect(actual.reasonCode, describeState(state)).toBe(expected.reasonCode);
      }),
      RUNS,
    );
  });

  it('passes a state with a Gate_Verdict only when it is ALLOW or an APPROVED approval exists (Req 24.11)', () => {
    fc.assert(
      fc.property(
        stateArb.filter((s) => s.gateVerdict !== null),
        (state) => {
          const decision: GateDecision = evaluateGate(state);
          if (decision.outcome === 'PASS') {
            const allowed = state.gateVerdict?.action === 'ALLOW';
            const approved = state.approvalStatuses.includes('APPROVED');
            expect(allowed || approved, describeState(state)).toBe(true);
          }
        },
      ),
      RUNS,
    );
  });

  it('puts a message on every FAIL and none on PASS, and is deterministic', () => {
    fc.assert(
      fc.property(stateArb, (state) => {
        const first = evaluateGate(state);
        expect(evaluateGate(state)).toEqual(first);
        if (first.outcome === 'FAIL') {
          expect(typeof first.message, describeState(state)).toBe('string');
          expect(first.message).not.toBe('');
        } else {
          expect(first.message).toBeUndefined();
        }
      }),
      RUNS,
    );
  });

  it('names the verdict action and reason codes in the GATE_NOT_APPROVED message (Req 24.5)', () => {
    fc.assert(
      fc.property(
        stateArb.filter(
          (s) => expectedFor(s).reasonCode === 'GATE_NOT_APPROVED' && s.gateVerdict !== null,
        ),
        (state) => {
          const decision = evaluateGate(state);
          const verdict = state.gateVerdict;
          expect(verdict).not.toBeNull();
          expect(decision.message).toContain(verdict?.action);
          for (const code of verdict?.reasonCodes ?? []) {
            expect(decision.message).toContain(code);
          }
          expect(decision.message).toContain('panel');
        },
      ),
      RUNS,
    );
  });
});
