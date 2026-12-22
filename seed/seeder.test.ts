/**
 * The seeder against an in-memory fake site (Req 21.1, 21.2, 21.3).
 *
 * `fetch` is replaced throughout: no request leaves the machine, and the credentials are
 * fabricated. The fake site is deliberately literal about the parts idempotence rests on —
 * a project key, a component name, and a Confluence page title are each unique, and a duplicate
 * create is refused the way the real platform refuses it.
 *
 * The headline test runs the seeder twice over the same site and asserts the second run writes
 * nothing, which is Req 21.3 at the level this task can check. The dedicated property test over
 * 1..N runs is task 32.2.
 */

import { describe, expect, it } from 'vitest';

import type { SeedCredentials } from './credentials';
import { loadSeedCredentials } from './credentials';
import { SEED_LABEL, buildSeedPlan, markerLabel } from './plan';
import type { FetchLike } from './restClient';
import { createRestClient } from './restClient';
import { LEDGER_PROPERTY_KEY, runSeeder } from './seeder';

const TOKEN = 'ATATT3xFfGF0planted-seeder-token-value-0123456789abcd';
const EMAIL = 'demo.operator@example.com';
const SITE = 'https://idg-demo.atlassian.net';
const ACCOUNT = 'acc-5f2d';
const SECOND_ADMIN = 'acc-9a71';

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

const plan = buildSeedPlan();

/* -------------------------------------------------------------------------- */
/* Fake site                                                                  */
/* -------------------------------------------------------------------------- */

interface FakeIssue {
  id: string;
  key: string;
  fields: { summary: string; labels: string[]; issuelinks: unknown[] };
}

interface FakePage {
  id: string;
  title: string;
}

interface FakeSiteOptions {
  /** Confluence answers 403 "not installed", as on a Jira-only site. */
  readonly confluenceAbsent?: boolean;
  /** 401 on every call, as with a revoked token. */
  readonly unauthorized?: boolean;
  /** Page titles whose first create loses a title conflict. */
  readonly pageTitleConflicts?: readonly string[];
  /** Echo the Authorization header back in a 500 on this path fragment. */
  readonly echoCredentialOn?: string;
  /** Administrator account ids the Administrators role reports. */
  readonly admins?: readonly string[];
}

interface FakeSite {
  readonly fetchImpl: FetchLike;
  /** Every write the site accepted, as `METHOD path`. */
  readonly writes: string[];
  readonly issues: Map<string, FakeIssue>;
  readonly pages: Map<string, FakePage>;
  readonly components: Map<string, string>;
  readonly links: string[];
  readonly ledger: { value: unknown | null };
}

const json = (status: number, body: unknown): Response =>
  ({
    status,
    headers: { get: (): string | null => null },
    text: async (): Promise<string> => JSON.stringify(body),
  }) as unknown as Response;

const text = (status: number, body: string): Response =>
  ({
    status,
    headers: { get: (): string | null => null },
    text: async (): Promise<string> => body,
  }) as unknown as Response;

const createFakeSite = (options: FakeSiteOptions = {}): FakeSite => {
  const writes: string[] = [];
  const issues = new Map<string, FakeIssue>();
  const pages = new Map<string, FakePage>();
  const components = new Map<string, string>();
  const links: string[] = [];
  const ledger: { value: unknown | null } = { value: null };
  const conflicted = new Set<string>();
  let project: { key: string } | null = null;
  let space: { key: string } | null = null;
  let nextId = 10_000;
  let nextIssue = 1;

  const id = (): string => {
    nextId += 1;
    return String(nextId);
  };

  const fetchImpl: FetchLike = async (url, init) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const parsed = new URL(url);
    const path = parsed.pathname;
    const query = parsed.searchParams;
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};

    if (options.unauthorized === true) {
      return json(401, { message: 'Unauthorized' });
    }

    if (
      options.echoCredentialOn !== undefined &&
      path.includes(options.echoCredentialOn) &&
      method !== 'GET'
    ) {
      return json(500, {
        message: 'Internal error',
        receivedHeader: `Basic ${credentials.basicAuth.reveal()}`,
        operator: EMAIL,
      });
    }

    // Jira's JQL search is a POST, but it is a read: it must not count as a write.
    if (method !== 'GET' && path !== '/rest/api/3/search/jql') {
      writes.push(`${method} ${path}`);
    }

    /* ------------------------------ Jira ------------------------------ */

    if (path === '/rest/api/3/myself') {
      return json(200, { accountId: ACCOUNT, emailAddress: EMAIL });
    }

    if (path === '/rest/api/3/project' && method === 'POST') {
      if (project !== null) {
        return json(400, { errors: { projectKey: 'That project key is already in use.' } });
      }
      project = { key: String(body.key) };
      return json(201, { id: id(), key: project.key });
    }

    if (path === `/rest/api/3/project/${plan.projectKey}`) {
      return project === null ? json(404, { message: 'No project could be found' }) : json(200, project);
    }

    if (path === `/rest/api/3/project/${plan.projectKey}/properties/${LEDGER_PROPERTY_KEY}`) {
      if (method === 'PUT') {
        ledger.value = body;
        return text(204, '');
      }
      return ledger.value === null
        ? json(404, { message: 'Property not found' })
        : json(200, { key: LEDGER_PROPERTY_KEY, value: ledger.value });
    }

    if (path === `/rest/api/3/project/${plan.projectKey}/components`) {
      return json(
        200,
        [...components.entries()].map(([name, componentId]) => ({ id: componentId, name })),
      );
    }

    if (path === '/rest/api/3/component' && method === 'POST') {
      const name = String(body.name);
      if (components.has(name)) {
        return json(400, { errors: { name: 'A component with this name already exists.' } });
      }
      const componentId = id();
      components.set(name, componentId);
      return json(201, { id: componentId, name });
    }

    if (path === '/rest/api/3/search/jql' && method === 'POST') {
      return json(200, {
        issues: [...issues.values()]
          .filter((issue) => issue.fields.labels.includes(SEED_LABEL))
          .map((issue) => ({
            id: issue.id,
            key: issue.key,
            fields: { summary: issue.fields.summary, labels: issue.fields.labels },
          })),
      });
    }

    if (path === '/rest/api/3/issue' && method === 'POST') {
      const fields = (body.fields ?? {}) as {
        summary?: string;
        labels?: string[];
        description?: unknown;
      };
      const issueId = id();
      const key = `${plan.projectKey}-${nextIssue}`;
      nextIssue += 1;
      issues.set(key, {
        id: issueId,
        key,
        fields: {
          summary: String(fields.summary ?? ''),
          labels: [...(fields.labels ?? [])],
          issuelinks: [],
        },
      });
      return json(201, { id: issueId, key });
    }

    if (path.startsWith('/rest/api/3/issue/')) {
      const key = decodeURIComponent(path.slice('/rest/api/3/issue/'.length));
      const issue = issues.get(key) ?? [...issues.values()].find((entry) => entry.id === key);
      return issue === undefined
        ? json(404, { message: 'Issue does not exist' })
        : json(200, { id: issue.id, key: issue.key, fields: issue.fields });
    }

    if (path === '/rest/api/3/issueLink' && method === 'POST') {
      const outward = String((body.outwardIssue as { key?: string } | undefined)?.key ?? '');
      const inward = String((body.inwardIssue as { key?: string } | undefined)?.key ?? '');
      links.push(`${outward}->${inward}`);
      issues
        .get(outward)
        ?.fields.issuelinks.push({ type: { name: 'Blocks' }, inwardIssue: { key: inward } });
      issues
        .get(inward)
        ?.fields.issuelinks.push({ type: { name: 'Blocks' }, outwardIssue: { key: outward } });
      return text(201, '');
    }

    if (path === `/rest/api/3/project/${plan.projectKey}/role`) {
      return json(200, {
        Administrators: `${SITE}/rest/api/3/project/${plan.projectKey}/role/10002`,
        Developers: `${SITE}/rest/api/3/project/${plan.projectKey}/role/10001`,
      });
    }

    if (path === `/rest/api/3/project/${plan.projectKey}/role/10002`) {
      return json(200, {
        actors: (options.admins ?? [ACCOUNT, SECOND_ADMIN]).map((accountId) => ({
          actorUser: { accountId },
        })),
      });
    }

    /* --------------------------- Confluence --------------------------- */

    if (path.startsWith('/wiki/')) {
      if (options.confluenceAbsent === true) {
        return text(403, 'Confluence is not installed on this site');
      }

      if (path === `/wiki/rest/api/space/${plan.spaceKey}`) {
        return space === null ? json(404, { message: 'No space' }) : json(200, space);
      }

      if (path === '/wiki/rest/api/space' && method === 'POST') {
        if (space !== null) {
          return json(400, { message: 'A space with this key already exists' });
        }
        space = { key: String(body.key) };
        return json(200, space);
      }

      if (path === '/wiki/rest/api/content' && method === 'GET') {
        const title = query.get('title') ?? '';
        const page = pages.get(title);
        return json(200, {
          results:
            page === undefined
              ? []
              : [
                  {
                    id: page.id,
                    title: page.title,
                    _links: { base: `${SITE}/wiki`, webui: `/spaces/${plan.spaceKey}/pages/${page.id}` },
                  },
                ],
        });
      }

      if (path === '/wiki/rest/api/content' && method === 'POST') {
        const title = String(body.title);
        if (
          (options.pageTitleConflicts ?? []).includes(title) &&
          !conflicted.has(title) &&
          !pages.has(title)
        ) {
          // A concurrent run created it between our search and our POST: the platform refuses
          // the duplicate title, and the page is there when we look again.
          conflicted.add(title);
          pages.set(title, { id: id(), title });
          return json(400, { message: 'A page with this title already exists' });
        }
        if (pages.has(title)) {
          return json(400, { message: 'A page with this title already exists' });
        }
        const page = { id: id(), title };
        pages.set(title, page);
        return json(200, {
          id: page.id,
          title,
          _links: { base: `${SITE}/wiki`, webui: `/spaces/${plan.spaceKey}/pages/${page.id}` },
        });
      }

      if (path.startsWith('/wiki/rest/api/content/')) {
        const pageId = path.slice('/wiki/rest/api/content/'.length);
        const page = [...pages.values()].find((entry) => entry.id === pageId);
        return page === undefined
          ? json(404, { message: 'No content found' })
          : json(200, {
              id: page.id,
              title: page.title,
              _links: { base: `${SITE}/wiki`, webui: `/spaces/${plan.spaceKey}/pages/${page.id}` },
            });
      }
    }

    return json(404, { message: `unhandled ${method} ${path}` });
  };

  return { fetchImpl, writes, issues, pages, components, links, ledger };
};

/** A fresh client over an existing site, as a second `npm run seed` would be. */
const clientFor = (site: FakeSite) =>
  createRestClient({
    credentials,
    fetchImpl: site.fetchImpl,
    sleep: async () => undefined,
    maxAttempts: 2,
  });

const seed = async (site: FakeSite, options: { dryRun?: boolean } = {}) =>
  runSeeder({
    client: clientFor(site),
    plan,
    ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
  });

/* -------------------------------------------------------------------------- */
/* Tests                                                                      */
/* -------------------------------------------------------------------------- */

describe('runSeeder on a fresh site', () => {
  it('creates the project, components, pages, work items, and dependencies (Req 21.1)', async () => {
    const site = createFakeSite();

    const report = await seed(site);

    expect(report.ok).toBe(true);
    expect(site.components.size).toBe(2);
    expect(site.pages.size).toBe(plan.pages.length);
    expect(site.issues.size).toBe(plan.workItems.length + 1);
    expect(site.links).toHaveLength(plan.dependencies.length);
    expect(Object.keys(report.workItemKeys)).toHaveLength(plan.workItems.length + 1);
  });

  it('labels every work item with its stable marker, which is the natural key', async () => {
    const site = createFakeSite();

    await seed(site);

    for (const item of plan.workItems) {
      const labelled = [...site.issues.values()].filter((issue) =>
        issue.fields.labels.includes(markerLabel(item.marker)),
      );
      expect(labelled).toHaveLength(1);
      expect(labelled[0]?.fields.labels).toContain(SEED_LABEL);
    }
  });

  it('links the spec pages by URL in the description, which is how the app finds them', async () => {
    const site = createFakeSite();
    const descriptions: string[] = [];

    const client = createRestClient({
      credentials,
      fetchImpl: async (url, init) => {
        if (url.endsWith('/rest/api/3/issue') && init.method === 'POST') {
          descriptions.push(String(init.body));
        }
        return site.fetchImpl(url, init);
      },
      sleep: async () => undefined,
    });

    await runSeeder({ client, plan });

    const rateLimiting = descriptions.find((body) => body.includes('rate limiting'));
    expect(rateLimiting).toContain(`${SITE}/wiki/spaces/${plan.spaceKey}/pages/`);
  });

  it('records a ledger on the project, so the next run needs no search index', async () => {
    const site = createFakeSite();

    await seed(site);

    const stored = site.ledger.value as { objects?: Record<string, unknown> } | null;
    expect(stored?.objects).toBeDefined();
    expect(Object.keys(stored?.objects ?? {})).toContain('aligned-human');
    expect(Object.keys(stored?.objects ?? {})).toContain('spec-rate-limiting');
  });
});

describe('runSeeder run twice', () => {
  it('leaves exactly one copy of each object (Req 21.3)', async () => {
    const site = createFakeSite();

    const first = await seed(site);
    const pagesAfterFirst = site.pages.size;
    const issuesAfterFirst = site.issues.size;
    site.writes.length = 0;

    const second = await seed(site);

    expect(second.ok).toBe(true);
    expect(site.pages.size).toBe(pagesAfterFirst);
    expect(site.issues.size).toBe(issuesAfterFirst);
    expect(site.components.size).toBe(2);
    expect(site.links).toHaveLength(plan.dependencies.length);
    // Same keys, so the fixtures a second run writes are identical.
    expect(second.workItemKeys).toEqual(first.workItemKeys);
  });

  it('reports every object as reused rather than created', async () => {
    const site = createFakeSite();

    await seed(site);
    const second = await seed(site);

    expect(second.steps.filter((step) => step.outcome === 'CREATED')).toEqual([]);
    expect(second.steps.filter((step) => step.outcome === 'FAILED')).toEqual([]);
    expect(second.steps.some((step) => step.outcome === 'REUSED')).toBe(true);
  });

  it('issues no create call on the second run', async () => {
    const site = createFakeSite();

    await seed(site);
    site.writes.length = 0;
    await seed(site);

    // Only the ledger may be rewritten — and only when something was re-indexed, never an object.
    expect(site.writes.filter((write) => write.startsWith('POST'))).toEqual([]);
    expect(
      site.writes.filter((write) => !write.includes(LEDGER_PROPERTY_KEY)),
    ).toEqual([]);
  });

  it('re-creates an object deleted by hand, rather than trusting the ledger', async () => {
    const site = createFakeSite();

    await seed(site);
    const aligned = [...site.issues.values()].find((issue) =>
      issue.fields.labels.includes(markerLabel('aligned-human')),
    );
    site.issues.delete(aligned?.key ?? '');

    const second = await seed(site);

    const recreated = [...site.issues.values()].filter((issue) =>
      issue.fields.labels.includes(markerLabel('aligned-human')),
    );
    expect(recreated).toHaveLength(1);
    expect(
      second.steps.find((step) => step.marker === 'aligned-human')?.outcome,
    ).toBe('CREATED');
  });
});

describe('runSeeder conflicts and degradation', () => {
  it('reads a page title conflict as already seeded, not as a failure', async () => {
    const title = plan.pages[0]?.title ?? '';
    const site = createFakeSite({ pageTitleConflicts: [title] });

    const report = await seed(site);

    const step = report.steps.find((entry) => entry.label === title);
    expect(step?.outcome).toBe('REUSED');
    expect(step?.detail).toContain('already exists');
    expect(report.ok).toBe(true);
    expect([...site.pages.keys()].filter((key) => key === title)).toHaveLength(1);
  });

  it('seeds the Jira half when Confluence is absent, and says so', async () => {
    const site = createFakeSite({ confluenceAbsent: true });

    const report = await seed(site);

    expect(site.issues.size).toBe(plan.workItems.length + 1);
    expect(site.pages.size).toBe(0);
    expect(report.steps.filter((step) => step.kind === 'PAGE').every((step) => step.outcome === 'SKIPPED')).toBe(
      true,
    );
    expect(report.warnings.join(' ')).toContain('Confluence');
  });

  it('warns when fewer than two project administrators can approve an override', async () => {
    const site = createFakeSite({ admins: [ACCOUNT] });

    const report = await seed(site);

    expect(report.projectAdminAccountIds).toEqual([ACCOUNT]);
    expect(report.warnings.join(' ')).toContain('second admin');
  });

  it('reports two administrators without a warning', async () => {
    const site = createFakeSite();

    const report = await seed(site);

    expect(report.projectAdminAccountIds).toEqual([ACCOUNT, SECOND_ADMIN]);
    expect(report.warnings.join(' ')).not.toContain('second admin');
  });

  it('stops with a clear message when the credential is rejected', async () => {
    const site = createFakeSite({ unauthorized: true });

    const report = await seed(site);

    expect(report.ok).toBe(false);
    expect(report.steps).toHaveLength(1);
    expect(report.steps[0]?.detail).toContain('credential was rejected');
    expect(site.issues.size).toBe(0);
  });

  it('writes nothing on a dry run', async () => {
    const site = createFakeSite();

    const report = await seed(site, { dryRun: true });

    expect(site.writes).toEqual([]);
    expect(site.issues.size).toBe(0);
    expect(report.dryRun).toBe(true);
    expect(report.steps.some((step) => step.outcome === 'WOULD_CREATE')).toBe(true);
  });
});

describe('runSeeder output safety', () => {
  it('never carries the credential into the report, even when a server echoes it', async () => {
    const site = createFakeSite({ echoCredentialOn: '/rest/api/3/issueLink' });

    const report = await seed(site);
    const serialized = JSON.stringify(report);

    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain(credentials.basicAuth.reveal());
    expect(serialized).not.toContain(EMAIL);
    // The run continued: a dependency is the least important object here.
    expect(site.issues.size).toBe(plan.workItems.length + 1);
  });

  it('reads only the account id from the account, never the email it is returned with', async () => {
    const site = createFakeSite();

    const report = await seed(site);
    const serialized = JSON.stringify(report);

    expect(serialized).toContain(ACCOUNT);
    expect(serialized).not.toContain(EMAIL);
  });
});
