/**
 * Sanity tests for the Confluence adapter (task 12.2; full unit coverage is task 12.3).
 *
 * `@forge/api` is mocked, so nothing here touches the network. The mock keeps `asUser` and
 * `asApp` as separate spies, which is what lets the identity test below be an assertion rather
 * than a code review note (Req 1.2, 22.1).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createDeadline } from '../../core/deadline';
import type { Deadline } from '../../core/deadline';

const mocks = vi.hoisted(() => {
  const requestConfluence = vi.fn();
  const identity = { requestConfluence };
  return {
    requestConfluence,
    asUser: vi.fn(() => identity),
    asApp: vi.fn(() => identity),
    route: (template: TemplateStringsArray, ...params: unknown[]): { value: string } => ({
      value: template.reduce(
        (acc, part, index) =>
          acc + part + (index < params.length ? encodeURIComponent(String(params[index])) : ''),
        '',
      ),
    }),
  };
});

vi.mock('@forge/api', () => ({
  default: { asUser: mocks.asUser, asApp: mocks.asApp },
  route: mocks.route,
}));

// `vi.mock` is hoisted above these imports, so the module under test binds the mocked SDK.
import {
  CONFLUENCE_OMISSION_CODES,
  OMISSION_REASON_BY_CODE,
  confluencePagesCompleteness,
  createConfluenceClient,
  decisionEntryTitle,
  decisionMarker,
  parsePageRef,
  renderDecisionEntryStorage,
  storageToText,
} from './confluenceClient';
import type { ConfluenceClient, ConfluenceClientDeps, DecisionLogEntry } from './confluenceClient';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/** A deadline with plenty of budget, driven by a clock that never advances. */
const openDeadline = (): Deadline => createDeadline(0, 20_000, () => 0);

const response = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): unknown => ({
  status,
  ok: status >= 200 && status < 300,
  statusText: String(status),
  json: async (): Promise<unknown> => body,
  text: async (): Promise<string> => JSON.stringify(body),
  headers: { get: (name: string): string | null => headers[name.toLowerCase()] ?? null },
});

/** A 2xx whose body is not JSON — the shape a proxy error page arrives in. */
const brokenResponse = (status: number, raw: string): unknown => ({
  status,
  ok: true,
  statusText: String(status),
  json: async (): Promise<unknown> => {
    throw new Error(raw);
  },
  text: async (): Promise<string> => raw,
  headers: { get: (): string | null => null },
});

const PAGE_ID = '98765';

const pageJson = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: PAGE_ID,
  title: 'IDG-1 Spec: drift scoring',
  version: { number: 7 },
  space: { key: 'ENG' },
  _links: { base: 'https://site.atlassian.net/wiki', webui: '/spaces/ENG/pages/98765/Spec' },
  ...overrides,
});

const bodyJson = (storage: string): Record<string, unknown> =>
  pageJson({ body: { storage: { value: storage, representation: 'storage' } } });

const logEntry = (overrides: Partial<DecisionLogEntry> = {}): DecisionLogEntry => ({
  recordId: 'rec-42',
  spaceKey: 'ENG',
  logPageTitle: 'Intent Drift Guard Decision Log - IDG',
  workItemKey: 'IDG-1',
  action: 'BLOCK',
  driftScore: 0.81,
  decidingRule: 'PROTECTED_AREA',
  reasonCodes: ['PROTECTED_AREA', 'PARTIAL_CONTEXT'],
  authorshipType: 'AGENT',
  unaddressedCriteria: [{ id: 'AC-2', text: 'Rate limit is enforced', sourceRef: 'page/1' }],
  outOfScopePaths: ['infra/deploy.yaml'],
  createdAt: '2026-02-01T10:00:00.000Z',
  ...overrides,
});

const client = (overrides: ConfluenceClientDeps = {}): ConfluenceClient =>
  createConfluenceClient({ nowIso: () => '2026-02-01T10:00:00.000Z', sleep: async () => {}, ...overrides });

beforeEach(() => {
  vi.clearAllMocks();
});

/* -------------------------------------------------------------------------- */
/* Identity                                                                   */
/* -------------------------------------------------------------------------- */

describe('identity', () => {
  it('reads as the requesting user and never as the app', async () => {
    mocks.requestConfluence.mockResolvedValue(response(200, pageJson()));

    const result = await client().readPageSummary(PAGE_ID, openDeadline());

    expect(result.omitted).toBe(false);
    expect(mocks.asUser).toHaveBeenCalled();
    expect(mocks.asApp).not.toHaveBeenCalled();
  });

  it('uses asUser for the write path too', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(response(200, { results: [pageJson({ id: '1', title: 'log' })] }))
      .mockResolvedValueOnce(response(200, { results: [] }))
      .mockResolvedValueOnce(response(200, pageJson({ id: '2' })));

    const result = await client().appendDecisionLogEntry(logEntry(), openDeadline());

    expect(result.omitted).toBe(false);
    expect(mocks.asApp).not.toHaveBeenCalled();
    expect(mocks.asUser).toHaveBeenCalledTimes(3);
  });
});

/* -------------------------------------------------------------------------- */
/* Reads                                                                      */
/* -------------------------------------------------------------------------- */

describe('readIntentPage', () => {
  it('returns the page as an Intent_Source with redacted text', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(response(200, pageJson()))
      .mockResolvedValueOnce(
        response(
          200,
          bodyJson(
            '<h2>Acceptance criteria</h2><ul><li>AC-1 scores drift</li></ul>' +
              '<p>api_key=AKIAIOSFODNN7EXAMPLE password=hunter2</p><!-- draft note -->',
          ),
        ),
      );

    const ref = parsePageRef(`ari:cloud:confluence:site-1:page/${PAGE_ID}`);
    expect(ref).not.toBeNull();

    const result = await client().readIntentPage(ref!, openDeadline());
    if (result.omitted) {
      throw new Error('expected a page');
    }

    expect(result.data.summary).toEqual({
      id: PAGE_ID,
      title: 'IDG-1 Spec: drift scoring',
      spaceKey: 'ENG',
      version: 7,
      url: 'https://site.atlassian.net/wiki/spaces/ENG/pages/98765/Spec',
    });
    expect(result.data.source).toEqual({
      ref: `ari:cloud:confluence:site-1:page/${PAGE_ID}`,
      category: 'CONFLUENCE_PAGE',
      title: 'IDG-1 Spec: drift scoring',
      retrievedAt: '2026-02-01T10:00:00.000Z',
    });
    expect(result.data.bodyOmission).toBeNull();
    expect(result.data.bodyText).toContain('AC-1 scores drift');
    expect(result.data.bodyText).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(result.data.bodyText).not.toContain('hunter2');
    expect(result.data.bodyText).not.toContain('draft note');
  });

  it('keeps the source but omits the body when the body needs a wider scope', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(response(200, pageJson()))
      .mockResolvedValueOnce(response(401, { message: 'Unauthorized; scope does not match' }));

    const result = await client().readIntentPages(
      [`https://site.atlassian.net/wiki/spaces/ENG/pages/${PAGE_ID}/Spec`],
      openDeadline(),
    );

    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]?.bodyText).toBeNull();
    expect(result.pages[0]?.bodyOmission).toMatchObject({
      reason: 'MISSING_SCOPE',
      code: 'MISSING_SCOPE',
    });
    expect(result.completeness).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'MISSING_SCOPE' });
  });

  it('maps 404 on an existing reference to NO_PERMISSION', async () => {
    mocks.requestConfluence.mockResolvedValue(response(404, { message: 'No content found' }));

    const result = await client().readIntentPages([PAGE_ID], openDeadline());

    expect(result.pages).toHaveLength(0);
    expect(result.omissions).toEqual([
      { omitted: true, reason: 'NO_PERMISSION', code: 'NOT_FOUND', status: 404 },
    ]);
    expect(result.completeness).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'NO_PERMISSION' });
  });

  it('maps 403 to NO_PERMISSION and excludes the content', async () => {
    mocks.requestConfluence.mockResolvedValue(response(403, { message: 'Forbidden' }));

    const result = await client().readPageSummary(PAGE_ID, openDeadline());

    expect(result).toEqual({
      omitted: true,
      reason: 'NO_PERMISSION',
      code: 'FORBIDDEN',
      status: 403,
    });
  });

  it('retries a 5xx and reports TRANSIENT_ERROR once attempts run out', async () => {
    mocks.requestConfluence.mockResolvedValue(response(503, { message: 'unavailable' }));

    const result = await client({ maxAttempts: 3 }).readPageSummary(PAGE_ID, openDeadline());

    expect(result).toMatchObject({ reason: 'TRANSIENT_ERROR', code: 'SERVER_ERROR', status: 503 });
    expect(mocks.requestConfluence).toHaveBeenCalledTimes(3);
  });

  it('waits as long as a 429 asks, then succeeds', async () => {
    const waits: number[] = [];
    mocks.requestConfluence
      .mockResolvedValueOnce(response(429, { message: 'slow down' }, { 'retry-after': '1' }))
      .mockResolvedValueOnce(response(200, pageJson()));

    const result = await client({ sleep: async (ms) => void waits.push(ms) }).readPageSummary(
      PAGE_ID,
      openDeadline(),
    );

    expect(result.omitted).toBe(false);
    expect(waits).toEqual([1_000]);
  });

  it('gives up on a 429 whose Retry-After outlasts the budget', async () => {
    mocks.requestConfluence.mockResolvedValue(
      response(429, { message: 'slow down' }, { 'retry-after': '120' }),
    );

    const result = await client().readPageSummary(PAGE_ID, createDeadline(0, 5_000, () => 0));

    expect(result).toMatchObject({ reason: 'TRANSIENT_ERROR', code: 'RATE_LIMITED' });
    expect(mocks.requestConfluence).toHaveBeenCalledTimes(1);
  });

  it('spends no budget it does not have', async () => {
    const expired = createDeadline(0, 0, () => 0);

    const result = await client().readPageSummary(PAGE_ID, expired);

    expect(result).toMatchObject({ reason: 'TRANSIENT_ERROR', code: 'DEADLINE_EXCEEDED' });
    expect(mocks.requestConfluence).not.toHaveBeenCalled();
  });

  it('reports a 2xx that is not JSON as omitted rather than empty', async () => {
    mocks.requestConfluence.mockResolvedValue(brokenResponse(200, '<html>gateway</html>'));

    const result = await client().readPageSummary(PAGE_ID, openDeadline());

    expect(result).toMatchObject({ reason: 'TRANSIENT_ERROR', code: 'MALFORMED_RESPONSE' });
  });

  it('refuses a reference that is not a content id instead of reshaping the URL', async () => {
    const result = await client().readPageSummary('../../admin', openDeadline());

    expect(result.omitted).toBe(true);
    expect(mocks.requestConfluence).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* Confluence absent                                                          */
/* -------------------------------------------------------------------------- */

describe('Confluence not provisioned', () => {
  it('degrades to POSSIBLY_OMITTED and stops calling the product', async () => {
    const absent = Object.assign(new Error('Confluence is not installed on this site'), {
      name: 'RequestProductNotAllowedError',
    });
    mocks.requestConfluence.mockRejectedValue(absent);

    const subject = client();
    const result = await subject.readIntentPages([PAGE_ID, '12345'], openDeadline());

    expect(result.pages).toHaveLength(0);
    expect(result.completeness).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'MISSING_SCOPE' });
    expect(result.omissions.map((omission) => omission.code)).toEqual([
      'PRODUCT_ABSENT',
      'PRODUCT_ABSENT',
    ]);
    expect(subject.isProductAbsent()).toBe(true);
    // The second page is answered from the sticky flag, so only the first page reached the SDK.
    expect(mocks.requestConfluence).toHaveBeenCalledTimes(1);
  });

  it('fails the write path closed rather than reporting a write that did not happen', async () => {
    mocks.requestConfluence.mockRejectedValue(
      Object.assign(new Error('confluence is not provisioned'), {
        name: 'RequestProductNotAllowedError',
      }),
    );

    const result = await client().appendDecisionLogEntry(logEntry(), openDeadline());

    expect(result).toMatchObject({ omitted: true, reason: 'MISSING_SCOPE', code: 'PRODUCT_ABSENT' });
  });

  it('reports EMPTY, not POSSIBLY_OMITTED, when the work item links no pages', async () => {
    const result = await client().readIntentPages([], openDeadline());

    expect(result.completeness).toEqual({ state: 'EMPTY', reason: null });
    expect(mocks.requestConfluence).not.toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* Decision_Log                                                               */
/* -------------------------------------------------------------------------- */

describe('Decision_Log write-back', () => {
  it('creates the log page when the space has none, then appends the entry', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(response(200, { results: [] })) // log page search
      .mockResolvedValueOnce(response(200, pageJson({ id: '500', title: 'log' }))) // create log page
      .mockResolvedValueOnce(response(200, { results: [] })) // marker search
      .mockResolvedValueOnce(response(200, pageJson({ id: '501' }))); // create entry page

    const result = await client().appendDecisionLogEntry(logEntry(), openDeadline());
    if (result.omitted) {
      throw new Error('expected an append');
    }

    expect(result.data.outcome).toBe('CREATED');
    expect(result.data.logPage.id).toBe('500');
    expect(result.data.entryPageId).toBe('501');

    const createCalls = mocks.requestConfluence.mock.calls.filter(
      (call) => (call[1] as { method?: string } | undefined)?.method === 'POST',
    );
    expect(createCalls).toHaveLength(2);
    const entryBody = JSON.parse(String((createCalls[1]?.[1] as { body: string }).body)) as {
      title: string;
      ancestors: { id: string }[];
      body: { storage: { value: string } };
    };
    expect(entryBody.title).toBe(decisionEntryTitle('rec-42'));
    expect(entryBody.ancestors).toEqual([{ id: '500' }]);
    expect(entryBody.body.storage.value).toContain(decisionMarker('rec-42'));
  });

  it('skips the append when the marker already exists (Req 13.6)', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(response(200, { results: [pageJson({ id: '500' })] }))
      .mockResolvedValueOnce(
        response(200, { results: [pageJson({ id: '501', title: decisionEntryTitle('rec-42') })] }),
      );

    const result = await client().appendDecisionLogEntry(logEntry(), openDeadline());
    if (result.omitted) {
      throw new Error('expected an append');
    }

    expect(result.data.outcome).toBe('ALREADY_RECORDED');
    expect(result.data.entryPageId).toBe('501');
    expect(
      mocks.requestConfluence.mock.calls.some(
        (call) => (call[1] as { method?: string } | undefined)?.method === 'POST',
      ),
    ).toBe(false);
  });

  it('treats a racing title conflict as already recorded', async () => {
    mocks.requestConfluence
      .mockResolvedValueOnce(response(200, { results: [pageJson({ id: '500' })] }))
      .mockResolvedValueOnce(response(200, { results: [] }))
      .mockResolvedValueOnce(response(400, { message: 'A page with this title already exists' }))
      .mockResolvedValueOnce(
        response(200, { results: [pageJson({ id: '501', title: decisionEntryTitle('rec-42') })] }),
      );

    const result = await client().appendDecisionLogEntry(logEntry(), openDeadline());
    if (result.omitted) {
      throw new Error('expected an append');
    }

    expect(result.data.outcome).toBe('ALREADY_RECORDED');
    expect(result.data.entryPageId).toBe('501');
  });

  it('reports a failed append as omitted so write-back can retry', async () => {
    mocks.requestConfluence.mockResolvedValue(response(500, { message: 'boom' }));

    const result = await client({ maxAttempts: 1 }).appendDecisionLogEntry(
      logEntry(),
      openDeadline(),
    );

    expect(result).toMatchObject({ omitted: true, reason: 'TRANSIENT_ERROR' });
  });
});

/* -------------------------------------------------------------------------- */
/* Logging                                                                    */
/* -------------------------------------------------------------------------- */

describe('logging', () => {
  it('leaks neither secrets nor raw error text', async () => {
    const lines: unknown[] = [];
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123';
    mocks.requestConfluence.mockRejectedValue(
      new Error(`fetch failed for https://site/wiki?authorization=Bearer ${token}`),
    );

    const result = await client({
      maxAttempts: 1,
      log: (event, fields) => lines.push({ event, fields }),
    }).readPageSummary(PAGE_ID, openDeadline());

    expect(result).toMatchObject({ reason: 'TRANSIENT_ERROR', code: 'NETWORK_ERROR' });

    const dump = JSON.stringify(lines);
    expect(lines.length).toBeGreaterThan(0);
    expect(dump).toContain('confluence.omitted');
    expect(dump).not.toContain(token);
    expect(dump).not.toContain('fetch failed');
    expect(dump).not.toContain('site/wiki');
  });

  it('does not log the body of a failed response', async () => {
    const lines: unknown[] = [];
    mocks.requestConfluence.mockResolvedValue(
      response(500, { message: 'db password=hunter2 at 10.0.0.1' }),
    );

    await client({ maxAttempts: 1, log: (event, fields) => lines.push({ event, fields }) }).readPageSummary(
      PAGE_ID,
      openDeadline(),
    );

    expect(JSON.stringify(lines)).not.toContain('hunter2');
  });
});

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

describe('pure helpers', () => {
  it('parses every page reference shape the graph hands over', () => {
    expect(parsePageRef('12345')).toEqual({ pageId: '12345', raw: '12345' });
    expect(parsePageRef('ari:cloud:confluence:site:page/777')).toMatchObject({ pageId: '777' });
    expect(parsePageRef('https://x.atlassian.net/wiki/spaces/ENG/pages/888/Title')).toMatchObject({
      pageId: '888',
    });
    expect(parsePageRef('https://x.atlassian.net/wiki/pages/viewpage.action?pageId=999')).toMatchObject(
      { pageId: '999' },
    );
    expect(parsePageRef('https://example.com/not-a-page')).toBeNull();
    expect(parsePageRef('  ')).toBeNull();
  });

  it('keeps line structure when flattening storage format', () => {
    const text = storageToText(
      '<h2>Given</h2><ul><li>a</li><li>b</li></ul><p>c&amp;d</p><p><br/><br/><br/>e</p>',
    );

    // One line per block, with block boundaries collapsed to at most one blank line.
    expect(text.split('\n').filter((line) => line.length > 0)).toEqual([
      'Given',
      'a',
      'b',
      'c&d',
      'e',
    ]);
    expect(text).not.toMatch(/\n{3}/);
  });

  it('maps every omission code to exactly one reason', () => {
    for (const code of CONFLUENCE_OMISSION_CODES) {
      expect(['MISSING_SCOPE', 'NO_PERMISSION', 'TRANSIENT_ERROR']).toContain(
        OMISSION_REASON_BY_CODE[code],
      );
    }
  });

  it('names the most systemic reason when several categories failed', () => {
    const entry = confluencePagesCompleteness(3, [
      { omitted: true, reason: 'TRANSIENT_ERROR', code: 'SERVER_ERROR' },
      { omitted: true, reason: 'NO_PERMISSION', code: 'FORBIDDEN' },
      { omitted: true, reason: 'MISSING_SCOPE', code: 'MISSING_SCOPE' },
    ]);

    expect(entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'MISSING_SCOPE' });
    expect(confluencePagesCompleteness(2, [])).toEqual({ state: 'RETRIEVED', reason: null });
    expect(confluencePagesCompleteness(0, [])).toEqual({ state: 'EMPTY', reason: null });
  });

  it('escapes and redacts what it writes into a log entry', () => {
    const storage = renderDecisionEntryStorage(
      logEntry({
        decidingRule: '<script>alert(1)</script>',
        outOfScopePaths: ['infra/ci.yml password=hunter2'],
      }),
    );

    expect(storage).toContain(decisionMarker('rec-42'));
    expect(storage).not.toContain('<script>');
    expect(storage).not.toContain('hunter2');
    expect(storage).toContain('AC-2');
  });
});
