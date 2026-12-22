/**
 * The command line and the access token for the MCP pre-flight check
 * (spec task 35.2, Req 22.4).
 *
 * Two things are asserted here, and the second is the one that matters: a credential-shaped flag is
 * **refused**, not ignored, and neither the flag's value nor the token in the environment can reach
 * output. Ignoring would leave an operator believing their token was used; printing it would put a
 * live credential in a terminal scrollback and, from there, into a pasted verification record.
 */

import { describe, expect, it } from 'vitest';

import { SECRET_PLACEHOLDER } from '../seed/credentials';
import {
  MCP_TOKEN_ENV_VAR,
  createTokenScrubber,
  loadMcpToken,
  mcpPreflightUsage,
  parseMcpPreflightArgs,
} from './mcpPreflightArgs';

const TOKEN = 'ATATT3xFfGF0planted-mcp-access-token-0123456789abcdef';

describe('parseMcpPreflightArgs', () => {
  it('defaults to replaying every fixture against the manifest endpoint', () => {
    const parsed = parseMcpPreflightArgs([]);

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.args).toEqual({ toolListOnly: false, help: false });
  });

  it('reads the value flags in both the spaced and the = form', () => {
    const spaced = parseMcpPreflightArgs([
      '--app-id',
      '7f3a1c04-91de-4b2a-8c65-0d1e2f3a4b5c',
      '--fixtures',
      'tmp/fixtures',
    ]);
    expect(spaced.ok).toBe(true);
    if (spaced.ok) {
      expect(spaced.args.appId).toBe('7f3a1c04-91de-4b2a-8c65-0d1e2f3a4b5c');
      expect(spaced.args.fixtures).toBe('tmp/fixtures');
    }

    const joined = parseMcpPreflightArgs(['--endpoint=https://mcp.atlassian.com/forge/abc']);
    expect(joined.ok).toBe(true);
    if (joined.ok) {
      expect(joined.args.endpoint).toBe('https://mcp.atlassian.com/forge/abc');
    }
  });

  it('reads --tool-list-only and --help', () => {
    const parsed = parseMcpPreflightArgs(['--tool-list-only']);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.args.toolListOnly).toBe(true);

    for (const flag of ['--help', '-h']) {
      const help = parseMcpPreflightArgs([flag]);
      expect(help.ok, flag).toBe(true);
      if (help.ok) expect(help.args.help, flag).toBe(true);
    }
  });

  it('refuses every credential-shaped flag and never repeats its value', () => {
    for (const flag of ['--token', '--api-key', '--password', '--secret', '--auth', '--pat']) {
      const parsed = parseMcpPreflightArgs([flag, TOKEN]);

      expect(parsed.ok, flag).toBe(false);
      if (parsed.ok) continue;

      const message = parsed.errors.join(' ');
      expect(message, flag).toContain('is refused');
      expect(message, flag).toContain(MCP_TOKEN_ENV_VAR);
      expect(message, flag).not.toContain(TOKEN);
    }
  });

  it('steps over the value next to a refused flag instead of reading it as an argument', () => {
    // Were the value read, it would also be reported as an unexpected argument — two errors for one
    // mistake, the second one quoting a credential-shaped string back at the operator.
    const parsed = parseMcpPreflightArgs(['--token', TOKEN, '--tool-list-only']);

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors.join(' ')).not.toContain(TOKEN);
  });

  it('does not echo a bare argument that might be a token', () => {
    const parsed = parseMcpPreflightArgs([TOKEN]);

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.join(' ')).toContain('Unexpected argument');
    expect(parsed.errors.join(' ')).not.toContain(TOKEN);
  });

  it('refuses an unknown flag rather than ignoring it', () => {
    const parsed = parseMcpPreflightArgs(['--toollistonly']);

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.join(' ')).toContain("Unknown option '--toollistonly'");
  });

  it('refuses a value flag with nothing after it', () => {
    const parsed = parseMcpPreflightArgs(['--app-id']);

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.join(' ')).toContain('needs a value');
  });
});

describe('loadMcpToken', () => {
  it('names the variable when it is absent, and does not reach for an API token instead', () => {
    const result = loadMcpToken({ ATLASSIAN_API_TOKEN: TOKEN });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    const message = result.errors.join(' ');
    expect(message).toContain(MCP_TOKEN_ENV_VAR);
    expect(message).toContain('never from a command-line flag');
    // The REST API token is a different credential the MCP endpoint does not accept; silently
    // using it would produce a 401 the operator would read as an app fault.
    expect(message).not.toContain(TOKEN);
  });

  it('treats a blank value as absent', () => {
    expect(loadMcpToken({ [MCP_TOKEN_ENV_VAR]: '   ' }).ok).toBe(false);
  });

  it('wraps the token so no incidental conversion can print it', () => {
    const result = loadMcpToken({ [MCP_TOKEN_ENV_VAR]: ` ${TOKEN} ` });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const token = result.token;
    expect(token.reveal()).toBe(TOKEN);
    expect(String(token)).toBe(SECRET_PLACEHOLDER);
    expect(`${token}`).toBe(SECRET_PLACEHOLDER);
    expect(JSON.stringify({ token })).toBe(JSON.stringify({ token: SECRET_PLACEHOLDER }));
    expect(JSON.stringify(token)).not.toContain('ATATT');
  });
});

describe('createTokenScrubber', () => {
  it('removes the literal token bytes from anything on its way to output', () => {
    const result = loadMcpToken({ [MCP_TOKEN_ENV_VAR]: TOKEN });
    if (!result.ok) throw new Error('token not loaded');

    const scrub = createTokenScrubber(result.token);
    const echoed = scrub(`the server replied: {"authorization":"Bearer ${TOKEN}"}`);

    expect(echoed).not.toContain(TOKEN);
    expect(echoed).toContain(SECRET_PLACEHOLDER);
  });

  it('still applies the shape-based rules, so a secret it has never seen is removed too', () => {
    const result = loadMcpToken({ [MCP_TOKEN_ENV_VAR]: TOKEN });
    if (!result.ok) throw new Error('token not loaded');

    const scrub = createTokenScrubber(result.token);
    const other = scrub('operator demo.person@example.com ran the check');

    expect(other).not.toContain('demo.person@example.com');
  });
});

describe('mcpPreflightUsage', () => {
  it('names the environment variable and no credential flag', () => {
    const usage = mcpPreflightUsage();

    expect(usage).toContain(MCP_TOKEN_ENV_VAR);
    expect(usage).toContain('--tool-list-only');
    expect(usage).toContain('--app-id');
    expect(usage).not.toMatch(/--token|--api-key|--password/);
  });

  it('states the two site prerequisites an operator gets wrong first', () => {
    const usage = mcpPreflightUsage();

    expect(usage).toContain('npm run seed');
    // The usage block is hard-wrapped, so the phrase is asserted against a single-space form.
    expect(usage.replace(/\s+/g, ' ')).toMatch(/Jira-only install first/);
  });
});
