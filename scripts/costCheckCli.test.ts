/**
 * The cost check as a program (spec task 35.4, Req 6.5, 22.4).
 *
 * `scripts/cost-check.ts` is spawned for real here, with `tsx`, which is the only way to prove the
 * two claims that live in the entry point rather than in the pure modules:
 *
 * - **Everything printed goes through one filter.** A token is planted in three places at once —
 *   the environment, the export file, and the command line — and must appear in none of the
 *   output. The export is the interesting one: it is a pasted document whose contents are echoed
 *   into the report, and the report is meant to be pasted into
 *   `docs/verification/cost-check.md`. A secret-shaped string that travelled that route would end
 *   up committed.
 * - **The offline half really runs offline.** `--offline-only` is spawned with a bare environment
 *   and no network use of any kind, and must exit 0 having asserted `LLM_DAILY_CAP` and
 *   `COVERAGE_DETERMINISTIC_FALLBACK`. That also proves the import graph: `@forge/llm` throws
 *   `Forge runtime not found.` at import time outside the sandbox, so a stray convenience import
 *   anywhere under `scripts/` would make this fail rather than pass quietly.
 *
 * No case here reaches the network: the script makes no request at all, by construction.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = resolve(__dirname, '..');
const TSX = resolve(repoRoot, 'node_modules/.bin/tsx');
const ENTRY = 'scripts/cost-check.ts';

const TOKEN = 'ATATT3xFfGF0planted-cost-check-token-0123456789abcdef';

interface Run {
  readonly code: number;
  readonly output: string;
}

/**
 * Runs the entry point with a deliberately bare environment.
 *
 * `ATLASSIAN_*` is never inherited: this script reads no credential, and a developer with a real
 * token exported should not be able to make that statement untestable.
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

/** A `SpendUsageView` wrapped the way `exportUsageJson` returns it. */
const exportText = (overrides: Readonly<Record<string, unknown>> = {}): string =>
  JSON.stringify({
    ok: true,
    data: {
      generatedAt: '2026-03-31T18:04:11.000Z',
      json: JSON.stringify({
        environment: 'development',
        month: '2026-03',
        day: '2026-03-31',
        summary: {
          monthToDateUsd: 0.4213,
          reservedUsd: 0,
          budgetUsd: 15,
          callsTodayByInstall: { 'ari:cloud:jira::site/abc': 37 },
          rateSource: 'LIVE',
        },
        reservedUsd: 0,
        rateSource: 'LIVE',
        monthlyBudgetUsd: 15,
        dailyCallCap: 200,
        counterStore: 'SQL',
        shards: 1,
        maxReservationUsd: 0.0035,
        overshootBoundUsd: 0,
        warnings: [],
        ...overrides,
      }),
    },
  });

let workspace: string;
const pathTo = (name: string): string => join(workspace, name);

beforeAll(() => {
  workspace = mkdtempSync(join(tmpdir(), 'idg-cost-check-'));
  writeFileSync(pathTo('usage.json'), exportText(), 'utf8');
  writeFileSync(pathTo('malformed.json'), 'Month to date: $0.42', 'utf8');
  // An export that carries a secret-shaped string in a field the report echoes back.
  writeFileSync(
    pathTo('planted.json'),
    exportText({
      counterStore: 'SQL',
      warnings: [{ area: 'SPEND', message: `authorization: Bearer ${TOKEN}` }],
    }),
    'utf8',
  );
});

afterAll(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe('scripts/cost-check.ts', () => {
  it('prints the usage for --help and exits cleanly', () => {
    const result = run(['--help']);

    expect(result.code).toBe(0);
    expect(result.output).toContain('tsx scripts/cost-check.ts');
    expect(result.output).toContain('--console-usd');
    expect(result.output).toContain('--offline-only');
    expect(result.output).toContain('No credential is read');
  });

  it('runs the budget-exhausted half with no site and no credential', () => {
    const result = run(['--offline-only']);

    expect(result.code).toBe(0);
    expect(result.output).toContain('llmDailyCallCapPerInstall = 0');
    expect(result.output).toContain('LLM_DAILY_CAP');
    expect(result.output).toContain('COVERAGE_DETERMINISTIC_FALLBACK');
    expect(result.output).toContain('DETERMINISTIC');
    // The reconciliation half is skipped, not failed: it needs a live site.
    expect(result.output).toContain('[skip]');
    expect(result.output).toContain('The budget-exhausted demo path holds');
  });

  it('passes when the export and the console figure agree, reporting both in micro-dollars', () => {
    const result = run(['--export', pathTo('usage.json'), '--console-usd', '0.43']);

    expect(result.code).toBe(0);
    expect(result.output).toContain('$0.421300');
    expect(result.output).toContain('421300 micro-dollars');
    expect(result.output).toContain('$0.430000');
    expect(result.output).toContain('Both halves hold');
  });

  it('reads the export from stdin when no path is given', () => {
    const result = (() => {
      try {
        return {
          code: 0,
          output: execFileSync(TSX, [ENTRY, '--console-usd', '0.4213'], {
            cwd: repoRoot,
            encoding: 'utf8',
            input: exportText(),
            env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: repoRoot },
          }),
        };
      } catch (error: unknown) {
        const failure = error as { status?: number; stdout?: string; stderr?: string };
        return { code: failure.status ?? 1, output: `${failure.stdout ?? ''}\n${failure.stderr ?? ''}` };
      }
    })();

    expect(result.code).toBe(0);
    expect(result.output).toContain('ADMIN_RESULT');
    expect(result.output).toContain('Both halves hold');
  });

  it('fails with both figures when the two disagree beyond the tolerance', () => {
    const result = run([
      '--export',
      pathTo('usage.json'),
      '--console-usd',
      '2.50',
      '--tolerance-usd',
      '0.01',
    ]);

    expect(result.code).toBe(1);
    expect(result.output).toContain('$0.421300');
    expect(result.output).toContain('$2.500000');
    expect(result.output).toContain('counted less than the console billed');
    expect(result.output).toContain('At least one check failed');
  });

  it('rejects a malformed export clearly, and compares nothing', () => {
    const result = run(['--export', pathTo('malformed.json'), '--console-usd', '0.42']);

    expect(result.code).toBe(2);
    expect(result.output).toContain('The export could not be read. Nothing was compared.');
    expect(result.output).toContain('not valid JSON');
    expect(result.output).not.toContain('micro-dollars');
  });

  it('names the file it could not read, and nothing else about it', () => {
    const result = run(['--export', pathTo('absent.json'), '--console-usd', '0.42']);

    expect(result.code).toBe(2);
    expect(result.output).toContain('could not read');
    expect(result.output).toContain('absent.json');
  });

  it('refuses a credential flag and prints neither the value nor a comparison', () => {
    const result = run(['--console-usd', '0.42', '--token', TOKEN]);

    expect(result.code).toBe(2);
    expect(result.output).toContain('is refused');
    expect(result.output).toContain('needs no credential at all');
    expect(result.output).not.toContain(TOKEN);
  });

  it('does not echo a bare argument that might be a token', () => {
    const result = run([TOKEN]);

    expect(result.code).toBe(2);
    expect(result.output).toContain('Unexpected argument');
    expect(result.output).not.toContain(TOKEN);
  });

  it('prints no credential, from the environment, the export, or the command line', () => {
    // Planted in all three at once. The environment copy must not be read at all; the export copy
    // travels into a report line and is removed by the single output filter; the command-line copy
    // is refused before its value is read.
    const fromExport = run(['--export', pathTo('planted.json'), '--console-usd', '0.4213'], {
      ATLASSIAN_API_TOKEN: TOKEN,
      ATLASSIAN_EMAIL: 'demo.operator@example.com',
    });
    const fromFlag = run(['--console-usd', '0.42', `--api-key=${TOKEN}`], {
      ATLASSIAN_API_TOKEN: TOKEN,
    });

    expect(fromExport.output).not.toContain(TOKEN);
    expect(fromFlag.output).not.toContain(TOKEN);
    // The planted value was in a field the report echoes, so the report did handle it — it is the
    // filter that removed it, not the export being ignored.
    expect(fromExport.output).toContain('Admin page warning');
    expect(fromExport.output).toContain('REDACTED');
    expect(fromExport.output).not.toContain('demo.operator@example.com');
  });
}, 120_000);
