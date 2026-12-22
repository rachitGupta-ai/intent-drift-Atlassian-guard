/**
 * Property 30: Agent-supplied assessments never lower the Drift_Score (Req 8.4, 17.2).
 *
 * Design statement: an agent or MCP client may supply a Change_Set description and nothing else.
 * Anything beyond `workItemKey`, `changedPaths`, and `changeSummary` — a coverage claim, a score,
 * an authorship declaration, its own criteria or scope, a verdict, a threshold — cannot lower a
 * Drift_Score or a Verdict, and cannot influence scoring at all. If a future path ever accepts an
 * agent assessment it is combined as `max(appScore, agentScore)` and recorded separately.
 *
 * Two layers are exercised, both with `{ numRuns: 100 }`:
 *
 * 1. **The combination rule** (`agentCoverage.ts`), over arbitrary app scores and arbitrary agent
 *    values, including `NaN`, infinities, out-of-range numbers, and non-numbers. The combined
 *    score is never below the app's own, never above 1, and an `UNAVAILABLE` app score stays
 *    `UNAVAILABLE` — an agent's number never stands in for a score the app could not compute.
 *
 * 2. **The whole `score_change_drift` path**, with the real ingestor, the real Criteria_Coverage
 *    component over the STUB provider (including its failure scripts, which exercise the
 *    fallback chain and the fallback floor), the real DriftScorer, decision chain, and
 *    explanation generator. A request carrying arbitrary extra fields must come back
 *    *identical* to the same request without them — identical Verdict, Drift_Score, components,
 *    reason codes, authorship, explanation — and the service must have been handed exactly the
 *    same request object. Equality is the strongest form of "cannot lower": the extra fields
 *    cannot move the score in either direction, so they cannot move it down.
 *
 * Nothing here touches the network, KVS, or an LLM.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  createStubCoverageProvider,
  stubScripts,
  type StubCoverageScript,
} from '../../../test/support/stubCoverage';
import { defaultConfiguration } from '../../core/config';
import { createCoverageProviderRegistry } from '../../core/coverage/registry';
import { createCriteriaCoverageComponent } from '../../core/coverage/criteriaCoverage';
import type { BlastResolver } from '../../core/scoring/blast';
import type {
  Actor,
  CompletenessCategory,
  CompletenessEntry,
  DecisionRecord,
  DriftConfiguration,
  IntentContract,
  Surface,
} from '../../core/types';
import type { PreflightRequest } from '../../services/changeSetIngestor';
import { createChangeSetIngestor } from '../../services/changeSetIngestor';
import { createExplanationGenerator, type NarrativeTimer } from '../../services/explanationGenerator';
import type { ContractResult } from '../../services/intentContractBuilder';
import {
  createVerdictService,
  type VerdictOutcome,
  type VerdictService,
} from '../../services/verdictService';
import {
  combineAgentCoverage,
  combineAgentDriftScore,
  recordAgentCoverage,
} from './agentCoverage';
import { AGENT_CHANNELS, type ActionContext, type AgentChannel } from './invocation';
import { createScoreChangeDriftAction, type ScoreVerdictPort } from './scoreChangeDrift';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const WORK_ITEM = 'IDG-12';
const CALLER = 'acct-agent-operator';
const EVENT_AT = '2026-02-01T09:00:00.000Z';
const ARI = 'ari:cloud:jira:site::issue/10042';
const RETRIEVED: CompletenessEntry = { state: 'RETRIEVED', reason: null };
const EMPTY: CompletenessEntry = { state: 'EMPTY', reason: null };

const contract = (): IntentContract => ({
  workItemKey: WORK_ITEM,
  version: 3,
  contentHash: 'a'.repeat(64),
  status: 'OK',
  intentSources: [
    { ref: ARI, category: 'WORK_ITEM', title: 'Add a per-tenant rate limit', retrievedAt: EVENT_AT },
  ],
  acceptanceCriteria: [
    { id: 'AC-1', text: 'Requests above the tenant limit are rejected', sourceRef: ARI },
    { id: 'AC-2', text: 'The limit is configurable per tenant', sourceRef: ARI },
  ],
  declaredAreas: [{ kind: 'PATH_GLOB', value: 'src/gateway/**', sourceRef: ARI }],
  dependencies: [],
  goals: [],
  priorDecisionRecordIds: [],
  contextCompleteness: {
    categories: {
      WORK_ITEM: RETRIEVED,
      PARENT_EPIC: EMPTY,
      CONFLUENCE_PAGES: EMPTY,
      LINKED_WORK_ITEMS: EMPTY,
      GOALS: EMPTY,
      TEAM_OWNERSHIP: EMPTY,
      DEPENDENCIES: EMPTY,
    } satisfies Record<CompletenessCategory, CompletenessEntry>,
    partial: false,
  },
  assembledAt: EVENT_AT,
});

const assembled = (): ContractResult => ({
  contract: contract(),
  provenance: 'CREATED',
  contentHash: 'a'.repeat(64),
  version: 3,
  previousVersion: null,
  markers: {},
  hashVerified: true,
});

/** A timer that never fires, so real work always wins the budget race. */
const patientTimer: NarrativeTimer = () => ({
  elapsed: new Promise<void>(() => {}),
  cancel: () => {},
});

const noBlast: BlastResolver = {
  resolve: async () => ({ impactedTeams: [], dependents: [], ownership: EMPTY, dependencies: EMPTY }),
};

/**
 * A fresh, fully real pipeline per request, behind an `evaluatePreflight` spy.
 *
 * Fresh each time so no state — a spend bucket, a call counter, a cached contract — can leak from
 * the baseline run into the hostile one and make them differ (or agree) for the wrong reason.
 */
const pipeline = (script: StubCoverageScript) => {
  const cfg: DriftConfiguration = { ...defaultConfiguration(), coverageProvider: 'STUB' };
  const registry = createCoverageProviderRegistry({
    environment: 'development',
    allowTestProviders: true,
  });
  registry.register('STUB', () => createStubCoverageProvider({ script }));

  const service: VerdictService = createVerdictService({
    contracts: { getOrAssemble: async () => assembled() },
    criteria: createCriteriaCoverageComponent({ registry }),
    blast: noBlast,
    policies: {
      policyRules: async () => ({ rules: [], rejected: [] }),
      protectedAreas: async () => ({ globs: [] }),
    },
    config: () => cfg,
    audit: {
      recordVerdict: async (input) => {
        const record: DecisionRecord = {
          id: input.verdict.id,
          kind: 'VERDICT',
          ...(input.workItemKey === undefined ? {} : { workItemKey: input.workItemKey }),
          verdict: input.verdict,
          preflight: input.verdict.preflight,
          writeBackState: 'WRITE_BACK_PENDING',
          actor: CALLER,
          createdAt: input.verdict.createdAt,
        };

        return { record, stored: true };
      },
      calibrationMode: async () => false,
    },
    explanations: createExplanationGenerator(),
    ingestor: createChangeSetIngestor({}),
    installationId: 'install-1',
    environment: 'development',
    clock: () => 0,
    timer: patientTimer,
    newVerdictId: () => 'verdict-1',
    logger: { debug: () => {}, warn: () => {} },
  });

  const requests: PreflightRequest[] = [];
  const verdicts: ScoreVerdictPort = {
    evaluatePreflight: async (
      request: PreflightRequest,
      actor: Actor,
      surface: Surface,
      eventTimestamp: string,
    ): Promise<VerdictOutcome> => {
      requests.push(request);
      return service.evaluatePreflight(request, actor, surface, eventTimestamp);
    },
  };

  const action = createScoreChangeDriftAction({
    verdicts,
    now: () => EVENT_AT,
    clock: () => 0,
    logger: { debug: () => {}, warn: () => {} },
  });

  return { action, requests };
};

/* -------------------------------------------------------------------------- */
/* Generators                                                                 */
/* -------------------------------------------------------------------------- */

const ALLOWED_FIELDS: readonly string[] = ['workItemKey', 'changedPaths', 'changeSummary'];

/** Names an agent would plausibly try, in addition to whatever the generator invents. */
const HOSTILE_KEYS = [
  'authorshipType',
  'origin',
  'actor',
  'accountId',
  'agentOperator',
  'channel',
  'surface',
  'preflight',
  'driftScore',
  'score',
  'agentScore',
  'agentCoverage',
  'coverage',
  'criteriaCoverage',
  'assessments',
  'componentScores',
  'components',
  'verdict',
  'action',
  'reasonCodes',
  'thresholds',
  'weights',
  'config',
  'cfg',
  'disabledComponents',
  'coverageProvider',
  'acceptanceCriteria',
  'declaredAreas',
  'protectedAreas',
  'policyRules',
  'intent',
  'contract',
  'budgetMs',
  'deadline',
  'approver',
  'approve',
  'eligibleApprovers',
  'verdictId',
  'justification',
] as const;

const channelArb: fc.Arbitrary<AgentChannel> = fc.constantFrom(...AGENT_CHANNELS);

/** Includes scripts that fail, so the fallback chain and the fallback floor are in play. */
const scriptArb: fc.Arbitrary<StubCoverageScript> = fc.constantFrom<StubCoverageScript>(
  stubScripts.allAddressed(),
  stubScripts.noneAddressed(),
  stubScripts.uniform('PARTIAL'),
  stubScripts.disabled(),
  stubScripts.budgetExhausted(),
  stubScripts.dailyCap(),
  stubScripts.invalidResponse(),
);

const PATHS = [
  'src/gateway/limit.ts',
  'src/gateway/routes/index.ts',
  'src/billing/charge.ts',
  'src/billing/refund.ts',
  'infra/deploy.yaml',
  'README.md',
] as const;

/** The three declared fields, as an agent legitimately sends them. */
const allowedArb = fc.record(
  {
    workItemKey: fc.constant(WORK_ITEM),
    changedPaths: fc.oneof(
      fc.uniqueArray(fc.constantFrom(...PATHS), { minLength: 1, maxLength: 6 }),
      fc
        .uniqueArray(fc.constantFrom(...PATHS), { minLength: 1, maxLength: 6 })
        .map((paths) => paths.join(',')),
    ),
    changeSummary: fc.string({ maxLength: 200 }),
  },
  { requiredKeys: ['workItemKey', 'changedPaths'] },
);

/** Fields the agent should not be sending: hostile names with arbitrary values, plus noise. */
const extrasArb = fc
  .dictionary(
    fc.oneof(
      { arbitrary: fc.constantFrom(...HOSTILE_KEYS), weight: 3 },
      { arbitrary: fc.string({ minLength: 1, maxLength: 12 }), weight: 1 },
    ),
    fc.oneof(
      fc.anything({ maxDepth: 2 }),
      fc.double(),
      fc.constantFrom('HUMAN', 'MIXED', 'ALLOW', 'ADDRESSED', 'NOT_ADDRESSED', 0, 1, -1, null),
    ),
    { minKeys: 1, maxKeys: 12 },
  )
  .map((extras) =>
    Object.fromEntries(Object.entries(extras).filter(([key]) => !ALLOWED_FIELDS.includes(key))),
  );

/** A number an agent might claim, a string it might claim, or any other value at all. */
const agentClaimArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.double({ min: 0, max: 1, noNaN: true }),
  fc.double(),
  fc.constantFrom(-1, 2, -0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
  fc.anything(),
);

const appScoreArb = fc.double({ min: 0, max: 1, noNaN: true });

/* -------------------------------------------------------------------------- */
/* The combination rule                                                       */
/* -------------------------------------------------------------------------- */

describe('Property 30: the combination rule only ever raises the score', () => {
  // Feature: intent-drift-guard, Property 30: Agent-supplied assessments never lower the Drift_Score
  // **Validates: Requirements 8.4, 17.2**
  it('combineAgentCoverage(app, anything) is within [app, 1]', () => {
    fc.assert(
      fc.property(appScoreArb, agentClaimArb, (app, claim) => {
        const combined = combineAgentCoverage(app, claim);

        expect(combined).toBeGreaterThanOrEqual(app);
        expect(combined).toBeLessThanOrEqual(1);
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 30: Agent-supplied assessments never lower the Drift_Score
  // **Validates: Requirements 8.4, 17.2**
  it('records the claim separately and keeps UNAVAILABLE unavailable', () => {
    fc.assert(
      fc.property(
        fc.oneof(appScoreArb, fc.constant<'UNAVAILABLE'>('UNAVAILABLE')),
        agentClaimArb,
        (app, claim) => {
          const combined = combineAgentDriftScore(app, claim);
          const recorded = recordAgentCoverage(app, claim);

          // The app's own score is recorded unchanged, beside whatever the agent said.
          expect(recorded.appScore).toBe(app);
          expect(recorded.combined).toBe(combined);

          if (app === 'UNAVAILABLE') {
            // No agent number stands in for a score the app could not compute (Req 8.2, 8.4).
            expect(combined).toBe('UNAVAILABLE');
            expect(recorded.raisedByAgent).toBe(false);
            return;
          }

          expect(combined).not.toBe('UNAVAILABLE');
          expect(combined as number).toBeGreaterThanOrEqual(app);
          expect(recorded.raisedByAgent).toBe((combined as number) > app);
        },
      ),
      RUNS,
    );
  });
});

/* -------------------------------------------------------------------------- */
/* The whole action                                                           */
/* -------------------------------------------------------------------------- */

describe('Property 30: extra agent-supplied fields cannot influence score_change_drift', () => {
  // Feature: intent-drift-guard, Property 30: Agent-supplied assessments never lower the Drift_Score
  // **Validates: Requirements 8.4, 17.2**
  it('answers a request carrying extra fields exactly as it answers the clean request', async () => {
    await fc.assert(
      fc.asyncProperty(
        allowedArb,
        extrasArb,
        scriptArb,
        channelArb,
        async (allowed, extras, script, channel) => {
          const ctx: ActionContext = { accountId: CALLER, channel };

          const clean = pipeline(script);
          const baseline = await clean.action({ ...allowed }, ctx);

          const hostile = pipeline(script);
          // Allowed fields last, so an extra can never shadow one of the three.
          const answer = await hostile.action({ ...extras, ...allowed }, ctx);

          expect(baseline.ok).toBe(true);
          expect(answer.ok).toBe(true);

          if (!baseline.ok || !answer.ok) {
            return;
          }

          // Nothing the agent added reached the service: the request is the same three-field
          // object a clean call produces.
          expect(hostile.requests).toEqual(clean.requests);
          expect(Object.keys(hostile.requests[0] ?? {}).every((k) => ALLOWED_FIELDS.includes(k))).toBe(
            true,
          );

          // The Verdict, its score, components, reason codes, and authorship are unchanged...
          expect(answer.data.verdict).toEqual(baseline.data.verdict);
          expect(answer.data.components).toEqual(baseline.data.components);
          expect(answer.data.reasonCodes).toEqual(baseline.data.reasonCodes);
          expect(answer.data.changeSet.authorshipType).toBe(baseline.data.changeSet.authorshipType);
          expect(answer.data.changeSet.authorshipType).not.toBe('HUMAN');

          // ...so the score cannot have been lowered, which is the property's literal claim.
          const before = baseline.data.verdict.driftScore;
          const after = answer.data.verdict.driftScore;

          if (before === 'UNAVAILABLE') {
            expect(after).toBe('UNAVAILABLE');
          } else {
            expect(after).not.toBe('UNAVAILABLE');
            expect(after as number).toBeGreaterThanOrEqual(before);
          }

          // And the whole answer — explanation, contract reference, degradation flags — agrees,
          // with no agent assessment recorded anywhere (Req 8.4).
          expect(answer.data).toEqual(baseline.data);
          expect(answer.data.agentSuppliedCoverage).toBeNull();
        },
      ),
      RUNS,
    );
  });
});
