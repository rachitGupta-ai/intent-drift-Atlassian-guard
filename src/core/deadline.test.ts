/**
 * Unit tests for deadlines, per-surface budgets, and the Criteria_Coverage allotment
 * (Req 6.4, 11.1, 22.6).
 *
 * Time is a counter the test advances by hand, which is the point of injecting the clock: the
 * whole life of a deadline is exercised without a single real millisecond passing.
 *
 * The configuration is written out as a literal rather than taken from `defaultConfiguration()`
 * so these tests pin the budget arithmetic alone and keep passing while the defaults are still
 * being settled.
 */

import { describe, expect, it } from 'vitest';

import {
  COVERAGE_MARGIN_MS,
  componentAllotment,
  createDeadline,
  createSurfaceDeadline,
  surfaceBudgetMs,
  type Clock,
} from './deadline';
import { SURFACES, type DriftConfiguration } from './types';

const BASE_CONFIG: DriftConfiguration = {
  version: 1,
  weights: { scope: 1, criteria: 1, blast: 1 },
  askThreshold: 0.4,
  blockThreshold: 0.75,
  calibrationMinimum: 20,
  decisionBudgetMs: 20_000,
  panelBudgetMs: 20_000,
  actionBudgetMs: 12_000,
  coverageShare: 0.6,
  authorshipUpliftPerMarker: 0.1,
  blastRadiusTeamFloor: 3,
  blastRadiusSaturation: { teamK: 3, depK: 5 },
  approvalExpiryMs: 86_400_000,
  llmEnabled: true,
  coverageProvider: 'FORGE_LLM',
  forgeLlmDefaultModel: 'claude-haiku-5-5',
  forgeLlmEscalationModel: 'claude-sonnet-5',
  escalationCriteriaCount: 8,
  escalationCriteriaTokens: 1500,
  deterministicFallbackEnabled: true,
  detAddressedThreshold: 0.5,
  detPartialThreshold: 0.2,
  llmMonthlyBudgetUsd: 15,
  llmDailyCallCapPerInstall: 200,
  llmMaxInputTokens: 4000,
  llmMaxOutputTokens: 600,
  llmStaticRates: {
    'claude-haiku-5-5': { inCreditsPer1M: 5, outCreditsPer1M: 5 },
    'claude-sonnet-5': { inCreditsPer1M: 20, outCreditsPer1M: 20 },
  },
  llmRateCacheTtlMs: 86_400_000,
  llmReservationTtlMs: 120_000,
  disabledComponents: [],
  registeredAgentAccountIds: [],
  gateUnscoredPolicy: 'FAIL',
  gateStaleVerdictCheck: true,
  editedBy: 'a'.repeat(24),
};

const cfg = (overrides: Partial<DriftConfiguration> = {}): DriftConfiguration => ({
  ...BASE_CONFIG,
  ...overrides,
});

/** A clock the test drives: `advance(ms)` is the only way time moves. */
const fakeClock = (start = 1_000): { clock: Clock; advance: (ms: number) => void } => {
  let now = start;
  return { clock: () => now, advance: (ms: number) => void (now += ms) };
};

describe('surfaceBudgetMs', () => {
  it('gives the panel its own budget (Req 11.1)', () => {
    expect(surfaceBudgetMs('PANEL', cfg())).toBe(20_000);
    expect(surfaceBudgetMs('PANEL', cfg({ panelBudgetMs: 18_000 }))).toBe(18_000);
  });

  it('gives actions and MCP tools min(actionBudgetMs, decisionBudgetMs) (Req 11.1, 22.6)', () => {
    expect(surfaceBudgetMs('ACTION', cfg())).toBe(12_000);
    expect(surfaceBudgetMs('MCP', cfg())).toBe(12_000);

    // An action budget above the configured decision bound is capped by it.
    const overrun = cfg({ actionBudgetMs: 40_000, decisionBudgetMs: 20_000 });
    expect(surfaceBudgetMs('ACTION', overrun)).toBe(20_000);
    expect(surfaceBudgetMs('MCP', overrun)).toBe(20_000);
  });

  it('caps the panel at the configured decision bound', () => {
    expect(surfaceBudgetMs('PANEL', cfg({ panelBudgetMs: 24_000, decisionBudgetMs: 15_000 }))).toBe(
      15_000,
    );
  });

  it('uses the configured bound for the async consumer, which is off the user-facing path', () => {
    expect(surfaceBudgetMs('ASYNC', cfg())).toBe(20_000);
    expect(surfaceBudgetMs('ASYNC', cfg({ decisionBudgetMs: 9_000 }))).toBe(9_000);
  });

  it('returns a non-negative whole number of milliseconds for every surface', () => {
    const broken = cfg({ panelBudgetMs: -1, actionBudgetMs: Number.NaN, decisionBudgetMs: 1.9 });

    for (const surface of SURFACES) {
      const budget = surfaceBudgetMs(surface, broken);
      expect(budget).toBeGreaterThanOrEqual(0);
      expect(Number.isInteger(budget)).toBe(true);
    }

    expect(surfaceBudgetMs('PANEL', broken)).toBe(0);
    expect(surfaceBudgetMs('ACTION', broken)).toBe(0);
    expect(surfaceBudgetMs('ASYNC', broken)).toBe(1);
  });
});

describe('createDeadline', () => {
  it('reports remaining, elapsed, and expiry from the injected clock', () => {
    const { clock, advance } = fakeClock(1_000);
    const deadline = createDeadline(1_000, 12_000, clock);

    expect(deadline.startMs).toBe(1_000);
    expect(deadline.budgetMs).toBe(12_000);
    expect(deadline.expiresAtMs).toBe(13_000);
    expect(deadline.remainingMs()).toBe(12_000);
    expect(deadline.elapsedMs()).toBe(0);
    expect(deadline.expired()).toBe(false);

    advance(5_000);
    expect(deadline.remainingMs()).toBe(7_000);
    expect(deadline.elapsedMs()).toBe(5_000);
    expect(deadline.expired()).toBe(false);

    advance(7_000);
    expect(deadline.remainingMs()).toBe(0);
    expect(deadline.expired()).toBe(true);

    // Overrun never reports negative time left.
    advance(60_000);
    expect(deadline.remainingMs()).toBe(0);
    expect(deadline.elapsedMs()).toBe(72_000);
    expect(deadline.expired()).toBe(true);
  });

  it('treats an unusable budget as no budget rather than throwing', () => {
    const { clock } = fakeClock();

    for (const budget of [0, -1, -5_000, Number.NaN, Number.POSITIVE_INFINITY]) {
      const deadline = createDeadline(1_000, budget, clock);
      expect(deadline.budgetMs).toBe(0);
      expect(deadline.remainingMs()).toBe(0);
      expect(deadline.expired()).toBe(true);
    }
  });

  it('rejects a start reading that is not a finite clock value', () => {
    const { clock } = fakeClock();

    expect(() => createDeadline(Number.NaN, 1_000, clock)).toThrow(RangeError);
    expect(() => createDeadline(Number.POSITIVE_INFINITY, 1_000, clock)).toThrow(RangeError);
  });

  it('narrows to the earlier of the step budget and the enclosing deadline', () => {
    const { clock, advance } = fakeClock(1_000);
    const deadline = createDeadline(1_000, 12_000, clock);

    const step = deadline.narrow(3_000);
    expect(step.budgetMs).toBe(3_000);
    expect(step.expiresAtMs).toBe(4_000);
    expect(step.expiresAtMs).toBeLessThanOrEqual(deadline.expiresAtMs);

    // A step longer than what is left is cut back to the enclosing deadline.
    advance(10_000);
    const tail = deadline.narrow(9_000);
    expect(tail.budgetMs).toBe(2_000);
    expect(tail.expiresAtMs).toBe(deadline.expiresAtMs);

    // Past expiry a narrowed step has no time at all.
    advance(5_000);
    expect(deadline.narrow(9_000).budgetMs).toBe(0);
    expect(deadline.narrow(9_000).expired()).toBe(true);
  });
});

describe('createSurfaceDeadline', () => {
  it('opens a deadline for the invoking surface budget (Req 11.1)', () => {
    const { clock } = fakeClock(5_000);

    for (const surface of SURFACES) {
      const deadline = createSurfaceDeadline(surface, cfg(), 5_000, clock);

      expect(deadline.budgetMs).toBe(surfaceBudgetMs(surface, cfg()));
      expect(deadline.expiresAtMs).toBe(5_000 + deadline.budgetMs);
      expect(deadline.remainingMs()).toBe(deadline.budgetMs);
      expect(deadline.expired()).toBe(false);
    }
  });

  it('is expired from the start when the surface has no usable budget', () => {
    const { clock } = fakeClock(5_000);
    const broken = cfg({ panelBudgetMs: 0, actionBudgetMs: -1, decisionBudgetMs: 0 });

    for (const surface of SURFACES) {
      const deadline = createSurfaceDeadline(surface, broken, 5_000, clock);

      expect(deadline.budgetMs).toBe(0);
      expect(deadline.expired()).toBe(true);
    }
  });
});

describe('componentAllotment', () => {
  it('is coverageShare of the budget less the fixed margin (Req 6.4)', () => {
    const { clock } = fakeClock(1_000);
    const panel = createSurfaceDeadline('PANEL', cfg(), 1_000, clock);

    // 0.6 x 20 s = 12 s, less the margin held back for the fallback and decision chain.
    expect(componentAllotment(panel, cfg())).toBe(12_000 - COVERAGE_MARGIN_MS);

    const action = createSurfaceDeadline('ACTION', cfg(), 1_000, clock);
    expect(componentAllotment(action, cfg())).toBe(0.6 * 12_000 - COVERAGE_MARGIN_MS);
  });

  it('leaves the margin unspent for the deterministic fallback and decision chain', () => {
    const { clock } = fakeClock(1_000);
    const deadline = createSurfaceDeadline('ACTION', cfg(), 1_000, clock);

    expect(deadline.remainingMs() - componentAllotment(deadline, cfg())).toBeGreaterThanOrEqual(
      COVERAGE_MARGIN_MS,
    );
  });

  it('holds back the margin on every surface and every share it is given', () => {
    const budgets = [20_000, 12_000, 6_000, 3_000, 1_000, 200];
    const shares = [0.1, 0.5, 0.6, 0.9];

    for (const surface of SURFACES) {
      for (const budgetMs of budgets) {
        for (const coverageShare of shares) {
          const { clock } = fakeClock(1_000);
          const config = cfg({
            coverageShare,
            decisionBudgetMs: budgetMs,
            panelBudgetMs: budgetMs,
            actionBudgetMs: budgetMs,
          });
          const deadline = createSurfaceDeadline(surface, config, 1_000, clock);
          const allotment = componentAllotment(deadline, config);

          // A provider is only given time when the margin still fits behind it; below that the
          // allotment collapses to 0 and the chain falls straight through to DETERMINISTIC.
          if (allotment > 0) {
            expect(deadline.remainingMs()).toBeGreaterThanOrEqual(allotment + COVERAGE_MARGIN_MS);
          }
          expect(allotment).toBeLessThanOrEqual(coverageShare * deadline.budgetMs);
        }
      }
    }
  });

  it('keeps a narrowed step inside the allotment it was given', () => {
    const { clock } = fakeClock(1_000);
    const deadline = createSurfaceDeadline('ACTION', cfg(), 1_000, clock);
    const step = deadline.narrow(componentAllotment(deadline, cfg()));

    expect(step.budgetMs).toBe(componentAllotment(deadline, cfg()));
    expect(deadline.expiresAtMs - step.expiresAtMs).toBeGreaterThanOrEqual(COVERAGE_MARGIN_MS);
  });

  it('never promises time that has already been spent', () => {
    const { clock, advance } = fakeClock(1_000);
    const deadline = createSurfaceDeadline('PANEL', cfg(), 1_000, clock);

    advance(18_000); // 2 s left, well under the 0.6 x 20 s share
    expect(componentAllotment(deadline, cfg())).toBe(2_000 - COVERAGE_MARGIN_MS);

    advance(1_000); // 1 s left, less than the margin
    expect(componentAllotment(deadline, cfg())).toBe(0);

    advance(5_000); // expired
    expect(componentAllotment(deadline, cfg())).toBe(0);
  });

  it('clamps a share outside (0, 1) and returns a non-negative whole number', () => {
    const { clock } = fakeClock(1_000);
    const deadline = createDeadline(1_000, 20_000, clock);

    expect(componentAllotment(deadline, cfg({ coverageShare: 0 }))).toBe(0);
    expect(componentAllotment(deadline, cfg({ coverageShare: -1 }))).toBe(0);
    expect(componentAllotment(deadline, cfg({ coverageShare: Number.NaN }))).toBe(0);
    expect(componentAllotment(deadline, cfg({ coverageShare: 5 }))).toBe(
      20_000 - COVERAGE_MARGIN_MS,
    );

    const odd = componentAllotment(deadline, cfg({ coverageShare: 0.3333 }));
    expect(Number.isInteger(odd)).toBe(true);
    expect(odd).toBe(Math.floor(0.3333 * 20_000) - COVERAGE_MARGIN_MS);
  });
});
