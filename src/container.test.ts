/**
 * The composition root (spec task 29.1).
 *
 * These are wiring tests, not behaviour tests: every rule the container exercises is already
 * tested where it lives. What is asserted here is what only the composition root can get wrong —
 * that STUB cannot be reached in production, that an unresolvable provider degrades to
 * DETERMINISTIC with an `ENGINE_ERROR` category, that the identity and the ledger selection are
 * actually supplied, and that each surface can be built and called without throwing.
 *
 * End-to-end behaviour across surfaces is task 29.2.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

// `@forge/llm` builds its client at import time and that constructor reads the Forge runtime, so
// importing the composition root outside a Forge sandbox needs the module stubbed — the same
// `vi.mock` the adapter's own tests use. Nothing here calls it: every container below is handed an
// explicit `llmClient`.
vi.mock('@forge/llm', () => ({ chat: vi.fn(), list: vi.fn(), stream: vi.fn() }));

import { defaultConfiguration } from './core/config';
import type { CoverageProvider } from './core/coverage/types';
import type { CompletenessEntry, DriftConfiguration, Environment } from './core/types';

import { createInMemoryKvs } from './adapters/storage/inMemoryKvs';
import type { JiraClient, JiraFailure, JiraResult } from './adapters/jira/jiraClient';
import type { TwgClassification, TwgClient } from './adapters/twg/twgClient';
import type { WriteBackQueue } from './adapters/events/writeBackQueue';
import type { ForgeLlmClient } from './adapters/llm/forgeLlmProvider';

import {
  COVERAGE_SUBSTITUTION_EVENT,
  agentChannelOf,
  createContainer,
  type Container,
  type ContainerOptions,
} from './container';
import {
  createActionHandlers,
  createAdminHandler,
  createDashboardHandler,
  createGateHandler,
  createPanelHandler,
  createWriteBackHandler,
} from './index';

/* -------------------------------------------------------------------------- */
/* Doubles                                                                    */
/* -------------------------------------------------------------------------- */

const VIEWER = 'viewer-1';

const failure = (operation: string): JiraFailure => ({
  kind: 'NOT_FOUND',
  cause: 'HTTP',
  operation,
  status: 404,
  attempts: 1,
});

const missing = <T>(operation: string): JiraResult<T> => ({ ok: false, failure: failure(operation) });

/**
 * A Jira client that answers every permission positively and holds no content.
 *
 * Permissions matter: the audit read and the contract read both run as the viewer, so a client
 * that refused them would short-circuit every surface before the wiring under test was reached.
 */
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

const unavailableRead = <T>(): TwgClassification<T> => ({
  outcome: 'UNAVAILABLE',
  entry: UNAVAILABLE,
  rows: [],
  pagesRead: 0,
  complete: false,
  failures: [],
});

const twgDouble = (): TwgClient => ({
  runPersisted: async () => unavailableRead(),
  teamOwnership: async () => unavailableRead(),
  dependents: async () => unavailableRead(),
});

const llmDouble = (): ForgeLlmClient => ({
  chat: async () => ({ choices: [] }),
  list: async () => ({ models: [] }),
});

const queueDouble = (): WriteBackQueue & { pushes: unknown[] } => {
  const pushes: unknown[] = [];

  return { pushes, push: async (event) => void pushes.push(event) };
};

interface Harness {
  readonly app: Container;
  readonly warnings: { event: string; detail?: unknown }[];
  readonly ledgerKeys: string[];
}

/**
 * A container with every platform seam bound to a double.
 *
 * The counter store is pinned to the sharded KVS fallback so the ledger runs against the same
 * recording client the assertions read; the selection itself is tested in
 * `spendCounterStoreSelection.test.ts`.
 */
const harness = (overrides: ContainerOptions = {}): Harness => {
  const warnings: { event: string; detail?: unknown }[] = [];
  const ledgerKeys: string[] = [];
  const kvs = createInMemoryKvs();

  const ledgerClient = {
    get: async <T>(key: string): Promise<T | undefined> => {
      ledgerKeys.push(key);

      return undefined;
    },
    set: async (): Promise<void> => {},
    scan: async <T>(prefix: string): Promise<{ results: { key: string; value: T }[] }> => {
      ledgerKeys.push(prefix);

      return { results: [] };
    },
  };

  const app = createContainer({
    appContext: () => ({
      environmentType: 'DEVELOPMENT',
      installationAri: { installationId: 'inst-1' },
    }),
    kvsClient: kvs.client,
    jira: jiraDouble(),
    confluence: null,
    twg: twgDouble(),
    llmClient: llmDouble(),
    narrativeLlm: null,
    queue: queueDouble(),
    counterStore: { preference: 'KVS_SHARDED', kvsClient: ledgerClient, shards: 4 },
    now: () => '2026-03-01T12:00:00.000Z',
    clock: () => 0,
    logger: {
      debug: () => {},
      warn: (event, detail) => void warnings.push({ event, detail }),
    },
    ...overrides,
  });

  return { app, warnings, ledgerKeys };
};

/** A configuration naming `provider` as the coverage provider. */
const configuredWith = (provider: string): DriftConfiguration =>
  ({ ...defaultConfiguration(), coverageProvider: provider } as DriftConfiguration);

const alwaysFails: CoverageProvider = {
  kind: 'STUB',
  assess: async () => ({ ok: false, reason: 'ENGINE_ERROR' }),
};

/* -------------------------------------------------------------------------- */
/* Identity (gap 3)                                                           */
/* -------------------------------------------------------------------------- */

describe('installation identity', () => {
  it('supplies the environment and installation id the runtime reports', () => {
    const { app } = harness();

    expect(app.environment).toBe('development');
    expect(app.installationId).toBe('inst-1');
    expect(app.identity.resolved).toBe(true);
  });

  it('reads an unreachable runtime as production with a shared bucket', () => {
    const { app, warnings } = harness({
      appContext: () => {
        throw new Error('Forge runtime not found.');
      },
    });

    expect(app.environment).toBe('production');
    expect(app.installationId).not.toBe('');
    expect(warnings.map((entry) => entry.event)).toContain('container.identityUnresolved');
  });

  it('lets an explicit identity win, for the harness and the seed script', () => {
    const { app } = harness({ environment: 'staging', installationId: 'inst-seed' });

    expect(app.environment).toBe('staging');
    expect(app.installationId).toBe('inst-seed');
  });

  it('names the spend bucket from the container environment', async () => {
    const { app, ledgerKeys } = harness();

    await app.spendGuard.usage({ environment: app.environment, month: '2026-03' });

    // `spend:{env}:{YYYY-MM}` reached the ledger, so the environment the container resolved is the
    // one the buckets are keyed by (Req 6.5).
    expect(ledgerKeys.some((key) => key.includes('spend:development:2026-03'))).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* STUB is unreachable in production (Req 22.7)                               */
/* -------------------------------------------------------------------------- */

describe('STUB is not in the production bundle (Req 22.7)', () => {
  it('registers only DETERMINISTIC and FORGE_LLM, in any environment', () => {
    for (const environment of ['production', 'staging', 'development'] as Environment[]) {
      const { app } = harness({ environment });

      // The registry reports in the fixed COVERAGE_PROVIDER_KINDS order, not insertion order.
      expect([...app.coverage.kinds()]).toEqual(['FORGE_LLM', 'DETERMINISTIC']);
      expect(app.coverage.has('STUB')).toBe(false);
    }
  });

  it('refuses a STUB registration in a production container', () => {
    const { app } = harness({ environment: 'production', allowTestProviders: true });

    // Both conditions are required, and production fails one of them however the flag is set.
    expect(app.coverage.testProvidersAllowed).toBe(false);
    expect(app.coverage.register('STUB', () => alwaysFails)).toBe(false);
    expect(app.coverage.has('STUB')).toBe(false);
  });

  it('resolves a stored STUB configuration to DETERMINISTIC with an ENGINE_ERROR category', () => {
    const { app, warnings } = harness({ environment: 'production' });

    const resolution = app.coverage.resolveFor(configuredWith('STUB'));

    expect(resolution.resolved).toBe('DETERMINISTIC');
    expect(resolution.requested).toBe('STUB');
    expect(resolution.substituted).toBe(true);
    expect([...resolution.reasonCodes]).toEqual(['ENGINE_ERROR']);
    expect(warnings).toContainEqual({
      event: COVERAGE_SUBSTITUTION_EVENT,
      detail: {
        requested: 'STUB',
        resolved: 'DETERMINISTIC',
        environment: 'production',
        reasonCodes: 'ENGINE_ERROR',
      },
    });
  });

  it('resolves a configuration that names no known provider the same way', () => {
    const { app, warnings } = harness({ environment: 'production' });

    const resolution = app.coverage.resolveFor(configuredWith('MAGIC'));

    expect(resolution.resolved).toBe('DETERMINISTIC');
    expect(resolution.requested).toBeNull();
    expect([...resolution.reasonCodes]).toEqual(['ENGINE_ERROR']);
    expect(
      warnings.filter((entry) => entry.event === COVERAGE_SUBSTITUTION_EVENT),
    ).toHaveLength(1);
  });

  it('logs nothing when the configured provider is the one that was built', () => {
    const { app, warnings } = harness();

    const resolution = app.coverage.resolveFor(configuredWith('FORGE_LLM'));

    expect(resolution.substituted).toBe(false);
    expect(warnings.filter((entry) => entry.event === COVERAGE_SUBSTITUTION_EVENT)).toEqual([]);
  });

  it('still allows a non-production harness to register STUB itself', () => {
    const { app } = harness({ environment: 'development', allowTestProviders: true });

    // The container never registers it; the registry merely permits a harness to. That is what
    // keeps `test/support/stubCoverage.ts` out of the bundle rather than behind a flag.
    expect(app.coverage.register('STUB', () => alwaysFails)).toBe(true);
    expect(app.coverage.has('STUB')).toBe(true);
  });

  it('is not imported by any module under src/', () => {
    const sources: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(path);
        } else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
          sources.push(path);
        }
      }
    };

    walk(join(process.cwd(), 'src'));
    expect(sources.length).toBeGreaterThan(50);

    // Import statements only: the composition root's own prose explains *why* the stub is absent,
    // and a prose mention is not a dependency.
    const offenders = sources.filter((path) =>
      readFileSync(path, 'utf8')
        .split('\n')
        .some(
          (line) =>
            /^\s*(import|export)\b[^;]*['"][^'"]*(test\/support|stubCoverage)/.test(line) ||
            /\b(require|import)\s*\(\s*['"][^'"]*(test\/support|stubCoverage)/.test(line),
        ),
    );

    expect(offenders).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* The ledger (gap 2)                                                         */
/* -------------------------------------------------------------------------- */

describe('spend ledger', () => {
  it('reports the selected store and its overshoot shard count to the admin page', async () => {
    const { app } = harness();

    await expect(app.counters.kind()).resolves.toBe('KVS_SHARDED');
    expect(app.counters.shards).toBe(4);
  });

  it('denies a reservation rather than throwing when the configuration cannot be read', async () => {
    const kvs = createInMemoryKvs();
    kvs.failOnce('scan', new Error('kvs unavailable'));

    const { app } = harness({ kvsClient: kvs.client });

    // The FORGE_LLM provider does not catch around `reserve`; a rejection there would unwind a
    // half-built verdict, so the facade refuses instead (Req 6.5, 11.2).
    await expect(
      app.spendGuard.reserve(
        { model: 'claude', maxInputTokens: 10, maxOutputTokens: 10 },
        {
          installationId: app.installationId,
          environment: app.environment,
          eventTimestamp: '2026-03-01T12:00:00.000Z',
        },
      ),
    ).resolves.toEqual({ granted: false, reason: 'LLM_BUDGET_EXHAUSTED' });
  });
});

/* -------------------------------------------------------------------------- */
/* Documented gaps (gaps 4, 5, 6)                                             */
/* -------------------------------------------------------------------------- */

describe('reported gaps', () => {
  it('names the fail-safe approval team reader, the Decision_Log space, and site patterns', () => {
    const { app } = harness();
    const ids = app.gaps.map((gap) => gap.id);

    expect(ids).toContain('APPROVAL_TEAM_MEMBERSHIP');
    expect(ids).toContain('DECISION_LOG_SPACE');
    expect(ids).toContain('SITE_SECRET_PATTERNS');
  });

  it('drops a gap once it is wired', () => {
    const { app } = harness({
      decisionLogSpaceKey: 'IDG',
      secretPatterns: [{ name: 'site', category: 'API_KEY', regex: /zzz/ }],
      teams: { teamMembers: async () => ({ owningTeamMembers: ['a'], complete: true }) },
    });

    const ids = app.gaps.map((gap) => gap.id);

    expect(ids).not.toContain('APPROVAL_TEAM_MEMBERSHIP');
    expect(ids).not.toContain('DECISION_LOG_SPACE');
    expect(ids).not.toContain('SITE_SECRET_PATTERNS');
  });
});

/* -------------------------------------------------------------------------- */
/* The channel (Req 11.1, 17.2)                                               */
/* -------------------------------------------------------------------------- */

describe('agentChannelOf', () => {
  it('reads the MCP module key as the MCP channel', () => {
    expect(agentChannelOf({ moduleKey: 'idg-mcp' })).toBe('MCP');
    expect(agentChannelOf({ module: { key: 'idg-mcp' } })).toBe('MCP');
    expect(agentChannelOf({}, { environment: 'production', installationId: 'i', moduleKey: 'idg-mcp', resolved: true })).toBe('MCP');
  });

  it('reads the agent module key as the Rovo channel', () => {
    expect(agentChannelOf({ moduleKey: 'idg-agent' })).toBe('ROVO_AGENT');
  });

  it('reads anything else as the plain action channel, never as a human', () => {
    expect(agentChannelOf(undefined)).toBe('ACTION');
    expect(agentChannelOf({ moduleKey: 'idg-issue-panel' })).toBe('ACTION');
    // The one value that must never widen a caller's standing.
    expect(agentChannelOf({ channel: 'HUMAN_UI' })).toBe('ACTION');
  });
});

/* -------------------------------------------------------------------------- */
/* Every surface builds and answers                                           */
/* -------------------------------------------------------------------------- */

describe('surfaces wire without error', () => {
  const invocation = (functionKey: string, payload: unknown) => ({
    call: { functionKey, payload },
    context: { extension: { issue: { key: 'IDG-1', id: '10001' } } },
  });

  /**
   * The second argument Forge hands a definitions handler.
   *
   * `Resolver.getDefinitions()` builds `request.context.accountId` from
   * `backendRuntimePayload.principal.accountId` and *overwrites* whatever the invocation context
   * carried, so this — not `context` — is where the caller's identity comes from.
   */
  const runtime = (accountId: string = VIEWER): Record<string, unknown> => ({
    principal: { accountId },
  });

  /** The same envelope with no principal: an invocation the platform attached no account to. */
  const anonymous = (): Record<string, unknown> => ({ principal: {} });

  it('answers every panel definition', async () => {
    const { app } = harness();
    const handler = createPanelHandler(app);

    for (const definition of [
      'getPanelData',
      'refreshContract',
      'listLinkedPullRequests',
      'scorePullRequest',
      'requestApproval',
      'approve',
      'reject',
      'resolveApproval',
    ]) {
      const response = (await handler(
        invocation(definition, {
          workItemKey: 'IDG-1',
          issueId: '10001',
          verdictId: 'v-1',
          justification: 'a justification long enough to pass',
          decision: 'APPROVE',
          changedPaths: 'src/a.ts',
        }),
        runtime(),
      )) as { ok: boolean };

      expect(typeof response.ok, definition).toBe('boolean');
    }
  });

  it('answers the panel load with data rather than a refusal', async () => {
    const { app } = harness();
    const handler = createPanelHandler(app);

    const response = (await handler(
      invocation('getPanelData', { workItemKey: 'IDG-1' }),
      runtime(),
    )) as { ok: boolean; contract?: { workItemKey: string } };

    expect(response).toMatchObject({ ok: true });
    expect(response.contract?.workItemKey).toBe('IDG-1');
  });

  it('answers the dashboard metrics read', async () => {
    const { app } = harness();
    const handler = createDashboardHandler(app);

    const response = (await handler(
      invocation('getMetrics', { projectKey: 'IDG' }),
      runtime(),
    )) as { ok: boolean; projectKey?: string };

    expect(response).toMatchObject({ ok: true });
    expect(response.projectKey).toBe('IDG');
  });

  it('refuses an unauthenticated dashboard read', async () => {
    const { app } = harness();
    const handler = createDashboardHandler(app);

    const response = (await handler(
      { call: { functionKey: 'getMetrics', payload: { projectKey: 'IDG' } }, context: {} },
      anonymous(),
    )) as { ok: boolean; code?: string };

    expect(response).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
  });

  it('answers every admin definition', async () => {
    const { app } = harness();
    const handler = createAdminHandler(app);

    for (const definition of [
      'getConfiguration',
      'updateConfiguration',
      'setRegisteredAgents',
      'putPolicyRule',
      'deletePolicyRule',
      'setProtectedAreas',
      'getSpendUsage',
      'exportUsageJson',
    ]) {
      const response = (await handler(
        invocation(definition, {
          authorityWorkItemKey: 'IDG-1',
          configuration: defaultConfiguration(),
          accountIds: [],
          globs: [],
          id: 'rule-1',
          rule: { id: 'rule-1', action: 'DENY' },
        }),
        runtime(),
      )) as { ok: boolean };

      expect(typeof response.ok, definition).toBe('boolean');
    }
  });

  it('refuses an admin write with no account id, before building the resolver', async () => {
    const { app } = harness();
    const handler = createAdminHandler(app);

    const response = (await handler(
      { call: { functionKey: 'setProtectedAreas', payload: { globs: [] } }, context: {} },
      anonymous(),
    )) as { ok: boolean; reason?: string };

    expect(response).toMatchObject({ ok: false, reason: 'UNIDENTIFIED_ACTOR' });
  });

  it('answers the four action handlers', async () => {
    const { app } = harness();
    const handlers = createActionHandlers(app);
    const ctx = { accountId: 'agent-1' };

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
    }
  });

  it('refuses an action with no authenticated account', async () => {
    const { app } = harness();
    const handlers = createActionHandlers(app);

    const result = (await handlers.getContract({ workItemKey: 'IDG-1' }, {})) as {
      ok: boolean;
      code?: string;
    };

    expect(result).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
  });

  it('shapes an MCP invocation into the MCP envelope', async () => {
    const { app } = harness();
    const handlers = createActionHandlers(app);

    const result = (await handlers.getContract(
      { workItemKey: 'IDG-1' },
      { accountId: 'agent-1', moduleKey: 'idg-mcp' },
    )) as { ok: boolean; tool?: string; surface?: string; mcpModule?: string };

    // The MCP envelope head, which the plain action result does not carry (Req 17.3).
    expect(result.tool).toBe('get_intent_contract');
    expect(result.surface).toBe('MCP');
    expect(result.mcpModule).toBe('idg-mcp');
  });

  it('answers the write-back consumer without throwing', async () => {
    const { app } = harness();
    const handler = createWriteBackHandler(app);

    const state = await handler({
      call: { functionKey: 'event-listener', payload: { recordId: 'rec-1', attempt: 1 } },
      context: {},
    });

    // Nothing is pending in an empty store, so a duplicate delivery writes nothing (Req 13.6).
    expect(state).toBe('DONE');
  });

  it('tolerates a malformed queue event', async () => {
    const { app } = harness();
    const handler = createWriteBackHandler(app);

    await expect(
      handler({ call: { functionKey: 'event-listener', payload: {} }, context: {} }),
    ).resolves.toBe('DONE');
  });
});

/* -------------------------------------------------------------------------- */
/* Construction                                                               */
/* -------------------------------------------------------------------------- */

describe('construction', () => {
  it('makes no platform call while building the graph', () => {
    const kvs = createInMemoryKvs();
    const migrate = vi.fn(async () => []);
    const llm = { chat: vi.fn(async () => ({ choices: [] })), list: vi.fn(async () => ({})) };
    const queue = queueDouble();

    const app = createContainer({
      appContext: () => ({ environmentType: 'DEVELOPMENT', installationAri: { installationId: 'i' } }),
      kvsClient: kvs.client,
      jira: jiraDouble(),
      confluence: null,
      twg: twgDouble(),
      llmClient: llm,
      narrativeLlm: null,
      queue,
      counterStore: { probe: { migrate } },
      logger: { debug: () => {}, warn: () => {} },
    });

    expect(app.counters.settled()).toBeNull();
    expect(kvs.log).toEqual([]);
    expect(migrate).not.toHaveBeenCalled();
    expect(llm.list).not.toHaveBeenCalled();
    expect(queue.pushes).toEqual([]);
  });

  it('builds every collaborator the surfaces depend on', () => {
    const { app } = harness();

    for (const built of [
      app.audit,
      app.contracts,
      app.verdicts,
      app.approvals,
      app.explanations,
      app.ingestor,
      app.blast,
      app.criteria,
      app.writeBack,
      app.panel,
      app.dashboard,
      app.actions,
      app.gate,
    ]) {
      expect(built).toBeTruthy();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Transition_Gate (Req 24)                                                   */
/* -------------------------------------------------------------------------- */

describe('transition gate wiring', () => {
  const argument = {
    issue: { id: '10001', key: 'IDG-7' },
    user: { accountId: 'acct-1' },
    transition: { from: { id: '11' }, to: { id: '31' } },
  };

  it('fails a work item with no verdict by default and appends a dated gate entry', async () => {
    const kvs = createInMemoryKvs();
    const { app } = harness({ kvsClient: kvs.client });

    const answer = await createGateHandler(app)(argument);

    expect(answer.result).toBe(false);
    expect(answer.errorMessage).toContain('no Intent Drift Guard verdict');

    // The clock is the container's `now`: the entry is keyed by its UTC day.
    const entries = kvs.keys().filter((key) => key.startsWith('gate:IDG:20260301:'));
    expect(entries).toHaveLength(1);
    expect(kvs.raw<{ payload?: unknown }>(entries[0] as string)).toMatchObject({
      payload: {
        workItemKey: 'IDG-7',
        projectKey: 'IDG',
        actor: 'acct-1',
        outcome: 'FAIL',
        reasonCode: 'GATE_NO_VERDICT',
        createdAt: '2026-03-01T12:00:00.000Z',
      },
    });
  });

  it('adds no Jira comment and calls no model, graph, or scorer collaborator', async () => {
    const jira = jiraDouble();
    const addComment = vi.spyOn(jira, 'addComment');
    const setProperty = vi.spyOn(jira, 'setDecisionsProperty');
    const twg = twgDouble();
    const twgCalls = [
      vi.spyOn(twg, 'runPersisted'),
      vi.spyOn(twg, 'teamOwnership'),
      vi.spyOn(twg, 'dependents'),
    ];
    const llm = llmDouble();
    const chat = vi.spyOn(llm, 'chat');
    const { app } = harness({ jira, twg, llmClient: llm });

    await app.gate.validate({ workItemKey: 'IDG-7', actor: 'acct-1' });

    expect(addComment).not.toHaveBeenCalled();
    expect(setProperty).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
    for (const call of twgCalls) {
      expect(call).not.toHaveBeenCalled();
    }
  });

  it('fails closed when stored state cannot be read', async () => {
    const kvs = createInMemoryKvs();
    const { app } = harness({ kvsClient: kvs.client });
    kvs.failOnce('scan');
    kvs.failOnce('get');

    const answer = await createGateHandler(app)(argument);

    expect(answer.result).toBe(false);
    expect(answer.errorMessage).toContain('could not read the stored verdict state');
  });
});
