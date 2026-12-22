/**
 * Credential handling for the seed script (Req 21.1, 22.4).
 *
 * The planted value {@link TOKEN} is asserted absent from every string these tests can reach. A
 * failure here is not a style problem: it is a credential on a terminal or in a CI log.
 */

import { describe, expect, it } from 'vitest';

import {
  EMAIL_ENV_VAR,
  SECRET_PLACEHOLDER,
  SITE_ENV_VAR,
  TOKEN_ENV_VAR,
  createCredentialScrubber,
  loadSeedCredentials,
  normalizeSiteUrl,
  parseSeedArgs,
  secret,
  usage,
} from './credentials';

/** A token-shaped value, planted so its absence can be asserted. */
const TOKEN = 'ATATT3xFfGF0planted-seed-token-value-0123456789abcdef';
const EMAIL = 'demo.operator@example.com';
const SITE = 'https://idg-demo.atlassian.net';

const env = (overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  [SITE_ENV_VAR]: SITE,
  [EMAIL_ENV_VAR]: EMAIL,
  [TOKEN_ENV_VAR]: TOKEN,
  ...overrides,
});

describe('secret', () => {
  it('yields a placeholder for every implicit conversion', () => {
    const held = secret(TOKEN);

    expect(`header ${held}`).not.toContain(TOKEN);
    expect(String(held)).toBe(SECRET_PLACEHOLDER);
    expect(JSON.stringify({ token: held })).not.toContain(TOKEN);
    expect(JSON.stringify({ token: held })).toContain(SECRET_PLACEHOLDER);
  });

  it('keeps the value out of its own enumerable properties', () => {
    const held = secret(TOKEN);

    expect(JSON.stringify(Object.values(held))).not.toContain(TOKEN);
    expect(JSON.stringify({ ...held })).not.toContain(TOKEN);
    expect(held.reveal()).toBe(TOKEN);
  });

  it('reports an empty value', () => {
    expect(secret('').isEmpty()).toBe(true);
    expect(secret(TOKEN).isEmpty()).toBe(false);
  });
});

describe('normalizeSiteUrl', () => {
  it('accepts a bare host and an https URL, dropping a trailing slash', () => {
    expect(normalizeSiteUrl('idg-demo.atlassian.net')).toBe(SITE);
    expect(normalizeSiteUrl(`${SITE}/`)).toBe(SITE);
    expect(normalizeSiteUrl(`  ${SITE}  `)).toBe(SITE);
  });

  it('refuses http, an embedded credential, and a non-host', () => {
    expect(normalizeSiteUrl('http://idg-demo.atlassian.net')).toBeNull();
    expect(normalizeSiteUrl('https://user:pw@idg-demo.atlassian.net')).toBeNull();
    expect(normalizeSiteUrl('localhost')).toBeNull();
    expect(normalizeSiteUrl('')).toBeNull();
  });
});

describe('loadSeedCredentials', () => {
  it('builds basic auth from the environment', () => {
    const result = loadSeedCredentials(env());

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.credentials.siteBaseUrl).toBe(SITE);
    expect(result.credentials.basicAuth.reveal()).toBe(
      Buffer.from(`${EMAIL}:${TOKEN}`, 'utf8').toString('base64'),
    );
  });

  it('fails naming the missing variable, without sending anything (Req 21.1)', () => {
    const result = loadSeedCredentials(env({ [TOKEN_ENV_VAR]: undefined }));

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.errors.join('\n')).toContain(TOKEN_ENV_VAR);
    // There is no client, no fetch, and no network in this module at all: the failure is
    // structurally before the first request rather than a check someone has to remember.
  });

  it('reports every missing variable at once', () => {
    const result = loadSeedCredentials(
      env({ [TOKEN_ENV_VAR]: '  ', [EMAIL_ENV_VAR]: undefined, [SITE_ENV_VAR]: undefined }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    const joined = result.errors.join('\n');
    expect(joined).toContain(TOKEN_ENV_VAR);
    expect(joined).toContain(EMAIL_ENV_VAR);
    expect(joined).toContain(SITE_ENV_VAR);
  });

  it('never puts the token in an error message', () => {
    const result = loadSeedCredentials(env({ [EMAIL_ENV_VAR]: 'not-an-email' }));

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.errors.join('\n')).not.toContain(TOKEN);
  });

  it('prefers the --site argument over the environment', () => {
    const result = loadSeedCredentials(env(), 'other-site.atlassian.net');

    expect(result.ok && result.credentials.siteBaseUrl).toBe('https://other-site.atlassian.net');
  });
});

describe('createCredentialScrubber', () => {
  const loaded = loadSeedCredentials(env());
  const credentials = loaded.ok ? loaded.credentials : null;
  const scrub = credentials === null ? (text: string): string => text : createCredentialScrubber(credentials);

  it('removes a token echoed back in a response body', () => {
    const echoed = `{"message":"Unauthorized","seen":"Basic ${credentials?.basicAuth.reveal() ?? ''}"}`;

    const cleaned = scrub(echoed);

    expect(cleaned).not.toContain(TOKEN);
    expect(cleaned).not.toContain(credentials?.basicAuth.reveal());
    expect(cleaned).toContain(SECRET_PLACEHOLDER);
  });

  it('removes the bare token and the account email', () => {
    const cleaned = scrub(`token=${TOKEN} for ${EMAIL}`);

    expect(cleaned).not.toContain(TOKEN);
    expect(cleaned).not.toContain(EMAIL);
  });

  it('leaves ordinary text alone', () => {
    expect(scrub('created IDG-12 in project IDG')).toBe('created IDG-12 in project IDG');
  });
});

describe('parseSeedArgs', () => {
  it('reads the supported flags in both spellings', () => {
    const result = parseSeedArgs([
      '--site',
      'demo.atlassian.net',
      '--project-key=abc',
      '--dry-run',
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.args.site).toBe('demo.atlassian.net');
    expect(result.args.projectKey).toBe('ABC');
    expect(result.args.dryRun).toBe(true);
    expect(result.args.fixturesOnly).toBe(false);
  });

  it('refuses a credential-shaped flag rather than ignoring it (Req 21.1)', () => {
    const result = parseSeedArgs(['--token', TOKEN, '--site', 'demo.atlassian.net']);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    const joined = result.errors.join('\n');
    expect(joined).toContain('--token');
    expect(joined).toContain(TOKEN_ENV_VAR);
    // The value next to the flag is stepped over, never read, and never repeated back.
    expect(joined).not.toContain(TOKEN);
  });

  it.each(['--api-token', '--password', '--secret=x', '--basic-auth', '--apikey'])(
    'refuses %s',
    (flag) => {
      const result = parseSeedArgs([flag, 'value']);

      expect(result.ok).toBe(false);
    },
  );

  it('refuses an unknown flag instead of silently continuing', () => {
    const result = parseSeedArgs(['--dryrun']);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.errors.join('\n')).toContain('--dryrun');
  });

  it('refuses a value flag with no value', () => {
    expect(parseSeedArgs(['--site']).ok).toBe(false);
    expect(parseSeedArgs(['--site', '--dry-run']).ok).toBe(false);
  });

  it('documents the environment variables and no credential flag', () => {
    const text = usage();

    expect(text).toContain(TOKEN_ENV_VAR);
    expect(text).toContain(EMAIL_ENV_VAR);
    expect(text).not.toContain('--token');
  });
});
