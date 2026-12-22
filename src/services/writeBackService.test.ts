/**
 * Sanity tests for the Write_Back_Service (task 20.1; Req 13.1–13.6, 22.6).
 *
 * The service writes to two systems of record, so everything here runs against in-memory fakes:
 * no network, no queue, no clock. The fakes are deliberately faithful on the one point the whole
 * module turns on — how absence is reported. `findCommentByMarker` returns `TRANSIENT_ERROR`
 * rather than `null` when it cannot complete a scan, `appendDecisionLogEntry` reads a title
 * conflict as `ALREADY_RECORDED`, and a Jira property read can fail without claiming the property
 * is empty. A permissive fake would let a duplicate-comment bug pass here and ship.
 *
 * The idempotence cases (Req 13.6) are the heart of it: a repeat write-back must find its own
 * marker and write nothing, and an *indeterminate* scan must write nothing either. The full
 * property test over injected transient failures is task 20.2 (Property 20).
 */

import { describe, expect, it, vi } from 'vitest';

import { defaultConfiguration } from '../core/config';
import { createDeadline, type Deadline } from '../core/deadline';
import type {
  ApprovalOutcomeRecord,
  DecisionRecord,
  DriftConfiguration,
  IntentContract,
  Verdict,
} from '../core/types';
import type {
  ConfluenceClient,
  ConfluenceResult,
  DecisionLogAppend,
  DecisionLogEntry,
} from '../adapters/confluence/confluenceClient';
import { decisionEntryTitle, omit } from '../adapters/confluence/confluenceClient';
import type {
  JiraClient,
  JiraCommentDraft,
  JiraCommentRef,
  JiraFailureKind,
  JiraResult,
} from '../adapters/jira/jiraClient';
import { adfToPlainText, commentDocument, idempotencyMarker } from '../adapters/jira/jiraClient';
import type { AuditStore } from './auditStore';
import {
  DECISIONS_PROPERTY_SCHEMA,
  MAX_WRITE_BACK_ATTEMPTS,
  createWriteBackService,
  decisionsPropertyEntry,
  mergeDecisionsProperty,
  needsComment,
  retryDelaySeconds,
  type DecisionsProperty,
  type WriteBackDeps,
  type WriteBackEvent,
  type WriteBackLogger,
  type WriteBackQueue,
} from './writeBackService';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const INSTANT = '2026-03-09T12:00:00.000Z';
const WORK_ITEM = 'IDG-42';
const RECORD_ID = 'dr-0001';
const PANEL_URL = 'https://site.atlassian.net/browse/IDG-42';
const SPACE_KEY = 'ENG';

/** A frozen-clock deadline: pure, and never flaky. */
const deadlineOf = (budgetMs = 60_000): Deadline => createDeadline(0, budgetMs, () => 0);

const cfg: DriftConfiguration = defaultConfiguration();

const verdictOf = (overrides: Partial<Verdict> = {}): Verdict => ({
  id: 'v-0001',
  action: 'BLOCK',
  driftScore: 0.82,
  componentScores: {
    scope: { value: 0.9 },
    criteria: { value: 0.75 },
    blast: { value: 'EXCLUDED', reason: 'BLAST_RADIUS_UNAVAILABLE' },
  },
  matchedRules: [],
  reasonCodes: ['BLAST_RADIUS_UNAVAILABLE'],
  decidingRule: 'THRESHOLD',
  contractVersion: 3,
  contractHash: 'a'.repeat(64),
  changeSetHash: 'b'.repeat(64),
  configVersion: cfg.version,
  authorshipType: 'AGENT',
  preflight: false,
  coverageProvider: 'DETERMINISTIC',
  surface: 'PANEL',
  createdAt: INSTANT,
  ...overrides,
});

const recordOf = (overrides: Partial<DecisionRecord> = {}): DecisionRecord => ({
  id: RECORD_ID,
  kind: 'VERDICT',
  workItemKey: WORK_ITEM,
  verdict: verdictOf(),
  writeBackState: 'WRITE_BACK_PENDING',
  actor: '5b10a2844c20165700ede21g',
  createdAt: INSTANT,
  ...overrides,
});

const contractOf = (overrides: Partial<IntentContract> = {}): IntentContract => ({
  workItemKey: WORK_ITEM,
  version: 3,
  contentHash: 'a'.repeat(64),
  status: 'OK',
  intentSources: [
    { ref: PANEL_URL, category: 'WORK_ITEM', title: 'Add a per-tenant rate limit', retrievedAt: INSTANT },
  ],
  acceptanceCriteria: [{ id: 'AC-1', text: 'the limiter rejects over-quota calls', sourceRef: PANEL_URL }],
  declaredAreas: [{ kind: 'PATH_GLOB', value: 'src/gateway/**', sourceRef: PANEL_URL }],
  dependencies: [],
  goals: [],
  priorDecisionRecordIds: [],
  contextCompleteness: {
    categories: {
      WORK_ITEM: { state: 'RETRIEVED', reason: null },
      PARENT_EPIC: { state: 'EMPTY', reason: null },
      CONFLUENCE_PAGES: { state: 'EMPTY', reason: null },
      LINKED_WORK_ITEMS: { state: 'EMPTY', reason: null },
      GOALS: { state: 'EMPTY', reason: null },
      TEAM_OWNERSHIP: { state: 'EMPTY', reason: null },
      DEPENDENCIES: { state: 'EMPTY', reason: null },
    },
    partial: false,
  },
  assembledAt: INSTANT,
  ...overrides,
});

/* -------------------------------------------------------------------------- */
/* Jira fake                                                                  */
/* -------------------------------------------------------------------------- */

const failure = <T>(kind: JiraFailureKind): JiraResult<T> => ({
  ok: false,
  failure: { kind, cause: kind === 'NOT_FOUND' ? 'HTTP' : 'NETWORK', operation: 'fake', status: null, attempts: 1 },
});

/** A member the service must never reach on this path; calling it fails the test loudly. */
const forbidden = (name: string) =>
  vi.fn(() => {
    throw new Error(`WriteBackService must not call JiraClient.${name}`);
  });

interface JiraFakeOptions {
  /** Fails every property read, without claiming the property is absent. */
  readonly propertyReadFails?: JiraFailureKind;
  readonly propertyWriteFails?: JiraFailureKind;
  /** The marker scan cannot complete — the page-guard reading (Req 13.6). */
  readonly markerScanFails?: JiraFailureKind;
  /** `POST /comment` fails; the adapter never retries it, so existence is unknown. */
  readonly addCommentFails?: JiraFailureKind;
  /**
   * The comment is created but the response is lost. Models the worst case for idempotence: the
   * caller sees a failure, the comment exists, and only the next scan can tell.
   */
  readonly addCommentFailsAfterWriting?: boolean;
}

/** An in-memory Jira issue: one property document and a list of comment documents. */
const fakeJira = (options: JiraFakeOptions = {}) => {
  const state = {
    property: undefined as unknown,
    propertyWrites: 0,
    comments: [] as { readonly id: string; readonly body: string }[],
    commentPosts: 0,
    drafts: [] as JiraCommentDraft[],
  };

  const client: JiraClient = {
    getWorkItem: forbidden('getWorkItem'),
    getPermissions: forbidden('getPermissions'),
    canBrowse: forbidden('canBrowse'),
    canEdit: forbidden('canEdit'),
    isProjectAdmin: forbidden('isProjectAdmin'),
    listProjectAdmins: forbidden('listProjectAdmins'),
    getLinkedPullRequests: forbidden('getLinkedPullRequests'),

    getDecisionsProperty: async () => {
      if (options.propertyReadFails !== undefined) {
        return failure(options.propertyReadFails);
      }

      return state.property === undefined ? failure('NOT_FOUND') : { ok: true, data: state.property };
    },

    setDecisionsProperty: async (_key, value) => {
      if (options.propertyWriteFails !== undefined) {
        return failure(options.propertyWriteFails);
      }
      state.propertyWrites += 1;
      state.property = JSON.parse(JSON.stringify(value)) as unknown;

      return { ok: true, data: undefined };
    },

    findCommentByMarker: async (_key, recordId) => {
      if (options.markerScanFails !== undefined) {
        return failure(options.markerScanFails);
      }
      const marker = idempotencyMarker(recordId);
      const found = state.comments.find((comment) => comment.body.includes(marker));

      return { ok: true, data: found === undefined ? null : { id: found.id, self: null, createdAt: INSTANT } };
    },

    addComment: async (_key, draft) => {
      state.commentPosts += 1;
      const write = (): void => {
        state.drafts.push(draft);
        state.comments.push({
          id: `c-${state.comments.length + 1}`,
          body: adfToPlainText(commentDocument(draft.paragraphs, idempotencyMarker(draft.recordId))),
        });
      };

      if (options.addCommentFailsAfterWriting === true) {
        write();

        return failure<JiraCommentRef>('TRANSIENT_ERROR');
      }
      if (options.addCommentFails !== undefined) {
        return failure<JiraCommentRef>(options.addCommentFails);
      }
      write();

      return { ok: true, data: { id: `c-${state.comments.length}`, self: null, createdAt: INSTANT } };
    },
  };

  return { client, state };
};

/* -------------------------------------------------------------------------- */
/* Confluence fake                                                            */
/* -------------------------------------------------------------------------- */

interface ConfluenceFakeOptions {
  readonly productAbsent?: boolean;
  /** Every append comes back omitted with this code. */
  readonly omitCode?: Parameters<typeof omit>[0];
  /** The first create loses a title race and is read back as ALREADY_RECORDED (Req 13.6). */
  readonly titleConflict?: boolean;
}

const confluenceForbidden = (name: string) =>
  vi.fn(() => {
    throw new Error(`WriteBackService must not call ConfluenceClient.${name}`);
  });

/** Entry pages keyed by title, exactly as the real adapter's idempotency works. */
const fakeConfluence = (options: ConfluenceFakeOptions = {}) => {
  const state = { titles: new Set<string>(), appends: [] as DecisionLogEntry[], creates: 0 };

  const client: ConfluenceClient = {
    isProductAbsent: () => options.productAbsent === true,
    readPageSummary: confluenceForbidden('readPageSummary'),
    readIntentPage: confluenceForbidden('readIntentPage'),
    readIntentPages: confluenceForbidden('readIntentPages'),
    findPageByTitle: confluenceForbidden('findPageByTitle'),
    findOrCreateDecisionLogPage: confluenceForbidden('findOrCreateDecisionLogPage'),

    appendDecisionLogEntry: async (entry): Promise<ConfluenceResult<DecisionLogAppend>> => {
      state.appends.push(entry);
      if (options.omitCode !== undefined) {
        return omit(options.omitCode);
      }

      const title = decisionEntryTitle(entry.recordId);
      const logPage = { id: 'log-1', title: entry.logPageTitle, spaceKey: entry.spaceKey, version: 1 };

      if (state.titles.has(title)) {
        return { omitted: false, data: { logPage, entryPageId: 'entry-1', outcome: 'ALREADY_RECORDED' } };
      }
      state.titles.add(title);
      if (options.titleConflict === true) {
        // The racing replica created it first; the adapter re-reads and reports the existing entry.
        return { omitted: false, data: { logPage, entryPageId: 'entry-0', outcome: 'ALREADY_RECORDED' } };
      }
      state.creates += 1;

      return { omitted: false, data: { logPage, entryPageId: `entry-${state.creates}`, outcome: 'CREATED' } };
    },
  };

  return { client, state };
};

/* -------------------------------------------------------------------------- */
/* Audit store fake                                                           */
/* -------------------------------------------------------------------------- */

const auditForbidden = (name: string) =>
  vi.fn(() => {
    throw new Error(`WriteBackService must not call AuditStore.${name}`);
  });

/**
 * The write-back half of the AuditStore, over a frozen copy of each record.
 *
 * `markWriteBack` writes to a side table, never to the record — which is what lets the test below
 * compare the recorded Verdict byte for byte before and after a transition (Req 13.5, 18.3).
 */
const fakeAudit = (records: readonly DecisionRecord[] = []) => {
  const stored = new Map<string, DecisionRecord>(
    records.map((record) => [record.id, Object.freeze(structuredClone(record))]),
  );
  const state = { writeBackState: new Map<string, string>(), transitions: [] as string[] };

  const store: AuditStore = {
    recordVerdict: auditForbidden('recordVerdict'),
    recordApprovalOutcome: auditForbidden('recordApprovalOutcome'),
    recordAgentMutationRejected: auditForbidden('recordAgentMutationRejected'),
    recordConfigChange: auditForbidden('recordConfigChange'),
    get: auditForbidden('get'),
    query: auditForbidden('query'),
    metrics: auditForbidden('metrics'),
    replay: auditForbidden('replay'),
    verdictCount: auditForbidden('verdictCount'),
    calibrationMode: auditForbidden('calibrationMode'),

    pendingWriteBack: async () =>
      [...stored.values()].filter(
        (record) => (state.writeBackState.get(record.id) ?? record.writeBackState) !== 'DONE',
      ),

    markWriteBack: async (id, nextState) => {
      state.writeBackState.set(id, nextState);
      state.transitions.push(`${id}:${nextState}`);
    },
  };

  return { store, state, stored };
};

/* -------------------------------------------------------------------------- */
/* Queue fake                                                                 */
/* -------------------------------------------------------------------------- */

const fakeQueue = (failing = false) => {
  const pushes: { body: WriteBackEvent; delayInSeconds?: number }[] = [];
  const queue: WriteBackQueue = {
    push: async (event) => {
      if (failing) {
        throw new Error('queue unavailable');
      }
      pushes.push(event);

      return { jobId: 'job-1' };
    },
  };

  return { queue, pushes };
};

const silentLogger = (): WriteBackLogger & { readonly warnings: string[] } => {
  const warnings: string[] = [];

  return { warnings, warn: (event) => warnings.push(event), note: () => undefined };
};

/**
 * The service under test, wired to fakes and a frozen clock.
 *
 * `queue` is a required dependency — the service holds no `@forge/events` default any more — so a
 * recording fake is supplied here for the cases that never enqueue anything. A case that cares
 * about what was pushed passes its own and reads `pushes` off it.
 */
const serviceWith = (overrides: Partial<WriteBackDeps> & Pick<WriteBackDeps, 'audit' | 'jira'>) =>
  createWriteBackService({
    now: () => INSTANT,
    clock: () => 0,
    logger: silentLogger(),
    queue: fakeQueue().queue,
    ...overrides,
  });

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

describe('needsComment (Req 13.2)', () => {
  it('comments on ASK and BLOCK verdicts and on approval outcomes, and stays silent on ALLOW', () => {
    expect(needsComment(recordOf({ verdict: verdictOf({ action: 'BLOCK' }) }))).toBe(true);
    expect(needsComment(recordOf({ verdict: verdictOf({ action: 'ASK' }) }))).toBe(true);
    expect(needsComment(recordOf({ verdict: verdictOf({ action: 'ALLOW' }) }))).toBe(false);
    expect(
      needsComment(recordOf({ kind: 'APPROVAL_OUTCOME', verdict: undefined, approval: approvalOf() })),
    ).toBe(true);
    expect(needsComment(recordOf({ kind: 'CONFIG_CHANGE', verdict: undefined }))).toBe(false);
  });
});

describe('mergeDecisionsProperty (Req 13.1, 13.6, 18.3)', () => {
  const entry = decisionsPropertyEntry(recordOf());

  it('writes a fresh document when the property has never been written', () => {
    const merge = mergeDecisionsProperty(null, entry);

    expect(merge.changed).toBe(true);
    expect(merge.alreadyPresent).toBe(false);
    expect(merge.document).toEqual({ schema: DECISIONS_PROPERTY_SCHEMA, entries: [entry] });
  });

  it('keeps earlier entries and appends the new one', () => {
    const earlier = decisionsPropertyEntry(
      recordOf({ id: 'dr-0000', createdAt: '2026-03-08T12:00:00.000Z' }),
    );
    const stored: DecisionsProperty = { schema: DECISIONS_PROPERTY_SCHEMA, entries: [earlier] };

    const merge = mergeDecisionsProperty(stored, entry);

    expect(merge.changed).toBe(true);
    expect(merge.document.entries.map((item) => item.recordId)).toEqual(['dr-0000', RECORD_ID]);
  });

  it('never rewrites an entry already stored under the same record id', () => {
    // A divergent entry for a record that is already summarized. The audit trail is append-only,
    // so the stored value wins and no write is issued (Req 18.3).
    const divergent = { ...entry, action: 'ALLOW' as const, driftScore: 0 };
    const stored: DecisionsProperty = { schema: DECISIONS_PROPERTY_SCHEMA, entries: [entry] };

    const merge = mergeDecisionsProperty(stored, divergent);

    expect(merge.changed).toBe(false);
    expect(merge.alreadyPresent).toBe(true);
    expect(merge.document.entries).toEqual([entry]);
  });

  it('is order-independent: two replicas merging the same record produce the same bytes', () => {
    const other = decisionsPropertyEntry(recordOf({ id: 'dr-0002', createdAt: '2026-03-10T12:00:00.000Z' }));

    const left = mergeDecisionsProperty({ schema: 1, entries: [entry] }, other).document;
    const right = mergeDecisionsProperty({ schema: 1, entries: [other] }, entry).document;

    expect(JSON.stringify(left)).toBe(JSON.stringify(right));
  });
});

describe('retryDelaySeconds (Req 13.5)', () => {
  it('backs off exponentially and stays inside the queue delay cap', () => {
    expect([1, 2, 3, 4].map(retryDelaySeconds)).toEqual([30, 60, 120, 240]);
    expect(retryDelaySeconds(40)).toBe(900);
  });
});

const approvalOf = (overrides: Partial<ApprovalOutcomeRecord> = {}): ApprovalOutcomeRecord => ({
  approver: '5b10a2844c20165700ede99z',
  outcome: 'APPROVED',
  at: INSTANT,
  ...overrides,
});

/* -------------------------------------------------------------------------- */
/* flush                                                                      */
/* -------------------------------------------------------------------------- */

describe('createWriteBackService.flush', () => {
  const wire = (
    jiraOptions: JiraFakeOptions = {},
    confluenceOptions: ConfluenceFakeOptions = {},
    records: readonly DecisionRecord[] = [recordOf()],
  ) => {
    const jira = fakeJira(jiraOptions);
    const confluence = fakeConfluence(confluenceOptions);
    const audit = fakeAudit(records);
    const queue = fakeQueue();
    const logger = silentLogger();

    const service = createWriteBackService({
      audit: audit.store,
      jira: jira.client,
      confluence: confluence.client,
      queue: queue.queue,
      now: () => INSTANT,
      clock: () => 0,
      logger,
      decisionLogFor: () => ({ spaceKey: SPACE_KEY }),
      panelUrlFor: () => PANEL_URL,
      contextFor: () => ({ contract: contractOf(), cfg }),
    });

    return { service, jira, confluence, audit, queue, logger };
  };

  it('writes the property, the comment, and the Decision_Log entry on the first pass', async () => {
    const { service, jira, confluence, audit } = wire();

    const state = await service.flush(recordOf(), { deadline: deadlineOf() });

    expect(state).toBe('DONE');

    // Req 13.1: the Decision_Record summary is in the issue property.
    expect(jira.state.propertyWrites).toBe(1);
    expect(jira.state.property).toMatchObject({
      schema: DECISIONS_PROPERTY_SCHEMA,
      entries: [{ recordId: RECORD_ID, action: 'BLOCK', driftScore: 0.82, decidingRule: 'THRESHOLD' }],
    });

    // Req 13.2: one comment, carrying the verdict, the score, the components, and the panel link.
    expect(jira.state.comments).toHaveLength(1);
    const body = jira.state.comments[0]?.body ?? '';
    expect(body).toContain('BLOCK');
    expect(body).toContain('0.82');
    expect(body).toContain('Scope mismatch');
    expect(body).toContain(PANEL_URL);
    expect(body).toContain(idempotencyMarker(RECORD_ID));

    // Req 13.3, 13.4: one Decision_Log entry, in the configured space.
    expect(confluence.state.creates).toBe(1);
    expect(confluence.state.appends[0]).toMatchObject({
      recordId: RECORD_ID,
      spaceKey: SPACE_KEY,
      logPageTitle: 'Intent Drift Guard Decision Log - IDG',
      action: 'BLOCK',
    });

    expect(audit.state.transitions).toEqual([`${RECORD_ID}:DONE`]);
  });

  it('finds its own comment on a repeat write-back and duplicates nothing (Req 13.6)', async () => {
    const { service, jira, confluence, audit, queue } = wire();
    const record = recordOf();

    const first = await service.flush(record, { deadline: deadlineOf() });
    // The second pass runs against a record that is still pending — the state write failed, the
    // consumer redelivered, another replica picked it up. Every artefact must already be there.
    const second = await service.flush(record, { deadline: deadlineOf() });
    const third = await service.flush(record, { deadline: deadlineOf() });

    expect([first, second, third]).toEqual(['DONE', 'DONE', 'DONE']);
    expect(jira.state.commentPosts).toBe(1);
    expect(jira.state.comments).toHaveLength(1);
    // The property was written once; the later merges found the entry and issued no write.
    expect(jira.state.propertyWrites).toBe(1);
    expect(confluence.state.creates).toBe(1);
    expect(confluence.state.appends).toHaveLength(3);
    expect(audit.state.transitions).toEqual([
      `${RECORD_ID}:DONE`,
      `${RECORD_ID}:DONE`,
      `${RECORD_ID}:DONE`,
    ]);
    expect(queue.pushes).toEqual([]);
  });

  it('does nothing at all for a record already marked DONE', async () => {
    const { service, jira, confluence, audit } = wire();

    const state = await service.flush(recordOf({ writeBackState: 'DONE' }), { deadline: deadlineOf() });

    expect(state).toBe('DONE');
    expect(jira.state.propertyWrites).toBe(0);
    expect(jira.state.commentPosts).toBe(0);
    expect(confluence.state.appends).toEqual([]);
    expect(audit.state.transitions).toEqual([]);
  });

  it('defers the comment when the marker scan cannot complete, rather than duplicating it', async () => {
    const { service, jira, audit, queue, logger } = wire({ markerScanFails: 'TRANSIENT_ERROR' });

    const state = await service.flush(recordOf(), { deadline: deadlineOf() });

    expect(state).toBe('WRITE_BACK_PENDING');
    // The scan was indeterminate, so nothing was posted. This is the duplicate-comment bug the
    // adapter's TRANSIENT_ERROR exists to prevent.
    expect(jira.state.commentPosts).toBe(0);
    expect(logger.warnings).toContain('writeback.commentScanDeferred');
    expect(audit.state.transitions).toEqual([`${RECORD_ID}:WRITE_BACK_PENDING`]);
    expect(queue.pushes).toEqual([
      { body: { recordId: RECORD_ID, workItemKey: WORK_ITEM, attempt: 2 }, delayInSeconds: 30 },
    ]);
  });

  it('recovers a lost comment response on the next attempt without posting twice', async () => {
    // The comment was created, the response never arrived. The adapter does not retry a POST, so
    // only the next attempt's marker scan can tell the difference — and it does.
    const jira = fakeJira({ addCommentFailsAfterWriting: true });
    const confluence = fakeConfluence();
    const audit = fakeAudit([recordOf()]);
    const queue = fakeQueue();
    const service = serviceWith({
      audit: audit.store,
      jira: jira.client,
      confluence: confluence.client,
      queue: queue.queue,
      decisionLogFor: () => ({ spaceKey: SPACE_KEY }),
      contextFor: () => ({ contract: contractOf(), cfg }),
    });

    const first = await service.flush(recordOf(), { deadline: deadlineOf() });
    const second = await service.flush(recordOf(), { attempt: 2, deadline: deadlineOf() });

    expect(first).toBe('WRITE_BACK_PENDING');
    expect(second).toBe('DONE');
    expect(jira.state.commentPosts).toBe(1);
    expect(jira.state.comments).toHaveLength(1);
  });

  it('defers the property write when the property could not be read, rather than clobbering it', async () => {
    // A read failure is not an empty property. Writing our single entry over a document we could
    // not read would erase every earlier record's summary.
    const earlier = decisionsPropertyEntry(recordOf({ id: 'dr-0000' }));
    const jira = fakeJira({ propertyReadFails: 'TRANSIENT_ERROR' });
    jira.state.property = { schema: DECISIONS_PROPERTY_SCHEMA, entries: [earlier] };
    const audit = fakeAudit([recordOf()]);
    const service = serviceWith({
      audit: audit.store,
      jira: jira.client,
      contextFor: () => ({ contract: contractOf(), cfg }),
    });

    const state = await service.flush(recordOf(), { deadline: deadlineOf() });

    expect(state).toBe('WRITE_BACK_PENDING');
    expect(jira.state.propertyWrites).toBe(0);
    expect(jira.state.property).toEqual({ schema: DECISIONS_PROPERTY_SCHEMA, entries: [earlier] });
  });

  it('stops re-enqueueing past the attempt cap but keeps the record pending (Req 13.5)', async () => {
    const { service, queue, logger } = wire({ markerScanFails: 'TRANSIENT_ERROR' });

    const state = await service.flush(recordOf(), {
      attempt: MAX_WRITE_BACK_ATTEMPTS,
      deadline: deadlineOf(),
    });

    expect(state).toBe('WRITE_BACK_PENDING');
    expect(queue.pushes).toEqual([]);
    expect(logger.warnings).toContain('writeback.attemptsExhausted');
  });

  it('writes no comment for an ALLOW verdict but still records the property and the log entry', async () => {
    const { service, jira, confluence } = wire();

    const state = await service.flush(recordOf({ verdict: verdictOf({ action: 'ALLOW', driftScore: 0.1 }) }), {
      deadline: deadlineOf(),
    });

    expect(state).toBe('DONE');
    expect(jira.state.commentPosts).toBe(0);
    expect(jira.state.propertyWrites).toBe(1);
    expect(confluence.state.creates).toBe(1);
  });

  it('comments on an approval outcome from the recorded outcome and the decided verdict', async () => {
    const { service, jira } = wire();
    const record = recordOf({
      id: 'dr-0009',
      kind: 'APPROVAL_OUTCOME',
      verdict: undefined,
      approval: approvalOf(),
    });

    const state = await service.flush(record, {
      context: { verdict: verdictOf(), decisionLog: { spaceKey: SPACE_KEY }, panelUrl: PANEL_URL },
      deadline: deadlineOf(),
    });

    expect(state).toBe('DONE');
    const body = jira.state.comments[0]?.body ?? '';
    expect(body).toContain('override APPROVED');
    expect(body).toContain('Original verdict: BLOCK');
    expect(body).toContain(idempotencyMarker('dr-0009'));
  });

  it('defers a verdict comment when the recorded configuration version is unresolvable', async () => {
    // The template names thresholds and weights. Stating another version's numbers in a system of
    // record would be a factual error, so the comment waits for a resolvable configuration.
    const { service, jira, logger } = wire();

    const state = await service.flush(recordOf(), { context: {}, deadline: deadlineOf() });

    expect(state).toBe('WRITE_BACK_PENDING');
    expect(jira.state.commentPosts).toBe(0);
    // The property does not depend on the configuration, so it was still written (Req 13.1).
    expect(jira.state.propertyWrites).toBe(1);
    expect(logger.warnings).toContain('writeback.commentContextMissing');
  });

  it('completes with nothing written when the record references no Work_Item', async () => {
    const { service, jira, confluence, audit } = wire();

    const state = await service.flush(recordOf({ workItemKey: undefined }), { deadline: deadlineOf() });

    expect(state).toBe('DONE');
    expect(jira.state.propertyWrites).toBe(0);
    expect(confluence.state.appends).toEqual([]);
    expect(audit.state.transitions).toEqual([`${RECORD_ID}:DONE`]);
  });
});

/* -------------------------------------------------------------------------- */
/* Confluence degradation (Req 13.3, 13.4)                                    */
/* -------------------------------------------------------------------------- */

describe('createWriteBackService.flush Decision_Log degradation', () => {
  const wireConfluence = (
    confluenceOptions: ConfluenceFakeOptions | null,
    decisionLog: { spaceKey: string } | null = { spaceKey: SPACE_KEY },
  ) => {
    const jira = fakeJira();
    const confluence = confluenceOptions === null ? null : fakeConfluence(confluenceOptions);
    const audit = fakeAudit([recordOf()]);
    const service = serviceWith({
      audit: audit.store,
      jira: jira.client,
      confluence: confluence?.client ?? null,
      decisionLogFor: () => decisionLog,
      panelUrlFor: () => PANEL_URL,
      contextFor: () => ({ contract: contractOf(), cfg }),
    });

    return { service, jira, confluence, audit };
  };

  it('degrades silently when Confluence is absent from the site', async () => {
    const { service, jira, confluence, audit } = wireConfluence({ productAbsent: true });

    const state = await service.flush(recordOf(), { deadline: deadlineOf() });

    // Confluence is optional on the site, so the Jira write-back still completes.
    expect(state).toBe('DONE');
    expect(confluence?.state.appends).toEqual([]);
    expect(jira.state.commentPosts).toBe(1);
    expect(audit.state.transitions).toEqual([`${RECORD_ID}:DONE`]);
  });

  it('degrades silently when no Decision_Log space is configured', async () => {
    const { service, confluence } = wireConfluence({}, null);

    expect(await service.flush(recordOf(), { deadline: deadlineOf() })).toBe('DONE');
    expect(confluence?.state.appends).toEqual([]);
  });

  it('degrades silently when no Confluence client is wired at all', async () => {
    const { service } = wireConfluence(null);

    expect(await service.flush(recordOf(), { deadline: deadlineOf() })).toBe('DONE');
  });

  it('reads a title conflict as already-recorded rather than a failure (Req 13.6)', async () => {
    // Two replicas appending the same record: the loser sees a title conflict and the adapter
    // reports the existing entry. Exactly one entry exists, so this is success, not a retry.
    const { service, confluence } = wireConfluence({ titleConflict: true });

    const state = await service.flush(recordOf(), { deadline: deadlineOf() });

    expect(state).toBe('DONE');
    expect(confluence?.state.creates).toBe(0);
    expect(confluence?.state.appends).toHaveLength(1);
  });

  it('degrades silently on a capability or permission omission', async () => {
    for (const code of ['PRODUCT_ABSENT', 'MISSING_SCOPE', 'FORBIDDEN', 'NOT_FOUND'] as const) {
      const { service } = wireConfluence({ omitCode: code });

      expect(await service.flush(recordOf(), { deadline: deadlineOf() })).toBe('DONE');
    }
  });

  it('keeps the record pending on a transient Confluence fault', async () => {
    for (const code of ['RATE_LIMITED', 'SERVER_ERROR', 'DEADLINE_EXCEEDED'] as const) {
      const { service } = wireConfluence({ omitCode: code });

      expect(await service.flush(recordOf(), { deadline: deadlineOf() })).toBe('WRITE_BACK_PENDING');
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Append-only audit (Req 13.5, 18.3)                                         */
/* -------------------------------------------------------------------------- */

describe('createWriteBackService write-back state transitions', () => {
  it('leaves the recorded Verdict byte-identical across every transition', async () => {
    const record = recordOf();
    const before = JSON.stringify(record);
    const storedBefore = JSON.stringify(recordOf());

    // One deferral, then one success: both transitions, over the same record.
    const jira = fakeJira({ markerScanFails: 'TRANSIENT_ERROR' });
    const healthy = fakeJira();
    const audit = fakeAudit([recordOf()]);
    const queue = fakeQueue();
    const deps = {
      audit: audit.store,
      queue: queue.queue,
      contextFor: () => ({ contract: contractOf(), cfg }),
    };

    const pending = await serviceWith({ ...deps, jira: jira.client }).flush(record, {
      deadline: deadlineOf(),
    });
    const done = await serviceWith({ ...deps, jira: healthy.client }).flush(record, {
      attempt: 2,
      deadline: deadlineOf(),
    });

    expect([pending, done]).toEqual(['WRITE_BACK_PENDING', 'DONE']);
    expect(audit.state.transitions).toEqual([
      `${RECORD_ID}:WRITE_BACK_PENDING`,
      `${RECORD_ID}:DONE`,
    ]);

    // Both transitions went to the side table. The record the caller handed in is untouched, and
    // so is the one in storage: the recorded Verdict is byte-identical (Req 13.5, 18.3).
    expect(JSON.stringify(record)).toBe(before);
    expect(JSON.stringify(audit.stored.get(RECORD_ID))).toBe(storedBefore);
    expect(audit.state.writeBackState.get(RECORD_ID)).toBe('DONE');
  });
});

/* -------------------------------------------------------------------------- */
/* Secrets (Req 22.5)                                                         */
/* -------------------------------------------------------------------------- */

describe('createWriteBackService redaction', () => {
  it('writes no secret into Jira or Confluence', async () => {
    const secret = 'AKIAIOSFODNN7EXAMPLE';
    const connection = 'postgres://admin:sup3rs3cret@db.internal:5432/app';

    const jira = fakeJira();
    const confluence = fakeConfluence();
    const audit = fakeAudit([recordOf()]);
    const service = serviceWith({
      audit: audit.store,
      jira: jira.client,
      confluence: confluence.client,
      decisionLogFor: () => ({ spaceKey: SPACE_KEY }),
      contextFor: () => ({
        // A criterion and a source title that carry credentials; the scoring pipeline would have
        // redacted them earlier, and this seam must not depend on that.
        contract: contractOf({
          acceptanceCriteria: [
            { id: 'AC-1', text: `rotate the key ${secret}`, sourceRef: PANEL_URL },
          ],
          intentSources: [
            { ref: PANEL_URL, category: 'WORK_ITEM', title: `migrate ${connection}`, retrievedAt: INSTANT },
          ],
        }),
        cfg,
        panelUrl: PANEL_URL,
      }),
    });

    await service.flush(recordOf(), { deadline: deadlineOf() });

    const written = JSON.stringify({
      property: jira.state.property,
      drafts: jira.state.drafts,
      comments: jira.state.comments,
      appends: confluence.state.appends,
    });

    expect(jira.state.comments).toHaveLength(1);
    expect(written).not.toContain(secret);
    expect(written).not.toContain('sup3rs3cret');
    expect(written).toContain('[REDACTED:');
  });
});

/* -------------------------------------------------------------------------- */
/* enqueue and consume (Req 22.6)                                             */
/* -------------------------------------------------------------------------- */

describe('createWriteBackService.enqueue', () => {
  it('pushes one event and returns, without touching Jira or Confluence', async () => {
    const jira = fakeJira();
    const audit = fakeAudit();
    const queue = fakeQueue();
    const service = serviceWith({ audit: audit.store, jira: jira.client, queue: queue.queue });

    await service.enqueue(recordOf());

    expect(queue.pushes).toEqual([{ body: { recordId: RECORD_ID, workItemKey: WORK_ITEM, attempt: 1 } }]);
    expect(jira.state.propertyWrites).toBe(0);
    expect(audit.state.transitions).toEqual([]);
  });

  it('never throws when the queue is unavailable: a verdict is already decided', async () => {
    const jira = fakeJira();
    const audit = fakeAudit();
    const logger = silentLogger();
    const service = createWriteBackService({
      audit: audit.store,
      jira: jira.client,
      queue: fakeQueue(true).queue,
      now: () => INSTANT,
      clock: () => 0,
      logger,
    });

    await expect(service.enqueue(recordOf())).resolves.toBeUndefined();
    expect(logger.warnings).toContain('writeback.enqueueFailed');
  });

  it('skips records with nothing to write back', async () => {
    const queue = fakeQueue();
    const jira = fakeJira();
    const audit = fakeAudit();
    const service = serviceWith({ audit: audit.store, jira: jira.client, queue: queue.queue });

    await service.enqueue(recordOf({ writeBackState: 'DONE' }));
    await service.enqueue(recordOf({ kind: 'CONFIG_CHANGE', verdict: undefined }));

    expect(queue.pushes).toEqual([]);
  });
});

describe('createWriteBackService.consume', () => {
  it('flushes the pending record named by the event', async () => {
    const jira = fakeJira();
    const audit = fakeAudit([recordOf()]);
    const service = serviceWith({
      audit: audit.store,
      jira: jira.client,
      contextFor: () => ({ contract: contractOf(), cfg }),
      panelUrlFor: () => PANEL_URL,
    });

    const state = await service.consume({ recordId: RECORD_ID, attempt: 1 });

    expect(state).toBe('DONE');
    expect(jira.state.commentPosts).toBe(1);
  });

  it('writes nothing for a duplicate delivery of a settled record (Req 13.6)', async () => {
    const jira = fakeJira();
    const audit = fakeAudit([recordOf({ writeBackState: 'DONE' })]);
    const service = serviceWith({ audit: audit.store, jira: jira.client });

    const state = await service.consume({ recordId: RECORD_ID, attempt: 2 });

    expect(state).toBe('DONE');
    expect(jira.state.commentPosts).toBe(0);
    expect(jira.state.propertyWrites).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Layering (Req 8.7, 22.6)                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The guard for the thing this module used to get wrong.
 *
 * `createWriteBackService` built its own `@forge/events` `Queue` when no queue was injected, which
 * put a platform value import in the services layer and left a code path that only ran in
 * production. The binding now lives in `src/adapters/events/writeBackQueue.ts` and the dependency
 * is required, so the whole layer is import-clean — and that is a claim worth asserting rather
 * than remembering, because the next lazy default would be just as easy to add.
 *
 * `src/core` has its own, stronger guard (the ESLint purity rule, checked in `test/scaffold.test.ts`).
 * This is the same idea one layer out, where the rule is a convention rather than a lint error.
 */
describe('services layer imports no platform package (Req 8.7)', () => {
  it('has no @forge/* import in any src/services module', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');

    // Vitest runs from the repository root, which is also where `tsconfig.json`'s paths are
    // anchored. The sanity check below is what catches a wrong directory.
    const directory = join(process.cwd(), 'src', 'services');
    const modules = readdirSync(directory).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
    );

    // Sanity: the glob found something, so an empty result cannot pass this vacuously.
    expect(modules).toContain('writeBackService.ts');

    const offenders = modules.filter((name) =>
      /from\s+['"]@forge\//.test(readFileSync(join(directory, name), 'utf8')),
    );

    expect(offenders).toEqual([]);
  });
});
