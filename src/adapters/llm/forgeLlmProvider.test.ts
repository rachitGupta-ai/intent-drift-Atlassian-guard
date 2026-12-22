/**
 * Sanity tests for the `FORGE_LLM` coverage provider (Req 6.1, 6.3, 6.4, 6.5, 6.7).
 *
 * The provider is the app's only outbound dependency on a judgement, so these tests are mostly
 * about what it does when that judgement does not arrive. Each failure mode has to come back as a
 * `CoverageFailure` carrying the Reason_Code the fallback chain classifies on — and, critically,
 * carrying *no assessments*: a fabricated `ADDRESSED` would lower the Criteria_Coverage score and
 * could turn a BLOCK into an ASK.
 *
 * `@forge/llm` is mocked, so no test makes a real call. Spend is real: the tests drive the actual
 * `LlmSpendGuard` over an in-memory counter store, and assert on the resulting bucket, because
 * reserve/reconcile correctness is the part a stub would quietly hide. Time is a counter the test
 * advances by hand, as in `deadline.test.ts`.
 *
 * Task 13.2 covers the exhaustive unit suite; this file pins the contract the chain depends on.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/llm', () => ({
  chat: vi.fn(),
  list: vi.fn(),
  stream: vi.fn(),
}));

import { chat as mockedChat, list as mockedList } from '@forge/llm';

import {
  assessCoverage,
  buildCoverageInput,
  criteriaIds,
  type LlmCoveragePayload,
} from '../../core/coverage/criteriaCoverage';
import { createCoverageProviderRegistry } from '../../core/coverage/registry';
import type { CoverageContext, CoverageInput, CoverageOutcome } from '../../core/coverage/types';
import { defaultConfiguration } from '../../core/config';
import { createDeadline, type Clock, type Deadline } from '../../core/deadline';
import {
  cost,
  createInMemoryCounterStore,
  createLlmSpendGuard,
  spendBucketKey,
  type CounterStore,
  type InMemoryCounterStore,
  type LlmSpendGuard,
  type RateTable,
} from '../../core/spend/spendGuard';
import type { DriftConfiguration } from '../../core/types';
import {
  COVERAGE_SYSTEM_PROMPT,
  RATE_FAILURE_CACHE_MS,
  TRUNCATION_MARKER,
  buildForgeLlmPrompt,
  createForgeLlmCoverageProvider,
  createForgeLlmRateLoader,
  fairAllowance,
  parseCoverageResponse,
  registerForgeLlmCoverageProvider,
  responseText,
  stripCodeFence,
  systemTimer,
  truncateToTokens,
  type DeadlineTimer,
  type ForgeLlmChatPrompt,
  type ForgeLlmChatResponse,
  type ForgeLlmClient,
} from './forgeLlmProvider';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CTX: CoverageContext = {
  installationId: 'install-1',
  environment: 'development',
  eventTimestamp: '2026-03-01T12:00:00.000Z',
};

const BUDGET_MS = 10_000;

/** A clock the test drives; nothing here reads a real millisecond. */
const manualClock = (): { clock: Clock; advance: (ms: number) => void } => {
  let now = 1_000;
  return {
    clock: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
};

/** A deadline with time left, plus the lever that spends it. */
const openDeadline = (
  budgetMs = BUDGET_MS,
): { deadline: Deadline; advance: (ms: number) => void } => {
  const { clock, advance } = manualClock();
  return { deadline: createDeadline(clock(), budgetMs, clock), advance };
};

/** The deadline never fires, so a scripted reply always wins the race. */
const neverTimer: DeadlineTimer = () => ({
  elapsed: new Promise<void>(() => {}),
  cancel: () => {},
});

/** The deadline fires at once, so a call that does not answer immediately times out. */
const immediateTimer: DeadlineTimer = () => ({
  elapsed: Promise.resolve(),
  cancel: () => {},
});

const input = (overrides: Partial<CoverageInput> = {}): CoverageInput => ({
  criteria: [
    { id: 'AC-1', text: 'the refund webhook is retried on a 5xx' },
    { id: 'AC-2', text: 'the order is marked cancelled' },
  ],
  changedPaths: ['src/payment/refundWebhook.ts'],
  diffSummary: 'retry the refund webhook',
  commitMessages: ['fix refund retry'],
  declaredAreas: [],
  ...overrides,
});

/** A well-formed reply for the default fixture. */
const okResponse = (
  assessments: Record<string, string> = { 'AC-1': 'ADDRESSED', 'AC-2': 'NOT_ADDRESSED' },
  usage?: ForgeLlmChatResponse['usage'],
): ForgeLlmChatResponse => ({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(assessments) } }],
  ...(usage === undefined ? {} : { usage }),
});

/** A reply whose body is the given raw text. */
const rawResponse = (content: unknown): ForgeLlmChatResponse => ({
  choices: [{ finish_reason: 'stop', message: { content } }],
});

/** A client that answers every call with one scripted outcome, and records what it was sent. */
const scriptedClient = (
  reply: ForgeLlmChatResponse | Error | 'NEVER',
): ForgeLlmClient & { prompts: ForgeLlmChatPrompt[] } => {
  const prompts: ForgeLlmChatPrompt[] = [];
  return {
    prompts,
    chat: (prompt: ForgeLlmChatPrompt): Promise<ForgeLlmChatResponse> => {
      prompts.push(prompt);
      if (reply === 'NEVER') {
        return new Promise<ForgeLlmChatResponse>(() => {});
      }
      return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
    },
    list: () => Promise.resolve({ models: [] }),
  };
};

/** A real spend guard over an in-memory bucket store, so reserve/reconcile really happens. */
const spendHarness = (
  cfg: DriftConfiguration,
  options: { store?: CounterStore; backing?: InMemoryCounterStore } = {},
): { guard: LlmSpendGuard; store: InMemoryCounterStore } => {
  const backing = options.backing ?? createInMemoryCounterStore();
  let counter = 0;
  const guard = createLlmSpendGuard({
    store: options.store ?? backing,
    cfg,
    rates: (): RateTable => ({ rates: cfg.llmStaticRates, source: 'STATIC' }),
    newReservationId: () => `res-${(counter += 1)}`,
  });
  return { guard, store: backing };
};

/** The month bucket the fixture context lands in, or undefined when nothing touched it. */
const spendBucketOf = (store: InMemoryCounterStore) => {
  const key = spendBucketKey(CTX.environment, CTX.eventTimestamp);
  expect(key).not.toBeNull();
  return store.snapshot()[key as string];
};

/** The worst case the guard reserves for one default-fixture call. */
const worstCaseUsd = (cfg: DriftConfiguration, model: string): number => {
  const usd = cost(model, cfg.llmMaxInputTokens, cfg.llmMaxOutputTokens, cfg.llmStaticRates);
  expect(usd).not.toBeNull();
  return usd as number;
};

/** The provider under test, wired to a scripted client and a real spend guard. */
const providerFor = (
  reply: ForgeLlmChatResponse | Error | 'NEVER',
  options: {
    cfg?: Partial<DriftConfiguration>;
    timer?: DeadlineTimer;
    store?: CounterStore;
    backing?: InMemoryCounterStore;
  } = {},
) => {
  const cfg: DriftConfiguration = { ...defaultConfiguration(), ...options.cfg };
  const client = scriptedClient(reply);
  const { guard, store } = spendHarness(cfg, { store: options.store, backing: options.backing });
  const provider = createForgeLlmCoverageProvider(cfg, {
    spendGuard: guard,
    client,
    timer: options.timer ?? neverTimer,
  });
  return { cfg, client, provider, store };
};

/** The user-message body of the one prompt that was sent. */
const sentPayload = (prompts: readonly ForgeLlmChatPrompt[]): LlmCoveragePayload => {
  expect(prompts).toHaveLength(1);
  const body = prompts[0]?.messages.find((message) => message.role === 'user')?.content ?? '';
  return JSON.parse(body) as LlmCoveragePayload;
};

/* -------------------------------------------------------------------------- */
/* A well-formed reply                                                        */
/* -------------------------------------------------------------------------- */

describe('createForgeLlmCoverageProvider: a well-formed reply', () => {
  it('parses the assessments and reports the provider, model, and usage', async () => {
    const { provider, client } = providerFor(
      okResponse({ 'AC-1': 'ADDRESSED', 'AC-2': 'PARTIAL' }, {
        input_tokens: 312,
        output_tokens: 24,
      }),
    );
    const { deadline } = openDeadline();

    const outcome = await provider.assess(input(), deadline, CTX);

    expect(outcome).toEqual({
      ok: true,
      assessments: { 'AC-1': 'ADDRESSED', 'AC-2': 'PARTIAL' },
      provider: 'FORGE_LLM',
      model: 'claude-haiku-5-5',
      usage: { inputTokens: 312, outputTokens: 24 },
    });
    expect(client.prompts).toHaveLength(1);
  });

  it('sends the configured output cap, temperature 0, and the selected model', async () => {
    const { provider, client, cfg } = providerFor(okResponse());
    const { deadline } = openDeadline();

    await provider.assess(input(), deadline, CTX);

    expect(client.prompts[0]).toMatchObject({
      model: cfg.forgeLlmDefaultModel,
      temperature: 0,
      max_completion_tokens: cfg.llmMaxOutputTokens,
    });
  });

  it('escalates to the stronger model by the core rule, not its own', async () => {
    const criteria = Array.from({ length: 9 }, (_unused, index) => ({
      id: `AC-${index + 1}`,
      text: 'the handler retries',
    }));
    const assessments = Object.fromEntries(criteria.map((c) => [c.id, 'ADDRESSED']));
    const { provider, client, cfg } = providerFor(okResponse(assessments));
    const { deadline } = openDeadline();

    const outcome = await provider.assess(input({ criteria }), deadline, CTX);

    expect(outcome.ok).toBe(true);
    expect(client.prompts[0]?.model).toBe(cfg.forgeLlmEscalationModel);
  });

  it('reconciles the reported usage, leaving no outstanding reservation', async () => {
    const { provider, store, cfg } = providerFor(
      okResponse({ 'AC-1': 'ADDRESSED', 'AC-2': 'ADDRESSED' }, {
        input_tokens: 400,
        output_tokens: 50,
      }),
    );
    const { deadline } = openDeadline();

    await provider.assess(input(), deadline, CTX);

    const bucket = spendBucketOf(store);
    expect(bucket?.reservations).toEqual([]);
    expect(bucket?.spentUsd).toBe(cost('claude-haiku-5-5', 400, 50, cfg.llmStaticRates));
    expect(bucket?.spentUsd).toBeGreaterThan(0);
  });

  it('charges the worst case when the reply reports no usage', async () => {
    const { provider, store, cfg } = providerFor(okResponse());
    const { deadline } = openDeadline();

    const outcome = await provider.assess(input(), deadline, CTX);

    expect(outcome.ok).toBe(true);
    expect(outcome.ok && outcome.usage).toBeUndefined();
    const bucket = spendBucketOf(store);
    expect(bucket?.reservations).toEqual([]);
    expect(bucket?.spentUsd).toBe(worstCaseUsd(cfg, 'claude-haiku-5-5'));
  });

  it('uses the @forge/llm SDK when no client is injected', async () => {
    vi.mocked(mockedChat).mockResolvedValue(
      okResponse() as unknown as Awaited<ReturnType<typeof mockedChat>>,
    );
    const cfg = defaultConfiguration();
    const { guard } = spendHarness(cfg);
    const provider = createForgeLlmCoverageProvider(cfg, { spendGuard: guard, timer: neverTimer });
    const { deadline } = openDeadline();

    const outcome = await provider.assess(input(), deadline, CTX);

    expect(outcome.ok).toBe(true);
    expect(mockedChat).toHaveBeenCalledTimes(1);
    expect(vi.mocked(mockedChat).mock.calls[0]?.[0]).toMatchObject({
      model: 'claude-haiku-5-5',
      temperature: 0,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Schema violations (Req 6.3)                                                */
/* -------------------------------------------------------------------------- */

describe('createForgeLlmCoverageProvider: unusable replies', () => {
  const expectInvalid = async (reply: ForgeLlmChatResponse | Error): Promise<CoverageOutcome> => {
    const { provider } = providerFor(reply);
    const { deadline } = openDeadline();
    const outcome = await provider.assess(input(), deadline, CTX);
    expect(outcome).toEqual({ ok: false, reason: 'LLM_INVALID_RESPONSE' });
    return outcome;
  };

  it('reports LLM_INVALID_RESPONSE for malformed JSON', async () => {
    await expectInvalid(rawResponse('{"AC-1": "ADDRESSED"'));
  });

  it('reports LLM_INVALID_RESPONSE for prose instead of JSON', async () => {
    await expectInvalid(rawResponse('Both criteria look addressed to me.'));
  });

  it('reports LLM_INVALID_RESPONSE when a criterion id is missing', async () => {
    await expectInvalid(okResponse({ 'AC-1': 'ADDRESSED' }));
  });

  it('reports LLM_INVALID_RESPONSE for an extra, hallucinated id', async () => {
    await expectInvalid(
      okResponse({ 'AC-1': 'ADDRESSED', 'AC-2': 'ADDRESSED', 'AC-9': 'ADDRESSED' }),
    );
  });

  it('reports LLM_INVALID_RESPONSE for a value outside the enum', async () => {
    await expectInvalid(okResponse({ 'AC-1': 'addressed', 'AC-2': 'ADDRESSED' }));
  });

  it('reports LLM_INVALID_RESPONSE for a JSON array', async () => {
    await expectInvalid(rawResponse('["ADDRESSED","ADDRESSED"]'));
  });

  it('reports LLM_INVALID_RESPONSE when the SDK rejects, rather than throwing', async () => {
    await expectInvalid(new Error('forge llm 503'));
  });

  it('charges the call it made even when the reply was unusable', async () => {
    const { provider, store, cfg } = providerFor(rawResponse('not json'));
    const { deadline } = openDeadline();

    await provider.assess(input(), deadline, CTX);

    const bucket = spendBucketOf(store);
    expect(bucket?.reservations).toEqual([]);
    expect(bucket?.spentUsd).toBe(worstCaseUsd(cfg, 'claude-haiku-5-5'));
  });
});

/* -------------------------------------------------------------------------- */
/* Deadline (Req 6.4)                                                         */
/* -------------------------------------------------------------------------- */

describe('createForgeLlmCoverageProvider: the deadline', () => {
  it('reports LLM_TIMEOUT when the call outlives the allotment', async () => {
    const { provider, store, cfg } = providerFor('NEVER', { timer: immediateTimer });
    const { deadline } = openDeadline();

    const outcome = await provider.assess(input(), deadline, CTX);

    expect(outcome).toEqual({ ok: false, reason: 'LLM_TIMEOUT' });
    // Sent but unreconcilable: a timed-out call may still be billed, so the worst case stands.
    const bucket = spendBucketOf(store);
    expect(bucket?.reservations).toEqual([]);
    expect(bucket?.spentUsd).toBe(worstCaseUsd(cfg, 'claude-haiku-5-5'));
  });

  it('spends nothing when the allotment is already gone on arrival', async () => {
    const { provider, client, store } = providerFor(okResponse());
    const { deadline, advance } = openDeadline();
    advance(BUDGET_MS + 1);

    const outcome = await provider.assess(input(), deadline, CTX);

    expect(outcome).toEqual({ ok: false, reason: 'LLM_TIMEOUT' });
    expect(client.prompts).toEqual([]);
    expect(spendBucketOf(store)).toBeUndefined();
  });

  it('releases the reservation when time runs out while reserving', async () => {
    const backing = createInMemoryCounterStore();
    const { deadline, advance } = openDeadline();
    const slowStore: CounterStore = {
      reserve: async (request) => {
        advance(BUDGET_MS + 1);
        return backing.reserve(request);
      },
      reconcile: (request) => backing.reconcile(request),
      read: (request) => backing.read(request),
    };
    const { provider, client } = providerFor(okResponse(), { store: slowStore, backing });

    const outcome = await provider.assess(input(), deadline, CTX);

    expect(outcome).toEqual({ ok: false, reason: 'LLM_TIMEOUT' });
    expect(client.prompts).toEqual([]);
    const bucket = spendBucketOf(backing);
    expect(bucket?.reservations).toEqual([]);
    expect(bucket?.spentUsd).toBe(0);
  });

  it('treats an absent deadline as no time left', async () => {
    const { provider, client } = providerFor(okResponse());

    const outcome = await provider.assess(input(), undefined as unknown as Deadline, CTX);

    expect(outcome).toEqual({ ok: false, reason: 'LLM_TIMEOUT' });
    expect(client.prompts).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Disabled and spend refusals (Req 6.5)                                      */
/* -------------------------------------------------------------------------- */

describe('createForgeLlmCoverageProvider: gates before the call', () => {
  it('reports LLM_DISABLED without reserving or calling', async () => {
    const { provider, client, store } = providerFor(okResponse(), {
      cfg: { llmEnabled: false },
    });
    const { deadline } = openDeadline();

    const outcome = await provider.assess(input(), deadline, CTX);

    expect(outcome).toEqual({ ok: false, reason: 'LLM_DISABLED' });
    expect(client.prompts).toEqual([]);
    expect(spendBucketOf(store)).toBeUndefined();
  });

  it('reports LLM_BUDGET_EXHAUSTED when the monthly budget refuses the call', async () => {
    const { provider, client } = providerFor(okResponse(), { cfg: { llmMonthlyBudgetUsd: 0 } });
    const { deadline } = openDeadline();

    const outcome = await provider.assess(input(), deadline, CTX);

    expect(outcome).toEqual({ ok: false, reason: 'LLM_BUDGET_EXHAUSTED' });
    expect(client.prompts).toEqual([]);
  });

  it('reports LLM_DAILY_CAP when the per-installation cap refuses the call', async () => {
    const { provider, client, store } = providerFor(okResponse(), {
      cfg: { llmDailyCallCapPerInstall: 0 },
    });
    const { deadline } = openDeadline();

    const outcome = await provider.assess(input(), deadline, CTX);

    expect(outcome).toEqual({ ok: false, reason: 'LLM_DAILY_CAP' });
    expect(client.prompts).toEqual([]);
    // The money reservation taken before the cap check must not survive the refusal.
    expect(spendBucketOf(store)?.reservations ?? []).toEqual([]);
  });

  it('answers an empty criteria list without reserving or calling', async () => {
    const { provider, client, store } = providerFor(okResponse());
    const { deadline } = openDeadline();

    const outcome = await provider.assess(input({ criteria: [] }), deadline, CTX);

    expect(outcome).toEqual({ ok: true, assessments: {}, provider: 'FORGE_LLM' });
    expect(client.prompts).toEqual([]);
    expect(spendBucketOf(store)).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* Nothing is ever fabricated                                                 */
/* -------------------------------------------------------------------------- */

describe('createForgeLlmCoverageProvider: no fabricated assessments', () => {
  const FAILURE_REPLIES: readonly (ForgeLlmChatResponse | Error | 'NEVER')[] = [
    rawResponse('{"AC-1": "ADDRESSED"'),
    rawResponse('Both look fine'),
    rawResponse(null),
    rawResponse('{}'),
    okResponse({ 'AC-1': 'ADDRESSED' }),
    okResponse({ 'AC-1': 'ADDRESSED', 'AC-2': 'ADDRESSED', 'AC-3': 'ADDRESSED' }),
    okResponse({ 'AC-1': 'MAYBE', 'AC-2': 'ADDRESSED' }),
    new Error('boom'),
  ];

  it('never returns assessments on any failure mode', async () => {
    for (const reply of FAILURE_REPLIES) {
      const { provider } = providerFor(reply);
      const { deadline } = openDeadline();

      const outcome = await provider.assess(input(), deadline, CTX);

      expect(outcome.ok).toBe(false);
      expect('assessments' in outcome).toBe(false);
      expect(outcome.ok === false && outcome.reason).toBeTruthy();
    }
  });

  it('never returns assessments on a timeout, a refusal, or a disabled provider', async () => {
    const cases: { reply: 'NEVER' | ForgeLlmChatResponse; options: Parameters<typeof providerFor>[1] }[] =
      [
        { reply: 'NEVER', options: { timer: immediateTimer } },
        { reply: okResponse(), options: { cfg: { llmMonthlyBudgetUsd: 0 } } },
        { reply: okResponse(), options: { cfg: { llmDailyCallCapPerInstall: 0 } } },
        { reply: okResponse(), options: { cfg: { llmEnabled: false } } },
      ];

    for (const { reply, options } of cases) {
      const { provider } = providerFor(reply, options);
      const { deadline } = openDeadline();

      const outcome = await provider.assess(input(), deadline, CTX);

      expect(outcome.ok).toBe(false);
      expect('assessments' in outcome).toBe(false);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* The payload carries no secrets (Req 6.7, 22.5)                             */
/* -------------------------------------------------------------------------- */

describe('createForgeLlmCoverageProvider: what leaves the app', () => {
  const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';
  const SECRET_INPUT = buildCoverageInput(
    {
      contentHash: 'a'.repeat(64),
      acceptanceCriteria: [
        { id: 'AC-1', text: `the webhook uses api_key=${AWS_KEY}`, sourceRef: 'jira:PAY-1' },
        { id: 'AC-2', text: 'the order is cancelled', sourceRef: 'jira:PAY-1' },
      ],
      declaredAreas: [
        { kind: 'PATH_GLOB', value: 'declared-area-marker/**', sourceRef: 'jira:PAY-1' },
      ],
    },
    {
      changeSetHash: 'b'.repeat(64),
      changedPaths: ['src/payment/refundWebhook.ts'],
      diffSummary: `rotate credentials: ${AWS_KEY} and password=hunter2`,
      commitMessages: ['commit-marker: set DB_PASSWORD=hunter2'],
    },
  );

  it('sends only criteria, changed paths, and the diff summary', async () => {
    const { provider, client } = providerFor(okResponse());
    const { deadline } = openDeadline();

    await provider.assess(SECRET_INPUT, deadline, CTX);

    expect(Object.keys(sentPayload(client.prompts)).sort()).toEqual([
      'changedPaths',
      'criteria',
      'diffSummary',
    ]);
  });

  it('carries no secret value, commit message, or declared area in the prompt', async () => {
    const { provider, client } = providerFor(okResponse());
    const { deadline } = openDeadline();

    await provider.assess(SECRET_INPUT, deadline, CTX);

    const prompt = JSON.stringify(client.prompts[0]);
    expect(prompt).not.toContain(AWS_KEY);
    expect(prompt).not.toContain('hunter2');
    expect(prompt).not.toContain('commit-marker');
    expect(prompt).not.toContain('declared-area-marker');
    expect(prompt).toContain('[REDACTED:');
    // The parts that must survive: the criterion ids the reply is keyed by, and the paths.
    expect(prompt).toContain('AC-1');
    expect(prompt).toContain('src/payment/refundWebhook.ts');
  });

  it('asks about exactly the criterion ids the chain will validate against', async () => {
    const { provider, client } = providerFor(okResponse());
    const { deadline } = openDeadline();

    await provider.assess(SECRET_INPUT, deadline, CTX);

    const ids = criteriaIds(SECRET_INPUT);
    expect(sentPayload(client.prompts).criteria.map((criterion) => criterion.id)).toEqual([...ids]);
    const system = client.prompts[0]?.messages.find((m) => m.role === 'system')?.content ?? '';
    expect(system).toContain(COVERAGE_SYSTEM_PROMPT);
    for (const id of ids) {
      expect(system).toContain(id);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Prompt construction and truncation                                         */
/* -------------------------------------------------------------------------- */

describe('buildForgeLlmPrompt', () => {
  const payload = (overrides: Partial<LlmCoveragePayload> = {}): LlmCoveragePayload => ({
    criteria: [
      { id: 'AC-1', text: 'short' },
      { id: 'AC-2', text: 'also short' },
    ],
    changedPaths: ['src/a.ts', 'src/b.ts'],
    diffSummary: 'a summary',
    ...overrides,
  });

  it('leaves a small payload untouched', () => {
    const built = buildForgeLlmPrompt(payload(), ['AC-1', 'AC-2'], 'claude-haiku-5-5', {
      ...defaultConfiguration(),
    });

    expect(built.truncated).toBe(false);
    const body = built.prompt.messages.find((m) => m.role === 'user')?.content ?? '';
    expect(JSON.parse(body)).toEqual(payload());
  });

  it('truncates an oversized diff summary and keeps every criterion id', () => {
    const built = buildForgeLlmPrompt(
      payload({ diffSummary: 'x'.repeat(40_000) }),
      ['AC-1', 'AC-2'],
      'claude-haiku-5-5',
      { ...defaultConfiguration(), llmMaxInputTokens: 400 },
    );

    expect(built.truncated).toBe(true);
    const body = built.prompt.messages.find((m) => m.role === 'user')?.content ?? '';
    const sent = JSON.parse(body) as LlmCoveragePayload;
    expect(sent.criteria.map((criterion) => criterion.id)).toEqual(['AC-1', 'AC-2']);
    expect(sent.diffSummary.length).toBeLessThan(40_000);
    expect(sent.diffSummary).toContain(TRUNCATION_MARKER.trim());
    expect(built.inputTokens).toBeLessThanOrEqual(400);
  });

  it('keeps criterion ids even when they alone exceed the input budget', () => {
    const many = Array.from({ length: 40 }, (_unused, index) => ({
      id: `AC-${index + 1}`,
      text: 'some criterion text that will not survive',
    }));
    const built = buildForgeLlmPrompt(
      payload({ criteria: many }),
      many.map((criterion) => criterion.id),
      'claude-haiku-5-5',
      { ...defaultConfiguration(), llmMaxInputTokens: 10 },
    );

    const body = built.prompt.messages.find((m) => m.role === 'user')?.content ?? '';
    const sent = JSON.parse(body) as LlmCoveragePayload;
    expect(sent.criteria.map((criterion) => criterion.id)).toEqual(
      many.map((criterion) => criterion.id),
    );
    expect(sent.criteria.every((criterion) => criterion.text === '')).toBe(true);
  });

  it('drops changed paths whole rather than cutting one in half', () => {
    const built = buildForgeLlmPrompt(
      payload({
        changedPaths: Array.from({ length: 200 }, (_unused, i) => `src/module-${i}/handler.ts`),
      }),
      ['AC-1', 'AC-2'],
      'claude-haiku-5-5',
      { ...defaultConfiguration(), llmMaxInputTokens: 300 },
    );

    const body = built.prompt.messages.find((m) => m.role === 'user')?.content ?? '';
    const sent = JSON.parse(body) as LlmCoveragePayload;
    expect(sent.changedPaths.length).toBeLessThan(200);
    for (const path of sent.changedPaths) {
      expect(path).toMatch(/^src\/module-\d+\/handler\.ts$/);
    }
  });
});

describe('truncateToTokens', () => {
  it('returns short text unchanged', () => {
    expect(truncateToTokens('hello', 100)).toBe('hello');
  });

  it('marks what it cut and respects the budget', () => {
    const truncated = truncateToTokens('y'.repeat(1_000), 20);
    expect(truncated.length).toBeLessThan(1_000);
    expect(truncated.endsWith(TRUNCATION_MARKER)).toBe(true);
  });

  it('returns nothing for a zero budget', () => {
    expect(truncateToTokens('anything', 0)).toBe('');
  });

  it('never splits a multi-byte character', () => {
    const truncated = truncateToTokens('😀'.repeat(50), 12);
    const body = truncated.slice(0, truncated.length - TRUNCATION_MARKER.length);

    expect([...body]).toEqual(Array.from({ length: body.length / 2 }, () => '😀'));
    expect(truncated).not.toContain('\uFFFD');
    expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(12 * 4);
  });
});

describe('fairAllowance', () => {
  it('reports Infinity when everything fits', () => {
    expect(fairAllowance([1, 2, 3], 100)).toBe(Number.POSITIVE_INFINITY);
  });

  it('shares the budget so one large item does not starve the rest', () => {
    // 10 + min(500, a) + min(500, a) <= 30  =>  a = 10
    expect(fairAllowance([10, 500, 500], 30)).toBe(10);
  });

  it('is zero when there is nothing to share', () => {
    expect(fairAllowance([5, 5], 0)).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Response parsing                                                           */
/* -------------------------------------------------------------------------- */

describe('parseCoverageResponse', () => {
  const IDS = ['AC-1', 'AC-2'] as const;

  it('accepts exactly the asked ids with enum values', () => {
    expect(parseCoverageResponse('{"AC-1":"ADDRESSED","AC-2":"PARTIAL"}', IDS)).toEqual({
      'AC-1': 'ADDRESSED',
      'AC-2': 'PARTIAL',
    });
  });

  it('unwraps a markdown fence', () => {
    expect(
      parseCoverageResponse('```json\n{"AC-1":"ADDRESSED","AC-2":"ADDRESSED"}\n```', IDS),
    ).toEqual({ 'AC-1': 'ADDRESSED', 'AC-2': 'ADDRESSED' });
  });

  it('rejects a missing id, an extra id, a bad value, and a non-object', () => {
    expect(parseCoverageResponse('{"AC-1":"ADDRESSED"}', IDS)).toBeNull();
    expect(
      parseCoverageResponse('{"AC-1":"ADDRESSED","AC-2":"ADDRESSED","AC-3":"ADDRESSED"}', IDS),
    ).toBeNull();
    expect(parseCoverageResponse('{"AC-1":"YES","AC-2":"ADDRESSED"}', IDS)).toBeNull();
    expect(parseCoverageResponse('[1,2]', IDS)).toBeNull();
    expect(parseCoverageResponse('null', IDS)).toBeNull();
    expect(parseCoverageResponse('', IDS)).toBeNull();
    expect(parseCoverageResponse(null, IDS)).toBeNull();
  });

  it('rejects a swap of one asked id for one unasked id of the same count', () => {
    expect(parseCoverageResponse('{"AC-1":"ADDRESSED","AC-7":"ADDRESSED"}', IDS)).toBeNull();
  });
});

describe('responseText and stripCodeFence', () => {
  it('reads a string content', () => {
    expect(responseText(rawResponse('hello'))).toBe('hello');
  });

  it('joins text parts in order', () => {
    expect(responseText(rawResponse([{ type: 'text', text: '{"a":' }, { type: 'text', text: '1}' }])))
      .toBe('{"a":1}');
  });

  it('reports no text for an empty or unusable reply', () => {
    expect(responseText({ choices: [] })).toBeNull();
    expect(responseText(rawResponse(42))).toBeNull();
    expect(responseText(undefined)).toBeNull();
  });

  it('leaves unfenced text alone', () => {
    expect(stripCodeFence('  {"a":1}  ')).toBe('{"a":1}');
  });
});

/* -------------------------------------------------------------------------- */
/* Rate loader (Req 6.5)                                                      */
/* -------------------------------------------------------------------------- */

describe('createForgeLlmRateLoader', () => {
  const listing = {
    models: [
      {
        model: 'claude-haiku-5-5',
        status: 'active',
        pricing: { inputCreditsPerMillionTokens: 6, outputCreditsPerMillionTokens: 7 },
      },
    ],
  };

  const loaderHarness = (
    list: () => Promise<typeof listing>,
    cfg: DriftConfiguration = defaultConfiguration(),
  ) => {
    const { clock, advance } = manualClock();
    let calls = 0;
    const client: ForgeLlmClient = {
      chat: () => Promise.reject(new Error('not used')),
      list: () => {
        calls += 1;
        return list();
      },
    };
    return { load: createForgeLlmRateLoader(cfg, { client, clock }), advance, calls: () => calls };
  };

  it('reads live pricing from list()', async () => {
    const { load } = loaderHarness(() => Promise.resolve(listing));

    await expect(load()).resolves.toEqual({
      rates: { 'claude-haiku-5-5': { inCreditsPer1M: 6, outCreditsPer1M: 7 } },
      source: 'LIVE',
    });
  });

  it('caches live pricing for llmRateCacheTtlMs', async () => {
    const cfg = { ...defaultConfiguration(), llmRateCacheTtlMs: 1_000 };
    const { load, advance, calls } = loaderHarness(() => Promise.resolve(listing), cfg);

    await load();
    await load();
    expect(calls()).toBe(1);

    advance(1_001);
    await load();
    expect(calls()).toBe(2);
  });

  it('falls back to the configured static rates when list() fails', async () => {
    const cfg = defaultConfiguration();
    const { load } = loaderHarness(() => Promise.reject(new Error('503')), cfg);

    await expect(load()).resolves.toEqual({ rates: cfg.llmStaticRates, source: 'STATIC' });
  });

  it('falls back when list() returns nothing usable', async () => {
    const cfg = defaultConfiguration();
    const { load } = loaderHarness(
      () => Promise.resolve({ models: [] } as unknown as typeof listing),
      cfg,
    );

    await expect(load()).resolves.toMatchObject({ source: 'STATIC' });
  });

  it('retries live pricing soon after a failure instead of pinning the static table', async () => {
    const { load, advance, calls } = loaderHarness(() => Promise.reject(new Error('503')));

    await load();
    await load();
    expect(calls()).toBe(1);

    advance(RATE_FAILURE_CACHE_MS + 1);
    await load();
    expect(calls()).toBe(2);
  });

  it('reads the @forge/llm SDK when no client is injected', async () => {
    vi.mocked(mockedList).mockResolvedValue(
      listing as unknown as Awaited<ReturnType<typeof mockedList>>,
    );

    const load = createForgeLlmRateLoader(defaultConfiguration());

    await expect(load()).resolves.toMatchObject({ source: 'LIVE' });
    expect(mockedList).toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* Registration and the fallback chain                                        */
/* -------------------------------------------------------------------------- */

describe('registerForgeLlmCoverageProvider', () => {
  it('registers FORGE_LLM so a production registry resolves it without substituting', () => {
    const cfg = defaultConfiguration();
    const { guard } = spendHarness(cfg);
    const registry = createCoverageProviderRegistry({ environment: 'production' });

    expect(registerForgeLlmCoverageProvider(registry, { spendGuard: guard })).toBe(true);

    const resolution = registry.resolveFor(cfg);
    expect(resolution.substituted).toBe(false);
    expect(resolution.resolved).toBe('FORGE_LLM');
    expect(resolution.provider.kind).toBe('FORGE_LLM');
  });

  it('feeds a clean assessment through the chain with its provenance intact', async () => {
    const cfg = defaultConfiguration();
    const { guard } = spendHarness(cfg);
    const registry = createCoverageProviderRegistry({ environment: 'production' });
    registerForgeLlmCoverageProvider(registry, {
      spendGuard: guard,
      client: scriptedClient(okResponse({ 'AC-1': 'ADDRESSED', 'AC-2': 'PARTIAL' })),
      timer: neverTimer,
    });
    const { deadline } = openDeadline();

    const outcome = await assessCoverage(input(), cfg, deadline, CTX, registry);

    expect(outcome.ok).toBe(true);
    expect(outcome.ok && outcome.provider).toBe('FORGE_LLM');
    expect(outcome.ok && outcome.fallback).toBe(false);
    expect(outcome.ok && outcome.model).toBe('claude-haiku-5-5');
    expect(outcome.ok && outcome.assessments).toEqual({ 'AC-1': 'ADDRESSED', 'AC-2': 'PARTIAL' });
  });

  it('lets the chain fall back to DETERMINISTIC when the reply is unusable', async () => {
    const cfg = defaultConfiguration();
    const { guard } = spendHarness(cfg);
    const registry = createCoverageProviderRegistry({ environment: 'production' });
    registerForgeLlmCoverageProvider(registry, {
      spendGuard: guard,
      client: scriptedClient(rawResponse('{"AC-1": "ADDRESSED"')),
      timer: neverTimer,
    });
    const { deadline } = openDeadline();

    const outcome = await assessCoverage(input(), cfg, deadline, CTX, registry);

    expect(outcome.ok).toBe(true);
    expect(outcome.ok && outcome.provider).toBe('DETERMINISTIC');
    expect(outcome.ok && outcome.fallback).toBe(true);
    expect(outcome.ok && outcome.fallbackReason).toBe('LLM_INVALID_RESPONSE');
    expect(outcome.ok && outcome.reasonCodes).toEqual([
      'LLM_INVALID_RESPONSE',
      'COVERAGE_DETERMINISTIC_FALLBACK',
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* The default timer                                                          */
/* -------------------------------------------------------------------------- */

describe('systemTimer', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it('elapses, and can be cancelled without leaving a pending timer', async () => {
    const handle = systemTimer(0);
    await expect(handle.elapsed).resolves.toBeUndefined();
    expect(() => systemTimer(5_000).cancel()).not.toThrow();
  });
});
