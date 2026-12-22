/**
 * MCP pre-flight validation (`tsx scripts/mcp-preflight-check.ts`), spec task 35.2.
 *
 * Connects to the app's single `rovo:mcp` endpoint as an external MCP client, asserts that it
 * exposes **exactly** the four action tools `manifest.yml` declares, then replays every
 * `seed/preflight/*.json` fixture through `score_change_drift` and asserts the expected Verdict,
 * the PREFLIGHT Decision_Record, and AGENT authorship (Req 17.1, 17.2, 17.3, 17.4, 17.6, 17.7).
 *
 * This is the programmatic half of task 35.2. The other half is a human one — the MCP Inspector and
 * Kiro transcripts — and `docs/verification/mcp-preflight.md` is the template for it. Run this
 * first: it is faster than clicking through five scenarios, and its report is what the transcripts
 * are checked against.
 *
 * ## What it is for, beyond the assertions
 *
 * `src/container.ts` carries an open question this script is meant to settle: which module key the
 * platform reports for an action reached as an MCP tool is unconfirmed, so an MCP call may be
 * served by the plain action envelope rather than the Req 17.3 pre-flight envelope — same verdict,
 * same guardrails, different shaping. The check therefore **observes** which envelope arrived
 * rather than assuming one, and states the conclusion in a sentence meant to be pasted into the
 * verification record. A plain envelope is a finding, not a failure.
 *
 * ## The four things that are deliberate about this file
 *
 * **It is the only file in `scripts/` that imports the MCP SDK.** Everything else talks to
 * {@link McpToolClient}, a two-method port, which is what lets the checks be tested against a
 * stated server with no transport and no network (`mcpToolCalls.test.ts`,
 * `mcpPreflightChecks.test.ts`).
 *
 * **The credential rules are the seed script's code.** The access token comes from
 * `ATLASSIAN_MCP_ACCESS_TOKEN` and nowhere else, is held in a `Secret` whose every stringification
 * is a placeholder, and is revealed exactly once — onto the `Authorization` header of this run's
 * transport. A credential-shaped flag is refused rather than ignored.
 *
 * **Everything printed goes through one filter.** {@link say} is the only output function and it
 * applies the credential scrubber: the literal token bytes first, then the pattern-based secret and
 * email redactions. There is no other `console.log` here, so there is no second route to stdout.
 *
 * **No Forge import, directly or transitively.** This runs in a plain Node process, where
 * `@forge/llm` — which several `src/` modules reach through a convenience import — builds its
 * client at import time and throws `Forge runtime not found.` So the expected tool names come from
 * parsing `manifest.yml` and the envelope field names are mirrored constants held to the app by
 * tests, never imports of `src/container.ts`, `src/index.ts`, or `@forge/*`.
 * `test/installDocs.test.ts` scans this whole tree and holds it to that.
 */

import { readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import type { Scrubber, Secret } from '../seed/credentials';
import { redactEmails, redactSecrets } from '../src/core/redact';
import type { McpManifestFacts } from './mcpManifest';
import { readMcpManifest, resolveEndpoint, scoreToolName } from './mcpManifest';
import type { CheckStatus, McpPreflightReport } from './mcpPreflightChecks';
import { evaluateMcpPreflight, parsePreflightFixture } from './mcpPreflightChecks';
import {
  MCP_TOKEN_ENV_VAR,
  MCP_TOKEN_HELP,
  createTokenScrubber,
  loadMcpToken,
  mcpPreflightUsage,
  parseMcpPreflightArgs,
} from './mcpPreflightArgs';
import type { LoadedFixture, McpToolClient } from './mcpToolCalls';
import { readToolResult, replayPreflightFixtures } from './mcpToolCalls';

/**
 * Where the manifest and the fixtures are, resolved from `process.cwd()`.
 *
 * The seed gives the reason: `__dirname` and `import.meta.url` each exist in only one module
 * system, and these scripts always run from the package root.
 */
const MANIFEST_PATH = join(process.cwd(), 'manifest.yml');
const DEFAULT_FIXTURE_DIRECTORY = join(process.cwd(), 'seed', 'preflight');

/** The seed command that writes the fixtures, named wherever their absence is reported. */
const SEED_COMMAND = 'npm run seed -- --site <your-site>.atlassian.net';

/** How this client identifies itself to the server. */
const CLIENT_NAME = 'intent-drift-guard-preflight-check';
const CLIENT_VERSION = '0.1.0';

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

const printReport = (report: McpPreflightReport): void => {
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

  say();
  say('Envelope reading (the open question at src/container.ts):');
  say(`  ${report.envelope.reading}`);
  say(`  ${report.envelope.conclusion}`);

  if (report.notes.length > 0) {
    say();
    say('Notes:');
    for (const note of report.notes) {
      say(`  - ${note}`);
    }
  }

  say();
  say('Paste this report, with the MCP Inspector and Kiro transcripts, into');
  say('docs/verification/mcp-preflight.md (spec task 35.2; task 36 checks the record exists).');
};

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

interface FixtureLoad {
  readonly directory: string;
  readonly fixtures: readonly LoadedFixture[];
  /** Files that are present but could not be read as a fixture, named rather than dropped. */
  readonly unreadable: readonly string[];
  /** Why there are none, when there are none. Never a thrown error. */
  readonly absence: string | null;
}

/**
 * Loads `seed/preflight/*.json`.
 *
 * Their absence is **ordinary**: they are written by the first real seed run and are not committed,
 * so a fresh clone has none. That is reported as a sentence naming the seed command, not as a
 * crash and not as a failed assertion — `seed/preflight/README.md` and `scripts/smoke-demo.ts`
 * treat it the same way. A file that exists but is not a fixture is named, because a hand-edited
 * fixture silently skipped would make the run quietly smaller than the operator believes.
 */
const loadFixtures = async (directory: string): Promise<FixtureLoad> => {
  let names: readonly string[];

  try {
    names = (await readdir(directory)).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return {
      directory,
      fixtures: [],
      unreadable: [],
      absence: `${directory} does not exist. The pre-flight fixtures are written by the first real seed run and are not committed to the repository: run \`${SEED_COMMAND}\` against the demo site first, or pass --tool-list-only to check the tool inventory alone.`,
    };
  }

  if (names.length === 0) {
    return {
      directory,
      fixtures: [],
      unreadable: [],
      absence: `${directory} holds no .json fixtures. They are written by the first real seed run: run \`${SEED_COMMAND}\`, or pass --tool-list-only to check the tool inventory alone.`,
    };
  }

  const fixtures: LoadedFixture[] = [];
  const unreadable: string[] = [];

  for (const fileName of names) {
    try {
      const parsed = parsePreflightFixture(JSON.parse(await readFile(join(directory, fileName), 'utf8')));
      if (parsed === null) {
        unreadable.push(`${fileName}: not a pre-flight fixture (see seed/preflight/README.md)`);
        continue;
      }
      fixtures.push({ fileName, fixture: parsed });
    } catch (error: unknown) {
      unreadable.push(`${fileName}: ${error instanceof Error ? error.name : 'unreadable'}`);
    }
  }

  return {
    directory,
    fixtures,
    unreadable,
    absence:
      fixtures.length > 0
        ? null
        : `${directory} holds ${names.length} file(s), none of which is a readable pre-flight fixture. Re-run \`${SEED_COMMAND}\` to rewrite them.`,
  };
};

/* -------------------------------------------------------------------------- */
/* The SDK client, behind the port                                            */
/* -------------------------------------------------------------------------- */

interface Connection {
  readonly client: McpToolClient;
  readonly close: () => Promise<void>;
}

/**
 * The MCP TypeScript SDK over Streamable HTTP, narrowed to {@link McpToolClient}.
 *
 * The token is revealed here and only here, onto this transport's `Authorization` header — the
 * same single-purpose reveal `seed/restClient.ts` makes for basic auth. Nothing else in the run
 * holds the bytes, and everything printed has already passed through the scrubber that removes
 * them.
 *
 * No `authProvider` is configured, so the SDK never starts an interactive OAuth flow: a script
 * cannot complete a consent screen, and silently opening one would hang a run that is meant to
 * print a report. The consented session comes from the operator instead.
 */
const connect = async (endpoint: string, token: Secret): Promise<Connection> => {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${token.reveal()}` } },
  });

  const client = new Client({ name: CLIENT_NAME, version: CLIENT_VERSION });
  await client.connect(transport);

  return {
    client: {
      listToolNames: async (): Promise<readonly string[]> => {
        const listed = await client.listTools();

        return listed.tools.map((tool) => tool.name);
      },
      callTool: async (name, args) => readToolResult(await client.callTool({ name, arguments: args })),
    },
    close: async (): Promise<void> => {
      await client.close();
    },
  };
};

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */

type ManifestRead =
  | { readonly ok: true; readonly facts: McpManifestFacts }
  | { readonly ok: false; readonly errors: readonly string[] };

const readManifestFacts = async (): Promise<ManifestRead> => {
  let text: string;

  try {
    text = await readFile(MANIFEST_PATH, 'utf8');
  } catch {
    return {
      ok: false,
      errors: [
        `${MANIFEST_PATH} could not be read. Run this from the package root: the expected tool names come from the manifest, never from a list in this script.`,
      ],
    };
  }

  return readMcpManifest(text);
};

/** `--fixtures`, resolved against the working directory, or the default `seed/preflight`. */
const fixtureDirectoryFrom = (given: string | undefined): string => {
  if (given === undefined) {
    return DEFAULT_FIXTURE_DIRECTORY;
  }

  return isAbsolute(given) ? given : resolve(process.cwd(), given);
};

const main = async (): Promise<number> => {
  const parsed = parseMcpPreflightArgs(process.argv.slice(2));

  if (!parsed.ok) {
    for (const error of parsed.errors) {
      say(`error: ${error}`);
    }
    say();
    say(mcpPreflightUsage());

    return 2;
  }

  if (parsed.args.help) {
    say(mcpPreflightUsage());

    return 0;
  }

  const read = await readManifestFacts();
  if (!read.ok) {
    say('manifest.yml does not describe a usable MCP surface. Nothing was sent.');
    say();
    for (const error of read.errors) {
      say(`  error: ${error}`);
    }

    return 1;
  }

  const manifest = read.facts;
  const toolName = scoreToolName(manifest);
  if (toolName === null) {
    say(
      'error: manifest.yml exposes no `score-change-drift` action as an MCP tool, so there is no pre-flight to check.',
    );

    return 1;
  }

  const endpoint = resolveEndpoint({
    endpoint: parsed.args.endpoint,
    appId: parsed.args.appId,
    manifestAppId: manifest.appId,
  });

  if (!endpoint.ok) {
    say('There is no MCP endpoint to connect to. Nothing was sent.');
    say();
    for (const error of endpoint.errors) {
      say(`  error: ${error}`);
    }

    return 1;
  }

  const token = loadMcpToken(process.env);
  if (!token.ok) {
    say('The pre-flight check is not configured. Nothing was sent.');
    say();
    for (const error of token.errors) {
      say(`  error: ${error}`);
    }
    say();
    say(
      `Every MCP tool call runs as the calling Atlassian user (Req 17.6), so this check needs a consented session: there is no app-level identity it could run as instead. ${MCP_TOKEN_HELP}`,
    );

    return 1;
  }

  // From here on, output also loses the literal token bytes, not just secret-shaped text.
  scrub = createTokenScrubber(token.token);

  const fixtureDirectory = fixtureDirectoryFrom(parsed.args.fixtures);

  const loaded: FixtureLoad = parsed.args.toolListOnly
    ? { directory: fixtureDirectory, fixtures: [], unreadable: [], absence: null }
    : await loadFixtures(fixtureDirectory);

  if (!parsed.args.toolListOnly && loaded.absence !== null) {
    say('No pre-flight fixtures to replay. Nothing was sent.');
    say();
    say(`  ${loaded.absence}`);
    for (const line of loaded.unreadable) {
      say(`  unreadable: ${line}`);
    }

    return 1;
  }

  say(`Checking ${endpoint.endpoint.url}`);
  say(
    `  app id from ${endpoint.endpoint.source.toLowerCase().replace('_', ' ')}: ${endpoint.endpoint.appId ?? 'not in the URL'}`,
  );
  say(`  manifest declares ${manifest.tools.length} tool(s): ${manifest.tools.map((tool) => tool.name).join(', ')}`);
  for (const note of endpoint.endpoint.notes) {
    say(`  note: ${note}`);
  }
  if (parsed.args.toolListOnly) {
    say('  --tool-list-only: the tool inventory is checked and no tool call is sent');
  } else {
    say(`  replaying ${loaded.fixtures.length} fixture(s) from ${loaded.directory}`);
  }
  for (const line of loaded.unreadable) {
    say(`  unreadable: ${line}`);
  }
  say(`  as the account that consented to the session in ${MCP_TOKEN_ENV_VAR}`);
  say('  reads only: score_change_drift records a Decision_Record, and changes nothing else');

  let connection: Connection;
  try {
    connection = await connect(endpoint.endpoint.url, token.token);
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : 'Error';
    const message = error instanceof Error ? error.message : 'unknown failure';

    say();
    say(`error: could not connect to the MCP endpoint (${name}: ${message})`);
    say(
      '  Check that an admin has enabled external MCP tools for the app on this site, and that the consented session has not expired. Enabling tools while the app is connected to both Jira and Confluence is a known platform bug: enable them on a Jira-only install first (docs/mcp/README.md).',
    );

    return 1;
  }

  try {
    const observed = await replayPreflightFixtures({
      client: connection.client,
      fixtures: loaded.fixtures,
      toolName,
      toolListOnly: parsed.args.toolListOnly,
      log: (line) => {
        say(`  … ${line}`);
      },
    });

    const report = evaluateMcpPreflight(
      observed,
      {
        manifestTools: manifest.tools,
        toolListOnly: parsed.args.toolListOnly,
        fixtureDirectory: loaded.directory,
      },
      toolName,
    );

    printReport(report);

    say();
    say(
      report.ok
        ? 'Every check that could be made passed. Warnings above are the envelope reading and site setup, not failed assertions.'
        : report.conclusive
          ? 'At least one check failed. The failing lines above name the fixture and the requirement.'
          : 'The run was inconclusive: nothing produced a verdict, so nothing was verified.',
    );

    return report.ok ? 0 : 1;
  } finally {
    try {
      await connection.close();
    } catch {
      // A transport that would not close cleanly says nothing about the app, and the report is
      // already printed.
    }
  }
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
    say(`error: the pre-flight check stopped unexpectedly (${name}: ${message})`);
    process.exitCode = 1;
  });
