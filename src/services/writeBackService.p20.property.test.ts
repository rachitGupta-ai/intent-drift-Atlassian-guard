/**
 * Property 20: Write-back idempotence (Req 13.6).
 *
 * Design statement: *for any* Decision_Record written back any number of times, exactly one Jira
 * comment and one Decision_Log entry exist for that record.
 *
 * The service is driven against in-memory Jira and Confluence fakes whose state *persists across
 * attempts* — which is the whole point; a fake rebuilt per call could never show a duplicate — and
 * whose operations fail on a generated schedule. Three failure shapes are generated for every
 * write, because they are the three a retry has to survive:
 *
 * - `FAIL`: the call reports a transient failure and nothing was written;
 * - `AFTER_WRITE`: the artefact **was** written but the response was lost, so the caller sees a
 *   failure for something that exists — the case that turns a naive retry into a duplicate;
 * - `THROW`: the client throws instead of returning.
 *
 * Reads (the property read and the comment marker scan) fail with a transient error too: an
 * indeterminate scan must defer the write, never be read as "absent".
 *
 * The record is then written back repeatedly — through `flush` with a stale, still-pending copy
 * (a redelivered or concurrently handled event) and through the queue consumer's `consume` —
 * with the audit store and the queue failing as well. Two invariants are asserted:
 *
 * - *safety*, after **every** step: no artefact exists more than once, whatever has failed so far;
 * - *completeness*, after a final clean pass: exactly one comment (for the kinds that earn one),
 *   one Decision_Log entry, and one property summary exist for each record, and writing back again
 *   changes nothing at all.
 *
 * Two records share the one fake issue and one fake Decision_Log, so a retry of one cannot
 * disturb, duplicate, or overwrite the other's artefacts.
 *
 * The expected counts are stated here from the requirement, not read from the service: one comment
 * exactly when the record is an approval outcome or an ASK/BLOCK verdict (Req 13.2), and one log
 * entry always (Req 13.3).
 */

import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { defaultConfiguration } from '../core/config';
import { createDeadline, type Deadline } from '../core/deadline';
import type { DecisionRecord, DriftConfiguration, IntentContract, Verdict } from '../core/types';
import type {
  ConfluenceClient,
  ConfluenceResult,
  DecisionLogAppend,
} from '../adapters/confluence/confluenceClient';
import { decisionEntryTitle, omit } from '../adapters/confluence/confluenceClient';
import type {
  JiraClient,
  JiraCommentRef,
  JiraFailureKind,
  JiraResult,
} from '../adapters/jira/jiraClient';
import { adfToPlainText, commentDocument, idempotencyMarker } from '../adapters/jira/jiraClient';
import type { AuditStore } from './auditStore';
import {
  createWriteBackService,
  type DecisionsProperty,
  type WriteBackContext,
  type WriteBackEvent,
  type WriteBackQueue,
} from './writeBackService';
import { decisionRecordArb, verdictArb } from '../../test/arbitraries';

/** Every property in this file runs the plan's minimum of 100 cases. */
const RUNS = { numRuns: 100 } as const;

const INSTANT = '2026-03-09T12:00:00.000Z';
const PANEL_URL = 'https://site.atlassian.net/browse/IDG-42';
const SPACE_KEY = 'ENG';
const FALLBACK_WORK_ITEM = 'IDG-42';

const cfg: DriftConfiguration = defaultConfiguration();

/** A frozen-clock deadline: pure, and never flaky. */
const deadlineOf = (): Deadline => createDeadline(0, 60_000, () => 0);

/* -------------------------------------------------------------------------- */
/* Fault schedules                                                            */
/* -------------------------------------------------------------------------- */

type Fault = 'OK' | 'FAIL' | 'AFTER_WRITE' | 'THROW';

type Operation =
  | 'propertyRead'
  | 'propertyWrite'
  | 'markerScan'
  | 'addComment'
  | 'appendLog'
  | 'markWriteBack'
  | 'queuePush';

type Schedule = Readonly<Record<Operation, readonly Fault[]>>;

const faultArb = (): fc.Arbitrary<Fault> => fc.constantFrom<Fault>('OK', 'FAIL', 'AFTER_WRITE', 'THROW');

const scheduleArb = (): fc.Arbitrary<Schedule> =>
  fc.record({
    propertyRead: fc.array(faultArb(), { maxLength: 4 }),
    propertyWrite: fc.array(faultArb(), { maxLength: 4 }),
    markerScan: fc.array(faultArb(), { maxLength: 4 }),
    addComment: fc.array(faultArb(), { maxLength: 4 }),
    appendLog: fc.array(faultArb(), { maxLength: 4 }),
    markWriteBack: fc.array(faultArb(), { maxLength: 3 }),
    queuePush: fc.array(faultArb(), { maxLength: 3 }),
  });

/**
 * Hands out the next scheduled fault for an operation. Past the end of a schedule — or once the
 * harness switches faults off for the final clean pass — every call succeeds.
 */
const faultInjector = (schedule: Schedule) => {
  const cursor = new Map<Operation, number>();
  const control = { enabled: true };

  const next = (operation: Operation): Fault => {
    if (!control.enabled) {
      return 'OK';
    }
    const index = cursor.get(operation) ?? 0;
    cursor.set(operation, index + 1);

    return schedule[operation][index] ?? 'OK';
  };

  return { next, control };
};

/* -------------------------------------------------------------------------- */
/* Fakes with durable state                                                   */
/* -------------------------------------------------------------------------- */

const failure = <T>(kind: JiraFailureKind): JiraResult<T> => ({
  ok: false,
  failure: { kind, cause: kind === 'NOT_FOUND' ? 'HTTP' : 'NETWORK', operation: 'fake', status: null, attempts: 1 },
});

const forbidden = (name: string) =>
  vi.fn(() => {
    throw new Error(`WriteBackService must not call JiraClient.${name}`);
  });

const confluenceForbidden = (name: string) =>
  vi.fn(() => {
    throw new Error(`WriteBackService must not call ConfluenceClient.${name}`);
  });

const auditForbidden = (name: string) =>
  vi.fn(() => {
    throw new Error(`WriteBackService must not call AuditStore.${name}`);
  });

/** One Jira issue (a property document and a comment list) and one Decision_Log, plus the audit side table. */
const harness = (schedule: Schedule, records: readonly DecisionRecord[]) => {
  const injector = faultInjector(schedule);
  const { next } = injector;

  const jiraState = {
    property: undefined as unknown,
    comments: [] as { readonly id: string; readonly body: string }[],
  };
  const logState = { titles: new Set<string>(), created: 0 };
  const writeBackState = new Map<string, string>();
  const pushes: WriteBackEvent[] = [];

  const jira: JiraClient = {
    getWorkItem: forbidden('getWorkItem'),
    getPermissions: forbidden('getPermissions'),
    canBrowse: forbidden('canBrowse'),
    canEdit: forbidden('canEdit'),
    isProjectAdmin: forbidden('isProjectAdmin'),
    listProjectAdmins: forbidden('listProjectAdmins'),
    getLinkedPullRequests: forbidden('getLinkedPullRequests'),

    getDecisionsProperty: async () => {
      const fault = next('propertyRead');
      if (fault === 'THROW') {
        throw new Error('network');
      }
      if (fault !== 'OK') {
        return failure('TRANSIENT_ERROR');
      }

      return jiraState.property === undefined
        ? failure('NOT_FOUND')
        : { ok: true, data: JSON.parse(JSON.stringify(jiraState.property)) as unknown };
    },

    setDecisionsProperty: async (_key, value) => {
      const fault = next('propertyWrite');
      if (fault === 'THROW') {
        throw new Error('network');
      }
      if (fault === 'FAIL') {
        return failure('TRANSIENT_ERROR');
      }
      jiraState.property = JSON.parse(JSON.stringify(value)) as unknown;

      // The write landed; only the response is lost.
      return fault === 'AFTER_WRITE' ? failure('TRANSIENT_ERROR') : { ok: true, data: undefined };
    },

    findCommentByMarker: async (_key, recordId) => {
      const fault = next('markerScan');
      if (fault === 'THROW') {
        throw new Error('network');
      }
      if (fault !== 'OK') {
        // The page-guard reading: the scan could not finish, so absence is unknown.
        return failure('TRANSIENT_ERROR');
      }
      const marker = idempotencyMarker(recordId);
      const found = jiraState.comments.find((comment) => comment.body.includes(marker));

      return { ok: true, data: found === undefined ? null : { id: found.id, self: null, createdAt: INSTANT } };
    },

    addComment: async (_key, draft) => {
      const fault = next('addComment');
      if (fault === 'THROW') {
        throw new Error('network');
      }
      if (fault === 'FAIL') {
        return failure<JiraCommentRef>('TRANSIENT_ERROR');
      }
      jiraState.comments.push({
        id: `c-${jiraState.comments.length + 1}`,
        body: adfToPlainText(commentDocument(draft.paragraphs, idempotencyMarker(draft.recordId))),
      });

      return fault === 'AFTER_WRITE'
        ? failure<JiraCommentRef>('TRANSIENT_ERROR')
        : { ok: true, data: { id: `c-${jiraState.comments.length}`, self: null, createdAt: INSTANT } };
    },
  };

  const confluence: ConfluenceClient = {
    isProductAbsent: () => false,
    readPageSummary: confluenceForbidden('readPageSummary'),
    readIntentPage: confluenceForbidden('readIntentPage'),
    readIntentPages: confluenceForbidden('readIntentPages'),
    findPageByTitle: confluenceForbidden('findPageByTitle'),
    findOrCreateDecisionLogPage: confluenceForbidden('findOrCreateDecisionLogPage'),

    // Entry pages are keyed by title, exactly as the real adapter's idempotency works: a second
    // append for a title that exists reads back as ALREADY_RECORDED.
    appendDecisionLogEntry: async (entry): Promise<ConfluenceResult<DecisionLogAppend>> => {
      const fault = next('appendLog');
      if (fault === 'THROW') {
        throw new Error('network');
      }
      if (fault === 'FAIL') {
        return omit('SERVER_ERROR', 503);
      }

      const title = decisionEntryTitle(entry.recordId);
      const logPage = { id: 'log-1', title: entry.logPageTitle, spaceKey: entry.spaceKey, version: 1 };
      let outcome: DecisionLogAppend['outcome'] = 'ALREADY_RECORDED';
      if (!logState.titles.has(title)) {
        logState.titles.add(title);
        logState.created += 1;
        outcome = 'CREATED';
      }

      return fault === 'AFTER_WRITE'
        ? omit('NETWORK_ERROR')
        : { omitted: false, data: { logPage, entryPageId: `entry-${logState.created}`, outcome } };
    },
  };

  const audit: AuditStore = {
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
      records.filter((record) => (writeBackState.get(record.id) ?? record.writeBackState) !== 'DONE'),

    markWriteBack: async (id, state) => {
      const fault = next('markWriteBack');
      if (fault === 'THROW' || fault === 'FAIL') {
        throw new Error('storage unavailable');
      }
      writeBackState.set(id, state);
    },
  };

  const queue: WriteBackQueue = {
    push: async (event) => {
      if (next('queuePush') !== 'OK') {
        throw new Error('queue unavailable');
      }
      pushes.push(event.body);

      return { jobId: `job-${pushes.length}` };
    },
  };

  return { jira, confluence, audit, queue, jiraState, logState, writeBackState, pushes, injector };
};

/* -------------------------------------------------------------------------- */
/* Generated cases                                                            */
/* -------------------------------------------------------------------------- */

interface Case {
  readonly records: readonly DecisionRecord[];
  /** The Verdict an approval outcome decided, per record id (that record carries none of its own). */
  readonly decided: ReadonlyMap<string, Verdict>;
  readonly schedule: Schedule;
  readonly steps: readonly Step[];
}

interface Step {
  readonly via: 'flush' | 'consume';
  readonly record: number;
  readonly attempt: number;
}

const contractFor = (record: DecisionRecord): IntentContract => ({
  workItemKey: record.workItemKey ?? FALLBACK_WORK_ITEM,
  version: record.verdict?.contractVersion ?? 1,
  contentHash: record.verdict?.contractHash ?? 'a'.repeat(64),
  status: 'OK',
  intentSources: [
    { ref: PANEL_URL, category: 'WORK_ITEM', title: 'Add a per-tenant rate limit', retrievedAt: INSTANT },
  ],
  acceptanceCriteria: [{ id: 'AC-1', text: 'the limiter rejects over-quota calls', sourceRef: PANEL_URL }],
  declaredAreas: [],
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
});

/** A pending Verdict or approval-outcome record on a Work_Item, judged against the resolvable config. */
const pendingRecordArb = (): fc.Arbitrary<DecisionRecord> =>
  fc
    .constantFrom<DecisionRecord['kind']>('VERDICT', 'APPROVAL_OUTCOME')
    .chain((kind) => decisionRecordArb({ kind, writeBackState: 'WRITE_BACK_PENDING' }))
    .map((record) => ({
      ...record,
      workItemKey: record.workItemKey ?? FALLBACK_WORK_ITEM,
      ...(record.verdict === undefined
        ? {}
        : { verdict: { ...record.verdict, configVersion: cfg.version } }),
    }));

const caseArb = (): fc.Arbitrary<Case> =>
  fc
    .uniqueArray(pendingRecordArb(), { minLength: 1, maxLength: 2, selector: (record) => record.id })
    .chain((records) =>
      fc.record({
        records: fc.constant(records),
        verdicts: fc.array(verdictArb(), { minLength: records.length, maxLength: records.length }),
        schedule: scheduleArb(),
        steps: fc.array(
          fc.record({
            via: fc.constantFrom<Step['via']>('flush', 'consume'),
            record: fc.integer({ min: 0, max: records.length - 1 }),
            attempt: fc.integer({ min: 1, max: 6 }),
          }),
          { minLength: 1, maxLength: 8 },
        ),
      }),
    )
    .map(({ records, verdicts, schedule, steps }) => ({
      records,
      decided: new Map(
        records.map((record, index) => [
          record.id,
          { ...(verdicts[index] as Verdict), configVersion: cfg.version },
        ]),
      ),
      schedule,
      steps,
    }));

/* -------------------------------------------------------------------------- */
/* The invariants, stated from the requirement                                */
/* -------------------------------------------------------------------------- */

const commentCount = (comments: readonly { readonly body: string }[], record: DecisionRecord): number =>
  comments.filter((comment) => comment.body.includes(idempotencyMarker(record.id))).length;

const propertyEntryCount = (property: unknown, record: DecisionRecord): number => {
  const entries = (property as DecisionsProperty | undefined)?.entries ?? [];

  return entries.filter((entry) => entry.recordId === record.id).length;
};

/** Req 13.2: an approval outcome, or an ASK/BLOCK verdict, earns exactly one comment; an ALLOW earns none. */
const expectedComments = (record: DecisionRecord): number =>
  record.kind === 'APPROVAL_OUTCOME' ||
  (record.kind === 'VERDICT' && (record.verdict?.action === 'ASK' || record.verdict?.action === 'BLOCK'))
    ? 1
    : 0;

describe('Property 20: Write-back idempotence', () => {
  // Feature: intent-drift-guard, Property 20: Write-back idempotence
  it('never duplicates a comment, Decision_Log entry, or property summary, and converges to exactly one of each', async () => {
    await fc.assert(
      fc.asyncProperty(caseArb(), async ({ records, decided, schedule, steps }) => {
        const world = harness(schedule, records);

        const contextFor = (record: DecisionRecord): WriteBackContext => {
          const verdict = decided.get(record.id);

          return {
            contract: contractFor(record),
            cfg,
            ...(verdict === undefined ? {} : { verdict }),
            panelUrl: PANEL_URL,
            decisionLog: { spaceKey: SPACE_KEY },
          };
        };

        const service = createWriteBackService({
          audit: world.audit,
          jira: world.jira,
          confluence: world.confluence,
          queue: world.queue,
          contextFor,
          now: () => INSTANT,
          clock: () => 0,
          logger: { warn: () => undefined, note: () => undefined },
        });

        /** Safety: whatever has failed so far, nothing exists twice. */
        const expectNoDuplicates = (): void => {
          for (const record of records) {
            expect(commentCount(world.jiraState.comments, record)).toBeLessThanOrEqual(1);
            expect(propertyEntryCount(world.jiraState.property, record)).toBeLessThanOrEqual(1);
          }
          // The Decision_Log is keyed by entry title, so a set holds one title per record by
          // construction; `created` counts how many creates the log actually accepted.
          expect(world.logState.created).toBe(world.logState.titles.size);
          expect(world.logState.titles.size).toBeLessThanOrEqual(records.length);
        };

        // Any number of write-backs, under failure. The record handed to `flush` is always the
        // stale, still-pending copy: a redelivered event, or a second replica that read it before
        // the first finished.
        for (const step of steps) {
          const record = records[step.record] as DecisionRecord;
          if (step.via === 'flush') {
            await service.flush(record, { attempt: step.attempt, deadline: deadlineOf() });
          } else {
            await service.consume({
              recordId: record.id,
              ...(record.workItemKey === undefined ? {} : { workItemKey: record.workItemKey }),
              attempt: step.attempt,
            });
          }
          expectNoDuplicates();
        }

        // The faults clear. Every record is written back to completion, and the exact counts hold.
        world.injector.control.enabled = false;
        for (const record of records) {
          expect(await service.flush(record, { deadline: deadlineOf() })).toBe('DONE');
        }

        const snapshot = (): string =>
          JSON.stringify({
            property: world.jiraState.property,
            comments: world.jiraState.comments,
            titles: [...world.logState.titles].sort(),
            created: world.logState.created,
          });

        for (const record of records) {
          expect(commentCount(world.jiraState.comments, record)).toBe(expectedComments(record));
          expect(propertyEntryCount(world.jiraState.property, record)).toBe(1);
          expect(world.logState.titles.has(decisionEntryTitle(record.id))).toBe(true);
        }
        expect(world.logState.created).toBe(records.length);
        expect(world.jiraState.comments).toHaveLength(
          records.reduce((total, record) => total + expectedComments(record), 0),
        );

        // And once more, any number of times: byte-for-byte nothing changes.
        const settled = snapshot();
        for (let repeat = 0; repeat < 3; repeat += 1) {
          for (const record of records) {
            expect(await service.flush(record, { attempt: repeat + 1, deadline: deadlineOf() })).toBe('DONE');
          }
        }
        expect(snapshot()).toBe(settled);
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 20: Write-back idempotence
  it('writes nothing at all for a record already marked DONE, however often it is delivered', async () => {
    await fc.assert(
      fc.asyncProperty(
        pendingRecordArb(),
        fc.integer({ min: 1, max: 5 }),
        async (pending, deliveries) => {
          const record: DecisionRecord = { ...pending, writeBackState: 'DONE' };
          const world = harness(
            { propertyRead: [], propertyWrite: [], markerScan: [], addComment: [], appendLog: [], markWriteBack: [], queuePush: [] },
            [record],
          );
          const service = createWriteBackService({
            audit: world.audit,
            jira: world.jira,
            confluence: world.confluence,
            queue: world.queue,
            contextFor: () => ({ contract: contractFor(record), cfg, panelUrl: PANEL_URL, decisionLog: { spaceKey: SPACE_KEY } }),
            now: () => INSTANT,
            clock: () => 0,
            logger: { warn: () => undefined, note: () => undefined },
          });

          for (let delivery = 0; delivery < deliveries; delivery += 1) {
            expect(await service.flush(record, { deadline: deadlineOf() })).toBe('DONE');
          }

          expect(world.jiraState.property).toBeUndefined();
          expect(world.jiraState.comments).toEqual([]);
          expect(world.logState.created).toBe(0);
          expect(world.pushes).toEqual([]);
        },
      ),
      RUNS,
    );
  });
});
