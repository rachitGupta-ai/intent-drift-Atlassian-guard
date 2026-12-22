/**
 * Teamwork Graph client (Req 1.2, 1.8, 3.2, 3.3, 22.1).
 *
 * Every TWG read in the app goes through this module. It is an adapter, so it may import
 * `@forge/api` and read the clock — what it may not do is decide anything. It answers one
 * question per call ("what did the graph say, and how much of it could we see?") and hands the
 * answer back as data. Scoring, exclusion, and verdicts happen elsewhere.
 *
 * **Why a classification instead of an exception.** A TWG read fails in five materially different
 * ways, and the difference matters to the caller rather than to this module:
 *
 * | Outcome       | What happened                                            | Completeness entry |
 * |---------------|----------------------------------------------------------|--------------------|
 * | `FOUND`       | every page clean, pagination finished, rows returned      | `RETRIEVED`        |
 * | `NOT_FOUND`   | every page clean, pagination finished, genuinely nothing  | `EMPTY`            |
 * | `PARTIAL`     | some pages read, the rest could not be                    | `POSSIBLY_OMITTED` |
 * | `UNAVAILABLE` | nothing read: scope switched off, or user cannot see it    | `POSSIBLY_OMITTED` |
 * | `ERROR`       | nothing read: rate limit, timeout, malformed response     | `POSSIBLY_OMITTED` |
 *
 * The last three carry an {@link OmissionReason}, so the Intent_Contract_Builder can fill the
 * matching Context_Completeness category (Req 3.2, 3.3) and the Blast_Radius component can decide
 * between a score and `BLAST_RADIUS_UNAVAILABLE` (Req 7.4). A thrown error would collapse all
 * five into one, and — worse — an empty list would report failure as absence, which is exactly
 * what Req 3.2 exists to prevent. **TWG being unreachable never blocks a verdict**; it produces a
 * `POSSIBLY_OMITTED` entry and the pipeline degrades around it.
 *
 * **The six wrapper rules** from the design, and where each one lives:
 *
 * 1. `asUser()` only, never `asApp()` — {@link forgeTeamworkGraphTransport}. `asApp` is not even
 *    imported. The frontend equivalent (`requestTeamworkGraph` from the UI bridge) belongs to the
 *    surface layer, not here.
 * 2. Operation name `<company>_<operation>`, company >= 3 chars, operation >= 4 chars —
 *    {@link TWG_OPERATIONS} and {@link isValidOperationName}. A bad name returns HTTP 200 with an
 *    error body, so it is checked before the call, not after.
 * 3. Success only when `data` is present **and** `errors` is empty — {@link readPage}.
 * 4. Bounded exponential backoff for rate-limit and transient failures, inside the caller's
 *    deadline — {@link backoffDelayMs} and {@link runPageWithRetries}.
 * 5. Paginate until `hasNextPage === false`, with a max-page guard — {@link paginate}.
 * 6. Never raw Cypher: curated fields or persisted queries by key — {@link PERSISTED_QUERIES}
 *    and {@link containsRawCypher}.
 *
 * **Deadlines.** The client never outlives the surface budget (Req 11.1). Each attempt gets
 * `min(callTimeoutMs, deadline.remainingMs())`; a backoff is only slept when the deadline can
 * still pay for the retry that follows it; an expired deadline ends pagination with a
 * `POSSIBLY_OMITTED` entry rather than a late answer nobody is waiting for.
 *
 * **Logs.** Only categories reach a log line: query key, operation name, outcome, failure kinds,
 * HTTP statuses, page and row counts, elapsed time, and the actor's account id (Req 22.4 asks for
 * account ids, not names or emails). Error *text* is read during classification — that is how a
 * missing scope is told apart from a permission denial — but it is never stored or logged, and
 * everything that does get logged passes through {@link sanitizeForLog} first (Req 22.4, 22.5).
 */

// `asUser` only: TWG reads always run as the invoking user and there is no app-identity read
// (Req 22.1). `asApp` is deliberately absent from this import.
import { asUser } from '@forge/api';

import type { Deadline } from '../../core/deadline';
import { sanitizeForLog } from '../../core/redact';
import type { ImpactedDependent, ImpactedTeam } from '../../core/scoring/blast';
import type { Actor, CompletenessEntry, DeclaredArea, OmissionReason } from '../../core/types';

/* -------------------------------------------------------------------------- */
/* Operation names (design rule 2)                                            */
/* -------------------------------------------------------------------------- */

/** The `<company>` half of every operation name. Three characters, which is the minimum. */
export const TWG_COMPANY_PREFIX = 'idg';

/**
 * Every operation name the app sends, as constants (design rule 2).
 *
 * TWG returns HTTP 200 with an error body when the name is missing or too short, which is
 * indistinguishable from a data error at the call site — so the names are declared once here,
 * checked by {@link isValidOperationName} before each call, and asserted by the unit tests.
 */
export const TWG_OPERATIONS = {
  teamOwnership: 'idg_teamOwnership',
  workItemDependents: 'idg_workItemDependents',
} as const;

export type TwgOperationName = (typeof TWG_OPERATIONS)[keyof typeof TWG_OPERATIONS];

/** `<company>_<operation>`, company >= 3 chars, operation >= 4, both alphanumeric. */
const OPERATION_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{2,}_[A-Za-z][A-Za-z0-9]{3,}$/;

/** True when `name` satisfies the TWG operation-name shape (design rule 2). */
export const isValidOperationName = (name: unknown): name is TwgOperationName =>
  typeof name === 'string' && OPERATION_NAME_PATTERN.test(name);

/* -------------------------------------------------------------------------- */
/* Raw-Cypher rejection (design rule 6, Req 1.8)                              */
/* -------------------------------------------------------------------------- */

/**
 * Cypher clause keywords as standalone tokens.
 *
 * `WHERE`, `SET`, `CREATE`, and `DELETE` are deliberately absent: `where` is a common GraphQL
 * argument name, and the write clauses are already unreachable because
 * {@link isReadOnlyGraphQlDocument} only accepts a `query` document. What is left are tokens that
 * do not occur as standalone words in a GraphQL read.
 */
const CYPHER_CLAUSE =
  /(^|[\s;])(OPTIONAL\s+MATCH|MATCH|MERGE|UNWIND|RETURN|DETACH\s+DELETE|LOAD\s+CSV|CALL\s*\{)([\s(]|$)/i;

/** True when `document` looks like raw Cypher rather than a GraphQL read. */
export const containsRawCypher = (document: unknown): boolean =>
  typeof document === 'string' && CYPHER_CLAUSE.test(document);

/** True when `document` is a GraphQL *read*: a `query` operation or a fragment set. */
export const isReadOnlyGraphQlDocument = (document: unknown): boolean =>
  typeof document === 'string' && /^\s*(query[\s({]|fragment\s)/.test(document);

/**
 * True when a document is safe to send: a GraphQL read with no Cypher clause in it.
 *
 * The guard prefers refusing a legitimate document to sending Cypher the platform would reject
 * for new apps anyway. Every registry entry is checked against it by the unit tests, so a false
 * positive surfaces at build time rather than in production.
 */
export const isSendableDocument = (document: unknown): boolean =>
  isReadOnlyGraphQlDocument(document) && !containsRawCypher(document);

/* -------------------------------------------------------------------------- */
/* Transport                                                                  */
/* -------------------------------------------------------------------------- */

/** One validated TWG request. */
export interface TwgRequest {
  readonly operationName: TwgOperationName;
  readonly document: string;
  readonly variables: Record<string, unknown>;
  /** Persisted-query envelope, sent only for `PERSISTED` registry entries (Req 1.8). */
  readonly extensions?: Record<string, unknown>;
}

/** A TWG response with the body parsed but not interpreted. */
export interface TwgRawResponse {
  readonly status: number;
  readonly ok: boolean;
  /** Parsed JSON body, or `null` when the body was absent or not JSON. */
  readonly body: unknown;
}

/**
 * The platform boundary, injected so tests never touch the network.
 *
 * An implementation may reject; the client classifies a thrown error the same way it classifies
 * an error body.
 */
export type TwgTransport = (request: TwgRequest) => Promise<TwgRawResponse>;

/**
 * The real transport: `asUser().requestTeamworkGraph` (Req 22.1).
 *
 * `asUser()` takes no argument. The {@link Actor} the client is given is an audit and log input,
 * not an identity switch: the Forge invocation context already *is* the requesting user, and
 * passing an account id here would be an attempt to read the graph as somebody else.
 */
export const forgeTeamworkGraphTransport: TwgTransport = async (request) => {
  const response = await asUser().requestTeamworkGraph(
    request.document,
    request.variables,
    request.operationName,
    request.extensions,
  );

  const read = async (): Promise<unknown> => {
    try {
      return await response.json();
    } catch {
      // A non-JSON body (an HTML error page, an empty 502) is not a data error; it is classified
      // from the status alone. The parse failure itself carries nothing worth keeping.
      return null;
    }
  };

  return { status: response.status, ok: response.ok, body: await read() };
};

/* -------------------------------------------------------------------------- */
/* Failure taxonomy                                                           */
/* -------------------------------------------------------------------------- */

export const TWG_FAILURE_KINDS = [
  /** A `read:graph:*` scope is switched off; the query is blocked server-side. */
  'MISSING_SCOPE',
  /** The object exists but the requesting user cannot read it. */
  'NO_PERMISSION',
  /** Rate limited. Often arrives looking like an empty result, so it is matched explicitly. */
  'RATE_LIMITED',
  /** Network error, 5xx, or a call that overran its attempt budget. */
  'TRANSIENT',
  /** HTTP 200 with no `errors` but no usable `data` either. */
  'MALFORMED',
  /** The request itself is wrong (unknown query key, bad operation name, Cypher). No retry. */
  'REJECTED',
  /** The caller's deadline was spent before, or during, the attempt. */
  'DEADLINE',
  /** The max-page guard stopped pagination, or a cursor stopped advancing. */
  'PAGE_GUARD',
] as const;

export type TwgFailureKind = (typeof TWG_FAILURE_KINDS)[number];

/**
 * A failure, reduced to a category.
 *
 * There is no `message` field, and that is the point: an upstream error string can carry a
 * connection string, a token, or a user's email. The text is read once during classification and
 * then dropped (Req 22.4).
 */
export interface TwgFailure {
  readonly kind: TwgFailureKind;
  /** HTTP status when the failure had one. */
  readonly status?: number;
  /** True when another attempt could plausibly succeed. */
  readonly retryable: boolean;
}

const RETRYABLE_KINDS: ReadonlySet<TwgFailureKind> = new Set<TwgFailureKind>([
  'RATE_LIMITED',
  'TRANSIENT',
]);

const failure = (kind: TwgFailureKind, status?: number): TwgFailure =>
  status === undefined
    ? { kind, retryable: RETRYABLE_KINDS.has(kind) }
    : { kind, status, retryable: RETRYABLE_KINDS.has(kind) };

/**
 * The `OmissionReason` a failure becomes.
 *
 * Only two reasons are specific: a scope that is switched off and a permission denial. Everything
 * else — rate limit, timeout, malformed body, page guard, exhausted retries — is
 * `TRANSIENT_ERROR`, the reason Req 3.2's vocabulary was widened to include so that these never
 * have to be reported as `EMPTY`.
 */
export const omissionReasonFor = (kind: TwgFailureKind): NonNullable<OmissionReason> => {
  switch (kind) {
    case 'MISSING_SCOPE':
      return 'MISSING_SCOPE';
    case 'NO_PERMISSION':
      return 'NO_PERMISSION';
    default:
      return 'TRANSIENT_ERROR';
  }
};

/** Most specific wins, so a scope problem is never reported as a generic transient error. */
const REASON_PRECEDENCE: readonly NonNullable<OmissionReason>[] = [
  'MISSING_SCOPE',
  'NO_PERMISSION',
  'TRANSIENT_ERROR',
];

const worstReason = (failures: readonly TwgFailure[]): NonNullable<OmissionReason> => {
  const reasons = new Set(failures.map((item) => omissionReasonFor(item.kind)));

  return REASON_PRECEDENCE.find((reason) => reasons.has(reason)) ?? 'TRANSIENT_ERROR';
};

/* -------------------------------------------------------------------------- */
/* Classifying one response                                                   */
/* -------------------------------------------------------------------------- */

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** The `errors` array of a GraphQL body, or `null` when there is none. */
const errorsOf = (body: unknown): readonly unknown[] | null => {
  const record = asRecord(body);

  if (record === null || !Array.isArray(record.errors) || record.errors.length === 0) {
    return null;
  }

  return record.errors;
};

/**
 * Flattens the error codes and messages into one lowercased haystack for marker matching.
 *
 * This is the only place upstream text is read. Nothing derived from it survives except a
 * {@link TwgFailureKind}.
 */
const markerText = (body: unknown): string => {
  const parts: string[] = [];

  const collect = (value: unknown, depth: number): void => {
    if (depth > 4) {
      return;
    }
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        collect(item, depth + 1);
      }
      return;
    }
    const record = asRecord(value);
    if (record !== null) {
      for (const item of Object.values(record)) {
        collect(item, depth + 1);
      }
    }
  };

  collect(errorsOf(body) ?? asRecord(body)?.message, 0);

  return parts.join(' ').toLowerCase();
};

const SCOPE_MARKERS = [
  'missing scope',
  'required scope',
  'insufficient scope',
  'scope is missing',
  'not authorized for scope',
  'oauth scope',
  'read:graph',
];

const PERMISSION_MARKERS = [
  'forbidden',
  'unauthorized',
  'unauthorised',
  'permission',
  'not permitted',
  'access denied',
  'access_denied',
];

const RATE_MARKERS = ['rate limit', 'rate_limit', 'ratelimit', 'too many requests', 'throttl'];

const TRANSIENT_MARKERS = [
  'timeout',
  'timed out',
  'unavailable',
  'internal server error',
  'internal error',
  'temporarily',
  'try again',
  'socket hang up',
];

const matches = (haystack: string, markers: readonly string[]): boolean =>
  markers.some((marker) => haystack.includes(marker));

/**
 * Turns an HTTP status and a response body into a {@link TwgFailure}.
 *
 * Markers are checked before the status because TWG's characteristic failure is HTTP 200 with an
 * error body — the status alone would read as success. Within the markers, order is specificity:
 * a scope problem is a kind of permission problem, so it is matched first.
 *
 * An unrecognized 2xx-with-errors or 4xx is `REJECTED` rather than `TRANSIENT`: the field notes
 * say those come from a malformed request (a short operation name, an unknown field), and
 * retrying one spends the caller's budget to get the same answer. Anything else unrecognized is
 * `TRANSIENT`, which is the safe-to-retry side of the same judgement.
 *
 * Pure, so it can be property-tested alongside {@link classifyTwgResponses}.
 */
export const classifyTwgFailure = (status: number, body: unknown): TwgFailure => {
  const text = markerText(body);

  if (matches(text, SCOPE_MARKERS)) {
    return failure('MISSING_SCOPE', status);
  }
  if (status === 401 || status === 403 || matches(text, PERMISSION_MARKERS)) {
    return failure('NO_PERMISSION', status);
  }
  if (status === 429 || matches(text, RATE_MARKERS)) {
    return failure('RATE_LIMITED', status);
  }
  if (status === 408 || status >= 500 || matches(text, TRANSIENT_MARKERS)) {
    return failure('TRANSIENT', status);
  }
  if (status >= 400 || (status >= 200 && status < 300)) {
    return failure('REJECTED', status);
  }

  return failure('TRANSIENT', status);
};

/* -------------------------------------------------------------------------- */
/* Pages                                                                      */
/* -------------------------------------------------------------------------- */

/** A Relay-style connection, read out of a response body. */
export interface TwgConnection {
  readonly nodes: readonly unknown[];
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

/** One page of rows, already mapped to the domain shape. */
export interface TwgPage<T> {
  readonly rows: readonly T[];
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

/** What one page attempt produced: rows, or a category of failure. */
export type TwgPageOutcome<T> =
  | { readonly ok: true; readonly page: TwgPage<T> }
  | { readonly ok: false; readonly failure: TwgFailure };

/**
 * Walks `path` into a parsed `data` object and reads the connection at the end of it.
 *
 * Returns `null` — which the caller reads as `MALFORMED` — when the path does not resolve, when
 * neither `nodes` nor `edges` is present, or when `pageInfo.hasNextPage` exists but is not a
 * boolean. A *missing* `pageInfo` is not malformed: an unpaginated field has none, and reads as a
 * single complete page.
 *
 * Pure.
 */
export const readConnection = (data: unknown, path: readonly string[]): TwgConnection | null => {
  let node: unknown = data;

  for (const segment of path) {
    const record = asRecord(node);
    if (record === null) {
      return null;
    }
    node = record[segment];
  }

  const connection = asRecord(node);
  if (connection === null) {
    return null;
  }

  const nodes = Array.isArray(connection.nodes)
    ? connection.nodes
    : Array.isArray(connection.edges)
      ? connection.edges.map((edge) => asRecord(edge)?.node)
      : null;

  if (nodes === null) {
    return null;
  }

  const pageInfo = asRecord(connection.pageInfo);
  if (pageInfo === null) {
    return { nodes, hasNextPage: false, endCursor: null };
  }

  if (typeof pageInfo.hasNextPage !== 'boolean') {
    return null;
  }

  const endCursor =
    typeof pageInfo.endCursor === 'string' && pageInfo.endCursor.length > 0
      ? pageInfo.endCursor
      : null;

  return { nodes, hasNextPage: pageInfo.hasNextPage, endCursor };
};

/* -------------------------------------------------------------------------- */
/* Classifying a whole read (Property 34)                                     */
/* -------------------------------------------------------------------------- */

export const TWG_OUTCOMES = ['FOUND', 'NOT_FOUND', 'PARTIAL', 'UNAVAILABLE', 'ERROR'] as const;
export type TwgOutcome = (typeof TWG_OUTCOMES)[number];

/**
 * What a whole read produced: the rows, how it ended, and the Context_Completeness entry.
 *
 * `entry` is what a caller stores. The Blast_Radius resolver (task 17.3) puts the ownership read's
 * `entry` straight into `BlastRadiusResolution.ownership` and the dependency read's into
 * `.dependencies`, and passes `rows` as `impactedTeams` / `dependents`.
 *
 * `rows` and `entry` are independent on purpose: a `PARTIAL` read returns both the rows it managed
 * to read *and* a `POSSIBLY_OMITTED` entry. Rows found can only widen blast radius, never narrow
 * it, so handing them over is safe; the entry is what stops the caller reading the list as
 * complete.
 */
export interface TwgClassification<T> {
  readonly outcome: TwgOutcome;
  readonly entry: CompletenessEntry;
  readonly rows: readonly T[];
  /** Pages that returned data. */
  readonly pagesRead: number;
  /** True when pagination ended on `hasNextPage === false`. */
  readonly complete: boolean;
  /** Failure categories encountered, in order. Never carries upstream text. */
  readonly failures: readonly TwgFailure[];
}

const RETRIEVED: CompletenessEntry = Object.freeze({ state: 'RETRIEVED', reason: null });
const EMPTY: CompletenessEntry = Object.freeze({ state: 'EMPTY', reason: null });

const omitted = (reason: NonNullable<OmissionReason>): CompletenessEntry => ({
  state: 'POSSIBLY_OMITTED',
  reason,
});

/**
 * Classifies a sequence of page outcomes (Property 34).
 *
 * The rule, stated once: **`RETRIEVED` and `EMPTY` require every page to have returned data with
 * no errors, and pagination to have reached `hasNextPage === false`.** Everything else is
 * `POSSIBLY_OMITTED` with a reason. So a rate limit that arrives looking like an empty list, a
 * page guard that cut a traversal short, a deadline that ran out mid-pagination, and a scope that
 * is switched off are all distinguishable from "the graph genuinely holds nothing" — and none of
 * them can be mistaken for it.
 *
 * An empty input means no attempt produced anything, which is a failure to read rather than a
 * finding of absence: it classifies as `ERROR` / `TRANSIENT_ERROR`.
 *
 * `PARTIAL` is reserved for a read that got *some* data. When nothing was read, the outcome names
 * the cause instead: `UNAVAILABLE` for a scope or permission wall, `ERROR` for anything else. The
 * completeness entry is the same `POSSIBLY_OMITTED` either way; the distinction is for operators
 * reading a log, who can fix a scope but not a rate limit.
 *
 * Pure and total.
 */
export const classifyTwgResponses = <T>(
  pages: readonly TwgPageOutcome<T>[],
): TwgClassification<T> => {
  const succeeded = pages.filter(
    (outcome): outcome is { ok: true; page: TwgPage<T> } => outcome.ok === true,
  );
  const failures = pages
    .filter((outcome): outcome is { ok: false; failure: TwgFailure } => outcome.ok !== true)
    .map((outcome) => outcome.failure);

  const rows = succeeded.flatMap((outcome) => [...outcome.page.rows]);
  const last = succeeded.at(-1);
  const complete = failures.length === 0 && last !== undefined && last.page.hasNextPage === false;

  if (complete) {
    return {
      outcome: rows.length > 0 ? 'FOUND' : 'NOT_FOUND',
      entry: rows.length > 0 ? RETRIEVED : EMPTY,
      rows,
      pagesRead: succeeded.length,
      complete: true,
      failures: [],
    };
  }

  const reason = worstReason(failures);

  // Some data in hand -> PARTIAL. Nothing in hand -> name the wall we hit.
  const outcome: TwgOutcome =
    succeeded.length > 0
      ? 'PARTIAL'
      : reason === 'TRANSIENT_ERROR'
        ? 'ERROR'
        : 'UNAVAILABLE';

  return {
    outcome,
    entry: omitted(reason),
    rows,
    pagesRead: succeeded.length,
    complete: false,
    failures,
  };
};

/**
 * The design's `TwgResult<T>`: data, or an omission with a reason.
 *
 * Kept as a projection rather than the primary return type because it cannot express `PARTIAL` —
 * it has no slot for "here are the rows, and also they are incomplete". Callers that only need
 * the design's `TwgReader` shape use this; callers that can use partial data read
 * {@link TwgClassification} directly.
 */
export type TwgResult<T> = { data: T; omitted: false } | { omitted: true; reason: OmissionReason };

export const toTwgResult = <T>(
  classification: TwgClassification<T>,
): TwgResult<readonly T[]> =>
  classification.entry.state === 'POSSIBLY_OMITTED'
    ? { omitted: true, reason: classification.entry.reason }
    : { data: classification.rows, omitted: false };

/* -------------------------------------------------------------------------- */
/* Persisted-query registry (Req 1.8, design rule 6)                          */
/* -------------------------------------------------------------------------- */

/**
 * How a registered query is invoked.
 *
 * - `CURATED` — a curated GraphQL field. The document is sent as written.
 * - `PERSISTED` — a Cypher traversal registered ahead of time and invoked by its query key
 *   (Req 1.8). The document travels as the operation envelope; the key goes in `extensions`.
 *
 * Either way the app sends no Cypher at request time, which is what the platform requires of new
 * apps.
 */
export const PERSISTED_QUERY_KINDS = ['CURATED', 'PERSISTED'] as const;
export type PersistedQueryKind = (typeof PERSISTED_QUERY_KINDS)[number];

/**
 * One registered query: how to invoke it, where its connection lives in the response, and how to
 * read one node of it.
 *
 * `row` returns `null` for a node it cannot use (no ARI, unexpected shape). Such a node is
 * skipped rather than failing the page: the de-duplication identity downstream *is* the ARI
 * (see `ImpactedTeam.ari`), so a node without one could be neither counted nor linked to.
 */
export interface PersistedQuery<T> {
  /** Stable query key; the registry's identity and what `runPersisted` is called with. */
  readonly key: string;
  readonly kind: PersistedQueryKind;
  readonly operationName: TwgOperationName;
  readonly document: string;
  /** Path into `data` to the connection, e.g. `['teamworkGraph', 'workItem', 'dependents']`. */
  readonly connectionPath: readonly string[];
  readonly row: (node: unknown) => T | null;
}

const text = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : null;
};

/**
 * TODO(verify on the demo site): the curated TWG schema is still in Preview and the field names
 * below are the app's best reading of it. Both entries are registered as `PERSISTED` because they
 * are relationship traversals, which is the case Req 1.8 covers — if the demo site turns out to
 * expose a curated field for either, flip its `kind` to `CURATED` and drop the `extensions`
 * envelope. Neither the client's behaviour nor its classification depends on which it is.
 */
const TEAM_OWNERSHIP_QUERY: PersistedQuery<ImpactedTeam> = {
  key: 'twg.teamOwnership.v1',
  kind: 'PERSISTED',
  operationName: TWG_OPERATIONS.teamOwnership,
  document: `query ${TWG_OPERATIONS.teamOwnership}($areas: [AreaInput!]!, $first: Int!, $after: String) {
  teamworkGraph {
    ownershipByArea(areas: $areas, first: $first, after: $after) {
      nodes { team { ari name } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`,
  connectionPath: ['teamworkGraph', 'ownershipByArea'],
  row: (node) => {
    const team = asRecord(asRecord(node)?.team) ?? asRecord(node);
    const ari = text(team?.ari ?? team?.id);

    if (ari === null) {
      return null;
    }

    const name = text(team?.name);

    return name === null ? { ari } : { ari, name };
  },
};

const DEPENDENTS_QUERY: PersistedQuery<ImpactedDependent> = {
  key: 'twg.workItemDependents.v1',
  kind: 'PERSISTED',
  operationName: TWG_OPERATIONS.workItemDependents,
  document: `query ${TWG_OPERATIONS.workItemDependents}($workItemAri: ID!, $first: Int!, $after: String) {
  teamworkGraph {
    workItem(id: $workItemAri) {
      dependents(first: $first, after: $after) {
        nodes { ari type title }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`,
  connectionPath: ['teamworkGraph', 'workItem', 'dependents'],
  row: (node) => {
    const record = asRecord(node);
    const ari = text(record?.ari ?? record?.id);

    if (ari === null) {
      return null;
    }

    const type = (text(record?.type) ?? '').toUpperCase();
    const kind: ImpactedDependent['kind'] = type.includes('SERVICE') ? 'SERVICE' : 'WORK_ITEM';
    const title = text(record?.title);

    return title === null ? { ari, kind } : { ari, kind, title };
  },
};

/** Every query the app may send, keyed by query key. Nothing outside this registry is sent. */
export const PERSISTED_QUERIES: Readonly<Record<string, PersistedQuery<unknown>>> = Object.freeze({
  [TEAM_OWNERSHIP_QUERY.key]: TEAM_OWNERSHIP_QUERY as PersistedQuery<unknown>,
  [DEPENDENTS_QUERY.key]: DEPENDENTS_QUERY as PersistedQuery<unknown>,
});

/** Query keys as constants, so callers never spell one out. */
export const TWG_QUERY_KEYS = {
  teamOwnership: TEAM_OWNERSHIP_QUERY.key,
  workItemDependents: DEPENDENTS_QUERY.key,
} as const;

/** The registered query for `key`, or `null` when the key is unknown. */
export const getPersistedQuery = (key: string): PersistedQuery<unknown> | null =>
  Object.prototype.hasOwnProperty.call(PERSISTED_QUERIES, key)
    ? (PERSISTED_QUERIES[key] as PersistedQuery<unknown>)
    : null;

/* -------------------------------------------------------------------------- */
/* Client options and dependencies                                            */
/* -------------------------------------------------------------------------- */

export interface TwgClientOptions {
  /** Attempts per page, including the first. Default 3. */
  readonly maxAttemptsPerPage: number;
  /** First backoff, doubled per retry. Default 150 ms. */
  readonly baseBackoffMs: number;
  /** Backoff ceiling. Default 1200 ms. */
  readonly maxBackoffMs: number;
  /** Pagination guard. 20 pages x 25 rows is far beyond any realistic blast radius. */
  readonly maxPages: number;
  /** Rows requested per page. Curated queries cap at 25. */
  readonly pageSize: number;
  /** Per-attempt ceiling, further clamped to the deadline. Default 4000 ms. */
  readonly callTimeoutMs: number;
}

export const DEFAULT_TWG_OPTIONS: TwgClientOptions = Object.freeze({
  maxAttemptsPerPage: 3,
  baseBackoffMs: 150,
  maxBackoffMs: 1_200,
  maxPages: 20,
  pageSize: 25,
  callTimeoutMs: 4_000,
});

/** Where this module's categorical diagnostics go. */
export interface TwgLogger {
  debug(message: string, payload: unknown): void;
  warn(message: string, payload: unknown): void;
}

const defaultLogger: TwgLogger = {
  debug: (message, payload) => console.debug(message, payload),
  warn: (message, payload) => console.warn(message, payload),
};

export interface TwgClientDeps {
  /** Defaults to {@link forgeTeamworkGraphTransport}. */
  readonly transport?: TwgTransport;
  /** Injected so a test can collapse backoff to nothing. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly logger?: TwgLogger;
}

/**
 * Deterministic exponential backoff: `base x 2^(attempt-1)`, capped at `maxBackoffMs`.
 *
 * No jitter. Jitter exists to desynchronize a fleet of clients retrying in lockstep; this client
 * runs once per user request inside a bounded deadline, so there is no herd to spread — and a
 * deterministic delay is one less reason for a test to flake.
 */
export const backoffDelayMs = (attempt: number, options: TwgClientOptions): number => {
  const step = Math.max(0, Math.floor(attempt) - 1);
  const base = Number.isFinite(options.baseBackoffMs) ? Math.max(0, options.baseBackoffMs) : 0;
  const ceiling = Number.isFinite(options.maxBackoffMs)
    ? Math.max(0, options.maxBackoffMs)
    : base;

  return Math.min(ceiling, Math.floor(base * 2 ** step));
};

/** Resolved instead of thrown, so a timeout is a value the retry loop can classify. */
const TIMED_OUT = Symbol('TIMED_OUT');

/**
 * Races `work` against `ms`, always clearing the timer.
 *
 * `work` gets its own no-op rejection handler: once the race is lost, a later rejection would
 * otherwise surface as an unhandled rejection and take the Forge invocation down. Attaching a
 * second handler does not stop the race from seeing the original rejection.
 */
const withTimeout = async <T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> => {
  void work.catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      work,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};

/** A thrown transport error, read for classification markers and then discarded. */
const errorShape = (error: unknown): { status: number; body: unknown } => {
  const record = asRecord(error);
  const status =
    typeof record?.status === 'number'
      ? record.status
      : typeof record?.statusCode === 'number'
        ? record.statusCode
        : 0;
  const message =
    error instanceof Error ? error.message : typeof record?.message === 'string' ? record.message : '';

  return { status, body: { message } };
};

/* -------------------------------------------------------------------------- */
/* The client                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Reads the Teamwork Graph as the requesting user.
 *
 * Every method returns a {@link TwgClassification} and none of them throws for a graph-side
 * problem: the caller always gets rows plus a completeness entry, which is what keeps TWG
 * trouble from blocking a verdict.
 */
export interface TwgClient {
  /**
   * Runs a registered query to completion and classifies the result.
   *
   * `T` is the caller's claim about the row type for `queryKey`; the registry holds the mapper
   * that produces it. Prefer the typed methods below, which pair the two for you. An unknown key
   * is a `REJECTED` failure, not an exception.
   */
  runPersisted<T>(
    queryKey: string,
    params: Record<string, unknown>,
    actor: Actor,
    deadline: Deadline,
  ): Promise<TwgClassification<T>>;

  /**
   * Teams owning the given Declared_Areas (Req 7.1). Feeds `impactedTeams` and the
   * `TEAM_OWNERSHIP` completeness entry.
   *
   * An empty area list is answered without a call: no declared area means no owner to find, which
   * is a genuine `EMPTY` rather than something the app could not see — and it saves the
   * customer's Rovo credits.
   */
  teamOwnership(
    areas: readonly DeclaredArea[],
    actor: Actor,
    deadline: Deadline,
  ): Promise<TwgClassification<ImpactedTeam>>;

  /**
   * Work items and services depending on the Work_Item (Req 7.1). Feeds `dependents` and the
   * `DEPENDENCIES` completeness entry.
   */
  dependents(
    workItemAri: string,
    actor: Actor,
    deadline: Deadline,
  ): Promise<TwgClassification<ImpactedDependent>>;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Enough time left to be worth one more attempt; below this the deadline wins. */
const MIN_ATTEMPT_MS = 50;

export const createTwgClient = (
  deps: TwgClientDeps = {},
  overrides: Partial<TwgClientOptions> = {},
): TwgClient => {
  const transport = deps.transport ?? forgeTeamworkGraphTransport;
  const sleep = deps.sleep ?? realSleep;
  const logger = deps.logger ?? defaultLogger;
  const options: TwgClientOptions = { ...DEFAULT_TWG_OPTIONS, ...overrides };

  /** Builds the request for one page, or `null` when the query must not be sent. */
  const buildRequest = <T>(
    query: PersistedQuery<T>,
    params: Record<string, unknown>,
    cursor: string | null,
  ): TwgRequest | null => {
    if (!isValidOperationName(query.operationName) || !isSendableDocument(query.document)) {
      return null;
    }

    const variables: Record<string, unknown> = {
      ...params,
      first: options.pageSize,
      after: cursor,
    };

    return query.kind === 'PERSISTED'
      ? {
          operationName: query.operationName,
          document: query.document,
          variables,
          // Req 1.8: the traversal is registered ahead of time and invoked by key.
          extensions: { persistedQuery: { key: query.key } },
        }
      : { operationName: query.operationName, document: query.document, variables };
  };

  /** One attempt: send, then turn the response into rows or a failure (design rule 3). */
  const readPage = async <T>(
    query: PersistedQuery<T>,
    request: TwgRequest,
    budgetMs: number,
  ): Promise<TwgPageOutcome<T>> => {
    let raw: TwgRawResponse | typeof TIMED_OUT;

    try {
      raw = await withTimeout(transport(request), budgetMs);
    } catch (error: unknown) {
      const { status, body } = errorShape(error);

      return { ok: false, failure: classifyTwgFailure(status, body) };
    }

    if (raw === TIMED_OUT) {
      return { ok: false, failure: failure('TRANSIENT') };
    }

    // HTTP 200 with an `errors` body is a failure, and is the common one.
    if (errorsOf(raw.body) !== null || !raw.ok) {
      return { ok: false, failure: classifyTwgFailure(raw.status, raw.body) };
    }

    const data = asRecord(raw.body)?.data;
    if (data == null) {
      return { ok: false, failure: failure('MALFORMED', raw.status) };
    }

    const connection = readConnection(data, query.connectionPath);
    if (connection === null) {
      return { ok: false, failure: failure('MALFORMED', raw.status) };
    }

    const rows = connection.nodes
      .map((node) => query.row(node))
      .filter((row): row is T => row !== null);

    return {
      ok: true,
      page: { rows, hasNextPage: connection.hasNextPage, endCursor: connection.endCursor },
    };
  };

  /** One page, with bounded exponential backoff inside the deadline (design rule 4). */
  const runPageWithRetries = async <T>(
    query: PersistedQuery<T>,
    request: TwgRequest,
    deadline: Deadline,
  ): Promise<TwgPageOutcome<T>> => {
    let last: TwgFailure = failure('DEADLINE');

    for (let attempt = 1; attempt <= Math.max(1, options.maxAttemptsPerPage); attempt += 1) {
      const budgetMs = Math.min(options.callTimeoutMs, deadline.remainingMs());

      if (budgetMs <= 0) {
        return { ok: false, failure: attempt === 1 ? failure('DEADLINE') : last };
      }

      const outcome = await readPage(query, request, budgetMs);

      if (outcome.ok || !outcome.failure.retryable) {
        return outcome;
      }

      last = outcome.failure;

      const backoff = backoffDelayMs(attempt, options);
      const isLastAttempt = attempt >= Math.max(1, options.maxAttemptsPerPage);

      // Only sleep when the deadline can still pay for the attempt that would follow it.
      if (isLastAttempt || deadline.remainingMs() <= backoff + MIN_ATTEMPT_MS) {
        return { ok: false, failure: last };
      }

      await sleep(backoff);
    }

    return { ok: false, failure: last };
  };

  /** Pages until `hasNextPage === false`, bounded by the page guard (design rule 5). */
  const paginate = async <T>(
    query: PersistedQuery<T>,
    params: Record<string, unknown>,
    deadline: Deadline,
  ): Promise<TwgPageOutcome<T>[]> => {
    const pages: TwgPageOutcome<T>[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;

    for (let page = 0; page < Math.max(1, options.maxPages); page += 1) {
      if (deadline.expired()) {
        pages.push({ ok: false, failure: failure('DEADLINE') });

        return pages;
      }

      // The three annotations below are load-bearing, not decoration: `cursor` is reassigned
      // from a value derived from a call that takes `cursor`, and without them the inference
      // chain `request -> outcome -> next -> cursor -> request` is circular.
      const request: TwgRequest | null = buildRequest(query, params, cursor);
      if (request === null) {
        // A bad operation name or a Cypher-looking document: refused before it is sent.
        pages.push({ ok: false, failure: failure('REJECTED') });

        return pages;
      }

      const outcome: TwgPageOutcome<T> = await runPageWithRetries(query, request, deadline);
      pages.push(outcome);

      if (!outcome.ok || !outcome.page.hasNextPage) {
        return pages;
      }

      const next: string | null = outcome.page.endCursor;

      // `hasNextPage: true` with no usable cursor, or a cursor that stopped advancing, would
      // loop forever. The rows read so far stand; the read is reported incomplete.
      if (next === null || seenCursors.has(next)) {
        pages.push({ ok: false, failure: failure('PAGE_GUARD') });

        return pages;
      }

      seenCursors.add(next);
      cursor = next;
    }

    pages.push({ ok: false, failure: failure('PAGE_GUARD') });

    return pages;
  };

  /** Runs a typed registry entry and logs the outcome by category only. */
  const run = async <T>(
    query: PersistedQuery<T>,
    params: Record<string, unknown>,
    actor: Actor,
    deadline: Deadline,
  ): Promise<TwgClassification<T>> => {
    const startedAtMs = deadline.elapsedMs();
    const classification = classifyTwgResponses(await paginate(query, params, deadline));

    // Categories only: query key, operation name, outcome, failure kinds and statuses, counts,
    // and the account id Req 22.4 asks users be identified by. No response body, no error text.
    const payload = sanitizeForLog({
      queryKey: query.key,
      operationName: query.operationName,
      accountId: actor.accountId,
      origin: actor.origin,
      params,
      outcome: classification.outcome,
      state: classification.entry.state,
      reason: classification.entry.reason,
      pagesRead: classification.pagesRead,
      rowsRead: classification.rows.length,
      complete: classification.complete,
      failures: classification.failures.map((item) => ({
        kind: item.kind,
        status: item.status,
      })),
      elapsedMs: Math.max(0, deadline.elapsedMs() - startedAtMs),
    });

    if (classification.entry.state === 'POSSIBLY_OMITTED') {
      logger.warn('twg.read.incomplete', payload);
    } else {
      logger.debug('twg.read', payload);
    }

    return classification;
  };

  /** A read that never reached the graph: classified, logged, and safe to degrade around. */
  const refused = async <T>(
    query: PersistedQuery<T>,
    params: Record<string, unknown>,
    actor: Actor,
    kind: TwgFailureKind,
  ): Promise<TwgClassification<T>> => {
    const classification = classifyTwgResponses<T>([{ ok: false, failure: failure(kind) }]);

    logger.warn(
      'twg.read.refused',
      sanitizeForLog({
        queryKey: query.key,
        operationName: query.operationName,
        accountId: actor.accountId,
        params,
        outcome: classification.outcome,
        reason: classification.entry.reason,
        failures: [{ kind }],
      }),
    );

    return classification;
  };

  return {
    runPersisted: async <T>(
      queryKey: string,
      params: Record<string, unknown>,
      actor: Actor,
      deadline: Deadline,
    ): Promise<TwgClassification<T>> => {
      const query = getPersistedQuery(queryKey);

      if (query === null) {
        logger.warn(
          'twg.read.unknownQueryKey',
          sanitizeForLog({ queryKey, accountId: actor.accountId, outcome: 'ERROR' }),
        );

        return classifyTwgResponses<T>([{ ok: false, failure: failure('REJECTED') }]);
      }

      // The one cast in this module: the registry owns the mapper, the caller claims the type.
      return run(query, params, actor, deadline) as Promise<TwgClassification<T>>;
    },

    teamOwnership: async (areas, actor, deadline) => {
      const resolvable = areas
        .map((area) => ({ kind: area?.kind, value: text(area?.value) }))
        .filter((area): area is { kind: DeclaredArea['kind']; value: string } =>
          Boolean(area.kind) && area.value !== null,
        );

      if (resolvable.length === 0) {
        return {
          outcome: 'NOT_FOUND',
          entry: EMPTY,
          rows: [],
          pagesRead: 0,
          complete: true,
          failures: [],
        };
      }

      return run(TEAM_OWNERSHIP_QUERY, { areas: resolvable }, actor, deadline);
    },

    dependents: async (workItemAri, actor, deadline) => {
      const ari = text(workItemAri);

      // No ARI means the question could not be asked. That is not an answer of "none", so it
      // reads as POSSIBLY_OMITTED rather than EMPTY (Req 3.2).
      if (ari === null) {
        return refused(DEPENDENTS_QUERY, {}, actor, 'REJECTED');
      }

      return run(DEPENDENTS_QUERY, { workItemAri: ari }, actor, deadline);
    },
  };
};
