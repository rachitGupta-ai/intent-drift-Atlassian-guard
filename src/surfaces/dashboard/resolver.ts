/**
 * The Measurement Dashboard resolver — the `jira:globalPage` surface (Req 19.1–19.6).
 *
 * This file is a surface, so it is thin by construction. It decides nothing and computes no
 * figure. What it does is the four things a surface is for:
 *
 * 1. **Validate the request.** A project key and a time window arrive from a browser and are
 *    therefore untrusted. `aggregateMetrics` throws `TypeError` on a window bound it cannot
 *    parse — deliberately, so a malformed bound cannot silently widen the window — and
 *    `AuditStore.query` does the same. A thrown resolver reads to the user as "the page is
 *    broken", so the bound is checked here and a bad one comes back as a named field error.
 * 2. **Load the records the viewer may read.** {@link AuditStore.query} is the only read path:
 *    it scans the project index and drops every record whose Work_Item the user may not browse
 *    (Req 19.5, 18.4). Nothing here re-checks or relaxes that.
 * 3. **Hand them to the core, once.** `aggregateMetrics(records, scope)` produces every figure
 *    the page renders (Req 19.1–19.4), and `partitionChecks` is run over its own output so the
 *    page can state whether its dimensions still account for every record (Req 19.6).
 * 4. **Add the figures records cannot carry.** LLM spend month-to-date is accounted in spend
 *    buckets, not in Decision_Records, so it comes from {@link LlmSpendGuard.usage}. Gate
 *    failures live in the Gate_Evaluation_Entry log, so they come from
 *    {@link GateEvaluationLog.countFailures}, narrowed to Work_Items the viewer may browse and
 *    reported as unavailable, never as zero, when that cannot be established (Req 24.14).
 *
 * 5. **Add the optional governance insights** (Req 26, 23.4): rapid approvals, approver
 *    concentration, repeat drifters, and one work item's drift trend, computed by
 *    `src/core/insights.ts` over the *same* readable records `aggregateMetrics` received, never a
 *    second read (Req 26.4). Approval_Request creation instants are loaded, when a reader is
 *    wired, only for requests behind those readable approvals. Account IDs appear in this
 *    section and nowhere else in the response, because Req 26.4 identifies users by account ID.
 *
 * ## Why `query` and not `metrics`
 *
 * `AuditStore.metrics` is `query` composed with `aggregateMetrics`, which is exactly what this
 * page wants — except that it returns the figures alone, and the permission filter's counters
 * with them. A dashboard that drops withheld records and prints the remainder as though it were
 * the whole history is worse than one that prints nothing: the figures look authoritative and
 * are partial. So this resolver calls `query`, renders `permissions` as coverage caveats
 * alongside the figures, and leaves the arithmetic to the single `aggregateMetrics` call.
 *
 * ## No clock reads
 *
 * The default window is derived from an injected instant source, the same way the rest of the app
 * treats time (Req 8.5, 22.6). A test drives it with a fixed instant and gets a fixed window.
 *
 * ## What leaves this module
 *
 * Counts, rates, dollars, enums, and the echoed scope. The only record-derived *text* in the
 * response is the deciding-rule breakdown, and `aggregateMetrics` has already passed those keys
 * through `sanitizeForLog`. The `SpendSummary` is projected rather than forwarded: its
 * `callsTodayByInstall` map is keyed by installation id, which the dashboard has no use for, so
 * only the total and the number of installations cross the boundary.
 */

import { aggregateMetrics, partitionChecks, type DriftMetrics } from '../../core/metrics';
import { parseInstant } from '../../core/approvalRules';
import { utcDay, utcMonth, parseInstant as parseUtcInstant } from '../../core/spend/spendGuard';
import type { LlmSpendGuard } from '../../core/spend/spendGuard';
import { createDeadline, type Clock, type Deadline } from '../../core/deadline';
import {
  approverConcentration,
  driftTrend,
  rapidApprovals,
  repeatDrifters,
  requestIdOf,
  type ApprovalRequestTiming,
  type ApproverConcentrationResult,
  type DriftTrendPoint,
  type RapidApprovalsResult,
  type RepeatDrifter,
} from '../../core/insights';
import type { Actor, DecisionRecord, Environment } from '../../core/types';

import type { ApprovalRepository } from '../../adapters/storage/approvalRepository';
import type { GateEvaluationLog } from '../../adapters/storage/gateLog';
import type {
  AuditPermissionReader,
  AuditPermissionSummary,
  AuditQueryResult,
  AuditStore,
} from '../../services/auditStore';

/* -------------------------------------------------------------------------- */
/* Ports                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The audit capability the page needs: one permission-filtered read (Req 18.4, 19.5).
 *
 * Narrowed to `query` on purpose. The dashboard must not be able to append a record, advance a
 * write-back state, or replay a Verdict, and a test satisfies this port with one function.
 */
export type DashboardAuditReader = Pick<AuditStore, 'query'>;

/** The spend capability the page needs: the month-to-date view (Req 9.1, 19.4). */
export type DashboardSpendReader = Pick<LlmSpendGuard, 'usage'>;

/**
 * The gate-log capability the page needs: the FAIL count read (Req 24.14).
 *
 * Narrowed to `countFailures`, so the page cannot append a Gate_Evaluation_Entry.
 */
export type DashboardGateReader = Pick<GateEvaluationLog, 'countFailures'>;

/**
 * The approval-request capability the insights need: one request by id, for its creation instant
 * (Req 26.1). Narrowed to `get`, so the page cannot settle or expire a request.
 */
export type DashboardApprovalReader = Pick<ApprovalRepository, 'get'>;

/**
 * The permission capability the page needs: may the viewer browse a Work_Item (Req 24.14).
 *
 * Must run **as the viewing user**, the same binding `AuditStore` is given (Req 18.4, 22.1).
 */
export type DashboardPermissionReader = AuditPermissionReader;

/** ISO-8601 instant source. Injected so the default window is deterministic in tests. */
export type InstantNow = () => string;

/** Diagnostics sink. Detail passed to it is counts and enums only. */
export interface DashboardLogger {
  warn(event: string, detail?: unknown): void;
}

export interface DashboardResolverOptions {
  readonly audit: DashboardAuditReader;
  /**
   * Spend ledger view. Optional: an installation whose spend store is not wired still gets its
   * governance figures, with spend reported as unavailable rather than as zero.
   */
  readonly spend?: DashboardSpendReader;
  /**
   * Gate evaluation log (Req 24.14). Optional: without it, or without {@link permissions}, the
   * gate-failure figure is reported as unavailable rather than as zero.
   */
  readonly gateLog?: DashboardGateReader;
  /**
   * As-user browse check used to keep gate failures to Work_Items the viewer can read. A gate
   * count is never shown unfiltered: with no reader, the figure is unavailable.
   */
  readonly permissions?: DashboardPermissionReader;
  /**
   * Approval_Request reader (Req 26.1). Optional: without it, rapid approvals are measured from
   * the latest flagged Verdict on the work item, which can only lengthen the measured delay.
   * Only requests behind Decision_Records the viewer can read are ever asked for.
   */
  readonly approvalRequests?: DashboardApprovalReader;
  /** Approval requests read per request to the page; the rest fall back. Defaults to 200. */
  readonly maxApprovalTimingReads?: number;
  /** Which app environment's spend bucket to read (`spend:{env}:{YYYY-MM}`). */
  readonly environment: Environment;
  /** ISO instants for the default window. Defaults to the wall clock. */
  readonly now?: InstantNow;
  /** Millisecond readings for the permission-check deadline. Defaults to the wall clock. */
  readonly clock?: Clock;
  /** Budget for the gate-failure permission checks. Defaults to 10 s. */
  readonly gatePermissionBudgetMs?: number;
  /** Distinct Work_Items checked per request; the rest are withheld. Defaults to 500. */
  readonly maxGateWorkItemChecks?: number;
  /** Window length when the request names no bounds. Defaults to 30 days. */
  readonly defaultWindowDays?: number;
  /** Longest window a request may ask for. Defaults to 365 days. */
  readonly maxWindowDays?: number;
  /** Records scanned per request before permission filtering. Defaults to 1000. */
  readonly defaultScanLimit?: number;
  /** Hard cap on `limit`, whatever the request asks for. Defaults to 5000. */
  readonly maxScanLimit?: number;
  readonly logger?: DashboardLogger;
}

/* -------------------------------------------------------------------------- */
/* Defaults                                                                   */
/* -------------------------------------------------------------------------- */

export const DEFAULT_WINDOW_DAYS = 30;
export const MAX_WINDOW_DAYS = 365;
export const DEFAULT_SCAN_LIMIT = 1_000;
export const MAX_SCAN_LIMIT = 5_000;
export const DEFAULT_GATE_PERMISSION_BUDGET_MS = 10_000;
export const DEFAULT_MAX_GATE_WORK_ITEM_CHECKS = 500;
export const DEFAULT_MAX_APPROVAL_TIMING_READS = 200;
/** Most recent drift-trend points returned for one work item. */
export const MAX_TREND_POINTS = 100;
/** Approval-request reads in flight at once. */
const APPROVAL_READ_CONCURRENCY = 8;
/** `PROJ-123`: the only shape a trend work item key may take. */
const WORK_ITEM_KEY = /^([A-Za-z][A-Za-z0-9_]{0,63})-[1-9][0-9]{0,9}$/;
/** Browse checks in flight at once. */
const GATE_CHECK_CONCURRENCY = 8;

const MS_PER_DAY = 86_400_000;

/* -------------------------------------------------------------------------- */
/* Request and response                                                       */
/* -------------------------------------------------------------------------- */

/** What the page sends. Every field is optional; everything is validated before use. */
export interface MetricsRequest {
  /** Jira project key the figures are scoped to. Required (Req 19.1). */
  readonly projectKey?: unknown;
  /** Window start, inclusive, ISO-8601. Defaults to `toInstant` minus `windowDays`. */
  readonly fromInstant?: unknown;
  /** Window end, exclusive, ISO-8601. Defaults to now. */
  readonly toInstant?: unknown;
  /** Preset window length in days, used when `fromInstant` is absent. */
  readonly windowDays?: unknown;
  /** Records to scan before permission filtering. */
  readonly limit?: unknown;
  /** Optional work item of the selected project whose drift trend to return (Req 23.4). */
  readonly workItemKey?: unknown;
}

/**
 * The Forge resolver invocation. Typed structurally rather than imported from `@forge/resolver`
 * so this module stays free of platform imports and a test can call it with a literal.
 */
export interface DashboardInvocation {
  readonly payload?: MetricsRequest | null;
  readonly context?: { readonly accountId?: string | null } | null;
}

/** A rejected request: which field was wrong, in words the page can render next to the input. */
export interface FieldError {
  readonly field: string;
  readonly message: string;
}

export const METRICS_ERROR_CODES = [
  'UNAUTHENTICATED',
  'INVALID_REQUEST',
  'AUDIT_UNAVAILABLE',
] as const;
export type MetricsErrorCode = (typeof METRICS_ERROR_CODES)[number];

/** The window the figures describe, resolved and echoed so the page labels itself honestly. */
export interface ResolvedWindow {
  /** Inclusive. */
  readonly fromInstant: string;
  /** Exclusive. */
  readonly toInstant: string;
  readonly days: number;
  /** True when the caller named no bounds and the default window was used. */
  readonly defaulted: boolean;
}

/**
 * How much of the project's history the figures rest on (Req 18.4, 19.5).
 *
 * `withheldRecords` and `unattributedRecords` are *not* a caveat to bury: when either is
 * non-zero the figures describe a subset of the project's history, and `complete` says so in one
 * boolean the page can branch on.
 */
export interface MetricsCoverage {
  /** Records in scope before permission filtering. */
  readonly scannedRecords: number;
  /** Records the figures were computed from. */
  readonly includedRecords: number;
  /** True when nothing was withheld — the figures cover the whole scanned window. */
  readonly complete: boolean;
  /** True when the scan limit was reached, so older records in the window were not read. */
  readonly truncated: boolean;
  readonly permissions: AuditPermissionSummary;
}

/**
 * LLM spend for the dashboard (Req 19.4), projected from {@link LlmSpendGuard.usage}.
 *
 * `callsToday` is the total across installations; the per-installation keys of `SpendSummary`
 * stay on the admin page, because an installation id is an identifier the governance view has no
 * reason to render. `available` is false when no spend reader is wired, which is reported as
 * unknown rather than as $0.
 */
export interface SpendView {
  readonly available: boolean;
  /** UTC month the figures cover, `YYYY-MM`. */
  readonly month: string;
  /** UTC day `callsToday` covers, `YYYY-MM-DD`. */
  readonly day: string;
  readonly monthToDateUsd: number;
  readonly reservedUsd: number;
  readonly budgetUsd: number;
  readonly callsToday: number;
  readonly installations: number;
  readonly rateSource: 'LIVE' | 'STATIC';
}

/**
 * Gate failures for the project and window (Req 24.14), counted only from Work_Items the viewer
 * can read.
 *
 * The figure is "gate failures", not "blocked transitions": Jira may evaluate a validator more
 * than once for one user action, and the log is best-effort (Req 24.12). `withheldFailures` are
 * failures on Work_Items the viewer cannot browse or whose readability could not be determined;
 * they are never added to `count`, and when any exist `complete` is false so the page can say the
 * figure is a subset. `available` is false when the log or the permission reader is not wired or
 * the log could not be read, which is reported as unknown rather than as 0.
 */
export interface GateFailuresView {
  readonly available: boolean;
  /** FAIL entries on Work_Items the viewer can read. 0 when unavailable. */
  readonly count: number;
  /** FAIL entries left out because the viewer cannot read, or could not be checked for, the item. */
  readonly withheldFailures: number;
  /** True when nothing was withheld. False when unavailable. */
  readonly complete: boolean;
}

/**
 * The result of running `partitionChecks` over the figures the page is about to render (Req 19.6).
 *
 * `aggregateMetrics` builds its dimensions to be total, so `consistent` is true for every record
 * the app writes. It is reported anyway: a dimension that stopped accounting for every record is
 * a figure nobody should trust, and the page says so rather than drawing the chart.
 */
export interface IntegrityReport {
  readonly consistent: boolean;
  /** Dimensions whose buckets did not sum to their population. Empty when consistent. */
  readonly failures: readonly {
    readonly dimension: string;
    readonly expectedTotal: number;
    readonly actualTotal: number;
  }[];
}

/**
 * Where the rapid-approval timings came from (Req 26.1).
 *
 * `loaded` of `requested` approvals were timed from their stored Approval_Request; the rest were
 * timed from the latest ASK or BLOCK Verdict on the work item, which can only lengthen the delay.
 * `available` is false when no approval-request reader is wired.
 */
export interface ApprovalTimingsView {
  readonly available: boolean;
  /** Distinct Approval_Requests behind the readable approvals. */
  readonly requested: number;
  /** Requests actually read. */
  readonly loaded: number;
}

/** The drift-trend series of one work item, latest {@link MAX_TREND_POINTS} points (Req 23.4). */
export interface DriftTrendView {
  readonly workItemKey: string;
  /** Scored Verdicts, oldest first. */
  readonly points: readonly DriftTrendPoint[];
  /** Older points left out to bound the response. */
  readonly omittedPoints: number;
  /** Verdicts with an UNAVAILABLE Drift_Score, which are not on the series. */
  readonly unscored: number;
}

/**
 * Governance insights (Req 26, 23.4), computed by `src/core/insights.ts` over the same readable
 * records as the metrics (Req 26.4). Users are identified by account ID, as Req 26.4 requires;
 * these are the only account IDs the response carries.
 */
export interface InsightsView {
  readonly rapidApprovals: RapidApprovalsResult;
  readonly approverConcentration: ApproverConcentrationResult;
  readonly repeatDrifters: readonly RepeatDrifter[];
  readonly approvalTimings: ApprovalTimingsView;
  /** Null when the request named no work item. */
  readonly driftTrend: DriftTrendView | null;
}

export interface MetricsResponse {
  readonly ok: true;
  readonly projectKey: string;
  readonly window: ResolvedWindow;
  /** Every figure the page renders from Decision_Records (Req 19.1–19.4). */
  readonly metrics: DriftMetrics;
  readonly coverage: MetricsCoverage;
  readonly spend: SpendView;
  /** Gate failures per project and range, readable work items only (Req 24.14). */
  readonly gateFailures: GateFailuresView;
  /** Optional governance insights over readable records only (Req 26.4). */
  readonly insights: InsightsView;
  readonly integrity: IntegrityReport;
}

export interface MetricsErrorResponse {
  readonly ok: false;
  readonly code: MetricsErrorCode;
  readonly message: string;
  readonly fields: readonly FieldError[];
}

export type MetricsResult = MetricsResponse | MetricsErrorResponse;

/** The resolver's definitions. One read; the page is a view (Req 19.1). */
export interface DashboardResolver {
  getMetrics(invocation: DashboardInvocation): Promise<MetricsResult>;
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * Jira project keys are letters, digits, and underscores, starting with a letter. Checking the
 * shape here keeps an arbitrary browser-supplied string out of the storage index scan.
 */
const PROJECT_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

const error = (
  code: MetricsErrorCode,
  message: string,
  fields: readonly FieldError[] = [],
): MetricsErrorResponse => ({ ok: false, code, message, fields });

/** An optional positive integer field, or a named error. */
const readPositiveInt = (
  field: string,
  value: unknown,
  max: number,
): { value: number | null } | { error: FieldError } => {
  if (value === undefined || value === null || value === '') {
    return { value: null };
  }
  const numeric = typeof value === 'string' ? Number(value.trim()) : value;
  if (typeof numeric !== 'number' || !Number.isFinite(numeric) || !Number.isInteger(numeric)) {
    return { error: { field, message: `${field} must be a whole number.` } };
  }
  if (numeric < 1 || numeric > max) {
    return { error: { field, message: `${field} must be between 1 and ${max}.` } };
  }
  return { value: numeric };
};

/** An optional ISO-8601 instant field, or a named error. */
const readInstant = (
  field: string,
  value: unknown,
): { value: number | null } | { error: FieldError } => {
  if (value === undefined || value === null || value === '') {
    return { value: null };
  }
  const parsed = parseInstant(value);
  if (parsed === null) {
    return {
      error: {
        field,
        message: `${field} must be an ISO-8601 instant, for example 2026-02-01T00:00:00.000Z.`,
      },
    };
  }
  return { value: parsed };
};

const isError = <T>(result: T | { error: FieldError }): result is { error: FieldError } =>
  typeof result === 'object' && result !== null && 'error' in result;

interface ValidRequest {
  readonly projectKey: string;
  readonly window: ResolvedWindow;
  readonly fromMs: number;
  readonly toMs: number;
  readonly limit: number;
  /** Work item whose trend was asked for, upper-cased, or null. */
  readonly workItemKey: string | null;
}

/**
 * Validates the request and resolves the window (Req 19.1).
 *
 * The window is half-open `[fromInstant, toInstant)`, which is how both `aggregateMetrics` and
 * the Decision_Record index read it, so a record on a boundary is counted in exactly one window.
 * A caller may name either bound, both, or neither:
 *
 * - neither: the last `defaultWindowDays` up to now;
 * - `toInstant` only: `windowDays` back from it;
 * - `fromInstant` only: `windowDays` forward from it, never past now;
 * - both: as given, provided the range is positive and no longer than `maxWindowDays`.
 */
export const validateMetricsRequest = (
  request: MetricsRequest | null | undefined,
  options: {
    readonly nowMs: number;
    readonly defaultWindowDays: number;
    readonly maxWindowDays: number;
    readonly defaultScanLimit: number;
    readonly maxScanLimit: number;
  },
): ValidRequest | MetricsErrorResponse => {
  const fields: FieldError[] = [];
  const payload = request ?? {};

  const projectKey = text(payload.projectKey);
  if (projectKey === '') {
    fields.push({ field: 'projectKey', message: 'Choose a Jira project key, for example IDG.' });
  } else if (!PROJECT_KEY.test(projectKey)) {
    fields.push({
      field: 'projectKey',
      message: 'projectKey must start with a letter and contain only letters, digits, or _.',
    });
  }

  const from = readInstant('fromInstant', payload.fromInstant);
  if (isError(from)) fields.push(from.error);
  const to = readInstant('toInstant', payload.toInstant);
  if (isError(to)) fields.push(to.error);
  const days = readPositiveInt('windowDays', payload.windowDays, options.maxWindowDays);
  if (isError(days)) fields.push(days.error);
  const limit = readPositiveInt('limit', payload.limit, options.maxScanLimit);
  if (isError(limit)) fields.push(limit.error);

  // The trend work item must be a key in the selected project: a key from another project would
  // only ever match nothing, and saying so beats a silently empty section.
  let workItemKey: string | null = null;
  const workItemText = text(payload.workItemKey);
  if (workItemText !== '') {
    const match = WORK_ITEM_KEY.exec(workItemText);
    if (match === null) {
      fields.push({
        field: 'workItemKey',
        message: 'workItemKey must look like IDG-123, or be left empty.',
      });
    } else if (projectKey !== '' && (match[1] as string).toUpperCase() !== projectKey.toUpperCase()) {
      fields.push({
        field: 'workItemKey',
        message: `workItemKey must belong to project ${projectKey}.`,
      });
    } else {
      workItemKey = workItemText.toUpperCase();
    }
  }

  if (fields.length > 0) {
    return error('INVALID_REQUEST', 'The metrics request could not be read.', fields);
  }

  const fromGiven = (from as { value: number | null }).value;
  const toGiven = (to as { value: number | null }).value;
  const windowDays = (days as { value: number | null }).value ?? options.defaultWindowDays;
  const span = windowDays * MS_PER_DAY;

  const toMs = toGiven ?? (fromGiven === null ? options.nowMs : Math.min(fromGiven + span, options.nowMs));
  const fromMs = fromGiven ?? toMs - span;

  if (toMs <= fromMs) {
    // Name the field the caller actually sent: a start in the future collapses the window just
    // as an inverted pair does, and blaming `toInstant` for a bound nobody supplied is noise.
    return error(
      'INVALID_REQUEST',
      'The metrics request could not be read.',
      toGiven === null
        ? [{ field: 'fromInstant', message: 'fromInstant must be before the current time.' }]
        : [{ field: 'toInstant', message: 'toInstant must be after fromInstant.' }],
    );
  }
  if (toMs - fromMs > options.maxWindowDays * MS_PER_DAY) {
    return error('INVALID_REQUEST', 'The metrics request could not be read.', [
      {
        field: 'fromInstant',
        message: `The window must be ${options.maxWindowDays} days or shorter.`,
      },
    ]);
  }

  return {
    projectKey,
    window: {
      fromInstant: new Date(fromMs).toISOString(),
      toInstant: new Date(toMs).toISOString(),
      days: Math.round((toMs - fromMs) / MS_PER_DAY),
      defaulted: fromGiven === null && toGiven === null,
    },
    fromMs,
    toMs,
    limit: (limit as { value: number | null }).value ?? options.defaultScanLimit,
    workItemKey,
  };
};

/* -------------------------------------------------------------------------- */
/* Spend                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The instant whose UTC month and day the spend figures describe.
 *
 * "Month to date" means the month the page is looking at, so it is the last instant the window
 * actually covers, bounded by now: a window that ends in the future reports the current month,
 * and a window entirely in the past reports the month it ends in rather than today's. The end
 * bound is exclusive, hence the millisecond step back.
 */
export const spendInstantFor = (fromMs: number, toMs: number, nowMs: number): number =>
  Math.max(fromMs, Math.min(nowMs, toMs - 1));

const unavailableSpend = (month: string, day: string): SpendView => ({
  available: false,
  month,
  day,
  monthToDateUsd: 0,
  reservedUsd: 0,
  budgetUsd: 0,
  callsToday: 0,
  installations: 0,
  rateSource: 'STATIC',
});

/* -------------------------------------------------------------------------- */
/* Integrity                                                                  */
/* -------------------------------------------------------------------------- */

/** Runs the core's own partition invariant over the figures about to be rendered (Req 19.6). */
export const checkIntegrity = (metrics: DriftMetrics): IntegrityReport => {
  const failures = partitionChecks(metrics).flatMap((check) => {
    const actualTotal = check.partition.keys.reduce(
      (sum, key) => sum + (check.partition.counts[key] ?? 0),
      0,
    );
    return actualTotal === check.expectedTotal && check.partition.total === check.expectedTotal
      ? []
      : [{ dimension: check.dimension, expectedTotal: check.expectedTotal, actualTotal }];
  });

  return { consistent: failures.length === 0, failures };
};

/* -------------------------------------------------------------------------- */
/* The resolver                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Builds the dashboard resolver (Req 19.1–19.6).
 *
 * `getMetrics` never throws for a caller-caused condition: a bad field, an unauthenticated
 * invocation, and an audit read that failed all come back as a typed error the page renders.
 * That is the difference between a dashboard that explains itself and one that shows a blank
 * Forge error frame.
 */
export const createDashboardResolver = (
  options: DashboardResolverOptions,
): DashboardResolver => {
  const audit = options.audit;
  const spend = options.spend;
  const now: InstantNow = options.now ?? (() => new Date().toISOString());
  const logger = options.logger;
  const gateLog = options.gateLog;
  const permissions = options.permissions;
  const clock: Clock = options.clock ?? (() => Date.now());
  const gatePermissionBudgetMs =
    options.gatePermissionBudgetMs ?? DEFAULT_GATE_PERMISSION_BUDGET_MS;
  const maxGateWorkItemChecks = Math.max(
    0,
    Math.trunc(options.maxGateWorkItemChecks ?? DEFAULT_MAX_GATE_WORK_ITEM_CHECKS),
  );

  const defaultWindowDays = Math.max(
    1,
    Math.trunc(options.defaultWindowDays ?? DEFAULT_WINDOW_DAYS),
  );
  const maxWindowDays = Math.max(
    defaultWindowDays,
    Math.trunc(options.maxWindowDays ?? MAX_WINDOW_DAYS),
  );
  const defaultScanLimit = Math.max(1, Math.trunc(options.defaultScanLimit ?? DEFAULT_SCAN_LIMIT));
  const maxScanLimit = Math.max(
    defaultScanLimit,
    Math.trunc(options.maxScanLimit ?? MAX_SCAN_LIMIT),
  );

  /**
   * Month-to-date spend, projected (Req 19.4).
   *
   * A spend reader that is absent or that rejects reports `available: false`. The guard's own
   * `usage` already degrades an unreadable ledger to an empty one, so a rejection here means the
   * reader itself failed — which is a gap in the figure, not a zero.
   */
  const spendView = async (fromMs: number, toMs: number, nowMs: number): Promise<SpendView> => {
    const at = parseUtcInstant(new Date(spendInstantFor(fromMs, toMs, nowMs)).toISOString());
    const month = at === null ? '' : utcMonth(at);
    const day = at === null ? '' : utcDay(at);

    if (spend === undefined || at === null) {
      return unavailableSpend(month, day);
    }

    try {
      const summary = await spend.usage({ environment: options.environment, month, day });
      const calls = Object.values(summary.callsTodayByInstall ?? {});
      return {
        available: true,
        month,
        day,
        monthToDateUsd: summary.monthToDateUsd,
        reservedUsd: summary.reservedUsd,
        budgetUsd: summary.budgetUsd,
        // Projected, not forwarded: installation ids stay on the admin page.
        callsToday: calls.reduce((sum, count) => sum + (Number.isFinite(count) ? count : 0), 0),
        installations: calls.length,
        rateSource: summary.rateSource,
      };
    } catch {
      logger?.warn('dashboard.spendUnavailable', { month, day });
      return unavailableSpend(month, day);
    }
  };

  /**
   * Gate failures for the project and window, counted only from Work_Items the viewer can read
   * (Req 24.14).
   *
   * Fail-safe in both directions. Anything that stops the count being trustworthy — no gate log,
   * no permission reader, an unreadable log — reports `available: false`, never 0 and never an
   * unfiltered number. Anything that stops one Work_Item being confirmed readable — a denial, a
   * failed or rejected check, a spent deadline, or the per-request check cap — leaves that
   * failure out of `count` and into `withheldFailures`. "Could not tell" is not "may read".
   */
  const gateFailuresView = async (
    projectKey: string,
    window: ResolvedWindow,
  ): Promise<GateFailuresView> => {
    const unavailable: GateFailuresView = {
      available: false,
      count: 0,
      withheldFailures: 0,
      complete: false,
    };
    if (gateLog === undefined || permissions === undefined) {
      return unavailable;
    }

    let failures: readonly { workItemKey: string }[];
    try {
      failures = await gateLog.countFailures(projectKey, window.fromInstant, window.toInstant);
    } catch {
      logger?.warn('dashboard.gateLogUnavailable', { projectKey });
      return unavailable;
    }
    if (!Array.isArray(failures)) {
      logger?.warn('dashboard.gateLogUnavailable', { projectKey });
      return unavailable;
    }

    const keyOf = (workItemKey: unknown): string => text(workItemKey).toUpperCase();

    // One browse check per distinct Work_Item, up to the cap; the rest stay unconfirmed.
    const distinct: string[] = [];
    const seen = new Set<string>();
    for (const failure of failures) {
      const key = keyOf(failure?.workItemKey);
      if (key !== '' && !seen.has(key)) {
        seen.add(key);
        distinct.push(key);
      }
    }
    const toCheck = distinct.slice(0, maxGateWorkItemChecks);

    const deadline: Deadline = createDeadline(clock(), gatePermissionBudgetMs, clock);
    const readable = new Set<string>();
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < toCheck.length) {
        const key = toCheck[cursor] as string;
        cursor += 1;
        try {
          const answer = await permissions.canBrowse(key, deadline);
          if (answer?.ok === true && answer.data === true) {
            readable.add(key);
          }
        } catch {
          // A reader that throws has not said yes.
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(GATE_CHECK_CONCURRENCY, toCheck.length) }, worker),
    );

    let count = 0;
    for (const failure of failures) {
      if (readable.has(keyOf(failure?.workItemKey))) count += 1;
    }
    const withheldFailures = failures.length - count;

    if (withheldFailures > 0) {
      logger?.warn('dashboard.gateFailuresWithheld', { projectKey, withheldFailures });
    }

    return { available: true, count, withheldFailures, complete: withheldFailures === 0 };
  };

  const approvalRequests = options.approvalRequests;
  const maxApprovalTimingReads = Math.max(
    0,
    Math.trunc(options.maxApprovalTimingReads ?? DEFAULT_MAX_APPROVAL_TIMING_READS),
  );

  /**
   * Creation instants of the Approval_Requests behind the readable approvals (Req 26.1).
   *
   * Ids come only from readable `APPROVED` outcome records, so a request the viewer cannot see
   * the record of is never read. A request that is missing, unreadable, or past the read cap is
   * simply not timed: `rapidApprovals` then falls back to the flagged-Verdict pairing, which can
   * only lengthen the measured delay, so a failed read never manufactures a rapid approval.
   */
  const approvalTimings = async (
    records: readonly DecisionRecord[],
    nowIso: string,
  ): Promise<{ timings: ApprovalRequestTiming[]; view: ApprovalTimingsView }> => {
    const ids = new Set<string>();
    for (const record of records) {
      if (record.kind === 'APPROVAL_OUTCOME' && record.approval?.outcome === 'APPROVED') {
        const id = requestIdOf(record.id);
        if (id !== null) ids.add(id);
      }
    }
    const requested = [...ids].sort();
    const timings: ApprovalRequestTiming[] = [];

    if (approvalRequests !== undefined) {
      const toRead = requested.slice(0, maxApprovalTimingReads);
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < toRead.length) {
          const id = toRead[cursor] as string;
          cursor += 1;
          try {
            const request = await approvalRequests.get(id, { now: nowIso });
            if (request !== null && typeof request.createdAt === 'string') {
              timings.push({ id, createdAt: request.createdAt });
            }
          } catch {
            logger?.warn('dashboard.approvalTimingUnavailable');
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(APPROVAL_READ_CONCURRENCY, toRead.length) }, worker),
      );
    }

    return {
      timings,
      view: {
        available: approvalRequests !== undefined,
        requested: requested.length,
        loaded: timings.length,
      },
    };
  };

  /**
   * Governance insights over the readable records only (Req 26.1–26.4, 23.4). The pure functions
   * canonicalise their input, so nothing here depends on the order the store returned.
   */
  const insightsView = async (
    records: readonly DecisionRecord[],
    workItemKey: string | null,
    nowIso: string,
  ): Promise<InsightsView> => {
    const { timings, view } = await approvalTimings(records, nowIso);

    let trend: DriftTrendView | null = null;
    if (workItemKey !== null) {
      const full = driftTrend(records, workItemKey);
      const omitted = Math.max(0, full.points.length - MAX_TREND_POINTS);
      trend = {
        workItemKey: full.workItemKey,
        points: omitted === 0 ? full.points : full.points.slice(omitted),
        omittedPoints: omitted,
        unscored: full.unscored,
      };
    }

    return {
      rapidApprovals: rapidApprovals(records, undefined, timings),
      approverConcentration: approverConcentration(records),
      repeatDrifters: repeatDrifters(records),
      approvalTimings: view,
      driftTrend: trend,
    };
  };

  const getMetrics = async (invocation: DashboardInvocation): Promise<MetricsResult> => {
    const accountId = text(invocation?.context?.accountId);
    if (accountId === '') {
      // Fail closed. The audit read runs as the user, so an invocation with no identity could
      // only be answered by guessing whose history to show.
      return error('UNAUTHENTICATED', 'Sign in to Jira to view Intent Drift Guard metrics.');
    }

    const nowMs = parseInstant(now()) ?? Date.now();
    const validated = validateMetricsRequest(invocation?.payload, {
      nowMs,
      defaultWindowDays,
      maxWindowDays,
      defaultScanLimit,
      maxScanLimit,
    });
    if ('ok' in validated) {
      return validated;
    }

    const actor: Actor = { accountId, origin: 'HUMAN_UI' };

    let result: AuditQueryResult;
    try {
      result = await audit.query(
        {
          projectKey: validated.projectKey,
          fromInstant: validated.window.fromInstant,
          toInstant: validated.window.toInstant,
          limit: validated.limit,
        },
        actor,
      );
    } catch {
      logger?.warn('dashboard.auditUnavailable', { projectKey: validated.projectKey });
      return error(
        'AUDIT_UNAVAILABLE',
        'The decision history could not be read. Try again in a moment.',
      );
    }

    // The one arithmetic call: every figure on the page comes out of here (Req 19.1–19.4).
    const metrics = aggregateMetrics(result.records, result.scope);
    const permissions = result.permissions;

    return {
      ok: true,
      projectKey: validated.projectKey,
      window: validated.window,
      metrics,
      coverage: {
        scannedRecords: result.scanned,
        includedRecords: result.records.length,
        complete: permissions.withheldRecords === 0 && permissions.unattributedRecords === 0,
        truncated: result.scanned >= validated.limit,
        permissions,
      },
      spend: await spendView(validated.fromMs, validated.toMs, nowMs),
      gateFailures: await gateFailuresView(validated.projectKey, validated.window),
      insights: await insightsView(result.records, validated.workItemKey, new Date(nowMs).toISOString()),
      integrity: checkIntegrity(metrics),
    };
  };

  return { getMetrics };
};
