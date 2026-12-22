/**
 * Tests for the Criteria_Coverage dedup cache over KVS (Req 6.6, 22.3, 22.5).
 *
 * The dedup is a money question, not a correctness one: a hit means no provider call and no spend,
 * and the core's component checks the cache *before* the spend guard. So the tests exercise the
 * cache through `createCriteriaCoverageComponent` as well as directly — a repeat check of the same
 * contract and change must make no provider call at all, and changing any of the four key parts
 * must miss.
 *
 * The cache is also the one store in this directory allowed to answer "miss" to unreadable
 * storage, because for a cache "I cannot read what was cached" and "nothing was cached" are the
 * same answer and the cost of either is one provider call. The tests pin that, and pin the limit
 * of it: an entry that projects to nothing is never written in the first place.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultConfiguration } from '../../core/config';
import { createDeadline } from '../../core/deadline';
import {
  buildCoverageInput,
  coverageCacheKey,
  createCriteriaCoverageComponent,
  type CoverageCacheEntry,
} from '../../core/coverage/criteriaCoverage';
import { createCoverageProviderRegistry } from '../../core/coverage/registry';
import type { CoverageOutcome, CoverageProvider } from '../../core/coverage/types';

import { createInMemoryKvs, type InMemoryKvs } from './inMemoryKvs';
import {
  COVERAGE_CACHE_NAMESPACE,
  DEFAULT_COVERAGE_CACHE_TTL_MS,
  coverageCacheKvsKey,
  createCoverageCacheRepository,
  projectCoverageEntry,
  type CoverageCacheRepository,
} from './coverageCacheRepository';
import { type StoredDocument } from './kvsRepository';

const forgeKvs = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), delete: vi.fn(), query: vi.fn() }));
vi.mock('@forge/kvs', () => ({ kvs: forgeKvs, default: forgeKvs }));

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const INSTANT = '2025-03-10T12:00:00.000Z';
const INSTANT_MS = Date.parse(INSTANT);
const CONTRACT_HASH = 'a'.repeat(64);
const CHANGE_HASH = 'b'.repeat(64);

const KEY = coverageCacheKey({
  contractHash: CONTRACT_HASH,
  changeSetHash: CHANGE_HASH,
  provider: 'FORGE_LLM',
  model: 'claude-haiku-5-5',
});

const entry = (overrides: Partial<CoverageCacheEntry> = {}): CoverageCacheEntry => ({
  assessments: { 'AC-1': 'ADDRESSED', 'AC-2': 'PARTIAL' },
  provider: 'FORGE_LLM',
  model: 'claude-haiku-5-5',
  ...overrides,
});

let kvs: InMemoryKvs;
let repo: CoverageCacheRepository;

beforeEach(() => {
  kvs = createInMemoryKvs();
  repo = createCoverageCacheRepository({ client: kvs.client, now: () => INSTANT });
});

/* -------------------------------------------------------------------------- */
/* Hits and misses                                                            */
/* -------------------------------------------------------------------------- */

describe('hits and misses (Req 6.6)', () => {
  it('stores and serves an assessment back under the core\'s key', async () => {
    await repo.set(KEY, entry());
    expect(await repo.get(KEY)).toEqual(entry());
  });

  it('misses for a key that was never written', async () => {
    expect(await repo.get(KEY)).toBeNull();
  });

  it('misses when any of the four key parts changes', async () => {
    await repo.set(KEY, entry());

    const variants = [
      { contractHash: 'c'.repeat(64), changeSetHash: CHANGE_HASH, provider: 'FORGE_LLM' as const, model: 'claude-haiku-5-5' },
      { contractHash: CONTRACT_HASH, changeSetHash: 'd'.repeat(64), provider: 'FORGE_LLM' as const, model: 'claude-haiku-5-5' },
      { contractHash: CONTRACT_HASH, changeSetHash: CHANGE_HASH, provider: 'DETERMINISTIC' as const, model: null },
      { contractHash: CONTRACT_HASH, changeSetHash: CHANGE_HASH, provider: 'FORGE_LLM' as const, model: 'claude-sonnet-5' },
    ];

    for (const variant of variants) {
      expect(await repo.get(repo.keyFor(variant))).toBeNull();
    }
  });

  it('builds the same key as the core does', () => {
    expect(
      repo.keyFor({
        contractHash: CONTRACT_HASH,
        changeSetHash: CHANGE_HASH,
        provider: 'FORGE_LLM',
        model: 'claude-haiku-5-5',
      }),
    ).toBe(KEY);
  });

  it('hashes the core\'s key, which carries the segment separator, into one usable segment', async () => {
    await repo.set(KEY, entry());

    const [stored] = kvs.keys();
    expect(stored).toMatch(new RegExp(`^${COVERAGE_CACHE_NAMESPACE}:[0-9a-f]{64}$`));
    expect(stored).toBe(coverageCacheKvsKey(KEY));
    // The core's flat key contains `::`, which would otherwise splice across namespaces.
    expect(KEY).toContain('::');
  });

  it('drops a cached entry on invalidate', async () => {
    await repo.set(KEY, entry());
    await repo.invalidate(KEY);

    expect(await repo.get(KEY)).toBeNull();
    expect(kvs.size()).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* TTL                                                                        */
/* -------------------------------------------------------------------------- */

describe('TTL', () => {
  it('expires an entry at the configured TTL, taken from defaultConfiguration()', async () => {
    expect(DEFAULT_COVERAGE_CACHE_TTL_MS).toBe(defaultConfiguration().llmRateCacheTtlMs);

    await repo.set(KEY, entry());
    const document = kvs.raw<StoredDocument<CoverageCacheEntry>>(coverageCacheKvsKey(KEY));
    expect(document?.expiresAtMs).toBe(INSTANT_MS + DEFAULT_COVERAGE_CACHE_TTL_MS);
  });

  it('reads an expired entry as a miss while its key is still present', async () => {
    await repo.set(KEY, entry());

    const afterTtl = createCoverageCacheRepository({
      client: kvs.client,
      now: () => new Date(INSTANT_MS + DEFAULT_COVERAGE_CACHE_TTL_MS).toISOString(),
    });
    const beforeTtl = createCoverageCacheRepository({
      client: kvs.client,
      now: () => new Date(INSTANT_MS + DEFAULT_COVERAGE_CACHE_TTL_MS - 1).toISOString(),
    });

    // Eviction is eventual on the platform, so the envelope's expiry has to be the one that counts.
    expect(kvs.keys()).toHaveLength(1);
    expect(await beforeTtl.get(KEY)).not.toBeNull();
    expect(await afterTtl.get(KEY)).toBeNull();
  });

  it('honours an injected TTL', async () => {
    const shortLived = createCoverageCacheRepository({
      client: kvs.client,
      now: () => INSTANT,
      ttlMs: 5_000,
    });
    await shortLived.set(KEY, entry());

    const document = kvs.raw<StoredDocument<CoverageCacheEntry>>(coverageCacheKvsKey(KEY));
    expect(document?.expiresAtMs).toBe(INSTANT_MS + 5_000);
  });
});

/* -------------------------------------------------------------------------- */
/* Projection                                                                 */
/* -------------------------------------------------------------------------- */

describe('what reaches storage (Req 22.3, 22.5)', () => {
  it('drops any field the data model does not declare, including prompts and diffs', async () => {
    await repo.set(KEY, {
      ...entry(),
      prompt: 'assess these criteria against the following diff',
      rawDiff: '--- a/src/payment.ts\n+++ b/src/payment.ts',
      criteriaText: { 'AC-1': 'a refund webhook retries with the api_key=ghp_abcdefghij1234567890' },
    } as unknown as CoverageCacheEntry);

    const stored = JSON.stringify(kvs.raw(coverageCacheKvsKey(KEY)));
    expect(stored).not.toContain('prompt');
    expect(stored).not.toContain('rawDiff');
    expect(stored).not.toContain('--- a/src/payment.ts');
    expect(stored).not.toContain('criteriaText');
    expect(stored).not.toContain('ghp_abcdefghij1234567890');
  });

  it('keeps only judgements that are one of the three assessments', () => {
    const projected = projectCoverageEntry({
      assessments: { 'AC-1': 'ADDRESSED', 'AC-2': 'MAYBE' as never, '': 'PARTIAL' },
      provider: 'DETERMINISTIC',
    });

    expect(projected?.assessments).toEqual({ 'AC-1': 'ADDRESSED' });
  });

  it('keeps only known reason codes', () => {
    const projected = projectCoverageEntry(
      entry({ reasonCodes: ['LLM_TIMEOUT', 'NOT_A_REASON' as never] }),
    );
    expect(projected?.reasonCodes).toEqual(['LLM_TIMEOUT']);
  });

  it('refuses to store an entry that says nothing', async () => {
    expect(projectCoverageEntry(entry({ assessments: {} }))).toBeNull();
    expect(projectCoverageEntry(entry({ provider: 'MYSTERY' as never }))).toBeNull();

    // Serving such an entry back would claim an assessment that was never made.
    await repo.set(KEY, entry({ assessments: {} }));
    expect(kvs.size()).toBe(0);
  });

  it('reads an unreadable stored entry as a miss rather than a fault', async () => {
    kvs.seed(coverageCacheKvsKey(KEY), {
      schema: 1,
      storedAt: INSTANT,
      expiresAtMs: null,
      payload: { assessments: 'nonsense', provider: 'FORGE_LLM' },
    });

    // For a cache there is nothing to guess at, and the cost of a miss is one provider call.
    expect(await repo.get(KEY)).toBeNull();
  });

  it('writes only coverage keys', async () => {
    await repo.set(KEY, entry());
    for (const key of kvs.keys()) {
      expect(key.startsWith(`${COVERAGE_CACHE_NAMESPACE}:`)).toBe(true);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Through the core's component                                               */
/* -------------------------------------------------------------------------- */

describe('through the Criteria_Coverage component (Req 6.6)', () => {
  const CONTRACT = {
    contentHash: CONTRACT_HASH,
    acceptanceCriteria: [
      { id: 'AC-1', text: 'a refund webhook retries on timeout', sourceRef: 'ref-1' },
      { id: 'AC-2', text: 'an invoice ledger entry is written', sourceRef: 'ref-1' },
    ],
    declaredAreas: [],
  };
  const CHANGE = {
    changeSetHash: CHANGE_HASH,
    changedPaths: ['src/payment/refund.ts'],
    diffSummary: 'refund retry added',
    commitMessages: ['fix(refund): retry on timeout'],
  };
  const CTX = { installationId: 'inst-1', environment: 'development' as const, eventTimestamp: INSTANT };

  /** A provider that records how often it was asked. */
  const countingProvider = (calls: { count: number }): CoverageProvider => ({
    kind: 'STUB',
    assess: async (): Promise<CoverageOutcome> => {
      calls.count += 1;
      return {
        ok: true,
        assessments: { 'AC-1': 'ADDRESSED', 'AC-2': 'PARTIAL' },
        provider: 'STUB',
      };
    },
  });

  const CFG = { ...defaultConfiguration(), coverageProvider: 'STUB' as const };

  /** The component wired to the KVS-backed cache, over a provider that counts its calls. */
  const componentOver = (calls: { count: number }) => {
    const registry = createCoverageProviderRegistry({
      environment: 'development',
      allowTestProviders: true,
    });
    expect(registry.register('STUB', () => countingProvider(calls))).toBe(true);
    return createCriteriaCoverageComponent({ registry, cache: repo });
  };

  const deadline = () => createDeadline(INSTANT_MS, 20_000, () => INSTANT_MS);

  it('makes no provider call on a repeat check of the same contract and change', async () => {
    const calls = { count: 0 };
    const component = componentOver(calls);

    const first = await component.score(CONTRACT, CHANGE, CFG, deadline(), CTX);
    expect(calls.count).toBe(1);
    expect(first.value).toBeCloseTo(0.25);

    const second = await component.score(CONTRACT, CHANGE, CFG, deadline(), CTX);
    // A repeat check costs $0 and calls nothing: the store survived between the two runs.
    expect(calls.count).toBe(1);
    expect(second.value).toEqual(first.value);
    expect((second.detail as { cacheHit: boolean }).cacheHit).toBe(true);
  });

  it('misses and re-asks when the change hash moves', async () => {
    const calls = { count: 0 };
    const component = componentOver(calls);

    await component.score(CONTRACT, CHANGE, CFG, deadline(), CTX);
    await component.score(
      CONTRACT,
      { ...CHANGE, changeSetHash: 'e'.repeat(64) },
      CFG,
      deadline(),
      CTX,
    );

    expect(calls.count).toBe(2);
  });

  it('persists the hit across repository instances, which is what KVS buys over the in-process cache', async () => {
    const calls = { count: 0 };
    await componentOver(calls).score(CONTRACT, CHANGE, CFG, deadline(), CTX);
    expect(calls.count).toBe(1);

    // A second Forge invocation: new repository, new component, same store.
    repo = createCoverageCacheRepository({ client: kvs.client, now: () => INSTANT });
    const result = await componentOver(calls).score(CONTRACT, CHANGE, CFG, deadline(), CTX);

    expect(calls.count).toBe(1);
    expect((result.detail as { cacheHit: boolean }).cacheHit).toBe(true);
  });

  it('sends nothing to a provider beyond criteria, paths, and the diff summary (Req 6.7)', () => {
    const input = buildCoverageInput(CONTRACT, CHANGE);
    // The cache stores the *answer*; this pins what the question was allowed to contain.
    expect(Object.keys(input).sort()).toEqual([
      'changedPaths',
      'commitMessages',
      'criteria',
      'declaredAreas',
      'diffSummary',
    ]);
  });
});
