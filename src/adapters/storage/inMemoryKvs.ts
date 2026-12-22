/**
 * A process-local {@link RepositoryKvsClient}: the store the repositories run against when there
 * is no Forge platform underneath them.
 *
 * It exists for three callers, and the reason it lives beside the repositories rather than in a
 * test folder is that two of them are not tests:
 *
 * - The **evaluation harness** (task 19) replays a fixture corpus through the real repositories
 *   and the real decision path, and must do so without a Forge installation.
 * - The **seed script** (task 20) builds its demo data through the same repositories, so that what
 *   the demo shows is what the app actually persists.
 * - **Tests**, which want the repositories' real logic exercised against a store that can be
 *   inspected and told to fail.
 *
 * It mirrors the platform's semantics where they matter and nowhere else:
 *
 * - `FAIL_IF_EXISTS` is honoured, so an append-only repository's conditional write is really
 *   conditional here too.
 * - The native TTL is recorded as an expiry instant and **not** acted upon. KVS eviction is
 *   eventual, so a store that deleted on expiry would be *kinder* than the platform and would hide
 *   the one bug that matters: a repository trusting key presence instead of the envelope's own
 *   `expiresAtMs`. Leaving the key in place is what makes that bug visible.
 * - `scan` paginates, with a page size a caller can shrink to force the multi-page path.
 *
 * Values are deep-copied in and out through JSON, which is both what the platform does across the
 * wire and a guard against a test mutating a stored document by holding a reference to it.
 *
 * Not safe for concurrent use across processes, and not trying to be: the sharded counter store
 * is where compare-and-set matters, and it has its own.
 */

import type { KvsPage, KvsPutOptions, KvsPutOutcome, RepositoryKvsClient } from './kvsRepository';

/** One stored entry: the value, and the TTL the caller asked for (recorded, never enforced). */
interface Entry {
  value: string;
  /** Epoch ms the platform would evict at, or null when no TTL was given. Informational. */
  ttlExpiresAtMs: number | null;
  /** Monotonic write sequence, so a test can assert what was written and in what order. */
  seq: number;
}

/** Every operation the fake saw, in order. */
export interface KvsOperationLog {
  readonly op: 'get' | 'set' | 'put' | 'scan' | 'delete';
  readonly key: string;
}

/** The in-memory store, plus the handles tests and harnesses need. */
export interface InMemoryKvs {
  readonly client: RepositoryKvsClient;
  /** Every operation issued, in order. */
  readonly log: KvsOperationLog[];
  /** Keys currently present, in ascending key order. */
  keys(): string[];
  /** The raw stored value under `key`, deep-copied, or undefined. */
  raw<T>(key: string): T | undefined;
  /** How many entries are held. */
  size(): number;
  /** Replace or insert a value directly, bypassing the repositories (for malformed-data tests). */
  seed(key: string, value: unknown): void;
  /** Remove everything. */
  clear(): void;
  /** Make the next execution of `op` reject once. */
  failOnce(op: KvsOperationLog['op'], error?: Error): void;
}

export interface InMemoryKvsOptions {
  /** Entries per `scan` page; small values force the paginated path. Defaults to 100. */
  readonly pageSize?: number;
}

/** JSON round-trip, so stored values share no references with the caller's. */
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Build a process-local KVS. */
export const createInMemoryKvs = (options: InMemoryKvsOptions = {}): InMemoryKvs => {
  const pageSize = Math.max(1, Math.trunc(options.pageSize ?? 100));
  const store = new Map<string, Entry>();
  const log: KvsOperationLog[] = [];
  const pending = new Map<KvsOperationLog['op'], Error[]>();
  let sequence = 0;

  /** Throws the queued failure for `op`, if a test queued one. */
  const maybeFail = (op: KvsOperationLog['op']): void => {
    const queue = pending.get(op);
    const next = queue?.shift();
    if (next) throw next;
  };

  const write = (key: string, value: unknown, ttlMs: number | undefined): void => {
    sequence += 1;
    store.set(key, {
      value: JSON.stringify(value),
      ttlExpiresAtMs:
        typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0 ? Date.now() + ttlMs : null,
      seq: sequence,
    });
  };

  const client: RepositoryKvsClient = {
    get: async <T>(key: string): Promise<T | undefined> => {
      log.push({ op: 'get', key });
      maybeFail('get');
      const entry = store.get(key);
      return entry === undefined ? undefined : (JSON.parse(entry.value) as T);
    },

    set: async <T>(key: string, value: T): Promise<void> => {
      log.push({ op: 'set', key });
      maybeFail('set');
      write(key, value, undefined);
    },

    put: async <T>(
      key: string,
      value: T,
      putOptions: KvsPutOptions = {},
    ): Promise<KvsPutOutcome> => {
      log.push({ op: 'put', key });
      maybeFail('put');
      if (putOptions.failIfExists === true && store.has(key)) return 'EXISTS';
      write(key, value, putOptions.ttlMs);
      return 'WRITTEN';
    },

    delete: async (key: string): Promise<void> => {
      log.push({ op: 'delete', key });
      maybeFail('delete');
      store.delete(key);
    },

    scan: async <T>(prefix: string, cursor?: string): Promise<KvsPage<T>> => {
      log.push({ op: 'scan', key: prefix });
      maybeFail('scan');

      const matching = [...store.keys()].filter((key) => key.startsWith(prefix)).sort();
      const start = cursor === undefined ? 0 : Number.parseInt(cursor, 10) || 0;
      const page = matching.slice(start, start + pageSize);
      const next = start + pageSize;

      return {
        results: page.map((key) => ({
          key,
          value: JSON.parse((store.get(key) as Entry).value) as T,
        })),
        ...(next < matching.length ? { nextCursor: String(next) } : {}),
      };
    },
  };

  return {
    client,
    log,
    keys: () => [...store.keys()].sort(),
    raw: <T>(key: string): T | undefined => {
      const entry = store.get(key);
      return entry === undefined ? undefined : (JSON.parse(entry.value) as T);
    },
    size: () => store.size,
    seed: (key, value) => write(key, copy(value), undefined),
    clear: () => {
      store.clear();
      log.length = 0;
      pending.clear();
    },
    failOnce: (op, error = new Error(`KVS ${op} unavailable`)) => {
      pending.set(op, [...(pending.get(op) ?? []), error]);
    },
  };
};
