/**
 * The harness end to end (Req 20.2, 20.3, 20.4, 20.5, 20.6).
 *
 * Six claims are worth more than the numbers themselves, because each one is a way the harness
 * could look fine and mean nothing:
 *
 * 1. **It runs with no Forge environment.** `npm run eval` is spawned as a child process with
 *    every `FORGE_*` variable stripped, and has to exit 0 (Req 20.6). This is the claim a judge
 *    will test first, and it is the one that breaks silently — `@forge/llm` constructs its client
 *    at import time, so a single convenience import three modules away turns the harness into a
 *    crash.
 * 2. **No `@forge/*` module is reachable.** Two independent checks: the spawned run reports its
 *    own require-cache count, and the harness's source tree is scanned for the imports that would
 *    make it non-zero. The first proves it today; the second says *why* and fails on the commit
 *    that would change it.
 * 3. **Two runs agree byte for byte.** The determinism Req 20.5 asks for, checked on the
 *    serialized artifacts rather than on a few sampled fields, because a `generatedAt` is exactly
 *    the kind of thing a field-by-field comparison would miss.
 * 4. **Every baseline produced a result.** A baseline that silently scored zero cases would make
 *    the comparison in Req 20.2 vacuous while still filling in a row.
 * 5. **The ablation signals are real.** The dataset was built with two load-bearing mechanisms —
 *    the blast-radius ASK floor and the authorship uplift — and the ablation has to show them
 *    going away when they are switched off. An ablation whose numbers never move is not measuring
 *    the components; it is measuring nothing.
 * 6. **A Reason_Code shortfall carries the evidence for its own reading.** Four of the six name a
 *    Policy_Rule the Change_Set matched, so the missing code is the dataset over-specifying — the
 *    rule fired, and a floor records its Reason_Code only when it raises an action the threshold
 *    map had not already decided. Two name no rule at all, and that is a different finding: the
 *    Verdict carries nothing to check them against. A table that showed the missing code without
 *    the matched ids would read like an engine defect in all six.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { COMPONENT_KEYS } from '../src/core/types';

import { loadDatasetBundle } from './dataset/index';
import {
  ABLATION_VARIANTS,
  APP_RUN_ID,
  assertNoForgeRuntime,
  forgeModulesIn,
  resultsBasename,
  runEvaluation,
  type EvaluationResult,
} from './harness';
import { BASELINES } from './baselines';
import type { ReasonCodeShortfall } from './metrics';
import type { CaseRow, RunReport } from './report';

const repositoryRoot = resolve(__dirname, '..');
const { dataset } = loadDatasetBundle();

/** One ablated run plus the baselines, shared by every assertion below. */
let result: EvaluationResult;

beforeAll(async () => {
  result = await runEvaluation({ ablation: true });
}, 60_000);

const runNamed = (id: string): RunReport | undefined =>
  [...result.artifact.runs, ...result.artifact.ablation].find((report) => report.id === id);

/** The flagged count for one drift category in one run: `12` of `12`, or null when absent. */
const caught = (id: string, category: string): number | null =>
  runNamed(id)?.metrics.byCategory.find((one) => one.key === category)?.flagged ?? null;

/** The app run's Reason_Code shortfalls, in dataset order. */
const appShortfalls = (): readonly ReasonCodeShortfall[] =>
  runNamed(APP_RUN_ID)?.reasonCodes?.shortfalls ?? [];

/** The shortfalls naming a policy code, which a matched Policy_Rule should account for. */
const policyShortfalls = (): readonly ReasonCodeShortfall[] =>
  appShortfalls().filter((one) => one.missing.some((code) => code.startsWith('POLICY_')));

/** The recorded row for a case, which is where the matched rule ids live. */
const rowOf = (caseId: string): CaseRow | undefined =>
  result.artifact.cases.find((one) => one.id === caseId);

/* -------------------------------------------------------------------------- */
/* 1 & 2: no Forge environment, no @forge module                              */
/* -------------------------------------------------------------------------- */

describe('npm run eval, with no Forge environment (Req 20.6)', () => {
  /** The environment a judge has: whatever they already had, minus anything Forge put there. */
  const withoutForge = (): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env };

    for (const key of Object.keys(env)) {
      if (key.toUpperCase().startsWith('FORGE')) {
        delete env[key];
      }
    }

    return env;
  };

  let stdout = '';

  beforeAll(() => {
    // `--no-write` so the test cannot depend on, or disturb, eval/results/.
    stdout = execFileSync('npm', ['run', 'eval', '--silent', '--', '--ablation', '--no-write'], {
      cwd: repositoryRoot,
      env: withoutForge(),
      encoding: 'utf8',
      // A failure here throws with the child's output attached, which is what a reader needs.
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }, 120_000);

  it('completes and replays the whole dataset', () => {
    expect(stdout).toContain(`replayed ${String(dataset.caseCount)} cases from ${dataset.version}`);
    expect(stdout).toContain(`seed ${String(dataset.seed)}`);
  });

  it('reports no @forge/* module in its own require cache', () => {
    // The runner prints this from the live cache under tsx, where the cache is real. Asserting on
    // the child's own report is what makes the claim about the harness rather than about vitest's
    // module registry.
    expect(stdout).toContain('forgeModulesLoaded: 0');
  });

  it('prints the app row beside every baseline, and the ablation variants', () => {
    expect(stdout).toContain(APP_RUN_ID);

    for (const baseline of BASELINES) {
      expect(stdout).toContain(baseline.id);
    }
    for (const variant of ABLATION_VARIANTS) {
      expect(stdout).toContain(variant.id);
    }
  });

  it('writes the results file only when asked, under <dataset>-<seed>', () => {
    expect(stdout).toContain(`${resultsBasename(result.artifact.dataset)}.json`);
    expect(stdout).toContain('--no-write: nothing written');
  });
});

describe('the harness source tree reaches no Forge import (Req 20.6)', () => {
  /** Every `.ts` file under a directory, recursively, sorted. */
  const typescriptFiles = (directory: string): readonly string[] => {
    const found: string[] = [];

    for (const entry of readdirSync(directory).sort()) {
      const path = join(directory, entry);

      if (statSync(path).isDirectory()) {
        found.push(...typescriptFiles(path));
      } else if (entry.endsWith('.ts')) {
        found.push(path);
      }
    }

    return found;
  };

  /**
   * The modules the harness is allowed to reach, as sources to scan.
   *
   * `src/core/**` has its own purity lint for `@forge/*` (see `eslint.config.js`), so the gap this
   * closes is `eval/**` and the STUB provider, which that rule does not cover.
   */
  const harnessSources = (): readonly string[] => [
    ...typescriptFiles(resolve(repositoryRoot, 'eval')),
    resolve(repositoryRoot, 'test/support/stubCoverage.ts'),
  ];

  it('imports no @forge/* package', () => {
    const offenders = harnessSources().filter((path) =>
      /from\s+'@forge\//.test(readFileSync(path, 'utf8')),
    );

    expect(offenders).toEqual([]);
  });

  it('imports neither the composition root nor the app entry point', () => {
    // Both pull in `@forge/llm`, which builds its client at import time and throws outside a
    // sandbox — the single change that would make `npm run eval` unrunnable locally. Matched on
    // the `src/` prefix, so the harness's own `./dataset/index` is not mistaken for `src/index`.
    const offenders = harnessSources().filter((path) =>
      /from\s+'[^']*src\/(?:container|index)'/.test(readFileSync(path, 'utf8')),
    );

    expect(offenders).toEqual([]);
  });

  it('fails a run that did load one, naming the offender', () => {
    expect(() =>
      assertNoForgeRuntime(['/repo/node_modules/@forge/llm/out/index.js']),
    ).toThrow(/@forge\/llm/);
    expect(() => assertNoForgeRuntime([])).not.toThrow();
  });

  it('recognises a Forge module path on either separator', () => {
    expect(
      forgeModulesIn([
        '/repo/node_modules/@forge/api/out/index.js',
        'C:\\repo\\node_modules\\@forge\\kvs\\out\\index.js',
        '/repo/node_modules/forge-helper/index.js',
        '/repo/src/core/types.ts',
      ]),
    ).toEqual([
      // Sorted by code unit, so `/` precedes `C`.
      '/repo/node_modules/@forge/api/out/index.js',
      'C:\\repo\\node_modules\\@forge\\kvs\\out\\index.js',
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* 3: determinism (Req 20.5)                                                  */
/* -------------------------------------------------------------------------- */

describe('reproducibility (Req 20.5)', () => {
  it('produces byte-identical artifacts across two runs of the same dataset', async () => {
    const second = await runEvaluation({ ablation: true });

    expect(second.json).toBe(result.json);
    expect(second.markdown).toBe(result.markdown);
  }, 60_000);

  it('records nothing that could differ between runs: no timestamp, no duration, no host', () => {
    // The usual way a benchmark loses its determinism property is its own output, not its maths.
    expect(result.json).not.toMatch(/generatedAt|timestamp|durationMs|elapsed|hostname|\bpid\b/i);
  });

  it('carries the identity a rerun is reproducible from', () => {
    expect(result.artifact.dataset.version).toBe(dataset.version);
    expect(result.artifact.dataset.seed).toBe(dataset.seed);
    expect(result.artifact.dataset.generator).toBe(dataset.generator);
    expect(result.artifact.dataset.coverageFixtures).toBe(dataset.coverageFixtures);
    expect(result.artifact.configuration.version).toBe(dataset.configuration.version);
  });

  it('replays every case through the recorded coverage fixtures (Req 20.4)', () => {
    // One STUB call per case: the provider really was consulted, so the coverage component is
    // measured rather than quietly excluded.
    expect(result.coverageCalls).toBe(dataset.caseCount);
    expect(result.outcomes).toHaveLength(dataset.caseCount);
    expect(result.outcomes.map((one) => one.caseId)).toEqual(dataset.cases.map((one) => one.id));
  });
});

/* -------------------------------------------------------------------------- */
/* 4: the app and its baselines (Req 20.2)                                    */
/* -------------------------------------------------------------------------- */

describe('app against the baselines (Req 20.2)', () => {
  it('reports the app and at least the two baselines Req 20.2 names, plus the extra one', () => {
    expect(result.artifact.runs.map((report) => report.id)).toEqual([
      APP_RUN_ID,
      'scope-only',
      'keyword-overlap',
      'deterministic-coverage',
    ]);
  });

  it('scores every case in every run: a baseline cannot fill a row without measuring', () => {
    for (const report of [...result.artifact.runs, ...result.artifact.ablation]) {
      const { classification } = report.metrics;

      expect(classification.cases, report.id).toBe(dataset.caseCount);
      expect(
        classification.truePositives +
          classification.falsePositives +
          classification.falseNegatives +
          classification.trueNegatives,
        report.id,
      ).toBe(dataset.caseCount);
      expect(classification.precision, report.id).toBeGreaterThanOrEqual(0);
      expect(classification.recall, report.id).toBeLessThanOrEqual(1);
    }
  });

  it('separates the app from every baseline on F1', () => {
    const app = runNamed(APP_RUN_ID);

    for (const baseline of BASELINES) {
      expect(
        runNamed(baseline.id)?.metrics.classification.f1,
        baseline.id,
      ).toBeLessThan(app?.metrics.classification.f1 ?? 0);
    }
  });

  it('shows each baseline blind to the drift its method cannot see', () => {
    // Scope_Mismatch reads paths, so a change inside its Declared_Areas that ignores the
    // Acceptance_Criteria is invisible to it (Req 5.1 vs 6.2).
    expect(caught('scope-only', 'MISSING_CRITERIA')).toBe(0);
    // Neither lexical check reads the Teamwork Graph, so cross-team reach is invisible (Req 7.1).
    expect(caught('scope-only', 'CROSS_TEAM')).toBe(0);
    expect(caught('deterministic-coverage', 'CROSS_TEAM')).toBe(0);
  });

  it('attaches Reason_Code containment to Verdict-producing runs only', () => {
    expect(runNamed(APP_RUN_ID)?.reasonCodes).toBeDefined();

    for (const baseline of BASELINES) {
      expect(runNamed(baseline.id)?.reasonCodes, baseline.id).toBeUndefined();
    }
  });

  it('projects the matched Policy_Rule ids onto every case row', () => {
    // Projection fidelity, not a re-derivation: the row has to carry what the replay recorded, or
    // the shortfall table below is reading a different run than the metrics are.
    expect(result.artifact.cases.map((one) => one.matchedRules)).toEqual(
      result.outcomes.map((one) => one.matchedRules),
    );
    expect(result.artifact.cases).toHaveLength(dataset.caseCount);
  });

  it('shows a policy Reason_Code shortfall beside the rule that did match', () => {
    // The four `POLICY_REQUIRE_APPROVAL` shortfalls are the dataset over-specifying, not an engine
    // defect: the rule matched and its id is on the Verdict. The code is absent only because a
    // floor records its Reason_Code when it *raises* the action, and the threshold map had already
    // put these at ASK — which is why `decidingRule` reads THRESHOLD. Without the matched id in
    // the row the table would read like a rule that never fired.
    expect(policyShortfalls()).not.toEqual([]);

    for (const one of policyShortfalls()) {
      const row = rowOf(one.caseId);

      expect(row?.matchedRules, one.caseId).not.toEqual([]);
      expect(row?.decidingRule, one.caseId).toBe('THRESHOLD');
      expect(
        result.markdown,
        one.caseId,
      ).toContain(
        `| ${one.caseId} | ${one.missing.join(', ')} | THRESHOLD | ` +
          `${(row?.matchedRules ?? []).join(', ')} |`,
      );
    }
  });

  it('separates the shortfalls the record explains from the ones it cannot', () => {
    // The other two are a genuine observability gap rather than a dataset nit: agent containment
    // reads a Change_Set field no Verdict carries, so a stored record cannot tell an agent change
    // with an accountable human from one without. The report has to say which reading is which.
    const shortfalls = appShortfalls();
    const unexplained = shortfalls.filter((one) => (rowOf(one.caseId)?.matchedRules ?? []).length === 0);

    expect(shortfalls.length - unexplained.length).toBe(policyShortfalls().length);
    expect(unexplained.flatMap((one) => one.missing)).toEqual([
      'AGENT_CONTAINMENT',
      'AGENT_CONTAINMENT',
    ]);

    expect(result.markdown).toContain('| case | missing | deciding rule | matched Policy_Rules |');
    expect(result.markdown).toContain(
      `- ${String(shortfalls.length - unexplained.length)}/${String(shortfalls.length)} name a ` +
        `Policy_Rule the Change_Set matched`,
    );
    expect(result.markdown).toContain(
      `- ${String(unexplained.length)}/${String(shortfalls.length)} name no matched rule`,
    );
    expect(result.markdown).toMatch(/recoverable from the record/);
    expect(result.markdown).toMatch(/observability gap/);

    for (const one of unexplained) {
      expect(result.markdown, one.caseId).toContain(
        `| ${one.caseId} | ${one.missing.join(', ')} | THRESHOLD | none |`,
      );
    }
  });

  it('ships the construction caveat with the numbers', () => {
    // Near-perfect agreement with `expectedAction` is a consistency check, because the dataset
    // generator already rejected any case whose data did not produce its authored action. A
    // report that printed 1.00 without saying so would be the demo path the harness rules out.
    expect(result.artifact.measurement.caveat).toMatch(/consistency check/);
    expect(result.markdown).toContain(result.artifact.measurement.caveat);
  });
});

/* -------------------------------------------------------------------------- */
/* 5: ablation (Req 20.3)                                                     */
/* -------------------------------------------------------------------------- */

describe('ablation (Req 20.3)', () => {
  it('disables each scoring component in turn, then the authorship adjuster', () => {
    expect(result.artifact.ablation.map((report) => report.id)).toEqual([
      ...COMPONENT_KEYS.map((key) => `no-${key}`),
      'no-authorship',
    ]);
  });

  it('loses the whole cross-team family when Blast_Radius is disabled', () => {
    // The cross-team cases are answered by the ASK floor at `blastRadiusTeamFloor`, not by the
    // score: their composites sit around 0.29–0.35, below the 0.4 ASK threshold. The floor reads
    // `teamCount` off the component's own detail (Req 10.4), so disabling the component removes
    // the floor as well as the score, and every one of them becomes ALLOW.
    expect(caught(APP_RUN_ID, 'CROSS_TEAM')).toBe(12);
    expect(caught('no-blast', 'CROSS_TEAM')).toBe(0);
  });

  it('loses half the risky-agent family when the authorship adjuster is disabled', () => {
    expect(caught(APP_RUN_ID, 'RISKY_AGENT_CHANGE')).toBe(10);
    expect(caught('no-authorship', 'RISKY_AGENT_CHANGE')).toBe(5);
  });

  it('shows the authorship uplift as the only thing carrying five of them over the threshold', () => {
    // Every risky-agent case is raised by the uplift (Req 8.3, 8.4), and for five of them the
    // raise is load-bearing: their pre-adjustment composite is 0.3938 or 0.3382, under the 0.4
    // ASK threshold, so without the uplift the threshold map answers ALLOW.
    //
    // The other five survive the ablation on grounds the adjuster never touched: three sit at
    // 0.5882, already past the threshold, and two are floored to ASK by agent containment, which
    // is a decision-chain rule rather than a score adjustment (Req 10.7). That is why the family
    // loses five rather than all ten — and the two that containment saves are exactly the two
    // carrying `UNRESOLVED_AGENT_OPERATOR`.
    const family = result.outcomes.filter((one) => one.driftCategory === 'RISKY_AGENT_CHANGE');
    const raised = family.filter(
      (one) =>
        one.preAdjustmentScore !== 'UNAVAILABLE' &&
        one.driftScore !== 'UNAVAILABLE' &&
        one.driftScore > one.preAdjustmentScore,
    );
    const belowThresholdWithoutUplift = raised.filter(
      (one) =>
        one.preAdjustmentScore !== 'UNAVAILABLE' &&
        one.preAdjustmentScore < dataset.configuration.askThreshold,
    );
    const containedAnyway = belowThresholdWithoutUplift.filter((one) =>
      one.conditions.includes('UNRESOLVED_AGENT_OPERATOR'),
    );

    expect(family).toHaveLength(10);
    expect(raised).toHaveLength(10);
    expect(belowThresholdWithoutUplift).toHaveLength(7);
    expect(containedAnyway).toHaveLength(2);
    expect(belowThresholdWithoutUplift.length - containedAnyway.length).toBe(5);

    const lowest = belowThresholdWithoutUplift[0]?.preAdjustmentScore;

    expect(typeof lowest === 'number' ? lowest : 1).toBeCloseTo(0.3938, 4);
  });

  it('loses the whole missing-criteria family when Criteria_Coverage is disabled', () => {
    expect(caught(APP_RUN_ID, 'MISSING_CRITERIA')).toBe(16);
    expect(caught('no-criteria', 'MISSING_CRITERIA')).toBe(0);
  });

  it('never flags an aligned change in any variant: an ablation only ever removes signal', () => {
    for (const report of result.artifact.ablation) {
      expect(report.metrics.classification.falsePositives, report.id).toBe(0);
    }
  });

  it('keeps the hard rules out of the scorer: protected areas survive every ablation', () => {
    // The protected-area override is a chain rule, not a component, so no weight change can
    // reach it (Req 10.2, 10.10).
    for (const report of [runNamed(APP_RUN_ID), ...result.artifact.ablation]) {
      expect(caught(report?.id ?? '', 'PROTECTED_AREA'), report?.id).toBe(10);
    }
  });
});
