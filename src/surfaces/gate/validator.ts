/**
 * The `jira:workflowValidator` handler: the Forge argument in, `{ result, errorMessage }` out
 * (spec task 37.6, Req 24.1, 24.2, 24.5, 24.8).
 *
 * Jira calls the function on every transition that carries the validator and passes
 * `{ issue: { id, key }, user: { accountId }, transition: { from?: { id }, to: { id } }, context }`.
 * This module is the whole of the platform-shaped half of the gate: it reads the three fields the
 * service needs, hands them over as a {@link TransitionGateRequest}, and returns the service's
 * answer. The decision, the read of stored state, the evaluation log, and the fail-closed rule all
 * live in `createTransitionGate`; nothing is decided here.
 *
 * ## Fail closed, including here (Req 24.8)
 *
 * The service never rejects, but this handler is the outermost frame Jira sees, so it does not
 * rely on that. An argument that is not an object, a missing `issue.key`, or an unexpected throw
 * all come back as `{ result: false, errorMessage }` with the same "could not decide" message the
 * service uses. A malformed argument is not a pass.
 *
 * ## What is deliberately not read
 *
 * `modifiedFields`, `configuration`, and `context.cloudId` are ignored: the decision is a function
 * of stored verdict, approval, contract, and Drift_Configuration state only (Req 24.9), and the
 * gate's own settings are in the Drift_Configuration rather than in a per-validator configuration.
 * No Jira comment is added and no other surface is written to.
 */

import {
  GATE_UNAVAILABLE_MESSAGE,
  type TransitionGate,
  type TransitionGateRequest,
  type TransitionGateResult,
} from '../../services/transitionGate';

/** The Forge `jira:workflowValidator` argument, as far as this handler reads it. */
export interface GateValidatorArgument {
  readonly issue?: { readonly id?: unknown; readonly key?: unknown } | null;
  readonly user?: { readonly accountId?: unknown } | null;
  readonly transition?: {
    readonly from?: { readonly id?: unknown } | null;
    readonly to?: { readonly id?: unknown } | null;
  } | null;
}

/** The function Forge invokes for `gate-validator`. */
export type GateValidatorHandler = (argument: unknown) => Promise<TransitionGateResult>;

const text = (value: unknown): string =>
  typeof value === 'string'
    ? value.trim()
    : typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : '';

/**
 * Map the Forge argument to the service's request.
 *
 * `from` is omitted by Jira on the initial (create) transition, so a transition id is only set
 * when one was supplied. An absent `issue.key` yields an empty key, which the service answers
 * with `GATE_UNAVAILABLE` rather than a guess.
 */
export const toGateRequest = (argument: unknown): TransitionGateRequest => {
  const source = (argument != null && typeof argument === 'object' ? argument : {}) as GateValidatorArgument;
  const fromId = text(source.transition?.from?.id);
  const toId = text(source.transition?.to?.id);

  return {
    workItemKey: text(source.issue?.key),
    actor: text(source.user?.accountId),
    ...(fromId === '' ? {} : { transitionFromId: fromId }),
    ...(toId === '' ? {} : { transitionToId: toId }),
  };
};

/** The answer for an invocation the handler could not even hand to the service. */
export const failClosed = (): TransitionGateResult => ({
  result: false,
  errorMessage: GATE_UNAVAILABLE_MESSAGE,
});

/** Build the validator handler over a {@link TransitionGate} (Req 24.2). Never rejects. */
export const createGateValidator =
  (gate: TransitionGate): GateValidatorHandler =>
  async (argument) => {
    try {
      return await gate.validate(toGateRequest(argument));
    } catch {
      return failClosed();
    }
  };
