/**
 * The manifest's eight exports (spec task 29.1).
 *
 * `forge deploy` resolves every `function.handler` string in `manifest.yml` against this module's
 * exports, so a rename here is a deploy failure rather than a test failure — which is why the
 * names are read out of the manifest rather than restated.
 *
 * The exports are then exercised as Forge invokes them, against a container built over doubles.
 * `container(options)` is the seam: the graph is memoized on first use, so configuring it before
 * the first invocation is what keeps these tests off the platform.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/llm', () => ({ chat: vi.fn(), list: vi.fn(), stream: vi.fn() }));

import type { CompletenessEntry } from './core/types';

import { createInMemoryKvs } from './adapters/storage/inMemoryKvs';
import type { JiraClient, JiraResult } from './adapters/jira/jiraClient';
import type { TwgClassification, TwgClient } from './adapters/twg/twgClient';

import * as handlers from './index';

/* -------------------------------------------------------------------------- */
/* The manifest                                                               */
/* -------------------------------------------------------------------------- */

const manifest = readFileSync(join(process.cwd(), 'manifest.yml'), 'utf8');

/** Every `handler: index.<name>` the manifest declares, in declaration order. */
const declaredHandlers = (): string[] =>
  [...manifest.matchAll(/handler:\s*index\.([A-Za-z0-9_]+)/g)].map((match) => match[1] as string);

/* -------------------------------------------------------------------------- */
/* Doubles                                                                    */
/* -------------------------------------------------------------------------- */

const VIEWER = 'viewer-1';

const missing = <T>(operation: string): JiraResult<T> => ({
  ok: false,
  failure: { kind: 'NOT_FOUND', cause: 'HTTP', operation, status: 404, attempts: 1 },
});

const jiraDouble = (): JiraClient => ({
  getWorkItem: async () => missing('getWorkItem'),
  getPermissions: async () => missing('getPermissions'),
  canBrowse: async () => ({ ok: true, data: true }),
  canEdit: async () => ({ ok: true, data: false }),
  isProjectAdmin: async () => ({ ok: true, data: false }),
  listProjectAdmins: async () => missing('listProjectAdmins'),
  getLinkedPullRequests: async () => missing('getLinkedPullRequests'),
  getDecisionsProperty: async () => missing('getDecisionsProperty'),
  setDecisionsProperty: async () => missing('setDecisionsProperty'),
  findCommentByMarker: async () => ({ ok: true, data: null }),
  addComment: async () => missing('addComment'),
});

const UNAVAILABLE: CompletenessEntry = { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' };

const twgDouble = (): TwgClient => {
  const unavailable = <T>(): TwgClassification<T> => ({
    outcome: 'UNAVAILABLE',
    entry: UNAVAILABLE,
    rows: [],
    pagesRead: 0,
    complete: false,
    failures: [],
  });

  return {
    runPersisted: async () => unavailable(),
    teamOwnership: async () => unavailable(),
    dependents: async () => unavailable(),
  };
};

/** Configure the memoized container before the first invocation reaches it. */
beforeAll(() => {
  handlers.container({
    appContext: () => ({
      environmentType: 'DEVELOPMENT',
      installationAri: { installationId: 'inst-1' },
    }),
    kvsClient: createInMemoryKvs().client,
    jira: jiraDouble(),
    confluence: null,
    twg: twgDouble(),
    llmClient: { chat: async () => ({ choices: [] }), list: async () => ({ models: [] }) },
    narrativeLlm: null,
    queue: { push: async () => undefined },
    counterStore: {
      preference: 'KVS_SHARDED',
      kvsClient: {
        get: async () => undefined,
        set: async () => undefined,
        scan: async () => ({ results: [] }),
      },
    },
    now: () => '2026-03-01T12:00:00.000Z',
    clock: () => 0,
    logger: { debug: () => {}, warn: () => {} },
  });
});

const runtime = (accountId: string = VIEWER): Record<string, unknown> => ({
  principal: { accountId },
});

/* -------------------------------------------------------------------------- */
/* Tests                                                                      */
/* -------------------------------------------------------------------------- */

describe('manifest function keys', () => {
  it('declares the nine handlers the design names', () => {
    expect(declaredHandlers()).toEqual([
      'panel',
      'dashboard',
      'admin',
      'getContract',
      'score',
      'requestApproval',
      'explain',
      'writeback',
      'gate',
    ]);
  });

  it('exports a callable function for every declared handler', () => {
    const exported = handlers as unknown as Record<string, unknown>;

    for (const name of declaredHandlers()) {
      expect(typeof exported[name], name).toBe('function');
    }
  });

  it('declares the consumer method the writeback export registers', () => {
    // `method: event-listener` in the `consumer` module is the definition key the resolver has to
    // define; a mismatch is silent at deploy time and fatal at delivery time.
    expect(manifest).toMatch(/queue:\s*writeback/);
    expect(manifest).toMatch(/method:\s*event-listener/);
  });
});

describe('panel', () => {
  it('answers a panel load', async () => {
    const response = (await handlers.panel(
      {
        call: { functionKey: 'getPanelData', payload: { workItemKey: 'IDG-1' } },
        context: { extension: { issue: { key: 'IDG-1', id: '10001' } } },
      },
      runtime(),
    )) as { ok: boolean };

    expect(response).toMatchObject({ ok: true });
  });

  it('refuses an invocation the platform attached no account to', async () => {
    const response = (await handlers.panel(
      { call: { functionKey: 'getPanelData', payload: { workItemKey: 'IDG-1' } }, context: {} },
      { principal: {} },
    )) as { ok: boolean; failure?: string };

    expect(response).toMatchObject({ ok: false, failure: 'VIEWER_UNRESOLVED' });
  });
});

describe('dashboard', () => {
  it('answers a metrics read', async () => {
    const response = (await handlers.dashboard(
      { call: { functionKey: 'getMetrics', payload: { projectKey: 'IDG' } }, context: {} },
      runtime(),
    )) as { ok: boolean; projectKey?: string };

    expect(response).toMatchObject({ ok: true, projectKey: 'IDG' });
  });
});

describe('admin', () => {
  it('answers the configuration read, seeding the install-time default', async () => {
    const response = (await handlers.admin(
      { call: { functionKey: 'getConfiguration', payload: {} }, context: {} },
      runtime(),
    )) as { ok: boolean; data?: { environment: string } };

    expect(response).toMatchObject({ ok: true });
    expect(response.data?.environment).toBe('development');
  });

  it('reports which spend counter store is in force', async () => {
    const response = (await handlers.admin(
      { call: { functionKey: 'getSpendUsage', payload: {} }, context: {} },
      runtime(),
    )) as { ok: boolean; data?: { counterStore: string; shards: number } };

    expect(response).toMatchObject({ ok: true });
    expect(response.data?.counterStore).toBe('KVS_SHARDED');
    expect(response.data?.shards).toBeGreaterThanOrEqual(1);
  });
});

describe('gate', () => {
  it('is exported as the gate-validator function', () => {
    expect(typeof handlers.gate).toBe('function');
  });

  it('answers a transition with the Forge result shape, failing a work item with no verdict', async () => {
    const answer = await handlers.gate({
      issue: { id: '10001', key: 'IDG-404' },
      user: { accountId: VIEWER },
      transition: { from: { id: '11' }, to: { id: '31' } },
    });

    expect(answer.result).toBe(false);
    expect(typeof answer.errorMessage).toBe('string');
  });

  it('fails closed on an argument that names no work item', async () => {
    await expect(handlers.gate(undefined)).resolves.toMatchObject({ result: false });
  });
});

describe('the four actions', () => {
  it('answers each one for an authenticated agent', async () => {
    const ctx = { principal: { accountId: 'agent-1' } };

    const results = await Promise.all([
      handlers.getContract({ workItemKey: 'IDG-1' }, ctx),
      handlers.score({ workItemKey: 'IDG-1', changedPaths: 'src/a.ts' }, ctx),
      handlers.requestApproval(
        { verdictId: 'v-1', justification: 'a justification long enough to pass' },
        ctx,
      ),
      handlers.explain({ verdictId: 'v-1' }, ctx),
    ]);

    for (const result of results) {
      expect(typeof result.ok).toBe('boolean');
      // No failure path on this surface may report an action (Req 11.5).
      expect(result).not.toHaveProperty('action');
    }
  });

  it('refuses an unidentified caller rather than guessing one', async () => {
    for (const handler of [
      handlers.getContract,
      handlers.score,
      handlers.requestApproval,
      handlers.explain,
    ]) {
      await expect(handler({ workItemKey: 'IDG-1', verdictId: 'v-1' }, {})).resolves.toMatchObject({
        ok: false,
        code: 'UNAUTHENTICATED',
      });
    }
  });
});

describe('writeback', () => {
  it('consumes a queue event without throwing', async () => {
    await expect(
      handlers.writeback(
        {
          call: { functionKey: 'event-listener', payload: { recordId: 'rec-1', attempt: 2 } },
          context: {},
        },
        {},
      ),
    ).resolves.toBe('DONE');
  });

  it('tolerates an event with no record id', async () => {
    await expect(
      handlers.writeback(
        { call: { functionKey: 'event-listener', payload: {} }, context: {} },
        {},
      ),
    ).resolves.toBe('DONE');
  });
});
