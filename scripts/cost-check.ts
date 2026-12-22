/**
 * The LLM cost check (`tsx scripts/cost-check.ts --console-usd <amount> --export <path>`),
 * spec task 35.4, Req 6.5 and 19.1.
 *
 * Run it after a demo session on the development site. It answers two questions:
 *
 * 1. **Is the enforced budget the real budget?** The app prices every Forge LLM call itself, from
 *    a rate table, and never learns what Atlassian billed. So the guard's month-to-date figure is
 *    put next to the developer console's Forge LLM usage figure for the same app, environment, and
 *    month, and compared in the integer micro-dollars the guard accounts in. A rate table that
 *    under-prices means the $15 cap is bounding the wrong number — which is the one failure of
 *    Req 6.5 that costs money rather than accuracy.
 * 2. **Does exhausting the budget degrade rather than loosen?** With
 *    `llmDailyCallCapPerInstall = 0` the Forge LLM call is refused before it is made, coverage
 *    comes from the DETERMINISTIC floor, and the Verdict carries `LLM_DAILY_CAP` next to
 *    `COVERAGE_DETERMINISTIC_FALLBACK`. That half runs entirely offline — real spend guard, real
 *    fallback chain, real scorer — so it is checked on every run, with or without a site.
 *
 * This file is the composition root: it reads the file, calls two pure modules and one offline
 * harness, and prints. Four things about it are deliberate.
 *
 * **It holds no credential, and refuses to be given one.** The export is read from a file or
 * stdin rather than fetched, because an admin resolver call needs a Forge context a plain Node
 * process does not have, and the figure is one an administrator can copy off the page in front of
 * them. A credential-shaped flag is refused by {@link parseCostCheckArgs} rather than ignored
 * (`seed/credentials.ts` explains why), and no environment variable is read.
 *
 * **Everything printed goes through one filter.** {@link say} is the only output function in this
 * file and it applies `redactSecrets` and `redactEmails`. The export is a pasted document and a
 * ledger carries installation ids; nothing in it should be secret-shaped, and if something is, it
 * does not reach the terminal or a pasted verification record.
 *
 * **No Forge import, directly or transitively.** `@forge/llm` builds its client at import time and
 * throws `Forge runtime not found.` outside the sandbox, so `scripts/` imports pure `src/core/`
 * modules and `test/support/stubCoverage.ts`, never `src/container.ts`, `src/index.ts`, or
 * `@forge/*`. `test/installDocs.test.ts` scans this whole tree and holds it to that.
 *
 * **Only a FAIL is non-zero.** A `STATIC` rate table and an admin-page warning are reported as
 * warnings: they change what a divergence *means* without being divergences themselves.
 *
 * Record the output in `docs/verification/cost-check.md`.
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { redactEmails, redactSecrets } from '../src/core/redact';

import {
  buildCostCheckReport,
  parseUsageExport,
  reconcileSpend,
  type CostCheckReport,
  type CostCheckStatus,
} from './costCheck';
import { costCheckUsage, parseCostCheckArgs } from './costCheckArgs';
import { checkBudgetExhaustedPath, type DemoPathOutcome } from './costCheckDemoPath';

/* -------------------------------------------------------------------------- */
/* Output                                                                     */
/* -------------------------------------------------------------------------- */

const say = (line = ''): void => {
  console.log(line.length === 0 ? '' : redactEmails(redactSecrets(line)));
};

const STATUS_MARK: Readonly<Record<CostCheckStatus, string>> = {
  PASS: 'ok  ',
  FAIL: 'FAIL',
  WARN: 'warn',
  SKIP: 'skip',
};

const printReport = (report: CostCheckReport): void => {
  for (const check of report.checks) {
    say();
    say(`[${STATUS_MARK[check.status]}] ${check.title} (${check.requirement})`);
    for (const line of check.lines) {
      say(`       ${line}`);
    }
  }

  const counts = report.checks.reduce<Record<string, number>>((totals, check) => {
    totals[check.status] = (totals[check.status] ?? 0) + 1;
    return totals;
  }, {});

  say();
  say(
    `  ${Object.entries(counts)
      .map(([status, count]) => `${count} ${status.toLowerCase()}`)
      .join(', ')}`,
  );
};

/* -------------------------------------------------------------------------- */
/* Reading the export                                                         */
/* -------------------------------------------------------------------------- */

/** Everything on stdin, or an empty string when nothing was piped. */
const readStdin = async (): Promise<string> => {
  if (process.stdin.isTTY === true) {
    return '';
  }

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
  }
  return Buffer.concat(chunks).toString('utf8');
};

/**
 * The export text, or null with the reason printed.
 *
 * A path is resolved from `process.cwd()` — these scripts always run from the package root — and
 * a read failure reports the *path*, which the operator typed, and the error's name only. An
 * `ENOENT` message is enough to find a typo and carries nothing else.
 */
const readExport = async (exportPath: string | undefined): Promise<string | null> => {
  if (exportPath === undefined) {
    const piped = await readStdin();
    if (piped.trim().length === 0) {
      say(
        'error: no export given. Pass --export <path> to the saved exportUsageJson answer, or pipe it on stdin.',
      );
      return null;
    }
    return piped;
  }

  try {
    return await readFile(resolve(process.cwd(), exportPath), 'utf8');
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : 'Error';
    say(`error: could not read ${exportPath} (${name}).`);
    return null;
  }
};

/* -------------------------------------------------------------------------- */
/* The offline half                                                           */
/* -------------------------------------------------------------------------- */

/**
 * The budget-exhausted path, or null when the harness itself failed.
 *
 * Reported rather than raised, so a defect in the offline half still lets the reconciliation half
 * print its figures — the operator is standing in front of a demo site and the console figure is
 * the thing that is expensive to collect again.
 */
const runDemoPath = async (): Promise<DemoPathOutcome | null> => {
  try {
    return await checkBudgetExhaustedPath();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'unknown failure';
    say(`error: the offline budget-exhausted check did not run (${message}).`);
    return null;
  }
};

const printDemoPathDetail = (outcome: DemoPathOutcome): void => {
  say();
  say('  Offline runs, in full:');
  for (const run of [outcome.capped, outcome.uncapped]) {
    say(
      `    cap ${run.dailyCallCap}: provider ${run.coverageProvider}, coverage score ${run.coverageScore ?? 'EXCLUDED'}, drift score ${run.driftScore}, fallback ${run.fallbackApplied ? 'applied' : 'not applied'}`,
    );
  }
};

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */

const main = async (): Promise<number> => {
  const parsed = parseCostCheckArgs(process.argv.slice(2));

  if (!parsed.ok) {
    for (const error of parsed.errors) {
      say(`error: ${error}`);
    }
    say();
    say(costCheckUsage());
    return 2;
  }

  if (parsed.args.help) {
    say(costCheckUsage());
    return 0;
  }

  say('Forge LLM cost check');
  say('  reads only: no request is made, nothing is written, and no credential is read');

  if (parsed.args.offlineOnly) {
    const outcome = await runDemoPath();
    if (outcome === null) return 1;

    const report = buildCostCheckReport({
      // The reconciliation half was not asked for, so there is nothing to shape a report from;
      // the demo-path check is printed on its own.
      usage: null,
      reconciliation: null,
      demoPath: outcome,
    });
    printReport(report);
    printDemoPathDetail(outcome);
    say();
    say(
      report.ok
        ? 'The budget-exhausted demo path holds. The month-to-date reconciliation was not run (--offline-only).'
        : 'The budget-exhausted demo path did not hold. The lines above name what was missing.',
    );
    return report.ok ? 0 : 1;
  }

  const text = await readExport(parsed.args.exportPath);
  if (text === null) return 2;

  const usage = parseUsageExport(text);
  if (!usage.ok) {
    say();
    say('The export could not be read. Nothing was compared.');
    for (const error of usage.errors) {
      say(`  error: ${error}`);
    }
    return 2;
  }

  const consoleUsd = parsed.args.consoleUsd ?? 0;
  const reconciliation = reconcileSpend({
    usage: usage.usage,
    consoleUsd,
    toleranceUsd: parsed.args.toleranceUsd,
  });
  const demoPath = await runDemoPath();

  const report = buildCostCheckReport({
    usage: usage.usage,
    reconciliation,
    demoPath,
  });

  printReport(report);
  if (demoPath !== null) {
    printDemoPathDetail(demoPath);
  }

  say();
  say(
    report.ok
      ? 'Both halves hold. Paste the lines above into docs/verification/cost-check.md.'
      : 'At least one check failed. The failing lines above name the figures and the requirement.',
  );

  return report.ok ? 0 : 1;
};

void main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    // Scrubbed, and reduced to name and message: a stack can carry file content from frames above,
    // and nothing in it helps an operator more than the message does.
    const name = error instanceof Error ? error.name : 'Error';
    const message = error instanceof Error ? error.message : 'unknown failure';
    say(`error: the cost check stopped unexpectedly (${name}: ${message})`);
    process.exitCode = 1;
  });
