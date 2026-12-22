/**
 * Property 4: Scope mismatch is order-independent and zero when fully in scope (Req 5.4, 5.5).
 *
 * Design statement: *for any* Intent_Contract and Change_Set, permuting `changedPaths` leaves the
 * Scope_Mismatch score unchanged, and when every changed path matches a Declared_Area the score
 * is 0.
 * **Validates: Requirements 5.4, 5.5**
 *
 * The component's contract with the rest of the app is that it reports *which change was made*,
 * not *in what order the client listed it*. A pull request's file list, a preflight request typed
 * into the panel, and an agent's tool call each order the same paths differently, and the score
 * feeds the Drift_Score, the Decision_Record, and the replay of both (Req 8.5, 18.5). So the file
 * pins the two claims in the forms that matter:
 *
 * - **Order-independence.** Any permutation of `changedPaths` — duplicates and un-normalized
 *   spellings of the same path included — produces an identical result, `detail` lists and all,
 *   not just an identical number. The reviewer-facing path lists (Req 5.3) must not reshuffle
 *   between two looks at the same change.
 * - **Zero when fully in scope.** When each considered path is authorized by some Declared_Area,
 *   the score is exactly 0 (Req 5.5), whichever kind of area did the authorizing — an exact
 *   path, a directory glob, a catch-all, or a component or service name — and however many
 *   unrelated areas sit beside it.
 *
 * Scope: `scoreScopeMismatch` and the `scopeMismatchComponent` wrapper. The glob grammar, the
 * token matcher, and exclusion (`!glob`) handling are `scope.test.ts`; exclusion is Property 5.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { scopeMismatchComponent, scoreScopeMismatch, type ScopeMismatchDetail } from './scope';
import { normalizePaths } from '../changeSet';
import { EXCLUDED, type DeclaredArea, type DeclaredAreaKind } from '../types';
import {
  changeSetArb,
  declaredAreasArb,
  filePathArb,
  intentContractArb,
} from '../../../test/arbitraries';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

const SOURCE_REF = 'ari:cloud:jira:site:issue/IDG-1';

const area = (kind: DeclaredAreaKind, value: string): DeclaredArea => ({
  kind,
  value,
  sourceRef: SOURCE_REF,
});

/** A permutation of `items`; the empty array is its own only permutation. */
const permutationArb = <T>(items: readonly T[]): fc.Arbitrary<T[]> =>
  items.length === 0
    ? fc.constant<T[]>([])
    : fc.shuffledSubarray([...items], { minLength: items.length, maxLength: items.length });

/** Changed paths as a client might list them: unordered and possibly repeated. */
const rawPathsArb = (minLength = 0): fc.Arbitrary<string[]> =>
  fc.array(filePathArb(), { minLength, maxLength: 8 });

/** Another spelling of the same path, which normalization erases. */
const respell = (path: string, style: number): string =>
  style === 0 ? path : style === 1 ? `./${path}` : path.replace('/', '//');

const detailOf = (value: unknown): ScopeMismatchDetail => value as ScopeMismatchDetail;

/* -------------------------------------------------------------------------- */
/* Fully-in-scope generation                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Declared_Areas that authorize `path`, drawn from every way an area can: the exact path, its
 * directory, its root, the catch-all, a component name, and a service name.
 */
const coveringAreaArb = (path: string): fc.Arbitrary<DeclaredArea> => {
  const [root = '', dir = ''] = path.split('/');
  return fc.constantFrom<DeclaredArea>(
    area('PATH_GLOB', path),
    area('PATH_GLOB', `${root}/${dir}`),
    area('PATH_GLOB', `${root}/${dir}/**`),
    area('PATH_GLOB', `${root}/**`),
    area('PATH_GLOB', '**'),
    area('COMPONENT', dir),
    area('SERVICE', dir),
  );
};

/** A path set, areas that together authorize every path in it, and unrelated extra areas. */
const fullyInScopeArb = fc
  .uniqueArray(filePathArb(), { minLength: 1, maxLength: 6 })
  .chain((paths) =>
    fc.tuple(
      fc.constant(paths),
      fc.tuple(...paths.map(coveringAreaArb)),
      declaredAreasArb([SOURCE_REF], 0, 4),
    ),
  )
  .chain(([paths, covering, noise]) =>
    fc.tuple(fc.constant(paths), permutationArb([...covering, ...noise])),
  );

/* -------------------------------------------------------------------------- */
/* Properties                                                                 */
/* -------------------------------------------------------------------------- */

// Feature: intent-drift-guard, Property 4: Scope mismatch is order-independent and zero when fully in scope
describe('Property 4: Scope mismatch is order-independent and zero when fully in scope', () => {
  it('a permutation of changedPaths yields an identical result, detail lists included (Req 5.4)', () => {
    fc.assert(
      fc.property(
        declaredAreasArb([SOURCE_REF], 0, 5),
        rawPathsArb().chain((paths) => fc.tuple(fc.constant(paths), permutationArb(paths))),
        (declaredAreas, [paths, permuted]) => {
          const original = scoreScopeMismatch({ declaredAreas }, { changedPaths: paths });
          const reordered = scoreScopeMismatch({ declaredAreas }, { changedPaths: permuted });

          expect(reordered).toEqual(original);
        },
      ),
      RUNS,
    );
  });

  it('is unaffected by how each path is spelled or how often it is repeated (Req 5.4)', () => {
    fc.assert(
      fc.property(
        declaredAreasArb([SOURCE_REF], 1, 5),
        rawPathsArb(1).chain((paths) =>
          fc.tuple(
            fc.constant(paths),
            permutationArb(paths),
            fc.array(fc.integer({ min: 0, max: 2 }), { minLength: paths.length, maxLength: paths.length }),
          ),
        ),
        (declaredAreas, [paths, permuted, styles]) => {
          const respelled = permuted.map((path, index) => respell(path, styles[index] ?? 0));

          const original = scoreScopeMismatch({ declaredAreas }, { changedPaths: paths });
          const other = scoreScopeMismatch({ declaredAreas }, { changedPaths: respelled });

          expect(other).toEqual(original);
        },
      ),
      RUNS,
    );
  });

  it('is order-independent through the component for any generated contract and Change_Set (Req 5.4)', async () => {
    await fc.assert(
      fc.asyncProperty(
        intentContractArb({ status: 'OK', minDeclaredAreas: 1 }),
        changeSetArb({ minPaths: 1 }).chain((changeSet) =>
          fc.tuple(fc.constant(changeSet), permutationArb(changeSet.changedPaths)),
        ),
        async (contract, [changeSet, permuted]) => {
          const original = await scopeMismatchComponent.score(contract, changeSet);
          const reordered = await scopeMismatchComponent.score(contract, {
            ...changeSet,
            changedPaths: permuted,
          });

          expect(reordered).toEqual(original);
        },
      ),
      RUNS,
    );
  });

  it('scores exactly 0 when every changed path matches a Declared_Area (Req 5.5)', () => {
    fc.assert(
      fc.property(fullyInScopeArb, ([paths, declaredAreas]) => {
        const result = scoreScopeMismatch({ declaredAreas }, { changedPaths: paths });
        const detail = detailOf(result.detail);

        expect(result.value).toBe(0);
        expect(detail.unmatchedPaths).toEqual([]);
        expect(detail.matchedPaths).toEqual(normalizePaths(paths));
      }),
      RUNS,
    );
  });

  it('stays 0 for any ordering of a fully-in-scope change (Req 5.4, 5.5)', () => {
    fc.assert(
      fc.property(
        fullyInScopeArb.chain(([paths, declaredAreas]) =>
          fc.tuple(fc.constant(declaredAreas), permutationArb(paths)),
        ),
        ([declaredAreas, permuted]) => {
          const result = scoreScopeMismatch({ declaredAreas }, { changedPaths: permuted });

          expect(result.value).toBe(0);
          expect(result.value).not.toBe(EXCLUDED);
        },
      ),
      RUNS,
    );
  });
});
