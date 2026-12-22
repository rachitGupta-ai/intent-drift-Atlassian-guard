/**
 * The harness's arithmetic (Req 20.2).
 *
 * Small, pointed cases rather than a replay: the replay is what `harness.test.ts` covers, and a
 * metric that is only ever exercised through 114 real cases is a metric whose boundaries nobody
 * has looked at. The boundaries here are the ones an ablation can actually reach — a run that
 * flags nothing, a run that flags everything, a slice with no cases — plus the two readings that
 * are easy to get subtly wrong: ASK and BLOCK collapsing into one positive prediction, and
 * `expectedReasonCodes` being a subset rather than an equality.
 */

import { describe, expect, it } from 'vitest';

import {
  actionAgreement,
  byCategory,
  byCondition,
  classify,
  confusionMatrix,
  flagged,
  reasonCodeAgreement,
  type Prediction,
} from './metrics';
import { CASE_CONDITIONS, DRIFT_CATEGORIES } from './dataset/types';

/** A prediction, with only the fields a test cares about spelled out. */
const prediction = (over: Partial<Prediction> = {}): Prediction => ({
  caseId: 'c-1',
  label: 'DRIFTED',
  driftCategory: 'SCOPE_CREEP',
  conditions: [],
  expectedAction: 'ASK',
  action: 'ASK',
  ...over,
});

describe('flagged', () => {
  it('reads ASK and BLOCK as attention asked for, and ALLOW as not', () => {
    expect(flagged('ALLOW')).toBe(false);
    expect(flagged('ASK')).toBe(true);
    expect(flagged('BLOCK')).toBe(true);
  });
});

describe('confusionMatrix', () => {
  it('counts the four cells against the DRIFTED positive class', () => {
    const matrix = confusionMatrix([
      prediction({ caseId: 'tp-ask', label: 'DRIFTED', action: 'ASK' }),
      prediction({ caseId: 'tp-block', label: 'DRIFTED', action: 'BLOCK' }),
      prediction({ caseId: 'fn', label: 'DRIFTED', action: 'ALLOW' }),
      prediction({ caseId: 'fp', label: 'ALIGNED', driftCategory: 'ALIGNED', action: 'ASK' }),
      prediction({ caseId: 'tn', label: 'ALIGNED', driftCategory: 'ALIGNED', action: 'ALLOW' }),
    ]);

    expect(matrix).toEqual({
      truePositives: 2,
      falsePositives: 1,
      falseNegatives: 1,
      trueNegatives: 1,
    });
  });

  it('does not distinguish ASK from BLOCK: both are one positive prediction', () => {
    const asked = confusionMatrix([prediction({ action: 'ASK' })]);
    const blocked = confusionMatrix([prediction({ action: 'BLOCK' })]);

    expect(asked).toEqual(blocked);
  });
});

describe('classify', () => {
  it('computes precision, recall, F1, and FPR over a mixed run', () => {
    const metrics = classify([
      prediction({ label: 'DRIFTED', action: 'ASK' }),
      prediction({ label: 'DRIFTED', action: 'ASK' }),
      prediction({ label: 'DRIFTED', action: 'ALLOW' }),
      prediction({ label: 'ALIGNED', driftCategory: 'ALIGNED', action: 'ASK' }),
      prediction({ label: 'ALIGNED', driftCategory: 'ALIGNED', action: 'ALLOW' }),
      prediction({ label: 'ALIGNED', driftCategory: 'ALIGNED', action: 'ALLOW' }),
    ]);

    expect(metrics.cases).toBe(6);
    // 2 of 3 flagged cases were drift; 2 of 3 drifted cases were flagged.
    expect(metrics.precision).toBeCloseTo(2 / 3, 12);
    expect(metrics.recall).toBeCloseTo(2 / 3, 12);
    expect(metrics.f1).toBeCloseTo(2 / 3, 12);
    // 1 of 3 aligned changes was interrupted.
    expect(metrics.falsePositiveRate).toBeCloseTo(1 / 3, 12);
  });

  it('reports a perfect run as 1 on the three rates and 0 on the false-positive rate', () => {
    const metrics = classify([
      prediction({ label: 'DRIFTED', action: 'BLOCK' }),
      prediction({ label: 'ALIGNED', driftCategory: 'ALIGNED', action: 'ALLOW' }),
    ]);

    expect(metrics.precision).toBe(1);
    expect(metrics.recall).toBe(1);
    expect(metrics.f1).toBe(1);
    expect(metrics.falsePositiveRate).toBe(0);
  });

  it('reports 0 rather than NaN for a run that flagged nothing', () => {
    // The shape an over-aggressive ablation can produce; `0/0` has no honest value, and the
    // counts alongside keep a measured 0 distinguishable from an empty denominator.
    const metrics = classify([
      prediction({ label: 'DRIFTED', action: 'ALLOW' }),
      prediction({ label: 'ALIGNED', driftCategory: 'ALIGNED', action: 'ALLOW' }),
    ]);

    expect(metrics.precision).toBe(0);
    expect(metrics.f1).toBe(0);
    expect(metrics.falsePositiveRate).toBe(0);
    expect(metrics.truePositives + metrics.falsePositives).toBe(0);
    expect(metrics.recall).toBe(0);
  });

  it('reports 0 for an empty run instead of throwing', () => {
    const metrics = classify([]);

    expect(metrics.cases).toBe(0);
    expect(metrics.precision).toBe(0);
    expect(metrics.recall).toBe(0);
    expect(metrics.f1).toBe(0);
    expect(metrics.falsePositiveRate).toBe(0);
  });
});

describe('actionAgreement', () => {
  it('is stricter than the classification: the right class can still be the wrong action', () => {
    const metrics = actionAgreement([
      prediction({ caseId: 'severity', expectedAction: 'BLOCK', action: 'ASK' }),
      prediction({ caseId: 'exact', expectedAction: 'ASK', action: 'ASK' }),
    ]);

    expect(metrics.agreed).toBe(1);
    expect(metrics.rate).toBe(0.5);
    expect(metrics.disagreements).toEqual([
      { caseId: 'severity', driftCategory: 'SCOPE_CREEP', expected: 'BLOCK', actual: 'ASK' },
    ]);
  });

  it('reports disagreements in the order the cases were scored', () => {
    const metrics = actionAgreement([
      prediction({ caseId: 'b', expectedAction: 'ASK', action: 'ALLOW' }),
      prediction({ caseId: 'a', expectedAction: 'ASK', action: 'ALLOW' }),
    ]);

    expect(metrics.disagreements.map((one) => one.caseId)).toEqual(['b', 'a']);
  });
});

describe('reasonCodeAgreement', () => {
  it('checks containment, so extra codes on the Verdict are not a shortfall', () => {
    const metrics = reasonCodeAgreement([
      {
        caseId: 'c-1',
        expectedReasonCodes: ['PARTIAL_CONTEXT'],
        reasonCodes: ['PARTIAL_CONTEXT', 'PREFLIGHT', 'BLAST_RADIUS_UNAVAILABLE'],
      },
    ]);

    expect(metrics).toEqual({ cases: 1, satisfied: 1, rate: 1, shortfalls: [] });
  });

  it('names every required code a Verdict did not carry', () => {
    const metrics = reasonCodeAgreement([
      {
        caseId: 'c-1',
        expectedReasonCodes: ['POLICY_DENY', 'PROTECTED_AREA'],
        reasonCodes: ['POLICY_DENY'],
      },
    ]);

    expect(metrics.satisfied).toBe(0);
    expect(metrics.shortfalls).toEqual([{ caseId: 'c-1', missing: ['PROTECTED_AREA'] }]);
  });

  it('excludes cases that require nothing rather than counting them as passes', () => {
    const metrics = reasonCodeAgreement([
      { caseId: 'silent', expectedReasonCodes: [], reasonCodes: [] },
      { caseId: 'claims', expectedReasonCodes: ['PREFLIGHT'], reasonCodes: ['PREFLIGHT'] },
    ]);

    expect(metrics.cases).toBe(1);
    expect(metrics.rate).toBe(1);
  });

  it('reports 0 when no case made a claim', () => {
    expect(reasonCodeAgreement([{ caseId: 'x', expectedReasonCodes: [], reasonCodes: [] }])).toEqual(
      { cases: 0, satisfied: 0, rate: 0, shortfalls: [] },
    );
  });
});

describe('slices', () => {
  it('emits every drift category in declared order, including the empty ones', () => {
    const slices = byCategory([prediction({ driftCategory: 'CROSS_TEAM', action: 'ASK' })]);

    expect(slices.map((one) => one.key)).toEqual([...DRIFT_CATEGORIES]);

    const crossTeam = slices.find((one) => one.key === 'CROSS_TEAM');
    const aligned = slices.find((one) => one.key === 'ALIGNED');

    expect(crossTeam).toEqual({ key: 'CROSS_TEAM', cases: 1, flagged: 1, flaggedRate: 1 });
    // An empty slice reports 0 rather than being dropped, so two runs compare row by row.
    expect(aligned).toEqual({ key: 'ALIGNED', cases: 0, flagged: 0, flaggedRate: 0 });
  });

  it('emits every condition in declared order, counting a case under each it carries', () => {
    const slices = byCondition([
      prediction({ conditions: ['PREFLIGHT', 'AGENT_RISK_MARKERS'], action: 'ASK' }),
    ]);

    expect(slices.map((one) => one.key)).toEqual([...CASE_CONDITIONS]);
    expect(slices.filter((one) => one.cases > 0).map((one) => one.key).sort()).toEqual([
      'AGENT_RISK_MARKERS',
      'PREFLIGHT',
    ]);
  });
});
