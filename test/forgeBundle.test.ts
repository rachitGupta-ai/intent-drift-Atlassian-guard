import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

/**
 * Guards what the Forge CLI's bundler needs from the repository (task 35.1).
 *
 * `forge deploy` bundles the functions and the UI Kit entries with ts-loader, and that loader
 * takes its settings from `<app>/tsconfig.json` with no override. A `noEmit: true` there made
 * the deploy fail with "TypeScript emitted no output for src/index.ts", and a missing `jsx`
 * setting fails every `static/*` entry with TS17004. `npm run build` stays a type check by
 * passing `--noEmit` on the command line instead.
 */
const repoRoot = resolve(__dirname, '..');

const loadCompilerOptions = (): ts.CompilerOptions => {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    resolve(repoRoot, 'tsconfig.json'),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
      },
    },
  );
  if (parsed === undefined) throw new Error('tsconfig.json did not parse');
  return parsed.options;
};

describe('Forge bundler requirements', () => {
  it('keeps tsconfig.json emit-capable, because the Forge CLI ts-loader reads it', () => {
    const options = loadCompilerOptions();
    expect(options.noEmit).not.toBe(true);
    expect(options.emitDeclarationOnly).not.toBe(true);
    expect(options.allowImportingTsExtensions).not.toBe(true);
  });

  it('sets a JSX mode so the UI Kit .tsx entries compile', () => {
    expect(loadCompilerOptions().jsx).toBe(ts.JsxEmit.React);
  });

  it('keeps `npm run build` a type check by passing --noEmit explicitly', () => {
    const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['build']).toBe('tsc -p tsconfig.json --noEmit');
  });

  it('emits JavaScript for the function entry point and a UI Kit entry', () => {
    const options = { ...loadCompilerOptions(), sourceMap: true };
    for (const entry of ['src/index.ts', 'static/panel/src/index.tsx']) {
      const file = resolve(repoRoot, entry);
      const program = ts.createProgram([file], options);
      const emitted: string[] = [];
      const result = program.emit(program.getSourceFile(file), (name) => {
        emitted.push(name);
      });
      expect(result.emitSkipped, `${entry} emit skipped`).toBe(false);
      expect(emitted.some((name) => name.endsWith('.js')), `${entry} emitted no .js`).toBe(true);
    }
  });

  it('points every manifest resource at a file or directory that exists', () => {
    const manifest = parse(readFileSync(resolve(repoRoot, 'manifest.yml'), 'utf8')) as {
      resources: { key: string; path: string }[];
    };
    const missing = manifest.resources.filter((r) => !existsSync(resolve(repoRoot, r.path)));
    expect(missing).toEqual([]);
  });
});
