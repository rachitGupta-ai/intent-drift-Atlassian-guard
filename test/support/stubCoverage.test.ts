/**
 * Unit tests for the STUB coverage provider (Req 6.3, 6.4, 20.4).
 *
 * This is test support, so the tests are about the guarantees the rest of the suite will lean on
 * rather than about app behaviour: a scripted assessment comes back untouched, a scripted failure
 * arrives as a `CoverageFailure` instead of an exception, a timeout is observable on the shared
 * deadline without any real time passing, and the same call answers the same way however often it
 * is made. If those four hold, the fallback-chain tests (task 5.6), the totality property
 * (task 5.7), and the evaluation harness (task 31) are testing the chain and not the stub.
 *
 * Time is a counter the test advances by hand, the same way `deadline.test.ts` does it.
 */

import { describe, expect, it } from 'vitest';

import type { CoverageContext, CoverageInput } from '../../src/core/coverage/types';
import { createDeadline, type Clock } from '../../src/core/deadline';
import type { Assessment } from '../../src/core/types';
import {
  DEFAULT_EXTRA_CRITERION_ID,
  FIXTURE_KEY_SEPARATOR,
  STUB_FAULT_SCRIPTS,
  assessmentFixtures,
  createStubCoverageProvider,
  stubFixtureKey,
  stubScripts,
} from './stubCoverage';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CTX: CoverageContext = {
  installationId: 'install-1',
  environment: 'development',
  eventTimestamp: '2026-03-01T12:00:00.000Z',
};

/** A clock the test drives; nothing here reads a real millisecond. */
const manualClock = (): { clock: Clock; advance: (ms: number) => void } => {
  let now = 1_000;
  return {
    clock: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
};

const input = (overrides: Partial<CoverageInput> = {}): CoverageInput => ({
  criteria: [
    { id: 'AC-1', text: 'the refund webhook is retried' },
    { id: 'AC-2', text: 'the order is marked cancelled' },
  ],
  changedPaths: ['src/payment/refundWebhook.ts'],
  diffSummary: 'retry the refund webhook',
  commitMessages: ['fix refund retry'],
  declaredAreas: [],
  ...overrides,
});

const CONTRACT_HASH = 'a'.repeat(64);
const CHANGE_SET_HASH = 'b'.repeat(64);
const KEY = { contractHash: CONTRACT_HASH, changeSetHash: CHANGE_SET_HASH };

/* -------------------------------------------------------------------------- */
/* Fixture keys                                                               */
/* -------------------------------------------------------------------------- */

describe('stubFixtureKey', () => {
  it('flattens a contract and change-set hash pair', () => {
    expect(stubFixtureKey(KEY)).toBe(`${CONTRACT_HASH}${FIXTURE_KEY_SEPARATOR}${CHANGE_SET_HASH}`);
  });

  it('passes an already-flattened key through unchanged', () => {
    const flat = stubFixtureKey(KEY);
    expect(stubFixtureKey(flat)).toBe(flat);
  });
});

/* -------------------------------------------------------------------------- */
/* Scripted success                                                           */
/* -------------------------------------------------------------------------- */

describe('scripted assessments', () => {
  it('returns scripted assessments verbatim', async () => {
    const assessments: Record<string, Assessment> = { 'AC-1': 'PARTIAL', 'AC-2': 'NOT_ADDRESSED' };
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({ script: stubScripts.assess(assessments) });

    const outcome = await provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome).toStrictEqual({
      ok: true,
      assessments: { 'AC-1': 'PARTIAL', 'AC-2': 'NOT_ADDRESSED' },
      provider: 'STUB',
    });
  });

  it('does not reshape a script that disagrees with the input criteria', async () => {
    // Verbatim means verbatim: a script naming an id the input never asked about, and omitting
    // one it did, is returned as written. Reconciling it here would hide exactly the malformed
    // shapes the chain is supposed to cope with.
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({
      script: stubScripts.assess({ 'AC-9': 'ADDRESSED' }),
    });

    const outcome = await provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.assessments).toStrictEqual({ 'AC-9': 'ADDRESSED' });
    }
  });

  it('carries scripted provenance onto the success', async () => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({
      script: stubScripts.assess(
        { 'AC-1': 'ADDRESSED' },
        {
          provider: 'FORGE_LLM',
          model: 'claude-haiku-5-5',
          usage: { inputTokens: 120, outputTokens: 30 },
        },
      ),
    });

    const outcome = await provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome).toStrictEqual({
      ok: true,
      assessments: { 'AC-1': 'ADDRESSED' },
      provider: 'FORGE_LLM',
      model: 'claude-haiku-5-5',
      usage: { inputTokens: 120, outputTokens: 30 },
    });
  });

  it('applies a uniform assessment to every criterion in the input', async () => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({ script: stubScripts.noneAddressed() });

    const outcome = await provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.assessments).toStrictEqual({
        'AC-1': 'NOT_ADDRESSED',
        'AC-2': 'NOT_ADDRESSED',
      });
    }
  });

  it('freezes the returned assessments so a caller cannot change a later answer', async () => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({ script: stubScripts.allAddressed() });
    const deadline = createDeadline(1_000, 5_000, clock);

    const first = await provider.assess(input(), deadline, CTX);
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(Object.isFrozen(first.assessments)).toBe(true);
    }

    const second = await provider.assess(input(), deadline, CTX);
    expect(second).toStrictEqual(first);
  });
});

/* -------------------------------------------------------------------------- */
/* Scripted failure                                                           */
/* -------------------------------------------------------------------------- */

describe('scripted failure', () => {
  it('surfaces a scripted failure as a CoverageFailure rather than an exception', async () => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({ script: stubScripts.budgetExhausted() });

    const outcome = await provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome).toStrictEqual({ ok: false, reason: 'LLM_BUDGET_EXHAUSTED' });
  });

  it.each([
    ['invalidResponse', stubScripts.invalidResponse(), 'LLM_INVALID_RESPONSE'],
    ['disabled', stubScripts.disabled(), 'LLM_DISABLED'],
    ['budgetExhausted', stubScripts.budgetExhausted(), 'LLM_BUDGET_EXHAUSTED'],
    ['dailyCap', stubScripts.dailyCap(), 'LLM_DAILY_CAP'],
  ] as const)('reports %s as %s', async (_name, script, reason) => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({ script });

    const outcome = await provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome).toStrictEqual({ ok: false, reason });
  });

  it('declines with LLM_INVALID_RESPONSE when nothing was scripted', async () => {
    // An unconfigured stub must never invent a score of 0: that would read as "every criterion
    // addressed" and loosen the Verdict the test thought it was pinning.
    const { clock } = manualClock();
    const provider = createStubCoverageProvider();

    const outcome = await provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome).toStrictEqual({ ok: false, reason: 'LLM_INVALID_RESPONSE' });
  });

  it('rejects with an Error on the THROW script', async () => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({ script: stubScripts.throws('sdk exploded') });

    await expect(
      provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX),
    ).rejects.toThrow('sdk exploded');
  });

  it('rejects with a non-Error value when one is scripted', async () => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({
      script: stubScripts.throws(undefined, 'not an error object'),
    });

    await expect(
      provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX),
    ).rejects.toBe('not an error object');
  });

  it('rejects with a SyntaxError on the MALFORMED_JSON script', async () => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({ script: stubScripts.malformedJson() });

    await expect(
      provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX),
    ).rejects.toThrow(SyntaxError);
  });
});

/* -------------------------------------------------------------------------- */
/* Timeout                                                                    */
/* -------------------------------------------------------------------------- */

describe('timeout simulation', () => {
  it('reports LLM_TIMEOUT without any real time passing', async () => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({ script: stubScripts.timeout() });

    const outcome = await provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome).toStrictEqual({ ok: false, reason: 'LLM_TIMEOUT' });
  });

  it('expires the shared deadline through the onElapse hook', async () => {
    const { clock, advance } = manualClock();
    const deadline = createDeadline(1_000, 5_000, clock);
    const provider = createStubCoverageProvider({
      script: stubScripts.timeout(),
      onElapse: advance,
    });

    expect(deadline.expired()).toBe(false);
    await provider.assess(input(), deadline, CTX);

    // One past whatever was left, so the deadline the scorer and decision chain share is
    // genuinely spent and not merely close (Req 6.4, 11.1).
    expect(deadline.expired()).toBe(true);
    expect(deadline.remainingMs()).toBe(0);
  });

  it('elapses only the scripted amount when one is given', async () => {
    const { clock, advance } = manualClock();
    const deadline = createDeadline(1_000, 5_000, clock);
    const provider = createStubCoverageProvider({
      script: stubScripts.timeout(2_000),
      onElapse: advance,
    });

    await provider.assess(input(), deadline, CTX);

    expect(deadline.remainingMs()).toBe(3_000);
    expect(deadline.expired()).toBe(false);
  });

  it('times out whatever the script says once the deadline is spent', async () => {
    // A real provider handed a zero allotment cannot do better, so a success scripted under an
    // expired deadline would be a fiction the fallback tests could not trust.
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({ script: stubScripts.allAddressed() });

    const outcome = await provider.assess(input(), createDeadline(1_000, 0, clock), CTX);

    expect(outcome).toStrictEqual({ ok: false, reason: 'LLM_TIMEOUT' });
  });

  it('honors a script under an expired deadline when honorDeadline is off', async () => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({
      script: stubScripts.allAddressed(),
      honorDeadline: false,
    });

    const outcome = await provider.assess(input(), createDeadline(1_000, 0, clock), CTX);

    expect(outcome.ok).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Partial results                                                            */
/* -------------------------------------------------------------------------- */

describe('partial results', () => {
  it('omits the first criterion by default', async () => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({ script: stubScripts.missingCriterion() });

    const outcome = await provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.assessments).toStrictEqual({ 'AC-2': 'ADDRESSED' });
    }
  });

  it('omits the named criteria', async () => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({
      script: stubScripts.missingCriterion(['AC-2'], 'PARTIAL'),
    });

    const outcome = await provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.assessments).toStrictEqual({ 'AC-1': 'PARTIAL' });
    }
  });

  it('adds an unsolicited criterion id', async () => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({ script: stubScripts.extraKey() });

    const outcome = await provider.assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.assessments).toStrictEqual({
        'AC-1': 'ADDRESSED',
        'AC-2': 'ADDRESSED',
        [DEFAULT_EXTRA_CRITERION_ID]: 'ADDRESSED',
      });
    }
  });

  it('returns an empty assessment record for an input with no criteria', async () => {
    const { clock } = manualClock();
    const provider = createStubCoverageProvider({ script: stubScripts.allAddressed() });

    const outcome = await provider.assess(
      input({ criteria: [] }),
      createDeadline(1_000, 5_000, clock),
      CTX,
    );

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.assessments).toStrictEqual({});
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Determinism                                                                */
/* -------------------------------------------------------------------------- */

describe('determinism', () => {
  it('returns identical outcomes on repeated calls', async () => {
    const { clock } = manualClock();
    const deadline = createDeadline(1_000, 5_000, clock);
    const provider = createStubCoverageProvider({
      script: stubScripts.assess({ 'AC-1': 'PARTIAL', 'AC-2': 'ADDRESSED' }),
    });

    const outcomes = [
      await provider.assess(input(), deadline, CTX),
      await provider.assess(input(), deadline, CTX),
      await provider.assess(input(), deadline, CTX),
    ];

    expect(outcomes[1]).toStrictEqual(outcomes[0]);
    expect(outcomes[2]).toStrictEqual(outcomes[0]);
    expect(provider.callCount()).toBe(3);
  });

  it('returns identical outcomes for every fault script on repeated calls', async () => {
    const { clock } = manualClock();

    for (const script of STUB_FAULT_SCRIPTS) {
      const provider = createStubCoverageProvider({ script });
      const deadline = createDeadline(1_000, 5_000, clock);

      const first = await provider.assess(input(), deadline, CTX).catch((error: unknown) => error);
      const second = await provider.assess(input(), deadline, CTX).catch((error: unknown) => error);

      if (first instanceof Error) {
        expect(second).toBeInstanceOf(first.constructor);
        expect((second as Error).message).toBe(first.message);
      } else {
        expect(second).toStrictEqual(first);
      }
    }
  });

  it('answers two separately built providers with the same script alike', async () => {
    const { clock } = manualClock();
    const deadline = createDeadline(1_000, 5_000, clock);
    const script = stubScripts.uniform('PARTIAL');

    const left = await createStubCoverageProvider({ script }).assess(input(), deadline, CTX);
    const right = await createStubCoverageProvider({ script }).assess(input(), deadline, CTX);

    expect(right).toStrictEqual(left);
  });
});

/* -------------------------------------------------------------------------- */
/* Keyed fixtures                                                             */
/* -------------------------------------------------------------------------- */

describe('keyed fixtures', () => {
  const fixtures = assessmentFixtures({
    [stubFixtureKey(KEY)]: { 'AC-1': 'ADDRESSED', 'AC-2': 'PARTIAL' },
  });

  it('returns the fixture recorded for a bound key', async () => {
    const { clock } = manualClock();
    const stub = createStubCoverageProvider({ fixtures });

    const outcome = await stub
      .forKey(KEY)
      .assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome).toStrictEqual({
      ok: true,
      assessments: { 'AC-1': 'ADDRESSED', 'AC-2': 'PARTIAL' },
      provider: 'STUB',
    });
  });

  it('falls through to the default script for an unrecorded key', async () => {
    const { clock } = manualClock();
    const stub = createStubCoverageProvider({ fixtures, script: stubScripts.dailyCap() });

    const outcome = await stub
      .forKey({ contractHash: 'c'.repeat(64), changeSetHash: CHANGE_SET_HASH })
      .assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome).toStrictEqual({ ok: false, reason: 'LLM_DAILY_CAP' });
  });

  it('resolves the key through keyOf when no key is bound', async () => {
    const { clock } = manualClock();
    const stub = createStubCoverageProvider({ fixtures, keyOf: () => KEY });

    const outcome = await stub.assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.assessments).toStrictEqual({ 'AC-1': 'ADDRESSED', 'AC-2': 'PARTIAL' });
    }
  });

  it('serves the same fixture to every case that shares a key', async () => {
    const { clock } = manualClock();
    const stub = createStubCoverageProvider({ fixtures });
    const bound = stub.forKey(KEY);
    const deadline = createDeadline(1_000, 5_000, clock);

    const first = await bound.assess(input(), deadline, CTX);
    const second = await bound.assess(input({ changedPaths: ['src/other.ts'] }), deadline, CTX);

    expect(second).toStrictEqual(first);
  });
});

/* -------------------------------------------------------------------------- */
/* Call recording                                                             */
/* -------------------------------------------------------------------------- */

describe('call recording', () => {
  it('records the key, the resolved mode, and the criteria asked about', async () => {
    const { clock } = manualClock();
    const stub = createStubCoverageProvider({
      fixtures: assessmentFixtures({ [stubFixtureKey(KEY)]: { 'AC-1': 'ADDRESSED' } }),
      script: stubScripts.timeout(),
    });

    await stub.forKey(KEY).assess(input(), createDeadline(1_000, 5_000, clock), CTX);
    await stub.assess(input(), createDeadline(1_000, 5_000, clock), CTX);

    expect(stub.calls()).toStrictEqual([
      {
        key: stubFixtureKey(KEY),
        matchedFixture: true,
        mode: 'ASSESS',
        criteriaIds: ['AC-1', 'AC-2'],
        remainingMs: 5_000,
        ctx: CTX,
      },
      {
        key: null,
        matchedFixture: false,
        mode: 'TIMEOUT',
        criteriaIds: ['AC-1', 'AC-2'],
        remainingMs: 5_000,
        ctx: CTX,
      },
    ]);
  });

  it('records a call that rejected', async () => {
    const { clock } = manualClock();
    const stub = createStubCoverageProvider({ script: stubScripts.throws() });

    await expect(
      stub.assess(input(), createDeadline(1_000, 5_000, clock), CTX),
    ).rejects.toThrow();

    expect(stub.callCount()).toBe(1);
  });

  it('forgets recorded calls on reset without changing the script', async () => {
    const { clock } = manualClock();
    const stub = createStubCoverageProvider({ script: stubScripts.allAddressed() });
    const deadline = createDeadline(1_000, 5_000, clock);

    const before = await stub.assess(input(), deadline, CTX);
    stub.reset();
    expect(stub.callCount()).toBe(0);

    const after = await stub.assess(input(), deadline, CTX);
    expect(after).toStrictEqual(before);
    expect(stub.callCount()).toBe(1);
  });

  it('reports kind STUB, which configuration validation rejects in production', () => {
    expect(createStubCoverageProvider().kind).toBe('STUB');
    expect(createStubCoverageProvider().forKey(KEY).kind).toBe('STUB');
  });
});
