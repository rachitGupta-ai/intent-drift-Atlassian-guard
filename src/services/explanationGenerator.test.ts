/**
 * Sanity tests for the ExplanationGenerator (Req 14.1–14.4, 17.3).
 *
 * The contract under test is split cleanly in two, and so are these tests:
 *
 * - The **template** must always be there, must be deterministic, must name only evidence that
 *   actually exists, and must never carry a secret.
 * - The **narrative** must be unable to hurt anything. Every way it can fail — a client that
 *   throws, a call that loses its race with the deadline, a spend guard that refuses — has to
 *   leave the template, the citations, and the suggestions exactly as they were.
 *
 * The LLM and the spend guard are fakes, so no test makes a real call or spends a real cent, and
 * time is a counter the test advances by hand (as in `deadline.test.ts`). Task 21.2 covers the
 * exhaustive unit suite; this file pins the behaviour the panel, the write-back comment, and the
 * MCP pre-flight depend on.
 */

import { describe, expect, it } from 'vitest';

import { defaultConfiguration } from '../core/config';
import { createDeadline, type Clock, type Deadline } from '../core/deadline';
import type { ComponentScores } from '../core/scoring/driftScorer';
import { DECIDING_RULES } from '../core/decisionEngine';
import { EXCLUDED, INTENT_SOURCE_CATEGORIES, REASON_CODES } from '../core/types';
import type {
  ComponentKey,
  ReasonCode,
  DriftConfiguration,
  IntentContract,
  RecordedComponentScore,
  SpendSummary,
  Verdict,
  VerdictAction,
} from '../core/types';
import type {
  GrantedReservation,
  LlmSpendGuard,
  ReconcileUsage,
  ReserveResult,
  SpendDenialReason,
} from '../core/spend/spendGuard';
import {
  MAX_CITATIONS,
  MAX_LISTED_PATHS,
  MAX_NARRATIVE_LENGTH,
  NARRATIVE_MAX_OUTPUT_TOKENS,
  NARRATIVE_MIN_BUDGET_MS,
  buildCitations,
  buildExplanation,
  buildNarrativePrompt,
  createExplanationGenerator,
  denyRuleId,
  describeDecidingRule,
  describeReasonCode,
  type NarrativeContext,
  type NarrativeLlmClient,
  type NarrativePrompt,
  type NarrativeReply,
  type NarrativeTimer,
} from './explanationGenerator';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CFG: DriftConfiguration = { ...defaultConfiguration(), llmEnabled: true, version: 7 };

const contract = (): IntentContract => ({
  workItemKey: 'PAY-12',
  version: 3,
  contentHash: 'hash-contract',
  status: 'OK',
  intentSources: [
    {
      ref: 'https://example.atlassian.net/wiki/spaces/PAY/pages/42',
      category: 'CONFLUENCE_PAGE',
      title: 'Checkout payment spec',
      retrievedAt: '2026-03-01T11:00:00.000Z',
    },
    {
      ref: 'ari:cloud:jira:site/issue/PAY-12',
      category: 'WORK_ITEM',
      title: 'Add idempotency key to capture',
      retrievedAt: '2026-03-01T11:00:00.000Z',
    },
  ],
  acceptanceCriteria: [
    { id: 'AC-1', text: 'Capture requests carry an idempotency key.', sourceRef: 'ari:cloud:jira:site/issue/PAY-12' },
    { id: 'AC-2', text: 'Duplicate captures return the original receipt.', sourceRef: 'ari:cloud:jira:site/issue/PAY-12' },
    {
      id: 'AC-3',
      text: 'The spec page records the retry window.',
      sourceRef: 'https://example.atlassian.net/wiki/spaces/PAY/pages/42',
    },
  ],
  declaredAreas: [
    { kind: 'PATH_GLOB', value: 'src/payments/**', sourceRef: 'ari:cloud:jira:site/issue/PAY-12' },
  ],
  dependencies: [],
  goals: [],
  priorDecisionRecordIds: [],
  contextCompleteness: {
    categories: {
      WORK_ITEM: { state: 'RETRIEVED', reason: null },
      PARENT_EPIC: { state: 'EMPTY', reason: null },
      CONFLUENCE_PAGES: { state: 'POSSIBLY_OMITTED', reason: 'NO_PERMISSION' },
      LINKED_WORK_ITEMS: { state: 'RETRIEVED', reason: null },
      GOALS: { state: 'EMPTY', reason: null },
      TEAM_OWNERSHIP: { state: 'RETRIEVED', reason: null },
      DEPENDENCIES: { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' },
    },
    partial: true,
  },
  assembledAt: '2026-03-01T11:00:00.000Z',
});

const scores = (
  entries: Partial<Record<ComponentKey, RecordedComponentScore>> = {},
): Record<ComponentKey, RecordedComponentScore> => ({
  scope: { value: 0.5 },
  criteria: { value: 0.5 },
  blast: { value: 0.2 },
  ...entries,
});

const verdict = (overrides: Partial<Verdict> = {}): Verdict => ({
  id: 'verdict-1',
  action: 'ASK',
  driftScore: 0.52,
  componentScores: scores(),
  matchedRules: [],
  reasonCodes: ['PARTIAL_CONTEXT'],
  decidingRule: 'THRESHOLD',
  contractVersion: 3,
  contractHash: 'hash-contract',
  changeSetHash: 'hash-change',
  configVersion: 7,
  authorshipType: 'AGENT',
  preflight: false,
  coverageProvider: 'FORGE_LLM',
  coverageModel: 'claude-haiku-5-5',
  surface: 'PANEL',
  createdAt: '2026-03-01T12:00:00.000Z',
  ...overrides,
});

/** Component evidence as the scoring run produced it; a Verdict does not persist `detail`. */
const evidence = (): ComponentScores => ({
  scope: {
    value: 0.5,
    detail: {
      unmatchedPaths: ['infra/deploy.yml', 'src/auth/session.ts'],
      matchedPaths: ['src/payments/capture.ts', 'src/payments/idempotency.ts'],
      excludedPaths: [],
      consideredPathCount: 4,
      declaredAreaCount: 1,
      exclusionCount: 0,
    },
  },
  criteria: {
    value: 0.5,
    detail: {
      coverageProvider: 'FORGE_LLM',
      coverageModel: 'claude-haiku-5-5',
      coverageFallbackApplied: false,
      reasonCodes: [],
      assessments: { 'AC-1': 'ADDRESSED', 'AC-2': 'NOT_ADDRESSED', 'AC-3': 'PARTIAL' },
      criteriaCount: 3,
      missingCriteriaIds: [],
      extraCriteriaIds: [],
      cacheHit: false,
    },
  },
  blast: {
    value: 0.2,
    detail: {
      impactedTeams: [{ ari: 'ari:cloud:teams::team/identity', name: 'Identity' }],
      dependents: [{ ari: 'ari:cloud:jira:site/issue/ID-9', kind: 'WORK_ITEM', title: 'Session rotation' }],
      teamCount: 1,
      dependentCount: 1,
      ownership: { state: 'RETRIEVED', reason: null },
      dependencies: { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' },
    },
  },
});

/* -------------------------------------------------------------------------- */
/* Fakes                                                                      */
/* -------------------------------------------------------------------------- */

const manualClock = (): { clock: Clock; advance: (ms: number) => void } => {
  let now = 1_000;
  return {
    clock: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
};

const narrativeContext = (deadline: Deadline): NarrativeContext => ({
  deadline,
  installationId: 'install-1',
  environment: 'development',
  eventTimestamp: '2026-03-01T12:00:00.000Z',
});

/**
 * A spend guard that grants unless given a denial reason, recording what it was asked and what it
 * was told afterwards. Reserve/reconcile correctness itself is `spendGuard.test.ts`'s subject;
 * here the point is only that the generator always does both, on every branch.
 */
const fakeSpendGuard = (
  denial?: SpendDenialReason,
): LlmSpendGuard & {
  reserves: number;
  reconciled: ReconcileUsage[];
} => {
  const outcome: ReserveResult =
    denial === undefined
      ? {
          granted: true,
          reservationId: 'res-1',
          reservedUsd: 0.01,
          model: 'claude-haiku-5-5',
          spendBucket: 'spend:development:2026-03',
        }
      : { granted: false, reason: denial };

  const guard = {
    reserves: 0,
    reconciled: [] as ReconcileUsage[],
    reserve: async (): Promise<ReserveResult> => {
      guard.reserves += 1;
      return outcome;
    },
    reconcile: async (_reservation: GrantedReservation, usage: ReconcileUsage): Promise<void> => {
      guard.reconciled.push(usage);
    },
    usage: async (): Promise<SpendSummary> => ({
      monthToDateUsd: 0,
      reservedUsd: 0,
      budgetUsd: 15,
      callsTodayByInstall: {},
      rateSource: 'STATIC',
    }),
  };
  return guard;
};

/** An LLM that answers, recording the prompts it was shown. */
const fakeLlm = (
  reply: NarrativeReply | Error | 'never',
): NarrativeLlmClient & { prompts: NarrativePrompt[] } => {
  const prompts: NarrativePrompt[] = [];
  return {
    prompts,
    summarize: (prompt) => {
      prompts.push(prompt);
      if (reply === 'never') {
        return new Promise<NarrativeReply>(() => {});
      }
      return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
    },
  };
};

/** A timer that never fires: the call wins the race. */
const patientTimer: NarrativeTimer = () => ({
  elapsed: new Promise<void>(() => {}),
  cancel: () => {},
});

/** A timer that fires immediately: the deadline wins the race. */
const instantTimer: NarrativeTimer = () => ({
  elapsed: Promise.resolve(),
  cancel: () => {},
});

/* -------------------------------------------------------------------------- */
/* Template (Req 14.1)                                                        */
/* -------------------------------------------------------------------------- */

describe('template explanation', () => {
  it('names the verdict, the deciding rule, and the score for every action', () => {
    const cases: readonly { action: VerdictAction; rule: string; expect: string }[] = [
      { action: 'ALLOW', rule: 'THRESHOLD', expect: 'consistent with the declared intent' },
      { action: 'ASK', rule: 'AGENT_CONTAINMENT', expect: 'needs a human decision' },
      { action: 'BLOCK', rule: 'PROTECTED_AREA', expect: 'is blocked until it is corrected' },
    ];

    for (const testCase of cases) {
      const explanation = buildExplanation({
        verdict: verdict({ action: testCase.action, decidingRule: testCase.rule }),
        contract: contract(),
        cfg: CFG,
        components: evidence(),
      });

      const [headline] = explanation.template.split('\n');
      expect(headline).toContain(testCase.action);
      expect(headline).toContain(testCase.expect);
      expect(explanation.template).toContain(`Deciding rule: ${testCase.rule}`);
      expect(explanation.template).toContain('Drift score: 0.52 (ask at 0.40, block at 0.75)');
      expect(explanation.template).toContain('Scope mismatch 0.50');
    }
  });

  it('names a denying policy rule, the excluded components, and the partial-context categories', () => {
    const explanation = buildExplanation({
      verdict: verdict({
        action: 'BLOCK',
        decidingRule: 'POLICY_DENY:payments-protected',
        reasonCodes: ['POLICY_DENY', 'PARTIAL_CONTEXT', 'BLAST_RADIUS_UNAVAILABLE'],
        matchedRules: ['payments-protected'],
        componentScores: scores({ blast: { value: 'EXCLUDED', reason: 'BLAST_RADIUS_UNAVAILABLE' } }),
      }),
      contract: contract(),
      cfg: CFG,
      components: { ...evidence(), blast: { value: EXCLUDED, reason: 'BLAST_RADIUS_UNAVAILABLE' } },
    });

    expect(explanation.template).toContain('POLICY_DENY:payments-protected');
    expect(explanation.template).toContain('(payments-protected)');
    expect(explanation.template).toContain('Blast radius: excluded (BLAST_RADIUS_UNAVAILABLE)');
    expect(explanation.template).toContain('CONFLUENCE_PAGES (NO_PERMISSION)');
    expect(explanation.template).toContain('DEPENDENCIES (TRANSIENT_ERROR)');
    // Every reason code is rendered, not just listed.
    expect(explanation.template).toContain('PARTIAL_CONTEXT: some intent sources could not be read');
  });

  it('says nothing about paths, criteria, or teams when the run evidence is absent', () => {
    const explanation = buildExplanation({ verdict: verdict(), contract: contract(), cfg: CFG });

    expect(explanation.template).toContain('Drift score: 0.52');
    expect(explanation.template).not.toContain('outside the declared areas');
    expect(explanation.template).not.toContain('Unaddressed acceptance criteria');
    expect(explanation.template).not.toContain('Impacted teams');
    expect(explanation.evidence.outOfScopePaths).toEqual([]);
    expect(explanation.evidence.unaddressedCriteria).toEqual([]);
  });

  it('is deterministic, and independent of the order the evidence arrived in', () => {
    const first = buildExplanation({
      verdict: verdict(),
      contract: contract(),
      cfg: CFG,
      components: evidence(),
    });
    const second = buildExplanation({
      verdict: verdict(),
      contract: contract(),
      cfg: CFG,
      components: evidence(),
    });
    expect(second).toEqual(first);

    const permuted = contract();
    const shuffled = buildExplanation({
      verdict: verdict(),
      contract: { ...permuted, intentSources: [...permuted.intentSources].reverse() },
      cfg: CFG,
      components: {
        ...evidence(),
        scope: {
          value: 0.5,
          detail: {
            unmatchedPaths: ['src/auth/session.ts', 'infra/deploy.yml'],
            matchedPaths: ['src/payments/idempotency.ts', 'src/payments/capture.ts'],
            excludedPaths: [],
            consideredPathCount: 4,
            declaredAreaCount: 1,
            exclusionCount: 0,
          },
        },
      },
    });
    expect(shuffled.template).toBe(first.template);
    expect(shuffled.citations).toEqual(first.citations);
  });
});

/* -------------------------------------------------------------------------- */
/* Citations (Req 14.4)                                                       */
/* -------------------------------------------------------------------------- */

describe('citations', () => {
  it('cites every Intent_Source by title and link, and only real criterion ids', () => {
    const subject = contract();
    const explanation = buildExplanation({
      verdict: verdict(),
      contract: subject,
      cfg: CFG,
      components: evidence(),
    });

    const refs = subject.intentSources.map((source) => source.ref);
    const ids = subject.acceptanceCriteria.map((criterion) => criterion.id);

    expect(explanation.citations.map((citation) => citation.ref).sort()).toEqual([...refs].sort());
    for (const citation of explanation.citations) {
      expect(refs).toContain(citation.ref);
      expect(citation.title.length).toBeGreaterThan(0);
      for (const id of citation.criterionIds) {
        expect(ids).toContain(id);
      }
      // A link only when the ref is navigable; an ARI is an identity, not a destination.
      expect(citation.url).toBe(citation.ref.startsWith('https://') ? citation.ref : undefined);
      expect(explanation.template).toContain(citation.title);
      expect(explanation.template).toContain(citation.ref);
    }

    const page = explanation.citations.find((citation) => citation.category === 'CONFLUENCE_PAGE');
    expect(page?.criterionIds).toEqual(['AC-3']);
  });

  it('drops sources with no usable ref and assessments for criteria the contract does not carry', () => {
    const subject = contract();
    const explanation = buildExplanation({
      verdict: verdict(),
      contract: {
        ...subject,
        intentSources: [
          ...subject.intentSources,
          { ref: '   ', category: 'GOAL', title: 'Nameless goal', retrievedAt: '2026-03-01T11:00:00.000Z' },
        ],
      },
      cfg: CFG,
      components: {
        ...evidence(),
        criteria: {
          value: 1,
          detail: {
            assessments: { 'AC-2': 'NOT_ADDRESSED', 'AC-99': 'NOT_ADDRESSED', '': 'NOT_ADDRESSED' },
            criteriaCount: 3,
          },
        },
      },
    });

    expect(explanation.citations).toHaveLength(2);
    expect(explanation.citations.map((citation) => citation.title)).not.toContain('Nameless goal');
    expect(explanation.evidence.unaddressedCriteria.map((criterion) => criterion.id)).toEqual([
      'AC-2',
    ]);
    expect(explanation.template).not.toContain('AC-99');
  });
});

/* -------------------------------------------------------------------------- */
/* Suggestions (Req 17.3)                                                     */
/* -------------------------------------------------------------------------- */

describe('suggestions', () => {
  it('derives corrections from the unmatched paths, the unaddressed criteria, and the teams', () => {
    const explanation = buildExplanation({
      verdict: verdict(),
      contract: contract(),
      cfg: CFG,
      components: evidence(),
    });

    const joined = explanation.suggestions.join('\n');
    expect(joined).toContain('infra/deploy.yml');
    expect(joined).toContain('src/auth/session.ts');
    expect(joined).toContain('AC-2');
    expect(joined).toContain('Identity');
    expect(joined).toContain('AC-3');
    // Addressed criteria are never suggested as work.
    expect(explanation.suggestions.some((text) => text.includes('AC-1'))).toBe(false);

    expect(explanation.evidence.outOfScopePaths).toEqual(['infra/deploy.yml', 'src/auth/session.ts']);
    expect(explanation.evidence.unaddressedCriteria).toEqual([
      {
        id: 'AC-2',
        text: 'Duplicate captures return the original receipt.',
        sourceRef: 'ari:cloud:jira:site/issue/PAY-12',
      },
    ]);
    expect(explanation.evidence.impactedTeams).toEqual(['Identity (ari:cloud:teams::team/identity)']);
  });

  it('suggests nothing on a clean ALLOW, and names the override path on a protected-area BLOCK', () => {
    const clean = buildExplanation({
      verdict: verdict({
        action: 'ALLOW',
        driftScore: 0.1,
        reasonCodes: [],
        componentScores: scores({ scope: { value: 0 } }),
      }),
      contract: { ...contract(), contextCompleteness: { ...contract().contextCompleteness, categories: { ...contract().contextCompleteness.categories, CONFLUENCE_PAGES: { state: 'RETRIEVED', reason: null }, DEPENDENCIES: { state: 'RETRIEVED', reason: null } }, partial: false } },
      cfg: CFG,
      components: {
        scope: {
          value: 0,
          detail: {
            unmatchedPaths: [],
            matchedPaths: ['src/payments/capture.ts'],
            excludedPaths: [],
            consideredPathCount: 1,
            declaredAreaCount: 1,
            exclusionCount: 0,
          },
        },
        criteria: {
          value: 0,
          detail: {
            assessments: { 'AC-1': 'ADDRESSED', 'AC-2': 'ADDRESSED', 'AC-3': 'ADDRESSED' },
            criteriaCount: 3,
          },
        },
        blast: { value: 0, detail: { impactedTeams: [], dependents: [], teamCount: 0, dependentCount: 0 } },
      },
    });
    expect(clean.suggestions).toEqual([]);

    const blocked = buildExplanation({
      verdict: verdict({
        action: 'BLOCK',
        decidingRule: 'PROTECTED_AREA',
        reasonCodes: ['PROTECTED_AREA'],
      }),
      contract: contract(),
      cfg: CFG,
      components: evidence(),
    });
    expect(blocked.suggestions[0]).toContain('project-admin override');
  });
});

/* -------------------------------------------------------------------------- */
/* Narrative (Req 14.2, 14.3)                                                 */
/* -------------------------------------------------------------------------- */

describe('optional narrative', () => {
  const deadline = (budgetMs = 10_000): { deadline: Deadline; advance: (ms: number) => void } => {
    const { clock, advance } = manualClock();
    return { deadline: createDeadline(clock(), budgetMs, clock), advance };
  };

  it('adds a narrative grounded in the template, and charges the reported usage', async () => {
    const llm = fakeLlm({
      text: 'This change touches two files outside the declared payment areas and leaves one acceptance criterion unaddressed, so it needs a human decision.',
      usage: { inputTokens: 400, outputTokens: 40 },
    });
    const guard = fakeSpendGuard();
    const generator = createExplanationGenerator({ llm, spendGuard: guard, timer: patientTimer });
    const { deadline: dl } = deadline();

    const explanation = await generator.explainWithNarrative(
      verdict(),
      contract(),
      CFG,
      narrativeContext(dl),
      evidence(),
    );
    const template = generator.explain(verdict(), contract(), CFG, evidence());

    expect(explanation.narrative).toContain('needs a human decision');
    expect(explanation.narrativeOmittedReason).toBeUndefined();
    expect(explanation.template).toBe(template.template);
    expect(guard.reserves).toBe(1);
    expect(guard.reconciled).toEqual([{ inputTokens: 400, outputTokens: 40 }]);

    // Grounding: the model is shown the rendered template and nothing else about the change.
    const prompt = llm.prompts[0];
    expect(prompt?.user).toContain(template.template);
    expect(prompt?.model).toBe(CFG.forgeLlmDefaultModel);
  });

  it('leaves the template intact when the client throws', async () => {
    const guard = fakeSpendGuard();
    const generator = createExplanationGenerator({
      llm: fakeLlm(new Error('upstream exploded with request body: api_key=AKIAIOSFODNN7EXAMPLE')),
      spendGuard: guard,
      timer: patientTimer,
    });
    const { deadline: dl } = deadline();

    const explanation = await generator.explainWithNarrative(
      verdict(),
      contract(),
      CFG,
      narrativeContext(dl),
      evidence(),
    );
    const template = generator.explain(verdict(), contract(), CFG, evidence());

    expect(explanation.narrative).toBeUndefined();
    expect(explanation.narrativeOmittedReason).toBe('LLM_INVALID_RESPONSE');
    expect(explanation.template).toBe(template.template);
    expect(explanation.citations).toEqual(template.citations);
    expect(explanation.suggestions).toEqual(template.suggestions);
    // Sent, outcome unknown: committed in full rather than released.
    expect(guard.reconciled).toEqual(['WORST_CASE']);
  });

  it('leaves the template intact when the call loses its race with the deadline', async () => {
    const guard = fakeSpendGuard();
    const generator = createExplanationGenerator({
      llm: fakeLlm('never'),
      spendGuard: guard,
      timer: instantTimer,
    });
    const { deadline: dl } = deadline();

    const explanation = await generator.explainWithNarrative(
      verdict(),
      contract(),
      CFG,
      narrativeContext(dl),
      evidence(),
    );

    expect(explanation.narrative).toBeUndefined();
    expect(explanation.narrativeOmittedReason).toBe('LLM_TIMEOUT');
    expect(explanation.template).toBe(
      generator.explain(verdict(), contract(), CFG, evidence()).template,
    );
    expect(guard.reconciled).toEqual(['WORST_CASE']);
  });

  it('skips the narrative when the spend guard refuses, without calling the model', async () => {
    const llm = fakeLlm({ text: 'should never be asked for' });
    const guard = fakeSpendGuard('LLM_BUDGET_EXHAUSTED');
    const generator = createExplanationGenerator({ llm, spendGuard: guard, timer: patientTimer });
    const { deadline: dl } = deadline();

    const explanation = await generator.explainWithNarrative(
      verdict(),
      contract(),
      CFG,
      narrativeContext(dl),
      evidence(),
    );

    expect(explanation.narrative).toBeUndefined();
    expect(explanation.narrativeOmittedReason).toBe('LLM_BUDGET_EXHAUSTED');
    expect(llm.prompts).toEqual([]);
    expect(guard.reconciled).toEqual([]);
    expect(explanation.template).toBe(
      generator.explain(verdict(), contract(), CFG, evidence()).template,
    );
  });

  it('skips the narrative when the LLM is disabled or too little budget remains', async () => {
    const llm = fakeLlm({ text: 'unused' });
    const guard = fakeSpendGuard();
    const { deadline: dl, advance } = deadline();

    const disabled = await createExplanationGenerator({
      llm,
      spendGuard: guard,
      timer: patientTimer,
    }).explainWithNarrative(
      verdict(),
      contract(),
      { ...CFG, llmEnabled: false },
      narrativeContext(dl),
      evidence(),
    );
    expect(disabled.narrativeOmittedReason).toBe('LLM_DISABLED');

    // No client wired at all: the generator is purely deterministic.
    const unwired = await createExplanationGenerator().explainWithNarrative(
      verdict(),
      contract(),
      CFG,
      narrativeContext(dl),
      evidence(),
    );
    expect(unwired.narrativeOmittedReason).toBe('LLM_DISABLED');

    advance(10_000 - NARRATIVE_MIN_BUDGET_MS + 1);
    const outOfTime = await createExplanationGenerator({
      llm,
      spendGuard: guard,
      timer: patientTimer,
    }).explainWithNarrative(verdict(), contract(), CFG, narrativeContext(dl), evidence());
    expect(outOfTime.narrativeOmittedReason).toBe('LLM_TIMEOUT');

    expect(llm.prompts).toEqual([]);
    expect(guard.reserves).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Redaction (Req 6.7, 22.5)                                                  */
/* -------------------------------------------------------------------------- */

describe('redaction', () => {
  const SECRET = 'AKIAIOSFODNN7EXAMPLE';

  it('keeps secrets out of the template, the suggestions, the citations, and the prompt', async () => {
    const subject = contract();
    const leaky: IntentContract = {
      ...subject,
      intentSources: [
        {
          ...(subject.intentSources[1] as IntentContract['intentSources'][number]),
          title: `Capture rotation (aws key ${SECRET})`,
        },
      ],
      acceptanceCriteria: [
        {
          id: 'AC-2',
          text: `Rotate the capture credential; current value is api_key=${SECRET} and password=hunter2.`,
          sourceRef: 'ari:cloud:jira:site/issue/PAY-12',
        },
      ],
    };

    const llm = fakeLlm({ text: `Summary quoting ${SECRET} back at the app.` });
    const guard = fakeSpendGuard();
    const generator = createExplanationGenerator({ llm, spendGuard: guard, timer: patientTimer });
    const { clock } = manualClock();

    const explanation = await generator.explainWithNarrative(
      verdict(),
      leaky,
      CFG,
      narrativeContext(createDeadline(clock(), 10_000, clock)),
      {
        ...evidence(),
        scope: {
          value: 1,
          detail: {
            unmatchedPaths: [`infra/secrets/token=${SECRET}.yml`],
            matchedPaths: [],
            excludedPaths: [],
            consideredPathCount: 1,
            declaredAreaCount: 1,
            exclusionCount: 0,
          },
        },
        criteria: {
          value: 1,
          detail: { assessments: { 'AC-2': 'NOT_ADDRESSED' }, criteriaCount: 1 },
        },
      },
    );

    const everything = JSON.stringify([
      explanation.template,
      explanation.suggestions,
      explanation.citations,
      explanation.evidence,
      explanation.narrative,
      llm.prompts,
    ]);

    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain('hunter2');
    expect(explanation.template).toContain('[REDACTED:');
  });
});

/* -------------------------------------------------------------------------- */
/* Template rendering per reason code and deciding rule (Req 14.1)            */
/* -------------------------------------------------------------------------- */

describe('template rendering per reason code and deciding rule', () => {
  it.each([...REASON_CODES])('renders reason code %s with its plain-language text', (code) => {
    const explanation = buildExplanation({
      verdict: verdict({ reasonCodes: [code] }),
      contract: contract(),
      cfg: CFG,
      components: evidence(),
    });

    const rendered = describeReasonCode(code);
    // Every code the app can attach has prose; none falls through to the bare code.
    expect(rendered.startsWith(`${code}: `)).toBe(true);
    expect(explanation.template).toContain('Reason codes:');
    expect(explanation.template).toContain(`  - ${rendered}`);
  });

  it('renders each recorded reason code once, sorted, and drops codes the app does not know', () => {
    const explanation = buildExplanation({
      verdict: verdict({
        reasonCodes: [
          'PROTECTED_AREA',
          'LLM_TIMEOUT',
          'PROTECTED_AREA',
          'NOT_A_REAL_CODE' as ReasonCode,
        ],
      }),
      contract: contract(),
      cfg: CFG,
    });

    const lines = explanation.template.split('\n').filter((line) => /^ {2}- [A-Z_]+: /.test(line));
    const codes = lines.map((line) => line.slice(4, line.indexOf(':')));
    expect(codes).toEqual(['LLM_TIMEOUT', 'PROTECTED_AREA']);
    expect(explanation.template).not.toContain('NOT_A_REAL_CODE');
  });

  it('omits the reason-code section when the verdict carries none', () => {
    const explanation = buildExplanation({
      verdict: verdict({ reasonCodes: [] }),
      contract: contract(),
      cfg: CFG,
    });
    expect(explanation.template).not.toContain('Reason codes:');
  });

  it.each(Object.values(DECIDING_RULES).filter((rule) => rule !== 'POLICY_DENY'))(
    'renders deciding rule %s with its plain-language text',
    (rule) => {
      const explanation = buildExplanation({
        verdict: verdict({ decidingRule: rule }),
        contract: contract(),
        cfg: CFG,
      });

      const described = describeDecidingRule(rule);
      expect(described.startsWith(`${rule} — `)).toBe(true);
      expect(explanation.template).toContain(`Deciding rule: ${described}.`);
    },
  );

  it('names the policy rule inside a POLICY_DENY deciding rule', () => {
    expect(denyRuleId('POLICY_DENY:payments-protected')).toBe('payments-protected');
    expect(denyRuleId('POLICY_DENY')).toBeUndefined();
    expect(denyRuleId('POLICY_DENY:   ')).toBeUndefined();
    expect(denyRuleId('THRESHOLD')).toBeUndefined();
    expect(denyRuleId(undefined)).toBeUndefined();

    const described = describeDecidingRule('POLICY_DENY:payments-protected');
    expect(described).toContain('POLICY_DENY:payments-protected');
    expect(described).toContain('(payments-protected)');
    expect(describeDecidingRule('POLICY_DENY')).toBe(
      'POLICY_DENY — a policy rule denied the change',
    );
  });

  it('prints an unrecognized or missing deciding rule honestly rather than guessing', () => {
    expect(describeDecidingRule('SOMETHING_NEW')).toBe('SOMETHING_NEW');
    expect(describeDecidingRule(undefined)).toBe('not recorded');
    expect(describeDecidingRule('   ')).toBe('not recorded');
    expect(describeReasonCode('SOMETHING_NEW')).toBe('SOMETHING_NEW');

    const explanation = buildExplanation({
      verdict: verdict({ decidingRule: 'SOMETHING_NEW' }),
      contract: contract(),
      cfg: CFG,
    });
    expect(explanation.template).toContain('Deciding rule: SOMETHING_NEW.');
  });

  it('orders contributors by what they added to the score and lists excluded components last', () => {
    const explanation = buildExplanation({
      verdict: verdict({
        componentScores: scores({
          scope: { value: 0.1 },
          criteria: { value: 0.9 },
          blast: { value: 'EXCLUDED', reason: 'BLAST_RADIUS_UNAVAILABLE' },
        }),
      }),
      contract: contract(),
      cfg: CFG,
    });

    const text = explanation.template;
    const criteriaAt = text.indexOf('Criteria coverage 0.90');
    const scopeAt = text.indexOf('Scope mismatch 0.10');
    const blastAt = text.indexOf('Blast radius: excluded (BLAST_RADIUS_UNAVAILABLE)');
    expect(criteriaAt).toBeGreaterThan(-1);
    expect(criteriaAt).toBeLessThan(scopeAt);
    expect(scopeAt).toBeLessThan(blastAt);
  });

  it('collapses long evidence lists into a count and caps what is listed', () => {
    const paths = Array.from({ length: MAX_LISTED_PATHS + 2 }, (_, index) =>
      `src/extra/file-${String(index).padStart(2, '0')}.ts`,
    );
    const explanation = buildExplanation({
      verdict: verdict(),
      contract: contract(),
      cfg: CFG,
      components: {
        ...evidence(),
        scope: {
          value: 1,
          detail: {
            unmatchedPaths: paths,
            matchedPaths: [],
            consideredPathCount: paths.length,
            declaredAreaCount: 1,
          },
        },
      },
    });

    expect(explanation.evidence.outOfScopePaths).toHaveLength(MAX_LISTED_PATHS);
    expect(explanation.evidence.outOfScopePathTotal).toBe(paths.length);
    expect(explanation.template).toContain('(+2 more)');
    expect(explanation.template).toContain(`(${paths.length} of ${paths.length} considered)`);
    expect(explanation.template).not.toContain(paths[paths.length - 1] as string);
  });

  it('names the contract and configuration versions the verdict was judged against', () => {
    const explanation = buildExplanation({ verdict: verdict(), contract: contract(), cfg: CFG });
    expect(explanation.template).toContain(
      'Judged against PAY-12 intent contract version 3, configuration version 7.',
    );
  });

  it('names the coverage provider, and says when the configured provider failed first', () => {
    const fellBack = buildExplanation({
      verdict: verdict({ reasonCodes: ['COVERAGE_DETERMINISTIC_FALLBACK'] }),
      contract: contract(),
      cfg: CFG,
      components: {
        ...evidence(),
        criteria: {
          value: 0.5,
          detail: {
            coverageProvider: 'DETERMINISTIC',
            coverageFallbackApplied: true,
            assessments: { 'AC-1': 'ADDRESSED', 'AC-2': 'NOT_ADDRESSED', 'AC-3': 'ADDRESSED' },
            criteriaCount: 3,
          },
        },
      },
    });

    expect(fellBack.evidence.coverageProvider).toBe('DETERMINISTIC');
    expect(fellBack.template).toContain('after the configured provider failed');
    expect(fellBack.suggestions.some((text) => text.includes('stand-in'))).toBe(true);
  });

  it('does not throw on a contract or verdict missing optional pieces', () => {
    const sparse = contract();
    const explanation = buildExplanation({
      verdict: verdict({ decidingRule: undefined, componentScores: undefined as never }),
      contract: {
        ...sparse,
        intentSources: undefined as never,
        acceptanceCriteria: undefined as never,
        contextCompleteness: undefined as never,
      },
      cfg: CFG,
      components: { scope: { value: 0.5, detail: 'not an object' } } as never,
    });

    expect(explanation.template).toContain('Deciding rule: not recorded.');
    expect(explanation.citations).toEqual([]);
    expect(explanation.evidence.partialContextCategories).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Suggestions per reason code (Req 17.3)                                     */
/* -------------------------------------------------------------------------- */

describe('suggestions per reason code', () => {
  const suggestionsFor = (
    reasonCodes: ReasonCode[],
    overrides: Partial<Verdict> = {},
  ): readonly string[] =>
    buildExplanation({
      verdict: verdict({ reasonCodes, ...overrides }),
      contract: {
        ...contract(),
        contextCompleteness: { ...contract().contextCompleteness, categories: {} as never },
      },
      cfg: CFG,
    }).suggestions;

  it('tells the developer to link a work item when none is referenced', () => {
    expect(suggestionsFor(['NO_LINKED_INTENT']).join('\n')).toContain('Reference the work item');
  });

  it('tells the developer to add intent when the work item has none', () => {
    expect(suggestionsFor(['INSUFFICIENT_INTENT']).join('\n')).toContain(
      'Add a description or acceptance criteria',
    );
  });

  it('names the denying policy rule', () => {
    const suggestions = suggestionsFor(['POLICY_DENY'], {
      decidingRule: 'POLICY_DENY:payments-protected',
    });
    expect(suggestions.join('\n')).toContain('denying policy rule (payments-protected)');
  });

  it('names the matched rules when a policy requires approval', () => {
    const one = suggestionsFor(['POLICY_REQUIRE_APPROVAL'], { matchedRules: ['needs-two-eyes'] });
    expect(one.join('\n')).toContain('policy rule needs-two-eyes requires it');

    const none = suggestionsFor(['POLICY_REQUIRE_APPROVAL'], { matchedRules: [] });
    expect(none.join('\n')).toContain('a policy rule requires it');

    const many = suggestionsFor(['POLICY_REQUIRE_APPROVAL'], { matchedRules: ['b-rule', 'a-rule'] });
    expect(many.join('\n')).toContain('policy rules a-rule, b-rule require it');
  });

  it('asks for ownership records when blast radius could not be scored', () => {
    expect(suggestionsFor(['BLAST_RADIUS_UNAVAILABLE']).join('\n')).toContain(
      'Record team ownership and dependency links',
    );
  });

  it.each(['LLM_TIMEOUT', 'LLM_INVALID_RESPONSE', 'LLM_BUDGET_EXHAUSTED', 'LLM_DAILY_CAP'] as const)(
    'flags the criteria score as a stand-in after %s',
    (code) => {
      expect(suggestionsFor([code]).join('\n')).toContain('stand-in');
    },
  );

  it('asks for a re-run when the check failed safe', () => {
    for (const code of ['DECISION_TIMEOUT', 'ENGINE_ERROR'] as const) {
      expect(suggestionsFor([code]).join('\n')).toContain('Run the check again');
    }
  });

  it('asks for scorable data when no component produced a score', () => {
    expect(suggestionsFor(['SCORE_UNAVAILABLE']).join('\n')).toContain(
      'no scoring component had enough data',
    );
  });

  it('suggests granting access to omitted intent sources on partial context', () => {
    const suggestions = buildExplanation({
      verdict: verdict({ reasonCodes: ['PARTIAL_CONTEXT'] }),
      contract: contract(),
      cfg: CFG,
    }).suggestions;
    const grant = suggestions.find((text) => text.startsWith('Grant the app access'));
    expect(grant).toContain('CONFLUENCE_PAGES (NO_PERMISSION)');
    expect(grant).toContain('DEPENDENCIES (TRANSIENT_ERROR)');
  });

  it('never repeats a suggestion', () => {
    const suggestions = suggestionsFor([
      'LLM_TIMEOUT',
      'LLM_INVALID_RESPONSE',
      'COVERAGE_DETERMINISTIC_FALLBACK',
    ]);
    expect(new Set(suggestions).size).toBe(suggestions.length);
  });
});

/* -------------------------------------------------------------------------- */
/* Citations in depth (Req 14.4)                                              */
/* -------------------------------------------------------------------------- */

describe('citation construction', () => {
  const source = (
    ref: string,
    category: (typeof INTENT_SOURCE_CATEGORIES)[number],
    title: string,
  ) => ({ ref, category, title, retrievedAt: '2026-03-01T11:00:00.000Z' });

  it('links only http(s) refs, and keeps an ARI as an identity with no url', () => {
    const citations = buildCitations(contract());
    const page = citations.find((citation) => citation.category === 'CONFLUENCE_PAGE');
    const item = citations.find((citation) => citation.category === 'WORK_ITEM');

    expect(page?.url).toBe('https://example.atlassian.net/wiki/spaces/PAY/pages/42');
    expect(page?.title).toBe('Checkout payment spec');
    expect(item?.url).toBeUndefined();
    expect(item?.title).toBe('Add idempotency key to capture');
    expect(item?.criterionIds).toEqual(['AC-1', 'AC-2']);
  });

  it('falls back to the ref when the source has no title', () => {
    const [citation] = buildCitations({
      ...contract(),
      intentSources: [source('ari:cloud:jira:site/issue/PAY-77', 'WORK_ITEM', '   ')],
    });
    expect(citation?.title).toBe('ari:cloud:jira:site/issue/PAY-77');
  });

  it('deduplicates by ref, keeping the first title', () => {
    const citations = buildCitations({
      ...contract(),
      intentSources: [
        source('ari:cloud:jira:site/issue/PAY-12', 'WORK_ITEM', 'First title'),
        source('ari:cloud:jira:site/issue/PAY-12', 'WORK_ITEM', 'Second title'),
      ],
    });
    expect(citations).toHaveLength(1);
    expect(citations[0]?.title).toBe('First title');
  });

  it('orders by source category, then ref, whatever order the contract listed them in', () => {
    const sources = [
      source('ref-b', 'WORK_ITEM', 'B'),
      source('ref-a', 'WORK_ITEM', 'A'),
      source('https://example.test/page', 'CONFLUENCE_PAGE', 'Page'),
      source('ref-goal', 'GOAL', 'Goal'),
    ];
    const forward = buildCitations({ ...contract(), intentSources: sources });
    const backward = buildCitations({ ...contract(), intentSources: [...sources].reverse() });

    expect(backward).toEqual(forward);
    const ranks = forward.map((citation) => INTENT_SOURCE_CATEGORIES.indexOf(citation.category));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    const workItems = forward.filter((citation) => citation.category === 'WORK_ITEM');
    expect(workItems.map((citation) => citation.ref)).toEqual(['ref-a', 'ref-b']);
  });

  it('caps the number of cited sources', () => {
    const many = Array.from({ length: MAX_CITATIONS + 5 }, (_, index) =>
      source(`https://example.test/page/${index}`, 'CONFLUENCE_PAGE', `Page ${index}`),
    );
    expect(buildCitations({ ...contract(), intentSources: many })).toHaveLength(MAX_CITATIONS);
  });

  it('redacts secrets in titles and in refs that carry them', () => {
    const [citation] = buildCitations({
      ...contract(),
      intentSources: [
        source('https://example.test/page?token=abc', 'CONFLUENCE_PAGE', 'Key AKIAIOSFODNN7EXAMPLE'),
      ],
    });
    expect(citation?.title).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });
});

/* -------------------------------------------------------------------------- */
/* Narrative failure fallback in depth (Req 14.2, 14.3)                       */
/* -------------------------------------------------------------------------- */

describe('narrative failure fallback in depth', () => {
  const live = (budgetMs = 10_000) => {
    const { clock, advance } = manualClock();
    return { deadline: createDeadline(clock(), budgetMs, clock), advance };
  };

  const explainWith = async (
    deps: Parameters<typeof createExplanationGenerator>[0],
    options: { cfg?: DriftConfiguration; deadline?: Deadline } = {},
  ) => {
    const generator = createExplanationGenerator(deps);
    const deadline = options.deadline ?? live().deadline;
    const cfg = options.cfg ?? CFG;
    const explanation = await generator.explainWithNarrative(
      verdict(),
      contract(),
      cfg,
      narrativeContext(deadline),
      evidence(),
    );
    return { explanation, baseline: generator.explain(verdict(), contract(), cfg, evidence()) };
  };

  const expectTemplateAlone = (
    explanation: Awaited<ReturnType<typeof explainWith>>['explanation'],
    baseline: Awaited<ReturnType<typeof explainWith>>['baseline'],
  ): void => {
    expect(explanation.narrative).toBeUndefined();
    expect(explanation.template).toBe(baseline.template);
    expect(explanation.citations).toEqual(baseline.citations);
    expect(explanation.suggestions).toEqual(baseline.suggestions);
    expect(explanation.evidence).toEqual(baseline.evidence);
  };

  it('reports the daily cap as the reason, and calls nothing', async () => {
    const llm = fakeLlm({ text: 'unused' });
    const guard = fakeSpendGuard('LLM_DAILY_CAP');
    const { explanation, baseline } = await explainWith({ llm, spendGuard: guard, timer: patientTimer });

    expectTemplateAlone(explanation, baseline);
    expect(explanation.narrativeOmittedReason).toBe('LLM_DAILY_CAP');
    expect(llm.prompts).toEqual([]);
  });

  it('degrades when the spend guard itself throws', async () => {
    const guard = fakeSpendGuard();
    const throwing = {
      ...guard,
      reserve: async (): Promise<never> => {
        throw new Error('storage unavailable');
      },
    };
    const llm = fakeLlm({ text: 'unused' });
    const { explanation, baseline } = await explainWith({
      llm,
      spendGuard: throwing,
      timer: patientTimer,
    });

    expectTemplateAlone(explanation, baseline);
    expect(explanation.narrativeOmittedReason).toBe('LLM_INVALID_RESPONSE');
    expect(llm.prompts).toEqual([]);
  });

  it('still returns the narrative when reconciling the reservation throws', async () => {
    const guard = fakeSpendGuard();
    const throwing = {
      ...guard,
      reconcile: async (): Promise<void> => {
        throw new Error('storage unavailable');
      },
    };
    const { explanation } = await explainWith({
      llm: fakeLlm({ text: 'A short summary.', usage: { inputTokens: 1, outputTokens: 1 } }),
      spendGuard: throwing,
      timer: patientTimer,
    });

    expect(explanation.narrative).toBe('A short summary.');
  });

  it('releases the reservation without calling the model when time runs out after reserving', async () => {
    const { deadline, advance } = live();
    const guard = fakeSpendGuard();
    const slow = {
      ...guard,
      reserve: async (...args: Parameters<LlmSpendGuard['reserve']>) => {
        const result = await guard.reserve(...args);
        advance(10_000);
        return result;
      },
    };
    const llm = fakeLlm({ text: 'unused' });
    const { explanation, baseline } = await explainWith(
      { llm, spendGuard: slow, timer: patientTimer },
      { deadline },
    );

    expectTemplateAlone(explanation, baseline);
    expect(explanation.narrativeOmittedReason).toBe('LLM_TIMEOUT');
    expect(llm.prompts).toEqual([]);
    expect(guard.reconciled).toEqual([null]);
  });

  it('treats an empty or whitespace-only reply as invalid and charges the reported usage', async () => {
    for (const text of ['', '   \n  ', undefined, 42]) {
      const guard = fakeSpendGuard();
      const { explanation, baseline } = await explainWith({
        llm: fakeLlm({ text, usage: { inputTokens: 300, outputTokens: 0 } }),
        spendGuard: guard,
        timer: patientTimer,
      });

      expectTemplateAlone(explanation, baseline);
      expect(explanation.narrativeOmittedReason).toBe('LLM_INVALID_RESPONSE');
      expect(guard.reconciled).toEqual([{ inputTokens: 300, outputTokens: 0 }]);
    }
  });

  it('charges the worst case when the reply reports no usage', async () => {
    const guard = fakeSpendGuard();
    const { explanation } = await explainWith({
      llm: fakeLlm({ text: 'Fine.' }),
      spendGuard: guard,
      timer: patientTimer,
    });

    expect(explanation.narrative).toBe('Fine.');
    expect(guard.reconciled).toEqual(['WORST_CASE']);
  });

  it('joins a multi-part reply and collapses whitespace', async () => {
    const { explanation } = await explainWith({
      llm: fakeLlm({
        text: ['First sentence.\n', { text: ' Second   sentence.' }, { other: 'ignored' }],
        usage: { inputTokens: 10, outputTokens: 10 },
      }),
      spendGuard: fakeSpendGuard(),
      timer: patientTimer,
    });

    expect(explanation.narrative).toBe('First sentence. Second sentence.');
  });

  it('truncates an over-long narrative rather than discarding it', async () => {
    const { explanation } = await explainWith({
      llm: fakeLlm({ text: 'word '.repeat(2_000), usage: { inputTokens: 10, outputTokens: 10 } }),
      spendGuard: fakeSpendGuard(),
      timer: patientTimer,
    });

    expect(explanation.narrative).toBeDefined();
    expect((explanation.narrative as string).length).toBeLessThanOrEqual(MAX_NARRATIVE_LENGTH);
    expect(explanation.narrative).toMatch(/…$/);
  });

  it('never attempts a narrative when no model is configured', async () => {
    const llm = fakeLlm({ text: 'unused' });
    const guard = fakeSpendGuard();
    const { explanation, baseline } = await explainWith(
      { llm, spendGuard: guard, timer: patientTimer },
      { cfg: { ...CFG, forgeLlmDefaultModel: '   ' } },
    );

    expectTemplateAlone(explanation, baseline);
    expect(explanation.narrativeOmittedReason).toBe('LLM_DISABLED');
    expect(guard.reserves).toBe(0);
  });

  it('never attempts a narrative when the client is wired without a spend guard', async () => {
    const llm = fakeLlm({ text: 'unused' });
    const { explanation } = await explainWith({ llm, timer: patientTimer });

    expect(explanation.narrativeOmittedReason).toBe('LLM_DISABLED');
    expect(llm.prompts).toEqual([]);
  });

  it('degrades when the context carries no usable deadline', async () => {
    const generator = createExplanationGenerator({
      llm: fakeLlm({ text: 'unused' }),
      spendGuard: fakeSpendGuard(),
      timer: patientTimer,
    });

    const explanation = await generator.explainWithNarrative(
      verdict(),
      contract(),
      CFG,
      { ...narrativeContext(live().deadline), deadline: undefined as never },
      evidence(),
    );

    expect(explanation.narrative).toBeUndefined();
    expect(explanation.narrativeOmittedReason).toBe('LLM_TIMEOUT');
  });

  it('builds the prompt from the template and bounds output tokens by configuration', () => {
    const explanation = buildExplanation({
      verdict: verdict(),
      contract: contract(),
      cfg: CFG,
      components: evidence(),
    });

    const roomy = buildNarrativePrompt(explanation, { ...CFG, llmMaxOutputTokens: 100_000 });
    expect(roomy.maxOutputTokens).toBe(NARRATIVE_MAX_OUTPUT_TOKENS);
    expect(roomy.user).toContain(explanation.template);
    expect(roomy.user).toContain('Suggested corrections:');

    const tight = buildNarrativePrompt(explanation, { ...CFG, llmMaxOutputTokens: 50 });
    expect(tight.maxOutputTokens).toBe(50);
  });
});
