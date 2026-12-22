/**
 * The JSON an action answers with (Req 3.4, 16.3, 16.4, 16.6, 22.3).
 *
 * Pure projections, so they can be read, tested, and reused without a service behind them —
 * `src/surfaces/actions/mcpResponse.ts` (task 28.1) shapes the MCP envelope from exactly these
 * shapes rather than going back to the pipeline for a second answer.
 *
 * Two rules run through all of them.
 *
 * **Nothing is invented.** A `POSSIBLY_OMITTED` category is reported as that, never as empty, and
 * {@link partialContextWarning} says which sources were unreadable and why — the Partial_Context
 * state has to reach the agent, or an answer built on half the intent reads as an answer built on
 * all of it (Req 3.2–3.5).
 *
 * **No evidence that was never persisted, and no evidence that must not be.** A component's
 * `detail` is dropped when a Verdict is recorded (Req 22.3), so {@link componentViews} reads the
 * recorded Component_Scores and nothing else: there is no path here that could carry a raw diff,
 * a commit body, or a provider payload into a response.
 */

import {
  COMPLETENESS_CATEGORIES,
  COMPONENT_KEYS,
  type ChangeSet,
  type CompletenessCategory,
  type CompletenessState,
  type ComponentKey,
  type ContextCompleteness,
  type ContractStatus,
  type IntentContract,
  type OmissionReason,
  type ReasonCode,
  type Verdict,
  type VerdictAction,
} from '../../core/types';
import type { PathAlternative, PathToAllow } from '../../core/counterfactual';
import {
  projectPathToAllow,
  type StorablePathToAllow,
} from '../../adapters/storage/pathToAllowStore';
import type { ContractProvenance } from '../../services/intentContractBuilder';

/** Changed paths echoed back in a view; the total is always reported alongside. */
export const MAX_VIEW_PATHS = 50;

/* -------------------------------------------------------------------------- */
/* Context_Completeness (Req 3.1–3.5)                                         */
/* -------------------------------------------------------------------------- */

export interface CompletenessCategoryView {
  readonly category: CompletenessCategory;
  readonly state: CompletenessState;
  readonly reason: OmissionReason;
}

export interface CompletenessView {
  /** True when any category is `POSSIBLY_OMITTED`: the Partial_Context state (Req 3.4, 3.5). */
  readonly partial: boolean;
  readonly categories: readonly CompletenessCategoryView[];
  /** Just the categories the app could not read, for a caller that wants only the gaps. */
  readonly omittedCategories: readonly CompletenessCategory[];
}

const UNANSWERED: CompletenessCategoryView = Object.freeze({
  category: 'WORK_ITEM' as CompletenessCategory,
  state: 'POSSIBLY_OMITTED' as CompletenessState,
  reason: 'TRANSIENT_ERROR' as OmissionReason,
});

/**
 * The per-category report, in the fixed declaration order so two identical requests answer
 * identically.
 *
 * A category missing from the report reads as `POSSIBLY_OMITTED` / `TRANSIENT_ERROR`, matching
 * how the rest of the app reads a source that answered nothing: not `EMPTY`, which would assert
 * the source holds nothing (Req 3.2, 3.3).
 */
export const completenessView = (
  completeness: ContextCompleteness | null | undefined,
): CompletenessView => {
  const categories = COMPLETENESS_CATEGORIES.map((category) => {
    const entry = completeness?.categories?.[category];

    return entry === undefined
      ? { ...UNANSWERED, category }
      : { category, state: entry.state, reason: entry.reason };
  });

  const omittedCategories = categories
    .filter((entry) => entry.state === 'POSSIBLY_OMITTED')
    .map((entry) => entry.category);

  return {
    partial: completeness?.partial === true || omittedCategories.length > 0,
    categories,
    omittedCategories,
  };
};

/**
 * The warning a Rovo answer and an MCP response must carry when context was incomplete
 * (Req 3.4, 16.3).
 *
 * `null` when every source was read, so a caller can test for the warning rather than parse for
 * it. The text names the categories and their reasons, because "some context may be missing" is
 * not actionable and "the Confluence pages could not be read: MISSING_SCOPE" is.
 */
export const partialContextWarning = (
  completeness: ContextCompleteness | null | undefined,
): string | null => {
  const view = completenessView(completeness);

  if (!view.partial) {
    return null;
  }

  const gaps = view.categories
    .filter((entry) => entry.state === 'POSSIBLY_OMITTED')
    .map((entry) => `${entry.category} (${entry.reason ?? 'UNKNOWN'})`)
    .join(', ');

  return gaps === ''
    ? 'Partial context: at least one intent source could not be read, so these findings may be incomplete.'
    : `Partial context: ${gaps} could not be read, so these findings may be incomplete. Silence from a source is not evidence that it is empty.`;
};

/* -------------------------------------------------------------------------- */
/* Intent_Contract (Req 16.3)                                                 */
/* -------------------------------------------------------------------------- */

export interface IntentSourceView {
  readonly ref: string;
  readonly category: string;
  readonly title: string;
  readonly retrievedAt: string;
}

export interface AcceptanceCriterionView {
  readonly id: string;
  readonly text: string;
  readonly sourceRef: string;
}

export interface DeclaredAreaView {
  readonly kind: string;
  readonly value: string;
  readonly sourceRef: string;
}

/** The latest Intent_Contract and its Context_Completeness report (Req 16.3). */
export interface IntentContractView {
  readonly workItemKey: string;
  /** 0 when no version could be stored; such a contract is not authoritative (Req 2.1). */
  readonly version: number;
  readonly contentHash: string;
  readonly status: ContractStatus;
  readonly assembledAt: string;
  readonly owningTeamAri?: string;
  /** Set when a human amended this version. An agent can never appear here (Req 2.4, 2.5). */
  readonly amendedBy?: string;
  readonly intentSources: readonly IntentSourceView[];
  readonly acceptanceCriteria: readonly AcceptanceCriterionView[];
  readonly declaredAreas: readonly DeclaredAreaView[];
  readonly dependencies: readonly { readonly workItemAri?: string; readonly serviceAri?: string }[];
  readonly goals: readonly { readonly ari: string; readonly title: string }[];
  readonly priorDecisionRecordIds: readonly string[];
  readonly completeness: CompletenessView;
  /** Non-null exactly when `completeness.partial` (Req 3.4). */
  readonly partialContextWarning: string | null;
  /** Where this version came from: cache, reuse, a fresh append, or unversioned (Req 2.3). */
  readonly provenance: ContractProvenance | null;
  /** False when the stored hash does not describe the stored content (Req 2.1). */
  readonly hashVerified: boolean;
  /** True when the sources held no intent at all (Req 1.7). */
  readonly insufficientIntent: boolean;
}

export interface ContractViewExtras {
  readonly provenance?: ContractProvenance | null;
  readonly hashVerified?: boolean;
}

/** Projects an assembled contract into its response shape (Req 16.3). */
export const contractView = (
  contract: IntentContract,
  extras: ContractViewExtras = {},
): IntentContractView => ({
  workItemKey: contract.workItemKey,
  version: contract.version,
  contentHash: contract.contentHash,
  status: contract.status,
  assembledAt: contract.assembledAt,
  ...(contract.owningTeamAri === undefined ? {} : { owningTeamAri: contract.owningTeamAri }),
  ...(contract.amendedBy === undefined ? {} : { amendedBy: contract.amendedBy }),
  intentSources: contract.intentSources.map((source) => ({
    ref: source.ref,
    category: source.category,
    title: source.title,
    retrievedAt: source.retrievedAt,
  })),
  acceptanceCriteria: contract.acceptanceCriteria.map((criterion) => ({
    id: criterion.id,
    text: criterion.text,
    sourceRef: criterion.sourceRef,
  })),
  declaredAreas: contract.declaredAreas.map((area) => ({
    kind: area.kind,
    value: area.value,
    sourceRef: area.sourceRef,
  })),
  dependencies: contract.dependencies.map((dependency) => ({ ...dependency })),
  goals: contract.goals.map((goal) => ({ ari: goal.ari, title: goal.title })),
  priorDecisionRecordIds: [...contract.priorDecisionRecordIds],
  completeness: completenessView(contract.contextCompleteness),
  partialContextWarning: partialContextWarning(contract.contextCompleteness),
  provenance: extras.provenance ?? null,
  hashVerified: extras.hashVerified ?? false,
  insufficientIntent: contract.status === 'INSUFFICIENT_INTENT',
});

/** What a Verdict was decided against, for a response whose subject is the Verdict (Req 16.4). */
export interface ContractRefView {
  readonly workItemKey: string;
  readonly version: number;
  readonly contentHash: string;
  readonly status: ContractStatus;
  readonly acceptanceCriteriaCount: number;
  readonly declaredAreaCount: number;
  readonly completeness: CompletenessView;
}

export const contractRefView = (contract: IntentContract): ContractRefView => ({
  workItemKey: contract.workItemKey,
  version: contract.version,
  contentHash: contract.contentHash,
  status: contract.status,
  acceptanceCriteriaCount: contract.acceptanceCriteria.length,
  declaredAreaCount: contract.declaredAreas.length,
  completeness: completenessView(contract.contextCompleteness),
});

/* -------------------------------------------------------------------------- */
/* Component_Scores (Req 16.4, 22.3)                                          */
/* -------------------------------------------------------------------------- */

export interface ComponentScoreView {
  readonly key: ComponentKey;
  /** The score in [0, 1], or `'EXCLUDED'` when the component contributed nothing (Req 8.2). */
  readonly value: number | 'EXCLUDED';
  /** Why it was excluded, e.g. `LLM_TIMEOUT`, `BLAST_RADIUS_UNAVAILABLE`. */
  readonly reason?: string;
  readonly excluded: boolean;
}

/**
 * The Component_Scores a Verdict recorded, in the fixed component order (Req 8.7, 16.4).
 *
 * Read off the Verdict rather than off the scoring run, which is what keeps component `detail`
 * out of every response: the recorded form has no `detail` field to read (Req 22.3). The
 * evidence a caller actually needs — out-of-scope paths, unaddressed criteria — comes from the
 * explanation, which bounds and redacts it.
 */
export const componentViews = (verdict: Verdict): readonly ComponentScoreView[] =>
  COMPONENT_KEYS.map((key) => {
    const recorded = verdict.componentScores?.[key];
    const value = recorded?.value ?? 'EXCLUDED';

    return {
      key,
      value,
      ...(recorded?.reason === undefined ? {} : { reason: recorded.reason }),
      excluded: value === 'EXCLUDED',
    };
  });

/* -------------------------------------------------------------------------- */
/* Change_Set (Req 4.3, 4.4, 17.2)                                            */
/* -------------------------------------------------------------------------- */

/**
 * The Change_Set as the app read it.
 *
 * Returned so a caller can see what was actually scored — in particular `authorshipType` and
 * `agentOperator`, which are the app's answer to Req 17.2 and not the caller's. An agent that
 * declared itself human sees `AGENT` or `MIXED` here, which is the honest reading and the one the
 * Verdict was decided from.
 */
export interface ChangeSetView {
  readonly changeSetHash: string;
  readonly workItemKey?: string;
  readonly changedPaths: readonly string[];
  readonly changedPathTotal: number;
  readonly changedPathsTruncated: boolean;
  /** The sanitized summary: secrets redacted, diff structure stripped (Req 22.3, 22.5). */
  readonly diffSummary: string;
  readonly authorshipType: string;
  /** `UNRESOLVED` when no accountable human could be resolved (Req 4.4). */
  readonly agentOperator: string | null;
  readonly source: string;
}

export const changeSetView = (changeSet: ChangeSet): ChangeSetView => {
  const paths = Array.isArray(changeSet.changedPaths) ? changeSet.changedPaths : [];

  return {
    changeSetHash: changeSet.changeSetHash,
    ...(changeSet.workItemKey === undefined ? {} : { workItemKey: changeSet.workItemKey }),
    changedPaths: paths.slice(0, MAX_VIEW_PATHS),
    changedPathTotal: paths.length,
    changedPathsTruncated: paths.length > MAX_VIEW_PATHS,
    diffSummary: changeSet.diffSummary,
    authorshipType: changeSet.authorshipType,
    agentOperator: changeSet.agentOperator,
    source: changeSet.source,
  };
};

/* -------------------------------------------------------------------------- */
/* Path_To_Allow (Req 25.15, 25.16, 25.17, 25.19)                             */
/* -------------------------------------------------------------------------- */

/**
 * What every Path_To_Allow answer says about itself: advice about a plan, not a decision.
 *
 * A revised Change_Set receives a new Verdict through the normal flow, and nothing here changes a
 * stored Verdict or Decision_Record (Req 25.18).
 */
export const PATH_TO_ALLOW_ADVISORY =
  'Advisory and plan-level. It varies only which changed paths are included; coverage and blast radius are held at the values recorded for this Verdict. Removing a path from the plan helps only if you also stop changing it. A revised change is scored again and receives its own Verdict.';

/** What an ASK or BLOCK answer carries when no Path_To_Allow was computed or stored (Req 25.17). */
export const PATH_TO_ALLOW_NOT_AVAILABLE = 'not available';

/** One alternative, as it was stored: paths, a score, an action, and the rule that decided it. */
export type PathAlternativeView = PathAlternative;

/**
 * A Path_To_Allow as a surface shows it (Req 25.15–25.17).
 *
 * - `ALTERNATIVES`: up to three removals, each with the resulting Drift_Score and action, and the
 *   `held` components the advice assumed.
 * - `NO_PATH_TO_ALLOW`: no bounded removal helps; the deciding rule and reason codes of the
 *   original Verdict say why.
 * - `NOT_AVAILABLE`: the Verdict is ASK or BLOCK but nothing was computed or stored (the analyzer
 *   failed or was skipped, Req 25.20, or the entry cannot be read). Never a recomputation.
 *
 * Built by {@link pathToAllowView}, which projects to paths, scores, actions, and identifiers
 * only (Req 25.19).
 */
export type PathToAllowView =
  | {
      readonly status: 'ALTERNATIVES';
      readonly held: readonly ComponentKey[];
      readonly alternatives: readonly PathAlternativeView[];
      /** True when more than 12 candidate paths existed and the search was bounded. */
      readonly truncatedCandidates: boolean;
      readonly advisory: string;
    }
  | {
      readonly status: 'NO_PATH_TO_ALLOW';
      readonly held: readonly ComponentKey[];
      readonly decidingRule: string;
      readonly reasonCodes: readonly ReasonCode[];
      readonly advisory: string;
    }
  | {
      readonly status: 'NOT_AVAILABLE';
      readonly message: typeof PATH_TO_ALLOW_NOT_AVAILABLE;
      readonly advisory: string;
    };

/** The answer for an ASK or BLOCK Verdict that has no usable Path_To_Allow (Req 25.17, 25.20). */
export const PATH_TO_ALLOW_UNAVAILABLE: PathToAllowView = Object.freeze({
  status: 'NOT_AVAILABLE' as const,
  message: PATH_TO_ALLOW_NOT_AVAILABLE,
  advisory: PATH_TO_ALLOW_ADVISORY,
});

/**
 * Projects a computed or stored Path_To_Allow into the view a surface returns.
 *
 * Returns `null` for an ALLOW Verdict, where there is nothing to improve (Req 25.15), and for a
 * value that is `NOT_APPLICABLE`. Every other ASK or BLOCK Verdict gets an answer: the projected
 * result, or {@link PATH_TO_ALLOW_UNAVAILABLE} when `result` is absent or not a storable shape.
 * The projection is the store's own, so a response carries exactly what the store would hold:
 * paths, scores, and actions (Req 25.19). Pure; nothing is recomputed.
 */
export const pathToAllowView = (
  action: VerdictAction,
  result: PathToAllow | StorablePathToAllow | null | undefined,
): PathToAllowView | null => {
  if (action === 'ALLOW') {
    return null;
  }

  if (result?.status === 'NOT_APPLICABLE') {
    return null;
  }

  const projected = projectPathToAllow(result);

  if (projected === null) {
    return PATH_TO_ALLOW_UNAVAILABLE;
  }

  return { ...projected, advisory: PATH_TO_ALLOW_ADVISORY };
};
