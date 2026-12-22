/**
 * The MCP client port and the fixture replay (spec task 35.2, Req 17.1, 17.6).
 *
 * The client is stated, not connected: {@link McpToolClient} is two methods, so a correct server, a
 * server exposing a fifth tool, a server that drops one call, and a server whose `tools/list` fails
 * are all data here. Nothing in this file opens a socket.
 *
 * {@link readToolResult} gets the most attention, because it is the part whose input nobody can
 * predict. The MCP content model lets a server answer with structured content, with a text block
 * holding JSON, or with prose, and which of those the Forge platform produces for an `action`
 * return value is one of the things task 35.2 exists to find out. So each of those cases is a test,
 * and the unparseable one keeps its text rather than being thrown away — the report quotes it.
 */

import { describe, expect, it } from 'vitest';

import { buildPreflightFixtures } from '../seed/fixtures';
import { buildSeedPlan } from '../seed/plan';
import { fixtureArguments } from './mcpPreflightChecks';
import type { LoadedFixture, McpToolClient, McpToolOutcome } from './mcpToolCalls';
import { MAX_RAW_TEXT, readToolResult, replayPreflightFixtures } from './mcpToolCalls';

const plan = buildSeedPlan();
const keys = Object.fromEntries(
  plan.scenarios.map((scenario, index) => [scenario.workItemMarker, `IDG-${index + 2}`]),
);
const loaded: readonly LoadedFixture[] = buildPreflightFixtures(plan, keys).planned.map((item) => ({
  fileName: item.fileName,
  fixture: item.fixture,
}));

const TOOL = 'score_change_drift';
const TOOL_NAMES = [TOOL, 'get_intent_contract', 'request_approval', 'explain_verdict'];

const envelope = (workItemKey: string): Record<string, unknown> => ({
  mcpModule: 'idg-mcp',
  envelopeVersion: 1,
  outcome: 'OK',
  ok: true,
  result: { decision: 'ASK', verdict: { id: workItemKey } },
});

interface Recorded {
  readonly name: string;
  readonly args: Readonly<Record<string, string>>;
}

const fakeClient = (
  behaviour: {
    readonly list?: () => Promise<readonly string[]>;
    readonly call?: (name: string, args: Readonly<Record<string, string>>) => Promise<McpToolOutcome>;
  } = {},
): { readonly client: McpToolClient; readonly calls: Recorded[] } => {
  const calls: Recorded[] = [];

  return {
    calls,
    client: {
      listToolNames: behaviour.list ?? (async (): Promise<readonly string[]> => TOOL_NAMES),
      callTool: async (name, args) => {
        calls.push({ name, args });

        return behaviour.call === undefined
          ? { payload: envelope(args['workItemKey'] ?? ''), text: null, isError: false }
          : behaviour.call(name, args);
      },
    },
  };
};

/* -------------------------------------------------------------------------- */
/* Reading a tool result                                                      */
/* -------------------------------------------------------------------------- */

describe('readToolResult', () => {
  it('prefers structuredContent, which is the already-parsed answer', () => {
    const outcome = readToolResult({
      content: [{ type: 'text', text: '{"ok":false}' }],
      structuredContent: { ok: true, data: { verdict: { id: 'v1' } } },
    });

    expect(outcome.payload).toEqual({ ok: true, data: { verdict: { id: 'v1' } } });
    expect(outcome.isError).toBe(false);
  });

  it('parses JSON out of the text blocks when there is no structured content', () => {
    const outcome = readToolResult({
      content: [{ type: 'text', text: '{"ok":true,' }, { type: 'text', text: '"data":{}}' }],
    });

    expect(outcome.payload).toEqual({ ok: true, data: {} });
  });

  it('keeps prose as text and reports no payload, rather than throwing', () => {
    // A server that answered in prose has told us something about the platform, and the report
    // quotes it. Throwing here would lose the only evidence of what arrived.
    const outcome = readToolResult({
      content: [{ type: 'text', text: 'Your change looks fine to me.' }],
    });

    expect(outcome.payload).toBeNull();
    expect(outcome.text).toBe('Your change looks fine to me.');
  });

  it('bounds how much of an unreadable answer it keeps', () => {
    const outcome = readToolResult({
      content: [{ type: 'text', text: 'x'.repeat(MAX_RAW_TEXT * 3) }],
    });

    expect(outcome.payload).toBeNull();
    expect((outcome.text ?? '').length).toBeLessThanOrEqual(MAX_RAW_TEXT + 1);
  });

  it('carries the isError flag through without reading it as an envelope', () => {
    const outcome = readToolResult({
      isError: true,
      content: [{ type: 'text', text: '{"ok":false,"code":"ENGINE_ERROR","message":"fault"}' }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.payload).toEqual({ ok: false, code: 'ENGINE_ERROR', message: 'fault' });
  });

  it('reports an empty or non-object result as nothing read', () => {
    expect(readToolResult({ content: [] })).toEqual({ payload: null, text: null, isError: false });
    expect(readToolResult({}).payload).toBeNull();
    expect(readToolResult(null).payload).toBeNull();
    expect(readToolResult([]).payload).toBeNull();
  });

  it('ignores non-text content blocks instead of stringifying them', () => {
    const outcome = readToolResult({
      content: [{ type: 'image', data: 'AAAA' }, { type: 'text', text: '{"ok":true,"data":{}}' }],
    });

    expect(outcome.payload).toEqual({ ok: true, data: {} });
    expect(outcome.text).not.toContain('AAAA');
  });
});

/* -------------------------------------------------------------------------- */
/* Replaying the fixtures                                                     */
/* -------------------------------------------------------------------------- */

describe('replayPreflightFixtures', () => {
  it('lists the tools, then sends one call per fixture with the declared arguments', async () => {
    const fake = fakeClient();
    const facts = await replayPreflightFixtures({
      client: fake.client,
      fixtures: loaded,
      toolName: TOOL,
      toolListOnly: false,
    });

    expect(facts.toolNames).toEqual(TOOL_NAMES);
    expect(facts.toolListError).toBeNull();
    expect(facts.calls).toHaveLength(loaded.length);
    expect(fake.calls.map((call) => call.name)).toEqual(loaded.map(() => TOOL));

    for (const [index, item] of loaded.entries()) {
      expect(fake.calls[index]?.args).toEqual(fixtureArguments(item.fixture));
      expect(facts.calls[index]?.fileName).toBe(item.fileName);
      expect(facts.calls[index]?.error).toBeNull();
    }
  });

  it('sends nothing at all for --tool-list-only', async () => {
    const fake = fakeClient();
    const facts = await replayPreflightFixtures({
      client: fake.client,
      fixtures: loaded,
      toolName: TOOL,
      toolListOnly: true,
    });

    expect(facts.toolNames).toEqual(TOOL_NAMES);
    expect(facts.calls).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it('reports a tools/list failure and still replays the fixtures', async () => {
    // "Which tools are exposed" and "what does a pre-flight return" are separate questions, and an
    // operator who can only get one answer should get it.
    const fake = fakeClient({
      list: async (): Promise<readonly string[]> => {
        throw new Error('Unauthorized');
      },
    });
    const facts = await replayPreflightFixtures({
      client: fake.client,
      fixtures: loaded.slice(0, 2),
      toolName: TOOL,
      toolListOnly: false,
    });

    expect(facts.toolNames).toBeNull();
    expect(facts.toolListError).toBe('Error: Unauthorized');
    expect(facts.calls).toHaveLength(2);
  });

  it('isolates a failing call so one bad fixture does not hide the others', async () => {
    const fake = fakeClient({
      call: async (_name, args) => {
        if (args['workItemKey'] === loaded[0]?.fixture.input.workItemKey) {
          throw new TypeError('fetch failed');
        }

        return { payload: envelope(args['workItemKey'] ?? ''), text: null, isError: false };
      },
    });

    const facts = await replayPreflightFixtures({
      client: fake.client,
      fixtures: loaded,
      toolName: TOOL,
      toolListOnly: false,
    });

    expect(facts.calls).toHaveLength(loaded.length);
    expect(facts.calls[0]?.error).toBe('TypeError: fetch failed');
    expect(facts.calls[0]?.raw).toBeNull();
    expect(facts.calls.slice(1).every((call) => call.error === null)).toBe(true);
  });

  it('reports a thrown non-Error without inventing a message for it', async () => {
    const fake = fakeClient({
      call: async () => {
        throw 'socket hang up';
      },
    });

    const facts = await replayPreflightFixtures({
      client: fake.client,
      fixtures: loaded.slice(0, 1),
      toolName: TOOL,
      toolListOnly: false,
    });

    expect(facts.calls[0]?.error).toBe('unknown failure');
  });

  it('keeps the unparsed text only when there is no payload to report', async () => {
    const fake = fakeClient({
      call: async () => ({ payload: null, text: 'not JSON', isError: false }),
    });

    const facts = await replayPreflightFixtures({
      client: fake.client,
      fixtures: loaded.slice(0, 1),
      toolName: TOOL,
      toolListOnly: false,
    });

    expect(facts.calls[0]?.rawText).toBe('not JSON');

    const good = fakeClient({
      call: async () => ({ payload: { ok: true, data: {} }, text: 'ignored', isError: false }),
    });
    const second = await replayPreflightFixtures({
      client: good.client,
      fixtures: loaded.slice(0, 1),
      toolName: TOOL,
      toolListOnly: false,
    });

    expect(second.calls[0]?.rawText).toBeNull();
  });

  it('logs what it is about to send, so a long run is legible', async () => {
    const lines: string[] = [];
    const fake = fakeClient();

    await replayPreflightFixtures({
      client: fake.client,
      fixtures: loaded.slice(0, 1),
      toolName: TOOL,
      toolListOnly: false,
      log: (line) => lines.push(line),
    });

    expect(lines[0]).toContain('tools/list returned 4');
    expect(lines[1]).toContain(TOOL);
    expect(lines[1]).toContain(loaded[0]?.fixture.input.workItemKey ?? '');
  });

  it('calls the tool by the name it was given, never a literal of its own', async () => {
    const fake = fakeClient();

    await replayPreflightFixtures({
      client: fake.client,
      fixtures: loaded.slice(0, 1),
      toolName: 'renamed_in_the_manifest',
      toolListOnly: false,
    });

    expect(fake.calls[0]?.name).toBe('renamed_in_the_manifest');
  });
});
