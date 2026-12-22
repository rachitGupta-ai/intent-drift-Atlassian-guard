/**
 * Sanity tests for the agent-supplied assessment rule (Req 8.4, 17.2).
 *
 * The rule is one line of arithmetic, and the thing worth asserting is the direction: over a grid
 * of app scores and hostile agent inputs, the combined score is never below the app's own. Task
 * 27.3 states the same claim as Property 30 over generated inputs; this is the grid version that
 * runs with the implementation.
 */
import { describe, expect, it } from 'vitest';

import {
  NO_AGENT_COVERAGE,
  combineAgentCoverage,
  combineAgentDriftScore,
  recordAgentCoverage,
  usableScore,
} from './agentCoverage';

const APP_SCORES = [0, 0.1, 0.25, 0.4, 0.5, 0.75, 0.9, 1];
const AGENT_INPUTS: readonly unknown[] = [
  0,
  0.01,
  0.3,
  0.5,
  0.99,
  1,
  -1,
  -0.0001,
  2,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  '0',
  'ADDRESSED',
  null,
  undefined,
  {},
  [],
];

describe('combineAgentCoverage', () => {
  it('is the maximum of the two scores', () => {
    expect(combineAgentCoverage(0.4, 0.9)).toBe(0.9);
    expect(combineAgentCoverage(0.9, 0.4)).toBe(0.9);
    expect(combineAgentCoverage(0.5, 0.5)).toBe(0.5);
  });

  it('never lowers the app score, for any input an agent could send (Req 8.4)', () => {
    for (const appScore of APP_SCORES) {
      for (const agentScore of AGENT_INPUTS) {
        const combined = combineAgentCoverage(appScore, agentScore);

        expect(combined).toBeGreaterThanOrEqual(appScore);
        expect(combined).toBeLessThanOrEqual(1);
      }
    }
  });

  it('ignores an unusable agent assessment rather than reading it as zero', () => {
    for (const agentScore of [Number.NaN, 'ADDRESSED', null, undefined, {}]) {
      expect(combineAgentCoverage(0.6, agentScore)).toBe(0.6);
    }
  });

  it('clamps a hostile out-of-range claim into [0, 1]', () => {
    expect(combineAgentCoverage(0.2, 42)).toBe(1);
    expect(combineAgentCoverage(0.2, -42)).toBe(0.2);
    expect(combineAgentCoverage(-5, 0.3)).toBe(0.3);
  });
});

describe('combineAgentDriftScore', () => {
  it('keeps UNAVAILABLE unavailable: an agent score is never promoted to being the score', () => {
    expect(combineAgentDriftScore('UNAVAILABLE', 0)).toBe('UNAVAILABLE');
    expect(combineAgentDriftScore('UNAVAILABLE', 0.99)).toBe('UNAVAILABLE');
  });

  it('otherwise applies the maximum', () => {
    expect(combineAgentDriftScore(0.3, 0.8)).toBe(0.8);
    expect(combineAgentDriftScore(0.8, 0.3)).toBe(0.8);
  });
});

describe('recordAgentCoverage', () => {
  it('records the agent claim next to the app score, never in place of it', () => {
    expect(recordAgentCoverage(0.4, 0.9)).toEqual({
      appScore: 0.4,
      agentScore: 0.9,
      combined: 0.9,
      raisedByAgent: true,
    });

    expect(recordAgentCoverage(0.9, 0.1)).toEqual({
      appScore: 0.9,
      agentScore: 0.1,
      combined: 0.9,
      raisedByAgent: false,
    });
  });

  it('reports an unusable claim as no claim', () => {
    expect(recordAgentCoverage(0.5, 'ADDRESSED')).toEqual({
      appScore: 0.5,
      agentScore: null,
      combined: 0.5,
      raisedByAgent: false,
    });
  });

  it('never reports a raise when the app had no score', () => {
    expect(recordAgentCoverage('UNAVAILABLE', 0.9)).toEqual({
      appScore: 'UNAVAILABLE',
      agentScore: 0.9,
      combined: 'UNAVAILABLE',
      raisedByAgent: false,
    });
  });
});

describe('usableScore', () => {
  it('admits finite numbers only, clamped', () => {
    expect(usableScore(0.5)).toBe(0.5);
    expect(usableScore(-1)).toBe(0);
    expect(usableScore(9)).toBe(1);
    expect(usableScore('0.5')).toBeNull();
    expect(usableScore(Number.NaN)).toBeNull();
  });
});

describe('NO_AGENT_COVERAGE', () => {
  it('is what the four actions record today: no agent-supplied assessment at all', () => {
    expect(NO_AGENT_COVERAGE).toBeNull();
  });
});
