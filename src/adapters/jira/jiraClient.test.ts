/**
 * Sanity tests for the Jira adapter (task 12.1; Req 1.1, 3.3, 4.1, 13.1, 13.2, 15.4, 15.6).
 *
 * `@forge/api` is mocked, so nothing here touches a network. The `route` double replicates the
 * real tagged template closely enough to matter: it escapes query parameters and **throws** on
 * path manipulation, which is the behaviour the client's own key validation has to get in front
 * of. A permissive double would let a test pass that production would reject.
 *
 * The test that earns its place most is the identity one. "Calls run as the user" is a security
 * property, not a style preference, so it is asserted from both sides: `asUser` is used, and
 * `asApp` and the module-level `requestJira` (app identity) are never touched.
 *
 * Fuller coverage of this adapter is task 12.3.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createDeadline, type Deadline } from '../../core/deadline';
import {
  COMMENT_MARKER_PREFIX,
  DECISIONS_PROPERTY_KEY,
  MAX_PROPERTY_BYTES,
  adfToPlainText,
  completenessEntryFor,
  createJiraClient,
  idempotencyMarker,
  omissionReasonFor,
  type JiraClientOptions,
  type JiraHttpResponse,
  type JiraLogger,
} from './jiraClient';

/* -------------------------------------------------------------------------- */
/* @forge/api double                                                          */
/* -------------------------------------------------------------------------- */

const forge = vi.hoisted(() => ({
  /** `asUser()` — the only identity this client may use. */
  asUser: vi.fn(),
  /** `asApp()` — must never be called (Req 1.2, 15.6). */
  asApp: vi.fn(),
  /** Module-level `requestJira`, which carries app identity. Must never be called. */
  requestJira: vi.fn(),
  /** `asUser().requestJira` */
  asUserRequestJira: vi.fn(),
}));

vi.mock('@forge/api', () => {
  /** Mirrors `route`: query parameters are escaped, path manipulation throws. */
  const route = (
    template: TemplateStringsArray,
    ...parameters: readonly unknown[]
  ): { readonly value: string } => {
    let mode: 'path' | 'query' = 'path';
    let value = '';

    template.forEach((fragment, index) => {
      if (fragment.includes('?') || fragment.includes('#')) {
        mode = 'query';
      }
      value += fragment;
      if (index >= parameters.length) {
        return;
      }
      const parameter = parameters[index];
      if (mode === 'query') {
        value +=
          parameter instanceof URLSearchParams
            ? parameter.toString()
            : encodeURIComponent(String(parameter));
        return;
      }
      const text = String(parameter);
      if (/[/\\?#]/.test(text) || text.includes('..')) {
        throw new Error('Disallowing path manipulation attempt.');
      }
      value += text;
    });

    return { value };
  };

  return {
    asUser: forge.asUser,
    asApp: forge.asApp,
    requestJira: forge.requestJira,
    route,
  };
});

/* -------------------------------------------------------------------------- */
/* Fixtures and helpers                                                       */
/* -------------------------------------------------------------------------- */

const RETRIEVED_AT = '2026-01-15T09:30:00.000Z';

const response = (status: number, body: unknown = {}): JiraHttpResponse => ({
  ok: status >= 200 && status < 300,
  status,
  json: () => Promise.resolve(body),
});

/** A 2xx whose body cannot be parsed. */
const unreadableResponse = (status = 200): JiraHttpResponse => ({
  ok: true,
  status,
  json: () => Promise.reject(new Error('Unexpected token < in JSON')),
});

const logs: { event: string; payload: unknown }[] = [];
const logger: JiraLogger = {
  warn: (event, payload) => {
    logs.push({ event, payload });
  },
};

const loggedText = (): string => JSON.stringify(logs);

const deadline = (budgetMs = 20_000): Deadline => createDeadline(0, budgetMs, () => 0);

const client = (options: JiraClientOptions = {}) =>
  createJiraClient({
    logger,
    now: () => RETRIEVED_AT,
    // No timers and no real abort signals: the deadline is driven by its injected clock.
    sleep: () => Promise.resolve(),
    abortSignal: () => undefined,
    ...options,
  });

const WORK_ITEM_BODY = {
  id: '10021',
  key: 'IDG-42',
  self: 'https://example.atlassian.net/rest/api/3/issue/10021',
  fields: {
    summary: 'Retry refund webhook on 5xx',
    updated: '2026-01-14T18:00:00.000Z',
    project: { key: 'IDG', name: 'Intent Drift Guard' },
    issuetype: { name: 'Story' },
    components: [{ name: 'payments' }, { name: 'webhooks' }],
    parent: {
      key: 'IDG-7',
      self: 'https://example.atlassian.net/rest/api/3/issue/10001',
      fields: { summary: 'Payment resilience', issuetype: { name: 'Epic' } },
    },
    issuelinks: [
      {
        type: { name: 'Blocks' },
        outwardIssue: {
          key: 'IDG-43',
          self: 'https://example.atlassian.net/rest/api/3/issue/10022',
          fields: { summary: 'Add webhook dashboard' },
        },
      },
      {
        type: { name: 'Relates' },
        inwardIssue: {
          key: 'IDG-11',
          self: 'https://example.atlassian.net/rest/api/3/issue/10011',
          fields: { summary: 'Refund audit trail' },
        },
      },
    ],
    description: {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'heading',
          attrs: { level: 2 },
          content: [{ type: 'text', text: 'Acceptance criteria' }],
        },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { state: 'DONE' },
              content: [{ type: 'text', text: 'AC-1 retry on 5xx' }],
            },
            {
              type: 'taskItem',
              attrs: { state: 'TODO' },
              content: [{ type: 'text', text: 'AC-2 give up after 5 attempts' }],
            },
          ],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'src/payment/**' }] },
              ],
            },
          ],
        },
      ],
    },
  },
};

const calls = () => forge.asUserRequestJira.mock.calls as [{ value: string }, Record<string, unknown>?][];

const urlOf = (index: number): string => calls()[index]?.[0]?.value ?? '';

const bodyOf = (index: number): unknown => {
  const raw = calls()[index]?.[1]?.['body'];
  return typeof raw === 'string' ? JSON.parse(raw) : undefined;
};

beforeEach(() => {
  logs.length = 0;
  forge.asUser.mockReset();
  forge.asApp.mockReset();
  forge.requestJira.mockReset();
  forge.asUserRequestJira.mockReset();
  forge.asUser.mockImplementation(() => ({ requestJira: forge.asUserRequestJira }));
});

/* -------------------------------------------------------------------------- */
/* Identity                                                                   */
/* -------------------------------------------------------------------------- */

describe('identity', () => {
  it('reads as the requesting user and never as the app', async () => {
    forge.asUserRequestJira.mockResolvedValue(response(200, WORK_ITEM_BODY));

    const result = await client().getWorkItem('IDG-42', deadline());

    expect(result.ok).toBe(true);
    expect(forge.asUser).toHaveBeenCalledTimes(1);
    expect(forge.asUser).toHaveBeenCalledWith();
    expect(forge.asUserRequestJira).toHaveBeenCalledTimes(1);
    // The two app-identity paths, asserted rather than assumed (Req 1.2, 15.6).
    expect(forge.asApp).not.toHaveBeenCalled();
    expect(forge.requestJira).not.toHaveBeenCalled();
  });

  it('runs every operation through asUser', async () => {
    forge.asUserRequestJira.mockResolvedValue(response(200, { permissions: {} }));

    const jira = client();
    await jira.getPermissions('IDG-42', deadline());
    await jira.setDecisionsProperty('IDG-42', { id: 'rec-1' }, deadline());

    expect(forge.asUser).toHaveBeenCalledTimes(2);
    expect(forge.asApp).not.toHaveBeenCalled();
    expect(forge.requestJira).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* Work item read                                                             */
/* -------------------------------------------------------------------------- */

describe('getWorkItem', () => {
  it('maps a successful fetch onto the contract builder shape', async () => {
    forge.asUserRequestJira.mockResolvedValue(response(200, WORK_ITEM_BODY));

    const result = await client().getWorkItem('IDG-42', deadline());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const item = result.data;

    expect(item.key).toBe('IDG-42');
    expect(item.id).toBe('10021');
    expect(item.projectKey).toBe('IDG');
    expect(item.summary).toBe('Retry refund webhook on 5xx');
    expect(item.updated).toBe('2026-01-14T18:00:00.000Z');
    expect(item.components).toEqual(['payments', 'webhooks']);
    expect(item.browseUrl).toBe('https://example.atlassian.net/browse/IDG-42');
    expect(item.parent).toEqual({
      key: 'IDG-7',
      summary: 'Payment resilience',
      issueTypeName: 'Epic',
      self: 'https://example.atlassian.net/rest/api/3/issue/10001',
    });
    expect(item.issueLinks.map((link) => [link.key, link.direction])).toEqual([
      ['IDG-43', 'OUTWARD'],
      ['IDG-11', 'INWARD'],
    ]);

    // Structural cues the criteria extractor (task 16.1) reads are preserved; nothing is
    // extracted here.
    expect(item.description).toContain('## Acceptance criteria');
    expect(item.description).toContain('- [x] AC-1 retry on 5xx');
    expect(item.description).toContain('- [ ] AC-2 give up after 5 attempts');
    expect(item.description).toContain('- src/payment/**');

    expect(item.intentSources.map((source) => source.category)).toEqual([
      'WORK_ITEM',
      'PARENT_EPIC',
      'LINKED_WORK_ITEM',
      'LINKED_WORK_ITEM',
    ]);
    expect(item.intentSources.every((source) => source.retrievedAt === RETRIEVED_AT)).toBe(true);

    expect(urlOf(0)).toContain('/rest/api/3/issue/IDG-42?');
    expect(urlOf(0)).toContain('fields=');
    expect(completenessEntryFor(result)).toEqual({ state: 'RETRIEVED', reason: null });
  });

  it('reads configured acceptance-criteria custom fields as text', async () => {
    forge.asUserRequestJira.mockResolvedValue(
      response(200, {
        ...WORK_ITEM_BODY,
        fields: {
          ...WORK_ITEM_BODY.fields,
          customfield_10050: {
            type: 'doc',
            version: 1,
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'AC-3 alert on give-up' }] }],
          },
        },
      }),
    );

    const result = await client({ acceptanceCriteriaFieldIds: ['customfield_10050'] }).getWorkItem(
      'IDG-42',
      deadline(),
    );

    expect(result.ok && result.data.acceptanceCriteriaText).toEqual(['AC-3 alert on give-up']);
    expect(urlOf(0)).toContain('customfield_10050');
  });

  it('refuses a malformed key before issuing a request', async () => {
    const result = await client().getWorkItem('IDG-42/../IDG-1', deadline());

    expect(result.ok).toBe(false);
    expect(!result.ok && result.failure).toMatchObject({
      kind: 'INVALID_REQUEST',
      cause: 'CLIENT',
      attempts: 0,
    });
    expect(forge.asUserRequestJira).not.toHaveBeenCalled();
  });

  it('reports a 2xx body it cannot read as INVALID_RESPONSE rather than empty data', async () => {
    forge.asUserRequestJira.mockResolvedValue(unreadableResponse());

    const result = await client().getWorkItem('IDG-42', deadline());

    expect(!result.ok && result.failure.kind).toBe('INVALID_RESPONSE');
    expect(completenessEntryFor(result).state).toBe('POSSIBLY_OMITTED');
  });

  it('counts the requests it really issued when a retried call returns an unusable shape', async () => {
    forge.asUserRequestJira
      .mockResolvedValueOnce(response(503, {}))
      .mockResolvedValueOnce(response(200, { key: 'IDG-42' })); // no `fields`

    const result = await client().getWorkItem('IDG-42', deadline());

    expect(!result.ok && result.failure).toMatchObject({
      kind: 'INVALID_RESPONSE',
      cause: 'BODY',
      attempts: 2,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Failure mapping                                                            */
/* -------------------------------------------------------------------------- */

describe('failure mapping', () => {
  it('returns a typed not-found for a 404 instead of throwing', async () => {
    forge.asUserRequestJira.mockResolvedValue(response(404, { errorMessages: ['Issue does not exist'] }));

    const result = await client().getWorkItem('IDG-404', deadline());

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.failure).toMatchObject({
      kind: 'NOT_FOUND',
      cause: 'HTTP',
      operation: 'getWorkItem',
      status: 404,
      attempts: 1,
    });
    // Jira conflates "absent" with "invisible"; the safe reading excludes content (Req 3.3).
    expect(omissionReasonFor(result.failure)).toBe('NO_PERMISSION');
    expect(completenessEntryFor(result)).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'NO_PERMISSION',
    });
  });

  it('degrades a 403 to NO_PERMISSION without retrying', async () => {
    forge.asUserRequestJira.mockResolvedValue(response(403, { errorMessages: ['Forbidden'] }));

    const result = await client().getWorkItem('IDG-42', deadline());

    expect(!result.ok && result.failure.kind).toBe('NO_PERMISSION');
    expect(forge.asUserRequestJira).toHaveBeenCalledTimes(1);
    expect(completenessEntryFor(result).reason).toBe('NO_PERMISSION');
  });

  it('never turns a failed permission check into a denial', async () => {
    forge.asUserRequestJira.mockResolvedValue(response(403, {}));

    const result = await client().canEdit('IDG-42', deadline());

    // A failure, not `false`: "may not edit" and "could not tell" must not gate refresh alike.
    expect(result.ok).toBe(false);
    expect(!result.ok && result.failure.kind).toBe('NO_PERMISSION');
  });

  it('maps a transient 5xx to TRANSIENT_ERROR after bounded retries', async () => {
    forge.asUserRequestJira.mockResolvedValue(response(503, { errorMessages: ['Service unavailable'] }));

    const result = await client({ retries: 2 }).getWorkItem('IDG-42', deadline());

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.failure).toMatchObject({ kind: 'TRANSIENT_ERROR', status: 503, attempts: 3 });
    expect(forge.asUserRequestJira).toHaveBeenCalledTimes(3);
    expect(omissionReasonFor(result.failure)).toBe('TRANSIENT_ERROR');
    expect(completenessEntryFor(result)).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'TRANSIENT_ERROR',
    });
  });

  it('recovers when a retry succeeds', async () => {
    forge.asUserRequestJira
      .mockResolvedValueOnce(response(429, {}))
      .mockResolvedValueOnce(response(200, WORK_ITEM_BODY));

    const result = await client().getWorkItem('IDG-42', deadline());

    expect(result.ok).toBe(true);
    expect(forge.asUserRequestJira).toHaveBeenCalledTimes(2);
  });

  it('maps a thrown scope refusal to MISSING_SCOPE', async () => {
    const error = new Error('endpoint not allowed');
    error.name = 'ProductEndpointNotAllowedError';
    forge.asUserRequestJira.mockRejectedValue(error);

    const result = await client().getWorkItem('IDG-42', deadline());

    expect(!result.ok && result.failure).toMatchObject({
      kind: 'MISSING_SCOPE',
      cause: 'NETWORK',
    });
    expect(completenessEntryFor(result).reason).toBe('MISSING_SCOPE');
  });

  it('spends nothing when the deadline is already exhausted', async () => {
    const result = await client().getWorkItem('IDG-42', deadline(0));

    expect(!result.ok && result.failure).toMatchObject({
      kind: 'TRANSIENT_ERROR',
      cause: 'DEADLINE',
      attempts: 0,
    });
    expect(forge.asUserRequestJira).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* Log hygiene                                                                */
/* -------------------------------------------------------------------------- */

describe('log hygiene', () => {
  const SECRET_BODY = {
    errorMessages: [
      'connect failed: password=hunter2 token=ghp_0123456789abcdefghij user@example.com',
    ],
  };

  it('keeps response bodies and secrets out of logs and out of the failure', async () => {
    forge.asUserRequestJira.mockResolvedValue(response(500, SECRET_BODY));

    const result = await client({ retries: 0 }).getWorkItem('IDG-42', deadline());

    expect(logs.length).toBeGreaterThan(0);
    for (const text of [loggedText(), JSON.stringify(result)]) {
      expect(text).not.toContain('hunter2');
      expect(text).not.toContain('ghp_0123456789abcdefghij');
      expect(text).not.toContain('user@example.com');
      expect(text).not.toContain('connect failed');
    }
    // What a log reader does get: a category, a status, and a count.
    expect(logs[0]?.event).toBe('jira.request.failed');
    expect(logs[0]?.payload).toMatchObject({
      operation: 'getWorkItem',
      kind: 'TRANSIENT_ERROR',
      status: 500,
      attempts: 1,
    });
  });

  it('logs a thrown error by class name only, never its message', async () => {
    forge.asUserRequestJira.mockRejectedValue(
      new Error('PUT https://site/rest failed, authorization: Bearer ATATTxFfGN0123456789abcdef'),
    );

    await client({ retries: 0 }).getWorkItem('IDG-42', deadline());

    const text = loggedText();
    expect(text).toContain('"errorName":"Error"');
    expect(text).not.toContain('ATATTxFfGN0123456789abcdef');
    expect(text).not.toContain('https://site/rest');
    expect(text).not.toContain('Bearer');
  });
});

/* -------------------------------------------------------------------------- */
/* Permissions and project admins                                             */
/* -------------------------------------------------------------------------- */

describe('permissions', () => {
  it('reports browse, edit, and project-admin permissions', async () => {
    forge.asUserRequestJira.mockResolvedValue(
      response(200, {
        permissions: {
          BROWSE_PROJECTS: { havePermission: true },
          EDIT_ISSUES: { havePermission: true },
          ADMINISTER_PROJECTS: { havePermission: false },
        },
      }),
    );

    const result = await client().getPermissions('IDG-42', deadline());

    expect(result.ok && result.data).toMatchObject({
      workItemKey: 'IDG-42',
      canBrowse: true,
      canEdit: true,
      isProjectAdmin: false,
    });
    expect(urlOf(0)).toContain('issueKey=IDG-42');
    expect(urlOf(0)).toContain('BROWSE_PROJECTS');
  });

  it('treats an absent permission entry as not granted', async () => {
    forge.asUserRequestJira.mockResolvedValue(response(200, { permissions: {} }));

    const result = await client().isProjectAdmin('IDG-42', deadline());

    expect(result).toEqual({ ok: true, data: false });
  });
});

describe('listProjectAdmins', () => {
  it('reads the administrators role and returns users and unexpanded groups', async () => {
    forge.asUserRequestJira
      .mockResolvedValueOnce(
        response(200, {
          Administrators: 'https://example.atlassian.net/rest/api/3/project/IDG/role/10002',
          Developers: 'https://example.atlassian.net/rest/api/3/project/IDG/role/10000',
        }),
      )
      .mockResolvedValueOnce(
        response(200, {
          name: 'Administrators',
          actors: [
            { actorUser: { accountId: 'acc-zoe' } },
            { actorUser: { accountId: 'acc-ada' } },
            { actorGroup: { name: 'idg-admins' } },
          ],
        }),
      );

    const result = await client().listProjectAdmins('IDG', deadline());

    expect(result.ok && result.data).toEqual({
      projectKey: 'IDG',
      roleName: 'Administrators',
      accountIds: ['acc-ada', 'acc-zoe'],
      groupNames: ['idg-admins'],
    });
    expect(urlOf(1)).toBe('/rest/api/3/project/IDG/role/10002');
  });

  it('reports NO_PERMISSION when the caller is not a project admin', async () => {
    forge.asUserRequestJira.mockResolvedValue(response(403, {}));

    const result = await client().listProjectAdmins('IDG', deadline());

    // Unknown, never "nobody": the approval service must not read this as an empty admin set.
    expect(!result.ok && result.failure.kind).toBe('NO_PERMISSION');
  });

  it('returns an empty, readable answer when the project has no administrators role', async () => {
    forge.asUserRequestJira.mockResolvedValue(
      response(200, { Developers: 'https://example.atlassian.net/rest/api/3/project/IDG/role/10000' }),
    );

    const result = await client().listProjectAdmins('IDG', deadline());

    expect(result.ok && result.data).toEqual({
      projectKey: 'IDG',
      roleName: null,
      accountIds: [],
      groupNames: [],
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Development information                                                    */
/* -------------------------------------------------------------------------- */

describe('getLinkedPullRequests', () => {
  it('reports MISSING_SCOPE without a call while the probe is disabled', async () => {
    const result = await client().getLinkedPullRequests('10021', deadline());

    expect(!result.ok && result.failure).toMatchObject({
      kind: 'MISSING_SCOPE',
      cause: 'CLIENT',
      attempts: 0,
    });
    expect(forge.asUserRequestJira).not.toHaveBeenCalled();
    expect(completenessEntryFor(result)).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'MISSING_SCOPE',
    });
  });

  it('parses pull requests and only returns paths the response exposed', async () => {
    forge.asUserRequestJira.mockResolvedValue(
      response(200, {
        detail: [
          {
            pullRequests: [
              {
                id: '#17',
                name: 'Retry refund webhook',
                url: 'https://bitbucket.org/acme/payments/pull-requests/17',
                status: 'OPEN',
                lastUpdate: '2026-01-14T12:00:00.000Z',
                repository: { name: 'payments' },
                files: [{ path: 'src/payment/refundWebhook.ts' }, 'src/payment/retry.ts'],
              },
              {
                id: 18,
                name: 'Docs',
                url: 'https://github.com/acme/payments/pull/18',
                repository: { name: 'payments' },
              },
            ],
          },
        ],
      }),
    );

    const result = await client({ devInfo: { enabled: true } }).getLinkedPullRequests(
      '10021',
      deadline(),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.data).toHaveLength(2);
    expect(result.data[0]?.ref).toEqual({
      provider: 'bitbucket',
      repository: 'payments',
      id: '17',
      url: 'https://bitbucket.org/acme/payments/pull-requests/17',
    });
    expect(result.data[0]?.changedPaths).toEqual([
      'src/payment/refundWebhook.ts',
      'src/payment/retry.ts',
    ]);
    // No file data in the payload means no `changedPaths` — never an empty list, which would
    // read as "this pull request touched nothing" (Req 4.1).
    expect(result.data[1]?.changedPaths).toBeUndefined();
    expect(result.data[1]?.ref.provider).toBe('github');
    expect(urlOf(0)).toContain('/rest/dev-status/latest/issue/detail?');
    expect(urlOf(0)).toContain('dataType=pullrequest');
  });
});

/* -------------------------------------------------------------------------- */
/* Write-back                                                                 */
/* -------------------------------------------------------------------------- */

describe('setDecisionsProperty', () => {
  it('writes the decisions property with secrets redacted', async () => {
    forge.asUserRequestJira.mockResolvedValue(response(200, {}));

    const result = await client().setDecisionsProperty(
      'IDG-42',
      { id: 'rec-1', action: 'BLOCK', note: 'deploy key password=hunter2' },
      deadline(),
    );

    expect(result).toEqual({ ok: true, data: undefined });
    expect(urlOf(0)).toBe(`/rest/api/3/issue/IDG-42/properties/${DECISIONS_PROPERTY_KEY}`);
    expect(calls()[0]?.[1]?.['method']).toBe('PUT');

    const written = bodyOf(0) as { note: string; action: string };
    expect(written.action).toBe('BLOCK');
    expect(written.note).not.toContain('hunter2');
    expect(written.note).toContain('[REDACTED:PASSWORD]');
  });

  it('refuses a payload larger than the Jira property limit before calling', async () => {
    const result = await client().setDecisionsProperty(
      'IDG-42',
      { blob: 'x'.repeat(MAX_PROPERTY_BYTES + 1) },
      deadline(),
    );

    expect(!result.ok && result.failure.kind).toBe('INVALID_REQUEST');
    expect(forge.asUserRequestJira).not.toHaveBeenCalled();
  });

  it('returns NOT_FOUND when the property has never been written', async () => {
    forge.asUserRequestJira.mockResolvedValue(response(404, {}));

    const result = await client().getDecisionsProperty('IDG-42', deadline());

    expect(!result.ok && result.failure.kind).toBe('NOT_FOUND');
  });
});

describe('comments', () => {
  const markerComment = (recordId: string, id = '90001') => ({
    id,
    self: `https://example.atlassian.net/rest/api/3/issue/10021/comment/${id}`,
    created: '2026-01-15T09:00:00.000Z',
    body: {
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'BLOCK - drift 0.81' }] },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: idempotencyMarker(recordId), marks: [{ type: 'code' }] }],
        },
      ],
    },
  });

  it('adds a comment carrying the record marker, with secrets redacted', async () => {
    forge.asUserRequestJira.mockResolvedValue(
      response(201, { id: '90002', self: 'https://example.atlassian.net/c/90002', created: RETRIEVED_AT }),
    );

    const result = await client().addComment(
      'IDG-42',
      {
        recordId: 'rec-7',
        paragraphs: ['BLOCK - drift 0.81\nProtected area touched', 'api_key=AKIAIOSFODNN7EXAMPLE'],
      },
      deadline(),
    );

    expect(result.ok && result.data.id).toBe('90002');
    expect(calls()[0]?.[1]?.['method']).toBe('POST');

    const text = adfToPlainText((bodyOf(0) as { body: unknown }).body);
    expect(text).toContain('BLOCK - drift 0.81');
    expect(text).toContain('Protected area touched');
    expect(text).toContain(`${COMMENT_MARKER_PREFIX}rec-7`);
    expect(text).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('does not retry a comment creation that failed transiently', async () => {
    forge.asUserRequestJira.mockResolvedValue(response(503, {}));

    const result = await client({ retries: 3 }).addComment(
      'IDG-42',
      { recordId: 'rec-7', paragraphs: ['BLOCK'] },
      deadline(),
    );

    // A duplicate comment breaks Req 13.6 in a way a retryable failure does not.
    expect(!result.ok && result.failure.kind).toBe('TRANSIENT_ERROR');
    expect(forge.asUserRequestJira).toHaveBeenCalledTimes(1);
  });

  it('finds an existing comment by marker', async () => {
    forge.asUserRequestJira.mockResolvedValue(
      response(200, { total: 2, comments: [markerComment('rec-9'), markerComment('rec-7', '90003')] }),
    );

    const result = await client().findCommentByMarker('IDG-42', 'rec-7', deadline());

    expect(result.ok && result.data?.id).toBe('90003');
    expect(urlOf(0)).toContain('orderBy=-created');
  });

  it('reports no comment when the scan completes without a match', async () => {
    forge.asUserRequestJira.mockResolvedValue(
      response(200, { total: 1, comments: [markerComment('rec-9')] }),
    );

    const result = await client().findCommentByMarker('IDG-42', 'rec-7', deadline());

    expect(result).toEqual({ ok: true, data: null });
  });

  it('fails rather than reporting absence when the page guard stops the scan', async () => {
    forge.asUserRequestJira.mockResolvedValue(
      response(200, {
        total: 500,
        comments: Array.from({ length: 100 }, (_, index) =>
          markerComment('rec-other', String(index)),
        ),
      }),
    );

    const result = await client({ maxCommentPages: 1 }).findCommentByMarker(
      'IDG-42',
      'rec-7',
      deadline(),
    );

    // Answering `null` on an incomplete scan is how a retry becomes a duplicate comment.
    expect(!result.ok && result.failure.kind).toBe('TRANSIENT_ERROR');
  });
});

/* -------------------------------------------------------------------------- */
/* ADF flattening                                                             */
/* -------------------------------------------------------------------------- */

describe('adfToPlainText', () => {
  it('keeps the cues the criteria extractor reads and drops styling', () => {
    const text = adfToPlainText({
      type: 'doc',
      version: 1,
      content: [
        { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Scope' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'see ', marks: [{ type: 'strong' }] },
            { type: 'text', text: 'the spec', marks: [{ type: 'link', attrs: { href: 'x' } }] },
            { type: 'hardBreak' },
            { type: 'mention', attrs: { text: '@Ada' } },
          ],
        },
      ],
    });

    expect(text).toBe('### Scope\nsee the spec\n@Ada\n');
  });

  it('passes a plain string through and tolerates anything else', () => {
    expect(adfToPlainText('already text')).toBe('already text');
    expect(adfToPlainText(null)).toBe('');
    expect(adfToPlainText(undefined)).toBe('');
    expect(adfToPlainText(42)).toBe('');
  });
});
