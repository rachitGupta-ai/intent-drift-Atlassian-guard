/**
 * Drift_Configuration defaults, validation, and versioned updates (Req 9.2, 9.3, 9.4, 9.6).
 *
 * Three total, pure functions over structured input:
 *
 * - `defaultConfiguration()` — the install-time configuration (Req 9.6).
 * - `validateConfiguration(cfg, environment)` — every field error in a submitted configuration,
 *   as a flat list the admin page can render next to the field it belongs to (Req 9.3).
 * - `applyConfigUpdate(lastValid, submitted, editor, environment)` — either the next version with
 *   the editing admin recorded (Req 9.4), or the errors plus the unchanged last valid version
 *   (Req 9.3).
 *
 * Plus `validatePolicyRule(rule)`, which applies the same error shape to a Policy_Rule.
 *
 * Validation is *reported*, never thrown and never partially applied: a rejected update leaves the
 * stored configuration exactly as it was, so a broken submission can never take effect (Req 9.3).
 * Values arrive from an admin form and from stored JSON, so this module treats them as untrusted
 * and checks for non-finite numbers even where the type says `number`.
 *
 * Pure and platform-free: no `@forge/*`, no clock, no randomness (Req 8.5, 8.7).
 */

import {
  AUTHORSHIP_TYPES,
  COMPONENT_KEYS,
  COVERAGE_PROVIDER_KINDS,
  GATE_UNSCORED_POLICIES,
  POLICY_RULE_ACTIONS,
  type AccountId,
  type ComponentKey,
  type DriftConfiguration,
  type Environment,
  type ModelRate,
  type PolicyRule,
} from './types';

/* -------------------------------------------------------------------------- */
/* Error shape                                                                */
/* -------------------------------------------------------------------------- */

/**
 * One rejected field. `field` is the `DriftConfiguration` / `PolicyRule` property name, so the
 * admin UI can place the message on the input that caused it (Req 9.3).
 */
export interface ConfigValidationError {
  field: string;
  message: string;
}

/** The outcome of `applyConfigUpdate`. `configuration` is always the version now in force. */
export interface ConfigUpdateResult {
  /** True when `configuration` is the newly stored version. */
  accepted: boolean;
  /** The accepted new version, or the unchanged last valid version on rejection (Req 9.3). */
  configuration: DriftConfiguration;
  /** Empty exactly when `accepted` is true. */
  errors: ConfigValidationError[];
}

/**
 * What an admin submits: every editable field. `version` and `editedBy` are assigned by
 * `applyConfigUpdate`, so they are optional here and any submitted value for them is ignored
 * (Req 9.4). A complete `DriftConfiguration` is also accepted.
 */
export type SubmittedConfiguration = Omit<DriftConfiguration, 'version' | 'editedBy'> &
  Partial<Pick<DriftConfiguration, 'version' | 'editedBy'>>;

/* -------------------------------------------------------------------------- */
/* Defaults                                                                   */
/* -------------------------------------------------------------------------- */

/** The upper bound on `panelBudgetMs`: the Forge resolver hard limit (25 s) with a 1 s margin. */
export const PANEL_BUDGET_CEILING_MS = 24_000;

/**
 * Recorded as the editor of the install-time default, where there is no editing admin yet
 * (Req 9.4). Non-blank, so the default configuration passes its own validation.
 */
export const SYSTEM_EDITOR: AccountId = 'system';

/**
 * Forge LLM fallback credit rates per 1M tokens, used when live `@forge/llm` pricing cannot be
 * read. Haiku 5.5 is 5 credits per 1M and Sonnet 5 is 20, which the spend guard turns into
 * dollars at $0.10 per input credit and $0.50 per output credit.
 */
const DEFAULT_STATIC_RATES = (): Record<string, ModelRate> => ({
  'claude-haiku-5-5': { inCreditsPer1M: 5, outCreditsPer1M: 5 },
  'claude-sonnet-5': { inCreditsPer1M: 20, outCreditsPer1M: 20 },
});

/**
 * The configuration an installation starts from (Req 9.6): ASK 0.4, BLOCK 0.75,
 * Calibration_Minimum 20, Decision_Budget 20 s.
 *
 * Weights are equal, so the composite Drift_Score starts as the plain mean of whichever
 * components survive renormalization (Req 8.1) and an admin tunes from a neutral baseline.
 *
 * A fresh object graph is returned on every call — weights, `disabledComponents`, the agent
 * list, and the rate table are never shared between callers.
 *
 * @param editedBy account to record as the editor; defaults to {@link SYSTEM_EDITOR}.
 */
export const defaultConfiguration = (editedBy: AccountId = SYSTEM_EDITOR): DriftConfiguration => ({
  version: 1,
  weights: { scope: 1, criteria: 1, blast: 1 },
  askThreshold: 0.4,
  blockThreshold: 0.75,
  calibrationMinimum: 20,
  decisionBudgetMs: 20_000,
  panelBudgetMs: 20_000,
  actionBudgetMs: 12_000,
  coverageShare: 0.6,
  authorshipUpliftPerMarker: 0.1,
  blastRadiusTeamFloor: 2,
  blastRadiusSaturation: { teamK: 3, depK: 5 },
  approvalExpiryMs: 86_400_000,
  llmEnabled: true,
  coverageProvider: 'FORGE_LLM',
  forgeLlmDefaultModel: 'claude-haiku-5-5',
  forgeLlmEscalationModel: 'claude-sonnet-5',
  escalationCriteriaCount: 8,
  escalationCriteriaTokens: 1500,
  deterministicFallbackEnabled: true,
  detAddressedThreshold: 0.5,
  detPartialThreshold: 0.2,
  llmMonthlyBudgetUsd: 15,
  llmDailyCallCapPerInstall: 200,
  llmMaxInputTokens: 4000,
  llmMaxOutputTokens: 600,
  llmStaticRates: DEFAULT_STATIC_RATES(),
  llmRateCacheTtlMs: 86_400_000,
  llmReservationTtlMs: 120_000,
  disabledComponents: [],
  registeredAgentAccountIds: [],
  gateUnscoredPolicy: 'FAIL',
  gateStaleVerdictCheck: true,
  editedBy,
});

/* -------------------------------------------------------------------------- */
/* Predicates                                                                 */
/* -------------------------------------------------------------------------- */

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const isNonNegative = (value: unknown): boolean => isFiniteNumber(value) && value >= 0;

const isPositive = (value: unknown): boolean => isFiniteNumber(value) && value > 0;

const isNonNegativeInteger = (value: unknown): boolean =>
  isFiniteNumber(value) && Number.isInteger(value) && value >= 0;

const isPositiveInteger = (value: unknown): boolean =>
  isFiniteNumber(value) && Number.isInteger(value) && value > 0;

const isBlank = (value: unknown): boolean => typeof value !== 'string' || value.trim() === '';

/* -------------------------------------------------------------------------- */
/* Configuration validation                                                   */
/* -------------------------------------------------------------------------- */

/** Weights: all non-negative, at least one strictly positive (Req 9.2). */
const validateWeights = (cfg: DriftConfiguration, errors: ConfigValidationError[]): void => {
  const weights = cfg.weights as Partial<Record<ComponentKey, number>> | null | undefined;
  if (weights == null) {
    errors.push({ field: 'weights', message: 'weights must define every scoring component' });
    return;
  }

  const missing = COMPONENT_KEYS.filter((key) => !isFiniteNumber(weights[key]));
  if (missing.length > 0) {
    errors.push({
      field: 'weights',
      message: `weights must be finite numbers for every component; missing or invalid: ${missing.join(', ')}`,
    });
    return;
  }

  const values = COMPONENT_KEYS.map((key) => weights[key] as number);
  if (values.some((weight) => weight < 0)) {
    errors.push({ field: 'weights', message: 'every weight must be non-negative' });
  }
  if (!values.some((weight) => weight > 0)) {
    errors.push({ field: 'weights', message: 'at least one weight must be positive' });
  }
};

/** Thresholds: `0 <= askThreshold < blockThreshold <= 1` (Req 9.2). */
const validateThresholds = (cfg: DriftConfiguration, errors: ConfigValidationError[]): void => {
  if (!isFiniteNumber(cfg.askThreshold) || cfg.askThreshold < 0) {
    errors.push({ field: 'askThreshold', message: 'askThreshold must be a number >= 0' });
  } else if (!isFiniteNumber(cfg.blockThreshold) || cfg.askThreshold >= cfg.blockThreshold) {
    errors.push({
      field: 'askThreshold',
      message: 'askThreshold must be strictly below blockThreshold',
    });
  }

  if (!isFiniteNumber(cfg.blockThreshold) || cfg.blockThreshold > 1) {
    errors.push({ field: 'blockThreshold', message: 'blockThreshold must be a number <= 1' });
  }
};

/**
 * Surface budgets: `0 < actionBudgetMs <= decisionBudgetMs` and
 * `0 < panelBudgetMs <= min(decisionBudgetMs, 24000)`, because the panel runs inside a Forge
 * resolver whose hard limit is 25 s (Req 11.1).
 */
const validateBudgets = (cfg: DriftConfiguration, errors: ConfigValidationError[]): void => {
  if (!isPositive(cfg.decisionBudgetMs)) {
    errors.push({ field: 'decisionBudgetMs', message: 'decisionBudgetMs must be greater than 0' });
  }

  const decisionCeiling = isPositive(cfg.decisionBudgetMs) ? cfg.decisionBudgetMs : 0;

  if (!isPositive(cfg.actionBudgetMs) || cfg.actionBudgetMs > decisionCeiling) {
    errors.push({
      field: 'actionBudgetMs',
      message: 'actionBudgetMs must be greater than 0 and at most decisionBudgetMs',
    });
  }

  const panelCeiling = Math.min(decisionCeiling, PANEL_BUDGET_CEILING_MS);
  if (!isPositive(cfg.panelBudgetMs) || cfg.panelBudgetMs > panelCeiling) {
    errors.push({
      field: 'panelBudgetMs',
      message: `panelBudgetMs must be greater than 0 and at most min(decisionBudgetMs, ${PANEL_BUDGET_CEILING_MS})`,
    });
  }

  if (!(isFiniteNumber(cfg.coverageShare) && cfg.coverageShare > 0 && cfg.coverageShare < 1)) {
    errors.push({
      field: 'coverageShare',
      message: 'coverageShare must be strictly between 0 and 1',
    });
  }

  if (!isPositive(cfg.approvalExpiryMs)) {
    errors.push({ field: 'approvalExpiryMs', message: 'approvalExpiryMs must be greater than 0' });
  }
};

/**
 * Coverage provider, models, escalation, and the deterministic thresholds
 * (`0 <= detPartialThreshold < detAddressedThreshold <= 1`). STUB is a test double: accepting it
 * in production would let a stored configuration bypass real assessment, so it is rejected there.
 */
const validateCoverage = (
  cfg: DriftConfiguration,
  environment: Environment,
  errors: ConfigValidationError[],
): void => {
  if (!COVERAGE_PROVIDER_KINDS.includes(cfg.coverageProvider)) {
    errors.push({
      field: 'coverageProvider',
      message: `coverageProvider must be one of ${COVERAGE_PROVIDER_KINDS.join(', ')}`,
    });
  } else if (cfg.coverageProvider === 'STUB' && environment === 'production') {
    errors.push({
      field: 'coverageProvider',
      message: 'the STUB coverage provider is not permitted in production',
    });
  }

  if (isBlank(cfg.forgeLlmDefaultModel)) {
    errors.push({ field: 'forgeLlmDefaultModel', message: 'forgeLlmDefaultModel must not be empty' });
  }
  if (isBlank(cfg.forgeLlmEscalationModel)) {
    errors.push({
      field: 'forgeLlmEscalationModel',
      message: 'forgeLlmEscalationModel must not be empty',
    });
  }

  if (!isPositiveInteger(cfg.escalationCriteriaCount)) {
    errors.push({
      field: 'escalationCriteriaCount',
      message: 'escalationCriteriaCount must be a positive integer',
    });
  }
  if (!isPositiveInteger(cfg.escalationCriteriaTokens)) {
    errors.push({
      field: 'escalationCriteriaTokens',
      message: 'escalationCriteriaTokens must be a positive integer',
    });
  }

  if (!isNonNegative(cfg.detPartialThreshold)) {
    errors.push({ field: 'detPartialThreshold', message: 'detPartialThreshold must be >= 0' });
  }
  if (
    !(
      isFiniteNumber(cfg.detAddressedThreshold) &&
      cfg.detAddressedThreshold <= 1 &&
      cfg.detAddressedThreshold > cfg.detPartialThreshold
    )
  ) {
    errors.push({
      field: 'detAddressedThreshold',
      message: 'detAddressedThreshold must be strictly above detPartialThreshold and at most 1',
    });
  }
};

/**
 * Spend caps, token limits, and the fallback rate table. A missing rate for a configured model
 * would leave the spend guard without a cost for the call it is about to authorize, so the table
 * must price both models (Req 6.5).
 */
const validateSpend = (cfg: DriftConfiguration, errors: ConfigValidationError[]): void => {
  if (!isNonNegative(cfg.llmMonthlyBudgetUsd)) {
    errors.push({ field: 'llmMonthlyBudgetUsd', message: 'llmMonthlyBudgetUsd must be >= 0' });
  }
  if (!isNonNegativeInteger(cfg.llmDailyCallCapPerInstall)) {
    errors.push({
      field: 'llmDailyCallCapPerInstall',
      message: 'llmDailyCallCapPerInstall must be a non-negative integer (0 disables LLM calls)',
    });
  }
  if (!isPositiveInteger(cfg.llmMaxInputTokens)) {
    errors.push({
      field: 'llmMaxInputTokens',
      message: 'llmMaxInputTokens must be a positive integer',
    });
  }
  if (!isPositiveInteger(cfg.llmMaxOutputTokens)) {
    errors.push({
      field: 'llmMaxOutputTokens',
      message: 'llmMaxOutputTokens must be a positive integer',
    });
  }
  if (!isPositive(cfg.llmRateCacheTtlMs)) {
    errors.push({ field: 'llmRateCacheTtlMs', message: 'llmRateCacheTtlMs must be greater than 0' });
  }
  if (!isPositive(cfg.llmReservationTtlMs)) {
    errors.push({
      field: 'llmReservationTtlMs',
      message: 'llmReservationTtlMs must be greater than 0',
    });
  }

  const rates = cfg.llmStaticRates as Record<string, ModelRate | undefined> | null | undefined;
  if (rates == null || typeof rates !== 'object') {
    errors.push({ field: 'llmStaticRates', message: 'llmStaticRates must be a rate table' });
    return;
  }

  const priced = [cfg.forgeLlmDefaultModel, cfg.forgeLlmEscalationModel].filter(
    (model) => !isBlank(model),
  );
  const unpriced = priced.filter((model) => {
    const rate = rates[model];
    return (
      rate == null ||
      !isNonNegative(rate.inCreditsPer1M) ||
      !isNonNegative(rate.outCreditsPer1M)
    );
  });
  if (unpriced.length > 0) {
    errors.push({
      field: 'llmStaticRates',
      message: `llmStaticRates must hold non-negative credit rates for every configured model; missing: ${unpriced.join(', ')}`,
    });
  }
};

/** Scoring knobs that are not thresholds: calibration, uplift, blast radius, ablation, agents. */
const validateScoringKnobs = (cfg: DriftConfiguration, errors: ConfigValidationError[]): void => {
  if (!isNonNegativeInteger(cfg.calibrationMinimum)) {
    errors.push({
      field: 'calibrationMinimum',
      message: 'calibrationMinimum must be a non-negative integer',
    });
  }
  if (!isNonNegative(cfg.authorshipUpliftPerMarker)) {
    errors.push({
      field: 'authorshipUpliftPerMarker',
      message: 'authorshipUpliftPerMarker must be >= 0 so the adjuster can only raise the score',
    });
  }
  if (!isPositiveInteger(cfg.blastRadiusTeamFloor)) {
    errors.push({
      field: 'blastRadiusTeamFloor',
      message: 'blastRadiusTeamFloor must be a positive integer',
    });
  }

  const saturation = cfg.blastRadiusSaturation;
  if (saturation == null || !isPositive(saturation.teamK) || !isPositive(saturation.depK)) {
    errors.push({
      field: 'blastRadiusSaturation',
      message: 'blastRadiusSaturation.teamK and .depK must both be greater than 0',
    });
  }

  if (!Array.isArray(cfg.disabledComponents)) {
    errors.push({
      field: 'disabledComponents',
      message: 'disabledComponents must be a list of component keys',
    });
  } else {
    const unknown = cfg.disabledComponents.filter((key) => !COMPONENT_KEYS.includes(key));
    if (unknown.length > 0) {
      errors.push({
        field: 'disabledComponents',
        message: `disabledComponents must only hold ${COMPONENT_KEYS.join(', ')}; unknown: ${unknown.join(', ')}`,
      });
    }
  }

  if (!Array.isArray(cfg.registeredAgentAccountIds)) {
    errors.push({
      field: 'registeredAgentAccountIds',
      message: 'registeredAgentAccountIds must be a list of account ids',
    });
  } else if (cfg.registeredAgentAccountIds.some(isBlank)) {
    errors.push({
      field: 'registeredAgentAccountIds',
      message: 'registeredAgentAccountIds must not contain blank account ids',
    });
  }

  if (typeof cfg.llmEnabled !== 'boolean') {
    errors.push({ field: 'llmEnabled', message: 'llmEnabled must be a boolean' });
  }
  if (typeof cfg.deterministicFallbackEnabled !== 'boolean') {
    errors.push({
      field: 'deterministicFallbackEnabled',
      message: 'deterministicFallbackEnabled must be a boolean',
    });
  }
};

/**
 * Transition_Gate policy (Req 24.6, 24.7, 24.15): `gateUnscoredPolicy` must be exactly `'PASS'` or
 * `'FAIL'` and `gateStaleVerdictCheck` must be a boolean. A missing value is rejected too, so a
 * stored version that lost either field is reported rather than silently read as a default.
 */
const validateGate = (cfg: DriftConfiguration, errors: ConfigValidationError[]): void => {
  if (!GATE_UNSCORED_POLICIES.includes(cfg.gateUnscoredPolicy)) {
    errors.push({
      field: 'gateUnscoredPolicy',
      message: `gateUnscoredPolicy must be one of ${GATE_UNSCORED_POLICIES.join(', ')}`,
    });
  }
  if (typeof cfg.gateStaleVerdictCheck !== 'boolean') {
    errors.push({
      field: 'gateStaleVerdictCheck',
      message: 'gateStaleVerdictCheck must be a boolean',
    });
  }
};

/** Identity of the version itself: monotonic version number and a recorded editor (Req 9.4). */
const validateProvenance = (cfg: DriftConfiguration, errors: ConfigValidationError[]): void => {
  if (!isPositiveInteger(cfg.version)) {
    errors.push({ field: 'version', message: 'version must be a positive integer' });
  }
  if (isBlank(cfg.editedBy)) {
    errors.push({ field: 'editedBy', message: 'editedBy must record the editing administrator' });
  }
};

/**
 * Every field error in `cfg`, or an empty list when it is valid for `environment` (Req 9.2, 9.3).
 *
 * The result is a list rather than a first-failure: the admin page shows all offending fields at
 * once. Field names are `DriftConfiguration` property names, and one field may report more than
 * one message.
 */
export const validateConfiguration = (
  cfg: DriftConfiguration,
  environment: Environment,
): ConfigValidationError[] => {
  const errors: ConfigValidationError[] = [];
  if (cfg == null || typeof cfg !== 'object') {
    return [{ field: 'configuration', message: 'configuration must be an object' }];
  }

  validateWeights(cfg, errors);
  validateThresholds(cfg, errors);
  validateBudgets(cfg, errors);
  validateCoverage(cfg, environment, errors);
  validateSpend(cfg, errors);
  validateScoringKnobs(cfg, errors);
  validateGate(cfg, errors);
  validateProvenance(cfg, errors);
  return errors;
};

/* -------------------------------------------------------------------------- */
/* Versioned update                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Validate `submitted` as the successor of `lastValid`.
 *
 * On success the result carries `lastValid.version + 1` and `editedBy = editor` (Req 9.4); any
 * `version` or `editedBy` in the submission is ignored, so an admin cannot pin or rewrite the
 * version history. On failure the result carries the field errors and `lastValid` unchanged, so
 * the last valid version stays in force (Req 9.3).
 *
 * Pure: it computes the next version, it does not store it.
 *
 * @param lastValid the version currently in force.
 * @param submitted the editable fields as submitted.
 * @param editor the administrator making the change.
 * @param environment the app environment, which decides whether STUB coverage is permitted.
 */
export const applyConfigUpdate = (
  lastValid: DriftConfiguration,
  submitted: SubmittedConfiguration,
  editor: AccountId,
  environment: Environment,
): ConfigUpdateResult => {
  // A corrupt stored version must not propagate a corrupt successor; restart the sequence at 1.
  const nextVersion = isPositiveInteger(lastValid?.version) ? lastValid.version + 1 : 1;
  const candidate: DriftConfiguration = {
    ...(submitted as DriftConfiguration),
    version: nextVersion,
    editedBy: editor,
  };

  const errors = validateConfiguration(candidate, environment);
  if (errors.length > 0) {
    return { accepted: false, configuration: lastValid, errors };
  }
  return { accepted: true, configuration: candidate, errors: [] };
};

/* -------------------------------------------------------------------------- */
/* Policy rules                                                               */
/* -------------------------------------------------------------------------- */

/** Longest accepted pattern. Long enough for any real glob, short enough to bound matching. */
const MAX_PATTERN_LENGTH = 256;

/**
 * Characters a Policy_Rule pattern may use: path characters plus the glob metacharacters
 * `* ? [ ] { } , !`. Whitespace is excluded, which also rules out a padded or multi-line pattern.
 */
const PATTERN_ALLOWED = /^[A-Za-z0-9._@+\-/*?[\]{},!]+$/;

/** A `..` path segment: never meaningful in a repository-relative glob. */
const PATTERN_TRAVERSAL = /(^|\/)\.\.(\/|$)/;

/**
 * Bracket and brace balance. `[` opens a character class that `]` must close, and no class nests;
 * `{...}` alternation may nest. Returns the reason the pattern is malformed, or null.
 */
const bracketFault = (pattern: string): string | null => {
  let inClass = false;
  let braceDepth = 0;

  for (const char of pattern) {
    if (char === '[') {
      if (inClass) return 'nested [ character class';
      inClass = true;
    } else if (char === ']') {
      if (!inClass) return 'unmatched ]';
      inClass = false;
    } else if (char === '{') {
      braceDepth += 1;
    } else if (char === '}') {
      if (braceDepth === 0) return 'unmatched }';
      braceDepth -= 1;
    }
  }

  if (inClass) return 'unterminated [ character class';
  if (braceDepth > 0) return 'unterminated {';
  return null;
};

/** Pattern syntax errors, reported against the `pattern` field. */
const validatePattern = (pattern: string, errors: ConfigValidationError[]): void => {
  if (isBlank(pattern)) {
    errors.push({ field: 'pattern', message: 'pattern must not be empty' });
    return;
  }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    errors.push({
      field: 'pattern',
      message: `pattern must be at most ${MAX_PATTERN_LENGTH} characters`,
    });
    return;
  }
  if (!PATTERN_ALLOWED.test(pattern)) {
    errors.push({
      field: 'pattern',
      message: 'pattern may only use path characters and the glob metacharacters * ? [ ] { } , !',
    });
  }
  if (PATTERN_TRAVERSAL.test(pattern)) {
    errors.push({ field: 'pattern', message: 'pattern must not contain a .. path segment' });
  }
  if (pattern.includes('***')) {
    errors.push({ field: 'pattern', message: 'pattern must not contain *** ; use * or **' });
  }
  if (pattern.includes('[]') || pattern.includes('{}')) {
    errors.push({ field: 'pattern', message: 'pattern must not contain an empty [] or {} group' });
  }

  const fault = bracketFault(pattern);
  if (fault !== null) {
    errors.push({ field: 'pattern', message: `pattern has ${fault}` });
  }
};

/**
 * Every field error in a Policy_Rule, or an empty list when it is valid (Req 9.3, 10.3, 10.8).
 *
 * Checks the pattern syntax and the action enum, plus the identity and scope fields the matcher
 * relies on: rules are keyed by `id`, and a scope that is present must actually narrow something.
 */
export const validatePolicyRule = (rule: PolicyRule): ConfigValidationError[] => {
  const errors: ConfigValidationError[] = [];
  if (rule == null || typeof rule !== 'object') {
    return [{ field: 'rule', message: 'rule must be an object' }];
  }

  if (isBlank(rule.id)) {
    errors.push({ field: 'id', message: 'id must not be empty' });
  }

  validatePattern(rule.pattern, errors);

  if (!POLICY_RULE_ACTIONS.includes(rule.action)) {
    errors.push({
      field: 'action',
      message: `action must be one of ${POLICY_RULE_ACTIONS.join(', ')}`,
    });
  }

  if (rule.scope != null) {
    if (rule.scope.projectKey !== undefined && isBlank(rule.scope.projectKey)) {
      errors.push({ field: 'scope', message: 'scope.projectKey must not be blank when present' });
    }
    if (
      rule.scope.authorshipType !== undefined &&
      !AUTHORSHIP_TYPES.includes(rule.scope.authorshipType)
    ) {
      errors.push({
        field: 'scope',
        message: `scope.authorshipType must be one of ${AUTHORSHIP_TYPES.join(', ')}`,
      });
    }
  }

  return errors;
};
