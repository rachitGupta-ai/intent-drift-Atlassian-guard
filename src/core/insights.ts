/**
 * Governance insights and the drift trend (Req 26.1–26.3, 23.4).
 *
 * Four pure functions over Decision_Records the viewing user may read. Reading permission
 * (Req 26.4) and the project / time-range scope are the caller's job, exactly as for
 * `aggregateMetrics`: this module counts what it is given and names users by account ID only.
 *
 * - {@link rapidApprovals}: approvals decided under {@link RAPID_APPROVAL_THRESHOLD_MS} after the
 *   Approval_Request was created (Req 26.1).
 * - {@link approverConcentration}: the most frequent approver's share of approvals, flagged at
 *   {@link CONCENTRATION_MIN_APPROVALS} approvals and a share of at least
 *   {@link CONCENTRATION_MIN_SHARE} (Req 26.2).
 * - {@link repeatDrifters}: accounts with at least {@link REPEAT_DRIFTER_MIN_VERDICTS} ASK or
 *   BLOCK Verdicts on AGENT-authored Change_Sets (Req 26.3).
 * - {@link driftTrend}: the Drift_Score series of one work item in creation order (Req 23.4).
 *
 * ## Order independence (Req 26.5)
 *
 * Every function sorts its input into one canonical order before aggregating — instant, then
 * record id, then kind, then actor — with a final tie-break on the serialized record so even
 * records that agree on all of those still sort the same way. Counts are then taken with
 * explicit tie rules (smallest account ID wins a tie for top approver; ties between drifters are
 * broken by account ID), and identifiers are compared by UTF-16 code unit rather than by locale,
 * so the output of any permutation of the same records is deep-equal.
 *
 * ## What the records can and cannot say
 *
 * A `DecisionRecord` carries no `agentOperator` and no Approval_Request creation instant:
 *
 * - **Operator.** The record's `actor` — the account the Verdict was computed for — stands in for
 *   the Agent_Operator. Records with a blank or non-string `actor` cannot be attributed and are
 *   left out of {@link repeatDrifters}, never grouped under a placeholder.
 * - **Request creation.** A caller that holds the Approval_Requests passes them as
 *   `approvalRequests`; an outcome record is matched to its request through its record id
 *   (`{requestId}.approval`). Without a match the request is taken to have been created no
 *   earlier than the latest ASK or BLOCK Verdict on the same work item at or before the outcome.
 *   That is the earliest the request could exist, so it can only *lengthen* the measured delay:
 *   an unmatched approval is never reported as rapid on weaker evidence than a matched one. An
 *   approval that cannot be paired at all is counted in `unpaired` and is not rapid.
 *
 * Nothing here reads a clock; durations are differences between instants on the records.
 */

import type { AccountId, DecisionRecord, VerdictAction } from './types';

/* -------------------------------------------------------------------------- */
/* Thresholds                                                                 */
/* -------------------------------------------------------------------------- */

/** An approval decided in less than this many milliseconds after its request is rapid (Req 26.1). */
export const RAPID_APPROVAL_THRESHOLD_MS = 60_000;

/** The approver-concentration flag needs at least this many approvals (Req 26.2). */
export const CONCENTRATION_MIN_APPROVALS = 5;

/** ...and a top approver whose share of them is at least this (Req 26.2). */
export const CONCENTRATION_MIN_SHARE = 0.6;

/** An account is a repeat drifter at this many ASK or BLOCK Verdicts on agent changes (Req 26.3). */
export const REPEAT_DRIFTER_MIN_VERDICTS = 3;

/** The suffix `AuditStore.recordApprovalOutcome` derives an approval record id with. */
const APPROVAL_RECORD_SUFFIX = '.approval';

/* -------------------------------------------------------------------------- */
/* Result shapes                                                              */
/* -------------------------------------------------------------------------- */

/** The part of an Approval_Request the rapid-approval figure needs. */
export interface ApprovalRequestTiming {
  readonly id: string;
  /** ISO-8601 instant the request was created. */
  readonly createdAt: string;
}

/** Req 26.1: how many approvals were rapid. */
export interface RapidApprovalsResult {
  /** The threshold applied, echoed so a rendered page can label itself. */
  readonly thresholdMs: number;
  /** Approvals decided `APPROVED`. The population `share` is taken over. */
  readonly approvals: number;
  /** Approvals decided strictly under the threshold after the request; never above `approvals`. */
  readonly rapid: number;
  /** `rapid / approvals`, or 0 when there are no approvals. */
  readonly share: number;
  /** Approvals with no determinable request instant; counted in `approvals`, never as rapid. */
  readonly unpaired: number;
}

/** One approver's tally. */
export interface ApproverCount {
  readonly accountId: AccountId;
  readonly approvals: number;
}

/** Req 26.2: how concentrated approvals are on one account. */
export interface ApproverConcentrationResult {
  readonly minApprovals: number;
  readonly minShare: number;
  /** `APPROVED` outcomes carrying an attributable approver. */
  readonly approvals: number;
  /** The most frequent approver; the smallest account ID wins a tie. Null with no approvals. */
  readonly topApprover: ApproverCount | null;
  /** `topApprover.approvals / approvals`, or 0 when there are no approvals. */
  readonly topShare: number;
  /** True exactly when `approvals >= minApprovals` and `topShare >= minShare`. */
  readonly flagged: boolean;
}

/** Req 26.3: one repeat drifter. */
export interface RepeatDrifter {
  readonly accountId: AccountId;
  /** ASK or BLOCK Verdicts on AGENT-authored Change_Sets attributed to the account. */
  readonly verdictCount: number;
}

/** One point of the {@link driftTrend} series. */
export interface DriftTrendPoint {
  readonly verdictId: string;
  readonly createdAt: string;
  readonly driftScore: number;
  readonly action: VerdictAction;
  readonly preflight: boolean;
}

/** Req 23.4: the Drift_Score series for one work item. */
export interface DriftTrendResult {
  readonly workItemKey: string;
  /** Scored Verdicts, oldest first. */
  readonly points: readonly DriftTrendPoint[];
  /** Verdicts for the work item whose Drift_Score was UNAVAILABLE, so are not on the series. */
  readonly unscored: number;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** UTF-16 code-unit comparison: locale-independent, so the same on every host. */
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const share = (count: number, total: number): number => (total === 0 ? 0 : count / total);

/** A non-blank string, trimmed, or null. */
const textOrNull = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
};

/** Epoch milliseconds for an ISO instant, or null when it cannot be read. */
const instantMs = (instant: unknown): number | null => {
  const text = textOrNull(instant);
  if (text === null) {
    return null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Grouping key for a work item: trimmed and upper-cased, since Jira keys are case-insensitive. */
const workItemGroup = (workItemKey: unknown): string | null => {
  const text = textOrNull(workItemKey);
  return text === null ? null : text.toUpperCase();
};

const isFlagged = (action: unknown): boolean => action === 'ASK' || action === 'BLOCK';

interface Ordered {
  readonly record: DecisionRecord;
  readonly ms: number | null;
  readonly tieBreak: string;
}

/** Serialized form used only to break ties between records equal on every sort key. */
const serialize = (record: DecisionRecord): string => {
  try {
    return JSON.stringify(record) ?? '';
  } catch {
    return '';
  }
};

/**
 * The records in canonical order: instant ascending (unreadable instants last), then record id,
 * kind, and actor, then the serialized record. Null and non-object entries are dropped.
 */
const canonicalOrder = (records: readonly DecisionRecord[]): DecisionRecord[] => {
  if (!Array.isArray(records)) {
    return [];
  }
  const ordered: Ordered[] = [];
  for (const record of records) {
    if (record == null || typeof record !== 'object') {
      continue;
    }
    ordered.push({ record, ms: instantMs(record.createdAt), tieBreak: '' });
  }

  const byKeys = (a: Ordered, b: Ordered): number => {
    if (a.ms !== b.ms) {
      if (a.ms === null) return 1;
      if (b.ms === null) return -1;
      return a.ms - b.ms;
    }
    return (
      compareText(String(a.record.id ?? ''), String(b.record.id ?? '')) ||
      compareText(String(a.record.kind ?? ''), String(b.record.kind ?? '')) ||
      compareText(String(a.record.actor ?? ''), String(b.record.actor ?? ''))
    );
  };

  ordered.sort((a, b) => {
    const primary = byKeys(a, b);
    return primary !== 0 ? primary : compareText(serialize(a.record), serialize(b.record));
  });
  return ordered.map((entry) => entry.record);
};

/** `APPROVED` outcome records, in canonical order. */
const approvedOutcomes = (ordered: readonly DecisionRecord[]): DecisionRecord[] =>
  ordered.filter((record) => record.kind === 'APPROVAL_OUTCOME' && record.approval?.outcome === 'APPROVED');

/**
 * The request id an approval record id was derived from, or null when it does not follow the form.
 * Exported so a caller that loads Approval_Request timings asks for exactly the ids
 * {@link rapidApprovals} will look up.
 */
export const requestIdOf = (recordId: unknown): string | null => {
  const id = textOrNull(recordId);
  if (id === null || !id.endsWith(APPROVAL_RECORD_SUFFIX)) {
    return null;
  }
  const anchor = id.slice(0, -APPROVAL_RECORD_SUFFIX.length);
  return anchor === '' ? null : anchor;
};

/* -------------------------------------------------------------------------- */
/* Rapid approvals (Req 26.1)                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Counts approvals decided under `thresholdMs` after their Approval_Request was created.
 *
 * Only `APPROVED` outcomes are approvals; a rejection is not rubber-stamping. An approval is
 * rapid when `0 <= decidedAt - requestCreatedAt < thresholdMs`; a negative gap means the instants
 * disagree, so the approval is unpaired rather than rapid.
 *
 * @param records Readable Decision_Records, already scoped to a project and time range.
 * @param thresholdMs Defaults to {@link RAPID_APPROVAL_THRESHOLD_MS}.
 * @param approvalRequests Optional request timings; see the module header for the fallback.
 */
export const rapidApprovals = (
  records: readonly DecisionRecord[],
  thresholdMs: number = RAPID_APPROVAL_THRESHOLD_MS,
  approvalRequests: readonly ApprovalRequestTiming[] = [],
): RapidApprovalsResult => {
  const ordered = canonicalOrder(records);

  const requestMs = new Map<string, number>();
  for (const request of Array.isArray(approvalRequests) ? approvalRequests : []) {
    const id = textOrNull(request?.id);
    const ms = instantMs(request?.createdAt);
    if (id === null || ms === null) {
      continue;
    }
    // Two entries for one id: keep the earlier, the longer measured delay, whatever the order.
    const known = requestMs.get(id);
    if (known === undefined || ms < known) {
      requestMs.set(id, ms);
    }
  }

  /** Instants of ASK/BLOCK Verdicts per work item, for the fallback pairing. */
  const flaggedByItem = new Map<string, number[]>();
  for (const record of ordered) {
    if (record.kind !== 'VERDICT' || !isFlagged(record.verdict?.action)) {
      continue;
    }
    const group = workItemGroup(record.workItemKey);
    const ms = instantMs(record.createdAt);
    if (group === null || ms === null) {
      continue;
    }
    const list = flaggedByItem.get(group);
    if (list === undefined) {
      flaggedByItem.set(group, [ms]);
    } else {
      list.push(ms);
    }
  }

  let approvals = 0;
  let rapid = 0;
  let unpaired = 0;

  for (const record of approvedOutcomes(ordered)) {
    approvals += 1;

    const decidedMs = instantMs(record.approval?.at) ?? instantMs(record.createdAt);
    if (decidedMs === null) {
      unpaired += 1;
      continue;
    }

    const requestId = requestIdOf(record.id);
    let startMs: number | null = requestId === null ? null : (requestMs.get(requestId) ?? null);

    if (startMs === null) {
      const group = workItemGroup(record.workItemKey);
      for (const candidate of (group === null ? undefined : flaggedByItem.get(group)) ?? []) {
        if (candidate <= decidedMs && (startMs === null || candidate > startMs)) {
          startMs = candidate;
        }
      }
    }

    const elapsed = startMs === null ? null : decidedMs - startMs;
    if (elapsed === null || elapsed < 0) {
      unpaired += 1;
      continue;
    }
    if (elapsed < thresholdMs) {
      rapid += 1;
    }
  }

  return { thresholdMs, approvals, rapid, share: share(rapid, approvals), unpaired };
};

/* -------------------------------------------------------------------------- */
/* Approver concentration (Req 26.2)                                          */
/* -------------------------------------------------------------------------- */

/**
 * The most frequent approver's share of approvals, and whether it crosses the flag.
 *
 * Approvals are `APPROVED` outcomes with a non-blank approver account ID; an outcome that names
 * no approver cannot be attributed and is not counted in either the numerator or the denominator.
 * A tie for most frequent goes to the smallest account ID.
 */
export const approverConcentration = (
  records: readonly DecisionRecord[],
  minApprovals: number = CONCENTRATION_MIN_APPROVALS,
  minShare: number = CONCENTRATION_MIN_SHARE,
): ApproverConcentrationResult => {
  const counts = new Map<AccountId, number>();
  let approvals = 0;

  for (const record of approvedOutcomes(canonicalOrder(records))) {
    const approver = textOrNull(record.approval?.approver);
    if (approver === null) {
      continue;
    }
    approvals += 1;
    counts.set(approver, (counts.get(approver) ?? 0) + 1);
  }

  let topApprover: ApproverCount | null = null;
  for (const [accountId, count] of counts) {
    if (
      topApprover === null ||
      count > topApprover.approvals ||
      (count === topApprover.approvals && compareText(accountId, topApprover.accountId) < 0)
    ) {
      topApprover = { accountId, approvals: count };
    }
  }

  const topShare = share(topApprover?.approvals ?? 0, approvals);
  return {
    minApprovals,
    minShare,
    approvals,
    topApprover,
    topShare,
    flagged: approvals >= minApprovals && topShare >= minShare,
  };
};

/* -------------------------------------------------------------------------- */
/* Repeat drifters (Req 26.3)                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Accounts with at least `minVerdicts` ASK or BLOCK Verdicts on AGENT-authored Change_Sets,
 * ordered by count descending and then account ID.
 *
 * MIXED authorship is not AGENT authorship and is not counted. Pre-flight and post-change
 * Verdicts both count: the figure is about how often an operator's agent drifts, not at which
 * stage it was caught.
 */
export const repeatDrifters = (
  records: readonly DecisionRecord[],
  minVerdicts: number = REPEAT_DRIFTER_MIN_VERDICTS,
): RepeatDrifter[] => {
  const counts = new Map<AccountId, number>();

  for (const record of canonicalOrder(records)) {
    const verdict = record.kind === 'VERDICT' ? record.verdict : undefined;
    if (verdict == null || verdict.authorshipType !== 'AGENT' || !isFlagged(verdict.action)) {
      continue;
    }
    const operator = textOrNull(record.actor);
    if (operator === null) {
      continue;
    }
    counts.set(operator, (counts.get(operator) ?? 0) + 1);
  }

  const drifters: RepeatDrifter[] = [];
  for (const [accountId, verdictCount] of counts) {
    if (verdictCount >= minVerdicts) {
      drifters.push({ accountId, verdictCount });
    }
  }
  return drifters.sort(
    (a, b) => b.verdictCount - a.verdictCount || compareText(a.accountId, b.accountId),
  );
};

/* -------------------------------------------------------------------------- */
/* Drift trend (Req 23.4)                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The Drift_Score series for one work item, in creation order.
 *
 * The work item key is matched case-insensitively. Verdicts whose Drift_Score is UNAVAILABLE, or
 * whose instant cannot be read, cannot be placed on a numeric time series; the former are counted
 * in `unscored`, the latter are left out. Verdict records with no payload are ignored.
 */
export const driftTrend = (
  records: readonly DecisionRecord[],
  workItemKey: string,
): DriftTrendResult => {
  const wanted = workItemGroup(workItemKey);
  const points: DriftTrendPoint[] = [];
  let unscored = 0;

  if (wanted !== null) {
    // Canonical order is by instant, so the series is already in creation order.
    for (const record of canonicalOrder(records)) {
      const verdict = record.kind === 'VERDICT' ? record.verdict : undefined;
      if (verdict == null || workItemGroup(record.workItemKey) !== wanted) {
        continue;
      }
      if (typeof verdict.driftScore !== 'number' || !Number.isFinite(verdict.driftScore)) {
        unscored += 1;
        continue;
      }
      const createdAt = textOrNull(record.createdAt);
      if (createdAt === null || instantMs(createdAt) === null) {
        continue;
      }
      points.push({
        verdictId: String(verdict.id ?? record.id ?? ''),
        createdAt,
        driftScore: verdict.driftScore,
        action: verdict.action,
        preflight: verdict.preflight === true || record.preflight === true,
      });
    }
  }

  return { workItemKey: textOrNull(workItemKey) ?? '', points, unscored };
};
