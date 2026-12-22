/**
 * End-to-end tests for the Path_To_Allow over the Forge world (spec task 38.7; Req 25.15–25.20).
 *
 * These run the real composition root over the in-memory Forge world, exactly as
 * `crossSurface.test.ts` does, and drive the surfaces as Forge would: an MCP tool call for
 * `score_change_drift` and `explain_verdict`, a resolver envelope for the panel, and the queue
 * consumer for the Jira write-back. What only the composition can get wrong is asserted here:
 *
 * - the advice computed while scoring is the advice `explain_verdict` and the panel read back;
 * - it is stored under `idg:p2a:{verdictId}` and nowhere in the Decision_Record or the Jira
 *   comment (Req 25.18, 25.19);
 * - an ALLOW carries none, and writes none (Req 25.15);
 * - a store that rejects the write costs the advice and nothing else (Req 25.20).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// `@forge/llm` builds its client at import time and that constructor reads the Forge runtime.
// Nothing here calls it: the container is handed an explicit `llmClient`.
vi.mock('@forge/llm', () => ({ chat: vi.fn(), list: vi.fn(), stream: vi.fn() }));

import type { KvsPutOptions, RepositoryKvsClient } from '../../src/adapters/storage/kvsRepository';
import { createContainer } from '../../src/container';
import type { DecisionRecord } from '../../src/core/types';
import * as handlers from '../../src/index';

import { createForgeWorld, type ForgeWorld } from '../support/forgeWorld';

/* -------------------------------------------------------------------------- */
/* The world                                                                  */
/* -------------------------------------------------------------------------- */

const DEV = 'dev-1';
const AGENT = 'agent-1';
const ISSUE = { key: 'IDG-1', id: '10001' };
const P2A_PREFIX = 'idg:p2a:';

const DESCRIPTION = [
  'Retry failed refund webhooks so a refund is never silently lost.',
  '',
  'Scope: src/payments/refunds/**',
  '',
  '## Acceptance Criteria',
  '- AC-1: Refund webhook failures are retried with exponential backoff',
  '- AC-2: Every retry attempt is recorded in the audit log',
].join('\n');

/** One path inside the declared area and two outside it, so something can be removed. */
const DRIFTING_PATHS = 'src/payments/refunds/retry.ts, src/auth/session.ts, infra/terraform/main.tf';
const CLEAN_PATHS = 'src/payments/refunds/retry.ts, src/payments/refunds/retry.test.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = Record<string, any>;

type App = ReturnType<typeof createContainer>;

interface Built {
  readonly fresh: ForgeWorld;
  readonly app: App;
}

const build = (kvsClient?: (world: ForgeWorld) => RepositoryKvsClient): Built => {
  const fresh = createForgeWorld();

  fresh.setWorkItem({
    key: ISSUE.key,
    id: ISSUE.id,
    summary: 'Retry refund webhooks',
    description: DESCRIPTION,
  });

  const app = createContainer({
    environment: 'development',
    installationId: 'inst-p2a',
    kvsClient: kvsClient === undefined ? fresh.kvs.client : kvsClient(fresh),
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

/** `score_change_drift` the way an MCP client reaches it. */
const mcpScore = async (built: Built, changedPaths: string): Promise<Reply> => {
  built.fresh.actAs(AGENT);

  return (await handlers.createActionHandlers(built.app).score(
    { workItemKey: ISSUE.key, changedPaths, changeSummary: 'Planned change' },
    { accountId: AGENT, moduleKey: 'idg-mcp' },
  )) as Reply;
};

/** `explain_verdict` the way an MCP client reaches it. */
const mcpExplain = async (built: Built, verdictId: string): Promise<Reply> => {
  built.fresh.actAs(AGENT);

  return (await handlers.createActionHandlers(built.app).explain(
    { verdictId },
    { accountId: AGENT, moduleKey: 'idg-mcp' },
  )) as Reply;
};

/** The panel's `getPanelData`, as the issue panel calls it. */
const panelData = async (built: Built): Promise<Reply> => {
  built.fresh.actAs(DEV);

  return (await handlers.createPanelHandler(built.app)(
    { call: { functionKey: 'getPanelData', payload: { workItemKey: ISSUE.key } }, context: { extension: { issue: ISSUE } } },
    { principal: { accountId: DEV } },
  )) as Reply;
};

const recordsOf = async (built: Built): Promise<readonly DecisionRecord[]> => {
  built.fresh.actAs(DEV);

  return (
    await built.app.audit.query({ workItemKey: ISSUE.key }, { accountId: DEV, origin: 'HUMAN_UI' })
  ).records;
};

const p2aKeys = (fresh: ForgeWorld): string[] =>
  fresh.kvs.keys().filter((key) => key.includes(P2A_PREFIX));

/** Delivers every queued write-back event for the work item, once. */
const deliverAll = async (built: Built): Promise<void> => {
  built.fresh.actAs(DEV);
  const consumer = handlers.createWriteBackHandler(built.app);

  for (const event of built.fresh.queue.events.filter((entry) => entry.workItemKey === ISSUE.key)) {
    await consumer({ call: { functionKey: 'event-listener', payload: event }, context: {} }, {});
  }
};

/* -------------------------------------------------------------------------- */
/* ASK or BLOCK                                                               */
/* -------------------------------------------------------------------------- */

describe('Path_To_Allow end to end for an ASK or BLOCK (Req 25.15–25.17, 25.19)', () => {
  let built: Built;
  let scored: Reply;
  let verdictId: string;

  beforeEach(async () => {
    built = build();
    scored = await mcpScore(built, DRIFTING_PATHS);
    verdictId = scored.result.verdict.id as string;
  });

  it('includes pathToAllow, with the held components, in the score response (Req 25.15)', () => {
    expect(scored).toMatchObject({ ok: true, outcome: 'OK', tool: 'score_change_drift' });
    expect(['ASK', 'BLOCK']).toContain(scored.result.decision);
    expect(scored.result.pathToAllow).toBeDefined();
    expect(['ALTERNATIVES', 'NO_PATH_TO_ALLOW']).toContain(scored.result.pathToAllow.status);
    expect(scored.result.pathToAllow.held).toEqual(['criteria', 'blast']);
  });

  it('offers to remove the two out-of-scope paths, leaving the in-scope one', () => {
    expect(scored.result.decision).toBe('ASK');
    expect(scored.result.pathToAllow).toMatchObject({
      status: 'ALTERNATIVES',
      truncatedCandidates: false,
      alternatives: [
        {
          removedPaths: ['infra/terraform/main.tf', 'src/auth/session.ts'],
          remainingPathCount: 1,
          action: 'ALLOW',
          reachesAllow: true,
        },
      ],
    });
  });

  it('is sound end to end: scoring only the remaining path gives the reported action, as a new Verdict', async () => {
    const rescored = await mcpScore(built, 'src/payments/refunds/retry.ts');
    const alternative = scored.result.pathToAllow.alternatives[0] as { action: string; driftScore: number };

    expect(rescored.result.decision).toBe(alternative.action);
    expect(rescored.result.driftScore).toBeCloseTo(alternative.driftScore, 2);
    expect(rescored.result.verdict.id).not.toBe(verdictId);

    // The first Verdict, and the advice stored for it, are what they were (Req 25.18).
    const first = (await recordsOf(built)).find((record) => record.id === verdictId);

    expect(first?.verdict?.action).toBe('ASK');
    expect(p2aKeys(built.fresh)).toHaveLength(1);
  });

  it('stores the advice once, under the Verdict id, holding only paths, scores, and actions (Req 25.19)', () => {
    expect(p2aKeys(built.fresh)).toHaveLength(1);
    expect(p2aKeys(built.fresh)[0]).toContain(`${P2A_PREFIX}${verdictId}`);

    const entry = built.fresh.kvs.raw<{ payload: Reply }>(p2aKeys(built.fresh)[0] as string);
    const stored = JSON.stringify(entry);

    expect(Object.keys(entry?.payload ?? {}).sort()).toEqual([
      'computedAt',
      'result',
      'verdictId',
      'workItemKey',
    ]);
    expect(Object.keys(entry?.payload.result ?? {}).sort()).toEqual([
      'alternatives',
      'held',
      'status',
      'truncatedCandidates',
    ]);

    // Change content never reaches the entry: not the summary, not the explanation text.
    expect(stored).not.toContain('Planned change');
    expect(stored).not.toContain('Acceptance');
    expect(stored).not.toContain('AC-1');
  });

  it('returns the same advice from explain_verdict, read from storage (Req 25.17)', async () => {
    const explained = await mcpExplain(built, verdictId);

    expect(explained).toMatchObject({ ok: true, tool: 'explain_verdict' });
    expect(explained.result.pathToAllow).toEqual(scored.result.pathToAllow);
  });

  it('shows the same advice on the panel row for that Verdict (Req 25.16)', async () => {
    const data = await panelData(built);
    const row = (data.verdicts as { verdictId: string; pathToAllow: Reply | null }[]).find(
      (entry) => entry.verdictId === verdictId,
    );

    expect(data.ok).toBe(true);
    expect(row?.pathToAllow).toEqual(scored.result.pathToAllow);
  });

  it('leaves the Decision_Record and the Jira comment without any Path_To_Allow (Req 25.18, 25.19)', async () => {
    await deliverAll(built);

    const records = await recordsOf(built);
    const recordText = JSON.stringify(records);
    const commentText = built.fresh
      .comments(ISSUE.key)
      .map((comment) => comment.text)
      .join('\n');
    const propertyText = JSON.stringify(built.fresh.property(ISSUE.key) ?? {});
    const logText = JSON.stringify(built.fresh.decisionLogEntries());

    expect(records.map((record) => record.id)).toContain(verdictId);
    expect(commentText).not.toBe('');

    for (const surface of [recordText, commentText, propertyText, logText]) {
      expect(surface).not.toMatch(/pathToAllow|Path_To_Allow|NO_PATH_TO_ALLOW|ALTERNATIVES|removedPaths/);
      expect(surface).not.toContain('Advisory and plan-level');
    }
  });

  it('does not recompute or rewrite the advice when explain_verdict is asked twice', async () => {
    const before = JSON.stringify(built.fresh.kvs.raw(p2aKeys(built.fresh)[0] as string));
    const first = await mcpExplain(built, verdictId);
    const second = await mcpExplain(built, verdictId);

    expect(second.result.pathToAllow).toEqual(first.result.pathToAllow);
    expect(p2aKeys(built.fresh)).toHaveLength(1);
    expect(JSON.stringify(built.fresh.kvs.raw(p2aKeys(built.fresh)[0] as string))).toBe(before);
  });
});

/* -------------------------------------------------------------------------- */
/* ALLOW                                                                      */
/* -------------------------------------------------------------------------- */

describe('Path_To_Allow end to end for an ALLOW (Req 25.15, 25.17)', () => {
  it('omits pathToAllow from score and explain, and stores nothing', async () => {
    const built = build();
    const scored = await mcpScore(built, CLEAN_PATHS);

    // The deterministic fallback may not clear every criterion; the case needs an ALLOW to mean
    // anything, so a different action fails the test instead of passing it vacuously.
    expect(scored.result.decision).toBe('ALLOW');
    expect('pathToAllow' in scored.result).toBe(false);

    const explained = await mcpExplain(built, scored.result.verdict.id as string);

    expect(explained).toMatchObject({ ok: true });
    expect('pathToAllow' in explained.result).toBe(false);
    expect(p2aKeys(built.fresh)).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Failures                                                                   */
/* -------------------------------------------------------------------------- */

describe('Path_To_Allow failures leave the Verdict unchanged (Req 25.20)', () => {
  /** A KVS that refuses every write to a Path_To_Allow key and behaves normally otherwise. */
  const refusingP2aWrites = (fresh: ForgeWorld): RepositoryKvsClient => {
    const inner = fresh.kvs.client;

    return {
      ...inner,
      put: async <T>(key: string, value: T, options?: KvsPutOptions) => {
        if (key.includes(P2A_PREFIX)) {
          throw new Error('kvs down');
        }

        return inner.put(key, value, options);
      },
      set: async <T>(key: string, value: T) => {
        if (key.includes(P2A_PREFIX)) {
          throw new Error('kvs down');
        }

        return inner.set(key, value);
      },
    };
  };

  it('returns the same Verdict, and still records it, when the advice cannot be stored', async () => {
    const healthy = build();
    const failing = build(refusingP2aWrites);

    const expected = await mcpScore(healthy, DRIFTING_PATHS);
    const actual = await mcpScore(failing, DRIFTING_PATHS);

    expect(actual).toMatchObject({ ok: true, outcome: 'OK' });
    expect(actual.result.decision).toBe(expected.result.decision);
    expect(actual.result.driftScore).toBe(expected.result.driftScore);
    expect(actual.result.verdict.decidingRule).toBe(expected.result.verdict.decidingRule);
    expect(actual.result.verdict.reasonCodes).toEqual(expected.result.verdict.reasonCodes);
    expect(actual.result.decisionRecord).toMatchObject({ persisted: true });
    expect((await recordsOf(failing)).map((record) => record.id)).toContain(
      actual.result.verdict.id,
    );
    expect(p2aKeys(failing.fresh)).toEqual([]);
  });

  it('answers "not available" from explain_verdict when nothing was stored', async () => {
    const failing = build(refusingP2aWrites);
    const scored = await mcpScore(failing, DRIFTING_PATHS);
    const explained = await mcpExplain(failing, scored.result.verdict.id as string);

    expect(explained).toMatchObject({ ok: true });
    expect(explained.result.pathToAllow).toMatchObject({
      status: 'NOT_AVAILABLE',
      message: 'not available',
    });
  });

  it('shows "not available" on the panel row, and keeps the row (Req 25.16, 25.20)', async () => {
    const failing = build(refusingP2aWrites);
    const scored = await mcpScore(failing, DRIFTING_PATHS);
    const data = await panelData(failing);
    const row = (data.verdicts as { verdictId: string; action: string; pathToAllow: Reply | null }[]).find(
      (entry) => entry.verdictId === scored.result.verdict.id,
    );

    expect(row?.action).toBe(scored.result.decision);
    expect(row?.pathToAllow).toMatchObject({ status: 'NOT_AVAILABLE' });
  });
});

/* -------------------------------------------------------------------------- */
/* A BLOCK pre-flight, then a revised pre-flight (Req 25.15, 25.16, 25.17, 17.5) */
/* -------------------------------------------------------------------------- */

describe('Path_To_Allow across surfaces for a BLOCK pre-flight, then a revised pre-flight', () => {
  /** A protected path (the Forge descriptor) forces BLOCK however low the score is (Req 10.2). */
  const PROTECTED_PATHS = 'src/payments/refunds/retry.ts, manifest.yml';
  const REVISED_PATHS = 'src/payments/refunds/retry.ts';

  let built: Built;
  let blocked: Reply;
  let revised: Reply;
  let blockedId: string;

  beforeEach(async () => {
    built = build();
    blocked = await mcpScore(built, PROTECTED_PATHS);
    blockedId = blocked.result.verdict.id as string;
    revised = await mcpScore(built, REVISED_PATHS);
  });

  it('blocks the plan on the protected path and returns pathToAllow naming exactly that removal', () => {
    expect(blocked).toMatchObject({ ok: true, outcome: 'OK', tool: 'score_change_drift' });
    expect(blocked.result.decision).toBe('BLOCK');
    expect(blocked.result.preflight).toBe(true);
    expect(blocked.result.pathToAllow).toMatchObject({
      status: 'ALTERNATIVES',
      held: ['criteria', 'blast'],
      alternatives: [
        { removedPaths: ['manifest.yml'], remainingPathCount: 1, action: 'ALLOW', reachesAllow: true },
      ],
    });
  });

  it('allows the revised pre-flight, as a new Verdict with no pathToAllow of its own', () => {
    expect(revised.result.decision).toBe('ALLOW');
    expect(revised.result.preflight).toBe(true);
    expect(revised.result.verdict.id).not.toBe(blockedId);
    expect('pathToAllow' in revised.result).toBe(false);
  });

  it('keeps the BLOCK Verdict and its stored advice after the revision (Req 25.18)', async () => {
    const first = (await recordsOf(built)).find((record) => record.id === blockedId);

    expect(first?.verdict?.action).toBe('BLOCK');
    expect(first?.preflight).toBe(true);
    expect(p2aKeys(built.fresh)).toHaveLength(1);
    expect(p2aKeys(built.fresh)[0]).toContain(`${P2A_PREFIX}${blockedId}`);
  });

  it('shows the BLOCK advice on explain_verdict and the panel row, and none for the ALLOW (Req 25.16, 25.17)', async () => {
    const explained = await mcpExplain(built, blockedId);
    const explainedAllow = await mcpExplain(built, revised.result.verdict.id as string);
    const data = await panelData(built);
    const rows = data.verdicts as { verdictId: string; action: string; pathToAllow: Reply | null }[];
    const blockRow = rows.find((entry) => entry.verdictId === blockedId);
    const allowRow = rows.find((entry) => entry.verdictId === revised.result.verdict.id);

    expect(explained.result.pathToAllow).toEqual(blocked.result.pathToAllow);
    expect(blockRow).toMatchObject({ action: 'BLOCK', pathToAllow: blocked.result.pathToAllow });
    expect('pathToAllow' in explainedAllow.result).toBe(false);
    expect(allowRow?.action).toBe('ALLOW');
    expect(allowRow?.pathToAllow ?? null).toBeNull();
  });

  it('links a later pull request verdict to both pre-flights (Req 17.5)', async () => {
    built.fresh.setLinkedPullRequests(ISSUE.id, []);
    built.fresh.actAs(DEV);

    const scored = (await handlers.createPanelHandler(built.app)(
      {
        call: {
          functionKey: 'scorePullRequest',
          payload: {
            workItemKey: ISSUE.key,
            issueId: ISSUE.id,
            pullRequest: {
              provider: 'bitbucket',
              repository: 'payments/refund-service',
              id: '42',
              url: 'https://bitbucket.example.org/payments/refund-service/pull-requests/42',
            },
            changedPaths: CLEAN_PATHS,
            diffSummary: 'Implements AC-1 and AC-2: retry refund webhooks with backoff and log attempts',
          },
        },
        context: { extension: { issue: ISSUE } },
      },
      { principal: { accountId: DEV } },
    )) as Reply;
    const record = (await recordsOf(built)).find((entry) => entry.id === scored.recordId);

    expect(scored).toMatchObject({ ok: true, source: 'PULL_REQUEST' });
    expect([...(record?.linkedPreflightIds ?? [])].sort()).toEqual(
      [blockedId, revised.result.verdict.id as string].sort(),
    );
  });
});
