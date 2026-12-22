/**
 * Replaying one labelled case through the app's real decision path (Req 20.2, 20.4, 20.6).
 *
 * This is the module that makes the harness a measurement rather than a re-implementation. The
 * pipeline it drives is the production one, component for component:
 *
 * ```
 * scopeMismatchComponent                    (Req 5)
 * createCriteriaCoverageComponent → STUB    (Req 6, fixtures per Req 20.4)
 * createBlastRadiusComponent → static facts (Req 7)
 *      ↓ createDriftScorer
 * computeDriftScore                         (Req 8)
 *      ↓
 * decide                                    (Req 10, 11)
 * ```
 *
 * Only two things are substituted, and both are substituted at the seam the app already has for
 * them. The coverage provider is `STUB`, resolved through the same
 * {@link createCoverageProviderRegistry} the composition root uses, answering from the recorded
 * fixtures (Req 20.4). The Teamwork Graph resolver is {@link staticBlastResolver}, answering from
 * the graph facts recorded on the case (Req 7.1). Everything between them is the shipped code:
 * the fallback chain, the fallback floor, the renormalization, the authorship uplift, the policy
 * matcher, the protected-area override, the blast-radius floor, the threshold map, and the floor
 * discipline.
 *
 * ## No Forge, by construction
 *
 * Imports reach `src/core/**`, `test/support/stubCoverage.ts`, and this directory. Nothing imports
 * `src/container.ts` or `src/index.ts`: `@forge/llm` builds its client at import time and reading
 * the Forge runtime outside a sandbox throws `Forge runtime not found`, so a single import of the
 * composition root would make `npm run eval` impossible to run locally (Req 20.6). `harness.ts`
 * asserts the require cache is free of `@forge/*` so a later refactor cannot quietly reintroduce
 * one.
 *
 * ## Determinism
 *
 * Time is injected and frozen. {@link createDeadline} is opened at reading 0 against a clock that
 * always answers 0, so every case runs with its whole surface budget intact and no case can be
 * decided differently because the machine was busy (Req 20.5). The STUB's timeout script elapses
 * the caller's clock only when an `onElapse` hook is wired, and none is — a fault case reports
 * `LLM_TIMEOUT` without moving the shared deadline, which is what keeps the fallback path
 * reproducible. `eventTimestamp` is the case's own fixed instant, never a wall-clock read.
 */

import { assessCriteria, coverageScore } from '../src/core/coverage/deterministic';
import {
  asScoringComponent,
  buildCoverageInput,
  createCriteriaCoverageComponent,
} from '../src/core/coverage/criteriaCoverage';
import type { CoverageContext } from '../src/core/coverage/types';
import { createCoverageProviderRegistry } from '../src/core/coverage/registry';
import { createDeadline, surfaceBudgetMs } from '../src/core/deadline';
import { decide, recordComponentScores, type DecisionInput } from '../src/core/decisionEngine';
import { matchPolicyRules, protectedAreaHit } from '../src/core/policy';
import { createBlastRadiusComponent } from '../src/core/scoring/blast';
import { createDriftScorer } from '../src/core/scoring/driftScorer';
import { scopeMismatchComponent } from '../src/core/scoring/scope';
import type {
  ComponentKey,
  CoverageProviderKind,
  DriftConfiguration,
  DriftScoreValue,
  ReasonCode,
  RecordedComponentScore,
  Verdict,
  VerdictAction,
} from '../src/core/types';
import {
  createStubCoverageProvider,
  type StubCoverageProvider,
  type StubCoverageScript,
} from '../test/support/stubCoverage';

import { fixtureKeyOf, staticBlastResolver } from './dataset/index';
import type { CaseCondition, DatasetCase, DriftCategory, DriftLabel } from './dataset/types';

/* -------------------------------------------------------------------------- */
/* Fixed request facts                                                        */
/* -------------------------------------------------------------------------- */

/**
 * The installation every case is scored under.
 *
 * One value for the whole run, because the only thing `installationId` reaches is the spend
 * guard's daily-call bucket, and the harness never calls a billable provider (Req 20.3).
 */
export const HARNESS_INSTALLATION_ID = 'eval-harness';

/**
 * The clock every case runs on: frozen at 0.
 *
 * Not a wall clock and not a counter. A counter would make a case's coverage allotment depend on
 * how many cases ran before it, which is exactly the kind of cross-case coupling Req 20.5 rules
 * out.
 */
const frozenClock = (): number => 0;

/* -------------------------------------------------------------------------- */
/* One replayed case                                                          */
/* -------------------------------------------------------------------------- */

/** What a replay produces: the ground truth it was measured against, and the Verdict it reached. */
export interface CaseOutcome {
  readonly caseId: string;
  readonly scenario: string;
  readonly label: DriftLabel;
  readonly driftCategory: DriftCategory;
  readonly conditions: readonly CaseCondition[];
  readonly expectedAction: VerdictAction;
  readonly expectedReasonCodes: readonly ReasonCode[];

  readonly action: VerdictAction;
  readonly driftScore: DriftScoreValue;
  /** The score handed to the Authorship_Risk_Adjuster; `driftScore >= this` always (Req 8.4). */
  readonly preAdjustmentScore: DriftScoreValue;
  readonly componentScores: Readonly<Record<ComponentKey, RecordedComponentScore>>;
  readonly decidingRule: string;
  readonly reasonCodes: readonly ReasonCode[];
  /** Required codes the Verdict did not carry; empty on agreement. */
  readonly missingReasonCodes: readonly ReasonCode[];
  readonly coverageProvider: CoverageProviderKind | 'EXCLUDED';
  readonly coverageFallbackFloorApplied: boolean;
  readonly matchedRules: readonly string[];
}

/** The STUB provider and the per-case scripts it answers from. */
export interface CoverageFixtures {
  readonly provider: StubCoverageProvider;
}

/**
 * Builds the STUB provider over a whole dataset's scripts.
 *
 * One provider for the run rather than one per case, so {@link StubCoverageProvider.calls} records
 * every assessment in one place and a test can assert that each case really reached it. The
 * per-case key is bound at score time with `forKey`, because `CoverageProvider.assess` is handed
 * the redacted input and deliberately not the hashes.
 */
export const createCoverageFixtures = (
  scripts: Readonly<Record<string, StubCoverageScript>>,
): CoverageFixtures => ({
  provider: createStubCoverageProvider({ fixtures: scripts }),
});

/**
 * A replayed case with the two things the counterfactual report needs beside its outcome: the
 * Verdict the decision chain reached, and the exact input it was reached from (Req 25.1, 20.2).
 *
 * `decisionInput` is the object `decide` was handed, not a reconstruction of it, so the
 * Counterfactual_Analyzer starts from the same contract, Change_Set, scores, and configuration the
 * app decided on. The service does the same: it passes the analyzer its own `decisionInput`.
 */
export interface ReplayedCase {
  readonly outcome: CaseOutcome;
  readonly verdict: Verdict;
  readonly decisionInput: DecisionInput;
}

/**
 * Replays one case and returns the Verdict the app reached, with the input it decided on
 * (Req 20.2).
 *
 * The registry is built per case so the STUB factory can close over that case's fixture key. It is
 * cheap — a `Map` with two entries — and it keeps the substitution honest: the configuration still
 * names `STUB`, the registry still resolves it, and a case whose key had no script would reach the
 * provider's strict default rather than silently scoring 0.
 *
 * No coverage cache is wired. Every case has a distinct `(contractHash, changeSetHash)` pair, so a
 * cache could never hit across cases, and leaving it out means every case demonstrably reaches the
 * fixture.
 */
export const replayCase = async (
  one: DatasetCase,
  cfg: DriftConfiguration,
  fixtures: CoverageFixtures,
  environment: Parameters<typeof createCoverageProviderRegistry>[0]['environment'],
): Promise<ReplayedCase> => {
  const boundProvider = fixtures.provider.forKey(fixtureKeyOf(one));
  const registry = createCoverageProviderRegistry({ environment, allowTestProviders: true });

  registry.register('STUB', () => boundProvider);

  const ctx: CoverageContext = {
    installationId: HARNESS_INSTALLATION_ID,
    environment,
    eventTimestamp: one.createdAt,
  };

  const scorer = createDriftScorer([
    scopeMismatchComponent,
    asScoringComponent(createCriteriaCoverageComponent({ registry }), ctx),
    createBlastRadiusComponent(staticBlastResolver(one)),
  ]);

  const deadline = createDeadline(0, surfaceBudgetMs(one.surface, cfg), frozenClock);
  const scoreResult = await scorer.score(one.contract, one.changeSet, cfg, deadline, one.actor);

  const decisionInput: DecisionInput = {
    contract: one.contract,
    changeSet: one.changeSet,
    scoreResult,
    cfg,
    policyMatches: matchPolicyRules(one.changeSet, one.policyRules).matches,
    protectedAreaHit: protectedAreaHit(one.changeSet, one.protectedAreas),
    // Past `calibrationMinimum`, as the dataset records: a run whose BLOCKs were silently clamped
    // to ASK would measure the Calibration_Mode rule rather than the scoring (Req 10.6).
    recordedVerdictCount: one.recordedVerdictCount,
    verdictId: one.verdictId,
    createdAt: one.createdAt,
    surface: one.surface,
  };

  const verdict = decide(decisionInput);

  const carried = new Set(verdict.reasonCodes);

  const outcome: CaseOutcome = {
    caseId: one.id,
    scenario: one.scenario,
    label: one.label,
    driftCategory: one.driftCategory,
    conditions: one.conditions,
    expectedAction: one.expectedAction,
    expectedReasonCodes: one.expectedReasonCodes,

    action: verdict.action,
    driftScore: verdict.driftScore,
    preAdjustmentScore: scoreResult.preAdjustmentScore,
    componentScores: recordComponentScores(scoreResult.components),
    decidingRule: verdict.decidingRule,
    reasonCodes: verdict.reasonCodes,
    missingReasonCodes: Object.freeze(
      one.expectedReasonCodes.filter((code) => !carried.has(code)),
    ),
    coverageProvider: verdict.coverageProvider,
    coverageFallbackFloorApplied: verdict.coverageFallbackFloorApplied === true,
    matchedRules: verdict.matchedRules,
  };

  return { outcome, verdict, decisionInput };
};

/** Replays one case and returns only what it was measured as; see {@link replayCase}. */
export const scoreCase = async (
  one: DatasetCase,
  cfg: DriftConfiguration,
  fixtures: CoverageFixtures,
  environment: Parameters<typeof createCoverageProviderRegistry>[0]['environment'],
): Promise<CaseOutcome> => (await replayCase(one, cfg, fixtures, environment)).outcome;

/**
 * Replays a whole dataset with each case's Verdict and decision input, in dataset order.
 *
 * Sequential on purpose. Each case is independent, so concurrency would be safe for the scores —
 * but the STUB records its calls, and a run whose call log depended on scheduling would be one
 * fewer thing the determinism property can check (Req 20.5).
 */
export const replayCases = async (
  cases: readonly DatasetCase[],
  cfg: DriftConfiguration,
  fixtures: CoverageFixtures,
  environment: Parameters<typeof createCoverageProviderRegistry>[0]['environment'],
): Promise<readonly ReplayedCase[]> => {
  const replayed: ReplayedCase[] = [];

  for (const one of cases) {
    replayed.push(await replayCase(one, cfg, fixtures, environment));
  }

  return Object.freeze(replayed);
};

/** Replays a whole dataset, in dataset order; see {@link replayCases}. */
export const scoreCases = async (
  cases: readonly DatasetCase[],
  cfg: DriftConfiguration,
  fixtures: CoverageFixtures,
  environment: Parameters<typeof createCoverageProviderRegistry>[0]['environment'],
): Promise<readonly CaseOutcome[]> =>
  Object.freeze((await replayCases(cases, cfg, fixtures, environment)).map((one) => one.outcome));

/* -------------------------------------------------------------------------- */
/* The DETERMINISTIC coverage score, for the extra baseline                   */
/* -------------------------------------------------------------------------- */

/**
 * The Criteria_Coverage score the DETERMINISTIC provider produces for a case, or null when there
 * is nothing to assess (Req 6.2).
 *
 * Exported here rather than in `baselines.ts` because it runs the same `buildCoverageInput`
 * redaction the component does, which is the only way the baseline's number is comparable with the
 * app's.
 */
export const deterministicCoverageScore = (
  one: DatasetCase,
  cfg: DriftConfiguration,
): number | null => {
  const value = coverageScore(assessCriteria(buildCoverageInput(one.contract, one.changeSet), cfg));

  return typeof value === 'number' ? value : null;
};
