/**
 * The cost check's command line (spec task 35.4, Req 22.4).
 *
 * Two rules carry the weight here, and both are about a value the parser must never read.
 *
 * **A credential-shaped flag is refused, not ignored.** `argv` is visible to every process on the
 * machine and lands in shell history, so someone who typed `--token` has already exposed it; the
 * one useful thing left is to tell them it was not used. The error repeats the flag *name* only,
 * and the value next to it is stepped over without being read — which is what the assertions on
 * `errors.join('')` not containing the planted token are checking.
 *
 * **A figure that does not parse cleanly is an error, not a truncation.** `--console-usd 0.4abc`
 * is refused rather than read as `0.4`: a console figure silently truncated out of a mistyped flag
 * is the one input error the reconciliation itself cannot catch, because the comparison would then
 * be against a number nobody chose.
 */

import { describe, expect, it } from 'vitest';

import { TOKEN_ENV_VAR } from '../seed/credentials';

import { DEFAULT_TOLERANCE_USD } from './costCheck';
import { costCheckUsage, parseCostCheckArgs } from './costCheckArgs';

const TOKEN = 'ATATT3xFfGF0planted-cli-token-value-0123456789abcdef';

const parse = (...argv: readonly string[]): ReturnType<typeof parseCostCheckArgs> =>
  parseCostCheckArgs(argv);

describe('parseCostCheckArgs', () => {
  it('reads the export path, the console figure, and the tolerance', () => {
    const result = parse(
      '--export',
      'docs/verification/usage.json',
      '--console-usd',
      '0.4213',
      '--tolerance-usd',
      '0.01',
    );

    expect(result).toEqual({
      ok: true,
      args: {
        exportPath: 'docs/verification/usage.json',
        consoleUsd: 0.4213,
        toleranceUsd: 0.01,
        offlineOnly: false,
        help: false,
      },
    });
  });

  it('accepts the --flag=value form', () => {
    const result = parse('--export=/tmp/usage.json', '--console-usd=1.25');

    expect(result.ok && result.args.exportPath).toBe('/tmp/usage.json');
    expect(result.ok && result.args.consoleUsd).toBe(1.25);
  });

  it('accepts a leading dollar sign, because that is how the console prints it', () => {
    const result = parse('--console-usd', '$0.42');

    expect(result.ok && result.args.consoleUsd).toBe(0.42);
  });

  it('defaults the tolerance and reads the export from stdin', () => {
    const result = parse('--console-usd', '0.42');

    expect(result.ok && result.args.toleranceUsd).toBe(DEFAULT_TOLERANCE_USD);
    expect(result.ok && result.args.exportPath).toBeUndefined();
  });

  it('requires the console figure, because a default would compare against nothing', () => {
    const result = parse('--export', '/tmp/usage.json');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('--console-usd');
    expect(result.errors.join(' ')).toContain('--offline-only');
  });

  it('does not require it for --offline-only, and refuses the combination', () => {
    expect(parse('--offline-only')).toEqual({
      ok: true,
      args: { toleranceUsd: DEFAULT_TOLERANCE_USD, offlineOnly: true, help: false },
    });

    const combined = parse('--offline-only', '--console-usd', '0.42');
    expect(combined.ok).toBe(false);
    if (combined.ok) return;
    expect(combined.errors.join(' ')).toContain('runs the offline check alone');
  });

  it('refuses a figure that is not a plain dollar amount, rather than truncating it', () => {
    for (const figure of ['0.4abc', '1,250.00', 'free', '1e-3', '-0.5']) {
      const result = parse('--console-usd', figure);

      expect(result.ok, figure).toBe(false);
      if (result.ok) continue;
      expect(result.errors.join(' ')).toContain('plain dollar amount');
      // The value is not echoed: a mistyped flag value could be anything, including a paste from
      // the wrong buffer.
      expect(result.errors.join(' ')).not.toContain(figure);
    }
  });

  it('refuses a tolerance that is not a plain dollar amount', () => {
    const result = parse('--console-usd', '0.42', '--tolerance-usd', 'wide');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('--tolerance-usd');
  });

  it('accepts a tolerance of zero, which is the sharpest comparison there is', () => {
    const result = parse('--console-usd', '0.42', '--tolerance-usd', '0');

    expect(result.ok && result.args.toleranceUsd).toBe(0);
  });

  it('refuses a credential-shaped flag and never reads the value beside it', () => {
    for (const flag of ['--token', '--api-key', '--password', '--auth', '--secret']) {
      const result = parse('--console-usd', '0.42', flag, TOKEN);

      expect(result.ok, flag).toBe(false);
      if (result.ok) continue;

      const joined = result.errors.join(' ');
      expect(joined).toContain(`'${flag}' is refused`);
      expect(joined).toContain('shell history');
      expect(joined).toContain('needs no credential at all');
      expect(joined).toContain(TOKEN_ENV_VAR);
      expect(joined).not.toContain(TOKEN);
    }
  });

  it('refuses a credential-shaped flag given as --flag=value, without echoing the value', () => {
    const result = parse(`--token=${TOKEN}`);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).not.toContain(TOKEN);
  });

  it('does not echo a bare argument, which may be the credential itself', () => {
    const result = parse(TOKEN);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('Unexpected argument');
    expect(result.errors.join(' ')).not.toContain(TOKEN);
  });

  it('treats an unknown flag as an error, not a no-op', () => {
    // A mistyped `--tolerance` that silently did nothing would compare against the default while
    // the operator believed they had widened it — and a passing check is the outcome they would
    // not question.
    const result = parse('--console-usd', '0.42', '--tolerance', '1');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain("Unknown option '--tolerance'");
  });

  it('reports a value flag given with no value', () => {
    const result = parse('--console-usd');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('needs a value');
  });

  it('answers --help without requiring the console figure', () => {
    for (const flag of ['--help', '-h']) {
      const result = parse(flag);

      expect(result.ok, flag).toBe(true);
      expect(result.ok && result.args.help).toBe(true);
    }
  });

  it('reports every problem at once', () => {
    const result = parse('--token', TOKEN, '--nope');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.length).toBeGreaterThanOrEqual(2);
  });
});

describe('costCheckUsage', () => {
  it('names both halves, the flags, and no credential flag', () => {
    const usage = costCheckUsage();

    expect(usage).toContain('tsx scripts/cost-check.ts');
    expect(usage).toContain('--console-usd');
    expect(usage).toContain('--export');
    expect(usage).toContain('--tolerance-usd');
    expect(usage).toContain('--offline-only');
    expect(usage).toContain('exportUsageJson');
    expect(usage).toContain('llmDailyCallCapPerInstall = 0');
    expect(usage).toContain('LLM_DAILY_CAP');
    expect(usage).toContain('COVERAGE_DETERMINISTIC_FALLBACK');
    expect(usage).toContain('micro-dollars');

    // The usage text is also a promise about what the script does with secrets: it offers no flag
    // for one, and says so.
    expect(usage).toContain('No credential is read');
    expect(usage).not.toContain('--token');
  });
});
