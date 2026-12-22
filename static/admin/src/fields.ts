/**
 * Every input on the admin page, declared as data.
 *
 * The page renders from this list rather than hand-writing inputs, and that is a deliberate
 * accessibility decision as much as a tidiness one: a spec cannot exist without a `label`, and
 * `inputId`, `labelId`, `helpId`, and `errorId` are all derived from its `key`, so there is no
 * way to add a field to this page that is not bound to a visible label and whose validation
 * error is not announced with it. `test/adminUi.test.ts` asserts that over the whole list, which
 * is only possible because the list is the single source of what gets rendered.
 *
 * ## Validation lives on the server, not here
 *
 * `errorFields` maps a spec to the `DriftConfiguration` property names that
 * `validateConfiguration` uses in its {@link ConfigValidationError}s, so a rejected field lands
 * on the input that caused it (Req 9.3). Nothing in this file decides whether a value is
 * acceptable. A number the admin typed is submitted as typed — a blank or non-numeric entry is
 * sent as `NaN`, which the server rejects naming the field, rather than being second-guessed
 * here into a different answer than the one enforcement would give.
 *
 * The one exception is {@link parseRateTable}, and it is not a validation rule: the rate table is
 * edited as text and either *is* a table or is not one. A line that cannot be read produces no
 * value to submit at all, so the form says so and submits nothing. Whether the resulting rates
 * are acceptable is still the server's call.
 */

import { NONE, NOT_SET, describeRateTable, formatBoolean, formatList, formatMs, formatNumber, formatRateTable, formatUsd } from './format';
import {
  AUTHORSHIP_TYPES,
  COMPONENT_KEYS,
  COVERAGE_PROVIDER_KINDS,
  GATE_UNSCORED_POLICIES,
  POLICY_RULE_ACTIONS,
  type ComponentKey,
  type ConfigValidationError,
  type CoverageProviderKind,
  type DriftConfiguration,
  type GateUnscoredPolicy,
  type ModelRate,
  type SubmittedConfiguration,
} from './types';

/* -------------------------------------------------------------------------- */
/* Spec shape                                                                 */
/* -------------------------------------------------------------------------- */

export type FieldKind = 'NUMBER' | 'TEXT' | 'TEXTAREA' | 'BOOLEAN' | 'SELECT' | 'MULTI';

/** How a value is read aloud in the "current" and "proposed" columns. */
export type FieldUnit = 'PLAIN' | 'MS' | 'USD' | 'RATIO' | 'COUNT' | 'RATES';

export interface SelectOption {
  readonly label: string;
  readonly value: string;
}

export interface FieldSpec {
  /** Unique across the page; every DOM id on the field is derived from it. */
  readonly key: string;
  /** The visible label. Non-empty by construction — there is no unlabelled input on this page. */
  readonly label: string;
  /** The section heading the field appears under. */
  readonly group: string;
  readonly kind: FieldKind;
  /** What the field does, and what changing it changes. Rendered as help text, not a tooltip. */
  readonly help: string;
  /** Backend {@link ConfigValidationError} field names that belong on this input (Req 9.3). */
  readonly errorFields: readonly string[];
  readonly unit?: FieldUnit;
  readonly options?: readonly SelectOption[];
  readonly placeholder?: string;
  readonly isRequired?: boolean;
  /** Boolean word pair, so a toggle is never conveyed by its position alone. */
  readonly booleanLabels?: { readonly on: string; readonly off: string };
}

/** A configuration field, which additionally knows how to read its value out of a stored version. */
export interface ConfigFieldSpec extends FieldSpec {
  readonly read: (configuration: DriftConfiguration) => string;
}

/** Every value the form holds, as text. One uniform shape keeps the page's state trivial. */
export type ConfigDraft = Readonly<Record<string, string>>;

const option = (value: string, label?: string): SelectOption => ({
  value,
  label: label ?? value,
});

/* -------------------------------------------------------------------------- */
/* Identifier derivation                                                      */
/* -------------------------------------------------------------------------- */

const ID_ROOT = 'idg-admin';

/** The input's DOM id. The `Label`'s `labelFor` points here. */
export const inputIdOf = (spec: FieldSpec): string => `${ID_ROOT}-${spec.key}`;

/** The visible label's id, referenced by the input's `aria-labelledby`. */
export const labelIdOf = (spec: FieldSpec): string => `${ID_ROOT}-${spec.key}-label`;

/** The help text's id. */
export const helpIdOf = (spec: FieldSpec): string => `${ID_ROOT}-${spec.key}-help`;

/**
 * The error text's id, referenced by the input's `aria-labelledby` when the field was rejected.
 *
 * UI Kit's `Textfield` exposes `aria-labelledby` but not `aria-describedby`, so the association
 * that is actually available is to extend the field's accessible name with the error. The error
 * line is also rendered as a `Label` bound to the same input, so the message is announced with
 * the field under either mechanism.
 */
export const errorIdOf = (spec: FieldSpec): string => `${ID_ROOT}-${spec.key}-error`;

/* -------------------------------------------------------------------------- */
/* The rate table, as text                                                    */
/* -------------------------------------------------------------------------- */

const RATE_LINE = /^([^=]+)=\s*([^,]+),\s*(.+)$/;

export interface RateTableParse {
  readonly rates: Record<string, ModelRate>;
  /** A line that is not a rate line. Not a validation verdict — the form produced no value. */
  readonly errors: readonly ConfigValidationError[];
}

/**
 * `model = inCreditsPer1M, outCreditsPer1M` per line, blank lines ignored.
 *
 * A numeric entry that parses but is nonsensical (negative, non-integer, enormous) is kept and
 * submitted: `validateConfiguration` owns that judgement and names `llmStaticRates` when it
 * disagrees. Only a line that yields no numbers at all is reported here.
 */
export const parseRateTable = (text: string): RateTableParse => {
  const rates: Record<string, ModelRate> = {};
  const errors: ConfigValidationError[] = [];

  text.split('\n').forEach((line, index) => {
    if (line.trim() === '') {
      return;
    }
    const match = RATE_LINE.exec(line);
    const model = match?.[1]?.trim() ?? '';
    const input = Number(match?.[2]?.trim());
    const output = Number(match?.[3]?.trim());

    if (match === null || model === '' || !Number.isFinite(input) || !Number.isFinite(output)) {
      errors.push({
        field: 'llmStaticRates',
        message: `line ${index + 1} is not "model = inCreditsPer1M, outCreditsPer1M"`,
      });
      return;
    }
    rates[model] = { inCreditsPer1M: input, outCreditsPer1M: output };
  });

  return { rates, errors };
};

/* -------------------------------------------------------------------------- */
/* Value display                                                              */
/* -------------------------------------------------------------------------- */

/** The raw draft text rendered for a human, honouring the field's unit. */
export const displayValue = (spec: FieldSpec, raw: string): string => {
  if (spec.kind === 'BOOLEAN') {
    return formatBoolean(raw, spec.booleanLabels);
  }
  if (spec.kind === 'MULTI') {
    return formatList(raw.split(',').map((entry) => entry.trim()));
  }
  if (spec.unit === 'RATES') {
    return describeRateTable(parseRateTable(raw).rates);
  }
  if (raw.trim() === '') {
    return spec.kind === 'TEXTAREA' ? NONE : NOT_SET;
  }
  if (spec.kind === 'NUMBER') {
    const numeric = Number(raw);
    if (!Number.isFinite(numeric)) {
      return `${raw} (not a number)`;
    }
    if (spec.unit === 'MS') return formatMs(numeric);
    if (spec.unit === 'USD') return formatUsd(numeric);
    return formatNumber(numeric);
  }
  return raw;
};

/* -------------------------------------------------------------------------- */
/* Configuration fields                                                       */
/* -------------------------------------------------------------------------- */

export const GROUP_WEIGHTS = 'Scoring weights';
export const GROUP_THRESHOLDS = 'Decision thresholds';
export const GROUP_BUDGETS = 'Surface budgets';
export const GROUP_COVERAGE = 'Coverage provider and models';
export const GROUP_ESCALATION = 'Escalation and deterministic coverage';
export const GROUP_BLAST = 'Blast radius and authorship';
export const GROUP_SPEND = 'Spend caps and token limits';
export const GROUP_ABLATION = 'Ablation';
export const GROUP_GATE = 'Transition gate';

/** Section order on the page. */
export const CONFIG_GROUPS: readonly string[] = [
  GROUP_WEIGHTS,
  GROUP_THRESHOLDS,
  GROUP_BUDGETS,
  GROUP_COVERAGE,
  GROUP_ESCALATION,
  GROUP_BLAST,
  GROUP_SPEND,
  GROUP_ABLATION,
  GROUP_GATE,
];

const numberText = (value: number): string => (Number.isFinite(value) ? String(value) : '');

const weightSpec = (component: ComponentKey, label: string, help: string): ConfigFieldSpec => ({
  key: `weight-${component}`,
  label,
  group: GROUP_WEIGHTS,
  kind: 'NUMBER',
  unit: 'PLAIN',
  help,
  // Every weight error arrives under the single `weights` field name, so all three inputs carry
  // it: the rule it broke ("at least one weight must be positive") is about the set, not one box.
  errorFields: ['weights'],
  isRequired: true,
  read: (configuration) => numberText(configuration.weights?.[component] as number),
});

/** Every editable `DriftConfiguration` field, in the order the page renders them. */
export const CONFIG_FIELDS: readonly ConfigFieldSpec[] = [
  weightSpec(
    'scope',
    'Scope drift weight',
    'Relative weight of the Scope_Drift component in the composite Drift_Score. Weights are renormalized over the components that contributed, so these are ratios, not percentages.',
  ),
  weightSpec(
    'criteria',
    'Criteria coverage weight',
    'Relative weight of the Criteria_Coverage component. Set to 0 to exclude it from scoring entirely.',
  ),
  weightSpec(
    'blast',
    'Blast radius weight',
    'Relative weight of the Blast_Radius component. At least one weight must be greater than 0.',
  ),

  {
    key: 'askThreshold',
    label: 'ASK threshold',
    group: GROUP_THRESHOLDS,
    kind: 'NUMBER',
    unit: 'RATIO',
    help: 'A Drift_Score at or above this value asks for approval instead of allowing the change. Must be 0 or more and below the BLOCK threshold.',
    errorFields: ['askThreshold'],
    isRequired: true,
    read: (configuration) => numberText(configuration.askThreshold),
  },
  {
    key: 'blockThreshold',
    label: 'BLOCK threshold',
    group: GROUP_THRESHOLDS,
    kind: 'NUMBER',
    unit: 'RATIO',
    help: 'A Drift_Score at or above this value blocks the change. Must be above the ASK threshold and at most 1. Lowering it blocks more changes for everyone on this site.',
    errorFields: ['blockThreshold'],
    isRequired: true,
    read: (configuration) => numberText(configuration.blockThreshold),
  },
  {
    key: 'calibrationMinimum',
    label: 'Calibration minimum (verdicts)',
    group: GROUP_THRESHOLDS,
    kind: 'NUMBER',
    unit: 'COUNT',
    help: 'How many verdicts a project needs before BLOCK stops being clamped to ASK. Until then the app asks rather than blocks, because it has not seen enough of the project to block confidently.',
    errorFields: ['calibrationMinimum'],
    isRequired: true,
    read: (configuration) => numberText(configuration.calibrationMinimum),
  },

  {
    key: 'decisionBudgetMs',
    label: 'Decision budget',
    group: GROUP_BUDGETS,
    kind: 'NUMBER',
    unit: 'MS',
    help: 'Upper bound for every surface budget. A decision that runs out of budget returns a degraded verdict, never an ALLOW by default.',
    errorFields: ['decisionBudgetMs'],
    isRequired: true,
    read: (configuration) => numberText(configuration.decisionBudgetMs),
  },
  {
    key: 'panelBudgetMs',
    label: 'Issue panel budget',
    group: GROUP_BUDGETS,
    kind: 'NUMBER',
    unit: 'MS',
    help: 'Budget for a verdict requested from the Jira issue panel. Must stay under the 25 second Forge resolver limit and at or under the decision budget.',
    errorFields: ['panelBudgetMs'],
    isRequired: true,
    read: (configuration) => numberText(configuration.panelBudgetMs),
  },
  {
    key: 'actionBudgetMs',
    label: 'Rovo action and MCP budget',
    group: GROUP_BUDGETS,
    kind: 'NUMBER',
    unit: 'MS',
    help: 'Budget for a verdict requested by a Rovo action or the MCP pre-flight tool.',
    errorFields: ['actionBudgetMs'],
    isRequired: true,
    read: (configuration) => numberText(configuration.actionBudgetMs),
  },
  {
    key: 'coverageShare',
    label: 'Coverage share of the surface budget',
    group: GROUP_BUDGETS,
    kind: 'NUMBER',
    unit: 'RATIO',
    help: 'Fraction of the surface budget allotted to scoring Criteria_Coverage. The remainder covers retrieval and the rest of the decision chain.',
    errorFields: ['coverageShare'],
    isRequired: true,
    read: (configuration) => numberText(configuration.coverageShare),
  },
  {
    key: 'approvalExpiryMs',
    label: 'Approval request lifetime',
    group: GROUP_BUDGETS,
    kind: 'NUMBER',
    unit: 'MS',
    help: 'How long an Approval_Request stays open. Expiry keeps the original verdict in force; it never upgrades to ALLOW.',
    errorFields: ['approvalExpiryMs'],
    isRequired: true,
    read: (configuration) => numberText(configuration.approvalExpiryMs),
  },

  {
    key: 'llmEnabled',
    label: 'Forge LLM coverage provider',
    group: GROUP_COVERAGE,
    kind: 'BOOLEAN',
    booleanLabels: { on: 'Enabled', off: 'Disabled' },
    help: 'Master switch for LLM-scored criteria coverage. When disabled, coverage is scored deterministically.',
    errorFields: ['llmEnabled'],
    read: (configuration) => String(configuration.llmEnabled === true),
  },
  {
    key: 'coverageProvider',
    label: 'Coverage provider',
    group: GROUP_COVERAGE,
    kind: 'SELECT',
    options: COVERAGE_PROVIDER_KINDS.map((kind) => option(kind)),
    help: 'Which provider scores criteria coverage. STUB is a fixture for development and is rejected outright when the installation runs in production.',
    errorFields: ['coverageProvider'],
    isRequired: true,
    read: (configuration) => String(configuration.coverageProvider ?? ''),
  },
  {
    key: 'forgeLlmDefaultModel',
    label: 'Default model id',
    group: GROUP_COVERAGE,
    kind: 'TEXT',
    placeholder: 'claude-haiku-5-5',
    help: 'Model used for ordinary coverage scoring.',
    errorFields: ['forgeLlmDefaultModel'],
    isRequired: true,
    read: (configuration) => String(configuration.forgeLlmDefaultModel ?? ''),
  },
  {
    key: 'forgeLlmEscalationModel',
    label: 'Escalation model id',
    group: GROUP_COVERAGE,
    kind: 'TEXT',
    placeholder: 'claude-sonnet-5',
    help: 'Model used once a change passes the escalation thresholds below.',
    errorFields: ['forgeLlmEscalationModel'],
    isRequired: true,
    read: (configuration) => String(configuration.forgeLlmEscalationModel ?? ''),
  },
  {
    key: 'deterministicFallbackEnabled',
    label: 'Deterministic fallback',
    group: GROUP_COVERAGE,
    kind: 'BOOLEAN',
    booleanLabels: { on: 'Enabled', off: 'Disabled' },
    help: 'Fall back to deterministic coverage when the Forge LLM provider fails. Disabling it means a failed provider leaves the coverage component excluded from the score.',
    errorFields: ['deterministicFallbackEnabled'],
    read: (configuration) => String(configuration.deterministicFallbackEnabled === true),
  },

  {
    key: 'escalationCriteriaCount',
    label: 'Escalate above this criteria count',
    group: GROUP_ESCALATION,
    kind: 'NUMBER',
    unit: 'COUNT',
    help: 'Changes with more acceptance criteria than this are scored with the escalation model.',
    errorFields: ['escalationCriteriaCount'],
    isRequired: true,
    read: (configuration) => numberText(configuration.escalationCriteriaCount),
  },
  {
    key: 'escalationCriteriaTokens',
    label: 'Escalate above this criteria token total',
    group: GROUP_ESCALATION,
    kind: 'NUMBER',
    unit: 'COUNT',
    help: 'Estimated criteria token total above which the escalation model is used.',
    errorFields: ['escalationCriteriaTokens'],
    isRequired: true,
    read: (configuration) => numberText(configuration.escalationCriteriaTokens),
  },
  {
    key: 'detAddressedThreshold',
    label: 'Deterministic ADDRESSED threshold',
    group: GROUP_ESCALATION,
    kind: 'NUMBER',
    unit: 'RATIO',
    help: 'Overlap ratio at or above which deterministic coverage counts a criterion as fully addressed. Must be above the PARTIAL threshold.',
    errorFields: ['detAddressedThreshold'],
    isRequired: true,
    read: (configuration) => numberText(configuration.detAddressedThreshold),
  },
  {
    key: 'detPartialThreshold',
    label: 'Deterministic PARTIAL threshold',
    group: GROUP_ESCALATION,
    kind: 'NUMBER',
    unit: 'RATIO',
    help: 'Overlap ratio at or above which deterministic coverage counts a criterion as partially addressed.',
    errorFields: ['detPartialThreshold'],
    isRequired: true,
    read: (configuration) => numberText(configuration.detPartialThreshold),
  },

  {
    key: 'blastRadiusTeamFloor',
    label: 'Blast radius team floor',
    group: GROUP_BLAST,
    kind: 'NUMBER',
    unit: 'COUNT',
    help: 'Impacted-team count at which the blast-radius ASK floor applies, regardless of the composite score.',
    errorFields: ['blastRadiusTeamFloor'],
    isRequired: true,
    read: (configuration) => numberText(configuration.blastRadiusTeamFloor),
  },
  {
    key: 'saturationTeamK',
    label: 'Team saturation constant',
    group: GROUP_BLAST,
    kind: 'NUMBER',
    unit: 'PLAIN',
    help: 'Impacted-team count at which the team term of the blast-radius score is half saturated.',
    errorFields: ['blastRadiusSaturation'],
    isRequired: true,
    read: (configuration) => numberText(configuration.blastRadiusSaturation?.teamK as number),
  },
  {
    key: 'saturationDepK',
    label: 'Dependency saturation constant',
    group: GROUP_BLAST,
    kind: 'NUMBER',
    unit: 'PLAIN',
    help: 'Dependency count at which the dependency term of the blast-radius score is half saturated.',
    errorFields: ['blastRadiusSaturation'],
    isRequired: true,
    read: (configuration) => numberText(configuration.blastRadiusSaturation?.depK as number),
  },
  {
    key: 'authorshipUpliftPerMarker',
    label: 'Authorship uplift per marker',
    group: GROUP_BLAST,
    kind: 'NUMBER',
    unit: 'PLAIN',
    help: 'Per-marker uplift applied to agent-authored and mixed change sets. It only ever raises the score; it can never lower one.',
    errorFields: ['authorshipUpliftPerMarker'],
    isRequired: true,
    read: (configuration) => numberText(configuration.authorshipUpliftPerMarker),
  },

  {
    key: 'llmMonthlyBudgetUsd',
    label: 'Monthly LLM budget',
    group: GROUP_SPEND,
    kind: 'NUMBER',
    unit: 'USD',
    help: 'Dollars of Forge LLM spend permitted per month for this environment. Exhaustion degrades coverage to deterministic; it never degrades a verdict to ALLOW.',
    errorFields: ['llmMonthlyBudgetUsd'],
    isRequired: true,
    read: (configuration) => numberText(configuration.llmMonthlyBudgetUsd),
  },
  {
    key: 'llmDailyCallCapPerInstall',
    label: 'Daily LLM call cap per installation',
    group: GROUP_SPEND,
    kind: 'NUMBER',
    unit: 'COUNT',
    help: 'Calls permitted per installation per UTC day. 0 disables Forge LLM calls entirely.',
    errorFields: ['llmDailyCallCapPerInstall'],
    isRequired: true,
    read: (configuration) => numberText(configuration.llmDailyCallCapPerInstall),
  },
  {
    key: 'llmMaxInputTokens',
    label: 'Maximum input tokens per call',
    group: GROUP_SPEND,
    kind: 'NUMBER',
    unit: 'COUNT',
    help: 'Token ceiling for one coverage call. With the rate table below, this sets the worst-case price of a single reservation.',
    errorFields: ['llmMaxInputTokens'],
    isRequired: true,
    read: (configuration) => numberText(configuration.llmMaxInputTokens),
  },
  {
    key: 'llmMaxOutputTokens',
    label: 'Maximum output tokens per call',
    group: GROUP_SPEND,
    kind: 'NUMBER',
    unit: 'COUNT',
    help: 'Output token ceiling for one coverage call.',
    errorFields: ['llmMaxOutputTokens'],
    isRequired: true,
    read: (configuration) => numberText(configuration.llmMaxOutputTokens),
  },
  {
    key: 'llmRateCacheTtlMs',
    label: 'Pricing cache lifetime',
    group: GROUP_SPEND,
    kind: 'NUMBER',
    unit: 'MS',
    help: 'How long live Forge LLM pricing is cached before it is read again.',
    errorFields: ['llmRateCacheTtlMs'],
    isRequired: true,
    read: (configuration) => numberText(configuration.llmRateCacheTtlMs),
  },
  {
    key: 'llmReservationTtlMs',
    label: 'Spend reservation lifetime',
    group: GROUP_SPEND,
    kind: 'NUMBER',
    unit: 'MS',
    help: 'Reservations older than this are expired by the next reservation on the same bucket, releasing budget a crashed call never spent.',
    errorFields: ['llmReservationTtlMs'],
    isRequired: true,
    read: (configuration) => numberText(configuration.llmReservationTtlMs),
  },
  {
    key: 'llmStaticRates',
    label: 'Fallback model rates (one model per line)',
    group: GROUP_SPEND,
    kind: 'TEXTAREA',
    unit: 'RATES',
    placeholder: 'claude-haiku-5-5 = 5, 5',
    help: 'Credit rates per million tokens, written as "model = inCreditsPer1M, outCreditsPer1M". Used when live Forge LLM pricing cannot be read, and used to compute the overshoot bound shown in the spend panel.',
    errorFields: ['llmStaticRates'],
    read: (configuration) => formatRateTable(configuration.llmStaticRates),
  },

  {
    key: 'disabledComponents',
    label: 'Components excluded from scoring',
    group: GROUP_ABLATION,
    kind: 'MULTI',
    options: COMPONENT_KEYS.map((key) => option(key)),
    help: 'Components treated as excluded, for ablation. An excluded component contributes nothing and its weight is dropped before renormalization.',
    errorFields: ['disabledComponents'],
    read: (configuration) => (configuration.disabledComponents ?? []).join(','),
  },

  {
    key: 'gateUnscoredPolicy',
    label: 'Gate outcome for a work item with no verdict',
    group: GROUP_GATE,
    kind: 'SELECT',
    options: GATE_UNSCORED_POLICIES.map((policy) => option(policy)),
    help: 'What the transition gate does when a work item has never been scored. FAIL refuses the transition, which is the safe default. PASS lets an unscored work item through.',
    errorFields: ['gateUnscoredPolicy'],
    isRequired: true,
    read: (configuration) => String(configuration.gateUnscoredPolicy ?? ''),
  },
  {
    key: 'gateStaleVerdictCheck',
    label: 'Fail a verdict older than the latest contract',
    group: GROUP_GATE,
    kind: 'BOOLEAN',
    booleanLabels: { on: 'Enabled', off: 'Disabled' },
    help: 'When enabled, the transition gate fails a work item whose latest verdict was scored against an older intent contract version than the one now stored. Disabling it lets a verdict outlive the intent it was scored against.',
    errorFields: ['gateStaleVerdictCheck'],
    read: (configuration) => String(configuration.gateStaleVerdictCheck === true),
  },
];

/* -------------------------------------------------------------------------- */
/* Non-configuration fields                                                   */
/* -------------------------------------------------------------------------- */

export const GROUP_AUTHORITY = 'Administrator check';

/**
 * The reference work item every write needs.
 *
 * Authority is established by asking Jira about the caller's permissions *on an issue*
 * (`mypermissions?issueKey=...`), which is the only authority answer the app can obtain as the
 * requesting user. The page asks for the key outright rather than inferring one, because a
 * request whose authority cannot be checked is refused — and a refusal the admin cannot explain
 * is worse than a field they have to fill in.
 */
export const AUTHORITY_FIELD: FieldSpec = {
  key: 'authorityWorkItemKey',
  label: 'Reference work item key',
  group: GROUP_AUTHORITY,
  kind: 'TEXT',
  placeholder: 'IDG-1',
  isRequired: true,
  help: 'Any work item in the project you administer. Saving checks your project administration permission on this item; without it the check cannot complete and the change is refused.',
  errorFields: ['authorityWorkItemKey'],
};

export const GROUP_AGENTS = 'Registered agent accounts';

export const REGISTERED_AGENTS_FIELD: FieldSpec = {
  key: 'registeredAgents',
  label: 'Registered agent account ids (one per line)',
  group: GROUP_AGENTS,
  kind: 'TEXTAREA',
  help: 'Author accounts whose changes count as agent-authored. Agent authorship raises a Drift_Score and never lowers one, so an account listed here is treated more cautiously, not less.',
  errorFields: ['registeredAgentAccountIds', 'accountIds'],
};

export const GROUP_PROTECTED = 'Protected areas';

export const PROTECTED_AREAS_FIELD: FieldSpec = {
  key: 'protectedAreaGlobs',
  label: 'Protected path patterns (one per line)',
  group: GROUP_PROTECTED,
  kind: 'TEXTAREA',
  placeholder: 'infra/**\nsrc/payments/**',
  help: 'Paths that force at least an approval request when touched. The app\u2019s own policy files and Intent_Contracts stay protected whatever this list holds.',
  errorFields: ['globs'],
};

export const GROUP_POLICY = 'Policy rules';

/** The Policy_Rule editor. Error field names match `validatePolicyRule`. */
export const POLICY_FIELDS: readonly FieldSpec[] = [
  {
    key: 'policyRuleId',
    label: 'Rule id',
    group: GROUP_POLICY,
    kind: 'TEXT',
    isRequired: true,
    placeholder: 'deny-infra',
    help: 'Stable identifier. Saving a rule with an existing id replaces that rule.',
    errorFields: ['id', 'rule'],
  },
  {
    key: 'policyRulePattern',
    label: 'Path pattern',
    group: GROUP_POLICY,
    kind: 'TEXT',
    isRequired: true,
    placeholder: 'infra/**',
    help: 'Glob over changed file paths. Parent-directory segments and empty groups are rejected.',
    errorFields: ['pattern'],
  },
  {
    key: 'policyRuleAction',
    label: 'Action',
    group: GROUP_POLICY,
    kind: 'SELECT',
    isRequired: true,
    options: POLICY_RULE_ACTIONS.map((action) => option(action)),
    help: 'DENY blocks the change outright. REQUIRE_APPROVAL forces an approval request. ALLOW exempts a path from policy, and does not exempt it from scoring.',
    errorFields: ['action'],
  },
  {
    key: 'policyRuleProjectKey',
    label: 'Limit to project key (optional)',
    group: GROUP_POLICY,
    kind: 'TEXT',
    placeholder: 'IDG',
    help: 'Leave empty to apply the rule to every project on this site.',
    errorFields: ['scope'],
  },
  {
    key: 'policyRuleAuthorship',
    label: 'Limit to authorship type (optional)',
    group: GROUP_POLICY,
    kind: 'SELECT',
    options: [option('', 'Any authorship'), ...AUTHORSHIP_TYPES.map((type) => option(type))],
    help: 'Leave as "Any authorship" to apply the rule however the change was authored.',
    errorFields: ['scope'],
  },
];

export const GROUP_SPEND_PANEL = 'LLM spend';

export const SPEND_MONTH_FIELD: FieldSpec = {
  key: 'spendMonth',
  label: 'Spend month (YYYY-MM)',
  group: GROUP_SPEND_PANEL,
  kind: 'TEXT',
  placeholder: '2026-02',
  help: 'Leave empty for the current UTC month.',
  errorFields: ['month'],
};

export const SPEND_DAY_FIELD: FieldSpec = {
  key: 'spendDay',
  label: 'Call-count day (YYYY-MM-DD)',
  group: GROUP_SPEND_PANEL,
  kind: 'TEXT',
  placeholder: '2026-02-14',
  help: 'Leave empty for today when reading the current month.',
  errorFields: ['day'],
};

/**
 * Every input the page renders, in one list.
 *
 * Exported so the accessibility assertions in `test/adminUi.test.ts` cover the whole page rather
 * than the configuration form alone: a new input that skipped its label would have to be added
 * here to be rendered, and adding it here is what the test checks.
 */
export const ALL_FIELD_SPECS: readonly FieldSpec[] = [
  AUTHORITY_FIELD,
  ...CONFIG_FIELDS,
  REGISTERED_AGENTS_FIELD,
  PROTECTED_AREAS_FIELD,
  ...POLICY_FIELDS,
  SPEND_MONTH_FIELD,
  SPEND_DAY_FIELD,
];

/* -------------------------------------------------------------------------- */
/* Draft <-> submission                                                       */
/* -------------------------------------------------------------------------- */

/** The form's values for a stored configuration version. */
export const draftFromConfiguration = (configuration: DriftConfiguration): ConfigDraft =>
  Object.fromEntries(
    CONFIG_FIELDS.map((spec): [string, string] => [spec.key, spec.read(configuration)]),
  );

const num = (draft: ConfigDraft, key: string): number => {
  const raw = (draft[key] ?? '').trim();
  // Submitted as typed. A blank or non-numeric entry becomes NaN, which the server rejects while
  // naming the field — the same answer enforcement would give, rather than a guess made here.
  return raw === '' ? Number.NaN : Number(raw);
};

const bool = (draft: ConfigDraft, key: string): boolean => (draft[key] ?? '') === 'true';

const multi = (draft: ConfigDraft, key: string): ComponentKey[] =>
  (draft[key] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry): entry is ComponentKey =>
      (COMPONENT_KEYS as readonly string[]).includes(entry),
    );

export interface DraftSubmission {
  readonly configuration: SubmittedConfiguration;
  /**
   * Fields whose text produced no value at all. Non-empty means there is nothing to submit, so
   * the page submits nothing — it does not send a half-built configuration.
   */
  readonly localErrors: readonly ConfigValidationError[];
}

/**
 * The submission for the current draft.
 *
 * `registeredAgentAccountIds` is carried over from the version in force rather than read from
 * this form: the agent list has its own entry point (`setRegisteredAgents`), and a configuration
 * save must not silently rewrite it with whatever the other section happened to be showing.
 */
export const submissionFromDraft = (
  draft: ConfigDraft,
  inForce: DriftConfiguration,
): DraftSubmission => {
  const rates = parseRateTable(draft.llmStaticRates ?? '');

  return {
    localErrors: rates.errors,
    configuration: {
      weights: {
        scope: num(draft, 'weight-scope'),
        criteria: num(draft, 'weight-criteria'),
        blast: num(draft, 'weight-blast'),
      },
      askThreshold: num(draft, 'askThreshold'),
      blockThreshold: num(draft, 'blockThreshold'),
      calibrationMinimum: num(draft, 'calibrationMinimum'),
      decisionBudgetMs: num(draft, 'decisionBudgetMs'),
      panelBudgetMs: num(draft, 'panelBudgetMs'),
      actionBudgetMs: num(draft, 'actionBudgetMs'),
      coverageShare: num(draft, 'coverageShare'),
      authorshipUpliftPerMarker: num(draft, 'authorshipUpliftPerMarker'),
      blastRadiusTeamFloor: num(draft, 'blastRadiusTeamFloor'),
      blastRadiusSaturation: {
        teamK: num(draft, 'saturationTeamK'),
        depK: num(draft, 'saturationDepK'),
      },
      approvalExpiryMs: num(draft, 'approvalExpiryMs'),
      llmEnabled: bool(draft, 'llmEnabled'),
      coverageProvider: (draft.coverageProvider ?? '') as CoverageProviderKind,
      forgeLlmDefaultModel: (draft.forgeLlmDefaultModel ?? '').trim(),
      forgeLlmEscalationModel: (draft.forgeLlmEscalationModel ?? '').trim(),
      escalationCriteriaCount: num(draft, 'escalationCriteriaCount'),
      escalationCriteriaTokens: num(draft, 'escalationCriteriaTokens'),
      deterministicFallbackEnabled: bool(draft, 'deterministicFallbackEnabled'),
      detAddressedThreshold: num(draft, 'detAddressedThreshold'),
      detPartialThreshold: num(draft, 'detPartialThreshold'),
      llmMonthlyBudgetUsd: num(draft, 'llmMonthlyBudgetUsd'),
      llmDailyCallCapPerInstall: num(draft, 'llmDailyCallCapPerInstall'),
      llmMaxInputTokens: num(draft, 'llmMaxInputTokens'),
      llmMaxOutputTokens: num(draft, 'llmMaxOutputTokens'),
      llmStaticRates: rates.rates,
      llmRateCacheTtlMs: num(draft, 'llmRateCacheTtlMs'),
      llmReservationTtlMs: num(draft, 'llmReservationTtlMs'),
      disabledComponents: multi(draft, 'disabledComponents'),
      registeredAgentAccountIds: [...inForce.registeredAgentAccountIds],
      gateUnscoredPolicy: (draft.gateUnscoredPolicy ?? '') as GateUnscoredPolicy,
      gateStaleVerdictCheck: bool(draft, 'gateStaleVerdictCheck'),
    },
  };
};

/** One account id or glob per line, trimmed, blanks dropped. */
export const linesOf = (text: string): readonly string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
