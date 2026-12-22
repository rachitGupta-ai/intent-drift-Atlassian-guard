/**
 * The seed script's HTTP boundary: Jira and Confluence Cloud REST over `fetch` (Req 21.1, 22.4).
 *
 * This is deliberately **not** `src/adapters/jira/jiraClient.ts` or its Confluence sibling. Those
 * run inside a Forge sandbox and call `@forge/api`'s `asUser()`, which has no meaning in a
 * standalone Node process; importing them — or `src/container.ts`, or `src/index.ts` — would also
 * pull in `@forge/llm`, which builds its client at import time and throws `Forge runtime not
 * found` outside a sandbox. So this module speaks HTTP directly and imports only pure helpers
 * from `src/core/`.
 *
 * What it keeps from the Forge adapters is their *shape*, because the shape is what makes the
 * seeder readable:
 *
 * - **Nothing rejects.** Every call resolves to a {@link RestOutcome}, so the seeder's
 *   find-or-create logic reads as data flow rather than as nested `try`/`catch`. A 404 is an
 *   ordinary answer here — it is how "not seeded yet" is spelled.
 * - **Failures are classified, not stringified.** {@link classifyStatus} turns a status into a
 *   {@link RestFailureCode}, and the seeder branches on the code. `CONFLICT` in particular is a
 *   success for an idempotent create: it means someone (a concurrent run, or a previous run whose
 *   index had not caught up) already created the object.
 * - **Transient failures are retried** with bounded exponential backoff, honouring `Retry-After`.
 *
 * ## The one rule that is not about ergonomics
 *
 * **No output may contain the credential.** Three things enforce it together:
 *
 * 1. The Authorization header is built inside {@link createRestClient} from
 *    `credentials.basicAuth.reveal()` at the moment of the call, and the header object is never
 *    returned, logged, stored, or attached to a failure. A {@link RestFailure} has no field that
 *    could hold a request header.
 * 2. Every piece of text that *does* reach a failure or a log line — a response body snippet, a
 *    thrown error's message — goes through the {@link Scrubber}, which removes the literal
 *    credential bytes as well as the pattern-matched shapes. A server that echoed the
 *    Authorization header back in its error body still cannot get it into our output.
 * 3. The logger receives method, path, status, and code. It is never handed the request init.
 *
 * `restClient.test.ts` plants a token in a response body and asserts its absence from every
 * failure message and every log line.
 */

import type { Scrubber, SeedCredentials } from './credentials';
import { createCredentialScrubber } from './credentials';

/* -------------------------------------------------------------------------- */
/* Outcomes                                                                   */
/* -------------------------------------------------------------------------- */

/** Which product an operation is addressed to; decides the URL prefix only. */
export const REST_PRODUCTS = ['JIRA', 'CONFLUENCE'] as const;
export type RestProduct = (typeof REST_PRODUCTS)[number];

/** Why a call produced no usable data. */
export const REST_FAILURE_CODES = [
  /** 401: the credential was rejected. */
  'UNAUTHORIZED',
  /** 403: authenticated, but not permitted. */
  'FORBIDDEN',
  /** 404: the object does not exist, or is hidden from this account. */
  'NOT_FOUND',
  /** 400 / 405 / 422: the request was understood and refused. */
  'REJECTED',
  /** 409, or a 400 whose body says the name or key is taken. An idempotent create's success. */
  'CONFLICT',
  /** 429. */
  'RATE_LIMITED',
  /** 5xx. */
  'SERVER_ERROR',
  /** The request never reached a response. */
  'NETWORK_ERROR',
  /** A 2xx whose body was not the JSON the endpoint documents. */
  'MALFORMED_RESPONSE',
  /** Confluence is not on this site, or this account cannot reach it. */
  'PRODUCT_ABSENT',
] as const;
export type RestFailureCode = (typeof REST_FAILURE_CODES)[number];

/**
 * A classified failure.
 *
 * `detail` is a short, scrubbed snippet of the response body, kept because Jira's field-level
 * validation errors are genuinely the fastest way to see why a create was refused. It is the only
 * server-supplied text in this type, and it is scrubbed and truncated.
 */
export interface RestFailure {
  readonly ok: false;
  readonly code: RestFailureCode;
  readonly status: number | null;
  /** `POST /rest/api/3/issue` — method and path, no query values that might be sensitive. */
  readonly operation: string;
  /** Scrubbed, truncated response text. Never a request header. */
  readonly detail: string;
  readonly attempts: number;
}

export type RestOutcome<T> =
  | { readonly ok: true; readonly status: number; readonly data: T }
  | RestFailure;

export const isFailure = <T>(outcome: RestOutcome<T>): outcome is RestFailure => !outcome.ok;

/* -------------------------------------------------------------------------- */
/* Classification (pure)                                                      */
/* -------------------------------------------------------------------------- */

/** Jira answers 400 for a duplicate project key or component name; Confluence 400 for a title. */
const CONFLICT_TEXT =
  /already (?:exists|in use|used)|duplicate|taken|a page (?:with this title|already exists)|key.*(?:in use|already)/i;

/** Error text that means the product itself is not reachable for this account. */
const PRODUCT_ABSENT_TEXT = /not (?:installed|provisioned|licensed)|no confluence|confluence is not/i;

/**
 * Maps an HTTP status (and, for the ambiguous ones, the response text) to a failure code.
 *
 * Pure and exported so the classification can be asserted without a round-trip. `body` is read
 * only to disambiguate 400 and 403; the text itself never reaches the returned code.
 */
export const classifyStatus = (status: number, body: string): RestFailureCode | null => {
  if (status >= 200 && status < 300) {
    return null;
  }
  switch (status) {
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return PRODUCT_ABSENT_TEXT.test(body) ? 'PRODUCT_ABSENT' : 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 429:
      return 'RATE_LIMITED';
    default:
      break;
  }
  if (status >= 500) {
    return 'SERVER_ERROR';
  }
  return CONFLICT_TEXT.test(body) ? 'CONFLICT' : 'REJECTED';
};

/** Codes worth another attempt. A 4xx will answer the same way however often it is asked. */
const RETRYABLE: ReadonlySet<RestFailureCode> = new Set<RestFailureCode>([
  'RATE_LIMITED',
  'SERVER_ERROR',
  'NETWORK_ERROR',
]);

/* -------------------------------------------------------------------------- */
/* Plumbing                                                                   */
/* -------------------------------------------------------------------------- */

export const BASE_BACKOFF_MS = 500;
export const MAX_BACKOFF_MS = 8_000;
export const DEFAULT_MAX_ATTEMPTS = 4;
/** Longest scrubbed body snippet kept on a failure. Enough for a Jira field error. */
export const MAX_DETAIL_CHARS = 400;
/** Per-request timeout. A seed run is interactive; a hung socket should not hang the operator. */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Narrow view of `fetch`, so tests can supply one without a DOM lib. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Structured log sink. Receives only values this module built, never a request init. */
export type SeedLogger = (event: string, fields: Readonly<Record<string, unknown>>) => void;

export interface RestClientDeps {
  readonly credentials: SeedCredentials;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: SeedLogger;
  readonly maxAttempts?: number;
  readonly timeoutMs?: number;
}

export interface RestRequest {
  readonly product: RestProduct;
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Path below the product prefix, e.g. `/rest/api/3/myself`. Already URL-encoded. */
  readonly path: string;
  /** JSON body for a write. Serialized here; never logged. */
  readonly body?: unknown;
  /** Statuses the caller treats as data rather than failure, e.g. 404 on a find. */
  readonly tolerate?: readonly number[];
}

export interface RestClient {
  /** Issues one request, retrying transient failures. Never rejects. */
  readonly send: <T>(request: RestRequest) => Promise<RestOutcome<T>>;
  /** True once Confluence has been established to be unreachable for this account. */
  readonly isConfluenceAbsent: () => boolean;
  /** The scrubber this client applies, so callers can filter their own output identically. */
  readonly scrub: Scrubber;
  /** The site origin, for building absolute links. Not a credential. */
  readonly siteBaseUrl: string;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const backoffMs = (attempt: number): number =>
  Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);

const retryAfterMs = (response: Response): number | null => {
  const header = response.headers?.get?.('retry-after');
  if (header == null) {
    return null;
  }
  const seconds = Number.parseFloat(header);
  return Number.isFinite(seconds) && seconds >= 0
    ? Math.min(seconds * 1_000, MAX_BACKOFF_MS)
    : null;
};

/* -------------------------------------------------------------------------- */
/* Client                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Builds the REST client.
 *
 * The Authorization header is assembled per request from the wrapped credential and discarded
 * with the request. There is no field on this closure, and no field on any type it returns, that
 * holds the header or the token.
 */
export const createRestClient = (deps: RestClientDeps): RestClient => {
  const fetchImpl = deps.fetchImpl ?? ((url, init): Promise<Response> => fetch(url, init));
  const sleep = deps.sleep ?? defaultSleep;
  const log = deps.log ?? ((): void => undefined);
  const maxAttempts = Math.max(1, Math.floor(deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  const timeoutMs = Math.max(1_000, Math.floor(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const scrub = createCredentialScrubber(deps.credentials);
  const base = deps.credentials.siteBaseUrl;

  let confluenceAbsent = false;

  /** Scrubbed and truncated; the only server-supplied text that reaches a failure or a log. */
  const detailOf = (text: string): string => {
    const safe = scrub(text).replace(/\s+/g, ' ').trim();
    return safe.length > MAX_DETAIL_CHARS ? `${safe.slice(0, MAX_DETAIL_CHARS)}…` : safe;
  };

  const fail = (
    request: RestRequest,
    code: RestFailureCode,
    status: number | null,
    detail: string,
    attempts: number,
    quiet = false,
  ): RestFailure => {
    const failure: RestFailure = {
      ok: false,
      code,
      status,
      operation: `${request.method} ${request.path}`,
      detail: detailOf(detail),
      attempts,
    };
    if (!quiet) {
      log('seed.rest.failed', {
        operation: failure.operation,
        code,
        status,
        attempts,
        detail: failure.detail,
      });
    }
    return failure;
  };

  const send = async <T>(request: RestRequest): Promise<RestOutcome<T>> => {
    if (request.product === 'CONFLUENCE' && confluenceAbsent) {
      return fail(request, 'PRODUCT_ABSENT', null, 'Confluence was already found unreachable', 0);
    }

    const url = `${base}${request.path}`;
    const tolerated = new Set(request.tolerate ?? []);
    let last: RestFailure | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: request.method,
          // Built here, used here, discarded here. Nothing downstream can read it.
          headers: {
            Authorization: `Basic ${deps.credentials.basicAuth.reveal()}`,
            Accept: 'application/json',
            ...(request.body === undefined ? {} : { 'Content-Type': 'application/json' }),
            // Atlassian asks for this on token-authenticated calls to skip the XSRF check.
            'X-Atlassian-Token': 'no-check',
          },
          ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
          signal: controller.signal,
        });
      } catch (error: unknown) {
        // `error.message` can carry the URL and, from some agents, request detail. Scrubbed like
        // any other external text, and only the name is used for the classification.
        const message = error instanceof Error ? `${error.name}: ${error.message}` : 'network error';
        last = fail(request, 'NETWORK_ERROR', null, message, attempt);
        if (attempt === maxAttempts) {
          return last;
        }
        await sleep(backoffMs(attempt));
        continue;
      } finally {
        clearTimeout(timer);
      }

      const status = response.status;
      let text: string;
      try {
        text = await response.text();
      } catch {
        text = '';
      }

      const code = classifyStatus(status, text);

      if (code !== null && tolerated.has(status)) {
        // The caller asked for this status as data — a 404 on a find means "not seeded yet" —
        // so it is returned without a failure log line.
        return fail(request, code, status, text, attempt, true);
      }

      if (code === null) {
        if (status === 204 || text.trim().length === 0) {
          return { ok: true, status, data: undefined as T };
        }
        try {
          return { ok: true, status, data: JSON.parse(text) as T };
        } catch {
          return fail(request, 'MALFORMED_RESPONSE', status, text, attempt);
        }
      }

      if (code === 'PRODUCT_ABSENT') {
        // Every later Confluence call fails the same way; remember it instead of paying the
        // timeout per page (the Jira half of the seed still runs).
        confluenceAbsent = request.product === 'CONFLUENCE';
        return fail(request, code, status, text, attempt);
      }

      last = fail(request, code, status, text, attempt);

      if (!RETRYABLE.has(code) || attempt === maxAttempts) {
        return last;
      }

      const wait = Math.max(backoffMs(attempt), retryAfterMs(response) ?? 0);
      log('seed.rest.retry', {
        operation: `${request.method} ${request.path}`,
        attempt,
        code,
        waitMs: wait,
      });
      await sleep(wait);
    }

    return last ?? fail(request, 'NETWORK_ERROR', null, 'no attempt completed', maxAttempts);
  };

  return {
    send,
    isConfluenceAbsent: (): boolean => confluenceAbsent,
    scrub,
    siteBaseUrl: base,
  };
};
