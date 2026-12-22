/**
 * The deploy script's guards and its command order (spec task 35.1, Req 21.4, 22.2).
 *
 * `scripts/deploy-demo.sh` is run for real here, in a temporary directory, with `npm` and `forge`
 * replaced by stubs on `PATH` that record their arguments to a log file. That is the only way to
 * test a shell script's control flow honestly — extracting the guards into a second copy would
 * test the copy — and it is safe because neither stub is the real tool: nothing is built, nothing
 * is deployed, and no site is contacted.
 *
 * The script resolves the repository from its own location (`dirname $0/..`), so copying it into
 * `$TMP/scripts/` makes `$TMP` the repository, with whatever `manifest.yml` the test puts there.
 * That is what lets the placeholder-app-id guard be tested both ways without a test-only
 * environment variable in the script.
 *
 * Two things the tests are watching for beyond "does it work":
 *
 * - **A guard must fail before anything runs.** A placeholder app id discovered after `npm test`
 *   has already run has cost a full build; discovered after `forge deploy`, it has deployed to an
 *   app nobody can install. So the tests assert the stub log is *empty* when a guard fires.
 * - **No message may echo a value that could be a credential.** The Forge CLI brings its own
 *   token; this script neither wants nor accepts one, and an argument it does not recognise is
 *   reported by name only when the name is shaped like an option.
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = resolve(__dirname, '..');
const SCRIPT = resolve(repoRoot, 'scripts/deploy-demo.sh');

const PLACEHOLDER_APP_ID = 'ari:cloud:ecosystem::app/00000000-0000-0000-0000-000000000000';
const REGISTERED_APP_ID = 'ari:cloud:ecosystem::app/1f8e4b2a-7c3d-4e5f-9a0b-1c2d3e4f5a6b';
const SITE = 'idg-demo.atlassian.net';
const SECRET = 'ATATT3xFfGF0planted-deploy-token-0123456789abcdef';

const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

interface Fixture {
  readonly root: string;
  readonly script: string;
  readonly logPath: string;
  readonly binDirectory: string;
}

interface FixtureOptions {
  /** The `app.id` line to write into the fake manifest. Omit for no manifest at all. */
  readonly appId?: string | null;
  /** Commands the stubs should fail on, e.g. `{ forge: 'deploy' }`. */
  readonly failOn?: Readonly<Record<string, string>>;
  /** Tools to leave off PATH, so the tooling guard can be tested. */
  readonly without?: readonly string[];
  /**
   * How `forge install --upgrade` behaves. `installed` (the default) succeeds. `fresh` fails the
   * way the real CLI does on a site with no installation yet, and the plain `forge install` then
   * succeeds. `broken` fails for an unrelated reason, so the fallback must not run.
   */
  readonly upgrade?: 'installed' | 'fresh' | 'broken';
  /** Make the plain (first) `forge install` fail, on a `fresh` site. */
  readonly plainInstallFails?: boolean;
}

/**
 * A throwaway repository: the real script, a fake manifest, and stub tools.
 *
 * The stubs append their whole argument list to one log file, so the test can assert the order of
 * the commands as well as which ones ran.
 */
const fixture = (options: FixtureOptions = {}): Fixture => {
  const root = mkdtempSync(join(tmpdir(), 'idg-deploy-'));
  temporaryDirectories.push(root);

  mkdirSync(join(root, 'scripts'), { recursive: true });
  const script = join(root, 'scripts', 'deploy-demo.sh');
  cpSync(SCRIPT, script);
  chmodSync(script, 0o755);

  if (options.appId !== null) {
    writeFileSync(
      join(root, 'manifest.yml'),
      ['app:', `  id: ${options.appId ?? REGISTERED_APP_ID}`, '  runtime:', '    name: nodejs22.x', ''].join(
        '\n',
      ),
      'utf8',
    );
  }

  const binDirectory = join(root, 'bin');
  mkdirSync(binDirectory, { recursive: true });
  const logPath = join(root, 'commands.log');

  for (const tool of ['npm', 'forge']) {
    if ((options.without ?? []).includes(tool)) {
      continue;
    }
    const failWhen = options.failOn?.[tool];
    const installBehaviour =
      tool !== 'forge'
        ? []
        : [
            'if [ "$1" = "install" ]; then',
            '  case " $* " in',
            '    *" --upgrade "*)',
            ...(options.upgrade === 'fresh'
              ? [
                  `      printf '%s\\n' "Error: Could not find an installation for the provided Atlassian app" >&2`,
                  '      exit 1',
                ]
              : options.upgrade === 'broken'
                ? [`      printf '%s\\n' "Error: not logged in" >&2`, '      exit 9']
                : ['      exit 0']),
            '      ;;',
            '    *)',
            ...(options.plainInstallFails === true
              ? [`      printf '%s\\n' "Error: first install refused" >&2`, '      exit 8']
              : ['      exit 0']),
            '      ;;',
            '  esac',
            'fi',
          ];
    const stub = [
      '#!/usr/bin/env bash',
      `printf '%s\\n' "${tool} $*" >> "${logPath}"`,
      ...(failWhen === undefined
        ? []
        : [`if [ "$1" = "${failWhen}" ]; then printf '%s\\n' "${tool} ${failWhen} failed" >&2; exit 7; fi`]),
      ...installBehaviour,
      'exit 0',
      '',
    ].join('\n');

    const path = join(binDirectory, tool);
    writeFileSync(path, stub, 'utf8');
    chmodSync(path, 0o755);
  }

  return { root, script, logPath, binDirectory };
};

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Commands the stubs recorded, in order. */
  readonly commands: readonly string[];
}

/**
 * Runs the script. Standard input is a pipe rather than a terminal, which is what makes the
 * "no terminal to ask on" branch reachable from a test.
 */
const runScript = (
  item: Fixture,
  argv: readonly string[] = [],
  environment: Readonly<Record<string, string>> = {},
): Run => {
  let code = 0;
  let stdout: string;
  let stderr = '';

  try {
    stdout = execFileSync('bash', [item.script, ...argv], {
      cwd: item.root,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: `${item.binDirectory}:/usr/bin:/bin`,
        HOME: item.root,
        ...environment,
      },
    });
  } catch (error: unknown) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    code = failure.status ?? 1;
    stdout = failure.stdout ?? '';
    stderr = failure.stderr ?? '';
  }

  const commands = existsSync(item.logPath)
    ? readFileSync(item.logPath, 'utf8').split('\n').filter((line) => line.length > 0)
    : [];

  return { code, stdout, stderr, commands };
};

/* -------------------------------------------------------------------------- */
/* The guards                                                                 */
/* -------------------------------------------------------------------------- */

describe('the $DEMO_SITE guard', () => {
  it('fails, names the variable, and runs nothing when it is not set', () => {
    const run = runScript(fixture(), ['--mcp-tools-enabled']);

    expect(run.code).toBe(3);
    expect(run.stderr).toContain('DEMO_SITE is not set');
    expect(run.stderr).toContain('export DEMO_SITE=your-site.atlassian.net');
    // Nothing was built and nothing was deployed: the guard is before the work, not after it.
    expect(run.commands).toEqual([]);
  });

  it('fails on a value that is not a bare host, without printing the value', () => {
    // A malformed site may be a URL carrying `user:password@`, so the message names the variable
    // and not its contents.
    for (const site of [
      'https://demo.atlassian.net/wiki/home',
      'operator:hunter2@demo.atlassian.net',
      `demo.atlassian.net?token=${SECRET}`,
      'localhost',
    ]) {
      const run = runScript(fixture(), ['--mcp-tools-enabled'], { DEMO_SITE: site });

      expect(run.code, site).toBe(3);
      expect(run.commands, site).toEqual([]);
      expect(run.stderr, site).not.toContain(site);
      expect(run.stderr, site).not.toContain(SECRET);
    }
  });

  it('rejects an http site', () => {
    const run = runScript(fixture(), ['--mcp-tools-enabled'], {
      DEMO_SITE: 'http://demo.atlassian.net',
    });

    expect(run.code).toBe(3);
    expect(run.stderr).toContain('https');
    expect(run.commands).toEqual([]);
  });

  it('accepts the https URL form and installs against the bare host', () => {
    const item = fixture();
    const run = runScript(item, ['--mcp-tools-enabled'], { DEMO_SITE: `https://${SITE}/` });

    expect(run.code).toBe(0);
    expect(run.commands).toContain(
      `forge install --upgrade --site ${SITE} --product jira -e development --confirm-scopes --non-interactive`,
    );
  });
});

describe('the placeholder app id guard', () => {
  it('fails with the registration command, and runs nothing, while the placeholder is there', () => {
    const run = runScript(fixture({ appId: PLACEHOLDER_APP_ID }), ['--mcp-tools-enabled'], {
      DEMO_SITE: SITE,
    });

    expect(run.code).toBe(4);
    expect(run.stderr).toContain('placeholder app id');
    expect(run.stderr).toContain(PLACEHOLDER_APP_ID);
    expect(run.stderr).toContain('forge register');
    expect(run.stderr).toContain('docs/install.md');
    // The first thing that would go wrong on a real run, caught before the first command.
    expect(run.commands).toEqual([]);
  });

  it('proceeds once the id has been registered', () => {
    const run = runScript(fixture({ appId: REGISTERED_APP_ID }), ['--mcp-tools-enabled'], {
      DEMO_SITE: SITE,
    });

    expect(run.code).toBe(0);
    expect(run.stdout).toContain(REGISTERED_APP_ID);
  });

  it('fails when the manifest is missing or carries no app id', () => {
    const absent = runScript(fixture({ appId: null }), ['--mcp-tools-enabled'], { DEMO_SITE: SITE });
    expect(absent.code).toBe(4);
    expect(absent.stderr).toContain('no manifest');

    const item = fixture();
    writeFileSync(join(item.root, 'manifest.yml'), 'app:\n  runtime:\n    name: nodejs22.x\n', 'utf8');
    const unregistered = runScript(item, ['--mcp-tools-enabled'], { DEMO_SITE: SITE });
    expect(unregistered.code).toBe(4);
    expect(unregistered.stderr).toContain('forge register');
  });

  it('matches the placeholder the committed manifest still carries', () => {
    // The guard is only meaningful while it describes the real manifest. Once `forge register` has
    // rewritten app.id this assertion stands down, the same way the installDocs checks do.
    const manifest = readFileSync(resolve(repoRoot, 'manifest.yml'), 'utf8');
    const appId = /\n {2}id: (ari:cloud:ecosystem::app\/[0-9a-f-]{36})/.exec(manifest)?.[1];

    expect(appId).toBeDefined();
    if (appId !== PLACEHOLDER_APP_ID) {
      return; // registered: there is no placeholder left to guard against
    }

    const script = readFileSync(SCRIPT, 'utf8');
    expect(script).toContain(PLACEHOLDER_APP_ID);
  });
});

describe('the other guards', () => {
  it('refuses a credential-shaped argument without echoing its value', () => {
    for (const argv of [['--token', SECRET], [`--api-key=${SECRET}`], ['--password', SECRET]]) {
      const run = runScript(fixture(), argv, { DEMO_SITE: SITE });

      expect(run.code, argv.join(' ')).toBe(2);
      expect(run.stderr, argv.join(' ')).toContain('is refused');
      expect(run.stderr, argv.join(' ')).not.toContain(SECRET);
      expect(run.commands, argv.join(' ')).toEqual([]);
    }
  });

  it('does not echo an unrecognised argument that is not shaped like an option', () => {
    const run = runScript(fixture(), [SECRET], { DEMO_SITE: SITE });

    expect(run.code).toBe(2);
    expect(run.stderr).toContain('<not shown>');
    expect(run.stderr).not.toContain(SECRET);
  });

  it('names an unknown option, which is safe to repeat', () => {
    const run = runScript(fixture(), ['--produce'], { DEMO_SITE: SITE });

    expect(run.code).toBe(2);
    expect(run.stderr).toContain("unknown option '--produce'");
  });

  it('fails when forge is not installed', () => {
    const run = runScript(fixture({ without: ['forge'] }), ['--mcp-tools-enabled'], {
      DEMO_SITE: SITE,
    });

    expect(run.code).toBe(5);
    expect(run.stderr).toContain('forge is not on PATH');
    expect(run.stderr).toContain('@forge/cli');
    expect(run.commands).toEqual([]);
  });

  it('prints the usage and exits cleanly for --help, before any guard', () => {
    const run = runScript(fixture(), ['--help']);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain('DEMO_SITE');
    expect(run.stdout).toContain('--mcp-tools-enabled');
    expect(run.stdout).not.toMatch(/--token|--password|--api-key/);
    expect(run.commands).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* The command sequence                                                       */
/* -------------------------------------------------------------------------- */

describe('the command sequence', () => {
  it('runs build, test, lint, deploy, then Jira and Confluence, in that order', () => {
    const run = runScript(fixture(), ['--mcp-tools-enabled'], { DEMO_SITE: SITE });

    expect(run.code).toBe(0);
    expect(run.commands).toEqual([
      'npm run build',
      'npm test',
      'forge lint',
      'forge deploy -e development',
      `forge install --upgrade --site ${SITE} --product jira -e development --confirm-scopes --non-interactive`,
      `forge install --upgrade --site ${SITE} --product confluence -e development --confirm-scopes --non-interactive`,
    ]);
  });

  it('stops at the first non-zero exit', () => {
    // Each of these is the end of the run: there is no point deploying a build that failed, or
    // installing a deploy that did not happen.
    const cases = [
      { failOn: { npm: 'run' }, ran: ['npm run build'] },
      { failOn: { forge: 'lint' }, ran: ['npm run build', 'npm test', 'forge lint'] },
      {
        failOn: { forge: 'deploy' },
        ran: ['npm run build', 'npm test', 'forge lint', 'forge deploy -e development'],
      },
    ] as const;

    for (const { failOn, ran } of cases) {
      const run = runScript(fixture({ failOn }), ['--mcp-tools-enabled'], { DEMO_SITE: SITE });
      const label = JSON.stringify(failOn);

      expect(run.code, label).toBe(7);
      expect(run.commands, label).toEqual(ran);
    }
  });

  it('never reaches the Confluence install when the Jira install fails', () => {
    const run = runScript(fixture({ failOn: { forge: 'install' } }), ['--mcp-tools-enabled'], {
      DEMO_SITE: SITE,
    });

    expect(run.code).toBe(7);
    expect(run.commands.filter((command) => command.includes('--product'))).toEqual([
      `forge install --upgrade --site ${SITE} --product jira -e development --confirm-scopes --non-interactive`,
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* Fresh site versus already-installed site                                   */
/* -------------------------------------------------------------------------- */

describe('installing on a fresh site and on an already-installed one', () => {
  const upgrade = (product: string): string =>
    `forge install --upgrade --site ${SITE} --product ${product} -e development --confirm-scopes --non-interactive`;
  const plain = (product: string): string =>
    `forge install --site ${SITE} --product ${product} -e development --confirm-scopes --non-interactive`;
  const installs = (run: Run): readonly string[] =>
    run.commands.filter((command) => command.startsWith('forge install'));

  it('uses only the upgrade when the app is already installed', () => {
    const run = runScript(fixture({ upgrade: 'installed' }), ['--mcp-tools-enabled'], {
      DEMO_SITE: SITE,
    });

    expect(run.code).toBe(0);
    expect(installs(run)).toEqual([upgrade('jira'), upgrade('confluence')]);
  });

  it('falls back to the plain install, per product, when there is no installation yet', () => {
    const run = runScript(fixture({ upgrade: 'fresh' }), ['--mcp-tools-enabled'], {
      DEMO_SITE: SITE,
    });

    expect(run.code).toBe(0);
    expect(installs(run)).toEqual([
      upgrade('jira'),
      plain('jira'),
      upgrade('confluence'),
      plain('confluence'),
    ]);
    expect(run.stdout).toContain('first install');
    // The forge error is shown, not swallowed, and the run still ends cleanly.
    expect(run.stdout).toContain('Could not find an installation');
  });

  it('passes --confirm-scopes and --non-interactive on every install, so nothing can prompt', () => {
    for (const mode of ['installed', 'fresh'] as const) {
      const run = runScript(fixture({ upgrade: mode }), ['--mcp-tools-enabled'], { DEMO_SITE: SITE });

      expect(run.code, mode).toBe(0);
      for (const command of installs(run)) {
        expect(command, mode).toContain('--confirm-scopes');
        expect(command, mode).toContain('--non-interactive');
      }
    }
  });

  it('ends the run, without a fallback, when the upgrade fails for another reason', () => {
    const run = runScript(fixture({ upgrade: 'broken' }), ['--mcp-tools-enabled'], {
      DEMO_SITE: SITE,
    });

    expect(run.code).toBe(9);
    expect(installs(run)).toEqual([upgrade('jira')]);
  });

  it('ends the run with the exit code of a failed first install, and never reaches Confluence', () => {
    const run = runScript(fixture({ upgrade: 'fresh', plainInstallFails: true }), ['--mcp-tools-enabled'], {
      DEMO_SITE: SITE,
    });

    expect(run.code).toBe(8);
    expect(installs(run)).toEqual([upgrade('jira'), plain('jira')]);
  });

  it('does the Jira first install, then stops for the MCP step, on a fresh site', () => {
    const run = runScript(fixture({ upgrade: 'fresh' }), [], { DEMO_SITE: SITE });

    expect(run.code).toBe(6);
    expect(installs(run)).toEqual([upgrade('jira'), plain('jira')]);
    // The suggested Confluence command is the first install, not an upgrade of nothing.
    expect(run.stderr).toContain(
      `forge install --site ${SITE} --product confluence -e development --confirm-scopes`,
    );
    expect(run.stderr).not.toContain('--upgrade');
  });
});

/* -------------------------------------------------------------------------- */
/* The install order the documentation depends on                             */
/* -------------------------------------------------------------------------- */

describe('the external MCP tools step', () => {
  it('stops between the two installs when there is no terminal to ask on', () => {
    // Enabling external MCP tools fails once the app is connected to both products, so continuing
    // past this point unasked would break the thing the step exists for.
    const run = runScript(fixture(), [], { DEMO_SITE: SITE });

    expect(run.code).toBe(6);
    expect(run.commands).toEqual([
      'npm run build',
      'npm test',
      'forge lint',
      'forge deploy -e development',
      `forge install --upgrade --site ${SITE} --product jira -e development --confirm-scopes --non-interactive`,
    ]);
    expect(run.stderr).toContain('external MCP tools');
    expect(run.stderr).toContain('Jira-only');
    expect(run.stderr).toContain('--mcp-tools-enabled');
    expect(run.stderr).toContain(`--product confluence -e development`);
  });

  it('continues past it with --no-mcp-pause, for a site where MCP is not demonstrated', () => {
    const run = runScript(fixture(), ['--no-mcp-pause'], { DEMO_SITE: SITE });

    expect(run.code).toBe(0);
    expect(run.commands).toContain(
      `forge install --upgrade --site ${SITE} --product confluence -e development --confirm-scopes --non-interactive`,
    );
    expect(run.stdout).toContain('--no-mcp-pause');
  });

  it('keeps the order docs/install.md describes', () => {
    // The script and the document have to agree, because the order is the part a reader is most
    // likely to assume is cosmetic.
    const install = readFileSync(resolve(repoRoot, 'docs/install.md'), 'utf8');
    const jiraFirst = install.indexOf('--product jira');
    const confluenceSecond = install.indexOf('--product confluence');

    expect(jiraFirst).toBeGreaterThan(-1);
    expect(confluenceSecond).toBeGreaterThan(jiraFirst);
    expect(install).toMatch(/Enable external MCP tools now/i);

    const script = readFileSync(SCRIPT, 'utf8');
    expect(script.indexOf('--product jira')).toBeLessThan(script.indexOf('--product confluence'));
    expect(script).toContain('docs/install.md');
  });

  it('tells the operator what to run next, including the smoke test', () => {
    const run = runScript(fixture(), ['--mcp-tools-enabled'], { DEMO_SITE: SITE });

    expect(run.stdout).toContain('npm run seed');
    expect(run.stdout).toContain('scripts/smoke-demo.ts');
    expect(run.stdout).toContain('**/auth/**');
  });
});
