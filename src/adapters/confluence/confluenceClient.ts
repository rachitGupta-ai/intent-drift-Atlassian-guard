/**
 * Confluence boundary (Req 1.1, 3.3, 13.3, 13.4, 13.6).
 *
 * Two jobs, one wrapper:
 *
 * - **Read** the spec/requirements pages a Work_Item links to, so `IntentContractBuilder`
 *   (task 16.1) can record them as `Intent_Source`s and extract Acceptance_Criteria from their
 *   text (Req 1.1, 1.3, 1.4).
 * - **Write** the per-project Decision_Log: find or create the log page in the configured space
 *   and append one entry per Decision_Record, exactly once (Req 13.3, 13.4, 13.6).
 *
 * Four rules shape everything below.
 *
 * **1. Every call runs as the requesting user.** `asUser()`, never `asApp()` (Req 1.2, 22.1). The
 * app must not read a page the person asking cannot read, because the contract it assembles is
 * shown back to that person and scored on their behalf. The single place this is decided is
 * {@link defaultFetcher}; nothing else in this module touches `@forge/api`, and
 * `confluenceClient.test.ts` asserts `asApp` is never reached.
 *
 * **2. Confluence may not be there at all.** `manifest.yml` declares
 * `app.compatibility.confluence.required: false`, so the app can be installed in a Jira-only
 * site. A `requestConfluence` call then fails at the platform, not at the page. That is not an
 * error to propagate: the category becomes `POSSIBLY_OMITTED` and scoring continues on the
 * remaining components (Req 3.2). The first product-absent failure sets a sticky flag so the
 * rest of the request short-circuits instead of paying the same timeout per linked page.
 *
 * **3. Silence is never read as absence.** Every failure — absent product, missing scope, page
 * the user cannot see, rate limit, exhausted deadline, unparseable response — maps to a
 * {@link ConfluenceOmitted} carrying one of the three `OmissionReason` values, and
 * {@link confluencePagesCompleteness} turns those into a `POSSIBLY_OMITTED` `CompletenessEntry`
 * (Req 3.2, 3.3). `EMPTY` is reserved for "the Work_Item links no pages". Page text that could
 * not be read is `null`; it is never guessed, summarized from the title, or filled in from a
 * cache of a different page. A read failure can only ever *tighten* a verdict, through
 * `PARTIAL_CONTEXT` (Req 3.5) and the renormalization in `compositeScore` — it can never
 * loosen one, because no code path here returns content it did not receive.
 *
 * **4. Nothing here decides anything.** Classification of an HTTP status into an
 * `OmissionReason`, parsing a page reference, flattening storage format to text, and rendering a
 * log entry are all total functions of their inputs, exported for test. Scoring, thresholds, and
 * verdicts live in `src/core/`.
 *
 * ## Scope budget
 *
 * The manifest declares exactly two Confluence scopes, and this module stays inside them:
 *
 * | Scope | What it buys here |
 * |---|---|
 * | `read:confluence-content.summary` | `GET /wiki/rest/api/content/{id}` and title search: id, title, space, **version**, links |
 * | `write:confluence-content` | `POST /wiki/rest/api/content`: create the Decision_Log page and its entry pages |
 *
 * Two consequences follow, and both are deliberate:
 *
 * - **Page *bodies* are out of scope.** The summary scope excludes content bodies; expanding
 *   `body.storage` on a `.summary`-only install is rejected with "scope does not match". So
 *   {@link ConfluenceClient.readIntentPage} fetches the summary first (always permitted) and then
 *   *attempts* the body as a separate, best-effort call. A rejected body read leaves the
 *   `Intent_Source` recorded with its real title and version, `bodyText: null`, and a
 *   `MISSING_SCOPE` omission. Reading page text on every site needs
 *   `read:confluence-content.all`, which is a scope change and therefore a major version bump
 *   (`forge deploy` then `forge install --upgrade`) — see the TODO on {@link PAGE_BODY_EXPAND}.
 * - **Idempotency is carried by page titles, not by content properties.** Content properties
 *   need `read:confluence-props` / `write:confluence-props`, which the app does not declare, and
 *   appending to a page body would need to read that body first — also out of scope. So the
 *   Decision_Log is a parent page with one child page per Decision_Record, whose title embeds the
 *   marker `idg:record:<id>` (the shape Confluence's own Decisions blueprint uses). Titles are
 *   unique per space, which makes Req 13.6 hold at the platform level: a duplicate append finds
 *   the existing entry, and a racing append loses the create with a title conflict, which is
 *   read as "already recorded" rather than as a failure.
 */

import api, { route } from '@forge/api';

import type { APIResponse, RequestInit as ForgeRequestInit, Route } from '@forge/api';

import type { Deadline } from '../../core/deadline';
import type { SecretPattern } from '../../core/redact';
import { redactSecrets, sanitizeForLog } from '../../core/redact';
import type {
  AcceptanceCriterion,
  AuthorshipType,
  CompletenessEntry,
  DriftScoreValue,
  IntentSource,
  OmissionReason,
  ReasonCode,
  VerdictAction,
} from '../../core/types';

/* -------------------------------------------------------------------------- */
/* Results                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Why a Confluence read or write did not produce data. Finer-grained than `OmissionReason`: the
 * reason is what a Verdict and the panel's partial-context warning cite, the code is what a log
 * line and a test assert on.
 */
export const CONFLUENCE_OMISSION_CODES = [
  /** Confluence is not installed on this site, or the app is not connected to it. */
  'PRODUCT_ABSENT',
  /** The app lacks the scope for the endpoint it called (e.g. a page body on a summary-only install). */
  'MISSING_SCOPE',
  /** 403: the requesting user may not read the page. */
  'FORBIDDEN',
  /** 404: for a reference that exists, Confluence hides unreadable pages behind "not found". */
  'NOT_FOUND',
  /** 429, with or without a usable `Retry-After`. */
  'RATE_LIMITED',
  /** 5xx. */
  'SERVER_ERROR',
  /** The request never reached a response: transport failure or per-attempt abort. */
  'NETWORK_ERROR',
  /** No budget left to spend on this call (Req 11.1). */
  'DEADLINE_EXCEEDED',
  /** A 2xx whose body was not the JSON shape the endpoint documents. */
  'MALFORMED_RESPONSE',
  /** A 4xx the app cannot act on; recorded rather than silently treated as empty. */
  'REJECTED',
] as const;
export type ConfluenceOmissionCode = (typeof CONFLUENCE_OMISSION_CODES)[number];

/** A non-null `OmissionReason`: the three causes a `POSSIBLY_OMITTED` category can name. */
export type ConfluenceOmissionReason = Exclude<OmissionReason, null>;

/**
 * The code → reason mapping, as data so it can be asserted exhaustively.
 *
 * `NOT_FOUND` maps to `NO_PERMISSION` on purpose. Confluence answers 404 both for a page that
 * was deleted and for one the user may not see, and it does so deliberately, to avoid
 * confirming that a page exists. Since this client is only ever handed a reference that some
 * other system of record says exists, `NO_PERMISSION` is the accurate reading and the
 * conservative one: it says "there may be content here that you are not seeing" rather than
 * "there is nothing here" (Req 3.3).
 *
 * `PRODUCT_ABSENT` maps to `MISSING_SCOPE` because that is the closest of the three: the
 * capability is missing at the installation level rather than at the object level, and it will
 * not fix itself on retry.
 */
export const OMISSION_REASON_BY_CODE: Readonly<
  Record<ConfluenceOmissionCode, ConfluenceOmissionReason>
> = Object.freeze({
  PRODUCT_ABSENT: 'MISSING_SCOPE',
  MISSING_SCOPE: 'MISSING_SCOPE',
  FORBIDDEN: 'NO_PERMISSION',
  NOT_FOUND: 'NO_PERMISSION',
  RATE_LIMITED: 'TRANSIENT_ERROR',
  SERVER_ERROR: 'TRANSIENT_ERROR',
  NETWORK_ERROR: 'TRANSIENT_ERROR',
  DEADLINE_EXCEEDED: 'TRANSIENT_ERROR',
  MALFORMED_RESPONSE: 'TRANSIENT_ERROR',
  REJECTED: 'TRANSIENT_ERROR',
});

/** A read or write that produced nothing usable, and why. Never thrown, always returned. */
export interface ConfluenceOmitted {
  readonly omitted: true;
  readonly reason: ConfluenceOmissionReason;
  readonly code: ConfluenceOmissionCode;
  /** HTTP status, when the call reached a response. */
  readonly status?: number;
}

/** Data, or a classified omission. Mirrors `TwgResult` so the builder folds both the same way. */
export type ConfluenceResult<T> = { readonly omitted: false; readonly data: T } | ConfluenceOmitted;

/** Builds an omission from its code, deriving the `OmissionReason` from the table above. */
export const omit = (code: ConfluenceOmissionCode, status?: number): ConfluenceOmitted =>
  status === undefined
    ? { omitted: true, reason: OMISSION_REASON_BY_CODE[code], code }
    : { omitted: true, reason: OMISSION_REASON_BY_CODE[code], code, status };

/** Narrows a {@link ConfluenceResult} to its omitted variant. */
export const isOmitted = <T>(result: ConfluenceResult<T>): result is ConfluenceOmitted =>
  result.omitted;

/* -------------------------------------------------------------------------- */
/* Page shapes                                                                */
/* -------------------------------------------------------------------------- */

/** A page reference as it arrives from Jira remote links or the Teamwork Graph. */
export interface ConfluencePageRef {
  /** Numeric content id, the only form the REST API accepts. */
  readonly pageId: string;
  /** The ARI, when the reference was one. */
  readonly ari?: string;
  /** The URL, when the reference was one. */
  readonly url?: string;
  /** The reference exactly as supplied, used verbatim as the `Intent_Source.ref` (Req 1.3). */
  readonly raw: string;
}

/** What `read:confluence-content.summary` yields for a page. */
export interface ConfluencePageSummary {
  readonly id: string;
  readonly title: string;
  readonly spaceKey?: string;
  /**
   * Confluence version number. This is the contract cache's change marker for a page source:
   * an unchanged version means the page cannot have changed, so a cached contract stands
   * (Req 2.3, 6.6 caching discussion in the design).
   */
  readonly version: number;
  /** Absolute page URL when `_links` gave enough to build one. */
  readonly url?: string;
}

/**
 * A linked page as an Intent_Source, with its text when the install allows reading it.
 *
 * `bodyText` is `null` whenever the body could not be read, and `bodyOmission` says why. The two
 * are never both absent and never both present.
 */
export interface ConfluenceIntentPage {
  readonly summary: ConfluencePageSummary;
  /** Ready for `IntentContract.intentSources` (Req 1.3). */
  readonly source: IntentSource;
  /** Plain text, secrets redacted. `null` when unreadable — never fabricated. */
  readonly bodyText: string | null;
  /** Set iff `bodyText` is `null`. */
  readonly bodyOmission: ConfluenceOmitted | null;
}

/** The result of reading every linked page for one Work_Item. */
export interface ConfluenceIntentPagesRead {
  /** The pages that were readable, in the order their references were supplied. */
  readonly pages: readonly ConfluenceIntentPage[];
  /** `pages.map(p => p.source)`, the shape the contract stores (Req 1.3). */
  readonly sources: readonly IntentSource[];
  /** The `CONFLUENCE_PAGES` entry of the Context_Completeness report (Req 3.1). */
  readonly completeness: CompletenessEntry;
  /** Every page-level and body-level omission, for the panel's partial-context warning (Req 3.4). */
  readonly omissions: readonly ConfluenceOmitted[];
}

/* -------------------------------------------------------------------------- */
/* Decision_Log shapes                                                        */
/* -------------------------------------------------------------------------- */

/**
 * One Decision_Log entry (Req 13.3). Assembled by `WriteBackService` from a Decision_Record;
 * this module only renders and posts it.
 */
export interface DecisionLogEntry {
  /** Decision_Record id. The idempotency marker is derived from it (Req 13.6). */
  readonly recordId: string;
  /** Space holding the project's Decision_Log page, from Drift_Configuration (Req 13.4). */
  readonly spaceKey: string;
  /** Title of the project's Decision_Log page, e.g. `Intent Drift Guard Decision Log - IDG`. */
  readonly logPageTitle: string;
  readonly workItemKey?: string;
  readonly action: VerdictAction;
  readonly driftScore: DriftScoreValue;
  readonly decidingRule: string;
  readonly reasonCodes?: readonly ReasonCode[];
  readonly authorshipType?: AuthorshipType;
  /** Criteria the Verdict flagged, listed so the log explains itself (Req 14.4). */
  readonly unaddressedCriteria?: readonly AcceptanceCriterion[];
  readonly outOfScopePaths?: readonly string[];
  /** Deep link back to the Issue_Panel (Req 13.2). */
  readonly panelUrl?: string;
  /** ISO instant from the Decision_Record, not a clock read. */
  readonly createdAt: string;
}

/** `CREATED` on the first append for a record; `ALREADY_RECORDED` on every later one (Req 13.6). */
export const DECISION_LOG_OUTCOMES = ['CREATED', 'ALREADY_RECORDED'] as const;
export type DecisionLogOutcome = (typeof DECISION_LOG_OUTCOMES)[number];

export interface DecisionLogAppend {
  readonly logPage: ConfluencePageSummary;
  /** Id of the entry page, when this call or a previous one created it. */
  readonly entryPageId: string | null;
  readonly outcome: DecisionLogOutcome;
}

/** Hidden marker prefix; the whole marker is `idg:record:<recordId>` (Req 13.6). */
export const DECISION_MARKER_PREFIX = 'idg:record:';

/** The idempotency marker for a Decision_Record. */
export const decisionMarker = (recordId: string): string =>
  `${DECISION_MARKER_PREFIX}${recordId}`;

/** Prefix of every entry-page title, so a space's entries are recognizable at a glance. */
export const DECISION_ENTRY_TITLE_PREFIX = 'Intent Drift Guard decision ';

/**
 * Title of the entry page for a Decision_Record. Titles are unique per Confluence space, so this
 * *is* the idempotency key (Req 13.6).
 */
export const decisionEntryTitle = (recordId: string): string =>
  `${DECISION_ENTRY_TITLE_PREFIX}${decisionMarker(recordId)}`;

/* -------------------------------------------------------------------------- */
/* Page reference parsing                                                     */
/* -------------------------------------------------------------------------- */

/** `ari:cloud:confluence:<siteId>:page/<id>`, with `blogpost` and `content` accepted too. */
const ARI_PAGE = /^ari:cloud:confluence:[^:]*:(?:page|blogpost|content)\/(\d+)$/i;
/** `/wiki/spaces/KEY/pages/12345/Some+Title`, also `/pages/12345`. */
const URL_PAGE_PATH = /\/pages\/(?:viewpage\.action)?(\d+)(?:\/|$|\?)/;
/** Legacy `/pages/viewpage.action?pageId=12345`. */
const URL_PAGE_QUERY = /[?&]pageId=(\d+)\b/;
/** A bare content id. */
const BARE_ID = /^\d+$/;

/**
 * True for the only id shape the REST API accepts. Checked before a path interpolation, so a
 * reference that arrived from an upstream system can never reshape the URL being called.
 */
export const isContentId = (value: string): boolean =>
  typeof value === 'string' && BARE_ID.test(value);

/**
 * Extracts the content id from a page reference, or returns `null` when the reference is not a
 * Confluence page.
 *
 * Returning `null` rather than throwing matters: the builder feeds this whatever Jira remote
 * links and the Teamwork Graph report, which includes links to things that are not pages. An
 * unparseable reference is simply not a Confluence source — it is not an omission, because there
 * was never a page to omit.
 */
export const parsePageRef = (ref: string): ConfluencePageRef | null => {
  if (typeof ref !== 'string') {
    return null;
  }

  const raw = ref.trim();
  if (raw.length === 0) {
    return null;
  }

  if (BARE_ID.test(raw)) {
    return { pageId: raw, raw };
  }

  const ari = ARI_PAGE.exec(raw);
  if (ari?.[1] !== undefined) {
    return { pageId: ari[1], ari: raw, raw };
  }

  if (/^https?:\/\//i.test(raw) || raw.startsWith('/')) {
    const fromQuery = URL_PAGE_QUERY.exec(raw);
    if (fromQuery?.[1] !== undefined) {
      return { pageId: fromQuery[1], url: raw, raw };
    }
    const fromPath = URL_PAGE_PATH.exec(raw);
    if (fromPath?.[1] !== undefined) {
      return { pageId: fromPath[1], url: raw, raw };
    }
  }

  return null;
};

/* -------------------------------------------------------------------------- */
/* Storage format -> text                                                     */
/* -------------------------------------------------------------------------- */

const ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
  '&nbsp;': ' ',
});

/** Block-level tags whose close becomes a newline, so headings and list items stay separated. */
const BLOCK_CLOSE =
  /<\/(?:p|div|li|ul|ol|h[1-6]|tr|table|tbody|blockquote|ac:task|ac:layout-cell|ac:rich-text-body)\s*>/gi;

/**
 * Flattens Confluence storage format (XHTML plus `ac:`/`ri:` macro elements) to plain text.
 *
 * The output feeds Acceptance_Criteria extraction in task 16.1, which works on headings,
 * checklists, and "Given/When/Then" lines — so line structure is preserved while markup is not.
 * Extraction itself stays in the service layer; this is a format conversion, not an
 * interpretation of the page.
 *
 * Secrets are redacted here, at the boundary, because this text goes on to the Criteria_Coverage
 * payload (Req 6.7, 22.5). Redacting at the edge means no later caller has to remember to.
 */
export const storageToText = (
  storage: string,
  patterns: readonly SecretPattern[] = [],
): string => {
  if (typeof storage !== 'string' || storage.length === 0) {
    return '';
  }

  const text = storage
    // Comments can hold our own markers and stale drafts; neither is page text.
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(BLOCK_CLOSE, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[#A-Za-z0-9]+;/g, (entity) => ENTITIES[entity.toLowerCase()] ?? ' ')
    // Collapse runs of spaces, then runs of blank lines, keeping at most one blank line.
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return redactSecrets(text, patterns);
};

/** XML-escapes a value bound for storage format. */
export const escapeXml = (value: string): string =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/* -------------------------------------------------------------------------- */
/* Completeness                                                               */
/* -------------------------------------------------------------------------- */

/** Most systemic cause first: an installation-level gap explains more than an object-level one. */
const REASON_PRECEDENCE: readonly ConfluenceOmissionReason[] = [
  'MISSING_SCOPE',
  'NO_PERMISSION',
  'TRANSIENT_ERROR',
];

/**
 * The `CONFLUENCE_PAGES` entry of the Context_Completeness report (Req 3.1, 3.2, 3.3).
 *
 * - No references at all → `EMPTY`. The Work_Item links no pages; that is a fact, not a gap.
 *   (Whether the *references* were readable is Jira's category, not this one.)
 * - Any omission, at page or body level → `POSSIBLY_OMITTED`, naming the most systemic reason.
 *   This is the only branch that can set `Partial_Context`, and it never clears it.
 * - Otherwise → `RETRIEVED`.
 *
 * Pure and total: same inputs, same entry, no clock, no I/O.
 */
export const confluencePagesCompleteness = (
  refCount: number,
  omissions: readonly ConfluenceOmitted[],
): CompletenessEntry => {
  if (!Number.isFinite(refCount) || refCount <= 0) {
    return { state: 'EMPTY', reason: null };
  }

  if (omissions.length === 0) {
    return { state: 'RETRIEVED', reason: null };
  }

  const reason =
    REASON_PRECEDENCE.find((candidate) =>
      omissions.some((omission) => omission.reason === candidate),
    ) ?? 'TRANSIENT_ERROR';

  return { state: 'POSSIBLY_OMITTED', reason };
};

/* -------------------------------------------------------------------------- */
/* HTTP plumbing                                                              */
/* -------------------------------------------------------------------------- */

/** The one call shape this module makes against the platform. */
export type ConfluenceFetcher = (
  url: Route,
  init?: ForgeRequestInit,
) => Promise<APIResponse>;

/** Structured log sink. Fields are sanitized before they arrive (Req 22.4). */
export type AdapterLogger = (event: string, fields: unknown) => void;

export interface ConfluenceClientDeps {
  /**
   * Overrides the platform call. Production leaves this unset, which binds
   * {@link defaultFetcher} — `asUser()`, every time.
   */
  readonly requestConfluence?: ConfluenceFetcher;
  /** ISO instant for `Intent_Source.retrievedAt`. Defaults to the wall clock (adapters may). */
  readonly nowIso?: () => string;
  /** Backoff sleep, injectable so tests do not wait. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: AdapterLogger;
  /** Attempts per call, including the first. Default {@link DEFAULT_MAX_ATTEMPTS}. */
  readonly maxAttempts?: number;
  /** Site-configured secret patterns, added to the built-ins (Req 22.5). */
  readonly secretPatterns?: readonly SecretPattern[];
}

/** First backoff, doubled per retry and capped. */
export const BASE_BACKOFF_MS = 200;
export const MAX_BACKOFF_MS = 2_000;
/** Enough to ride out one rate limit without eating a 12 s action budget. */
export const DEFAULT_MAX_ATTEMPTS = 3;
/** Below this there is no point starting a call; the time is better left to the fallback. */
export const MIN_CALL_BUDGET_MS = 50;

/**
 * Expansions for a page body.
 *
 * TODO(scope, Req 1.4): reading page text on every install needs
 * `read:confluence-content.all` in `manifest.yml`. With only
 * `read:confluence-content.summary` this expansion is rejected, and the page is recorded as an
 * Intent_Source with `bodyText: null` plus a `MISSING_SCOPE` omission. Adding the scope is a
 * major version upgrade (`forge deploy`, then `forge install --upgrade`), so it is a deliberate
 * decision for the demo-site pass (task 31) rather than a silent widening here.
 */
export const PAGE_BODY_EXPAND = 'body.storage,version,space';
/** Expansions that stay inside `read:confluence-content.summary`. */
export const PAGE_SUMMARY_EXPAND = 'version,space';

/** Error names the platform uses when Confluence itself is not reachable for this app. */
const PRODUCT_ABSENT_ERROR_NAMES = new Set(['RequestProductNotAllowedError']);
/** Error names that mean "this app may not call that endpoint". */
const NOT_ALLOWED_ERROR_NAMES = new Set([
  'ProductEndpointNotAllowedError',
  'NotAllowedError',
  'InvalidWorkspaceRequestedError',
]);
/** Last-resort text match for a product that is absent rather than merely unauthorized. */
const PRODUCT_ABSENT_TEXT = /not installed|not provisioned|no confluence|confluence is not/i;

const errorName = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error;

/**
 * Classifies a thrown platform error. Reads `error.message` to tell "Confluence is absent" from
 * "that call was refused" — but only the derived code is ever logged or returned, never the
 * message, which can carry a URL, a token, or a response fragment (Req 22.4).
 */
export const classifyThrown = (error: unknown): ConfluenceOmitted => {
  const name = errorName(error);
  const message = error instanceof Error ? error.message : '';

  if (PRODUCT_ABSENT_ERROR_NAMES.has(name) || PRODUCT_ABSENT_TEXT.test(message)) {
    return omit('PRODUCT_ABSENT');
  }
  if (NOT_ALLOWED_ERROR_NAMES.has(name)) {
    return omit('MISSING_SCOPE');
  }
  if (name === 'AbortError' || name === 'TimeoutError') {
    return omit('NETWORK_ERROR');
  }
  return omit('NETWORK_ERROR');
};

/**
 * Classifies an HTTP status.
 *
 * 401 is a scope problem, not a user problem: user-level denial arrives as 403 or 404. A 2xx
 * other than the documented ones is treated as a malformed response rather than as success,
 * because this client's callers must be able to trust `omitted: false`.
 */
export const classifyStatus = (status: number): ConfluenceOmitted | null => {
  if (status >= 200 && status < 300) {
    return null;
  }
  switch (status) {
    case 401:
      return omit('MISSING_SCOPE', status);
    case 403:
      return omit('FORBIDDEN', status);
    case 404:
      return omit('NOT_FOUND', status);
    case 429:
      return omit('RATE_LIMITED', status);
    default:
      return status >= 500 ? omit('SERVER_ERROR', status) : omit('REJECTED', status);
  }
};

/** Codes worth another attempt inside the caller's deadline. */
const RETRYABLE: ReadonlySet<ConfluenceOmissionCode> = new Set<ConfluenceOmissionCode>([
  'RATE_LIMITED',
  'SERVER_ERROR',
  'NETWORK_ERROR',
]);

/**
 * `Retry-After` in milliseconds, unclamped.
 *
 * Deliberately not capped at {@link MAX_BACKOFF_MS}: the cap bounds *our* exponential backoff,
 * while this is the server saying how long it will keep refusing. Capping it would turn "come
 * back in two minutes" into a 2 s retry that is certain to fail, and would hide the one fact the
 * caller needs — that this request cannot be served inside its budget.
 */
const retryAfterMs = (response: APIResponse): number | null => {
  const header = response.headers?.get?.('retry-after');
  if (header == null) {
    return null;
  }
  const seconds = Number.parseFloat(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : null;
};

const backoffMs = (attempt: number): number =>
  Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * The only place `@forge/api` identity is chosen: `asUser()`, so Confluence applies the
 * requesting user's page restrictions and space permissions (Req 1.2, 22.1). `asApp()` would
 * read pages the user cannot see and quietly turn the contract into a disclosure channel.
 */
const defaultFetcher: ConfluenceFetcher = (url, init) => api.asUser().requestConfluence(url, init);

/* -------------------------------------------------------------------------- */
/* Client                                                                     */
/* -------------------------------------------------------------------------- */

export interface ConfluenceClient {
  /**
   * True once a call has established that Confluence is not available to this installation. The
   * builder uses it to skip page reads, and the panel to explain why pages are missing.
   */
  readonly isProductAbsent: () => boolean;

  /** Summary fields for one page, including the version used for cache change detection. */
  readPageSummary(pageId: string, deadline: Deadline): Promise<ConfluenceResult<ConfluencePageSummary>>;

  /** One linked page as an Intent_Source, with its text when the install permits reading it. */
  readIntentPage(
    ref: ConfluencePageRef,
    deadline: Deadline,
  ): Promise<ConfluenceResult<ConfluenceIntentPage>>;

  /** Every linked page, folded into sources plus one Context_Completeness entry (Req 3.1). */
  readIntentPages(
    refs: readonly string[],
    deadline: Deadline,
  ): Promise<ConfluenceIntentPagesRead>;

  /** The project's Decision_Log page, or `null` when the space has no page with that title. */
  findPageByTitle(
    spaceKey: string,
    title: string,
    deadline: Deadline,
  ): Promise<ConfluenceResult<ConfluencePageSummary | null>>;

  /** The project's Decision_Log page, created if absent (Req 13.4). */
  findOrCreateDecisionLogPage(
    spaceKey: string,
    title: string,
    deadline: Deadline,
  ): Promise<ConfluenceResult<ConfluencePageSummary>>;

  /** Appends one Decision_Record entry, exactly once (Req 13.3, 13.6). */
  appendDecisionLogEntry(
    entry: DecisionLogEntry,
    deadline: Deadline,
  ): Promise<ConfluenceResult<DecisionLogAppend>>;
}

/** Shape of a `/wiki/rest/api/content` item, as far as this client relies on it. */
interface RawContent {
  id?: unknown;
  title?: unknown;
  version?: { number?: unknown };
  space?: { key?: unknown };
  body?: { storage?: { value?: unknown } };
  _links?: { webui?: unknown; base?: unknown; self?: unknown };
}

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

/** Parses a content item into a summary, or `null` when the mandatory fields are missing. */
export const toPageSummary = (raw: unknown): ConfluencePageSummary | null => {
  if (raw === null || typeof raw !== 'object') {
    return null;
  }
  const content = raw as RawContent;
  const id = asString(content.id) ?? (typeof content.id === 'number' ? String(content.id) : undefined);
  if (id === undefined) {
    return null;
  }

  const versionNumber = content.version?.number;
  const base = asString(content._links?.base);
  const webui = asString(content._links?.webui);

  const summary: {
    id: string;
    title: string;
    spaceKey?: string;
    version: number;
    url?: string;
  } = {
    id,
    title: asString(content.title) ?? '',
    version: typeof versionNumber === 'number' && Number.isFinite(versionNumber) ? versionNumber : 0,
  };

  const spaceKey = asString(content.space?.key);
  if (spaceKey !== undefined) {
    summary.spaceKey = spaceKey;
  }
  if (webui !== undefined) {
    summary.url = base !== undefined ? `${base}${webui}` : webui;
  }
  return summary;
};

/** Renders a Decision_Log entry page in storage format. */
export const renderDecisionEntryStorage = (
  entry: DecisionLogEntry,
  patterns: readonly SecretPattern[] = [],
): string => {
  const safe = (value: string): string => escapeXml(redactSecrets(value, patterns));
  const score = typeof entry.driftScore === 'number' ? entry.driftScore.toFixed(3) : entry.driftScore;

  const rows: string[] = [
    `<tr><th>Verdict</th><td>${safe(entry.action)}</td></tr>`,
    `<tr><th>Drift score</th><td>${safe(score)}</td></tr>`,
    `<tr><th>Deciding rule</th><td>${safe(entry.decidingRule)}</td></tr>`,
    `<tr><th>Recorded at</th><td>${safe(entry.createdAt)}</td></tr>`,
    `<tr><th>Decision record</th><td>${safe(entry.recordId)}</td></tr>`,
  ];
  if (entry.workItemKey !== undefined) {
    rows.splice(1, 0, `<tr><th>Work item</th><td>${safe(entry.workItemKey)}</td></tr>`);
  }
  if (entry.authorshipType !== undefined) {
    rows.push(`<tr><th>Authorship</th><td>${safe(entry.authorshipType)}</td></tr>`);
  }
  if (entry.reasonCodes !== undefined && entry.reasonCodes.length > 0) {
    rows.push(`<tr><th>Reason codes</th><td>${safe(entry.reasonCodes.join(', '))}</td></tr>`);
  }

  const list = (heading: string, items: readonly string[]): string =>
    items.length === 0
      ? ''
      : `<h3>${escapeXml(heading)}</h3><ul>${items
          .map((item) => `<li>${safe(item)}</li>`)
          .join('')}</ul>`;

  const criteria = (entry.unaddressedCriteria ?? []).map(
    (criterion) => `${criterion.id}: ${criterion.text}`,
  );
  const link =
    entry.panelUrl === undefined
      ? ''
      : `<p><a href="${safe(entry.panelUrl)}">Open in the Intent Drift Guard panel</a></p>`;

  // The marker is written as an XHTML comment so it survives edits, stays invisible to readers,
  // and is dropped by storageToText. The title carries the authoritative copy (Req 13.6).
  return [
    `<!-- ${escapeXml(decisionMarker(entry.recordId))} -->`,
    `<table><tbody>${rows.join('')}</tbody></table>`,
    list('Unaddressed acceptance criteria', criteria),
    list('Changed paths outside declared areas', [...(entry.outOfScopePaths ?? [])]),
    link,
  ]
    .filter((part) => part.length > 0)
    .join('');
};

/** Body for the Decision_Log parent page, created once per project (Req 13.4). */
const renderLogPageStorage = (title: string): string =>
  `<p>${escapeXml(
    'Append-only log of Intent Drift Guard verdicts and approval outcomes. Each decision is a child page of this one; entries are written by the app and should not be edited.',
  )}</p><p><em>${escapeXml(title)}</em></p>`;

/**
 * Builds the Confluence client.
 *
 * Every method resolves — none rejects. A caller that gets `omitted: true` records a
 * `POSSIBLY_OMITTED` category and carries on; a caller that gets `omitted: false` has data the
 * requesting user is allowed to see.
 */
export const createConfluenceClient = (deps: ConfluenceClientDeps = {}): ConfluenceClient => {
  const fetcher = deps.requestConfluence ?? defaultFetcher;
  const nowIso = deps.nowIso ?? ((): string => new Date().toISOString());
  const sleep = deps.sleep ?? defaultSleep;
  const log = deps.log ?? ((): void => undefined);
  const maxAttempts = Math.max(1, Math.floor(deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  const patterns = deps.secretPatterns ?? [];

  /**
   * Sticky once Confluence turns out to be unavailable. A Jira-only install would otherwise pay
   * the same failure for every linked page, every component, every request.
   */
  let productAbsent = false;

  /** Logs an omission as code + status only. No message, no URL, no response body (Req 22.4). */
  const logOmission = (operation: string, omission: ConfluenceOmitted, extra?: unknown): void => {
    log(
      'confluence.omitted',
      sanitizeForLog(
        {
          operation,
          code: omission.code,
          reason: omission.reason,
          status: omission.status,
          detail: extra,
        },
        patterns,
      ),
    );
  };

  const note = (event: string, fields: unknown): void => {
    log(event, sanitizeForLog(fields, patterns));
  };

  /** One attempt, aborted when its slice of the deadline runs out. */
  const callOnce = async (
    url: Route,
    init: ForgeRequestInit | undefined,
    timeoutMs: number,
  ): Promise<{ response: APIResponse } | { thrown: ConfluenceOmitted }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetcher(url, { ...init, signal: controller.signal });
      return { response };
    } catch (error: unknown) {
      return { thrown: classifyThrown(error) };
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * Issues a request, retrying rate-limit, 5xx, and transport failures with bounded exponential
   * backoff, strictly inside `deadline` (Req 11.1). The deadline wins every argument: a retry
   * that would not fit is not attempted, and an exhausted budget is reported as
   * `DEADLINE_EXCEEDED` rather than waited out.
   *
   * The route arrives as a factory because `route` throws on a path parameter that could escape
   * its segment. Building it in here is what lets this module promise that no method ever
   * rejects: a rejected route becomes a `REJECTED` omission like any other refusal.
   */
  const request = async (
    operation: string,
    buildRoute: () => Route,
    init: ForgeRequestInit | undefined,
    deadline: Deadline,
  ): Promise<ConfluenceResult<unknown>> => {
    if (productAbsent) {
      return omit('PRODUCT_ABSENT');
    }

    let url: Route;
    try {
      url = buildRoute();
    } catch (error: unknown) {
      const omission = omit('REJECTED');
      logOmission(operation, omission, { route: 'UNSAFE', error: errorName(error) });
      return omission;
    }

    let last: ConfluenceOmitted = omit('NETWORK_ERROR');

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      /** A `Retry-After` this attempt's response asked for, in milliseconds. */
      let advisedWaitMs = 0;
      const remaining = deadline.remainingMs();
      if (remaining < MIN_CALL_BUDGET_MS) {
        const omission = omit('DEADLINE_EXCEEDED');
        logOmission(operation, omission, { attempt, remaining });
        return omission;
      }

      const outcome = await callOnce(url, init, remaining);

      if ('thrown' in outcome) {
        last = outcome.thrown;
        if (last.code === 'PRODUCT_ABSENT') {
          // Confluence is not there. Nothing retried or read later can change that.
          productAbsent = true;
          logOmission(operation, last, { attempt });
          return last;
        }
      } else {
        const { response } = outcome;
        const failure = classifyStatus(response.status);
        if (failure === null) {
          try {
            return { omitted: false, data: await response.json() };
          } catch {
            // A 2xx that is not JSON is not a success this client can hand on.
            last = omit('MALFORMED_RESPONSE', response.status);
            logOmission(operation, last, { attempt });
            return last;
          }
        }
        last = failure;
        if (failure.code === 'RATE_LIMITED') {
          // Honour `Retry-After` when Confluence sends one, but never wait past the deadline:
          // an advised pause the budget cannot absorb means give up now and let the caller
          // record POSSIBLY_OMITTED while there is still time to score the rest.
          const advised = retryAfterMs(response);
          if (advised !== null) {
            if (advised > deadline.remainingMs()) {
              const omission = omit('RATE_LIMITED', response.status);
              logOmission(operation, omission, { attempt, advisedMs: advised });
              return omission;
            }
            advisedWaitMs = advised;
          }
        }
      }

      if (!RETRYABLE.has(last.code) || attempt === maxAttempts) {
        logOmission(operation, last, { attempt });
        return last;
      }

      const wait = Math.min(
        Math.max(backoffMs(attempt), advisedWaitMs),
        Math.max(0, deadline.remainingMs() - MIN_CALL_BUDGET_MS),
      );
      if (wait <= 0) {
        const omission = omit('DEADLINE_EXCEEDED');
        logOmission(operation, omission, { attempt });
        return omission;
      }
      note('confluence.retry', { operation, attempt, waitMs: wait, code: last.code });
      await sleep(wait);
    }

    logOmission(operation, last, { attempt: maxAttempts });
    return last;
  };

  const readPageSummary = async (
    pageId: string,
    deadline: Deadline,
  ): Promise<ConfluenceResult<ConfluencePageSummary>> => {
    if (!isContentId(pageId)) {
      const omission = omit('REJECTED');
      logOmission('readPageSummary', omission, { pageId: 'NOT_A_CONTENT_ID' });
      return omission;
    }
    const result = await request(
      'readPageSummary',
      () => route`/wiki/rest/api/content/${pageId}?expand=${PAGE_SUMMARY_EXPAND}`,
      undefined,
      deadline,
    );
    if (isOmitted(result)) {
      return result;
    }
    const summary = toPageSummary(result.data);
    if (summary === null) {
      const omission = omit('MALFORMED_RESPONSE');
      logOmission('readPageSummary', omission, { pageId });
      return omission;
    }
    return { omitted: false, data: summary };
  };

  /**
   * Best-effort page text. A `MISSING_SCOPE` here is the expected outcome on a site installed
   * with only `read:confluence-content.summary` (see {@link PAGE_BODY_EXPAND}), which is why the
   * caller keeps the summary and records the body as omitted instead of dropping the source.
   */
  const readPageBody = async (
    pageId: string,
    deadline: Deadline,
  ): Promise<ConfluenceResult<string>> => {
    const result = await request(
      'readPageBody',
      () => route`/wiki/rest/api/content/${pageId}?expand=${PAGE_BODY_EXPAND}`,
      undefined,
      deadline,
    );
    if (isOmitted(result)) {
      return result;
    }
    const storage = (result.data as RawContent | null)?.body?.storage?.value;
    if (typeof storage !== 'string') {
      // The call succeeded but carried no body: the install allows the expansion yet returned
      // nothing. Reporting it as omitted keeps "no text" distinguishable from "empty page".
      const omission = omit('MALFORMED_RESPONSE');
      logOmission('readPageBody', omission, { pageId });
      return omission;
    }
    return { omitted: false, data: storageToText(storage, patterns) };
  };

  const readIntentPage = async (
    ref: ConfluencePageRef,
    deadline: Deadline,
  ): Promise<ConfluenceResult<ConfluenceIntentPage>> => {
    const summaryResult = await readPageSummary(ref.pageId, deadline);
    if (isOmitted(summaryResult)) {
      return summaryResult;
    }
    const summary = summaryResult.data;

    const bodyResult = await readPageBody(ref.pageId, deadline);

    const source: IntentSource = {
      // The reference the system of record gave us is the stable identity (Req 1.3); the page URL
      // is the fallback when the caller passed a bare id.
      ref: ref.ari ?? ref.url ?? summary.url ?? ref.raw,
      category: 'CONFLUENCE_PAGE',
      title: summary.title,
      retrievedAt: nowIso(),
    };

    return {
      omitted: false,
      data: {
        summary,
        source,
        bodyText: isOmitted(bodyResult) ? null : bodyResult.data,
        bodyOmission: isOmitted(bodyResult) ? bodyResult : null,
      },
    };
  };

  const readIntentPages = async (
    refs: readonly string[],
    deadline: Deadline,
  ): Promise<ConfluenceIntentPagesRead> => {
    const parsed = refs
      .map((ref) => parsePageRef(ref))
      .filter((ref): ref is ConfluencePageRef => ref !== null);

    const pages: ConfluenceIntentPage[] = [];
    const omissions: ConfluenceOmitted[] = [];

    // Sequential on purpose: linked pages share one Decision_Budget, and a burst of parallel
    // reads is the fastest way to earn a 429 that costs more than it saves.
    for (const ref of parsed) {
      const result = await readIntentPage(ref, deadline);
      if (isOmitted(result)) {
        omissions.push(result);
        continue;
      }
      pages.push(result.data);
      if (result.data.bodyOmission !== null) {
        omissions.push(result.data.bodyOmission);
      }
    }

    return {
      pages,
      sources: pages.map((page) => page.source),
      completeness: confluencePagesCompleteness(parsed.length, omissions),
      omissions,
    };
  };

  const findPageByTitle = async (
    spaceKey: string,
    title: string,
    deadline: Deadline,
  ): Promise<ConfluenceResult<ConfluencePageSummary | null>> => {
    const result = await request(
      'findPageByTitle',
      () =>
        route`/wiki/rest/api/content?type=page&spaceKey=${spaceKey}&title=${title}&expand=${PAGE_SUMMARY_EXPAND}&limit=1`,
      undefined,
      deadline,
    );
    if (isOmitted(result)) {
      return result;
    }
    const results = (result.data as { results?: unknown } | null)?.results;
    if (!Array.isArray(results)) {
      const omission = omit('MALFORMED_RESPONSE');
      logOmission('findPageByTitle', omission, { spaceKey });
      return omission;
    }
    if (results.length === 0) {
      // A search that ran and matched nothing: genuinely absent, not omitted.
      return { omitted: false, data: null };
    }
    const summary = toPageSummary(results[0]);
    return summary === null
      ? omit('MALFORMED_RESPONSE')
      : { omitted: false, data: summary };
  };

  const createPage = async (
    operation: string,
    body: Record<string, unknown>,
    deadline: Deadline,
  ): Promise<ConfluenceResult<ConfluencePageSummary>> => {
    const result = await request(
      operation,
      () => route`/wiki/rest/api/content`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
      },
      deadline,
    );
    if (isOmitted(result)) {
      return result;
    }
    const summary = toPageSummary(result.data);
    return summary === null ? omit('MALFORMED_RESPONSE') : { omitted: false, data: summary };
  };

  const findOrCreateDecisionLogPage = async (
    spaceKey: string,
    title: string,
    deadline: Deadline,
  ): Promise<ConfluenceResult<ConfluencePageSummary>> => {
    const existing = await findPageByTitle(spaceKey, title, deadline);
    if (isOmitted(existing)) {
      return existing;
    }
    if (existing.data !== null) {
      return { omitted: false, data: existing.data };
    }

    const created = await createPage(
      'createDecisionLogPage',
      {
        type: 'page',
        title,
        space: { key: spaceKey },
        body: { storage: { value: renderLogPageStorage(title), representation: 'storage' } },
      },
      deadline,
    );
    if (!isOmitted(created)) {
      note('confluence.decisionLogPageCreated', { spaceKey, pageId: created.data.id });
      return created;
    }

    // A title conflict means another replica created the page between our search and our POST.
    // Re-reading turns that race into a plain cache miss rather than a write-back failure.
    if (created.code === 'REJECTED') {
      const reread = await findPageByTitle(spaceKey, title, deadline);
      if (!isOmitted(reread) && reread.data !== null) {
        return { omitted: false, data: reread.data };
      }
    }
    return created;
  };

  const appendDecisionLogEntry = async (
    entry: DecisionLogEntry,
    deadline: Deadline,
  ): Promise<ConfluenceResult<DecisionLogAppend>> => {
    const logPage = await findOrCreateDecisionLogPage(entry.spaceKey, entry.logPageTitle, deadline);
    if (isOmitted(logPage)) {
      return logPage;
    }

    const entryTitle = decisionEntryTitle(entry.recordId);

    // The idempotency check (Req 13.6). The marker lives in the title, so this costs one
    // summary-scope search and never needs to read a page body.
    const existing = await findPageByTitle(entry.spaceKey, entryTitle, deadline);
    if (isOmitted(existing)) {
      return existing;
    }
    if (existing.data !== null) {
      note('confluence.decisionEntrySkipped', {
        recordId: entry.recordId,
        entryPageId: existing.data.id,
      });
      return {
        omitted: false,
        data: { logPage: logPage.data, entryPageId: existing.data.id, outcome: 'ALREADY_RECORDED' },
      };
    }

    const created = await createPage(
      'createDecisionEntryPage',
      {
        type: 'page',
        title: entryTitle,
        space: { key: entry.spaceKey },
        ancestors: [{ id: logPage.data.id }],
        body: {
          storage: {
            value: renderDecisionEntryStorage(entry, patterns),
            representation: 'storage',
          },
        },
      },
      deadline,
    );

    if (!isOmitted(created)) {
      return {
        omitted: false,
        data: { logPage: logPage.data, entryPageId: created.data.id, outcome: 'CREATED' },
      };
    }

    // Two replicas appending the same record: the loser sees a title conflict. Exactly one entry
    // exists either way, which is what Req 13.6 asks for, so this is a success, not a retry.
    if (created.code === 'REJECTED') {
      const reread = await findPageByTitle(entry.spaceKey, entryTitle, deadline);
      if (!isOmitted(reread) && reread.data !== null) {
        return {
          omitted: false,
          data: {
            logPage: logPage.data,
            entryPageId: reread.data.id,
            outcome: 'ALREADY_RECORDED',
          },
        };
      }
    }
    return created;
  };

  return {
    isProductAbsent: (): boolean => productAbsent,
    readPageSummary,
    readIntentPage,
    readIntentPages,
    findPageByTitle,
    findOrCreateDecisionLogPage,
    appendDecisionLogEntry,
  };
};
