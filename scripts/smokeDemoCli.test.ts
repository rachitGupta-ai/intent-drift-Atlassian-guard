/**
 * The smoke test as a program (spec task 35.1, Req 22.4).
 *
 * `scripts/smoke-demo.ts` is spawned for real here, with `tsx`, in the cases that stop before the
 * first request: `--help`, a refused credential flag, and a missing environment variable. Those are
 * exactly the paths where a credential could be printed, and the only way to prove the printing
 * path — one `say` with a scrubber in front of it — is to run the program and read its output.
 *
 * No case here reaches the network. Credentials are validated before the first request, which is
 * also why an unconfigured run is cheap to test: it has nothing to send.
 *
 * The three checks the task asks about the report itself — passing on a correct site, failing on a
 * missing property, failing on a duplicated comment — are in `siteFacts.test.ts`, against a fake
 * site with a stubbed `fetch`.
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repoRoot = resolve(__dirname, '..');
const TSX = resolve(repoRoot, 'node_modules/.bin/tsx');
const ENTRY = 'scripts/smoke-demo.ts';

const TOKEN = 'ATATT3xFfGF0planted-cli-token-value-0123456789abcdef';
const EMAIL = 'demo.operator@example.com';

interface Run {
  readonly code: number;
  readonly output: string;
}

/**
 * Runs the entry point with a deliberately bare environment.
 *
 * `ATLASSIAN_*` is never inherited: a developer with a real token exported would otherwise have
 * this test try to reach their site.
 */
const run = (argv: readonly string[], environment: Readonly<Record<string, string>> = {}): Run => {
  try {
    return {
      code: 0,
      output: execFileSync(TSX, [ENTRY, ...argv], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: repoRoot, ...environment },
      }),
    };
  } catch (error: unknown) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };

    return {
      code: failure.status ?? 1,
      output: `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`,
    };
  }
};

describe('scripts/smoke-demo.ts', () => {
  it('prints the usage for --help and exits cleanly', () => {
    const result = run(['--help']);

    expect(result.code).toBe(0);
    expect(result.output).toContain('tsx scripts/smoke-demo.ts');
    expect(result.output).toContain('--no-rovo');
    expect(result.output).toContain('ATLASSIAN_API_TOKEN');
  });

  it('refuses a credential flag and prints neither the value nor a request', () => {
    const result = run(['--token', TOKEN]);

    expect(result.code).toBe(2);
    expect(result.output).toContain('is refused');
    expect(result.output).toContain('ATLASSIAN_API_TOKEN');
    expect(result.output).not.toContain(TOKEN);
  });

  it('does not echo a bare argument that might be a token', () => {
    const result = run([TOKEN]);

    expect(result.code).toBe(2);
    expect(result.output).toContain('Unexpected argument');
    expect(result.output).not.toContain(TOKEN);
  });

  it('names every missing variable at once, and prints no token on the way', () => {
    // A token in the environment with nothing else set: the run stops before any request, and the
    // value must not appear in the message that explains what is missing.
    const result = run([], { ATLASSIAN_API_TOKEN: TOKEN });

    expect(result.code).toBe(1);
    expect(result.output).toContain('Nothing was sent');
    expect(result.output).toContain('ATLASSIAN_EMAIL');
    expect(result.output).toContain('ATLASSIAN_SITE_URL');
    expect(result.output).not.toContain(TOKEN);
  });

  it('refuses a site that is not an https host, before sending anything', () => {
    const result = run(['--site', 'http://demo.atlassian.net/wiki'], {
      ATLASSIAN_API_TOKEN: TOKEN,
      ATLASSIAN_EMAIL: EMAIL,
    });

    expect(result.code).toBe(1);
    expect(result.output).toContain('https host');
    expect(result.output).not.toContain(TOKEN);
  });
}, 60_000);
