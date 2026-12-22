/**
 * The "budget exhausted" demo path, driven offline (spec task 35.4, Req 6.5).
 *
 * The walkthrough's cheapest scene is a configuration change: set `llmDailyCallCapPerInstall` to
 * `0` and score anything. The Forge LLM call is refused before it is made, Criteria_Coverage comes
 * from the DETERMINISTIC floor instead, and the panel shows `LLM_DAILY_CAP` next to
 * `COVERAGE_DETERMINISTIC_FALLBACK`. That is the claim this module checks, and it checks it
 * against the real code: the actual `LlmSpendGuard` over the in-memory counter store, the actual
 * coverage fallback chain inside the actual `DriftScorer`.
 *
 * Nothing here needs a site, a deployment, or a cent. A cap of `0` is unsatisfiable by
 * construction — the admission test is `calls + 1 ≤ cap`, which `0` fails on the first call, in
 * `applyReserve` and identically in the SQL store's conditional `countCall` and the KVS store's
 * sharded slices — so the denial is a property of the money model rather than of any particular
 * storage backend. The in-memory store is the reference model for exactly that semantics, which is
 * why driving it here is a real check and not a stand-in for one.
 *
 * ## What stands in for `@forge/llm`, and why that is honest
 *
 * The script runs outside the Forge sandbox, where importing `@forge/llm` throws at import time.
 * So the provider registered under `FORGE_LLM` is {@link spendGatedProvider}: the real guard in
 * front, the STUB coverage provider behind it. The substitution is behind the decision under test
 * rather than inside it — the cap refuses the reservation *before* anything downstream is reached,
 * and on the capped run the stub is never called at all, which the outcome reports as
 * `providerCalls: 0`. A reader does not have to take the refusal on trust.
 *
 * The control run is what makes the capped run mean something. The same contract, the same change
 * set, the same fixture, with the default cap of 200: the reservation is granted, the stub answers,
 * the reconciliation commits real micro-dollars to the ledger, and neither reason code appears. One
 * run showing the codes would be consistent with the chain emitting them unconditionally; two runs
 * differing only in the cap localise the cause to the cap.
 *
 * ## Determinism
 *
 * The clock is frozen at 0 and the event timestamp is a fixed instant, so the spend buckets, the
 * deadline, and the DETERMINISTIC assessment are the same on every run and every machine. The
 * reservation ids are a counter, not a random source — the core has none, and the guard takes the
 * id from the caller for precisely this reason.
 */

import {
  asScoringComponent,
  createCriteriaCoverageComponent,
} from '../src/core/coverage/criteriaCoverage';
import { createCoverageProviderRegistry } from '../src/core/coverage/registry';
import type {
  CoverageContext,
  CoverageInput,
  CoverageOutcome,
  CoverageProvider,
} from '../src/core/coverage/types';
import { defaultConfiguration, validateConfiguration } from '../src/core/config';
import { createDeadline, type Deadline } from '../src/core/deadline';
import {
  createInMemoryCounterStore,
  createLlmSpendGuard,
  staticRateTable,
  type LlmSpendGuard,
  type TokenUsage,
} from '../src/core/spend/spendGuard';
import { createBlastRadiusComponent } from '../src/core/scoring/blast';
import { createDriftScorer } from '../src/core/scoring/driftScorer';
import { scopeMismatchComponent } from '../src/core/scoring/scope';
import {
  COMPLETENESS_CATEGORIES,
  isExcluded,
  type Actor,
  type ChangeSet,
  type CompletenessEntry,
  type CompletenessCategory,
  type ComponentResult,
  type DriftConfiguration,
  type Environment,
  type IntentContract,
  type ReasonCode,
} from '../src/core/types';
import { createStubCoverageProvider, stubScripts } from '../test/support/stubCoverage';

import type { BudgetExhaustedOutcome, BudgetExhaustedRun } from './costCheck';

/* -------------------------------------------------------------------------- */
/* The two codes under test                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The spend denial a cap of zero produces, and the tag the fallback chain adds when DETERMINISTIC
 * stands in for it.
 *
 * Imported as `ReasonCode` members rather than written as string literals, so renaming either one
 * in `src/core/types.ts` breaks this file at compile time instead of turning the check into a
 * comparison against a string the app no longer uses.
 */
export const DAILY_CAP_REASON: ReasonCode = 'LLM_DAILY_CAP';
export const DETERMINISTIC_FALLBACK_REASON: ReasonCode = 'COVERAGE_DETERMINISTIC_FALLBACK';

/** Both codes the demo path has to show, in the order the chain emits them. */
export const REQUIRED_REASON_CODES: readonly ReasonCode[] = Object.freeze([
  DAILY_CAP_REASON,
  DETERMINISTIC_FALLBACK_REASON,
]);

/* -------------------------------------------------------------------------- */
/* Fixed request facts                                                        */
/* -------------------------------------------------------------------------- */

/** The installation the runs are billed to: one value, so both land in the same day bucket. */
export const COST_CHECK_INSTALLATION_ID = 'cost-check';

/** The environment the ledger is kept under. Not production: nothing here is a real install. */
export const COST_CHECK_ENVIRONMENT: Environment = 'development';

/**
 * The instant that names the buckets and stamps the reservations.
 *
 * From a constant, never the clock: `spend:{env}:2026-03` and `calls:{install}:2026-03-01` have to
 * be the same keys on every run for the committed figures below to be comparable.
 */
export const COST_CHECK_INSTANT = '2026-03-01T09:00:00.000Z';

/** Frozen, so a case's coverage allotment cannot depend on how long the process has been alive. */
const frozenClock = (): number => 0;

const RETRIEVED: CompletenessEntry = { state: 'RETRIEVED', reason: null };

const completeness = (): Record<CompletenessCategory, CompletenessEntry> =>
  Object.fromEntries(COMPLETENESS_CATEGORIES.map((category) => [category, RETRIEVED])) as Record<
    CompletenessCategory,
    CompletenessEntry
  >;

/**
 * A minimal, in-scope, human-authored change against a two-criterion contract.
 *
 * Deliberately boring. The demo path under test is about *which provider answered and why*, not
 * about the score, so the fixture is the one least likely to produce a verdict that distracts: the
 * changed path is inside the declared area, so Scope_Mismatch is 0, and the stub answers
 * `ADDRESSED` for every criterion, so the uncapped control scores 0 for coverage too.
 */
export const costCheckContract = (): IntentContract => ({
  workItemKey: 'IDG-COST-1',
  version: 1,
  contentHash: 'c0stc4eck0000000000000000000000000000000000000000000000000000cafe',
  status: 'OK',
  intentSources: [
    {
      ref: 'https://example.invalid/browse/IDG-COST-1',
      category: 'WORK_ITEM',
      title: 'Record the Forge LLM spend check',
      retrievedAt: COST_CHECK_INSTANT,
    },
  ],
  acceptanceCriteria: [
    {
      id: 'AC-1',
      text: 'The monthly spend ledger is reconciled against the developer console figure.',
      sourceRef: 'https://example.invalid/browse/IDG-COST-1',
    },
    {
      id: 'AC-2',
      text: 'A refused Forge LLM call degrades criteria coverage instead of failing the verdict.',
      sourceRef: 'https://example.invalid/browse/IDG-COST-1',
    },
  ],
  declaredAreas: [
    {
      kind: 'PATH_GLOB',
      value: 'src/core/spend/**',
      sourceRef: 'https://example.invalid/browse/IDG-COST-1',
    },
  ],
  dependencies: [],
  goals: [],
  priorDecisionRecordIds: [],
  contextCompleteness: { categories: completeness(), partial: false },
  assembledAt: COST_CHECK_INSTANT,
});

export const costCheckChangeSet = (): ChangeSet => ({
  changeSetHash: 'd1ffc0st0000000000000000000000000000000000000000000000000000beef',
  workItemKey: 'IDG-COST-1',
  changedPaths: ['src/core/spend/spendGuard.ts'],
  diffSummary: 'reconcile the monthly ledger against the console figure',
  commitMessages: ['reconcile the monthly ledger'],
  authorAccountId: 'cost-check-operator',
  authorshipType: 'HUMAN',
  agentOperator: null,
  source: 'PREFLIGHT',
});

const COST_CHECK_ACTOR: Actor = { accountId: 'cost-check-operator', origin: 'HUMAN_UI' };

/* -------------------------------------------------------------------------- */
/* The spend-gated provider                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The token usage the scripted call reports back, so the control run's reconciliation commits a
 * real, priced amount rather than its worst case.
 *
 * At the default static Haiku rates these numbers price at exactly 1 000 micro-dollars
 * ($0.0005 of input plus $0.0005 of output), which is a figure a reader can check by hand against
 * `cost()` and which makes the committed total in the verification record unambiguous.
 */
export const SCRIPTED_USAGE: TokenUsage = Object.freeze({ inputTokens: 1_000, outputTokens: 200 });

/**
 * `FORGE_LLM`, with the money path real and the model path scripted.
 *
 * The order is the adapter's order (`src/adapters/llm/forgeLlmProvider.ts`): price and reserve
 * first, and return the denial reason as a coverage failure when the guard refuses — which is what
 * the fallback chain reads to tag the DETERMINISTIC answer. Only a granted reservation reaches the
 * assessment, and every granted reservation is reconciled, so the ledger this leaves behind is the
 * ledger a real run would leave.
 */
export const spendGatedProvider = (options: {
  readonly cfg: DriftConfiguration;
  readonly guard: LlmSpendGuard;
  readonly behind: CoverageProvider;
  /** Token usage the scripted call reports. Defaults to {@link SCRIPTED_USAGE}. */
  readonly usage?: TokenUsage;
}): CoverageProvider => ({
  kind: 'FORGE_LLM',
  assess: async (
    input: CoverageInput,
    deadline: Deadline,
    ctx: CoverageContext,
  ): Promise<CoverageOutcome> => {
    const reservation = await options.guard.reserve(
      {
        model: options.cfg.forgeLlmDefaultModel,
        maxInputTokens: options.cfg.llmMaxInputTokens,
        maxOutputTokens: options.cfg.llmMaxOutputTokens,
      },
      {
        installationId: ctx.installationId,
        environment: ctx.environment,
        eventTimestamp: ctx.eventTimestamp,
      },
    );

    if (!reservation.granted) {
      // No call, no egress, and the reason travels on as the coverage failure the chain reads.
      return { ok: false, reason: reservation.reason };
    }

    const outcome = await options.behind.assess(input, deadline, ctx);
    // Always, on every branch: an unreconciled reservation holds its worst case until the TTL
    // reclaims it, which would leave the ledger reading higher than the app actually spent.
    await options.guard.reconcile(reservation, options.usage ?? SCRIPTED_USAGE);

    return outcome;
  },
});

/* -------------------------------------------------------------------------- */
/* One run                                                                    */
/* -------------------------------------------------------------------------- */

/** What one scoring run reports back about its coverage component and its ledger. */
export interface DemoPathRun extends BudgetExhaustedRun {
  readonly dailyCallCap: number;
  /** Reason codes from the Criteria_Coverage component's detail, in emission order. */
  readonly reasonCodes: readonly ReasonCode[];
  /** `DETERMINISTIC` on the capped run, `FORGE_LLM` on the control. */
  readonly coverageProvider: string;
  /** The component's own `reason`, which is how the primary failure reaches the Verdict. */
  readonly componentReason?: ReasonCode;
  /** True when the chain substituted the DETERMINISTIC floor. */
  readonly fallbackApplied: boolean;
  /** The composite Drift_Score, reported so a degraded path is visibly not a failed one. */
  readonly driftScore: number | 'UNAVAILABLE';
  /** The coverage component's own score, or null when it was EXCLUDED. */
  readonly coverageScore: number | null;
}

/** Both runs and the verdict on the pair, as `checkBudgetExhaustedPath` reports them. */
export interface DemoPathOutcome extends BudgetExhaustedOutcome {
  readonly capped: DemoPathRun;
  readonly uncapped: DemoPathRun;
  readonly missingReasonCodes: readonly ReasonCode[];
}

/** The coverage detail the component records, read defensively — it is typed as `unknown`. */
const coverageDetail = (
  result: ComponentResult,
): {
  readonly reasonCodes: readonly ReasonCode[];
  readonly coverageProvider: string;
  readonly fallbackApplied: boolean;
} => {
  const detail = result.detail;
  if (detail == null || typeof detail !== 'object') {
    return { reasonCodes: [], coverageProvider: 'UNKNOWN', fallbackApplied: false };
  }

  const record = detail as {
    reasonCodes?: readonly ReasonCode[];
    coverageProvider?: string;
    coverageFallbackApplied?: boolean;
  };

  return {
    reasonCodes: Array.isArray(record.reasonCodes) ? record.reasonCodes : [],
    coverageProvider:
      typeof record.coverageProvider === 'string' ? record.coverageProvider : 'UNKNOWN',
    fallbackApplied: record.coverageFallbackApplied === true,
  };
};

/**
 * Scores the fixture once, with `FORGE_LLM` configured and the given daily call cap.
 *
 * Everything between the registry and the composite is the shipped code. Only two things are
 * supplied: the provider behind the spend gate, and a blast-radius resolver that reports no
 * cross-team reach, so the composite is decided by scope and coverage alone.
 */
export const runDemoPath = async (dailyCallCap: number): Promise<DemoPathRun> => {
  const cfg: DriftConfiguration = {
    ...defaultConfiguration(),
    llmDailyCallCapPerInstall: dailyCallCap,
  };

  // The caps are a configuration edit on the demo site, so the edited configuration has to be one
  // the admin page would have accepted — including the rule that `llmStaticRates` prices both
  // configured models, which is what makes the worst case below computable at all (Req 9.2). A
  // cap of 0 is deliberately valid: `llmDailyCallCapPerInstall` is a non-negative integer, and 0
  // is the documented way to switch Forge LLM calls off.
  const invalid = validateConfiguration(cfg, COST_CHECK_ENVIRONMENT);
  if (invalid.length > 0) {
    throw new Error(
      `the cost check configuration is not one the admin page would accept: ${invalid
        .map((error) => error.field)
        .join(', ')}`,
    );
  }

  const store = createInMemoryCounterStore();
  let reservations = 0;
  const guard = createLlmSpendGuard({
    store,
    cfg,
    rates: () => staticRateTable(cfg),
    newReservationId: () => {
      reservations += 1;
      return `cost-check-${reservations}`;
    },
  });

  // Scripted as a `FORGE_LLM` answer, not a `STUB` one: the control run stands in for the call a
  // demo site really makes, and `coverageProvider` on the Verdict is part of what is being read.
  const stub = createStubCoverageProvider({
    script: stubScripts.uniform('ADDRESSED', {
      provider: 'FORGE_LLM',
      model: cfg.forgeLlmDefaultModel,
    }),
  });
  const registry = createCoverageProviderRegistry({
    environment: COST_CHECK_ENVIRONMENT,
    allowTestProviders: true,
  });
  registry.register('FORGE_LLM', () => spendGatedProvider({ cfg, guard, behind: stub }));

  const ctx: CoverageContext = {
    installationId: COST_CHECK_INSTALLATION_ID,
    environment: COST_CHECK_ENVIRONMENT,
    eventTimestamp: COST_CHECK_INSTANT,
  };

  const scorer = createDriftScorer([
    scopeMismatchComponent,
    asScoringComponent(createCriteriaCoverageComponent({ registry }), ctx),
    // No cross-team reach, and the graph said so rather than declining to answer: `EMPTY` scores
    // 0, where `POSSIBLY_OMITTED` would exclude the component and change the composite (Req 7.4).
    createBlastRadiusComponent({
      resolve: async () => ({
        impactedTeams: [],
        dependents: [],
        ownership: { state: 'EMPTY', reason: null },
        dependencies: { state: 'EMPTY', reason: null },
      }),
    }),
  ]);

  const deadline = createDeadline(0, cfg.panelBudgetMs, frozenClock);
  const result = await scorer.score(
    costCheckContract(),
    costCheckChangeSet(),
    cfg,
    deadline,
    COST_CHECK_ACTOR,
  );

  const criteria = result.components.criteria;
  const detail = coverageDetail(criteria);
  const usage = await guard.usage({
    environment: COST_CHECK_ENVIRONMENT,
    month: COST_CHECK_INSTANT.slice(0, 7),
  });

  return {
    dailyCallCap,
    reasonCodes: detail.reasonCodes,
    coverageProvider: detail.coverageProvider,
    ...(criteria.reason === undefined ? {} : { componentReason: criteria.reason }),
    fallbackApplied: detail.fallbackApplied,
    providerCalls: stub.callCount(),
    // Committed plus outstanding, which is the quantity the budget bounds. On a run that
    // reconciled cleanly the outstanding half is zero, and saying so is the point.
    committedUsd: usage.monthToDateUsd + usage.reservedUsd,
    driftScore: result.driftScore,
    coverageScore: isExcluded(criteria.value) ? null : criteria.value,
  };
};

/* -------------------------------------------------------------------------- */
/* The check                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Runs the capped path and its control, and reports whether the demo path holds (Req 6.5).
 *
 * It holds when the capped run carries **both** required codes and the control run carries
 * **neither**. The second half is not decoration: without it, a chain that tagged every answer
 * `COVERAGE_DETERMINISTIC_FALLBACK` would pass.
 */
export const checkBudgetExhaustedPath = async (): Promise<DemoPathOutcome> => {
  const capped = await runDemoPath(0);
  const uncapped = await runDemoPath(defaultConfiguration().llmDailyCallCapPerInstall);

  const carried = new Set<string>(capped.reasonCodes);
  const missingReasonCodes = REQUIRED_REASON_CODES.filter((code) => !carried.has(code));
  const controlIsClean = !REQUIRED_REASON_CODES.some((code) =>
    uncapped.reasonCodes.includes(code),
  );

  return {
    dailyCallCap: 0,
    capped,
    uncapped,
    missingReasonCodes,
    ok: missingReasonCodes.length === 0 && controlIsClean && capped.providerCalls === 0,
  };
};
