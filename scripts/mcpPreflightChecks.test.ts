/**
 * Reading a tool result, and the Req 17.1-17.6 assertions over it (spec task 35.2).
 *
 * Everything here is stated as data: a server exposing the four tools, a server exposing a fifth, a
 * pre-flight envelope, a plain action envelope, a refusal, an answer that is neither. No client, no
 * transport, no network — which is the point of keeping the checks pure.
 *
 * The fixtures come from `seed/plan.ts` and `seed/fixtures.ts` rather than from literals, so a
 * scenario whose expected action or reason code changes in the seed changes what these tests
 * replay. The tool inventory comes from the real `manifest.yml` for the same reason.
 *
 * Two assertions deserve naming up front, because they are the ones that could have been written
 * wrong in a way that still passed:
 *
 * - **An extra tool fails.** A check that only asserted the four were *present* would pass against
 *   a server exposing a fifth, which is a capability nobody reviewed.
 * - **A plain action envelope warns, and does not fail.** That shape is correct app behaviour under
 *   the unconfirmed module-key reading at `src/container.ts`; failing on it would report a working
 *   app as broken and bury the observation the task exists to make.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { PreflightFixture } from '../seed/fixtures';
import { buildPreflightFixtures } from '../seed/fixtures';
import { buildSeedPlan } from '../seed/plan';
import type { ManifestTool } from './mcpManifest';
import { readMcpManifest } from './mcpManifest';
import type { CheckId, CheckStatus, FixtureCall, McpPreflightOptions } from './mcpPreflightChecks';
import {
  EXPECTED_ASSIGNED_BY,
  EXPECTED_AUTHORSHIP,
  EXPECTED_RECORD_KIND,
  EXPECTED_SURFACE,
  MCP_ENVELOPE_HEAD_FIELDS,
  MCP_PREFLIGHT_RESULT_FIELDS,
  checkToolInventory,
  detectEnvelope,
  evaluateMcpPreflight,
  fixtureArguments,
  parsePreflightFixture,
  readFixtureCalls,
  readObservation,
  summarizeEnvelopes,
} from './mcpPreflightChecks';

const repoRoot = resolve(__dirname, '..');
const read = (relativePath: string): string =>
  readFileSync(resolve(repoRoot, relativePath), 'utf8');

/* -------------------------------------------------------------------------- */
/* The manifest tools and the seed fixtures, as the real thing                */
/* -------------------------------------------------------------------------- */

const manifestParse = readMcpManifest(read('manifest.yml'));
if (!manifestParse.ok) {
  throw new Error(`manifest.yml is unreadable: ${manifestParse.errors.join('; ')}`);
}
const manifestTools: readonly ManifestTool[] = manifestParse.facts.tools;
const toolNames = manifestTools.map((tool) => tool.name);
const SCORE_TOOL = 'score_change_drift';

const plan = buildSeedPlan();
const seededKeys = Object.fromEntries(
  plan.scenarios.map((scenario, index) => [scenario.workItemMarker, `IDG-${index + 2}`]),
);
const planned = buildPreflightFixtures(plan, seededKeys).planned;

const fixtureFor = (scenario: string): PreflightFixture => {
  const found = planned.find((item) => item.fixture.scenario === scenario);
  if (found === undefined) {
    throw new Error(`no seed fixture for ${scenario}`);
  }

  return found.fixture;
};

/** Scene 2: an ASK the fixture asserts outright. */
const askFixture = fixtureFor('agent-scope-creep');
/** Scene 3: a BLOCK that also asserts a reason code. */
const blockFixture = fixtureFor('protected-area');

const VERDICT_ID = '7c41e0a9-2b65-4d18-9f03-5ae8c71d6b24';
const OPERATOR = '5f8a21c7d0b3e94a16session';

/* -------------------------------------------------------------------------- */
/* Envelope builders                                                          */
/* -------------------------------------------------------------------------- */

interface Shape {
  readonly action?: string;
  readonly reasonCodes?: readonly string[];
  readonly preflight?: boolean;
  readonly recordKind?: string;
  readonly recordPreflight?: boolean;
  readonly persisted?: boolean;
  readonly authorshipType?: string;
  readonly agentOperator?: string | null;
  readonly assignedBy?: string;
  readonly declaredByCaller?: boolean;
  readonly surface?: string;
  readonly coverage?: 'NULL' | 'ABSENT' | 'SET';
}

const verdictOf = (fixture: PreflightFixture, shape: Shape): Record<string, unknown> => ({
  id: VERDICT_ID,
  action: shape.action ?? (fixture.expect.action === 'ANY' ? 'ASK' : fixture.expect.action),
  driftScore: 0.52,
  componentScores: {},
  matchedRules: [],
  reasonCodes: shape.reasonCodes ?? fixture.expect.reasonCodesInclude,
  decidingRule: 'THRESHOLD',
  contractVersion: 4,
  contractHash: 'c0ffee',
  changeSetHash: 'deadbeef',
  configVersion: 1,
  authorshipType: shape.authorshipType ?? EXPECTED_AUTHORSHIP,
  preflight: shape.preflight ?? true,
  coverageProvider: 'STUB',
  surface: shape.surface ?? EXPECTED_SURFACE,
  createdAt: '2026-12-02T09:20:31.004Z',
});

const changeSetOf = (fixture: PreflightFixture, shape: Shape): Record<string, unknown> => ({
  changeSetHash: 'deadbeef',
  workItemKey: fixture.input.workItemKey,
  changedPaths: [...fixture.inScopePaths, ...fixture.outOfScopePaths],
  changedPathTotal: fixture.inScopePaths.length + fixture.outOfScopePaths.length,
  changedPathsTruncated: false,
  diffSummary: fixture.input.changeSummary,
  authorshipType: shape.authorshipType ?? EXPECTED_AUTHORSHIP,
  agentOperator: shape.agentOperator === undefined ? OPERATOR : shape.agentOperator,
  source: 'PREFLIGHT',
});

const coverageEntry = (shape: Shape): Record<string, unknown> => {
  const mode = shape.coverage ?? 'NULL';

  if (mode === 'ABSENT') return {};

  return { agentSuppliedCoverage: mode === 'NULL' ? null : { criteria: [] } };
};

/** The Req 17.3 pre-flight envelope, as `src/surfaces/actions/mcpResponse.ts` shapes it. */
const mcpEnvelope = (fixture: PreflightFixture, shape: Shape = {}): Record<string, unknown> => {
  const verdict = verdictOf(fixture, shape);

  return {
    tool: SCORE_TOOL,
    toolKey: 'score-change-drift',
    envelopeVersion: 1,
    mcpModule: 'idg-mcp',
    surface: EXPECTED_SURFACE,
    budgetMs: 12_000,
    ok: true,
    outcome: 'OK',
    result: {
      decision: verdict['action'],
      nextStep: 'Pause. Show this rationale to the human you are working for.',
      driftScore: 0.52,
      reasonCodes: verdict['reasonCodes'],
      decidingRule: 'THRESHOLD',
      verdict,
      components: [],
      outOfScopePaths: fixture.outOfScopePaths,
      outOfScopePathTotal: fixture.outOfScopePaths.length,
      unaddressedCriteria: [],
      unaddressedCriteriaTotal: 0,
      partialCriteria: [],
      partialCriteriaTotal: 0,
      suggestions: [],
      explanation: { template: 'ASK — …', narrative: null, citations: [] },
      preflight: shape.preflight ?? true,
      decisionRecord: {
        id: VERDICT_ID,
        kind: shape.recordKind ?? EXPECTED_RECORD_KIND,
        preflight: shape.recordPreflight ?? shape.preflight ?? true,
        persisted: shape.persisted ?? true,
      },
      authorship: {
        type: shape.authorshipType ?? EXPECTED_AUTHORSHIP,
        agentOperator: shape.agentOperator === undefined ? OPERATOR : shape.agentOperator,
        assignedBy: shape.assignedBy ?? EXPECTED_ASSIGNED_BY,
        declaredByCaller: shape.declaredByCaller ?? false,
      },
      changeSet: changeSetOf(fixture, shape),
      contract: { workItemKey: fixture.input.workItemKey, version: 4, status: 'OK' },
      partialContextWarning: null,
      partialContextCategories: [],
      ...coverageEntry(shape),
      degraded: {
        budgetExceeded: false,
        engineError: false,
        scoreUnavailable: false,
        persisted: shape.persisted ?? true,
      },
    },
  };
};

/** The plain action envelope: `{ ok, data }` holding a `ScoreView`. */
const plainEnvelope = (fixture: PreflightFixture, shape: Shape = {}): Record<string, unknown> => {
  const verdict = verdictOf(fixture, { surface: 'ACTION', ...shape });

  return {
    ok: true,
    data: {
      verdict,
      components: [],
      reasonCodes: verdict['reasonCodes'],
      explanation: { template: 'ASK — …', citations: [], suggestions: [] },
      changeSet: changeSetOf(fixture, shape),
      contract: { workItemKey: fixture.input.workItemKey, version: 4, status: 'OK' },
      preflight: shape.preflight ?? true,
      partialContextWarning: null,
      ...coverageEntry(shape),
      degraded: {
        budgetExceeded: false,
        engineError: false,
        scoreUnavailable: false,
        persisted: shape.persisted ?? true,
      },
    },
  };
};

const mcpRefusal = (outcome: string, code: string): Record<string, unknown> => ({
  tool: SCORE_TOOL,
  toolKey: 'score-change-drift',
  envelopeVersion: 1,
  mcpModule: 'idg-mcp',
  surface: EXPECTED_SURFACE,
  budgetMs: 12_000,
  ok: false,
  outcome,
  ...(outcome === 'DENIED' ? { denial: code } : {}),
  ...(outcome === 'REFUSED' ? { refusal: code } : {}),
  ...(outcome === 'FAILED' ? { failure: code, fields: [{ field: 'workItemKey', message: 'bad' }] } : {}),
  message: 'the app said no',
  detail: null,
});

/* -------------------------------------------------------------------------- */
/* Facts builders                                                             */
/* -------------------------------------------------------------------------- */

const callOf = (
  fixture: PreflightFixture,
  raw: unknown,
  extra: Partial<FixtureCall> = {},
): FixtureCall => ({
  fileName: `0x-${fixture.scenario}.json`,
  fixture,
  raw,
  error: null,
  rawText: null,
  ...extra,
});

const OPTIONS: McpPreflightOptions = {
  manifestTools,
  toolListOnly: false,
  fixtureDirectory: '/repo/seed/preflight',
};

const evaluate = (
  calls: readonly FixtureCall[],
  options: Partial<McpPreflightOptions> = {},
  names: readonly string[] | null = toolNames,
): ReturnType<typeof evaluateMcpPreflight> =>
  evaluateMcpPreflight(
    { toolNames: names, toolListError: names === null ? 'connection reset' : null, calls },
    { ...OPTIONS, ...options },
    SCORE_TOOL,
  );

const statusOf = (
  report: ReturnType<typeof evaluateMcpPreflight>,
  id: CheckId,
): CheckStatus => {
  const check = report.checks.find((candidate) => candidate.id === id);
  if (check === undefined) {
    throw new Error(`no check ${id}`);
  }

  return check.status;
};

const linesOf = (report: ReturnType<typeof evaluateMcpPreflight>, id: CheckId): string =>
  (report.checks.find((candidate) => candidate.id === id)?.lines ?? []).join(' | ');

/* -------------------------------------------------------------------------- */
/* The mirrored field names                                                   */
/* -------------------------------------------------------------------------- */

describe('the mirrored envelope field names', () => {
  const source = read('src/surfaces/actions/mcpResponse.ts');

  it('are the fields the app declares on every MCP response', () => {
    // `scripts/` may not import `src/surfaces/`, so these names are copies. Held to the source as
    // text: a rename there fails here rather than turning the detector into a detector of nothing.
    for (const field of MCP_ENVELOPE_HEAD_FIELDS) {
      expect(source, field).toMatch(new RegExp(`readonly ${field}[?]?:`));
    }
    for (const field of MCP_PREFLIGHT_RESULT_FIELDS) {
      expect(source, field).toMatch(new RegExp(`readonly ${field}[?]?:`));
    }
  });

  it('are the literal values the app writes into them', () => {
    expect(source).toContain(`MCP_SURFACE = '${EXPECTED_SURFACE}'`);
    expect(source).toContain(`kind: '${EXPECTED_RECORD_KIND}' as const`);
    expect(source).toContain(`assignedBy: '${EXPECTED_ASSIGNED_BY}' as const`);
    expect(source).toContain('declaredByCaller: false as const');
    expect(source).toContain('agentSuppliedCoverage: null');
  });

  it('describes the authorship the app assigns a request on this surface', () => {
    // Req 17.2: never HUMAN on this surface, whatever the client claims.
    expect(EXPECTED_AUTHORSHIP).toBe('AGENT');
    expect(read('seed/fixtures.ts')).toContain(`readonly authorshipType: '${EXPECTED_AUTHORSHIP}'`);
  });
});

/* -------------------------------------------------------------------------- */
/* The tool inventory (Req 17.1)                                              */
/* -------------------------------------------------------------------------- */

describe('checkToolInventory (Req 17.1)', () => {
  it('passes when the server exposes exactly the manifest tools, in any order', () => {
    const shuffled = [...toolNames].reverse();
    const check = checkToolInventory(manifestTools, shuffled, null);

    expect(check.status).toBe('PASS');
    expect(check.lines.join(' ')).toContain(`the server exposes ${shuffled.length}`);
  });

  it('fails on an extra tool and names it', () => {
    // An undeclared tool is a capability no reviewer saw, reachable by every consented client. A
    // check that only asserted presence would pass here.
    const check = checkToolInventory(manifestTools, [...toolNames, 'approve_verdict'], null);

    expect(check.status).toBe('FAIL');
    expect(check.lines.join(' ')).toContain("EXTRA tool 'approve_verdict'");
  });

  it('fails on a missing tool and names it', () => {
    const check = checkToolInventory(manifestTools, toolNames.slice(1), null);

    expect(check.status).toBe('FAIL');
    expect(check.lines.join(' ')).toContain(`MISSING tool '${toolNames[0] ?? ''}'`);
  });

  it('fails on a duplicated tool name', () => {
    const check = checkToolInventory(manifestTools, [...toolNames, SCORE_TOOL], null);

    expect(check.status).toBe('FAIL');
    expect(check.lines.join(' ')).toContain(`DUPLICATE tool name '${SCORE_TOOL}'`);
  });

  it('fails when tools/list did not answer, and still prints what was expected', () => {
    const check = checkToolInventory(manifestTools, null, 'McpError: Unauthorized');

    expect(check.status).toBe('FAIL');
    expect(check.lines.join(' ')).toContain('McpError: Unauthorized');
    expect(check.lines.join(' ')).toContain(SCORE_TOOL);
  });

  it('fails on an empty tool list rather than reading it as nothing to check', () => {
    expect(checkToolInventory(manifestTools, [], null).status).toBe('FAIL');
  });
});

/* -------------------------------------------------------------------------- */
/* Envelope detection                                                         */
/* -------------------------------------------------------------------------- */

describe('detectEnvelope and readObservation', () => {
  it('recognises the MCP pre-flight envelope and reads its head', () => {
    const observation = readObservation(mcpEnvelope(askFixture));

    expect(observation.shape).toBe('MCP_PREFLIGHT');
    expect(observation.mcpModule).toBe('idg-mcp');
    expect(observation.envelopeVersion).toBe(1);
    expect(observation.budgetMs).toBe(12_000);
    expect(observation.envelopeSurface).toBe(EXPECTED_SURFACE);
    expect(observation.nextStep).not.toBeNull();
    expect(observation.decisionRecord.derived).toBe(false);
    expect(observation.authorship.derived).toBe(false);
    expect(observation.authorship.assignedBy).toBe(EXPECTED_ASSIGNED_BY);
  });

  it('recognises the plain action envelope and reads the same facts out of it', () => {
    const observation = readObservation(plainEnvelope(askFixture));

    expect(observation.shape).toBe('PLAIN_ACTION');
    expect(observation.mcpModule).toBeNull();
    expect(observation.decision).toBe('ASK');
    expect(observation.preflight).toBe(true);
    expect(observation.verdictSurface).toBe('ACTION');
    // Derived: the plain envelope has no decisionRecord or authorship object, so these were read
    // off data.verdict and data.changeSet, and the report says so.
    expect(observation.decisionRecord.derived).toBe(true);
    expect(observation.decisionRecord.kind).toBe(EXPECTED_RECORD_KIND);
    expect(observation.decisionRecord.preflight).toBe(true);
    expect(observation.authorship.derived).toBe(true);
    expect(observation.authorship.type).toBe(EXPECTED_AUTHORSHIP);
    expect(observation.authorship.agentOperator).toBe(OPERATOR);
    // Absent, not false: the two fields do not exist on this shape.
    expect(observation.authorship.assignedBy).toBeNull();
    expect(observation.authorship.declaredByCaller).toBeNull();
  });

  it('recognises each refusal shape and reports it in one vocabulary', () => {
    expect(detectEnvelope(mcpRefusal('DENIED', 'UNAUTHENTICATED'))).toBe('MCP_REFUSAL');

    const denied = readObservation(mcpRefusal('DENIED', 'UNAUTHENTICATED'));
    expect(denied.refusal).toEqual({
      outcome: 'DENIED',
      code: 'UNAUTHENTICATED',
      message: 'the app said no',
      fields: [],
    });
    expect(denied.decision).toBeNull();
    expect(denied.driftScore).toBeNull();

    const failed = readObservation(mcpRefusal('FAILED', 'INVALID_INPUT'));
    expect(failed.refusal?.fields).toEqual(['workItemKey']);

    const plain = readObservation({ ok: false, code: 'NOT_FOUND', message: 'nothing here' });
    expect(plain.shape).toBe('PLAIN_REFUSAL');
    expect(plain.refusal).toEqual({
      outcome: 'REFUSED',
      code: 'NOT_FOUND',
      message: 'nothing here',
      fields: [],
    });
  });

  it('carries no action or score on any refusal (Req 11.5)', () => {
    for (const raw of [
      mcpRefusal('DENIED', 'FORBIDDEN'),
      mcpRefusal('REFUSED', 'NOT_FOUND'),
      mcpRefusal('FAILED', 'ENGINE_ERROR'),
      { ok: false, code: 'ENGINE_ERROR', message: 'fault' },
    ]) {
      const observation = readObservation(raw);

      expect(observation.decision).toBeNull();
      expect(observation.driftScore).toBeNull();
      expect(observation.preflight).toBeNull();
    }
  });

  it('reports anything else as unreadable rather than guessing', () => {
    for (const raw of [null, undefined, 'ALLOW', 42, [], { ok: true }, { data: {} }]) {
      expect(detectEnvelope(raw), JSON.stringify(raw ?? null)).toBe('UNREADABLE');
    }
  });

  it('reads the MCP shape by its head, not by the absence of data', () => {
    // A future handler carrying both must still read as the MCP envelope.
    const both = { ...mcpEnvelope(askFixture), data: { verdict: {} } };

    expect(detectEnvelope(both)).toBe('MCP_PREFLIGHT');
  });
});

/* -------------------------------------------------------------------------- */
/* The whole report, on a correct server                                      */
/* -------------------------------------------------------------------------- */

describe('evaluateMcpPreflight on a correct server', () => {
  it('passes every assertion for every seeded fixture over the MCP envelope', () => {
    const report = evaluate(planned.map((item) => callOf(item.fixture, mcpEnvelope(item.fixture))));

    expect(report.ok).toBe(true);
    expect(report.conclusive).toBe(true);
    expect(statusOf(report, 'TOOL_INVENTORY')).toBe('PASS');
    expect(statusOf(report, 'FIXTURE_INPUTS')).toBe('PASS');
    expect(statusOf(report, 'TOOL_CALL')).toBe('PASS');
    expect(statusOf(report, 'ENVELOPE')).toBe('PASS');
    expect(statusOf(report, 'VERDICT_ACTION')).toBe('PASS');
    expect(statusOf(report, 'PREFLIGHT_RECORD')).toBe('PASS');
    expect(statusOf(report, 'AGENT_AUTHORSHIP')).toBe('PASS');
    expect(statusOf(report, 'APP_ASSIGNED')).toBe('PASS');
    expect(statusOf(report, 'MCP_SURFACE')).toBe('PASS');
    expect(statusOf(report, 'NO_AGENT_COVERAGE')).toBe('PASS');
  });

  it('reports the manual prerequisites the fixtures name', () => {
    const report = evaluate(planned.map((item) => callOf(item.fixture, mcpEnvelope(item.fixture))));

    expect(report.notes.join(' ')).toContain('Manual prerequisites');
    expect(report.notes.join(' ')).toContain('protected-area glob');
  });

  it('asserts the reason codes a fixture names, and skips a fixture that names none', () => {
    const withCode = evaluate([callOf(blockFixture, mcpEnvelope(blockFixture))]);
    expect(statusOf(withCode, 'REASON_CODES')).toBe('PASS');
    expect(linesOf(withCode, 'REASON_CODES')).toContain('PROTECTED_AREA');

    const withoutCode = evaluate([callOf(askFixture, mcpEnvelope(askFixture))]);
    expect(statusOf(withoutCode, 'REASON_CODES')).toBe('SKIP');
  });

  it('accepts any action for a fixture whose scene is about the reason code', () => {
    const partial = fixtureFor('partial-context');
    expect(partial.expect.action).toBe('ANY');

    const report = evaluate([callOf(partial, mcpEnvelope(partial, { action: 'BLOCK' }))]);

    expect(statusOf(report, 'VERDICT_ACTION')).toBe('PASS');
    expect(linesOf(report, 'VERDICT_ACTION')).toContain('asserts no action');
  });
});

/* -------------------------------------------------------------------------- */
/* The plain envelope is a finding, not a failure                             */
/* -------------------------------------------------------------------------- */

describe('the plain action envelope (the open question at src/container.ts)', () => {
  it('warns, keeps the run green, and says what was learned', () => {
    const report = evaluate(planned.map((item) => callOf(item.fixture, plainEnvelope(item.fixture))));

    expect(report.ok).toBe(true);
    expect(report.conclusive).toBe(true);
    expect(statusOf(report, 'ENVELOPE')).toBe('WARN');
    expect(linesOf(report, 'ENVELOPE')).toContain('plain action envelope');
    expect(linesOf(report, 'ENVELOPE')).toContain('not a failure');
  });

  it('still asserts the verdict, the PREFLIGHT record, and AGENT authorship', () => {
    const report = evaluate([callOf(askFixture, plainEnvelope(askFixture))]);

    expect(statusOf(report, 'VERDICT_ACTION')).toBe('PASS');
    expect(statusOf(report, 'PREFLIGHT_RECORD')).toBe('PASS');
    expect(statusOf(report, 'AGENT_AUTHORSHIP')).toBe('PASS');
    expect(statusOf(report, 'NO_AGENT_COVERAGE')).toBe('PASS');
    expect(linesOf(report, 'PREFLIGHT_RECORD')).toContain('read from data.verdict');
  });

  it('skips the two assertions that shape does not carry, with the reason', () => {
    const report = evaluate([callOf(askFixture, plainEnvelope(askFixture))]);

    expect(statusOf(report, 'APP_ASSIGNED')).toBe('SKIP');
    expect(linesOf(report, 'APP_ASSIGNED')).toContain('no authorship.assignedBy');
  });

  it('warns on the recorded surface rather than failing, and says why', () => {
    const report = evaluate([callOf(askFixture, plainEnvelope(askFixture))]);

    expect(statusOf(report, 'MCP_SURFACE')).toBe('WARN');
    expect(linesOf(report, 'MCP_SURFACE')).toContain('ACTION');
    expect(linesOf(report, 'MCP_SURFACE')).toContain('never from the payload');
  });

  it('concludes which envelope the platform selected, in one sentence', () => {
    const mcp = summarizeEnvelopes(
      readFixtureCalls([callOf(askFixture, mcpEnvelope(askFixture))]),
    );
    expect(mcp.reading).toBe('MCP_ENVELOPE');
    expect(mcp.conclusion).toContain('can be closed as confirmed');

    const plain = summarizeEnvelopes(
      readFixtureCalls([callOf(askFixture, plainEnvelope(askFixture))]),
    );
    expect(plain.reading).toBe('PLAIN_ENVELOPE');
    expect(plain.conclusion).toContain('falls through to ACTION');

    const mixed = summarizeEnvelopes(
      readFixtureCalls([
        callOf(askFixture, mcpEnvelope(askFixture)),
        callOf(blockFixture, plainEnvelope(blockFixture)),
      ]),
    );
    expect(mixed.reading).toBe('MIXED');
    expect(mixed.conclusion).toContain('inconsistently');

    const none = summarizeEnvelopes(
      readFixtureCalls([callOf(askFixture, mcpRefusal('DENIED', 'UNAUTHENTICATED'))]),
    );
    expect(none.reading).toBe('UNDETERMINED');
    expect(none.counts.MCP_REFUSAL).toBe(1);
  });
});

/* -------------------------------------------------------------------------- */
/* Failures                                                                   */
/* -------------------------------------------------------------------------- */

describe('evaluateMcpPreflight failures', () => {
  it('fails on the wrong verdict and names what the scene needed', () => {
    const report = evaluate([callOf(blockFixture, mcpEnvelope(blockFixture, { action: 'ASK' }))]);

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'VERDICT_ACTION')).toBe('FAIL');
    expect(linesOf(report, 'VERDICT_ACTION')).toContain('expected BLOCK, got ASK');
    expect(linesOf(report, 'VERDICT_ACTION')).toContain('manual prerequisite');
  });

  it('fails when the Decision_Record is not marked PREFLIGHT (Req 17.4)', () => {
    const report = evaluate([
      callOf(askFixture, mcpEnvelope(askFixture, { recordPreflight: false })),
    ]);

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'PREFLIGHT_RECORD')).toBe('FAIL');
    expect(linesOf(report, 'PREFLIGHT_RECORD')).toContain('not marked PREFLIGHT');
  });

  it('fails when the record is not a VERDICT record', () => {
    const report = evaluate([
      callOf(askFixture, mcpEnvelope(askFixture, { recordKind: 'CONFIG_CHANGE' })),
    ]);

    expect(statusOf(report, 'PREFLIGHT_RECORD')).toBe('FAIL');
    expect(linesOf(report, 'PREFLIGHT_RECORD')).toContain('CONFIG_CHANGE');
  });

  it('warns when the record did not reach storage, since the verdict still stands', () => {
    const report = evaluate([callOf(askFixture, mcpEnvelope(askFixture, { persisted: false }))]);

    expect(statusOf(report, 'PREFLIGHT_RECORD')).toBe('WARN');
    expect(linesOf(report, 'PREFLIGHT_RECORD')).toContain('persisted: false');
    expect(report.ok).toBe(true);
  });

  it('fails on HUMAN authorship, which this surface must never produce (Req 17.2)', () => {
    const report = evaluate([
      callOf(askFixture, mcpEnvelope(askFixture, { authorshipType: 'HUMAN' })),
    ]);

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'AGENT_AUTHORSHIP')).toBe('FAIL');
    expect(linesOf(report, 'AGENT_AUTHORSHIP')).toContain('containment rules did not run');
  });

  it('warns on MIXED authorship, which is treated as strictly as AGENT', () => {
    const report = evaluate([
      callOf(askFixture, mcpEnvelope(askFixture, { authorshipType: 'MIXED' })),
    ]);

    expect(statusOf(report, 'AGENT_AUTHORSHIP')).toBe('WARN');
    expect(report.ok).toBe(true);
  });

  it('reports an UNRESOLVED operator as the agent containment reading (Req 4.4)', () => {
    const report = evaluate([
      callOf(askFixture, mcpEnvelope(askFixture, { agentOperator: 'UNRESOLVED' })),
    ]);

    expect(statusOf(report, 'AGENT_AUTHORSHIP')).toBe('PASS');
    expect(report.notes.join(' ')).toContain('registered as an agent account');
  });

  it('fails when the app did not claim to have assigned the authorship (Req 17.2)', () => {
    const report = evaluate([
      callOf(askFixture, mcpEnvelope(askFixture, { declaredByCaller: true })),
    ]);

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'APP_ASSIGNED')).toBe('FAIL');
  });

  it('fails on a missing expected reason code', () => {
    const report = evaluate([
      callOf(blockFixture, mcpEnvelope(blockFixture, { reasonCodes: [] })),
    ]);

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'REASON_CODES')).toBe('FAIL');
    expect(linesOf(report, 'REASON_CODES')).toContain('PROTECTED_AREA');
  });

  it('fails when agentSuppliedCoverage is absent or not null', () => {
    const absent = evaluate([callOf(askFixture, mcpEnvelope(askFixture, { coverage: 'ABSENT' }))]);
    expect(statusOf(absent, 'NO_AGENT_COVERAGE')).toBe('FAIL');
    expect(linesOf(absent, 'NO_AGENT_COVERAGE')).toContain('absent');

    const set = evaluate([callOf(askFixture, mcpEnvelope(askFixture, { coverage: 'SET' }))]);
    expect(statusOf(set, 'NO_AGENT_COVERAGE')).toBe('FAIL');
    expect(linesOf(set, 'NO_AGENT_COVERAGE')).toContain('reached the coverage assessment');
  });

  it('fails on an unreadable answer and quotes what arrived', () => {
    const report = evaluate([
      callOf(askFixture, null, { rawText: 'I think your change looks fine!' }),
    ]);

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'TOOL_CALL')).toBe('FAIL');
    expect(linesOf(report, 'TOOL_CALL')).toContain('I think your change looks fine!');
    expect(statusOf(report, 'VERDICT_ACTION')).toBe('SKIP');
  });

  it('fails on a transport error for one fixture without touching the others', () => {
    const report = evaluate([
      callOf(askFixture, null, { error: 'TypeError: fetch failed' }),
      callOf(blockFixture, mcpEnvelope(blockFixture)),
    ]);

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'TOOL_CALL')).toBe('FAIL');
    expect(linesOf(report, 'TOOL_CALL')).toContain('fetch failed');
    // The fixture that did answer is still asserted.
    expect(statusOf(report, 'VERDICT_ACTION')).toBe('PASS');
  });

  it('fails on a NOT_FOUND, because the replay could not be made', () => {
    const report = evaluate([callOf(askFixture, mcpRefusal('REFUSED', 'NOT_FOUND'))]);

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'TOOL_CALL')).toBe('FAIL');
    expect(linesOf(report, 'TOOL_CALL')).toContain('NOT_FOUND');
  });

  it('fails a fixture sending an argument the manifest does not declare', () => {
    // Stated from the manifest side: a tool that declared only `workItemKey` would drop the paths
    // silently, because the input schemas are whitelists. The fixture would then assert a verdict
    // reached from less than it believes it sent.
    const report = evaluateMcpPreflight(
      {
        toolNames,
        toolListError: null,
        calls: [callOf(askFixture, mcpEnvelope(askFixture))],
      },
      {
        ...OPTIONS,
        manifestTools: [{ key: 'score-change-drift', name: SCORE_TOOL, inputs: ['workItemKey'] }],
      },
      SCORE_TOOL,
    );

    expect(report.ok).toBe(false);
    expect(statusOf(report, 'FIXTURE_INPUTS')).toBe('FAIL');
    expect(linesOf(report, 'FIXTURE_INPUTS')).toContain('changedPaths');
  });
});

/* -------------------------------------------------------------------------- */
/* Inconclusive runs                                                          */
/* -------------------------------------------------------------------------- */

describe('runs that prove nothing', () => {
  it('warns on an expired session and reports the run inconclusive, not passing', () => {
    // UNAUTHENTICATED is about the token, not the app — but a run where nothing produced a verdict
    // must not exit zero, or an expired token reads as a clean verification.
    const report = evaluate([callOf(askFixture, mcpRefusal('DENIED', 'UNAUTHENTICATED'))]);

    expect(statusOf(report, 'TOOL_CALL')).toBe('WARN');
    expect(report.conclusive).toBe(false);
    expect(report.ok).toBe(false);
    expect(report.notes.join(' ')).toContain('Inconclusive');
    expect(statusOf(report, 'AGENT_AUTHORSHIP')).toBe('SKIP');
  });

  it('names the seed run when there are no fixtures at all', () => {
    const report = evaluate([]);

    expect(report.conclusive).toBe(false);
    expect(linesOf(report, 'TOOL_CALL')).toContain('npm run seed');
    expect(linesOf(report, 'TOOL_CALL')).toContain('not committed');
  });

  it('is conclusive for --tool-list-only once the list was read', () => {
    const listed = evaluate([], { toolListOnly: true });
    expect(listed.conclusive).toBe(true);
    expect(listed.ok).toBe(true);
    expect(statusOf(listed, 'TOOL_CALL')).toBe('SKIP');
    expect(statusOf(listed, 'ENVELOPE')).toBe('SKIP');

    const unread = evaluate([], { toolListOnly: true }, null);
    expect(unread.conclusive).toBe(false);
    expect(unread.ok).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Fixture parsing                                                            */
/* -------------------------------------------------------------------------- */

describe('parsePreflightFixture', () => {
  it('round-trips every fixture the seed writes', () => {
    for (const item of planned) {
      const parsed = parsePreflightFixture(JSON.parse(JSON.stringify(item.fixture)));

      expect(parsed, item.fileName).not.toBeNull();
      expect(parsed, item.fileName).toEqual(item.fixture);
    }
  });

  it('sends the comma-separated string form the manifest declares', () => {
    const args = fixtureArguments(askFixture);

    expect(Object.keys(args)).toEqual(['workItemKey', 'changedPaths', 'changeSummary']);
    expect(typeof args['changedPaths']).toBe('string');
    expect(args['changedPaths']).toContain(',');
  });

  it('omits changeSummary when the fixture has none, rather than sending an empty string', () => {
    const args = fixtureArguments({ ...askFixture, input: { ...askFixture.input, changeSummary: '' } });

    expect(Object.keys(args)).toEqual(['workItemKey', 'changedPaths']);
  });

  it('rejects a file that is not a fixture rather than half-reading it', () => {
    for (const raw of [
      null,
      'a string',
      {},
      { scenario: 'x' },
      { scenario: 'x', input: {}, expect: { action: 'ASK' } },
      { scenario: 'x', input: { workItemKey: 'IDG-1' }, expect: { action: 'ASK' } },
      { scenario: 'x', input: { workItemKey: 'IDG-1', changedPaths: 'a.ts' }, expect: { action: 'MAYBE' } },
    ]) {
      expect(parsePreflightFixture(raw), JSON.stringify(raw ?? null)).toBeNull();
    }
  });

  it('reads AGENT authorship and preflight as facts of the shape, not of the file', () => {
    // A hand-edited fixture claiming HUMAN authorship cannot change what is asserted: the app
    // assigns authorship, and the fixture only records what to expect (Req 4.3, 17.2).
    const parsed = parsePreflightFixture({
      scenario: 'tampered',
      input: { workItemKey: 'IDG-9', changedPaths: 'a.ts' },
      expect: { action: 'ALLOW', preflight: false, authorshipType: 'HUMAN' },
    });

    expect(parsed?.expect.authorshipType).toBe('AGENT');
    expect(parsed?.expect.preflight).toBe(true);
  });
});
