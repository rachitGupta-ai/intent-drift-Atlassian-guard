/**
 * The AuditStore: the service layer over the append-only Decision_Record trail (Req 18.1–18.5).
 *
 * Three callers share one store, and they want three different things from it:
 *
 * - the **decision path** appends a record for every Verdict, approval outcome, rejected agent
 *   mutation, and configuration change (Req 18.1), and asks whether a project is still in
 *   Calibration_Mode (Req 10.6);
 * - the **issue panel and the audit view** read a Work_Item's or a project's history, and must see
 *   only what the viewing user may see (Req 18.4), optionally replayed to prove each Verdict
 *   re-derives (Req 18.5);
 * - the **write-back worker** drains the records whose Jira and Confluence writes have not landed
 *   and advances their state (Req 13.5).
 *
 * This module owns none of that logic. `DecisionRecordRepository` owns persistence and the
 * indexes, `aggregateMetrics` owns the dashboard's arithmetic, `replayDecisions` owns replay, and
 * `isCalibrationMode` owns the calibration predicate. What is left — and what this file is — is
 * the orchestration those three callers would otherwise each write for themselves: deriving a
 * record from a Verdict, finding the PREFLIGHT records a PR-sourced Verdict follows on from,
 * checking Jira browse permission once per distinct Work_Item, and handing the survivors to the
 * pure core in the shape it already consumes.
 *
 * ## Append-only is inherited, not re-implemented
 *
 * The repository exposes no update and no delete, projects every record field by field before it
 * is written, and **refuses** a `VERDICT` record whose Verdict could not be replayed — no action,
 * no deciding rule, no score, a missing Component_Score, and the append throws rather than
 * storing an audit entry nobody could later check (Req 18.3, 18.5).
 *
 * Nothing here softens that. A Verdict is handed to `append` as the caller built it: this service
 * does not fill in a missing field, does not coerce one into range, and does not catch the
 * rejection and retry with less. The one state that does move after a record is written — its
 * write-back progress — is advanced through {@link AuditStore.markWriteBack}, which the repository
 * keeps under a separate key, so the recorded Verdict stays byte-identical as the write-back goes
 * from `WRITE_BACK_PENDING` to `DONE` (Req 13.5, 18.3).
 *
 * ## Permission filtering is fail-closed, and says what it withheld
 *
 * Req 18.4 is a read-side rule: a query returns only the records for Work_Items the user can read.
 * {@link AuditStore.query} enforces it by asking Jira, as the user, whether each distinct
 * Work_Item in the result is browsable, and keeping only the records whose answer was yes.
 *
 * Three answers are possible and only one of them is permissive. A denial withholds the record. A
 * permission check that *failed* — a spent deadline, a missing scope, a Jira fault — also
 * withholds it: "may not" and "could not tell" are different states, and reading the second as the
 * first would turn a transient Jira outage into an audit-trail leak. A record with no Work_Item
 * key (a `CONFIG_CHANGE`, or a Verdict on a change that referenced no work item, Req 4.5) has no
 * Work_Item permission to check against, so it is withheld too.
 *
 * Because a withheld record is silently absent from the list, every query reports how many were
 * withheld and why, in {@link AuditQueryResult.permissions}. A dashboard that shows figures over a
 * partial history can then say so, instead of presenting it as the whole.
 *
 * ## What leaves this module
 *
 * `query` returns `readonly DecisionRecord[]` and a `MetricsScope`, which is exactly what
 * `aggregateMetrics(records, scope)` and `replayDecisions(records, configFor)` take, so a caller
 * composes them without reshaping anything — and {@link AuditStore.metrics} and
 * {@link AuditStore.replay} are those two compositions, pre-wired.
 *
 * Nothing in a Decision_Record is free text that this service originates: the record shape carries
 * ids, hashes, enums, and instants, and the only admin-authored strings on it — the deciding rule
 * and the matched Policy_Rule ids — are redacted by the repository's projection on the way in
 * (Req 22.5). Raw diff content has no field to live in and never reaches storage (Req 22.3). The
 * one place text from a record could escape sideways is a log line, so diagnostics go through
 * {@link sanitizeForLog}.
 */

import { parseInstant } from '../core/approvalRules';
import { defaultConfiguration } from '../core/config';
import { createDeadline, type Clock, type Deadline } from '../core/deadline';
import { isCalibrationMode } from '../core/decisionEngine';
import {
  aggregateMetrics,
  projectKeyOf,
  type DriftMetrics,
  type MetricsScope,
} from '../core/metrics';
import { sanitizeForLog } from '../core/redact';
import { replayDecisions, type ReplayResult } from '../core/replay';
import type {
  AccountId,
  Actor,
  ApprovalOutcomeRecord,
  DecisionRecord,
  DriftConfiguration,
  Verdict,
  WriteBackState,
} from '../core/types';

import type { JiraResult } from '../adapters/jira/jiraClient';
import type {
  DecisionRecordAppendResult,
  DecisionRecordQuery,
  DecisionRecordRepository,
} from '../adapters/storage/decisionRecordRepository';
import { systemInstant, type InstantSource } from '../adapters/storage/kvsRepository';

/* -------------------------------------------------------------------------- */
/* Ports                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The one Jira capability the audit trail needs: may this user browse this Work_Item (Req 18.4).
 *
 * `JiraClient` satisfies it structurally. It is narrowed to a single method on purpose — the store
 * must not be able to read a work item, write a property, or list admins — and a test satisfies it
 * with four lines instead of a mocked client.
 *
 * The reader is expected to run **as the requesting user** (Req 1.2, 22.1). This service cannot
 * verify that, so it does not pretend to: `actor` is carried for the audit log, and the identity
 * the permission answer describes is whichever one the injected reader is bound to.
 */
export interface AuditPermissionReader {
  canBrowse(workItemKey: string, deadline: Deadline): Promise<JiraResult<boolean>>;
}

/**
 * Resolves the Drift_Configuration versions a batch of records cites, for replay (Req 9.5, 18.5).
 *
 * `(versions) => configRepository.resolver(versions, environment)` satisfies it exactly. A version
 * that is gone, or that no longer validates, must resolve to `undefined`: replay then reports
 * `CONFIG_UNAVAILABLE` rather than re-deciding against a configuration it cannot trust.
 */
export type ConfigVersionResolver = (
  versions: readonly number[],
) => Promise<(version: number) => DriftConfiguration | undefined>;

/**
 * The stored content replay may verify a record against, when the caller has it.
 *
 * Typed off `replayDecisions` so the two cannot drift apart: whatever that function accepts as its
 * content source is what a caller may hand to {@link AuditStore.replay}. Supplying the stored
 * Intent_Contract and Change_Set is what makes the Authorship_Risk_Adjuster replayable; omitting
 * them is not an error.
 */
export type AuditReplayContentSource = NonNullable<Parameters<typeof replayDecisions>[2]>;

/** Diagnostics sink. Every detail passed to it has already been through {@link sanitizeForLog}. */
export interface AuditLogger {
  warn(event: string, detail?: unknown): void;
}

/* -------------------------------------------------------------------------- */
/* Append inputs                                                              */
/* -------------------------------------------------------------------------- */

/** Who a record is attributed to: an `Actor` from a surface, or a bare account id. */
export type RecordActor = Actor | AccountId;

/** Fields every append accepts. */
interface BaseRecordInput {
  /** The Work_Item the record belongs to; what the record is indexed and permission-checked by. */
  readonly workItemKey?: string;
  /** Who caused the record. Required by the repository: a record must name its actor (Req 18.2). */
  readonly actor: RecordActor;
  /** Overrides the derived record id. Must be a usable key segment. */
  readonly recordId?: string;
  /** ISO instant; defaults per record kind, then to the store's clock. */
  readonly createdAt?: string;
  /** Defaults to `WRITE_BACK_PENDING`, which enqueues the record for write-back (Req 13.5). */
  readonly writeBackState?: WriteBackState;
}

/**
 * A Verdict to record (Req 18.1, 18.2).
 *
 * The Verdict is stored as given. Every field Req 18.2 enumerates — contract version and hash,
 * Change_Set hash, configuration version, Component_Scores, reason codes, the action, the
 * Authorship_Type, the instant — is already on it, and the repository rejects the append if any of
 * the ones replay needs is missing (Req 18.5).
 */
export interface VerdictRecordInput extends BaseRecordInput {
  readonly verdict: Verdict;
  /**
   * Whether to link prior PREFLIGHT records for the same Work_Item (Req 17.5).
   *
   * Defaults to true for a post-change Verdict and false for a Preflight_Request itself: a
   * pre-flight check does not follow on from the pre-flight checks before it.
   */
  readonly linkPreflights?: boolean;
  /** Pre-resolved links, when the caller already knows them. Skips the lookup. */
  readonly linkedPreflightIds?: readonly string[];
}

/** An Approval_Request outcome to record (Req 12.7, 18.1). */
export interface ApprovalRecordInput extends BaseRecordInput {
  /** The Verdict the approval decided; the default record id is derived from it. */
  readonly verdictId: string;
  /** The Approval_Request, when there is one; preferred over `verdictId` for the derived id. */
  readonly approvalRequestId?: string;
  readonly approval: ApprovalOutcomeRecord;
}

/**
 * A rejected agent create/amend/delete of an Intent_Contract (Req 2.5, 18.1).
 *
 * The record carries no description of the attempt, because `DecisionRecord` has no field for one.
 * That is the shape working as intended: the audit entry states that an agent-originated mutation
 * was refused, for which Work_Item, by which actor, and when — and no agent-supplied text can ride
 * into storage alongside it.
 */
export interface AgentMutationRecordInput extends BaseRecordInput {
  readonly workItemKey: string;
}

/** A Drift_Configuration change to record (Req 9.4, 18.1). */
export interface ConfigChangeRecordInput extends BaseRecordInput {
  /** The new configuration version; the default record id is derived from it. */
  readonly configVersion: number;
}

/** What an append did: the record as stored, and whether this call was the one that wrote it. */
export type AuditAppendResult = DecisionRecordAppendResult;

/* -------------------------------------------------------------------------- */
/* Read shapes                                                                */
/* -------------------------------------------------------------------------- */

/**
 * A permission-filtered query over the trail (Req 18.4).
 *
 * Exactly one of `workItemKey` and `projectKey` names the index that is scanned; giving both scans
 * the Work_Item index and additionally requires the project to match, which is how a panel scoped
 * to one project renders one item's history without trusting the key it was handed.
 */
export interface AuditQuery {
  /** One Work_Item's history (Req 18.4). */
  readonly workItemKey?: string;
  /** One Jira project's history — the dashboard's query (Req 19.1). */
  readonly projectKey?: string;
  /** Window start, inclusive, ISO-8601. */
  readonly fromInstant?: string;
  /** Window end, exclusive, ISO-8601. */
  readonly toInstant?: string;
  /** Records to scan, oldest first. Applied *before* permission filtering — see the result. */
  readonly limit?: number;
  /** Max index pages to walk. */
  readonly maxPages?: number;
  /**
   * Budget for the permission checks. Defaults to a deadline opened over
   * {@link AuditStoreOptions.permissionBudgetMs}; a caller already holding a request deadline
   * should pass it, so the checks cannot outlive the request.
   */
  readonly deadline?: Deadline;
}

/** How a Work_Item's readability came back (Req 18.4). Only `READABLE` keeps a record. */
export const BROWSE_DECISIONS = ['READABLE', 'DENIED', 'UNDETERMINED'] as const;
export type BrowseDecision = (typeof BROWSE_DECISIONS)[number];

/** What a query had to leave out, so a caller can say the history it shows is partial. */
export interface AuditPermissionSummary {
  /** Distinct Work_Items the user may browse. */
  readonly readableWorkItems: number;
  /** Distinct Work_Items the user may not browse. */
  readonly deniedWorkItems: number;
  /** Distinct Work_Items whose permission could not be determined; withheld, not assumed. */
  readonly undeterminedWorkItems: number;
  /** Records withheld because their Work_Item was denied or undetermined. */
  readonly withheldRecords: number;
  /** Records withheld because they name no Work_Item to check — see the module header. */
  readonly unattributedRecords: number;
}

/** The outcome of a permission-filtered query. */
export interface AuditQueryResult {
  /**
   * The scope these records describe, in the shape `aggregateMetrics` takes, so a caller can
   * pass `result.records, result.scope` straight through.
   */
  readonly scope: MetricsScope;
  /** The readable records, oldest first. Feeds `aggregateMetrics` and `replayDecisions` as-is. */
  readonly records: readonly DecisionRecord[];
  /** Records in scope before permission filtering; `records.length` is what survived it. */
  readonly scanned: number;
  readonly permissions: AuditPermissionSummary;
}

/** A recorded-Verdict count over one project, and whether the scan saw all of it. */
export interface VerdictCountResult {
  readonly projectKey: string;
  /** `VERDICT` records carrying a Verdict payload. */
  readonly verdicts: number;
  /** Records scanned, of every kind. */
  readonly records: number;
  /** True when the scan limit was reached, so the real counts are at least these. */
  readonly truncated: boolean;
}

/** Bounds for a count scan. */
export interface AuditCountOptions {
  /** Records to scan. Defaults to {@link AuditStoreOptions.calibrationScanRecords}. */
  readonly limit?: number;
  readonly maxPages?: number;
}

/* -------------------------------------------------------------------------- */
/* The store                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Writing and reading the Decision_Record trail (Req 18.1–18.5).
 *
 * The write methods are deliberately one per record kind rather than a single `append(record)`:
 * each kind has its own derived id, its own default instant, and — for a Verdict — its own
 * PREFLIGHT linkage, and a single entry point would leave all of that to the caller.
 *
 * There is no update and no delete, because the repository underneath has none (Req 18.3).
 */
export interface AuditStore {
  /** Record a Verdict, marking PREFLIGHT and linking prior pre-flight records (Req 17.4, 17.5). */
  recordVerdict(input: VerdictRecordInput): Promise<AuditAppendResult>;
  /** Record an Approval_Request outcome (Req 12.7). */
  recordApprovalOutcome(input: ApprovalRecordInput): Promise<AuditAppendResult>;
  /** Record a refused agent-originated contract mutation (Req 2.5). */
  recordAgentMutationRejected(input: AgentMutationRecordInput): Promise<AuditAppendResult>;
  /** Record a Drift_Configuration change (Req 9.4). */
  recordConfigChange(input: ConfigChangeRecordInput): Promise<AuditAppendResult>;

  /** One record by id, or null when it is absent or the user may not read it (Req 18.4). */
  get(
    id: string,
    actor: Actor,
    options?: { readonly deadline?: Deadline },
  ): Promise<DecisionRecord | null>;
  /** A Work_Item's or project's records, filtered to what the user may read (Req 18.4). */
  query(query: AuditQuery, actor: Actor): Promise<AuditQueryResult>;
  /** The dashboard's figures over the readable records (Req 19.1–19.6). */
  metrics(query: AuditQuery, actor: Actor): Promise<DriftMetrics>;
  /** Replay the readable Verdict records (Req 18.5). */
  replay(
    query: AuditQuery,
    actor: Actor,
    options?: { readonly contentFor?: AuditReplayContentSource },
  ): Promise<ReplayResult[]>;

  /** Recorded Verdicts for a project, as a bounded count (Req 10.6). */
  verdictCount(projectKey: string, options?: AuditCountOptions): Promise<VerdictCountResult>;
  /** Whether the project has fewer recorded Verdicts than `calibrationMinimum` (Req 10.6). */
  calibrationMode(projectKey: string, cfg?: DriftConfiguration): Promise<boolean>;

  /** Records whose write-back has not completed, oldest first (Req 13.5). */
  pendingWriteBack(query?: DecisionRecordQuery): Promise<DecisionRecord[]>;
  /** Advance a record's write-back state. Never touches the recorded Verdict (Req 13.5, 18.3). */
  markWriteBack(id: string, state: WriteBackState, now?: string): Promise<void>;
}

export interface AuditStoreOptions {
  readonly records: DecisionRecordRepository;
  /**
   * The as-user browse check Req 18.4 is enforced with. Required: a store that could not check
   * permission could not answer a query safely, and discovering that at the first read is better
   * than a store that quietly returns nothing.
   */
  readonly permissions: AuditPermissionReader;
  /** Resolves configuration versions for {@link AuditStore.replay}. */
  readonly configFor?: ConfigVersionResolver;
  /** ISO instants for records the caller did not stamp. Defaults to the wall clock. */
  readonly now?: InstantSource;
  /** Millisecond readings for default deadlines. Defaults to the wall clock. */
  readonly clock?: Clock;
  /** Budget for a query's permission checks when none is passed in. Defaults to 10 s. */
  readonly permissionBudgetMs?: number;
  /** Most PREFLIGHT ids linked onto one Verdict record. Defaults to 20 (Req 17.5). */
  readonly maxLinkedPreflightIds?: number;
  /** Records scanned when looking for prior PREFLIGHT records. Defaults to 200. */
  readonly preflightLookbackRecords?: number;
  /** Records scanned when counting a project's Verdicts. Defaults to 1000. */
  readonly calibrationScanRecords?: number;
  readonly logger?: AuditLogger;
}

/* -------------------------------------------------------------------------- */
/* Defaults                                                                   */
/* -------------------------------------------------------------------------- */

/** Budget for the permission checks of one query, when the caller passes no deadline. */
export const DEFAULT_PERMISSION_BUDGET_MS = 10_000;

/**
 * Most PREFLIGHT records linked onto one Verdict (Req 17.5).
 *
 * The link set is evidence that a change was checked before review, not a complete index of every
 * pre-flight call ever made against the Work_Item; the most recent handful is what a reader uses.
 * When the cap bites, the *newest* ids are kept, because those describe the change that was
 * actually opened.
 */
export const DEFAULT_MAX_LINKED_PREFLIGHT_IDS = 20;

/** Records scanned when looking for prior PREFLIGHT records for one Work_Item. */
export const DEFAULT_PREFLIGHT_LOOKBACK_RECORDS = 200;

/** Records scanned when counting a project's recorded Verdicts for Calibration_Mode. */
export const DEFAULT_CALIBRATION_SCAN_RECORDS = 1_000;

/* -------------------------------------------------------------------------- */
/* Small local helpers                                                        */
/* -------------------------------------------------------------------------- */

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** The account id behind a `RecordActor`. Left empty when unreadable; the repository rejects it. */
const accountIdOf = (actor: RecordActor | undefined): string =>
  typeof actor === 'string' ? text(actor) : text(actor?.accountId);

/**
 * An instant bound, or `null` when absent.
 *
 * An unreadable bound throws, the way `aggregateMetrics` does for the same string. The index scan
 * underneath would *ignore* it and answer over the whole history, and a window the caller did not
 * ask for is the one answer an audit query must not give quietly.
 */
const requireInstant = (field: string, value: string | undefined): string | null => {
  if (value === undefined) {
    return null;
  }
  if (parseInstant(value) === null) {
    throw new TypeError(`AuditQuery.${field} is not an ISO-8601 instant: ${String(value)}`);
  }
  return value;
};

/** Jira keys are case-insensitive; one permission answer covers every casing of a key. */
const permissionKey = (workItemKey: string): string => workItemKey.trim().toUpperCase();

/**
 * Whether a record is a Preflight_Request (Req 17.4).
 *
 * Both the record and its Verdict carry the flag; the same code writes both, so either one being
 * set marks the pre-review path. This mirrors how `aggregateMetrics` reads it.
 */
const isPreflightRecord = (record: DecisionRecord): boolean =>
  record?.preflight === true || record?.verdict?.preflight === true;

/** A `VERDICT` record carrying its payload — the population Calibration_Mode counts (Req 10.6). */
const isCountableVerdict = (record: DecisionRecord): boolean =>
  record?.kind === 'VERDICT' && record.verdict != null;

/* -------------------------------------------------------------------------- */
/* Construction                                                               */
/* -------------------------------------------------------------------------- */

/** Build the AuditStore over a Decision_Record repository and an as-user permission reader. */
export const createAuditStore = (options: AuditStoreOptions): AuditStore => {
  const records = options.records;
  const permissions = options.permissions;
  const instant = options.now ?? systemInstant;
  const clock: Clock = options.clock ?? (() => Date.now());
  const logger = options.logger;

  const permissionBudgetMs = options.permissionBudgetMs ?? DEFAULT_PERMISSION_BUDGET_MS;
  const maxLinkedPreflightIds = Math.max(
    0,
    Math.trunc(options.maxLinkedPreflightIds ?? DEFAULT_MAX_LINKED_PREFLIGHT_IDS),
  );
  const preflightLookbackRecords = Math.max(
    1,
    Math.trunc(options.preflightLookbackRecords ?? DEFAULT_PREFLIGHT_LOOKBACK_RECORDS),
  );
  const calibrationScanRecords = Math.max(
    1,
    Math.trunc(options.calibrationScanRecords ?? DEFAULT_CALIBRATION_SCAN_RECORDS),
  );

  /* ---------------------------------------------------------------------- */
  /* Appends                                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * The PREFLIGHT records a post-change Verdict follows on from (Req 17.5).
   *
   * "Prior" is read off the records' own instants, not off write order: the window ends, exclusive,
   * at the new record's instant, so the link set for a given Verdict is the same whenever it is
   * computed. That is what keeps a retried append idempotent — the repository compares the whole
   * projected document, and a link set that drifted between attempts would read as a conflicting
   * record rather than the same one.
   *
   * The lookback is bounded; see {@link DEFAULT_MAX_LINKED_PREFLIGHT_IDS}.
   */
  const priorPreflightIds = async (workItemKey: string, before: string): Promise<string[]> => {
    if (workItemKey === '' || maxLinkedPreflightIds === 0) {
      return [];
    }

    const bound = parseInstant(before) === null ? undefined : before;
    const prior = await records.byWorkItem(workItemKey, {
      ...(bound === undefined ? {} : { toInstant: bound }),
      limit: preflightLookbackRecords,
    });

    const ids: string[] = [];
    const seen = new Set<string>();
    for (const record of prior) {
      const id = text(record?.id);
      if (id === '' || seen.has(id) || !isPreflightRecord(record)) continue;
      seen.add(id);
      ids.push(id);
    }

    return ids.slice(Math.max(0, ids.length - maxLinkedPreflightIds));
  };

  const recordVerdict = async (input: VerdictRecordInput): Promise<AuditAppendResult> => {
    const verdict = input.verdict;
    const workItemKey = text(input.workItemKey);
    const createdAt = text(input.createdAt) || text(verdict?.createdAt) || instant();
    const preflight = verdict?.preflight === true;

    // A pre-flight check does not follow on from the pre-flight checks before it; a PR-sourced
    // Verdict does (Req 17.5).
    const link = input.linkPreflights ?? !preflight;
    const linked =
      input.linkedPreflightIds !== undefined
        ? [...input.linkedPreflightIds].map(text).filter((id) => id !== '')
        : link
          ? await priorPreflightIds(workItemKey, createdAt)
          : [];

    // Built field by field, and the Verdict is passed through untouched: the repository's
    // projection is the only thing that decides what reaches storage, and its refusal to store an
    // unreplayable Verdict is the guarantee this service exists to preserve (Req 18.5, 22.3).
    return records.append({
      id: text(input.recordId) || text(verdict?.id),
      kind: 'VERDICT',
      ...(workItemKey === '' ? {} : { workItemKey }),
      verdict,
      preflight,
      ...(linked.length === 0 ? {} : { linkedPreflightIds: linked }),
      writeBackState: input.writeBackState ?? 'WRITE_BACK_PENDING',
      actor: accountIdOf(input.actor),
      createdAt,
    });
  };

  const recordApprovalOutcome = async (input: ApprovalRecordInput): Promise<AuditAppendResult> => {
    const workItemKey = text(input.workItemKey);
    const anchor = text(input.approvalRequestId) || text(input.verdictId);
    const createdAt = text(input.createdAt) || text(input.approval?.at) || instant();

    return records.append({
      // One outcome per Approval_Request, so the request's id is the natural record id: a retried
      // append of the same outcome converges instead of writing a second audit entry (Req 18.3).
      id: text(input.recordId) || (anchor === '' ? '' : `${anchor}.approval`),
      kind: 'APPROVAL_OUTCOME',
      ...(workItemKey === '' ? {} : { workItemKey }),
      approval: input.approval,
      writeBackState: input.writeBackState ?? 'WRITE_BACK_PENDING',
      actor: accountIdOf(input.actor),
      createdAt,
    });
  };

  const recordAgentMutationRejected = async (
    input: AgentMutationRecordInput,
  ): Promise<AuditAppendResult> => {
    const workItemKey = text(input.workItemKey);
    const createdAt = text(input.createdAt) || instant();
    const stamp = parseInstant(createdAt);

    return records.append({
      id:
        text(input.recordId) ||
        (workItemKey === '' ? '' : `${workItemKey}.rejected.${stamp ?? 0}`),
      kind: 'AGENT_MUTATION_REJECTED',
      ...(workItemKey === '' ? {} : { workItemKey }),
      // Nothing to write back: a refusal is reported to the agent that attempted it, and there is
      // no Jira comment or Decision_Log entry for an attempt that changed nothing (Req 13.2).
      writeBackState: input.writeBackState ?? 'DONE',
      actor: accountIdOf(input.actor),
      createdAt,
    });
  };

  const recordConfigChange = async (
    input: ConfigChangeRecordInput,
  ): Promise<AuditAppendResult> => {
    const workItemKey = text(input.workItemKey);
    const version = Number.isFinite(input.configVersion) ? Math.trunc(input.configVersion) : 0;

    return records.append({
      // One record per configuration version (Req 9.4): versions are immutable, so re-recording
      // one is the same append, not a new entry.
      id: text(input.recordId) || (version > 0 ? `config.v${version}` : ''),
      kind: 'CONFIG_CHANGE',
      ...(workItemKey === '' ? {} : { workItemKey }),
      writeBackState: input.writeBackState ?? 'DONE',
      actor: accountIdOf(input.actor),
      createdAt: text(input.createdAt) || instant(),
    });
  };

  /* ---------------------------------------------------------------------- */
  /* Permission gate (Req 18.4)                                             */
  /* ---------------------------------------------------------------------- */

  /**
   * A browse check memoized for the life of one read.
   *
   * Memoized because a project's history spans many Work_Items and a `mypermissions` call per
   * record would spend the request's budget on questions already answered. Not cached beyond the
   * read, because a permission answer is about one user at one moment and a stale one that said
   * yes is exactly the failure Req 18.4 guards against.
   */
  const browseGate = (deadline: Deadline): ((workItemKey: string) => Promise<BrowseDecision>) => {
    const answers = new Map<string, BrowseDecision>();

    return async (workItemKey: string): Promise<BrowseDecision> => {
      const key = text(workItemKey);
      if (key === '') {
        return 'DENIED';
      }

      const cached = answers.get(permissionKey(key));
      if (cached !== undefined) {
        return cached;
      }

      let decision: BrowseDecision;
      try {
        const result = await permissions.canBrowse(key, deadline);
        // "could not tell" is its own answer, and it is not a yes.
        decision = result?.ok === true ? (result.data === true ? 'READABLE' : 'DENIED') : 'UNDETERMINED';
      } catch {
        // The reader is documented not to throw for a Jira-side condition; if it does, that is
        // still not evidence of permission.
        decision = 'UNDETERMINED';
      }

      answers.set(permissionKey(key), decision);
      return decision;
    };
  };

  const deadlineFor = (deadline: Deadline | undefined): Deadline =>
    deadline ?? createDeadline(clock(), permissionBudgetMs, clock);

  /**
   * Drops every record the user may not read, and counts what it dropped (Req 18.4).
   *
   * A record with no Work_Item key is withheld: there is no Work_Item permission to check it
   * against, and "nothing to check" must not read as "anyone may see it".
   */
  const filterReadable = async (
    scanned: readonly DecisionRecord[],
    actor: Actor,
    deadline: Deadline,
  ): Promise<{ records: DecisionRecord[]; permissions: AuditPermissionSummary }> => {
    const canBrowse = browseGate(deadline);
    const decisions = new Map<string, BrowseDecision>();

    const readable: DecisionRecord[] = [];
    let withheldRecords = 0;
    let unattributedRecords = 0;

    for (const record of scanned) {
      const workItemKey = text(record?.workItemKey);
      if (workItemKey === '') {
        unattributedRecords += 1;
        continue;
      }

      const decision = await canBrowse(workItemKey);
      decisions.set(permissionKey(workItemKey), decision);

      if (decision === 'READABLE') {
        readable.push(record);
      } else {
        withheldRecords += 1;
      }
    }

    let readableWorkItems = 0;
    let deniedWorkItems = 0;
    let undeterminedWorkItems = 0;
    for (const decision of decisions.values()) {
      if (decision === 'READABLE') readableWorkItems += 1;
      else if (decision === 'DENIED') deniedWorkItems += 1;
      else undeterminedWorkItems += 1;
    }

    const summary: AuditPermissionSummary = {
      readableWorkItems,
      deniedWorkItems,
      undeterminedWorkItems,
      withheldRecords,
      unattributedRecords,
    };

    if (withheldRecords > 0 || unattributedRecords > 0) {
      logger?.warn(
        'auditStore.recordsWithheld',
        sanitizeForLog({ actor: actor?.accountId, origin: actor?.origin, ...summary }),
      );
    }

    return { records: readable, permissions: summary };
  };

  /* ---------------------------------------------------------------------- */
  /* Reads                                                                  */
  /* ---------------------------------------------------------------------- */

  const query = async (auditQuery: AuditQuery, actor: Actor): Promise<AuditQueryResult> => {
    const workItemKey = text(auditQuery?.workItemKey);
    const projectKey = text(auditQuery?.projectKey);
    if (workItemKey === '' && projectKey === '') {
      throw new TypeError('AuditQuery must name a workItemKey or a projectKey (Req 18.4)');
    }

    const fromInstant = requireInstant('fromInstant', auditQuery.fromInstant);
    const toInstant = requireInstant('toInstant', auditQuery.toInstant);

    const window: DecisionRecordQuery = {
      ...(fromInstant === null ? {} : { fromInstant }),
      ...(toInstant === null ? {} : { toInstant }),
      ...(auditQuery.limit === undefined ? {} : { limit: auditQuery.limit }),
      ...(auditQuery.maxPages === undefined ? {} : { maxPages: auditQuery.maxPages }),
    };

    const scanned =
      workItemKey === ''
        ? await records.byProject(projectKey, window)
        : await records.byWorkItem(workItemKey, window);

    // A query naming both narrows on the Work_Item index and then checks the project, read the
    // same case-insensitive way `aggregateMetrics` reads it.
    const scoped =
      workItemKey === '' || projectKey === ''
        ? scanned
        : scanned.filter(
            (record) =>
              projectKeyOf(record?.workItemKey)?.toUpperCase() === projectKey.toUpperCase(),
          );

    const filtered = await filterReadable(scoped, actor, deadlineFor(auditQuery.deadline));

    return {
      scope: {
        ...(projectKey === '' ? {} : { projectKey }),
        ...(fromInstant === null ? {} : { fromInstant }),
        ...(toInstant === null ? {} : { toInstant }),
      },
      records: filtered.records,
      scanned: scoped.length,
      permissions: filtered.permissions,
    };
  };

  const get: AuditStore['get'] = async (id, actor, readOptions = {}) => {
    const record = await records.get(text(id));
    if (record === null) {
      return null;
    }

    const filtered = await filterReadable([record], actor, deadlineFor(readOptions.deadline));
    return filtered.records[0] ?? null;
  };

  const metrics = async (auditQuery: AuditQuery, actor: Actor): Promise<DriftMetrics> => {
    const result = await query(auditQuery, actor);
    return aggregateMetrics(result.records, result.scope);
  };

  const replay: AuditStore['replay'] = async (auditQuery, actor, replayOptions = {}) => {
    const result = await query(auditQuery, actor);

    const versions = [
      ...new Set(
        result.records.flatMap((record) => {
          const version = record?.verdict?.configVersion;
          return typeof version === 'number' && Number.isFinite(version)
            ? [Math.trunc(version)]
            : [];
        }),
      ),
    ];

    // With no resolver wired, every version is unavailable and replay says so, record by record.
    // That is a readable audit answer; a replay against a substituted configuration would not be.
    const configFor =
      options.configFor === undefined
        ? (): undefined => undefined
        : await options.configFor(versions);

    return replayOptions.contentFor === undefined
      ? replayDecisions(result.records, configFor)
      : replayDecisions(result.records, configFor, replayOptions.contentFor);
  };

  /* ---------------------------------------------------------------------- */
  /* Calibration (Req 10.6)                                                 */
  /* ---------------------------------------------------------------------- */

  const verdictCount = async (
    projectKey: string,
    countOptions: AuditCountOptions = {},
  ): Promise<VerdictCountResult> => {
    const limit = Math.max(1, Math.trunc(countOptions.limit ?? calibrationScanRecords));
    const scanned = await records.byProject(text(projectKey), {
      limit,
      ...(countOptions.maxPages === undefined ? {} : { maxPages: countOptions.maxPages }),
    });

    return {
      projectKey: text(projectKey),
      verdicts: scanned.filter(isCountableVerdict).length,
      records: scanned.length,
      truncated: scanned.length >= limit,
    };
  };

  /**
   * Whether the project is still in Calibration_Mode (Req 10.6).
   *
   * The predicate itself is `isCalibrationMode` in the core; this method only supplies the count.
   * A truncated scan answers `false`: the clamp is the one rule that *softens* a verdict, so a
   * count that may be short of the truth must not be the thing that triggers it. In practice a
   * truncated scan means the project has thousands of records, which is far past any configured
   * `calibrationMinimum` anyway.
   */
  const calibrationMode = async (
    projectKey: string,
    cfg: DriftConfiguration = defaultConfiguration(),
  ): Promise<boolean> => {
    const count = await verdictCount(projectKey);
    return count.truncated ? false : isCalibrationMode(count.verdicts, cfg);
  };

  return {
    recordVerdict,
    recordApprovalOutcome,
    recordAgentMutationRejected,
    recordConfigChange,
    get,
    query,
    metrics,
    replay,
    verdictCount,
    calibrationMode,
    pendingWriteBack: async (writeBackQuery = {}) => records.pendingWriteBack(writeBackQuery),
    // The repository stamps the transition with its own clock when none is given, and keeps it
    // under a key of its own: the recorded Verdict is not rewritten either way (Req 13.5, 18.3).
    markWriteBack: async (id, state, now) => records.setWriteBackState(id, state, now),
  };
};
