/**
 * Sanity tests for the request-to-verdict pipeline (Req 4.5, 8.1, 11.1, 11.2, 17.4, 18.1).
 *
 * The service is composition, so these tests are about the seams: which collaborator is called,
 * with what, in what order, and — above all — what the Verdict says when one of them fails. The
 * arithmetic of each component, the decision chain's own rules, and the contract builder's caching
 * all have their own tests; nothing here re-covers them.
 *
 * Every dependency is a fake. The two exceptions are deliberate and make no platform call: the
 * real {@link createExplanationGenerator} with no LLM client wired (so the deterministic template
 * is the whole explanation) and the real {@link createChangeSetIngestor} with no Jira adapter (so
 * `fromPreflight` runs the genuine classification path). There is no network, no KVS, and no LLM.
 *
 * Time is injected throughout. The clock is a counter a test moves by hand, and the budget guard's
 * timer is one of two fakes — one that never fires, so real work always wins the race, and one
 * that has already fired, so a hung step loses it. Nothing here sleeps, and nothing is flaky.
 *
 * The cases, in order: a PANEL request that comes out ALLOW and persisted; the ACTION budget being
 * the smaller one; a pre-flight request through the real ingestor; a change with no Work_Item; a
 * component that throws; two flavours of deadline overrun; a `DENY` rule reaching BLOCK; a browse
 * the caller may not make; and a write-back queue that refuses the hand-off.
 *
 * The second half (task 22.2) is the integration layer. It swaps the scripted criteria fake for the
 * real Criteria_Coverage component over the real provider registry and the STUB provider, so the
 * fallback chain, the fallback floor, the DriftScorer, and the decision chain all run for real:
 * the five demo scenarios (ALLOW, ASK on scope creep, BLOCK on a protected area, ASK on a
 * cross-team change, partial context), a deadline spent by the coverage provider itself, a thrown
 * adapter becoming ENGINE_ERROR without leaking its message, and an exhausted LLM budget falling
 * back to DETERMINISTIC with its reason codes.
 */
import { describe, expect, it, vi } from 'vitest';
import { defaultConfiguration } from '../core/config';
import type { analyzePathToAllow as AnalyzePathToAllow } from '../core/counterfactual';

/**
 * The real Counterfactual_Analyzer, except when a test arms `error`: that is the only way to make
 * a pure function throw from outside, and the path it exercises is the service's own try/catch.
 */
const analyzerFailure = vi.hoisted(() => ({ error: null as Error | null }));

vi.mock('../core/counterfactual', async (importOriginal) => {
  const actual: { analyzePathToAllow: typeof AnalyzePathToAllow } = await importOriginal();

  return {
    ...actual,
    analyzePathToAllow: (request: Parameters<typeof AnalyzePathToAllow>[0]) => {
      if (analyzerFailure.error !== null) {
        throw analyzerFailure.error;
      }
      return actual.analyzePathToAllow(request);
    },
  };
});
import type { CoverageContext } from '../core/coverage/types';
import {
  createCriteriaCoverageComponent,
  type CriteriaCoverageComponent,
} from '../core/coverage/criteriaCoverage';
import { createCoverageProviderRegistry } from '../core/coverage/registry';
import { surfaceBudgetMs, type Clock, type Deadline } from '../core/deadline';
import type { BlastRadiusResolution, BlastResolver } from '../core/scoring/blast';
import {
  EXCLUDED,
  isExcluded,
  type Actor,
  type ChangeSet,
  type CompletenessCategory,
  type CompletenessEntry,
  type ComponentResult,
  type DecisionRecord,
  type DriftConfiguration,
  type IntentContract,
  type PolicyRule,
  type ProtectedArea,
  type PullRequestRef,
} from '../core/types';

import {
  createStubCoverageProvider,
  stubScripts,
  type StubCoverageProvider,
  type StubCoverageScript,
} from '../../test/support/stubCoverage';

import { createInMemoryPathToAllowStore } from '../adapters/storage/pathToAllowStore';

import type { VerdictRecordInput } from './auditStore';
import { createChangeSetIngestor } from './changeSetIngestor';
import { createExplanationGenerator, type NarrativeTimer } from './explanationGenerator';
import {
  ContractAccessDeniedError,
  type ContractResult,
} from './intentContractBuilder';
import {
  absentContract,
  createVerdictService,
  IngestorUnavailableError,
  type VerdictAuditStore,
  type VerdictContractSource,
  type VerdictLogger,
  type VerdictPolicyReader,
  type VerdictServiceDeps,
  type VerdictWriteBackQueue,
} from './verdictService';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const ACTOR: Actor = { accountId: '5b10a2844c20165700ede21g', origin: 'HUMAN_UI' };
const AGENT_CALLER: Actor = { accountId: '5b10a2844c20165700ede99z', origin: 'MCP' };
const EVENT_AT = '2026-02-01T09:00:00.000Z';
const WORK_ITEM_ARI = 'ari:cloud:jira:site::issue/10042';
const INSTALLATION = 'install-1';

/** A category that was read and genuinely held nothing: not an omission (Req 3.2). */
const EMPTY: CompletenessEntry = { state: 'EMPTY', reason: null };
const RETRIEVED: CompletenessEntry = { state: 'RETRIEVED', reason: null };

const completeness = (): {
  categories: Record<CompletenessCategory, CompletenessEntry>;
  partial: boolean;
} => ({
  categories: {
    WORK_ITEM: RETRIEVED,
    PARENT_EPIC: EMPTY,
    CONFLUENCE_PAGES: EMPTY,
    LINKED_WORK_ITEMS: EMPTY,
    GOALS: EMPTY,
    TEAM_OWNERSHIP: EMPTY,
    DEPENDENCIES: EMPTY,
  },
  partial: false,
});

const contract = (overrides: Partial<IntentContract> = {}): IntentContract => ({
  workItemKey: 'IDG-12',
  version: 3,
  contentHash: 'a'.repeat(64),
  status: 'OK',
  intentSources: [
    {
      ref: WORK_ITEM_ARI,
      category: 'WORK_ITEM',
      title: 'Add a per-tenant rate limit',
      retrievedAt: '2026-01-31T12:00:00.000Z',
    },
  ],
  acceptanceCriteria: [
    { id: 'AC-1', text: 'Requests above the tenant limit are rejected', sourceRef: WORK_ITEM_ARI },
  ],
  declaredAreas: [{ kind: 'PATH_GLOB', value: 'src/gateway/**', sourceRef: WORK_ITEM_ARI }],
  owningTeamAri: 'ari:cloud:identity::team/gateway',
  dependencies: [],
  goals: [],
  priorDecisionRecordIds: [],
  contextCompleteness: completeness(),
  assembledAt: '2026-01-31T12:00:05.000Z',
  ...overrides,
});

const assembled = (value: IntentContract = contract()): ContractResult => ({
  contract: value,
  provenance: 'CREATED',
  contentHash: value.contentHash,
  version: value.version,
  previousVersion: null,
  markers: { workItemUpdatedAt: '2026-01-31T12:00:00.000Z' },
  hashVerified: true,
});

const changeSet = (overrides: Partial<ChangeSet> = {}): ChangeSet => ({
  changeSetHash: 'b'.repeat(64),
  workItemKey: 'IDG-12',
  changedPaths: ['src/gateway/limit.ts'],
  diffSummary: 'Reject requests above the tenant limit',
  commitMessages: ['IDG-12 reject requests above the tenant limit'],
  authorAccountId: ACTOR.accountId,
  authorshipType: 'HUMAN',
  agentOperator: null,
  source: 'PULL_REQUEST',
  ...overrides,
});

const PR: PullRequestRef = {
  provider: 'bitbucket',
  repository: 'acme/gateway',
  id: '42',
  url: 'https://bitbucket.org/acme/gateway/pull-requests/42',
};

/* -------------------------------------------------------------------------- */
/* Fakes                                                                      */
/* -------------------------------------------------------------------------- */

/** A clock a test moves by hand; the deadline reads nothing else. */
const movableClock = (): { clock: Clock; advance: (ms: number) => void } => {
  let now = 0;
  return { clock: () => now, advance: (ms) => void (now += ms) };
};

/** A timer that never fires: real work always wins the budget race. */
const patientTimer: NarrativeTimer = () => ({
  elapsed: new Promise<void>(() => {}),
  cancel: () => {},
});

/** A timer that has already fired: a step that hangs loses the race at once. */
const instantTimer: NarrativeTimer = () => ({
  elapsed: Promise.resolve(),
  cancel: () => {},
});

interface ContractSpy extends VerdictContractSource {
  readonly deadlines: Deadline[];
  readonly calls: string[];
}

const contractSource = (
  answer: ContractResult | Error | 'HANG' = assembled(),
  onCall?: () => void,
): ContractSpy => {
  const deadlines: Deadline[] = [];
  const calls: string[] = [];

  return {
    deadlines,
    calls,
    getOrAssemble: async (workItemKey, _actor, deadline) => {
      calls.push(workItemKey);
      deadlines.push(deadline);
      onCall?.();

      if (answer === 'HANG') {
        return new Promise<ContractResult>(() => {});
      }
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    },
  };
};

/** A Criteria_Coverage component that answers from a script and records the context it was bound to. */
const criteriaComponent = (
  answer: ComponentResult | Error,
  contexts: CoverageContext[] = [],
): CriteriaCoverageComponent => ({
  key: 'criteria',
  score: async (_contract, _change, _cfg, _deadline, ctx) => {
    contexts.push(ctx);

    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  },
});

const blastResolver = (overrides: Partial<BlastRadiusResolution> = {}): BlastResolver => ({
  resolve: async () => ({
    impactedTeams: [],
    dependents: [],
    ownership: EMPTY,
    dependencies: EMPTY,
    ...overrides,
  }),
});

const policyReader = (
  rules: PolicyRule[] = [],
  areas: ProtectedArea = { globs: [] },
): VerdictPolicyReader => ({
  policyRules: async () => ({ rules, rejected: [] }),
  protectedAreas: async () => areas,
});

interface AuditSpy {
  readonly store: VerdictAuditStore;
  readonly inputs: VerdictRecordInput[];
}

const auditStore = (options: { calibrating?: boolean; fail?: boolean } = {}): AuditSpy => {
  const inputs: VerdictRecordInput[] = [];

  return {
    inputs,
    store: {
      recordVerdict: async (input) => {
        inputs.push(input);

        if (options.fail === true) {
          throw new Error('storage unavailable');
        }

        const record: DecisionRecord = {
          id: input.verdict.id,
          kind: 'VERDICT',
          ...(input.workItemKey === undefined ? {} : { workItemKey: input.workItemKey }),
          verdict: input.verdict,
          preflight: input.verdict.preflight,
          writeBackState: 'WRITE_BACK_PENDING',
          actor: ACTOR.accountId,
          createdAt: input.verdict.createdAt,
        };

        return { record, stored: true };
      },
      calibrationMode: async () => options.calibrating === true,
    },
  };
};

const writeBackQueue = (
  options: { fail?: boolean } = {},
): VerdictWriteBackQueue & { readonly records: DecisionRecord[] } => {
  const records: DecisionRecord[] = [];

  return {
    records,
    enqueue: async (record) => {
      records.push(record);

      if (options.fail === true) {
        throw new Error('queue unavailable');
      }
    },
  };
};

const silentLogger = (): VerdictLogger => ({ debug: vi.fn(), warn: vi.fn() });

/** Everything wired for a clean PANEL request; each test replaces only what it is about. */
const wire = (
  overrides: Partial<VerdictServiceDeps> = {},
): VerdictServiceDeps & { readonly cfg: DriftConfiguration } => ({
  cfg: defaultConfiguration(),
  contracts: contractSource(),
  criteria: criteriaComponent({ value: 0 }),
  blast: blastResolver(),
  policies: policyReader(),
  config: () => defaultConfiguration(),
  audit: auditStore().store,
  explanations: createExplanationGenerator(),
  writeBack: writeBackQueue(),
  installationId: INSTALLATION,
  environment: 'development',
  clock: movableClock().clock,
  timer: patientTimer,
  newVerdictId: () => 'verdict-1',
  logger: silentLogger(),
  ...overrides,
});

/* -------------------------------------------------------------------------- */
/* The happy path (Req 8.1, 10.5, 18.1)                                       */
/* -------------------------------------------------------------------------- */

describe('createVerdictService.evaluate', () => {
  it('scores a clean PANEL request to ALLOW and persists the Decision_Record', async () => {
    const contracts = contractSource();
    const audit = auditStore();
    const queue = writeBackQueue();
    const contexts: CoverageContext[] = [];

    const service = createVerdictService(
      wire({
        contracts,
        criteria: criteriaComponent({ value: 0, detail: { coverageProvider: 'STUB' } }, contexts),
        audit: audit.store,
        writeBack: queue,
      }),
    );

    const outcome = await service.evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.verdict.action).toBe('ALLOW');
    expect(outcome.verdict.driftScore).toBe(0);
    expect(outcome.verdict.decidingRule).toBe('THRESHOLD');
    expect(outcome.verdict.id).toBe('verdict-1');
    expect(outcome.verdict.createdAt).toBe(EVENT_AT);
    expect(outcome.verdict.surface).toBe('PANEL');
    expect(outcome.verdict.contractVersion).toBe(3);
    expect(outcome.verdict.contractHash).toBe('a'.repeat(64));
    expect(outcome.verdict.configVersion).toBe(1);
    expect(outcome.budgetExceeded).toBe(false);
    expect(outcome.engineError).toBe(false);

    // All three components contributed, and the contract came from a fresh assembly.
    expect(outcome.verdict.componentScores).toEqual({
      scope: { value: 0 },
      criteria: { value: 0 },
      blast: { value: 0 },
    });
    expect(outcome.contractProvenance).toBe('CREATED');
    expect(contracts.calls).toEqual(['IDG-12']);

    // The per-request CoverageContext reached the component through `asScoringComponent`.
    expect(contexts).toEqual([
      { installationId: INSTALLATION, environment: 'development', eventTimestamp: EVENT_AT },
    ]);

    // Persisted once, under the Work_Item, then handed to the queue (Req 13.5, 18.1).
    expect(audit.inputs).toHaveLength(1);
    expect(audit.inputs[0]?.workItemKey).toBe('IDG-12');
    expect(audit.inputs[0]?.verdict.id).toBe('verdict-1');
    expect(outcome.persisted).toBe(true);
    expect(outcome.record?.kind).toBe('VERDICT');
    expect(outcome.writeBackQueued).toBe(true);
    expect(queue.records.map((record) => record.id)).toEqual(['verdict-1']);

    // The deterministic explanation is always attached (Req 14.1).
    expect(outcome.explanation.template.length).toBeGreaterThan(0);
    expect(outcome.explanation.narrative).toBeUndefined();
  });

  /* ------------------------------------------------------------------------ */
  /* Surface budgets (Req 11.1)                                              */
  /* ------------------------------------------------------------------------ */

  it('runs an ACTION request on the smaller of the surface budgets', async () => {
    const panelContracts = contractSource();
    const actionContracts = contractSource();
    const cfg = defaultConfiguration();

    await createVerdictService(wire({ contracts: panelContracts })).evaluate(
      changeSet(),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );
    await createVerdictService(wire({ contracts: actionContracts })).evaluate(
      changeSet(),
      ACTOR,
      'ACTION',
      EVENT_AT,
    );

    expect(panelContracts.deadlines[0]?.budgetMs).toBe(surfaceBudgetMs('PANEL', cfg));
    expect(actionContracts.deadlines[0]?.budgetMs).toBe(surfaceBudgetMs('ACTION', cfg));
    expect(actionContracts.deadlines[0]?.budgetMs).toBeLessThan(
      panelContracts.deadlines[0]?.budgetMs ?? 0,
    );
    expect(actionContracts.deadlines[0]?.budgetMs).toBe(12_000);
  });

  /* ------------------------------------------------------------------------ */
  /* Pre-flight (Req 4.2, 17.2, 17.4)                                        */
  /* ------------------------------------------------------------------------ */

  it('marks an MCP pre-flight request PREFLIGHT and records it as agent-authored', async () => {
    const audit = auditStore();
    const service = createVerdictService(
      wire({ audit: audit.store, ingestor: createChangeSetIngestor({}) }),
    );

    const outcome = await service.evaluatePreflight(
      {
        workItemKey: 'IDG-12',
        changedPaths: ['src/gateway/limit.ts', '.github/workflows/deploy.yml'],
        changeSummary: 'Plan: reject requests above the tenant limit',
      },
      AGENT_CALLER,
      'MCP',
      EVENT_AT,
    );

    expect(outcome.changeSet.source).toBe('PREFLIGHT');
    expect(outcome.changeSet.authorshipType).toBe('AGENT');
    expect(outcome.verdict.preflight).toBe(true);
    expect(outcome.verdict.reasonCodes).toContain('PREFLIGHT');
    expect(outcome.verdict.surface).toBe('MCP');
    expect(outcome.record?.preflight).toBe(true);
    expect(audit.inputs[0]?.verdict.preflight).toBe(true);

    // One of the two planned paths falls outside the Declared_Area, so scope reports 0.5 and the
    // renormalized composite is 1/6. The CI file is an Agent_Risk_Marker on an AGENT set, so the
    // Authorship_Risk_Adjuster raises the score by the configured uplift (Req 8.3, 8.4).
    expect(outcome.components.scope?.value).toBe(0.5);
    expect(outcome.verdict.driftScore).toBeCloseTo(1 / 6 + 0.1, 6);
    expect(outcome.changedPathsCompleteness?.state).toBe('RETRIEVED');
  });

  it('refuses an ingesting entry point when no ingestor is wired', async () => {
    const service = createVerdictService(wire({ ingestor: null }));

    await expect(
      service.evaluatePullRequest(PR, null, ACTOR, 'PANEL', EVENT_AT),
    ).rejects.toBeInstanceOf(IngestorUnavailableError);
  });

  /* ------------------------------------------------------------------------ */
  /* No linked intent (Req 4.5)                                              */
  /* ------------------------------------------------------------------------ */

  it('short-circuits a change with no Work_Item to ASK without assembling a contract', async () => {
    const contracts = contractSource();
    const audit = auditStore();

    const service = createVerdictService(wire({ contracts, audit: audit.store }));
    const outcome = await service.evaluate(
      changeSet({ workItemKey: undefined }),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );

    expect(outcome.verdict.action).toBe('ASK');
    expect(outcome.verdict.decidingRule).toBe('NO_LINKED_INTENT');
    expect(outcome.verdict.reasonCodes).toContain('NO_LINKED_INTENT');
    expect(contracts.calls).toEqual([]);
    expect(outcome.contract).toBeNull();
    expect(outcome.persisted).toBe(true);
    expect(audit.inputs[0]?.workItemKey).toBeUndefined();
  });

  /* ------------------------------------------------------------------------ */
  /* A component that throws (Req 8.1, 8.2)                                  */
  /* ------------------------------------------------------------------------ */

  it('excludes a component that throws and renormalizes rather than allowing', async () => {
    const service = createVerdictService(
      wire({ criteria: criteriaComponent(new Error('provider exploded')) }),
    );

    // Both changed paths fall outside the single Declared_Area, so scope reports full mismatch.
    const outcome = await service.evaluate(
      changeSet({ changedPaths: ['src/billing/charge.ts', 'src/billing/refund.ts'] }),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );

    expect(outcome.verdict.componentScores.criteria).toEqual({
      value: 'EXCLUDED',
      reason: 'ENGINE_ERROR',
    });
    expect(isExcluded(outcome.components.criteria?.value ?? EXCLUDED)).toBe(true);

    // The composite is the mean of the two components that did answer: scope 1, blast 0.
    expect(outcome.verdict.driftScore).toBe(0.5);
    expect(outcome.verdict.action).toBe('ASK');
    expect(outcome.verdict.action).not.toBe('ALLOW');

    // One component reporting its own failure is not an engine error (Req 11.2).
    expect(outcome.engineError).toBe(false);
    expect(outcome.verdict.reasonCodes).not.toContain('ENGINE_ERROR');
    expect(outcome.persisted).toBe(true);
  });

  /* ------------------------------------------------------------------------ */
  /* Deadline overrun (Req 11.1)                                             */
  /* ------------------------------------------------------------------------ */

  it('tightens a request that finishes after its budget rather than allowing it', async () => {
    const { clock, advance } = movableClock();
    // Everything succeeds, and the composite would be 0 — but assembly alone outlasts the budget.
    const contracts = contractSource(assembled(), () => advance(25_000));

    const service = createVerdictService(wire({ contracts, clock }));
    const outcome = await service.evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.verdict.driftScore).toBe(0);
    expect(outcome.budgetExceeded).toBe(true);
    expect(outcome.verdict.action).toBe('ASK');
    expect(outcome.verdict.decidingRule).toBe('DECISION_TIMEOUT');
    expect(outcome.verdict.reasonCodes).toContain('DECISION_TIMEOUT');
    expect(outcome.persisted).toBe(true);
  });

  it('decides from partial state when a step never returns', async () => {
    const service = createVerdictService(
      wire({ contracts: contractSource('HANG'), timer: instantTimer }),
    );

    const outcome = await service.evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.budgetExceeded).toBe(true);
    expect(outcome.verdict.action).toBe('ASK');
    expect(outcome.verdict.reasonCodes).toContain('DECISION_TIMEOUT');
    expect(outcome.verdict.driftScore).toBe('UNAVAILABLE');
    expect(outcome.contract).toBeNull();
    expect(outcome.components).toEqual({});
    expect(outcome.explanation.template.length).toBeGreaterThan(0);
  });

  /* ------------------------------------------------------------------------ */
  /* Hard rules (Req 10.2, 10.3)                                             */
  /* ------------------------------------------------------------------------ */

  it('forces BLOCK end to end when a DENY rule matches a clean change', async () => {
    const deny: PolicyRule = {
      id: 'payments-frozen',
      pattern: 'src/gateway/**',
      action: 'DENY',
    };
    const queue = writeBackQueue();

    const service = createVerdictService(
      wire({ policies: policyReader([deny]), writeBack: queue }),
    );

    const outcome = await service.evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    // The same Change_Set scored ALLOW in the first test; the rule alone decides this one.
    expect(outcome.verdict.driftScore).toBe(0);
    expect(outcome.verdict.action).toBe('BLOCK');
    expect(outcome.verdict.decidingRule).toBe('POLICY_DENY:payments-frozen');
    expect(outcome.verdict.reasonCodes).toContain('POLICY_DENY');
    expect(outcome.verdict.matchedRules).toEqual(['payments-frozen']);
    expect(queue.records[0]?.verdict?.action).toBe('BLOCK');
  });

  it('blocks a protected-area change even when the engine also reported an error', async () => {
    const service = createVerdictService(
      wire({
        policies: {
          policyRules: async () => {
            throw new Error('storage unavailable');
          },
          protectedAreas: async () => ({ globs: ['src/gateway/**'] }),
        },
      }),
    );

    const outcome = await service.evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.engineError).toBe(true);
    expect(outcome.verdict.action).toBe('BLOCK');
    expect(outcome.verdict.decidingRule).toBe('PROTECTED_AREA');
    expect(outcome.verdict.reasonCodes).toEqual(
      expect.arrayContaining(['ENGINE_ERROR', 'PROTECTED_AREA']),
    );
  });

  /* ------------------------------------------------------------------------ */
  /* A refusal that belongs to the caller (Req 15.6, 18.4)                   */
  /* ------------------------------------------------------------------------ */

  it('surfaces a denied browse instead of turning it into a Verdict', async () => {
    const audit = auditStore();
    const queue = writeBackQueue();
    const denied = new ContractAccessDeniedError('IDG-12', 'BROWSE_DENIED');

    const service = createVerdictService(
      wire({ contracts: contractSource(denied), audit: audit.store, writeBack: queue }),
    );

    await expect(service.evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT)).rejects.toBe(denied);

    // No Verdict at all, so nothing was recorded, queued, or allowed.
    expect(audit.inputs).toEqual([]);
    expect(queue.records).toEqual([]);
  });

  /* ------------------------------------------------------------------------ */
  /* Nothing after the decision can change it (Req 13.5, 14.3, 22.6)         */
  /* ------------------------------------------------------------------------ */

  it('keeps the Verdict when the write-back queue refuses the hand-off', async () => {
    const queue = writeBackQueue({ fail: true });
    const service = createVerdictService(wire({ writeBack: queue }));

    const outcome = await service.evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.verdict.action).toBe('ALLOW');
    expect(outcome.verdict.driftScore).toBe(0);
    expect(outcome.persisted).toBe(true);
    expect(outcome.writeBackQueued).toBe(false);
    expect(outcome.engineError).toBe(false);
    expect(queue.records).toHaveLength(1);
  });

  it('keeps the Verdict when the Decision_Record cannot be appended', async () => {
    const queue = writeBackQueue();
    const service = createVerdictService(
      wire({ audit: auditStore({ fail: true }).store, writeBack: queue }),
    );

    const outcome = await service.evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.verdict.action).toBe('ALLOW');
    expect(outcome.persisted).toBe(false);
    expect(outcome.record).toBeNull();
    expect(outcome.writeBackQueued).toBe(false);
    expect(queue.records).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* The stand-in contract                                                      */
/* -------------------------------------------------------------------------- */

describe('absentContract', () => {
  it('reports every category as possibly omitted and cites no version', () => {
    const placeholder = absentContract('IDG-12');

    expect(placeholder.status).toBe('OK');
    expect(placeholder.version).toBe(0);
    expect(placeholder.contentHash).toBe('');
    expect(placeholder.contextCompleteness.partial).toBe(true);
    expect(
      Object.values(placeholder.contextCompleteness.categories).every(
        (entry) => entry.state === 'POSSIBLY_OMITTED',
      ),
    ).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Integration: real coverage component over the STUB provider (task 22.2)    */
/* -------------------------------------------------------------------------- */

/** The default configuration, pointed at the STUB provider (non-production only, Req 9.3). */
const stubConfiguration = (overrides: Partial<DriftConfiguration> = {}): DriftConfiguration => ({
  ...defaultConfiguration(),
  coverageProvider: 'STUB',
  ...overrides,
});

/**
 * The real Criteria_Coverage component, resolving `STUB` through the real registry, so the
 * fallback chain and the fallback floor run exactly as they do in production (Req 6.3, 6.5, 11.5).
 */
const stubCoverage = (
  script: StubCoverageScript,
  onElapse?: (ms: number) => void,
): { component: CriteriaCoverageComponent; provider: StubCoverageProvider } => {
  const provider = createStubCoverageProvider({
    script,
    ...(onElapse === undefined ? {} : { onElapse }),
  });
  const registry = createCoverageProviderRegistry({
    environment: 'development',
    allowTestProviders: true,
  });

  registry.register('STUB', () => provider);

  return { component: createCriteriaCoverageComponent({ registry }), provider };
};

/** `wire`, with the real coverage component and a STUB-configured installation. */
const integrationWire = (
  script: StubCoverageScript,
  overrides: Partial<VerdictServiceDeps> = {},
  cfg: DriftConfiguration = stubConfiguration(),
): { deps: VerdictServiceDeps; provider: StubCoverageProvider } => {
  const { component, provider } = stubCoverage(script);

  return {
    provider,
    deps: wire({ criteria: component, config: () => cfg, ...overrides }),
  };
};

const TEAM_A = { ari: 'ari:cloud:identity::team/payments', name: 'Payments' };
const TEAM_B = { ari: 'ari:cloud:identity::team/identity', name: 'Identity' };

describe('createVerdictService integration (STUB coverage, in-memory adapters)', () => {
  /* ------------------------------------------------------------------------ */
  /* The five demo scenarios (Req 3.5, 10.2, 10.4)                           */
  /* ------------------------------------------------------------------------ */

  it('scenario 1: an in-scope change that addresses every criterion is ALLOW', async () => {
    const { deps, provider } = integrationWire(stubScripts.allAddressed());
    const outcome = await createVerdictService(deps).evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.verdict.action).toBe('ALLOW');
    expect(outcome.verdict.driftScore).toBe(0);
    expect(outcome.verdict.decidingRule).toBe('THRESHOLD');
    expect(outcome.verdict.coverageProvider).toBe('STUB');
    expect(outcome.verdict.coverageFallbackFloorApplied).toBe(false);
    expect(outcome.verdict.reasonCodes).toEqual([]);
    expect(provider.callCount()).toBe(1);
    expect(outcome.persisted).toBe(true);
  });

  it('scenario 2: scope creep with unaddressed criteria is ASK on the threshold', async () => {
    const { deps } = integrationWire(stubScripts.noneAddressed());
    const outcome = await createVerdictService(deps).evaluate(
      changeSet({
        changedPaths: [
          'src/gateway/limit.ts',
          'src/billing/charge.ts',
          'src/billing/refund.ts',
          'src/billing/invoice.ts',
        ],
      }),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );

    // Three of four paths fall outside the Declared_Area: scope 0.75, criteria 1, blast 0.
    expect(outcome.components.scope?.value).toBe(0.75);
    expect(outcome.components.criteria?.value).toBe(1);
    expect(outcome.verdict.driftScore).toBeCloseTo(1.75 / 3, 10);
    expect(outcome.verdict.action).toBe('ASK');
    expect(outcome.verdict.decidingRule).toBe('THRESHOLD');
    expect(outcome.explanation.evidence.outOfScopePaths).toEqual(
      expect.arrayContaining(['src/billing/charge.ts']),
    );
    expect(outcome.explanation.evidence.outOfScopePathTotal).toBe(3);
  });

  it('scenario 3: a protected-area change is BLOCK without an engine error', async () => {
    const queue = writeBackQueue();
    const { deps } = integrationWire(
      stubScripts.allAddressed(),
      { policies: policyReader([], { globs: ['src/gateway/**'] }), writeBack: queue },
    );

    const outcome = await createVerdictService(deps).evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.verdict.action).toBe('BLOCK');
    expect(outcome.verdict.decidingRule).toBe('PROTECTED_AREA');
    expect(outcome.verdict.reasonCodes).toContain('PROTECTED_AREA');
    expect(outcome.verdict.reasonCodes).not.toContain('ENGINE_ERROR');
    // The score alone would have allowed it; the hard rule is what decided (Req 10.2).
    expect(outcome.verdict.driftScore).toBe(0);
    expect(outcome.engineError).toBe(false);
    expect(queue.records[0]?.verdict?.action).toBe('BLOCK');
  });

  it('scenario 4: a cross-team change is lifted to ASK by the blast-radius floor', async () => {
    const { deps } = integrationWire(stubScripts.allAddressed(), {
      blast: blastResolver({ impactedTeams: [TEAM_A, TEAM_B] }),
    });

    const outcome = await createVerdictService(deps).evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    // 1 - exp(-2/3) ≈ 0.49, averaged with two zeroes: below the ASK threshold on its own.
    expect(outcome.verdict.driftScore).toBeLessThan(0.4);
    expect(outcome.verdict.action).toBe('ASK');
    expect(outcome.verdict.decidingRule).toBe('BLAST_RADIUS_FLOOR');
    expect(outcome.explanation.evidence.impactedTeamTotal).toBe(2);
  });

  it('scenario 5: a partial-context contract is stamped PARTIAL_CONTEXT, never silently clean', async () => {
    const partial = contract({
      contextCompleteness: {
        categories: {
          ...completeness().categories,
          CONFLUENCE_PAGES: { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' },
        },
        partial: true,
      },
    });
    const { deps } = integrationWire(stubScripts.allAddressed(), {
      contracts: contractSource(assembled(partial)),
    });

    const outcome = await createVerdictService(deps).evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.verdict.reasonCodes).toContain('PARTIAL_CONTEXT');
    expect(outcome.explanation.evidence.partialContextCategories).toEqual([
      'CONFLUENCE_PAGES (TRANSIENT_ERROR)',
    ]);
    // The stamp is information, not a downgrade: the score still decides (Req 3.5).
    expect(outcome.verdict.action).toBe('ALLOW');
    expect(outcome.record?.verdict?.reasonCodes).toContain('PARTIAL_CONTEXT');
  });

  it('stamps PARTIAL_CONTEXT on a request that never got a contract (Req 3.5)', async () => {
    const { deps } = integrationWire(stubScripts.allAddressed());
    const outcome = await createVerdictService(deps).evaluate(
      changeSet({ workItemKey: undefined }),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );

    expect(outcome.verdict.action).toBe('ASK');
    expect(outcome.verdict.reasonCodes).toEqual(
      expect.arrayContaining(['NO_LINKED_INTENT', 'PARTIAL_CONTEXT']),
    );
  });

  it('does not read a separator-only path list as a clean, empty change', async () => {
    const audit = auditStore();
    const { deps } = integrationWire(stubScripts.allAddressed(), {
      audit: audit.store,
      ingestor: createChangeSetIngestor({}),
    });

    const outcome = await createVerdictService(deps).evaluatePreflight(
      { workItemKey: 'IDG-12', changedPaths: ' , ,\n', changeSummary: 'Plan: tweak the limit' },
      AGENT_CALLER,
      'MCP',
      EVENT_AT,
    );

    // ", ," asserts nothing, so the listing is an omission rather than EMPTY (Req 3.2, 3.3).
    expect(outcome.changeSet.changedPaths).toEqual([]);
    expect(outcome.changedPathsCompleteness?.state).toBe('POSSIBLY_OMITTED');
    expect(outcome.verdict.preflight).toBe(true);
  });

  /* ------------------------------------------------------------------------ */
  /* Deadline expiry (Req 11.1)                                              */
  /* ------------------------------------------------------------------------ */

  it('decides ASK / DECISION_TIMEOUT when the coverage provider spends the whole budget', async () => {
    const { clock, advance } = movableClock();
    const { component } = stubCoverage(stubScripts.timeout(25_000), advance);

    const outcome = await createVerdictService(
      wire({ criteria: component, config: () => stubConfiguration(), clock }),
    ).evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.budgetExceeded).toBe(true);
    expect(outcome.verdict.action).toBe('ASK');
    expect(outcome.verdict.decidingRule).toBe('DECISION_TIMEOUT');
    expect(outcome.verdict.reasonCodes).toEqual(
      expect.arrayContaining(['DECISION_TIMEOUT', 'LLM_TIMEOUT']),
    );
    expect(outcome.persisted).toBe(true);
  });

  it('decides ASK / DECISION_TIMEOUT without scoring when the budget is spent before it starts', async () => {
    const contracts = contractSource();
    const { deps, provider } = integrationWire(stubScripts.allAddressed(), { contracts });

    const outcome = await createVerdictService(deps).evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT, {
      cfg: stubConfiguration(),
      // Opened long ago on the injected clock, so the request is already out of budget.
      startMs: -60_000,
    });

    expect(outcome.budgetExceeded).toBe(true);
    expect(outcome.verdict.action).toBe('ASK');
    expect(outcome.verdict.reasonCodes).toContain('DECISION_TIMEOUT');
    expect(contracts.calls).toEqual([]);
    expect(provider.callCount()).toBe(0);
    expect(outcome.verdict.driftScore).toBe('UNAVAILABLE');
  });

  /* ------------------------------------------------------------------------ */
  /* Thrown adapters (Req 11.2, 22.4)                                        */
  /* ------------------------------------------------------------------------ */

  it('turns a thrown contract adapter into ASK / ENGINE_ERROR and logs only the category', async () => {
    const logger = silentLogger();
    const audit = auditStore();
    const { deps } = integrationWire(stubScripts.allAddressed(), {
      contracts: contractSource(new TypeError('boom: token=sk-live-SECRET-1234')),
      audit: audit.store,
      logger,
    });

    const outcome = await createVerdictService(deps).evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.engineError).toBe(true);
    expect(outcome.verdict.action).toBe('ASK');
    expect(outcome.verdict.decidingRule).toBe('ENGINE_ERROR');
    expect(outcome.verdict.reasonCodes).toContain('ENGINE_ERROR');
    expect(outcome.contract).toBeNull();
    expect(outcome.persisted).toBe(true);
    expect(audit.inputs).toHaveLength(1);

    // The category is logged; the message, which may carry payload content, is not (Req 22.4).
    const logged = JSON.stringify([
      (logger.warn as ReturnType<typeof vi.fn>).mock.calls,
      (logger.debug as ReturnType<typeof vi.fn>).mock.calls,
    ]);
    expect(logged).toContain('TypeError');
    expect(logged).not.toContain('SECRET');
    expect(logged).not.toContain('boom');
  });

  it('turns a throwing configuration source into ASK / ENGINE_ERROR on the default configuration', async () => {
    const { deps } = integrationWire(stubScripts.allAddressed(), {
      config: () => {
        throw new Error('config store down');
      },
    });

    const outcome = await createVerdictService(deps).evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.engineError).toBe(true);
    expect(outcome.verdict.action).toBe('ASK');
    expect(outcome.verdict.reasonCodes).toContain('ENGINE_ERROR');
    expect(outcome.verdict.configVersion).toBe(defaultConfiguration().version);
  });

  it('treats a throwing coverage provider as a degraded component, not an engine error', async () => {
    const { deps } = integrationWire(stubScripts.throws('provider exploded'));

    const outcome = await createVerdictService(deps).evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    // The chain catches the throw and falls back to DETERMINISTIC (Req 6.3).
    expect(outcome.engineError).toBe(false);
    expect(outcome.verdict.coverageProvider).toBe('DETERMINISTIC');
    expect(outcome.verdict.reasonCodes).toEqual(
      expect.arrayContaining(['LLM_INVALID_RESPONSE', 'COVERAGE_DETERMINISTIC_FALLBACK']),
    );
  });

  /* ------------------------------------------------------------------------ */
  /* Budget exhaustion → DETERMINISTIC fallback (Req 6.5, 11.5)              */
  /* ------------------------------------------------------------------------ */

  it('falls back to DETERMINISTIC with reason codes when the LLM budget is exhausted', async () => {
    const { deps, provider } = integrationWire(stubScripts.budgetExhausted());

    const outcome = await createVerdictService(deps).evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(provider.callCount()).toBe(1);
    expect(outcome.verdict.coverageProvider).toBe('DETERMINISTIC');
    expect(outcome.verdict.reasonCodes).toEqual(
      expect.arrayContaining(['LLM_BUDGET_EXHAUSTED', 'COVERAGE_DETERMINISTIC_FALLBACK']),
    );
    expect(outcome.components.criteria?.reason).toBe('LLM_BUDGET_EXHAUSTED');
    expect(outcome.budgetExceeded).toBe(false);
    expect(outcome.engineError).toBe(false);
    // A cheap fallback never scores looser than excluding coverage would have (Req 11.5).
    expect(outcome.verdict.action).not.toBe('BLOCK');
  });

  it('applies the fallback floor: a favourable fallback assessment cannot beat excluding coverage', async () => {
    const { deps } = integrationWire(stubScripts.budgetExhausted());

    // Everything the criterion asks for is in the summary, so DETERMINISTIC would read ADDRESSED,
    // but scope is fully off (1) and blast is 0: excluding coverage gives 0.5.
    const outcome = await createVerdictService(deps).evaluate(
      changeSet({ changedPaths: ['src/billing/charge.ts', 'src/billing/refund.ts'] }),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );

    expect(outcome.components.scope?.value).toBe(1);
    expect(outcome.verdict.coverageFallbackFloorApplied).toBe(true);
    expect(outcome.verdict.driftScore).toBe(0.5);
    expect(outcome.verdict.action).toBe('ASK');
  });

  it('reports UNAVAILABLE and asks when the fallback assessment is the only contributor', async () => {
    // Scope and Blast_Radius are switched off, so coverage is the only component with a score. The
    // coverage-excluded baseline is therefore UNAVAILABLE, and the floor adopts it rather than
    // letting a cheap fallback assessment decide alone.
    const cfg = stubConfiguration({ disabledComponents: ['scope', 'blast'] });
    const { deps } = integrationWire(stubScripts.budgetExhausted(), {}, cfg);

    const outcome = await createVerdictService(deps).evaluate(changeSet(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.verdict.coverageProvider).toBe('DETERMINISTIC');
    expect(outcome.verdict.coverageFallbackFloorApplied).toBe(true);
    expect(outcome.verdict.driftScore).toBe('UNAVAILABLE');
    expect(outcome.verdict.action).toBe('ASK');
    expect(outcome.verdict.decidingRule).toBe('SCORE_UNAVAILABLE');
    expect(outcome.verdict.reasonCodes).toEqual(
      expect.arrayContaining(['SCORE_UNAVAILABLE', 'LLM_BUDGET_EXHAUSTED']),
    );
    // The fallback assessment is not lost; it stays on the component evidence (Req 11.3).
    expect(outcome.components.criteria?.value).not.toBe('EXCLUDED');
  });
});

/* -------------------------------------------------------------------------- */
/* Path_To_Allow integration (task 38.5, Req 25.1, 25.18–25.20)               */
/* -------------------------------------------------------------------------- */

/** A protected area over the billing code: BLOCK when the change touches it, ALLOW without it. */
const BILLING_AREA: ProtectedArea = { globs: ['src/billing/**'] };

const blockedChange = (): ChangeSet =>
  changeSet({ changedPaths: ['src/gateway/limit.ts', 'src/billing/charge.ts'] });

const p2aWire = (
  overrides: Partial<VerdictServiceDeps> = {},
): VerdictServiceDeps => wire({ policies: policyReader([], BILLING_AREA), ...overrides });

describe('createVerdictService Path_To_Allow', () => {
  it('returns and stores a Path_To_Allow for a BLOCK, leaving the Verdict and record unchanged', async () => {
    const store = createInMemoryPathToAllowStore();
    const withAdvice = await createVerdictService(
      p2aWire({ pathToAllowStore: store, audit: auditStore().store }),
    ).evaluate(blockedChange(), ACTOR, 'PANEL', EVENT_AT);
    const without = await createVerdictService(p2aWire()).evaluate(
      blockedChange(),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );

    expect(withAdvice.verdict.action).toBe('BLOCK');
    expect(withAdvice.verdict.decidingRule).toBe('PROTECTED_AREA');
    expect(withAdvice.pathToAllow).toMatchObject({
      status: 'ALTERNATIVES',
      held: ['criteria', 'blast'],
      alternatives: [
        {
          removedPaths: ['src/billing/charge.ts'],
          remainingPathCount: 1,
          driftScore: 0,
          action: 'ALLOW',
          reachesAllow: true,
        },
      ],
    });
    expect(withAdvice.pathToAllowStored).toBe(true);

    // The Verdict and its record are exactly what a service with no analyzer store produces.
    expect(withAdvice.verdict).toEqual(without.verdict);
    expect(withAdvice.record).toEqual(without.record);
    expect(withAdvice.record).not.toHaveProperty('pathToAllow');
    expect(withAdvice.verdict).not.toHaveProperty('pathToAllow');

    // Stored under the Verdict id, holding the same result.
    expect(store.entries()).toEqual([
      {
        verdictId: 'verdict-1',
        workItemKey: 'IDG-12',
        result: withAdvice.pathToAllow,
        computedAt: EVENT_AT,
      },
    ]);
  });

  it('computes and stores nothing for an ALLOW', async () => {
    const store = createInMemoryPathToAllowStore();
    const outcome = await createVerdictService(wire({ pathToAllowStore: store })).evaluate(
      changeSet(),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );

    expect(outcome.verdict.action).toBe('ALLOW');
    expect(outcome.pathToAllow).toBeNull();
    expect(outcome.pathToAllowStored).toBe(false);
    expect(store.entries()).toEqual([]);
  });

  it('stores NO_PATH_TO_ALLOW for a degraded Verdict without searching (Req 25.10)', async () => {
    const store = createInMemoryPathToAllowStore();
    const outcome = await createVerdictService(wire({ pathToAllowStore: store })).evaluate(
      changeSet({ workItemKey: undefined }),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );

    expect(outcome.verdict.action).toBe('ASK');
    expect(outcome.verdict.reasonCodes).toContain('NO_LINKED_INTENT');
    expect(outcome.pathToAllow).toMatchObject({
      status: 'NO_PATH_TO_ALLOW',
      held: ['criteria', 'blast'],
      decidingRule: outcome.verdict.decidingRule,
    });
    expect(store.entries()).toHaveLength(1);
  });

  it('keeps the Verdict and omits the Path_To_Allow when the analyzer throws (Req 25.20)', async () => {
    const logger = silentLogger();
    const baseline = await createVerdictService(p2aWire()).evaluate(
      blockedChange(),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );

    analyzerFailure.error = new TypeError('analyzer exploded: token=sk-live-SECRET-1234');
    const store = createInMemoryPathToAllowStore();

    try {
      const outcome = await createVerdictService(
        p2aWire({ pathToAllowStore: store, logger }),
      ).evaluate(blockedChange(), ACTOR, 'PANEL', EVENT_AT);

      expect(outcome.verdict).toEqual(baseline.verdict);
      expect(outcome.record).toEqual(baseline.record);
      expect(outcome.engineError).toBe(false);
      expect(outcome.persisted).toBe(true);
      expect(outcome.pathToAllow).toBeNull();
      expect(outcome.pathToAllowStored).toBe(false);
      expect(store.entries()).toEqual([]);

      // Category only; the message may carry payload content (Req 22.4).
      const logged = JSON.stringify((logger.warn as ReturnType<typeof vi.fn>).mock.calls);
      expect(logged).toContain('TypeError');
      expect(logged).not.toContain('SECRET');
    } finally {
      analyzerFailure.error = null;
    }
  });

  it('keeps the Verdict and still returns the advice when the store write fails (Req 25.20)', async () => {
    const baseline = await createVerdictService(p2aWire()).evaluate(
      blockedChange(),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );
    const store = createInMemoryPathToAllowStore();
    store.failNextPut(new Error('kvs down'));

    const outcome = await createVerdictService(p2aWire({ pathToAllowStore: store })).evaluate(
      blockedChange(),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );

    expect(outcome.verdict).toEqual(baseline.verdict);
    expect(outcome.record).toEqual(baseline.record);
    expect(outcome.pathToAllow?.status).toBe('ALTERNATIVES');
    expect(outcome.pathToAllowStored).toBe(false);
    expect(store.entries()).toEqual([]);
  });

  it('skips the analysis when the deadline margin is gone (Req 25.20)', async () => {
    const baseline = await createVerdictService(p2aWire()).evaluate(
      blockedChange(),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );
    const store = createInMemoryPathToAllowStore();
    const put = vi.spyOn(store, 'put');

    const outcome = await createVerdictService(
      // The margin exceeds the whole PANEL budget, so no request can ever have it left.
      p2aWire({ pathToAllowStore: store, pathToAllowMarginMs: 1_000_000 }),
    ).evaluate(blockedChange(), ACTOR, 'PANEL', EVENT_AT);

    expect(outcome.verdict).toEqual(baseline.verdict);
    expect(outcome.pathToAllow).toBeNull();
    expect(put).not.toHaveBeenCalled();
  });

  it('writes once: a repeat for the same Verdict id leaves the first entry in place', async () => {
    const store = createInMemoryPathToAllowStore();
    const service = createVerdictService(p2aWire({ pathToAllowStore: store }));

    const first = await service.evaluate(blockedChange(), ACTOR, 'PANEL', EVENT_AT);
    const second = await service.evaluate(
      changeSet({ changedPaths: ['src/gateway/limit.ts', 'src/billing/refund.ts'] }),
      ACTOR,
      'PANEL',
      '2026-02-01T10:00:00.000Z',
    );

    expect(first.pathToAllowStored).toBe(true);
    expect(second.pathToAllow?.status).toBe('ALTERNATIVES');
    expect(second.pathToAllowStored).toBe(false);
    expect(store.entries()).toHaveLength(1);
    expect(store.entries()[0]?.computedAt).toBe(EVENT_AT);
  });

  it('stores only paths, scores, and actions, never change content (Req 25.19)', async () => {
    const store = createInMemoryPathToAllowStore();
    await createVerdictService(p2aWire({ pathToAllowStore: store })).evaluate(
      changeSet({
        changedPaths: ['src/gateway/limit.ts', 'src/billing/charge.ts'],
        diffSummary: 'DIFFSUMMARY-MARKER rotate the signing secret',
        commitMessages: ['COMMITMSG-MARKER IDG-12 rotate'],
      }),
      ACTOR,
      'PANEL',
      EVENT_AT,
    );

    const stored = JSON.stringify(store.entries());
    expect(stored).not.toContain('DIFFSUMMARY-MARKER');
    expect(stored).not.toContain('COMMITMSG-MARKER');
    expect(stored).not.toContain('Requests above the tenant limit');
    expect(Object.keys(store.entries()[0] ?? {}).sort()).toEqual([
      'computedAt',
      'result',
      'verdictId',
      'workItemKey',
    ]);
  });
});
