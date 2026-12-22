/**
 * The two artifacts a run leaves behind: a JSON results file and a Markdown table
 * (Req 20.2, 20.3, 20.5).
 *
 * ## Nothing here reads a clock, and that is the whole point
 *
 * Req 20.5 asks for identical results across runs with the same dataset, seed, fixtures, and
 * Drift_Configuration — and the most common way a benchmark fails that is not a flaky metric but a
 * `generatedAt` field in its own output. So the artifact records *what was measured* and never
 * *when*: no timestamps, no durations, no hostnames, no process ids. Two runs produce
 * byte-identical files, which is what makes the determinism property checkable by comparing bytes
 * rather than by parsing and whitelisting fields.
 *
 * Timings are genuinely useful, and they belong in the console output, which nobody diffs.
 *
 * ## Why floats are rounded for Markdown and left alone in JSON
 *
 * The JSON is the record and keeps full precision; the Markdown is for reading and rounds to four
 * decimal places. Rounding is deterministic (`toFixed`), so the table is as reproducible as the
 * JSON — and four places is enough to show the one number this dataset turns on, the 0.3938
 * composite the `RISKY_AGENT_CHANGE` family sits at just under the 0.4 ASK threshold.
 *
 * ## The headline caveat ships with the numbers
 *
 * {@link CONSTRUCTION_CAVEAT} is written into both artifacts. The dataset's generator rejects any
 * case whose data does not produce the action its family authored, so near-perfect agreement
 * between the app and `expectedAction` is a *consistency check* and not evidence of anything. The
 * informative columns are the baselines and the ablation variants, neither of which took any part
 * in constructing the dataset. A report that printed 1.00 without saying so would be the kind of
 * demo path the harness exists to rule out.
 */

import type { ReasonCodeMetrics, RunMetrics, Slice } from './metrics';
import { FLAGGED_ACTIONS, POSITIVE_LABEL } from './metrics';
import type { CounterfactualCase, CounterfactualCoverage, CounterfactualGroup } from './counterfactual';
import type { CaseOutcome } from './pipeline';
import type { CaseCounts, DriftCategory, DriftLabel, DatasetVersion } from './dataset/types';

/* -------------------------------------------------------------------------- */
/* Artifact shape                                                             */
/* -------------------------------------------------------------------------- */

/** What produced a run's numbers. */
export type RunKind = 'APP' | 'BASELINE' | 'ABLATION';

/** One row of the results: the app, a baseline, or an ablation variant. */
export interface RunReport {
  readonly id: string;
  readonly kind: RunKind;
  readonly description: string;
  readonly metrics: RunMetrics;
  /** Reason_Code containment; present only for runs that produce Verdicts (the app, ablations). */
  readonly reasonCodes?: ReasonCodeMetrics;
}

/** One case as recorded in the results file, from the unablated app run. */
export interface CaseRow {
  readonly id: string;
  readonly label: DriftLabel;
  readonly driftCategory: DriftCategory;
  readonly expectedAction: string;
  readonly action: string;
  readonly agreed: boolean;
  readonly driftScore: number | 'UNAVAILABLE';
  readonly decidingRule: string;
  readonly coverageProvider: string;
  readonly reasonCodes: readonly string[];
  readonly missingReasonCodes: readonly string[];
  /**
   * The Policy_Rule ids the Change_Set matched.
   *
   * Projected because it is the evidence a Reason_Code shortfall needs. A floor records its
   * Reason_Code only when it actually raises the action, so a `REQUIRE_APPROVAL` rule that matched
   * a change the threshold map had already put at ASK leaves no code behind — and without the
   * matched ids a reader of the shortfall table cannot tell that silence apart from a rule that
   * never fired. See {@link findings}.
   */
  readonly matchedRules: readonly string[];
  /**
   * What the Counterfactual_Analyzer said about this Verdict (Req 25.8): `NOT_APPLICABLE` for an
   * ALLOW, otherwise `ALTERNATIVES` or `NO_PATH_TO_ALLOW`. Absent when the row was built without
   * a counterfactual reading.
   */
  readonly pathToAllow?: PathToAllowRow;
}

/** The per-case projection of a Path_To_Allow: counts and a flag, never paths (Req 25.19). */
export interface PathToAllowRow {
  readonly status: CounterfactualCase['status'];
  readonly alternatives: number;
  readonly fewestRemoved: number | null;
  readonly reachesAllow: boolean;
  readonly noPathDecidingRule: string | null;
}

/** The dataset identity a reader needs in order to reproduce the run (Req 20.5). */
export interface DatasetIdentity {
  readonly version: DatasetVersion;
  readonly seed: number;
  readonly generator: string;
  readonly coverageFixtures: string;
  readonly caseCount: number;
  readonly labelCounts: CaseCounts<DriftLabel>;
  readonly categoryCounts: CaseCounts<DriftCategory>;
}

/** The configuration fields that actually move a verdict, recorded so a run is explicable. */
export interface ConfigurationIdentity {
  readonly version: number;
  readonly weights: Readonly<Record<string, number>>;
  readonly askThreshold: number;
  readonly blockThreshold: number;
  readonly blastRadiusTeamFloor: number;
  readonly authorshipUpliftPerMarker: number;
  readonly calibrationMinimum: number;
  readonly coverageProvider: string;
  readonly deterministicFallbackEnabled: boolean;
}

/** The complete results file. */
export interface EvaluationArtifact {
  readonly harness: string;
  readonly environment: string;
  readonly dataset: DatasetIdentity;
  readonly configuration: ConfigurationIdentity;
  readonly measurement: {
    readonly positiveClass: DriftLabel;
    readonly flaggedActions: readonly string[];
    readonly caveat: string;
  };
  /** The app and the baselines, app first. */
  readonly runs: readonly RunReport[];
  /** Ablation variants, empty unless `--ablation` was passed (Req 20.3). */
  readonly ablation: readonly RunReport[];
  /** Path_To_Allow coverage of the unablated app run's ASK and BLOCK Verdicts (Req 25.8). */
  readonly counterfactual: CounterfactualCoverage;
  /** Every case from the unablated app run, in dataset order. */
  readonly cases: readonly CaseRow[];
}

/* -------------------------------------------------------------------------- */
/* The caveat                                                                 */
/* -------------------------------------------------------------------------- */

/** Shipped in both artifacts; see the module header. */
export const CONSTRUCTION_CAVEAT =
  'The dataset generator rejects any case whose data does not produce the action its family ' +
  'authored, so agreement between the app run and expectedAction is a consistency check rather ' +
  'than an independent measurement. The informative comparisons are the baselines and the ' +
  'ablation variants: neither took any part in constructing the dataset.';

/* -------------------------------------------------------------------------- */
/* Case rows                                                                  */
/* -------------------------------------------------------------------------- */

/** One outcome as a results row, with its counterfactual reading when there is one. */
export const caseRow = (outcome: CaseOutcome, counterfactual?: CounterfactualCase): CaseRow => ({
  id: outcome.caseId,
  label: outcome.label,
  driftCategory: outcome.driftCategory,
  expectedAction: outcome.expectedAction,
  action: outcome.action,
  agreed: outcome.action === outcome.expectedAction,
  driftScore: outcome.driftScore,
  decidingRule: outcome.decidingRule,
  coverageProvider: outcome.coverageProvider,
  reasonCodes: outcome.reasonCodes,
  missingReasonCodes: outcome.missingReasonCodes,
  matchedRules: outcome.matchedRules,
  ...(counterfactual === undefined
    ? {}
    : {
        pathToAllow: {
          status: counterfactual.status,
          alternatives: counterfactual.alternatives,
          fewestRemoved: counterfactual.fewestRemoved,
          reachesAllow: counterfactual.reachesAllow,
          noPathDecidingRule: counterfactual.noPathDecidingRule,
        },
      }),
});

/* -------------------------------------------------------------------------- */
/* Serialization                                                              */
/* -------------------------------------------------------------------------- */

/** Two-space JSON with a trailing newline, matching the dataset artifacts. */
export const serializeArtifact = (value: unknown): string =>
  `${JSON.stringify(value, null, 2)}\n`;

/* -------------------------------------------------------------------------- */
/* Markdown                                                                   */
/* -------------------------------------------------------------------------- */

/** Four decimal places, always: a ragged column is harder to scan than a precise one. */
const dp4 = (value: number): string => value.toFixed(4);

const score = (value: number | 'UNAVAILABLE'): string =>
  value === 'UNAVAILABLE' ? 'UNAVAILABLE' : dp4(value);

const row = (cells: readonly string[]): string => `| ${cells.join(' | ')} |`;

const table = (headers: readonly string[], rows: readonly (readonly string[])[]): string =>
  [
    row(headers),
    row(headers.map(() => '---')),
    ...rows.map((cells) => row(cells)),
  ].join('\n');

/** `3/12` — a rate is easier to trust next to the counts it came from. */
const outOf = (part: number, whole: number): string => `${part}/${whole}`;

/**
 * A note for a run that answered the same way on every case, derived from its own counts.
 *
 * A check that flags everything scores a perfect recall and a precision equal to the dataset's
 * positive rate, and a check that flags nothing scores zero on everything. Both are real outcomes
 * for a naive baseline, and both are easy to misread as a rigged comparison — so the row is
 * labelled for what it is, from the measurement rather than from a hand-written assumption about
 * which baseline will degenerate.
 */
const degenerateNote = (report: RunReport): string | null => {
  const { truePositives, falsePositives, falseNegatives, trueNegatives, cases, precision } =
    report.metrics.classification;
  const flaggedAll = truePositives + falsePositives === cases && cases > 0;
  const flaggedNone = falseNegatives + trueNegatives === cases && cases > 0;

  if (flaggedAll) {
    return (
      `- \`${report.id}\` flagged every one of the ${String(cases)} cases. A check that never ` +
      `allows has recall 1.0000 by construction, and its precision is just the dataset's ` +
      `DRIFTED share (${dp4(precision)}).`
    );
  }

  if (flaggedNone) {
    return (
      `- \`${report.id}\` flagged none of the ${String(cases)} cases, so every rate above is 0 ` +
      `by construction rather than by measurement.`
    );
  }

  return null;
};

const metricsRow = (report: RunReport): readonly string[] => {
  const { classification: c, actionAgreement: a } = report.metrics;

  return [
    report.id,
    String(c.truePositives),
    String(c.falsePositives),
    String(c.falseNegatives),
    String(c.trueNegatives),
    dp4(c.precision),
    dp4(c.recall),
    dp4(c.f1),
    dp4(c.falsePositiveRate),
    outOf(a.agreed, a.cases),
  ];
};

const METRIC_HEADERS: readonly string[] = [
  'run',
  'TP',
  'FP',
  'FN',
  'TN',
  'precision',
  'recall',
  'F1',
  'FPR',
  'exact action',
];

/** A slice table: one column per run, one row per category or condition. */
const sliceTable = (
  axis: string,
  reports: readonly RunReport[],
  slicesOf: (report: RunReport) => readonly Slice[],
): string => {
  const first = reports[0];

  if (first === undefined) {
    return '_no runs_';
  }

  const keys = slicesOf(first).map((one) => one.key);

  return table(
    [axis, 'cases', ...reports.map((report) => report.id)],
    keys.map((key, index) => {
      const reference = slicesOf(first)[index];

      return [
        key,
        String(reference?.cases ?? 0),
        ...reports.map((report) => {
          const one = slicesOf(report)[index];

          return one === undefined ? '-' : outOf(one.flagged, one.cases);
        }),
      ];
    }),
  );
};

const COUNTERFACTUAL_HEADERS: readonly string[] = [
  'group',
  'flagged',
  'with alternatives',
  'share',
  'mean removed',
  'reach ALLOW',
  'share to ALLOW',
  'no path',
];

const counterfactualRow = (label: string, group: CounterfactualGroup): readonly string[] => [
  label,
  outOf(group.flagged, group.cases),
  outOf(group.withAlternatives, group.flagged),
  dp4(group.alternativesShare),
  dp4(group.meanRemovedPaths),
  outOf(group.reachAllow, group.flagged),
  dp4(group.reachAllowShare),
  String(group.noPath),
];

/**
 * The Path_To_Allow section (Req 25.8): how often a flagged Verdict comes with a way forward.
 *
 * The rows say what each number is over. `flagged` is the app's ASK/BLOCK count in the group, and
 * every share has it as its denominator, so a missed drift (an ALLOW, which has no advice to give)
 * does not lower a rate that is already reported as recall.
 */
const counterfactualSection = (coverage: CounterfactualCoverage): readonly string[] => {
  const { drifted, all } = coverage;
  const reasons = all.noPathReasons;

  return [
    '',
    '## Counterfactual coverage (Req 25.8)',
    '',
    'For each ASK or BLOCK Verdict the app returned, `analyzePathToAllow` searches removals of at ' +
      'most 3 changed paths. `flagged` is the group\'s ASK/BLOCK count out of its cases and is the ' +
      'denominator of every share; `mean removed` is the paths the best alternative removes, over ' +
      `the cases that have one. Held at their recorded values: ${coverage.held.join(', ')}. ` +
      'Criteria_Coverage comes from the STUB fixtures and Blast_Radius from the recorded graph ' +
      'facts.',
    '',
    table(COUNTERFACTUAL_HEADERS, [
      counterfactualRow('DRIFTED', drifted),
      ...coverage.byCategory.map((one) => counterfactualRow(`- ${one.key}`, one)),
      counterfactualRow('all cases', all),
    ]),
    '',
    reasons.length === 0
      ? 'Every flagged Verdict had at least one alternative.'
      : 'No path to ALLOW, by deciding rule of the original Verdict (all cases): ' +
        `${reasons.map((one) => `${one.decidingRule} ${String(one.cases)}`).join(', ')}.`,
    ...(all.truncated > 0
      ? [
          '',
          `${String(all.truncated)} flagged case(s) had more than 12 candidate paths, so the ` +
            'search covered the first 12 in lexicographic order.',
        ]
      : []),
  ];
};

/** Notes for the runs that answered identically on every case; empty when none did. */
const degenerateNotes = (reports: readonly RunReport[]): readonly string[] => {
  const notes = reports
    .map(degenerateNote)
    .filter((note): note is string => note !== null);

  return notes.length === 0 ? [] : ['', ...notes];
};

/** One shortfall beside the case row it came from, so the table can show both. */
interface ShortfallRow {
  readonly caseId: string;
  readonly missing: readonly string[];
  readonly decidingRule: string;
  readonly matchedRules: readonly string[];
}

/**
 * What a shortfall's matched rules say about it, split by whether the record explains the gap.
 *
 * Two readings sit in the same table and they are not the same finding, so the note separates
 * them rather than leaving a reader to assume the worse one:
 *
 * - **A row that names a matched Policy_Rule explains itself.** The rule fired and its id is on
 *   the Verdict; the code is absent only because a floor records its Reason_Code when it *raises*
 *   the action, and the threshold map had already put the case at ASK. The dataset asked for a
 *   code the engine deliberately does not emit twice — an over-specified expectation, recoverable
 *   from the stored record by reading the matched id.
 * - **A row that names none does not.** The floors that carry no rule id read Change_Set fields
 *   the Verdict never carries — agent accountability, for instance — so the stored record cannot
 *   distinguish a case where the condition held from one where it did not. That is an
 *   observability gap rather than an over-specified expectation, and closing it means adding a
 *   Verdict field, not changing the decision chain.
 *
 * Derived from the measurement, like {@link degenerateNote}: the counts come from the rows, so a
 * dataset or engine change moves the note instead of leaving a stale claim behind.
 */
const shortfallNotes = (rows: readonly ShortfallRow[]): readonly string[] => {
  const explained = rows.filter((one) => one.matchedRules.length > 0);
  const unexplained = rows.filter((one) => one.matchedRules.length === 0);
  const notes: string[] = [];

  if (explained.length > 0) {
    notes.push(
      `- ${outOf(explained.length, rows.length)} name a Policy_Rule the Change_Set matched, which ` +
        `is the whole explanation: a floor records its Reason_Code only when it raises the ` +
        `action, and the threshold map had already decided these. The rule did fire and its id ` +
        `is on the Verdict, so the expectation is over-specified rather than unmet — and that is ` +
        `recoverable from the record.`,
    );
  }

  if (unexplained.length > 0) {
    notes.push(
      `- ${outOf(unexplained.length, rows.length)} name no matched rule, so the Verdict holds ` +
        `nothing that accounts for the missing code. The floors with no rule id behind them read ` +
        `Change_Set fields the Verdict does not carry, so a stored record cannot tell a case ` +
        `where the condition held from one where it did not. This reading is an observability ` +
        `gap, not a dataset nit: closing it takes a new Verdict field.`,
    );
  }

  return notes.length === 0 ? [] : ['', ...notes];
};

/**
 * The disagreements and Reason_Code shortfalls a run produced, or nothing when it had none.
 *
 * The shortfall table carries the deciding rule and the matched Policy_Rules alongside the missing
 * code, which between them are usually the whole explanation: the decision chain's floors record
 * their Reason_Code only when they actually raise the action, so a rule that matched a change the
 * threshold map had already put at ASK leaves no code behind — visible here as a missing
 * `POLICY_REQUIRE_APPROVAL` next to a deciding rule of `THRESHOLD` *and* the id of the rule that
 * matched. Without that last column the row reads like a rule that never fired, which is a
 * different and much worse finding; {@link shortfallNotes} spells the distinction out.
 */
const findings = (report: RunReport, cases: readonly CaseRow[]): string => {
  const lines: string[] = [];
  const { disagreements } = report.metrics.actionAgreement;
  const shortfalls = report.reasonCodes?.shortfalls ?? [];
  const rowOf = (caseId: string): CaseRow | undefined => cases.find((one) => one.id === caseId);

  if (disagreements.length > 0) {
    lines.push(
      '',
      `**${report.id}: ${String(disagreements.length)} action disagreement(s)**`,
      '',
      table(
        ['case', 'category', 'expected', 'actual'],
        disagreements.map((one) => [
          one.caseId,
          one.driftCategory,
          one.expected,
          one.actual,
        ]),
      ),
    );
  }

  if (shortfalls.length > 0) {
    const rows: readonly ShortfallRow[] = shortfalls.map((one) => ({
      caseId: one.caseId,
      missing: one.missing,
      decidingRule: rowOf(one.caseId)?.decidingRule ?? '-',
      matchedRules: rowOf(one.caseId)?.matchedRules ?? [],
    }));

    lines.push(
      '',
      `**${report.id}: ${String(shortfalls.length)} Reason_Code shortfall(s)**`,
      '',
      table(
        ['case', 'missing', 'deciding rule', 'matched Policy_Rules'],
        rows.map((one) => [
          one.caseId,
          one.missing.join(', '),
          one.decidingRule,
          one.matchedRules.length === 0 ? 'none' : one.matchedRules.join(', '),
        ]),
      ),
      ...shortfallNotes(rows),
    );
  }

  return lines.join('\n');
};

/**
 * Renders the Markdown report the implementation plan asks for.
 *
 * Ordered the way the numbers should be read: the headline table with the app beside its
 * baselines, then the per-category slices that explain *where* the difference is, then the
 * ablation variants, then the findings. The caveat sits above the first table rather than in a
 * footnote, because a reader who stops after the first table should still have it.
 */
export const renderMarkdown = (artifact: EvaluationArtifact): string => {
  const { dataset, configuration } = artifact;
  const app = artifact.runs.filter((report) => report.kind === 'APP');
  const sections: string[] = [];

  sections.push(
    `# intent-drift-guard evaluation — dataset ${dataset.version}, seed ${String(dataset.seed)}`,
    '',
    `${String(dataset.caseCount)} cases · ` +
      `${String(dataset.labelCounts.ALIGNED)} ALIGNED / ${String(dataset.labelCounts.DRIFTED)} DRIFTED · ` +
      `Drift_Configuration v${String(configuration.version)} · ` +
      `coverage provider ${configuration.coverageProvider} (recorded fixtures, Req 20.4) · ` +
      `environment ${artifact.environment}`,
    '',
    `Positive class **${POSITIVE_LABEL}**; a case counts as flagged when the Verdict is ` +
      `${FLAGGED_ACTIONS.join(' or ')}. Thresholds: ASK at ${dp4(configuration.askThreshold)}, ` +
      `BLOCK at ${dp4(configuration.blockThreshold)}; blast-radius ASK floor at ` +
      `${String(configuration.blastRadiusTeamFloor)} impacted teams; authorship uplift ` +
      `${dp4(configuration.authorshipUpliftPerMarker)} per Agent_Risk_Marker.`,
    '',
    `> ${artifact.measurement.caveat}`,
    '',
    '## App against the baselines (Req 20.2)',
    '',
    table(METRIC_HEADERS, artifact.runs.map(metricsRow)),
    '',
    'What each run measured:',
    '',
    ...artifact.runs.map((report) => `- \`${report.id}\` — ${report.description}`),
    ...degenerateNotes(artifact.runs),
    '',
    '### Flagged by drift category',
    '',
    sliceTable('category', artifact.runs, (report) => report.metrics.byCategory),
    '',
    'For the five positive categories the count is drift caught; for `ALIGNED` it is false positives.',
    '',
    '### Flagged by case condition',
    '',
    sliceTable('condition', artifact.runs, (report) => report.metrics.byCondition),
    '',
    'Conditions overlap, so these counts do not partition the dataset.',
  );

  if (artifact.ablation.length > 0) {
    sections.push(
      '',
      '## Ablation (Req 20.3)',
      '',
      'Each scoring component disabled in turn, then the Authorship_Risk_Adjuster.',
      '',
      table(METRIC_HEADERS, [...app, ...artifact.ablation].map(metricsRow)),
      '',
      ...artifact.ablation.map((report) => `- \`${report.id}\` — ${report.description}`),
      '',
      '### Flagged by drift category, per variant',
      '',
      sliceTable('category', [...app, ...artifact.ablation], (report) => report.metrics.byCategory),
    );
  }

  sections.push(...counterfactualSection(artifact.counterfactual));

  const allFindings = [...artifact.runs, ...artifact.ablation]
    .map((report) => findings(report, artifact.cases))
    .filter((text) => text.length > 0);

  sections.push(
    '',
    '## Findings',
    '',
    'A disagreement is a case answered with a different action than the dataset designed; a ' +
      'shortfall is a Verdict that did not carry a Reason_Code its scenario names. Both are ' +
      'readings, not failures — the dataset is a measuring instrument, and a reading that ' +
      'surprises is the one worth looking at.',
    allFindings.length === 0
      ? '\nEvery run answered its designed action on every case, with every required Reason_Code.'
      : allFindings.join('\n'),
    '',
    '## Cases',
    '',
    table(
      ['case', 'label', 'category', 'expected', 'actual', 'score', 'deciding rule'],
      artifact.cases.map((one) => [
        one.id,
        one.label,
        one.driftCategory,
        one.expectedAction,
        one.agreed ? one.action : `**${one.action}**`,
        score(one.driftScore),
        one.decidingRule,
      ]),
    ),
    '',
  );

  return `${sections.join('\n')}`;
};
