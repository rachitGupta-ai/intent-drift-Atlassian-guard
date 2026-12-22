/**
 * Property 36: Path_To_Allow is deterministic and independent of path order (Req 25.14).
 *
 * Design statement: *for any* equal inputs, the Counterfactual_Analyzer returns identical
 * results, including when the changed paths are supplied in a different order. Reading is not
 * writing either: the request is left exactly as it was found (Req 25.3, 25.18).
 *
 * Three claims are checked on every generated scenario:
 *
 * 1. **Determinism.** Two calls on the same request, and one call on a structural clone of it,
 *    return deep-equal results (and equal JSON, so even key order is stable).
 * 2. **Path-order invariance.** A request whose `changedPaths` are a random permutation of the
 *    original returns the same result as the original. The generator seeds the permutation from a
 *    key array, so the identity, the reverse, and arbitrary shuffles all occur.
 * 3. **No input mutation.** The request is deep-frozen before the call (a write would throw in a
 *    strict-mode module) and compared against a pre-call snapshot afterwards, so neither an
 *    in-place sort nor a replaced field can go unnoticed.
 *
 * The scenarios run the real pipeline (`computeDriftScore` then `decide`) to produce the original
 * Verdict, so the analyzer sees the Verdicts the app would produce. Paths come from a pool with
 * in-scope files, out-of-scope files, Protected_Area hits, a DENY-matched directory, and
 * Agent_Risk_Marker files, so every candidate kind and both truncation states (more than 12
 * candidates) are reachable. A coverage test below confirms the generator reaches ALTERNATIVES,
 * NO_PATH_TO_ALLOW, NOT_APPLICABLE, and `truncatedCandidates`, so the property is not vacuous.
 *
 * Scope: only Requirement 25.14. Soundness, improvement, minimality, and bounds are Property 35;
 * the worked edge cases are in `counterfactual.test.ts`.
 *
 * **Validates: Requirements 25.14**
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { driftConfigurationArb } from '../../test/arbitraries';
import { normalize } from './changeSet';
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
  type AuthorshipType,
  type ChangeSet,
  type ComponentKey,
  type ComponentResult,
  type DriftConfiguration,
  type IntentContract,
  type PolicyRule,
  type ProtectedArea,
} from './types';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

const AT = '2026-02-01T10:00:00.000Z';

/* -------------------------------------------------------------------------- */
/* Generators                                                                 */
/* -------------------------------------------------------------------------- */

const IN_SCOPE_PATHS = Array.from(
  { length: 20 },
  (_, index) => `src/app/g${String(index).padStart(2, '0')}.ts`,
);
const OUT_OF_SCOPE_PATHS = Array.from(
  { length: 14 },
  (_, index) => `src/other/f${String(index).padStart(2, '0')}.ts`,
);
/** Hits the implicit Protected_Areas (`manifest.yml`) or the admin glob `infra/**`. */
const PROTECTED_PATHS = ['manifest.yml', 'infra/main.tf'];
/** Matched by the generated DENY rule on `src/secret/**` when it is present. */
const DENY_PATHS = ['src/secret/key.ts', 'src/secret/token.ts'];
/** Carry an Agent_Risk_Marker on their own. */
const RISK_PATHS = ['.env', 'package.json', '.github/workflows/ci.yml', 'src/auth/login.ts'];

const PATH_POOL = [
  ...IN_SCOPE_PATHS,
  ...OUT_OF_SCOPE_PATHS,
  ...PROTECTED_PATHS,
  ...DENY_PATHS,
  ...RISK_PATHS,
];

const DECLARED_GLOBS = ['src/app/**', 'src/secret/**', 'infra/**'];

const componentValueArb = (): fc.Arbitrary<ComponentResult> =>
  fc.oneof(
    fc.integer({ min: 0, max: 100 }).map((percent) => ({ value: percent / 100 })),
    fc.constant<ComponentResult>({ value: 0 }),
    fc.constant<ComponentResult>({ value: EXCLUDED, reason: 'SCORE_UNAVAILABLE' }),
  );

const policyRulesArb = (): fc.Arbitrary<PolicyRule[]> =>
  fc.oneof(
    fc.constant<PolicyRule[]>([]),
    fc.constant<PolicyRule[]>([{ id: 'no-secret', pattern: 'src/secret/**', action: 'DENY' }]),
    fc.constant<PolicyRule[]>([
      { id: 'ask-other', pattern: 'src/other/*.ts', action: 'REQUIRE_APPROVAL' },
      { id: 'no-env', pattern: '.env', action: 'DENY' },
    ]),
  );

const protectedAreasArb = (): fc.Arbitrary<ProtectedArea> =>
  fc.oneof(
    fc.constant<ProtectedArea>({ globs: [] }),
    fc.constant<ProtectedArea>({ globs: ['infra/**'] }),
  );

/**
 * A distinct selection from the pool. The second branch always adds 13 out-of-scope files and 18
 * in-scope ones, which gives more than 12 candidates (`truncatedCandidates`) and a score low
 * enough that removing a few candidates can still reach a less restrictive action.
 */
const pathsArb = (): fc.Arbitrary<string[]> =>
  fc.oneof(
    fc.uniqueArray(fc.constantFrom(...PATH_POOL), { minLength: 1, maxLength: 20 }),
    fc
      .uniqueArray(fc.constantFrom(...PATH_POOL), { minLength: 0, maxLength: 6 })
      .map((picked) => [
        ...new Set([...picked, ...OUT_OF_SCOPE_PATHS.slice(0, 13), ...IN_SCOPE_PATHS.slice(0, 18)]),
      ]),
  );

const configArb = (): fc.Arbitrary<DriftConfiguration> =>
  fc.oneof(
    { weight: 3, arbitrary: fc.constant(defaultConfiguration()) },
    { weight: 2, arbitrary: driftConfigurationArb() },
    {
      weight: 2,
      arbitrary: fc.constant<DriftConfiguration>({
        ...defaultConfiguration(),
        disabledComponents: ['criteria', 'blast'],
      }),
    },
  );

interface Scenario {
  readonly request: CounterfactualRequest;
  /** Sort keys that define the permutation applied to `changedPaths`. */
  readonly shuffleKeys: number[];
}

const contractOf = (areas: string[]): IntentContract =>
  withContentHash({
    workItemKey: 'IDG-1',
    version: 1,
    contentHash: '',
    status: 'OK',
    intentSources: [],
    acceptanceCriteria: [],
    declaredAreas: areas.map((value) => ({ kind: 'PATH_GLOB', value, sourceRef: 'jira:IDG-1' })),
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

const changeSetOf = (
  changedPaths: string[],
  authorshipType: AuthorshipType,
  diffSummary: string,
): ChangeSet =>
  normalize({
    workItemKey: 'IDG-1',
    changedPaths,
    diffSummary,
    commitMessages: ['chore: update files'],
    authorshipType,
    agentOperator: authorshipType === 'HUMAN' ? null : 'UNRESOLVED',
    source: 'PULL_REQUEST',
  });

/**
 * A request whose original Verdict comes from the real pipeline over the generated inputs. The
 * Verdict may be ALLOW (the analyzer then answers NOT_APPLICABLE) or a degraded run (it then
 * answers NO_PATH_TO_ALLOW without searching); both are part of the determinism claim.
 */
const scenarioArb = (): fc.Arbitrary<Scenario> =>
  fc
    .record({
      paths: pathsArb(),
      areas: fc.subarray(DECLARED_GLOBS, { minLength: 0 }),
      cfg: configArb(),
      criteria: componentValueArb(),
      blast: componentValueArb(),
      policyRules: policyRulesArb(),
      protectedAreas: protectedAreasArb(),
      blastTeamCount: fc.integer({ min: 0, max: 4 }),
      calibrationMode: fc.boolean(),
      authorshipType: fc.constantFrom<AuthorshipType>('HUMAN', 'AGENT', 'MIXED'),
      diffSummary: fc.constantFrom('update files', 'delete the old test file', 'rework handlers'),
      degraded: fc.constantFrom('none', 'none', 'none', 'none', 'engineError', 'budgetExceeded'),
      shuffleKeys: fc.array(fc.integer(), { minLength: 20, maxLength: 20 }),
    })
    .map((input) => {
      const contract = contractOf(input.areas);
      const changeSet = changeSetOf(input.paths, input.authorshipType, input.diffSummary);
      const components: Record<ComponentKey, ComponentResult> = {
        scope: scoreScopeMismatch(contract, changeSet),
        criteria: input.criteria,
        blast: input.blast,
      };
      const score = computeDriftScore(components, changeSet, input.cfg);

      const verdict = decide({
        contract,
        changeSet,
        cfg: input.cfg,
        scoreResult: { ...score, components },
        policyMatches: matchPolicyRules(changeSet, input.policyRules).matches,
        protectedAreaHit: protectedAreaHit(changeSet, input.protectedAreas),
        calibrationMode: input.calibrationMode,
        blastTeamCount: input.blastTeamCount,
        verdictId: 'v-36',
        createdAt: AT,
        surface: 'PANEL',
        ...(input.degraded === 'engineError' ? { engineError: true } : {}),
        ...(input.degraded === 'budgetExceeded' ? { budgetExceeded: true } : {}),
      });

      return {
        shuffleKeys: input.shuffleKeys,
        request: {
          contract,
          changeSet,
          original: verdict,
          cfg: input.cfg,
          policyRules: input.policyRules,
          protectedAreas: input.protectedAreas,
          recorded: verdict.componentScores,
          blastTeamCount: input.blastTeamCount,
          calibrationMode: input.calibrationMode,
        },
      };
    });

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** `items` reordered by ascending `keys[index]`, ties broken by original index. */
const permute = <T>(items: readonly T[], keys: readonly number[]): T[] =>
  items
    .map((item, index) => ({ item, key: keys[index] ?? 0, index }))
    .sort((left, right) => left.key - right.key || left.index - right.index)
    .map(({ item }) => item);

/** Freezes `value` and everything reachable from it. */
const deepFreeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
};

const withPaths = (request: CounterfactualRequest, changedPaths: string[]): CounterfactualRequest => ({
  ...request,
  changeSet: { ...request.changeSet, changedPaths },
});

/** An independent deep copy, so two calls cannot share any object. */
const cloneOf = <T>(value: T): T => structuredClone(value);

/* -------------------------------------------------------------------------- */
/* Property                                                                   */
/* -------------------------------------------------------------------------- */

describe('Property 36: Path_To_Allow is deterministic and independent of path order', () => {
  // Feature: intent-drift-guard, Property 36: Path_To_Allow is deterministic and independent of path order
  it('returns identical results for equal inputs and for any permutation of the changed paths', () => {
    fc.assert(
      fc.property(scenarioArb(), ({ request, shuffleKeys }) => {
        const first = analyzePathToAllow(request);

        // Determinism: the same request again. The permuted calls below run on independent deep copies.
        expect(analyzePathToAllow(request)).toStrictEqual(first);

        // Path-order invariance: a permutation, and the reverse, of the changed paths.
        const paths = request.changeSet.changedPaths;
        const shuffled = permute(paths, shuffleKeys);
        const reversed = [...paths].reverse();

        const fromShuffled = analyzePathToAllow(withPaths(cloneOf(request), shuffled));

        expect(fromShuffled).toStrictEqual(first);
        expect(JSON.stringify(fromShuffled)).toBe(JSON.stringify(first));
        expect(analyzePathToAllow(withPaths(cloneOf(request), reversed))).toStrictEqual(first);
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 36: Path_To_Allow is deterministic and independent of path order
  it('leaves the request unchanged, even when it is deeply frozen', () => {
    fc.assert(
      fc.property(scenarioArb(), ({ request, shuffleKeys }) => {
        const shuffled = withPaths(cloneOf(request), permute(request.changeSet.changedPaths, shuffleKeys));
        const expected = analyzePathToAllow(cloneOf(request));

        for (const candidate of [cloneOf(request), shuffled]) {
          const snapshot = cloneOf(candidate);
          deepFreeze(candidate);

          // A write to a frozen object throws in strict mode, so a mutation fails the call itself.
          expect(analyzePathToAllow(candidate)).toStrictEqual(expected);
          expect(candidate).toStrictEqual(snapshot);
        }
      }),
      RUNS,
    );
  });

  it('generates every result kind, so the property is not vacuous', () => {
    const results: PathToAllow[] = fc
      .sample(scenarioArb(), { numRuns: 250, seed: 36 })
      .map(({ request }) => analyzePathToAllow(request));

    const alternatives = results.filter((result) => result.status === 'ALTERNATIVES');

    expect(alternatives.length).toBeGreaterThan(0);
    expect(results.some((result) => result.status === 'NO_PATH_TO_ALLOW')).toBe(true);
    expect(results.some((result) => result.status === 'NOT_APPLICABLE')).toBe(true);
    expect(
      alternatives.some((result) => result.status === 'ALTERNATIVES' && result.truncatedCandidates),
    ).toBe(true);
    expect(
      alternatives.some(
        (result) => result.status === 'ALTERNATIVES' && result.alternatives.length > 1,
      ),
    ).toBe(true);
  });
});
