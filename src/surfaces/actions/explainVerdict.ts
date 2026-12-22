/**
 * `explain_verdict` — the explanation for a recorded Verdict (Req 14.1, 16.6, 18.4, 18.5).
 *
 * Stateless, like the other three, and this is where that matters most. A Rovo session opened
 * from Atlassian Home may resolve to a different installation whose storage holds nothing, so an
 * id that is not here is answered with "not found on this installation" rather than a guess, a
 * partial answer, or an empty explanation that would read as "nothing was wrong".
 *
 * ## What it reads, and in what order
 *
 * 1. `AuditStore.get(verdictId, caller)` — a `VERDICT` Decision_Record's id *is* its Verdict id,
 *    and the store filters to what the caller may read (Req 18.4). A record that is absent and a
 *    record the caller may not see come back the same way, which is deliberate: a distinct
 *    "exists but not yours" would let an agent probe for ids.
 * 2. `getVersion(workItemKey, contractVersion)` — the contract version the Verdict *cites*, not
 *    the one in force now. An explanation rendered against a later version would describe
 *    criteria the Verdict never saw, which is the one thing a replayable audit trail must not do
 *    (Req 18.5).
 * 3. `ExplanationGenerator.explain` — the deterministic template, which is pure and cannot fail
 *    (Req 14.1, 14.3).
 *
 * The explanation is rendered without the scoring run's component evidence, because a recorded
 * Verdict does not carry it: component `detail` is dropped on persistence (Req 22.3). The
 * generator's own contract covers this — it reports what it can derive from the Verdict and the
 * contract, and invents nothing.
 *
 * ## Why nothing here can decide anything
 *
 * Three narrowed ports, none of which can write: `Pick<AuditStore, 'get'>`,
 * `Pick<IntentContractBuilder, 'getVersion'>`, `Pick<ExplanationGenerator, 'explain'>`. There is
 * no `recordVerdict`, no `refresh`, and no `explainWithNarrative` — the last one is left off
 * deliberately rather than incidentally: the narrative costs Forge LLM credits against the
 * installation's monthly cap, and an agent that can re-explain a Verdict in a loop must not be
 * able to spend money doing it (Req 6.5). The deterministic template is the whole answer here.
 */

import type { PathToAllowStore } from '../../adapters/storage/pathToAllowStore';
import type { Deadline } from '../../core/deadline';
import type { SecretPattern } from '../../core/redact';
import type { ReasonCode, Verdict, VerdictAction } from '../../core/types';
import type { AuditStore } from '../../services/auditStore';
import type { Explanation, ExplanationGenerator } from '../../services/explanationGenerator';
import {
  ContractAccessDeniedError,
  type IntentContractBuilder,
} from '../../services/intentContractBuilder';
import { absentContract } from '../../services/verdictService';
import {
  callerFor,
  categoryOf,
  defaultActionLogger,
  fail,
  invalidInput,
  logSafely,
  notFoundOnInstallation,
  openActionRequest,
  succeed,
  surfaceFor,
  unauthenticated,
  type ActionContext,
  type ActionLogger,
  type ActionRequestDeps,
  type ActionResult,
  type AgentCaller,
} from './invocation';
import { parseExplainVerdict } from './inputs';
import {
  componentViews,
  contractRefView,
  partialContextWarning,
  pathToAllowView,
  type ComponentScoreView,
  type ContractRefView,
  type PathToAllowView,
} from './views';

/** The one audit read this action makes. There is no write on the port (Req 18.3). */
export type ExplainAuditPort = Pick<AuditStore, 'get'>;

/** One stored contract version, for the version the Verdict cites (Req 18.5). */
export type ExplainContractPort = Pick<IntentContractBuilder, 'getVersion'>;

/** The deterministic explanation only; the LLM narrative is not exposed here (Req 6.5, 14.1). */
export type ExplainGeneratorPort = Pick<ExplanationGenerator, 'explain'>;

/**
 * The stored Path_To_Allow read, by Verdict id (Req 25.17).
 *
 * `get` alone: this action reads what the VerdictService stored when it decided and has no way to
 * write, update, or recompute one. There is no analyzer on this port list.
 */
export type ExplainPathToAllowPort = Pick<PathToAllowStore, 'get'>;

export interface ExplainVerdictDeps extends ActionRequestDeps {
  readonly audit: ExplainAuditPort;
  readonly contracts: ExplainContractPort;
  readonly explanations: ExplainGeneratorPort;
  /**
   * The write-once Path_To_Allow store. Optional: an installation (or test) without one answers
   * "not available" for every ASK and BLOCK Verdict rather than failing (Req 25.17, 25.20).
   */
  readonly pathToAllow?: ExplainPathToAllowPort | null;
}

/** The answer to `explain_verdict` (Req 16.6, 17.3). */
export interface ExplainVerdictView {
  readonly verdictId: string;
  readonly action: VerdictAction;
  /** The chain step that produced the action, e.g. `THRESHOLD`, `PROTECTED_AREA` (Req 14.1). */
  readonly decidingRule: string;
  readonly driftScore: number | 'UNAVAILABLE';
  readonly reasonCodes: readonly ReasonCode[];
  readonly components: readonly ComponentScoreView[];
  /** Template, citations, corrective suggestions, and bounded evidence (Req 14.1, 17.3). */
  readonly explanation: Explanation;
  /** The contract version the Verdict cites, as far as it could be read. */
  readonly contract: ContractRefView;
  /**
   * False when the cited contract version could not be read back. The explanation still describes
   * the Verdict, but its criteria and source evidence are empty for that reason rather than
   * because the change addressed everything.
   */
  readonly contractVersionAvailable: boolean;
  readonly preflight: boolean;
  readonly surface: string;
  readonly createdAt: string;
  readonly partialContextWarning: string | null;
  /**
   * The Path_To_Allow stored for this Verdict (Req 25.17): alternatives with the held components,
   * or "no path to ALLOW" with the deciding rule, or `NOT_AVAILABLE` when nothing was stored.
   * Omitted for an ALLOW Verdict. Read from storage; this action never recomputes it.
   */
  readonly pathToAllow?: PathToAllowView;
  /** Anything a reader should know about how complete this explanation is. */
  readonly warnings: readonly string[];
}

/**
 * What the audit read came back with.
 *
 * `NOT_FOUND` covers three conditions on purpose — no such record, a record that is not a
 * `VERDICT`, and a record the caller may not read — because telling them apart would be a way to
 * learn about work items the caller cannot see (Req 16.6, 18.4).
 */
type VerdictRead =
  | { readonly kind: 'FOUND'; readonly verdict: Verdict; readonly workItemKey: string }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'UNREADABLE' };

const readVerdict = async (
  deps: ExplainVerdictDeps,
  verdictId: string,
  caller: AgentCaller,
  deadline: Deadline,
  logger: ActionLogger,
  patterns: readonly SecretPattern[],
): Promise<VerdictRead> => {
  try {
    const record = await deps.audit.get(verdictId, caller, { deadline });
    const verdict = record?.verdict ?? null;

    if (verdict === null) {
      return { kind: 'NOT_FOUND' };
    }

    return {
      kind: 'FOUND',
      verdict,
      workItemKey: typeof record?.workItemKey === 'string' ? record.workItemKey.trim() : '',
    };
  } catch (error) {
    logSafely(
      logger,
      'warn',
      'action.explainVerdict.readFailed',
      { verdictId, error: categoryOf(error) },
      patterns,
    );

    return { kind: 'UNREADABLE' };
  }
};

/**
 * The Path_To_Allow view for a Verdict, from storage only (Req 25.17).
 *
 * `null` for ALLOW. For ASK and BLOCK, the stored result, or `NOT_AVAILABLE` when there is no
 * store, no entry, an unreadable entry, a failed read, or no time left to read it.
 */
const readPathToAllow = async (
  deps: ExplainVerdictDeps,
  verdict: Verdict,
  deadline: Deadline,
  logger: ActionLogger,
  patterns: readonly SecretPattern[],
): Promise<PathToAllowView | null> => {
  if (verdict.action === 'ALLOW') {
    return null;
  }

  const store = deps.pathToAllow;

  if (store == null || deadline.expired()) {
    return pathToAllowView(verdict.action, null);
  }

  try {
    const stored = await store.get(verdict.id);

    return pathToAllowView(verdict.action, stored?.result ?? null);
  } catch (error) {
    logSafely(
      logger,
      'warn',
      'action.explainVerdict.pathToAllowFailed',
      { verdictId: verdict.id, error: categoryOf(error) },
      patterns,
    );

    return pathToAllowView(verdict.action, null);
  }
};

/** The handler the composition root exports as `index.explain` (manifest `act-explain`). */
export type ExplainVerdictAction = (
  payload: unknown,
  ctx: ActionContext,
) => Promise<ActionResult<ExplainVerdictView>>;

export const createExplainVerdictAction = (deps: ExplainVerdictDeps): ExplainVerdictAction => {
  const logger = deps.logger ?? defaultActionLogger;
  const patterns = deps.secretPatterns ?? [];

  return async (payload, ctx) => {
    const caller = callerFor(ctx);

    if (caller === null) {
      return unauthenticated(patterns);
    }

    const parsed = parseExplainVerdict(payload);

    if (!parsed.ok) {
      return invalidInput(parsed.fields, patterns);
    }

    const { verdictId } = parsed.value;
    const request = await openActionRequest(caller, deps);

    // A Verdict carries its contract *version*, not the Work_Item it belongs to; the record is
    // what names the work item, so the version lookup is keyed on the record's own lineage rather
    // than on anything the caller supplied.
    const read = await readVerdict(deps, verdictId, caller, request.deadline, logger, patterns);

    if (read.kind === 'NOT_FOUND') {
      logSafely(
        logger,
        'debug',
        'action.explainVerdict.notFound',
        { surface: surfaceFor(caller), origin: caller.origin, verdictId },
        patterns,
      );

      return notFoundOnInstallation('verdict with that id', patterns);
    }

    if (read.kind === 'UNREADABLE') {
      return fail(
        'ENGINE_ERROR',
        'the Decision_Record could not be read; try again',
        { detail: { verdictId } },
        patterns,
      );
    }

    const { verdict, workItemKey: recordWorkItemKey } = read;

    const warnings: string[] = [];
    // The stand-in the pipeline itself uses for a request with no contract: every completeness
    // category `POSSIBLY_OMITTED`, no criteria, no sources. Starting from it means an unreadable
    // version renders as "nothing is known" rather than "nothing was outstanding" (Req 3.2, 4.5).
    let contract = absentContract(recordWorkItemKey);
    let contractVersionAvailable = false;

    // A Verdict decided against no contract cites version 0, and there is nothing to look up.
    const citable = recordWorkItemKey !== '' && verdict.contractVersion > 0;

    if (!citable) {
      warnings.push(
        'This Verdict cites no stored Intent_Contract version, so the criteria and source evidence below are empty.',
      );
    } else {
      try {
        const stored = await deps.contracts.getVersion(
          recordWorkItemKey,
          verdict.contractVersion,
          request.deadline,
        );

        if (stored === null) {
          warnings.push(
            'The Intent_Contract version this Verdict cites is no longer stored, so the criteria and source evidence below are empty for that reason, not because nothing was outstanding.',
          );
        } else {
          contract = stored.contract;
          contractVersionAvailable = true;

          if (!stored.hashVerified) {
            warnings.push(
              'The stored contract version does not match its own content hash, so its lineage is damaged.',
            );
          }
        }
      } catch (error) {
        if (error instanceof ContractAccessDeniedError) {
          // The audit store already established the caller may read this work item, so a denial
          // here is a permission that changed or could not be re-established, rather than a probe.
          // The Verdict is still theirs to see; the contract body is not.
          warnings.push(
            'The Intent_Contract version this Verdict cites could not be read with your current permissions.',
          );
        } else {
          logSafely(
            logger,
            'warn',
            'action.explainVerdict.contractFailed',
            { verdictId, version: verdict.contractVersion, error: categoryOf(error) },
            patterns,
          );
          warnings.push(
            'The Intent_Contract version this Verdict cites could not be read, so the evidence below is incomplete.',
          );
        }
      }
    }

    const explanation = deps.explanations.explain(verdict, contract, request.cfg);

    // The stored advice, or "not available". Never recomputed here (Req 25.17): a read that fails
    // or finds nothing answers the same way, and neither changes the Verdict above.
    const pathToAllow = await readPathToAllow(deps, verdict, request.deadline, logger, patterns);

    logSafely(
      logger,
      'debug',
      'action.explainVerdict.explained',
      {
        surface: surfaceFor(caller),
        origin: caller.origin,
        verdictId,
        action: verdict.action,
        decidingRule: verdict.decidingRule,
        contractVersion: verdict.contractVersion,
        contractVersionAvailable,
        warnings: warnings.length,
        configDegraded: request.degraded,
      },
      patterns,
    );

    return succeed(
      {
        verdictId: verdict.id,
        action: verdict.action,
        decidingRule: verdict.decidingRule,
        driftScore: verdict.driftScore,
        reasonCodes: verdict.reasonCodes,
        components: componentViews(verdict),
        explanation,
        contract: contractRefView(contract),
        contractVersionAvailable,
        preflight: verdict.preflight === true,
        surface: verdict.surface,
        createdAt: verdict.createdAt,
        partialContextWarning: partialContextWarning(contract.contextCompleteness),
        ...(pathToAllow === null ? {} : { pathToAllow }),
        warnings,
      },
      patterns,
    );
  };
};
