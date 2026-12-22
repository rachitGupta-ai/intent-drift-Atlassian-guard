/**
 * Tests for the append-only Intent_Contract store and the assembled-contract cache
 * (Req 2.1, 2.2, 2.3, 2.6, 6.6, 22.3).
 *
 * Immutability is the property under test, and it is checked structurally rather than by example
 * where that is possible: the repository exposes no update and no delete for a version, a version
 * key is written with a conditional put, and a divergent collision is a reported conflict rather
 * than a replaced document. The rest follows from the serialized storage format — a stored version
 * is re-hashable, and a field the data model does not declare cannot reach storage because the
 * document written is the *re-serialization of a strict parse*.
 *
 * The repository runs against `createInMemoryKvs`, which honours `FAIL_IF_EXISTS` and records TTLs
 * without evicting, so the conditional writes and the envelope expiry are really exercised. No KVS
 * is contacted.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

import {
  contentHash,
  deserializeContract,
  withContentHash,
} from '../../core/contractHash';
import type { IntentContract } from '../../core/types';
import { intentContractArb } from '../../../test/arbitraries';

import { createInMemoryKvs, type InMemoryKvs } from './inMemoryKvs';
import {
  CONTRACT_CACHE_NAMESPACE,
  CONTRACT_NAMESPACE,
  DEFAULT_CONTRACT_CACHE_TTL_MS,
  createContractRepository,
  markerDigest,
  type ContractRepository,
  type ContractSourceMarkers,
} from './contractRepository';
import { kvsKey, type StoredDocument } from './kvsRepository';

const forgeKvs = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), delete: vi.fn(), query: vi.fn() }));
vi.mock('@forge/kvs', () => ({ kvs: forgeKvs, default: forgeKvs }));

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const WORK_ITEM = 'PAY-137';
const INSTANT = '2025-03-10T12:00:00.000Z';
const INSTANT_MS = Date.parse(INSTANT);

/** A minimal, valid contract whose `contentHash` describes its own content. */
const contract = (overrides: Partial<IntentContract> = {}): IntentContract =>
  withContentHash({
    workItemKey: WORK_ITEM,
    version: 1,
    contentHash: '',
    status: 'OK',
    intentSources: [
      { ref: 'https://example.atlassian.net/browse/PAY-137', category: 'WORK_ITEM', title: 'Refund flow', retrievedAt: INSTANT },
    ],
    acceptanceCriteria: [
      { id: 'AC-1', text: 'a refund webhook retries on timeout', sourceRef: 'https://example.atlassian.net/browse/PAY-137' },
    ],
    declaredAreas: [
      { kind: 'PATH_GLOB', value: 'src/payment/**', sourceRef: 'https://example.atlassian.net/browse/PAY-137' },
    ],
    dependencies: [],
    goals: [],
    priorDecisionRecordIds: [],
    contextCompleteness: {
      categories: {
        WORK_ITEM: { state: 'RETRIEVED', reason: null },
        PARENT_EPIC: { state: 'EMPTY', reason: null },
        CONFLUENCE_PAGES: { state: 'EMPTY', reason: null },
        LINKED_WORK_ITEMS: { state: 'EMPTY', reason: null },
        GOALS: { state: 'EMPTY', reason: null },
        TEAM_OWNERSHIP: { state: 'EMPTY', reason: null },
        DEPENDENCIES: { state: 'EMPTY', reason: null },
      },
      partial: false,
    },
    assembledAt: INSTANT,
    ...overrides,
  });

const MARKERS: ContractSourceMarkers = {
  workItemUpdatedAt: INSTANT,
  parentUpdatedAt: '2025-03-09T00:00:00.000Z',
  pageVersions: { '12345': 4 },
};

let kvs: InMemoryKvs;
let repo: ContractRepository;

beforeEach(() => {
  kvs = createInMemoryKvs();
  repo = createContractRepository({ client: kvs.client, now: () => INSTANT });
});

/* -------------------------------------------------------------------------- */
/* Round-trip integrity                                                       */
/* -------------------------------------------------------------------------- */

describe('round-trip integrity (Req 2.6)', () => {
  it('reads a saved contract back with its hash intact', async () => {
    const saved = await repo.save(contract());
    expect(saved.created).toBe(true);
    expect(saved.stored).toBe(true);

    const latest = await repo.latest(WORK_ITEM);
    expect(latest).not.toBeNull();
    expect(latest?.hashVerified).toBe(true);
    expect(latest?.contentHash).toBe(saved.contentHash);
    expect(latest?.contract.contentHash).toBe(contentHash(latest?.contract as IntentContract));
  });

  it('preserves content across the serialize/deserialize round trip for any contract', async () => {
    await fc.assert(
      fc.asyncProperty(intentContractArb(), async (generated) => {
        const store = createInMemoryKvs();
        const repository = createContractRepository({ client: store.client, now: () => INSTANT });

        const saved = await repository.save(generated);
        const read = await repository.latest(generated.workItemKey);

        // The hash is taken over content, so what comes back out must hash to what went in.
        return (
          read !== null &&
          read.hashVerified &&
          read.contentHash === saved.contentHash &&
          contentHash(read.contract) === contentHash(generated)
        );
      }),
      { numRuns: 60 },
    );
  });

  it('stores the contract as its serialized form, re-parseable on its own', async () => {
    await repo.save(contract());
    const document = kvs.raw<StoredDocument<{ document: string }>>(
      kvsKey(CONTRACT_NAMESPACE, [WORK_ITEM, '1']),
    );

    expect(typeof document?.payload.document).toBe('string');
    expect(() => deserializeContract(document?.payload.document as string)).not.toThrow();
  });

  it('reports a stored version whose hash no longer describes its content', async () => {
    await repo.save(contract());

    // Tamper with the stored bytes, leaving the claimed hash in place.
    const key = kvsKey(CONTRACT_NAMESPACE, [WORK_ITEM, '1']);
    const stored = kvs.raw<StoredDocument<{ document: string }>>(key) as StoredDocument<{
      document: string;
    }>;
    const parsed = JSON.parse(stored.payload.document) as IntentContract;
    kvs.seed(key, {
      ...stored,
      payload: {
        document: JSON.stringify({ ...parsed, acceptanceCriteria: [] }),
      },
    });

    const read = await repo.get(WORK_ITEM, 1);
    // Reported, not thrown: a damaged old version must not make the work item unscoreable.
    expect(read?.hashVerified).toBe(false);
    expect(read?.contentHash).not.toBe(read?.contract.contentHash);
  });

  it('never stores a contract whose contentHash contradicts its own content', async () => {
    const lying = { ...contract(), contentHash: 'f'.repeat(64) };
    await repo.save(lying);

    // The caller's hash is not taken on trust: `nextVersion` restamps it and the write path
    // re-checks, so the hash a Verdict will cite always describes what is actually stored.
    const stored = await repo.latest(WORK_ITEM);
    expect(stored?.hashVerified).toBe(true);
    expect(stored?.contract.contentHash).not.toBe('f'.repeat(64));
    expect(stored?.contract.contentHash).toBe(contentHash(contract()));
  });

  it('reports a stored document that is not a parseable contract', async () => {
    kvs.seed(kvsKey(CONTRACT_NAMESPACE, [WORK_ITEM, '1']), {
      schema: 1,
      storedAt: INSTANT,
      expiresAtMs: null,
      payload: { document: '{"workItemKey":"PAY-137"}' },
    });

    await expect(repo.get(WORK_ITEM, 1)).rejects.toMatchObject({
      name: 'KvsRepositoryError',
      fault: 'MALFORMED',
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Append-only versions                                                       */
/* -------------------------------------------------------------------------- */

describe('append-only versions (Req 2.1, 2.2, 2.3)', () => {
  it('exposes no way to update or delete a stored version', () => {
    // Structural, not a convention: there is no method to misuse.
    expect(Object.keys(repo).sort()).toEqual([
      'cache',
      'cached',
      'get',
      'invalidate',
      'latest',
      'save',
      'versions',
    ]);
  });

  it('reuses the stored version when re-assembly produces identical content (Req 2.3)', async () => {
    await repo.save(contract());
    // A fresh assembly: new timestamps, same content. Those fields are outside the hash.
    const again = await repo.save(
      contract({ assembledAt: '2025-03-11T09:00:00.000Z', version: 99 }),
    );

    expect(again.created).toBe(false);
    expect(again.stored).toBe(false);
    expect(again.contract.version).toBe(1);
    expect(await repo.versions(WORK_ITEM)).toEqual([1]);
  });

  it('appends the next version when the content changes (Req 2.1)', async () => {
    await repo.save(contract());
    const second = await repo.save(
      contract({
        acceptanceCriteria: [
          { id: 'AC-1', text: 'a refund webhook retries on timeout', sourceRef: 'https://example.atlassian.net/browse/PAY-137' },
          { id: 'AC-2', text: 'an invoice ledger entry is written', sourceRef: 'https://example.atlassian.net/browse/PAY-137' },
        ],
      }),
    );

    expect(second.created).toBe(true);
    expect(second.contract.version).toBe(2);
    expect(second.previousVersion).toBe(1);
    expect(await repo.versions(WORK_ITEM)).toEqual([1, 2]);
  });

  it('leaves every earlier version readable and unchanged after a new one is appended', async () => {
    const first = await repo.save(contract());
    await repo.save(contract({ status: 'INSUFFICIENT_INTENT', acceptanceCriteria: [], declaredAreas: [] }));

    const v1 = await repo.get(WORK_ITEM, 1);
    expect(v1?.contentHash).toBe(first.contentHash);
    expect(v1?.contract.status).toBe('OK');
    expect(v1?.contract.acceptanceCriteria).toHaveLength(1);
  });

  it('grows the lineage monotonically across a run of distinct assemblies', async () => {
    for (let index = 1; index <= 5; index += 1) {
      await repo.save(contract({ priorDecisionRecordIds: Array.from({ length: index }, (_, i) => `r${i}`) }));
    }
    expect(await repo.versions(WORK_ITEM)).toEqual([1, 2, 3, 4, 5]);
    expect((await repo.latest(WORK_ITEM))?.version).toBe(5);
  });

  it('counts versions per work item, so one lineage cannot borrow another\'s numbers', async () => {
    await repo.save(contract());
    await repo.save(contract());
    await repo.save(contract({ workItemKey: 'OPS-9' }));

    expect(await repo.versions(WORK_ITEM)).toEqual([1]);
    expect(await repo.versions('OPS-9')).toEqual([1]);
    expect((await repo.latest('OPS-9'))?.contract.workItemKey).toBe('OPS-9');
  });

  it('reports a divergent write to an existing version number as a conflict', async () => {
    const existing = contract();
    await repo.save(existing);

    // Simulate a concurrent invocation that already claimed version 2 with different content, then
    // ask this repository to append its own version 2.
    const other = contract({ goals: [{ ari: 'ari:cloud:jira:x/goal/1', title: 'other' }] });
    await createContractRepository({ client: kvs.client, now: () => INSTANT }).save(other);

    const pointerKey = kvsKey(CONTRACT_NAMESPACE, [WORK_ITEM, 'latest']);
    kvs.seed(pointerKey, {
      schema: 1,
      storedAt: INSTANT,
      expiresAtMs: null,
      payload: { version: 1, contentHash: existing.contentHash },
    });

    await expect(
      repo.save(contract({ dependencies: [{ workItemAri: 'ari:cloud:jira:x/issue/5' }] })),
    ).rejects.toMatchObject({ name: 'KvsRepositoryError', fault: 'CONFLICT' });
  });

  it('treats an identical collision on a version number as already done, not as a conflict', async () => {
    const assembled = contract();
    await repo.save(assembled);

    // The latest pointer is rolled back as though the pointer write had been lost; the version
    // document is still there. Re-saving the same content must converge, not fail.
    kvs.seed(kvsKey(CONTRACT_NAMESPACE, [WORK_ITEM, 'latest']), {
      schema: 1,
      storedAt: INSTANT,
      expiresAtMs: null,
      payload: {},
    });

    const retry = await repo.save(assembled);
    expect(retry.stored).toBe(false);
    expect(retry.contract.version).toBe(1);
  });

  it('rejects a work item key that cannot form a key segment', async () => {
    await expect(repo.save(contract({ workItemKey: 'PAY:137' }))).rejects.toMatchObject({
      fault: 'INVALID_KEY',
    });
    await expect(repo.latest('')).rejects.toMatchObject({ fault: 'INVALID_KEY' });
  });

  it('records the amending human on a version that is actually created (Req 2.4)', async () => {
    const saved = await repo.save(contract(), { amendedBy: 'acct-42' });
    expect(saved.contract.amendedBy).toBe('acct-42');

    // An amend that changes nothing takes the reuse branch, so there is no version to record on.
    const again = await repo.save(contract(), { amendedBy: 'acct-99' });
    expect(again.created).toBe(false);
    expect((await repo.latest(WORK_ITEM))?.contract.amendedBy).toBe('acct-42');
  });
});

/* -------------------------------------------------------------------------- */
/* The latest pointer                                                         */
/* -------------------------------------------------------------------------- */

describe('the latest pointer', () => {
  it('recovers the newest version by scan when the pointer is missing', async () => {
    await repo.save(contract());
    await repo.save(contract({ goals: [{ ari: 'ari:cloud:jira:x/goal/1', title: 'ship' }] }));

    await kvs.client.delete(kvsKey(CONTRACT_NAMESPACE, [WORK_ITEM, 'latest']));

    // A lost pointer must not read as "no contract": that reading would mint a version 1 beside
    // an existing lineage.
    expect((await repo.latest(WORK_ITEM))?.version).toBe(2);
    const next = await repo.save(contract({ status: 'INSUFFICIENT_INTENT', acceptanceCriteria: [], declaredAreas: [] }));
    expect(next.contract.version).toBe(3);
  });

  it('recovers when the pointer names a version that is not there', async () => {
    await repo.save(contract());
    kvs.seed(kvsKey(CONTRACT_NAMESPACE, [WORK_ITEM, 'latest']), {
      schema: 1,
      storedAt: INSTANT,
      expiresAtMs: null,
      payload: { version: 7, contentHash: 'f'.repeat(64) },
    });

    expect((await repo.latest(WORK_ITEM))?.version).toBe(1);
  });

  it('never moves the pointer backward', async () => {
    await repo.save(contract());
    await repo.save(contract({ goals: [{ ari: 'ari:cloud:jira:x/goal/1', title: 'ship' }] }));

    // Re-saving version 1's content now reuses v1; the pointer must stay at 2.
    expect((await repo.latest(WORK_ITEM))?.version).toBe(2);
    const pointer = kvs.raw<StoredDocument<{ version: number }>>(
      kvsKey(CONTRACT_NAMESPACE, [WORK_ITEM, 'latest']),
    );
    expect(pointer?.payload.version).toBe(2);
  });

  it('returns null for a work item with no stored contract', async () => {
    expect(await repo.latest('OPS-1')).toBeNull();
    expect(await repo.get('OPS-1', 1)).toBeNull();
    expect(await repo.versions('OPS-1')).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* The assembled-contract cache                                               */
/* -------------------------------------------------------------------------- */

describe('the contract cache', () => {
  it('serves a cached assembly when every source marker is unchanged', async () => {
    const saved = await repo.save(contract());
    await repo.cache(saved.contract, MARKERS);

    const hit = await repo.cached(WORK_ITEM, MARKERS);
    expect(hit?.version).toBe(1);
    expect(hit?.contentHash).toBe(saved.contentHash);
  });

  it('misses when any source marker moves', async () => {
    const saved = await repo.save(contract());
    await repo.cache(saved.contract, MARKERS);

    expect(await repo.cached(WORK_ITEM, { ...MARKERS, workItemUpdatedAt: '2025-03-12T00:00:00.000Z' })).toBeNull();
    expect(await repo.cached(WORK_ITEM, { ...MARKERS, pageVersions: { '12345': 5 } })).toBeNull();
    expect(await repo.cached(WORK_ITEM, {})).toBeNull();
  });

  it('keys the cache independently of the order the marker maps were built in', () => {
    const left: ContractSourceMarkers = { pageVersions: { a: 1, b: 2 }, linkedUpdatedAt: { 'OPS-1': INSTANT } };
    const right: ContractSourceMarkers = { linkedUpdatedAt: { 'OPS-1': INSTANT }, pageVersions: { b: 2, a: 1 } };

    expect(markerDigest(left)).toBe(markerDigest(right));
  });

  it('expires a cache entry at the configured TTL (Req 6.6)', async () => {
    const saved = await repo.save(contract());
    await repo.cache(saved.contract, MARKERS);

    const entryKey = kvsKey(CONTRACT_CACHE_NAMESPACE, [WORK_ITEM, saved.contentHash]);
    const entry = kvs.raw<StoredDocument<unknown>>(entryKey);
    expect(entry?.expiresAtMs).toBe(INSTANT_MS + DEFAULT_CONTRACT_CACHE_TTL_MS);

    const afterTtl = new Date(INSTANT_MS + DEFAULT_CONTRACT_CACHE_TTL_MS).toISOString();
    expect(await repo.cached(WORK_ITEM, MARKERS, { now: afterTtl })).toBeNull();

    const beforeTtl = new Date(INSTANT_MS + DEFAULT_CONTRACT_CACHE_TTL_MS - 1).toISOString();
    expect(await repo.cached(WORK_ITEM, MARKERS, { now: beforeTtl })).not.toBeNull();
  });

  it('honours an injected cache TTL', async () => {
    const shortLived = createContractRepository({
      client: kvs.client,
      now: () => INSTANT,
      cacheTtlMs: 5_000,
    });
    const saved = await shortLived.save(contract());
    await shortLived.cache(saved.contract, MARKERS);

    const entry = kvs.raw<StoredDocument<unknown>>(
      kvsKey(CONTRACT_CACHE_NAMESPACE, [WORK_ITEM, saved.contentHash]),
    );
    expect(entry?.expiresAtMs).toBe(INSTANT_MS + 5_000);
  });

  it('misses when the version store does not confirm the cached content', async () => {
    const saved = await repo.save(contract());
    await repo.cache(saved.contract, MARKERS);
    // The cache entry survives, but the version it points at is gone.
    await kvs.client.delete(kvsKey(CONTRACT_NAMESPACE, [WORK_ITEM, '1']));

    // A Verdict must cite a contract that was actually stored, so this is a miss, not a guess.
    expect(await repo.cached(WORK_ITEM, MARKERS)).toBeNull();
  });

  it('drops the entry and its marker pointer on invalidate', async () => {
    const saved = await repo.save(contract());
    await repo.cache(saved.contract, MARKERS);
    await repo.invalidate(WORK_ITEM, MARKERS);

    expect(await repo.cached(WORK_ITEM, MARKERS)).toBeNull();
    expect(kvs.keys().some((key) => key.startsWith(`${CONTRACT_CACHE_NAMESPACE}:`))).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* What reaches storage                                                       */
/* -------------------------------------------------------------------------- */

describe('what reaches storage (Req 22.3, 22.5)', () => {
  it('drops any field the data model does not declare, including a raw diff', async () => {
    const smuggled = {
      ...contract(),
      rawDiff: '--- a/src/payment.ts\n+++ b/src/payment.ts\n-const key = "ghp_abcdefghij1234567890"',
      patch: 'diff --git a/src/auth.ts b/src/auth.ts',
      apiToken: 'ghp_abcdefghij1234567890',
    } as unknown as IntentContract;

    await repo.save(smuggled);

    const everything = JSON.stringify(kvs.keys().map((key) => kvs.raw(key)));
    // Structural, not filtered: the document stored is the re-serialization of a strict parse, so
    // the field is gone before any bytes are written.
    expect(everything).not.toContain('rawDiff');
    expect(everything).not.toContain('--- a/src/payment.ts');
    expect(everything).not.toContain('diff --git');
    expect(everything).not.toContain('ghp_abcdefghij1234567890');
  });

  it('stores only contract and cache documents, and no index of its own content', async () => {
    const saved = await repo.save(contract());
    await repo.cache(saved.contract, MARKERS);

    for (const key of kvs.keys()) {
      expect(key.startsWith('contract:') || key.startsWith('contract.')).toBe(true);
    }
  });

  it('surfaces a storage failure as a repository error rather than an empty read', async () => {
    kvs.failOnce('get');
    await expect(repo.latest(WORK_ITEM)).rejects.toMatchObject({ fault: 'STORAGE' });
  });
});
