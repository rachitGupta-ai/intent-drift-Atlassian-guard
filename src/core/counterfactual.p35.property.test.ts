/**
 * Property 35: Path_To_Allow is sound, improving, minimal, and bounded (Req 25).
 *
 * Design statement: *for any* ASK or BLOCK Verdict, every alternative `analyzePathToAllow` returns
 * (a) reproduces its reported Drift_Score and action when the decision chain is applied to the
 * Change_Set without its removed paths, with Criteria_Coverage and Blast_Radius held at their
 * recorded values (soundness); (b) is strictly less restrictive than the original action, and no
 * proper subset of its removed paths reaches an action at most as restrictive (improvement and
 * minimality); and (c) stays within the search bounds: at most 3 alternatives, each of 1 to 3
 * removed paths drawn from at most 12 flagged candidates in lexicographic order, with at least one
 * changed path left.
 * **Validates: Requirements 25.1, 25.2, 25.4, 25.5, 25.6, 25.7, 25.8, 25.9, 25.11, 25.12, 25.13**
 *
 * ## The reference
 *
 * The expected result is built here, not read back from the analyzer. {@link referenceAnalysis}
 * enumerates *every* removal set of 1 to 3 candidates (never all paths), scores each one, and calls
 * `decide` directly. Three things are stated independently of `counterfactual.ts`:
 *
 * - **Candidates** are flagged by predicates over the generator's own path vocabulary (a directory
 *   prefix for each Declared_Area, Protected_Area and DENY rule, and a fixed list of marker files),
 *   not by the scope component's detail or `detectRiskMarkers`. A separate example test pins that
 *   the marker list agrees with `detectRiskMarkers`, so the vocabulary cannot drift silently.
 * - **The Scope_Mismatch value** is the share of remaining paths outside every declared prefix,
 *   computed by hand. Likewise the Protected_Area hit.
 * - **Minimality and ordering** are applied by brute force over all proper subsets and a plain
 *   comparator, rather than through the analyzer's `evaluated` map.
 *
 * Drift_Score arithmetic (`computeDriftScore`), Policy_Rule matching (`matchPolicyRules`), and the
 * chain (`decide`) are the real functions: they are the building blocks Req 25.6 says the analyzer
 * must apply, and their own properties live elsewhere.
 *
 * Scenarios cover ALLOW, ASK and BLOCK originals, held components that are numbers or EXCLUDED,
 * all three Authorship_Types, DENY and REQUIRE_APPROVAL rules over paths and over the `risk`
 * attribute, configured Protected_Areas, the blast-radius floor, Calibration_Mode, degraded
 * originals (engine error, spent budget), and changes wide enough to overflow the 12-candidate
 * bound.
 *
 * Run budget: 100 cases. Each case evaluates at most 298 removal sets twice (analyzer and
 * reference), which is a few milliseconds of pure arithmetic, so the plan's minimum is affordable.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { detectRiskMarkers, normalize } from './changeSet';
import { defaultConfiguration } from './config';
import { withContentHash } from './contractHash';
import { analyzePathToAllow, type CounterfactualRequest, type PathToAllow } from './counterfactual';
import { decide } from './decisionEngine';
import { matchPolicyRules, protectedAreaHit } from './policy';
import { computeDriftScore } from './scoring/driftScorer';
import { scoreScopeMismatch } from './scoring/scope';
import {
  COMPLETENESS_CATEGORIES,
  EXCLUDED,
  type ChangeSet,
  type ComponentKey,
  type ComponentResult,
  type DriftConfiguration,
  type DriftScoreValue,
  type IntentContract,
  type PolicyRule,
  type ProtectedArea,
  type Verdict,
  type VerdictAction,
} from './types';

// Feature: intent-drift-guard, Property 35: Path_To_Allow is sound, improving, minimal, and bounded

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

const AT = '2026-02-01T10:00:00.000Z';

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                 */
/* -------------------------------------------------------------------------- */

/** Files that carry exactly one Agent_Risk_Marker; pinned against `detectRiskMarkers` below. */
const MARKER_FILES = [
  '.github/workflows/ci.yml',
  'package.json',
  '.env',
  'src/app/auth/login.ts',
] as const;

/** A path that is in scope under the narrowest Declared_Area set and carries no marker. */
const inScopePath = (index: number): string => `src/app/n${index}.ts`;

/** Paths that are out of scope under every scenario (never under `src/app/`). */
const OUT_OF_SCOPE_DIRS = ['ext', 'build', 'src/secret', 'docs'] as const;

const outOfScopePath = (dir: string, index: number): string => `${dir}/n${index}.ts`;

/** One scenario's world, from which every expectation is derived. */
interface World {
  /** Directory prefixes the contract declares, each ending in `/` (`src/app/**` and friends). */
  readonly declaredPrefixes: readonly string[];
  /** Prefix covered by a configured Protected_Area, or null when none is configured. */
  readonly protectedPrefix: string | null;
  /** Prefix covered by a DENY path rule, or null when no such rule exists. */
  readonly denyPrefix: string | null;
  readonly policyRules: readonly PolicyRule[];
  readonly protectedAreas: ProtectedArea;
}

/* -------------------------------------------------------------------------- */
/* Independent candidate predicates (Req 25.7)                                */
/* -------------------------------------------------------------------------- */

const isFlagged = (world: World, path: string): boolean =>
  !world.declaredPrefixes.some((prefix) => path.startsWith(prefix)) ||
  path === 'manifest.yml' ||
  (world.protectedPrefix !== null && path.startsWith(world.protectedPrefix)) ||
  (world.denyPrefix !== null && path.startsWith(world.denyPrefix)) ||
  (MARKER_FILES as readonly string[]).includes(path);

const touchesProtectedArea = (world: World, paths: readonly string[]): boolean =>
  paths.some(
    (path) =>
      path === 'manifest.yml' ||
      (world.protectedPrefix !== null && path.startsWith(world.protectedPrefix)),
  );

/* -------------------------------------------------------------------------- */
/* The reference                                                              */
/* -------------------------------------------------------------------------- */

const RANK: Readonly<Record<VerdictAction, number>> = { ALLOW: 0, ASK: 1, BLOCK: 2 };

/** `'UNAVAILABLE'` is the most restrictive reading of a score (Req 11.3). */
const scoreKey = (score: DriftScoreValue): number =>
  typeof score === 'number' ? score : Number.POSITIVE_INFINITY;

interface Outcome {
  readonly verdict: Verdict;
  readonly remaining: readonly string[];
}

/** Every subset of `items` with 1 to `max` members, in index order. */
const subsetsUpTo = <T>(items: readonly T[], max: number): T[][] => {
  const out: T[][] = [];
  const total = 1 << items.length;

  for (let mask = 1; mask < total; mask += 1) {
    const subset = items.filter((_, index) => (mask & (1 << index)) !== 0);

    if (subset.length <= max) {
      out.push(subset);
    }
  }

  return out;
};

/** The Verdict the chain gives `request.changeSet` with `removed` taken out, from first principles. */
const decideWithout = (
  request: CounterfactualRequest,
  world: World,
  allPaths: readonly string[],
  removed: readonly string[],
): Outcome => {
  const remaining = allPaths.filter((path) => !removed.includes(path));
  const changeSet: ChangeSet = { ...request.changeSet, changedPaths: remaining };

  const unmatched = remaining.filter(
    (path) => !world.declaredPrefixes.some((prefix) => path.startsWith(prefix)),
  ).length;

  const components = {
    scope: { value: unmatched / remaining.length } as ComponentResult,
    criteria: heldComponent(request, 'criteria'),
    blast: heldComponent(request, 'blast'),
  };

  const score = computeDriftScore(components, changeSet, request.cfg);

  const verdict = decide({
    contract: request.contract,
    changeSet,
    cfg: request.cfg,
    scoreResult: { ...score, components },
    // The real decision matches rules against the markers of the change it decides, so the
    // reference re-detects them from the remaining paths rather than reusing the original's.
    policyMatches: matchPolicyRules(changeSet, request.policyRules, {
      riskMarkers: detectRiskMarkers(changeSet),
    }).matches,
    protectedAreaHit: touchesProtectedArea(world, remaining),
    calibrationMode: request.calibrationMode,
    blastTeamCount: request.blastTeamCount,
    verdictId: request.original.id,
    createdAt: request.original.createdAt,
    surface: request.original.surface,
    preflight: request.original.preflight,
  });

  return { verdict, remaining };
};

/** The recorded component as an in-memory result (Req 25.5). */
const heldComponent = (request: CounterfactualRequest, key: 'criteria' | 'blast'): ComponentResult => {
  const recorded = request.recorded[key];

  return typeof recorded.value === 'number'
    ? recorded.reason === undefined
      ? { value: recorded.value }
      : { value: recorded.value, reason: recorded.reason }
    : { value: EXCLUDED, reason: recorded.reason ?? 'SCORE_UNAVAILABLE' };
};

interface ReferenceAlternative {
  readonly removedPaths: string[];
  readonly remainingPathCount: number;
  readonly driftScore: DriftScoreValue;
  readonly action: VerdictAction;
  readonly reachesAllow: boolean;
  readonly decidingRule: string;
}

interface Reference {
  readonly candidates: string[];
  readonly truncatedCandidates: boolean;
  /** Every alternative that passes improvement and minimality, in the required order. */
  readonly alternatives: ReferenceAlternative[];
}

/** Brute force over every bounded removal set; no result of the analyzer is consulted. */
const referenceAnalysis = (request: CounterfactualRequest, world: World): Reference => {
  const allPaths = [...new Set(request.changeSet.changedPaths)].sort();
  const flagged = allPaths.filter((path) => isFlagged(world, path));
  const candidates = flagged.slice(0, 12);

  const outcomes = new Map<string, Outcome>();
  const keyOf = (paths: readonly string[]): string => paths.join('\u0000');

  // A set that removes every changed path is never a candidate (Req 25.11).
  const sets = subsetsUpTo(candidates, 3).filter((set) => set.length < allPaths.length);

  for (const set of sets) {
    outcomes.set(keyOf(set), decideWithout(request, world, allPaths, set));
  }

  const original = RANK[request.original.action];
  const alternatives: ReferenceAlternative[] = [];

  for (const set of sets) {
    const { verdict, remaining } = outcomes.get(keyOf(set)) as Outcome;
    const reported = RANK[verdict.action];

    // Improvement (Req 25.13): strictly less restrictive than the original.
    if (reported >= original) {
      continue;
    }

    // Minimality (Req 25.13): every proper non-empty subset is strictly more restrictive.
    const minimal = subsetsUpTo(set, set.length - 1).every(
      (subset) => RANK[(outcomes.get(keyOf(subset)) as Outcome).verdict.action] > reported,
    );

    if (minimal) {
      alternatives.push({
        removedPaths: set,
        remainingPathCount: remaining.length,
        driftScore: verdict.driftScore,
        action: verdict.action,
        reachesAllow: verdict.action === 'ALLOW',
        decidingRule: verdict.decidingRule,
      });
    }
  }

  alternatives.sort((left, right) => {
    if (left.removedPaths.length !== right.removedPaths.length) {
      return left.removedPaths.length - right.removedPaths.length;
    }

    const byScore = scoreKey(left.driftScore) - scoreKey(right.driftScore);

    if (byScore !== 0 && !Number.isNaN(byScore)) {
      return byScore;
    }

    const a = left.removedPaths.join('\u0000');
    const b = right.removedPaths.join('\u0000');

    return a < b ? -1 : a > b ? 1 : 0;
  });

  return { candidates, truncatedCandidates: flagged.length > 12, alternatives };
};

/* -------------------------------------------------------------------------- */
/* Scenario construction                                                      */
/* -------------------------------------------------------------------------- */

interface Scenario {
  readonly world: World;
  readonly request: CounterfactualRequest;
}

interface ScenarioSeed {
  readonly paths: readonly string[];
  readonly extraDeclared: boolean;
  readonly protectedOn: boolean;
  readonly denyPathOn: boolean;
  readonly approvalPathOn: boolean;
  readonly approvalRiskOn: boolean;
  readonly denyRiskOn: boolean;
  readonly authorship: 'HUMAN' | 'AGENT' | 'MIXED';
  readonly operatorResolved: boolean;
  readonly criteria: number | 'EXCLUDED';
  readonly blast: number | 'EXCLUDED';
  readonly askThreshold: number;
  readonly blockThreshold: number;
  readonly weights: Readonly<Record<ComponentKey, number>>;
  readonly blastTeamCount: number;
  readonly calibrationMode: boolean;
  readonly degradation: 'NONE' | 'ENGINE_ERROR' | 'BUDGET';
}

const contractOf = (areas: readonly string[]): IntentContract =>
  withContentHash({
    workItemKey: 'IDG-35',
    version: 1,
    contentHash: '',
    status: 'OK',
    intentSources: [],
    acceptanceCriteria: [],
    declaredAreas: areas.map((value) => ({
      kind: 'PATH_GLOB' as const,
      value,
      sourceRef: 'jira:IDG-35',
    })),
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
  });

const heldValue = (value: number | 'EXCLUDED'): ComponentResult =>
  value === 'EXCLUDED' ? { value: EXCLUDED, reason: 'SCORE_UNAVAILABLE' } : { value };

/** Runs the real pipeline over the seed, so the original Verdict is one the app would produce. */
const buildScenario = (seed: ScenarioSeed): Scenario => {
  const declaredPrefixes = seed.extraDeclared ? ['src/app/', 'src/lib/'] : ['src/app/'];
  const protectedAreas: ProtectedArea = { globs: seed.protectedOn ? ['build/**'] : [] };

  const policyRules: PolicyRule[] = [];

  if (seed.denyPathOn) {
    policyRules.push({ id: 'deny-secret-dir', pattern: 'src/secret/**', action: 'DENY' });
  }
  if (seed.approvalPathOn) {
    policyRules.push({ id: 'approve-docs', pattern: 'docs/**', action: 'REQUIRE_APPROVAL' });
  }
  if (seed.approvalRiskOn) {
    policyRules.push({ id: 'approve-risk', pattern: '@risk/*', action: 'REQUIRE_APPROVAL' });
  }
  if (seed.denyRiskOn) {
    policyRules.push({ id: 'deny-secrets', pattern: '@risk/SECRETS_LIKE_FILE', action: 'DENY' });
  }

  const world: World = {
    declaredPrefixes,
    protectedPrefix: seed.protectedOn ? 'build/' : null,
    denyPrefix: seed.denyPathOn ? 'src/secret/' : null,
    policyRules,
    protectedAreas,
  };

  const cfg: DriftConfiguration = {
    ...defaultConfiguration(),
    askThreshold: seed.askThreshold,
    blockThreshold: seed.blockThreshold,
    weights: { ...seed.weights },
  };

  const contract = contractOf(declaredPrefixes.map((prefix) => `${prefix}**`));

  const changeSet = normalize({
    workItemKey: 'IDG-35',
    changedPaths: [...seed.paths],
    diffSummary: 'update files',
    commitMessages: ['chore: update files'],
    authorshipType: seed.authorship,
    agentOperator:
      seed.authorship === 'HUMAN' ? null : seed.operatorResolved ? 'account-1' : 'UNRESOLVED',
    source: 'PULL_REQUEST',
  });

  const components: Record<ComponentKey, ComponentResult> = {
    scope: scoreScopeMismatch(contract, changeSet),
    criteria: heldValue(seed.criteria),
    blast: heldValue(seed.blast),
  };
  const score = computeDriftScore(components, changeSet, cfg);

  const original = decide({
    contract,
    changeSet,
    cfg,
    scoreResult: { ...score, components },
    policyMatches: matchPolicyRules(changeSet, policyRules).matches,
    protectedAreaHit: protectedAreaHit(changeSet, protectedAreas),
    calibrationMode: seed.calibrationMode,
    blastTeamCount: seed.blastTeamCount,
    verdictId: 'v-35',
    createdAt: AT,
    surface: 'PANEL',
    engineError: seed.degradation === 'ENGINE_ERROR',
    budgetExceeded: seed.degradation === 'BUDGET',
  });

  return {
    world,
    request: {
      contract,
      changeSet,
      original,
      cfg,
      policyRules,
      protectedAreas,
      recorded: original.componentScores,
      blastTeamCount: seed.blastTeamCount,
      calibrationMode: seed.calibrationMode,
    },
  };
};

/* -------------------------------------------------------------------------- */
/* Generators                                                                 */
/* -------------------------------------------------------------------------- */

const gridValue = fc.integer({ min: 0, max: 20 }).map((step) => step / 20);

const heldArb: fc.Arbitrary<number | 'EXCLUDED'> = fc.oneof(
  { arbitrary: gridValue, weight: 6 },
  { arbitrary: fc.constant<'EXCLUDED'>('EXCLUDED'), weight: 1 },
);

const weightsArb: fc.Arbitrary<Record<ComponentKey, number>> = fc
  .record({
    scope: fc.integer({ min: 0, max: 3 }),
    criteria: fc.integer({ min: 0, max: 3 }),
    blast: fc.integer({ min: 0, max: 3 }),
  })
  .filter((weights) => weights.scope + weights.criteria + weights.blast > 0);

const anyPath: fc.Arbitrary<string> = fc.oneof(
  { arbitrary: fc.integer({ min: 0, max: 19 }).map(inScopePath), weight: 4 },
  { arbitrary: fc.integer({ min: 0, max: 19 }).map((n) => `src/lib/n${n}.ts`), weight: 2 },
  {
    arbitrary: fc
      .tuple(fc.constantFrom(...OUT_OF_SCOPE_DIRS), fc.integer({ min: 0, max: 19 }))
      .map(([dir, n]) => outOfScopePath(dir, n)),
    weight: 5,
  },
  { arbitrary: fc.constantFrom(...MARKER_FILES), weight: 2 },
  { arbitrary: fc.constant('manifest.yml'), weight: 1 },
);

/** Mostly small changes; some in-scope-only; some wide enough to overflow 12 candidates. */
const pathsArb: fc.Arbitrary<string[]> = fc.oneof(
  { arbitrary: fc.uniqueArray(anyPath, { minLength: 1, maxLength: 7 }), weight: 6 },
  {
    arbitrary: fc.uniqueArray(fc.integer({ min: 0, max: 19 }).map(inScopePath), {
      minLength: 1,
      maxLength: 4,
    }),
    weight: 1,
  },
  {
    // 12 or more flagged paths, with a few Protected_Area paths that sort inside the first 12
    // candidates, so a truncated search still has something to find when `protectedOn` is set.
    arbitrary: fc
      .tuple(
        fc.uniqueArray(
          fc.integer({ min: 0, max: 19 }).map((n) => outOfScopePath('ext', n)),
          { minLength: 10, maxLength: 14 },
        ),
        fc.uniqueArray(
          fc.integer({ min: 0, max: 19 }).map((n) => outOfScopePath('build', n)),
          { minLength: 1, maxLength: 3 },
        ),
      )
      .map(([wide, protectedPaths]) => [...wide, ...protectedPaths]),
    weight: 3,
  },
  {
    arbitrary: fc.uniqueArray(anyPath, { minLength: 8, maxLength: 16 }),
    weight: 1,
  },
);

const seedArb: fc.Arbitrary<ScenarioSeed> = fc
  .record({
    paths: pathsArb,
    extraDeclared: fc.boolean(),
    protectedOn: fc.boolean(),
    denyPathOn: fc.boolean(),
    approvalPathOn: fc.boolean(),
    approvalRiskOn: fc.boolean(),
    denyRiskOn: fc.boolean(),
    authorship: fc.constantFrom('HUMAN', 'AGENT', 'MIXED'),
    operatorResolved: fc.boolean(),
    criteria: heldArb,
    blast: heldArb,
    askThreshold: fc.constantFrom(0.2, 0.3, 0.4, 0.5),
    blockThreshold: fc.constantFrom(0.6, 0.75, 0.9, 1),
    weights: weightsArb,
    blastTeamCount: fc.constantFrom(0, 0, 0, 1, 2, 3),
    calibrationMode: fc.boolean(),
    degradation: fc.constantFrom('NONE', 'NONE', 'NONE', 'NONE', 'NONE', 'ENGINE_ERROR', 'BUDGET'),
  })
  .map((seed) => seed as ScenarioSeed);

/* -------------------------------------------------------------------------- */
/* The property                                                               */
/* -------------------------------------------------------------------------- */

/** What the run actually exercised, so the property cannot pass by never reaching the interesting arms. */
const seen = {
  notApplicable: 0,
  alternatives: 0,
  reachedAllow: 0,
  partialImprovement: 0,
  multiRemoval: 0,
  noPath: 0,
  degraded: 0,
  truncated: 0,
  riskRuleFlipped: 0,
};

const checkScenario = (scenario: Scenario): void => {
  const { request, world } = scenario;
  const { original } = request;
  const result: PathToAllow = analyzePathToAllow(request);

  if (original.action === 'ALLOW') {
    seen.notApplicable += 1;
    expect(result).toEqual({ status: 'NOT_APPLICABLE' });
    return;
  }

  const reference = referenceAnalysis(request, world);

  // Req 25.10, stated here from the requirement's own list rather than imported from the analyzer.
  const degraded = (
    ['DECISION_TIMEOUT', 'ENGINE_ERROR', 'INSUFFICIENT_INTENT', 'NO_LINKED_INTENT', 'SCORE_UNAVAILABLE'] as const
  ).some((code) => original.reasonCodes.includes(code));

  // A degraded original is answered without a search (Req 25.10), whatever the paths would give.
  const expected: PathToAllow =
    degraded || reference.alternatives.length === 0
      ? {
          status: 'NO_PATH_TO_ALLOW',
          held: ['criteria', 'blast'],
          decidingRule: original.decidingRule,
          reasonCodes: original.reasonCodes,
        }
      : {
          status: 'ALTERNATIVES',
          held: ['criteria', 'blast'],
          alternatives: reference.alternatives.slice(0, 3),
          truncatedCandidates: reference.truncatedCandidates,
        };

  // Completeness and ordering: the analyzer returns exactly the reference's top three (Req 25.8).
  expect(result).toEqual(expected);

  if (degraded) {
    seen.degraded += 1;
  }

  if (result.status === 'NO_PATH_TO_ALLOW') {
    seen.noPath += 1;
    // Req 25.9: the deciding rule and reason codes are the original's, and the held components named.
    expect(result.decidingRule).toBe(original.decidingRule);
    expect(result.reasonCodes).toEqual(original.reasonCodes);
    expect(result.held).toEqual(['criteria', 'blast']);
    return;
  }

  if (result.status !== 'ALTERNATIVES') {
    throw new Error(`unexpected status ${result.status} for a ${original.action} Verdict`);
  }

  seen.alternatives += 1;
  if (result.truncatedCandidates) {
    seen.truncated += 1;
  }

  // Bounds (Req 25.7, 25.8): at most 3 alternatives, held components named (Req 25.5).
  expect(result.alternatives.length).toBeGreaterThanOrEqual(1);
  expect(result.alternatives.length).toBeLessThanOrEqual(3);
  expect(result.held).toEqual(['criteria', 'blast']);

  const allPaths = [...request.changeSet.changedPaths].sort();
  const candidates = new Set(reference.candidates);

  for (const alternative of result.alternatives) {
    const removed = alternative.removedPaths;

    // Bounds (Req 25.7, 25.11): 1 to 3 sorted paths, each a candidate, at least one path left.
    expect(removed.length).toBeGreaterThanOrEqual(1);
    expect(removed.length).toBeLessThanOrEqual(3);
    expect([...removed].sort()).toEqual(removed);
    expect(new Set(removed).size).toBe(removed.length);
    for (const path of removed) {
      expect(candidates.has(path)).toBe(true);
      expect(allPaths).toContain(path);
    }
    expect(alternative.remainingPathCount).toBe(allPaths.length - removed.length);
    expect(alternative.remainingPathCount).toBeGreaterThanOrEqual(1);

    // Soundness (Req 25.12): the chain over the remaining paths reproduces the reported score and action.
    const replayed = decideWithout(request, world, allPaths, removed).verdict;
    expect(replayed.driftScore).toEqual(alternative.driftScore);
    expect(replayed.action).toBe(alternative.action);
    expect(replayed.decidingRule).toBe(alternative.decidingRule);
    expect(alternative.reachesAllow).toBe(alternative.action === 'ALLOW');

    // Coverage: the removal changed which `@risk/...` rule matched, so the alternative depends on
    // the markers being re-detected from the remaining paths.
    const riskRuleIds = (verdict: Verdict): string =>
      verdict.matchedRules.filter((id) => id === 'approve-risk' || id === 'deny-secrets').join(',');

    if (riskRuleIds(replayed) !== riskRuleIds(original)) {
      seen.riskRuleFlipped += 1;
    }

    // Improvement (Req 25.13): strictly less restrictive than the original.
    expect(RANK[alternative.action]).toBeLessThan(RANK[original.action]);

    // Minimality (Req 25.13): no proper subset reaches an action at most as restrictive.
    for (const subset of subsetsUpTo(removed, removed.length - 1)) {
      const smaller = decideWithout(request, world, allPaths, subset).verdict;
      expect(RANK[smaller.action]).toBeGreaterThan(RANK[alternative.action]);
    }

    if (alternative.action === 'ALLOW') {
      seen.reachedAllow += 1;
    } else {
      seen.partialImprovement += 1;
    }
    if (removed.length > 1) {
      seen.multiRemoval += 1;
    }
  }

  // Truncation (Req 25.7): flagged beyond 12 means the flag is set and the rest was never searched.
  const flagged = allPaths.filter((path) => isFlagged(world, path));
  expect(result.truncatedCandidates).toBe(flagged.length > 12);
};

describe('Property 35: Path_To_Allow is sound, improving, minimal, and bounded', () => {
  it('agrees with an independent brute-force reference over every bounded removal set', () => {
    fc.assert(
      fc.property(seedArb, (seed) => {
        checkScenario(buildScenario(seed));
      }),
      RUNS,
    );

    // The run must have reached each arm of the property, not merely avoided failing it.
    expect(seen.notApplicable).toBeGreaterThan(0);
    expect(seen.alternatives).toBeGreaterThan(0);
    expect(seen.reachedAllow).toBeGreaterThan(0);
    expect(seen.noPath).toBeGreaterThan(0);
    expect(seen.degraded).toBeGreaterThan(0);
    expect(seen.truncated).toBeGreaterThan(0);
    expect(seen.riskRuleFlipped).toBeGreaterThan(0);
  });

  it('keeps the vocabulary honest: the marker files carry a risk marker and the others do not', () => {
    for (const path of MARKER_FILES) {
      expect(detectRiskMarkers({ changedPaths: [path] }).length, path).toBeGreaterThan(0);
    }

    const plain = [
      inScopePath(1),
      'src/lib/n1.ts',
      'manifest.yml',
      ...OUT_OF_SCOPE_DIRS.map((dir) => outOfScopePath(dir, 1)),
    ];

    for (const path of plain) {
      expect(detectRiskMarkers({ changedPaths: [path] }), path).toEqual([]);
    }
  });
});
