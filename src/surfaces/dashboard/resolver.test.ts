/**
 * Sanity tests for the Measurement Dashboard resolver (Req 19.1–19.6).
 *
 * The resolver is a surface, so what is worth asserting is not arithmetic — `aggregateMetrics`
 * owns that and has its own tests — but the five things a surface can get wrong:
 *
 * - a window bound the browser sent is validated *here*, before `aggregateMetrics` throws on it;
 * - an empty window comes back as "no data", not as a page of zeros;
 * - records the viewer may not read are reported as withheld, not quietly dropped;
 * - LLM spend comes from the spend guard, because no Decision_Record carries it;
 * - nothing secret-shaped reaches the response.
 *
 * The audit store and the spend guard are injected as fakes: no KVS, no Jira, no network. The
 * audit fake mirrors the real store's two behaviours the page depends on — window and project
 * scoping, then fail-closed permission filtering with counters — so a test that asserts on
 * `coverage` is asserting against the same contract the real store honours.
 *
 * Task 26.2 is the exhaustive resolver suite. These are the regressions that should surface with
 * this task rather than later.
 */

import { describe, expect, it } from 'vitest';

import { partitionChecks, projectKeyOf } from '../../core/metrics';
import type {
  Actor,
  ApprovalOutcomeRecord,
  AuthorshipType,
  ComponentKey,
  CoverageProviderKind,
  DecisionRecord,
  DriftScoreValue,
  ReasonCode,
  RecordedComponentScore,
  SpendSummary,
  Surface,
  Verdict,
  VerdictAction,
} from '../../core/types';
import type { AuditQuery, AuditQueryResult } from '../../services/auditStore';

// The UI's formatters and view model, imported so "renders as no data" is asserted against the
// code that actually renders it, and so a drift between the response and the page's types fails
// `npm run build` rather than showing `undefined` on a dashboard.
import { NO_DATA, formatDurationMs, formatShare } from '../../../static/dashboard/src/format';
import type { MetricsResult as UiMetricsResult } from '../../../static/dashboard/src/types';

import {
  MAX_TREND_POINTS,
  createDashboardResolver,
  spendInstantFor,
  validateMetricsRequest,
  type DashboardApprovalReader,
  type DashboardAuditReader,
  type DashboardGateReader,
  type DashboardLogger,
  type DashboardPermissionReader,
  type DashboardSpendReader,
  type MetricsRequest,
  type MetricsResponse,
  type MetricsResult,
} from './resolver';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const NOW = '2026-02-20T12:00:00.000Z';
const VIEWER: Actor = { accountId: 'acct-viewer', origin: 'HUMAN_UI' };
const PROJECT = 'IDG';

/** A credential-shaped string, to prove record text cannot ride out onto the page. */
const LEAKED_TOKEN = 'ghp_01234567890123456789abcdef';

const componentScores = (): Record<ComponentKey, RecordedComponentScore> => ({
  scope: { value: 0.2 },
  criteria: { value: 0.5 },
  blast: { value: 0.1 },
});

const verdictOf = (over: {
  id: string;
  action: VerdictAction;
  createdAt: string;
  authorshipType?: AuthorshipType;
  reasonCodes?: ReasonCode[];
  coverageProvider?: CoverageProviderKind | 'EXCLUDED';
  surface?: Surface;
  preflight?: boolean;
  driftScore?: DriftScoreValue;
  decidingRule?: string;
}): Verdict => ({
  id: over.id,
  action: over.action,
  driftScore: over.driftScore ?? 0.3,
  componentScores: componentScores(),
  matchedRules: [],
  reasonCodes: over.reasonCodes ?? [],
  decidingRule: over.decidingRule ?? 'THRESHOLD',
  contractVersion: 3,
  contractHash: 'hash-contract',
  changeSetHash: 'hash-change',
  configVersion: 1,
  authorshipType: over.authorshipType ?? 'HUMAN',
  preflight: over.preflight ?? false,
  coverageProvider: over.coverageProvider ?? 'FORGE_LLM',
  surface: over.surface ?? 'PANEL',
  createdAt: over.createdAt,
});

const verdictRecord = (
  workItemKey: string,
  verdict: Verdict,
): DecisionRecord => ({
  id: verdict.id,
  kind: 'VERDICT',
  workItemKey,
  verdict,
  preflight: verdict.preflight,
  writeBackState: 'DONE',
  actor: 'acct-author',
  createdAt: verdict.createdAt,
});

const approvalRecord = (
  workItemKey: string,
  approval: ApprovalOutcomeRecord,
  id: string,
): DecisionRecord => ({
  id,
  kind: 'APPROVAL_OUTCOME',
  workItemKey,
  approval,
  writeBackState: 'DONE',
  actor: approval.approver,
  createdAt: approval.at,
});

/**
 * One month of history for two work items:
 *
 * | Record | Work item | Outcome | Notes |
 * |---|---|---|---|
 * | `v-1` | IDG-1 | ALLOW | human, FORGE_LLM, panel |
 * | `v-2` | IDG-1 | ASK | agent, pre-flight, partial context, deterministic fallback |
 * | `v-3` | IDG-1 | ALLOW | agent, on the actual change — clears `v-2` (Req 19.3) |
 * | `v-4` | IDG-2 | BLOCK | mixed authorship, coverage excluded, score unavailable |
 * | `a-4` | IDG-2 | approved | 30 minutes after `v-4` |
 * | `v-old` | IDG-1 | BLOCK | before the window |
 * | `v-secret` | IDG-3 | ASK | deciding rule carries a credential-shaped string |
 */
const history = (): DecisionRecord[] => [
  verdictRecord('IDG-1', verdictOf({ id: 'v-1', action: 'ALLOW', createdAt: '2026-02-02T09:00:00.000Z' })),
  verdictRecord(
    'IDG-1',
    verdictOf({
      id: 'v-2',
      action: 'ASK',
      createdAt: '2026-02-03T09:00:00.000Z',
      authorshipType: 'AGENT',
      preflight: true,
      surface: 'MCP',
      coverageProvider: 'DETERMINISTIC',
      reasonCodes: ['PARTIAL_CONTEXT', 'COVERAGE_DETERMINISTIC_FALLBACK', 'LLM_BUDGET_EXHAUSTED'],
    }),
  ),
  verdictRecord(
    'IDG-1',
    verdictOf({
      id: 'v-3',
      action: 'ALLOW',
      createdAt: '2026-02-04T09:00:00.000Z',
      authorshipType: 'AGENT',
    }),
  ),
  verdictRecord(
    'IDG-2',
    verdictOf({
      id: 'v-4',
      action: 'BLOCK',
      createdAt: '2026-02-05T09:00:00.000Z',
      authorshipType: 'MIXED',
      coverageProvider: 'EXCLUDED',
      driftScore: 'UNAVAILABLE',
      decidingRule: 'PROTECTED_AREA',
    }),
  ),
  approvalRecord(
    'IDG-2',
    { approver: 'acct-approver', outcome: 'APPROVED', at: '2026-02-05T09:30:00.000Z' },
    'a-4',
  ),
  verdictRecord('IDG-1', verdictOf({ id: 'v-old', action: 'BLOCK', createdAt: '2026-01-01T09:00:00.000Z' })),
  verdictRecord(
    'IDG-3',
    verdictOf({
      id: 'v-secret',
      action: 'ASK',
      createdAt: '2026-02-06T09:00:00.000Z',
      decidingRule: `POLICY_DENY token=${LEAKED_TOKEN}`,
    }),
  ),
];

/* -------------------------------------------------------------------------- */
/* Fakes                                                                      */
/* -------------------------------------------------------------------------- */

interface FakeAudit extends DashboardAuditReader {
  readonly queries: AuditQuery[];
  readonly actors: Actor[];
}

/**
 * The audit store's read path, in miniature: project and window scoping, then the fail-closed
 * permission filter with its counters (Req 18.4, 19.5). `readable` defaults to everything.
 */
const auditOf = (
  records: readonly DecisionRecord[],
  options: { readonly readable?: (workItemKey: string) => boolean } = {},
): FakeAudit => {
  const queries: AuditQuery[] = [];
  const actors: Actor[] = [];
  const readable = options.readable ?? ((): boolean => true);

  return {
    queries,
    actors,
    query: async (query: AuditQuery, actor: Actor): Promise<AuditQueryResult> => {
      queries.push(query);
      actors.push(actor);

      const fromMs = query.fromInstant === undefined ? -Infinity : Date.parse(query.fromInstant);
      const toMs = query.toInstant === undefined ? Infinity : Date.parse(query.toInstant);

      const scoped = records.filter((record) => {
        if (
          query.projectKey !== undefined &&
          projectKeyOf(record.workItemKey)?.toUpperCase() !== query.projectKey.toUpperCase()
        ) {
          return false;
        }
        const at = Date.parse(record.createdAt);
        return at >= fromMs && at < toMs;
      });

      const kept: DecisionRecord[] = [];
      const decisions = new Map<string, boolean>();
      let withheldRecords = 0;
      let unattributedRecords = 0;

      for (const record of scoped) {
        const key = record.workItemKey ?? '';
        if (key === '') {
          unattributedRecords += 1;
          continue;
        }
        const allowed = readable(key);
        decisions.set(key.toUpperCase(), allowed);
        if (allowed) kept.push(record);
        else withheldRecords += 1;
      }

      const readableWorkItems = [...decisions.values()].filter(Boolean).length;

      return {
        scope: {
          ...(query.projectKey === undefined ? {} : { projectKey: query.projectKey }),
          ...(query.fromInstant === undefined ? {} : { fromInstant: query.fromInstant }),
          ...(query.toInstant === undefined ? {} : { toInstant: query.toInstant }),
        },
        records: kept,
        scanned: scoped.length,
        permissions: {
          readableWorkItems,
          deniedWorkItems: decisions.size - readableWorkItems,
          undeterminedWorkItems: 0,
          withheldRecords,
          unattributedRecords,
        },
      };
    },
  };
};

const throwingAudit = (): DashboardAuditReader => ({
  query: async (): Promise<AuditQueryResult> => {
    throw new Error('kvs unavailable');
  },
});

interface FakeSpend extends DashboardSpendReader {
  readonly calls: { environment: string; month: string; day?: string }[];
}

const SPEND: SpendSummary = {
  monthToDateUsd: 7.5,
  reservedUsd: 1.25,
  budgetUsd: 15,
  callsTodayByInstall: { 'install-alpha': 12, 'install-beta': 3 },
  rateSource: 'LIVE',
};

const spendOf = (summary: SpendSummary = SPEND): FakeSpend => {
  const calls: { environment: string; month: string; day?: string }[] = [];
  return {
    calls,
    usage: async (ctx): Promise<SpendSummary> => {
      calls.push({ environment: ctx.environment, month: ctx.month, ...(ctx.day === undefined ? {} : { day: ctx.day }) });
      return summary;
    },
  };
};

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

const resolverWith = (
  audit: DashboardAuditReader,
  spend?: DashboardSpendReader,
): ReturnType<typeof createDashboardResolver> =>
  createDashboardResolver({
    audit,
    ...(spend === undefined ? {} : { spend }),
    environment: 'development',
    now: () => NOW,
  });

const load = async (
  audit: DashboardAuditReader,
  payload: MetricsRequest = { projectKey: PROJECT },
  spend?: DashboardSpendReader,
): Promise<MetricsResult> =>
  resolverWith(audit, spend).getMetrics({
    payload,
    context: { accountId: VIEWER.accountId },
  });

/** Narrows to the success case, failing the test with the error body when it is not one. */
const expectOk = (result: MetricsResult): MetricsResponse => {
  if (!result.ok) {
    throw new Error(`expected metrics, got ${result.code}: ${JSON.stringify(result.fields)}`);
  }
  return result;
};

/* -------------------------------------------------------------------------- */
/* A populated window (Req 19.1–19.4)                                         */
/* -------------------------------------------------------------------------- */

describe('getMetrics over a populated window', () => {
  it('returns every figure the page renders, scoped to the project and window', async () => {
    const audit = auditOf(history());

    const data = expectOk(await load(audit));

    // The window the surface resolved is the window the store was asked for: 30 days back from
    // the injected instant, half-open.
    expect(audit.queries[0]).toMatchObject({
      projectKey: PROJECT,
      fromInstant: '2026-01-21T12:00:00.000Z',
      toInstant: NOW,
    });
    expect(audit.actors[0]).toEqual(VIEWER);
    expect(data.window).toEqual({
      fromInstant: '2026-01-21T12:00:00.000Z',
      toInstant: NOW,
      days: 30,
      defaulted: true,
    });

    // Req 19.1: five readable verdicts in window — ALLOW 2, ASK 2, BLOCK 1.
    expect(data.metrics.totals.verdicts).toBe(5);
    expect(data.metrics.verdictActions.counts).toMatchObject({ ALLOW: 2, ASK: 2, BLOCK: 1 });
    expect(data.metrics.rates.driftRate).toBeCloseTo(0.6, 10);
    expect(data.metrics.rates.allowRate).toBeCloseTo(0.4, 10);
    expect(data.metrics.rates.blockRate).toBeCloseTo(0.2, 10);

    // Req 19.1: one approval of three flagged verdicts, 30 minutes after the BLOCK.
    expect(data.metrics.overrides).toMatchObject({ approved: 1, rejected: 0, flaggedVerdicts: 3 });
    expect(data.metrics.approvalLatency.medianMs).toBe(30 * 60 * 1000);
    expect(data.metrics.approvalLatency.sampleCount).toBe(1);

    // Req 19.2: the authorship split.
    expect(data.metrics.authorshipSplit.AGENT).toMatchObject({
      verdicts: 2,
      drifted: 1,
      blocked: 0,
    });
    expect(data.metrics.authorshipSplit.AGENT.driftRate).toBeCloseTo(0.5, 10);
    expect(data.metrics.authorshipSplit.MIXED).toMatchObject({ verdicts: 1, blocked: 1 });

    // Req 19.3: the pre-flight ASK on IDG-1 was cleared by a later ALLOW on the same work item.
    expect(data.metrics.driftCaughtBeforeReview).toEqual({ preflightVerdicts: 1, workItems: 1 });

    // Req 19.4: partial context, the coverage-provider mix, and the budget counts.
    expect(data.metrics.rates.partialContextShare).toBeCloseTo(0.2, 10);
    expect(data.metrics.coverageProviders.counts).toMatchObject({
      FORGE_LLM: 3,
      DETERMINISTIC: 1,
      EXCLUDED: 1,
    });
    expect(data.metrics.budget).toMatchObject({
      llmBudgetExhausted: 1,
      coverageDeterministicFallback: 1,
    });

    // The record before the window is not counted anywhere.
    expect(data.coverage).toMatchObject({ scannedRecords: 6, includedRecords: 6, complete: true });
  });

  it('respects an explicit window and reports it back', async () => {
    const audit = auditOf(history());

    const data = expectOk(
      await load(audit, {
        projectKey: PROJECT,
        fromInstant: '2026-02-03T00:00:00.000Z',
        toInstant: '2026-02-05T00:00:00.000Z',
      }),
    );

    // Only `v-2` and `v-3` fall inside: the BLOCK on 2026-02-05 is excluded by the open bound.
    expect(data.metrics.totals.verdicts).toBe(2);
    expect(data.window).toMatchObject({ days: 2, defaulted: false });
    expect(data.metrics.verdictActions.counts).toMatchObject({ ASK: 1, ALLOW: 1, BLOCK: 0 });
  });

  it('conforms to the view model the UI renders', async () => {
    const data = expectOk(await load(auditOf(history()), { projectKey: PROJECT }, spendOf()));

    // A compile-time assertion: the UI's mirrored types must still accept the real response.
    const forUi: UiMetricsResult = data;

    expect(forUi.ok).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* An empty window renders "no data", not zeros                               */
/* -------------------------------------------------------------------------- */

describe('getMetrics over an empty window', () => {
  it('returns zero populations and a null median, which the page renders as "no data"', async () => {
    const data = expectOk(await load(auditOf([]), { projectKey: 'EMPTY' }, spendOf()));

    expect(data.metrics.totals.verdicts).toBe(0);
    expect(data.coverage).toMatchObject({ scannedRecords: 0, includedRecords: 0, complete: true });

    // `aggregateMetrics` defines a share over an empty population as 0 — correct as a number,
    // misleading as a figure. The page's formatter is what turns it into "no data", so that is
    // asserted here against the real response rather than trusted.
    expect(data.metrics.rates.driftRate).toBe(0);
    expect(formatShare(data.metrics.rates.driftRate, data.metrics.totals.verdicts)).toBe(NO_DATA);
    expect(formatShare(data.metrics.rates.blockRate, data.metrics.totals.verdicts)).toBe(NO_DATA);

    // Req 19.1: no approval could be paired, so the median is null — never 0 ms.
    expect(data.metrics.approvalLatency.medianMs).toBeNull();
    expect(formatDurationMs(data.metrics.approvalLatency.medianMs)).toBe(NO_DATA);

    // Spend is not record-derived, so it is still reported for an empty window.
    expect(data.spend.available).toBe(true);
    expect(data.spend.monthToDateUsd).toBe(7.5);
  });
});

/* -------------------------------------------------------------------------- */
/* Window and field validation at the surface                                 */
/* -------------------------------------------------------------------------- */

describe('request validation', () => {
  it('rejects an unparseable window bound before the core can throw on it', async () => {
    const audit = auditOf(history());

    const result = await load(audit, {
      projectKey: PROJECT,
      fromInstant: 'last tuesday',
    } as MetricsRequest);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('INVALID_REQUEST');
    expect(result.fields.map((field) => field.field)).toEqual(['fromInstant']);
    // The audit store was never asked: a bad bound cannot widen the window it never reached.
    expect(audit.queries).toHaveLength(0);
  });

  it('names a missing or malformed project key', async () => {
    const blank = await load(auditOf([]), {} as MetricsRequest);
    expect(blank.ok).toBe(false);
    if (!blank.ok) {
      expect(blank.fields.map((field) => field.field)).toEqual(['projectKey']);
    }

    const malformed = await load(auditOf([]), { projectKey: 'IDG; DROP' } as MetricsRequest);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.code).toBe('INVALID_REQUEST');
      expect(malformed.fields[0]?.field).toBe('projectKey');
    }
  });

  it('rejects an inverted window and one longer than the maximum', () => {
    const options = {
      nowMs: Date.parse(NOW),
      defaultWindowDays: 30,
      maxWindowDays: 365,
      defaultScanLimit: 1000,
      maxScanLimit: 5000,
    };

    const inverted = validateMetricsRequest(
      { projectKey: PROJECT, fromInstant: NOW, toInstant: '2026-02-01T00:00:00.000Z' },
      options,
    );
    expect(inverted).toMatchObject({
      ok: false,
      code: 'INVALID_REQUEST',
      fields: [{ field: 'toInstant' }],
    });

    // A start in the future collapses the window too, and names the field that was sent.
    const future = validateMetricsRequest(
      { projectKey: PROJECT, fromInstant: '2027-01-01T00:00:00.000Z' },
      options,
    );
    expect(future).toMatchObject({ ok: false, fields: [{ field: 'fromInstant' }] });

    const tooLong = validateMetricsRequest(
      {
        projectKey: PROJECT,
        fromInstant: '2020-01-01T00:00:00.000Z',
        toInstant: '2026-01-01T00:00:00.000Z',
      },
      options,
    );
    expect(tooLong).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });

    // A rejected `windowDays` is named rather than silently clamped.
    const badDays = validateMetricsRequest({ projectKey: PROJECT, windowDays: 0 }, options);
    expect(badDays).toMatchObject({ ok: false });
  });

  it('refuses an invocation with no authenticated account', async () => {
    const audit = auditOf(history());
    const result = await resolverWith(audit).getMetrics({
      payload: { projectKey: PROJECT },
      context: {},
    });

    expect(result).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    expect(audit.queries).toHaveLength(0);
  });

  it('reports an audit read that failed instead of rejecting', async () => {
    const result = await load(throwingAudit());

    expect(result).toMatchObject({ ok: false, code: 'AUDIT_UNAVAILABLE' });
  });
});

/* -------------------------------------------------------------------------- */
/* Withheld records are surfaced (Req 18.4, 19.5)                             */
/* -------------------------------------------------------------------------- */

describe('permission-filtered coverage', () => {
  it('excludes records the viewer cannot read and says how many were withheld', async () => {
    const audit = auditOf(history(), { readable: (key) => key.toUpperCase() !== 'IDG-2' });

    const data = expectOk(await load(audit));

    // IDG-2's BLOCK and its approval are withheld, so neither reaches any figure.
    expect(data.metrics.totals.verdicts).toBe(4);
    expect(data.metrics.verdictActions.counts.BLOCK).toBe(0);
    expect(data.metrics.totals.approvalOutcomes).toBe(0);
    expect(data.metrics.approvalLatency.medianMs).toBeNull();

    // And the page is told, rather than being handed a short list that looks complete.
    expect(data.coverage.complete).toBe(false);
    expect(data.coverage.scannedRecords).toBe(6);
    expect(data.coverage.includedRecords).toBe(4);
    expect(data.coverage.permissions).toMatchObject({
      withheldRecords: 2,
      deniedWorkItems: 1,
      readableWorkItems: 2,
      undeterminedWorkItems: 0,
    });
  });

  it('computes every figure as if the withheld records did not exist (Req 19.5)', async () => {
    const readable = (key: string): boolean => key.toUpperCase() === 'IDG-1';

    const filtered = expectOk(await load(auditOf(history(), { readable })));
    // The same window over a history that only ever contained the readable work item.
    const baseline = expectOk(
      await load(auditOf(history().filter((record) => record.workItemKey === 'IDG-1'))),
    );

    // Deep equality across *every* dimension — rates, authorship, coverage providers, partial
    // context, budget counts, deciding rules, overrides, latency — not a hand-picked subset.
    expect(filtered.metrics).toEqual(baseline.metrics);
    expect(filtered.integrity).toEqual({ consistent: true, failures: [] });

    // Spelled out for the dimensions that only the withheld work items (IDG-2, IDG-3) touched.
    expect(filtered.metrics.totals.verdicts).toBe(3);
    expect(filtered.metrics.verdictActions.counts).toMatchObject({ ALLOW: 2, ASK: 1, BLOCK: 0 });
    expect(filtered.metrics.authorshipSplit.MIXED.verdicts).toBe(0);
    expect(filtered.metrics.coverageProviders.counts.EXCLUDED).toBe(0);
    expect(filtered.metrics.totals.approvalOutcomes).toBe(0);
    expect(filtered.metrics.overrides).toMatchObject({ approved: 0, rejected: 0 });
    expect(Object.keys(filtered.metrics.decidingRules.counts)).not.toContain('PROTECTED_AREA');
    expect(Object.keys(filtered.metrics.decidingRules.counts)).toEqual(['THRESHOLD']);
    expect(JSON.stringify(filtered)).not.toContain('REDACTED');

    // Three records (IDG-2's two, IDG-3's one) were withheld, and the page is told so.
    expect(filtered.coverage).toMatchObject({
      scannedRecords: 6,
      includedRecords: 3,
      complete: false,
      permissions: { withheldRecords: 3, deniedWorkItems: 2, readableWorkItems: 1 },
    });
  });

  it('reports no figures, but still an honest coverage caveat, when nothing is readable', async () => {
    const data = expectOk(await load(auditOf(history(), { readable: () => false })));

    expect(data.metrics.totals.verdicts).toBe(0);
    expect(data.metrics.totals.approvalOutcomes).toBe(0);
    expect(data.metrics.verdictActions.counts).toMatchObject({ ALLOW: 0, ASK: 0, BLOCK: 0 });
    expect(data.metrics.driftCaughtBeforeReview).toEqual({ preflightVerdicts: 0, workItems: 0 });
    expect(data.metrics.approvalLatency.medianMs).toBeNull();
    expect(data.metrics.budget).toMatchObject({
      llmBudgetExhausted: 0,
      coverageDeterministicFallback: 0,
    });

    expect(data.coverage).toMatchObject({
      scannedRecords: 6,
      includedRecords: 0,
      complete: false,
      permissions: { withheldRecords: 6, deniedWorkItems: 3, readableWorkItems: 0 },
    });
    expect(data.integrity.consistent).toBe(true);
  });

  it('never hands the metrics core a record the audit read did not return', async () => {
    const withheld = history().filter((record) => record.workItemKey === 'IDG-3');
    const audit = auditOf(history(), { readable: (key) => key.toUpperCase() !== 'IDG-3' });

    const data = expectOk(await load(audit));
    const serialized = JSON.stringify(data);

    // `v-secret` is withheld, so even its redacted form must not appear in the response.
    expect(withheld).toHaveLength(1);
    expect(Object.keys(data.metrics.decidingRules.counts)).toEqual(['PROTECTED_AREA', 'THRESHOLD']);
    expect(serialized).not.toContain('REDACTED');
    expect(serialized).not.toContain('token=');
    expect(data.metrics.totals.verdicts).toBe(4);
  });

  it('queries as the viewing account, so the store applies that account’s permissions', async () => {
    const audit = auditOf(history());

    await resolverWith(audit).getMetrics({
      payload: { projectKey: PROJECT },
      context: { accountId: 'acct-other-viewer' },
    });

    expect(audit.actors).toEqual([{ accountId: 'acct-other-viewer', origin: 'HUMAN_UI' }]);
  });

  it('flags a scan that hit its limit, so the window is not read as complete', async () => {
    const audit = auditOf(history());

    const data = expectOk(await load(audit, { projectKey: PROJECT, limit: 6 } as MetricsRequest));

    expect(audit.queries[0]?.limit).toBe(6);
    expect(data.coverage.truncated).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* LLM spend comes from the spend guard (Req 19.4)                            */
/* -------------------------------------------------------------------------- */

describe('spend', () => {
  it('reads month-to-date spend from the spend guard, not from records', async () => {
    const spend = spendOf();

    const data = expectOk(await load(auditOf(history()), { projectKey: PROJECT }, spend));

    // The month and day come from the window the page is showing, bounded by now.
    expect(spend.calls).toEqual([
      { environment: 'development', month: '2026-02', day: '2026-02-20' },
    ]);
    expect(data.spend).toEqual({
      available: true,
      month: '2026-02',
      day: '2026-02-20',
      monthToDateUsd: 7.5,
      reservedUsd: 1.25,
      budgetUsd: 15,
      // Projected: the per-installation keys stay on the admin page.
      callsToday: 15,
      installations: 2,
      rateSource: 'LIVE',
    });
  });

  it('reports spend as unavailable rather than as $0 when no ledger is wired', async () => {
    const data = expectOk(await load(auditOf(history())));

    expect(data.spend.available).toBe(false);
    expect(data.spend.month).toBe('2026-02');
    expect(data.metrics.totals.verdicts).toBeGreaterThan(0);
  });

  it('reports spend as unavailable when the ledger read fails', async () => {
    const failing: DashboardSpendReader = {
      usage: async (): Promise<SpendSummary> => {
        throw new Error('sql down');
      },
    };

    const data = expectOk(await load(auditOf(history()), { projectKey: PROJECT }, failing));

    expect(data.spend.available).toBe(false);
    expect(data.spend.monthToDateUsd).toBe(0);
  });

  it('bounds the spend month by the window, not by today', () => {
    const past = Date.parse('2026-01-31T23:59:59.999Z');
    const windowStart = Date.parse('2026-01-01T00:00:00.000Z');
    const windowEnd = Date.parse('2026-02-01T00:00:00.000Z');

    // A window entirely in the past reports the month it ends in.
    expect(spendInstantFor(windowStart, windowEnd, Date.parse(NOW))).toBe(past);
    // A window that runs past now reports now.
    expect(spendInstantFor(windowStart, Date.parse('2026-03-01T00:00:00.000Z'), Date.parse(NOW))).toBe(
      Date.parse(NOW),
    );
  });
});

/* -------------------------------------------------------------------------- */
/* The partition invariant (Req 19.6)                                         */
/* -------------------------------------------------------------------------- */

describe('integrity', () => {
  it('every dimension of the returned figures partitions its population', async () => {
    const data = expectOk(await load(auditOf(history())));

    for (const check of partitionChecks(data.metrics)) {
      const summed = check.partition.keys.reduce(
        (total, key) => total + (check.partition.counts[key] ?? 0),
        0,
      );
      expect(summed, `${check.dimension} must sum to ${check.expectedTotal}`).toBe(
        check.expectedTotal,
      );
    }

    // Req 19.6 as the page sees it: ALLOW + ASK + BLOCK equals the verdict count.
    const actions = data.metrics.verdictActions.counts;
    expect(actions.ALLOW + actions.ASK + actions.BLOCK + actions.UNKNOWN).toBe(
      data.metrics.totals.verdicts,
    );
    expect(data.integrity).toEqual({ consistent: true, failures: [] });
  });
});

/* -------------------------------------------------------------------------- */
/* Nothing secret leaves the resolver (Req 22.4, 22.5)                        */
/* -------------------------------------------------------------------------- */

describe('response contents', () => {
  it('carries no credential-shaped record text and no installation ids', async () => {
    const spend = spendOf();

    const data = expectOk(await load(auditOf(history()), { projectKey: 'IDG' }, spend));
    const serialized = JSON.stringify(data);

    // The deciding rule is the one record-derived output key, and it arrives redacted.
    expect(serialized).not.toContain(LEAKED_TOKEN);
    expect(Object.keys(data.metrics.decidingRules.counts).join(' ')).toContain('REDACTED');

    // Installation ids are in the SpendSummary and must not be forwarded.
    expect(serialized).not.toContain('install-alpha');
    expect(serialized).not.toContain('install-beta');

    // Nor does anything carry a work item key, an account id, or free text off a record. The one
    // exception is the governance-insights section, which identifies users by account ID
    // (Req 26.4); everything outside it stays free of account IDs.
    const outsideInsights = JSON.stringify({ ...data, insights: undefined });
    expect(outsideInsights).not.toContain('acct-author');
    expect(outsideInsights).not.toContain('acct-approver');
    expect(outsideInsights).not.toMatch(/acct-/);

    // Inside `insights`, the only identifiers allowed are account IDs taken from the fixture
    // records (Req 26.4). No credential text, no installation id, and no other account.
    const insights = JSON.stringify(data.insights);
    expect(insights).not.toContain(LEAKED_TOKEN);
    expect(insights).not.toContain('install-');
    const accountIds = new Set(insights.match(/acct-[A-Za-z0-9-]+/g) ?? []);
    for (const id of accountIds) {
      expect(['acct-author', 'acct-approver']).toContain(id);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Gate failures (Req 24.14)                                                  */
/* -------------------------------------------------------------------------- */

describe('gate failures', () => {
  type BrowseAnswer = 'YES' | 'NO' | 'FAILED' | 'THROWS';

  interface FakeGateLog extends DashboardGateReader {
    readonly calls: { projectKey: string; fromIso: string; toIso: string }[];
  }

  const gateLogOf = (failures: readonly string[]): FakeGateLog => {
    const calls: FakeGateLog['calls'] = [];
    return {
      calls,
      countFailures: async (projectKey, fromIso, toIso) => {
        calls.push({ projectKey, fromIso, toIso });
        return failures.map((workItemKey) => ({ workItemKey }));
      },
    };
  };

  const permissionsOf = (
    answers: Readonly<Record<string, BrowseAnswer>>,
  ): DashboardPermissionReader & { readonly asked: string[] } => {
    const asked: string[] = [];
    return {
      asked,
      canBrowse: async (workItemKey) => {
        asked.push(workItemKey);
        const answer = answers[workItemKey] ?? 'NO';
        if (answer === 'THROWS') throw new Error('jira down');
        if (answer === 'FAILED') {
          return {
            ok: false,
            failure: { kind: 'TRANSIENT_ERROR' },
          } as unknown as Awaited<ReturnType<DashboardPermissionReader['canBrowse']>>;
        }
        return { ok: true, data: answer === 'YES' };
      },
    };
  };

  const gateResolver = (
    gateLog: DashboardGateReader | undefined,
    permissions: DashboardPermissionReader | undefined,
    extra: { logger?: DashboardLogger; maxGateWorkItemChecks?: number } = {},
  ): ReturnType<typeof createDashboardResolver> =>
    createDashboardResolver({
      audit: auditOf(history()),
      ...(gateLog === undefined ? {} : { gateLog }),
      ...(permissions === undefined ? {} : { permissions }),
      environment: 'development',
      now: () => NOW,
      clock: () => 0,
      ...extra,
    });

  const loadGate = async (
    resolver: ReturnType<typeof createDashboardResolver>,
  ): Promise<MetricsResponse> =>
    expectOk(
      await resolver.getMetrics({
        payload: { projectKey: PROJECT },
        context: { accountId: VIEWER.accountId },
      }),
    );

  it('counts one per FAIL entry, asks the log for the selected project and window', async () => {
    const log = gateLogOf(['IDG-1', 'IDG-1', 'IDG-2']);
    const permissions = permissionsOf({ 'IDG-1': 'YES', 'IDG-2': 'YES' });

    const data = await loadGate(gateResolver(log, permissions));

    expect(data.gateFailures).toEqual({
      available: true,
      count: 3,
      withheldFailures: 0,
      complete: true,
    });
    expect(log.calls).toEqual([
      {
        projectKey: PROJECT,
        fromIso: data.window.fromInstant,
        toIso: data.window.toInstant,
      },
    ]);
    // One browse check per distinct work item, not per entry.
    expect([...permissions.asked].sort()).toEqual(['IDG-1', 'IDG-2']);
  });

  it('excludes failures on work items the viewer cannot read and says it did', async () => {
    const log = gateLogOf(['IDG-1', 'IDG-2', 'IDG-2', 'IDG-3']);
    const permissions = permissionsOf({ 'IDG-1': 'YES', 'IDG-2': 'NO', 'IDG-3': 'YES' });

    const { gateFailures } = await loadGate(gateResolver(log, permissions));

    expect(gateFailures).toEqual({
      available: true,
      count: 2,
      withheldFailures: 2,
      complete: false,
    });
  });

  it.each<BrowseAnswer>(['FAILED', 'THROWS'])(
    'withholds a work item whose browse check %s, rather than counting it',
    async (answer) => {
      const log = gateLogOf(['IDG-1', 'IDG-2']);
      const permissions = permissionsOf({ 'IDG-1': 'YES', 'IDG-2': answer });

      const { gateFailures } = await loadGate(gateResolver(log, permissions));

      expect(gateFailures).toEqual({
        available: true,
        count: 1,
        withheldFailures: 1,
        complete: false,
      });
    },
  );

  it('reports zero as a real zero when the log has no failures', async () => {
    const { gateFailures } = await loadGate(
      gateResolver(gateLogOf([]), permissionsOf({})),
    );

    expect(gateFailures).toEqual({ available: true, count: 0, withheldFailures: 0, complete: true });
  });

  it('withholds work items beyond the per-request check cap instead of counting them', async () => {
    const log = gateLogOf(['IDG-1', 'IDG-2', 'IDG-3']);
    const permissions = permissionsOf({ 'IDG-1': 'YES', 'IDG-2': 'YES', 'IDG-3': 'YES' });

    const { gateFailures } = await loadGate(
      gateResolver(log, permissions, { maxGateWorkItemChecks: 2 }),
    );

    expect(permissions.asked).toHaveLength(2);
    expect(gateFailures).toMatchObject({ available: true, count: 2, withheldFailures: 1, complete: false });
  });

  it('is unavailable, never an unfiltered count, when no permission reader is wired', async () => {
    const log = gateLogOf(['IDG-1']);

    const { gateFailures } = await loadGate(gateResolver(log, undefined));

    expect(gateFailures).toEqual({
      available: false,
      count: 0,
      withheldFailures: 0,
      complete: false,
    });
    expect(log.calls).toHaveLength(0);
  });

  it('is unavailable when no gate log is wired', async () => {
    const { gateFailures } = await loadGate(gateResolver(undefined, permissionsOf({})));

    expect(gateFailures.available).toBe(false);
    expect(gateFailures.count).toBe(0);
  });

  it('is unavailable, and the rest of the page still loads, when the log cannot be read', async () => {
    const warnings: string[] = [];
    const log: DashboardGateReader = {
      countFailures: async () => {
        throw new Error('kvs unavailable');
      },
    };

    const data = await loadGate(
      gateResolver(log, permissionsOf({}), {
        logger: { warn: (event) => void warnings.push(event) },
      }),
    );

    expect(data.gateFailures.available).toBe(false);
    expect(data.metrics.totals.verdicts).toBe(5);
    expect(warnings).toContain('dashboard.gateLogUnavailable');
  });

  it('puts no work item key or account id into the response or the logs', async () => {
    const details: unknown[] = [];
    const log = gateLogOf(['IDG-1', 'IDG-2']);

    const data = await loadGate(
      gateResolver(log, permissionsOf({ 'IDG-1': 'YES' }), {
        logger: { warn: (_event, detail) => void details.push(detail) },
      }),
    );

    expect(Object.keys(data.gateFailures).sort()).toEqual([
      'available',
      'complete',
      'count',
      'withheldFailures',
    ]);
    expect(JSON.stringify(details)).not.toContain('IDG-2');
  });

  it('is assignable to the page view model', async () => {
    const data = await loadGate(
      gateResolver(gateLogOf(['IDG-1']), permissionsOf({ 'IDG-1': 'YES' })),
    );

    const ui: UiMetricsResult = data;

    expect(ui.ok && ui.gateFailures.count).toBe(1);
  });
});

/* -------------------------------------------------------------------------- */
/* Governance insights (Req 26, 23.4)                                         */
/* -------------------------------------------------------------------------- */

describe('governance insights', () => {
  const agentFlag = (
    id: string,
    workItemKey: string,
    actor: string,
    action: VerdictAction,
    createdAt: string,
    driftScore = 0.3,
  ): DecisionRecord => ({
    ...verdictRecord(
      workItemKey,
      verdictOf({ id, action, createdAt, authorshipType: 'AGENT', driftScore }),
    ),
    actor,
  });

  const approved = (workItemKey: string, approver: string, id: string, at: string): DecisionRecord =>
    approvalRecord(workItemKey, { approver, outcome: 'APPROVED', at }, id);

  /**
   * IDG-1 is readable and IDG-2 is not. The hidden work item is built to trip every insight if
   * it were counted: three agent verdicts for one operator and five approvals by one approver.
   */
  const insightHistory = (): DecisionRecord[] => [
    agentFlag('iv-1', 'IDG-1', 'acct-op-1', 'ASK', '2026-02-10T08:00:00.000Z', 0.4),
    agentFlag('iv-2', 'IDG-1', 'acct-op-1', 'BLOCK', '2026-02-10T09:00:00.000Z', 0.6),
    agentFlag('iv-3', 'IDG-1', 'acct-op-1', 'ASK', '2026-02-10T10:00:00.000Z', 0.5),
    approved('IDG-1', 'acct-approver-a', 'req-1.approval', '2026-02-10T10:00:30.000Z'),
    agentFlag('hv-1', 'IDG-2', 'acct-op-hidden', 'BLOCK', '2026-02-11T08:00:00.000Z', 0.9),
    agentFlag('hv-2', 'IDG-2', 'acct-op-hidden', 'BLOCK', '2026-02-11T09:00:00.000Z', 0.8),
    agentFlag('hv-3', 'IDG-2', 'acct-op-hidden', 'ASK', '2026-02-11T10:00:00.000Z', 0.7),
    ...[1, 2, 3, 4, 5].map((n) =>
      approved('IDG-2', 'acct-hidden-approver', `hidden-req-${n}.approval`, `2026-02-11T1${n}:00:10.000Z`),
    ),
  ];

  const onlyIdg1 = (key: string): boolean => key.toUpperCase() === 'IDG-1';

  interface FakeApprovalReader extends DashboardApprovalReader {
    readonly asked: string[];
  }

  const approvalReaderOf = (
    createdAtById: Readonly<Record<string, string>>,
    options: { readonly throws?: boolean } = {},
  ): FakeApprovalReader => {
    const asked: string[] = [];
    return {
      asked,
      get: async (id) => {
        asked.push(id);
        if (options.throws === true) throw new Error('kvs down');
        const createdAt = createdAtById[id];
        return createdAt === undefined
          ? null
          : ({ id, createdAt } as unknown as NonNullable<Awaited<ReturnType<DashboardApprovalReader['get']>>>);
      },
    };
  };

  const loadInsights = async (
    audit: DashboardAuditReader,
    payload: MetricsRequest = { projectKey: PROJECT },
    approvalRequests?: DashboardApprovalReader,
    logger?: DashboardLogger,
  ): Promise<MetricsResult> =>
    createDashboardResolver({
      audit,
      ...(approvalRequests === undefined ? {} : { approvalRequests }),
      ...(logger === undefined ? {} : { logger }),
      environment: 'development',
      now: () => NOW,
    }).getMetrics({ payload, context: { accountId: VIEWER.accountId } });

  it('computes every insight from readable records only (Req 26.4)', async () => {
    const audit = auditOf(insightHistory(), { readable: onlyIdg1 });

    const data = expectOk(await loadInsights(audit));

    expect(data.insights.repeatDrifters).toEqual([{ accountId: 'acct-op-1', verdictCount: 3 }]);
    expect(data.insights.approverConcentration).toMatchObject({
      approvals: 1,
      topApprover: { accountId: 'acct-approver-a', approvals: 1 },
      flagged: false,
    });
    expect(data.insights.rapidApprovals).toMatchObject({ approvals: 1 });

    // Nothing about the unreadable work item reaches the response, in any section.
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain('acct-op-hidden');
    expect(serialized).not.toContain('acct-hidden-approver');
    expect(serialized).not.toContain('hv-1');
  });

  it('would count the hidden records if they were readable, so the exclusion is the filter’s', async () => {
    const data = expectOk(await loadInsights(auditOf(insightHistory())));

    expect(data.insights.repeatDrifters.map((d) => d.accountId)).toEqual([
      'acct-op-1',
      'acct-op-hidden',
    ]);
    expect(data.insights.approverConcentration).toMatchObject({
      approvals: 6,
      topApprover: { accountId: 'acct-hidden-approver', approvals: 5 },
      flagged: true,
    });
  });

  it('flags approver concentration at five approvals and a 60 percent share (Req 26.2)', async () => {
    const records = [
      ...[1, 2, 3, 4].map((n) =>
        approved('IDG-1', 'acct-approver-a', `r-${n}.approval`, `2026-02-10T0${n}:00:00.000Z`),
      ),
      approved('IDG-1', 'acct-approver-b', 'r-5.approval', '2026-02-10T05:00:00.000Z'),
      approved('IDG-1', 'acct-approver-b', 'r-6.approval', '2026-02-10T06:00:00.000Z'),
    ];

    const data = expectOk(await loadInsights(auditOf(records)));

    // 4 of 6 approvals is 0.667: at least five approvals and at least 0.6, so flagged.
    expect(data.insights.approverConcentration).toMatchObject({
      approvals: 6,
      topApprover: { accountId: 'acct-approver-a', approvals: 4 },
      flagged: true,
    });
  });

  it('uses the stored approval request time when it can read it (Req 26.1)', async () => {
    const audit = auditOf(insightHistory(), { readable: onlyIdg1 });
    const requests = approvalReaderOf({
      'req-1': '2026-02-10T09:30:00.000Z',
      'hidden-req-1': '2026-02-11T10:00:00.000Z',
    });

    const withTiming = expectOk(await loadInsights(audit, { projectKey: PROJECT }, requests));
    const withoutTiming = expectOk(await loadInsights(audit));

    // Approved 30 s after the latest flagged verdict, but 30 minutes after the request itself.
    expect(withoutTiming.insights.rapidApprovals).toMatchObject({ approvals: 1, rapid: 1 });
    expect(withoutTiming.insights.approvalTimings).toEqual({
      available: false,
      requested: 1,
      loaded: 0,
    });
    expect(withTiming.insights.rapidApprovals).toMatchObject({ approvals: 1, rapid: 0 });
    expect(withTiming.insights.approvalTimings).toEqual({ available: true, requested: 1, loaded: 1 });

    // Only the request behind a readable approval was ever read.
    expect(requests.asked).toEqual(['req-1']);
  });

  it('falls back to verdict timing, and says so, when a request cannot be read', async () => {
    const warnings: string[] = [];
    const data = expectOk(
      await loadInsights(
        auditOf(insightHistory(), { readable: onlyIdg1 }),
        { projectKey: PROJECT },
        approvalReaderOf({}, { throws: true }),
        { warn: (event) => void warnings.push(event) },
      ),
    );

    expect(data.insights.approvalTimings).toEqual({ available: true, requested: 1, loaded: 0 });
    expect(data.insights.rapidApprovals.rapid).toBe(1);
    expect(warnings).toContain('dashboard.approvalTimingUnavailable');
  });

  it('returns the drift trend of one readable work item, oldest first (Req 23.4)', async () => {
    const data = expectOk(
      await loadInsights(auditOf(insightHistory(), { readable: onlyIdg1 }), {
        projectKey: PROJECT,
        workItemKey: 'idg-1',
      }),
    );

    expect(data.insights.driftTrend).toMatchObject({
      workItemKey: 'IDG-1',
      omittedPoints: 0,
      unscored: 0,
    });
    expect(data.insights.driftTrend?.points.map((p) => [p.verdictId, p.driftScore, p.action])).toEqual([
      ['iv-1', 0.4, 'ASK'],
      ['iv-2', 0.6, 'BLOCK'],
      ['iv-3', 0.5, 'ASK'],
    ]);
  });

  it('returns an empty trend, not the points, for a work item the viewer cannot read (Req 26.4)', async () => {
    const data = expectOk(
      await loadInsights(auditOf(insightHistory(), { readable: onlyIdg1 }), {
        projectKey: PROJECT,
        workItemKey: 'IDG-2',
      }),
    );

    expect(data.insights.driftTrend).toEqual({
      workItemKey: 'IDG-2',
      points: [],
      omittedPoints: 0,
      unscored: 0,
    });
  });

  it('omits the trend when no work item was asked for', async () => {
    const data = expectOk(await loadInsights(auditOf(insightHistory())));

    expect(data.insights.driftTrend).toBeNull();
  });

  it('bounds the trend to the latest points and counts the rest', async () => {
    const many = Array.from({ length: MAX_TREND_POINTS + 5 }, (_, n) =>
      agentFlag(
        `t-${String(n).padStart(3, '0')}`,
        'IDG-1',
        'acct-op-1',
        'ASK',
        new Date(Date.parse('2026-02-01T00:00:00.000Z') + n * 60_000).toISOString(),
      ),
    );

    const data = expectOk(
      await loadInsights(auditOf(many), { projectKey: PROJECT, workItemKey: 'IDG-1' }),
    );

    expect(data.insights.driftTrend?.points).toHaveLength(MAX_TREND_POINTS);
    expect(data.insights.driftTrend?.omittedPoints).toBe(5);
    expect(data.insights.driftTrend?.points[0]?.verdictId).toBe('t-005');
  });

  it('names a work item key that is malformed or from another project', async () => {
    const malformed = await loadInsights(auditOf([]), { projectKey: PROJECT, workItemKey: 'nope' });
    const foreign = await loadInsights(auditOf([]), { projectKey: PROJECT, workItemKey: 'OTHER-1' });

    for (const result of [malformed, foreign]) {
      expect(result).toMatchObject({
        ok: false,
        code: 'INVALID_REQUEST',
        fields: [{ field: 'workItemKey' }],
      });
    }
  });

  it('is identical for any order of the same records (Req 26.5)', async () => {
    const forward = expectOk(
      await loadInsights(auditOf(insightHistory()), { projectKey: PROJECT, workItemKey: 'IDG-1' }),
    );
    const reversed = expectOk(
      await loadInsights(auditOf(insightHistory().reverse()), {
        projectKey: PROJECT,
        workItemKey: 'IDG-1',
      }),
    );

    expect(reversed.insights).toEqual(forward.insights);
  });

  it('reports empty insights as real zeros over empty populations', async () => {
    const data = expectOk(await loadInsights(auditOf([]), { projectKey: 'EMPTY' }));

    expect(data.insights.rapidApprovals).toMatchObject({ approvals: 0, rapid: 0, share: 0 });
    expect(data.insights.approverConcentration).toMatchObject({
      approvals: 0,
      topApprover: null,
      flagged: false,
    });
    expect(data.insights.repeatDrifters).toEqual([]);
    // The page renders the empty share as "No data", never as 0%.
    expect(formatShare(data.insights.rapidApprovals.share, data.insights.rapidApprovals.approvals)).toBe(
      NO_DATA,
    );
  });

  it('is assignable to the page view model', async () => {
    const data = expectOk(
      await loadInsights(auditOf(insightHistory()), { projectKey: PROJECT, workItemKey: 'IDG-1' }),
    );

    const ui: UiMetricsResult = data;

    expect(ui.ok && ui.insights.repeatDrifters.length).toBe(2);
  });
});
