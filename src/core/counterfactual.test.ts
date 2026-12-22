/**
 * Sanity tests for the Counterfactual_Analyzer (Req 25).
 *
 * Every scenario builds its original Verdict with the real pipeline, `computeDriftScore` then
 * `decide`, so the analyzer is exercised on the Verdicts the app would actually produce. The
 * property tests (Properties 35 and 36) and the edge-case suite arrive in tasks 38.2 to 38.4; this
 * file only pins the main shapes of the result.
 */

import { describe, expect, it } from 'vitest';

import { detectRiskMarkers, normalize } from './changeSet';
import { defaultConfiguration } from './config';
import { withContentHash } from './contractHash';
import { decide } from './decisionEngine';
import { analyzePathToAllow, type CounterfactualRequest, type PathToAllow } from './counterfactual';
import { matchPolicyRules, protectedAreaHit } from './policy';
import { computeDriftScore } from './scoring/driftScorer';
import { scoreScopeMismatch } from './scoring/scope';
import type {
  ChangeSet,
  ComponentKey,
  ComponentResult,
  DriftConfiguration,
  IntentContract,
  PolicyRule,
  ProtectedArea,
  ReasonCode,
  Verdict,
} from './types';
import { COMPLETENESS_CATEGORIES } from './types';

const AT = '2026-02-01T10:00:00.000Z';

const contractOf = (over: Partial<IntentContract> = {}): IntentContract =>
  withContentHash({
    workItemKey: 'IDG-1',
    version: 1,
    contentHash: '',
    status: 'OK',
    intentSources: [],
    acceptanceCriteria: [],
    declaredAreas: [{ kind: 'PATH_GLOB', value: 'src/app/**', sourceRef: 'jira:IDG-1' }],
    dependencies: [],
    goals: [],
    priorDecisionRecordIds: [],
    contextCompleteness: {
      categories: Object.fromEntries(
        COMPLETENESS_CATEGORIES.map((category) => [
          category,
          { state: 'RETRIEVED' as const, reason: null },
        ]),
      ) as IntentContract['contextCompleteness']['categories'],
      partial: false,
    },
    assembledAt: AT,
    ...over,
  });

const changeSetOf = (changedPaths: string[], diffSummary = 'update files'): ChangeSet =>
  normalize({
    workItemKey: 'IDG-1',
    changedPaths,
    diffSummary,
    commitMessages: ['chore: update files'],
    authorshipType: 'HUMAN',
    agentOperator: null,
    source: 'PULL_REQUEST',
  });

interface Setup {
  readonly cfg?: DriftConfiguration;
  readonly contract?: IntentContract;
  readonly paths: string[];
  readonly diffSummary?: string;
  /** Held component values; scope is computed from the paths like the real scorer does. */
  readonly criteria?: number;
  readonly blast?: number;
  readonly policyRules?: PolicyRule[];
  readonly protectedAreas?: ProtectedArea;
  readonly blastTeamCount?: number;
  readonly decision?: { engineError?: boolean; budgetExceeded?: boolean };
}

/** Runs the real pipeline over `setup` and returns the analyzer's request and its Verdict. */
const requestFor = (setup: Setup): { request: CounterfactualRequest; verdict: Verdict } => {
  const cfg = setup.cfg ?? defaultConfiguration();
  const contract = setup.contract ?? contractOf();
  const changeSet = changeSetOf(setup.paths, setup.diffSummary);
  const policyRules = setup.policyRules ?? [];
  const protectedAreas = setup.protectedAreas ?? { globs: [] };
  const blastTeamCount = setup.blastTeamCount ?? 0;

  const components: Record<ComponentKey, ComponentResult> = {
    scope: scoreScopeMismatch(contract, changeSet),
    criteria: { value: setup.criteria ?? 0 },
    blast: { value: setup.blast ?? 0 },
  };
  const score = computeDriftScore(components, changeSet, cfg);

  const verdict = decide({
    contract,
    changeSet,
    cfg,
    scoreResult: { ...score, components },
    policyMatches: matchPolicyRules(changeSet, policyRules).matches,
    protectedAreaHit: protectedAreaHit(changeSet, protectedAreas),
    calibrationMode: false,
    blastTeamCount,
    verdictId: 'v-1',
    createdAt: AT,
    surface: 'PANEL',
    ...setup.decision,
  });

  return {
    verdict,
    request: {
      contract,
      changeSet,
      original: verdict,
      cfg,
      policyRules,
      protectedAreas,
      recorded: verdict.componentScores,
      blastTeamCount,
      calibrationMode: false,
    },
  };
};

const alternativesOf = (result: PathToAllow) => {
  if (result.status !== 'ALTERNATIVES') {
    throw new Error(`expected ALTERNATIVES, got ${result.status}`);
  }
  return result;
};

describe('analyzePathToAllow', () => {
  it('is NOT_APPLICABLE for an ALLOW Verdict', () => {
    const { request, verdict } = requestFor({ paths: ['src/app/a.ts'] });

    expect(verdict.action).toBe('ALLOW');
    expect(analyzePathToAllow(request)).toEqual({ status: 'NOT_APPLICABLE' });
  });

  it('finds the out-of-scope paths whose removal lowers an ASK to ALLOW', () => {
    const { request, verdict } = requestFor({
      paths: ['src/app/ok.ts', 'src/other/one.ts', 'src/other/two.ts'],
      criteria: 0.3,
      blast: 0.3,
    });
    expect(verdict.action).toBe('ASK');

    const result = alternativesOf(analyzePathToAllow(request));

    expect(result.held).toEqual(['criteria', 'blast']);
    expect(result.truncatedCandidates).toBe(false);
    // Either single path suffices, so no two-path set is returned (minimality), and equal scores
    // fall back to lexicographic order.
    expect(result.alternatives.map((alternative) => alternative.removedPaths)).toEqual([
      ['src/other/one.ts'],
      ['src/other/two.ts'],
    ]);
    for (const alternative of result.alternatives) {
      expect(alternative.action).toBe('ALLOW');
      expect(alternative.reachesAllow).toBe(true);
      expect(alternative.remainingPathCount).toBe(2);
    }
  });

  it('lowers a protected-area BLOCK by removing the protected path', () => {
    const { request, verdict } = requestFor({ paths: ['src/app/ok.ts', 'manifest.yml'] });
    expect(verdict.action).toBe('BLOCK');
    expect(verdict.decidingRule).toBe('PROTECTED_AREA');

    const result = alternativesOf(analyzePathToAllow(request));

    expect(result.alternatives).toHaveLength(1);
    expect(result.alternatives[0]).toMatchObject({
      removedPaths: ['manifest.yml'],
      action: 'ALLOW',
      remainingPathCount: 1,
    });
  });

  it('returns NO_PATH_TO_ALLOW with the deciding rule when the blast-radius floor binds', () => {
    const { request, verdict } = requestFor({
      paths: ['src/app/ok.ts', 'src/other/one.ts'],
      blastTeamCount: 3,
    });
    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe('BLAST_RADIUS_FLOOR');

    const result = analyzePathToAllow(request);

    expect(result).toEqual({
      status: 'NO_PATH_TO_ALLOW',
      held: ['criteria', 'blast'],
      decidingRule: 'BLAST_RADIUS_FLOOR',
      reasonCodes: verdict.reasonCodes,
    });
  });

  it('never empties the change: a single out-of-scope path has no alternative', () => {
    const { request, verdict } = requestFor({ paths: ['src/other/only.ts'], criteria: 0.5 });
    expect(verdict.action).not.toBe('ALLOW');

    expect(analyzePathToAllow(request).status).toBe('NO_PATH_TO_ALLOW');
  });

  it.each<[string, Setup, ReasonCode]>([
    ['ENGINE_ERROR', { paths: ['src/other/a.ts', 'src/app/b.ts'], decision: { engineError: true } }, 'ENGINE_ERROR'],
    [
      'DECISION_TIMEOUT',
      { paths: ['src/other/a.ts', 'src/app/b.ts'], decision: { budgetExceeded: true } },
      'DECISION_TIMEOUT',
    ],
    [
      'INSUFFICIENT_INTENT',
      {
        paths: ['src/other/a.ts', 'src/app/b.ts'],
        contract: contractOf({ status: 'INSUFFICIENT_INTENT' }),
      },
      'INSUFFICIENT_INTENT',
    ],
  ])('returns NO_PATH_TO_ALLOW without searching for %s', (_name, setup, code) => {
    const { request, verdict } = requestFor(setup);
    expect(verdict.reasonCodes).toContain(code);

    expect(analyzePathToAllow(request)).toMatchObject({
      status: 'NO_PATH_TO_ALLOW',
      decidingRule: verdict.decidingRule,
    });
  });

  it('returns NO_PATH_TO_ALLOW for a SCORE_UNAVAILABLE Verdict', () => {
    // Every component excluded: no declared areas, and both held components excluded.
    const { request, verdict } = requestFor({
      paths: ['src/other/a.ts', 'src/other/b.ts'],
      contract: contractOf({ declaredAreas: [] }),
    });
    const excluded = { value: 'EXCLUDED' as const, reason: 'SCORE_UNAVAILABLE' as const };
    const original: Verdict = {
      ...verdict,
      action: 'ASK',
      driftScore: 'UNAVAILABLE',
      reasonCodes: ['SCORE_UNAVAILABLE'],
      decidingRule: 'SCORE_UNAVAILABLE',
      componentScores: { scope: excluded, criteria: excluded, blast: excluded },
    };

    expect(analyzePathToAllow({ ...request, original, recorded: original.componentScores })).toEqual({
      status: 'NO_PATH_TO_ALLOW',
      held: ['criteria', 'blast'],
      decidingRule: 'SCORE_UNAVAILABLE',
      reasonCodes: ['SCORE_UNAVAILABLE'],
    });
  });

  it('removes a path matched by a DENY rule', () => {
    const { request, verdict } = requestFor({
      paths: ['src/app/ok.ts', 'src/app/secret/key.ts'],
      policyRules: [{ id: 'no-secret', pattern: 'src/app/secret/**', action: 'DENY' }],
    });
    expect(verdict.action).toBe('BLOCK');

    const result = alternativesOf(analyzePathToAllow(request));

    expect(result.alternatives[0]).toMatchObject({
      removedPaths: ['src/app/secret/key.ts'],
      action: 'ALLOW',
    });
  });

  it('flags truncatedCandidates when more than 12 candidates exist', () => {
    const outOfScope = Array.from(
      { length: 13 },
      (_, index) => `src/other/f${String(index).padStart(2, '0')}.ts`,
    );
    const inScope = Array.from({ length: 18 }, (_, index) => `src/app/g${index}.ts`);
    // Scope only: 13/31 is ASK, and removing any two out-of-scope paths (11/29) reaches ALLOW.
    const { request, verdict } = requestFor({
      cfg: { ...defaultConfiguration(), disabledComponents: ['criteria', 'blast'] },
      paths: [...inScope, ...outOfScope],
    });
    expect(verdict.action).toBe('ASK');

    const result = alternativesOf(analyzePathToAllow(request));

    expect(result.truncatedCandidates).toBe(true);
    expect(result.alternatives[0]?.removedPaths).toEqual(['src/other/f00.ts', 'src/other/f01.ts']);
    // The 13th candidate lies beyond the search bound.
    for (const alternative of result.alternatives) {
      expect(alternative.removedPaths).not.toContain('src/other/f12.ts');
    }
  });

  it('is deterministic, independent of path order, and leaves its input unchanged', () => {
    const { request } = requestFor({
      paths: ['src/app/ok.ts', 'src/other/one.ts', 'src/other/two.ts', 'manifest.yml'],
      criteria: 0.3,
      blast: 0.3,
    });
    const before = JSON.stringify(request);
    const reversed: CounterfactualRequest = {
      ...request,
      changeSet: {
        ...request.changeSet,
        changedPaths: [...request.changeSet.changedPaths].reverse(),
      },
    };

    const first = analyzePathToAllow(request);

    expect(analyzePathToAllow(request)).toEqual(first);
    expect(analyzePathToAllow(reversed)).toEqual(first);
    expect(JSON.stringify(request)).toBe(before);
  });
});

/* -------------------------------------------------------------------------- */
/* Edge cases (task 38.4; Req 25.7, 25.9, 25.10, 25.11, 25.18)                */
/* -------------------------------------------------------------------------- */

const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
};

describe('analyzePathToAllow edge cases', () => {
  it('lowers a BLOCK to a less restrictive, non-ALLOW action when the protected path is removed', () => {
    // Removing manifest.yml clears the protected-area BLOCK, but the out-of-scope paths and the
    // held criteria score still leave the change at ASK: an improvement that is not ALLOW.
    const { request, verdict } = requestFor({
      paths: ['src/app/ok.ts', 'src/other/one.ts', 'src/other/two.ts', 'manifest.yml'],
      criteria: 0.6,
      blast: 0.6,
    });
    expect(verdict.action).toBe('BLOCK');
    expect(verdict.decidingRule).toBe('PROTECTED_AREA');

    const result = alternativesOf(analyzePathToAllow(request));

    expect(result.alternatives.length).toBeGreaterThan(0);
    for (const alternative of result.alternatives) {
      expect(alternative.removedPaths).toContain('manifest.yml');
      expect(alternative.action).not.toBe('BLOCK');
      expect(alternative.reachesAllow).toBe(alternative.action === 'ALLOW');
      expect(alternative.remainingPathCount).toBeGreaterThanOrEqual(1);
    }
    expect(result.alternatives[0]?.removedPaths).toEqual(['manifest.yml']);
    expect(result.alternatives[0]?.action).toBe('ASK');
    expect(result.alternatives[0]?.reachesAllow).toBe(false);
  });

  it('needs every DENY-matched path removed when two paths match the rule', () => {
    const { request, verdict } = requestFor({
      paths: ['src/app/ok.ts', 'src/app/secret/a.ts', 'src/app/secret/b.ts'],
      policyRules: [{ id: 'no-secret', pattern: 'src/app/secret/**', action: 'DENY' }],
    });
    expect(verdict.action).toBe('BLOCK');

    const result = alternativesOf(analyzePathToAllow(request));

    // Removing only one of the two still leaves a DENY match, so only the pair qualifies.
    expect(result.alternatives).toHaveLength(1);
    expect(result.alternatives[0]).toMatchObject({
      removedPaths: ['src/app/secret/a.ts', 'src/app/secret/b.ts'],
      action: 'ALLOW',
      remainingPathCount: 1,
    });
  });

  it('keeps the blast-radius floor binding in every candidate and names the deciding rule', () => {
    // Plenty of removable out-of-scope paths exist, but the held blast count floors every rescore.
    const { request, verdict } = requestFor({
      paths: ['src/app/ok.ts', 'src/other/one.ts', 'src/other/two.ts', 'src/other/three.ts'],
      blastTeamCount: 3,
    });
    expect(verdict.action).toBe('ASK');
    expect(verdict.decidingRule).toBe('BLAST_RADIUS_FLOOR');

    expect(analyzePathToAllow(request)).toEqual({
      status: 'NO_PATH_TO_ALLOW',
      held: ['criteria', 'blast'],
      decidingRule: 'BLAST_RADIUS_FLOOR',
      reasonCodes: verdict.reasonCodes,
    });
  });

  it('returns NO_PATH_TO_ALLOW without searching for NO_LINKED_INTENT', () => {
    const paths = ['src/app/ok.ts', 'src/other/one.ts', 'src/other/two.ts'];
    const base = requestFor({ paths, criteria: 0.3, blast: 0.3 });
    const unlinked: ChangeSet = { ...base.request.changeSet, workItemKey: '' };
    const verdict = decide({
      contract: base.request.contract,
      changeSet: unlinked,
      cfg: base.request.cfg,
      scoreResult: {
        driftScore: base.verdict.driftScore,
        components: {
          scope: scoreScopeMismatch(base.request.contract, unlinked),
          criteria: { value: 0.3 },
          blast: { value: 0.3 },
        },
      },
      policyMatches: [],
      protectedAreaHit: false,
      calibrationMode: false,
      blastTeamCount: 0,
      verdictId: 'v-1',
      createdAt: AT,
      surface: 'PANEL',
    });
    expect(verdict.reasonCodes).toContain('NO_LINKED_INTENT');

    const request: CounterfactualRequest = {
      ...base.request,
      changeSet: unlinked,
      original: verdict,
      recorded: verdict.componentScores,
    };

    expect(analyzePathToAllow(request)).toEqual({
      status: 'NO_PATH_TO_ALLOW',
      held: ['criteria', 'blast'],
      decidingRule: verdict.decidingRule,
      reasonCodes: verdict.reasonCodes,
    });
    // The same paths do have an alternative under a healthy ASK, so the answer above is the
    // reason code, not an empty search.
    expect(analyzePathToAllow(base.request).status).toBe('ALTERNATIVES');
  });

  it.each<[string, Partial<Setup>]>([
    ['ENGINE_ERROR', { decision: { engineError: true } }],
    ['DECISION_TIMEOUT', { decision: { budgetExceeded: true } }],
    ['INSUFFICIENT_INTENT', { contract: contractOf({ status: 'INSUFFICIENT_INTENT' }) }],
  ])('skips the search for %s even though a healthy ASK on the same paths has alternatives', (_n, extra) => {
    const paths = ['src/app/ok.ts', 'src/other/one.ts', 'src/other/two.ts'];
    const healthy = requestFor({ paths, criteria: 0.3, blast: 0.3 });
    expect(analyzePathToAllow(healthy.request).status).toBe('ALTERNATIVES');

    const degraded = requestFor({ paths, criteria: 0.3, blast: 0.3, ...extra });
    const result = analyzePathToAllow(degraded.request);

    expect(result.status).toBe('NO_PATH_TO_ALLOW');
    expect(result).not.toHaveProperty('alternatives');
  });

  it('does not set truncatedCandidates for exactly 12 candidates, and sets it for 13', () => {
    const inScope = Array.from({ length: 18 }, (_, index) => `src/app/g${index}.ts`);
    const outOf = (count: number): string[] =>
      Array.from({ length: count }, (_, index) => `src/other/f${String(index).padStart(2, '0')}.ts`);
    const cfg = { ...defaultConfiguration(), disabledComponents: ['criteria', 'blast'] as ComponentKey[] };

    const twelve = analyzePathToAllow(requestFor({ cfg, paths: [...inScope, ...outOf(12)] }).request);
    const thirteen = analyzePathToAllow(requestFor({ cfg, paths: [...inScope, ...outOf(13)] }).request);

    expect(twelve.status === 'ALTERNATIVES' && twelve.truncatedCandidates).toBe(false);
    expect(thirteen.status === 'ALTERNATIVES' && thirteen.truncatedCandidates).toBe(true);
  });

  it('never removes every changed path, even when every path is a candidate', () => {
    const paths = ['src/other/a.ts', 'src/other/b.ts', 'src/other/c.ts'];
    const { request, verdict } = requestFor({ paths, criteria: 0.5, blast: 0.5 });
    expect(verdict.action).not.toBe('ALLOW');

    const result = analyzePathToAllow(request);

    if (result.status === 'ALTERNATIVES') {
      for (const alternative of result.alternatives) {
        expect(alternative.removedPaths.length).toBeLessThan(paths.length);
        expect(alternative.remainingPathCount).toBeGreaterThanOrEqual(1);
      }
    } else {
      expect(result.status).toBe('NO_PATH_TO_ALLOW');
    }
  });

  it('gives NO_PATH_TO_ALLOW for a one-path protected change, which cannot be emptied', () => {
    const { request, verdict } = requestFor({ paths: ['manifest.yml'] });
    expect(verdict.action).toBe('BLOCK');

    expect(analyzePathToAllow(request)).toMatchObject({
      status: 'NO_PATH_TO_ALLOW',
      decidingRule: 'PROTECTED_AREA',
    });
  });

  it('does not mutate deeply frozen inputs and leaves the stored Verdict unchanged', () => {
    const { request } = requestFor({
      paths: ['src/app/ok.ts', 'src/other/one.ts', 'src/other/two.ts', 'manifest.yml'],
      criteria: 0.3,
      blast: 0.3,
      policyRules: [{ id: 'no-two', pattern: 'src/other/two.ts', action: 'DENY' }],
    });
    const before = JSON.stringify(request);
    const frozen = deepFreeze(JSON.parse(before) as CounterfactualRequest);

    // A mutation of any frozen structure throws in strict mode (ES modules are strict).
    const result = analyzePathToAllow(frozen);

    expect(result.status).toBe('ALTERNATIVES');
    expect(JSON.stringify(frozen)).toBe(before);
    expect(result).toEqual(analyzePathToAllow(request));
  });
});

/* -------------------------------------------------------------------------- */
/* Risk-marker-dependent Policy_Rules (task 38.5; Req 25.4, 25.6, 25.12)      */
/* -------------------------------------------------------------------------- */

describe('analyzePathToAllow with Policy_Rules that depend on Agent_Risk_Markers', () => {
  it('lifts an @risk DENY once the removed path takes its marker away, as the real decision would', () => {
    const paths = ['src/app/ok.ts', '.github/workflows/ci.yml'];
    const { request, verdict } = requestFor({
      paths,
      policyRules: [{ id: 'no-cicd', pattern: '@risk/CICD_CONFIG', action: 'DENY' }],
    });

    expect(detectRiskMarkers(request.changeSet)).toEqual(['CICD_CONFIG']);
    expect(verdict.action).toBe('BLOCK');
    expect(verdict.decidingRule).toBe('POLICY_DENY:no-cicd');

    const result = alternativesOf(analyzePathToAllow(request));

    expect(result.alternatives[0]).toMatchObject({
      removedPaths: ['.github/workflows/ci.yml'],
      remainingPathCount: 1,
      action: 'ALLOW',
      reachesAllow: true,
    });

    // The same chain, fed the inputs the real decision would take for the remaining change: the
    // markers are those of the remaining paths, so the rule no longer matches.
    const remaining = changeSetOf(['src/app/ok.ts']);
    const markers = detectRiskMarkers(remaining);
    const replay = decide({
      contract: request.contract,
      changeSet: remaining,
      cfg: request.cfg,
      scoreResult: {
        ...computeDriftScore(
          {
            scope: scoreScopeMismatch(request.contract, remaining),
            criteria: { value: 0 },
            blast: { value: 0 },
          },
          remaining,
          request.cfg,
        ),
        components: {
          scope: scoreScopeMismatch(request.contract, remaining),
          criteria: { value: 0 },
          blast: { value: 0 },
        },
      },
      policyMatches: matchPolicyRules(remaining, request.policyRules, { riskMarkers: markers }).matches,
      protectedAreaHit: protectedAreaHit(remaining, request.protectedAreas),
      calibrationMode: false,
      blastTeamCount: 0,
      verdictId: 'v-1',
      createdAt: AT,
      surface: 'PANEL',
    });

    expect(markers).toEqual([]);
    expect(replay.action).toBe('ALLOW');
    expect(result.alternatives[0]?.driftScore).toEqual(replay.driftScore);
  });

  it('keeps a marker that survives the removal, so the @risk rule still binds', () => {
    // Two marker files: removing one leaves the other, and CICD_CONFIG is still detected.
    const { request, verdict } = requestFor({
      paths: ['src/app/ok.ts', '.github/workflows/a.yml', '.github/workflows/b.yml'],
      policyRules: [{ id: 'no-cicd', pattern: '@risk/CICD_CONFIG', action: 'DENY' }],
    });
    expect(verdict.action).toBe('BLOCK');

    const result = alternativesOf(analyzePathToAllow(request));

    // Only the removal of both workflow files clears the marker and the DENY.
    expect(result.alternatives).toHaveLength(1);
    expect(result.alternatives[0]?.removedPaths).toEqual([
      '.github/workflows/a.yml',
      '.github/workflows/b.yml',
    ]);
    expect(result.alternatives[0]?.action).toBe('ALLOW');
  });

  it('keeps TEST_DELETION, which is read from the held summary and never from a path', () => {
    const paths = ['src/app/ok.ts', 'src/other/one.ts'];
    const diffSummary = 'removed the flaky test src/app/ok.test.ts';
    const { request, verdict } = requestFor({
      paths,
      diffSummary,
      policyRules: [{ id: 'no-test-removal', pattern: '@risk/TEST_DELETION', action: 'DENY' }],
    });

    expect(detectRiskMarkers(request.changeSet)).toContain('TEST_DELETION');
    expect(verdict.action).toBe('BLOCK');
    expect(verdict.decidingRule).toBe('POLICY_DENY:no-test-removal');

    // No removal of paths can clear the marker, so the DENY stays in every candidate.
    expect(analyzePathToAllow(request)).toMatchObject({
      status: 'NO_PATH_TO_ALLOW',
      held: ['criteria', 'blast'],
      decidingRule: 'POLICY_DENY:no-test-removal',
    });
  });
});
