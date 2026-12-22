/**
 * The shape `src/surfaces/admin/resolver.ts` returns, as the admin page consumes it
 * (Req 9.1–9.4, 9.6).
 *
 * Mirrored rather than imported, for the same reason the dashboard mirrors its resolver: the UI
 * is bundled separately from the backend, and importing the resolver module would pull the
 * configuration repository, the audit store, and `@forge/*` into the browser bundle.
 *
 * The mirror is not maintained by eye. `test/adminUi.test.ts` assigns a resolver-typed
 * `AdminConfigurationView`, `ConfigurationUpdateView`, `SpendUsageView`, and `AdminRefused` to
 * the types below, so a backend field that changed type or disappeared fails `npm run build`
 * instead of rendering as `undefined` on a page that edits enforcement thresholds.
 *
 * ## The actor is not a client input
 *
 * Every mutating entry point takes an `Actor`, and this page never sends one. An account id
 * arriving from the browser is an identity *claim*, and this is the surface where accepting one
 * would let a non-admin lower a BLOCK threshold. The resolver wiring attaches the authenticated
 * caller with `origin: 'HUMAN_UI'`; the page supplies only the payload and the reference work
 * item whose administration authority is to be checked.
 */

/* -------------------------------------------------------------------------- */
/* Core enums and value objects                                               */
/* -------------------------------------------------------------------------- */

export type AccountId = string;

export type ComponentKey = 'scope' | 'criteria' | 'blast';

/** Fixed order, matching `COMPONENT_KEYS` in `src/core/types.ts`. */
export const COMPONENT_KEYS: readonly ComponentKey[] = ['scope', 'criteria', 'blast'];

export type CoverageProviderKind = 'FORGE_LLM' | 'DETERMINISTIC' | 'STUB';

export const COVERAGE_PROVIDER_KINDS: readonly CoverageProviderKind[] = [
  'FORGE_LLM',
  'DETERMINISTIC',
  'STUB',
];

/** What the Transition_Gate does for a work item with no Verdict (Req 24.6). */
export type GateUnscoredPolicy = 'PASS' | 'FAIL';

export const GATE_UNSCORED_POLICIES: readonly GateUnscoredPolicy[] = ['PASS', 'FAIL'];

export type Environment = 'development' | 'staging' | 'production';

export type AuthorshipType = 'HUMAN' | 'AGENT' | 'MIXED';

export const AUTHORSHIP_TYPES: readonly AuthorshipType[] = ['HUMAN', 'AGENT', 'MIXED'];

export type PolicyRuleAction = 'DENY' | 'REQUIRE_APPROVAL' | 'ALLOW';

export const POLICY_RULE_ACTIONS: readonly PolicyRuleAction[] = [
  'DENY',
  'REQUIRE_APPROVAL',
  'ALLOW',
];

/** Forge LLM credit rates per million tokens, used when live pricing is unavailable. */
export interface ModelRate {
  readonly inCreditsPer1M: number;
  readonly outCreditsPer1M: number;
}

export interface BlastSaturation {
  readonly teamK: number;
  readonly depK: number;
}

/** One versioned configuration. Every field here is read on the path that produces a Verdict. */
export interface DriftConfiguration {
  readonly version: number;
  readonly weights: Readonly<Record<ComponentKey, number>>;
  readonly askThreshold: number;
  readonly blockThreshold: number;
  readonly calibrationMinimum: number;
  readonly decisionBudgetMs: number;
  readonly panelBudgetMs: number;
  readonly actionBudgetMs: number;
  readonly coverageShare: number;
  readonly authorshipUpliftPerMarker: number;
  readonly blastRadiusTeamFloor: number;
  readonly blastRadiusSaturation: BlastSaturation;
  readonly approvalExpiryMs: number;
  readonly llmEnabled: boolean;
  readonly coverageProvider: CoverageProviderKind;
  readonly forgeLlmDefaultModel: string;
  readonly forgeLlmEscalationModel: string;
  readonly escalationCriteriaCount: number;
  readonly escalationCriteriaTokens: number;
  readonly deterministicFallbackEnabled: boolean;
  readonly detAddressedThreshold: number;
  readonly detPartialThreshold: number;
  readonly llmMonthlyBudgetUsd: number;
  readonly llmDailyCallCapPerInstall: number;
  readonly llmMaxInputTokens: number;
  readonly llmMaxOutputTokens: number;
  readonly llmStaticRates: Readonly<Record<string, ModelRate>>;
  readonly llmRateCacheTtlMs: number;
  readonly llmReservationTtlMs: number;
  readonly disabledComponents: readonly ComponentKey[];
  readonly registeredAgentAccountIds: readonly AccountId[];
  readonly gateUnscoredPolicy: GateUnscoredPolicy;
  readonly gateStaleVerdictCheck: boolean;
  readonly editedBy: AccountId;
}

/**
 * What an admin submits. `version` and `editedBy` are assigned by the backend and any value sent
 * for them is ignored (Req 9.4), so the form never offers them.
 */
export type SubmittedConfiguration = Omit<DriftConfiguration, 'version' | 'editedBy'> &
  Partial<Pick<DriftConfiguration, 'version' | 'editedBy'>>;

export interface PolicyScope {
  readonly projectKey?: string;
  readonly authorshipType?: AuthorshipType;
}

export interface PolicyRule {
  readonly id: string;
  readonly pattern: string;
  readonly scope?: PolicyScope;
  readonly action: PolicyRuleAction;
}

export interface ProtectedArea {
  readonly globs: readonly string[];
}

/* -------------------------------------------------------------------------- */
/* Validation and rejection reporting                                         */
/* -------------------------------------------------------------------------- */

/**
 * One rejected field. `field` is the `DriftConfiguration` / `PolicyRule` property name, which is
 * what lets the form place the message on the input that caused it (Req 9.3).
 */
export interface ConfigValidationError {
  readonly field: string;
  readonly message: string;
}

/** A stored configuration version that exists and is *not* being used, because it no longer validates. */
export interface RejectedConfiguration {
  readonly version: number;
  readonly errors: readonly ConfigValidationError[];
}

/** A stored Policy_Rule that would not parse. Reported so a DENY cannot vanish silently. */
export interface RejectedPolicyRule {
  readonly id: string | null;
  readonly errors: readonly ConfigValidationError[];
}

export type AdminWarningArea = 'CONFIGURATION' | 'POLICY_RULES' | 'PROTECTED_AREAS' | 'SPEND';

/** Something the page must show that is not an error in the request. */
export interface AdminWarning {
  readonly area: AdminWarningArea;
  readonly message: string;
  readonly detail?: string;
}

/* -------------------------------------------------------------------------- */
/* Views                                                                      */
/* -------------------------------------------------------------------------- */

/** Everything the page renders in one read (Req 9.1). */
export interface AdminConfigurationView {
  readonly environment: Environment;
  readonly configuration: DriftConfiguration;
  /** False when `configuration` is the install-time default rather than a stored version. */
  readonly stored: boolean;
  /** True when this read seeded the install-time default as version 1 (Req 9.6). */
  readonly initialized: boolean;
  readonly rejectedVersions: readonly RejectedConfiguration[];
  readonly policyRules: readonly PolicyRule[];
  readonly rejectedPolicyRules: readonly RejectedPolicyRule[];
  readonly protectedAreas: ProtectedArea;
  /** False when the Protected_Areas document was unreadable — *not* the same as "none". */
  readonly protectedAreasReadable: boolean;
  readonly registeredAgents: readonly AccountId[];
  readonly warnings: readonly AdminWarning[];
}

/** What a configuration write did (Req 9.3, 9.4). */
export interface ConfigurationUpdateView {
  readonly configuration: DriftConfiguration;
  readonly version: number;
  readonly editedBy: AccountId;
  /** False when an identical version was already stored; the version in force is the same either way. */
  readonly stored: boolean;
  /** True when the `CONFIG_CHANGE` Decision_Record was appended (Req 18.1). */
  readonly recorded: boolean;
}

export interface PolicyRuleWriteView {
  readonly rule: PolicyRule;
}

export interface SpendSummary {
  readonly monthToDateUsd: number;
  readonly reservedUsd: number;
  readonly budgetUsd: number;
  readonly callsTodayByInstall: Readonly<Record<string, number>>;
  readonly rateSource: 'LIVE' | 'STATIC';
}

export type SpendCounterStoreKind = 'SQL' | 'KVS_SHARDED';

/** The spend panel (Req 9.1). */
export interface SpendUsageView {
  readonly environment: Environment;
  readonly month: string;
  readonly day: string | null;
  readonly summary: SpendSummary;
  readonly reservedUsd: number;
  readonly rateSource: SpendSummary['rateSource'];
  readonly monthlyBudgetUsd: number;
  readonly dailyCallCap: number;
  readonly counterStore: SpendCounterStoreKind;
  readonly shards: number;
  readonly maxReservationUsd: number | null;
  /** `0` for `SQL`, which cannot overshoot; `shards × maxReservationUsd` for the KVS fallback. */
  readonly overshootBoundUsd: number;
  readonly warnings: readonly AdminWarning[];
}

export interface UsageExportView {
  readonly generatedAt: string;
  readonly json: string;
}

/* -------------------------------------------------------------------------- */
/* Result envelope                                                            */
/* -------------------------------------------------------------------------- */

export type AdminRefusalReason =
  | 'NOT_AUTHORIZED'
  | 'AUTHORITY_UNRESOLVED'
  | 'ORIGIN_NOT_PERMITTED'
  | 'UNIDENTIFIED_ACTOR'
  | 'INVALID_REQUEST'
  | 'VALIDATION_FAILED'
  | 'STORAGE_ERROR'
  | 'SPEND_UNAVAILABLE';

/** A refused request. Nothing was written. */
export interface AdminRefused {
  readonly ok: false;
  readonly reason: AdminRefusalReason;
  readonly message: string;
  /** Per-field errors for the form; empty unless `reason` is `VALIDATION_FAILED`. */
  readonly errors: readonly ConfigValidationError[];
  /** The configuration still in force, when the refusal concerned a configuration write (Req 9.3). */
  readonly inForce?: DriftConfiguration;
  /** A fault or failure category. Never a message, key, or URL. */
  readonly detail?: string;
}

export type AdminResult<T> = { readonly ok: true; readonly data: T } | AdminRefused;

/* -------------------------------------------------------------------------- */
/* Requests                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * What every mutating request carries from this page.
 *
 * `authorityWorkItemKey` is a work item in the project whose administration authority is being
 * probed: the only authority answer the app can obtain as the requesting user comes from
 * `mypermissions?issueKey=...`. A request without one is refused as `AUTHORITY_UNRESOLVED`
 * rather than admitted on the strength of the page having rendered, so the page asks the admin
 * for one instead of guessing.
 */
export interface AdminWriteRequest {
  readonly authorityWorkItemKey: string;
}

export interface ConfigurationUpdateRequest extends AdminWriteRequest {
  readonly configuration: SubmittedConfiguration;
}

export interface RegisteredAgentsWriteRequest extends AdminWriteRequest {
  readonly accountIds: readonly AccountId[];
}

export interface PolicyRuleWriteRequest extends AdminWriteRequest {
  readonly rule: PolicyRule;
}

export interface PolicyRuleDeleteRequest extends AdminWriteRequest {
  readonly id: string;
}

export interface ProtectedAreaWriteRequest extends AdminWriteRequest {
  readonly globs: readonly string[];
}

export interface SpendUsageRequest {
  readonly month?: string;
  readonly day?: string;
}

/** The resolver definition keys this page invokes (manifest: `admin-resolver`). */
export const ADMIN_INVOKE_KEYS = {
  getConfiguration: 'getConfiguration',
  updateConfiguration: 'updateConfiguration',
  setRegisteredAgents: 'setRegisteredAgents',
  putPolicyRule: 'putPolicyRule',
  deletePolicyRule: 'deletePolicyRule',
  setProtectedAreas: 'setProtectedAreas',
  getSpendUsage: 'getSpendUsage',
  exportUsageJson: 'exportUsageJson',
} as const;
