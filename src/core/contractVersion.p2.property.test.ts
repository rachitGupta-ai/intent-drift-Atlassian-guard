/**
 * Property 2: Contract version idempotence on unchanged content (Req 2.3).
 *
 * Design statement: *for any* work item whose assembled content is unchanged, re-assembly returns
 * the existing latest version and creates no new version.
 *
 * Assembly reads Jira, Confluence, and the Teamwork Graph, so no two assemblies of an unchanged
 * work item are ever byte-identical: `assembledAt` moves, every source's `retrievedAt` moves, and
 * upstream is free to hand back sources, criteria, areas, dependencies, goals, and prior decision
 * ids in a different order each time. The property under test is that none of that churn is
 * *content*, and so none of it mints a version. Without it, a work item polled every few minutes
 * would accumulate a version per poll and every Verdict would cite a different contract version
 * for an unchanged mandate.
 *
 * Idempotence is only half a rule, though — a `nextVersion` that never created anything would
 * satisfy the statement above and be useless. So this file pins the whole decision, in the terms
 * `nextVersion` is specified in:
 *
 * - content hash equal to the stored latest's → the stored version comes back, by reference,
 *   with its number untouched (Req 2.3);
 * - otherwise → `latest.version + 1`, or {@link FIRST_VERSION} when nothing is stored yet,
 *   stamped with the hash of its own content (Req 2.1), carrying the amending user on a human
 *   amend (Req 2.4);
 * - and a version just created is itself immediately idempotent: feeding it back as the latest
 *   against the same assembly reuses it.
 *
 * Two further invariants ride along because they are what makes the reuse branch worth anything.
 * The decision is pure — same inputs, same answer — and neither argument is mutated, which is how
 * version immutability (Req 2.2) stays structural rather than conventional.
 *
 * Scope: the version decision only. Which fields the hash covers is `contractHash.ts` and
 * Property 1; the four worked branches (nothing stored, unchanged, changed, amended) with their
 * edge cases — a mis-stamped stored version, a damaged version counter, a foreign work item —
 * are in `contractVersion.test.ts`.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { contentHash, serializeContract, withContentHash } from './contractHash';
import { FIRST_VERSION, nextVersion } from './contractVersion';
import { type AccountId, type IntentContract } from './types';
import { accountIdArb, intentContractArb, isoInstantArb, phraseArb, sha256Arb } from '../../test/arbitraries';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/* -------------------------------------------------------------------------- */
/* Generation                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Contracts across the shapes the builder produces: free, `INSUFFICIENT_INTENT` (no criteria, no
 * declared areas — the empty-collection corner of the hash), and populated with Partial_Context
 * forced on and off. Naming the corners keeps them in every run rather than leaving them to
 * chance.
 */
const contractShapeArb = (): fc.Arbitrary<IntentContract> =>
  fc.oneof(
    intentContractArb(),
    intentContractArb({ status: 'INSUFFICIENT_INTENT' }),
    intentContractArb({ status: 'OK', partialContext: true, minCriteria: 1, minDeclaredAreas: 1 }),
    intentContractArb({ status: 'OK', partialContext: false, minCriteria: 1, minDeclaredAreas: 1 }),
  );

/**
 * A *stored* latest: a contract whose `contentHash` really is the hash of its content, at some
 * version ≥ 1. Self-consistency is the precondition of the reuse branch — `nextVersion`
 * deliberately refuses to hand back a version whose stamp disagrees with its own content — and
 * the version floor keeps `latest.version + 1` meaningful.
 */
const storedContractArb = (): fc.Arbitrary<IntentContract> =>
  fc
    .tuple(contractShapeArb(), fc.integer({ min: 1, max: 40 }))
    .map(([contract, version]) => withContentHash({ ...contract, version }));

/** A permutation of `items`; the empty array is its own only permutation. */
const permutationArb = <T>(items: readonly T[]): fc.Arbitrary<T[]> =>
  items.length === 0
    ? fc.constant<T[]>([])
    : fc.shuffledSubarray([...items], { minLength: items.length, maxLength: items.length });

/**
 * A re-assembly of `contract` that says exactly the same thing.
 *
 * Everything the design calls bookkeeping is re-drawn: the `version` and `contentHash` fields
 * arrive as placeholders from a fresh assembly, `assembledAt` and every `retrievedAt` move, an
 * `amendedBy` may or may not be carried over, and every set-like collection is permuted. The
 * content — work item, status, sources, criteria, areas, owning team, dependencies, goals, prior
 * decisions, completeness — is untouched.
 */
const reassemblyArb = (contract: IntentContract): fc.Arbitrary<IntentContract> =>
  fc
    .record({
      version: fc.integer({ min: 0, max: 60 }),
      contentHash: fc.oneof(fc.constant(''), sha256Arb()),
      assembledAt: isoInstantArb(),
      retrievals: fc.array(isoInstantArb(), {
        minLength: contract.intentSources.length,
        maxLength: contract.intentSources.length,
      }),
      intentSources: permutationArb(contract.intentSources),
      acceptanceCriteria: permutationArb(contract.acceptanceCriteria),
      declaredAreas: permutationArb(contract.declaredAreas),
      dependencies: permutationArb(contract.dependencies),
      goals: permutationArb(contract.goals),
      priorDecisionRecordIds: permutationArb(contract.priorDecisionRecordIds),
      amendedBy: fc.option(accountIdArb(), { nil: undefined }),
    })
    .map((churn) => ({
      ...contract,
      version: churn.version,
      contentHash: churn.contentHash,
      intentSources: churn.intentSources.map((source, index) => ({
        ...source,
        retrievedAt: churn.retrievals[index] ?? source.retrievedAt,
      })),
      acceptanceCriteria: churn.acceptanceCriteria,
      declaredAreas: churn.declaredAreas,
      dependencies: churn.dependencies,
      goals: churn.goals,
      priorDecisionRecordIds: churn.priorDecisionRecordIds,
      amendedBy: churn.amendedBy,
      assembledAt: churn.assembledAt,
    }));

/**
 * A genuine amendment of `contract`: one content field changed, in a way the arbitraries cannot
 * produce by coincidence, so "the content differs" is a fact about the input rather than a
 * probability. Each case is checked against the hash in the test that uses it.
 */
const amendmentArb = (contract: IntentContract): fc.Arbitrary<IntentContract> => {
  const sourceRef = contract.intentSources[0]?.ref ?? '';

  return fc.oneof(
    // A criterion whose id is outside the generated `AC-1 .. AC-n` range.
    phraseArb(3, 8).map((text) => ({
      ...contract,
      acceptanceCriteria: [...contract.acceptanceCriteria, { id: 'AC-AMENDED', text, sourceRef }],
    })),
    // A declared area under a root the glob arbitrary never uses.
    fc.constant<IntentContract>({
      ...contract,
      declaredAreas: [
        ...contract.declaredAreas,
        { kind: 'PATH_GLOB', value: 'infra/terraform/**', sourceRef },
      ],
    }),
    // The status flips, which is the INSUFFICIENT_INTENT ↔ OK transition a refresh can cause.
    fc.constant<IntentContract>({
      ...contract,
      status: contract.status === 'OK' ? 'INSUFFICIENT_INTENT' : 'OK',
    }),
    // Ownership moves to a team ari outside the generated id range.
    fc.constant<IntentContract>({ ...contract, owningTeamAri: 'ari:cloud:teams:ffffffff/team/0' }),
    // A prior Decision_Record id that is not a uuid, so it cannot collide with a generated one.
    fc.constant<IntentContract>({
      ...contract,
      priorDecisionRecordIds: [...contract.priorDecisionRecordIds, 'dr-amendment'],
    }),
  );
};

/**
 * The `amendedBy` argument as callers supply it: absent or null for an app-initiated assembly, an
 * account id for a human amend, and the untidy values a UI can send (padded, blank).
 */
const amenderArb = (): fc.Arbitrary<AccountId | null | undefined> =>
  fc.oneof(
    fc.constant(undefined),
    fc.constant(null),
    accountIdArb(),
    accountIdArb().map((id) => `  ${id}  `),
    fc.constant('   '),
  );

/** The account id `nextVersion` should record for `amendedBy`, or undefined for none. */
const expectedAmender = (amendedBy: AccountId | null | undefined): AccountId | undefined => {
  if (typeof amendedBy !== 'string') {
    return undefined;
  }
  const trimmed = amendedBy.trim();
  return trimmed.length === 0 ? undefined : trimmed;
};

/** A stored latest paired with a content-equivalent re-assembly of it. */
const storedAndReassemblyArb = (): fc.Arbitrary<[IntentContract, IntentContract]> =>
  storedContractArb().chain((stored) =>
    reassemblyArb(stored).map((reassembled) => [stored, reassembled]),
  );

/** A stored latest paired with a re-assembly whose content genuinely changed. */
const storedAndAmendmentArb = (): fc.Arbitrary<[IntentContract, IntentContract]> =>
  storedContractArb().chain((stored) =>
    reassemblyArb(stored)
      .chain((reassembled) => amendmentArb(reassembled))
      .map((amended) => [stored, amended]),
  );

/* -------------------------------------------------------------------------- */
/* Property 2                                                                 */
/* -------------------------------------------------------------------------- */

// Feature: intent-drift-guard, Property 2: Contract version idempotence on unchanged content
describe('Property 2: Contract version idempotence on unchanged content', () => {
  it('re-assembly of unchanged content returns the stored latest and creates nothing (Req 2.3)', () => {
    fc.assert(
      fc.property(storedAndReassemblyArb(), ([stored, reassembled]) => {
        // The premise: fresh instants and reordered collections are not content. If this fails,
        // the canonical projection has started reacting to bookkeeping (Req 2.1).
        expect(contentHash(reassembled)).toBe(stored.contentHash);

        const decision = nextVersion(stored, reassembled);

        expect(decision.created).toBe(false);
        // By reference: the caller must get the stored document back, not a copy that might
        // differ from what is in storage.
        expect(decision.contract).toBe(stored);
        expect(decision.contract.version).toBe(stored.version);
        expect(decision.previousVersion).toBe(stored.version);
        expect(decision.contentHash).toBe(stored.contentHash);
      }),
      RUNS,
    );
  });

  it('an amend that changed nothing still reuses the stored version and records no amender (Req 2.3)', () => {
    fc.assert(
      fc.property(storedAndReassemblyArb(), amenderArb(), ([stored, reassembled], amendedBy) => {
        const decision = nextVersion(stored, reassembled, amendedBy);

        // Req 2.3 beats Req 2.4 here: there is no new version for the amending user to be
        // recorded on, and minting one whose only difference is the name of whoever pressed
        // refresh is exactly the dedup Req 2.3 asks for.
        expect(decision.created).toBe(false);
        expect(decision.contract).toBe(stored);
        expect(decision.contract.amendedBy).toBe(stored.amendedBy);
      }),
      RUNS,
    );
  });

  it('repeated re-assembly of unchanged content never mints a version (Req 2.3)', () => {
    fc.assert(
      fc.property(
        storedContractArb().chain((stored) =>
          fc
            .array(reassemblyArb(stored), { minLength: 1, maxLength: 6 })
            .map((reassemblies) => [stored, reassemblies] as const),
        ),
        ([stored, reassemblies]) => {
          // The polling loop: each decision's contract becomes the stored latest for the next
          // assembly, as `getOrAssemble` would do.
          let latest = stored;
          for (const reassembled of reassemblies) {
            const decision = nextVersion(latest, reassembled);

            expect(decision.created).toBe(false);
            expect(decision.contract).toBe(stored);
            latest = decision.contract;
          }

          expect(latest.version).toBe(stored.version);
          expect(latest.contentHash).toBe(stored.contentHash);
        },
      ),
      RUNS,
    );
  });

  it('changed content increments the version and stamps its own hash (Req 2.1, 2.4)', () => {
    fc.assert(
      fc.property(storedAndAmendmentArb(), amenderArb(), ([stored, amended], amendedBy) => {
        const hash = contentHash(amended);

        // The premise, mirrored: a changed content field does reach the hash.
        expect(hash).not.toBe(stored.contentHash);

        const decision = nextVersion(stored, amended, amendedBy);

        expect(decision.created).toBe(true);
        expect(decision.contract.version).toBe(stored.version + 1);
        expect(decision.previousVersion).toBe(stored.version);

        // The new version's stamp describes the new version, which is what lets a Verdict cite
        // it and the coverage cache key off it (Req 6.6).
        expect(decision.contentHash).toBe(hash);
        expect(decision.contract.contentHash).toBe(hash);
        expect(contentHash(decision.contract)).toBe(hash);

        // The amending user is recorded on the version that was actually created (Req 2.4), and
        // an app-assembled version never inherits one from the assembly input.
        expect(decision.contract.amendedBy).toBe(expectedAmender(amendedBy));
      }),
      RUNS,
    );
  });

  it('the created version is immediately idempotent (Req 2.1, 2.3)', () => {
    fc.assert(
      fc.property(storedAndAmendmentArb(), amenderArb(), ([stored, amended], amendedBy) => {
        const created = nextVersion(stored, amended, amendedBy);
        const again = nextVersion(created.contract, amended, amendedBy);

        // Closing the loop: one amendment produces one version, however many times the
        // assembly that produced it is repeated.
        expect(again.created).toBe(false);
        expect(again.contract).toBe(created.contract);
        expect(again.contract.version).toBe(stored.version + 1);
      }),
      RUNS,
    );
  });

  it('with nothing stored, the first version is created at version 1 (Req 2.1)', () => {
    fc.assert(
      fc.property(
        contractShapeArb(),
        amenderArb(),
        fc.constantFrom<null | undefined>(null, undefined),
        (assembled, amendedBy, absentLatest) => {
          const decision = nextVersion(absentLatest, assembled, amendedBy);

          expect(decision.created).toBe(true);
          expect(decision.previousVersion).toBeNull();
          expect(decision.contract.version).toBe(FIRST_VERSION);
          expect(decision.contract.contentHash).toBe(contentHash(assembled));
          expect(decision.contract.amendedBy).toBe(expectedAmender(amendedBy));
        },
      ),
      RUNS,
    );
  });

  it('the decision is pure and mutates neither argument (Req 2.2, 8.5)', () => {
    fc.assert(
      fc.property(
        fc.oneof(storedAndReassemblyArb(), storedAndAmendmentArb()),
        amenderArb(),
        ([stored, assembled], amendedBy) => {
          const storedBefore = serializeContract(stored);
          const assembledBefore = serializeContract(assembled);

          const first = nextVersion(stored, assembled, amendedBy);
          const second = nextVersion(stored, assembled, amendedBy);

          expect(second).toStrictEqual(first);

          // Immutability is structural, not conventional: a stored version is never rewritten
          // in place, and the assembly input is left for the caller to reuse.
          expect(serializeContract(stored)).toBe(storedBefore);
          expect(serializeContract(assembled)).toBe(assembledBefore);
        },
      ),
      RUNS,
    );
  });
});
