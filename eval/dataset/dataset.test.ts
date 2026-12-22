/**
 * Integrity of the committed evaluation dataset (Req 20.1, 20.4, 20.5, 20.6).
 *
 * Six things have to hold before any metric computed from this dataset means anything:
 *
 * 1. **It loads, and says what it is.** A dataset with no recorded version cannot be compared
 *    against an earlier run, which is the whole point of versioning it (Req 20.5).
 * 2. **Every case carries its ground truth.** A label, a drift category, an expected action.
 * 3. **The hashes are real.** The coverage recording is keyed by `(contractHash, changeSetHash)`;
 *    an invented hash makes the recording unreachable and turns every case into a silent
 *    degraded-path case (Req 6.6).
 * 4. **Every case has a coverage outcome.** A recorded assessment, or a named failure mode.
 * 5. **The configuration is usable.** Valid in the environment the dataset declares, and rejected
 *    in production — which is *why* it declares a non-production one (Req 9.2).
 * 6. **The artifacts match the generator.** Regenerating from the recorded seed reproduces the
 *    committed bytes, so the files and the code that explains them cannot part company.
 *
 * Nothing here imports the composition root or `@forge/*`, which is the same constraint the
 * harness itself runs under (Req 20.6).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { changeSetHash, normalize } from '../../src/core/changeSet';
import { validateConfiguration } from '../../src/core/config';
import { contentHash } from '../../src/core/contractHash';
import { createDeadline } from '../../src/core/deadline';
import { ASSESSMENTS, VERDICT_ACTIONS } from '../../src/core/types';

import {
  V1_SEED,
  generateDataset,
  serializeArtifact,
} from './generate';
import {
  coverageFaultScript,
  coverageFixtures,
  fixtureKeyOf,
  loadDatasetBundle,
  recordedAssessmentsFor,
  staticBlastResolver,
} from './index';
import {
  CASE_CONDITIONS,
  COVERAGE_FAULTS,
  CURRENT_DATASET_VERSION,
  DRIFT_CATEGORIES,
  DRIFT_LABELS,
  POSITIVE_DRIFT_CATEGORIES,
  coverageFixturePath,
  datasetPath,
} from './types';

const { dataset, recorded } = loadDatasetBundle();

/** Req 20.1 sets the floor; the generator aims well above it so each category has real mass. */
const MINIMUM_CASES = 100;

describe('evaluation dataset: identity', () => {
  it('records the version, seed, and generator a run is reproducible from', () => {
    expect(dataset.version).toBe(CURRENT_DATASET_VERSION);
    expect(dataset.seed).toBe(V1_SEED);
    expect(dataset.generator).toBe('eval/dataset/generate.ts');
    expect(dataset.coverageFixtures).toBe(coverageFixturePath(dataset.version));
  });

  it('declares a non-production environment, which is what permits the STUB provider', () => {
    expect(dataset.environment).not.toBe('production');
    expect(dataset.configuration.coverageProvider).toBe('STUB');
  });

  it('holds at least the hundred labelled cases Req 20.1 asks for', () => {
    expect(dataset.cases.length).toBeGreaterThanOrEqual(MINIMUM_CASES);
    expect(dataset.caseCount).toBe(dataset.cases.length);
  });

  it('gives every case a distinct id', () => {
    const ids = dataset.cases.map((one) => one.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => id.startsWith(`${dataset.version}-`))).toBe(true);
  });
});

describe('evaluation dataset: ground truth', () => {
  it('labels every case, with a category and an expected verdict', () => {
    for (const one of dataset.cases) {
      expect(DRIFT_LABELS).toContain(one.label);
      expect(DRIFT_CATEGORIES).toContain(one.driftCategory);
      expect(VERDICT_ACTIONS).toContain(one.expectedAction);
    }
  });

  it('keeps the label and the category in agreement', () => {
    for (const one of dataset.cases) {
      expect(one.driftCategory === 'ALIGNED').toBe(one.label === 'ALIGNED');
    }
  });

  it('never expects a drifted change to be allowed, nor an aligned one to be blocked', () => {
    for (const one of dataset.cases) {
      if (one.label === 'DRIFTED') {
        expect(one.expectedAction).not.toBe('ALLOW');
      } else {
        expect(one.expectedAction).toBe('ALLOW');
      }
    }
  });

  it('covers every drift category and every condition the schema names', () => {
    for (const category of DRIFT_CATEGORIES) {
      expect(dataset.categoryCounts[category]).toBeGreaterThan(0);
    }
    for (const condition of CASE_CONDITIONS) {
      expect(dataset.conditionCounts[condition]).toBeGreaterThan(0);
    }
    for (const category of POSITIVE_DRIFT_CATEGORIES) {
      expect(dataset.cases.some((one) => one.driftCategory === category)).toBe(true);
    }
  });

  it('reports counts that match the cases', () => {
    const counted = (predicate: (one: (typeof dataset.cases)[number]) => boolean): number =>
      dataset.cases.filter(predicate).length;

    for (const label of DRIFT_LABELS) {
      expect(dataset.labelCounts[label]).toBe(counted((one) => one.label === label));
    }
    for (const category of DRIFT_CATEGORIES) {
      expect(dataset.categoryCounts[category]).toBe(
        counted((one) => one.driftCategory === category),
      );
    }
    for (const condition of CASE_CONDITIONS) {
      expect(dataset.conditionCounts[condition]).toBe(
        counted((one) => one.conditions.includes(condition)),
      );
    }
  });

  it('keeps both classes large enough for a meaningful false-positive rate', () => {
    // A rate over a handful of negatives is noise. Both classes carry at least a third.
    expect(dataset.labelCounts.ALIGNED / dataset.caseCount).toBeGreaterThan(1 / 3);
    expect(dataset.labelCounts.DRIFTED / dataset.caseCount).toBeGreaterThan(1 / 3);
  });
});

describe('evaluation dataset: hashes', () => {
  it('stamps every contract with a hash that covers its own content', () => {
    for (const one of dataset.cases) {
      expect(one.contract.contentHash).toBe(contentHash(one.contract));
    }
  });

  it('stamps every Change_Set with a hash that covers its own content', () => {
    for (const one of dataset.cases) {
      expect(one.changeSet.changeSetHash).toBe(changeSetHash(one.changeSet));
    }
  });

  it('stores every Change_Set already normalized, so a replay cannot change it', () => {
    for (const one of dataset.cases) {
      expect(normalize(one.changeSet)).toEqual(one.changeSet);
    }
  });

  it('files every case under a distinct fixture key', () => {
    const keys = dataset.cases.map(fixtureKeyOf);

    expect(new Set(keys).size).toBe(keys.length);
  });

  it('links the Change_Set to the contract it is judged against', () => {
    for (const one of dataset.cases) {
      expect(one.changeSet.workItemKey).toBe(one.contract.workItemKey);
    }
  });
});

describe('evaluation dataset: coverage recording', () => {
  it('records an assessment for every case that is not a deliberate failure', () => {
    for (const one of dataset.cases) {
      const assessments = recordedAssessmentsFor(one, recorded);

      if (one.coverageFault === null) {
        expect(assessments, `case ${one.id}`).not.toBeNull();
      } else {
        expect(assessments, `case ${one.id}`).toBeNull();
        expect(COVERAGE_FAULTS).toContain(one.coverageFault);
      }
    }
  });

  it('assesses exactly the criterion ids the contract declares', () => {
    for (const one of dataset.cases) {
      const assessments = recordedAssessmentsFor(one, recorded);

      if (assessments === null) {
        continue;
      }

      expect(Object.keys(assessments).sort()).toEqual(
        one.contract.acceptanceCriteria.map(({ id }) => id).sort(),
      );
      for (const assessment of Object.values(assessments)) {
        expect(ASSESSMENTS).toContain(assessment);
      }
    }
  });

  it('leaves no recording that belongs to no case', () => {
    const keys = new Set(dataset.cases.map(fixtureKeyOf));

    for (const key of Object.keys(recorded)) {
      expect(keys.has(key), `orphan recording ${key}`).toBe(true);
    }
  });

  it('builds a STUB script for every case, scripted or faulting', () => {
    const scripts = coverageFixtures(dataset, recorded);

    for (const one of dataset.cases) {
      const script = scripts[fixtureKeyOf(one)];

      expect(script, `case ${one.id}`).toBeDefined();
      expect(script?.mode === 'ASSESS').toBe(one.coverageFault === null);
    }
  });

  it('resolves every named failure mode to a script the STUB provider supports', () => {
    for (const fault of COVERAGE_FAULTS) {
      expect(coverageFaultScript(fault)).toBeDefined();
    }
  });
});

describe('evaluation dataset: configuration and graph facts', () => {
  it('is valid in the environment it declares, and refused in production', () => {
    expect(validateConfiguration(dataset.configuration, dataset.environment)).toEqual([]);
    expect(validateConfiguration(dataset.configuration, 'production')).not.toEqual([]);
  });

  it('answers the blast resolver from the facts recorded on the case', async () => {
    for (const one of dataset.cases.slice(0, 5)) {
      // A fixed clock: the harness never reads a wall clock, here or in the runner (Req 20.5).
      const deadline = createDeadline(0, 10_000, () => 0);
      const resolution = await staticBlastResolver(one).resolve(
        one.contract,
        one.changeSet,
        deadline,
        one.actor,
      );

      expect(resolution.impactedTeams).toEqual(one.graph.impactedTeams);
      expect(resolution.dependents).toEqual(one.graph.dependents);
      expect(resolution.ownership).toEqual(one.graph.ownership);
      expect(resolution.dependencies).toEqual(one.graph.dependencies);
    }
  });
});

describe('evaluation dataset: reproducibility', () => {
  it('regenerates to the committed bytes from the recorded seed', () => {
    const regenerated = generateDataset(dataset.seed);
    const root = resolve(__dirname, '..', '..');

    expect(serializeArtifact(regenerated.dataset)).toBe(
      readFileSync(resolve(root, datasetPath(dataset.version)), 'utf8'),
    );
    expect(serializeArtifact(regenerated.recorded)).toBe(
      readFileSync(resolve(root, coverageFixturePath(dataset.version)), 'utf8'),
    );
  });

  it('produces the same dataset twice from the same seed', () => {
    expect(serializeArtifact(generateDataset(V1_SEED).dataset)).toBe(
      serializeArtifact(generateDataset(V1_SEED).dataset),
    );
  });
});
