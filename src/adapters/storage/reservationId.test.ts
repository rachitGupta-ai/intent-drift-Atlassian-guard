/**
 * The reservation id source (task 29.1 gap 1).
 *
 * The id is written into both spend ledgers as a key, so the property that matters is not
 * "is it random" but "can it be stored": `usableKey` in the SQL store and the shard selector in
 * the KVS store both reject anything the Forge key format does not allow, and a rejected id costs
 * a denied reservation and a silently degraded Criteria_Coverage score.
 */

import { describe, expect, it, vi } from 'vitest';

import { KVS_KEY_PATTERN } from './kvsRepository';
import {
  FALLBACK_RESERVATION_ID_PREFIX,
  MAX_RESERVATION_ID_CHARS,
  isReservationIdUsable,
  systemReservationId,
} from './reservationId';

describe('systemReservationId', () => {
  it('mints a usable KVS key segment', () => {
    const id = systemReservationId();

    expect(id).toMatch(KVS_KEY_PATTERN);
    expect(id.length).toBeLessThanOrEqual(MAX_RESERVATION_ID_CHARS);
    expect(isReservationIdUsable(id)).toBe(true);
  });

  it('mints a distinct id per call', () => {
    const ids = new Set(Array.from({ length: 200 }, () => systemReservationId()));

    expect(ids.size).toBe(200);
  });

  it('falls back to a usable id when the runtime has no randomUUID', () => {
    const original = globalThis.crypto;

    try {
      // A runtime without a web-crypto `randomUUID`; the id still has to be storable.
      Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true });

      const first = systemReservationId();
      const second = systemReservationId();

      expect(first).toMatch(KVS_KEY_PATTERN);
      expect(first.startsWith(FALLBACK_RESERVATION_ID_PREFIX)).toBe(true);
      // Two ids minted in the same millisecond must still differ: one row per reservation.
      expect(second).not.toBe(first);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
    }
  });

  it('falls back when randomUUID throws', () => {
    const original = globalThis.crypto;

    try {
      Object.defineProperty(globalThis, 'crypto', {
        value: {
          randomUUID: vi.fn(() => {
            throw new Error('unavailable');
          }),
        },
        configurable: true,
      });

      expect(systemReservationId()).toMatch(KVS_KEY_PATTERN);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
    }
  });

  it('falls back when randomUUID returns something unstorable', () => {
    const original = globalThis.crypto;

    try {
      Object.defineProperty(globalThis, 'crypto', {
        value: { randomUUID: () => '   ' },
        configurable: true,
      });

      const id = systemReservationId();

      expect(id.startsWith(FALLBACK_RESERVATION_ID_PREFIX)).toBe(true);
      expect(id).toMatch(KVS_KEY_PATTERN);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: original, configurable: true });
    }
  });
});

describe('isReservationIdUsable', () => {
  it('accepts a UUID and rejects what the ledgers cannot key on', () => {
    expect(isReservationIdUsable('3f2504e0-4f89-11d3-9a0c-0305e82c3301')).toBe(true);
    expect(isReservationIdUsable('')).toBe(false);
    expect(isReservationIdUsable('   ')).toBe(false);
    expect(isReservationIdUsable('a/b')).toBe(false);
    expect(isReservationIdUsable('a'.repeat(MAX_RESERVATION_ID_CHARS + 1))).toBe(false);
    expect(isReservationIdUsable(42)).toBe(false);
    expect(isReservationIdUsable(null)).toBe(false);
  });
});
