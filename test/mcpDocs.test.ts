import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { defaultConfiguration } from '../src/core/config';
import { ACTION_ERROR_CODES } from '../src/surfaces/actions/invocation';

/**
 * Keeps `docs/mcp/` and `manifest.yml` from drifting apart (Req 17.1, 17.7).
 *
 * The samples in `docs/mcp/` are the first thing an external client runs, and task 35.2 drives the
 * MCP pre-flight validation straight from them. A sample that names a tool the manifest does not
 * expose, omits one it does, points at the wrong endpoint, or quotes a budget the configuration no
 * longer carries is worse than no sample: it fails in a way the reader blames on the app. None of
 * those failures is visible by reading either the docs or the manifest alone, so they are checked
 * here.
 *
 * Deliberately not checked: the response JSON. Those shapes belong to the handlers and their own
 * tests (`src/surfaces/actions/handlers.test.ts`); asserting field-by-field here would duplicate
 * that suite and break on every honest rename. What this file pins is the contract a client has to
 * get right before any response exists — the tool inventory, the declared inputs, the endpoint,
 * the refusal vocabulary, and the budget.
 */

const repoRoot = resolve(__dirname, '..');
const read = (relativePath: string): string =>
  readFileSync(resolve(repoRoot, relativePath), 'utf8');

const manifest = read('manifest.yml');
const readme = read('docs/mcp/README.md');
const instruction = read('docs/mcp/agent-instruction.md');

/** The docs are hard-wrapped, so phrase assertions run against a single-space form. */
const flatReadme = readme.replace(/\s+/g, ' ');
const flatInstruction = instruction.replace(/\s+/g, ' ');

/** The documented endpoint, with the app id left as a placeholder (Req 17.1). */
const ENDPOINT = 'https://mcp.atlassian.com/forge/<appId>';

/** Every sample client configuration, and where a reader is told to put it. */
const CLIENT_CONFIGS = [
  { file: 'docs/mcp/kiro-mcp.json', client: 'Kiro', destination: '.kiro/settings/mcp.json' },
  { file: 'docs/mcp/cursor-mcp.json', client: 'Cursor', destination: '.cursor/mcp.json' },
  {
    file: 'docs/mcp/claude-code-mcp.json',
    client: 'Claude Code',
    destination: '.mcp.json',
  },
] as const;

interface ClientConfig {
  readonly mcpServers?: Record<
    string,
    {
      readonly url?: unknown;
      readonly type?: unknown;
      readonly command?: unknown;
      readonly headers?: unknown;
      readonly autoApprove?: unknown;
    }
  >;
}

const clientConfig = (file: string): ClientConfig => JSON.parse(read(file)) as ClientConfig;

/* -------------------------------------------------------------------------- */
/* Manifest readers                                                           */
/* -------------------------------------------------------------------------- */

/** The `  action:` block, which ends where the next top-level module key begins. */
const actionSection = (): string => {
  const start = manifest.indexOf('\n  action:');
  if (start < 0) throw new Error('no action module in manifest.yml');

  const rest = manifest.slice(start + 1);
  const end = /\n {2}[a-z][a-zA-Z0-9:]*:/.exec(rest.slice(1))?.index;

  return end === undefined ? rest : rest.slice(0, end + 1);
};

/**
 * `key` to `name` for each `action` module entry. The `function` line is part of the pattern so the
 * `rovo:agent` entry (`key` + a `name` with spaces, then `description`) cannot match.
 */
const actionNamesByKey = (): ReadonlyMap<string, string> => {
  const entries = new Map<string, string>();
  const pattern = /- key: ([a-z][a-z0-9-]*)\s*\n\s+name: ([a-z][a-z0-9_]*)\s*\n\s+function: /g;
  for (const [, key, name] of manifest.matchAll(pattern)) {
    if (key !== undefined && name !== undefined) entries.set(key, name);
  }
  return entries;
};

/** The declared input field names for one action key, in manifest order. */
const actionInputs = (key: string): readonly string[] => {
  const section = actionSection();
  const start = section.indexOf(`- key: ${key}\n`);
  if (start < 0) throw new Error(`no action entry for ${key}`);

  const entry = section.slice(start).split(/\n {4}- key: /)[0] ?? '';
  const inputsAt = entry.indexOf('inputs:');
  if (inputsAt < 0) return [];

  return [...entry.slice(inputsAt).matchAll(/\n {8}([A-Za-z][A-Za-z0-9]*):\n/g)].flatMap(
    ([, field]) => field ?? [],
  );
};

/** The action keys the single `rovo:mcp` module exposes as tools, in manifest order. */
const mcpToolKeys = (): readonly string[] => {
  const start = manifest.indexOf('- key: idg-mcp\n');
  if (start < 0) throw new Error('no idg-mcp module in manifest.yml');

  const toolsAt = manifest.indexOf('tools:', start);
  if (toolsAt < 0) throw new Error('idg-mcp declares no tools');

  const keys: string[] = [];
  for (const line of manifest.slice(toolsAt).split('\n').slice(1)) {
    const match = /^\s+- ([a-z][a-z0-9-]*)\s*$/.exec(line);
    if (match?.[1] === undefined) break;
    keys.push(match[1]);
  }
  return keys;
};

/** Every lowercase snake_case token in a document. Tool names are the only ones allowed. */
const snakeCaseTokens = (text: string): readonly string[] => [
  ...new Set(text.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) ?? []),
];

const toolNames = (): readonly string[] =>
  mcpToolKeys().flatMap((key) => actionNamesByKey().get(key) ?? []);

/**
 * The field names the README's worked example for one tool sends.
 *
 * The `arguments` object is read by balancing braces from the one that opens it, so a single-line
 * example and a multi-line one are both read exactly — a regex terminator would run past the end
 * of the short ones and swallow the response that follows.
 */
const exampleArgumentFields = (toolName: string): readonly string[] => {
  const nameAt = readme.indexOf(`"name": "${toolName}"`);
  if (nameAt < 0) throw new Error(`no worked example for ${toolName}`);

  const open = readme.indexOf('{', readme.indexOf('"arguments"', nameAt));
  if (open < 0) throw new Error(`no arguments object for ${toolName}`);

  let depth = 0;
  let close = open;
  for (; close < readme.length; close += 1) {
    if (readme[close] === '{') depth += 1;
    else if (readme[close] === '}' && --depth === 0) break;
  }

  return [...readme.slice(open, close).matchAll(/"([A-Za-z][A-Za-z0-9]*)":/g)].flatMap(
    ([, field]) => field ?? [],
  );
};

/* -------------------------------------------------------------------------- */
/* The tool inventory                                                         */
/* -------------------------------------------------------------------------- */

describe('MCP client samples and manifest (Req 17.1, 17.7)', () => {
  it('exposes exactly one rovo:mcp module, whose tools are declared actions', () => {
    expect(manifest.match(/\n {2}rovo:mcp:/g)).toHaveLength(1);

    const keys = mcpToolKeys();
    expect(keys).toHaveLength(4);

    const names = actionNamesByKey();
    const undeclared = keys.filter((key) => !names.has(key));
    expect(undeclared).toEqual([]);
  });

  it('documents every tool the MCP module exposes', () => {
    const names = toolNames();
    expect(names).toHaveLength(4);

    for (const document of [
      { label: 'README.md', text: readme },
      { label: 'agent-instruction.md', text: instruction },
    ]) {
      const unmentioned = names.filter((name) => !document.text.includes(name));
      expect(unmentioned, document.label).toEqual([]);
    }
  });

  it('names no tool the MCP module does not expose', () => {
    // A sample that invented `approve_verdict` or `amend_intent_contract` would be caught here:
    // the only snake_case tokens the docs may use are the tool names the manifest exposes.
    const expected = [...toolNames()].sort();

    expect([...snakeCaseTokens(readme)].sort()).toEqual(expected);
    expect([...snakeCaseTokens(instruction)].sort()).toEqual(expected);

    for (const { file } of CLIENT_CONFIGS) {
      const unknown = snakeCaseTokens(read(file)).filter((token) => !expected.includes(token));
      expect(unknown, file).toEqual([]);
    }
  });

  it('documents every declared input field, and invents none', () => {
    const names = actionNamesByKey();

    for (const key of mcpToolKeys()) {
      const fields = actionInputs(key);
      expect(fields.length, key).toBeGreaterThan(0);

      for (const field of fields) {
        expect(readme, `${key}.${field}`).toContain(field);
      }

      // The worked example for this tool sends exactly the declared fields: a sample arguments
      // object carrying an undeclared field would read as an input the app honours (Req 8.4, 17.2).
      const name = names.get(key) ?? '';
      const sent = exampleArgumentFields(name);

      expect(sent.length, `${key} worked example`).toBeGreaterThan(0);
      expect(sent.filter((sentField) => !fields.includes(sentField)), key).toEqual([]);

      // Every required field is actually sent, so the example runs as written.
      const required = fields.filter((field) =>
        new RegExp(`\\n {8}${field}:\\n(?: {10}[^\\n]*\\n)*? {10}required: true`).test(
          actionSection(),
        ),
      );
      expect(required.filter((field) => !sent.includes(field)), `${key} required`).toEqual([]);
    }
  });

  it('states that request_approval is the only non-GET tool, and that it cannot approve', () => {
    // The manifest's verbs are the claim the docs restate; a second CREATE action would make
    // "the only non-GET tool" false in both files at once.
    const creates = [...manifest.matchAll(/- key: ([a-z][a-z0-9-]*)[\s\S]*?actionVerb: ([A-Z]+)/g)]
      .filter(([, , verb]) => verb !== 'GET')
      .flatMap(([, key]) => key ?? []);
    expect(creates).toEqual(['request-approval']);

    expect(flatReadme).toMatch(/only non-GET tool/i);
    expect(flatReadme).toMatch(/It requests\. It never grants\./);
    expect(flatReadme).toContain('AGENT_APPROVAL_REJECTED');
    expect(flatReadme).toContain('JIRA_ISSUE_PANEL');

    expect(flatInstruction).toMatch(/It opens a request\. It never grants one/i);
    expect(flatInstruction).toContain('AGENT_APPROVAL_REJECTED');
    expect(flatInstruction).toMatch(/issue panel/i);
  });

  it('states that get_intent_contract is read-only and no tool mutates a contract', () => {
    expect(flatReadme).toMatch(/strictly read-only/i);
    expect(flatReadme).toContain('AGENT_CONTRACT_MUTATION_REJECTED');
    expect(flatInstruction).toMatch(/Read-only/);
    expect(flatInstruction).toContain('AGENT_CONTRACT_MUTATION_REJECTED');
  });
});

/* -------------------------------------------------------------------------- */
/* The client configurations                                                  */
/* -------------------------------------------------------------------------- */

describe('MCP client configurations (Req 17.7)', () => {
  it('parse as JSON and declare one remote server at the documented endpoint', () => {
    for (const { file, destination } of CLIENT_CONFIGS) {
      const config = clientConfig(file);
      const servers = Object.entries(config.mcpServers ?? {});

      expect(servers, file).toHaveLength(1);

      const [name, server] = servers[0] ?? ['', {}];
      expect(name, file).toBe('intent-drift-guard');
      expect(server.url, file).toBe(ENDPOINT);
      // Remote server, reached by URL: a `command` would make it a local process, and a `headers`
      // block would mean a hand-managed credential where the platform runs OAuth 2.1.
      expect(server.command, file).toBeUndefined();
      expect(server.headers, file).toBeUndefined();

      expect(readme, file).toContain(destination);
      expect(readme, file).toContain(file.replace('docs/mcp/', ''));
    }
  });

  it('point at the Forge MCP endpoint the manifest app id feeds', () => {
    // `<appId>` is the UUID part of `app.id`; a reader who substitutes the whole ARI gets a 404,
    // so the docs have to say which part, and the manifest has to still carry that shape.
    expect(manifest).toMatch(/id: ari:cloud:ecosystem::app\/[0-9a-f-]{36}/);
    expect(readme).toContain(ENDPOINT);
    expect(flatReadme).toMatch(/UUID part of `app\.id`/);
    expect(flatReadme).toContain('ari:cloud:ecosystem::app/');
  });

  it('keeps the approval prompt on the one tool that writes', () => {
    // `autoApprove: ["*"]` would silently approve `request_approval`, which names humans and
    // writes an Approval_Request to the audit trail (Req 12.1, 18.1).
    const kiro = clientConfig('docs/mcp/kiro-mcp.json');
    const server = Object.values(kiro.mcpServers ?? {})[0];

    expect(server?.autoApprove).toEqual([]);

    for (const { file } of CLIENT_CONFIGS) {
      expect(read(file), file).not.toContain('"*"');
    }
  });

  it('gives Claude Code the transport hint it requires', () => {
    const claude = clientConfig('docs/mcp/claude-code-mcp.json');
    expect(Object.values(claude.mcpServers ?? {})[0]?.type).toBe('http');

    // Kiro and Cursor identify a remote server from `url` alone; a stray `type` would be ignored
    // at best, so the samples differ only where the clients do.
    expect(Object.values(clientConfig('docs/mcp/kiro-mcp.json').mcpServers ?? {})[0]?.type)
      .toBeUndefined();
    expect(Object.values(clientConfig('docs/mcp/cursor-mcp.json').mcpServers ?? {})[0]?.type)
      .toBeUndefined();
  });

  it('tells a reader an admin must enable external tools first', () => {
    // External MCP exposure is off by default, so a sample that omits this step reads as a broken
    // app (design: "Platform Constraints"; Req 21.4).
    expect(flatReadme).toMatch(/off by default/i);
    expect(flatReadme).toMatch(/Connected apps/);
    expect(flatReadme).toMatch(/Jira-only install/i);
  });
});

/* -------------------------------------------------------------------------- */
/* The enforced behaviour the samples describe                                */
/* -------------------------------------------------------------------------- */

describe('MCP samples describe what the app enforces (Req 17.2, 17.3, 17.4)', () => {
  it('quotes the action budget the configuration actually carries', () => {
    const { actionBudgetMs, decisionBudgetMs, panelBudgetMs } = defaultConfiguration();

    // The MCP budget is `min(actionBudgetMs, decisionBudgetMs)`; the README quotes the number, so
    // a change to either default has to reach the docs.
    expect(Math.min(actionBudgetMs, decisionBudgetMs)).toBe(12_000);
    expect(flatReadme).toContain('min(actionBudgetMs, decisionBudgetMs)');
    expect(flatReadme).toContain('12 000 ms');
    expect(flatReadme).toContain(`${panelBudgetMs.toLocaleString('en-US').replace(',', ' ')} ms`);
    expect(flatReadme).toMatch(/never from the payload/i);
  });

  it('covers every refusal code a handler can return', () => {
    // A code added to the surface without a row here would leave a client with an unexplained
    // refusal — and the three kinds are what a client branches on (Req 16.6, 16.7).
    for (const code of ACTION_ERROR_CODES) {
      expect(readme, code).toContain(code);
    }

    expect(flatReadme).toMatch(/\*\*DENIED\*\* \| You may not do or see this/);
    expect(flatReadme).toMatch(/\*\*REFUSED\*\* \| The app will not do it as asked/);
    expect(flatReadme).toMatch(/\*\*FAILED\*\* \| A fault/);
  });

  it('states that no refusal carries an action or a score, and a fault carries no stack', () => {
    expect(flatReadme).toMatch(/No refusal carries an action or a score/);
    expect(flatReadme).toMatch(/never contains an exception message, an internal path, or a stack/);
    expect(flatReadme).toMatch(/Do not read an error as permission to proceed/i);
    expect(flatInstruction).toMatch(/A refusal is not a verdict/i);
    expect(flatInstruction).toMatch(/no condition under which a failed call means ALLOW/i);
  });

  it('states that an MCP change set is AGENT with the caller as operator', () => {
    expect(flatReadme).toMatch(/`changeSet\.authorshipType` is `AGENT`/);
    expect(flatReadme).toMatch(/declaring human can only produce `MIXED`, never `HUMAN`/i);
    expect(flatReadme).toMatch(/`changeSet\.agentOperator` is you/);
    expect(flatReadme).toContain('UNRESOLVED');
    expect(flatReadme).toContain('AGENT_CONTAINMENT');

    expect(flatInstruction).toMatch(/Do not declare authorship/i);
    expect(flatInstruction).toMatch(/never as HUMAN/i);
  });

  it('states that the Decision_Record is marked PREFLIGHT and links to a later PR verdict', () => {
    expect(flatReadme).toMatch(/`verdict\.preflight` is `true`/);
    expect(flatReadme).toMatch(/marked PREFLIGHT/);
    expect(flatReadme).toMatch(/later pull-request verdict for the same work item links back/i);
  });

  it('states that client input cannot influence the verdict except as the Change_Set', () => {
    expect(flatReadme).toMatch(/reaches the verdict only as the change set under evaluation/i);
    expect(flatReadme).toMatch(/`agentSuppliedCoverage` is always `null`/);
    expect(flatReadme).toMatch(/could only raise a score/i);
    expect(flatReadme).toMatch(/Not a declared field/);

    expect(flatInstruction).toMatch(/Do not supply intent/i);
    expect(flatInstruction).toMatch(/Do not supply a score or a coverage assessment/i);
    expect(flatInstruction).toMatch(/Do not nominate an approver/i);
    expect(flatInstruction).toMatch(/Do not shrink `changedPaths`/i);
  });

  it('carries the partial-context warning into what an agent is told to report', () => {
    expect(readme).toContain('POSSIBLY_OMITTED');
    expect(flatReadme).toMatch(/not that it was empty/i);
    expect(instruction).toContain('POSSIBLY_OMITTED');
    expect(flatInstruction).toMatch(/partial-context verdict must never be reported as complete/i);
  });

  it('tells the agent how to use pathToAllow and when to stop (Req 25.15)', () => {
    expect(flatInstruction).toMatch(/`pathToAllow`/);
    expect(flatInstruction).toMatch(/It is absent on ALLOW/);
    expect(flatInstruction).toMatch(/NO_PATH_TO_ALLOW/);
    expect(flatInstruction).toMatch(/with \*\*every\*\* path you still intend to change/);
    expect(flatInstruction).toMatch(/Stop after three attempts/);
  });

  it('shows pathToAllow in the README example responses and explains each status (Req 25.15, 25.17)', () => {
    // Both worked responses carry the field, and the section explains all three statuses.
    expect(readme.match(/"pathToAllow": \{/g)).toHaveLength(2);
    expect(readme).toContain('NO_PATH_TO_ALLOW');
    expect(readme).toContain('"status": "ALTERNATIVES"');
    expect(readme).toContain('NOT_AVAILABLE');
    expect(flatReadme).toMatch(/`pathToAllow` is present on ASK and BLOCK and absent on ALLOW/);
    expect(flatReadme).toMatch(/`held` names them/);
    expect(flatReadme).toMatch(/never recomputed/);
    expect(flatReadme).toMatch(/stop after three attempts/i);
  });
  it('tells the agent to pre-flight before opening a PR and branch on the verdict', () => {
    expect(flatInstruction).toMatch(
      /Before you open a pull request .* call `score_change_drift` and act on the verdict/i,
    );
    expect(flatInstruction).toMatch(/\*\*ALLOW\*\* — proceed\. Open the PR\./);
    expect(flatInstruction).toMatch(/\*\*ASK\*\* — stop and hand the decision to the human/);
    expect(flatInstruction).toMatch(/\*\*BLOCK\*\* — do not open the PR/);
  });
});
