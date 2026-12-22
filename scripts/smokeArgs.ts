/**
 * Command line for `scripts/smoke-demo.ts` (spec task 35.1, 35.3, Req 22.4).
 *
 * The credential rules are the seed script's, and they are the seed script's *code*: the token
 * comes from {@link TOKEN_ENV_VAR} through `loadSeedCredentials`, is held in a `Secret`, and is put
 * on the wire by `seed/restClient.ts`. Nothing about credentials is re-implemented here, and this
 * module never sees one.
 *
 * What is restated — and only this — is the refusal of a credential-shaped flag. The seed's parser
 * knows the seed's flags (`--dry-run`, `--fixtures-only`), this one knows `--no-rovo`, so the
 * parsers cannot be shared; and the refusal has to hold on *this* command line, not on the one
 * next door. The rule is the same and so is the reason: `argv` is readable by every process on the
 * machine and lands in shell history, and someone who typed `--token` believes their token was
 * used. Refusing says otherwise; ignoring would not.
 *
 * `--no-rovo` exists for spec task 35.3. The same script runs against a second site that has no
 * Rovo, to confirm the panel, the admin page, and the dashboard work without it. There, every
 * expectation that implies an agent-authored or pre-flight record is reported as skipped rather
 * than checked — a Rovo-shaped absence on a site with no Rovo is the expected result, and a smoke
 * test that failed on it would be measuring the site's licence rather than the app.
 */

import {
  EMAIL_ENV_VAR,
  SITE_ENV_VAR,
  TOKEN_ENV_VAR,
  TOKEN_HELP_URL,
} from '../seed/credentials';

/** The parsed command line. Nothing here is, or could be, a credential. */
export interface SmokeArgs {
  /** `--site`, overriding {@link SITE_ENV_VAR}. */
  readonly site?: string;
  /** `--project-key`, default `IDG` from the seed plan. */
  readonly projectKey?: string;
  /** `--space-key`, the Confluence space the Decision_Log and spec pages live in. */
  readonly spaceKey?: string;
  /** `--no-rovo`: skip every Rovo- and MCP-dependent expectation (spec task 35.3). */
  readonly noRovo: boolean;
  /** `--help`. */
  readonly help: boolean;
}

export type SmokeArgsResult =
  | { readonly ok: true; readonly args: SmokeArgs }
  | { readonly ok: false; readonly errors: readonly string[] };

/**
 * Flag names that would mean "here is a credential". Matched on the name, before the value next to
 * it is read, and the error repeats only the name.
 */
const CREDENTIAL_FLAG = /(token|password|passwd|secret|credential|apikey|api-key|auth|pat)/i;

const KNOWN_VALUE_FLAGS = new Set(['--site', '--project-key', '--space-key']);
const KNOWN_BOOLEAN_FLAGS = new Set(['--no-rovo', '--help', '-h']);

/**
 * Parses `process.argv.slice(2)`.
 *
 * Unknown flags are errors rather than warnings, for the reason the seed gives: a mistyped
 * `--norovo` that silently did nothing would report Rovo expectations as failures on a site that
 * has no Rovo, and the operator would go looking for a bug in the app.
 */
export const parseSmokeArgs = (argv: readonly string[]): SmokeArgsResult => {
  const errors: string[] = [];
  const values: Record<string, string> = {};
  let noRovo = false;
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
      errors.push('Unexpected argument. Every option is a flag, for example --site.');
      continue;
    }

    if (CREDENTIAL_FLAG.test(name)) {
      errors.push(
        `'${name}' is refused: a credential must never be a command-line argument, because the command line is visible to other processes and lands in shell history. Set ${TOKEN_ENV_VAR} in the environment instead.`,
      );
      // A value given as the next argument is stepped over without being read at all.
      if (eq < 0 && !(argv[index + 1] ?? '-').startsWith('-')) {
        index += 1;
      }
      continue;
    }

    if (KNOWN_BOOLEAN_FLAGS.has(name)) {
      if (name === '--no-rovo') {
        noRovo = true;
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

  const site = values['--site'];
  const projectKey = values['--project-key'];
  const spaceKey = values['--space-key'];

  return {
    ok: true,
    args: {
      ...(site === undefined ? {} : { site }),
      ...(projectKey === undefined ? {} : { projectKey: projectKey.toUpperCase() }),
      ...(spaceKey === undefined ? {} : { spaceKey: spaceKey.toUpperCase() }),
      noRovo,
      help,
    },
  };
};

/** The `--help` text. Mentions the environment variables and, pointedly, no credential flag. */
export const smokeUsage = (): string =>
  [
    'Usage: tsx scripts/smoke-demo.ts [options]',
    '',
    'Reads back what the app wrote to a seeded demo site and checks it against Req 13:',
    'the decisions property on each scenario work item, exactly one ASK/BLOCK comment per',
    'record, and one Decision_Log entry per record. Reads only — nothing is written.',
    '',
    'Run `npm run seed` first, then exercise the scenarios in docs/walkthrough.md, then this.',
    '',
    'Options:',
    '  --site <host>          Site to check, e.g. your-site.atlassian.net',
    `                         (defaults to ${SITE_ENV_VAR})`,
    '  --project-key <KEY>    Jira project the demo data lives in',
    '  --space-key <KEY>      Confluence space the Decision_Log lives in',
    '  --no-rovo              The site has no Rovo: report every Rovo- and MCP-dependent',
    '                         expectation as skipped instead of checking it',
    '  --help                 Show this message',
    '',
    'Credentials (environment only — a token is never accepted as an argument):',
    `  ${EMAIL_ENV_VAR}       Atlassian account email`,
    `  ${TOKEN_ENV_VAR}   API token from ${TOKEN_HELP_URL}`,
    `  ${SITE_ENV_VAR}     Site base URL, if --site is not given`,
  ].join('\n');
