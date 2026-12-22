/**
 * Loading a versioned dataset and wiring its coverage recording to the STUB provider
 * (Req 20.1, 20.4, 20.6).
 *
 * The runner (task 31.2) needs four things from a dataset version, and this module is all four:
 *
 * ```ts
 * const { dataset, recorded } = loadDatasetBundle();          // the two committed files
 * const fixtures = coverageFixtures(dataset, recorded);       // STUB scripts, keyed by hash pair
 * const provider = createStubCoverageProvider({ fixtures });
 * const forCase = provider.forKey(fixtureKeyOf(one));         // a CoverageProvider per case
 * const resolver = staticBlastResolver(one);                  // the recorded graph facts
 * ```
 *
 * ## Why the fixtures are built here and not read from the file
 *
 * The recording holds assessments — what the provider *said* — and that is all a recording can
 * hold. The degraded cases need the provider to fail instead, and a failure is not an assessment:
 * `LLM_TIMEOUT` and a malformed reply have no per-criterion answer to record. So a case names its
 * failure mode in {@link DatasetCase.coverageFault}, and {@link coverageFixtures} merges the two
 * into one script map — recorded assessments for the ordinary cases, a fault script for the
 * degraded ones. The fixture file stays a plain recording, which is what keeps it replaceable by
 * an actual `FORGE_LLM` capture.
 *
 * ## No Forge, by construction
 *
 * The imports here reach `src/core/`, `test/support/stubCoverage.ts`, and `node:fs`. Nothing
 * touches `src/container.ts`, `src/index.ts`, or `@forge/*`: `@forge/llm` builds its client at
 * import time and reading the Forge runtime outside a sandbox throws, so a single import of the
 * composition root would make `npm run eval` impossible to run locally (Req 20.6).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { BlastRadiusResolution, BlastResolver } from '../../src/core/scoring/blast';
import type { CoverageAssessments } from '../../src/core/coverage/types';
import {
  STUB_FAULT_SCRIPTS,
  assessmentFixtures,
  stubFixtureKey,
  type StubCoverageScript,
} from '../../test/support/stubCoverage';

import {
  CURRENT_DATASET_VERSION,
  coverageFixturePath,
  datasetPath,
  type CoverageFault,
  type DatasetBundle,
  type DatasetCase,
  type DatasetVersion,
  type LabelledDataset,
  type RecordedCoverage,
} from './types';

/* -------------------------------------------------------------------------- */
/* Reading the committed files                                                */
/* -------------------------------------------------------------------------- */

/** The repository root, relative to this module. */
const repositoryRoot = (): string => resolve(__dirname, '..', '..');

const readJson = (relativePath: string): unknown => {
  const absolute = resolve(repositoryRoot(), relativePath);

  try {
    return JSON.parse(readFileSync(absolute, 'utf8'));
  } catch (error) {
    throw new Error(
      `cannot read ${relativePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
};

/**
 * The dataset for a version (Req 20.1).
 *
 * Checked at the three points where a silently wrong file would make the whole run meaningless:
 * the version has to be the one that was asked for, there have to be cases, and the recorded
 * `caseCount` has to match the array — a count copied from an older generation would quietly
 * change every rate the harness reports.
 */
export const loadDataset = (
  version: DatasetVersion = CURRENT_DATASET_VERSION,
): LabelledDataset => {
  const parsed = readJson(datasetPath(version)) as LabelledDataset;

  if (parsed?.version !== version) {
    throw new Error(
      `${datasetPath(version)} declares version ${String(parsed?.version)}, expected ${version}`,
    );
  }
  if (!Array.isArray(parsed.cases) || parsed.cases.length === 0) {
    throw new Error(`${datasetPath(version)} holds no cases`);
  }
  if (parsed.caseCount !== parsed.cases.length) {
    throw new Error(
      `${datasetPath(version)} declares ${parsed.caseCount} cases but holds ${parsed.cases.length}`,
    );
  }

  return parsed;
};

/** The recorded coverage assessments for a version, keyed by hash pair (Req 6.6, 20.4). */
export const loadRecordedCoverage = (
  version: DatasetVersion = CURRENT_DATASET_VERSION,
): RecordedCoverage => {
  const parsed = readJson(coverageFixturePath(version));

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${coverageFixturePath(version)} is not a record of assessments`);
  }

  return parsed as RecordedCoverage;
};

/** Both committed files for a version, loaded together. */
export const loadDatasetBundle = (
  version: DatasetVersion = CURRENT_DATASET_VERSION,
): DatasetBundle => ({
  dataset: loadDataset(version),
  recorded: loadRecordedCoverage(version),
});

/* -------------------------------------------------------------------------- */
/* Fixture keys                                                               */
/* -------------------------------------------------------------------------- */

/**
 * The `<contractHash>::<changeSetHash>` key a case's coverage outcome is filed under (Req 6.6).
 *
 * The same pair the real coverage cache keys on, which is why a recording taken from a
 * `FORGE_LLM` run replays against the same contract and change indefinitely.
 */
export const fixtureKeyOf = (one: DatasetCase): string =>
  stubFixtureKey({
    contractHash: one.contract.contentHash,
    changeSetHash: one.changeSet.changeSetHash,
  });

/* -------------------------------------------------------------------------- */
/* Coverage scripts                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Each {@link CoverageFault} as the STUB script that produces it.
 *
 * Resolved out of {@link STUB_FAULT_SCRIPTS} rather than written out again, so the dataset's fault
 * vocabulary cannot drift from the provider's. Adding a mode to the provider without naming it
 * here is harmless; naming one here that the provider does not have fails loudly at load.
 */
export const coverageFaultScript = (fault: CoverageFault): StubCoverageScript => {
  const byMode = (mode: StubCoverageScript['mode']): StubCoverageScript | undefined =>
    STUB_FAULT_SCRIPTS.find((script) => script.mode === mode);

  const byFailureReason = (reason: string): StubCoverageScript | undefined =>
    STUB_FAULT_SCRIPTS.find(
      (script) => script.mode === 'FAIL' && (script as { reason?: string }).reason === reason,
    );

  const script =
    fault === 'TIMEOUT'
      ? byMode('TIMEOUT')
      : fault === 'THROW'
        ? byMode('THROW')
        : fault === 'MALFORMED_JSON'
          ? byMode('MALFORMED_JSON')
          : fault === 'MISSING_CRITERION'
            ? byMode('MISSING_CRITERION')
            : fault === 'EXTRA_KEY'
              ? byMode('EXTRA_KEY')
              : byFailureReason(`LLM_${fault}`);

  if (script === undefined) {
    throw new Error(`no STUB fault script produces ${fault}`);
  }

  return script;
};

/**
 * The STUB provider's script map for a whole dataset: recorded assessments for the ordinary
 * cases, a fault script for the degraded ones (Req 6.3, 6.4, 6.5, 20.4).
 *
 * Every case is covered. A case missing from both sources would reach the STUB's own default,
 * `LLM_INVALID_RESPONSE`, and silently become a degraded-path case — so a gap is reported here
 * rather than left to show up as an unexplained dip in the metrics.
 */
export const coverageFixtures = (
  dataset: LabelledDataset,
  recorded: RecordedCoverage,
): Readonly<Record<string, StubCoverageScript>> => {
  // `provider: 'STUB'` is left as the default: the recording stands in for `FORGE_LLM`, and the
  // Verdict should say which provider actually answered during the run.
  const scripts: Record<string, StubCoverageScript> = { ...assessmentFixtures(recorded) };

  for (const one of dataset.cases) {
    const key = fixtureKeyOf(one);

    if (one.coverageFault !== null) {
      scripts[key] = coverageFaultScript(one.coverageFault);
      continue;
    }
    if (scripts[key] === undefined) {
      throw new Error(`case ${one.id} has neither a recorded assessment nor a coverage fault`);
    }
  }

  return Object.freeze(scripts);
};

/** The recorded assessments for one case, or null when the case faults instead. */
export const recordedAssessmentsFor = (
  one: DatasetCase,
  recorded: RecordedCoverage,
): CoverageAssessments | null => recorded[fixtureKeyOf(one)] ?? null;

/* -------------------------------------------------------------------------- */
/* Blast radius                                                               */
/* -------------------------------------------------------------------------- */

/**
 * A {@link BlastResolver} that answers from a case's recorded graph facts (Req 7.1, 20.6).
 *
 * The real resolver runs Teamwork Graph traversals as the requesting user, which needs a Forge
 * environment. The facts it would have returned are recorded on the case instead, so the
 * Blast_Radius component — including its exclusion branch for an unresolvable graph (Req 7.4) —
 * runs unchanged with nothing behind it.
 */
export const staticBlastResolver = (one: DatasetCase): BlastResolver => ({
  resolve: (): Promise<BlastRadiusResolution> =>
    Promise.resolve({
      impactedTeams: [...one.graph.impactedTeams],
      dependents: [...one.graph.dependents],
      ownership: one.graph.ownership,
      dependencies: one.graph.dependencies,
    }),
});

/* -------------------------------------------------------------------------- */
/* Convenience re-exports                                                     */
/* -------------------------------------------------------------------------- */

export {
  CASE_CONDITIONS,
  CURRENT_DATASET_VERSION,
  COVERAGE_FAULTS,
  DATASET_VERSIONS,
  DRIFT_CATEGORIES,
  DRIFT_LABELS,
  POSITIVE_DRIFT_CATEGORIES,
  coverageFixturePath,
  datasetPath,
} from './types';
export type {
  CaseCondition,
  CoverageFault,
  DatasetBundle,
  DatasetCase,
  DatasetGraph,
  DatasetVersion,
  DriftCategory,
  DriftLabel,
  LabelledDataset,
  RecordedCoverage,
} from './types';
