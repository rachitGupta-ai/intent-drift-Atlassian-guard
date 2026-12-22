/**
 * Sanity tests for the MCP response shaping (Req 3.4, 17.2, 17.3, 17.4, 17.6).
 *
 * The shaping is the only thing an external client ever sees, so these tests go through the real
 * handlers rather than hand-built views: {@link createMcpTools} wraps the same four handlers the
 * Rovo agent calls, with the channel pinned to `MCP`, and every service behind them is a fake.
 * No network, no KVS, no LLM. The one real collaborator is the explanation generator, bound with
 * no LLM client, because its deterministic template is pure and a fake would be free to produce
 * evidence the real one never would — and the Req 17.3 lists are read off exactly that evidence.
 *
 * What is covered:
 *
 * - each of the four tools shaped for MCP, including the PREFLIGHT marking, `AGENT` authorship,
 *   the caller as Agent_Operator, and the suggestion / warning fields;
 * - a `DENIED` refusal carrying no action, no Verdict, and no Drift_Score;
 * - a `FAILED` refusal carrying only the fixed message for its code — not the thrown error's
 *   message, not its stack, and no `detail`;
 * - the approval result having no `justification` property at all, at compile time and at run
 *   time;
 * - no secret in any shaped response, planted in contract text, a change summary, and an
 *   override justification.
 */

import { describe, expect, it, vi } from 'vitest';

import type { StoredContract } from '../../adapters/storage/contractRepository';
import { defaultConfiguration } from '../../core/config';
import type { Deadline } from '../../core/deadline';
import { REDACTION_PREFIX } from '../../core/redact';
import type {
  Actor,
  ApprovalRequest,
  ChangeSet,
  CompletenessCategory,
  CompletenessEntry,
  DecisionRecord,
  DriftConfiguration,
  IntentContract,
  Verdict,
} from '../../core/types';
import type { ApprovalRequestResult } from '../../services/approvalService';
import { requestIdFor } from '../../services/approvalService';
import type { PreflightRequest } from '../../services/changeSetIngestor';
import { createExplanationGenerator } from '../../services/explanationGenerator';
import {
  ContractAccessDeniedError,
  type ContractResult,
} from '../../services/intentContractBuilder';
import type { VerdictOutcome } from '../../services/verdictService';
import { createActionSurface } from './index';
import {
  MCP_BUDGET_MS,
  MCP_ENVELOPE_VERSION,
  MCP_FAILURE_MESSAGES,
  MCP_MODULE_KEY,
  MCP_NEXT_STEPS,
  MCP_TOOL_KEYS,
  createMcpTools,
  type McpApprovalResult,
  type McpResponse,
  type McpToolSurface,
} from './mcpResponse';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const WORK_ITEM = 'IDG-42';
const CALLER = 'acct-agent-operator';
const AUTHOR = 'acct-author';
const VERDICT_ID = 'v-1';
const AT = '2025-03-10T12:00:00.000Z';
const CFG: DriftConfiguration = defaultConfiguration();

/** A github token shape the built-in patterns remove; recognisable in an assertion. */
const SECRET = 'ghp_abcdefghijklmnopqrstuvwxyz0123';

const RETRIEVED: CompletenessEntry = { state: 'RETRIEVED', reason: null };

const categories = (): Record<CompletenessCategory, CompletenessEntry> => ({
  WORK_ITEM: RETRIEVED,
  PARENT_EPIC: RETRIEVED,
  CONFLUENCE_PAGES: RETRIEVED,
  LINKED_WORK_ITEMS: RETRIEVED,
  GOALS: RETRIEVED,
  TEAM_OWNERSHIP: RETRIEVED,
  DEPENDENCIES: RETRIEVED,
});

const contractOf = (overrides: Partial<IntentContract> = {}): IntentContract => ({
  workItemKey: WORK_ITEM,
  version: 3,
  contentHash: 'a'.repeat(64),
  status: 'OK',
  intentSources: [
    {
      ref: `jira:${WORK_ITEM}`,
      category: 'WORK_ITEM',
      title: 'Add rate limiting to the public API',
      retrievedAt: AT,
    },
  ],
  acceptanceCriteria: [
    { id: 'ac-1', text: 'Requests above the limit return 429', sourceRef: `jira:${WORK_ITEM}` },
    { id: 'ac-2', text: 'The limit is configurable per client', sourceRef: `jira:${WORK_ITEM}` },
  ],
  declaredAreas: [{ kind: 'PATH_GLOB', value: 'src/api/**', sourceRef: `jira:${WORK_ITEM}` }],
  dependencies: [],
  goals: [],
  priorDecisionRecordIds: [],
  contextCompleteness: { categories: categories(), partial: false },
  assembledAt: AT,
  ...overrides,
});

const contractResultOf = (overrides: Partial<ContractResult> = {}): ContractResult => ({
  contract: contractOf(),
  provenance: 'REUSED',
  contentHash: 'a'.repeat(64),
  version: 3,
  previousVersion: 2,
  markers: {},
  hashVerified: true,
  ...overrides,
});

const storedOf = (overrides: Partial<StoredContract> = {}): StoredContract => ({
  contract: contractOf(),
  version: 3,
  hashVerified: true,
  contentHash: 'a'.repeat(64),
  ...overrides,
});

const verdictOf = (overrides: Partial<Verdict> = {}): Verdict => ({
  id: VERDICT_ID,
  action: 'BLOCK',
  driftScore: 0.81,
  componentScores: {
    scope: { value: 0.9 },
    criteria: { value: 0.8 },
    blast: { value: 0.3 },
  },
  matchedRules: [],
  reasonCodes: ['PREFLIGHT'],
  decidingRule: 'THRESHOLD',
  contractVersion: 3,
  contractHash: 'a'.repeat(64),
  changeSetHash: 'b'.repeat(64),
  configVersion: CFG.version,
  authorshipType: 'AGENT',
  // What the ingestor stamps on anything arriving through an action or an MCP tool (Req 17.4).
  preflight: true,
  coverageProvider: 'DETERMINISTIC',
  surface: 'MCP',
  createdAt: AT,
  ...overrides,
});

const recordOf = (verdict: Verdict, overrides: Partial<DecisionRecord> = {}): DecisionRecord => ({
  id: verdict.id,
  kind: 'VERDICT',
  workItemKey: WORK_ITEM,
  verdict,
  preflight: verdict.preflight,
  writeBackState: 'DONE',
  actor: AUTHOR,
  createdAt: verdict.createdAt,
  ...overrides,
});

const changeSetOf = (overrides: Partial<ChangeSet> = {}): ChangeSet => ({
  changeSetHash: 'b'.repeat(64),
  workItemKey: WORK_ITEM,
  // One inside the declared area, one outside it, so the evidence has an out-of-scope path.
  changedPaths: ['src/api/limiter.ts', 'infra/deploy.yaml'],
  diffSummary: 'adds a token-bucket limiter and redeploys the gateway',
  commitMessages: [],
  // What the ingestor assigns to anything arriving through an action or MCP tool (Req 17.2).
  authorshipType: 'AGENT',
  agentOperator: CALLER,
  source: 'PREFLIGHT',
  ...overrides,
});

const approvalOf = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  id: requestIdFor(VERDICT_ID),
  verdictId: VERDICT_ID,
  requester: CALLER,
  justification: 'the rollback plan is documented and the migration was reviewed',
  eligibleApprovers: ['acct-lead'],
  status: 'PENDING',
  originalAction: 'BLOCK',
  fromProtectedArea: false,
  createdAt: AT,
  expiresAt: '2025-03-11T12:00:00.000Z',
  ...overrides,
});

const explanations = createExplanationGenerator({});

/**
 * The scoring run's Component_Scores, whose `detail` is where the Req 17.3 lists come from.
 *
 * A *recorded* Verdict carries none of this — `detail` is dropped on persistence (Req 22.3) —
 * which is exactly why a pre-flight response can name the out-of-scope path and an explanation of
 * a stored Verdict cannot.
 */
const componentsOf = (): VerdictOutcome['components'] => ({
  scope: {
    value: 0.9,
    detail: {
      unmatchedPaths: ['infra/deploy.yaml'],
      matchedPaths: ['src/api/limiter.ts'],
      declaredAreaCount: 1,
    },
  },
  criteria: {
    value: 0.8,
    detail: { assessments: { 'ac-1': 'ADDRESSED', 'ac-2': 'NOT_ADDRESSED' } },
  },
  blast: { value: 0.3 },
});

const outcomeOf = (overrides: Partial<VerdictOutcome> = {}): VerdictOutcome => {
  const verdict = overrides.verdict ?? verdictOf();
  const contract = overrides.contract === undefined ? contractOf() : overrides.contract;
  const components = overrides.components ?? componentsOf();

  return {
    verdict,
    explanation: explanations.explain(verdict, contract ?? contractOf(), CFG, components),
    changeSet: changeSetOf(overrides.changeSet),
    contract,
    contractProvenance: 'REUSED',
    components,
    changedPathsCompleteness: RETRIEVED,
    record: recordOf(verdict),
    persisted: true,
    writeBackQueued: true,
    budgetExceeded: false,
    engineError: false,
    elapsedMs: 120,
    ...overrides,
  };
};

const acceptedOf = (): ApprovalRequestResult => ({
  ok: true,
  request: approvalOf(),
  eligibility: { approvers: ['acct-lead'], routedToProjectAdmins: false, excluded: [AUTHOR] },
  created: true,
  adminsUnresolved: false,
  membershipUnresolved: false,
});

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

/** The Forge invocation context, which is the platform's statement and never the agent's. */
const forgeContext = (accountId: unknown = CALLER): unknown => ({
  principal: { accountId },
});

interface Overrides {
  readonly contract?: () => Promise<ContractResult>;
  readonly outcome?: () => Promise<VerdictOutcome>;
  readonly approval?: () => Promise<ApprovalRequestResult>;
  readonly record?: () => Promise<DecisionRecord | null>;
  readonly stored?: () => Promise<StoredContract | null>;
}

interface Harness {
  readonly tools: McpToolSurface;
  readonly warnings: readonly string[];
}

const harness = (overrides: Overrides = {}): Harness => {
  const warnings: string[] = [];

  const contracts = {
    getOrAssemble: vi.fn(
      async (_key: string, _actor: Actor, _deadline: Deadline): Promise<ContractResult> =>
        overrides.contract === undefined ? contractResultOf() : overrides.contract(),
    ),
    getVersion: vi.fn(
      async (_key: string, _version: number, _deadline: Deadline): Promise<StoredContract | null> =>
        overrides.stored === undefined ? storedOf() : overrides.stored(),
    ),
  };

  const verdicts = {
    evaluatePreflight: vi.fn(
      async (
        _request: PreflightRequest,
        _actor: Actor,
        _surface: string,
        _eventTimestamp: string,
      ): Promise<VerdictOutcome> =>
        overrides.outcome === undefined ? outcomeOf() : overrides.outcome(),
    ),
  };

  const approvals = {
    request: vi.fn(
      async (): Promise<ApprovalRequestResult> =>
        overrides.approval === undefined ? acceptedOf() : overrides.approval(),
    ),
  };

  const audit = {
    get: vi.fn(
      async (): Promise<DecisionRecord | null> =>
        overrides.record === undefined ? recordOf(verdictOf()) : overrides.record(),
    ),
  };

  const actions = createActionSurface({
    config: () => CFG,
    logger: { debug: (): void => {}, warn: (event: string): void => void warnings.push(event) },
    contracts,
    verdicts,
    approvals,
    audit,
    explanations,
    now: () => AT,
    clock: () => 0,
  });

  return { tools: createMcpTools(actions, { cfg: CFG }), warnings };
};

/** Narrows to the success arm, failing with the refusal's own words when it is not one. */
const resultOf = <T>(response: McpResponse<T>): T => {
  if (!response.ok) {
    throw new Error(`expected a result, got ${response.outcome}: ${response.message}`);
  }

  return response.result;
};

/** Narrows to a refusal, so the three refusal kinds can be read without a cast. */
const refusalOf = <T>(response: McpResponse<T>): Exclude<McpResponse<T>, { ok: true }> => {
  if (response.ok) {
    throw new Error('expected a refusal, got a result');
  }

  return response;
};

/** Every key reachable from a shaped response, for "this field does not exist" assertions. */
const keysOf = (value: unknown, found: Set<string> = new Set()): Set<string> => {
  if (Array.isArray(value)) {
    for (const item of value) {
      keysOf(item, found);
    }
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      found.add(key);
      keysOf(item, found);
    }
  }

  return found;
};

/* -------------------------------------------------------------------------- */
/* Compile-time shape                                                         */
/* -------------------------------------------------------------------------- */

/**
 * The structural half of the justification claim (Req 12.1).
 *
 * Resolves only because the key is absent from the result type. Adding `justification` to
 * {@link McpApprovalResult} breaks the build before any runtime test notices.
 */
type Excludes<T, Key extends string> = Key extends keyof T ? false : true;

const SHAPE_EXCLUDES = {
  approvalJustification: true satisfies Excludes<McpApprovalResult, 'justification'>,
} as const;

/* -------------------------------------------------------------------------- */
/* The four tools                                                             */
/* -------------------------------------------------------------------------- */

describe('the four tools shaped for MCP (Req 17.1, 17.3)', () => {
  it('names itself on every response, with the MCP surface and the 12 s budget (Req 11.1)', async () => {
    const { tools } = harness();

    const response = await tools.scoreChangeDrift(
      { workItemKey: WORK_ITEM, changedPaths: 'src/api/limiter.ts, infra/deploy.yaml' },
      forgeContext(),
    );

    expect(response.tool).toBe('score_change_drift');
    expect(response.toolKey).toBe(MCP_TOOL_KEYS.score_change_drift);
    expect(response.mcpModule).toBe(MCP_MODULE_KEY);
    expect(response.envelopeVersion).toBe(MCP_ENVELOPE_VERSION);
    expect(response.surface).toBe('MCP');
    // min(actionBudgetMs, decisionBudgetMs), not the panel's 20 s.
    expect(response.budgetMs).toBe(MCP_BUDGET_MS);
    expect(response.budgetMs).toBe(Math.min(CFG.actionBudgetMs, CFG.decisionBudgetMs));
    expect(response.budgetMs).toBe(12_000);
  });

  it('get_intent_contract returns the contract, the completeness report, and read-only status', async () => {
    const { tools } = harness();

    const result = resultOf(await tools.getIntentContract({ workItemKey: WORK_ITEM }, forgeContext()));

    expect(result.workItemKey).toBe(WORK_ITEM);
    expect(result.contractVersion).toBe(3);
    expect(result.versioned).toBe(true);
    expect(result.lineageVerified).toBe(true);
    expect(result.contract.acceptanceCriteria).toHaveLength(2);
    expect(result.contract.declaredAreas[0]?.value).toBe('src/api/**');
    expect(result.partialContext).toBe(false);
    expect(result.partialContextWarning).toBeNull();
    expect(result.insufficientIntent).toBe(false);
    // No tool on this surface creates, amends, or deletes a contract (Req 2.5, 16.8).
    expect(result.mutable).toBe(false);
  });

  it('score_change_drift returns the pre-flight envelope: verdict, drift, suggestions (Req 17.3)', async () => {
    const { tools } = harness();

    const result = resultOf(
      await tools.scoreChangeDrift(
        {
          workItemKey: WORK_ITEM,
          changedPaths: 'src/api/limiter.ts, infra/deploy.yaml',
          changeSummary: 'adds a limiter and redeploys the gateway',
        },
        forgeContext(),
      ),
    );

    expect(result.decision).toBe('BLOCK');
    expect(result.nextStep).toBe(MCP_NEXT_STEPS.BLOCK);
    expect(result.driftScore).toBe(0.81);
    expect(result.reasonCodes).toEqual(['PREFLIGHT']);
    expect(result.decidingRule).toBe('THRESHOLD');
    expect(result.verdict.id).toBe(VERDICT_ID);
    expect(result.components.map((component) => component.key)).toEqual([
      'scope',
      'criteria',
      'blast',
    ]);
    // Req 17.3's three lists, lifted out of the explanation's evidence.
    expect(result.outOfScopePaths).toEqual(['infra/deploy.yaml']);
    expect(result.outOfScopePathTotal).toBe(1);
    expect(result.unaddressedCriteria.map((criterion) => criterion.id)).toEqual(['ac-2']);
    expect(result.unaddressedCriteriaTotal).toBe(1);
    expect(result.suggestions.length).toBeGreaterThan(0);
    expect(result.explanation.template).not.toBe('');
    expect(result.partialContextWarning).toBeNull();
    expect(result.contract.version).toBe(3);
    expect(result.agentSuppliedCoverage).toBeNull();
    expect(result.degraded).toEqual({
      budgetExceeded: false,
      engineError: false,
      scoreUnavailable: false,
      persisted: true,
    });
  });

  it('marks the Decision_Record PREFLIGHT, with AGENT authorship and the caller as operator (Req 17.2, 17.4)', async () => {
    const { tools } = harness();

    const result = resultOf(
      await tools.scoreChangeDrift(
        // An agent declaring itself human, and nominating an approver, in the payload. Neither is
        // a declared input, so neither is read (Req 8.4, 12.4, 17.2).
        {
          workItemKey: WORK_ITEM,
          changedPaths: 'src/api/limiter.ts, infra/deploy.yaml',
          authorshipType: 'HUMAN',
          approver: CALLER,
        },
        forgeContext(),
      ),
    );

    expect(result.preflight).toBe(true);
    expect(result.decisionRecord).toEqual({
      id: VERDICT_ID,
      kind: 'VERDICT',
      preflight: true,
      persisted: true,
    });
    expect(result.authorship.type).toBe('AGENT');
    expect(result.authorship.agentOperator).toBe(CALLER);
    expect(result.authorship.assignedBy).toBe('APP');
    expect(result.authorship.declaredByCaller).toBe(false);
    expect(result.changeSet.source).toBe('PREFLIGHT');
    expect(result.verdict.surface).toBe('MCP');
  });

  it('request_approval returns a PENDING request and says where a human settles it (Req 12.4)', async () => {
    const { tools } = harness();

    const result = resultOf(
      await tools.requestApproval(
        {
          verdictId: VERDICT_ID,
          justification: 'the rollback plan is documented and the migration was reviewed',
        },
        forgeContext(),
      ),
    );

    expect(result.requestId).toBe(requestIdFor(VERDICT_ID));
    expect(result.verdictId).toBe(VERDICT_ID);
    expect(result.status).toBe('PENDING');
    expect(result.originalAction).toBe('BLOCK');
    expect(result.eligibleApprovers).toEqual(['acct-lead']);
    expect(result.excludedCandidates).toEqual([AUTHOR]);
    expect(result.requester).toBe(CALLER);
    expect(result.created).toBe(true);
    expect(result.approvalHappensIn).toBe('JIRA_ISSUE_PANEL');
    expect(result.approvableByThisTool).toBe(false);
    expect(result.note).not.toBe('');
  });

  it('explain_verdict returns the explanation, its evidence, and any warnings (Req 16.6, 17.3)', async () => {
    const { tools } = harness();

    const result = resultOf(await tools.explainVerdict({ verdictId: VERDICT_ID }, forgeContext()));

    expect(result.verdictId).toBe(VERDICT_ID);
    expect(result.decision).toBe('BLOCK');
    expect(result.decidingRule).toBe('THRESHOLD');
    expect(result.driftScore).toBe(0.81);
    expect(result.explanation.template).not.toBe('');
    expect(result.explanation.narrative).toBeNull();
    expect(result.contractVersionAvailable).toBe(true);
    expect(result.preflight).toBe(true);
    expect(result.verdictSurface).toBe('MCP');
    expect(result.warnings).toEqual([]);
    // Present, and empty: a recorded Verdict carries no component detail, so the explanation of
    // one names no out-of-scope path and offers no path-level suggestion (Req 22.3).
    expect(result.suggestions).toEqual([]);
    expect(result.outOfScopePaths).toEqual([]);
    expect(result.outOfScopePathTotal).toBe(0);
    expect(result.unaddressedCriteria).toEqual([]);
  });

  it('carries the warning when the cited contract version is gone (Req 3.4, 18.5)', async () => {
    const { tools } = harness({ stored: async () => null });

    const result = resultOf(await tools.explainVerdict({ verdictId: VERDICT_ID }, forgeContext()));

    expect(result.contractVersionAvailable).toBe(false);
    expect(result.warnings.length).toBeGreaterThan(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Partial-context warning (Req 3.4)                                          */
/* -------------------------------------------------------------------------- */

describe('the partial-context warning reaches the MCP client (Req 3.4, 17.3)', () => {
  /** A contract whose Confluence pages could not be read, so the warning must be non-null. */
  const partialContract = (): IntentContract =>
    contractOf({
      contextCompleteness: {
        categories: {
          ...categories(),
          CONFLUENCE_PAGES: { state: 'POSSIBLY_OMITTED', reason: 'NO_PERMISSION' },
        },
        partial: true,
      },
    });

  it('score_change_drift names the unreadable category in the warning and categories list', async () => {
    const contract = partialContract();
    const { tools } = harness({
      outcome: async () => outcomeOf({ contract }),
    });

    const result = resultOf(
      await tools.scoreChangeDrift(
        { workItemKey: WORK_ITEM, changedPaths: 'src/api/limiter.ts, infra/deploy.yaml' },
        forgeContext(),
      ),
    );

    expect(result.partialContextWarning).not.toBeNull();
    expect(result.partialContextWarning?.trim()).not.toBe('');
    expect(result.partialContextCategories.join(' ')).toContain('CONFLUENCE_PAGES');
    expect(result.partialContextCategories.join(' ')).toContain('NO_PERMISSION');
    // The warning qualifies the Verdict; it does not replace it.
    expect(result.decision).toBe('BLOCK');
    expect(result.preflight).toBe(true);
  });

  it('get_intent_contract flags partial context and carries the same warning', async () => {
    const contract = partialContract();
    const { tools } = harness({ contract: async () => contractResultOf({ contract }) });

    const result = resultOf(await tools.getIntentContract({ workItemKey: WORK_ITEM }, forgeContext()));

    expect(result.partialContext).toBe(true);
    expect(result.partialContextWarning).not.toBeNull();
  });

  it('explain_verdict carries the warning when the cited contract was partial', async () => {
    const contract = partialContract();
    const { tools } = harness({ stored: async () => storedOf({ contract }) });

    const result = resultOf(await tools.explainVerdict({ verdictId: VERDICT_ID }, forgeContext()));

    expect(result.partialContextWarning).not.toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Refusals                                                                   */
/* -------------------------------------------------------------------------- */

describe('refusals carry no Verdict, no action, and no Drift_Score (Req 11.5)', () => {
  it('shapes a permission denial as DENIED, with nothing a client could read as a verdict', async () => {
    const { tools } = harness({
      contract: async () => {
        throw new ContractAccessDeniedError(WORK_ITEM, 'BROWSE_DENIED');
      },
    });

    const refusal = refusalOf(
      await tools.getIntentContract({ workItemKey: WORK_ITEM }, forgeContext()),
    );

    expect(refusal.outcome).toBe('DENIED');
    expect(refusal.outcome === 'DENIED' && refusal.denial).toBe('FORBIDDEN');
    expect(refusal.message).toContain(WORK_ITEM);
    // Categorical context only.
    expect(refusal.outcome === 'DENIED' && refusal.detail).toEqual({
      denial: 'BROWSE_DENIED',
      workItemKey: WORK_ITEM,
    });

    const keys = keysOf(refusal);
    for (const forbidden of ['verdict', 'decision', 'action', 'driftScore', 'result']) {
      expect(keys.has(forbidden)).toBe(false);
    }
  });

  it('shapes a call with no authenticated account as DENIED (Req 17.6)', async () => {
    const { tools } = harness();

    const refusal = refusalOf(
      await tools.scoreChangeDrift(
        { workItemKey: WORK_ITEM, changedPaths: 'src/api/limiter.ts' },
        forgeContext(''),
      ),
    );

    expect(refusal.outcome).toBe('DENIED');
    expect(refusal.outcome === 'DENIED' && refusal.denial).toBe('UNAUTHENTICATED');
    expect(keysOf(refusal).has('decision')).toBe(false);
  });

  it('shapes a thrown collaborator as FAILED with only the fixed message (Req 22.4)', async () => {
    const leaky = new Error(`postgres://admin:${SECRET}@db.internal:5432 refused the connection`);
    const { tools, warnings } = harness({
      outcome: async () => {
        throw leaky;
      },
    });

    const refusal = refusalOf(
      await tools.scoreChangeDrift(
        { workItemKey: WORK_ITEM, changedPaths: 'src/api/limiter.ts' },
        forgeContext(),
      ),
    );

    expect(refusal.outcome).toBe('FAILED');
    expect(refusal.outcome === 'FAILED' && refusal.failure).toBe('ENGINE_ERROR');
    // The fixed message for the code, not the handler's prose and not the error's own words.
    expect(refusal.message).toBe(MCP_FAILURE_MESSAGES.ENGINE_ERROR);
    expect(refusal.message).not.toContain(WORK_ITEM);
    expect(refusal.outcome === 'FAILED' && refusal.fields).toBeNull();
    // No `detail`: the code and its message are the whole answer.
    expect(keysOf(refusal).has('detail')).toBe(false);

    const serialized = JSON.stringify(refusal);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain('db.internal');
    expect(serialized).not.toContain('postgres');
    // Only the error's category was logged.
    expect(warnings).toEqual(['action.scoreChangeDrift.failed']);
  });

  it('shapes a schema error as FAILED, naming each unusable input (Req 16.7)', async () => {
    const { tools } = harness();

    const refusal = refusalOf(await tools.scoreChangeDrift({ workItemKey: 'nope' }, forgeContext()));

    expect(refusal.outcome).toBe('FAILED');
    expect(refusal.outcome === 'FAILED' && refusal.failure).toBe('INVALID_INPUT');
    expect(refusal.message).toBe(MCP_FAILURE_MESSAGES.INVALID_INPUT);
    expect(
      refusal.outcome === 'FAILED' && (refusal.fields ?? []).map((entry) => entry.field),
    ).toEqual(['workItemKey', 'changedPaths']);
  });

  it('shapes a missing verdict id as REFUSED, not as a fault (Req 16.6)', async () => {
    const { tools } = harness({ record: async () => null });

    const refusal = refusalOf(await tools.explainVerdict({ verdictId: 'v-404' }, forgeContext()));

    expect(refusal.outcome).toBe('REFUSED');
    expect(refusal.outcome === 'REFUSED' && refusal.refusal).toBe('NOT_FOUND');
    expect(refusal.message).toContain('this installation');
    expect(keysOf(refusal).has('verdict')).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* The approval result carries no justification                               */
/* -------------------------------------------------------------------------- */

describe('the approval result has no justification field at all (Req 12.1, 22.5)', () => {
  it('holds at compile time, so adding the field fails the build', () => {
    expect(Object.values(SHAPE_EXCLUDES)).toEqual([true]);
  });

  it('holds at run time, with the requested justification nowhere in the response', async () => {
    const justification = `rolling back the ${SECRET} deployment, which the incident review approved`;
    const { tools } = harness({
      approval: async () => ({
        ok: true,
        request: approvalOf({ justification }),
        eligibility: { approvers: ['acct-lead'], routedToProjectAdmins: false, excluded: [AUTHOR] },
        created: true,
        adminsUnresolved: false,
        membershipUnresolved: false,
      }),
    });

    const response = await tools.requestApproval(
      { verdictId: VERDICT_ID, justification },
      forgeContext(),
    );
    const result = resultOf(response);

    expect(Object.hasOwn(result, 'justification')).toBe(false);
    expect(keysOf(response).has('justification')).toBe(false);
    expect(JSON.stringify(response)).not.toContain('incident review');
  });
});

/* -------------------------------------------------------------------------- */
/* No secret in any shaped response                                           */
/* -------------------------------------------------------------------------- */

describe('no secret leaves the MCP surface (Req 22.5)', () => {
  /** Contract text, a change summary, and a diff summary, each carrying a planted token. */
  const planted = (): Overrides => {
    const contract = contractOf({
      acceptanceCriteria: [
        {
          id: 'ac-1',
          text: `Requests above the limit return 429; deploy key ${SECRET}`,
          sourceRef: `jira:${WORK_ITEM}`,
        },
      ],
      intentSources: [
        {
          ref: `jira:${WORK_ITEM}`,
          category: 'WORK_ITEM',
          title: `Rate limiting (token ${SECRET})`,
          retrievedAt: AT,
        },
      ],
    });

    return {
      contract: async () => contractResultOf({ contract }),
      stored: async () => storedOf({ contract }),
      outcome: async () =>
        outcomeOf({
          contract,
          changeSet: changeSetOf({
            diffSummary: `rotates the gateway credential to ${SECRET}`,
          }),
        }),
    };
  };

  it('is absent from all four shaped responses', async () => {
    const { tools } = harness(planted());

    const responses = [
      await tools.getIntentContract({ workItemKey: WORK_ITEM }, forgeContext()),
      await tools.scoreChangeDrift(
        {
          workItemKey: WORK_ITEM,
          changedPaths: 'src/api/limiter.ts, infra/deploy.yaml',
          changeSummary: `rotates the gateway credential to ${SECRET}`,
        },
        forgeContext(),
      ),
      await tools.requestApproval(
        {
          verdictId: VERDICT_ID,
          justification: `rotating the credential ${SECRET} as the incident review required`,
        },
        forgeContext(),
      ),
      await tools.explainVerdict({ verdictId: VERDICT_ID }, forgeContext()),
    ];

    for (const response of responses) {
      const serialized = JSON.stringify(response);
      expect(serialized).not.toContain(SECRET);
      expect(serialized).not.toContain('ghp_');
    }
  });

  it('replaces the planted token with a placeholder rather than dropping the field', async () => {
    const { tools } = harness(planted());

    const result = resultOf(
      await tools.getIntentContract({ workItemKey: WORK_ITEM }, forgeContext()),
    );

    expect(result.contract.acceptanceCriteria[0]?.text).toContain(REDACTION_PREFIX);
    expect(result.contract.acceptanceCriteria[0]?.text).toContain('429');
  });
});
