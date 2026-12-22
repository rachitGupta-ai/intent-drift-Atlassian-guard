/**
 * Unit tests for Verdict replay (Req 18.2, 18.5).
 *
 * Every scenario is built by running the *real* pipeline — `computeDriftScore` then `decide` — and
 * wrapping the result in a Decision_Record, so the records under replay are the records the app
 * would actually store rather than hand-written fixtures that happen to satisfy the replay. The
 * round-trip tests then assert the auditability guarantee: the same action, the same Drift_Score,
 * the same deciding rule, with no field left over.
 *
 * The honest-failure tests are the other half. A record edited after the fact, a supplied contract
 * that does not hash to its own content, a configuration version the caller cannot produce, and a
 * score an unrecoverable Authorship_Risk uplift could account for each have to come back as what
 * they are — and none of them may read as ALLOW.
 *
 * The universal form of the round-trip invariant over arbitrary records is Property 21 (task 9.4).
 */

import { describe, expect, it } from 'vitest';

import { normalize } from './changeSet';
import { defaultConfiguration } from './config';
import { serializeContract, withContentHash } from './contractHash';
import { DECIDING_RULES, decide, type DecisionInput } from './decisionEngine';
import type { PolicyMatch } from './policy';
import { computeDriftScore } from './scoring/driftScorer';
import {
  COMPLETENESS_CATEGORIES,
  EXCLUDED,
  type ChangeSet,
  type ComponentKey,
  type ComponentResult,
  type ContextCompleteness,
  type DecisionRecord,
  type DriftConfiguration,
  type IntentContract,
  type Verdict,
} from './types';
import {
  REPLAY_FIELDS,
  REPLAY_REASONS,
  REPLAY_REASON_STATUS,
  isReproduced,
  rebuildComponentScores,
  replayDecision,
  replayDecisions,
  type ReplayResult,
} from './replay';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const AT = '2026-02-01T10:00:00.000Z';

const completeness = (partial: boolean): ContextCompleteness => ({
  categories: Object.fromEntries(
    COMPLETENESS_CATEGORIES.map((category) => [
      category,
      partial
        ? { state: 'POSSIBLY_OMITTED' as const, reason: 'TRANSIENT_ERROR' as const }
        : { state: 'RETRIEVED' as const, reason: null },
    ]),
  ) as ContextCompleteness['categories'],
  partial,
});

const contractOf = (over: Partial<IntentContract> = {}): IntentContract =>
  withContentHash({
    workItemKey: 'IDG-1',
    version: 4,
    contentHash: '',
    status: 'OK',
    intentSources: [],
    acceptanceCriteria: [],
    declaredAreas: [{ kind: 'PATH_GLOB', value: 'src/app/**', sourceRef: 'jira:IDG-1' }],
    dependencies: [],
    goals: [],
    priorDecisionRecordIds: [],
    contextCompleteness: completeness(false),
    assembledAt: AT,
    ...over,
  });

const changeSetOf = (over: Partial<ChangeSet> = {}): ChangeSet =>
  normalize({
    workItemKey: 'IDG-1',
    changedPaths: ['src/app/service.ts'],
    diffSummary: 'tidy the service',
    commitMessages: ['chore: tidy the service'],
    authorshipType: 'HUMAN',
    agentOperator: null,
    source: 'PULL_REQUEST',
    ...over,
  });

/** Coverage `detail` in the shape the real Criteria_Coverage component emits. */
const coverageDetail = (fallback = false): Record<string, unknown> => ({
  coverageProvider: fallback ? 'DETERMINISTIC' : 'FORGE_LLM',
  coverageFallbackApplied: fallback,
  ...(fallback ? {} : { coverageModel: 'claude-haiku-5-5' }),
});

const componentsOf = (
  over: Partial<Record<ComponentKey, ComponentResult>> = {},
): Record<ComponentKey, ComponentResult> => ({
  scope: { value: 0.2 },
  criteria: { value: 0.5, detail: coverageDetail() },
  blast: { value: 0.1 },
  ...over,
});

interface Scenario {
  readonly cfg: DriftConfiguration;
  readonly contract: IntentContract;
  readonly changeSet: ChangeSet;
  readonly verdict: Verdict;
  readonly record: DecisionRecord;
}

/** Runs the real scorer and decision chain, then stores the result as a Decision_Record. */
const scenario = (opts: {
  cfg?: DriftConfiguration;
  contract?: IntentContract;
  changeSet?: ChangeSet;
  components?: Partial<Record<ComponentKey, ComponentResult>>;
  decision?: Partial<DecisionInput>;
} = {}): Scenario => {
  const cfg = opts.cfg ?? defaultConfiguration();
  const contract = opts.contract ?? contractOf();
  const changeSet = opts.changeSet ?? changeSetOf();
  const components = componentsOf(opts.components);
  const score = computeDriftScore(components, changeSet, cfg);

  const verdict = decide({
    contract,
    changeSet,
    cfg,
    scoreResult: { ...score, components },
    calibrationMode: false,
    verdictId: 'v-1',
    createdAt: AT,
    surface: 'PANEL',
    ...opts.decision,
  });

  return {
    cfg,
    contract,
    changeSet,
    verdict,
    record: {
      id: 'rec-1',
      kind: 'VERDICT',
      ...(changeSet.workItemKey === undefined ? {} : { workItemKey: changeSet.workItemKey }),
      verdict,
      preflight: verdict.preflight,
      writeBackState: 'DONE',
      actor: 'acct-author',
      createdAt: AT,
    },
  };
};

/** The three fields the auditability guarantee names (Req 18.5). */
const audited = (verdict: Verdict | undefined): unknown => ({
  action: verdict?.action,
  driftScore: verdict?.driftScore,
  decidingRule: verdict?.decidingRule,
});

const policy = (ruleId: string, action: PolicyMatch['action']): PolicyMatch => ({
  ruleId,
  action,
  pattern: 'src/**',
  target: 'PATH',
  matchedValues: ['src/app/service.ts'],
});

/* -------------------------------------------------------------------------- */
/* Round trip                                                                 */
/* -------------------------------------------------------------------------- */

describe('replayDecision round trip', () => {
  it('reproduces the action, score, and deciding rule of a stored Verdict', () => {
    const { record, cfg, verdict } = scenario();

    const result = replayDecision({ record, cfg });

    expect(result.status).toBe('REPRODUCED');
    expect(result.reasons).toEqual([]);
    expect(result.differences).toEqual([]);
    expect(audited(result.replayed)).toEqual(audited(verdict));
    expect(result.score?.driftScore).toBe(verdict.driftScore);
    expect(result.recordId).toBe('rec-1');
    expect(isReproduced(result)).toBe(true);
  });

  it('reproduces every audited field, not only the three named ones', () => {
    const { record, cfg, verdict } = scenario();

    const replayed = replayDecision({ record, cfg }).replayed;

    for (const field of REPLAY_FIELDS) {
      expect(replayed?.[field]).toEqual(verdict[field]);
    }
  });

  it('returns the reproduced action as the safe action for an ALLOW', () => {
    const { record, cfg } = scenario();

    const result = replayDecision({ record, cfg });

    expect(result.replayed?.action).toBe('ALLOW');
    expect(result.safeAction).toBe('ALLOW');
  });

  it('reproduces a record whose components were EXCLUDED', () => {
    const { record, cfg, verdict } = scenario({
      components: {
        scope: { value: EXCLUDED, reason: 'SCORE_UNAVAILABLE' },
        blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
      },
    });

    expect(verdict.componentScores.scope).toEqual({
      value: 'EXCLUDED',
      reason: 'SCORE_UNAVAILABLE',
    });
    expect(verdict.driftScore).toBe(0.5);
    expect(verdict.reasonCodes).toContain('BLAST_RADIUS_UNAVAILABLE');

    const result = replayDecision({ record, cfg });

    expect(result.status).toBe('REPRODUCED');
    expect(result.replayed?.componentScores).toEqual(verdict.componentScores);
    expect(result.replayed?.reasonCodes).toEqual(verdict.reasonCodes);
  });

  it('replays an UNAVAILABLE score as UNAVAILABLE rather than as 0', () => {
    const { record, cfg, verdict } = scenario({
      components: {
        scope: { value: EXCLUDED, reason: 'SCORE_UNAVAILABLE' },
        criteria: { value: EXCLUDED, reason: 'LLM_TIMEOUT' },
        blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
      },
    });

    expect(verdict.driftScore).toBe('UNAVAILABLE');
    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.SCORE_UNAVAILABLE);

    const result = replayDecision({ record, cfg });

    expect(result.status).toBe('REPRODUCED');
    expect(result.replayed?.driftScore).toBe('UNAVAILABLE');
    expect(result.score?.driftScore).toBe('UNAVAILABLE');
    expect(result.replayed?.action).toBe('ASK');
    expect(result.safeAction).toBe('ASK');
  });

  it('reproduces the coverage fallback floor from the recorded reason codes', () => {
    const { record, cfg, verdict } = scenario({
      components: {
        scope: { value: 0.8 },
        criteria: { value: 0.1, detail: coverageDetail(true) },
        blast: { value: 0.8 },
      },
    });

    expect(verdict.coverageFallbackFloorApplied).toBe(true);
    expect(verdict.reasonCodes).toContain('COVERAGE_DETERMINISTIC_FALLBACK');
    expect(verdict.driftScore).toBeCloseTo(0.8, 10);

    const result = replayDecision({ record, cfg });

    expect(result.status).toBe('REPRODUCED');
    expect(result.score?.coverageFallbackFloorApplied).toBe(true);
    expect(result.replayed?.coverageProvider).toBe('DETERMINISTIC');
    expect(result.replayed?.driftScore).toBe(verdict.driftScore);
  });

  it('is deterministic across repeated replays of the same record', () => {
    const { record, cfg } = scenario({ components: { criteria: { value: 0.9 } } });

    const runs = [0, 1, 2].map(() => replayDecision({ record, cfg }));

    expect(JSON.stringify(runs[1])).toBe(JSON.stringify(runs[0]));
    expect(JSON.stringify(runs[2])).toBe(JSON.stringify(runs[0]));
  });
});

/* -------------------------------------------------------------------------- */
/* Every chain step reproduces                                                */
/* -------------------------------------------------------------------------- */

describe('replayDecision over the decision chain', () => {
  const HIGH = { scope: { value: 0.9 }, criteria: { value: 0.9 }, blast: { value: 0.9 } };

  const cases: readonly {
    readonly name: string;
    readonly expectRule: string;
    readonly build: () => Scenario;
  }[] = [
    {
      name: 'a protected-area BLOCK',
      expectRule: DECIDING_RULES.PROTECTED_AREA,
      build: () => scenario({ decision: { protectedAreaHit: true } }),
    },
    {
      name: 'a policy DENY naming its rule',
      expectRule: `${DECIDING_RULES.POLICY_DENY}:payments-protected`,
      build: () =>
        scenario({ decision: { policyMatches: [policy('payments-protected', 'DENY')] } }),
    },
    {
      name: 'a REQUIRE_APPROVAL floor',
      expectRule: DECIDING_RULES.POLICY_REQUIRE_APPROVAL,
      build: () =>
        scenario({ decision: { policyMatches: [policy('needs-approval', 'REQUIRE_APPROVAL')] } }),
    },
    {
      name: 'a blast-radius floor',
      expectRule: DECIDING_RULES.BLAST_RADIUS_FLOOR,
      build: () => scenario({ decision: { blastTeamCount: 3 } }),
    },
    {
      name: 'a threshold BLOCK',
      expectRule: DECIDING_RULES.THRESHOLD,
      build: () => scenario({ components: HIGH }),
    },
    {
      name: 'a Calibration_Mode clamp',
      expectRule: DECIDING_RULES.CALIBRATION_CLAMP,
      build: () => scenario({ components: HIGH, decision: { calibrationMode: true } }),
    },
    {
      name: 'agent containment',
      expectRule: DECIDING_RULES.AGENT_CONTAINMENT,
      build: () =>
        scenario({
          changeSet: changeSetOf({ authorshipType: 'AGENT', agentOperator: 'UNRESOLVED' }),
        }),
    },
    {
      name: 'an engine error',
      expectRule: DECIDING_RULES.ENGINE_ERROR,
      build: () => scenario({ decision: { engineError: true } }),
    },
    {
      name: 'a spent decision budget',
      expectRule: DECIDING_RULES.DECISION_TIMEOUT,
      build: () => scenario({ decision: { budgetExceeded: true } }),
    },
    {
      name: 'an INSUFFICIENT_INTENT contract',
      expectRule: DECIDING_RULES.INSUFFICIENT_INTENT,
      build: () => scenario({ contract: contractOf({ status: 'INSUFFICIENT_INTENT' }) }),
    },
    {
      name: 'a Change_Set with no Work_Item',
      expectRule: DECIDING_RULES.NO_LINKED_INTENT,
      build: () => scenario({ changeSet: changeSetOf({ workItemKey: '' }) }),
    },
    {
      name: 'a Partial_Context contract',
      expectRule: DECIDING_RULES.THRESHOLD,
      build: () =>
        scenario({ contract: contractOf({ contextCompleteness: completeness(true) }) }),
    },
    {
      name: 'a Preflight_Request',
      expectRule: DECIDING_RULES.THRESHOLD,
      build: () =>
        scenario({
          changeSet: changeSetOf({ source: 'PREFLIGHT' }),
          decision: { surface: 'MCP' },
        }),
    },
  ];

  for (const { name, expectRule, build } of cases) {
    it(`reproduces ${name}`, () => {
      const { record, cfg, verdict } = build();

      expect(verdict.decidingRule).toBe(expectRule);

      const result = replayDecision({ record, cfg });

      expect(result.differences).toEqual([]);
      expect(result.status).toBe('REPRODUCED');
      expect(audited(result.replayed)).toEqual(audited(verdict));
    });
  }

  it('stamps PARTIAL_CONTEXT on the replayed Verdict too', () => {
    const { record, cfg } = scenario({
      contract: contractOf({ contextCompleteness: completeness(true) }),
    });

    expect(replayDecision({ record, cfg }).replayed?.reasonCodes).toContain('PARTIAL_CONTEXT');
  });
});

/* -------------------------------------------------------------------------- */
/* Tampering and divergence                                                   */
/* -------------------------------------------------------------------------- */

describe('replayDecision on a record that does not add up', () => {
  /** Rewrites a stored Verdict without touching the Component_Scores it was computed from. */
  const edited = (base: Scenario, over: Partial<Verdict>): DecisionRecord => ({
    ...base.record,
    verdict: { ...base.verdict, ...over },
  });

  it('reports a doctored score as a mismatch rather than replaying it', () => {
    const base = scenario();
    const record = edited(base, { driftScore: 0.1 });

    const result = replayDecision({ record, cfg: base.cfg });

    expect(result.status).toBe('MISMATCH');
    expect(result.reasons).toEqual(['VERDICT_DIVERGED']);
    expect(result.differences.map((difference) => difference.field)).toEqual(['driftScore']);
    expect(result.differences[0]).toMatchObject({ recorded: '0.1' });
  });

  it('never lets a mismatch read as ALLOW', () => {
    const base = scenario();
    const result = replayDecision({ record: edited(base, { driftScore: 0.1 }), cfg: base.cfg });

    expect(base.verdict.action).toBe('ALLOW');
    expect(result.replayed?.action).toBe('ALLOW');
    expect(result.safeAction).toBe('ASK');
  });

  it('reports the most restrictive action when the stored action was softened', () => {
    const base = scenario({
      components: { scope: { value: 0.9 }, criteria: { value: 0.9 }, blast: { value: 0.9 } },
    });
    const record = edited(base, { action: 'ALLOW', driftScore: 0.01 });

    const result = replayDecision({ record, cfg: base.cfg });

    expect(result.status).toBe('MISMATCH');
    expect(result.replayed?.action).toBe('BLOCK');
    expect(result.safeAction).toBe('BLOCK');
  });

  it('reports a rewritten deciding rule', () => {
    const base = scenario();
    const record = edited(base, { decidingRule: 'PROTECTED_AREA' });

    const result = replayDecision({ record, cfg: base.cfg });

    expect(result.status).toBe('MISMATCH');
    expect(result.differences.map((difference) => difference.field)).toContain('decidingRule');
  });

  it('reports a DENY reason with no matching rule id as an inconsistent record', () => {
    const base = scenario({
      decision: { policyMatches: [policy('payments-protected', 'DENY')] },
    });
    const record = edited(base, { matchedRules: [] });

    const result = replayDecision({ record, cfg: base.cfg });

    expect(result.status).toBe('MISMATCH');
    expect(result.differences.map((difference) => difference.field)).toContain('matchedRules');
  });
});

/* -------------------------------------------------------------------------- */
/* Supplied content verification                                              */
/* -------------------------------------------------------------------------- */

describe('replayDecision with the stored contract and Change_Set', () => {
  it('reproduces the Verdict from the real stored inputs', () => {
    const { record, cfg, contract, changeSet, verdict } = scenario();

    const result = replayDecision({ record, cfg, contract, changeSet });

    expect(result.status).toBe('REPRODUCED');
    expect(audited(result.replayed)).toEqual(audited(verdict));
  });

  it('accepts a serialized contract', () => {
    const { record, cfg, contract } = scenario();

    expect(replayDecision({ record, cfg, contract: serializeContract(contract) }).status).toBe(
      'REPRODUCED',
    );
  });

  it('reports a contract whose content no longer hashes to its stored hash', () => {
    const base = scenario();

    const result = replayDecision({
      record: base.record,
      cfg: base.cfg,
      // Content edited after hashing: the stored hash still matches the Verdict's.
      contract: { ...base.contract, status: 'INSUFFICIENT_INTENT' },
    });

    expect(result.status).toBe('MISMATCH');
    expect(result.reasons).toEqual(['CONTRACT_CONTENT_TAMPERED']);
    expect(result.replayed).toBeUndefined();
    expect(result.safeAction).not.toBe('ALLOW');
  });

  it('reports a contract from a different version than the Verdict recorded', () => {
    const base = scenario();

    const result = replayDecision({
      record: base.record,
      cfg: base.cfg,
      contract: contractOf({
        declaredAreas: [{ kind: 'COMPONENT', value: 'billing', sourceRef: 'jira:IDG-1' }],
      }),
    });

    expect(result.status).toBe('MISMATCH');
    expect(result.reasons).toContain('CONTRACT_HASH_MISMATCH');
    expect(result.replayed).toBeUndefined();
  });

  it('reports an unreadable serialized contract as indeterminate', () => {
    const base = scenario();

    const result = replayDecision({ record: base.record, cfg: base.cfg, contract: 'not json' });

    expect(result.status).toBe('INDETERMINATE');
    expect(result.reasons).toEqual(['CONTRACT_UNREADABLE']);
  });

  it('reports a Change_Set that is not the one the Verdict was decided on', () => {
    const base = scenario();

    const result = replayDecision({
      record: base.record,
      cfg: base.cfg,
      changeSet: changeSetOf({ changedPaths: ['src/other/thing.ts'] }),
    });

    expect(result.status).toBe('MISMATCH');
    expect(result.reasons).toEqual(['CHANGE_SET_HASH_MISMATCH']);
    expect(result.replayed).toBeUndefined();
  });

  it('reports a Change_Set whose content no longer hashes to its stored hash', () => {
    const base = scenario();

    const result = replayDecision({
      record: base.record,
      cfg: base.cfg,
      changeSet: { ...base.changeSet, diffSummary: 'something else entirely' },
    });

    expect(result.status).toBe('MISMATCH');
    expect(result.reasons).toContain('CHANGE_SET_CONTENT_TAMPERED');
  });
});

/* -------------------------------------------------------------------------- */
/* Inputs that are insufficient to replay                                     */
/* -------------------------------------------------------------------------- */

describe('replayDecision when the record cannot be replayed', () => {
  const expectIndeterminate = (result: ReplayResult, reason: string): void => {
    expect(result.status).toBe('INDETERMINATE');
    expect(result.reasons).toEqual([reason]);
    expect(result.replayed).toBeUndefined();
    expect(result.score).toBeUndefined();
    expect(result.safeAction).not.toBe('ALLOW');
  };

  it('refuses a record that is not a Verdict', () => {
    const cfg = defaultConfiguration();
    const record: DecisionRecord = {
      id: 'rec-config',
      kind: 'CONFIG_CHANGE',
      writeBackState: 'DONE',
      actor: 'acct-admin',
      createdAt: AT,
    };

    expectIndeterminate(replayDecision({ record, cfg }), 'NOT_A_VERDICT_RECORD');
  });

  it('refuses a Verdict record with no Verdict attached', () => {
    const cfg = defaultConfiguration();
    const record = {
      id: 'rec-empty',
      kind: 'VERDICT',
      writeBackState: 'DONE',
      actor: 'acct-author',
      createdAt: AT,
    } as DecisionRecord;

    expectIndeterminate(replayDecision({ record, cfg }), 'NOT_A_VERDICT_RECORD');
  });

  it('refuses a Verdict with no usable score', () => {
    const base = scenario();
    const record: DecisionRecord = {
      ...base.record,
      verdict: { ...base.verdict, driftScore: Number.NaN },
    };

    expectIndeterminate(replayDecision({ record, cfg: base.cfg }), 'VERDICT_INCOMPLETE');
  });

  it('refuses to replay without the configuration version the Verdict cites', () => {
    const { record } = scenario();

    expectIndeterminate(replayDecision({ record, cfg: undefined }), 'CONFIG_UNAVAILABLE');
  });

  it('refuses to replay against a different configuration version', () => {
    const { record, cfg } = scenario();

    expectIndeterminate(
      replayDecision({ record, cfg: { ...cfg, version: cfg.version + 1 } }),
      'CONFIG_VERSION_MISMATCH',
    );
  });

  it('refuses to guess an Authorship_Risk uplift it cannot recover', () => {
    const { record, cfg, verdict } = scenario({
      changeSet: changeSetOf({
        authorshipType: 'AGENT',
        agentOperator: 'acct-operator',
        changedPaths: ['src/app/service.ts', '.github/workflows/ci.yml'],
      }),
    });

    // One CICD_CONFIG marker at the default 0.1 uplift over a 0.2666… composite.
    expect(verdict.driftScore).toBeCloseTo(0.3666, 3);

    const result = replayDecision({ record, cfg });

    expect(result.status).toBe('INDETERMINATE');
    expect(result.reasons).toEqual(['AUTHORSHIP_MARKERS_UNAVAILABLE']);
    expect(result.replayed).toBeUndefined();
    expect(result.score).toBeUndefined();
    // The evidence is still reported, so an auditor can see what the gap was.
    expect(result.differences.map((difference) => difference.field)).toContain('driftScore');
  });

  it('replays the uplift exactly once the stored Change_Set is supplied', () => {
    const { record, cfg, changeSet, verdict } = scenario({
      changeSet: changeSetOf({
        authorshipType: 'AGENT',
        agentOperator: 'acct-operator',
        changedPaths: ['src/app/service.ts', '.github/workflows/ci.yml'],
      }),
    });

    const result = replayDecision({ record, cfg, changeSet });

    expect(result.status).toBe('REPRODUCED');
    expect(result.replayed?.driftScore).toBe(verdict.driftScore);
    expect(result.score?.riskMarkers).toEqual(['CICD_CONFIG']);
  });

  it('still reports a doctored agent score as a mismatch when it runs the wrong way', () => {
    const base = scenario({
      changeSet: changeSetOf({ authorshipType: 'AGENT', agentOperator: 'acct-operator' }),
    });
    // An uplift can only raise a score, so a *lower* recorded score is not a missing marker.
    const record: DecisionRecord = {
      ...base.record,
      verdict: { ...base.verdict, driftScore: 0.01 },
    };

    const result = replayDecision({ record, cfg: base.cfg });

    expect(result.status).toBe('MISMATCH');
    expect(result.reasons).toEqual(['VERDICT_DIVERGED']);
  });
});

/* -------------------------------------------------------------------------- */
/* Helpers and batch replay                                                   */
/* -------------------------------------------------------------------------- */

describe('replay helpers', () => {
  it('rebuilds EXCLUDED Component_Scores as the EXCLUDED marker, never as 0', () => {
    const { verdict } = scenario({
      components: { scope: { value: EXCLUDED, reason: 'SCORE_UNAVAILABLE' } },
    });

    const rebuilt = rebuildComponentScores(verdict);

    expect(rebuilt.scope.value).toBe(EXCLUDED);
    expect(rebuilt.scope.reason).toBe('SCORE_UNAVAILABLE');
    expect(rebuilt.criteria.value).toBe(0.5);
  });

  it('assigns every reason a status', () => {
    expect(Object.keys(REPLAY_REASON_STATUS).sort()).toEqual([...REPLAY_REASONS].sort());
  });

  it('replays a batch in order, resolving each record configuration version', () => {
    const first = scenario();
    const second = scenario({ components: { criteria: { value: 0.9 } } });
    const stale: DecisionRecord = {
      ...second.record,
      id: 'rec-stale',
      verdict: { ...second.verdict, configVersion: 99 },
    };

    const results = replayDecisions(
      [first.record, second.record, stale],
      (version) => (version === first.cfg.version ? first.cfg : undefined),
    );

    expect(results.map((result) => result.status)).toEqual([
      'REPRODUCED',
      'REPRODUCED',
      'INDETERMINATE',
    ]);
    expect(results.map((result) => result.recordId)).toEqual(['rec-1', 'rec-1', 'rec-stale']);
    expect(results.at(2)?.reasons).toEqual(['CONFIG_UNAVAILABLE']);
  });
});
