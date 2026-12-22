/**
 * Change_Set normalization, hashing, authorship classification, and risk markers
 * (Req 4.3, 4.4, 4.6, 8.3).
 *
 * A Change_Set arrives from two places that agree on almost nothing: Jira development
 * information about a pull request, and a Preflight_Request typed by an agent or pasted into the
 * panel. Paths come back as `./src/a.ts`, `src//a.ts`, `src/a.ts`, and `/src/a.ts`; commit
 * messages carry CRLF line endings and trailing whitespace; the same change submitted twice
 * lists its files in a different order. This module is where that variety ends. Everything
 * downstream — scope matching, coverage, the cache key, the Decision_Record — reads the
 * normalized form only.
 *
 * Four questions, four exported answers:
 *
 * - **What is this change, exactly?** {@link normalize} projects a draft onto a canonical form:
 *   paths normalized, deduplicated, and sorted; messages trimmed; the derived fields
 *   (`agentOperator`, `source`) made consistent with the rest. Normalizing an already-normalized
 *   set returns an identical set (Req 4.6) — it is a projection, so a second application has
 *   nothing left to do.
 * - **Which change is this?** {@link changeSetHash} is sha256 over the normalized form. It keys
 *   the Criteria_Coverage cache together with the contract hash (Req 6.6), so two submissions of
 *   the same change cost one LLM call, and it is what a Decision_Record cites when a reviewer
 *   asks which change was scored (Req 18.5).
 * - **Who wrote it?** {@link classifyAuthorship} reads commit trailers, the registered agent
 *   accounts from Drift_Configuration, and the Preflight_Request source (Req 4.3), and resolves
 *   the accountable human or records `UNRESOLVED` (Req 4.4).
 * - **What makes it risky?** {@link detectRiskMarkers} finds the deterministic signals the
 *   Authorship_Risk_Adjuster upranks on agent-authored sets (Req 8.3).
 *
 * ## Why the hash covers every field
 *
 * Authorship reaches the Drift_Score through the Authorship_Risk_Adjuster, so two sets that
 * differ only in `authorshipType` can legitimately receive different Verdicts. If the hash
 * ignored authorship, two Decision_Records could cite the same `changeSetHash` and disagree on
 * the verdict, and replay (Req 18.5) would have no way to tell which change it was looking at.
 * So the hash covers the whole normalized content: identity first, cache-hit rate second.
 *
 * ## Evidence unions, never overrides
 *
 * Authorship is the union of agent evidence and human evidence, not a precedence list, and the
 * only input an agent controls — the Authorship_Type it declares in a Preflight_Request — can
 * add agent-ness but never remove it. A `MIXED` set is as restricted as an `AGENT` one
 * downstream (both take the risk uplift, Req 8.3, and the agent containment floor, Req 10.7),
 * so a caller claiming `HUMAN` over agent evidence lands on `MIXED` rather than escaping to
 * `HUMAN`. Nothing a client supplies can lower a Drift_Score (Req 8.4, 17.2).
 *
 * ## Risk markers err towards flagging
 *
 * The marker rules are pattern tables over paths and summary text, so they mistake
 * `src/config/secrets.ts` for a secrets-like file and read "don't delete the test fixtures" as a
 * test deletion. Every such mistake raises a score on an agent-authored set and therefore
 * tightens a verdict, which is the direction the fail-safe rules ask for (Req 11). A missed
 * marker would loosen one, so the tables are deliberately generous.
 *
 * The module is pure: no clock, no randomness, no platform imports (Req 8.5, 8.7). `node:crypto`
 * is a deterministic hash primitive, not a platform dependency — the same reasoning as
 * {@link ./contractHash}, whose `sha256Hex` this module reuses.
 */

import { sha256Hex } from './contractHash';
import {
  AGENT_RISK_MARKERS,
  AUTHORSHIP_TYPES,
  CHANGE_SET_SOURCES,
  PR_ORIGINS,
  type AccountId,
  type Actor,
  type AgentRiskMarker,
  type AuthorshipType,
  type ChangeSet,
  type ChangeSetSource,
  type PrOrigin,
  type PullRequestRef,
} from './types';

/* -------------------------------------------------------------------------- */
/* Shared helpers                                                             */
/* -------------------------------------------------------------------------- */

/** Tolerates a non-array arriving from storage, a resolver payload, or an untyped boundary. */
const asArray = <T>(value: readonly T[] | undefined | null): readonly T[] =>
  Array.isArray(value) ? value : [];

/** A trimmed string, or undefined when the value is absent, not a string, or blank. */
const trimmed = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const result = value.trim();
  return result.length === 0 ? undefined : result;
};

/** Code-unit string order. Deliberately not `localeCompare`, which is locale-dependent and
 * would make a hash depend on where it was computed (see {@link ./contractHash}). */
const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/**
 * Line endings unified to `\n`, trailing whitespace removed from every line, and the whole
 * string trimmed. Idempotent, and it leaves commit trailers on their own lines where
 * {@link classifyAuthorship} can read them.
 */
const normalizeText = (value: unknown): string => {
  if (typeof value !== 'string') {
    return '';
  }
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+$/, ''))
    .join('\n')
    .trim();
};

/** The lines of a text block, blank lines dropped. */
const lines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

/* -------------------------------------------------------------------------- */
/* Path normalization                                                         */
/* -------------------------------------------------------------------------- */

/**
 * A repository-relative path in canonical form, or null when the value names no path.
 *
 * Backslashes become `/` (a Windows client submitting `src\a.ts` means the same file as
 * `src/a.ts`), empty and `.` segments disappear — which is what stripping `./`, collapsing `//`,
 * and dropping a leading `/` or trailing `/` all amount to — and the segments are rejoined.
 *
 * `..` segments survive deliberately. Resolving them lexically would be sound for a
 * repository-relative path, but a path that climbs out of the repository root is exactly the kind
 * of thing the Scope_Mismatch component should see and report as unmatched (Req 5.1) rather than
 * something this module should quietly rewrite into a plausible-looking path.
 */
export const normalizePath = (raw: unknown): string | null => {
  if (typeof raw !== 'string') {
    return null;
  }
  const segments = raw
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.');
  return segments.length === 0 ? null : segments.join('/');
};

/** Normalized, deduplicated, code-unit-sorted paths. */
export const normalizePaths = (raw: readonly string[] | undefined | null): string[] => {
  const unique = new Set<string>();
  for (const candidate of asArray(raw)) {
    const path = normalizePath(candidate);
    if (path !== null) {
      unique.add(path);
    }
  }
  return [...unique].sort(compareStrings);
};

/** The last segment of a normalized path, lowercased. */
const fileNameOf = (path: string): string => {
  const segments = path.split('/');
  return (segments[segments.length - 1] ?? path).toLowerCase();
};

/** The final extension of a normalized path without its dot, lowercased; empty when there is none. */
const extensionOf = (path: string): string => {
  const name = fileNameOf(path);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1);
};

/**
 * Lowercase word tokens of a string, split on non-alphanumerics and on camel-case boundaries,
 * with trailing digits removed so `oauth2` reads as `oauth` and `v2Login` as `login`.
 *
 * Splitting this way is what keeps `src/authorship.ts` out of the AUTH_CODE marker: it tokenizes
 * to `authorship`, not to `auth`, so a substring search's false positive never arises.
 */
const tokenize = (value: string): string[] =>
  value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((token) => token.toLowerCase().replace(/\d+$/, ''))
    .filter((token) => token.length > 0);

/* -------------------------------------------------------------------------- */
/* Normalization                                                              */
/* -------------------------------------------------------------------------- */

/**
 * A Change_Set under construction. Every field is optional: an ingestor fills in what its source
 * gave it, and `changeSetHash` is ignored and recomputed, so a complete {@link ChangeSet} is also
 * a valid draft.
 */
export type ChangeSetDraft = Partial<ChangeSet>;

/** The Change_Set content the hash covers: everything except the hash itself. */
export type ChangeSetContent = Omit<ChangeSet, 'changeSetHash'>;

const isAuthorshipType = (value: unknown): value is AuthorshipType =>
  typeof value === 'string' && (AUTHORSHIP_TYPES as readonly string[]).includes(value);

const isChangeSetSource = (value: unknown): value is ChangeSetSource =>
  typeof value === 'string' && (CHANGE_SET_SOURCES as readonly string[]).includes(value);

const isPrOrigin = (value: unknown): value is PrOrigin =>
  typeof value === 'string' && (PR_ORIGINS as readonly string[]).includes(value);

/** A pull request reference with its strings trimmed, or undefined when there is nothing to point at. */
const normalizePrRef = (raw: PullRequestRef | undefined): PullRequestRef | undefined => {
  if (raw === null || typeof raw !== 'object') {
    return undefined;
  }
  const repository = trimmed(raw.repository);
  const id = trimmed(raw.id);
  const url = trimmed(raw.url);
  const ari = trimmed(raw.ari);
  if (repository === undefined && id === undefined && url === undefined && ari === undefined) {
    return undefined;
  }
  const provider: PullRequestRef['provider'] =
    raw.provider === 'bitbucket' || raw.provider === 'github' ? raw.provider : 'other';
  return {
    provider,
    repository: repository ?? '',
    id: id ?? '',
    url: url ?? '',
    ...(ari === undefined ? {} : { ari }),
  };
};

/**
 * The normalized content of a draft, without the hash.
 *
 * Idempotent in every field, which is what makes {@link normalize} idempotent (Req 4.6): path
 * normalization, deduplication, sorting, and text trimming are all projections, and the derived
 * fields are computed from the normalized values rather than carried through.
 *
 * An unrecognized `authorshipType` — only reachable from a damaged record or an untyped boundary —
 * reads as `AGENT` rather than `HUMAN`. Guessing wrong in the `AGENT` direction costs an
 * unnecessary risk uplift and containment floor; guessing wrong in the `HUMAN` direction would
 * silently drop both, and the fail-safe rules do not allow a defect to loosen a verdict
 * (Req 11.5).
 */
const normalizeContent = (draft: ChangeSetDraft): ChangeSetContent => {
  const changedPaths = normalizePaths(draft.changedPaths);
  const commitMessages = asArray(draft.commitMessages)
    .map(normalizeText)
    .filter((message) => message.length > 0);
  const prRef = normalizePrRef(draft.prRef);
  const authorshipType = isAuthorshipType(draft.authorshipType) ? draft.authorshipType : 'AGENT';
  const operator = trimmed(draft.agentOperator);

  const content: ChangeSetContent = {
    changedPaths,
    diffSummary: normalizeText(draft.diffSummary),
    commitMessages,
    authorshipType,
    // A HUMAN set has no operator; an AGENT/MIXED set has an account or the UNRESOLVED marker
    // (Req 4.4).
    agentOperator:
      authorshipType === 'HUMAN' ? null : operator === undefined ? 'UNRESOLVED' : operator,
    source: isChangeSetSource(draft.source)
      ? draft.source
      : prRef === undefined
        ? 'PREFLIGHT'
        : 'PULL_REQUEST',
  };

  const workItemKey = trimmed(draft.workItemKey);
  // A blank key is no key: the change references no Work_Item and short-circuits to ASK with
  // NO_LINKED_INTENT (Req 4.5).
  if (workItemKey !== undefined) {
    content.workItemKey = workItemKey;
  }
  const authorAccountId = trimmed(draft.authorAccountId);
  if (authorAccountId !== undefined) {
    content.authorAccountId = authorAccountId;
  }
  if (prRef !== undefined) {
    content.prRef = prRef;
  }
  if (isPrOrigin(draft.prOrigin)) {
    content.prOrigin = draft.prOrigin;
  }
  return content;
};

/**
 * The canonical rendering the hash is taken over: a fixed shape with fixed key order, absent
 * optionals rendered as `null`.
 *
 * Fixing the shape rather than relying on `JSON.stringify` to drop `undefined` keys is what makes
 * "field absent" and "field present but undefined" hash alike, so a set rebuilt from storage
 * hashes the same as the one the ingestor handed to {@link normalize}.
 */
const canonicalForm = (content: ChangeSetContent): string =>
  JSON.stringify({
    agentOperator: content.agentOperator,
    authorAccountId: content.authorAccountId ?? null,
    authorshipType: content.authorshipType,
    changedPaths: content.changedPaths,
    commitMessages: content.commitMessages,
    diffSummary: content.diffSummary,
    prOrigin: content.prOrigin ?? null,
    prRef:
      content.prRef === undefined
        ? null
        : {
            ari: content.prRef.ari ?? null,
            id: content.prRef.id,
            provider: content.prRef.provider,
            repository: content.prRef.repository,
            url: content.prRef.url,
          },
    source: content.source,
    workItemKey: content.workItemKey ?? null,
  });

/**
 * The sha256 identity of a Change_Set, taken over its normalized content (Req 4.6, 6.6).
 *
 * Normalizing first is what makes the hash useful: two submissions of the same change that
 * disagree about path order, `./` prefixes, or line endings produce one hash and therefore one
 * coverage cache entry (Req 6.6). The `changeSetHash` field of the input is ignored — a hash
 * cannot cover itself.
 */
export const changeSetHash = (draft: ChangeSetDraft): string =>
  sha256Hex(canonicalForm(normalizeContent(draft)));

/**
 * The canonical form of a Change_Set, stamped with the hash of its own content
 * (Req 4.6).
 *
 * `normalize(normalize(cs))` deep-equals `normalize(cs)`, field order included: the content is a
 * projection with nothing left to remove on a second pass, and the hash is recomputed from that
 * content either way.
 *
 * Normalization cleans shape, it does not enforce cross-field plausibility beyond the operator
 * rule: a `PREFLIGHT` set that somehow carries a `prRef` keeps it, because dropping evidence
 * about where a change came from would hide the inconsistency instead of surfacing it.
 */
export const normalize = (draft: ChangeSetDraft): ChangeSet => {
  const content = normalizeContent(draft);
  return { changeSetHash: sha256Hex(canonicalForm(content)), ...content };
};

/* -------------------------------------------------------------------------- */
/* Authorship classification                                                  */
/* -------------------------------------------------------------------------- */

/** Everything authorship classification reads. A {@link ChangeSet} satisfies it as-is. */
export interface AuthorshipDraft {
  /** `PREFLIGHT` is itself a signal: a pre-PR check is normally an agent's call (Req 4.3). */
  source?: ChangeSetSource;
  commitMessages?: readonly string[];
  /** The pull request author, when development information names one. */
  authorAccountId?: AccountId | null;
  /** An operator the caller already resolved, e.g. the `agentOperator` of a Preflight_Request. */
  agentOperator?: AccountId | 'UNRESOLVED' | null;
  /**
   * The Authorship_Type a Preflight_Request declared (Req 4.2). Treated as evidence, not as an
   * answer: declaring `AGENT` or `MIXED` adds agent evidence, and declaring `HUMAN` cannot clear
   * agent evidence that commits or registered accounts already established (Req 8.4, 17.2).
   */
  declaredAuthorshipType?: AuthorshipType;
  /** The authenticated caller. Forge runs as a user, so this is always a human account. */
  actor?: Actor | null;
}

/** Why a Change_Set was classified the way it was. Listed in this order on every result. */
export const AUTHORSHIP_SIGNALS = [
  /** A commit trailer named a registered agent account or a known agent identity. */
  'AGENT_TRAILER',
  /** A commit carried a generator marker line, e.g. "Generated with Claude Code". */
  'GENERATOR_MARKER',
  /** The author account is registered as an agent in Drift_Configuration (Req 4.3). */
  'REGISTERED_AGENT_AUTHOR',
  /** A Preflight_Request arrived from an action, MCP, or Rovo caller (Req 4.3). */
  'PREFLIGHT_SOURCE',
  /** The caller declared AGENT or MIXED authorship. */
  'DECLARED_AGENT',
  /** At least one commit carried no agent marker, so a human wrote part of this set. */
  'UNMARKED_COMMIT',
  /** The caller declared HUMAN or MIXED authorship. */
  'DECLARED_HUMAN',
  /** A Preflight_Request arrived straight from the human UI with nothing declared. */
  'HUMAN_CALLER',
] as const;
export type AuthorshipSignal = (typeof AUTHORSHIP_SIGNALS)[number];

/** The classification and the accountable human (Req 4.3, 4.4). */
export interface AuthorshipClassification {
  readonly authorshipType: AuthorshipType;
  /** `UNRESOLVED` for an AGENT/MIXED set with no accountable human (Req 4.4); `null` for HUMAN. */
  readonly agentOperator: AccountId | 'UNRESOLVED' | null;
  /** The evidence behind the classification, in {@link AUTHORSHIP_SIGNALS} order. */
  readonly signals: readonly AuthorshipSignal[];
}

/**
 * Commit trailer keys that name an author or committer. A trailer with any other key is prose as
 * far as authorship goes.
 */
const AUTHORSHIP_TRAILER_KEYS: readonly string[] = [
  'co-authored-by',
  'coauthored-by',
  'author',
  'authored-by',
  'committer',
  'committed-by',
  'signed-off-by',
  'generated-by',
  'assisted-by',
  'ai-assisted-by',
  'agent',
  'on-behalf-of',
];

/**
 * Identity fragments that mark a trailer as naming an agent rather than a person. Matched
 * case-insensitively as substrings of the trailer value, which is how a trailer like
 * `Co-authored-by: Claude <noreply@anthropic.com>` is recognized.
 *
 * A human genuinely named Claude or a colleague at a `copilot`-ish address would be misread as an
 * agent. That mistake only ever tightens a verdict (see the module header), and the authoritative
 * mechanism is `registeredAgentAccountIds` in Drift_Configuration (Req 4.3) — this table is the
 * best-effort layer underneath it.
 */
export const KNOWN_AGENT_IDENTITY_FRAGMENTS: readonly string[] = [
  '[bot]',
  'bot@',
  'noreply@anthropic.com',
  'claude',
  'copilot',
  'chatgpt',
  'openai',
  'codex',
  'cursor',
  'devin',
  'aider',
  'windsurf',
  'gemini',
  'jules',
  'rovo',
  'amazon q',
  'kiro',
];

/** Lines announcing machine generation, e.g. `🤖 Generated with [Claude Code]`. */
const GENERATOR_MARKER = /^(?:[^\p{L}\p{N}\s]+\s*)?generated\s+(?:with|by)\b/iu;

/** A `Key: value` trailer line, split into its key and value. */
const TRAILER = /^([A-Za-z][A-Za-z0-9-]*)\s*:\s*(.+)$/;

const namesAgent = (value: string, registeredAgents: readonly string[]): boolean => {
  const haystack = value.toLowerCase();
  return (
    KNOWN_AGENT_IDENTITY_FRAGMENTS.some((fragment) => haystack.includes(fragment)) ||
    registeredAgents.some((agent) => haystack.includes(agent))
  );
};

type CommitEvidence = 'AGENT_TRAILER' | 'GENERATOR_MARKER' | null;

/** The agent evidence a single commit message carries, or null when it carries none. */
const commitEvidence = (message: string, registeredAgents: readonly string[]): CommitEvidence => {
  let evidence: CommitEvidence = null;
  for (const line of lines(message)) {
    const trailer = TRAILER.exec(line);
    if (
      trailer !== null &&
      AUTHORSHIP_TRAILER_KEYS.includes((trailer[1] ?? '').toLowerCase()) &&
      namesAgent(trailer[2] ?? '', registeredAgents)
    ) {
      // A trailer is the strongest of the two; stop looking.
      return 'AGENT_TRAILER';
    }
    if (GENERATOR_MARKER.test(line)) {
      evidence = 'GENERATOR_MARKER';
    }
  }
  return evidence;
};

/**
 * Classifies a Change_Set's Authorship_Type and resolves its Agent_Operator (Req 4.3, 4.4).
 *
 * Evidence is collected, then combined: agent evidence and human evidence together make `MIXED`,
 * agent evidence alone makes `AGENT`, and anything else is `HUMAN`. `HUMAN` therefore requires
 * the *absence* of every agent signal, which is why no declared Authorship_Type and no caller
 * origin can talk a set out of being agent-authored (Req 8.4).
 *
 * Agent evidence: a commit trailer naming a registered agent account or a known agent identity; a
 * generator marker line; an author account registered as an agent; a Preflight_Request from an
 * action, MCP, or Rovo caller; a declared `AGENT`/`MIXED`.
 *
 * Human evidence: a commit with no agent marker (someone wrote it); a declared `HUMAN`/`MIXED`; a
 * Preflight_Request straight from the human UI with nothing declared. The caller's origin is only
 * consulted for a Preflight_Request — on a pull request the caller is whoever asked for a score,
 * which says nothing about who wrote the code, so an agent calling `score_change_drift` on a
 * colleague's PR cannot make that PR agent-authored.
 *
 * The operator is the first of: an operator the caller already resolved; the pull request author,
 * when that account is not itself a registered agent; the authenticated caller, the human whose
 * credentials the change was submitted with. Failing all three, `UNRESOLVED` (Req 4.4), which the
 * decision chain answers with the agent containment floor (Req 10.7).
 *
 * @param draft The Change_Set or draft to classify.
 * @param registeredAgents Account ids (or identity fragments) registered as agents in
 *   Drift_Configuration — `registeredAgentAccountIds`. Compared case-insensitively.
 */
export const classifyAuthorship = (
  draft: AuthorshipDraft,
  registeredAgents: readonly string[] = [],
): AuthorshipClassification => {
  const agents = asArray(registeredAgents)
    .map((agent) => trimmed(agent)?.toLowerCase())
    .filter((agent): agent is string => agent !== undefined);

  const found = new Set<AuthorshipSignal>();

  for (const message of asArray(draft.commitMessages)) {
    const evidence = commitEvidence(normalizeText(message), agents);
    if (evidence === null) {
      if (normalizeText(message).length > 0) {
        found.add('UNMARKED_COMMIT');
      }
    } else {
      found.add(evidence);
    }
  }

  const author = trimmed(draft.authorAccountId);
  const authorIsRegisteredAgent = author !== undefined && agents.includes(author.toLowerCase());
  if (authorIsRegisteredAgent) {
    found.add('REGISTERED_AGENT_AUTHOR');
  }

  const declared = isAuthorshipType(draft.declaredAuthorshipType)
    ? draft.declaredAuthorshipType
    : undefined;
  if (declared === 'AGENT' || declared === 'MIXED') {
    found.add('DECLARED_AGENT');
  }
  if (declared === 'HUMAN' || declared === 'MIXED') {
    found.add('DECLARED_HUMAN');
  }

  if (draft.source === 'PREFLIGHT') {
    const origin = draft.actor?.origin;
    if (origin === undefined || origin !== 'HUMAN_UI') {
      found.add('PREFLIGHT_SOURCE');
    } else if (declared === undefined) {
      // The origin only speaks when nothing was declared; a declaration is the stronger statement.
      found.add('HUMAN_CALLER');
    }
  }

  const agentEvidence =
    found.has('AGENT_TRAILER') ||
    found.has('GENERATOR_MARKER') ||
    found.has('REGISTERED_AGENT_AUTHOR') ||
    found.has('PREFLIGHT_SOURCE') ||
    found.has('DECLARED_AGENT');
  const humanEvidence =
    found.has('UNMARKED_COMMIT') || found.has('DECLARED_HUMAN') || found.has('HUMAN_CALLER');

  const authorshipType: AuthorshipType = !agentEvidence
    ? 'HUMAN'
    : humanEvidence
      ? 'MIXED'
      : 'AGENT';

  const caller = trimmed(draft.actor?.accountId);
  const explicitOperator = trimmed(draft.agentOperator);
  const resolvedOperator =
    explicitOperator !== undefined && explicitOperator !== 'UNRESOLVED'
      ? explicitOperator
      : !authorIsRegisteredAgent && author !== undefined
        ? author
        : caller !== undefined && !agents.includes(caller.toLowerCase())
          ? caller
          : undefined;

  return {
    authorshipType,
    agentOperator:
      authorshipType === 'HUMAN' ? null : (resolvedOperator ?? 'UNRESOLVED'),
    signals: AUTHORSHIP_SIGNALS.filter((signal) => found.has(signal)),
  };
};

/* -------------------------------------------------------------------------- */
/* Risk markers                                                               */
/* -------------------------------------------------------------------------- */

/** Directory prefixes whose contents are CI/CD configuration. */
const CICD_DIRECTORIES: readonly string[] = [
  '.github/workflows/',
  '.github/actions/',
  '.circleci/',
  '.buildkite/',
  '.teamcity/',
  '.gitlab/ci/',
  'ci/',
];

/** Exact CI/CD configuration file names, lowercased. */
const CICD_FILES: readonly string[] = [
  '.gitlab-ci.yml',
  '.gitlab-ci.yaml',
  'bitbucket-pipelines.yml',
  'bitbucket-pipelines.yaml',
  '.travis.yml',
  '.drone.yml',
  'appveyor.yml',
  'cloudbuild.yml',
  'cloudbuild.yaml',
  'codeship-services.yml',
  '.pre-commit-config.yaml',
];

/** File-name prefixes that carry a suffix in practice: `Jenkinsfile.ci`, `Dockerfile.prod`. */
const CICD_FILE_PREFIXES: readonly string[] = [
  'jenkinsfile',
  'dockerfile',
  'docker-compose',
  'azure-pipelines',
  'buildspec',
];

/** Exact dependency manifest and lock file names, lowercased. */
const DEPENDENCY_FILES: readonly string[] = [
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'libs.versions.toml',
  'ivy.xml',
  'build.sbt',
  'project.clj',
  'deps.edn',
  'go.mod',
  'go.sum',
  'cargo.toml',
  'cargo.lock',
  'gemfile',
  'gemfile.lock',
  'composer.json',
  'composer.lock',
  'pipfile',
  'pipfile.lock',
  'poetry.lock',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'mix.exs',
  'mix.lock',
  'pubspec.yaml',
  'pubspec.lock',
  'packages.config',
  'paket.dependencies',
  'podfile',
  'podfile.lock',
  'cartfile',
  'package.swift',
  'conanfile.txt',
  'vcpkg.json',
];

/** `requirements.txt`, `requirements-dev.txt`, and friends. */
const DEPENDENCY_FILE_PREFIXES: readonly string[] = ['requirements'];

/** Project files that declare dependencies: `Api.csproj`, `Lib.gemspec`. */
const DEPENDENCY_EXTENSIONS: readonly string[] = [
  'csproj',
  'fsproj',
  'vbproj',
  'gemspec',
  'podspec',
];

/**
 * Path tokens that mark authentication or authorization code. Matched against camel/snake-split
 * path tokens, not substrings, so `authorship.ts` and `authority.ts` do not match `auth`.
 */
const AUTH_TOKENS: readonly string[] = [
  'auth',
  'authn',
  'authz',
  'authentication',
  'authorization',
  'authenticate',
  'authorize',
  'oauth',
  'oidc',
  'saml',
  'sso',
  'login',
  'logout',
  'signin',
  'signup',
  'session',
  'sessions',
  'credential',
  'credentials',
  'password',
  'passwd',
  'token',
  'tokens',
  'jwt',
  'jwks',
  'iam',
  'rbac',
  'acl',
  'permission',
  'permissions',
  'privilege',
  'privileges',
  'role',
  'roles',
  'identity',
  'mfa',
  'otp',
  'ldap',
  'kerberos',
  'keycloak',
];

/** Extensions that cannot hold code, so an `auth`-ish name on them is documentation or an asset. */
const NON_CODE_EXTENSIONS: readonly string[] = [
  'md',
  'mdx',
  'txt',
  'rst',
  'adoc',
  'csv',
  'tsv',
  'pdf',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'svg',
  'ico',
  'webp',
  'woff',
  'woff2',
  'ttf',
  'lock',
];

/** Exact secrets-like file names, lowercased. */
const SECRET_FILES: readonly string[] = [
  '.npmrc',
  '.netrc',
  '_netrc',
  '.pgpass',
  '.htpasswd',
  '.dockercfg',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials',
  'kubeconfig',
];

/** `.env`, `.env.local`, `.env.production`. */
const SECRET_FILE_PREFIXES: readonly string[] = ['.env'];

/** Extensions carrying keys, certificates, and key stores. */
const SECRET_EXTENSIONS: readonly string[] = [
  'pem',
  'key',
  'p12',
  'pfx',
  'jks',
  'keystore',
  'truststore',
  'asc',
  'gpg',
  'ppk',
  'kdbx',
  'der',
];

/** File-name tokens that mark a file as holding secrets. */
const SECRET_TOKENS: readonly string[] = [
  'secret',
  'secrets',
  'credential',
  'credentials',
  'password',
  'passwords',
  'passwd',
  'apikey',
  'keystore',
  'privatekey',
];

/** Tokens that mark a secrets-shaped file as a committed template rather than a live secret. */
const EXEMPLAR_TOKENS: readonly string[] = ['example', 'sample', 'template', 'placeholder'];

/** Path tokens that mark a file as a test. */
const TEST_TOKENS: readonly string[] = ['test', 'tests', 'spec', 'specs', 'testing', 'fixture', 'fixtures'];

/** Verbs that describe a removal. */
const DELETION_TOKENS: readonly string[] = [
  'delete',
  'deleted',
  'deletes',
  'deleting',
  'deletion',
  'remove',
  'removed',
  'removes',
  'removing',
  'removal',
  'drop',
  'dropped',
  'dropping',
  'rm',
  'del',
];

/** `D<TAB>path`, `D path`, and `deleted: path` lines, as git name-status and status output print them. */
const DELETED_PATH_LINE = /^(?:d|deleted(?:\s+file)?):?\s+(\S+)$/i;

const containsAny = (tokens: readonly string[], vocabulary: readonly string[]): boolean =>
  tokens.some((token) => vocabulary.includes(token));

/** True when the path names a test file or lives under a test directory. */
export const isTestPath = (path: string): boolean => containsAny(tokenize(path), TEST_TOKENS);

const isCicdPath = (path: string): boolean => {
  const lowered = path.toLowerCase();
  if (CICD_DIRECTORIES.some((directory) => lowered.startsWith(directory))) {
    return true;
  }
  const name = fileNameOf(path);
  return (
    CICD_FILES.includes(name) || CICD_FILE_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
};

const isDependencyManifestPath = (path: string): boolean => {
  const name = fileNameOf(path);
  return (
    DEPENDENCY_FILES.includes(name) ||
    DEPENDENCY_FILE_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    DEPENDENCY_EXTENSIONS.includes(extensionOf(path))
  );
};

const isAuthCodePath = (path: string): boolean =>
  !NON_CODE_EXTENSIONS.includes(extensionOf(path)) && containsAny(tokenize(path), AUTH_TOKENS);

const isSecretsLikePath = (path: string): boolean => {
  const name = fileNameOf(path);
  const tokens = tokenize(name);
  if (containsAny(tokens, EXEMPLAR_TOKENS)) {
    return false;
  }
  return (
    SECRET_FILES.includes(name) ||
    SECRET_FILE_PREFIXES.some((prefix) => name === prefix || name.startsWith(`${prefix}.`)) ||
    SECRET_EXTENSIONS.includes(extensionOf(path)) ||
    containsAny(tokens, SECRET_TOKENS)
  );
};

/**
 * True when the summary or commit text says a test was removed.
 *
 * Two readings, because two kinds of text arrive here. A machine-shaped line — `D
 * src/pay.test.ts`, `deleted: src/pay_spec.rb` — is read as a path and checked for test-ness. A
 * human-shaped line is read as words: a removal verb and a test word in the same line means a
 * test went away. The second reading also catches "remove src/pay.test.ts", because the path
 * tokenizes to words that include `test`.
 */
const mentionsTestDeletion = (text: string): boolean =>
  lines(text).some((rawLine) => {
    // Tabs become spaces so a `git --name-status` line reads the same as a hand-typed one.
    const line = rawLine.replace(/\t/g, ' ');
    const deleted = DELETED_PATH_LINE.exec(line);
    if (deleted !== null) {
      const path = normalizePath(deleted[1]);
      if (path !== null && isTestPath(path)) {
        return true;
      }
    }
    const tokens = tokenize(line);
    return containsAny(tokens, DELETION_TOKENS) && containsAny(tokens, TEST_TOKENS);
  });

/**
 * The deterministic Agent_Risk_Markers a Change_Set carries (Req 8.3).
 *
 * Markers are read from normalized paths and from the diff summary and commit messages — never
 * from raw diff content, which the app does not hold (Req 22.3). The result is deduplicated and
 * ordered by the `AGENT_RISK_MARKERS` declaration, so the same change always produces the same
 * list and a Verdict's marker list is stable across runs (Req 8.5).
 *
 * This is detection only. Whether markers change a score is the Authorship_Risk_Adjuster's
 * decision, and it acts on AGENT and MIXED sets alone (Req 8.3, 8.4); markers on a human-authored
 * set are recorded and cost nothing.
 *
 * `TEST_DELETION` is the one marker that cannot be read from paths. A Change_Set lists the paths a
 * change touches without saying what happened to each one, so deletion has to come from the
 * summary and commit text — see {@link mentionsTestDeletion}.
 */
export const detectRiskMarkers = (draft: ChangeSetDraft): AgentRiskMarker[] => {
  const paths = normalizePaths(draft.changedPaths);
  const markers = new Set<AgentRiskMarker>();

  for (const path of paths) {
    if (isCicdPath(path)) {
      markers.add('CICD_CONFIG');
    }
    if (isDependencyManifestPath(path)) {
      markers.add('DEPENDENCY_MANIFEST');
    }
    if (isAuthCodePath(path)) {
      markers.add('AUTH_CODE');
    }
    if (isSecretsLikePath(path)) {
      markers.add('SECRETS_LIKE_FILE');
    }
  }

  const texts = [normalizeText(draft.diffSummary), ...asArray(draft.commitMessages).map(normalizeText)];
  if (texts.some(mentionsTestDeletion)) {
    markers.add('TEST_DELETION');
  }

  return AGENT_RISK_MARKERS.filter((marker) => markers.has(marker));
};
