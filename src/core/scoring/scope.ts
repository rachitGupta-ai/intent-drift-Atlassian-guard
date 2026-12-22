/**
 * Scope_Mismatch: how much of a Change_Set falls outside what its Intent_Contract authorizes
 * (Req 5.1–5.5).
 *
 * The component answers one question — *of the files this change touches, what fraction does the
 * work item not authorize?* — and returns the offending paths alongside the number, because the
 * list is what a reviewer acts on (Req 5.3). It is the cheapest of the three scoring components:
 * pure set arithmetic over data the service already holds, with no provider call and no clock, so
 * it needs no time allotment of its own.
 *
 * ## What counts as authorized
 *
 * A Declared_Area is derived from a path, a component name, or a service name referenced by the
 * contract's sources (Req 1.5), and the three kinds are matched the way each is written:
 *
 * - `PATH_GLOB` — matched by the glob engine below, case-sensitively. A repository path is
 *   case-sensitive, and a glob that quietly authorized a differently-cased file would authorize a
 *   file nobody declared.
 * - `COMPONENT` / `SERVICE` — prose names (`payments`, `checkout-api`), matched case-insensitively
 *   on word tokens: every token of the name must appear among the path's tokens. `checkout-api`
 *   therefore matches `src/checkout/api/client.ts` but not `src/checkout/cart.ts`.
 *
 * An area whose value is blank, or which parses to nothing usable, authorizes nothing and is
 * dropped. Dropping it can only leave more paths unmatched, which is the strict direction
 * (Req 11.5).
 *
 * ## Exclusions
 *
 * An area whose value starts with `!` is an *exclusion*: a path it matches is filtered out of the
 * calculation entirely rather than counted as authorized. Exclusions are checked before
 * inclusions, so `src/**` with `!src/generated/**` scores a change to `src/generated/api.ts` as
 * neither in nor out of scope — it simply is not evidence either way, and a change that touches
 * only excluded paths leaves nothing to score (EXCLUDED, see below).
 *
 * This is the only way the component can *shrink* its own denominator, so it is deliberately
 * explicit: nothing is excluded unless the contract says so.
 *
 * ## When the component declines to score
 *
 * Two inputs leave the fraction undefined, and both yield EXCLUDED so the composite scorer drops
 * the weight and renormalizes rather than inventing a number (Req 8.1, 8.2):
 *
 * - **No usable Declared_Areas** — nothing authorizes anything, so every path would read as
 *   out-of-scope and the component would report maximum drift on a contract that simply never
 *   named an area (Req 5.2). Reason {@link SCOPE_NO_DECLARED_AREAS_REASON}.
 * - **No changed paths left to consider** — a pull request whose development information exposes
 *   no file list, or a change whose every path was excluded. The fraction would be 0/0. Reason
 *   {@link SCOPE_NO_PATHS_REASON}.
 *
 * Neither reason code is scope-specific: `ReasonCode` has none, and this module does not get to
 * widen a shared enum. `INSUFFICIENT_INTENT` and `SCORE_UNAVAILABLE` are the two closest honest
 * readings — the contract did not say enough, and the component has no score — and they are
 * exported as named constants so the decision chain and the explanation layer can match on them
 * without repeating the choice.
 *
 * ## Determinism and order-independence
 *
 * Paths are normalized, deduplicated, and sorted by {@link normalizePaths} before anything is
 * matched, so a permutation of `changedPaths` produces an identical score *and* identical detail
 * lists (Req 5.4, 8.5). The score is a ratio of two integers derived from sorted input: there is
 * no accumulation order to depend on. Matching never consults a clock, a random source, or the
 * iteration order of a hash (Req 8.7).
 *
 * The module is pure and platform-free. The glob engine is written here rather than taken from a
 * dependency so that matching behaviour is pinned by this repository's tests, and so the core
 * carries no transitive runtime dependency (Req 8.7).
 */

import { normalizePath, normalizePaths } from '../changeSet';
import {
  EXCLUDED,
  type ChangeSet,
  type ComponentKey,
  type ComponentResult,
  type DeclaredArea,
  type IntentContract,
  type ReasonCode,
} from '../types';

/* -------------------------------------------------------------------------- */
/* Shared helpers                                                             */
/* -------------------------------------------------------------------------- */

/** Tolerates a non-array arriving from storage, a resolver payload, or an untyped boundary. */
const asArray = <T>(value: readonly T[] | undefined | null): readonly T[] =>
  Array.isArray(value) ? value : [];

/**
 * Lowercase word tokens, split on non-alphanumerics and on camel-case boundaries.
 *
 * `src/checkoutApi/cart_v2.ts` tokenizes to `src, checkout, api, cart, v2, ts`. Digits stay
 * attached to their word, so `v2` is one token: the same rule applies to both sides of a
 * comparison, so an area named `cart_v2` and a path containing `cartV2` meet in the middle.
 */
const tokenize = (value: string): string[] =>
  value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token.length > 0);

/* -------------------------------------------------------------------------- */
/* Glob matching                                                              */
/* -------------------------------------------------------------------------- */

/** Tests one normalized, repository-relative path against a compiled glob. */
export type GlobMatcher = (path: string) => boolean;

/**
 * Longest glob this module will compile. A pattern reaches here from Jira or Confluence prose by
 * way of contract assembly, so it is untrusted input to a regular-expression builder; the bound
 * keeps compilation cheap and bounds the matcher's work. A longer pattern authorizes nothing,
 * which can only leave paths unmatched (Req 11.5).
 */
export const MAX_GLOB_LENGTH = 512;

/**
 * Most alternatives one `{a,b}` pattern may expand to. Expansion is multiplicative across nested
 * groups, so a cap is what keeps a pasted pattern from turning into thousands of regexes.
 * Alternatives beyond the cap are dropped, which narrows what the area authorizes rather than
 * widening it.
 */
export const MAX_BRACE_EXPANSIONS = 64;

/** A glob that authorizes nothing: the safe reading of a pattern this module cannot compile. */
const NEVER: GlobMatcher = () => false;

/** Characters that must be escaped to appear literally in a regular expression. */
const REGEX_METACHARACTERS = /[.*+?^${}()|[\]\\]/;

const escapeLiteral = (char: string): string =>
  REGEX_METACHARACTERS.test(char) ? `\\${char}` : char;

/** A `{...}` group: the index of its opening brace and of the `}` that closes it. */
interface BraceSpan {
  readonly start: number;
  readonly end: number;
}

/**
 * The first `{...}` group in `pattern`, or null when there is none to expand — including an
 * unterminated `{`, whose brace is then treated as a literal character.
 *
 * `[...]` character classes are skipped: a brace inside a class is a character, not a group.
 */
const findBraceSpan = (pattern: string): BraceSpan | null => {
  let inClass = false;
  let start = -1;
  let depth = 0;

  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern.charAt(index);
    if (inClass) {
      if (char === ']') {
        inClass = false;
      }
      continue;
    }
    if (char === '[') {
      inClass = true;
    } else if (char === '{') {
      if (start === -1) {
        start = index;
      }
      depth += 1;
    } else if (char === '}' && start !== -1) {
      depth -= 1;
      if (depth === 0) {
        return { start, end: index };
      }
    }
  }
  return null;
};

/** The comma-separated alternatives of a brace body, splitting only at the top level. */
const splitAlternatives = (body: string): string[] => {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let inClass = false;

  for (let index = 0; index < body.length; index += 1) {
    const char = body.charAt(index);
    if (inClass) {
      current += char;
      if (char === ']') {
        inClass = false;
      }
      continue;
    }
    if (char === '[') {
      inClass = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
    } else if (char === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
};

/**
 * The brace-free forms of a glob: `src/{a,b}/*.ts` becomes `src/a/*.ts` and `src/b/*.ts`.
 *
 * Expanding before splitting on `/` is what lets a group span a separator (`{src/a,test/a}/**`)
 * and nest (`src/{a,{b,c}}/**`). The result is capped at {@link MAX_BRACE_EXPANSIONS}; a pattern
 * that would expand further keeps only the alternatives found so far.
 */
export const expandBraces = (pattern: string): string[] => {
  const span = findBraceSpan(pattern);
  if (span === null) {
    return [pattern];
  }

  const prefix = pattern.slice(0, span.start);
  const suffix = pattern.slice(span.end + 1);
  const expanded: string[] = [];

  for (const alternative of splitAlternatives(pattern.slice(span.start + 1, span.end))) {
    for (const nested of expandBraces(`${prefix}${alternative}${suffix}`)) {
      expanded.push(nested);
      if (expanded.length >= MAX_BRACE_EXPANSIONS) {
        return expanded;
      }
    }
  }
  return expanded;
};

/** The index of the `]` closing the class that opens at `open`, or -1 when it is unterminated. */
const findClassEnd = (segment: string, open: number): number => {
  let index = open + 1;
  if (segment.charAt(index) === '!' || segment.charAt(index) === '^') {
    index += 1;
  }
  // A `]` immediately after the (optional) negation is a literal member of the class.
  if (segment.charAt(index) === ']') {
    index += 1;
  }
  const close = segment.indexOf(']', index);
  return close;
};

/**
 * A `[...]` character class as a regular-expression class. `!` and `^` negate; a negated class
 * also excludes `/`, because no class may ever match a path separator.
 */
const classRegex = (raw: string): string => {
  const negated = raw.startsWith('!') || raw.startsWith('^');
  const body = (negated ? raw.slice(1) : raw)
    .replace(/\\/g, '\\\\')
    .replace(/\]/g, '\\]')
    .replace(/\^/g, '\\^');

  if (body.length === 0) {
    // `[]` is empty and matches nothing; `[!]` excludes nothing but the separator.
    return negated ? '[^/]' : '(?!)';
  }
  return negated ? `[^/${body}]` : `[${body}]`;
};

/**
 * One path segment as a regular expression: `*` is any run of characters inside the segment, `?`
 * is exactly one, `[...]` is a character class, and everything else is literal. None of them ever
 * matches `/`; crossing a separator is `**`'s job alone.
 */
const segmentRegex = (segment: string): string => {
  let out = '';
  let index = 0;

  while (index < segment.length) {
    const char = segment.charAt(index);
    if (char === '*') {
      // A run of `*` inside a segment says nothing more than a single `*`, and collapsing it
      // keeps the regex free of adjacent unbounded quantifiers.
      while (segment.charAt(index) === '*') {
        index += 1;
      }
      out += '[^/]*';
      continue;
    }
    if (char === '?') {
      out += '[^/]';
      index += 1;
      continue;
    }
    if (char === '[') {
      const close = findClassEnd(segment, index);
      if (close === -1) {
        out += '\\[';
        index += 1;
        continue;
      }
      out += classRegex(segment.slice(index + 1, close));
      index = close + 1;
      continue;
    }
    out += escapeLiteral(char);
    index += 1;
  }
  return out;
};

/**
 * The segments of a glob as a regular expression, with `**` spanning zero or more segments.
 *
 * Separators are emitted *before* each ordinary segment rather than after, which is what lets a
 * `**` that matches zero segments leave no stray `/` behind: a leading one accepts `api.ts` for
 * the two-segment pattern `[**, api.ts]`, and a medial one accepts `src/api.ts` for the
 * three-segment pattern `[src, **, api.ts]`.
 */
const segmentsRegex = (segments: readonly string[]): string => {
  let out = '';
  let needSeparator = false;

  segments.forEach((segment, index) => {
    if (segment === '**') {
      if (index === segments.length - 1) {
        out += needSeparator ? '(?:/.*)?' : '.*';
      } else if (needSeparator) {
        out += '(?:/[^/]+)*';
      } else {
        out += '(?:[^/]+/)*';
      }
      return;
    }
    out += (needSeparator ? '/' : '') + segmentRegex(segment);
    needSeparator = true;
  });
  return out;
};

/** Adjacent `**` segments say nothing more than one, and nesting them would nest quantifiers. */
const collapseSegments = (segments: readonly string[]): string[] =>
  segments.filter(
    (segment, index) => segment.length > 0 && !(segment === '**' && segments[index - 1] === '**'),
  );

/**
 * Compiles one brace-free glob. Returns null when the pattern cannot be turned into a usable
 * regular expression — an out-of-order range such as `[z-a]`, for instance.
 */
const compileAlternative = (glob: string): RegExp | null => {
  const segments = collapseSegments(glob.split('/'));
  if (segments.length === 0) {
    return null;
  }

  // A pattern naming no directory matches at any depth, as `.gitignore` patterns do: a contract
  // that says `refund.ts` means the file, wherever it lives.
  const anyDepth = !glob.includes('/');
  // A glob also matches everything beneath what it names, so an area naming a directory
  // (`src/core`) authorizes the directory's contents.
  const source = `^${anyDepth ? '(?:[^/]+/)*' : ''}(?:${segmentsRegex(segments)})(?:/.*)?$`;

  try {
    return new RegExp(source);
  } catch {
    return null;
  }
};

/**
 * Compiles a glob into a matcher over normalized, repository-relative paths.
 *
 * Supported syntax, matched case-sensitively:
 *
 * | Pattern | Matches |
 * |---|---|
 * | `src/core/scope.ts` | that path, and anything beneath it |
 * | `src/core` | the directory's contents |
 * | `scope.ts` | a file of that name at any depth |
 * | `*` / `?` | characters inside one segment |
 * | `**` | zero or more whole segments |
 * | `[abc]`, `[a-z]`, `[!abc]` | one character from (or outside) a class; never `/` |
 * | `{a,b}` | alternation, nestable, may span separators |
 *
 * A pattern longer than {@link MAX_GLOB_LENGTH}, or one that compiles to no usable expression,
 * matches nothing.
 */
export const compileGlob = (glob: string): GlobMatcher => {
  if (typeof glob !== 'string') {
    return NEVER;
  }
  const trimmed = glob.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_GLOB_LENGTH) {
    return NEVER;
  }

  const expressions = expandBraces(trimmed)
    .map(compileAlternative)
    .filter((expression): expression is RegExp => expression !== null);

  if (expressions.length === 0) {
    return NEVER;
  }
  return (path: string): boolean => expressions.some((expression) => expression.test(path));
};

/** True when `path` matches `glob`. See {@link compileGlob} for the supported syntax. */
export const matchesGlob = (glob: string, path: string): boolean => compileGlob(glob)(path);

/* -------------------------------------------------------------------------- */
/* Declared_Area matching                                                     */
/* -------------------------------------------------------------------------- */

/** Tests a path against one Declared_Area, given the path's word tokens. */
type AreaMatcher = (path: string, tokens: ReadonlySet<string>) => boolean;

/** A Declared_Area ready to match: its matcher, and whether it excludes rather than authorizes. */
interface CompiledArea {
  readonly negated: boolean;
  readonly matches: AreaMatcher;
}

/**
 * A Declared_Area as a matcher, or null when it authorizes nothing usable: a blank value, a value
 * that is nothing but `!`, a path glob that normalizes away, or a name with no word tokens.
 */
const compileArea = (area: DeclaredArea): CompiledArea | null => {
  if (area == null || typeof area !== 'object' || typeof area.value !== 'string') {
    return null;
  }
  const raw = area.value.trim();
  const negated = raw.startsWith('!');
  const value = (negated ? raw.slice(1) : raw).trim();
  if (value.length === 0) {
    return null;
  }

  if (area.kind === 'PATH_GLOB') {
    // The same normalization the changed paths get, so both sides of the comparison agree about
    // `./`, `//`, and a trailing `/` (Req 4.6).
    const glob = normalizePath(value);
    if (glob === null) {
      return null;
    }
    const matcher = compileGlob(glob);
    return { negated, matches: (path) => matcher(path) };
  }

  // COMPONENT, SERVICE, and anything a damaged record puts in `kind`: a prose name, matched on
  // tokens. A name written as a path (`src/payments`) still works — it tokenizes to the words
  // the path itself carries.
  const required = tokenize(value);
  if (required.length === 0) {
    return null;
  }
  return { negated, matches: (_path, tokens) => required.every((token) => tokens.has(token)) };
};

/* -------------------------------------------------------------------------- */
/* Component                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * EXCLUDED because the contract names no usable Declared_Area, so there is nothing to measure
 * scope against (Req 5.2). `ReasonCode` has no scope-specific member; this is the closest honest
 * reading — the contract did not say enough.
 */
export const SCOPE_NO_DECLARED_AREAS_REASON: ReasonCode = 'INSUFFICIENT_INTENT';

/**
 * EXCLUDED because no changed path was left to consider: the change lists none (a pull request
 * whose development information exposes no file list), or every one it lists is excluded by the
 * contract. The fraction would be 0/0.
 */
export const SCOPE_NO_PATHS_REASON: ReasonCode = 'SCORE_UNAVAILABLE';

/** The evidence behind a Scope_Mismatch score. Every list is deduplicated and sorted (Req 5.3). */
export interface ScopeMismatchDetail {
  /** Changed paths that match no Declared_Area: the scope creep a reviewer should look at. */
  readonly unmatchedPaths: string[];
  /** Changed paths the contract authorizes. */
  readonly matchedPaths: string[];
  /** Changed paths an exclusion (`!glob`) filtered out of the calculation entirely. */
  readonly excludedPaths: string[];
  /** The denominator: `matchedPaths.length + unmatchedPaths.length`. */
  readonly consideredPathCount: number;
  /** Usable authorizing areas. 0 means EXCLUDED with {@link SCOPE_NO_DECLARED_AREAS_REASON}. */
  readonly declaredAreaCount: number;
  /** Usable exclusion areas. */
  readonly exclusionCount: number;
}

/** The contract fields this component reads. An `IntentContract` satisfies it as-is. */
export interface ScopeContract {
  readonly declaredAreas?: readonly DeclaredArea[] | null;
}

/** The Change_Set fields this component reads. A `ChangeSet` satisfies it as-is. */
export interface ScopeChange {
  readonly changedPaths?: readonly string[] | null;
}

/**
 * The Scope_Mismatch Component_Score: the fraction of considered changed paths that match no
 * Declared_Area, with the matched, unmatched, and excluded paths as detail (Req 5.1, 5.3).
 *
 * Returns 0 when every considered path is authorized (Req 5.5), 1 when none is, and EXCLUDED when
 * the fraction is undefined — no usable Declared_Areas (Req 5.2) or nothing left to consider. The
 * result is invariant under permutation of `changedPaths`, detail lists included (Req 5.4).
 *
 * @param contract The Intent_Contract whose Declared_Areas authorize the change.
 * @param change The Change_Set being scored. Paths need not be normalized; they are normalized
 *   here, so an un-normalized draft scores exactly as its normalized form does.
 */
export const scoreScopeMismatch = (
  contract: ScopeContract,
  change: ScopeChange,
): ComponentResult => {
  const areas = asArray(contract?.declaredAreas)
    .map(compileArea)
    .filter((area): area is CompiledArea => area !== null);
  const inclusions = areas.filter((area) => !area.negated);
  const exclusions = areas.filter((area) => area.negated);

  if (inclusions.length === 0) {
    const detail: ScopeMismatchDetail = {
      unmatchedPaths: [],
      matchedPaths: [],
      excludedPaths: [],
      consideredPathCount: 0,
      declaredAreaCount: 0,
      exclusionCount: exclusions.length,
    };
    return { value: EXCLUDED, reason: SCOPE_NO_DECLARED_AREAS_REASON, detail };
  }

  const matchedPaths: string[] = [];
  const unmatchedPaths: string[] = [];
  const excludedPaths: string[] = [];

  // Normalized, deduplicated, sorted: the same input in any order walks this loop identically
  // (Req 5.4).
  for (const path of normalizePaths(change?.changedPaths)) {
    const tokens = new Set(tokenize(path));
    // Exclusions win: an excluded path is evidence of neither scope nor drift.
    if (exclusions.some((area) => area.matches(path, tokens))) {
      excludedPaths.push(path);
    } else if (inclusions.some((area) => area.matches(path, tokens))) {
      matchedPaths.push(path);
    } else {
      unmatchedPaths.push(path);
    }
  }

  const consideredPathCount = matchedPaths.length + unmatchedPaths.length;
  const detail: ScopeMismatchDetail = {
    unmatchedPaths,
    matchedPaths,
    excludedPaths,
    consideredPathCount,
    declaredAreaCount: inclusions.length,
    exclusionCount: exclusions.length,
  };

  if (consideredPathCount === 0) {
    return { value: EXCLUDED, reason: SCOPE_NO_PATHS_REASON, detail };
  }
  return { value: unmatchedPaths.length / consideredPathCount, detail };
};

/**
 * The Scope_Mismatch scoring component (Req 5).
 *
 * `score` is asynchronous to match the shape the composite scorer runs its components with, even
 * though this one is pure arithmetic and always resolves immediately. It reads neither the
 * configuration nor the deadline, so it is safe to call with any of them.
 */
export interface ScopeMismatchComponent {
  readonly key: Extract<ComponentKey, 'scope'>;
  score(contract: IntentContract, changeSet: ChangeSet): Promise<ComponentResult>;
}

export const scopeMismatchComponent: ScopeMismatchComponent = {
  key: 'scope',
  score: (contract, changeSet) => Promise.resolve(scoreScopeMismatch(contract, changeSet)),
};
