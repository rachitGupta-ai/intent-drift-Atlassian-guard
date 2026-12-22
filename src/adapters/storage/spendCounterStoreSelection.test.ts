/**
 * Which counter store backs the spend ledger (task 29.1 gap 2).
 *
 * The asymmetry under test: SQL cannot overshoot the budget, the sharded KVS fallback can. So the
 * fallback is adopted only on *established* unavailability, and an inconclusive probe keeps the
 * primary — where a genuinely dead SQL denies every reservation and spends nothing.
 */

import { describe, expect, it, vi } from 'vitest';

import type { SqlExecutor } from './sqlCounterStore';
import {
  DEFAULT_SQL_PROBE_TIMEOUT_MS,
  classifySqlProbeFailure,
  counterStoreFor,
  createSpendCounterStore,
  probeSqlAvailability,
  type ProbeTimerHandle,
} from './spendCounterStoreSelection';

/** A timer that never elapses, so only the probe decides. */
const idleTimer = (): ProbeTimerHandle => ({
  elapsed: new Promise<void>(() => {}),
  cancel: (): void => {},
});

/** A timer that elapses immediately, so the timeout arm always wins. */
const instantTimer = (): ProbeTimerHandle => ({
  elapsed: Promise.resolve(),
  cancel: (): void => {},
});

describe('classifySqlProbeFailure', () => {
  it('reads a provisioning condition as established unavailability', () => {
    expect(classifySqlProbeFailure(new Error('Forge SQL is not provisioned for this app'))).toBe(
      'UNAVAILABLE',
    );
    expect(classifySqlProbeFailure({ code: 'SQL_NOT_ENABLED' })).toBe('UNAVAILABLE');
    expect(classifySqlProbeFailure(new Error('no such database'))).toBe('UNAVAILABLE');
    expect(classifySqlProbeFailure({ name: 'ModuleNotFoundError' })).toBe('UNAVAILABLE');
  });

  it('reads everything else as inconclusive', () => {
    expect(classifySqlProbeFailure(new Error('429 Too Many Requests'))).toBe('INCONCLUSIVE');
    expect(classifySqlProbeFailure(new Error('socket hang up'))).toBe('INCONCLUSIVE');
    expect(classifySqlProbeFailure(undefined)).toBe('INCONCLUSIVE');
    expect(classifySqlProbeFailure('')).toBe('INCONCLUSIVE');
  });
});

describe('probeSqlAvailability', () => {
  it('reports AVAILABLE when the schema applies', async () => {
    const migrate = vi.fn(async () => ['001-create-llm-spend']);

    await expect(probeSqlAvailability({ migrate, timer: idleTimer })).resolves.toBe('AVAILABLE');
    expect(migrate).toHaveBeenCalledTimes(1);
  });

  it('reports UNAVAILABLE for a provisioning rejection', async () => {
    await expect(
      probeSqlAvailability({
        migrate: async () => {
          throw new Error('Forge SQL not provisioned');
        },
        timer: idleTimer,
      }),
    ).resolves.toBe('UNAVAILABLE');
  });

  it('reports INCONCLUSIVE for any other rejection', async () => {
    await expect(
      probeSqlAvailability({
        migrate: async () => {
          throw new Error('503 service unavailable');
        },
        timer: idleTimer,
      }),
    ).resolves.toBe('INCONCLUSIVE');
  });

  it('reports INCONCLUSIVE on timeout, and never rejects', async () => {
    const logger = { warn: vi.fn() };

    await expect(
      probeSqlAvailability({
        migrate: () => new Promise<void>(() => {}),
        timer: instantTimer,
        logger,
      }),
    ).resolves.toBe('INCONCLUSIVE');

    expect(logger.warn).toHaveBeenCalledWith('spend.sqlProbe', {
      outcome: 'INCONCLUSIVE',
      cause: 'TIMEOUT',
    });
  });

  it('reports INCONCLUSIVE when the probe throws synchronously', async () => {
    await expect(
      probeSqlAvailability({
        migrate: (): Promise<unknown> => {
          throw new Error('boom');
        },
        timer: idleTimer,
      }),
    ).resolves.toBe('INCONCLUSIVE');
  });

  it('bounds the probe by default', () => {
    expect(DEFAULT_SQL_PROBE_TIMEOUT_MS).toBeGreaterThan(0);
  });
});

describe('counterStoreFor', () => {
  it('leaves the primary only on established unavailability', () => {
    expect(counterStoreFor('AUTO', 'AVAILABLE')).toBe('SQL');
    expect(counterStoreFor('AUTO', 'UNAVAILABLE')).toBe('KVS_SHARDED');
    // The load-bearing row: a probe that did not answer is not evidence of anything, and the
    // primary is the store that cannot overshoot the budget.
    expect(counterStoreFor('AUTO', 'INCONCLUSIVE')).toBe('SQL');
  });

  it('honours an explicit preference whatever the probe says', () => {
    expect(counterStoreFor('SQL', 'UNAVAILABLE')).toBe('SQL');
    expect(counterStoreFor('KVS_SHARDED', 'AVAILABLE')).toBe('KVS_SHARDED');
  });
});

describe('createSpendCounterStore', () => {
  const executor: SqlExecutor = {
    update: vi.fn(async () => 0),
    select: vi.fn(async () => []),
    raw: vi.fn(async () => undefined),
  };
  const kvsClient = {
    get: vi.fn(async () => undefined),
    set: vi.fn(async () => undefined),
    scan: vi.fn(async () => ({ results: [] })),
  };

  it('builds nothing and probes nothing until the ledger is used', async () => {
    const migrate = vi.fn(async () => []);
    const binding = createSpendCounterStore({
      probe: { migrate, timer: idleTimer },
      executor,
      kvsClient,
    });

    expect(binding.settled()).toBeNull();
    expect(migrate).not.toHaveBeenCalled();

    await expect(binding.kind()).resolves.toBe('SQL');
    expect(binding.settled()).toBe('SQL');
  });

  it('probes once per container, however many operations run', async () => {
    const migrate = vi.fn(async () => []);
    const binding = createSpendCounterStore({
      probe: { migrate, timer: idleTimer },
      executor,
      kvsClient,
    });

    await Promise.all([binding.kind(), binding.kind(), binding.kind()]);

    expect(migrate).toHaveBeenCalledTimes(1);
  });

  it('selects the sharded fallback when SQL is established to be unavailable', async () => {
    const logger = { warn: vi.fn() };
    const binding = createSpendCounterStore({
      probe: {
        migrate: async () => {
          throw new Error('database not found');
        },
        timer: idleTimer,
      },
      executor,
      kvsClient,
      shards: 4,
      logger,
    });

    await expect(binding.kind()).resolves.toBe('KVS_SHARDED');
    expect(logger.warn).toHaveBeenCalledWith('spend.counterStore', {
      kind: 'KVS_SHARDED',
      probe: 'UNAVAILABLE',
      shards: 4,
    });
  });

  it('keeps the primary when the probe is inconclusive', async () => {
    const binding = createSpendCounterStore({
      probe: { migrate: () => new Promise<void>(() => {}), timer: instantTimer },
      executor,
      kvsClient,
    });

    await expect(binding.kind()).resolves.toBe('SQL');
  });

  it('skips the probe entirely for an explicit preference', async () => {
    const migrate = vi.fn(async () => []);
    const binding = createSpendCounterStore({
      preference: 'KVS_SHARDED',
      probe: { migrate, timer: idleTimer },
      kvsClient,
    });

    await expect(binding.kind()).resolves.toBe('KVS_SHARDED');
    expect(migrate).not.toHaveBeenCalled();
  });

  it('delegates ledger operations to the selected store', async () => {
    const binding = createSpendCounterStore({
      preference: 'KVS_SHARDED',
      kvsClient,
      shards: 2,
    });

    const outcome = await binding.store.read({ spendBucket: 'spend:development:2026-03' });

    expect(binding.settled()).toBe('KVS_SHARDED');
    expect(outcome.spend.bucket).toBe('spend:development:2026-03');
    expect(kvsClient.get).toHaveBeenCalled();
  });
});
