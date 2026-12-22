import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(__dirname, '..');
const read = (relativePath: string): string =>
  readFileSync(resolve(repoRoot, relativePath), 'utf8');

describe('project scaffold', () => {
  it('creates the directory layout the plan depends on', () => {
    const required = [
      'src/core',
      'src/adapters',
      'src/services',
      'src/surfaces',
      'src/index.ts',
      'static/panel',
      'static/dashboard',
      'static/admin',
      'resources',
      'test/arbitraries',
      'eval',
      'seed',
      'scripts',
      'docs',
    ];

    const missing = required.filter((path) => !existsSync(resolve(repoRoot, path)));
    expect(missing).toEqual([]);
  });

  it('pins every dependency to an exact version and targets Node 24', () => {
    const pkg = JSON.parse(read('package.json')) as {
      engines: { node: string };
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };

    expect(pkg.engines.node).toContain('24');

    const unpinned = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })
      .filter(([, version]) => !/^\d+\.\d+\.\d+$/.test(version))
      .map(([name]) => name);
    expect(unpinned).toEqual([]);

    for (const forgePackage of [
      '@forge/api',
      '@forge/resolver',
      '@forge/kvs',
      '@forge/sql',
      '@forge/llm',
      '@forge/events',
      '@forge/react',
      '@forge/bridge',
    ]) {
      expect(pkg.dependencies[forgePackage]).toBeDefined();
    }
    for (const toolPackage of ['typescript', 'vitest', 'fast-check', 'eslint']) {
      expect(pkg.devDependencies[toolPackage]).toBeDefined();
    }

    expect(Object.keys(pkg.scripts)).toEqual(
      expect.arrayContaining(['build', 'test', 'lint', 'eval', 'seed']),
    );
    expect(pkg.scripts.test).toContain('vitest');
  });
});

describe('src/core purity guard (Req 8.7)', () => {
  const probe = [
    "import { kvs } from '@forge/kvs';",
    'export const tick = () => Date.now() + Math.random() + kvs.hashCode;',
  ].join('\n');

  /** The three rules that carry Req 8.7; a file the guard reaches resolves all of them. */
  const PURITY_RULES = [
    'no-restricted-imports',
    'no-restricted-properties',
    'no-restricted-syntax',
  ] as const;

  /** Every `.ts` file the pure core currently holds, relative to the repo root. */
  const coreFiles = (): string[] => {
    const walk = (dir: string): string[] =>
      readdirSync(resolve(repoRoot, dir), { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? walk(`${dir}/${entry.name}`)
          : /\.(ts|mts|cts)$/.test(entry.name)
            ? [`${dir}/${entry.name}`]
            : [],
      );

    return walk('src/core').sort();
  };

  /** Each directory under `src/core`, so a new subdirectory is probed without editing this test. */
  const coreDirectories = (): string[] => [
    ...new Set(coreFiles().map((file) => file.slice(0, file.lastIndexOf('/')))),
  ];

  const lint = async (filePath: string): Promise<ESLint.LintResult> => {
    const eslint = new ESLint({ cwd: repoRoot });
    const [result] = await eslint.lintText(probe, { filePath });
    if (!result) throw new Error(`no lint result for ${filePath}`);
    return result;
  };

  it('rejects @forge imports, Date.now, and Math.random inside src/core', async () => {
    const result = await lint(resolve(repoRoot, 'src/core/_purity_probe.ts'));
    const ruleIds = result.messages.map((message) => message.ruleId);

    expect(ruleIds).toContain('no-restricted-imports');
    expect(ruleIds).toContain('no-restricted-properties');
    expect(
      result.messages.filter((message) => message.ruleId === 'no-restricted-properties'),
    ).toHaveLength(2);
  });

  it('rejects the same code in every subdirectory of src/core', async () => {
    // The rule is written as `src/core/**`, but the subdirectories it has to cover — `scoring/`,
    // `coverage/`, `spend/` — were added after it. A probe at the top level alone would still
    // pass if the glob were narrowed to `src/core/*`, so each directory is probed on its own.
    const directories = coreDirectories();
    expect(directories.length).toBeGreaterThan(1);

    for (const directory of directories) {
      const result = await lint(resolve(repoRoot, `${directory}/_purity_probe.ts`));
      const ruleIds = result.messages.map((message) => message.ruleId);

      expect(ruleIds, directory).toContain('no-restricted-imports');
      expect(ruleIds, directory).toContain('no-restricted-properties');
    }
  });

  it('applies all three purity rules to every file the core currently holds', async () => {
    const eslint = new ESLint({ cwd: repoRoot });
    const files = coreFiles();
    expect(files.length).toBeGreaterThan(0);

    const unguarded: string[] = [];

    for (const file of files) {
      const config = (await eslint.calculateConfigForFile(resolve(repoRoot, file))) as {
        rules?: Record<string, unknown>;
      };

      const missing = PURITY_RULES.filter((rule) => config.rules?.[rule] === undefined);
      if (missing.length > 0) {
        unguarded.push(`${file} (${missing.join(', ')})`);
      }
    }

    expect(unguarded).toEqual([]);
  });

  it('allows the same code outside src/core', async () => {
    const result = await lint(resolve(repoRoot, 'src/adapters/_purity_probe.ts'));
    const ruleIds = result.messages.map((message) => message.ruleId);

    expect(ruleIds).not.toContain('no-restricted-imports');
    expect(ruleIds).not.toContain('no-restricted-properties');
  });
});
