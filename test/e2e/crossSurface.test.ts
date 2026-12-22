/**
 * End-to-end integration tests across surfaces (spec task 29.2; Req 13.6, 17.5, 19.3).
 *
 * These run the real composition root (`src/container.ts`) and the real manifest exports
 * (`src/index.ts`) over the in-memory Forge world in `test/support/forgeWorld.ts`. Nothing between
 * the handler and the fake platform is replaced: the repositories are the real ones over an
 * in-memory KVS, the verdict service is the real one, and the surfaces are driven exactly as Forge
 * would drive them — a resolver envelope for the panel, the dashboard, and the queue consumer,
 * and a payload plus invocation context for the actions and MCP tools.
 *
 * Each rule these tests touch is already tested where it lives. What is asserted here is what only
 * the *composition* can get wrong: that a record written through one surface is the record the
 * next surface reads, that identity and channel survive the hand-offs, and that the three cases
 * named by the task hold when everything is wired together:
 *
 * 1. an MCP pre-flight, then a panel pull-request score, link their records and are counted as
 *    drift caught before review (Req 17.5, 19.3);
 * 2. an approval raised and settled through the panel is written back exactly once, however many
 *    times the queue delivers it (Req 13.6);
 * 3. the production bundle contains no STUB provider (Req 22.7).
 */

import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { beforeAll, describe, expect, it, vi } from 'vitest';

// `@forge/llm` builds its client at import time and that constructor reads the Forge runtime.
// Nothing here calls it: the container is handed an explicit `llmClient`.
vi.mock('@forge/llm', () => ({ chat: vi.fn(), list: vi.fn(), stream: vi.fn() }));

import { defaultConfiguration } from '../../src/core/config';
import type { DriftMetrics } from '../../src/core/metrics';
import type { DecisionRecord } from '../../src/core/types';
import { createContainer } from '../../src/container';
import * as handlers from '../../src/index';

import { createForgeWorld, type ForgeWorld } from '../support/forgeWorld';

/* -------------------------------------------------------------------------- */
/* The world                                                                  */
/* -------------------------------------------------------------------------- */

const DEV = 'dev-1';
const AGENT = 'agent-1';
const ADMIN = 'admin-1';

const PR = {
  provider: 'bitbucket',
  repository: 'payments/refund-service',
  id: '42',
  url: 'https://bitbucket.example.org/payments/refund-service/pull-requests/42',
} as const;

const DESCRIPTION = [
  'Retry failed refund webhooks so a refund is never silently lost.',
  '',
  'Scope: src/payments/refunds/**',
  '',
  '## Acceptance Criteria',
  '- AC-1: Refund webhook failures are retried with exponential backoff',
  '- AC-2: Every retry attempt is recorded in the audit log',
].join('\n');

const world: ForgeWorld = createForgeWorld();
const warnings: { event: string; detail?: unknown }[] = [];

/** One second per reading, so every instant is distinct and strictly increasing (Req 19.3). */
let tick = 0;
const BASE_MS = Date.parse('2026-03-01T12:00:00.000Z');
const nextInstant = (): string => new Date(BASE_MS + 1_000 * tick++).toISOString();

beforeAll(async () => {
  world.setWorkItem({ key: 'IDG-1', id: '10001', summary: 'Retry refund webhooks', description: DESCRIPTION });
  world.setWorkItem({ key: 'IDG-2', id: '10002', summary: 'Retry refund webhooks, part 2', description: DESCRIPTION });
  world.setWorkItem({ key: 'IDG-3', id: '10003', summary: 'Retry refund webhooks, part 3', description: DESCRIPTION });

  // The memoized container is configured before the first invocation reaches it, so every call
  // below goes through the exports the manifest names.
  handlers.container({
    appContext: () => ({
      environmentType: 'DEVELOPMENT',
      installationAri: { installationId: 'inst-e2e' },
    }),
    kvsClient: world.kvs.client,
    jira: world.jira,
    confluence: world.confluence,
    twg: world.twg,
    llmClient: world.llm,
    narrativeLlm: null,
    queue: world.queue,
    decisionLogSpaceKey: 'IDG',
    counterStore: { preference: 'KVS_SHARDED' },
    now: nextInstant,
    clock: () => 0,
    logger: { debug: () => {}, warn: (event, detail) => void warnings.push({ event, detail }) },
  });

  // No installation step: nobody opens the admin page in this world. Write-back stores the
  // install-time Drift_Configuration as version 1 the first time a Verdict cites it (Req 9.6).
});

/* -------------------------------------------------------------------------- */
/* Invocation helpers                                                         */
/* -------------------------------------------------------------------------- */

/**
 * A surface's answer, read loosely.
 *
 * Every surface returns its own discriminated union, and these tests assert on the fields they
 * care about by name. Typing each reply precisely would restate the surfaces' types here, so the
 * replies are read as untyped JSON, which is also what crosses the Forge boundary.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = Record<string, any>;

/** A UI Kit resolver invocation: `principal` is where the platform puts the account id. */
const resolverCall = async (
  handler: typeof handlers.panel,
  accountId: string,
  functionKey: string,
  payload: unknown,
  issue: { key: string; id: string } = { key: 'IDG-1', id: '10001' },
): Promise<Reply> => {
  world.actAs(accountId);

  return (await handler(
    { call: { functionKey, payload }, context: { extension: { issue } } },
    { principal: { accountId } },
  )) as Reply;
};

const panel = (accountId: string, functionKey: string, payload: unknown, issue?: { key: string; id: string }) =>
  resolverCall(handlers.panel, accountId, functionKey, payload, issue);

/** An MCP tool call: the module key is what routes it to the pre-flight envelope. */
const mcp = async (
  handler: typeof handlers.score,
  accountId: string,
  payload: unknown,
): Promise<Reply> => {
  world.actAs(accountId);

  return (await handler(payload, { accountId, moduleKey: 'idg-mcp' })) as Reply;
};

/** The queue consumer, delivering one event the way the platform does. */
const deliver = async (event: Record<string, unknown>): Promise<unknown> => {
  world.actAs(DEV);

  return handlers.writeback({ call: { functionKey: 'event-listener', payload: event }, context: {} }, {});
};

const recordsFor = async (workItemKey: string): Promise<readonly DecisionRecord[]> => {
  world.actAs(DEV);

  return (
    await handlers.container().audit.query({ workItemKey }, { accountId: DEV, origin: 'HUMAN_UI' })
  ).records;
};

/* -------------------------------------------------------------------------- */
/* 1. MCP pre-flight, then panel PR score (Req 17.5, 19.3)                    */
/* -------------------------------------------------------------------------- */

describe('MCP pre-flight, then a panel pull-request score', () => {
  const state: {
    preflight?: Reply;
    listed?: Reply;
    scored?: Reply;
    metrics?: Reply;
    records?: readonly DecisionRecord[];
  } = {};

  beforeAll(async () => {
    state.preflight = await mcp(handlers.score, AGENT, {
      workItemKey: 'IDG-1',
      changedPaths: 'src/payments/refunds/retry.ts, src/auth/session.ts, infra/terraform/main.tf',
      changeSummary: 'Add refund retries and tidy a few unrelated modules',
    });

    // The developer fixes the plan: the pull request now touches only the declared area, and its
    // description names the criteria it implements. Development information exposes the paths.
    world.setLinkedPullRequests('10001', [
      {
        ref: { ...PR },
        title: 'Retry refund webhooks',
        status: 'OPEN',
        lastUpdate: '2026-03-01T12:30:00.000Z',
        changedPaths: ['src/payments/refunds/retry.ts', 'src/payments/refunds/retry.test.ts'],
      },
    ]);

    state.listed = await panel(DEV, 'listLinkedPullRequests', { issueId: '10001' });

    state.scored = await panel(DEV, 'scorePullRequest', {
      workItemKey: 'IDG-1',
      issueId: '10001',
      pullRequest: { ...PR },
      changedPaths: ['src/payments/refunds/retry.ts', 'src/payments/refunds/retry.test.ts'],
      diffSummary: 'Implements AC-1 and AC-2: retry refund webhooks with backoff and log attempts',
    });

    state.records = await recordsFor('IDG-1');

    state.metrics = await resolverCall(handlers.dashboard, DEV, 'getMetrics', { projectKey: 'IDG' });
  });

  it('answers the planned drift over MCP with the Req 17.3 pre-flight envelope', () => {
    const response = state.preflight as Reply;

    expect(response).toMatchObject({ ok: true, outcome: 'OK', tool: 'score_change_drift', surface: 'MCP' });
    expect(['ASK', 'BLOCK']).toContain(response.result.decision);
    expect(response.result.preflight).toBe(true);
    expect(response.result.outOfScopePaths).toEqual(
      expect.arrayContaining(['src/auth/session.ts', 'infra/terraform/main.tf']),
    );
    expect(response.result.outOfScopePaths).not.toContain('src/payments/refunds/retry.ts');
    // Neither criterion is addressed by the planned change: the deterministic fallback reads AC-1
    // as not addressed and AC-2 as at most partial (the file name shares one token with it).
    const unmet = [...response.result.unaddressedCriteria, ...response.result.partialCriteria].map(
      (criterion: { id: string }) => criterion.id,
    );

    expect(response.result.unaddressedCriteria.map((c: { id: string }) => c.id)).toContain('AC-1');
    expect(unmet).toEqual(expect.arrayContaining(['AC-1', 'AC-2']));
    expect(response.result.suggestions.length).toBeGreaterThan(0);
  });

  it('treats the MCP caller as an agent with the authenticated user as operator (Req 17.2)', () => {
    const { authorship } = (state.preflight as Reply).result;

    expect(authorship.type).toBe('AGENT');
    expect(authorship.agentOperator).toBe(AGENT);
    expect(authorship.declaredByCaller).toBe(false);
  });

  it('writes the pre-flight Decision_Record marked PREFLIGHT (Req 17.4)', () => {
    const view = (state.preflight as Reply).result.decisionRecord;
    const stored = (state.records ?? []).find((record) => record.id === view.id);

    expect(view).toMatchObject({ kind: 'VERDICT', preflight: true, persisted: true });
    expect(stored?.preflight).toBe(true);
    expect(stored?.verdict?.preflight).toBe(true);
    expect(stored?.verdict?.surface).toBe('MCP');
  });

  it('offers the linked pull request to the panel, with the paths development information exposed', () => {
    expect(state.listed).toMatchObject({ ok: true, omitted: false });
    expect(state.listed?.pullRequests).toHaveLength(1);
    expect(state.listed?.pullRequests[0].changedPaths).toContain('src/payments/refunds/retry.ts');
  });

  it('clears the corrected pull request on the panel with a verdict of its own', () => {
    expect(state.scored).toMatchObject({ ok: true, source: 'PULL_REQUEST', action: 'ALLOW', persisted: true });
    expect(state.scored?.verdict.preflight).toBe(false);
    expect(state.scored?.verdict.surface).toBe('PANEL');
    expect(state.scored?.recordId).toBe(state.scored?.verdict.id);
  });

  it('links the pull request record to the pre-flight record for the same work item (Req 17.5)', () => {
    const preflightId = (state.preflight as Reply).result.decisionRecord.id as string;
    const pullRequestRecord = (state.records ?? []).find((record) => record.id === state.scored?.recordId);

    expect(pullRequestRecord).toBeDefined();
    expect(pullRequestRecord?.preflight).not.toBe(true);
    expect(pullRequestRecord?.linkedPreflightIds).toEqual([preflightId]);
  });

  it('counts the pair as drift caught before review on the dashboard (Req 19.3)', () => {
    const metrics = (state.metrics as { ok: boolean; metrics?: DriftMetrics }).metrics;

    expect(state.metrics).toMatchObject({ ok: true, projectKey: 'IDG' });
    expect(metrics?.driftCaughtBeforeReview).toEqual({ preflightVerdicts: 1, workItems: 1 });
    expect(metrics?.phases.counts.PREFLIGHT).toBe(1);
    expect(metrics?.phases.counts.POST_CHANGE).toBe(1);
  });

  it('keeps the ALLOW/ASK/BLOCK counts summing to the verdict total (Req 19.6)', () => {
    const metrics = (state.metrics as { metrics: DriftMetrics }).metrics;
    const { ALLOW, ASK, BLOCK } = metrics.verdictActions.counts;

    expect(ALLOW + ASK + BLOCK).toBe(metrics.totals.verdicts);
    expect(metrics.totals.verdicts).toBe(2);
  });

  it('does not count a pre-flight that was never followed by a cleared change', async () => {
    // A second work item with a flagged pre-flight and no pull request: nothing was caught.
    const response = await mcp(handlers.score, AGENT, {
      workItemKey: 'IDG-2',
      changedPaths: 'src/auth/session.ts',
      changeSummary: 'Unrelated session work',
    });
    const metrics = (await resolverCall(handlers.dashboard, DEV, 'getMetrics', { projectKey: 'IDG' }))
      .metrics as DriftMetrics;

    expect(['ASK', 'BLOCK']).toContain(response.result.decision);
    expect(metrics.driftCaughtBeforeReview).toEqual({ preflightVerdicts: 1, workItems: 1 });
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Approval through the panel writes back exactly once (Req 13.6)          */
/* -------------------------------------------------------------------------- */

describe('an approval flow through the panel', () => {
  const ISSUE = { key: 'IDG-3', id: '10003' };
  const JUSTIFICATION = 'Hotfix agreed with the on-call lead and tracked in the incident record';

  const state: {
    scored?: Reply;
    requested?: Reply;
    selfApproval?: Reply;
    approved?: Reply;
    reloaded?: Reply;
    eventIds: string[];
    deliveries: unknown[];
    records: readonly DecisionRecord[];
  } = { eventIds: [], deliveries: [], records: [] };

  beforeAll(async () => {
    state.scored = await panel(
      DEV,
      'scorePullRequest',
      {
        workItemKey: 'IDG-3',
        issueId: '10003',
        pullRequest: { ...PR, id: '43', url: `${PR.url.replace('42', '43')}` },
        changedPaths: 'src/auth/session.ts, infra/terraform/main.tf',
        diffSummary: 'Session cleanup',
      },
      ISSUE,
    );

    const verdictId = state.scored.verdict?.id as string;

    state.requested = await panel(DEV, 'requestApproval', { verdictId, justification: JUSTIFICATION }, ISSUE);
    state.selfApproval = await panel(DEV, 'approve', { verdictId }, ISSUE);
    state.approved = await panel(ADMIN, 'approve', { verdictId }, ISSUE);
    state.reloaded = await panel(DEV, 'getPanelData', { workItemKey: 'IDG-3' }, ISSUE);

    // At-least-once delivery: every queued event for this work item arrives three times.
    const events = world.queue.events.filter((event) => event.workItemKey === 'IDG-3');

    state.eventIds = [...new Set(events.map((event) => event.recordId))];

    for (const event of events) {
      for (let delivery = 0; delivery < 3; delivery += 1) {
        state.deliveries.push(await deliver(event));
      }
    }

    state.records = await recordsFor('IDG-3');
  });

  it('refuses the change as drift, so there is something to override', () => {
    expect(state.scored).toMatchObject({ ok: true, persisted: true });
    expect(['ASK', 'BLOCK']).toContain(state.scored?.action);
  });

  it('accepts the request from the developer and routes it to the administrators (Req 12.9)', () => {
    expect(state.requested).toMatchObject({ ok: true, created: true, adminsUnresolved: true });
    expect(state.requested?.approval).toMatchObject({
      status: 'PENDING',
      requester: DEV,
      originalAction: state.scored?.action,
    });
  });

  it('refuses the requester approving their own override (Req 12.3)', () => {
    expect(state.selfApproval).toMatchObject({
      ok: false,
      outcome: 'REFUSED',
      refusal: 'SELF_APPROVAL_REJECTED',
    });
  });

  it('lets a project administrator approve, recording it and queueing one write-back (Req 12.5, 12.7)', () => {
    expect(state.approved).toMatchObject({
      ok: true,
      outcome: 'APPROVED',
      approver: ADMIN,
      authority: 'PROJECT_ADMIN',
      recorded: true,
      writeBackEnqueued: true,
    });
    expect(state.approved?.recordId).toBe(`${state.requested?.approval.requestId}.approval`);
  });

  it('shows the settled approval on the next panel load', () => {
    const verdict = state.reloaded?.verdicts.find(
      (entry: { verdictId: string }) => entry.verdictId === state.scored?.verdict.id,
    );

    expect(state.reloaded).toMatchObject({ ok: true });
    expect(verdict?.approval).toMatchObject({ status: 'APPROVED' });
  });

  it('queued a write-back for the Verdict and for the approval outcome, and nothing for the refusals', () => {
    expect([...state.eventIds].sort()).toEqual(
      [state.scored?.recordId, state.approved?.recordId].sort(),
    );
  });

  it('answers every delivery with DONE', () => {
    expect(state.deliveries).toHaveLength(state.eventIds.length * 3);
    expect(new Set(state.deliveries)).toEqual(new Set(['DONE']));
  });

  it('wrote one Jira comment per record, however many times it was delivered (Req 13.6)', () => {
    const comments = world.comments('IDG-3');

    expect(comments.map((comment) => comment.recordId).sort()).toEqual([...state.eventIds].sort());
  });

  it('wrote one issue-property entry per record (Req 13.1, 13.6)', () => {
    const entries = world.property('IDG-3')?.entries ?? [];

    expect(entries.map((entry) => entry.recordId).sort()).toEqual([...state.eventIds].sort());
  });

  it('wrote one Decision_Log entry per record, creating the page once (Req 13.3, 13.4, 13.6)', () => {
    const entries = world.decisionLogEntries().filter((entry) => entry.workItemKey === 'IDG-3');

    expect(entries.map((entry) => entry.recordId).sort()).toEqual([...state.eventIds].sort());
    expect(world.decisionLogPages()).toHaveLength(1);
  });

  it('settled both records, leaving none pending (Req 13.5)', () => {
    expect(state.records.map((record) => record.writeBackState)).toEqual(['DONE', 'DONE']);
  });
});

/* -------------------------------------------------------------------------- */
/* Write-back on a fresh installation (Req 9.6, 13.5)                         */
/* -------------------------------------------------------------------------- */

describe('write-back on an installation whose admin page was never opened', () => {
  const build = (environment: 'development' | 'production') => {
    const fresh = createForgeWorld();

    fresh.setWorkItem({ key: 'IDG-1', id: '10001', summary: 'Retry refund webhooks', description: DESCRIPTION });

    const app = createContainer({
      environment,
      installationId: 'inst-fresh',
      kvsClient: fresh.kvs.client,
      jira: fresh.jira,
      confluence: fresh.confluence,
      twg: fresh.twg,
      llmClient: fresh.llm,
      narrativeLlm: null,
      queue: fresh.queue,
      decisionLogSpaceKey: 'IDG',
      counterStore: { preference: 'KVS_SHARDED' },
      logger: { debug: () => {}, warn: () => {} },
    });

    return { fresh, app };
  };

  const scoreAndDeliver = async (fresh: ForgeWorld, app: ReturnType<typeof createContainer>) => {
    fresh.actAs(DEV);

    const scored = (await handlers.createActionHandlers(app).score(
      // Out-of-scope paths, so the Verdict is an ASK or BLOCK and earns a comment.
      { workItemKey: 'IDG-1', changedPaths: 'src/auth/session.ts, infra/terraform/main.tf' },
      { accountId: DEV },
    )) as { ok: boolean };
    const events = fresh.queue.events.filter((event) => event.workItemKey === 'IDG-1');
    const consumer = handlers.createWriteBackHandler(app);
    const outcomes: unknown[] = [];

    for (const event of events) {
      outcomes.push(
        await consumer({ call: { functionKey: 'event-listener', payload: event }, context: {} }, {}),
      );
    }

    return { scored, events, outcomes };
  };

  it('writes the Verdict comment, property entry, and Decision_Log entry without it', async () => {
    const { fresh, app } = build('development');

    // Nothing is stored yet: the configuration in force is the in-memory default.
    expect(await app.config()).toMatchObject({ version: 1 });
    expect(storedConfigKeys(fresh)).toEqual([]);

    const { scored, events, outcomes } = await scoreAndDeliver(fresh, app);

    expect(scored.ok).toBe(true);
    expect(events.length).toBeGreaterThan(0);
    expect(new Set(outcomes)).toEqual(new Set(['DONE']));
    expect(fresh.comments('IDG-1')).toHaveLength(events.length);
    expect(fresh.property('IDG-1')?.entries).toHaveLength(events.length);
    expect(fresh.decisionLogEntries().filter((entry) => entry.workItemKey === 'IDG-1')).toHaveLength(events.length);
    expect((await recordsForWorld(fresh, app)).map((record) => record.writeBackState)).toEqual(
      events.map(() => 'DONE'),
    );

    // Version 1 is now stored: exactly the install-time default, and nothing else.
    expect(storedConfigKeys(fresh).sort()).toEqual(['config:1', 'config:latest']);
    expect(await app.config()).toEqual(defaultConfiguration());
  });

  it('stores version 1 idempotently: a repeat delivery never mints a second one', async () => {
    const { fresh, app } = build('development');

    await scoreAndDeliver(fresh, app);

    const consumer = handlers.createWriteBackHandler(app);
    const event = fresh.queue.events.find((entry) => entry.workItemKey === 'IDG-1');

    await consumer({ call: { functionKey: 'event-listener', payload: event }, context: {} }, {});

    expect(storedConfigKeys(fresh).sort()).toEqual(['config:1', 'config:latest']);
    expect(await app.config()).toEqual(defaultConfiguration());
    expect(fresh.comments('IDG-1')).toHaveLength(
      fresh.queue.events.filter((entry) => entry.workItemKey === 'IDG-1').length,
    );
  });

  it('still refuses a STUB configuration in production after the lazy install', async () => {
    const { fresh, app } = build('production');

    await scoreAndDeliver(fresh, app);

    expect((await app.config()).coverageProvider).not.toBe('STUB');
    expect(app.coverage.has('STUB')).toBe(false);
  });
});

/** Every stored Drift_Configuration key in an isolated world. */
const storedConfigKeys = (isolated: ForgeWorld): string[] =>
  isolated.kvs.keys().filter((key) => key.startsWith('config:'));

/** The Decision_Records for IDG-1 in an isolated world. */
const recordsForWorld = async (
  isolated: ForgeWorld,
  app: ReturnType<typeof createContainer>,
): Promise<readonly DecisionRecord[]> => {
  isolated.actAs(DEV);

  return (await app.audit.query({ workItemKey: 'IDG-1' }, { accountId: DEV, origin: 'HUMAN_UI' })).records;
};

/* -------------------------------------------------------------------------- */
/* Degraded input, composed (Req 4.1, 8.2, 11.3, 11.5)                         */
/* -------------------------------------------------------------------------- */

describe('a change with no usable path list', () => {
  it('is never cleared on the panel: separator-only paths assert no listing, so the score is unavailable', async () => {
    const response = await panel(
      DEV,
      'scorePullRequest',
      {
        workItemKey: 'IDG-2',
        issueId: '10002',
        pullRequest: { ...PR, id: '44', url: PR.url.replace('42', '44') },
        changedPaths: ' , ,\n,',
      },
      { key: 'IDG-2', id: '10002' },
    );

    // Reading ", ," as "a listing of zero files" would report a clean change. It is an omission:
    // the paths were not seen, scope and blast drop out, and the fallback coverage assessment is
    // the only contributor, so the floor leaves the score UNAVAILABLE rather than a number.
    expect(response).toMatchObject({ ok: true, action: 'ASK', driftScore: 'UNAVAILABLE' });
    expect(response.reasonCodes).toContain('SCORE_UNAVAILABLE');
    expect(response.changedPathsCompleteness).toMatchObject({ state: 'POSSIBLY_OMITTED' });
    expect(response.changedPathCount).toBe(0);
  });

  it('is refused over MCP, naming the field', async () => {
    const response = await mcp(handlers.score, AGENT, { workItemKey: 'IDG-1', changedPaths: ' , ,' });

    expect(response).toMatchObject({ ok: false, outcome: 'FAILED', failure: 'INVALID_INPUT' });
    expect(response.fields.map((field: { field: string }) => field.field)).toContain('changedPaths');
    expect(response).not.toHaveProperty('result');
  });
});

/* -------------------------------------------------------------------------- */
/* 4. The Transition_Gate through the real `gate` export (Req 24, 25, 26)     */
/* -------------------------------------------------------------------------- */

/**
 * `handlers.gate` is the function the manifest's `jira:workflowValidator` names. It is invoked
 * here with the argument shape Jira sends, over the same memoized container every other surface
 * in this file uses, so a verdict scored on the panel or over MCP is the verdict the gate reads,
 * and an approval settled on the panel is the approval it honors.
 */
describe('the Transition_Gate over verdicts and approvals written by the other surfaces', () => {
  const GATE_ISSUES = {
    flow: { key: 'IDG-4', id: '10004' },
    stale: { key: 'IDG-5', id: '10005' },
    preflight: { key: 'IDG-6', id: '10006' },
  } as const;
  const PROTECTED_PATHS = 'src/payments/refunds/retry.ts, manifest.yml';
  const CLEAN_PATHS = ['src/payments/refunds/retry.ts', 'src/payments/refunds/retry.test.ts'];
  const IMPLEMENTS = 'Implements AC-1 and AC-2: retry refund webhooks with backoff and log attempts';

  /** The argument Jira passes a workflow validator on one transition attempt. */
  const attempt = async (issue: { key: string; id: string }, accountId = DEV) =>
    handlers.gate({
      issue,
      user: { accountId },
      transition: { from: { id: '11' }, to: { id: '31' } },
      context: { cloudId: 'cloud-e2e' },
    });

  let failures = 0;

  /** Runs one attempt and counts it when it fails, so the dashboard count can be checked. */
  const tryTransition = async (issue: { key: string; id: string }, accountId = DEV) => {
    const answer = await attempt(issue, accountId);

    if (answer.result === false) {
      failures += 1;
    }

    return answer;
  };

  let prNumber = 100;

  const scorePullRequest = (
    issue: { key: string; id: string },
    changedPaths: string | readonly string[],
    diffSummary: string,
  ) => {
    prNumber += 1;

    return panel(
      DEV,
      'scorePullRequest',
      {
        workItemKey: issue.key,
        issueId: issue.id,
        pullRequest: { ...PR, id: String(prNumber), url: PR.url.replace('42', String(prNumber)) },
        changedPaths,
        diffSummary,
      },
      issue,
    );
  };

  const flow: {
    noVerdict?: Awaited<ReturnType<typeof attempt>>;
    preflight?: Reply;
    preflightOnly?: Awaited<ReturnType<typeof attempt>>;
    scored?: Reply;
    refused?: Awaited<ReturnType<typeof attempt>>;
    requested?: Reply;
    pending?: Awaited<ReturnType<typeof attempt>>;
    self?: Reply;
    afterSelf?: Awaited<ReturnType<typeof attempt>>;
    agent?: { ok: boolean; rejection?: string };
    afterAgent?: Awaited<ReturnType<typeof attempt>>;
    approved?: Reply;
    passed?: Awaited<ReturnType<typeof attempt>>;
    metrics?: Reply;
  } = {};

  beforeAll(async () => {
    for (const { key, id } of Object.values(GATE_ISSUES)) {
      world.setWorkItem({ key, id, summary: `Retry refund webhooks (${key})`, description: DESCRIPTION });
    }

    const issue = GATE_ISSUES.flow;

    flow.noVerdict = await tryTransition(issue);

    // The agent plans a change that touches the Forge descriptor: a BLOCK, as a pre-flight.
    flow.preflight = await mcp(handlers.score, AGENT, {
      workItemKey: issue.key,
      changedPaths: PROTECTED_PATHS,
      changeSummary: 'Add refund retries and widen the app scopes',
    });
    flow.preflightOnly = await tryTransition(issue);

    flow.scored = await scorePullRequest(issue, PROTECTED_PATHS, 'Retries plus a manifest scope change');
    flow.refused = await tryTransition(issue);

    const verdictId = flow.scored.verdict?.id as string;

    flow.requested = await panel(DEV, 'requestApproval', { verdictId, justification: 'Scope change agreed with the platform owner' }, issue);
    flow.pending = await tryTransition(issue);

    flow.self = await panel(DEV, 'approve', { verdictId }, issue);
    flow.afterSelf = await tryTransition(issue);

    // No manifest surface lets an agent approve; the real service is asked directly, as the
    // actions and MCP tools would be if one existed, and refuses the origin even for an admin.
    world.actAs(ADMIN);
    const asAgent = await handlers.container().approvals.approve(
      flow.requested.approval.requestId as string,
      { accountId: ADMIN, origin: 'MCP' },
    );

    flow.agent = asAgent.ok ? { ok: true } : { ok: false, rejection: asAgent.rejection };
    flow.afterAgent = await tryTransition(issue);

    flow.approved = await panel(ADMIN, 'approve', { verdictId }, issue);
    flow.passed = await tryTransition(issue);
  });

  it('refuses a work item that has never been scored (Req 24.6)', () => {
    expect(flow.noVerdict?.result).toBe(false);
    expect(flow.noVerdict?.errorMessage).toContain('no Intent Drift Guard verdict yet');
  });

  it('does not let a BLOCK pre-flight alone through (Req 24.5)', () => {
    expect(flow.preflight?.result.decision).toBe('BLOCK');
    expect(flow.preflightOnly?.result).toBe(false);
  });

  it('refuses a BLOCK pull request verdict written by the panel, naming the action and the panel (Req 24.5)', () => {
    expect(flow.scored).toMatchObject({ ok: true, action: 'BLOCK', persisted: true });
    expect(flow.refused?.result).toBe(false);
    expect(flow.refused?.errorMessage).toContain('is BLOCK');
    expect(flow.refused?.errorMessage).toContain('PROTECTED_AREA');
    expect(flow.refused?.errorMessage).toContain('Intent Drift Guard panel');
    // No score, path, or contract text is shown to the person who is blocked.
    expect(flow.refused?.errorMessage).not.toContain('manifest.yml');
    expect(flow.refused?.errorMessage).not.toMatch(/\d\.\d/);
  });

  it('still refuses while the approval request is pending, and after the requester approves themselves (Req 24.4, 12.3)', () => {
    expect(flow.requested).toMatchObject({ ok: true, created: true });
    expect(flow.pending?.result).toBe(false);
    expect(flow.self).toMatchObject({ ok: false, outcome: 'REFUSED', refusal: 'SELF_APPROVAL_REJECTED' });
    expect(flow.afterSelf?.result).toBe(false);
  });

  it('does not let an agent approve, even one acting for an administrator, and still refuses (Req 12.4, 24.4)', () => {
    expect(flow.agent).toEqual({ ok: false, rejection: 'AGENT_APPROVAL_REJECTED' });
    expect(flow.afterAgent?.result).toBe(false);
  });

  it('passes once an eligible human administrator approves on the panel (Req 24.4)', () => {
    expect(flow.approved).toMatchObject({ ok: true, outcome: 'APPROVED', approver: ADMIN });
    expect(flow.passed).toEqual({ result: true });
  });

  it('refuses a verdict that predates a contract refresh, and passes again once re-scored (Req 24.7)', async () => {
    const issue = GATE_ISSUES.stale;

    const cleared = await scorePullRequest(issue, CLEAN_PATHS, IMPLEMENTS);

    expect(cleared).toMatchObject({ ok: true, action: 'ALLOW' });
    expect(await tryTransition(issue)).toEqual({ result: true });

    // The work item's intent changes, and a human refreshes the contract on the panel.
    world.setWorkItem({
      key: issue.key,
      id: issue.id,
      summary: `Retry refund webhooks (${issue.key})`,
      description: `${DESCRIPTION}\n- AC-3: Retries stop after five attempts and raise an alert`,
    });

    const refreshed = await panel(DEV, 'refreshContract', { workItemKey: issue.key }, issue);

    expect(refreshed).toMatchObject({ ok: true, amended: true });
    expect(refreshed.contract.version).toBeGreaterThan(cleared.verdict.contractVersion);

    // The ALLOW is still the latest verdict, but it was judged against the old contract.
    const stale = await tryTransition(issue);

    expect(stale.result).toBe(false);
    expect(stale.errorMessage).toContain('predates the current intent contract');

    const rescored = await scorePullRequest(
      issue,
      CLEAN_PATHS,
      `${IMPLEMENTS}; AC-3: retries stop after five attempts and raise an alert`,
    );

    expect(rescored.verdict.contractVersion).toBe(refreshed.contract.version);
    expect((await attempt(issue)).errorMessage ?? '').not.toContain('predates');
  });

  it('does not let a pre-flight ALLOW stand in for a BLOCK pull request verdict (Req 24.2, 24.5, 17.5)', async () => {
    const issue = GATE_ISSUES.preflight;
    const blocked = await scorePullRequest(issue, PROTECTED_PATHS, 'Retries plus a manifest scope change');

    expect(blocked).toMatchObject({ ok: true, action: 'BLOCK' });

    // Later and clean: the agent plans a change that stays in scope.
    const planned = await mcp(handlers.score, AGENT, {
      workItemKey: issue.key,
      changedPaths: 'src/payments/refunds/retry.ts',
      changeSummary: 'Retry refund webhooks with backoff',
    });

    expect(planned.result).toMatchObject({ decision: 'ALLOW', preflight: true });

    const answer = await tryTransition(issue);

    expect(answer.result).toBe(false);
    expect(answer.errorMessage).toContain('is BLOCK');
  });

  it('records every gate decision without adding a comment, a property entry, or a Decision_Log entry (Req 24.12, 24.13)', async () => {
    const gateKeys = world.kvs.keys().filter((key) => /(^|:)gate:/.test(key));
    const entries = gateKeys.map((key) => world.kvs.raw<{ payload: Reply }>(key)?.payload ?? {});
    const reasons = (key: string) =>
      entries
        .filter((entry) => entry.workItemKey === key)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
        .map((entry) => entry.reasonCode);

    expect(reasons('IDG-4')).toEqual([
      'GATE_NO_VERDICT',
      'GATE_NOT_APPROVED',
      'GATE_NOT_APPROVED',
      'GATE_NOT_APPROVED',
      'GATE_NOT_APPROVED',
      'GATE_NOT_APPROVED',
      'GATE_APPROVED',
    ]);
    expect(reasons('IDG-5')).toEqual(['GATE_VERDICT_ALLOW', 'GATE_STALE_VERDICT', 'GATE_VERDICT_ALLOW']);
    expect(reasons('IDG-6')).toEqual(['GATE_NOT_APPROVED']);
    expect(entries.every((entry) => entry.actor === DEV)).toBe(true);
    expect(JSON.stringify(entries)).not.toMatch(/manifest\.yml|errorMessage|driftScore/);
    // Gate decisions are not Verdicts: nothing reached the Jira or Confluence write-back.
    const written = ['IDG-4', 'IDG-5', 'IDG-6'].flatMap((key) => world.comments(key).map((comment) => comment.text));

    expect(written.join('\n')).not.toContain('GATE_');
    expect(JSON.stringify(world.decisionLogEntries())).not.toContain('GATE_');
    expect(JSON.stringify(world.property('IDG-4') ?? {})).not.toContain('GATE_');
  });

  it('counts the gate failures on the dashboard for readable work items (Req 24.14)', async () => {
    const metrics = await resolverCall(handlers.dashboard, DEV, 'getMetrics', {
      projectKey: 'IDG',
      workItemKey: 'IDG-4',
    });

    expect(metrics.gateFailures).toEqual({
      available: true,
      count: failures,
      withheldFailures: 0,
      complete: true,
    });
    expect(failures).toBeGreaterThan(0);
  });

  it('shows governance insights on the dashboard for the same records (Req 26.1–26.4, 23.4)', async () => {
    const response = await resolverCall(handlers.dashboard, DEV, 'getMetrics', {
      projectKey: 'IDG',
      workItemKey: 'IDG-4',
    });
    const { insights } = response as { insights: DashboardInsights };
    const phaseCounts = (response.metrics as DriftMetrics).phases.counts;

    expect(response.ok).toBe(true);
    expect(phaseCounts.PREFLIGHT).toBeGreaterThanOrEqual(2);

    // Two humans' approvals so far (IDG-3 and IDG-4), both by the administrator.
    expect(insights.rapidApprovals.approvals).toBe(2);
    expect(insights.rapidApprovals.rapid + insights.rapidApprovals.unpaired).toBeLessThanOrEqual(2);
    expect(insights.approverConcentration).toMatchObject({
      approvals: 2,
      topApprover: { accountId: ADMIN, approvals: 2 },
      flagged: false,
    });

    // The one agent has drifted on IDG-1, IDG-2, and IDG-4.
    expect(insights.repeatDrifters).toEqual([{ accountId: AGENT, verdictCount: 3 }]);

    // IDG-4's series: the BLOCK pre-flight, then the BLOCK pull request verdict.
    expect(insights.driftTrend).toMatchObject({ workItemKey: 'IDG-4', omittedPoints: 0 });
    expect(insights.driftTrend?.points.map((point) => [point.action, point.preflight])).toEqual([
      ['BLOCK', true],
      ['BLOCK', false],
    ]);
  });
});

/** The parts of the dashboard's insights block these tests read. */
interface DashboardInsights {
  readonly rapidApprovals: { approvals: number; rapid: number; unpaired: number };
  readonly approverConcentration: {
    approvals: number;
    topApprover: { accountId: string; approvals: number } | null;
    flagged: boolean;
  };
  readonly repeatDrifters: readonly { accountId: string; verdictCount: number }[];
  readonly driftTrend: {
    workItemKey: string;
    omittedPoints: number;
    points: readonly { action: string; preflight: boolean }[];
  } | null;
}

/* -------------------------------------------------------------------------- */
/* 3. The production bundle contains no STUB provider (Req 22.7)              */
/* -------------------------------------------------------------------------- */

describe('the production bundle', () => {
  const root = process.cwd();
  const ENTRY = join(root, 'src', 'index.ts');

  /** Every repository file reachable from `src/index.ts` through import statements. */
  const reachableFromEntry = async (): Promise<{ files: Set<string>; bare: Set<string> }> => {
    const ts = (await import('typescript')).default;
    const files = new Set<string>();
    const bare = new Set<string>();
    const queue = [ENTRY];

    while (queue.length > 0) {
      const file = queue.pop() as string;

      if (files.has(file)) {
        continue;
      }

      files.add(file);

      for (const { fileName } of ts.preProcessFile(readFileSync(file, 'utf8'), true, true).importedFiles) {
        if (!fileName.startsWith('.')) {
          bare.add(fileName);
          continue;
        }

        const base = resolve(dirname(file), fileName);
        const target = [`${base}.ts`, join(base, 'index.ts'), base].find((candidate) => {
          try {
            readFileSync(candidate, 'utf8');

            return candidate.endsWith('.ts');
          } catch {
            return false;
          }
        });

        if (target !== undefined) {
          queue.push(target);
        }
      }
    }

    return { files, bare };
  };

  it('reaches no test double, test file, or test-only dependency from the entry point', async () => {
    const { files, bare } = await reachableFromEntry();
    const relativeFiles = [...files].map((file) => relative(root, file));

    // The walk is only worth anything if it actually walked the app.
    expect(relativeFiles).toContain(join('src', 'container.ts'));
    expect(relativeFiles).toContain(join('src', 'core', 'coverage', 'deterministic.ts'));
    expect(relativeFiles.length).toBeGreaterThan(60);

    expect(relativeFiles.filter((file) => /(^|[\\/])test[\\/]/.test(file) || /\.test\.ts$/.test(file))).toEqual([]);
    expect(relativeFiles.filter((file) => /stubCoverage/i.test(file))).toEqual([]);
    expect([...bare].filter((name) => /^(vitest|fast-check|@vitest)/.test(name))).toEqual([]);
  });

  it('registers FORGE_LLM and DETERMINISTIC only, and refuses STUB even when asked', () => {
    const production = createContainer({
      environment: 'production',
      installationId: 'inst-prod',
      allowTestProviders: true,
      kvsClient: createForgeWorld().kvs.client,
      jira: world.jira,
      confluence: null,
      twg: world.twg,
      llmClient: world.llm,
      narrativeLlm: null,
      queue: world.queue,
      counterStore: { preference: 'KVS_SHARDED' },
      logger: { debug: () => {}, warn: () => {} },
    });

    expect([...production.coverage.kinds()].sort()).toEqual(['DETERMINISTIC', 'FORGE_LLM']);
    expect(production.coverage.has('STUB')).toBe(false);
    expect(
      production.coverage.register('STUB', () => ({
        kind: 'STUB',
        assess: async () => ({ ok: false, reason: 'ENGINE_ERROR' }),
      })),
    ).toBe(false);
  });

  it('rejects a STUB configuration at the admin page, leaving a real provider in force', async () => {
    const isolated = createForgeWorld();
    isolated.setWorkItem({ key: 'IDG-1', id: '10001', summary: 'Retry refund webhooks', description: DESCRIPTION });

    const production = createContainer({
      environment: 'production',
      installationId: 'inst-prod',
      kvsClient: isolated.kvs.client,
      jira: isolated.jira,
      confluence: null,
      twg: isolated.twg,
      llmClient: isolated.llm,
      narrativeLlm: null,
      queue: isolated.queue,
      counterStore: { preference: 'KVS_SHARDED' },
      logger: { debug: () => {}, warn: () => {} },
    });

    isolated.actAs(ADMIN);

    const update = (await handlers.createAdminHandler(production)(
      {
        call: {
          functionKey: 'updateConfiguration',
          payload: {
            authorityWorkItemKey: 'IDG-1',
            configuration: { ...defaultConfiguration(), coverageProvider: 'STUB' },
          },
        },
        context: {},
      },
      { principal: { accountId: ADMIN } },
    )) as { ok: boolean; reason?: string; errors?: { field: string }[] };

    expect(update).toMatchObject({ ok: false, reason: 'VALIDATION_FAILED' });
    expect(update.errors?.map((error) => error.field)).toContain('coverageProvider');
    expect((await production.config()).coverageProvider).toBe('FORGE_LLM');

    // And what the surfaces then record names a real provider.
    isolated.actAs(AGENT);

    const scored = (await handlers.createActionHandlers(production).score(
      { workItemKey: 'IDG-1', changedPaths: 'src/payments/refunds/retry.ts' },
      { accountId: AGENT },
    )) as { ok: boolean; data?: { verdict: { coverageProvider: string } } };

    expect(scored.ok).toBe(true);
    expect(['FORGE_LLM', 'DETERMINISTIC']).toContain(scored.data?.verdict.coverageProvider);
  });
});
