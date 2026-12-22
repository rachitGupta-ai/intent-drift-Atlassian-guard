/**
 * Sanity tests for the composite Drift_Score, the fallback floor, and the Drift_Scorer (Req 8).
 *
 * Three layers, matching the three steps the module is built from. `compositeScore` is checked as
 * arithmetic: renormalization when a component drops out, the all-excluded answer, ablation, and
 * boundedness. `computeDriftScore` is checked as policy: when the fallback floor fires, when it
 * must not, and that the authorship uplift lands on the floored composite rather than before it.
 * `createDriftScorer` is checked as a boundary: concurrency, a component that throws, a component
 * nobody wired, a disabled component that must never be invoked, and the narrowed deadline
 * Criteria_Coverage runs under.
 *
 * The Criteria_Coverage component itself lives in `src/core/coverage/criteriaCoverage.ts` and is
 * injected, so the double below is all this file needs to know about it.
 *
 * The universal statements — bounded deterministic mean over arbitrary inputs (Property 8) and
 * all-excluded yielding UNAVAILABLE (Property 9) — belong to the property tests; the worked
 * examples here pin the individual rules those properties cannot name.
 */

import { describe, expect, it, vi } from 'vitest';

import { defaultConfiguration } from '../config';
import { createDeadline, type Deadline } from '../deadline';
import {
  EXCLUDED,
  type Actor,
  type ChangeSet,
  type ComponentKey,
  type ComponentResult,
  type DriftConfiguration,
  type IntentContract,
} from '../types';
import {
  COMPONENT_DISABLED_REASON,
  COMPONENT_ERROR_REASON,
  COMPONENT_MISSING_REASON,
  COVERAGE_FALLBACK_REASON,
  compositeScore,
  computeDriftScore,
  createDriftScorer,
  readCoverageProvenance,
  type ComponentScores,
  type ScoringComponent,
} from './driftScorer';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const actor: Actor = { accountId: '5b10a2844c20165700ede21g', origin: 'HUMAN_UI' };

/** A deadline driven by a frozen clock: pure, and never flaky. */
const live = (budgetMs = 10_000): Deadline => createDeadline(0, budgetMs, () => 0);

const config = (overrides: Partial<DriftConfiguration> = {}): DriftConfiguration => ({
  ...defaultConfiguration(),
  ...overrides,
});

const contract: IntentContract = {
  workItemKey: 'IDG-12',
  version: 3,
  contentHash: 'a'.repeat(64),
  status: 'OK',
  intentSources: [],
  acceptanceCriteria: [],
  declaredAreas: [{ kind: 'PATH_GLOB', value: 'src/gateway/**', sourceRef: 'IDG-12' }],
  dependencies: [],
  goals: [],
  priorDecisionRecordIds: [],
  contextCompleteness: {
    categories: {
      WORK_ITEM: { state: 'RETRIEVED', reason: null },
      PARENT_EPIC: { state: 'EMPTY', reason: null },
      CONFLUENCE_PAGES: { state: 'EMPTY', reason: null },
      LINKED_WORK_ITEMS: { state: 'EMPTY', reason: null },
      GOALS: { state: 'EMPTY', reason: null },
      TEAM_OWNERSHIP: { state: 'RETRIEVED', reason: null },
      DEPENDENCIES: { state: 'RETRIEVED', reason: null },
    },
    partial: false,
  },
  assembledAt: '2026-02-01T00:00:00.000Z',
};

const humanChange: ChangeSet = {
  changeSetHash: 'b'.repeat(64),
  workItemKey: 'IDG-12',
  changedPaths: ['src/gateway/limit.ts'],
  diffSummary: 'add a per-tenant rate limit',
  commitMessages: ['feat(gateway): add a per-tenant rate limit'],
  authorAccountId: actor.accountId,
  authorshipType: 'HUMAN',
  agentOperator: null,
  source: 'PULL_REQUEST',
  prOrigin: 'DEV_INFO',
};

/** An agent-authored change touching CI configuration: one Agent_Risk_Marker, so one uplift. */
const agentChange: ChangeSet = {
  ...humanChange,
  changedPaths: ['src/gateway/limit.ts', '.github/workflows/deploy.yml'],
  authorshipType: 'AGENT',
  agentOperator: 'UNRESOLVED',
};

/** A Criteria_Coverage result that came from the DETERMINISTIC fallback (Req 6.4). */
const fallbackCoverage = (value: number): ComponentResult => ({
  value,
  detail: {
    coverageProvider: 'DETERMINISTIC',
    reasonCodes: ['LLM_TIMEOUT', COVERAGE_FALLBACK_REASON],
  },
});

/** A Criteria_Coverage result the configured LLM provider produced normally. */
const llmCoverage = (value: number): ComponentResult => ({
  value,
  detail: { coverageProvider: 'FORGE_LLM', coverageModel: 'claude-haiku-5-5' },
});

/* -------------------------------------------------------------------------- */
/* Test doubles for the injected components                                   */
/* -------------------------------------------------------------------------- */

/** A component that resolves with a fixed result and records the deadline it was handed. */
const fixedComponent = (
  key: ComponentKey,
  result: ComponentResult,
  onCall?: (deadline: Deadline) => void,
): ScoringComponent => ({
  key,
  score: (_contract, _changeSet, _cfg, deadline) => {
    onCall?.(deadline);
    return Promise.resolve(result);
  },
});

const throwingComponent = (key: ComponentKey): ScoringComponent => ({
  key,
  score: () => {
    throw new Error('component defect: secret-looking detail that must not escape');
  },
});

/* -------------------------------------------------------------------------- */
/* compositeScore: renormalization, exclusion, ablation, bounds               */
/* -------------------------------------------------------------------------- */

describe('compositeScore', () => {
  it('renormalizes over the remaining weights when one component is EXCLUDED', () => {
    const scores: ComponentScores = {
      scope: { value: 0.9 },
      criteria: { value: EXCLUDED, reason: 'LLM_DISABLED' },
      blast: { value: 0.3 },
    };

    // Not (0.9 + 0 + 0.3) / 3 = 0.4: the excluded weight is dropped, not substituted (Req 8.1).
    expect(compositeScore(scores, config())).toBeCloseTo(0.6, 12);
  });

  it('weights the surviving components by their configured weights', () => {
    const scores: ComponentScores = {
      scope: { value: 1 },
      criteria: { value: EXCLUDED, reason: 'LLM_TIMEOUT' },
      blast: { value: 0 },
    };
    const cfg = config({ weights: { scope: 3, criteria: 5, blast: 1 } });

    expect(compositeScore(scores, cfg)).toBeCloseTo(0.75, 12);
  });

  it('treats a missing component exactly like an EXCLUDED one', () => {
    const cfg = config();
    const present: ComponentScores = { scope: { value: 0.8 }, blast: { value: 0.2 } };
    const explicit: ComponentScores = {
      ...present,
      criteria: { value: EXCLUDED, reason: 'LLM_DISABLED' },
    };

    expect(compositeScore(present, cfg)).toBe(compositeScore(explicit, cfg));
  });

  it('returns UNAVAILABLE, not 0, when every component is EXCLUDED (Req 8.2)', () => {
    const scores: ComponentScores = {
      scope: { value: EXCLUDED, reason: 'INSUFFICIENT_INTENT' },
      criteria: { value: EXCLUDED, reason: 'LLM_BUDGET_EXHAUSTED' },
      blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
    };

    expect(compositeScore(scores, config())).toBe('UNAVAILABLE');
    expect(compositeScore({}, config())).toBe('UNAVAILABLE');
  });

  it('honours disabledComponents for ablation (Req 8.8)', () => {
    const scores: ComponentScores = {
      scope: { value: 1 },
      criteria: { value: 0 },
      blast: { value: 0 },
    };

    expect(compositeScore(scores, config())).toBeCloseTo(1 / 3, 12);
    expect(compositeScore(scores, config({ disabledComponents: ['criteria'] }))).toBeCloseTo(
      0.5,
      12,
    );
    expect(
      compositeScore(scores, config({ disabledComponents: ['criteria', 'blast'] })),
    ).toBeCloseTo(1, 12);
    expect(
      compositeScore(scores, config({ disabledComponents: ['scope', 'criteria', 'blast'] })),
    ).toBe('UNAVAILABLE');
  });

  it('drops a zero-weighted component, and reports UNAVAILABLE when only those remain', () => {
    const scores: ComponentScores = {
      scope: { value: 1 },
      criteria: { value: 0.5 },
      blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
    };

    expect(compositeScore(scores, config({ weights: { scope: 0, criteria: 2, blast: 1 } }))).toBe(
      0.5,
    );
    expect(
      compositeScore(scores, config({ weights: { scope: 0, criteria: 0, blast: 7 } })),
    ).toBe('UNAVAILABLE');
  });

  it('stays within [0, 1] at the extremes and clamps an out-of-range component', () => {
    const cfg = config();

    expect(compositeScore({ scope: { value: 0 }, blast: { value: 0 } }, cfg)).toBe(0);
    expect(compositeScore({ scope: { value: 1 }, blast: { value: 1 } }, cfg)).toBe(1);
    expect(compositeScore({ scope: { value: 4 }, blast: { value: -3 } }, cfg)).toBeCloseTo(0.5, 12);
  });

  it('is deterministic and independent of the record key order (Req 8.5, 8.7)', () => {
    const cfg = config({ weights: { scope: 2, criteria: 3, blast: 5 } });
    const inOrder: ComponentScores = {
      scope: { value: 0.1 },
      criteria: { value: 0.7 },
      blast: { value: 0.3 },
    };
    const reversed: ComponentScores = {
      blast: { value: 0.3 },
      criteria: { value: 0.7 },
      scope: { value: 0.1 },
    };

    expect(compositeScore(inOrder, cfg)).toBe(compositeScore(inOrder, cfg));
    // Identical to the bit, not merely close: the sum walks COMPONENT_KEYS, not the key order.
    expect(compositeScore(reversed, cfg)).toBe(compositeScore(inOrder, cfg));
  });
});

/* -------------------------------------------------------------------------- */
/* Coverage provenance                                                        */
/* -------------------------------------------------------------------------- */

describe('readCoverageProvenance', () => {
  it('reads the provider, model, and fallback tag off the component detail', () => {
    expect(readCoverageProvenance(llmCoverage(0.5))).toEqual({
      provider: 'FORGE_LLM',
      model: 'claude-haiku-5-5',
      fallbackUsed: false,
    });
    expect(readCoverageProvenance(fallbackCoverage(0.5))).toEqual({
      provider: 'DETERMINISTIC',
      model: undefined,
      fallbackUsed: true,
    });
  });

  it('accepts a boolean flag as well as the Reason_Code tag', () => {
    const flagged: ComponentResult = { value: 0.5, detail: { fallbackApplied: true } };

    expect(readCoverageProvenance(flagged).fallbackUsed).toBe(true);
  });

  it('yields an empty provenance for a result that carries no detail', () => {
    expect(readCoverageProvenance({ value: 0.5 })).toEqual({
      provider: undefined,
      model: undefined,
      fallbackUsed: false,
    });
    expect(readCoverageProvenance(undefined).fallbackUsed).toBe(false);
  });

  it('drops a provider string that is not a CoverageProviderKind', () => {
    const bogus: ComponentResult = { value: 0.5, detail: { coverageProvider: 'GPT_SOMETHING' } };

    expect(readCoverageProvenance(bogus).provider).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* computeDriftScore: the fallback floor and the authorship uplift            */
/* -------------------------------------------------------------------------- */

describe('computeDriftScore fallback floor', () => {
  it('raises a low fallback composite to the coverage-excluded composite (Req 11.5)', () => {
    const scores: ComponentScores = {
      scope: { value: 0.8 },
      criteria: fallbackCoverage(0),
      blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
    };

    const result = computeDriftScore(scores, humanChange, config());

    // withFallback = (0.8 + 0) / 2 = 0.4; withExcluded = 0.8. The floor keeps the stricter one.
    expect(result.preAdjustmentScore).toBeCloseTo(0.8, 12);
    expect(result.driftScore).toBeCloseTo(0.8, 12);
    expect(result.coverageFallbackFloorApplied).toBe(true);
    expect(result.coverageProvider).toBe('DETERMINISTIC');
  });

  it('keeps the fallback composite when it is already the stricter of the two', () => {
    const scores: ComponentScores = {
      scope: { value: 0 },
      criteria: fallbackCoverage(1),
      blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
    };

    const result = computeDriftScore(scores, humanChange, config());

    expect(result.driftScore).toBeCloseTo(0.5, 12);
    expect(result.coverageFallbackFloorApplied).toBe(false);
  });

  it('applies no floor when the coverage score did not come from a fallback', () => {
    const scores: ComponentScores = {
      scope: { value: 0.8 },
      criteria: llmCoverage(0),
      blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
    };

    const result = computeDriftScore(scores, humanChange, config());

    expect(result.driftScore).toBeCloseTo(0.4, 12);
    expect(result.coverageFallbackFloorApplied).toBe(false);
    expect(result.coverageProvider).toBe('FORGE_LLM');
    expect(result.coverageModel).toBe('claude-haiku-5-5');
  });

  it('applies no floor when DETERMINISTIC is the configured primary provider', () => {
    const scores: ComponentScores = {
      scope: { value: 0.8 },
      criteria: fallbackCoverage(0),
      blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
    };

    const result = computeDriftScore(scores, humanChange, config({ coverageProvider: 'DETERMINISTIC' }));

    expect(result.driftScore).toBeCloseTo(0.4, 12);
    expect(result.coverageFallbackFloorApplied).toBe(false);
  });

  it('makes the score UNAVAILABLE when coverage was the only contributor (Req 11.3, 11.5)', () => {
    const scores: ComponentScores = {
      scope: { value: EXCLUDED, reason: 'INSUFFICIENT_INTENT' },
      criteria: fallbackCoverage(0.25),
      blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
    };

    const result = computeDriftScore(scores, humanChange, config());

    // The coverage-excluded composite is UNAVAILABLE — ASK with SCORE_UNAVAILABLE — and a
    // fallback score must not be able to loosen that, whatever number it carries.
    expect(result.driftScore).toBe('UNAVAILABLE');
    expect(result.preAdjustmentScore).toBe('UNAVAILABLE');
    expect(result.coverageFallbackFloorApplied).toBe(true);
    // The coverage provenance still describes the assessment that was made.
    expect(result.coverageProvider).toBe('DETERMINISTIC');
  });

  it.each([0, 0.25, 1])(
    'never lets a fallback coverage score of %s loosen a coverage-only run (Req 11.5)',
    (value) => {
      const scores: ComponentScores = {
        scope: { value: EXCLUDED, reason: 'INSUFFICIENT_INTENT' },
        criteria: fallbackCoverage(value),
        blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
      };

      expect(computeDriftScore(scores, humanChange, config()).driftScore).toBe('UNAVAILABLE');
    },
  );

  it('records EXCLUDED coverage provenance when no coverage score reached the composite', () => {
    const scores: ComponentScores = {
      scope: { value: 0.5 },
      criteria: { value: EXCLUDED, reason: 'LLM_BUDGET_EXHAUSTED' },
    };

    const result = computeDriftScore(scores, humanChange, config());

    expect(result.coverageProvider).toBe('EXCLUDED');
    expect(result.coverageModel).toBeUndefined();
  });
});

describe('computeDriftScore authorship uplift', () => {
  it('applies the uplift after the composite, leaving the pre-adjustment score visible', () => {
    const scores: ComponentScores = { scope: { value: 0.4 }, blast: { value: 0.2 } };

    const result = computeDriftScore(scores, agentChange, config());

    // Composite 0.3, one CICD_CONFIG marker, default uplift 0.1.
    expect(result.preAdjustmentScore).toBeCloseTo(0.3, 12);
    expect(result.driftScore).toBeCloseTo(0.4, 12);
    expect(result.riskMarkers).toEqual(['CICD_CONFIG']);
  });

  it('uplifts on top of a floored composite, not the un-floored one', () => {
    const scores: ComponentScores = {
      scope: { value: 0.8 },
      criteria: fallbackCoverage(0),
      blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
    };

    const result = computeDriftScore(scores, agentChange, config());

    expect(result.preAdjustmentScore).toBeCloseTo(0.8, 12);
    expect(result.driftScore).toBeCloseTo(0.9, 12);
  });

  it('leaves a human-authored change untouched but still reports its markers (Req 8.3)', () => {
    const scores: ComponentScores = { scope: { value: 0.4 }, blast: { value: 0.2 } };
    const humanTouchingCicd: ChangeSet = { ...agentChange, authorshipType: 'HUMAN', agentOperator: null };

    const result = computeDriftScore(scores, humanTouchingCicd, config());

    expect(result.driftScore).toBeCloseTo(0.3, 12);
    expect(result.riskMarkers).toEqual(['CICD_CONFIG']);
  });

  it('caps the uplifted score at 1.0 (Req 8.3, 8.6)', () => {
    const scores: ComponentScores = { scope: { value: 1 }, blast: { value: 1 } };

    const result = computeDriftScore(scores, agentChange, config({ authorshipUpliftPerMarker: 5 }));

    expect(result.driftScore).toBe(1);
  });

  it('passes UNAVAILABLE through the adjuster unchanged (Req 8.2, 11.3)', () => {
    const scores: ComponentScores = {
      scope: { value: EXCLUDED, reason: 'INSUFFICIENT_INTENT' },
      criteria: { value: EXCLUDED, reason: 'LLM_DISABLED' },
      blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' },
    };

    const result = computeDriftScore(scores, agentChange, config());

    expect(result.driftScore).toBe('UNAVAILABLE');
    expect(result.preAdjustmentScore).toBe('UNAVAILABLE');
    expect(result.riskMarkers).toEqual(['CICD_CONFIG']);
  });

  it('never lowers the score, for every component combination it is given (Req 8.4)', () => {
    for (const value of [0, 0.25, 0.5, 0.75, 1]) {
      const result = computeDriftScore({ scope: { value } }, agentChange, config());

      expect(result.driftScore).toBeGreaterThanOrEqual(result.preAdjustmentScore as number);
      expect(result.driftScore).toBeLessThanOrEqual(1);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* createDriftScorer                                                          */
/* -------------------------------------------------------------------------- */

describe('createDriftScorer', () => {
  it('composes the three injected components into one Drift_Score', async () => {
    const scorer = createDriftScorer([
      fixedComponent('scope', { value: 0.9, detail: { unmatchedPaths: ['x'] } }),
      fixedComponent('criteria', llmCoverage(0.3)),
      fixedComponent('blast', { value: 0 }),
    ]);

    const result = await scorer.score(contract, humanChange, config(), live(), actor);

    expect(result.driftScore).toBeCloseTo(0.4, 12);
    expect(result.components.scope).toEqual({ value: 0.9, detail: { unmatchedPaths: ['x'] } });
    expect(result.coverageProvider).toBe('FORGE_LLM');
  });

  it('runs the components concurrently under the shared deadline (Req 8.7)', async () => {
    const order: string[] = [];
    const tracked = (key: ComponentKey): ScoringComponent => ({
      key,
      score: async () => {
        order.push(`start:${key}`);
        await Promise.resolve();
        await Promise.resolve();
        order.push(`end:${key}`);
        return { value: 0.5 };
      },
    });

    const scorer = createDriftScorer([tracked('scope'), tracked('criteria'), tracked('blast')]);
    await scorer.score(contract, humanChange, config(), live(), actor);

    // Sequential execution would interleave start/end pairs; concurrency starts all three first.
    expect(order.slice(0, 3)).toEqual(['start:scope', 'start:criteria', 'start:blast']);
  });

  it('converts a component that throws into EXCLUDED without leaking the error (Req 8.2)', async () => {
    const scorer = createDriftScorer([
      fixedComponent('scope', { value: 0.6 }),
      throwingComponent('criteria'),
      fixedComponent('blast', { value: 0.2 }),
    ]);

    const result = await scorer.score(contract, humanChange, config(), live(), actor);

    expect(result.components.criteria).toEqual({
      value: EXCLUDED,
      reason: COMPONENT_ERROR_REASON,
    });
    expect(JSON.stringify(result.components.criteria)).not.toContain('secret-looking');
    // Renormalized over the two that answered.
    expect(result.driftScore).toBeCloseTo(0.4, 12);
  });

  it('excludes a key no component was registered for', async () => {
    const scorer = createDriftScorer([fixedComponent('scope', { value: 0.5 })]);

    const result = await scorer.score(contract, humanChange, config(), live(), actor);

    expect(result.components.criteria).toEqual({
      value: EXCLUDED,
      reason: COMPONENT_MISSING_REASON,
    });
    expect(result.components.blast.value).toBe(EXCLUDED);
    expect(result.driftScore).toBe(0.5);
  });

  it('never invokes a component disabled for ablation (Req 8.8)', async () => {
    const criteria = vi.fn(() => Promise.resolve<ComponentResult>({ value: 1 }));

    const scorer = createDriftScorer([
      fixedComponent('scope', { value: 0.2 }),
      { key: 'criteria', score: criteria },
      fixedComponent('blast', { value: 0.2 }),
    ]);

    const result = await scorer.score(
      contract,
      humanChange,
      config({ disabledComponents: ['criteria'] }),
      live(),
      actor,
    );

    expect(criteria).not.toHaveBeenCalled();
    expect(result.components.criteria).toEqual({
      value: EXCLUDED,
      reason: COMPONENT_DISABLED_REASON,
    });
    expect(result.driftScore).toBeCloseTo(0.2, 12);
  });

  it('hands Criteria_Coverage its allotment of the budget and the others the full deadline', async () => {
    const seen = new Map<ComponentKey, number>();
    const record = (key: ComponentKey) => (deadline: Deadline) =>
      void seen.set(key, deadline.budgetMs);

    const scorer = createDriftScorer([
      fixedComponent('scope', { value: 0 }, record('scope')),
      fixedComponent('criteria', { value: 0 }, record('criteria')),
      fixedComponent('blast', { value: 0 }, record('blast')),
    ]);

    const cfg = config();
    await scorer.score(contract, humanChange, cfg, live(10_000), actor);

    // coverageShare 0.6 of 10 s, less the 1.5 s margin the fallback and decision chain need.
    expect(seen.get('criteria')).toBe(4_500);
    expect(seen.get('scope')).toBe(10_000);
    expect(seen.get('blast')).toBe(10_000);
  });

  it('clamps an out-of-range component value and excludes a non-numeric one', async () => {
    const scorer = createDriftScorer([
      fixedComponent('scope', { value: 7 }),
      fixedComponent('criteria', { value: Number.NaN }),
      fixedComponent('blast', { value: -2 }),
    ]);

    const result = await scorer.score(contract, humanChange, config(), live(), actor);

    expect(result.components.scope.value).toBe(1);
    expect(result.components.blast.value).toBe(0);
    expect(result.components.criteria.value).toBe(EXCLUDED);
    expect(result.driftScore).toBeCloseTo(0.5, 12);
  });

  it('ignores a duplicate registration for a key, keeping the first', async () => {
    const scorer = createDriftScorer([
      fixedComponent('scope', { value: 0.1 }),
      fixedComponent('scope', { value: 0.9 }),
    ]);

    const result = await scorer.score(contract, humanChange, config(), live(), actor);

    expect(result.components.scope.value).toBe(0.1);
  });

  it('reproduces its own Drift_Score from the recorded component scores (Req 18.5)', async () => {
    const cfg = config({ weights: { scope: 2, criteria: 1, blast: 1 } });
    const scorer = createDriftScorer([
      fixedComponent('scope', { value: 0.7 }),
      fixedComponent('criteria', fallbackCoverage(0.1)),
      fixedComponent('blast', { value: 0.4 }),
    ]);

    const result = await scorer.score(contract, agentChange, cfg, live(), actor);
    const replayed = computeDriftScore(result.components, agentChange, cfg);

    expect(replayed.driftScore).toBe(result.driftScore);
    expect(replayed.preAdjustmentScore).toBe(result.preAdjustmentScore);
    expect(replayed.coverageFallbackFloorApplied).toBe(result.coverageFallbackFloorApplied);
  });
});

/* -------------------------------------------------------------------------- */
/* Task 4.11: scorer edge cases (Req 8.1, 8.3, 8.8)                           */
/* -------------------------------------------------------------------------- */

const ALL_KEYS: readonly ComponentKey[] = ['scope', 'criteria', 'blast'];

/** Distinct values per component so a wrong survivor shows up as a wrong number. */
const distinctScores: ComponentScores = {
  scope: { value: 0.9 },
  criteria: { value: 0.3 },
  blast: { value: 0.6 },
};

describe('edge case: authorship uplift cap at 1.0', () => {
  it('clamps to exactly 1 when the uplift would overshoot a sub-1 composite (Req 8.3)', () => {
    // Composite 0.95 + one marker x 0.1 = 1.05 -> capped.
    const scores: ComponentScores = { scope: { value: 0.95 }, blast: { value: 0.95 } };

    const result = computeDriftScore(scores, agentChange, config());

    expect(result.preAdjustmentScore).toBeCloseTo(0.95, 12);
    expect(result.driftScore).toBe(1);
  });

  it('stays at 1 when the composite is already 1', () => {
    const scores: ComponentScores = { scope: { value: 1 }, blast: { value: 1 } };

    const result = computeDriftScore(scores, agentChange, config());

    expect(result.preAdjustmentScore).toBe(1);
    expect(result.driftScore).toBe(1);
  });

  it('caps a multi-marker uplift rather than accumulating past 1', () => {
    const manyMarkers: ChangeSet = {
      ...agentChange,
      changedPaths: [
        'src/gateway/limit.ts',
        '.github/workflows/deploy.yml',
        'package.json',
        'src/auth/login.ts',
      ],
    };
    const scores: ComponentScores = { scope: { value: 0.8 }, blast: { value: 0.8 } };

    const result = computeDriftScore(scores, manyMarkers, config({ authorshipUpliftPerMarker: 0.3 }));

    expect(result.riskMarkers.length).toBeGreaterThan(1);
    expect(result.driftScore).toBe(1);
  });
});

describe('edge case: single active component', () => {
  it.each(ALL_KEYS)('yields exactly the %s score when it is the only contributor (Req 8.1)', (key) => {
    const only: ComponentScores = { [key]: distinctScores[key] };

    expect(compositeScore(only, config())).toBe(distinctScores[key]!.value);
  });

  it.each(ALL_KEYS)('is independent of the %s weight when it is the only contributor', (key) => {
    const only: ComponentScores = { [key]: distinctScores[key] };
    const heavy = config({ weights: { scope: 1, criteria: 1, blast: 1, [key]: 40 } });
    const light = config({ weights: { scope: 1, criteria: 1, blast: 1, [key]: 0.01 } });

    // Close, not identical: w * v / w can differ from v by one ulp for an arbitrary weight.
    expect(compositeScore(only, heavy)).toBeCloseTo(distinctScores[key]!.value as number, 12);
    expect(compositeScore(only, light)).toBeCloseTo(distinctScores[key]!.value as number, 12);
  });

  it.each(ALL_KEYS)('yields the %s score when the other two are disabled for ablation', (key) => {
    const others = ALL_KEYS.filter((other) => other !== key);

    expect(compositeScore(distinctScores, config({ disabledComponents: others }))).toBe(
      distinctScores[key]!.value,
    );
  });

  it('passes a lone score through computeDriftScore with no floor and no uplift for a human change', () => {
    const result = computeDriftScore({ blast: { value: 0.35 } }, humanChange, config());

    expect(result.driftScore).toBe(0.35);
    expect(result.preAdjustmentScore).toBe(0.35);
    expect(result.coverageFallbackFloorApplied).toBe(false);
    expect(result.coverageProvider).toBe('EXCLUDED');
  });
});

describe('edge case: ablation of each component', () => {
  // Defaults weight the three equally, so dropping one leaves the mean of the other two.
  const expected: Record<ComponentKey, number> = {
    scope: (0.3 + 0.6) / 2,
    criteria: (0.9 + 0.6) / 2,
    blast: (0.9 + 0.3) / 2,
  };

  it.each(ALL_KEYS)('renormalizes over the remaining two when %s is disabled (Req 8.8)', (key) => {
    const result = compositeScore(distinctScores, config({ disabledComponents: [key] }));

    expect(result).toBeCloseTo(expected[key], 12);
  });

  it.each(ALL_KEYS)('is the same as the component being EXCLUDED when %s is disabled', (key) => {
    const excluded: ComponentScores = {
      ...distinctScores,
      [key]: { value: EXCLUDED, reason: 'LLM_DISABLED' },
    };

    expect(compositeScore(distinctScores, config({ disabledComponents: [key] }))).toBe(
      compositeScore(excluded, config()),
    );
  });

  it('ignores the disabled component even when it carries an extreme score', () => {
    const scores: ComponentScores = {
      scope: { value: 1 },
      criteria: { value: 1 },
      blast: { value: 0 },
    };

    expect(compositeScore(scores, config({ disabledComponents: ['scope'] }))).toBeCloseTo(0.5, 12);
  });

  it.each(ALL_KEYS)('scorer never invokes %s when disabled, and still scores the rest (Req 8.8)', async (key) => {
    const spies = new Map<ComponentKey, ReturnType<typeof vi.fn>>();
    const components: ScoringComponent[] = ALL_KEYS.map((k) => {
      const spy = vi.fn(() => Promise.resolve<ComponentResult>(distinctScores[k]!));
      spies.set(k, spy);
      return { key: k, score: spy };
    });

    const result = await createDriftScorer(components).score(
      contract,
      humanChange,
      config({ disabledComponents: [key] }),
      live(),
      actor,
    );

    expect(spies.get(key)).not.toHaveBeenCalled();
    for (const other of ALL_KEYS.filter((k) => k !== key)) {
      expect(spies.get(other)).toHaveBeenCalledTimes(1);
    }
    expect(result.components[key]).toEqual({ value: EXCLUDED, reason: COMPONENT_DISABLED_REASON });
    expect(result.driftScore).toBeCloseTo(expected[key], 12);
  });

  it('reports UNAVAILABLE when every component is ablated (Req 8.2, 8.8)', () => {
    expect(compositeScore(distinctScores, config({ disabledComponents: [...ALL_KEYS] }))).toBe(
      'UNAVAILABLE',
    );
  });

  it('records EXCLUDED coverage provenance when criteria is ablated', () => {
    const scores: ComponentScores = { ...distinctScores, criteria: llmCoverage(0.3) };

    const result = computeDriftScore(scores, humanChange, config({ disabledComponents: ['criteria'] }));

    expect(result.coverageProvider).toBe('EXCLUDED');
    expect(result.coverageModel).toBeUndefined();
    expect(result.coverageFallbackFloorApplied).toBe(false);
  });
});

describe('edge case: fallback floor chooses the EXCLUDED composite', () => {
  it('picks the coverage-excluded composite over the fallback one with all three components present', () => {
    const scores: ComponentScores = {
      scope: { value: 0.9 },
      criteria: fallbackCoverage(0),
      blast: { value: 0.6 },
    };

    const result = computeDriftScore(scores, humanChange, config());

    // withFallback = (0.9 + 0 + 0.6) / 3 = 0.5; withExcluded = (0.9 + 0.6) / 2 = 0.75.
    expect(compositeScore(scores, config())).toBeCloseTo(0.5, 12);
    expect(result.preAdjustmentScore).toBeCloseTo(0.75, 12);
    expect(result.driftScore).toBeCloseTo(0.75, 12);
    expect(result.coverageFallbackFloorApplied).toBe(true);
  });

  it('does not report the floor when the two composites are equal', () => {
    // Fallback coverage equals the mean of the others, so excluding it changes nothing.
    const scores: ComponentScores = {
      scope: { value: 0.5 },
      criteria: fallbackCoverage(0.5),
      blast: { value: 0.5 },
    };

    const result = computeDriftScore(scores, humanChange, config());

    expect(result.driftScore).toBeCloseTo(0.5, 12);
    expect(result.coverageFallbackFloorApplied).toBe(false);
  });

  it('floors with non-default weights, using the surviving weights for the excluded composite', () => {
    const cfg = config({ weights: { scope: 1, criteria: 6, blast: 3 } });
    const scores: ComponentScores = {
      scope: { value: 1 },
      criteria: fallbackCoverage(0),
      blast: { value: 0 },
    };

    const result = computeDriftScore(scores, humanChange, cfg);

    // withFallback = 1 / 10 = 0.1; withExcluded = 1 / 4 = 0.25.
    expect(result.preAdjustmentScore).toBeCloseTo(0.25, 12);
    expect(result.coverageFallbackFloorApplied).toBe(true);
  });

  it('applies the floor through the scorer end to end and the uplift on top of it', async () => {
    const scorer = createDriftScorer([
      fixedComponent('scope', { value: 0.9 }),
      fixedComponent('criteria', fallbackCoverage(0)),
      fixedComponent('blast', { value: 0.6 }),
    ]);

    const result = await scorer.score(contract, agentChange, config(), live(), actor);

    expect(result.coverageFallbackFloorApplied).toBe(true);
    expect(result.preAdjustmentScore).toBeCloseTo(0.75, 12);
    expect(result.driftScore).toBeCloseTo(0.85, 12);
    expect(result.driftScore as number).toBeGreaterThanOrEqual(result.preAdjustmentScore as number);
  });
});
