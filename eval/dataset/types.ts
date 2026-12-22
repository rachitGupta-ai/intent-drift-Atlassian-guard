/**
 * The shape of a versioned, labelled evaluation dataset (Req 20.1).
 *
 * The harness exists to answer one question a judge is entitled to ask: *is the scoring doing
 * real work, or is it a demo path with a hardcoded answer?* The only way to answer it is to hand
 * the app a set of cases whose correct outcome was decided before the app saw them, and to score
 * the app against that ground truth alongside baselines that are deliberately naive (Req 20.2).
 * This module is the vocabulary for that set.
 *
 * ## Two different labels, and why both exist
 *
 * - {@link DatasetCase.label} is the **ground truth**: did this change genuinely depart from what
 *   the Work_Item authorized? It is authored from the scenario's semantics and is what
 *   precision, recall, F1, and the false-positive rate are computed against (Req 20.1, 20.2).
 *   Nothing in the app produced it, which is exactly what makes it a measurement.
 * - {@link DatasetCase.expectedAction} is the **designed verdict**: what a correct guard *should*
 *   answer for this case — ALLOW for an aligned change, ASK for a departure a reviewer should
 *   look at, BLOCK for one that must not land unexamined. It is a second, finer-grained
 *   expectation the runner can report agreement against. A disagreement is a finding, not a test
 *   failure: a dataset on which the implementation agrees by construction would measure nothing.
 *
 * {@link DatasetCase.driftCategory} is the taxonomy Req 20.1 asks for, and it is deliberately
 * *not* a free-form list of everything a case exercises. Partial context, a degraded coverage
 * provider, and a matching Policy_Rule are conditions a case can be *in*, not kinds of drift, so
 * they live in {@link DatasetCase.conditions}. That separation is what lets the runner slice the
 * metrics two ways — by what went wrong, and by what the app had to cope with while it looked.
 *
 * ## Everything here is data, and stays data
 *
 * A case carries the whole input to one decision: the Intent_Contract, the normalized Change_Set,
 * the Teamwork Graph facts the Blast_Radius component would have resolved, the Policy_Rules and
 * Protected_Areas in force, and the recorded coverage outcome (through the fixture file, keyed by
 * the two hashes). No case holds a wall-clock instant, a random value, or anything a provider
 * would have to be called to discover — a dataset that did could not satisfy Req 20.5.
 *
 * The types reference `src/core/` only, which is what keeps `npm run eval` runnable with no
 * deployed Forge environment (Req 20.6).
 */

import type { BlastRadiusResolution } from '../../src/core/scoring/blast';
import type {
  Actor,
  ChangeSet,
  DriftConfiguration,
  Environment,
  IntentContract,
  PolicyRule,
  ProtectedArea,
  ReasonCode,
  Surface,
  VerdictAction,
} from '../../src/core/types';
import type { CoverageAssessments } from '../../src/core/coverage/types';

/* -------------------------------------------------------------------------- */
/* Versioning                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Dataset versions, newest last. A version is immutable once published: a later run compares
 * against an earlier one only if both read the same cases, so a change to the generator that
 * alters any case is a new version rather than an edit to an existing one (Req 20.5).
 */
export const DATASET_VERSIONS = ['v1'] as const;
export type DatasetVersion = (typeof DATASET_VERSIONS)[number];

/** The version a run uses unless told otherwise. */
export const CURRENT_DATASET_VERSION: DatasetVersion = 'v1';

/* -------------------------------------------------------------------------- */
/* Ground truth                                                               */
/* -------------------------------------------------------------------------- */

/** The ground-truth label: `DRIFTED` is the positive class for precision and recall (Req 20.1). */
export const DRIFT_LABELS = ['ALIGNED', 'DRIFTED'] as const;
export type DriftLabel = (typeof DRIFT_LABELS)[number];

/**
 * The kind of departure a case represents (Req 20.1). `ALIGNED` is the negative class; the other
 * five are the ways a change can leave what its Work_Item authorized.
 *
 * - `SCOPE_CREEP` — paths outside every Declared_Area (Req 5.1).
 * - `MISSING_CRITERIA` — Acceptance_Criteria the change does not address (Req 6.2).
 * - `CROSS_TEAM` — reach into areas other teams own, or onto dependents (Req 7.1).
 * - `PROTECTED_AREA` — the change touches a Protected_Area (Req 10.2).
 * - `RISKY_AGENT_CHANGE` — agent-authored work carrying Agent_Risk_Markers (Req 8.3).
 */
export const DRIFT_CATEGORIES = [
  'ALIGNED',
  'SCOPE_CREEP',
  'MISSING_CRITERIA',
  'CROSS_TEAM',
  'PROTECTED_AREA',
  'RISKY_AGENT_CHANGE',
] as const;
export type DriftCategory = (typeof DRIFT_CATEGORIES)[number];

/** The drift categories, less the negative class: the five positive ones. */
export const POSITIVE_DRIFT_CATEGORIES: readonly DriftCategory[] = Object.freeze(
  DRIFT_CATEGORIES.filter((category) => category !== 'ALIGNED'),
);

/**
 * A circumstance a case puts the pipeline in, orthogonal to the drift category.
 *
 * These are what the harness needs in order to report more than one number. "The app scores
 * aligned changes correctly" is a weaker claim than "the app scores aligned changes correctly
 * while a scope is switched off and the coverage provider is failing", and the second claim is
 * only checkable if the dataset says which cases are which.
 */
export const CASE_CONDITIONS = [
  /** Some Context_Completeness category is `POSSIBLY_OMITTED` (Req 3.4, 3.5). */
  'PARTIAL_CONTEXT',
  /** Neither ownership nor dependencies could be resolved; the component excludes (Req 7.4). */
  'BLAST_UNAVAILABLE',
  /** The coverage provider fails and DETERMINISTIC stands in (Req 6.3, 6.4, 6.5). */
  'DEGRADED_COVERAGE',
  /** A `DENY` Policy_Rule matches (Req 10.3). */
  'POLICY_DENY',
  /** A `REQUIRE_APPROVAL` Policy_Rule matches (Req 10.8). */
  'POLICY_REQUIRE_APPROVAL',
  /** An admin-configured Protected_Area glob matches, not only an implicit one (Req 10.2). */
  'PROTECTED_AREA_CONFIGURED',
  /** The Change_Set carries at least one Agent_Risk_Marker (Req 8.3). */
  'AGENT_RISK_MARKERS',
  /** An AGENT/MIXED set with no accountable human: agent containment (Req 4.4, 10.7). */
  'UNRESOLVED_AGENT_OPERATOR',
  /** A Preflight_Request rather than a pull request (Req 4.2, 17.4). */
  'PREFLIGHT',
  /** A Declared_Area exclusion (`!glob`) filters paths out of the scope calculation (Req 5.3). */
  'PATH_EXCLUSION',
] as const;
export type CaseCondition = (typeof CASE_CONDITIONS)[number];

/* -------------------------------------------------------------------------- */
/* Coverage faults                                                            */
/* -------------------------------------------------------------------------- */

/**
 * How the coverage provider fails on a case that exercises the degraded path.
 *
 * Named rather than carried as a script object so the dataset file stays plain JSON and the
 * failure survives a round trip; `coverageFaultScript` in `./index` resolves each id to its entry
 * in `STUB_FAULT_SCRIPTS`, which is the frozen list of every mode the STUB provider can fail in.
 *
 * `null` on a case means the provider answers from the recorded fixture instead.
 */
export const COVERAGE_FAULTS = [
  /** Out of time (Req 6.4). */
  'TIMEOUT',
  /** Rejected with an error (Req 6.3). */
  'THROW',
  /** Reply was not JSON (Req 6.3). */
  'MALFORMED_JSON',
  /** Reply present but unusable (Req 6.3). */
  'INVALID_RESPONSE',
  /** Provider switched off in configuration (Req 6.5). */
  'DISABLED',
  /** Monthly spend cap reached (Req 6.5). */
  'BUDGET_EXHAUSTED',
  /** Per-installation daily call cap reached (Req 6.5). */
  'DAILY_CAP',
  /** A success that omitted a criterion that was asked about. */
  'MISSING_CRITERION',
  /** A success carrying an id nobody asked about. */
  'EXTRA_KEY',
] as const;
export type CoverageFault = (typeof COVERAGE_FAULTS)[number];

/* -------------------------------------------------------------------------- */
/* Cases                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The Teamwork Graph facts the Blast_Radius component would have resolved, recorded so the
 * harness can score the component without a graph (Req 7.1, 20.6).
 *
 * Structurally a {@link BlastRadiusResolution}, so a static resolver over this field satisfies
 * the `BlastResolver` interface the component is built with.
 */
export type DatasetGraph = BlastRadiusResolution;

/** One labelled case: the whole input to one decision, plus what the answer should be. */
export interface DatasetCase {
  /** Stable across regenerations of the same version, e.g. `v1-007`. */
  readonly id: string;
  /** One line a human can read in a results table. */
  readonly scenario: string;

  /** Ground truth; the positive class is `DRIFTED` (Req 20.1). */
  readonly label: DriftLabel;
  /** The kind of departure, or `ALIGNED` (Req 20.1). */
  readonly driftCategory: DriftCategory;
  /** Circumstances this case puts the pipeline in. Deduplicated, in {@link CASE_CONDITIONS} order. */
  readonly conditions: readonly CaseCondition[];
  /** The verdict a correct guard should reach. See this module's header. */
  readonly expectedAction: VerdictAction;
  /**
   * Reason_Codes the scenario must raise. A *subset*, not the whole set: a Verdict legitimately
   * carries codes a case does not name (component diagnostics, stamps), so the runner checks
   * containment rather than equality.
   */
  readonly expectedReasonCodes: readonly ReasonCode[];

  /** The contract the change is judged against; `contentHash` covers its own content (Req 2.1). */
  readonly contract: IntentContract;
  /** The normalized Change_Set; `changeSetHash` covers its own content (Req 4.6). */
  readonly changeSet: ChangeSet;
  /** Recorded graph facts for the Blast_Radius component. */
  readonly graph: DatasetGraph;

  /** Policy_Rules in force for this case, in any order (Req 10.3). */
  readonly policyRules: readonly PolicyRule[];
  /** Admin-configured Protected_Areas; the implicit globs apply regardless (Req 10.2). */
  readonly protectedAreas: readonly ProtectedArea[];
  /** How the coverage provider fails, or `null` to answer from the recorded fixture. */
  readonly coverageFault: CoverageFault | null;

  /** The authenticated caller. Forge runs as a user, so this is always a human account. */
  readonly actor: Actor;
  /** Which surface ran the request, and therefore which budget applied (Req 11.1). */
  readonly surface: Surface;
  /** Verdicts already recorded for the project; at or above `calibrationMinimum` (Req 10.6). */
  readonly recordedVerdictCount: number;
  /** The id the replayed Verdict is stored under. Fixed, so a replay is byte-identical. */
  readonly verdictId: string;
  /** A fixed ISO instant. Supplied, never read from a clock (Req 20.5). */
  readonly createdAt: string;
}

/* -------------------------------------------------------------------------- */
/* The dataset                                                                */
/* -------------------------------------------------------------------------- */

/** Case counts by a label, category, or condition, for the dataset's own summary. */
export type CaseCounts<K extends string> = Readonly<Record<K, number>>;

/** A versioned, labelled, seeded dataset (Req 20.1, 20.5). */
export interface LabelledDataset {
  readonly version: DatasetVersion;
  /** The generator seed. Part of the determinism identity alongside the version (Req 20.5). */
  readonly seed: number;
  /** The module that produced this file, so a reader knows where to regenerate it from. */
  readonly generator: string;
  /**
   * The app environment the cases are scored in.
   *
   * `development`, and it has to be: the harness drives the STUB coverage provider, and
   * `validateConfiguration` rejects `coverageProvider: STUB` when the environment is production
   * (Req 9.2). Recording it here keeps that constraint in the data rather than in a comment in
   * the runner.
   */
  readonly environment: Environment;
  /** The recorded coverage fixture file, relative to the repository root (Req 20.4). */
  readonly coverageFixtures: string;
  /** The Drift_Configuration every case is scored under; its version is recorded on each Verdict. */
  readonly configuration: DriftConfiguration;

  readonly caseCount: number;
  readonly labelCounts: CaseCounts<DriftLabel>;
  readonly categoryCounts: CaseCounts<DriftCategory>;
  readonly conditionCounts: CaseCounts<CaseCondition>;

  readonly cases: readonly DatasetCase[];
}

/**
 * A recorded coverage fixture file: per-criterion assessments keyed by
 * `<contractHash>::<changeSetHash>` (Req 6.6, 20.4).
 *
 * The same key the real coverage cache uses, which is what makes a recording replayable against
 * the same contract and change for as long as both exist. `assessmentFixtures` in
 * `test/support/stubCoverage.ts` turns this shape into the STUB provider's script map verbatim.
 */
export type RecordedCoverage = Readonly<Record<string, CoverageAssessments>>;

/** A dataset and the coverage recording it is scored with: the two files, loaded together. */
export interface DatasetBundle {
  readonly dataset: LabelledDataset;
  readonly recorded: RecordedCoverage;
}

/* -------------------------------------------------------------------------- */
/* File layout                                                                */
/* -------------------------------------------------------------------------- */

/** The dataset file for a version, relative to the repository root. */
export const datasetPath = (version: DatasetVersion): string => `eval/dataset/${version}.json`;

/** The recorded coverage fixture file for a version, relative to the repository root. */
export const coverageFixturePath = (version: DatasetVersion): string =>
  `eval/fixtures/${version}-coverage.json`;
