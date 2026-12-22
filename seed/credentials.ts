/**
 * Credentials and command-line arguments for the demo-site seed script (Req 21.1, 22.4).
 *
 * This script runs **outside** the Forge sandbox: it talks to Jira and Confluence over their
 * public REST APIs with an Atlassian API token, as a human. That makes it the one place in the
 * repository that holds a long-lived credential, so the handling rules are structural rather
 * than a matter of remembering:
 *
 * **1. The token comes from the environment, and only from the environment.** Not from a flag —
 * `argv` is visible to every process on the machine (`ps`, `/proc/<pid>/cmdline`), and a flag
 * lands in shell history. Not from a file this script writes. {@link parseSeedArgs} does not
 * merely ignore a credential-shaped flag, it *refuses the run* and says why, because a user who
 * typed `--token` believes the token was used and would not otherwise learn that it was not.
 *
 * **2. The token is never printed, logged, or embedded in an error.** It is wrapped in a
 * {@link Secret} whose `toString`, `toJSON`, and Node inspection all yield a placeholder, so
 * every accidental route out — template interpolation, `JSON.stringify`, `console.log`, an
 * `Error` message built from an object — produces `[REDACTED:API_KEY]` rather than the value.
 * Reaching the real bytes takes an explicit {@link Secret.reveal} call, and outside the tests this
 * script makes exactly two, in opposite directions: the Authorization header builder in
 * `restClient.ts` puts the credential *on the wire*, and {@link createCredentialScrubber} reads it
 * in order to *remove it from output*. The second is not a second exposure — a scrubber that
 * cannot see the literal bytes cannot redact them — but it is a `reveal`, so it is named here
 * rather than left for a reader to find.
 *
 * **3. The base64 `email:token` form is the token.** Base64 is not encryption; anyone holding the
 * encoded header holds the credential. So {@link SeedCredentials.basicAuth} is a `Secret` on the
 * same footing, and {@link createCredentialScrubber} removes *both* spellings — plus the bare
 * email, which is personal data Req 22.4 keeps out of logs — from any text on its way to output.
 *
 * **4. A missing variable fails before the first request.** An unauthenticated call to Jira
 * answers 401, which this script would then have to explain; naming the absent variable up front
 * is both clearer and one fewer request carrying a half-built header.
 */

import { redactEmails, redactSecrets, redactionPlaceholder } from '../src/core/redact';

/* -------------------------------------------------------------------------- */
/* Secret                                                                     */
/* -------------------------------------------------------------------------- */

/** What every incidental stringification of a {@link Secret} yields. */
export const SECRET_PLACEHOLDER = redactionPlaceholder('API_KEY');

/**
 * A credential that cannot leak by accident.
 *
 * Every implicit conversion is overridden to the placeholder, which closes the three routes a
 * secret normally escapes through: string interpolation (`toString`), serialization (`toJSON`,
 * and so `JSON.stringify` and any structured logger), and the console (Node's inspection hook,
 * and so `console.log(secret)` and `console.log({ token: secret })`).
 *
 * The value itself is held in a closure rather than a property, so it is not reachable by
 * enumeration, `Object.values`, a spread, or a debugger walking own properties — only through
 * {@link Secret.reveal}, which is deliberately verbose at the call site.
 */
export interface Secret {
  /** The real value. Call only where the credential is genuinely needed, never for output. */
  readonly reveal: () => string;
  /** The placeholder, so interpolation and `String()` are safe. */
  readonly toString: () => string;
  /** The placeholder, so `JSON.stringify` and structured loggers are safe. */
  readonly toJSON: () => string;
  /** True when the underlying value is empty. */
  readonly isEmpty: () => boolean;
}

/** Node's `util.inspect` hook, so `console.log` of a Secret prints the placeholder. */
const INSPECT = Symbol.for('nodejs.util.inspect.custom');

/** Wraps a value as a {@link Secret}. */
export const secret = (value: string): Secret => {
  const held = typeof value === 'string' ? value : '';
  const hidden = (): string => SECRET_PLACEHOLDER;

  return Object.freeze({
    reveal: (): string => held,
    toString: hidden,
    toJSON: hidden,
    [INSPECT]: hidden,
    isEmpty: (): boolean => held.length === 0,
  }) as Secret;
};

/* -------------------------------------------------------------------------- */
/* Environment variables                                                      */
/* -------------------------------------------------------------------------- */

/** Site base URL, e.g. `https://your-site.atlassian.net`. Overridable with `--site`. */
export const SITE_ENV_VAR = 'ATLASSIAN_SITE_URL';
/** The Atlassian account the seed runs as: the email half of basic auth. */
export const EMAIL_ENV_VAR = 'ATLASSIAN_EMAIL';
/** The API token half of basic auth. Never a flag, never written anywhere. */
export const TOKEN_ENV_VAR = 'ATLASSIAN_API_TOKEN';

/** Where to create an API token; printed in the "not configured" message. */
export const TOKEN_HELP_URL = 'https://id.atlassian.com/manage-profile/security/api-tokens';

/** The process environment, as the read-only map this module treats it as. */
export type Environment = Readonly<Record<string, string | undefined>>;

/* -------------------------------------------------------------------------- */
/* Credentials                                                                */
/* -------------------------------------------------------------------------- */

/** Everything the REST client needs, with the sensitive parts wrapped. */
export interface SeedCredentials {
  /** Normalized origin with no trailing slash, e.g. `https://demo.atlassian.net`. */
  readonly siteBaseUrl: string;
  /** The account email. Personal data, so wrapped and kept out of logs (Req 22.4). */
  readonly email: Secret;
  /** base64(`email:token`). As sensitive as the token, and treated identically. */
  readonly basicAuth: Secret;
}

export type CredentialsResult =
  | { readonly ok: true; readonly credentials: SeedCredentials }
  | { readonly ok: false; readonly errors: readonly string[] };

/** `https://host` with no path, no credentials, no trailing slash — or `null`. */
export const normalizeSiteUrl = (raw: string): string | null => {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (trimmed.length === 0) {
    return null;
  }

  // A bare host is the form people paste out of the browser's address bar.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }

  // http would put the Authorization header on the wire in clear text, and a URL carrying
  // `user:pass@` is someone trying to pass a credential as an argument by another route.
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
    return null;
  }
  if (url.hostname.length === 0 || !url.hostname.includes('.')) {
    return null;
  }

  return url.origin;
};

/**
 * Reads credentials from the environment, with the site URL optionally overridden by `--site`.
 *
 * Reports **every** problem at once rather than the first: a judge setting this up for the first
 * time should learn about both missing variables in one run. No message ever contains a value
 * read from {@link TOKEN_ENV_VAR} — only the variable's name.
 */
export const loadSeedCredentials = (
  env: Environment,
  siteFromArgs?: string | undefined,
): CredentialsResult => {
  const errors: string[] = [];

  const rawSite = (siteFromArgs ?? env[SITE_ENV_VAR] ?? '').trim();
  const rawEmail = (env[EMAIL_ENV_VAR] ?? '').trim();
  const rawToken = env[TOKEN_ENV_VAR] ?? '';

  if (rawSite.length === 0) {
    errors.push(
      `No site given. Pass --site <your-site>.atlassian.net or set ${SITE_ENV_VAR}.`,
    );
  }

  const siteBaseUrl = rawSite.length === 0 ? null : normalizeSiteUrl(rawSite);
  if (rawSite.length > 0 && siteBaseUrl === null) {
    errors.push(
      `The site must be an https host with no path or embedded credentials, for example https://your-site.atlassian.net. Set it with --site or ${SITE_ENV_VAR}.`,
    );
  }

  // These messages deliberately avoid writing an example in `NAME=value` form. The scrubber
  // every line passes through treats a secret-keyword assignment as a secret and would redact
  // the example itself, leaving an instruction that reads as though something went wrong.
  if (rawEmail.length === 0) {
    errors.push(
      `${EMAIL_ENV_VAR} is not set. Set it to the email address of the Atlassian account the seed should run as.`,
    );
  } else if (!rawEmail.includes('@')) {
    errors.push(`${EMAIL_ENV_VAR} must be an email address, the one your API token belongs to.`);
  }

  if (rawToken.trim().length === 0) {
    errors.push(
      `${TOKEN_ENV_VAR} is not set. Create an API token at ${TOKEN_HELP_URL} and put it in that environment variable. It is read from the environment only, never from a command-line flag.`,
    );
  }

  if (errors.length > 0 || siteBaseUrl === null) {
    return { ok: false, errors };
  }

  // The one place `email:token` is assembled. It is wrapped immediately and the plain string
  // never escapes this function.
  const basic = Buffer.from(`${rawEmail}:${rawToken}`, 'utf8').toString('base64');

  return {
    ok: true,
    credentials: { siteBaseUrl, email: secret(rawEmail), basicAuth: secret(basic) },
  };
};

/* -------------------------------------------------------------------------- */
/* Scrubbing                                                                  */
/* -------------------------------------------------------------------------- */

/** Replaces literal credential bytes, then the pattern-based redactions, in that order. */
export type Scrubber = (text: string) => string;

/**
 * Builds the filter every byte of output passes through.
 *
 * `redactSecrets` and `redactEmails` already remove *shapes* — an Atlassian token, a bearer
 * header, an `Authorization: ...` assignment, an email address. This adds the one thing a shape
 * rule cannot know: the literal values this run is holding. So even a response body that echoes
 * the Authorization header verbatim in a form no pattern recognises (base64 with no keyword
 * around it) cannot carry the credential into a log line or an error message.
 *
 * Order matters. Literals go first, because once a value has become `[REDACTED:API_KEY]` the
 * pattern rules have nothing left to find, whereas a pattern rule that fired first could split a
 * literal in half and leave an unrecognisable remainder.
 */
export const createCredentialScrubber = (credentials: SeedCredentials): Scrubber => {
  const literals = [credentials.basicAuth.reveal(), credentials.email.reveal()]
    // Longest first, so the basic-auth blob is removed before the email it contains.
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length);

  return (text: string): string => {
    if (typeof text !== 'string' || text.length === 0) {
      return '';
    }
    let out = text;
    for (const literal of literals) {
      out = out.split(literal).join(SECRET_PLACEHOLDER);
    }
    return redactEmails(redactSecrets(out));
  };
};

/* -------------------------------------------------------------------------- */
/* Arguments                                                                  */
/* -------------------------------------------------------------------------- */

/** The parsed command line. Nothing here is, or could be, a credential. */
export interface SeedArgs {
  /** `--site`, overriding {@link SITE_ENV_VAR}. */
  readonly site?: string;
  /** `--project-key`, default {@link DEFAULT_PROJECT_KEY} from the plan. */
  readonly projectKey?: string;
  /** `--space-key`, the Confluence space the spec pages live in. */
  readonly spaceKey?: string;
  /** `--dry-run`: report what would be created or reused, write nothing. */
  readonly dryRun: boolean;
  /** `--fixtures-only`: write pre-flight fixtures from the ledger, call no write endpoint. */
  readonly fixturesOnly: boolean;
  /** `--help`. */
  readonly help: boolean;
}

export type ArgsResult =
  | { readonly ok: true; readonly args: SeedArgs }
  | { readonly ok: false; readonly errors: readonly string[] };

/**
 * Flag names that would mean "here is a credential". Refused rather than ignored.
 *
 * The match is on the flag *name*, before its value is read, and the error repeats only the name
 * — never the value the user typed next to it.
 */
const CREDENTIAL_FLAG = /(token|password|passwd|secret|credential|apikey|api-key|auth|pat)/i;

const KNOWN_VALUE_FLAGS = new Set(['--site', '--project-key', '--space-key']);
const KNOWN_BOOLEAN_FLAGS = new Set(['--dry-run', '--fixtures-only', '--help', '-h']);

/**
 * Parses `process.argv.slice(2)`.
 *
 * Unknown flags are errors, not warnings: a mistyped `--dryrun` that silently did nothing would
 * seed a live site while the operator believed they were rehearsing.
 */
export const parseSeedArgs = (argv: readonly string[]): ArgsResult => {
  const errors: string[] = [];
  const values: Record<string, string> = {};
  let dryRun = false;
  let fixturesOnly = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index] ?? '';
    if (raw.length === 0) {
      continue;
    }

    const eq = raw.indexOf('=');
    const name = raw.startsWith('--') && eq > 0 ? raw.slice(0, eq) : raw;

    if (!name.startsWith('-')) {
      errors.push(`Unexpected argument '${name}'. Every option is a flag, for example --site.`);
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
      if (name === '--dry-run') {
        dryRun = true;
      } else if (name === '--fixtures-only') {
        fixturesOnly = true;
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
      dryRun,
      fixturesOnly,
      help,
    },
  };
};

/** The `--help` text. Mentions the environment variables and, pointedly, no credential flag. */
export const usage = (): string =>
  [
    'Usage: npm run seed -- [options]',
    '',
    'Creates or reuses the Intent Drift Guard demo data on an Atlassian site, and writes',
    'pre-flight fixtures to seed/preflight/. Running it twice leaves one copy of each object.',
    '',
    'Options:',
    '  --site <host>          Site to seed, e.g. your-site.atlassian.net',
    `                         (defaults to ${SITE_ENV_VAR})`,
    '  --project-key <KEY>    Jira project key to create or reuse',
    '  --space-key <KEY>      Confluence space key to create or reuse',
    '  --dry-run              Report what would be created or reused; write nothing',
    '  --fixtures-only        Write pre-flight fixtures from existing site data only',
    '  --help                 Show this message',
    '',
    'Credentials (environment only — a token is never accepted as an argument):',
    `  ${EMAIL_ENV_VAR}       Atlassian account email`,
    `  ${TOKEN_ENV_VAR}   API token from ${TOKEN_HELP_URL}`,
    `  ${SITE_ENV_VAR}     Site base URL, if --site is not given`,
  ].join('\n');
