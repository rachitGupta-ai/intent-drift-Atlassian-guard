/**
 * The smoke test's judgement, stated as data (spec task 35.1, Req 13.1, 13.2, 13.3, 13.6).
 *
 * `evaluateSmoke` is pure, so a seeded site, a site missing a property, and a site with a
 * duplicated comment are all just {@link SiteFacts} values here. No network and no site.
 *
 * One group of tests is of a different kind: the four artefact names in `decisionArtefacts.ts` are
 * copies of the app's own constants, because importing the modules that declare them would pull in
 * `@forge/*`. Those tests read the app's sources **as text** and assert the copies still match, so
 * a rename in the app fails here rather than silently turning every check above into a check of
 * nothing.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildSeedPlan } from '../seed/plan';
import {
  COMMENT_MARKER_PREFIX,
  DECISIONS_PROPERTY_KEY,
  DECISION_ENTRY_TITLE_PREFIX,
  DECISION_LOG_TITLE_PREFIX,
  collectAdfText,
  decisionEntryTitleFor,
  expectsComment,
  markerFor,
  markersIn,
  parseDecisionsProperty,
  recordIdFromEntryTitle,
} from './decisionArtefacts';
import type { CheckId, CheckStatus, SmokeOptions } from './smokeChecks';
import { evaluateSmoke } from './smokeChecks';
import type { CommentFacts, DecisionLogFacts, PropertyFacts, SiteFacts, WorkItemFacts } from './siteFacts';

const plan = buildSeedPlan();

const DEFAULT_OPTIONS: SmokeOptions = { noRovo: false, preflightFixtureCount: 6 };

/* -------------------------------------------------------------------------- */
/* Fact builders                                                              */
/* -------------------------------------------------------------------------- */

interface ScenarioInput {
  /** Record id → what the app recorded for it. */
  readonly records: readonly {
    readonly recordId: string;
    readonly kind?: string;
    readonly action?: string;
    readonly authorshipType?: string;
    readonly preflight?: boolean;
    readonly reasonCodes?: readonly string[];
  }[];
  /** How many comments carry each record's marker, when not the correct number. */
  readonly commentCounts?: Readonly<Record<string, number>>;
  readonly propertyOverride?: PropertyFacts;
  readonly commentsOverride?: CommentFacts;
  readonly resolution?: WorkItemFacts['resolution'];
}

/** A property document in the shape the app writes, from the record list. */
const propertyFactsFor = (input: ScenarioInput): PropertyFacts => {
  const value = {
    schema: 1,
    entries: input.records.map((record) => ({
      recordId: record.recordId,
      kind: record.kind ?? 'VERDICT',
      createdAt: '2025-01-01T00:00:00.000Z',
      ...(record.action === undefined ? {} : { action: record.action }),
      ...(record.authorshipType === undefined ? {} : { authorshipType: record.authorshipType }),
      ...(record.preflight === true ? { preflight: true } : {}),
      reasonCodes: record.reasonCodes ?? [],
    })),
  };
  const document = parseDecisionsProperty(value);
  if (document === null) {
    throw new Error('the test fixture is not a decisions document');
  }

  return { state: 'PRESENT', document };
};

/**
 * Comment bodies the way the app would leave them: one comment per record that earns one, each
 * carrying its marker, unless the test asks for a different count.
 */
const commentFactsFor = (input: ScenarioInput): CommentFacts => {
  const bodies: string[] = [];

  for (const record of input.records) {
    const entry = propertyFactsFor({ records: [record] }).document?.entries[0];
    const wanted = input.commentCounts?.[record.recordId];
    const count = wanted ?? (entry !== undefined && expectsComment(entry) ? 1 : 0);

    for (let index = 0; index < count; index += 1) {
      bodies.push(
        `Intent Drift Guard: ${record.action ?? record.kind ?? 'record'}. ${markerFor(record.recordId)}`,
      );
    }
  }

  return { read: true, bodies };
};

const workItemFacts = (
  scenarioIndex: number,
  input: ScenarioInput,
): WorkItemFacts => {
  const scenario = plan.scenarios[scenarioIndex];
  if (scenario === undefined) {
    throw new Error(`no scenario at index ${scenarioIndex}`);
  }

  return {
    scenario: scenario.id,
    scene: scenario.scene,
    title: scenario.title,
    marker: scenario.workItemMarker,
    resolution: input.resolution ?? 'LEDGER',
    key: `IDG-${scenarioIndex + 2}`,
    property: input.propertyOverride ?? propertyFactsFor(input),
    comments: input.commentsOverride ?? commentFactsFor(input),
  };
};

/** One record per scenario, each recording the action the walkthrough promises. */
const seededInputs = (): readonly ScenarioInput[] =>
  plan.scenarios.map((scenario, index) => ({
    records: [
      {
        recordId: `dr-000${index + 1}`,
        action: scenario.expectedAction === 'ANY' ? 'ASK' : scenario.expectedAction,
        authorshipType: scenario.id === 'agent-scope-creep' ? 'AGENT' : 'HUMAN',
        preflight: scenario.id === 'agent-scope-creep',
        reasonCodes: scenario.expectedReasonCodes,
      },
    ],
  }));

const decisionLogFor = (workItems: readonly WorkItemFacts[]): DecisionLogFacts => {
  const entryCounts: Record<string, number> = {};

  for (const item of workItems) {
    for (const entry of item.property.document?.entries ?? []) {
      if (entry.action !== undefined) {
        entryCounts[entry.recordId] = 1;
      }
    }
  }

  return {
    state: 'FOUND',
    spaceKey: plan.spaceKey,
    pageTitle: `Intent Drift Guard Decision Log - ${plan.projectKey}`,
    pageId: '111',
    entryCounts,
    otherChildTitles: [],
    entriesElsewhere: [],
  };
};

const siteFacts = (
  inputs: readonly ScenarioInput[] = seededInputs(),
  log?: DecisionLogFacts,
): SiteFacts => {
  const workItems = inputs.map((input, index) => workItemFacts(index, input));

  return {
    siteBaseUrl: 'https://idg-demo.atlassian.net',
    projectKey: plan.projectKey,
    spaceKey: plan.spaceKey,
    ledgerRead: true,
    workItems,
    decisionLog: log ?? decisionLogFor(workItems),
    notes: [],
  };
};

const statusOf = (facts: SiteFacts, id: CheckId, options: SmokeOptions = DEFAULT_OPTIONS): CheckStatus => {
  const report = evaluateSmoke(facts, plan, options);
  const check = report.checks.find((candidate) => candidate.id === id);
  if (check === undefined) {
    throw new Error(`no check ${id}`);
  }

  return check.status;
};

const linesOf = (facts: SiteFacts, id: CheckId, options: SmokeOptions = DEFAULT_OPTIONS): string => {
  const report = evaluateSmoke(facts, plan, options);

  return (report.checks.find((candidate) => candidate.id === id)?.lines ?? []).join('\n');
};

/* -------------------------------------------------------------------------- */
/* A correctly seeded and exercised site                                      */
/* -------------------------------------------------------------------------- */

describe('a correctly seeded site', () => {
  it('passes every check it can make', () => {
    const report = evaluateSmoke(siteFacts(), plan, DEFAULT_OPTIONS);

    expect(report.ok).toBe(true);
    expect(report.checks.filter((check) => check.status === 'FAIL')).toEqual([]);
    for (const id of ['WORK_ITEMS', 'DECISIONS_PROPERTY', 'COMMENT_IDEMPOTENCE', 'DECISION_LOG'] as const) {
      expect(statusOf(siteFacts(), id), id).toBe('PASS');
    }
  });

  it('reports the manual prerequisites whether or not anything warned', () => {
    const report = evaluateSmoke(siteFacts(), plan, DEFAULT_OPTIONS);
    const printed = report.manualPrerequisites.join('\n');

    // All three are things no REST call can do, and two of them decide what a scene records.
    expect(printed).toContain('**/auth/**');
    expect(printed).toContain('restricted appendix');
    expect(printed).toContain(`second administrator on ${plan.projectKey}`);
  });

  it('counts an ALLOW as correctly having no comment', () => {
    // Req 13.2: an ALLOW is recorded, not announced. A check that wanted a comment on every
    // record would fail scene 1, and one that wanted none would never see a missing ASK comment.
    const aligned = siteFacts().workItems[0];
    expect(aligned?.comments.bodies).toEqual([]);
    expect(statusOf(siteFacts(), 'COMMENT_IDEMPOTENCE')).toBe('PASS');
  });
});

/* -------------------------------------------------------------------------- */
/* The decisions property (Req 13.1)                                          */
/* -------------------------------------------------------------------------- */

describe('the decisions property', () => {
  it('fails when a scenario work item has no property', () => {
    const inputs = [...seededInputs()];
    inputs[2] = {
      records: [],
      propertyOverride: { state: 'ABSENT', detail: 'no property on IDG-4' },
      commentsOverride: { read: true, bodies: [] },
    };

    const facts = siteFacts(inputs);

    expect(statusOf(facts, 'DECISIONS_PROPERTY')).toBe('FAIL');
    expect(evaluateSmoke(facts, plan, DEFAULT_OPTIONS).ok).toBe(false);
    expect(linesOf(facts, 'DECISIONS_PROPERTY')).toContain(DECISIONS_PROPERTY_KEY);
    expect(linesOf(facts, 'DECISIONS_PROPERTY')).toContain('Req 13.1');
  });

  it('fails when the property exists but holds no entries', () => {
    const inputs = [...seededInputs()];
    inputs[0] = { records: [] };

    expect(statusOf(siteFacts(inputs), 'DECISIONS_PROPERTY')).toBe('FAIL');
  });

  it('warns rather than fails when the property could not be read', () => {
    // A 403 does not show that the write-back did not happen, so it cannot be reported as a
    // missing property.
    const inputs = [...seededInputs()];
    inputs[1] = {
      records: [],
      propertyOverride: { state: 'UNREADABLE', detail: 'FORBIDDEN (403)' },
      commentsOverride: { read: true, bodies: [] },
    };

    const facts = siteFacts(inputs);

    expect(statusOf(facts, 'DECISIONS_PROPERTY')).toBe('WARN');
    expect(evaluateSmoke(facts, plan, DEFAULT_OPTIONS).ok).toBe(true);
    expect(linesOf(facts, 'DECISIONS_PROPERTY')).toContain('proves nothing either way');
  });

  it('fails and says to seed first when a work item is missing entirely', () => {
    const inputs = [...seededInputs()];
    inputs[4] = {
      records: [],
      resolution: 'MISSING',
      propertyOverride: { state: 'ABSENT', detail: 'the work item itself was not found' },
      commentsOverride: { read: false, bodies: [], detail: 'the work item itself was not found' },
    };

    const facts = siteFacts(inputs);

    expect(statusOf(facts, 'WORK_ITEMS')).toBe('FAIL');
    expect(linesOf(facts, 'WORK_ITEMS')).toContain('npm run seed');
    // Not failed twice for the same cause: the property check defers to the work-item check.
    expect(statusOf(facts, 'DECISIONS_PROPERTY')).not.toBe('FAIL');
  });
});

/* -------------------------------------------------------------------------- */
/* Comment idempotence (Req 13.2, 13.6)                                       */
/* -------------------------------------------------------------------------- */

describe('comment idempotence', () => {
  it('fails when a comment appears twice', () => {
    const inputs = [...seededInputs()];
    const scopeCreep = inputs[1];
    if (scopeCreep === undefined) throw new Error('no scope-creep scenario');

    // The ASK record's marker on two comments: a repeated write-back that did not dedupe.
    inputs[1] = { ...scopeCreep, commentCounts: { 'dr-0002': 2 } };

    const facts = siteFacts(inputs);

    expect(statusOf(facts, 'COMMENT_IDEMPOTENCE')).toBe('FAIL');
    expect(evaluateSmoke(facts, plan, DEFAULT_OPTIONS).ok).toBe(false);
    expect(linesOf(facts, 'COMMENT_IDEMPOTENCE')).toContain('2 comments carry idg:record:dr-0002');
    expect(linesOf(facts, 'COMMENT_IDEMPOTENCE')).toContain('Req 13.6');
  });

  it('fails when an ASK record has no comment at all', () => {
    const inputs = [...seededInputs()];
    const scopeCreep = inputs[1];
    if (scopeCreep === undefined) throw new Error('no scope-creep scenario');
    inputs[1] = { ...scopeCreep, commentCounts: { 'dr-0002': 0 } };

    const facts = siteFacts(inputs);

    expect(statusOf(facts, 'COMMENT_IDEMPOTENCE')).toBe('FAIL');
    expect(linesOf(facts, 'COMMENT_IDEMPOTENCE')).toContain('no comment carries idg:record:dr-0002');
  });

  it('fails when an ALLOW record was commented on anyway', () => {
    const inputs = [...seededInputs()];
    const aligned = inputs[0];
    if (aligned === undefined) throw new Error('no aligned scenario');
    inputs[0] = { ...aligned, commentCounts: { 'dr-0001': 1 } };

    const facts = siteFacts(inputs);

    expect(statusOf(facts, 'COMMENT_IDEMPOTENCE')).toBe('FAIL');
    expect(linesOf(facts, 'COMMENT_IDEMPOTENCE')).toContain('deliberately silent');
  });

  it('comments on an approval outcome, which carries no action of its own', () => {
    const inputs = [...seededInputs()];
    const crossTeam = inputs[3];
    if (crossTeam === undefined) throw new Error('no cross-team scenario');
    inputs[3] = {
      records: [
        ...crossTeam.records,
        { recordId: 'dr-0099', kind: 'APPROVAL_OUTCOME' },
      ],
    };

    const facts = siteFacts(inputs);

    expect(statusOf(facts, 'COMMENT_IDEMPOTENCE')).toBe('PASS');
    // No Decision_Log entry is expected for it: without a Verdict there is nothing to state.
    expect(statusOf(facts, 'DECISION_LOG')).toBe('PASS');
  });

  it('warns, and does not fail, when the comment list could not be read', () => {
    const inputs = [...seededInputs()];
    const protectedArea = inputs[2];
    if (protectedArea === undefined) throw new Error('no protected-area scenario');
    inputs[2] = {
      ...protectedArea,
      commentsOverride: { read: false, bodies: [], detail: 'FORBIDDEN (403)' },
    };

    const facts = siteFacts(inputs);

    expect(statusOf(facts, 'COMMENT_IDEMPOTENCE')).toBe('WARN');
    expect(evaluateSmoke(facts, plan, DEFAULT_OPTIONS).ok).toBe(true);
    expect(linesOf(facts, 'COMMENT_IDEMPOTENCE')).toContain('Not read as "no comment"');
  });
});

/* -------------------------------------------------------------------------- */
/* The Decision_Log (Req 13.3, 13.4, 13.6)                                    */
/* -------------------------------------------------------------------------- */

describe('the Decision_Log', () => {
  it('fails on a duplicated entry page', () => {
    const facts = siteFacts();
    const log = { ...facts.decisionLog, entryCounts: { ...facts.decisionLog.entryCounts, 'dr-0002': 2 } };

    expect(statusOf({ ...facts, decisionLog: log }, 'DECISION_LOG')).toBe('FAIL');
    expect(linesOf({ ...facts, decisionLog: log }, 'DECISION_LOG')).toContain('2 entry pages for record dr-0002');
  });

  it('fails when a verdict record has no entry', () => {
    const facts = siteFacts();
    const entryCounts = { ...facts.decisionLog.entryCounts };
    delete entryCounts['dr-0003'];

    const log = { ...facts.decisionLog, entryCounts };

    expect(statusOf({ ...facts, decisionLog: log }, 'DECISION_LOG')).toBe('FAIL');
    expect(linesOf({ ...facts, decisionLog: log }, 'DECISION_LOG')).toContain('no Decision_Log entry for record dr-0003');
  });

  it('skips, naming the reported gap, when the log page does not exist', () => {
    // The deployed app nominates no Decision_Log space, so this is the expected state of a real
    // demo site rather than a fault: the container reports it as DECISION_LOG_SPACE.
    const facts = siteFacts();
    const log: DecisionLogFacts = {
      ...facts.decisionLog,
      state: 'PAGE_ABSENT',
      entryCounts: {},
      detail: 'no page titled "Intent Drift Guard Decision Log - IDG" in space IDGDEMO',
    };

    expect(statusOf({ ...facts, decisionLog: log }, 'DECISION_LOG')).toBe('SKIP');
    expect(evaluateSmoke({ ...facts, decisionLog: log }, plan, DEFAULT_OPTIONS).ok).toBe(true);
    expect(linesOf({ ...facts, decisionLog: log }, 'DECISION_LOG')).toContain('DECISION_LOG_SPACE');
  });

  it('warns and names the space when entries turn up somewhere else', () => {
    const facts = siteFacts();
    const log: DecisionLogFacts = {
      ...facts.decisionLog,
      state: 'PAGE_ABSENT',
      entryCounts: {},
      entriesElsewhere: [{ title: decisionEntryTitleFor('dr-0001'), spaceKey: 'OTHER' }],
    };

    expect(statusOf({ ...facts, decisionLog: log }, 'DECISION_LOG')).toBe('WARN');
    expect(linesOf({ ...facts, decisionLog: log }, 'DECISION_LOG')).toContain('--space-key OTHER');
  });

  it('skips when Confluence is not on the site at all', () => {
    const facts = siteFacts();
    const log: DecisionLogFacts = {
      ...facts.decisionLog,
      state: 'CONFLUENCE_ABSENT',
      entryCounts: {},
      detail: 'PRODUCT_ABSENT',
    };

    expect(statusOf({ ...facts, decisionLog: log }, 'DECISION_LOG')).toBe('SKIP');
    expect(linesOf({ ...facts, decisionLog: log }, 'DECISION_LOG')).toContain('Jira-only install is supported');
  });
});

/* -------------------------------------------------------------------------- */
/* Manual prerequisites and the scenario expectations                         */
/* -------------------------------------------------------------------------- */

describe('scenario expectations and the manual steps behind them', () => {
  it('warns, rather than fails, when scene 3 records ASK because the glob is missing', () => {
    // The protected-area glob lives in Forge app storage; no REST seed can write it. Failing here
    // would report a working app as broken, so it warns and names the step.
    const inputs = [...seededInputs()];
    inputs[2] = {
      records: [{ recordId: 'dr-0003', action: 'ASK', authorshipType: 'HUMAN', reasonCodes: [] }],
    };

    const facts = siteFacts(inputs);
    const report = evaluateSmoke(facts, plan, DEFAULT_OPTIONS);

    expect(statusOf(facts, 'SCENARIO_ACTIONS')).toBe('WARN');
    expect(report.ok).toBe(true);
    expect(linesOf(facts, 'SCENARIO_ACTIONS')).toContain('expected BLOCK, recorded ASK');
    expect(report.manualPrerequisites.join('\n')).toContain('**/auth/**');
  });

  it('accepts any action on the partial-context scene, but wants its reason code', () => {
    const inputs = [...seededInputs()];
    inputs[4] = { records: [{ recordId: 'dr-0005', action: 'ALLOW', reasonCodes: [] }] };

    const facts = siteFacts(inputs);

    expect(statusOf(facts, 'SCENARIO_ACTIONS')).toBe('WARN');
    expect(linesOf(facts, 'SCENARIO_ACTIONS')).toContain('PARTIAL_CONTEXT');
  });
});

/* -------------------------------------------------------------------------- */
/* --no-rovo (spec task 35.3)                                                 */
/* -------------------------------------------------------------------------- */

describe('--no-rovo', () => {
  const humanOnly = (): SiteFacts => {
    const inputs = plan.scenarios.map((scenario, index) => ({
      records: [
        {
          recordId: `dr-000${index + 1}`,
          action: scenario.expectedAction === 'ANY' ? 'ASK' : scenario.expectedAction,
          authorshipType: 'HUMAN',
          reasonCodes: scenario.expectedReasonCodes,
        },
      ],
    }));

    return siteFacts(inputs);
  };

  it('passes on a human-only site, where the default run would warn', () => {
    const facts = humanOnly();

    expect(statusOf(facts, 'ROVO_RECORDS')).toBe('WARN');
    expect(statusOf(facts, 'ROVO_RECORDS', { noRovo: true, preflightFixtureCount: null })).toBe('PASS');

    const report = evaluateSmoke(facts, plan, { noRovo: true, preflightFixtureCount: null });
    expect(report.ok).toBe(true);
    expect(report.checks.filter((check) => check.status === 'FAIL')).toEqual([]);
  });

  it('reads a human-authored record as the panel having worked without Rovo', () => {
    const lines = linesOf(humanOnly(), 'ROVO_RECORDS', { noRovo: true, preflightFixtureCount: null });

    expect(lines).toContain('panel resolvers worked');
  });

  it('skips the pre-flight fixtures, which only the MCP check replays', () => {
    expect(
      statusOf(humanOnly(), 'PREFLIGHT_FIXTURES', { noRovo: true, preflightFixtureCount: null }),
    ).toBe('SKIP');
  });

  it('warns without failing when a Rovo site has no agent-authored record', () => {
    const facts = humanOnly();
    const report = evaluateSmoke(facts, plan, DEFAULT_OPTIONS);

    expect(report.ok).toBe(true);
    expect(linesOf(facts, 'ROVO_RECORDS')).toContain('--no-rovo');
  });
});

/* -------------------------------------------------------------------------- */
/* Pre-flight fixtures, which a fresh clone does not have                     */
/* -------------------------------------------------------------------------- */

describe('pre-flight fixtures', () => {
  it('explains their absence rather than treating it as a failure', () => {
    const facts = siteFacts();
    const options: SmokeOptions = { noRovo: false, preflightFixtureCount: null };

    expect(statusOf(facts, 'PREFLIGHT_FIXTURES', options)).toBe('WARN');
    expect(evaluateSmoke(facts, plan, options).ok).toBe(true);
    expect(linesOf(facts, 'PREFLIGHT_FIXTURES', options)).toContain('not committed');
  });

  it('passes when the whole set is there', () => {
    expect(
      statusOf(siteFacts(), 'PREFLIGHT_FIXTURES', {
        noRovo: false,
        preflightFixtureCount: plan.scenarios.length,
      }),
    ).toBe('PASS');
  });
});

/* -------------------------------------------------------------------------- */
/* Reading artefacts back                                                     */
/* -------------------------------------------------------------------------- */

describe('reading the artefacts back', () => {
  it('finds the marker in an ADF comment body, which is where the app puts it', () => {
    const body = {
      type: 'doc',
      version: 1,
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Intent Drift Guard: ASK.' }] },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: markerFor('dr-0007'), marks: [{ type: 'code' }] }],
        },
      ],
    };

    const text = collectAdfText(body);

    expect(text).toContain('Intent Drift Guard: ASK.');
    expect(text).toContain('idg:record:dr-0007');
    expect(markersIn(text)).toEqual(['dr-0007']);
  });

  it('survives a body that is not ADF at all', () => {
    expect(collectAdfText(undefined)).toBe('');
    expect(collectAdfText({ type: 'doc' })).toBe('');
    expect(collectAdfText('plain text body')).toBe('plain text body');
  });

  it('reads the record id out of an entry page title, and only out of an entry page title', () => {
    expect(recordIdFromEntryTitle(decisionEntryTitleFor('dr-0012'))).toBe('dr-0012');
    expect(recordIdFromEntryTitle(`  ${decisionEntryTitleFor('dr-0012')}  `)).toBe('dr-0012');
    expect(recordIdFromEntryTitle('Intent Drift Guard Decision Log - IDG')).toBeNull();
    expect(recordIdFromEntryTitle('Intent Drift Guard decision idg:record:')).toBeNull();
    expect(recordIdFromEntryTitle('Some other page')).toBeNull();
  });

  it('keeps a hand-edited property legible instead of crashing on it', () => {
    expect(parseDecisionsProperty(null)).toBeNull();
    expect(parseDecisionsProperty({ schema: 1 })).toBeNull();
    expect(parseDecisionsProperty('text')).toBeNull();

    const document = parseDecisionsProperty({
      schema: 1,
      entries: [
        { recordId: 'dr-1', action: 'ASK', kind: 'VERDICT' },
        { recordId: '', action: 'ASK' },
        'not an entry',
        { action: 'BLOCK' },
        { recordId: 'dr-2', action: 'NONSENSE', kind: 'WHAT', authorshipType: 'ROBOT' },
      ],
    });

    expect(document?.entries.map((entry) => entry.recordId)).toEqual(['dr-1', 'dr-2']);
    expect(document?.unreadableEntries).toBe(3);
    // An unrecognised vocabulary word is dropped, not carried through as though it meant something.
    expect(document?.entries[1]?.action).toBeUndefined();
    expect(document?.entries[1]?.kind).toBeUndefined();
    expect(document?.entries[1]?.authorshipType).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* The copied constants still match the app                                   */
/* -------------------------------------------------------------------------- */

describe('the artefact names this script mirrors', () => {
  const repoRoot = resolve(__dirname, '..');
  const read = (relativePath: string): string =>
    readFileSync(resolve(repoRoot, relativePath), 'utf8');

  it('matches the app, which cannot be imported here', () => {
    // Read as text, not imported: `src/adapters/**` pulls in `@forge/api`, and `@forge/llm` with
    // it, which throws `Forge runtime not found.` outside a Forge sandbox. A rename in the app has
    // to fail this test, because otherwise every check in this file would keep passing while
    // asserting against a property key nobody writes any more.
    const jira = read('src/adapters/jira/jiraClient.ts');
    expect(jira).toContain(`export const DECISIONS_PROPERTY_KEY = '${DECISIONS_PROPERTY_KEY}';`);
    expect(jira).toContain(`export const COMMENT_MARKER_PREFIX = '${COMMENT_MARKER_PREFIX}';`);

    const confluence = read('src/adapters/confluence/confluenceClient.ts');
    expect(confluence).toContain(`export const DECISION_MARKER_PREFIX = '${COMMENT_MARKER_PREFIX}';`);
    expect(confluence).toContain(
      `export const DECISION_ENTRY_TITLE_PREFIX = '${DECISION_ENTRY_TITLE_PREFIX}';`,
    );

    const writeBack = read('src/services/writeBackService.ts');
    expect(writeBack).toContain(
      `export const DECISION_LOG_TITLE_PREFIX = '${DECISION_LOG_TITLE_PREFIX}';`,
    );
  });

  it('builds the same titles the app builds', () => {
    const confluence = read('src/adapters/confluence/confluenceClient.ts');

    // `decisionEntryTitle` is prefix + marker; asserted by shape so a reorder is caught.
    expect(confluence).toContain('`${DECISION_ENTRY_TITLE_PREFIX}${decisionMarker(recordId)}`');
    expect(decisionEntryTitleFor('dr-1')).toBe(
      `${DECISION_ENTRY_TITLE_PREFIX}${COMMENT_MARKER_PREFIX}dr-1`,
    );

    const writeBack = read('src/services/writeBackService.ts');
    expect(writeBack).toContain('`${DECISION_LOG_TITLE_PREFIX}${projectKey}`');
  });

  it('states the comment rule the write-back service states', () => {
    const writeBack = read('src/services/writeBackService.ts');

    // needsComment: APPROVAL_OUTCOME always, VERDICT on ASK or BLOCK, nothing else.
    expect(writeBack).toContain("const COMMENTED_ACTIONS: ReadonlySet<VerdictAction> = new Set<VerdictAction>(['ASK', 'BLOCK']);");
    expect(writeBack).toMatch(/record\.kind === 'APPROVAL_OUTCOME'\) \{\s*\n\s*return true;/);

    const entry = (action: string, kind = 'VERDICT'): boolean => {
      const document = parseDecisionsProperty({
        schema: 1,
        entries: [{ recordId: 'dr-1', kind, action }],
      });
      const parsed = document?.entries[0];
      if (parsed === undefined) throw new Error('no entry');

      return expectsComment(parsed);
    };

    expect(entry('ASK')).toBe(true);
    expect(entry('BLOCK')).toBe(true);
    expect(entry('ALLOW')).toBe(false);
    expect(entry('BLOCK', 'CONFIG_CHANGE')).toBe(false);
    expect(entry('BLOCK', 'AGENT_MUTATION_REJECTED')).toBe(false);
    expect(entry('ALLOW', 'APPROVAL_OUTCOME')).toBe(true);
  });
});
