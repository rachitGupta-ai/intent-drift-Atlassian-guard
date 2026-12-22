import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

/**
 * Snapshot of the platform-shape decisions `manifest.yml` encodes (spec task 1.3).
 *
 * Requirements: 13.7 (no `graph:connector` alongside Teamwork Graph API reads), 16.8 (no action
 * creates, amends, or deletes an Intent_Contract, and none approves an Approval_Request), 17.1
 * (exactly one `rovo:mcp` module exposing the four reusable actions as tools), 22.2 (only the
 * scopes the installation documentation lists), 24.1 (one `jira:workflowValidator` Transition_Gate
 * module that names a declared function and adds no scope).
 *
 * ## Why this parses the YAML instead of grepping it
 *
 * Most of what this file asserts is an *absence*: no Bitbucket trigger, no Bitbucket scope, no
 * `external.fetch` egress, no `graph:connector`, no `licensing`. The manifest explains each of
 * those absences in a comment, by name — so a text search for `graph:connector` matches the
 * paragraph that says the app deliberately has none. Every absence check here therefore runs over
 * the parsed document, where comments no longer exist, and the same goes for the commented-out
 * `read:dev-info:jira` scope candidates and the staged `app.rovo` block. The sibling tests
 * (`test/mcpDocs.test.ts`, `test/installDocs.test.ts`) read the manifest as text because what they
 * check is prose-against-manifest agreement; what this one checks is the manifest's own meaning.
 *
 * The "reads the document, not the file text" case below makes that property explicit, so the
 * distinction cannot quietly erode into a grep.
 */

const repoRoot = resolve(__dirname, '..');
const manifestText = readFileSync(resolve(repoRoot, 'manifest.yml'), 'utf8');

/* -------------------------------------------------------------------------- */
/* Parsed shape                                                               */
/* -------------------------------------------------------------------------- */

/** One `action` module entry. `actionVerb` is optional in Forge and defaults to GET. */
interface ActionEntry {
  readonly key?: string;
  readonly name?: string;
  readonly actionVerb?: string;
  readonly function?: string;
}

/** One `rovo:agent` entry; `actions` holds `action` module keys. */
interface AgentEntry {
  readonly key?: string;
  readonly actions?: readonly string[];
}

/** One `rovo:mcp` entry; `tools` holds the same `action` module keys. */
interface McpEntry {
  readonly key?: string;
  readonly tools?: readonly string[];
}

/** One `jira:workflowValidator` entry; `function` names a `function` module key. */
interface ValidatorEntry {
  readonly key?: string;
  readonly function?: string;
  readonly projectTypes?: readonly string[];
}

/** One `function` module entry; `handler` is `<file>.<export>` of `src/index.ts`. */
interface FunctionEntry {
  readonly key?: string;
  readonly handler?: string;
}

interface ManifestDocument {
  readonly app?: {
    readonly id?: string;
    readonly runtime?: { readonly name?: string };
    readonly compatibility?: Readonly<Record<string, { readonly required?: boolean }>>;
  };
  readonly permissions?: Readonly<Record<string, unknown>> & {
    readonly scopes?: readonly string[];
  };
  readonly modules?: Readonly<Record<string, unknown>>;
}

const manifest = parse(manifestText) as ManifestDocument;

/** Entries declared under one module type, or an empty list when the type is absent. */
const moduleEntries = <T>(type: string): readonly T[] => {
  const declared = manifest.modules?.[type];
  return Array.isArray(declared) ? (declared as readonly T[]) : [];
};

const actions = moduleEntries<ActionEntry>('action');
const actionKeys = actions.flatMap((entry) => entry.key ?? []);
const moduleTypes = Object.keys(manifest.modules ?? {});
const scopes = manifest.permissions?.scopes ?? [];

/**
 * Every object key in the parsed document, dotted-path form, plus every string value.
 *
 * Absence checks run over this rather than over `manifestText` for the reason given above: a
 * comment contributes nothing here, so "the manifest does not declare X" means what it says.
 */
const declaredStrings = (): { readonly keys: readonly string[]; readonly values: readonly string[] } => {
  const keys: string[] = [];
  const values: string[] = [];

  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      values.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node !== null && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        keys.push(key);
        walk(value);
      }
    }
  };

  walk(manifest);
  return { keys, values };
};

const { keys: documentKeys, values: documentValues } = declaredStrings();

/* -------------------------------------------------------------------------- */
/* Runtime, compatibility, and the LLM module                                 */
/* -------------------------------------------------------------------------- */

describe('manifest runtime and products (Req 22.6)', () => {
  it('runs on nodejs24.x', () => {
    // Node 20 reached EOL 2026-04-30, so an older runtime is a deploy-blocking regression.
    expect(manifest.app?.runtime?.name).toBe('nodejs24.x');
  });

  it('declares app.compatibility with Jira required and Confluence optional', () => {
    const compatibility = manifest.app?.compatibility;

    expect(compatibility).toBeDefined();
    expect(compatibility?.jira?.required).toBe(true);
    // Cross-product reads degrade to Jira-only; Confluence must not be a hard install dependency.
    expect(compatibility?.confluence?.required).toBe(false);
  });

  it('reaches the LLM through the llm module', () => {
    // Coverage assessment runs on Forge LLMs (Req 6.1). The module is also what makes
    // `permissions.external.fetch` unnecessary, which the absence case below asserts.
    const llm = moduleEntries<{ readonly key?: string }>('llm');

    expect(llm.length).toBeGreaterThan(0);
    expect(llm.flatMap((entry) => entry.key ?? [])).toContain('idg-llm');
  });
});

/* -------------------------------------------------------------------------- */
/* The MCP surface (Req 17.1)                                                 */
/* -------------------------------------------------------------------------- */

describe('MCP module and tool parity (Req 17.1)', () => {
  const mcp = moduleEntries<McpEntry>('rovo:mcp');
  const agents = moduleEntries<AgentEntry>('rovo:agent');

  it('declares exactly one rovo:mcp module', () => {
    // The platform allows at most one; zero means the app exposes no MCP endpoint at all.
    expect(mcp).toHaveLength(1);
    expect(mcp[0]?.key).toBe('idg-mcp');
  });

  it('exposes the agent action keys as its tools, and nothing else', () => {
    const tools = mcp[0]?.tools ?? [];
    const granted = agents[0]?.actions ?? [];

    expect(granted).toHaveLength(4);
    expect([...tools].sort()).toEqual([...granted].sort());
  });

  it('references only action keys that an action module declares', () => {
    const tools = mcp[0]?.tools ?? [];
    const granted = agents[0]?.actions ?? [];

    // A tool key with no backing `action` module has no tool name and no handler, so an MCP
    // client would see a tool it can never call.
    expect(tools.filter((key) => !actionKeys.includes(key))).toEqual([]);
    expect(granted.filter((key) => !actionKeys.includes(key))).toEqual([]);
    expect([...actionKeys].sort()).toEqual([...tools].sort());
  });
});

/* -------------------------------------------------------------------------- */
/* What the actions may do (Req 16.8)                                         */
/* -------------------------------------------------------------------------- */

describe('action write surface (Req 16.8)', () => {
  it('leaves request-approval as the only non-GET action', () => {
    const nonGet = actions
      .filter((entry) => (entry.actionVerb ?? 'GET') !== 'GET')
      .flatMap((entry) => entry.key ?? []);

    // `request-approval` only opens a request; approving it happens in the issue panel, where the
    // actor's origin is HUMAN_UI and `src/core/approvalRules.ts` can refuse an agent.
    expect(nonGet).toEqual(['request-approval']);
  });

  it('gives request-approval the CREATE verb and every other action GET', () => {
    const verbs = Object.fromEntries(
      actions.flatMap((entry) => (entry.key === undefined ? [] : [[entry.key, entry.actionVerb ?? 'GET']])),
    );

    expect(verbs).toEqual({
      'get-intent-contract': 'GET',
      'score-change-drift': 'GET',
      'request-approval': 'CREATE',
      'explain-verdict': 'GET',
    });
  });

  it('names no action after approving, amending, or deleting', () => {
    // A naming guard, not the enforcement: the services refuse an agent-origin mutation whatever
    // the manifest says. What it catches is a fifth action added with a mutating name — the
    // cheapest way Req 16.8 could be broken. `request-approval` is not a hit: it contains
    // "approval", never "approve".
    const forbidden = ['approve', 'amend', 'delete'];
    const offenders = actions.flatMap((entry) =>
      [entry.key, entry.name]
        .flatMap((label) => label ?? [])
        .filter((label) => forbidden.some((word) => label.toLowerCase().includes(word))),
    );

    expect(offenders).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* The Transition_Gate module (Req 24.1)                                      */
/* -------------------------------------------------------------------------- */

describe('Transition_Gate module (Req 24.1)', () => {
  const validators = moduleEntries<ValidatorEntry>('jira:workflowValidator');
  const functions = moduleEntries<FunctionEntry>('function');
  const functionKeys = functions.flatMap((entry) => entry.key ?? []);

  it('declares exactly one jira:workflowValidator module', () => {
    expect(validators).toHaveLength(1);
    expect(validators[0]?.key).toBe('idg-transition-gate');
  });

  it('names a declared function, and that function resolves to the gate export', () => {
    const named = validators[0]?.function;

    expect(named).toBe('gate-validator');
    expect(functionKeys).toContain(named);
    expect(functions.find((entry) => entry.key === named)?.handler).toBe('index.gate');
  });

  it('is limited to company-managed projects', () => {
    expect(validators[0]?.projectTypes).toEqual(['company-managed']);
  });

  it('adds no scope: the module declares no permissions of its own', () => {
    // The gate reads only app storage; `read:jira-work` is already granted. The exact scope list
    // is pinned by the "documented scopes" case below, so a scope added for the gate fails there.
    expect(Object.keys(validators[0] ?? {})).not.toContain('permissions');
    expect(Object.keys(manifest.permissions ?? {})).toEqual(['scopes']);
  });

  it('is not an action, so the four-action invariants still hold', () => {
    expect(actionKeys).not.toContain('idg-transition-gate');
    expect(actionKeys).toHaveLength(4);
    expect(moduleEntries<McpEntry>('rovo:mcp')[0]?.tools).not.toContain('idg-transition-gate');
  });
});

/* -------------------------------------------------------------------------- */
/* What the manifest must not declare (Req 13.7, 22.2)                        */
/* -------------------------------------------------------------------------- */

describe('absent by design (Req 13.7, 22.2)', () => {
  it('declares no avi:bitbucket trigger', () => {
    // Option A is a single Jira-context app: Bitbucket workspace scopes cannot coexist with
    // Jira/Confluence site scopes, so PRs arrive through pre-flight, dev-info, and the panel.
    expect(moduleTypes.filter((type) => type.toLowerCase().startsWith('avi:bitbucket'))).toEqual([]);
    expect(moduleTypes.filter((type) => type.toLowerCase().includes('bitbucket'))).toEqual([]);
  });

  it('requests no Bitbucket scope', () => {
    expect(scopes.filter((scope) => scope.toLowerCase().includes('bitbucket'))).toEqual([]);
  });

  it('declares no graph:connector module (Req 13.7)', () => {
    // An app either calls the Teamwork Graph API or provides a connector, not both. This app
    // reads TWG, so write-back targets Jira and Confluence, which the graph already indexes.
    expect(moduleTypes.filter((type) => type.toLowerCase().includes('graph:connector'))).toEqual([]);
  });

  it('declares no external fetch egress', () => {
    // No `permissions.external` block at all: the LLM is reached through the `llm` module and the
    // app makes no outbound calls, so there is nothing for `external.fetch` to allow.
    expect(Object.keys(manifest.permissions ?? {})).toEqual(['scopes']);
    expect(manifest.permissions?.external).toBeUndefined();
    expect(documentKeys).not.toContain('external');
    expect(documentKeys).not.toContain('fetch');
  });

  it('declares no licensing entry', () => {
    // Enabling `licensing` disables the sharing link the app is installed through.
    expect(documentKeys.filter((key) => key.toLowerCase() === 'licensing')).toEqual([]);
  });

  it('requests only the documented scopes, with no commented-out candidate active (Req 22.2)', () => {
    expect([...scopes].sort()).toEqual(
      [
        'read:confluence-content.summary',
        'read:graph:issue:jira',
        'read:graph:page:confluence',
        'read:graph:project:jira',
        'read:graph:user:atlassian',
        'read:jira-work',
        'storage:app',
        'write:confluence-content',
        'write:jira-work',
      ].sort(),
    );
  });

  it('reads the document, not the file text', () => {
    // This is the case that keeps the absence checks honest. Each token below is named in a
    // manifest comment that explains why the app has none of it, so a grep-based version of this
    // suite would pass on a manifest that actually declared one. Assert both halves: the tokens
    // really are present in the text, and the parsed document still holds none of them.
    const tokens = ['avi:bitbucket', 'bitbucket', 'external.fetch', 'graph:connector', 'licensing'];
    const commentary = manifestText
      .split('\n')
      .filter((line) => line.trimStart().startsWith('#'))
      .join('\n')
      .toLowerCase();

    const mentioned = tokens.filter((token) => commentary.includes(token));
    expect(mentioned.length).toBeGreaterThan(0);

    const declared = [...documentKeys, ...documentValues].map((text) => text.toLowerCase());
    const leaked = mentioned.filter((token) => declared.some((text) => text.includes(token)));
    expect(leaked).toEqual([]);
  });
});
