/**
 * The seed script's HTTP boundary (Req 21.1, 22.4).
 *
 * `fetch` is replaced by a stub in every test: no request leaves the machine and no real
 * credential exists. The security tests plant {@link TOKEN} where a careless implementation would
 * pick it up — in a response body that echoes the Authorization header — and assert its absence
 * from every failure field and every log line.
 */

import { describe, expect, it } from 'vitest';

import type { SeedCredentials } from './credentials';
import { SECRET_PLACEHOLDER, loadSeedCredentials } from './credentials';
import type { FetchLike } from './restClient';
import { classifyStatus, createRestClient, isFailure } from './restClient';

const TOKEN = 'ATATT3xFfGF0planted-rest-token-value-0123456789abcdef';
const EMAIL = 'demo.operator@example.com';
const SITE = 'https://idg-demo.atlassian.net';

const credentials = ((): SeedCredentials => {
  const loaded = loadSeedCredentials({
    ATLASSIAN_SITE_URL: SITE,
    ATLASSIAN_EMAIL: EMAIL,
    ATLASSIAN_API_TOKEN: TOKEN,
  });
  if (!loaded.ok) {
    throw new Error('test credentials failed to load');
  }
  return loaded.credentials;
})();

/** A `Response` good enough for this client: status, headers, and `text()`. */
const response = (
  status: number,
  body: string | object = '',
  headers: Record<string, string> = {},
): Response => {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    headers: { get: (name: string): string | null => headers[name.toLowerCase()] ?? null },
    text: async (): Promise<string> => text,
  } as unknown as Response;
};

interface Harness {
  readonly client: ReturnType<typeof createRestClient>;
  readonly calls: { url: string; init: RequestInit }[];
  readonly logs: { event: string; fields: Readonly<Record<string, unknown>> }[];
  readonly waits: number[];
}

const harness = (
  responder: (call: number, url: string, init: RequestInit) => Response | Promise<Response>,
): Harness => {
  const calls: { url: string; init: RequestInit }[] = [];
  const logs: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const waits: number[] = [];

  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return responder(calls.length, url, init);
  };

  const client = createRestClient({
    credentials,
    fetchImpl,
    sleep: async (ms) => {
      waits.push(ms);
    },
    log: (event, fields) => {
      logs.push({ event, fields });
    },
    maxAttempts: 3,
  });

  return { client, calls, logs, waits };
};

describe('classifyStatus', () => {
  it('maps the statuses the seeder branches on', () => {
    expect(classifyStatus(200, '')).toBeNull();
    expect(classifyStatus(201, '')).toBeNull();
    expect(classifyStatus(401, '')).toBe('UNAUTHORIZED');
    expect(classifyStatus(403, '')).toBe('FORBIDDEN');
    expect(classifyStatus(404, '')).toBe('NOT_FOUND');
    expect(classifyStatus(409, '')).toBe('CONFLICT');
    expect(classifyStatus(429, '')).toBe('RATE_LIMITED');
    expect(classifyStatus(503, '')).toBe('SERVER_ERROR');
  });

  it('reads a duplicate-name 400 as a conflict, which an idempotent create treats as success', () => {
    expect(classifyStatus(400, '{"errors":{"name":"A component with this name already exists"}}')).toBe(
      'CONFLICT',
    );
    expect(classifyStatus(400, '{"errors":{"projectKey":"That project key is already in use"}}')).toBe(
      'CONFLICT',
    );
    expect(classifyStatus(400, '{"errors":{"summary":"Field is required"}}')).toBe('REJECTED');
  });

  it('reads an absent product out of a 403', () => {
    expect(classifyStatus(403, 'Confluence is not installed on this site')).toBe('PRODUCT_ABSENT');
    expect(classifyStatus(403, 'You do not have permission')).toBe('FORBIDDEN');
  });
});

describe('createRestClient', () => {
  it('sends basic auth and returns parsed JSON', async () => {
    const { client, calls } = harness(() => response(200, { accountId: 'abc-123' }));

    const outcome = await client.send<{ accountId: string }>({
      product: 'JIRA',
      method: 'GET',
      path: '/rest/api/3/myself',
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.ok && outcome.data.accountId).toBe('abc-123');
    expect(calls[0]?.url).toBe(`${SITE}/rest/api/3/myself`);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Basic ${credentials.basicAuth.reveal()}`);
  });

  it('treats a tolerated status as data rather than a failure, and does not log it', async () => {
    const { client, logs } = harness(() => response(404, 'no project with that key'));

    const outcome = await client.send({
      product: 'JIRA',
      method: 'GET',
      path: '/rest/api/3/project/IDG',
      tolerate: [404],
    });

    expect(isFailure(outcome) && outcome.code).toBe('NOT_FOUND');
    expect(logs).toEqual([]);
  });

  it('never carries the credential into a failure, however the server echoes it', async () => {
    // The nastiest realistic shape: the server reflects the Authorization header verbatim, as
    // base64 with no keyword beside it, which no pattern rule would recognise on its own.
    const { client, logs } = harness(() =>
      response(401, {
        message: 'Unauthorized',
        receivedHeader: `Basic ${credentials.basicAuth.reveal()}`,
        alsoSeen: TOKEN,
        account: EMAIL,
      }),
    );

    const outcome = await client.send({
      product: 'JIRA',
      method: 'GET',
      path: '/rest/api/3/myself',
    });

    expect(isFailure(outcome)).toBe(true);
    if (!isFailure(outcome)) {
      return;
    }

    const everything = JSON.stringify({ outcome, logs });
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(credentials.basicAuth.reveal());
    expect(everything).not.toContain(EMAIL);
    expect(outcome.detail).toContain(SECRET_PLACEHOLDER);
    // A failure has no field that could hold a request header in the first place.
    expect(Object.keys(outcome).sort()).toEqual([
      'attempts',
      'code',
      'detail',
      'ok',
      'operation',
      'status',
    ]);
  });

  it('never logs the request init', async () => {
    const { client, logs } = harness(() => response(500, 'boom'));

    await client.send({ product: 'JIRA', method: 'POST', path: '/rest/api/3/issue', body: { a: 1 } });

    for (const line of logs) {
      expect(Object.keys(line.fields)).not.toContain('headers');
      expect(Object.keys(line.fields)).not.toContain('body');
      expect(JSON.stringify(line.fields)).not.toContain(TOKEN);
    }
  });

  it('retries a transient 5xx and succeeds, without leaking the header on the way', async () => {
    const { client, calls, logs, waits } = harness((call) =>
      call < 3
        ? response(503, `upstream said Basic ${credentials.basicAuth.reveal()}`)
        : response(200, { id: '10001' }),
    );

    const outcome = await client.send<{ id: string }>({
      product: 'JIRA',
      method: 'POST',
      path: '/rest/api/3/issue',
      body: { fields: {} },
    });

    expect(outcome.ok).toBe(true);
    expect(calls).toHaveLength(3);
    expect(waits).toHaveLength(2);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
    expect(JSON.stringify(logs)).not.toContain(credentials.basicAuth.reveal());
  });

  it('reports a transient failure after the last attempt, with the attempt count', async () => {
    const { client, calls } = harness(() => response(503, 'still down'));

    const outcome = await client.send({ product: 'JIRA', method: 'GET', path: '/rest/api/3/myself' });

    expect(calls).toHaveLength(3);
    expect(isFailure(outcome) && outcome.code).toBe('SERVER_ERROR');
    expect(isFailure(outcome) && outcome.attempts).toBe(3);
  });

  it('honours Retry-After within the backoff cap', async () => {
    const { client, waits } = harness((call) =>
      call === 1 ? response(429, 'slow down', { 'retry-after': '2' }) : response(200, { ok: true }),
    );

    await client.send({ product: 'JIRA', method: 'GET', path: '/rest/api/3/myself' });

    expect(waits[0]).toBe(2_000);
  });

  it('does not retry a 4xx', async () => {
    const { client, calls } = harness(() => response(403, 'nope'));

    await client.send({ product: 'JIRA', method: 'GET', path: '/rest/api/3/myself' });

    expect(calls).toHaveLength(1);
  });

  it('turns a transport failure into NETWORK_ERROR without repeating the error text verbatim', async () => {
    const { client } = harness(() => {
      throw new Error(`connect ECONNREFUSED while sending Basic ${credentials.basicAuth.reveal()}`);
    });

    const outcome = await client.send({ product: 'JIRA', method: 'GET', path: '/rest/api/3/myself' });

    expect(isFailure(outcome) && outcome.code).toBe('NETWORK_ERROR');
    expect(isFailure(outcome) && outcome.detail).not.toContain(credentials.basicAuth.reveal());
  });

  it('short-circuits Confluence once it is known to be absent', async () => {
    const { client, calls } = harness(() => response(403, 'Confluence is not installed'));

    const first = await client.send({
      product: 'CONFLUENCE',
      method: 'GET',
      path: '/wiki/rest/api/space/IDGDEMO',
    });
    const second = await client.send({
      product: 'CONFLUENCE',
      method: 'POST',
      path: '/wiki/rest/api/content',
      body: {},
    });

    expect(isFailure(first) && first.code).toBe('PRODUCT_ABSENT');
    expect(isFailure(second) && second.code).toBe('PRODUCT_ABSENT');
    expect(client.isConfluenceAbsent()).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('reports a 2xx that is not JSON as malformed rather than as success', async () => {
    const { client } = harness(() => response(200, '<html>login</html>'));

    const outcome = await client.send({ product: 'JIRA', method: 'GET', path: '/rest/api/3/myself' });

    expect(isFailure(outcome) && outcome.code).toBe('MALFORMED_RESPONSE');
  });

  it('accepts an empty 204 as success', async () => {
    const { client } = harness(() => response(204));

    const outcome = await client.send({
      product: 'JIRA',
      method: 'PUT',
      path: '/rest/api/3/project/IDG/properties/idg-seed.ledger',
      body: {},
    });

    expect(outcome.ok).toBe(true);
  });
});
