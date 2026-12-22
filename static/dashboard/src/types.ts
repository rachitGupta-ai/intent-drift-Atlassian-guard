/**
 * The shape the dashboard resolver returns, as the UI consumes it (Req 19.1–19.6).
 *
 * This mirrors `src/surfaces/dashboard/resolver.ts` rather than importing it: the UI is bundled
 * separately from the backend by the Forge CLI, and pulling a module that imports the audit store
 * into the browser bundle would drag the service layer along with it.
 *
 * The mirror is not maintained by hand-checking. `src/surfaces/dashboard/resolver.test.ts`
 * assigns a real resolver response to {@link MetricsResult}, so a backend field that changed type
 * or disappeared fails `npm run build` instead of silently rendering `undefined` on the page.
 */

/** Fixed bucket order for a dimension, with counts and shares that sum to `total`. */
export interface MetricsPartition {
  readonly keys: readonly string[];
  readonly counts: Readonly<Record<string, number>>;
  readonly rates: Readonly<Record<string, number>>;
  readonly total: number;
}

export interface MetricsTotals {
  readonly inputRecords: number;
  readonly scopedRecords: number;
  readonly outOfScopeRecords: number;
  readonly verdicts: number;
  readonly verdictRecordsMissingPayload: number;
  readonly approvalOutcomes: number;
  readonly approvalRecordsMissingPayload: number;
}

export interface MetricsRates {
  readonly driftRate: number;
  readonly allowRate: number;
  readonly askRate: number;
  readonly blockRate: number;
  readonly partialContextShare: number;
  readonly scoreUnavailableShare: number;
}

export interface AuthorshipMetrics {
  readonly verdicts: number;
  readonly drifted: number;
  readonly blocked: number;
  readonly driftRate: number;
  readonly blockRate: number;
}

export interface OverrideMetrics {
  readonly approved: number;
  readonly rejected: number;
  readonly flaggedVerdicts: number;
  readonly rate: number;
}

export interface ApprovalLatencyMetrics {
  /** Null when no approval could be paired with a flagged Verdict — render as "no data". */
  readonly medianMs: number | null;
  readonly sampleCount: number;
  readonly unpairedOutcomes: number;
}

export interface DriftCaughtMetrics {
  readonly preflightVerdicts: number;
  readonly workItems: number;
}

export interface BudgetMetrics {
  readonly llmBudgetExhausted: number;
  readonly llmDailyCap: number;
  readonly coverageDeterministicFallback: number;
  readonly llmTimeout: number;
  readonly llmInvalidResponse: number;
  readonly decisionTimeout: number;
  readonly engineError: number;
}

export interface DriftMetrics {
  readonly scope: {
    readonly projectKey?: string;
    readonly fromInstant?: string;
    readonly toInstant?: string;
  };
  readonly totals: MetricsTotals;

  readonly scopeFilter: MetricsPartition;
  readonly recordKinds: MetricsPartition;
  readonly verdictActions: MetricsPartition;
  readonly authorship: MetricsPartition;
  readonly coverageProviders: MetricsPartition;
  readonly contextCompleteness: MetricsPartition;
  readonly phases: MetricsPartition;
  readonly surfaces: MetricsPartition;
  readonly scoreAvailability: MetricsPartition;
  readonly decidingRules: MetricsPartition;
  readonly approvalOutcomes: MetricsPartition;

  readonly rates: MetricsRates;
  readonly authorshipSplit: Readonly<Record<string, AuthorshipMetrics>>;
  readonly overrides: OverrideMetrics;
  readonly approvalLatency: ApprovalLatencyMetrics;
  readonly driftCaughtBeforeReview: DriftCaughtMetrics;
  /** Not a partition: one Verdict carries several codes. */
  readonly reasonCodes: Readonly<Record<string, number>>;
  readonly budget: BudgetMetrics;
}

export interface ResolvedWindow {
  readonly fromInstant: string;
  readonly toInstant: string;
  readonly days: number;
  readonly defaulted: boolean;
}

export interface AuditPermissionSummary {
  readonly readableWorkItems: number;
  readonly deniedWorkItems: number;
  readonly undeterminedWorkItems: number;
  readonly withheldRecords: number;
  readonly unattributedRecords: number;
}

export interface MetricsCoverage {
  readonly scannedRecords: number;
  readonly includedRecords: number;
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly permissions: AuditPermissionSummary;
}

export interface SpendView {
  readonly available: boolean;
  readonly month: string;
  readonly day: string;
  readonly monthToDateUsd: number;
  readonly reservedUsd: number;
  readonly budgetUsd: number;
  readonly callsToday: number;
  readonly installations: number;
  readonly rateSource: 'LIVE' | 'STATIC';
}

export interface GateFailuresView {
  readonly available: boolean;
  readonly count: number;
  readonly withheldFailures: number;
  readonly complete: boolean;
}

export interface IntegrityReport {
  readonly consistent: boolean;
  readonly failures: readonly {
    readonly dimension: string;
    readonly expectedTotal: number;
    readonly actualTotal: number;
  }[];
}

export interface RapidApprovalsView {
  readonly thresholdMs: number;
  readonly approvals: number;
  readonly rapid: number;
  readonly share: number;
  readonly unpaired: number;
}

export interface ApproverConcentrationView {
  readonly minApprovals: number;
  readonly minShare: number;
  readonly approvals: number;
  readonly topApprover: { readonly accountId: string; readonly approvals: number } | null;
  readonly topShare: number;
  readonly flagged: boolean;
}

export interface RepeatDrifterView {
  readonly accountId: string;
  readonly verdictCount: number;
}

export interface ApprovalTimingsView {
  readonly available: boolean;
  readonly requested: number;
  readonly loaded: number;
}

export interface DriftTrendPointView {
  readonly verdictId: string;
  readonly createdAt: string;
  readonly driftScore: number;
  readonly action: 'ALLOW' | 'ASK' | 'BLOCK';
  readonly preflight: boolean;
}

export interface DriftTrendView {
  readonly workItemKey: string;
  readonly points: readonly DriftTrendPointView[];
  readonly omittedPoints: number;
  readonly unscored: number;
}

export interface InsightsView {
  readonly rapidApprovals: RapidApprovalsView;
  readonly approverConcentration: ApproverConcentrationView;
  readonly repeatDrifters: readonly RepeatDrifterView[];
  readonly approvalTimings: ApprovalTimingsView;
  readonly driftTrend: DriftTrendView | null;
}

export interface MetricsResponse {
  readonly ok: true;
  readonly projectKey: string;
  readonly window: ResolvedWindow;
  readonly metrics: DriftMetrics;
  readonly coverage: MetricsCoverage;
  readonly spend: SpendView;
  readonly gateFailures: GateFailuresView;
  readonly insights: InsightsView;
  readonly integrity: IntegrityReport;
}

export interface FieldError {
  readonly field: string;
  readonly message: string;
}

export interface MetricsErrorResponse {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
  readonly fields: readonly FieldError[];
}

export type MetricsResult = MetricsResponse | MetricsErrorResponse;

/** What the page sends to `getMetrics`. */
export interface MetricsRequest {
  readonly projectKey: string;
  readonly windowDays?: number;
  /** Optional work item of the project whose drift trend to show. */
  readonly workItemKey?: string;
  readonly fromInstant?: string;
  readonly toInstant?: string;
}
