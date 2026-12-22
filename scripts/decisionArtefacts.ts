/**
 * What a write-back looks like from outside the app (spec task 35.1, Req 13.1, 13.2, 13.3, 13.6).
 *
 * The smoke test reads three artefacts the app wrote and checks they are what Req 13 promises: a
 * Jira issue property, a Jira comment carrying an idempotency marker, and one Confluence page per
 * Decision_Record. This module holds the pure half of that — the names of those artefacts, how
 * their text is read back, and which records are *supposed* to have each one — so the checks can
 * be asserted without a site.
 *
 * ## Why the names are re-declared here rather than imported
 *
 * The app's own spellings live in `src/adapters/jira/jiraClient.ts`,
 * `src/adapters/confluence/confluenceClient.ts`, and `src/services/writeBackService.ts`. All three
 * import `@forge/api`, directly or a module deep, and `@forge/llm` arrives with them; importing
 * any of them from a plain Node process throws `Forge runtime not found.` before the first line of
 * this script runs. So the four literals below are copies, and `smokeChecks.test.ts` reads those
 * three files **as text** and asserts the copies still match. A rename in the app fails that test
 * rather than quietly turning every check here into a check of nothing — which is the specific way
 * a smoke test rots: it keeps passing while asserting against a key nobody writes any more.
 *
 * ## Why the comment rule is restated
 *
 * {@link expectsComment} is the same rule as `writeBackService.needsComment`, stated over the
 * property entry rather than over the Decision_Record, because the property is all a REST reader
 * has. It matters that it is *exact*: a check that expected a comment on every record would fail
 * on every ALLOW, and one that expected a comment on none would never notice a missing ASK
 * comment. An ALLOW is deliberately silent (Req 13.2) — recorded in the property and the
 * Decision_Log, not announced on the work item.
 */

import type { AuthorshipType, DecisionRecordKind, VerdictAction } from '../src/core/types';
import { AUTHORSHIP_TYPES, DECISION_RECORD_KINDS, VERDICT_ACTIONS } from '../src/core/types';

/* -------------------------------------------------------------------------- */
/* Artefact names (mirrored from the app; held to it by smokeChecks.test.ts)   */
/* -------------------------------------------------------------------------- */

/** The Jira issue property each Decision_Record summary lands in (Req 13.1). */
export const DECISIONS_PROPERTY_KEY = 'intent-drift-guard.decisions';

/** Prefix of the marker that makes a comment idempotent (Req 13.6). */
export const COMMENT_MARKER_PREFIX = 'idg:record:';

/** Prefix of the per-project Decision_Log page title (Req 13.4). */
export const DECISION_LOG_TITLE_PREFIX = 'Intent Drift Guard Decision Log - ';

/** Prefix of each Decision_Log entry page's title; the rest is the record's marker (Req 13.3). */
export const DECISION_ENTRY_TITLE_PREFIX = 'Intent Drift Guard decision ';

/** The comment and entry-page marker for one record. */
export const markerFor = (recordId: string): string => `${COMMENT_MARKER_PREFIX}${recordId}`;

/** The Decision_Log page title for a project. */
export const decisionLogTitleFor = (projectKey: string): string =>
  `${DECISION_LOG_TITLE_PREFIX}${projectKey.toUpperCase()}`;

/** The entry page title for one record. Titles are unique per space, so this is the key. */
export const decisionEntryTitleFor = (recordId: string): string =>
  `${DECISION_ENTRY_TITLE_PREFIX}${markerFor(recordId)}`;

/**
 * The record id an entry-page title names, or `null` for a page that is not an entry.
 *
 * Tolerant of surrounding whitespace, because a title is editable by hand and a demo site is a
 * place where someone pokes at pages.
 */
export const recordIdFromEntryTitle = (title: string): string | null => {
  if (typeof title !== 'string') {
    return null;
  }
  const trimmed = title.trim();
  const prefix = `${DECISION_ENTRY_TITLE_PREFIX}${COMMENT_MARKER_PREFIX}`;
  if (!trimmed.startsWith(prefix)) {
    return null;
  }
  const recordId = trimmed.slice(prefix.length).trim();

  return recordId.length === 0 ? null : recordId;
};

/* -------------------------------------------------------------------------- */
/* The issue property (Req 13.1)                                              */
/* -------------------------------------------------------------------------- */

/**
 * One property entry, reduced to the fields a check reads.
 *
 * Everything but `recordId` is optional, and deliberately so: the entry is written from whatever
 * the record held, an approval outcome carries no action of its own, and a property that has been
 * hand-edited on a demo site should produce a legible failure rather than a crash.
 */
export interface PropertyEntry {
  readonly recordId: string;
  readonly kind?: DecisionRecordKind;
  readonly action?: VerdictAction;
  readonly authorshipType?: AuthorshipType;
  readonly preflight: boolean;
  readonly reasonCodes: readonly string[];
  readonly createdAt?: string;
  readonly hasApproval: boolean;
}

export interface DecisionsProperty {
  readonly schema: number | null;
  readonly entries: readonly PropertyEntry[];
  /** Entries that carried no usable record id, counted rather than silently dropped. */
  readonly unreadableEntries: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const str = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : undefined;
};

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined => {
  const text = str(value);

  return text !== undefined && (allowed as readonly string[]).includes(text)
    ? (text as T)
    : undefined;
};

/**
 * Parses the stored `intent-drift-guard.decisions` document.
 *
 * Returns `null` only when the value is not a document with an `entries` array at all — the
 * difference between "the app never wrote here" and "the app wrote something this reader cannot
 * use", which the checks report differently.
 */
export const parseDecisionsProperty = (value: unknown): DecisionsProperty | null => {
  if (!isRecord(value) || !Array.isArray(value['entries'])) {
    return null;
  }

  const entries: PropertyEntry[] = [];
  let unreadableEntries = 0;

  for (const candidate of value['entries']) {
    if (!isRecord(candidate)) {
      unreadableEntries += 1;
      continue;
    }
    const recordId = str(candidate['recordId']);
    if (recordId === undefined) {
      unreadableEntries += 1;
      continue;
    }

    const kind = oneOf(candidate['kind'], DECISION_RECORD_KINDS);
    const action = oneOf(candidate['action'], VERDICT_ACTIONS);
    const authorshipType = oneOf(candidate['authorshipType'], AUTHORSHIP_TYPES);
    const createdAt = str(candidate['createdAt']);

    entries.push({
      recordId,
      ...(kind === undefined ? {} : { kind }),
      ...(action === undefined ? {} : { action }),
      ...(authorshipType === undefined ? {} : { authorshipType }),
      ...(createdAt === undefined ? {} : { createdAt }),
      preflight: candidate['preflight'] === true,
      reasonCodes: Array.isArray(candidate['reasonCodes'])
        ? candidate['reasonCodes'].flatMap((code) => str(code) ?? [])
        : [],
      hasApproval: isRecord(candidate['approval']),
    });
  }

  return {
    schema: typeof value['schema'] === 'number' ? value['schema'] : null,
    entries,
    unreadableEntries,
  };
};

/**
 * Whether this record earned a Jira comment (Req 13.2) — the same rule as
 * `writeBackService.needsComment`, over the property entry.
 *
 * An approval outcome always comments. A Verdict comments on ASK and BLOCK. Everything else — an
 * ALLOW, a rejected agent mutation, a configuration change — is silent.
 */
export const expectsComment = (entry: PropertyEntry): boolean => {
  if (entry.kind === 'APPROVAL_OUTCOME') {
    return true;
  }
  if (entry.kind !== undefined && entry.kind !== 'VERDICT') {
    return false;
  }

  return entry.action === 'ASK' || entry.action === 'BLOCK';
};

/**
 * Whether this record earned a Decision_Log entry (Req 13.3).
 *
 * `decisionLogEntryFor` needs a Verdict to state an action, a score, and a deciding rule, and
 * returns null without one — so an entry is expected exactly when the property entry carries an
 * action. A record without one *may* still have an entry, if the caller supplied the Verdict the
 * approval decided, which is why the check treats that case as "0 or 1 is fine, 2 is a bug".
 */
export const expectsDecisionLogEntry = (entry: PropertyEntry): boolean =>
  entry.action !== undefined;

/* -------------------------------------------------------------------------- */
/* Reading text back out of a comment                                         */
/* -------------------------------------------------------------------------- */

/** Depth limit for ADF descent: enough for any comment this app writes, finite for a cycle. */
const MAX_ADF_DEPTH = 30;

/**
 * Every `text` node in an Atlassian Document Format value, flattened to one string.
 *
 * The marker a comment is found by is a text node — the app writes it in a code mark on its own
 * paragraph — so the marker search has to look at text, not at the document's shape. Written
 * defensively because this reads whatever the site returns: unknown node types are descended
 * into rather than rejected, and the depth is bounded so a self-referential document cannot hang
 * the run.
 */
export const collectAdfText = (node: unknown, depth = 0): string => {
  if (depth > MAX_ADF_DEPTH) {
    return '';
  }
  if (typeof node === 'string') {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map((child) => collectAdfText(child, depth + 1)).join(' ');
  }
  if (!isRecord(node)) {
    return '';
  }

  const parts: string[] = [];
  const text = node['text'];
  if (typeof text === 'string') {
    parts.push(text);
  }
  const content = node['content'];
  if (content !== undefined) {
    parts.push(collectAdfText(content, depth + 1));
  }

  return parts.filter((part) => part.length > 0).join(' ');
};

/** How many of the given comment bodies carry a record's marker. */
export const countMarker = (bodies: readonly string[], recordId: string): number => {
  const marker = markerFor(recordId);

  return bodies.filter((body) => body.includes(marker)).length;
};

/** Record ids named by markers found in comment bodies, each counted once per body. */
export const markersIn = (body: string): readonly string[] => {
  const found = new Set<string>();
  const pattern = new RegExp(`${COMMENT_MARKER_PREFIX}([A-Za-z0-9._:-]+)`, 'g');

  for (const match of body.matchAll(pattern)) {
    const recordId = match[1];
    if (recordId !== undefined) {
      found.add(recordId);
    }
  }

  return [...found];
};
