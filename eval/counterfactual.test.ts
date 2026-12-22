/**
 * Counterfactual coverage in the evaluation harness (Req 25.8, 20.2, 20.5).
 *
 * Two layers. The aggregation is checked on hand-built rows, where every number can be worked out
 * on paper, including the denominators that are easy to get wrong (an ALLOW is not "no path", and
 * the mean is over the cases that have an alternative). Then the whole harness is checked on the
 * committed dataset, where the claims worth pinning are the ones that follow from the design
 * rather than from the data: the app cannot offer a way out of a verdict that comes from a held
 * component, so the Criteria_Coverage and Blast_Radius families have no path, and a protected-area
 * BLOCK always has one, because the only thing it needs is the protected path gone.
 */

import { beforeAll, describe, expect, it } from 'vitest';

import { HELD_COMPONENTS } from '../src/core/counterfactual';

import {
  counterfactualCases,
  counterfactualCoverage,
  type CounterfactualCase,
} from './counterfactual';
import { coverageFixtures, loadDatasetBundle } from './dataset/index';
import { runEvaluation, type EvaluationResult } from './harness';
import { createCoverageFixtures, replayCases } from './pipeline';

const { dataset, recorded } = loadDatasetBundle();

/* -------------------------------------------------------------------------- */
/* Aggregation                                                                */
/* -------------------------------------------------------------------------- */

const row = (overrides: Partial<CounterfactualCase> & { caseId: string }): CounterfactualCase => ({
  label: 'DRIFTED',
  driftCategory: 'SCOPE_CREEP',
  action: 'ASK',
  status: 'ALTERNATIVES',
  alternatives: 1,
  fewestRemoved: 1,
  reachesAllow: true,
  truncatedCandidates: false,
  noPathDecidingRule: null,
  ...overrides,
});

describe('counterfactualCoverage', () => {
  const rows: readonly CounterfactualCase[] = [
    row({ caseId: 'a', fewestRemoved: 1, reachesAllow: true }),
    row({ caseId: 'b', fewestRemoved: 3, reachesAllow: false, truncatedCandidates: true }),
    row({
      caseId: 'c',
      driftCategory: 'CROSS_TEAM',
      action: 'ASK',
      status: 'NO_PATH_TO_ALLOW',
      alternatives: 0,
      fewestRemoved: null,
      reachesAllow: false,
      noPathDecidingRule: 'BLAST_RADIUS_FLOOR',
    }),
    // A drift the app let through: nothing to advise, and not a "no path".
    row({
      caseId: 'd',
      action: 'ALLOW',
      status: 'NOT_APPLICABLE',
      alternatives: 0,
      fewestRemoved: null,
      reachesAllow: false,
    }),
    // An aligned change the app flagged anyway.
    row({ caseId: 'e', label: 'ALIGNED', driftCategory: 'ALIGNED', fewestRemoved: 2 }),
  ];

  const coverage = counterfactualCoverage(rows, HELD_COMPONENTS);

  it('takes the flagged cases as the denominator, so an ALLOW does not read as "no path"', () => {
    expect(coverage.drifted).toMatchObject({
      cases: 4,
      flagged: 3,
      withAlternatives: 2,
      noPath: 1,
      reachAllow: 1,
      truncated: 1,
    });
    expect(coverage.drifted.alternativesShare).toBeCloseTo(2 / 3, 10);
    expect(coverage.drifted.reachAllowShare).toBeCloseTo(1 / 3, 10);
  });

  it('averages the best alternative over the cases that have one', () => {
    expect(coverage.drifted.meanRemovedPaths).toBe(2);
    expect(coverage.all.meanRemovedPaths).toBeCloseTo((1 + 3 + 2) / 3, 10);
  });

  it('keeps the aligned false positives out of the DRIFTED headline but in `all`', () => {
    expect(coverage.all.cases).toBe(5);
    expect(coverage.all.flagged).toBe(4);
    expect(coverage.drifted.cases).toBe(4);
  });

  it('names why there was no path, by deciding rule', () => {
    expect(coverage.drifted.noPathReasons).toEqual([
      { decidingRule: 'BLAST_RADIUS_FLOOR', cases: 1 },
    ]);
  });

  it('slices DRIFTED by the five positive categories, empty ones included', () => {
    expect(coverage.byCategory.map((one) => one.key)).toEqual([
      'SCOPE_CREEP',
      'MISSING_CRITERIA',
      'CROSS_TEAM',
      'PROTECTED_AREA',
      'RISKY_AGENT_CHANGE',
    ]);
    expect(coverage.byCategory.find((one) => one.key === 'PROTECTED_AREA')).toMatchObject({
      cases: 0,
      flagged: 0,
      alternativesShare: 0,
      meanRemovedPaths: 0,
    });
    expect(coverage.byCategory.find((one) => one.key === 'CROSS_TEAM')).toMatchObject({
      flagged: 1,
      noPath: 1,
    });
  });

  it('reports 0 rather than NaN when nothing was flagged', () => {
    const none = counterfactualCoverage([], HELD_COMPONENTS);

    expect(none.all).toMatchObject({
      cases: 0,
      flagged: 0,
      alternativesShare: 0,
      reachAllowShare: 0,
      meanRemovedPaths: 0,
    });
  });

  it('is independent of row order', () => {
    expect(counterfactualCoverage([...rows].reverse(), HELD_COMPONENTS)).toEqual(coverage);
  });
});

/* -------------------------------------------------------------------------- */
/* The whole harness                                                          */
/* -------------------------------------------------------------------------- */

describe('counterfactual coverage over the committed dataset (Req 25.8)', () => {
  let result: EvaluationResult;

  beforeAll(async () => {
    result = await runEvaluation();
  }, 60_000);

  it('accounts for every flagged case exactly once', () => {
    const { all, drifted } = result.artifact.counterfactual;
    const flaggedByApp = result.outcomes.filter((one) => one.action !== 'ALLOW');

    expect(all.flagged).toBe(flaggedByApp.length);
    expect(all.withAlternatives + all.noPath).toBe(all.flagged);
    expect(all.reachAllow).toBeLessThanOrEqual(all.withAlternatives);
    expect(drifted.flagged).toBe(
      flaggedByApp.filter((one) => one.label === 'DRIFTED').length,
    );
    expect(all.cases).toBe(dataset.caseCount);
  });

  it('names the components it held, so the advice states its assumptions (Req 25.5)', () => {
    expect(result.artifact.counterfactual.held).toEqual(['criteria', 'blast']);
  });

  it('marks ALLOW rows NOT_APPLICABLE and flagged rows with a result', () => {
    for (const [index, one] of result.artifact.cases.entries()) {
      const action = result.outcomes[index]?.action;

      if (action === 'ALLOW') {
        expect(one.pathToAllow?.status, one.id).toBe('NOT_APPLICABLE');
      } else {
        expect(['ALTERNATIVES', 'NO_PATH_TO_ALLOW'], one.id).toContain(one.pathToAllow?.status);
      }
    }
  });

  it('records counts and flags per case, and no changed path (Req 25.19)', () => {
    const rowKeys = new Set(
      result.artifact.cases.flatMap((one) => Object.keys(one.pathToAllow ?? {})),
    );

    expect([...rowKeys].sort()).toEqual([
      'alternatives',
      'fewestRemoved',
      'noPathDecidingRule',
      'reachesAllow',
      'status',
    ]);

    for (const changeSetPath of dataset.cases.flatMap((one) => one.changeSet.changedPaths)) {
      expect(JSON.stringify(result.artifact.counterfactual)).not.toContain(changeSetPath);
    }
  });

  it('finds no way out of a verdict that rests on a held component', () => {
    const { byCategory } = result.artifact.counterfactual;
    const slice = (key: string) => byCategory.find((one) => one.key === key);

    // Criteria_Coverage is held at its recorded value, so removing paths cannot raise it.
    expect(slice('MISSING_CRITERIA')).toMatchObject({ flagged: 16, withAlternatives: 0, noPath: 16 });
    // The ASK floor reads the recorded team count, which the analyzer holds as well (Req 25.9).
    expect(slice('CROSS_TEAM')).toMatchObject({ flagged: 12, withAlternatives: 0, noPath: 12 });
    expect(slice('CROSS_TEAM')?.noPathReasons).toEqual([
      { decidingRule: 'BLAST_RADIUS_FLOOR', cases: 12 },
    ]);
  });

  it('always has a path out of a protected-area block, and it reaches ALLOW', () => {
    expect(result.artifact.counterfactual.byCategory.find((one) => one.key === 'PROTECTED_AREA'))
      .toMatchObject({ flagged: 10, withAlternatives: 10, reachAllow: 10, meanRemovedPaths: 1 });
  });

  it('reports a share and a mean that follow from the counts', () => {
    const { drifted } = result.artifact.counterfactual;

    expect(drifted.alternativesShare).toBe(drifted.withAlternatives / drifted.flagged);
    expect(drifted.reachAllowShare).toBe(drifted.reachAllow / drifted.flagged);
    expect(drifted.meanRemovedPaths).toBeGreaterThanOrEqual(1);
    expect(drifted.meanRemovedPaths).toBeLessThanOrEqual(3);
  });

  it('puts the section in the Markdown report, before the findings', () => {
    const heading = result.markdown.indexOf('## Counterfactual coverage (Req 25.8)');

    expect(heading).toBeGreaterThan(-1);
    expect(heading).toBeLessThan(result.markdown.indexOf('## Findings'));
    expect(result.markdown).toContain('| group | flagged | with alternatives |');
    expect(result.markdown).toContain('| DRIFTED |');
  });

  it('adds no STUB coverage call: the analyzer holds the recorded component (Req 25.3)', () => {
    expect(result.coverageCalls).toBe(dataset.caseCount);
  });

  it('gives each case the same reading whatever else is replayed with it and in what order', async () => {
    const cfg = dataset.configuration;
    const scripts = coverageFixtures(dataset, recorded);
    const forward = counterfactualCases(
      dataset.cases,
      await replayCases(dataset.cases, cfg, createCoverageFixtures(scripts), dataset.environment),
      cfg,
    );

    const reversedCases = [...dataset.cases].reverse();
    const reversed = counterfactualCases(
      reversedCases,
      await replayCases(reversedCases, cfg, createCoverageFixtures(scripts), dataset.environment),
      cfg,
    );

    expect([...reversed].reverse()).toEqual(forward);
  });

  it('refuses a replay that does not line up with its cases', async () => {
    const cfg = dataset.configuration;
    const replayed = await replayCases(
      dataset.cases.slice(0, 2),
      cfg,
      createCoverageFixtures(coverageFixtures(dataset, recorded)),
      dataset.environment,
    );

    expect(() => counterfactualCases(dataset.cases, replayed, cfg)).toThrow(/one replay per case/);
  });
});
