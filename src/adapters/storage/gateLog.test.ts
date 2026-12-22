/**
 * Sanity tests for the Gate_Evaluation_Entry log (Req 24.12, 24.14).
 *
 * The log is append-only, keyed `gate:<project>:<YYYYMMDD>:<id>`, and answers one query: the FAIL
 * entries of a project in a time range.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createGateEvaluationLog, type GateEvaluationEntry, type GateEvaluationLog } from './gateLog';
import { createInMemoryKvs, type InMemoryKvs } from './inMemoryKvs';

const entry = (overrides: Partial<GateEvaluationEntry> = {}): GateEvaluationEntry => ({
  id: 'g-1',
  workItemKey: 'PAY-1',
  projectKey: 'PAY',
  actor: 'acct-1',
  outcome: 'FAIL',
  reasonCode: 'GATE_NOT_APPROVED',
  createdAt: '2025-03-10T12:00:00.000Z',
  ...overrides,
});

let kvs: InMemoryKvs;
let log: GateEvaluationLog;

beforeEach(() => {
  kvs = createInMemoryKvs();
  log = createGateEvaluationLog({ client: kvs.client, now: () => '2025-03-11T00:00:00.000Z' });
});

describe('GateEvaluationLog', () => {
  it('stores an entry under gate:{projectKey}:{YYYYMMDD}:{id}', async () => {
    await log.append(entry());

    expect(kvs.keys()).toEqual(['gate:PAY:20250310:g-1']);
  });

  it('exposes no update or delete', () => {
    expect(Object.keys(log).sort()).toEqual(['append', 'countFailures']);
  });

  it('treats a repeated identical append as a no-op and refuses a divergent one', async () => {
    await log.append(entry());
    await log.append(entry());

    await expect(log.append(entry({ outcome: 'PASS', reasonCode: 'GATE_VERDICT_ALLOW' }))).rejects.toMatchObject({
      fault: 'CONFLICT',
    });
    expect(kvs.size()).toBe(1);
  });

  it('refuses an entry it cannot key or read', async () => {
    await expect(log.append(entry({ id: 'bad:id' }))).rejects.toMatchObject({ fault: 'INVALID_KEY' });
    await expect(log.append(entry({ createdAt: 'yesterday' }))).rejects.toMatchObject({
      fault: 'MALFORMED',
    });
    expect(kvs.size()).toBe(0);
  });

  it('stores declared fields only', async () => {
    await log.append({ ...entry(), message: 'secret detail' } as GateEvaluationEntry);

    const stored = kvs.raw<{ payload: Record<string, unknown> }>('gate:PAY:20250310:g-1');
    expect(Object.keys(stored?.payload ?? {}).sort()).toEqual([
      'actor',
      'createdAt',
      'id',
      'outcome',
      'projectKey',
      'reasonCode',
      'workItemKey',
    ]);
  });

  it('counts only FAIL entries of the project within [from, to)', async () => {
    await log.append(entry({ id: 'a', createdAt: '2025-03-09T23:59:59.000Z' })); // before range
    await log.append(entry({ id: 'b', workItemKey: 'PAY-2', createdAt: '2025-03-10T00:00:00.000Z' })); // at from
    await log.append(entry({ id: 'c', workItemKey: 'PAY-3', createdAt: '2025-03-10T23:00:00.000Z' }));
    await log.append(
      entry({ id: 'd', outcome: 'PASS', reasonCode: 'GATE_VERDICT_ALLOW', createdAt: '2025-03-10T10:00:00.000Z' }),
    );
    await log.append(entry({ id: 'e', createdAt: '2025-03-11T00:00:00.000Z' })); // at to, excluded
    await log.append(
      entry({ id: 'f', workItemKey: 'OPS-1', projectKey: 'OPS', createdAt: '2025-03-10T09:00:00.000Z' }),
    );

    const failures = await log.countFailures('PAY', '2025-03-10T00:00:00.000Z', '2025-03-11T00:00:00.000Z');

    expect(failures).toEqual([{ workItemKey: 'PAY-2' }, { workItemKey: 'PAY-3' }]);
  });

  it('counts a work item once per failing entry', async () => {
    await log.append(entry({ id: 'a', createdAt: '2025-03-10T10:00:00.000Z' }));
    await log.append(entry({ id: 'b', createdAt: '2025-03-10T10:00:01.000Z' }));

    const failures = await log.countFailures('pay', '2025-03-10T00:00:00.000Z', '2025-03-11T00:00:00.000Z');

    expect(failures).toHaveLength(2);
  });

  it('returns nothing for an empty project and ignores an unreadable bound', async () => {
    await log.append(entry());

    expect(await log.countFailures('NONE', '2025-03-10T00:00:00.000Z', '2025-03-11T00:00:00.000Z')).toEqual(
      [],
    );
    expect(await log.countFailures('PAY', 'not-a-date', 'also-not')).toHaveLength(1);
  });

  it('returns work item keys only, so the dashboard can narrow to what the viewer may read (Req 24.14)', async () => {
    await log.append(entry({ id: 'a', workItemKey: 'PAY-1', actor: 'acct-9', transitionToId: '41' }));
    await log.append(entry({ id: 'b', workItemKey: 'PAY-2' }));

    const failures = await log.countFailures('PAY', '2025-03-10T00:00:00.000Z', '2025-03-11T00:00:00.000Z');

    expect(failures).toEqual([{ workItemKey: 'PAY-1' }, { workItemKey: 'PAY-2' }]);
    expect(JSON.stringify(failures)).not.toContain('acct-9');
  });

  it('counts across the days of a multi-day range, and orders oldest first', async () => {
    await log.append(entry({ id: 'late', workItemKey: 'PAY-3', createdAt: '2025-03-12T08:00:00.000Z' }));
    await log.append(entry({ id: 'early', workItemKey: 'PAY-1', createdAt: '2025-03-10T08:00:00.000Z' }));
    await log.append(entry({ id: 'mid', workItemKey: 'PAY-2', createdAt: '2025-03-11T08:00:00.000Z' }));

    const failures = await log.countFailures('PAY', '2025-03-10T00:00:00.000Z', '2025-03-13T00:00:00.000Z');

    expect(failures.map((failure) => failure.workItemKey)).toEqual(['PAY-1', 'PAY-2', 'PAY-3']);
  });

  it('skips stored values that are not FAIL entries instead of counting or throwing', async () => {
    await log.append(entry({ id: 'ok' }));
    kvs.seed('gate:PAY:20250310:junk', 'not an envelope');
    kvs.seed('gate:PAY:20250310:nokey', { payload: { outcome: 'FAIL', createdAt: '2025-03-10T10:00:00.000Z' } });

    const failures = await log.countFailures('PAY', '2025-03-10T00:00:00.000Z', '2025-03-11T00:00:00.000Z');

    expect(failures).toEqual([{ workItemKey: 'PAY-1' }]);
  });

  it('lets a store failure reach the caller on append and on count, for the service and dashboard to handle', async () => {
    kvs.failOnce('put');
    kvs.failOnce('set');
    await expect(log.append(entry())).rejects.toBeDefined();
    expect(kvs.keys().filter((key) => key.startsWith('gate:'))).toHaveLength(0);

    kvs.failOnce('scan');
    await expect(
      log.countFailures('PAY', '2025-03-10T00:00:00.000Z', '2025-03-11T00:00:00.000Z'),
    ).rejects.toBeDefined();
  });

  it('refuses a project key that is not a key segment when counting', async () => {
    await expect(log.countFailures('PAY:X', '2025-03-10T00:00:00.000Z', '2025-03-11T00:00:00.000Z')).rejects.toMatchObject({
      fault: 'INVALID_KEY',
    });
  });
});
