/**
 * Makes the plan exist on a site, exactly once (Req 21.1, 21.2, 21.3).
 *
 * ## How idempotence works
 *
 * Req 21.3 asks that any number of runs leave one copy of each object. Three mechanisms, tried in
 * order, deliver that:
 *
 * **1. A ledger on the project.** The first thing the seeder does after finding or creating the
 * project is read a Jira *project property*, {@link LEDGER_PROPERTY_KEY}, holding a map from
 * stable marker to the object that marker created. A project property is an exact key/value read
 * — no search index, so no indexing lag — which is what makes a second run moments after the
 * first still find everything. Every entry is verified before it is trusted: an object deleted by
 * hand is re-created rather than reported as reused.
 *
 * **2. A natural key on the site.** When the ledger has no entry — a first run, or a ledger
 * someone deleted — the seeder looks the object up by the key the platform itself enforces or
 * indexes: a project by key, a component by name, a Confluence page by title (unique per space),
 * a work item by its marker *label* (exact in JQL, unlike a summary, which only matches fuzzily).
 *
 * **3. A conflict read as success.** If a create loses a race — two runs at once, or a previous
 * run that created the object and then failed before writing the ledger — the platform answers
 * with a title or name conflict. That is read as "already seeded" and followed by a re-read,
 * exactly as `confluenceClient.appendDecisionLogEntry` treats a duplicate Decision_Log entry.
 * Exactly one copy exists either way, which is what the requirement asks for; treating it as a
 * failure would be both wrong and alarming.
 *
 * ## Order
 *
 * Confluence pages are created **before** the work items, because a work item's description
 * carries its spec pages' URLs as text — that is how `extractConfluenceRefs` finds them, so a
 * page created afterwards would never be linked. Everything else follows the dependency order:
 * project, ledger, components, space, pages, epic, work items, links.
 *
 * ## Degradation
 *
 * Nothing here aborts the run. Confluence may be absent (a Jira-only install is supported, and
 * scene 5 is partly *about* that); the `parent` field may be refused by a project template, in
 * which case the epic link is dropped and the work item is still created; the Administrators role
 * may not be readable. Each one becomes a warning in the report, and the scenarios that do not
 * depend on it still work.
 */

import type { RestClient, RestFailure, RestOutcome } from './restClient';
import { isFailure } from './restClient';
import type { SeedComponent, SeedPage, SeedPlan, SeedWorkItem } from './plan';
import {
  SEED_LABEL,
  markerLabel,
  renderPageStorage,
  renderSpaceHomeStorage,
  renderWorkItemDescription,
} from './plan';

/* -------------------------------------------------------------------------- */
/* Ledger                                                                     */
/* -------------------------------------------------------------------------- */

/** The Jira project property the ledger lives in. */
export const LEDGER_PROPERTY_KEY = 'idg-seed.ledger';
export const LEDGER_VERSION = 1;

export const LEDGER_KINDS = ['SPACE', 'PAGE', 'COMPONENT', 'ISSUE', 'LINK'] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];

/** One seeded object, as the ledger remembers it. Nothing sensitive goes in here. */
export interface LedgerEntry {
  readonly kind: LedgerKind;
  /** Platform id: issue id, page id, component id, or `created` for a link. */
  readonly id: string;
  /** Jira issue key, for an issue. */
  readonly key?: string;
  /** Absolute URL, for a page. */
  readonly url?: string;
}

export interface SeedLedger {
  readonly version: number;
  readonly objects: Readonly<Record<string, LedgerEntry>>;
}

const emptyLedger = (): SeedLedger => ({ version: LEDGER_VERSION, objects: {} });

/** Parses a project property value, tolerating anything a hand edit might have left behind. */
export const parseLedger = (raw: unknown): SeedLedger => {
  if (raw === null || typeof raw !== 'object') {
    return emptyLedger();
  }
  const candidate = raw as { version?: unknown; objects?: unknown };
  if (candidate.objects === null || typeof candidate.objects !== 'object') {
    return emptyLedger();
  }

  const objects: Record<string, LedgerEntry> = {};
  for (const [marker, value] of Object.entries(candidate.objects as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') {
      continue;
    }
    const entry = value as { kind?: unknown; id?: unknown; key?: unknown; url?: unknown };
    if (
      typeof entry.id !== 'string' ||
      typeof entry.kind !== 'string' ||
      !(LEDGER_KINDS as readonly string[]).includes(entry.kind)
    ) {
      continue;
    }
    objects[marker] = {
      kind: entry.kind as LedgerKind,
      id: entry.id,
      ...(typeof entry.key === 'string' ? { key: entry.key } : {}),
      ...(typeof entry.url === 'string' ? { url: entry.url } : {}),
    };
  }

  return {
    version: typeof candidate.version === 'number' ? candidate.version : LEDGER_VERSION,
    objects,
  };
};

/* -------------------------------------------------------------------------- */
/* Report                                                                     */
/* -------------------------------------------------------------------------- */

export const SEED_OUTCOMES = ['CREATED', 'REUSED', 'WOULD_CREATE', 'SKIPPED', 'FAILED'] as const;
export type SeedOutcome = (typeof SEED_OUTCOMES)[number];

/** One line of the run report. */
export interface SeedStep {
  readonly kind: LedgerKind | 'PROJECT' | 'LEDGER' | 'ADMINS';
  readonly marker: string;
  /** Human label: a summary, a page title, a component name. */
  readonly label: string;
  readonly outcome: SeedOutcome;
  readonly key?: string;
  readonly url?: string;
  /** Scrubbed explanation for a FAILED or SKIPPED step. */
  readonly detail?: string;
}

export interface SeedReport {
  readonly projectKey: string;
  readonly spaceKey: string;
  readonly dryRun: boolean;
  readonly steps: readonly SeedStep[];
  /** Marker → Jira issue key, for every work item that exists. Drives fixture generation. */
  readonly workItemKeys: Readonly<Record<string, string>>;
  /** Account ids of the project administrators, when readable. Never emails (Req 22.4). */
  readonly projectAdminAccountIds: readonly string[];
  readonly warnings: readonly string[];
  /** True when every step the run attempted succeeded. */
  readonly ok: boolean;
}

/* -------------------------------------------------------------------------- */
/* Jira and Confluence response shapes                                        */
/* -------------------------------------------------------------------------- */

interface Myself {
  accountId?: unknown;
}

interface ProjectResponse {
  id?: unknown;
  key?: unknown;
}

interface ComponentsResponse {
  id?: unknown;
  name?: unknown;
}

interface IssueResponse {
  id?: unknown;
  key?: unknown;
  fields?: { summary?: unknown; labels?: unknown; issuelinks?: unknown };
}

interface SearchResponse {
  issues?: unknown;
}

interface ContentResponse {
  id?: unknown;
  title?: unknown;
  _links?: { base?: unknown; webui?: unknown };
}

interface ContentSearchResponse {
  results?: unknown;
}

interface RoleListResponse {
  [roleName: string]: unknown;
}

interface RoleDetailResponse {
  actors?: unknown;
}

const asString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

const asId = (value: unknown): string | null =>
  asString(value) ?? (typeof value === 'number' ? String(value) : null);

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/* -------------------------------------------------------------------------- */
/* Seeder                                                                     */
/* -------------------------------------------------------------------------- */

export interface SeederDeps {
  readonly client: RestClient;
  readonly plan: SeedPlan;
  readonly dryRun?: boolean;
  /** When true, read everything and write nothing — not even the ledger. */
  readonly fixturesOnly?: boolean;
}

/** Shorthand for "the operation returned nothing usable, and here is the one-line reason". */
const reasonOf = (failure: RestFailure): string =>
  `${failure.code}${failure.status === null ? '' : ` (${failure.status})`}${
    failure.detail.length > 0 ? `: ${failure.detail}` : ''
  }`;

export const runSeeder = async (deps: SeederDeps): Promise<SeedReport> => {
  const { client, plan } = deps;
  const dryRun = deps.dryRun === true || deps.fixturesOnly === true;
  const readOnly = deps.fixturesOnly === true;

  const steps: SeedStep[] = [];
  const warnings: string[] = [];
  const workItemKeys: Record<string, string> = {};
  let ledger = emptyLedger();
  let ledgerDirty = false;

  const record = (step: SeedStep): void => {
    steps.push(step);
  };

  const remember = (marker: string, entry: LedgerEntry): void => {
    ledger = { version: ledger.version, objects: { ...ledger.objects, [marker]: entry } };
    ledgerDirty = true;
  };

  /* ---------------------------------------------------------------------- */
  /* Account                                                               */
  /* ---------------------------------------------------------------------- */

  // Only the account id is read. The same response carries the account's email address, which
  // is personal data and is deliberately not read, not stored, and not reported (Req 22.4).
  const myself = await client.send<Myself>({
    product: 'JIRA',
    method: 'GET',
    path: '/rest/api/3/myself',
  });

  if (isFailure(myself)) {
    record({
      kind: 'PROJECT',
      marker: 'account',
      label: 'authenticated account',
      outcome: 'FAILED',
      detail:
        myself.code === 'UNAUTHORIZED'
          ? `the credential was rejected (${myself.status ?? 401}). Check the account email and that the API token is current.`
          : reasonOf(myself),
    });
    return {
      projectKey: plan.projectKey,
      spaceKey: plan.spaceKey,
      dryRun,
      steps,
      workItemKeys,
      projectAdminAccountIds: [],
      warnings,
      ok: false,
    };
  }

  const accountId = asString(myself.data.accountId);
  if (accountId === null) {
    warnings.push(
      'The site did not report an account id, so the project lead cannot be set explicitly.',
    );
  }
  record({
    kind: 'PROJECT',
    marker: 'account',
    label: 'authenticated account',
    outcome: 'REUSED',
    detail: accountId === null ? undefined : `accountId ${accountId}`,
  });

  /* ---------------------------------------------------------------------- */
  /* Project                                                               */
  /* ---------------------------------------------------------------------- */

  const existingProject = await client.send<ProjectResponse>({
    product: 'JIRA',
    method: 'GET',
    path: `/rest/api/3/project/${encodeURIComponent(plan.projectKey)}`,
    tolerate: [404],
  });

  let projectExists = !isFailure(existingProject);

  if (isFailure(existingProject) && existingProject.code !== 'NOT_FOUND') {
    record({
      kind: 'PROJECT',
      marker: 'project',
      label: plan.projectKey,
      outcome: 'FAILED',
      detail: reasonOf(existingProject),
    });
    return {
      projectKey: plan.projectKey,
      spaceKey: plan.spaceKey,
      dryRun,
      steps,
      workItemKeys,
      projectAdminAccountIds: [],
      warnings,
      ok: false,
    };
  }

  if (projectExists) {
    record({
      kind: 'PROJECT',
      marker: 'project',
      label: `${plan.projectKey} — ${plan.projectName}`,
      outcome: 'REUSED',
    });
  } else if (dryRun) {
    record({
      kind: 'PROJECT',
      marker: 'project',
      label: `${plan.projectKey} — ${plan.projectName}`,
      outcome: 'WOULD_CREATE',
    });
  } else {
    const created = await client.send<ProjectResponse>({
      product: 'JIRA',
      method: 'POST',
      path: '/rest/api/3/project',
      body: {
        key: plan.projectKey,
        name: plan.projectName,
        description: plan.projectDescription,
        projectTypeKey: plan.projectTypeKey,
        projectTemplateKey: plan.projectTemplateKey,
        assigneeType: 'PROJECT_LEAD',
        ...(accountId === null ? {} : { leadAccountId: accountId }),
      },
    });

    if (!isFailure(created)) {
      projectExists = true;
      record({
        kind: 'PROJECT',
        marker: 'project',
        label: `${plan.projectKey} — ${plan.projectName}`,
        outcome: 'CREATED',
      });
    } else if (created.code === 'CONFLICT') {
      // Another run got there first between our read and our write.
      projectExists = true;
      record({
        kind: 'PROJECT',
        marker: 'project',
        label: plan.projectKey,
        outcome: 'REUSED',
        detail: 'the key was already taken, so the project already exists',
      });
    } else {
      record({
        kind: 'PROJECT',
        marker: 'project',
        label: plan.projectKey,
        outcome: 'FAILED',
        detail: reasonOf(created),
      });
      return {
        projectKey: plan.projectKey,
        spaceKey: plan.spaceKey,
        dryRun,
        steps,
        workItemKeys,
        projectAdminAccountIds: [],
        warnings,
        ok: false,
      };
    }
  }

  if (!projectExists) {
    // Dry run against a site with no project: everything below would be a create, and reporting
    // each one individually says nothing the project line has not already said.
    record({
      kind: 'LEDGER',
      marker: 'ledger',
      label: LEDGER_PROPERTY_KEY,
      outcome: 'SKIPPED',
      detail: 'the project does not exist yet',
    });
    return {
      projectKey: plan.projectKey,
      spaceKey: plan.spaceKey,
      dryRun,
      steps,
      workItemKeys,
      projectAdminAccountIds: [],
      warnings,
      ok: true,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Ledger                                                                */
  /* ---------------------------------------------------------------------- */

  const ledgerRead = await client.send<{ value?: unknown }>({
    product: 'JIRA',
    method: 'GET',
    path: `/rest/api/3/project/${encodeURIComponent(plan.projectKey)}/properties/${encodeURIComponent(LEDGER_PROPERTY_KEY)}`,
    tolerate: [404],
  });

  if (!isFailure(ledgerRead)) {
    ledger = parseLedger(ledgerRead.data.value);
    record({
      kind: 'LEDGER',
      marker: 'ledger',
      label: LEDGER_PROPERTY_KEY,
      outcome: 'REUSED',
      detail: `${Object.keys(ledger.objects).length} object(s) recorded`,
    });
  } else {
    record({
      kind: 'LEDGER',
      marker: 'ledger',
      label: LEDGER_PROPERTY_KEY,
      outcome: ledgerRead.code === 'NOT_FOUND' ? 'SKIPPED' : 'FAILED',
      detail:
        ledgerRead.code === 'NOT_FOUND'
          ? 'no ledger yet; objects will be found by their natural keys'
          : reasonOf(ledgerRead),
    });
    if (ledgerRead.code !== 'NOT_FOUND') {
      warnings.push(
        `The seed ledger could not be read (${ledgerRead.code}). Objects are still matched by their natural keys, so nothing will be duplicated.`,
      );
    }
  }

  const persistLedger = async (): Promise<void> => {
    if (!ledgerDirty || dryRun || readOnly) {
      return;
    }
    const written = await client.send<unknown>({
      product: 'JIRA',
      method: 'PUT',
      path: `/rest/api/3/project/${encodeURIComponent(plan.projectKey)}/properties/${encodeURIComponent(LEDGER_PROPERTY_KEY)}`,
      body: ledger,
    });
    if (isFailure(written)) {
      warnings.push(
        `The seed ledger could not be saved (${written.code}). The next run will fall back to natural-key lookups, which is slower but still creates nothing twice.`,
      );
      return;
    }
    ledgerDirty = false;
  };

  /* ---------------------------------------------------------------------- */
  /* Components (team stand-ins)                                           */
  /* ---------------------------------------------------------------------- */

  const componentIdsByMarker: Record<string, string> = {};

  const existingComponents = await client.send<readonly ComponentsResponse[]>({
    product: 'JIRA',
    method: 'GET',
    path: `/rest/api/3/project/${encodeURIComponent(plan.projectKey)}/components`,
    tolerate: [404],
  });

  const componentIdByName = new Map<string, string>();
  if (!isFailure(existingComponents)) {
    for (const entry of asArray(existingComponents.data)) {
      const component = entry as ComponentsResponse;
      const name = asString(component.name);
      const id = asId(component.id);
      if (name !== null && id !== null) {
        componentIdByName.set(name, id);
      }
    }
  }

  const ensureComponent = async (component: SeedComponent): Promise<void> => {
    const known = componentIdByName.get(component.name);
    if (known !== undefined) {
      componentIdsByMarker[component.marker] = known;
      remember(component.marker, { kind: 'COMPONENT', id: known });
      record({
        kind: 'COMPONENT',
        marker: component.marker,
        label: component.name,
        outcome: 'REUSED',
      });
      return;
    }

    if (dryRun) {
      record({
        kind: 'COMPONENT',
        marker: component.marker,
        label: component.name,
        outcome: 'WOULD_CREATE',
      });
      return;
    }

    const created = await client.send<ComponentsResponse>({
      product: 'JIRA',
      method: 'POST',
      path: '/rest/api/3/component',
      body: {
        name: component.name,
        description: component.description,
        project: plan.projectKey,
        assigneeType: 'PROJECT_DEFAULT',
      },
    });

    if (!isFailure(created)) {
      const id = asId(created.data.id) ?? component.name;
      componentIdsByMarker[component.marker] = id;
      componentIdByName.set(component.name, id);
      remember(component.marker, { kind: 'COMPONENT', id });
      record({
        kind: 'COMPONENT',
        marker: component.marker,
        label: component.name,
        outcome: 'CREATED',
      });
      return;
    }

    if (created.code === 'CONFLICT') {
      // A component name is unique per project, so a conflict is the platform telling us it is
      // already there. Treated as reused, like a Decision_Log entry that loses its create race.
      componentIdByName.set(component.name, component.name);
      componentIdsByMarker[component.marker] = component.name;
      record({
        kind: 'COMPONENT',
        marker: component.marker,
        label: component.name,
        outcome: 'REUSED',
        detail: 'the name was already taken, so the component already exists',
      });
      return;
    }

    warnings.push(
      `Component '${component.name}' could not be created (${created.code}). The work items it owns are still seeded, without a component.`,
    );
    record({
      kind: 'COMPONENT',
      marker: component.marker,
      label: component.name,
      outcome: 'FAILED',
      detail: reasonOf(created),
    });
  };

  for (const component of plan.components) {
    await ensureComponent(component);
  }

  /* ---------------------------------------------------------------------- */
  /* Confluence space and spec pages                                       */
  /* ---------------------------------------------------------------------- */

  const pageUrls: Record<string, string> = {};

  const absoluteUrl = (content: ContentResponse): string | null => {
    const webui = asString(content._links?.webui);
    if (webui === null) {
      return null;
    }
    const base = asString(content._links?.base);
    return base === null ? `${client.siteBaseUrl}/wiki${webui}` : `${base}${webui}`;
  };

  /** A title search that ran: either it matched a page, or the space genuinely has none. */
  type PageLookup =
    | { readonly ok: true; readonly page: ContentResponse | null }
    | { readonly ok: false; readonly failure: RestFailure };

  const findPageByTitle = async (title: string): Promise<PageLookup> => {
    const found = await client.send<ContentSearchResponse>({
      product: 'CONFLUENCE',
      method: 'GET',
      path: `/wiki/rest/api/content?type=page&spaceKey=${encodeURIComponent(plan.spaceKey)}&title=${encodeURIComponent(title)}&expand=version,space&limit=1`,
      tolerate: [404],
    });
    if (isFailure(found)) {
      // A 404 from the search endpoint means the search ran and matched nothing.
      return found.code === 'NOT_FOUND'
        ? { ok: true, page: null }
        : { ok: false, failure: found };
    }
    const results = asArray(found.data.results);
    return { ok: true, page: results.length === 0 ? null : (results[0] as ContentResponse) };
  };

  const ensureSpace = async (): Promise<boolean> => {
    const existing = await client.send<{ key?: unknown }>({
      product: 'CONFLUENCE',
      method: 'GET',
      path: `/wiki/rest/api/space/${encodeURIComponent(plan.spaceKey)}`,
      tolerate: [404],
    });

    if (!isFailure(existing)) {
      remember('space', { kind: 'SPACE', id: plan.spaceKey });
      record({ kind: 'SPACE', marker: 'space', label: plan.spaceKey, outcome: 'REUSED' });
      return true;
    }

    if (existing.code === 'PRODUCT_ABSENT' || client.isConfluenceAbsent()) {
      warnings.push(
        'Confluence is not reachable on this site, so the spec pages are not seeded. Jira scenarios still work, and scene 5 shows the same partial-context report for a different reason (MISSING_SCOPE rather than NO_PERMISSION).',
      );
      record({
        kind: 'SPACE',
        marker: 'space',
        label: plan.spaceKey,
        outcome: 'SKIPPED',
        detail: 'Confluence is not reachable for this account',
      });
      return false;
    }

    if (existing.code !== 'NOT_FOUND') {
      warnings.push(`The Confluence space could not be read (${existing.code}).`);
      record({
        kind: 'SPACE',
        marker: 'space',
        label: plan.spaceKey,
        outcome: 'FAILED',
        detail: reasonOf(existing),
      });
      return false;
    }

    if (dryRun) {
      record({ kind: 'SPACE', marker: 'space', label: plan.spaceKey, outcome: 'WOULD_CREATE' });
      return false;
    }

    const created = await client.send<{ key?: unknown }>({
      product: 'CONFLUENCE',
      method: 'POST',
      path: '/wiki/rest/api/space',
      body: {
        key: plan.spaceKey,
        name: plan.spaceName,
        description: {
          plain: { value: plan.spaceDescription, representation: 'plain' },
        },
        homepage: {
          value: renderSpaceHomeStorage(plan),
          representation: 'storage',
        },
      },
    });

    if (!isFailure(created)) {
      remember('space', { kind: 'SPACE', id: plan.spaceKey });
      record({ kind: 'SPACE', marker: 'space', label: plan.spaceKey, outcome: 'CREATED' });
      return true;
    }

    if (created.code === 'CONFLICT') {
      record({
        kind: 'SPACE',
        marker: 'space',
        label: plan.spaceKey,
        outcome: 'REUSED',
        detail: 'the key was already taken, so the space already exists',
      });
      return true;
    }

    warnings.push(
      `The Confluence space '${plan.spaceKey}' could not be created (${created.code}). Spec pages are skipped; every work item is still seeded, without linked pages.`,
    );
    record({
      kind: 'SPACE',
      marker: 'space',
      label: plan.spaceKey,
      outcome: 'FAILED',
      detail: reasonOf(created),
    });
    return false;
  };

  const ensurePage = async (page: SeedPage): Promise<void> => {
    const ledgerEntry = ledger.objects[page.marker];

    if (ledgerEntry?.kind === 'PAGE') {
      // Verified rather than trusted: a page deleted by hand must be re-created.
      const verified = await client.send<ContentResponse>({
        product: 'CONFLUENCE',
        method: 'GET',
        path: `/wiki/rest/api/content/${encodeURIComponent(ledgerEntry.id)}?expand=version,space`,
        tolerate: [404],
      });
      if (!isFailure(verified)) {
        const url = absoluteUrl(verified.data) ?? ledgerEntry.url;
        if (url !== undefined && url.length > 0) {
          pageUrls[page.marker] = url;
        }
        record({
          kind: 'PAGE',
          marker: page.marker,
          label: page.title,
          outcome: 'REUSED',
          ...(pageUrls[page.marker] === undefined ? {} : { url: pageUrls[page.marker] }),
        });
        return;
      }
    }

    const found = await findPageByTitle(page.title);

    if (!found.ok) {
      record({
        kind: 'PAGE',
        marker: page.marker,
        label: page.title,
        outcome: 'FAILED',
        detail: reasonOf(found.failure),
      });
      return;
    }

    if (found.page !== null) {
      const id = asId(found.page.id);
      const url = absoluteUrl(found.page);
      if (url !== null) {
        pageUrls[page.marker] = url;
      }
      if (id !== null) {
        remember(page.marker, { kind: 'PAGE', id, ...(url === null ? {} : { url }) });
      }
      record({
        kind: 'PAGE',
        marker: page.marker,
        label: page.title,
        outcome: 'REUSED',
        ...(url === null ? {} : { url }),
      });
      return;
    }

    if (dryRun) {
      record({ kind: 'PAGE', marker: page.marker, label: page.title, outcome: 'WOULD_CREATE' });
      return;
    }

    const created = await client.send<ContentResponse>({
      product: 'CONFLUENCE',
      method: 'POST',
      path: '/wiki/rest/api/content',
      body: {
        type: 'page',
        title: page.title,
        space: { key: plan.spaceKey },
        body: { storage: { value: renderPageStorage(page), representation: 'storage' } },
      },
    });

    if (!isFailure(created)) {
      const id = asId(created.data.id);
      const url = absoluteUrl(created.data);
      if (url !== null) {
        pageUrls[page.marker] = url;
      }
      if (id !== null) {
        remember(page.marker, { kind: 'PAGE', id, ...(url === null ? {} : { url }) });
      }
      record({
        kind: 'PAGE',
        marker: page.marker,
        label: page.title,
        outcome: 'CREATED',
        ...(url === null ? {} : { url }),
      });
      return;
    }

    if (created.code === 'CONFLICT') {
      // A title is unique per space, so the loser of a create race re-reads and reuses.
      const reread = await findPageByTitle(page.title);
      if (reread.ok && reread.page !== null) {
        const url = absoluteUrl(reread.page);
        const id = asId(reread.page.id);
        if (url !== null) {
          pageUrls[page.marker] = url;
        }
        if (id !== null) {
          remember(page.marker, { kind: 'PAGE', id, ...(url === null ? {} : { url }) });
        }
        record({
          kind: 'PAGE',
          marker: page.marker,
          label: page.title,
          outcome: 'REUSED',
          detail: 'the title was already taken, so the page already exists',
          ...(url === null ? {} : { url }),
        });
        return;
      }
    }

    warnings.push(`Page '${page.title}' could not be created (${created.code}).`);
    record({
      kind: 'PAGE',
      marker: page.marker,
      label: page.title,
      outcome: 'FAILED',
      detail: reasonOf(created),
    });
  };

  const spaceReady = await ensureSpace();
  if (spaceReady) {
    for (const page of plan.pages) {
      await ensurePage(page);
    }
  } else {
    for (const page of plan.pages) {
      record({
        kind: 'PAGE',
        marker: page.marker,
        label: page.title,
        outcome: 'SKIPPED',
        detail: 'the space is not available',
      });
    }
  }

  await persistLedger();

  /* ---------------------------------------------------------------------- */
  /* Work items                                                            */
  /* ---------------------------------------------------------------------- */

  /**
   * Work items already on the site, indexed by their marker label.
   *
   * One JQL query, matching the shared seed label exactly. Labels are the right natural key here:
   * `summary ~ "..."` is a text match and could answer with a different work item, while
   * `labels = "idg-seed"` is exact. The ledger is still checked first, because a search index can
   * lag a create by seconds and two runs in quick succession must not duplicate anything.
   */
  const searchSeededIssues = async (): Promise<Map<string, { id: string; key: string }>> => {
    const byMarker = new Map<string, { id: string; key: string }>();
    const jql = `project = "${plan.projectKey}" AND labels = "${SEED_LABEL}" ORDER BY created ASC`;

    const search = await client.send<SearchResponse>({
      product: 'JIRA',
      method: 'POST',
      path: '/rest/api/3/search/jql',
      body: { jql, fields: ['summary', 'labels'], maxResults: 100 },
      tolerate: [400, 404, 410],
    });

    const data = isFailure(search)
      ? // Older sites only expose the GET form; newer ones only the POST form.
        await client.send<SearchResponse>({
          product: 'JIRA',
          method: 'GET',
          path: `/rest/api/3/search?jql=${encodeURIComponent(jql)}&fields=summary,labels&maxResults=100`,
          tolerate: [400, 404, 410],
        })
      : search;

    if (isFailure(data)) {
      warnings.push(
        `Existing demo work items could not be searched (${data.code}), so the ledger is the only index this run has. If the ledger is also missing, re-running may create a second copy.`,
      );
      return byMarker;
    }

    for (const entry of asArray(data.data.issues)) {
      const issue = entry as IssueResponse;
      const key = asString(issue.key);
      const id = asId(issue.id) ?? key;
      if (key === null || id === null) {
        continue;
      }
      for (const label of asArray(issue.fields?.labels)) {
        if (typeof label === 'string' && label.startsWith(`${SEED_LABEL}-`)) {
          byMarker.set(label, { id, key });
        }
      }
    }

    return byMarker;
  };

  const seededIssues = await searchSeededIssues();

  const verifyIssue = async (idOrKey: string): Promise<IssueResponse | null> => {
    const read = await client.send<IssueResponse>({
      product: 'JIRA',
      method: 'GET',
      path: `/rest/api/3/issue/${encodeURIComponent(idOrKey)}?fields=summary,labels,issuelinks`,
      tolerate: [404],
    });
    return isFailure(read) ? null : read.data;
  };

  const createIssue = async (
    item: SeedWorkItem,
    epicKey: string | null,
  ): Promise<RestOutcome<IssueResponse>> => {
    const description = renderWorkItemDescription(item, pageUrls);
    const componentId =
      item.componentMarker === undefined ? undefined : componentIdsByMarker[item.componentMarker];

    const fields: Record<string, unknown> = {
      project: { key: plan.projectKey },
      summary: item.summary,
      issuetype: { name: item.issueType },
      labels: [SEED_LABEL, markerLabel(item.marker)],
      ...(description === null ? {} : { description }),
      ...(componentId === undefined ? {} : { components: [{ id: componentId }] }),
      ...(epicKey === null || item.issueType === 'Epic' ? {} : { parent: { key: epicKey } }),
    };

    const created = await client.send<IssueResponse>({
      product: 'JIRA',
      method: 'POST',
      path: '/rest/api/3/issue',
      body: { fields },
    });

    if (!isFailure(created) || created.code !== 'REJECTED') {
      return created;
    }

    // Some project templates refuse `parent` or `components` on create. Dropping the optional
    // fields and retrying is better than losing the work item: a child without an epic link
    // still carries its own criteria and declared areas, which is what the scenarios score.
    if (fields.parent === undefined && fields.components === undefined) {
      return created;
    }

    delete fields.parent;
    delete fields.components;
    warnings.push(
      `Jira refused the epic link or component on '${item.summary}', so it was created without them. The scenario still works; the parent-epic source will be reported as empty rather than omitted.`,
    );

    return client.send<IssueResponse>({
      product: 'JIRA',
      method: 'POST',
      path: '/rest/api/3/issue',
      body: { fields },
    });
  };

  const ensureWorkItem = async (item: SeedWorkItem, epicKey: string | null): Promise<string | null> => {
    const label = markerLabel(item.marker);
    const ledgerEntry = ledger.objects[item.marker];

    if (ledgerEntry?.kind === 'ISSUE') {
      const verified = await verifyIssue(ledgerEntry.key ?? ledgerEntry.id);
      const key = verified === null ? null : asString(verified.key);
      if (key !== null) {
        workItemKeys[item.marker] = key;
        record({ kind: 'ISSUE', marker: item.marker, label: item.summary, outcome: 'REUSED', key });
        return key;
      }
    }

    const found = seededIssues.get(label);
    if (found !== undefined) {
      workItemKeys[item.marker] = found.key;
      remember(item.marker, { kind: 'ISSUE', id: found.id, key: found.key });
      record({
        kind: 'ISSUE',
        marker: item.marker,
        label: item.summary,
        outcome: 'REUSED',
        key: found.key,
      });
      return found.key;
    }

    if (dryRun) {
      record({ kind: 'ISSUE', marker: item.marker, label: item.summary, outcome: 'WOULD_CREATE' });
      return null;
    }

    const created = await createIssue(item, epicKey);
    if (isFailure(created)) {
      record({
        kind: 'ISSUE',
        marker: item.marker,
        label: item.summary,
        outcome: 'FAILED',
        detail: reasonOf(created),
      });
      return null;
    }

    const key = asString(created.data.key);
    const id = asId(created.data.id) ?? key;
    if (key === null || id === null) {
      record({
        kind: 'ISSUE',
        marker: item.marker,
        label: item.summary,
        outcome: 'FAILED',
        detail: 'the create succeeded but returned no issue key',
      });
      return null;
    }

    workItemKeys[item.marker] = key;
    remember(item.marker, { kind: 'ISSUE', id, key });
    record({ kind: 'ISSUE', marker: item.marker, label: item.summary, outcome: 'CREATED', key });
    return key;
  };

  const epicKey = await ensureWorkItem(plan.epic, null);

  for (const item of plan.workItems) {
    await ensureWorkItem(item, epicKey);
  }

  await persistLedger();

  /* ---------------------------------------------------------------------- */
  /* Dependencies                                                          */
  /* ---------------------------------------------------------------------- */

  const ensureDependency = async (
    blockerMarker: string,
    blockedMarker: string,
  ): Promise<void> => {
    const marker = `link:${blockerMarker}->${blockedMarker}`;
    const blocker = workItemKeys[blockerMarker];
    const blocked = workItemKeys[blockedMarker];
    const label = `${blockerMarker} blocks ${blockedMarker}`;

    if (blocker === undefined || blocked === undefined) {
      record({
        kind: 'LINK',
        marker,
        label,
        outcome: 'SKIPPED',
        detail: 'one end of the link was not seeded',
      });
      return;
    }

    // The authoritative check is the issue's own link list, not the ledger: a link deleted by
    // hand should come back, and a link the ledger forgot should not be created twice.
    const issue = await verifyIssue(blocker);
    const linked = asArray(issue?.fields?.issuelinks).some((entry) => {
      const link = entry as {
        type?: { name?: unknown };
        inwardIssue?: { key?: unknown };
        outwardIssue?: { key?: unknown };
      };
      const sameType = asString(link.type?.name) === 'Blocks';
      const other = asString(link.outwardIssue?.key) ?? asString(link.inwardIssue?.key);
      return sameType && other === blocked;
    });

    if (linked) {
      remember(marker, { kind: 'LINK', id: `${blocker}->${blocked}` });
      record({ kind: 'LINK', marker, label, outcome: 'REUSED' });
      return;
    }

    if (dryRun) {
      record({ kind: 'LINK', marker, label, outcome: 'WOULD_CREATE' });
      return;
    }

    const created = await client.send<unknown>({
      product: 'JIRA',
      method: 'POST',
      path: '/rest/api/3/issueLink',
      body: {
        type: { name: 'Blocks' },
        // For the `Blocks` type, outward is "blocks" and inward is "is blocked by".
        outwardIssue: { key: blocker },
        inwardIssue: { key: blocked },
      },
    });

    if (isFailure(created)) {
      warnings.push(
        `The '${label}' dependency could not be created (${created.code}). Every scenario still works; only the dependency list in the contract is shorter.`,
      );
      record({ kind: 'LINK', marker, label, outcome: 'FAILED', detail: reasonOf(created) });
      return;
    }

    remember(marker, { kind: 'LINK', id: `${blocker}->${blocked}` });
    record({ kind: 'LINK', marker, label, outcome: 'CREATED' });
  };

  for (const dependency of plan.dependencies) {
    await ensureDependency(dependency.blockerMarker, dependency.blockedMarker);
  }

  await persistLedger();

  /* ---------------------------------------------------------------------- */
  /* Project administrators                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * Reads the project's administrators, because that is who can approve an override.
   *
   * `ApprovalTeamReader` reports no team members — no query available to the app returns member
   * account ids — so `eligibleApprovers` routes every override to the project admins. Scene 4
   * therefore needs *two* admins: an approver may not be the requester. Account ids only, never
   * names or emails (Req 22.4).
   */
  const readProjectAdmins = async (): Promise<readonly string[]> => {
    const roles = await client.send<RoleListResponse>({
      product: 'JIRA',
      method: 'GET',
      path: `/rest/api/3/project/${encodeURIComponent(plan.projectKey)}/role`,
      tolerate: [404],
    });
    if (isFailure(roles)) {
      return [];
    }

    const entry = Object.entries(roles.data).find(([name]) => /admin/i.test(name));
    const url = entry === undefined ? null : asString(entry[1]);
    if (url === null) {
      return [];
    }

    // The role URL comes from the site's own response, but it is still a URL this script is about
    // to call, so it is only followed when it points back at the site being seeded.
    let path: string;
    try {
      const parsed = new URL(url);
      path = `${parsed.pathname}${parsed.search}`;
    } catch {
      return [];
    }

    const detail = await client.send<RoleDetailResponse>({
      product: 'JIRA',
      method: 'GET',
      path,
      tolerate: [404],
    });
    if (isFailure(detail)) {
      return [];
    }

    const ids: string[] = [];
    for (const actorEntry of asArray(detail.data.actors)) {
      const actor = actorEntry as { actorUser?: { accountId?: unknown } };
      const id = asString(actor.actorUser?.accountId);
      if (id !== null && !ids.includes(id)) {
        ids.push(id);
      }
    }
    return ids;
  };

  const projectAdminAccountIds = await readProjectAdmins();
  record({
    kind: 'ADMINS',
    marker: 'project-admins',
    label: 'project administrators (the approval path)',
    outcome: projectAdminAccountIds.length > 0 ? 'REUSED' : 'SKIPPED',
    detail:
      projectAdminAccountIds.length > 0
        ? `${projectAdminAccountIds.length} administrator account(s)`
        : 'the Administrators role could not be read',
  });

  if (projectAdminAccountIds.length < 2) {
    warnings.push(
      'Fewer than two project administrators were found. Every override routes to the project admins, and an approver may not be the requester, so scene 4 needs a second admin account on this project.',
    );
  }

  const ok = !steps.some((step) => step.outcome === 'FAILED');

  return {
    projectKey: plan.projectKey,
    spaceKey: plan.spaceKey,
    dryRun,
    steps,
    workItemKeys,
    projectAdminAccountIds,
    warnings,
    ok,
  };
};
