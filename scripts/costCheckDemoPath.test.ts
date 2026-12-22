/**
 * The budget-exhausted demo path, checked against the real guard and the real chain
 * (spec task 35.4, Req 6.5).
 *
 * Nothing is mocked here except the model itself. The spend guard is `createLlmSpendGuard` over
 * `createInMemoryCounterStore`, the coverage path is `assessCoverage` inside
 * `createCriteriaCoverageComponent` inside `createDriftScorer`, and the configuration is
 * `defaultConfiguration()` with one field changed — which is exactly the edit an administrator
 * makes on the demo site. What stands in for `@forge/llm` sits *behind* the spend gate, so on the
 * capped run it is never reached at all, and the test asserts that rather than assuming it.
 *
 * The pair of runs is the argument. A single run showing the two reason codes would be consistent
 * with a chain that emits them unconditionally; the control run, identical but for the cap, is what
 * localises the cause to `llmDailyCallCapPerInstall = 0`.
 *
 * No network, no clock, no site. The clock is frozen at 0 and the event timestamp is a constant, so
 * the spend buckets and the DETERMINISTIC assessment are the same on every machine.
 */

import { describe, expect, it } from 'vitest';

import { defaultConfiguration, validateConfiguration } from '../src/core/config';
import { createDeadline } from '../src/core/deadline';
import {
  cost,
  createInMemoryCounterStore,
  createLlmSpendGuard,
  staticRateTable,
} from '../src/core/spend/spendGuard';
import { REASON_CODES } from '../src/core/types';
import { createStubCoverageProvider, stubScripts } from '../test/support/stubCoverage';

import {
  COST_CHECK_ENVIRONMENT,
  COST_CHECK_INSTALLATION_ID,
  COST_CHECK_INSTANT,
  DAILY_CAP_REASON,
  DETERMINISTIC_FALLBACK_REASON,
  REQUIRED_REASON_CODES,
  SCRIPTED_USAGE,
  checkBudgetExhaustedPath,
  costCheckChangeSet,
  costCheckContract,
  runDemoPath,
  spendGatedProvider,
} from './costCheckDemoPath';

const cfg = defaultConfiguration();
const DEFAULT_CAP = cfg.llmDailyCallCapPerInstall;

/**
 * What one scripted call costs, priced by the app's own `cost()` over its own static rate table —
 * not a number this test chose. $0.0005 of input plus $0.0005 of output: 1 000 micro-dollars.
 */
const SCRIPTED_CALL_USD =
  cost(
    cfg.forgeLlmDefaultModel,
    SCRIPTED_USAGE.inputTokens,
    SCRIPTED_USAGE.outputTokens,
    cfg.llmStaticRates,
  ) ?? Number.NaN;

/* -------------------------------------------------------------------------- */
/* The two codes are the app's, not strings this test invented                */
/* -------------------------------------------------------------------------- */

describe('the reason codes under test', () => {
  it('are members of ReasonCode, so a rename breaks the build rather than the meaning', () => {
    // The constants are typed `ReasonCode` in the module, which is the compile-time half of this.
    // The runtime half is that the app's own list still contains them: a code deleted from
    // `REASON_CODES` would leave this check comparing against a vocabulary the app dropped.
    expect(REASON_CODES).toContain(DAILY_CAP_REASON);
    expect(REASON_CODES).toContain(DETERMINISTIC_FALLBACK_REASON);
    expect(REQUIRED_REASON_CODES).toEqual(['LLM_DAILY_CAP', 'COVERAGE_DETERMINISTIC_FALLBACK']);
  });
});

/* -------------------------------------------------------------------------- */
/* The fixture                                                                */
/* -------------------------------------------------------------------------- */

describe('the cost check fixture', () => {
  it('is a contract with criteria and an in-scope change, so coverage is the only variable', () => {
    const contract = costCheckContract();
    const changeSet = costCheckChangeSet();

    // Criteria are required: with none, the component is EXCLUDED before any provider or spend
    // guard is consulted, and the demo path would never be reached (Req 6.1).
    expect(contract.acceptanceCriteria.length).toBeGreaterThan(0);
    expect(contract.contextCompleteness.partial).toBe(false);
    expect(changeSet.changedPaths).toEqual(['src/core/spend/spendGuard.ts']);
    expect(changeSet.authorshipType).toBe('HUMAN');
  });

  it('runs under a configuration the admin page would accept, with the cap at zero', () => {
    const cfg = { ...defaultConfiguration(), llmDailyCallCapPerInstall: 0 };

    // A cap of 0 is deliberately valid: `llmDailyCallCapPerInstall` is a non-negative integer and
    // 0 is the documented way to switch Forge LLM calls off (Req 9.2). If validation ever
    // rejected it, the demo path would stop being configurable at all.
    expect(validateConfiguration(cfg, COST_CHECK_ENVIRONMENT)).toEqual([]);
    expect(cfg.coverageProvider).toBe('FORGE_LLM');
    expect(cfg.llmEnabled).toBe(true);
    expect(cfg.deterministicFallbackEnabled).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* The spend gate                                                             */
/* -------------------------------------------------------------------------- */

describe('spendGatedProvider', () => {
  const harness = (dailyCallCap: number) => {
    const cfg = { ...defaultConfiguration(), llmDailyCallCapPerInstall: dailyCallCap };
    const store = createInMemoryCounterStore();
    let ids = 0;
    const guard = createLlmSpendGuard({
      store,
      cfg,
      rates: () => staticRateTable(cfg),
      newReservationId: () => `test-${(ids += 1)}`,
    });
    const behind = createStubCoverageProvider({ script: stubScripts.allAddressed() });

    return { cfg, guard, behind, provider: spendGatedProvider({ cfg, guard, behind }) };
  };

  const input = {
    criteria: [{ id: 'AC-1', text: 'something is required' }],
    changedPaths: ['src/core/spend/spendGuard.ts'],
    diffSummary: 'a change',
    commitMessages: [],
    declaredAreas: [],
  };

  const ctx = {
    installationId: COST_CHECK_INSTALLATION_ID,
    environment: COST_CHECK_ENVIRONMENT,
    eventTimestamp: COST_CHECK_INSTANT,
  };

  it('reports the cap denial as a coverage failure and never reaches the model', async () => {
    const { provider, behind } = harness(0);

    const outcome = await provider.assess(input, createDeadline(0, 20_000, () => 0), ctx);

    expect(outcome).toEqual({ ok: false, reason: DAILY_CAP_REASON });
    expect(behind.callCount()).toBe(0);
  });

  it('reaches the model and commits the actual cost when the cap allows it', async () => {
    const { provider, behind, guard } = harness(DEFAULT_CAP);

    const outcome = await provider.assess(input, createDeadline(0, 20_000, () => 0), ctx);
    const usage = await guard.usage({
      environment: COST_CHECK_ENVIRONMENT,
      month: COST_CHECK_INSTANT.slice(0, 7),
    });

    expect(outcome).toMatchObject({ ok: true });
    expect(behind.callCount()).toBe(1);
    // The committed amount is the app's own price for the reported usage, not the worst case the
    // reservation held: 1 000 input tokens at 5 credits/1M × $0.10 plus 200 output tokens at
    // 5 credits/1M × $0.50, which is exactly 1 000 micro-dollars. The reservation is released.
    expect(SCRIPTED_CALL_USD).toBe(0.001);
    expect(usage.monthToDateUsd).toBe(SCRIPTED_CALL_USD);
    expect(usage.reservedUsd).toBe(0);
    expect(usage.callsTodayByInstall).toEqual({ [COST_CHECK_INSTALLATION_ID]: 1 });
  });
});

/* -------------------------------------------------------------------------- */
/* One run through the scorer                                                 */
/* -------------------------------------------------------------------------- */

describe('runDemoPath', () => {
  it('yields LLM_DAILY_CAP and COVERAGE_DETERMINISTIC_FALLBACK with the cap at zero', async () => {
    const run = await runDemoPath(0);

    // The order is the chain's: the original failure first, then the tag for the substitution.
    expect(run.reasonCodes).toEqual([DAILY_CAP_REASON, DETERMINISTIC_FALLBACK_REASON]);
    expect(run.coverageProvider).toBe('DETERMINISTIC');
    expect(run.fallbackApplied).toBe(true);
    // The primary failure also travels on `ComponentResult.reason`, which is the field the
    // decision chain propagates onto the Verdict and that survives replay.
    expect(run.componentReason).toBe(DAILY_CAP_REASON);
    expect(run.providerCalls).toBe(0);
    expect(run.committedUsd).toBe(0);
  });

  it('degrades rather than loosens: the capped run still scores, and scores no lower', async () => {
    const capped = await runDemoPath(0);
    const uncapped = await runDemoPath(DEFAULT_CAP);

    // A denied LLM call must not fail the verdict (Req 6.5) and must not make it looser. The
    // DETERMINISTIC floor scores this change 0.5 where the model scored it 0, so the composite is
    // higher — stricter — not lower.
    expect(capped.coverageScore).not.toBeNull();
    expect(capped.driftScore).not.toBe('UNAVAILABLE');
    expect(Number(capped.coverageScore)).toBeGreaterThanOrEqual(Number(uncapped.coverageScore));
    expect(Number(capped.driftScore)).toBeGreaterThanOrEqual(Number(uncapped.driftScore));
  });

  it('carries neither code with the default cap, and spends exactly one call', async () => {
    const run = await runDemoPath(DEFAULT_CAP);

    expect(run.reasonCodes).toEqual([]);
    expect(run.coverageProvider).toBe('FORGE_LLM');
    expect(run.fallbackApplied).toBe(false);
    expect(run.providerCalls).toBe(1);
    expect(run.committedUsd).toBe(SCRIPTED_CALL_USD);
  });

  it('is deterministic: two runs of the same cap agree in every field', async () => {
    // The event timestamp and the clock are constants, so a second run lands in the same buckets
    // and produces the same assessment. A figure that drifted between runs would make the
    // verification record unreproducible.
    expect(await runDemoPath(0)).toEqual(await runDemoPath(0));
    expect(await runDemoPath(DEFAULT_CAP)).toEqual(await runDemoPath(DEFAULT_CAP));
  });
});

/* -------------------------------------------------------------------------- */
/* The check                                                                  */
/* -------------------------------------------------------------------------- */

describe('checkBudgetExhaustedPath', () => {
  it('holds, and reports both runs', async () => {
    const outcome = await checkBudgetExhaustedPath();

    expect(outcome.ok).toBe(true);
    expect(outcome.missingReasonCodes).toEqual([]);
    expect(outcome.dailyCallCap).toBe(0);
    expect(outcome.capped.reasonCodes).toEqual([
      DAILY_CAP_REASON,
      DETERMINISTIC_FALLBACK_REASON,
    ]);
    expect(outcome.uncapped.reasonCodes).toEqual([]);
    expect(outcome.capped.providerCalls).toBe(0);
    expect(outcome.uncapped.providerCalls).toBe(1);
  });

  it('keeps the two runs on separate ledgers, so neither pays for the other', async () => {
    const outcome = await checkBudgetExhaustedPath();

    // Each run builds its own counter store. If they shared one, the control run's call would
    // appear in the capped run's day bucket and the committed figures would be unreadable.
    expect(outcome.capped.committedUsd).toBe(0);
    expect(outcome.uncapped.committedUsd).toBe(SCRIPTED_CALL_USD);
  });
});
