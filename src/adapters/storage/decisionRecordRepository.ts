/**
 * The append-only Decision_Record store: the app's audit trail (Req 18.1, 18.3, 22.3).
 *
 * Every Verdict, approval outcome, rejected agent mutation, and configuration change becomes a
 * Decision_Record, and a record is the only durable evidence of why a change was allowed, asked
 * about, or blocked. Two consequences shape this module:
 *
 * **It exposes no update and no delete.** Not "it has them but callers should not use them" —
 * {@link DecisionRecordRepository} has no such method, so no service, surface, or action can
 * rewrite history even by mistake (Req 18.3). The write path is a conditional put that refuses to
 * overwrite, so even a repeated id cannot replace a stored record: an identical re-append is
 * idempotent, and a divergent one is reported as a conflict.
 *
 * **The one thing that does change is stored somewhere else.** A record's write-back progresses
 * from `WRITE_BACK_PENDING` to `DONE` as the Jira and Confluence writes land (Req 13.5), which is
 * mutable state about an immutable record. Keeping it in the record would mean rewriting the
 * record, so it lives in its own key and is merged over the stored value on read. The record
 * document is written once and never touched again; the status index is free to move.
 *
 * ## Indexes are keys, not lists
 *
 * ```
 * record:<id>                                  the immutable record document
 * record.wb:<id>                               the mutable write-back state
 * record.item:<workItemKey>:<epoch>:<id>       index: by work item
 * record.proj:<PROJECTKEY>:<epoch>:<id>        index: by Jira project (upper-cased)
 * record.vid:<verdictId>:<epoch>:<id>          index: by Verdict id (Req 12.3, 18.2)
 * record.pre:<epoch>:<id>                      index: preflight records (Req 17.4)
 * record.pending:<epoch>:<id>                  queue: write-back not yet DONE
 * ```
 *
 * An index entry is its own key holding only the record id. A list in a single value would grow
 * without bound against the value size limit, and would need a read-modify-write on every append —
 * on the hottest key in the system, from concurrent Forge invocations. Separate keys append
 * without contention, and a query is a prefix scan.
 *
 * The `<epoch>` segment is the record's `createdAt` as zero-padded epoch milliseconds, which makes
 * lexicographic key order chronological and turns a time-range query into a key-range scan. An
 * ISO instant would have been more readable but contains `:`, the key separator.
 *
 * Project keys are upper-cased in the index because `aggregateMetrics` matches a project scope
 * case-insensitively; the index has to answer the same question the aggregation asks.
 *
 * ## Looking a record up by the Verdict it recorded
 *
 * A record id and the id of the Verdict it carries are *usually* the same string — `AuditStore`
 * derives one from the other — but nothing guarantees it: a caller may pass an explicit
 * `recordId`, and an `APPROVAL_OUTCOME` record's id is derived from the Approval_Request instead.
 * So "fetch the record for this Verdict id" cannot be answered by {@link
 * DecisionRecordRepository.get}, and three callers need it answered: the override workflow, which
 * has to resolve who authored the change behind a Verdict before it can evaluate the
 * self-approval gate (Req 12.3); the Issue_Panel, which renders a Verdict's approval state; and
 * the audit view. {@link RECORD_VERDICT_INDEX} is that lookup, built exactly like the others.
 *
 * Two properties of it are worth stating, because both are "a miss" rather than "a guess":
 *
 * - **A Verdict id that is not a usable key segment is never indexed**, the way a work item key
 *   that is not one gets no item index entry. {@link DecisionRecordRepository.byVerdictId}
 *   therefore answers `[]` for such an id instead of faulting: nothing could be under that key,
 *   so an empty result is the true answer and not a swallowed error.
 * - **Records appended before this index existed are not in it.** They are still readable by id,
 *   by work item, and by project — the index is additive and the record documents were never
 *   touched — but a lookup by their Verdict id answers `[]`. Re-appending the identical record
 *   backfills the entry, because `append` re-asserts every index on the idempotent path; that is
 *   a write of pointer keys only, and the conditional record write still refuses to replace the
 *   stored document.
 *
 * ## Queries return what metrics and replay consume
 *
 * `aggregateMetrics(records, scope)` and `replayDecisions(records, configFor)` both take a plain
 * `readonly DecisionRecord[]`, so that is exactly what every query here returns: full records,
 * ascending by `createdAt` then id, with the write-back state merged in. Both core functions are
 * order-independent, but a stable order keeps a rendered dashboard stable between loads.
 *
 * ## What reaches storage
 *
 * A record is projected field by field before it is written ({@link projectDecisionRecord}).
 * Anything the data model does not declare is dropped, which is what makes "no raw diff content in
 * persistence" structural rather than a convention (Req 22.3): a caller that hangs a `patch` or
 * `rawDiff` field on a record cannot get it into storage, because the stored document is built
 * from a whitelist. The free-text fields a Verdict does carry — the deciding rule and the matched
 * Policy_Rule ids, which are admin-authored strings — go through `redactSecrets` on the way in
 * (Req 22.5).
 *
 * A `VERDICT` record whose Verdict cannot be projected is **rejected**, not stored with a hole in
 * it. `aggregateMetrics` does count payload-less verdict records, because a damaged record that
 * already exists must still be accounted for — but creating one here would be manufacturing an
 * audit entry that cannot be replayed (Req 18.5), and a write that cannot be replayed is better
 * refused than recorded.
 */

import { projectKeyOf } from '../../core/metrics';
import { redactSecrets } from '../../core/redact';
import {
  AUTHORSHIP_TYPES,
  COMPONENT_KEYS,
  COVERAGE_PROVIDER_KINDS,
  DECISION_RECORD_KINDS,
  REASON_CODES,
  SURFACES,
  VERDICT_ACTIONS,
  WRITE_BACK_STATES,
  type ApprovalOutcomeRecord,
  type ComponentKey,
  type CoverageProviderKind,
  type DecisionRecord,
  type DecisionRecordKind,
  type DriftScoreValue,
  type ReasonCode,
  type RecordedComponentScore,
  type Verdict,
  type VerdictAction,
  type WriteBackState,
} from '../../core/types';

import {
  KvsRepositoryError,
  deleteDocument,
  instantSegment,
  isKeySegment,
  kvsKey,
  kvsPrefix,
  pointerId,
  readDocument,
  scanWindow,
  systemInstant,
  writeDocument,
  type IndexPointer,
  type InstantSource,
  type KvsRepositoryOperation,
  type RepositoryKvsClient,
} from './kvsRepository';

/* -------------------------------------------------------------------------- */
/* Namespaces                                                                 */
/* -------------------------------------------------------------------------- */

/** The immutable record documents. */
export const RECORD_NAMESPACE = 'record';
/** The mutable write-back state, stored apart from the immutable record (Req 13.5, 18.3). */
export const RECORD_WRITEBACK_NAMESPACE = 'record.wb';
/** Index by work item (Req 18.4). */
export const RECORD_ITEM_INDEX = 'record.item';
/** Index by Jira project (Req 19.1). */
export const RECORD_PROJECT_INDEX = 'record.proj';
/** Index by the id of the Verdict a record carries (Req 12.3, 18.2). */
export const RECORD_VERDICT_INDEX = 'record.vid';
/** Index of PREFLIGHT records (Req 17.4, 17.5). */
export const RECORD_PREFLIGHT_INDEX = 'record.pre';
/** Queue of records whose write-back has not reached `DONE` (Req 13.5). */
export const RECORD_PENDING_INDEX = 'record.pending';

const ENTITY = 'Decision_Record';

/* -------------------------------------------------------------------------- */
/* Public shapes                                                              */
/* -------------------------------------------------------------------------- */

/** How a query is narrowed. The window is `[fromInstant, toInstant)`, matching `MetricsScope`. */
export interface DecisionRecordQuery {
  /** Window start, inclusive. An unreadable bound is ignored rather than narrowing to nothing. */
  readonly fromInstant?: string;
  /** Window end, exclusive. */
  readonly toInstant?: string;
  /** At most this many records, oldest first. */
  readonly limit?: number;
  /** Max index pages to walk. */
  readonly maxPages?: number;
}

/** What {@link DecisionRecordRepository.append} did. */
export interface DecisionRecordAppendResult {
  /** The record as stored, including its write-back state. */
  readonly record: DecisionRecord;
  /** True when this call wrote the document; false when an identical record was already there. */
  readonly stored: boolean;
}

/**
 * Append-only storage and queries for Decision_Records (Req 18.1, 18.3).
 *
 * The absence of `update` and `delete` is the point. {@link setWriteBackState} is the one mutation
 * the audit trail permits, and it writes a separate key — the record document is untouched.
 */
export interface DecisionRecordRepository {
  /** Append a record. Idempotent in the record id; a divergent re-append is a conflict. */
  append(record: DecisionRecord): Promise<DecisionRecordAppendResult>;
  /** One record by id, with its current write-back state, or null. */
  get(id: string): Promise<DecisionRecord | null>;
  /** Records for one Work_Item, oldest first (Req 18.4). */
  byWorkItem(workItemKey: string, query?: DecisionRecordQuery): Promise<DecisionRecord[]>;
  /** Records for one Jira project, oldest first — the dashboard's query (Req 19.1). */
  byProject(projectKey: string, query?: DecisionRecordQuery): Promise<DecisionRecord[]>;
  /**
   * Records carrying the Verdict with this id, oldest first (Req 12.3, 18.2).
   *
   * Normally none or one. More than one is possible — the same Verdict recorded under two record
   * ids — and they come back in the same chronological order as every other query here, so a
   * caller that wants "the record for this Verdict" takes the first and gets the same answer on
   * every call.
   *
   * Answers `[]`, rather than faulting, for a Verdict id that is not a usable key segment, and
   * for a record appended before this index existed. See the module header.
   */
  byVerdictId(verdictId: string, query?: DecisionRecordQuery): Promise<DecisionRecord[]>;
  /** PREFLIGHT records, oldest first (Req 17.4, 17.5, 19.3). */
  byPreflight(query?: DecisionRecordQuery): Promise<DecisionRecord[]>;
  /** Records whose write-back has not completed, oldest first (Req 13.5). */
  pendingWriteBack(query?: DecisionRecordQuery): Promise<DecisionRecord[]>;
  /** Advance the write-back state. The only mutation this store allows, and it is stored apart. */
  setWriteBackState(id: string, state: WriteBackState, now?: string): Promise<void>;
}

export interface DecisionRecordRepositoryOptions {
  readonly client: RepositoryKvsClient;
  /** Defaults to the wall clock; used only for index and status timestamps. */
  readonly now?: InstantSource;
  /** Default max index pages per query. */
  readonly maxScanPages?: number;
}

/* -------------------------------------------------------------------------- */
/* Projection                                                                 */
/* -------------------------------------------------------------------------- */

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** A trimmed, secret-redacted string, or `''`. Used for the Verdict's rule-naming fields. */
const safeText = (value: unknown): string => {
  const trimmed = text(value);
  return trimmed === '' ? '' : redactSecrets(trimmed);
};

const member = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : null;

const integer = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;

const unitInterval = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;

/** A recorded Component_Score: a value in [0, 1] or the persisted `'EXCLUDED'` marker. */
const projectComponentScore = (value: unknown): RecordedComponentScore | null => {
  if (value == null || typeof value !== 'object') return null;
  const record = value as { value?: unknown; reason?: unknown };
  const reason = member<ReasonCode>(record.reason, REASON_CODES);

  if (record.value === 'EXCLUDED') {
    return { value: 'EXCLUDED', ...(reason === null ? {} : { reason }) };
  }
  const score = unitInterval(record.value);
  if (score === null) return null;
  return { value: score, ...(reason === null ? {} : { reason }) };
};

/** The Drift_Score: a number in [0, 1] or `'UNAVAILABLE'` (Req 8.2). */
const projectDriftScore = (value: unknown): DriftScoreValue | null => {
  if (value === 'UNAVAILABLE') return 'UNAVAILABLE';
  return unitInterval(value);
};

/**
 * A Verdict as it will be persisted: declared fields only, enums checked against their members,
 * rule-naming text redacted (Req 18.2, 22.3, 22.5).
 *
 * Returns null when the Verdict is not replayable — no action, no deciding rule, no score, or a
 * missing Component_Score — because a `VERDICT` record carrying such a payload could never satisfy
 * the replay property (Req 18.5).
 */
export const projectVerdict = (value: unknown): Verdict | null => {
  if (value == null || typeof value !== 'object') return null;
  const source = value as Record<string, unknown>;

  const id = text(source.id);
  const action = member<VerdictAction>(source.action, VERDICT_ACTIONS);
  const driftScore = projectDriftScore(source.driftScore);
  const decidingRule = safeText(source.decidingRule);
  if (id === '' || action === null || driftScore === null || decidingRule === '') return null;

  const scores = source.componentScores as Record<string, unknown> | null | undefined;
  const componentScores = {} as Record<ComponentKey, RecordedComponentScore>;
  for (const key of COMPONENT_KEYS) {
    const projected = projectComponentScore(scores?.[key]);
    if (projected === null) return null;
    componentScores[key] = projected;
  }

  const provider = member<CoverageProviderKind | 'EXCLUDED'>(source.coverageProvider, [
    ...COVERAGE_PROVIDER_KINDS,
    'EXCLUDED',
  ]);
  const authorshipType = member(source.authorshipType, AUTHORSHIP_TYPES);
  const surface = member(source.surface, SURFACES);
  const model = text(source.coverageModel);

  return {
    id,
    action,
    driftScore,
    componentScores,
    matchedRules: (Array.isArray(source.matchedRules) ? source.matchedRules : [])
      .map(safeText)
      .filter((rule) => rule !== ''),
    reasonCodes: (Array.isArray(source.reasonCodes) ? source.reasonCodes : []).flatMap((code) => {
      const reason = member<ReasonCode>(code, REASON_CODES);
      return reason === null ? [] : [reason];
    }),
    decidingRule,
    contractVersion: integer(source.contractVersion),
    contractHash: text(source.contractHash),
    changeSetHash: text(source.changeSetHash),
    configVersion: integer(source.configVersion),
    // An unreadable Authorship_Type is recorded as AGENT rather than HUMAN: the authorship
    // dimension drives the risk uplift and the containment floor, so the conservative reading is
    // the one that cannot understate risk (Req 8.3, 10.7).
    authorshipType: authorshipType ?? 'AGENT',
    preflight: source.preflight === true,
    coverageProvider: provider ?? 'EXCLUDED',
    // `coverageModel` is absent on a Verdict whose coverage score came from no model at all, and
    // `decide` omits it for exactly the same blank reading, so storing nothing for a blank model
    // is the shape a replay recomputes — unlike the flag below, this one is genuinely optional.
    ...(model === '' ? {} : { coverageModel: model }),
    // Stored whether it is true or false. `decide` always sets this to a boolean, and
    // `REPLAY_FIELDS` compares it with `absent` distinct from `false`, so keeping it only when it
    // was true made every non-degraded Verdict read back as a one-field replay MISMATCH — an
    // audit entry that cannot be replayed, which is precisely what this projection refuses to
    // write (Req 18.5). A Verdict that reaches storage without the field never came from
    // `decide`; `false` is the non-degraded reading, and it cannot hide a floor that really bound,
    // because the replay recomputes the floor from the recorded Component_Scores rather than
    // trusting this value, and reports a disagreement as the divergence it is.
    coverageFallbackFloorApplied: source.coverageFallbackFloorApplied === true,
    surface: surface ?? 'ASYNC',
    createdAt: text(source.createdAt),
  };
};

/** An approval outcome payload (Req 12.7), or null when it is unreadable. */
const projectApproval = (value: unknown): ApprovalOutcomeRecord | null => {
  if (value == null || typeof value !== 'object') return null;
  const source = value as Record<string, unknown>;
  const approver = text(source.approver);
  const outcome = member<'APPROVED' | 'REJECTED'>(source.outcome, ['APPROVED', 'REJECTED']);
  if (approver === '' || outcome === null) return null;
  return { approver, outcome, at: text(source.at) };
};

/**
 * A Decision_Record as it will be persisted: the declared fields and nothing else (Req 22.3).
 *
 * @throws KvsRepositoryError when the record is not storable — no id, an unknown kind, or a
 *   `VERDICT`/`APPROVAL_OUTCOME` kind whose payload could not be projected.
 */
export const projectDecisionRecord = (record: DecisionRecord): DecisionRecord => {
  const source = (record ?? {}) as unknown as Record<string, unknown>;
  const id = text(source.id);
  if (!isKeySegment(id)) {
    throw new KvsRepositoryError(
      ENTITY,
      'write',
      'INVALID_KEY',
      'record id is missing or is not a usable key segment',
    );
  }

  const kind = member<DecisionRecordKind>(source.kind, DECISION_RECORD_KINDS);
  if (kind === null) {
    throw new KvsRepositoryError(ENTITY, 'write', 'MALFORMED', 'record kind is not recognized', {
      id,
    });
  }

  const actor = text(source.actor);
  if (actor === '') {
    throw new KvsRepositoryError(ENTITY, 'write', 'MALFORMED', 'record must name its actor', { id });
  }

  const verdict = source.verdict === undefined ? null : projectVerdict(source.verdict);
  if (kind === 'VERDICT' && verdict === null) {
    throw new KvsRepositoryError(
      ENTITY,
      'write',
      'MALFORMED',
      'a VERDICT record must carry a replayable Verdict',
      { id },
    );
  }

  const approval = source.approval === undefined ? null : projectApproval(source.approval);
  if (kind === 'APPROVAL_OUTCOME' && approval === null) {
    throw new KvsRepositoryError(
      ENTITY,
      'write',
      'MALFORMED',
      'an APPROVAL_OUTCOME record must carry an approval outcome',
      { id },
    );
  }

  const workItemKey = text(source.workItemKey);
  const linked = (Array.isArray(source.linkedPreflightIds) ? source.linkedPreflightIds : [])
    .map(text)
    .filter(isKeySegment);

  return {
    id,
    kind,
    ...(workItemKey === '' ? {} : { workItemKey }),
    ...(verdict === null ? {} : { verdict }),
    ...(approval === null ? {} : { approval }),
    ...(source.preflight === undefined ? {} : { preflight: source.preflight === true }),
    ...(linked.length === 0 ? {} : { linkedPreflightIds: linked }),
    // An unrecognized write-back state reads as pending: claiming a write-back finished when it
    // may not have would silently drop a Jira comment and a Decision_Log entry (Req 13.5).
    writeBackState: member<WriteBackState>(source.writeBackState, WRITE_BACK_STATES) ?? 'WRITE_BACK_PENDING',
    actor,
    createdAt: text(source.createdAt),
  };
};

/* -------------------------------------------------------------------------- */
/* Keys                                                                       */
/* -------------------------------------------------------------------------- */

/** The mutable write-back state document. */
interface WriteBackStatus {
  readonly state: WriteBackState;
  readonly updatedAt: string;
}

/** A query scope segment, or an `INVALID_KEY` fault naming the entity rather than the value. */
const requireScope = (value: string): string => {
  const trimmed = text(value);
  if (!isKeySegment(trimmed)) {
    throw new KvsRepositoryError(
      ENTITY,
      'scan',
      'INVALID_KEY',
      'query scope is not a usable key segment',
    );
  }
  return trimmed;
};

const requireId = (id: string, operation: KvsRepositoryOperation): string => {
  if (!isKeySegment(id)) {
    throw new KvsRepositoryError(
      ENTITY,
      operation,
      'INVALID_KEY',
      'record id is not a usable key segment',
    );
  }
  return id;
};

const recordKey = (id: string, operation: KvsRepositoryOperation): string =>
  kvsKey(RECORD_NAMESPACE, [requireId(id, operation)]);

const writeBackKey = (id: string, operation: KvsRepositoryOperation): string =>
  kvsKey(RECORD_WRITEBACK_NAMESPACE, [requireId(id, operation)]);

/** `<index>:<scope...>:<paddedEpoch>:<id>` — see the module header on why the instant is in the key. */
const indexKey = (
  namespace: string,
  scope: readonly string[],
  createdAt: string,
  id: string,
): string => kvsKey(namespace, [...scope, instantSegment(createdAt), id]);

/* -------------------------------------------------------------------------- */
/* The repository                                                             */
/* -------------------------------------------------------------------------- */

/** Build the Decision_Record repository (Req 18.1, 18.3). */
export const createDecisionRecordRepository = (
  options: DecisionRecordRepositoryOptions,
): DecisionRecordRepository => {
  const client = options.client;
  const clock = options.now ?? systemInstant;
  const maxScanPages = options.maxScanPages;

  /** The current write-back state, or null when nothing has moved it since the record was written. */
  const writeBackOf = async (id: string): Promise<WriteBackState | null> => {
    const read = await readDocument<WriteBackStatus>(client, ENTITY, writeBackKey(id, 'read'));
    return member<WriteBackState>(read.payload?.state, WRITE_BACK_STATES);
  };

  const get = async (id: string): Promise<DecisionRecord | null> => {
    const read = await readDocument<DecisionRecord>(client, ENTITY, recordKey(id, 'read'));
    const stored = read.payload;
    if (stored == null) return null;

    const state = await writeBackOf(id);
    return state === null || state === stored.writeBackState
      ? stored
      : { ...stored, writeBackState: state };
  };

  /** Resolve index pointers to records, dropping pointers whose record is gone. */
  const resolve = async (ids: readonly string[]): Promise<DecisionRecord[]> => {
    const records: DecisionRecord[] = [];
    for (const id of ids) {
      const record = await get(id);
      // A pointer with no record behind it is a damaged index, not a record to invent. Skipping it
      // keeps the rest of the project's history readable.
      if (record !== null) records.push(record);
    }
    return records;
  };

  /** Scan one index and resolve it, in key order (chronological, then by id). */
  const queryIndex = async (
    namespace: string,
    scope: readonly string[],
    query: DecisionRecordQuery,
  ): Promise<DecisionRecord[]> => {
    const prefix = kvsPrefix(namespace, scope);
    const pages = query.maxPages ?? maxScanPages;
    const pointers = await scanWindow<IndexPointer>(client, ENTITY, prefix, {
      ...(query.fromInstant === undefined ? {} : { fromInstant: query.fromInstant }),
      ...(query.toInstant === undefined ? {} : { toInstant: query.toInstant }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(pages === undefined ? {} : { maxPages: pages }),
    });

    const ids: string[] = [];
    const seen = new Set<string>();
    for (const pointer of pointers) {
      const id = pointerId(pointer.payload);
      if (id === null || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }

    return resolve(ids);
  };

  /** Write the index entries a record belongs in. The record document is already the authority. */
  const writeIndexes = async (record: DecisionRecord, now: string): Promise<void> => {
    const pointer: IndexPointer = { id: record.id };
    const createdAt = record.createdAt;

    if (isKeySegment(record.workItemKey)) {
      await writeDocument<IndexPointer>(
        client,
        ENTITY,
        indexKey(RECORD_ITEM_INDEX, [record.workItemKey as string], createdAt, record.id),
        pointer,
        { storedAt: now },
      );

      // Upper-cased to match the case-insensitive project scope `aggregateMetrics` applies. A key
      // that cannot be attributed to a project gets no project index entry, which is the same
      // reading `projectKeyOf` gives the aggregation.
      const project = projectKeyOf(record.workItemKey)?.toUpperCase();
      if (isKeySegment(project)) {
        await writeDocument<IndexPointer>(
          client,
          ENTITY,
          indexKey(RECORD_PROJECT_INDEX, [project], createdAt, record.id),
          pointer,
          { storedAt: now },
        );
      }
    }

    // The Verdict id is read off the *projected* record, so an unreplayable Verdict — which
    // `projectDecisionRecord` has already refused for a VERDICT record — can never be indexed.
    // A local const rather than a property access, so the key-segment guard narrows it.
    const verdictId = record.verdict?.id;
    if (isKeySegment(verdictId)) {
      await writeDocument<IndexPointer>(
        client,
        ENTITY,
        indexKey(RECORD_VERDICT_INDEX, [verdictId], createdAt, record.id),
        pointer,
        { storedAt: now },
      );
    }

    if (record.preflight === true) {
      await writeDocument<IndexPointer>(
        client,
        ENTITY,
        indexKey(RECORD_PREFLIGHT_INDEX, [], createdAt, record.id),
        pointer,
        { storedAt: now },
      );
    }

    if (record.writeBackState !== 'DONE') {
      await writeDocument<IndexPointer>(
        client,
        ENTITY,
        indexKey(RECORD_PENDING_INDEX, [], createdAt, record.id),
        pointer,
        { storedAt: now },
      );
    }
  };

  const append = async (record: DecisionRecord): Promise<DecisionRecordAppendResult> => {
    const projected = projectDecisionRecord(record);
    const now = clock();

    const outcome = await writeDocument<DecisionRecord>(
      client,
      ENTITY,
      recordKey(projected.id, 'write'),
      projected,
      { storedAt: projected.createdAt === '' ? now : projected.createdAt, failIfExists: true },
    );

    if (outcome === 'EXISTS') {
      const existing = await readDocument<DecisionRecord>(
        client,
        ENTITY,
        recordKey(projected.id, 'read'),
      );
      const stored = existing.payload;

      // Idempotence is what makes a retried write-back or a replayed queue message safe. Equality
      // is taken over the projected documents, so two calls that differ only in a field storage
      // never kept are still the same append.
      if (stored != null && JSON.stringify(stored) === JSON.stringify(projected)) {
        // The indexes are re-asserted: an append whose record landed but whose index writes failed
        // is retried by writing the same record again, and that retry has to be able to finish.
        await writeIndexes(projected, now);
        return { record: (await get(projected.id)) ?? stored, stored: false };
      }

      throw new KvsRepositoryError(
        ENTITY,
        'write',
        'CONFLICT',
        'a different Decision_Record is already stored under this id; records are append-only',
        { id: projected.id },
      );
    }

    await writeIndexes(projected, now);
    return { record: projected, stored: true };
  };

  const setWriteBackState: DecisionRecordRepository['setWriteBackState'] = async (
    id,
    state,
    now,
  ) => {
    const resolved = member<WriteBackState>(state, WRITE_BACK_STATES);
    if (resolved === null) {
      throw new KvsRepositoryError(ENTITY, 'write', 'MALFORMED', 'unknown write-back state', { id });
    }

    const at = now ?? clock();
    await writeDocument<WriteBackStatus>(
      client,
      ENTITY,
      writeBackKey(id, 'write'),
      { state: resolved, updatedAt: at },
      { storedAt: at },
    );

    // Leaving the queue is a deletion of the *pointer*, never of the record. The record document
    // is untouched by this method; only the status key and the queue entry move (Req 18.3).
    if (resolved === 'DONE') {
      const stored = await readDocument<DecisionRecord>(client, ENTITY, recordKey(id, 'read'));
      const createdAt = stored.payload?.createdAt ?? '';
      await deleteDocument(
        client,
        ENTITY,
        indexKey(RECORD_PENDING_INDEX, [], createdAt, requireId(id, 'delete')),
      );
    }
  };

  return {
    append,
    get,
    // `async` rather than a bare arrow so that an unusable scope comes back as a rejected promise:
    // a method that returns a Promise must not also throw synchronously, or a caller's `.catch`
    // misses the one failure it is most likely to hit.
    byWorkItem: async (workItemKey, query = {}) =>
      queryIndex(RECORD_ITEM_INDEX, [requireScope(workItemKey)], query),
    byProject: async (projectKey, query = {}) =>
      queryIndex(RECORD_PROJECT_INDEX, [requireScope(projectKey).toUpperCase()], query),
    // Unlike the two scopes above, an unusable id answers `[]` instead of faulting. A work item
    // key or a project key comes from Jira, so an unusable one is a caller mistake worth
    // reporting; a Verdict id arrives on an Approval_Request from a surface, and since the write
    // path cannot have indexed an unusable one, "no such record" is a fact rather than a guess.
    byVerdictId: async (verdictId, query = {}) => {
      const scope = text(verdictId);
      return isKeySegment(scope) ? queryIndex(RECORD_VERDICT_INDEX, [scope], query) : [];
    },
    byPreflight: async (query = {}) => queryIndex(RECORD_PREFLIGHT_INDEX, [], query),
    pendingWriteBack: async (query = {}) => queryIndex(RECORD_PENDING_INDEX, [], query),
    setWriteBackState,
  };
};
