/**
 * Sanity tests for the shared action invocation layer (Req 11.1, 16.7, 17.2, 17.6, 22.5).
 *
 * Three claims are worth a test here, and they are the three the module exists for: a caller
 * built on this surface is never human, the budget is the action budget and not the panel's, and
 * nothing leaves through the envelope unredacted. Everything else — the deadline arithmetic, the
 * redaction patterns, the configuration defaults — is tested where it lives.
 *
 * No clock is read: the budget tests drive a counter the test moves by hand.
 */
import { describe, expect, it } from 'vitest';

import { defaultConfiguration } from '../../core/config';
import type { Clock } from '../../core/deadline';
import { DEFAULT_SECRET_PATTERNS } from '../../core/redact';
import { ACTOR_ORIGINS, type DriftConfiguration } from '../../core/types';
import {
  AGENT_CHANNELS,
  actionContextFrom,
  callerFor,
  channelOf,
  fail,
  invalidInput,
  isOk,
  notFoundOnInstallation,
  openActionRequest,
  succeed,
  surfaceFor,
  unauthenticated,
  type ActionLogger,
  type AgentCaller,
  type AgentChannel,
} from './invocation';

const ACCOUNT = '5b10a2844c20165700ede21g';
const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';

const callerOn = (channel: AgentChannel = 'ACTION'): AgentCaller => {
  const caller = callerFor({ accountId: ACCOUNT, channel });

  if (caller === null) {
    throw new Error('fixture: callerFor refused a well-formed context');
  }

  return caller;
};

/** A clock a test moves by hand; the deadline reads nothing else. */
const movableClock = (): { clock: Clock; advance: (ms: number) => void } => {
  let now = 1_000;
  return { clock: () => now, advance: (ms) => void (now += ms) };
};

const silentLogger: ActionLogger = { debug: () => {}, warn: () => {} };

describe('callerFor', () => {
  it('builds an agent caller from the platform context', () => {
    expect(callerFor({ accountId: ACCOUNT, channel: 'MCP' })).toEqual({
      accountId: ACCOUNT,
      origin: 'MCP',
    });
  });

  it('refuses an invocation with no authenticated account', () => {
    expect(callerFor({ channel: 'MCP' })).toBeNull();
    expect(callerFor({ accountId: '   ' })).toBeNull();
    expect(callerFor(null)).toBeNull();
    expect(callerFor(undefined)).toBeNull();
  });

  it('never produces a human origin, whatever the context claims (Req 2.5, 12.4, 17.2)', () => {
    // The one case this module exists to make impossible: an agent declaring itself a human.
    for (const claimed of [...ACTOR_ORIGINS, 'HUMAN', 'human_ui', '', 42, null, undefined, {}]) {
      const caller = callerFor({ accountId: ACCOUNT, channel: claimed });

      expect(caller).not.toBeNull();
      expect(caller?.origin).not.toBe('HUMAN_UI');
      expect(AGENT_CHANNELS).toContain(caller?.origin);
    }
  });

  it('reads an unrecognized channel as ACTION', () => {
    expect(channelOf('PANEL')).toBe('ACTION');
    expect(channelOf(undefined)).toBe('ACTION');
    expect(channelOf('MCP')).toBe('MCP');
    expect(channelOf('ROVO_AGENT')).toBe('ROVO_AGENT');
  });
});

describe('actionContextFrom', () => {
  it('finds the account id wherever Forge exposed it', () => {
    expect(actionContextFrom({ principal: { accountId: ACCOUNT } }).accountId).toBe(ACCOUNT);
    expect(actionContextFrom({ accountId: ACCOUNT }).accountId).toBe(ACCOUNT);
    expect(actionContextFrom({ context: { principal: { accountId: ACCOUNT } } }).accountId).toBe(
      ACCOUNT,
    );
    expect(actionContextFrom(undefined).accountId).toBe('');
  });

  it('takes the channel from the caller, defaulting to ACTION', () => {
    expect(actionContextFrom({ accountId: ACCOUNT }, 'MCP').channel).toBe('MCP');
    expect(actionContextFrom({ accountId: ACCOUNT }).channel).toBe('ACTION');
  });
});

describe('surfaceFor', () => {
  it('maps the MCP channel to the MCP surface and the rest to ACTION', () => {
    expect(surfaceFor(callerOn('MCP'))).toBe('MCP');
    expect(surfaceFor(callerOn('ACTION'))).toBe('ACTION');
    expect(surfaceFor(callerOn('ROVO_AGENT'))).toBe('ACTION');
  });
});

describe('openActionRequest', () => {
  it('uses the action budget, not the panel budget (Req 11.1)', async () => {
    const { clock } = movableClock();
    const cfg = defaultConfiguration();

    for (const channel of AGENT_CHANNELS) {
      const request = await openActionRequest(callerOn(channel), {
        config: () => cfg,
        clock,
        logger: silentLogger,
      });

      expect(request.deadline.budgetMs).toBe(cfg.actionBudgetMs);
      expect(request.deadline.budgetMs).toBe(12_000);
      // The panel gets 20 s; this surface must not quietly take it.
      expect(request.deadline.budgetMs).toBeLessThan(cfg.panelBudgetMs);
      expect(request.degraded).toBe(false);
    }
  });

  it('clamps the action budget to the decision budget', async () => {
    const { clock } = movableClock();
    const cfg: DriftConfiguration = {
      ...defaultConfiguration(),
      decisionBudgetMs: 8_000,
      actionBudgetMs: 12_000,
    };

    const request = await openActionRequest(callerOn('MCP'), { config: () => cfg, clock });

    expect(request.deadline.budgetMs).toBe(8_000);
  });

  it('charges a slow configuration read to the budget rather than extending it (Req 22.6)', async () => {
    const { clock, advance } = movableClock();

    const request = await openActionRequest(callerOn(), {
      config: () => {
        advance(3_000);
        return defaultConfiguration();
      },
      clock,
    });

    expect(request.deadline.budgetMs).toBe(12_000);
    expect(request.deadline.remainingMs()).toBe(9_000);
    expect(request.deadline.elapsedMs()).toBe(3_000);
  });

  it('falls back to the defaults and says so when the configuration cannot be read (Req 11.2)', async () => {
    const { clock } = movableClock();
    const events: string[] = [];

    const request = await openActionRequest(callerOn(), {
      config: () => {
        throw new Error(`secret in the message: ${AWS_KEY}`);
      },
      clock,
      logger: { debug: () => {}, warn: (event) => void events.push(event) },
    });

    expect(request.degraded).toBe(true);
    expect(request.cfg.actionBudgetMs).toBe(defaultConfiguration().actionBudgetMs);
    expect(events).toEqual(['action.config.failed']);
  });

  it('treats a configuration source that answers with nothing as degraded', async () => {
    const { clock } = movableClock();

    const request = await openActionRequest(callerOn(), {
      config: () => null as unknown as DriftConfiguration,
      clock,
      logger: silentLogger,
    });

    expect(request.degraded).toBe(true);
  });
});

describe('the response envelope', () => {
  it('redacts every string on the way out (Req 22.5)', () => {
    const result = succeed(
      {
        criteria: [{ id: 'AC-1', text: `rotate ${AWS_KEY} on deploy` }],
        nested: { note: 'password=hunter2trustno1' },
        counts: [1, 2, 3],
      },
      DEFAULT_SECRET_PATTERNS,
    );

    expect(isOk(result)).toBe(true);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(AWS_KEY);
    expect(serialized).not.toContain('hunter2trustno1');
    expect(serialized).toContain('[REDACTED:API_KEY]');
    expect(serialized).toContain('[REDACTED:PASSWORD]');
    // Structure survives; only the values are replaced.
    expect(result.data.counts).toEqual([1, 2, 3]);
    expect(result.data.criteria[0]?.id).toBe('AC-1');
  });

  it('redacts a failure as well, and never reports a verdict', () => {
    const refused = fail(
      'ENGINE_ERROR',
      `could not reach storage (${AWS_KEY})`,
      { detail: { workItemKey: 'IDG-12' } },
      DEFAULT_SECRET_PATTERNS,
    );

    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).not.toContain(AWS_KEY);
    expect(refused).not.toHaveProperty('data');
    expect(JSON.stringify(refused)).not.toContain('ALLOW');
  });

  it('names every invalid field (Req 16.7)', () => {
    const refused = invalidInput([
      { field: 'workItemKey', message: 'workItemKey is required, for example IDG-123' },
      { field: 'changedPaths', message: 'changedPaths must list at least one file path' },
    ]);

    expect(refused.code).toBe('INVALID_INPUT');
    expect(refused.message).toContain('workItemKey');
    expect(refused.message).toContain('changedPaths');
    expect(refused.fields?.map((entry) => entry.field)).toEqual(['workItemKey', 'changedPaths']);
  });

  it('says "not found on this installation" for a miss (Req 16.6)', () => {
    const refused = notFoundOnInstallation('verdict with that id');

    expect(refused.code).toBe('NOT_FOUND');
    expect(refused.message).toContain('this installation');
  });

  it('refuses an unauthenticated invocation (Req 17.6)', () => {
    expect(unauthenticated().code).toBe('UNAUTHENTICATED');
  });
});
