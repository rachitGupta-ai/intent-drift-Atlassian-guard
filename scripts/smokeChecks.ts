/**
 * Turns site facts into pass, fail, warn, or skip (spec task 35.1, Req 4.1, 13.1, 13.2, 13.3, 13.6).
 *
 * Pure: no network, no clock, no file system. Everything a decision needs arrives in
 * {@link SiteFacts} and {@link SmokeOptions}, which is what lets `smokeChecks.test.ts` state a
 * seeded site, a site missing a property, and a site with a duplicated comment as data and assert
 * the verdicts directly.
 *
 * ## Four statuses, and the difference between the last two
 *
 * `FAIL` is the only status that makes the run non-zero, so what is *not* a failure is the design:
 *
 * - **`WARN`** — something is true of the site that the app cannot be blamed for, but that makes a
 *   demo go wrong. The protected-area glob lives in Forge app storage and no REST seed can write
 *   it, so scene 3 records `ASK` until an administrator adds it. Failing on that would report a
 *   correctly working app as broken; saying nothing would let someone walk into a demo where the
 *   BLOCK scene does not block. So it warns, and names the manual step.
 * - **`SKIP`** — the check could not be made, and the reason is understood. A site with no Rovo has
 *   no agent-authored records (spec task 35.3 runs this script on exactly such a site); a site with
 *   no Decision_Log space has no Decision_Log pages, which is the container's own reported
 *   `DECISION_LOG_SPACE` gap rather than a write-back that went missing.
 *
 * An **unreadable** artefact is never read as an absent one. A comment list that answered 403 does
 * not show that a comment is missing, and reporting it as missing would turn a permission problem
 * into a Req 13.6 violation. Those become `WARN` with the REST reason attached.
 *
 * ## What is checked, and against what
 *
 * | Check | Claim | Req |
 * |---|---|---|
 * | `WORK_ITEMS` | Every scenario work item from the seed plan exists | 21.1 |
 * | `DECISIONS_PROPERTY` | Each one carries `intent-drift-guard.decisions` with at least one entry | 13.1 |
 * | `COMMENT_IDEMPOTENCE` | Exactly one comment per ASK/BLOCK or approval record; none for an ALLOW | 13.2, 13.6 |
 * | `DECISION_LOG` | One entry page per record, and never two | 13.3, 13.4, 13.6 |
 * | `SCENARIO_ACTIONS` | The recorded actions are the ones the walkthrough promises | 4.1 |
 * | `ROVO_RECORDS` | An agent-authored record exists, i.e. the Rovo/MCP path was exercised | 17.1 |
 * | `PREFLIGHT_FIXTURES` | `seed/preflight/*.json` exist for the MCP pre-flight check | 21.5 |
 */

import type { SeedPlan, SeedScenario } from '../seed/plan';
import { PROTECTED_AREA_GLOB, markerLabel } from '../seed/plan';
import type { PropertyEntry } from './decisionArtefacts';
import {
  DECISIONS_PROPERTY_KEY,
  countMarker,
  expectsComment,
  expectsDecisionLogEntry,
  markerFor,
  markersIn,
} from './decisionArtefacts';
import type { SiteFacts, WorkItemFacts } from './siteFacts';

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

export const CHECK_IDS = [
  'WORK_ITEMS',
  'DECISIONS_PROPERTY',
  'COMMENT_IDEMPOTENCE',
  'DECISION_LOG',
  'SCENARIO_ACTIONS',
  'ROVO_RECORDS',
  'PREFLIGHT_FIXTURES',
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
  /** One line per work item or finding. Already scrubbed by the REST client. */
  readonly lines: readonly string[];
}

export interface SmokeReport {
  readonly checks: readonly CheckResult[];
  /** Steps a human has to take on the site, printed whether or not a check warned. */
  readonly manualPrerequisites: readonly string[];
  /** Read-level notes carried through from the facts. */
  readonly notes: readonly string[];
  /** True when no check failed. Drives the exit code. */
  readonly ok: boolean;
}

export interface SmokeOptions {
  /** `--no-rovo`: the site has no Rovo, so Rovo-dependent checks are skipped (spec task 35.3). */
  readonly noRovo: boolean;
  /**
   * How many `seed/preflight/*.json` fixtures exist, or `null` when the directory is not there.
   * The fixtures are written by the first real seed run and are not committed.
   */
  readonly preflightFixtureCount: number | null;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const worst = (statuses: readonly CheckStatus[]): CheckStatus => {
  if (statuses.includes('FAIL')) return 'FAIL';
  if (statuses.includes('WARN')) return 'WARN';
  if (statuses.includes('PASS')) return 'PASS';

  return 'SKIP';
};

const entriesOf = (item: WorkItemFacts): readonly PropertyEntry[] =>
  item.property.state === 'PRESENT' ? (item.property.document?.entries ?? []) : [];

const label = (item: WorkItemFacts): string =>
  `scene ${item.scene} ${item.scenario}${item.key === undefined ? '' : ` (${item.key})`}`;

/** Every property entry on the site, with the work item it came from. */
const allEntries = (
  facts: SiteFacts,
): readonly { readonly item: WorkItemFacts; readonly entry: PropertyEntry }[] =>
  facts.workItems.flatMap((item) => entriesOf(item).map((entry) => ({ item, entry })));

const scenarioOf = (plan: SeedPlan, item: WorkItemFacts): SeedScenario | undefined =>
  plan.scenarios.find((scenario) => scenario.id === item.scenario);

/* -------------------------------------------------------------------------- */
/* 1. The work items exist (Req 21.1)                                         */
/* -------------------------------------------------------------------------- */

const checkWorkItems = (facts: SiteFacts): CheckResult => {
  const lines: string[] = [];
  const statuses: CheckStatus[] = [];

  for (const item of facts.workItems) {
    if (item.resolution === 'MISSING') {
      statuses.push('FAIL');
      lines.push(
        `${label(item)}: not found. No ledger entry and no issue labelled ${markerLabel(item.marker)} in ${facts.projectKey}.`,
      );
      continue;
    }
    statuses.push('PASS');
    lines.push(`${label(item)}: found by ${item.resolution.toLowerCase()}.`);
  }

  if (statuses.includes('FAIL')) {
    lines.push(
      `Run \`npm run seed -- --site ${facts.siteBaseUrl.replace(/^https:\/\//, '')}\` first; it creates or reuses the demo data and writes the ledger this script reads.`,
    );
  }

  return {
    id: 'WORK_ITEMS',
    title: 'Scenario work items exist',
    requirement: 'Req 21.1',
    status: worst(statuses),
    lines,
  };
};

/* -------------------------------------------------------------------------- */
/* 2. The decisions property (Req 13.1)                                       */
/* -------------------------------------------------------------------------- */

const checkDecisionsProperty = (facts: SiteFacts): CheckResult => {
  const lines: string[] = [];
  const statuses: CheckStatus[] = [];

  for (const item of facts.workItems) {
    if (item.resolution === 'MISSING') {
      // Already a failure of the previous check; failing again here would say the same thing
      // twice and point at the wrong fix.
      statuses.push('SKIP');
      lines.push(`${label(item)}: skipped, the work item itself is missing.`);
      continue;
    }

    const property = item.property;

    if (property.state === 'UNREADABLE') {
      statuses.push('WARN');
      lines.push(
        `${label(item)}: the property could not be read (${property.detail ?? 'no detail'}). Not read as absent — an unreadable property proves nothing either way.`,
      );
      continue;
    }

    if (property.state === 'ABSENT') {
      statuses.push('FAIL');
      lines.push(
        `${label(item)}: no ${DECISIONS_PROPERTY_KEY} property. Nothing has been scored on this work item, or the write-back did not complete (Req 13.1).`,
      );
      continue;
    }

    if (property.state === 'MALFORMED') {
      statuses.push('FAIL');
      lines.push(`${label(item)}: ${property.detail ?? 'the property is not a decisions document'}.`);
      continue;
    }

    const document = property.document;
    const entries = document?.entries ?? [];

    if (entries.length === 0) {
      statuses.push('FAIL');
      lines.push(
        `${label(item)}: the ${DECISIONS_PROPERTY_KEY} property exists but holds no entries.`,
      );
      continue;
    }

    statuses.push('PASS');
    const actions = entries.map((entry) => entry.action ?? entry.kind ?? 'unknown').join(', ');
    lines.push(`${label(item)}: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} (${actions}).`);

    if ((document?.unreadableEntries ?? 0) > 0) {
      lines.push(
        `${label(item)}: ${document?.unreadableEntries} entr${document?.unreadableEntries === 1 ? 'y was' : 'ies were'} skipped for carrying no record id.`,
      );
    }
  }

  return {
    id: 'DECISIONS_PROPERTY',
    title: 'Each work item carries the decisions property',
    requirement: 'Req 13.1',
    status: worst(statuses),
    lines,
  };
};

/* -------------------------------------------------------------------------- */
/* 3. Comments, exactly once (Req 13.2, 13.6)                                 */
/* -------------------------------------------------------------------------- */

const checkCommentIdempotence = (facts: SiteFacts): CheckResult => {
  const lines: string[] = [];
  const statuses: CheckStatus[] = [];

  for (const item of facts.workItems) {
    const entries = entriesOf(item);

    if (!item.comments.read) {
      if (item.resolution === 'MISSING') {
        statuses.push('SKIP');
        lines.push(`${label(item)}: skipped, the work item itself is missing.`);
        continue;
      }
      statuses.push('WARN');
      lines.push(
        `${label(item)}: the comments could not be listed (${item.comments.detail ?? 'no detail'}). Not read as "no comment" (Req 13.6).`,
      );
      continue;
    }

    if (entries.length === 0) {
      statuses.push('SKIP');
      lines.push(`${label(item)}: skipped, no records to check comments against.`);
      continue;
    }

    const bodies = item.comments.bodies;
    const itemStatuses: CheckStatus[] = [];
    let expected = 0;

    for (const entry of entries) {
      const count = countMarker(bodies, entry.recordId);
      const wanted = expectsComment(entry) ? 1 : 0;
      expected += wanted;

      if (count === wanted) {
        continue;
      }

      itemStatuses.push('FAIL');
      if (count > 1) {
        lines.push(
          `${label(item)}: ${count} comments carry ${markerFor(entry.recordId)}. The marker is the idempotency key, so a second one means a repeated write-back created a duplicate (Req 13.6).`,
        );
      } else if (wanted === 1) {
        lines.push(
          `${label(item)}: no comment carries ${markerFor(entry.recordId)}, but a ${entry.kind === 'APPROVAL_OUTCOME' ? 'approval outcome' : (entry.action ?? 'verdict')} record earns one (Req 13.2).`,
        );
      } else {
        lines.push(
          `${label(item)}: a comment carries ${markerFor(entry.recordId)}, but an ${entry.action ?? entry.kind ?? 'unknown'} record is deliberately silent (Req 13.2).`,
        );
      }
    }

    // A marker on the work item that belongs to no entry in the property: either the property was
    // trimmed at its 50-entry cap, or a record was commented and never summarised.
    const known = new Set(entries.map((entry) => entry.recordId));
    const orphans = [...new Set(bodies.flatMap((body) => markersIn(body)))].filter(
      (recordId) => !known.has(recordId),
    );

    for (const recordId of orphans) {
      const count = countMarker(bodies, recordId);
      if (count > 1) {
        itemStatuses.push('FAIL');
        lines.push(
          `${label(item)}: ${count} comments carry ${markerFor(recordId)}, a record the property does not list. A duplicate is a duplicate either way (Req 13.6).`,
        );
      } else {
        itemStatuses.push('WARN');
        lines.push(
          `${label(item)}: one comment carries ${markerFor(recordId)}, which the property does not list. Expected only if the property has reached its 50-entry cap.`,
        );
      }
    }

    if (!itemStatuses.includes('FAIL')) {
      itemStatuses.push('PASS');
      lines.push(
        `${label(item)}: ${expected} of ${entries.length} record(s) earn a comment, and each appears exactly once in ${bodies.length} comment(s).`,
      );
    }

    statuses.push(...itemStatuses);
  }

  return {
    id: 'COMMENT_IDEMPOTENCE',
    title: 'ASK and BLOCK comments exist exactly once',
    requirement: 'Req 13.2, 13.6',
    status: worst(statuses),
    lines,
  };
};

/* -------------------------------------------------------------------------- */
/* 4. The Decision_Log (Req 13.3, 13.4, 13.6)                                 */
/* -------------------------------------------------------------------------- */

/** The container's own reported gap, quoted so the operator can recognise it. */
const DECISION_LOG_GAP =
  'No Confluence space is nominated for the Decision_Log and DriftConfiguration has no field for one, so the write-back is a silent skip (the container reports this as DECISION_LOG_SPACE). The Jira property and comment write-backs are unaffected.';

const checkDecisionLog = (facts: SiteFacts): CheckResult => {
  const log = facts.decisionLog;
  const lines: string[] = [];
  const statuses: CheckStatus[] = [];
  const records = allEntries(facts);

  if (log.state === 'CONFLUENCE_ABSENT') {
    return {
      id: 'DECISION_LOG',
      title: 'One Decision_Log entry per record',
      requirement: 'Req 13.3, 13.4, 13.6',
      status: 'SKIP',
      lines: [
        `Confluence is not reachable for this account (${log.detail ?? 'no detail'}), so there is no Decision_Log to check. A Jira-only install is supported: the entry is skipped and the record still completes (Req 13.3).`,
      ],
    };
  }

  if (log.state === 'UNREADABLE') {
    return {
      id: 'DECISION_LOG',
      title: 'One Decision_Log entry per record',
      requirement: 'Req 13.3, 13.4, 13.6',
      status: 'WARN',
      lines: [`The Decision_Log could not be read (${log.detail ?? 'no detail'}).`],
    };
  }

  if (log.state === 'PAGE_ABSENT') {
    const absent = [
      `No page titled "${log.pageTitle}" in space ${log.spaceKey}, so no entry can be counted.`,
    ];

    if (log.entriesElsewhere.length > 0) {
      const spaces = [...new Set(log.entriesElsewhere.map((entry) => entry.spaceKey))];
      absent.push(
        `But ${log.entriesElsewhere.length} entry page(s) exist in space(s) ${spaces.join(', ')} — the Decision_Log is being written somewhere else. Re-run with --space-key ${spaces[0]} to check it.`,
      );

      return {
        id: 'DECISION_LOG',
        title: 'One Decision_Log entry per record',
        requirement: 'Req 13.3, 13.4, 13.6',
        status: 'WARN',
        lines: absent,
      };
    }

    absent.push(DECISION_LOG_GAP);

    return {
      id: 'DECISION_LOG',
      title: 'One Decision_Log entry per record',
      requirement: 'Req 13.3, 13.4, 13.6',
      status: 'SKIP',
      lines: absent,
    };
  }

  lines.push(
    `Decision_Log "${log.pageTitle}" in ${log.spaceKey} holds ${Object.keys(log.entryCounts).length} entry page(s).`,
  );

  for (const { item, entry } of records) {
    const count = log.entryCounts[entry.recordId] ?? 0;

    if (count > 1) {
      statuses.push('FAIL');
      lines.push(
        `${label(item)}: ${count} entry pages for record ${entry.recordId}. The page title is the idempotency key, so two means a duplicate append (Req 13.6).`,
      );
      continue;
    }

    if (count === 1) {
      statuses.push('PASS');
      continue;
    }

    if (expectsDecisionLogEntry(entry)) {
      statuses.push('FAIL');
      lines.push(
        `${label(item)}: no Decision_Log entry for record ${entry.recordId}, which carries an ${entry.action} verdict and should have one (Req 13.3).`,
      );
    } else {
      statuses.push('SKIP');
      lines.push(
        `${label(item)}: record ${entry.recordId} carries no verdict of its own, so an entry is not expected (${entry.kind ?? 'unknown kind'}).`,
      );
    }
  }

  const known = new Set(records.map(({ entry }) => entry.recordId));
  const orphans = Object.keys(log.entryCounts).filter((recordId) => !known.has(recordId));

  if (orphans.length > 0) {
    statuses.push('WARN');
    lines.push(
      `${orphans.length} entry page(s) name records no scenario work item lists: ${orphans.slice(0, 5).join(', ')}${orphans.length > 5 ? ', …' : ''}. Expected for records on other work items, or for pre-flight calls that named none.`,
    );
  }

  if (log.otherChildTitles.length > 0) {
    lines.push(
      `${log.otherChildTitles.length} child page(s) under the log are not entries, which is harmless.`,
    );
  }

  if (records.length === 0) {
    statuses.push('SKIP');
    lines.push('No records to match entries against.');
  }

  const matched = statuses.filter((status) => status === 'PASS').length;
  if (matched > 0) {
    lines.push(`${matched} record(s) have exactly one entry page each.`);
  }

  return {
    id: 'DECISION_LOG',
    title: 'One Decision_Log entry per record',
    requirement: 'Req 13.3, 13.4, 13.6',
    status: worst(statuses),
    lines,
  };
};

/* -------------------------------------------------------------------------- */
/* 5. The scenarios record what the walkthrough promises (Req 4.1)            */
/* -------------------------------------------------------------------------- */

const checkScenarioActions = (
  facts: SiteFacts,
  plan: SeedPlan,
): { readonly check: CheckResult; readonly manual: readonly string[] } => {
  const lines: string[] = [];
  const statuses: CheckStatus[] = [];
  const manual: string[] = [];

  for (const item of facts.workItems) {
    const scenario = scenarioOf(plan, item);
    const entries = entriesOf(item);

    if (scenario === undefined || entries.length === 0) {
      statuses.push('SKIP');
      continue;
    }

    if (scenario.expectedAction === 'ANY') {
      const codes = new Set(entries.flatMap((entry) => entry.reasonCodes));
      const missing = scenario.expectedReasonCodes.filter((code) => !codes.has(code));

      if (missing.length === 0) {
        statuses.push('PASS');
        lines.push(`${label(item)}: any action is acceptable, and ${scenario.expectedReasonCodes.join(', ')} is present.`);
      } else {
        statuses.push('WARN');
        lines.push(
          `${label(item)}: no record carries ${missing.join(', ')}, which this scene is about.`,
        );
        manual.push(...scenario.manualSteps);
      }
      continue;
    }

    const actions = new Set(entries.flatMap((entry) => (entry.action === undefined ? [] : [entry.action])));

    if (actions.has(scenario.expectedAction)) {
      statuses.push('PASS');
      lines.push(`${label(item)}: recorded ${scenario.expectedAction}, as the walkthrough says.`);

      const codes = new Set(entries.flatMap((entry) => entry.reasonCodes));
      const missing = scenario.expectedReasonCodes.filter((code) => !codes.has(code));
      if (missing.length > 0) {
        statuses.push('WARN');
        lines.push(`${label(item)}: the action matches but ${missing.join(', ')} is not among the reason codes.`);
        manual.push(...scenario.manualSteps);
      }
      continue;
    }

    statuses.push('WARN');
    lines.push(
      `${label(item)}: expected ${scenario.expectedAction}, recorded ${[...actions].join(', ') || 'no action'}.`,
    );
    manual.push(...scenario.manualSteps);
  }

  return {
    check: {
      id: 'SCENARIO_ACTIONS',
      title: 'Recorded actions match the walkthrough',
      requirement: 'Req 4.1',
      status: worst(statuses),
      lines:
        lines.length > 0
          ? lines
          : ['No scored scenario to compare; nothing has been recorded on the seeded work items yet.'],
    },
    manual: [...new Set(manual)],
  };
};

/* -------------------------------------------------------------------------- */
/* 6. The Rovo and MCP path (Req 17.1) — skipped without Rovo                 */
/* -------------------------------------------------------------------------- */

const checkRovoRecords = (facts: SiteFacts, options: SmokeOptions): CheckResult => {
  const records = allEntries(facts);
  const agent = records.filter(({ entry }) => entry.authorshipType === 'AGENT');
  const preflight = records.filter(({ entry }) => entry.preflight);
  const human = records.filter(({ entry }) => entry.authorshipType === 'HUMAN');

  if (options.noRovo) {
    const lines = [
      '--no-rovo: this site has no Rovo, so no agent-authored or pre-flight record is expected and none is required.',
    ];

    lines.push(
      human.length > 0
        ? `${human.length} human-authored record(s) found, so the panel resolvers worked without a Rovo agent present (spec task 35.3).`
        : 'No human-authored record either. Score something from the issue panel, which is the surface this site is meant to prove.',
    );

    if (agent.length > 0 || preflight.length > 0) {
      lines.push(
        `Unexpectedly, ${agent.length} agent-authored and ${preflight.length} pre-flight record(s) exist on a site reported as having no Rovo. Harmless, but the flag may be wrong.`,
      );
    }

    return {
      id: 'ROVO_RECORDS',
      title: 'Rovo and MCP records',
      requirement: 'Req 17.1',
      status: human.length > 0 ? 'PASS' : 'WARN',
      lines,
    };
  }

  if (agent.length === 0 && preflight.length === 0) {
    return {
      id: 'ROVO_RECORDS',
      title: 'Rovo and MCP records',
      requirement: 'Req 17.1',
      status: 'WARN',
      lines: [
        'No agent-authored or pre-flight record on any scenario work item, so the Rovo and MCP path has not been exercised on this site.',
        'Scene 2 of the walkthrough is scored as an agent. Call score_change_drift through the Rovo agent or an MCP client, then run this again. On a site without Rovo, pass --no-rovo.',
      ],
    };
  }

  return {
    id: 'ROVO_RECORDS',
    title: 'Rovo and MCP records',
    requirement: 'Req 17.1',
    status: 'PASS',
    lines: [
      `${agent.length} agent-authored and ${preflight.length} pre-flight record(s) found, alongside ${human.length} human-authored.`,
    ],
  };
};

/* -------------------------------------------------------------------------- */
/* 7. The pre-flight fixtures (Req 21.5)                                      */
/* -------------------------------------------------------------------------- */

const checkPreflightFixtures = (plan: SeedPlan, options: SmokeOptions): CheckResult => {
  const expected = plan.scenarios.length;

  if (options.noRovo) {
    return {
      id: 'PREFLIGHT_FIXTURES',
      title: 'Pre-flight fixtures for the MCP check',
      requirement: 'Req 21.5',
      status: 'SKIP',
      lines: [
        '--no-rovo: the fixtures feed the MCP pre-flight check, which this site cannot run.',
      ],
    };
  }

  if (options.preflightFixtureCount === null) {
    return {
      id: 'PREFLIGHT_FIXTURES',
      title: 'Pre-flight fixtures for the MCP check',
      requirement: 'Req 21.5',
      status: 'WARN',
      lines: [
        'seed/preflight/ holds no fixture files. They are written by a real seed run against a site and are deliberately not committed, so a fresh clone has none.',
        `Run \`npm run seed\` (or \`npm run seed -- --fixtures-only\` against an already-seeded site) to write the ${expected} fixtures the MCP pre-flight check replays.`,
      ],
    };
  }

  return {
    id: 'PREFLIGHT_FIXTURES',
    title: 'Pre-flight fixtures for the MCP check',
    requirement: 'Req 21.5',
    status: options.preflightFixtureCount >= expected ? 'PASS' : 'WARN',
    lines: [
      `${options.preflightFixtureCount} of ${expected} pre-flight fixture(s) in seed/preflight/.`,
    ],
  };
};

/* -------------------------------------------------------------------------- */
/* The report                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The steps no REST call can take, printed every run.
 *
 * The seed prints the same list, because it cannot write them either: Drift_Configuration lives in
 * Forge app storage, a page restriction is a Confluence UI action, and a second project
 * administrator is a people decision. They are repeated here because this is the script that says
 * whether the demo is ready, and two of the three decide whether a scene demonstrates anything.
 */
export const manualPrerequisites = (plan: SeedPlan): readonly string[] => [
  `Admin page: add the protected-area glob ${PROTECTED_AREA_GLOB}. Without it scene 3 records ASK instead of BLOCK, and the scene stops being about a protected area.`,
  `Confluence: restrict the page "IDG demo: refund windows — restricted appendix" to another account. Without that, scene 5's contract is complete and PARTIAL_CONTEXT never appears.`,
  `Jira: a second administrator on ${plan.projectKey}. Overrides route to project administrators and an approver may not be the requester, so scene 4's four-eyes approval cannot be completed by one account.`,
];

/** Evaluates every check. Pure; the caller prints and chooses an exit code. */
export const evaluateSmoke = (
  facts: SiteFacts,
  plan: SeedPlan,
  options: SmokeOptions,
): SmokeReport => {
  const scenarios = checkScenarioActions(facts, plan);

  const checks: readonly CheckResult[] = [
    checkWorkItems(facts),
    checkDecisionsProperty(facts),
    checkCommentIdempotence(facts),
    checkDecisionLog(facts),
    scenarios.check,
    checkRovoRecords(facts, options),
    checkPreflightFixtures(plan, options),
  ];

  return {
    checks,
    manualPrerequisites: [...manualPrerequisites(plan), ...scenarios.manual],
    notes: facts.notes,
    ok: !checks.some((check) => check.status === 'FAIL'),
  };
};
