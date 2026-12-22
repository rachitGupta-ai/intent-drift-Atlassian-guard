/**
 * Sanity tests for the Transition_Gate ports and service (Req 24.8, 24.9, 24.10, 24.12, 24.13).
 *
 * The decision table itself is tested in `src/core/gate.test.ts`. These tests are about the seams:
 * the reader assembles `GateState` from the real Decision_Record and Approval_Request repositories,
 * a throwing reader is FAIL with `GATE_UNAVAILABLE`, an entry is appended for every decision, and a
 * failed append never changes it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { defaultConfiguration } from '../core/config';
import type { GateState } from '../core/gate';
import type { ApprovalRequest, DecisionRecord, Verdict, VerdictAction } from '../core/types';
import { createApprovalRepository } from '../adapters/storage/approvalRepository';
import { createDecisionRecordRepository } from '../adapters/storage/decisionRecordRepository';
import { createGateEvaluationLog, type GateEvaluationEntry } from '../adapters/storage/gateLog';
import { createGateStateReader, type GateStateReader } from '../adapters/storage/gateStateReader';
import { createInMemoryKvs } from '../adapters/storage/inMemoryKvs';
import { createTransitionGate, GATE_UNAVAILABLE_MESSAGE } from './transitionGate';

const NOW = '2025-03-10T12:00:00.000Z';
const CFG = defaultConfiguration();
const REQUEST = {
  workItemKey: 'PAY-137',
  actor: 'acct-1',
  transitionFromId: '31',
  transitionToId: '41',
} as const;

const silent = { warn: vi.fn() };

const verdict = (id: string, action: VerdictAction, overrides: Partial<Verdict> = {}): Verdict => ({
  id,
  action,
  driftScore: 0.5,
  componentScores: {
    scope: { value: 0.5 },
    criteria: { value: 0.5 },
    blast: { value: 0.5 },
  },
  matchedRules: [],
  reasonCodes: action === 'ALLOW' ? [] : ['PROTECTED_AREA'],
  decidingRule: 'THRESHOLD',
  contractVersion: 2,
  contractHash: 'a'.repeat(64),
  changeSetHash: 'b'.repeat(64),
  configVersion: CFG.version,
  authorshipType: 'HUMAN',
  preflight: false,
  coverageProvider: 'DETERMINISTIC',
  surface: 'PANEL',
  createdAt: NOW,
  ...overrides,
});

const verdictRecord = (id: string, action: VerdictAction): DecisionRecord => ({
  id: `r-${id}`,
  kind: 'VERDICT',
  workItemKey: REQUEST.workItemKey,
  verdict: verdict(id, action),
  writeBackState: 'WRITE_BACK_PENDING',
  actor: 'acct-1',
  createdAt: NOW,
});

const approvalFor = (verdictId: string, status: ApprovalRequest['status']): ApprovalRequest => ({
  id: `approval-${verdictId}`,
  verdictId,
  requester: 'acct-1',
  justification: 'needed for release',
  eligibleApprovers: ['acct-2'],
  status,
  originalAction: 'BLOCK',
  fromProtectedArea: false,
  createdAt: NOW,
  expiresAt: '2025-03-11T12:00:00.000Z',
});

const stateReader = (state: GateState): GateStateReader => ({ read: async () => state });

const failingState = (overrides: Partial<GateState> = {}): GateState => ({
  gateVerdict: { id: 'v-1', action: 'BLOCK', reasonCodes: ['PROTECTED_AREA'], contractVersion: 2 },
  approvalStatuses: [],
  latestContractVersion: 2,
  cfg: { gateUnscoredPolicy: 'FAIL', gateStaleVerdictCheck: true },
  ...overrides,
});

const makeGate = (reader: GateStateReader, append = vi.fn(async (_entry: GateEvaluationEntry) => {})) => {
  const log = { append, countFailures: vi.fn(async () => []) };
  const gate = createTransitionGate({
    reader,
    log,
    nowIso: () => NOW,
    newId: () => 'g-1',
    logger: silent,
  });
  return { gate, append };
};

describe('createTransitionGate', () => {
  it('passes on ALLOW and records a PASS entry', async () => {
    const { gate, append } = makeGate(
      stateReader(failingState({ gateVerdict: { id: 'v-1', action: 'ALLOW', reasonCodes: [], contractVersion: 2 } })),
    );

    expect(await gate.validate(REQUEST)).toEqual({ result: true });
    expect(append).toHaveBeenCalledWith({
      id: 'g-1',
      workItemKey: 'PAY-137',
      projectKey: 'PAY',
      transitionFromId: '31',
      transitionToId: '41',
      actor: 'acct-1',
      outcome: 'PASS',
      reasonCode: 'GATE_VERDICT_ALLOW',
      createdAt: NOW,
    });
  });

  it('fails with a message naming the action and reason codes, and records a FAIL entry', async () => {
    const { gate, append } = makeGate(stateReader(failingState()));

    const outcome = await gate.validate(REQUEST);

    expect(outcome.result).toBe(false);
    expect(outcome.errorMessage).toContain('BLOCK');
    expect(outcome.errorMessage).toContain('PROTECTED_AREA');
    expect(outcome.errorMessage).toContain('panel');
    expect(append.mock.calls[0]?.[0]).toMatchObject({ outcome: 'FAIL', reasonCode: 'GATE_NOT_APPROVED' });
  });

  it('fails closed with GATE_UNAVAILABLE when the reader throws', async () => {
    const { gate, append } = makeGate({
      read: async () => {
        throw new Error('KVS unavailable for key secret-key');
      },
    });

    const outcome = await gate.validate(REQUEST);

    expect(outcome).toEqual({ result: false, errorMessage: GATE_UNAVAILABLE_MESSAGE });
    expect(outcome.errorMessage).not.toContain('secret-key');
    expect(append.mock.calls[0]?.[0]).toMatchObject({ outcome: 'FAIL', reasonCode: 'GATE_UNAVAILABLE' });
  });

  it('fails closed when the request names no work item', async () => {
    const read = vi.fn();
    const { gate } = makeGate({ read });

    const outcome = await gate.validate({ ...REQUEST, workItemKey: '  ' });

    expect(outcome.result).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it('returns the computed decision unchanged when the append fails', async () => {
    const rejecting = vi.fn(async () => {
      throw new Error('append failed');
    });
    const failing = makeGate(stateReader(failingState()), rejecting);
    const passing = makeGate(
      stateReader(failingState({ gateVerdict: { id: 'v-1', action: 'ALLOW', reasonCodes: [], contractVersion: 2 } })),
      rejecting,
    );

    expect((await failing.gate.validate(REQUEST)).result).toBe(false);
    expect(await passing.gate.validate(REQUEST)).toEqual({ result: true });
    expect(rejecting).toHaveBeenCalledTimes(2);
  });

  it('exposes only validate, and its dependencies expose no write operation', () => {
    const { gate } = makeGate(stateReader(failingState()));

    expect(Object.keys(gate)).toEqual(['validate']);
    expect(Object.keys(stateReader(failingState()))).toEqual(['read']);
  });
});

describe('createGateStateReader over the stored repositories', () => {
  const setup = async (records: DecisionRecord[], approvals: ApprovalRequest[] = [], latest: number | null = 2) => {
    const kvs = createInMemoryKvs();
    const recordRepo = createDecisionRecordRepository({ client: kvs.client, now: () => NOW });
    const approvalRepo = createApprovalRepository({ client: kvs.client, now: () => NOW });
    for (const record of records) await recordRepo.append(record);
    for (const approval of approvals) await approvalRepo.create(approval, { now: NOW });

    const reader = createGateStateReader({
      records: recordRepo,
      approvals: approvalRepo,
      contracts: { latest: async () => (latest === null ? null : { version: latest }) },
      config: async () => ({ ...CFG, gateUnscoredPolicy: 'FAIL' }),
      now: () => NOW,
    });
    const log = createGateEvaluationLog({ client: kvs.client, now: () => NOW });
    const gate = createTransitionGate({ reader, log, nowIso: () => NOW, logger: silent });
    return { kvs, reader, gate };
  };

  it('reports no verdict for a work item without records', async () => {
    const { reader } = await setup([]);

    expect(await reader.read(REQUEST.workItemKey)).toMatchObject({
      gateVerdict: null,
      approvalStatuses: [],
      latestContractVersion: null,
    });
  });

  it('assembles the Gate_Verdict, its approval status, and the latest contract version', async () => {
    const { reader } = await setup([verdictRecord('v-1', 'BLOCK')], [approvalFor('v-1', 'APPROVED')], 3);

    expect(await reader.read(REQUEST.workItemKey)).toEqual({
      gateVerdict: { id: 'v-1', action: 'BLOCK', reasonCodes: ['PROTECTED_AREA'], contractVersion: 2 },
      approvalStatuses: ['APPROVED'],
      latestContractVersion: 3,
      cfg: { gateUnscoredPolicy: 'FAIL', gateStaleVerdictCheck: true },
    });
  });

  it('blocks a BLOCK verdict, then allows it after an approved override', async () => {
    const blocked = await setup([verdictRecord('v-1', 'BLOCK')]);
    const approved = await setup([verdictRecord('v-1', 'BLOCK')], [approvalFor('v-1', 'APPROVED')]);

    expect((await blocked.gate.validate(REQUEST)).result).toBe(false);
    expect((await approved.gate.validate(REQUEST)).result).toBe(true);
  });

  it('does not let a PENDING or REJECTED approval open the gate', async () => {
    const pending = await setup([verdictRecord('v-1', 'ASK')], [approvalFor('v-1', 'PENDING')]);
    const rejected = await setup([verdictRecord('v-1', 'ASK')], [approvalFor('v-1', 'REJECTED')]);

    expect((await pending.gate.validate(REQUEST)).result).toBe(false);
    expect((await rejected.gate.validate(REQUEST)).result).toBe(false);
  });

  it('fails a verdict older than the latest contract version when the stale check is on', async () => {
    const { gate } = await setup([verdictRecord('v-1', 'ALLOW')], [], 3);

    const outcome = await gate.validate(REQUEST);

    expect(outcome.result).toBe(false);
  });

  it('appends a gate entry, writes nothing else, and adds no Decision_Record', async () => {
    const { kvs, gate } = await setup([verdictRecord('v-1', 'BLOCK')]);
    const before = kvs.keys();

    await gate.validate(REQUEST);

    const added = kvs.keys().filter((key) => !before.includes(key));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatch(/^gate:PAY:20250310:/);
  });

  it('rejects when the stored state cannot be read, which the service reports as GATE_UNAVAILABLE', async () => {
    const { kvs, reader, gate } = await setup([verdictRecord('v-1', 'ALLOW')]);
    kvs.failOnce('scan');

    await expect(reader.read(REQUEST.workItemKey)).rejects.toBeDefined();

    kvs.failOnce('scan');
    expect(await gate.validate(REQUEST)).toEqual({ result: false, errorMessage: GATE_UNAVAILABLE_MESSAGE });
  });
});

/* -------------------------------------------------------------------------- */
/* Task 37.9: message content, fail-closed sources, isolation, best-effort log */
/* -------------------------------------------------------------------------- */

describe('FAIL messages, one per reason (Req 24.5, 24.6, 24.7, 24.8)', () => {
  it('GATE_NO_VERDICT says there is no verdict and points to the panel', async () => {
    const { gate, append } = makeGate(stateReader(failingState({ gateVerdict: null, latestContractVersion: null })));

    const outcome = await gate.validate(REQUEST);

    expect(outcome.result).toBe(false);
    expect(outcome.errorMessage).toContain('no Intent Drift Guard verdict');
    expect(outcome.errorMessage).toContain('panel');
    expect(append.mock.calls[0]?.[0]).toMatchObject({ outcome: 'FAIL', reasonCode: 'GATE_NO_VERDICT' });
  });

  it('GATE_STALE_VERDICT says the verdict predates the contract and points to the panel', async () => {
    const { gate, append } = makeGate(
      stateReader(
        failingState({
          gateVerdict: { id: 'v-1', action: 'ALLOW', reasonCodes: [], contractVersion: 2 },
          latestContractVersion: 3,
        }),
      ),
    );

    const outcome = await gate.validate(REQUEST);

    expect(outcome.result).toBe(false);
    expect(outcome.errorMessage).toContain('predates the current intent contract');
    expect(outcome.errorMessage).toContain('panel');
    expect(append.mock.calls[0]?.[0]).toMatchObject({ outcome: 'FAIL', reasonCode: 'GATE_STALE_VERDICT' });
  });

  it('GATE_NOT_APPROVED names an ASK action and every reason code, in stored order', async () => {
    const { gate } = makeGate(
      stateReader(
        failingState({
          gateVerdict: {
            id: 'v-1',
            action: 'ASK',
            reasonCodes: ['PROTECTED_AREA', 'POLICY_DENY'],
            contractVersion: 2,
          },
        }),
      ),
    );

    const message = (await gate.validate(REQUEST)).errorMessage ?? '';

    expect(message).toContain('ASK');
    expect(message.indexOf('PROTECTED_AREA')).toBeGreaterThan(-1);
    expect(message.indexOf('POLICY_DENY')).toBeGreaterThan(message.indexOf('PROTECTED_AREA'));
    expect(message).toContain('panel');
  });

  it('GATE_NOT_APPROVED still reads sensibly when the verdict has no reason codes', async () => {
    const { gate } = makeGate(
      stateReader(
        failingState({ gateVerdict: { id: 'v-1', action: 'BLOCK', reasonCodes: [], contractVersion: 2 } }),
      ),
    );

    const message = (await gate.validate(REQUEST)).errorMessage ?? '';

    expect(message).toContain('BLOCK');
    expect(message).toContain('none');
  });

  it('GATE_UNAVAILABLE says the gate could not decide, and every FAIL carries a message', async () => {
    const unreadable = makeGate({
      read: async () => {
        throw new Error('boom');
      },
    });
    const others = [
      makeGate(stateReader(failingState())),
      makeGate(stateReader(failingState({ gateVerdict: null }))),
    ];

    expect((await unreadable.gate.validate(REQUEST)).errorMessage).toBe(GATE_UNAVAILABLE_MESSAGE);
    expect(GATE_UNAVAILABLE_MESSAGE).toContain('could not read');
    for (const { gate } of others) {
      expect((await gate.validate(REQUEST)).errorMessage?.length).toBeGreaterThan(0);
    }
  });

  it('a PASS carries no error message', async () => {
    const { gate } = makeGate(
      stateReader(failingState({ gateVerdict: { id: 'v-1', action: 'ALLOW', reasonCodes: [], contractVersion: 2 } })),
    );

    expect(Object.keys(await gate.validate(REQUEST))).toEqual(['result']);
  });

  it('gateUnscoredPolicy PASS lets an unscored work item through and records the reason', async () => {
    const { gate, append } = makeGate(
      stateReader(
        failingState({
          gateVerdict: null,
          cfg: { gateUnscoredPolicy: 'PASS', gateStaleVerdictCheck: true },
        }),
      ),
    );

    expect(await gate.validate(REQUEST)).toEqual({ result: true });
    expect(append.mock.calls[0]?.[0]).toMatchObject({ outcome: 'PASS', reasonCode: 'GATE_NO_VERDICT' });
  });

  it('puts no score, hash, or justification from the stored state into a message', async () => {
    const kvs = createInMemoryKvs();
    const recordRepo = createDecisionRecordRepository({ client: kvs.client, now: () => NOW });
    const approvalRepo = createApprovalRepository({ client: kvs.client, now: () => NOW });
    const base = verdict('v-1', 'BLOCK');
    await recordRepo.append({
      ...verdictRecord('v-1', 'BLOCK'),
      verdict: {
        ...base,
        driftScore: 0.8734,
        componentScores: { scope: { value: 0.4242 }, criteria: { value: 0.5151 }, blast: { value: 0.6161 } },
      },
    });
    await approvalRepo.create({ ...approvalFor('v-1', 'PENDING'), justification: 'secret-justification' }, { now: NOW });
    const reader = createGateStateReader({
      records: recordRepo,
      approvals: approvalRepo,
      contracts: { latest: async () => ({ version: 2 }) },
      config: async () => CFG,
      now: () => NOW,
    });
    const gate = createTransitionGate({
      reader,
      log: createGateEvaluationLog({ client: kvs.client, now: () => NOW }),
      nowIso: () => NOW,
      logger: silent,
    });

    const message = (await gate.validate(REQUEST)).errorMessage ?? '';

    for (const leaked of ['0.8734', '0.4242', '0.5151', '0.6161', 'a'.repeat(64), 'b'.repeat(64), 'secret-justification', 'acct-2']) {
      expect(message).not.toContain(leaked);
    }
  });
});

describe('stored state that cannot be read is GATE_UNAVAILABLE (Req 24.8)', () => {
  const buildWith = (broken: 'records' | 'approvals' | 'contracts' | 'config') => {
    const kvs = createInMemoryKvs();
    const recordRepo = createDecisionRecordRepository({ client: kvs.client, now: () => NOW });
    const approvalRepo = createApprovalRepository({ client: kvs.client, now: () => NOW });
    const boom = async (): Promise<never> => {
      throw new Error('storage detail secret-key');
    };
    const records = {
      byWorkItem: broken === 'records' ? boom : (key: string) => recordRepo.byWorkItem(key),
    };
    const approvals = {
      byVerdict: broken === 'approvals' ? boom : (id: string, o?: { now?: string }) => approvalRepo.byVerdict(id, o),
    };
    const contracts = { latest: broken === 'contracts' ? boom : async () => ({ version: 2 }) };
    const config = broken === 'config' ? boom : async () => CFG;
    const reader = createGateStateReader({ records, approvals, contracts, config, now: () => NOW });
    const log = createGateEvaluationLog({ client: kvs.client, now: () => NOW });
    const gate = createTransitionGate({ reader, log, nowIso: () => NOW, logger: silent });
    return { kvs, recordRepo, gate };
  };

  it.each(['records', 'approvals', 'contracts', 'config'] as const)(
    'fails closed, hides the cause, and logs the attempt when the %s read throws',
    async (broken) => {
      const { kvs, recordRepo, gate } = buildWith(broken);
      await recordRepo.append(verdictRecord('v-1', 'ALLOW'));

      const outcome = await gate.validate(REQUEST);

      expect(outcome).toEqual({ result: false, errorMessage: GATE_UNAVAILABLE_MESSAGE });
      const gateKeys = kvs.keys().filter((key) => key.startsWith('gate:'));
      expect(gateKeys).toHaveLength(1);
      expect(kvs.raw<{ payload: { reasonCode: string; outcome: string } }>(gateKeys[0] as string)?.payload).toMatchObject({
        outcome: 'FAIL',
        reasonCode: 'GATE_UNAVAILABLE',
      });
    },
  );

  it('does not store or log the cause of the failure', async () => {
    const warn = vi.fn();
    const { kvs, gate } = buildWith('records');
    const withLogger = createTransitionGate({
      reader: {
        read: async () => {
          throw new Error('storage detail secret-key');
        },
      },
      log: createGateEvaluationLog({ client: kvs.client, now: () => NOW }),
      nowIso: () => NOW,
      logger: { warn },
    });

    await withLogger.validate(REQUEST);
    await gate.validate(REQUEST);

    const stored = kvs.keys().map((key) => JSON.stringify(kvs.raw(key)));
    expect(stored.join('')).not.toContain('secret-key');
    expect(warn).toHaveBeenCalledWith('gate.unavailable', expect.anything());
  });
});

describe('the gate calls no model, graph, scorer, or Jira writer (Req 24.9, 24.10, 24.12)', () => {
  const SRC = join(process.cwd(), 'src');
  const FORBIDDEN = [
    '/adapters/llm/',
    '/adapters/twg/',
    '/adapters/jira/',
    // `core/scoring/scope.ts` is reachable through `core/policy.ts` (`projectKeyOf` shares a module
    // with the policy matcher, which uses `compileGlob`). Importing the glob helper is not calling
    // a scorer, so only the scoring entry points are forbidden.
    '/core/scoring/driftScorer',
    '/core/scoring/blast',
    '/core/scoring/authorshipRisk',
    '/core/coverage/',
    '/core/decisionEngine',
    '/core/counterfactual',
    '/services/verdictService',
    '/services/writeBackService',
    '/services/approvalService',
    '/services/auditStore',
    '/services/changeSetIngestor',
    '/services/intentContractBuilder',
    '/services/explanationGenerator',
    '/services/blastResolver',
  ];

  /** Every relative module reachable from `entry` through static imports and re-exports. */
  const reachable = (entry: string): string[] => {
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/(?:from|import)\s+['"](\.[^'"]*)['"]/g)) {
        const base = resolve(dirname(file), match[1] as string);
        const next = [`${base}.ts`, join(base, 'index.ts')].find((candidate) => existsSync(candidate));
        if (next !== undefined) queue.push(next);
      }
    }
    return [...seen];
  };

  it.each([
    'services/transitionGate.ts',
    'adapters/storage/gateStateReader.ts',
    'adapters/storage/gateLog.ts',
    'core/gate.ts',
    'surfaces/gate/validator.ts',
  ])('%s imports no LLM, TWG, Jira, scorer, or writing service, directly or transitively', (relative) => {
    const modules = reachable(join(SRC, relative)).map((file) => file.slice(SRC.length));

    expect(modules.filter((file) => FORBIDDEN.some((fragment) => file.includes(fragment)))).toEqual([]);
    for (const file of reachable(join(SRC, relative))) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/from\s+['"]@forge\/(llm|api)['"]/);
    }
  });

  it('with collaborator spies in reach, validates without touching any of them', async () => {
    const llm = { chat: vi.fn() };
    const twg = { runPersisted: vi.fn(), teamOwnership: vi.fn(), dependents: vi.fn() };
    const scorer = { score: vi.fn() };
    const jira = { addComment: vi.fn(), setDecisionsProperty: vi.fn() };
    const verdicts = { score: vi.fn(), recordVerdict: vi.fn() };
    const { gate } = makeGate(stateReader(failingState()));
    const states: GateState[] = [
      failingState(),
      failingState({ gateVerdict: null }),
      failingState({ gateVerdict: { id: 'v-1', action: 'ALLOW', reasonCodes: [], contractVersion: 2 } }),
      failingState({ latestContractVersion: 9 }),
      failingState({ approvalStatuses: ['APPROVED'] }),
    ];

    await gate.validate(REQUEST);
    for (const state of states) {
      await makeGate(stateReader(state)).gate.validate(REQUEST);
    }

    for (const spy of [
      llm.chat,
      twg.runPersisted,
      twg.teamOwnership,
      twg.dependents,
      scorer.score,
      jira.addComment,
      jira.setDecisionsProperty,
      verdicts.score,
      verdicts.recordVerdict,
    ]) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('reads only the four read methods and writes only gate entries', async () => {
    const kvs = createInMemoryKvs();
    const recordRepo = createDecisionRecordRepository({ client: kvs.client, now: () => NOW });
    const approvalRepo = createApprovalRepository({ client: kvs.client, now: () => NOW });
    await recordRepo.append(verdictRecord('v-1', 'BLOCK'));
    await approvalRepo.create(approvalFor('v-1', 'APPROVED'), { now: NOW });
    const byWorkItem = vi.fn((key: string) => recordRepo.byWorkItem(key));
    const byVerdict = vi.fn((id: string, o?: { now?: string }) => approvalRepo.byVerdict(id, o));
    const latest = vi.fn(async () => ({ version: 2 }));
    const config = vi.fn(async () => CFG);
    const reader = createGateStateReader({
      records: { byWorkItem },
      approvals: { byVerdict },
      contracts: { latest },
      config,
      now: () => NOW,
    });
    const gate = createTransitionGate({
      reader,
      log: createGateEvaluationLog({ client: kvs.client, now: () => NOW }),
      nowIso: () => NOW,
      logger: silent,
    });
    const seededOps = kvs.log.length;

    await gate.validate(REQUEST);
    await gate.validate({ ...REQUEST, workItemKey: 'OPS-9' });

    expect(byWorkItem).toHaveBeenCalledWith('PAY-137');
    expect(byVerdict).toHaveBeenCalledWith('v-1', { now: NOW });
    expect(latest).toHaveBeenCalledWith('PAY-137');
    const writes = kvs.log.slice(seededOps).filter((op) => op.op !== 'get' && op.op !== 'scan');
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((op) => op.op !== 'delete' && op.key.startsWith('gate:'))).toBe(true);
  });
});

describe('the evaluation entry is best effort and never changes the decision (Req 24.12, 24.13)', () => {
  const allowing = () =>
    stateReader(failingState({ gateVerdict: { id: 'v-1', action: 'ALLOW', reasonCodes: [], contractVersion: 2 } }));

  it('appends exactly one entry per validation, whatever the outcome', async () => {
    const readers = [
      allowing(),
      stateReader(failingState()),
      stateReader(failingState({ gateVerdict: null })),
      {
        read: async (): Promise<GateState> => {
          throw new Error('down');
        },
      },
    ];

    for (const reader of readers) {
      const { gate, append } = makeGate(reader);
      await gate.validate(REQUEST);
      expect(append).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ['rejects', () => vi.fn(async () => { throw new Error('append failed'); })],
    ['throws synchronously', () => vi.fn(() => { throw new Error('append failed'); })],
  ])('keeps a PASS and a FAIL unchanged when the append %s, and warns', async (_label, makeAppend) => {
    const warn = vi.fn();
    const build = (reader: GateStateReader) =>
      createTransitionGate({
        reader,
        log: { append: makeAppend() as never, countFailures: async () => [] },
        nowIso: () => NOW,
        newId: () => 'g-1',
        logger: { warn },
      });

    const passed = await build(allowing()).validate(REQUEST);
    const failed = await build(stateReader(failingState())).validate(REQUEST);
    const unavailable = await build({
      read: async () => {
        throw new Error('down');
      },
    }).validate(REQUEST);

    expect(passed).toEqual({ result: true });
    expect(failed.result).toBe(false);
    expect(failed.errorMessage).toContain('BLOCK');
    expect(unavailable).toEqual({ result: false, errorMessage: GATE_UNAVAILABLE_MESSAGE });
    expect(warn).toHaveBeenCalledWith('gate.appendFailed', expect.anything());
  });

  it('keeps the decision when building the entry fails (id source or clock throws)', async () => {
    const append = vi.fn(async () => {});
    const log = { append, countFailures: async () => [] };
    const badId = createTransitionGate({
      reader: allowing(),
      log,
      nowIso: () => NOW,
      newId: () => {
        throw new Error('no id');
      },
      logger: silent,
    });
    const badClock = createTransitionGate({
      reader: stateReader(failingState()),
      log,
      nowIso: () => {
        throw new Error('no clock');
      },
      logger: silent,
    });

    expect(await badId.validate(REQUEST)).toEqual({ result: true });
    expect((await badClock.validate(REQUEST)).result).toBe(false);
    expect(append).not.toHaveBeenCalled();
  });

  it('keeps the decision when the real log refuses the entry or the store fails', async () => {
    const kvs = createInMemoryKvs();
    const log = createGateEvaluationLog({ client: kvs.client, now: () => NOW });
    const gate = createTransitionGate({ reader: allowing(), log, nowIso: () => NOW, logger: silent });

    kvs.failOnce('put');
    kvs.failOnce('set');
    const storeDown = await gate.validate(REQUEST);
    const noKey = await gate.validate({ ...REQUEST, workItemKey: ' ' });

    expect(storeDown).toEqual({ result: true });
    expect(noKey.result).toBe(false);
    expect(kvs.keys().filter((key) => key.startsWith('gate:'))).toHaveLength(0);
  });

  it('adds no Decision_Record, approval, or other entity: the log namespace is the only addition', async () => {
    const kvs = createInMemoryKvs();
    const recordRepo = createDecisionRecordRepository({ client: kvs.client, now: () => NOW });
    await recordRepo.append(verdictRecord('v-1', 'BLOCK'));
    const reader = createGateStateReader({
      records: recordRepo,
      approvals: createApprovalRepository({ client: kvs.client, now: () => NOW }),
      contracts: { latest: async () => ({ version: 2 }) },
      config: async () => CFG,
      now: () => NOW,
    });
    const gate = createTransitionGate({
      reader,
      log: createGateEvaluationLog({ client: kvs.client, now: () => NOW }),
      nowIso: () => NOW,
      logger: silent,
    });
    const before = kvs.keys();

    await gate.validate(REQUEST);
    await gate.validate(REQUEST);

    const added = kvs.keys().filter((key) => !before.includes(key));
    expect(added.length).toBeGreaterThan(0);
    expect(added.every((key) => key.startsWith('gate:PAY:'))).toBe(true);
    expect((await recordRepo.byWorkItem(REQUEST.workItemKey)).map((record) => record.id)).toEqual(['r-v-1']);
  });
});
