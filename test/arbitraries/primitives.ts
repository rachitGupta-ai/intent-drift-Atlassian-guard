/**
 * Shared building blocks for the model arbitraries.
 *
 * Generators draw from a small domain vocabulary rather than from arbitrary unicode. Two
 * reasons: the generated values look like the Jira/Confluence/repository data the app actually
 * sees, and criteria text, commit messages, and file paths share a token pool, so overlap-based
 * logic (deterministic coverage, scope matching) sees meaningful inputs instead of inputs that
 * never overlap. Nothing here filters broadly — every arbitrary constructs valid values.
 */

import fc from 'fast-check';

import { ACTOR_ORIGINS, type AccountId, type Actor, type ActorOrigin } from '../../src/core/types';

/** Domain words shared by titles, criteria text, paths, components, and commit messages. */
export const VOCABULARY = [
  'checkout',
  'payment',
  'order',
  'invoice',
  'auth',
  'token',
  'session',
  'cart',
  'shipping',
  'refund',
  'ledger',
  'webhook',
  'retry',
  'timeout',
  'config',
  'schema',
  'migration',
  'panel',
  'dashboard',
  'report',
] as const;

export const PROJECT_KEYS = ['IDG', 'PAY', 'OPS', 'CHK'] as const;

/** A single domain word. */
export const wordArb = (): fc.Arbitrary<string> => fc.constantFrom(...VOCABULARY);

export const wordsArb = (minLength = 1, maxLength = 6): fc.Arbitrary<string[]> =>
  fc.array(wordArb(), { minLength, maxLength });

/** A space-separated phrase, e.g. `refund webhook retry`. */
export const phraseArb = (minWords = 2, maxWords = 8): fc.Arbitrary<string> =>
  wordsArb(minWords, maxWords).map((words) => words.join(' '));

/** Lowercase hex of a fixed length, used for account ids, hashes, and site ids. */
export const hexArb = (length: number): fc.Arbitrary<string> =>
  fc
    .array(fc.constantFrom(...'0123456789abcdef'.split('')), {
      minLength: length,
      maxLength: length,
    })
    .map((chars) => chars.join(''));

/** An Atlassian account id (24 hex characters, as Jira cloud ids are shaped). */
export const accountIdArb = (): fc.Arbitrary<AccountId> => hexArb(24);

/** A set of distinct account ids. */
export const accountIdsArb = (minLength = 0, maxLength = 4): fc.Arbitrary<AccountId[]> =>
  fc.uniqueArray(accountIdArb(), { minLength, maxLength });

/** A sha256 digest in lowercase hex. */
export const sha256Arb = (): fc.Arbitrary<string> => hexArb(64);

export const projectKeyArb = (): fc.Arbitrary<string> => fc.constantFrom(...PROJECT_KEYS);

/** A Jira work item key, e.g. `PAY-137`. */
export const workItemKeyArb = (): fc.Arbitrary<string> =>
  fc
    .tuple(projectKeyArb(), fc.integer({ min: 1, max: 999 }))
    .map(([project, number]) => `${project}-${number}`);

/** An ARI for the given service and resource type, e.g. `ari:cloud:jira:<site>/issue/4821`. */
export const ariArb = (
  service: 'jira' | 'confluence' | 'teams' | 'graph',
  resourceType: string,
): fc.Arbitrary<string> =>
  fc
    .tuple(hexArb(8), fc.integer({ min: 1000, max: 9999 }))
    .map(([site, id]) => `ari:cloud:${service}:${site}/${resourceType}/${id}`);

/** A browsable Atlassian URL. */
export const urlArb = (): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.constantFrom('browse', 'wiki/spaces/DOC/pages'),
      wordArb(),
      fc.integer({ min: 1, max: 9999 }),
    )
    .map(([prefix, word, id]) => `https://example.atlassian.net/${prefix}/${word}-${id}`);

/** A repository file path, e.g. `src/payment/refund.ts`. */
export const filePathArb = (): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.constantFrom('src', 'lib', 'services', 'test'),
      wordArb(),
      wordArb(),
      fc.constantFrom('ts', 'tsx', 'java', 'yml', 'json'),
    )
    .map(([root, dir, file, extension]) => `${root}/${dir}/${file}.${extension}`);

/** A distinct, sorted set of file paths, matching what `normalize` produces. */
export const filePathsArb = (minLength = 1, maxLength = 6): fc.Arbitrary<string[]> =>
  fc
    .uniqueArray(filePathArb(), { minLength, maxLength })
    .map((paths) => [...paths].sort((a, b) => a.localeCompare(b)));

/** A Declared_Area path glob, e.g. `src/payment/**`. */
export const pathGlobArb = (): fc.Arbitrary<string> =>
  fc
    .tuple(fc.constantFrom('src', 'lib', 'services'), wordArb(), fc.constantFrom('**', '*.ts', '*'))
    .map(([root, dir, tail]) => `${root}/${dir}/${tail}`);

/** A conventional-commit style message drawn from the shared vocabulary. */
export const commitMessageArb = (): fc.Arbitrary<string> =>
  fc
    .tuple(fc.constantFrom('feat', 'fix', 'chore', 'refactor', 'test'), wordArb(), phraseArb(2, 6))
    .map(([type, scope, subject]) => `${type}(${scope}): ${subject}`);

export const commitMessagesArb = (minLength = 0, maxLength = 4): fc.Arbitrary<string[]> =>
  fc.array(commitMessageArb(), { minLength, maxLength });

/**
 * An ISO-8601 instant inside a fixed window. The window is a constant, so sampling is fully
 * reproducible from the fast-check seed and never depends on when the suite runs.
 */
const INSTANT_WINDOW_START = Date.parse('2025-01-01T00:00:00.000Z');
const INSTANT_WINDOW_END = Date.parse('2026-12-31T23:59:59.000Z');

export const isoInstantArb = (): fc.Arbitrary<string> =>
  fc
    .integer({ min: INSTANT_WINDOW_START, max: INSTANT_WINDOW_END })
    .map((ms) => new Date(ms).toISOString());

/** An instant strictly after `from`, for createdAt/expiresAt pairs. */
export const isoInstantAfterArb = (from: string, maxDeltaMs = 7 * 24 * 60 * 60 * 1000) =>
  fc.integer({ min: 1, max: maxDeltaMs }).map((delta) => new Date(Date.parse(from) + delta).toISOString());

/** An opaque record identifier. */
export const idArb = (): fc.Arbitrary<string> => fc.uuid();

/** An app installation id. */
export const installationIdArb = (): fc.Arbitrary<string> => hexArb(12);

export const actorOriginArb = (): fc.Arbitrary<ActorOrigin> => fc.constantFrom(...ACTOR_ORIGINS);

/** The authenticated caller. Pass `origin` to pin human-UI or agent-originated callers. */
export const actorArb = (origin?: ActorOrigin): fc.Arbitrary<Actor> =>
  fc.record({
    accountId: accountIdArb(),
    origin: origin === undefined ? actorOriginArb() : fc.constant(origin),
  });

/** Callers that are not a human UI interaction: contract mutations (Req 2.5) and approvals (Req 12.4). */
export const agentActorArb = (): fc.Arbitrary<Actor> =>
  fc.record({
    accountId: accountIdArb(),
    origin: fc.constantFrom<ActorOrigin>('ROVO_AGENT', 'ACTION', 'MCP'),
  });
