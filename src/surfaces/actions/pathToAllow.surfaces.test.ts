/**
 * Tests for how the Path_To_Allow reaches the action and MCP surfaces (Req 25.15, 25.17, 25.19).
 *
 * The view projection is tested directly. The two actions are tested through the real handlers
 * and `createMcpTools`, with the real in-memory write-once store and every service behind the
 * handlers a fake, so what is checked is what a client would read:
 *
 * - `score_change_drift` carries `pathToAllow` (with `held`) for ASK and BLOCK and omits it for ALLOW;
 * - `explain_verdict` returns the stored value, or "not available", and never computes one;
 * - nothing outside paths, scores, and actions comes through the projection.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  createInMemoryPathToAllowStore,
  type StoredPathToAllow,
} from '../../adapters/storage/pathToAllowStore';
import { defaultConfiguration } from '../../core/config';
import type { PathToAllow } from '../../core/counterfactual';
import type {
  Actor,
  ChangeSet,
  DecisionRecord,
  DriftConfiguration,
  Verdict,
  VerdictAction,
} from '../../core/types';
import { createExplanationGenerator } from '../../services/explanationGenerator';
import { absentContract, type VerdictOutcome } from '../../services/verdictService';
import { createActionSurface } from './index';
import { createMcpTools, type McpResponse } from './mcpResponse';
import {
  PATH_TO_ALLOW_ADVISORY,
  PATH_TO_ALLOW_NOT_AVAILABLE,
  pathToAllowView,
} from './views';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const WORK_ITEM = 'IDG-42';
const CALLER = 'acct-agent-operator';
const VERDICT_ID = 'v-1';
const AT = '2025-03-10T12:00:00.000Z';
const CFG: DriftConfiguration = defaultConfiguration();

const ALTERNATIVES: PathToAllow = {
  status: 'ALTERNATIVES',
  held: ['criteria', 'blast'],
  truncatedCandidates: false,
  alternatives: [
    {
      removedPaths: ['infra/deploy.yaml'],
      remainingPathCount: 1,
      driftScore: 0.2,
      action: 'ALLOW',
      reachesAllow: true,
      decidingRule: 'THRESHOLD',
    },
  ],
};

const NO_PATH: PathToAllow = {
  status: 'NO_PATH_TO_ALLOW',
  held: ['criteria', 'blast'],
  decidingRule: 'BLAST_RADIUS',
  reasonCodes: ['BLAST_RADIUS_UNAVAILABLE'],
};

const verdictOf = (action: VerdictAction, overrides: Partial<Verdict> = {}): Verdict => ({
  id: VERDICT_ID,
  action,
  driftScore: action === 'ALLOW' ? 0.1 : 0.81,
  componentScores: { scope: { value: 0.9 }, criteria: { value: 0.8 }, blast: { value: 0.3 } },
  matchedRules: [],
  reasonCodes: ['PREFLIGHT'],
  decidingRule: 'THRESHOLD',
  contractVersion: 0,
  contractHash: 'a'.repeat(64),
  changeSetHash: 'b'.repeat(64),
  configVersion: CFG.version,
  authorshipType: 'AGENT',
  preflight: true,
  coverageProvider: 'DETERMINISTIC',
  surface: 'MCP',
  createdAt: AT,
  ...overrides,
});

const changeSetOf = (): ChangeSet => ({
  changeSetHash: 'b'.repeat(64),
  workItemKey: WORK_ITEM,
  changedPaths: ['src/api/limiter.ts', 'infra/deploy.yaml'],
  diffSummary: 'adds a limiter',
  commitMessages: [],
  authorshipType: 'AGENT',
  agentOperator: CALLER,
  source: 'PREFLIGHT',
});

const explanations = createExplanationGenerator({});

const outcomeOf = (
  verdict: Verdict,
  pathToAllow: PathToAllow | null | undefined,
): VerdictOutcome => {
  const contract = absentContract(WORK_ITEM);
  const components = {
    scope: { value: 0.9 },
    criteria: { value: 0.8 },
    blast: { value: 0.3 },
  } as VerdictOutcome['components'];

  return {
    verdict,
    explanation: explanations.explain(verdict, contract, CFG, components),
    changeSet: changeSetOf(),
    contract: null,
    contractProvenance: 'REUSED',
    components,
    changedPathsCompleteness: { state: 'RETRIEVED', reason: null },
    record: null,
    persisted: true,
    writeBackQueued: false,
    ...(pathToAllow === undefined ? {} : { pathToAllow }),
    budgetExceeded: false,
    engineError: false,
    elapsedMs: 10,
  } as VerdictOutcome;
};

const recordOf = (verdict: Verdict): DecisionRecord => ({
  id: verdict.id,
  kind: 'VERDICT',
  workItemKey: WORK_ITEM,
  verdict,
  preflight: verdict.preflight,
  writeBackState: 'DONE',
  actor: 'acct-author',
  createdAt: verdict.createdAt,
});

const entryOf = (result: StoredPathToAllow['result']): StoredPathToAllow => ({
  verdictId: VERDICT_ID,
  workItemKey: WORK_ITEM,
  result,
  computedAt: AT,
});

const forgeContext = { principal: { accountId: CALLER } };

interface Options {
  readonly outcome?: VerdictOutcome;
  readonly verdict?: Verdict;
  readonly store?: ReturnType<typeof createInMemoryPathToAllowStore> | null;
  readonly storeGet?: () => Promise<StoredPathToAllow | null>;
}

const harness = (options: Options = {}) => {
  const verdict = options.verdict ?? verdictOf('BLOCK');
  const evaluatePreflight = vi.fn(
    async (
      _request: unknown,
      _actor: Actor,
      _surface: string,
      _at: string,
    ): Promise<VerdictOutcome> => options.outcome ?? outcomeOf(verdict, ALTERNATIVES),
  );
  const pathToAllow =
    options.storeGet === undefined
      ? options.store
      : { get: vi.fn(options.storeGet) };

  const actions = createActionSurface({
    config: () => CFG,
    logger: { debug: (): void => {}, warn: (): void => {} },
    contracts: {
      getOrAssemble: vi.fn(async () => {
        throw new Error('unused');
      }),
      getVersion: vi.fn(async () => null),
    },
    verdicts: { evaluatePreflight },
    approvals: { request: vi.fn(async () => ({}) as never) } as never,
    audit: { get: vi.fn(async () => recordOf(verdict)) },
    explanations,
    ...(pathToAllow === undefined ? {} : { pathToAllow }),
    now: () => AT,
    clock: () => 0,
  });

  return { actions, tools: createMcpTools(actions, { cfg: CFG }), evaluatePreflight };
};

const resultOf = <T>(response: McpResponse<T>): T => {
  if (!response.ok) {
    throw new Error(`expected a result, got ${response.outcome}: ${response.message}`);
  }
  return response.result;
};

const SCORE_PAYLOAD = {
  workItemKey: WORK_ITEM,
  changedPaths: 'src/api/limiter.ts, infra/deploy.yaml',
};

/* -------------------------------------------------------------------------- */
/* The projection                                                             */
/* -------------------------------------------------------------------------- */

describe('pathToAllowView (Req 25.15, 25.16, 25.19)', () => {
  it('is null for ALLOW, whatever the analyzer returned', () => {
    expect(pathToAllowView('ALLOW', ALTERNATIVES)).toBeNull();
    expect(pathToAllowView('ALLOW', null)).toBeNull();
  });

  it('is null when the analyzer says NOT_APPLICABLE', () => {
    expect(pathToAllowView('BLOCK', { status: 'NOT_APPLICABLE' })).toBeNull();
  });

  it('keeps the alternatives and the held components, and labels the advice as advisory', () => {
    const view = pathToAllowView('BLOCK', ALTERNATIVES);

    expect(view).toMatchObject({
      status: 'ALTERNATIVES',
      held: ['criteria', 'blast'],
      truncatedCandidates: false,
      advisory: PATH_TO_ALLOW_ADVISORY,
    });
    expect(view?.status === 'ALTERNATIVES' && view.alternatives[0]).toMatchObject({
      removedPaths: ['infra/deploy.yaml'],
      action: 'ALLOW',
      reachesAllow: true,
    });
  });

  it('keeps the deciding rule and reason codes for NO_PATH_TO_ALLOW', () => {
    expect(pathToAllowView('ASK', NO_PATH)).toMatchObject({
      status: 'NO_PATH_TO_ALLOW',
      decidingRule: 'BLAST_RADIUS',
      reasonCodes: ['BLAST_RADIUS_UNAVAILABLE'],
    });
  });

  it('says "not available" for an ASK or BLOCK with nothing computed', () => {
    for (const missing of [null, undefined]) {
      expect(pathToAllowView('BLOCK', missing)).toMatchObject({
        status: 'NOT_AVAILABLE',
        message: PATH_TO_ALLOW_NOT_AVAILABLE,
      });
    }
  });

  it('drops everything but paths, scores, and actions', () => {
    const smuggled = {
      ...ALTERNATIVES,
      diff: '+ const secret = 1',
      alternatives: [{ ...ALTERNATIVES.alternatives[0], commitMessage: 'wip', diff: '@@ -1 +1 @@' }],
    } as unknown as PathToAllow;

    const text = JSON.stringify(pathToAllowView('BLOCK', smuggled));

    expect(text).not.toContain('secret');
    expect(text).not.toContain('commitMessage');
    expect(text).not.toContain('@@');
  });
});

/* -------------------------------------------------------------------------- */
/* score_change_drift                                                         */
/* -------------------------------------------------------------------------- */

describe('score_change_drift carries pathToAllow (Req 25.15)', () => {
  it.each(['ASK', 'BLOCK'] as const)('includes it, with held, on an MCP %s', async (action) => {
    const verdict = verdictOf(action);
    const { tools } = harness({ outcome: outcomeOf(verdict, ALTERNATIVES), verdict });

    const result = resultOf(await tools.scoreChangeDrift(SCORE_PAYLOAD, forgeContext));

    expect(result.pathToAllow).toMatchObject({
      status: 'ALTERNATIVES',
      held: ['criteria', 'blast'],
    });
  });

  it('includes it on the plain action too (the Rovo path)', async () => {
    const { actions } = harness();

    const response = await actions.score(SCORE_PAYLOAD, { accountId: CALLER, channel: 'ACTION' } as never);

    expect(response.ok && response.data.pathToAllow?.status).toBe('ALTERNATIVES');
  });

  it('omits the key entirely for ALLOW, even if the outcome carried one', async () => {
    const verdict = verdictOf('ALLOW');
    const { tools } = harness({ outcome: outcomeOf(verdict, ALTERNATIVES), verdict });

    const result = resultOf(await tools.scoreChangeDrift(SCORE_PAYLOAD, forgeContext));

    expect(result.decision).toBe('ALLOW');
    expect('pathToAllow' in result).toBe(false);
  });

  it('reports NOT_AVAILABLE for a BLOCK whose analysis was skipped or failed (Req 25.20)', async () => {
    const verdict = verdictOf('BLOCK');
    const { tools } = harness({ outcome: outcomeOf(verdict, null), verdict });

    const result = resultOf(await tools.scoreChangeDrift(SCORE_PAYLOAD, forgeContext));

    expect(result.decision).toBe('BLOCK');
    expect(result.pathToAllow?.status).toBe('NOT_AVAILABLE');
  });

  it('reports "no path to ALLOW" with the deciding rule', async () => {
    const verdict = verdictOf('ASK');
    const { tools } = harness({ outcome: outcomeOf(verdict, NO_PATH), verdict });

    const result = resultOf(await tools.scoreChangeDrift(SCORE_PAYLOAD, forgeContext));

    expect(result.pathToAllow).toMatchObject({
      status: 'NO_PATH_TO_ALLOW',
      decidingRule: 'BLAST_RADIUS',
    });
  });

  it('does not change the Verdict fields the response lifts', async () => {
    const verdict = verdictOf('BLOCK');
    const { tools } = harness({ outcome: outcomeOf(verdict, ALTERNATIVES), verdict });

    const result = resultOf(await tools.scoreChangeDrift(SCORE_PAYLOAD, forgeContext));

    expect(result.decision).toBe('BLOCK');
    expect(result.driftScore).toBe(0.81);
    expect(result.verdict).toEqual(verdict);
  });
});

/* -------------------------------------------------------------------------- */
/* explain_verdict                                                            */
/* -------------------------------------------------------------------------- */

describe('explain_verdict returns the stored Path_To_Allow (Req 25.17)', () => {
  it('returns the stored value over MCP and over the plain action', async () => {
    const store = createInMemoryPathToAllowStore();
    await store.put(entryOf(ALTERNATIVES as StoredPathToAllow['result']));
    const { tools, actions } = harness({ store });

    const mcp = resultOf(await tools.explainVerdict({ verdictId: VERDICT_ID }, forgeContext));
    const plain = await actions.explain({ verdictId: VERDICT_ID }, {
      accountId: CALLER,
      channel: 'ACTION',
    } as never);

    expect(mcp.pathToAllow).toMatchObject({ status: 'ALTERNATIVES', held: ['criteria', 'blast'] });
    expect(plain.ok && plain.data.pathToAllow?.status).toBe('ALTERNATIVES');
  });

  it('returns a stored "no path" with its deciding rule', async () => {
    const store = createInMemoryPathToAllowStore();
    await store.put(entryOf(NO_PATH as StoredPathToAllow['result']));
    const { tools } = harness({ store });

    const result = resultOf(await tools.explainVerdict({ verdictId: VERDICT_ID }, forgeContext));

    expect(result.pathToAllow).toMatchObject({
      status: 'NO_PATH_TO_ALLOW',
      decidingRule: 'BLAST_RADIUS',
    });
  });

  it('says "not available" when nothing is stored, without recomputing', async () => {
    const store = createInMemoryPathToAllowStore();
    const { tools, evaluatePreflight } = harness({ store });

    const result = resultOf(await tools.explainVerdict({ verdictId: VERDICT_ID }, forgeContext));

    expect(result.pathToAllow).toMatchObject({
      status: 'NOT_AVAILABLE',
      message: PATH_TO_ALLOW_NOT_AVAILABLE,
    });
    expect(evaluatePreflight).not.toHaveBeenCalled();
    expect(store.entries()).toEqual([]);
  });

  it('says "not available" when the installation has no store at all', async () => {
    const { tools } = harness({ store: null });

    const result = resultOf(await tools.explainVerdict({ verdictId: VERDICT_ID }, forgeContext));

    expect(result.pathToAllow?.status).toBe('NOT_AVAILABLE');
  });

  it('says "not available" when the read fails, and still explains the Verdict', async () => {
    const { tools } = harness({
      storeGet: async () => {
        throw new Error('kvs down');
      },
    });

    const result = resultOf(await tools.explainVerdict({ verdictId: VERDICT_ID }, forgeContext));

    expect(result.pathToAllow?.status).toBe('NOT_AVAILABLE');
    expect(result.decision).toBe('BLOCK');
    expect(result.explanation.template).not.toBe('');
  });

  it('omits the key for an ALLOW Verdict and does not read the store', async () => {
    const storeGet = vi.fn(async () => entryOf(ALTERNATIVES as StoredPathToAllow['result']));
    const { tools } = harness({ verdict: verdictOf('ALLOW'), storeGet });

    const result = resultOf(await tools.explainVerdict({ verdictId: VERDICT_ID }, forgeContext));

    expect('pathToAllow' in result).toBe(false);
    expect(storeGet).not.toHaveBeenCalled();
  });
});
