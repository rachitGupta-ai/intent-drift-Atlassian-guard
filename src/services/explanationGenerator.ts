/**
 * The Explanation_Generator: why a Verdict came out the way it did (Req 14, 17.3).
 *
 * Two explanations of the same Verdict live here, and the difference between them is the whole
 * point of the module:
 *
 * - The **template** is deterministic, assembled from the Verdict and the Intent_Contract by
 *   string concatenation, and always present (Req 14.1, 14.3). It is what the issue panel renders,
 *   what the write-back comment carries, and what the MCP pre-flight returns. Nothing about it can
 *   fail, so nothing about it is allowed to be optional.
 * - The **narrative** is a short natural-language summary produced by the LLM (Req 14.2). It is a
 *   bonus. It goes through the spend guard and the request's deadline, and every way it can go
 *   wrong — disabled, refused, timed out, unparseable, a client that throws — ends in the template
 *   standing alone (Req 14.3). A narrative is never allowed to delay, block, or change a Verdict:
 *   by the time this module runs, the Verdict has already been decided by
 *   `src/core/decisionEngine.ts`, and nothing here can reach back into it.
 *
 * ## Evidence, not invention
 *
 * Every path, criterion id, team, source ref, and reason code the explanation names is copied out
 * of the Intent_Contract or out of the scoring run's own evidence. The module has no opinion of
 * its own about a change:
 *
 * | Named in the explanation | Read from |
 * |---|---|
 * | action, deciding rule, drift score, reason codes, matched rules | {@link Verdict} |
 * | per-component scores and exclusion reasons | {@link Verdict.componentScores} |
 * | out-of-scope / in-scope paths | the `scope` component's `ScopeMismatchDetail` |
 * | per-criterion assessments, coverage provider and model | the `criteria` component's detail |
 * | impacted teams and dependents | the `blast` component's `BlastRadiusDetail` |
 * | citations, criterion ids and text | {@link IntentContract.intentSources} and `acceptanceCriteria` |
 * | partial-context categories | {@link IntentContract.contextCompleteness} |
 *
 * Component `detail` is deliberately *not* persisted on a Verdict (see `recordComponentScores`),
 * so the live `ComponentScores` from the scoring run are passed in alongside. When they are absent
 * — explaining a Verdict read back from the audit trail — the template simply says less. It never
 * fills the gap with a guess: an invented path or a fabricated "criterion not addressed" would be
 * read as evidence, and acted on.
 *
 * Criterion ids are cross-checked against the contract before they are named, so a provider that
 * volunteered an id nobody asked about cannot get it into the explanation, and citations are built
 * only from Intent_Sources that carry a usable `ref` (Req 14.4).
 *
 * ## Determinism and redaction
 *
 * The template reads no clock, no random source, and no object's key order: components are walked
 * in `COMPONENT_KEYS` order, completeness categories in `COMPLETENESS_CATEGORIES` order, citations
 * sorted by category then ref, and every evidence list sorted and deduplicated. The same Verdict
 * and contract therefore render byte-identically, whatever order the evidence arrived in.
 *
 * Every string drawn from outside the app — criterion text, source titles, changed paths, team
 * names — goes through {@link redactSecrets} on its way into the template, the suggestions, the
 * citations, *and* the narrative prompt, and the assembled template is filtered once more before
 * it is returned. The narrative prompt is built from the already-redacted template, so the LLM
 * sees nothing the panel would not (Req 6.7, 22.5).
 *
 * ## Layering
 *
 * This is the services layer: it composes the core and takes its platform dependencies by
 * injection. It makes no Jira, Confluence, or Teamwork Graph call of its own, decides nothing that
 * belongs to the decision chain, and recomputes no score. The LLM client, the spend guard, and the
 * timer are all interfaces ({@link ExplanationGeneratorDeps}) so tests drive fakes and no test
 * spends a cent.
 */

import { estimateTokens } from '../core/coverage/modelSelect';
import { DECIDING_RULES, type DecidingRule } from '../core/decisionEngine';
import type { Deadline } from '../core/deadline';
import { redactSecrets, type SecretPattern } from '../core/redact';
import { readCoverageProvenance, type ComponentScores } from '../core/scoring/driftScorer';
import {
  WORST_CASE,
  type GrantedReservation,
  type LlmSpendGuard,
  type ReconcileUsage,
} from '../core/spend/spendGuard';
import {
  ASSESSMENTS,
  COMPLETENESS_CATEGORIES,
  COMPONENT_KEYS,
  INTENT_SOURCE_CATEGORIES,
  REASON_CODES,
  type AcceptanceCriterion,
  type Assessment,
  type ComponentKey,
  type ComponentResult,
  type CoverageProviderKind,
  type DriftConfiguration,
  type Environment,
  type IntentContract,
  type IntentSourceCategory,
  type ReasonCode,
  type Verdict,
  type VerdictAction,
} from '../core/types';

/* -------------------------------------------------------------------------- */
/* Output shapes                                                              */
/* -------------------------------------------------------------------------- */

/**
 * One Intent_Source the explanation cites, by title and link (Req 14.4).
 *
 * `ref` is the contract's own identifier for the source: an ARI or a URL (Req 1.3). `url` is set
 * only when that ref is an `http(s)` link the UI can navigate to — an ARI is an identity, not a
 * destination, and presenting one as a hyperlink would produce a dead link in the panel.
 */
export interface SourceCitation {
  /** The `IntentSource.ref` exactly as the contract recorded it. */
  readonly ref: string;
  /** The source title, redacted; falls back to the ref when the contract carried no title. */
  readonly title: string;
  readonly category: IntentSourceCategory;
  /** Navigable link, when `ref` is an `http(s)` URL. */
  readonly url?: string;
  /** Acceptance_Criterion ids the contract extracted from this source, sorted. */
  readonly criterionIds: readonly string[];
}

/** One Acceptance_Criterion named by the explanation. The id is always a contract id. */
export interface CriterionReference {
  readonly id: string;
  /** The criterion text, collapsed, redacted, and truncated for display. */
  readonly text: string;
  /** `ref` of the Intent_Source the criterion came from, when the contract recorded one. */
  readonly sourceRef?: string;
}

/**
 * The structured evidence behind the template, in the shape the MCP pre-flight returns (Req 17.3):
 * out-of-scope paths, unaddressed criteria, and the corrective suggestions.
 *
 * Exposed so a surface never has to parse the rendered template back into data. Every list is
 * sorted, deduplicated, and capped; the `*Total` counts say how much was found, which may exceed
 * what is listed.
 */
export interface ExplanationEvidence {
  /** Changed paths matching no Declared_Area (Req 5.1, 5.3). */
  readonly outOfScopePaths: readonly string[];
  readonly outOfScopePathTotal: number;
  /** Criteria assessed `NOT_ADDRESSED` (Req 6.2). */
  readonly unaddressedCriteria: readonly CriterionReference[];
  readonly unaddressedCriteriaTotal: number;
  /** Criteria assessed `PARTIAL`. */
  readonly partialCriteria: readonly CriterionReference[];
  readonly partialCriteriaTotal: number;
  /** Impacted non-owning teams, labelled by name where the graph exposed one (Req 7.3). */
  readonly impactedTeams: readonly string[];
  readonly impactedTeamTotal: number;
  /** Context_Completeness categories reported `POSSIBLY_OMITTED` (Req 3.1, 3.5). */
  readonly partialContextCategories: readonly string[];
  /** Which provider produced the Criteria_Coverage score, when one did. */
  readonly coverageProvider?: CoverageProviderKind;
  readonly coverageModel?: string;
}

/**
 * The explanation of one Verdict (design: `Explanation`).
 *
 * `template`, `narrative`, `citations`, and `suggestions` are the design's four fields.
 * `evidence` and `narrativeOmittedReason` are additive: the first spares every surface from
 * re-deriving Req 17.3's lists out of prose, and the second records *why* a narrative is missing,
 * which is what lets the admin page distinguish "the LLM is switched off" from "the budget is
 * spent" without changing anything a user sees.
 */
export interface Explanation {
  /** Deterministic, always present (Req 14.1, 14.3). */
  readonly template: string;
  /** The LLM summary, grounded only in the template's facts (Req 14.2); absent on any failure. */
  readonly narrative?: string;
  /** Title and link per referenced Intent_Source (Req 14.4). */
  readonly citations: readonly SourceCitation[];
  /** Corrective hints derived from the evidence, surfaced to MCP pre-flight (Req 17.3). */
  readonly suggestions: readonly string[];
  readonly evidence: ExplanationEvidence;
  /** Why no narrative was produced; absent when one was, or when none was attempted. */
  readonly narrativeOmittedReason?: ReasonCode;
}

/* -------------------------------------------------------------------------- */
/* Limits                                                                     */
/* -------------------------------------------------------------------------- */

/** Out-of-scope paths listed before the remainder collapses into a count. */
export const MAX_LISTED_PATHS = 10;
/** Criteria listed per assessment band. */
export const MAX_LISTED_CRITERIA = 10;
/** Impacted teams listed. */
export const MAX_LISTED_TEAMS = 10;
/** Dependent work items and services listed. */
export const MAX_LISTED_DEPENDENTS = 5;
/** Intent_Sources cited. */
export const MAX_CITATIONS = 25;
/** Longest criterion text carried into the template or a citation. */
export const MAX_CRITERION_TEXT = 140;
/** Longest title carried into a citation. */
export const MAX_TITLE_LENGTH = 120;
/** Longest narrative kept; a longer reply is truncated rather than discarded. */
export const MAX_NARRATIVE_LENGTH = 1_200;

/* -------------------------------------------------------------------------- */
/* Small readers over data that may be damaged                                */
/* -------------------------------------------------------------------------- */

const trimmed = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const text = value.trim();
  return text.length === 0 ? undefined : text;
};

const asArray = <T>(value: readonly T[] | null | undefined): readonly T[] =>
  Array.isArray(value) ? value : [];

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

const countOf = (value: unknown): number =>
  isFiniteNumber(value) && value > 0 ? Math.floor(value) : 0;

/** Sorts by UTF-16 code unit: stable across locales, which `localeCompare` is not. */
const byCodeUnits = (first: string, second: string): number =>
  first < second ? -1 : first > second ? 1 : 0;

/** Deduplicated and sorted; the order evidence arrived in cannot reach the output. */
const sortedUnique = (values: readonly string[]): string[] =>
  [...new Set(values)].sort(byCodeUnits);

/** Whitespace collapsed onto one line, so a multi-line description cannot break the layout. */
const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

const truncate = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;

/**
 * The one way external text enters the explanation: collapsed, redacted, truncated.
 *
 * Redaction runs on every field rather than only on the assembled template, because the
 * citations, the suggestions, and the structured evidence are returned as data and travel to
 * surfaces that never read the template (Req 6.7, 22.5).
 */
const clean = (value: unknown, patterns: readonly SecretPattern[], max: number): string => {
  const text = trimmed(value);
  return text === undefined ? '' : truncate(redactSecrets(collapse(text), patterns), max);
};

/** A score as the template prints it: two decimals, or `unavailable`. */
const formatScore = (value: number | 'EXCLUDED' | 'UNAVAILABLE' | undefined): string =>
  isFiniteNumber(value) ? clamp01(value).toFixed(2) : 'unavailable';

/** `a, b, c (+4 more)`; empty when nothing is listed. */
const formatList = (items: readonly string[], total: number): string => {
  if (items.length === 0) {
    return '';
  }
  const hidden = Math.max(0, total - items.length);
  return hidden === 0 ? items.join(', ') : `${items.join(', ')} (+${hidden} more)`;
};

const isUrl = (ref: string): boolean => /^https?:\/\//i.test(ref);

/* -------------------------------------------------------------------------- */
/* The vocabulary the template renders (Req 14.1)                             */
/* -------------------------------------------------------------------------- */

/** Headline per Verdict action. One line, so a panel can show it without the rest. */
const ACTION_HEADLINE: Record<VerdictAction, string> = {
  ALLOW: 'ALLOW — this change is consistent with the declared intent.',
  ASK: 'ASK — this change needs a human decision before it proceeds.',
  BLOCK: 'BLOCK — this change is blocked until it is corrected or overridden.',
};

/** Component labels, in the reader's language rather than the scorer's keys. */
const COMPONENT_LABEL: Record<ComponentKey, string> = {
  scope: 'Scope mismatch',
  criteria: 'Criteria coverage',
  blast: 'Blast radius',
};

/**
 * Plain-language rendering of each chain step that can decide a Verdict, keyed by the
 * `DECIDING_RULES` constant the decision chain stamps on `Verdict.decidingRule`.
 *
 * The decision chain is the authority on what happened; this table only translates it. An
 * unrecognized value is printed verbatim rather than guessed at, so a step added to the chain
 * surfaces as an unexplained token instead of a plausible lie.
 */
const DECIDING_RULE_TEXT: Record<DecidingRule, string> = {
  [DECIDING_RULES.ENGINE_ERROR]:
    'an unexpected error was caught while producing the verdict, so the check failed safe',
  [DECIDING_RULES.DECISION_TIMEOUT]:
    'the decision budget was spent before a score was reached, so the check failed safe',
  [DECIDING_RULES.INSUFFICIENT_INTENT]:
    'the work item holds no usable intent to judge the change against',
  [DECIDING_RULES.NO_LINKED_INTENT]: 'the change references no work item',
  [DECIDING_RULES.PROTECTED_AREA]:
    'the change touches a protected area, which blocks whatever the score is',
  [DECIDING_RULES.POLICY_DENY]: 'a policy rule denied the change',
  [DECIDING_RULES.BLAST_RADIUS_FLOOR]:
    'the change reaches enough other teams to require a human decision',
  [DECIDING_RULES.THRESHOLD]: 'the drift score fell in this band of the configured thresholds',
  [DECIDING_RULES.SCORE_UNAVAILABLE]:
    'no scoring component could produce a score, so the check failed safe',
  [DECIDING_RULES.CALIBRATION_CLAMP]:
    'the project is still calibrating, so a score-derived block was softened to a question',
  [DECIDING_RULES.AGENT_CONTAINMENT]:
    'the change is agent-authored with no accountable human, so it cannot pass silently',
  [DECIDING_RULES.POLICY_REQUIRE_APPROVAL]: 'a policy rule requires approval for this change',
};

/** Plain-language rendering of every Reason_Code the app can attach to a Verdict. */
const REASON_CODE_TEXT: Record<ReasonCode, string> = {
  INSUFFICIENT_INTENT: 'the work item has no description, criteria, or linked sources',
  PARTIAL_CONTEXT: 'some intent sources could not be read, so absence is not evidence here',
  NO_LINKED_INTENT: 'the change references no work item',
  AGENT_CONTRACT_MUTATION_REJECTED: 'an agent attempted to change the intent contract',
  LLM_INVALID_RESPONSE: 'the coverage model returned an unusable answer',
  LLM_TIMEOUT: 'the coverage model did not answer within its allotment',
  LLM_DISABLED: 'the coverage model is switched off for this site',
  BLAST_RADIUS_UNAVAILABLE: 'team ownership and dependencies could not be resolved',
  PROTECTED_AREA: 'the change touches a protected area',
  CALIBRATION_CLAMP: 'the project has too little history to block on score alone',
  AGENT_CONTAINMENT: 'the change is agent-authored with no accountable human',
  DECISION_TIMEOUT: 'the decision budget was spent',
  ENGINE_ERROR: 'an unexpected error was caught while producing the verdict',
  SCORE_UNAVAILABLE: 'no scoring component produced a score',
  SELF_APPROVAL_REJECTED: 'the approver was the author, operator, or requester',
  AGENT_APPROVAL_REJECTED: 'the approval did not come from a human interaction',
  POLICY_DENY: 'a policy rule denied the change',
  POLICY_REQUIRE_APPROVAL: 'a policy rule requires approval',
  PREFLIGHT: 'this was a pre-flight check, before any pull request',
  LLM_BUDGET_EXHAUSTED: 'the monthly model budget is spent',
  LLM_DAILY_CAP: 'the daily model call cap is reached',
  COVERAGE_DETERMINISTIC_FALLBACK:
    'criteria coverage came from the deterministic fallback rather than the model',
};

const KNOWN_REASON_CODES: readonly string[] = REASON_CODES;
const KNOWN_ASSESSMENTS: readonly string[] = ASSESSMENTS;
const CATEGORY_RANK: Record<IntentSourceCategory, number> = Object.freeze(
  Object.fromEntries(
    INTENT_SOURCE_CATEGORIES.map((category, index) => [category, index]),
  ) as Record<IntentSourceCategory, number>,
);

/** The policy-rule id embedded in a `POLICY_DENY:<id>` deciding rule, when there is one. */
export const denyRuleId = (decidingRule: string | undefined): string | undefined => {
  const rule = trimmed(decidingRule);
  if (rule === undefined || !rule.startsWith(`${DECIDING_RULES.POLICY_DENY}:`)) {
    return undefined;
  }
  return trimmed(rule.slice(DECIDING_RULES.POLICY_DENY.length + 1));
};

/**
 * `PROTECTED_AREA — the change touches a protected area, …`, naming the rule for a policy deny.
 *
 * Faithful to the chain's vocabulary: a step the table does not know is printed as it was
 * recorded, with no explanation attached.
 */
export const describeDecidingRule = (decidingRule: string | undefined): string => {
  const rule = trimmed(decidingRule);
  if (rule === undefined) {
    return 'not recorded';
  }

  const ruleId = denyRuleId(rule);
  if (ruleId !== undefined) {
    return `${rule} — ${DECIDING_RULE_TEXT[DECIDING_RULES.POLICY_DENY]} (${ruleId})`;
  }

  const text = (DECIDING_RULE_TEXT as Record<string, string | undefined>)[rule];
  return text === undefined ? rule : `${rule} — ${text}`;
};

/** `PARTIAL_CONTEXT: some intent sources could not be read…`, or the bare code when unknown. */
export const describeReasonCode = (code: string): string => {
  const text = (REASON_CODE_TEXT as Record<string, string | undefined>)[code];
  return text === undefined ? code : `${code}: ${text}`;
};

/* -------------------------------------------------------------------------- */
/* Component evidence                                                         */
/* -------------------------------------------------------------------------- */

/** What the `scope` component reported, read structurally off its `ScopeMismatchDetail`. */
interface ScopeEvidence {
  readonly unmatchedPaths: string[];
  readonly matchedPathCount: number;
  readonly consideredPathCount: number;
  readonly declaredAreaCount: number;
}

/** What the `criteria` component reported, lined up against the contract's own criteria. */
interface CriteriaEvidence {
  readonly notAddressed: CriterionReference[];
  readonly partial: CriterionReference[];
  readonly addressedCount: number;
  readonly assessedCount: number;
  readonly criteriaCount: number;
  readonly provider?: CoverageProviderKind;
  readonly model?: string;
  readonly fallbackUsed: boolean;
}

/** What the `blast` component reported, read structurally off its `BlastRadiusDetail`. */
interface BlastEvidence {
  readonly teams: string[];
  readonly teamCount: number;
  readonly dependents: string[];
  readonly dependentCount: number;
}

/**
 * Reads the Scope_Mismatch evidence (Req 5.1, 5.3).
 *
 * Structural rather than typed: `ComponentResult.detail` is `unknown` by design, and a service
 * that trusted its shape would throw on a Verdict explained from a different app version. A
 * missing or unrecognized detail yields empty evidence, and the template then says nothing about
 * paths rather than something invented.
 */
const readScopeEvidence = (
  result: ComponentResult | undefined,
  patterns: readonly SecretPattern[],
): ScopeEvidence => {
  const detail = asRecord(result?.detail);
  const unmatched = asArray(detail?.unmatchedPaths as readonly unknown[] | undefined)
    .map((path) => clean(path, patterns, MAX_TITLE_LENGTH))
    .filter((path) => path.length > 0);
  const matched = asArray(detail?.matchedPaths as readonly unknown[] | undefined).filter(
    (path) => trimmed(path) !== undefined,
  );
  const unique = sortedUnique(unmatched);

  return {
    unmatchedPaths: unique,
    matchedPathCount: matched.length,
    consideredPathCount: countOf(detail?.consideredPathCount) || unique.length + matched.length,
    declaredAreaCount: countOf(detail?.declaredAreaCount),
  };
};

/**
 * Reads the Criteria_Coverage evidence (Req 6.1, 6.2).
 *
 * The assessments are walked *through the contract's criteria*, not through the provider's reply:
 * an id the contract does not carry is dropped, which is what guarantees every criterion the
 * explanation names is a real one. Provider and model come from `readCoverageProvenance`, the same
 * reader the composite scorer uses, so the explanation cannot disagree with the Verdict about
 * which provider answered.
 */
const readCriteriaEvidence = (
  result: ComponentResult | undefined,
  criteria: readonly AcceptanceCriterion[],
  patterns: readonly SecretPattern[],
): CriteriaEvidence => {
  const detail = asRecord(result?.detail);
  const raw = asRecord(detail?.assessments);
  const assessments = new Map<string, Assessment>();

  if (raw !== null) {
    for (const [id, value] of Object.entries(raw)) {
      const key = trimmed(id);
      if (key !== undefined && typeof value === 'string' && KNOWN_ASSESSMENTS.includes(value)) {
        assessments.set(key, value as Assessment);
      }
    }
  }

  const notAddressed: CriterionReference[] = [];
  const partial: CriterionReference[] = [];
  let addressedCount = 0;
  let assessedCount = 0;

  for (const criterion of criteria) {
    const id = trimmed(criterion?.id);
    if (id === undefined) {
      continue;
    }
    const assessment = assessments.get(id);
    if (assessment === undefined) {
      continue;
    }
    assessedCount += 1;

    const sourceRef = trimmed(criterion.sourceRef);
    const reference: CriterionReference = {
      id,
      text: clean(criterion.text, patterns, MAX_CRITERION_TEXT),
      ...(sourceRef === undefined ? {} : { sourceRef }),
    };

    if (assessment === 'NOT_ADDRESSED') {
      notAddressed.push(reference);
    } else if (assessment === 'PARTIAL') {
      partial.push(reference);
    } else {
      addressedCount += 1;
    }
  }

  const provenance = readCoverageProvenance(result);

  return {
    notAddressed,
    partial,
    addressedCount,
    assessedCount,
    criteriaCount: countOf(detail?.criteriaCount) || criteria.length,
    ...(provenance.provider === undefined ? {} : { provider: provenance.provider }),
    ...(provenance.model === undefined ? {} : { model: provenance.model }),
    fallbackUsed: provenance.fallbackUsed,
  };
};

/** `Payments (ari:cloud:teams::team/42)`, or the ARI alone when the graph exposed no name. */
const labelRow = (
  row: unknown,
  nameField: 'name' | 'title',
  patterns: readonly SecretPattern[],
): string | null => {
  const record = asRecord(row);
  if (record === null) {
    return null;
  }
  const ari = trimmed(record.ari);
  if (ari === undefined) {
    return null;
  }
  const name = clean(record[nameField], patterns, MAX_TITLE_LENGTH);
  const safeAri = clean(ari, patterns, MAX_TITLE_LENGTH);
  return name.length === 0 ? safeAri : `${name} (${safeAri})`;
};

/**
 * Reads the Blast_Radius evidence (Req 7.3).
 *
 * `teamCount` is taken from the detail field the component states explicitly — the same field the
 * decision chain reads for the ASK floor (Req 10.4) — rather than re-derived from the list, so the
 * explanation and the verdict always agree about how many teams were impacted.
 */
const readBlastEvidence = (
  result: ComponentResult | undefined,
  patterns: readonly SecretPattern[],
): BlastEvidence => {
  const detail = asRecord(result?.detail);
  const teams = sortedUnique(
    asArray(detail?.impactedTeams as readonly unknown[] | undefined)
      .map((row) => labelRow(row, 'name', patterns))
      .filter((label): label is string => label !== null),
  );
  const dependents = sortedUnique(
    asArray(detail?.dependents as readonly unknown[] | undefined)
      .map((row) => labelRow(row, 'title', patterns))
      .filter((label): label is string => label !== null),
  );

  return {
    teams,
    teamCount: countOf(detail?.teamCount) || teams.length,
    dependents,
    dependentCount: countOf(detail?.dependentCount) || dependents.length,
  };
};

/* -------------------------------------------------------------------------- */
/* Citations (Req 14.4)                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Cites the contract's Intent_Sources by title and link (Req 14.4).
 *
 * Every source the contract recorded is cited: the contract *is* the intent the change was judged
 * against, so each of its sources contributed to the Verdict whether or not the template happens
 * to name it. Sources with no usable `ref` are dropped — a citation without an identity cannot be
 * followed, and the ref is what the criterion links point at.
 *
 * Deterministic: deduplicated by ref, first title wins, ordered by source category then ref.
 */
export const buildCitations = (
  contract: IntentContract,
  patterns: readonly SecretPattern[] = [],
): SourceCitation[] => {
  const criteriaBySource = new Map<string, string[]>();
  for (const criterion of asArray(contract?.acceptanceCriteria)) {
    const id = trimmed(criterion?.id);
    const ref = trimmed(criterion?.sourceRef);
    if (id === undefined || ref === undefined) {
      continue;
    }
    const existing = criteriaBySource.get(ref);
    if (existing === undefined) {
      criteriaBySource.set(ref, [id]);
    } else {
      existing.push(id);
    }
  }

  const seen = new Set<string>();
  const citations: SourceCitation[] = [];

  for (const source of asArray(contract?.intentSources)) {
    const ref = trimmed(source?.ref);
    if (ref === undefined || seen.has(ref)) {
      continue;
    }
    seen.add(ref);

    const category: IntentSourceCategory = (
      INTENT_SOURCE_CATEGORIES as readonly string[]
    ).includes(source?.category)
      ? source.category
      : 'WORK_ITEM';
    const title = clean(source?.title, patterns, MAX_TITLE_LENGTH);
    const safeRef = clean(ref, patterns, MAX_TITLE_LENGTH);

    citations.push({
      ref,
      title: title.length === 0 ? safeRef : title,
      category,
      ...(isUrl(ref) ? { url: ref } : {}),
      criterionIds: sortedUnique(criteriaBySource.get(ref) ?? []),
    });
  }

  citations.sort(
    (first, second) =>
      CATEGORY_RANK[first.category] - CATEGORY_RANK[second.category] ||
      byCodeUnits(first.ref, second.ref),
  );

  return citations.slice(0, MAX_CITATIONS);
};

/* -------------------------------------------------------------------------- */
/* Partial context (Req 3.1, 3.5)                                             */
/* -------------------------------------------------------------------------- */

/** `CONFLUENCE_PAGES (NO_PERMISSION)` per category the retrieval could not vouch for. */
const partialContextCategories = (contract: IntentContract): string[] => {
  const categories = asRecord(contract?.contextCompleteness?.categories);
  if (categories === null) {
    return [];
  }

  const omitted: string[] = [];
  for (const category of COMPLETENESS_CATEGORIES) {
    const entry = asRecord(categories[category]);
    if (entry?.state !== 'POSSIBLY_OMITTED') {
      continue;
    }
    const reason = trimmed(entry.reason);
    omitted.push(reason === undefined ? category : `${category} (${reason})`);
  }
  return omitted;
};

/* -------------------------------------------------------------------------- */
/* Component score lines (Req 14.1)                                           */
/* -------------------------------------------------------------------------- */

const weightOf = (cfg: DriftConfiguration, key: ComponentKey): number => {
  const weight = cfg?.weights?.[key];
  return isFiniteNumber(weight) && weight > 0 ? weight : 0;
};

interface Contribution {
  readonly key: ComponentKey;
  readonly value: number;
  readonly weight: number;
  readonly share: number;
  readonly order: number;
}

/**
 * The per-component breakdown, contributors first in descending contribution order (Req 14.1).
 *
 * `share` is the component's part of the renormalized mean — `weight × value / Σ contributing
 * weights` — which is the number that answers "what drove this score". Excluded components follow,
 * in `COMPONENT_KEYS` order, each naming the Reason_Code that excluded it, because a reader needs
 * to know the score was taken over two components rather than three.
 */
const componentLines = (verdict: Verdict, cfg: DriftConfiguration): string[] => {
  const recorded = verdict?.componentScores;
  const contributions: Contribution[] = [];
  const excluded: string[] = [];

  COMPONENT_KEYS.forEach((key, order) => {
    const entry = recorded?.[key];
    const value = entry?.value;
    const reason = trimmed(entry?.reason);

    if (isFiniteNumber(value)) {
      contributions.push({ key, value: clamp01(value), weight: weightOf(cfg, key), share: 0, order });
      return;
    }
    excluded.push(
      `  - ${COMPONENT_LABEL[key]}: excluded${reason === undefined ? '' : ` (${reason})`}`,
    );
  });

  const totalWeight = contributions.reduce((total, entry) => total + entry.weight, 0);
  const shared = contributions.map((entry) => ({
    ...entry,
    share: totalWeight > 0 ? (entry.weight * entry.value) / totalWeight : 0,
  }));

  shared.sort((first, second) => second.share - first.share || first.order - second.order);

  return [
    ...shared.map(
      (entry) =>
        `  - ${COMPONENT_LABEL[entry.key]} ${entry.value.toFixed(2)} (weight ${entry.weight.toFixed(2)}, contributes ${entry.share.toFixed(2)} of the drift score)`,
    ),
    ...excluded,
  ];
};

/* -------------------------------------------------------------------------- */
/* Suggestions (Req 17.3)                                                     */
/* -------------------------------------------------------------------------- */

/** Reason codes whose remedy is "the coverage score is a stand-in; re-run for a sharper one". */
const DEGRADED_COVERAGE_REASONS: readonly ReasonCode[] = [
  'COVERAGE_DETERMINISTIC_FALLBACK',
  'LLM_TIMEOUT',
  'LLM_INVALID_RESPONSE',
  'LLM_BUDGET_EXHAUSTED',
  'LLM_DAILY_CAP',
];

interface SuggestionInput {
  readonly verdict: Verdict;
  readonly contract: IntentContract;
  readonly scope: ScopeEvidence;
  readonly criteria: CriteriaEvidence;
  readonly blast: BlastEvidence;
  readonly partialCategories: readonly string[];
}

/**
 * Corrective suggestions, derived from the evidence rather than from the action (Req 17.3).
 *
 * Each entry names something the developer can actually do, and each is emitted only when the
 * evidence for it exists: out-of-scope paths produce the scope suggestion, criteria assessed
 * `NOT_ADDRESSED` produce the criteria suggestion, resolved impacted teams produce the review
 * suggestion. An ALLOW with clean evidence yields an empty list, which is the honest answer — a
 * filler suggestion on a passing change trains readers to skip the section.
 *
 * Order is fixed: what blocks the check, then what the change should change, then who should look
 * at it, then what would sharpen a degraded reading.
 */
export const buildSuggestions = (input: SuggestionInput): string[] => {
  const { verdict, scope, criteria, blast } = input;
  const reasons = new Set<string>(asArray(verdict?.reasonCodes));
  const suggestions: string[] = [];

  if (reasons.has('NO_LINKED_INTENT')) {
    suggestions.push(
      'Reference the work item this change belongs to (in the branch, commit, or pull request title), then run the check again.',
    );
  }

  if (reasons.has('INSUFFICIENT_INTENT')) {
    suggestions.push(
      'Add a description or acceptance criteria to the work item: there is no recorded intent to judge this change against.',
    );
  }

  if (reasons.has('PROTECTED_AREA')) {
    suggestions.push(
      'Request a project-admin override with a justification, or move the change out of the protected area.',
    );
  }

  const ruleId = denyRuleId(verdict?.decidingRule);
  if (ruleId !== undefined) {
    suggestions.push(
      `Resolve the denying policy rule (${ruleId}) with a project admin, or take the change out of its scope.`,
    );
  }

  if (reasons.has('POLICY_REQUIRE_APPROVAL')) {
    const rules = sortedUnique(
      asArray(verdict?.matchedRules)
        .map((rule) => trimmed(rule))
        .filter((rule): rule is string => rule !== undefined),
    );
    suggestions.push(
      rules.length === 0
        ? 'Request approval on the issue panel: a policy rule requires it for this change.'
        : `Request approval on the issue panel: policy ${rules.length === 1 ? 'rule' : 'rules'} ${formatList(rules.slice(0, MAX_LISTED_TEAMS), rules.length)} ${rules.length === 1 ? 'requires' : 'require'} it.`,
    );
  }

  if (scope.unmatchedPaths.length > 0) {
    const shown = scope.unmatchedPaths.slice(0, MAX_LISTED_PATHS);
    const total = scope.unmatchedPaths.length;
    suggestions.push(
      `Move ${total === 1 ? 'the 1 changed path' : `the ${total} changed paths`} outside the declared areas into a separate change, or extend the work item's declared areas to cover ${total === 1 ? 'it' : 'them'}: ${formatList(shown, total)}.`,
    );
  }

  if (criteria.notAddressed.length > 0) {
    const shown = criteria.notAddressed.slice(0, MAX_LISTED_CRITERIA);
    const total = criteria.notAddressed.length;
    suggestions.push(
      `Address ${total === 1 ? 'the acceptance criterion' : `the ${total} acceptance criteria`} this change does not cover, or split ${total === 1 ? 'it' : 'them'} out of this work item: ${formatList(
        shown.map((criterion) => criterion.id),
        total,
      )}.`,
    );
  }

  if (criteria.partial.length > 0) {
    const shown = criteria.partial.slice(0, MAX_LISTED_CRITERIA);
    const total = criteria.partial.length;
    suggestions.push(
      `Finish ${total === 1 ? 'the partially addressed acceptance criterion' : `the ${total} partially addressed acceptance criteria`}: ${formatList(
        shown.map((criterion) => criterion.id),
        total,
      )}.`,
    );
  }

  if (blast.teams.length > 0) {
    const shown = blast.teams.slice(0, MAX_LISTED_TEAMS);
    suggestions.push(
      `Bring ${blast.teamCount === 1 ? 'the impacted team' : `the ${blast.teamCount} impacted teams`} into the review before merging: ${formatList(shown, blast.teamCount)}.`,
    );
  }

  if (blast.dependents.length > 0) {
    const shown = blast.dependents.slice(0, MAX_LISTED_DEPENDENTS);
    suggestions.push(
      `Check the downstream ${blast.dependentCount === 1 ? 'dependent' : 'dependents'} this change could disturb: ${formatList(shown, blast.dependentCount)}.`,
    );
  }

  if (input.partialCategories.length > 0) {
    suggestions.push(
      `Grant the app access to the omitted intent sources and re-run the check: ${formatList(
        input.partialCategories.slice(0, MAX_LISTED_TEAMS),
        input.partialCategories.length,
      )}.`,
    );
  }

  if (reasons.has('BLAST_RADIUS_UNAVAILABLE')) {
    suggestions.push(
      'Record team ownership and dependency links for the changed areas so blast radius can be scored.',
    );
  }

  if (DEGRADED_COVERAGE_REASONS.some((reason) => reasons.has(reason)) || criteria.fallbackUsed) {
    suggestions.push(
      'Treat the criteria coverage score as a stand-in: it came from the deterministic fallback. Re-run the check when the coverage model is available.',
    );
  }

  if (reasons.has('SCORE_UNAVAILABLE')) {
    suggestions.push(
      'Add declared areas or acceptance criteria to the work item: no scoring component had enough data to produce a score.',
    );
  }

  if (reasons.has('DECISION_TIMEOUT') || reasons.has('ENGINE_ERROR')) {
    suggestions.push('Run the check again: it could not complete, so this verdict failed safe.');
  }

  return [...new Set(suggestions)];
};

/* -------------------------------------------------------------------------- */
/* The template (Req 14.1, 14.3)                                              */
/* -------------------------------------------------------------------------- */

interface TemplateInput extends SuggestionInput {
  readonly cfg: DriftConfiguration;
  readonly citations: readonly SourceCitation[];
  readonly patterns: readonly SecretPattern[];
}

/**
 * Renders the deterministic template (Req 14.1).
 *
 * Fixed section order, each section omitted when it has nothing to say: verdict, deciding rule,
 * drift score against its thresholds, reason codes, component breakdown, out-of-scope paths,
 * unaddressed and partially addressed criteria, impacted teams and dependents, partial-context
 * categories, and the citations.
 *
 * The whole string is passed through {@link redactSecrets} once more on the way out. Every field
 * was already filtered individually; this is the belt to that braces, and redaction is idempotent,
 * so it cannot nest placeholders.
 */
const renderTemplate = (input: TemplateInput): string => {
  const { verdict, contract, cfg, scope, criteria, blast, citations, patterns } = input;
  const action: VerdictAction = (['ALLOW', 'ASK', 'BLOCK'] as readonly string[]).includes(
    verdict?.action,
  )
    ? verdict.action
    : 'ASK';

  const lines: string[] = [ACTION_HEADLINE[action]];

  lines.push(`Deciding rule: ${describeDecidingRule(verdict?.decidingRule)}.`);

  const ask = cfg?.askThreshold;
  const block = cfg?.blockThreshold;
  const thresholds =
    isFiniteNumber(ask) && isFiniteNumber(block)
      ? ` (ask at ${ask.toFixed(2)}, block at ${block.toFixed(2)})`
      : '';
  lines.push(`Drift score: ${formatScore(verdict?.driftScore)}${thresholds}.`);

  const reasonCodes = sortedUnique(
    asArray(verdict?.reasonCodes)
      .map((code) => trimmed(code))
      .filter((code): code is string => code !== undefined && KNOWN_REASON_CODES.includes(code)),
  );
  if (reasonCodes.length > 0) {
    lines.push('Reason codes:');
    for (const code of reasonCodes) {
      lines.push(`  - ${describeReasonCode(code)}`);
    }
  }

  const components = componentLines(verdict, cfg);
  if (components.length > 0) {
    lines.push('Component scores:');
    lines.push(...components);
  }

  if (scope.unmatchedPaths.length > 0) {
    lines.push(
      `Changed paths outside the declared areas (${scope.unmatchedPaths.length} of ${scope.consideredPathCount} considered): ${formatList(
        scope.unmatchedPaths.slice(0, MAX_LISTED_PATHS),
        scope.unmatchedPaths.length,
      )}.`,
    );
  }

  if (criteria.notAddressed.length > 0) {
    lines.push(
      `Unaddressed acceptance criteria (${criteria.notAddressed.length} of ${criteria.criteriaCount}):`,
    );
    for (const criterion of criteria.notAddressed.slice(0, MAX_LISTED_CRITERIA)) {
      lines.push(`  - ${criterion.id}: ${criterion.text}`);
    }
    const hidden = criteria.notAddressed.length - MAX_LISTED_CRITERIA;
    if (hidden > 0) {
      lines.push(`  - (+${hidden} more)`);
    }
  }

  if (criteria.partial.length > 0) {
    lines.push(
      `Partially addressed acceptance criteria (${criteria.partial.length} of ${criteria.criteriaCount}): ${formatList(
        criteria.partial.slice(0, MAX_LISTED_CRITERIA).map((criterion) => criterion.id),
        criteria.partial.length,
      )}.`,
    );
  }

  if (criteria.provider !== undefined) {
    lines.push(
      `Criteria coverage assessed by ${criteria.provider}${criteria.model === undefined ? '' : ` (${criteria.model})`}${criteria.fallbackUsed ? ', after the configured provider failed' : ''}.`,
    );
  }

  if (blast.teams.length > 0) {
    lines.push(
      `Impacted teams (${blast.teamCount}): ${formatList(blast.teams.slice(0, MAX_LISTED_TEAMS), blast.teamCount)}.`,
    );
  }

  if (blast.dependents.length > 0) {
    lines.push(
      `Impacted dependents (${blast.dependentCount}): ${formatList(blast.dependents.slice(0, MAX_LISTED_DEPENDENTS), blast.dependentCount)}.`,
    );
  }

  if (input.partialCategories.length > 0) {
    lines.push(
      `Intent sources that could not be read (absence is not evidence here): ${formatList(
        input.partialCategories.slice(0, MAX_LISTED_TEAMS),
        input.partialCategories.length,
      )}.`,
    );
  }

  if (citations.length > 0) {
    lines.push('Intent sources:');
    for (const citation of citations) {
      const criteriaNote =
        citation.criterionIds.length === 0
          ? ''
          : ` — criteria ${formatList(citation.criterionIds.slice(0, MAX_LISTED_CRITERIA), citation.criterionIds.length)}`;
      lines.push(`  - ${citation.category} ${citation.title} [${citation.ref}]${criteriaNote}`);
    }
  }

  const workItemKey = trimmed(contract?.workItemKey);
  const contractVersion = countOf(contract?.version) || countOf(verdict?.contractVersion);
  lines.push(
    `Judged against ${workItemKey === undefined ? 'the intent contract' : `${workItemKey} intent contract`} version ${contractVersion}, configuration version ${countOf(verdict?.configVersion)}.`,
  );

  return redactSecrets(lines.join('\n'), patterns);
};

/* -------------------------------------------------------------------------- */
/* The deterministic explanation                                              */
/* -------------------------------------------------------------------------- */

/** What one explanation is built from. `components` carries the evidence a Verdict does not. */
export interface ExplanationRequest {
  readonly verdict: Verdict;
  readonly contract: IntentContract;
  readonly cfg: DriftConfiguration;
  /**
   * Component_Scores from the scoring run, whose `detail` holds the out-of-scope paths,
   * per-criterion assessments, and impacted teams. Absent when a stored Verdict is explained; the
   * template then names only what the Verdict itself recorded.
   */
  readonly components?: ComponentScores;
  /** Site-configured redaction patterns, added to the built-in classes (Req 22.5). */
  readonly secretPatterns?: readonly SecretPattern[];
}

/**
 * Builds the deterministic explanation: template, citations, suggestions, evidence (Req 14.1,
 * 14.4, 17.3).
 *
 * Pure. No clock, no randomness, no I/O, no LLM — which is why it is the part that is always
 * present, and why the same Verdict always explains identically.
 */
export const buildExplanation = (request: ExplanationRequest): Explanation => {
  const { verdict, contract, cfg } = request;
  const patterns = request.secretPatterns ?? [];
  const components = request.components;

  const criteriaList = asArray(contract?.acceptanceCriteria);
  const scope = readScopeEvidence(components?.scope, patterns);
  const criteria = readCriteriaEvidence(components?.criteria, criteriaList, patterns);
  const blast = readBlastEvidence(components?.blast, patterns);
  const partialCategories = partialContextCategories(contract);
  const citations = buildCitations(contract, patterns);

  const shared = { verdict, contract, scope, criteria, blast, partialCategories };

  const template = renderTemplate({ ...shared, cfg, citations, patterns });

  const suggestions = buildSuggestions(shared);

  const evidence: ExplanationEvidence = {
    outOfScopePaths: scope.unmatchedPaths.slice(0, MAX_LISTED_PATHS),
    outOfScopePathTotal: scope.unmatchedPaths.length,
    unaddressedCriteria: criteria.notAddressed.slice(0, MAX_LISTED_CRITERIA),
    unaddressedCriteriaTotal: criteria.notAddressed.length,
    partialCriteria: criteria.partial.slice(0, MAX_LISTED_CRITERIA),
    partialCriteriaTotal: criteria.partial.length,
    impactedTeams: blast.teams.slice(0, MAX_LISTED_TEAMS),
    impactedTeamTotal: blast.teamCount,
    partialContextCategories: partialCategories,
    ...(criteria.provider === undefined ? {} : { coverageProvider: criteria.provider }),
    ...(criteria.model === undefined ? {} : { coverageModel: criteria.model }),
  };

  return { template, citations, suggestions, evidence };
};

/* -------------------------------------------------------------------------- */
/* The optional narrative (Req 14.2, 14.3)                                    */
/* -------------------------------------------------------------------------- */

/**
 * The instruction block for the narrative. Fixed text, so it is never truncated and can never
 * leak anything.
 *
 * It says the one thing that matters about a summary of an enforcement decision: invent nothing.
 * A narrative that introduced a path, a rule, or a cause the deterministic template did not state
 * would be read as a finding, and findings are the template's job.
 */
export const NARRATIVE_SYSTEM_PROMPT = [
  'You are writing a short, plain-language summary of an automated change-governance verdict for the developer who received it.',
  '',
  'Use only the facts in the message below. Do not introduce file paths, acceptance criteria, team names,',
  'policy rules, scores, causes, or recommendations that are not stated there. Do not speculate about intent.',
  'Do not contradict the verdict or soften it.',
  '',
  'Write at most four sentences of plain prose. No headings, no lists, no markdown, no JSON, no preamble.',
].join('\n');

/** Hard cap on narrative output tokens, under whatever the configuration allows. */
export const NARRATIVE_MAX_OUTPUT_TOKENS = 320;

/**
 * Least time worth starting a narrative with. Below this the call would almost certainly lose its
 * race with the deadline, having already paid for a reservation and a storage round-trip — so the
 * request keeps its remaining milliseconds for the Verdict it still has to return.
 */
export const NARRATIVE_MIN_BUDGET_MS = 400;

/** The narrative request. Deliberately not `@forge/llm`-shaped: the adapter owns that mapping. */
export interface NarrativePrompt {
  readonly model: string;
  readonly system: string;
  readonly user: string;
  readonly maxOutputTokens: number;
}

/** A narrative reply, typed loosely: it comes from outside the app, so it is validated not assumed. */
export interface NarrativeReply {
  readonly text?: unknown;
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number } | null;
}

/**
 * The one LLM call this module makes. Injected, so the services layer holds no `@forge/*` import
 * and no test reaches a platform runtime.
 */
export interface NarrativeLlmClient {
  summarize(prompt: NarrativePrompt): Promise<NarrativeReply>;
}

/** A pending elapse the caller releases once it no longer cares. */
export interface NarrativeTimerHandle {
  readonly elapsed: Promise<void>;
  readonly cancel: () => void;
}

/** How the narrative waits out the deadline while the call is in flight. */
export type NarrativeTimer = (ms: number) => NarrativeTimerHandle;

/** `setTimeout`, unref'd so a pending timer cannot hold the runtime open. */
export const systemNarrativeTimer: NarrativeTimer = (ms: number): NarrativeTimerHandle => {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<void>((resolve) => {
    handle = setTimeout(resolve, Math.max(0, Math.floor(ms)));
    handle.unref?.();
  });
  return {
    elapsed,
    cancel: (): void => {
      if (handle !== undefined) {
        clearTimeout(handle);
      }
    },
  };
};

/** Where and when the narrative runs: the request's deadline and its spend identity. */
export interface NarrativeContext {
  /** The surface's Decision_Budget. The narrative gets what is left of it, and no more. */
  readonly deadline: Deadline;
  readonly installationId: string;
  readonly environment: Environment;
  /** From the request, never the clock: names the spend buckets (Req 22.6). */
  readonly eventTimestamp: string;
}

/** Everything the generator needs from outside the core. All of it optional. */
export interface ExplanationGeneratorDeps {
  /** Omit, and no narrative is ever attempted — the template is the whole explanation. */
  readonly llm?: NarrativeLlmClient | null;
  /** Required for a narrative: an unguarded LLM call could spend the coverage budget (Req 6.5). */
  readonly spendGuard?: LlmSpendGuard | null;
  readonly timer?: NarrativeTimer;
  readonly secretPatterns?: readonly SecretPattern[];
}

/**
 * Builds the narrative prompt from the *already-rendered, already-redacted* explanation
 * (Req 14.2, 6.7).
 *
 * Grounding and redaction come from the same decision: the template is the only material the model
 * is shown, so it cannot cite a fact the deterministic explanation did not state, and it cannot be
 * shown a secret the template did not carry.
 */
export const buildNarrativePrompt = (
  explanation: Explanation,
  cfg: DriftConfiguration,
): NarrativePrompt => {
  const maxOutputTokens = Math.max(
    1,
    Math.min(
      NARRATIVE_MAX_OUTPUT_TOKENS,
      isFiniteNumber(cfg?.llmMaxOutputTokens) && cfg.llmMaxOutputTokens > 0
        ? Math.floor(cfg.llmMaxOutputTokens)
        : NARRATIVE_MAX_OUTPUT_TOKENS,
    ),
  );

  const sections = ['Verdict explanation:', explanation.template];
  if (explanation.suggestions.length > 0) {
    sections.push('', 'Suggested corrections:', ...explanation.suggestions.map((s) => `- ${s}`));
  }

  return {
    model: trimmed(cfg?.forgeLlmDefaultModel) ?? '',
    system: NARRATIVE_SYSTEM_PROMPT,
    user: sections.join('\n'),
    maxOutputTokens,
  };
};

/** The narrative text of a reply, or null when there is none worth keeping. */
const narrativeText = (
  reply: NarrativeReply | null | undefined,
  patterns: readonly SecretPattern[],
): string | null => {
  const raw = reply?.text;
  const text =
    typeof raw === 'string'
      ? raw
      : Array.isArray(raw)
        ? raw
            .map((part) =>
              typeof part === 'string'
                ? part
                : typeof asRecord(part)?.text === 'string'
                  ? (asRecord(part)?.text as string)
                  : '',
            )
            .join('')
        : '';

  const summary = truncate(redactSecrets(collapse(text), patterns), MAX_NARRATIVE_LENGTH);
  return summary.length === 0 ? null : summary;
};

/** Milliseconds left, or 0 when no usable deadline was supplied. */
const remainingMs = (deadline: Deadline | null | undefined): number => {
  if (typeof deadline?.remainingMs !== 'function') {
    return 0;
  }
  const remaining = deadline.remainingMs();
  return isFiniteNumber(remaining) && remaining > 0 ? remaining : 0;
};

/** What the race between the call and the deadline produced. */
type NarrativeRace =
  | { readonly kind: 'REPLY'; readonly reply: NarrativeReply }
  | { readonly kind: 'ERROR' }
  | { readonly kind: 'TIMEOUT' };

/* -------------------------------------------------------------------------- */
/* The generator                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Explains Verdicts (design: `ExplanationGenerator`).
 *
 * `explain` is the design's synchronous signature, with the scoring run's component evidence as an
 * optional fourth argument — a Verdict does not persist component `detail`, and the explanation
 * will not invent it.
 */
export interface ExplanationGenerator {
  /** The deterministic explanation. Always succeeds (Req 14.1, 14.3). */
  explain(
    verdict: Verdict,
    contract: IntentContract,
    cfg: DriftConfiguration,
    components?: ComponentScores,
  ): Explanation;

  /**
   * The deterministic explanation plus the optional LLM narrative (Req 14.2). Never rejects: on
   * any failure it resolves with exactly what `explain` would have returned (Req 14.3).
   */
  explainWithNarrative(
    verdict: Verdict,
    contract: IntentContract,
    cfg: DriftConfiguration,
    ctx: NarrativeContext,
    components?: ComponentScores,
  ): Promise<Explanation>;
}

/**
 * Builds the {@link ExplanationGenerator} (Req 14, 17.3).
 *
 * With no `llm` or no `spendGuard` wired, the generator is purely deterministic: `explain` and
 * `explainWithNarrative` return the same thing, and the latter records `LLM_DISABLED` as the
 * reason no narrative came. That is the intended configuration for the write-back worker and for
 * any surface with no time to spare.
 *
 * The narrative path's order of gates mirrors the coverage provider's, for the same reasons: the
 * free checks first so a disabled or out-of-time request costs nothing, money before egress, and
 * the deadline re-checked after the reservation because reserving touches storage (Req 6.5).
 *
 * ```
 * no client / no guard / llmEnabled false / no model -> LLM_DISABLED        (no reservation)
 * < NARRATIVE_MIN_BUDGET_MS left                     -> LLM_TIMEOUT         (no reservation)
 * reservation refused                                -> LLM_BUDGET_EXHAUSTED | LLM_DAILY_CAP
 * out of time after reserving                        -> LLM_TIMEOUT         (reservation released)
 * call lost the race with the deadline               -> LLM_TIMEOUT         (charged worst case)
 * client threw                                       -> LLM_INVALID_RESPONSE (charged worst case)
 * empty or unusable reply                            -> LLM_INVALID_RESPONSE (charged actual usage)
 * ```
 *
 * Every one of those branches returns the template alone. None of them can touch the Verdict: it
 * was decided before this module was called, and the explanation is a rendering of it.
 */
export const createExplanationGenerator = (
  deps: ExplanationGeneratorDeps = {},
): ExplanationGenerator => {
  const patterns = deps.secretPatterns ?? [];
  const timer = deps.timer ?? systemNarrativeTimer;
  const llm = deps.llm ?? null;
  const spendGuard = deps.spendGuard ?? null;

  /** Reconciles, swallowing anything the guard throws: bookkeeping cannot cost an explanation. */
  const reconcile = async (
    reservation: GrantedReservation,
    usage: ReconcileUsage,
  ): Promise<void> => {
    if (spendGuard === null) {
      return;
    }
    try {
      await spendGuard.reconcile(reservation, usage);
    } catch {
      /* The reservation's TTL is the backstop. */
    }
  };

  /** Runs the call against the deadline. Never rejects: a rejection becomes `ERROR`. */
  const race = async (prompt: NarrativePrompt, budgetMs: number): Promise<NarrativeRace> => {
    if (llm === null) {
      return { kind: 'ERROR' };
    }
    const handle = timer(budgetMs);
    try {
      return await Promise.race<NarrativeRace>([
        llm.summarize(prompt).then(
          (reply): NarrativeRace => ({ kind: 'REPLY', reply }),
          // The error is dropped on purpose: a Reason_Code is a category, and a platform error
          // message can quote the request (Req 22.4).
          (): NarrativeRace => ({ kind: 'ERROR' }),
        ),
        handle.elapsed.then((): NarrativeRace => ({ kind: 'TIMEOUT' })),
      ]);
    } finally {
      handle.cancel();
    }
  };

  /** The narrative, or the Reason_Code for its absence. Never throws. */
  const narrate = async (
    explanation: Explanation,
    cfg: DriftConfiguration,
    ctx: NarrativeContext,
  ): Promise<{ narrative: string } | { omitted: ReasonCode }> => {
    if (llm === null || spendGuard === null || cfg?.llmEnabled !== true) {
      return { omitted: 'LLM_DISABLED' };
    }

    const prompt = buildNarrativePrompt(explanation, cfg);
    if (prompt.model.length === 0) {
      return { omitted: 'LLM_DISABLED' };
    }

    if (remainingMs(ctx?.deadline) < NARRATIVE_MIN_BUDGET_MS) {
      return { omitted: 'LLM_TIMEOUT' };
    }

    const reservation = await spendGuard.reserve(
      {
        model: prompt.model,
        maxInputTokens: estimateTokens(prompt.system) + estimateTokens(prompt.user),
        maxOutputTokens: prompt.maxOutputTokens,
      },
      {
        installationId: ctx.installationId,
        environment: ctx.environment,
        eventTimestamp: ctx.eventTimestamp,
      },
    );
    if (!reservation.granted) {
      return { omitted: reservation.reason };
    }

    // Reserving touched storage. A request that ran out of time in the meantime releases the hold
    // rather than starting a call it cannot wait for — the one path that never sent a request.
    const budgetMs = remainingMs(ctx.deadline);
    if (budgetMs <= 0) {
      await reconcile(reservation, null);
      return { omitted: 'LLM_TIMEOUT' };
    }

    const raced = await race(prompt, budgetMs);
    if (raced.kind !== 'REPLY') {
      // Sent, outcome unknown: a timed-out or failed call may still be billed, so the reservation
      // is committed in full rather than released.
      await reconcile(reservation, WORST_CASE);
      return { omitted: raced.kind === 'TIMEOUT' ? 'LLM_TIMEOUT' : 'LLM_INVALID_RESPONSE' };
    }

    const usage = raced.reply?.usage;
    await reconcile(
      reservation,
      usage == null
        ? WORST_CASE
        : { inputTokens: countOf(usage.inputTokens), outputTokens: countOf(usage.outputTokens) },
    );

    const narrative = narrativeText(raced.reply, patterns);
    return narrative === null ? { omitted: 'LLM_INVALID_RESPONSE' } : { narrative };
  };

  const explain = (
    verdict: Verdict,
    contract: IntentContract,
    cfg: DriftConfiguration,
    components?: ComponentScores,
  ): Explanation =>
    buildExplanation({
      verdict,
      contract,
      cfg,
      ...(components === undefined ? {} : { components }),
      secretPatterns: patterns,
    });

  return {
    explain,
    explainWithNarrative: async (verdict, contract, cfg, ctx, components) => {
      const explanation = explain(verdict, contract, cfg, components);

      // One catch-all around the whole narrative path. Every branch inside already degrades to a
      // Reason_Code; this is what makes "a narrative failure never blocks or alters a verdict"
      // true of a dependency that misbehaves in a way the branches did not anticipate.
      try {
        const outcome = await narrate(explanation, cfg, ctx);
        return 'narrative' in outcome
          ? { ...explanation, narrative: outcome.narrative }
          : { ...explanation, narrativeOmittedReason: outcome.omitted };
      } catch {
        return { ...explanation, narrativeOmittedReason: 'LLM_INVALID_RESPONSE' };
      }
    },
  };
};
