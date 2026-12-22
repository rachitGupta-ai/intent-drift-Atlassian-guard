/**
 * Command line and credential for `scripts/mcp-preflight-check.ts` (spec task 35.2, Req 22.4).
 *
 * The credential rules are the seed script's, and they are the seed script's *code*: the value is
 * wrapped in {@link secret}, whose `toString`, `toJSON`, and Node inspection all yield a
 * placeholder, and every byte of output goes through {@link createCredentialScrubber}, which
 * removes the literal bytes before the pattern-based secret and email redactions run. Nothing
 * about secret handling is re-implemented here.
 *
 * What *is* restated — and only this — is the refusal of a credential-shaped flag. The seed's
 * parser knows the seed's flags and the smoke test's parser knows its own, so the parsers cannot
 * be shared; and the refusal has to hold on *this* command line. The rule and the reason are the
 * same: `argv` is readable by every process on the machine and lands in shell history, and
 * someone who typed `--token` believes their token was used. Refusing says otherwise; ignoring
 * would not. A value given next to a refused flag is stepped over without being read at all.
 *
 * ## Why this script needs a token at all, and which one
 *
 * The Forge MCP endpoint is OAuth 2.1 — every tool call runs as the calling Atlassian user, not as
 * the app (Req 17.6). An interactive consent screen is the right flow for a client with a human in
 * front of it, which is what MCP Inspector and Kiro are; it is the wrong flow for a script that has
 * to run to completion and print a report. So this script takes the **access token of a session a
 * human already consented to** — the one MCP Inspector shows in its authentication panel after the
 * flow completes — from {@link MCP_TOKEN_ENV_VAR}, and sends it as a bearer header.
 *
 * Two consequences, both deliberate:
 *
 * - The token is short-lived. An expired one answers `UNAUTHENTICATED`, which is reported as
 *   exactly that rather than as a failed assertion, because a token that ran out is not a finding
 *   about the app.
 * - The identity under test is the operator's. That is the point: `agentOperator` on the verdict
 *   should come back as the calling account, and it cannot be checked by a script running as
 *   nobody.
 */

import type { Scrubber, Secret } from '../seed/credentials';
import { createCredentialScrubber, secret } from '../seed/credentials';
import { MCP_ENDPOINT_PREFIX } from './mcpManifest';

/* -------------------------------------------------------------------------- */
/* Environment                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The OAuth access token for a consented MCP session. Environment only, never a flag.
 *
 * Deliberately *not* `ATLASSIAN_API_TOKEN`: that is the basic-auth API token the seed and smoke
 * scripts use against the REST APIs, and it is not accepted by the MCP endpoint. Two names keep
 * an operator from pasting one where the other belongs and reading the 401 as an app fault.
 */
export const MCP_TOKEN_ENV_VAR = 'ATLASSIAN_MCP_ACCESS_TOKEN';

/** Where the token comes from; printed in every "not configured" message. */
export const MCP_TOKEN_HELP =
  'Complete the OAuth consent once in MCP Inspector (`npx @modelcontextprotocol/inspector`, Streamable HTTP transport) and copy the access token from its authentication panel.';

/** The process environment, as the read-only map this module treats it as. */
export type Environment = Readonly<Record<string, string | undefined>>;

export type TokenResult =
  | { readonly ok: true; readonly token: Secret }
  | { readonly ok: false; readonly errors: readonly string[] };

/**
 * Reads the access token from the environment, and fails before the first request without one.
 *
 * An unauthenticated call to the endpoint answers `UNAUTHENTICATED` — a correct answer this script
 * would then have to explain as "not a finding" — so naming the absent variable up front is both
 * clearer and one fewer request carrying a half-built header.
 */
export const loadMcpToken = (env: Environment): TokenResult => {
  const raw = env[MCP_TOKEN_ENV_VAR] ?? '';

  if (raw.trim().length === 0) {
    return {
      ok: false,
      errors: [
        `${MCP_TOKEN_ENV_VAR} is not set. ${MCP_TOKEN_HELP} It is read from the environment only, never from a command-line flag.`,
      ],
    };
  }

  return { ok: true, token: secret(raw.trim()) };
};

/**
 * The output filter for a run holding a token.
 *
 * Delegates to the seed's scrubber, which removes literal credential bytes first and then the
 * shape-based secret and email rules. Its `email` slot is deliberately empty here: this script
 * holds no account email, and an empty value is dropped by the scrubber rather than matched.
 */
export const createTokenScrubber = (token: Secret): Scrubber =>
  createCredentialScrubber({ siteBaseUrl: '', email: secret(''), basicAuth: token });

/* -------------------------------------------------------------------------- */
/* Arguments                                                                  */
/* -------------------------------------------------------------------------- */

/** The parsed command line. Nothing here is, or could be, a credential. */
export interface McpPreflightArgs {
  /** `--endpoint`, a whole URL, overriding everything else. */
  readonly endpoint?: string;
  /** `--app-id`, the UUID from the *deployed* manifest. */
  readonly appId?: string;
  /** `--fixtures`, the directory holding `seed/preflight/*.json`. */
  readonly fixtures?: string;
  /** `--tool-list-only`: assert the tool inventory and stop, for a site with no seed data yet. */
  readonly toolListOnly: boolean;
  /** `--help`. */
  readonly help: boolean;
}

export type McpPreflightArgsResult =
  | { readonly ok: true; readonly args: McpPreflightArgs }
  | { readonly ok: false; readonly errors: readonly string[] };

/**
 * Flag names that would mean "here is a credential". Matched on the name, before the value next to
 * it is read, and the error repeats only the name.
 */
const CREDENTIAL_FLAG = /(token|password|passwd|secret|credential|apikey|api-key|auth|pat)/i;

const KNOWN_VALUE_FLAGS = new Set(['--endpoint', '--app-id', '--fixtures']);
const KNOWN_BOOLEAN_FLAGS = new Set(['--tool-list-only', '--help', '-h']);

/**
 * Parses `process.argv.slice(2)`.
 *
 * Unknown flags are errors rather than warnings, for the reason the seed gives: a mistyped
 * `--toollistonly` that silently did nothing would send every fixture at a site with no seed data
 * and report five "not found" refusals as app behaviour.
 */
export const parseMcpPreflightArgs = (argv: readonly string[]): McpPreflightArgsResult => {
  const errors: string[] = [];
  const values: Record<string, string> = {};
  let toolListOnly = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index] ?? '';
    if (raw.length === 0) {
      continue;
    }

    const eq = raw.indexOf('=');
    const name = raw.startsWith('--') && eq > 0 ? raw.slice(0, eq) : raw;

    if (!name.startsWith('-')) {
      // The argument itself is not echoed: a bare value in the wrong place may be the token.
      errors.push('Unexpected argument. Every option is a flag, for example --app-id.');
      continue;
    }

    if (CREDENTIAL_FLAG.test(name)) {
      errors.push(
        `'${name}' is refused: a credential must never be a command-line argument, because the command line is visible to other processes and lands in shell history. Set ${MCP_TOKEN_ENV_VAR} in the environment instead.`,
      );
      // A value given as the next argument is stepped over without being read at all.
      if (eq < 0 && !(argv[index + 1] ?? '-').startsWith('-')) {
        index += 1;
      }
      continue;
    }

    if (KNOWN_BOOLEAN_FLAGS.has(name)) {
      if (name === '--tool-list-only') {
        toolListOnly = true;
      } else {
        help = true;
      }
      continue;
    }

    if (!KNOWN_VALUE_FLAGS.has(name)) {
      errors.push(`Unknown option '${name}'. Run with --help to see the supported options.`);
      continue;
    }

    const value = eq > 0 ? raw.slice(eq + 1) : (argv[index + 1] ?? '');
    if (eq < 0) {
      index += 1;
    }
    if (value.length === 0 || value.startsWith('-')) {
      errors.push(`'${name}' needs a value, for example ${name} <value>.`);
      continue;
    }
    values[name] = value.trim();
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const endpoint = values['--endpoint'];
  const appId = values['--app-id'];
  const fixtures = values['--fixtures'];

  return {
    ok: true,
    args: {
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(appId === undefined ? {} : { appId }),
      ...(fixtures === undefined ? {} : { fixtures }),
      toolListOnly,
      help,
    },
  };
};

/** The `--help` text. Mentions the environment variable and, pointedly, no credential flag. */
export const mcpPreflightUsage = (): string =>
  [
    'Usage: tsx scripts/mcp-preflight-check.ts [options]',
    '',
    'Connects to the app\'s rovo:mcp endpoint as an MCP client, asserts that it exposes exactly',
    'the four action tools manifest.yml declares, then replays every seed/preflight/*.json',
    'fixture through score_change_drift and asserts the expected verdict, the PREFLIGHT decision',
    'record, and AGENT authorship (Req 17.1-17.4, 17.6).',
    '',
    'Prerequisites:',
    '  1. forge deploy + forge install, and `npm run seed` to write the fixtures.',
    '  2. An admin has enabled external MCP tools for the app. Enable them on a Jira-only',
    '     install first: turning them on while the app is connected to both Jira and Confluence',
    '     is a known platform bug. See docs/mcp/README.md.',
    '  3. An access token for a consented session, in the environment (see below).',
    '',
    'Options:',
    `  --endpoint <url>       MCP endpoint, default ${MCP_ENDPOINT_PREFIX}<appId>`,
    '                         built from app.id in manifest.yml',
    '  --app-id <uuid>        App id from the deployed manifest, if the repository copy still',
    '                         carries the placeholder',
    '  --fixtures <dir>       Directory of pre-flight fixtures, default seed/preflight',
    '  --tool-list-only       Assert the tool inventory and stop; sends no tool call',
    '  --help                 Show this message',
    '',
    'Credential (environment only — a token is never accepted as an argument):',
    `  ${MCP_TOKEN_ENV_VAR}`,
    `      ${MCP_TOKEN_HELP}`,
  ].join('\n');
