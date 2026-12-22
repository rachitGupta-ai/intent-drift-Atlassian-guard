/**
 * Sanity tests for the ChangeSetIngestor (task 17.1; Req 4.1–4.5, 17.2).
 *
 * The Jira adapter is injected as a fake, so nothing here touches a network. The fake matters as
 * much as the assertions: the dev-info pull-request probe is disabled by default in production
 * code, where it answers `MISSING_SCOPE` without calling anything, so the test suite has to drive
 * both the exposed-paths path and the far more common fallback.
 *
 * What is being pinned, beyond the happy path:
 *
 * - An absent file list is an omission, never an empty-and-therefore-clean change (Req 3.2, 4.1).
 * - An agent cannot talk itself into looking human-authored (Req 4.3, 8.4, 17.2).
 * - An AGENT/MIXED set with no accountable human records `UNRESOLVED` (Req 4.4).
 * - Nothing raw survives ingestion: no diff hunks, no secrets (Req 22.3, 22.5).
 *
 * Fuller coverage of this service is task 17.2.
 */
import { describe, expect, it, vi } from 'vitest';
import { createDeadline, type Deadline } from '../core/deadline';
import type { Actor, PullRequestRef } from '../core/types';
import type { JiraFailure, JiraPullRequestLink, JiraResult } from '../adapters/jira/jiraClient';
import {
  TRUNCATION_MARKER,
  createChangeSetIngestor,
  type IngestConfiguration,
  type PanelPrInput,
  type PullRequestReader,
} from './changeSetIngestor';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const HUMAN = '5b10a2844c20165700ede21g';
const AGENT_ACCOUNT = '712020:9f0c4c2a-agent-account';
const CI_BOT = '712020:cafe0001-ci-bot';

const actor = (origin: Actor['origin'], accountId: string = HUMAN): Actor => ({
  accountId,
  origin,
});

/** A deadline with time left, driven by a frozen clock: no timers, no wall clock. */
const deadline = (): Deadline => createDeadline(0, 20_000, () => 0);

/** A spent deadline, for the "nothing was asked" branch. */
const spentDeadline = (): Deadline => createDeadline(0, 0, () => 0);

const PR: PullRequestRef = {
  provider: 'bitbucket',
  repository: 'gateway',
  id: '41',
  url: 'https://bitbucket.org/acme/gateway/pull-requests/41',
};

const link = (overrides: Partial<JiraPullRequestLink> = {}): JiraPullRequestLink => ({
  ref: { ...PR },
  title: 'IDG-12: per-tenant rate limit',
  status: 'OPEN',
  lastUpdate: '2026-02-01T10:00:00.000Z',
  ...overrides,
});

const failure = (kind: JiraFailure['kind']): JiraFailure => ({
  kind,
  cause: 'CLIENT',
  operation: 'getLinkedPullRequests',
  status: null,
  attempts: 0,
});

/** A fake `JiraClient` exposing only the method the ingestor calls. */
const reader = (
  result: JiraResult<readonly JiraPullRequestLink[]>,
): PullRequestReader & { readonly getLinkedPullRequests: ReturnType<typeof vi.fn> } => ({
  getLinkedPullRequests: vi.fn(async () => result),
});

/** What the real client returns while `devInfo.enabled` is false: a refusal, with no call. */
const devInfoDisabled = (): ReturnType<typeof reader> =>
  reader({ ok: false, failure: failure('MISSING_SCOPE') });

const config = (overrides: IngestConfiguration = {}): IngestConfiguration => ({
  registeredAgentAccountIds: [AGENT_ACCOUNT, CI_BOT],
  ...overrides,
});

const panel = (overrides: PanelPrInput = {}): PanelPrInput => ({
  workItemKey: 'IDG-12',
  issueId: '10042',
  authorAccountId: HUMAN,
  commitMessages: ['feat(gateway): add a per-tenant rate limit'],
  ...overrides,
});

/* -------------------------------------------------------------------------- */
/* Pull requests                                                              */
/* -------------------------------------------------------------------------- */

describe('fromPullRequest', () => {
  it('builds a Change_Set from development-information metadata (Req 4.1)', async () => {
    const jira = reader({
      ok: true,
      data: [link({ changedPaths: ['./src/gateway/limit.ts', 'src//gateway/limit.ts', 'docs/a.md'] })],
    });
    const ingestor = createChangeSetIngestor({ jira, config: config() });

    const result = await ingestor.fromPullRequest(PR, panel(), actor('HUMAN_UI'), deadline());

    expect(jira.getLinkedPullRequests).toHaveBeenCalledWith('10042', expect.anything());
    expect(result.changeSet.source).toBe('PULL_REQUEST');
    expect(result.changeSet.prOrigin).toBe('DEV_INFO');
    expect(result.pathSource).toBe('DEV_INFO');
    // Normalized, deduplicated, sorted by the core.
    expect(result.changeSet.changedPaths).toEqual(['docs/a.md', 'src/gateway/limit.ts']);
    expect(result.changedPathsCompleteness).toEqual({ state: 'RETRIEVED', reason: null });
    expect(result.changeSet.workItemKey).toBe('IDG-12');
    expect(result.changeSet.changeSetHash).toMatch(/^[0-9a-f]{64}$/);
    // The pull request title stands in for a summary the caller did not supply.
    expect(result.changeSet.diffSummary).toBe('IDG-12: per-tenant rate limit');
    // What the ingestor returns is already normalized (Req 4.6).
    expect(ingestor.normalize(result.changeSet)).toEqual(result.changeSet);
  });

  it('falls back to panel-supplied paths when the dev-info probe is disabled (Req 4.1, 3.2)', async () => {
    const jira = devInfoDisabled();
    const ingestor = createChangeSetIngestor({ jira, config: config() });

    const result = await ingestor.fromPullRequest(
      PR,
      panel({ changedPaths: 'src/gateway/limit.ts, docs/a.md' }),
      actor('HUMAN_UI'),
      deadline(),
    );

    expect(result.pathSource).toBe('CALLER');
    expect(result.changeSet.prOrigin).toBe('PANEL');
    expect(result.changeSet.changedPaths).toEqual(['docs/a.md', 'src/gateway/limit.ts']);
    expect(result.changedPathsCompleteness).toEqual({ state: 'RETRIEVED', reason: null });
    // The reference is still the caller's, unenriched: nothing was matched.
    expect(result.changeSet.prRef).toEqual(PR);
  });

  it('reports missing path data as an omission, not an empty change (Req 3.2, 4.1)', async () => {
    const ingestor = createChangeSetIngestor({ jira: devInfoDisabled(), config: config() });

    const result = await ingestor.fromPullRequest(PR, panel(), actor('HUMAN_UI'), deadline());

    expect(result.changeSet.changedPaths).toEqual([]);
    expect(result.changedPathsCompleteness).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'MISSING_SCOPE',
    });
    expect(result.pathSource).toBe('NONE');
  });

  it('distinguishes a pull request that genuinely touches no files (Req 3.1)', async () => {
    const jira = reader({ ok: true, data: [link({ changedPaths: [] })] });
    const ingestor = createChangeSetIngestor({ jira, config: config() });

    const result = await ingestor.fromPullRequest(PR, panel(), actor('HUMAN_UI'), deadline());

    expect(result.changedPathsCompleteness).toEqual({ state: 'EMPTY', reason: null });
  });

  it('marks a spent deadline as a transient omission without calling the adapter (Req 11.1)', async () => {
    const jira = reader({ ok: true, data: [link({ changedPaths: ['src/a.ts'] })] });
    const ingestor = createChangeSetIngestor({ jira, config: config() });

    const result = await ingestor.fromPullRequest(PR, panel(), actor('HUMAN_UI'), spentDeadline());

    expect(jira.getLinkedPullRequests).not.toHaveBeenCalled();
    expect(result.changedPathsCompleteness).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'TRANSIENT_ERROR',
    });
  });

  it('ignores development information about a different pull request (Req 4.1)', async () => {
    const jira = reader({
      ok: true,
      data: [
        link({
          ref: { ...PR, id: '7', url: 'https://bitbucket.org/acme/gateway/pull-requests/7' },
          changedPaths: ['src/other/thing.ts'],
        }),
      ],
    });
    const ingestor = createChangeSetIngestor({ jira, config: config() });

    const result = await ingestor.fromPullRequest(PR, panel(), actor('HUMAN_UI'), deadline());

    expect(result.changeSet.changedPaths).toEqual([]);
    expect(result.changeSet.prOrigin).toBe('PANEL');
    expect(result.changedPathsCompleteness).toEqual({ state: 'POSSIBLY_OMITTED', reason: null });
  });
});

/* -------------------------------------------------------------------------- */
/* Preflight                                                                  */
/* -------------------------------------------------------------------------- */

describe('fromPreflight', () => {
  it('builds a PREFLIGHT Change_Set from caller-supplied paths (Req 4.2, 17.2)', async () => {
    const jira = devInfoDisabled();
    const ingestor = createChangeSetIngestor({ jira, config: config() });

    const result = await ingestor.fromPreflight(
      {
        workItemKey: 'idg-12',
        changedPaths: 'src/gateway/limit.ts, ./src/gateway/limit.ts\nsrc//gateway/plan.ts',
        changeSummary: 'add a per-tenant rate limit and a plan lookup',
      },
      actor('MCP'),
    );

    // Planned work needs no platform read at all.
    expect(jira.getLinkedPullRequests).not.toHaveBeenCalled();
    expect(result.changeSet.source).toBe('PREFLIGHT');
    expect(result.changeSet.prRef).toBeUndefined();
    expect(result.changeSet.prOrigin).toBeUndefined();
    expect(result.changeSet.changedPaths).toEqual([
      'src/gateway/limit.ts',
      'src/gateway/plan.ts',
    ]);
    expect(result.changeSet.workItemKey).toBe('IDG-12');
    expect(result.changedPathsCompleteness).toEqual({ state: 'RETRIEVED', reason: null });
    expect(result.changeSet.commitMessages).toEqual([]);
  });

  it('leaves the work item key absent when none is referenced (Req 4.5)', async () => {
    const ingestor = createChangeSetIngestor({ config: config() });

    const result = await ingestor.fromPreflight(
      { changedPaths: ['src/a.ts'], changeSummary: 'tidy up' },
      actor('ACTION'),
    );

    expect(result.changeSet.workItemKey).toBeUndefined();
  });

  it('treats an unsupplied path list as an omission (Req 3.2, 4.2)', async () => {
    const ingestor = createChangeSetIngestor({ config: config() });

    const result = await ingestor.fromPreflight(
      { workItemKey: 'IDG-12', changeSummary: 'something, somewhere' },
      actor('MCP'),
    );

    expect(result.changeSet.changedPaths).toEqual([]);
    expect(result.pathSource).toBe('NONE');
    expect(result.changedPathsCompleteness).toEqual({ state: 'POSSIBLY_OMITTED', reason: null });
  });
});

/* -------------------------------------------------------------------------- */
/* Authorship                                                                 */
/* -------------------------------------------------------------------------- */

describe('authorship', () => {
  it('classifies a human pull request as HUMAN with no operator (Req 4.3)', async () => {
    const ingestor = createChangeSetIngestor({ jira: devInfoDisabled(), config: config() });

    const result = await ingestor.fromPullRequest(
      PR,
      panel({ changedPaths: ['src/a.ts'] }),
      actor('HUMAN_UI'),
      deadline(),
    );

    expect(result.changeSet.authorshipType).toBe('HUMAN');
    expect(result.changeSet.agentOperator).toBeNull();
  });

  it('classifies an MCP preflight as AGENT with the caller as operator (Req 17.2)', async () => {
    const ingestor = createChangeSetIngestor({ config: config() });

    const result = await ingestor.fromPreflight(
      { workItemKey: 'IDG-12', changedPaths: ['src/a.ts'], changeSummary: 'planned' },
      actor('MCP'),
    );

    expect(result.changeSet.authorshipType).toBe('AGENT');
    expect(result.changeSet.agentOperator).toBe(HUMAN);
    expect(result.authorshipSignals).toContain('PREFLIGHT_SOURCE');
  });

  it('refuses to let an agent declare itself human-authored (Req 4.3, 8.4, 17.2)', async () => {
    const ingestor = createChangeSetIngestor({ config: config() });

    const result = await ingestor.fromPreflight(
      {
        workItemKey: 'IDG-12',
        changedPaths: ['src/a.ts'],
        changeSummary: 'planned',
        authorshipType: 'HUMAN',
      },
      actor('MCP'),
    );

    // MIXED, not HUMAN: the declaration adds human evidence, it cannot clear the agent evidence
    // the call's own origin established. MIXED carries the same uplift and containment as AGENT.
    expect(result.changeSet.authorshipType).toBe('MIXED');
    expect(result.changeSet.agentOperator).toBe(HUMAN);
    expect(result.authorshipSignals).toEqual(
      expect.arrayContaining(['PREFLIGHT_SOURCE', 'DECLARED_HUMAN']),
    );
  });

  it('classifies an agent-trailer pull request as AGENT (Req 4.3)', async () => {
    const ingestor = createChangeSetIngestor({ jira: devInfoDisabled(), config: config() });

    const result = await ingestor.fromPullRequest(
      PR,
      panel({
        changedPaths: ['src/a.ts'],
        commitMessages: [
          'feat(gateway): add a per-tenant rate limit\n\nCo-authored-by: Claude <noreply@anthropic.com>',
        ],
      }),
      actor('HUMAN_UI'),
      deadline(),
    );

    expect(result.changeSet.authorshipType).toBe('AGENT');
    // The author account is a human, so they are the accountable operator.
    expect(result.changeSet.agentOperator).toBe(HUMAN);
    expect(result.authorshipSignals).toContain('AGENT_TRAILER');
  });

  it('records UNRESOLVED when no accountable human can be found (Req 4.4)', async () => {
    const ingestor = createChangeSetIngestor({ jira: devInfoDisabled(), config: config() });

    const result = await ingestor.fromPullRequest(
      PR,
      panel({
        changedPaths: ['src/a.ts'],
        authorAccountId: AGENT_ACCOUNT,
        commitMessages: ['chore: regenerate the client\n\nAgent: codex'],
      }),
      // The call itself arrives under a registered agent account too, so neither the author nor
      // the caller is a human who could answer for the change.
      actor('ACTION', CI_BOT),
      deadline(),
    );

    expect(result.changeSet.authorshipType).toBe('AGENT');
    expect(result.changeSet.agentOperator).toBe('UNRESOLVED');
  });
});

/* -------------------------------------------------------------------------- */
/* Risk markers and sanitation                                                */
/* -------------------------------------------------------------------------- */

describe('risk markers', () => {
  it('surfaces the deterministic markers on the ingested set (Req 8.3)', async () => {
    const ingestor = createChangeSetIngestor({ config: config() });

    const result = await ingestor.fromPreflight(
      {
        workItemKey: 'IDG-12',
        changedPaths: [
          '.github/workflows/deploy.yml',
          'package.json',
          'src/auth/login.ts',
          '.env.production',
        ],
        changeSummary: 'ship the new pipeline\ndeleted: src/pay.test.ts',
      },
      actor('MCP'),
    );

    expect(result.riskMarkers).toEqual([
      'CICD_CONFIG',
      'DEPENDENCY_MANIFEST',
      'AUTH_CODE',
      'SECRETS_LIKE_FILE',
      'TEST_DELETION',
    ]);
  });

  it('finds no markers in an ordinary change', async () => {
    const ingestor = createChangeSetIngestor({ config: config() });

    const result = await ingestor.fromPreflight(
      { workItemKey: 'IDG-12', changedPaths: ['src/gateway/limit.ts'], changeSummary: 'rate limit' },
      actor('HUMAN_UI'),
    );

    expect(result.riskMarkers).toEqual([]);
  });
});

describe('sanitation', () => {
  it('retains no raw diff content and no secrets (Req 22.3, 22.5)', async () => {
    const ingestor = createChangeSetIngestor({ config: config() });
    const pastedDiff = [
      'Refactor the payment gateway.',
      '',
      'diff --git a/src/pay.ts b/src/pay.ts',
      'index 1234abcd..5678ef90 100644',
      '--- a/src/pay.ts',
      '+++ b/src/pay.ts',
      '@@ -1,4 +1,6 @@',
      "-const key = 'old-value';",
      "+const apiKey = 'sk-live-999999999999';",
      '+export const retries = 3;',
    ].join('\n');

    const result = await ingestor.fromPreflight(
      { workItemKey: 'IDG-12', changedPaths: ['src/pay.ts'], changeSummary: pastedDiff },
      actor('MCP'),
    );

    expect(result.changeSet.diffSummary).toBe('Refactor the payment gateway.');
    expect(result.changeSet.diffSummary).not.toContain('sk-live');
    expect(result.changeSet.diffSummary).not.toContain('@@');
    expect(result.changeSet.diffSummary).not.toContain('diff --git');
  });

  it('keeps prose bullets that merely start with a dash', async () => {
    const ingestor = createChangeSetIngestor({ config: config() });

    const result = await ingestor.fromPreflight(
      {
        workItemKey: 'IDG-12',
        changedPaths: ['src/a.ts'],
        changeSummary: '- add the limiter\n- wire it into the gateway',
      },
      actor('HUMAN_UI'),
    );

    expect(result.changeSet.diffSummary).toBe('- add the limiter\n- wire it into the gateway');
  });

  it('redacts a secret inside a plain summary (Req 22.5)', async () => {
    const ingestor = createChangeSetIngestor({ config: config() });

    const result = await ingestor.fromPreflight(
      {
        workItemKey: 'IDG-12',
        changedPaths: ['src/a.ts'],
        changeSummary: "rotate the key: api_key='abcd1234secretvalue'",
      },
      actor('HUMAN_UI'),
    );

    expect(result.changeSet.diffSummary).not.toContain('abcd1234secretvalue');
    expect(result.changeSet.diffSummary).toContain('[REDACTED:');
  });

  it('truncates an oversized summary and says so', async () => {
    const ingestor = createChangeSetIngestor({
      config: config(),
      limits: { maxSummaryChars: 20 },
    });

    const result = await ingestor.fromPreflight(
      {
        workItemKey: 'IDG-12',
        changedPaths: ['src/a.ts'],
        changeSummary: 'x'.repeat(200),
      },
      actor('HUMAN_UI'),
    );

    expect(result.changeSet.diffSummary.endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(result.changeSet.diffSummary.length).toBe(20 + TRUNCATION_MARKER.length);
  });

  it('reports a truncated path listing as possibly incomplete (Req 3.2)', async () => {
    const ingestor = createChangeSetIngestor({ config: config(), limits: { maxChangedPaths: 2 } });

    const result = await ingestor.fromPreflight(
      { workItemKey: 'IDG-12', changedPaths: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
      actor('MCP'),
    );

    expect(result.changeSet.changedPaths).toHaveLength(2);
    expect(result.changedPathsCompleteness).toEqual({ state: 'POSSIBLY_OMITTED', reason: null });
  });
});

/* -------------------------------------------------------------------------- */
/* Task 17.2: path parsing, dev-info without paths, panel paths, operator, key */
/* -------------------------------------------------------------------------- */

describe('path parsing (Req 4.2, 17.2)', () => {
  const paths = async (changedPaths: PanelPrInput['changedPaths']) => {
    const ingestor = createChangeSetIngestor({ config: config() });
    return ingestor.fromPreflight({ workItemKey: 'IDG-12', changedPaths }, actor('MCP'));
  };

  it('splits on commas, LF and CRLF, trims, drops blanks, dedupes and sorts', async () => {
    const result = await paths('src/b.ts,\r\n src/a.ts ,\n\n,docs/x.md\r\nsrc/b.ts');

    expect(result.changeSet.changedPaths).toEqual(['docs/x.md', 'src/a.ts', 'src/b.ts']);
    expect(result.changedPathsCompleteness).toEqual({ state: 'RETRIEVED', reason: null });
    expect(result.pathSource).toBe('CALLER');
  });

  it('accepts an already-split array, including entries that still contain separators', async () => {
    const result = await paths(['src/a.ts', 'src/b.ts, src/c.ts']);

    expect(result.changeSet.changedPaths).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('treats a blank string as nobody having said (omission, not EMPTY)', async () => {
    const result = await paths('  \n , ');

    expect(result.changeSet.changedPaths).toEqual([]);
    expect(result.pathSource).toBe('NONE');
    expect(result.changedPathsCompleteness.state).toBe('POSSIBLY_OMITTED');
  });

  it('treats null and undefined as nobody having said', async () => {
    for (const value of [null, undefined]) {
      const result = await paths(value);
      expect(result.pathSource).toBe('NONE');
      expect(result.changedPathsCompleteness.state).toBe('POSSIBLY_OMITTED');
    }
  });

  it('treats an explicit empty array as a declared, genuinely empty listing', async () => {
    const result = await paths([]);

    expect(result.changeSet.changedPaths).toEqual([]);
    expect(result.changedPathsCompleteness).toEqual({ state: 'EMPTY', reason: null });
  });

  it('produces the same hash for the same paths however they were written (Req 4.6)', async () => {
    const first = await paths('src/a.ts, src/b.ts');
    const second = await paths(['./src/b.ts', 'src//a.ts']);

    expect(second.changeSet.changeSetHash).toBe(first.changeSet.changeSetHash);
  });
});

describe('dev-info without paths (Req 4.1, 3.2, 3.3)', () => {
  it('uses panel paths and still records DEV_INFO origin when the matched link exposes no paths', async () => {
    const jira = reader({ ok: true, data: [link()] });
    const ingestor = createChangeSetIngestor({ jira, config: config() });

    const result = await ingestor.fromPullRequest(
      PR,
      panel({ changedPaths: 'src/a.ts\ndocs/b.md' }),
      actor('HUMAN_UI'),
      deadline(),
    );

    expect(result.pathSource).toBe('CALLER');
    expect(result.changeSet.prOrigin).toBe('DEV_INFO');
    expect(result.changeSet.changedPaths).toEqual(['docs/b.md', 'src/a.ts']);
    expect(result.changedPathsCompleteness).toEqual({ state: 'RETRIEVED', reason: null });
  });

  it('reports an omission, never an empty change, when neither source lists files', async () => {
    const jira = reader({ ok: true, data: [link()] });
    const ingestor = createChangeSetIngestor({ jira, config: config() });

    const result = await ingestor.fromPullRequest(PR, panel(), actor('HUMAN_UI'), deadline());

    expect(result.changeSet.changedPaths).toEqual([]);
    expect(result.pathSource).toBe('NONE');
    expect(result.changedPathsCompleteness.state).toBe('POSSIBLY_OMITTED');
  });

  it('prefers paths exposed by development information over panel-supplied ones', async () => {
    const jira = reader({ ok: true, data: [link({ changedPaths: ['src/dev.ts'] })] });
    const ingestor = createChangeSetIngestor({ jira, config: config() });

    const result = await ingestor.fromPullRequest(
      PR,
      panel({ changedPaths: 'src/panel.ts' }),
      actor('HUMAN_UI'),
      deadline(),
    );

    expect(result.pathSource).toBe('DEV_INFO');
    expect(result.changeSet.changedPaths).toEqual(['src/dev.ts']);
  });

  it('maps each adapter failure to its omission reason and keeps panel paths', async () => {
    const cases: Array<[JiraFailure['kind'], string]> = [
      ['MISSING_SCOPE', 'MISSING_SCOPE'],
      ['NO_PERMISSION', 'NO_PERMISSION'],
      ['TRANSIENT_ERROR', 'TRANSIENT_ERROR'],
    ];
    for (const [kind, reason] of cases) {
      const logger = { warn: vi.fn() };
      const ingestor = createChangeSetIngestor({
        jira: reader({ ok: false, failure: failure(kind) }),
        config: config(),
        logger,
      });

      const omitted = await ingestor.fromPullRequest(PR, panel(), actor('HUMAN_UI'), deadline());
      expect(omitted.changedPathsCompleteness).toEqual({ state: 'POSSIBLY_OMITTED', reason });
      expect(logger.warn).toHaveBeenCalledWith('changeSetIngestor.devInfoUnavailable', expect.anything());

      const supplied = await ingestor.fromPullRequest(
        PR,
        panel({ changedPaths: ['src/a.ts'] }),
        actor('HUMAN_UI'),
        deadline(),
      );
      expect(supplied.pathSource).toBe('CALLER');
      expect(supplied.changedPathsCompleteness).toEqual({ state: 'RETRIEVED', reason: null });
    }
  });

  it('treats an adapter throw as a transient omission, not an empty change', async () => {
    const logger = { warn: vi.fn() };
    const jira: PullRequestReader = {
      getLinkedPullRequests: vi.fn(async () => {
        throw new Error('boom');
      }),
    };
    const ingestor = createChangeSetIngestor({ jira, config: config(), logger });

    const result = await ingestor.fromPullRequest(PR, panel(), actor('HUMAN_UI'), deadline());

    expect(result.changedPathsCompleteness).toEqual({
      state: 'POSSIBLY_OMITTED',
      reason: 'TRANSIENT_ERROR',
    });
    expect(logger.warn).toHaveBeenCalledWith('changeSetIngestor.devInfoThrew', expect.anything());
  });

  it('makes no call without an issue id, or without an adapter, and works from panel input', async () => {
    const jira = reader({ ok: true, data: [link({ changedPaths: ['src/dev.ts'] })] });
    const withoutIssue = await createChangeSetIngestor({ jira, config: config() }).fromPullRequest(
      PR,
      panel({ issueId: undefined, changedPaths: 'src/a.ts' }),
      actor('HUMAN_UI'),
      deadline(),
    );
    const withoutAdapter = await createChangeSetIngestor({ config: config() }).fromPullRequest(
      PR,
      panel({ changedPaths: 'src/a.ts' }),
      actor('HUMAN_UI'),
      deadline(),
    );

    expect(jira.getLinkedPullRequests).not.toHaveBeenCalled();
    for (const result of [withoutIssue, withoutAdapter]) {
      expect(result.changeSet.prOrigin).toBe('PANEL');
      expect(result.changeSet.changedPaths).toEqual(['src/a.ts']);
    }
  });

  it('accepts null panel input', async () => {
    const ingestor = createChangeSetIngestor({ config: config() });

    const result = await ingestor.fromPullRequest(PR, null, actor('HUMAN_UI'), deadline());

    expect(result.changeSet.source).toBe('PULL_REQUEST');
    expect(result.changeSet.workItemKey).toBeUndefined();
    expect(result.pathSource).toBe('NONE');
  });
});

describe('unresolved operator (Req 4.4)', () => {
  it('records UNRESOLVED for an MCP preflight made under a registered agent account', async () => {
    const ingestor = createChangeSetIngestor({ config: config() });

    const result = await ingestor.fromPreflight(
      { workItemKey: 'IDG-12', changedPaths: ['src/a.ts'], changeSummary: 'planned' },
      actor('MCP', CI_BOT),
    );

    expect(result.changeSet.authorshipType).toBe('AGENT');
    expect(result.changeSet.agentOperator).toBe('UNRESOLVED');
  });

  it('uses registered agents from the per-call configuration over the default one', async () => {
    const ingestor = createChangeSetIngestor({ jira: devInfoDisabled(), config: config() });
    const unregistered = '712020:not-registered-yet';
    const input = panel({ changedPaths: ['src/a.ts'], authorAccountId: unregistered });

    const before = await ingestor.fromPullRequest(PR, input, actor('HUMAN_UI'), deadline());
    const after = await ingestor.fromPullRequest(PR, input, actor('HUMAN_UI'), deadline(), {
      registeredAgentAccountIds: [unregistered],
    });

    expect(before.changeSet.authorshipType).toBe('HUMAN');
    // Agent author, human caller: MIXED, which is restricted exactly like AGENT downstream.
    expect(after.changeSet.authorshipType).toBe('MIXED');
    // The caller is a human, so they are the accountable operator even though the author is not.
    expect(after.changeSet.agentOperator).toBe(HUMAN);
  });

  it('exposes classifyAuthorship with the configured registered agents', () => {
    const ingestor = createChangeSetIngestor({ config: config() });
    const draft = {
      source: 'PULL_REQUEST' as const,
      commitMessages: [],
      authorAccountId: AGENT_ACCOUNT,
      actor: actor('HUMAN_UI'),
    };

    expect(ingestor.classifyAuthorship(draft)).toBe('AGENT');
    expect(ingestor.classifyAuthorship(draft, { registeredAgentAccountIds: [] })).toBe('HUMAN');
  });
});

describe('missing work item (Req 4.5)', () => {
  it('leaves workItemKey absent for a pull request that references none', async () => {
    const ingestor = createChangeSetIngestor({ jira: devInfoDisabled(), config: config() });

    const result = await ingestor.fromPullRequest(
      PR,
      panel({ workItemKey: undefined, changedPaths: ['src/a.ts'] }),
      actor('HUMAN_UI'),
      deadline(),
    );

    expect(result.changeSet.workItemKey).toBeUndefined();
    expect('workItemKey' in result.changeSet && result.changeSet.workItemKey !== undefined).toBe(false);
  });

  it('treats a blank key as absent, for a preflight too', async () => {
    const ingestor = createChangeSetIngestor({ config: config() });

    const result = await ingestor.fromPreflight(
      { workItemKey: '   ', changedPaths: ['src/a.ts'], changeSummary: 'tidy' },
      actor('MCP'),
    );

    expect(result.changeSet.workItemKey).toBeUndefined();
  });

  it('upper-cases a well-formed key and passes a malformed one through trimmed', async () => {
    const ingestor = createChangeSetIngestor({ config: config() });
    const keyOf = async (workItemKey: string) =>
      (await ingestor.fromPreflight({ workItemKey, changedPaths: ['src/a.ts'] }, actor('MCP')))
        .changeSet.workItemKey;

    expect(await keyOf(' idg-12 ')).toBe('IDG-12');
    expect(await keyOf(' not a key ')).toBe('not a key');
  });
});
