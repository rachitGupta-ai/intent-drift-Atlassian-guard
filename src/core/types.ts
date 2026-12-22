/**
 * Shared types and data models for Intent Drift Guard.
 *
 * This module is the vocabulary the rest of the app speaks. It holds no behaviour beyond a few
 * total, pure helpers over the enums it defines (verdict ordering, the EXCLUDED marker), so it
 * imports nothing: not `@forge/*`, not adapters, not a clock (Req 8.5, 8.7).
 *
 * Conventions used throughout:
 *
 * - Finite string unions are declared as a `as const` tuple plus a derived union type. The tuple
 *   is the single source of truth for validation, UI rendering, and test generators, and the
 *   derived type is identical to writing the union by hand.
 * - Tuples whose order carries meaning say so: `COMPONENT_KEYS` fixes the iteration order the
 *   scorer must use (Req 8.7) and `VERDICT_ACTIONS` is ordered ALLOW < ASK < BLOCK (Req 10.9).
 * - Instants are ISO-8601 strings supplied by the caller. Nothing here reads the wall clock.
 * - Persisted shapes are JSON-safe. The in-memory `EXCLUDED` symbol becomes the string
 *   `'EXCLUDED'` once it is written to a `Verdict` (see `RecordedComponentScore`).
 */

/* -------------------------------------------------------------------------- */
/* Identity                                                                   */
/* -------------------------------------------------------------------------- */

/** An Atlassian account id. */
export type AccountId = string;

/**
 * How a request reached the app. Only `HUMAN_UI` is a human interaction: contract
 * create/amend/delete (Req 2.5) and approvals (Req 12.4) are reserved for it.
 */
export const ACTOR_ORIGINS = ['HUMAN_UI', 'ROVO_AGENT', 'ACTION', 'MCP'] as const;
export type ActorOrigin = (typeof ACTOR_ORIGINS)[number];

/** The authenticated caller. Every Jira, Confluence, and TWG read runs as this user (Req 1.2). */
export interface Actor {
  accountId: AccountId;
  origin: ActorOrigin;
}

/** Which app environment the installation runs in; `STUB` coverage is rejected in production. */
export const ENVIRONMENTS = ['development', 'staging', 'production'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

/* -------------------------------------------------------------------------- */
/* Reason codes and enums                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Every reason the app can attach to a Verdict or an outcome. Reason codes are additive: a
 * single Verdict commonly carries a decision reason plus context markers such as
 * `PARTIAL_CONTEXT` (Req 3.5) or `COVERAGE_DETERMINISTIC_FALLBACK`.
 */
export const REASON_CODES = [
  'INSUFFICIENT_INTENT',
  'PARTIAL_CONTEXT',
  'NO_LINKED_INTENT',
  'AGENT_CONTRACT_MUTATION_REJECTED',
  'LLM_INVALID_RESPONSE',
  'LLM_TIMEOUT',
  'LLM_DISABLED',
  'BLAST_RADIUS_UNAVAILABLE',
  'PROTECTED_AREA',
  'CALIBRATION_CLAMP',
  'AGENT_CONTAINMENT',
  'DECISION_TIMEOUT',
  'ENGINE_ERROR',
  'SCORE_UNAVAILABLE',
  'SELF_APPROVAL_REJECTED',
  'AGENT_APPROVAL_REJECTED',
  'POLICY_DENY',
  'POLICY_REQUIRE_APPROVAL',
  'PREFLIGHT',
  /** Monthly Forge LLM spend cap reached (LlmSpendGuard). */
  'LLM_BUDGET_EXHAUSTED',
  /** Per-installation daily call cap reached (LlmSpendGuard). */
  'LLM_DAILY_CAP',
  /** Coverage score produced by DETERMINISTIC after FORGE_LLM failed. */
  'COVERAGE_DETERMINISTIC_FALLBACK',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

/** Which backend assessed Acceptance_Criteria coverage (Req 6.1, 20.4). */
export const COVERAGE_PROVIDER_KINDS = ['FORGE_LLM', 'DETERMINISTIC', 'STUB'] as const;
export type CoverageProviderKind = (typeof COVERAGE_PROVIDER_KINDS)[number];

/** Who authored a Change_Set (Req 4.3). */
export const AUTHORSHIP_TYPES = ['HUMAN', 'AGENT', 'MIXED'] as const;
export type AuthorshipType = (typeof AUTHORSHIP_TYPES)[number];

/** Per-criterion coverage judgement; weighted 0 / 0.5 / 1 into the component score (Req 6.2). */
export const ASSESSMENTS = ['ADDRESSED', 'PARTIAL', 'NOT_ADDRESSED'] as const;
export type Assessment = (typeof ASSESSMENTS)[number];

/**
 * Retrieval outcome for one Context_Completeness category (Req 3.1). `EMPTY` means the source
 * genuinely holds nothing; `POSSIBLY_OMITTED` means the app could not tell, so silence must not
 * be read as absence (Req 3.2, 3.3).
 */
export const COMPLETENESS_STATES = ['RETRIEVED', 'EMPTY', 'POSSIBLY_OMITTED'] as const;
export type CompletenessState = (typeof COMPLETENESS_STATES)[number];

/**
 * Why a category is `POSSIBLY_OMITTED`. `TRANSIENT_ERROR` covers a TWG rate-limit or transient
 * failure that survived the TwgClient's bounded retries — such a category is never `EMPTY`.
 */
export const OMISSION_REASONS = ['MISSING_SCOPE', 'NO_PERMISSION', 'TRANSIENT_ERROR'] as const;
export type OmissionReason = (typeof OMISSION_REASONS)[number] | null;

/** The seven source categories the Context_Completeness report must cover (Req 3.1). */
export const COMPLETENESS_CATEGORIES = [
  'WORK_ITEM',
  'PARENT_EPIC',
  'CONFLUENCE_PAGES',
  'LINKED_WORK_ITEMS',
  'GOALS',
  'TEAM_OWNERSHIP',
  'DEPENDENCIES',
] as const;
export type CompletenessCategory = (typeof COMPLETENESS_CATEGORIES)[number];

/** Which surface produced a Verdict; selects the time budget that applied (Req 11.1). */
export const SURFACES = ['PANEL', 'ACTION', 'MCP', 'ASYNC'] as const;
export type Surface = (typeof SURFACES)[number];

/* -------------------------------------------------------------------------- */
/* Verdict actions and their ordering                                         */
/* -------------------------------------------------------------------------- */

/** Ordered least to most restrictive: ALLOW < ASK < BLOCK. */
export const VERDICT_ACTIONS = ['ALLOW', 'ASK', 'BLOCK'] as const;
export type VerdictAction = (typeof VERDICT_ACTIONS)[number];

const ACTION_RANK: Record<VerdictAction, number> = { ALLOW: 0, ASK: 1, BLOCK: 2 };

/** Position of `action` in the ALLOW < ASK < BLOCK order: 0, 1, or 2. */
export const actionRank = (action: VerdictAction): number => ACTION_RANK[action];

/**
 * The most restrictive of the given actions. This is the "floor" operator the decision chain
 * applies after the threshold map, so that no post-threshold rule can loosen a verdict
 * (Req 10.9). At least one action is required: there is no neutral element that could silently
 * stand in for a missing input.
 */
export const maxAction = (first: VerdictAction, ...rest: VerdictAction[]): VerdictAction =>
  rest.reduce((worst, next) => (ACTION_RANK[next] > ACTION_RANK[worst] ? next : worst), first);

/** True when `candidate` is the same as, or more restrictive than, `baseline` (Req 10.9). */
export const isAtLeastAsRestrictive = (
  candidate: VerdictAction,
  baseline: VerdictAction,
): boolean => ACTION_RANK[candidate] >= ACTION_RANK[baseline];

/* -------------------------------------------------------------------------- */
/* Component scores                                                           */
/* -------------------------------------------------------------------------- */

/** Scoring components, in the fixed order the composite scorer iterates (Req 8.7). */
export const COMPONENT_KEYS = ['scope', 'criteria', 'blast'] as const;
export type ComponentKey = (typeof COMPONENT_KEYS)[number];

/**
 * Marker for a component that contributed nothing to the Drift_Score: no data, a failed
 * provider, or ablation through `disabledComponents` (Req 8.2, 8.8). Its weight is dropped and
 * the remaining weights are renormalized (Req 8.1).
 *
 * A symbol cannot be confused with a score, a reason string, or a JSON value. Persisted shapes
 * therefore use the string `'EXCLUDED'` instead (see `RecordedComponentScore`).
 */
export const EXCLUDED = Symbol('EXCLUDED');

/** A Component_Score: a value in [0, 1] or the EXCLUDED marker. */
export type ComponentValue = number | typeof EXCLUDED;

/** Narrows a `ComponentValue` to the EXCLUDED marker (and, in the `else` branch, to `number`). */
export const isExcluded = (value: ComponentValue): value is typeof EXCLUDED => value === EXCLUDED;

/** What one scoring component returns. `reason` is set whenever `value` is EXCLUDED. */
export interface ComponentResult {
  value: ComponentValue;
  /** Set when EXCLUDED, e.g. `BLAST_RADIUS_UNAVAILABLE`, `LLM_TIMEOUT`. */
  reason?: ReasonCode;
  /** Component-specific evidence, e.g. out-of-scope paths, impacted teams. */
  detail?: unknown;
}

/** A Drift_Score, or UNAVAILABLE when every component was excluded (Req 8.2). */
export type DriftScoreValue = number | 'UNAVAILABLE';

/** The JSON-safe form of a `ComponentResult` stored on a Verdict for replay (Req 18.2, 18.5). */
export interface RecordedComponentScore {
  value: number | 'EXCLUDED';
  reason?: ReasonCode;
}

/* -------------------------------------------------------------------------- */
/* Intent_Contract                                                            */
/* -------------------------------------------------------------------------- */

/** `INSUFFICIENT_INTENT` when description, criteria, and linked sources are all absent (Req 1.7). */
export const CONTRACT_STATUSES = ['OK', 'INSUFFICIENT_INTENT'] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];

/** Source categories that can contribute to a contract (Req 1.1, 1.3, 1.6). */
export const INTENT_SOURCE_CATEGORIES = [
  'WORK_ITEM',
  'PARENT_EPIC',
  'CONFLUENCE_PAGE',
  'GOAL',
  'LINKED_WORK_ITEM',
  'PRIOR_DECISION',
] as const;
export type IntentSourceCategory = (typeof INTENT_SOURCE_CATEGORIES)[number];

/** One item contributing to an Intent_Contract, identified by ARI or URL (Req 1.3). */
export interface IntentSource {
  /** ARI or URL. */
  ref: string;
  category: IntentSourceCategory;
  title: string;
  /** ISO instant at which the source was read. */
  retrievedAt: string;
}

/** One discrete, testable statement of required behaviour, linked to its source (Req 1.4). */
export interface AcceptanceCriterion {
  id: string;
  text: string;
  /** `ref` of the `IntentSource` this criterion was extracted from. */
  sourceRef: string;
}

/** What a contract authorizes a change to touch (Req 1.5). */
export const DECLARED_AREA_KINDS = ['PATH_GLOB', 'COMPONENT', 'SERVICE'] as const;
export type DeclaredAreaKind = (typeof DECLARED_AREA_KINDS)[number];

export interface DeclaredArea {
  kind: DeclaredAreaKind;
  value: string;
  /** `ref` of the `IntentSource` this area was derived from. */
  sourceRef: string;
}

/** Retrieval outcome for one category; `reason` is non-null only for `POSSIBLY_OMITTED`. */
export interface CompletenessEntry {
  state: CompletenessState;
  reason: OmissionReason;
}

/** The per-category retrieval report (Req 3.1). */
export interface ContextCompleteness {
  categories: Record<CompletenessCategory, CompletenessEntry>;
  /** True iff any category is `POSSIBLY_OMITTED`; the Partial_Context state (Req 3.4, 3.5). */
  partial: boolean;
}

/** A dependency of the Work_Item resolved through the Teamwork Graph. */
export interface IntentDependency {
  workItemAri?: string;
  serviceAri?: string;
}

/** A goal the Work_Item contributes to. */
export interface IntentGoal {
  ari: string;
  title: string;
}

/**
 * A versioned, immutable record of what a Work_Item authorizes (Req 1, 2). Versions are
 * append-only per work item; `contentHash` is taken over the canonicalized content, so an
 * assembly that produces the same content reuses the existing version (Req 2.1, 2.3).
 */
export interface IntentContract {
  workItemKey: string;
  /** Monotonic per work item (Req 2.1). */
  version: number;
  /** sha256 over the canonicalized content (Req 2.1). */
  contentHash: string;
  status: ContractStatus;
  intentSources: IntentSource[];
  acceptanceCriteria: AcceptanceCriterion[];
  declaredAreas: DeclaredArea[];
  owningTeamAri?: string;
  dependencies: IntentDependency[];
  goals: IntentGoal[];
  /** Prior Decision_Records for this work item and its parent epic (Req 1.6). */
  priorDecisionRecordIds: string[];
  contextCompleteness: ContextCompleteness;
  /** Set when a human amended the contract (Req 2.4). */
  amendedBy?: AccountId;
  /** ISO instant of assembly. */
  assembledAt: string;
}

/* -------------------------------------------------------------------------- */
/* Change_Set                                                                 */
/* -------------------------------------------------------------------------- */

/** Where a Change_Set came from (Req 4.1, 4.2). */
export const CHANGE_SET_SOURCES = ['PULL_REQUEST', 'PREFLIGHT'] as const;
export type ChangeSetSource = (typeof CHANGE_SET_SOURCES)[number];

/**
 * Which path delivered the pull-request metadata. `DEV_INFO` and `PANEL` are the Option A
 * paths; `COMPANION_APP` is reserved for the future Option B webtrigger.
 */
export const PR_ORIGINS = ['DEV_INFO', 'PANEL', 'COMPANION_APP'] as const;
export type PrOrigin = (typeof PR_ORIGINS)[number];

/** A pull request reference from Jira development information or a TWG PR object (Req 4.1). */
export interface PullRequestRef {
  provider: 'bitbucket' | 'github' | 'other';
  repository: string;
  id: string;
  url: string;
  ari?: string;
}

/** A deterministic risk signal on an agent-authored Change_Set (Req 8.3). */
export const AGENT_RISK_MARKERS = [
  'CICD_CONFIG',
  'DEPENDENCY_MANIFEST',
  'AUTH_CODE',
  'SECRETS_LIKE_FILE',
  'TEST_DELETION',
] as const;
export type AgentRiskMarker = (typeof AGENT_RISK_MARKERS)[number];

/**
 * A normalized description of a code change. Normalizing an already-normalized Change_Set is
 * idempotent (Req 4.6). Only the diff *summary* is carried and persisted — never raw diff
 * content (Req 22.3).
 */
export interface ChangeSet {
  changeSetHash: string;
  /** Absent when the change references no work item, which short-circuits to NO_LINKED_INTENT (Req 4.5). */
  workItemKey?: string;
  changedPaths: string[];
  /** Summary only; the raw diff is never stored (Req 22.3). */
  diffSummary: string;
  commitMessages: string[];
  authorAccountId?: AccountId;
  authorshipType: AuthorshipType;
  /** `UNRESOLVED` for an AGENT/MIXED set with no accountable human (Req 4.4); `null` for HUMAN. */
  agentOperator: AccountId | 'UNRESOLVED' | null;
  prRef?: PullRequestRef;
  source: ChangeSetSource;
  prOrigin?: PrOrigin;
}

/* -------------------------------------------------------------------------- */
/* Verdict                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The outcome of one scoring run, with everything needed to explain it (Req 14) and to replay
 * it without calling any provider (Req 18.2, 18.5).
 */
export interface Verdict {
  id: string;
  action: VerdictAction;
  driftScore: DriftScoreValue;
  componentScores: Record<ComponentKey, RecordedComponentScore>;
  /** Ids of every Policy_Rule that matched, in stable order (Req 10.3, 10.8). */
  matchedRules: string[];
  reasonCodes: ReasonCode[];
  /** The chain step that produced `action`, e.g. `THRESHOLD`, `PROTECTED_AREA`. */
  decidingRule: string;
  contractVersion: number;
  contractHash: string;
  changeSetHash: string;
  /** Drift_Configuration version in force (Req 9.5). */
  configVersion: number;
  authorshipType: AuthorshipType;
  /** True for Preflight_Requests (Req 17.4). */
  preflight: boolean;
  /** Which provider produced the criteria score, or `'EXCLUDED'` when none did. */
  coverageProvider: CoverageProviderKind | 'EXCLUDED';
  /** e.g. `claude-haiku-5-5`; absent for DETERMINISTIC, STUB, and EXCLUDED. */
  coverageModel?: string;
  /** True when `max(withFallback, withExcluded)` chose the coverage-excluded composite. */
  coverageFallbackFloorApplied?: boolean;
  /** Which surface ran the request, and therefore which budget applied. */
  surface: Surface;
  createdAt: string;
}

/* -------------------------------------------------------------------------- */
/* Configuration and policy                                                   */
/* -------------------------------------------------------------------------- */

/** Saturation constants for the blast-radius score (Req 7.2). */
export interface BlastSaturation {
  teamK: number;
  depK: number;
}

/** Forge LLM credit rates per million tokens, used when live pricing is unavailable. */
export interface ModelRate {
  inCreditsPer1M: number;
  outCreditsPer1M: number;
}

/** What the Transition_Gate does for a work item that has no Verdict (Req 24.6). */
export const GATE_UNSCORED_POLICIES = ['PASS', 'FAIL'] as const;
export type GateUnscoredPolicy = (typeof GATE_UNSCORED_POLICIES)[number];

/**
 * The versioned per-site configuration (Req 9). Every field is validated before a new version
 * is stored; see `src/core/config.ts` for the rules and defaults.
 */
export interface DriftConfiguration {
  /** Monotonic; recorded on every Verdict (Req 9.4, 9.5). */
  version: number;
  /** Non-negative, at least one positive (Req 9.2). */
  weights: Record<ComponentKey, number>;
  /** Default 0.4 (Req 9.6). */
  askThreshold: number;
  /** Default 0.75; `0 <= ask < block <= 1` (Req 9.2, 9.6). */
  blockThreshold: number;
  /** Verdicts a project needs before BLOCK stops being clamped to ASK; default 20 (Req 10.6). */
  calibrationMinimum: number;
  /** Default 20000; the upper bound for every surface budget (Req 11.1). */
  decisionBudgetMs: number;
  /** Default 20000; must stay under the 25 s resolver limit. */
  panelBudgetMs: number;
  /** Default 12000; the Rovo action and MCP tool path. */
  actionBudgetMs: number;
  /** Fraction of the surface budget allotted to Criteria_Coverage; default 0.6. */
  coverageShare: number;
  /** Per-marker uplift applied to AGENT/MIXED sets; only ever raises the score (Req 8.3, 8.4). */
  authorshipUpliftPerMarker: number;
  /** Impacted-team count at which the blast-radius ASK floor applies (Req 10.4). */
  blastRadiusTeamFloor: number;
  blastRadiusSaturation: BlastSaturation;
  /** Approval_Request lifetime; expiry keeps the original Verdict (Req 12.8). */
  approvalExpiryMs: number;
  /** Master switch for the Forge LLM coverage provider (Req 6.5). */
  llmEnabled: boolean;
  /** Default `FORGE_LLM`; `STUB` is rejected when the environment is production. */
  coverageProvider: CoverageProviderKind;
  /** Default `claude-haiku-5-5`. */
  forgeLlmDefaultModel: string;
  /** Default `claude-sonnet-5`. */
  forgeLlmEscalationModel: string;
  /** Escalate above this criteria count; default 8. */
  escalationCriteriaCount: number;
  /** Escalate above this estimated criteria-token total; default 1500. */
  escalationCriteriaTokens: number;
  /** Fall back to DETERMINISTIC when FORGE_LLM fails; default true. */
  deterministicFallbackEnabled: boolean;
  /** Overlap ratio at or above which a criterion counts as ADDRESSED; default 0.5. */
  detAddressedThreshold: number;
  /** Overlap ratio at or above which a criterion counts as PARTIAL; default 0.2. */
  detPartialThreshold: number;
  /** Default 15, per app environment. */
  llmMonthlyBudgetUsd: number;
  /** Default 200; 0 disables FORGE_LLM calls. */
  llmDailyCallCapPerInstall: number;
  /** Default 4000. */
  llmMaxInputTokens: number;
  /** Default 600. */
  llmMaxOutputTokens: number;
  /** Fallback rates keyed by model id, used when `@forge/llm` pricing is unavailable. */
  llmStaticRates: Record<string, ModelRate>;
  /** Default 86400000. */
  llmRateCacheTtlMs: number;
  /** Reservations older than this are expired by the next reserve on the bucket; default 120000. */
  llmReservationTtlMs: number;
  /** Components treated as EXCLUDED for ablation (Req 8.8). */
  disabledComponents: ComponentKey[];
  /** Author accounts that mark a Change_Set as agent-authored (Req 4.3). */
  registeredAgentAccountIds: AccountId[];
  /**
   * Transition_Gate outcome when the work item has no Verdict; default `'FAIL'` (Req 24.6).
   * Must be exactly `'PASS'` or `'FAIL'` (Req 24.15).
   */
  gateUnscoredPolicy: GateUnscoredPolicy;
  /**
   * Fail a gate decision whose Verdict predates the latest Intent_Contract version; default
   * `true` (Req 24.7). Must be a boolean (Req 24.15).
   */
  gateStaleVerdictCheck: boolean;
  /** The admin who stored this version (Req 9.4). */
  editedBy: AccountId;
}

/** An admin-authored rule's effect (Req 10.3, 10.8). */
export const POLICY_RULE_ACTIONS = ['DENY', 'REQUIRE_APPROVAL', 'ALLOW'] as const;
export type PolicyRuleAction = (typeof POLICY_RULE_ACTIONS)[number];

/** Optional narrowing of a Policy_Rule to a project or an Authorship_Type. */
export interface PolicyScope {
  projectKey?: string;
  authorshipType?: AuthorshipType;
}

export interface PolicyRule {
  id: string;
  /** Pattern over file paths or change attributes. */
  pattern: string;
  scope?: PolicyScope;
  action: PolicyRuleAction;
}

/**
 * Admin-defined protected path globs. The app's own policy files and Intent_Contracts are
 * protected implicitly, whatever this holds (Req 10.2).
 */
export interface ProtectedArea {
  globs: string[];
}

/* -------------------------------------------------------------------------- */
/* Approval                                                                   */
/* -------------------------------------------------------------------------- */

export const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** A pending request to override an ASK or BLOCK Verdict (Req 12). */
export interface ApprovalRequest {
  id: string;
  verdictId: string;
  requester: AccountId;
  /** At least 20 characters (Req 12.1). */
  justification: string;
  /** Excludes the change author and the Agent_Operator (Req 12.2). */
  eligibleApprovers: AccountId[];
  status: ApprovalStatus;
  /** Preserved on expiry (Req 12.8). */
  originalAction: VerdictAction;
  /** True when the Verdict came from the protected-area override; needs a project admin (Req 12.6). */
  fromProtectedArea: boolean;
  createdAt: string;
  expiresAt: string;
}

/* -------------------------------------------------------------------------- */
/* Audit trail                                                                */
/* -------------------------------------------------------------------------- */

export const DECISION_RECORD_KINDS = [
  'VERDICT',
  'APPROVAL_OUTCOME',
  'AGENT_MUTATION_REJECTED',
  'CONFIG_CHANGE',
] as const;
export type DecisionRecordKind = (typeof DECISION_RECORD_KINDS)[number];

/** Progress of the Jira/Confluence write-back for one record (Req 13.5). */
export const WRITE_BACK_STATES = ['DONE', 'WRITE_BACK_PENDING'] as const;
export type WriteBackState = (typeof WRITE_BACK_STATES)[number];

/** The recorded outcome of an Approval_Request (Req 12.7). */
export interface ApprovalOutcomeRecord {
  approver: AccountId;
  outcome: 'APPROVED' | 'REJECTED';
  at: string;
}

/**
 * The append-only audit entry for a Verdict, an approval outcome, a rejected agent mutation, or
 * a configuration change (Req 18.1, 18.3). A `VERDICT` record carries the full `Verdict`, which
 * is what makes replay possible without re-calling any provider (Req 18.2, 18.5).
 */
export interface DecisionRecord {
  id: string;
  kind: DecisionRecordKind;
  workItemKey?: string;
  verdict?: Verdict;
  approval?: ApprovalOutcomeRecord;
  /** True for Preflight_Requests (Req 17.4). */
  preflight?: boolean;
  /** PREFLIGHT records this PR verdict follows on from (Req 17.5). */
  linkedPreflightIds?: string[];
  writeBackState: WriteBackState;
  actor: AccountId;
  createdAt: string;
}

/* -------------------------------------------------------------------------- */
/* LLM spend accounting                                                       */
/* -------------------------------------------------------------------------- */

/** An outstanding worst-case reservation, expired after `llmReservationTtlMs`. */
export interface SpendReservation {
  id: string;
  usd: number;
  /** ISO instant the reservation was taken, from the request, never the wall clock. */
  at: string;
}

/**
 * One spend or call bucket: a Forge SQL row (primary) or a KVS shard set (fallback). Bucket keys
 * are `spend:{env}:{YYYY-MM}` and `calls:{installationId}:{YYYY-MM-DD}`, derived from the UTC
 * month/day of the caller-supplied event timestamp.
 */
export interface SpendBucket {
  bucket: string;
  /** Reconciled actual cost. */
  spentUsd: number;
  /** Outstanding worst-case reservations. */
  reservedUsd: number;
  /** Call count, for daily-cap buckets. */
  calls: number;
  reservations: SpendReservation[];
}

/** What the admin page and dashboard show for LLM spend. */
export interface SpendSummary {
  monthToDateUsd: number;
  reservedUsd: number;
  budgetUsd: number;
  callsTodayByInstall: Record<string, number>;
  /** `LIVE` when `@forge/llm` pricing was readable, `STATIC` when `llmStaticRates` was used. */
  rateSource: 'LIVE' | 'STATIC';
}
