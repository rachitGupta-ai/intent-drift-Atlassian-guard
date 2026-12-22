/**
 * `jira:adminPage` configuration resolver (Req 9.1–9.4, 9.6, 18.1).
 *
 * This is a surface, so it is thin by construction: it validates the shape of what arrived,
 * confirms the caller's authority, calls one repository, and shapes the answer. Every *rule* it
 * appears to apply already exists and is already tested elsewhere — `validateConfiguration` and
 * `applyConfigUpdate` in `src/core/config`, the version lineage and the
 * invalid-stored-version walk-back in `src/adapters/storage/configRepository`, the spend
 * arithmetic in `src/core/spend/spendGuard`. Nothing here re-decides any of it, and in particular
 * nothing here validates a field, numbers a version, or records an editor by hand.
 *
 * ## The page edits the thing that decides
 *
 * Weights, thresholds, budgets, the coverage provider, and the spend caps are read on the path
 * that produces a Verdict, so this is the one surface where a bad write changes enforcement for
 * everybody. Three consequences are structural rather than conditional:
 *
 * - **A write needs proven authority.** Every mutating entry point goes through
 *   {@link requireAuthority}, which asks Jira whether the caller administers the project. An
 *   answer the app could not obtain — a failed permission read, a missing reference work item, a
 *   thrown client — is `AUTHORITY_UNRESOLVED`, which is a refusal. "Could not tell" is never
 *   read as "yes", because the one mistake that matters here is the one that lets a non-admin
 *   lower a BLOCK threshold.
 * - **A rejected submission changes nothing.** `applyConfigUpdate` already returns the unchanged
 *   last valid version alongside the field errors, and the repository writes nothing on
 *   rejection. This resolver's job is to *surface* both: the per-field errors go to the form and
 *   `inForce` carries the configuration that is still in effect (Req 9.3). There is no partial
 *   apply anywhere on this path — the configuration is written as one immutable version or not
 *   at all.
 * - **An invalid *stored* configuration is reported, not used.** The repository walks back to the
 *   newest version that still validates (or the install-time defaults) and reports every version
 *   it refused. {@link AdminConfigurationView.rejectedVersions} is that report reaching the
 *   admin. A `STUB` coverage provider that survived a promotion to production is exactly this
 *   case, and the admin needs to see the version number, not a silently different behaviour.
 *
 * ## What is not here
 *
 * No UI (task 25.2), no field-by-field validation, no version arithmetic, and no clock reads on
 * the decision path: instants come from an injected {@link InstantSource} so a test can pin the
 * spend month, and elapsed time comes from an injected {@link Clock} the authority deadline is
 * built on.
 *
 * `CONFIG_CHANGE` Decision_Records are appended for the two operations that mint a configuration
 * version — a configuration edit and a registered-agent change (Req 9.4, 18.1). Policy_Rule and
 * Protected_Area edits are versionless working state with no `configVersion` to record against,
 * and the audit record id is derived from that version, so recording them under a neighbouring
 * version's id would collide with a real version's record. They are written and reported without
 * an audit append.
 *
 * ## Response shape
 *
 * Every entry point answers {@link AdminResult}: `ok: true` with a view, or `ok: false` with a
 * reason, a message, the field errors when there are any, and the configuration still in force
 * when the refusal concerned a configuration write. Nothing in any view is secret — the
 * configuration holds thresholds, model ids, and account ids, and no credential — and every
 * diagnostic goes through `sanitizeForLog` before it reaches the injected logger (Req 22.4, 22.5).
 */

import type { ConfigValidationError, SubmittedConfiguration } from '../../core/config';
import { createDeadline, type Clock, type Deadline } from '../../core/deadline';
import { sanitizeForLog } from '../../core/redact';
import {
  cost,
  parseInstant,
  utcDay,
  utcMonth,
  type LlmSpendGuard,
} from '../../core/spend/spendGuard';
import type {
  AccountId,
  Actor,
  DriftConfiguration,
  Environment,
  PolicyRule,
  ProtectedArea,
  SpendSummary,
} from '../../core/types';

import type { JiraClient } from '../../adapters/jira/jiraClient';
import type {
  ConfigRepository,
  RejectedConfiguration,
  RejectedPolicyRule,
} from '../../adapters/storage/configRepository';
import {
  KvsRepositoryError,
  systemInstant,
  type InstantSource,
} from '../../adapters/storage/kvsRepository';
import type { AuditStore } from '../../services/auditStore';

/* -------------------------------------------------------------------------- */
/* Ports                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The storage this page drives. A `Pick` of the real repository rather than a new interface, so
 * the repository satisfies it structurally and a test fake is checked against the same contract.
 */
export type AdminConfigStore = Pick<
  ConfigRepository,
  | 'current'
  | 'install'
  | 'update'
  | 'setRegisteredAgents'
  | 'registeredAgents'
  | 'policyRules'
  | 'putPolicyRule'
  | 'deletePolicyRule'
  | 'protectedAreas'
  | 'setProtectedAreas'
>;

/**
 * The authority probe (Req 9.1).
 *
 * `isProjectAdmin` runs as the requesting user and answers a typed failure rather than `false`
 * when it cannot tell, which is the distinction this surface depends on.
 */
export type AdminAuthorityReader = Pick<JiraClient, 'isProjectAdmin'>;

/** The audit append for a configuration version (Req 9.4, 18.1). */
export type AdminAuditRecorder = Pick<AuditStore, 'recordConfigChange'>;

/** The spend ledger view shown on the page (Req 9.1). */
export type AdminSpendReader = Pick<LlmSpendGuard, 'usage'>;

/** Categorical diagnostics only; every payload passes through `sanitizeForLog` first. */
export interface AdminLogger {
  warn(event: string, detail?: unknown): void;
}

/**
 * Which counter store backs the spend ledger, which decides whether the enforced budget can be
 * overshot at all (design: "Concurrency across invocations").
 *
 * `SQL` applies a reservation in one conditional statement and never overshoots. `KVS_SHARDED`
 * can lose an update inside its compare-and-set window and overshoot a shard by one in-flight
 * worst case, bounded overall by `shards × maxReservationUsd` — the number this page shows so the
 * admin reads the budget as the bound it actually is.
 */
export type SpendCounterStoreKind = 'SQL' | 'KVS_SHARDED';

export interface AdminResolverDeps {
  readonly store: AdminConfigStore;
  readonly jira: AdminAuthorityReader;
  readonly audit: AdminAuditRecorder;
  /** Absent when the LLM spend ledger is not wired; the spend views then refuse rather than report zero. */
  readonly spend?: AdminSpendReader;
  /** Decides whether `STUB` coverage is permitted (Req 9.2). */
  readonly environment: Environment;
  /** How the ledger is counted; decides the overshoot bound shown on the page. */
  readonly spendCounterStore?: SpendCounterStoreKind;
  /** Shard count of the KVS fallback ledger. Ignored for `SQL`. */
  readonly spendShards?: number;
  /** Elapsed-time source for the authority deadline. Defaults to the wall clock. */
  readonly clock?: Clock;
  /** ISO instant source, used to name the spend month. Defaults to the wall clock. */
  readonly now?: InstantSource;
  /** Budget for the authority probe. Defaults to {@link DEFAULT_AUTHORITY_BUDGET_MS}. */
  readonly authorityBudgetMs?: number;
  readonly logger?: AdminLogger;
}

/* -------------------------------------------------------------------------- */
/* Result shape                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Why a request was refused.
 *
 * - `NOT_AUTHORIZED` — Jira answered that the caller does not administer the project.
 * - `AUTHORITY_UNRESOLVED` — the app could not establish that they do. A refusal, never a pass.
 * - `ORIGIN_NOT_PERMITTED` — the request did not arrive from a human UI interaction. Thresholds
 *   are not an agent-writable surface (Req 2.5, 12.4 applied to configuration).
 * - `UNIDENTIFIED_ACTOR` — no account id to record as the editor (Req 9.4).
 * - `INVALID_REQUEST` — the payload was not the shape this entry point accepts.
 * - `VALIDATION_FAILED` — the submission was rejected by validation; `errors` names every
 *   offending field and `inForce` is the configuration still in effect (Req 9.3).
 * - `STORAGE_ERROR` — the repository could not answer; `detail` is the fault category only.
 * - `SPEND_UNAVAILABLE` — no spend ledger is wired, so there is no usage to report.
 */
export type AdminRefusalReason =
  | 'NOT_AUTHORIZED'
  | 'AUTHORITY_UNRESOLVED'
  | 'ORIGIN_NOT_PERMITTED'
  | 'UNIDENTIFIED_ACTOR'
  | 'INVALID_REQUEST'
  | 'VALIDATION_FAILED'
  | 'STORAGE_ERROR'
  | 'SPEND_UNAVAILABLE';

/** A refused request. Carries nothing but constants, field names, and configuration values. */
export interface AdminRefused {
  readonly ok: false;
  readonly reason: AdminRefusalReason;
  readonly message: string;
  /** Per-field errors for the form; empty unless `reason` is `VALIDATION_FAILED`. */
  readonly errors: readonly ConfigValidationError[];
  /** The configuration still in force, when the refusal concerned a configuration write. */
  readonly inForce?: DriftConfiguration;
  /** A fault or failure category. Never a message, key, or URL. */
  readonly detail?: string;
}

export type AdminResult<T> = { readonly ok: true; readonly data: T } | AdminRefused;

/** Something the page should show that is not an error in the request. */
export interface AdminWarning {
  readonly area: 'CONFIGURATION' | 'POLICY_RULES' | 'PROTECTED_AREAS' | 'SPEND';
  readonly message: string;
  /** A fault category when the warning came from a failure. */
  readonly detail?: string;
}

/** Everything the admin page renders in one read (Req 9.1). */
export interface AdminConfigurationView {
  readonly environment: Environment;
  /** The version in force: the newest stored version that validates, or the defaults. */
  readonly configuration: DriftConfiguration;
  /** False when `configuration` is `defaultConfiguration()` rather than a stored version. */
  readonly stored: boolean;
  /** True when this read seeded the install-time default as version 1 (Req 9.6). */
  readonly initialized: boolean;
  /**
   * Stored versions that exist and were *not* used because they no longer validate, newest
   * first, with the offending fields (Req 9.3). Non-empty is a fault the admin must see.
   */
  readonly rejectedVersions: readonly RejectedConfiguration[];
  readonly policyRules: readonly PolicyRule[];
  /** Stored Policy_Rules that would not parse; reported so a DENY cannot vanish silently. */
  readonly rejectedPolicyRules: readonly RejectedPolicyRule[];
  readonly protectedAreas: ProtectedArea;
  /** False when the Protected_Areas document was unreadable — not the same as "none". */
  readonly protectedAreasReadable: boolean;
  readonly registeredAgents: readonly AccountId[];
  readonly warnings: readonly AdminWarning[];
}

/** What a configuration write did (Req 9.3, 9.4). */
export interface ConfigurationUpdateView {
  /** The version now in force: the new one. */
  readonly configuration: DriftConfiguration;
  readonly version: number;
  /** The administrator recorded as the editor (Req 9.4). */
  readonly editedBy: AccountId;
  /** False when an identical version was already stored; the version in force is the same either way. */
  readonly stored: boolean;
  /** True when the `CONFIG_CHANGE` Decision_Record was appended (Req 18.1). */
  readonly recorded: boolean;
}

/** A stored Policy_Rule, as projected by the repository. */
export interface PolicyRuleWriteView {
  readonly rule: PolicyRule;
}

/** The spend panel (Req 9.1, design: "Visibility"). */
export interface SpendUsageView {
  readonly environment: Environment;
  /** `YYYY-MM`, the month the ledger was read for. */
  readonly month: string;
  /** `YYYY-MM-DD` for the daily call counts, or null when the whole month was read. */
  readonly day: string | null;
  readonly summary: SpendSummary;
  /** Dollars held by in-flight reservations right now. */
  readonly reservedUsd: number;
  /** `LIVE` when `@forge/llm` pricing was readable, `STATIC` when the configured table was used. */
  readonly rateSource: SpendSummary['rateSource'];
  readonly monthlyBudgetUsd: number;
  readonly dailyCallCap: number;
  readonly counterStore: SpendCounterStoreKind;
  readonly shards: number;
  /**
   * The worst-case price of one reservation under the configured token caps and fallback rates,
   * or null when the configured models are unpriced.
   */
  readonly maxReservationUsd: number | null;
  /** `0` for `SQL`, which cannot overshoot; `shards × maxReservationUsd` for the KVS fallback. */
  readonly overshootBoundUsd: number;
  readonly warnings: readonly AdminWarning[];
}

/** The spend export for the cost check (task 25.1). */
export interface UsageExportView {
  readonly generatedAt: string;
  /** The {@link SpendUsageView} as JSON; stable key order, so two identical reads export identically. */
  readonly json: string;
}

/* -------------------------------------------------------------------------- */
/* Requests                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * What every mutating request must carry.
 *
 * `authorityWorkItemKey` is a work item in the project whose administration authority is being
 * probed: `isProjectAdmin` asks Jira about the caller's permissions *on an issue*, which is the
 * only authority answer the app can obtain as the requesting user. The admin page supplies one;
 * a request without one cannot have its authority established, and is refused as
 * `AUTHORITY_UNRESOLVED` rather than admitted on the strength of the page having rendered at all.
 */
export interface AdminWriteRequest {
  readonly actor: Actor;
  readonly authorityWorkItemKey: string;
  /** An enclosing request deadline. Defaults to a fresh {@link DEFAULT_AUTHORITY_BUDGET_MS} budget. */
  readonly deadline?: Deadline;
}

export interface ConfigurationUpdateRequest extends AdminWriteRequest {
  /** The editable fields as submitted; `version` and `editedBy` in it are ignored (Req 9.4). */
  readonly configuration: SubmittedConfiguration;
}

export interface PolicyRuleWriteRequest extends AdminWriteRequest {
  readonly rule: PolicyRule;
}

export interface PolicyRuleDeleteRequest extends AdminWriteRequest {
  readonly id: string;
}

export interface ProtectedAreaWriteRequest extends AdminWriteRequest {
  readonly globs: readonly string[];
}

export interface RegisteredAgentsWriteRequest extends AdminWriteRequest {
  readonly accountIds: readonly AccountId[];
}

/** Which ledger window to read. Both fields default to the injected instant's UTC month and day. */
export interface SpendUsageRequest {
  readonly month?: string;
  readonly day?: string;
}

/** The admin page's resolver definitions (manifest: `admin-resolver`). */
export interface AdminResolver {
  /** Everything the page renders, seeding the install-time default on first read (Req 9.1, 9.6). */
  getConfiguration(): Promise<AdminResult<AdminConfigurationView>>;
  /** Validate and store the next configuration version (Req 9.2, 9.3, 9.4). */
  updateConfiguration(
    request: ConfigurationUpdateRequest,
  ): Promise<AdminResult<ConfigurationUpdateView>>;
  /** Replace the registered agent accounts, as a versioned configuration edit (Req 4.3, 9.4). */
  setRegisteredAgents(
    request: RegisteredAgentsWriteRequest,
  ): Promise<AdminResult<ConfigurationUpdateView>>;
  /** Validate and store one Policy_Rule (Req 9.3, 10.3). */
  putPolicyRule(request: PolicyRuleWriteRequest): Promise<AdminResult<PolicyRuleWriteView>>;
  /** Remove one Policy_Rule. Removing an absent rule is not an error. */
  deletePolicyRule(request: PolicyRuleDeleteRequest): Promise<AdminResult<{ readonly id: string }>>;
  /** Replace the admin-defined Protected_Areas (Req 10.2). */
  setProtectedAreas(request: ProtectedAreaWriteRequest): Promise<AdminResult<ProtectedArea>>;
  /** Month-to-date spend, reservations, rate source, and the overshoot bound (Req 9.1). */
  getSpendUsage(request?: SpendUsageRequest): Promise<AdminResult<SpendUsageView>>;
  /** The same view as JSON, for the cost check. */
  exportUsageJson(request?: SpendUsageRequest): Promise<AdminResult<UsageExportView>>;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Budget for the authority probe. Matches the audit store's permission budget: one
 * `mypermissions` call, inside a resolver whose own hard limit is 25 s.
 */
export const DEFAULT_AUTHORITY_BUDGET_MS = 10_000;

/** `YYYY-MM`. */
const MONTH_PATTERN = /^\d{4}-\d{2}$/;
/** `YYYY-MM-DD`. */
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const MICROS_PER_USD = 1_000_000;

/** Dollars rounded to the micro-dollar, so a displayed bound does not carry float noise. */
const roundUsd = (usd: number): number =>
  Number.isFinite(usd) ? Math.round(usd * MICROS_PER_USD) / MICROS_PER_USD : 0;

const refuse = (
  reason: AdminRefusalReason,
  message: string,
  extra: {
    readonly errors?: readonly ConfigValidationError[];
    readonly inForce?: DriftConfiguration;
    readonly detail?: string;
  } = {},
): AdminRefused => ({
  ok: false,
  reason,
  message,
  errors: extra.errors ?? [],
  ...(extra.inForce === undefined ? {} : { inForce: extra.inForce }),
  ...(extra.detail === undefined ? {} : { detail: extra.detail }),
});

const succeed = <T>(data: T): AdminResult<T> => ({ ok: true, data });

const isObject = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

const isNonBlankString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

/** The fault category of a repository failure, with nothing in it that could leak (Req 22.4). */
const faultOf = (error: unknown): string =>
  error instanceof KvsRepositoryError ? error.fault : 'UNEXPECTED';

/* -------------------------------------------------------------------------- */
/* The resolver                                                               */
/* -------------------------------------------------------------------------- */

/** Build the admin page resolver (Req 9.1–9.4, 9.6, 18.1). */
export const createAdminResolver = (deps: AdminResolverDeps): AdminResolver => {
  const { store, jira, audit, spend, environment } = deps;
  const clock: Clock = deps.clock ?? ((): number => Date.now());
  const instant = deps.now ?? systemInstant;
  const logger = deps.logger;
  const authorityBudgetMs =
    typeof deps.authorityBudgetMs === 'number' && deps.authorityBudgetMs > 0
      ? Math.floor(deps.authorityBudgetMs)
      : DEFAULT_AUTHORITY_BUDGET_MS;
  const counterStore: SpendCounterStoreKind = deps.spendCounterStore ?? 'SQL';
  const shards =
    typeof deps.spendShards === 'number' && deps.spendShards >= 1
      ? Math.floor(deps.spendShards)
      : 1;

  const warn = (event: string, detail?: unknown): void => {
    logger?.warn(event, sanitizeForLog(detail));
  };

  /* ---------------------------------------------------------------------- */
  /* Authority (Req 9.1)                                                    */
  /* ---------------------------------------------------------------------- */

  /**
   * The refusal that blocks a write, or null when the caller's administration authority was
   * positively established.
   *
   * Every branch that is not a live `true` from Jira is a refusal. A failed permission read, a
   * client that threw, a missing reference work item, and a non-boolean answer all land on
   * `AUTHORITY_UNRESOLVED`: this page edits enforcement thresholds, so an unanswered authority
   * question is the one case where guessing has a direction that matters.
   */
  const requireAuthority = async (request: AdminWriteRequest): Promise<AdminRefused | null> => {
    if (!isObject(request)) {
      return refuse('INVALID_REQUEST', 'the request payload must be an object');
    }

    const actor = request.actor;
    if (!isObject(actor) || !isNonBlankString(actor.accountId)) {
      return refuse('UNIDENTIFIED_ACTOR', 'the request must name the account making the change');
    }
    if (actor.origin !== 'HUMAN_UI') {
      // Configuration is not an agent-writable surface: thresholds decide every later Verdict.
      warn('admin.write.origin_rejected', { origin: actor.origin });
      return refuse(
        'ORIGIN_NOT_PERMITTED',
        'configuration changes are accepted only from a human admin page interaction',
        { detail: typeof actor.origin === 'string' ? actor.origin : 'UNKNOWN' },
      );
    }

    if (!isNonBlankString(request.authorityWorkItemKey)) {
      return refuse(
        'AUTHORITY_UNRESOLVED',
        'the request must name a work item whose project administration authority can be checked',
        { detail: 'NO_REFERENCE' },
      );
    }

    const deadline =
      request.deadline ?? createDeadline(clock(), authorityBudgetMs, clock);

    let answer: Awaited<ReturnType<AdminAuthorityReader['isProjectAdmin']>>;
    try {
      answer = await jira.isProjectAdmin(request.authorityWorkItemKey.trim(), deadline);
    } catch (error) {
      warn('admin.authority.unresolved', { cause: 'THROWN', fault: faultOf(error) });
      return refuse('AUTHORITY_UNRESOLVED', 'the administration check could not be completed', {
        detail: 'THROWN',
      });
    }

    if (!answer.ok) {
      warn('admin.authority.unresolved', {
        kind: answer.failure.kind,
        cause: answer.failure.cause,
        status: answer.failure.status,
      });
      return refuse('AUTHORITY_UNRESOLVED', 'the administration check could not be completed', {
        detail: answer.failure.kind,
      });
    }

    // Strictly `true`. Anything else is "not established", which is not permission.
    if (answer.data !== true) {
      warn('admin.authority.denied', { accountId: actor.accountId });
      return refuse('NOT_AUTHORIZED', 'only a project administrator may change this configuration');
    }

    return null;
  };

  /* ---------------------------------------------------------------------- */
  /* Reads (Req 9.1, 9.3, 9.6)                                              */
  /* ---------------------------------------------------------------------- */

  const getConfiguration = async (): Promise<AdminResult<AdminConfigurationView>> => {
    const warnings: AdminWarning[] = [];

    let inForce;
    try {
      inForce = await store.current(environment);
    } catch (error) {
      warn('admin.configuration.unreadable', { fault: faultOf(error) });
      return refuse('STORAGE_ERROR', 'the stored configuration could not be read', {
        detail: faultOf(error),
      });
    }

    // Seed the install-time default on first read (Req 9.6). The repository's `install` is
    // idempotent and conditional, so two admins opening the page at once cannot mint two
    // version 1s.
    let initialized = false;
    if (!inForce.stored) {
      try {
        inForce = await store.install(environment);
        initialized = inForce.stored;
      } catch (error) {
        // The page still renders the defaults that are in force; it just says they are not stored.
        warnings.push({
          area: 'CONFIGURATION',
          message: 'the install-time default configuration could not be stored',
          detail: faultOf(error),
        });
        warn('admin.configuration.install_failed', { fault: faultOf(error) });
      }
    }

    if (inForce.rejected.length > 0) {
      warnings.push({
        area: 'CONFIGURATION',
        message: `${inForce.rejected.length} stored configuration version(s) failed validation and are not in use`,
      });
    }

    let policyRules: readonly PolicyRule[] = [];
    let rejectedPolicyRules: readonly RejectedPolicyRule[] = [];
    try {
      const read = await store.policyRules();
      policyRules = read.rules;
      rejectedPolicyRules = read.rejected;
      if (read.rejected.length > 0) {
        warnings.push({
          area: 'POLICY_RULES',
          message: `${read.rejected.length} stored Policy_Rule(s) could not be read and are not being enforced`,
        });
      }
    } catch (error) {
      warnings.push({
        area: 'POLICY_RULES',
        message: 'the stored Policy_Rules could not be read',
        detail: faultOf(error),
      });
      warn('admin.policy_rules.unreadable', { fault: faultOf(error) });
    }

    // A malformed Protected_Areas document is reported as unreadable, never rendered as an empty
    // list: "nothing is protected" is a fail-open the admin would have no way to notice (Req 10.2).
    let protectedAreas: ProtectedArea = { globs: [] };
    let protectedAreasReadable = true;
    try {
      protectedAreas = await store.protectedAreas();
    } catch (error) {
      protectedAreasReadable = false;
      warnings.push({
        area: 'PROTECTED_AREAS',
        message: 'the stored Protected_Areas could not be read; the list shown is not authoritative',
        detail: faultOf(error),
      });
      warn('admin.protected_areas.unreadable', { fault: faultOf(error) });
    }

    let registeredAgents: readonly AccountId[] = [];
    try {
      registeredAgents = await store.registeredAgents(environment);
    } catch (error) {
      warnings.push({
        area: 'CONFIGURATION',
        message: 'the registered agent accounts could not be read',
        detail: faultOf(error),
      });
      warn('admin.registered_agents.unreadable', { fault: faultOf(error) });
    }

    return succeed({
      environment,
      configuration: inForce.configuration,
      stored: inForce.stored,
      initialized,
      rejectedVersions: inForce.rejected,
      policyRules,
      rejectedPolicyRules,
      protectedAreas,
      protectedAreasReadable,
      registeredAgents,
      warnings,
    });
  };

  /* ---------------------------------------------------------------------- */
  /* Configuration writes (Req 9.2, 9.3, 9.4)                               */
  /* ---------------------------------------------------------------------- */

  /**
   * Append the `CONFIG_CHANGE` Decision_Record for an accepted version (Req 9.4, 18.1).
   *
   * A failed append is reported as `recorded: false`, not raised: the version is already stored
   * and in force, and reporting the write as failed would leave the admin page disagreeing with
   * the configuration the decision path is now using.
   */
  const recordChange = async (version: number, actor: Actor): Promise<boolean> => {
    try {
      await audit.recordConfigChange({ configVersion: version, actor, createdAt: instant() });
      return true;
    } catch (error) {
      warn('admin.config_change.unrecorded', { version, fault: faultOf(error) });
      return false;
    }
  };

  /** Shape the repository's update outcome, appending the audit record when it was accepted. */
  const shapeUpdate = async (
    outcome: Awaited<ReturnType<AdminConfigStore['update']>>,
    actor: Actor,
  ): Promise<AdminResult<ConfigurationUpdateView>> => {
    if (!outcome.accepted) {
      // Nothing was written. The errors go to the fields that caused them and the configuration
      // still in force travels with them, which is the whole of Req 9.3.
      return refuse('VALIDATION_FAILED', 'the submitted configuration was rejected', {
        errors: outcome.errors,
        inForce: outcome.configuration,
      });
    }

    const recorded = await recordChange(outcome.configuration.version, actor);
    return succeed({
      configuration: outcome.configuration,
      version: outcome.configuration.version,
      editedBy: outcome.configuration.editedBy,
      stored: outcome.stored,
      recorded,
    });
  };

  const updateConfiguration = async (
    request: ConfigurationUpdateRequest,
  ): Promise<AdminResult<ConfigurationUpdateView>> => {
    const refusal = await requireAuthority(request);
    if (refusal !== null) return refusal;

    if (!isObject(request.configuration)) {
      return refuse('INVALID_REQUEST', 'the submitted configuration must be an object');
    }

    try {
      const outcome = await store.update(
        request.configuration,
        request.actor.accountId,
        environment,
        { now: instant() },
      );
      return await shapeUpdate(outcome, request.actor);
    } catch (error) {
      warn('admin.configuration.write_failed', { fault: faultOf(error) });
      return refuse('STORAGE_ERROR', 'the configuration could not be stored', {
        detail: faultOf(error),
      });
    }
  };

  const setRegisteredAgents = async (
    request: RegisteredAgentsWriteRequest,
  ): Promise<AdminResult<ConfigurationUpdateView>> => {
    const refusal = await requireAuthority(request);
    if (refusal !== null) return refusal;

    if (!Array.isArray(request.accountIds) || !request.accountIds.every(isNonBlankString)) {
      return refuse('INVALID_REQUEST', 'accountIds must be a list of non-blank account ids');
    }

    try {
      const outcome = await store.setRegisteredAgents(
        request.accountIds,
        request.actor.accountId,
        environment,
        { now: instant() },
      );
      return await shapeUpdate(outcome, request.actor);
    } catch (error) {
      warn('admin.registered_agents.write_failed', { fault: faultOf(error) });
      return refuse('STORAGE_ERROR', 'the registered agent accounts could not be stored', {
        detail: faultOf(error),
      });
    }
  };

  /* ---------------------------------------------------------------------- */
  /* Policy_Rules and Protected_Areas (Req 9.3, 10.2, 10.3)                 */
  /* ---------------------------------------------------------------------- */

  const putPolicyRule = async (
    request: PolicyRuleWriteRequest,
  ): Promise<AdminResult<PolicyRuleWriteView>> => {
    const refusal = await requireAuthority(request);
    if (refusal !== null) return refusal;

    if (!isObject(request.rule)) {
      return refuse('INVALID_REQUEST', 'the submitted Policy_Rule must be an object');
    }

    try {
      const outcome = await store.putPolicyRule(request.rule, { now: instant() });
      if (!outcome.accepted || outcome.rule === null) {
        // Pattern-syntax and action errors arrive keyed by field, the same shape the
        // configuration form renders (Req 9.3).
        return refuse('VALIDATION_FAILED', 'the submitted Policy_Rule was rejected', {
          errors: outcome.errors,
        });
      }
      return succeed({ rule: outcome.rule });
    } catch (error) {
      warn('admin.policy_rule.write_failed', { fault: faultOf(error) });
      return refuse('STORAGE_ERROR', 'the Policy_Rule could not be stored', {
        detail: faultOf(error),
      });
    }
  };

  const deletePolicyRule = async (
    request: PolicyRuleDeleteRequest,
  ): Promise<AdminResult<{ readonly id: string }>> => {
    const refusal = await requireAuthority(request);
    if (refusal !== null) return refusal;

    if (!isNonBlankString(request.id)) {
      return refuse('INVALID_REQUEST', 'the Policy_Rule id must be a non-blank string');
    }

    const id = request.id.trim();
    try {
      await store.deletePolicyRule(id);
      return succeed({ id });
    } catch (error) {
      warn('admin.policy_rule.delete_failed', { fault: faultOf(error) });
      return refuse('STORAGE_ERROR', 'the Policy_Rule could not be removed', {
        detail: faultOf(error),
      });
    }
  };

  const setProtectedAreas = async (
    request: ProtectedAreaWriteRequest,
  ): Promise<AdminResult<ProtectedArea>> => {
    const refusal = await requireAuthority(request);
    if (refusal !== null) return refusal;

    if (!Array.isArray(request.globs) || !request.globs.every((glob) => typeof glob === 'string')) {
      return refuse('INVALID_REQUEST', 'globs must be a list of strings');
    }

    try {
      // The repository trims, de-duplicates, and sorts; the stored document is what comes back.
      const stored = await store.setProtectedAreas({ globs: [...request.globs] }, { now: instant() });
      return succeed(stored);
    } catch (error) {
      warn('admin.protected_areas.write_failed', { fault: faultOf(error) });
      return refuse('STORAGE_ERROR', 'the Protected_Areas could not be stored', {
        detail: faultOf(error),
      });
    }
  };

  /* ---------------------------------------------------------------------- */
  /* Spend (Req 9.1)                                                        */
  /* ---------------------------------------------------------------------- */

  /**
   * The worst-case price of one reservation under the configured token caps, taken over both
   * configured models, or null when neither is priced by `llmStaticRates`.
   *
   * Priced from the configured fallback table rather than live `@forge/llm` pricing: the bound is
   * shown next to a `rateSource`, so the admin can see which table it was derived from, and the
   * page must not make an LLM pricing call of its own just to render a bound.
   */
  const maxReservationUsd = (cfg: DriftConfiguration): number | null => {
    const rates = cfg.llmStaticRates ?? {};
    const priced = [cfg.forgeLlmDefaultModel, cfg.forgeLlmEscalationModel]
      .filter(isNonBlankString)
      .map((model) => cost(model, cfg.llmMaxInputTokens, cfg.llmMaxOutputTokens, rates))
      .filter((usd): usd is number => usd != null);

    return priced.length === 0 ? null : roundUsd(Math.max(...priced));
  };

  const spendUsage = async (
    request: SpendUsageRequest = {},
  ): Promise<AdminResult<SpendUsageView>> => {
    if (spend === undefined) {
      return refuse('SPEND_UNAVAILABLE', 'no LLM spend ledger is configured for this installation');
    }

    const requestedMonth = request?.month;
    const requestedDay = request?.day;
    if (requestedMonth !== undefined && !MONTH_PATTERN.test(requestedMonth)) {
      return refuse('INVALID_REQUEST', 'month must be formatted YYYY-MM');
    }
    if (requestedDay !== undefined && !DAY_PATTERN.test(requestedDay)) {
      return refuse('INVALID_REQUEST', 'day must be formatted YYYY-MM-DD');
    }

    const nowInstant = parseInstant(instant());
    if (nowInstant === null && (requestedMonth === undefined || requestedDay === undefined)) {
      return refuse('INVALID_REQUEST', 'the current instant could not be resolved to a month', {
        detail: 'UNPARSABLE_INSTANT',
      });
    }

    const month = requestedMonth ?? (nowInstant === null ? '' : utcMonth(nowInstant));
    // Today's call counts are the default only for the current month. A month the admin asked for
    // explicitly gets that whole month's counts rather than a day from a different one.
    const day =
      requestedDay ??
      (requestedMonth === undefined && nowInstant !== null ? utcDay(nowInstant) : null);

    let inForce;
    try {
      inForce = await store.current(environment);
    } catch (error) {
      warn('admin.spend.configuration_unreadable', { fault: faultOf(error) });
      return refuse('STORAGE_ERROR', 'the stored configuration could not be read', {
        detail: faultOf(error),
      });
    }

    let summary: SpendSummary;
    try {
      summary = await spend.usage({
        environment,
        month,
        ...(day === null ? {} : { day }),
      });
    } catch (error) {
      warn('admin.spend.unreadable', { fault: faultOf(error) });
      return refuse('STORAGE_ERROR', 'the LLM spend ledger could not be read', {
        detail: faultOf(error),
      });
    }

    const cfg = inForce.configuration;
    const worstCase = maxReservationUsd(cfg);
    const warnings: AdminWarning[] = [];
    if (worstCase === null) {
      warnings.push({
        area: 'SPEND',
        message: 'the configured models are not priced by llmStaticRates, so no overshoot bound can be shown',
      });
    }
    if (inForce.rejected.length > 0) {
      warnings.push({
        area: 'CONFIGURATION',
        message: 'the spend caps shown come from an older configuration version; a newer stored version failed validation',
      });
    }

    return succeed({
      environment,
      month,
      day,
      summary,
      reservedUsd: summary.reservedUsd,
      rateSource: summary.rateSource,
      monthlyBudgetUsd: cfg.llmMonthlyBudgetUsd,
      dailyCallCap: cfg.llmDailyCallCapPerInstall,
      counterStore,
      shards: counterStore === 'SQL' ? 1 : shards,
      maxReservationUsd: worstCase,
      // The SQL path applies a reservation in one conditional statement, so the committed total
      // can never pass the budget; the sharded KVS fallback can lose one in-flight worst case
      // per shard.
      overshootBoundUsd:
        counterStore === 'SQL' || worstCase === null ? 0 : roundUsd(shards * worstCase),
      warnings,
    });
  };

  return {
    getConfiguration,
    updateConfiguration,
    setRegisteredAgents,
    putPolicyRule,
    deletePolicyRule,
    setProtectedAreas,
    getSpendUsage: spendUsage,
    exportUsageJson: async (request = {}) => {
      const usage = await spendUsage(request);
      if (!usage.ok) return usage;

      // The view is built field by field in a fixed order and `callsTodayByInstall` is already
      // sorted by the spend guard, so the serialization is identical for identical input.
      return succeed({
        generatedAt: instant(),
        json: JSON.stringify(usage.data, null, 2),
      });
    },
  };
};
