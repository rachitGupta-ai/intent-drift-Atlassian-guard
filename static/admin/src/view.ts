/**
 * The admin page's view model: what to render, derived from what the resolver returned.
 *
 * Pure functions of the resolver response, so the page itself holds no interpretation logic and
 * `test/adminUi.test.ts` can assert the text an admin sees without a browser. Three of the
 * derivations here exist because the obvious rendering of the resolver's answer would be wrong in
 * a way that matters:
 *
 * - **A refusal never reads as a partial apply.** {@link summariseRefusal} carries
 *   `applied: false` as a literal and leads with "Nothing was saved". A rejected configuration
 *   write stores nothing — not some of the fields — and `inForce` travels with the rejection so
 *   the page can name the version that is still deciding verdicts (Req 9.3).
 * - **"Could not tell" is not "yes".** `AUTHORITY_UNRESOLVED` is the resolver reporting that it
 *   could not establish the caller administers the project. It is rendered as a refusal that says
 *   so, because the one mistake that matters on this page is the one that lets a non-admin lower
 *   a BLOCK threshold.
 * - **An unreadable safety list is not an empty one.** {@link protectedAreasStatus} distinguishes
 *   `UNREADABLE` from `EMPTY` and refuses to offer a replace while the stored document cannot be
 *   read, because saving a list the admin cannot see would overwrite protections with silence.
 *
 * Nothing here re-validates a field, re-numbers a version, or recomputes a spend figure.
 */

import {
  CONFIG_FIELDS,
  displayValue,
  errorIdOf,
  helpIdOf,
  inputIdOf,
  labelIdOf,
  type ConfigDraft,
  type ConfigFieldSpec,
  type FieldSpec,
} from './fields';
import {
  NONE,
  formatBucketLabel,
  formatCount,
  formatInstant,
  formatPercentOf,
  formatUsd,
} from './format';
import type {
  AdminConfigurationView,
  AdminRefusalReason,
  AdminRefused,
  AdminResult,
  AdminWarning,
  ConfigValidationError,
  ConfigurationUpdateView,
  DriftConfiguration,
  PolicyRule,
  RejectedConfiguration,
  SpendUsageView,
} from './types';

/* -------------------------------------------------------------------------- */
/* Transport                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * The resolver's answer, out of whatever `invoke` wrapped it in.
 *
 * `invoke` resolves either to the payload or to `{ body, metadata }`. A response that is neither
 * comes back as null and the page reports a failure: on a page that edits enforcement
 * thresholds, a shape it does not recognise must not be rendered as though its fields were
 * simply empty.
 */
export const asAdminResult = <T>(response: unknown): AdminResult<T> | null => {
  const value =
    response !== null && typeof response === 'object' && 'body' in response
      ? (response as { body: unknown }).body
      : response;

  return value !== null &&
    typeof value === 'object' &&
    typeof (value as { ok?: unknown }).ok === 'boolean'
    ? (value as AdminResult<T>)
    : null;
};

/* -------------------------------------------------------------------------- */
/* Field errors                                                              */
/* -------------------------------------------------------------------------- */

/** Validation errors grouped by the backend field name they name (Req 9.3). */
export const errorsByField = (
  errors: readonly ConfigValidationError[],
): ReadonlyMap<string, readonly string[]> => {
  const index = new Map<string, string[]>();
  for (const error of errors) {
    const field = typeof error.field === 'string' ? error.field : 'configuration';
    const message = typeof error.message === 'string' ? error.message : 'rejected';
    const existing = index.get(field);
    if (existing === undefined) {
      index.set(field, [message]);
    } else {
      existing.push(message);
    }
  }
  return index;
};

/** The messages that belong on one input. */
export const errorsForSpec = (
  spec: FieldSpec,
  errors: readonly ConfigValidationError[],
): readonly string[] => {
  const index = errorsByField(errors);
  return spec.errorFields.flatMap((field) => index.get(field) ?? []);
};

/**
 * Errors that no input on the form claims — a whole-payload rejection (`configuration`), a field
 * the backend validates that this form does not offer (`version`, `editedBy`), or a field added
 * to validation after this page was written.
 *
 * Surfaced rather than dropped. An unrendered validation error is a save that failed for a reason
 * the admin cannot see.
 */
export const unmappedErrors = (
  errors: readonly ConfigValidationError[],
  specs: readonly FieldSpec[] = CONFIG_FIELDS,
): readonly ConfigValidationError[] => {
  const claimed = new Set(specs.flatMap((spec) => spec.errorFields));
  return errors.filter((error) => !claimed.has(error.field));
};

/* -------------------------------------------------------------------------- */
/* Input bindings                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Everything the renderer needs to put one accessible input on the page.
 *
 * `labelledBy` is the input's accessible name: the visible label, plus the error message when the
 * field was rejected, so the rejection is announced with the field rather than as a loose
 * paragraph somewhere above it.
 */
export interface InputBinding {
  readonly spec: FieldSpec;
  readonly inputId: string;
  readonly labelId: string;
  readonly helpId: string;
  /** Null exactly when the field has no error. */
  readonly errorId: string | null;
  readonly labelledBy: string;
  readonly value: string;
  readonly errors: readonly string[];
  readonly invalid: boolean;
}

export const bindInput = (
  spec: FieldSpec,
  value: string,
  errors: readonly ConfigValidationError[] = [],
): InputBinding => {
  const messages = errorsForSpec(spec, errors);
  const labelId = labelIdOf(spec);
  const errorId = messages.length === 0 ? null : errorIdOf(spec);

  return {
    spec,
    inputId: inputIdOf(spec),
    labelId,
    helpId: helpIdOf(spec),
    errorId,
    labelledBy: errorId === null ? labelId : `${labelId} ${errorId}`,
    value,
    errors: messages,
    invalid: messages.length > 0,
  };
};

/**
 * One configuration input, with the value in force beside the value proposed.
 *
 * The comparison is the point of the row. These fields decide every later Verdict, so an admin
 * about to save needs to see what the change *is*, not just what they typed — a draft of `0.4`
 * means nothing without the `0.75` it replaces.
 */
export interface ConfigFieldRow extends InputBinding {
  readonly spec: ConfigFieldSpec;
  /** The raw text of the value in force. */
  readonly currentValue: string;
  /** The value in force, formatted for reading. */
  readonly currentText: string;
  /** The draft value, formatted for reading. */
  readonly proposedText: string;
  readonly changed: boolean;
}

export const buildFieldRows = (
  inForce: DriftConfiguration,
  draft: ConfigDraft,
  errors: readonly ConfigValidationError[] = [],
  specs: readonly ConfigFieldSpec[] = CONFIG_FIELDS,
): readonly ConfigFieldRow[] =>
  specs.map((spec) => {
    const currentValue = spec.read(inForce);
    const proposedValue = draft[spec.key] ?? '';
    return {
      ...bindInput(spec, proposedValue, errors),
      spec,
      currentValue,
      currentText: displayValue(spec, currentValue),
      proposedText: displayValue(spec, proposedValue),
      changed: currentValue !== proposedValue,
    };
  });

/** The rows whose draft value differs from the version in force. */
export const changedRows = (rows: readonly ConfigFieldRow[]): readonly ConfigFieldRow[] =>
  rows.filter((row) => row.changed);

/* -------------------------------------------------------------------------- */
/* Refusals                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * A refused request, as the page states it.
 *
 * `applied` is the literal `false`: there is no refusal on this surface that wrote part of
 * something, and a type that cannot say otherwise is a cheaper guarantee than a convention.
 */
export interface RefusalNotice {
  readonly reason: AdminRefusalReason;
  readonly title: string;
  readonly appearance: 'error' | 'warning';
  readonly body: readonly string[];
  readonly applied: false;
  /** The version still deciding verdicts, when the refusal concerned a configuration write. */
  readonly inForceVersion: number | null;
  readonly fieldErrorCount: number;
}

const DETAIL_NOTES: Readonly<Record<string, string>> = {
  NO_REFERENCE:
    'No reference work item key was supplied, so there was nothing to check your project administration permission against.',
  THROWN: 'The permission request to Jira failed outright.',
  TIMEOUT: 'The permission request to Jira did not answer within its budget.',
  TRANSPORT: 'The permission request to Jira could not be completed.',
  PERMISSION: 'Jira declined to answer the permission request.',
  NOT_FOUND: 'Jira could not find the reference work item.',
};

const REFUSAL_TITLES: Readonly<Record<AdminRefusalReason, string>> = {
  VALIDATION_FAILED: 'Nothing was saved \u2014 the submitted values were rejected',
  AUTHORITY_UNRESOLVED:
    'Nothing was saved \u2014 we could not confirm you are a project administrator',
  NOT_AUTHORIZED: 'Nothing was saved \u2014 you do not administer this project',
  ORIGIN_NOT_PERMITTED: 'Nothing was saved \u2014 this change did not arrive from the admin page',
  UNIDENTIFIED_ACTOR: 'Nothing was saved \u2014 your account could not be identified',
  INVALID_REQUEST: 'Nothing was saved \u2014 the request was not the shape this page sends',
  STORAGE_ERROR: 'Nothing was saved \u2014 storage could not be written',
  SPEND_UNAVAILABLE: 'Spend is not available for this installation',
};

const REFUSAL_BODIES: Readonly<Record<AdminRefusalReason, readonly string[]>> = {
  VALIDATION_FAILED: [
    'The configuration is stored as one immutable version or not at all, so none of these values were applied.',
  ],
  AUTHORITY_UNRESOLVED: [
    'The project administration check did not complete, so the change was refused.',
    'A check that could not be completed is never treated as permission. Supply a work item key from a project you administer and try again.',
  ],
  NOT_AUTHORIZED: [
    'Jira reports that you are not an administrator of the project the reference work item belongs to. Only a project administrator may change these settings.',
  ],
  ORIGIN_NOT_PERMITTED: [
    'Configuration changes are accepted only from a human interaction on this page. Thresholds are not an agent-writable surface.',
  ],
  UNIDENTIFIED_ACTOR: [
    'A configuration version records the administrator who stored it, and no account id was available to record.',
  ],
  INVALID_REQUEST: ['Reload the page and try again.'],
  STORAGE_ERROR: [
    'The previous configuration version is unchanged and still in force. Try again; if it keeps failing, the failure category below is what to report.',
  ],
  SPEND_UNAVAILABLE: [
    'No LLM spend ledger is wired for this installation, so month-to-date spend is unknown rather than zero.',
  ],
};

/** A reason this build has wording for. Anything else is read as a refusal all the same. */
const isKnownReason = (value: unknown): value is AdminRefusalReason =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(REFUSAL_TITLES, value);

export const summariseRefusal = (refused: AdminRefused): RefusalNotice => {
  const reason: AdminRefusalReason = isKnownReason(refused.reason)
    ? refused.reason
    : 'INVALID_REQUEST';

  const body = [...REFUSAL_BODIES[reason]];

  const detail = typeof refused.detail === 'string' ? refused.detail.trim() : '';
  const detailNote = detail === '' ? undefined : DETAIL_NOTES[detail];
  if (detailNote !== undefined) {
    body.unshift(detailNote);
  } else if (detail !== '') {
    body.push(`Failure category: ${detail}.`);
  }

  const version = refused.inForce?.version;
  const inForceVersion = typeof version === 'number' ? version : null;
  if (inForceVersion !== null) {
    body.push(
      `Configuration version ${inForceVersion} is unchanged and is still the version deciding verdicts.`,
    );
  }

  return {
    reason,
    title: REFUSAL_TITLES[reason],
    appearance: reason === 'SPEND_UNAVAILABLE' ? 'warning' : 'error',
    body,
    applied: false,
    inForceVersion,
    fieldErrorCount: Array.isArray(refused.errors) ? refused.errors.length : 0,
  };
};

/* -------------------------------------------------------------------------- */
/* Accepted writes                                                            */
/* -------------------------------------------------------------------------- */

/** An accepted configuration write, as the page states it (Req 9.4). */
export interface SaveConfirmation {
  readonly title: string;
  readonly body: readonly string[];
  readonly appearance: 'success' | 'warning';
  readonly version: number;
  readonly editedBy: string;
}

/**
 * What a successful save says.
 *
 * The version and the editor are both stated, because they are what the audit trail will show
 * and what every Verdict from now on will carry (Req 9.4, 9.5). A failed audit append is
 * reported as exactly that — the version is already in force, and saying the save failed would
 * leave this page disagreeing with the configuration the decision path is using.
 */
export const saveConfirmation = (update: ConfigurationUpdateView): SaveConfirmation => {
  const version = typeof update.version === 'number' ? update.version : 0;
  const editedBy = typeof update.editedBy === 'string' ? update.editedBy : 'unknown';
  const body: string[] = [
    `Recorded as edited by ${editedBy}. Every verdict from now on carries configuration version ${version}.`,
  ];

  if (update.stored === false) {
    body.push(
      `An identical version was already stored, so no new version was written. Version ${version} remains in force.`,
    );
  }
  if (update.recorded === false) {
    body.push(
      'The configuration-change entry could not be appended to the audit trail. The version above is in force regardless; the audit trail is missing this one change.',
    );
  }

  return {
    title: `Saved \u2014 configuration version ${version} is now in force`,
    body,
    appearance: update.recorded === false ? 'warning' : 'success',
    version,
    editedBy,
  };
};

/* -------------------------------------------------------------------------- */
/* Protected areas                                                            */
/* -------------------------------------------------------------------------- */

export interface ProtectedAreaStatus {
  /** `UNREADABLE` is a fault; `EMPTY` is a real, readable state. They are never merged. */
  readonly kind: 'UNREADABLE' | 'EMPTY' | 'LIST';
  readonly label: string;
  readonly message: string;
  readonly globs: readonly string[];
  /** True only when the stored document was readable and genuinely held no patterns. */
  readonly claimsEmptyList: boolean;
  /** False while the document is unreadable: a replace would overwrite patterns nobody can see. */
  readonly allowsReplace: boolean;
  readonly appearance: 'error' | 'information' | 'success';
}

/**
 * What the protected-areas list is, and whether the page is entitled to say so.
 *
 * `protectedAreasReadable: false` means the stored document is malformed or could not be fetched.
 * The resolver returns an empty `globs` alongside it, and rendering that as "nothing is protected"
 * would invert a safety control: an admin reading "None" would conclude no path is protected,
 * when in fact the app does not know which paths are. So the unreadable case gets its own kind,
 * its own wording, and no replace control.
 */
export const protectedAreasStatus = (view: AdminConfigurationView): ProtectedAreaStatus => {
  const globs = view.protectedAreas?.globs ?? [];

  if (view.protectedAreasReadable === false) {
    return {
      kind: 'UNREADABLE',
      label: 'Not readable',
      message:
        'The stored protected areas could not be read, so this list is not authoritative. It is not a statement that no path is protected \u2014 the app cannot currently tell which paths are.',
      globs,
      claimsEmptyList: false,
      allowsReplace: false,
      appearance: 'error',
    };
  }

  if (globs.length === 0) {
    return {
      kind: 'EMPTY',
      label: 'No admin-defined patterns',
      message:
        'No protected path patterns are configured. The app\u2019s own policy files and Intent_Contracts remain protected regardless of this list.',
      globs,
      claimsEmptyList: true,
      allowsReplace: true,
      appearance: 'information',
    };
  }

  return {
    kind: 'LIST',
    label: `${formatCount(globs.length)} protected path pattern${globs.length === 1 ? '' : 's'}`,
    message:
      'Changes touching these paths require at least an approval request. The app\u2019s own policy files and Intent_Contracts are protected in addition to this list.',
    globs,
    claimsEmptyList: false,
    allowsReplace: true,
    appearance: 'success',
  };
};

/* -------------------------------------------------------------------------- */
/* Page-level notices                                                         */
/* -------------------------------------------------------------------------- */

export interface AdminAlert {
  readonly id: string;
  readonly appearance: 'error' | 'warning' | 'information' | 'success';
  readonly title: string;
  readonly body: readonly string[];
}

/** One stored version that exists and is not being used (Req 9.3). */
export interface RejectedVersionNotice {
  readonly version: number;
  readonly fields: readonly string[];
  readonly summary: string;
  readonly messages: readonly string[];
}

/**
 * Stored configuration versions that failed validation and are therefore not in force.
 *
 * The resolver reports these because the repository walked back past them to find a version that
 * still validates. Newest first, with the offending field names: a `STUB` coverage provider that
 * survived a promotion to production shows up here as a version number, and the admin needs to
 * see that rather than wonder why their last edit appears to have had no effect.
 */
export const rejectedVersionNotices = (
  view: AdminConfigurationView,
): readonly RejectedVersionNotice[] => {
  const rejectedVersions: readonly RejectedConfiguration[] = view.rejectedVersions ?? [];

  return rejectedVersions.map((rejected) => {
    const errors: readonly ConfigValidationError[] = rejected.errors ?? [];
    const fields = [...new Set(errors.map((error) => error.field))];
    return {
      version: rejected.version,
      fields,
      summary:
        fields.length === 0
          ? `Stored version ${rejected.version} failed validation and is not in use.`
          : `Stored version ${rejected.version} failed validation and is not in use: ${fields.join(', ')}.`,
      messages: errors.map((error) => `${error.field}: ${error.message}`),
    };
  });
};

/** Loosely keyed so an area this build has no wording for still produces a titled alert. */
const WARNING_TITLES: Readonly<Record<string, string>> = {
  CONFIGURATION: 'Configuration',
  POLICY_RULES: 'Policy rules',
  PROTECTED_AREAS: 'Protected areas',
  SPEND: 'LLM spend',
};

const warningAlerts = (warnings: readonly AdminWarning[], prefix: string): readonly AdminAlert[] =>
  warnings.map((warning, index) => ({
    id: `${prefix}-warning-${index}`,
    appearance: 'warning' as const,
    title: `${WARNING_TITLES[warning.area] ?? 'Configuration'}: attention needed`,
    body:
      warning.detail === undefined
        ? [warning.message]
        : [warning.message, `Failure category: ${warning.detail}.`],
  }));

/**
 * Everything the page must say about the state it loaded, before any form is shown.
 *
 * Ordered by how much it changes what the admin should do: a stored version that is not being
 * used, and an unreadable protected-areas document, both mean the page is not showing the whole
 * truth about what is enforced, so they come first.
 */
export const configurationAlerts = (view: AdminConfigurationView): readonly AdminAlert[] => {
  const alerts: AdminAlert[] = [];
  const rejected = rejectedVersionNotices(view);

  if (rejected.length > 0) {
    alerts.push({
      id: 'rejected-versions',
      appearance: 'warning',
      title: `${formatCount(rejected.length)} stored configuration version${rejected.length === 1 ? '' : 's'} failed validation and ${rejected.length === 1 ? 'is' : 'are'} not in use`,
      body: [
        `Version ${view.configuration.version} is the newest stored version that still validates, and it is the one deciding verdicts.`,
        ...rejected.map((notice) => notice.summary),
        'Re-save the affected settings from this page to mint a version that validates.',
      ],
    });
  }

  if (view.protectedAreasReadable === false) {
    const status = protectedAreasStatus(view);
    alerts.push({
      id: 'protected-areas-unreadable',
      appearance: 'error',
      title: 'The protected areas document could not be read',
      body: [status.message, 'Editing protected areas is disabled until it can be read again.'],
    });
  }

  if ((view.rejectedPolicyRules ?? []).length > 0) {
    alerts.push({
      id: 'rejected-policy-rules',
      appearance: 'warning',
      title: `${formatCount(view.rejectedPolicyRules.length)} stored policy rule${view.rejectedPolicyRules.length === 1 ? '' : 's'} could not be read and ${view.rejectedPolicyRules.length === 1 ? 'is' : 'are'} not being enforced`,
      body: view.rejectedPolicyRules.map((rejectedRule) => {
        const id = rejectedRule.id === null ? 'an unreadable rule' : `rule "${rejectedRule.id}"`;
        const messages = (rejectedRule.errors ?? [])
          .map((error) => `${error.field}: ${error.message}`)
          .join('; ');
        return messages === '' ? `${id} could not be read.` : `${id}: ${messages}.`;
      }),
    });
  }

  if (view.stored === false) {
    alerts.push({
      id: 'not-stored',
      appearance: 'warning',
      title: 'The configuration in force is not stored',
      body: [
        'The values below are the install-time defaults, held in memory rather than read from storage. Save them to store version 1.',
      ],
    });
  }

  if (view.initialized === true) {
    alerts.push({
      id: 'initialized',
      appearance: 'information',
      title: 'The install-time default configuration was stored as version 1',
      body: [
        'This installation had no stored configuration, so the defaults were written on this read (Req 9.6).',
      ],
    });
  }

  return [...alerts, ...warningAlerts(view.warnings ?? [], 'configuration')];
};

export const spendAlerts = (usage: SpendUsageView): readonly AdminAlert[] =>
  warningAlerts(usage.warnings ?? [], 'spend');

/* -------------------------------------------------------------------------- */
/* Tables                                                                     */
/* -------------------------------------------------------------------------- */

export interface PolicyRuleRow {
  readonly id: string;
  readonly pattern: string;
  readonly action: string;
  readonly scope: string;
  /** The accessible name of the row's remove control. */
  readonly removeLabel: string;
}

export const policyRuleRows = (rules: readonly PolicyRule[]): readonly PolicyRuleRow[] =>
  rules.map((rule) => {
    const parts = [
      rule.scope?.projectKey === undefined ? 'every project' : `project ${rule.scope.projectKey}`,
      rule.scope?.authorshipType === undefined
        ? 'any authorship'
        : `${rule.scope.authorshipType} authorship`,
    ];
    return {
      id: rule.id,
      pattern: rule.pattern,
      action: rule.action,
      scope: parts.join(', '),
      removeLabel: `Remove policy rule ${rule.id}`,
    };
  });

export interface SpendRow {
  readonly key: string;
  readonly measure: string;
  readonly value: string;
}

/**
 * The spend panel, including the bound the enforced budget actually has.
 *
 * The SQL ledger applies a reservation in one conditional statement and cannot overshoot. The
 * sharded KVS fallback can lose an update inside its compare-and-set window, so the budget is
 * enforced to within `shards × maxReservationUsd`. Showing the budget without that bound would
 * present a soft limit as a hard one.
 */
export const spendRows = (usage: SpendUsageView): readonly SpendRow[] => {
  const summary = usage.summary;
  const byInstall: Readonly<Record<string, number>> = summary?.callsTodayByInstall ?? {};
  const calls = Object.values(byInstall).reduce(
    (total, value) => total + (typeof value === 'number' ? value : 0),
    0,
  );

  return [
    {
      key: 'month-to-date',
      measure: `Month to date (${usage.month || 'current month'})`,
      value: `${formatUsd(summary?.monthToDateUsd)} of ${formatUsd(usage.monthlyBudgetUsd)} (${formatPercentOf(summary?.monthToDateUsd, usage.monthlyBudgetUsd)})`,
    },
    {
      key: 'reserved',
      measure: 'Held by in-flight reservations',
      value: formatUsd(usage.reservedUsd),
    },
    {
      key: 'calls',
      measure: usage.day === null ? 'Calls this month' : `Calls on ${usage.day}`,
      value: `${formatCount(calls)} of ${formatCount(usage.dailyCallCap)} permitted per installation per day`,
    },
    {
      key: 'installations',
      measure: 'Installations reporting calls',
      value: formatCount(Object.keys(byInstall).length),
    },
    {
      key: 'rate-source',
      measure: 'Pricing source',
      value:
        usage.rateSource === 'LIVE'
          ? 'Live Forge LLM pricing'
          : 'Fallback rates from the configured table',
    },
    {
      key: 'counter-store',
      measure: 'Ledger',
      value:
        usage.counterStore === 'SQL'
          ? `${formatBucketLabel(usage.counterStore)}, one conditional statement per reservation`
          : `${formatBucketLabel(usage.counterStore)} across ${formatCount(usage.shards)} shards`,
    },
    {
      key: 'worst-reservation',
      measure: 'Worst-case price of one reservation',
      value: usage.maxReservationUsd === null ? NONE : formatUsd(usage.maxReservationUsd),
    },
    {
      key: 'overshoot',
      measure: 'Most the budget can be exceeded by',
      value:
        usage.overshootBoundUsd === 0
          ? `${formatUsd(0)} \u2014 this ledger cannot overshoot`
          : formatUsd(usage.overshootBoundUsd),
    },
  ];
};

/** The export panel's heading text. */
export const describeExport = (generatedAt: string): string =>
  `Usage export generated ${formatInstant(generatedAt)}`;
