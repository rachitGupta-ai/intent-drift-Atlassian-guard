/**
 * Pre-flight fixtures for sites without Bitbucket (Req 21.5).
 *
 * Req 21.5 asks that every demo scenario stay exercisable when no pull request exists. The app
 * already has that path — `score_change_drift` through the MCP server or a Rovo action is a
 * `Preflight_Request` — so what is missing is the *input*: a file per scenario holding the exact
 * arguments to send and the verdict to expect. These files are what
 * `scripts/mcp-preflight-check.ts` (task 35.2) replays, and what an operator pastes into MCP
 * Inspector during a demo.
 *
 * Two deliberate properties:
 *
 * - **Deterministic content.** No timestamps, no run ids, no ordering that depends on a map
 *   iteration. A second seed run writes byte-identical files, so `git status` stays quiet and the
 *   fixtures are reviewable as source. This is the file-system half of the idempotence Req 21.3
 *   asks for.
 * - **Written only with real keys.** A fixture naming a work item that does not exist would fail
 *   in front of a judge with a "not found" that looks like an app bug. A scenario whose work item
 *   was not seeded is reported as skipped instead.
 *
 * `authorshipType` is `AGENT` on every fixture, including the aligned one. That is not a mistake:
 * a request arriving through MCP *is* agent-authored and the app says so regardless of what the
 * client claims (Req 4.3, 17.2). The human-authored reading of scene 1 is the issue panel.
 */

import type { SeedPlan, SeedScenario } from './plan';

/* -------------------------------------------------------------------------- */
/* Shape                                                                      */
/* -------------------------------------------------------------------------- */

/** The arguments `score_change_drift` declares (`manifest.yml`), in the shape it accepts them. */
export interface PreflightInput {
  readonly workItemKey: string;
  /** Comma-separated, which is the single-string form the action and MCP tool declare. */
  readonly changedPaths: string;
  readonly changeSummary: string;
}

/** What replaying the fixture must produce. */
export interface PreflightExpectation {
  /** `ANY` where the scene is about the reason code rather than the action. */
  readonly action: 'ALLOW' | 'ASK' | 'BLOCK' | 'ANY';
  /** Always true: a request with no pull request behind it is a Preflight_Request (Req 17.4). */
  readonly preflight: true;
  /** Always `AGENT` for an MCP or action call, whatever the client claims (Req 4.3, 17.2). */
  readonly authorshipType: 'AGENT';
  /** Reason codes the verdict must carry. Only ones the decision chain produces for sure. */
  readonly reasonCodesInclude: readonly string[];
}

/** One fixture file. */
export interface PreflightFixture {
  readonly scenario: string;
  /** Scene number in `docs/walkthrough.md`. */
  readonly scene: number;
  readonly title: string;
  readonly tool: 'score_change_drift';
  readonly input: PreflightInput;
  readonly expect: PreflightExpectation;
  /** Paths the work item authorizes, split out so a reader can see the intended split. */
  readonly inScopePaths: readonly string[];
  /** Paths it does not. Empty for the aligned scenario. */
  readonly outOfScopePaths: readonly string[];
  /** Steps a REST seed cannot perform, such as adding a protected-area glob. */
  readonly manualSteps: readonly string[];
  readonly notes: string;
}

/** A fixture and the file it belongs in. */
export interface PlannedFixture {
  readonly fileName: string;
  readonly fixture: PreflightFixture;
}

/** A scenario whose fixture could not be built, and why. */
export interface SkippedFixture {
  readonly scenario: string;
  readonly reason: string;
}

export interface FixturePlan {
  readonly planned: readonly PlannedFixture[];
  readonly skipped: readonly SkippedFixture[];
}

/* -------------------------------------------------------------------------- */
/* Building                                                                   */
/* -------------------------------------------------------------------------- */

/** `01-aligned-human.json`, numbered so the files list in scene order. */
export const fixtureFileName = (index: number, scenario: string): string =>
  `${String(index + 1).padStart(2, '0')}-${scenario}.json`;

const buildFixture = (scenario: SeedScenario, workItemKey: string): PreflightFixture => ({
  scenario: scenario.id,
  scene: scenario.scene,
  title: scenario.title,
  tool: 'score_change_drift',
  input: {
    workItemKey,
    // In-scope first, so a reader sees the authorized work and then the drift.
    changedPaths: [...scenario.inScopePaths, ...scenario.outOfScopePaths].join(', '),
    changeSummary: scenario.changeSummary,
  },
  expect: {
    action: scenario.expectedAction,
    preflight: true,
    authorshipType: 'AGENT',
    reasonCodesInclude: scenario.expectedReasonCodes,
  },
  inScopePaths: scenario.inScopePaths,
  outOfScopePaths: scenario.outOfScopePaths,
  manualSteps: scenario.manualSteps,
  notes: scenario.notes,
});

/**
 * Builds a fixture per scenario whose work item has a key.
 *
 * `keysByMarker` comes from the seeder's ledger, so a reused work item from a previous run
 * produces the same fixture as a freshly created one.
 */
export const buildPreflightFixtures = (
  plan: SeedPlan,
  keysByMarker: Readonly<Record<string, string>>,
): FixturePlan => {
  const planned: PlannedFixture[] = [];
  const skipped: SkippedFixture[] = [];

  plan.scenarios.forEach((scenario, index) => {
    const key = keysByMarker[scenario.workItemMarker];
    if (key === undefined || key.length === 0) {
      skipped.push({
        scenario: scenario.id,
        reason: `work item '${scenario.workItemMarker}' was not seeded, so there is no key to put in the fixture`,
      });
      return;
    }
    planned.push({
      fileName: fixtureFileName(index, scenario.id),
      fixture: buildFixture(scenario, key),
    });
  });

  return { planned, skipped };
};

/** The file body: pretty-printed JSON with a trailing newline, stable across runs. */
export const serializeFixture = (fixture: PreflightFixture): string =>
  `${JSON.stringify(fixture, null, 2)}\n`;

/* -------------------------------------------------------------------------- */
/* Writing                                                                    */
/* -------------------------------------------------------------------------- */

export interface FixtureWriterDeps {
  readonly mkdir: (path: string) => Promise<void>;
  readonly writeFile: (path: string, contents: string) => Promise<void>;
  /** Joins path segments; `node:path`'s `join` in production. */
  readonly join: (...segments: string[]) => string;
}

export interface FixtureWriteResult {
  readonly written: readonly string[];
  readonly skipped: readonly SkippedFixture[];
  readonly failed: readonly { readonly fileName: string; readonly reason: string }[];
}

/**
 * Writes the planned fixtures into `directory`.
 *
 * A write failure is reported, not thrown: the Jira and Confluence data is already in place by
 * the time this runs, and the operator needs the report either way.
 */
export const writePreflightFixtures = async (
  directory: string,
  plan: FixturePlan,
  deps: FixtureWriterDeps,
): Promise<FixtureWriteResult> => {
  const written: string[] = [];
  const failed: { fileName: string; reason: string }[] = [];

  try {
    await deps.mkdir(directory);
  } catch (error: unknown) {
    return {
      written,
      skipped: plan.skipped,
      failed: plan.planned.map((item) => ({
        fileName: item.fileName,
        reason: `could not create ${directory}: ${error instanceof Error ? error.name : 'unknown error'}`,
      })),
    };
  }

  for (const item of plan.planned) {
    try {
      await deps.writeFile(deps.join(directory, item.fileName), serializeFixture(item.fixture));
      written.push(item.fileName);
    } catch (error: unknown) {
      failed.push({
        fileName: item.fileName,
        reason: error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error',
      });
    }
  }

  return { written, skipped: plan.skipped, failed };
};
