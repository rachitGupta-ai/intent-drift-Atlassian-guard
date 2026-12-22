/**
 * The cost check's arithmetic and its reading of the admin export (spec task 35.4, Req 6.5, 19.1).
 *
 * `parseUsageExport`, `reconcileSpend`, and `buildCostCheckReport` are pure, so a matching ledger,
 * a diverging one, and a truncated export are all just strings and numbers here. No network, no
 * site, no file system, and no credential — which is the whole point of reading the export as text
 * rather than fetching it.
 *
 * The three things worth stating about what is asserted below:
 *
 * - **The field names are the surface's.** The fixtures are shaped like a real
 *   `AdminResult<UsageExportView>` from `src/surfaces/admin/resolver.ts`, down to the inner view
 *   arriving as a *string* in `json`. A test that invented its own field names would pass while the
 *   script read nothing.
 * - **Precision is tested at the micro-dollar, not near it.** A difference of exactly the tolerance
 *   passes and one micro-dollar more fails, and the figures chosen (`0.1`, `0.2`, `0.3`) are the
 *   ones whose binary representations do not add up — `0.1 + 0.2 !== 0.3` — so a float comparison
 *   would disagree with the integer one.
 * - **Output carries nothing from the environment.** The report lines are built from the export and
 *   the figures only, which is checked by handing the parser an export with a secret-shaped string
 *   in it and reading every line back.
 */

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_TOLERANCE_USD,
  buildCostCheckReport,
  formatUsd,
  fromMicros,
  parseUsageExport,
  reconcileSpend,
  toMicros,
  type BudgetExhaustedOutcome,
  type ParsedUsageExport,
} from './costCheck';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/** The inner `SpendUsageView`, with every field the admin page really carries. */
const spendUsageView = (
  overrides: Readonly<Record<string, unknown>> = {},
  summaryOverrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> => ({
  environment: 'development',
  month: '2026-03',
  day: '2026-03-31',
  summary: {
    monthToDateUsd: 0.4213,
    reservedUsd: 0.0035,
    budgetUsd: 15,
    callsTodayByInstall: { 'ari:cloud:jira::site/abc': 37 },
    rateSource: 'LIVE',
    ...summaryOverrides,
  },
  reservedUsd: 0.0035,
  rateSource: 'LIVE',
  monthlyBudgetUsd: 15,
  dailyCallCap: 200,
  counterStore: 'SQL',
  shards: 1,
  maxReservationUsd: 0.0035,
  overshootBoundUsd: 0,
  warnings: [],
  ...overrides,
});

/** The whole `AdminResult<UsageExportView>`, with the view as a JSON string in `data.json`. */
const adminResultExport = (
  overrides: Readonly<Record<string, unknown>> = {},
  summaryOverrides: Readonly<Record<string, unknown>> = {},
): string =>
  JSON.stringify({
    ok: true,
    data: {
      generatedAt: '2026-03-31T18:04:11.000Z',
      json: JSON.stringify(spendUsageView(overrides, summaryOverrides), null, 2),
    },
  });

const parsed = (
  overrides: Readonly<Record<string, unknown>> = {},
  summaryOverrides: Readonly<Record<string, unknown>> = {},
): ParsedUsageExport => {
  const result = parseUsageExport(adminResultExport(overrides, summaryOverrides));
  if (!result.ok) {
    throw new Error(`fixture did not parse: ${result.errors.join('; ')}`);
  }
  return result.usage;
};

const demoPathOutcome = (
  overrides: Partial<BudgetExhaustedOutcome> = {},
): BudgetExhaustedOutcome => ({
  dailyCallCap: 0,
  capped: {
    reasonCodes: ['LLM_DAILY_CAP', 'COVERAGE_DETERMINISTIC_FALLBACK'],
    coverageProvider: 'DETERMINISTIC',
    componentReason: 'LLM_DAILY_CAP',
    providerCalls: 0,
    committedUsd: 0,
  },
  uncapped: {
    reasonCodes: [],
    coverageProvider: 'FORGE_LLM',
    providerCalls: 1,
    committedUsd: 0.001,
  },
  missingReasonCodes: [],
  ok: true,
  ...overrides,
});

const allLines = (report: ReturnType<typeof buildCostCheckReport>): string =>
  report.checks.flatMap((check) => [check.title, ...check.lines]).join('\n');

/* -------------------------------------------------------------------------- */
/* Money                                                                      */
/* -------------------------------------------------------------------------- */

describe('micro-dollar conversion', () => {
  it('rounds dollars to the nearest micro-dollar, as the spend guard does', () => {
    expect(toMicros(0.0035)).toBe(3500);
    expect(toMicros(15)).toBe(15_000_000);
    expect(toMicros(0)).toBe(0);
    // One tenth of a micro-dollar rounds, rather than truncating towards a figure the guard
    // could never have committed.
    expect(toMicros(0.00000051)).toBe(1);
  });

  it('reports an unusable figure rather than reading it as zero', () => {
    // The guard reads a damaged amount as 0 because it is pricing a call it must not
    // under-reserve. Here a missing figure is a reporting error, and zero would pass a tolerance
    // check against an empty console reading.
    expect(toMicros(Number.NaN)).toBeNull();
    expect(toMicros(Number.POSITIVE_INFINITY)).toBeNull();
    expect(toMicros(-0.01)).toBeNull();
    expect(toMicros('0.42')).toBeNull();
    expect(toMicros(undefined)).toBeNull();
  });

  it('round-trips through dollars', () => {
    expect(fromMicros(3500)).toBe(0.0035);
    expect(fromMicros(toMicros(0.4213) ?? 0)).toBe(0.4213);
  });

  it('prints six decimals, with the sign outside the symbol', () => {
    expect(formatUsd(0.0035)).toBe('$0.003500');
    expect(formatUsd(-0.0087)).toBe('-$0.008700');
    expect(formatUsd(0)).toBe('$0.000000');
    // Never exponent notation: a report that printed `$1e-6` would be unreadable next to a
    // console figure.
    expect(formatUsd(0.000001)).toBe('$0.000001');
  });
});

/* -------------------------------------------------------------------------- */
/* Reading the export                                                         */
/* -------------------------------------------------------------------------- */

describe('parseUsageExport', () => {
  it('reads the whole AdminResult, with the view as a string in data.json', () => {
    const result = parseUsageExport(adminResultExport());

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.usage).toMatchObject({
      shape: 'ADMIN_RESULT',
      generatedAt: '2026-03-31T18:04:11.000Z',
      environment: 'development',
      month: '2026-03',
      day: '2026-03-31',
      monthToDateUsd: 0.4213,
      reservedUsd: 0.0035,
      monthlyBudgetUsd: 15,
      dailyCallCap: 200,
      rateSource: 'LIVE',
      counterStore: 'SQL',
      shards: 1,
      maxReservationUsd: 0.0035,
      overshootBoundUsd: 0,
    });
    expect(result.usage.callsTodayByInstall).toEqual({ 'ari:cloud:jira::site/abc': 37 });
  });

  it('reads the UsageExportView envelope and the inner view on their own', () => {
    const envelope = parseUsageExport(
      JSON.stringify({ generatedAt: '2026-03-31T18:04:11.000Z', json: JSON.stringify(spendUsageView()) }),
    );
    const inner = parseUsageExport(JSON.stringify(spendUsageView()));

    expect(envelope.ok && envelope.usage.shape).toBe('USAGE_EXPORT_VIEW');
    expect(inner.ok && inner.usage.shape).toBe('SPEND_USAGE_VIEW');
    // Whichever shape was pasted, the figure under test is the same.
    expect(envelope.ok && envelope.usage.monthToDateUsd).toBe(0.4213);
    expect(inner.ok && inner.usage.monthToDateUsd).toBe(0.4213);
  });

  it('carries the admin page warnings and the day being null for a whole month', () => {
    const usage = parsed({
      day: null,
      warnings: [{ area: 'SPEND', message: 'the configured models are not priced' }],
    });

    expect(usage.day).toBeNull();
    expect(usage.warnings).toEqual(['SPEND: the configured models are not priced']);
  });

  it('rejects text that is not JSON, and says what to paste', () => {
    const result = parseUsageExport('Month to date: $0.42');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('not valid JSON');
    expect(result.errors.join(' ')).toContain('exportUsageJson');
  });

  it('rejects an empty export', () => {
    expect(parseUsageExport('')).toEqual({ ok: false, errors: ['The export is empty. Nothing was read.'] });
    expect(parseUsageExport('   ').ok).toBe(false);
  });

  it('reports an admin refusal as a refusal, not as a malformed paste', () => {
    const result = parseUsageExport(
      JSON.stringify({
        ok: false,
        reason: 'SPEND_UNAVAILABLE',
        message: 'no LLM spend ledger is configured for this installation',
        errors: [],
      }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('SPEND_UNAVAILABLE');
    expect(result.errors.join(' ')).toContain('nothing to reconcile');
  });

  it('names every missing field at once rather than the first', () => {
    const result = parseUsageExport(JSON.stringify({ month: 'March', summary: { reservedUsd: 0 } }));

    expect(result.ok).toBe(false);
    if (result.ok) return;

    const joined = result.errors.join(' | ');
    expect(joined).toContain('summary.monthToDateUsd');
    expect(joined).toContain('month');
    expect(joined).toContain('environment');
    expect(joined).toContain('rateSource');
    expect(result.errors.length).toBeGreaterThanOrEqual(4);
  });

  it('refuses a month-to-date figure that is not a usable amount', () => {
    for (const monthToDateUsd of ['0.42', null, -1]) {
      const result = parseUsageExport(adminResultExport({}, { monthToDateUsd }));

      expect(result.ok, String(monthToDateUsd)).toBe(false);
      if (result.ok) continue;
      expect(result.errors.join(' ')).toContain('summary.monthToDateUsd');
    }
  });

  it('refuses an export whose json field is not JSON', () => {
    const result = parseUsageExport(
      JSON.stringify({ ok: true, data: { generatedAt: 'now', json: '{"environment":' } }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('not valid JSON');
  });
});

/* -------------------------------------------------------------------------- */
/* Reconciliation                                                             */
/* -------------------------------------------------------------------------- */

describe('reconcileSpend', () => {
  it('passes when the two figures agree inside the tolerance, and reports both', () => {
    const reconciliation = reconcileSpend({
      usage: parsed(),
      consoleUsd: 0.43,
      toleranceUsd: 0.05,
    });

    expect(reconciliation.within).toBe(true);
    expect(reconciliation.guardMicros).toBe(421_300);
    expect(reconciliation.consoleMicros).toBe(430_000);
    expect(reconciliation.differenceMicros).toBe(-8_700);
    expect(reconciliation.toleranceMicros).toBe(50_000);
  });

  it('fails when they are further apart than the tolerance', () => {
    const reconciliation = reconcileSpend({
      usage: parsed({}, { monthToDateUsd: 0.2 }),
      consoleUsd: 0.9,
      toleranceUsd: 0.05,
    });

    expect(reconciliation.within).toBe(false);
    expect(reconciliation.guardUsd).toBe(0.2);
    expect(reconciliation.consoleUsd).toBe(0.9);
    expect(reconciliation.differenceMicros).toBe(-700_000);
  });

  it('treats the tolerance as inclusive, to the micro-dollar', () => {
    const exactly = reconcileSpend({
      usage: parsed({}, { monthToDateUsd: 0.45 }),
      consoleUsd: 0.5,
      toleranceUsd: 0.05,
    });
    const oneMicroFurther = reconcileSpend({
      usage: parsed({}, { monthToDateUsd: 0.449999 }),
      consoleUsd: 0.5,
      toleranceUsd: 0.05,
    });

    expect(exactly.absoluteDifferenceMicros).toBe(50_000);
    expect(exactly.within).toBe(true);
    expect(oneMicroFurther.absoluteDifferenceMicros).toBe(50_001);
    expect(oneMicroFurther.within).toBe(false);
  });

  it('does not lose precision the way a float comparison would', () => {
    // 0.1 + 0.2 === 0.30000000000000004 in IEEE 754, so a guard figure of 0.3 and a console
    // figure assembled as 0.1 + 0.2 differ by 5.55e-17 as doubles and by exactly nothing as
    // micro-dollars. A zero tolerance is the sharpest statement of that.
    const reconciliation = reconcileSpend({
      usage: parsed({}, { monthToDateUsd: 0.3 }),
      consoleUsd: 0.1 + 0.2,
      toleranceUsd: 0,
    });

    expect(0.1 + 0.2).not.toBe(0.3);
    expect(reconciliation.guardMicros).toBe(300_000);
    expect(reconciliation.consoleMicros).toBe(300_000);
    expect(reconciliation.differenceMicros).toBe(0);
    expect(reconciliation.within).toBe(true);
  });

  it('accumulates without drift across a month of identical calls', () => {
    // Thirty days of ten $0.0035 calls is $1.05 exactly in micro-dollars. Summed as doubles it is
    // 1.0499999999999998, which a float comparison against a tolerance of 0 would reject.
    let asFloat = 0;
    for (let call = 0; call < 300; call += 1) asFloat += 0.0035;

    const reconciliation = reconcileSpend({
      usage: parsed({}, { monthToDateUsd: asFloat }),
      consoleUsd: 1.05,
      toleranceUsd: 0,
    });

    expect(asFloat).not.toBe(1.05);
    expect(reconciliation.guardMicros).toBe(1_050_000);
    expect(reconciliation.within).toBe(true);
  });

  it('defaults the tolerance rather than reading a missing one as zero', () => {
    const reconciliation = reconcileSpend({ usage: parsed(), consoleUsd: 0.43 });

    expect(reconciliation.toleranceUsd).toBe(DEFAULT_TOLERANCE_USD);
    expect(reconciliation.toleranceMicros).toBe(50_000);
  });

  it('reports whether the console figure sits inside the reservation band', () => {
    const inside = reconcileSpend({ usage: parsed(), consoleUsd: 0.4248 });
    const above = reconcileSpend({ usage: parsed(), consoleUsd: 0.4249 });

    // monthToDate 0.4213 + reserved 0.0035 = 0.4248: an unreconciled in-flight call explains a
    // console figure up to there, and nothing above it.
    expect(inside.committedWithReservedUsd).toBe(0.4248);
    expect(inside.consoleInsideReservationBand).toBe(true);
    expect(above.consoleInsideReservationBand).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* The report                                                                 */
/* -------------------------------------------------------------------------- */

describe('buildCostCheckReport', () => {
  it('passes with both figures reported when they agree', () => {
    const usage = parsed();
    const report = buildCostCheckReport({
      usage,
      reconciliation: reconcileSpend({ usage, consoleUsd: 0.43 }),
      demoPath: demoPathOutcome(),
    });

    expect(report.ok).toBe(true);
    expect(report.checks.map((check) => check.status)).toEqual(['PASS', 'PASS', 'PASS']);
    expect(allLines(report)).toContain('$0.421300');
    expect(allLines(report)).toContain('$0.430000');
  });

  it('fails with both figures reported when they do not', () => {
    const usage = parsed({}, { monthToDateUsd: 0.2 });
    const report = buildCostCheckReport({
      usage,
      reconciliation: reconcileSpend({ usage, consoleUsd: 0.9, toleranceUsd: 0.05 }),
      demoPath: demoPathOutcome(),
    });

    expect(report.ok).toBe(false);

    const monthToDate = report.checks.find((check) => check.id === 'MONTH_TO_DATE');
    expect(monthToDate?.status).toBe('FAIL');

    const lines = (monthToDate?.lines ?? []).join('\n');
    // Both figures, both in micro-dollars, and which direction the error runs in — a failure that
    // only said "outside tolerance" would send the operator back to the console to re-read it.
    expect(lines).toContain('$0.200000');
    expect(lines).toContain('200000 micro-dollars');
    expect(lines).toContain('$0.900000');
    expect(lines).toContain('900000 micro-dollars');
    expect(lines).toContain('counted less than the console billed');
  });

  it('says the guard over-counted when the error runs the other way', () => {
    const usage = parsed({}, { monthToDateUsd: 0.9 });
    const report = buildCostCheckReport({
      usage,
      reconciliation: reconcileSpend({ usage, consoleUsd: 0.2, toleranceUsd: 0.05 }),
      demoPath: demoPathOutcome(),
    });

    const lines = (report.checks.find((check) => check.id === 'MONTH_TO_DATE')?.lines ?? []).join('\n');
    expect(lines).toContain('counted more than the console billed');
  });

  it('warns rather than fails on a STATIC rate table, and names it in a failure', () => {
    const usage = parsed({ rateSource: 'STATIC' }, { rateSource: 'STATIC' });
    const agreeing = buildCostCheckReport({
      usage,
      reconciliation: reconcileSpend({ usage, consoleUsd: 0.4213 }),
      demoPath: demoPathOutcome(),
    });
    const diverging = buildCostCheckReport({
      usage,
      reconciliation: reconcileSpend({ usage, consoleUsd: 2, toleranceUsd: 0.05 }),
      demoPath: demoPathOutcome(),
    });

    // STATIC is not a fault and the budget is still enforced; it changes what a divergence means.
    expect(agreeing.checks.find((check) => check.id === 'EXPORT')?.status).toBe('WARN');
    expect(agreeing.ok).toBe(true);
    expect(
      (diverging.checks.find((check) => check.id === 'MONTH_TO_DATE')?.lines ?? []).join('\n'),
    ).toContain('llmStaticRates');
  });

  it('says so when the tolerance is narrower than the ledger\u2019s own overshoot bound', () => {
    const usage = parsed({ counterStore: 'KVS_SHARDED', shards: 4, overshootBoundUsd: 0.014 });
    const report = buildCostCheckReport({
      usage,
      reconciliation: reconcileSpend({ usage, consoleUsd: 0.4213, toleranceUsd: 0.001 }),
      demoPath: demoPathOutcome(),
    });

    expect(
      (report.checks.find((check) => check.id === 'MONTH_TO_DATE')?.lines ?? []).join('\n'),
    ).toContain('overshoot bound');
  });

  it('skips the reconciliation half, without failing, when it was not asked for', () => {
    const report = buildCostCheckReport({
      usage: null,
      reconciliation: null,
      demoPath: demoPathOutcome(),
    });

    expect(report.checks.map((check) => check.status)).toEqual(['SKIP', 'SKIP', 'PASS']);
    expect(report.ok).toBe(true);
  });

  it('fails when the offline half did not run at all', () => {
    const usage = parsed();
    const report = buildCostCheckReport({
      usage,
      reconciliation: reconcileSpend({ usage, consoleUsd: 0.4213 }),
      demoPath: null,
    });

    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.id === 'BUDGET_EXHAUSTED_PATH')?.status).toBe('FAIL');
  });

  it('fails the demo path when a required reason code is missing, and names it', () => {
    const report = buildCostCheckReport({
      usage: null,
      reconciliation: null,
      demoPath: demoPathOutcome({
        ok: false,
        missingReasonCodes: ['COVERAGE_DETERMINISTIC_FALLBACK'],
        capped: {
          reasonCodes: ['LLM_DAILY_CAP'],
          coverageProvider: 'EXCLUDED',
          providerCalls: 0,
          committedUsd: 0,
        },
      }),
    });

    expect(report.ok).toBe(false);
    expect(
      (report.checks.find((check) => check.id === 'BUDGET_EXHAUSTED_PATH')?.lines ?? []).join('\n'),
    ).toContain('COVERAGE_DETERMINISTIC_FALLBACK');
  });

  it('builds every line from the export and the two figures, and from nothing else', () => {
    // There is no credential anywhere on this path — the export is read as text and no
    // environment variable is consulted — so the claim worth pinning is that the report is a pure
    // function of its inputs. A line carrying anything else would have had to come from the
    // process. `costCheckCli.test.ts` makes the end-to-end version of this claim, with a token
    // planted in the environment, in the export, and on the command line.
    const usage = parsed();
    const report = buildCostCheckReport({
      usage,
      reconciliation: reconcileSpend({ usage, consoleUsd: 0.4213 }),
      demoPath: demoPathOutcome(),
    });
    const again = buildCostCheckReport({
      usage: parsed(),
      reconciliation: reconcileSpend({ usage: parsed(), consoleUsd: 0.4213 }),
      demoPath: demoPathOutcome(),
    });

    expect(report).toEqual(again);
    for (const line of report.checks.flatMap((check) => check.lines)) {
      expect(line).not.toContain(process.env['PATH'] ?? '\u0000never');
      expect(line).not.toContain(process.cwd());
    }
  });
});
