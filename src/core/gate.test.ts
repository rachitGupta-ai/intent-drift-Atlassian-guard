/**
 * Sanity tests for the Transition_Gate decision (Req 24.2 to 24.7, 24.11).
 *
 * These pin each row of the decision order and the Gate_Verdict preference on hand-built
 * fixtures. The universal forms are Properties 37 and 38 (tasks 37.3 and 37.4).
 */
import { describe, expect, it } from 'vitest';
import { evaluateGate, selectGateVerdict, type GateState, type GateVerdictView } from './gate';
import type { DecisionRecord, Verdict } from './types';

const HASH = 'a'.repeat(64);

const VERDICT: GateVerdictView = {
  id: 'v-1',
  action: 'BLOCK',
  reasonCodes: ['PROTECTED_AREA', 'AGENT_CONTAINMENT'],
  contractVersion: 3,
};

const state = (overrides: Partial<GateState> = {}): GateState => ({
  gateVerdict: VERDICT,
  approvalStatuses: [],
  latestContractVersion: 3,
  cfg: { gateUnscoredPolicy: 'FAIL', gateStaleVerdictCheck: true },
  ...overrides,
});

describe('evaluateGate', () => {
  it('row 1: no verdict follows gateUnscoredPolicy, default FAIL', () => {
    const failed = evaluateGate(state({ gateVerdict: null }));
    expect(failed).toMatchObject({ outcome: 'FAIL', reasonCode: 'GATE_NO_VERDICT' });
    expect(failed.message).toContain('Intent Drift Guard panel');

    const passed = evaluateGate(
      state({
        gateVerdict: null,
        cfg: { gateUnscoredPolicy: 'PASS', gateStaleVerdictCheck: true },
      }),
    );
    expect(passed).toEqual({ outcome: 'PASS', reasonCode: 'GATE_NO_VERDICT' });
  });

  it('row 2: a stale verdict fails even when ALLOW or approved', () => {
    const stale = { latestContractVersion: 4 };
    expect(
      evaluateGate(state({ ...stale, gateVerdict: { ...VERDICT, action: 'ALLOW' } })),
    ).toMatchObject({ outcome: 'FAIL', reasonCode: 'GATE_STALE_VERDICT' });
    expect(evaluateGate(state({ ...stale, approvalStatuses: ['APPROVED'] }))).toMatchObject({
      outcome: 'FAIL',
      reasonCode: 'GATE_STALE_VERDICT',
    });
  });

  it('row 2: the stale check can be switched off, and an absent contract is not stale', () => {
    const off = { gateUnscoredPolicy: 'FAIL', gateStaleVerdictCheck: false } as const;
    expect(
      evaluateGate(
        state({ latestContractVersion: 9, cfg: off, gateVerdict: { ...VERDICT, action: 'ALLOW' } }),
      ),
    ).toMatchObject({ outcome: 'PASS', reasonCode: 'GATE_VERDICT_ALLOW' });
    expect(
      evaluateGate(state({ latestContractVersion: null, gateVerdict: { ...VERDICT, action: 'ALLOW' } })),
    ).toMatchObject({ outcome: 'PASS' });
  });

  it('row 3: ALLOW passes', () => {
    expect(evaluateGate(state({ gateVerdict: { ...VERDICT, action: 'ALLOW' } }))).toEqual({
      outcome: 'PASS',
      reasonCode: 'GATE_VERDICT_ALLOW',
    });
  });

  it('row 4: ASK or BLOCK passes only with an APPROVED approval', () => {
    for (const action of ['ASK', 'BLOCK'] as const) {
      const gateVerdict = { ...VERDICT, action };
      expect(
        evaluateGate(state({ gateVerdict, approvalStatuses: ['PENDING', 'APPROVED'] })),
      ).toEqual({ outcome: 'PASS', reasonCode: 'GATE_APPROVED' });
      for (const status of ['PENDING', 'REJECTED', 'EXPIRED'] as const) {
        expect(evaluateGate(state({ gateVerdict, approvalStatuses: [status] })).outcome).toBe('FAIL');
      }
    }
  });

  it('row 5: the failure message names the action and reason codes and points to the panel', () => {
    const decision = evaluateGate(state());
    expect(decision).toMatchObject({ outcome: 'FAIL', reasonCode: 'GATE_NOT_APPROVED' });
    expect(decision.message).toContain('BLOCK');
    expect(decision.message).toContain('PROTECTED_AREA, AGENT_CONTAINMENT');
    expect(decision.message).toContain('Intent Drift Guard panel');
  });

  it('is deterministic and leaves its input untouched', () => {
    const input = state({ approvalStatuses: ['PENDING'] });
    const before = JSON.stringify(input);
    expect(evaluateGate(input)).toEqual(evaluateGate(input));
    expect(JSON.stringify(input)).toBe(before);
  });

  it('fails safe on malformed input', () => {
    // An unknown action is never ALLOW.
    expect(
      evaluateGate(state({ gateVerdict: { ...VERDICT, action: 'MAYBE' as never } })).outcome,
    ).toBe('FAIL');
    // An unrecognised policy is not PASS.
    expect(
      evaluateGate(
        state({ gateVerdict: null, cfg: { gateUnscoredPolicy: 'pass' as never, gateStaleVerdictCheck: true } }),
      ).outcome,
    ).toBe('FAIL');
    // A contract version that cannot be compared counts as stale.
    expect(evaluateGate(state({ latestContractVersion: Number.NaN })).reasonCode).toBe(
      'GATE_STALE_VERDICT',
    );
  });
});

describe('selectGateVerdict', () => {
  const record = (
    id: string,
    createdAt: string,
    preflight: boolean,
    kind: DecisionRecord['kind'] = 'VERDICT',
  ): DecisionRecord => {
    const verdict: Verdict = {
      id: `v-${id}`,
      action: 'ALLOW',
      driftScore: 0.1,
      componentScores: { scope: { value: 0 }, criteria: { value: 0 }, blast: { value: 0 } },
      matchedRules: [],
      reasonCodes: [],
      decidingRule: 'THRESHOLD',
      contractVersion: 1,
      contractHash: HASH,
      changeSetHash: HASH,
      configVersion: 1,
      authorshipType: 'HUMAN',
      preflight,
      coverageProvider: 'DETERMINISTIC',
      surface: 'PANEL',
      createdAt,
    };
    return {
      id,
      kind,
      verdict,
      preflight,
      writeBackState: 'DONE',
      actor: 'acc-1',
      createdAt,
    };
  };

  it('returns null without verdict records', () => {
    expect(selectGateVerdict([])).toBeNull();
    expect(selectGateVerdict([record('a', '2026-02-01T10:00:00.000Z', false, 'CONFIG_CHANGE')])).toBeNull();
  });

  it('prefers an older pull request verdict over a newer pre-flight', () => {
    const pr = record('pr', '2026-02-01T10:00:00.000Z', false);
    const pre = record('pre', '2026-02-01T11:00:00.000Z', true);
    expect(selectGateVerdict([pre, pr])?.id).toBe('pr');
  });

  it('falls back to the latest pre-flight when no pull request verdict exists', () => {
    const early = record('early', '2026-02-01T10:00:00.000Z', true);
    const late = record('late', '2026-02-01T11:00:00.000Z', true);
    expect(selectGateVerdict([late, early])?.id).toBe('late');
  });

  it('breaks createdAt ties on record id, whatever the input order', () => {
    const at = '2026-02-01T10:00:00.000Z';
    const a = record('a', at, false);
    const b = record('b', at, false);
    expect(selectGateVerdict([a, b])?.id).toBe('b');
    expect(selectGateVerdict([b, a])?.id).toBe('b');
  });

  it('does not modify its input', () => {
    const input = [record('x', '2026-02-01T10:00:00.000Z', false), record('y', '2026-02-01T09:00:00.000Z', true)];
    const before = JSON.stringify(input);
    selectGateVerdict(input);
    expect(JSON.stringify(input)).toBe(before);
  });
});
