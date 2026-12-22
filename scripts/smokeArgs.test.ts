/**
 * The smoke test's command line (spec task 35.1, 35.3, Req 22.4).
 *
 * The rule that matters here is the one the seed script established: a credential-shaped flag is
 * *refused*, not ignored. Someone who typed `--token` believes their token was used, and would
 * otherwise never learn that it was not — while the value sat in their shell history and in every
 * process list on the machine. The tests below also check the quieter half of the same rule: no
 * error message repeats a value the user typed, only the flag's name.
 */

import { describe, expect, it } from 'vitest';

import { EMAIL_ENV_VAR, SITE_ENV_VAR, TOKEN_ENV_VAR } from '../seed/credentials';
import { parseSmokeArgs, smokeUsage } from './smokeArgs';

const SECRET = 'ATATT3xFfGF0planted-args-token-0123456789abcdef';

const errorsOf = (argv: readonly string[]): readonly string[] => {
  const parsed = parseSmokeArgs(argv);

  return parsed.ok ? [] : parsed.errors;
};

const argsOf = (argv: readonly string[]): ReturnType<typeof parseSmokeArgs> => parseSmokeArgs(argv);

describe('parseSmokeArgs', () => {
  it('parses the flags the two tasks need', () => {
    const parsed = argsOf(['--site', 'judge.atlassian.net', '--no-rovo']);

    expect(parsed.ok && parsed.args.site).toBe('judge.atlassian.net');
    expect(parsed.ok && parsed.args.noRovo).toBe(true);
    expect(parsed.ok && parsed.args.help).toBe(false);
  });

  it('accepts --flag=value as well as --flag value, and upper-cases the keys', () => {
    const parsed = argsOf(['--site=demo.atlassian.net', '--project-key=idg', '--space-key', 'idgdemo']);

    expect(parsed.ok && parsed.args.site).toBe('demo.atlassian.net');
    expect(parsed.ok && parsed.args.projectKey).toBe('IDG');
    expect(parsed.ok && parsed.args.spaceKey).toBe('IDGDEMO');
  });

  it('defaults --no-rovo to off, so the Rovo checks are made unless asked otherwise', () => {
    const parsed = argsOf([]);

    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.args.noRovo).toBe(false);
  });

  it('refuses a credential-shaped flag rather than ignoring it', () => {
    for (const flag of [
      '--token',
      '--api-token',
      '--apikey',
      '--api-key',
      '--password',
      '--secret',
      '--credential',
      '--auth',
      '--pat',
    ]) {
      const errors = errorsOf([flag, SECRET]);

      expect(errors.length, flag).toBeGreaterThan(0);
      expect(errors.join('\n'), flag).toContain('is refused');
      expect(errors.join('\n'), flag).toContain(TOKEN_ENV_VAR);
    }
  });

  it('never repeats the value next to a refused flag', () => {
    for (const argv of [['--token', SECRET], [`--token=${SECRET}`], ['--password', SECRET]]) {
      const errors = errorsOf(argv).join('\n');

      expect(errors).not.toContain(SECRET);
    }
  });

  it('steps over the refused flag\'s value instead of reading it as another option', () => {
    // Without this, `--token <value>` would produce two errors, the second quoting the token.
    const errors = errorsOf(['--token', SECRET]);

    expect(errors).toHaveLength(1);
  });

  it('does not echo a bare argument, which may be a token typed in the wrong place', () => {
    const errors = errorsOf([SECRET]).join('\n');

    expect(errors).toContain('Unexpected argument');
    expect(errors).not.toContain(SECRET);
  });

  it('rejects an unknown flag rather than silently doing nothing', () => {
    // A mistyped --norovo that was ignored would report Rovo expectations as failures on a site
    // that has no Rovo, and send the operator looking for a bug in the app.
    expect(errorsOf(['--norovo']).join('\n')).toContain("Unknown option '--norovo'");
    expect(errorsOf(['--no-rov']).join('\n')).toContain('Unknown option');
  });

  it('rejects a value flag with no value', () => {
    expect(errorsOf(['--site']).join('\n')).toContain("'--site' needs a value");
    expect(errorsOf(['--site', '--no-rovo']).join('\n')).toContain("'--site' needs a value");
  });

  it('reports every problem at once', () => {
    expect(errorsOf(['--nope', '--site'])).toHaveLength(2);
  });

  it('accepts -h and --help', () => {
    for (const flag of ['-h', '--help']) {
      const parsed = argsOf([flag]);

      expect(parsed.ok, flag).toBe(true);
      expect(parsed.ok && parsed.args.help, flag).toBe(true);
    }
  });
});

describe('smokeUsage', () => {
  it('names the environment variables and no credential flag', () => {
    const usage = smokeUsage();

    expect(usage).toContain(TOKEN_ENV_VAR);
    expect(usage).toContain(EMAIL_ENV_VAR);
    expect(usage).toContain(SITE_ENV_VAR);
    expect(usage).toMatch(/never accepted as an argument/i);
    expect(usage).not.toMatch(/--token|--password|--api-key/);
  });

  it('documents the two flags the tasks use, and says the run writes nothing', () => {
    const usage = smokeUsage();

    expect(usage).toContain('--site');
    expect(usage).toContain('--no-rovo');
    expect(usage).toMatch(/Reads only/i);
    expect(usage).toContain('npm run seed');
  });
});
