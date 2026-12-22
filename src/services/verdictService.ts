/**
 * The request-to-verdict pipeline (Req 4.5, 8.1, 11.1, 11.2, 17.4, 18.1, 22.4, 22.6).
 *
 * Every surface — the issue panel's "Score PR", the Rovo action, the MCP pre-flight tool — asks
 * the same question: *given this change, what does the Intent_Contract say?* This module is the
 * one place that answers it. It composes pieces that are each already finished and already tested
 * on their own, and it reimplements none of them: the contract builder assembles and versions, the
 * three components score, the decision chain decides, the audit store persists, the write-back
 * queue publishes, the explanation generator renders. What is left is sequencing, budgeting, and
 * the handful of facts the chain cannot derive for itself.
 *
 * ## The order, and why it is this order
 *
 * | Step | What happens | Why here |
 * |---|---|---|
 * | 1 | configuration in force, then the surface {@link Deadline} | the budget *is* the surface's budget (Req 11.1), and it is read from the configuration |
 * | 2 | no Work_Item → skip assembly and scoring | a change that references no intent has nothing to be scored against (Req 4.5) |
 * | 3 | `getOrAssemble`, then the DriftScorer; concurrently, policy state and Calibration_Mode | the contract gates scoring; the three loads gate nothing, so they overlap it rather than queue behind it |
 * | 4 | `decide` | pure, synchronous, and handed every fact it needs |
 * | 5 | `recordVerdict`, then `enqueue` | the trail first (Req 18.1), the queue second (Req 13.5, 22.6) |
 * | 5a | Path_To_Allow, for ASK and BLOCK only | advice about a Verdict that is already decided and recorded; own try/catch, skipped when the deadline margin is gone, stored write-once apart from the record (Req 25) |
 * | 6 | explanation, optional narrative | a rendering of a Verdict that is already decided and already stored (Req 14) |
 *
 * Steps 2–3 run inside one budget guard and one catch-all. The guard is a race against the
 * request's own deadline, and losing it does not abandon the request: whatever the pipeline had
 * already written is read back and the Verdict is decided from it with `budgetExceeded` set, which
 * the chain answers with ASK and `DECISION_TIMEOUT` (Req 11.1). The catch-all does the same with
 * `engineError` (Req 11.2) and logs the error's *category* only — no message, no stack, no payload
 * (Req 22.4).
 *
 * ## Nothing here can produce an ALLOW it has not earned
 *
 * The fail-safe guarantee is structural rather than conventional. There is exactly one call to
 * {@link decide} and exactly one `Verdict` in the module; no branch returns an action, and no
 * `catch` returns a verdict of its own. A failure's only expression is a flag handed to the chain,
 * and every flag the chain reads can tighten the outcome but none can loosen it (Req 11.5). The
 * three degradation paths therefore converge on the same place:
 *
 * - **A component that cannot answer** is `EXCLUDED` and the composite renormalizes (Req 8.1,
 *   8.2); the scorer catches a component that throws and reads it the same way.
 * - **A step that overruns** loses the race, and the Verdict is decided from partial state.
 * - **A step that throws** sets `engineError`, except where the error is the answer: a browse the
 *   caller may not make, and an agent-originated contract mutation, are re-thrown to the surface
 *   rather than folded into a Verdict (see {@link isSurfacingError}).
 *
 * The two loads that could *weaken* the chain if they silently failed — Policy_Rules and
 * Protected_Areas — also set `engineError`, so an unreadable `DENY` rule floors the request at
 * ASK rather than passing as a rule that was never written (Req 10.3). Calibration_Mode is the
 * mirror image: it is the one state that softens a verdict, so a failed read answers `false`.
 *
 * ## What never touches the Verdict
 *
 * Persistence, write-back, and the narrative all run after the decision, each inside its own
 * `try`. A queue fault, a storage conflict, or a dead LLM is reported on the outcome
 * ({@link VerdictOutcome.persisted}, {@link VerdictOutcome.writeBackQueued},
 * {@link Explanation.narrativeOmittedReason}) and changes neither the action nor the score
 * (Req 13.5, 14.3, 22.6).
 *
 * ## Redaction stays where it already is
 *
 * No payload is built here. The coverage input is assembled and redacted inside the Criteria
 * Coverage component, the narrative prompt is built from the already-rendered template, and the
 * Verdict carries no component `detail` into storage (Req 6.7, 22.3, 22.5). This module passes
 * the contract and the Change_Set to collaborators that already hold that boundary, and adds no
 * path around them. The scoring evidence it returns in {@link VerdictOutcome.components} is for
 * the surface that asked, in-memory, and is never persisted.
 */

import { defaultConfiguration } from '../core/config';
import { asScoringComponent, type CriteriaCoverageComponent } from '../core/coverage/criteriaCoverage';
import type { CoverageContext } from '../core/coverage/types';
import { createDeadline, surfaceBudgetMs, type Clock, type Deadline } from '../core/deadline';
import { analyzePathToAllow, type PathToAllow } from '../core/counterfactual';
import { blastTeamCount, decide, type DecisionInput } from '../core/decisionEngine';
import { policyInputsFor, projectKeyOf, type PolicyMatch } from '../core/policy';
import { sanitizeForLog, type SecretPattern } from '../core/redact';
import { createBlastRadiusComponent, type BlastResolver } from '../core/scoring/blast';
import {
  createDriftScorer,
  type ComponentScores,
  type DriftScoreResult,
} from '../core/scoring/driftScorer';
import { scopeMismatchComponent } from '../core/scoring/scope';
import {
  COMPLETENESS_CATEGORIES,
  SURFACES,
  type Actor,
  type AgentRiskMarker,
  type ChangeSet,
  type CompletenessCategory,
  type CompletenessEntry,
  type DecisionRecord,
  type DriftConfiguration,
  type Environment,
  type IntentContract,
  type PolicyRule,
  type ProtectedArea,
  type PullRequestRef,
  type Surface,
  type Verdict,
} from '../core/types';

import type { ConfigRepository } from '../adapters/storage/configRepository';
import type { PathToAllowStore } from '../adapters/storage/pathToAllowStore';
import type { AuditStore } from './auditStore';
import type {
  ChangeSetIngestor,
  IngestConfiguration,
  IngestedChangeSet,
  PanelPrInput,
  PreflightRequest,
} from './changeSetIngestor';
import {
  systemNarrativeTimer,
  type Explanation,
  type ExplanationGenerator,
  type NarrativeTimer,
} from './explanationGenerator';
import {
  AgentMutationRejectedError,
  ContractAccessDeniedError,
  type ContractProvenance,
  type IntentContractBuilder,
} from './intentContractBuilder';
import type { WriteBackService } from './writeBackService';

/* -------------------------------------------------------------------------- */
/* Ports                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Contract assembly, as the one method this pipeline calls (Req 2.1, 2.3).
 *
 * `refresh` is deliberately out of reach: a scoring request is a read, and the amend path belongs
 * to the panel's human-initiated refresh (Req 2.4, 2.5).
 */
export type VerdictContractSource = Pick<IntentContractBuilder, 'getOrAssemble'>;

/** The admin-authored policy state the decision chain reads (Req 10.2, 10.3). */
export type VerdictPolicyReader = Pick<ConfigRepository, 'policyRules' | 'protectedAreas'>;

/**
 * The Drift_Configuration in force (Req 9.5).
 *
 * Required rather than defaulted, for the same reason the approval service requires one: the
 * weights, thresholds, surface budgets, and registered agent accounts all come from here, and
 * quietly scoring against a default configuration would be a different decision than the one the
 * installation asked for.
 */
export type VerdictConfigSource = () => DriftConfiguration | Promise<DriftConfiguration>;

/** The audit write and the one audit read this pipeline makes (Req 10.6, 18.1). */
export type VerdictAuditStore = Pick<AuditStore, 'recordVerdict' | 'calibrationMode'>;

/**
 * The write-back hand-off (Req 13.5, 22.6). `WriteBackService` satisfies it structurally.
 *
 * Optional: without it the Verdict is still decided, returned, and recorded
 * `WRITE_BACK_PENDING`, so the pending sweep remains the backstop it already is.
 */
export type VerdictWriteBackQueue = Pick<WriteBackService, 'enqueue'>;

/**
 * Where a computed Path_To_Allow is kept, as the one method this pipeline calls (Req 25.19).
 *
 * Optional: without it the result is still computed and returned in the envelope, it is just not
 * retrievable later by `explain_verdict`.
 */
export type VerdictPathToAllowStore = Pick<PathToAllowStore, 'put'>;

/**
 * The deadline margin below which the Counterfactual_Analyzer is skipped (Req 25.20).
 *
 * The analysis is pure and bounded at 298 evaluations, so it is cheap; what the margin protects is
 * the store write after it, which is a platform call. A request with less than this left returns
 * its Verdict without a Path_To_Allow rather than spending the last of the surface budget on
 * advice.
 */
export const PATH_TO_ALLOW_MARGIN_MS = 250;

/** Explanation rendering (Req 14.1, 14.2, 17.3). */
export type VerdictExplainer = Pick<ExplanationGenerator, 'explain' | 'explainWithNarrative'>;

/** Where this module's categorical diagnostics go. */
export interface VerdictLogger {
  debug(message: string, payload: unknown): void;
  warn(message: string, payload: unknown): void;
}

const defaultLogger: VerdictLogger = {
  debug: (message, payload) => console.debug(message, payload),
  warn: (message, payload) => console.warn(message, payload),
};

/**
 * A fresh Verdict id per request.
 *
 * Injected rather than read here, because an id source is exactly the kind of ambient dependency
 * that makes a pipeline untestable: a test that cannot name the id it is about to get cannot
 * assert on the record that was written. The default is a UUID, which is a usable storage key
 * segment; the composition root may replace it with anything that is unique per request.
 */
export type VerdictIdSource = () => string;

/** `crypto.randomUUID()`, the default {@link VerdictIdSource}. */
export const systemVerdictId: VerdictIdSource = () => globalThis.crypto.randomUUID();

export interface VerdictServiceDeps {
  readonly contracts: VerdictContractSource;
  /**
   * The Criteria_Coverage component (Req 6).
   *
   * Taken in its own shape rather than as a `ScoringComponent`, because it needs the request's
   * {@link CoverageContext} — installation, environment, and event timestamp — in the slot the
   * scorer fills with the `Actor`. It is bound per request through `asScoringComponent`, which is
   * why the scorer is built per request too: an adapter cached across invocations would bill a
   * later request's LLM calls to the first one's day bucket (Req 6.5, 22.6).
   */
  readonly criteria: CriteriaCoverageComponent;
  /** The Blast_Radius resolver (Req 7.1); the component is built over it here. */
  readonly blast: BlastResolver;
  readonly policies: VerdictPolicyReader;
  readonly config: VerdictConfigSource;
  readonly audit: VerdictAuditStore;
  readonly explanations: VerdictExplainer;
  readonly writeBack?: VerdictWriteBackQueue | null;
  /**
   * The write-once Path_To_Allow store (Req 25.19). Absent means the analysis is returned but not
   * kept.
   */
  readonly pathToAllowStore?: VerdictPathToAllowStore | null;
  /** Overrides {@link PATH_TO_ALLOW_MARGIN_MS}; a test uses it to pin the skip threshold. */
  readonly pathToAllowMarginMs?: number;
  /**
   * The Change_Set ingestor, required only by {@link VerdictService.evaluatePullRequest} and
   * {@link VerdictService.evaluatePreflight}. A surface that ingests for itself and calls
   * {@link VerdictService.evaluate} needs none.
   */
  readonly ingestor?: ChangeSetIngestor | null;
  /** Names the daily call-cap bucket of the coverage spend guard (Req 6.5). */
  readonly installationId: string;
  /** Names the monthly spend bucket, and gates the STUB provider (Req 6.5, 9.3). */
  readonly environment: Environment;
  /** Site-configured redaction patterns, applied to logs and passed to ingestion (Req 22.4, 22.5). */
  readonly secretPatterns?: readonly SecretPattern[];
  /** Millisecond readings for the request deadline. Defaults to the wall clock. */
  readonly clock?: Clock;
  /** How the budget guard waits out the deadline. Defaults to `setTimeout`. */
  readonly timer?: NarrativeTimer;
  readonly newVerdictId?: VerdictIdSource;
  readonly logger?: VerdictLogger;
}

/* -------------------------------------------------------------------------- */
/* Call options and outcome                                                   */
/* -------------------------------------------------------------------------- */

/** Per-call overrides. Every field has a safe default; a surface commonly passes none. */
export interface VerdictCallOptions {
  /** The configuration in force. Defaults to the injected {@link VerdictConfigSource}. */
  readonly cfg?: DriftConfiguration;
  /** The id the Verdict is stored under. Defaults to the injected {@link VerdictIdSource}. */
  readonly verdictId?: string;
  /**
   * The clock reading the request started at, so that work already done — ingestion, a
   * configuration read — is charged to the same budget. Defaults to the reading taken here.
   */
  readonly startMs?: number;
  /** Ask for the optional LLM narrative (Req 14.2). Off by default: it costs money and time. */
  readonly narrative?: boolean;
  /** Overrides the Preflight_Request reading taken from `changeSet.source` (Req 17.4). */
  readonly preflight?: boolean;
}

/**
 * One evaluated request: the Verdict, how it was reached, and what became of it.
 *
 * Richer than the Verdict alone because every surface needs more than the action. The panel
 * renders the contract and the score breakdown, the MCP tool returns the out-of-scope paths and
 * the corrective suggestions from the explanation (Req 17.3), and both want to know whether the
 * record reached storage. The component evidence is in-memory only — `detail` is dropped when a
 * Verdict is recorded (Req 22.3).
 */
export interface VerdictOutcome {
  readonly verdict: Verdict;
  /** Always present: the deterministic template is never omitted (Req 14.1, 14.3). */
  readonly explanation: Explanation;
  /** The Change_Set that was scored, normalized. */
  readonly changeSet: ChangeSet;
  /** The contract scored against, or null when there was none to assemble (Req 4.5, 11.2). */
  readonly contract: IntentContract | null;
  /** Where the contract came from (Req 2.3); `UNPERSISTED` when assembly could not be versioned. */
  readonly contractProvenance: ContractProvenance | null;
  /** What each component returned, with the evidence the Verdict does not persist. */
  readonly components: ComponentScores;
  /** Retrieval outcome for the changed-path list, when the ingestor reported one (Req 3.1, 4.1). */
  readonly changedPathsCompleteness: CompletenessEntry | null;
  /** The appended Decision_Record, or null when it could not be stored (Req 18.1). */
  readonly record: DecisionRecord | null;
  /** False when the Decision_Record could not be appended; the Verdict stands either way. */
  readonly persisted: boolean;
  /** False when the write-back queue refused the hand-off; the pending sweep recovers (Req 13.5). */
  readonly writeBackQueued: boolean;
  /**
   * The advisory Path_To_Allow for an ASK or BLOCK Verdict (Req 25.1, 25.15), or null when there
   * is none: the Verdict is ALLOW, the analyzer failed, or the budget left no time for it
   * (Req 25.20). Never part of the Verdict or its record (Req 25.18).
   */
  readonly pathToAllow?: PathToAllow | null;
  /** True when {@link pathToAllow} was written to the write-once store by this request. */
  readonly pathToAllowStored?: boolean;
  /** True when the Decision_Budget was spent before the Verdict was reached (Req 11.1). */
  readonly budgetExceeded: boolean;
  /** True when a step failed and the chain was told so (Req 11.2). */
  readonly engineError: boolean;
  /** Milliseconds the request spent, from `startMs` to the decision. */
  readonly elapsedMs: number;
}

/** Turns a request into a persisted Verdict (design: `Request-to-verdict flow`). */
export interface VerdictService {
  /**
   * Scores an already-ingested change (Req 8, 10, 11).
   *
   * @param change the normalized Change_Set, or the {@link IngestedChangeSet} the ingestor
   *   produced — which also carries the risk markers and the changed-path completeness.
   * @param actor the authenticated caller; every platform read runs as them (Req 1.2, 22.1).
   * @param surface which surface invoked, and therefore which budget applies (Req 11.1).
   * @param eventTimestamp the request instant, ISO-8601. Stamped on the Verdict and used for the
   *   spend buckets; never a wall-clock read (Req 22.6).
   * @throws {@link ContractAccessDeniedError} when the caller may not browse the Work_Item.
   * @throws {@link AgentMutationRejectedError} when contract assembly refused an agent mutation.
   */
  evaluate(
    change: ChangeSet | IngestedChangeSet,
    actor: Actor,
    surface: Surface,
    eventTimestamp: string,
    options?: VerdictCallOptions,
  ): Promise<VerdictOutcome>;

  /** Ingests a pull request (Req 4.1), then {@link VerdictService.evaluate}. */
  evaluatePullRequest(
    pr: PullRequestRef,
    extra: PanelPrInput | null,
    actor: Actor,
    surface: Surface,
    eventTimestamp: string,
    options?: VerdictCallOptions,
  ): Promise<VerdictOutcome>;

  /** Ingests a Preflight_Request (Req 4.2, 17.2), then {@link VerdictService.evaluate}. */
  evaluatePreflight(
    request: PreflightRequest,
    actor: Actor,
    surface: Surface,
    eventTimestamp: string,
    options?: VerdictCallOptions,
  ): Promise<VerdictOutcome>;
}

/**
 * No ingestor was wired, and an ingesting entry point was called.
 *
 * A wiring defect, not a request outcome, so it is raised rather than turned into a Verdict: there
 * is no change to score, and inventing an ASK for one would hide the fault behind a plausible
 * answer.
 */
export class IngestorUnavailableError extends Error {
  constructor(entryPoint: string) {
    super(`VerdictService.${entryPoint} requires a ChangeSetIngestor in VerdictServiceDeps`);
    this.name = 'IngestorUnavailableError';
  }
}

/* -------------------------------------------------------------------------- */
/* Small local helpers                                                        */
/* -------------------------------------------------------------------------- */

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** An error's category, which is all a log line may carry (Req 22.4). */
const categoryOf = (error: unknown): string =>
  error instanceof Error && text(error.name) !== '' ? error.name : 'UnknownError';

/**
 * Errors that are the answer, and must reach the surface unchanged.
 *
 * A browse the caller may not make is a statement about the *caller*, and an agent-originated
 * contract mutation is a refusal (Req 2.5, 15.6, 18.4). Folding either into a Verdict would turn
 * "you cannot see this work item" into "this change looks fine" or "please get a human to look" —
 * both of which describe the change rather than the refusal. Re-throwing is also fail-safe: no
 * Verdict is produced at all, so no ALLOW can come of it.
 */
export const isSurfacingError = (error: unknown): boolean =>
  error instanceof ContractAccessDeniedError || error instanceof AgentMutationRejectedError;

/** Whether the caller handed over an {@link IngestedChangeSet} or a bare Change_Set. */
const isIngested = (change: ChangeSet | IngestedChangeSet): change is IngestedChangeSet =>
  typeof (change as IngestedChangeSet)?.changeSet === 'object' &&
  (change as IngestedChangeSet).changeSet !== null;

const KNOWN_SURFACES: readonly unknown[] = SURFACES;

/**
 * The surface a request ran on.
 *
 * An unrecognized value is read as `ACTION`, the tightest of the configured budgets by default
 * (`actionBudgetMs` ≈ 12 s against the panel's 20 s). A surface the app does not know about is
 * not one whose platform limit it can reason about either, so it gets the least time rather than
 * the most.
 */
const surfaceOf = (surface: Surface): Surface =>
  KNOWN_SURFACES.includes(surface) ? surface : 'ACTION';

/**
 * A category no source answered for, matching the reading `blastResolver` uses: not `EMPTY`,
 * which would assert the source holds nothing (Req 3.2, 3.3).
 */
const UNANSWERED: CompletenessEntry = Object.freeze({
  state: 'POSSIBLY_OMITTED',
  reason: 'TRANSIENT_ERROR',
});

const unansweredCategories = (): Record<CompletenessCategory, CompletenessEntry> => {
  const categories = {} as Record<CompletenessCategory, CompletenessEntry>;

  for (const category of COMPLETENESS_CATEGORIES) {
    categories[category] = UNANSWERED;
  }

  return categories;
};

/**
 * The stand-in contract for a request that has none: no Work_Item was referenced (Req 4.5), or
 * assembly failed or ran out of budget (Req 11.1, 11.2).
 *
 * `status` is `OK` rather than `INSUFFICIENT_INTENT`, because the two mean different things and
 * only one of them is known: `INSUFFICIENT_INTENT` is a finding about a Work_Item whose sources
 * were read and held no intent (Req 1.7), and nothing was read here. The Verdict is ASK on all
 * three paths regardless — `NO_LINKED_INTENT`, `DECISION_TIMEOUT`, or `ENGINE_ERROR` — so the
 * placeholder cannot change an action; it only decides which reason a reader is given.
 *
 * Every completeness category is `POSSIBLY_OMITTED`, so the Verdict carries `PARTIAL_CONTEXT`
 * (Req 3.5). That is the honest reading: the app retrieved nothing and cannot claim the sources
 * were empty.
 *
 * `version` is 0 and `contentHash` is empty, which is what the Verdict records — a Verdict that
 * cites no contract version is exactly a Verdict that was decided against no contract.
 */
export const absentContract = (workItemKey?: string): IntentContract => ({
  workItemKey: text(workItemKey),
  version: 0,
  contentHash: '',
  status: 'OK',
  intentSources: [],
  acceptanceCriteria: [],
  declaredAreas: [],
  dependencies: [],
  goals: [],
  priorDecisionRecordIds: [],
  contextCompleteness: { categories: unansweredCategories(), partial: true },
  assembledAt: '',
});

/**
 * The explanation of last resort, for an explainer that breaks its own contract.
 *
 * {@link VerdictOutcome.explanation} is declared always-present so that no surface has to render
 * a Verdict with no words attached, and the deterministic template is pure and cannot fail — so
 * reaching this constant means the injected explainer is broken, not that the Verdict is. It says
 * nothing rather than guessing: an explanation that invented a finding would be read as one.
 */
const EMPTY_EXPLANATION: Explanation = Object.freeze({
  template: '',
  citations: [],
  suggestions: [],
  evidence: Object.freeze({
    outOfScopePaths: [],
    outOfScopePathTotal: 0,
    unaddressedCriteria: [],
    unaddressedCriteriaTotal: 0,
    partialCriteria: [],
    partialCriteriaTotal: 0,
    impactedTeams: [],
    impactedTeamTotal: 0,
    partialContextCategories: [],
  }),
  narrativeOmittedReason: 'ENGINE_ERROR',
});

/* -------------------------------------------------------------------------- */
/* The budget guard                                                           */
/* -------------------------------------------------------------------------- */

/** The budget guard's verdict on a step: it did not finish in time. */
const TIMED_OUT = Symbol('TIMED_OUT');

/**
 * Runs `work` against `budgetMs`, resolving with {@link TIMED_OUT} when the budget goes first.
 *
 * `work` is a thunk, so a budget that is already spent costs no call at all — the point of a
 * guard on a request that has no time left is to make no further platform calls, not to make them
 * and discard the answers. It must not reject: callers wrap their own failures first, which is
 * what keeps a late rejection from a step that lost the race out of the runtime's unhandled set.
 */
const withBudget = async <T>(
  work: () => Promise<T>,
  budgetMs: number,
  timer: NarrativeTimer,
): Promise<T | typeof TIMED_OUT> => {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    return TIMED_OUT;
  }

  const handle = timer(budgetMs);

  try {
    return await Promise.race<T | typeof TIMED_OUT>([
      work(),
      handle.elapsed.then(() => TIMED_OUT),
    ]);
  } finally {
    handle.cancel();
  }
};

/* -------------------------------------------------------------------------- */
/* Pipeline state                                                             */
/* -------------------------------------------------------------------------- */

/**
 * What the guarded pipeline has established so far.
 *
 * Mutable on purpose. A request that loses the race must still be decided, and it is decided from
 * exactly what the pipeline had managed to write: a contract with no score becomes ASK with
 * `SCORE_UNAVAILABLE` *and* `DECISION_TIMEOUT`, which is a more informative answer than throwing
 * away the assembly and reporting only the timeout.
 */
interface PipelineState {
  contract: IntentContract | null;
  provenance: ContractProvenance | null;
  scoreResult: DriftScoreResult | null;
  rules: readonly PolicyRule[];
  protectedAreas: ProtectedArea | null;
  calibrationMode: boolean;
  engineError: boolean;
  /** An error that belongs to the caller rather than to the Verdict; re-thrown by `evaluate`. */
  surfacing: unknown;
}

const openState = (): PipelineState => ({
  contract: null,
  provenance: null,
  scoreResult: null,
  rules: [],
  protectedAreas: null,
  calibrationMode: false,
  engineError: false,
  surfacing: null,
});

/* -------------------------------------------------------------------------- */
/* Construction                                                              */
/* -------------------------------------------------------------------------- */

/** Builds the {@link VerdictService} (Req 4.5, 8.1, 11.1, 11.2, 17.4, 18.1, 22.4, 22.6). */
export const createVerdictService = (deps: VerdictServiceDeps): VerdictService => {
  const logger = deps.logger ?? defaultLogger;
  const patterns = deps.secretPatterns ?? [];
  const clock: Clock = deps.clock ?? ((): number => Date.now());
  const timer = deps.timer ?? systemNarrativeTimer;
  const newVerdictId = deps.newVerdictId ?? systemVerdictId;
  const blastComponent = createBlastRadiusComponent(deps.blast);

  const warn = (event: string, detail: unknown): void => {
    logger.warn(event, sanitizeForLog(detail, patterns));
  };

  const debug = (event: string, detail: unknown): void => {
    logger.debug(event, sanitizeForLog(detail, patterns));
  };

  /* ---------------------------------------------------------------------- */
  /* Step 1: configuration and the surface deadline (Req 11.1)              */
  /* ---------------------------------------------------------------------- */

  /**
   * The configuration in force, and the deadline the whole request runs under.
   *
   * The deadline is anchored at `startMs` — the reading the *request* opened at, not the one taken
   * after the configuration was read — so a slow configuration read eats into the surface budget
   * instead of extending it past the platform's limit for that surface (Req 22.6). The read itself
   * is guarded by the default configuration's budget for the surface, because a budget cannot be
   * read from a configuration that has not arrived yet.
   *
   * A failed or late read falls back to `defaultConfiguration()` and reports it: `engineError` for
   * a throw (Req 11.2), `budgetExceeded` for a timeout (Req 11.1). Either way the request is
   * floored at ASK, so scoring against defaults cannot be mistaken for scoring against the
   * installation's own weights.
   */
  const openRequest = async (
    surface: Surface,
    options: VerdictCallOptions,
  ): Promise<{
    cfg: DriftConfiguration;
    deadline: Deadline;
    startMs: number;
    budgetExceeded: boolean;
    engineError: boolean;
  }> => {
    const supplied = options.startMs;
    const startMs = typeof supplied === 'number' && Number.isFinite(supplied) ? supplied : clock();

    if (options.cfg !== undefined) {
      const cfg = options.cfg;

      return {
        cfg,
        deadline: createDeadline(startMs, surfaceBudgetMs(surface, cfg), clock),
        startMs,
        budgetExceeded: false,
        engineError: false,
      };
    }

    const bootstrapBudget = Math.max(
      0,
      surfaceBudgetMs(surface, defaultConfiguration()) - Math.max(0, clock() - startMs),
    );

    const loaded = await withBudget(
      async () => {
        try {
          return await deps.config();
        } catch (error) {
          warn('verdict.config.failed', { surface, error: categoryOf(error) });
          return null;
        }
      },
      bootstrapBudget,
      timer,
    );

    const timedOut = loaded === TIMED_OUT;
    // `== null` rather than `=== null`: a source that answers with nothing at all is as unusable
    // as one that threw, and it must not reach the scorer as an undefined configuration.
    const unusable = !timedOut && loaded == null;
    const cfg = timedOut || unusable ? defaultConfiguration() : (loaded as DriftConfiguration);

    if (timedOut) {
      warn('verdict.config.timedOut', { surface, budgetMs: bootstrapBudget });
    }

    return {
      cfg,
      deadline: createDeadline(startMs, surfaceBudgetMs(surface, cfg), clock),
      startMs,
      budgetExceeded: timedOut,
      engineError: unusable,
    };
  };

  /** The ingest configuration: the agent registry from the version in force (Req 4.3, 22.5). */
  const ingestConfigOf = (cfg: DriftConfiguration): IngestConfiguration => ({
    registeredAgentAccountIds: cfg.registeredAgentAccountIds,
    secretPatterns: patterns,
  });

  const requireIngestor = (entryPoint: string): ChangeSetIngestor => {
    const ingestor = deps.ingestor;

    if (ingestor == null) {
      throw new IngestorUnavailableError(entryPoint);
    }

    return ingestor;
  };

  /* ---------------------------------------------------------------------- */
  /* Step 3: the guarded pipeline (Req 8.1, 10.2, 10.3, 10.6)               */
  /* ---------------------------------------------------------------------- */

  /**
   * Assembles the contract and scores the change (Req 2.3, 8.1).
   *
   * Skipped entirely when the Change_Set references no Work_Item: there is nothing to assemble a
   * contract from, and the chain answers `NO_LINKED_INTENT` on its own (Req 4.5).
   */
  const assembleAndScore = async (
    state: PipelineState,
    changeSet: ChangeSet,
    actor: Actor,
    cfg: DriftConfiguration,
    deadline: Deadline,
    ctx: CoverageContext,
  ): Promise<void> => {
    const workItemKey = text(changeSet.workItemKey);

    if (workItemKey === '') {
      return;
    }

    const result = await deps.contracts.getOrAssemble(workItemKey, actor, deadline);

    state.contract = result.contract;
    state.provenance = result.provenance;

    if (!result.hashVerified) {
      // A stored version whose hash does not describe its own content is still the version in
      // force, but a reader of the Verdict should know the lineage is damaged (Req 2.1).
      warn('verdict.contract.hashUnverified', { workItemKey, version: result.version });
    }

    // Built per request: `asScoringComponent` closes over this request's CoverageContext, which is
    // what keeps the spend buckets and the model choice replayable (Req 6.5, 8.7).
    const scorer = createDriftScorer([
      scopeMismatchComponent,
      asScoringComponent(deps.criteria, ctx),
      blastComponent,
    ]);

    state.scoreResult = await scorer.score(result.contract, changeSet, cfg, deadline, actor);
  };

  /**
   * Loads the Policy_Rules and Protected_Areas (Req 10.2, 10.3).
   *
   * Both are the loads that could make the chain *looser* by failing quietly — a `DENY` rule that
   * did not load matches nothing — so a failed read sets `engineError`, which is Req 11.2's answer
   * to an error raised while producing a Verdict and floors the request at ASK. Protected_Areas
   * are the narrower case: `matchProtectedAreas` applies the implicit globs whatever the
   * configuration holds, so an unread list still protects the app's own files, but not the ones an
   * admin added.
   *
   * A rule the repository could not parse at all counts as a failure for the same reason it is
   * reported separately: nothing about it is known, including whether it was the `DENY` that
   * covers this very path, so it must not read as a rule that was never written. A rule that
   * parsed but whose *pattern* could not be evaluated is a different case and is only logged —
   * `matchPolicyRules` reports it as a fault that matches nothing, it is visible on the admin
   * page, and flagging it would hold every request at ASK while also suppressing the threshold
   * BLOCKs the score can still produce (see the chain's fail-safe preamble).
   */
  const loadPolicyState = async (state: PipelineState): Promise<void> => {
    const loadRules = async (): Promise<void> => {
      try {
        const read = await deps.policies.policyRules();

        state.rules = read?.rules ?? [];

        if ((read?.rejected?.length ?? 0) > 0) {
          state.engineError = true;
          warn('verdict.policy.unparsedRules', { rejected: read.rejected.length });
        }
      } catch (error) {
        state.engineError = true;
        warn('verdict.policy.failed', { error: categoryOf(error) });
      }
    };

    const loadAreas = async (): Promise<void> => {
      try {
        state.protectedAreas = (await deps.policies.protectedAreas()) ?? null;
      } catch (error) {
        state.engineError = true;
        warn('verdict.protectedAreas.failed', { error: categoryOf(error) });
      }
    };

    await Promise.all([loadRules(), loadAreas()]);
  };

  /**
   * Whether the project is still in Calibration_Mode (Req 10.6).
   *
   * A failed read answers `false`. The clamp is the one rule in the chain that softens a verdict,
   * so "we could not tell how much history this project has" must not be the state that softens
   * it — and unlike the policy loads, failing this way can only tighten, so it is not an
   * `engineError`.
   */
  const loadCalibration = async (
    state: PipelineState,
    changeSet: ChangeSet,
    cfg: DriftConfiguration,
  ): Promise<void> => {
    const projectKey = projectKeyOf(changeSet.workItemKey);

    if (projectKey === null) {
      return;
    }

    try {
      state.calibrationMode = (await deps.audit.calibrationMode(projectKey, cfg)) === true;
    } catch (error) {
      warn('verdict.calibration.failed', { projectKey, error: categoryOf(error) });
    }
  };

  /* ---------------------------------------------------------------------- */
  /* Steps 5–6: persistence, write-back, explanation                        */
  /* ---------------------------------------------------------------------- */

  /**
   * Appends the Decision_Record (Req 18.1).
   *
   * A failure is reported rather than re-decided. The Verdict was produced before this ran — it is
   * not a "failure path in Verdict production" (Req 11.5) — and turning a decided ALLOW into an
   * ASK because storage hiccuped would answer a question the chain never asked. The caller sees
   * `persisted: false` and can escalate; nothing silently loosens.
   */
  const persist = async (
    verdict: Verdict,
    changeSet: ChangeSet,
    actor: Actor,
  ): Promise<DecisionRecord | null> => {
    const workItemKey = text(changeSet.workItemKey);

    try {
      const appended = await deps.audit.recordVerdict({
        verdict,
        actor,
        createdAt: verdict.createdAt,
        ...(workItemKey === '' ? {} : { workItemKey }),
      });

      return appended?.record ?? null;
    } catch (error) {
      warn('verdict.record.failed', { verdictId: verdict.id, error: categoryOf(error) });
      return null;
    }
  };

  /** Hands the record to the write-back queue (Req 13.5, 22.6). Never affects the Verdict. */
  const queueWriteBack = async (record: DecisionRecord | null): Promise<boolean> => {
    const queue = deps.writeBack;

    if (record === null || queue == null) {
      return false;
    }

    try {
      await queue.enqueue(record);
      return true;
    } catch (error) {
      // `WriteBackService.enqueue` is documented not to throw; this covers anything else wired
      // into the port. The record is already `WRITE_BACK_PENDING`, so the sweep recovers it.
      warn('verdict.writeBack.failed', { recordId: record.id, error: categoryOf(error) });
      return false;
    }
  };

  /**
   * Renders the explanation (Req 14.1–14.3, 17.3).
   *
   * The deterministic template is pure and always available; the narrative is attempted only when
   * the caller asked for it, and `explainWithNarrative` is contracted to resolve with the template
   * alone on any failure. The outer `try` covers an explainer that breaks that contract: an
   * explanation is a rendering of a Verdict that has already been decided and stored, so a broken
   * renderer must not cost the caller the Verdict.
   */
  const explainVerdict = async (
    verdict: Verdict,
    contract: IntentContract,
    cfg: DriftConfiguration,
    components: ComponentScores,
    deadline: Deadline,
    eventTimestamp: string,
    narrative: boolean,
  ): Promise<Explanation> => {
    try {
      if (!narrative) {
        return deps.explanations.explain(verdict, contract, cfg, components);
      }

      return await deps.explanations.explainWithNarrative(
        verdict,
        contract,
        cfg,
        {
          deadline,
          installationId: deps.installationId,
          environment: deps.environment,
          eventTimestamp,
        },
        components,
      );
    } catch (error) {
      warn('verdict.explanation.failed', { verdictId: verdict.id, error: categoryOf(error) });

      try {
        return deps.explanations.explain(verdict, contract, cfg, components);
      } catch {
        return EMPTY_EXPLANATION;
      }
    }
  };

  /* ---------------------------------------------------------------------- */
  /* Step 6a: Path_To_Allow (Req 25)                                        */
  /* ---------------------------------------------------------------------- */

  /**
   * Computes and stores the Path_To_Allow for an ASK or BLOCK Verdict (Req 25.1, 25.19, 25.20).
   *
   * Advisory in the strict sense: it takes the Verdict as a read-only argument, returns a separate
   * value, and has no path to the Verdict, its record, or the replay inputs (Req 25.18). Every
   * failure — the analyzer throwing, the store rejecting, the budget running out — resolves to
   * "no Path_To_Allow" and nothing else, so no failure here can change what the caller is told to
   * do with the change (Req 25.20).
   *
   * Skipped, without a call, for ALLOW and when under the margin of the surface deadline remains.
   * The store write is held to the time that is left; a write that loses the race is left to
   * finish on its own and is reported as not stored.
   */
  const advise = async (
    verdict: Verdict,
    decisionInput: DecisionInput,
    state: PipelineState,
    changeSet: ChangeSet,
    deadline: Deadline,
    eventTimestamp: string,
  ): Promise<{ pathToAllow: PathToAllow | null; stored: boolean }> => {
    const none = { pathToAllow: null, stored: false };

    if (verdict.action === 'ALLOW') {
      return none;
    }

    const margin =
      typeof deps.pathToAllowMarginMs === 'number' && Number.isFinite(deps.pathToAllowMarginMs)
        ? Math.max(0, deps.pathToAllowMarginMs)
        : PATH_TO_ALLOW_MARGIN_MS;

    if (deadline.remainingMs() <= margin) {
      debug('verdict.pathToAllow.skipped', { verdictId: verdict.id, remainingMs: deadline.remainingMs() });
      return none;
    }

    let result: PathToAllow;

    try {
      result = analyzePathToAllow({
        contract: decisionInput.contract,
        changeSet,
        original: verdict,
        cfg: decisionInput.cfg,
        policyRules: state.rules,
        protectedAreas: state.protectedAreas ?? { globs: [] },
        recorded: verdict.componentScores,
        blastTeamCount: blastTeamCount(decisionInput),
        calibrationMode: state.calibrationMode,
      });
    } catch (error) {
      warn('verdict.pathToAllow.failed', { verdictId: verdict.id, error: categoryOf(error) });
      return none;
    }

    if (result.status === 'NOT_APPLICABLE') {
      return none;
    }

    const store = deps.pathToAllowStore;

    if (store == null) {
      return { pathToAllow: result, stored: false };
    }

    const written = await withBudget(
      async () => {
        try {
          return await store.put({
            verdictId: verdict.id,
            workItemKey: text(changeSet.workItemKey),
            result,
            computedAt: eventTimestamp,
          });
        } catch (error) {
          // The advice is still correct; it just cannot be retrieved later (Req 25.20).
          warn('verdict.pathToAllow.storeFailed', { verdictId: verdict.id, error: categoryOf(error) });
          return null;
        }
      },
      deadline.remainingMs(),
      timer,
    );

    return { pathToAllow: result, stored: written === 'WRITTEN' };
  };

  /* ---------------------------------------------------------------------- */
  /* evaluate                                                               */
  /* ---------------------------------------------------------------------- */

  const evaluate = async (
    change: ChangeSet | IngestedChangeSet,
    actor: Actor,
    rawSurface: Surface,
    eventTimestamp: string,
    options: VerdictCallOptions = {},
  ): Promise<VerdictOutcome> => {
    const surface = surfaceOf(rawSurface);
    const ingested = isIngested(change) ? change : null;
    const changeSet = ingested === null ? (change as ChangeSet) : ingested.changeSet;
    const riskMarkers: readonly AgentRiskMarker[] | undefined = ingested?.riskMarkers;

    const opened = await openRequest(surface, options);
    const { cfg, deadline, startMs } = opened;

    const state = openState();
    state.engineError = opened.engineError;

    const ctx: CoverageContext = {
      installationId: deps.installationId,
      environment: deps.environment,
      eventTimestamp,
    };

    // One guard, one catch-all, around every step that can hang or throw (Req 11.1, 11.2). The
    // wrapper never rejects, so a step that loses the race cannot surface later as an unhandled
    // rejection — it just finds its results discarded.
    const guarded = await withBudget(
      () =>
        Promise.all([
          assembleAndScore(state, changeSet, actor, cfg, deadline, ctx),
          loadPolicyState(state),
          loadCalibration(state, changeSet, cfg),
        ]).then(
          () => true as const,
          (error: unknown) => {
            if (isSurfacingError(error)) {
              state.surfacing = error;
            } else {
              state.engineError = true;
              warn('verdict.pipeline.failed', {
                surface,
                workItemKey: changeSet.workItemKey,
                error: categoryOf(error),
              });
            }

            return false as const;
          },
        ),
      deadline.remainingMs(),
      timer,
    );

    // A permission refusal is the caller's answer, not the change's (see `isSurfacingError`).
    if (state.surfacing !== null) {
      throw state.surfacing;
    }

    // Snapshot before anything else: a step that lost the race is still running, and the Verdict
    // is decided from what was established by the time the budget ran out.
    const contract = state.contract;
    const scoreResult = state.scoreResult;
    const components: ComponentScores = scoreResult?.components ?? {};
    // What the Verdict is decided and explained against: the assembled contract, or the stand-in
    // for a request that never got one (see `absentContract`).
    const subject = contract ?? absentContract(changeSet.workItemKey);

    const timedOut = guarded === TIMED_OUT;
    const budgetExceeded = opened.budgetExceeded || timedOut || deadline.expired();

    if (timedOut) {
      warn('verdict.pipeline.timedOut', {
        surface,
        budgetMs: deadline.budgetMs,
        elapsedMs: deadline.elapsedMs(),
        scored: scoreResult !== null,
      });
    }

    // The same assembly the Path_To_Allow analyzer rescoring uses (Req 25.4, 25.6).
    const { evaluation, protectedMatch } = policyInputsFor(
      changeSet,
      state.rules,
      state.protectedAreas ?? [],
      riskMarkers,
    );
    const matches: readonly PolicyMatch[] = evaluation.matches;

    if (evaluation.faults.length > 0) {
      // Logged, not flagged: see `loadPolicyState`. The rule is known and names a pattern no path
      // can match, and the admin page is where that gets fixed.
      warn('verdict.policy.faults', { faults: evaluation.faults.length });
    }

    const decisionInput: DecisionInput = {
      contract: subject,
      changeSet,
      ...(scoreResult === null ? {} : { scoreResult }),
      cfg,
      policyMatches: matches,
      protectedAreaHit: protectedMatch.hit,
      calibrationMode: state.calibrationMode,
      budgetExceeded,
      engineError: state.engineError,
      verdictId: text(options.verdictId) || newVerdictId(),
      createdAt: eventTimestamp,
      surface,
      ...(options.preflight === undefined ? {} : { preflight: options.preflight }),
    };

    const verdict = decide(decisionInput);

    const elapsedMs = Math.max(0, clock() - startMs);

    debug('verdict.decided', {
      verdictId: verdict.id,
      action: verdict.action,
      decidingRule: verdict.decidingRule,
      driftScore: verdict.driftScore,
      surface,
      elapsedMs,
    });

    const record = await persist(verdict, changeSet, actor);
    const writeBackQueued = await queueWriteBack(record);

    // After the record and the hand-off, so advice can never delay or displace the trail (Req 18.1,
    // 25.18); before the explanation, which is the step that may spend the rest of the budget.
    const advice = await advise(verdict, decisionInput, state, changeSet, deadline, eventTimestamp);

    const explanation = await explainVerdict(
      verdict,
      subject,
      cfg,
      components,
      deadline,
      eventTimestamp,
      options.narrative === true,
    );

    return {
      verdict,
      explanation,
      changeSet,
      contract,
      contractProvenance: state.provenance,
      components,
      changedPathsCompleteness: ingested?.changedPathsCompleteness ?? null,
      record,
      persisted: record !== null,
      writeBackQueued,
      pathToAllow: advice.pathToAllow,
      pathToAllowStored: advice.stored,
      budgetExceeded,
      engineError: state.engineError,
      elapsedMs,
    };
  };

  return {
    evaluate,

    evaluatePullRequest: async (pr, extra, actor, rawSurface, eventTimestamp, options = {}) => {
      const surface = surfaceOf(rawSurface);
      const ingestor = requireIngestor('evaluatePullRequest');
      const opened = await openRequest(surface, options);

      // Ingestion probes development information, so it runs inside the request's own budget and
      // its cost is charged to it: `startMs` is passed on, and `evaluate` re-opens the deadline
      // from the same reading rather than starting a second one (Req 11.1, 22.6).
      const ingestedChange = await ingestor.fromPullRequest(
        pr,
        extra,
        actor,
        opened.deadline,
        ingestConfigOf(opened.cfg),
      );

      return evaluate(ingestedChange, actor, surface, eventTimestamp, {
        ...options,
        cfg: opened.cfg,
        startMs: opened.startMs,
      });
    },

    evaluatePreflight: async (request, actor, rawSurface, eventTimestamp, options = {}) => {
      const surface = surfaceOf(rawSurface);
      const ingestor = requireIngestor('evaluatePreflight');
      const opened = await openRequest(surface, options);

      // `fromPreflight` makes no platform call, so it needs no deadline of its own (Req 4.2).
      const ingestedChange = await ingestor.fromPreflight(
        request,
        actor,
        ingestConfigOf(opened.cfg),
      );

      return evaluate(ingestedChange, actor, surface, eventTimestamp, {
        ...options,
        cfg: opened.cfg,
        startMs: opened.startMs,
      });
    },
  };
};
