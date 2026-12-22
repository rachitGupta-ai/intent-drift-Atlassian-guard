/**
 * Property 34: TWG response classification never reports failure as empty
 * (Req 3.2, 3.3, 22.1).
 *
 * Design statement: *for any* TWG response sequence (data present or absent, non-empty `errors`,
 * rate-limit or transient status, paginated pages with arbitrary `hasNextPage`), the client
 * classifies the result as RETRIEVED or EMPTY only when every page had `data` and no `errors` and
 * pagination reached `hasNextPage = false`; otherwise it yields POSSIBLY_OMITTED with a reason.
 *
 * Both directions are tested so neither can be satisfied vacuously:
 *
 * - *safety* — any sequence containing a failed page, an unfinished pagination, or no pages at
 *   all is POSSIBLY_OMITTED with a reason, never RETRIEVED or EMPTY (over arbitrary sequences);
 * - *sufficiency* — a well-formed sequence (every page clean, only the last page ending
 *   pagination) is RETRIEVED when it holds rows and EMPTY when it holds none, with a null reason.
 *
 * The reason mapping (MISSING_SCOPE over NO_PERMISSION over TRANSIENT_ERROR) and the end-to-end
 * path from an HTTP status and error body through `classifyTwgFailure` are checked too, because a
 * failure that is classified into the wrong kind could still land on the right state by accident.
 *
 * The expected values are restated here from the design rather than imported from
 * `twgClient.ts`, so the test cannot agree with a wrong implementation by construction. The
 * transport and `@forge/api` are never touched: `classifyTwgResponses` and `classifyTwgFailure`
 * are pure.
 */

import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

// The module imports `@forge/api` for its transport; nothing here calls it.
vi.mock('@forge/api', () => ({ asUser: vi.fn(), asApp: vi.fn() }));

import {
  TWG_FAILURE_KINDS,
  classifyTwgFailure,
  classifyTwgResponses,
  toTwgResult,
  type TwgFailure,
  type TwgFailureKind,
  type TwgPageOutcome,
} from './twgClient';

/** Every property in this file runs the plan's minimum of 100 cases. */
const RUNS = { numRuns: 100 } as const;

type Reason = 'MISSING_SCOPE' | 'NO_PERMISSION' | 'TRANSIENT_ERROR';

/* -------------------------------------------------------------------------- */
/* Reference model                                                            */
/* -------------------------------------------------------------------------- */

/** Failure kind -> omission reason, restated from the design (Req 3.2). */
const reasonOfKind = (kind: TwgFailureKind): Reason =>
  kind === 'MISSING_SCOPE' ? 'MISSING_SCOPE' : kind === 'NO_PERMISSION' ? 'NO_PERMISSION' : 'TRANSIENT_ERROR';

/** The most specific reason among the failures wins. */
const expectedReason = (failures: readonly TwgFailure[]): Reason => {
  const reasons = failures.map((item) => reasonOfKind(item.kind));

  if (reasons.includes('MISSING_SCOPE')) {
    return 'MISSING_SCOPE';
  }

  return reasons.includes('NO_PERMISSION') ? 'NO_PERMISSION' : 'TRANSIENT_ERROR';
};

/** True when the sequence is a complete, clean read, per the design statement. */
const isCompleteRead = (pages: readonly TwgPageOutcome<number>[]): boolean => {
  const last = pages[pages.length - 1];

  return (
    last !== undefined &&
    pages.every((item) => item.ok) &&
    last.ok &&
    last.page.hasNextPage === false
  );
};

/* -------------------------------------------------------------------------- */
/* Generators                                                                 */
/* -------------------------------------------------------------------------- */

const failureArb: fc.Arbitrary<TwgFailure> = fc.record({
  kind: fc.constantFrom(...TWG_FAILURE_KINDS),
  retryable: fc.boolean(),
});

const failedPageArb: fc.Arbitrary<TwgPageOutcome<number>> = failureArb.map((failure) => ({
  ok: false as const,
  failure,
}));

const rowsArb = fc.array(fc.integer(), { maxLength: 4 });

const cursorArb = fc.option(fc.string({ minLength: 1, maxLength: 6 }), { nil: null });

/** One successful page with an arbitrary `hasNextPage`. */
const okPageArb: fc.Arbitrary<TwgPageOutcome<number>> = fc
  .record({ rows: rowsArb, hasNextPage: fc.boolean(), endCursor: cursorArb })
  .map((page) => ({ ok: true as const, page }));

/** Any sequence at all: clean, failed, unfinished, or empty. */
const anySequenceArb = fc.array(fc.oneof(okPageArb, failedPageArb), { maxLength: 6 });

/**
 * A well-formed clean read: pages that each hand over a cursor (`hasNextPage = true`) and a final
 * page that ends pagination. This is what the client's pagination loop can actually produce.
 */
const cleanReadArb: fc.Arbitrary<TwgPageOutcome<number>[]> = fc
  .tuple(
    fc.array(
      fc
        .record({ rows: rowsArb, endCursor: fc.string({ minLength: 1, maxLength: 6 }) })
        .map(
          (page): TwgPageOutcome<number> => ({
            ok: true,
            page: { ...page, hasNextPage: true },
          }),
        ),
      { maxLength: 4 },
    ),
    fc
      .record({ rows: rowsArb })
      .map(
        (page): TwgPageOutcome<number> => ({
          ok: true,
          page: { ...page, hasNextPage: false, endCursor: null },
        }),
      ),
  )
  .map(([leading, last]) => [...leading, last]);

/** A sequence with at least one failed page somewhere in it. */
const sequenceWithFailureArb = fc
  .tuple(anySequenceArb, failedPageArb, anySequenceArb)
  .map(([before, failed, after]) => [...before, failed, ...after]);

/** A sequence of successful pages whose last page still has a next page. */
const unfinishedPaginationArb = fc
  .tuple(
    fc.array(okPageArb, { maxLength: 3 }),
    fc
      .record({ rows: rowsArb, endCursor: cursorArb })
      .map(
        (page): TwgPageOutcome<number> => ({
          ok: true,
          page: { ...page, hasNextPage: true },
        }),
      ),
  )
  .map(([leading, last]) => [...leading, last]);

/* -------------------------------------------------------------------------- */
/* Properties over classifyTwgResponses                                       */
/* -------------------------------------------------------------------------- */

describe('Property 34: classifyTwgResponses never reports failure as empty', () => {
  // Feature: intent-drift-guard, Property 34: TWG response classification never reports failure as empty
  it('a failed page is always POSSIBLY_OMITTED with a reason, never RETRIEVED or EMPTY', () => {
    fc.assert(
      fc.property(sequenceWithFailureArb, (pages) => {
        const result = classifyTwgResponses(pages);

        expect(result.entry.state).toBe('POSSIBLY_OMITTED');
        expect(result.entry.reason).not.toBeNull();
        expect(result.complete).toBe(false);
        expect(result.outcome).not.toBe('FOUND');
        expect(result.outcome).not.toBe('NOT_FOUND');
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 34: TWG response classification never reports failure as empty
  it('an unfinished pagination is POSSIBLY_OMITTED even when no page failed', () => {
    fc.assert(
      fc.property(unfinishedPaginationArb, (pages) => {
        const result = classifyTwgResponses(pages);

        expect(result.entry.state).toBe('POSSIBLY_OMITTED');
        expect(result.entry.reason).toBe('TRANSIENT_ERROR');
        expect(result.complete).toBe(false);
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 34: TWG response classification never reports failure as empty
  it('no response at all is POSSIBLY_OMITTED, never EMPTY', () => {
    const result = classifyTwgResponses<number>([]);

    expect(result.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' });
    expect(result.outcome).toBe('ERROR');
  });

  // Feature: intent-drift-guard, Property 34: TWG response classification never reports failure as empty
  it('RETRIEVED or EMPTY is reported exactly when the read was clean and finished', () => {
    fc.assert(
      fc.property(anySequenceArb, (pages) => {
        const result = classifyTwgResponses(pages);
        const reportsData = result.entry.state === 'RETRIEVED' || result.entry.state === 'EMPTY';

        // Over arbitrary sequences only the safety direction is claimed: data states imply a
        // complete clean read. (A mid-sequence `hasNextPage = false` followed by more pages is
        // not something the pagination loop produces, so `iff` is checked on `cleanReadArb`.)
        if (reportsData) {
          expect(isCompleteRead(pages)).toBe(true);
          expect(result.entry.reason).toBeNull();
        } else {
          expect(result.entry.state).toBe('POSSIBLY_OMITTED');
          expect(result.entry.reason).not.toBeNull();
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 34: TWG response classification never reports failure as empty
  it('a clean, finished read is RETRIEVED with rows and EMPTY without, with a null reason', () => {
    fc.assert(
      fc.property(cleanReadArb, (pages) => {
        const result = classifyTwgResponses(pages);
        const rows = pages.flatMap((item) => (item.ok ? [...item.page.rows] : []));

        expect(result.complete).toBe(true);
        expect(result.rows).toEqual(rows);
        expect(result.failures).toEqual([]);

        if (rows.length > 0) {
          expect(result.entry).toEqual({ state: 'RETRIEVED', reason: null });
          expect(result.outcome).toBe('FOUND');
        } else {
          expect(result.entry).toEqual({ state: 'EMPTY', reason: null });
          expect(result.outcome).toBe('NOT_FOUND');
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 34: TWG response classification never reports failure as empty
  it('names MISSING_SCOPE over NO_PERMISSION over TRANSIENT_ERROR, and keeps rows already read', () => {
    fc.assert(
      fc.property(sequenceWithFailureArb, (pages) => {
        const result = classifyTwgResponses(pages);
        const failures = pages.flatMap((item) => (item.ok ? [] : [item.failure]));
        const rows = pages.flatMap((item) => (item.ok ? [...item.page.rows] : []));
        const anyRead = pages.some((item) => item.ok);
        const reason = expectedReason(failures);

        expect(result.entry.reason).toBe(reason);
        expect(result.rows).toEqual(rows);
        expect(result.failures).toEqual(failures);

        if (anyRead) {
          expect(result.outcome).toBe('PARTIAL');
        } else {
          expect(result.outcome).toBe(reason === 'TRANSIENT_ERROR' ? 'ERROR' : 'UNAVAILABLE');
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 34: TWG response classification never reports failure as empty
  it('projects an omitted read to { omitted: true } and never hands back data for it', () => {
    fc.assert(
      fc.property(anySequenceArb, (pages) => {
        const classification = classifyTwgResponses(pages);
        const projected = toTwgResult(classification);

        if (isCompleteRead(pages)) {
          expect(projected.omitted).toBe(false);
        } else {
          expect(projected).toEqual({ omitted: true, reason: classification.entry.reason });
        }
      }),
      RUNS,
    );
  });
});

/* -------------------------------------------------------------------------- */
/* From an HTTP response to a classification                                  */
/* -------------------------------------------------------------------------- */

/** Digits only, so generated filler can never spell a marker word. */
const fillerArb = fc.stringMatching(/^[0-9]{0,8}$/);

/** Response text and the reason it must produce, restated from the design (rule 3). */
const errorMessageArb: fc.Arbitrary<{ message: string; reason: Reason }> = fc.oneof(
  fillerArb.map((filler) => ({
    message: `requires missing scope read:graph:user ${filler}`,
    reason: 'MISSING_SCOPE' as const,
  })),
  fillerArb.map((filler) => ({
    message: `Forbidden ${filler}`,
    reason: 'NO_PERMISSION' as const,
  })),
  fillerArb.map((filler) => ({
    message: `rate limit exceeded ${filler}`,
    reason: 'TRANSIENT_ERROR' as const,
  })),
  fillerArb.map((filler) => ({
    message: `request timed out ${filler}`,
    reason: 'TRANSIENT_ERROR' as const,
  })),
  // Unrecognized text on an HTTP 200: a rejected request, still not an empty result.
  fillerArb.map((filler) => ({
    message: `unknown field ${filler}`,
    reason: 'TRANSIENT_ERROR' as const,
  })),
);

describe('Property 34: an HTTP response with errors or no data is never read as empty', () => {
  // Feature: intent-drift-guard, Property 34: TWG response classification never reports failure as empty
  it('HTTP 200 with a non-empty errors array maps to POSSIBLY_OMITTED with the matching reason', () => {
    fc.assert(
      fc.property(
        errorMessageArb,
        fc.option(fc.constant(null), { nil: undefined }),
        (error, data) => {
          const body = { ...(data === undefined ? {} : { data }), errors: [{ message: error.message }] };
          const failure = classifyTwgFailure(200, body);
          const result = classifyTwgResponses<number>([{ ok: false, failure }]);

          expect(result.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: error.reason });
        },
      ),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 34: TWG response classification never reports failure as empty
  it('permission and rate-limit statuses without a usable body are POSSIBLY_OMITTED', () => {
    const statusArb = fc.constantFrom(
      { status: 401, reason: 'NO_PERMISSION' as const },
      { status: 403, reason: 'NO_PERMISSION' as const },
      { status: 408, reason: 'TRANSIENT_ERROR' as const },
      { status: 429, reason: 'TRANSIENT_ERROR' as const },
      { status: 500, reason: 'TRANSIENT_ERROR' as const },
      { status: 502, reason: 'TRANSIENT_ERROR' as const },
      { status: 503, reason: 'TRANSIENT_ERROR' as const },
    );
    const bodyArb = fc.constantFrom<unknown>(null, undefined, {}, { data: null }, 'not json');

    fc.assert(
      fc.property(statusArb, bodyArb, ({ status, reason }, body) => {
        const failure = classifyTwgFailure(status, body);
        const result = classifyTwgResponses<number>([{ ok: false, failure }]);

        expect(result.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason });
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 34: TWG response classification never reports failure as empty
  it('retries exhausted and a page-guard hit are POSSIBLY_OMITTED / TRANSIENT_ERROR after any rows', () => {
    const exhaustedArb = fc.constantFrom<TwgFailureKind>('RATE_LIMITED', 'TRANSIENT', 'PAGE_GUARD', 'DEADLINE');

    fc.assert(
      fc.property(fc.array(okPageArb, { maxLength: 3 }), exhaustedArb, (read, kind) => {
        // Every read page is followed by a cursor, then the next page could not be read.
        const pages: TwgPageOutcome<number>[] = [
          ...read.map((item): TwgPageOutcome<number> =>
            item.ok ? { ok: true, page: { ...item.page, hasNextPage: true } } : item,
          ),
          { ok: false, failure: { kind, retryable: kind === 'RATE_LIMITED' || kind === 'TRANSIENT' } },
        ];
        const result = classifyTwgResponses(pages);

        expect(result.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' });
        expect(result.complete).toBe(false);
      }),
      RUNS,
    );
  });
});
