/**
 * UI Kit entry point for the `idg-issue-panel` module (`jira:issuePanel`) — the Intent Drift
 * Guard panel (Req 15.1–15.6).
 *
 * The panel is a view over `src/surfaces/panel/resolver.ts` and derives nothing of its own. It
 * shows the Intent_Contract the work item declares, the Verdicts already decided against it, and
 * the three things a human can do here: refresh the contract, score a change (a linked pull
 * request, or work that does not exist yet), and raise or settle an override.
 *
 * Everything the page *says* lives in `view.ts` as data, so this file is layout. That split is
 * what lets `test/panel/panelView.test.ts` assert the wording — which refusal kind renders how,
 * when a list is labelled partial, when a contract-version mismatch is flagged — without
 * rendering a component.
 *
 * ## Accessibility
 *
 * - Every table is a {@link Figures}, which requires a caption and passes it as the table's
 *   accessible `label` too, so no table on this page is anonymous.
 * - Every verdict action is rendered as an {@link ActionBadge}: the Lozenge holds the action word
 *   and the sentence beside it says what the word means, so nothing is carried by colour alone.
 * - Every control's visible text *is* its accessible name, and the names are unique — the
 *   approve, reject and request controls name the verdict they act on, because a screen reader
 *   reading a list of buttons would otherwise hear "Approve override" five times.
 * - Every input has an id, a visible `Label` bound to it through `labelFor`, and helper text. The
 *   ids and labels come from `PANEL_INPUTS` so the two cannot drift apart.
 *
 * ## The three refusals, kept distinct
 *
 * `DENIED`, `REFUSED` and `FAILED` are rendered by one component, {@link Refusal}, which takes
 * its title, appearance, code and explanatory sentence from {@link refusalView}. None of them
 * renders an action or a score, because a refusal is not a Verdict (Req 11.5, 15.6).
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  DynamicTable,
  EmptyState,
  ErrorMessage,
  Heading,
  HelperMessage,
  Inline,
  Label,
  Link,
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

import { panelClient } from './client';
import { NO_DATA, formatCount, formatInstant, formatPlural } from './format';
import {
  PANEL_INPUTS,
  approvalDecisionNotices,
  approvalRequestNotices,
  completenessView,
  contractSectionView,
  historyNoticeView,
  justificationCounterView,
  loadNotices,
  pullRequestListView,
  refusalView,
  scoreResultView,
  verdictCardWithApproval,
  type ActionView,
  type ApprovalSectionView,
  type ContractSectionView,
  type NoticeView,
  type PathToAllowSectionView,
  type RefusalView,
  type ScoreResultView,
  type TableView,
  type VerdictCardView,
} from './view';
import type {
  AuthorshipType,
  PanelData,
  PanelPullRequestList,
  PanelResponse,
  PanelVerdictView,
  PullRequestRefView,
  ScorePullRequestPayload,
} from './types';

/* -------------------------------------------------------------------------- */
/* Shared rendering                                                           */
/* -------------------------------------------------------------------------- */

type Cell = { key: string; content: React.ReactNode };

const head = (columns: readonly string[]) => ({
  cells: columns.map((column) => ({
    key: column.toLowerCase().replace(/\s+/g, '-'),
    content: column,
    isSortable: false,
  })),
});

/**
 * A labelled table. `caption` is the accessible name a screen reader announces before the rows,
 * and it is passed as `label` as well so the table region carries it too.
 */
const Figures = ({ table }: { table: TableView }) => (
  <DynamicTable
    caption={table.caption}
    label={table.caption}
    head={head(table.columns)}
    rows={table.rows.map((row) => ({
      key: row.key,
      cells: row.cells.map((content, index): Cell => ({ key: `${row.key}-${index}`, content })),
    }))}
    emptyView={<Text>{table.empty}</Text>}
    isFixedSize
  />
);

/** Section messages carry a text title, so a warning is never just a coloured box. */
const Notices = ({ notices }: { notices: readonly NoticeView[] }) => (
  <>
    {notices.map((item) => (
      <SectionMessage key={item.key} appearance={item.appearance} title={item.title}>
        <Text>{item.body}</Text>
      </SectionMessage>
    ))}
  </>
);

/** A verdict action: the word in the lozenge, and what the word means beside it (Req 15.5). */
const ActionBadge = ({ action }: { action: ActionView }) => (
  <Inline space="space.100" alignBlock="center">
    <Lozenge appearance={action.appearance}>{action.text}</Lozenge>
    <Text>{action.label}</Text>
  </Inline>
);

/**
 * One of the three refusals.
 *
 * The kind is in the title, the code is shown as text, and the resolver's own message is rendered
 * verbatim beneath this module's sentence about what the kind means. No action, no score.
 */
const Refusal = ({ refusal }: { refusal: RefusalView }) => (
  <SectionMessage appearance={refusal.appearance} title={refusal.title}>
    <Stack space="space.050">
      <Text>{refusal.message}</Text>
      <Text>{refusal.meaning}</Text>
      {refusal.detail === null ? null : <Text>{refusal.detail}</Text>}
      <Text>
        {refusal.kind} · {refusal.code}
      </Text>
    </Stack>
  </SectionMessage>
);

/* -------------------------------------------------------------------------- */
/* Contract                                                                   */
/* -------------------------------------------------------------------------- */

const ContractSection = ({
  section,
  onRefresh,
  isRefreshing,
}: {
  section: ContractSectionView;
  onRefresh: () => void;
  isRefreshing: boolean;
}) => (
  <Stack space="space.200">
    <Stack space="space.100">
      <Heading as="h2" size="medium">
        Declared intent: {section.heading}
      </Heading>
      <Inline space="space.100" alignBlock="center">
        <Lozenge appearance={section.statusAppearance}>{section.statusLabel}</Lozenge>
        <Text>{section.statusText}</Text>
        <Lozenge appearance={section.completeness.appearance}>
          {section.completeness.label}
        </Lozenge>
      </Inline>
      <Inline space="space.100" alignBlock="center">
        <Button appearance="default" onClick={onRefresh} isDisabled={isRefreshing}>
          Reassemble the intent contract for this work item
        </Button>
        {isRefreshing ? <Spinner label="Reassembling the intent contract" size="small" /> : null}
      </Inline>
      <Text>
        Refreshing re-reads Jira, Confluence and the Teamwork Graph as you. It appends a version
        only when the content actually changed, and needs edit permission on the work item.
      </Text>
    </Stack>

    <Notices notices={section.notices} />

    <Figures table={section.facts} />

    <Stack space="space.100">
      <Heading as="h3" size="small">
        Intent sources
      </Heading>
      <Figures table={section.sources} />
    </Stack>

    <Stack space="space.100">
      <Heading as="h3" size="small">
        Acceptance criteria
      </Heading>
      <Figures table={section.criteria} />
    </Stack>

    <Stack space="space.100">
      <Heading as="h3" size="small">
        Declared areas
      </Heading>
      <Figures table={section.areas} />
    </Stack>

    <Stack space="space.100">
      <Heading as="h3" size="small">
        Context completeness
      </Heading>
      {section.completeness.warning === null ? null : (
        <Notices notices={[section.completeness.warning]} />
      )}
      <Figures table={section.completeness.table} />
    </Stack>
  </Stack>
);

/* -------------------------------------------------------------------------- */
/* Approvals                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * A pending or settled override.
 *
 * The controls are shown for every pending request. `viewerInApproverPool` only decides which
 * hint is printed: the core's gate accepts a project administrator, the owning team, or a listed
 * approver, so withholding the control on the pool alone would contradict `ApprovalService`,
 * which re-checks on submit and is the only authority (Req 12.3, 12.6, 15.3).
 */
const ApprovalSection = ({
  section,
  onSettle,
  busy,
}: {
  section: ApprovalSectionView;
  onSettle: (requestId: string, decision: 'APPROVE' | 'REJECT') => void;
  busy: boolean;
}) => (
  <Stack space="space.150">
    <Inline space="space.100" alignBlock="center">
      <Lozenge appearance={section.statusAppearance}>{section.status}</Lozenge>
      <Text>{section.statusText}</Text>
    </Inline>
    <Text>{section.summary}</Text>

    <Notices notices={section.notices} />

    <Figures table={section.table} />
    <Figures table={section.pool.table} />
    <Text>{section.pool.hint}</Text>

    {section.controlsVisible ? (
      <Inline space="space.100" alignBlock="center">
        <Button
          appearance="primary"
          isDisabled={busy}
          onClick={() => onSettle(section.requestId, 'APPROVE')}
        >
          {section.approveControl.name}
        </Button>
        <Button
          appearance="warning"
          isDisabled={busy}
          onClick={() => onSettle(section.requestId, 'REJECT')}
        >
          {section.rejectControl.name}
        </Button>
        {busy ? <Spinner label="Submitting your decision" size="small" /> : null}
      </Inline>
    ) : null}
  </Stack>
);

/** The override form: a justification with a live counter against the 20-character rule. */
const OverrideForm = ({
  verdictId,
  value,
  onChange,
  onSubmit,
  busy,
}: {
  verdictId: string;
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  busy: boolean;
}) => {
  const counter = justificationCounterView(value);
  const inputId = `${PANEL_INPUTS.justification.id}-${verdictId}`;

  return (
    <Stack space="space.100">
      <Box>
        <Label labelFor={inputId}>{PANEL_INPUTS.justification.label}</Label>
        <TextArea
          id={inputId}
          name="justification"
          value={value}
          isRequired
          isInvalid={!counter.meetsMinimum && counter.length > 0}
          placeholder="What makes this change necessary despite the verdict?"
          onChange={(event) =>
            onChange(typeof event.target?.value === 'string' ? event.target.value : '')
          }
        />
        <HelperMessage>{PANEL_INPUTS.justification.helper}</HelperMessage>
        {counter.appearance === 'error' ? (
          <ErrorMessage>
            {counter.counterText}. {counter.message}
          </ErrorMessage>
        ) : (
          <HelperMessage>
            {counter.counterText}. {counter.message}
          </HelperMessage>
        )}
      </Box>
      <Inline space="space.100" alignBlock="center">
        <Button
          appearance="primary"
          isDisabled={busy || !counter.meetsMinimum}
          onClick={onSubmit}
        >
          {`Submit the override request for verdict ${verdictId}`}
        </Button>
        {busy ? <Spinner label="Raising the override request" size="small" /> : null}
      </Inline>
    </Stack>
  );
};

/* -------------------------------------------------------------------------- */
/* Verdicts                                                                   */
/* -------------------------------------------------------------------------- */

const ExplanationBlock = ({ card }: { card: VerdictCardView }) => {
  const explanation = card.explanation;

  if (explanation === null) {
    return null;
  }

  return (
    <Stack space="space.100">
      <Heading as="h4" size="xsmall">
        Why this verdict
      </Heading>
      <Text>{explanation.template}</Text>
      {explanation.narrative === null ? null : <Text>{explanation.narrative}</Text>}
      {explanation.narrativeNotice === null ? null : (
        <Notices notices={[explanation.narrativeNotice]} />
      )}

      {explanation.suggestions.length === 0 ? null : (
        <Stack space="space.050">
          <Text>What would clear this:</Text>
          {explanation.suggestions.map((suggestion, index) => (
            <Text key={`${card.verdictId}-suggestion-${index}`}>· {suggestion}</Text>
          ))}
        </Stack>
      )}

      <Figures table={explanation.evidenceTable} />

      {explanation.citations.length === 0 ? null : (
        <Stack space="space.050">
          <Text>Sources cited by this explanation:</Text>
          {explanation.citations.map((citation) => (
            <Text key={citation.key}>
              {citation.url === null ? (
                citation.title
              ) : (
                <Link href={citation.url} openNewTab>
                  {citation.title}
                </Link>
              )}{' '}
              — {citation.detail}
            </Text>
          ))}
        </Stack>
      )}
    </Stack>
  );
};

/**
 * The Path_To_Allow, in words first and a table second (Req 25.16). The heading, the summary
 * sentence, and the held components are all text, so nothing depends on the table to be read.
 */
const PathToAllowBlock = ({ section }: { section: PathToAllowSectionView | null }) => {
  if (section === null) {
    return null;
  }

  return (
    <Stack space="space.100">
      <Heading as="h4" size="xsmall">
        {section.heading}
      </Heading>
      <Text>{section.summary}</Text>
      {section.alternatives === null ? null : <Figures table={section.alternatives} />}
      {section.heldText === null ? null : <Text>{section.heldText}</Text>}
      <Notices notices={section.notices} />
      <Text>{section.advisory}</Text>
    </Stack>
  );
};

const VerdictCard = ({
  card,
  overrideVerdictId,
  justification,
  onOpenOverride,
  onJustificationChange,
  onRequestOverride,
  onSettle,
  busy,
}: {
  card: VerdictCardView;
  overrideVerdictId: string | null;
  justification: string;
  onOpenOverride: (verdictId: string) => void;
  onJustificationChange: (next: string) => void;
  onRequestOverride: (verdictId: string) => void;
  onSettle: (requestId: string, decision: 'APPROVE' | 'REJECT') => void;
  busy: boolean;
}) => (
  <Stack space="space.150">
    <Heading as="h3" size="small">
      Verdict {card.verdictId}
    </Heading>
    <Text>{card.heading}</Text>
    <ActionBadge action={card.action} />
    <Text>
      {card.scoreLabel} · {card.action.sentence}
    </Text>

    <Notices notices={card.notices} />

    <Figures table={card.facts} />
    <Figures table={card.components} />

    <Text>
      Reason codes: {card.reasonCodeText}
      {card.partialContext.flagged && card.partialContext.categories.length > 0
        ? ` · Context omitted: ${card.partialContext.categories.join(', ')}`
        : ''}
    </Text>

    <ExplanationBlock card={card} />

    <PathToAllowBlock section={card.pathToAllow} />

    {card.approval === null ? null : (
      <Stack space="space.100">
        <Heading as="h4" size="xsmall">
          Override request
        </Heading>
        <ApprovalSection section={card.approval} onSettle={onSettle} busy={busy} />
      </Stack>
    )}

    {card.canRequestOverride ? (
      overrideVerdictId === card.verdictId ? (
        <OverrideForm
          verdictId={card.verdictId}
          value={justification}
          onChange={onJustificationChange}
          onSubmit={() => onRequestOverride(card.verdictId)}
          busy={busy}
        />
      ) : (
        <Inline>
          <Button appearance="default" onClick={() => onOpenOverride(card.verdictId)}>
            {card.requestControl.name}
          </Button>
        </Inline>
      )
    ) : null}
  </Stack>
);

/* -------------------------------------------------------------------------- */
/* Score a change                                                             */
/* -------------------------------------------------------------------------- */

const AUTHORSHIP_OPTIONS: readonly { label: string; value: string }[] = [
  { label: 'Not declared', value: '' },
  { label: 'A person wrote it', value: 'HUMAN' },
  { label: 'An agent wrote it', value: 'AGENT' },
  { label: 'A person and an agent together', value: 'MIXED' },
];

const ScoreResult = ({ result }: { result: ScoreResultView }) => (
  <Stack space="space.150">
    <Heading as="h3" size="small">
      Scoring result
    </Heading>
    <ActionBadge action={result.action} />
    <Text>
      Drift score {result.scoreText} · {result.action.sentence}
    </Text>
    <Text>{result.sourceText}</Text>

    <Notices notices={result.notices} />

    <Figures table={result.facts} />
    <Figures table={result.components} />

    <Text>
      Reason codes:{' '}
      {result.reasonCodes.length === 0 ? NO_DATA : result.reasonCodes.join(', ')}
    </Text>

    <Stack space="space.050">
      <Heading as="h4" size="xsmall">
        Why this verdict
      </Heading>
      <Text>{result.template}</Text>
      {result.narrative === null ? null : <Text>{result.narrative}</Text>}
      {result.suggestions.map((suggestion, index) => (
        <Text key={`score-suggestion-${index}`}>· {suggestion}</Text>
      ))}
    </Stack>

    <PathToAllowBlock section={result.pathToAllow} />

    {result.completeness === null ? null : (
      <Stack space="space.100">
        <Heading as="h4" size="xsmall">
          Context completeness behind this score
        </Heading>
        <Figures table={result.completeness.table} />
      </Stack>
    )}
  </Stack>
);

/* -------------------------------------------------------------------------- */
/* Page                                                                       */
/* -------------------------------------------------------------------------- */

type LoadState =
  | { status: 'loading' }
  | { status: 'loaded'; data: PanelData }
  | { status: 'refused'; refusal: RefusalView };

type ScoreState =
  | { status: 'idle' }
  | { status: 'scoring' }
  | { status: 'scored'; result: ScoreResultView }
  | { status: 'refused'; refusal: RefusalView };

const Panel = () => {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [pullRequests, setPullRequests] = useState<PanelPullRequestList | null>(null);
  const [pullRequestRefusal, setPullRequestRefusal] = useState<RefusalView | null>(null);
  const [selectedPr, setSelectedPr] = useState<string>('');
  const [paths, setPaths] = useState('');
  const [summary, setSummary] = useState('');
  const [authorship, setAuthorship] = useState<string>('');
  const [narrative, setNarrative] = useState(false);
  const [score, setScore] = useState<ScoreState>({ status: 'idle' });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshRefusal, setRefreshRefusal] = useState<RefusalView | null>(null);
  const [overrideVerdictId, setOverrideVerdictId] = useState<string | null>(null);
  const [justification, setJustification] = useState('');
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [approvalNotices, setApprovalNotices] = useState<readonly NoticeView[]>([]);
  const [approvalRefusal, setApprovalRefusal] = useState<RefusalView | null>(null);

  const applyLoad = useCallback((response: PanelResponse<PanelData>) => {
    setLoad(
      response.ok
        ? { status: 'loaded', data: response }
        : { status: 'refused', refusal: refusalView(response) },
    );
  }, []);

  const reload = useCallback(async () => {
    applyLoad(await panelClient.getPanelData());
  }, [applyLoad]);

  useEffect(() => {
    void (async () => {
      applyLoad(await panelClient.getPanelData());

      const linked = await panelClient.listLinkedPullRequests();

      if (linked.ok) {
        setPullRequests(linked);
      } else {
        // Dev-info is an optional capability: a refusal here means the paste-paths flow is the
        // way in, not that the panel is broken, so it is reported beside the form.
        setPullRequestRefusal(refusalView(linked));
      }
    })();
  }, [applyLoad]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setRefreshRefusal(null);

    const response = await panelClient.refreshContract();

    if (response.ok) {
      await reload();
    } else {
      setRefreshRefusal(refusalView(response));
    }

    setRefreshing(false);
  }, [reload]);

  const prByValue = useMemo(() => {
    const entries = new Map<string, PullRequestRefView>();

    for (const pr of pullRequests?.pullRequests ?? []) {
      entries.set(`${pr.ref.repository}#${pr.ref.id}`, pr.ref);
    }

    return entries;
  }, [pullRequests]);

  const runScore = useCallback(async () => {
    setScore({ status: 'scoring' });

    const ref = prByValue.get(selectedPr) ?? null;
    const payload: ScorePullRequestPayload = {
      ...(ref === null ? { preflight: true } : { pullRequest: ref }),
      ...(paths.trim() === '' ? {} : { changedPaths: paths }),
      ...(summary.trim() === '' ? {} : { diffSummary: summary }),
      ...(authorship === '' ? {} : { authorshipType: authorship as AuthorshipType }),
      ...(narrative ? { narrative: true } : {}),
    };

    const response = await panelClient.scorePullRequest(payload);

    if (response.ok) {
      setScore({ status: 'scored', result: scoreResultView(response) });
      await reload();
    } else {
      setScore({ status: 'refused', refusal: refusalView(response) });
    }
  }, [authorship, narrative, paths, prByValue, reload, selectedPr, summary]);

  const requestOverride = useCallback(
    async (verdictId: string) => {
      setApprovalBusy(true);
      setApprovalRefusal(null);

      const response = await panelClient.requestApproval({ verdictId, justification });

      if (response.ok) {
        setApprovalNotices(approvalRequestNotices(response));
        setOverrideVerdictId(null);
        setJustification('');
        await reload();
      } else {
        setApprovalRefusal(refusalView(response));
      }

      setApprovalBusy(false);
    },
    [justification, reload],
  );

  const settle = useCallback(
    async (requestId: string, decision: 'APPROVE' | 'REJECT') => {
      setApprovalBusy(true);
      setApprovalRefusal(null);

      const response = await panelClient.resolveApproval({ requestId, decision });

      if (response.ok) {
        setApprovalNotices(approvalDecisionNotices(response));
        await reload();
      } else {
        setApprovalRefusal(refusalView(response));
      }

      setApprovalBusy(false);
    },
    [reload],
  );

  if (load.status === 'loading') {
    return (
      <Stack space="space.100">
        <Heading as="h2" size="medium">
          Intent Drift Guard
        </Heading>
        <Spinner label="Loading the intent contract and decisions for this work item" size="medium" />
      </Stack>
    );
  }

  if (load.status === 'refused') {
    return (
      <Stack space="space.150">
        <Heading as="h2" size="medium">
          Intent Drift Guard
        </Heading>
        <Refusal refusal={load.refusal} />
      </Stack>
    );
  }

  const data = load.data;
  const contract = contractSectionView(data.contract);
  const history = historyNoticeView(data.history, data.budget);
  const cards = data.verdicts.map((verdict: PanelVerdictView) =>
    verdictCardWithApproval(verdict, data.contract.version, data.viewerAccountId),
  );
  const linked = pullRequests === null ? null : pullRequestListView(pullRequests);
  const scoreCompleteness = completenessView(data.contract.completeness, data.workItemKey);

  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Heading as="h1" size="large">
          Intent Drift Guard · {data.workItemKey}
        </Heading>
        <Text>
          What this work item declares, every decision scored against it, and the controls to
          score a change or settle an override. Only records you are permitted to read are shown.
        </Text>
        <Notices notices={loadNotices(data.configFallback, data.budget)} />
      </Stack>

      {refreshRefusal === null ? null : <Refusal refusal={refreshRefusal} />}

      <ContractSection section={contract} onRefresh={refresh} isRefreshing={refreshing} />

      <Stack space="space.200">
        <Stack space="space.100">
          <Heading as="h2" size="medium">
            Decisions on this work item
          </Heading>
          <Inline space="space.100" alignBlock="center">
            <Lozenge appearance={history.appearance}>{history.label}</Lozenge>
            <Text>{history.summary}</Text>
          </Inline>
          <Notices notices={history.notices} />
        </Stack>

        {approvalNotices.length === 0 ? null : <Notices notices={approvalNotices} />}
        {approvalRefusal === null ? null : <Refusal refusal={approvalRefusal} />}

        {cards.length === 0 ? (
          <EmptyState
            header="No decisions recorded yet"
            description={`Nothing has been scored against ${data.workItemKey} that you can read. Score a change below to produce the first verdict.`}
          />
        ) : (
          <Stack space="space.300">
            {cards.map((card) => (
              <VerdictCard
                key={card.verdictId}
                card={card}
                overrideVerdictId={overrideVerdictId}
                justification={justification}
                onOpenOverride={(verdictId) => {
                  setOverrideVerdictId(verdictId);
                  setJustification('');
                }}
                onJustificationChange={setJustification}
                onRequestOverride={requestOverride}
                onSettle={settle}
                busy={approvalBusy}
              />
            ))}
          </Stack>
        )}
      </Stack>

      <Stack space="space.200">
        <Stack space="space.100">
          <Heading as="h2" size="medium">
            Score a change
          </Heading>
          <Text>
            Pick a linked pull request, or paste the paths you are about to touch to score work
            that does not exist yet. Scoring runs as you, inside the panel budget, and records a
            decision.
          </Text>
          {scoreCompleteness.partial ? (
            <Text>
              The contract in force was assembled from incomplete context (
              {scoreCompleteness.omittedCategories.join(', ') || NO_DATA}), so a verdict produced
              now will carry PARTIAL_CONTEXT.
            </Text>
          ) : null}
        </Stack>

        {pullRequestRefusal === null ? null : <Refusal refusal={pullRequestRefusal} />}
        {linked === null ? null : <Notices notices={linked.notices} />}

        {linked !== null && linked.available ? (
          <Stack space="space.100">
            <Figures table={linked.table} />
            <Box>
              <Label labelFor={PANEL_INPUTS.pullRequest.id}>
                {PANEL_INPUTS.pullRequest.label}
              </Label>
              <Select
                inputId={PANEL_INPUTS.pullRequest.id}
                name="pullRequest"
                options={[{ label: 'None — score as pre-flight', value: '' }, ...linked.options]}
                value={
                  selectedPr === ''
                    ? { label: 'None — score as pre-flight', value: '' }
                    : (linked.options.find((option) => option.value === selectedPr) ?? {
                        label: selectedPr,
                        value: selectedPr,
                      })
                }
                onChange={(option: { value?: string } | null) => setSelectedPr(option?.value ?? '')}
              />
              <HelperMessage>{PANEL_INPUTS.pullRequest.helper}</HelperMessage>
            </Box>
          </Stack>
        ) : null}

        <Box>
          <Label labelFor={PANEL_INPUTS.changedPaths.id}>{PANEL_INPUTS.changedPaths.label}</Label>
          <TextArea
            id={PANEL_INPUTS.changedPaths.id}
            name="changedPaths"
            value={paths}
            placeholder={'src/payments/refund.ts\nsrc/payments/README.md'}
            onChange={(event) =>
              setPaths(typeof event.target?.value === 'string' ? event.target.value : '')
            }
          />
          <HelperMessage>{PANEL_INPUTS.changedPaths.helper}</HelperMessage>
        </Box>

        <Box>
          <Label labelFor={PANEL_INPUTS.diffSummary.id}>{PANEL_INPUTS.diffSummary.label}</Label>
          <Textfield
            id={PANEL_INPUTS.diffSummary.id}
            name="diffSummary"
            value={summary}
            placeholder="Adds a refund path to the payments service"
            onChange={(event) =>
              setSummary(typeof event.target?.value === 'string' ? event.target.value : '')
            }
          />
          <HelperMessage>{PANEL_INPUTS.diffSummary.helper}</HelperMessage>
        </Box>

        <Box>
          <Label labelFor={PANEL_INPUTS.authorship.id}>{PANEL_INPUTS.authorship.label}</Label>
          <Select
            inputId={PANEL_INPUTS.authorship.id}
            name="authorshipType"
            options={[...AUTHORSHIP_OPTIONS]}
            value={
              AUTHORSHIP_OPTIONS.find((option) => option.value === authorship) ??
              AUTHORSHIP_OPTIONS[0]
            }
            onChange={(option: { value?: string } | null) => setAuthorship(option?.value ?? '')}
          />
          <HelperMessage>{PANEL_INPUTS.authorship.helper}</HelperMessage>
        </Box>

        <Box>
          <Label labelFor={PANEL_INPUTS.narrative.id}>{PANEL_INPUTS.narrative.label}</Label>
          <Toggle
            id={PANEL_INPUTS.narrative.id}
            name="narrative"
            label={PANEL_INPUTS.narrative.label}
            isChecked={narrative}
            onChange={(event) => setNarrative(event?.target?.checked === true)}
          />
          <HelperMessage>{PANEL_INPUTS.narrative.helper}</HelperMessage>
        </Box>

        <Inline space="space.100" alignBlock="center">
          <Button
            appearance="primary"
            isDisabled={score.status === 'scoring'}
            onClick={runScore}
          >
            {selectedPr === ''
              ? `Score the pasted paths against ${data.workItemKey}`
              : `Score pull request ${selectedPr} against ${data.workItemKey}`}
          </Button>
          {score.status === 'scoring' ? (
            <Spinner label="Scoring the change against the declared intent" size="medium" />
          ) : null}
        </Inline>

        {score.status === 'refused' ? <Refusal refusal={score.refusal} /> : null}
        {score.status === 'scored' ? <ScoreResult result={score.result} /> : null}
      </Stack>

      <Stack space="space.050">
        <Heading as="h3" size="small">
          About this panel
        </Heading>
        <Text>
          Contract version {formatCount(data.contract.version)} · configuration version{' '}
          {formatCount(data.configVersion)} · {formatPlural(data.history.scanned, 'record')}{' '}
          scanned · assembled {formatInstant(data.contract.assembledAt)}. Verdicts are produced by
          the app, never by an agent, and an agent can neither amend this contract nor approve an
          override.
        </Text>
      </Stack>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <Panel />
  </React.StrictMode>,
);
