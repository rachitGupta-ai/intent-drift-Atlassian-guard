/**
 * Reads back, over REST, what the app wrote to a seeded demo site (spec task 35.1, Req 13.1–13.6).
 *
 * This is the I/O half of the smoke test: it gathers facts and judges nothing. `smokeChecks.ts`
 * turns the facts into pass/fail, which is why that half is pure and this one is the only part
 * that needs a site.
 *
 * It runs **outside** the Forge sandbox, so it uses `seed/restClient.ts` — public Jira and
 * Confluence REST, as a human, with an API token — and not the app's own adapters. Those call
 * `asUser()`, which has no meaning in a plain Node process, and pull in `@forge/llm`, which builds
 * its client at import time and throws `Forge runtime not found.` The client it borrows also
 * carries the credential handling: the Authorization header is built per request from a `Secret`
 * and no failure or log field can hold it.
 *
 * ## Why the work items are resolved by ledger first
 *
 * The seed writes a ledger to a Jira **project property** mapping each stable marker to the object
 * it created, and this reads the same property. A project property is an exact key read with no
 * search index behind it, so it answers correctly moments after a seed run, while
 * `labels = "idg-seed"` may not have been indexed yet. The label search is the fallback, for a
 * ledger someone deleted; "neither found it" is reported as *not seeded*, which is a different
 * failure from *seeded but not scored* and sends the operator somewhere different.
 *
 * ## Nothing here is written
 *
 * Every request is a GET, with the single exception of the JQL search, which Jira's newer API only
 * exposes as a POST. A smoke test that modified the site it was checking would make its own second
 * run meaningless.
 */

import type { SeedPlan, ScenarioId } from '../seed/plan';
import { SEED_LABEL, markerLabel } from '../seed/plan';
import type { RestClient } from '../seed/restClient';
import { isFailure } from '../seed/restClient';
import type { RestFailure } from '../seed/restClient';
import { LEDGER_PROPERTY_KEY, parseLedger } from '../seed/seeder';
import type { DecisionsProperty } from './decisionArtefacts';
import {
  DECISIONS_PROPERTY_KEY,
  DECISION_ENTRY_TITLE_PREFIX,
  collectAdfText,
  decisionLogTitleFor,
  parseDecisionsProperty,
  recordIdFromEntryTitle,
} from './decisionArtefacts';

/* -------------------------------------------------------------------------- */
/* Facts                                                                      */
/* -------------------------------------------------------------------------- */

/** How a scenario's work item was found, or that it was not. */
export const RESOLUTIONS = ['LEDGER', 'SEARCH', 'MISSING'] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

/** What the `intent-drift-guard.decisions` property read produced. */
export const PROPERTY_STATES = ['PRESENT', 'ABSENT', 'MALFORMED', 'UNREADABLE'] as const;
export type PropertyState = (typeof PROPERTY_STATES)[number];

export interface PropertyFacts {
  readonly state: PropertyState;
  /** Parsed document, when the state is `PRESENT`. */
  readonly document?: DecisionsProperty;
  /** Scrubbed one-line reason, for `ABSENT`, `MALFORMED`, and `UNREADABLE`. */
  readonly detail?: string;
}

export interface CommentFacts {
  /** False when the comment list could not be read — which is never read as "no comments". */
  readonly read: boolean;
  /** One flattened text body per comment on the work item. */
  readonly bodies: readonly string[];
  readonly detail?: string;
}

export interface WorkItemFacts {
  readonly scenario: ScenarioId;
  readonly scene: number;
  readonly title: string;
  readonly marker: string;
  readonly resolution: Resolution;
  /** Jira issue key, when resolved. */
  readonly key?: string;
  readonly property: PropertyFacts;
  readonly comments: CommentFacts;
}

export const DECISION_LOG_STATES = [
  'FOUND',
  'PAGE_ABSENT',
  'CONFLUENCE_ABSENT',
  'UNREADABLE',
] as const;
export type DecisionLogState = (typeof DECISION_LOG_STATES)[number];

export interface DecisionLogFacts {
  readonly state: DecisionLogState;
  readonly spaceKey: string;
  readonly pageTitle: string;
  readonly pageId?: string;
  readonly pageUrl?: string;
  /** Record id → number of entry pages naming it. More than one is a Req 13.6 failure. */
  readonly entryCounts: Readonly<Record<string, number>>;
  /** Child page titles that are not entry pages. Informational. */
  readonly otherChildTitles: readonly string[];
  /**
   * Entry pages found elsewhere on the site when the configured space held none. Distinguishes
   * "no Decision_Log was ever written" from "it was written to another space".
   */
  readonly entriesElsewhere: readonly { readonly title: string; readonly spaceKey: string }[];
  readonly detail?: string;
}

export interface SiteFacts {
  readonly siteBaseUrl: string;
  readonly projectKey: string;
  readonly spaceKey: string;
  /** True when the seed ledger was readable. */
  readonly ledgerRead: boolean;
  readonly workItems: readonly WorkItemFacts[];
  readonly decisionLog: DecisionLogFacts;
  /** Read-level problems worth telling the operator about. Not verdicts. */
  readonly notes: readonly string[];
}

/* -------------------------------------------------------------------------- */
/* Response shapes, as far as this module relies on them                      */
/* -------------------------------------------------------------------------- */

interface PropertyResponse {
  value?: unknown;
}

interface SearchResponse {
  issues?: unknown;
}

interface CommentPage {
  comments?: unknown;
  total?: unknown;
  startAt?: unknown;
  maxResults?: unknown;
}

interface ContentItem {
  id?: unknown;
  title?: unknown;
  space?: { key?: unknown };
  _links?: { base?: unknown; webui?: unknown };
}

interface ContentSearchResponse {
  results?: unknown;
  size?: unknown;
}

const asString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

const asId = (value: unknown): string | null =>
  asString(value) ?? (typeof value === 'number' ? String(value) : null);

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

const reasonOf = (failure: RestFailure): string =>
  `${failure.code}${failure.status === null ? '' : ` (${failure.status})`}${
    failure.detail.length > 0 ? `: ${failure.detail}` : ''
  }`;

/** Pagination guard: a demo project has far fewer pages than this, and a loop cannot run away. */
const MAX_PAGES = 20;
const COMMENT_PAGE_SIZE = 100;
const CHILD_PAGE_SIZE = 100;

/* -------------------------------------------------------------------------- */
/* Reader                                                                     */
/* -------------------------------------------------------------------------- */

export interface SiteFactsDeps {
  readonly client: RestClient;
  readonly plan: SeedPlan;
}

export const readSiteFacts = async (deps: SiteFactsDeps): Promise<SiteFacts> => {
  const { client, plan } = deps;
  const notes: string[] = [];

  /* ---------------------------------------------------------------------- */
  /* Work item keys                                                         */
  /* ---------------------------------------------------------------------- */

  const fromLedger = new Map<string, string>();
  let ledgerRead = false;

  const ledger = await client.send<PropertyResponse>({
    product: 'JIRA',
    method: 'GET',
    path: `/rest/api/3/project/${encodeURIComponent(plan.projectKey)}/properties/${encodeURIComponent(LEDGER_PROPERTY_KEY)}`,
    tolerate: [404],
  });

  if (isFailure(ledger)) {
    notes.push(
      ledger.code === 'NOT_FOUND'
        ? `No seed ledger on project ${plan.projectKey} (${LEDGER_PROPERTY_KEY}); work items are matched by their ${SEED_LABEL} labels instead.`
        : `The seed ledger could not be read (${reasonOf(ledger)}); work items are matched by their ${SEED_LABEL} labels instead.`,
    );
  } else {
    ledgerRead = true;
    for (const [marker, entry] of Object.entries(parseLedger(ledger.data.value).objects)) {
      if (entry.kind === 'ISSUE' && entry.key !== undefined) {
        fromLedger.set(marker, entry.key);
      }
    }
  }

  /** Marker label → issue key, from one exact-label JQL search. */
  const fromSearch = new Map<string, string>();
  const jql = `project = "${plan.projectKey}" AND labels = "${SEED_LABEL}" ORDER BY created ASC`;

  const posted = await client.send<SearchResponse>({
    product: 'JIRA',
    method: 'POST',
    path: '/rest/api/3/search/jql',
    body: { jql, fields: ['summary', 'labels'], maxResults: 100 },
    tolerate: [400, 404, 410],
  });

  const searched = isFailure(posted)
    ? // Older sites only expose the GET form; newer ones only the POST form.
      await client.send<SearchResponse>({
        product: 'JIRA',
        method: 'GET',
        path: `/rest/api/3/search?jql=${encodeURIComponent(jql)}&fields=summary,labels&maxResults=100`,
        tolerate: [400, 404, 410],
      })
    : posted;

  if (isFailure(searched)) {
    notes.push(
      `The seeded work items could not be searched (${reasonOf(searched)}), so the ledger is the only index this run has.`,
    );
  } else {
    for (const entry of asArray(searched.data.issues)) {
      const issue = entry as { key?: unknown; fields?: { labels?: unknown } };
      const key = asString(issue.key);
      if (key === null) {
        continue;
      }
      for (const label of asArray(issue.fields?.labels)) {
        if (typeof label === 'string' && label.startsWith(`${SEED_LABEL}-`)) {
          fromSearch.set(label, key);
        }
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Per work item                                                          */
  /* ---------------------------------------------------------------------- */

  const readProperty = async (key: string): Promise<PropertyFacts> => {
    const outcome = await client.send<PropertyResponse>({
      product: 'JIRA',
      method: 'GET',
      path: `/rest/api/3/issue/${encodeURIComponent(key)}/properties/${encodeURIComponent(DECISIONS_PROPERTY_KEY)}`,
      tolerate: [404],
    });

    if (isFailure(outcome)) {
      return outcome.code === 'NOT_FOUND'
        ? {
            state: 'ABSENT',
            detail: `no ${DECISIONS_PROPERTY_KEY} property on ${key}`,
          }
        : { state: 'UNREADABLE', detail: reasonOf(outcome) };
    }

    const document = parseDecisionsProperty(outcome.data.value);

    return document === null
      ? {
          state: 'MALFORMED',
          detail: `the ${DECISIONS_PROPERTY_KEY} property on ${key} is not a document with an entries array`,
        }
      : { state: 'PRESENT', document };
  };

  const readComments = async (key: string): Promise<CommentFacts> => {
    const bodies: string[] = [];
    let startAt = 0;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const outcome = await client.send<CommentPage>({
        product: 'JIRA',
        method: 'GET',
        path: `/rest/api/3/issue/${encodeURIComponent(key)}/comment?startAt=${startAt}&maxResults=${COMMENT_PAGE_SIZE}&orderBy=created`,
        tolerate: [404],
      });

      if (isFailure(outcome)) {
        // Deliberately not read as "no comments": an unreadable list cannot show that a comment
        // is missing, and reporting it as missing would be a false failure (Req 13.6).
        return { read: false, bodies, detail: reasonOf(outcome) };
      }

      const comments = asArray(outcome.data.comments);
      for (const comment of comments) {
        const body = (comment as { body?: unknown }).body;
        bodies.push(collectAdfText(body));
      }

      const total = typeof outcome.data.total === 'number' ? outcome.data.total : bodies.length;
      startAt += comments.length;
      if (comments.length === 0 || startAt >= total) {
        break;
      }
    }

    return { read: true, bodies };
  };

  const workItems: WorkItemFacts[] = [];

  for (const scenario of plan.scenarios) {
    const label = markerLabel(scenario.workItemMarker);
    const key = fromLedger.get(scenario.workItemMarker) ?? fromSearch.get(label);

    if (key === undefined) {
      workItems.push({
        scenario: scenario.id,
        scene: scenario.scene,
        title: scenario.title,
        marker: scenario.workItemMarker,
        resolution: 'MISSING',
        property: { state: 'ABSENT', detail: 'the work item itself was not found' },
        comments: { read: false, bodies: [], detail: 'the work item itself was not found' },
      });
      continue;
    }

    workItems.push({
      scenario: scenario.id,
      scene: scenario.scene,
      title: scenario.title,
      marker: scenario.workItemMarker,
      resolution: fromLedger.has(scenario.workItemMarker) ? 'LEDGER' : 'SEARCH',
      key,
      property: await readProperty(key),
      comments: await readComments(key),
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Decision_Log                                                           */
  /* ---------------------------------------------------------------------- */

  const decisionLog = await readDecisionLog(client, plan);

  return {
    siteBaseUrl: client.siteBaseUrl,
    projectKey: plan.projectKey,
    spaceKey: plan.spaceKey,
    ledgerRead,
    workItems,
    decisionLog,
    notes,
  };
};

/* -------------------------------------------------------------------------- */
/* Decision_Log (Req 13.3, 13.4)                                              */
/* -------------------------------------------------------------------------- */

/**
 * Finds the project's Decision_Log page and counts its entry pages.
 *
 * Each entry is a child page whose title embeds `idg:record:<id>`; titles are unique per space, so
 * counting titles *is* the Req 13.6 duplicate check. When the configured space has no log page the
 * site is searched once for entry pages anywhere, because "written to another space" and "never
 * written at all" need different advice and look identical from the configured space.
 */
const readDecisionLog = async (client: RestClient, plan: SeedPlan): Promise<DecisionLogFacts> => {
  const pageTitle = decisionLogTitleFor(plan.projectKey);
  const base: Pick<DecisionLogFacts, 'spaceKey' | 'pageTitle' | 'entryCounts' | 'otherChildTitles' | 'entriesElsewhere'> =
    {
      spaceKey: plan.spaceKey,
      pageTitle,
      entryCounts: {},
      otherChildTitles: [],
      entriesElsewhere: [],
    };

  const found = await client.send<ContentSearchResponse>({
    product: 'CONFLUENCE',
    method: 'GET',
    path: `/wiki/rest/api/content?type=page&spaceKey=${encodeURIComponent(plan.spaceKey)}&title=${encodeURIComponent(pageTitle)}&expand=space&limit=1`,
    tolerate: [404],
  });

  if (isFailure(found)) {
    return found.code === 'PRODUCT_ABSENT'
      ? { ...base, state: 'CONFLUENCE_ABSENT', detail: reasonOf(found) }
      : { ...base, state: 'UNREADABLE', detail: reasonOf(found) };
  }

  const page = asArray(found.data.results)[0] as ContentItem | undefined;
  const pageId = page === undefined ? null : asId(page.id);

  if (pageId === null) {
    return {
      ...base,
      state: 'PAGE_ABSENT',
      entriesElsewhere: await findEntriesElsewhere(client),
      detail: `no page titled "${pageTitle}" in space ${plan.spaceKey}`,
    };
  }

  const entryCounts: Record<string, number> = {};
  const otherChildTitles: string[] = [];
  let start = 0;

  for (let index = 0; index < MAX_PAGES; index += 1) {
    const children = await client.send<ContentSearchResponse>({
      product: 'CONFLUENCE',
      method: 'GET',
      path: `/wiki/rest/api/content/${encodeURIComponent(pageId)}/child/page?start=${start}&limit=${CHILD_PAGE_SIZE}`,
      tolerate: [404],
    });

    if (isFailure(children)) {
      return {
        ...base,
        state: 'UNREADABLE',
        pageId,
        detail: `the entry pages under "${pageTitle}" could not be listed (${reasonOf(children)})`,
      };
    }

    const results = asArray(children.data.results);
    for (const result of results) {
      const title = asString((result as ContentItem).title) ?? '';
      const recordId = recordIdFromEntryTitle(title);
      if (recordId === null) {
        otherChildTitles.push(title);
      } else {
        entryCounts[recordId] = (entryCounts[recordId] ?? 0) + 1;
      }
    }

    start += results.length;
    if (results.length < CHILD_PAGE_SIZE) {
      break;
    }
  }

  const links = page?._links;
  const pageUrl =
    asString(links?.base) !== null && asString(links?.webui) !== null
      ? `${asString(links?.base)}${asString(links?.webui)}`
      : undefined;

  return {
    ...base,
    state: 'FOUND',
    pageId,
    ...(pageUrl === undefined ? {} : { pageUrl }),
    entryCounts,
    otherChildTitles,
  };
};

/**
 * Entry pages anywhere on the site, for the diagnosis above. Best effort: a site that refuses the
 * search leaves the list empty, and the check says only what it can see.
 */
const findEntriesElsewhere = async (
  client: RestClient,
): Promise<readonly { readonly title: string; readonly spaceKey: string }[]> => {
  const cql = `type=page and title~"${DECISION_ENTRY_TITLE_PREFIX.trim()}"`;

  const outcome = await client.send<ContentSearchResponse>({
    product: 'CONFLUENCE',
    method: 'GET',
    path: `/wiki/rest/api/content/search?cql=${encodeURIComponent(cql)}&expand=space&limit=25`,
    tolerate: [400, 404],
  });

  if (isFailure(outcome)) {
    return [];
  }

  return asArray(outcome.data.results).flatMap((result) => {
    const item = result as ContentItem;
    const title = asString(item.title);

    return title === null || recordIdFromEntryTitle(title) === null
      ? []
      : [{ title, spaceKey: asString(item.space?.key) ?? 'unknown' }];
  });
};
