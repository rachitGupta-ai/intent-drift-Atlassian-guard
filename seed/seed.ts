/**
 * Demo-site seed script entry point (`npm run seed -- --site <url>`).
 *
 * Creates or reuses, by natural key, the demo project, work items with acceptance criteria and
 * declared paths, linked Confluence spec pages, a goal, two teams, and work-item dependencies for
 * the five demo scenarios, and writes Preflight_Request fixtures to `seed/preflight/`
 * (Req 21.1, 21.2, 21.3, 21.5).
 *
 * This file is the composition root and the only place that prints. Three things are deliberate
 * about how it prints.
 *
 * **Everything goes through one filter.** {@link say} is the only output function, and it applies
 * the credential scrubber from `credentials.ts` — literal credential bytes first, then the
 * pattern-based secret and email redactions. There is no `console.log` anywhere else in `seed/`,
 * so there is no second path to stdout that could carry a token.
 *
 * **Credentials are checked before the first request.** A missing variable is reported by name,
 * with the command to fix it, and the run stops. An unauthenticated request would answer 401 and
 * leave the operator guessing which of three variables was wrong.
 *
 * **The report says what the operator still has to do.** A REST seed cannot write
 * Drift_Configuration — it lives in Forge app storage — so the protected-area glob scene 3 needs,
 * the page restriction scene 5 needs, and the second project administrator scene 4 needs are
 * printed as manual steps rather than silently assumed.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { redactEmails, redactSecrets } from '../src/core/redact';
import type { Scrubber } from './credentials';
import {
  EMAIL_ENV_VAR,
  TOKEN_ENV_VAR,
  createCredentialScrubber,
  loadSeedCredentials,
  parseSeedArgs,
  usage,
} from './credentials';
import { buildPreflightFixtures, writePreflightFixtures } from './fixtures';
import { PROTECTED_AREA_GLOB, buildSeedPlan } from './plan';
import { createRestClient } from './restClient';
import type { SeedReport, SeedStep } from './seeder';
import { runSeeder } from './seeder';

/**
 * Where the fixtures go: `seed/preflight/`, relative to the working directory.
 *
 * Resolved from `process.cwd()` rather than from this module's own path, because `npm run seed`
 * always runs with the package root as the working directory, and that holds whether the file is
 * loaded as CommonJS or as an ES module — `__dirname` and `import.meta.url` each exist in only
 * one of the two.
 */
const PREFLIGHT_DIRECTORY = join(process.cwd(), 'seed', 'preflight');

/* -------------------------------------------------------------------------- */
/* Output                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The only way anything in `seed/` reaches a terminal.
 *
 * Before credentials are loaded there is nothing to scrub literally, so the pattern-based filters
 * stand alone; afterwards the scrubber adds the literal values this run holds. Either way every
 * line is filtered, which is what makes "the token is never printed" a property of the program
 * rather than of each call site.
 */
let scrub: Scrubber = (text: string): string => redactEmails(redactSecrets(text));

const say = (line = ''): void => {
  console.log(line.length === 0 ? '' : scrub(line));
};

const OUTCOME_MARK: Readonly<Record<SeedStep['outcome'], string>> = {
  CREATED: '+',
  REUSED: '=',
  WOULD_CREATE: '~',
  SKIPPED: '-',
  FAILED: '!',
};

const printReport = (report: SeedReport): void => {
  say();
  say(
    report.dryRun
      ? `Dry run against project ${report.projectKey} (nothing was written):`
      : `Seeded project ${report.projectKey}:`,
  );
  say();

  for (const step of report.steps) {
    const key = step.key === undefined ? '' : ` ${step.key}`;
    const detail = step.detail === undefined ? '' : ` — ${step.detail}`;
    say(`  ${OUTCOME_MARK[step.outcome]} ${step.kind.toLowerCase()}${key}: ${step.label}${detail}`);
  }

  const counts = report.steps.reduce<Record<string, number>>((totals, step) => {
    totals[step.outcome] = (totals[step.outcome] ?? 0) + 1;
    return totals;
  }, {});

  say();
  say(
    `  ${Object.entries(counts)
      .map(([outcome, count]) => `${count} ${outcome.toLowerCase()}`)
      .join(', ')}`,
  );

  if (report.warnings.length > 0) {
    say();
    say('Warnings:');
    for (const warning of report.warnings) {
      say(`  ! ${warning}`);
    }
  }
};

const printManualSteps = (report: SeedReport): void => {
  say();
  say('Still to do by hand (app configuration is not reachable over REST):');
  say(
    `  1. Admin page: add the protected-area glob ${PROTECTED_AREA_GLOB}, which scene 3's BLOCK comes from.`,
  );
  say(
    '  2. Admin page: check the calibration minimum. A project with fewer than 20 recorded verdicts softens a threshold-derived BLOCK to ASK. A protected-area BLOCK is never softened.',
  );
  say(
    '  3. Confluence: restrict the page "IDG demo: refund windows — restricted appendix" to another account, which is what gives scene 5 its NO_PERMISSION omission.',
  );
  say(
    `  4. Jira: make sure a second account administers ${report.projectKey}. Overrides route to project administrators, and an approver may not be the requester.`,
  );
  if (report.projectAdminAccountIds.length > 0) {
    say(
      `     Administrators found: ${report.projectAdminAccountIds.join(', ')} (account ids; ${
        report.projectAdminAccountIds.length < 2 ? 'a second one is needed for scene 4' : 'enough for four-eyes'
      })`,
    );
  }
};

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */

const main = async (): Promise<number> => {
  const parsed = parseSeedArgs(process.argv.slice(2));

  if (!parsed.ok) {
    for (const error of parsed.errors) {
      say(`error: ${error}`);
    }
    say();
    say(usage());
    return 2;
  }

  if (parsed.args.help) {
    say(usage());
    return 0;
  }

  const credentials = loadSeedCredentials(process.env, parsed.args.site);

  if (!credentials.ok) {
    say('The seed script is not configured. Nothing was sent.');
    say();
    for (const error of credentials.errors) {
      say(`  error: ${error}`);
    }
    say();
    say(
      `The token is read from ${TOKEN_ENV_VAR} and the account from ${EMAIL_ENV_VAR}. Neither is ever accepted as a command-line argument: the command line is visible to other processes and is kept in shell history.`,
    );
    return 1;
  }

  // From here on, output also loses the literal credential bytes, not just secret-shaped text.
  scrub = createCredentialScrubber(credentials.credentials);

  const plan = buildSeedPlan({
    projectKey: parsed.args.projectKey,
    spaceKey: parsed.args.spaceKey,
  });

  say(`Seeding ${credentials.credentials.siteBaseUrl}`);
  say(`  project ${plan.projectKey}, Confluence space ${plan.spaceKey}`);
  if (parsed.args.dryRun) {
    say('  dry run: reads only, nothing will be created');
  }
  if (parsed.args.fixturesOnly) {
    say('  fixtures only: pre-flight files are rebuilt from what is already on the site');
  }

  const client = createRestClient({
    credentials: credentials.credentials,
    log: (event, fields) => {
      // The client has already scrubbed every server-supplied field; `say` scrubs again on the
      // way out, which is cheap and means no log path depends on the other having run.
      say(`  … ${event} ${JSON.stringify(fields)}`);
    },
  });

  const report = await runSeeder({
    client,
    plan,
    dryRun: parsed.args.dryRun,
    fixturesOnly: parsed.args.fixturesOnly,
  });

  printReport(report);

  const fixtures = buildPreflightFixtures(plan, report.workItemKeys);

  if (parsed.args.dryRun && !parsed.args.fixturesOnly) {
    say();
    say(
      `Would write ${fixtures.planned.length} pre-flight fixture(s) to ${PREFLIGHT_DIRECTORY}; skipped ${fixtures.skipped.length}.`,
    );
  } else {
    const written = await writePreflightFixtures(PREFLIGHT_DIRECTORY, fixtures, {
      mkdir: async (path) => {
        await mkdir(path, { recursive: true });
      },
      writeFile: async (path, contents) => {
        await writeFile(path, contents, 'utf8');
      },
      join,
    });

    say();
    say(`Pre-flight fixtures in ${PREFLIGHT_DIRECTORY}:`);
    for (const name of written.written) {
      say(`  + ${name}`);
    }
    for (const skipped of written.skipped) {
      say(`  - ${skipped.scenario}: ${skipped.reason}`);
    }
    for (const failure of written.failed) {
      say(`  ! ${failure.fileName}: ${failure.reason}`);
    }
  }

  printManualSteps(report);

  say();
  say('Walkthrough: docs/walkthrough.md. Running this again leaves one copy of each object.');

  return report.ok ? 0 : 1;
};

void main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    // Scrubbed, and reduced to name and message: a stack can carry request detail from frames
    // above, and nothing in a stack trace helps an operator more than the message does.
    const name = error instanceof Error ? error.name : 'Error';
    const message = error instanceof Error ? error.message : 'unknown failure';
    say(`error: the seed run stopped unexpectedly (${name}: ${message})`);
    process.exitCode = 1;
  });
