/**
 * `get_intent_contract` — the latest Intent_Contract for a Work_Item (Req 16.3, 16.8, 3.4).
 *
 * A read, and only a read. The handler holds {@link ContractReadPort}, which is
 * `Pick<IntentContractBuilder, 'getOrAssemble'>`: `refresh` — the one mutating method the builder
 * has, the human amend path guarded by the `AmendingUser` brand — is not on the port, so the
 * amend path is not merely unused here but unreachable by type. `VerdictService` narrows the same
 * port for the same reason, and the type is the whole guard. There is no branch to audit, no flag
 * to get wrong, and no way for a later edit to this file to introduce one without also widening
 * the port and failing review (Req 2.5, 16.8).
 *
 * Assembly is not a mutation in the sense Req 2.5 cares about: `getOrAssemble` appends a version
 * only when the *sources* have moved, and the content it hashes comes from Jira and Confluence
 * read as the calling user — never from the request. An agent calling this action can cause a new
 * version to be recorded, and cannot influence a single field of it.
 *
 * Three answers, and none of them guesses:
 *
 * | condition | answer |
 * |---|---|
 * | assembled | the contract, its Context_Completeness report, and the Partial_Context warning |
 * | caller may not browse the Work_Item, or that could not be established | `FORBIDDEN` |
 * | anything else | `ENGINE_ERROR`, with the error's category logged and nothing else (Req 22.4) |
 *
 * A contract that could not be versioned is returned with `version: 0` and
 * `hashVerified: false` rather than suppressed: the caller asked what the work item authorizes,
 * and the honest answer is "this, but it is not the stored lineage" (Req 2.1).
 */

import { KvsRepositoryError } from '../../adapters/storage/kvsRepository';
import {
  AgentMutationRejectedError,
  ContractAccessDeniedError,
  type IntentContractBuilder,
} from '../../services/intentContractBuilder';
import {
  callerFor,
  categoryOf,
  defaultActionLogger,
  fail,
  invalidInput,
  logSafely,
  openActionRequest,
  succeed,
  surfaceFor,
  unauthenticated,
  type ActionContext,
  type ActionRequestDeps,
  type ActionResult,
} from './invocation';
import { parseGetIntentContract } from './inputs';
import { contractView, type IntentContractView } from './views';

/**
 * Contract assembly, as the one method this action calls (Req 2.1, 2.3, 16.8).
 *
 * `refresh` is deliberately out of reach: an action may read the version in force and may not
 * create one of its own (Req 2.4, 2.5).
 */
export type ContractReadPort = Pick<IntentContractBuilder, 'getOrAssemble'>;

export interface GetIntentContractDeps extends ActionRequestDeps {
  readonly contracts: ContractReadPort;
}

/** The handler the composition root exports as `index.getContract` (manifest `act-get-contract`). */
export type GetIntentContractAction = (
  payload: unknown,
  ctx: ActionContext,
) => Promise<ActionResult<IntentContractView>>;

export const createGetIntentContractAction = (
  deps: GetIntentContractDeps,
): GetIntentContractAction => {
  const logger = deps.logger ?? defaultActionLogger;
  const patterns = deps.secretPatterns ?? [];

  return async (payload, ctx) => {
    const caller = callerFor(ctx);

    if (caller === null) {
      return unauthenticated(patterns);
    }

    const parsed = parseGetIntentContract(payload);

    if (!parsed.ok) {
      return invalidInput(parsed.fields, patterns);
    }

    const { workItemKey } = parsed.value;
    const request = await openActionRequest(caller, deps);

    try {
      const result = await deps.contracts.getOrAssemble(workItemKey, caller, request.deadline);

      logSafely(
        logger,
        'debug',
        'action.getIntentContract.assembled',
        {
          surface: surfaceFor(caller),
          origin: caller.origin,
          workItemKey,
          version: result.version,
          provenance: result.provenance,
          partial: result.contract.contextCompleteness?.partial === true,
          budgetMs: request.deadline.budgetMs,
          elapsedMs: request.deadline.elapsedMs(),
          configDegraded: request.degraded,
        },
        patterns,
      );

      return succeed(
        contractView(result.contract, {
          provenance: result.provenance,
          hashVerified: result.hashVerified,
        }),
        patterns,
      );
    } catch (error) {
      if (error instanceof ContractAccessDeniedError) {
        return fail(
          'FORBIDDEN',
          `you may not read the Intent_Contract for ${workItemKey}`,
          { detail: { denial: error.denial, workItemKey } },
          patterns,
        );
      }

      if (error instanceof AgentMutationRejectedError) {
        // Unreachable through this port, and reported as the refusal it is if it ever is reached:
        // an action never amends a contract (Req 2.5, 16.8).
        return fail(
          'FORBIDDEN',
          'an action may not create or amend an Intent_Contract',
          { detail: { reasonCode: error.reasonCode, origin: error.origin, workItemKey } },
          patterns,
        );
      }

      logSafely(
        logger,
        'warn',
        'action.getIntentContract.failed',
        {
          workItemKey,
          error: categoryOf(error),
          ...(error instanceof KvsRepositoryError ? { fault: error.fault } : {}),
        },
        patterns,
      );

      return fail(
        'ENGINE_ERROR',
        `the Intent_Contract for ${workItemKey} could not be assembled; try again`,
        { detail: { workItemKey } },
        patterns,
      );
    }
  };
};
