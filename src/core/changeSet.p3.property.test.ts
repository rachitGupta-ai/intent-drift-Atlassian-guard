/**
 * Property 3: Change_Set normalization idempotence (Req 4.6).
 *
 * Design statement: *for any* Change_Set, normalizing an already-normalized Change_Set produces
 * an identical Change_Set.
 * **Validates: Requirements 4.6**
 *
 * A Change_Set arrives from a Bitbucket pull request, from an agent calling `score_change_drift`,
 * and from a human typing into the panel, and those three disagree about almost every surface
 * detail: `./src/a.ts` against `src//a.ts` against `src\a.ts`, CRLF commit messages with trailing
 * whitespace, a different file order every time, a padded work item key, a `source` the caller
 * never filled in. `normalize` is where that variety ends, and idempotence is the claim that it
 * ends completely — that the canonical form is a fixed point rather than a slightly tidier draft
 * that a second pass would tidy further.
 *
 * The claim is load-bearing in two places. The `changeSetHash` keys the Criteria_Coverage cache
 * together with the contract hash (Req 6.6), so a normalization that drifted between passes would
 * miss the cache for a change already scored and pay for a second LLM call. And a Decision_Record
 * cites the hash as *which change was scored* (Req 18.5), so a set re-read from storage and
 * re-normalized has to hash to what the Verdict cited, or replay cannot find the change again.
 *
 * So the file pins idempotence in the three forms that matter:
 *
 * - `normalize(normalize(cs))` equals `normalize(cs)`, field order included, for canonical sets,
 *   for messy drafts, and for the junk a damaged record or an untyped boundary can hand over;
 * - any number of further passes still changes nothing — the fixed point is reached in one pass;
 * - every presentation of one change reaches the *same* canonical set and the same hash, which is
 *   what makes the cache key and the Decision_Record citation mean anything (Req 6.6).
 *
 * Purity rides along, because idempotence of a function that mutated its input or consulted
 * anything outside it would be an accident: two calls on the same draft agree, and the draft is
 * left exactly as the caller passed it (Req 8.5).
 *
 * Scope: `normalize` and `changeSetHash` only. Which field normalization does what — a blank work
 * item key dropped (Req 4.5), the operator cleared on a HUMAN set (Req 4.4), an unrecognized
 * authorship type read as AGENT (Req 11.5) — is `changeSet.test.ts`. Authorship classification
 * and risk markers are separate functions with their own tests.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { changeSetHash, normalize, type ChangeSetDraft } from './changeSet';
import { type ChangeSet, type ChangeSetSource, type PullRequestRef } from './types';
import {
  accountIdArb,
  authorshipTypeArb,
  changeSetArb,
  commitMessageArb,
  filePathArb,
  sha256Arb,
} from '../../test/arbitraries';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

/** Every arbitrary in order, as one arbitrary of the array. Order-preserving. */
const sequenceArb = <T>(arbs: readonly fc.Arbitrary<T>[]): fc.Arbitrary<T[]> =>
  arbs.reduce<fc.Arbitrary<T[]>>(
    (accumulated, arb) => accumulated.chain((values) => arb.map((value) => [...values, value])),
    fc.constant<T[]>([]),
  );

/** A permutation of `items`; the empty array is its own only permutation. */
const permutationArb = <T>(items: readonly T[]): fc.Arbitrary<T[]> =>
  items.length === 0
    ? fc.constant<T[]>([])
    : fc.shuffledSubarray([...items], { minLength: items.length, maxLength: items.length });

/* -------------------------------------------------------------------------- */
/* Canonical sets                                                             */
/* -------------------------------------------------------------------------- */

/**
 * A canonical Change_Set: whatever the generator produced, put through `normalize` once. The
 * generator stamps a random `changeSetHash`, so normalizing is also what makes the hash agree
 * with the content it describes.
 *
 * The shapes are named rather than left to chance: both sources, a HUMAN set (no operator), an
 * agent set with an `UNRESOLVED` operator (Req 4.4), an unlinked set (Req 4.5), and the
 * empty-paths corner where every collection normalization has nothing to work with.
 */
const canonicalChangeSetArb = (): fc.Arbitrary<ChangeSet> =>
  fc
    .oneof(
      changeSetArb(),
      changeSetArb({ source: 'PULL_REQUEST' }),
      changeSetArb({ source: 'PREFLIGHT' }),
      changeSetArb({ authorshipType: 'HUMAN' }),
      changeSetArb({ authorshipType: 'AGENT', unresolvedOperator: true }),
      changeSetArb({ authorshipType: 'MIXED', unresolvedOperator: false }),
      changeSetArb({ withWorkItem: false }),
      changeSetArb({ changedPaths: [] }),
      changeSetArb({ minPaths: 3 }),
    )
    .map(normalize);

/* -------------------------------------------------------------------------- */
/* Presentation churn: the same change, written differently                   */
/* -------------------------------------------------------------------------- */

/** Whitespace a client can wrap a value in, including line endings. `trim` erases all of it. */
const whitespaceArb = (): fc.Arbitrary<string> => fc.constantFrom('', ' ', '\t', '  ', '\n', ' \n ');

/** Trailing blanks on a line, which `normalizeText` strips per line. */
const lineBlanksArb = (): fc.Arbitrary<string> => fc.constantFrom('', ' ', '\t', '   ', ' \t ');

/** Line endings as the three platforms write them; all collapse to `\n`. */
const eolArb = (): fc.Arbitrary<string> => fc.constantFrom('\n', '\r\n', '\r');

/** `value` wrapped in whitespace. */
const paddedArb = (value: string): fc.Arbitrary<string> =>
  fc.tuple(whitespaceArb(), whitespaceArb()).map(([before, after]) => `${before}${value}${after}`);

/** The ways an absent string arrives: missing, empty, or blank — all of them name nothing. */
const absentStringArb = (): fc.Arbitrary<string | undefined> =>
  fc.constantFrom<string | undefined>(undefined, '', '   ', '\n', ' \t ');

/** A commit entry that says nothing, which normalization drops from the list. */
const blankTextArb = (): fc.Arbitrary<string> => fc.constantFrom('', '   ', '\r\n', ' \t\n ', '\n\n');

/**
 * `text` re-presented the way a client sends it: any line ending, trailing blanks on every line,
 * whitespace around the whole thing. Interior structure is untouched, because line *content* and
 * the blank lines between lines are text — only the surface churn is not.
 */
const textChurnArb = (text: string): fc.Arbitrary<string> => {
  const sourceLines = text.split('\n');
  return fc
    .record({
      eol: eolArb(),
      blanks: fc.array(lineBlanksArb(), {
        minLength: sourceLines.length,
        maxLength: sourceLines.length,
      }),
      before: whitespaceArb(),
      after: whitespaceArb(),
    })
    .map(
      ({ eol, blanks, before, after }) =>
        before +
        sourceLines.map((line, index) => `${line}${blanks[index] ?? ''}`).join(eol) +
        after,
    );
};

/** How a path was written. Every field is surface shape, none of it names a different file. */
interface PathStyle {
  readonly prefix: string;
  readonly suffix: string;
  readonly separator: string;
  readonly pad: string;
}

const pathStyleArb = (): fc.Arbitrary<PathStyle> =>
  fc.record({
    prefix: fc.constantFrom('', './', '/', './/', '././'),
    suffix: fc.constantFrom('', '/', '//', '/.'),
    // A Windows client writes `src\a.ts`; a path joined twice writes `src//a.ts`.
    separator: fc.constantFrom('/', '//', '\\', '/./'),
    pad: fc.constantFrom('', ' ', '\t', '  '),
  });

const applyStyle = (path: string, style: PathStyle | undefined): string =>
  style === undefined
    ? path
    : `${style.pad}${style.prefix}${path.split('/').join(style.separator)}${style.suffix}${style.pad}`;

/** A value in the path list that names no path at all. */
const blankPathArb = (): fc.Arbitrary<string> =>
  fc.constantFrom('', '   ', '.', './', '/', '//', '/./', '\\');

/**
 * The same file set, listed the way a client lists it: each path in some presentation, some paths
 * listed twice in two presentations, some entries naming nothing, the whole list in any order.
 * Normalization deduplicates and sorts, so all of it collapses to the canonical list.
 */
const pathsChurnArb = (paths: readonly string[]): fc.Arbitrary<string[]> =>
  fc
    .record({
      styles: fc.array(pathStyleArb(), { minLength: paths.length, maxLength: paths.length }),
      duplicates: fc.array(fc.option(pathStyleArb(), { nil: undefined }), {
        minLength: paths.length,
        maxLength: paths.length,
      }),
      blanks: fc.array(blankPathArb(), { maxLength: 3 }),
    })
    .map(({ styles, duplicates, blanks }) => [
      ...paths.flatMap((path, index) => {
        const again = duplicates[index];
        const written = applyStyle(path, styles[index]);
        return again === undefined ? [written] : [written, applyStyle(path, again)];
      }),
      ...blanks,
    ])
    .chain(permutationArb);

/**
 * The same commit messages: each one re-presented, blank entries interleaved. Order is *not*
 * churned — commit order is content, and normalization keeps it.
 */
const commitMessagesChurnArb = (messages: readonly string[]): fc.Arbitrary<string[]> =>
  fc
    .tuple(
      sequenceArb(messages.map((message) => textChurnArb(message))),
      fc.array(fc.array(blankTextArb(), { maxLength: 1 }), {
        minLength: messages.length + 1,
        maxLength: messages.length + 1,
      }),
    )
    .map(([churned, gaps]) => [
      ...(gaps[0] ?? []),
      ...churned.flatMap((message, index) => [message, ...(gaps[index + 1] ?? [])]),
    ]);

/** A pull request reference whose every field is blank, which points at nothing. */
const blankPrRefArb = (): fc.Arbitrary<PullRequestRef> =>
  fc
    .record({
      provider: fc.constantFrom<PullRequestRef['provider']>('bitbucket', 'github', 'other'),
      repository: fc.constantFrom('', '  '),
      id: fc.constantFrom('', ' '),
      url: fc.constantFrom('', '\t'),
    })
    .map((ref): PullRequestRef => ref);

/**
 * The same reference, strings padded. `provider` is left alone: it is a closed set, and an
 * unrecognized value legitimately reads as `other`, so padding it would name a different ref.
 */
const prRefChurnArb = (ref: PullRequestRef | undefined): fc.Arbitrary<PullRequestRef | undefined> =>
  ref === undefined
    ? fc.oneof(fc.constant(undefined), blankPrRefArb())
    : fc
        .record({
          repository: paddedArb(ref.repository),
          id: paddedArb(ref.id),
          url: paddedArb(ref.url),
          ari: ref.ari === undefined ? absentStringArb() : paddedArb(ref.ari),
        })
        .map((churn): PullRequestRef => ({ provider: ref.provider, ...churn }));

/**
 * The operator as a client supplies it, in every spelling that normalizes to the canonical one.
 *
 * On a HUMAN set there is no operator whatever was supplied (Req 4.4), so anything goes here. On
 * an agent set with no resolvable account, every way of saying "nobody" — absent, null, blank,
 * the marker itself — lands on `UNRESOLVED`.
 */
const operatorChurnArb = (clean: ChangeSet): fc.Arbitrary<ChangeSet['agentOperator'] | undefined> => {
  if (clean.authorshipType === 'HUMAN') {
    return fc.oneof(
      fc.constant<ChangeSet['agentOperator'] | undefined>(undefined),
      fc.constant<ChangeSet['agentOperator'] | undefined>(null),
      fc.constant<ChangeSet['agentOperator'] | undefined>('UNRESOLVED'),
      fc.constant<ChangeSet['agentOperator'] | undefined>('   '),
      accountIdArb(),
    );
  }
  if (clean.agentOperator === 'UNRESOLVED' || clean.agentOperator === null) {
    return fc.oneof(
      fc.constant<ChangeSet['agentOperator'] | undefined>(undefined),
      fc.constant<ChangeSet['agentOperator'] | undefined>(null),
      fc.constant<ChangeSet['agentOperator'] | undefined>('   '),
      paddedArb('UNRESOLVED'),
    );
  }
  return paddedArb(clean.agentOperator);
};

/**
 * The source as the client gave it, or absent.
 *
 * Dropping it is only the same change when the set is self-consistent, because normalization then
 * infers the source from the presence of a `prRef`. The generator only produces consistent sets,
 * and the guard says so rather than assuming it.
 */
const sourceChurnArb = (clean: ChangeSet): fc.Arbitrary<ChangeSetSource | undefined> => {
  const inferred: ChangeSetSource = clean.prRef === undefined ? 'PREFLIGHT' : 'PULL_REQUEST';
  return inferred === clean.source
    ? fc.constantFrom<ChangeSetSource | undefined>(clean.source, undefined)
    : fc.constant<ChangeSetSource | undefined>(clean.source);
};

/** The hash field as it arrives: absent, blank, stale, or correct. It is always recomputed. */
const hashChurnArb = (): fc.Arbitrary<string | undefined> =>
  fc.oneof(
    fc.constant<string | undefined>(undefined),
    fc.constant<string | undefined>(''),
    fc.constant<string | undefined>('nonsense'),
    sha256Arb(),
  );

/**
 * A draft that describes exactly the change `clean` describes, written the way a client writes it.
 *
 * Nothing here is content: path shape, path order, duplicate listings, blank entries, line
 * endings, trailing whitespace, padded identifiers, a derived field left out, a stale hash. If
 * `normalize` reacted to any of it, two submissions of one change would produce two canonical
 * sets, two hashes, and two coverage cache entries (Req 6.6).
 *
 * `dropUndefined` chooses between "the field is missing" and "the field is present and
 * undefined", which is the distinction `canonicalForm` fixes its shape to erase.
 */
const messyDraftArb = (clean: ChangeSet): fc.Arbitrary<ChangeSetDraft> =>
  fc
    .record({
      dropUndefined: fc.boolean(),
      changeSetHash: hashChurnArb(),
      workItemKey:
        clean.workItemKey === undefined ? absentStringArb() : paddedArb(clean.workItemKey),
      changedPaths: pathsChurnArb(clean.changedPaths),
      diffSummary: textChurnArb(clean.diffSummary),
      commitMessages: commitMessagesChurnArb(clean.commitMessages),
      authorAccountId:
        clean.authorAccountId === undefined ? absentStringArb() : paddedArb(clean.authorAccountId),
      authorshipType: fc.constant(clean.authorshipType),
      agentOperator: operatorChurnArb(clean),
      source: sourceChurnArb(clean),
      prRef: prRefChurnArb(clean.prRef),
      prOrigin: fc.constant(clean.prOrigin),
    })
    .map(({ dropUndefined, ...churn }): ChangeSetDraft => {
      const draft: ChangeSetDraft = { ...churn };
      if (dropUndefined) {
        for (const key of Object.keys(draft) as (keyof ChangeSetDraft)[]) {
          if (draft[key] === undefined) {
            delete draft[key];
          }
        }
      }
      return draft;
    });

/** A canonical set paired with a draft that says the same thing in a different hand. */
const canonicalAndMessyArb = (): fc.Arbitrary<readonly [ChangeSet, ChangeSetDraft]> =>
  canonicalChangeSetArb().chain((clean) =>
    messyDraftArb(clean).map((messy) => [clean, messy] as const),
  );

/* -------------------------------------------------------------------------- */
/* Junk drafts: the untyped boundary                                          */
/* -------------------------------------------------------------------------- */

/**
 * A draft from a damaged stored record or an untyped caller: missing fields, wrong types, nulls
 * inside the arrays, an authorship type that is not one.
 *
 * `normalize` is the boundary these cross, so idempotence has to hold here too — a projection that
 * threw or drifted on a malformed record would take the fail-safe path (Req 11.5) with it. What
 * the fields normalize *to* is not asserted; only that one pass reaches a fixed point.
 */
const junkDraftArb = (): fc.Arbitrary<ChangeSetDraft> =>
  fc
    .record(
      {
        changeSetHash: fc.oneof(sha256Arb(), fc.integer(), fc.constant(null)),
        workItemKey: fc.oneof(fc.constant('  IDG-7 '), fc.integer(), fc.constant(null)),
        changedPaths: fc.oneof(
          fc.constant(null),
          fc.integer(),
          fc.constant('src/a.ts'),
          fc.array(
            fc.oneof(filePathArb(), blankPathArb(), fc.constant(null), fc.integer()),
            { maxLength: 5 },
          ),
        ),
        diffSummary: fc.oneof(fc.constant(' removed  \r\n the tests '), fc.integer(), fc.constant(null)),
        commitMessages: fc.oneof(
          fc.constant(null),
          fc.integer(),
          fc.array(fc.oneof(commitMessageArb(), blankTextArb(), fc.constant(null), fc.integer()), {
            maxLength: 4,
          }),
        ),
        authorAccountId: fc.oneof(accountIdArb(), fc.integer(), fc.constant(null)),
        authorshipType: fc.oneof(authorshipTypeArb(), fc.constant('ROBOT'), fc.integer()),
        agentOperator: fc.oneof(accountIdArb(), fc.constant('   '), fc.integer(), fc.constant(null)),
        source: fc.oneof(fc.constant('PULL_REQUEST'), fc.constant('ELSEWHERE'), fc.integer()),
        prRef: fc.oneof(
          fc.constant(null),
          fc.integer(),
          blankPrRefArb(),
          fc.record({ provider: fc.constant('svn'), repository: fc.constant(' repo ') }),
        ),
        prOrigin: fc.oneof(fc.constant('DEV_INFO'), fc.constant('CARRIER_PIGEON'), fc.integer()),
      },
      { requiredKeys: [] },
    )
    // The point of the generator is values the type forbids, so the cast is the subject, not a
    // convenience: this is what an untyped boundary actually hands over.
    .map((draft) => draft as unknown as ChangeSetDraft);

/** Every draft shape `normalize` is asked to handle. */
const draftArb = (): fc.Arbitrary<ChangeSetDraft> =>
  fc.oneof(
    // An already-normalized set, which is the Change_Set the property statement names.
    canonicalChangeSetArb(),
    canonicalChangeSetArb().chain(messyDraftArb),
    junkDraftArb(),
    fc.constant<ChangeSetDraft>({}),
  );

/* -------------------------------------------------------------------------- */
/* Property 3                                                                 */
/* -------------------------------------------------------------------------- */

// Feature: intent-drift-guard, Property 3: Change_Set normalization idempotence
describe('Property 3: Change_Set normalization idempotence', () => {
  it('normalizing an already-normalized Change_Set changes nothing (Req 4.6)', () => {
    fc.assert(
      fc.property(draftArb(), (draft) => {
        const once = normalize(draft);
        const twice = normalize(once);

        expect(twice).toStrictEqual(once);
        // Field order included. The canonical rendering the hash is taken over is built from this
        // object, and a Decision_Record cites the result, so the two passes have to agree on the
        // serialization and not merely key by key.
        expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
        expect(twice.changeSetHash).toBe(once.changeSetHash);
      }),
      RUNS,
    );
  });

  it('the fixed point is reached in one pass and never moves again (Req 4.6)', () => {
    fc.assert(
      fc.property(draftArb(), fc.integer({ min: 2, max: 5 }), (draft, passes) => {
        const once = normalize(draft);
        const serialized = JSON.stringify(once);

        let result = once;
        for (let pass = 1; pass < passes; pass += 1) {
          result = normalize(result);
          // Checked every pass, so a set that drifted on the fourth is not hidden by one that
          // happened to drift back.
          expect(JSON.stringify(result)).toBe(serialized);
        }
      }),
      RUNS,
    );
  });

  it('every presentation of one change normalizes to the identical Change_Set (Req 4.6, 6.6)', () => {
    fc.assert(
      fc.property(canonicalAndMessyArb(), ([clean, messy]) => {
        const normalized = normalize(messy);

        expect(normalized).toStrictEqual(clean);
        expect(JSON.stringify(normalized)).toBe(JSON.stringify(clean));
        // One change, one hash: this is what lets the coverage cache answer a resubmission
        // without a second LLM call (Req 6.6).
        expect(changeSetHash(messy)).toBe(clean.changeSetHash);
      }),
      RUNS,
    );
  });

  it('the stamped hash is the hash of the normalized content, from either form (Req 4.6, 6.6)', () => {
    fc.assert(
      fc.property(draftArb(), (draft) => {
        const once = normalize(draft);

        expect(changeSetHash(draft)).toBe(once.changeSetHash);
        expect(changeSetHash(once)).toBe(once.changeSetHash);
        // The one field the hash cannot cover is the hash: a set carrying a stale or nonsense
        // stamp still hashes to the hash of its content.
        expect(changeSetHash({ ...once, changeSetHash: 'nonsense' })).toBe(once.changeSetHash);
      }),
      RUNS,
    );
  });

  it('a normalized set read back from storage is still a fixed point (Req 4.6, 18.5)', () => {
    fc.assert(
      fc.property(draftArb(), (draft) => {
        const once = normalize(draft);
        const roundTripped = JSON.parse(JSON.stringify(once)) as ChangeSet;

        // Replay re-reads a stored Change_Set and has to arrive at the hash the Verdict cited
        // (Req 18.5), so the JSON round trip must lose nothing normalization would restore
        // differently.
        expect(roundTripped).toStrictEqual(once);
        expect(normalize(roundTripped)).toStrictEqual(once);
        expect(changeSetHash(roundTripped)).toBe(once.changeSetHash);
      }),
      RUNS,
    );
  });

  it('normalization is pure and leaves the draft alone (Req 4.6, 8.5)', () => {
    fc.assert(
      fc.property(draftArb(), (draft) => {
        const before = JSON.stringify(draft);

        const first = normalize(draft);
        const second = normalize(draft);

        // Idempotence of a function that mutated its input or read anything outside it would be
        // an accident rather than a property.
        expect(second).toStrictEqual(first);
        expect(JSON.stringify(draft)).toBe(before);
      }),
      RUNS,
    );
  });
});
