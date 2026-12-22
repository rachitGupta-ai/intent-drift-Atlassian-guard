/**
 * Intent_Contract source retrieval and assembly (task 16.1; Req 1.1–1.8, 3.1–3.3).
 *
 * This is the services layer: it orchestrates the Jira, Confluence, and Teamwork Graph adapters,
 * extracts intent out of the text they return, and folds every retrieval outcome into the
 * seven-category Context_Completeness report. It owns no platform call of its own — every read
 * goes through an injected adapter port, as the requesting user (Req 1.2) — and it owns no
 * decision: thresholds, verdicts, and scoring live in `src/core/`.
 *
 * ## What belongs here and what does not
 *
 * The Jira adapter deliberately stops at flattened text: it returns `description`,
 * `acceptanceCriteriaText`, components, and `IntentSource` records, and extracts nothing. Turning
 * that text into {@link AcceptanceCriterion} records with stable ids, and into
 * {@link DeclaredArea} values, is a judgement about *meaning*, which is this module's job
 * ({@link extractAcceptanceCriteria}, {@link extractDeclaredAreas} — both pure and exported so
 * they can be tested without a client).
 *
 * Versioning, the contract cache, and the agent-mutation guard are the *second* half of this
 * module ({@link createIntentContractBuilder}, task 16.2), which composes `nextVersion`
 * (`src/core/contractVersion.ts`) and `ContractRepository`
 * (`src/adapters/storage/contractRepository.ts`) around {@link IntentContractAssembler.assemble}.
 * The seam between the two halves is {@link AssembledContract}: a contract stamped
 * {@link UNVERSIONED}, whose `contentHash` already describes its own content, plus the
 * {@link ContractSourceMarkers} the cache needs for source-level change detection. `nextVersion`
 * restamps the version and hash, so the assembler never has to guess a number and the builder
 * never has to re-derive content.
 *
 * ## Silence is never read as absence
 *
 * The rule the whole module turns on (Req 3.2, 3.3): a *failed* read and an *empty* read must
 * never produce the same contract. Every retrieval path therefore ends in a
 * {@link CompletenessEntry}, and a failure always lands on `POSSIBLY_OMITTED` with an
 * {@link OmissionReason} — `MISSING_SCOPE` when the capability is absent, `NO_PERMISSION` when the
 * user may not read a reference the app holds, `TRANSIENT_ERROR` when a retry might succeed,
 * including the deadline running out mid-assembly. `EMPTY` is reserved for a read that
 * *succeeded* and found nothing.
 *
 * The failure → reason mappings are not re-derived here: `completenessEntryFor` and
 * `omissionReasonFor` come from the Jira adapter, and the `CONFLUENCE_PAGES` entry comes straight
 * out of `readIntentPages`. Two copies of such a mapping would drift, and the drift would be
 * invisible until a scope change made it matter.
 *
 * `partial` is *derived* from the categories rather than accepted from anywhere, so the
 * Partial_Context state cannot disagree with the report it summarizes (Req 3.4, 3.5). Nothing a
 * retrieval failure does can loosen a Verdict: an omission can only remove criteria and areas that
 * would have raised the Drift_Score, and it stamps `PARTIAL_CONTEXT` on the Verdict through the
 * decision chain.
 *
 * Sources and criteria are never fabricated. A Confluence page whose body is refused under the
 * declared `read:confluence-content.summary` scope is recorded as an Intent_Source with no text
 * and a `MISSING_SCOPE` omission — it contributes a reference, not content.
 *
 * ## Capabilities that are seams rather than reads
 *
 * Two of the seven categories cannot be read with what the app declares today, and both say so
 * rather than reporting `EMPTY`:
 *
 * - **GOALS** — the Teamwork Graph client registers no goals traversal (see
 *   `PERSISTED_QUERIES`), and the manifest declares no goal scope. Inject a {@link GoalReader}
 *   once one exists; until then the category is `POSSIBLY_OMITTED` / `MISSING_SCOPE`.
 * - **DEPENDENCIES** — the dependents traversal is addressed by work-item ARI, and a Jira REST
 *   response carries no ARI (no cloud id). Inject a {@link WorkItemAriResolver} to enable it.
 *
 * Both default to omitted, which means a contract assembled with the minimum wiring (Jira only)
 * is in Partial_Context. That is the honest reading — the app genuinely cannot see those
 * categories — and it is the conservative one.
 *
 * ## Budget
 *
 * Every step is gated on {@link Deadline}: a step with less than {@link MIN_STEP_MS} left is
 * skipped and recorded as `TRANSIENT_ERROR` / `DEADLINE` rather than started and abandoned
 * (Req 11.1). Independent follow-up reads run concurrently under the shared deadline, so a slow
 * Confluence space cannot starve the Teamwork Graph reads. Fan-out is capped
 * ({@link AssemblyLimits}); a cap that truncates a list marks its category `POSSIBLY_OMITTED`,
 * because a truncated read is not a complete one.
 *
 * ## Redaction
 *
 * Everything that reaches the contract — criterion text, source titles, declared-area values,
 * goal titles — goes through `redactSecrets` first (Req 6.7, 22.5). The contract is persisted and
 * its criteria are what the Criteria_Coverage payload carries, so this is the right boundary.
 * Confluence bodies arrive already redacted by their adapter; redacting twice is harmless.
 */

import { parseInstant } from '../core/approvalRules';
import { defaultConfiguration } from '../core/config';
import { withContentHash } from '../core/contractHash';
import type { Deadline } from '../core/deadline';
import { redactSecrets, type SecretPattern } from '../core/redact';
import {
  COMPLETENESS_CATEGORIES,
  type AccountId,
  type AcceptanceCriterion,
  type Actor,
  type ActorOrigin,
  type CompletenessCategory,
  type CompletenessEntry,
  type ContextCompleteness,
  type ContractStatus,
  type DeclaredArea,
  type DriftConfiguration,
  type IntentContract,
  type IntentDependency,
  type IntentGoal,
  type IntentSource,
  type OmissionReason,
} from '../core/types';

import {
  completenessEntryFor,
  omissionReasonFor as jiraOmissionReason,
  type JiraClient,
  type JiraIssueLink,
  type JiraResult,
  type JiraWorkItem,
} from '../adapters/jira/jiraClient';
import {
  parsePageRef,
  type ConfluenceClient,
  type ConfluenceIntentPagesRead,
} from '../adapters/confluence/confluenceClient';
import type { TwgClassification, TwgClient } from '../adapters/twg/twgClient';
import type {
  ContractRepository,
  ContractSourceMarkers,
  StoredContract,
} from '../adapters/storage/contractRepository';
import type { DecisionRecordRepository } from '../adapters/storage/decisionRecordRepository';
import type { AuditStore } from './auditStore';

/* -------------------------------------------------------------------------- */
/* Ports                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The slice of the Jira adapter assembly needs. Declared as a `Pick` of the real client so the
 * port cannot drift from it, and narrow enough that a test fake is a single function.
 */
export type JiraSourceReader = Pick<JiraClient, 'getWorkItem'>;

/** The slice of the Confluence adapter assembly needs. */
export type ConfluenceSourceReader = Pick<ConfluenceClient, 'readIntentPages'>;

/** The slice of the Teamwork Graph client assembly needs. */
export type TwgSourceReader = Pick<TwgClient, 'teamOwnership' | 'dependents'>;

/** The slice of the Decision_Record store assembly needs, for prior decisions (Req 1.6). */
export type PriorDecisionReader = Pick<DecisionRecordRepository, 'byWorkItem'>;

/**
 * Reads the goals a Work_Item contributes to (Req 1.1).
 *
 * No adapter implements this yet — see the module header. The shape mirrors the Teamwork Graph
 * client's so that wiring a registered goals traversal is an injection, not a rewrite: rows plus
 * a Context_Completeness entry, and no throwing for a graph-side problem.
 */
export interface GoalReader {
  goals(
    workItemAri: string,
    actor: Actor,
    deadline: Deadline,
  ): Promise<TwgClassification<IntentGoal>>;
}

/**
 * Resolves the Teamwork Graph ARI of a work item, or `null` when it cannot be determined.
 *
 * Jira REST gives an id and a `self` URL but no ARI, and the cloud id an ARI needs is not
 * derivable from either. Until the caller can supply one (from the installation context), the
 * dependents traversal has no node to address and the `DEPENDENCIES` category stays omitted.
 */
export type WorkItemAriResolver = (workItem: JiraWorkItem) => string | null;

/* -------------------------------------------------------------------------- */
/* Limits and constants                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Fan-out and size caps. They exist to keep one work item with a hundred links from spending a
 * 12 s action budget, and to bound what a Criteria_Coverage payload can grow to. A cap that
 * actually truncates something is reported, never silent.
 */
export interface AssemblyLimits {
  /** Linked work items whose content is read, in link order. */
  readonly maxLinkedWorkItems: number;
  /** Confluence page references followed, in first-seen order. */
  readonly maxConfluencePages: number;
  readonly maxAcceptanceCriteria: number;
  readonly maxDeclaredAreas: number;
  /** Prior Decision_Record ids carried, most recent first (Req 1.6). */
  readonly maxPriorDecisions: number;
}

export const DEFAULT_ASSEMBLY_LIMITS: AssemblyLimits = Object.freeze({
  maxLinkedWorkItems: 5,
  maxConfluencePages: 5,
  maxAcceptanceCriteria: 100,
  maxDeclaredAreas: 100,
  maxPriorDecisions: 20,
});

/**
 * Below this there is no point starting a read: the call could not finish, and the time is better
 * spent assembling what is already in hand (Req 11.1).
 */
export const MIN_STEP_MS = 50;

/**
 * The `version` an assembled contract carries before task 16.2's `nextVersion` stamps the real
 * one. Stored versions start at `FIRST_VERSION` (1), so 0 cannot be mistaken for one.
 */
export const UNVERSIONED = 0;

/** Most systemic cause first: an installation-level gap explains more than an object-level one. */
const REASON_PRECEDENCE: readonly NonNullable<OmissionReason>[] = Object.freeze([
  'MISSING_SCOPE',
  'NO_PERMISSION',
  'TRANSIENT_ERROR',
]);

const RETRIEVED: CompletenessEntry = Object.freeze({ state: 'RETRIEVED', reason: null });
const EMPTY: CompletenessEntry = Object.freeze({ state: 'EMPTY', reason: null });

const omittedEntry = (reason: NonNullable<OmissionReason>): CompletenessEntry => ({
  state: 'POSSIBLY_OMITTED',
  reason,
});

/** The most systemic of the given reasons; `TRANSIENT_ERROR` when the list says nothing. */
const worstReason = (
  reasons: readonly OmissionReason[],
): NonNullable<OmissionReason> =>
  REASON_PRECEDENCE.find((candidate) => reasons.includes(candidate)) ?? 'TRANSIENT_ERROR';

/* -------------------------------------------------------------------------- */
/* Result shapes                                                              */
/* -------------------------------------------------------------------------- */

/**
 * One assembly's output: the contract, and the change markers the cache keys off.
 *
 * The contract is complete and self-consistent on its own — `contentHash` describes its content,
 * `contextCompleteness.partial` agrees with its categories — so a caller that does not version or
 * cache (the evaluation harness, a test) can use it as it stands.
 */
export interface AssembledContract {
  /** Stamped {@link UNVERSIONED}; task 16.2 restamps through `nextVersion`. */
  readonly contract: IntentContract;
  /** Jira `updated` instants and Confluence page versions seen during this assembly. */
  readonly markers: ContractSourceMarkers;
}

/** Assembles Intent_Contracts from Jira, Confluence, and the Teamwork Graph (Req 1.1). */
export interface IntentContractAssembler {
  /**
   * Retrieves every source category for `workItemKey` as `actor`, within `deadline`, and assembles
   * a contract.
   *
   * Never throws for a retrieval problem, and never returns `null`: a work item the caller cannot
   * read, or one with nothing in it, yields a contract marked `INSUFFICIENT_INTENT` whose
   * completeness report says which categories were not seen. The decision chain has
   * `INSUFFICIENT_INTENT` and `NO_LINKED_INTENT` reason codes precisely so that case is
   * representable rather than exceptional (Req 1.7).
   */
  assemble(workItemKey: string, actor: Actor, deadline: Deadline): Promise<AssembledContract>;
}

export interface IntentContractAssemblerDeps {
  readonly jira: JiraSourceReader;
  /** Omit when Confluence is not installed; linked pages are then reported omitted, not empty. */
  readonly confluence?: ConfluenceSourceReader;
  readonly twg?: TwgSourceReader;
  /** See {@link GoalReader}; absent means the GOALS category is omitted. */
  readonly goals?: GoalReader;
  /** Prior Decision_Records for the work item and its parent epic (Req 1.6). */
  readonly priorDecisions?: PriorDecisionReader;
  /** See {@link WorkItemAriResolver}; absent means the DEPENDENCIES category is omitted. */
  readonly workItemAri?: WorkItemAriResolver;
  /** ISO instant for `assembledAt`. Defaults to the wall clock, which a service may read. */
  readonly now?: () => string;
  /** Site-configured secret patterns, added to the built-ins (Req 22.5). */
  readonly secretPatterns?: readonly SecretPattern[];
  readonly limits?: Partial<AssemblyLimits>;
}

/* -------------------------------------------------------------------------- */
/* Text blocks                                                                */
/* -------------------------------------------------------------------------- */

/**
 * A piece of intent text with the Intent_Source it came from.
 *
 * `ref` is the `ref` of a source recorded on the contract, which is what makes
 * `AcceptanceCriterion.sourceRef` and `DeclaredArea.sourceRef` resolvable (Req 1.4, 1.5). Blocks
 * are built in intent order — work item, parent epic, linked work items, Confluence pages — and
 * that order decides which duplicate wins and how implicit criterion ids are numbered.
 */
export interface IntentTextBlock {
  readonly ref: string;
  readonly text: string;
  /**
   * Jira components, which become `COMPONENT` Declared_Areas. Carried only for the work item and
   * its parent epic: a linked issue's components describe *that* issue's area, and treating them
   * as authorized here would widen the scope the contract grants.
   */
  readonly components?: readonly string[];
}

/* -------------------------------------------------------------------------- */
/* Acceptance_Criteria extraction (pure)                                      */
/* -------------------------------------------------------------------------- */

/** `## Acceptance criteria` — the ADF flattener keeps heading markers for exactly this. */
const HEADING_LINE = /^(#{1,6})\s*(.*)$/;
/** A heading that opens a criteria section. */
const CRITERIA_HEADING =
  /acceptance[\s_-]*criteria|^criteria\b|^ac['’]?s?$|definition\s+of\s+done|^dod$/i;
/** `- [x] text` / `- [ ] text`, the checklist cue the flattener preserves. */
const CHECKLIST_LINE = /^[-*+]\s*\[\s*([xX ])\s*\]\s*(.*)$/;
/** `- text` / `* text`. */
const BULLET_LINE = /^[-*+]\s+(.*)$/;
/** `1. text` / `1) text`. */
const NUMBERED_LINE = /^\d{1,3}[.)]\s+(.*)$/;
/**
 * An explicit criterion label: `AC-3: ...`, `AC3 ...`, `[AC 3] ...`. A digit must follow `AC`, so
 * a line beginning "Account balance ..." is not read as a label.
 */
const EXPLICIT_ID_LINE = /^[([]?\s*ac[\s_.:#/-]*(\d{1,4})\s*[)\]]?\s*[-:.—]?\s*(.*)$/i;
/** A Given/When/Then clause; `and` / `but` continue the clause above. */
const GHERKIN_LINE = /^(given|when|then|and|but)\b[\s,:]*(.*)$/i;

/** The id namespace for extracted criteria; matches what the DETERMINISTIC provider looks for. */
const CRITERION_ID_PREFIX = 'AC-';

/** Collapsed whitespace, trimmed. */
const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** A criterion needs some substance; a stray marker or a bare number is not a statement. */
const isUsableCriterionText = (text: string): boolean =>
  text.length >= 3 && /[A-Za-z]/.test(text);

/** A candidate before ids are assigned. */
interface CriterionCandidate {
  readonly text: string;
  readonly sourceRef: string;
  /** `AC-3` when the source labelled it; the label is honoured verbatim. */
  readonly explicitId?: string;
}

/**
 * Extracts discrete Acceptance_Criteria from intent text, each linked to its source (Req 1.4).
 *
 * The cues, in the order a line is tested against them:
 *
 * 1. A **heading** opens or closes a criteria section and is never itself a criterion.
 * 2. A **checklist item** (`- [ ]`, `- [x]`) is always a criterion — someone wrote a check box
 *    around a statement of required behaviour, wherever it sits. Its state is deliberately
 *    ignored: whether work is *done* is not part of what the work item *authorizes*, and reading
 *    a ticked box as "already covered" would quietly drop a criterion from scoring.
 * 3. An **explicit `AC-n` label** is always a criterion, and keeps its number as its id.
 * 4. A **Given/When/Then** run is one criterion; `and` / `but` continue it and a new `given`
 *    starts the next. A scenario split across three criteria would be scored three times for one
 *    requirement.
 * 5. A **bullet, numbered, or plain line inside a criteria section** is a criterion. Outside such
 *    a section it is prose, and prose read as criteria inflates the denominator of every coverage
 *    score.
 *
 * Ids are assigned after extraction: labelled criteria keep their numbers, and the rest fill the
 * lowest unused `AC-n`, so an id is never handed to two criteria and the whole set is a pure
 * function of the input (Req 2.3 — ids that moved on every assembly would mint versions).
 *
 * Duplicate text is dropped, keeping the first occurrence, so a criterion repeated on the epic and
 * the story is one criterion. `limit` truncates in document order.
 */
export const extractAcceptanceCriteria = (
  blocks: readonly IntentTextBlock[],
  patterns: readonly SecretPattern[] = [],
  limit: number = DEFAULT_ASSEMBLY_LIMITS.maxAcceptanceCriteria,
): AcceptanceCriterion[] => {
  const candidates: CriterionCandidate[] = [];

  for (const block of blocks) {
    if (typeof block.text !== 'string' || block.text.length === 0) {
      continue;
    }

    let inCriteriaSection = false;
    let gherkin: string[] = [];

    const flushGherkin = (): void => {
      if (gherkin.length > 0) {
        candidates.push({ text: collapse(gherkin.join(' ')), sourceRef: block.ref });
        gherkin = [];
      }
    };

    for (const rawLine of block.text.split('\n')) {
      const line = rawLine.trim();

      if (line.length === 0) {
        flushGherkin();
        continue;
      }

      const heading = HEADING_LINE.exec(line);
      if (heading !== null) {
        flushGherkin();
        inCriteriaSection = CRITERIA_HEADING.test(collapse(heading[2] ?? ''));
        continue;
      }

      // Markers come off first, so a cue and a Given/When/Then clause can appear on one line.
      const checklist = CHECKLIST_LINE.exec(line);
      const unmarked = checklist === null ? line : (checklist[2] ?? '');
      const bullet = checklist === null ? (BULLET_LINE.exec(unmarked) ?? NUMBERED_LINE.exec(unmarked)) : null;
      const body = collapse(bullet === null ? unmarked : (bullet[1] ?? ''));

      const explicit = EXPLICIT_ID_LINE.exec(body);
      if (explicit !== null) {
        flushGherkin();
        const text = collapse(explicit[2] ?? '');
        if (isUsableCriterionText(text)) {
          candidates.push({
            text,
            sourceRef: block.ref,
            explicitId: `${CRITERION_ID_PREFIX}${Number.parseInt(explicit[1] ?? '0', 10)}`,
          });
        }
        continue;
      }

      const gherkinClause = GHERKIN_LINE.exec(body);
      if (gherkinClause !== null) {
        const keyword = (gherkinClause[1] ?? '').toLowerCase();
        const continuesClause = keyword === 'and' || keyword === 'but';
        if (keyword === 'given') {
          flushGherkin();
        }
        // A dangling `and` with nothing above it continues nothing; it is an ordinary line.
        if (!continuesClause || gherkin.length > 0) {
          gherkin.push(body);
          continue;
        }
      }

      flushGherkin();

      // A checklist item carries its own cue; anything else needs a section to vouch for it.
      if ((checklist !== null || inCriteriaSection) && isUsableCriterionText(body)) {
        candidates.push({ text: body, sourceRef: block.ref });
      }
    }

    flushGherkin();
  }

  /* --- redact, de-duplicate, then assign ids ----------------------------- */

  const seen = new Set<string>();
  const unique: CriterionCandidate[] = [];

  for (const candidate of candidates) {
    const text = collapse(redactSecrets(candidate.text, patterns));
    if (!isUsableCriterionText(text)) {
      continue;
    }
    const identity = text.toLowerCase();
    if (seen.has(identity)) {
      continue;
    }
    seen.add(identity);
    unique.push({ ...candidate, text });
    if (unique.length >= Math.max(0, limit)) {
      break;
    }
  }

  const taken = new Set(
    unique
      .map((candidate) => candidate.explicitId)
      .filter((id): id is string => id !== undefined),
  );
  let nextImplicit = 1;

  return unique.map((candidate) => {
    if (candidate.explicitId !== undefined) {
      return { id: candidate.explicitId, text: candidate.text, sourceRef: candidate.sourceRef };
    }
    let id = `${CRITERION_ID_PREFIX}${nextImplicit}`;
    while (taken.has(id)) {
      nextImplicit += 1;
      id = `${CRITERION_ID_PREFIX}${nextImplicit}`;
    }
    taken.add(id);
    nextImplicit += 1;
    return { id, text: candidate.text, sourceRef: candidate.sourceRef };
  });
};

/* -------------------------------------------------------------------------- */
/* Declared_Area derivation (pure)                                            */
/* -------------------------------------------------------------------------- */

/** Any URL; stripped before path scanning so a link's path is not read as a repository path. */
const URL_TOKEN = /[a-z][a-z0-9+.-]*:\/\/\S+/gi;
/** A slash-separated token: `src/core/x.ts`, `src/**`, `services/payments/`. */
const PATH_TOKEN = /[A-Za-z0-9_@*.-]+(?:\/[A-Za-z0-9_@*.-]+)*\/?/g;
/** A file extension on the last segment. */
const FILE_EXTENSION = /\.[A-Za-z0-9]{1,8}$/;
/** `Service: payments-api, shipping` / `services = payments-api`. */
const SERVICE_LABEL = /\bservices?\s*[:=]\s*([^\n]{1,200})/gi;
/** A plausible service name: no spaces, no slashes, starts with a letter. */
const SERVICE_NAME = /^[A-Za-z][A-Za-z0-9._-]{1,63}$/;
/** Trailing punctuation a path picks up from prose. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"`]+$/;

const MAX_AREA_VALUE_LENGTH = 200;

/**
 * Normalizes a path-like token into a Declared_Area value, or returns `null` when it is not a path.
 *
 * The accept rule is deliberately narrow: a token qualifies only when it carries a glob
 * character, ends in a directory separator, or ends in a file extension. Without it, English
 * written with slashes — "read/write", "and/or", "pass/fail" — becomes an authorized area, and a
 * Declared_Area that should not exist *lowers* Scope_Mismatch, which loosens a Verdict. Rejecting
 * a real path only costs a false positive on scope, which is the safe direction.
 */
const normalizePathArea = (token: string): string | null => {
  let value = token.replace(TRAILING_PUNCTUATION, '').replace(/^\.\//, '').replace(/^\/+/, '');

  if (value.length === 0 || value.length > MAX_AREA_VALUE_LENGTH || !value.includes('/')) {
    return null;
  }

  if (value.endsWith('/')) {
    value = `${value}**`;
  } else if (!value.includes('*') && !FILE_EXTENSION.test(value)) {
    return null;
  }

  return value;
};

/**
 * Derives Declared_Areas from the references in intent text, components, and service names
 * (Req 1.5).
 *
 * `PATH_GLOB` values come from path-like tokens in the text (URLs removed first), `COMPONENT`
 * values from the Jira components carried on a block, and `SERVICE` values from an explicit
 * `Service:` label — a bare word is never promoted to a service, because an area invented out of
 * prose would authorize whatever it happens to match.
 *
 * De-duplicated by `(kind, value)`, keeping the first source that mentioned it, and truncated at
 * `limit` in that order. Pure: same blocks, same areas.
 */
export const extractDeclaredAreas = (
  blocks: readonly IntentTextBlock[],
  patterns: readonly SecretPattern[] = [],
  limit: number = DEFAULT_ASSEMBLY_LIMITS.maxDeclaredAreas,
): DeclaredArea[] => {
  const areas: DeclaredArea[] = [];
  const seen = new Set<string>();

  const add = (kind: DeclaredArea['kind'], rawValue: string, sourceRef: string): void => {
    const value = collapse(redactSecrets(rawValue, patterns));
    if (value.length === 0 || value.length > MAX_AREA_VALUE_LENGTH) {
      return;
    }
    const identity = `${kind}\u0000${value}`;
    if (seen.has(identity)) {
      return;
    }
    seen.add(identity);
    areas.push({ kind, value, sourceRef });
  };

  for (const block of blocks) {
    for (const component of block.components ?? []) {
      if (typeof component === 'string') {
        add('COMPONENT', component, block.ref);
      }
    }

    if (typeof block.text !== 'string' || block.text.length === 0) {
      continue;
    }

    const text = block.text.replace(URL_TOKEN, ' ');

    for (const match of text.matchAll(PATH_TOKEN)) {
      const value = normalizePathArea(match[0]);
      if (value !== null) {
        add('PATH_GLOB', value, block.ref);
      }
    }

    for (const match of text.matchAll(SERVICE_LABEL)) {
      for (const candidate of (match[1] ?? '').split(/[,;]|\band\b/i)) {
        const name = candidate.trim().replace(TRAILING_PUNCTUATION, '');
        if (SERVICE_NAME.test(name)) {
          add('SERVICE', name, block.ref);
        }
      }
    }
  }

  return areas.slice(0, Math.max(0, limit));
};

/* -------------------------------------------------------------------------- */
/* Confluence reference extraction (pure)                                     */
/* -------------------------------------------------------------------------- */

/** A URL that might address a Confluence page; {@link parsePageRef} decides whether it does. */
const URL_CANDIDATE = /https?:\/\/[^\s<>"')\]]+/gi;

/**
 * Confluence page references mentioned in intent text, in first-seen order (Req 1.1).
 *
 * Only real page references survive: each candidate goes through the Confluence adapter's
 * `parsePageRef`, so a link to a Jira issue, a dashboard, or an attachment is simply not a page —
 * not an omission, because there was never a page to omit. Bare numeric ids are not accepted; a
 * number in prose is not a reference.
 */
export const extractConfluenceRefs = (
  blocks: readonly IntentTextBlock[],
  limit: number = DEFAULT_ASSEMBLY_LIMITS.maxConfluencePages,
): string[] => {
  const refs: string[] = [];
  const seen = new Set<string>();

  for (const block of blocks) {
    if (typeof block.text !== 'string') {
      continue;
    }
    for (const match of block.text.matchAll(URL_CANDIDATE)) {
      const candidate = match[0].replace(TRAILING_PUNCTUATION, '');
      const parsed = parsePageRef(candidate);
      if (parsed === null || seen.has(parsed.pageId)) {
        continue;
      }
      seen.add(parsed.pageId);
      refs.push(candidate);
      if (refs.length >= Math.max(0, limit)) {
        return refs;
      }
    }
  }

  return refs;
};

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

/** True when there is enough budget left to be worth starting a read (Req 11.1). */
const hasBudget = (deadline: Deadline, minMs: number = MIN_STEP_MS): boolean =>
  deadline.remainingMs() >= minMs;

/** The "we never called" failure, so a skipped read folds through the same mapping as a failed one. */
const deadlineFailure = <T>(operation: string): JiraResult<T> => ({
  ok: false,
  failure: {
    kind: 'TRANSIENT_ERROR',
    cause: 'DEADLINE',
    operation,
    status: null,
    attempts: 0,
  },
});

/**
 * The recorded source `ref` for a work-item key, so a criterion extracted from a linked issue
 * points at the source the contract actually holds. Matches both the `/browse/KEY` URL form and
 * the bare key the adapter falls back to.
 */
const sourceRefForKey = (sources: readonly IntentSource[], key: string): string =>
  sources.find((source) => source.ref === key || source.ref.endsWith(`/${key}`))?.ref ?? key;

/** The first source of a category, by `ref`. */
const refOfCategory = (
  sources: readonly IntentSource[],
  category: IntentSource['category'],
): string | null => sources.find((source) => source.category === category)?.ref ?? null;

/** Source titles are persisted and shown; redact them like any other retrieved text (Req 22.5). */
const redactSource = (
  source: IntentSource,
  patterns: readonly SecretPattern[],
): IntentSource => ({
  ref: source.ref,
  category: source.category,
  title: collapse(redactSecrets(source.title, patterns)),
  retrievedAt: source.retrievedAt,
});

/* -------------------------------------------------------------------------- */
/* Assembler                                                                  */
/* -------------------------------------------------------------------------- */

const defaultNow = (): string => new Date().toISOString();

export const createIntentContractAssembler = (
  deps: IntentContractAssemblerDeps,
): IntentContractAssembler => {
  const limits: AssemblyLimits = { ...DEFAULT_ASSEMBLY_LIMITS, ...deps.limits };
  const now = deps.now ?? defaultNow;
  const patterns = deps.secretPatterns ?? [];

  /* ---------------------------------------------------------------------- */
  /* Prior Decision_Records (Req 1.6)                                       */
  /* ---------------------------------------------------------------------- */

  /**
   * Ids of prior Decision_Records for the work item and its parent epic, most recent first.
   *
   * Read only once the work item itself was readable: handing back audit references for an item
   * whose read was refused would disclose that decisions exist on something the caller may not
   * see. A store failure yields no ids and no completeness entry — prior decisions are not one of
   * the seven categories, and they feed no Component_Score.
   */
  const readPriorDecisions = async (keys: readonly string[]): Promise<string[]> => {
    const reader = deps.priorDecisions;
    if (reader === undefined) {
      return [];
    }

    const ids: string[] = [];

    for (const key of keys) {
      try {
        const records = await reader.byWorkItem(key);
        // byWorkItem is oldest-first; the most recent decisions are the ones worth carrying.
        for (const record of [...records].reverse()) {
          if (typeof record?.id === 'string' && record.id.length > 0 && !ids.includes(record.id)) {
            ids.push(record.id);
          }
          if (ids.length >= limits.maxPriorDecisions) {
            return ids;
          }
        }
      } catch {
        // A damaged or unreachable audit index must not make the work item unscoreable.
        continue;
      }
    }

    return ids;
  };

  /* ---------------------------------------------------------------------- */
  /* Linked work items                                                      */
  /* ---------------------------------------------------------------------- */

  interface LinkedRead {
    readonly entry: CompletenessEntry;
    readonly blocks: readonly IntentTextBlock[];
    readonly updatedByKey: Record<string, string>;
  }

  const readLinkedWorkItems = async (
    links: readonly JiraIssueLink[],
    sources: readonly IntentSource[],
    deadline: Deadline,
  ): Promise<LinkedRead> => {
    if (links.length === 0) {
      return { entry: EMPTY, blocks: [], updatedByKey: {} };
    }

    const followed = links.slice(0, limits.maxLinkedWorkItems);
    const truncated = followed.length < links.length;

    const results = await Promise.all(
      followed.map(async (link) =>
        hasBudget(deadline)
          ? await deps.jira.getWorkItem(link.key, deadline)
          : deadlineFailure<JiraWorkItem>('readLinkedWorkItems'),
      ),
    );

    const blocks: IntentTextBlock[] = [];
    const updatedByKey: Record<string, string> = {};
    const reasons: OmissionReason[] = [];

    for (const [index, result] of results.entries()) {
      const link = followed[index];
      if (link === undefined) {
        continue;
      }
      if (!result.ok) {
        reasons.push(jiraOmissionReason(result.failure));
        continue;
      }
      const item = result.data;
      blocks.push({
        ref: sourceRefForKey(sources, link.key),
        text: [item.description, ...item.acceptanceCriteriaText].join('\n'),
      });
      if (item.updated.length > 0) {
        updatedByKey[link.key] = item.updated;
      }
    }

    // A read that was cut short — by the cap or by a failure — is not a complete read, whatever it
    // managed to return (Req 3.2).
    const entry =
      reasons.length > 0 || truncated
        ? omittedEntry(worstReason(truncated ? [...reasons, 'TRANSIENT_ERROR'] : reasons))
        : RETRIEVED;

    return { entry, blocks, updatedByKey };
  };

  /* ---------------------------------------------------------------------- */
  /* Confluence pages                                                       */
  /* ---------------------------------------------------------------------- */

  interface PagesRead {
    readonly entry: CompletenessEntry;
    readonly sources: readonly IntentSource[];
    readonly blocks: readonly IntentTextBlock[];
    readonly pageVersions: Record<string, number>;
  }

  const readConfluencePages = async (
    refs: readonly string[],
    deadline: Deadline,
  ): Promise<PagesRead> => {
    if (refs.length === 0) {
      // No page is linked. That is a fact about the work item, not a gap in what we could see.
      return { entry: EMPTY, sources: [], blocks: [], pageVersions: {} };
    }
    if (deps.confluence === undefined) {
      // References exist and the app cannot follow them: omitted at the installation level.
      return {
        entry: omittedEntry('MISSING_SCOPE'),
        sources: [],
        blocks: [],
        pageVersions: {},
      };
    }
    if (!hasBudget(deadline)) {
      return { entry: omittedEntry('TRANSIENT_ERROR'), sources: [], blocks: [], pageVersions: {} };
    }

    let read: ConfluenceIntentPagesRead;
    try {
      read = await deps.confluence.readIntentPages(refs, deadline);
    } catch {
      return { entry: omittedEntry('TRANSIENT_ERROR'), sources: [], blocks: [], pageVersions: {} };
    }

    const blocks: IntentTextBlock[] = [];
    const pageVersions: Record<string, number> = {};

    for (const page of read.pages) {
      pageVersions[page.summary.id] = page.summary.version;
      // A body refused under the summary-only scope leaves the page as a *reference*. There is no
      // text, so no criterion and no area can come from it, and none is invented.
      if (page.bodyText !== null && page.bodyText.length > 0) {
        blocks.push({ ref: page.source.ref, text: page.bodyText });
      }
    }

    return { entry: read.completeness, sources: read.pages.map((page) => page.source), blocks, pageVersions };
  };

  /* ---------------------------------------------------------------------- */
  /* Teamwork Graph                                                         */
  /* ---------------------------------------------------------------------- */

  const readOwnership = async (
    areas: readonly DeclaredArea[],
    actor: Actor,
    deadline: Deadline,
  ): Promise<{ entry: CompletenessEntry; owningTeamAri?: string }> => {
    if (areas.length === 0) {
      // Nothing is declared, so there is no area whose owner could be looked up.
      return { entry: EMPTY };
    }
    if (deps.twg === undefined) {
      return { entry: omittedEntry('MISSING_SCOPE') };
    }
    if (!hasBudget(deadline)) {
      return { entry: omittedEntry('TRANSIENT_ERROR') };
    }

    try {
      const classification = await deps.twg.teamOwnership(areas, actor, deadline);
      // Lowest ARI, not the first row: upstream row order is not stable, and a field that moved
      // between assemblies would mint a contract version with identical content (Req 2.3).
      const aris = classification.rows
        .map((team) => team.ari)
        .filter((ari): ari is string => typeof ari === 'string' && ari.length > 0)
        .sort();

      return aris[0] === undefined
        ? { entry: classification.entry }
        : { entry: classification.entry, owningTeamAri: aris[0] };
    } catch {
      return { entry: omittedEntry('TRANSIENT_ERROR') };
    }
  };

  const readDependencies = async (
    workItemAri: string | null,
    actor: Actor,
    deadline: Deadline,
  ): Promise<{ entry: CompletenessEntry; dependencies: IntentDependency[] }> => {
    if (deps.twg === undefined || workItemAri === null) {
      // No traversal, or no ARI to address the node with — see the module header.
      return { entry: omittedEntry('MISSING_SCOPE'), dependencies: [] };
    }
    if (!hasBudget(deadline)) {
      return { entry: omittedEntry('TRANSIENT_ERROR'), dependencies: [] };
    }

    try {
      const classification = await deps.twg.dependents(workItemAri, actor, deadline);
      const seen = new Set<string>();
      const dependencies: IntentDependency[] = [];

      for (const row of [...classification.rows].sort((left, right) =>
        left.ari < right.ari ? -1 : left.ari > right.ari ? 1 : 0,
      )) {
        if (typeof row.ari !== 'string' || row.ari.length === 0 || seen.has(row.ari)) {
          continue;
        }
        seen.add(row.ari);
        dependencies.push(row.kind === 'SERVICE' ? { serviceAri: row.ari } : { workItemAri: row.ari });
      }

      return { entry: classification.entry, dependencies };
    } catch {
      return { entry: omittedEntry('TRANSIENT_ERROR'), dependencies: [] };
    }
  };

  const readGoals = async (
    workItemAri: string | null,
    actor: Actor,
    deadline: Deadline,
  ): Promise<{ entry: CompletenessEntry; goals: IntentGoal[] }> => {
    if (deps.goals === undefined || workItemAri === null) {
      return { entry: omittedEntry('MISSING_SCOPE'), goals: [] };
    }
    if (!hasBudget(deadline)) {
      return { entry: omittedEntry('TRANSIENT_ERROR'), goals: [] };
    }

    try {
      const classification = await deps.goals.goals(workItemAri, actor, deadline);
      const seen = new Set<string>();
      const goals: IntentGoal[] = [];

      for (const row of [...classification.rows].sort((left, right) =>
        left.ari < right.ari ? -1 : left.ari > right.ari ? 1 : 0,
      )) {
        if (typeof row.ari !== 'string' || row.ari.length === 0 || seen.has(row.ari)) {
          continue;
        }
        seen.add(row.ari);
        goals.push({ ari: row.ari, title: collapse(redactSecrets(row.title ?? '', patterns)) });
      }

      return { entry: classification.entry, goals };
    } catch {
      return { entry: omittedEntry('TRANSIENT_ERROR'), goals: [] };
    }
  };

  /* ---------------------------------------------------------------------- */
  /* Assembly                                                               */
  /* ---------------------------------------------------------------------- */

  /** Builds the contract, deriving `partial` from the categories it was handed (Req 3.4). */
  const contractOf = (input: {
    workItemKey: string;
    status: ContractStatus;
    sources: readonly IntentSource[];
    criteria: readonly AcceptanceCriterion[];
    areas: readonly DeclaredArea[];
    owningTeamAri?: string;
    dependencies: readonly IntentDependency[];
    goals: readonly IntentGoal[];
    priorDecisionRecordIds: readonly string[];
    categories: Record<CompletenessCategory, CompletenessEntry>;
    assembledAt: string;
  }): IntentContract => {
    const contextCompleteness: ContextCompleteness = {
      categories: input.categories,
      partial: COMPLETENESS_CATEGORIES.some(
        (category) => input.categories[category].state === 'POSSIBLY_OMITTED',
      ),
    };

    return withContentHash({
      workItemKey: input.workItemKey,
      version: UNVERSIONED,
      contentHash: '',
      status: input.status,
      intentSources: [...input.sources],
      acceptanceCriteria: [...input.criteria],
      declaredAreas: [...input.areas],
      ...(input.owningTeamAri === undefined ? {} : { owningTeamAri: input.owningTeamAri }),
      dependencies: [...input.dependencies],
      goals: [...input.goals],
      priorDecisionRecordIds: [...input.priorDecisionRecordIds],
      contextCompleteness,
      assembledAt: input.assembledAt,
    });
  };

  const assemble = async (
    workItemKey: string,
    actor: Actor,
    deadline: Deadline,
  ): Promise<AssembledContract> => {
    const assembledAt = now();

    /* --- the work item itself ------------------------------------------- */

    const workItemResult = hasBudget(deadline)
      ? await deps.jira.getWorkItem(workItemKey, deadline)
      : deadlineFailure<JiraWorkItem>('assemble');

    if (!workItemResult.ok) {
      // Nothing was readable, so nothing downstream is knowable: every category reports the same
      // reason, and the contract is INSUFFICIENT_INTENT with no fabricated sources or criteria.
      // The decision chain turns that into a fail-safe ASK (Req 1.7, 11.2).
      const entry = completenessEntryFor(workItemResult);
      const categories = Object.fromEntries(
        COMPLETENESS_CATEGORIES.map((category) => [category, entry]),
      ) as Record<CompletenessCategory, CompletenessEntry>;

      return {
        contract: contractOf({
          workItemKey,
          status: 'INSUFFICIENT_INTENT',
          sources: [],
          criteria: [],
          areas: [],
          dependencies: [],
          goals: [],
          priorDecisionRecordIds: [],
          categories,
          assembledAt,
        }),
        markers: {},
      };
    }

    const workItem = workItemResult.data;
    const adapterSources = workItem.intentSources;
    const workItemRef = refOfCategory(adapterSources, 'WORK_ITEM') ?? workItem.key;
    const parentRef = refOfCategory(adapterSources, 'PARENT_EPIC');

    const workItemBlock: IntentTextBlock = {
      ref: workItemRef,
      text: [workItem.description, ...workItem.acceptanceCriteriaText].join('\n'),
      components: workItem.components,
    };

    /* --- parent epic and linked work items, concurrently ---------------- */

    const parentKey = workItem.parent?.key ?? null;

    const [parentResult, linked] = await Promise.all([
      parentKey === null
        ? null
        : hasBudget(deadline)
          ? deps.jira.getWorkItem(parentKey, deadline)
          : deadlineFailure<JiraWorkItem>('assembleParent'),
      readLinkedWorkItems(workItem.issueLinks, adapterSources, deadline),
    ]);

    let parentEntry: CompletenessEntry = EMPTY;
    let parentBlock: IntentTextBlock | null = null;
    let parentUpdatedAt: string | undefined;

    if (parentResult !== null) {
      if (parentResult.ok) {
        parentEntry = RETRIEVED;
        parentBlock = {
          ref: parentRef ?? parentResult.data.key,
          text: [parentResult.data.description, ...parentResult.data.acceptanceCriteriaText].join('\n'),
          components: parentResult.data.components,
        };
        parentUpdatedAt = parentResult.data.updated.length > 0 ? parentResult.data.updated : undefined;
      } else {
        // The reference is there; its content is not. Content excluded, category omitted (Req 3.3).
        parentEntry = completenessEntryFor(parentResult);
      }
    }

    const jiraBlocks: IntentTextBlock[] = [
      workItemBlock,
      ...(parentBlock === null ? [] : [parentBlock]),
      ...linked.blocks,
    ];

    /* --- Confluence pages, ownership, dependencies, goals, concurrently -- */

    const confluenceRefs = extractConfluenceRefs(jiraBlocks, limits.maxConfluencePages);
    // Ownership is resolved from the areas known before page bodies arrive; page-derived areas
    // still reach the contract, they just cannot widen this one lookup.
    const jiraAreas = extractDeclaredAreas(jiraBlocks, patterns, limits.maxDeclaredAreas);
    const workItemAri = deps.workItemAri?.(workItem) ?? null;

    const [pages, ownership, dependencies, goals, priorDecisionRecordIds] = await Promise.all([
      readConfluencePages(confluenceRefs, deadline),
      readOwnership(jiraAreas, actor, deadline),
      readDependencies(workItemAri, actor, deadline),
      readGoals(workItemAri, actor, deadline),
      readPriorDecisions([workItem.key, ...(parentKey === null ? [] : [parentKey])]),
    ]);

    /* --- extraction ----------------------------------------------------- */

    const blocks: IntentTextBlock[] = [...jiraBlocks, ...pages.blocks];
    const criteria = extractAcceptanceCriteria(blocks, patterns, limits.maxAcceptanceCriteria);
    const areas = extractDeclaredAreas(blocks, patterns, limits.maxDeclaredAreas);

    const sources: IntentSource[] = [
      ...adapterSources.map((source) => redactSource(source, patterns)),
      ...pages.sources.map((source) => redactSource(source, patterns)),
      ...goals.goals.map((goal) => ({
        ref: goal.ari,
        category: 'GOAL' as const,
        title: goal.title,
        retrievedAt: assembledAt,
      })),
      ...priorDecisionRecordIds.map((id) => ({
        ref: id,
        category: 'PRIOR_DECISION' as const,
        title: id,
        retrievedAt: assembledAt,
      })),
    ];

    /* --- status (Req 1.7) ----------------------------------------------- */

    // A prior decision is a record of a past judgement, not a statement of intent, so it cannot
    // by itself make a contract sufficient. Neither can the work item's own reference.
    const hasLinkedSource = sources.some(
      (source) => source.category !== 'WORK_ITEM' && source.category !== 'PRIOR_DECISION',
    );
    const status: ContractStatus =
      workItem.description.trim().length > 0 || criteria.length > 0 || hasLinkedSource
        ? 'OK'
        : 'INSUFFICIENT_INTENT';

    /* --- completeness report (Req 3.1) ---------------------------------- */

    const categories: Record<CompletenessCategory, CompletenessEntry> = {
      // `EMPTY` here means "read, and it carries no intent": no description and no criteria
      // field. The summary is deliberately not counted — Jira gives every issue one, so counting
      // it would make `EMPTY` unreachable and hide the case Req 1.7 is about.
      WORK_ITEM: completenessEntryFor(
        workItemResult,
        (item) => item.description.trim().length === 0 && item.acceptanceCriteriaText.length === 0,
      ),
      PARENT_EPIC: parentEntry,
      CONFLUENCE_PAGES: pages.entry,
      LINKED_WORK_ITEMS: linked.entry,
      GOALS: goals.entry,
      TEAM_OWNERSHIP: ownership.entry,
      DEPENDENCIES: dependencies.entry,
    };

    const markers: ContractSourceMarkers = {
      ...(workItem.updated.length > 0 ? { workItemUpdatedAt: workItem.updated } : {}),
      ...(parentUpdatedAt === undefined ? {} : { parentUpdatedAt }),
      ...(Object.keys(pages.pageVersions).length > 0 ? { pageVersions: pages.pageVersions } : {}),
      ...(Object.keys(linked.updatedByKey).length > 0 ? { linkedUpdatedAt: linked.updatedByKey } : {}),
    };

    return {
      contract: contractOf({
        workItemKey: workItem.key.length > 0 ? workItem.key : workItemKey,
        status,
        sources,
        criteria,
        areas,
        ...(ownership.owningTeamAri === undefined
          ? {}
          : { owningTeamAri: ownership.owningTeamAri }),
        dependencies: dependencies.dependencies,
        goals: goals.goals,
        priorDecisionRecordIds,
        categories,
        assembledAt,
      }),
      markers,
    };
  };

  return { assemble };
};
/* ========================================================================== */
/* Versioning, caching, and the mutation guard (task 16.2)                    */
/* ========================================================================== */

/**
 * The service half of the Intent_Contract_Builder: permission, cache, version, guard
 * (Req 2.1–2.5, 15.4, 15.6).
 *
 * {@link createIntentContractAssembler} above answers *what do the sources say*. This part answers
 * the three questions that surround it, and it owns none of their logic — each one is a complete
 * module it composes:
 *
 * - **Which version is this?** `nextVersion` (`src/core/contractVersion.ts`), reached through
 *   `ContractRepository.save`, which reuses the stored version when content is unchanged
 *   (Req 2.3), appends a new one otherwise (Req 2.1, 2.2), and records the amending user on a
 *   human amend (Req 2.4).
 * - **Do we have to assemble at all?** The repository's contract cache, keyed by the
 *   {@link ContractSourceMarkers} of the assembly that filled it.
 * - **May this caller do this?** `canBrowse` on every read, `canEdit` on an amend, and — before
 *   either — the origin guard below.
 *
 * ## The guard is a type, not a check (Req 2.5)
 *
 * Only a human may amend an Intent_Contract. Enforcing that with an `if` at the top of
 * {@link IntentContractBuilder.refresh} would leave the guarantee one forgotten line away from
 * gone, so the amend path does not accept an `Actor` at all: it accepts an {@link AmendingUser},
 * a branded type whose only constructor is {@link requireAmendingUser} — which rejects every
 * non-`HUMAN_UI` origin and records the attempt as an `AGENT_MUTATION_REJECTED` Decision_Record
 * before it throws. A future entry point that tries to amend without going through the guard does
 * not compile.
 *
 * The brand is a whitelist, not a blacklist: `ROVO_AGENT`, `ACTION`, and `MCP` are rejected
 * because they are not `HUMAN_UI`, so an origin added to `ACTOR_ORIGINS` later is refused by
 * default rather than admitted by omission.
 *
 * Rejection is *recorded* before it is raised, and an audit store that fails does not soften it:
 * the mutation is refused either way and {@link AgentMutationRejectedError.recorded} says whether
 * the trail got the entry. The alternative — letting an audit failure decide an authorization
 * question — is the wrong direction on both counts.
 *
 * There is no `create` and no `delete` method here, and none is coming: a contract is only ever
 * assembled from sources, and the repository exposes no delete (Req 2.2). So "reject agent
 * create/amend/delete" reduces to one guarded entry point.
 *
 * ## Why `getOrAssemble` may still append a version for an agent caller
 *
 * `getOrAssemble` is the read path every surface uses, including the Rovo action and the MCP tool
 * (design: "Action / MCP flow"), and it persists a version when the sources have moved. That is
 * not an agent mutating its mandate, which is what Req 2.5 and Property 17 are about:
 *
 * - The content is a pure projection of Jira, Confluence, and Teamwork Graph reads made **as the
 *   calling user**. An agent supplies a work item key and nothing else; there is no field through
 *   which it can state what the contract says.
 * - Stored versions are immutable, so an append cannot rewrite what a past Verdict cited.
 * - `amendedBy` is stamped on exactly one path, the guarded amend. An app-initiated assembly
 *   passes no amender, and `nextVersion` drops any that rode in on the assembled contract.
 *
 * The alternative — refusing to persist for agent callers — would have every agent-run Verdict
 * cite {@link UNVERSIONED}, which breaks the "every Verdict traces to the exact intent in force"
 * guarantee that Req 2.1 and 18.2 exist for. Task 16.2's own brief says `getOrAssemble` applies
 * `nextVersion`.
 *
 * ## Permission: denied and undetermined are different answers
 *
 * `canBrowse` is re-checked on every call, cache hit included (Req 15.6, 18.4) — a cached contract
 * is app data about a Work_Item, and serving it on the strength of a check made for someone else
 * would be the exact leak the re-check exists to stop.
 *
 * - **Denied** → {@link ContractAccessDeniedError}, and storage is never touched.
 * - **Undetermined** (the check itself failed) → the cache and the version store are *skipped*,
 *   and assembly proceeds. Assembly reads as the user, so Jira is the authority: a caller who
 *   genuinely cannot read the item gets the `INSUFFICIENT_INTENT` contract Req 1.7 describes, with
 *   nothing disclosed. What must not happen is serving *stored* content without a positive answer,
 *   and that is what the skip prevents.
 *
 * ## What is never persisted
 *
 * An assembly whose `WORK_ITEM` category came back `POSSIBLY_OMITTED` is returned but not stored
 * and not cached ({@link ContractProvenance} `UNPERSISTED`). Such a contract describes a failed
 * read, not an intent: appending it would put an empty version at the head of the lineage, and the
 * next Verdict would cite a contract that says the work item authorizes nothing. The decision
 * chain already has `INSUFFICIENT_INTENT` and `PARTIAL_CONTEXT` for this case (Req 1.7, 11.2).
 *
 * ## The cache probe, and why a mismatch is always a miss
 *
 * A cache lookup happens *before* assembly, so the markers have to be established without doing
 * the expensive work. {@link ContractRepository.cached} is keyed on a digest of those markers, so
 * the probe reads only the cheap, version-bearing fields: the Jira `updated` instants of the work
 * item, its parent epic, and its linked items, and the Confluence `version` of each referenced
 * page (`readPageSummary`, which stays inside `read:confluence-content.summary`). What a hit skips
 * is the enriched work — page bodies, team ownership, dependents, goals, prior decisions — which
 * is where the latency and the customer's Rovo credits go.
 *
 * The probe mirrors assembly's marker construction exactly: same link cap, same page-reference
 * extraction, same keys. Two things make that safe rather than fragile:
 *
 * - The Jira reads are **memoized for the call** and shared with the assembler, so a miss costs no
 *   extra platform calls, and the markers and the content describe the same snapshot of the
 *   sources rather than two reads taken moments apart.
 * - Any divergence degrades to a **miss**, never to a stale hit. The probe gives up (returns no
 *   markers, so the cache is not consulted) the moment it cannot establish a marker for a source
 *   it knows exists — a failed read, a page summary it may not fetch, no summary reader wired.
 *   `contentHash` is then the integrity check on the way out: the repository refuses a cache entry
 *   whose content hash does not match a stored, hash-verified version.
 *
 * ## Time bounds the staleness markers cannot see
 *
 * Markers cover Jira and Confluence. They do not cover the Teamwork Graph: a team re-org or a new
 * dependent edge moves no `updated` instant, so a marker-only cache could serve an old ownership
 * view indefinitely. A cache entry is therefore also refused once its `assembledAt` is older than
 * the configured day-scale cache TTL (`DriftConfiguration.llmRateCacheTtlMs`, the same
 * `defaultConfiguration()` value the repository's own entry expiry uses). Freshness that cannot be
 * established — an unparseable instant — counts as stale.
 *
 * ## Storage faults
 *
 * A **cache** fault is swallowed and logged: the cache is derived data, and a damaged entry must
 * not make a work item unscoreable. A **version-store** fault is not. In particular a `CONFLICT`
 * from `save` — another invocation wrote a different contract at this version number — propagates
 * to the caller, because immutability (Req 2.2) means the right answer is to re-assemble against
 * the new latest, which is the caller's retry to make and not a write to force.
 */

/* -------------------------------------------------------------------------- */
/* Ports                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The permission checks the builder gates on (Req 2.4, 15.4, 15.6).
 *
 * `canBrowse` and `canEdit` are deliberately separate questions asked of separate calls: browse
 * governs reading a contract, edit governs amending one, and conflating them would let a viewer
 * mint versions.
 */
export type ContractPermissionReader = Pick<JiraClient, 'canBrowse' | 'canEdit'>;

/** The page-version probe the contract cache keys off. Summary fields only, no body. */
export type ConfluenceSummaryReader = Pick<ConfluenceClient, 'readPageSummary'>;

/**
 * The slice of the contract repository the builder uses.
 *
 * `save`, `cached`, `cache`, and `get` — no update and no delete, because the repository has
 * none (Req 2.2) and a port that implied otherwise would invite one.
 */
export type ContractVersionStore = Pick<ContractRepository, 'get' | 'save' | 'cached' | 'cache'>;

/** The audit append a refused agent mutation is recorded with (Req 2.5, 18.1). */
export type ContractMutationAuditor = Pick<AuditStore, 'recordAgentMutationRejected'>;

/** Diagnostics sink. Only derived codes and keys are passed to it, never retrieved content. */
export interface ContractBuilderLogger {
  warn(event: string, detail?: Readonly<Record<string, string | number | boolean>>): void;
}

/* -------------------------------------------------------------------------- */
/* Results and failures                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Where the contract a call returned came from.
 *
 * Reported rather than inferred, because the three persisted outcomes are indistinguishable from
 * the contract alone and each one means something different to a caller: `CACHE` and `REUSED` both
 * mean "nothing has changed since this version", which a panel says out loud (Req 2.3), while
 * `CREATED` is the only outcome that added to the lineage.
 */
export const CONTRACT_PROVENANCES = ['CACHE', 'REUSED', 'CREATED', 'UNPERSISTED'] as const;
export type ContractProvenance = (typeof CONTRACT_PROVENANCES)[number];

/** One `getOrAssemble` or `refresh` outcome. */
export interface ContractResult {
  /** The version in force. Stamped {@link UNVERSIONED} only when `provenance` is `UNPERSISTED`. */
  readonly contract: IntentContract;
  readonly provenance: ContractProvenance;
  /** `contract.contentHash`, restated so a caller need not re-derive it for a Verdict (Req 18.2). */
  readonly contentHash: string;
  readonly version: number;
  /**
   * The version this one followed, or null when it is the work item's first — and null on a
   * `CACHE` hit, which answers from the cache without reading the lineage.
   */
  readonly previousVersion: number | null;
  /** The source markers this contract was assembled from, or matched in the cache. */
  readonly markers: ContractSourceMarkers;
  /** False only for a stored version whose hash does not describe its own content (Req 2.1). */
  readonly hashVerified: boolean;
  /** The human recorded on an amend, when this call created the version (Req 2.4). */
  readonly amendedBy?: AccountId;
}

/** Why a contract operation was refused on permission grounds. */
export const CONTRACT_ACCESS_DENIALS = [
  'BROWSE_DENIED',
  'EDIT_DENIED',
  'PERMISSION_UNDETERMINED',
] as const;
export type ContractAccessDenial = (typeof CONTRACT_ACCESS_DENIALS)[number];

/**
 * The caller may not do this, or the app could not establish that they may (Req 15.6, 18.4).
 *
 * Thrown rather than folded into a contract: an empty contract would be read as "this work item
 * authorizes nothing", which is a statement about the Work_Item, not about the caller. Carries a
 * code and a key only — never a reason string from Jira, which can quote object content.
 */
export class ContractAccessDeniedError extends Error {
  readonly workItemKey: string;
  readonly denial: ContractAccessDenial;

  constructor(workItemKey: string, denial: ContractAccessDenial) {
    super(`Intent_Contract access refused for ${workItemKey}: ${denial}`);
    this.name = 'ContractAccessDeniedError';
    this.workItemKey = workItemKey;
    this.denial = denial;
  }
}

/**
 * An agent-originated attempt to create, amend, or delete an Intent_Contract (Req 2.5).
 *
 * `reasonCode` is the `AGENT_CONTRACT_MUTATION_REJECTED` Reason_Code, so a surface can render the
 * refusal with the same vocabulary as every other reason it shows.
 */
export class AgentMutationRejectedError extends Error {
  readonly workItemKey: string;
  readonly origin: ActorOrigin;
  readonly reasonCode = 'AGENT_CONTRACT_MUTATION_REJECTED' as const;
  /** False when the Decision_Record could not be appended; the refusal stands regardless. */
  readonly recorded: boolean;
  readonly recordId: string | null;

  constructor(workItemKey: string, origin: ActorOrigin, recorded: boolean, recordId: string | null) {
    super(
      `Intent_Contract mutation rejected for ${workItemKey}: ` +
        `AGENT_CONTRACT_MUTATION_REJECTED (origin ${origin})`,
    );
    this.name = 'AgentMutationRejectedError';
    this.workItemKey = workItemKey;
    this.origin = origin;
    this.recorded = recorded;
    this.recordId = recordId;
  }
}

/* -------------------------------------------------------------------------- */
/* The amend capability (Req 2.5)                                             */
/* -------------------------------------------------------------------------- */

declare const AMENDING_USER: unique symbol;

/**
 * An {@link Actor} proved to be a human, and therefore permitted to amend a contract.
 *
 * The brand cannot be written by hand, so {@link requireAmendingUser} is the only way to obtain
 * one, and the amend path takes nothing else. That is the whole of the Req 2.5 guard: not a check
 * the amend path performs, but a capability it cannot be called without.
 */
export type AmendingUser = Actor & {
  readonly origin: 'HUMAN_UI';
  readonly [AMENDING_USER]: true;
};

/** The one origin that may amend. Everything else is refused, including an origin added later. */
const AMENDING_ORIGIN: ActorOrigin = 'HUMAN_UI';

/** True for an origin that may not mutate an Intent_Contract (Req 2.5). */
export const isAgentOrigin = (origin: ActorOrigin | undefined): boolean =>
  origin !== AMENDING_ORIGIN;

/* -------------------------------------------------------------------------- */
/* Construction                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Assembles, versions, caches, and guards Intent_Contracts (Req 2.1–2.5).
 *
 * `refresh` is the design's name for the human amend path; there is no other mutating method.
 */
export interface IntentContractBuilder {
  /**
   * The version in force for `workItemKey`, assembling and appending one only when the sources
   * have moved (Req 2.1, 2.3).
   *
   * @throws {@link ContractAccessDeniedError} when the caller may not browse the Work_Item.
   * @throws `KvsRepositoryError` with fault `CONFLICT` when a different contract was stored at the
   *   next version number by a concurrent invocation; re-call to assemble against the new latest.
   */
  getOrAssemble(workItemKey: string, actor: Actor, deadline: Deadline): Promise<ContractResult>;

  /**
   * Human-initiated refresh/amend: re-reads every source, bypassing the cache, and records the
   * amending user on the version it creates (Req 2.4, 15.4).
   *
   * @throws {@link AgentMutationRejectedError} for any non-`HUMAN_UI` origin, after recording the
   *   attempt (Req 2.5).
   * @throws {@link ContractAccessDeniedError} when the caller may not edit the Work_Item.
   */
  refresh(workItemKey: string, actor: Actor, deadline: Deadline): Promise<ContractResult>;

  /**
   * One stored version, or null when it was never stored.
   *
   * Returns the repository's {@link StoredContract} rather than the bare contract the design
   * sketched, so a caller can see `hashVerified` — a damaged historical version must not be shown
   * as authoritative (Req 2.1). Permission is checked here too: a past version is still Work_Item
   * data (Req 15.6, 18.4). It takes no `Actor`, because there is no as-user *read* to make — the
   * permission reader is already bound to the caller, and the version store knows no actors.
   *
   * @throws {@link ContractAccessDeniedError} when the caller may not browse the Work_Item, or
   *   when that could not be established.
   */
  getVersion(
    workItemKey: string,
    version: number,
    deadline: Deadline,
  ): Promise<StoredContract | null>;
}

export interface IntentContractBuilderDeps {
  /** Everything {@link createIntentContractAssembler} needs; the builder owns the assembler. */
  readonly assembly: IntentContractAssemblerDeps;
  readonly contracts: ContractVersionStore;
  readonly permissions: ContractPermissionReader;
  /** Where a refused agent mutation is recorded (Req 2.5). */
  readonly audit: ContractMutationAuditor;
  /**
   * Page versions for the cache probe. Without it, a work item that references Confluence pages
   * cannot be cache-checked — the lookup is skipped rather than made on partial markers.
   */
  readonly confluenceSummaries?: ConfluenceSummaryReader;
  /** Supplies the cache TTL. Defaults to `defaultConfiguration()`. */
  readonly cfg?: DriftConfiguration;
  /** ISO instants for TTL comparison, stored-at stamps, and audit records. Defaults to the clock. */
  readonly now?: () => string;
  readonly logger?: ContractBuilderLogger;
}

/** How a browse check came back. `READABLE` is the only answer that may serve stored content. */
type ReadAccess = 'READABLE' | 'DENIED' | 'UNDETERMINED';

/**
 * The contract cache's lifetime, from configuration (Req 9.6).
 *
 * `llmRateCacheTtlMs` is the app's day-scale read-through cache TTL, and
 * `DEFAULT_CONTRACT_CACHE_TTL_MS` in the repository is already documented as matching it. Reading
 * it from configuration rather than restating the number keeps one knob for both.
 */
const cacheTtlMsOf = (cfg: DriftConfiguration | undefined): number => {
  const configured = cfg?.llmRateCacheTtlMs;
  return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
    ? Math.trunc(configured)
    : defaultConfiguration().llmRateCacheTtlMs;
};

/**
 * Whether an assembly is still inside the cache TTL.
 *
 * An instant that cannot be parsed reads as stale: freshness that cannot be established is not
 * freshness. An `assembledAt` ahead of the clock (skew between invocations) reads as fresh, since
 * its age is zero or less.
 */
const withinTtl = (assembledAt: string, nowIso: string, ttlMs: number): boolean => {
  const assembled = parseInstant(assembledAt);
  const current = parseInstant(nowIso);
  return assembled !== null && current !== null && current - assembled <= ttlMs;
};

/**
 * A work-item reader that calls through once per key for the life of one request.
 *
 * The probe and the assembly want the same handful of Jira items. Memoizing means a cache miss
 * costs no extra platform calls, and — more importantly — the markers the cache is keyed on and
 * the content that was hashed describe *one* snapshot of the sources.
 */
const memoizeWorkItems = (jira: JiraSourceReader): JiraSourceReader => {
  const reads = new Map<string, Promise<JiraResult<JiraWorkItem>>>();

  return {
    getWorkItem: (workItemKey: string, deadline: Deadline) => {
      const existing = reads.get(workItemKey);
      if (existing !== undefined) {
        return existing;
      }
      const read = jira.getWorkItem(workItemKey, deadline);
      reads.set(workItemKey, read);
      return read;
    },
  };
};

/** The text block shape assembly builds, so the probe extracts page references from the same text. */
const textBlockOf = (item: JiraWorkItem): IntentTextBlock => ({
  ref: item.key,
  text: [item.description, ...item.acceptanceCriteriaText].join('\n'),
});

/** Build the Intent_Contract_Builder (Req 2.1–2.5, 15.4, 15.6). */
export const createIntentContractBuilder = (
  deps: IntentContractBuilderDeps,
): IntentContractBuilder => {
  const limits: AssemblyLimits = { ...DEFAULT_ASSEMBLY_LIMITS, ...deps.assembly.limits };
  const now = deps.now ?? defaultNow;
  const cacheTtlMs = cacheTtlMsOf(deps.cfg);
  const logger = deps.logger;

  /* ---------------------------------------------------------------------- */
  /* Permission (Req 15.4, 15.6, 18.4)                                      */
  /* ---------------------------------------------------------------------- */

  const readAccess = async (workItemKey: string, deadline: Deadline): Promise<ReadAccess> => {
    try {
      const result = await deps.permissions.canBrowse(workItemKey, deadline);
      // "could not tell" is its own answer, and it is not a yes.
      return result?.ok === true ? (result.data === true ? 'READABLE' : 'DENIED') : 'UNDETERMINED';
    } catch {
      return 'UNDETERMINED';
    }
  };

  /** Edit permission, which gates every amend (Req 2.4, 15.4). Only an explicit yes passes. */
  const requireEditAccess = async (workItemKey: string, deadline: Deadline): Promise<void> => {
    let granted: boolean | null;
    try {
      const result = await deps.permissions.canEdit(workItemKey, deadline);
      granted = result?.ok === true ? result.data === true : null;
    } catch {
      granted = null;
    }

    if (granted !== true) {
      throw new ContractAccessDeniedError(
        workItemKey,
        granted === null ? 'PERMISSION_UNDETERMINED' : 'EDIT_DENIED',
      );
    }
  };

  /* ---------------------------------------------------------------------- */
  /* The mutation guard (Req 2.5)                                           */
  /* ---------------------------------------------------------------------- */

  /**
   * Proves `actor` is a human, or refuses and records the attempt (Req 2.5).
   *
   * The only producer of an {@link AmendingUser}, and therefore the only way into the amend path.
   * The Decision_Record is appended before the throw, and a failing audit store cannot turn a
   * refusal into a mutation — it only changes what the error reports.
   */
  const requireAmendingUser = async (
    workItemKey: string,
    actor: Actor,
  ): Promise<AmendingUser> => {
    const origin = actor?.origin;
    if (origin === AMENDING_ORIGIN) {
      return actor as AmendingUser;
    }

    let recordId: string | null = null;
    try {
      const appended = await deps.audit.recordAgentMutationRejected({
        workItemKey,
        actor,
        createdAt: now(),
      });
      recordId = appended?.record?.id ?? null;
    } catch {
      logger?.warn('contract.mutationRejectionNotRecorded', {
        workItemKey,
        origin: String(origin),
      });
    }

    throw new AgentMutationRejectedError(
      workItemKey,
      (origin ?? 'ROVO_AGENT') as ActorOrigin,
      recordId !== null,
      recordId,
    );
  };

  /* ---------------------------------------------------------------------- */
  /* The cache probe                                                        */
  /* ---------------------------------------------------------------------- */

  /**
   * The source markers for `workItemKey`, or null when the cache must not be consulted.
   *
   * Mirrors assembly's marker construction field for field — see the section header for why every
   * divergence has to land on null rather than on a partial marker set.
   */
  const probeMarkers = async (
    workItemKey: string,
    jira: JiraSourceReader,
    deadline: Deadline,
  ): Promise<ContractSourceMarkers | null> => {
    if (!hasBudget(deadline)) {
      return null;
    }

    const read = await jira.getWorkItem(workItemKey, deadline);
    if (!read.ok) {
      return null;
    }

    const workItem = read.data;
    const parentKey = workItem.parent?.key ?? null;
    // Same slice assembly follows: a link beyond the cap contributes no content, so it is not a
    // source whose version the cache has to track.
    const links = workItem.issueLinks.slice(0, limits.maxLinkedWorkItems);

    if (!hasBudget(deadline)) {
      return null;
    }

    const [parentRead, linkReads] = await Promise.all([
      parentKey === null ? null : jira.getWorkItem(parentKey, deadline),
      Promise.all(links.map(async (link) => await jira.getWorkItem(link.key, deadline))),
    ]);

    if (parentRead !== null && !parentRead.ok) {
      return null;
    }

    const blocks: IntentTextBlock[] = [textBlockOf(workItem)];
    const linkedUpdatedAt: Record<string, string> = {};

    for (const [index, linkRead] of linkReads.entries()) {
      const link = links[index];
      if (link === undefined) {
        continue;
      }
      if (!linkRead.ok) {
        return null;
      }
      blocks.push(textBlockOf(linkRead.data));
      if (linkRead.data.updated.length > 0) {
        linkedUpdatedAt[link.key] = linkRead.data.updated;
      }
    }

    if (parentRead !== null && parentRead.ok) {
      // Assembly orders the parent before linked items; page-reference order follows the text, so
      // the probe keeps the same order to extract the same capped reference list.
      blocks.splice(1, 0, textBlockOf(parentRead.data));
    }

    const pageVersions = await probePageVersions(blocks, deadline);
    if (pageVersions === null) {
      return null;
    }

    const parentUpdatedAt =
      parentRead !== null && parentRead.ok && parentRead.data.updated.length > 0
        ? parentRead.data.updated
        : undefined;

    return {
      ...(workItem.updated.length > 0 ? { workItemUpdatedAt: workItem.updated } : {}),
      ...(parentUpdatedAt === undefined ? {} : { parentUpdatedAt }),
      ...(Object.keys(pageVersions).length > 0 ? { pageVersions } : {}),
      ...(Object.keys(linkedUpdatedAt).length > 0 ? { linkedUpdatedAt } : {}),
    };
  };

  /**
   * Confluence page versions for the references in `blocks`, or null when one cannot be read.
   *
   * No references at all is an empty map, not a null: a work item that links no page has no page
   * version to establish, and that is a complete marker set.
   */
  const probePageVersions = async (
    blocks: readonly IntentTextBlock[],
    deadline: Deadline,
  ): Promise<Record<string, number> | null> => {
    const refs = extractConfluenceRefs(blocks, limits.maxConfluencePages);
    if (refs.length === 0) {
      return {};
    }

    const summaries = deps.confluenceSummaries;
    if (summaries === undefined || deps.assembly.confluence === undefined || !hasBudget(deadline)) {
      return null;
    }

    const reads = await Promise.all(
      refs.map(async (ref) => {
        const parsed = parsePageRef(ref);
        if (parsed === null) {
          return null;
        }
        try {
          return await summaries.readPageSummary(parsed.pageId, deadline);
        } catch {
          return null;
        }
      }),
    );

    const pageVersions: Record<string, number> = {};
    for (const result of reads) {
      if (result === null || result.omitted) {
        return null;
      }
      const summary = result.data;
      if (typeof summary?.id !== 'string' || !Number.isFinite(summary.version)) {
        return null;
      }
      pageVersions[summary.id] = summary.version;
    }

    return pageVersions;
  };

  /* ---------------------------------------------------------------------- */
  /* Cache reads and writes (derived data, never fatal)                     */
  /* ---------------------------------------------------------------------- */

  const cacheHit = async (
    workItemKey: string,
    markers: ContractSourceMarkers,
    at: string,
  ): Promise<StoredContract | null> => {
    let stored: StoredContract | null;
    try {
      stored = await deps.contracts.cached(workItemKey, markers, { now: at });
    } catch {
      // A damaged or unreachable cache entry is a miss. Assembly is the fallback, and it is
      // correct — just slower.
      logger?.warn('contract.cacheReadFailed', { workItemKey });
      return null;
    }

    if (stored === null) {
      return null;
    }
    if (!withinTtl(stored.contract.assembledAt, at, cacheTtlMs)) {
      // Markers cannot see a Teamwork Graph change; the TTL bounds how long that can hide.
      return null;
    }
    return stored;
  };

  const recordInCache = async (
    contract: IntentContract,
    markers: ContractSourceMarkers,
    at: string,
  ): Promise<void> => {
    try {
      await deps.contracts.cache(contract, markers, { now: at });
    } catch {
      logger?.warn('contract.cacheWriteFailed', {
        workItemKey: contract.workItemKey,
        version: contract.version,
      });
    }
  };

  /* ---------------------------------------------------------------------- */
  /* Versioning (Req 2.1, 2.2, 2.3, 2.4)                                    */
  /* ---------------------------------------------------------------------- */

  /**
   * True when an assembly describes intent rather than a failed read.
   *
   * The work item is the one source without which there is nothing to version: every other
   * category can be omitted and still leave a contract that says what the item authorizes.
   */
  const isVersionable = (contract: IntentContract): boolean =>
    contract.contextCompleteness.categories.WORK_ITEM.state !== 'POSSIBLY_OMITTED';

  /**
   * Stores `assembled` as the next version, or hands back the stored latest when its content is
   * unchanged (Req 2.1, 2.2, 2.3) — both decided by `nextVersion` inside the repository.
   *
   * `amendedBy` reaches this function from exactly one caller, the guarded amend path.
   */
  const persist = async (
    assembled: AssembledContract,
    amendedBy: AccountId | null,
    at: string,
  ): Promise<ContractResult> => {
    if (!isVersionable(assembled.contract)) {
      return {
        contract: assembled.contract,
        provenance: 'UNPERSISTED',
        contentHash: assembled.contract.contentHash,
        version: UNVERSIONED,
        previousVersion: null,
        markers: assembled.markers,
        hashVerified: true,
      };
    }

    // A storage fault here is not swallowed: a CONFLICT means another invocation already wrote a
    // different contract at this version, and immutability makes re-assembly the only answer.
    const saved = await deps.contracts.save(assembled.contract, {
      amendedBy,
      now: at,
    });

    await recordInCache(saved.contract, assembled.markers, at);

    const amender = saved.contract.amendedBy;

    return {
      contract: saved.contract,
      provenance: saved.created ? 'CREATED' : 'REUSED',
      contentHash: saved.contentHash,
      version: saved.contract.version,
      previousVersion: saved.previousVersion,
      markers: assembled.markers,
      hashVerified: true,
      ...(amender === undefined ? {} : { amendedBy: amender }),
    };
  };

  /* ---------------------------------------------------------------------- */
  /* Entry points                                                           */
  /* ---------------------------------------------------------------------- */

  /**
   * Assembles and versions, with the cache consulted only when `access` is a positive answer.
   *
   * Shared by the read path and the amend path so that versioning, caching, and the
   * never-persist-a-failed-read rule have one implementation. `amendedBy` is the only difference
   * between them, and it is typed so only the guarded path can supply one.
   */
  const assembleAndVersion = async (
    workItemKey: string,
    actor: Actor,
    deadline: Deadline,
    options: { readonly access: ReadAccess; readonly amendedBy: AccountId | null },
  ): Promise<ContractResult> => {
    const at = now();
    const jira = memoizeWorkItems(deps.assembly.jira);
    const assembler = createIntentContractAssembler({ ...deps.assembly, jira });

    if (options.access === 'READABLE' && options.amendedBy === null) {
      const markers = await probeMarkers(workItemKey, jira, deadline);
      if (markers !== null) {
        const hit = await cacheHit(workItemKey, markers, at);
        if (hit !== null) {
          const amender = hit.contract.amendedBy;
          return {
            contract: hit.contract,
            provenance: 'CACHE',
            contentHash: hit.contentHash,
            version: hit.version,
            previousVersion: null,
            markers,
            hashVerified: hit.hashVerified,
            ...(amender === undefined ? {} : { amendedBy: amender }),
          };
        }
      }
    }

    const assembled = await assembler.assemble(workItemKey, actor, deadline);
    return persist(assembled, options.amendedBy, at);
  };

  const getOrAssemble = async (
    workItemKey: string,
    actor: Actor,
    deadline: Deadline,
  ): Promise<ContractResult> => {
    const access = await readAccess(workItemKey, deadline);
    if (access === 'DENIED') {
      throw new ContractAccessDeniedError(workItemKey, 'BROWSE_DENIED');
    }

    return assembleAndVersion(workItemKey, actor, deadline, { access, amendedBy: null });
  };

  /**
   * The amend path. Takes an {@link AmendingUser}, so it cannot be reached without the Req 2.5
   * guard, and bypasses the cache: a refresh means "read the sources again".
   */
  const amend = async (
    workItemKey: string,
    user: AmendingUser,
    deadline: Deadline,
  ): Promise<ContractResult> =>
    assembleAndVersion(workItemKey, user, deadline, {
      access: 'READABLE',
      amendedBy: user.accountId,
    });

  const refresh = async (
    workItemKey: string,
    actor: Actor,
    deadline: Deadline,
  ): Promise<ContractResult> => {
    // Origin first: Req 2.5 is unconditional, so an agent holding edit permission is still
    // refused, and the refusal is recorded whatever Jira would have said.
    const user = await requireAmendingUser(workItemKey, actor);
    await requireEditAccess(workItemKey, deadline);
    return amend(workItemKey, user, deadline);
  };

  const getVersion = async (
    workItemKey: string,
    version: number,
    deadline: Deadline,
  ): Promise<StoredContract | null> => {
    const access = await readAccess(workItemKey, deadline);
    if (access !== 'READABLE') {
      throw new ContractAccessDeniedError(
        workItemKey,
        access === 'DENIED' ? 'BROWSE_DENIED' : 'PERMISSION_UNDETERMINED',
      );
    }

    const stored = await deps.contracts.get(workItemKey, version);
    if (stored !== null && !stored.hashVerified) {
      logger?.warn('contract.storedHashMismatch', { workItemKey, version });
    }
    return stored;
  };

  return { getOrAssemble, refresh, getVersion };
};
