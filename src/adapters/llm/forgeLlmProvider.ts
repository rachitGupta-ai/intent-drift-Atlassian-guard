/**
 * The `FORGE_LLM` coverage provider: Acceptance_Criteria coverage judged by a Claude model
 * reached through the `llm` module (Req 6.1, 6.3, 6.4, 6.5, 6.7).
 *
 * This is the one place in the app where a score depends on something outside it, and the whole
 * module is written around that fact. Three promises it makes to the fallback chain
 * (`src/core/coverage/criteriaCoverage.ts`), which is its only caller:
 *
 * 1. **It reports, it does not throw.** Every failure mode — a disabled provider, a refused
 *    reservation, an overrun deadline, a reply that is not JSON, a reply about the wrong
 *    criteria, an SDK rejection — comes back as a {@link CoverageFailure} carrying the
 *    Reason_Code the Verdict will cite. The chain wraps the call anyway, because a provider
 *    touching a platform SDK *can* throw; this one is written so that it does not have to.
 * 2. **It never invents an assessment.** There is no partial parse, no defaulting of an
 *    unanswered criterion, no "looks close enough" coercion of a value. A fabricated `ADDRESSED`
 *    would lower the Criteria_Coverage score, which lowers the composite Drift_Score, which can
 *    turn a BLOCK into an ASK — so on any doubt the provider declines and the chain falls back to
 *    the DETERMINISTIC floor, which is floored in turn against the coverage-EXCLUDED composite
 *    (design, "Fallback floor"). Degrading can only make a Verdict stricter.
 * 3. **It spends only what was reserved.** `LlmSpendGuard.reserve` runs before the call and
 *    `reconcile` after it, always, on every branch: actual token usage when the model reported
 *    it, {@link WORST_CASE} when the request was sent but the usage is unknown (a timed-out call
 *    may still be billed), and a release when the request never left the app (Req 6.5).
 *
 * ## The order of the gates, and why
 *
 * ```
 * llmEnabled false            -> LLM_DISABLED            (no reservation, no call)
 * no criteria to assess       -> ok, empty assessments    (no reservation, no call)
 * deadline already spent      -> LLM_TIMEOUT              (no reservation, no call)
 * reserve refused             -> LLM_BUDGET_EXHAUSTED | LLM_DAILY_CAP   (no call)
 * deadline spent while reserving -> LLM_TIMEOUT           (reservation released)
 * chat raced against deadline -> LLM_TIMEOUT              (charged WORST_CASE)
 * chat rejected               -> LLM_INVALID_RESPONSE     (charged WORST_CASE)
 * reply unparseable / off-schema -> LLM_INVALID_RESPONSE  (charged actual usage)
 * otherwise                   -> ok, assessments          (charged actual usage)
 * ```
 *
 * The cheap gates come first so that a disabled provider, an empty contract, or an exhausted
 * budget costs nothing — not a storage write, not a token. The deadline is re-checked *after* the
 * reservation because reserving touches storage, and a request that has run out of time between
 * the two must release its hold rather than start a call it cannot wait for.
 *
 * ## What leaves the app
 *
 * Only {@link buildLlmPayload}'s three fields — criteria text, changed paths, diff summary —
 * plus the fixed instruction scaffolding (Req 6.7, 22.5). Commit messages and Declared_Areas stay
 * behind for the DETERMINISTIC provider; the raw diff never existed in the app at all (Req 22.3).
 * The payload is redacted by `buildCoverageInput` on the way in and by `buildLlmPayload` again on
 * the way out, so a caller that hand-assembled a `CoverageInput` cannot skip the filter.
 *
 * The prompt is then truncated to `llmMaxInputTokens` (see {@link truncatePayload}). Criterion
 * **ids** are never truncated or dropped: the reply has to be keyed by exactly the asked ids, so
 * dropping one would guarantee an `LLM_INVALID_RESPONSE` on a prompt the app had deliberately
 * made invalid.
 *
 * ## Determinism, where it is available
 *
 * Model selection is `selectModel` from the core — the provider does not re-decide it, because
 * the same id is part of the coverage cache key and is recorded on the Verdict for replay
 * (Req 6.6, 18.5). The prompt is assembled from sorted, deduplicated input, so a permutation of
 * `changedPaths` produces a byte-identical prompt. `temperature` is 0. None of that makes a
 * remote model deterministic, which is exactly why the recorded Verdict carries the provider and
 * model that produced the score and why replay recomputes from the recorded component scores
 * rather than by calling here again.
 *
 * This is the adapter layer, so the `src/core/` purity lint does not apply: the clock, the timer,
 * and `@forge/llm` are all reached from here. They are nonetheless injectable
 * ({@link ForgeLlmProviderDeps}), so the tests drive a counter instead of a clock and no test
 * makes a real call or spends a real cent.
 */

import { chat as forgeChat, list as forgeList } from '@forge/llm';

import {
  buildLlmPayload,
  criteriaIds,
  type LlmCoveragePayload,
} from '../../core/coverage/criteriaCoverage';
import { estimateTokens, selectModel } from '../../core/coverage/modelSelect';
import type { CoverageProviderFactory, CoverageProviderRegistry } from '../../core/coverage/registry';
import type {
  CoverageAssessments,
  CoverageContext,
  CoverageFailure,
  CoverageInput,
  CoverageOutcome,
  CoverageProvider,
  CoverageSuccess,
  CoverageUsage,
} from '../../core/coverage/types';
import type { Deadline } from '../../core/deadline';
import { defaultConfiguration } from '../../core/config';
import type { SecretPattern } from '../../core/redact';
import {
  WORST_CASE,
  staticRateTable,
  type GrantedReservation,
  type LlmSpendGuard,
  type RateTable,
  type RateTableSource,
  type ReconcileUsage,
} from '../../core/spend/spendGuard';
import {
  ASSESSMENTS,
  type AcceptanceCriterion,
  type Assessment,
  type DriftConfiguration,
  type ModelRate,
  type ReasonCode,
} from '../../core/types';

/* -------------------------------------------------------------------------- */
/* Kind and reason codes                                                      */
/* -------------------------------------------------------------------------- */

/** The {@link CoverageProvider.kind} this adapter implements, and its registry key. */
export const FORGE_LLM_PROVIDER_KIND = 'FORGE_LLM' as const;

/** The provider is switched off in configuration (Req 6.5). Checked before anything is spent. */
export const DISABLED_REASON: ReasonCode = 'LLM_DISABLED';

/** The allotment ran out before or during the call (Req 6.4). */
export const TIMEOUT_REASON: ReasonCode = 'LLM_TIMEOUT';

/**
 * The reply could not be used: not JSON, not an object, not keyed by exactly the asked criterion
 * ids, or carrying a value outside the Assessment enum (Req 6.3). Also the catch-all for an SDK
 * rejection, matching the design's `catch -> LLM_INVALID_RESPONSE`.
 */
export const INVALID_RESPONSE_REASON: ReasonCode = 'LLM_INVALID_RESPONSE';

/* -------------------------------------------------------------------------- */
/* The `@forge/llm` surface this adapter uses                                 */
/* -------------------------------------------------------------------------- */

/** A chat message. A two-member union rather than a widened `role`, so it narrows to `Message`. */
export type ForgeLlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string };

/** The `chat()` request this adapter sends. */
export interface ForgeLlmChatPrompt {
  model: string;
  messages: ForgeLlmMessage[];
  /** 0: the same prompt should vary as little as the platform allows. */
  temperature: number;
  /** `llmMaxOutputTokens` (design names it `max_tokens`; the SDK field is this one). */
  max_completion_tokens: number;
}

/**
 * The `chat()` reply, typed loosely on purpose.
 *
 * Every field is optional and `content` is `unknown`: this is a response from outside the app, so
 * the adapter validates rather than assumes. The SDK's own `ChatResponse` is assignable to it.
 */
export interface ForgeLlmChatResponse {
  choices?: readonly {
    finish_reason?: string;
    message?: { content?: unknown };
  }[];
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
}

/** The `list()` reply, from which live credit rates are read. */
export interface ForgeLlmModelListResponse {
  models?: readonly {
    model?: string;
    status?: string;
    pricing?: {
      inputCreditsPerMillionTokens?: number;
      outputCreditsPerMillionTokens?: number;
    };
  }[];
}

/**
 * The two `@forge/llm` calls this adapter makes. Injectable so tests need no platform runtime;
 * {@link defaultForgeLlmClient} is the real one.
 */
export interface ForgeLlmClient {
  chat(prompt: ForgeLlmChatPrompt): Promise<ForgeLlmChatResponse>;
  list(): Promise<ForgeLlmModelListResponse>;
}

/** The `@forge/llm` module functions, behind {@link ForgeLlmClient}. */
export const defaultForgeLlmClient: ForgeLlmClient = Object.freeze({
  chat: (prompt: ForgeLlmChatPrompt): Promise<ForgeLlmChatResponse> => forgeChat(prompt),
  list: (): Promise<ForgeLlmModelListResponse> => forgeList(),
});

/* -------------------------------------------------------------------------- */
/* Timer                                                                      */
/* -------------------------------------------------------------------------- */

/** A pending elapse that the caller must release once it no longer cares. */
export interface TimerHandle {
  /** Resolves once the requested delay has passed. */
  readonly elapsed: Promise<void>;
  /** Releases the underlying timer so a finished call leaves nothing pending. */
  readonly cancel: () => void;
}

/**
 * How the provider waits out the deadline while a call is in flight. Injected, so a test can fire
 * the deadline immediately instead of sleeping.
 */
export type DeadlineTimer = (ms: number) => TimerHandle;

/** `setTimeout`, unref'd so a pending timer cannot hold the runtime open. */
export const systemTimer: DeadlineTimer = (ms: number): TimerHandle => {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<void>((resolve) => {
    handle = setTimeout(resolve, Math.max(0, Math.floor(ms)));
    handle.unref?.();
  });
  return {
    elapsed,
    cancel: (): void => {
      if (handle !== undefined) {
        clearTimeout(handle);
      }
    },
  };
};

/* -------------------------------------------------------------------------- */
/* Prompt construction (Req 6.7)                                              */
/* -------------------------------------------------------------------------- */

/**
 * The instruction block. Fixed text: it names the task, the exact output shape, and the three
 * enum values, and it forbids the two things that would make a reply unusable — prose around the
 * JSON, and criterion ids the app did not ask about.
 *
 * It carries no part of the change, so it is never truncated and can never leak anything.
 */
export const COVERAGE_SYSTEM_PROMPT = [
  'You are assessing whether a described code change addresses each acceptance criterion.',
  '',
  'Reply with one JSON object and nothing else: no prose, no explanation, no markdown fence.',
  'The object must contain exactly one key per criterion id listed below — no more, no fewer —',
  'and every value must be exactly one of "ADDRESSED", "PARTIAL", or "NOT_ADDRESSED".',
  'Do not add, rename, merge, split, or invent criterion ids.',
  '',
  'ADDRESSED: the change clearly implements what the criterion requires.',
  'PARTIAL: the change moves towards the criterion but does not complete it.',
  'NOT_ADDRESSED: the change does not address the criterion.',
  '',
  'Shape: {"<criterion id>": "ADDRESSED" | "PARTIAL" | "NOT_ADDRESSED"}',
].join('\n');

/** The ids line, which is mandatory scaffolding: the reply must be keyed by exactly these. */
export const criteriaIdsInstruction = (ids: readonly string[]): string =>
  `Answer for exactly these ${ids.length} criterion ids: ${ids.join(', ')}`;

/** Marks a value the prompt builder shortened, so the model can tell it is reading a fragment. */
export const TRUNCATION_MARKER = ' …[truncated]';

/** Bytes per estimated token; mirrors `estimateTokens(s) = ceil(utf8Length(s) / 4)`. */
const BYTES_PER_TOKEN = 4;

/**
 * Share of the content budget offered to criterion text, then to the diff summary. Changed paths
 * take the remainder plus whatever the first two did not use.
 *
 * Criterion text comes first because a criterion that cannot be read cannot be judged at all. The
 * summary comes next: it is the densest description of what the change does. Paths come last —
 * they are the longest list and the most repetitive, and the DETERMINISTIC floor already reads
 * them well.
 */
const CRITERIA_TEXT_SHARE = 0.6;
const DIFF_SUMMARY_SHARE = 0.25;

/** Structural JSON punctuation (braces, quotes, commas) the payload serialization adds. */
const JSON_OVERHEAD_TOKENS = 16;

const DEFAULT_MAX_INPUT_TOKENS = defaultConfiguration().llmMaxInputTokens;
const DEFAULT_MAX_OUTPUT_TOKENS = defaultConfiguration().llmMaxOutputTokens;

/** A positive whole number, or `fallback` for anything unusable. */
const positiveInt = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;

/** A non-negative token count reported by the model; anything else counts as zero. */
const reportedTokens = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/**
 * The longest prefix of `text` that estimates at `maxTokens` or fewer, cut on a code-point
 * boundary so the prompt never carries half a character.
 *
 * {@link TRUNCATION_MARKER} is appended when anything was removed, and its own cost is taken out
 * of the allowance first, so the returned string still fits.
 */
export const truncateToTokens = (text: string, maxTokens: number): string => {
  if (typeof text !== 'string' || text.length === 0) {
    return '';
  }
  const budget = Math.max(0, Math.floor(maxTokens));
  if (estimateTokens(text) <= budget) {
    return text;
  }
  const markerTokens = estimateTokens(TRUNCATION_MARKER);
  const maxBytes = Math.max(0, budget - markerTokens) * BYTES_PER_TOKEN;
  if (maxBytes === 0) {
    return '';
  }

  let bytes = 0;
  let end = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > maxBytes) {
      break;
    }
    bytes += size;
    end += character.length;
  }
  return end === 0 ? '' : `${text.slice(0, end)}${TRUNCATION_MARKER}`;
};

/**
 * The largest per-item allowance for which `Σ min(cost_i, allowance) ≤ budget` — max-min fair
 * sharing, so one enormous criterion is cut back to make room for the rest instead of starving
 * them.
 *
 * `Infinity` means everything already fits. Deterministic: the only ordering involved is a
 * numeric sort of the costs.
 */
export const fairAllowance = (costs: readonly number[], budget: number): number => {
  const sorted = [...costs].sort((left, right) => left - right);
  let remaining = Math.max(0, Math.floor(budget));

  for (let index = 0; index < sorted.length; index += 1) {
    const share = Math.floor(remaining / (sorted.length - index));
    const cost = sorted[index] ?? 0;
    if (cost > share) {
      return share;
    }
    remaining -= cost;
  }
  return Number.POSITIVE_INFINITY;
};

/** A payload trimmed to fit the input budget, and whether anything had to go. */
export interface TruncatedPayload {
  readonly payload: LlmCoveragePayload;
  readonly truncated: boolean;
  /** The estimated token cost of the trimmed payload's content. */
  readonly contentTokens: number;
}

/**
 * Trims a payload to `contentBudget` estimated tokens (Req 6.1, design "input truncated to
 * `llmMaxInputTokens`").
 *
 * Sections are served in a fixed order — criterion text, diff summary, changed paths — each
 * offered its share of the budget plus whatever the previous sections left unused. Within the
 * criteria, the allowance is shared fairly by {@link fairAllowance}. Changed paths are kept or
 * dropped whole, never cut: half a path names a file that does not exist and would read as a
 * different change.
 *
 * Criterion **ids** are never trimmed, even when they alone exceed the budget. The reply must be
 * keyed by exactly the asked ids, so a prompt that omitted one would be guaranteed to come back
 * invalid — a self-inflicted `LLM_INVALID_RESPONSE`. An over-budget id set is sent as it stands;
 * the spend guard still bounds the cost, because the reservation is priced from the larger of the
 * estimate and the configured cap and the actual charge is capped at the reservation.
 */
export const truncatePayload = (
  payload: LlmCoveragePayload,
  contentBudget: number,
): TruncatedPayload => {
  const budget = Math.max(0, Math.floor(contentBudget));
  const idTokens = payload.criteria.reduce(
    (total, criterion) => total + estimateTokens(criterion.id),
    0,
  );

  // Ids are mandatory, so they are spent before anything is shared out.
  let remaining = Math.max(0, budget - idTokens);
  let truncated = false;

  /* Criterion text. */
  const textBudget = Math.floor(remaining * CRITERIA_TEXT_SHARE);
  const allowance = fairAllowance(
    payload.criteria.map((criterion) => estimateTokens(criterion.text)),
    textBudget,
  );
  const criteria = payload.criteria.map((criterion) => {
    if (estimateTokens(criterion.text) <= allowance) {
      return criterion;
    }
    truncated = true;
    return Object.freeze({ id: criterion.id, text: truncateToTokens(criterion.text, allowance) });
  });
  remaining -= criteria.reduce((total, criterion) => total + estimateTokens(criterion.text), 0);
  remaining = Math.max(0, remaining);

  /* Diff summary. */
  const summaryBudget = Math.floor(remaining * DIFF_SUMMARY_SHARE);
  const diffSummary =
    estimateTokens(payload.diffSummary) <= summaryBudget
      ? payload.diffSummary
      : ((truncated = true), truncateToTokens(payload.diffSummary, summaryBudget));
  remaining = Math.max(0, remaining - estimateTokens(diffSummary));

  /* Changed paths: whole entries, in order, while they fit. */
  const changedPaths: string[] = [];
  let pathTokens = 0;
  for (const path of payload.changedPaths) {
    const cost = estimateTokens(path);
    if (pathTokens + cost > remaining) {
      truncated = true;
      break;
    }
    pathTokens += cost;
    changedPaths.push(path);
  }

  const contentTokens =
    idTokens +
    criteria.reduce((total, criterion) => total + estimateTokens(criterion.text), 0) +
    estimateTokens(diffSummary) +
    pathTokens;

  return Object.freeze({
    payload: Object.freeze({
      criteria: Object.freeze(criteria),
      changedPaths: Object.freeze(changedPaths),
      diffSummary,
    }),
    truncated,
    contentTokens,
  });
};

/** A prompt ready to send, with the input-token estimate the spend guard is priced from. */
export interface ForgeLlmPromptBuild {
  readonly prompt: ForgeLlmChatPrompt;
  readonly inputTokens: number;
  readonly truncated: boolean;
}

/**
 * Builds the `chat()` request for one assessment (design, "Criteria coverage").
 *
 * The instruction block and the ids line are fixed scaffolding and are measured first; whatever
 * is left of `llmMaxInputTokens` is the content budget {@link truncatePayload} works within.
 */
export const buildForgeLlmPrompt = (
  payload: LlmCoveragePayload,
  ids: readonly string[],
  model: string,
  cfg: DriftConfiguration,
): ForgeLlmPromptBuild => {
  const idsLine = criteriaIdsInstruction(ids);
  const scaffoldTokens =
    estimateTokens(COVERAGE_SYSTEM_PROMPT) + estimateTokens(idsLine) + JSON_OVERHEAD_TOKENS;
  const maxInputTokens = positiveInt(cfg?.llmMaxInputTokens, DEFAULT_MAX_INPUT_TOKENS);

  const trimmed = truncatePayload(payload, Math.max(0, maxInputTokens - scaffoldTokens));
  const body = JSON.stringify(trimmed.payload);

  return Object.freeze({
    prompt: {
      model,
      messages: [
        { role: 'system' as const, content: `${COVERAGE_SYSTEM_PROMPT}\n\n${idsLine}` },
        { role: 'user' as const, content: body },
      ],
      temperature: 0,
      max_completion_tokens: positiveInt(cfg?.llmMaxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS),
    },
    inputTokens: scaffoldTokens + estimateTokens(body),
    truncated: trimmed.truncated,
  });
};

/* -------------------------------------------------------------------------- */
/* Response validation (Req 6.3)                                              */
/* -------------------------------------------------------------------------- */

/** A whole reply wrapped in a markdown fence, which models emit despite being asked not to. */
const CODE_FENCE = /^```[A-Za-z0-9_+-]*[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/;

/**
 * The reply with a single enclosing code fence removed.
 *
 * Unwrapping a fence is parsing, not interpretation: the fence delimits the whole reply and the
 * content inside is untouched. Deliberately *not* done: scanning prose for an embedded
 * `{...}`. That would let a model's commentary decide where the answer starts, which is the kind
 * of guess that ends in a fabricated assessment — the chain's fallback is the better answer.
 */
export const stripCodeFence = (text: string): string => {
  const trimmed = text.trim();
  const fenced = CODE_FENCE.exec(trimmed);
  return fenced?.[1]?.trim() ?? trimmed;
};

/**
 * The assistant text of a reply, or null when there is none.
 *
 * Handles both `Content` shapes: a plain string, and an array of text parts (joined in order).
 */
export const responseText = (response: ForgeLlmChatResponse | null | undefined): string | null => {
  const choices = Array.isArray(response?.choices) ? response.choices : [];
  const content = choices[0]?.message?.content;

  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts = content
      .map((part) =>
        part != null && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : null,
      )
      .filter((part): part is string => part !== null);
    return parts.length === 0 ? null : parts.join('');
  }
  return null;
};

/**
 * Validates a reply against the asked criterion ids, returning the assessments or null
 * (Req 6.3).
 *
 * The schema, exactly as the design states it: a JSON object whose keys are the asked ids —
 * every one present, nothing extra — and whose values are Assessment enum members. Any deviation
 * returns null, and the caller reports `LLM_INVALID_RESPONSE`.
 *
 * Nothing is repaired. A missing id is not defaulted, an unrecognized value is not coerced, a
 * near-miss key is not matched up, and a lowercase `"addressed"` is not accepted — the enum is
 * compared exactly. Each of those repairs would mean the app, not the model, decided a criterion
 * was addressed, and `ADDRESSED` is the judgement that lowers the score.
 *
 * Note the two failures this folds together by design: a reply cut off at `max_completion_tokens`
 * either fails to parse or parses with ids missing, and both land here as the same Reason_Code.
 *
 * @param ids The asked ids, deduplicated and in asked order (`criteriaIds`).
 */
export const parseCoverageResponse = (
  text: string | null | undefined,
  ids: readonly string[],
): CoverageAssessments | null => {
  if (typeof text !== 'string') {
    return null;
  }
  const body = stripCodeFence(text);
  if (body.length === 0) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const answered = parsed as Record<string, unknown>;
  // Key count plus "every asked id present" is what rules out extra keys: `ids` is already
  // deduplicated, so equal counts and full coverage leave no room for an unsolicited id.
  if (Object.keys(answered).length !== ids.length) {
    return null;
  }

  const assessments: Record<string, Assessment> = {};
  for (const id of ids) {
    if (!Object.prototype.hasOwnProperty.call(answered, id)) {
      return null;
    }
    const value = answered[id];
    if (!ASSESSMENTS.includes(value as Assessment)) {
      return null;
    }
    assessments[id] = value as Assessment;
  }
  return Object.freeze(assessments);
};

/* -------------------------------------------------------------------------- */
/* Rate loader (Req 6.5)                                                      */
/* -------------------------------------------------------------------------- */

/**
 * How long a failed `list()` is remembered before live pricing is tried again.
 *
 * Live rates are cached for `llmRateCacheTtlMs` (default 24 h) because they change rarely. A
 * *failure* must not be cached for that long — one bad minute would pin the guard to the static
 * table for a day, and a stale static table is the one way a correctly enforced budget still
 * mis-prices a call. A minute is long enough to stop a failing `list()` being re-attempted on
 * every request, and short enough that recovery is effectively immediate.
 */
export const RATE_FAILURE_CACHE_MS = 60_000;

/** A live rate table read from `list()` pricing, or null when nothing in it was usable. */
const liveRateTable = (listed: ForgeLlmModelListResponse | null | undefined): RateTable | null => {
  const models = Array.isArray(listed?.models) ? listed.models : [];
  const rates: Record<string, ModelRate> = {};

  for (const entry of models) {
    const model = typeof entry?.model === 'string' ? entry.model.trim() : '';
    const input = entry?.pricing?.inputCreditsPerMillionTokens;
    const output = entry?.pricing?.outputCreditsPerMillionTokens;
    if (
      model.length === 0 ||
      typeof input !== 'number' ||
      typeof output !== 'number' ||
      !Number.isFinite(input) ||
      !Number.isFinite(output) ||
      input < 0 ||
      output < 0
    ) {
      continue;
    }
    rates[model] = { inCreditsPer1M: input, outCreditsPer1M: output };
  }

  return Object.keys(rates).length === 0 ? null : { rates, source: 'LIVE' };
};

/** What a rate loader needs: the SDK, and a clock to age the cache with. */
export interface RateLoaderDeps {
  readonly client?: ForgeLlmClient;
  /** Milliseconds; defaults to `Date.now`. The core never reads a clock, this adapter may. */
  readonly clock?: () => number;
}

/**
 * The {@link RateTableSource} the spend guard prices calls with (design, "Rates").
 *
 * `@forge/llm` `list()` pricing, cached for `llmRateCacheTtlMs`; on a rejection, an unusable
 * reply, or an empty model list, `cfg.llmStaticRates` with `source: 'STATIC'` so the admin page
 * can show that prices are not live. Never rejects — the guard treats an unreadable rate table as
 * a denial (`LLM_BUDGET_EXHAUSTED`), and falling back to the configured table is better than
 * refusing every call because a pricing endpoint blinked.
 *
 * The returned function is stateful (that is the cache) and safe to share: concurrent callers
 * await the same in-flight `list()` rather than each starting one.
 */
export const createForgeLlmRateLoader = (
  cfg: DriftConfiguration,
  deps: RateLoaderDeps = {},
): RateTableSource => {
  const client = deps.client ?? defaultForgeLlmClient;
  const clock = deps.clock ?? ((): number => Date.now());
  const liveTtlMs = positiveInt(cfg?.llmRateCacheTtlMs, defaultConfiguration().llmRateCacheTtlMs);

  let cached: RateTable | null = null;
  let expiresAtMs = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<RateTable> | null = null;

  const load = async (): Promise<RateTable> => {
    try {
      const live = liveRateTable(await client.list());
      if (live !== null) {
        cached = live;
        expiresAtMs = clock() + liveTtlMs;
        return live;
      }
    } catch {
      // No message, no stack: a pricing failure is a category, and error text from a platform
      // call can carry payload content (Req 22.4).
    }
    const table = staticRateTable(cfg);
    cached = table;
    expiresAtMs = clock() + Math.min(RATE_FAILURE_CACHE_MS, liveTtlMs);
    return table;
  };

  return async (): Promise<RateTable> => {
    if (cached !== null && clock() < expiresAtMs) {
      return cached;
    }
    if (inFlight === null) {
      inFlight = load().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  };
};

/* -------------------------------------------------------------------------- */
/* Provider                                                                   */
/* -------------------------------------------------------------------------- */

/** Everything the provider needs from outside the core. */
export interface ForgeLlmProviderDeps {
  /** The gate in front of every call; reserve before, reconcile after (Req 6.5). */
  readonly spendGuard: LlmSpendGuard;
  /** Defaults to {@link defaultForgeLlmClient}. */
  readonly client?: ForgeLlmClient;
  /** Defaults to {@link systemTimer}; the deadline race is the only timing this adapter does. */
  readonly timer?: DeadlineTimer;
  /** Site-configured secret patterns, applied on top of the built-ins (Req 6.7). */
  readonly secretPatterns?: readonly SecretPattern[];
}

const failure = (reason: ReasonCode): CoverageFailure =>
  Object.freeze({ ok: false as const, reason });

/** An outcome with assessments. `model` and `usage` are omitted rather than set to `undefined`. */
const success = (
  assessments: CoverageAssessments,
  model?: string,
  usage?: CoverageUsage,
): CoverageSuccess =>
  Object.freeze({
    ok: true as const,
    assessments,
    provider: FORGE_LLM_PROVIDER_KIND,
    ...(model !== undefined && model.length > 0 ? { model } : {}),
    ...(usage !== undefined ? { usage: Object.freeze(usage) } : {}),
  });

/** What the race between the call and the deadline produced. */
type ChatRace =
  | { readonly kind: 'RESPONSE'; readonly response: ForgeLlmChatResponse }
  | { readonly kind: 'ERROR' }
  | { readonly kind: 'TIMEOUT' };

/** Milliseconds left, or 0 when no usable deadline was supplied. */
const remainingMs = (deadline: Deadline | null | undefined): number => {
  if (typeof deadline?.remainingMs !== 'function') {
    return 0;
  }
  const remaining = deadline.remainingMs();
  return Number.isFinite(remaining) && remaining > 0 ? remaining : 0;
};

/**
 * The usage a reply reported, or null when it reported none.
 *
 * A reply without usage is charged {@link WORST_CASE}: the call happened, so it will be billed,
 * and the app must not guess downwards about money it has already spent.
 */
const reportedUsage = (response: ForgeLlmChatResponse): CoverageUsage | null => {
  const usage = response.usage;
  if (usage == null || typeof usage !== 'object') {
    return null;
  }
  if (usage.input_tokens === undefined && usage.output_tokens === undefined) {
    return null;
  }
  return {
    inputTokens: reportedTokens(usage.input_tokens),
    outputTokens: reportedTokens(usage.output_tokens),
  };
};

/**
 * Builds the `FORGE_LLM` {@link CoverageProvider} for one configuration (Req 6.1, 6.3–6.5, 6.7).
 *
 * Registered through the injection pattern so the core never imports this module:
 *
 * ```ts
 * registry.register('FORGE_LLM', (cfg) => createForgeLlmCoverageProvider(cfg, { spendGuard }));
 * // or, equivalently:
 * registerForgeLlmCoverageProvider(registry, { spendGuard });
 * ```
 *
 * `assess` resolves with an outcome on every path and never rejects.
 */
export const createForgeLlmCoverageProvider = (
  cfg: DriftConfiguration,
  deps: ForgeLlmProviderDeps,
): CoverageProvider => {
  const client = deps.client ?? defaultForgeLlmClient;
  const timer = deps.timer ?? systemTimer;
  const patterns = deps.secretPatterns ?? [];
  const spendGuard = deps.spendGuard;

  /**
   * Reconciles, swallowing anything the guard throws.
   *
   * The assessment is already decided by the time this runs, so a bookkeeping failure must not
   * turn a usable score into a degraded verdict. The reservation's TTL is the backstop: an
   * unreconciled hold is reclaimed by the next reserve on that bucket.
   */
  const reconcile = async (
    reservation: GrantedReservation,
    usage: ReconcileUsage,
  ): Promise<void> => {
    try {
      await spendGuard.reconcile(reservation, usage);
    } catch {
      /* Accounting is best-effort once the call is done; the TTL reclaims the reservation. */
    }
  };

  /** Runs the call against the deadline. Never rejects: a rejection becomes `ERROR`. */
  const race = async (prompt: ForgeLlmChatPrompt, budgetMs: number): Promise<ChatRace> => {
    const handle = timer(budgetMs);
    try {
      return await Promise.race<ChatRace>([
        client.chat(prompt).then(
          (response): ChatRace => ({ kind: 'RESPONSE', response }),
          // The error itself is deliberately dropped: a Reason_Code is a category, and a platform
          // error message can quote the request (Req 22.4).
          (): ChatRace => ({ kind: 'ERROR' }),
        ),
        handle.elapsed.then((): ChatRace => ({ kind: 'TIMEOUT' })),
      ]);
    } finally {
      handle.cancel();
    }
  };

  const assess = async (
    input: CoverageInput,
    deadline: Deadline,
    ctx: CoverageContext,
  ): Promise<CoverageOutcome> => {
    // Master switch, first, so a disabled provider costs nothing (Req 6.5). The chain checks it
    // too; a provider that only answered correctly when its caller had already checked would be
    // a provider that could be wired wrong.
    if (cfg?.llmEnabled !== true) {
      return failure(DISABLED_REASON);
    }

    const ids = criteriaIds(input);
    if (ids.length === 0) {
      // Nothing to assess. `coverageScore({})` reads as EXCLUDED, which is what a contract with
      // no Acceptance_Criteria means — and it means it without a reservation or a call. The
      // component short-circuits this case already; this is the belt to its braces.
      return success({});
    }

    if (remainingMs(deadline) <= 0) {
      return failure(TIMEOUT_REASON);
    }

    // `selectModel` owns the escalation decision: the chosen id is part of the coverage cache key
    // and is recorded on the Verdict, so deciding it twice would risk deciding it differently.
    // `CoverageCriterion` is `AcceptanceCriterion` minus `sourceRef`, which `selectModel` does
    // not read — it counts entries and estimates `text`.
    const model = selectModel(input.criteria as readonly AcceptanceCriterion[], cfg);

    const payload = buildLlmPayload(input, patterns);
    const asked = Object.freeze({
      criteria: Object.freeze(payload.criteria.filter((criterion) => ids.includes(criterion.id))),
      changedPaths: payload.changedPaths,
      diffSummary: payload.diffSummary,
    });
    const built = buildForgeLlmPrompt(asked, ids, model, cfg);

    // Money before egress (Req 6.5). The guard prices the worst case at the larger of what is
    // passed here and the configured caps, so handing it the actual estimate cannot under-reserve
    // a prompt whose mandatory ids pushed it past `llmMaxInputTokens`.
    const reservation = await spendGuard.reserve(
      {
        model,
        maxInputTokens: built.inputTokens,
        maxOutputTokens: positiveInt(cfg.llmMaxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS),
      },
      {
        installationId: ctx.installationId,
        environment: ctx.environment,
        eventTimestamp: ctx.eventTimestamp,
      },
    );
    if (!reservation.granted) {
      return failure(reservation.reason);
    }

    // Reserving touched storage, which takes time. A request that has run out of it releases the
    // hold instead of starting a call it cannot wait for — the one path where the request was
    // never sent, and therefore the one that reconciles with `null` (Req 6.4, 6.5).
    const budgetMs = remainingMs(deadline);
    if (budgetMs <= 0) {
      await reconcile(reservation, null);
      return failure(TIMEOUT_REASON);
    }

    const raced = await race(built.prompt, budgetMs);

    if (raced.kind !== 'RESPONSE') {
      // Sent, outcome unknown: a timed-out or failed call may still have been billed, so the
      // reservation is committed in full rather than released (design, "reconcile").
      await reconcile(reservation, WORST_CASE);
      return failure(raced.kind === 'TIMEOUT' ? TIMEOUT_REASON : INVALID_RESPONSE_REASON);
    }

    const usage = reportedUsage(raced.response);
    await reconcile(reservation, usage ?? WORST_CASE);

    const assessments = parseCoverageResponse(responseText(raced.response), ids);
    if (assessments === null) {
      // Unparseable, or about the wrong criteria. Nothing is salvaged: the chain's DETERMINISTIC
      // fallback is an honest score, and a half-read reply would not be (Req 6.3).
      return failure(INVALID_RESPONSE_REASON);
    }

    return success(assessments, model, usage ?? undefined);
  };

  return Object.freeze({ kind: FORGE_LLM_PROVIDER_KIND, assess });
};

/** The registry factory for `FORGE_LLM`, closing over the SDK and the spend guard. */
export const forgeLlmCoverageProviderFactory = (
  deps: ForgeLlmProviderDeps,
): CoverageProviderFactory => (cfg: DriftConfiguration) =>
  createForgeLlmCoverageProvider(cfg, deps);

/**
 * Registers `FORGE_LLM` with a {@link CoverageProviderRegistry} (Req 6.1, 20.4).
 *
 * Returns the registry's own verdict on the registration, which is false only when the registry
 * refused it — the composition root can assert on that rather than discovering at scoring time
 * that every request is being served by the DETERMINISTIC floor.
 */
export const registerForgeLlmCoverageProvider = (
  registry: CoverageProviderRegistry,
  deps: ForgeLlmProviderDeps,
): boolean =>
  registry.register(FORGE_LLM_PROVIDER_KIND, forgeLlmCoverageProviderFactory(deps));
