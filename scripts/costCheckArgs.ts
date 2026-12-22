/**
 * Command line for `scripts/cost-check.ts` (spec task 35.4, Req 6.5, 19.1, 22.4).
 *
 * Two inputs and one knob: where to read the admin export from, what the developer console says
 * the app spent, and how far apart the two may be.
 *
 * ## Nothing here is, or could be, a credential
 *
 * The export is read from a **file or stdin**, not fetched. That is a deliberate narrowing: an
 * admin resolver call needs an authenticated Forge context, which a plain Node process does not
 * have, and the figure it would fetch is one an administrator can already copy off the page they
 * are looking at. Reading a file means this script never holds a token, so there is no credential
 * to leak and no `Secret` to carry.
 *
 * The credential-shaped flag is still **refused**, for the reason the seed script gives
 * (`seed/credentials.ts`): `argv` is readable by every other process on the machine and lands in
 * shell history, and someone who typed `--token` believes their token was used. Refusing says
 * otherwise; ignoring would not. The error repeats the flag *name* only, never the value beside
 * it, and the value is stepped over without being read.
 *
 * ## Why `--console-usd` is mandatory and has no default
 *
 * The whole check is a comparison with a number only a human can read off the developer console.
 * A default would turn a missing figure into a silent comparison against zero, which an empty
 * ledger would pass. So it is required, and `--offline-only` is the explicit way to run the half
 * of the check that needs no console figure at all.
 */

import { TOKEN_ENV_VAR } from '../seed/credentials';

import { DEFAULT_TOLERANCE_USD } from './costCheck';

/** The parsed command line. */
export interface CostCheckArgs {
  /** `--export <path>`: the saved `exportUsageJson` answer. Absent means read stdin. */
  readonly exportPath?: string;
  /** `--console-usd <amount>`: what the developer console reports for the same app and month. */
  readonly consoleUsd?: number;
  /** `--tolerance-usd <amount>`, defaulting to {@link DEFAULT_TOLERANCE_USD}. */
  readonly toleranceUsd: number;
  /** `--offline-only`: run the offline budget-exhausted check and skip the reconciliation. */
  readonly offlineOnly: boolean;
  /** `--help`. */
  readonly help: boolean;
}

export type CostCheckArgsResult =
  | { readonly ok: true; readonly args: CostCheckArgs }
  | { readonly ok: false; readonly errors: readonly string[] };

/**
 * Flag names that would mean "here is a credential". Matched on the name, before the value next
 * to it is read, and the error repeats only the name.
 */
const CREDENTIAL_FLAG = /(token|password|passwd|secret|credential|apikey|api-key|auth|pat)/i;

const KNOWN_VALUE_FLAGS = new Set(['--export', '--console-usd', '--tolerance-usd']);
const KNOWN_BOOLEAN_FLAGS = new Set(['--offline-only', '--help', '-h']);

/**
 * A dollar amount from the command line: a finite, non-negative decimal.
 *
 * `Number.parseFloat` is deliberately not used: it reads `0.4abc` as `0.4`, and a figure silently
 * truncated out of a mistyped console reading is the one error this check cannot catch later.
 */
/**
 * Whether the token after a value flag is that flag's value rather than the next flag.
 *
 * A leading `-` normally means "the next flag", which is how a value flag with nothing after it is
 * detected. `-0.5` is the exception: it is plainly an amount somebody typed, and reporting it as a
 * *missing* value would send them looking for a shell quoting problem instead of telling them the
 * figure cannot be negative. So a leading minus followed by a digit is taken as a value and
 * refused on its merits by {@link asUsd}.
 */
const looksLikeValue = (value: string): boolean =>
  value.length > 0 && (!value.startsWith('-') || /^-\d/.test(value));

const asUsd = (raw: string): number | null => {
  const trimmed = raw.trim().replace(/^\$/, '');
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;

  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
};

/**
 * Parses `process.argv.slice(2)`.
 *
 * Unknown flags are errors rather than warnings, for the reason the seed gives: a mistyped
 * `--tolerance` that silently did nothing would compare against the default tolerance while the
 * operator believed they had widened it, and a passing check is the outcome they would not
 * question.
 */
export const parseCostCheckArgs = (argv: readonly string[]): CostCheckArgsResult => {
  const errors: string[] = [];
  const values: Record<string, string> = {};
  let offlineOnly = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index] ?? '';
    if (raw.length === 0) {
      continue;
    }

    const eq = raw.indexOf('=');
    const name = raw.startsWith('--') && eq > 0 ? raw.slice(0, eq) : raw;

    if (!name.startsWith('-')) {
      // The argument itself is not echoed: a bare value in the wrong place may be a credential.
      errors.push('Unexpected argument. Every option is a flag, for example --console-usd.');
      continue;
    }

    if (CREDENTIAL_FLAG.test(name)) {
      errors.push(
        `'${name}' is refused: a credential must never be a command-line argument, because the command line is visible to other processes and lands in shell history. This check needs no credential at all — save the admin page's exportUsageJson answer to a file and pass --export <path>. If some other tool of yours needs one, set ${TOKEN_ENV_VAR} in the environment.`,
      );
      // A value given as the next argument is stepped over without being read at all.
      if (eq < 0 && !(argv[index + 1] ?? '-').startsWith('-')) {
        index += 1;
      }
      continue;
    }

    if (KNOWN_BOOLEAN_FLAGS.has(name)) {
      if (name === '--offline-only') {
        offlineOnly = true;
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
    if (!looksLikeValue(value)) {
      errors.push(`'${name}' needs a value, for example ${name} <value>.`);
      continue;
    }
    values[name] = value.trim();
  }

  const rawConsole = values['--console-usd'];
  const consoleUsd = rawConsole === undefined ? null : asUsd(rawConsole);
  if (rawConsole !== undefined && consoleUsd === null) {
    // The figure is not repeated back: it came off a console page, but a mistyped flag value could
    // be anything, including something pasted from the wrong buffer.
    errors.push(
      "'--console-usd' must be a plain dollar amount, for example --console-usd 0.42 (no currency symbol beyond a leading $, no thousands separators).",
    );
  }

  const rawTolerance = values['--tolerance-usd'];
  const toleranceUsd = rawTolerance === undefined ? null : asUsd(rawTolerance);
  if (rawTolerance !== undefined && toleranceUsd === null) {
    errors.push("'--tolerance-usd' must be a plain dollar amount, for example --tolerance-usd 0.05.");
  }

  if (!help && !offlineOnly && rawConsole === undefined) {
    errors.push(
      "'--console-usd' is required: the check compares the guard's month-to-date spend with the figure the developer console reports for the same app, environment, and month. Run with --offline-only for the offline half of the check.",
    );
  }

  const exportPath = values['--export'];
  if (offlineOnly && (exportPath !== undefined || rawConsole !== undefined)) {
    errors.push(
      "'--offline-only' runs the offline check alone; it takes neither --export nor --console-usd.",
    );
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    args: {
      ...(exportPath === undefined ? {} : { exportPath }),
      ...(consoleUsd === null ? {} : { consoleUsd }),
      toleranceUsd: toleranceUsd ?? DEFAULT_TOLERANCE_USD,
      offlineOnly,
      help,
    },
  };
};

/** The `--help` text. Mentions no credential flag, because the check needs no credential. */
export const costCheckUsage = (): string =>
  [
    'Usage: tsx scripts/cost-check.ts --console-usd <amount> [--export <path>] [options]',
    '',
    "Reconciles the spend guard's ledger with the Forge developer console, and checks the",
    'budget-exhausted demo path offline.',
    '',
    'Two halves:',
    '  1. Month-to-date reconciliation. Needs the admin page export (jira:adminPage ->',
    '     exportUsageJson) and the Forge LLM usage figure from the developer console for the',
    '     same app, environment, and month. Compared in integer micro-dollars.',
    '  2. The budget-exhausted demo path. Drives the real spend guard and coverage fallback',
    '     chain with llmDailyCallCapPerInstall = 0 and asserts LLM_DAILY_CAP plus',
    '     COVERAGE_DETERMINISTIC_FALLBACK. Needs no site, no deployment, and no credential.',
    '',
    'Options:',
    '  --console-usd <amount>    Forge LLM spend the developer console reports, in dollars',
    '  --export <path>           Saved exportUsageJson answer (default: read stdin)',
    `  --tolerance-usd <amount>  How far apart the two figures may be (default ${DEFAULT_TOLERANCE_USD})`,
    '  --offline-only            Run the offline half only; takes no export and no figure',
    '  --help                    Show this message',
    '',
    'No credential is read, from the environment or anywhere else, and a credential-shaped',
    'flag is refused rather than ignored. Nothing is written and no request is made.',
  ].join('\n');
