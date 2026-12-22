/**
 * Sanity tests for the Teamwork Graph client (Req 1.2, 1.8, 3.2, 3.3, 22.1).
 *
 * Three layers, and they test different things.
 *
 * `classifyTwgResponses` and `classifyTwgFailure` are pure, so they are checked directly as
 * functions: what an empty read means, what an unfinished pagination means, which reason wins
 * when several failures disagree. The universal statement — a failed read is never reported as
 * empty, for *any* response sequence — is Property 34 (task 11.2); the cases here pin the
 * individual rules that property cannot name.
 *
 * The client is checked as a boundary over an injected transport: a clean read, a genuinely empty
 * one, a half-read one, a scope that is switched off, a rate limit that outlives the retries, and
 * an attempt that overruns its slice of the deadline. `@forge/api` is mocked, so nothing here
 * touches the network.
 *
 * The last test is about what *leaves* the module rather than what it returns: an upstream error
 * message and a credential in the parameters must not reach a log line (Req 22.4, 22.5).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createDeadline, type Deadline } from '../../core/deadline';
import type { ImpactedTeam } from '../../core/scoring/blast';
import type { Actor, DeclaredArea } from '../../core/types';

/* -------------------------------------------------------------------------- */
/* `@forge/api` mock                                                          */
/* -------------------------------------------------------------------------- */

const forge = vi.hoisted(() => ({
  requestTeamworkGraph: vi.fn(),
  asUser: vi.fn(),
  asApp: vi.fn(),
}));

vi.mock('@forge/api', () => ({ asUser: forge.asUser, asApp: forge.asApp }));

import {
  PERSISTED_QUERIES,
  TWG_OPERATIONS,
  TWG_QUERY_KEYS,
  backoffDelayMs,
  classifyTwgFailure,
  classifyTwgResponses,
  containsRawCypher,
  createTwgClient,
  getPersistedQuery,
  isSendableDocument,
  isValidOperationName,
  omissionReasonFor,
  readConnection,
  toTwgResult,
  type TwgClientOptions,
  type TwgLogger,
  type TwgPageOutcome,
  type TwgRawResponse,
  type TwgTransport,
} from './twgClient';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const actor: Actor = { accountId: '5b10a2844c20165700ede21g', origin: 'HUMAN_UI' };

/** A live deadline driven by a frozen clock: pure, and never flaky. */
const live = (budgetMs = 10_000): Deadline => createDeadline(0, budgetMs, () => 0);

/** A deadline whose budget is already gone. */
const spent = (): Deadline => createDeadline(0, 0, () => 0);

const AREAS: DeclaredArea[] = [
  { kind: 'PATH_GLOB', value: 'src/gateway/**', sourceRef: 'ari:issue/1' },
];

const WORK_ITEM_ARI = 'ari:cloud:jira:site::issue/10042';

const PAYMENTS = 'ari:cloud:identity::team/payments';
const GATEWAY = 'ari:cloud:identity::team/gateway';

const body = (value: unknown, status = 200): TwgRawResponse => ({
  status,
  ok: status >= 200 && status < 300,
  body: value,
});

/** An ownership page in the shape the registry entry reads. */
const ownershipPage = (
  teams: readonly { ari: string; name?: string }[],
  hasNextPage = false,
  endCursor: string | null = null,
): TwgRawResponse =>
  body({
    data: {
      teamworkGraph: {
        ownershipByArea: {
          nodes: teams.map((team) => ({ team })),
          pageInfo: { hasNextPage, endCursor },
        },
      },
    },
  });

/** A dependents page in the shape the registry entry reads. */
const dependentsPage = (
  nodes: readonly { ari?: string; type?: string; title?: string }[],
): TwgRawResponse =>
  body({
    data: {
      teamworkGraph: {
        workItem: {
          dependents: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
        },
      },
    },
  });

interface LogEntry {
  message: string;
  payload: unknown;
}

const recordingLogger = (): { logger: TwgLogger; entries: LogEntry[] } => {
  const entries: LogEntry[] = [];

  return {
    entries,
    logger: {
      debug: (message, payload) => entries.push({ message, payload }),
      warn: (message, payload) => entries.push({ message, payload }),
    },
  };
};

const silentLogger: TwgLogger = { debug: () => undefined, warn: () => undefined };

/** A client whose backoff costs nothing and whose attempts are short. */
const clientOver = (
  transport: TwgTransport,
  overrides: Partial<TwgClientOptions> = {},
  logger: TwgLogger = silentLogger,
) =>
  createTwgClient(
    { transport, sleep: async () => undefined, logger },
    { callTimeoutMs: 50, ...overrides },
  );

/** A transport that replays the given responses, one per call. */
const replay = (...responses: readonly TwgRawResponse[]): TwgTransport => {
  let call = 0;

  return async () => {
    const response = responses[Math.min(call, responses.length - 1)];
    call += 1;
    if (response === undefined) {
      throw new Error('no response configured');
    }

    return response;
  };
};

const page = <T>(
  rows: readonly T[],
  hasNextPage = false,
  endCursor: string | null = null,
): TwgPageOutcome<T> => ({ ok: true, page: { rows, hasNextPage, endCursor } });

/* -------------------------------------------------------------------------- */
/* Operation names, documents, registry (design rules 2 and 6, Req 1.8)       */
/* -------------------------------------------------------------------------- */

describe('operation names (design rule 2)', () => {
  it('accepts the app prefix with a long enough operation', () => {
    expect(isValidOperationName('idg_teamOwnership')).toBe(true);
    expect(isValidOperationName('idg_work')).toBe(true);
  });

  it('rejects a short company, a short operation, and a missing separator', () => {
    expect(isValidOperationName('id_teamOwnership')).toBe(false);
    expect(isValidOperationName('idg_abc')).toBe(false);
    expect(isValidOperationName('idgTeamOwnership')).toBe(false);
    expect(isValidOperationName('')).toBe(false);
    expect(isValidOperationName(undefined)).toBe(false);
  });

  it('pins the boundaries: company of 3 and operation of 4 pass, one fewer fails', () => {
    expect(isValidOperationName('abc_abcd')).toBe(true);
    expect(isValidOperationName('ab_abcd')).toBe(false);
    expect(isValidOperationName('abc_abc')).toBe(false);
  });

  it('rejects names with non-alphanumeric parts or extra separators', () => {
    expect(isValidOperationName('idg_team-ownership')).toBe(false);
    expect(isValidOperationName('idg_team_ownership')).toBe(false);
    expect(isValidOperationName('_teamOwnership')).toBe(false);
    expect(isValidOperationName(42)).toBe(false);
  });

  it('declares every operation name as a constant that passes the check', () => {
    for (const name of Object.values(TWG_OPERATIONS)) {
      expect(isValidOperationName(name), name).toBe(true);
    }
  });
});

describe('raw-Cypher rejection (design rule 6, Req 1.8)', () => {
  it('refuses a Cypher traversal', () => {
    const cypher = 'MATCH (i:Issue {key: $key})-[:DEPENDS_ON]->(d) RETURN d';

    expect(containsRawCypher(cypher)).toBe(true);
    expect(isSendableDocument(cypher)).toBe(false);
  });

  it('refuses a mutation document even though it is GraphQL', () => {
    expect(isSendableDocument('mutation idg_write($x: ID!) { write(id: $x) { ok } }')).toBe(false);
  });

  it('accepts a GraphQL read', () => {
    expect(isSendableDocument('query idg_teamOwnership { teamworkGraph { ping } }')).toBe(true);
  });

  it('holds only sendable, well-named queries in the registry', () => {
    const keys = Object.keys(PERSISTED_QUERIES);
    expect(keys.length).toBeGreaterThan(0);

    for (const key of keys) {
      const query = getPersistedQuery(key);
      expect(query, key).not.toBeNull();
      expect(query?.key, key).toBe(key);
      expect(isValidOperationName(query?.operationName), key).toBe(true);
      expect(isSendableDocument(query?.document), key).toBe(true);
      expect(containsRawCypher(query?.document), key).toBe(false);
    }
  });

  it('reports an unknown query key rather than guessing', () => {
    expect(getPersistedQuery('twg.notRegistered.v1')).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Pure classification                                                        */
/* -------------------------------------------------------------------------- */

describe('classifyTwgFailure (design rule 3)', () => {
  it('reads a switched-off scope out of an HTTP 200 error body', () => {
    const failure = classifyTwgFailure(200, {
      errors: [{ message: "requires missing scope 'read:graph:user:atlassian'" }],
    });

    expect(failure.kind).toBe('MISSING_SCOPE');
    expect(failure.retryable).toBe(false);
    expect(omissionReasonFor(failure.kind)).toBe('MISSING_SCOPE');
  });

  it('separates a permission denial from a missing scope', () => {
    const failure = classifyTwgFailure(403, { errors: [{ message: 'Forbidden' }] });

    expect(failure.kind).toBe('NO_PERMISSION');
    expect(omissionReasonFor(failure.kind)).toBe('NO_PERMISSION');
  });

  it('treats a rate limit and a 5xx as retryable', () => {
    expect(classifyTwgFailure(429, null)).toMatchObject({
      kind: 'RATE_LIMITED',
      retryable: true,
    });
    expect(classifyTwgFailure(503, null)).toMatchObject({ kind: 'TRANSIENT', retryable: true });
    expect(
      classifyTwgFailure(200, { errors: [{ message: 'Too many requests, try again' }] }),
    ).toMatchObject({ kind: 'RATE_LIMITED', retryable: true });
  });

  it('does not retry a request the server will refuse again', () => {
    expect(classifyTwgFailure(200, { errors: [{ message: 'operation name is invalid' }] })).toMatchObject(
      { kind: 'REJECTED', retryable: false },
    );
    expect(classifyTwgFailure(400, null)).toMatchObject({ kind: 'REJECTED', retryable: false });
  });

  it('maps every non-scope, non-permission failure to TRANSIENT_ERROR', () => {
    for (const kind of ['RATE_LIMITED', 'TRANSIENT', 'MALFORMED', 'REJECTED', 'DEADLINE', 'PAGE_GUARD'] as const) {
      expect(omissionReasonFor(kind), kind).toBe('TRANSIENT_ERROR');
    }
  });
});

describe('classifyTwgResponses (Property 34)', () => {
  it('reports RETRIEVED only when every page was clean and pagination finished', () => {
    const classification = classifyTwgResponses([page([{ ari: PAYMENTS }])]);

    expect(classification.outcome).toBe('FOUND');
    expect(classification.entry).toEqual({ state: 'RETRIEVED', reason: null });
    expect(classification.complete).toBe(true);
    expect(classification.rows).toHaveLength(1);
  });

  it('reports EMPTY for a finished read that genuinely found nothing', () => {
    const classification = classifyTwgResponses([page([])]);

    expect(classification.outcome).toBe('NOT_FOUND');
    expect(classification.entry).toEqual({ state: 'EMPTY', reason: null });
  });

  it('never reports an unread graph as empty', () => {
    const classification = classifyTwgResponses([]);

    expect(classification.outcome).toBe('ERROR');
    expect(classification.entry).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'TRANSIENT_ERROR',
    });
  });

  it('refuses to call an unfinished pagination complete', () => {
    const classification = classifyTwgResponses([page([{ ari: PAYMENTS }], true, 'cursor-1')]);

    expect(classification.outcome).toBe('PARTIAL');
    expect(classification.entry.state).toBe('POSSIBLY_OMITTED');
    expect(classification.rows).toHaveLength(1);
  });

  it('keeps the rows it read while marking the read incomplete', () => {
    const classification = classifyTwgResponses([
      page([{ ari: PAYMENTS }], true, 'cursor-1'),
      { ok: false, failure: { kind: 'PAGE_GUARD', retryable: false } },
    ]);

    expect(classification.outcome).toBe('PARTIAL');
    expect(classification.rows).toEqual([{ ari: PAYMENTS }]);
    expect(classification.entry.reason).toBe('TRANSIENT_ERROR');
    expect(toTwgResult(classification)).toEqual({ omitted: true, reason: 'TRANSIENT_ERROR' });
  });

  it('names the most specific reason when failures disagree', () => {
    const classification = classifyTwgResponses([
      { ok: false, failure: { kind: 'TRANSIENT', retryable: true } },
      { ok: false, failure: { kind: 'MISSING_SCOPE', retryable: false } },
    ]);

    expect(classification.outcome).toBe('UNAVAILABLE');
    expect(classification.entry.reason).toBe('MISSING_SCOPE');
  });

  it('projects a complete read to the design TwgResult shape', () => {
    expect(toTwgResult(classifyTwgResponses([page([{ ari: GATEWAY }])]))).toEqual({
      omitted: false,
      data: [{ ari: GATEWAY }],
    });
  });
});

describe('readConnection', () => {
  it('reads nodes, edges, and an absent pageInfo', () => {
    expect(readConnection({ a: { nodes: [1, 2], pageInfo: { hasNextPage: true, endCursor: 'c' } } }, ['a'])).toEqual(
      { nodes: [1, 2], hasNextPage: true, endCursor: 'c' },
    );
    expect(readConnection({ a: { edges: [{ node: 7 }] } }, ['a'])).toEqual({
      nodes: [7],
      hasNextPage: false,
      endCursor: null,
    });
  });

  it('returns null for a path that does not resolve or a non-boolean hasNextPage', () => {
    expect(readConnection({ a: 1 }, ['a', 'b'])).toBeNull();
    expect(readConnection({ a: { nodes: [] } }, ['b'])).toBeNull();
    expect(readConnection({ a: { nodes: [], pageInfo: { hasNextPage: 'yes' } } }, ['a'])).toBeNull();
  });
});

describe('backoffDelayMs (design rule 4)', () => {
  it('doubles per retry and stops at the ceiling', () => {
    const options = { baseBackoffMs: 100, maxBackoffMs: 300 } as TwgClientOptions;

    expect(backoffDelayMs(1, options)).toBe(100);
    expect(backoffDelayMs(2, options)).toBe(200);
    expect(backoffDelayMs(3, options)).toBe(300);
    expect(backoffDelayMs(9, options)).toBe(300);
  });
});

/* -------------------------------------------------------------------------- */
/* The client                                                                 */
/* -------------------------------------------------------------------------- */

describe('TwgClient reads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    forge.asUser.mockReturnValue({ requestTeamworkGraph: forge.requestTeamworkGraph });
  });

  it('returns the rows of a successful lookup with a RETRIEVED entry', async () => {
    const client = clientOver(replay(ownershipPage([{ ari: PAYMENTS, name: 'Payments' }])));

    const read = await client.teamOwnership(AREAS, actor, live());

    expect(read.outcome).toBe('FOUND');
    expect(read.entry).toEqual({ state: 'RETRIEVED', reason: null });
    expect(read.rows).toEqual([{ ari: PAYMENTS, name: 'Payments' }]);
    expect(read.pagesRead).toBe(1);
  });

  it('reads dependents with their kind and title', async () => {
    const client = clientOver(
      replay(
        dependentsPage([
          { ari: 'ari:cloud:jira::issue/1', type: 'WORK_ITEM', title: 'Checkout' },
          { ari: 'ari:cloud:compass::service/2', type: 'COMPASS_SERVICE' },
          { type: 'WORK_ITEM', title: 'no ari, unusable' },
        ]),
      ),
    );

    const read = await client.dependents(WORK_ITEM_ARI, actor, live());

    expect(read.outcome).toBe('FOUND');
    expect(read.rows).toEqual([
      { ari: 'ari:cloud:jira::issue/1', kind: 'WORK_ITEM', title: 'Checkout' },
      { ari: 'ari:cloud:compass::service/2', kind: 'SERVICE' },
    ]);
  });

  it('reports a genuinely empty graph answer as EMPTY', async () => {
    const client = clientOver(replay(ownershipPage([])));

    const read = await client.teamOwnership(AREAS, actor, live());

    expect(read.outcome).toBe('NOT_FOUND');
    expect(read.entry).toEqual({ state: 'EMPTY', reason: null });
    expect(read.rows).toEqual([]);
  });

  it('treats HTTP 200 with an errors body as a failure, not as an empty result', async () => {
    const client = clientOver(
      replay(body({ data: null, errors: [{ message: 'missing scope read:graph:user:atlassian' }] })),
    );

    const read = await client.teamOwnership(AREAS, actor, live());

    expect(read.outcome).toBe('UNAVAILABLE');
    expect(read.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'MISSING_SCOPE' });
    expect(read.rows).toEqual([]);
  });

  it('rejects HTTP 200 carrying both data and errors, discarding the data', async () => {
    const page = ownershipPage([{ ari: PAYMENTS }]);
    const transport = vi.fn(async () =>
      body({
        ...(page.body as object),
        errors: [{ message: 'operation name is invalid' }],
      }),
    );

    const read = await clientOver(transport).teamOwnership(AREAS, actor, live());

    expect(read.outcome).toBe('ERROR');
    expect(read.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' });
    expect(read.rows).toEqual([]);
    // A rejected request is not retried: the server would refuse it again.
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('retries a rate limit that arrives as HTTP 200 with an errors body', async () => {
    const transport = vi.fn(
      replay(
        body({ errors: [{ message: 'Too many requests' }] }),
        ownershipPage([{ ari: PAYMENTS }]),
      ),
    );

    const read = await clientOver(transport).teamOwnership(AREAS, actor, live());

    expect(read.outcome).toBe('FOUND');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('never sends a registry document that is raw Cypher or has a bad operation name', async () => {
    const query = getPersistedQuery(TWG_QUERY_KEYS.teamOwnership) as unknown as {
      document: string;
      operationName: string;
    };
    const original = { ...query };
    const transport = vi.fn(async () => ownershipPage([{ ari: PAYMENTS }]));

    try {
      query.document = 'MATCH (t:Team)-[:OWNS]->(a) RETURN t';
      const cypher = await clientOver(transport).teamOwnership(AREAS, actor, live());

      expect(cypher.outcome).toBe('ERROR');
      expect(cypher.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' });
      expect(cypher.failures).toEqual([{ kind: 'REJECTED', retryable: false }]);

      query.document = original.document;
      query.operationName = 'id_abc';
      const badName = await clientOver(transport).teamOwnership(AREAS, actor, live());

      expect(badName.entry.state).toBe('POSSIBLY_OMITTED');
      expect(badName.failures).toEqual([{ kind: 'REJECTED', retryable: false }]);
      expect(transport).not.toHaveBeenCalled();
    } finally {
      query.document = original.document;
      query.operationName = original.operationName;
    }
  });

  it('marks a permission denial NO_PERMISSION without retrying', async () => {
    const transport = vi.fn(async () => body({ errors: [{ message: 'Forbidden' }] }, 403));

    const read = await clientOver(transport).dependents(WORK_ITEM_ARI, actor, live());

    expect(read.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'NO_PERMISSION' });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('keeps the first page when a later one cannot be read (partial)', async () => {
    const client = clientOver(
      replay(ownershipPage([{ ari: PAYMENTS }], true, 'cursor-1'), body(null, 503)),
    );

    const read = await client.teamOwnership(AREAS, actor, live());

    expect(read.outcome).toBe('PARTIAL');
    expect(read.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' });
    expect(read.rows).toEqual([{ ari: PAYMENTS }]);
    expect(read.pagesRead).toBe(1);
    expect(read.complete).toBe(false);
  });

  it('keeps paging while hasNextPage is true, even on a short page', async () => {
    const transport = vi.fn(
      replay(
        ownershipPage([{ ari: PAYMENTS }], true, 'cursor-1'),
        ownershipPage([{ ari: GATEWAY }], false, null),
      ),
    );

    const read = await clientOver(transport).teamOwnership(AREAS, actor, live());

    expect(read.outcome).toBe('FOUND');
    expect(read.rows).toEqual([{ ari: PAYMENTS }, { ari: GATEWAY }]);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1]?.[0]?.variables).toMatchObject({ after: 'cursor-1' });
  });

  it('stops at the page guard and reports the read incomplete', async () => {
    let cursor = 0;
    const transport = vi.fn(async () => {
      cursor += 1;

      return ownershipPage([{ ari: `${PAYMENTS}-${cursor}` }], true, `cursor-${cursor}`);
    });

    const read = await clientOver(transport, { maxPages: 2 }).teamOwnership(AREAS, actor, live());

    expect(read.outcome).toBe('PARTIAL');
    expect(read.entry.reason).toBe('TRANSIENT_ERROR');
    expect(read.pagesRead).toBe(2);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('stops when hasNextPage is true but no cursor advances the read', async () => {
    const transport = vi.fn(async () => ownershipPage([{ ari: PAYMENTS }], true, null));

    const read = await clientOver(transport).teamOwnership(AREAS, actor, live());

    expect(read.outcome).toBe('PARTIAL');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('retries a rate limit with backoff and keeps the eventual answer', async () => {
    const transport = vi.fn(replay(body(null, 429), ownershipPage([{ ari: GATEWAY }])));
    const sleeps: number[] = [];
    const client = createTwgClient(
      {
        transport,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        logger: silentLogger,
      },
      { callTimeoutMs: 50, baseBackoffMs: 10 },
    );

    const read = await client.teamOwnership(AREAS, actor, live());

    expect(read.outcome).toBe('FOUND');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([10]);
  });

  it('gives up on a rate limit that outlives the retries, as POSSIBLY_OMITTED', async () => {
    const transport = vi.fn(async () => body({ errors: [{ message: 'rate limit exceeded' }] }, 429));

    const read = await clientOver(transport, { maxAttemptsPerPage: 3 }).teamOwnership(
      AREAS,
      actor,
      live(),
    );

    expect(read.outcome).toBe('ERROR');
    expect(read.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('converts an attempt that overruns its slice of the deadline into POSSIBLY_OMITTED', async () => {
    const transport = vi.fn(async () => new Promise<TwgRawResponse>(() => undefined));

    const read = await clientOver(transport, { callTimeoutMs: 5, maxAttemptsPerPage: 2 }).dependents(
      WORK_ITEM_ARI,
      actor,
      live(),
    );

    expect(read.outcome).toBe('ERROR');
    expect(read.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' });
    expect(read.rows).toEqual([]);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('does not start a graph read on a spent deadline', async () => {
    const transport = vi.fn(async () => ownershipPage([{ ari: PAYMENTS }]));

    const read = await clientOver(transport).teamOwnership(AREAS, actor, spent());

    expect(read.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' });
    expect(transport).not.toHaveBeenCalled();
  });

  it('classifies a thrown transport error instead of propagating it', async () => {
    const transport = vi.fn(async () => {
      throw new Error('Forbidden: user cannot browse the project');
    });

    const read = await clientOver(transport).dependents(WORK_ITEM_ARI, actor, live());

    expect(read.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'NO_PERMISSION' });
  });

  it('reports a body with neither data nor errors as POSSIBLY_OMITTED', async () => {
    const read = await clientOver(replay(body({}))).teamOwnership(AREAS, actor, live());

    expect(read.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' });
  });

  it('answers an empty declared-area list without spending a graph call', async () => {
    const transport = vi.fn(async () => ownershipPage([]));

    const read = await clientOver(transport).teamOwnership([], actor, live());

    expect(read.entry).toEqual({ state: 'EMPTY', reason: null });
    expect(read.complete).toBe(true);
    expect(transport).not.toHaveBeenCalled();
  });

  it('cannot answer a dependency read with no work-item ARI, and says so', async () => {
    const transport = vi.fn(async () => dependentsPage([]));

    const read = await clientOver(transport).dependents('  ', actor, live());

    expect(read.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' });
    expect(transport).not.toHaveBeenCalled();
  });

  it('refuses an unknown query key without throwing', async () => {
    const transport = vi.fn(async () => ownershipPage([]));

    const read = await clientOver(transport).runPersisted(
      'twg.notRegistered.v1',
      {},
      actor,
      live(),
    );

    expect(read.outcome).toBe('ERROR');
    expect(read.entry.state).toBe('POSSIBLY_OMITTED');
    expect(transport).not.toHaveBeenCalled();
  });

  it('runs a registered query by key, typed by the caller', async () => {
    const client = clientOver(replay(ownershipPage([{ ari: GATEWAY, name: 'Gateway' }])));

    const read = await client.runPersisted<ImpactedTeam>(
      TWG_QUERY_KEYS.teamOwnership,
      { areas: [{ kind: 'COMPONENT', value: 'gateway' }] },
      actor,
      live(),
    );

    expect(read.rows).toEqual([{ ari: GATEWAY, name: 'Gateway' }]);
  });
});

/* -------------------------------------------------------------------------- */
/* Platform contract and logging                                              */
/* -------------------------------------------------------------------------- */

describe('platform contract (Req 22.1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    forge.asUser.mockReturnValue({ requestTeamworkGraph: forge.requestTeamworkGraph });
  });

  it('reads as the user, never as the app, and sends the operation name and query key', async () => {
    forge.requestTeamworkGraph.mockResolvedValue({
      status: 200,
      ok: true,
      json: async () => ownershipPage([{ ari: PAYMENTS }]).body,
    });

    const client = createTwgClient({ sleep: async () => undefined, logger: silentLogger });
    const read = await client.teamOwnership(AREAS, actor, live());

    expect(read.outcome).toBe('FOUND');
    expect(forge.asUser).toHaveBeenCalledWith();
    expect(forge.asApp).not.toHaveBeenCalled();

    const [document, variables, operationName, extensions] =
      forge.requestTeamworkGraph.mock.calls[0] ?? [];

    expect(operationName).toBe(TWG_OPERATIONS.teamOwnership);
    expect(document).toContain(`query ${TWG_OPERATIONS.teamOwnership}`);
    expect(variables).toMatchObject({ first: 25, after: null });
    expect(extensions).toEqual({ persistedQuery: { key: TWG_QUERY_KEYS.teamOwnership } });
  });

  it('survives a response body that is not JSON', async () => {
    forge.requestTeamworkGraph.mockResolvedValue({
      status: 502,
      ok: false,
      json: async () => {
        throw new Error('<html>Bad Gateway</html>');
      },
    });

    const client = createTwgClient(
      { sleep: async () => undefined, logger: silentLogger },
      { maxAttemptsPerPage: 1 },
    );

    const read = await client.dependents(WORK_ITEM_ARI, actor, live());

    expect(read.entry).toEqual({ state: 'POSSIBLY_OMITTED', reason: 'TRANSIENT_ERROR' });
  });
});

describe('logging (Req 22.4, 22.5)', () => {
  const SECRET = 'ATATT3xFfGF0abcdefghijklmnopqrstuvwxyz012345';

  beforeEach(() => {
    vi.clearAllMocks();
    forge.asUser.mockReturnValue({ requestTeamworkGraph: forge.requestTeamworkGraph });
  });

  it('logs the failure category and leaks neither upstream error text nor a credential', async () => {
    const { logger, entries } = recordingLogger();
    const transport = vi.fn(async () =>
      body({ errors: [{ message: `exploded while reading ${SECRET} for alice@example.com` }] }, 500),
    );

    const read = await clientOver(transport, { maxAttemptsPerPage: 1 }, logger).runPersisted(
      TWG_QUERY_KEYS.workItemDependents,
      { workItemAri: WORK_ITEM_ARI, apiToken: SECRET, note: 'password=hunter2' },
      actor,
      live(),
    );

    expect(read.entry.reason).toBe('TRANSIENT_ERROR');
    expect(entries).not.toHaveLength(0);

    const logged = JSON.stringify(entries);

    // Nothing from the upstream message, the credential, or the email survives.
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain('exploded');
    expect(logged).not.toContain('hunter2');
    expect(logged).not.toContain('alice@example.com');

    // What does survive is the category, the account id, and the counts.
    expect(logged).toContain('TRANSIENT');
    expect(logged).toContain(actor.accountId);
    expect(logged).toContain(TWG_QUERY_KEYS.workItemDependents);
  });

  it('does not warn about a clean read', async () => {
    const { logger, entries } = recordingLogger();

    await clientOver(replay(ownershipPage([{ ari: PAYMENTS }])), {}, logger).teamOwnership(
      AREAS,
      actor,
      live(),
    );

    expect(entries.map((entry) => entry.message)).toEqual(['twg.read']);
  });
});
