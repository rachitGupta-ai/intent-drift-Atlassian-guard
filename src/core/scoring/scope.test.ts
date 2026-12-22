/**
 * Unit tests for the glob matcher and the Scope_Mismatch component (Req 5.1–5.5).
 *
 * The component reads two fields — `declaredAreas` and `changedPaths` — so the tests build those
 * directly rather than whole contracts and Change_Sets. The arithmetic under test is a ratio of
 * path counts; nothing else about either model reaches it.
 *
 * Property tests for order-independence (Property 4) and exclusion (Property 5) are tasks 4.2 and
 * 4.3. The order-independence case here is a worked example of the same invariant, pinned so a
 * regression shows up without waiting for the generators.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_BRACE_EXPANSIONS,
  MAX_GLOB_LENGTH,
  SCOPE_NO_DECLARED_AREAS_REASON,
  SCOPE_NO_PATHS_REASON,
  compileGlob,
  expandBraces,
  matchesGlob,
  scopeMismatchComponent,
  scoreScopeMismatch,
  type ScopeMismatchDetail,
} from './scope';
import { EXCLUDED, type DeclaredArea, type DeclaredAreaKind } from '../types';

/** A Declared_Area with the boilerplate filled in; only `kind` and `value` matter here. */
const area = (value: string, kind: DeclaredAreaKind = 'PATH_GLOB'): DeclaredArea => ({
  kind,
  value,
  sourceRef: 'ari:cloud:jira:site:issue/IDG-1',
});

const detailOf = (value: unknown): ScopeMismatchDetail => value as ScopeMismatchDetail;

describe('compileGlob', () => {
  it('matches a literal path and anything beneath it', () => {
    expect(matchesGlob('src/core/scope.ts', 'src/core/scope.ts')).toBe(true);
    expect(matchesGlob('src/core', 'src/core/scoring/scope.ts')).toBe(true);
    expect(matchesGlob('src/core', 'src/corex/scope.ts')).toBe(false);
  });

  it('matches a directory-less pattern at any depth', () => {
    const matcher = compileGlob('refund.ts');
    expect(matcher('refund.ts')).toBe(true);
    expect(matcher('src/payments/refund.ts')).toBe(true);
    expect(matcher('src/payments/refunds.ts')).toBe(false);
  });

  it('keeps * and ? inside one segment', () => {
    expect(matchesGlob('src/*.ts', 'src/scope.ts')).toBe(true);
    expect(matchesGlob('src/*.ts', 'src/core/scope.ts')).toBe(false);
    expect(matchesGlob('src/sc?pe.ts', 'src/scope.ts')).toBe(true);
    expect(matchesGlob('src/sc?pe.ts', 'src/scape.ts')).toBe(true);
    expect(matchesGlob('src/sc?pe.ts', 'src/scoope.ts')).toBe(false);
  });

  it('spans zero or more segments with **', () => {
    expect(matchesGlob('src/**', 'src/a/b/c.ts')).toBe(true);
    expect(matchesGlob('src/**', 'src')).toBe(true);
    expect(matchesGlob('src/**', 'lib/a.ts')).toBe(false);

    // Medial and leading `**` both accept zero segments.
    expect(matchesGlob('src/**/api.ts', 'src/api.ts')).toBe(true);
    expect(matchesGlob('src/**/api.ts', 'src/a/b/api.ts')).toBe(true);
    expect(matchesGlob('**/api.ts', 'api.ts')).toBe(true);
    expect(matchesGlob('**/api.ts', 'src/a/api.ts')).toBe(true);
    expect(matchesGlob('**', 'anything/at/all.ts')).toBe(true);
  });

  it('matches character classes and never matches a separator through one', () => {
    expect(matchesGlob('src/v[12]/api.ts', 'src/v1/api.ts')).toBe(true);
    expect(matchesGlob('src/v[12]/api.ts', 'src/v3/api.ts')).toBe(false);
    expect(matchesGlob('src/[a-c]ore/api.ts', 'src/core/api.ts')).toBe(true);
    expect(matchesGlob('src/[!x]ore/api.ts', 'src/core/api.ts')).toBe(true);
    expect(matchesGlob('src/[!x]ore/api.ts', 'src/xore/api.ts')).toBe(false);
    // `[!x]` is one character and a separator is not one of them.
    expect(matchesGlob('src[!x]api.ts', 'src/api.ts')).toBe(false);
  });

  it('expands brace alternation, including nested groups and groups spanning separators', () => {
    expect(expandBraces('src/{core,adapters}/*.ts')).toEqual([
      'src/core/*.ts',
      'src/adapters/*.ts',
    ]);
    expect(expandBraces('src/{a,{b,c}}/x')).toEqual(['src/a/x', 'src/b/x', 'src/c/x']);
    expect(expandBraces('plain/path')).toEqual(['plain/path']);

    expect(matchesGlob('{src,test}/core/scope.ts', 'test/core/scope.ts')).toBe(true);
    expect(matchesGlob('{src/core,test/core}/**', 'test/core/scope.test.ts')).toBe(true);
    expect(matchesGlob('{src,test}/core/scope.ts', 'lib/core/scope.ts')).toBe(false);
  });

  it('caps brace expansion', () => {
    const pattern = `${'{a,b}'.repeat(8)}/x.ts`;
    expect(expandBraces(pattern).length).toBe(MAX_BRACE_EXPANSIONS);
  });

  it('treats an unbalanced brace or bracket as a literal character', () => {
    expect(matchesGlob('src/{core/api.ts', 'src/{core/api.ts')).toBe(true);
    expect(matchesGlob('src/[core/api.ts', 'src/[core/api.ts')).toBe(true);
  });

  it('matches nothing for a pattern it cannot compile', () => {
    expect(matchesGlob('', 'src/a.ts')).toBe(false);
    expect(matchesGlob('x'.repeat(MAX_GLOB_LENGTH + 1), 'x'.repeat(MAX_GLOB_LENGTH + 1))).toBe(
      false,
    );
    // An out-of-order character range is not a usable expression.
    expect(matchesGlob('src/[z-a]/api.ts', 'src/m/api.ts')).toBe(false);
  });

  it('is case-sensitive, because repository paths are', () => {
    expect(matchesGlob('src/Core/**', 'src/core/api.ts')).toBe(false);
    expect(matchesGlob('src/Core/**', 'src/Core/api.ts')).toBe(true);
  });

  it('does not match a path that climbs out of the repository root', () => {
    expect(matchesGlob('src/**', '../src/a.ts')).toBe(false);
  });
});

describe('scoreScopeMismatch', () => {
  it('returns 0 when every changed path matches a Declared_Area (Req 5.5)', () => {
    const result = scoreScopeMismatch(
      { declaredAreas: [area('src/payments/**'), area('docs/payments.md')] },
      { changedPaths: ['src/payments/refund.ts', 'src/payments/api/client.ts', 'docs/payments.md'] },
    );

    expect(result.value).toBe(0);
    expect(detailOf(result.detail).unmatchedPaths).toEqual([]);
    expect(detailOf(result.detail).consideredPathCount).toBe(3);
  });

  it('returns 1 when no changed path matches a Declared_Area', () => {
    const result = scoreScopeMismatch(
      { declaredAreas: [area('src/payments/**')] },
      { changedPaths: ['src/checkout/cart.ts', '.github/workflows/deploy.yml'] },
    );

    expect(result.value).toBe(1);
    expect(detailOf(result.detail).unmatchedPaths).toEqual([
      '.github/workflows/deploy.yml',
      'src/checkout/cart.ts',
    ]);
    expect(detailOf(result.detail).matchedPaths).toEqual([]);
  });

  it('scores the unmatched fraction and lists the unmatched paths (Req 5.1, 5.3)', () => {
    const result = scoreScopeMismatch(
      { declaredAreas: [area('src/payments/**')] },
      {
        changedPaths: [
          'src/payments/refund.ts',
          'src/payments/api.ts',
          'src/checkout/cart.ts',
          'infra/terraform/main.tf',
        ],
      },
    );

    expect(result.value).toBe(0.5);
    expect(detailOf(result.detail).unmatchedPaths).toEqual([
      'infra/terraform/main.tf',
      'src/checkout/cart.ts',
    ]);
    expect(detailOf(result.detail).matchedPaths).toEqual([
      'src/payments/api.ts',
      'src/payments/refund.ts',
    ]);
  });

  it('matches COMPONENT and SERVICE areas on path tokens', () => {
    const result = scoreScopeMismatch(
      {
        declaredAreas: [area('payments', 'COMPONENT'), area('checkout-api', 'SERVICE')],
      },
      {
        changedPaths: [
          'src/payments/refund.ts',
          'src/checkout/api/client.ts',
          'src/checkout/cart.ts',
          'src/PaymentsLedger/entry.ts',
        ],
      },
    );

    // `payments` matches two paths (camel-case split included); `checkout-api` needs both tokens,
    // so `src/checkout/cart.ts` is the only path left unmatched.
    expect(result.value).toBe(0.25);
    expect(detailOf(result.detail).unmatchedPaths).toEqual(['src/checkout/cart.ts']);
  });

  it('is EXCLUDED when the contract has no Declared_Areas (Req 5.2)', () => {
    for (const declaredAreas of [[], undefined, null]) {
      const result = scoreScopeMismatch({ declaredAreas }, { changedPaths: ['src/a.ts'] });

      expect(result.value).toBe(EXCLUDED);
      expect(result.reason).toBe(SCOPE_NO_DECLARED_AREAS_REASON);
      expect(detailOf(result.detail).declaredAreaCount).toBe(0);
    }
  });

  it('is EXCLUDED when every Declared_Area is unusable', () => {
    const result = scoreScopeMismatch(
      { declaredAreas: [area('   '), area('!'), area('./', 'PATH_GLOB'), area('---', 'SERVICE')] },
      { changedPaths: ['src/a.ts'] },
    );

    expect(result.value).toBe(EXCLUDED);
    expect(result.reason).toBe(SCOPE_NO_DECLARED_AREAS_REASON);
  });

  it('is EXCLUDED when only exclusions are declared', () => {
    const result = scoreScopeMismatch(
      { declaredAreas: [area('!src/generated/**')] },
      { changedPaths: ['src/a.ts'] },
    );

    expect(result.value).toBe(EXCLUDED);
    expect(result.reason).toBe(SCOPE_NO_DECLARED_AREAS_REASON);
    expect(detailOf(result.detail).exclusionCount).toBe(1);
  });

  it('is EXCLUDED when the change lists no paths', () => {
    for (const changedPaths of [[], undefined, null]) {
      const result = scoreScopeMismatch({ declaredAreas: [area('src/**')] }, { changedPaths });

      expect(result.value).toBe(EXCLUDED);
      expect(result.reason).toBe(SCOPE_NO_PATHS_REASON);
      expect(detailOf(result.detail).consideredPathCount).toBe(0);
    }
  });

  it('filters excluded paths out of the fraction', () => {
    const declaredAreas = [area('src/**'), area('!src/generated/**')];
    const changedPaths = [
      'src/payments/refund.ts',
      'src/generated/api-types.ts',
      'src/generated/schema.json',
      'infra/main.tf',
    ];

    const result = scoreScopeMismatch({ declaredAreas }, { changedPaths });

    // Two of four paths are excluded, leaving one in scope and one out: 1/2, not 1/4.
    expect(result.value).toBe(0.5);
    expect(detailOf(result.detail).excludedPaths).toEqual([
      'src/generated/api-types.ts',
      'src/generated/schema.json',
    ]);
    expect(detailOf(result.detail).consideredPathCount).toBe(2);

    // Without the exclusion the same change scores lower, because the generated paths count as
    // authorized by `src/**`.
    expect(scoreScopeMismatch({ declaredAreas: [area('src/**')] }, { changedPaths }).value).toBe(
      0.25,
    );
  });

  it('is EXCLUDED when every changed path is excluded', () => {
    const result = scoreScopeMismatch(
      { declaredAreas: [area('src/**'), area('!**/*.snap')] },
      { changedPaths: ['src/__snapshots__/a.snap', 'src/__snapshots__/b.snap'] },
    );

    expect(result.value).toBe(EXCLUDED);
    expect(result.reason).toBe(SCOPE_NO_PATHS_REASON);
    expect(detailOf(result.detail).excludedPaths).toHaveLength(2);
  });

  it('lets an exclusion win over an inclusion that also matches', () => {
    const result = scoreScopeMismatch(
      { declaredAreas: [area('src/**'), area('!src/payments/**')] },
      { changedPaths: ['src/payments/refund.ts', 'src/checkout/cart.ts'] },
    );

    expect(result.value).toBe(0);
    expect(detailOf(result.detail).excludedPaths).toEqual(['src/payments/refund.ts']);
    expect(detailOf(result.detail).matchedPaths).toEqual(['src/checkout/cart.ts']);
  });

  it('is independent of the order of changed paths and of Declared_Areas (Req 5.4)', () => {
    const declaredAreas = [area('src/payments/**'), area('checkout', 'COMPONENT')];
    const paths = [
      'src/payments/refund.ts',
      'src/checkout/cart.ts',
      'infra/main.tf',
      'docs/readme.md',
    ];
    const baseline = scoreScopeMismatch({ declaredAreas }, { changedPaths: paths });

    // Every rotation of the paths, and a reversed area list, must agree field for field.
    for (let shift = 1; shift < paths.length; shift += 1) {
      const rotated = [...paths.slice(shift), ...paths.slice(0, shift)];
      expect(scoreScopeMismatch({ declaredAreas }, { changedPaths: rotated })).toEqual(baseline);
      expect(
        scoreScopeMismatch({ declaredAreas: [...declaredAreas].reverse() }, {
          changedPaths: rotated,
        }),
      ).toEqual(baseline);
    }
    expect(baseline.value).toBe(0.5);
  });

  it('normalizes and deduplicates paths before scoring (Req 4.6)', () => {
    const normalized = scoreScopeMismatch(
      { declaredAreas: [area('src/**')] },
      { changedPaths: ['src/a.ts', 'infra/main.tf'] },
    );
    const messy = scoreScopeMismatch(
      { declaredAreas: [area('./src/')] },
      {
        changedPaths: ['./src/a.ts', 'src//a.ts', 'src\\a.ts', '/infra/main.tf', '   '],
      },
    );

    // Four of the five entries name one of two files; the blank names none.
    expect(messy.value).toBe(normalized.value);
    expect(detailOf(messy.detail).matchedPaths).toEqual(['src/a.ts']);
    expect(detailOf(messy.detail).unmatchedPaths).toEqual(['infra/main.tf']);
  });
});

describe('scopeMismatchComponent', () => {
  it('is keyed `scope` and resolves to the pure score', async () => {
    const contract = { declaredAreas: [area('src/**')] };
    const changeSet = { changedPaths: ['src/a.ts', 'infra/main.tf'] };

    expect(scopeMismatchComponent.key).toBe('scope');
    await expect(
      scopeMismatchComponent.score(
        contract as never,
        changeSet as never,
      ),
    ).resolves.toEqual(scoreScopeMismatch(contract, changeSet));
  });
});
