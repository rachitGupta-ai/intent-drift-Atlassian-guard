/**
 * Sanity tests for governance insights and the drift trend (Req 26.1–26.3, 23.4).
 *
 * Worked examples pin each figure on fixtures small enough to count by hand, plus the invariants
 * Property 39 (task 40.2) generalizes: order independence, rapid <= approvals, and the exact
 * concentration-flag rule.
 */
import { describe, expect, it } from 'vitest';
import {
  CONCENTRATION_MIN_APPROVALS,
  CONCENTRATION_MIN_SHARE,
  RAPID_APPROVAL_THRESHOLD_MS,
  REPEAT_DRIFTER_MIN_VERDICTS,
  approverConcentration,
  driftTrend,
  rapidApprovals,
  repeatDrifters,
} from './insights';
import type { AuthorshipType, DecisionRecord, Verdict, VerdictAction } from './types';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/** `T(minute, second)` is 10:mm:ss on 2026-02-01. */
const T = (minute: number, second = 0): string =>
  `2026-02-01T10:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}.000Z`;

const HASH = 'a'.repeat(64);

const verdictRecord = (
  id: string,
  options: {
    action?: VerdictAction;
    score?: number | 'UNAVAILABLE';
    authorship?: AuthorshipType;
    actor?: string;
    workItemKey?: string;
    at?: string;
    preflight?: boolean;
  } = {},
): DecisionRecord => {
  const at = options.at ?? T(0);
  const verdict: Verdict = {
    id,
    action: options.action ?? 'ASK',
    driftScore: options.score ?? 0.5,
    componentScores: {
      scope: { value: 0.1 },
      criteria: { value: 0.2 },
      blast: { value: 0.05 },
    },
    matchedRules: [],
    reasonCodes: [],
    decidingRule: 'THRESHOLD',
    contractVersion: 1,
    contractHash: HASH,
    changeSetHash: HASH,
    configVersion: 1,
    authorshipType: options.authorship ?? 'AGENT',
    preflight: options.preflight ?? false,
    coverageProvider: 'DETERMINISTIC',
    surface: 'ASYNC',
    createdAt: at,
  };
  return {
    id,
    kind: 'VERDICT',
    workItemKey: options.workItemKey ?? 'PAY-1',
    verdict,
    writeBackState: 'DONE',
    actor: options.actor ?? 'op-1',
    createdAt: at,
  };
};

const approvalRecord = (
  id: string,
  options: {
    approver?: string;
    outcome?: 'APPROVED' | 'REJECTED';
    at?: string;
    workItemKey?: string;
  } = {},
): DecisionRecord => {
  const at = options.at ?? T(1);
  return {
    id,
    kind: 'APPROVAL_OUTCOME',
    workItemKey: options.workItemKey ?? 'PAY-1',
    approval: {
      approver: options.approver ?? 'appr-1',
      outcome: options.outcome ?? 'APPROVED',
      at,
    },
    writeBackState: 'DONE',
    actor: options.approver ?? 'appr-1',
    createdAt: at,
  };
};

/** A deterministic shuffle: a fixed-seed Fisher–Yates, so the test needs no randomness source. */
const shuffled = <T>(items: readonly T[], seed: number): T[] => {
  const copy = [...items];
  let state = seed >>> 0 || 1;
  for (let i = copy.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy;
};

/* -------------------------------------------------------------------------- */
/* Thresholds                                                                 */
/* -------------------------------------------------------------------------- */

describe('insight thresholds', () => {
  it('exports the Req 26 constants', () => {
    expect(RAPID_APPROVAL_THRESHOLD_MS).toBe(60_000);
    expect(CONCENTRATION_MIN_APPROVALS).toBe(5);
    expect(CONCENTRATION_MIN_SHARE).toBe(0.6);
    expect(REPEAT_DRIFTER_MIN_VERDICTS).toBe(3);
  });
});

/* -------------------------------------------------------------------------- */
/* rapidApprovals                                                             */
/* -------------------------------------------------------------------------- */

describe('rapidApprovals', () => {
  it('counts an approval decided under 60 seconds after its request, using request timings', () => {
    const records = [
      approvalRecord('ar.v1.approval', { at: T(1, 30) }), // 30 s after request at 1:00
      approvalRecord('ar.v2.approval', { at: T(5, 0), workItemKey: 'PAY-2' }), // 5 min
      approvalRecord('ar.v3.approval', { at: T(9, 0), workItemKey: 'PAY-3' }), // exactly 60 s
    ];
    const result = rapidApprovals(records, undefined, [
      { id: 'ar.v1', createdAt: T(1, 0) },
      { id: 'ar.v2', createdAt: T(0, 0) },
      { id: 'ar.v3', createdAt: T(8, 0) },
    ]);

    expect(result).toEqual({
      thresholdMs: 60_000,
      approvals: 3,
      rapid: 1,
      share: 1 / 3,
      unpaired: 0,
    });
  });

  it('falls back to the latest flagged verdict on the work item when no request is supplied', () => {
    const records = [
      verdictRecord('v-old', { at: T(0), action: 'BLOCK' }),
      verdictRecord('v-new', { at: T(2), action: 'ASK' }),
      verdictRecord('v-allow', { at: T(2, 50), action: 'ALLOW' }), // not a flagged verdict
      approvalRecord('ar.v-new.approval', { at: T(2, 40) }), // 40 s after v-new
    ];

    const result = rapidApprovals(records);

    expect(result.approvals).toBe(1);
    expect(result.rapid).toBe(1);
    expect(result.unpaired).toBe(0);
  });

  it('ignores rejections and never counts an unpairable approval as rapid', () => {
    const records = [
      approvalRecord('ar.x.approval', { outcome: 'REJECTED', at: T(1) }),
      approvalRecord('ar.y.approval', { at: T(1), workItemKey: 'NOPE-9' }), // no verdict, no request
    ];

    expect(rapidApprovals(records)).toMatchObject({ approvals: 1, rapid: 0, unpaired: 1, share: 0 });
  });

  it('treats a decision stamped before its request as unpaired, not rapid', () => {
    const records = [approvalRecord('ar.v1.approval', { at: T(1, 0) })];

    const result = rapidApprovals(records, undefined, [{ id: 'ar.v1', createdAt: T(2, 0) }]);

    expect(result).toMatchObject({ approvals: 1, rapid: 0, unpaired: 1 });
  });

  it('returns zeros for no records', () => {
    expect(rapidApprovals([])).toEqual({
      thresholdMs: 60_000,
      approvals: 0,
      rapid: 0,
      share: 0,
      unpaired: 0,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* approverConcentration                                                      */
/* -------------------------------------------------------------------------- */

describe('approverConcentration', () => {
  const approvals = (approvers: readonly string[]): DecisionRecord[] =>
    approvers.map((approver, index) => approvalRecord(`ar.${index}.approval`, { approver }));

  it('flags 5 approvals with a 60 percent top share', () => {
    const result = approverConcentration(approvals(['a', 'a', 'a', 'b', 'c']));

    expect(result.approvals).toBe(5);
    expect(result.topApprover).toEqual({ accountId: 'a', approvals: 3 });
    expect(result.topShare).toBe(0.6);
    expect(result.flagged).toBe(true);
  });

  it('does not flag a top share just under 60 percent, or fewer than 5 approvals', () => {
    expect(approverConcentration(approvals(['a', 'a', 'b', 'b', 'c'])).flagged).toBe(false);
    // 4 approvals, all one approver: a share of 1 but below the approval minimum.
    const few = approverConcentration(approvals(['a', 'a', 'a', 'a']));
    expect(few.topShare).toBe(1);
    expect(few.flagged).toBe(false);
  });

  it('breaks a tie for top approver by the smallest account ID', () => {
    const result = approverConcentration(approvals(['zed', 'amy', 'zed', 'amy']));

    expect(result.topApprover).toEqual({ accountId: 'amy', approvals: 2 });
  });

  it('ignores rejections and approvals that name no approver', () => {
    const records = [
      ...approvals(['a']),
      approvalRecord('ar.r.approval', { approver: 'a', outcome: 'REJECTED' }),
      approvalRecord('ar.blank.approval', { approver: '  ' }),
    ];

    expect(approverConcentration(records)).toMatchObject({ approvals: 1, topShare: 1 });
  });

  it('returns no top approver for no records', () => {
    expect(approverConcentration([])).toMatchObject({
      approvals: 0,
      topApprover: null,
      topShare: 0,
      flagged: false,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* repeatDrifters                                                             */
/* -------------------------------------------------------------------------- */

describe('repeatDrifters', () => {
  const flaggedFor = (actor: string, count: number, prefix: string): DecisionRecord[] =>
    Array.from({ length: count }, (_, index) =>
      verdictRecord(`${prefix}-${index}`, {
        actor,
        action: index % 2 === 0 ? 'ASK' : 'BLOCK',
        at: T(index),
      }),
    );

  it('lists accounts with at least 3 flagged agent verdicts, count descending then account ID', () => {
    const records = [
      ...flaggedFor('op-b', 3, 'b'),
      ...flaggedFor('op-a', 3, 'a'),
      ...flaggedFor('op-c', 5, 'c'),
      ...flaggedFor('op-d', 2, 'd'), // below the minimum
    ];

    expect(repeatDrifters(records)).toEqual([
      { accountId: 'op-c', verdictCount: 5 },
      { accountId: 'op-a', verdictCount: 3 },
      { accountId: 'op-b', verdictCount: 3 },
    ]);
  });

  it('counts only ASK/BLOCK verdicts on AGENT-authored change sets', () => {
    const records = [
      ...flaggedFor('op-1', 2, 'ok'),
      verdictRecord('allow', { actor: 'op-1', action: 'ALLOW' }),
      verdictRecord('human', { actor: 'op-1', authorship: 'HUMAN' }),
      verdictRecord('mixed', { actor: 'op-1', authorship: 'MIXED' }),
      approvalRecord('ar.1.approval', { approver: 'op-1' }),
    ];

    expect(repeatDrifters(records)).toEqual([]);
  });

  it('leaves out verdicts with no attributable account', () => {
    const records = Array.from({ length: 3 }, (_, index) =>
      verdictRecord(`blank-${index}`, { actor: ' ' }),
    );

    expect(repeatDrifters(records)).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* driftTrend                                                                 */
/* -------------------------------------------------------------------------- */

describe('driftTrend', () => {
  it('returns the scored verdicts of one work item in creation order', () => {
    const records = [
      verdictRecord('v3', { at: T(3), score: 0.8, action: 'BLOCK' }),
      verdictRecord('v1', { at: T(1), score: 0.2, action: 'ALLOW', preflight: true }),
      verdictRecord('v2', { at: T(2), score: 0.5 }),
      verdictRecord('other', { at: T(2), score: 0.9, workItemKey: 'PAY-2' }),
      approvalRecord('ar.v2.approval', { at: T(2, 30) }),
    ];

    const result = driftTrend(records, 'pay-1');

    expect(result.points.map((point) => point.verdictId)).toEqual(['v1', 'v2', 'v3']);
    expect(result.points.map((point) => point.driftScore)).toEqual([0.2, 0.5, 0.8]);
    expect(result.points[0]).toMatchObject({ action: 'ALLOW', preflight: true });
    expect(result.unscored).toBe(0);
  });

  it('counts an UNAVAILABLE score as unscored instead of plotting it', () => {
    const records = [
      verdictRecord('v1', { at: T(1), score: 0.3 }),
      verdictRecord('v2', { at: T(2), score: 'UNAVAILABLE' }),
    ];

    const result = driftTrend(records, 'PAY-1');

    expect(result.points).toHaveLength(1);
    expect(result.unscored).toBe(1);
  });

  it('is empty for an unknown or blank work item', () => {
    const records = [verdictRecord('v1')];

    expect(driftTrend(records, 'NOPE-1')).toEqual({ workItemKey: 'NOPE-1', points: [], unscored: 0 });
    expect(driftTrend(records, '  ').points).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Invariants                                                                 */
/* -------------------------------------------------------------------------- */

describe('insight invariants', () => {
  const mixed: DecisionRecord[] = [
    verdictRecord('v1', { at: T(0), actor: 'op-1', action: 'BLOCK' }),
    verdictRecord('v2', { at: T(1), actor: 'op-1', action: 'ASK', score: 0.45 }),
    verdictRecord('v3', { at: T(2), actor: 'op-2', action: 'ASK', score: 0.41 }),
    verdictRecord('v4', { at: T(3), actor: 'op-1', action: 'ASK', score: 0.55 }),
    verdictRecord('v5', { at: T(3), actor: 'op-2', action: 'ALLOW', score: 0.1 }),
    approvalRecord('ar.v1.approval', { approver: 'a', at: T(0, 20) }),
    approvalRecord('ar.v2.approval', { approver: 'a', at: T(4) }),
    approvalRecord('ar.v3.approval', { approver: 'a', at: T(5) }),
    approvalRecord('ar.v4.approval', { approver: 'b', at: T(6) }),
    approvalRecord('ar.v5.approval', { approver: 'c', at: T(7), outcome: 'REJECTED' }),
    approvalRecord('ar.v6.approval', { approver: 'a', at: T(8) }),
  ];

  const insightsOf = (records: readonly DecisionRecord[]) => ({
    rapid: rapidApprovals(records),
    concentration: approverConcentration(records),
    drifters: repeatDrifters(records, 1),
    trend: driftTrend(records, 'PAY-1'),
  });

  it('is identical for any ordering of the records', () => {
    const expected = insightsOf(mixed);

    for (const seed of [1, 2, 3, 7, 42]) {
      expect(insightsOf(shuffled(mixed, seed))).toEqual(expected);
    }
  });

  it('keeps rapid at or below approvals, and the flag consistent with its inputs', () => {
    const { rapid, concentration } = insightsOf(mixed);

    expect(rapid.rapid).toBeLessThanOrEqual(rapid.approvals);
    expect(concentration.flagged).toBe(
      concentration.approvals >= CONCENTRATION_MIN_APPROVALS &&
        concentration.topShare >= CONCENTRATION_MIN_SHARE,
    );
    expect(concentration.flagged).toBe(true); // 4 of 5 approvals are by one approver
  });

  it('does not mutate its input', () => {
    const copy = [...mixed];

    insightsOf(mixed);

    expect(mixed).toEqual(copy);
  });
});
