/**
 * Reconciling the spend guard's ledger with the Forge developer console (spec task 35.4,
 * Req 6.5, 19.1).
 *
 * The app enforces a $15 monthly budget by *arithmetic it does itself*: `LlmSpendGuard` prices
 * every call from a rate table, reserves the worst case before the call, and commits the actual
 * cost after it. Nothing in that loop is told what Atlassian actually billed. So the budget is
 * only as true as the rate table behind it, and the one way to find out whether it is true is to
 * put the guard's month-to-date figure next to the figure the developer console reports for the
 * same app, the same environment, and the same month.
 *
 * This module is that comparison, and nothing else. It is pure: no network, no file system, no
 * clock. The export text arrives as a string (the CLI reads it from a file or stdin) and the
 * console figure arrives as a number, which is what lets `costCheck.test.ts` state a matching
 * ledger, a diverging one, and a malformed export as data.
 *
 * ## Why the comparison is in micro-dollars
 *
 * `src/core/spend/spendGuard.ts` counts money as integer micro-dollars, deliberately: it makes
 * the budget bound exact rather than true-up-to-floating-point-error, and it stops a repeated
 * reserve/reconcile cycle drifting a bucket upward one epsilon at a time. A check that then
 * compared the result with `Math.abs(a - b) < 0.01` on doubles would be looser than the thing it
 * is checking, and would report a difference of exactly one cent as either inside or outside
 * tolerance depending on which binary fractions the two inputs happened to land on.
 *
 * So both figures are converted with the guard's own conversion — multiply by 1 000 000, round to
 * the nearest integer — and the tolerance is converted the same way. The comparison is then
 * `|guard − console| ≤ tolerance` over integers, which is decidable, and the report prints the
 * micro-dollar integers next to the dollar figures so the margin is readable rather than implied.
 *
 * ## What the check does and does not assert
 *
 * It asserts one thing: `summary.monthToDateUsd` is within the configured tolerance of the console
 * figure. Three further numbers are *reported* beside it rather than folded into the verdict,
 * because each one explains a legitimate difference and none of them is a pass/fail criterion:
 *
 * - **`reservedUsd`** — dollars held by in-flight reservations. A call that was sent but never
 *   reconciled (a killed invocation) is billed by the platform and is not yet in `monthToDateUsd`,
 *   so the console figure can legitimately sit above the guard's committed total by up to this
 *   much. The report says whether the console figure lands inside the
 *   `[monthToDate, monthToDate + reserved]` band.
 * - **`overshootBoundUsd`** — `shards × maxReservationUsd` on the KVS fallback ledger, `0` on SQL.
 *   The admin page shows it because it is the amount by which a *correctly enforced* budget can be
 *   exceeded under a lost compare-and-set update; an operator reconciling a sharded ledger may
 *   need a tolerance at least this wide.
 * - **`rateSource`** — `STATIC` means the comparison is measuring the configured fallback table
 *   rather than live pricing, which is the single most likely cause of a real divergence. A
 *   difference outside tolerance against a `STATIC` table is a stale rate table until proven
 *   otherwise, and the report says so.
 *
 * ## The export is untrusted input
 *
 * It is pasted by a human out of an admin page, so every field is checked before it is read and a
 * missing or non-numeric one is a reported error rather than a `NaN` that silently passes the
 * tolerance test. The field names are the real ones from `SpendUsageView` and `SpendSummary` in
 * `src/surfaces/admin/resolver.ts` and `src/core/types.ts`; a rename there should fail this check
 * loudly rather than be quietly tolerated.
 *
 * `exportUsageJson` answers `AdminResult<UsageExportView>`, which is `{ ok, data: { generatedAt,
 * json } }` with the view itself as a *string* in `json`. All three plausible pastes are accepted
 * — the whole result, the view envelope, or the inner view — and the one that was recognised is
 * named in the report, because "I pasted the wrong thing" and "the numbers disagree" need to be
 * distinguishable.
 */

import type { SpendSummary } from '../src/core/types';

/* -------------------------------------------------------------------------- */
/* Money                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Micro-dollars per dollar. The same unit `src/core/spend/spendGuard.ts` accounts in, so a figure
 * converted here and a figure the guard committed are the same integer.
 */
export const MICROS_PER_USD = 1_000_000;

/**
 * Dollars as integer micro-dollars, or `null` when the value is not a usable amount.
 *
 * `Math.round` rather than a truncation, matching the guard's `toMicros`. The guard returns `0`
 * for anything unusable because it is pricing a call it must not under-reserve; here an unusable
 * figure is a *reporting* error — a field the admin page did not carry, a console figure that was
 * typed wrong — and reading it as zero would let a malformed export pass a tolerance check. So
 * this reports the absence instead, and the caller refuses.
 */
export const toMicros = (usd: unknown): number | null =>
  typeof usd === 'number' && Number.isFinite(usd) && usd >= 0
    ? Math.round(usd * MICROS_PER_USD)
    : null;

/** Integer micro-dollars back to dollars. */
export const fromMicros = (micros: number): number => micros / MICROS_PER_USD;

/**
 * A dollar figure as `$0.001234`, at micro-dollar resolution and never in exponent notation.
 *
 * Six decimal places always, including trailing zeros: the figures being compared differ in the
 * fourth and fifth decimal, and a report that printed `$0.42` would hide the whole difference it
 * exists to show. A negative amount reads `-$0.008700`, with the sign outside the symbol.
 */
export const formatUsd = (usd: number): string => {
  const micros = Number.isFinite(usd) ? Math.round(usd * MICROS_PER_USD) : 0;
  return `${micros < 0 ? '-' : ''}$${(Math.abs(micros) / MICROS_PER_USD).toFixed(6)}`;
};

/* -------------------------------------------------------------------------- */
/* The export                                                                 */
/* -------------------------------------------------------------------------- */

/** Which paste shape was recognised, reported so a wrong paste is distinguishable from a mismatch. */
export const EXPORT_SHAPES = ['ADMIN_RESULT', 'USAGE_EXPORT_VIEW', 'SPEND_USAGE_VIEW'] as const;
export type ExportShape = (typeof EXPORT_SHAPES)[number];

/**
 * The fields of `SpendUsageView` this check reads, with the shape it arrived in.
 *
 * Deliberately a narrowing rather than a re-declaration of `SpendUsageView`: the admin view also
 * carries `warnings`, `day`, and the whole `summary`, and copying that type here would make this
 * module something to keep in step with the surface. What is pinned is the set of field *names*
 * the comparison depends on.
 */
export interface ParsedUsageExport {
  readonly shape: ExportShape;
  /** `generatedAt` from the export envelope, when the paste carried one. */
  readonly generatedAt?: string;
  readonly environment: string;
  /** `YYYY-MM`: the month the ledger was read for, and the month the console figure must be for. */
  readonly month: string;
  /** `YYYY-MM-DD` when the export was for one day's call counts, null for a whole month. */
  readonly day: string | null;
  /** `summary.monthToDateUsd`: committed dollars. The figure under test. */
  readonly monthToDateUsd: number;
  /** `summary.reservedUsd`: dollars held by in-flight reservations right now. */
  readonly reservedUsd: number;
  readonly budgetUsd: number;
  readonly monthlyBudgetUsd: number;
  readonly dailyCallCap: number;
  readonly rateSource: SpendSummary['rateSource'];
  readonly counterStore: string;
  readonly shards: number;
  /** Worst-case price of one reservation, or null when the configured models are unpriced. */
  readonly maxReservationUsd: number | null;
  readonly overshootBoundUsd: number;
  /** Today's call count per installation, as the guard sorted it. */
  readonly callsTodayByInstall: Readonly<Record<string, number>>;
  /** Warning messages the admin page carried, echoed into the report. */
  readonly warnings: readonly string[];
}

export type ParseExportResult =
  | { readonly ok: true; readonly usage: ParsedUsageExport }
  | { readonly ok: false; readonly errors: readonly string[] };

const isObject = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

const MONTH_PATTERN = /^\d{4}-\d{2}$/;

/** A finite, non-negative number from an untrusted field, or null. */
const asAmount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

const asNonBlankString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

/**
 * Unwraps the three accepted pastes down to the `SpendUsageView` object, or reports why it could
 * not.
 *
 * A refusal (`{ ok: false, reason: 'SPEND_UNAVAILABLE' }`) is the one case worth naming
 * specifically: it is not a malformed paste, it is the admin page saying there is no ledger wired
 * to this installation, and the operator needs to hear that rather than "unrecognised shape".
 */
const unwrap = (
  value: unknown,
): | { readonly ok: true; readonly view: Record<string, unknown>; readonly shape: ExportShape; readonly generatedAt?: string }
  | { readonly ok: false; readonly errors: readonly string[] } => {
  if (!isObject(value)) {
    return {
      ok: false,
      errors: ['The export is not a JSON object. Paste the whole answer from exportUsageJson.'],
    };
  }

  // The whole AdminResult. A refusal carries `reason`, which says what to fix.
  if ('ok' in value) {
    if (value['ok'] !== true) {
      const reason = asNonBlankString(value['reason']) ?? 'UNKNOWN';
      const message = asNonBlankString(value['message']);
      return {
        ok: false,
        errors: [
          `The admin page refused the export: ${reason}${message === null ? '' : ` (${message})`}. There is nothing to reconcile until it answers ok.`,
        ],
      };
    }

    const data = value['data'];
    if (!isObject(data)) {
      return { ok: false, errors: ['The export says ok: true but carries no data object.'] };
    }

    const inner = parseJsonField(data['json']);
    if (!inner.ok) return inner;

    const generatedAt = asNonBlankString(data['generatedAt']);
    return {
      ok: true,
      view: inner.view,
      shape: 'ADMIN_RESULT',
      ...(generatedAt === null ? {} : { generatedAt }),
    };
  }

  // The UsageExportView envelope on its own: `{ generatedAt, json }`.
  if ('json' in value) {
    const inner = parseJsonField(value['json']);
    if (!inner.ok) return inner;

    const generatedAt = asNonBlankString(value['generatedAt']);
    return {
      ok: true,
      view: inner.view,
      shape: 'USAGE_EXPORT_VIEW',
      ...(generatedAt === null ? {} : { generatedAt }),
    };
  }

  // The inner SpendUsageView, as `getSpendUsage` returns it in `data`.
  return { ok: true, view: value, shape: 'SPEND_USAGE_VIEW' };
};

/** The `json` field of the export envelope, parsed. It is a string by design, not an object. */
const parseJsonField = (
  field: unknown,
): | { readonly ok: true; readonly view: Record<string, unknown> }
  | { readonly ok: false; readonly errors: readonly string[] } => {
  if (isObject(field)) {
    // Tolerated: someone pretty-printed the envelope and the inner JSON came along as an object.
    return { ok: true, view: field };
  }
  if (typeof field !== 'string') {
    return {
      ok: false,
      errors: ['The export carries no `json` string. exportUsageJson puts the view there.'],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(field);
  } catch {
    // No message from the parse error: it quotes the input, and the input is the thing we are
    // telling the operator is unreadable.
    return { ok: false, errors: ['The export\u2019s `json` field is not valid JSON.'] };
  }

  return isObject(parsed)
    ? { ok: true, view: parsed }
    : { ok: false, errors: ['The export\u2019s `json` field is not a JSON object.'] };
};

const warningMessages = (value: unknown): readonly string[] => {
  if (!Array.isArray(value)) return [];

  return value.flatMap((warning) => {
    if (!isObject(warning)) return [];
    const area = asNonBlankString(warning['area']);
    const message = asNonBlankString(warning['message']);
    if (message === null) return [];
    return [area === null ? message : `${area}: ${message}`];
  });
};

const callCounts = (value: unknown): Readonly<Record<string, number>> => {
  if (!isObject(value)) return Object.freeze({});

  const counts: Record<string, number> = {};
  for (const [installationId, count] of Object.entries(value)) {
    if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
      counts[installationId] = Math.floor(count);
    }
  }
  return Object.freeze(counts);
};

/**
 * Validates and narrows the admin export (Req 9.1, read for 6.5).
 *
 * Every error is collected rather than the first returned: an operator who pasted a truncated
 * export should learn about all of the missing fields in one run, the way `loadSeedCredentials`
 * reports every missing variable at once.
 */
export const parseUsageExport = (text: string): ParseExportResult => {
  if (typeof text !== 'string' || text.trim() === '') {
    return { ok: false, errors: ['The export is empty. Nothing was read.'] };
  }

  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return {
      ok: false,
      errors: [
        'The export is not valid JSON. Save the whole answer from the admin page\u2019s exportUsageJson to a file and pass --export <path>.',
      ],
    };
  }

  const unwrapped = unwrap(document);
  if (!unwrapped.ok) return unwrapped;

  const { view, shape } = unwrapped;
  const errors: string[] = [];

  const summary = view['summary'];
  if (!isObject(summary)) {
    errors.push(
      'The view carries no `summary` object. A SpendUsageView always has one, holding monthToDateUsd, reservedUsd, budgetUsd, callsTodayByInstall, and rateSource.',
    );
  }

  const summaryObject = isObject(summary) ? summary : {};
  const monthToDateUsd = asAmount(summaryObject['monthToDateUsd']);
  if (monthToDateUsd === null) {
    errors.push('`summary.monthToDateUsd` is missing or is not a non-negative number.');
  }

  const month = asNonBlankString(view['month']);
  if (month === null || !MONTH_PATTERN.test(month)) {
    errors.push('`month` is missing or is not formatted YYYY-MM.');
  }

  const environment = asNonBlankString(view['environment']);
  if (environment === null) {
    errors.push('`environment` is missing. The ledger is per environment, so the console figure has to be read for the same one.');
  }

  const rateSource = summaryObject['rateSource'];
  if (rateSource !== 'LIVE' && rateSource !== 'STATIC') {
    errors.push('`summary.rateSource` is missing or is neither LIVE nor STATIC.');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const maxReservation = asAmount(view['maxReservationUsd']);
  const day = asNonBlankString(view['day']);

  return {
    ok: true,
    usage: {
      shape,
      ...(unwrapped.generatedAt === undefined ? {} : { generatedAt: unwrapped.generatedAt }),
      environment: environment as string,
      month: month as string,
      day,
      monthToDateUsd: monthToDateUsd as number,
      // Beyond this point a missing field is reported as zero rather than refused: these are the
      // explanatory numbers, and an export that carried the figure under test is still worth
      // reconciling without them.
      reservedUsd: asAmount(summaryObject['reservedUsd']) ?? asAmount(view['reservedUsd']) ?? 0,
      budgetUsd: asAmount(summaryObject['budgetUsd']) ?? 0,
      monthlyBudgetUsd: asAmount(view['monthlyBudgetUsd']) ?? 0,
      dailyCallCap: asAmount(view['dailyCallCap']) ?? 0,
      rateSource: rateSource as SpendSummary['rateSource'],
      counterStore: asNonBlankString(view['counterStore']) ?? 'UNKNOWN',
      shards: asAmount(view['shards']) ?? 1,
      maxReservationUsd: maxReservation,
      overshootBoundUsd: asAmount(view['overshootBoundUsd']) ?? 0,
      callsTodayByInstall: callCounts(summaryObject['callsTodayByInstall']),
      warnings: warningMessages(view['warnings']),
    },
  };
};

/* -------------------------------------------------------------------------- */
/* Reconciliation                                                             */
/* -------------------------------------------------------------------------- */

/**
 * The default tolerance: five cents.
 *
 * Wide enough to absorb the console's own rounding and a handful of unreconciled worst cases
 * ($0.0035 each at the default token caps and static Haiku rates), narrow enough that a stale rate
 * table — which mis-prices *every* call, not a few — shows up as a failure. It is a default, not a
 * rule: `--tolerance-usd` overrides it, and the report always prints which figure was used.
 */
export const DEFAULT_TOLERANCE_USD = 0.05;

/** The reconciliation, in both dollars and the integers it was actually decided on. */
export interface SpendReconciliation {
  readonly guardUsd: number;
  readonly guardMicros: number;
  readonly consoleUsd: number;
  readonly consoleMicros: number;
  readonly toleranceUsd: number;
  readonly toleranceMicros: number;
  /** `guard − console`, so a negative number means the guard is under-counting. */
  readonly differenceMicros: number;
  readonly differenceUsd: number;
  readonly absoluteDifferenceMicros: number;
  /** The verdict: `|guard − console| ≤ tolerance`, decided on integers. */
  readonly within: boolean;
  /** Committed plus in-flight: the upper end of what the console may legitimately have billed. */
  readonly committedWithReservedUsd: number;
  /** True when the console figure sits inside `[monthToDate, monthToDate + reserved]`. */
  readonly consoleInsideReservationBand: boolean;
}

/**
 * Compares the guard's month-to-date figure with the console's, in micro-dollars (Req 6.5, 19.1).
 *
 * Pure integer arithmetic on both sides of the comparison, for the reason in the module note: the
 * budget this is checking is itself enforced on integers, and a float comparison would be the
 * loosest link in the chain.
 */
export const reconcileSpend = (input: {
  readonly usage: ParsedUsageExport;
  readonly consoleUsd: number;
  readonly toleranceUsd?: number;
}): SpendReconciliation => {
  const toleranceUsd = asAmount(input.toleranceUsd) ?? DEFAULT_TOLERANCE_USD;
  const guardMicros = toMicros(input.usage.monthToDateUsd) ?? 0;
  const consoleMicros = toMicros(input.consoleUsd) ?? 0;
  const toleranceMicros = toMicros(toleranceUsd) ?? 0;
  const reservedMicros = toMicros(input.usage.reservedUsd) ?? 0;
  const differenceMicros = guardMicros - consoleMicros;

  return {
    guardUsd: fromMicros(guardMicros),
    guardMicros,
    consoleUsd: fromMicros(consoleMicros),
    consoleMicros,
    toleranceUsd: fromMicros(toleranceMicros),
    toleranceMicros,
    differenceMicros,
    differenceUsd: fromMicros(differenceMicros),
    absoluteDifferenceMicros: Math.abs(differenceMicros),
    within: Math.abs(differenceMicros) <= toleranceMicros,
    committedWithReservedUsd: fromMicros(guardMicros + reservedMicros),
    consoleInsideReservationBand:
      consoleMicros >= guardMicros && consoleMicros <= guardMicros + reservedMicros,
  };
};

/* -------------------------------------------------------------------------- */
/* The report                                                                 */
/* -------------------------------------------------------------------------- */

export const COST_CHECK_IDS = ['EXPORT', 'MONTH_TO_DATE', 'BUDGET_EXHAUSTED_PATH'] as const;
export type CostCheckId = (typeof COST_CHECK_IDS)[number];

/** `WARN` and `SKIP` never fail the run; only `FAIL` does. */
export const COST_CHECK_STATUSES = ['PASS', 'FAIL', 'WARN', 'SKIP'] as const;
export type CostCheckStatus = (typeof COST_CHECK_STATUSES)[number];

export interface CostCheckResult {
  readonly id: CostCheckId;
  readonly title: string;
  /** Requirement ids this check stands for, for the report line. */
  readonly requirement: string;
  readonly status: CostCheckStatus;
  readonly lines: readonly string[];
}

export interface CostCheckReport {
  readonly checks: readonly CostCheckResult[];
  /** True when no check failed. Drives the exit code. */
  readonly ok: boolean;
}

/**
 * One scoring run of the offline half of the check, as `scripts/costCheckDemoPath.ts` reports it.
 *
 * A structural minimum rather than an import of that module's own richer type, so the report
 * stays free of the scoring stack and a test can hand it a literal.
 */
export interface BudgetExhaustedRun {
  /** The Criteria_Coverage component's reason codes, in emission order. */
  readonly reasonCodes: readonly string[];
  readonly coverageProvider: string;
  /** The component's own `reason`, which is how the primary failure reaches the Verdict. */
  readonly componentReason?: string;
  /** How many times the provider behind the spend gate was reached. */
  readonly providerCalls: number;
  /** Committed plus outstanding dollars in the month bucket after the run. */
  readonly committedUsd: number;
}

/** The capped run, its control, and the verdict on the pair. */
export interface BudgetExhaustedOutcome {
  readonly capped: BudgetExhaustedRun;
  readonly uncapped: BudgetExhaustedRun;
  /** Both required codes present on the capped run, and absent from the uncapped control. */
  readonly ok: boolean;
  readonly missingReasonCodes: readonly string[];
  readonly dailyCallCap: number;
}

const exportCheck = (usage: ParsedUsageExport): CostCheckResult => {
  const lines = [
    `Recognised the paste as ${usage.shape}.`,
    `Ledger: environment ${usage.environment}, month ${usage.month}${usage.day === null ? ' (whole month)' : `, day ${usage.day}`}.`,
    `Caps in force: ${formatUsd(usage.monthlyBudgetUsd)} per month, ${usage.dailyCallCap} calls per installation per day.`,
    `Counter store ${usage.counterStore} over ${usage.shards} shard(s); overshoot bound ${formatUsd(usage.overshootBoundUsd)}; worst case per reservation ${usage.maxReservationUsd === null ? 'unpriced' : formatUsd(usage.maxReservationUsd)}.`,
    `Rates were ${usage.rateSource}.`,
  ];

  if (usage.generatedAt !== undefined) {
    lines.push(`Exported at ${usage.generatedAt}.`);
  }

  const callLines = Object.entries(usage.callsTodayByInstall);
  lines.push(
    callLines.length === 0
      ? 'No per-installation call counts in the export.'
      : `Calls today: ${callLines.map(([installationId, count]) => `${installationId} ${count}`).join(', ')}.`,
  );

  for (const warning of usage.warnings) {
    lines.push(`Admin page warning — ${warning}`);
  }

  // `STATIC` is not a fault, and the budget is still enforced; it does change what a divergence
  // means, so it is a warning rather than a line in a passing check.
  return {
    id: 'EXPORT',
    title: 'The admin export was read',
    requirement: 'Req 9.1',
    status: usage.rateSource === 'STATIC' || usage.warnings.length > 0 ? 'WARN' : 'PASS',
    lines,
  };
};

const monthToDateCheck = (
  usage: ParsedUsageExport,
  reconciliation: SpendReconciliation,
): CostCheckResult => {
  const lines = [
    `Guard month-to-date: ${formatUsd(reconciliation.guardUsd)} (${reconciliation.guardMicros} micro-dollars).`,
    `Developer console:   ${formatUsd(reconciliation.consoleUsd)} (${reconciliation.consoleMicros} micro-dollars).`,
    `Difference:          ${formatUsd(reconciliation.differenceUsd)} (${reconciliation.differenceMicros} micro-dollars), tolerance ${formatUsd(reconciliation.toleranceUsd)} (${reconciliation.toleranceMicros} micro-dollars).`,
    `Compared as integers, in the micro-dollars the guard itself accounts in.`,
  ];

  if (reconciliation.consoleMicros === 0) {
    lines.push(
      'The console figure given is $0. If the console really reports nothing for this month, a non-zero guard figure means the guard priced calls Atlassian did not bill.',
    );
  }

  if (reconciliation.toleranceMicros < (toMicros(usage.overshootBoundUsd) ?? 0)) {
    lines.push(
      `The tolerance is narrower than this ledger's own overshoot bound (${formatUsd(usage.overshootBoundUsd)}): on a ${usage.counterStore} store a correctly enforced budget can differ by that much.`,
    );
  }

  if (reconciliation.within) {
    lines.push(
      reconciliation.consoleInsideReservationBand
        ? `The console figure sits inside the reservation band [${formatUsd(reconciliation.guardUsd)}, ${formatUsd(reconciliation.committedWithReservedUsd)}], which is where an unreconciled in-flight call puts it.`
        : 'Within tolerance.',
    );
    return {
      id: 'MONTH_TO_DATE',
      title: 'Guard month-to-date spend matches the developer console',
      requirement: 'Req 6.5, 19.1',
      status: 'PASS',
      lines,
    };
  }

  lines.push(
    reconciliation.differenceMicros > 0
      ? 'The guard counted more than the console billed: the rate table over-prices, or reservations were committed for calls that were never sent.'
      : 'The guard counted less than the console billed: the rate table under-prices, which means the enforced budget is lower than the real spend it is supposed to bound.',
  );
  if (usage.rateSource === 'STATIC') {
    lines.push(
      'Rates were STATIC, so `llmStaticRates` is the first thing to check against the console\u2019s current credit prices.',
    );
  }

  return {
    id: 'MONTH_TO_DATE',
    title: 'Guard month-to-date spend matches the developer console',
    requirement: 'Req 6.5, 19.1',
    status: 'FAIL',
    lines,
  };
};

const budgetExhaustedCheck = (outcome: BudgetExhaustedOutcome): CostCheckResult => {
  const lines = [
    `With llmDailyCallCapPerInstall = ${outcome.dailyCallCap}: coverage provider ${outcome.capped.coverageProvider}, reason codes [${outcome.capped.reasonCodes.join(', ')}], component reason ${outcome.capped.componentReason ?? 'none'}.`,
    `The provider was called ${outcome.capped.providerCalls} time(s) and ${formatUsd(outcome.capped.committedUsd)} was committed to the ledger.`,
    `Control run with the default cap: coverage provider ${outcome.uncapped.coverageProvider}, reason codes [${outcome.uncapped.reasonCodes.join(', ') || 'none'}], ${outcome.uncapped.providerCalls} provider call(s), ${formatUsd(outcome.uncapped.committedUsd)} committed.`,
  ];

  if (outcome.ok) {
    lines.push(
      'The cap is what denied the call: the same run with the default cap reaches the provider and spends, and the capped run reaches neither.',
    );
    return {
      id: 'BUDGET_EXHAUSTED_PATH',
      title: 'The budget-exhausted demo path degrades rather than loosens',
      requirement: 'Req 6.5',
      status: 'PASS',
      lines,
    };
  }

  lines.push(
    outcome.missingReasonCodes.length > 0
      ? `Missing from the capped run: ${outcome.missingReasonCodes.join(', ')}.`
      : 'The control run with the default cap carried a cap reason code it should not have, so the capped run proves nothing.',
  );

  return {
    id: 'BUDGET_EXHAUSTED_PATH',
    title: 'The budget-exhausted demo path degrades rather than loosens',
    requirement: 'Req 6.5',
    status: 'FAIL',
    lines,
  };
};

/** The reconciliation half was not run: `--offline-only`, which needs no site and no figure. */
const skippedReconciliation = (): readonly CostCheckResult[] => [
  {
    id: 'EXPORT',
    title: 'The admin export was read',
    requirement: 'Req 9.1',
    status: 'SKIP',
    lines: ['Not asked for: --offline-only runs the offline half alone.'],
  },
  {
    id: 'MONTH_TO_DATE',
    title: 'Guard month-to-date spend matches the developer console',
    requirement: 'Req 6.5, 19.1',
    status: 'SKIP',
    lines: [
      'Not run. This half needs a deployed app, a demo session that spent something, and the Forge LLM usage figure from the developer console.',
    ],
  },
];

/**
 * Assembles the report (spec task 35.4).
 *
 * The two nullable inputs mean different things, and the statuses say which:
 *
 * - `usage`/`reconciliation` null — the reconciliation half was **not asked for**. That half needs
 *   a live site and a human reading a console page, so `SKIP` is the honest status and the run can
 *   still pass.
 * - `demoPath` null — the offline harness **failed to run**. It needs no site, so that is a defect
 *   and a `FAIL`, not a gap.
 */
export const buildCostCheckReport = (input: {
  readonly usage: ParsedUsageExport | null;
  readonly reconciliation: SpendReconciliation | null;
  readonly demoPath: BudgetExhaustedOutcome | null;
}): CostCheckReport => {
  const reconciliationChecks =
    input.usage === null || input.reconciliation === null
      ? skippedReconciliation()
      : [exportCheck(input.usage), monthToDateCheck(input.usage, input.reconciliation)];

  const checks: CostCheckResult[] = [
    ...reconciliationChecks,
    input.demoPath === null
      ? {
          id: 'BUDGET_EXHAUSTED_PATH',
          title: 'The budget-exhausted demo path degrades rather than loosens',
          requirement: 'Req 6.5',
          status: 'FAIL',
          lines: [
            'The offline harness did not run. It needs no site, so this is a defect, not a gap.',
          ],
        }
      : budgetExhaustedCheck(input.demoPath),
  ];

  return { checks, ok: !checks.some((check) => check.status === 'FAIL') };
};
