/**
 * Arbitraries for the approval and audit-trail models (Req 12, 18).
 *
 * Both generators keep the cross-field rules the services rely on: a justification is always at
 * least the 20 characters Req 12.1 requires, `expiresAt` always follows `createdAt`, and a
 * Decision_Record's payload matches its `kind` — a `VERDICT` record carries a Verdict, an
 * `APPROVAL_OUTCOME` record carries an approval, and neither carries the other.
 */

import fc from 'fast-check';

import {
  APPROVAL_STATUSES,
  DECISION_RECORD_KINDS,
  WRITE_BACK_STATES,
  type ApprovalOutcomeRecord,
  type ApprovalRequest,
  type ApprovalStatus,
  type DecisionRecord,
  type DecisionRecordKind,
  type VerdictAction,
  type WriteBackState,
} from '../../src/core/types';
import {
  accountIdArb,
  accountIdsArb,
  idArb,
  isoInstantAfterArb,
  isoInstantArb,
  phraseArb,
  workItemKeyArb,
} from './primitives';
import { verdictArb } from './verdict';

export const approvalStatusArb = (): fc.Arbitrary<ApprovalStatus> =>
  fc.constantFrom(...APPROVAL_STATUSES);

export const writeBackStateArb = (): fc.Arbitrary<WriteBackState> =>
  fc.constantFrom(...WRITE_BACK_STATES);

export const decisionRecordKindArb = (): fc.Arbitrary<DecisionRecordKind> =>
  fc.constantFrom(...DECISION_RECORD_KINDS);

/**
 * A justification of at least the 20 characters Req 12.1 requires. The shortest vocabulary word
 * is four characters, so six space-joined words are at least 29 characters: the bound holds by
 * construction and nothing is filtered away.
 */
export const justificationArb = (): fc.Arbitrary<string> => phraseArb(6, 20);

export const approvalOutcomeRecordArb = (): fc.Arbitrary<ApprovalOutcomeRecord> =>
  fc.record({
    approver: accountIdArb(),
    outcome: fc.constantFrom<ApprovalOutcomeRecord['outcome']>('APPROVED', 'REJECTED'),
    at: isoInstantArb(),
  });

export interface ApprovalRequestConstraints {
  status?: ApprovalStatus;
  /** `true` generates the protected-area case, which requires a project admin (Req 12.6). */
  fromProtectedArea?: boolean;
  /** `true` generates the no-eligible-approver case that routes to project admins (Req 12.9). */
  noEligibleApprovers?: boolean;
  verdictId?: string;
}

/** A pending or settled Approval_Request with `expiresAt` strictly after `createdAt`. */
export const approvalRequestArb = (
  constraints: ApprovalRequestConstraints = {},
): fc.Arbitrary<ApprovalRequest> =>
  isoInstantArb().chain((createdAt) =>
    fc.record({
      id: idArb(),
      verdictId:
        constraints.verdictId === undefined ? idArb() : fc.constant(constraints.verdictId),
      requester: accountIdArb(),
      justification: justificationArb(),
      eligibleApprovers:
        constraints.noEligibleApprovers === true ? fc.constant([]) : accountIdsArb(0, 4),
      status:
        constraints.status === undefined ? approvalStatusArb() : fc.constant(constraints.status),
      // Only ASK and BLOCK verdicts can be overridden (Req 12.1).
      originalAction: fc.constantFrom<VerdictAction>('ASK', 'BLOCK'),
      fromProtectedArea:
        constraints.fromProtectedArea === undefined
          ? fc.boolean()
          : fc.constant(constraints.fromProtectedArea),
      createdAt: fc.constant(createdAt),
      expiresAt: isoInstantAfterArb(createdAt),
    }),
  );

export interface DecisionRecordConstraints {
  kind?: DecisionRecordKind;
  writeBackState?: WriteBackState;
  preflight?: boolean;
  workItemKey?: string;
}

/** An append-only Decision_Record whose payload matches its `kind` (Req 18.1, 18.2). */
export const decisionRecordArb = (
  constraints: DecisionRecordConstraints = {},
): fc.Arbitrary<DecisionRecord> =>
  (constraints.kind === undefined ? decisionRecordKindArb() : fc.constant(constraints.kind)).chain(
    (kind) =>
      fc
        .record({
          id: idArb(),
          workItemKey:
            constraints.workItemKey === undefined
              ? fc.option(workItemKeyArb(), { nil: undefined })
              : fc.constant<string | undefined>(constraints.workItemKey),
          verdict:
            kind === 'VERDICT'
              ? verdictArb(
                  constraints.preflight === undefined ? {} : { preflight: constraints.preflight },
                )
              : fc.constant(undefined),
          approval: kind === 'APPROVAL_OUTCOME' ? approvalOutcomeRecordArb() : fc.constant(undefined),
          preflight:
            constraints.preflight === undefined
              ? fc.option(fc.boolean(), { nil: undefined })
              : fc.constant<boolean | undefined>(constraints.preflight),
          linkedPreflightIds: fc.option(fc.uniqueArray(idArb(), { minLength: 1, maxLength: 3 }), {
            nil: undefined,
          }),
          writeBackState:
            constraints.writeBackState === undefined
              ? writeBackStateArb()
              : fc.constant(constraints.writeBackState),
          actor: accountIdArb(),
          createdAt: isoInstantArb(),
        })
        .map((generated) => {
          const record: DecisionRecord = {
            id: generated.id,
            kind,
            writeBackState: generated.writeBackState,
            actor: generated.actor,
            createdAt: generated.createdAt,
          };
          if (generated.workItemKey !== undefined) record.workItemKey = generated.workItemKey;
          if (generated.verdict !== undefined) record.verdict = generated.verdict;
          if (generated.approval !== undefined) record.approval = generated.approval;
          if (generated.preflight !== undefined) record.preflight = generated.preflight;
          if (generated.linkedPreflightIds !== undefined) {
            record.linkedPreflightIds = generated.linkedPreflightIds;
          }
          return record;
        }),
  );
