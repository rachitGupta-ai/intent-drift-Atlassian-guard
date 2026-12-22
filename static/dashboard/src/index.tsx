/**
 * UI Kit entry point for the `idg-dashboard` module (`jira:globalPage`) — the Measurement
 * Dashboard (Req 19.1–19.6).
 *
 * The page is a view over one resolver call. It holds the project key and the time range, calls
 * `getMetrics`, and renders what comes back; it derives no figure of its own, because every figure
 * is already computed by `aggregateMetrics` in the pure core and anything recomputed here could
 * disagree with the audit trail.
 *
 * ## Reading the figures honestly
 *
 * Three things a governance page can quietly get wrong, and what is done about each:
 *
 * - **Empty populations.** A rate over zero verdicts is not 0%, it is unknown. Every share is
 *   formatted with its denominator by `format.ts`, so an empty window reads "No data" throughout
 *   and the page leads with an empty state instead of a wall of zeros.
 * - **Partial history.** `coverage.permissions` says how many records were withheld because the
 *   viewer may not browse their Work_Item (Req 18.4, 19.5). When anything was withheld the page
 *   says so above the figures, not in a footnote.
 * - **Broken dimensions.** `integrity` is the core's own partition invariant run over the
 *   response (Req 19.6). If a dimension stopped accounting for every record, the page reports it
 *   rather than drawing a chart nobody should trust.
 *
 * ## Accessibility
 *
 * Every figure is reachable as text. Tables carry a `caption` and a `label`, so a screen reader
 * announces what the table is before reading the rows. The one chart repeats the data from the
 * table directly above it and carries its own title and subtitle, so nothing on the page is
 * conveyed by colour or position alone. Both inputs are bound to a visible `Label` through
 * `labelFor`, the submit control has a text name, and status messages are `SectionMessage`s with
 * a text title rather than coloured text.
 */

import React, { useCallback, useState } from 'react';
import ForgeReconciler, {
  BarChart,
  Box,
  Button,
  DynamicTable,
  EmptyState,
  Heading,
  Inline,
  Label,
  Lozenge,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Text,
  Textfield,
} from '@forge/react';
import { invoke } from '@forge/bridge';

import {
  NOT_AVAILABLE,
  NO_DATA,
  formatBucketLabel,
  formatCount,
  formatCountAndShare,
  formatDurationMs,
  formatInstant,
  formatScore,
  formatShare,
  formatUsd,
} from './format';
import type {
  InsightsView,
  MetricsPartition,
  MetricsRequest,
  MetricsResponse,
  MetricsResult,
  GateFailuresView,
  SpendView,
} from './types';

/* -------------------------------------------------------------------------- */
/* Window presets                                                             */
/* -------------------------------------------------------------------------- */

interface WindowOption {
  readonly label: string;
  readonly value: string;
  readonly days: number;
}

const WINDOW_OPTIONS: readonly WindowOption[] = [
  { label: 'Last 7 days', value: '7', days: 7 },
  { label: 'Last 30 days', value: '30', days: 30 },
  { label: 'Last 90 days', value: '90', days: 90 },
  { label: 'Last 365 days', value: '365', days: 365 },
];

const DEFAULT_WINDOW = WINDOW_OPTIONS[1] as WindowOption;

/* -------------------------------------------------------------------------- */
/* Table helpers                                                              */
/* -------------------------------------------------------------------------- */

type Cell = { key: string; content: React.ReactNode };

const head = (columns: readonly string[]) => ({
  cells: columns.map((column) => ({
    key: column.toLowerCase().replace(/\s+/g, '-'),
    content: column,
    isSortable: false,
  })),
});

const row = (key: string, cells: readonly React.ReactNode[]) => ({
  key,
  cells: cells.map((content, index): Cell => ({ key: `${key}-${index}`, content })),
});

/**
 * A labelled table. `caption` is the accessible name a screen reader announces, and `label`
 * names the table region; both are required arguments so no table on this page is anonymous.
 */
const Figures = ({
  caption,
  columns,
  rows,
  empty,
  rowsPerPage,
}: {
  caption: string;
  columns: readonly string[];
  rows: readonly ReturnType<typeof row>[];
  empty: string;
  rowsPerPage?: number;
}) => (
  <DynamicTable
    caption={caption}
    label={caption}
    head={head(columns)}
    rows={[...rows]}
    emptyView={<Text>{empty}</Text>}
    isFixedSize
    {...(rowsPerPage === undefined ? {} : { rowsPerPage })}
  />
);

/** One partition rendered as bucket / count / share, in the core's own key order. */
const PartitionTable = ({
  caption,
  partition,
  bucketColumn,
}: {
  caption: string;
  partition: MetricsPartition;
  bucketColumn: string;
}) => (
  <Figures
    caption={caption}
    columns={[bucketColumn, 'Verdicts', 'Share']}
    rows={partition.keys.map((key) =>
      row(key, [
        formatBucketLabel(key),
        formatCount(partition.counts[key] ?? 0),
        formatShare(partition.rates[key] ?? 0, partition.total),
      ]),
    )}
    empty={NO_DATA}
  />
);

/* -------------------------------------------------------------------------- */
/* Sections                                                                   */
/* -------------------------------------------------------------------------- */

/** Req 19.1: drift rate, ALLOW/ASK/BLOCK rates, median approval latency, override rate. */
const HeadlineRates = ({ data }: { data: MetricsResponse }) => {
  const { rates, totals, overrides, approvalLatency } = data.metrics;

  return (
    <Stack space="space.100">
      <Heading as="h3" size="small">
        Headline rates
      </Heading>
      <Figures
        caption={`Headline governance rates for ${data.projectKey}`}
        columns={['Measure', 'Value', 'Measured over']}
        rows={[
          row('drift', [
            'Drift rate (ASK or BLOCK)',
            formatShare(rates.driftRate, totals.verdicts),
            `${formatCount(totals.verdicts)} verdicts`,
          ]),
          row('allow', [
            'ALLOW rate',
            formatShare(rates.allowRate, totals.verdicts),
            `${formatCount(totals.verdicts)} verdicts`,
          ]),
          row('ask', [
            'ASK rate',
            formatShare(rates.askRate, totals.verdicts),
            `${formatCount(totals.verdicts)} verdicts`,
          ]),
          row('block', [
            'BLOCK rate',
            formatShare(rates.blockRate, totals.verdicts),
            `${formatCount(totals.verdicts)} verdicts`,
          ]),
          row('override', [
            'Override rate (approved)',
            formatShare(overrides.rate, overrides.flaggedVerdicts),
            `${formatCount(overrides.flaggedVerdicts)} flagged verdicts`,
          ]),
          row('latency', [
            'Median approval latency',
            formatDurationMs(approvalLatency.medianMs),
            `${formatCount(approvalLatency.sampleCount)} paired approvals`,
          ]),
          row('partial', [
            'Partial-context share',
            formatShare(rates.partialContextShare, totals.verdicts),
            `${formatCount(totals.verdicts)} verdicts`,
          ]),
          row('unavailable', [
            'Score unavailable share',
            formatShare(rates.scoreUnavailableShare, totals.verdicts),
            `${formatCount(totals.verdicts)} verdicts`,
          ]),
        ]}
        empty={NO_DATA}
      />
      {approvalLatency.unpairedOutcomes > 0 ? (
        <Text>
          {formatCount(approvalLatency.unpairedOutcomes)} approval outcomes could not be paired
          with a flagged verdict in this window, usually because the verdict predates it. They are
          excluded from the median.
        </Text>
      ) : null}
    </Stack>
  );
};

/** Req 19.1, 19.6: the verdict mix, as a table and as the one chart on the page. */
const VerdictMix = ({ data }: { data: MetricsResponse }) => {
  const partition = data.metrics.verdictActions;
  const chartData = partition.keys.map((key) => ({
    outcome: formatBucketLabel(key),
    verdicts: partition.counts[key] ?? 0,
  }));

  return (
    <Stack space="space.100">
      <Heading as="h3" size="small">
        Verdict outcomes
      </Heading>
      <PartitionTable
        caption={`Verdict outcomes for ${data.projectKey}, counts and shares`}
        partition={partition}
        bucketColumn="Outcome"
      />
      <BarChart
        title="Verdict outcomes"
        subtitle={`Verdicts per outcome for ${data.projectKey}. The same counts are listed in the table above.`}
        data={chartData}
        xAccessor="outcome"
        yAccessor="verdicts"
        height={260}
      />
    </Stack>
  );
};

/** Req 19.2: drift rate and BLOCK rate split by Authorship_Type. */
const AuthorshipSplit = ({ data }: { data: MetricsResponse }) => {
  const { authorship, authorshipSplit } = data.metrics;

  return (
    <Stack space="space.100">
      <Heading as="h3" size="small">
        Split by authorship
      </Heading>
      <Figures
        caption={`Drift rate and BLOCK rate by authorship type for ${data.projectKey}`}
        columns={['Authorship', 'Verdicts', 'Drift rate', 'BLOCK rate']}
        rows={authorship.keys.map((key) => {
          const split = authorshipSplit[key];
          const verdicts = split?.verdicts ?? 0;
          return row(key, [
            formatBucketLabel(key),
            formatCount(verdicts),
            formatShare(split?.driftRate ?? 0, verdicts),
            formatShare(split?.blockRate ?? 0, verdicts),
          ]);
        })}
        empty={NO_DATA}
      />
    </Stack>
  );
};

/** Req 19.3: PREFLIGHT ASK/BLOCK verdicts whose later pull-request verdict was ALLOW. */
const DriftCaught = ({ data }: { data: MetricsResponse }) => {
  const caught = data.metrics.driftCaughtBeforeReview;
  const phases = data.metrics.phases;

  return (
    <Stack space="space.100">
      <Heading as="h3" size="small">
        Drift caught before review
      </Heading>
      <Figures
        caption={`Pre-review drift corrected before a pull request, for ${data.projectKey}`}
        columns={['Measure', 'Value', 'Measured over']}
        rows={[
          row('caught', [
            'Pre-flight verdicts later cleared',
            formatCount(caught.preflightVerdicts),
            `${formatCount(phases.counts.PREFLIGHT ?? 0)} pre-flight verdicts`,
          ]),
          row('items', [
            'Work items affected',
            formatCount(caught.workItems),
            `${formatCount(data.metrics.totals.verdicts)} verdicts`,
          ]),
          row('phase', [
            'Verdicts on an actual change',
            formatCountAndShare(phases.counts.POST_CHANGE ?? 0, phases.total),
            `${formatCount(phases.total)} verdicts`,
          ]),
        ]}
        empty={NO_DATA}
      />
      <Text>
        A pre-flight ASK or BLOCK whose later verdict on the same work item was ALLOW: drift that
        was corrected before anyone reviewed it.
      </Text>
    </Stack>
  );
};

/** Coverage-provider mix, surface mix, and which chain step decided each verdict. */
const Provenance = ({ data }: { data: MetricsResponse }) => (
  <Stack space="space.200">
    <Stack space="space.100">
      <Heading as="h3" size="small">
        Coverage provider mix
      </Heading>
      <PartitionTable
        caption={`Which provider scored criteria coverage for ${data.projectKey}`}
        partition={data.metrics.coverageProviders}
        bucketColumn="Provider"
      />
    </Stack>
    <Stack space="space.100">
      <Heading as="h3" size="small">
        Surface mix
      </Heading>
      <PartitionTable
        caption={`Which surface requested each verdict for ${data.projectKey}`}
        partition={data.metrics.surfaces}
        bucketColumn="Surface"
      />
    </Stack>
    <Stack space="space.100">
      <Heading as="h3" size="small">
        Deciding rule
      </Heading>
      <PartitionTable
        caption={`Which decision-chain step produced each verdict for ${data.projectKey}`}
        partition={data.metrics.decidingRules}
        bucketColumn="Rule"
      />
    </Stack>
  </Stack>
);

/** Degraded runs: budget exhaustion, fallbacks, and timeouts (Req 6.5, 19.4). */
const DegradedRuns = ({ data }: { data: MetricsResponse }) => {
  const { budget, totals } = data.metrics;

  return (
    <Stack space="space.100">
      <Heading as="h3" size="small">
        Degraded runs
      </Heading>
      <Figures
        caption={`Verdicts computed under a degraded path for ${data.projectKey}`}
        columns={['Reason', 'Verdicts (share of all verdicts)']}
        rows={[
          row('budget', [
            'LLM budget exhausted',
            formatCountAndShare(budget.llmBudgetExhausted, totals.verdicts),
          ]),
          row('daily', [
            'LLM daily cap reached',
            formatCountAndShare(budget.llmDailyCap, totals.verdicts),
          ]),
          row('fallback', [
            'Deterministic coverage fallback',
            formatCountAndShare(budget.coverageDeterministicFallback, totals.verdicts),
          ]),
          row('timeout', ['LLM timeout', formatCountAndShare(budget.llmTimeout, totals.verdicts)]),
          row('invalid', [
            'LLM invalid response',
            formatCountAndShare(budget.llmInvalidResponse, totals.verdicts),
          ]),
          row('decision', [
            'Decision timeout',
            formatCountAndShare(budget.decisionTimeout, totals.verdicts),
          ]),
          row('engine', ['Engine error', formatCountAndShare(budget.engineError, totals.verdicts)]),
        ]}
        empty={NO_DATA}
      />
      <Text>
        A verdict can carry more than one of these reasons, so the counts overlap and do not sum
        to the verdict total.
      </Text>
    </Stack>
  );
};

/** LLM spend month-to-date, from the spend guard rather than from records (Req 19.4). */
const Spend = ({ spend }: { spend: SpendView }) => (
  <Stack space="space.100">
    <Heading as="h3" size="small">
      LLM spend
    </Heading>
    {spend.available ? (
      <Figures
        caption={`LLM spend for ${spend.month || 'the selected month'}, month to date`}
        columns={['Measure', 'Value']}
        rows={[
          row('mtd', [`Month to date (${spend.month || NO_DATA})`, formatUsd(spend.monthToDateUsd)]),
          row('reserved', ['Reserved right now', formatUsd(spend.reservedUsd)]),
          row('budget', ['Monthly budget', formatUsd(spend.budgetUsd)]),
          row('calls', [`Calls on ${spend.day || NO_DATA}`, formatCount(spend.callsToday)]),
          row('installs', ['Installations reporting calls', formatCount(spend.installations)]),
          row('rates', [
            'Pricing source',
            spend.rateSource === 'LIVE' ? 'Live Forge pricing' : 'Static configured rates',
          ]),
        ]}
        empty={NO_DATA}
      />
    ) : (
      <SectionMessage appearance="information" title="LLM spend is not available">
        <Text>
          The spend ledger could not be read for this installation, so month-to-date spend is
          reported as {NOT_AVAILABLE} rather than as $0.00.
        </Text>
      </SectionMessage>
    )}
  </Stack>
);

/**
 * Req 24.14: the number of Transition_Gate evaluations that were FAIL, for work items the viewer
 * can read. Labelled "gate failures", not "blocked transitions": Jira can evaluate a validator
 * more than once for one user action. An unavailable figure reads as {@link NOT_AVAILABLE}, never
 * as 0, and a figure that leaves out unreadable work items says so in words.
 */
const GateFailures = ({ gate, projectKey }: { gate: GateFailuresView; projectKey: string }) => (
  <Stack space="space.100">
    <Heading as="h3" size="small">
      Gate failures
    </Heading>
    <Figures
      caption={`Gate failures for ${projectKey} in the selected time range`}
      columns={['Measure', 'Value']}
      rows={[
        row('gate-failures', [
          'Gate failures',
          gate.available ? formatCount(gate.count) : NOT_AVAILABLE,
        ]),
      ]}
      empty={NO_DATA}
    />
    {gate.available ? null : (
      <SectionMessage appearance="information" title="Gate failures are not available">
        <Text>
          The gate evaluation log could not be read or checked against your permissions, so the
          count is reported as {NOT_AVAILABLE} rather than as 0.
        </Text>
      </SectionMessage>
    )}
    {gate.available && !gate.complete ? (
      <SectionMessage appearance="warning" title="This count covers only work items you can read">
        <Text>
          {formatCount(gate.withheldFailures)} gate failures were left out because you cannot
          browse their work item, or that could not be checked.
        </Text>
      </SectionMessage>
    ) : null}
    <Text>
      Each gate failure is one failed evaluation of the transition gate. Jira can evaluate a
      validator more than once for a single transition attempt, so this is not a count of blocked
      transitions.
    </Text>
  </Stack>
);

/**
 * Req 26.1–26.4, 23.4: governance insights. Every indicator is a labelled table row with its
 * population beside it, and each flag is a text lozenge ("Flagged" / "Not flagged") with the
 * rule stated in words, so nothing depends on colour. Account IDs identify users (Req 26.4).
 * Shares over an empty population read {@link NO_DATA}, never 0%.
 */
const Insights = ({ insights, projectKey }: { insights: InsightsView; projectKey: string }) => {
  const { rapidApprovals, approverConcentration, repeatDrifters, approvalTimings, driftTrend } =
    insights;
  const thresholdSeconds = Math.round(rapidApprovals.thresholdMs / 1000);
  const top = approverConcentration.topApprover;

  return (
    <Stack space="space.200">
      <Heading as="h2" size="medium">
        Governance insights
      </Heading>

      <Stack space="space.100">
        <Heading as="h3" size="small">
          Rapid approvals
        </Heading>
        <Figures
          caption={`Rapid approvals for ${projectKey} in the selected time range`}
          columns={['Measure', 'Value', 'Measured over']}
          rows={[
            row('rapid', [
              `Approved in under ${thresholdSeconds} seconds`,
              formatCountAndShare(rapidApprovals.rapid, rapidApprovals.approvals),
              `${formatCount(rapidApprovals.approvals)} approvals`,
            ]),
            row('unpaired', [
              'Approvals with no determinable request time',
              formatCount(rapidApprovals.unpaired),
              `${formatCount(rapidApprovals.approvals)} approvals`,
            ]),
          ]}
          empty={NO_DATA}
        />
        <Text>
          {approvalTimings.available
            ? `${formatCount(approvalTimings.loaded)} of ${formatCount(
                approvalTimings.requested,
              )} approvals were timed from their approval request. The rest are timed from the latest ASK or BLOCK verdict on the work item, which can only make an approval look slower, never faster.`
            : `Approval request times are not available, so every approval is timed from the latest ASK or BLOCK verdict on the work item. That can only make an approval look slower, never faster.`}
        </Text>
      </Stack>

      <Stack space="space.100">
        <Heading as="h3" size="small">
          Approver concentration
        </Heading>
        <Inline space="space.100" alignBlock="center">
          <Lozenge appearance={approverConcentration.flagged ? 'removed' : 'success'}>
            {approverConcentration.flagged ? 'Flagged' : 'Not flagged'}
          </Lozenge>
          <Text>
            Flagged at {formatCount(approverConcentration.minApprovals)} or more approvals when
            one approver made at least {(approverConcentration.minShare * 100).toFixed(0)}% of
            them.
          </Text>
        </Inline>
        <Figures
          caption={`Approver concentration for ${projectKey} in the selected time range`}
          columns={['Measure', 'Value', 'Measured over']}
          rows={[
            row('approvals', [
              'Approvals by an identified approver',
              formatCount(approverConcentration.approvals),
              'Approved outcomes',
            ]),
            row('top', [
              'Most frequent approver',
              top === null ? NO_DATA : top.accountId,
              top === null ? NO_DATA : `${formatCount(top.approvals)} approvals`,
            ]),
            row('share', [
              'Share made by that approver',
              formatShare(approverConcentration.topShare, approverConcentration.approvals),
              `${formatCount(approverConcentration.approvals)} approvals`,
            ]),
          ]}
          empty={NO_DATA}
        />
      </Stack>

      <Stack space="space.100">
        <Heading as="h3" size="small">
          Repeat drifters
        </Heading>
        <Figures
          caption={`Accounts with repeated ASK or BLOCK verdicts on agent changes for ${projectKey}`}
          columns={['Account ID', 'ASK or BLOCK verdicts on agent changes']}
          rows={repeatDrifters.map((drifter) =>
            row(drifter.accountId, [drifter.accountId, formatCount(drifter.verdictCount)]),
          )}
          empty="No account has repeated ASK or BLOCK verdicts on agent changes in this range."
          rowsPerPage={10}
        />
      </Stack>

      <Stack space="space.100">
        <Heading as="h3" size="small">
          Drift trend
        </Heading>
        {driftTrend === null ? (
          <Text>Enter a work item key and load metrics to see its drift score over time.</Text>
        ) : (
          <Stack space="space.100">
            <Figures
              caption={`Drift score of ${driftTrend.workItemKey} across successive change sets`}
              columns={['Time', 'Drift score', 'Outcome', 'Stage']}
              rows={driftTrend.points.map((point) =>
                row(point.verdictId, [
                  formatInstant(point.createdAt),
                  formatScore(point.driftScore),
                  point.action,
                  point.preflight ? 'Pre-flight' : 'Change',
                ]),
              )}
              empty={`No scored verdicts for ${driftTrend.workItemKey} in this range, or you cannot read it.`}
              rowsPerPage={10}
            />
            {driftTrend.omittedPoints > 0 ? (
              <Text>
                Showing the latest {formatCount(driftTrend.points.length)} points;{' '}
                {formatCount(driftTrend.omittedPoints)} older ones are not listed.
              </Text>
            ) : null}
            {driftTrend.unscored > 0 ? (
              <Text>
                {formatCount(driftTrend.unscored)} verdicts had no drift score and are not on the
                trend.
              </Text>
            ) : null}
          </Stack>
        )}
      </Stack>
    </Stack>
  );
};

/** Req 19.5: say plainly when the figures rest on a subset of the project's history. */
const CoverageNotice = ({ data }: { data: MetricsResponse }) => {
  const { coverage, integrity } = data;
  const permissions = coverage.permissions;

  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center">
        <Lozenge appearance={coverage.complete ? 'success' : 'moved'}>
          {coverage.complete ? 'Complete history' : 'Partial history'}
        </Lozenge>
        <Text>
          {formatCount(coverage.includedRecords)} of {formatCount(coverage.scannedRecords)} records
          in this window were readable by you.
        </Text>
      </Inline>

      {coverage.complete ? null : (
        <SectionMessage appearance="warning" title="These figures cover part of the history">
          <Text>
            {formatCount(permissions.withheldRecords)} records were withheld because you cannot
            browse their work item, and {formatCount(permissions.unattributedRecords)} name no work
            item to check. {formatCount(permissions.deniedWorkItems)} work items were denied and{' '}
            {formatCount(permissions.undeterminedWorkItems)} could not be checked; an undetermined
            check withholds the record rather than assuming access.
          </Text>
        </SectionMessage>
      )}

      {coverage.truncated ? (
        <SectionMessage appearance="information" title="The scan limit was reached">
          <Text>
            This window holds more records than one scan reads. Narrow the time range for figures
            that cover all of it.
          </Text>
        </SectionMessage>
      ) : null}

      {integrity.consistent ? null : (
        <SectionMessage appearance="error" title="These figures did not pass their own check">
          <Text>
            {integrity.failures
              .map(
                (failure) =>
                  `${failure.dimension} counted ${failure.actualTotal} of ${failure.expectedTotal} records`,
              )
              .join('; ')}
            . Treat the affected breakdowns as unreliable and report this.
          </Text>
        </SectionMessage>
      )}
    </Stack>
  );
};

/* -------------------------------------------------------------------------- */
/* Page                                                                       */
/* -------------------------------------------------------------------------- */

type PageState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'loaded'; result: MetricsResult }
  | { status: 'failed'; message: string };

/**
 * The resolver's answer, out of whatever `invoke` wrapped it in.
 *
 * `invoke` resolves either to the payload or to `{ body, metadata }`, and a response that is
 * neither — an older deployment, a platform change — must not be rendered as though its fields
 * were simply empty, so it comes back as null and the page reports a failure.
 */
const asMetricsResult = (response: unknown): MetricsResult | null => {
  const value =
    response !== null && typeof response === 'object' && 'body' in response
      ? (response as { body: unknown }).body
      : response;

  return value !== null &&
    typeof value === 'object' &&
    typeof (value as { ok?: unknown }).ok === 'boolean'
    ? (value as MetricsResult)
    : null;
};

const Dashboard = () => {
  const [projectKey, setProjectKey] = useState('');
  const [range, setRange] = useState<WindowOption>(DEFAULT_WINDOW);
  const [workItemKey, setWorkItemKey] = useState('');
  const [state, setState] = useState<PageState>({ status: 'idle' });

  const load = useCallback(async () => {
    setState({ status: 'loading' });
    const request: MetricsRequest = {
      projectKey: projectKey.trim(),
      windowDays: range.days,
      ...(workItemKey.trim() === '' ? {} : { workItemKey: workItemKey.trim() }),
    };
    try {
      const result = asMetricsResult(await invoke<MetricsResult>('getMetrics', { ...request }));
      setState(
        result === null
          ? { status: 'failed', message: 'The metrics response could not be read.' }
          : { status: 'loaded', result },
      );
    } catch {
      // The resolver reports a caller-caused condition as `ok: false`; a rejection here is the
      // platform call itself failing, which is the one case the page cannot explain further.
      setState({
        status: 'failed',
        message: 'The metrics request did not complete. Try again in a moment.',
      });
    }
  }, [projectKey, range, workItemKey]);

  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Heading as="h1" size="large">
          Intent Drift Guard metrics
        </Heading>
        <Text>
          Governance figures per Jira project and time range, computed only from the decision
          records you are allowed to read.
        </Text>
      </Stack>

      <Stack space="space.150">
        <Box>
          <Label labelFor="idg-project-key">Jira project key</Label>
          <Textfield
            id="idg-project-key"
            name="projectKey"
            value={projectKey}
            placeholder="IDG"
            isRequired
            onChange={(event) =>
              setProjectKey(typeof event.target?.value === 'string' ? event.target.value : '')
            }
          />
        </Box>
        <Box>
          <Label labelFor="idg-window">Time range</Label>
          <Select
            inputId="idg-window"
            name="windowDays"
            options={WINDOW_OPTIONS.map(({ label, value }) => ({ label, value }))}
            value={{ label: range.label, value: range.value }}
            onChange={(option: { value?: string } | null) =>
              setRange(
                WINDOW_OPTIONS.find((candidate) => candidate.value === option?.value) ??
                  DEFAULT_WINDOW,
              )
            }
          />
        </Box>
        <Box>
          <Label labelFor="idg-work-item">Work item for drift trend (optional)</Label>
          <Textfield
            id="idg-work-item"
            name="workItemKey"
            value={workItemKey}
            placeholder="IDG-123"
            onChange={(event) =>
              setWorkItemKey(typeof event.target?.value === 'string' ? event.target.value : '')
            }
          />
        </Box>
        <Inline space="space.100" alignBlock="center">
          <Button
            appearance="primary"
            onClick={load}
            isDisabled={projectKey.trim() === '' || state.status === 'loading'}
          >
            Load metrics
          </Button>
          {state.status === 'loading' ? <Spinner label="Loading metrics" size="medium" /> : null}
        </Inline>
      </Stack>

      {state.status === 'idle' ? (
        <EmptyState
          header="Choose a project"
          description="Enter a Jira project key and a time range, then select Load metrics."
        />
      ) : null}

      {state.status === 'failed' ? (
        <SectionMessage appearance="error" title="Metrics could not be loaded">
          <Text>{state.message}</Text>
        </SectionMessage>
      ) : null}

      {state.status === 'loaded' && !state.result.ok ? (
        <SectionMessage appearance="error" title="Metrics could not be loaded">
          <Stack space="space.050">
            <Text>{state.result.message}</Text>
            {state.result.fields.map((field) => (
              <Text key={field.field}>
                {field.field}: {field.message}
              </Text>
            ))}
          </Stack>
        </SectionMessage>
      ) : null}

      {state.status === 'loaded' && state.result.ok ? (
        <Results data={state.result} />
      ) : null}
    </Stack>
  );
};

/**
 * The loaded page. Spend and gate failures render even when no verdict was recorded, because
 * neither is derived from a verdict.
 */
const Results = ({ data }: { data: MetricsResponse }) => {
  const verdicts = data.metrics.totals.verdicts;

  return (
    <Stack space="space.300">
      <Stack space="space.050">
        <Heading as="h2" size="medium">
          {data.projectKey}: {formatInstant(data.window.fromInstant)} to{' '}
          {formatInstant(data.window.toInstant)}
        </Heading>
        <Text>
          {data.window.days} day window{data.window.defaulted ? ' (default range)' : ''} ·{' '}
          {formatCount(verdicts)} verdicts · {formatCount(data.metrics.totals.approvalOutcomes)}{' '}
          approval outcomes
        </Text>
      </Stack>

      <CoverageNotice data={data} />

      {verdicts === 0 ? (
        <EmptyState
          header="No verdicts in this window"
          description={`No decision records you can read carry a verdict for ${data.projectKey} between ${formatInstant(
            data.window.fromInstant,
          )} and ${formatInstant(data.window.toInstant)}. Every rate below would be ${NO_DATA}, not zero, so none is shown. Widen the time range or check the project key.`}
        />
      ) : (
        <Stack space="space.300">
          <HeadlineRates data={data} />
          <VerdictMix data={data} />
          <AuthorshipSplit data={data} />
          <DriftCaught data={data} />
          <Provenance data={data} />
          <DegradedRuns data={data} />
        </Stack>
      )}

      <GateFailures gate={data.gateFailures} projectKey={data.projectKey} />

      <Insights insights={data.insights} projectKey={data.projectKey} />

      <Spend spend={data.spend} />
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <Dashboard />
  </React.StrictMode>,
);
