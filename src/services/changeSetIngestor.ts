/**
 * ChangeSetIngestor — the one place where a change becomes a Change_Set (Req 4.1–4.5, 17.2).
 *
 * Two shapes arrive. A pull request, whose metadata the panel reads out of Jira development
 * information and whose file list the platform may or may not expose. And a Preflight_Request:
 * a work item key, a comma-or-newline-separated list of planned paths, and a sentence about the
 * change, typed by an external coding agent through the MCP tool or the Rovo action before any
 * commit exists (Req 17.2). Both leave this module as a normalized {@link ChangeSet} with a
 * hash, an Authorship_Type, an Agent_Operator, and nothing raw in it.
 *
 * This is a service: it orchestrates, it does not decide. Every rule that could change a score
 * lives in `src/core/changeSet.ts` — path normalization, the authorship evidence union, the risk
 * marker tables, the hash — and every platform call lives in `src/adapters/jira/jiraClient.ts`.
 * What is left here is assembly: ask the adapter, read what it actually said, hand the pieces to
 * the core, and report what could not be learned.
 *
 * ## Dev-info paths are a maybe, not a given
 *
 * {@link PullRequestReader.getLinkedPullRequests} returns `MISSING_SCOPE` **without making a
 * call** while `devInfo.enabled` is false, which is the default: the development-information
 * pull-request scope is still an open `TODO(verify on demo site)` in `manifest.yml`. So the
 * normal path today is the fallback path — the panel hands over the file list the user pasted or
 * the agent declared, and the probe contributes nothing. Both paths are first-class here, and
 * neither one invents a file list.
 *
 * That last point is the whole reason {@link IngestedChangeSet} carries a
 * {@link CompletenessEntry} next to the Change_Set. An empty `changedPaths` is a strong claim:
 * the Scope_Mismatch component reads it as "nothing out of scope" (Req 5.2) and the risk markers
 * read it as "no CI config, no dependency manifest, no auth code touched". Reaching that state
 * because nobody told us which files changed would quietly loosen a verdict, which the fail-safe
 * rules forbid (Req 11.5). So "no path data" is reported as `POSSIBLY_OMITTED` (Req 3.2, 3.3) and
 * the caller stamps `PARTIAL_CONTEXT`; only a source that actually listed zero files yields
 * `EMPTY`.
 *
 * ## A client cannot launder its own authorship
 *
 * Authorship is classified by `classifyAuthorship`, which treats evidence as a union rather than
 * a precedence chain: a declared Authorship_Type can only *add* agent-ness. An agent calling
 * `score_change_drift` over MCP is agent-authored because of where the call came from, and
 * declaring `HUMAN` on top of that lands on `MIXED` — as restricted downstream as `AGENT`, since
 * both take the risk uplift (Req 8.3) and the agent containment floor (Req 10.7) — rather than
 * escaping to `HUMAN`.
 *
 * The same reasoning is why {@link PreflightRequest} carries no operator field. Req 17.2 names
 * the accountable human for an MCP or action call: the authenticated caller, whose credentials
 * every read runs under. Letting the request body nominate someone else would let an agent point
 * accountability at a colleague, so the operator is always resolved from the actor (or, for a
 * pull request, from its author), and an AGENT/MIXED set with no resolvable human is recorded as
 * `UNRESOLVED` (Req 4.4).
 *
 * ## Nothing raw is retained
 *
 * A Change_Set carries a diff *summary*, never diff content (Req 22.3). The panel's summary box
 * and an agent's `changeSummary` are free text, and what lands in them is sometimes an entire
 * `git diff`. So summary and commit text are redacted for secrets (Req 6.7, 22.5), stripped of
 * unified-diff hunk content when a diff is detected, and truncated to a bounded length before
 * they are put anywhere near storage or an LLM payload.
 */

import {
  classifyAuthorship as classifyAuthorshipCore,
  detectRiskMarkers,
  normalize as normalizeCore,
  normalizePaths,
  type AuthorshipDraft,
  type AuthorshipSignal,
  type ChangeSetDraft,
} from '../core/changeSet';
import type { Deadline } from '../core/deadline';
import { redactSecrets, type SecretPattern } from '../core/redact';
import type {
  AccountId,
  Actor,
  AgentRiskMarker,
  AuthorshipType,
  ChangeSet,
  CompletenessEntry,
  OmissionReason,
  PrOrigin,
  PullRequestRef,
} from '../core/types';
import {
  omissionReasonFor,
  type JiraPullRequestLink,
  type JiraResult,
} from '../adapters/jira/jiraClient';

/* -------------------------------------------------------------------------- */
/* Inputs                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A path list as a client supplies it: the comma-or-newline-separated string the MCP tool and the
 * panel text area produce, or an already-split list.
 *
 * The distinction between absent and empty matters and is preserved: `undefined` and a blank
 * string mean "nobody said", an array means "here is the list, all of it".
 */
export type PathListInput = string | readonly string[] | null | undefined;

/**
 * A Preflight_Request: planned work, scored before a commit exists (Req 4.2, 17.2).
 *
 * Deliberately three fields. An Agent_Operator is not one of them — see the module note on
 * laundering — and the declared `authorshipType` is evidence, not an answer.
 */
export interface PreflightRequest {
  /** The Work_Item this change claims to serve. Absent means NO_LINKED_INTENT (Req 4.5). */
  readonly workItemKey?: string;
  /** Planned file paths, comma- or newline-separated, or already split. */
  readonly changedPaths?: PathListInput;
  /** One or two sentences about the change. Never a diff; a pasted diff is stripped. */
  readonly changeSummary?: string;
  /**
   * The Authorship_Type the caller declares (Req 4.2). Passed to `classifyAuthorship` as
   * evidence: `AGENT`/`MIXED` adds agent-ness, `HUMAN` cannot remove it.
   */
  readonly authorshipType?: AuthorshipType;
}

/**
 * What the panel knows about a pull request that the pull-request reference itself does not
 * (Req 4.1).
 *
 * `issueId` is the numeric Jira issue id the development-information endpoint is keyed by; the
 * panel has it from the issue context. Without it there is nothing to probe with, and the ingestor
 * works from the supplied fields alone.
 */
export interface PanelPrInput {
  readonly workItemKey?: string;
  /** Numeric Jira issue id, required for the dev-info probe. */
  readonly issueId?: string;
  /** Paths the user pasted, used when development information exposes none. */
  readonly changedPaths?: PathListInput;
  /** A summary of the change; falls back to the pull request title when absent. */
  readonly diffSummary?: string;
  readonly commitMessages?: readonly string[];
  /** The pull request author, when the surface knows it. */
  readonly authorAccountId?: AccountId;
  /** A declared Authorship_Type; evidence only, as in {@link PreflightRequest}. */
  readonly authorshipType?: AuthorshipType;
}

/* -------------------------------------------------------------------------- */
/* Output                                                                     */
/* -------------------------------------------------------------------------- */

/** Where the changed-path listing came from. `NONE` means no source listed any files. */
export const PATH_SOURCES = ['DEV_INFO', 'CALLER', 'NONE'] as const;
export type PathSource = (typeof PATH_SOURCES)[number];

/**
 * An ingested Change_Set plus what the ingestion could not establish.
 *
 * The Change_Set alone cannot say "this list may be incomplete" — it has one `changedPaths` field
 * and an empty one reads as a clean change. {@link IngestedChangeSet.changedPathsCompleteness} is
 * that missing statement, in the same {@link CompletenessEntry} vocabulary the Intent_Contract
 * uses, so the caller can stamp `PARTIAL_CONTEXT` (Req 3.4, 3.5) rather than score a change it
 * only partly saw.
 */
export interface IngestedChangeSet {
  readonly changeSet: ChangeSet;
  /** `RETRIEVED` | `EMPTY` | `POSSIBLY_OMITTED` for the changed-path listing (Req 3.1–3.3). */
  readonly changedPathsCompleteness: CompletenessEntry;
  readonly pathSource: PathSource;
  /** Markers detected on the normalized set; the Authorship_Risk_Adjuster decides what they cost. */
  readonly riskMarkers: readonly AgentRiskMarker[];
  /** The evidence behind the Authorship_Type, for the explanation and the Decision_Record. */
  readonly authorshipSignals: readonly AuthorshipSignal[];
}

/* -------------------------------------------------------------------------- */
/* Collaborators and settings                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The one adapter method this service calls. `JiraClient` satisfies it structurally, and a test
 * fake is three lines.
 */
export interface PullRequestReader {
  getLinkedPullRequests(
    issueId: string,
    deadline: Deadline,
  ): Promise<JiraResult<readonly JiraPullRequestLink[]>>;
}

/** The Drift_Configuration fields ingestion reads. A `DriftConfiguration` satisfies it. */
export interface IngestConfiguration {
  /** Author accounts that mark a Change_Set as agent-authored (Req 4.3). */
  readonly registeredAgentAccountIds?: readonly AccountId[];
  /** Site-configured redaction patterns, applied after the built-ins (Req 6.7, 22.5). */
  readonly secretPatterns?: readonly SecretPattern[];
}

/**
 * Bounds on what a client can make the app carry.
 *
 * Every one of these protects a downstream consumer rather than this module: a KVS value size, an
 * LLM payload, a Decision_Record a human has to read.
 */
export interface IngestLimits {
  /** Paths kept. Beyond this the listing is truncated and reported `POSSIBLY_OMITTED`. */
  readonly maxChangedPaths: number;
  readonly maxSummaryChars: number;
  readonly maxCommitMessages: number;
  readonly maxCommitMessageChars: number;
}

export const DEFAULT_INGEST_LIMITS: IngestLimits = Object.freeze({
  maxChangedPaths: 2_000,
  maxSummaryChars: 2_000,
  maxCommitMessages: 100,
  maxCommitMessageChars: 1_000,
});

/** Appended when text was cut at a limit, so a reader knows they are seeing a prefix. */
export const TRUNCATION_MARKER = ' [TRUNCATED]';

/** Where probe diagnostics go. Payloads carry only constants and counts (Req 22.4). */
export interface IngestLogger {
  warn: (event: string, payload: unknown) => void;
}

export interface ChangeSetIngestorOptions {
  /** Omit to skip the dev-info probe entirely — the Preflight path needs no adapter at all. */
  readonly jira?: PullRequestReader;
  /** A value or a supplier, so wiring can hand over the configuration loaded for the request. */
  readonly config?: IngestConfiguration | (() => IngestConfiguration);
  readonly limits?: Partial<IngestLimits>;
  readonly logger?: IngestLogger;
}

/* -------------------------------------------------------------------------- */
/* The service                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Builds normalized Change_Sets from the two shapes a change arrives in (Req 4.1, 4.2).
 *
 * `classifyAuthorship` and `normalize` are exposed because the design names them on this
 * interface; both are straight delegations to `src/core/changeSet.ts`, which is where the rules
 * live.
 */
export interface ChangeSetIngestor {
  /**
   * A Change_Set for a pull request (Req 4.1).
   *
   * Probes development information when `extra.issueId` is present and an adapter is configured,
   * then prefers the paths the platform exposed over the paths the caller supplied, and falls
   * back to the caller's when it exposed none — which is the default state of the app today.
   */
  fromPullRequest(
    pr: PullRequestRef,
    extra: PanelPrInput | null,
    actor: Actor,
    deadline: Deadline,
    cfg?: IngestConfiguration,
  ): Promise<IngestedChangeSet>;

  /** A Change_Set for planned, uncommitted work (Req 4.2, 17.2). Makes no platform call. */
  fromPreflight(
    req: PreflightRequest,
    actor: Actor,
    cfg?: IngestConfiguration,
  ): Promise<IngestedChangeSet>;

  /** Delegates to the core classifier; the Authorship_Type only (Req 4.3). */
  classifyAuthorship(draft: AuthorshipDraft, cfg?: IngestConfiguration): AuthorshipType;

  /** Delegates to the core normalizer; idempotent (Req 4.6). */
  normalize(cs: ChangeSetDraft): ChangeSet;
}

/* -------------------------------------------------------------------------- */
/* Local helpers                                                              */
/* -------------------------------------------------------------------------- */

/** A trimmed string, or undefined when the value is absent, not a string, or blank. */
const trimmed = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const text = value.trim();
  return text.length === 0 ? undefined : text;
};

/** A positive whole number, or the fallback when the value is unusable. */
const positiveInt = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;

/** `IDG-12` shape, so a key can be upper-cased without touching anything else. */
const WORK_ITEM_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

/**
 * The Work_Item key a change references, or undefined when it references none (Req 4.5).
 *
 * A well-formed key is upper-cased, since Jira keys are and the lower-cased spelling would
 * otherwise split the contract cache. Anything else is passed through trimmed: guessing at a
 * malformed key would be fabrication, and the contract lookup reports the miss honestly.
 */
const normalizeWorkItemKey = (value: unknown): string | undefined => {
  const key = trimmed(value);
  if (key === undefined) {
    return undefined;
  }
  return WORK_ITEM_KEY.test(key) ? key.toUpperCase() : key;
};

/** Splits on the separators a text area and an MCP string argument produce. */
const PATH_SEPARATOR = /[,\n\r]+/;

/** Raw path candidates, and whether the caller actually supplied a listing. */
interface PathInput {
  readonly candidates: readonly string[];
  /** True when a source asserted a list — including an explicitly empty one. */
  readonly declared: boolean;
}

const splitPathInput = (input: PathListInput): PathInput => {
  if (typeof input === 'string') {
    const text = input.trim();
    // A blank string is the empty text area, which asserts nothing. Neither does one holding only
    // separators: reading ", ," as "a listing of zero files" would report EMPTY, a clean change.
    const candidates = text.split(PATH_SEPARATOR);
    return candidates.every((candidate) => candidate.trim().length === 0)
      ? { candidates: [], declared: false }
      : { candidates, declared: true };
  }
  if (!Array.isArray(input)) {
    return { candidates: [], declared: false };
  }
  const candidates: string[] = [];
  for (const entry of input) {
    if (typeof entry === 'string') {
      candidates.push(...entry.split(PATH_SEPARATOR));
    }
  }
  // An array is a declaration even when empty: the caller listed the files, and there were none.
  return { candidates, declared: true };
};

/** A resolved path listing: what it holds, and how much to trust its emptiness. */
interface PathSupply {
  readonly paths: string[];
  readonly declared: boolean;
  /** Non-blank raw candidates, before normalization dropped the unusable ones. */
  readonly rawCount: number;
  readonly truncated: boolean;
}

const resolvePaths = (input: PathInput, limit: number): PathSupply => {
  const normalized = normalizePaths(input.candidates);
  const truncated = normalized.length > limit;

  return {
    paths: truncated ? normalized.slice(0, limit) : normalized,
    declared: input.declared,
    rawCount: input.candidates.filter((candidate) => candidate.trim().length > 0).length,
    truncated,
  };
};

/**
 * The Context_Completeness reading for a path listing (Req 3.1–3.3).
 *
 * `EMPTY` is reserved for the one case that earns it: a source that asserted a listing and listed
 * nothing. Unusable input, a truncated listing, and "nobody said" are all `POSSIBLY_OMITTED`,
 * because each of them could otherwise be mistaken for a change that touches no risky files.
 */
const pathCompleteness = (supply: PathSupply, reason: OmissionReason): CompletenessEntry => {
  if (supply.paths.length > 0) {
    return supply.truncated
      ? { state: 'POSSIBLY_OMITTED', reason: null }
      : { state: 'RETRIEVED', reason: null };
  }
  if (supply.declared && supply.rawCount === 0) {
    return { state: 'EMPTY', reason: null };
  }
  return { state: 'POSSIBLY_OMITTED', reason };
};

/** Unified-diff structural lines: never a summary, always diff content. */
const DIFF_STRUCTURE =
  /^(?:diff --git |index [0-9a-f]{4,}|--- |\+\+\+ |@@|new file mode|deleted file mode|old mode |new mode |similarity index |rename (?:from|to) |Binary files |GIT binary patch)/i;

/** Evidence that a text block is a pasted diff rather than prose that happens to use `-`. */
const DIFF_MARKER = /^(?:diff --git |@@.*@@|--- a\/|\+\+\+ b\/)/m;

/**
 * A summary fit to persist: secrets redacted, diff content removed, length bounded
 * (Req 6.7, 22.3, 22.5).
 *
 * Redaction runs first, so a secret cannot survive a miss in the diff stripping. Hunk bodies
 * (`+`/`-` lines) are dropped only when a diff header proves the block is a diff — in prose, a
 * leading `-` is a bullet, and eating bullets would cost the deterministic coverage provider real
 * signal.
 */
const summarize = (
  value: unknown,
  patterns: readonly SecretPattern[],
  maxChars: number,
): string => {
  const redacted = redactSecrets(typeof value === 'string' ? value : '', patterns);
  if (redacted.length === 0) {
    return '';
  }

  const isDiff = DIFF_MARKER.test(redacted);
  const kept: string[] = [];
  for (const raw of redacted.split(/\r\n?|\n/)) {
    const line = raw.trimEnd();
    if (DIFF_STRUCTURE.test(line.trimStart())) {
      continue;
    }
    if (isDiff && /^[+-]/.test(line.trimStart())) {
      continue;
    }
    kept.push(line);
  }

  const text = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return text.length > maxChars ? `${text.slice(0, maxChars).trimEnd()}${TRUNCATION_MARKER}` : text;
};

/** Commit messages, each summarized and bounded, the list itself capped. */
const summarizeCommits = (
  messages: readonly string[] | undefined,
  patterns: readonly SecretPattern[],
  limits: IngestLimits,
): string[] => {
  if (!Array.isArray(messages)) {
    return [];
  }
  const kept: string[] = [];
  for (const message of messages) {
    if (kept.length >= limits.maxCommitMessages) {
      break;
    }
    const text = summarize(message, patterns, limits.maxCommitMessageChars);
    if (text.length > 0) {
      kept.push(text);
    }
  }
  return kept;
};

/** Case-insensitive equality over two optional identifiers. */
const sameId = (left: string | undefined, right: string | undefined): boolean =>
  left !== undefined && right !== undefined && left.toLowerCase() === right.toLowerCase();

/**
 * Whether a development-information link is the pull request we were asked about.
 *
 * ARI first (a global identifier), then the URL, then repository-qualified id. The id alone is
 * not enough: every repository has a pull request #1.
 */
const matchesPullRequest = (link: JiraPullRequestLink, pr: PullRequestRef): boolean => {
  const ref = link.ref;
  if (sameId(trimmed(ref.ari), trimmed(pr.ari))) {
    return true;
  }
  if (sameId(trimmed(ref.url), trimmed(pr.url))) {
    return true;
  }
  const id = trimmed(pr.id)?.replace(/^#/, '');
  const linkId = trimmed(ref.id)?.replace(/^#/, '');
  if (!sameId(id, linkId)) {
    return false;
  }
  const repository = trimmed(pr.repository);
  return repository === undefined || sameId(repository, trimmed(ref.repository));
};

/** The caller's reference, with blanks filled in from development information. */
const mergePullRequestRef = (
  pr: PullRequestRef,
  link: JiraPullRequestLink | null,
): PullRequestRef => {
  if (link === null) {
    return pr;
  }
  const ref = link.ref;
  const ari = trimmed(pr.ari) ?? trimmed(ref.ari);

  return {
    provider: pr.provider === 'other' ? ref.provider : pr.provider,
    repository: trimmed(pr.repository) ?? trimmed(ref.repository) ?? '',
    id: trimmed(pr.id) ?? trimmed(ref.id) ?? '',
    url: trimmed(pr.url) ?? trimmed(ref.url) ?? '',
    ...(ari === undefined ? {} : { ari }),
  };
};

/** The outcome of the development-information probe. */
interface DevInfoProbe {
  readonly link: JiraPullRequestLink | null;
  /** Why path data may be missing, when the probe could not supply it (Req 3.2, 3.3). */
  readonly reason: OmissionReason;
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

/** Everything {@link assemble} needs, already sanitized. */
interface Assembly {
  readonly source: 'PULL_REQUEST' | 'PREFLIGHT';
  readonly workItemKey: string | undefined;
  readonly supply: PathSupply;
  readonly pathSource: PathSource;
  readonly pathReason: OmissionReason;
  readonly diffSummary: string;
  readonly commitMessages: readonly string[];
  readonly authorAccountId: string | undefined;
  readonly declaredAuthorshipType: AuthorshipType | undefined;
  readonly prRef: PullRequestRef | undefined;
  readonly prOrigin: PrOrigin | undefined;
  readonly actor: Actor;
  readonly registeredAgents: readonly AccountId[];
}

/**
 * Creates a {@link ChangeSetIngestor}.
 *
 * Every collaborator is optional. With no `jira` reader the service still ingests Preflight
 * requests and panel-supplied pull requests — which, with the dev-info probe disabled by default,
 * is the whole of today's behaviour.
 */
export const createChangeSetIngestor = (
  options: ChangeSetIngestorOptions = {},
): ChangeSetIngestor => {
  const jira = options.jira;
  const logger = options.logger;
  const limits: IngestLimits = Object.freeze({
    maxChangedPaths: positiveInt(
      options.limits?.maxChangedPaths,
      DEFAULT_INGEST_LIMITS.maxChangedPaths,
    ),
    maxSummaryChars: positiveInt(
      options.limits?.maxSummaryChars,
      DEFAULT_INGEST_LIMITS.maxSummaryChars,
    ),
    maxCommitMessages: positiveInt(
      options.limits?.maxCommitMessages,
      DEFAULT_INGEST_LIMITS.maxCommitMessages,
    ),
    maxCommitMessageChars: positiveInt(
      options.limits?.maxCommitMessageChars,
      DEFAULT_INGEST_LIMITS.maxCommitMessageChars,
    ),
  });

  /** The configuration for this call: the per-call override, else the configured value. */
  const configuration = (cfg?: IngestConfiguration): IngestConfiguration => {
    if (cfg !== undefined && cfg !== null) {
      return cfg;
    }
    const configured = options.config;
    if (typeof configured === 'function') {
      return configured();
    }
    return configured ?? {};
  };

  const registeredAgentsOf = (cfg: IngestConfiguration): readonly AccountId[] =>
    Array.isArray(cfg.registeredAgentAccountIds) ? cfg.registeredAgentAccountIds : [];

  const secretPatternsOf = (cfg: IngestConfiguration): readonly SecretPattern[] =>
    Array.isArray(cfg.secretPatterns) ? cfg.secretPatterns : [];

  /**
   * Asks development information about the pull request (Req 4.1).
   *
   * Three ways to come back empty-handed, and they are not the same thing. No adapter or no issue
   * id: nothing was asked, so there is no platform reason — `null`. A spent deadline: nothing was
   * asked either, but the cause is timing, so `TRANSIENT_ERROR` keeps a retry plausible
   * (Req 11.1). A failure from the adapter: its own reason, which is `MISSING_SCOPE` while the
   * probe is disabled, and the signal that the panel's paths are the only ones we will get.
   */
  const probeDevInfo = async (
    pr: PullRequestRef,
    panel: PanelPrInput,
    deadline: Deadline,
  ): Promise<DevInfoProbe> => {
    const issueId = trimmed(panel.issueId);
    if (jira === undefined || issueId === undefined) {
      return { link: null, reason: null };
    }
    if (deadline.expired()) {
      return { link: null, reason: 'TRANSIENT_ERROR' };
    }

    let result: JiraResult<readonly JiraPullRequestLink[]>;
    try {
      result = await jira.getLinkedPullRequests(issueId, deadline);
    } catch {
      // The adapter documents typed failures rather than throws; a throw is an app fault, and the
      // one thing it must not become is "the pull request touched no files".
      logger?.warn('changeSetIngestor.devInfoThrew', { operation: 'getLinkedPullRequests' });
      return { link: null, reason: 'TRANSIENT_ERROR' };
    }

    if (!result.ok) {
      logger?.warn('changeSetIngestor.devInfoUnavailable', result.failure);
      return { link: null, reason: omissionReasonFor(result.failure) };
    }

    const link = result.data.find((candidate) => matchesPullRequest(candidate, pr)) ?? null;

    // Answered, but this pull request was not in it: no platform reason, still not a file list.
    return { link, reason: null };
  };

  /**
   * The common tail: classify, normalize, detect markers (Req 4.3, 4.4, 4.6, 8.3).
   *
   * Authorship is classified before normalization because normalization needs the answer — it is
   * what decides whether `agentOperator` is an account, `UNRESOLVED`, or `null`.
   */
  const assemble = (input: Assembly): IngestedChangeSet => {
    const authorship = classifyAuthorshipCore(
      {
        source: input.source,
        commitMessages: input.commitMessages,
        ...(input.authorAccountId === undefined
          ? {}
          : { authorAccountId: input.authorAccountId }),
        ...(input.declaredAuthorshipType === undefined
          ? {}
          : { declaredAuthorshipType: input.declaredAuthorshipType }),
        actor: input.actor,
      },
      input.registeredAgents,
    );

    const draft: ChangeSetDraft = {
      changedPaths: input.supply.paths,
      diffSummary: input.diffSummary,
      commitMessages: [...input.commitMessages],
      authorshipType: authorship.authorshipType,
      agentOperator: authorship.agentOperator,
      source: input.source,
      ...(input.workItemKey === undefined ? {} : { workItemKey: input.workItemKey }),
      ...(input.authorAccountId === undefined ? {} : { authorAccountId: input.authorAccountId }),
      ...(input.prRef === undefined ? {} : { prRef: input.prRef }),
      ...(input.prOrigin === undefined ? {} : { prOrigin: input.prOrigin }),
    };

    const changeSet = normalizeCore(draft);

    return {
      changeSet,
      changedPathsCompleteness: pathCompleteness(input.supply, input.pathReason),
      pathSource: input.pathSource,
      riskMarkers: detectRiskMarkers(changeSet),
      authorshipSignals: authorship.signals,
    };
  };

  const fromPullRequest = async (
    pr: PullRequestRef,
    extra: PanelPrInput | null,
    actor: Actor,
    deadline: Deadline,
    cfg?: IngestConfiguration,
  ): Promise<IngestedChangeSet> => {
    const config = configuration(cfg);
    const patterns = secretPatternsOf(config);
    const panel = extra ?? {};
    const probe = await probeDevInfo(pr, panel, deadline);

    // `changedPaths` is present on a link only when the response actually exposed file paths, so
    // `undefined` means "not exposed" and `[]` means "the pull request touches no files".
    const exposed = probe.link?.changedPaths;
    const devSupply =
      exposed === undefined
        ? null
        : resolvePaths({ candidates: exposed, declared: true }, limits.maxChangedPaths);
    const panelSupply = resolvePaths(splitPathInput(panel.changedPaths), limits.maxChangedPaths);

    let supply: PathSupply;
    let pathSource: PathSource;
    if (devSupply !== null && devSupply.paths.length > 0) {
      supply = devSupply;
      pathSource = 'DEV_INFO';
    } else if (panelSupply.paths.length > 0) {
      // The fallback that is currently the normal path: the probe is off by default.
      supply = panelSupply;
      pathSource = 'CALLER';
    } else if (devSupply !== null) {
      supply = devSupply;
      pathSource = 'DEV_INFO';
    } else {
      supply = panelSupply;
      pathSource = panelSupply.declared ? 'CALLER' : 'NONE';
    }

    return assemble({
      source: 'PULL_REQUEST',
      workItemKey: normalizeWorkItemKey(panel.workItemKey),
      supply,
      pathSource,
      pathReason: probe.reason,
      // The pull request title is a statement about the change; it stands in for a summary the
      // caller did not supply, and it goes through the same sanitation as everything else.
      diffSummary: summarize(
        trimmed(panel.diffSummary) ?? probe.link?.title ?? '',
        patterns,
        limits.maxSummaryChars,
      ),
      commitMessages: summarizeCommits(panel.commitMessages, patterns, limits),
      authorAccountId: trimmed(panel.authorAccountId),
      declaredAuthorshipType: panel.authorshipType,
      prRef: mergePullRequestRef(pr, probe.link),
      // Which path delivered the metadata: development information, or the panel alone.
      prOrigin: probe.link === null ? 'PANEL' : 'DEV_INFO',
      actor,
      registeredAgents: registeredAgentsOf(config),
    });
  };

  const fromPreflight = async (
    req: PreflightRequest,
    actor: Actor,
    cfg?: IngestConfiguration,
  ): Promise<IngestedChangeSet> => {
    const config = configuration(cfg);
    const supply = resolvePaths(splitPathInput(req.changedPaths), limits.maxChangedPaths);

    return assemble({
      source: 'PREFLIGHT',
      workItemKey: normalizeWorkItemKey(req.workItemKey),
      supply,
      pathSource: supply.paths.length > 0 ? 'CALLER' : supply.declared ? 'CALLER' : 'NONE',
      // There is no source to probe before a commit exists: either the caller listed the planned
      // files or nobody did, and the second case is an omission rather than a clean change.
      pathReason: null,
      diffSummary: summarize(req.changeSummary, secretPatternsOf(config), limits.maxSummaryChars),
      // Planned work has no commits yet; authorship rests on the caller's origin (Req 17.2).
      commitMessages: [],
      authorAccountId: undefined,
      declaredAuthorshipType: req.authorshipType,
      prRef: undefined,
      prOrigin: undefined,
      actor,
      registeredAgents: registeredAgentsOf(config),
    });
  };

  return {
    fromPullRequest,
    fromPreflight,
    classifyAuthorship: (draft: AuthorshipDraft, cfg?: IngestConfiguration): AuthorshipType =>
      classifyAuthorshipCore(draft, registeredAgentsOf(configuration(cfg))).authorshipType,
    normalize: (cs: ChangeSetDraft): ChangeSet => normalizeCore(cs),
  };
};
