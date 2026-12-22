/**
 * What every Rovo action and MCP tool call shares: who is calling, how long they get, and the
 * envelope their answer comes back in (Req 11.1, 16.2, 16.7, 16.8, 17.2, 17.6, 22.4, 22.5).
 *
 * The four actions are the only way an *agent* reaches this app, so this module is where the
 * containment rules are made structural rather than conventional. Three of them live here.
 *
 * ## 1. An agent cannot declare itself human
 *
 * A handler takes two parameters, and they come from different places: `payload` is the agent's
 * declared inputs, and {@link ActionContext} is the platform's statement about the invocation.
 * The {@link Actor} is built from the context alone, by {@link callerFor}, which can only ever
 * produce one of the three agent origins — there is no argument it accepts that yields
 * `HUMAN_UI`. The handlers take {@link AgentCaller}, not `Actor`, so the one way to obtain the
 * value they need is to pass the platform's context through that function.
 *
 * That is what Req 17.2 and Req 8.4 need from this layer. Downstream, `classifyAuthorship` reads
 * a Preflight_Request from a non-`HUMAN_UI` origin as agent-authored, the contract builder's
 * `AmendingUser` brand refuses every non-`HUMAN_UI` amend, and `checkApproval` refuses every
 * non-`HUMAN_UI` approval. None of those gates can be reached with a human origin from here,
 * because no value in this module can carry one.
 *
 * ## 2. An agent cannot buy itself more time
 *
 * The budget is `min(actionBudgetMs, decisionBudgetMs)` — 12 s by default, against the panel's
 * 20 s — and it is derived from the configuration in force and the caller's channel, never from
 * the payload (Req 11.1). {@link openActionRequest} anchors the deadline at the reading taken
 * *before* the configuration was read, so a slow configuration read eats into the budget rather
 * than extending it past the platform's limit for an action (Req 22.6).
 *
 * ## 3. Nothing leaves here unredacted
 *
 * Every response is built by {@link succeed} or {@link fail}, and both pass the whole object
 * through `redactSecretsDeep` (Req 22.5). Contract content is stored verbatim — the contract
 * repository documents why — so this surface is a boundary the text crosses, and the one choke
 * point is the place to hold it. A handler that forgets is not possible: the envelope types are
 * only constructible through these two functions.
 *
 * A failure is *returned*, never thrown, and never carries a Verdict. An action that cannot
 * answer says so; it does not report an ALLOW it has not earned (Req 11.5).
 */

import { defaultConfiguration } from '../../core/config';
import { createDeadline, surfaceBudgetMs, type Clock, type Deadline } from '../../core/deadline';
import { redactSecretsDeep, sanitizeForLog, type SecretPattern } from '../../core/redact';
import type { Actor, DriftConfiguration, Surface } from '../../core/types';

/* -------------------------------------------------------------------------- */
/* The caller                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Which module an action call arrived through (Req 16.2, 17.1).
 *
 * All three are agent origins, and the app treats them identically: the same budget, the same
 * refusals, and the same agent-authored reading of a Preflight_Request. They are kept apart
 * because a Verdict records the surface that produced it, and because `rovo:mcp` is a different
 * trust boundary from `rovo:agent` on the audit trail — not because any rule reads them
 * differently.
 */
export const AGENT_CHANNELS = ['ACTION', 'MCP', 'ROVO_AGENT'] as const;
export type AgentChannel = (typeof AGENT_CHANNELS)[number];

/**
 * The platform's statement about one invocation.
 *
 * Deliberately not the payload. Every field here is supplied by the composition root from the
 * Forge invocation context; nothing an agent sends can reach it, which is the whole point of
 * keeping it a separate parameter from the declared inputs.
 */
export interface ActionContext {
  /** The authenticated caller's Atlassian account id (Req 17.6). */
  readonly accountId?: unknown;
  /** Which module the call came through. Unrecognized reads as `ACTION`. */
  readonly channel?: unknown;
}

declare const AGENT_CALLER: unique symbol;

/**
 * An {@link Actor} proved to have arrived through an action or the MCP server.
 *
 * The brand cannot be written by hand, so {@link callerFor} is the only way to obtain one, and
 * every handler in this directory takes nothing else. The type says what the guarantee is: the
 * `origin` of a caller on this surface is one of the three agent origins, and no payload field,
 * no handler, and no future edit to a handler can make it `HUMAN_UI` (Req 2.5, 12.4, 17.2).
 */
export type AgentCaller = Actor & {
  readonly origin: AgentChannel;
  readonly [AGENT_CALLER]: true;
};

const KNOWN_CHANNELS: readonly unknown[] = AGENT_CHANNELS;

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * The channel a context names.
 *
 * An unrecognized value reads as `ACTION`, which is the tightest reading available: it is an
 * agent origin with the action budget. There is no value — including `'HUMAN_UI'`, a missing
 * field, or a channel added to the platform later — that this function maps to a human.
 */
export const channelOf = (value: unknown): AgentChannel =>
  KNOWN_CHANNELS.includes(value) ? (value as AgentChannel) : 'ACTION';

/**
 * The caller for an invocation, or `null` when the platform named no account.
 *
 * `null` is a refusal, not a fallback: every Jira, Confluence, and Teamwork Graph read runs as
 * the authenticated user (Req 17.6), and an unidentified caller has no permissions to run as.
 */
export const callerFor = (ctx: ActionContext | null | undefined): AgentCaller | null => {
  const accountId = text(ctx?.accountId);

  if (accountId === '') {
    return null;
  }

  // The cast adds the brand and nothing else; `origin` is whatever `channelOf` allowed.
  return { accountId, origin: channelOf(ctx?.channel) } as AgentCaller;
};

/**
 * Builds an {@link ActionContext} from a Forge invocation context (Req 16.2, 17.6).
 *
 * Forge hands an action function its own context object, and the account id has been exposed at
 * more than one path across platform versions, so the three known spellings are each tried. The
 * channel is passed in by the composition root rather than sniffed, because the manifest is what
 * knows whether a function key was reached as a `rovo:agent` action or a `rovo:mcp` tool — and
 * because a value read out of an untyped object is exactly the kind of thing that must not be
 * able to widen a caller's standing. An absent channel reads as `ACTION` (see {@link channelOf}).
 */
export const actionContextFrom = (raw: unknown, channel?: AgentChannel): ActionContext => {
  const source = (raw ?? {}) as {
    accountId?: unknown;
    principal?: { accountId?: unknown } | null;
    context?: { principal?: { accountId?: unknown } | null } | null;
  };

  const accountId =
    text(source.principal?.accountId) ||
    text(source.accountId) ||
    text(source.context?.principal?.accountId);

  return { accountId, channel: channel ?? 'ACTION' };
};

/** Which surface budget a caller's channel selects (Req 11.1). */
export const surfaceFor = (caller: AgentCaller): Surface =>
  caller.origin === 'MCP' ? 'MCP' : 'ACTION';

/* -------------------------------------------------------------------------- */
/* The response envelope                                                      */
/* -------------------------------------------------------------------------- */

/** One rejected input field, named so the agent can correct it (Req 16.7). */
export interface ActionFieldError {
  readonly field: string;
  readonly message: string;
}

/**
 * Why an action could not answer.
 *
 * `NOT_FOUND` is the "not found on this installation" case the design calls for: a Rovo session
 * opened from Atlassian Home may resolve to an installation whose storage holds nothing, and a
 * missing id must read as a miss rather than a guess (Req 16.6). It is also what an unreadable
 * record produces, so the code cannot be used to probe for ids the caller may not see
 * (Req 18.4).
 */
export const ACTION_ERROR_CODES = [
  'INVALID_INPUT',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'REFUSED',
  'ENGINE_ERROR',
] as const;
export type ActionErrorCode = (typeof ACTION_ERROR_CODES)[number];

export interface ActionSuccess<T> {
  readonly ok: true;
  readonly data: T;
}

export interface ActionFailure {
  readonly ok: false;
  readonly code: ActionErrorCode;
  readonly message: string;
  /** The offending fields, for `INVALID_INPUT` (Req 16.7). */
  readonly fields?: readonly ActionFieldError[];
  /** Categorical context — a reason code, a refusal name, an id. Never free-form content. */
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
}

export type ActionResult<T> = ActionSuccess<T> | ActionFailure;

/** Narrows an {@link ActionResult} to its success arm. */
export const isOk = <T>(result: ActionResult<T>): result is ActionSuccess<T> => result.ok;

/** The one way to answer an action. Deep-redacts the payload on the way out (Req 22.5). */
export const succeed = <T>(data: T, patterns: readonly SecretPattern[] = []): ActionSuccess<T> => ({
  ok: true,
  data: redactSecretsDeep(data, patterns),
});

/** The one way to refuse an action. Never carries a Verdict and never reports ALLOW (Req 11.5). */
export const fail = (
  code: ActionErrorCode,
  message: string,
  extra: Omit<ActionFailure, 'ok' | 'code' | 'message'> = {},
  patterns: readonly SecretPattern[] = [],
): ActionFailure => redactSecretsDeep({ ok: false as const, code, message, ...extra }, patterns);

/** `INVALID_INPUT` for a schema failure, naming every field that caused it (Req 16.7). */
export const invalidInput = (
  fields: readonly ActionFieldError[],
  patterns: readonly SecretPattern[] = [],
): ActionFailure =>
  fail(
    'INVALID_INPUT',
    `invalid input: ${fields.map((entry) => entry.field).join(', ')}`,
    { fields },
    patterns,
  );

/** `UNAUTHENTICATED` for an invocation the platform attached no account to (Req 17.6). */
export const unauthenticated = (patterns: readonly SecretPattern[] = []): ActionFailure =>
  fail(
    'UNAUTHENTICATED',
    'the invocation carries no authenticated account; every read runs as the calling user',
    {},
    patterns,
  );

/**
 * `NOT_FOUND`, worded so it says what it means: this installation holds no such thing, and that
 * covers both "never stored here" and "not yours to read" (Req 16.6, 18.4).
 */
export const notFoundOnInstallation = (
  what: string,
  patterns: readonly SecretPattern[] = [],
): ActionFailure =>
  fail(
    'NOT_FOUND',
    `no ${what} found on this installation; actions are stateless and read only what this site has stored`,
    {},
    patterns,
  );

/* -------------------------------------------------------------------------- */
/* Diagnostics                                                                */
/* -------------------------------------------------------------------------- */

/** Where this surface's categorical diagnostics go. Payloads carry categories and counts only. */
export interface ActionLogger {
  debug(event: string, detail?: unknown): void;
  warn(event: string, detail?: unknown): void;
}

export const defaultActionLogger: ActionLogger = {
  debug: (event, detail) => console.debug(event, detail),
  warn: (event, detail) => console.warn(event, detail),
};

/** An error's category, which is all a log line may carry (Req 22.4). */
export const categoryOf = (error: unknown): string =>
  error instanceof Error && text(error.name) !== '' ? error.name : 'UnknownError';

/** Logs through `sanitizeForLog`, so no payload content reaches a log (Req 22.4). */
export const logSafely = (
  logger: ActionLogger,
  level: 'debug' | 'warn',
  event: string,
  detail: unknown,
  patterns: readonly SecretPattern[] = [],
): void => {
  logger[level](event, sanitizeForLog(detail, patterns));
};

/* -------------------------------------------------------------------------- */
/* Configuration and the budget                                               */
/* -------------------------------------------------------------------------- */

/** The Drift_Configuration in force (Req 9.5). */
export type ActionConfigSource = () => DriftConfiguration | Promise<DriftConfiguration>;

/** What an action knows before it starts: the configuration, the budget, and when it began. */
export interface ActionRequest {
  readonly cfg: DriftConfiguration;
  /** The surface deadline: `min(actionBudgetMs, decisionBudgetMs)` from `startMs` (Req 11.1). */
  readonly deadline: Deadline;
  /** The clock reading the invocation opened at, so the configuration read is charged to it. */
  readonly startMs: number;
  /** True when the configuration could not be read and the defaults are standing in (Req 11.2). */
  readonly degraded: boolean;
}

export interface ActionRequestDeps {
  readonly config: ActionConfigSource;
  readonly clock?: Clock;
  readonly logger?: ActionLogger;
  readonly secretPatterns?: readonly SecretPattern[];
}

/**
 * Opens the budget for one invocation (Req 11.1, 11.2, 22.6).
 *
 * A configuration that cannot be read falls back to `defaultConfiguration()` and says so, rather
 * than failing the call: the defaults are the published budget and thresholds, and an action that
 * refused every request while the configuration store was unreachable would be a worse answer
 * than one that scored against them and reported it. Nothing about the fallback can loosen a
 * Verdict — the decision chain is reached through `VerdictService`, which performs its own
 * configuration read and floors a degraded request at ASK.
 */
export const openActionRequest = async (
  caller: AgentCaller,
  deps: ActionRequestDeps,
): Promise<ActionRequest> => {
  const clock: Clock = deps.clock ?? ((): number => Date.now());
  const logger = deps.logger ?? defaultActionLogger;
  const startMs = clock();
  const surface = surfaceFor(caller);

  let cfg: DriftConfiguration | null = null;

  try {
    cfg = (await deps.config()) ?? null;
  } catch (error) {
    logSafely(
      logger,
      'warn',
      'action.config.failed',
      { surface, error: categoryOf(error) },
      deps.secretPatterns,
    );
  }

  const degraded = cfg === null;
  const inForce = cfg ?? defaultConfiguration();

  return {
    cfg: inForce,
    // Anchored at `startMs`, not at the reading after the configuration arrived: the budget is
    // the surface's whole allowance, not the time left once the app finished getting ready.
    deadline: createDeadline(startMs, surfaceBudgetMs(surface, inForce), clock),
    startMs,
    degraded,
  };
};
