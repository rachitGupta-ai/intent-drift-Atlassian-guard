/**
 * Demo-site smoke test (`tsx scripts/smoke-demo.ts --site <host>`), spec task 35.1 and 35.3.
 *
 * Run it after `npm run seed` and after exercising the scenarios in `docs/walkthrough.md`. It reads
 * back over REST what the app wrote and checks the three Req 13 promises: each scenario Work_Item
 * carries the `intent-drift-guard.decisions` property, every ASK or BLOCK comment appears exactly
 * once, and the Decision_Log holds one entry per record. It writes nothing, anywhere.
 *
 * This file is the composition root and the only place in `scripts/` that prints. Four things are
 * deliberate about it, and three of them are the seed script's, by reuse rather than by imitation:
 *
 * **Credentials are the seed's code, not a second implementation.** `loadSeedCredentials` reads the
 * token from `ATLASSIAN_API_TOKEN` and nowhere else, wraps it in a `Secret` whose every
 * stringification is a placeholder, and `seed/restClient.ts` is the only thing that ever reveals it
 * — onto the Authorization header of one request. A credential-shaped flag is refused by
 * {@link parseSmokeArgs} rather than ignored.
 *
 * **Everything printed goes through one filter.** {@link say} is the only output function and it
 * applies the credential scrubber: literal credential bytes first, then the pattern-based secret
 * and email redactions. There is no other `console.log` in `scripts/`, so there is no second route
 * to stdout. A site that echoed the Authorization header back inside a 500 body still cannot get it
 * into this report.
 *
 * **No Forge import, directly or transitively.** This runs in a plain Node process, where
 * `@forge/llm` — which several `src/` modules reach through a convenience import — builds its client
 * at import time and throws `Forge runtime not found.` So `scripts/` imports pure helpers from
 * `src/core/` and the seed's REST client, never `src/container.ts`, `src/index.ts`, or `@forge/*`.
 * `test/installDocs.test.ts` scans this whole tree and holds it to that.
 *
 * **A warning is not a failure.** Only a `FAIL` makes the exit code non-zero. The protected-area
 * glob, the page restriction, and the second project administrator cannot be written over REST, and
 * each one changes what a scene records; they are reported as manual prerequisites every run, and
 * a scene that recorded the wrong action because one is missing warns and names it.
 */

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { redactEmails, redactSecrets } from '../src/core/redact';
import type { Scrubber } from '../seed/credentials';
import {
  EMAIL_ENV_VAR,
  TOKEN_ENV_VAR,
  createCredentialScrubber,
  loadSeedCredentials,
} from '../seed/credentials';
import { buildSeedPlan } from '../seed/plan';
import { createRestClient } from '../seed/restClient';
import { parseSmokeArgs, smokeUsage } from './smokeArgs';
import type { CheckStatus, SmokeReport } from './smokeChecks';
import { evaluateSmoke } from './smokeChecks';
import { readSiteFacts } from './siteFacts';

/**
 * Where the pre-flight fixtures live. Resolved from `process.cwd()` for the reason the seed gives:
 * both `__dirname` and `import.meta.url` exist in only one module system, and these scripts always
 * run from the package root.
 */
const PREFLIGHT_DIRECTORY = join(process.cwd(), 'seed', 'preflight');

/* -------------------------------------------------------------------------- */
/* Output                                                                     */
/* -------------------------------------------------------------------------- */

let scrub: Scrubber = (text: string): string => redactEmails(redactSecrets(text));

const say = (line = ''): void => {
  console.log(line.length === 0 ? '' : scrub(line));
};

const STATUS_MARK: Readonly<Record<CheckStatus, string>> = {
  PASS: 'ok  ',
  FAIL: 'FAIL',
  WARN: 'warn',
  SKIP: 'skip',
};

const printReport = (report: SmokeReport): void => {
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

  if (report.notes.length > 0) {
    say();
    say('Notes from reading the site:');
    for (const note of report.notes) {
      say(`  - ${note}`);
    }
  }

  say();
  say('Manual prerequisites (no REST call can do these, and each one changes a scene):');
  for (const [index, prerequisite] of report.manualPrerequisites.entries()) {
    say(`  ${index + 1}. ${prerequisite}`);
  }
};

/* -------------------------------------------------------------------------- */
/* Pre-flight fixtures                                                        */
/* -------------------------------------------------------------------------- */

/**
 * How many fixtures exist, or `null` when the directory is not there.
 *
 * Their absence is ordinary — they are written by a real seed run and are not committed — so it is
 * reported rather than thrown. A missing directory and an empty one are both "none yet"; the
 * distinction a reader cares about is *why*, which the check explains.
 */
const countPreflightFixtures = async (): Promise<number | null> => {
  try {
    const names = await readdir(PREFLIGHT_DIRECTORY);
    const fixtures = names.filter((name) => name.endsWith('.json'));

    return fixtures.length === 0 ? null : fixtures.length;
  } catch {
    return null;
  }
};

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */

const main = async (): Promise<number> => {
  const parsed = parseSmokeArgs(process.argv.slice(2));

  if (!parsed.ok) {
    for (const error of parsed.errors) {
      say(`error: ${error}`);
    }
    say();
    say(smokeUsage());
    return 2;
  }

  if (parsed.args.help) {
    say(smokeUsage());
    return 0;
  }

  const credentials = loadSeedCredentials(process.env, parsed.args.site);

  if (!credentials.ok) {
    say('The smoke test is not configured. Nothing was sent.');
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

  say(`Smoke testing ${credentials.credentials.siteBaseUrl}`);
  say(`  project ${plan.projectKey}, Confluence space ${plan.spaceKey}`);
  say('  reads only: nothing on the site is created, changed, or deleted');
  if (parsed.args.noRovo) {
    say('  --no-rovo: Rovo and MCP expectations are reported as skipped, not checked');
  }

  const client = createRestClient({
    credentials: credentials.credentials,
    log: (event, fields) => {
      say(`  … ${event} ${JSON.stringify(fields)}`);
    },
  });

  const facts = await readSiteFacts({ client, plan });
  const report = evaluateSmoke(facts, plan, {
    noRovo: parsed.args.noRovo,
    preflightFixtureCount: await countPreflightFixtures(),
  });

  printReport(report);

  say();
  say(
    report.ok
      ? 'Every check that could be made passed. Warnings above are site setup, not app behaviour.'
      : 'At least one check failed. The failing lines above name the work item and the requirement.',
  );

  return report.ok ? 0 : 1;
};

void main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    // Scrubbed, and reduced to name and message: a stack can carry request detail from frames
    // above, and nothing in it helps an operator more than the message does.
    const name = error instanceof Error ? error.name : 'Error';
    const message = error instanceof Error ? error.message : 'unknown failure';
    say(`error: the smoke test stopped unexpectedly (${name}: ${message})`);
    process.exitCode = 1;
  });
