/**
 * Reading an MCP tool result, and turning it into pass, fail, warn, or skip
 * (spec task 35.2, Req 17.1, 17.2, 17.3, 17.4, 17.6).
 *
 * Pure: no network, no clock, no file system. Everything a decision needs arrives in
 * {@link McpPreflightFacts}, which is what lets `mcpPreflightChecks.test.ts` state a correct
 * server, a server with a fifth tool, a pre-flight envelope, a plain action envelope, and a
 * refusal as data and assert the verdicts directly.
 *
 * ## The envelope is an observation, not an assumption
 *
 * `src/container.ts` carries an open question: which module key the platform reports for an action
 * reached as an MCP tool is not confirmed against a real `rovo:mcp` invocation
 * (`TODO(verify on demo site — task 35.2)`). Until it is, `agentChannelOf` may read an MCP call as
 * `ACTION`, and the handler then answers with the **plain action envelope** — `{ ok, data }` — rather
 * than the **MCP pre-flight envelope** of Req 17.3 — `{ tool, toolKey, mcpModule, envelopeVersion,
 * surface, budgetMs, ok, outcome, result }`. Same verdict, same guardrails, different shaping.
 *
 * Settling that question is the whole point of this check, so this module does not expect either
 * shape. {@link detectEnvelope} classifies what actually arrived, {@link readObservation} reads the
 * same facts out of both, and {@link summarizeEnvelopes} states the conclusion in the words a
 * reader can paste into `docs/verification/mcp-preflight.md`. A plain envelope is a **finding**, not
 * a failure: the app answered correctly, and what was learned is which envelope the platform
 * selects.
 *
 * Two assertions are genuinely unavailable on the plain shape, and are reported `SKIP` with that
 * reason rather than quietly passing: `authorship.assignedBy` and `authorship.declaredByCaller`
 * are the MCP shaping's own statement about Req 17.2 and do not exist on `{ ok, data }`. What *is*
 * available on both — the verdict, the authorship type the app assigned, the PREFLIGHT marking, the
 * recorded surface — is asserted on both.
 *
 * ## An extra tool is a finding
 *
 * Req 17.1 says the module exposes the four reusable actions. {@link checkToolInventory} asserts set
 * equality against the names `manifest.yml` declares, so a fifth tool fails by name. That is not
 * pedantry: a tool the manifest does not declare is a capability nobody reviewed, reachable by any
 * client the admin has consented to.
 *
 * ## Why a refusal is reported by kind
 *
 * `UNAUTHENTICATED` and `FORBIDDEN` say something about the token or the account, not about the
 * app, so they warn and leave the dependent assertions `SKIP`. Everything else — `NOT_FOUND` for a
 * fixture's work item, `INVALID_INPUT` naming a field the fixture sent, `ENGINE_ERROR` — fails,
 * because each one means the replay could not be made and the reader needs to know which. A run in
 * which nothing produced a verdict is reported **inconclusive** and exits non-zero, so an expired
 * token cannot read as a clean verification.
 */

import type { PreflightFixture } from '../seed/fixtures';
import type { ManifestTool } from './mcpManifest';
import { MCP_MODULE_KEY } from './mcpManifest';

/* -------------------------------------------------------------------------- */
/* Envelope field names (mirrored from src/surfaces/actions/mcpResponse.ts)   */
/* -------------------------------------------------------------------------- */

/**
 * The head fields every MCP response carries, as `mcpResponse.ts` declares them.
 *
 * Copied rather than imported, like `scripts/decisionArtefacts.ts`: `scripts/` runs in a plain Node
 * process and must not reach into `src/surfaces/`, where a Forge import is one convenience import
 * away. `mcpPreflightChecks.test.ts` reads that source as text and holds these names to it, so a
 * rename in the app fails the suite rather than turning this detector into a detector of nothing.
 */
export const MCP_ENVELOPE_HEAD_FIELDS = [
  'tool',
  'toolKey',
  'envelopeVersion',
  'mcpModule',
  'surface',
  'budgetMs',
] as const;

/** The pre-flight result fields this check reads (`McpPreflightResult`). */
export const MCP_PREFLIGHT_RESULT_FIELDS = [
  'decision',
  'nextStep',
  'decisionRecord',
  'authorship',
  'agentSuppliedCoverage',
] as const;

/** The surface an MCP-reached verdict should record (`MCP_SURFACE`). */
export const EXPECTED_SURFACE = 'MCP';

/** The authorship the app assigns a pre-flight request, and who assigned it (Req 17.2). */
export const EXPECTED_AUTHORSHIP = 'AGENT';
export const EXPECTED_ASSIGNED_BY = 'APP';

/** The Decision_Record kind a verdict appends (`McpDecisionRecordView.kind`). */
export const EXPECTED_RECORD_KIND = 'VERDICT';

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

export const ENVELOPE_SHAPES = [
  /** The Req 17.3 pre-flight envelope, successful. */
  'MCP_PREFLIGHT',
  /** The Req 17.3 envelope, refused: DENIED, REFUSED, or FAILED. */
  'MCP_REFUSAL',
  /** The plain action envelope, successful: `{ ok: true, data }`. */
  'PLAIN_ACTION',
  /** The plain action envelope, refused: `{ ok: false, code, message }`. */
  'PLAIN_REFUSAL',
  /** Neither shape could be read out of what arrived. */
  'UNREADABLE',
] as const;
export type EnvelopeShape = (typeof ENVELOPE_SHAPES)[number];

/** How the app read the Change_Set's authorship, from whichever envelope arrived. */
export interface AuthorshipObservation {
  readonly type: string | null;
  readonly agentOperator: string | null;
  /** `null` on the plain envelope, which has no such field — not "absent and therefore wrong". */
  readonly assignedBy: string | null;
  readonly declaredByCaller: boolean | null;
  /** True when read off `data.changeSet` because there was no `authorship` object. */
  readonly derived: boolean;
}

/** The Decision_Record the call appended, from whichever envelope arrived (Req 17.4). */
export interface DecisionRecordObservation {
  readonly id: string | null;
  readonly kind: string | null;
  readonly preflight: boolean | null;
  readonly persisted: boolean | null;
  /** True when assembled from `data.verdict` + `data.preflight` + `data.degraded.persisted`. */
  readonly derived: boolean;
}

/** A refusal, by kind, whichever envelope carried it. */
export interface RefusalObservation {
  /** `DENIED`, `REFUSED`, or `FAILED` on the MCP envelope; derived from `code` on the plain one. */
  readonly outcome: string;
  /** `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `REFUSED`, `INVALID_INPUT`, `ENGINE_ERROR`. */
  readonly code: string;
  readonly message: string;
  /** Field names an `INVALID_INPUT` named, if any. */
  readonly fields: readonly string[];
}

/** Everything one tool result says, read the same way out of either envelope. */
export interface PreflightObservation {
  readonly shape: EnvelopeShape;
  readonly decision: string | null;
  readonly driftScore: number | string | null;
  readonly decidingRule: string | null;
  readonly reasonCodes: readonly string[];
  readonly verdictId: string | null;
  readonly preflight: boolean | null;
  /** The surface the Verdict records. `MCP` is the one Req 17.6 expects. */
  readonly verdictSurface: string | null;
  /** The envelope head's `surface`, present only on the MCP shape. */
  readonly envelopeSurface: string | null;
  readonly mcpModule: string | null;
  readonly envelopeVersion: number | null;
  readonly budgetMs: number | null;
  readonly tool: string | null;
  readonly toolKey: string | null;
  readonly nextStep: string | null;
  readonly decisionRecord: DecisionRecordObservation;
  readonly authorship: AuthorshipObservation;
  /** True when the field exists at all; `agentSuppliedCoverageNull` says whether it is `null`. */
  readonly agentSuppliedCoveragePresent: boolean;
  readonly agentSuppliedCoverageNull: boolean;
  readonly refusal: RefusalObservation | null;
}

/** One fixture, replayed. `raw` is the tool result payload the client could read, or `null`. */
export interface FixtureCall {
  readonly fileName: string;
  readonly fixture: PreflightFixture;
  /** The JSON the tool answered with, as far as the client could parse it. */
  readonly raw: unknown;
  /** Set when the transport, the client, or the parse failed. No `raw` in that case. */
  readonly error: string | null;
  /** The unparsed text, truncated, for an `UNREADABLE` report line. Already scrubbed. */
  readonly rawText: string | null;
}

export interface McpPreflightFacts {
  /** The tool names `tools/list` returned, or `null` when the listing itself failed. */
  readonly toolNames: readonly string[] | null;
  readonly toolListError: string | null;
  readonly calls: readonly FixtureCall[];
}

export interface McpPreflightOptions {
  /** The tools `manifest.yml` declares. The expected set comes from here, never from a literal. */
  readonly manifestTools: readonly ManifestTool[];
  /** `--tool-list-only`: no fixture was sent, so the fixture checks are skipped, not failed. */
  readonly toolListOnly: boolean;
  /** Where the fixtures were looked for, for the message when there are none. */
  readonly fixtureDirectory: string;
}

export const CHECK_IDS = [
  'TOOL_INVENTORY',
  'FIXTURE_INPUTS',
  'TOOL_CALL',
  'ENVELOPE',
  'VERDICT_ACTION',
  'PREFLIGHT_RECORD',
  'AGENT_AUTHORSHIP',
  'APP_ASSIGNED',
  'REASON_CODES',
  'MCP_SURFACE',
  'NO_AGENT_COVERAGE',
] as const;
export type CheckId = (typeof CHECK_IDS)[number];

export const CHECK_STATUSES = ['PASS', 'FAIL', 'WARN', 'SKIP'] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

export interface CheckResult {
  readonly id: CheckId;
  readonly title: string;
  /** Requirement ids this check stands for, for the report line. */
  readonly requirement: string;
  readonly status: CheckStatus;
  readonly lines: readonly string[];
}

/** Which envelope the server actually selected — the observation this task exists to make. */
export interface EnvelopeFinding {
  readonly counts: Readonly<Record<EnvelopeShape, number>>;
  readonly reading:
    | 'MCP_ENVELOPE'
    | 'PLAIN_ENVELOPE'
    | 'MIXED'
    | 'UNDETERMINED';
  /** The sentence to paste into `docs/verification/mcp-preflight.md`. */
  readonly conclusion: string;
}

export interface McpPreflightReport {
  readonly checks: readonly CheckResult[];
  readonly envelope: EnvelopeFinding;
  readonly notes: readonly string[];
  /** False when nothing produced a verdict, so the run proves nothing either way. */
  readonly conclusive: boolean;
  /** True when no check failed **and** the run was conclusive. Drives the exit code. */
  readonly ok: boolean;
}

/* -------------------------------------------------------------------------- */
/* Reading JSON defensively                                                   */
/* -------------------------------------------------------------------------- */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const str = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : null;
};

const bool = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const strings = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.flatMap((item) => str(item) ?? []) : [];

const record = (value: unknown): Record<string, unknown> | null =>
  isRecord(value) ? value : null;

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const FIXTURE_ACTIONS = ['ALLOW', 'ASK', 'BLOCK', 'ANY'] as const;

/**
 * Parses one `seed/preflight/*.json` file.
 *
 * Validating rather than casting, because these files come off disk: they are written by a real
 * seed run, are not committed, and a hand-edited one should produce a legible refusal rather than a
 * `TypeError` three functions later. `seed/fixtures.ts` owns the shape; this reads it.
 */
export const parsePreflightFixture = (value: unknown): PreflightFixture | null => {
  const root = record(value);
  if (root === null) {
    return null;
  }

  const scenario = str(root['scenario']);
  const input = record(root['input']);
  const expect = record(root['expect']);
  if (scenario === null || input === null || expect === null) {
    return null;
  }

  const workItemKey = str(input['workItemKey']);
  const changedPaths = str(input['changedPaths']);
  if (workItemKey === null || changedPaths === null) {
    return null;
  }

  const action = str(expect['action']);
  if (action === null || !(FIXTURE_ACTIONS as readonly string[]).includes(action)) {
    return null;
  }

  return {
    scenario,
    scene: num(root['scene']) ?? 0,
    title: str(root['title']) ?? scenario,
    tool: 'score_change_drift',
    input: {
      workItemKey,
      changedPaths,
      changeSummary: str(input['changeSummary']) ?? '',
    },
    expect: {
      action: action as PreflightFixture['expect']['action'],
      preflight: true,
      authorshipType: 'AGENT',
      reasonCodesInclude: strings(expect['reasonCodesInclude']),
    },
    inScopePaths: strings(root['inScopePaths']),
    outOfScopePaths: strings(root['outOfScopePaths']),
    manualSteps: strings(root['manualSteps']),
    notes: str(root['notes']) ?? '',
  };
};

/** The tool arguments one fixture sends, as the declared single-string form. */
export const fixtureArguments = (fixture: PreflightFixture): Record<string, string> => ({
  workItemKey: fixture.input.workItemKey,
  changedPaths: fixture.input.changedPaths,
  ...(fixture.input.changeSummary.length === 0
    ? {}
    : { changeSummary: fixture.input.changeSummary }),
});

/* -------------------------------------------------------------------------- */
/* Envelope detection                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Which envelope arrived.
 *
 * The MCP shape is recognised by its head — `mcpModule` plus `envelopeVersion` plus `outcome` —
 * rather than by the absence of `data`, so a future handler that carried both could not be read as
 * the plain one. Within it, `outcome: 'OK'` with a `result` object is the success arm and
 * everything else is a refusal.
 */
export const detectEnvelope = (value: unknown): EnvelopeShape => {
  const root = record(value);
  if (root === null) {
    return 'UNREADABLE';
  }

  const isMcp =
    str(root['mcpModule']) !== null &&
    num(root['envelopeVersion']) !== null &&
    str(root['outcome']) !== null;

  if (isMcp) {
    return root['ok'] === true && str(root['outcome']) === 'OK' && record(root['result']) !== null
      ? 'MCP_PREFLIGHT'
      : 'MCP_REFUSAL';
  }

  if (root['ok'] === true && record(root['data']) !== null) {
    return 'PLAIN_ACTION';
  }
  if (root['ok'] === false && str(root['code']) !== null) {
    return 'PLAIN_REFUSAL';
  }

  return 'UNREADABLE';
};

const EMPTY_AUTHORSHIP: AuthorshipObservation = Object.freeze({
  type: null,
  agentOperator: null,
  assignedBy: null,
  declaredByCaller: null,
  derived: false,
});

const EMPTY_RECORD: DecisionRecordObservation = Object.freeze({
  id: null,
  kind: null,
  preflight: null,
  persisted: null,
  derived: false,
});

const fieldNames = (value: unknown): readonly string[] =>
  Array.isArray(value)
    ? value.flatMap((entry) => str(record(entry)?.['field']) ?? [])
    : [];

/** The MCP refusal arm: `DENIED` carries `denial`, `REFUSED` a `refusal`, `FAILED` a `failure`. */
const mcpRefusalOf = (root: Record<string, unknown>): RefusalObservation => {
  const outcome = str(root['outcome']) ?? 'UNKNOWN';
  const code =
    str(root['denial']) ?? str(root['refusal']) ?? str(root['failure']) ?? 'UNKNOWN';

  return {
    outcome,
    code,
    message: str(root['message']) ?? '',
    fields: fieldNames(root['fields']),
  };
};

/**
 * Which of the three kinds a plain action error code is, as `mcpResponse.ts` maps them.
 *
 * Restated here so a refusal on the plain envelope is reported in the same vocabulary as one on the
 * MCP envelope; otherwise the report would read differently depending on an envelope choice the
 * reader did not make.
 */
const PLAIN_OUTCOME_OF: Readonly<Record<string, string>> = Object.freeze({
  INVALID_INPUT: 'FAILED',
  UNAUTHENTICATED: 'DENIED',
  FORBIDDEN: 'DENIED',
  NOT_FOUND: 'REFUSED',
  REFUSED: 'REFUSED',
  ENGINE_ERROR: 'FAILED',
});

/**
 * Reads one tool result into the same observation, whichever envelope carried it.
 *
 * The MCP arm reads the fields `mcpResponse.ts` declares. The plain arm reads the same facts out of
 * `ScoreView` — `data.verdict`, `data.preflight`, `data.changeSet.authorshipType`,
 * `data.degraded.persisted` — and marks them `derived`, so the report can say which assertions
 * stood on the app's own statement and which on this script's reading of it.
 */
export const readObservation = (value: unknown): PreflightObservation => {
  const shape = detectEnvelope(value);
  const root = record(value) ?? {};

  const base = {
    shape,
    mcpModule: str(root['mcpModule']),
    envelopeVersion: num(root['envelopeVersion']),
    budgetMs: num(root['budgetMs']),
    tool: str(root['tool']),
    toolKey: str(root['toolKey']),
    envelopeSurface: shape === 'MCP_PREFLIGHT' || shape === 'MCP_REFUSAL' ? str(root['surface']) : null,
  };

  const nothing = {
    ...base,
    decision: null,
    driftScore: null,
    decidingRule: null,
    reasonCodes: [] as readonly string[],
    verdictId: null,
    preflight: null,
    verdictSurface: null,
    nextStep: null,
    decisionRecord: EMPTY_RECORD,
    authorship: EMPTY_AUTHORSHIP,
    agentSuppliedCoveragePresent: false,
    agentSuppliedCoverageNull: false,
  };

  if (shape === 'MCP_REFUSAL') {
    return { ...nothing, refusal: mcpRefusalOf(root) };
  }

  if (shape === 'PLAIN_REFUSAL') {
    const code = str(root['code']) ?? 'UNKNOWN';

    return {
      ...nothing,
      refusal: {
        outcome: PLAIN_OUTCOME_OF[code] ?? 'FAILED',
        code,
        message: str(root['message']) ?? '',
        fields: fieldNames(root['fields']),
      },
    };
  }

  if (shape === 'UNREADABLE') {
    return { ...nothing, refusal: null };
  }

  if (shape === 'MCP_PREFLIGHT') {
    const result = record(root['result']) ?? {};
    const verdict = record(result['verdict']) ?? {};
    const recordView = record(result['decisionRecord']);
    const authorship = record(result['authorship']);

    return {
      ...base,
      decision: str(result['decision']) ?? str(verdict['action']),
      driftScore:
        num(result['driftScore']) ?? str(result['driftScore']) ?? num(verdict['driftScore']),
      decidingRule: str(result['decidingRule']) ?? str(verdict['decidingRule']),
      reasonCodes: strings(result['reasonCodes']),
      verdictId: str(verdict['id']) ?? str(recordView?.['id']),
      preflight: bool(result['preflight']) ?? bool(verdict['preflight']),
      verdictSurface: str(verdict['surface']),
      nextStep: str(result['nextStep']),
      decisionRecord:
        recordView === null
          ? EMPTY_RECORD
          : {
              id: str(recordView['id']),
              kind: str(recordView['kind']),
              preflight: bool(recordView['preflight']),
              persisted: bool(recordView['persisted']),
              derived: false,
            },
      authorship:
        authorship === null
          ? EMPTY_AUTHORSHIP
          : {
              type: str(authorship['type']),
              agentOperator: str(authorship['agentOperator']),
              assignedBy: str(authorship['assignedBy']),
              declaredByCaller: bool(authorship['declaredByCaller']),
              derived: false,
            },
      agentSuppliedCoveragePresent: 'agentSuppliedCoverage' in result,
      agentSuppliedCoverageNull: result['agentSuppliedCoverage'] === null,
      refusal: null,
    };
  }

  // PLAIN_ACTION: the same facts, read out of ScoreView.
  const data = record(root['data']) ?? {};
  const verdict = record(data['verdict']) ?? {};
  const changeSet = record(data['changeSet']);
  const degraded = record(data['degraded']);
  const verdictId = str(verdict['id']);
  const preflight = bool(data['preflight']) ?? bool(verdict['preflight']);

  return {
    ...base,
    decision: str(verdict['action']),
    driftScore: num(verdict['driftScore']) ?? str(verdict['driftScore']),
    decidingRule: str(verdict['decidingRule']),
    reasonCodes: strings(data['reasonCodes']).length > 0
      ? strings(data['reasonCodes'])
      : strings(verdict['reasonCodes']),
    verdictId,
    preflight,
    verdictSurface: str(verdict['surface']),
    nextStep: null,
    decisionRecord: {
      id: verdictId,
      // A Verdict's Decision_Record is a VERDICT record whose id is the Verdict id, so the kind is
      // known from the shape of what arrived rather than guessed.
      kind: verdictId === null ? null : EXPECTED_RECORD_KIND,
      preflight,
      persisted: bool(degraded?.['persisted']),
      derived: true,
    },
    authorship:
      changeSet === null
        ? EMPTY_AUTHORSHIP
        : {
            type: str(changeSet['authorshipType']) ?? str(verdict['authorshipType']),
            agentOperator: str(changeSet['agentOperator']),
            // Neither field exists on this envelope. `null` records that, so the assertion is
            // skipped with a reason rather than failed on an absence that means nothing.
            assignedBy: null,
            declaredByCaller: null,
            derived: true,
          },
    agentSuppliedCoveragePresent: 'agentSuppliedCoverage' in data,
    agentSuppliedCoverageNull: data['agentSuppliedCoverage'] === null,
    refusal: null,
  };
};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const worst = (statuses: readonly CheckStatus[]): CheckStatus => {
  if (statuses.includes('FAIL')) return 'FAIL';
  if (statuses.includes('WARN')) return 'WARN';
  if (statuses.includes('PASS')) return 'PASS';

  return 'SKIP';
};

const label = (call: FixtureCall): string =>
  `scene ${call.fixture.scene} ${call.fixture.scenario} (${call.fixture.input.workItemKey})`;

/** A refusal the token or the account caused, which says nothing about the app. */
const ENVIRONMENTAL_CODES = new Set(['UNAUTHENTICATED', 'FORBIDDEN']);

/** One replayed fixture and what its answer said. */
export interface FixtureReading {
  readonly call: FixtureCall;
  readonly observation: PreflightObservation;
}

/** Reads every call's answer once, so the assertions below share one reading of each. */
export const readFixtureCalls = (calls: readonly FixtureCall[]): readonly FixtureReading[] =>
  calls.map((call) => ({ call, observation: readObservation(call.raw) }));

/** The readings that produced a verdict, which is what the Req 17.2-17.4 assertions need. */
const scored = (readings: readonly FixtureReading[]): readonly FixtureReading[] =>
  readings.filter(
    (reading) =>
      reading.observation.shape === 'MCP_PREFLIGHT' || reading.observation.shape === 'PLAIN_ACTION',
  );

/**
 * One assertion over every fixture that produced a verdict.
 *
 * A fixture that did not — refused, unreadable, never sent — contributes no line here: the
 * `TOOL_CALL` check already names it, and repeating it under every assertion would bury the one
 * that matters. When *no* fixture produced a verdict the check is `SKIP`, and the report's
 * `conclusive` flag is what stops that reading as success.
 */
const assertOverScored = (
  id: CheckId,
  title: string,
  requirement: string,
  readings: readonly FixtureReading[],
  assess: (reading: FixtureReading) => { readonly status: CheckStatus; readonly line: string },
): CheckResult => {
  const subjects = scored(readings);

  if (subjects.length === 0) {
    return {
      id,
      title,
      requirement,
      status: 'SKIP',
      lines: ['no tool call produced a verdict, so there is nothing to assert'],
    };
  }

  const results = subjects.map((reading) => {
    const outcome = assess(reading);

    return { status: outcome.status, line: `${label(reading.call)}: ${outcome.line}` };
  });

  return {
    id,
    title,
    requirement,
    status: worst(results.map((result) => result.status)),
    lines: results.map((result) => result.line),
  };
};

/* -------------------------------------------------------------------------- */
/* 1. Exactly the four tools (Req 17.1)                                       */
/* -------------------------------------------------------------------------- */

/**
 * Set equality between what the server exposes and what the manifest declares.
 *
 * Extras and omissions are reported separately because they mean different things: an extra tool is
 * a capability nobody reviewed, reachable by every consented client; a missing one is a documented
 * tool a client will call and not find. A duplicate name is reported too — `tools/list` returning
 * the same name twice is a platform answer no client can disambiguate.
 */
export const checkToolInventory = (
  manifestTools: readonly ManifestTool[],
  toolNames: readonly string[] | null,
  toolListError: string | null,
): CheckResult => {
  const title = `\`${MCP_MODULE_KEY}\` exposes exactly the tools the manifest declares`;
  const requirement = 'Req 17.1';
  const expected = manifestTools.map((tool) => tool.name);

  if (toolNames === null) {
    return {
      id: 'TOOL_INVENTORY',
      title,
      requirement,
      status: 'FAIL',
      lines: [
        `tools/list did not answer: ${toolListError ?? 'no reason reported'}`,
        `expected (manifest.yml): ${expected.join(', ')}`,
      ],
    };
  }

  const extra = toolNames.filter((name) => !expected.includes(name));
  const missing = expected.filter((name) => !toolNames.includes(name));
  const duplicates = [
    ...new Set(toolNames.filter((name, index) => toolNames.indexOf(name) !== index)),
  ];

  const lines = [
    `manifest.yml declares ${expected.length}: ${expected.join(', ')}`,
    `the server exposes ${toolNames.length}: ${toolNames.length === 0 ? '(none)' : toolNames.join(', ')}`,
  ];

  for (const name of extra) {
    lines.push(
      `EXTRA tool '${name}' is exposed and no action module declares it; an undeclared tool is a capability no reviewer saw, reachable by every client the admin consented to`,
    );
  }
  for (const name of missing) {
    lines.push(
      `MISSING tool '${name}': manifest.yml declares it and the server does not expose it, so a client following docs/mcp/README.md will call it and fail`,
    );
  }
  for (const name of duplicates) {
    lines.push(`DUPLICATE tool name '${name}' in tools/list; no client can disambiguate it`);
  }

  return {
    id: 'TOOL_INVENTORY',
    title,
    requirement,
    status: extra.length + missing.length + duplicates.length > 0 ? 'FAIL' : 'PASS',
    lines,
  };
};

/* -------------------------------------------------------------------------- */
/* 2. The fixtures send only declared inputs (Req 17.1)                       */
/* -------------------------------------------------------------------------- */

/**
 * Every argument a fixture sends is a field the manifest declares for that tool.
 *
 * Checked locally, before the call, because the input schemas are whitelists: an undeclared field
 * is not rejected, it simply does not exist by the time anything downstream runs. A fixture that
 * had drifted would therefore pass silently while asserting a verdict reached from less input than
 * the fixture believes it sent.
 */
export const checkFixtureInputs = (
  manifestTools: readonly ManifestTool[],
  calls: readonly FixtureCall[],
  toolName: string,
): CheckResult => {
  const title = 'every fixture argument is an input the manifest declares';
  const requirement = 'Req 17.1';
  const declared = manifestTools.find((tool) => tool.name === toolName)?.inputs ?? [];

  if (calls.length === 0) {
    return {
      id: 'FIXTURE_INPUTS',
      title,
      requirement,
      status: 'SKIP',
      lines: ['no fixture was replayed'],
    };
  }
  if (declared.length === 0) {
    return {
      id: 'FIXTURE_INPUTS',
      title,
      requirement,
      status: 'FAIL',
      lines: [`manifest.yml declares no inputs for '${toolName}', so no argument can be sent`],
    };
  }

  const results = calls.map((call) => {
    const sent = Object.keys(fixtureArguments(call.fixture));
    const undeclared = sent.filter((field) => !declared.includes(field));

    return undeclared.length === 0
      ? { status: 'PASS' as CheckStatus, line: `${call.fileName}: ${sent.join(', ')}` }
      : {
          status: 'FAIL' as CheckStatus,
          line: `${call.fileName} sends ${undeclared.join(', ')}, which '${toolName}' does not declare; an undeclared field is dropped silently, so the verdict would be reached from less than the fixture believes it sent`,
        };
  });

  return {
    id: 'FIXTURE_INPUTS',
    title,
    requirement,
    status: worst(results.map((result) => result.status)),
    lines: [`declared inputs: ${declared.join(', ')}`, ...results.map((result) => result.line)],
  };
};

/* -------------------------------------------------------------------------- */
/* 3. The calls answered (Req 17.6)                                           */
/* -------------------------------------------------------------------------- */

const checkToolCalls = (readings: readonly FixtureReading[], options: McpPreflightOptions): CheckResult => {
  const title = 'every fixture reached the tool and came back with an answer';
  const requirement = 'Req 17.6';

  if (options.toolListOnly) {
    return {
      id: 'TOOL_CALL',
      title,
      requirement,
      status: 'SKIP',
      lines: ['--tool-list-only: no tool call was sent'],
    };
  }
  if (readings.length === 0) {
    return {
      id: 'TOOL_CALL',
      title,
      requirement,
      status: 'SKIP',
      lines: [
        `no fixtures in ${options.fixtureDirectory}; they are written by the first real seed run (\`npm run seed -- --site <url>\`) and are not committed`,
      ],
    };
  }

  const results = readings.map(({ call, observation }) => {
    if (call.error !== null) {
      return {
        status: 'FAIL' as CheckStatus,
        line: `${label(call)}: the call did not complete: ${call.error}`,
      };
    }
    if (observation.refusal !== null) {
      const { code, outcome, message, fields } = observation.refusal;
      const named = fields.length === 0 ? '' : ` naming ${fields.join(', ')}`;

      return ENVIRONMENTAL_CODES.has(code)
        ? {
            status: 'WARN' as CheckStatus,
            line: `${label(call)}: ${outcome} ${code}${named} — this is about the token or the account, not the app. Every tool call runs as the calling user (Req 17.6); refresh the consented session and run again. ${message}`,
          }
        : {
            status: 'FAIL' as CheckStatus,
            line: `${label(call)}: ${outcome} ${code}${named} — ${message}`,
          };
    }
    if (observation.shape === 'UNREADABLE') {
      return {
        status: 'FAIL' as CheckStatus,
        line: `${label(call)}: the tool result was neither the MCP envelope nor the plain action envelope${call.rawText === null ? '' : `: ${call.rawText}`}`,
      };
    }

    return {
      status: 'PASS' as CheckStatus,
      line: `${label(call)}: answered with a verdict (${observation.decision ?? 'no action'})`,
    };
  });

  return {
    id: 'TOOL_CALL',
    title,
    requirement,
    status: worst(results.map((result) => result.status)),
    lines: results.map((result) => result.line),
  };
};

/* -------------------------------------------------------------------------- */
/* 4. Which envelope arrived (Req 17.3)                                       */
/* -------------------------------------------------------------------------- */

const ENVELOPE_LINE: Readonly<Record<EnvelopeShape, string>> = Object.freeze({
  MCP_PREFLIGHT: `the MCP pre-flight envelope (mcpModule ${MCP_MODULE_KEY})`,
  MCP_REFUSAL: 'the MCP envelope, refused',
  PLAIN_ACTION: 'the plain action envelope ({ ok, data })',
  PLAIN_REFUSAL: 'the plain action envelope, refused',
  UNREADABLE: 'neither envelope',
});

const checkEnvelope = (readings: readonly FixtureReading[], options: McpPreflightOptions): CheckResult => {
  const title = 'which response envelope an MCP-reached action returns';
  const requirement = 'Req 17.3';

  if (options.toolListOnly || readings.length === 0) {
    return {
      id: 'ENVELOPE',
      title,
      requirement,
      status: 'SKIP',
      lines: ['no tool call was sent, so no envelope was observed'],
    };
  }

  const results = readings.map(({ call, observation }) => {
    const shape = observation.shape;
    const described = ENVELOPE_LINE[shape];

    if (shape === 'MCP_PREFLIGHT') {
      return {
        status: 'PASS' as CheckStatus,
        line: `${label(call)}: ${described}, envelopeVersion ${observation.envelopeVersion ?? '?'}, surface ${observation.envelopeSurface ?? '?'}, budgetMs ${observation.budgetMs ?? '?'}`,
      };
    }
    if (shape === 'PLAIN_ACTION') {
      return {
        status: 'WARN' as CheckStatus,
        line: `${label(call)}: ${described} — the platform did not report the ${MCP_MODULE_KEY} module key, so agentChannelOf read this call as ACTION. Same verdict and same guardrails, shaped for an agent rather than for an MCP client. This is the observation the TODO at src/container.ts asks for, not a failure`,
      };
    }

    return {
      status: 'SKIP' as CheckStatus,
      line: `${label(call)}: ${described}, so the envelope question is unanswered by this call`,
    };
  });

  return {
    id: 'ENVELOPE',
    title,
    requirement,
    status: worst(results.map((result) => result.status)),
    lines: results.map((result) => result.line),
  };
};

/**
 * The conclusion about envelope selection, in the words the verification record wants.
 *
 * Reported as a reading rather than a pass or a fail: both envelopes are correct app behaviour and
 * the question is which one the platform selects. `MIXED` is the interesting answer — it would mean
 * the module key is reported inconsistently, which no amount of reading `src/container.ts` would
 * have revealed.
 */
export const summarizeEnvelopes = (readings: readonly FixtureReading[]): EnvelopeFinding => {
  const counts = Object.fromEntries(ENVELOPE_SHAPES.map((shape) => [shape, 0])) as Record<
    EnvelopeShape,
    number
  >;
  for (const { observation } of readings) {
    counts[observation.shape] += 1;
  }

  const mcp = counts.MCP_PREFLIGHT;
  const plain = counts.PLAIN_ACTION;

  if (mcp > 0 && plain === 0) {
    return {
      counts,
      reading: 'MCP_ENVELOPE',
      conclusion: `All ${mcp} scored call(s) returned the MCP pre-flight envelope of Req 17.3, carrying mcpModule '${MCP_MODULE_KEY}'. The platform reports the rovo:mcp module key for an action reached as an MCP tool, so agentChannelOf resolves the channel to MCP and the TODO(verify on demo site) at src/container.ts can be closed as confirmed.`,
    };
  }
  if (plain > 0 && mcp === 0) {
    return {
      counts,
      reading: 'PLAIN_ENVELOPE',
      conclusion: `All ${plain} scored call(s) returned the plain action envelope { ok, data } rather than the MCP pre-flight envelope. The platform does not report the '${MCP_MODULE_KEY}' module key on an MCP-reached invocation, so agentChannelOf falls through to ACTION. The verdict, the guardrails, and the PREFLIGHT record are unchanged; only the shaping differs, exactly as the TODO at src/container.ts and docs/install.md predicted.`,
    };
  }
  if (mcp > 0 && plain > 0) {
    return {
      counts,
      reading: 'MIXED',
      conclusion: `${mcp} call(s) returned the MCP pre-flight envelope and ${plain} returned the plain action envelope. The module key is reported inconsistently across invocations, which means the envelope a client gets is not stable — record both transcripts and treat this as the finding.`,
    };
  }

  return {
    counts,
    reading: 'UNDETERMINED',
    conclusion:
      'No call produced a verdict, so which envelope an MCP-reached action returns is still unanswered. The TODO at src/container.ts stays open.',
  };
};

/* -------------------------------------------------------------------------- */
/* 5-11. The Req 17.2-17.6 assertions over each verdict                       */
/* -------------------------------------------------------------------------- */

const checkVerdictAction = (readings: readonly FixtureReading[]): CheckResult =>
  assertOverScored(
    'VERDICT_ACTION',
    'the verdict is the one the fixture expects',
    'Req 17.3',
    readings,
    ({ call, observation }) => {
      const expected = call.fixture.expect.action;
      const actual = observation.decision;

      if (actual === null) {
        return { status: 'FAIL', line: 'the response carried no action at all' };
      }
      if (expected === 'ANY') {
        return {
          status: 'PASS',
          line: `${actual} (the fixture asserts no action; this scene is about the reason code)`,
        };
      }

      return actual === expected
        ? { status: 'PASS', line: `${actual} as expected, deciding rule ${observation.decidingRule ?? 'unreported'}, drift score ${String(observation.driftScore)}` }
        : {
            status: 'FAIL',
            line: `expected ${expected}, got ${actual} (deciding rule ${observation.decidingRule ?? 'unreported'}). ${call.fixture.manualSteps.length > 0 ? `This scene depends on a manual prerequisite: ${call.fixture.manualSteps.join('; ')}` : 'Check the work item still carries the declared areas and criteria the seed wrote'}`,
          };
    },
  );

const checkPreflightRecord = (readings: readonly FixtureReading[]): CheckResult =>
  assertOverScored(
    'PREFLIGHT_RECORD',
    'the Decision_Record is a VERDICT record marked PREFLIGHT',
    'Req 17.4',
    readings,
    ({ observation }) => {
      const { decisionRecord: record, preflight } = observation;
      const problems: string[] = [];

      if (preflight !== true) {
        problems.push(`the response reports preflight ${String(preflight)}, not true`);
      }
      if (record.kind !== EXPECTED_RECORD_KIND) {
        problems.push(`the record kind is ${record.kind ?? 'absent'}, not ${EXPECTED_RECORD_KIND}`);
      }
      if (record.preflight !== true) {
        problems.push(`the record is not marked PREFLIGHT (${String(record.preflight)})`);
      }
      if (record.id === null) {
        problems.push('the record carries no id, so explain_verdict cannot be called on it');
      }

      if (problems.length > 0) {
        return { status: 'FAIL', line: problems.join('; ') };
      }

      const derived = record.derived
        ? ' (read from data.verdict + data.preflight; the plain envelope carries no decisionRecord object)'
        : '';
      const persisted =
        record.persisted === false
          ? ' — persisted: false, so the record did not reach storage while the verdict still stands (Req 18.1)'
          : '';

      return {
        status: record.persisted === false ? 'WARN' : 'PASS',
        line: `${EXPECTED_RECORD_KIND} ${record.id ?? '?'} marked PREFLIGHT${derived}${persisted}`,
      };
    },
  );

const checkAgentAuthorship = (readings: readonly FixtureReading[]): CheckResult =>
  assertOverScored(
    'AGENT_AUTHORSHIP',
    'the app read the change set as AGENT-authored',
    'Req 17.2',
    readings,
    ({ observation }) => {
      const { type, agentOperator, derived } = observation.authorship;
      const source = derived ? 'changeSet.authorshipType' : 'authorship.type';
      const operator =
        agentOperator === null
          ? ', with no agent operator reported'
          : agentOperator === 'UNRESOLVED'
            ? ', operator UNRESOLVED — the calling account is registered as an agent account, so the decision chain answers with the agent containment floor (Req 4.4)'
            : `, operator ${agentOperator} (the accountable human, taken from the invocation)`;

      if (type === EXPECTED_AUTHORSHIP) {
        return { status: 'PASS', line: `${source} is ${type}${operator}` };
      }
      if (type === 'MIXED') {
        return {
          status: 'WARN',
          line: `${source} is MIXED — human evidence was present too. Treated as strictly as AGENT, but the fixture expects AGENT${operator}`,
        };
      }

      return {
        status: 'FAIL',
        line: `${source} is ${type ?? 'absent'}, not ${EXPECTED_AUTHORSHIP}. A request arriving over MCP is agent-authored whatever the client claims; HUMAN here would mean the containment rules did not run${operator}`,
      };
    },
  );

const checkAppAssigned = (readings: readonly FixtureReading[]): CheckResult =>
  assertOverScored(
    'APP_ASSIGNED',
    'the app assigned the authorship, and the caller did not declare it',
    'Req 17.2',
    readings,
    ({ observation }) => {
      const { assignedBy, declaredByCaller } = observation.authorship;

      if (observation.shape === 'PLAIN_ACTION') {
        return {
          status: 'SKIP',
          line: 'the plain action envelope has no authorship.assignedBy or declaredByCaller; those two fields are the MCP shaping\'s own statement of Req 17.2. The authorship itself is asserted above',
        };
      }
      if (assignedBy === EXPECTED_ASSIGNED_BY && declaredByCaller === false) {
        return {
          status: 'PASS',
          line: `assignedBy ${assignedBy}, declaredByCaller false — the tool declares no authorship input, so none was read`,
        };
      }

      return {
        status: 'FAIL',
        line: `assignedBy ${assignedBy ?? 'absent'} and declaredByCaller ${String(declaredByCaller)}; expected ${EXPECTED_ASSIGNED_BY} and false`,
      };
    },
  );

const checkReasonCodes = (readings: readonly FixtureReading[]): CheckResult =>
  assertOverScored(
    'REASON_CODES',
    'the verdict carries the reason codes the fixture expects',
    'Req 17.3',
    readings,
    ({ call, observation }) => {
      const expected = call.fixture.expect.reasonCodesInclude;
      const actual = observation.reasonCodes;

      if (expected.length === 0) {
        return {
          status: 'SKIP',
          line: `this fixture asserts no reason code; the verdict carried ${actual.length === 0 ? 'none' : actual.join(', ')}`,
        };
      }

      const absent = expected.filter((code) => !actual.includes(code));

      return absent.length === 0
        ? { status: 'PASS', line: `carries ${expected.join(', ')} (all: ${actual.join(', ')})` }
        : {
            status: 'FAIL',
            line: `expected ${absent.join(', ')}; the verdict carried ${actual.length === 0 ? 'no reason codes' : actual.join(', ')}`,
          };
    },
  );

const checkMcpSurface = (readings: readonly FixtureReading[]): CheckResult =>
  assertOverScored(
    'MCP_SURFACE',
    `the Verdict records surface ${EXPECTED_SURFACE}, which selected the budget`,
    'Req 17.6, 11.1',
    readings,
    ({ observation }) => {
      const recorded = observation.verdictSurface;

      if (recorded === EXPECTED_SURFACE) {
        return {
          status: 'PASS',
          line: `verdict.surface is ${recorded}${observation.budgetMs === null ? '' : `, envelope budgetMs ${observation.budgetMs}`}`,
        };
      }
      if (recorded === null) {
        return { status: 'FAIL', line: 'the response carried no verdict.surface' };
      }

      return {
        status: 'WARN',
        line: `verdict.surface is ${recorded}, not ${EXPECTED_SURFACE}. The surface comes from the channel the platform reported, never from the payload, so this is the same unconfirmed module-key reading the ENVELOPE check describes — the budget applied was the action budget, which is the same min(actionBudgetMs, decisionBudgetMs) value`,
      };
    },
  );

const checkNoAgentCoverage = (readings: readonly FixtureReading[]): CheckResult =>
  assertOverScored(
    'NO_AGENT_COVERAGE',
    'no client-supplied coverage assessment reached the verdict',
    'Req 17.2',
    readings,
    ({ observation }) => {
      if (!observation.agentSuppliedCoveragePresent) {
        return {
          status: 'FAIL',
          line: 'agentSuppliedCoverage is absent from the response; it is declared as always present and always null, so a client cannot tell whether the app graded the change itself',
        };
      }

      return observation.agentSuppliedCoverageNull
        ? { status: 'PASS', line: 'agentSuppliedCoverage is null — the app graded this change itself' }
        : {
            status: 'FAIL',
            line: 'agentSuppliedCoverage is not null: something the client sent reached the coverage assessment',
          };
    },
  );

/* -------------------------------------------------------------------------- */
/* The report                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Turns the facts into the report, and the report into an exit code.
 *
 * `ok` needs two things, not one: no check failed **and** the run was conclusive. A run whose token
 * had expired fails nothing — every assertion is skipped for want of a verdict — and must not read
 * as a verification. `conclusive` is what says so.
 */
export const evaluateMcpPreflight = (
  facts: McpPreflightFacts,
  options: McpPreflightOptions,
  scoreToolName: string,
): McpPreflightReport => {
  const readings = readFixtureCalls(facts.calls);

  const checks: readonly CheckResult[] = [
    checkToolInventory(options.manifestTools, facts.toolNames, facts.toolListError),
    checkFixtureInputs(options.manifestTools, facts.calls, scoreToolName),
    checkToolCalls(readings, options),
    checkEnvelope(readings, options),
    checkVerdictAction(readings),
    checkPreflightRecord(readings),
    checkAgentAuthorship(readings),
    checkAppAssigned(readings),
    checkReasonCodes(readings),
    checkMcpSurface(readings),
    checkNoAgentCoverage(readings),
  ];

  const envelope = summarizeEnvelopes(readings);
  const notes: string[] = [];

  const manual = [
    ...new Set(facts.calls.flatMap((call) => call.fixture.manualSteps)),
  ];
  if (manual.length > 0) {
    notes.push(
      `Manual prerequisites named by the fixtures (no REST seed can write these, and each one changes a scene): ${manual.join('; ')}`,
    );
  }
  if (readings.some(({ observation }) => observation.authorship.agentOperator === 'UNRESOLVED')) {
    notes.push(
      'At least one verdict reported agentOperator UNRESOLVED: the calling account is registered as an agent account in this installation, so the decision chain applied the agent containment floor rather than reading a human operator (Req 4.4).',
    );
  }

  const conclusive = options.toolListOnly ? facts.toolNames !== null : scored(readings).length > 0;

  if (!conclusive) {
    notes.push(
      options.toolListOnly
        ? 'Inconclusive: the tool list could not be read, so nothing was verified.'
        : 'Inconclusive: no tool call produced a verdict, so the Req 17.2-17.6 assertions were not made. Nothing here is evidence either way.',
    );
  }

  return {
    checks,
    envelope,
    notes,
    conclusive,
    ok: conclusive && !checks.some((check) => check.status === 'FAIL'),
  };
};
