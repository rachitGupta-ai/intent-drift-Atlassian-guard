/**
 * The Transition_Gate's read-only view of stored state (Req 24.2, 24.9, 24.10).
 *
 * A validator runs inside a Jira transition request and has to answer from what the app has
 * already stored: the Decision_Records for the work item, the Approval_Request for the Gate_Verdict,
 * the latest Intent_Contract version, and the Drift_Configuration. {@link GateStateReader} gathers
 * exactly that into the pure core's `GateState` and nothing else.
 *
 * ## Read-only by type
 *
 * {@link GateStateReader} has one method, `read`. The factory takes the repositories as
 * *read-only slices* ({@link GateRecordSource}, {@link GateApprovalSource},
 * {@link GateContractSource}) that name only the query methods this module calls, so the gate
 * cannot create or change a Verdict, an Approval_Request, an Intent_Contract, or the configuration
 * even by mistake (Req 24.10). The full repositories satisfy those slices structurally.
 *
 * ## Reading as the app
 *
 * The repositories are read directly, not through `AuditStore.query`, which filters to the work
 * items a *user* may read for display (Req 18.4). The validator's caller already holds Browse and
 * Transition permission on the work item, and the only output derived from these reads is the
 * verdict action, its reason codes, and a pointer to the panel.
 *
 * ## Cost
 *
 * At most four storage reads and no network call: the work item's records, the configuration,
 * and, when a Gate_Verdict exists, its approval and the latest contract version. Any failure is
 * left to propagate; the service turns it into `GATE_UNAVAILABLE` (Req 24.8).
 */

import { selectGateVerdict, type GateState } from '../../core/gate';
import type { ApprovalRequest, DecisionRecord, DriftConfiguration } from '../../core/types';

import { systemInstant, type InstantSource } from './kvsRepository';

/** The gate's read-only port: one question, no write method (Req 24.10). */
export interface GateStateReader {
  /** Everything `evaluateGate` reads for one work item. Rejects when stored state is unreadable. */
  read(workItemKey: string): Promise<GateState>;
}

/** The slice of the Decision_Record repository the gate reads. */
export interface GateRecordSource {
  byWorkItem(workItemKey: string): Promise<DecisionRecord[]>;
}

/** The slice of the Approval_Request repository the gate reads. Expiry is applied on read. */
export interface GateApprovalSource {
  byVerdict(verdictId: string, options?: { readonly now?: string }): Promise<ApprovalRequest | null>;
}

/** The slice of the contract store the gate reads. */
export interface GateContractSource {
  latest(workItemKey: string): Promise<{ readonly version: number } | null>;
}

/** The gate fields of the Drift_Configuration in force. */
export type GateConfiguration = Pick<
  DriftConfiguration,
  'gateUnscoredPolicy' | 'gateStaleVerdictCheck'
>;

export interface GateStateReaderDeps {
  readonly records: GateRecordSource;
  readonly approvals: GateApprovalSource;
  readonly contracts: GateContractSource;
  /** The configuration in force, e.g. the container's `config`. */
  readonly config: () => Promise<GateConfiguration>;
  /** The instant approval expiry is judged at. Defaults to the wall clock (adapters may read it). */
  readonly now?: InstantSource;
}

/** Build the gate's {@link GateStateReader} over the stored repositories (Req 24.2). */
export const createGateStateReader = (deps: GateStateReaderDeps): GateStateReader => {
  const clock = deps.now ?? systemInstant;

  return {
    read: async (workItemKey) => {
      const [records, cfg] = await Promise.all([
        deps.records.byWorkItem(workItemKey),
        deps.config(),
      ]);
      const gateCfg: GateConfiguration = {
        gateUnscoredPolicy: cfg.gateUnscoredPolicy,
        gateStaleVerdictCheck: cfg.gateStaleVerdictCheck,
      };

      const selected = selectGateVerdict(records);
      const verdict = selected?.verdict;
      if (selected === null || verdict === undefined) {
        return { gateVerdict: null, approvalStatuses: [], latestContractVersion: null, cfg: gateCfg };
      }

      const [approval, contract] = await Promise.all([
        deps.approvals.byVerdict(verdict.id, { now: clock() }),
        deps.contracts.latest(workItemKey),
      ]);

      return {
        gateVerdict: {
          id: verdict.id,
          action: verdict.action,
          reasonCodes: [...verdict.reasonCodes],
          contractVersion: verdict.contractVersion,
        },
        approvalStatuses: approval === null ? [] : [approval.status],
        latestContractVersion: contract === null ? null : contract.version,
        cfg: gateCfg,
      };
    },
  };
};
