/**
 * Property 5: Scope mismatch exclusion (Req 5.2).
 *
 * Design statement: *for any* Intent_Contract with no Declared_Areas, the Scope_Mismatch_Component
 * returns EXCLUDED.
 * **Validates: Requirements 5.2**
 *
 * Scope_Mismatch is a fraction of changed paths that match no Declared_Area. With no area to match
 * against, every path would read as out of scope and the component would report maximum drift on a
 * contract that simply never named an area; the composite scorer must instead drop the component
 * and renormalize (Req 8.1, 8.2). The same holds when the change lists no paths at all, where the
 * fraction is 0/0.
 *
 * The file pins the exclusion across every way "nothing to measure" can arrive:
 *
 * - a contract with no Declared_Areas (empty, absent, or null), for any Change_Set, through both
 *   the function and the component the scorer runs;
 * - a contract whose areas are all unusable (blank, a bare `!`, only exclusions), which authorize
 *   nothing and so are treated as none;
 * - a contract with usable areas but a Change_Set with no changed paths;
 * - and, as the control, that the exclusion is not the default: usable areas plus at least one
 *   path always produce a numeric score in [0, 1].
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  SCOPE_NO_DECLARED_AREAS_REASON,
  SCOPE_NO_PATHS_REASON,
  scopeMismatchComponent,
  scoreScopeMismatch,
} from './scope';
import { EXCLUDED, isExcluded, type DeclaredArea, type IntentContract } from '../types';
import {
  changeSetArb,
  declaredAreasArb,
  filePathsArb,
  intentContractArb,
  pathGlobArb,
} from '../../../test/arbitraries';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/** Every spelling of "no Declared_Areas" a contract, a stored record, or a boundary can carry. */
const noAreasArb = (): fc.Arbitrary<DeclaredArea[] | undefined | null> =>
  fc.constantFrom<DeclaredArea[] | undefined | null>([], undefined, null);

/** Areas that parse to nothing usable: blank, a bare exclusion marker, or a bare `./`. */
const unusableAreaArb = (): fc.Arbitrary<DeclaredArea> =>
  fc
    .tuple(
      fc.constantFrom<DeclaredArea['kind']>('PATH_GLOB', 'COMPONENT', 'SERVICE'),
      fc.constantFrom('', '   ', '!', '! '),
    )
    .map(([kind, value]) => ({ kind, value, sourceRef: 'jira:issue:1' }));

/** Exclusion-only areas: they filter paths out but authorize nothing. */
const exclusionOnlyAreaArb = (): fc.Arbitrary<DeclaredArea> =>
  pathGlobArb().map((glob) => ({
    kind: 'PATH_GLOB' as const,
    value: `!${glob}`,
    sourceRef: 'jira:issue:1',
  }));

/** The contract with its areas replaced; `ScopeContract` accepts absent and null areas. */
const withAreas = (
  contract: IntentContract,
  declaredAreas: DeclaredArea[] | undefined | null,
): { declaredAreas?: DeclaredArea[] | null } => ({ ...contract, declaredAreas });

describe('Property 5: Scope mismatch exclusion', () => {
  // Feature: intent-drift-guard, Property 5: Scope mismatch exclusion
  it('is EXCLUDED for any contract with no Declared_Areas, whatever the change touches', () => {
    fc.assert(
      fc.property(
        intentContractArb(),
        noAreasArb(),
        changeSetArb({ minPaths: 0 }),
        (contract, declaredAreas, changeSet) => {
          const result = scoreScopeMismatch(withAreas(contract, declaredAreas), changeSet);

          expect(isExcluded(result.value)).toBe(true);
          expect(result.value).toBe(EXCLUDED);
          expect(result.reason).toBe(SCOPE_NO_DECLARED_AREAS_REASON);
        },
      ),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 5: Scope mismatch exclusion
  it('is EXCLUDED for an INSUFFICIENT_INTENT contract, which never carries areas (Req 1.7)', () => {
    fc.assert(
      fc.property(
        intentContractArb({ status: 'INSUFFICIENT_INTENT' }),
        changeSetArb({ minPaths: 1 }),
        (contract, changeSet) => {
          expect(contract.declaredAreas).toHaveLength(0);

          const result = scoreScopeMismatch(contract, changeSet);

          expect(result.value).toBe(EXCLUDED);
          expect(result.reason).toBe(SCOPE_NO_DECLARED_AREAS_REASON);
        },
      ),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 5: Scope mismatch exclusion
  it('is EXCLUDED through the component the composite scorer runs', async () => {
    await fc.assert(
      fc.asyncProperty(
        intentContractArb({ status: 'OK' }),
        changeSetArb({ minPaths: 1 }),
        async (contract, changeSet) => {
          const bare = { ...contract, declaredAreas: [] } as IntentContract;

          const result = await scopeMismatchComponent.score(bare, changeSet);

          expect(scopeMismatchComponent.key).toBe('scope');
          expect(result.value).toBe(EXCLUDED);
          expect(result.reason).toBe(SCOPE_NO_DECLARED_AREAS_REASON);
        },
      ),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 5: Scope mismatch exclusion
  it('is EXCLUDED when every Declared_Area is unusable or only an exclusion', () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(unusableAreaArb(), exclusionOnlyAreaArb()), { minLength: 1, maxLength: 5 }),
        filePathsArb(1, 6),
        (declaredAreas, changedPaths) => {
          const result = scoreScopeMismatch({ declaredAreas }, { changedPaths });

          expect(result.value).toBe(EXCLUDED);
          expect(result.reason).toBe(SCOPE_NO_DECLARED_AREAS_REASON);
        },
      ),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 5: Scope mismatch exclusion
  it('is EXCLUDED when the Change_Set lists no changed paths, however many areas exist', () => {
    fc.assert(
      fc.property(
        declaredAreasArb(['jira:issue:1'], 1, 5),
        fc.constantFrom<string[] | undefined | null>([], undefined, null),
        (declaredAreas, changedPaths) => {
          // A COMPONENT/SERVICE area is a name; a lone word always tokenizes, so every generated
          // area is usable and only the empty path list can be the reason.
          const result = scoreScopeMismatch({ declaredAreas }, { changedPaths });

          expect(result.value).toBe(EXCLUDED);
          expect(result.reason).toBe(SCOPE_NO_PATHS_REASON);
        },
      ),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 5: Scope mismatch exclusion
  it('is not EXCLUDED when usable areas and at least one path are present (control)', () => {
    fc.assert(
      fc.property(
        declaredAreasArb(['jira:issue:1'], 1, 5),
        filePathsArb(1, 6),
        (declaredAreas, changedPaths) => {
          const result = scoreScopeMismatch({ declaredAreas }, { changedPaths });

          expect(isExcluded(result.value)).toBe(false);
          expect(result.value).toBeGreaterThanOrEqual(0);
          expect(result.value).toBeLessThanOrEqual(1);
        },
      ),
      RUNS,
    );
  });
});
