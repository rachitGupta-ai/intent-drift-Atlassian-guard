/**
 * The Write_Back_Service: Decision_Records into the systems of record (Req 13.1–13.6, 22.6).
 *
 * One Decision_Record becomes up to three artefacts — a Jira issue property, a Jira comment, and
 * a Confluence Decision_Log entry — and the whole module is built around a single question:
 * *what happens when the same record is written back twice?* The answer has to be "nothing the
 * second time", because the second time is not hypothetical. Req 13.5 retries a failed write-back
 * up to five times, the queue can deliver the same event more than once, two replicas can pick up
 * the same pending record, and a `POST /comment` whose response was lost looks exactly like a
 * `POST /comment` that never happened.
 *
 * ## Idempotence is structural, not best-effort (Req 13.6)
 *
 * Each of the three writes is preceded by a read that establishes whether the artefact already
 * exists, and each read has an unambiguous "yes", "no", and — this is the important one — "could
 * not tell":
 *
 * | Artefact | Existence check | Idempotency key |
 * |---|---|---|
 * | Issue property | `getDecisionsProperty` then {@link mergeDecisionsProperty} | `recordId` inside the document |
 * | Jira comment | `findCommentByMarker` | `idg:record:<id>` trailer in the comment body |
 * | Decision_Log entry | `appendDecisionLogEntry` (title search inside the adapter) | the entry page's title |
 *
 * **"Could not tell" is never read as "no".** `JiraClient.findCommentByMarker` deliberately
 * answers `TRANSIENT_ERROR` rather than `null` when its page guard stops a scan early, because
 * reporting absence on an incomplete scan is precisely how a retry becomes a duplicate comment.
 * This module honours that: every indeterminate read {@link SubOutcome defers} the write, leaves
 * the record `WRITE_BACK_PENDING`, and lets a later attempt — whose scan may reach further, or
 * find the comment a lost response had in fact created — decide. A deferred write-back is a
 * delay; a duplicated one is a permanent wrong entry in a system of record.
 *
 * The same reasoning drives the property merge. A read that fails is not treated as an empty
 * property: writing our single entry over a document we could not read would erase every earlier
 * record's summary, which is the "conflicting property" failure mode. And an entry already
 * present under this record's id is **never rewritten**, even if the incoming entry differs. The
 * audit trail is append-only (Req 18.3): a recorded Verdict cannot change, so a difference means
 * something is wrong upstream, and the stored value — written first, from the record as appended —
 * is the one to keep.
 *
 * Two further structural guards, both cheap and both absolute:
 *
 * - A record already marked `DONE` returns immediately, with no read and no write at all.
 * - Write-back state is advanced through {@link AuditStore.markWriteBack}, which the repository
 *   keeps under a key of its own. The recorded Verdict is byte-identical before and after
 *   (Req 13.5, 18.3). Nothing in this file writes a `DecisionRecord`.
 *
 * ## Write-back never blocks and never alters a verdict
 *
 * {@link WriteBackService.enqueue} is called from the synchronous decision path, after the
 * Decision_Record has been persisted. It pushes one small event and returns; it never throws,
 * because the verdict is already decided and a queue hiccup must not turn into an error on a
 * user's request. A push that fails leaves the record `WRITE_BACK_PENDING` in app storage, which
 * is exactly where the sweep (`AuditStore.pendingWriteBack`) looks for it.
 *
 * {@link WriteBackService.flush} runs on the async consumer (Req 22.6), which has a 900 s budget
 * and no user waiting on it. It also never throws: every failure path returns
 * `WRITE_BACK_PENDING`, and retries happen by re-enqueueing with exponential backoff up to
 * {@link MAX_WRITE_BACK_ATTEMPTS} attempts (Req 13.5) — never by escalating into the decision
 * chain, which has already run and cannot be revisited.
 *
 * ## Confluence is optional (Req 13.3, 13.4)
 *
 * `app.compatibility` marks Confluence optional, so the Decision_Log may simply not exist on a
 * site. No configured space, no injected client, or a client reporting `isProductAbsent()` means
 * the entry is skipped and the record still completes. A capability- or permission-level omission
 * (`MISSING_SCOPE`, `NO_PERMISSION`) degrades the same way: it will not fix itself on a retry, and
 * holding a record pending forever over an optional product would make every Jira write-back look
 * unfinished. Only a `TRANSIENT_ERROR` is worth retrying.
 *
 * ## Nothing secret is written
 *
 * Comment text comes from `buildExplanation`, which redacts every string it draws from outside the
 * app, and the Jira and Confluence adapters redact again at their own boundary. This module
 * redacts a third time — {@link redactSecrets} on each comment paragraph,
 * {@link redactSecretsDeep} on the property entry and the Decision_Log entry — so the guarantee
 * holds at *this* seam rather than depending on the two it sits between (Req 22.5). Redaction is
 * idempotent, so the repetition costs nothing but certainty.
 *
 * ## Layering
 *
 * Services layer: this module orchestrates adapters and the pure core and decides nothing that
 * belongs to the decision chain. It computes no score, maps no threshold, and composes no verdict
 * prose of its own — the comment body *is* the `ExplanationGenerator` template. Every platform
 * dependency arrives by injection ({@link WriteBackDeps}), so the tests drive fakes and no test
 * touches a network.
 */

import { createDeadline, type Clock, type Deadline } from '../core/deadline';
import { redactSecrets, redactSecretsDeep, sanitizeForLog, type SecretPattern } from '../core/redact';
import type { ComponentScores } from '../core/scoring/driftScorer';
import type {
  AcceptanceCriterion,
  AuthorshipType,
  DecisionRecord,
  DecisionRecordKind,
  DriftConfiguration,
  DriftScoreValue,
  IntentContract,
  ReasonCode,
  Verdict,
  VerdictAction,
  WriteBackState,
} from '../core/types';
import type {
  ConfluenceClient,
  ConfluenceOmissionReason,
  DecisionLogEntry,
} from '../adapters/confluence/confluenceClient';
import { isOmitted } from '../adapters/confluence/confluenceClient';
import type {
  WriteBackEvent,
  WriteBackPush,
  WriteBackQueue,
} from '../adapters/events/writeBackQueue';
import type { JiraClient, JiraCommentDraft } from '../adapters/jira/jiraClient';
import { MAX_PROPERTY_BYTES } from '../adapters/jira/jiraClient';
import { buildExplanation, type Explanation } from './explanationGenerator';
import type { AuditStore } from './auditStore';

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

/** Delivery attempts before a record is left pending for the sweep to pick up (Req 13.5). */
export const MAX_WRITE_BACK_ATTEMPTS = 5;

/** First retry delay; doubled per attempt (Req 13.5). */
export const RETRY_BASE_DELAY_SECONDS = 30;

/**
 * Longest delay a queue push accepts. Capping here rather than letting the platform reject the
 * push matters: a rejected push is a lost retry, and a lost retry is a record that never
 * completes.
 */
export const MAX_RETRY_DELAY_SECONDS = 900;

/** Budget for one flush when the caller passes no deadline. Well under the 900 s consumer limit. */
export const DEFAULT_FLUSH_BUDGET_MS = 60_000;

/** Schema marker on the issue-property document, so a later shape change is recognizable. */
export const DECISIONS_PROPERTY_SCHEMA = 1;

/**
 * Summaries kept in the issue property. Jira caps a property at 32 kB
 * ({@link MAX_PROPERTY_BYTES}); the cap plus the byte guard in {@link mergeDecisionsProperty}
 * keeps the document inside it. The full history lives in app storage, append-only, and the
 * property is a convenience for anything reading the issue directly.
 */
export const MAX_PROPERTY_ENTRIES = 50;

/** Prefix of the per-project Decision_Log page title (Req 13.4). */
export const DECISION_LOG_TITLE_PREFIX = 'Intent Drift Guard Decision Log - ';

/** Record kinds with nothing to write back: a refusal and a config change are not issue events. */
const NON_WRITE_BACK_KINDS: ReadonlySet<DecisionRecordKind> = new Set<DecisionRecordKind>([
  'AGENT_MUTATION_REJECTED',
  'CONFIG_CHANGE',
]);

/** Verdict actions that earn a Jira comment. An ALLOW is recorded, not announced (Req 13.2). */
const COMMENTED_ACTIONS: ReadonlySet<VerdictAction> = new Set<VerdictAction>(['ASK', 'BLOCK']);

/* -------------------------------------------------------------------------- */
/* Queue                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The queue port and its event, declared with the adapter that binds them to `@forge/events` and
 * re-exported here, where every caller of this service already imports them from.
 *
 * The shapes are unchanged; what moved is the `@forge/events` import, which has no business in a
 * layer that orchestrates adapters rather than being one (Req 8.7). The re-export is type-only,
 * so this module pulls in no platform package at runtime either.
 */
export type { WriteBackEvent, WriteBackPush, WriteBackQueue };

/** The backoff for the *next* attempt after `attempt` failed: 30 s, 60 s, 120 s, 240 s (Req 13.5). */
export const retryDelaySeconds = (attempt: number): number => {
  const completed = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;

  return Math.min(RETRY_BASE_DELAY_SECONDS * 2 ** (completed - 1), MAX_RETRY_DELAY_SECONDS);
};

/* -------------------------------------------------------------------------- */
/* The issue-property document (Req 13.1)                                     */
/* -------------------------------------------------------------------------- */

/** One Decision_Record's summary, as it appears in the issue property. */
export interface DecisionsPropertyEntry extends Record<string, unknown> {
  readonly recordId: string;
  readonly kind: DecisionRecordKind;
  readonly createdAt: string;
  readonly action?: VerdictAction;
  readonly driftScore?: DriftScoreValue;
  readonly decidingRule?: string;
  readonly reasonCodes?: readonly ReasonCode[];
  readonly verdictId?: string;
  readonly contractVersion?: number;
  readonly configVersion?: number;
  readonly authorshipType?: AuthorshipType;
  readonly preflight?: boolean;
  readonly approval?: {
    readonly approver: string;
    readonly outcome: 'APPROVED' | 'REJECTED';
    readonly at: string;
  };
}

/** The `intent-drift-guard.decisions` property document. */
export interface DecisionsProperty extends Record<string, unknown> {
  readonly schema: number;
  readonly entries: readonly DecisionsPropertyEntry[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : undefined;
};

/**
 * The summary this record contributes to the issue property (Req 13.1).
 *
 * Pure, and a total function of the record: the same record always yields the same entry, which is
 * what makes the merge below a no-op on a repeat write-back. Only recorded fields appear — nothing
 * is derived, defaulted, or filled in.
 */
export const decisionsPropertyEntry = (
  record: DecisionRecord,
  patterns: readonly SecretPattern[] = [],
): DecisionsPropertyEntry => {
  const verdict = record.verdict;
  const approval = record.approval;

  const entry: DecisionsPropertyEntry = {
    recordId: record.id,
    kind: record.kind,
    createdAt: record.createdAt,
    ...(verdict === undefined
      ? {}
      : {
          action: verdict.action,
          driftScore: verdict.driftScore,
          decidingRule: verdict.decidingRule,
          reasonCodes: [...verdict.reasonCodes],
          verdictId: verdict.id,
          contractVersion: verdict.contractVersion,
          configVersion: verdict.configVersion,
          authorshipType: verdict.authorshipType,
        }),
    ...(record.preflight === true ? { preflight: true } : {}),
    ...(approval === undefined
      ? {}
      : {
          approval: {
            approver: approval.approver,
            outcome: approval.outcome,
            at: approval.at,
          },
        }),
  };

  return redactSecretsDeep(entry, patterns);
};

/** Parses a stored property document, keeping only entries that carry a usable record id. */
const readProperty = (value: unknown): DecisionsProperty | null => {
  if (!isRecord(value) || !Array.isArray(value['entries'])) {
    return null;
  }

  const entries = value['entries'].filter(
    (entry): entry is DecisionsPropertyEntry => isRecord(entry) && text(entry['recordId']) !== undefined,
  );

  return { schema: DECISIONS_PROPERTY_SCHEMA, entries };
};

const compare = (first: string, second: string): number =>
  first < second ? -1 : first > second ? 1 : 0;

/** Deterministic order: oldest first by instant, then by id so ties never depend on arrival. */
const byInstantThenId = (first: DecisionsPropertyEntry, second: DecisionsPropertyEntry): number =>
  compare(text(first.createdAt) ?? '', text(second.createdAt) ?? '') ||
  compare(first.recordId, second.recordId);

const byteLength = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');

/** What a merge would do to the stored property. */
export interface PropertyMerge {
  /** The document to write. Identical to the stored one when `changed` is false. */
  readonly document: DecisionsProperty;
  /** False when the stored document already says everything this record has to say. */
  readonly changed: boolean;
  /** True when an entry for this record id was already present and was left untouched. */
  readonly alreadyPresent: boolean;
}

/**
 * Merges one record's summary into the stored property document (Req 13.1, 13.6).
 *
 * Pure, and the reason the property write is idempotent. Three rules carry it:
 *
 * 1. **An entry already under this record's id is never rewritten.** Not even when the incoming
 *    entry differs — the audit trail is append-only, so the first write is the recorded truth and
 *    a divergence is an upstream problem, not something to paper over here (Req 18.3). `changed`
 *    comes back false and no write is issued at all.
 * 2. **Earlier entries are preserved.** The caller only reaches this function with a document it
 *    actually read; an unreadable property defers the write rather than merging against nothing.
 * 3. **The result is a function of the entry set, not of arrival order.** Entries are sorted, then
 *    trimmed oldest-first to {@link MAX_PROPERTY_ENTRIES} and to Jira's 32 kB property cap, so two
 *    replicas merging the same record produce the same bytes.
 */
export const mergeDecisionsProperty = (
  stored: unknown,
  entry: DecisionsPropertyEntry,
): PropertyMerge => {
  const existing = readProperty(stored);
  const current = existing?.entries ?? [];
  const alreadyPresent = current.some((candidate) => candidate.recordId === entry.recordId);

  if (alreadyPresent) {
    return {
      document: { schema: DECISIONS_PROPERTY_SCHEMA, entries: [...current] },
      changed: false,
      alreadyPresent: true,
    };
  }

  const merged = [...current, entry].sort(byInstantThenId);

  // Trim oldest-first: a property that has outgrown the cap loses its least recent summaries, and
  // never the record being written back now.
  let kept = merged.slice(Math.max(0, merged.length - MAX_PROPERTY_ENTRIES));
  let document: DecisionsProperty = { schema: DECISIONS_PROPERTY_SCHEMA, entries: kept };
  while (kept.length > 1 && byteLength(document) > MAX_PROPERTY_BYTES) {
    kept = kept.slice(1);
    document = { schema: DECISIONS_PROPERTY_SCHEMA, entries: kept };
  }

  return {
    document,
    changed: existing === null || byteLength(document) !== byteLength(existing) || JSON.stringify(document) !== JSON.stringify(existing),
    alreadyPresent: false,
  };
};

/* -------------------------------------------------------------------------- */
/* The Decision_Log target (Req 13.3, 13.4)                                   */
/* -------------------------------------------------------------------------- */

/** Where a project's Decision_Log lives. Supplied by the composition root, not by configuration. */
export interface DecisionLogTarget {
  /** Confluence space key. Absent means "no Decision_Log on this site" — a silent skip. */
  readonly spaceKey: string;
  /** Defaults to {@link decisionLogTitleFor} over the Work_Item's project key. */
  readonly logPageTitle?: string;
}

/** `IDG-42` -> `IDG`. Undefined when the key is absent or not in Jira's `PROJECT-123` shape. */
export const projectKeyOf = (workItemKey: string | undefined): string | undefined => {
  const key = text(workItemKey);
  if (key === undefined) {
    return undefined;
  }
  const match = /^([A-Za-z][A-Za-z0-9_]*)-\d+$/.exec(key);

  return match?.[1]?.toUpperCase();
};

/** The project's Decision_Log page title (Req 13.4). */
export const decisionLogTitleFor = (projectKey: string): string =>
  `${DECISION_LOG_TITLE_PREFIX}${projectKey}`;

/**
 * The Decision_Log entry for a record (Req 13.3).
 *
 * Returns `null` when the entry could not be stated honestly: the log names an action, a drift
 * score, and a deciding rule, and an approval-outcome record carries none of its own. The caller
 * supplies the Verdict the approval decided through {@link WriteBackContext.verdict}; without it
 * the Confluence entry is skipped rather than invented, and the append-only trail in app storage
 * remains the record of what happened.
 */
export const decisionLogEntryFor = (input: {
  readonly record: DecisionRecord;
  readonly verdict?: Verdict;
  readonly target: DecisionLogTarget;
  readonly explanation?: Explanation;
  readonly panelUrl?: string;
  readonly patterns?: readonly SecretPattern[];
}): DecisionLogEntry | null => {
  const { record, target, explanation, panelUrl } = input;
  const verdict = record.verdict ?? input.verdict;
  if (verdict === undefined) {
    return null;
  }

  const projectKey = projectKeyOf(record.workItemKey);
  const logPageTitle =
    text(target.logPageTitle) ?? (projectKey === undefined ? undefined : decisionLogTitleFor(projectKey));
  if (logPageTitle === undefined) {
    return null;
  }

  const unaddressed: AcceptanceCriterion[] = (explanation?.evidence.unaddressedCriteria ?? []).map(
    (criterion) => ({
      id: criterion.id,
      text: criterion.text,
      sourceRef: criterion.sourceRef ?? '',
    }),
  );

  const entry: DecisionLogEntry = {
    recordId: record.id,
    spaceKey: target.spaceKey,
    logPageTitle,
    ...(text(record.workItemKey) === undefined ? {} : { workItemKey: record.workItemKey }),
    action: verdict.action,
    driftScore: verdict.driftScore,
    decidingRule: verdict.decidingRule,
    reasonCodes: [...verdict.reasonCodes],
    authorshipType: verdict.authorshipType,
    ...(unaddressed.length === 0 ? {} : { unaddressedCriteria: unaddressed }),
    ...(explanation === undefined || explanation.evidence.outOfScopePaths.length === 0
      ? {}
      : { outOfScopePaths: [...explanation.evidence.outOfScopePaths] }),
    ...(text(panelUrl) === undefined ? {} : { panelUrl }),
    createdAt: record.createdAt,
  };

  return redactSecretsDeep(entry, input.patterns ?? []);
};

/* -------------------------------------------------------------------------- */
/* The comment (Req 13.2)                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Whether this record earns a Jira comment: an ASK or BLOCK Verdict, or an approval outcome
 * (Req 13.2).
 *
 * An ALLOW is deliberately silent. Commenting on every aligned change would bury the ones that
 * need a human, and the verdict is still in the issue property and the Decision_Log either way.
 */
export const needsComment = (record: DecisionRecord): boolean => {
  if (record.kind === 'APPROVAL_OUTCOME') {
    return true;
  }
  if (record.kind !== 'VERDICT') {
    return false;
  }

  return record.verdict !== undefined && COMMENTED_ACTIONS.has(record.verdict.action);
};

const formatScore = (score: DriftScoreValue | undefined): string =>
  typeof score === 'number' && Number.isFinite(score) ? score.toFixed(2) : 'unavailable';

/**
 * The comment body (Req 13.2).
 *
 * For a Verdict the body *is* the `ExplanationGenerator` template, which already names the
 * verdict, the drift score, the top contributing components, the out-of-scope paths, and the
 * unaddressed criteria, deterministically and with every outside string redacted. Nothing is
 * composed here, because a second rendering of the same facts would be a second thing to keep in
 * step with the panel.
 *
 * An approval outcome has no Verdict of its own, so its two lines are stated from the recorded
 * outcome, and the Verdict it decided is named when the caller supplied it.
 */
export const commentParagraphs = (input: {
  readonly record: DecisionRecord;
  readonly explanation?: Explanation;
  readonly verdict?: Verdict;
  readonly panelUrl?: string;
  readonly patterns?: readonly SecretPattern[];
}): string[] => {
  const { record, explanation, panelUrl } = input;
  const patterns = input.patterns ?? [];
  const body: string[] = [];

  if (record.kind === 'APPROVAL_OUTCOME') {
    const approval = record.approval;
    const verdict = input.verdict;
    if (approval !== undefined) {
      body.push(`Intent Drift Guard: override ${approval.outcome} by ${approval.approver}.`);
      body.push(`Recorded at ${approval.at}.`);
      if (verdict !== undefined) {
        body.push(
          `Original verdict: ${verdict.action}, drift score ${formatScore(verdict.driftScore)}, deciding rule ${verdict.decidingRule}.`,
        );
      }
    }
  } else if (explanation !== undefined) {
    body.push(explanation.template);
  }

  // The panel link is a trailer, not a body. Without the explanation (or the recorded outcome) a
  // comment would say nothing but "look elsewhere", and the marker would make that empty comment
  // the only one this record ever gets (Req 13.6). An empty list is the caller's signal to defer.
  if (body.length === 0) {
    return [];
  }
  if (text(panelUrl) !== undefined) {
    body.push(`Open the Intent Drift Guard panel: ${panelUrl}`);
  }

  return body.map((line) => redactSecrets(line, patterns)).filter((line) => line.length > 0);
};

/**
 * The minimal contract for a Verdict whose Intent_Contract the caller did not supply.
 *
 * `buildExplanation` tolerates a contract with no sources and no criteria — the template simply
 * says less (it keeps the verdict, score, components, and deciding rule Req 13.2 asks for) and
 * never fills the gap with a guess. Carrying the recorded version and hash means the comment still
 * says which contract the change was judged against.
 */
const contractFromVerdict = (record: DecisionRecord, verdict: Verdict): IntentContract => ({
  workItemKey: record.workItemKey ?? '',
  version: verdict.contractVersion,
  contentHash: verdict.contractHash,
  status: 'OK',
  intentSources: [],
  acceptanceCriteria: [],
  declaredAreas: [],
  dependencies: [],
  goals: [],
  priorDecisionRecordIds: [],
  contextCompleteness: {
    categories: {
      WORK_ITEM: { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' },
      PARENT_EPIC: { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' },
      CONFLUENCE_PAGES: { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' },
      LINKED_WORK_ITEMS: { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' },
      GOALS: { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' },
      TEAM_OWNERSHIP: { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' },
      DEPENDENCIES: { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' },
    },
    partial: true,
  },
  assembledAt: record.createdAt,
});

/* -------------------------------------------------------------------------- */
/* Service shapes                                                             */
/* -------------------------------------------------------------------------- */

/**
 * What a record needs from outside itself to be written back. All of it optional, and every
 * absence has a defined, non-destructive reading.
 */
export interface WriteBackContext {
  /** The Intent_Contract the Verdict was judged against; adds citations and criterion text. */
  readonly contract?: IntentContract;
  /**
   * The Drift_Configuration version the Verdict recorded. Required for a Verdict comment: the
   * template names thresholds and component weights, and stating a different version's numbers in
   * a system of record would be a factual error. Absent defers the comment rather than guessing.
   */
  readonly cfg?: DriftConfiguration;
  /** Live Component_Scores, whose `detail` carries the out-of-scope paths and criteria evidence. */
  readonly components?: ComponentScores;
  /** The Verdict an `APPROVAL_OUTCOME` record decided; that record carries none of its own. */
  readonly verdict?: Verdict;
  /** Deep link to the Issue_Panel (Req 13.2). */
  readonly panelUrl?: string;
  /** Where the Decision_Log lives; absent means this site has none. */
  readonly decisionLog?: DecisionLogTarget;
}

/** Resolves a record's context on the consumer, where only the queue event arrived. */
export type WriteBackContextSource = (
  record: DecisionRecord,
) => WriteBackContext | null | undefined | Promise<WriteBackContext | null | undefined>;

/** Options for one {@link WriteBackService.flush}. */
export interface FlushOptions {
  /** Supplied context wins over {@link WriteBackDeps.contextFor}. */
  readonly context?: WriteBackContext;
  /** Which delivery this is, 1-based. Drives the backoff and the attempt cap (Req 13.5). */
  readonly attempt?: number;
  /** The consumer's budget. Defaults to {@link DEFAULT_FLUSH_BUDGET_MS}. */
  readonly deadline?: Deadline;
}

/**
 * The outcome of one artefact's write-back.
 *
 * `DEFERRED` is the load-bearing one: the write did not happen *and* whether it needs to happen is
 * unknown, so the record stays pending and a later attempt decides. It is never collapsed into
 * `SKIPPED`, because "nothing to do" and "could not tell" are the two readings that must not share
 * a code path (Req 13.6).
 */
export type SubOutcome =
  /** The artefact was created by this attempt. */
  | 'WRITTEN'
  /** The artefact already existed, under this record's idempotency key. Nothing was written. */
  | 'ALREADY_PRESENT'
  /** Nothing to write: this record kind, action, or site has no such artefact. */
  | 'SKIPPED'
  /** The destination is not available to this installation, and a retry would not change that. */
  | 'UNAVAILABLE'
  /** Indeterminate. Writing now could duplicate or clobber; a later attempt will resolve it. */
  | 'DEFERRED';

/** The per-artefact detail behind a flush, for logs and tests. */
export interface WriteBackReport {
  readonly recordId: string;
  readonly state: WriteBackState;
  readonly attempt: number;
  readonly property: SubOutcome;
  readonly comment: SubOutcome;
  readonly decisionLog: SubOutcome;
  /** Set when the state is pending and a retry was queued. */
  readonly retryInSeconds?: number;
}

/** Diagnostics sink. Everything passed to it has already been through {@link sanitizeForLog}. */
export interface WriteBackLogger {
  warn(event: string, detail?: unknown): void;
  note?(event: string, detail?: unknown): void;
}

export interface WriteBackDeps {
  /** Write-back state transitions and the pending sweep. Never used to rewrite a record. */
  readonly audit: AuditStore;
  /** Jira property and comment write-back (Req 13.1, 13.2). */
  readonly jira: JiraClient;
  /** Decision_Log write-back. Omit on a site without Confluence (Req 13.3). */
  readonly confluence?: ConfluenceClient | null;
  /**
   * The `writeback` queue (Req 13.5, 22.6).
   *
   * Required, and injected: `createForgeWriteBackQueue()` in `src/adapters/events/` is the
   * production binding, and a test binds a recording fake. It used to be optional, with the
   * platform queue built lazily in here when nothing was supplied — a default that could only run
   * in production, inside a layer that is meant to hold no `@forge/*` import at all.
   */
  readonly queue: WriteBackQueue;
  /** Resolves context from a record on the consumer path. */
  readonly contextFor?: WriteBackContextSource;
  /** The Issue_Panel deep link for a Work_Item, when the context carries none. */
  readonly panelUrlFor?: (workItemKey: string) => string | undefined;
  /** The Decision_Log target for a record, when the context carries none. */
  readonly decisionLogFor?: (record: DecisionRecord) => DecisionLogTarget | null | undefined;
  /** Site-configured redaction patterns, added to the built-in classes (Req 22.5). */
  readonly secretPatterns?: readonly SecretPattern[];
  /** ISO instants for write-back state transitions. Defaults to the wall clock. */
  readonly now?: () => string;
  /** Millisecond readings for the default flush deadline. Defaults to the wall clock. */
  readonly clock?: Clock;
  readonly flushBudgetMs?: number;
  readonly logger?: WriteBackLogger;
}

/**
 * Decision_Records into Jira and Confluence (Req 13).
 *
 * Both methods are safe to call any number of times for the same record: `enqueue` is a queue
 * push, and `flush` is idempotent per artefact (Req 13.6).
 */
export interface WriteBackService {
  /**
   * Push the record onto the `writeback` queue and return. Never throws (Req 22.6).
   *
   * Only the record id travels: a queue payload is capped, and the consumer resolves the record
   * from app storage — the one copy Req 13.5 treats as authoritative — through
   * {@link WriteBackDeps.contextFor}.
   */
  enqueue(record: DecisionRecord): Promise<void>;
  /** Write the record back, exactly once per artefact. Never throws (Req 13.1–13.6). */
  flush(record: DecisionRecord, options?: FlushOptions): Promise<WriteBackState>;
  /** As {@link flush}, with the per-artefact detail the queue consumer logs. */
  flushWithReport(record: DecisionRecord, options?: FlushOptions): Promise<WriteBackReport>;
  /** The consumer entry point: resolve the event's record from app storage, then flush it. */
  consume(event: WriteBackEvent): Promise<WriteBackState>;
}

/* -------------------------------------------------------------------------- */
/* Implementation                                                             */
/* -------------------------------------------------------------------------- */

const defaultLogger: WriteBackLogger = {
  warn: (event, detail) => {
    console.warn(event, detail);
  },
};

/** A sub-outcome that leaves nothing outstanding. Anything else keeps the record pending. */
const settled = (outcome: SubOutcome): boolean => outcome !== 'DEFERRED';

/**
 * True when a Confluence omission is an installation-level fact rather than a passing fault.
 *
 * A missing capability or a space the user may not write to will read the same way on the fifth
 * attempt as on the first. Only `TRANSIENT_ERROR` earns a retry; the rest degrade silently,
 * because holding every Jira write-back open over an optional product would make the whole trail
 * look unfinished (Req 13.3).
 */
const confluenceUnavailable = (reason: ConfluenceOmissionReason): boolean =>
  reason === 'MISSING_SCOPE' || reason === 'NO_PERMISSION';

export const createWriteBackService = (deps: WriteBackDeps): WriteBackService => {
  const { audit, jira } = deps;
  const confluence = deps.confluence ?? null;
  const logger = deps.logger ?? defaultLogger;
  const patterns = deps.secretPatterns ?? [];
  const now = deps.now ?? ((): string => new Date().toISOString());
  const clock = deps.clock ?? ((): number => Date.now());
  const flushBudgetMs = Math.max(1, Math.floor(deps.flushBudgetMs ?? DEFAULT_FLUSH_BUDGET_MS));

  const note = (event: string, detail?: unknown): void => {
    logger.note?.(event, sanitizeForLog(detail, patterns));
  };
  const warn = (event: string, detail?: unknown): void => {
    logger.warn(event, sanitizeForLog(detail, patterns));
  };

  /** Pushes one event. Returns false on any failure; the record stays pending for the sweep. */
  const push = async (event: WriteBackEvent, delayInSeconds?: number): Promise<boolean> => {
    try {
      await deps.queue.push(
        delayInSeconds === undefined ? { body: event } : { body: event, delayInSeconds },
      );

      return true;
    } catch (error) {
      // A verdict has already been decided and returned; a queue fault cannot be allowed to
      // surface on that path (Req 22.6). `pendingWriteBack` is the recovery (Req 13.5).
      warn('writeback.enqueueFailed', {
        recordId: event.recordId,
        attempt: event.attempt,
        error: error instanceof Error ? error.name : 'UnknownError',
      });

      return false;
    }
  };

  const resolveContext = async (
    record: DecisionRecord,
    supplied: WriteBackContext | undefined,
  ): Promise<WriteBackContext> => {
    if (supplied !== undefined) {
      return supplied;
    }
    if (deps.contextFor === undefined) {
      return {};
    }
    try {
      return (await deps.contextFor(record)) ?? {};
    } catch (error) {
      warn('writeback.contextUnresolved', {
        recordId: record.id,
        error: error instanceof Error ? error.name : 'UnknownError',
      });

      return {};
    }
  };

  /* ---------------------------------------------------------------------- */
  /* Jira issue property (Req 13.1)                                         */
  /* ---------------------------------------------------------------------- */

  const flushProperty = async (
    record: DecisionRecord,
    workItemKey: string,
    deadline: Deadline,
  ): Promise<SubOutcome> => {
    const stored = await jira.getDecisionsProperty(workItemKey, deadline);

    // NOT_FOUND is the one definite absence: the property has never been written. Every other
    // failure leaves the document unknown, and writing our single entry over a document we could
    // not read would erase every earlier summary.
    if (!stored.ok && stored.failure.kind !== 'NOT_FOUND') {
      warn('writeback.propertyReadDeferred', {
        recordId: record.id,
        kind: stored.failure.kind,
        cause: stored.failure.cause,
      });

      return 'DEFERRED';
    }

    const merge = mergeDecisionsProperty(
      stored.ok ? stored.data : null,
      decisionsPropertyEntry(record, patterns),
    );

    if (!merge.changed) {
      return merge.alreadyPresent ? 'ALREADY_PRESENT' : 'SKIPPED';
    }

    const written = await jira.setDecisionsProperty(workItemKey, merge.document, deadline);
    if (!written.ok) {
      warn('writeback.propertyWriteDeferred', {
        recordId: record.id,
        kind: written.failure.kind,
        cause: written.failure.cause,
      });

      return 'DEFERRED';
    }

    return 'WRITTEN';
  };

  /* ---------------------------------------------------------------------- */
  /* Jira comment (Req 13.2, 13.6)                                          */
  /* ---------------------------------------------------------------------- */

  const flushComment = async (
    record: DecisionRecord,
    workItemKey: string,
    paragraphs: readonly string[],
    deadline: Deadline,
  ): Promise<SubOutcome> => {
    if (paragraphs.length === 0) {
      return 'SKIPPED';
    }

    const existing = await jira.findCommentByMarker(workItemKey, record.id, deadline);

    // The scan is the whole idempotency guarantee. An incomplete scan reports TRANSIENT_ERROR
    // rather than null precisely so this branch exists: not knowing means not writing.
    if (!existing.ok) {
      warn('writeback.commentScanDeferred', {
        recordId: record.id,
        kind: existing.failure.kind,
        cause: existing.failure.cause,
        attempts: existing.failure.attempts,
      });

      return 'DEFERRED';
    }
    if (existing.data !== null) {
      return 'ALREADY_PRESENT';
    }

    const draft: JiraCommentDraft = { recordId: record.id, paragraphs: [...paragraphs] };
    const added = await jira.addComment(workItemKey, draft, deadline);
    if (!added.ok) {
      // `POST /comment` is never retried inside the adapter, so the comment may or may not exist.
      // The next attempt's marker scan is what settles it — which is why this defers rather than
      // reporting a failure that a caller might answer by posting again.
      warn('writeback.commentWriteDeferred', {
        recordId: record.id,
        kind: added.failure.kind,
        cause: added.failure.cause,
      });

      return 'DEFERRED';
    }

    return 'WRITTEN';
  };

  /* ---------------------------------------------------------------------- */
  /* Confluence Decision_Log (Req 13.3, 13.4)                               */
  /* ---------------------------------------------------------------------- */

  const flushDecisionLog = async (
    record: DecisionRecord,
    context: WriteBackContext,
    explanation: Explanation | undefined,
    panelUrl: string | undefined,
    deadline: Deadline,
  ): Promise<SubOutcome> => {
    if (confluence === null) {
      return 'SKIPPED';
    }

    const target = context.decisionLog ?? deps.decisionLogFor?.(record) ?? null;
    if (target === null || text(target.spaceKey) === undefined) {
      // No Decision_Log configured for this site. Confluence is optional, so this is a skip and
      // not an omission to retry.
      return 'SKIPPED';
    }

    if (confluence.isProductAbsent()) {
      note('writeback.decisionLogProductAbsent', { recordId: record.id });

      return 'UNAVAILABLE';
    }

    const entry = decisionLogEntryFor({
      record,
      ...(context.verdict === undefined ? {} : { verdict: context.verdict }),
      target,
      ...(explanation === undefined ? {} : { explanation }),
      ...(panelUrl === undefined ? {} : { panelUrl }),
      patterns,
    });
    if (entry === null) {
      note('writeback.decisionLogEntryNotStatable', { recordId: record.id, kind: record.kind });

      return 'SKIPPED';
    }

    const appended = await confluence.appendDecisionLogEntry(entry, deadline);
    if (!isOmitted(appended)) {
      // A racing replica loses the create on a title conflict and reads back ALREADY_RECORDED.
      // Exactly one entry exists either way, which is what Req 13.6 asks for.
      return appended.data.outcome === 'ALREADY_RECORDED' ? 'ALREADY_PRESENT' : 'WRITTEN';
    }

    if (confluenceUnavailable(appended.reason)) {
      note('writeback.decisionLogUnavailable', {
        recordId: record.id,
        code: appended.code,
        reason: appended.reason,
      });

      return 'UNAVAILABLE';
    }

    warn('writeback.decisionLogDeferred', {
      recordId: record.id,
      code: appended.code,
      reason: appended.reason,
    });

    return 'DEFERRED';
  };

  /* ---------------------------------------------------------------------- */
  /* flush                                                                  */
  /* ---------------------------------------------------------------------- */

  const flushWithReport = async (
    record: DecisionRecord,
    options: FlushOptions = {},
  ): Promise<WriteBackReport> => {
    const attempt = Math.max(1, Math.floor(options.attempt ?? 1));
    const base = { recordId: record.id, attempt };

    // Already finished. No read, no write, nothing to duplicate — the cheapest and strongest of
    // the idempotency guards (Req 13.6).
    if (record.writeBackState === 'DONE') {
      return { ...base, state: 'DONE', property: 'SKIPPED', comment: 'SKIPPED', decisionLog: 'SKIPPED' };
    }

    if (NON_WRITE_BACK_KINDS.has(record.kind)) {
      await markDone(record);

      return { ...base, state: 'DONE', property: 'SKIPPED', comment: 'SKIPPED', decisionLog: 'SKIPPED' };
    }

    const deadline = options.deadline ?? createDeadline(clock(), flushBudgetMs, clock);

    try {
      const context = await resolveContext(record, options.context);
      const workItemKey = text(record.workItemKey);

      // No Work_Item means no issue to write to: a Preflight_Request that referenced none
      // (Req 4.5). The Decision_Log entry needs a project key it cannot derive either, so the
      // record completes with nothing written rather than staying pending for ever.
      if (workItemKey === undefined) {
        note('writeback.noWorkItem', { recordId: record.id });
        await markDone(record);

        return { ...base, state: 'DONE', property: 'SKIPPED', comment: 'SKIPPED', decisionLog: 'SKIPPED' };
      }

      const panelUrl = text(context.panelUrl) ?? text(deps.panelUrlFor?.(workItemKey));
      const verdict = record.verdict ?? context.verdict;
      // A Verdict comment names thresholds and weights, so it needs the configuration version the
      // Verdict recorded. Without it the comment defers rather than stating another version's
      // numbers in a system of record.
      const explanation =
        record.verdict !== undefined && context.cfg !== undefined
          ? buildExplanation({
              verdict: record.verdict,
              contract: context.contract ?? contractFromVerdict(record, record.verdict),
              cfg: context.cfg,
              ...(context.components === undefined ? {} : { components: context.components }),
              secretPatterns: patterns,
            })
          : undefined;

      const commentDue = needsComment(record);
      const paragraphs = commentDue
        ? commentParagraphs({
            record,
            ...(explanation === undefined ? {} : { explanation }),
            ...(verdict === undefined ? {} : { verdict }),
            ...(panelUrl === undefined ? {} : { panelUrl }),
            patterns,
          })
        : [];

      // A comment is due but there is nothing honest to put in it: a Verdict whose configuration
      // version could not be resolved. Defer rather than post a thinner comment that a later
      // attempt could not replace — the marker makes the first comment the only one (Req 13.6).
      const commentDeferredForContext = commentDue && paragraphs.length === 0;
      if (commentDeferredForContext) {
        warn('writeback.commentContextMissing', { recordId: record.id, kind: record.kind });
      }

      const property = await flushProperty(record, workItemKey, deadline);
      const comment = commentDeferredForContext
        ? 'DEFERRED'
        : await flushComment(record, workItemKey, paragraphs, deadline);
      const decisionLog = await flushDecisionLog(record, context, explanation, panelUrl, deadline);

      const state: WriteBackState =
        settled(property) && settled(comment) && settled(decisionLog) ? 'DONE' : 'WRITE_BACK_PENDING';

      const report: WriteBackReport = { ...base, state, property, comment, decisionLog };
      if (state === 'DONE') {
        await markDone(record);
        note('writeback.flushed', report);

        return report;
      }

      return await deferRetry(record, report);
    } catch (error) {
      // Nothing in here is allowed to throw at a consumer: a thrown write-back would be retried
      // by the platform with no state recorded, and a record whose state nobody advanced is a
      // record nobody comes back to.
      warn('writeback.flushFailed', {
        recordId: record.id,
        attempt,
        error: error instanceof Error ? error.name : 'UnknownError',
      });

      return await deferRetry(record, {
        ...base,
        state: 'WRITE_BACK_PENDING',
        property: 'DEFERRED',
        comment: 'DEFERRED',
        decisionLog: 'DEFERRED',
      });
    }
  };

  /** Advances the record to DONE. The recorded Verdict is untouched (Req 13.5, 18.3). */
  const markDone = async (record: DecisionRecord): Promise<void> => {
    try {
      await audit.markWriteBack(record.id, 'DONE', now());
    } catch (error) {
      // The artefacts are written and idempotent; a failed transition only costs a redundant,
      // no-op retry later. It is not worth reporting as a write-back failure.
      warn('writeback.markDoneFailed', {
        recordId: record.id,
        error: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  };

  /**
   * Keeps the record pending and queues the next attempt with exponential backoff, up to
   * {@link MAX_WRITE_BACK_ATTEMPTS} (Req 13.5).
   *
   * The marking is unconditional even though a record reaching here is already pending — a record
   * marked `DONE` never gets this far. It is written anyway for three reasons: Req 13.5 names the
   * marking explicitly, the repository stamps it with an `updatedAt` that is the only record of
   * when the last attempt ran, and a `DONE` state written in error is repaired rather than left to
   * hide the record from the pending sweep.
   *
   * Past the attempt cap the record stays pending in app storage, which is where
   * `AuditStore.pendingWriteBack` finds it — "until a retry succeeds" is an invariant, not a
   * countdown to giving up.
   */
  const deferRetry = async (
    record: DecisionRecord,
    report: WriteBackReport,
  ): Promise<WriteBackReport> => {
    try {
      await audit.markWriteBack(record.id, 'WRITE_BACK_PENDING', now());
    } catch (error) {
      warn('writeback.markPendingFailed', {
        recordId: record.id,
        error: error instanceof Error ? error.name : 'UnknownError',
      });
    }

    if (report.attempt >= MAX_WRITE_BACK_ATTEMPTS) {
      warn('writeback.attemptsExhausted', report);

      return report;
    }

    const delay = retryDelaySeconds(report.attempt);
    const queued = await push(
      {
        recordId: record.id,
        ...(text(record.workItemKey) === undefined ? {} : { workItemKey: record.workItemKey }),
        attempt: report.attempt + 1,
      },
      delay,
    );

    const next: WriteBackReport = queued ? { ...report, retryInSeconds: delay } : report;
    note('writeback.deferred', next);

    return next;
  };

  /* ---------------------------------------------------------------------- */
  /* Public surface                                                         */
  /* ---------------------------------------------------------------------- */

  return {
    enqueue: async (record) => {
      if (record.writeBackState === 'DONE' || NON_WRITE_BACK_KINDS.has(record.kind)) {
        return;
      }

      await push({
        recordId: record.id,
        ...(text(record.workItemKey) === undefined ? {} : { workItemKey: record.workItemKey }),
        attempt: 1,
      });
    },

    flush: async (record, options) => (await flushWithReport(record, options)).state,

    flushWithReport,

    consume: async (event) => {
      const recordId = text(event?.recordId);
      if (recordId === undefined) {
        warn('writeback.eventMalformed', { attempt: event?.attempt });

        return 'DONE';
      }

      const attempt = Math.max(1, Math.floor(Number(event.attempt) || 1));

      try {
        const pending = await audit.pendingWriteBack();
        const record = pending.find((candidate) => candidate.id === recordId);
        if (record === undefined) {
          // Not pending any more: a previous delivery finished it, or the record never needed a
          // write-back. Either way a duplicate delivery writes nothing (Req 13.6).
          note('writeback.alreadySettled', { recordId, attempt });

          return 'DONE';
        }

        return (await flushWithReport(record, { attempt })).state;
      } catch (error) {
        warn('writeback.consumeFailed', {
          recordId,
          attempt,
          error: error instanceof Error ? error.name : 'UnknownError',
        });

        return 'WRITE_BACK_PENDING';
      }
    },
  };
};
