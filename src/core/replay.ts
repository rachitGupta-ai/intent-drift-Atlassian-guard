/**
 * Verdict replay: re-deriving a decision from its Decision_Record (Req 18.2, 18.5).
 *
 * An audit trail that only *stores* a verdict asks to be trusted. This module lets a reader check
 * it instead: hand it a stored `VERDICT` Decision_Record and the Drift_Configuration version the
 * record cites, and it recomputes the Drift_Score and re-runs the decision chain, then reports
 * whether what came out is the verdict that was stored — same action, same score, same deciding
 * rule. No provider is called, no Teamwork Graph is read, no clock is consulted. The two functions
 * it leans on were built for exactly this: {@link computeDriftScore} is pure over recorded
 * Component_Scores, and `decide` is pure over facts the caller supplies, including the Verdict's
 * own identity (Req 8.5, 8.7).
 *
 * ## What a Verdict actually carries, and what replay does about it
 *
 * The chain reads more than the Verdict records. It reads a contract's status and Partial_Context
 * flag, a Change_Set's Work_Item key and Agent_Operator, a list of Policy_Rule matches *with their
 * actions*, an impacted-team count, and two degradation flags. A Verdict records none of those
 * directly — but it records what the chain *did* with them, in `reasonCodes`, `decidingRule`, and
 * `matchedRules`, and every one of those readings is a fact about the input:
 *
 * | Chain input | Recovered from |
 * |---|---|
 * | `engineError`, `budgetExceeded` | `ENGINE_ERROR` / `DECISION_TIMEOUT` in `reasonCodes` |
 * | contract `status`, Partial_Context | `INSUFFICIENT_INTENT` / `PARTIAL_CONTEXT` in `reasonCodes` |
 * | Change_Set `workItemKey` present | absence of `NO_LINKED_INTENT` |
 * | `protectedAreaHit` | `PROTECTED_AREA` in `reasonCodes` |
 * | Policy_Rule `DENY` and its id | `POLICY_DENY` in `reasonCodes`, id parsed from `decidingRule` |
 * | Policy_Rule `REQUIRE_APPROVAL` | `POLICY_REQUIRE_APPROVAL` in `reasonCodes` |
 * | Agent_Operator `UNRESOLVED` | `AGENT_CONTAINMENT` in `reasonCodes` |
 * | `calibrationMode` | `CALIBRATION_CLAMP` in `reasonCodes` |
 * | impacted-team count | `decidingRule === BLAST_RADIUS_FLOOR` |
 * | coverage provenance | `coverageProvider`, `coverageModel`, `COVERAGE_DETERMINISTIC_FALLBACK` |
 *
 * The recovery is sound because the chain's floors are *silent when they do not bind*. A
 * `REQUIRE_APPROVAL` rule that matched a change already at ASK leaves no reason code — and
 * replaying it as a rule that did not match produces the same action and the same deciding rule,
 * because a floor below the running action changes nothing. The same argument covers the blast
 * radius floor, agent containment, and Calibration_Mode: each is only unrecoverable in the cases
 * where it made no difference. The reconstruction is therefore not a guess about the original
 * inputs; it is the equivalence class of inputs that produce the recorded verdict.
 *
 * ## The one thing a Verdict cannot reconstruct
 *
 * The Authorship_Risk_Adjuster raises the score by the configured uplift per Agent_Risk_Marker,
 * and markers are detected from *changed paths and the diff summary* — which a Verdict does not
 * carry, by design (Req 22.3). `preAdjustmentScore` is not recorded either, so for an AGENT or
 * MIXED Change_Set with a positive configured uplift, a recorded score above the recomputed
 * composite is exactly what a marker would look like, and also exactly what a doctored score would
 * look like. Replay refuses to choose: it reports `INDETERMINATE` with
 * `AUTHORSHIP_MARKERS_UNAVAILABLE` and no recomputed verdict. Pass the stored Change_Set metadata
 * in {@link ReplayInput.changeSet} and the markers become recoverable, which makes the replay
 * exact again.
 *
 * ## Three outcomes, and none of them is a decision
 *
 * - `REPRODUCED` — every audited field came back identical. The record is what it claims to be.
 * - `MISMATCH` — the replay ran and disagreed, or a supplied contract or Change_Set does not hash
 *   to what it stores or to what the Verdict recorded. Something was edited after the fact.
 * - `INDETERMINATE` — the replay could not be run: the record is not a Verdict, the configuration
 *   version is unavailable or is the wrong one, or the inputs are insufficient (above).
 *
 * A replay is an audit, not an enforcement gate, so none of these is an action to take — but a
 * caller that does reach for one gets {@link ReplayResult.safeAction}, which is the replayed
 * action only when the record `REPRODUCED` and is otherwise at least ASK. A failed replay never
 * reads as ALLOW (Req 11.5), and a non-reproduced result never exposes a fabricated verdict: on
 * `INDETERMINATE` the recomputation is withheld entirely, because inputs that cannot reproduce the
 * original decision cannot stand in for it either.
 *
 * Pure and platform-free, like the rest of `src/core`: the instants, the identity, and the
 * configuration all arrive as inputs (Req 8.7).
 */

import { changeSetHash, normalize, type ChangeSetDraft } from './changeSet';
import { contentHash, deserializeContract } from './contractHash';
import {
  DECIDING_RULES,
  decide,
  policyDenyRule,
  type DecisionInput,
  type DecisionScore,
} from './decisionEngine';
import type { PolicyMatch } from './policy';
import {
  COMPONENT_MISSING_REASON,
  COVERAGE_FALLBACK_REASON,
  computeDriftScore,
  type DriftScoreComputation,
} from './scoring/driftScorer';
import { takesAuthorshipUplift } from './scoring/authorshipRisk';
import {
  COMPLETENESS_CATEGORIES,
  COMPONENT_KEYS,
  COVERAGE_PROVIDER_KINDS,
  EXCLUDED,
  VERDICT_ACTIONS,
  maxAction,
  type AccountId,
  type ChangeSet,
  type CompletenessCategory,
  type CompletenessEntry,
  type ComponentKey,
  type ComponentResult,
  type CoverageProviderKind,
  type DecisionRecord,
  type DriftConfiguration,
  type DriftScoreValue,
  type IntentContract,
  type ReasonCode,
  type RecordedComponentScore,
  type Verdict,
  type VerdictAction,
} from './types';

/* -------------------------------------------------------------------------- */
/* Outcome vocabulary                                                         */
/* -------------------------------------------------------------------------- */

/** How much of the stored Verdict the replay was able to stand behind. */
export const REPLAY_STATUSES = ['REPRODUCED', 'MISMATCH', 'INDETERMINATE'] as const;
export type ReplayStatus = (typeof REPLAY_STATUSES)[number];

/**
 * Why a replay did not reproduce its record.
 *
 * Every reason is one of two kinds, and {@link REPLAY_REASON_STATUS} says which: a *mismatch*
 * means the stored data disagrees with itself or with the replay, and an *indeterminate* means the
 * replay could not be run at all. Both are reported; neither is papered over.
 */
export const REPLAY_REASONS = [
  /** The record is absent, is not of kind `VERDICT`, or carries no Verdict (Req 18.2). */
  'NOT_A_VERDICT_RECORD',
  /** The stored Verdict is missing an action, a deciding rule, a score, or Component_Scores. */
  'VERDICT_INCOMPLETE',
  /** No Drift_Configuration was supplied for the version the Verdict cites (Req 9.5). */
  'CONFIG_UNAVAILABLE',
  /** The supplied configuration is a different version from the one the Verdict was decided under. */
  'CONFIG_VERSION_MISMATCH',
  /** The supplied contract could not be read as an Intent_Contract. */
  'CONTRACT_UNREADABLE',
  /** The supplied contract does not hash to the `contentHash` it stores (Req 2.1). */
  'CONTRACT_CONTENT_TAMPERED',
  /** The supplied contract's hash is not the one the Verdict recorded. */
  'CONTRACT_HASH_MISMATCH',
  /** The supplied contract's version is not the one the Verdict recorded. */
  'CONTRACT_VERSION_MISMATCH',
  /** The supplied Change_Set could not be normalized or hashed. */
  'CHANGE_SET_UNREADABLE',
  /** The supplied Change_Set does not hash to the `changeSetHash` it stores (Req 4.6). */
  'CHANGE_SET_CONTENT_TAMPERED',
  /** The supplied Change_Set's hash is not the one the Verdict recorded. */
  'CHANGE_SET_HASH_MISMATCH',
  /**
   * The recorded score sits above the recomputed composite on an AGENT/MIXED Change_Set with a
   * positive uplift, and no Change_Set was supplied — so the Agent_Risk_Markers that would account
   * for the difference cannot be recovered (Req 8.3). See the module header.
   */
  'AUTHORSHIP_MARKERS_UNAVAILABLE',
  /** The replay ran and produced a different Verdict; see {@link ReplayResult.differences}. */
  'VERDICT_DIVERGED',
] as const;
export type ReplayReason = (typeof REPLAY_REASONS)[number];

/** The status each reason implies, so a caller never has to infer it from the reason's name. */
export const REPLAY_REASON_STATUS: Readonly<Record<ReplayReason, ReplayStatus>> = Object.freeze({
  NOT_A_VERDICT_RECORD: 'INDETERMINATE',
  VERDICT_INCOMPLETE: 'INDETERMINATE',
  CONFIG_UNAVAILABLE: 'INDETERMINATE',
  CONFIG_VERSION_MISMATCH: 'INDETERMINATE',
  CONTRACT_UNREADABLE: 'INDETERMINATE',
  CONTRACT_CONTENT_TAMPERED: 'MISMATCH',
  CONTRACT_HASH_MISMATCH: 'MISMATCH',
  CONTRACT_VERSION_MISMATCH: 'MISMATCH',
  CHANGE_SET_UNREADABLE: 'INDETERMINATE',
  CHANGE_SET_CONTENT_TAMPERED: 'MISMATCH',
  CHANGE_SET_HASH_MISMATCH: 'MISMATCH',
  AUTHORSHIP_MARKERS_UNAVAILABLE: 'INDETERMINATE',
  VERDICT_DIVERGED: 'MISMATCH',
} as const);

/**
 * The Verdict fields a replay is accountable for.
 *
 * The first three are the auditability guarantee itself (Req 18.5): a stored Verdict re-derives
 * the same action, the same Drift_Score, and the same deciding rule. The rest are the fields the
 * scorer and the chain *compute* rather than receive, so a divergence in any of them is a real
 * finding too.
 *
 * Deliberately absent are the identity and provenance fields — `id`, `createdAt`, `surface`,
 * `preflight`, `authorshipType`, `contractVersion`, `contractHash`, `changeSetHash`,
 * `configVersion`. Replay feeds those back in from the record, so comparing them would only ever
 * restate the input. Where there is something to check — a supplied contract or Change_Set whose
 * content must hash to the recorded value — it is checked directly, before any replay runs.
 */
export const REPLAY_FIELDS = [
  'action',
  'driftScore',
  'decidingRule',
  'componentScores',
  'matchedRules',
  'reasonCodes',
  'coverageProvider',
  'coverageModel',
  'coverageFallbackFloorApplied',
] as const;
export type ReplayField = (typeof REPLAY_FIELDS)[number];

/** One field on which the stored and replayed Verdicts disagree, rendered for display. */
export interface ReplayDifference {
  readonly field: ReplayField;
  /** The stored value, canonically rendered; `undefined` renders as `absent`. */
  readonly recorded: string;
  /** The replayed value, canonically rendered. */
  readonly replayed: string;
}

/* -------------------------------------------------------------------------- */
/* Input and result                                                           */
/* -------------------------------------------------------------------------- */

/** A stored contract, either as a value or as the string {@link serializeContract} produced. */
export type ReplayContractInput = IntentContract | string;

/** What one replay needs. Everything beyond the record and the configuration is optional. */
export interface ReplayInput {
  /** The append-only Decision_Record to replay; must be of kind `VERDICT` (Req 18.2). */
  readonly record: DecisionRecord;
  /**
   * The Drift_Configuration version the Verdict cites (Req 9.5), loaded by the caller.
   * `undefined` is an accepted answer — "that version is no longer available" — and yields
   * `INDETERMINATE` rather than a replay against the wrong configuration.
   */
  readonly cfg: DriftConfiguration | undefined;
  /**
   * The stored Intent_Contract version, when the caller has it. Supplying it verifies the
   * recorded `contractHash` against real content (Req 2.1); omitting it is not an error, because
   * the only two contract facts the chain reads are recoverable from the Verdict's reason codes.
   */
  readonly contract?: ReplayContractInput;
  /**
   * The stored Change_Set metadata, when the caller has it. This is what makes the
   * Authorship_Risk_Adjuster replayable (Req 8.3) — see the module header — and it verifies the
   * recorded `changeSetHash` against real content (Req 4.6).
   */
  readonly changeSet?: ChangeSetDraft;
}

/** The outcome of one replay (Req 18.5). */
export interface ReplayResult {
  readonly status: ReplayStatus;
  /** The record's id, echoed so a batch of results stays attributable. */
  readonly recordId: string;
  /** The stored Verdict, when the record carried a readable one. */
  readonly recorded?: Verdict;
  /**
   * The Verdict the replay produced. Present for `REPRODUCED` and for a `MISMATCH` that came from
   * the replay itself; absent when no replay ran, and absent for every `INDETERMINATE`, where a
   * recomputation from insufficient inputs must not stand in for the original decision.
   */
  readonly replayed?: Verdict;
  /** The recomputed Drift_Score and its provenance, on the same terms as `replayed`. */
  readonly score?: DriftScoreComputation;
  /** The fields that disagreed, in {@link REPLAY_FIELDS} order; empty for `REPRODUCED`. */
  readonly differences: readonly ReplayDifference[];
  /** Why the status is not `REPRODUCED`; empty when it is. */
  readonly reasons: readonly ReplayReason[];
  /**
   * The action a caller may act on: the replayed action when the record `REPRODUCED`, and
   * otherwise the most restrictive of the stored and replayed actions, floored at ASK. Never
   * ALLOW for anything but a reproduced ALLOW (Req 11.5).
   */
  readonly safeAction: VerdictAction;
}

/** True when the stored Verdict re-derived exactly, field for field (Req 18.5). */
export const isReproduced = (result: ReplayResult): boolean => result.status === 'REPRODUCED';

/* -------------------------------------------------------------------------- */
/* Reading values that may be damaged                                         */
/* -------------------------------------------------------------------------- */

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const trimmed = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const text = value.trim();

  return text.length === 0 ? undefined : text;
};

/** The same reading of a version field the decision engine records: a non-negative integer. */
const versionOf = (value: unknown): number =>
  isFiniteNumber(value) && value > 0 ? Math.floor(value) : 0;

const asArray = <T>(value: readonly T[] | undefined | null): readonly T[] =>
  Array.isArray(value) ? value : [];

const isVerdictAction = (value: unknown): value is VerdictAction =>
  (VERDICT_ACTIONS as readonly unknown[]).includes(value);

/**
 * A canonical rendering, used both to compare fields and to show them.
 *
 * Object keys are sorted and `undefined`-valued keys dropped, so two Component_Score maps built in
 * different key orders compare equal — a Verdict read back from JSON has no guaranteed key order,
 * and a replay must not report that as tampering.
 */
const render = (value: unknown): string => {
  if (value === undefined) {
    return 'absent';
  }

  return stable(value);
};

const stable = (value: unknown): string => {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'absent';
  }

  if (Array.isArray(value)) {
    return `[${value.map(stable).join(',')}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, nested]) => nested !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));

  return `{${entries.map(([key, nested]) => `${JSON.stringify(key)}:${stable(nested)}`).join(',')}}`;
};

/* -------------------------------------------------------------------------- */
/* Rebuilding the scoring inputs                                              */
/* -------------------------------------------------------------------------- */

/**
 * What the Criteria_Coverage component reported about how its score was produced, recovered from
 * the Verdict rather than from the component's `detail`, which is not persisted (Req 22.3).
 */
interface RecoveredProvenance {
  readonly provider?: CoverageProviderKind;
  readonly model?: string;
  readonly fallbackUsed: boolean;
}

/**
 * The coverage provenance a Verdict preserves.
 *
 * `coverageProvider` and `coverageModel` are recorded fields. The fallback is not, directly — but
 * the decision chain stamps `COVERAGE_DETERMINISTIC_FALLBACK` on a Verdict whenever the coverage
 * score came from the fallback, and the fallback floor only arms when it did, so either signal
 * settles it.
 */
const recoverProvenance = (verdict: Verdict): RecoveredProvenance => {
  const provider = verdict.coverageProvider;

  return {
    provider: (COVERAGE_PROVIDER_KINDS as readonly unknown[]).includes(provider)
      ? (provider as CoverageProviderKind)
      : undefined,
    model: trimmed(verdict.coverageModel),
    fallbackUsed:
      asArray(verdict.reasonCodes).includes(COVERAGE_FALLBACK_REASON) ||
      verdict.coverageFallbackFloorApplied === true,
  };
};

/**
 * The `detail` the Criteria_Coverage component would have carried, rebuilt from the Verdict under
 * the field names `readCoverageProvenance` reads.
 *
 * Only the three facts the scorer consumes are rebuilt. The evidence behind the score —
 * per-criterion assessments, cache keys, criteria counts — is not persisted and is not needed:
 * the score itself is.
 */
const coverageDetail = (provenance: RecoveredProvenance): Record<string, unknown> => ({
  coverageFallbackApplied: provenance.fallbackUsed,
  ...(provenance.provider === undefined ? {} : { coverageProvider: provenance.provider }),
  ...(provenance.model === undefined ? {} : { coverageModel: provenance.model }),
});

/**
 * The in-memory Component_Scores a Verdict's recorded breakdown stands for (Req 18.2).
 *
 * The inverse of `recordComponentScores`: the string `'EXCLUDED'` becomes the `EXCLUDED` symbol, a
 * numeric value is carried through with its reason, and a key the record does not hold reads as
 * the same exclusion the recorder would have written for a component that never ran. Iteration
 * follows `COMPONENT_KEYS`, so the composite's floating-point accumulation is identical to the
 * original run's (Req 8.5, 8.7).
 */
export const rebuildComponentScores = (
  verdict: Verdict,
  provenance: RecoveredProvenance = recoverProvenance(verdict),
): Record<ComponentKey, ComponentResult> => {
  const recorded = verdict.componentScores as
    | Partial<Record<ComponentKey, RecordedComponentScore>>
    | undefined;
  const rebuilt = {} as Record<ComponentKey, ComponentResult>;

  for (const key of COMPONENT_KEYS) {
    const entry = recorded?.[key];
    const value = entry?.value;
    const reason = entry?.reason;

    const result: ComponentResult = isFiniteNumber(value)
      ? reason === undefined
        ? { value }
        : { value, reason }
      : { value: EXCLUDED, reason: reason ?? COMPONENT_MISSING_REASON };

    rebuilt[key] = key === 'criteria' ? { ...result, detail: coverageDetail(provenance) } : result;
  }

  return rebuilt;
};

/* -------------------------------------------------------------------------- */
/* Rebuilding the decision inputs                                             */
/* -------------------------------------------------------------------------- */

/**
 * The non-blank stand-in for a value the chain only tests for presence: a Work_Item key on a
 * Change_Set that had one, and a resolved Agent_Operator on an agent change that was accountable.
 * Nothing recorded on a Verdict derives from it.
 */
const REPLAY_STAND_IN = 'REPLAY';

const hasReason = (verdict: Verdict, code: ReasonCode): boolean =>
  asArray(verdict.reasonCodes).includes(code);

/**
 * The Intent_Contract facts the chain reads, rebuilt from the Verdict: its version and hash, its
 * `INSUFFICIENT_INTENT` status (Req 11.4), and its Partial_Context flag (Req 3.5).
 *
 * The per-category Context_Completeness report is not recorded on a Verdict, so the stand-in
 * states the minimum consistent with the flag that is: every category `POSSIBLY_OMITTED` when the
 * contract was partial, every category `EMPTY` when it was not. The chain reads only `partial`.
 */
const rebuildContract = (verdict: Verdict, record: DecisionRecord): IntentContract => {
  const partial = hasReason(verdict, 'PARTIAL_CONTEXT');
  const entry: CompletenessEntry = partial
    ? { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' }
    : { state: 'EMPTY', reason: null };

  const categories = {} as Record<CompletenessCategory, CompletenessEntry>;

  for (const category of COMPLETENESS_CATEGORIES) {
    categories[category] = entry;
  }

  return {
    workItemKey: trimmed(record.workItemKey) ?? REPLAY_STAND_IN,
    version: versionOf(verdict.contractVersion),
    contentHash: trimmed(verdict.contractHash) ?? '',
    status: hasReason(verdict, 'INSUFFICIENT_INTENT') ? 'INSUFFICIENT_INTENT' : 'OK',
    intentSources: [],
    acceptanceCriteria: [],
    declaredAreas: [],
    dependencies: [],
    goals: [],
    priorDecisionRecordIds: [],
    contextCompleteness: { categories, partial },
    assembledAt: trimmed(verdict.createdAt) ?? '',
  };
};

/**
 * The Change_Set facts the chain reads, rebuilt from the Verdict: its hash, its Authorship_Type,
 * whether it referenced a Work_Item (Req 4.5), and whether an accountable human was recorded
 * (Req 4.4, 10.7).
 *
 * No changed paths, because none are recorded — which is why this stand-in carries no
 * Agent_Risk_Markers and why {@link replayDecision} refuses to replay a score the uplift could
 * have moved. See the module header.
 *
 * The stand-in carries the Verdict's recorded `changeSetHash` rather than a hash over its own
 * (empty) content: it is not a Change_Set, it is a carrier for the four facts the chain reads, and
 * the recorded hash is one of them. It is never normalized, for the same reason — normalization
 * would overwrite the recorded hash with a hash of the stand-in.
 */
const rebuildChangeSet = (verdict: Verdict, record: DecisionRecord): ChangeSet => {
  const authorshipType = verdict.authorshipType;
  const operator: AccountId | 'UNRESOLVED' | null = hasReason(verdict, 'AGENT_CONTAINMENT')
    ? 'UNRESOLVED'
    : authorshipType === 'HUMAN'
      ? null
      : REPLAY_STAND_IN;

  return {
    changeSetHash: trimmed(verdict.changeSetHash) ?? '',
    ...(hasReason(verdict, 'NO_LINKED_INTENT')
      ? {}
      : { workItemKey: trimmed(record.workItemKey) ?? REPLAY_STAND_IN }),
    changedPaths: [],
    diffSummary: '',
    commitMessages: [],
    authorshipType,
    agentOperator: operator,
    source: verdict.preflight === true ? 'PREFLIGHT' : 'PULL_REQUEST',
  };
};

/**
 * The Policy_Rule matches the chain saw, rebuilt from the ids the Verdict recorded and the effects
 * its reason codes attribute to them (Req 10.3, 10.8).
 *
 * A Verdict records matched rule *ids*, not their actions, so the actions are recovered from what
 * the chain did: `POLICY_DENY` names its rule inside `decidingRule`, and the
 * `REQUIRE_APPROVAL` floor stamps a reason code whenever it bound. A rule whose effect left no
 * trace is rebuilt as `ALLOW` — which is sound, because the only way it left no trace is that the
 * running action was already at or above the floor it would have applied.
 *
 * One rebuilt match per recorded id, in the recorded order, so `matchedRules` re-derives exactly.
 */
const rebuildPolicyMatches = (verdict: Verdict): PolicyMatch[] => {
  const ids = asArray(verdict.matchedRules).map((id) => (typeof id === 'string' ? id : ''));
  const denies = hasReason(verdict, 'POLICY_DENY');
  const requiresApproval = hasReason(verdict, 'POLICY_REQUIRE_APPROVAL');

  const denyId = denies
    ? (ids.find((id) => policyDenyRule(id) === verdict.decidingRule) ?? ids[0])
    : undefined;

  const match = (ruleId: string): PolicyMatch => ({
    ruleId,
    action:
      denies && ruleId === denyId ? 'DENY' : requiresApproval ? 'REQUIRE_APPROVAL' : 'ALLOW',
    pattern: '',
    target: 'PATH',
    matchedValues: [],
  });

  // A DENY with no recorded id is an internally inconsistent record: the chain records every
  // matched rule. The synthetic match keeps the replay runnable, and the `matchedRules` comparison
  // reports the inconsistency rather than hiding it.
  return ids.length === 0 && denies ? [match('')] : ids.map(match);
};

/** The impacted-team count that reproduces the blast-radius floor's recorded effect (Req 10.4). */
const rebuildBlastTeamCount = (verdict: Verdict, cfg: DriftConfiguration): number => {
  if (verdict.decidingRule !== DECIDING_RULES.BLAST_RADIUS_FLOOR) {
    return 0;
  }

  const configured = cfg.blastRadiusTeamFloor;

  return isFiniteNumber(configured) && configured >= 1 ? Math.floor(configured) : 1;
};

/**
 * Everything `decide` needs, recovered from a Decision_Record (Req 18.5).
 *
 * Exported so an auditor, the evaluation harness, or a test can inspect the reconstruction rather
 * than take the replay's word for it. See the module header's table for where each field comes
 * from, and why the recovery is exact for the inputs that changed the outcome.
 *
 * @param contract the stored contract when the caller has one; the Verdict-derived stand-in
 *   otherwise. A supplied contract is used as-is, so a disagreement with the recorded reason codes
 *   surfaces as a divergence rather than being smoothed over.
 * @param changeSet likewise for the stored Change_Set, already normalized and hash-verified.
 */
export const rebuildDecisionInput = (
  record: DecisionRecord,
  verdict: Verdict,
  cfg: DriftConfiguration,
  score: DecisionScore,
  contract?: IntentContract,
  changeSet?: ChangeSet,
): DecisionInput => ({
  contract: contract ?? rebuildContract(verdict, record),
  changeSet: changeSet ?? rebuildChangeSet(verdict, record),
  scoreResult: score,
  cfg,
  policyMatches: rebuildPolicyMatches(verdict),
  protectedAreaHit: hasReason(verdict, 'PROTECTED_AREA'),
  calibrationMode: hasReason(verdict, 'CALIBRATION_CLAMP'),
  budgetExceeded: hasReason(verdict, 'DECISION_TIMEOUT'),
  engineError: hasReason(verdict, 'ENGINE_ERROR'),
  blastTeamCount: rebuildBlastTeamCount(verdict, cfg),
  verdictId: verdict.id,
  createdAt: verdict.createdAt,
  surface: verdict.surface,
  preflight: verdict.preflight,
});

/* -------------------------------------------------------------------------- */
/* Comparison                                                                 */
/* -------------------------------------------------------------------------- */

/** The audited fields on which two Verdicts disagree, in {@link REPLAY_FIELDS} order. */
export const compareVerdicts = (
  recorded: Verdict,
  replayed: Verdict,
): ReplayDifference[] => {
  const differences: ReplayDifference[] = [];

  for (const field of REPLAY_FIELDS) {
    const left = render(recorded[field]);
    const right = render(replayed[field]);

    if (left !== right) {
      differences.push({ field, recorded: left, replayed: right });
    }
  }

  return differences;
};

/* -------------------------------------------------------------------------- */
/* Results                                                                    */
/* -------------------------------------------------------------------------- */

const safeActionFor = (
  status: ReplayStatus,
  recorded: Verdict | undefined,
  replayed: Verdict | undefined,
): VerdictAction => {
  if (status === 'REPRODUCED' && replayed !== undefined && isVerdictAction(replayed.action)) {
    return replayed.action;
  }

  // A replay that did not reproduce its record is not evidence for anything permissive.
  return maxAction(
    'ASK',
    ...[recorded?.action, replayed?.action].filter(isVerdictAction),
  );
};

interface ResultDraft {
  readonly status: ReplayStatus;
  readonly recordId: string;
  readonly recorded?: Verdict;
  readonly replayed?: Verdict;
  readonly score?: DriftScoreComputation;
  readonly differences?: readonly ReplayDifference[];
  readonly reasons?: readonly ReplayReason[];
}

const result = (draft: ResultDraft): ReplayResult => ({
  status: draft.status,
  recordId: draft.recordId,
  ...(draft.recorded === undefined ? {} : { recorded: draft.recorded }),
  ...(draft.replayed === undefined ? {} : { replayed: draft.replayed }),
  ...(draft.score === undefined ? {} : { score: draft.score }),
  differences: Object.freeze([...(draft.differences ?? [])]),
  reasons: Object.freeze([...(draft.reasons ?? [])]),
  safeAction: safeActionFor(draft.status, draft.recorded, draft.replayed),
});

/* -------------------------------------------------------------------------- */
/* Verification of supplied content                                           */
/* -------------------------------------------------------------------------- */

/** A supplied contract, read and checked against the hash the Verdict recorded (Req 2.1, 18.5). */
const verifyContract = (
  supplied: ReplayContractInput | undefined,
  verdict: Verdict,
): { contract?: IntentContract; reasons: ReplayReason[] } => {
  if (supplied === undefined || supplied === null) {
    return { reasons: [] };
  }

  let contract: IntentContract;

  try {
    contract =
      typeof supplied === 'string' ? deserializeContract(supplied) : (supplied as IntentContract);
  } catch {
    return { reasons: ['CONTRACT_UNREADABLE'] };
  }

  if (typeof contract !== 'object' || contract === null) {
    return { reasons: ['CONTRACT_UNREADABLE'] };
  }

  let selfHash: string;

  try {
    selfHash = contentHash(contract);
  } catch {
    return { reasons: ['CONTRACT_UNREADABLE'] };
  }

  const stored = trimmed(contract.contentHash);
  const reasons: ReplayReason[] = [];

  // The contract's own hash must cover its own content, and must be the hash the Verdict cited.
  if (stored !== selfHash) {
    reasons.push('CONTRACT_CONTENT_TAMPERED');
  }

  if (stored !== trimmed(verdict.contractHash)) {
    reasons.push('CONTRACT_HASH_MISMATCH');
  }

  if (versionOf(contract.version) !== versionOf(verdict.contractVersion)) {
    reasons.push('CONTRACT_VERSION_MISMATCH');
  }

  return reasons.length === 0 ? { contract, reasons } : { reasons };
};

/** A supplied Change_Set, read and checked against the hash the Verdict recorded (Req 4.6). */
const verifyChangeSet = (
  supplied: ChangeSetDraft | undefined,
  verdict: Verdict,
): { changeSet?: ChangeSetDraft; reasons: ReplayReason[] } => {
  if (supplied === undefined || supplied === null) {
    return { reasons: [] };
  }

  if (typeof supplied !== 'object') {
    return { reasons: ['CHANGE_SET_UNREADABLE'] };
  }

  let recomputed: string;

  try {
    recomputed = changeSetHash(supplied);
  } catch {
    return { reasons: ['CHANGE_SET_UNREADABLE'] };
  }

  const stored = trimmed(supplied.changeSetHash);
  const reasons: ReplayReason[] = [];

  // A draft need not carry a hash; one that does must hash to it.
  if (stored !== undefined && stored !== recomputed) {
    reasons.push('CHANGE_SET_CONTENT_TAMPERED');
  }

  if (recomputed !== trimmed(verdict.changeSetHash)) {
    reasons.push('CHANGE_SET_HASH_MISMATCH');
  }

  return reasons.length === 0 ? { changeSet: supplied, reasons } : { reasons };
};

/* -------------------------------------------------------------------------- */
/* Replay                                                                     */
/* -------------------------------------------------------------------------- */

const isReplayableScore = (value: unknown): value is DriftScoreValue =>
  isFiniteNumber(value) || value === 'UNAVAILABLE';

/** True when the stored Verdict carries everything a replay has to compare against. */
const isReplayable = (verdict: Verdict): boolean =>
  isVerdictAction(verdict.action) &&
  trimmed(verdict.decidingRule) !== undefined &&
  isReplayableScore(verdict.driftScore) &&
  typeof verdict.componentScores === 'object' &&
  verdict.componentScores !== null;

/**
 * True when an unrecoverable Authorship_Risk uplift would account for the recorded score sitting
 * above the recomputed one (Req 8.3, 8.4).
 *
 * All four conditions have to hold: no Change_Set was supplied, so markers are unknown; the
 * Authorship_Type takes the uplift; the configuration assigns the uplift a positive value; and
 * the gap runs in the only direction an uplift can move a score — upwards. Anything else is a
 * divergence, not a gap in the record.
 */
const upliftCouldExplain = (
  recorded: DriftScoreValue,
  replayed: DriftScoreValue,
  verdict: Verdict,
  cfg: DriftConfiguration,
  changeSetSupplied: boolean,
): boolean =>
  !changeSetSupplied &&
  takesAuthorshipUplift(verdict.authorshipType) &&
  isFiniteNumber(cfg.authorshipUpliftPerMarker) &&
  cfg.authorshipUpliftPerMarker > 0 &&
  isFiniteNumber(recorded) &&
  isFiniteNumber(replayed) &&
  recorded > replayed;

/**
 * Re-derives a stored Verdict from its Decision_Record and reports whether it came back the same
 * (Req 18.2, 18.5).
 *
 * The Drift_Score is recomputed by {@link computeDriftScore} from the recorded Component_Scores
 * and the cited Drift_Configuration, and the Verdict by the decision chain from inputs recovered
 * as described in the module header. Nothing is called out to: no coverage provider, no Teamwork
 * Graph, no clock, no store. A record decided under a configuration the caller cannot produce, a
 * record whose supplied content does not hash to what it recorded, and a record whose inputs are
 * insufficient to reproduce the score are each reported as themselves — never as a fresh decision.
 */
export const replayDecision = (input: ReplayInput): ReplayResult => {
  const record = input?.record;
  const recordId = trimmed(record?.id) ?? '';

  if (record == null || record.kind !== 'VERDICT' || record.verdict == null) {
    return result({ status: 'INDETERMINATE', recordId, reasons: ['NOT_A_VERDICT_RECORD'] });
  }

  const recorded = record.verdict;

  if (!isReplayable(recorded)) {
    return result({
      status: 'INDETERMINATE',
      recordId,
      recorded,
      reasons: ['VERDICT_INCOMPLETE'],
    });
  }

  const cfg = input.cfg;

  if (cfg == null || typeof cfg !== 'object') {
    return result({
      status: 'INDETERMINATE',
      recordId,
      recorded,
      reasons: ['CONFIG_UNAVAILABLE'],
    });
  }

  if (versionOf(cfg.version) !== versionOf(recorded.configVersion)) {
    return result({
      status: 'INDETERMINATE',
      recordId,
      recorded,
      reasons: ['CONFIG_VERSION_MISMATCH'],
    });
  }

  /* --- Supplied content is checked before it is trusted ------------------- */

  const contractCheck = verifyContract(input.contract, recorded);
  const changeSetCheck = verifyChangeSet(input.changeSet, recorded);
  const checkReasons = [...contractCheck.reasons, ...changeSetCheck.reasons];

  if (checkReasons.length > 0) {
    const tampered = checkReasons.some((reason) => REPLAY_REASON_STATUS[reason] === 'MISMATCH');

    return result({
      status: tampered ? 'MISMATCH' : 'INDETERMINATE',
      recordId,
      recorded,
      reasons: checkReasons,
    });
  }

  /* --- Recompute the score, then the Verdict ------------------------------ */

  const provenance = recoverProvenance(recorded);
  const components = rebuildComponentScores(recorded, provenance);
  const supplied = changeSetCheck.changeSet;

  // Normalizing a stored Change_Set is idempotent (Req 4.6) and its hash was verified above, so
  // the normalized form still carries the hash the Verdict recorded.
  const changeSet: ChangeSet =
    supplied === undefined ? rebuildChangeSet(recorded, record) : normalize(supplied);

  const score = computeDriftScore(components, changeSet, cfg);
  const replayed = decide(
    rebuildDecisionInput(
      record,
      recorded,
      cfg,
      { ...score, components },
      contractCheck.contract,
      changeSet,
    ),
  );

  const differences = compareVerdicts(recorded, replayed);

  if (differences.length === 0) {
    return result({ status: 'REPRODUCED', recordId, recorded, replayed, score });
  }

  // An unrecoverable uplift is the one divergence that is a gap in the record rather than a
  // disagreement with it, and it is not reported as either a reproduction or a tampering finding.
  if (
    upliftCouldExplain(
      recorded.driftScore,
      score.driftScore,
      recorded,
      cfg,
      supplied !== undefined,
    )
  ) {
    return result({
      status: 'INDETERMINATE',
      recordId,
      recorded,
      differences,
      reasons: ['AUTHORSHIP_MARKERS_UNAVAILABLE'],
    });
  }

  return result({
    status: 'MISMATCH',
    recordId,
    recorded,
    replayed,
    score,
    differences,
    reasons: ['VERDICT_DIVERGED'],
  });
};

/**
 * Replays a batch of Decision_Records, resolving each record's configuration version through
 * `configFor` (Req 18.5).
 *
 * The audit view over a project's history: results come back in input order, one per record, and
 * a record whose configuration version is no longer stored yields `INDETERMINATE` rather than
 * dropping out of the batch.
 */
export const replayDecisions = (
  records: readonly DecisionRecord[],
  configFor: (version: number) => DriftConfiguration | undefined,
  contentFor?: (record: DecisionRecord) => {
    contract?: ReplayContractInput;
    changeSet?: ChangeSetDraft;
  },
): ReplayResult[] =>
  asArray(records).map((record) => {
    const content = contentFor?.(record) ?? {};

    return replayDecision({
      record,
      cfg: configFor(versionOf(record?.verdict?.configVersion)),
      ...content,
    });
  });
