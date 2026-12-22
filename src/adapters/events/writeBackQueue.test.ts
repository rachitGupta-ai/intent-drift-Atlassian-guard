/**
 * Tests for the `writeback` queue binding (Req 13.5, 22.6).
 *
 * This is a three-line adapter, so there are only three things worth asserting, and all three are
 * about the seam rather than about behaviour: that the queue is built with the key the manifest's
 * consumer module declares, that a push is forwarded unchanged — body and optional delay, nothing
 * added and nothing dropped — and that a platform failure comes back to the caller rather than
 * being swallowed here, because `WriteBackService` is what decides a failed push means "leave the
 * record pending" (Req 13.5).
 *
 * `@forge/events` is mocked, so nothing here reaches a platform runtime.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const forgeEvents = vi.hoisted(() => {
  const constructed: { key: string }[] = [];
  const pushes: unknown[] = [];
  const push = vi.fn(async (event: unknown) => {
    pushes.push(event);

    return { jobId: 'job-1' };
  });

  class Queue {
    constructor(params: { key: string }) {
      constructed.push(params);
    }

    push = push;
  }

  return { Queue, constructed, pushes, push };
});

vi.mock('@forge/events', () => ({ Queue: forgeEvents.Queue }));

import {
  WRITEBACK_QUEUE_KEY,
  createForgeWriteBackQueue,
  type ForgeQueueApi,
  type WriteBackPush,
} from './writeBackQueue';

const event = (over: Partial<WriteBackPush> = {}): WriteBackPush => ({
  body: { recordId: 'dr-1', workItemKey: 'IDG-42', attempt: 1 },
  ...over,
});

beforeEach(() => {
  forgeEvents.constructed.length = 0;
  forgeEvents.pushes.length = 0;
  forgeEvents.push.mockClear();
});

describe('createForgeWriteBackQueue (Req 22.6)', () => {
  it('declares the queue key the consumer module is registered under', () => {
    expect(WRITEBACK_QUEUE_KEY).toBe('writeback');
  });

  it('builds the platform queue on the first push, not at construction', async () => {
    const queue = createForgeWriteBackQueue();
    expect(forgeEvents.constructed).toEqual([]);

    await queue.push(event());

    expect(forgeEvents.constructed).toEqual([{ key: WRITEBACK_QUEUE_KEY }]);
  });

  it('builds the queue once however many events are pushed', async () => {
    const queue = createForgeWriteBackQueue();

    await queue.push(event());
    await queue.push(event({ body: { recordId: 'dr-2', attempt: 2 } }));

    expect(forgeEvents.constructed).toHaveLength(1);
    expect(forgeEvents.push).toHaveBeenCalledTimes(2);
  });

  it('forwards the body and the delay exactly as given', async () => {
    const queue = createForgeWriteBackQueue();
    const retry = event({ delayInSeconds: 60 });

    await queue.push(retry);

    expect(forgeEvents.pushes).toEqual([retry]);
  });

  it('pushes onto an injected queue without touching the platform', async () => {
    const seen: WriteBackPush[] = [];
    const injected: ForgeQueueApi = {
      push: async (pushed) => {
        seen.push(pushed);

        return { jobId: 'local' };
      },
    };

    const result = await createForgeWriteBackQueue({ queue: injected }).push(event());

    expect(result).toEqual({ jobId: 'local' });
    expect(seen).toHaveLength(1);
    expect(forgeEvents.constructed).toEqual([]);
  });

  it('honours an overridden key, so a second queue can be bound without editing this module', async () => {
    await createForgeWriteBackQueue({ key: 'writeback.v2' }).push(event());

    expect(forgeEvents.constructed).toEqual([{ key: 'writeback.v2' }]);
  });

  it('lets a failed push reach the caller: the service owns the retry decision (Req 13.5)', async () => {
    const failing: ForgeQueueApi = {
      push: async () => {
        throw new Error('queue unavailable');
      },
    };

    await expect(createForgeWriteBackQueue({ queue: failing }).push(event())).rejects.toThrow(
      'queue unavailable',
    );
  });
});
