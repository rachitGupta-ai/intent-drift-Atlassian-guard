/**
 * Talking to an MCP server, behind a port (spec task 35.2, Req 17.1, 17.6).
 *
 * Two jobs, neither of which imports the MCP SDK:
 *
 * 1. **A port.** {@link McpToolClient} is the whole surface this check needs of an MCP client:
 *    list the tool names, call one tool with string arguments. `scripts/mcp-preflight-check.ts`
 *    implements it over `@modelcontextprotocol/sdk` and is the only file that imports the SDK, so
 *    `mcpToolCalls.test.ts` can state a server — a correct one, one with a fifth tool, one that
 *    answers a plain envelope, one that refuses — as data, with no transport and no network.
 * 2. **Reading a tool result.** {@link readToolResult} turns whatever the client hands back into
 *    the JSON the checks assert on. This is deliberately tolerant: the MCP content model lets a
 *    server answer with structured content, with a text block holding JSON, or with prose, and
 *    which of those the Forge platform produces for an `action` return value is exactly the kind
 *    of thing this task exists to find out. An unreadable answer is reported with its text, not
 *    thrown.
 *
 * One call failure does not end the run. Each fixture is replayed inside its own `try`, and a
 * transport error becomes that fixture's reported `error` — reduced to name and message, never a
 * stack, because a stack can carry request detail from frames above and nothing in it helps an
 * operator more than the message does. The remaining fixtures still run, so one expired session or
 * one missing work item does not hide four other results.
 */

import type { PreflightFixture } from '../seed/fixtures';
import type { FixtureCall, McpPreflightFacts } from './mcpPreflightChecks';
import { fixtureArguments } from './mcpPreflightChecks';

/* -------------------------------------------------------------------------- */
/* The port                                                                   */
/* -------------------------------------------------------------------------- */

/** What one tool call came back with, as far as it could be read. */
export interface McpToolOutcome {
  /** The JSON the tool answered with, or `null` when nothing JSON-shaped could be read. */
  readonly payload: unknown;
  /** The answer as text, truncated, for the report line when `payload` is `null`. */
  readonly text: string | null;
  /** True when the client marked the result as an error (`isError` in the MCP content model). */
  readonly isError: boolean;
}

/**
 * The only thing this check needs of an MCP client.
 *
 * Arguments are `string` because that is what the manifest declares: `changedPaths` is the single
 * comma-separated string form, not an array. Keeping the port that narrow means a fixture cannot
 * send a shape the tool does not accept, whatever the SDK would have allowed.
 */
export interface McpToolClient {
  readonly listToolNames: () => Promise<readonly string[]>;
  readonly callTool: (
    name: string,
    args: Readonly<Record<string, string>>,
  ) => Promise<McpToolOutcome>;
}

/* -------------------------------------------------------------------------- */
/* Reading a tool result                                                      */
/* -------------------------------------------------------------------------- */

/** How much of an unreadable answer is quoted in the report. Enough to recognise, bounded. */
export const MAX_RAW_TEXT = 400;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every `text` block in an MCP tool result's content, joined. */
const contentText = (content: unknown): string => {
  if (!Array.isArray(content)) {
    return '';
  }

  return content
    .flatMap((block) => {
      if (!isRecord(block)) {
        return [];
      }
      const text = block['text'];

      return typeof text === 'string' && text.length > 0 ? [text] : [];
    })
    .join('\n');
};

const truncate = (text: string): string | null => {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return null;
  }

  return trimmed.length <= MAX_RAW_TEXT ? trimmed : `${trimmed.slice(0, MAX_RAW_TEXT)}…`;
};

/**
 * Turns an MCP `CallToolResult` into the JSON the checks read.
 *
 * `structuredContent` is preferred where a server provides it — it is the typed answer, already
 * parsed — and the text blocks are the fallback, parsed as JSON. A text block that is not JSON
 * yields `payload: null` with the text kept, which the `TOOL_CALL` check reports as "neither
 * envelope" along with what did arrive. That is the honest outcome: this script cannot know in
 * advance how the Forge platform serialises an action's return value over MCP.
 */
export const readToolResult = (result: unknown): McpToolOutcome => {
  if (!isRecord(result)) {
    return { payload: null, text: truncate(String(result ?? '')), isError: false };
  }

  const isError = result['isError'] === true;
  const structured = result['structuredContent'];
  const text = contentText(result['content']);

  if (isRecord(structured)) {
    return { payload: structured, text: truncate(text), isError };
  }

  if (text.length > 0) {
    try {
      return { payload: JSON.parse(text) as unknown, text: truncate(text), isError };
    } catch {
      return { payload: null, text: truncate(text), isError };
    }
  }

  return { payload: null, text: null, isError };
};

/* -------------------------------------------------------------------------- */
/* Replaying the fixtures                                                     */
/* -------------------------------------------------------------------------- */

/** One fixture as it came off disk. */
export interface LoadedFixture {
  readonly fileName: string;
  readonly fixture: PreflightFixture;
}

export interface ReplayRequest {
  readonly client: McpToolClient;
  readonly fixtures: readonly LoadedFixture[];
  /** The tool name from the manifest, never a literal. */
  readonly toolName: string;
  /** `--tool-list-only`: list the tools and send nothing. */
  readonly toolListOnly: boolean;
  /** Called before each call, so a long run says what it is doing. Already scrubbed. */
  readonly log?: (line: string) => void;
}

/** Name and message only. A stack can carry request detail from frames above. */
const failureText = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : 'unknown failure';

/**
 * Lists the tools, then replays each fixture through `score_change_drift`.
 *
 * The listing failing does not stop the replay: "which tools are exposed" and "what does a
 * pre-flight return" are separate questions, and an operator who can only get one answer should
 * get it. The reverse holds too — a refused call leaves the inventory result intact.
 */
export const replayPreflightFixtures = async (
  request: ReplayRequest,
): Promise<McpPreflightFacts> => {
  const say = request.log ?? ((): void => undefined);

  let toolNames: readonly string[] | null = null;
  let toolListError: string | null = null;

  try {
    toolNames = await request.client.listToolNames();
    say(`tools/list returned ${toolNames.length}: ${toolNames.join(', ')}`);
  } catch (error: unknown) {
    toolListError = failureText(error);
  }

  if (request.toolListOnly) {
    return { toolNames, toolListError, calls: [] };
  }

  const calls: FixtureCall[] = [];

  for (const loaded of request.fixtures) {
    const args = fixtureArguments(loaded.fixture);
    say(`${request.toolName} ${loaded.fileName} (${loaded.fixture.input.workItemKey})`);

    try {
      const outcome = await request.client.callTool(request.toolName, args);

      calls.push({
        fileName: loaded.fileName,
        fixture: loaded.fixture,
        raw: outcome.payload,
        error: null,
        rawText: outcome.payload === null ? outcome.text : null,
      });
    } catch (error: unknown) {
      calls.push({
        fileName: loaded.fileName,
        fixture: loaded.fixture,
        raw: null,
        error: failureText(error),
        rawText: null,
      });
    }
  }

  return { toolNames, toolListError, calls };
};
