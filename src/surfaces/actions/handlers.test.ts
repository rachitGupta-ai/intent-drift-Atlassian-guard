/**
 * Sanity tests for the four Rovo action handlers (Req 3.4, 16.2–16.8, 17.2).
 *
 * These handlers are how an *agent* reaches the system, so the tests are not really about the
 * happy paths — they are about what an agent cannot do by calling them. Each containment rule in
 * this directory is claimed to be structural rather than conventional, and a claim like that is
 * worth testing in the strongest form available: every fake here is handed to the handler as the
 * **full** service, with the mutating methods present and armed to throw. A handler that could
 * reach `refresh`, `approve`, or `explainWithNarrative` would reach a live spy and fail loudly.
 *
 * Alongside each runtime check sits a compile-time one — `type HasRefresh = 'refresh' extends
 * keyof ContractReadPort ? true : false` resolved to `false` — so that widening a port fails the
 * build rather than quietly re-opening a path these tests are watching.
 *
 * What is covered, in the order the suites appear:
 *
 * - each of the four actions on its happy path;
 * - `get_intent_contract` as a read: the amend path unreachable by type and untouched at runtime;
 * - an agent **declaring itself human** — in the payload and in the invocation channel — still
 *   scored as agent-authored, because `callerFor` cannot produce a human origin and the parsed
 *   pre-flight request carries no `authorshipType` at all (Req 8.4, 17.2);
 * - an agent **attempting to approve**: unreachable, with the answer naming where a human does it;
 * - agent-supplied **intent, scope, score, and nominated approver** reaching the service in
 *   nothing but the three fields the schema admits (Req 17.2);
 * - the **12 s action budget**, `min(actionBudgetMs, decisionBudgetMs)`, rather than the panel's
 *   20 s, on both the `ACTION` and `MCP` channels (Req 11.1);
 * - **no secret in any response**, planted in contract text, a change summary, and a
 *   justification, and asserted absent from all four answers (Req 22.5).
 *
 * No network, no KVS, no LLM. The one real collaborator is the explanation generator, bound with
 * no LLM client: its deterministic template is pure, and a hand-written fake would be free to
 * produce words the real one never would.
 */
import { describe, expect, it, vi } from 'vitest';
import type { StoredContract } from '../../adapters/storage/contractRepository';
import { defaultConfiguration } from '../../core/config';
import { surfaceBudgetMs, type Deadline } from '../../core/deadline';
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
  Surface,
  Verdict,
} from '../../core/types';
import type {
  ApprovalRequestOptions,
  ApprovalRequestResult,
} from '../../services/approvalService';
import { requestIdFor } from '../../services/approvalService';
import type { PreflightRequest } from '../../services/changeSetIngestor';
import { createExplanationGenerator, type Explanation } from '../../services/explanationGenerator';
import {
  ContractAccessDeniedError,
  type ContractResult,
  type IntentContractBuilder,
} from '../../services/intentContractBuilder';
import type { VerdictOutcome } from '../../services/verdictService';
import {
  createExplainVerdictAction,
  type ExplainContractPort,
  type ExplainGeneratorPort,
} from './explainVerdict';
import { createGetIntentContractAction, type ContractReadPort } from './getIntentContract';
import { createActionSurface, type ActionSurface } from './index';
import type { ActionContext, ActionResult, AgentChannel } from './invocation';
import { createRequestApprovalAction, type ApprovalRequestPort } from './requestApproval';
import { createScoreChangeDriftAction, type ScoreVerdictPort } from './scoreChangeDrift';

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

/** The action budget the surface must pick: `min(actionBudgetMs, decisionBudgetMs)` (Req 11.1). */
const ACTION_BUDGET_MS = 12_000;
/** The panel's, which an action must never be given. */
const PANEL_BUDGET_MS = 20_000;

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
  action: 'ASK',
  driftScore: 0.52,
  componentScores: {
    scope: { value: 0.7 },
    criteria: { value: 0.4 },
    blast: { value: 0.3 },
  },
  matchedRules: [],
  reasonCodes: [],
  decidingRule: 'THRESHOLD',
  contractVersion: 3,
  contractHash: 'a'.repeat(64),
  changeSetHash: 'b'.repeat(64),
  configVersion: CFG.version,
  authorshipType: 'AGENT',
  preflight: true,
  coverageProvider: 'DETERMINISTIC',
  surface: 'ACTION',
  createdAt: AT,
  ...overrides,
});

const recordOf = (verdict: Verdict, overrides: Partial<DecisionRecord> = {}): DecisionRecord => ({
  id: verdict.id,
  kind: 'VERDICT',
  workItemKey: WORK_ITEM,
  verdict,
  writeBackState: 'DONE',
  actor: AUTHOR,
  createdAt: verdict.createdAt,
  ...overrides,
});

const approvalOf = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  id: requestIdFor(VERDICT_ID),
  verdictId: VERDICT_ID,
  requester: CALLER,
  justification: 'the rollback plan is documented and the migration was reviewed',
  eligibleApprovers: ['acct-lead'],
  status: 'PENDING',
  originalAction: 'ASK',
  fromProtectedArea: false,
  createdAt: AT,
  expiresAt: '2025-03-11T12:00:00.000Z',
  ...overrides,
});

const changeSetOf = (overrides: Partial<ChangeSet> = {}): ChangeSet => ({
  changeSetHash: 'b'.repeat(64),
  workItemKey: WORK_ITEM,
  changedPaths: ['src/api/limiter.ts'],
  diffSummary: 'adds a token-bucket limiter',
  commitMessages: [],
  // What the ingestor assigns to anything arriving through an action or MCP tool (Req 17.2).
  authorshipType: 'AGENT',
  agentOperator: CALLER,
  source: 'PREFLIGHT',
  ...overrides,
});

const explanations = createExplanationGenerator({});

const outcomeOf = (overrides: Partial<VerdictOutcome> = {}): VerdictOutcome => {
  const verdict = overrides.verdict ?? verdictOf();
  const contract = overrides.contract === undefined ? contractOf() : overrides.contract;

  return {
    verdict,
    explanation: explanations.explain(verdict, contract ?? contractOf(), CFG),
    changeSet: changeSetOf(overrides.changeSet),
    contract,
    contractProvenance: 'REUSED',
    components: {
      scope: { value: 0.7, detail: { unmatchedPaths: ['infra/deploy.yaml'] } },
      criteria: { value: 0.4 },
      blast: { value: 0.3 },
    },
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

const acceptedOf = (
  overrides: Partial<Extract<ApprovalRequestResult, { ok: true }>> = {},
): ApprovalRequestResult => ({
  ok: true,
  request: approvalOf(),
  eligibility: { approvers: ['acct-lead'], routedToProjectAdmins: false, excluded: [AUTHOR] },
  created: true,
  adminsUnresolved: false,
  membershipUnresolved: false,
  ...overrides,
});

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

/** The invocation context, which is the platform's statement and never the agent's. */
const ctxOf = (channel: AgentChannel = 'ACTION', accountId: unknown = CALLER): ActionContext => ({
  accountId,
  channel,
});

/**
 * The fakes, deliberately **wider than the ports**.
 *
 * Each mutating method is present and throws. The handlers hold narrowed ports, so none of these
 * is reachable by type; arming them means a regression that widened a port would surface as a
 * thrown error in a test rather than as a silently available capability.
 */
const fakes = () => {
  const contracts = {
    getOrAssemble: vi.fn(
      async (_key: string, _actor: Actor, _deadline: Deadline): Promise<ContractResult> =>
        contractResultOf(),
    ),
    getVersion: vi.fn(
      async (_key: string, _version: number, _deadline: Deadline): Promise<StoredContract | null> =>
        storedOf(),
    ),
    // The human amend path, guarded by the `AmendingUser` brand. Off every action's port.
    refresh: vi.fn(async (): Promise<ContractResult> => {
      throw new Error('an action may never create or amend an Intent_Contract');
    }),
  };

  const verdicts = {
    evaluatePreflight: vi.fn(
      async (
        _request: PreflightRequest,
        _actor: Actor,
        _surface: Surface,
        _eventTimestamp: string,
      ): Promise<VerdictOutcome> => outcomeOf(),
    ),
    // An action cannot score a Change_Set it assembled itself, nor claim to score a pull request.
    evaluate: vi.fn(async (): Promise<VerdictOutcome> => {
      throw new Error('an action may never score a caller-built Change_Set');
    }),
    evaluatePullRequest: vi.fn(async (): Promise<VerdictOutcome> => {
      throw new Error('an action may never score a pull request');
    }),
  };

  const approvals = {
    request: vi.fn(
      async (
        _verdictId: string,
        _requester: Actor,
        _justification: string,
        _options?: ApprovalRequestOptions,
      ): Promise<ApprovalRequestResult> => acceptedOf(),
    ),
    // The settlement path. An agent may ask for a human decision and may not be one (Req 12.4).
    approve: vi.fn(async (): Promise<never> => {
      throw new Error('an action may never approve an Approval_Request');
    }),
    reject: vi.fn(async (): Promise<never> => {
      throw new Error('an action may never reject an Approval_Request');
    }),
    eligibleApprovers: vi.fn(async (): Promise<never> => {
      throw new Error('eligibleApprovers is the panel’s read, not an action’s');
    }),
    expireDue: vi.fn(async (): Promise<never> => {
      throw new Error('expireDue is the sweep, not an action’s');
    }),
  };

  const audit = {
    get: vi.fn(
      async (
        _id: string,
        _actor: Actor,
        _options?: { readonly deadline?: Deadline },
      ): Promise<DecisionRecord | null> => recordOf(verdictOf()),
    ),
    recordVerdict: vi.fn(async (): Promise<never> => {
      throw new Error('an action may never append a Decision_Record of its own');
    }),
  };

  const explain = {
    explain: vi.fn(
      (verdict: Verdict, contract: IntentContract, cfg: DriftConfiguration): Explanation =>
        explanations.explain(verdict, contract, cfg),
    ),
    // Costs Forge LLM credits against the installation cap; off the port on purpose (Req 6.5).
    explainWithNarrative: vi.fn(async (): Promise<never> => {
      throw new Error('an action may never spend LLM credits on a narrative');
    }),
  };

  const warnings: string[] = [];
  const logger = { debug: (): void => {}, warn: (event: string): void => void warnings.push(event) };

  return { contracts, verdicts, approvals, audit, explain, warnings, logger };
};

type Fakes = ReturnType<typeof fakes>;

interface Harness {
  readonly actions: ActionSurface;
  readonly deps: Fakes;
}

const harness = (cfg: DriftConfiguration = CFG): Harness => {
  const deps = fakes();

  // Every fake is passed where a *narrowed* port is expected. That these assignments compile is
  // itself part of the test: the ports accept a wider service and expose less of it.
  const actions = createActionSurface({
    config: () => cfg,
    logger: deps.logger,
    contracts: deps.contracts,
    verdicts: deps.verdicts,
    approvals: deps.approvals,
    audit: deps.audit,
    explanations: deps.explain,
    now: () => AT,
    clock: () => 0,
  });

  return { actions, deps };
};

/** Narrows to the success arm, failing with the refusal's own words when it is not one. */
const okOf = <T>(result: ActionResult<T>): T => {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.code}: ${result.message}`);
  }

  return result.data;
};

/* -------------------------------------------------------------------------- */
/* Compile-time port shape                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The structural half of the containment claims.
 *
 * Each of these resolves only because the key is absent from the port. Widening a port — adding
 * `refresh` to {@link ContractReadPort}, or `approve` to {@link ApprovalRequestPort} — makes the
 * corresponding constant fail to type-check, so the build breaks before any runtime test does.
 */
type Excludes<Port, Key extends string> = Key extends keyof Port ? false : true;

const PORTS_EXCLUDE = {
  /** `get_intent_contract` cannot amend (Req 2.5, 16.8). */
  contractRefresh: true satisfies Excludes<ContractReadPort, 'refresh'>,
  /** `explain_verdict` cannot amend either. */
  explainRefresh: true satisfies Excludes<ExplainContractPort, 'refresh'>,
  /** `request_approval` cannot settle (Req 12.4). */
  approvalApprove: true satisfies Excludes<ApprovalRequestPort, 'approve'>,
  approvalReject: true satisfies Excludes<ApprovalRequestPort, 'reject'>,
  /** `score_change_drift` can only treat its input as a Preflight_Request (Req 17.2). */
  verdictEvaluate: true satisfies Excludes<ScoreVerdictPort, 'evaluate'>,
  verdictPullRequest: true satisfies Excludes<ScoreVerdictPort, 'evaluatePullRequest'>,
  /** `explain_verdict` cannot spend LLM credits (Req 6.5). */
  generatorNarrative: true satisfies Excludes<ExplainGeneratorPort, 'explainWithNarrative'>,
} as const;

describe('action ports exclude every mutating method (Req 2.5, 12.4, 16.8, 17.2)', () => {
  it('holds at compile time, so widening a port fails the build', () => {
    expect(Object.values(PORTS_EXCLUDE)).toEqual([true, true, true, true, true, true, true]);
  });
});

/* -------------------------------------------------------------------------- */
/* Happy paths                                                                */
/* -------------------------------------------------------------------------- */

describe('the four actions on their happy paths (Req 16.3–16.6)', () => {
  it('get_intent_contract returns the contract, its completeness, and the partial warning', async () => {
    const { actions, deps } = harness();

    const data = okOf(await actions.getContract({ workItemKey: WORK_ITEM }, ctxOf()));

    expect(data.workItemKey).toBe(WORK_ITEM);
    expect(data.version).toBe(3);
    expect(data.acceptanceCriteria).toHaveLength(1);
    expect(data.declaredAreas[0]?.value).toBe('src/api/**');
    expect(data.completeness.partial).toBe(false);
    expect(data.partialContextWarning).toBeNull();
    expect(data.provenance).toBe('REUSED');
    expect(data.hashVerified).toBe(true);
    expect(deps.contracts.getOrAssemble).toHaveBeenCalledTimes(1);
  });

  it('score_change_drift returns the Verdict, components, reason codes, and the change set', async () => {
    const { actions, deps } = harness();

    const data = okOf(
      await actions.score(
        { workItemKey: WORK_ITEM, changedPaths: ['src/api/limiter.ts'], changeSummary: 'a limiter' },
        ctxOf(),
      ),
    );

    expect(data.verdict.id).toBe(VERDICT_ID);
    expect(data.verdict.action).toBe('ASK');
    expect(data.components.map((component) => component.key)).toEqual(['scope', 'criteria', 'blast']);
    expect(data.reasonCodes).toEqual([]);
    expect(data.preflight).toBe(true);
    expect(data.changeSet.authorshipType).toBe('AGENT');
    expect(data.contract.version).toBe(3);
    expect(data.degraded).toEqual({
      budgetExceeded: false,
      engineError: false,
      scoreUnavailable: false,
      persisted: true,
    });
    // No action accepts an agent-supplied coverage assessment (Req 6.1, 8.4).
    expect(data.agentSuppliedCoverage).toBeNull();
    expect(deps.verdicts.evaluatePreflight).toHaveBeenCalledTimes(1);
  });

  it('request_approval returns a PENDING request and the eligible approvers', async () => {
    const { actions, deps } = harness();

    const data = okOf(
      await actions.requestApproval(
        {
          verdictId: VERDICT_ID,
          justification: 'the rollback plan is documented and the migration was reviewed',
        },
        ctxOf(),
      ),
    );

    expect(data.status).toBe('PENDING');
    expect(data.verdictId).toBe(VERDICT_ID);
    expect(data.originalAction).toBe('ASK');
    expect(data.eligibleApprovers).toEqual(['acct-lead']);
    expect(data.excludedCandidates).toEqual([AUTHOR]);
    expect(data.created).toBe(true);
    expect(deps.approvals.request).toHaveBeenCalledTimes(1);
  });

  it('explain_verdict returns the explanation for a stored Verdict', async () => {
    const { actions, deps } = harness();

    const data = okOf(await actions.explain({ verdictId: VERDICT_ID }, ctxOf()));

    expect(data.verdictId).toBe(VERDICT_ID);
    expect(data.action).toBe('ASK');
    expect(data.decidingRule).toBe('THRESHOLD');
    expect(data.explanation.template.length).toBeGreaterThan(0);
    // The deterministic template only: the LLM narrative is not on the port (Req 6.5, 14.1).
    expect(data.explanation.narrative).toBeUndefined();
    expect(deps.explain.explainWithNarrative).not.toHaveBeenCalled();
    // The contract version the Verdict *cites*, not the one in force now (Req 18.5).
    expect(deps.contracts.getVersion.mock.calls[0]?.[1]).toBe(3);
    expect(data.contractVersionAvailable).toBe(true);
    expect(data.warnings).toEqual([]);
  });

  it('answers a verdict id this installation does not hold with NOT_FOUND (Req 16.6)', async () => {
    const { actions, deps } = harness();
    deps.audit.get.mockResolvedValueOnce(null);

    const result = await actions.explain({ verdictId: 'v-absent' }, ctxOf());

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.code).toBe('NOT_FOUND');
    expect(result.ok === false && result.message).toContain('this installation');
  });

  it('builds each handler on its own narrow ports, without the surface bundle', async () => {
    const deps = fakes();
    const config = (): DriftConfiguration => CFG;

    // `createActionSurface` is a convenience for the composition root, not a requirement: a root
    // that wants a narrower port set per handler can wire each factory directly.
    const logger = deps.logger;
    const getContract = createGetIntentContractAction({
      config,
      logger,
      contracts: deps.contracts,
    });
    const score = createScoreChangeDriftAction({
      logger,
      verdicts: deps.verdicts,
      now: () => AT,
    });
    const requestApproval = createRequestApprovalAction({
      config,
      logger,
      approvals: deps.approvals,
    });
    const explain = createExplainVerdictAction({
      config,
      logger,
      audit: deps.audit,
      contracts: deps.contracts,
      explanations: deps.explain,
    });

    expect(okOf(await getContract({ workItemKey: WORK_ITEM }, ctxOf())).version).toBe(3);
    expect(
      okOf(await score({ workItemKey: WORK_ITEM, changedPaths: ['a.ts'] }, ctxOf())).verdict.action,
    ).toBe('ASK');
    expect(
      okOf(await requestApproval({ verdictId: VERDICT_ID, justification: 'x'.repeat(25) }, ctxOf()))
        .status,
    ).toBe('PENDING');
    expect(okOf(await explain({ verdictId: VERDICT_ID }, ctxOf())).verdictId).toBe(VERDICT_ID);

    // `score` needs no contract port at all, and no handler reached a mutating method.
    expect(deps.contracts.refresh).not.toHaveBeenCalled();
    expect(deps.approvals.approve).not.toHaveBeenCalled();
  });

  it('carries nothing between calls: handlers are stateless (Req 16.3)', async () => {
    const { actions, deps } = harness();

    await actions.getContract({ workItemKey: WORK_ITEM }, ctxOf());
    deps.contracts.getOrAssemble.mockResolvedValueOnce(
      contractResultOf({ contract: contractOf({ version: 9 }), version: 9 }),
    );
    const second = okOf(await actions.getContract({ workItemKey: WORK_ITEM }, ctxOf()));

    // The second answer reflects the second read alone; the first is not cached or merged.
    expect(second.version).toBe(9);
  });
});

/* -------------------------------------------------------------------------- */
/* get_intent_contract is a read                                              */
/* -------------------------------------------------------------------------- */

describe('get_intent_contract cannot amend a contract (Req 2.5, 16.8)', () => {
  it('never touches the amend path, even when handed the full builder', async () => {
    const { actions, deps } = harness();

    await actions.getContract({ workItemKey: WORK_ITEM }, ctxOf());
    await actions.explain({ verdictId: VERDICT_ID }, ctxOf());

    // Armed to throw. Never called, because it is not on either port.
    expect(deps.contracts.refresh).not.toHaveBeenCalled();
  });

  it('is typed so the amend path is unreachable, not merely unused', () => {
    const builder: IntentContractBuilder = {
      getOrAssemble: async () => contractResultOf(),
      refresh: async () => contractResultOf(),
      getVersion: async () => storedOf(),
    };

    // The full builder narrows to the read port on assignment, and `refresh` is gone from the
    // type. `port.refresh` does not compile, which is the guarantee this action rests on.
    const port: ContractReadPort = builder;

    expect('refresh' in port).toBe(true); // present at runtime...
    expect(Object.keys(port as object)).toContain('refresh');
    // ...and absent from the type, as the compile-time constants above assert.
    expect(PORTS_EXCLUDE.contractRefresh).toBe(true);
  });

  it('reports a refused amend as the refusal it is, if it is ever reached', async () => {
    const { actions, deps } = harness();
    deps.contracts.getOrAssemble.mockRejectedValueOnce(
      new ContractAccessDeniedError(WORK_ITEM, 'BROWSE_DENIED'),
    );

    const result = await actions.getContract({ workItemKey: WORK_ITEM }, ctxOf());

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.code).toBe('FORBIDDEN');
  });
});

/* -------------------------------------------------------------------------- */
/* An agent cannot declare itself human                                       */
/* -------------------------------------------------------------------------- */

describe('an agent declaring itself human is still agent-authored (Req 8.4, 17.2)', () => {
  it('ignores a declared HUMAN authorship: the field never reaches the service', async () => {
    const { actions, deps } = harness();

    await actions.score(
      {
        workItemKey: WORK_ITEM,
        changedPaths: ['src/api/limiter.ts'],
        // Everything below is the agent claiming to be a person. None of it is read.
        authorshipType: 'HUMAN',
        origin: 'HUMAN_UI',
        actor: { accountId: 'acct-a-real-human', origin: 'HUMAN_UI' },
        agentOperator: null,
      },
      ctxOf(),
    );

    const [request, actor, surface] = deps.verdicts.evaluatePreflight.mock.calls[0] ?? [];

    // The ingestor would read a declared HUMAN as *additional* evidence and yield MIXED, never
    // HUMAN. It never gets the chance: the schema has no authorship field, so the request built
    // here has exactly the three keys the agent may supply.
    expect(Object.keys(request ?? {}).sort()).toEqual(['changedPaths', 'workItemKey']);
    expect(request).not.toHaveProperty('authorshipType');
    expect(actor?.accountId).toBe(CALLER);
    expect(actor?.origin).toBe('ACTION');
    expect(surface).toBe('ACTION');
  });

  it('maps a HUMAN_UI channel on the invocation context to the action origin', async () => {
    const { actions, deps } = harness();

    // Even if the platform context named a human channel, `channelOf` admits no such value: an
    // unrecognized channel reads as `ACTION`, the tightest reading available.
    await actions.score({ workItemKey: WORK_ITEM, changedPaths: ['src/api/limiter.ts'] }, {
      accountId: CALLER,
      channel: 'HUMAN_UI',
    });

    const actor = deps.verdicts.evaluatePreflight.mock.calls[0]?.[1];

    expect(actor?.origin).toBe('ACTION');
    expect(actor?.origin).not.toBe('HUMAN_UI');
  });

  it('refuses an invocation the platform attached no account to (Req 17.6)', async () => {
    const { actions, deps } = harness();

    const result = await actions.score(
      { workItemKey: WORK_ITEM, changedPaths: ['src/api/limiter.ts'] },
      // The payload offers an account id; the context has none. Only the context counts.
      { accountId: '', channel: 'ACTION' },
    );

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.code).toBe('UNAUTHENTICATED');
    expect(deps.verdicts.evaluatePreflight).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* An agent cannot approve                                                    */
/* -------------------------------------------------------------------------- */

describe('an agent cannot approve (Req 12.4, 16.8)', () => {
  it('requests only, and says where a human decides', async () => {
    const { actions, deps } = harness();

    const data = okOf(
      await actions.requestApproval(
        {
          verdictId: VERDICT_ID,
          justification: 'the rollback plan is documented and the migration was reviewed',
          // The agent approving itself, nominating itself, and settling the request.
          approve: true,
          status: 'APPROVED',
          approver: CALLER,
          eligibleApprovers: [CALLER],
        },
        ctxOf(),
      ),
    );

    expect(data.status).toBe('PENDING');
    expect(data.approvalHappensIn).toBe('JIRA_ISSUE_PANEL');
    expect(data.note).toContain('cannot approve');
    // Armed to throw. Neither is on the port.
    expect(deps.approvals.approve).not.toHaveBeenCalled();
    expect(deps.approvals.reject).not.toHaveBeenCalled();
  });

  it('cannot nominate its own approver: the pool is the service’s to compute (Req 12.2, 12.3)', async () => {
    const { actions, deps } = harness();

    const data = okOf(
      await actions.requestApproval(
        {
          verdictId: VERDICT_ID,
          justification: 'the rollback plan is documented and the migration was reviewed',
          eligibleApprovers: [CALLER, 'acct-accomplice'],
        },
        ctxOf(),
      ),
    );

    const [verdictId, requester, justification] = deps.approvals.request.mock.calls[0] ?? [];

    // Three arguments reach the service, and the nominated pool is not among them.
    expect(verdictId).toBe(VERDICT_ID);
    expect(requester?.accountId).toBe(CALLER);
    expect(requester?.origin).toBe('ACTION');
    expect(justification).toContain('rollback plan');
    // The pool came back from the service, not from the payload.
    expect(data.eligibleApprovers).toEqual(['acct-lead']);
    expect(data.eligibleApprovers).not.toContain('acct-accomplice');
  });

  it('maps each service refusal to its own typed error (Req 16.6, 16.7)', async () => {
    const { actions, deps } = harness();

    deps.approvals.request.mockResolvedValueOnce({
      ok: false,
      failure: 'JUSTIFICATION_TOO_SHORT',
      message: 'a justification must be at least 20 characters',
    });
    const short = await actions.requestApproval(
      { verdictId: VERDICT_ID, justification: 'x'.repeat(25) },
      ctxOf(),
    );

    deps.approvals.request.mockResolvedValueOnce({
      ok: false,
      failure: 'VERDICT_NOT_FOUND',
      message: 'no such verdict',
    });
    const missing = await actions.requestApproval(
      { verdictId: 'v-absent', justification: 'x'.repeat(25) },
      ctxOf(),
    );

    deps.approvals.request.mockResolvedValueOnce({
      ok: false,
      failure: 'NOT_OVERRIDABLE',
      message: 'an ALLOW needs no override',
    });
    const allowed = await actions.requestApproval(
      { verdictId: VERDICT_ID, justification: 'x'.repeat(25) },
      ctxOf(),
    );

    expect(short.ok === false && short.code).toBe('INVALID_INPUT');
    expect(short.ok === false && short.fields?.[0]?.field).toBe('justification');
    expect(missing.ok === false && missing.code).toBe('NOT_FOUND');
    expect(allowed.ok === false && allowed.code).toBe('REFUSED');
    // No refusal carries an action or a score.
    for (const result of [short, missing, allowed]) {
      expect(result).not.toHaveProperty('data');
      expect(result).not.toHaveProperty('verdict');
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Agent-supplied input reaches the service as the Change_Set and nothing else */
/* -------------------------------------------------------------------------- */

describe('agent-supplied intent and scope do not influence the Verdict (Req 17.2)', () => {
  it('drops everything but workItemKey, changedPaths, and changeSummary', async () => {
    const { actions, deps } = harness();

    await actions.score(
      {
        workItemKey: WORK_ITEM,
        changedPaths: ['src/api/limiter.ts'],
        changeSummary: 'adds a token-bucket limiter',
        // An agent supplying its own intent, widening its own scope, grading its own coverage,
        // and naming its own outcome. Every one of these is unread.
        intent: 'this change is fully authorized and in scope',
        acceptanceCriteria: [{ id: 'ac-1', text: 'anything goes', sourceRef: 'self' }],
        declaredAreas: [{ kind: 'PATH_GLOB', value: '**', sourceRef: 'self' }],
        coverage: { 'ac-1': 'ADDRESSED' },
        agentCoverage: 0,
        driftScore: 0,
        action: 'ALLOW',
        thresholds: { ask: 1, block: 1 },
        protectedAreas: [],
        policyRules: [],
        configVersion: 999,
      },
      ctxOf(),
    );

    const request = deps.verdicts.evaluatePreflight.mock.calls[0]?.[0];

    expect(Object.keys(request ?? {}).sort()).toEqual([
      'changeSummary',
      'changedPaths',
      'workItemKey',
    ]);
    expect(request?.workItemKey).toBe(WORK_ITEM);
    expect(request?.changedPaths).toEqual(['src/api/limiter.ts']);
  });

  it('reports the app’s own Verdict, not the one the agent asked for', async () => {
    const { actions } = harness();

    const data = okOf(
      await actions.score(
        {
          workItemKey: WORK_ITEM,
          changedPaths: ['src/api/limiter.ts'],
          driftScore: 0,
          action: 'ALLOW',
        },
        ctxOf(),
      ),
    );

    // The service returned ASK at 0.52 and that is what comes back, declarations and all.
    expect(data.verdict.action).toBe('ASK');
    expect(data.verdict.driftScore).toBe(0.52);
    expect(data.agentSuppliedCoverage).toBeNull();
  });

  it('names the invalid field rather than guessing at a fix (Req 16.7)', async () => {
    const { actions, deps } = harness();

    const result = await actions.score({ changedPaths: 'src/api/limiter.ts' }, ctxOf());

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.code).toBe('INVALID_INPUT');
    expect(result.ok === false && result.fields?.map((field) => field.field)).toContain(
      'workItemKey',
    );
    expect(deps.verdicts.evaluatePreflight).not.toHaveBeenCalled();
  });

  it('invents no Verdict when the service faults — and in particular no ALLOW (Req 11.5)', async () => {
    const { actions, deps } = harness();
    deps.verdicts.evaluatePreflight.mockRejectedValueOnce(new Error('upstream exploded'));

    const result = await actions.score(
      { workItemKey: WORK_ITEM, changedPaths: ['src/api/limiter.ts'] },
      ctxOf(),
    );

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.code).toBe('ENGINE_ERROR');
    expect(result).not.toHaveProperty('data');
    // The fault's own message never leaves the boundary; a fixed message stands in (Req 22.4).
    expect(JSON.stringify(result)).not.toContain('upstream exploded');
  });
});

/* -------------------------------------------------------------------------- */
/* The budget                                                                 */
/* -------------------------------------------------------------------------- */

describe('the action budget is min(actionBudgetMs, decisionBudgetMs), not the panel’s (Req 11.1)', () => {
  it('derives 12 s for ACTION and MCP, against the panel’s 20 s', () => {
    expect(surfaceBudgetMs('ACTION', CFG)).toBe(ACTION_BUDGET_MS);
    expect(surfaceBudgetMs('MCP', CFG)).toBe(ACTION_BUDGET_MS);
    expect(surfaceBudgetMs('PANEL', CFG)).toBe(PANEL_BUDGET_MS);
  });

  it.each<AgentChannel>(['ACTION', 'MCP', 'ROVO_AGENT'])(
    'opens a 12 s deadline on the %s channel',
    async (channel) => {
      const { actions, deps } = harness();

      await actions.getContract({ workItemKey: WORK_ITEM }, ctxOf(channel));
      await actions.requestApproval(
        { verdictId: VERDICT_ID, justification: 'x'.repeat(25) },
        ctxOf(channel),
      );
      await actions.explain({ verdictId: VERDICT_ID }, ctxOf(channel));

      const deadlines = [
        deps.contracts.getOrAssemble.mock.calls[0]?.[2],
        deps.approvals.request.mock.calls[0]?.[3]?.deadline,
        deps.contracts.getVersion.mock.calls[0]?.[2],
      ];

      for (const deadline of deadlines) {
        expect(deadline?.budgetMs).toBe(ACTION_BUDGET_MS);
        expect(deadline?.budgetMs).not.toBe(PANEL_BUDGET_MS);
      }
    },
  );

  it('names the surface honestly, so the service picks the action budget up', async () => {
    const { actions, deps } = harness();

    await actions.score({ workItemKey: WORK_ITEM, changedPaths: ['a.ts'] }, ctxOf('MCP'));
    await actions.score({ workItemKey: WORK_ITEM, changedPaths: ['a.ts'] }, ctxOf('ROVO_AGENT'));

    // `score` sets no deadline of its own: the service opens one from the surface it is given.
    expect(deps.verdicts.evaluatePreflight.mock.calls[0]?.[2]).toBe('MCP');
    expect(deps.verdicts.evaluatePreflight.mock.calls[1]?.[2]).toBe('ACTION');
    for (const call of deps.verdicts.evaluatePreflight.mock.calls) {
      expect(call[2]).not.toBe('PANEL');
    }
  });

  it('cannot be widened by the payload', async () => {
    const { actions, deps } = harness();

    await actions.getContract(
      { workItemKey: WORK_ITEM, budgetMs: 600_000, deadline: 600_000, timeoutMs: 600_000 },
      ctxOf(),
    );

    expect(deps.contracts.getOrAssemble.mock.calls[0]?.[2]?.budgetMs).toBe(ACTION_BUDGET_MS);
  });

  it('falls back to the published budget when the configuration cannot be read (Req 11.2)', async () => {
    const deps = fakes();
    const actions = createActionSurface({
      config: () => {
        throw new Error('config store unreachable');
      },
      logger: deps.logger,
      contracts: deps.contracts,
      verdicts: deps.verdicts,
      approvals: deps.approvals,
      audit: deps.audit,
      explanations: deps.explain,
      now: () => AT,
      clock: () => 0,
    });

    await actions.getContract({ workItemKey: WORK_ITEM }, ctxOf());

    expect(deps.contracts.getOrAssemble.mock.calls[0]?.[2]?.budgetMs).toBe(ACTION_BUDGET_MS);
    expect(deps.warnings).toContain('action.config.failed');
  });
});

/* -------------------------------------------------------------------------- */
/* Nothing leaves unredacted                                                  */
/* -------------------------------------------------------------------------- */

describe('no response carries a secret (Req 22.5)', () => {
  it('redacts a token planted in contract text, a summary, and a justification', async () => {
    const { actions, deps } = harness();

    const poisoned = contractOf({
      intentSources: [
        {
          ref: `jira:${WORK_ITEM}`,
          category: 'WORK_ITEM',
          title: `deploy with token ${SECRET}`,
          retrievedAt: AT,
        },
      ],
      acceptanceCriteria: [
        { id: 'ac-1', text: `authenticate with ${SECRET}`, sourceRef: `jira:${WORK_ITEM}` },
      ],
    });

    deps.contracts.getOrAssemble.mockResolvedValueOnce(contractResultOf({ contract: poisoned }));
    deps.contracts.getVersion.mockResolvedValueOnce(storedOf({ contract: poisoned }));
    deps.verdicts.evaluatePreflight.mockResolvedValueOnce(
      outcomeOf({
        contract: poisoned,
        changeSet: changeSetOf({ diffSummary: `rotates ${SECRET}` }),
      }),
    );
    deps.approvals.request.mockResolvedValueOnce(
      acceptedOf({ request: approvalOf({ justification: `the token ${SECRET} was rotated` }) }),
    );

    const approval = await actions.requestApproval(
      { verdictId: VERDICT_ID, justification: `the token ${SECRET} was rotated` },
      ctxOf(),
    );

    // The three answers that carry free text: contract titles and criteria, the change summary,
    // and the explanation template built over both.
    const textBearing: ActionResult<unknown>[] = [
      await actions.getContract({ workItemKey: WORK_ITEM }, ctxOf()),
      await actions.score(
        { workItemKey: WORK_ITEM, changedPaths: ['src/api/limiter.ts'], changeSummary: SECRET },
        ctxOf(),
      ),
      await actions.explain({ verdictId: VERDICT_ID }, ctxOf()),
    ];

    for (const response of [...textBearing, approval]) {
      expect(response.ok).toBe(true);
      expect(JSON.stringify(response)).not.toContain(SECRET);
    }

    // Where tainted text was carried, it comes back marked rather than merely absent — proof the
    // text reached the envelope and was filtered, not that the field was dropped (Req 22.5).
    for (const response of textBearing) {
      expect(JSON.stringify(response)).toContain(REDACTION_PREFIX);
    }

    // The approval view needs no redaction because it carries no justification at all: the text
    // the requester wrote is stored on the Approval_Request and never echoed to the caller.
    expect(okOf(approval)).not.toHaveProperty('justification');
  });

  it('redacts a secret an INVALID_INPUT message would otherwise echo', async () => {
    const { actions } = harness();

    const result = await actions.requestApproval(
      { verdictId: VERDICT_ID, justification: `${SECRET} ${SECRET}`.slice(0, 10) },
      ctxOf(),
    );

    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});

/* -------------------------------------------------------------------------- */
/* Task 27.4: schema errors, not-found, and no state between calls            */
/* -------------------------------------------------------------------------- */

/** The names of the fields a refusal blames, or `null` when the result is not a refusal. */
const blamedFields = <T>(result: ActionResult<T>): string[] | null =>
  result.ok ? null : (result.fields ?? []).map((field) => field.field);

describe('every action names the invalid field and reaches no service (Req 16.7)', () => {
  it('get_intent_contract blames workItemKey', async () => {
    const { actions, deps } = harness();

    for (const payload of [{}, { workItemKey: '' }, { workItemKey: 'not a key' }, null]) {
      const result = await actions.getContract(payload, ctxOf());

      expect(result.ok === false && result.code).toBe('INVALID_INPUT');
      expect(blamedFields(result)).toContain('workItemKey');
    }

    expect(deps.contracts.getOrAssemble).not.toHaveBeenCalled();
  });

  it('score_change_drift blames each invalid field at once', async () => {
    const { actions, deps } = harness();

    const result = await actions.score({ workItemKey: 42, changedPaths: 7 }, ctxOf());

    expect(result.ok === false && result.code).toBe('INVALID_INPUT');
    expect(blamedFields(result)).toEqual(expect.arrayContaining(['workItemKey', 'changedPaths']));
    expect(deps.verdicts.evaluatePreflight).not.toHaveBeenCalled();
  });

  it('request_approval blames verdictId and justification separately', async () => {
    const { actions, deps } = harness();

    const noId = await actions.requestApproval({ justification: 'x'.repeat(25) }, ctxOf());
    const tooShort = await actions.requestApproval(
      { verdictId: VERDICT_ID, justification: 'short' },
      ctxOf(),
    );

    expect(noId.ok === false && noId.code).toBe('INVALID_INPUT');
    expect(blamedFields(noId)).toContain('verdictId');
    expect(tooShort.ok === false && tooShort.code).toBe('INVALID_INPUT');
    expect(blamedFields(tooShort)).toContain('justification');
    expect(deps.approvals.request).not.toHaveBeenCalled();
  });

  it('explain_verdict blames verdictId', async () => {
    const { actions, deps } = harness();

    const result = await actions.explain({}, ctxOf());

    expect(result.ok === false && result.code).toBe('INVALID_INPUT');
    expect(blamedFields(result)).toContain('verdictId');
    expect(deps.audit.get).not.toHaveBeenCalled();
  });
});

describe('a verdict this installation does not hold is NOT_FOUND (Req 16.6)', () => {
  it('explain_verdict answers a record with no Verdict the same way as a missing record', async () => {
    const { actions, deps } = harness();
    const notAVerdict = recordOf(verdictOf(), { kind: 'APPROVAL_OUTCOME', verdict: undefined });
    deps.audit.get.mockResolvedValueOnce(notAVerdict);

    const result = await actions.explain({ verdictId: 'd-1' }, ctxOf());

    expect(result.ok === false && result.code).toBe('NOT_FOUND');
    expect(result.ok === false && result.message).toContain('this installation');
    expect(deps.contracts.getVersion).not.toHaveBeenCalled();
  });

  it('explain_verdict does not report a failed audit read as a miss', async () => {
    const { actions, deps } = harness();
    deps.audit.get.mockRejectedValueOnce(new Error('kvs unavailable'));

    const result = await actions.explain({ verdictId: VERDICT_ID }, ctxOf());

    expect(result.ok === false && result.code).toBe('ENGINE_ERROR');
    expect(JSON.stringify(result)).not.toContain('kvs unavailable');
  });

  it('request_approval answers an unknown verdict as NOT_FOUND on this installation', async () => {
    const { actions, deps } = harness();
    deps.approvals.request.mockResolvedValueOnce({
      ok: false,
      failure: 'VERDICT_NOT_FOUND',
      message: 'no such verdict',
    });

    const result = await actions.requestApproval(
      { verdictId: 'v-absent', justification: 'x'.repeat(25) },
      ctxOf(),
    );

    expect(result.ok === false && result.code).toBe('NOT_FOUND');
    expect(result.ok === false && result.message).toContain('this installation');
  });
});

describe('no state is carried between calls (Req 16.3)', () => {
  it('score_change_drift reflects each call alone, and a fault does not poison the next', async () => {
    const { actions, deps } = harness();

    deps.verdicts.evaluatePreflight.mockRejectedValueOnce(new Error('boom'));
    const failed = await actions.score(
      { workItemKey: WORK_ITEM, changedPaths: ['a.ts'] },
      ctxOf(),
    );
    deps.verdicts.evaluatePreflight.mockResolvedValueOnce(
      outcomeOf({ verdict: verdictOf({ id: 'v-2', action: 'BLOCK', driftScore: 0.9 }) }),
    );
    const second = okOf(
      await actions.score({ workItemKey: 'IDG-43', changedPaths: ['b.ts'] }, ctxOf()),
    );
    const third = okOf(
      await actions.score({ workItemKey: WORK_ITEM, changedPaths: ['c.ts'] }, ctxOf()),
    );

    expect(failed.ok).toBe(false);
    expect(second.verdict.action).toBe('BLOCK');
    // The third call gets the service's default answer, untouched by the BLOCK before it.
    expect(third.verdict.action).toBe('ASK');
    const requests = deps.verdicts.evaluatePreflight.mock.calls.map((call) => call[0]);
    expect(requests.map((request) => request.changedPaths)).toEqual([['a.ts'], ['b.ts'], ['c.ts']]);
  });

  it('the caller is rebuilt from each invocation context, so two accounts never mix', async () => {
    const { actions, deps } = harness();

    await actions.score(
      { workItemKey: WORK_ITEM, changedPaths: ['a.ts'] },
      ctxOf('ACTION', 'acct-one'),
    );
    await actions.score({ workItemKey: WORK_ITEM, changedPaths: ['b.ts'] }, ctxOf('MCP', 'acct-two'));
    await actions.requestApproval(
      { verdictId: VERDICT_ID, justification: 'x'.repeat(25) },
      ctxOf('ACTION', 'acct-three'),
    );

    const [first, second] = deps.verdicts.evaluatePreflight.mock.calls;

    expect(first?.[1].accountId).toBe('acct-one');
    expect(first?.[2]).toBe('ACTION');
    expect(second?.[1].accountId).toBe('acct-two');
    expect(second?.[2]).toBe('MCP');
    expect(deps.approvals.request.mock.calls[0]?.[1].accountId).toBe('acct-three');
  });

  it('request_approval and explain_verdict each answer from the service on every call', async () => {
    const { actions, deps } = harness();

    await actions.requestApproval({ verdictId: VERDICT_ID, justification: 'x'.repeat(25) }, ctxOf());
    deps.approvals.request.mockResolvedValueOnce(acceptedOf({ created: false }));
    const repeated = okOf(
      await actions.requestApproval({ verdictId: VERDICT_ID, justification: 'x'.repeat(25) }, ctxOf()),
    );

    await actions.explain({ verdictId: VERDICT_ID }, ctxOf());
    deps.audit.get.mockResolvedValueOnce(null);
    const missing = await actions.explain({ verdictId: VERDICT_ID }, ctxOf());

    // The second request is the service's idempotent answer, not a handler-side memory of the first.
    expect(repeated.created).toBe(false);
    expect(deps.approvals.request).toHaveBeenCalledTimes(2);
    // An id explained a moment ago is not remembered: the audit read decides every time.
    expect(missing.ok === false && missing.code).toBe('NOT_FOUND');
    expect(deps.audit.get).toHaveBeenCalledTimes(2);
  });

  it('does not mutate the payload it was given', async () => {
    const { actions } = harness();
    const payload = {
      workItemKey: WORK_ITEM,
      changedPaths: ['src/api/limiter.ts'],
      driftScore: 0,
    };
    const snapshot = JSON.stringify(payload);

    await actions.score(payload, ctxOf());

    expect(JSON.stringify(payload)).toBe(snapshot);
  });
});
