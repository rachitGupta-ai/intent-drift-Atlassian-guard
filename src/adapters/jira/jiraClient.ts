/**
 * Jira platform adapter (task 12.1; Req 1.1, 2.4, 4.1, 13.1, 13.2, 15.4, 15.6).
 *
 * Everything the app reads from or writes to Jira goes through this client. It has exactly two
 * jobs: turn a Jira REST shape into a domain shape, and turn a Jira failure into a typed result.
 * It decides nothing — no thresholds, no verdicts, no "treat this as absent". Those calls belong
 * to the services above it, which is why every method here returns a {@link JiraResult} rather
 * than a bare value or a thrown error.
 *
 * ## Every call runs as the requesting user
 *
 * `asUser()` only. Never `asApp()`, never the module-level `requestJira` (which carries app
 * identity). Req 1.2 and 15.6 require it, and the reason is worth stating plainly: the app must
 * not be able to read or write Jira data the requesting user cannot reach themselves. An
 * app-identity read would quietly widen that boundary — the user would see intent sources they
 * have no access to in the panel, and a verdict would be computed from them. The *only* identity
 * this file knows how to use is the caller's, and the accompanying test asserts both halves of
 * that: `asUser` is used, and `asApp` / module-scope `requestJira` are never touched.
 *
 * The consequence is that permission denial is a normal, expected outcome, not an error — hence
 * {@link JiraFailureKind}.
 *
 * ## Scopes: `read:jira-work` and `write:jira-work`, nothing else
 *
 * `manifest.yml` declares only those two Jira scopes, so every endpoint called here sits inside
 * them:
 *
 * | Operation | Endpoint | Classic scope |
 * |---|---|---|
 * | work item read | `GET /rest/api/3/issue/{key}` | `read:jira-work` |
 * | permission check | `GET /rest/api/3/mypermissions` | `read:jira-work` |
 * | project roles | `GET /rest/api/3/project/{key}/role[/{id}]` | `read:jira-work` |
 * | issue property read/write | `GET`/`PUT /rest/api/3/issue/{key}/properties/{p}` | `read:`/`write:jira-work` |
 * | comment read/add | `GET`/`POST /rest/api/3/issue/{key}/comment` | `read:`/`write:jira-work` |
 *
 * Two deliberate consequences of staying inside those scopes:
 *
 * - **Project admins are read through project roles, not a user search.** The obvious endpoint,
 *   `GET /rest/api/3/user/permission/search`, needs a user scope the manifest does not declare.
 *   {@link JiraClient.listProjectAdmins} therefore reads the project's *Administrators* role.
 *   Jira requires the *caller* to be a project (or Jira) admin to read role actors, so a
 *   non-admin user gets `NO_PERMISSION` — correct behaviour for an as-user client, and the
 *   approval service must treat an unreadable admin list as unknown rather than empty (Req 12.9).
 *   Group actors are returned as group names, because expanding a group into members needs
 *   another undeclared scope.
 * - **The development-information probe is off by default.** The pull-request scope is still an
 *   open `TODO(verify on demo site)` in `manifest.yml`, so {@link JiraClient.getLinkedPullRequests}
 *   returns `MISSING_SCOPE` *without making a call* until `devInfo.enabled` is turned on. That is
 *   the honest answer: the category is `POSSIBLY_OMITTED`, not empty (Req 3.2), and
 *   `ChangeSetIngestor` falls back to panel-supplied paths (Req 4.1). The parsing path is
 *   implemented and tested so that enabling one flag is all the demo site needs, and
 *   `changedPaths` is populated only when the response actually exposes file paths — never
 *   inferred.
 *
 * ## Failures are typed, and they never loosen a verdict
 *
 * No method throws for a Jira-side condition. A 404 is a {@link JiraResult} with kind
 * `NOT_FOUND`, a 403 is `NO_PERMISSION`, a 500 after retries is `TRANSIENT_ERROR`. The direction
 * of every mapping is chosen so that a Jira problem degrades the *context*, never the verdict:
 * {@link completenessEntryFor} turns any failure into a `POSSIBLY_OMITTED`
 * {@link CompletenessEntry}, which stamps `PARTIAL_CONTEXT` on the verdict (Req 3.5) and keeps
 * the decision chain's fail-safe branches in play (Req 11). A failed read is never reported as an
 * empty read, because "the work item authorizes nothing" and "I could not see what it authorizes"
 * must not produce the same score.
 *
 * Note where this bites: Jira answers `404` both for an issue that does not exist and for one the
 * user may not browse, and it does so on purpose, so that an unauthorized caller cannot probe for
 * existence. The client cannot distinguish them and does not pretend to — it reports `NOT_FOUND`
 * and {@link omissionReasonFor} maps it to `NO_PERMISSION`, the safe reading for a reference the
 * app already holds (Req 3.3).
 *
 * ## Nothing sensitive reaches a log or a system of record
 *
 * - A {@link JiraFailure} carries an operation name, an HTTP status, a coarse
 *   {@link JiraFailureCause}, and an attempt count. It carries **no response body and no error
 *   message**, so there is nothing for a caller to log by accident.
 * - Every log line goes through `sanitizeForLog` (Req 22.4). Thrown platform errors contribute
 *   their *class name* only; the message is dropped rather than redacted, because a message can
 *   carry a request URL, a header, or upstream content and is worth nothing to a log reader here.
 * - Text written back to Jira — comment bodies, the Decision_Record property — goes through
 *   `redactSecrets` / `redactSecretsDeep` first (Req 22.5). The app's own verdict text should
 *   never contain a credential, and if a diff summary carried one into the pipeline, the comment
 *   is the last place it should surface.
 * - Content read *out* of Jira is returned verbatim. Redaction on the way in would degrade what
 *   the panel shows a user who can already read it; the LLM boundary is `buildCoverageInput`
 *   (task 5.6), which redacts there, and that is the boundary Req 6.7 names.
 *
 * ## Deadlines
 *
 * Every method takes the caller's {@link Deadline} (`src/core/deadline.ts`) and spends from it: an
 * expired deadline short-circuits to `TRANSIENT_ERROR` without a call, each attempt is capped at
 * `min(remaining, perAttemptTimeoutMs)` through an `AbortSignal`, and a retry is skipped when its
 * backoff would not fit in what is left. The client never extends a deadline and never waits past
 * it, so a slow Jira degrades the context report instead of blowing the surface budget (Req 11.1).
 *
 * Retries apply to idempotent reads and property writes only. `POST /comment` is never retried —
 * a duplicate comment is worse than a retryable failure, and {@link JiraClient.findCommentByMarker}
 * plus the write-back service's `WRITE_BACK_PENDING` state (Req 13.5, 13.6) recover it safely.
 *
 * ## Shape translation
 *
 * Jira v3 returns rich text as ADF. {@link adfToPlainText} flattens it deterministically, keeping
 * the structural cues the Acceptance_Criteria extractor (task 16.1) looks for: headings keep their
 * `#` markers, bullet items become `- `, and checklist items become `- [ ]` / `- [x]`. The client
 * extracts nothing itself — no criterion ids, no declared areas. Parsing intent out of text is a
 * judgement the Intent_Contract builder owns.
 */

import { asUser, route } from '@forge/api';

import type { Deadline } from '../../core/deadline';
import { redactSecrets, redactSecretsDeep, sanitizeForLog } from '../../core/redact';
import type {
  AccountId,
  CompletenessEntry,
  IntentSource,
  OmissionReason,
  PullRequestRef,
} from '../../core/types';

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

/** The issue property holding the Decision_Record summary (Req 13.1). */
export const DECISIONS_PROPERTY_KEY = 'intent-drift-guard.decisions';

/** Prefix of the comment idempotency marker (Req 13.6). */
export const COMMENT_MARKER_PREFIX = 'idg:record:';

/**
 * The marker that makes comment write-back idempotent: one Decision_Record, one comment.
 *
 * ADF has no hidden-text node, so this is a machine-readable trailer rather than genuinely
 * invisible text — it is rendered as inline code on its own last line, unobtrusive to a reader
 * and exact to match on. {@link JiraClient.findCommentByMarker} searches the flattened comment
 * text for it before the write-back service adds anything.
 */
export const idempotencyMarker = (recordId: string): string =>
  `${COMMENT_MARKER_PREFIX}${recordId}`;

/** Jira permission keys checked for the panel's read, refresh, and admin paths. */
export const BROWSE_PERMISSION = 'BROWSE_PROJECTS';
/** Edit permission gates Intent_Contract refresh/amend (Req 2.4, 15.4). */
export const EDIT_PERMISSION = 'EDIT_ISSUES';
/** Project-admin permission gates protected-area overrides (Req 12.6). */
export const PROJECT_ADMIN_PERMISSION = 'ADMINISTER_PROJECTS';

const DEFAULT_PERMISSION_KEYS: readonly string[] = Object.freeze([
  BROWSE_PERMISSION,
  EDIT_PERMISSION,
  PROJECT_ADMIN_PERMISSION,
]);

/**
 * Role names treated as "the project's administrators", most specific first. Jira's default role
 * is `Administrators`; a site may have renamed or added one, so this is a list and not a literal.
 */
export const PROJECT_ADMIN_ROLE_NAMES: readonly string[] = Object.freeze([
  'Administrators',
  'Administrator',
]);

/** Issue fields read for contract assembly (Req 1.1) and cache change detection (Req 2.3). */
const BASE_WORK_ITEM_FIELDS: readonly string[] = Object.freeze([
  'summary',
  'description',
  'parent',
  'components',
  'issuelinks',
  'updated',
  'project',
  'issuetype',
]);

const DEFAULT_PER_ATTEMPT_TIMEOUT_MS = 8_000;
const DEFAULT_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 200;
const DEFAULT_MAX_COMMENT_PAGES = 10;
const COMMENT_PAGE_SIZE = 100;

/** Jira caps an issue property at 32 kB; a larger payload is rejected before the call. */
export const MAX_PROPERTY_BYTES = 32_768;

/** Statuses worth a second attempt: rate limiting and server-side faults. */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * Platform error classes that mean "this app may not call that endpoint" — a declared-scope
 * problem rather than a user-permission problem.
 */
const SCOPE_ERROR_NAMES: ReadonlySet<string> = new Set([
  'ProductEndpointNotAllowedError',
  'RequestProductNotAllowedError',
  'NotAllowedError',
  'ExternalEndpointNotAllowedError',
]);

/** Platform error classes that mean "this user has not authenticated / consented". */
const AUTH_ERROR_NAMES: ReadonlySet<string> = new Set(['NeedsAuthenticationError']);

/* -------------------------------------------------------------------------- */
/* Identifier validation                                                      */
/* -------------------------------------------------------------------------- */

/**
 * `route` throws when a path parameter contains `/`, `?`, `#`, or `..`, which is its defence
 * against path manipulation. Validating first turns that throw into an `INVALID_REQUEST` result
 * and keeps a malformed key from ever reaching the template.
 */
const WORK_ITEM_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,254}-\d{1,19}$/;
const PROJECT_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,254}$/;
const NUMERIC_ID_PATTERN = /^\d{1,19}$/;
const FIELD_ID_PATTERN = /^[A-Za-z0-9_]{1,64}$/;
/** Record ids end up inside a marker, so the charset excludes whitespace and ADF-hostile text. */
const RECORD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/* -------------------------------------------------------------------------- */
/* Typed results                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Why a Jira call did not produce data.
 *
 * - `MISSING_SCOPE` — the app lacks the scope (or the platform refused the endpoint). An app
 *   wiring problem, not a statement about the user.
 * - `NO_PERMISSION` — the user may not see or change the object (HTTP 403, or an
 *   authentication-required platform error).
 * - `NOT_FOUND` — HTTP 404. Jira conflates "absent" with "invisible" here, deliberately; see the
 *   module note and {@link omissionReasonFor}.
 * - `TRANSIENT_ERROR` — rate limiting, a server fault, a network fault, or an exhausted deadline,
 *   after the configured retries. Retrying later may well succeed.
 * - `INVALID_RESPONSE` — a 2xx whose body is not the shape the endpoint documents. An app or
 *   platform fault; the client refuses to guess at a partial shape.
 * - `INVALID_REQUEST` — the client refused to issue the call, or Jira rejected it as malformed
 *   (bad key, oversized property). Always an app-side bug, never user-caused.
 */
export type JiraFailureKind =
  | 'MISSING_SCOPE'
  | 'NO_PERMISSION'
  | 'NOT_FOUND'
  | 'TRANSIENT_ERROR'
  | 'INVALID_RESPONSE'
  | 'INVALID_REQUEST';

/**
 * Where a failure came from. A fixed vocabulary, so a log line can say what happened without
 * carrying a message, a URL, or a response body.
 */
export type JiraFailureCause =
  /** Jira answered with a non-2xx status. */
  | 'HTTP'
  /** The caller's budget was spent before, or during, the attempt (Req 11.1). */
  | 'DEADLINE'
  /** The request threw: transport fault, platform refusal, abort. */
  | 'NETWORK'
  /** A 2xx body could not be parsed, or did not match the documented shape. */
  | 'BODY'
  /** The client refused to issue the call at all. */
  | 'CLIENT';

/**
 * A failure, with nothing in it that could leak.
 *
 * Deliberately absent: the response body, the error message, the request URL. Every field is
 * either a constant from this module or a number, so a caller cannot log something sensitive by
 * logging a failure (Req 22.4).
 */
export interface JiraFailure {
  readonly kind: JiraFailureKind;
  readonly cause: JiraFailureCause;
  /** The client operation, e.g. `getWorkItem`. A constant, never a URL. */
  readonly operation: string;
  /** The HTTP status, or null when no response was received. */
  readonly status: number | null;
  /** Requests actually issued, including the failed one. 0 means the client refused to call. */
  readonly attempts: number;
}

/** Either data or a typed failure. No method in this file throws for a Jira-side condition. */
export type JiraResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly failure: JiraFailure };

const succeed = <T>(data: T): JiraResult<T> => ({ ok: true, data });

const fail = <T>(
  operation: string,
  kind: JiraFailureKind,
  cause: JiraFailureCause,
  status: number | null,
  attempts: number,
): JiraResult<T> => ({
  ok: false,
  failure: Object.freeze({ kind, cause, operation, status, attempts }),
});

/**
 * The `Context_Completeness` reason for a failure (Req 3.2, 3.3).
 *
 * `NOT_FOUND` maps to `NO_PERMISSION` because the app only asks Jira about references it already
 * holds — a work item key from the panel, a link from an issue it just read. For such a
 * reference, 404 overwhelmingly means "the requesting user may not browse it", which is exactly
 * the case Req 3.3 describes: mark the category omitted and exclude the content.
 *
 * `INVALID_RESPONSE` and `INVALID_REQUEST` are app faults with no category of their own in
 * {@link OmissionReason}; they map to `TRANSIENT_ERROR`, which keeps the category
 * `POSSIBLY_OMITTED` and leaves a retry plausible. The one mapping that must never exist is a
 * failure to `null`, which would read as a clean, complete, empty retrieval.
 */
export const omissionReasonFor = (failure: JiraFailure): OmissionReason => {
  switch (failure.kind) {
    case 'MISSING_SCOPE':
      return 'MISSING_SCOPE';
    case 'NO_PERMISSION':
    case 'NOT_FOUND':
      return 'NO_PERMISSION';
    case 'TRANSIENT_ERROR':
    case 'INVALID_RESPONSE':
    case 'INVALID_REQUEST':
      return 'TRANSIENT_ERROR';
  }
};

/**
 * The {@link CompletenessEntry} for a read: `RETRIEVED`, `EMPTY`, or `POSSIBLY_OMITTED` with a
 * reason (Req 3.1–3.3).
 *
 * `isEmpty` lets a caller distinguish "read, and there is genuinely nothing there" (no linked
 * work items) from "read, and here it is". Only a successful read can ever be `EMPTY`; a failure
 * is always `POSSIBLY_OMITTED`, which is the whole point of the function.
 */
export const completenessEntryFor = <T>(
  result: JiraResult<T>,
  isEmpty?: (data: T) => boolean,
): CompletenessEntry =>
  result.ok
    ? { state: isEmpty?.(result.data) === true ? 'EMPTY' : 'RETRIEVED', reason: null }
    : { state: 'POSSIBLY_OMITTED', reason: omissionReasonFor(result.failure) };

/* -------------------------------------------------------------------------- */
/* Domain shapes                                                              */
/* -------------------------------------------------------------------------- */

/** The parent of a work item — the epic in a company-managed project (Req 1.1). */
export interface JiraParentRef {
  readonly key: string;
  readonly summary: string;
  readonly issueTypeName: string | null;
  readonly self: string | null;
}

/** One issue link, with the direction the relationship reads in (Req 1.1). */
export interface JiraIssueLink {
  readonly key: string;
  readonly summary: string;
  readonly linkTypeName: string | null;
  readonly direction: 'INWARD' | 'OUTWARD';
  readonly self: string | null;
}

/**
 * A work item as the Intent_Contract builder needs it.
 *
 * `description` and `acceptanceCriteriaText` are flattened text, not ADF: the builder extracts
 * criteria and declared areas from them (task 16.1), and no extraction happens here.
 */
export interface JiraWorkItem {
  readonly id: string;
  readonly key: string;
  readonly projectKey: string;
  readonly issueTypeName: string | null;
  /** REST self link. */
  readonly self: string;
  /** `/browse/KEY` on the same host, when `self` was absolute. The human-facing link. */
  readonly browseUrl: string | null;
  readonly summary: string;
  /** Flattened description, `''` when absent. */
  readonly description: string;
  /**
   * Flattened text of each configured acceptance-criteria custom field, in configured order.
   * Empty unless `acceptanceCriteriaFieldIds` is set — Jira has no standard field for this.
   */
  readonly acceptanceCriteriaText: readonly string[];
  readonly components: readonly string[];
  readonly parent: JiraParentRef | null;
  readonly issueLinks: readonly JiraIssueLink[];
  /** `fields.updated`: the source-change marker the contract cache compares (Req 2.3). */
  readonly updated: string;
  /** The work item, its parent, and its links as `Intent_Source` records (Req 1.3). */
  readonly intentSources: readonly IntentSource[];
  readonly retrievedAt: string;
}

/** The outcome of a permission check (Req 15.4, 15.6). */
export interface JiraPermissions {
  readonly workItemKey: string;
  /** Every requested key, as answered. Absent keys read as `false`. */
  readonly granted: Readonly<Record<string, boolean>>;
  readonly canBrowse: boolean;
  readonly canEdit: boolean;
  readonly isProjectAdmin: boolean;
}

/**
 * The project's administrators, as far as project roles expose them (Req 12.6, 12.9).
 *
 * `groupNames` is not expanded into members: that needs a scope the manifest does not declare.
 * A caller that finds `accountIds` empty and `groupNames` non-empty knows the list is incomplete
 * rather than genuinely empty.
 */
export interface JiraProjectAdmins {
  readonly projectKey: string;
  /** The role that was read, or null when the project has no administrators role. */
  readonly roleName: string | null;
  readonly accountIds: readonly AccountId[];
  readonly groupNames: readonly string[];
}

/**
 * A pull request linked to a work item (Req 4.1).
 *
 * `changedPaths` is present only when the development-information response actually exposed file
 * paths. It is never inferred from branch names or titles — `ChangeSetIngestor` must be able to
 * tell "no paths were exposed" from "the change touched no files".
 */
export interface JiraPullRequestLink {
  readonly ref: PullRequestRef;
  readonly title: string | null;
  readonly status: string | null;
  readonly lastUpdate: string | null;
  readonly changedPaths?: readonly string[];
}

/** A comment the client created or found. */
export interface JiraCommentRef {
  readonly id: string;
  readonly self: string | null;
  readonly createdAt: string | null;
}

/** What to write in a Decision_Record comment (Req 13.2). */
export interface JiraCommentDraft {
  /** Decision_Record id; becomes the idempotency marker (Req 13.6). */
  readonly recordId: string;
  /** Body paragraphs. Blank entries are dropped; embedded newlines split into paragraphs. */
  readonly paragraphs: readonly string[];
}

/* -------------------------------------------------------------------------- */
/* ADF                                                                        */
/* -------------------------------------------------------------------------- */

/** An Atlassian Document Format document, as far as this client cares. */
export interface JiraAdfDocument {
  readonly type: 'doc';
  readonly version: 1;
  readonly content: readonly unknown[];
}

/** ADF node types that end a line when flattened. */
const ADF_BLOCK_TYPES: ReadonlySet<string> = new Set([
  'paragraph',
  'heading',
  'blockquote',
  'codeBlock',
  'listItem',
  'taskItem',
  'tableRow',
  'panel',
  'rule',
  'mediaSingle',
  'expand',
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | null => (typeof value === 'string' ? value : null);

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** The line prefix that preserves a node's structural cue for the criteria extractor. */
const adfLinePrefix = (node: Record<string, unknown>): string => {
  const type = asString(node['type']);
  const attrs = isRecord(node['attrs']) ? node['attrs'] : {};

  if (type === 'heading') {
    const rawLevel = attrs['level'];
    const level = typeof rawLevel === 'number' ? Math.min(Math.max(Math.trunc(rawLevel), 1), 6) : 1;
    return `${'#'.repeat(level)} `;
  }
  if (type === 'taskItem') {
    return attrs['state'] === 'DONE' ? '- [x] ' : '- [ ] ';
  }
  if (type === 'listItem') {
    return '- ';
  }
  return '';
};

/**
 * Flattens ADF (or passes a plain string through) to text, deterministically.
 *
 * Structure is kept where the Acceptance_Criteria extractor depends on it — heading markers,
 * `- ` for bullets, `- [ ]` / `- [x]` for checklist state — and dropped where it is only styling.
 * Link and mention nodes contribute their visible text; media and card nodes contribute nothing,
 * since a filename or URL is not intent.
 *
 * Pure, with a depth guard so a pathological document cannot exhaust the stack mid-request.
 */
export const adfToPlainText = (node: unknown, depth = 0): string => {
  if (typeof node === 'string') {
    return node;
  }
  if (depth > 32 || !isRecord(node)) {
    return '';
  }

  const type = asString(node['type']);

  if (type === 'text') {
    return asString(node['text']) ?? '';
  }
  if (type === 'hardBreak') {
    return '\n';
  }
  if (type === 'mention') {
    const attrs = isRecord(node['attrs']) ? node['attrs'] : {};
    return asString(attrs['text']) ?? '';
  }
  if (type === 'emoji') {
    const attrs = isRecord(node['attrs']) ? node['attrs'] : {};
    return asString(attrs['text']) ?? asString(attrs['shortName']) ?? '';
  }

  const children = asArray(node['content'])
    .map((child) => adfToPlainText(child, depth + 1))
    .join('');

  if (type !== null && ADF_BLOCK_TYPES.has(type)) {
    const line = `${adfLinePrefix(node)}${children}`;
    return line.endsWith('\n') ? line : `${line}\n`;
  }

  return children;
};

/** Paragraph text split on newlines, redacted, and stripped of blanks (Req 22.5). */
const commentParagraphTexts = (paragraphs: readonly string[]): string[] =>
  paragraphs
    .flatMap((paragraph) => (typeof paragraph === 'string' ? paragraph.split('\n') : []))
    .map((line) => redactSecrets(line).trim())
    .filter((line) => line.length > 0);

/**
 * Builds the comment document: the given paragraphs, then the idempotency marker as a final
 * inline-code line (Req 13.2, 13.6).
 *
 * Exported so the write-back service's idempotence test (Property 20) can inspect what would be
 * written without a Jira round-trip.
 */
export const commentDocument = (
  paragraphs: readonly string[],
  marker: string,
): JiraAdfDocument => ({
  type: 'doc',
  version: 1,
  content: Object.freeze([
    ...commentParagraphTexts(paragraphs).map((text) => ({
      type: 'paragraph',
      content: [{ type: 'text', text }],
    })),
    {
      type: 'paragraph',
      content: [{ type: 'text', text: marker, marks: [{ type: 'code' }] }],
    },
  ]),
});

/* -------------------------------------------------------------------------- */
/* Options                                                                    */
/* -------------------------------------------------------------------------- */

/** The request shape handed to the fetcher; a subset of Forge's `RequestInit`. */
export interface JiraRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/** The minimum of a Forge `APIResponse` this client reads. */
export interface JiraHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  json: () => Promise<unknown>;
}

/**
 * The as-user request function. Defaults to `asUser().requestJira`, and that default is the only
 * identity this client is built to use; the seam exists so tests can drive it without a platform.
 */
export type JiraFetcher = (
  url: { readonly value: string },
  init?: JiraRequestInit,
) => Promise<JiraHttpResponse>;

/** Where failure diagnostics go. Payloads are sanitized before they arrive (Req 22.4). */
export interface JiraLogger {
  warn: (event: string, payload: unknown) => void;
}

/** Development-information probe settings; see the module note on the undeclared scope. */
export interface JiraDevInfoOptions {
  /** Off by default: the pull-request scope is an open TODO in `manifest.yml` (Req 4.1, 22.2). */
  readonly enabled?: boolean;
  /** `applicationType` values to ask about, in order. */
  readonly applicationTypes?: readonly string[];
}

export interface JiraClientOptions {
  readonly fetcher?: JiraFetcher;
  readonly logger?: JiraLogger;
  /** ISO instant source for `retrievedAt` on `Intent_Source` records. */
  readonly now?: () => string;
  /** Backoff sleep. Injected so tests need no timers. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Per-attempt abort signal. Return `undefined` to send no signal. */
  readonly abortSignal?: (ms: number) => AbortSignal | undefined;
  /** Extra attempts for idempotent requests. Default 2 (three attempts in total). */
  readonly retries?: number;
  readonly retryBaseDelayMs?: number;
  readonly perAttemptTimeoutMs?: number;
  /** Comment pages scanned when searching for a marker. Default 10 × 100 comments. */
  readonly maxCommentPages?: number;
  /** Custom field ids holding acceptance criteria, e.g. `customfield_10050`. */
  readonly acceptanceCriteriaFieldIds?: readonly string[];
  readonly devInfo?: JiraDevInfoOptions;
}

/* -------------------------------------------------------------------------- */
/* Client                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Jira reads and write-backs, as the requesting user, with typed failures.
 *
 * Every method takes the caller's {@link Deadline} and spends from it. No method throws for a
 * Jira-side condition.
 */
export interface JiraClient {
  /** Work item summary, description, parent, components, links, and `updated` (Req 1.1, 2.3). */
  getWorkItem(workItemKey: string, deadline: Deadline): Promise<JiraResult<JiraWorkItem>>;

  /**
   * Browse, edit, and project-admin permissions for the calling user (Req 15.4, 15.6).
   *
   * On failure the caller gets a failure, not `false`: "may not" and "could not tell" are
   * different, and only one of them should ever gate a refresh.
   */
  getPermissions(
    workItemKey: string,
    deadline: Deadline,
    permissionKeys?: readonly string[],
  ): Promise<JiraResult<JiraPermissions>>;

  /** Whether the user may browse the work item (Req 15.6). */
  canBrowse(workItemKey: string, deadline: Deadline): Promise<JiraResult<boolean>>;

  /** Whether the user may edit the work item, which gates contract refresh (Req 2.4, 15.4). */
  canEdit(workItemKey: string, deadline: Deadline): Promise<JiraResult<boolean>>;

  /** Whether the user administers the project, which gates protected-area overrides (Req 12.6). */
  isProjectAdmin(workItemKey: string, deadline: Deadline): Promise<JiraResult<boolean>>;

  /**
   * The project's administrators from its Administrators role (Req 12.9).
   *
   * Readable only by a caller who is themselves a project or Jira admin; other callers get
   * `NO_PERMISSION`, which must be read as "unknown", never as "nobody".
   */
  listProjectAdmins(
    projectKey: string,
    deadline: Deadline,
  ): Promise<JiraResult<JiraProjectAdmins>>;

  /**
   * Pull requests linked through Jira development information (Req 4.1).
   *
   * Returns `MISSING_SCOPE` without calling anything while `devInfo.enabled` is false — the
   * default, because the scope is still unverified. `changedPaths` appears only when the response
   * exposed file paths.
   */
  getLinkedPullRequests(
    issueId: string,
    deadline: Deadline,
  ): Promise<JiraResult<readonly JiraPullRequestLink[]>>;

  /**
   * The `intent-drift-guard.decisions` issue property (Req 13.1).
   *
   * `NOT_FOUND` on a work item the caller has already read means the property has not been
   * written yet.
   */
  getDecisionsProperty(workItemKey: string, deadline: Deadline): Promise<JiraResult<unknown>>;

  /** Writes the Decision_Record summary property, secrets redacted first (Req 13.1, 22.5). */
  setDecisionsProperty(
    workItemKey: string,
    value: unknown,
    deadline: Deadline,
  ): Promise<JiraResult<void>>;

  /**
   * The existing comment carrying this record's marker, or `null` when there is none (Req 13.6).
   *
   * Scans newest-first. If the page guard is hit before the marker is found the answer is
   * `TRANSIENT_ERROR`, not `null`: reporting "absent" on an incomplete scan is how a retry turns
   * into a duplicate comment.
   */
  findCommentByMarker(
    workItemKey: string,
    recordId: string,
    deadline: Deadline,
  ): Promise<JiraResult<JiraCommentRef | null>>;

  /** Adds a comment carrying the record's marker (Req 13.2). Never retried. */
  addComment(
    workItemKey: string,
    draft: JiraCommentDraft,
    deadline: Deadline,
  ): Promise<JiraResult<JiraCommentRef>>;
}

/**
 * Requests an operation has issued, accumulated across retries, pages, and chained calls.
 *
 * Threaded into the internal `request` so that a failure raised *after* a successful exchange — a
 * 2xx whose body is not the documented shape, or a page guard tripping mid-scan — reports the
 * work actually done rather than a guess.
 */
interface AttemptCounter {
  attempts: number;
}

/** What one request needs to know about itself. */
interface RequestSpec {
  readonly operation: string;
  /** Built lazily, inside the try, so a `route` rejection becomes `INVALID_REQUEST`. */
  readonly url: () => { readonly value: string };
  readonly method: 'GET' | 'PUT' | 'POST';
  readonly body?: unknown;
  /** Only idempotent requests are retried; `POST /comment` is not (Req 13.6). */
  readonly idempotent: boolean;
}

const statusKind = (status: number): JiraFailureKind => {
  if (status === 401) {
    return 'MISSING_SCOPE';
  }
  if (status === 403) {
    return 'NO_PERMISSION';
  }
  if (status === 404) {
    return 'NOT_FOUND';
  }
  if (RETRYABLE_STATUSES.has(status) || status >= 500) {
    return 'TRANSIENT_ERROR';
  }
  if (status >= 400) {
    return 'INVALID_REQUEST';
  }
  // A 1xx or 3xx reaching here is not a shape the client knows how to read.
  return 'INVALID_RESPONSE';
};

const errorName = (error: unknown): string =>
  error instanceof Error && typeof error.name === 'string' ? error.name : 'UnknownError';

/** Thrown-error classification; the message is never read, only the class name. */
const thrownKind = (error: unknown): JiraFailureKind => {
  const name = errorName(error);
  if (SCOPE_ERROR_NAMES.has(name)) {
    return 'MISSING_SCOPE';
  }
  if (AUTH_ERROR_NAMES.has(name)) {
    return 'NO_PERMISSION';
  }
  return 'TRANSIENT_ERROR';
};

const defaultNow = (): string => new Date().toISOString();

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const defaultAbortSignal = (ms: number): AbortSignal | undefined =>
  typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;

const defaultLogger: JiraLogger = {
  warn: (event, payload) => {
    console.warn(event, payload);
  },
};

/** `https://site/rest/api/3/issue/ABC-1` -> `https://site/browse/ABC-1`. */
const browseUrlFor = (self: string | null, key: string): string | null => {
  if (self === null) {
    return null;
  }
  try {
    return new URL(`/browse/${key}`, self).toString();
  } catch {
    return null;
  }
};

/**
 * The provider a pull request came from.
 *
 * The URL decides when it says anything, because one development-information response can carry
 * pull requests from more than one provider; `applicationType` describes the *query*, not the
 * individual pull request, so it is only the fallback.
 */
const providerFor = (url: string | null, applicationType: string): PullRequestRef['provider'] => {
  for (const haystack of [(url ?? '').toLowerCase(), applicationType.toLowerCase()]) {
    if (haystack.includes('bitbucket') || haystack.includes('stash')) {
      return 'bitbucket';
    }
    if (haystack.includes('github')) {
      return 'github';
    }
  }
  return 'other';
};

/** File-path arrays seen on development-information payloads, in order of specificity. */
const DEV_INFO_PATH_KEYS: readonly string[] = Object.freeze([
  'changedPaths',
  'filePaths',
  'changedFiles',
  'files',
]);

/** Changed paths, only when the payload really exposes them (Req 4.1). */
const devInfoChangedPaths = (pr: Record<string, unknown>): readonly string[] | undefined => {
  for (const key of DEV_INFO_PATH_KEYS) {
    const candidate = pr[key];
    if (!Array.isArray(candidate) || candidate.length === 0) {
      continue;
    }
    const paths = candidate
      .map((entry) => {
        if (typeof entry === 'string') {
          return entry;
        }
        if (isRecord(entry)) {
          return asString(entry['path']) ?? asString(entry['filePath']) ?? asString(entry['name']);
        }
        return null;
      })
      .filter((path): path is string => path !== null && path.length > 0);

    if (paths.length > 0) {
      return Object.freeze(paths);
    }
  }
  return undefined;
};

/**
 * Builds the client. Called once per invocation at the composition root; the returned object
 * holds no per-request state.
 */
export const createJiraClient = (options: JiraClientOptions = {}): JiraClient => {
  const fetcher: JiraFetcher =
    options.fetcher ??
    // The one place an identity is chosen, and it is always the requesting user (Req 1.2, 15.6).
    ((url, init) => asUser().requestJira(url, init));

  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? defaultNow;
  const sleep = options.sleep ?? defaultSleep;
  const abortSignal = options.abortSignal ?? defaultAbortSignal;
  const retries = Math.max(0, Math.floor(options.retries ?? DEFAULT_RETRIES));
  const retryBaseDelayMs = Math.max(0, Math.floor(options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS));
  const perAttemptTimeoutMs = Math.max(
    1,
    Math.floor(options.perAttemptTimeoutMs ?? DEFAULT_PER_ATTEMPT_TIMEOUT_MS),
  );
  const maxCommentPages = Math.max(1, Math.floor(options.maxCommentPages ?? DEFAULT_MAX_COMMENT_PAGES));
  const criteriaFieldIds = Object.freeze(
    (options.acceptanceCriteriaFieldIds ?? []).filter((id) => FIELD_ID_PATTERN.test(id)),
  );
  const devInfoEnabled = options.devInfo?.enabled === true;
  const devInfoApplicationTypes = Object.freeze(
    (options.devInfo?.applicationTypes ?? ['bitbucket']).filter(
      (type) => typeof type === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(type),
    ),
  );

  /** Logs a failure. Constants and numbers only — never a body, never a message (Req 22.4). */
  const logFailure = (failure: JiraFailure, extra: Record<string, unknown> = {}): void => {
    logger.warn(
      'jira.request.failed',
      sanitizeForLog({
        operation: failure.operation,
        kind: failure.kind,
        cause: failure.cause,
        status: failure.status,
        attempts: failure.attempts,
        ...extra,
      }),
    );
  };

  const failed = <T>(
    operation: string,
    kind: JiraFailureKind,
    cause: JiraFailureCause,
    status: number | null,
    attempts: number,
    extra?: Record<string, unknown>,
  ): JiraResult<T> => {
    const result = fail<T>(operation, kind, cause, status, attempts);
    if (!result.ok) {
      logFailure(result.failure, extra);
    }
    return result;
  };

  /**
   * Waits before the next attempt. False means the wait does not fit in what is left of the
   * deadline, so the caller must give up rather than overrun the surface budget (Req 11.1).
   */
  const backoff = async (attempt: number, deadline: Deadline): Promise<boolean> => {
    const delay = retryBaseDelayMs * 2 ** (attempt - 1);
    if (delay >= deadline.remainingMs()) {
      return false;
    }
    if (delay > 0) {
      await sleep(delay);
    }
    return !deadline.expired();
  };

  /**
   * Issues one request, retrying idempotent ones through transient failures inside the deadline.
   *
   * Returns the parsed JSON body, or `undefined` for an empty one (204, or a body-less 200).
   */
  const request = async (
    spec: RequestSpec,
    deadline: Deadline,
    counter: AttemptCounter = { attempts: 0 },
  ): Promise<JiraResult<unknown>> => {
    let url: { readonly value: string };
    try {
      url = spec.url();
    } catch {
      // `route` refuses path manipulation; a rejected template is an app-side bug.
      return failed(spec.operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }

    const headers: Record<string, string> = { Accept: 'application/json' };
    if (spec.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const maxAttempts = spec.idempotent ? retries + 1 : 1;
    let attempts = 0;

    for (;;) {
      const remaining = deadline.remainingMs();
      if (remaining <= 0) {
        return failed(spec.operation, 'TRANSIENT_ERROR', 'DEADLINE', null, attempts);
      }

      attempts += 1;
      counter.attempts += 1;
      const init: JiraRequestInit = { method: spec.method, headers };
      if (spec.body !== undefined) {
        init.body = JSON.stringify(spec.body);
      }
      const signal = abortSignal(Math.min(remaining, perAttemptTimeoutMs));
      if (signal !== undefined) {
        init.signal = signal;
      }

      let response: JiraHttpResponse;
      try {
        response = await fetcher(url, init);
      } catch (error: unknown) {
        const kind = thrownKind(error);
        const retryable = kind === 'TRANSIENT_ERROR' && attempts < maxAttempts;
        if (!retryable) {
          // The class name is safe context; the message could carry a URL or upstream content.
          return failed(spec.operation, kind, 'NETWORK', null, attempts, {
            errorName: errorName(error),
          });
        }
        if (!(await backoff(attempts, deadline))) {
          return failed(spec.operation, 'TRANSIENT_ERROR', 'DEADLINE', null, attempts);
        }
        continue;
      }

      const status = typeof response?.status === 'number' ? response.status : 0;

      if (response?.ok === true) {
        if (status === 204) {
          return succeed(undefined);
        }
        try {
          return succeed(await response.json());
        } catch {
          // A 2xx with an unreadable body. Not retried: the call did happen, and a second one
          // would most likely produce the same unreadable body.
          return failed(spec.operation, 'INVALID_RESPONSE', 'BODY', status, attempts);
        }
      }

      const kind = statusKind(status);
      if (kind !== 'TRANSIENT_ERROR' || attempts >= maxAttempts) {
        return failed(spec.operation, kind, 'HTTP', status, attempts);
      }
      if (!(await backoff(attempts, deadline))) {
        return failed(spec.operation, 'TRANSIENT_ERROR', 'DEADLINE', null, attempts);
      }
    }
  };

  /* ---------------------------------------------------------------------- */
  /* Work item                                                              */
  /* ---------------------------------------------------------------------- */

  const workItemFields = (): string => [...BASE_WORK_ITEM_FIELDS, ...criteriaFieldIds].join(',');

  const intentSourcesFor = (
    key: string,
    ref: string,
    summary: string,
    parent: JiraParentRef | null,
    links: readonly JiraIssueLink[],
    retrievedAt: string,
  ): readonly IntentSource[] => {
    const sources: IntentSource[] = [
      { ref, category: 'WORK_ITEM', title: summary.length > 0 ? summary : key, retrievedAt },
    ];

    if (parent !== null) {
      sources.push({
        ref: browseUrlFor(parent.self, parent.key) ?? parent.key,
        category: 'PARENT_EPIC',
        title: parent.summary.length > 0 ? parent.summary : parent.key,
        retrievedAt,
      });
    }

    for (const link of links) {
      sources.push({
        ref: browseUrlFor(link.self, link.key) ?? link.key,
        category: 'LINKED_WORK_ITEM',
        title: link.summary.length > 0 ? link.summary : link.key,
        retrievedAt,
      });
    }

    return Object.freeze(sources);
  };

  const parseIssueLinks = (raw: unknown): readonly JiraIssueLink[] => {
    const links: JiraIssueLink[] = [];

    for (const entry of asArray(raw)) {
      if (!isRecord(entry)) {
        continue;
      }
      const type = isRecord(entry['type']) ? entry['type'] : {};
      const inward = isRecord(entry['inwardIssue']) ? entry['inwardIssue'] : null;
      const outward = isRecord(entry['outwardIssue']) ? entry['outwardIssue'] : null;
      const linked = outward ?? inward;
      if (linked === null) {
        continue;
      }
      const key = asString(linked['key']);
      if (key === null) {
        continue;
      }
      const fields = isRecord(linked['fields']) ? linked['fields'] : {};

      links.push({
        key,
        summary: asString(fields['summary']) ?? '',
        linkTypeName: asString(type['name']),
        direction: outward !== null ? 'OUTWARD' : 'INWARD',
        self: asString(linked['self']),
      });
    }

    return Object.freeze(links);
  };

  const parseParent = (raw: unknown): JiraParentRef | null => {
    if (!isRecord(raw)) {
      return null;
    }
    const key = asString(raw['key']);
    if (key === null) {
      return null;
    }
    const fields = isRecord(raw['fields']) ? raw['fields'] : {};
    const issueType = isRecord(fields['issuetype']) ? fields['issuetype'] : {};

    return {
      key,
      summary: asString(fields['summary']) ?? '',
      issueTypeName: asString(issueType['name']),
      self: asString(raw['self']),
    };
  };

  const getWorkItem = async (
    workItemKey: string,
    deadline: Deadline,
  ): Promise<JiraResult<JiraWorkItem>> => {
    const operation = 'getWorkItem';
    if (!WORK_ITEM_KEY_PATTERN.test(workItemKey ?? '')) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }

    const counter: AttemptCounter = { attempts: 0 };
    const result = await request(
      {
        operation,
        method: 'GET',
        idempotent: true,
        url: () =>
          route`/rest/api/3/issue/${workItemKey}?${new URLSearchParams({
            fields: workItemFields(),
          })}`,
      },
      deadline,
      counter,
    );

    if (!result.ok) {
      return result;
    }

    const body = result.data;
    if (!isRecord(body) || !isRecord(body['fields'])) {
      return failed(operation, 'INVALID_RESPONSE', 'BODY', null, counter.attempts);
    }

    const fields = body['fields'];
    const key = asString(body['key']) ?? workItemKey;
    const self = asString(body['self']);
    const project = isRecord(fields['project']) ? fields['project'] : {};
    const issueType = isRecord(fields['issuetype']) ? fields['issuetype'] : {};
    const parent = parseParent(fields['parent']);
    const issueLinks = parseIssueLinks(fields['issuelinks']);
    const retrievedAt = now();
    const browseUrl = browseUrlFor(self, key);
    const summary = asString(fields['summary']) ?? '';

    const components = Object.freeze(
      asArray(fields['components'])
        .map((entry) => (isRecord(entry) ? asString(entry['name']) : null))
        .filter((name): name is string => name !== null && name.length > 0),
    );

    const acceptanceCriteriaText = Object.freeze(
      criteriaFieldIds
        .map((id) => adfToPlainText(fields[id]).trim())
        .filter((text) => text.length > 0),
    );

    return succeed({
      id: asString(body['id']) ?? '',
      key,
      projectKey: asString(project['key']) ?? key.split('-')[0] ?? '',
      issueTypeName: asString(issueType['name']),
      self: self ?? '',
      browseUrl,
      summary,
      description: adfToPlainText(fields['description']).trim(),
      acceptanceCriteriaText,
      components,
      parent,
      issueLinks,
      updated: asString(fields['updated']) ?? '',
      intentSources: intentSourcesFor(
        key,
        browseUrl ?? self ?? key,
        summary,
        parent,
        issueLinks,
        retrievedAt,
      ),
      retrievedAt,
    });
  };

  /* ---------------------------------------------------------------------- */
  /* Permissions                                                            */
  /* ---------------------------------------------------------------------- */

  const getPermissions = async (
    workItemKey: string,
    deadline: Deadline,
    permissionKeys: readonly string[] = DEFAULT_PERMISSION_KEYS,
  ): Promise<JiraResult<JiraPermissions>> => {
    const operation = 'getPermissions';
    if (!WORK_ITEM_KEY_PATTERN.test(workItemKey ?? '')) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }

    const requested = [
      ...new Set(
        [...permissionKeys, ...DEFAULT_PERMISSION_KEYS].filter((permission) =>
          /^[A-Z_]{1,64}$/.test(permission),
        ),
      ),
    ];
    if (requested.length === 0) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }

    const counter: AttemptCounter = { attempts: 0 };
    const result = await request(
      {
        operation,
        method: 'GET',
        idempotent: true,
        url: () =>
          route`/rest/api/3/mypermissions?${new URLSearchParams({
            issueKey: workItemKey,
            permissions: requested.join(','),
          })}`,
      },
      deadline,
      counter,
    );

    if (!result.ok) {
      return result;
    }

    const body = result.data;
    if (!isRecord(body) || !isRecord(body['permissions'])) {
      return failed(operation, 'INVALID_RESPONSE', 'BODY', null, counter.attempts);
    }

    const permissions = body['permissions'];
    const granted: Record<string, boolean> = {};
    for (const permission of requested) {
      const entry = permissions[permission];
      granted[permission] = isRecord(entry) && entry['havePermission'] === true;
    }

    return succeed({
      workItemKey,
      granted: Object.freeze(granted),
      canBrowse: granted[BROWSE_PERMISSION] === true,
      canEdit: granted[EDIT_PERMISSION] === true,
      isProjectAdmin: granted[PROJECT_ADMIN_PERMISSION] === true,
    });
  };

  /** Projects a permission check onto one flag, keeping the failure typed. */
  const permissionFlag = async (
    workItemKey: string,
    deadline: Deadline,
    pick: (permissions: JiraPermissions) => boolean,
  ): Promise<JiraResult<boolean>> => {
    const result = await getPermissions(workItemKey, deadline);
    return result.ok ? succeed(pick(result.data)) : result;
  };

  /* ---------------------------------------------------------------------- */
  /* Project admins                                                         */
  /* ---------------------------------------------------------------------- */

  /** `.../project/MKY/role/10002` -> `10002`. */
  const roleIdFromUrl = (url: unknown): string | null => {
    const text = asString(url);
    const match = text === null ? null : /\/role\/(\d{1,19})(?:[?#]|$)/.exec(text);
    return match?.[1] ?? null;
  };

  const listProjectAdmins = async (
    projectKey: string,
    deadline: Deadline,
  ): Promise<JiraResult<JiraProjectAdmins>> => {
    const operation = 'listProjectAdmins';
    if (!PROJECT_KEY_PATTERN.test(projectKey ?? '')) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }

    const counter: AttemptCounter = { attempts: 0 };
    const roles = await request(
      {
        operation,
        method: 'GET',
        idempotent: true,
        url: () => route`/rest/api/3/project/${projectKey}/role`,
      },
      deadline,
      counter,
    );
    if (!roles.ok) {
      return roles;
    }
    if (!isRecord(roles.data)) {
      return failed(operation, 'INVALID_RESPONSE', 'BODY', null, counter.attempts);
    }

    const names = Object.keys(roles.data);
    const roleName =
      PROJECT_ADMIN_ROLE_NAMES.map((candidate) =>
        names.find((name) => name.toLowerCase() === candidate.toLowerCase()),
      ).find((name): name is string => name !== undefined) ?? null;

    if (roleName === null) {
      // A readable project with no administrators role: a real, empty answer, not a failure.
      return succeed({ projectKey, roleName: null, accountIds: [], groupNames: [] });
    }

    const roleId = roleIdFromUrl(roles.data[roleName]);
    if (roleId === null || !NUMERIC_ID_PATTERN.test(roleId)) {
      return failed(operation, 'INVALID_RESPONSE', 'BODY', null, counter.attempts);
    }

    const actors = await request(
      {
        operation,
        method: 'GET',
        idempotent: true,
        url: () => route`/rest/api/3/project/${projectKey}/role/${roleId}`,
      },
      deadline,
      counter,
    );
    if (!actors.ok) {
      return actors;
    }
    if (!isRecord(actors.data)) {
      return failed(operation, 'INVALID_RESPONSE', 'BODY', null, counter.attempts);
    }

    const accountIds = new Set<AccountId>();
    const groupNames = new Set<string>();

    for (const actor of asArray(actors.data['actors'])) {
      if (!isRecord(actor)) {
        continue;
      }
      const user = isRecord(actor['actorUser']) ? actor['actorUser'] : null;
      const accountId = user === null ? null : asString(user['accountId']);
      if (accountId !== null && accountId.length > 0) {
        accountIds.add(accountId);
        continue;
      }
      const group = isRecord(actor['actorGroup']) ? actor['actorGroup'] : null;
      const groupName = group === null ? null : asString(group['name']) ?? asString(group['displayName']);
      if (groupName !== null && groupName.length > 0) {
        groupNames.add(groupName);
      }
    }

    // Sorted: a stable list keeps Decision_Records and eligible-approver sets comparable.
    return succeed({
      projectKey,
      roleName,
      accountIds: Object.freeze([...accountIds].sort()),
      groupNames: Object.freeze([...groupNames].sort()),
    });
  };

  /* ---------------------------------------------------------------------- */
  /* Development information                                                */
  /* ---------------------------------------------------------------------- */

  const parsePullRequests = (
    body: unknown,
    applicationType: string,
  ): readonly JiraPullRequestLink[] => {
    const links: JiraPullRequestLink[] = [];

    for (const detail of asArray(isRecord(body) ? body['detail'] : null)) {
      if (!isRecord(detail)) {
        continue;
      }
      for (const pr of asArray(detail['pullRequests'])) {
        if (!isRecord(pr)) {
          continue;
        }
        const url = asString(pr['url']);
        const rawId = asString(pr['id']) ?? (typeof pr['id'] === 'number' ? String(pr['id']) : null);
        const id = rawId?.replace(/^#/, '') ?? null;
        if (id === null || id.length === 0) {
          continue;
        }
        const repository = isRecord(pr['repository']) ? pr['repository'] : {};
        const changedPaths = devInfoChangedPaths(pr);
        const ari = asString(pr['ari']);

        links.push({
          ref: {
            provider: providerFor(url, applicationType),
            repository: asString(repository['name']) ?? asString(pr['repositoryName']) ?? '',
            id,
            url: url ?? '',
            ...(ari !== null ? { ari } : {}),
          },
          title: asString(pr['name']),
          status: asString(pr['status']),
          lastUpdate: asString(pr['lastUpdate']),
          ...(changedPaths !== undefined ? { changedPaths } : {}),
        });
      }
    }

    return links;
  };

  const getLinkedPullRequests = async (
    issueId: string,
    deadline: Deadline,
  ): Promise<JiraResult<readonly JiraPullRequestLink[]>> => {
    const operation = 'getLinkedPullRequests';

    if (!devInfoEnabled) {
      // No call: the pull-request scope is not declared yet, so the category is omitted for a
      // scope reason (Req 3.2) and the ingestor uses panel-supplied paths (Req 4.1).
      return failed(operation, 'MISSING_SCOPE', 'CLIENT', null, 0, { devInfoEnabled: false });
    }
    if (!NUMERIC_ID_PATTERN.test(issueId ?? '')) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }
    if (devInfoApplicationTypes.length === 0) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }

    const links: JiraPullRequestLink[] = [];
    let firstFailure: JiraResult<readonly JiraPullRequestLink[]> | null = null;

    for (const applicationType of devInfoApplicationTypes) {
      const result = await request(
        {
          operation,
          method: 'GET',
          idempotent: true,
          url: () =>
            route`/rest/dev-status/latest/issue/detail?${new URLSearchParams({
              issueId,
              applicationType,
              dataType: 'pullrequest',
            })}`,
        },
        deadline,
      );

      if (result.ok) {
        links.push(...parsePullRequests(result.data, applicationType));
        continue;
      }
      if (firstFailure === null) {
        firstFailure = result;
      }
    }

    // One provider answering is enough; only a clean sweep of failures is a failure.
    return links.length > 0 || firstFailure === null ? succeed(Object.freeze(links)) : firstFailure;
  };

  /* ---------------------------------------------------------------------- */
  /* Write-back: issue property                                             */
  /* ---------------------------------------------------------------------- */

  const getDecisionsProperty = async (
    workItemKey: string,
    deadline: Deadline,
  ): Promise<JiraResult<unknown>> => {
    const operation = 'getDecisionsProperty';
    if (!WORK_ITEM_KEY_PATTERN.test(workItemKey ?? '')) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }

    const counter: AttemptCounter = { attempts: 0 };
    const result = await request(
      {
        operation,
        method: 'GET',
        idempotent: true,
        url: () =>
          route`/rest/api/3/issue/${workItemKey}/properties/${DECISIONS_PROPERTY_KEY}`,
      },
      deadline,
      counter,
    );
    if (!result.ok) {
      return result;
    }
    if (!isRecord(result.data) || !('value' in result.data)) {
      return failed(operation, 'INVALID_RESPONSE', 'BODY', null, counter.attempts);
    }

    return succeed(result.data['value']);
  };

  const setDecisionsProperty = async (
    workItemKey: string,
    value: unknown,
    deadline: Deadline,
  ): Promise<JiraResult<void>> => {
    const operation = 'setDecisionsProperty';
    if (!WORK_ITEM_KEY_PATTERN.test(workItemKey ?? '')) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }
    if (value === undefined) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }

    /** Serialized size, or null when the value cannot be serialized at all. */
    const sizeOf = (candidate: unknown): number | null => {
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(candidate) as string | undefined;
      } catch {
        // Cyclic or non-serializable: refused here rather than as an opaque 400.
        return null;
      }
      return serialized === undefined ? null : Buffer.byteLength(serialized, 'utf8');
    };

    // The size guard runs on the raw value first. Redaction walks every string, so an oversized
    // payload is cheaper to refuse before that walk than after it — and it is refused either way.
    const rawSize = sizeOf(value);
    if (rawSize === null) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }
    if (rawSize > MAX_PROPERTY_BYTES) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0, {
        reason: 'PROPERTY_TOO_LARGE',
      });
    }

    // Redacted before it is written: the app's own record should never carry a credential that
    // arrived with a diff summary (Req 22.5).
    const payload = redactSecretsDeep(value);

    // Placeholders can be longer than what they replaced, so the limit is checked again.
    const payloadSize = sizeOf(payload);
    if (payloadSize === null || payloadSize > MAX_PROPERTY_BYTES) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0, {
        reason: 'PROPERTY_TOO_LARGE',
      });
    }

    const result = await request(
      {
        operation,
        method: 'PUT',
        // Idempotent by definition: the same PUT lands the same property value.
        idempotent: true,
        body: payload,
        url: () =>
          route`/rest/api/3/issue/${workItemKey}/properties/${DECISIONS_PROPERTY_KEY}`,
      },
      deadline,
    );

    return result.ok ? succeed(undefined) : result;
  };

  /* ---------------------------------------------------------------------- */
  /* Write-back: comments                                                   */
  /* ---------------------------------------------------------------------- */

  const commentRef = (raw: unknown): JiraCommentRef | null => {
    if (!isRecord(raw)) {
      return null;
    }
    const id = asString(raw['id']);
    return id === null
      ? null
      : { id, self: asString(raw['self']), createdAt: asString(raw['created']) };
  };

  const findCommentByMarker = async (
    workItemKey: string,
    recordId: string,
    deadline: Deadline,
  ): Promise<JiraResult<JiraCommentRef | null>> => {
    const operation = 'findCommentByMarker';
    if (!WORK_ITEM_KEY_PATTERN.test(workItemKey ?? '')) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }
    if (!RECORD_ID_PATTERN.test(recordId ?? '')) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }

    const marker = idempotencyMarker(recordId);
    const counter: AttemptCounter = { attempts: 0 };
    let startAt = 0;

    for (let page = 0; page < maxCommentPages; page += 1) {
      const result = await request(
        {
          operation,
          method: 'GET',
          idempotent: true,
          url: () =>
            route`/rest/api/3/issue/${workItemKey}/comment?${new URLSearchParams({
              startAt: String(startAt),
              maxResults: String(COMMENT_PAGE_SIZE),
              orderBy: '-created',
            })}`,
        },
        deadline,
        counter,
      );
      if (!result.ok) {
        return result;
      }
      if (!isRecord(result.data) || !Array.isArray(result.data['comments'])) {
        return failed(operation, 'INVALID_RESPONSE', 'BODY', null, counter.attempts);
      }

      const comments = result.data['comments'];
      for (const comment of comments) {
        if (isRecord(comment) && adfToPlainText(comment['body']).includes(marker)) {
          const ref = commentRef(comment);
          if (ref !== null) {
            return succeed(ref);
          }
        }
      }

      const total = typeof result.data['total'] === 'number' ? result.data['total'] : null;
      startAt += comments.length;
      const exhausted =
        comments.length === 0 ||
        comments.length < COMMENT_PAGE_SIZE ||
        (total !== null && startAt >= total);
      if (exhausted) {
        return succeed(null);
      }
    }

    // The guard was hit with pages unread. Answering `null` here is what turns a retry into a
    // duplicate comment, so the caller gets a retryable failure instead (Req 13.5, 13.6).
    return failed(operation, 'TRANSIENT_ERROR', 'CLIENT', null, counter.attempts, {
      reason: 'COMMENT_PAGE_GUARD',
    });
  };

  const addComment = async (
    workItemKey: string,
    draft: JiraCommentDraft,
    deadline: Deadline,
  ): Promise<JiraResult<JiraCommentRef>> => {
    const operation = 'addComment';
    if (!WORK_ITEM_KEY_PATTERN.test(workItemKey ?? '')) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }
    if (!RECORD_ID_PATTERN.test(draft?.recordId ?? '')) {
      return failed(operation, 'INVALID_REQUEST', 'CLIENT', null, 0);
    }

    const body = commentDocument(draft.paragraphs ?? [], idempotencyMarker(draft.recordId));

    const counter: AttemptCounter = { attempts: 0 };
    const result = await request(
      {
        operation,
        method: 'POST',
        // Never retried: a duplicate comment breaks Req 13.6 in a way a failure does not.
        idempotent: false,
        body: { body },
        url: () => route`/rest/api/3/issue/${workItemKey}/comment`,
      },
      deadline,
      counter,
    );
    if (!result.ok) {
      return result;
    }

    const ref = commentRef(result.data);
    return ref === null ? failed(operation, 'INVALID_RESPONSE', 'BODY', null, counter.attempts) : succeed(ref);
  };

  return Object.freeze({
    getWorkItem,
    getPermissions,
    canBrowse: (workItemKey: string, deadline: Deadline) =>
      permissionFlag(workItemKey, deadline, (permissions) => permissions.canBrowse),
    canEdit: (workItemKey: string, deadline: Deadline) =>
      permissionFlag(workItemKey, deadline, (permissions) => permissions.canEdit),
    isProjectAdmin: (workItemKey: string, deadline: Deadline) =>
      permissionFlag(workItemKey, deadline, (permissions) => permissions.isProjectAdmin),
    listProjectAdmins,
    getLinkedPullRequests,
    getDecisionsProperty,
    setDecisionsProperty,
    findCommentByMarker,
    addComment,
  });
};
