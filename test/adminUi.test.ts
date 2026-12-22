/**
 * Tests for the admin configuration page's view model (`static/admin/src/`, spec task 25.2).
 *
 * The page renders from `fields.ts` and `view.ts`: the field list declares every input and the
 * view model turns a resolver response into the text an admin reads. Both are pure, so what this
 * suite asserts is the thing that actually matters about this surface — not that a component
 * mounted, but that the page cannot state something false about a configuration that decides
 * every Verdict.
 *
 * Four of those statements would be actively dangerous, and each has a test here:
 *
 * - a rejected submission rendered as though some of it applied;
 * - a stored configuration version that failed validation passing unmentioned;
 * - an unreadable Protected_Areas document rendered as "nothing is protected";
 * - `AUTHORITY_UNRESOLVED` — "we could not establish that you administer this project" —
 *   rendered as anything other than a refusal.
 *
 * Where a test needs validation errors it calls the real `validateConfiguration` and
 * `applyConfigUpdate` from `src/core/config` rather than hand-writing error objects, so what is
 * asserted is that the page renders the messages the backend actually emits — including the one
 * a `STUB` coverage provider produces in production.
 *
 * `@forge/bridge` is mocked and asserted never to be called: the whole view model is a pure
 * function of a response that has already arrived.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyConfigUpdate,
  defaultConfiguration,
  validateConfiguration,
} from '../src/core/config';
import type { ConfigValidationError, SubmittedConfiguration } from '../src/core/config';
import type { DriftConfiguration } from '../src/core/types';
import type {
  AdminConfigurationView as ResolverConfigurationView,
  AdminRefused as ResolverRefused,
  ConfigurationUpdateView as ResolverUpdateView,
  SpendUsageView as ResolverSpendUsageView,
} from '../src/surfaces/admin/resolver';

import {
  ALL_FIELD_SPECS,
  AUTHORITY_FIELD,
  CONFIG_FIELDS,
  CONFIG_GROUPS,
  POLICY_FIELDS,
  PROTECTED_AREAS_FIELD,
  REGISTERED_AGENTS_FIELD,
  displayValue,
  draftFromConfiguration,
  errorIdOf,
  inputIdOf,
  labelIdOf,
  linesOf,
  parseRateTable,
  submissionFromDraft,
} from '../static/admin/src/fields';
import {
  asAdminResult,
  bindInput,
  buildFieldRows,
  changedRows,
  configurationAlerts,
  errorsForSpec,
  policyRuleRows,
  protectedAreasStatus,
  rejectedVersionNotices,
  saveConfirmation,
  spendRows,
  summariseRefusal,
  unmappedErrors,
} from '../static/admin/src/view';
import type {
  AdminConfigurationView,
  AdminRefused,
  ConfigurationUpdateView,
  SpendUsageView,
} from '../static/admin/src/types';

/** The page never calls the bridge from its view model; a call here is a failed test. */
const invoke = vi.fn(async () => {
  throw new Error('the admin view model must not call the resolver');
});

vi.mock('@forge/bridge', () => ({ invoke }));

beforeEach(() => {
  invoke.mockClear();
});

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const ADMIN = 'acct-admin-1';

const configurationOf = (overrides: Partial<DriftConfiguration> = {}): DriftConfiguration => ({
  ...defaultConfiguration(ADMIN),
  version: 7,
  ...overrides,
});

const viewOf = (overrides: Partial<AdminConfigurationView> = {}): AdminConfigurationView => ({
  environment: 'production',
  configuration: configurationOf(),
  stored: true,
  initialized: false,
  rejectedVersions: [],
  policyRules: [],
  rejectedPolicyRules: [],
  protectedAreas: { globs: [] },
  protectedAreasReadable: true,
  registeredAgents: [],
  warnings: [],
  ...overrides,
});

const refusedOf = (overrides: Partial<AdminRefused> = {}): AdminRefused => ({
  ok: false,
  reason: 'VALIDATION_FAILED',
  message: 'the submitted configuration was rejected',
  errors: [],
  ...overrides,
});

/** The real field errors a `STUB` coverage provider produces when the environment is production. */
const stubInProductionErrors = (): readonly ConfigValidationError[] =>
  validateConfiguration(configurationOf({ coverageProvider: 'STUB' }), 'production');

/* -------------------------------------------------------------------------- */
/* The mirror of the resolver's response shape                                */
/* -------------------------------------------------------------------------- */

describe('the UI types mirror the resolver response (Req 9.1)', () => {
  it('accepts a resolver AdminConfigurationView as the mirrored type', () => {
    const fromResolver: ResolverConfigurationView = {
      environment: 'production',
      configuration: defaultConfiguration(ADMIN),
      stored: true,
      initialized: false,
      rejectedVersions: [{ version: 8, errors: [{ field: 'askThreshold', message: 'too high' }] }],
      policyRules: [{ id: 'deny-infra', pattern: 'infra/**', action: 'DENY' }],
      rejectedPolicyRules: [{ id: null, errors: [{ field: 'rule', message: 'unreadable' }] }],
      protectedAreas: { globs: ['infra/**'] },
      protectedAreasReadable: false,
      registeredAgents: ['acct-agent-1'],
      warnings: [{ area: 'PROTECTED_AREAS', message: 'unreadable', detail: 'DECODE' }],
    };

    // Assignment is the assertion: a backend field that changed type or disappeared breaks
    // `npm run build` here rather than rendering as `undefined` on the page.
    const mirrored: AdminConfigurationView = fromResolver;
    expect(mirrored.rejectedVersions).toHaveLength(1);
    expect(mirrored.protectedAreasReadable).toBe(false);
  });

  it('accepts a resolver ConfigurationUpdateView, SpendUsageView, and refusal', () => {
    const update: ResolverUpdateView = {
      configuration: defaultConfiguration(ADMIN),
      version: 12,
      editedBy: ADMIN,
      stored: true,
      recorded: true,
    };
    const spend: ResolverSpendUsageView = {
      environment: 'production',
      month: '2026-02',
      day: '2026-02-14',
      summary: {
        monthToDateUsd: 3.5,
        reservedUsd: 0.25,
        budgetUsd: 15,
        callsTodayByInstall: { 'install-1': 12 },
        rateSource: 'STATIC',
      },
      reservedUsd: 0.25,
      rateSource: 'STATIC',
      monthlyBudgetUsd: 15,
      dailyCallCap: 200,
      counterStore: 'KVS_SHARDED',
      shards: 4,
      maxReservationUsd: 0.0023,
      overshootBoundUsd: 0.0092,
      warnings: [],
    };
    const refusal: ResolverRefused = {
      ok: false,
      reason: 'AUTHORITY_UNRESOLVED',
      message: 'the administration check could not be completed',
      errors: [],
      detail: 'NO_REFERENCE',
    };

    const mirroredUpdate: ConfigurationUpdateView = update;
    const mirroredSpend: SpendUsageView = spend;
    const mirroredRefusal: AdminRefused = refusal;

    expect(mirroredUpdate.version).toBe(12);
    expect(mirroredSpend.counterStore).toBe('KVS_SHARDED');
    expect(mirroredRefusal.reason).toBe('AUTHORITY_UNRESOLVED');
  });
});

/* -------------------------------------------------------------------------- */
/* Accessibility                                                              */
/* -------------------------------------------------------------------------- */

describe('every input is labelled and every error is announced with its field', () => {
  it('gives each field spec a non-empty visible label, help text, and a unique id', () => {
    expect(ALL_FIELD_SPECS.length).toBeGreaterThan(20);

    const unlabelled = ALL_FIELD_SPECS.filter((spec) => spec.label.trim() === '');
    expect(unlabelled).toEqual([]);

    const unexplained = ALL_FIELD_SPECS.filter((spec) => spec.help.trim() === '');
    expect(unexplained).toEqual([]);

    const ids = ALL_FIELD_SPECS.map((spec) => inputIdOf(spec));
    expect(new Set(ids).size).toBe(ids.length);

    // Label, help, and error ids are derived, so they are unique and distinct by construction.
    for (const spec of ALL_FIELD_SPECS) {
      expect(labelIdOf(spec)).not.toBe(inputIdOf(spec));
      expect(errorIdOf(spec)).not.toBe(labelIdOf(spec));
    }
  });

  it('names a field by its label alone when valid, and by label plus error when rejected', () => {
    for (const spec of ALL_FIELD_SPECS) {
      const clean = bindInput(spec, 'value', []);
      expect(clean.errorId).toBeNull();
      expect(clean.invalid).toBe(false);
      expect(clean.labelledBy).toBe(labelIdOf(spec));

      const field = spec.errorFields[0] as string;
      const rejected = bindInput(spec, 'value', [{ field, message: 'not acceptable' }]);
      expect(rejected.invalid).toBe(true);
      expect(rejected.errorId).toBe(errorIdOf(spec));
      // The error id is part of the field's accessible name, so the message is read with it.
      expect(rejected.labelledBy).toBe(`${labelIdOf(spec)} ${errorIdOf(spec)}`);
      expect(rejected.errors).toEqual(['not acceptable']);
    }
  });

  it('declares every field spec under a section the page renders', () => {
    const configGroups = new Set(CONFIG_FIELDS.map((spec) => spec.group));
    for (const group of configGroups) {
      expect(CONFIG_GROUPS).toContain(group);
    }
  });

  it('states booleans and lists as words rather than as a switch position or an empty box', () => {
    const toggles = CONFIG_FIELDS.filter((spec) => spec.kind === 'BOOLEAN');
    expect(toggles.length).toBeGreaterThan(0);

    for (const spec of toggles) {
      expect(spec.booleanLabels?.on).toBeTruthy();
      expect(spec.booleanLabels?.off).toBeTruthy();
      expect(displayValue(spec, 'true')).toBe(spec.booleanLabels?.on);
      expect(displayValue(spec, 'false')).toBe(spec.booleanLabels?.off);
    }

    const multi = CONFIG_FIELDS.find((spec) => spec.kind === 'MULTI');
    expect(multi).toBeDefined();
    expect(displayValue(multi!, '')).toBe('None');
    expect(displayValue(multi!, 'scope,blast')).toBe('scope, blast');
  });

  it('renders every input in index.tsx with an id and a labelling mechanism', () => {
    const source = readFileSync(
      resolve(__dirname, '../static/admin/src/index.tsx'),
      'utf8',
    );

    const tags = [
      ...source.matchAll(/<(Textfield|TextArea|Select|Checkbox|Toggle)\b([\s\S]*?)\/>/g),
    ];
    expect(tags.length).toBeGreaterThan(0);

    const unbound = tags
      .filter(([, , attributes = '']) => !/\b(id|inputId)=[{"]/.test(attributes))
      .map(([, name]) => name);
    expect(unbound).toEqual([]);

    const unnamed = tags
      .filter(([, , attributes = '']) => !/\b(aria-labelledby|label|inputId)=[{"]/.test(attributes))
      .map(([, name]) => name);
    expect(unnamed).toEqual([]);

    // Every `Label` points at a control, and the shared control binds the spec's input id.
    const labels = [...source.matchAll(/<Label\b([\s\S]*?)>/g)];
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.filter(([, attributes = '']) => !/labelFor=[{"]/.test(attributes))).toEqual([]);
    expect(source).toContain('labelFor={inputId}');
    expect(source).toContain('labelFor={binding.inputId}');

    // Interactive controls carry text, so no action is identified by an icon or colour alone.
    expect(source).not.toMatch(/<Button[^>]*\/>/);
  });
});

/* -------------------------------------------------------------------------- */
/* Rejected submissions                                                       */
/* -------------------------------------------------------------------------- */

describe('a rejected configuration is shown per field with the last valid version still in force (Req 9.3)', () => {
  it('places each validation error on the input that caused it', () => {
    const inForce = configurationOf();
    const draft = { ...draftFromConfiguration(inForce), askThreshold: '0.9' };
    const errors: readonly ConfigValidationError[] = [
      { field: 'askThreshold', message: 'askThreshold must be below blockThreshold' },
      { field: 'weights', message: 'at least one weight must be positive' },
    ];

    const rows = buildFieldRows(inForce, draft, errors);
    const ask = rows.find((candidate) => candidate.spec.key === 'askThreshold');
    const block = rows.find((candidate) => candidate.spec.key === 'blockThreshold');

    expect(ask?.errors).toEqual(['askThreshold must be below blockThreshold']);
    expect(ask?.invalid).toBe(true);
    expect(ask?.errorId).toBe(errorIdOf(ask!.spec));
    expect(block?.errors).toEqual([]);
    expect(block?.invalid).toBe(false);

    // A `weights` error is about the set, so every weight input carries it.
    const weightRows = rows.filter((candidate) => candidate.spec.group === 'Scoring weights');
    expect(weightRows).toHaveLength(3);
    for (const weightRow of weightRows) {
      expect(weightRow.errors).toEqual(['at least one weight must be positive']);
    }
  });

  it('keeps the version in force visible beside the value that was rejected', () => {
    const inForce = configurationOf({ askThreshold: 0.4, blockThreshold: 0.75 });
    const draft = { ...draftFromConfiguration(inForce), askThreshold: '0.95' };

    const rows = buildFieldRows(inForce, draft, [
      { field: 'askThreshold', message: 'askThreshold must be below blockThreshold' },
    ]);
    const ask = rows.find((candidate) => candidate.spec.key === 'askThreshold');

    expect(ask?.currentValue).toBe('0.4');
    expect(ask?.currentText).toBe('0.4');
    expect(ask?.proposedText).toBe('0.95');
    expect(ask?.changed).toBe(true);

    // Only the edited field reads as changed; the rest still show the version in force.
    expect(changedRows(rows).map((candidate) => candidate.spec.key)).toEqual(['askThreshold']);
  });

  it('never describes a rejected write as applied, and names the version still deciding verdicts', () => {
    const inForce = configurationOf({ version: 7 });
    const rejected = applyConfigUpdate(
      inForce,
      { ...inForce, askThreshold: 0.9 } as SubmittedConfiguration,
      ADMIN,
      'production',
    );
    expect(rejected.accepted).toBe(false);

    const notice = summariseRefusal(
      refusedOf({ errors: rejected.errors, inForce: rejected.configuration }),
    );

    expect(notice.applied).toBe(false);
    expect(notice.title).toMatch(/^Nothing was saved/);
    expect(notice.inForceVersion).toBe(7);
    expect(notice.body.join(' ')).toContain(
      'Configuration version 7 is unchanged and is still the version deciding verdicts',
    );
    expect(notice.body.join(' ')).toContain('one immutable version or not at all');
    expect(notice.fieldErrorCount).toBe(rejected.errors.length);

    // Nothing in the wording suggests a partial apply.
    expect(notice.title.toLowerCase()).not.toContain('partially');
    expect(notice.body.join(' ').toLowerCase()).not.toContain('some settings were saved');
  });

  it('surfaces a rejected field that has no input on this page rather than dropping it', () => {
    const errors: readonly ConfigValidationError[] = [
      { field: 'askThreshold', message: 'out of range' },
      { field: 'configuration', message: 'configuration must be an object' },
    ];

    const stray = unmappedErrors(errors, CONFIG_FIELDS);
    expect(stray.map((error) => error.field)).toEqual(['configuration']);
  });

  it('maps every error the real validator produces to an input on the form', () => {
    // A configuration broken in many places at once: if validation grows a field this form does
    // not offer, this is where it shows up.
    const broken = configurationOf({
      weights: { scope: -1, criteria: 0, blast: 0 },
      askThreshold: 0.9,
      blockThreshold: 0.5,
      calibrationMinimum: -3,
      decisionBudgetMs: 0,
      panelBudgetMs: 90_000,
      actionBudgetMs: 0,
      coverageShare: 4,
      approvalExpiryMs: 0,
      coverageProvider: 'STUB',
      forgeLlmDefaultModel: '',
      forgeLlmEscalationModel: '',
      escalationCriteriaCount: -1,
      escalationCriteriaTokens: -1,
      detAddressedThreshold: 0.1,
      detPartialThreshold: 0.5,
      llmMonthlyBudgetUsd: -1,
      llmDailyCallCapPerInstall: -1,
      llmMaxInputTokens: 0,
      llmMaxOutputTokens: 0,
      llmRateCacheTtlMs: 0,
      llmReservationTtlMs: 0,
      authorshipUpliftPerMarker: -1,
      blastRadiusTeamFloor: -1,
      blastRadiusSaturation: { teamK: 0, depK: 0 },
    });

    const errors = validateConfiguration(broken, 'production');
    expect(errors.length).toBeGreaterThan(10);
    expect(unmappedErrors(errors, CONFIG_FIELDS)).toEqual([]);
  });

  it('renders STUB coverage in production as an error on the coverage provider field', () => {
    const errors = stubInProductionErrors();
    const coverageMessages = errors
      .filter((error) => error.field === 'coverageProvider')
      .map((error) => error.message);
    expect(coverageMessages.length).toBeGreaterThan(0);

    const inForce = configurationOf();
    const draft = { ...draftFromConfiguration(inForce), coverageProvider: 'STUB' };
    const rows = buildFieldRows(inForce, draft, errors);
    const provider = rows.find((candidate) => candidate.spec.key === 'coverageProvider');

    // The STUB rejection is an ordinary field error, rendered on its own input like any other.
    expect(provider?.invalid).toBe(true);
    expect(provider?.errors).toEqual(coverageMessages);
    expect(provider?.errorId).toBe(errorIdOf(provider!.spec));
    expect(provider?.currentText).toBe('FORGE_LLM');
    expect(provider?.proposedText).toBe('STUB');
    expect(provider?.changed).toBe(true);

    const spec = CONFIG_FIELDS.find((candidate) => candidate.key === 'coverageProvider');
    expect(errorsForSpec(spec!, errors)).toEqual(coverageMessages);
  });
});

/* -------------------------------------------------------------------------- */
/* Authority                                                                  */
/* -------------------------------------------------------------------------- */

describe('authority is asked for, and an unresolved check is a refusal (Req 9.1)', () => {
  it('offers a visible, labelled, required input for the reference work item key', () => {
    expect(AUTHORITY_FIELD.label.trim()).not.toBe('');
    expect(AUTHORITY_FIELD.isRequired).toBe(true);
    expect(AUTHORITY_FIELD.kind).toBe('TEXT');
    expect(AUTHORITY_FIELD.help).toMatch(/administration permission/i);
    expect(ALL_FIELD_SPECS).toContain(AUTHORITY_FIELD);

    const binding = bindInput(AUTHORITY_FIELD, '');
    expect(binding.inputId).toBe(inputIdOf(AUTHORITY_FIELD));
    expect(binding.labelId).toBe(labelIdOf(AUTHORITY_FIELD));
    expect(binding.labelledBy).toBe(labelIdOf(AUTHORITY_FIELD));
  });

  it('renders AUTHORITY_UNRESOLVED as "could not confirm you are an administrator", never as success', () => {
    const notice = summariseRefusal(
      refusedOf({
        reason: 'AUTHORITY_UNRESOLVED',
        message: 'the administration check could not be completed',
        detail: 'NO_REFERENCE',
      }),
    );

    expect(notice.applied).toBe(false);
    expect(notice.appearance).toBe('error');
    expect(notice.title).toContain('we could not confirm you are a project administrator');
    expect(notice.title).toMatch(/^Nothing was saved/);
    expect(notice.body.join(' ')).toContain('never treated as permission');
    expect(notice.body.join(' ')).toContain('No reference work item key was supplied');

    const wording = `${notice.title} ${notice.body.join(' ')}`.toLowerCase();
    expect(wording).not.toContain('saved successfully');
    expect(wording).not.toContain('approved');
  });

  it('distinguishes a denial from an unresolved check', () => {
    const denied = summariseRefusal(refusedOf({ reason: 'NOT_AUTHORIZED', errors: [] }));
    expect(denied.title).toContain('you do not administer this project');
    expect(denied.applied).toBe(false);

    const unresolved = summariseRefusal(refusedOf({ reason: 'AUTHORITY_UNRESOLVED', errors: [] }));
    expect(unresolved.title).not.toBe(denied.title);
  });

  it('still refuses when the reason is one this build has no wording for', () => {
    const notice = summariseRefusal(
      refusedOf({ reason: 'SOMETHING_NEW' as AdminRefused['reason'] }),
    );
    expect(notice.applied).toBe(false);
    expect(notice.title).toMatch(/^Nothing was saved/);
  });
});

/* -------------------------------------------------------------------------- */
/* Rejected stored versions                                                   */
/* -------------------------------------------------------------------------- */

describe('a stored version that failed validation is surfaced, not used silently (Req 9.3)', () => {
  it('reports each rejected version with its number and its offending fields', () => {
    const view = viewOf({
      configuration: configurationOf({ version: 7 }),
      rejectedVersions: [
        { version: 9, errors: [{ field: 'coverageProvider', message: 'STUB is not permitted' }] },
        { version: 8, errors: [{ field: 'askThreshold', message: 'must be below block' }] },
      ],
    });

    const notices = rejectedVersionNotices(view);
    expect(notices.map((notice) => notice.version)).toEqual([9, 8]);
    expect(notices[0]?.fields).toEqual(['coverageProvider']);
    expect(notices[0]?.summary).toContain('Stored version 9 failed validation and is not in use');
    expect(notices[0]?.messages).toEqual(['coverageProvider: STUB is not permitted']);
  });

  it('raises a page-level warning naming the version in force and the versions skipped', () => {
    const view = viewOf({
      configuration: configurationOf({ version: 7 }),
      rejectedVersions: [
        { version: 8, errors: [{ field: 'coverageProvider', message: 'STUB is not permitted' }] },
      ],
      warnings: [
        {
          area: 'CONFIGURATION',
          message: '1 stored configuration version(s) failed validation and are not in use',
        },
      ],
    });

    const alerts = configurationAlerts(view);
    const rejectedAlert = alerts.find((alert) => alert.id === 'rejected-versions');

    expect(rejectedAlert).toBeDefined();
    expect(rejectedAlert?.appearance).toBe('warning');
    expect(rejectedAlert?.title).toContain('failed validation');
    expect(rejectedAlert?.title).toContain('not in use');
    expect(rejectedAlert?.body.join(' ')).toContain('Version 7');
    expect(rejectedAlert?.body.join(' ')).toContain('Stored version 8');

    // The resolver's own warning is carried too; neither replaces the other.
    expect(alerts.filter((alert) => alert.id.startsWith('configuration-warning-'))).toHaveLength(1);
  });

  it('raises no rejected-version warning when every stored version validates', () => {
    const alerts = configurationAlerts(viewOf());
    expect(alerts.find((alert) => alert.id === 'rejected-versions')).toBeUndefined();
    expect(alerts).toEqual([]);
  });

  it('reports stored policy rules that could not be read as not enforced', () => {
    const view = viewOf({
      rejectedPolicyRules: [
        { id: 'deny-infra', errors: [{ field: 'pattern', message: 'pattern has an empty group' }] },
      ],
    });

    const alert = configurationAlerts(view).find((candidate) => candidate.id === 'rejected-policy-rules');
    expect(alert?.title).toContain('not being enforced');
    expect(alert?.body.join(' ')).toContain('deny-infra');
  });
});

/* -------------------------------------------------------------------------- */
/* Protected areas                                                            */
/* -------------------------------------------------------------------------- */

describe('an unreadable Protected_Areas document is never rendered as unprotected (Req 10.2)', () => {
  it('reports an unreadable document as unreadable, not as an empty list', () => {
    const status = protectedAreasStatus(
      viewOf({ protectedAreas: { globs: [] }, protectedAreasReadable: false }),
    );

    expect(status.kind).toBe('UNREADABLE');
    expect(status.claimsEmptyList).toBe(false);
    expect(status.label).toBe('Not readable');
    expect(status.message).toContain('not authoritative');
    expect(status.message).toContain('not a statement that no path is protected');

    // The wording an admin must never see for this state.
    const wording = `${status.label} ${status.message}`.toLowerCase();
    expect(wording).not.toContain('no protected path patterns are configured');
    expect(wording).not.toContain('nothing is protected');
    expect(status.label).not.toMatch(/^none$/i);
  });

  it('withdraws the replace control while the document cannot be read', () => {
    const unreadable = protectedAreasStatus(viewOf({ protectedAreasReadable: false }));
    expect(unreadable.allowsReplace).toBe(false);

    const readable = protectedAreasStatus(viewOf({ protectedAreasReadable: true }));
    expect(readable.allowsReplace).toBe(true);
  });

  it('raises a page-level error for the unreadable document', () => {
    const alert = configurationAlerts(viewOf({ protectedAreasReadable: false })).find(
      (candidate) => candidate.id === 'protected-areas-unreadable',
    );

    expect(alert?.appearance).toBe('error');
    expect(alert?.title).toContain('could not be read');
    expect(alert?.body.join(' ')).toContain('Editing protected areas is disabled');
  });

  it('distinguishes a genuinely empty readable list, and still mentions implicit protection', () => {
    const status = protectedAreasStatus(
      viewOf({ protectedAreas: { globs: [] }, protectedAreasReadable: true }),
    );

    expect(status.kind).toBe('EMPTY');
    expect(status.claimsEmptyList).toBe(true);
    expect(status.message).toContain('Intent_Contracts remain protected');
  });

  it('counts the patterns when the list is readable and non-empty', () => {
    const status = protectedAreasStatus(
      viewOf({ protectedAreas: { globs: ['infra/**', 'src/payments/**'] } }),
    );

    expect(status.kind).toBe('LIST');
    expect(status.label).toBe('2 protected path patterns');
    expect(status.globs).toEqual(['infra/**', 'src/payments/**']);
    expect(status.claimsEmptyList).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Accepted writes                                                            */
/* -------------------------------------------------------------------------- */

describe('an accepted write states the version and the editor (Req 9.4)', () => {
  it('names the new version and the administrator recorded against it', () => {
    const accepted = applyConfigUpdate(
      configurationOf({ version: 11 }),
      { ...configurationOf(), askThreshold: 0.5 } as SubmittedConfiguration,
      ADMIN,
      'production',
    );
    expect(accepted.accepted).toBe(true);

    const confirmation = saveConfirmation({
      configuration: accepted.configuration,
      version: accepted.configuration.version,
      editedBy: accepted.configuration.editedBy,
      stored: true,
      recorded: true,
    });

    expect(confirmation.version).toBe(12);
    expect(confirmation.editedBy).toBe(ADMIN);
    expect(confirmation.title).toContain('configuration version 12 is now in force');
    expect(confirmation.body.join(' ')).toContain(`Recorded as edited by ${ADMIN}`);
    expect(confirmation.appearance).toBe('success');
  });

  it('reports a missing audit entry without claiming the save failed', () => {
    const confirmation = saveConfirmation({
      configuration: configurationOf({ version: 12 }),
      version: 12,
      editedBy: ADMIN,
      stored: true,
      recorded: false,
    });

    expect(confirmation.appearance).toBe('warning');
    expect(confirmation.title).toContain('version 12 is now in force');
    expect(confirmation.body.join(' ')).toContain('could not be appended to the audit trail');
    expect(confirmation.body.join(' ')).toContain('in force regardless');
  });

  it('says plainly when an identical version was already stored', () => {
    const confirmation = saveConfirmation({
      configuration: configurationOf({ version: 7 }),
      version: 7,
      editedBy: ADMIN,
      stored: false,
      recorded: true,
    });

    expect(confirmation.body.join(' ')).toContain('An identical version was already stored');
    expect(confirmation.body.join(' ')).toContain('Version 7 remains in force');
  });
});

/* -------------------------------------------------------------------------- */
/* Draft handling                                                             */
/* -------------------------------------------------------------------------- */

describe('the form submits what was typed and lets the backend judge it', () => {
  it('round-trips the version in force without reporting a change', () => {
    const inForce = configurationOf();
    const rows = buildFieldRows(inForce, draftFromConfiguration(inForce), []);

    expect(changedRows(rows)).toEqual([]);
    expect(rows).toHaveLength(CONFIG_FIELDS.length);
  });

  it('submits a blank or non-numeric entry as NaN so the backend names the field', () => {
    const inForce = configurationOf();
    const draft = { ...draftFromConfiguration(inForce), askThreshold: '', blockThreshold: 'abc' };

    const { configuration, localErrors } = submissionFromDraft(draft, inForce);
    expect(localErrors).toEqual([]);
    expect(Number.isNaN(configuration.askThreshold)).toBe(true);
    expect(Number.isNaN(configuration.blockThreshold)).toBe(true);

    // The real validator rejects it and names both fields, which is what the form relies on.
    const errors = validateConfiguration(
      { ...configuration, version: 8, editedBy: ADMIN } as DriftConfiguration,
      'production',
    );
    expect(errors.map((error) => error.field)).toContain('askThreshold');
    expect(unmappedErrors(errors, CONFIG_FIELDS)).toEqual([]);
  });

  it('carries the registered agent list over rather than rewriting it from the configuration form', () => {
    const inForce = configurationOf({ registeredAgentAccountIds: ['acct-agent-1'] });
    const { configuration } = submissionFromDraft(draftFromConfiguration(inForce), inForce);

    expect(configuration.registeredAgentAccountIds).toEqual(['acct-agent-1']);
  });

  it('reads the rate table as text and reports a line it cannot read without submitting it', () => {
    const good = parseRateTable('claude-haiku-5-5 = 5, 5\n\nclaude-sonnet-5 = 20, 20');
    expect(good.errors).toEqual([]);
    expect(good.rates).toEqual({
      'claude-haiku-5-5': { inCreditsPer1M: 5, outCreditsPer1M: 5 },
      'claude-sonnet-5': { inCreditsPer1M: 20, outCreditsPer1M: 20 },
    });

    const bad = parseRateTable('claude-haiku-5-5 5 5');
    expect(bad.errors).toHaveLength(1);
    expect(bad.errors[0]?.field).toBe('llmStaticRates');
    expect(bad.errors[0]?.message).toContain('line 1');

    const inForce = configurationOf();
    const draft = { ...draftFromConfiguration(inForce), llmStaticRates: 'nonsense' };
    expect(submissionFromDraft(draft, inForce).localErrors).toHaveLength(1);
  });

  it('reads one account id or glob per line, trimmed, blanks dropped', () => {
    expect(linesOf(' acct-1 \n\n acct-2\n')).toEqual(['acct-1', 'acct-2']);
    expect(linesOf('')).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Tables and transport                                                       */
/* -------------------------------------------------------------------------- */

describe('tables and transport', () => {
  it('gives every policy rule row a control that names its own subject', () => {
    const rows = policyRuleRows([
      { id: 'deny-infra', pattern: 'infra/**', action: 'DENY' },
      {
        id: 'ask-payments',
        pattern: 'src/payments/**',
        action: 'REQUIRE_APPROVAL',
        scope: { projectKey: 'IDG', authorshipType: 'AGENT' },
      },
    ]);

    expect(rows[0]?.removeLabel).toBe('Remove policy rule deny-infra');
    expect(rows[0]?.scope).toBe('every project, any authorship');
    expect(rows[1]?.scope).toBe('project IDG, AGENT authorship');
    expect(rows[1]?.removeLabel).toBe('Remove policy rule ask-payments');
  });

  it('shows the budget with the amount it can actually be exceeded by', () => {
    const sharded = spendRows({
      environment: 'production',
      month: '2026-02',
      day: '2026-02-14',
      summary: {
        monthToDateUsd: 3,
        reservedUsd: 0.5,
        budgetUsd: 15,
        callsTodayByInstall: { 'install-1': 10, 'install-2': 5 },
        rateSource: 'STATIC',
      },
      reservedUsd: 0.5,
      rateSource: 'STATIC',
      monthlyBudgetUsd: 15,
      dailyCallCap: 200,
      counterStore: 'KVS_SHARDED',
      shards: 4,
      maxReservationUsd: 0.002,
      overshootBoundUsd: 0.008,
      warnings: [],
    });

    const byKey = new Map(sharded.map((entry) => [entry.key, entry.value]));
    expect(byKey.get('month-to-date')).toBe('$3.00 of $15.00 (20.0%)');
    expect(byKey.get('calls')).toContain('15 of 200');
    expect(byKey.get('installations')).toBe('2');
    expect(byKey.get('overshoot')).toBe('$0.01');
    expect(byKey.get('counter-store')).toContain('4 shards');

    const sqlRows = spendRows({
      environment: 'production',
      month: '2026-02',
      day: null,
      summary: {
        monthToDateUsd: 0,
        reservedUsd: 0,
        budgetUsd: 15,
        callsTodayByInstall: {},
        rateSource: 'LIVE',
      },
      reservedUsd: 0,
      rateSource: 'LIVE',
      monthlyBudgetUsd: 15,
      dailyCallCap: 200,
      counterStore: 'SQL',
      shards: 1,
      maxReservationUsd: null,
      overshootBoundUsd: 0,
      warnings: [],
    });

    const sqlByKey = new Map(sqlRows.map((entry) => [entry.key, entry.value]));
    expect(sqlByKey.get('overshoot')).toContain('cannot overshoot');
    expect(sqlByKey.get('worst-reservation')).toBe('None');
    expect(sqlByKey.get('calls')).toContain('0 of 200');
  });

  it('refuses to read a response shape it does not recognise', () => {
    expect(asAdminResult({ ok: true, data: { version: 1 } })).toEqual({
      ok: true,
      data: { version: 1 },
    });
    expect(asAdminResult({ body: { ok: false, reason: 'NOT_AUTHORIZED' } })).toEqual({
      ok: false,
      reason: 'NOT_AUTHORIZED',
    });
    expect(asAdminResult(null)).toBeNull();
    expect(asAdminResult({ version: 1 })).toBeNull();
    expect(asAdminResult('ok')).toBeNull();
  });

  it('derives the whole page without calling the resolver', () => {
    const view = viewOf({
      rejectedVersions: [{ version: 8, errors: [{ field: 'weights', message: 'invalid' }] }],
      policyRules: [{ id: 'deny-infra', pattern: 'infra/**', action: 'DENY' }],
      protectedAreasReadable: false,
    });

    configurationAlerts(view);
    protectedAreasStatus(view);
    policyRuleRows(view.policyRules);
    buildFieldRows(view.configuration, draftFromConfiguration(view.configuration), []);
    for (const spec of [
      ...POLICY_FIELDS,
      REGISTERED_AGENTS_FIELD,
      PROTECTED_AREAS_FIELD,
      AUTHORITY_FIELD,
    ]) {
      bindInput(spec, '');
    }

    expect(invoke).not.toHaveBeenCalled();
  });
});
