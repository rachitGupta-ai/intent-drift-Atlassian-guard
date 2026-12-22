/**
 * An in-memory Forge world for end-to-end tests across surfaces (spec task 29.2).
 *
 * Every platform seam the composition root accepts (`ContainerOptions`) is bound here to a small
 * stateful fake, so the *real* graph — repositories, services, resolvers, the eight manifest
 * exports — runs end to end with nothing mocked in the middle:
 *
 * - **Jira** holds work items, per-account permissions, the `intent-drift-guard.decisions` issue
 *   property, and comments. Comment and property writes are recorded so a test can count them,
 *   which is what Req 13.6 ("exactly one comment") is asserted against.
 * - **Confluence** holds one Decision_Log page per title and one entry per record id, with the
 *   same "second append reports ALREADY_RECORDED" behaviour the real adapter has (Req 13.6).
 * - **Teamwork Graph** answers every read as a genuine, empty, complete result by default, and
 *   can be switched to `UNAVAILABLE`.
 * - **Forge LLM** answers every chat with an empty choice list, which the FORGE_LLM provider reads
 *   as an invalid response, so Criteria_Coverage falls back to DETERMINISTIC. The tests therefore
 *   never depend on model output.
 * - **The write-back queue** records every pushed event; a test delivers them by calling the
 *   `writeback` export, once or several times, as Forge's at-least-once delivery would.
 *
 * ## Who is calling
 *
 * The real Jira client runs every call `asUser()`, so permission answers depend on the invoking
 * account. The `JiraClient` interface carries no identity (the platform supplies it implicitly),
 * so the fake reads it from {@link ForgeWorld.actAs}, which a test sets before each invocation.
 * Invocations in these tests are strictly sequential, so there is no interleaving to get wrong.
 *
 * Nothing here is imported by `src/`: this file lives under `test/support`, which is exactly the
 * directory the production-bundle check proves is unreachable from `src/index.ts`.
 */

import type { WriteBackEvent, WriteBackQueue } from '../../src/adapters/events/writeBackQueue';
import {
  omit,
  type ConfluenceClient,
  type ConfluencePageSummary,
  type DecisionLogEntry,
} from '../../src/adapters/confluence/confluenceClient';
import type {
  JiraClient,
  JiraCommentRef,
  JiraFailure,
  JiraPermissions,
  JiraPullRequestLink,
  JiraResult,
  JiraWorkItem,
} from '../../src/adapters/jira/jiraClient';
import type { ForgeLlmClient } from '../../src/adapters/llm/forgeLlmProvider';
import { createInMemoryKvs, type InMemoryKvs } from '../../src/adapters/storage/inMemoryKvs';
import type { TwgClassification, TwgClient } from '../../src/adapters/twg/twgClient';
import type { CompletenessEntry } from '../../src/core/types';

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

/** A work item as the fake holds it. Only what the contract builder reads. */
export interface FakeWorkItem {
  readonly key: string;
  readonly id: string;
  readonly summary: string;
  /** Flattened description, which is where Declared_Areas and criteria are extracted from. */
  readonly description: string;
  readonly components?: readonly string[];
}

/** What one account may do on every work item in the fake site. */
export interface FakeAccount {
  readonly canBrowse: boolean;
  readonly canEdit: boolean;
  /** Jira project administrator, which is what Req 12.5 / 12.6 authority is read from. */
  readonly isProjectAdmin: boolean;
}

/** A comment as the fake recorded it. */
export interface FakeComment {
  readonly id: string;
  readonly workItemKey: string;
  readonly recordId: string;
  readonly author: string;
  readonly text: string;
}

/** The `intent-drift-guard.decisions` property document, as far as a test reads it. */
export interface FakeDecisionsProperty {
  readonly schema?: unknown;
  readonly entries: readonly { readonly recordId: string; readonly kind?: string }[];
}

/** The queue, with the events it was handed. */
export interface RecordingQueue extends WriteBackQueue {
  /** Every event pushed, in order, including retry re-enqueues. */
  readonly events: WriteBackEvent[];
}

export interface ForgeWorld {
  readonly jira: JiraClient;
  readonly confluence: ConfluenceClient;
  readonly twg: TwgClient;
  readonly llm: ForgeLlmClient;
  readonly queue: RecordingQueue;
  readonly kvs: InMemoryKvs;

  /** Sets the account every following Jira call runs as. */
  actAs(accountId: string): void;
  /** Registers or replaces an account's permissions. */
  setAccount(accountId: string, account: FakeAccount): void;
  /** Adds or replaces a work item. */
  setWorkItem(item: FakeWorkItem): void;
  /** Pull requests development information reports for an issue id. */
  setLinkedPullRequests(issueId: string, links: readonly JiraPullRequestLink[]): void;
  /** Switches every Teamwork Graph read between answering and being unavailable. */
  setTwgAvailable(available: boolean): void;

  comments(workItemKey: string): readonly FakeComment[];
  property(workItemKey: string): FakeDecisionsProperty | undefined;
  /** Decision_Log entries, in append order. */
  decisionLogEntries(): readonly DecisionLogEntry[];
  /** Titles of the Decision_Log pages that exist. */
  decisionLogPages(): readonly string[];
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

const SITE = 'https://example.atlassian.net';

const failure = (operation: string, kind: JiraFailure['kind'], status: number): JiraFailure => ({
  kind,
  cause: 'HTTP',
  operation,
  status,
  attempts: 1,
});

const fail = <T>(operation: string, kind: JiraFailure['kind'], status: number): JiraResult<T> => ({
  ok: false,
  failure: failure(operation, kind, status),
});

const ok = <T>(data: T): JiraResult<T> => ({ ok: true, data });

const projectOf = (key: string): string => key.split('-')[0] ?? key;

/** A complete, empty read: the graph answered and holds nothing. */
const GENUINELY_EMPTY: CompletenessEntry = { state: 'EMPTY', reason: null };

/** An unanswered read: the graph could not be asked. */
const UNANSWERED: CompletenessEntry = { state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' };

const emptyRead = <T>(): TwgClassification<T> => ({
  outcome: 'NOT_FOUND',
  entry: GENUINELY_EMPTY,
  rows: [],
  pagesRead: 1,
  complete: true,
  failures: [],
});

const unavailableRead = <T>(): TwgClassification<T> => ({
  outcome: 'UNAVAILABLE',
  entry: UNANSWERED,
  rows: [],
  pagesRead: 0,
  complete: false,
  failures: [],
});

/* -------------------------------------------------------------------------- */
/* The world                                                                  */
/* -------------------------------------------------------------------------- */

/** Accounts every world starts with: an ordinary developer and an administrator. */
export const DEFAULT_ACCOUNTS: Readonly<Record<string, FakeAccount>> = Object.freeze({
  'dev-1': { canBrowse: true, canEdit: true, isProjectAdmin: false },
  'agent-1': { canBrowse: true, canEdit: false, isProjectAdmin: false },
  'admin-1': { canBrowse: true, canEdit: true, isProjectAdmin: true },
});

export const createForgeWorld = (): ForgeWorld => {
  const kvs = createInMemoryKvs();
  const accounts = new Map<string, FakeAccount>(Object.entries(DEFAULT_ACCOUNTS));
  const workItems = new Map<string, FakeWorkItem>();
  const linkedPullRequests = new Map<string, readonly JiraPullRequestLink[]>();
  const properties = new Map<string, FakeDecisionsProperty>();
  const comments: FakeComment[] = [];
  const pages = new Map<string, ConfluencePageSummary>();
  const logEntries = new Map<string, DecisionLogEntry>();
  const events: WriteBackEvent[] = [];

  let caller = 'dev-1';
  let twgAvailable = true;
  let nextCommentId = 1;
  let nextPageId = 1000;

  const accountOf = (): FakeAccount =>
    accounts.get(caller) ?? { canBrowse: false, canEdit: false, isProjectAdmin: false };

  /* -- Jira ------------------------------------------------------------ */

  const jira: JiraClient = {
    getWorkItem: async (key) => {
      const item = workItems.get(key);

      if (item === undefined || !accountOf().canBrowse) {
        // Jira answers 404 for both "absent" and "not visible to you".
        return fail('getWorkItem', 'NOT_FOUND', 404);
      }

      const browseUrl = `${SITE}/browse/${item.key}`;
      const workItem: JiraWorkItem = {
        id: item.id,
        key: item.key,
        projectKey: projectOf(item.key),
        issueTypeName: 'Story',
        self: `${SITE}/rest/api/3/issue/${item.id}`,
        browseUrl,
        summary: item.summary,
        description: item.description,
        acceptanceCriteriaText: [],
        components: [...(item.components ?? [])],
        parent: null,
        issueLinks: [],
        updated: '2026-02-20T09:00:00.000Z',
        intentSources: [
          {
            ref: browseUrl,
            category: 'WORK_ITEM',
            title: item.summary,
            retrievedAt: '2026-02-20T09:00:00.000Z',
          },
        ],
        retrievedAt: '2026-02-20T09:00:00.000Z',
      };

      return ok(workItem);
    },

    getPermissions: async (key) => {
      if (!workItems.has(key)) {
        return fail<JiraPermissions>('getPermissions', 'NOT_FOUND', 404);
      }

      const account = accountOf();

      return ok({
        workItemKey: key,
        granted: {
          BROWSE_PROJECTS: account.canBrowse,
          EDIT_ISSUES: account.canEdit,
          ADMINISTER_PROJECTS: account.isProjectAdmin,
        },
        canBrowse: account.canBrowse,
        canEdit: account.canEdit,
        isProjectAdmin: account.isProjectAdmin,
      });
    },

    canBrowse: async (key) =>
      workItems.has(key) ? ok(accountOf().canBrowse) : fail('canBrowse', 'NOT_FOUND', 404),

    canEdit: async (key) =>
      workItems.has(key) ? ok(accountOf().canEdit) : fail('canEdit', 'NOT_FOUND', 404),

    isProjectAdmin: async (key) =>
      workItems.has(key)
        ? ok(accountOf().isProjectAdmin)
        : fail('isProjectAdmin', 'NOT_FOUND', 404),

    // Jira lets only an administrator read role actors, so anyone else is told no (Req 12.9).
    listProjectAdmins: async (projectKey) =>
      accountOf().isProjectAdmin
        ? ok({
            projectKey,
            roleName: 'Administrators',
            accountIds: [...accounts.entries()]
              .filter(([, account]) => account.isProjectAdmin)
              .map(([id]) => id),
            groupNames: [],
          })
        : fail('listProjectAdmins', 'NO_PERMISSION', 403),

    getLinkedPullRequests: async (issueId) => ok(linkedPullRequests.get(issueId) ?? []),

    getDecisionsProperty: async (key) => {
      const stored = properties.get(key);

      return stored === undefined
        ? fail('getDecisionsProperty', 'NOT_FOUND', 404)
        : ok(JSON.parse(JSON.stringify(stored)) as unknown);
    },

    setDecisionsProperty: async (key, value) => {
      properties.set(key, JSON.parse(JSON.stringify(value)) as FakeDecisionsProperty);

      return ok(undefined);
    },

    findCommentByMarker: async (key, recordId) => {
      const found = comments.find(
        (comment) => comment.workItemKey === key && comment.recordId === recordId,
      );
      const ref: JiraCommentRef | null =
        found === undefined ? null : { id: found.id, self: null, createdAt: null };

      return ok(ref);
    },

    addComment: async (key, draft) => {
      const comment: FakeComment = {
        id: String(nextCommentId++),
        workItemKey: key,
        recordId: draft.recordId,
        author: caller,
        text: draft.paragraphs.join('\n'),
      };
      comments.push(comment);

      return ok({ id: comment.id, self: null, createdAt: null });
    },
  };

  /* -- Confluence ------------------------------------------------------ */

  const pageFor = (spaceKey: string, title: string): ConfluencePageSummary => {
    const existing = pages.get(title);

    if (existing !== undefined) {
      return existing;
    }

    const created: ConfluencePageSummary = {
      id: String(nextPageId++),
      title,
      spaceKey,
      version: 1,
      url: `${SITE}/wiki/spaces/${spaceKey}/pages/${nextPageId}`,
    };
    pages.set(title, created);

    return created;
  };

  const confluence: ConfluenceClient = {
    isProductAbsent: () => false,
    readPageSummary: async () => omit('PRODUCT_ABSENT'),
    readIntentPage: async () => omit('PRODUCT_ABSENT'),
    readIntentPages: async () => ({
      pages: [],
      sources: [],
      completeness: GENUINELY_EMPTY,
      omissions: [],
    }),
    findPageByTitle: async (_spaceKey, title) => ({
      omitted: false,
      data: pages.get(title) ?? null,
    }),
    findOrCreateDecisionLogPage: async (spaceKey, title) => ({
      omitted: false,
      data: pageFor(spaceKey, title),
    }),
    appendDecisionLogEntry: async (entry) => {
      const logPage = pageFor(entry.spaceKey, entry.logPageTitle);
      const already = logEntries.has(entry.recordId);

      if (!already) {
        logEntries.set(entry.recordId, entry);
      }

      return {
        omitted: false,
        data: {
          logPage,
          entryPageId: `entry-${entry.recordId}`,
          outcome: already ? 'ALREADY_RECORDED' : 'CREATED',
        },
      };
    },
  };

  /* -- Teamwork Graph -------------------------------------------------- */

  const twg: TwgClient = {
    runPersisted: async <T>() => (twgAvailable ? emptyRead<T>() : unavailableRead<T>()),
    teamOwnership: async () => (twgAvailable ? emptyRead() : unavailableRead()),
    dependents: async () => (twgAvailable ? emptyRead() : unavailableRead()),
  };

  /* -- Forge LLM ------------------------------------------------------- */

  const llm: ForgeLlmClient = {
    // An empty choice list is an invalid model response, which FORGE_LLM reports and the
    // coverage chain answers by falling back to DETERMINISTIC (Req 6.3).
    chat: async () => ({ choices: [] }),
    list: async () => ({ models: [] }),
  };

  /* -- Queue ----------------------------------------------------------- */

  const queue: RecordingQueue = {
    events,
    push: async (event) => {
      events.push({ ...event.body });
    },
  };

  return {
    jira,
    confluence,
    twg,
    llm,
    queue,
    kvs,

    actAs: (accountId) => {
      caller = accountId;
    },
    setAccount: (accountId, account) => {
      accounts.set(accountId, account);
    },
    setWorkItem: (item) => {
      workItems.set(item.key, item);
    },
    setLinkedPullRequests: (issueId, links) => {
      linkedPullRequests.set(issueId, links);
    },
    setTwgAvailable: (available) => {
      twgAvailable = available;
    },

    comments: (workItemKey) => comments.filter((comment) => comment.workItemKey === workItemKey),
    property: (workItemKey) => properties.get(workItemKey),
    decisionLogEntries: () => [...logEntries.values()],
    decisionLogPages: () => [...pages.keys()],
  };
};
