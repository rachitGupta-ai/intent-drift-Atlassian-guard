/**
 * Reading a demo site back, against a fake one (spec task 35.1, Req 13.1, 13.2, 13.3, 13.6, 22.4).
 *
 * `fetch` is replaced by a stub in every test: no request leaves the machine and no real credential
 * exists. What is *not* stubbed is `seed/restClient.ts` — the real client runs, so these tests cover
 * the path a real run takes, including the Authorization header, the retry classification, and the
 * scrubber.
 *
 * The fake site is built from the seed plan rather than from hand-written URLs, so a plan that gains
 * a scenario gains a work item here too, and a check that silently stopped covering a scenario would
 * show up as a missing request rather than as a quietly smaller report.
 *
 * The last group is the security one. It plants a token where a careless implementation would pick
 * it up — in a 500 response body that echoes the Authorization header — and asserts its absence from
 * every line of the report, every note, and every log field.
 */

import { describe, expect, it } from 'vitest';

import type { SeedCredentials } from '../seed/credentials';
import { SECRET_PLACEHOLDER, loadSeedCredentials } from '../seed/credentials';
import { buildSeedPlan, markerLabel } from '../seed/plan';
import type { FetchLike } from '../seed/restClient';
import { createRestClient } from '../seed/restClient';
import { LEDGER_PROPERTY_KEY } from '../seed/seeder';
import { DECISIONS_PROPERTY_KEY, decisionEntryTitleFor, markerFor } from './decisionArtefacts';
import { evaluateSmoke } from './smokeChecks';
import type { SmokeOptions, SmokeReport } from './smokeChecks';
import { readSiteFacts } from './siteFacts';

const TOKEN = 'ATATT3xFfGF0planted-smoke-token-value-0123456789abcdef';
const EMAIL = 'demo.operator@example.com';
const SITE = 'https://idg-demo.atlassian.net';

const plan = buildSeedPlan();

const credentials = ((): SeedCredentials => {
  const loaded = loadSeedCredentials({
    ATLASSIAN_SITE_URL: SITE,
    ATLASSIAN_EMAIL: EMAIL,
    ATLASSIAN_API_TOKEN: TOKEN,
  });
  if (!loaded.ok) {
    throw new Error('test credentials failed to load');
  }

  return loaded.credentials;
})();

const OPTIONS: SmokeOptions = { noRovo: false, preflightFixtureCount: plan.scenarios.length };

/* -------------------------------------------------------------------------- */
/* A fake site                                                                */
/* -------------------------------------------------------------------------- */

interface SeededRecord {
  readonly recordId: string;
  readonly action: 'ALLOW' | 'ASK' | 'BLOCK';
  readonly authorshipType: 'HUMAN' | 'AGENT';
  readonly preflight: boolean;
  readonly reasonCodes: readonly string[];
}

interface SeededItem {
  readonly marker: string;
  readonly key: string;
  readonly records: readonly SeededRecord[];
}

/** One record per scenario, recording what the walkthrough promises. */
const seededItems = (): readonly SeededItem[] =>
  plan.scenarios.map((scenario, index) => ({
    marker: scenario.workItemMarker,
    key: `IDG-${index + 2}`,
    records: [
      {
        recordId: `dr-000${index + 1}`,
        action: scenario.expectedAction === 'ANY' ? 'ASK' : scenario.expectedAction,
        authorshipType: scenario.id === 'agent-scope-creep' ? 'AGENT' : 'HUMAN',
        preflight: scenario.id === 'agent-scope-creep',
        reasonCodes: scenario.expectedReasonCodes,
      },
    ],
  }));

interface FakeSiteOptions {
  readonly items?: readonly SeededItem[];
  /** Markers whose decisions property answers 404. */
  readonly withoutProperty?: readonly string[];
  /** Record id → how many comments carry its marker, overriding the correct count. */
  readonly commentCounts?: Readonly<Record<string, number>>;
  /** Answer the ledger read with a 404, forcing the label-search fallback. */
  readonly withoutLedger?: boolean;
  /** Answer every Confluence call as a site without Confluence. */
  readonly withoutConfluence?: boolean;
  /** Answer the Decision_Log title search with no results. */
  readonly withoutDecisionLog?: boolean;
  /** Record ids with two entry pages instead of one. */
  readonly duplicatedLogEntries?: readonly string[];
  /** Paths (matched by substring) that answer 500 with the planted token in the body. */
  readonly leakOn?: readonly string[];
}

const needsComment = (record: SeededRecord): boolean =>
  record.action === 'ASK' || record.action === 'BLOCK';

const response = (status: number, body: unknown = ''): Response =>
  ({
    status,
    headers: { get: (): string | null => null },
    text: async (): Promise<string> => (typeof body === 'string' ? body : JSON.stringify(body)),
  }) as unknown as Response;

/**
 * A site that answers the way a seeded, exercised site answers.
 *
 * Every deviation a test needs is an option rather than a separate responder, so a test reads as
 * "this site, but with the property missing on scene 3".
 */
const fakeSite = (
  options: FakeSiteOptions = {},
): { readonly fetchImpl: FetchLike; readonly calls: { url: string; method: string }[] } => {
  const items = options.items ?? seededItems();
  const calls: { url: string; method: string }[] = [];

  const itemByKey = new Map(items.map((item) => [item.key, item]));

  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, method: String(init.method ?? 'GET') });
    const path = url.slice(SITE.length);

    for (const leak of options.leakOn ?? []) {
      if (path.includes(leak)) {
        // The worst realistic case: a server error whose body echoes the request's own headers.
        return response(500, {
          message: 'internal error',
          request: { headers: { Authorization: `Basic ${credentials.basicAuth.reveal()}` } },
          token: TOKEN,
        });
      }
    }

    if (options.withoutConfluence === true && path.startsWith('/wiki/')) {
      return response(403, 'Confluence is not installed on this site');
    }

    /* The seed ledger -------------------------------------------------- */
    if (path.includes(`/properties/${encodeURIComponent(LEDGER_PROPERTY_KEY)}`)) {
      if (options.withoutLedger === true) {
        return response(404, '{"errorMessages":["Property not found"]}');
      }

      return response(200, {
        key: LEDGER_PROPERTY_KEY,
        value: {
          version: 1,
          objects: Object.fromEntries(
            items.map((item) => [item.marker, { kind: 'ISSUE', id: `1000${item.key}`, key: item.key }]),
          ),
        },
      });
    }

    /* The label search ------------------------------------------------- */
    if (path.startsWith('/rest/api/3/search')) {
      return response(200, {
        issues: items.map((item) => ({
          id: `1000${item.key}`,
          key: item.key,
          fields: { summary: item.marker, labels: ['idg-seed', markerLabel(item.marker)] },
        })),
      });
    }

    /* The decisions property ------------------------------------------- */
    const property = /^\/rest\/api\/3\/issue\/([^/]+)\/properties\//.exec(path);
    if (property !== null) {
      const item = itemByKey.get(decodeURIComponent(property[1] ?? ''));
      if (item === undefined || (options.withoutProperty ?? []).includes(item.marker)) {
        return response(404, '{"errorMessages":["Property not found"]}');
      }

      return response(200, {
        key: DECISIONS_PROPERTY_KEY,
        value: {
          schema: 1,
          entries: item.records.map((record) => ({
            recordId: record.recordId,
            kind: 'VERDICT',
            createdAt: '2025-01-01T00:00:00.000Z',
            action: record.action,
            driftScore: 0.42,
            decidingRule: 'THRESHOLD',
            reasonCodes: [...record.reasonCodes],
            authorshipType: record.authorshipType,
            ...(record.preflight ? { preflight: true } : {}),
          })),
        },
      });
    }

    /* The comments ----------------------------------------------------- */
    const comment = /^\/rest\/api\/3\/issue\/([^/]+)\/comment/.exec(path);
    if (comment !== null) {
      const item = itemByKey.get(decodeURIComponent(comment[1] ?? ''));
      const comments: unknown[] = [];

      for (const record of item?.records ?? []) {
        const count = options.commentCounts?.[record.recordId] ?? (needsComment(record) ? 1 : 0);
        for (let index = 0; index < count; index += 1) {
          comments.push({
            id: `c-${record.recordId}-${index}`,
            body: {
              type: 'doc',
              version: 1,
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: `Intent Drift Guard: ${record.action}.` }],
                },
                {
                  type: 'paragraph',
                  content: [
                    { type: 'text', text: markerFor(record.recordId), marks: [{ type: 'code' }] },
                  ],
                },
              ],
            },
          });
        }
      }

      return response(200, { startAt: 0, maxResults: 100, total: comments.length, comments });
    }

    /* The Decision_Log page -------------------------------------------- */
    if (path.startsWith('/wiki/rest/api/content?type=page')) {
      if (options.withoutDecisionLog === true) {
        return response(200, { results: [], size: 0 });
      }

      return response(200, {
        results: [
          {
            id: '111',
            title: `Intent Drift Guard Decision Log - ${plan.projectKey}`,
            space: { key: plan.spaceKey },
            _links: { base: `${SITE}/wiki`, webui: '/spaces/IDGDEMO/pages/111' },
          },
        ],
        size: 1,
      });
    }

    if (path.startsWith('/wiki/rest/api/content/search')) {
      return response(200, { results: [], size: 0 });
    }

    if (path.startsWith('/wiki/rest/api/content/111/child/page')) {
      const results = items.flatMap((item) =>
        item.records.flatMap((record) => {
          const copies = (options.duplicatedLogEntries ?? []).includes(record.recordId) ? 2 : 1;

          return Array.from({ length: copies }, (_unused, index) => ({
            id: `${record.recordId}-${index}`,
            title: decisionEntryTitleFor(record.recordId),
          }));
        }),
      );

      return response(200, { results, size: results.length, start: 0, limit: 100 });
    }

    return response(404, `{"errorMessages":["no fake route for ${path}"]}`);
  };

  return { fetchImpl, calls };
};

const run = async (
  options: FakeSiteOptions = {},
  smokeOptions: SmokeOptions = OPTIONS,
): Promise<{
  readonly report: SmokeReport;
  readonly calls: { url: string; method: string }[];
  readonly logs: { event: string; fields: Readonly<Record<string, unknown>> }[];
}> => {
  const { fetchImpl, calls } = fakeSite(options);
  const logs: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];

  const client = createRestClient({
    credentials,
    fetchImpl,
    sleep: async () => undefined,
    log: (event, fields) => {
      logs.push({ event, fields });
    },
    maxAttempts: 2,
  });

  const facts = await readSiteFacts({ client, plan });

  return { report: evaluateSmoke(facts, plan, smokeOptions), calls, logs };
};

/** Everything the report would print, as one string. */
const rendered = (report: SmokeReport): string =>
  [
    ...report.checks.flatMap((check) => [check.title, check.status, ...check.lines]),
    ...report.notes,
    ...report.manualPrerequisites,
  ].join('\n');

const statusOf = (report: SmokeReport, id: string): string =>
  report.checks.find((check) => check.id === id)?.status ?? 'MISSING';

/* -------------------------------------------------------------------------- */
/* A correctly seeded site                                                    */
/* -------------------------------------------------------------------------- */

describe('a seeded and exercised site', () => {
  it('passes, and reads every scenario work item', async () => {
    const { report, calls } = await run();

    expect(report.ok).toBe(true);
    expect(statusOf(report, 'WORK_ITEMS')).toBe('PASS');
    expect(statusOf(report, 'DECISIONS_PROPERTY')).toBe('PASS');
    expect(statusOf(report, 'COMMENT_IDEMPOTENCE')).toBe('PASS');
    expect(statusOf(report, 'DECISION_LOG')).toBe('PASS');

    for (const item of seededItems()) {
      expect(
        calls.some((call) => call.url.includes(`/issue/${item.key}/properties/`)),
        item.key,
      ).toBe(true);
      expect(calls.some((call) => call.url.includes(`/issue/${item.key}/comment`)), item.key).toBe(true);
    }
  });

  it('writes nothing: every call is a GET except the JQL search Jira only exposes as a POST', async () => {
    const { calls } = await run();
    const writes = calls.filter((call) => call.method !== 'GET');

    expect(writes).toHaveLength(1);
    expect(writes[0]?.url).toContain('/rest/api/3/search/jql');
  });

  it('sends basic auth on every request without putting it anywhere else', async () => {
    const { fetchImpl, calls } = fakeSite();
    const seen: string[] = [];

    const client = createRestClient({
      credentials,
      fetchImpl: async (url, init) => {
        const headers = init.headers as Record<string, string>;
        seen.push(headers['Authorization'] ?? 'none');

        return fetchImpl(url, init);
      },
      sleep: async () => undefined,
    });

    await readSiteFacts({ client, plan });

    expect(calls.length).toBeGreaterThan(5);
    expect(new Set(seen)).toEqual(new Set([`Basic ${credentials.basicAuth.reveal()}`]));
  });

  it('falls back to the label search when the seed ledger is gone', async () => {
    const { report } = await run({ withoutLedger: true });

    expect(report.ok).toBe(true);
    expect(statusOf(report, 'WORK_ITEMS')).toBe('PASS');
    expect(rendered(report)).toContain('found by search');
    expect(report.notes.join('\n')).toContain('idg-seed');
  });
});

/* -------------------------------------------------------------------------- */
/* Failures                                                                   */
/* -------------------------------------------------------------------------- */

describe('a site that is not right', () => {
  it('fails when a decisions property is absent', async () => {
    const { report } = await run({ withoutProperty: ['protected-area'] });

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'DECISIONS_PROPERTY')).toBe('FAIL');
    expect(rendered(report)).toContain(`no ${DECISIONS_PROPERTY_KEY} property`);
  });

  it('fails when a comment appears twice', async () => {
    const { report } = await run({ commentCounts: { 'dr-0002': 2 } });

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'COMMENT_IDEMPOTENCE')).toBe('FAIL');
    expect(rendered(report)).toContain('2 comments carry idg:record:dr-0002');
  });

  it('fails when a Decision_Log entry appears twice', async () => {
    const { report } = await run({ duplicatedLogEntries: ['dr-0004'] });

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'DECISION_LOG')).toBe('FAIL');
    expect(rendered(report)).toContain('2 entry pages for record dr-0004');
  });

  it('fails when the work items were never seeded', async () => {
    const { report } = await run({ items: [], withoutLedger: true });

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'WORK_ITEMS')).toBe('FAIL');
    expect(rendered(report)).toContain('npm run seed');
  });

  it('skips the Decision_Log on a Jira-only site instead of failing', async () => {
    const { report } = await run({ withoutConfluence: true });

    expect(report.ok).toBe(true);
    expect(statusOf(report, 'DECISION_LOG')).toBe('SKIP');
    expect(rendered(report)).toContain('Jira-only install is supported');
  });

  it('skips the Decision_Log, naming the reported gap, when no log page exists', async () => {
    const { report } = await run({ withoutDecisionLog: true });

    expect(report.ok).toBe(true);
    expect(statusOf(report, 'DECISION_LOG')).toBe('SKIP');
    expect(rendered(report)).toContain('DECISION_LOG_SPACE');
  });
});

/* -------------------------------------------------------------------------- */
/* --no-rovo (spec task 35.3)                                                 */
/* -------------------------------------------------------------------------- */

describe('--no-rovo', () => {
  /** The same site, scored only through the panel: no agent-authored or pre-flight record. */
  const humanOnly = (): readonly SeededItem[] =>
    seededItems().map((item) => ({
      ...item,
      records: item.records.map((record) => ({
        ...record,
        authorshipType: 'HUMAN' as const,
        preflight: false,
      })),
    }));

  it('passes on a site with no Rovo', async () => {
    const { report } = await run(
      { items: humanOnly() },
      { noRovo: true, preflightFixtureCount: null },
    );

    expect(report.ok).toBe(true);
    expect(report.checks.filter((check) => check.status === 'FAIL')).toEqual([]);
    expect(statusOf(report, 'ROVO_RECORDS')).toBe('PASS');
    expect(statusOf(report, 'PREFLIGHT_FIXTURES')).toBe('SKIP');
    // The three checks task 35.1 asks for are still made, Rovo or no Rovo.
    expect(statusOf(report, 'DECISIONS_PROPERTY')).toBe('PASS');
    expect(statusOf(report, 'COMMENT_IDEMPOTENCE')).toBe('PASS');
    expect(statusOf(report, 'DECISION_LOG')).toBe('PASS');
  });

  it('still fails on a real write-back fault on a non-Rovo site', async () => {
    const { report } = await run(
      { items: humanOnly(), commentCounts: { 'dr-0003': 2 } },
      { noRovo: true, preflightFixtureCount: null },
    );

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'COMMENT_IDEMPOTENCE')).toBe('FAIL');
  });

  it('warns on the same site without the flag, because the MCP path went unexercised', async () => {
    const { report } = await run({ items: humanOnly() });

    expect(report.ok).toBe(true);
    expect(statusOf(report, 'ROVO_RECORDS')).toBe('WARN');
  });
});

/* -------------------------------------------------------------------------- */
/* The credential never reaches the report (Req 22.4)                         */
/* -------------------------------------------------------------------------- */

describe('credential handling', () => {
  it('keeps the token and the basic-auth blob out of the report, the notes, and the logs', async () => {
    // Every read fails with a 500 whose body echoes the Authorization header and the token.
    const { report, logs } = await run({
      leakOn: ['/rest/api/3/', '/wiki/rest/api/'],
    });

    const text = rendered(report);
    const logText = logs.map((entry) => `${entry.event} ${JSON.stringify(entry.fields)}`).join('\n');

    for (const haystack of [text, logText, JSON.stringify(report)]) {
      expect(haystack).not.toContain(TOKEN);
      expect(haystack).not.toContain(credentials.basicAuth.reveal());
      expect(haystack).not.toContain(EMAIL);
    }

    // The failure is still reported — the report says what went wrong, with the value removed.
    expect(text).toContain('SERVER_ERROR');
    expect(text).toContain(SECRET_PLACEHOLDER);
  });

  it('does not treat a server error as an absent artefact', async () => {
    const { report } = await run({ leakOn: ['/properties/'] });

    // A 500 on the property read is a warning, not "the write-back never happened".
    expect(statusOf(report, 'DECISIONS_PROPERTY')).toBe('WARN');
    expect(report.ok).toBe(true);
  });
});
