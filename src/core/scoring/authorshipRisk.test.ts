/**
 * Sanity tests for the Authorship_Risk_Adjuster (Req 8.3, 8.4).
 *
 * The worked examples behind the uplift rule: a human-authored set paying nothing, an
 * agent-authored set paying per marker, the cap at 1.0, and the three defensive readings
 * (unusable uplift, unusable base, `UNAVAILABLE`). The universal statement — that the adjusted
 * score is never below the pre-adjustment score and never above 1, for *every* base and
 * Change_Set — belongs to the property test for Req 8.4 (Property 7, task 4.7); the spot checks
 * here pin the individual rules that property cannot name.
 */

import { describe, expect, it } from 'vitest';

import { normalize, type ChangeSetDraft } from '../changeSet';
import { defaultConfiguration } from '../config';
import type { DriftConfiguration } from '../types';
import {
  adjustAuthorshipRisk,
  adjustDriftScore,
  authorshipRiskAdjuster,
  takesAuthorshipUplift,
} from './authorshipRisk';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const cfg = (overrides: Partial<DriftConfiguration> = {}): DriftConfiguration => ({
  ...defaultConfiguration(),
  ...overrides,
});

/** Default uplift, so one marker costs 0.1. */
const DEFAULT_UPLIFT = defaultConfiguration().authorshipUpliftPerMarker;

/** Ordinary application code: no marker matches any of it. */
const PLAIN_PATHS = ['src/gateway/limit.ts', 'src/gateway/limit.test.ts'];

/** CICD_CONFIG, DEPENDENCY_MANIFEST, AUTH_CODE — three markers, declaration order. */
const THREE_MARKER_PATHS = ['.github/workflows/build.yml', 'package.json', 'src/auth/login.ts'];

const draft = (overrides: ChangeSetDraft = {}): ChangeSetDraft => ({
  workItemKey: 'IDG-12',
  changedPaths: PLAIN_PATHS,
  diffSummary: 'add a per-tenant rate limit',
  commitMessages: ['feat(gateway): add a per-tenant rate limit'],
  authorshipType: 'HUMAN',
  agentOperator: null,
  source: 'PULL_REQUEST',
  ...overrides,
});

const BASES = [0, 0.01, 0.2, 0.4, 0.5, 0.75, 0.99, 1];

/* -------------------------------------------------------------------------- */
/* takesAuthorshipUplift                                                      */
/* -------------------------------------------------------------------------- */

describe('takesAuthorshipUplift', () => {
  it('charges AGENT and MIXED but not HUMAN (Req 8.3)', () => {
    expect(takesAuthorshipUplift('AGENT')).toBe(true);
    expect(takesAuthorshipUplift('MIXED')).toBe(true);
    expect(takesAuthorshipUplift('HUMAN')).toBe(false);
  });

  it('reads an absent type as agent-authored, the tightening direction (Req 11.5)', () => {
    expect(takesAuthorshipUplift(undefined)).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* No uplift                                                                  */
/* -------------------------------------------------------------------------- */

describe('adjustAuthorshipRisk without an uplift', () => {
  it('leaves a HUMAN set untouched even when it carries markers (Req 8.3)', () => {
    const result = adjustAuthorshipRisk(
      0.3,
      draft({ authorshipType: 'HUMAN', changedPaths: THREE_MARKER_PATHS }),
      cfg(),
    );

    expect(result.score).toBe(0.3);
    // The markers are still evidence worth showing on the Verdict; they just cost nothing.
    expect(result.markers).toEqual(['CICD_CONFIG', 'DEPENDENCY_MANIFEST', 'AUTH_CODE']);
  });

  it('leaves an AGENT set with no markers untouched (Req 8.3)', () => {
    const result = adjustAuthorshipRisk(
      0.42,
      draft({ authorshipType: 'AGENT', agentOperator: 'UNRESOLVED' }),
      cfg(),
    );

    expect(result.score).toBe(0.42);
    expect(result.markers).toEqual([]);
  });

  it('leaves the score untouched when the installation configured a zero uplift (Req 9.2)', () => {
    const result = adjustAuthorshipRisk(
      0.5,
      draft({ authorshipType: 'AGENT', changedPaths: THREE_MARKER_PATHS }),
      cfg({ authorshipUpliftPerMarker: 0 }),
    );

    expect(result.score).toBe(0.5);
    expect(result.markers).toHaveLength(3);
  });
});

/* -------------------------------------------------------------------------- */
/* Uplift                                                                     */
/* -------------------------------------------------------------------------- */

describe('adjustAuthorshipRisk with markers on an agent-authored set', () => {
  it('raises the score by the uplift per marker (Req 8.3)', () => {
    const one = adjustAuthorshipRisk(
      0.2,
      draft({ authorshipType: 'AGENT', changedPaths: ['.github/workflows/build.yml'] }),
      cfg(),
    );
    const three = adjustAuthorshipRisk(
      0.2,
      draft({ authorshipType: 'AGENT', changedPaths: THREE_MARKER_PATHS }),
      cfg(),
    );

    expect(one.markers).toEqual(['CICD_CONFIG']);
    expect(one.score).toBeCloseTo(0.2 + DEFAULT_UPLIFT, 10);
    expect(three.markers).toHaveLength(3);
    expect(three.score).toBeCloseTo(0.2 + 3 * DEFAULT_UPLIFT, 10);
  });

  it('charges a MIXED set exactly like an AGENT one (Req 8.3)', () => {
    const agent = adjustAuthorshipRisk(
      0.35,
      draft({ authorshipType: 'AGENT', changedPaths: THREE_MARKER_PATHS }),
      cfg(),
    );
    const mixed = adjustAuthorshipRisk(
      0.35,
      draft({ authorshipType: 'MIXED', changedPaths: THREE_MARKER_PATHS }),
      cfg(),
    );

    expect(mixed).toEqual(agent);
  });

  it('caps the adjusted score at 1.0 (Req 8.3, 8.6)', () => {
    const nearCap = adjustAuthorshipRisk(
      0.95,
      draft({ authorshipType: 'AGENT', changedPaths: THREE_MARKER_PATHS }),
      cfg(),
    );
    const hugeUplift = adjustAuthorshipRisk(
      0,
      draft({ authorshipType: 'AGENT', changedPaths: THREE_MARKER_PATHS }),
      cfg({ authorshipUpliftPerMarker: 10 }),
    );

    expect(nearCap.score).toBe(1);
    expect(hugeUplift.score).toBe(1);
  });

  it('counts a test deletion read from the summary text (Req 8.3)', () => {
    const result = adjustAuthorshipRisk(
      0.1,
      draft({
        authorshipType: 'AGENT',
        changedPaths: ['src/gateway/limit.ts'],
        diffSummary: 'D\tsrc/gateway/limit.test.ts',
      }),
      cfg(),
    );

    expect(result.markers).toEqual(['TEST_DELETION']);
    expect(result.score).toBeCloseTo(0.1 + DEFAULT_UPLIFT, 10);
  });
});

/* -------------------------------------------------------------------------- */
/* Invariants (the examples; Property 7 states them universally)              */
/* -------------------------------------------------------------------------- */

describe('adjustAuthorshipRisk invariants', () => {
  const drafts: ChangeSetDraft[] = [
    draft(),
    draft({ changedPaths: THREE_MARKER_PATHS }),
    draft({ authorshipType: 'AGENT', agentOperator: 'UNRESOLVED' }),
    draft({ authorshipType: 'AGENT', changedPaths: THREE_MARKER_PATHS }),
    draft({ authorshipType: 'MIXED', changedPaths: ['.env.production'] }),
    draft({ authorshipType: 'AGENT', changedPaths: [] }),
  ];

  it('never returns a score below the base, and never above 1 (Req 8.4, 8.6)', () => {
    for (const base of BASES) {
      for (const candidate of drafts) {
        const { score } = adjustAuthorshipRisk(base, candidate, cfg());
        expect(score).toBeGreaterThanOrEqual(base);
        expect(score).toBeLessThanOrEqual(1);
      }
    }
  });

  it('is deterministic across repeated calls and path orderings (Req 8.5)', () => {
    const shuffled = draft({
      authorshipType: 'AGENT',
      changedPaths: [...THREE_MARKER_PATHS].reverse().map((path) => `./${path}`),
    });
    const expected = adjustAuthorshipRisk(
      0.3,
      draft({ authorshipType: 'AGENT', changedPaths: THREE_MARKER_PATHS }),
      cfg(),
    );

    for (let run = 0; run < 5; run += 1) {
      expect(adjustAuthorshipRisk(0.3, shuffled, cfg())).toEqual(expected);
    }
    // A draft and its normalized form score alike: marker detection normalizes what it reads.
    expect(adjustAuthorshipRisk(0.3, normalize(shuffled), cfg())).toEqual(expected);
  });
});

/* -------------------------------------------------------------------------- */
/* Defensive readings                                                         */
/* -------------------------------------------------------------------------- */

describe('adjustAuthorshipRisk on unusable input', () => {
  it('ignores a negative configured uplift rather than lowering the score (Req 8.4)', () => {
    const result = adjustAuthorshipRisk(
      0.6,
      draft({ authorshipType: 'AGENT', changedPaths: THREE_MARKER_PATHS }),
      cfg({ authorshipUpliftPerMarker: -0.5 }),
    );

    expect(result.score).toBe(0.6);
  });

  it('clamps an out-of-range base into [0, 1] (Req 8.6)', () => {
    expect(adjustAuthorshipRisk(-0.2, draft(), cfg()).score).toBe(0);
    expect(adjustAuthorshipRisk(1.4, draft(), cfg()).score).toBe(1);
  });

  it('reads a NaN base as the most restrictive score (Req 11.5)', () => {
    expect(adjustAuthorshipRisk(Number.NaN, draft(), cfg()).score).toBe(1);
  });
});

/* -------------------------------------------------------------------------- */
/* adjustDriftScore and the adjuster object                                   */
/* -------------------------------------------------------------------------- */

describe('adjustDriftScore', () => {
  it('passes UNAVAILABLE through while still reporting markers (Req 8.2, 11.3)', () => {
    const result = adjustDriftScore(
      'UNAVAILABLE',
      draft({ authorshipType: 'AGENT', changedPaths: THREE_MARKER_PATHS }),
      cfg(),
    );

    expect(result.score).toBe('UNAVAILABLE');
    expect(result.markers).toEqual(['CICD_CONFIG', 'DEPENDENCY_MANIFEST', 'AUTH_CODE']);
  });

  it('delegates a numeric score to the adjuster (Req 8.3)', () => {
    const candidate = draft({ authorshipType: 'AGENT', changedPaths: THREE_MARKER_PATHS });

    expect(adjustDriftScore(0.2, candidate, cfg())).toEqual(
      adjustAuthorshipRisk(0.2, candidate, cfg()),
    );
  });
});

describe('authorshipRiskAdjuster', () => {
  it('matches the free function on a normalized Change_Set (Req 8.3)', () => {
    const changeSet = normalize(
      draft({ authorshipType: 'AGENT', changedPaths: THREE_MARKER_PATHS }),
    );

    expect(authorshipRiskAdjuster.adjust(0.45, changeSet, cfg())).toEqual(
      adjustAuthorshipRisk(0.45, changeSet, cfg()),
    );
  });
});
