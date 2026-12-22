import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PANEL_BUDGET_CEILING_MS, defaultConfiguration } from '../src/core/config';
import { GATE_REASON_CODES } from '../src/core/gate';
import {
  AUTHORSHIP_TYPES,
  COMPLETENESS_CATEGORIES,
  COMPLETENESS_STATES,
  COVERAGE_PROVIDER_KINDS,
  OMISSION_REASONS,
  REASON_CODES,
} from '../src/core/types';
import { ACTION_ERROR_CODES } from '../src/surfaces/actions/invocation';

/**
 * Keeps `README.md`, `docs/install.md`, and `docs/walkthrough.md` honest about the app they
 * describe (Req 17.7, 21.4, 22.2).
 *
 * These three documents are what a judge reads before approving an install, and they make claims
 * no reader can check: that the manifest requests exactly these scopes and no others, that the
 * quoted thresholds and caps are the ones an installation actually starts with, that the four tools
 * named are the four that exist, and that the limitations listed are the ones the container reports
 * at runtime. A document that overstates any of those is worse than no document — the reader finds
 * out by being surprised in front of an audience.
 *
 * So the checks here are all of the same kind: a claim in prose against the artefact that decides
 * it. `manifest.yml` for scopes, modules, and the open deploy items; `src/core/config.ts` for every
 * number; `src/container.ts` for the gap inventory; `src/core/types.ts` for the refusal vocabulary;
 * `package.json` for the commands; and the adapter sources for the `asUser()` claim.
 *
 * Three assertions are deliberately conditional, because the thing they guard is *meant* to change
 * once: the placeholder app id, the staged `app.rovo` block, and the undecided pull-request scope.
 * Each one holds the documentation to the manifest's current state — while the manifest still
 * carries the placeholder, the docs must flag it; once `forge register` has rewritten it, the
 * assertion stands down rather than demanding the docs keep warning about a solved problem.
 *
 * Deliberately not checked: anything about `docs/mcp/`, which `test/mcpDocs.test.ts` owns, and the
 * numbers `npm run eval` reports, which `eval/harness.test.ts` owns. What is checked here is the
 * *status* these documents claim for `npm run eval` and `npm run seed` — both implemented at spec
 * tasks 31 and 32, but only one of them ever run outside a fake — and that neither script may
 * reach the composition root.
 */

const repoRoot = resolve(__dirname, '..');
const read = (relativePath: string): string =>
  readFileSync(resolve(repoRoot, relativePath), 'utf8');

const manifest = read('manifest.yml');
const readme = read('README.md');
const install = read('docs/install.md');
const walkthrough = read('docs/walkthrough.md');
const container = read('src/container.ts');

/** The docs are hard-wrapped, so phrase assertions run against a single-space form. */
const flat = (text: string): string => text.replace(/\s+/g, ' ');

const DOCS = [
  { label: 'README.md', text: readme },
  { label: 'docs/install.md', text: install },
  { label: 'docs/walkthrough.md', text: walkthrough },
] as const;

const cfg = defaultConfiguration();

/** The public repository the submission points at. */
const REPOSITORY_URL = 'https://github.com/rachitGupta-ai/intent-drift-Atlassian-guard';

/** The way every millisecond figure is written in the docs: `20 000 ms`. */
const ms = (value: number): string => `${value.toLocaleString('en-US').replace(/,/g, ' ')} ms`;

/* -------------------------------------------------------------------------- */
/* Manifest readers                                                           */
/* -------------------------------------------------------------------------- */

/** The `permissions:` block, which ends where the top-level `modules:` key begins. */
const permissionsSection = (): string => {
  const start = manifest.indexOf('\npermissions:');
  if (start < 0) throw new Error('no permissions block in manifest.yml');

  const rest = manifest.slice(start + 1);
  const end = rest.indexOf('\nmodules:');

  return end < 0 ? rest : rest.slice(0, end);
};

/**
 * The scopes the manifest actually declares.
 *
 * A commented candidate (`#   - read:dev-info:jira`) cannot match: the pattern requires the list
 * dash to follow whitespace directly, so a `#` in front of it takes the line out.
 */
const declaredScopes = (): readonly string[] => [
  ...new Set(
    [...permissionsSection().matchAll(/\n {4}- ([a-z][a-z0-9:.-]*[a-z0-9])\s*(?:#.*)?$/gm)].flatMap(
      ([, scope]) => scope ?? [],
    ),
  ),
];

/** The two candidates for pull-request metadata, staged as comments and declared by neither. */
const PENDING_SCOPE_CANDIDATES = ['read:dev-info:jira', 'read:graph:pull-request:external'] as const;

/**
 * Every scope-shaped token in a document.
 *
 * A wildcard reference (`read:graph:*`, used in prose for "the per-object graph scopes") is removed
 * first: it names a family rather than a scope, and a partial match on it would read as an
 * undeclared scope.
 */
const scopeTokensIn = (text: string): readonly string[] => [
  ...new Set(
    text
      .replace(/\b(?:read|write|storage|delete|manage):[a-z0-9:.-]*\*/g, ' ')
      .match(/\b(?:read|write|storage|delete|manage):[a-z0-9][a-z0-9:.-]*[a-z0-9]\b/g) ?? [],
  ),
];

/** `key` to `name` for each `action` module entry (the `function:` line disambiguates the agent). */
const actionNamesByKey = (): ReadonlyMap<string, string> => {
  const entries = new Map<string, string>();
  const pattern = /- key: ([a-z][a-z0-9-]*)\s*\n\s+name: ([a-z][a-z0-9_]*)\s*\n\s+function: /g;
  for (const [, key, name] of manifest.matchAll(pattern)) {
    if (key !== undefined && name !== undefined) entries.set(key, name);
  }
  return entries;
};

/** The action keys the single `rovo:mcp` module exposes as tools. */
const mcpToolKeys = (): readonly string[] => {
  const start = manifest.indexOf('- key: idg-mcp\n');
  if (start < 0) throw new Error('no idg-mcp module in manifest.yml');

  const keys: string[] = [];
  for (const line of manifest.slice(manifest.indexOf('tools:', start)).split('\n').slice(1)) {
    const match = /^\s+- ([a-z][a-z0-9-]*)\s*$/.exec(line);
    if (match?.[1] === undefined) break;
    keys.push(match[1]);
  }
  return keys;
};

const toolNames = (): readonly string[] =>
  mcpToolKeys().flatMap((key) => actionNamesByKey().get(key) ?? []);

/* -------------------------------------------------------------------------- */
/* Source readers                                                            */
/* -------------------------------------------------------------------------- */

/** The `ContainerGap.id` values `createContainer` can report (`src/container.ts`). */
const gapIds = (): readonly string[] => {
  const start = container.indexOf('const gaps: readonly ContainerGap[]');
  if (start < 0) throw new Error('no gaps array in src/container.ts');

  return [...container.slice(start).matchAll(/\n\s+id: '([A-Z][A-Z0-9_]*)'/g)].flatMap(
    ([, id]) => id ?? [],
  );
};

/** A TypeScript source with its comments removed, so a claim is read from code only. */
const codeOf = (relativePath: string): string =>
  read(relativePath)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');

/** Every `.ts` file under a repo-relative directory, recursively, repo-relative and sorted. */
const typescriptFilesIn = (relativeDirectory: string): readonly string[] => {
  const found: string[] = [];

  for (const entry of readdirSync(resolve(repoRoot, relativeDirectory)).sort()) {
    const path = `${relativeDirectory}/${entry}`;

    if (statSync(resolve(repoRoot, path)).isDirectory()) {
      found.push(...typescriptFilesIn(path));
    } else if (entry.endsWith('.ts')) {
      found.push(path);
    }
  }

  return found;
};

/** Every uppercase SNAKE_CASE token in a document — the app's enums and reason codes. */
const upperTokensIn = (text: string): readonly string[] => [
  ...new Set(text.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) ?? []),
];

/* -------------------------------------------------------------------------- */
/* Scopes (Req 22.2)                                                          */
/* -------------------------------------------------------------------------- */

describe('documented scopes and manifest (Req 22.2)', () => {
  it('documents every scope the manifest declares', () => {
    const declared = declaredScopes();
    expect(declared.length).toBeGreaterThan(0);

    const undocumented = declared.filter((scope) => !install.includes(scope));
    expect(undocumented, 'docs/install.md').toEqual([]);
  });

  it('names no scope the manifest does not declare', () => {
    // A document listing a scope the app never requests misleads the admin who approves the
    // install; one omitting a scope it does request misleads them more.
    const allowed = [...declaredScopes(), ...PENDING_SCOPE_CANDIDATES];
    const invented = scopeTokensIn(install).filter((scope) => !allowed.includes(scope));

    expect(invented, 'docs/install.md').toEqual([]);
  });

  it('maps every declared scope to a requirement in the scope table', () => {
    // The scope table's third column is the Req 22.2 obligation: each scope mapped to a
    // requirement that uses it. A row added without one would pass the two checks above.
    for (const scope of declaredScopes()) {
      const row = new RegExp(
        `\\n\\| \`${scope.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\` \\|[^\\n]*\\| [0-9]`,
      );
      expect(install, scope).toMatch(row);
    }
  });

  it('states what is deliberately not requested, and the manifest still omits it', () => {
    // Declarations only: the manifest's own comments explain each absence, so a text search for
    // the term would match the explanation rather than a module or a scope.
    expect(manifest).not.toMatch(/\n {4}- (?:read|write|admin):[a-z-]*bitbucket/);
    expect(manifest).not.toMatch(/\n {2}graph:connector:/);
    expect(manifest).not.toMatch(/\n {2}external:/);
    expect(manifest).not.toMatch(/\n {2}licensing:/);

    const flatInstall = flat(install);
    expect(flatInstall).toContain('graph:connector');
    expect(flatInstall).toContain('permissions.external.fetch');
    expect(flatInstall).toMatch(/no outbound network calls at all/i);
    expect(flatInstall).toMatch(/Bitbucket workspace scope/);
    expect(flatInstall).toMatch(/`licensing` entry/);
  });
});

/* -------------------------------------------------------------------------- */
/* Every Jira and Confluence call runs as the user (Req 1.2, 22.1)            */
/* -------------------------------------------------------------------------- */

describe('the as-the-user claim (Req 1.2, 22.1)', () => {
  it('is made in the docs', () => {
    expect(flat(readme)).toMatch(/runs as the user/i);
    expect(readme).toContain('asUser()');
    expect(readme).toContain('asApp()');
    expect(flat(install)).toMatch(/Every Jira, Confluence, and Teamwork Graph call is made with `asUser\(\)`/);
  });

  it('is true of the adapters that reach Jira, Confluence, and the Teamwork Graph', () => {
    // Comments are stripped, so this reads the calls rather than the prose about them. A single
    // `asApp()` anywhere here would make the sentence above a lie in the one place it matters.
    for (const path of [
      'src/adapters/jira/jiraClient.ts',
      'src/adapters/confluence/confluenceClient.ts',
      'src/adapters/twg/twgClient.ts',
    ]) {
      const code = codeOf(path);

      expect(code, path).toContain('asUser');
      expect(code, path).not.toContain('asApp');
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Surfaces, actions, and the one MCP module                                  */
/* -------------------------------------------------------------------------- */

describe('documented surfaces and tools', () => {
  it('names every surface module the manifest declares', () => {
    for (const moduleKey of [
      'jira:issuePanel',
      'jira:globalPage',
      'jira:adminPage',
      'rovo:agent',
      'rovo:mcp',
    ]) {
      expect(manifest, moduleKey).toContain(`\n  ${moduleKey}:`);
      expect(readme, moduleKey).toContain(moduleKey);
    }
  });

  it('documents the four tools the single MCP module exposes, and invents none', () => {
    const names = toolNames();
    expect(names).toHaveLength(4);
    expect(manifest.match(/\n {2}rovo:mcp:/g)).toHaveLength(1);

    const unmentioned = names.filter((name) => !readme.includes(name));
    expect(unmentioned, 'README.md').toEqual([]);

    // The only lowercase snake_case tokens these documents may use are the tool names the
    // manifest exposes — an invented `approve_verdict` would be caught here.
    for (const { label, text } of DOCS) {
      const tokens = [...new Set(text.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) ?? [])];
      expect(
        tokens.filter((token) => !names.includes(token)),
        label,
      ).toEqual([]);
    }
  });

  it('states that nothing exposed can approve or mutate a contract (Req 16.8)', () => {
    const creates = [...manifest.matchAll(/- key: ([a-z][a-z0-9-]*)[\s\S]*?actionVerb: ([A-Z]+)/g)]
      .filter(([, , verb]) => verb !== 'GET')
      .flatMap(([, key]) => key ?? []);
    expect(creates).toEqual(['request-approval']);

    const flatReadme = flat(readme);
    expect(flatReadme).toMatch(/only non-GET tool/i);
    expect(flatReadme).toMatch(/approval happens in the Jira issue panel/i);
    expect(flatReadme).toContain('AGENT_APPROVAL_REJECTED');
    expect(flatReadme).toMatch(/No action creates, amends, or deletes an Intent_Contract/);
  });

  it('links to the MCP samples instead of copying them', () => {
    // `docs/mcp/` is the client-facing contract and `test/mcpDocs.test.ts` guards it. A second copy
    // of a client configuration here would drift out from under that test.
    for (const { label, text } of [DOCS[0], DOCS[1]] as const) {
      expect(text, label).toContain('mcp/README.md');
      expect(text, label).not.toContain('mcpServers');
    }
  });

  it('uses only vocabulary the app actually defines', () => {
    const known = new Set<string>([
      ...REASON_CODES,
      ...ACTION_ERROR_CODES,
      ...COMPLETENESS_CATEGORIES,
      ...COMPLETENESS_STATES,
      ...OMISSION_REASONS,
      ...AUTHORSHIP_TYPES,
      ...COVERAGE_PROVIDER_KINDS,
      ...GATE_REASON_CODES,
      ...gapIds(),
    ]);

    for (const { label, text } of DOCS) {
      const invented = upperTokensIn(text).filter((token) => !known.has(token));
      expect(invented, label).toEqual([]);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Configuration (Req 9.6)                                                    */
/* -------------------------------------------------------------------------- */

describe('documented configuration and the install-time defaults (Req 9.6)', () => {
  it('quotes the thresholds and the calibration minimum an installation starts with', () => {
    for (const { label, text } of [DOCS[0], DOCS[1]] as const) {
      expect(text, label).toMatch(new RegExp(`ASK threshold \\| \`${cfg.askThreshold}\``));
      expect(text, label).toMatch(new RegExp(`BLOCK threshold \\| \`${cfg.blockThreshold}\``));
      expect(text, label).toMatch(
        new RegExp(`Calibration minimum \\| \`${cfg.calibrationMinimum}\``),
      );
      expect(text, label).toContain(
        `${cfg.weights.scope} / ${cfg.weights.criteria} / ${cfg.weights.blast}`,
      );
    }
  });

  it('quotes the LLM budget and the daily call cap', () => {
    for (const { label, text } of [DOCS[0], DOCS[1]] as const) {
      expect(text, label).toContain(`**$${cfg.llmMonthlyBudgetUsd}**`);
      expect(text, label).toContain(`**${cfg.llmDailyCallCapPerInstall} calls**`);
    }

    // The walkthrough warns a presenter that either cap can be reached mid-demo, so it quotes them
    // too; a change to a default that left this stale would mislead on stage.
    expect(walkthrough).toContain(`$${cfg.llmMonthlyBudgetUsd}`);
    expect(walkthrough).toContain(`${cfg.llmDailyCallCapPerInstall} calls`);
  });

  it('quotes the surface budgets and the panel ceiling', () => {
    for (const { label, text } of [DOCS[0], DOCS[1]] as const) {
      expect(text, label).toContain(ms(cfg.decisionBudgetMs));
      expect(text, label).toContain(ms(cfg.actionBudgetMs));
    }

    expect(install).toContain(ms(PANEL_BUDGET_CEILING_MS));
    expect(install).toContain(ms(cfg.panelBudgetMs));
  });

  it('quotes the coverage provider, models, escalation, and token limits', () => {
    for (const { label, text } of [DOCS[0], DOCS[1]] as const) {
      expect(text, label).toContain(cfg.coverageProvider);
      expect(text, label).toContain(cfg.forgeLlmDefaultModel);
      expect(text, label).toContain(cfg.forgeLlmEscalationModel);
      expect(text, label).toMatch(
        new RegExp(`${cfg.escalationCriteriaCount} criteria or ${cfg.escalationCriteriaTokens} tokens`),
      );
    }

    expect(install).toContain(`${cfg.llmMaxInputTokens} input / ${cfg.llmMaxOutputTokens} output`);
  });

  it('quotes the remaining figures the admin page exposes', () => {
    expect(install).toMatch(new RegExp(`${cfg.blastRadiusTeamFloor} non-owning teams`));
    expect(install).toContain(`\`${cfg.authorshipUpliftPerMarker}\``);
    expect(install).toContain(`${cfg.approvalExpiryMs / 3_600_000} h`);
  });

  it('states that exhausting the budget degrades rather than loosens', () => {
    const flatInstall = flat(install);
    expect(flatInstall).toMatch(/does not fail the verdict and does not loosen it/i);
    expect(flatInstall).toContain('LLM_BUDGET_EXHAUSTED');
    expect(flatInstall).toContain('LLM_DAILY_CAP');
    expect(flatInstall).toMatch(/Raw diff content is never sent, never persisted, and never logged/);
  });
});

/* -------------------------------------------------------------------------- */
/* Commands                                                                   */
/* -------------------------------------------------------------------------- */

describe('documented commands and package.json', () => {
  it('documents every npm script', () => {
    const scripts = Object.keys(
      (JSON.parse(read('package.json')) as { scripts?: Record<string, string> }).scripts ?? {},
    );
    expect(scripts.length).toBeGreaterThan(0);

    const undocumented = scripts.filter(
      (script) => !readme.includes(script === 'test' ? 'npm test' : `npm run ${script}`),
    );
    expect(undocumented, 'README.md').toEqual([]);
  });

  it('describes the harness as runnable and the seed script as not yet run on a live site', () => {
    // Spec tasks 31 and 32 are done, so the earlier "being implemented" hedge is now the
    // falsifiable claim: `npm run eval` produces a committed report, and a judge who was told to
    // doubt it would doubt the one artefact that answers "is this a hardcoded demo path".
    //
    // The two scripts are deliberately *not* described alike. The harness runs to completion here,
    // with its results committed. The seed needs a live Atlassian site and has only ever met an
    // in-memory fake, so its honest status is implemented-but-unrehearsed until task 35.1/35.3 —
    // and the walkthrough has to say so, because it is the document someone plans a demo from.
    for (const { label, text } of [DOCS[0], DOCS[2]] as const) {
      const flattened = flat(text);

      expect(flattened, label).not.toMatch(/being implemented/i);
      expect(flattened, label).toMatch(/implemented and runnable now/i);
      expect(flattened, label).toMatch(/not yet (?:been )?run against a live/i);
    }

    // The claim about the harness is only honest while the report it points at exists.
    expect(typescriptFilesIn('eval')).toContain('eval/run.ts');
    expect(
      readdirSync(resolve(repoRoot, 'eval/results')).filter((name) => name.endsWith('.md')),
      'eval/results/',
    ).not.toEqual([]);
  });

  it('states why neither may import the composition root, and neither does', () => {
    expect(flat(readme)).toMatch(/neither imports `src\/container\.ts` or `src\/index\.ts`/);
    expect(flat(install)).toMatch(/@forge\/llm` builds its client at import time/);

    // The constraint itself, checked across all three whole trees rather than at their
    // entrypoints. An entrypoint-only scan is the wrong shape for this claim: none of these
    // scripts imports `@forge/llm` directly, and the way it arrives is a convenience import
    // several modules deep — `seed/seeder.ts` reaching for a Forge adapter, say. Comments are
    // stripped first, because every tree discusses `@forge/*` and `src/container.ts` in prose
    // explaining why it avoids them.
    //
    // `eval/harness.test.ts` makes the same assertion for `eval/**` from the Req 20.6 side and
    // additionally proves it at runtime by spawning the harness with no Forge environment. There
    // is no equivalent runtime proof for `seed/**`, which needs a live site to run, so for the
    // seed tree this static scan is the whole guarantee.
    //
    // `scripts/**` is held to the same rule for the same reason, and it is the tree most likely
    // to break it: a smoke test asserting what the app wrote is one convenient import away from
    // the adapter that wrote it (`DECISIONS_PROPERTY_KEY` lives in `src/adapters/jira`, which
    // pulls in `@forge/api`). `scripts/decisionArtefacts.ts` copies those names instead and
    // `scripts/smokeChecks.test.ts` holds the copies to the app's sources as text.
    const sources = [
      ...typescriptFilesIn('eval'),
      ...typescriptFilesIn('seed'),
      ...typescriptFilesIn('scripts'),
    ];
    expect(sources).toContain('eval/run.ts');
    expect(sources).toContain('seed/seed.ts');
    expect(sources).toContain('seed/seeder.ts');
    expect(sources).toContain('scripts/smoke-demo.ts');
    expect(sources).toContain('scripts/siteFacts.ts');

    for (const path of sources) {
      const code = codeOf(path);

      expect(code, path).not.toMatch(/from\s+'[^']*\/container'/);
      expect(code, path).not.toMatch(/from\s+'[^']*src\/index'/);
      expect(code, path).not.toMatch(/from\s+'@forge\//);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* The deploy checklist                                                       */
/* -------------------------------------------------------------------------- */

describe('the outstanding deploy checklist', () => {
  it('flags the placeholder app id while the manifest still carries it', () => {
    const appId = /\n {2}id: (ari:cloud:ecosystem::app\/[0-9a-f-]{36})/.exec(manifest)?.[1];
    expect(appId, 'manifest.yml app.id').toBeDefined();

    // Both documents must explain the registration step either way: it is how the id gets there.
    for (const { label, text } of [DOCS[0], DOCS[1]] as const) {
      expect(text, label).toContain('forge register');
    }

    if (appId !== 'ari:cloud:ecosystem::app/00000000-0000-0000-0000-000000000000') {
      return; // registered: the docs no longer have a placeholder to warn about
    }

    for (const { label, text } of [DOCS[0], DOCS[1]] as const) {
      expect(text, label).toContain('00000000-0000-0000-0000-000000000000');
      expect(flat(text), label).toMatch(/placeholder/i);
    }
    expect(flat(install)).toMatch(/Deploying without registering does not reach your app/i);
  });

  it('flags the staged app.rovo block while it is commented out, with the platform deadline', () => {
    const deadline = /(\d{4}-\d{2}-\d{2}), an app that declares `?rovo:mcp/.exec(manifest)?.[1];
    const staged = /\n {2}# rovo:\n {2}# {3}tag: idg\n {2}# {3}description:/.test(manifest);

    if (!staged) {
      // Uncommented: it must now be a real `app.rovo` block, and the docs' blocker row can go.
      expect(manifest).toMatch(/\n {2}rovo:\n {4}tag: idg\n {4}description:/);
      return;
    }

    expect(deadline, 'manifest.yml app.rovo deadline').toBeDefined();

    for (const { label, text } of [DOCS[0], DOCS[1]] as const) {
      expect(text, label).toContain('app.rovo');
      expect(text, label).toContain(deadline as string);
      expect(text, label).toContain('@forge/manifest');
      expect(flat(text), label).toMatch(/commented out/i);
    }
  });

  it('flags the undecided pull-request scope, and the manifest declares neither candidate', () => {
    const declared = declaredScopes();

    for (const candidate of PENDING_SCOPE_CANDIDATES) {
      // Staged as a comment in the manifest, named in both documents, declared by neither.
      expect(manifest, candidate).toContain(candidate);
      expect(declared, candidate).not.toContain(candidate);
      expect(install, candidate).toContain(candidate);
      expect(readme, candidate).toContain(candidate);
    }

    expect(install).toMatch(/undecided, not declared/i);
    expect(flat(install)).toMatch(/major version bump/i);
    expect(flat(install)).toMatch(/dev-info probe is \*\*off by default\*\*/i);
    expect(flat(readme)).toMatch(/off by default/i);
    expect(flat(readme)).toMatch(/reports the gap through Context_Completeness/i);
  });

  it('calls the in-manifest resources note stale rather than repeating it', () => {
    // The manifest still describes the UI entry files as placeholders; they are not. Until that
    // comment is corrected, the docs have to say so, or a reader believes the manifest.
    for (const key of ['panel-ui', 'dashboard-ui', 'admin-ui']) {
      expect(manifest, key).toMatch(new RegExp(`- key: ${key}\\n {4}path: static/[a-z]+/src/index\\.tsx`));
    }

    if (!/The entry\s+# files below are placeholders/.test(manifest)) {
      return; // the manifest comment was corrected; nothing left to contradict
    }

    for (const { label, text } of [DOCS[0], DOCS[1]] as const) {
      expect(flat(text), label).toMatch(/stale/i);
      expect(flat(text), label).toMatch(/the files are real and complete/i);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Known limitations                                                          */
/* -------------------------------------------------------------------------- */

describe('documented limitations and what the container reports', () => {
  it('documents every gap the container can report', () => {
    const ids = gapIds();
    expect(ids.length).toBeGreaterThan(0);

    const undocumented = ids.filter((id) => !install.includes(id));
    expect(undocumented, 'docs/install.md').toEqual([]);
  });

  it('states the approval consequence the fail-safe team reader produces (Req 12.9)', () => {
    // The fail-safe binding is the default in `createContainer`, which is what makes this the live
    // behaviour rather than a hypothetical.
    expect(codeOf('src/container.ts')).toContain('unresolvedApprovalTeamReader');

    const flatInstall = flat(install);
    expect(flatInstall).toMatch(/every approval request falls through to the Jira project administrators/i);
    expect(flatInstall).toMatch(/can only \*\*narrow\*\*, never widen/i);
    expect(flatInstall).toContain('SELF_APPROVAL_REJECTED');
    expect(flat(readme)).toMatch(/every override routes to the Jira project administrators/i);

    // The walkthrough's approval scene depends on it, so it has to warn the presenter.
    expect(flat(walkthrough)).toMatch(/routes to the \*\*Jira project administrators\*\*/i);
  });

  it('states the write-back, dependency, Decision_Log, and redaction gaps', () => {
    // Asserted against the section itself rather than the whole document, so a failure here says
    // which consequence went missing instead of printing the guide back at the reader.
    const limitations = flat(install.slice(install.indexOf('\n## Known limitations')));
    expect(limitations.length).toBeGreaterThan(0);

    expect(limitations).toMatch(/no site base URL is available to a backend Forge function/i);
    expect(limitations).toMatch(/cannot link into the issue panel/i);
    expect(limitations).toMatch(/no Teamwork Graph ARI for a work item/i);
    expect(limitations).toMatch(/has no field for the Decision_Log Confluence space key/i);
    expect(limitations).toMatch(/Decision_Log write-back is skipped/i);
    expect(limitations).toMatch(/is a silent skip/i);
    expect(limitations).toMatch(/only built-in secret classes are redacted/i);
    expect(limitations).toMatch(/Jira issue property and comment write-back are unaffected/i);
  });

  it('states that MCP channel detection is unconfirmed, and how that reads to a client', () => {
    // `agentChannelOf` carries the same TODO; the doc must not promise the pre-flight envelope.
    expect(container).toContain('TODO(verify on demo site');

    for (const { label, text } of [DOCS[0], DOCS[1]] as const) {
      expect(flat(text), label).toMatch(/plain action envelope rather than the MCP pre-flight envelope/i);
      expect(flat(text), label).toMatch(/same answer/i);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Installation order and admin steps (Req 21.4)                              */
/* -------------------------------------------------------------------------- */

describe('installation order and admin steps (Req 21.4)', () => {
  it('installs Jira first, enables MCP tools, then connects Confluence', () => {
    const flatInstall = flat(install);
    expect(flatInstall).toMatch(/--product jira/);
    expect(flatInstall).toMatch(/--product confluence/);
    expect(flatInstall).toMatch(/off by default/i);
    expect(flatInstall).toMatch(/Jira-only install/i);
    expect(flatInstall).toMatch(/Connected apps/);
    expect(flatInstall).toMatch(/Enable tools/);

    // The order is the whole point: the Jira install command must precede the Confluence one.
    expect(install.indexOf('--product jira')).toBeLessThan(install.indexOf('--product confluence'));
  });

  it('matches the compatibility the manifest declares', () => {
    expect(manifest).toMatch(/compatibility:[\s\S]*?jira:\s*\n\s+required: true/);
    expect(manifest).toMatch(/confluence:\s*\n\s+required: false/);
    expect(flat(install)).toMatch(/Jira required, Confluence optional/);
  });

  it('carries the real judge install link and the repository URL, and where the link comes from', () => {
    // The link is generated in the developer console and contains a signature that changes when it
    // is regenerated, so this asserts its *structure* (host, a path holding the app uuid that
    // `manifest.yml` declares, both product parameters) and never the signature itself.
    const appUuid = /\n {2}id: ari:cloud:ecosystem::app\/([0-9a-f-]{36})/.exec(manifest)?.[1];
    expect(appUuid, 'manifest.yml app.id').toBeDefined();

    const installLinksIn = (text: string): readonly string[] =>
      [
        ...text.matchAll(/https:\/\/developer\.atlassian\.com\/console\/install\/[^\s)`>\]]+/g),
      ].flatMap(([link]) => link ?? []);

    const linksByDocument = [DOCS[0], DOCS[1]].map(({ label, text }) => {
      expect(text, label).not.toContain('TODO(setup)');
      expect(text, label).toContain(REPOSITORY_URL);

      const links = installLinksIn(text);
      expect(links.length, `${label}: install link`).toBeGreaterThan(0);

      for (const link of links) {
        const url = new URL(link);

        expect(url.protocol, label).toBe('https:');
        expect(url.host, label).toBe('developer.atlassian.com');
        expect(url.pathname, label).toBe(`/console/install/${appUuid}`);
        expect([...url.searchParams.getAll('product')].sort(), label).toEqual(['confluence', 'jira']);
        expect(url.searchParams.get('signature') ?? '', label).not.toEqual('');
      }

      return new Set(links);
    });

    // Both documents carry one and the same link, so a regenerated link cannot be pasted into one
    // and forgotten in the other.
    const [readmeLinks, installLinks] = linksByDocument;
    expect(readmeLinks?.size).toBe(1);
    expect(installLinks?.size).toBe(1);
    expect([...(readmeLinks ?? [])]).toEqual([...(installLinks ?? [])]);

    // The submission text must quote the same link. Structure and equality only: the prose in
    // `docs/submission/` is deliberately outside this file's word and vocabulary checks.
    expect(installLinksIn(read('docs/submission/devpost.md')).every((link) => readmeLinks?.has(link))).toBe(true);
    expect(read('docs/submission/devpost.md')).toContain(REPOSITORY_URL);

    expect(flat(readme)).toMatch(/Judge quick start/);
    expect(flat(install)).toMatch(/Distribution controls/);
    expect(flat(install)).toMatch(/not "within organization"/);
  });

  it('names the node runtime the manifest and package.json agree on', () => {
    expect(manifest).toContain('name: nodejs24.x');
    expect(readme).toContain('nodejs24.x');
    expect(install).toContain('nodejs24.x');
  });
});

/* -------------------------------------------------------------------------- */
/* The Transition_Gate (Req 24.1, 24.6, 24.7, 24.8, 24.16)                    */
/* -------------------------------------------------------------------------- */

describe('the documented Transition_Gate (Req 24.16)', () => {
  /** The `jira:workflowValidator` block of the manifest, up to the next top-level module type. */
  const validatorBlock = (): string => {
    const start = manifest.indexOf('  jira:workflowValidator:');
    if (start < 0) throw new Error('no jira:workflowValidator module in manifest.yml');
    const rest = manifest.slice(start + 1);
    const end = rest.search(/\n {2}[a-z][A-Za-z]*:[A-Za-z]*:|\n[a-z]/);
    return end < 0 ? rest : rest.slice(0, end);
  };

  it('names the validator the manifest declares and the project type it supports (Req 24.1)', () => {
    const block = validatorBlock();
    const key = /- key: ([a-z][a-z0-9-]*)/.exec(block)?.[1];
    const name = /\n\s+name: ([^\n]+)/.exec(block)?.[1]?.trim();
    expect(key).toBeDefined();
    expect(name).toBeDefined();
    expect(block).toContain('company-managed');

    expect(install).toContain(`\`${key}\``);
    expect(install).toContain(name);
    expect(flat(install)).toMatch(/company-managed/);
    expect(flat(install)).toMatch(/new workflow editor/i);
    expect(flat(install)).toMatch(/Validators\*\* tab/);
    expect(flat(install)).toMatch(/Publish\*\* the workflow/);
  });

  it('adds no scope for the gate', () => {
    expect(flat(install)).toMatch(/Nine scopes/);
    expect(declaredScopes()).toHaveLength(9);
  });

  it('documents both gate settings with the defaults an installation starts with (Req 24.6, 24.7)', () => {
    expect(cfg.gateUnscoredPolicy).toBe('FAIL');
    expect(cfg.gateStaleVerdictCheck).toBe(true);

    const flatInstall = flat(install);
    expect(flatInstall).toContain(`\`gateUnscoredPolicy\` | \`PASS\` or \`FAIL\` | \`${cfg.gateUnscoredPolicy}\``);
    expect(flatInstall).toMatch(/`gateStaleVerdictCheck` \| enabled or disabled \| enabled/);
    expect(flatInstall).toContain(`Gate outcome for a work item with no verdict (\`gateUnscoredPolicy\`) | \`${cfg.gateUnscoredPolicy}\``);
    expect(flatInstall).toContain(`Gate stale-verdict check (\`gateStaleVerdictCheck\`) | \`${cfg.gateStaleVerdictCheck}\``);
    expect(flatInstall).toMatch(/Transition gate · Registered agent accounts/);
  });

  it('describes the five-row decision with every gate reason code (Req 24.2 to 24.7)', () => {
    const missing = GATE_REASON_CODES.filter((code) => !install.includes(code));
    expect(missing).toEqual([]);
  });

  it('states the fail-closed behaviour and the escape hatch (Req 24.8)', () => {
    const flatInstall = flat(install);
    expect(flatInstall).toMatch(/\*\*Fail closed\.\*\*/);
    expect(flatInstall).toMatch(/the answer is \*\*FAIL\*\* with `GATE_UNAVAILABLE`/);
    expect(flatInstall).toMatch(/escape hatch is removing the validator/i);
    expect(flatInstall).toMatch(/adds \*\*no Jira comment\*\*/);
  });

  it('keeps the gate settings and the scene 6 pointer in step with the admin page group', () => {
    expect(read('static/admin/src/fields.ts')).toContain("GROUP_GATE = 'Transition gate'");
    expect(flat(install)).toContain('Scene 6 of [`walkthrough.md`](./walkthrough.md)');
    expect(flat(walkthrough)).toContain('install.md#55-add-the-transition-gate-to-a-workflow-transition-optional');
    expect(readme).toContain('Transition_Gate');
  });
});

/* -------------------------------------------------------------------------- */
/* The walkthrough (Req 21.2, 21.4)                                           */
/* -------------------------------------------------------------------------- */

describe('the scripted walkthrough (Req 21.2, 24.16)', () => {
  it('covers the five demo scenarios and the gate scenario', () => {
    const flatWalkthrough = flat(walkthrough);

    for (const scene of [
      /aligned human change/i,
      /scope creep/i,
      /protected area/i,
      /four-eyes approval/i,
      /Partial context/i,
      /gate stops the transition/i,
    ]) {
      expect(flatWalkthrough, String(scene)).toMatch(scene);
    }

    expect(walkthrough.match(/\n## Scene \d/g)).toHaveLength(6);
  });

  it('has a scene 6 in which a BLOCK stops a transition and an independent approval allows it (Req 24.16)', () => {
    const start = walkthrough.indexOf('\n## Scene 6');
    expect(start).toBeGreaterThan(0);
    const scene = flat(walkthrough.slice(start, walkthrough.indexOf('\n## After the six scenes')));

    expect(scene).toContain('BLOCK');
    expect(scene).toMatch(/refused/i);
    expect(scene).toContain('GATE_APPROVED');
    expect(scene).toMatch(/different\*\* account/i);
    expect(scene).toMatch(/cannot approve their own override/i);
    expect(scene).toMatch(/third attempt: the transition goes through/i);
    expect(scene).toContain('GATE_UNAVAILABLE');
    expect(scene).toContain('install.md');
  });

  it('warns that the calibration clamp can flatten the BLOCK scene', () => {
    // A presenter who does not know this demonstrates an ASK while narrating a BLOCK.
    const flatWalkthrough = flat(walkthrough);
    expect(flatWalkthrough).toContain('CALIBRATION_CLAMP');
    expect(flatWalkthrough).toMatch(/protected-area BLOCK is never softened/i);
    expect(flatWalkthrough).toMatch(new RegExp(`fewer than ${cfg.calibrationMinimum} recorded verdicts`, 'i'));
  });

  it('links the install guide and the MCP samples rather than restating them', () => {
    expect(walkthrough).toContain('install.md');
    expect(walkthrough).toContain('mcp/README.md');
    expect(walkthrough).not.toContain('mcpServers');
  });
});
