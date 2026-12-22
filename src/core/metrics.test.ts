/**
 * Unit tests for metrics aggregation (Req 19.1–19.4, 19.6).
 *
 * Two kinds of test live here. Worked examples pin the arithmetic of each figure on a fixture set
 * small enough to count by hand. Sanity checks state the invariants the dashboard depends on —
 * the partition of every dimension, order-independence, determinism, and zeroed output for an
 * empty scope — on that same fixture set. The universal form of the partition invariant over
 * arbitrary records is Property 22 (task 9.2).
 */

import { describe, expect, it } from 'vitest';

import {
  aggregateMetrics,
  median,
  partitionChecks,
  projectKeyOf,
  type DriftMetrics,
} from './metrics';
import type {
  ApprovalOutcomeRecord,
  DecisionRecord,
  DecisionRecordKind,
  Verdict,
  VerdictAction,
} from './types';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/** Nine instants a minute apart; `T(n)` is 10:0n on 2026-02-01. */
const T = (minute: number): string =>
  `2026-02-01T10:${String(minute).padStart(2, '0')}:00.000Z`;

const MINUTE_MS = 60_000;

const HASH = 'a'.repeat(64);

const BASE_VERDICT: Verdict = {
  id: 'v-base',
  action: 'ALLOW',
  driftScore: 0.12,
  componentScores: {
    scope: { value: 0.1 },
    criteria: { value: 0.2 },
    blast: { value: 0.05 },
  },
  matchedRules: [],
  reasonCodes: [],
  decidingRule: 'THRESHOLD',
  contractVersion: 3,
  contractHash: HASH,
  changeSetHash: HASH,
  configVersion: 7,
  authorshipType: 'HUMAN',
  preflight: false,
  coverageProvider: 'FORGE_LLM',
  coverageModel: 'claude-haiku-5-5',
  surface: 'PANEL',
  createdAt: T(0),
};

interface VerdictRecordSpec {
  readonly id: string;
  readonly workItemKey?: string;
  readonly at: string;
  readonly verdict?: Partial<Verdict>;
  /** The record-level denormalized preflight flag, when it should differ from the Verdict's. */
  readonly recordPreflight?: boolean;
}

const verdictRecord = (spec: VerdictRecordSpec): DecisionRecord => {
  const verdict: Verdict = {
    ...BASE_VERDICT,
    id: `v-${spec.id}`,
    createdAt: spec.at,
    ...spec.verdict,
  };

  const record: DecisionRecord = {
    id: spec.id,
    kind: 'VERDICT',
    verdict,
    preflight: spec.recordPreflight ?? verdict.preflight,
    writeBackState: 'DONE',
    actor: 'acc-human',
    createdAt: spec.at,
  };
  if (spec.workItemKey !== undefined) {
    return { ...record, workItemKey: spec.workItemKey };
  }
  return record;
};

const approvalRecord = (
  id: string,
  workItemKey: string | undefined,
  at: string,
  outcome: ApprovalOutcomeRecord['outcome'],
): DecisionRecord => {
  const record: DecisionRecord = {
    id,
    kind: 'APPROVAL_OUTCOME',
    approval: { approver: 'acc-approver', outcome, at },
    writeBackState: 'DONE',
    actor: 'acc-approver',
    createdAt: at,
  };
  return workItemKey === undefined ? record : { ...record, workItemKey };
};

const plainRecord = (
  id: string,
  kind: DecisionRecordKind,
  at: string,
  workItemKey?: string,
): DecisionRecord => {
  const record: DecisionRecord = {
    id,
    kind,
    writeBackState: 'DONE',
    actor: 'acc-admin',
    createdAt: at,
  };
  return workItemKey === undefined ? record : { ...record, workItemKey };
};

/**
 * Nine records spanning every dimension: three projects, five verdicts (two ALLOW, two ASK, one
 * BLOCK), a preflight ASK later cleared on the change, two approval outcomes, a config change,
 * and a rejected agent mutation.
 */
const MIXED: readonly DecisionRecord[] = [
  verdictRecord({ id: 'r1', workItemKey: 'IDG-1', at: T(0) }),
  verdictRecord({
    id: 'r2',
    workItemKey: 'IDG-2',
    at: T(1),
    verdict: { action: 'ASK', authorshipType: 'AGENT', reasonCodes: ['PARTIAL_CONTEXT'] },
  }),
  verdictRecord({
    id: 'r3',
    workItemKey: 'IDG-2',
    at: T(2),
    verdict: {
      action: 'BLOCK',
      authorshipType: 'AGENT',
      coverageProvider: 'DETERMINISTIC',
      reasonCodes: ['COVERAGE_DETERMINISTIC_FALLBACK', 'LLM_TIMEOUT'],
    },
  }),
  verdictRecord({
    id: 'r4',
    workItemKey: 'PAY-9',
    at: T(3),
    verdict: {
      action: 'ASK',
      authorshipType: 'MIXED',
      preflight: true,
      surface: 'MCP',
      driftScore: 'UNAVAILABLE',
      coverageProvider: 'EXCLUDED',
      reasonCodes: ['SCORE_UNAVAILABLE'],
    },
  }),
  verdictRecord({ id: 'r5', workItemKey: 'PAY-9', at: T(4) }),
  approvalRecord('r6', 'IDG-2', T(5), 'APPROVED'),
  approvalRecord('r7', 'IDG-2', T(6), 'REJECTED'),
  plainRecord('r8', 'CONFIG_CHANGE', T(7)),
  plainRecord('r9', 'AGENT_MUTATION_REJECTED', T(8), 'IDG-3'),
];

/** A deterministic reordering: reversed, then rotated by three. */
const shuffled = <T>(items: readonly T[]): T[] => {
  const reversed = [...items].reverse();
  return [...reversed.slice(3), ...reversed.slice(0, 3)];
};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

describe('projectKeyOf', () => {
  it('takes everything before the last separator', () => {
    expect(projectKeyOf('IDG-42')).toBe('IDG');
    expect(projectKeyOf('  PAY-7 ')).toBe('PAY');
    expect(projectKeyOf('MULTI-PART-13')).toBe('MULTI-PART');
  });

  it('returns null for a key that cannot be attributed to a project', () => {
    expect(projectKeyOf(undefined)).toBeNull();
    expect(projectKeyOf('')).toBeNull();
    expect(projectKeyOf('   ')).toBeNull();
    expect(projectKeyOf('NOSEPARATOR')).toBeNull();
    expect(projectKeyOf('-7')).toBeNull();
  });
});

describe('median', () => {
  it('returns null for an empty sample', () => {
    expect(median([])).toBeNull();
  });

  it('returns the middle value for an odd sample and the mean of the middle two for an even one', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  it('does not depend on input order', () => {
    expect(median([9, 2, 7, 4])).toBe(median([4, 7, 2, 9]));
  });
});

/* -------------------------------------------------------------------------- */
/* Empty input                                                                */
/* -------------------------------------------------------------------------- */

describe('aggregateMetrics with no records', () => {
  const metrics = aggregateMetrics([]);

  it('zeroes every total', () => {
    expect(metrics.totals).toEqual({
      inputRecords: 0,
      scopedRecords: 0,
      outOfScopeRecords: 0,
      verdicts: 0,
      verdictRecordsMissingPayload: 0,
      approvalOutcomes: 0,
      approvalRecordsMissingPayload: 0,
    });
  });

  it('zeroes every bucket and rate of every dimension', () => {
    for (const { dimension, partition } of partitionChecks(metrics)) {
      expect(partition.total, dimension).toBe(0);
      for (const key of partition.keys) {
        expect(partition.counts[key], `${dimension}.${key}`).toBe(0);
        expect(partition.rates[key], `${dimension}.${key}`).toBe(0);
      }
    }
    expect(metrics.decidingRules.keys).toEqual([]);
  });

  it('zeroes the derived rates rather than producing NaN', () => {
    expect(metrics.rates).toEqual({
      driftRate: 0,
      allowRate: 0,
      askRate: 0,
      blockRate: 0,
      partialContextShare: 0,
      scoreUnavailableShare: 0,
    });
    expect(Object.values(metrics.rates).every(Number.isFinite)).toBe(true);
    expect(metrics.overrides).toEqual({
      approved: 0,
      rejected: 0,
      flaggedVerdicts: 0,
      rate: 0,
    });
    expect(metrics.approvalLatency).toEqual({
      medianMs: null,
      sampleCount: 0,
      unpairedOutcomes: 0,
    });
    expect(metrics.driftCaughtBeforeReview).toEqual({ preflightVerdicts: 0, workItems: 0 });
  });

  it('zeroes every reason code and budget counter', () => {
    expect(Object.values(metrics.reasonCodes).every((count) => count === 0)).toBe(true);
    expect(Object.values(metrics.budget).every((count) => count === 0)).toBe(true);
  });

  it('zeroes the authorship split for every bucket (Req 19.2)', () => {
    for (const bucket of metrics.authorship.keys) {
      expect(metrics.authorshipSplit[bucket]).toEqual({
        verdicts: 0,
        drifted: 0,
        blocked: 0,
        driftRate: 0,
        blockRate: 0,
      });
    }
  });
});

/* -------------------------------------------------------------------------- */
/* The partition invariant                                                    */
/* -------------------------------------------------------------------------- */

/** The invariant Req 19.6 states, applied to every dimension (see `partitionChecks`). */
const expectPartitions = (metrics: DriftMetrics, label: string): void => {
  for (const { dimension, partition, expectedTotal } of partitionChecks(metrics)) {
    const summed = partition.keys.reduce((sum, key) => sum + (partition.counts[key] ?? 0), 0);

    expect(summed, `${label}/${dimension} buckets sum`).toBe(expectedTotal);
    expect(partition.total, `${label}/${dimension} reported total`).toBe(expectedTotal);
    expect(new Set(partition.keys).size, `${label}/${dimension} distinct keys`).toBe(
      partition.keys.length,
    );

    const ratesSum = partition.keys.reduce((sum, key) => sum + (partition.rates[key] ?? 0), 0);
    expect(ratesSum, `${label}/${dimension} rates sum`).toBeCloseTo(expectedTotal === 0 ? 0 : 1, 12);
  }
};

describe('aggregateMetrics partitions its input (Req 19.6)', () => {
  it('accounts for every record and every verdict on each dimension', () => {
    expectPartitions(aggregateMetrics(MIXED), 'mixed');
  });

  it('holds under a project scope, a window, and an empty scope', () => {
    expectPartitions(aggregateMetrics(MIXED, { projectKey: 'IDG' }), 'project');
    expectPartitions(
      aggregateMetrics(MIXED, { fromInstant: T(2), toInstant: T(5) }),
      'window',
    );
    expectPartitions(aggregateMetrics(MIXED, { projectKey: 'NOPE' }), 'empty-scope');
  });

  it('holds for malformed records, counting them in an UNKNOWN or missing-payload bucket', () => {
    const malformed: DecisionRecord[] = [
      // A corrupt enum value on an otherwise well-formed verdict.
      verdictRecord({
        id: 'm1',
        workItemKey: 'IDG-1',
        at: T(0),
        verdict: { action: 'MAYBE' as unknown as VerdictAction },
      }),
      // A VERDICT record whose payload did not survive.
      { ...plainRecord('m2', 'VERDICT', T(1), 'IDG-1') },
      // An APPROVAL_OUTCOME record whose payload did not survive.
      { ...plainRecord('m3', 'APPROVAL_OUTCOME', T(2), 'IDG-1') },
      // A kind this version of the app does not know.
      { ...plainRecord('m4', 'SOMETHING_NEW' as unknown as DecisionRecordKind, T(3), 'IDG-1') },
      // An unparseable instant, which cannot be placed in a window.
      verdictRecord({ id: 'm5', workItemKey: 'IDG-1', at: 'not-an-instant' }),
    ];

    const metrics = aggregateMetrics(malformed);
    expectPartitions(metrics, 'malformed');

    expect(metrics.totals.inputRecords).toBe(5);
    expect(metrics.totals.scopedRecords).toBe(5);
    expect(metrics.totals.verdicts).toBe(2);
    expect(metrics.totals.verdictRecordsMissingPayload).toBe(1);
    expect(metrics.totals.approvalRecordsMissingPayload).toBe(1);
    expect(metrics.verdictActions.counts.UNKNOWN).toBe(1);
    expect(metrics.recordKinds.counts.UNKNOWN).toBe(1);

    // With a window, the record whose instant cannot be read falls out of scope.
    const windowed = aggregateMetrics(malformed, { fromInstant: T(0), toInstant: T(9) });
    expectPartitions(windowed, 'malformed-window');
    expect(windowed.totals.outOfScopeRecords).toBe(1);
    expect(windowed.totals.scopedRecords).toBe(4);
  });
});

/* -------------------------------------------------------------------------- */
/* Order-independence and determinism                                         */
/* -------------------------------------------------------------------------- */

describe('aggregateMetrics is deterministic and order-independent (Req 8.5)', () => {
  it('returns the same figures for the same input', () => {
    expect(aggregateMetrics(MIXED)).toEqual(aggregateMetrics(MIXED));
  });

  it('returns the same figures for a reordered input', () => {
    expect(aggregateMetrics(shuffled(MIXED))).toEqual(aggregateMetrics(MIXED));
  });

  it('keeps order-independence under a scope', () => {
    const scope = { projectKey: 'IDG', fromInstant: T(0), toInstant: T(9) };

    expect(aggregateMetrics(shuffled(MIXED), scope)).toEqual(aggregateMetrics(MIXED, scope));
  });

  it('renders dimension keys in a stable order', () => {
    const first = aggregateMetrics(MIXED);
    const second = aggregateMetrics(shuffled(MIXED));

    expect(second.verdictActions.keys).toEqual(first.verdictActions.keys);
    expect(second.decidingRules.keys).toEqual(first.decidingRules.keys);
  });
});

/* -------------------------------------------------------------------------- */
/* Rates and splits                                                           */
/* -------------------------------------------------------------------------- */

describe('aggregateMetrics headline figures (Req 19.1, 19.4)', () => {
  const metrics = aggregateMetrics(MIXED);

  it('counts the populations it reports on', () => {
    expect(metrics.totals.inputRecords).toBe(9);
    expect(metrics.totals.scopedRecords).toBe(9);
    expect(metrics.totals.verdicts).toBe(5);
    expect(metrics.totals.approvalOutcomes).toBe(2);
  });

  it('computes the ALLOW/ASK/BLOCK mix and the drift rate', () => {
    expect(metrics.verdictActions.counts).toEqual({ ALLOW: 2, ASK: 2, BLOCK: 1, UNKNOWN: 0 });
    expect(metrics.rates.allowRate).toBeCloseTo(2 / 5, 12);
    expect(metrics.rates.askRate).toBeCloseTo(2 / 5, 12);
    expect(metrics.rates.blockRate).toBeCloseTo(1 / 5, 12);
    expect(metrics.rates.driftRate).toBeCloseTo(3 / 5, 12);
  });

  it('computes the partial-context share and score availability', () => {
    expect(metrics.contextCompleteness.counts).toEqual({ PARTIAL: 1, COMPLETE: 4 });
    expect(metrics.rates.partialContextShare).toBeCloseTo(1 / 5, 12);
    expect(metrics.scoreAvailability.counts).toEqual({ SCORED: 4, UNAVAILABLE: 1 });
    expect(metrics.rates.scoreUnavailableShare).toBeCloseTo(1 / 5, 12);
  });

  it('computes the coverage-provider mix and the surface mix', () => {
    expect(metrics.coverageProviders.counts).toEqual({
      FORGE_LLM: 3,
      DETERMINISTIC: 1,
      STUB: 0,
      EXCLUDED: 1,
      UNKNOWN: 0,
    });
    expect(metrics.surfaces.counts).toEqual({
      PANEL: 4,
      ACTION: 0,
      MCP: 1,
      ASYNC: 0,
      UNKNOWN: 0,
    });
  });

  it('splits drift and BLOCK rates by authorship (Req 19.2)', () => {
    expect(metrics.authorship.counts).toEqual({ HUMAN: 2, AGENT: 2, MIXED: 1, UNKNOWN: 0 });
    expect(metrics.authorshipSplit.HUMAN).toEqual({
      verdicts: 2,
      drifted: 0,
      blocked: 0,
      driftRate: 0,
      blockRate: 0,
    });
    expect(metrics.authorshipSplit.AGENT).toEqual({
      verdicts: 2,
      drifted: 2,
      blocked: 1,
      driftRate: 1,
      blockRate: 0.5,
    });
    expect(metrics.authorshipSplit.MIXED).toEqual({
      verdicts: 1,
      drifted: 1,
      blocked: 0,
      driftRate: 1,
      blockRate: 0,
    });
  });

  it('counts each reason code once per verdict, as a multiset rather than a partition', () => {
    const repeated = verdictRecord({
      id: 'dup',
      workItemKey: 'IDG-4',
      at: T(0),
      verdict: {
        action: 'BLOCK',
        reasonCodes: ['LLM_BUDGET_EXHAUSTED', 'LLM_BUDGET_EXHAUSTED', 'PARTIAL_CONTEXT'],
      },
    });

    const metricsWithDuplicate = aggregateMetrics([repeated]);

    expect(metricsWithDuplicate.reasonCodes.LLM_BUDGET_EXHAUSTED).toBe(1);
    expect(metricsWithDuplicate.reasonCodes.PARTIAL_CONTEXT).toBe(1);
    expect(metricsWithDuplicate.budget.llmBudgetExhausted).toBe(1);
  });

  it('surfaces the budget and fallback counters the dashboard calls out (Req 6.5)', () => {
    expect(metrics.budget).toEqual({
      llmBudgetExhausted: 0,
      llmDailyCap: 0,
      coverageDeterministicFallback: 1,
      llmTimeout: 1,
      llmInvalidResponse: 0,
      decisionTimeout: 0,
      engineError: 0,
    });
  });

  it('breaks verdicts down by the chain step that decided them', () => {
    expect(metrics.decidingRules.counts).toEqual({ THRESHOLD: 5 });
    expect(metrics.decidingRules.total).toBe(5);
  });

  it('sanitizes deciding-rule labels before they become output keys (Req 22.4)', () => {
    const tampered = aggregateMetrics([
      verdictRecord({
        id: 'tampered',
        workItemKey: 'IDG-5',
        at: T(0),
        verdict: { decidingRule: 'POLICY_DENY token=abcdefghijklmnop' },
      }),
    ]);

    const [key] = tampered.decidingRules.keys;
    expect(key).toBeDefined();
    expect(key).not.toContain('abcdefghijklmnop');
    expect(key).toContain('[REDACTED:API_KEY]');
    expect(tampered.decidingRules.total).toBe(1);
  });

  it('falls back to the UNKNOWN label for a verdict with no deciding rule', () => {
    const unlabelled = aggregateMetrics([
      verdictRecord({
        id: 'unlabelled',
        workItemKey: 'IDG-6',
        at: T(0),
        verdict: { decidingRule: '   ' },
      }),
    ]);

    expect(unlabelled.decidingRules.counts).toEqual({ UNKNOWN: 1 });
  });
});

/* -------------------------------------------------------------------------- */
/* Approvals                                                                  */
/* -------------------------------------------------------------------------- */

describe('aggregateMetrics approval figures (Req 19.1)', () => {
  const metrics = aggregateMetrics(MIXED);

  it('medians the interval from the latest flagged verdict to each approval decision', () => {
    // Both outcomes pair with the BLOCK at T(2): T(5) - T(2) = 3 min, T(6) - T(2) = 4 min.
    expect(metrics.approvalLatency.sampleCount).toBe(2);
    expect(metrics.approvalLatency.medianMs).toBe(3.5 * MINUTE_MS);
    expect(metrics.approvalLatency.unpairedOutcomes).toBe(0);
  });

  it('reports the override rate against the flagged verdicts in scope', () => {
    expect(metrics.overrides).toEqual({
      approved: 1,
      rejected: 1,
      flaggedVerdicts: 3,
      rate: 1 / 3,
    });
  });

  it('counts an outcome with no pairable verdict as unpaired rather than as zero latency', () => {
    const orphaned = aggregateMetrics([
      // No work item key at all.
      approvalRecord('o1', undefined, T(3), 'APPROVED'),
      // A work item whose only verdict was ALLOW, so nothing was ever flagged.
      verdictRecord({ id: 'o2', workItemKey: 'IDG-7', at: T(1) }),
      approvalRecord('o3', 'IDG-7', T(4), 'REJECTED'),
      // A flagged verdict that comes *after* the approval, so it cannot be its cause.
      verdictRecord({ id: 'o4', workItemKey: 'IDG-8', at: T(6), verdict: { action: 'BLOCK' } }),
      approvalRecord('o5', 'IDG-8', T(5), 'APPROVED'),
    ]);

    expect(orphaned.approvalLatency).toEqual({
      medianMs: null,
      sampleCount: 0,
      unpairedOutcomes: 3,
    });
    expect(orphaned.approvalOutcomes.counts).toEqual({ APPROVED: 2, REJECTED: 1, UNKNOWN: 0 });
  });

  it('uses the approver instant, not the record instant, as the decision time', () => {
    const records: DecisionRecord[] = [
      verdictRecord({ id: 'a1', workItemKey: 'IDG-9', at: T(1), verdict: { action: 'ASK' } }),
      {
        ...approvalRecord('a2', 'IDG-9', T(8), 'APPROVED'),
        // Written back later than the approver decided.
        approval: { approver: 'acc-approver', outcome: 'APPROVED', at: T(3) },
      },
    ];

    expect(aggregateMetrics(records).approvalLatency.medianMs).toBe(2 * MINUTE_MS);
  });
});

/* -------------------------------------------------------------------------- */
/* Drift caught before review                                                 */
/* -------------------------------------------------------------------------- */

describe('aggregateMetrics drift caught before review (Req 19.3)', () => {
  it('counts a flagged preflight verdict that a later change-time verdict cleared', () => {
    const metrics = aggregateMetrics(MIXED);

    expect(metrics.driftCaughtBeforeReview).toEqual({ preflightVerdicts: 1, workItems: 1 });
    expect(metrics.phases.counts).toEqual({ PREFLIGHT: 1, POST_CHANGE: 4 });
  });

  it('does not count a preflight verdict whose change-time verdict is not later', () => {
    const notLater = aggregateMetrics([
      verdictRecord({
        id: 'p1',
        workItemKey: 'IDG-10',
        at: T(4),
        verdict: { action: 'BLOCK', preflight: true },
      }),
      // The ALLOW predates the preflight verdict, so nothing was corrected in between.
      verdictRecord({ id: 'p2', workItemKey: 'IDG-10', at: T(2) }),
    ]);

    expect(notLater.driftCaughtBeforeReview).toEqual({ preflightVerdicts: 0, workItems: 0 });
  });

  it('does not count a preflight verdict cleared only by another preflight verdict', () => {
    const preflightOnly = aggregateMetrics([
      verdictRecord({
        id: 'p3',
        workItemKey: 'IDG-11',
        at: T(1),
        verdict: { action: 'ASK', preflight: true },
      }),
      verdictRecord({
        id: 'p4',
        workItemKey: 'IDG-11',
        at: T(2),
        verdict: { action: 'ALLOW', preflight: true },
      }),
    ]);

    expect(preflightOnly.driftCaughtBeforeReview).toEqual({ preflightVerdicts: 0, workItems: 0 });
  });

  it('does not link work items to each other', () => {
    const separate = aggregateMetrics([
      verdictRecord({
        id: 'p5',
        workItemKey: 'IDG-12',
        at: T(1),
        verdict: { action: 'ASK', preflight: true },
      }),
      verdictRecord({ id: 'p6', workItemKey: 'IDG-13', at: T(2) }),
    ]);

    expect(separate.driftCaughtBeforeReview).toEqual({ preflightVerdicts: 0, workItems: 0 });
  });

  it('treats the record-level preflight flag as authoritative when it is the only one set', () => {
    const denormalized = aggregateMetrics([
      verdictRecord({
        id: 'p7',
        workItemKey: 'IDG-14',
        at: T(1),
        verdict: { action: 'ASK', preflight: false },
        recordPreflight: true,
      }),
      verdictRecord({ id: 'p8', workItemKey: 'IDG-14', at: T(2) }),
    ]);

    expect(denormalized.phases.counts).toEqual({ PREFLIGHT: 1, POST_CHANGE: 1 });
    expect(denormalized.driftCaughtBeforeReview).toEqual({ preflightVerdicts: 1, workItems: 1 });
  });
});

/* -------------------------------------------------------------------------- */
/* Scope                                                                      */
/* -------------------------------------------------------------------------- */

describe('aggregateMetrics scoping (Req 19.1)', () => {
  it('keeps only the records of the requested project', () => {
    const metrics = aggregateMetrics(MIXED, { projectKey: 'IDG' });

    // IDG-1, IDG-2 ×2, the two IDG-2 approvals, and the IDG-3 mutation rejection.
    expect(metrics.totals.scopedRecords).toBe(6);
    expect(metrics.totals.outOfScopeRecords).toBe(3);
    expect(metrics.totals.verdicts).toBe(3);
    expect(metrics.verdictActions.counts).toEqual({ ALLOW: 1, ASK: 1, BLOCK: 1, UNKNOWN: 0 });
    expect(metrics.driftCaughtBeforeReview.preflightVerdicts).toBe(0);
  });

  it('matches the project key case-insensitively', () => {
    // The scope is echoed verbatim, so only the figures are compared.
    const { scope: _lower, ...lowerCase } = aggregateMetrics(MIXED, { projectKey: 'idg' });
    const { scope: _upper, ...upperCase } = aggregateMetrics(MIXED, { projectKey: 'IDG' });

    expect(lowerCase).toEqual(upperCase);
  });

  it('excludes records that cannot be attributed to a project', () => {
    const metrics = aggregateMetrics(
      [plainRecord('c1', 'CONFIG_CHANGE', T(0)), verdictRecord({ id: 'c2', at: T(1) })],
      { projectKey: 'IDG' },
    );

    expect(metrics.totals.scopedRecords).toBe(0);
    expect(metrics.totals.outOfScopeRecords).toBe(2);
  });

  it('treats the window as from-inclusive and to-exclusive', () => {
    const metrics = aggregateMetrics(MIXED, { fromInstant: T(2), toInstant: T(5) });

    // T(2), T(3), T(4) in; T(5) excluded by the upper bound.
    expect(metrics.totals.scopedRecords).toBe(3);
    expect(metrics.totals.verdicts).toBe(3);
    expect(metrics.totals.approvalOutcomes).toBe(0);
  });

  it('accepts an open-ended window on either side', () => {
    expect(aggregateMetrics(MIXED, { fromInstant: T(7) }).totals.scopedRecords).toBe(2);
    expect(aggregateMetrics(MIXED, { toInstant: T(1) }).totals.scopedRecords).toBe(1);
  });

  it('echoes the scope it was given', () => {
    const scope = { projectKey: 'IDG', fromInstant: T(1), toInstant: T(8) };

    expect(aggregateMetrics(MIXED, scope).scope).toEqual(scope);
  });

  it('rejects a window bound that is not an instant rather than widening the window', () => {
    expect(() => aggregateMetrics(MIXED, { fromInstant: 'last tuesday' })).toThrow(TypeError);
    expect(() => aggregateMetrics(MIXED, { toInstant: '' })).toThrow(/toInstant/);
  });
});
