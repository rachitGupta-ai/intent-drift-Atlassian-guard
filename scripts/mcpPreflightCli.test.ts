/**
 * The pre-flight check as a program (spec task 35.2, Req 17.1, 22.4).
 *
 * `scripts/mcp-preflight-check.ts` is spawned for real here, with `tsx`, in the cases that stop
 * before the first request: `--help`, a refused credential flag, an unregistered app id, a missing
 * access token, and absent fixtures. Those are exactly the paths where a credential could be
 * printed, and the only way to prove the printing path — one `say` with a scrubber in front of it —
 * is to run the program and read its output.
 *
 * **No case here reaches the network.** The endpoint, the token, and the fixtures are all validated
 * before the client connects, which is what makes an unconfigured run cheap to test: it has
 * nothing to send. The assertions about the report itself — the tool inventory, the envelope
 * reading, the Req 17.2-17.6 checks — are in `mcpPreflightChecks.test.ts` and
 * `mcpToolCalls.test.ts`, against a stated server.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PLACEHOLDER_APP_ID, appIdFrom } from './mcpManifest';
import { MCP_TOKEN_ENV_VAR } from './mcpPreflightArgs';

const repoRoot = resolve(__dirname, '..');
const TSX = resolve(repoRoot, 'node_modules/.bin/tsx');
const ENTRY = 'scripts/mcp-preflight-check.ts';

const TOKEN = 'ATATT3xFfGF0planted-mcp-cli-token-0123456789abcdef';
const REGISTERED_APP_ID = '7f3a1c04-91de-4b2a-8c65-0d1e2f3a4b5c';
/** A directory that does not exist, so the fixture absence path is deterministic. */
const NO_FIXTURES = 'seed/preflight-absent-for-this-test';

interface Run {
  readonly code: number;
  readonly output: string;
}

/**
 * Runs the entry point with a deliberately bare environment.
 *
 * `ATLASSIAN_*` is never inherited: a developer with a real consented session exported would
 * otherwise have this test try to reach their site.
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

describe('scripts/mcp-preflight-check.ts', () => {
  it('prints the usage for --help and exits cleanly', () => {
    const result = run(['--help']);

    expect(result.code).toBe(0);
    expect(result.output).toContain('tsx scripts/mcp-preflight-check.ts');
    expect(result.output).toContain('--tool-list-only');
    expect(result.output).toContain(MCP_TOKEN_ENV_VAR);
  });

  it('refuses a credential flag and prints neither the value nor a request', () => {
    const result = run(['--token', TOKEN]);

    expect(result.code).toBe(2);
    expect(result.output).toContain('is refused');
    expect(result.output).toContain(MCP_TOKEN_ENV_VAR);
    expect(result.output).not.toContain(TOKEN);
  });

  it('does not echo a bare argument that might be a token', () => {
    const result = run([TOKEN]);

    expect(result.code).toBe(2);
    expect(result.output).toContain('Unexpected argument');
    expect(result.output).not.toContain(TOKEN);
  });

  it('refuses the placeholder app id and names forge register, before anything is sent', () => {
    const result = run(['--app-id', PLACEHOLDER_APP_ID], { [MCP_TOKEN_ENV_VAR]: TOKEN });

    expect(result.code).toBe(1);
    expect(result.output).toContain('Nothing was sent');
    expect(result.output).toContain('forge register');
    expect(result.output).toContain(PLACEHOLDER_APP_ID);
    expect(result.output).not.toContain(TOKEN);
  });

  it('refuses the manifest app id while it is still the placeholder', () => {
    // Conditional, like `test/installDocs.test.ts`: the placeholder is meant to change once. Until
    // it does, a run with no flags must refuse rather than connect to someone else's namespace.
    const appId = appIdFrom(readFileSync(resolve(repoRoot, 'manifest.yml'), 'utf8'));

    if (appId !== PLACEHOLDER_APP_ID) {
      return; // registered: there is no placeholder left to refuse
    }

    const result = run([], { [MCP_TOKEN_ENV_VAR]: TOKEN });

    expect(result.code).toBe(1);
    expect(result.output).toContain('forge register');
    expect(result.output).toContain('not the whole');
  });

  it('refuses a non-https endpoint before building a transport for it', () => {
    const result = run(['--endpoint', `http://mcp.atlassian.com/forge/${REGISTERED_APP_ID}`], {
      [MCP_TOKEN_ENV_VAR]: TOKEN,
    });

    expect(result.code).toBe(1);
    expect(result.output).toContain('https');
    expect(result.output).not.toContain(TOKEN);
  });

  it('names the missing access token and says why it needs one', () => {
    const result = run(['--app-id', REGISTERED_APP_ID]);

    expect(result.code).toBe(1);
    expect(result.output).toContain('Nothing was sent');
    expect(result.output).toContain(MCP_TOKEN_ENV_VAR);
    expect(result.output).toContain('runs as the calling Atlassian user');
  });

  it('reports absent fixtures clearly, naming the seed run, and sends nothing', () => {
    // The fixtures are written by the first real seed run and are not committed, so their absence
    // is ordinary. It must read as a prerequisite, not as a crash or a failed assertion.
    const result = run(['--app-id', REGISTERED_APP_ID, '--fixtures', NO_FIXTURES], {
      [MCP_TOKEN_ENV_VAR]: TOKEN,
    });

    expect(result.code).toBe(1);
    expect(result.output).toContain('No pre-flight fixtures to replay');
    expect(result.output).toContain('Nothing was sent');
    expect(result.output).toContain('npm run seed');
    expect(result.output).toContain('--tool-list-only');
    expect(result.output).toContain(NO_FIXTURES);
    // The whole run held the token and never printed it.
    expect(result.output).not.toContain(TOKEN);
  });

  it('does not stack trace on a bad --fixtures path', () => {
    const result = run(['--app-id', REGISTERED_APP_ID, '--fixtures', NO_FIXTURES], {
      [MCP_TOKEN_ENV_VAR]: TOKEN,
    });

    expect(result.output).not.toContain('at Object.');
    expect(result.output).not.toContain('ENOENT');
    expect(result.output).not.toContain('node:internal');
  });
}, 90_000);
