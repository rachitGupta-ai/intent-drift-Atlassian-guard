/**
 * The Transition_Gate decision: pure, deterministic, and fail-safe (Req 24).
 *
 * A Jira workflow validator asks one question — may this work item move on? — and this module
 * answers it from stored state alone. {@link selectGateVerdict} picks the Verdict the work item
 * is judged by, and {@link evaluateGate} applies the five-row decision order to it.
 *
 * - **Pure.** No Forge import, clock read, or randomness; the same {@link GateState} always gives
 *   the same {@link GateDecision} (Req 24.2). Nothing here calls an LLM, the Teamwork Graph, or a
 *   scorer, and nothing here writes (Req 24.9, 24.10).
 * - **Fail-safe.** Every malformed or unexpected input resolves to FAIL, never PASS: only an
 *   exact `'PASS'` policy, an exact `'ALLOW'` action, and an exact `'APPROVED'` status can open
 *   the gate. `GATE_UNAVAILABLE` is not produced here; the service wrapper emits it whenever
 *   reading state or evaluating throws (Req 24.8).
 * - **No leaks.** A failure message names the verdict action and its reason codes and points to
 *   the Issue_Panel. It carries no scores, paths, contract text, or approver names, because the
 *   gate reads storage as the app rather than as a user.
 */

import type {
  ApprovalStatus,
  DecisionRecord,
  DriftConfiguration,
  ReasonCode,
  VerdictAction,
} from './types';

export type GateOutcome = 'PASS' | 'FAIL';

/** Every gate reason code, as a runtime list (the docs test checks the documented vocabulary). */
export const GATE_REASON_CODES = [
  'GATE_VERDICT_ALLOW',
  'GATE_APPROVED',
  'GATE_NOT_APPROVED',
  'GATE_NO_VERDICT',
  'GATE_STALE_VERDICT',
  'GATE_UNAVAILABLE',
] as const;

/** Separate from the Verdict `ReasonCode` so exhaustive Verdict switches stay untouched. */
export type GateReasonCode = (typeof GATE_REASON_CODES)[number];

/** The Gate_Verdict reduced to the fields the decision reads. */
export interface GateVerdictView {
  readonly id: string;
  readonly action: VerdictAction;
  readonly reasonCodes: readonly ReasonCode[];
  readonly contractVersion: number;
}

/** Everything {@link evaluateGate} reads (Req 24.2). */
export interface GateState {
  /** The Gate_Verdict, or `null` when the work item has none. */
  readonly gateVerdict: GateVerdictView | null;
  /** Statuses of the Approval_Requests for `gateVerdict.id`. */
  readonly approvalStatuses: readonly ApprovalStatus[];
  /** The highest stored Intent_Contract version, or `null` when none is stored. */
  readonly latestContractVersion: number | null;
  readonly cfg: Pick<DriftConfiguration, 'gateUnscoredPolicy' | 'gateStaleVerdictCheck'>;
}

/** The outcome of one transition attempt. `message` is present on FAIL only. */
export interface GateDecision {
  readonly outcome: GateOutcome;
  readonly reasonCode: GateReasonCode;
  readonly message?: string;
}

/** Where the administrator-facing instructions point, shared by every FAIL message. */
const PANEL_POINTER = 'the Intent Drift Guard panel on this work item';

/** The reason codes of a verdict as text, in stored order; `none` when it has none. */
const describeCodes = (codes: readonly ReasonCode[] | undefined): string =>
  codes === undefined || codes.length === 0 ? 'none' : codes.join(', ');

const fail = (reasonCode: GateReasonCode, message: string): GateDecision => ({
  outcome: 'FAIL',
  reasonCode,
  message,
});

const pass = (reasonCode: GateReasonCode): GateDecision => ({ outcome: 'PASS', reasonCode });

/**
 * Applies the decision order; the first row that matches wins (Req 24.3 to 24.7):
 *
 * | # | Condition                                                     | Outcome                    | Reason                |
 * |---|---------------------------------------------------------------|----------------------------|-----------------------|
 * | 1 | no Gate_Verdict                                               | `gateUnscoredPolicy`       | `GATE_NO_VERDICT`     |
 * | 2 | stale check on and latest contract version above the verdict's | FAIL                       | `GATE_STALE_VERDICT`  |
 * | 3 | the Gate_Verdict is ALLOW                                     | PASS                       | `GATE_VERDICT_ALLOW`  |
 * | 4 | any approval is APPROVED                                      | PASS                       | `GATE_APPROVED`       |
 * | 5 | otherwise (ASK or BLOCK with no approved override)            | FAIL                       | `GATE_NOT_APPROVED`   |
 *
 * Staleness is checked before ALLOW so a pass cannot outlive the intent it was judged against.
 * Fail-safe readings: a policy that is not exactly `'PASS'` fails; a stale check that is not
 * exactly `false` runs; a contract version that is not comparable to the verdict's counts as
 * stale rather than as fresh.
 */
export function evaluateGate(state: GateState): GateDecision {
  const verdict = state.gateVerdict;

  // Row 1 (Req 24.6): only an exact PASS policy lets an unscored work item through.
  if (verdict === null) {
    return state.cfg.gateUnscoredPolicy === 'PASS'
      ? pass('GATE_NO_VERDICT')
      : fail(
          'GATE_NO_VERDICT',
          `This work item has no Intent Drift Guard verdict yet. Score it from ${PANEL_POINTER}, then try the transition again.`,
        );
  }

  // Row 2 (Req 24.7): `!(latest <= judged)` is true for NaN, so an unreadable version fails.
  const latest = state.latestContractVersion;
  if (state.cfg.gateStaleVerdictCheck !== false && latest !== null && !(latest <= verdict.contractVersion)) {
    return fail(
      'GATE_STALE_VERDICT',
      `The latest Intent Drift Guard verdict predates the current intent contract. Re-score the work item from ${PANEL_POINTER}, then try the transition again.`,
    );
  }

  // Row 3 (Req 24.3): an exact ALLOW only; any other or unknown action falls through.
  if (verdict.action === 'ALLOW') {
    return pass('GATE_VERDICT_ALLOW');
  }

  // Row 4 (Req 24.4): an exact APPROVED status on a request for this verdict.
  if (state.approvalStatuses.includes('APPROVED')) {
    return pass('GATE_APPROVED');
  }

  // Row 5 (Req 24.5).
  return fail(
    'GATE_NOT_APPROVED',
    `The latest Intent Drift Guard verdict is ${String(verdict.action)} (reason codes: ${describeCodes(verdict.reasonCodes)}) and no approval has been granted. Request approval from ${PANEL_POINTER}.`,
  );
}

/** Milliseconds since the epoch for an ISO instant; unparseable instants rank oldest. */
const instantOf = (createdAt: string): number => {
  const ms = Date.parse(createdAt);
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
};

/** Whether `a` is a later record than `b`: by instant, then by record id (Req 24.2). */
const isLater = (a: DecisionRecord, b: DecisionRecord): boolean => {
  const ia = instantOf(a.createdAt);
  const ib = instantOf(b.createdAt);
  if (ia !== ib) {
    return ia > ib;
  }
  return a.id > b.id;
};

/** The latest record of `records` under {@link isLater}, or `null` when there is none. */
const latestOf = (records: readonly DecisionRecord[]): DecisionRecord | null => {
  let best: DecisionRecord | null = null;
  for (const record of records) {
    if (best === null || isLater(record, best)) {
      best = record;
    }
  }
  return best;
};

/**
 * Whether a verdict record is a pre-flight check. The flag lives on the Verdict and is
 * denormalized onto the record; either one saying so counts, the reading that cannot let a plan
 * stand in for a pull request (the same rule the metrics partition uses).
 */
const isPreflightRecord = (record: DecisionRecord): boolean =>
  record.preflight === true || record.verdict?.preflight === true;

/**
 * The Gate_Verdict of a work item's records (Req 24.2): the latest `VERDICT` record that is not
 * a pre-flight (a pull request verdict), else the latest pre-flight `VERDICT` record, else
 * `null`. Without this preference an agent could pre-flight an innocent plan, build something
 * else, and be passed on the plan alone.
 *
 * Only a `VERDICT` record that carries a verdict counts. Ties on `createdAt` (compared as
 * instants) break on the greater record id, so the answer does not depend on input order. The
 * input is not modified.
 */
export function selectGateVerdict(records: readonly DecisionRecord[]): DecisionRecord | null {
  const verdicts = records.filter(
    (record) => record.kind === 'VERDICT' && record.verdict !== undefined,
  );
  const pullRequest = latestOf(verdicts.filter((record) => !isPreflightRecord(record)));
  return pullRequest ?? latestOf(verdicts.filter(isPreflightRecord));
}
