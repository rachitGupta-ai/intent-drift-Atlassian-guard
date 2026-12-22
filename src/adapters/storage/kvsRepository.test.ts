/**
 * Tests for the shared KVS persistence machinery (Req 22.3, 22.4, 22.5).
 *
 * Four things here carry the weight of every repository built on them, and each is tested as a
 * mechanism rather than through one example:
 *
 * - **Key construction refuses what it cannot prove.** A segment carrying the `:` separator could
 *   address another namespace, so `kvsKey` throws instead of sanitizing — a sanitizing key builder
 *   would silently map two work items onto one key.
 * - **The envelope's expiry is authoritative.** The fake records the native TTL and deliberately
 *   does *not* evict, which is the only way to catch a reader that trusts key presence over
 *   `expiresAtMs`.
 * - **A time window is a key range.** The padded-epoch segment exists so that lexicographic key
 *   order is chronological order; the property test states exactly that, because every windowed
 *   audit query depends on it.
 * - **Malformed storage is reported, not guessed at** — except inside a scan, where one damaged
 *   pointer must not make a whole project's history unreadable.
 *
 * `vi.mock('@forge/kvs')` covers the thin SDK seam: TTL units, the `FAIL_IF_EXISTS` key policy,
 * and the conflict classification. No KVS is contacted.
 */

import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

import { createInMemoryKvs } from './inMemoryKvs';
import {
  DOCUMENT_SCHEMA,
  EPOCH_SEGMENT_DIGITS,
  KVS_KEY_MAX_LENGTH,
  KvsRepositoryError,
  createForgeRepositoryKvsClient,
  deleteDocument,
  epochSegment,
  instantSegment,
  isKeySegment,
  isKvsKey,
  kvsKey,
  kvsPrefix,
  nowMsOf,
  pointerId,
  readDocument,
  scanDocuments,
  scanWindow,
  systemInstant,
  writeDocument,
  type ForgeKvsRepositoryApi,
  type StoredDocument,
} from './kvsRepository';

const forgeKvs = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  delete: vi.fn(),
  query: vi.fn(),
}));
vi.mock('@forge/kvs', () => ({ kvs: forgeKvs, default: forgeKvs }));

const ENTITY = 'Test_Entity';
const INSTANT = '2025-03-10T12:00:00.000Z';
const INSTANT_MS = Date.parse(INSTANT);

/* -------------------------------------------------------------------------- */
/* Keys                                                                       */
/* -------------------------------------------------------------------------- */

describe('key construction', () => {
  it('joins a namespace and segments with the separator', () => {
    expect(kvsKey('contract', ['PAY-137', '3'])).toBe('contract:PAY-137:3');
    expect(kvsPrefix('contract', ['PAY-137'])).toBe('contract:PAY-137:');
  });

  it('refuses a segment carrying the separator, so a crafted id cannot forge a key', () => {
    // `PAY-1:latest` would otherwise collide with the latest-version pointer.
    expect(() => kvsKey('contract', ['PAY-1:latest'])).toThrow(KvsRepositoryError);
    try {
      kvsKey('contract', ['PAY-1:latest']);
    } catch (error) {
      expect(error).toBeInstanceOf(KvsRepositoryError);
      expect((error as KvsRepositoryError).fault).toBe('INVALID_KEY');
    }
  });

  it.each([
    ['empty', ''],
    ['whitespace', '  '],
    ['a slash', 'src/payment'],
    ['a shard separator', 'PAY-1#2'],
    ['over-long', 'x'.repeat(200)],
  ])('refuses %s as a key segment', (_label, segment) => {
    expect(isKeySegment(segment)).toBe(false);
    expect(() => kvsKey('contract', [segment])).toThrow(KvsRepositoryError);
  });

  it('refuses a key that exceeds the platform length ceiling', () => {
    const segments = Array.from({ length: 8 }, () => 'x'.repeat(100));
    expect(isKvsKey(segments.join(':'))).toBe(false);
    expect(() => kvsKey('contract', segments)).toThrow(KvsRepositoryError);
  });

  it('accepts no file path or glob as a key, because `/` is outside the KVS charset', () => {
    expect(isKvsKey('src/payment/**')).toBe(false);
  });
});

describe('epochSegment', () => {
  it('orders keys chronologically when compared lexicographically', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10 ** 13 }),
        fc.integer({ min: 1, max: 10 ** 13 }),
        (left, right) => {
          const ordered = epochSegment(left) < epochSegment(right);
          if (left === right) return epochSegment(left) === epochSegment(right);
          return ordered === left < right;
        },
      ),
      { numRuns: 200 },
    );
  });

  it('pads to a fixed width so comparison never depends on digit count', () => {
    expect(epochSegment(1).length).toBe(EPOCH_SEGMENT_DIGITS);
    expect(epochSegment(INSTANT_MS).length).toBe(EPOCH_SEGMENT_DIGITS);
  });

  it('sorts an unreadable instant first rather than dropping it from the index', () => {
    // A record whose clock was wrong is still queryable; an audit trail may not lose it.
    expect(instantSegment('not an instant')).toBe('0'.repeat(EPOCH_SEGMENT_DIGITS));
    expect(instantSegment(undefined)).toBe('0'.repeat(EPOCH_SEGMENT_DIGITS));
    expect(instantSegment(INSTANT)).toBe(epochSegment(INSTANT_MS));
  });
});

describe('pointerId', () => {
  it('reads a usable id and rejects anything that is not one', () => {
    expect(pointerId({ id: 'abc-1' })).toBe('abc-1');
    expect(pointerId({ id: 'a:b' })).toBeNull();
    expect(pointerId({})).toBeNull();
    expect(pointerId(null)).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* The envelope                                                               */
/* -------------------------------------------------------------------------- */

describe('document envelope', () => {
  it('round-trips a payload with its write instant', async () => {
    const kvs = createInMemoryKvs();
    await writeDocument(kvs.client, ENTITY, 'test:1', { value: 7 }, { storedAt: INSTANT });

    const read = await readDocument<{ value: number }>(kvs.client, ENTITY, 'test:1');
    expect(read).toEqual({ found: true, expired: false, payload: { value: 7 }, storedAt: INSTANT });

    const raw = kvs.raw<StoredDocument<unknown>>('test:1');
    expect(raw?.schema).toBe(DOCUMENT_SCHEMA);
  });

  it('reports a key that was never written as absent, not as expired', async () => {
    const kvs = createInMemoryKvs();
    expect(await readDocument(kvs.client, ENTITY, 'test:absent')).toEqual({
      found: false,
      expired: false,
      payload: null,
      storedAt: null,
    });
  });

  it('treats the envelope expiry as authoritative even while the key is still present', async () => {
    const kvs = createInMemoryKvs();
    await writeDocument(kvs.client, ENTITY, 'test:ttl', { value: 1 }, {
      storedAt: INSTANT,
      ttlMs: 60_000,
    });

    // The fake records the native TTL and never evicts, so this is purely the envelope's doing.
    expect(kvs.keys()).toContain('test:ttl');

    const live = await readDocument(kvs.client, ENTITY, 'test:ttl', INSTANT_MS + 59_999);
    expect(live.payload).toEqual({ value: 1 });

    const dead = await readDocument(kvs.client, ENTITY, 'test:ttl', INSTANT_MS + 60_000);
    // Found but unusable: a caller that wants to tell "never written" from "timed out" can.
    expect(dead).toMatchObject({ found: true, expired: true, payload: null });
  });

  it('stores no expiry for a document written without a TTL', async () => {
    const kvs = createInMemoryKvs();
    await writeDocument(kvs.client, ENTITY, 'test:forever', { value: 1 }, { storedAt: INSTANT });

    expect(kvs.raw<StoredDocument<unknown>>('test:forever')?.expiresAtMs).toBeNull();
    const read = await readDocument(kvs.client, ENTITY, 'test:forever', INSTANT_MS + 10 ** 12);
    expect(read.expired).toBe(false);
  });

  it('stores no expiry when the write instant cannot be read, rather than one in 1970', async () => {
    const kvs = createInMemoryKvs();
    await writeDocument(kvs.client, ENTITY, 'test:bad', { value: 1 }, {
      storedAt: 'not an instant',
      ttlMs: 60_000,
    });

    // An expiry derived from epoch 0 would make the document unreachable the moment it was written.
    expect(kvs.raw<StoredDocument<unknown>>('test:bad')?.expiresAtMs).toBeNull();
  });

  it('reports a stored value that is not an envelope rather than reading it as absent', async () => {
    const kvs = createInMemoryKvs();
    kvs.seed('test:raw', { value: 1 });

    await expect(readDocument(kvs.client, ENTITY, 'test:raw')).rejects.toMatchObject({
      name: 'KvsRepositoryError',
      fault: 'MALFORMED',
    });
  });

  it('refuses to overwrite under failIfExists and reports EXISTS rather than throwing', async () => {
    const kvs = createInMemoryKvs();
    const first = await writeDocument(kvs.client, ENTITY, 'test:once', { value: 1 }, {
      storedAt: INSTANT,
      failIfExists: true,
    });
    const second = await writeDocument(kvs.client, ENTITY, 'test:once', { value: 2 }, {
      storedAt: INSTANT,
      failIfExists: true,
    });

    expect(first).toBe('WRITTEN');
    expect(second).toBe('EXISTS');
    const read = await readDocument<{ value: number }>(kvs.client, ENTITY, 'test:once');
    expect(read.payload).toEqual({ value: 1 });
  });

  it('wraps a storage failure as a STORAGE fault naming the entity and operation only', async () => {
    const kvs = createInMemoryKvs();
    kvs.failOnce('get', new Error('kvs down'));

    await expect(readDocument(kvs.client, ENTITY, 'test:1')).rejects.toMatchObject({
      fault: 'STORAGE',
      entity: ENTITY,
      operation: 'read',
    });

    kvs.failOnce('put');
    await expect(
      writeDocument(kvs.client, ENTITY, 'test:1', { value: 1 }, { storedAt: INSTANT }),
    ).rejects.toMatchObject({ fault: 'STORAGE', operation: 'write' });

    kvs.failOnce('delete');
    await expect(deleteDocument(kvs.client, ENTITY, 'test:1')).rejects.toMatchObject({
      fault: 'STORAGE',
      operation: 'delete',
    });
  });

  it('keeps keys and values out of the error message and sanitizes the detail', () => {
    const error = new KvsRepositoryError(ENTITY, 'write', 'CONFLICT', 'already stored', {
      token: 'ghp_abcdefghij1234567890',
    });

    expect(error.message).toBe('Test_Entity write failed (CONFLICT): already stored');
    expect(JSON.stringify(error.detail)).not.toContain('ghp_abcdefghij1234567890');
  });
});

/* -------------------------------------------------------------------------- */
/* Scanning                                                                   */
/* -------------------------------------------------------------------------- */

describe('scanning', () => {
  const seedIndex = async (kvs: ReturnType<typeof createInMemoryKvs>, instants: string[]) => {
    for (const [index, instant] of instants.entries()) {
      await writeDocument(
        kvs.client,
        ENTITY,
        kvsKey('idx', [instantSegment(instant), `r${index}`]),
        { id: `r${index}` },
        { storedAt: instant },
      );
    }
  };

  it('returns every live document under a prefix in ascending key order', async () => {
    const kvs = createInMemoryKvs({ pageSize: 2 });
    await seedIndex(kvs, [
      '2025-03-03T00:00:00.000Z',
      '2025-03-01T00:00:00.000Z',
      '2025-03-02T00:00:00.000Z',
    ]);

    const found = await scanDocuments<{ id: string }>(kvs.client, ENTITY, kvsPrefix('idx'));
    // Key order is chronological order, whatever order the entries were written in.
    expect(found.map((entry) => entry.payload?.id)).toEqual(['r1', 'r2', 'r0']);
  });

  it('walks every page of a paginated scan', async () => {
    const kvs = createInMemoryKvs({ pageSize: 2 });
    const instants = Array.from({ length: 7 }, (_, index) =>
      new Date(INSTANT_MS + index * 1000).toISOString(),
    );
    await seedIndex(kvs, instants);

    const found = await scanDocuments(kvs.client, ENTITY, kvsPrefix('idx'));
    expect(found).toHaveLength(7);
    expect(kvs.log.filter((entry) => entry.op === 'scan')).toHaveLength(4);
  });

  it('stops at the page bound rather than walking an unbounded key space', async () => {
    const kvs = createInMemoryKvs({ pageSize: 2 });
    const instants = Array.from({ length: 10 }, (_, index) =>
      new Date(INSTANT_MS + index * 1000).toISOString(),
    );
    await seedIndex(kvs, instants);

    const found = await scanDocuments(kvs.client, ENTITY, kvsPrefix('idx'), { maxPages: 2 });
    expect(found).toHaveLength(4);
  });

  it('skips a malformed entry instead of failing the whole scan', async () => {
    const kvs = createInMemoryKvs();
    await seedIndex(kvs, [INSTANT]);
    kvs.seed(kvsKey('idx', ['000000000000001', 'damaged']), 'not a document');

    // One damaged pointer must not make the rest of a project's history unreadable.
    const found = await scanDocuments<{ id: string }>(kvs.client, ENTITY, kvsPrefix('idx'));
    expect(found.map((entry) => entry.payload?.id)).toEqual(['r0']);
  });

  it('reports expired entries with a null payload so an index sweep can clean them up', async () => {
    const kvs = createInMemoryKvs();
    await writeDocument(kvs.client, ENTITY, kvsKey('idx', ['1']), { id: 'r0' }, {
      storedAt: INSTANT,
      ttlMs: 1000,
    });

    const found = await scanDocuments<{ id: string }>(kvs.client, ENTITY, kvsPrefix('idx'), {
      nowMs: INSTANT_MS + 5000,
    });
    expect(found).toEqual([
      { key: 'idx:1', payload: null, expired: true },
    ]);
  });

  it('applies an instant window to the key, inclusive of from and exclusive of to', async () => {
    const kvs = createInMemoryKvs();
    const instants = [
      '2025-03-01T00:00:00.000Z',
      '2025-03-02T00:00:00.000Z',
      '2025-03-03T00:00:00.000Z',
    ];
    await seedIndex(kvs, instants);

    const found = await scanWindow<{ id: string }>(kvs.client, ENTITY, kvsPrefix('idx'), {
      fromInstant: instants[1],
      toInstant: instants[2],
    });
    expect(found.map((entry) => entry.payload?.id)).toEqual(['r1']);
  });

  it('ignores an unreadable window bound rather than narrowing a query to nothing', async () => {
    const kvs = createInMemoryKvs();
    await seedIndex(kvs, [INSTANT]);

    // Silently returning no records is the one answer an audit trail must never fake.
    const found = await scanWindow(kvs.client, ENTITY, kvsPrefix('idx'), {
      fromInstant: 'nonsense',
      toInstant: '',
    });
    expect(found).toHaveLength(1);
  });

  it('honours a limit after ordering, not before', async () => {
    const kvs = createInMemoryKvs({ pageSize: 2 });
    await seedIndex(kvs, [
      '2025-03-03T00:00:00.000Z',
      '2025-03-01T00:00:00.000Z',
      '2025-03-02T00:00:00.000Z',
    ]);

    const found = await scanDocuments<{ id: string }>(kvs.client, ENTITY, kvsPrefix('idx'), {
      limit: 2,
    });
    expect(found.map((entry) => entry.payload?.id)).toEqual(['r1', 'r2']);
  });

  it('wraps a scan failure as a STORAGE fault', async () => {
    const kvs = createInMemoryKvs();
    kvs.failOnce('scan');
    await expect(scanDocuments(kvs.client, ENTITY, kvsPrefix('idx'))).rejects.toMatchObject({
      fault: 'STORAGE',
      operation: 'scan',
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Clock helpers                                                              */
/* -------------------------------------------------------------------------- */

describe('clock', () => {
  it('prefers the caller instant and falls back to the injected clock', () => {
    const clock = () => INSTANT;
    expect(nowMsOf('2025-01-01T00:00:00.000Z', clock)).toBe(Date.parse('2025-01-01T00:00:00.000Z'));
    expect(nowMsOf(undefined, clock)).toBe(INSTANT_MS);
    expect(nowMsOf('nonsense', clock)).toBeNull();
  });

  it('reads the wall clock only in the adapter layer', () => {
    expect(Date.parse(systemInstant())).toBeGreaterThan(0);
  });
});

/* -------------------------------------------------------------------------- */
/* The @forge/kvs seam                                                        */
/* -------------------------------------------------------------------------- */

describe('createForgeRepositoryKvsClient', () => {
  /**
   * A stand-in for the SDK client. Overrides are deliberately untyped: the SDK's `get` and
   * `query` are generic in the stored value, and a `vi.fn` returning one concrete shape cannot
   * satisfy a signature that promises every shape.
   */
  const api = (overrides: Record<string, unknown> = {}): ForgeKvsRepositoryApi =>
    ({
      get: vi.fn(async () => undefined),
      set: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
      query: vi.fn(),
      ...overrides,
    }) as unknown as ForgeKvsRepositoryApi;

  it('converts a millisecond TTL to the platform\'s whole seconds, rounding up', async () => {
    const set = vi.fn(async () => undefined);
    const client = createForgeRepositoryKvsClient(api({ set }));

    await client.put('k', { a: 1 }, { ttlMs: 1500 });
    expect(set).toHaveBeenCalledWith('k', { a: 1 }, { ttl: { value: 2, unit: 'SECONDS' } });

    // Sub-second still gets a second: the platform has no finer unit.
    await client.put('k', { a: 1 }, { ttlMs: 10 });
    expect(set).toHaveBeenLastCalledWith('k', { a: 1 }, { ttl: { value: 1, unit: 'SECONDS' } });
  });

  it('passes no TTL when none is asked for', async () => {
    const set = vi.fn(async () => undefined);
    const client = createForgeRepositoryKvsClient(api({ set }));

    await client.put('k', { a: 1 });
    expect(set).toHaveBeenCalledWith('k', { a: 1 }, {});
  });

  it('asks the SDK for a real conditional write, not a read-then-write', async () => {
    const set = vi.fn(async () => undefined);
    const client = createForgeRepositoryKvsClient(api({ set }));

    const outcome = await client.put('k', { a: 1 }, { failIfExists: true });
    expect(outcome).toBe('WRITTEN');
    expect(set).toHaveBeenCalledWith('k', { a: 1 }, { keyPolicy: 'FAIL_IF_EXISTS' });
  });

  it.each([
    ['a 409 response', { responseDetails: { status: 409 } }],
    ['an ALREADY_EXISTS code', { code: 'ALREADY_EXISTS' }],
    ['a key-policy message', { message: 'KEY_POLICY condition not met' }],
  ])('reports %s as EXISTS rather than a failure', async (_label, thrown) => {
    const set = vi.fn(async () => {
      throw thrown;
    });
    const client = createForgeRepositoryKvsClient(api({ set }));

    expect(await client.put('k', { a: 1 }, { failIfExists: true })).toBe('EXISTS');
  });

  it('does not read NOT_EXISTS as a conflict: it is the condition\'s opposite', async () => {
    const set = vi.fn(async () => {
      throw { code: 'KEY_DOES_NOT_EXIST' };
    });
    const client = createForgeRepositoryKvsClient(api({ set }));

    await expect(client.put('k', { a: 1 }, { failIfExists: true })).rejects.toBeDefined();
  });

  it('rethrows a failure on an unconditional write', async () => {
    const set = vi.fn(async () => {
      throw { responseDetails: { status: 409 } };
    });
    const client = createForgeRepositoryKvsClient(api({ set }));

    await expect(client.put('k', { a: 1 })).rejects.toBeDefined();
  });

  it('delegates get and delete to the SDK', async () => {
    const get = vi.fn(async () => ({ a: 1 }));
    const remove = vi.fn(async () => undefined);
    const client = createForgeRepositoryKvsClient(api({ get, delete: remove }));

    expect(await client.get('k')).toEqual({ a: 1 });
    await client.delete('k');
    expect(remove).toHaveBeenCalledWith('k');
  });

  it('translates a prefix scan through the SDK query builder', async () => {
    const getMany = vi.fn(async () => ({ results: [{ key: 'a', value: 1 }] }));
    const builder = {
      where: vi.fn(() => builder),
      cursor: vi.fn(() => builder),
      limit: vi.fn(() => builder),
      getMany,
    };
    const client = createForgeRepositoryKvsClient(api({ query: vi.fn(() => builder) }));

    await client.scan('idx:', 'cursor-1');
    expect(builder.where).toHaveBeenCalledWith('key', {
      condition: 'BEGINS_WITH',
      values: ['idx:'],
    });
    expect(builder.cursor).toHaveBeenCalledWith('cursor-1');
  });

  it('keeps every repository key inside the platform charset and length ceiling', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9._-]{1,30}$/),
        fc.stringMatching(/^[A-Za-z0-9._-]{1,30}$/),
        (namespace, segment) => {
          const key = kvsKey(namespace, [segment]);
          return isKvsKey(key) && key.length <= KVS_KEY_MAX_LENGTH;
        },
      ),
      { numRuns: 100 },
    );
  });
});

/* -------------------------------------------------------------------------- */
/* The in-memory store                                                        */
/* -------------------------------------------------------------------------- */

describe('createInMemoryKvs', () => {
  it('records the native TTL without acting on it', async () => {
    const kvs = createInMemoryKvs();
    await kvs.client.put('k', { a: 1 }, { ttlMs: 1 });

    await new Promise((resolve) => setTimeout(resolve, 5));
    // Eviction is eventual on the platform; a fake that deleted here would hide a reader that
    // trusts key presence over the envelope's own expiry.
    expect(await kvs.client.get('k')).toEqual({ a: 1 });
  });

  it('honours FAIL_IF_EXISTS', async () => {
    const kvs = createInMemoryKvs();
    expect(await kvs.client.put('k', 1, { failIfExists: true })).toBe('WRITTEN');
    expect(await kvs.client.put('k', 2, { failIfExists: true })).toBe('EXISTS');
    expect(await kvs.client.get('k')).toBe(1);
  });

  it('deep-copies values so a caller cannot mutate stored state through a reference', async () => {
    const kvs = createInMemoryKvs();
    const value = { nested: { count: 1 } };
    await kvs.client.set('k', value);
    value.nested.count = 99;

    expect(await kvs.client.get<typeof value>('k')).toEqual({ nested: { count: 1 } });
  });

  it('fails a queued operation once and then recovers', async () => {
    const kvs = createInMemoryKvs();
    kvs.failOnce('get', new Error('boom'));

    await expect(kvs.client.get('k')).rejects.toThrow('boom');
    expect(await kvs.client.get('k')).toBeUndefined();
  });

  it('logs every operation in order', async () => {
    const kvs = createInMemoryKvs();
    await kvs.client.set('k', 1);
    await kvs.client.get('k');
    await kvs.client.delete('k');

    expect(kvs.log).toEqual([
      { op: 'set', key: 'k' },
      { op: 'get', key: 'k' },
      { op: 'delete', key: 'k' },
    ]);
    expect(kvs.size()).toBe(0);
  });
});
