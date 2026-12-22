/**
 * The write-once Path_To_Allow store (task 38.5, Req 25.17, 25.18, 25.19).
 *
 * Covers the three things the store promises: the key is `idg:p2a:{verdictId}`, a second write for
 * the same Verdict changes nothing, and an entry holds only paths, scores, and actions however
 * much else it was handed. The in-memory fake is held to the same rules.
 */
import { describe, expect, it } from 'vitest';

import type { PathToAllow } from '../../core/counterfactual';

import { createInMemoryKvs } from './inMemoryKvs';
import {
  createInMemoryPathToAllowStore,
  createPathToAllowStore,
  pathToAllowKvsKey,
  projectStoredPathToAllow,
  type PathToAllowStore,
  type StoredPathToAllow,
} from './pathToAllowStore';

const AT = '2026-02-01T09:00:00.000Z';

const alternatives = (): PathToAllow => ({
  status: 'ALTERNATIVES',
  held: ['criteria', 'blast'],
  alternatives: [
    {
      removedPaths: ['src/billing/charge.ts'],
      remainingPathCount: 1,
      driftScore: 0.1,
      action: 'ALLOW',
      reachesAllow: true,
      decidingRule: 'THRESHOLD',
    },
    {
      removedPaths: ['src/billing/charge.ts', 'src/billing/refund.ts'],
      remainingPathCount: 1,
      driftScore: 'UNAVAILABLE',
      action: 'ASK',
      reachesAllow: false,
      decidingRule: 'SCORE_UNAVAILABLE',
    },
  ],
  truncatedCandidates: false,
});

const noPath = (): PathToAllow => ({
  status: 'NO_PATH_TO_ALLOW',
  held: ['criteria', 'blast'],
  decidingRule: 'BLAST_RADIUS_FLOOR',
  reasonCodes: ['PARTIAL_CONTEXT'],
});

const entry = (overrides: Partial<StoredPathToAllow> = {}): StoredPathToAllow => ({
  verdictId: 'verdict-1',
  workItemKey: 'IDG-12',
  result: alternatives() as StoredPathToAllow['result'],
  computedAt: AT,
  ...overrides,
});

const contract = (name: string, make: () => PathToAllowStore): void => {
  describe(name, () => {
    it('reads back what it wrote', async () => {
      const store = make();

      expect(await store.put(entry())).toBe('WRITTEN');
      expect(await store.get('verdict-1')).toEqual(entry());
    });

    it('answers null for a Verdict it holds nothing for', async () => {
      expect(await make().get('verdict-missing')).toBeNull();
    });

    it('is written once: a second put for the same Verdict changes nothing', async () => {
      const store = make();
      await store.put(entry());

      const outcome = await store.put(
        entry({ result: noPath() as StoredPathToAllow['result'], computedAt: '2026-02-02T00:00:00.000Z' }),
      );

      expect(outcome).toBe('EXISTS');
      expect(await store.get('verdict-1')).toEqual(entry());
    });

    it('keeps each Verdict under its own key', async () => {
      const store = make();
      await store.put(entry());
      await store.put(entry({ verdictId: 'verdict-2', computedAt: '2026-02-02T00:00:00.000Z' }));

      expect((await store.get('verdict-2'))?.computedAt).toBe('2026-02-02T00:00:00.000Z');
      expect((await store.get('verdict-1'))?.computedAt).toBe(AT);
    });

    it('does not write an entry that is not a storable result', async () => {
      const store = make();

      expect(
        await store.put(entry({ result: { status: 'NOT_APPLICABLE' } as never })),
      ).toBe('REJECTED');
      expect(await store.get('verdict-1')).toBeNull();
    });

    it('keeps only paths, scores, and actions when handed anything else', async () => {
      const store = make();
      const smuggled = {
        ...entry(),
        diff: 'DIFF-MARKER',
        result: {
          ...alternatives(),
          prompt: 'PROMPT-MARKER',
          alternatives: (alternatives() as { alternatives: object[] }).alternatives.map((item) => ({
            ...item,
            commitMessage: 'COMMIT-MARKER',
          })),
        },
      } as unknown as StoredPathToAllow;

      await store.put(smuggled);
      const stored = JSON.stringify(await store.get('verdict-1'));

      expect(stored).not.toContain('MARKER');
      expect(stored).toContain('src/billing/charge.ts');
    });

    it('stores a NO_PATH_TO_ALLOW with its deciding rule', async () => {
      const store = make();
      await store.put(entry({ result: noPath() as StoredPathToAllow['result'] }));

      expect((await store.get('verdict-1'))?.result).toEqual(noPath());
    });
  });
};

contract('createInMemoryPathToAllowStore', () => createInMemoryPathToAllowStore());

contract('createPathToAllowStore over in-memory KVS', () =>
  createPathToAllowStore({ client: createInMemoryKvs().client, now: () => AT }),
);

describe('createPathToAllowStore', () => {
  it('stores under idg:p2a:{verdictId} and nowhere else', async () => {
    const kvs = createInMemoryKvs();
    await createPathToAllowStore({ client: kvs.client, now: () => AT }).put(entry());

    expect(pathToAllowKvsKey('verdict-1')).toBe('idg:p2a:verdict-1');
    expect(kvs.keys()).toEqual(['idg:p2a:verdict-1']);
  });

  it('writes with FAIL_IF_EXISTS, so a competing writer cannot overwrite', async () => {
    const kvs = createInMemoryKvs();
    const store = createPathToAllowStore({ client: kvs.client, now: () => AT });
    await store.put(entry());
    await store.put(entry({ computedAt: '2026-03-01T00:00:00.000Z' }));

    expect(kvs.log.filter((operation) => operation.op === 'put')).toHaveLength(2);
    expect((await store.get('verdict-1'))?.computedAt).toBe(AT);
  });

  it('reads an unreadable stored entry as not available', async () => {
    const kvs = createInMemoryKvs();
    kvs.seed('idg:p2a:verdict-1', {
      schema: 1,
      storedAt: AT,
      expiresAtMs: null,
      payload: { verdictId: 'verdict-1', result: { status: 'ALTERNATIVES' } },
    });

    expect(await createPathToAllowStore({ client: kvs.client }).get('verdict-1')).toBeNull();
  });

  it('does not serve an entry that names another Verdict', async () => {
    const kvs = createInMemoryKvs();
    const store = createPathToAllowStore({ client: kvs.client, now: () => AT });
    await store.put(entry({ verdictId: 'verdict-2' }));
    kvs.seed('idg:p2a:verdict-1', kvs.raw('idg:p2a:verdict-2'));

    expect(await store.get('verdict-1')).toBeNull();
  });

  it('surfaces a storage failure on write', async () => {
    const kvs = createInMemoryKvs();
    kvs.failOnce('put');

    await expect(
      createPathToAllowStore({ client: kvs.client, now: () => AT }).put(entry()),
    ).rejects.toMatchObject({ name: 'KvsRepositoryError', fault: 'STORAGE' });
  });

  it('refuses an id that cannot form a key rather than writing under another one', async () => {
    const store = createPathToAllowStore({ client: createInMemoryKvs().client });

    expect(await store.put(entry({ verdictId: 'a:b' }))).toBe('REJECTED');
    expect(await store.get('a:b')).toBeNull();
  });
});

describe('projectStoredPathToAllow', () => {
  it('rejects an alternative that would leave no changed path', () => {
    const bad = entry({
      result: {
        ...(alternatives() as { alternatives: object[] }),
        alternatives: [
          {
            removedPaths: ['a'],
            remainingPathCount: 0,
            driftScore: 0,
            action: 'ALLOW',
            reachesAllow: true,
            decidingRule: 'THRESHOLD',
          },
        ],
      } as never,
    });

    expect(projectStoredPathToAllow(bad)).toBeNull();
  });

  it('derives reachesAllow from the action, not from a stored flag', () => {
    const lying = entry({
      result: {
        ...(alternatives() as object),
        alternatives: [
          {
            removedPaths: ['a'],
            remainingPathCount: 1,
            driftScore: 0.3,
            action: 'ASK',
            reachesAllow: true,
            decidingRule: 'THRESHOLD',
          },
        ],
      } as never,
    });

    const projected = projectStoredPathToAllow(lying);

    expect(projected?.result.status === 'ALTERNATIVES' && projected.result.alternatives[0]?.reachesAllow).toBe(
      false,
    );
  });
});
