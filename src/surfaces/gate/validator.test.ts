/**
 * The validator handler (spec task 37.6, Req 24.1, 24.2, 24.5, 24.8).
 *
 * Two layers: the argument mapping and the fail-closed wrapper, against a fake gate; and the
 * handler over the real `createTransitionGate` with an in-memory reader and log, to prove the
 * Forge-shaped argument reaches a decision and a gate entry end to end.
 */

import { describe, expect, it, vi } from 'vitest';

import type { GateState } from '../../core/gate';

import type { GateEvaluationEntry, GateEvaluationLog } from '../../adapters/storage/gateLog';
import type { GateStateReader } from '../../adapters/storage/gateStateReader';
import {
  GATE_UNAVAILABLE_MESSAGE,
  createTransitionGate,
  type TransitionGate,
  type TransitionGateRequest,
} from '../../services/transitionGate';

import { createGateValidator, toGateRequest } from './validator';

const forgeArgument = {
  issue: { id: '10001', key: 'IDG-7' },
  user: { accountId: 'acct-1' },
  transition: { from: { id: '11' }, to: { id: '31' } },
  context: { cloudId: 'cloud-1' },
  modifiedFields: { labels: null },
};

const state = (overrides: Partial<GateState> = {}): GateState => ({
  gateVerdict: { id: 'v-1', action: 'ALLOW', reasonCodes: [], contractVersion: 1 },
  approvalStatuses: [],
  latestContractVersion: 1,
  cfg: { gateUnscoredPolicy: 'FAIL', gateStaleVerdictCheck: true },
  ...overrides,
});

describe('toGateRequest', () => {
  it('maps issue.key, user.accountId, and the transition ids', () => {
    expect(toGateRequest(forgeArgument)).toEqual({
      workItemKey: 'IDG-7',
      actor: 'acct-1',
      transitionFromId: '11',
      transitionToId: '31',
    });
  });

  it('omits the from id on an initial transition', () => {
    expect(toGateRequest({ ...forgeArgument, transition: { to: { id: '31' } } })).toEqual({
      workItemKey: 'IDG-7',
      actor: 'acct-1',
      transitionToId: '31',
    });
  });

  it('yields an empty key and actor for an argument that is not an object', () => {
    for (const argument of [undefined, null, 'IDG-7', 42, []]) {
      expect(toGateRequest(argument)).toMatchObject({ workItemKey: '', actor: '' });
    }
  });
});

describe('createGateValidator over a fake gate', () => {
  it('returns the gate answer unchanged', async () => {
    const validate = vi.fn(async (_request: TransitionGateRequest) => ({
      result: false,
      errorMessage: 'nope',
    }));
    const handler = createGateValidator({ validate } satisfies TransitionGate);

    await expect(handler(forgeArgument)).resolves.toEqual({ result: false, errorMessage: 'nope' });
    expect(validate).toHaveBeenCalledWith(toGateRequest(forgeArgument));
  });

  it('fails closed when the gate rejects', async () => {
    const handler = createGateValidator({
      validate: async () => {
        throw new Error('boom');
      },
    });

    await expect(handler(forgeArgument)).resolves.toEqual({
      result: false,
      errorMessage: GATE_UNAVAILABLE_MESSAGE,
    });
  });

  it('fails closed when the gate throws synchronously', async () => {
    const handler = createGateValidator({
      validate: () => {
        throw new Error('boom');
      },
    });

    await expect(handler(forgeArgument)).resolves.toMatchObject({ result: false });
  });
});

describe('createGateValidator over the real service', () => {
  const build = (reader: GateStateReader) => {
    const entries: GateEvaluationEntry[] = [];
    const log: GateEvaluationLog = {
      append: async (entry) => {
        entries.push(entry);
      },
      countFailures: async () => [],
    };
    const gate = createTransitionGate({
      reader,
      log,
      nowIso: () => '2026-03-01T12:00:00.000Z',
      newId: () => 'e-1',
      logger: { warn: () => {} },
    });

    return { handler: createGateValidator(gate), entries };
  };

  it('allows an ALLOW verdict and records one entry', async () => {
    const { handler, entries } = build({ read: async () => state() });

    await expect(handler(forgeArgument)).resolves.toEqual({ result: true });
    expect(entries).toEqual([
      {
        id: 'e-1',
        workItemKey: 'IDG-7',
        projectKey: 'IDG',
        transitionFromId: '11',
        transitionToId: '31',
        actor: 'acct-1',
        outcome: 'PASS',
        reasonCode: 'GATE_VERDICT_ALLOW',
        createdAt: '2026-03-01T12:00:00.000Z',
      },
    ]);
  });

  it('refuses a BLOCK verdict, naming the action, the reason codes, and the panel', async () => {
    const { handler } = build({
      read: async () =>
        state({
          gateVerdict: { id: 'v-2', action: 'BLOCK', reasonCodes: ['POLICY_DENY'], contractVersion: 1 },
        }),
    });

    const answer = await handler(forgeArgument);

    expect(answer.result).toBe(false);
    expect(answer.errorMessage).toContain('BLOCK');
    expect(answer.errorMessage).toContain('POLICY_DENY');
    expect(answer.errorMessage).toContain('panel');
  });

  it('allows a BLOCK verdict once an approval is APPROVED', async () => {
    const { handler } = build({
      read: async () =>
        state({
          gateVerdict: { id: 'v-2', action: 'BLOCK', reasonCodes: ['POLICY_DENY'], contractVersion: 1 },
          approvalStatuses: ['APPROVED'],
        }),
    });

    await expect(handler(forgeArgument)).resolves.toEqual({ result: true });
  });

  it('fails closed with GATE_UNAVAILABLE when the reader throws', async () => {
    const { handler, entries } = build({
      read: async () => {
        throw new Error('kvs down');
      },
    });

    await expect(handler(forgeArgument)).resolves.toEqual({
      result: false,
      errorMessage: GATE_UNAVAILABLE_MESSAGE,
    });
    expect(entries[0]).toMatchObject({ outcome: 'FAIL', reasonCode: 'GATE_UNAVAILABLE' });
  });

  it('fails closed, without reading, when the argument names no work item', async () => {
    const read = vi.fn(async () => state());
    const { handler } = build({ read });

    await expect(handler({ user: { accountId: 'acct-1' } })).resolves.toMatchObject({ result: false });
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps the decision when the log append fails', async () => {
    const gate = createTransitionGate({
      reader: { read: async () => state() },
      log: {
        append: async () => {
          throw new Error('log down');
        },
        countFailures: async () => [],
      },
      nowIso: () => '2026-03-01T12:00:00.000Z',
      logger: { warn: () => {} },
    });

    await expect(createGateValidator(gate)(forgeArgument)).resolves.toEqual({ result: true });
  });
});

describe('createGateValidator: FAIL messages per reason, isolation (Req 24.5, 24.8, 24.9, 24.12)', () => {
  const build = (reader: GateStateReader) => {
    const entries: GateEvaluationEntry[] = [];
    const log: GateEvaluationLog = {
      append: async (entry) => {
        entries.push(entry);
      },
      countFailures: async () => [],
    };
    const gate = createTransitionGate({
      reader,
      log,
      nowIso: () => '2026-03-01T12:00:00.000Z',
      newId: () => `e-${entries.length + 1}`,
      logger: { warn: () => {} },
    });

    return { handler: createGateValidator(gate), entries };
  };

  it.each([
    [
      'GATE_NO_VERDICT',
      state({ gateVerdict: null, latestContractVersion: null }),
      ['no Intent Drift Guard verdict', 'panel'],
    ],
    [
      'GATE_STALE_VERDICT',
      state({ latestContractVersion: 2 }),
      ['predates the current intent contract', 'panel'],
    ],
    [
      'GATE_NOT_APPROVED',
      state({
        gateVerdict: { id: 'v-3', action: 'ASK', reasonCodes: ['PROTECTED_AREA'], contractVersion: 1 },
      }),
      ['ASK', 'PROTECTED_AREA', 'panel'],
    ],
    ['GATE_UNAVAILABLE', null, [GATE_UNAVAILABLE_MESSAGE]],
  ])('%s: the handler returns result false with the reason-specific message', async (reasonCode, stored, expected) => {
    const { handler, entries } = build({
      read: async () => {
        if (stored === null) throw new Error('kvs down');
        return stored;
      },
    });

    const answer = await handler(forgeArgument);

    expect(answer.result).toBe(false);
    for (const fragment of expected) {
      expect(answer.errorMessage).toContain(fragment);
    }
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ outcome: 'FAIL', reasonCode });
  });

  it('an unscored work item passes under gateUnscoredPolicy PASS', async () => {
    const { handler, entries } = build({
      read: async () =>
        state({
          gateVerdict: null,
          latestContractVersion: null,
          cfg: { gateUnscoredPolicy: 'PASS', gateStaleVerdictCheck: true },
        }),
    });

    await expect(handler(forgeArgument)).resolves.toEqual({ result: true });
    expect(entries[0]).toMatchObject({ outcome: 'PASS', reasonCode: 'GATE_NO_VERDICT' });
  });

  it('asks the reader only for the trimmed issue key and ignores the other argument fields', async () => {
    const read = vi.fn(async (_key: string) => state());
    const { handler } = build({ read });

    await handler({
      ...forgeArgument,
      issue: { id: '10001', key: '  IDG-7 ' },
      modifiedFields: { description: 'ignored' },
      configuration: { anything: true },
    });

    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('IDG-7');
  });

  it('adds one entry per attempt, and the answer never carries the cause', async () => {
    const { handler, entries } = build({
      read: async () => {
        throw new Error('internal detail: collection decisions:IDG-7');
      },
    });

    const first = await handler(forgeArgument);
    const second = await handler(forgeArgument);

    expect(entries).toHaveLength(2);
    expect(first.errorMessage).not.toContain('internal detail');
    expect(second).toEqual(first);
  });

  it.each([undefined, null, 'IDG-7', 42, []])(
    'answers a non-object argument (%j) with FAIL and never rejects',
    async (argument) => {
      const read = vi.fn(async () => state());
      const { handler } = build({ read });

      await expect(handler(argument)).resolves.toEqual({
        result: false,
        errorMessage: GATE_UNAVAILABLE_MESSAGE,
      });
      expect(read).not.toHaveBeenCalled();
    },
  );
});
