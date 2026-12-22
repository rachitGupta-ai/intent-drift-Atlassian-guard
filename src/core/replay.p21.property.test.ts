/**
 * Property 21: Decision record replay (Req 18.5).
 *
 * Design statement: *for any* stored Verdict Decision_Record, recomputing the Drift_Score from its
 * recorded Component_Scores and Drift_Configuration version reproduces the recorded Drift_Score and
 * deterministic Verdict.
 *
 * Every record under replay is produced by the *real* pipeline — `computeDriftScore`, then
 * `decide` — over generated Component_Scores, contracts, Change_Sets, configurations, and
 * post-threshold decision inputs, and is then stored the way the app stores it: as a Decision_Record
 * carrying the Verdict and nothing else. The replay is handed only that record and the
 * configuration version it cites (plus, for the exact variant, the stored contract and Change_Set).
 * No provider, store, clock, or Teamwork Graph is reachable from `replayDecision`, so a reproduced
 * Verdict is evidence that the audit trail is self-sufficient.
 *
 * The generators deliberately cover the fallback floor in all of its shapes — including the one
 * the floor most recently learned about, where Criteria_Coverage is the only contributor and a
 * DETERMINISTIC-fallback score must come out `UNAVAILABLE` rather than as a number — because that
 * is the arithmetic replay re-runs and the place a drift between scorer and replay would hide.
 *
 * Three statements are checked:
 *
 * 1. With the stored contract and Change_Set supplied, replay is exact for every record.
 * 2. With only the record and the configuration, replay is exact except where a score uplift could
 *    have come from Agent_Risk_Markers the record cannot carry; there it says `INDETERMINATE` with
 *    `AUTHORSHIP_MARKERS_UNAVAILABLE` and withholds its recomputation — never a mismatch, never a
 *    fabricated verdict, never ALLOW.
 * 3. The coverage-only fallback case re-derives an `UNAVAILABLE` score and a non-ALLOW action.
 *
 * **Validates: Requirements 18.5**
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  changeSetArb,
  driftConfigurationArb,
  intentContractArb,
  surfaceArb,
} from '../../test/arbitraries';
import { normalize } from './changeSet';
import { withContentHash } from './contractHash';
import { decide, type DecisionInput } from './decisionEngine';
import type { PolicyMatch } from './policy';
import { replayDecision, type ReplayResult } from './replay';
import { takesAuthorshipUplift } from './scoring/authorshipRisk';
import { computeDriftScore } from './scoring/driftScorer';
import {
  COVERAGE_PROVIDER_KINDS,
  EXCLUDED,
  POLICY_RULE_ACTIONS,
  type ChangeSet,
  type ComponentKey,
  type ComponentResult,
  type CoverageProviderKind,
  type DecisionRecord,
  type DriftConfiguration,
  type IntentContract,
  type ReasonCode,
  type Verdict,
} from './types';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

const CREATED_AT = '2026-03-01T09:00:00.000Z';

/* -------------------------------------------------------------------------- */
/* Generation                                                                 */
/* -------------------------------------------------------------------------- */

/** How the Criteria_Coverage component's score was produced, as it records it in `detail`. */
interface CoverageShape {
  readonly provider: CoverageProviderKind;
  readonly fallback: boolean;
  readonly model: string | undefined;
  readonly taggedReason: boolean;
}

const coverageShapeArb = (): fc.Arbitrary<CoverageShape> =>
  fc.oneof(
    // A primary provider that answered.
    fc.record({
      provider: fc.constantFrom(...COVERAGE_PROVIDER_KINDS),
      fallback: fc.constant(false),
      model: fc.option(fc.constantFrom('claude-haiku-5-5', 'claude-sonnet-5'), { nil: undefined }),
      taggedReason: fc.constant(false),
    }),
    // The DETERMINISTIC fallback, tagged the way the real chain tags it, or by flag alone.
    fc.record({
      provider: fc.constant<CoverageProviderKind>('DETERMINISTIC'),
      fallback: fc.constant(true),
      model: fc.constant<string | undefined>(undefined),
      taggedReason: fc.boolean(),
    }),
  );

/**
 * A component's score, or an exclusion carrying a reason that component can really emit.
 *
 * Reasons matter here: the decision chain copies a fixed set of component reasons onto the
 * Verdict, and replay reads `COVERAGE_DETERMINISTIC_FALLBACK` back off the Verdict to recover the
 * fallback. Only Criteria_Coverage ever emits that code, so a generator that let the scope
 * component exclude itself *because of a coverage fallback* would build records no real pipeline
 * can store.
 */
const scoreOrExclusionArb = (
  reasons: readonly ReasonCode[],
): fc.Arbitrary<ComponentResult> =>
  fc.oneof(
    fc.integer({ min: 0, max: 100 }).map((hundredths): ComponentResult => ({ value: hundredths / 100 })),
    fc
      .constantFrom(...reasons)
      .map((reason): ComponentResult => ({ value: EXCLUDED, reason })),
  );

/** A Criteria_Coverage result carrying provenance in `detail`, or an exclusion. */
const criteriaResultArb = (): fc.Arbitrary<ComponentResult> =>
  fc.oneof(
    { weight: 4, arbitrary: coverageResultArb() },
    {
      weight: 1,
      arbitrary: fc
        .constantFrom<ReasonCode>(
          'LLM_TIMEOUT',
          'LLM_INVALID_RESPONSE',
          'LLM_DISABLED',
          'LLM_BUDGET_EXHAUSTED',
          'LLM_DAILY_CAP',
          'SCORE_UNAVAILABLE',
        )
        .map((reason): ComponentResult => ({ value: EXCLUDED, reason })),
    },
  );

const coverageResultArb = (): fc.Arbitrary<ComponentResult> =>
  fc
    .tuple(fc.integer({ min: 0, max: 100 }), coverageShapeArb())
    .map(([hundredths, shape]): ComponentResult => {
      const detail: Record<string, unknown> = {
        coverageProvider: shape.provider,
        coverageFallbackApplied: shape.fallback,
        ...(shape.model === undefined ? {} : { coverageModel: shape.model }),
      };

      return shape.fallback && shape.taggedReason
        ? { value: hundredths / 100, reason: 'COVERAGE_DETERMINISTIC_FALLBACK', detail }
        : { value: hundredths / 100, detail };
    });

const componentsArb = (): fc.Arbitrary<Record<ComponentKey, ComponentResult>> =>
  fc.record({
    scope: scoreOrExclusionArb(['SCORE_UNAVAILABLE']),
    criteria: criteriaResultArb(),
    blast: scoreOrExclusionArb(['BLAST_RADIUS_UNAVAILABLE', 'SCORE_UNAVAILABLE']),
  });

const policyMatchArb = (ruleId: string): fc.Arbitrary<PolicyMatch> =>
  fc.record({
    ruleId: fc.constant(ruleId),
    action: fc.constantFrom(...POLICY_RULE_ACTIONS),
    pattern: fc.constant('src/**'),
    target: fc.constant<PolicyMatch['target']>('PATH'),
    matchedValues: fc.constant(['src/a.ts']),
  });

/** Matches for distinct rule ids, as `matchPolicyRules` returns them. */
const policyMatchesArb = (): fc.Arbitrary<PolicyMatch[]> =>
  fc
    .uniqueArray(fc.constantFrom('rule-a', 'rule-b', 'rule-c', 'rule-d'), { maxLength: 3 })
    .chain((ids) => fc.tuple(...ids.map(policyMatchArb)) as fc.Arbitrary<PolicyMatch[]>);

type DecisionFacts = Omit<DecisionInput, 'contract' | 'changeSet' | 'scoreResult' | 'cfg'>;

const decisionFactsArb = (): fc.Arbitrary<DecisionFacts> =>
  fc.record({
    policyMatches: policyMatchesArb(),
    protectedAreaHit: fc.boolean(),
    calibrationMode: fc.option(fc.boolean(), { nil: undefined }),
    blastTeamCount: fc.option(fc.nat({ max: 10 }), { nil: undefined }),
    budgetExceeded: fc.boolean(),
    engineError: fc.boolean(),
    verdictId: fc.uuid(),
    createdAt: fc.constant(CREATED_AT),
    surface: surfaceArb(),
  });

interface Stored {
  readonly cfg: DriftConfiguration;
  readonly contract: IntentContract;
  /** Normalized, so its `changeSetHash` is the real hash of its content (Req 4.6). */
  readonly changeSet: ChangeSet;
  readonly verdict: Verdict;
  readonly record: DecisionRecord;
}

/** Runs the real scorer and decision chain, then stores the Verdict as a Decision_Record. */
const store = (
  cfg: DriftConfiguration,
  contract: IntentContract,
  draft: ChangeSet,
  components: Record<ComponentKey, ComponentResult>,
  facts: DecisionFacts,
): Stored => {
  const changeSet = normalize(draft);
  const hashed = withContentHash(contract);
  const score = computeDriftScore(components, changeSet, cfg);

  const verdict = decide({
    ...facts,
    contract: hashed,
    changeSet,
    cfg,
    scoreResult: { ...score, components },
  });

  const record: DecisionRecord = {
    id: `record-${facts.verdictId}`,
    kind: 'VERDICT',
    ...(changeSet.workItemKey === undefined ? {} : { workItemKey: changeSet.workItemKey }),
    verdict,
    preflight: verdict.preflight,
    writeBackState: 'DONE',
    actor: 'acct-p21',
    createdAt: CREATED_AT,
  };

  return { cfg, contract: hashed, changeSet, verdict, record };
};

const storedArb = (): fc.Arbitrary<Stored> =>
  fc
    .tuple(
      driftConfigurationArb({ environment: 'development' }),
      intentContractArb(),
      changeSetArb(),
      componentsArb(),
      decisionFactsArb(),
    )
    .map(([cfg, contract, changeSet, components, facts]) =>
      store(cfg, contract, changeSet, components, facts),
    );

/**
 * The coverage-only fallback case: scope and blast contribute nothing, coverage came from the
 * DETERMINISTIC fallback under a primary that is not DETERMINISTIC, and the weight on coverage is
 * positive — so the floor has to answer `UNAVAILABLE` (Req 11.5).
 */
const coverageOnlyFallbackArb = (): fc.Arbitrary<Stored> =>
  fc
    .tuple(
      driftConfigurationArb({ coverageProvider: 'FORGE_LLM' }),
      intentContractArb({ status: 'OK' }),
      changeSetArb(),
      fc.integer({ min: 0, max: 100 }),
      fc.boolean(),
      decisionFactsArb(),
    )
    .map(([generated, contract, changeSet, hundredths, tagged, facts]) => {
      const cfg: DriftConfiguration = {
        ...generated,
        disabledComponents: [],
        weights: { ...generated.weights, criteria: Math.max(generated.weights.criteria, 0.1) },
      };

      const criteria: ComponentResult = {
        value: hundredths / 100,
        ...(tagged ? { reason: 'COVERAGE_DETERMINISTIC_FALLBACK' as const } : {}),
        detail: { coverageProvider: 'DETERMINISTIC', coverageFallbackApplied: true },
      };

      return store(
        cfg,
        contract,
        changeSet,
        {
          scope: { value: EXCLUDED, reason: 'SCORE_UNAVAILABLE' },
          criteria,
          blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
        },
        facts,
      );
    });

/* -------------------------------------------------------------------------- */
/* Oracles                                                                    */
/* -------------------------------------------------------------------------- */

/** The three fields the auditability guarantee names (Req 18.5). */
const audited = (verdict: Verdict | undefined) => ({
  action: verdict?.action,
  driftScore: verdict?.driftScore,
  decidingRule: verdict?.decidingRule,
});

/** True when an Agent_Risk uplift could have moved the stored score (Req 8.3). */
const upliftPossible = ({ cfg, verdict }: Stored): boolean =>
  takesAuthorshipUplift(verdict.authorshipType) && cfg.authorshipUpliftPerMarker > 0;

const expectReproduced = (result: ReplayResult, stored: Stored): void => {
  expect(result.status).toBe('REPRODUCED');
  expect(result.reasons).toEqual([]);
  expect(result.differences).toEqual([]);
  expect(audited(result.replayed)).toEqual(audited(stored.verdict));
  expect(result.score?.driftScore).toBe(stored.verdict.driftScore);
  expect(result.safeAction).toBe(stored.verdict.action);
};

/* -------------------------------------------------------------------------- */
/* Property 21                                                                */
/* -------------------------------------------------------------------------- */

describe('Property 21: Decision record replay', () => {
  // Feature: intent-drift-guard, Property 21: Decision record replay
  it('reproduces the recorded Drift_Score, action, and deciding rule from the stored contract and Change_Set', () => {
    fc.assert(
      fc.property(storedArb(), (stored) => {
        const result = replayDecision({
          record: stored.record,
          cfg: stored.cfg,
          contract: stored.contract,
          changeSet: stored.changeSet,
        });

        expectReproduced(result, stored);
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 21: Decision record replay
  it('reproduces the record from its Component_Scores and configuration alone, or declines when markers are unrecoverable', () => {
    fc.assert(
      fc.property(storedArb(), (stored) => {
        const result = replayDecision({ record: stored.record, cfg: stored.cfg });

        if (result.status === 'REPRODUCED') {
          expectReproduced(result, stored);
          return;
        }

        // The only admissible gap: an uplift the record cannot account for. Anything else is a
        // replay that disagrees with a record it should have reproduced.
        expect(upliftPossible(stored)).toBe(true);
        expect(result.status).toBe('INDETERMINATE');
        expect(result.reasons).toEqual(['AUTHORSHIP_MARKERS_UNAVAILABLE']);
        expect(result.replayed).toBeUndefined();
        expect(result.score).toBeUndefined();
        expect(result.safeAction).not.toBe('ALLOW');
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 21: Decision record replay
  it('reproduces every record that no uplift can touch, with no Change_Set supplied', () => {
    fc.assert(
      fc.property(
        storedArb().filter((stored) => !upliftPossible(stored)),
        (stored) => {
          expectReproduced(replayDecision({ record: stored.record, cfg: stored.cfg }), stored);
        },
      ),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 21: Decision record replay
  it('re-derives UNAVAILABLE for a coverage-only fallback score, and never an ALLOW', () => {
    fc.assert(
      fc.property(
        coverageOnlyFallbackArb().filter((stored) => !upliftPossible(stored)),
        (stored) => {
          // The scorer's side of the contract: the floor adopted the coverage-excluded composite.
          expect(stored.verdict.driftScore).toBe('UNAVAILABLE');
          expect(stored.verdict.action).not.toBe('ALLOW');

          const result = replayDecision({ record: stored.record, cfg: stored.cfg });

          expectReproduced(result, stored);
          expect(result.replayed?.driftScore).toBe('UNAVAILABLE');
        },
      ),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 21: Decision record replay
  it('is deterministic and leaves the record untouched', () => {
    fc.assert(
      fc.property(storedArb(), (stored) => {
        const before = JSON.stringify(stored.record);
        const input = { record: stored.record, cfg: stored.cfg };

        const first = replayDecision(input);
        const second = replayDecision(input);

        expect(second).toEqual(first);
        expect(JSON.stringify(stored.record)).toBe(before);
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 21: Decision record replay
  it('never reads as ALLOW unless it reproduced an ALLOW', () => {
    fc.assert(
      fc.property(
        storedArb(),
        fc.constantFrom<'drift' | 'config'>('drift', 'config'),
        (stored, tamper) => {
          // Soften the stored score, or cite a configuration version the caller cannot produce.
          const record: DecisionRecord =
            tamper === 'drift'
              ? { ...stored.record, verdict: { ...stored.verdict, driftScore: 0 } }
              : stored.record;
          const cfg: DriftConfiguration =
            tamper === 'config'
              ? { ...stored.cfg, version: stored.cfg.version + 1 }
              : stored.cfg;

          const result = replayDecision({ record, cfg });

          if (result.safeAction === 'ALLOW') {
            expect(result.status).toBe('REPRODUCED');
            expect(result.replayed?.action).toBe('ALLOW');
          }
        },
      ),
      RUNS,
    );
  });

  it('replays without any provider: the module imports no coverage provider, adapter, or Forge API', () => {
    const source = readFileSync(resolve(__dirname, 'replay.ts'), 'utf8');
    const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]);

    expect(imports.length).toBeGreaterThan(0);

    for (const specifier of imports) {
      expect(specifier).not.toMatch(/^@forge\//);
      expect(specifier).not.toMatch(/adapters|services|coverage/);
    }
  });
});
