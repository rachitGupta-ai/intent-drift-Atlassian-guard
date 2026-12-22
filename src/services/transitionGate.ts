/**
 * The Transition_Gate service: one transition attempt in, one Jira validator answer out (Req 24).
 *
 * `validate` reads the stored state through a {@link GateStateReader}, hands it to the pure
 * `evaluateGate`, records the decision, and returns `{ result, errorMessage? }`. The Forge-shaped
 * argument (`issue.key`, `user.accountId`, `transition`) is mapped to a {@link TransitionGateRequest}
 * by the validator handler (`src/surfaces/gate/validator.ts`), so this module stays free of the
 * platform's payload shape.
 *
 * ## Fail closed (Req 24.8)
 *
 * Any error on the read-and-evaluate path, including an unreadable state, a throwing reader, or a
 * request with no usable work item key, becomes FAIL with `GATE_UNAVAILABLE`. An outage can
 * therefore never let a transition through. The message says only that the gate could not decide;
 * the cause is neither shown to the user nor stored.
 *
 * ## Record, but never change the decision (Req 24.12, 24.13)
 *
 * The Gate_Evaluation_Entry is appended inside its own try/catch, after the decision is made. A
 * failed append, or a failure to build the entry, is logged and swallowed, and the decision is
 * returned unchanged. No Jira comment is added: the service has no Jira dependency.
 *
 * ## No collaborators that could do more (Req 24.9, 24.10)
 *
 * The service receives a read-only reader and an append-only log. It has no LLM provider, no
 * Teamwork Graph client, no scorer, and no write-capable service, so it cannot call them or change
 * a Verdict, an Approval_Request, an Intent_Contract, or the configuration.
 *
 * ## Clock
 *
 * The instant comes from the injected `nowIso`, supplied at the composition root, so the pure core
 * stays clock-free. It is read once per validation.
 */

import { evaluateGate, type GateDecision } from '../core/gate';
import { projectKeyOf } from '../core/policy';
import { sanitizeForLog } from '../core/redact';
import type { AccountId } from '../core/types';

import {
  systemGateEntryId,
  type GateEvaluationEntry,
  type GateEvaluationLog,
} from '../adapters/storage/gateLog';
import type { GateStateReader } from '../adapters/storage/gateStateReader';

/** One transition attempt, as the handler maps it from the Forge validator argument. */
export interface TransitionGateRequest {
  /** `issue.key` of the work item being transitioned. */
  readonly workItemKey: string;
  /** `user.accountId` of the person attempting the transition. */
  readonly actor: AccountId;
  /** `transition.from` id, when Jira supplies it. */
  readonly transitionFromId?: string;
  /** `transition.to` id, when Jira supplies it. */
  readonly transitionToId?: string;
}

/** What a Jira workflow validator returns: `result: false` keeps the work item where it is. */
export interface TransitionGateResult {
  readonly result: boolean;
  /** Present on FAIL only. */
  readonly errorMessage?: string;
}

export interface TransitionGate {
  /** Decide one transition attempt. Never rejects: every failure is a FAIL result (Req 24.8). */
  validate(request: TransitionGateRequest): Promise<TransitionGateResult>;
}

/** Where this module's categorical diagnostics go. */
export interface TransitionGateLogger {
  warn(message: string, payload: unknown): void;
}

export interface TransitionGateDeps {
  readonly reader: GateStateReader;
  readonly log: GateEvaluationLog;
  /** The current instant as ISO-8601, supplied by the composition root. */
  readonly nowIso: () => string;
  /** Entry id source; defaults to a random UUID. */
  readonly newId?: () => string;
  readonly logger?: TransitionGateLogger;
}

const defaultLogger: TransitionGateLogger = {
  warn: (message, payload) => console.warn(message, payload),
};

/**
 * The message shown when the gate could not decide. It names no cause, no work item content, and
 * no storage detail. Removing the validator is the documented administrator escape hatch.
 */
export const GATE_UNAVAILABLE_MESSAGE =
  'Intent Drift Guard could not read the stored verdict state for this work item, so the transition was not allowed. Try again; if this persists, ask an administrator to check the app.';

const unavailable = (): GateDecision => ({
  outcome: 'FAIL',
  reasonCode: 'GATE_UNAVAILABLE',
  message: GATE_UNAVAILABLE_MESSAGE,
});

const toResult = (decision: GateDecision): TransitionGateResult =>
  decision.outcome === 'PASS'
    ? { result: true }
    : { result: false, errorMessage: decision.message ?? GATE_UNAVAILABLE_MESSAGE };

/** Build the Transition_Gate service (Req 24.2, 24.8, 24.12, 24.13). */
export const createTransitionGate = (deps: TransitionGateDeps): TransitionGate => {
  const logger = deps.logger ?? defaultLogger;
  const newId = deps.newId ?? systemGateEntryId;

  /** Read and evaluate; any throw is `GATE_UNAVAILABLE`. */
  const decide = async (request: TransitionGateRequest): Promise<GateDecision> => {
    try {
      const workItemKey = typeof request?.workItemKey === 'string' ? request.workItemKey.trim() : '';
      if (workItemKey === '') {
        throw new TypeError('the transition names no work item');
      }
      return evaluateGate(await deps.reader.read(workItemKey));
    } catch (error) {
      logger.warn('gate.unavailable', sanitizeForLog({ error }));
      return unavailable();
    }
  };

  /** Best effort: nothing here may change or delay the decision beyond the append itself. */
  const record = async (request: TransitionGateRequest, decision: GateDecision): Promise<void> => {
    try {
      const workItemKey = request.workItemKey.trim();
      const entry: GateEvaluationEntry = {
        id: newId(),
        workItemKey,
        projectKey: projectKeyOf(workItemKey) ?? '',
        ...(request.transitionFromId === undefined || request.transitionFromId === ''
          ? {}
          : { transitionFromId: request.transitionFromId }),
        ...(request.transitionToId === undefined || request.transitionToId === ''
          ? {}
          : { transitionToId: request.transitionToId }),
        actor: request.actor,
        outcome: decision.outcome,
        reasonCode: decision.reasonCode,
        createdAt: deps.nowIso(),
      };
      await deps.log.append(entry);
    } catch (error) {
      logger.warn('gate.appendFailed', sanitizeForLog({ error }));
    }
  };

  return {
    validate: async (request) => {
      const decision = await decide(request);
      await record(request, decision);
      return toResult(decision);
    },
  };
};
