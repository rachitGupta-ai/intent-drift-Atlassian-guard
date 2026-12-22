/**
 * Property 24: Seed script idempotence (Req 21.3).
 *
 * Design statement: *for any* number of runs against the same site, the Seed_Script leaves
 * exactly one copy of each demo object.
 *
 * The seeder runs against an in-memory fake of the Jira and Confluence REST surface it uses. The
 * fake is deliberately literal about what the platform guarantees and nothing more: a project
 * key, a component name, and a page title are each unique and a duplicate create is refused;
 * work items and links are *not* unique, so a duplicate is only visible by counting them. That
 * asymmetry is what makes the property meaningful — a seeder that re-created a work item or a
 * link would pass a "the platform refused it" check and fail a "count the copies" one.
 *
 * Each case picks a run count N in 1..6 and, for every run after the first, one thing that
 * happens to the site beforehand:
 *
 * - `NONE`          — nothing; the common case of running `npm run seed` twice;
 * - `DROP_LEDGER`   — the project property is deleted, so objects can only be found by natural key;
 * - `SEARCH_LAG`    — JQL search returns nothing, as it does in the seconds after a create, so
 *                     objects can only be found through the ledger;
 * - `DRY_RUN`       — the run is a dry run and must write nothing.
 *
 * `DROP_LEDGER` and `SEARCH_LAG` are never combined in one run: with both indexes gone the seeder
 * has no way to find a work item and says so in a warning rather than guessing.
 *
 * After the last run the site must hold exactly one copy of each demo object, every run must
 * have succeeded, no run after the first may have created anything, and every real run must
 * report the same work item keys.
 *
 * `fetch` is replaced throughout and the credentials are fabricated: no request leaves the
 * machine.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { loadSeedCredentials } from './credentials';
import { SEED_LABEL, buildSeedPlan, markerLabel } from './plan';
import type { FetchLike } from './restClient';
import { createRestClient } from './restClient';
import { LEDGER_PROPERTY_KEY, runSeeder } from './seeder';
import type { SeedReport } from './seeder';

/** Every property in this file runs the plan's minimum of 100 cases. */
const RUNS = { numRuns: 100 } as const;

const SITE = 'https://idg-demo.atlassian.net';
const ACCOUNT = 'acc-5f2d';

const loaded = loadSeedCredentials({
  ATLASSIAN_SITE_URL: SITE,
  ATLASSIAN_EMAIL: 'demo.operator@example.com',
  ATLASSIAN_API_TOKEN: 'ATATT3xFfGF0planted-seeder-token-value-0123456789abcd',
});
if (!loaded.ok) {
  throw new Error('test credentials failed to load');
}
const credentials = loaded.credentials;

const plan = buildSeedPlan();

/* -------------------------------------------------------------------------- */
/* In-memory site                                                             */
/* -------------------------------------------------------------------------- */

interface SiteIssue {
  readonly id: string;
  readonly key: string;
  readonly labels: readonly string[];
  readonly links: { readonly type: string; readonly inward?: string; readonly outward?: string }[];
}

interface Site {
  fetchImpl: FetchLike;
  /** Every accepted write, as `METHOD path`; the JQL search is a POST but not a write. */
  writes: string[];
  readonly issues: SiteIssue[];
  readonly pages: Map<string, string>;
  readonly components: Map<string, string>;
  /** How many creates the platform refused as duplicates. A clean run provokes none. */
  refusedDuplicates: number;
  projectCreates: number;
  spaceCreates: number;
  ledger: unknown;
  searchLag: boolean;
}

const respond = (status: number, body: unknown): Response =>
  ({
    status,
    headers: { get: (): string | null => null },
    text: async (): Promise<string> => (body === null ? '' : JSON.stringify(body)),
  }) as unknown as Response;

const createSite = (): Site => {
  const issues: SiteIssue[] = [];
  const pages = new Map<string, string>();
  const components = new Map<string, string>();
  let projectExists = false;
  let spaceExists = false;
  let nextId = 10_000;
  let nextIssue = 1;

  const site: Site = {
    fetchImpl: async () => respond(500, null),
    writes: [],
    issues,
    pages,
    components,
    refusedDuplicates: 0,
    projectCreates: 0,
    spaceCreates: 0,
    ledger: null,
    searchLag: false,
  };

  const newId = (): string => {
    nextId += 1;
    return String(nextId);
  };

  const pageLinks = (id: string): unknown => ({
    base: `${SITE}/wiki`,
    webui: `/spaces/${plan.spaceKey}/pages/${id}`,
  });

  const ledgerPath = `/rest/api/3/project/${plan.projectKey}/properties/${LEDGER_PROPERTY_KEY}`;

  const fetchImpl: FetchLike = async (url, init) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const parsed = new URL(url);
    const path = parsed.pathname;
    const body =
      typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};

    if (method !== 'GET' && path !== '/rest/api/3/search/jql') {
      site.writes.push(`${method} ${path}`);
    }

    if (path === '/rest/api/3/myself') {
      return respond(200, { accountId: ACCOUNT });
    }

    if (path === `/rest/api/3/project/${plan.projectKey}`) {
      return projectExists ? respond(200, { key: plan.projectKey }) : respond(404, {});
    }

    if (path === '/rest/api/3/project' && method === 'POST') {
      if (projectExists) {
        site.refusedDuplicates += 1;
        return respond(400, { errors: { projectKey: 'That project key is already in use.' } });
      }
      projectExists = true;
      site.projectCreates += 1;
      return respond(201, { id: newId(), key: plan.projectKey });
    }

    if (path === ledgerPath) {
      if (method === 'PUT') {
        site.ledger = body;
        return respond(204, null);
      }
      return site.ledger === null
        ? respond(404, { message: 'Property not found' })
        : respond(200, { key: LEDGER_PROPERTY_KEY, value: site.ledger });
    }

    if (path === `/rest/api/3/project/${plan.projectKey}/components`) {
      return respond(
        200,
        [...components.entries()].map(([name, id]) => ({ id, name })),
      );
    }

    if (path === '/rest/api/3/component' && method === 'POST') {
      const name = String(body.name);
      if (components.has(name)) {
        site.refusedDuplicates += 1;
        return respond(400, { errors: { name: 'A component with this name already exists.' } });
      }
      const id = newId();
      components.set(name, id);
      return respond(201, { id, name });
    }

    if (path === '/rest/api/3/search/jql' && method === 'POST') {
      const found = site.searchLag ? [] : issues.filter((issue) => issue.labels.includes(SEED_LABEL));
      return respond(200, {
        issues: found.map((issue) => ({
          id: issue.id,
          key: issue.key,
          fields: { labels: issue.labels },
        })),
      });
    }

    if (path === '/rest/api/3/issue' && method === 'POST') {
      const fields = (body.fields ?? {}) as { labels?: string[] };
      const issue: SiteIssue = {
        id: newId(),
        key: `${plan.projectKey}-${nextIssue}`,
        labels: [...(fields.labels ?? [])],
        links: [],
      };
      nextIssue += 1;
      issues.push(issue);
      return respond(201, { id: issue.id, key: issue.key });
    }

    if (path === '/rest/api/3/issueLink' && method === 'POST') {
      const outward = String((body.outwardIssue as { key?: string } | undefined)?.key ?? '');
      const inward = String((body.inwardIssue as { key?: string } | undefined)?.key ?? '');
      issues.find((issue) => issue.key === outward)?.links.push({ type: 'Blocks', inward });
      issues.find((issue) => issue.key === inward)?.links.push({ type: 'Blocks', outward });
      return respond(201, null);
    }

    if (path.startsWith('/rest/api/3/issue/')) {
      const ref = decodeURIComponent(path.slice('/rest/api/3/issue/'.length));
      const issue = issues.find((entry) => entry.key === ref || entry.id === ref);
      return issue === undefined
        ? respond(404, {})
        : respond(200, {
            id: issue.id,
            key: issue.key,
            fields: {
              labels: issue.labels,
              issuelinks: issue.links.map((link) => ({
                type: { name: link.type },
                ...(link.inward === undefined ? {} : { inwardIssue: { key: link.inward } }),
                ...(link.outward === undefined ? {} : { outwardIssue: { key: link.outward } }),
              })),
            },
          });
    }

    if (path === `/wiki/rest/api/space/${plan.spaceKey}`) {
      return spaceExists ? respond(200, { key: plan.spaceKey }) : respond(404, {});
    }

    if (path === '/wiki/rest/api/space' && method === 'POST') {
      if (spaceExists) {
        site.refusedDuplicates += 1;
        return respond(400, { message: 'A space with this key already exists' });
      }
      spaceExists = true;
      site.spaceCreates += 1;
      return respond(200, { key: plan.spaceKey });
    }

    if (path === '/wiki/rest/api/content' && method === 'GET') {
      const title = parsed.searchParams.get('title') ?? '';
      const id = pages.get(title);
      return respond(200, {
        results: id === undefined ? [] : [{ id, title, _links: pageLinks(id) }],
      });
    }

    if (path === '/wiki/rest/api/content' && method === 'POST') {
      const title = String(body.title);
      if (pages.has(title)) {
        site.refusedDuplicates += 1;
        return respond(400, { message: 'A page with this title already exists' });
      }
      const id = newId();
      pages.set(title, id);
      return respond(200, { id, title, _links: pageLinks(id) });
    }

    if (path.startsWith('/wiki/rest/api/content/')) {
      const id = path.slice('/wiki/rest/api/content/'.length);
      const title = [...pages.entries()].find(([, pageId]) => pageId === id)?.[0];
      return title === undefined
        ? respond(404, {})
        : respond(200, { id, title, _links: pageLinks(id) });
    }

    // Anything else (the Administrators role, for one) is simply not available on this site.
    return respond(404, { message: `unhandled ${method} ${path}` });
  };

  site.fetchImpl = fetchImpl;
  return site;
};

/* -------------------------------------------------------------------------- */
/* Runs                                                                       */
/* -------------------------------------------------------------------------- */

/** What happens to the site before a run after the first. */
type Interference = 'NONE' | 'DROP_LEDGER' | 'SEARCH_LAG' | 'DRY_RUN';

const INTERFERENCES: readonly Interference[] = ['NONE', 'DROP_LEDGER', 'SEARCH_LAG', 'DRY_RUN'];

/** One entry per run after the first; the run count is therefore `1 + length`, in 1..6. */
const interferencesArb = (): fc.Arbitrary<Interference[]> =>
  fc.array(fc.constantFrom(...INTERFERENCES), { minLength: 0, maxLength: 5 });

interface RunRecord {
  readonly report: SeedReport;
  readonly interference: Interference | 'FIRST';
  /** Writes the site accepted during this run only. */
  readonly writes: readonly string[];
}

const runOnce = async (
  site: Site,
  interference: Interference | 'FIRST',
): Promise<RunRecord> => {
  site.searchLag = interference === 'SEARCH_LAG';
  if (interference === 'DROP_LEDGER') {
    site.ledger = null;
  }
  site.writes = [];

  // A fresh client every run, as a second `npm run seed` would be: nothing is carried in memory.
  const client = createRestClient({
    credentials,
    fetchImpl: site.fetchImpl,
    sleep: async () => undefined,
    maxAttempts: 2,
  });
  const report = await runSeeder({
    client,
    plan,
    ...(interference === 'DRY_RUN' ? { dryRun: true } : {}),
  });

  return { report, interference, writes: [...site.writes] };
};

const runAll = async (interferences: readonly Interference[]): Promise<{ site: Site; runs: RunRecord[] }> => {
  const site = createSite();
  const runs: RunRecord[] = [await runOnce(site, 'FIRST')];
  for (const interference of interferences) {
    runs.push(await runOnce(site, interference));
  }
  return { site, runs };
};

const expectedIssueMarkers = [plan.epic.marker, ...plan.workItems.map((item) => item.marker)];

/** Writes that create an object, as opposed to the ledger bookkeeping a re-index may rewrite. */
const isObjectCreate = (write: string): boolean => write.startsWith('POST');

/* -------------------------------------------------------------------------- */
/* Property                                                                   */
/* -------------------------------------------------------------------------- */

describe('Property 24: Seed script idempotence', () => {
  // Feature: intent-drift-guard, Property 24: Seed script idempotence
  // **Validates: Requirements 21.3**
  it('leaves exactly one copy of each demo object after any number of runs', async () => {
    await fc.assert(
      fc.asyncProperty(interferencesArb(), async (interferences) => {
        const { site, runs } = await runAll(interferences);

        // Every run succeeded: a conflict or an error is not an acceptable way to be idempotent.
        for (const run of runs) {
          expect(run.report.ok).toBe(true);
        }

        // The platform never had to refuse a duplicate: the seeder looked before it wrote.
        expect(site.refusedDuplicates).toBe(0);
        expect(site.projectCreates).toBe(1);
        expect(site.spaceCreates).toBe(1);

        // Exactly one work item per marker, and nothing else carries the seed label.
        for (const marker of expectedIssueMarkers) {
          expect(
            site.issues.filter((issue) => issue.labels.includes(markerLabel(marker))),
          ).toHaveLength(1);
        }
        expect(site.issues).toHaveLength(expectedIssueMarkers.length);
        expect(new Set(site.issues.map((issue) => issue.key)).size).toBe(site.issues.length);

        // Exactly one component per team and one page per spec.
        expect([...site.components.keys()].sort()).toEqual(
          plan.components.map((component) => component.name).sort(),
        );
        expect([...site.pages.keys()].sort()).toEqual(plan.pages.map((page) => page.title).sort());

        // Exactly one `Blocks` link per planned dependency, counted from the blocker's side.
        const keyByMarker = runs[0]?.report.workItemKeys ?? {};
        for (const dependency of plan.dependencies) {
          const blocker = site.issues.find(
            (issue) => issue.key === keyByMarker[dependency.blockerMarker],
          );
          const blockedKey = keyByMarker[dependency.blockedMarker];
          const copies = (blocker?.links ?? []).filter(
            (link) => link.type === 'Blocks' && link.inward === blockedKey,
          );
          expect(copies).toHaveLength(1);
        }
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 24: Seed script idempotence
  // **Validates: Requirements 21.3**
  it('creates nothing on any run after the first, and reports the same work item keys', async () => {
    await fc.assert(
      fc.asyncProperty(interferencesArb(), async (interferences) => {
        const { runs } = await runAll(interferences);
        const [first, ...rest] = runs;

        expect(first?.report.steps.some((step) => step.outcome === 'CREATED')).toBe(true);

        for (const run of rest) {
          expect(run.report.steps.filter((step) => step.outcome === 'CREATED')).toEqual([]);
          expect(run.writes.filter(isObjectCreate)).toEqual([]);

          if (run.interference === 'DRY_RUN') {
            // A dry run reads and reports; it does not write anything, the ledger included.
            expect(run.writes).toEqual([]);
          } else {
            expect(run.report.workItemKeys).toEqual(first?.report.workItemKeys);
          }
        }
      }),
      RUNS,
    );
  });
});
