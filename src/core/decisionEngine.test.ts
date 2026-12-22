/**
 * Unit tests for the ordered decision chain (Req 3.5, 4.5, 9.5, 10, 11).
 *
 * The chain is pure, so every test is a plain input/output assertion: a `DecisionInput` in, a
 * `Verdict` out. No clock, no storage, no provider. Instants and ids are written as literals and
 * handed in, which is also how the service and the replay path supply them.
 *
 * Two conventions worth knowing before reading the fixtures:
 *
 * - `scored(x)` pairs a composite Drift_Score of `x` with three placeholder Component_Scores. The
 *   chain reads the composite the scorer already computed and reads the components only for the
 *   breakdown it records and the diagnostics it propagates, so an inconsistent pairing keeps each
 *   test to one variable. The one test that needs the two to agree builds them with the real
 *   `computeDriftScore`.
 * - Thresholds are the defaults throughout: ASK 0.4, BLOCK 0.75, Calibration_Minimum 20.
 *
 * The six property tests for this module (Properties 10–15, 29) are separate tasks; these are the
 * boundary, reason-code, and determinism checks that pin the behaviour by example.
 */

import { describe, expect, it } from 'vitest';

import { defaultConfiguration } from './config';
import {
  DECIDING_RULES,
  blastTeamCount,
  createDecisionEngine,
  decide,
  isCalibrationMode,
  mapScoreToAction,
  normalizeScore,
  policyDenyRule,
  recordComponentScores,
  type DecisionInput,
  type DecisionScore,
} from './decisionEngine';
import type { PolicyMatch } from './policy';
import { COVERAGE_FALLBACK_REASON, computeDriftScore } from './scoring/driftScorer';
import {
  COMPLETENESS_CATEGORIES,
  EXCLUDED,
  isAtLeastAsRestrictive,
  type ChangeSet,
  type ComponentKey,
  type ComponentResult,
  type ContextCompleteness,
  type DriftConfiguration,
  type DriftScoreValue,
  type IntentContract,
  type PolicyRuleAction,
} from './types';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CREATED_AT = '2026-03-01T09:00:00.000Z';
const CONTRACT_HASH = 'a'.repeat(64);
const CHANGE_SET_HASH = 'b'.repeat(64);
const VERDICT_ID = 'verdict-1';

const completeness = (partial = false): ContextCompleteness => ({
  categories: Object.fromEntries(
    COMPLETENESS_CATEGORIES.map((category) => [
      category,
      partial ? { state: 'POSSIBLY_OMITTED', reason: 'NO_PERMISSION' } : { state: 'RETRIEVED', reason: null },
    ]),
  ) as ContextCompleteness['categories'],
  partial,
});

const contract = (overrides: Partial<IntentContract> = {}): IntentContract => ({
  workItemKey: 'IDG-14',
  version: 3,
  contentHash: CONTRACT_HASH,
  status: 'OK',
  intentSources: [],
  acceptanceCriteria: [],
  declaredAreas: [],
  dependencies: [],
  goals: [],
  priorDecisionRecordIds: [],
  contextCompleteness: completeness(),
  assembledAt: CREATED_AT,
  ...overrides,
});

const changeSet = (overrides: Partial<ChangeSet> = {}): ChangeSet => ({
  changeSetHash: CHANGE_SET_HASH,
  workItemKey: 'IDG-14',
  changedPaths: ['src/payments/charge.ts'],
  diffSummary: 'adjusts the charge path',
  commitMessages: ['IDG-14 adjust charge path'],
  authorAccountId: 'author-1',
  authorshipType: 'HUMAN',
  agentOperator: null,
  source: 'PULL_REQUEST',
  prOrigin: 'DEV_INFO',
  ...overrides,
});

/** A composite score paired with placeholder components; see the module header. */
const scored = (
  driftScore: DriftScoreValue,
  components: Partial<Record<ComponentKey, ComponentResult>> = {},
): DecisionScore => ({
  driftScore,
  components: {
    scope: { value: 0 },
    criteria: { value: 0 },
    blast: { value: 0 },
    ...components,
  },
  coverageProvider: 'FORGE_LLM',
  coverageModel: 'claude-haiku-5-5',
  coverageFallbackFloorApplied: false,
});

const input = (overrides: Partial<DecisionInput> = {}): DecisionInput => ({
  contract: contract(),
  changeSet: changeSet(),
  cfg: defaultConfiguration(),
  scoreResult: scored(0),
  verdictId: VERDICT_ID,
  createdAt: CREATED_AT,
  surface: 'PANEL',
  ...overrides,
});

const policyMatch = (action: PolicyRuleAction, ruleId: string): PolicyMatch => ({
  ruleId,
  action,
  pattern: 'src/payments/**',
  target: 'PATH',
  matchedValues: ['src/payments/charge.ts'],
});

/** A Change_Set with an unresolved Agent_Operator, which is what containment keys on (Req 10.7). */
const agentChange = (operator: ChangeSet['agentOperator'] = 'UNRESOLVED'): ChangeSet =>
  changeSet({ authorshipType: 'AGENT', agentOperator: operator });

/* -------------------------------------------------------------------------- */
/* Step 4: the threshold map (Req 10.5)                                       */
/* -------------------------------------------------------------------------- */

describe('threshold map (Req 10.5)', () => {
  const cfg = defaultConfiguration();

  it('maps a score below the ASK threshold to ALLOW', () => {
    expect(mapScoreToAction(0, cfg)).toBe('ALLOW');
    expect(mapScoreToAction(0.399_999, cfg)).toBe('ALLOW');
  });

  it('maps the ASK threshold itself to ASK', () => {
    expect(mapScoreToAction(0.4, cfg)).toBe('ASK');
  });

  it('maps the band between the thresholds to ASK', () => {
    expect(mapScoreToAction(0.5, cfg)).toBe('ASK');
    expect(mapScoreToAction(0.749_999, cfg)).toBe('ASK');
  });

  it('maps the BLOCK threshold itself to BLOCK', () => {
    expect(mapScoreToAction(0.75, cfg)).toBe('BLOCK');
    expect(mapScoreToAction(1, cfg)).toBe('BLOCK');
  });

  it('never loosens as the score rises', () => {
    const samples = [0, 0.1, 0.39, 0.4, 0.6, 0.74, 0.75, 0.9, 1];

    for (let index = 1; index < samples.length; index += 1) {
      const lower = mapScoreToAction(samples[index - 1] ?? 0, cfg);
      const higher = mapScoreToAction(samples[index] ?? 0, cfg);

      expect(isAtLeastAsRestrictive(higher, lower)).toBe(true);
    }
  });

  it('tightens rather than loosens when the configured thresholds are unusable', () => {
    const damaged = { ...cfg, askThreshold: Number.NaN, blockThreshold: Number.NaN };

    // Unreadable ASK reads as 0 and BLOCK collapses onto it: the ASK band vanishes instead of
    // widening, so no score can reach ALLOW through a broken configuration.
    expect(mapScoreToAction(0, damaged)).toBe('BLOCK');
    expect(mapScoreToAction(1, damaged)).toBe('BLOCK');
  });

  it('decides the verdict at each boundary end to end', () => {
    const actionAt = (score: number): string => decide(input({ scoreResult: scored(score) })).action;

    expect(actionAt(0.399_999)).toBe('ALLOW');
    expect(actionAt(0.4)).toBe('ASK');
    expect(actionAt(0.749_999)).toBe('ASK');
    expect(actionAt(0.75)).toBe('BLOCK');
  });

  it('names THRESHOLD as the deciding rule and adds no decision reason of its own', () => {
    const verdict = decide(input({ scoreResult: scored(0.5) }));

    expect(verdict.decidingRule).toBe(DECIDING_RULES.THRESHOLD);
    expect(verdict.reasonCodes).toEqual([]);
    expect(verdict.driftScore).toBe(0.5);
  });
});

/* -------------------------------------------------------------------------- */
/* An unavailable score is not a zero (Req 11.3)                              */
/* -------------------------------------------------------------------------- */

describe('unavailable Drift_Score (Req 11.3)', () => {
  it('answers ASK with SCORE_UNAVAILABLE rather than ALLOW', () => {
    const verdict = decide(input({ scoreResult: scored('UNAVAILABLE') }));

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.SCORE_UNAVAILABLE);
    expect(verdict.reasonCodes).toContain('SCORE_UNAVAILABLE');
    expect(verdict.driftScore).toBe('UNAVAILABLE');
  });

  it('reads a missing scoring run as unavailable, not as a score of 0', () => {
    const allowed = decide(input({ scoreResult: scored(0) }));
    const missing = decide(input({ scoreResult: undefined }));

    expect(allowed.action).toBe('ALLOW');
    expect(missing.action).toBe('ASK');
    expect(missing.driftScore).toBe('UNAVAILABLE');
  });

  it('reads anything that is not a finite number as unavailable', () => {
    expect(normalizeScore('UNAVAILABLE')).toBe('UNAVAILABLE');
    expect(normalizeScore(Number.NaN)).toBe('UNAVAILABLE');
    expect(normalizeScore(Number.POSITIVE_INFINITY)).toBe('UNAVAILABLE');
    expect(normalizeScore(undefined)).toBe('UNAVAILABLE');
    expect(normalizeScore(null)).toBe('UNAVAILABLE');
    expect(normalizeScore(0)).toBe(0);
    expect(normalizeScore(1.5)).toBe(1);
    expect(normalizeScore(-2)).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Steps 1-2: hard rules (Req 10.2, 10.3, 10.10)                              */
/* -------------------------------------------------------------------------- */

describe('protected-area override (Req 10.2, 10.10)', () => {
  it('BLOCKs however low the score is', () => {
    const verdict = decide(input({ protectedAreaHit: true, scoreResult: scored(0) }));

    expect(verdict.action).toBe('BLOCK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.PROTECTED_AREA);
    expect(verdict.reasonCodes).toContain('PROTECTED_AREA');
  });

  it('BLOCKs even when the score is unavailable', () => {
    expect(
      decide(input({ protectedAreaHit: true, scoreResult: scored('UNAVAILABLE') })).action,
    ).toBe('BLOCK');
  });

  it('is not softened in Calibration_Mode', () => {
    const verdict = decide(
      input({ protectedAreaHit: true, calibrationMode: true, scoreResult: scored(0.9) }),
    );

    expect(verdict.action).toBe('BLOCK');
    expect(verdict.reasonCodes).not.toContain('CALIBRATION_CLAMP');
  });

  it('outlives a reported engine error, which only ever asks', () => {
    const verdict = decide(input({ protectedAreaHit: true, engineError: true }));

    expect(verdict.action).toBe('BLOCK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.PROTECTED_AREA);
    expect(verdict.reasonCodes).toEqual(expect.arrayContaining(['ENGINE_ERROR', 'PROTECTED_AREA']));
  });

  it('does not fire when the caller reported no hit', () => {
    expect(decide(input({ protectedAreaHit: false })).action).toBe('ALLOW');
  });
});

describe('Policy_Rule DENY (Req 10.3, 10.10)', () => {
  it('BLOCKs and names the matched rule', () => {
    const verdict = decide(
      input({
        policyMatches: [policyMatch('DENY', 'payments-protected')],
        scoreResult: scored(0),
      }),
    );

    expect(verdict.action).toBe('BLOCK');
    expect(verdict.decidingRule).toBe('POLICY_DENY:payments-protected');
    expect(verdict.reasonCodes).toContain('POLICY_DENY');
    expect(verdict.matchedRules).toEqual(['payments-protected']);
  });

  it('is not softened in Calibration_Mode', () => {
    const verdict = decide(
      input({
        policyMatches: [policyMatch('DENY', 'payments-protected')],
        calibrationMode: true,
        scoreResult: scored(0.9),
      }),
    );

    expect(verdict.action).toBe('BLOCK');
    expect(verdict.reasonCodes).not.toContain('CALIBRATION_CLAMP');
  });

  it('records every matched rule while naming only the denying one', () => {
    const verdict = decide(
      input({
        policyMatches: [
          policyMatch('DENY', 'deny-1'),
          policyMatch('REQUIRE_APPROVAL', 'approve-1'),
          policyMatch('ALLOW', 'allow-1'),
        ],
      }),
    );

    expect(verdict.decidingRule).toBe('POLICY_DENY:deny-1');
    expect(verdict.matchedRules).toEqual(['deny-1', 'approve-1', 'allow-1']);
  });

  it('names the protected area when both hard rules apply', () => {
    const verdict = decide(
      input({ protectedAreaHit: true, policyMatches: [policyMatch('DENY', 'deny-1')] }),
    );

    expect(verdict.action).toBe('BLOCK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.PROTECTED_AREA);
    expect(verdict.reasonCodes).toEqual(expect.arrayContaining(['PROTECTED_AREA', 'POLICY_DENY']));
  });

  it('falls back to the bare step name for a rule with no usable id', () => {
    expect(policyDenyRule('payments-protected')).toBe('POLICY_DENY:payments-protected');
    expect(policyDenyRule('   ')).toBe(DECIDING_RULES.POLICY_DENY);
    expect(policyDenyRule(undefined)).toBe(DECIDING_RULES.POLICY_DENY);
    expect(policyDenyRule('x'.repeat(200))).toBe(`POLICY_DENY:${'x'.repeat(80)}`);
  });
});

/* -------------------------------------------------------------------------- */
/* Step 0: failing safe (Req 4.5, 11.1, 11.2, 11.4, 11.5)                     */
/* -------------------------------------------------------------------------- */

describe('fail-safe preamble (Req 11.1, 11.2, 11.4, 11.5)', () => {
  it('asks with ENGINE_ERROR when an error was reported, however low the score', () => {
    const verdict = decide(input({ engineError: true, scoreResult: scored(0) }));

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.ENGINE_ERROR);
    expect(verdict.reasonCodes).toContain('ENGINE_ERROR');
  });

  it('asks with DECISION_TIMEOUT when the Decision_Budget was spent', () => {
    const verdict = decide(input({ budgetExceeded: true, scoreResult: scored(0) }));

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.DECISION_TIMEOUT);
    expect(verdict.reasonCodes).toContain('DECISION_TIMEOUT');
  });

  it('asks with INSUFFICIENT_INTENT for a contract that holds no intent', () => {
    const verdict = decide(
      input({ contract: contract({ status: 'INSUFFICIENT_INTENT' }), scoreResult: scored(0) }),
    );

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.INSUFFICIENT_INTENT);
    expect(verdict.reasonCodes).toContain('INSUFFICIENT_INTENT');
  });

  it('asks with NO_LINKED_INTENT when the change references no Work_Item (Req 4.5)', () => {
    for (const workItemKey of [undefined, '', '   ']) {
      const verdict = decide(
        input({ changeSet: changeSet({ workItemKey }), scoreResult: scored(0) }),
      );

      expect(verdict.action).toBe('ASK');
      expect(verdict.decidingRule).toBe(DECIDING_RULES.NO_LINKED_INTENT);
      expect(verdict.reasonCodes).toContain('NO_LINKED_INTENT');
    }
  });

  it('records every degradation that applies and names the first', () => {
    const verdict = decide(
      input({
        engineError: true,
        budgetExceeded: true,
        contract: contract({ status: 'INSUFFICIENT_INTENT' }),
        changeSet: changeSet({ workItemKey: undefined }),
      }),
    );

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.ENGINE_ERROR);
    expect(verdict.reasonCodes).toEqual([
      'ENGINE_ERROR',
      'DECISION_TIMEOUT',
      'INSUFFICIENT_INTENT',
      'NO_LINKED_INTENT',
    ]);
  });

  it('never answers ALLOW on any degradation path', () => {
    const degraded: Partial<DecisionInput>[] = [
      { engineError: true },
      { budgetExceeded: true },
      { contract: contract({ status: 'INSUFFICIENT_INTENT' }) },
      { changeSet: changeSet({ workItemKey: undefined }) },
      { scoreResult: scored('UNAVAILABLE') },
    ];

    for (const overrides of degraded) {
      expect(decide(input({ scoreResult: scored(0), ...overrides })).action).not.toBe('ALLOW');
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Step 3: the blast-radius floor (Req 10.4)                                  */
/* -------------------------------------------------------------------------- */

describe('blast-radius floor (Req 10.4)', () => {
  const withTeams = (teamCount: number): DecisionScore =>
    scored(0, { blast: { value: 0.4, detail: { teamCount, dependentCount: 0 } } });

  it('raises ALLOW to ASK at the configured team count', () => {
    const verdict = decide(input({ scoreResult: withTeams(2) }));

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.BLAST_RADIUS_FLOOR);
  });

  it('leaves a change below the floor alone', () => {
    const verdict = decide(input({ scoreResult: withTeams(1) }));

    expect(verdict.action).toBe('ALLOW');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.THRESHOLD);
  });

  it('does not take credit for a verdict the threshold already reached', () => {
    const verdict = decide(
      input({
        scoreResult: scored(0.5, { blast: { value: 0.4, detail: { teamCount: 5 } } }),
      }),
    );

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.THRESHOLD);
  });

  it('cannot loosen a threshold BLOCK', () => {
    const verdict = decide(
      input({ scoreResult: scored(0.9, { blast: { value: 1, detail: { teamCount: 9 } } }) }),
    );

    expect(verdict.action).toBe('BLOCK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.THRESHOLD);
  });

  it('prefers an explicit count over the component detail', () => {
    expect(blastTeamCount(input({ scoreResult: withTeams(1), blastTeamCount: 4 }))).toBe(4);
    expect(blastTeamCount(input({ scoreResult: withTeams(3) }))).toBe(3);
    expect(blastTeamCount(input({ scoreResult: scored(0) }))).toBe(0);
    expect(decide(input({ scoreResult: withTeams(0), blastTeamCount: 2 })).action).toBe('ASK');
  });

  it('never floors on zero impacted teams, even with an unusable configured floor', () => {
    const cfg: DriftConfiguration = { ...defaultConfiguration(), blastRadiusTeamFloor: 0 };

    expect(decide(input({ cfg, scoreResult: withTeams(0) })).action).toBe('ALLOW');
    expect(decide(input({ cfg, scoreResult: withTeams(1) })).action).toBe('ASK');
  });
});

/* -------------------------------------------------------------------------- */
/* Step 5: the Calibration_Mode clamp (Req 10.6)                              */
/* -------------------------------------------------------------------------- */

describe('Calibration_Mode clamp (Req 10.6)', () => {
  it('softens a threshold BLOCK to ASK', () => {
    const verdict = decide(input({ calibrationMode: true, scoreResult: scored(0.9) }));

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.CALIBRATION_CLAMP);
    expect(verdict.reasonCodes).toContain('CALIBRATION_CLAMP');
  });

  it('leaves ALLOW and ASK verdicts untouched', () => {
    const allowed = decide(input({ calibrationMode: true, scoreResult: scored(0.1) }));
    const asked = decide(input({ calibrationMode: true, scoreResult: scored(0.5) }));

    expect(allowed.action).toBe('ALLOW');
    expect(asked.action).toBe('ASK');
    expect(allowed.reasonCodes).not.toContain('CALIBRATION_CLAMP');
    expect(asked.reasonCodes).not.toContain('CALIBRATION_CLAMP');
  });

  it('clamps below the Calibration_Minimum and stops at it', () => {
    const below = decide(input({ recordedVerdictCount: 19, scoreResult: scored(0.9) }));
    const at = decide(input({ recordedVerdictCount: 20, scoreResult: scored(0.9) }));

    expect(below.action).toBe('ASK');
    expect(below.decidingRule).toBe(DECIDING_RULES.CALIBRATION_CLAMP);
    expect(at.action).toBe('BLOCK');
    expect(at.decidingRule).toBe(DECIDING_RULES.THRESHOLD);
  });

  it('does not clamp when neither the flag nor a count was supplied', () => {
    expect(decide(input({ scoreResult: scored(0.9) })).action).toBe('BLOCK');
  });

  it('lets an explicit flag override a recorded count', () => {
    expect(
      decide(input({ calibrationMode: false, recordedVerdictCount: 0, scoreResult: scored(0.9) }))
        .action,
    ).toBe('BLOCK');
    expect(
      decide(input({ calibrationMode: true, recordedVerdictCount: 500, scoreResult: scored(0.9) }))
        .action,
    ).toBe('ASK');
  });

  it('still honours the floors after softening', () => {
    const verdict = decide(
      input({
        calibrationMode: true,
        scoreResult: scored(0.9, { blast: { value: 1, detail: { teamCount: 5 } } }),
      }),
    );

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.CALIBRATION_CLAMP);
  });

  it('derives Calibration_Mode from the recorded count', () => {
    const cfg = defaultConfiguration();

    expect(isCalibrationMode(0, cfg)).toBe(true);
    expect(isCalibrationMode(19, cfg)).toBe(true);
    expect(isCalibrationMode(20, cfg)).toBe(false);
    expect(isCalibrationMode(undefined, cfg)).toBe(false);
    expect(isCalibrationMode(Number.NaN, cfg)).toBe(false);
    expect(isCalibrationMode(-1, cfg)).toBe(false);
    expect(isCalibrationMode(0, { ...cfg, calibrationMinimum: 0 })).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Step 6: agent containment (Req 10.7)                                       */
/* -------------------------------------------------------------------------- */

describe('agent containment (Req 10.7)', () => {
  it('raises ALLOW to ASK for an AGENT change with an unresolved operator', () => {
    const verdict = decide(input({ changeSet: agentChange(), scoreResult: scored(0) }));

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.AGENT_CONTAINMENT);
    expect(verdict.reasonCodes).toContain('AGENT_CONTAINMENT');
  });

  it('raises ALLOW to ASK for a MIXED change with an unresolved operator', () => {
    const verdict = decide(
      input({
        changeSet: changeSet({ authorshipType: 'MIXED', agentOperator: 'UNRESOLVED' }),
        scoreResult: scored(0),
      }),
    );

    expect(verdict.action).toBe('ASK');
    expect(verdict.reasonCodes).toContain('AGENT_CONTAINMENT');
  });

  it('treats a missing operator on an agent change as unresolved', () => {
    for (const operator of [null, '', '   '] as ChangeSet['agentOperator'][]) {
      expect(decide(input({ changeSet: agentChange(operator), scoreResult: scored(0) })).action).toBe(
        'ASK',
      );
    }
  });

  it('contains an agent change from every source and PR origin', () => {
    const sources: Partial<ChangeSet>[] = [
      { source: 'PREFLIGHT', prOrigin: undefined },
      { source: 'PULL_REQUEST', prOrigin: 'DEV_INFO' },
      { source: 'PULL_REQUEST', prOrigin: 'PANEL' },
      { source: 'PULL_REQUEST', prOrigin: 'COMPANION_APP' },
    ];

    for (const overrides of sources) {
      const change = changeSet({ authorshipType: 'AGENT', agentOperator: 'UNRESOLVED', ...overrides });

      expect(decide(input({ changeSet: change, scoreResult: scored(0) })).action).toBe('ASK');
    }
  });

  it('leaves an agent change with an accountable operator at ALLOW', () => {
    // Req 10.7 keys on the Change_Set, not on who asked: an MCP or action-sourced preflight is
    // ingested as AGENT with the authenticated caller as its Agent_Operator (Req 17.2), so it is
    // accountable and scores on its merits.
    const verdict = decide(
      input({
        changeSet: changeSet({
          authorshipType: 'AGENT',
          agentOperator: 'operator-1',
          source: 'PREFLIGHT',
        }),
        scoreResult: scored(0),
      }),
    );

    expect(verdict.action).toBe('ALLOW');
    expect(verdict.reasonCodes).not.toContain('AGENT_CONTAINMENT');
  });

  it('leaves a human change alone whatever its operator field says', () => {
    const verdict = decide(
      input({
        changeSet: changeSet({ authorshipType: 'HUMAN', agentOperator: 'UNRESOLVED' }),
        scoreResult: scored(0),
      }),
    );

    expect(verdict.action).toBe('ALLOW');
  });

  it('does not claim credit for an ASK the threshold already produced', () => {
    const verdict = decide(input({ changeSet: agentChange(), scoreResult: scored(0.5) }));

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.THRESHOLD);
    expect(verdict.reasonCodes).not.toContain('AGENT_CONTAINMENT');
  });

  it('cannot loosen a BLOCK', () => {
    expect(decide(input({ changeSet: agentChange(), scoreResult: scored(0.9) })).action).toBe(
      'BLOCK',
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Step 7: the REQUIRE_APPROVAL floor (Req 10.8)                              */
/* -------------------------------------------------------------------------- */

describe('REQUIRE_APPROVAL floor (Req 10.8)', () => {
  it('raises ALLOW to ASK', () => {
    const verdict = decide(
      input({
        policyMatches: [policyMatch('REQUIRE_APPROVAL', 'two-person-rule')],
        scoreResult: scored(0),
      }),
    );

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.POLICY_REQUIRE_APPROVAL);
    expect(verdict.reasonCodes).toContain('POLICY_REQUIRE_APPROVAL');
    expect(verdict.matchedRules).toEqual(['two-person-rule']);
  });

  it('cannot loosen a BLOCK', () => {
    const verdict = decide(
      input({
        policyMatches: [policyMatch('REQUIRE_APPROVAL', 'two-person-rule')],
        scoreResult: scored(0.9),
      }),
    );

    expect(verdict.action).toBe('BLOCK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.THRESHOLD);
  });

  it('records nothing when containment already raised the verdict', () => {
    const verdict = decide(
      input({
        changeSet: agentChange(),
        policyMatches: [policyMatch('REQUIRE_APPROVAL', 'two-person-rule')],
        scoreResult: scored(0),
      }),
    );

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.AGENT_CONTAINMENT);
    expect(verdict.reasonCodes).not.toContain('POLICY_REQUIRE_APPROVAL');
  });

  it('ignores a matched ALLOW rule', () => {
    const verdict = decide(
      input({ policyMatches: [policyMatch('ALLOW', 'blessed')], scoreResult: scored(0.5) }),
    );

    expect(verdict.action).toBe('ASK');
    expect(verdict.matchedRules).toEqual(['blessed']);
  });
});

/* -------------------------------------------------------------------------- */
/* Context stamps and component diagnostics (Req 3.5, 6.5, 17.4, 19)          */
/* -------------------------------------------------------------------------- */

describe('reason-code stamps (Req 3.5, 17.4)', () => {
  it('stamps PARTIAL_CONTEXT on a scored verdict', () => {
    const verdict = decide(
      input({
        contract: contract({ contextCompleteness: completeness(true) }),
        scoreResult: scored(0.5),
      }),
    );

    expect(verdict.reasonCodes).toContain('PARTIAL_CONTEXT');
  });

  it('stamps PARTIAL_CONTEXT on a failure path too', () => {
    const verdict = decide(
      input({
        contract: contract({ contextCompleteness: completeness(true) }),
        engineError: true,
      }),
    );

    expect(verdict.action).toBe('ASK');
    expect(verdict.reasonCodes).toEqual(['ENGINE_ERROR', 'PARTIAL_CONTEXT']);
  });

  it('leaves PARTIAL_CONTEXT off a complete contract', () => {
    expect(decide(input()).reasonCodes).not.toContain('PARTIAL_CONTEXT');
  });

  it('stamps PREFLIGHT from the Change_Set source and lets the caller override it', () => {
    const preflight = decide(input({ changeSet: changeSet({ source: 'PREFLIGHT' }) }));
    const overridden = decide(input({ preflight: true }));

    expect(preflight.preflight).toBe(true);
    expect(preflight.reasonCodes).toContain('PREFLIGHT');
    expect(overridden.preflight).toBe(true);
    expect(decide(input()).preflight).toBe(false);
    expect(decide(input()).reasonCodes).not.toContain('PREFLIGHT');
  });
});

describe('component diagnostics (Req 6.5, 19)', () => {
  it('propagates a spend-guard denial so the dashboard can count it', () => {
    const verdict = decide(
      input({
        scoreResult: scored(0.5, {
          criteria: { value: EXCLUDED, reason: 'LLM_BUDGET_EXHAUSTED' },
        }),
      }),
    );

    expect(verdict.reasonCodes).toContain('LLM_BUDGET_EXHAUSTED');
    expect(verdict.componentScores.criteria).toEqual({
      value: 'EXCLUDED',
      reason: 'LLM_BUDGET_EXHAUSTED',
    });
  });

  it('propagates the daily cap, a timeout, and an unavailable blast radius', () => {
    const verdict = decide(
      input({
        scoreResult: scored(0.5, {
          scope: { value: EXCLUDED, reason: 'LLM_DAILY_CAP' },
          criteria: { value: EXCLUDED, reason: 'LLM_TIMEOUT' },
          blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
        }),
      }),
    );

    expect(verdict.reasonCodes).toEqual([
      'LLM_DAILY_CAP',
      'LLM_TIMEOUT',
      'BLAST_RADIUS_UNAVAILABLE',
    ]);
  });

  it('propagates the deterministic fallback from the component reason, its detail, or the floor', () => {
    const fromReason = decide(
      input({
        scoreResult: scored(0.5, { criteria: { value: 0.2, reason: COVERAGE_FALLBACK_REASON } }),
      }),
    );
    const fromDetail = decide(
      input({
        scoreResult: scored(0.5, {
          criteria: { value: 0.2, detail: { reasonCodes: [COVERAGE_FALLBACK_REASON] } },
        }),
      }),
    );
    const fromFloor = decide(
      input({ scoreResult: { ...scored(0.5), coverageFallbackFloorApplied: true } }),
    );

    expect(fromReason.reasonCodes).toEqual([COVERAGE_FALLBACK_REASON]);
    expect(fromDetail.reasonCodes).toEqual([COVERAGE_FALLBACK_REASON]);
    expect(fromFloor.reasonCodes).toEqual([COVERAGE_FALLBACK_REASON]);
    expect(fromFloor.coverageFallbackFloorApplied).toBe(true);
  });

  it('does not restate a component exclusion as an engine error or an unavailable score', () => {
    const verdict = decide(
      input({
        scoreResult: scored(0.5, {
          scope: { value: EXCLUDED, reason: 'ENGINE_ERROR' },
          criteria: { value: EXCLUDED, reason: 'SCORE_UNAVAILABLE' },
        }),
      }),
    );

    // The composite renormalized around both; the per-component reasons stay where they belong.
    expect(verdict.action).toBe('ASK');
    expect(verdict.reasonCodes).toEqual([]);
    expect(verdict.componentScores.scope.reason).toBe('ENGINE_ERROR');
    expect(verdict.componentScores.criteria.reason).toBe('SCORE_UNAVAILABLE');
  });

  it('records a code once however many steps reported it', () => {
    const verdict = decide(
      input({
        scoreResult: scored(0.5, {
          scope: { value: EXCLUDED, reason: 'LLM_TIMEOUT' },
          criteria: { value: EXCLUDED, reason: 'LLM_TIMEOUT' },
        }),
      }),
    );

    expect(verdict.reasonCodes).toEqual(['LLM_TIMEOUT']);
  });
});

/* -------------------------------------------------------------------------- */
/* Budget exhaustion never loosens (Req 6.3, 6.4, 11.5)                       */
/* -------------------------------------------------------------------------- */

describe('budget exhaustion and fallback (Req 6.3, 6.4, 11.5)', () => {
  const cfg = defaultConfiguration();
  const change = changeSet();

  const verdictFor = (components: Partial<Record<ComponentKey, ComponentResult>>) => {
    const computed = computeDriftScore(components, change, cfg);

    return decide(
      input({ cfg, scoreResult: { ...computed, components: components as DecisionScore['components'] } }),
    );
  };

  it('is no looser with a cheap fallback score than with the component excluded', () => {
    const excluded = verdictFor({
      scope: { value: 0.9 },
      criteria: { value: EXCLUDED, reason: 'LLM_BUDGET_EXHAUSTED' },
      blast: { value: 0.9 },
    });
    const fallback = verdictFor({
      scope: { value: 0.9 },
      criteria: { value: 0.05, reason: COVERAGE_FALLBACK_REASON },
      blast: { value: 0.9 },
    });

    expect(excluded.action).toBe('BLOCK');
    expect(isAtLeastAsRestrictive(fallback.action, excluded.action)).toBe(true);
    expect(fallback.reasonCodes).toContain(COVERAGE_FALLBACK_REASON);
  });

  it('asks rather than allows when exhaustion leaves no component at all', () => {
    const verdict = verdictFor({
      scope: { value: EXCLUDED, reason: 'SCORE_UNAVAILABLE' },
      criteria: { value: EXCLUDED, reason: 'LLM_DAILY_CAP' },
      blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
    });

    expect(verdict.driftScore).toBe('UNAVAILABLE');
    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.SCORE_UNAVAILABLE);
    expect(verdict.reasonCodes).toEqual(
      expect.arrayContaining(['SCORE_UNAVAILABLE', 'LLM_DAILY_CAP', 'BLAST_RADIUS_UNAVAILABLE']),
    );
  });
});

/* -------------------------------------------------------------------------- */
/* What the Verdict records (Req 9.5, 18.2)                                   */
/* -------------------------------------------------------------------------- */

describe('recorded Verdict fields (Req 9.5, 18.2)', () => {
  it('carries the identity, versions, and hashes the audit trail needs', () => {
    const verdict = decide(input({ scoreResult: scored(0.5), surface: 'MCP' }));

    expect(verdict).toMatchObject({
      id: VERDICT_ID,
      createdAt: CREATED_AT,
      surface: 'MCP',
      contractVersion: 3,
      contractHash: CONTRACT_HASH,
      changeSetHash: CHANGE_SET_HASH,
      configVersion: 1,
      authorshipType: 'HUMAN',
      coverageProvider: 'FORGE_LLM',
      coverageModel: 'claude-haiku-5-5',
      coverageFallbackFloorApplied: false,
    });
  });

  it('renders every Component_Score JSON-safely and drops the component detail', () => {
    const verdict = decide(
      input({
        scoreResult: {
          driftScore: 0.5,
          components: {
            scope: { value: 0.25, detail: { unmatchedPaths: ['src/other/x.ts'] } },
            blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
          },
        },
      }),
    );

    expect(verdict.componentScores).toEqual({
      scope: { value: 0.25 },
      criteria: { value: 'EXCLUDED', reason: 'SCORE_UNAVAILABLE' },
      blast: { value: 'EXCLUDED', reason: 'BLAST_RADIUS_UNAVAILABLE' },
    });
  });

  it('records an unknown coverage provider or surface as the safe reading', () => {
    const verdict = decide(
      input({
        surface: 'ELSEWHERE' as DecisionInput['surface'],
        scoreResult: {
          driftScore: 0.5,
          coverageProvider: 'ROVO' as DecisionScore['coverageProvider'],
          coverageModel: '   ',
        },
      }),
    );

    expect(verdict.surface).toBe('ASYNC');
    expect(verdict.coverageProvider).toBe('EXCLUDED');
    expect(verdict.coverageModel).toBeUndefined();
  });

  it('clamps and normalizes recorded Component_Scores', () => {
    expect(
      recordComponentScores({
        scope: { value: 1.4 },
        criteria: { value: Number.NaN, reason: 'LLM_INVALID_RESPONSE' },
        blast: { value: -3 },
      }),
    ).toEqual({
      scope: { value: 1 },
      criteria: { value: 'EXCLUDED', reason: 'LLM_INVALID_RESPONSE' },
      blast: { value: 0 },
    });

    expect(recordComponentScores(undefined)).toEqual({
      scope: { value: 'EXCLUDED', reason: 'SCORE_UNAVAILABLE' },
      criteria: { value: 'EXCLUDED', reason: 'SCORE_UNAVAILABLE' },
      blast: { value: 'EXCLUDED', reason: 'SCORE_UNAVAILABLE' },
    });
  });

  it('reads an unusable Authorship_Type as the containment-safe MIXED', () => {
    const verdict = decide(
      input({
        changeSet: changeSet({
          authorshipType: 'ROBOT' as ChangeSet['authorshipType'],
          agentOperator: 'UNRESOLVED',
        }),
        scoreResult: scored(0),
      }),
    );

    expect(verdict.authorshipType).toBe('MIXED');
    expect(verdict.action).toBe('ASK');
    expect(verdict.reasonCodes).toContain('AGENT_CONTAINMENT');
  });
});

/* -------------------------------------------------------------------------- */
/* Determinism (Req 8.5, 8.7, 18.5)                                           */
/* -------------------------------------------------------------------------- */

describe('determinism (Req 8.5, 8.7, 18.5)', () => {
  const subject = (): DecisionInput =>
    input({
      contract: contract({ contextCompleteness: completeness(true) }),
      changeSet: agentChange(),
      policyMatches: [policyMatch('REQUIRE_APPROVAL', 'two-person-rule')],
      recordedVerdictCount: 4,
      scoreResult: scored(0.8, {
        criteria: { value: 0.2, reason: COVERAGE_FALLBACK_REASON },
        blast: { value: 0.6, detail: { teamCount: 3 } },
      }),
    });

  it('returns the same Verdict on repeated calls', () => {
    const first = decide(subject());
    const second = decide(subject());

    expect(second).toEqual(first);
  });

  it('returns the same Verdict through the injected engine', () => {
    expect(createDecisionEngine().decide(subject())).toEqual(decide(subject()));
  });

  it('decides the same way for an equal input built field by field', () => {
    const verdict = decide(subject());

    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe(DECIDING_RULES.CALIBRATION_CLAMP);
    expect(verdict.reasonCodes).toEqual([
      'CALIBRATION_CLAMP',
      'PARTIAL_CONTEXT',
      COVERAGE_FALLBACK_REASON,
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* Decision boundaries and reason codes together (Req 3.5, 10.3, 10.5, 10.6)  */
/* -------------------------------------------------------------------------- */

describe('decision boundaries and reason codes', () => {
  it('applies the boundaries of a non-default configuration exactly', () => {
    const cfg: DriftConfiguration = {
      ...defaultConfiguration(),
      askThreshold: 0.25,
      blockThreshold: 0.5,
    };
    const actionAt = (score: number): string =>
      decide(input({ cfg, scoreResult: scored(score) })).action;

    expect(actionAt(0.249_999)).toBe('ALLOW');
    expect(actionAt(0.25)).toBe('ASK');
    expect(actionAt(0.499_999)).toBe('ASK');
    expect(actionAt(0.5)).toBe('BLOCK');
  });

  it('clamps a score exactly at the BLOCK threshold in Calibration_Mode, but not one below it', () => {
    const atBlock = decide(input({ calibrationMode: true, scoreResult: scored(0.75) }));
    const belowBlock = decide(input({ calibrationMode: true, scoreResult: scored(0.749_999) }));

    expect(atBlock.action).toBe('ASK');
    expect(atBlock.decidingRule).toBe(DECIDING_RULES.CALIBRATION_CLAMP);
    expect(atBlock.reasonCodes).toContain('CALIBRATION_CLAMP');
    expect(belowBlock.action).toBe('ASK');
    expect(belowBlock.decidingRule).toBe(DECIDING_RULES.THRESHOLD);
    expect(belowBlock.reasonCodes).not.toContain('CALIBRATION_CLAMP');
  });

  it('keeps hard-rule BLOCKs at a score that the clamp would otherwise soften', () => {
    const protectedArea = decide(
      input({ calibrationMode: true, protectedAreaHit: true, scoreResult: scored(0.75) }),
    );
    const denied = decide(
      input({
        calibrationMode: true,
        policyMatches: [policyMatch('DENY', 'payments-protected')],
        scoreResult: scored(0.75),
      }),
    );

    expect(protectedArea.action).toBe('BLOCK');
    expect(protectedArea.decidingRule).toBe(DECIDING_RULES.PROTECTED_AREA);
    expect(denied.action).toBe('BLOCK');
    expect(denied.decidingRule).toBe('POLICY_DENY:payments-protected');
  });

  it('stamps PARTIAL_CONTEXT after the decision reason on hard-rule BLOCKs', () => {
    const partial = contract({ contextCompleteness: completeness(true) });
    const protectedArea = decide(input({ contract: partial, protectedAreaHit: true }));
    const denied = decide(
      input({ contract: partial, policyMatches: [policyMatch('DENY', 'deny-1')] }),
    );

    expect(protectedArea.reasonCodes).toEqual(['PROTECTED_AREA', 'PARTIAL_CONTEXT']);
    expect(denied.reasonCodes).toEqual(['POLICY_DENY', 'PARTIAL_CONTEXT']);
    expect(denied.decidingRule).toBe('POLICY_DENY:deny-1');
  });
});
