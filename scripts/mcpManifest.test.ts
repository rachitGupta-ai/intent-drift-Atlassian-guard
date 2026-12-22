/**
 * The manifest readers behind the pre-flight check (spec task 35.2, Req 17.1).
 *
 * Every assertion about the tool inventory runs against the **real** `manifest.yml`, not a sample.
 * That is the point of the module: the check's expected set of tools has to come from the artefact
 * that decides it, so a pattern that stopped matching after a manifest edit must fail here rather
 * than quietly return an empty list and turn the server-side assertion into an assertion of
 * nothing.
 *
 * The endpoint cases are stated as data, because they are about refusals that must hold whatever
 * the manifest currently says — above all the placeholder app id, which is refused from the
 * manifest, from `--app-id`, and from inside `--endpoint`.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  MCP_ENDPOINT_PREFIX,
  MCP_MODULE_KEY,
  PLACEHOLDER_APP_ID,
  REGISTER_COMMAND,
  actionInputs,
  actionNamesByKey,
  appIdFrom,
  mcpModuleCount,
  mcpToolKeys,
  readMcpManifest,
  resolveEndpoint,
  scoreToolName,
} from './mcpManifest';

const repoRoot = resolve(__dirname, '..');
const read = (relativePath: string): string =>
  readFileSync(resolve(repoRoot, relativePath), 'utf8');

const manifest = read('manifest.yml');
const mcpResponse = read('src/surfaces/actions/mcpResponse.ts');

const REGISTERED_APP_ID = '7f3a1c04-91de-4b2a-8c65-0d1e2f3a4b5c';

/* -------------------------------------------------------------------------- */
/* The mirrored module key                                                    */
/* -------------------------------------------------------------------------- */

describe('the mirrored rovo:mcp module key', () => {
  it('is the key the manifest declares and the app names', () => {
    // `scripts/` may not import `src/surfaces/`, so this literal is a copy. Held to both sources as
    // text: a rename in either fails here instead of turning the detector into a no-op.
    expect(manifest).toContain(`- key: ${MCP_MODULE_KEY}\n`);
    expect(mcpResponse).toContain(`MCP_MODULE_KEY = '${MCP_MODULE_KEY}'`);
  });

  it('matches the endpoint docs/mcp/README.md publishes', () => {
    expect(read('docs/mcp/README.md')).toContain(`${MCP_ENDPOINT_PREFIX}<appId>`);
  });
});

/* -------------------------------------------------------------------------- */
/* Reading the real manifest                                                  */
/* -------------------------------------------------------------------------- */

describe('readMcpManifest against the real manifest.yml (Req 17.1)', () => {
  it('finds exactly one rovo:mcp module', () => {
    expect(mcpModuleCount(manifest)).toBe(1);
  });

  it('reads the four exposed tools, each an action the manifest declares', () => {
    const parsed = readMcpManifest(manifest);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.facts.moduleKey).toBe(MCP_MODULE_KEY);
    expect(parsed.facts.tools.map((tool) => tool.key)).toEqual(mcpToolKeys(manifest));
    expect(parsed.facts.tools).toHaveLength(4);

    const names = actionNamesByKey(manifest);
    for (const tool of parsed.facts.tools) {
      expect(names.get(tool.key), tool.key).toBe(tool.name);
      expect(tool.name, tool.key).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it('reads the declared inputs for the tool the fixtures replay', () => {
    const parsed = readMcpManifest(manifest);
    if (!parsed.ok) throw new Error('manifest unreadable');

    const toolName = scoreToolName(parsed.facts);
    expect(toolName).toBe('score_change_drift');

    const inputs = parsed.facts.tools.find((tool) => tool.name === toolName)?.inputs;
    expect(inputs).toEqual(['workItemKey', 'changedPaths', 'changeSummary']);
    expect(actionInputs(manifest, 'score-change-drift')).toEqual(inputs);
  });

  it('reads the app id as the UUID part of app.id, not the whole ARI', () => {
    const appId = appIdFrom(manifest);
    expect(appId, 'manifest.yml app.id').not.toBeNull();
    expect(appId).not.toContain('ari:cloud');
    expect(appId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('reports the placeholder app id as a fact rather than an error', () => {
    const parsed = readMcpManifest(manifest);
    if (!parsed.ok) throw new Error('manifest unreadable');

    // Conditional on purpose: the placeholder is *meant* to change once, and `forge register` is
    // what changes it. While it is there, the facts must say so and the endpoint must be refused;
    // once it is gone, the endpoint must resolve.
    if (parsed.facts.appId === PLACEHOLDER_APP_ID) {
      expect(parsed.facts.appIdIsPlaceholder).toBe(true);
      expect(resolveEndpoint({ manifestAppId: parsed.facts.appId }).ok).toBe(false);

      return;
    }

    expect(parsed.facts.appIdIsPlaceholder).toBe(false);
    const resolved = resolveEndpoint({ manifestAppId: parsed.facts.appId });
    expect(resolved.ok).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Reading a broken manifest                                                  */
/* -------------------------------------------------------------------------- */

describe('readMcpManifest refusals', () => {
  it('refuses a manifest with no rovo:mcp module', () => {
    const parsed = readMcpManifest('app:\n  id: ari:cloud:ecosystem::app/x\nmodules: {}\n');

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.join(' ')).toContain('no `rovo:mcp` module');
  });

  it('refuses a manifest declaring two rovo:mcp modules', () => {
    const parsed = readMcpManifest('modules:\n  rovo:mcp:\n    - key: a\n  rovo:mcp:\n    - key: b\n');

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.join(' ')).toContain('exactly one');
  });

  it('refuses an empty manifest rather than returning no tools', () => {
    expect(readMcpManifest('   ').ok).toBe(false);
  });

  it('refuses a tool key that no action module declares', () => {
    const broken = `
modules:
  action:
    - key: score-change-drift
      name: score_change_drift
      function: act-score
      inputs:
        workItemKey:
          type: string

  rovo:mcp:
    - key: ${MCP_MODULE_KEY}
      name: Intent Drift Guard
      tools:
        - score-change-drift
        - invented-tool
`;
    const parsed = readMcpManifest(broken);

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.join(' ')).toContain('invented-tool');
  });

  it('refuses an MCP module that declares no tools', () => {
    const parsed = readMcpManifest(
      `modules:\n  rovo:mcp:\n    - key: ${MCP_MODULE_KEY}\n      name: Intent Drift Guard\n      tools:\n`,
    );

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.join(' ')).toContain('declares no tools');
  });
});

/* -------------------------------------------------------------------------- */
/* The endpoint                                                               */
/* -------------------------------------------------------------------------- */

describe('resolveEndpoint', () => {
  it('builds the documented endpoint from a registered manifest app id', () => {
    const resolved = resolveEndpoint({ manifestAppId: REGISTERED_APP_ID });

    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.endpoint.url).toBe(`${MCP_ENDPOINT_PREFIX}${REGISTERED_APP_ID}`);
    expect(resolved.endpoint.appId).toBe(REGISTERED_APP_ID);
    expect(resolved.endpoint.source).toBe('MANIFEST');
    expect(resolved.endpoint.notes).toEqual([]);
  });

  it('prefers --app-id over the manifest, and --endpoint over both', () => {
    const viaFlag = resolveEndpoint({
      appId: REGISTERED_APP_ID,
      manifestAppId: PLACEHOLDER_APP_ID,
    });
    expect(viaFlag.ok).toBe(true);
    if (viaFlag.ok) {
      expect(viaFlag.endpoint.source).toBe('APP_ID_FLAG');
      expect(viaFlag.endpoint.url).toContain(REGISTERED_APP_ID);
    }

    const viaEndpoint = resolveEndpoint({
      endpoint: `${MCP_ENDPOINT_PREFIX}${REGISTERED_APP_ID}`,
      appId: '11111111-2222-3333-4444-555555555555',
      manifestAppId: PLACEHOLDER_APP_ID,
    });
    expect(viaEndpoint.ok).toBe(true);
    if (viaEndpoint.ok) {
      expect(viaEndpoint.endpoint.source).toBe('ENDPOINT_FLAG');
      expect(viaEndpoint.endpoint.appId).toBe(REGISTERED_APP_ID);
    }
  });

  it('refuses the placeholder app id from the manifest, and names forge register', () => {
    const resolved = resolveEndpoint({ manifestAppId: PLACEHOLDER_APP_ID });

    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    const message = resolved.errors.join(' ');
    expect(message).toContain(PLACEHOLDER_APP_ID);
    expect(message).toContain(REGISTER_COMMAND);
  });

  it('refuses the placeholder from --app-id and from inside --endpoint too', () => {
    // An operator who passed it deliberately still cannot reach their app with it, and a refusal
    // naming only the manifest would send them editing the wrong thing.
    for (const sources of [
      { appId: PLACEHOLDER_APP_ID },
      { endpoint: `${MCP_ENDPOINT_PREFIX}${PLACEHOLDER_APP_ID}` },
    ]) {
      const resolved = resolveEndpoint(sources);

      expect(resolved.ok, JSON.stringify(sources)).toBe(false);
      if (resolved.ok) continue;
      expect(resolved.errors.join(' ')).toContain(REGISTER_COMMAND);
    }
  });

  it('refuses a whole ARI passed as --app-id, and says what the app id is', () => {
    const resolved = resolveEndpoint({ appId: `ari:cloud:ecosystem::app/${REGISTERED_APP_ID}` });

    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.errors.join(' ')).toContain('not the whole ARI');
  });

  it('refuses a non-https endpoint and one with embedded credentials', () => {
    const plain = resolveEndpoint({ endpoint: `http://mcp.atlassian.com/forge/${REGISTERED_APP_ID}` });
    expect(plain.ok).toBe(false);
    if (!plain.ok) expect(plain.errors.join(' ')).toContain('https');

    const embedded = resolveEndpoint({
      endpoint: `https://user:pass@mcp.atlassian.com/forge/${REGISTERED_APP_ID}`,
    });
    expect(embedded.ok).toBe(false);
    if (!embedded.ok) expect(embedded.errors.join(' ')).toContain('must not embed credentials');
  });

  it('refuses a value that is not a URL at all', () => {
    expect(resolveEndpoint({ endpoint: 'not a url' }).ok).toBe(false);
  });

  it('notes a non-Atlassian host and a URL with no app id, rather than refusing', () => {
    const elsewhere = resolveEndpoint({ endpoint: 'https://localhost.example/forge/anything' });

    expect(elsewhere.ok).toBe(true);
    if (!elsewhere.ok) return;
    expect(elsewhere.endpoint.notes.join(' ')).toContain('localhost.example');
    expect(elsewhere.endpoint.notes.join(' ')).toContain('does not end in an app id');
    expect(elsewhere.endpoint.appId).toBeNull();
  });

  it('reports the absence of any app id with the command that creates one', () => {
    const resolved = resolveEndpoint({ manifestAppId: null });

    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.errors.join(' ')).toContain(REGISTER_COMMAND);
  });
});
