/**
 * UI Kit entry point for the `idg-admin` module (`jira:adminPage`) — the Drift_Configuration,
 * Policy_Rule, Protected_Area, and registered-agent editor (Req 9.1–9.4, 9.6).
 *
 * The page renders what `src/surfaces/admin/resolver.ts` returned, and nothing else. It does not
 * validate a field, number a version, record an editor, or compute a spend figure; every such
 * answer already exists in the pure core and the repository, and a second opinion formed here
 * could disagree with the configuration the decision path is actually using.
 *
 * ## This page edits the thing that decides
 *
 * Weights, thresholds, budgets, the coverage provider, and the spend caps are read on the path
 * that produces a Verdict. Three consequences shape the whole layout:
 *
 * - **Every change is shown against what it replaces.** Each field renders the value in force
 *   beside the value proposed, with a "Changed" label on the ones that differ, and the save
 *   control is preceded by a summary of exactly those fields. A bare `0.4` in a box says nothing
 *   about what crossing it will now do.
 * - **A refusal never reads as a partial apply.** A rejected submission stores nothing. The page
 *   leads with "Nothing was saved", puts each message on the input that caused it, and names the
 *   version still deciding verdicts (Req 9.3). `AUTHORITY_UNRESOLVED` is rendered as
 *   "we could not confirm you are a project administrator" — a refusal, never a pass.
 * - **An unreadable safety list is not an empty one.** When the Protected_Areas document cannot
 *   be read, the page says so and withdraws the replace control rather than showing "None",
 *   which an admin would reasonably read as "no path is protected".
 *
 * ## The reference work item
 *
 * Authority is established by asking Jira about the caller's permissions on an *issue*, so every
 * write carries a work item key. The page asks for it in a labelled, required input next to the
 * save controls instead of guessing one: a guessed key produces a refusal the admin cannot
 * explain, and this is not a surface where "probably fine" is an acceptable direction to err in.
 *
 * ## Accessibility
 *
 * Every input is rendered through {@link FieldControl} from a {@link FieldSpec}, which is what
 * makes the guarantees checkable rather than aspirational: the spec carries the visible label,
 * and `view.ts` derives the input id, the label id, and the error id from it. A rejected field is
 * marked `isInvalid` *and* `aria-invalid`, and its message is both bound to the input through
 * `aria-labelledby` and rendered as a second `Label` for the same input, so the error is
 * announced with the field rather than as loose text above it. Nothing is conveyed by colour
 * alone: every lozenge and section message carries its own words, booleans render as
 * "Enabled"/"Disabled" rather than a switch position, and every error line is prefixed "Error:".
 * Tables carry a caption, and each row control names its own subject ("Remove policy rule X").
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Checkbox,
  DynamicTable,
  ErrorMessage,
  Heading,
  HelperMessage,
  Inline,
  Label,
  Lozenge,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Text,
  TextArea,
  Textfield,
  Toggle,
} from '@forge/react';
import { invoke } from '@forge/bridge';

import {
  ALL_FIELD_SPECS,
  AUTHORITY_FIELD,
  CONFIG_FIELDS,
  CONFIG_GROUPS,
  GROUP_AGENTS,
  GROUP_POLICY,
  GROUP_PROTECTED,
  GROUP_SPEND_PANEL,
  POLICY_FIELDS,
  PROTECTED_AREAS_FIELD,
  REGISTERED_AGENTS_FIELD,
  SPEND_DAY_FIELD,
  SPEND_MONTH_FIELD,
  draftFromConfiguration,
  linesOf,
  submissionFromDraft,
  type ConfigDraft,
  type FieldSpec,
} from './fields';
import { formatBucketLabel, formatCount } from './format';
import {
  asAdminResult,
  bindInput,
  buildFieldRows,
  changedRows,
  configurationAlerts,
  describeExport,
  policyRuleRows,
  protectedAreasStatus,
  saveConfirmation,
  spendAlerts,
  spendRows,
  summariseRefusal,
  unmappedErrors,
  type AdminAlert,
  type ConfigFieldRow,
  type InputBinding,
  type RefusalNotice,
  type SaveConfirmation,
} from './view';
import {
  ADMIN_INVOKE_KEYS,
  type AdminConfigurationView,
  type AdminResult,
  type AuthorshipType,
  type ConfigValidationError,
  type ConfigurationUpdateView,
  type PolicyRule,
  type PolicyRuleAction,
  type PolicyRuleWriteView,
  type PolicyScope,
  type ProtectedArea,
  type SpendUsageView,
  type UsageExportView,
} from './types';

/* -------------------------------------------------------------------------- */
/* Shared primitives                                                          */
/* -------------------------------------------------------------------------- */

/** Text shown when the platform call itself failed, as opposed to the resolver refusing. */
const TRANSPORT_FAILURE = 'The request did not complete. Nothing was saved. Try again in a moment.';

/** A page-level notice. The title carries the meaning; the appearance only reinforces it. */
const Alert = ({ alert }: { alert: AdminAlert }) => (
  <SectionMessage appearance={alert.appearance} title={alert.title}>
    <Stack space="space.050">
      {alert.body.map((line, index) => (
        <Text key={`${alert.id}-line-${index}`}>{line}</Text>
      ))}
    </Stack>
  </SectionMessage>
);

/** A refusal. Always leads with the fact that nothing was written. */
const Refusal = ({ notice }: { notice: RefusalNotice }) => (
  <SectionMessage appearance={notice.appearance} title={notice.title}>
    <Stack space="space.050">
      {notice.body.map((line, index) => (
        <Text key={`refusal-${notice.reason}-${index}`}>{line}</Text>
      ))}
      {notice.fieldErrorCount > 0 ? (
        <Text>
          {formatCount(notice.fieldErrorCount)} field
          {notice.fieldErrorCount === 1 ? '' : 's'} were rejected; each message is shown on its own
          input below.
        </Text>
      ) : null}
    </Stack>
  </SectionMessage>
);

const Confirmation = ({ confirmation }: { confirmation: SaveConfirmation }) => (
  <SectionMessage appearance={confirmation.appearance} title={confirmation.title}>
    <Stack space="space.050">
      {confirmation.body.map((line, index) => (
        <Text key={`saved-${confirmation.version}-${index}`}>{line}</Text>
      ))}
    </Stack>
  </SectionMessage>
);

/**
 * The error lines for one field.
 *
 * Rendered as a `Label` bound to the same input, carrying the id the input's `aria-labelledby`
 * points at: UI Kit's inputs expose `aria-labelledby` but not `aria-describedby`, so extending
 * the accessible name is the association actually available. The "Error:" prefix is what carries
 * the meaning, so the message does not depend on the red styling to be understood.
 */
const FieldErrors = ({ binding }: { binding: InputBinding }) =>
  binding.errorId === null ? null : (
    <ErrorMessage>
      <Label id={binding.errorId} labelFor={binding.inputId}>
        {binding.errors.map((message) => `Error: ${message}`).join(' ')}
      </Label>
    </ErrorMessage>
  );

interface FieldControlProps {
  readonly binding: InputBinding;
  readonly onChange: (value: string) => void;
  readonly isDisabled?: boolean;
}

/**
 * One input, bound to its visible label and to its validation error.
 *
 * Every input on the page goes through here. That is the point: there is no path to rendering a
 * field that skips the label binding, the `aria-invalid` marking, or the error association.
 */
const FieldControl = ({ binding, onChange, isDisabled }: FieldControlProps) => {
  const { spec, inputId, labelId, invalid, value } = binding;

  if (spec.kind === 'BOOLEAN') {
    const checked = value === 'true';
    return (
      <Stack space="space.050">
        <Label id={labelId} labelFor={inputId}>
          {spec.label}
        </Label>
        <Inline space="space.100" alignBlock="center">
          <Toggle
            id={inputId}
            name={spec.key}
            label={spec.label}
            isChecked={checked}
            isDisabled={isDisabled === true}
            onChange={(event) => onChange(event.target?.checked === true ? 'true' : 'false')}
          />
          {/* The word, not the switch position, is what states the setting. */}
          <Text>
            {checked
              ? (spec.booleanLabels?.on ?? 'Enabled')
              : (spec.booleanLabels?.off ?? 'Disabled')}
          </Text>
        </Inline>
        <HelperMessage>{spec.help}</HelperMessage>
        <FieldErrors binding={binding} />
      </Stack>
    );
  }

  if (spec.kind === 'MULTI') {
    const selected = new Set(
      value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ''),
    );
    const options = spec.options ?? [];
    const firstId = `${inputId}-${options[0]?.value ?? 'none'}`;

    return (
      <Stack space="space.050">
        <Label id={labelId} labelFor={firstId}>
          {spec.label}
        </Label>
        {options.map((choice) => (
          <Checkbox
            key={choice.value}
            id={`${inputId}-${choice.value}`}
            name={spec.key}
            value={choice.value}
            label={`${spec.label}: ${choice.label}`}
            isChecked={selected.has(choice.value)}
            isInvalid={invalid}
            aria-invalid={invalid}
            aria-labelledby={binding.labelledBy}
            isDisabled={isDisabled === true}
            onChange={(event) => {
              const next = new Set(selected);
              if (event.target?.checked === true) {
                next.add(choice.value);
              } else {
                next.delete(choice.value);
              }
              onChange([...next].join(','));
            }}
          />
        ))}
        <HelperMessage>{spec.help}</HelperMessage>
        <FieldErrors binding={binding} />
      </Stack>
    );
  }

  if (spec.kind === 'SELECT') {
    const options = (spec.options ?? []).map((choice) => ({
      label: choice.label,
      value: choice.value,
    }));
    const current = options.find((choice) => choice.value === value) ?? null;

    return (
      <Stack space="space.050">
        <Label id={labelId} labelFor={inputId}>
          {spec.label}
        </Label>
        <Select
          inputId={inputId}
          name={spec.key}
          options={options}
          value={current}
          isInvalid={invalid}
          isRequired={spec.isRequired === true}
          isDisabled={isDisabled === true}
          onChange={(choice: { value?: string } | null) => onChange(choice?.value ?? '')}
        />
        <HelperMessage>{spec.help}</HelperMessage>
        <FieldErrors binding={binding} />
      </Stack>
    );
  }

  if (spec.kind === 'TEXTAREA') {
    return (
      <Stack space="space.050">
        <Label id={labelId} labelFor={inputId}>
          {spec.label}
        </Label>
        <TextArea
          id={inputId}
          name={spec.key}
          value={value}
          placeholder={spec.placeholder}
          isMonospaced
          isInvalid={invalid}
          aria-invalid={invalid}
          aria-labelledby={binding.labelledBy}
          isDisabled={isDisabled === true}
          onChange={(event) =>
            onChange(typeof event.target?.value === 'string' ? event.target.value : '')
          }
        />
        <HelperMessage>{spec.help}</HelperMessage>
        <FieldErrors binding={binding} />
      </Stack>
    );
  }

  return (
    <Stack space="space.050">
      <Label id={labelId} labelFor={inputId}>
        {spec.label}
      </Label>
      <Textfield
        id={inputId}
        name={spec.key}
        value={value}
        placeholder={spec.placeholder}
        isRequired={spec.isRequired === true}
        isInvalid={invalid}
        aria-invalid={invalid}
        aria-labelledby={binding.labelledBy}
        isDisabled={isDisabled === true}
        onChange={(event) =>
          onChange(typeof event.target?.value === 'string' ? event.target.value : '')
        }
      />
      <HelperMessage>{spec.help}</HelperMessage>
      <FieldErrors binding={binding} />
    </Stack>
  );
};

/** One configuration field: the control, plus the value it would replace. */
const ConfigField = ({
  row,
  onChange,
}: {
  row: ConfigFieldRow;
  onChange: (key: string, value: string) => void;
}) => (
  <Box paddingBlock="space.100">
    <Stack space="space.050">
      <FieldControl binding={row} onChange={(value) => onChange(row.spec.key, value)} />
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Lozenge appearance={row.changed ? 'moved' : 'default'}>
          {row.changed ? 'Changed' : 'Unchanged'}
        </Lozenge>
        <Text>In force: {row.currentText}</Text>
        {row.changed ? <Text>Proposed: {row.proposedText}</Text> : null}
      </Inline>
    </Stack>
  </Box>
);

type Cell = { key: string; content: React.ReactNode };

const head = (columns: readonly string[]) => ({
  cells: columns.map((column) => ({
    key: column.toLowerCase().replace(/\s+/g, '-'),
    content: column,
    isSortable: false,
  })),
});

const row = (key: string, cells: readonly React.ReactNode[]) => ({
  key,
  cells: cells.map((content, index): Cell => ({ key: `${key}-${index}`, content })),
});

const Figures = ({
  caption,
  columns,
  rows,
  empty,
}: {
  caption: string;
  columns: readonly string[];
  rows: readonly ReturnType<typeof row>[];
  empty: string;
}) => (
  <DynamicTable
    caption={caption}
    label={caption}
    head={head(columns)}
    rows={[...rows]}
    emptyView={<Text>{empty}</Text>}
    isFixedSize
  />
);

/* -------------------------------------------------------------------------- */
/* Write outcomes                                                             */
/* -------------------------------------------------------------------------- */

type WriteState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'working' }
  | { readonly kind: 'saved'; readonly confirmation: SaveConfirmation }
  | { readonly kind: 'done'; readonly title: string; readonly body: readonly string[] }
  | {
      readonly kind: 'refused';
      readonly notice: RefusalNotice;
      readonly errors: readonly ConfigValidationError[];
    }
  | { readonly kind: 'failed'; readonly message: string };

const IDLE: WriteState = { kind: 'idle' };

const errorsOf = (state: WriteState): readonly ConfigValidationError[] =>
  state.kind === 'refused' ? state.errors : [];

const WriteOutcome = ({ state }: { state: WriteState }) => {
  if (state.kind === 'refused') {
    return <Refusal notice={state.notice} />;
  }
  if (state.kind === 'saved') {
    return <Confirmation confirmation={state.confirmation} />;
  }
  if (state.kind === 'done') {
    return (
      <SectionMessage appearance="success" title={state.title}>
        <Stack space="space.050">
          {state.body.map((line, index) => (
            <Text key={`done-${index}`}>{line}</Text>
          ))}
        </Stack>
      </SectionMessage>
    );
  }
  if (state.kind === 'failed') {
    return (
      <SectionMessage appearance="error" title="The request did not complete">
        <Text>{state.message}</Text>
      </SectionMessage>
    );
  }
  return null;
};

/**
 * One `invoke`, reduced to a result or null.
 *
 * A rejected promise is the platform call failing, which is the one case the page cannot explain
 * further; a resolver refusal arrives as `ok: false` and is rendered from its own reason.
 */
const call = async <T,>(key: string, payload?: object): Promise<AdminResult<T> | null> => {
  try {
    return asAdminResult<T>(await invoke<AdminResult<T>>(key, payload));
  } catch {
    return null;
  }
};

/* -------------------------------------------------------------------------- */
/* Page                                                                       */
/* -------------------------------------------------------------------------- */

type PageState =
  | { readonly status: 'loading' }
  | { readonly status: 'loaded'; readonly view: AdminConfigurationView }
  | { readonly status: 'refused'; readonly notice: RefusalNotice }
  | { readonly status: 'failed'; readonly message: string };

type Section = 'configuration' | 'agents' | 'protected' | 'policy' | 'spend';

const Admin = () => {
  const [page, setPage] = useState<PageState>({ status: 'loading' });
  const [draft, setDraft] = useState<ConfigDraft>({});
  const [authorityKey, setAuthorityKey] = useState('');
  const [agentsText, setAgentsText] = useState('');
  const [globsText, setGlobsText] = useState('');
  const [policyDraft, setPolicyDraft] = useState<ConfigDraft>({ policyRuleAction: 'DENY' });
  const [spendDraft, setSpendDraft] = useState<ConfigDraft>({});
  const [usage, setUsage] = useState<SpendUsageView | null>(null);
  const [exported, setExported] = useState<UsageExportView | null>(null);
  const [outcomes, setOutcomes] = useState<Readonly<Record<Section, WriteState>>>({
    configuration: IDLE,
    agents: IDLE,
    protected: IDLE,
    policy: IDLE,
    spend: IDLE,
  });

  const setOutcome = useCallback((section: Section, state: WriteState) => {
    setOutcomes((current) => ({ ...current, [section]: state }));
  }, []);

  /** Adopt a loaded view: the draft, the agent list, and the glob list all follow storage. */
  const adopt = useCallback((loaded: AdminConfigurationView) => {
    setPage({ status: 'loaded', view: loaded });
    setDraft(draftFromConfiguration(loaded.configuration));
    setAgentsText(loaded.registeredAgents.join('\n'));
    setGlobsText(loaded.protectedAreas.globs.join('\n'));
  }, []);

  const load = useCallback(async () => {
    setPage({ status: 'loading' });
    const result = await call<AdminConfigurationView>(ADMIN_INVOKE_KEYS.getConfiguration);
    if (result === null) {
      setPage({ status: 'failed', message: TRANSPORT_FAILURE });
      return;
    }
    if (!result.ok) {
      setPage({ status: 'refused', notice: summariseRefusal(result) });
      return;
    }
    adopt(result.data);
  }, [adopt]);

  useEffect(() => {
    void load();
  }, [load]);

  const authorityBinding = useMemo(
    () => bindInput(AUTHORITY_FIELD, authorityKey),
    [authorityKey],
  );
  const authoritySupplied = authorityKey.trim() !== '';

  const inForce = page.status === 'loaded' ? page.view.configuration : null;

  const rows = useMemo(
    () =>
      inForce === null
        ? []
        : buildFieldRows(inForce, draft, errorsOf(outcomes.configuration), CONFIG_FIELDS),
    [inForce, draft, outcomes.configuration],
  );

  const pending = changedRows(rows);

  const onField = useCallback((key: string, value: string) => {
    setDraft((current) => ({ ...current, [key]: value }));
  }, []);

  /* ---------------------------------------------------------------------- */
  /* Writes                                                                 */
  /* ---------------------------------------------------------------------- */

  const saveConfiguration = useCallback(async () => {
    if (inForce === null) return;
    const { configuration, localErrors } = submissionFromDraft(draft, inForce);

    if (localErrors.length > 0) {
      // The form produced no value for these fields, so there is nothing to submit. Reported as
      // a refusal with nothing applied, which is exactly what happened.
      setOutcome('configuration', {
        kind: 'refused',
        notice: summariseRefusal({
          ok: false,
          reason: 'VALIDATION_FAILED',
          message: 'some fields could not be read',
          errors: localErrors,
          inForce,
        }),
        errors: localErrors,
      });
      return;
    }

    setOutcome('configuration', { kind: 'working' });
    const result = await call<ConfigurationUpdateView>(ADMIN_INVOKE_KEYS.updateConfiguration, {
      authorityWorkItemKey: authorityKey.trim(),
      configuration,
    });

    if (result === null) {
      setOutcome('configuration', { kind: 'failed', message: TRANSPORT_FAILURE });
      return;
    }
    if (!result.ok) {
      setOutcome('configuration', {
        kind: 'refused',
        notice: summariseRefusal(result),
        errors: result.errors,
      });
      // The rejection carries the version still in force; adopt it so the "In force" column is
      // the configuration actually deciding verdicts, while the draft keeps the admin's edits.
      if (result.inForce !== undefined && page.status === 'loaded') {
        setPage({
          status: 'loaded',
          view: { ...page.view, configuration: result.inForce },
        });
      }
      return;
    }

    setOutcome('configuration', { kind: 'saved', confirmation: saveConfirmation(result.data) });
    await load();
  }, [authorityKey, draft, inForce, load, page, setOutcome]);

  const saveAgents = useCallback(async () => {
    setOutcome('agents', { kind: 'working' });
    const accountIds = linesOf(agentsText);
    const result = await call<ConfigurationUpdateView>(ADMIN_INVOKE_KEYS.setRegisteredAgents, {
      authorityWorkItemKey: authorityKey.trim(),
      accountIds,
    });

    if (result === null) {
      setOutcome('agents', { kind: 'failed', message: TRANSPORT_FAILURE });
      return;
    }
    if (!result.ok) {
      setOutcome('agents', {
        kind: 'refused',
        notice: summariseRefusal(result),
        errors: result.errors,
      });
      return;
    }
    setOutcome('agents', { kind: 'saved', confirmation: saveConfirmation(result.data) });
    await load();
  }, [agentsText, authorityKey, load, setOutcome]);

  const saveProtectedAreas = useCallback(async () => {
    setOutcome('protected', { kind: 'working' });
    const globs = linesOf(globsText);
    const result = await call<ProtectedArea>(ADMIN_INVOKE_KEYS.setProtectedAreas, {
      authorityWorkItemKey: authorityKey.trim(),
      globs,
    });

    if (result === null) {
      setOutcome('protected', { kind: 'failed', message: TRANSPORT_FAILURE });
      return;
    }
    if (!result.ok) {
      setOutcome('protected', {
        kind: 'refused',
        notice: summariseRefusal(result),
        errors: result.errors,
      });
      return;
    }
    setOutcome('protected', {
      kind: 'done',
      title: `Saved \u2014 ${formatCount(result.data.globs.length)} protected path pattern${result.data.globs.length === 1 ? '' : 's'} are in force`,
      body: [
        'Patterns are stored trimmed, de-duplicated, and sorted. The list below is what storage now holds.',
      ],
    });
    await load();
  }, [authorityKey, globsText, load, setOutcome]);

  const savePolicyRule = useCallback(async () => {
    setOutcome('policy', { kind: 'working' });
    const projectKey = (policyDraft.policyRuleProjectKey ?? '').trim();
    const authorship = (policyDraft.policyRuleAuthorship ?? '').trim();
    const scope: PolicyScope = {
      ...(projectKey === '' ? {} : { projectKey }),
      ...(authorship === '' ? {} : { authorshipType: authorship as AuthorshipType }),
    };

    const rule: PolicyRule = {
      id: (policyDraft.policyRuleId ?? '').trim(),
      pattern: (policyDraft.policyRulePattern ?? '').trim(),
      action: ((policyDraft.policyRuleAction ?? '') || 'DENY') as PolicyRuleAction,
      ...(Object.keys(scope).length === 0 ? {} : { scope }),
    };

    const result = await call<PolicyRuleWriteView>(ADMIN_INVOKE_KEYS.putPolicyRule, {
      authorityWorkItemKey: authorityKey.trim(),
      rule,
    });

    if (result === null) {
      setOutcome('policy', { kind: 'failed', message: TRANSPORT_FAILURE });
      return;
    }
    if (!result.ok) {
      setOutcome('policy', {
        kind: 'refused',
        notice: summariseRefusal(result),
        errors: result.errors,
      });
      return;
    }
    setOutcome('policy', {
      kind: 'done',
      title: `Saved \u2014 policy rule ${result.data.rule.id} is in force`,
      body: [
        `Pattern ${result.data.rule.pattern}, action ${result.data.rule.action}. A DENY rule blocks before any score is computed.`,
      ],
    });
    await load();
  }, [authorityKey, load, policyDraft, setOutcome]);

  const removePolicyRule = useCallback(
    async (id: string) => {
      setOutcome('policy', { kind: 'working' });
      const result = await call<{ id: string }>(ADMIN_INVOKE_KEYS.deletePolicyRule, {
        authorityWorkItemKey: authorityKey.trim(),
        id,
      });

      if (result === null) {
        setOutcome('policy', { kind: 'failed', message: TRANSPORT_FAILURE });
        return;
      }
      if (!result.ok) {
        setOutcome('policy', {
          kind: 'refused',
          notice: summariseRefusal(result),
          errors: result.errors,
        });
        return;
      }
      setOutcome('policy', {
        kind: 'done',
        title: `Removed policy rule ${result.data.id}`,
        body: ['Changes matching its pattern are no longer governed by this rule.'],
      });
      await load();
    },
    [authorityKey, load, setOutcome],
  );

  const loadSpend = useCallback(async () => {
    setOutcome('spend', { kind: 'working' });
    const month = (spendDraft.spendMonth ?? '').trim();
    const day = (spendDraft.spendDay ?? '').trim();
    const result = await call<SpendUsageView>(ADMIN_INVOKE_KEYS.getSpendUsage, {
      ...(month === '' ? {} : { month }),
      ...(day === '' ? {} : { day }),
    });

    if (result === null) {
      setOutcome('spend', { kind: 'failed', message: TRANSPORT_FAILURE });
      return;
    }
    if (!result.ok) {
      setUsage(null);
      setOutcome('spend', {
        kind: 'refused',
        notice: summariseRefusal(result),
        errors: result.errors,
      });
      return;
    }
    setUsage(result.data);
    setOutcome('spend', IDLE);
  }, [setOutcome, spendDraft]);

  const exportUsage = useCallback(async () => {
    const month = (spendDraft.spendMonth ?? '').trim();
    const day = (spendDraft.spendDay ?? '').trim();
    const result = await call<UsageExportView>(ADMIN_INVOKE_KEYS.exportUsageJson, {
      ...(month === '' ? {} : { month }),
      ...(day === '' ? {} : { day }),
    });

    if (result === null) {
      setOutcome('spend', { kind: 'failed', message: TRANSPORT_FAILURE });
      return;
    }
    if (!result.ok) {
      setExported(null);
      setOutcome('spend', {
        kind: 'refused',
        notice: summariseRefusal(result),
        errors: result.errors,
      });
      return;
    }
    setExported(result.data);
    setOutcome('spend', IDLE);
  }, [setOutcome, spendDraft]);

  /* ---------------------------------------------------------------------- */
  /* Render                                                                 */
  /* ---------------------------------------------------------------------- */

  if (page.status === 'loading') {
    return (
      <Stack space="space.200">
        <Heading as="h1" size="large">
          Intent Drift Guard configuration
        </Heading>
        <Spinner label="Loading the configuration in force" size="medium" />
      </Stack>
    );
  }

  if (page.status === 'failed') {
    return (
      <Stack space="space.200">
        <Heading as="h1" size="large">
          Intent Drift Guard configuration
        </Heading>
        <SectionMessage appearance="error" title="The configuration could not be loaded">
          <Text>{page.message}</Text>
        </SectionMessage>
        <Inline>
          <Button appearance="primary" onClick={load}>
            Retry loading the configuration
          </Button>
        </Inline>
      </Stack>
    );
  }

  if (page.status === 'refused') {
    return (
      <Stack space="space.200">
        <Heading as="h1" size="large">
          Intent Drift Guard configuration
        </Heading>
        <Refusal notice={page.notice} />
        <Inline>
          <Button appearance="primary" onClick={load}>
            Retry loading the configuration
          </Button>
        </Inline>
      </Stack>
    );
  }

  const view = page.view;
  const configuration = view.configuration;
  const alerts = configurationAlerts(view);
  const protection = protectedAreasStatus(view);
  const stray = unmappedErrors(errorsOf(outcomes.configuration), CONFIG_FIELDS);

  const agentsBinding = bindInput(
    REGISTERED_AGENTS_FIELD,
    agentsText,
    errorsOf(outcomes.agents),
  );
  const globsBinding = bindInput(PROTECTED_AREAS_FIELD, globsText, errorsOf(outcomes.protected));

  return (
    <Stack space="space.400">
      <Stack space="space.100">
        <Heading as="h1" size="large">
          Intent Drift Guard configuration
        </Heading>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance="default">{`Environment: ${view.environment}`}</Lozenge>
          <Lozenge appearance={view.stored ? 'success' : 'moved'}>
            {view.stored ? 'Stored version in force' : 'Defaults in force, not stored'}
          </Lozenge>
          <Text>
            Version {formatCount(configuration.version)}, last edited by {configuration.editedBy}.
          </Text>
        </Inline>
        <Text>
          These values decide every verdict this app produces. A saved change takes effect on the
          next verdict and is recorded as a new version against your account.
        </Text>
      </Stack>

      {alerts.map((alert) => (
        <Alert key={alert.id} alert={alert} />
      ))}

      {/* The authority input sits above every form, because every form needs it. */}
      <Stack space="space.100">
        <Heading as="h2" size="medium">
          {AUTHORITY_FIELD.group}
        </Heading>
        <Text>
          Saving anything on this page checks your project administration permission first. The
          check runs against one work item, so it needs a key; if the check cannot be completed
          the change is refused rather than allowed.
        </Text>
        <FieldControl binding={authorityBinding} onChange={setAuthorityKey} />
        {authoritySupplied ? null : (
          <SectionMessage
            appearance="information"
            title="A reference work item key is required to save"
          >
            <Text>
              Enter the key of any work item in a project you administer. Without it no save on
              this page can be authorised.
            </Text>
          </SectionMessage>
        )}
      </Stack>

      {/* Configuration form */}
      <Stack space="space.200">
        <Heading as="h2" size="medium">
          Drift configuration
        </Heading>

        <WriteOutcome state={outcomes.configuration} />

        {stray.length > 0 ? (
          <SectionMessage
            appearance="error"
            title="Some rejected fields have no input on this page"
          >
            <Stack space="space.050">
              {stray.map((error, index) => (
                <Text key={`stray-${index}`}>
                  Error: {error.field}: {error.message}
                </Text>
              ))}
            </Stack>
          </SectionMessage>
        ) : null}

        {CONFIG_GROUPS.map((group) => {
          const groupRows = rows.filter((candidate) => candidate.spec.group === group);
          if (groupRows.length === 0) return null;
          return (
            <Stack key={group} space="space.100">
              <Heading as="h3" size="small">
                {group}
              </Heading>
              {groupRows.map((groupRow) => (
                <ConfigField key={groupRow.spec.key} row={groupRow} onChange={onField} />
              ))}
            </Stack>
          );
        })}

        <Stack space="space.100">
          <Heading as="h3" size="small">
            Review and save
          </Heading>
          {pending.length === 0 ? (
            <Text>
              No field differs from version {formatCount(configuration.version)}. There is nothing
              to save.
            </Text>
          ) : (
            <Figures
              caption={`${formatCount(pending.length)} field${pending.length === 1 ? '' : 's'} would change from configuration version ${formatCount(configuration.version)}`}
              columns={['Setting', 'In force now', 'Would become']}
              rows={pending.map((changed) =>
                row(changed.spec.key, [
                  changed.spec.label,
                  changed.currentText,
                  changed.proposedText,
                ]),
              )}
              empty="Nothing to save"
            />
          )}
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Button
              appearance="primary"
              isDisabled={
                !authoritySupplied ||
                pending.length === 0 ||
                outcomes.configuration.kind === 'working'
              }
              onClick={saveConfiguration}
            >
              {`Save ${formatCount(pending.length)} changed setting${pending.length === 1 ? '' : 's'} as a new version`}
            </Button>
            <Button
              appearance="subtle"
              isDisabled={pending.length === 0}
              onClick={() => setDraft(draftFromConfiguration(configuration))}
            >
              Discard changes and show the version in force
            </Button>
            {outcomes.configuration.kind === 'working' ? (
              <Spinner label="Saving the configuration" size="small" />
            ) : null}
          </Inline>
        </Stack>
      </Stack>

      {/* Registered agents */}
      <Stack space="space.100">
        <Heading as="h2" size="medium">
          {GROUP_AGENTS}
        </Heading>
        <WriteOutcome state={outcomes.agents} />
        <Text>
          {formatCount(view.registeredAgents.length)} account
          {view.registeredAgents.length === 1 ? '' : 's'} currently registered. Saving this list
          mints a new configuration version, the same as any other setting here.
        </Text>
        <FieldControl binding={agentsBinding} onChange={setAgentsText} />
        <Inline space="space.100" alignBlock="center">
          <Button
            appearance="primary"
            isDisabled={!authoritySupplied || outcomes.agents.kind === 'working'}
            onClick={saveAgents}
          >
            Save registered agent accounts
          </Button>
          {outcomes.agents.kind === 'working' ? (
            <Spinner label="Saving registered agent accounts" size="small" />
          ) : null}
        </Inline>
      </Stack>

      {/* Protected areas */}
      <Stack space="space.100">
        <Heading as="h2" size="medium">
          {GROUP_PROTECTED}
        </Heading>
        <WriteOutcome state={outcomes.protected} />
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Lozenge appearance={protection.kind === 'UNREADABLE' ? 'removed' : 'default'}>
            {protection.label}
          </Lozenge>
          <Text>{protection.message}</Text>
        </Inline>
        <FieldControl
          binding={globsBinding}
          onChange={setGlobsText}
          isDisabled={!protection.allowsReplace}
        />
        <Inline space="space.100" alignBlock="center">
          <Button
            appearance="primary"
            isDisabled={
              !authoritySupplied ||
              !protection.allowsReplace ||
              outcomes.protected.kind === 'working'
            }
            onClick={saveProtectedAreas}
          >
            Replace the protected path patterns
          </Button>
          {outcomes.protected.kind === 'working' ? (
            <Spinner label="Saving protected path patterns" size="small" />
          ) : null}
        </Inline>
        {protection.allowsReplace ? null : (
          <Text>
            Replacing the list is disabled while the stored document cannot be read, because a
            replace would overwrite patterns nobody can currently see.
          </Text>
        )}
      </Stack>

      {/* Policy rules */}
      <Stack space="space.100">
        <Heading as="h2" size="medium">
          {GROUP_POLICY}
        </Heading>
        <WriteOutcome state={outcomes.policy} />
        <Figures
          caption={`${formatCount(view.policyRules.length)} stored policy rule${view.policyRules.length === 1 ? '' : 's'} currently enforced`}
          columns={['Rule id', 'Pattern', 'Action', 'Applies to', '']}
          rows={policyRuleRows(view.policyRules).map((policy) =>
            row(policy.id, [
              policy.id,
              policy.pattern,
              policy.action,
              policy.scope,
              <Button
                appearance="subtle"
                isDisabled={!authoritySupplied || outcomes.policy.kind === 'working'}
                onClick={() => removePolicyRule(policy.id)}
              >
                {policy.removeLabel}
              </Button>,
            ]),
          )}
          empty="No policy rules are stored. Policy is not applied until a rule exists."
        />
        <Heading as="h3" size="small">
          Add or replace a policy rule
        </Heading>
        {POLICY_FIELDS.map((spec: FieldSpec) => (
          <FieldControl
            key={spec.key}
            binding={bindInput(spec, policyDraft[spec.key] ?? '', errorsOf(outcomes.policy))}
            onChange={(value) => setPolicyDraft((current) => ({ ...current, [spec.key]: value }))}
          />
        ))}
        <Inline space="space.100" alignBlock="center">
          <Button
            appearance="primary"
            isDisabled={!authoritySupplied || outcomes.policy.kind === 'working'}
            onClick={savePolicyRule}
          >
            Save this policy rule
          </Button>
          {outcomes.policy.kind === 'working' ? (
            <Spinner label="Saving the policy rule" size="small" />
          ) : null}
        </Inline>
      </Stack>

      {/* Spend */}
      <Stack space="space.100">
        <Heading as="h2" size="medium">
          {GROUP_SPEND_PANEL}
        </Heading>
        <WriteOutcome state={outcomes.spend} />
        <FieldControl
          binding={bindInput(
            SPEND_MONTH_FIELD,
            spendDraft.spendMonth ?? '',
            errorsOf(outcomes.spend),
          )}
          onChange={(value) => setSpendDraft((current) => ({ ...current, spendMonth: value }))}
        />
        <FieldControl
          binding={bindInput(SPEND_DAY_FIELD, spendDraft.spendDay ?? '', errorsOf(outcomes.spend))}
          onChange={(value) => setSpendDraft((current) => ({ ...current, spendDay: value }))}
        />
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Button appearance="primary" onClick={loadSpend}>
            Load LLM spend
          </Button>
          <Button appearance="default" onClick={exportUsage}>
            Export usage as JSON
          </Button>
          {outcomes.spend.kind === 'working' ? (
            <Spinner label="Reading the spend ledger" size="small" />
          ) : null}
        </Inline>

        {usage === null ? (
          <Text>
            Spend has not been read yet. Select Load LLM spend to read the ledger for the
            {' '}
            {view.environment} environment.
          </Text>
        ) : (
          <Stack space="space.100">
            {spendAlerts(usage).map((alert) => (
              <Alert key={alert.id} alert={alert} />
            ))}
            <Figures
              caption={`LLM spend for ${usage.month}, ${formatBucketLabel(usage.environment)} environment`}
              columns={['Measure', 'Value']}
              rows={spendRows(usage).map((spendRow) =>
                row(spendRow.key, [spendRow.measure, spendRow.value]),
              )}
              empty="No spend figures"
            />
          </Stack>
        )}

        {exported === null ? null : (
          <Stack space="space.050">
            <Label id="idg-admin-usage-export-label" labelFor="idg-admin-usage-export">
              {describeExport(exported.generatedAt)}
            </Label>
            <TextArea
              id="idg-admin-usage-export"
              name="usageExport"
              value={exported.json}
              isMonospaced
              isReadOnly
              aria-labelledby="idg-admin-usage-export-label"
              onChange={() => undefined}
            />
            <HelperMessage>
              The same figures as the table above, for the cost check. Read-only.
            </HelperMessage>
          </Stack>
        )}
      </Stack>

      <Text>
        {formatCount(ALL_FIELD_SPECS.length)} editable settings on this page, every one of them
        read on the path that produces a verdict.
      </Text>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <Admin />
  </React.StrictMode>,
);
