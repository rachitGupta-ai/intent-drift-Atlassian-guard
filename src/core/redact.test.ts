/**
 * Unit tests for secret redaction and log sanitization (Req 6.7, 22.4, 22.5).
 *
 * Every secret in here is fabricated: the shapes are real (an AWS key id really does start
 * `AKIA`), the values are not. The tests assert on two things only — that the secret itself is
 * gone, and that the surrounding context survives — because the placeholder text is an
 * implementation detail everywhere except the idempotence tests, which depend on it.
 */

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SECRET_PATTERNS,
  LOG_MAX_ARRAY_ITEMS,
  LOG_MAX_DEPTH,
  LOG_MAX_STRING_LENGTH,
  OMITTED_DIFF,
  OMITTED_EMAIL,
  OMITTED_SECRET,
  REDACTION_PREFIX,
  compileSecretPattern,
  compileSecretPatterns,
  redactEmails,
  redactSecrets,
  redactSecretsDeep,
  redactionPlaceholder,
  sanitizeForLog,
} from './redact';

describe('redactSecrets', () => {
  describe('API keys (Req 22.5)', () => {
    const cases: [string, string, string][] = [
      ['aws access key id', 'aws_id AKIAIOSFODNN7EXAMPLE used', 'AKIAIOSFODNN7EXAMPLE'],
      ['github token', 'push with ghp_abcdefghij0123456789 now', 'ghp_abcdefghij0123456789'],
      [
        'atlassian api token',
        'ATATT3xFfGF0abcdefghij0123456789KLMNOP in the config',
        'ATATT3xFfGF0abcdefghij0123456789KLMNOP',
      ],
      ['google api key', 'maps AIzaSyA0123456789abcdefghijklmnopqrstu end', 'AIzaSy'],
      ['slack token', 'hook xoxb-1234567890-abcdefghij here', 'xoxb-1234567890-abcdefghij'],
      ['stripe key', 'charge sk_live_abcdefghij0123 ok', 'sk_live_abcdefghij0123'],
      [
        'jwt',
        'Authorization header eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K',
        'eyJhbGciOiJIUzI1NiJ9',
      ],
    ];

    it.each(cases)('removes a %s', (_name, text, secret) => {
      const redacted = redactSecrets(text);

      expect(redacted).not.toContain(secret);
      expect(redacted).toContain(redactionPlaceholder('API_KEY'));
    });

    it('removes a bearer token, and the whole value of an Authorization header', () => {
      const header = redactSecrets('Authorization: Bearer abcdef0123456789xyz');

      // Two rules fire here: the bearer rule takes the token, then the keyword rule takes what
      // is left of the header value, including the `Bearer` scheme word. Only the field name
      // survives, which is the intended outcome for a header whose value is entirely secret.
      expect(header).not.toContain('abcdef0123456789xyz');
      expect(header).toContain('Authorization:');
      expect(header).not.toContain('Bearer');

      // Outside an assignment the scheme word is kept, so the line stays readable.
      const prose = redactSecrets('retried with Bearer abcdef0123456789xyz');

      expect(prose).not.toContain('abcdef0123456789xyz');
      expect(prose).toContain('Bearer');
    });

    it('removes an assigned api key under several naming styles', () => {
      const redacted = redactSecrets(
        'MY_API_KEY=sekrit-one githubToken: "sekrit-two" x-api-key=sekrit-three',
      );

      expect(redacted).not.toContain('sekrit-one');
      expect(redacted).not.toContain('sekrit-two');
      expect(redacted).not.toContain('sekrit-three');
      // The field names are context, not secrets, so they stay.
      expect(redacted).toContain('MY_API_KEY=');
      expect(redacted).toContain('x-api-key=');
    });
  });

  describe('private keys (Req 22.5)', () => {
    it('removes a whole PEM block', () => {
      const redacted = redactSecrets(
        ['before', '-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQ', 'line2', '-----END RSA PRIVATE KEY-----', 'after'].join(
          '\n',
        ),
      );

      expect(redacted).not.toContain('MIIEowIBAAKCAQ');
      expect(redacted).not.toContain('BEGIN RSA PRIVATE KEY');
      expect(redacted).toContain('before');
      expect(redacted).toContain('after');
    });

    it('removes an unterminated PEM block to the end of the text', () => {
      const redacted = redactSecrets('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk');

      expect(redacted).toBe(redactionPlaceholder('PRIVATE_KEY'));
    });
  });

  describe('passwords (Req 22.5)', () => {
    it('removes an assigned password and keeps the field name', () => {
      const redacted = redactSecrets('password=hunter2 passphrase: "correct horse" pwd:abc123');

      expect(redacted).not.toContain('hunter2');
      expect(redacted).not.toContain('correct horse');
      expect(redacted).not.toContain('abc123');
      expect(redacted).toContain('password=');
      expect(redacted).toContain(redactionPlaceholder('PASSWORD'));
    });

    it('removes exactly one field from a semicolon-separated connection string', () => {
      const redacted = redactSecrets('Server=db1;Database=orders;User Id=svc;Password=pw!1;Encrypt=true');

      expect(redacted).not.toContain('pw!1');
      expect(redacted).toContain('Server=db1');
      expect(redacted).toContain('Encrypt=true');
    });
  });

  describe('connection strings (Req 22.5)', () => {
    it('removes URI credentials and keeps scheme and host', () => {
      const redacted = redactSecrets('DATABASE_URL=postgres://svc:s3cr3t@db.internal:5432/orders');

      expect(redacted).not.toContain('s3cr3t');
      expect(redacted).toContain('postgres://');
      expect(redacted).toContain('db.internal:5432/orders');
    });

    it('leaves a credential-free URL alone', () => {
      const url = 'https://example.atlassian.net/browse/IDG-1';

      expect(redactSecrets(url)).toBe(url);
    });
  });

  describe('built-in pattern coverage (Req 22.5)', () => {
    /**
     * One sample per built-in pattern, keyed by pattern name. The first test below fails when a
     * pattern is added without a sample, so "every secret pattern" stays true as the list grows
     * rather than only at the moment it was written.
     */
    const SAMPLES: Record<string, { text: string; secret: string }> = {
      'pem-private-key': {
        text: '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIBtz\n-----END EC PRIVATE KEY-----',
        secret: 'MHcCAQEEIBtz',
      },
      'openssh-private-key': {
        text: '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----',
        secret: 'b3BlbnNzaC1rZXk',
      },
      'uri-credentials': {
        text: 'mongodb://svc:s3cr3t@db.internal/orders',
        secret: 's3cr3t',
      },
      'aws-access-key-id': {
        text: 'session id ASIAIOSFODNN7EXAMPLE rotated',
        secret: 'ASIAIOSFODNN7EXAMPLE',
      },
      'github-token': {
        text: 'actions ran as ghu_abcdefghij0123456789',
        secret: 'ghu_abcdefghij0123456789',
      },
      'atlassian-api-token': {
        text: 'curl -u me:ATATT3xFfGF0abcdefghij0123456789KLMNOP',
        secret: 'ATATT3xFfGF0',
      },
      'google-api-key': {
        text: 'geocode with AIzaSyA0123456789abcdefghijklmnopqrstu',
        secret: 'AIzaSyA0123456789abcdefghijklmnopqrstu',
      },
      'slack-token': {
        text: 'posted using xoxp-1234567890-abcdefghij',
        secret: 'xoxp-1234567890-abcdefghij',
      },
      'stripe-key': {
        text: 'refund via rk_test_abcdefghij0123 ok',
        secret: 'rk_test_abcdefghij0123',
      },
      jwt: {
        text: 'cached eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K for 1h',
        secret: 'dBjftJeZ4CVPmB92K',
      },
      'bearer-header': {
        text: 'retried with Bearer abcdef0123456789xyz',
        secret: 'abcdef0123456789xyz',
      },
      'api-key-assignment': {
        text: 'client_secret=sekrit-value',
        secret: 'sekrit-value',
      },
      'password-assignment': {
        text: 'passwd=hunter2',
        secret: 'hunter2',
      },
    };

    it('has a sample for every built-in pattern', () => {
      expect(Object.keys(SAMPLES).sort()).toEqual(
        DEFAULT_SECRET_PATTERNS.map((pattern) => pattern.name).sort(),
      );
    });

    it.each(Object.entries(SAMPLES))('removes the value matched by %s', (_name, sample) => {
      const redacted = redactSecrets(sample.text);

      expect(redacted).not.toContain(sample.secret);
      expect(redacted).toContain(REDACTION_PREFIX);
    });
  });

  describe('configured patterns (Req 22.5)', () => {
    it('defaults a configured pattern to the CUSTOM class', () => {
      const pattern = compileSecretPattern('internal-ticket', 'INT-[0-9]{4}');

      expect(pattern?.category).toBe('CUSTOM');
      expect(redactSecrets('ref INT-4821', [pattern!])).toBe(
        `ref ${redactionPlaceholder('CUSTOM')}`,
      );
    });

    it('honours an explicit class for a configured pattern', () => {
      const pattern = compileSecretPattern('legacy-password', 'hunter[0-9]+', 'PASSWORD');

      expect(redactSecrets('legacy hunter2 value', [pattern!])).toBe(
        `legacy ${redactionPlaceholder('PASSWORD')} value`,
      );
    });

    it('stays idempotent once configured patterns are applied', () => {
      const { patterns } = compileSecretPatterns([
        { name: 'internal-ticket', source: 'INT-[0-9]{4}' },
        { name: 'host-name', source: 'host-[a-z0-9]+' },
      ]);

      const once = redactSecrets('deploy INT-4821 to host-abc12 with password=hunter2', patterns);

      expect(redactSecrets(once, patterns)).toBe(once);
    });
  });

  describe('contract', () => {
    it('leaves ordinary acceptance-criteria text unchanged', () => {
      const text = 'Given a failed payment, when the user retries, then the order is updated.';

      expect(redactSecrets(text)).toBe(text);
    });

    it('is idempotent: redacting redacted text changes nothing', () => {
      const text = [
        'password=hunter2',
        'api_key=abcdef',
        'postgres://svc:s3cr3t@db/orders',
        'Bearer abcdef0123456789xyz',
        'AKIAIOSFODNN7EXAMPLE',
      ].join(' ');

      const once = redactSecrets(text);

      expect(redactSecrets(once)).toBe(once);
    });

    it('applies configured patterns on top of the built-ins', () => {
      const custom = compileSecretPattern('internal-ticket', 'INT-[0-9]{4}');

      expect(custom).not.toBeNull();

      const redacted = redactSecrets('ref INT-4821 password=hunter2', [custom!]);

      expect(redacted).not.toContain('INT-4821');
      expect(redacted).not.toContain('hunter2');
    });

    it('cannot be disabled by passing an empty pattern list', () => {
      expect(redactSecrets('password=hunter2', [])).not.toContain('hunter2');
    });

    it('returns an empty string for a missing value rather than throwing', () => {
      expect(redactSecrets(undefined as unknown as string)).toBe('');
      expect(redactSecrets('')).toBe('');
    });

    it('declares a pattern for each class Req 22.5 names', () => {
      const categories = new Set(DEFAULT_SECRET_PATTERNS.map((pattern) => pattern.category));

      expect(categories).toEqual(
        new Set(['API_KEY', 'PRIVATE_KEY', 'PASSWORD', 'CONNECTION_STRING']),
      );
    });
  });

  describe('redactSecretsDeep', () => {
    it('redacts strings while preserving structure', () => {
      const input = {
        criteria: [{ id: 'AC-1', text: 'uses token=abcdef to call the API' }],
        changedPaths: ['src/app.ts'],
        diffSummary: 'added password=hunter2 to config',
      };

      const redacted = redactSecretsDeep(input);

      expect(redacted.criteria[0]?.id).toBe('AC-1');
      expect(redacted.criteria[0]?.text).not.toContain('abcdef');
      expect(redacted.changedPaths).toEqual(['src/app.ts']);
      expect(redacted.diffSummary).not.toContain('hunter2');
    });
  });
});

describe('compileSecretPattern', () => {
  it('rejects an invalid regular expression', () => {
    expect(compileSecretPattern('broken', '([')).toBeNull();
  });

  it('rejects an empty source', () => {
    expect(compileSecretPattern('empty', '   ')).toBeNull();
  });

  it('rejects a pattern that would re-redact a placeholder', () => {
    expect(compileSecretPattern('greedy', '\\[REDACTED.*')).toBeNull();
  });

  it('reports which configured sources failed to compile', () => {
    const { patterns, invalid } = compileSecretPatterns([
      { name: 'ok', source: 'INT-[0-9]+' },
      { name: 'bad', source: '(' },
    ]);

    expect(patterns.map((pattern) => pattern.name)).toEqual(['ok']);
    expect(invalid).toEqual(['bad']);
  });
});

describe('redactEmails', () => {
  it('removes an address and keeps the surrounding text', () => {
    const redacted = redactEmails('Co-authored-by: Dev <dev.one+kiro@example.co.uk>');

    expect(redacted).not.toContain('dev.one+kiro@example.co.uk');
    expect(redacted).toContain('Co-authored-by:');
    expect(redacted).toContain(redactionPlaceholder('EMAIL'));
  });

  it('leaves text with no address unchanged', () => {
    expect(redactEmails('no address here')).toBe('no address here');
  });
});

describe('sanitizeForLog (Req 22.4)', () => {
  it('keeps account ids and other identifying fields', () => {
    const sanitized = sanitizeForLog({
      accountId: '557058:abc-123',
      authorAccountId: '557058:def-456',
      editedBy: '557058:ghi-789',
      agentOperator: 'UNRESOLVED',
      workItemKey: 'IDG-42',
      contentHash: 'a'.repeat(64),
      authorshipType: 'MIXED',
      configVersion: 7,
    }) as Record<string, unknown>;

    expect(sanitized).toEqual({
      accountId: '557058:abc-123',
      authorAccountId: '557058:def-456',
      editedBy: '557058:ghi-789',
      agentOperator: 'UNRESOLVED',
      workItemKey: 'IDG-42',
      contentHash: 'a'.repeat(64),
      authorshipType: 'MIXED',
      configVersion: 7,
    });
  });

  it('drops credential-named fields by word, not by substring', () => {
    const sanitized = sanitizeForLog({
      accessToken: 'abcdef',
      githubToken: 'ghp_abcdefghij0123456789',
      clientSecret: 'shh',
      apiKey: 'k-1',
      authorization: 'Bearer abcdef0123456789',
      cookie: 'session=1',
    }) as Record<string, unknown>;

    for (const value of Object.values(sanitized)) {
      expect(value).toBe(OMITTED_SECRET);
    }
  });

  it('drops diff content but keeps the diff summary', () => {
    const sanitized = sanitizeForLog({
      diff: '--- a/src/app.ts\n+++ b/src/app.ts\n+const x = 1;',
      patch: 'raw patch',
      fileContents: 'whole file',
      diffSummary: '3 files changed',
      changedPaths: ['src/app.ts'],
    }) as Record<string, unknown>;

    expect(sanitized.diff).toBe(OMITTED_DIFF);
    expect(sanitized.patch).toBe(OMITTED_DIFF);
    expect(sanitized.fileContents).toBe(OMITTED_DIFF);
    expect(sanitized.diffSummary).toBe('3 files changed');
    expect(sanitized.changedPaths).toEqual(['src/app.ts']);
  });

  it('drops email-named fields', () => {
    const sanitized = sanitizeForLog({
      authorEmail: 'dev@example.com',
      email: 'ops@example.com',
      accountId: '557058:abc-123',
    }) as Record<string, unknown>;

    expect(sanitized.authorEmail).toBe(OMITTED_EMAIL);
    expect(sanitized.email).toBe(OMITTED_EMAIL);
    expect(sanitized.accountId).toBe('557058:abc-123');
  });

  it('drops mail-named fields in every naming style, whatever the value holds', () => {
    const sanitized = sanitizeForLog({
      userMail: 'dev@example.com',
      'author-emails': ['one@example.com', 'two@example.com'],
      mailto: 'ops@example.com',
      notify: { email: 'lead@example.com' },
      reporterAccountId: '557058:abc-123',
    }) as Record<string, unknown>;

    expect(sanitized.userMail).toBe(OMITTED_EMAIL);
    expect(sanitized['author-emails']).toBe(OMITTED_EMAIL);
    expect(sanitized.mailto).toBe(OMITTED_EMAIL);
    expect(sanitized.notify).toEqual({ email: OMITTED_EMAIL });
    // Req 22.4: users stay identifiable by account id.
    expect(sanitized.reporterAccountId).toBe('557058:abc-123');
  });

  it('removes an address buried in nested free text and keeps the ARI beside it', () => {
    const sanitized = sanitizeForLog({
      sources: [{ title: 'owned by dev.one@example.com', ref: 'ari:cloud:jira::issue/1' }],
    }) as { sources: { title: string; ref: string }[] };

    expect(sanitized.sources[0]?.title).not.toContain('dev.one@example.com');
    expect(sanitized.sources[0]?.title).toContain(redactionPlaceholder('EMAIL'));
    expect(sanitized.sources[0]?.ref).toBe('ari:cloud:jira::issue/1');
  });

  it('applies configured patterns on the log path as well', () => {
    const pattern = compileSecretPattern('internal-ticket', 'INT-[0-9]{4}');
    const sanitized = sanitizeForLog({ note: 'raised INT-4821' }, [pattern!]) as {
      note: string;
    };

    expect(sanitized.note).not.toContain('INT-4821');
  });

  it('removes an address or a secret that hides inside an innocuous field', () => {
    const sanitized = sanitizeForLog({
      message: 'contact dev@example.com with password=hunter2',
      commitMessages: ['fix login, api_key=abcdef'],
    }) as { message: string; commitMessages: string[] };

    expect(sanitized.message).not.toContain('dev@example.com');
    expect(sanitized.message).not.toContain('hunter2');
    expect(sanitized.commitMessages[0]).not.toContain('abcdef');
  });

  it('sanitizes nested structures and a top-level string', () => {
    const sanitized = sanitizeForLog({
      verdict: { action: 'ASK', detail: { note: 'token=abcdef' } },
    }) as { verdict: { action: string; detail: { note: string } } };

    expect(sanitized.verdict.action).toBe('ASK');
    expect(sanitized.verdict.detail.note).not.toContain('abcdef');
    expect(sanitizeForLog('password=hunter2')).not.toContain('hunter2');
  });

  it('bounds depth, array length, and string length', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < LOG_MAX_DEPTH + 2; i += 1) {
      deep = { nested: deep };
    }

    expect(JSON.stringify(sanitizeForLog(deep))).toContain('[TRUNCATED:DEPTH]');

    const long = sanitizeForLog({
      items: Array.from({ length: LOG_MAX_ARRAY_ITEMS + 5 }, (_unused, i) => `item-${i}`),
      text: 'x'.repeat(LOG_MAX_STRING_LENGTH + 10),
    }) as { items: unknown[]; text: string };

    expect(long.items).toHaveLength(LOG_MAX_ARRAY_ITEMS + 1);
    expect(long.items.at(-1)).toBe('[TRUNCATED:+5 items]');
    expect(long.text).toContain('[TRUNCATED:+10 chars]');
  });

  it('survives a cycle', () => {
    const node: Record<string, unknown> = { id: 'n1' };
    node.self = node;

    expect(sanitizeForLog(node)).toEqual({ id: 'n1', self: '[CIRCULAR]' });
  });

  it('reduces an Error to its name and a redacted message, without the stack', () => {
    const sanitized = sanitizeForLog({
      cause: new Error('connect failed for postgres://svc:s3cr3t@db/orders'),
    }) as { cause: Record<string, unknown> };

    expect(sanitized.cause.name).toBe('Error');
    expect(sanitized.cause.message).not.toContain('s3cr3t');
    expect(sanitized.cause).not.toHaveProperty('stack');
  });

  it('is stable: sanitizing twice gives the same output', () => {
    const event = {
      accountId: '557058:abc-123',
      token: 'abcdef',
      diff: 'raw',
      message: 'mail dev@example.com',
    };

    expect(sanitizeForLog(sanitizeForLog(event))).toEqual(sanitizeForLog(event));
  });
});
