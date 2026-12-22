/**
 * The `writeback` queue binding: the app's one use of `@forge/events` (Req 13.5, 22.6).
 *
 * `WriteBackService` hands a record id to a queue and returns. That hand-off is a platform
 * boundary — a `@forge/events` `Queue` with a key that has to match the consumer module declared
 * in `manifest.yml` — and platform boundaries live here rather than in `src/services/`, which
 * orchestrates the core and these adapters and imports no `@forge/*` package itself.
 *
 * The seam used to be bound lazily *inside* the service: `deps.queue` was optional and a `Queue`
 * was constructed on first use when nothing had been injected. It worked, and no test ever
 * reached it, which is the problem — a default that only runs in production is a code path with no
 * cover, and it put a `@forge/events` value import in a layer whose whole claim is that it has
 * none. The dependency is now required and this module is what satisfies it, so the binding is
 * chosen once, at the composition root, where every other platform client is chosen.
 *
 * ## The port lives here, with the thing that implements it
 *
 * {@link WriteBackQueue} and the two shapes it carries are declared in this module and
 * re-exported by `writeBackService` for the callers that already import them from there. They
 * describe a `@forge/events` push narrowed to what the app sends: a body and an optional delay.
 * Narrowing is deliberate — the service must not be able to reach the SDK's wider surface — and
 * it is what lets a test bind a recording fake in three lines.
 *
 * ## Why the event is tiny
 *
 * Only the record id, the work item key for log context, and the attempt number travel. A queue
 * payload is size-capped, and the record in app storage is the copy Req 13.5 treats as
 * authoritative: a payload-carried record could be stale by the time it is delivered, and a stale
 * record written back to Jira is a wrong comment rather than a late one.
 */

import { Queue } from '@forge/events';

/** The `writeback` queue declared by the `idg-writeback-consumer` consumer module (Req 22.6). */
export const WRITEBACK_QUEUE_KEY = 'writeback';

/**
 * The queue event. Deliberately tiny: an id, the work item it belongs to for log context, and the
 * attempt number. The record itself is read back from app storage, which is the only copy
 * Req 13.5 calls authoritative.
 */
export interface WriteBackEvent extends Record<string, unknown> {
  readonly recordId: string;
  readonly workItemKey?: string;
  /** 1 for the first delivery; incremented on each re-enqueue (Req 13.5). */
  readonly attempt: number;
}

/** What one push looks like; a subset of `@forge/events` `PushEvent`. */
export interface WriteBackPush {
  readonly body: WriteBackEvent;
  readonly delayInSeconds?: number;
}

/**
 * The queue seam. Production binds {@link createForgeWriteBackQueue}; tests bind a recording fake.
 *
 * `push` may reject: the service treats a failed push as a record left `WRITE_BACK_PENDING` for
 * the sweep to pick up, never as an error on the decision path (Req 22.6).
 */
export interface WriteBackQueue {
  push(event: WriteBackPush): Promise<unknown>;
}

/** The slice of the `@forge/events` `Queue` this adapter uses. */
export interface ForgeQueueApi {
  push(event: WriteBackPush): Promise<unknown>;
}

export interface ForgeWriteBackQueueOptions {
  /** Queue key. Defaults to {@link WRITEBACK_QUEUE_KEY}; must match the manifest. */
  readonly key?: string;
  /**
   * The queue to push onto. Defaults to a `@forge/events` `Queue` for `key`, constructed on first
   * push so that importing this module outside a Forge runtime costs nothing.
   */
  readonly queue?: ForgeQueueApi;
}

/**
 * The `@forge/events`-backed {@link WriteBackQueue}.
 *
 * The `Queue` is constructed on the first push rather than at build time. `createWriteBackService`
 * is wired at the composition root for every invocation, including the ones that never enqueue
 * anything, and a `Queue` is a handle to a platform resource; building it only when something is
 * actually pushed keeps a cold panel load from paying for a queue it will not use.
 *
 * Nothing is caught here. A rejected push is the service's to interpret — it has the record, the
 * attempt count, and the retry schedule — and swallowing it in the adapter would turn a lost
 * retry into a silent success.
 */
export const createForgeWriteBackQueue = (
  options: ForgeWriteBackQueueOptions = {},
): WriteBackQueue => {
  const key = options.key ?? WRITEBACK_QUEUE_KEY;
  let bound: ForgeQueueApi | null = options.queue ?? null;

  return {
    push: async (event) => {
      bound ??= new Queue<WriteBackEvent>({ key });

      return bound.push(event);
    },
  };
};
