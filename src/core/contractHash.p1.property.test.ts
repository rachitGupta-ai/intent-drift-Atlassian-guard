/**
 * Property 1: Contract serialization round-trip (Req 2.6).
 *
 * Design statement: *for any* assembled Intent_Contract, serializing then deserializing it
 * yields an equivalent contract with an identical `contentHash`.
 *
 * The statement has two halves, and a serializer can satisfy one while quietly breaking the
 * other, so this file pins both:
 *
 * - *identical hash* — `canonicalize` and `contentHash` agree across the round trip, and the
 *   stored `contentHash` field comes back as stored rather than recomputed. This is what lets a
 *   contract be written to storage and read back without the version decision (Req 2.3) or the
 *   Criteria_Coverage cache key (Req 6.6) seeing a different contract than the one that was
 *   written.
 * - *equivalent contract* — every field survives, bookkeeping included. The hash deliberately
 *   ignores `version`, `assembledAt`, each source's `retrievedAt`, and `amendedBy`
 *   (see `contractHash.ts`), so a serializer that dropped all four would still produce matching
 *   hashes and would still be wrong: a Verdict has to name the exact contract version in force,
 *   and an amendment has to keep the user who made it. Asserting the hash alone would let that
 *   pass, which is why the bookkeeping and collection-order cases below exist.
 *
 * The one difference the round trip is allowed is absent-versus-`undefined` on an optional
 * field: `JSON.parse` cannot produce a key whose value is `undefined`, so an in-memory contract
 * carrying `owningTeamAri: undefined` comes back without the key. {@link stripUndefined}
 * normalizes that away so the comparison can otherwise be strict.
 *
 * Scope: round-trip fidelity only. Which fields the hash covers, and what the hash reacts to, is
 * the subject of the worked examples in `contractHash.test.ts`; the version decision built on top
 * of this is Property 2 (`contractVersion`).
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  canonicalize,
  contentHash,
  deserializeContract,
  serializeContract,
  withContentHash,
} from './contractHash';
import { type IntentContract } from './types';
import { intentContractArb } from '../../test/arbitraries';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/* -------------------------------------------------------------------------- */
/* Generation                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Contracts across the shapes the builder can produce: a free contract, an
 * `INSUFFICIENT_INTENT` one (no sources beyond the work item, no criteria, no declared areas),
 * and populated contracts with Partial_Context forced on and off. Free generation reaches these
 * eventually; naming them keeps every corner in every run rather than leaving the empty-collection
 * and partial-context cases to chance.
 */
const contractShapeArb = (): fc.Arbitrary<IntentContract> =>
  fc.oneof(
    intentContractArb(),
    intentContractArb({ status: 'INSUFFICIENT_INTENT' }),
    intentContractArb({
      status: 'OK',
      partialContext: true,
      minCriteria: 1,
      minDeclaredAreas: 1,
    }),
    intentContractArb({
      status: 'OK',
      partialContext: false,
      minCriteria: 1,
      minDeclaredAreas: 1,
    }),
  );

/**
 * An *assembled* contract, in the design's sense, plus the storage case.
 *
 * `intentContractArb` draws `contentHash` independently of the content, which is the right model
 * for a document read back from storage — `deserializeContract` returns the stored hash as
 * stored, whatever it says. Mapping through `withContentHash` covers the other case: a contract
 * freshly assembled, whose stored hash really is the hash of its content. Both must round-trip,
 * and only the second can check that a self-consistent contract stays self-consistent.
 */
const assembledContractArb = (): fc.Arbitrary<IntentContract> =>
  fc.oneof(contractShapeArb(), contractShapeArb().map(withContentHash));

/* -------------------------------------------------------------------------- */
/* Equivalence                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Drops every `undefined`-valued key at any depth.
 *
 * `fc.option(..., { nil: undefined })` inside `fc.record` yields the key with the value
 * `undefined`, and so does a hand-built contract written as `{ ...contract, amendedBy: undefined }`.
 * No JSON document can carry that, so it is the one thing the round trip may normalize. Removing
 * it on the expected side lets everything else be compared strictly.
 */
const stripUndefined = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(stripUndefined);
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item !== undefined) {
        result[key] = stripUndefined(item);
      }
    }
    return result;
  }
  return value;
};

/* -------------------------------------------------------------------------- */
/* Property 1                                                                 */
/* -------------------------------------------------------------------------- */

// Feature: intent-drift-guard, Property 1: Contract serialization round-trip
describe('Property 1: Contract serialization round-trip', () => {
  it('deserializing a serialized contract yields a structurally equivalent contract (Req 2.6)', () => {
    fc.assert(
      fc.property(assembledContractArb(), (contract) => {
        const restored = deserializeContract(serializeContract(contract));

        // Strict, modulo absent-vs-undefined on optional fields: no field added, dropped,
        // retyped, or re-valued anywhere in the document.
        expect(restored).toStrictEqual(stripUndefined(contract));
      }),
      RUNS,
    );
  });

  it('the round trip preserves the content hash and the canonical form (Req 2.6)', () => {
    fc.assert(
      fc.property(assembledContractArb(), (contract) => {
        const restored = deserializeContract(serializeContract(contract));

        // The canonical string first: it localizes a failure to a field, where the digest only
        // says "different".
        expect(canonicalize(restored)).toBe(canonicalize(contract));
        expect(contentHash(restored)).toBe(contentHash(contract));

        // The stored field travels as data, not recomputed on read.
        expect(restored.contentHash).toBe(contract.contentHash);

        // A contract whose stored hash matched its content still matches after the round trip,
        // so a freshly assembled contract stays self-consistent in storage (Req 2.1).
        if (contract.contentHash === contentHash(contract)) {
          expect(restored.contentHash).toBe(contentHash(restored));
        }
      }),
      RUNS,
    );
  });

  it('the round trip preserves the bookkeeping the hash ignores (Req 2.1, 2.6)', () => {
    fc.assert(
      fc.property(assembledContractArb(), (contract) => {
        const restored = deserializeContract(serializeContract(contract));

        // None of these four is covered by the hash, so the hash assertions above cannot see
        // them go missing. A Verdict names the contract version in force, and an amendment has
        // to keep its author, so losing any of them is a real defect.
        expect(restored.version).toBe(contract.version);
        expect(restored.assembledAt).toBe(contract.assembledAt);
        expect(restored.amendedBy).toBe(contract.amendedBy);
        expect(restored.intentSources.map((source) => source.retrievedAt)).toEqual(
          contract.intentSources.map((source) => source.retrievedAt),
        );
      }),
      RUNS,
    );
  });

  it('the round trip preserves stored collection order, which the canonical form does not (Req 2.6)', () => {
    fc.assert(
      fc.property(assembledContractArb(), (contract) => {
        const restored = deserializeContract(serializeContract(contract));

        // `canonicalize` sorts these; `serializeContract` must not. Order carries no meaning to
        // the scorer, but a contract read back reordered is not the document that was written.
        expect(restored.intentSources).toEqual(contract.intentSources);
        expect(restored.acceptanceCriteria).toEqual(contract.acceptanceCriteria);
        expect(restored.declaredAreas).toEqual(contract.declaredAreas);
        expect(restored.dependencies).toEqual(contract.dependencies);
        expect(restored.goals).toEqual(contract.goals);
        expect(restored.priorDecisionRecordIds).toEqual(contract.priorDecisionRecordIds);
      }),
      RUNS,
    );
  });

  it('the round trip is a fixed point: a second pass changes neither bytes nor contract (Req 2.6)', () => {
    fc.assert(
      fc.property(assembledContractArb(), (contract) => {
        const once = serializeContract(contract);
        const restored = deserializeContract(once);
        const twice = serializeContract(restored);

        // Byte-identical, so storage can be rewritten from a read-back contract without the
        // document churning — and so the round trip cannot be slowly losing information one
        // pass at a time.
        expect(twice).toBe(once);
        expect(deserializeContract(twice)).toStrictEqual(restored);
      }),
      RUNS,
    );
  });
});
