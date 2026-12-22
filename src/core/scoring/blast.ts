/**
 * Blast_Radius scoring component (Req 7).
 *
 * The component answers one question: how far outside its own team and its own dependency island
 * does this change reach? Two counts carry the answer — distinct *non-owning* teams that own the
 * changed areas, and work items or services that depend on the Work_Item — and a saturating
 * curve turns them into a Component_Score in [0, 1].
 *
 * Why a saturating curve rather than a ratio: reach is unbounded (a change can touch twenty
 * teams) while a Component_Score is not, and the difference between one and two impacted teams
 * matters far more than the difference between eleven and twelve. `1 - exp(-(t/teamK + d/depK))`
 * gives both properties at once: it is 0 at the origin, strictly increasing in each count,
 * asymptotic to 1, and shaped by the two configured constants (Req 7.2).
 *
 * Graph reads are not this module's job. Resolving owners and dependents means Teamwork Graph
 * traversals as the requesting user, which belongs in `src/services/blastResolver.ts` (task 17.3)
 * behind the injected {@link BlastResolver} interface. The core keeps the arithmetic, the
 * de-duplication, and the exclusion rule — all pure, all deterministic (Req 8.5, 8.7).
 *
 * When the graph cannot answer, the component says so instead of guessing. If both the ownership
 * and the dependency category come back omitted or unavailable, the result is `EXCLUDED` with
 * `BLAST_RADIUS_UNAVAILABLE` (Req 7.4) and the composite scorer renormalizes the remaining
 * weights (Req 8.1). A resolver that throws, or a deadline already spent, reads the same way: a
 * component converts its own failures into `EXCLUDED` rather than throwing at the scorer.
 */

import type { Deadline } from '../deadline';
import type {
  Actor,
  BlastSaturation,
  ChangeSet,
  CompletenessEntry,
  ComponentResult,
  DriftConfiguration,
  IntentContract,
} from '../types';
import { COMPLETENESS_STATES, EXCLUDED } from '../types';

/* -------------------------------------------------------------------------- */
/* Resolver contract                                                          */
/* -------------------------------------------------------------------------- */

/** A team that owns part of what the Change_Set touched, identified by ARI (Req 7.3). */
export interface ImpactedTeam {
  /** Team ARI. Required: it is the de-duplication identity and what the UI links to. */
  ari: string;
  /** Display name when the graph exposed one. */
  name?: string;
}

/** Something downstream of the Work_Item that the change could disturb (Req 7.1, 7.3). */
export interface ImpactedDependent {
  /** Work-item or service ARI. Required, for the same reason as {@link ImpactedTeam.ari}. */
  ari: string;
  kind: 'WORK_ITEM' | 'SERVICE';
  /** Display title when the graph exposed one. */
  title?: string;
}

/**
 * What the resolver found, and how much it could see.
 *
 * The two {@link CompletenessEntry} fields are the `TEAM_OWNERSHIP` and `DEPENDENCIES` categories
 * of the Context_Completeness report (Req 3.1). They are what lets the component tell "no other
 * team owns any of this" (`EMPTY`) apart from "the graph would not say" (`POSSIBLY_OMITTED`) —
 * the distinction Req 3.2 and 3.3 exist to protect, and the one Req 7.4 keys the exclusion on.
 */
export interface BlastRadiusResolution {
  /** Teams touched. The component drops the contract's own owning team and de-duplicates. */
  impactedTeams: ImpactedTeam[];
  /** Dependent work items and services. De-duplicated by the component. */
  dependents: ImpactedDependent[];
  /** Retrieval outcome for the `TEAM_OWNERSHIP` category. */
  ownership: CompletenessEntry;
  /** Retrieval outcome for the `DEPENDENCIES` category. */
  dependencies: CompletenessEntry;
}

/**
 * Resolves blast radius through the Teamwork Graph as the requesting user (Req 7.1, 1.2).
 *
 * Implemented in `src/services/blastResolver.ts`; stubbed in tests. Implementations are expected
 * to report omissions through the completeness entries rather than by throwing, but the component
 * treats a thrown error as an unavailable resolution anyway.
 */
export interface BlastResolver {
  resolve(
    contract: IntentContract,
    changeSet: ChangeSet,
    deadline: Deadline,
    actor: Actor,
  ): Promise<BlastRadiusResolution>;
}

/* -------------------------------------------------------------------------- */
/* Component detail                                                           */
/* -------------------------------------------------------------------------- */

/**
 * The evidence attached to the `ComponentResult`, carried on the same shape whether the component
 * scored or excluded (Req 7.3). `teamCount` is also what the decision chain reads for the
 * blast-radius ASK floor at `blastRadiusTeamFloor` (Req 10.4), so it is stated explicitly rather
 * than left for a caller to re-derive from the lists.
 */
export interface BlastRadiusDetail {
  /** De-duplicated, owning-team excluded, sorted by ARI. */
  impactedTeams: ImpactedTeam[];
  /** De-duplicated, sorted by ARI. */
  dependents: ImpactedDependent[];
  /** `impactedTeams.length`: the `t` of the score, and the input to the ASK floor (Req 10.4). */
  teamCount: number;
  /** `dependents.length`: the `d` of the score. */
  dependentCount: number;
  ownership: CompletenessEntry;
  dependencies: CompletenessEntry;
}

/* -------------------------------------------------------------------------- */
/* The score (Req 7.2, 7.5)                                                   */
/* -------------------------------------------------------------------------- */

/** Whole, non-negative counts. `Infinity` survives (it saturates); anything unusable becomes 0. */
const countOf = (value: number): number => {
  if (Number.isFinite(value)) {
    return Math.max(0, Math.floor(value));
  }

  return value === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : 0;
};

/**
 * One `count / k` term of the exponent.
 *
 * A zero count contributes nothing whatever `k` is, so `0 / 0` never arises. A non-positive or
 * non-finite `k` cannot reach here through a stored configuration — `validateConfiguration`
 * rejects it (Req 9.2) — but if a bug or an unmigrated record produced one, the term saturates
 * instead of returning `NaN`: a count the app cannot scale is treated as maximal reach, which
 * keeps the score defined, bounded, and still monotone in the count.
 */
const saturationTerm = (count: number, k: number | undefined): number => {
  const n = countOf(count);

  if (n === 0) {
    return 0;
  }

  return typeof k === 'number' && Number.isFinite(k) && k > 0 ? n / k : Number.POSITIVE_INFINITY;
};

/** Keeps a Component_Score inside [0, 1] through float noise and non-finite arithmetic. */
const clamp01 = (value: number): number => {
  if (!Number.isFinite(value)) {
    return value === Number.POSITIVE_INFINITY ? 1 : 0;
  }

  return Math.min(1, Math.max(0, value));
};

/**
 * The Blast_Radius score: `1 - exp(-(teams / teamK + dependents / depK))` (Req 7.2).
 *
 * Pure arithmetic over two counts and the configured saturation constants, so identical inputs
 * always give an identical score (Req 8.5). The result is in [0, 1] (Req 8.6), is 0 exactly when
 * both counts are 0, and is monotonically non-decreasing in each count — `exp(-x)` is decreasing
 * and both terms are non-decreasing — which is the metamorphic property of Req 7.5: widening the
 * impacted-team or dependent set can never lower the score.
 *
 * @param teams distinct non-owning teams touched
 * @param dependents dependent work items and services affected
 * @param saturation `blastRadiusSaturation` from the Drift_Configuration
 */
export const blastScore = (
  teams: number,
  dependents: number,
  saturation: BlastSaturation,
): number => {
  // Optional reads: `saturation` is non-nullable to callers, but a malformed stored configuration
  // reaching here should saturate rather than throw on a property access.
  const exponent =
    saturationTerm(teams, saturation?.teamK) + saturationTerm(dependents, saturation?.depK);

  return clamp01(1 - Math.exp(-exponent));
};

/* -------------------------------------------------------------------------- */
/* Normalizing what the resolver returned                                     */
/* -------------------------------------------------------------------------- */

/** How an unreadable or absent category reads: the app could not tell, after a transient failure. */
const UNAVAILABLE: CompletenessEntry = Object.freeze({
  state: 'POSSIBLY_OMITTED',
  reason: 'TRANSIENT_ERROR',
});

const KNOWN_STATES: readonly string[] = COMPLETENESS_STATES;

/** A category whose shape the component does not recognize is treated as unavailable. */
const normalizeEntry = (entry: CompletenessEntry | null | undefined): CompletenessEntry => {
  if (entry == null || !KNOWN_STATES.includes(entry.state)) {
    return UNAVAILABLE;
  }

  return { state: entry.state, reason: entry.reason ?? null };
};

/**
 * True when the category answered: either it listed what it found (`RETRIEVED`) or it said there
 * is genuinely nothing (`EMPTY`). `POSSIBLY_OMITTED` is not an answer (Req 3.2, 3.3).
 */
const answered = (entry: CompletenessEntry): boolean =>
  entry.state === 'RETRIEVED' || entry.state === 'EMPTY';

/** A trimmed, non-empty identity, or `null` when the field cannot identify anything. */
const identity = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : null;
};

/** Code-unit ordering. Not `localeCompare`: collation is locale-dependent, and this must not be. */
const byCodeUnits = (first: string, second: string): number => {
  if (first === second) {
    return 0;
  }

  return first < second ? -1 : 1;
};

/**
 * Distinct non-owning teams, sorted by ARI.
 *
 * Three things happen here, and all three are part of Req 7.2's "distinct non-owning teams":
 * the contract's own owning team is removed (a change inside your own area has no cross-team
 * reach), repeated ARIs collapse to one, and entries that carry no ARI are dropped — the resolver
 * contract requires one, and an unidentifiable team can neither be de-duplicated nor linked to.
 *
 * Sorting makes the output independent of the page order the graph happened to return (Req 8.7).
 */
const distinctTeams = (teams: readonly ImpactedTeam[], owningTeamAri?: string): ImpactedTeam[] => {
  const owning = identity(owningTeamAri);
  const found = new Map<string, ImpactedTeam>();

  for (const team of teams) {
    const ari = identity(team?.ari);

    if (ari == null || ari === owning || found.has(ari)) {
      continue;
    }

    const name = identity(team.name);

    found.set(ari, name == null ? { ari } : { ari, name });
  }

  return [...found.values()].sort((first, second) => byCodeUnits(first.ari, second.ari));
};

/** Distinct dependents, sorted by ARI. ARIs are globally unique, so the ARI alone is the key. */
const distinctDependents = (dependents: readonly ImpactedDependent[]): ImpactedDependent[] => {
  const found = new Map<string, ImpactedDependent>();

  for (const dependent of dependents) {
    const ari = identity(dependent?.ari);

    if (ari == null || found.has(ari)) {
      continue;
    }

    const kind = dependent.kind === 'SERVICE' ? 'SERVICE' : 'WORK_ITEM';
    const title = identity(dependent.title);

    found.set(ari, title == null ? { ari, kind } : { ari, kind, title });
  }

  return [...found.values()].sort((first, second) => byCodeUnits(first.ari, second.ari));
};

const asArray = <T>(value: readonly T[] | null | undefined): readonly T[] =>
  Array.isArray(value) ? value : [];

const unavailable = (
  ownership: CompletenessEntry,
  dependencies: CompletenessEntry,
): ComponentResult => ({
  value: EXCLUDED,
  reason: 'BLAST_RADIUS_UNAVAILABLE',
  detail: {
    impactedTeams: [],
    dependents: [],
    teamCount: 0,
    dependentCount: 0,
    ownership,
    dependencies,
  } satisfies BlastRadiusDetail,
});

/* -------------------------------------------------------------------------- */
/* The component                                                              */
/* -------------------------------------------------------------------------- */

/**
 * The Blast_Radius member of the three-component scorer. Structurally the `ScoringComponent` the
 * DriftScorer consumes (task 4.8), with `key` narrowed to its own slot.
 */
export interface BlastRadiusComponent {
  readonly key: 'blast';
  score(
    contract: IntentContract,
    changeSet: ChangeSet,
    cfg: DriftConfiguration,
    deadline: Deadline,
    actor: Actor,
  ): Promise<ComponentResult>;
}

/**
 * Builds the component over a {@link BlastResolver}.
 *
 * The flow is short: refuse to start work the budget cannot pay for, ask the resolver, and then
 * decide between a score and an exclusion.
 *
 * - **Budget already spent** → `EXCLUDED` / `BLAST_RADIUS_UNAVAILABLE`. Starting a graph traversal
 *   on an expired deadline would only push the whole request past its budget (Req 11.1).
 * - **Resolver threw, or returned nothing usable** → the same exclusion. The scorer sees a result,
 *   never an exception (Req 8.2 renormalization, design "Component degradation").
 * - **Both categories unanswered** → the same exclusion, carrying the two reasons as evidence
 *   (Req 7.4).
 * - **At least one category answered** → a score over everything the resolver did return. An
 *   answered side contributes its real count; an omitted side contributes whatever it managed to
 *   list, which can only push the score up, never hide reach that was already found.
 *
 * Counts come from the de-duplicated lists, so the score and the evidence in
 * {@link BlastRadiusDetail} can never disagree.
 */
export const createBlastRadiusComponent = (resolver: BlastResolver): BlastRadiusComponent => ({
  key: 'blast',

  score: async (contract, changeSet, cfg, deadline, actor): Promise<ComponentResult> => {
    if (deadline.expired()) {
      return unavailable(UNAVAILABLE, UNAVAILABLE);
    }

    let resolution: BlastRadiusResolution | null | undefined;

    try {
      resolution = await resolver.resolve(contract, changeSet, deadline, actor);
    } catch {
      // Error details stay out of the result: no stack traces, no payload content (Req 22.4).
      return unavailable(UNAVAILABLE, UNAVAILABLE);
    }

    if (resolution == null) {
      return unavailable(UNAVAILABLE, UNAVAILABLE);
    }

    const ownership = normalizeEntry(resolution.ownership);
    const dependencies = normalizeEntry(resolution.dependencies);

    if (!answered(ownership) && !answered(dependencies)) {
      return unavailable(ownership, dependencies);
    }

    const impactedTeams = distinctTeams(asArray(resolution.impactedTeams), contract.owningTeamAri);
    const dependents = distinctDependents(asArray(resolution.dependents));

    return {
      value: blastScore(impactedTeams.length, dependents.length, cfg.blastRadiusSaturation),
      detail: {
        impactedTeams,
        dependents,
        teamCount: impactedTeams.length,
        dependentCount: dependents.length,
        ownership,
        dependencies,
      } satisfies BlastRadiusDetail,
    };
  },
});
