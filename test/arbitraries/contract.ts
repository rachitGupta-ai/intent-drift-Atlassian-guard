/**
 * Arbitraries for the Intent_Contract and its parts (Req 1, 2, 3).
 *
 * The contract generator keeps its parts referentially consistent: every `AcceptanceCriterion`
 * and `DeclaredArea` carries the `ref` of a source that is actually in `intentSources`, so
 * anything that joins criteria or areas back to their source sees real links (Req 1.4, 1.5).
 */

import fc from 'fast-check';

import {
  COMPLETENESS_CATEGORIES,
  COMPLETENESS_STATES,
  DECLARED_AREA_KINDS,
  INTENT_SOURCE_CATEGORIES,
  OMISSION_REASONS,
  type AcceptanceCriterion,
  type CompletenessCategory,
  type CompletenessEntry,
  type ContextCompleteness,
  type ContractStatus,
  type DeclaredArea,
  type DeclaredAreaKind,
  type IntentContract,
  type IntentDependency,
  type IntentGoal,
  type IntentSource,
  type IntentSourceCategory,
  type OmissionReason,
} from '../../src/core/types';
import {
  accountIdArb,
  ariArb,
  idArb,
  isoInstantArb,
  pathGlobArb,
  phraseArb,
  sha256Arb,
  urlArb,
  wordArb,
  workItemKeyArb,
} from './primitives';

export const intentSourceCategoryArb = (): fc.Arbitrary<IntentSourceCategory> =>
  fc.constantFrom(...INTENT_SOURCE_CATEGORIES);

/** An Intent_Source identified by an ARI or a URL, with its retrieval timestamp (Req 1.3). */
export const intentSourceArb = (
  category?: IntentSourceCategory,
): fc.Arbitrary<IntentSource> =>
  fc.record({
    ref: fc.oneof(ariArb('jira', 'issue'), ariArb('confluence', 'page'), urlArb()),
    category: category === undefined ? intentSourceCategoryArb() : fc.constant(category),
    title: phraseArb(2, 6),
    retrievedAt: isoInstantArb(),
  });

/** Distinct sources, keyed by `ref` so no two sources collide. */
export const intentSourcesArb = (minLength = 1, maxLength = 5): fc.Arbitrary<IntentSource[]> =>
  fc.uniqueArray(intentSourceArb(), { selector: (source) => source.ref, minLength, maxLength });

/**
 * Acceptance_Criteria linked to one of `sourceRefs`. Ids are `AC-1 .. AC-n`, which is both the
 * shape the extractor produces and the shape the deterministic provider looks for when a commit
 * message references a criterion explicitly.
 */
export const acceptanceCriteriaArb = (
  sourceRefs: string[],
  minLength = 0,
  maxLength = 6,
): fc.Arbitrary<AcceptanceCriterion[]> =>
  fc
    .array(
      fc.record({
        text: phraseArb(4, 14),
        sourceRef: fc.constantFrom(...sourceRefs),
      }),
      { minLength, maxLength },
    )
    .map((criteria) =>
      criteria.map((criterion, index) => ({
        id: `AC-${index + 1}`,
        text: criterion.text,
        sourceRef: criterion.sourceRef,
      })),
    );

export const declaredAreaKindArb = (): fc.Arbitrary<DeclaredAreaKind> =>
  fc.constantFrom(...DECLARED_AREA_KINDS);

/** A Declared_Area whose `value` suits its `kind`: a glob for paths, a name otherwise (Req 1.5). */
export const declaredAreaArb = (sourceRefs: string[]): fc.Arbitrary<DeclaredArea> =>
  declaredAreaKindArb().chain((kind) =>
    fc.record({
      kind: fc.constant(kind),
      value: kind === 'PATH_GLOB' ? pathGlobArb() : wordArb(),
      sourceRef: fc.constantFrom(...sourceRefs),
    }),
  );

/** Declared_Areas distinct by `(kind, value)`, the order `canonicalize` sorts them in. */
export const declaredAreasArb = (
  sourceRefs: string[],
  minLength = 0,
  maxLength = 5,
): fc.Arbitrary<DeclaredArea[]> =>
  fc.uniqueArray(declaredAreaArb(sourceRefs), {
    selector: (area) => `${area.kind}:${area.value}`,
    minLength,
    maxLength,
  });

export const omissionReasonArb = (): fc.Arbitrary<Exclude<OmissionReason, null>> =>
  fc.constantFrom(...OMISSION_REASONS);

/**
 * One category entry. `reason` is non-null exactly when the state is `POSSIBLY_OMITTED`:
 * a retrieved or genuinely empty category has nothing to explain (Req 3.2, 3.3).
 */
export const completenessEntryArb = (): fc.Arbitrary<CompletenessEntry> =>
  fc.constantFrom(...COMPLETENESS_STATES).chain(
    (state): fc.Arbitrary<CompletenessEntry> =>
      state === 'POSSIBLY_OMITTED'
        ? fc.record({ state: fc.constant(state), reason: omissionReasonArb() })
        : fc.record({ state: fc.constant(state), reason: fc.constant(null) }),
  );

/**
 * A Context_Completeness report over all seven categories (Req 3.1). `partial` is always
 * derived, never generated independently, so the invariant "partial iff some category is
 * POSSIBLY_OMITTED" holds for every sample.
 *
 * @param partial - force the Partial_Context state on (`true`) or off (`false`).
 */
export const contextCompletenessArb = (partial?: boolean): fc.Arbitrary<ContextCompleteness> =>
  fc
    .tuple(
      fc.array(completenessEntryArb(), {
        minLength: COMPLETENESS_CATEGORIES.length,
        maxLength: COMPLETENESS_CATEGORIES.length,
      }),
      fc.integer({ min: 0, max: COMPLETENESS_CATEGORIES.length - 1 }),
      omissionReasonArb(),
    )
    .map(([entries, pinnedIndex, pinnedReason]) => {
      const categories = {} as Record<CompletenessCategory, CompletenessEntry>;
      COMPLETENESS_CATEGORIES.forEach((category, index) => {
        const entry: CompletenessEntry = entries[index] ?? { state: 'RETRIEVED', reason: null };
        if (partial === false && entry.state === 'POSSIBLY_OMITTED') {
          categories[category] = { state: 'RETRIEVED', reason: null };
          return;
        }
        if (partial === true && index === pinnedIndex) {
          categories[category] = { state: 'POSSIBLY_OMITTED', reason: pinnedReason };
          return;
        }
        categories[category] = entry;
      });
      return {
        categories,
        partial: COMPLETENESS_CATEGORIES.some(
          (category) => categories[category].state === 'POSSIBLY_OMITTED',
        ),
      };
    });

export const intentDependencyArb = (): fc.Arbitrary<IntentDependency> =>
  fc.oneof(
    fc.record({ workItemAri: ariArb('jira', 'issue') }),
    fc.record({ serviceAri: ariArb('graph', 'service') }),
  );

export const intentGoalArb = (): fc.Arbitrary<IntentGoal> =>
  fc.record({ ari: ariArb('jira', 'goal'), title: phraseArb(2, 5) });

export interface IntentContractConstraints {
  /** Pin the status. `INSUFFICIENT_INTENT` yields no criteria and no declared areas (Req 1.7). */
  status?: ContractStatus;
  /** Pin the work item key, e.g. to match a Change_Set. */
  workItemKey?: string;
  /** Force the Partial_Context state on or off (Req 3.4, 3.5). */
  partialContext?: boolean;
  /** Require at least this many Acceptance_Criteria; ignored for INSUFFICIENT_INTENT. */
  minCriteria?: number;
  /** Require at least this many Declared_Areas; ignored for INSUFFICIENT_INTENT. */
  minDeclaredAreas?: number;
}

/**
 * A complete Intent_Contract.
 *
 * An `INSUFFICIENT_INTENT` contract is generated as the real builder would produce it: the work
 * item itself was read, but it yielded no criteria, no declared areas, and no linked sources
 * (Req 1.7).
 */
export const intentContractArb = (
  constraints: IntentContractConstraints = {},
): fc.Arbitrary<IntentContract> =>
  (constraints.status === undefined
    ? fc.constantFrom<ContractStatus>('OK', 'INSUFFICIENT_INTENT')
    : fc.constant(constraints.status)
  ).chain((status) => {
    const insufficient = status === 'INSUFFICIENT_INTENT';
    const sourcesArb = insufficient
      ? fc.array(intentSourceArb('WORK_ITEM'), { minLength: 1, maxLength: 1 })
      : intentSourcesArb(1, 5);

    return sourcesArb.chain((intentSources) => {
      const sourceRefs = intentSources.map((source) => source.ref);
      return fc.record({
        workItemKey:
          constraints.workItemKey === undefined
            ? workItemKeyArb()
            : fc.constant(constraints.workItemKey),
        version: fc.integer({ min: 1, max: 25 }),
        contentHash: sha256Arb(),
        status: fc.constant(status),
        intentSources: fc.constant(intentSources),
        acceptanceCriteria: insufficient
          ? fc.constant<AcceptanceCriterion[]>([])
          : acceptanceCriteriaArb(sourceRefs, constraints.minCriteria ?? 0, 6),
        declaredAreas: insufficient
          ? fc.constant<DeclaredArea[]>([])
          : declaredAreasArb(sourceRefs, constraints.minDeclaredAreas ?? 0, 5),
        owningTeamAri: fc.option(ariArb('teams', 'team'), { nil: undefined }),
        dependencies: fc.array(intentDependencyArb(), { maxLength: 4 }),
        goals: fc.array(intentGoalArb(), { maxLength: 3 }),
        priorDecisionRecordIds: fc.uniqueArray(idArb(), { maxLength: 3 }),
        contextCompleteness: contextCompletenessArb(constraints.partialContext),
        amendedBy: fc.option(accountIdArb(), { nil: undefined }),
        assembledAt: isoInstantArb(),
      });
    });
  });
