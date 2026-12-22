/**
 * Tests for the Approval_Request store (Req 12.1, 12.7, 12.8, 22.3, 22.5).
 *
 * Two things here are easy to get subtly wrong, and both are about expiry.
 *
 * The first is *who* decides it. `approvalExpiryMs` is a decision lifetime, not a storage
 * lifetime: the core stamps `expiresAt` and `expireIfDue` reads it, so a request that has lapsed
 * must read as `EXPIRED` even when nothing has written to it since — and the original Verdict it
 * was raised against still stands (Req 12.8). The tests pin the clock and read across the boundary
 * rather than waiting on one.
 *
 * The second is that storage outlives the decision. If the native TTL matched the expiry, a request
 * would vanish from storage at exactly the moment it became interesting, and the panel could no
 * longer explain that an override lapsed. So the TTL is a multiple of the lifetime, and the tests
 * assert the envelope's expiry instant directly.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

import { DEFAULT_APPROVAL_EXPIRY_MS } from '../../core/approvalRules';
import { defaultConfiguration } from '../../core/config';
import type { ApprovalRequest } from '../../core/types';
import { approvalRequestArb } from '../../../test/arbitraries';

import { createInMemoryKvs, type InMemoryKvs } from './inMemoryKvs';
import {
  APPROVAL_NAMESPACE,
  APPROVAL_PENDING_INDEX,
  DEFAULT_RETENTION_FACTOR,
  createApprovalRepository,
  projectApprovalRequest,
  type ApprovalRepository,
} from './approvalRepository';
import { kvsKey, type StoredDocument } from './kvsRepository';

const forgeKvs = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), delete: vi.fn(), query: vi.fn() }));
vi.mock('@forge/kvs', () => ({ kvs: forgeKvs, default: forgeKvs }));

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const INSTANT = '2025-03-10T12:00:00.000Z';
const INSTANT_MS = Date.parse(INSTANT);
const EXPIRY_MS = defaultConfiguration().approvalExpiryMs;
const EXPIRES_AT = new Date(INSTANT_MS + EXPIRY_MS).toISOString();

const request = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  id: 'ar-1',
  verdictId: 'v-1',
  requester: 'acct-author',
  justification: 'the migration is reviewed and the rollback is documented',
  eligibleApprovers: ['acct-lead', 'acct-peer'],
  status: 'PENDING',
  originalAction: 'BLOCK',
  fromProtectedArea: false,
  createdAt: INSTANT,
  expiresAt: EXPIRES_AT,
  ...overrides,
});

/** An instant `offsetMs` past the fixture instant. */
const after = (offsetMs: number): string => new Date(INSTANT_MS + offsetMs).toISOString();

let kvs: InMemoryKvs;
let repo: ApprovalRepository;

beforeEach(() => {
  kvs = createInMemoryKvs();
  repo = createApprovalRepository({ client: kvs.client, now: () => INSTANT });
});

/* -------------------------------------------------------------------------- */
/* Create and read                                                            */
/* -------------------------------------------------------------------------- */

describe('create and read (Req 12.1)', () => {
  it('stores a request and reads it back whole', async () => {
    const created = await repo.create(request());

    expect(created.stored).toBe(true);
    expect(await repo.get('ar-1')).toEqual(created.request);
  });

  it('is idempotent in the request id, so a double-submitted form raises one request', async () => {
    await repo.create(request());
    const retry = await repo.create(request());

    expect(retry.stored).toBe(false);
    expect(await repo.pending()).toHaveLength(1);
  });

  it('reports a divergent re-create as a conflict', async () => {
    await repo.create(request());

    await expect(repo.create(request({ requester: 'acct-someone-else' }))).rejects.toMatchObject({
      name: 'KvsRepositoryError',
      fault: 'CONFLICT',
    });
    expect((await repo.get('ar-1'))?.requester).toBe('acct-author');
  });

  it('finds the request raised against a Verdict without a scan', async () => {
    await repo.create(request());

    expect((await repo.byVerdict('v-1'))?.id).toBe('ar-1');
    expect(await repo.byVerdict('v-absent')).toBeNull();
  });

  it('returns null for a request that was never created', async () => {
    expect(await repo.get('ar-absent')).toBeNull();
  });

  it('rejects an id or verdict id that cannot form a key segment', async () => {
    await expect(repo.create(request({ id: 'ar:1' }))).rejects.toMatchObject({
      fault: 'INVALID_KEY',
    });
    await expect(repo.create(request({ verdictId: 'v:1' }))).rejects.toMatchObject({
      fault: 'INVALID_KEY',
    });
    await expect(repo.get('ar:1')).rejects.toMatchObject({ fault: 'INVALID_KEY' });
  });

  it('refuses a request with no status, no original action, or no requester', async () => {
    await expect(repo.create(request({ status: 'MYSTERY' as never }))).rejects.toMatchObject({
      fault: 'MALFORMED',
    });
    await expect(
      repo.create(request({ originalAction: 'MAYBE' as never })),
    ).rejects.toMatchObject({ fault: 'MALFORMED' });
    await expect(repo.create(request({ requester: '' }))).rejects.toMatchObject({
      fault: 'MALFORMED',
    });
  });

  it('round-trips any generated request', async () => {
    await fc.assert(
      fc.asyncProperty(approvalRequestArb({ status: 'PENDING' }), async (generated) => {
        const store = createInMemoryKvs();
        const repository = createApprovalRepository({ client: store.client, now: () => INSTANT });

        const created = await repository.create(generated);
        const read = await repository.get(generated.id, { now: generated.createdAt });

        return (
          read !== null &&
          read.id === created.request.id &&
          read.verdictId === generated.verdictId &&
          read.originalAction === generated.originalAction &&
          read.requester === generated.requester
        );
      }),
      { numRuns: 50 },
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Expiry                                                                     */
/* -------------------------------------------------------------------------- */

describe('expiry (Req 12.8)', () => {
  it('reads as EXPIRED past its expiry even though nothing has written to it', async () => {
    await repo.create(request());

    expect((await repo.get('ar-1', { now: after(EXPIRY_MS - 1) }))?.status).toBe('PENDING');
    expect((await repo.get('ar-1', { now: after(EXPIRY_MS) }))?.status).toBe('EXPIRED');
  });

  it('preserves the original Verdict action through expiry', async () => {
    await repo.create(request({ originalAction: 'BLOCK' }));

    const lapsed = await repo.get('ar-1', { now: after(EXPIRY_MS + 1000) });
    // The override lapsed; the BLOCK it was raised against is back in force.
    expect(lapsed).toMatchObject({ status: 'EXPIRED', originalAction: 'BLOCK' });
  });

  it('excludes a lapsed request from the pending queue', async () => {
    await repo.create(request());

    expect(await repo.pending({ now: INSTANT })).toHaveLength(1);
    expect(await repo.pending({ now: after(EXPIRY_MS) })).toEqual([]);
  });

  it('persists the EXPIRED status once, and is a no-op afterwards', async () => {
    await repo.create(request());

    const first = await repo.expire('ar-1', { now: after(EXPIRY_MS) });
    expect(first?.status).toBe('EXPIRED');

    const writesAfterFirst = kvs.log.filter((entry) => entry.op === 'put').length;
    const second = await repo.expire('ar-1', { now: after(EXPIRY_MS + 1) });
    expect(second?.status).toBe('EXPIRED');
    // Identity on `expireIfDue` is what stops a sweep rewriting the same request forever.
    expect(kvs.log.filter((entry) => entry.op === 'put')).toHaveLength(writesAfterFirst);
  });

  it('leaves a live request alone', async () => {
    await repo.create(request());
    const unchanged = await repo.expire('ar-1', { now: after(1000) });

    expect(unchanged?.status).toBe('PENDING');
    expect(await repo.pending({ now: after(1000) })).toHaveLength(1);
  });

  it('returns null when asked to expire a request that does not exist', async () => {
    expect(await repo.expire('ar-absent')).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* TTL                                                                        */
/* -------------------------------------------------------------------------- */

describe('storage TTL', () => {
  it('keeps a request beyond its decision lifetime so a lapsed override stays explainable', async () => {
    await repo.create(request());

    const document = kvs.raw<StoredDocument<ApprovalRequest>>(
      kvsKey(APPROVAL_NAMESPACE, ['ar-1']),
    );
    expect(document?.expiresAtMs).toBe(INSTANT_MS + EXPIRY_MS * DEFAULT_RETENTION_FACTOR);

    // Readable after the decision expired, gone after the retention window.
    expect(await repo.get('ar-1', { now: after(EXPIRY_MS + 1000) })).not.toBeNull();
  });

  it('derives retention from the request\'s own lifetime, not from a fixed default', async () => {
    const shortLived = request({ expiresAt: after(60_000) });
    await repo.create(shortLived);

    const document = kvs.raw<StoredDocument<ApprovalRequest>>(
      kvsKey(APPROVAL_NAMESPACE, ['ar-1']),
    );
    expect(document?.expiresAtMs).toBe(INSTANT_MS + 60_000 * DEFAULT_RETENTION_FACTOR);
  });

  it('falls back to the configured lifetime when the stamps are unusable', async () => {
    await repo.create(request({ expiresAt: 'not an instant' }));

    const document = kvs.raw<StoredDocument<ApprovalRequest>>(
      kvsKey(APPROVAL_NAMESPACE, ['ar-1']),
    );
    expect(document?.expiresAtMs).toBe(INSTANT_MS + DEFAULT_APPROVAL_EXPIRY_MS * DEFAULT_RETENTION_FACTOR);
  });

  it('honours an injected lifetime and retention factor', async () => {
    const custom = createApprovalRepository({
      client: kvs.client,
      now: () => INSTANT,
      expiryMs: 10_000,
      retentionFactor: 5,
    });
    await custom.create(request({ expiresAt: 'nonsense' }));

    const document = kvs.raw<StoredDocument<ApprovalRequest>>(
      kvsKey(APPROVAL_NAMESPACE, ['ar-1']),
    );
    expect(document?.expiresAtMs).toBe(INSTANT_MS + 50_000);
  });

  it('takes the configured default from defaultConfiguration()', () => {
    expect(DEFAULT_APPROVAL_EXPIRY_MS).toBe(defaultConfiguration().approvalExpiryMs);
  });
});

/* -------------------------------------------------------------------------- */
/* Settling                                                                   */
/* -------------------------------------------------------------------------- */

describe('settling a request (Req 12.7)', () => {
  it('records an approval and drains the pending queue', async () => {
    await repo.create(request());
    const settled = await repo.settle('ar-1', 'APPROVED');

    expect(settled.status).toBe('APPROVED');
    expect(await repo.pending()).toEqual([]);
    // The pointer leaves the queue; the request itself stays readable.
    expect((await repo.get('ar-1'))?.status).toBe('APPROVED');
    expect(kvs.keys().some((key) => key.startsWith(`${APPROVAL_PENDING_INDEX}:`))).toBe(false);
  });

  it('records a rejection the same way', async () => {
    await repo.create(request());
    expect((await repo.settle('ar-1', 'REJECTED')).status).toBe('REJECTED');
  });

  it('refuses to settle a request that has already been decided', async () => {
    await repo.create(request());
    await repo.settle('ar-1', 'APPROVED');

    await expect(repo.settle('ar-1', 'REJECTED')).rejects.toMatchObject({ fault: 'CONFLICT' });
    expect((await repo.get('ar-1'))?.status).toBe('APPROVED');
  });

  it('refuses to settle a request whose window has closed', async () => {
    await repo.create(request());

    // A decision must never land on a lapsed override: the original Verdict stands (Req 12.8).
    await expect(
      repo.settle('ar-1', 'APPROVED', { now: after(EXPIRY_MS) }),
    ).rejects.toMatchObject({ fault: 'CONFLICT' });
  });

  it('refuses a status that is not a decision', async () => {
    await repo.create(request());
    await expect(repo.settle('ar-1', 'EXPIRED' as never)).rejects.toMatchObject({
      fault: 'MALFORMED',
    });
  });

  it('refuses to settle a request that does not exist', async () => {
    await expect(repo.settle('ar-absent', 'APPROVED')).rejects.toMatchObject({
      fault: 'MALFORMED',
    });
  });

  it('keeps every other field exactly as it was stored', async () => {
    const original = await repo.create(request());
    const settled = await repo.settle('ar-1', 'APPROVED');

    expect(settled).toEqual({ ...original.request, status: 'APPROVED' });
  });
});

/* -------------------------------------------------------------------------- */
/* The pending queue                                                          */
/* -------------------------------------------------------------------------- */

describe('the pending queue', () => {
  const pendingAt = (offsetMs: number): ApprovalRequest =>
    request({
      id: `ar-${offsetMs}`,
      verdictId: `v-${offsetMs}`,
      createdAt: after(offsetMs),
      expiresAt: after(offsetMs + EXPIRY_MS),
    });

  it('returns requests oldest first', async () => {
    await repo.create(pendingAt(2000));
    await repo.create(pendingAt(0));
    await repo.create(pendingAt(1000));

    expect((await repo.pending()).map((entry) => entry.id)).toEqual(['ar-0', 'ar-1000', 'ar-2000']);
  });

  it('narrows to an instant window and honours a limit', async () => {
    await repo.create(pendingAt(0));
    await repo.create(pendingAt(1000));
    await repo.create(pendingAt(2000));

    const windowed = await repo.pending({ fromInstant: after(1000), toInstant: after(2000) });
    expect(windowed.map((entry) => entry.id)).toEqual(['ar-1000']);
    expect(await repo.pending({ limit: 2 })).toHaveLength(2);
  });

  it('never queues a request that was created already settled', async () => {
    await repo.create(request({ status: 'APPROVED' }));
    expect(await repo.pending()).toEqual([]);
  });

  it('skips a pointer whose request is gone', async () => {
    await repo.create(pendingAt(0));
    await repo.create(pendingAt(1000));
    await kvs.client.delete(kvsKey(APPROVAL_NAMESPACE, ['ar-0']));

    expect((await repo.pending()).map((entry) => entry.id)).toEqual(['ar-1000']);
  });

  it('walks every page of a paginated queue scan', async () => {
    const paged = createInMemoryKvs({ pageSize: 2 });
    const repository = createApprovalRepository({ client: paged.client, now: () => INSTANT });
    for (let index = 0; index < 7; index += 1) {
      await repository.create(
        request({
          id: `ar-${index}`,
          verdictId: `v-${index}`,
          createdAt: after(index * 1000),
          expiresAt: after(index * 1000 + EXPIRY_MS),
        }),
      );
    }

    expect(await repository.pending()).toHaveLength(7);
  });
});

/* -------------------------------------------------------------------------- */
/* What reaches storage                                                       */
/* -------------------------------------------------------------------------- */

describe('what reaches storage (Req 22.3, 22.5)', () => {
  it('redacts a secret pasted into the justification', async () => {
    await repo.create(
      request({
        justification: 'needed for the hotfix, token is ghp_abcdefghij1234567890 if you need it',
      }),
    );

    const stored = JSON.stringify(kvs.keys().map((key) => kvs.raw(key)));
    expect(stored).not.toContain('ghp_abcdefghij1234567890');
    expect(stored).toContain('[REDACTED:API_KEY]');
  });

  it('drops any field the data model does not declare, including a diff', async () => {
    await repo.create({
      ...request(),
      rawDiff: '--- a/db/migrations/004.sql\n+++ b/db/migrations/004.sql',
      internalNote: 'password=hunter2',
    } as unknown as ApprovalRequest);

    const stored = JSON.stringify(kvs.keys().map((key) => kvs.raw(key)));
    expect(stored).not.toContain('rawDiff');
    expect(stored).not.toContain('--- a/db/migrations');
    expect(stored).not.toContain('internalNote');
    expect(stored).not.toContain('hunter2');
  });

  it('de-duplicates and sorts the eligible approvers', () => {
    const projected = projectApprovalRequest(
      request({ eligibleApprovers: ['acct-b', 'acct-a', 'acct-b', '  '] }),
    );
    expect(projected.eligibleApprovers).toEqual(['acct-a', 'acct-b']);
  });

  it('writes only approval keys', async () => {
    await repo.create(request());

    for (const key of kvs.keys()) {
      expect(key.startsWith('approval:') || key.startsWith('approval.')).toBe(true);
    }
  });

  it('surfaces a storage failure rather than an empty read', async () => {
    kvs.failOnce('get');
    await expect(repo.get('ar-1')).rejects.toMatchObject({ fault: 'STORAGE' });
  });
});
