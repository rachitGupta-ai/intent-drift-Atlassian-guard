/**
 * The composition root (spec task 29.1, Req 6.5, 8.7, 11.2, 22.6, 22.7).
 *
 * Every other module in this app is written to be handed its collaborators. This is the one that
 * decides what they are. It is therefore also the only module allowed to know *all* of them, and
 * the only one that reads the wall clock, mints an id, touches an environment variable, or asks
 * the platform who it is. `src/index.ts` is a thin re-export over what this file builds; nothing
 * else imports it.
 *
 * ```
 *  @forge/kvs ─► repositories ─┬─► AuditStore ─────► WriteBackService ─┐
 *  @forge/api ─► Jira/Confluence/TWG clients ─► IntentContractBuilder  ├─► VerdictService
 *  @forge/sql / @forge/kvs ─► CounterStore ─► LlmSpendGuard ─► registry┘        │
 *  @forge/llm ─► FORGE_LLM provider ─► CriteriaCoverage ────────────────────────┘
 *                                                   │
 *            panel · dashboard · admin · 4 actions · MCP tools · writeback consumer
 * ```
 *
 * ## Six decisions this file owns
 *
 * 1. **The installation's identity.** `installationId` names the daily call-cap bucket and
 *    `environment` names the monthly spend bucket and gates the STUB provider. Both come from the
 *    Forge runtime through `readAppRuntimeIdentity`, never from a payload, and both fall back to
 *    the strictest reading (`production`, a shared unresolved bucket) when the runtime cannot be
 *    reached (Req 6.5, 9.2).
 * 2. **The reservation id.** `SpendGuardDeps.newReservationId` is required and the core holds no
 *    random source, so `systemReservationId` supplies a UUID that is checked to be a legal storage
 *    key segment — the same shape `systemVerdictId` already solved for Verdict ids (Req 8.5).
 * 3. **Which counter store backs the spend ledger.** SQL is the primary and cannot overshoot the
 *    budget; the sharded KVS fallback can, by up to `shards × maxReservationUsd`. So the fallback
 *    is adopted only when SQL is *established* to be unavailable — see
 *    `spendCounterStoreSelection.ts` for the probe and for why an inconclusive probe keeps the
 *    primary.
 * 4. **That STUB cannot exist in production.** Two independent reasons, and the first is the one
 *    that matters: this file does not import `test/support/stubCoverage.ts`, so there is no STUB
 *    factory anywhere in the production bundle for a stored configuration to resolve to. On top of
 *    that, `createCoverageProviderRegistry` refuses to register a test provider unless a
 *    non-production build flag *and* a non-production environment both hold, and the flag defaults
 *    to false. A configuration naming STUB therefore resolves to DETERMINISTIC with an
 *    `ENGINE_ERROR` category, which {@link withSubstitutionLogging} is here to log (Req 22.7).
 * 5. **The write-back context.** The queue carries only a record id, so the consumer resolves the
 *    Drift_Configuration version and the Intent_Contract version the record cites, and the
 *    Decision_Log target the site is configured with.
 * 6. **Which channel an action arrived through.** The manifest declares the four actions once and
 *    references them from both `rovo:agent` and `rovo:mcp`, so one function serves both. The
 *    channel decides the budget and the recorded surface, and it is read from the platform's
 *    module key — never from the payload (Req 11.1, 17.2).
 *
 * ## Built synchronously, probed lazily
 *
 * A Forge function is invoked against a module that was already loaded, so the graph is built once
 * per cold start and reused. Nothing here makes a platform call during construction: the counter
 * store defers its probe to the first ledger operation, the rate loader to the first price lookup,
 * and the queue to the first push. A panel load that reads a cached contract costs no call it did
 * not need.
 *
 * The one thing that cannot be built synchronously is the admin page, which has to *report* which
 * counter store is in force — so {@link Container.admin} is async and awaits the selection. It is
 * cheap to rebuild per invocation; the resolver is closures over the same collaborators.
 */

import { kvs } from '@forge/kvs';

import { defaultConfiguration } from './core/config';
import { createCoverageProviderRegistry, type CoverageProviderRegistry, type CoverageResolution } from './core/coverage/registry';
import { createCriteriaCoverageComponent, type CriteriaCoverageComponent } from './core/coverage/criteriaCoverage';
import {
  createLlmSpendGuard,
  type LlmSpendGuard,
  type RateTableSource,
  type ReconcileUsage,
  type ReserveRequest,
  type ReserveResult,
  type SpendContext,
} from './core/spend/spendGuard';
import type { BlastResolver } from './core/scoring/blast';
import type { Clock } from './core/deadline';
import type { SecretPattern } from './core/redact';
import type {
  DecisionRecord,
  DriftConfiguration,
  Environment,
  SpendSummary,
  Verdict,
} from './core/types';

import {
  createForgeNarrativeClient,
  type ForgeNarrativeClient,
} from './adapters/llm/forgeNarrativeClient';
import {
  createForgeLlmRateLoader,
  registerForgeLlmCoverageProvider,
  type ForgeLlmClient,
} from './adapters/llm/forgeLlmProvider';
import {
  readAppRuntimeIdentity,
  type AppContextReader,
  type AppRuntimeIdentity,
} from './adapters/runtime/appContext';
import {
  createForgeWriteBackQueue,
  type WriteBackQueue,
} from './adapters/events/writeBackQueue';
import { createConfluenceClient, type ConfluenceClient } from './adapters/confluence/confluenceClient';
import { createJiraClient, type JiraClient } from './adapters/jira/jiraClient';
import { createTwgClient, type TwgClient } from './adapters/twg/twgClient';
import { createApprovalRepository } from './adapters/storage/approvalRepository';
import { createConfigRepository } from './adapters/storage/configRepository';
import { createContractRepository } from './adapters/storage/contractRepository';
import { createCoverageCacheRepository } from './adapters/storage/coverageCacheRepository';
import { createPathToAllowStore, type PathToAllowStore } from './adapters/storage/pathToAllowStore';
import { createDecisionRecordRepository } from './adapters/storage/decisionRecordRepository';
import { createGateEvaluationLog } from './adapters/storage/gateLog';
import { createGateStateReader } from './adapters/storage/gateStateReader';
import {
  createForgeRepositoryKvsClient,
  type ForgeKvsRepositoryApi,
  type InstantSource,
  type RepositoryKvsClient,
} from './adapters/storage/kvsRepository';
import { systemReservationId, type ReservationIdSource } from './adapters/storage/reservationId';
import {
  createSpendCounterStore,
  type SpendCounterStore,
  type SpendCounterStoreBinding,
  type SpendCounterStoreOptions,
} from './adapters/storage/spendCounterStoreSelection';

import { createApprovalService, createApprovalSubjectResolver, unresolvedApprovalTeamReader, type ApprovalService, type ApprovalTeamReader } from './services/approvalService';
import { createAuditStore, type AuditStore } from './services/auditStore';
import { createBlastResolver } from './services/blastResolver';
import { createChangeSetIngestor, type ChangeSetIngestor } from './services/changeSetIngestor';
import { createExplanationGenerator, type ExplanationGenerator } from './services/explanationGenerator';
import {
  createIntentContractBuilder,
  type IntentContractBuilder,
} from './services/intentContractBuilder';
import { createTransitionGate, type TransitionGate } from './services/transitionGate';
import { createVerdictService, systemVerdictId, type VerdictService } from './services/verdictService';
import {
  createWriteBackService,
  type DecisionLogTarget,
  type WriteBackContext,
  type WriteBackService,
} from './services/writeBackService';

import { createActionSurface, type ActionSurface } from './surfaces/actions';
import {
  MCP_MODULE_KEY,
  createMcpTools,
  type McpToolSurface,
} from './surfaces/actions/mcpResponse';
import type { AgentChannel } from './surfaces/actions/invocation';
import { createAdminResolver, type AdminResolver } from './surfaces/admin/resolver';
import { createDashboardResolver, type DashboardResolver } from './surfaces/dashboard/resolver';
import type { PanelResolverDeps } from './surfaces/panel/resolver';

/* -------------------------------------------------------------------------- */
/* Diagnostics                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The one diagnostics sink, adapted to each collaborator's own logger shape below.
 *
 * Everything that reaches it is a category, an enum, or a count: the services and adapters pass
 * their detail through `sanitizeForLog` before it arrives, and this file adds nothing of its own
 * beyond constants (Req 22.4).
 */
export interface ContainerLogger {
  debug(event: string, detail?: unknown): void;
  warn(event: string, detail?: unknown): void;
}

export const defaultContainerLogger: ContainerLogger = {
  debug: (event, detail) => console.debug(event, detail),
  warn: (event, detail) => console.warn(event, detail),
};

/* -------------------------------------------------------------------------- */
/* The substitution log (Req 22.7)                                            */
/* -------------------------------------------------------------------------- */

/** The event name a substituted coverage provider is logged under. */
export const COVERAGE_SUBSTITUTION_EVENT = 'coverage.providerSubstituted';

/**
 * Wraps a registry so that every substituted resolution is logged with its `ENGINE_ERROR`
 * category (Req 11.2, 22.7; design "STUB in production").
 *
 * The registry itself reports the substitution and decides nothing about it — it is pure, so it
 * holds no logger. The composition root is where a resolution that could not be honoured becomes
 * an operational fact somebody can see: a stored configuration naming STUB in production, a
 * `FORGE_LLM` registration that failed to build, or a configuration value that is not a provider
 * kind at all. All three arrive here as `substituted: true`, and all three still produce a working
 * DETERMINISTIC provider, which is why this is a log line rather than a refusal.
 *
 * `resolveFor` is overridden as well as `resolve`: it is the chain's actual entry point, and a
 * spread that left it bound to the original would log nothing for the path that matters.
 */
export const withSubstitutionLogging = (
  registry: CoverageProviderRegistry,
  logger: ContainerLogger,
): CoverageProviderRegistry => {
  const resolve = (requested: unknown, cfg: DriftConfiguration): CoverageResolution => {
    const resolution = registry.resolve(requested, cfg);

    if (resolution.substituted) {
      logger.warn(COVERAGE_SUBSTITUTION_EVENT, {
        requested: resolution.requested ?? 'UNKNOWN',
        resolved: resolution.resolved,
        environment: registry.environment,
        // The registry's own category for an unhonourable resolution (Req 22.4).
        reasonCodes: resolution.reasonCodes.join(','),
      });
    }

    return resolution;
  };

  return Object.freeze({
    environment: registry.environment,
    testProvidersAllowed: registry.testProvidersAllowed,
    register: registry.register,
    has: registry.has,
    kinds: registry.kinds,
    resolve,
    resolveFor: (cfg: DriftConfiguration): CoverageResolution => resolve(cfg?.coverageProvider, cfg),
  });
};

/* -------------------------------------------------------------------------- */
/* The agent channel (Req 11.1, 17.2)                                         */
/* -------------------------------------------------------------------------- */

/** The `rovo:agent` module key in `manifest.yml`. */
export const ROVO_AGENT_MODULE_KEY = 'idg-agent';

/**
 * Which channel an action invocation arrived through.
 *
 * The four action functions are shared by `rovo:agent` and `rovo:mcp`, so the channel has to be
 * read from the platform rather than declared by the caller. The module key is the platform's
 * statement about *how the function was reached*, and it is checked in two places: the invocation
 * context the function was handed, and the app context of the runtime it is running in.
 *
 * Anything else reads as `ACTION`, which `channelOf` documents as the tightest available reading —
 * an agent origin with the action budget. No input to this function yields a human origin.
 *
 * TODO(verify on demo site — task 35.2): which of the two module keys the platform reports for an
 * action reached as an MCP tool is not yet confirmed against a real `rovo:mcp` invocation. Until
 * it is, an MCP call that reports neither key is served by the plain action envelope rather than
 * the MCP pre-flight envelope of Req 17.3 — the same answer, shaped for an agent rather than for
 * an MCP client. The MCP Inspector transcript in task 35.2 is what settles it.
 */
export const agentChannelOf = (raw: unknown, identity?: AppRuntimeIdentity): AgentChannel => {
  const source = (raw ?? {}) as {
    moduleKey?: unknown;
    module?: { key?: unknown } | null;
    channel?: unknown;
  };

  const named = [
    source.moduleKey,
    source.module?.key,
    source.channel,
    identity?.moduleKey,
  ].filter((value): value is string => typeof value === 'string' && value.trim() !== '');

  for (const value of named) {
    const trimmed = value.trim();

    if (trimmed === MCP_MODULE_KEY || trimmed === 'MCP') {
      return 'MCP';
    }
    if (trimmed === ROVO_AGENT_MODULE_KEY || trimmed === 'ROVO_AGENT') {
      return 'ROVO_AGENT';
    }
  }

  return 'ACTION';
};

/* -------------------------------------------------------------------------- */
/* Options                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Everything a caller may substitute.
 *
 * Production supplies none of it: the defaults are the real platform bindings. Every field exists
 * because a test, the evaluation harness, or the seed script needs to drive the same graph without
 * a Forge runtime — which is also what makes the production path the one that is exercised, rather
 * than a second wiring nobody runs.
 */
export interface ContainerOptions {
  /* -- identity ---------------------------------------------------------- */
  /** Overrides the environment read from the Forge runtime. */
  readonly environment?: Environment;
  /** Overrides the installation id read from the Forge runtime. */
  readonly installationId?: string;
  /** Defaults to `@forge/api`'s `getAppContext`. */
  readonly appContext?: AppContextReader;
  /**
   * The non-production build flag (Req 22.7).
   *
   * Defaults to false, and the registry forces it false in production whatever it says. Even when
   * true, this file registers no test provider: a harness that wants STUB registers it itself
   * against {@link Container.coverage}, which is what keeps the stub out of the bundle.
   */
  readonly allowTestProviders?: boolean;

  /* -- platform seams ---------------------------------------------------- */
  /** Defaults to the `@forge/kvs` binding. A test passes `createInMemoryKvs().client`. */
  readonly kvsClient?: RepositoryKvsClient;
  /** The raw `@forge/kvs` client, when only the SDK handle is being substituted. */
  readonly kvs?: ForgeKvsRepositoryApi;
  readonly jira?: JiraClient;
  /** `null` for a site without Confluence; the Decision_Log is then reported unavailable. */
  readonly confluence?: ConfluenceClient | null;
  readonly twg?: TwgClient;
  readonly llmClient?: ForgeLlmClient;
  /** Defaults to the `@forge/events` `writeback` queue. */
  readonly queue?: WriteBackQueue;
  /** Spend ledger selection; see `spendCounterStoreSelection.ts`. */
  readonly counterStore?: SpendCounterStoreOptions;
  /**
   * The narrative client for the optional LLM explanation (Req 14.2).
   *
   * Defaults to the `@forge/llm` binding. `null` switches narratives off entirely, which is the
   * template-only behaviour `ExplanationGenerator` documents.
   */
  readonly narrativeLlm?: ForgeNarrativeClient | null;
  /**
   * Owning-team and impacted-team membership (Req 12.2).
   *
   * Defaults to {@link unresolvedApprovalTeamReader}, the fail-safe binding — see
   * {@link Container.gaps}.
   */
  readonly teams?: ApprovalTeamReader;

  /* -- wiring values ----------------------------------------------------- */
  /**
   * The Confluence space the Decision_Log lives in (Req 13.3, 13.4).
   *
   * Absent means the site has no Decision_Log, which `WriteBackService` reads as a silent skip.
   * `DriftConfiguration` has no field for it, so there is no way for an administrator to nominate
   * one — see {@link Container.gaps}.
   */
  readonly decisionLogSpaceKey?: string | null;
  /**
   * Site-configured redaction patterns, added to the built-in classes (Req 22.5).
   *
   * Defaults to none, which leaves `DEFAULT_SECRET_PATTERNS` — the built-ins inside
   * `redactSecrets` — as the whole filter. `DriftConfiguration` has no field for site patterns, so
   * they are unreachable from the admin page; see {@link Container.gaps}.
   */
  readonly secretPatterns?: readonly SecretPattern[];
  /** Turns on the Jira development-information probe. Off by default: the scope is unverified. */
  readonly devInfoEnabled?: boolean;

  /* -- time and ids ------------------------------------------------------ */
  readonly clock?: Clock;
  readonly now?: InstantSource;
  readonly newVerdictId?: () => string;
  readonly newReservationId?: ReservationIdSource;
  readonly logger?: ContainerLogger;
}

/* -------------------------------------------------------------------------- */
/* The container                                                              */
/* -------------------------------------------------------------------------- */

/** A wiring gap this installation is running with, reported rather than hidden. */
export interface ContainerGap {
  /** Stable identifier, so a smoke test can assert on the set. */
  readonly id: string;
  /** What is not wired, and what the app does instead. */
  readonly consequence: string;
}

/** Everything `src/index.ts` exports, plus the handles a harness and the admin page need. */
export interface Container {
  readonly environment: Environment;
  readonly installationId: string;
  /** The identity as the runtime reported it, before any option override. */
  readonly identity: AppRuntimeIdentity;
  /** The Drift_Configuration in force. Rejects when storage cannot be read; callers degrade. */
  readonly config: () => Promise<DriftConfiguration>;
  /** The provider registry. A non-production harness may register `STUB` against it. */
  readonly coverage: CoverageProviderRegistry;
  readonly spendGuard: LlmSpendGuard;
  readonly counters: SpendCounterStoreBinding;
  readonly audit: AuditStore;
  readonly contracts: IntentContractBuilder;
  readonly verdicts: VerdictService;
  /** The write-once Path_To_Allow store `explain_verdict` reads (Req 25.17, 25.19). */
  readonly pathToAllow: PathToAllowStore;
  readonly approvals: ApprovalService;
  /** The Transition_Gate behind the `jira:workflowValidator` function (Req 24). */
  readonly gate: TransitionGate;
  readonly explanations: ExplanationGenerator;
  readonly ingestor: ChangeSetIngestor;
  readonly blast: BlastResolver;
  readonly criteria: CriteriaCoverageComponent;
  readonly writeBack: WriteBackService;
  readonly panel: PanelResolverDeps;
  readonly dashboard: DashboardResolver;
  /** Async: the page reports which counter store is in force, so the selection is awaited. */
  admin(): Promise<AdminResolver>;
  readonly actions: ActionSurface;
  /** The same four handlers, wrapped in the MCP envelope (Req 17.3). */
  mcp(): Promise<McpToolSurface>;
  /** Which channel an action invocation arrived through, for this runtime. */
  channelOf(raw: unknown): AgentChannel;
  /** Documented holes in this installation's wiring. */
  readonly gaps: readonly ContainerGap[];
}

/** The `.approval` suffix `AuditStore.recordApprovalOutcome` derives an approval record id with. */
const APPROVAL_RECORD_SUFFIX = '.approval';

/** `ApprovalService`'s request-id prefix, which the same derived record id carries. */
const APPROVAL_REQUEST_PREFIX = 'ar.';

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Builds the whole graph. Makes no platform call; see the module header. */
export const createContainer = (options: ContainerOptions = {}): Container => {
  const logger = options.logger ?? defaultContainerLogger;
  const identity = readAppRuntimeIdentity(options.appContext);
  const environment: Environment = options.environment ?? identity.environment;
  const installationId = text(options.installationId) || identity.installationId;
  const clock: Clock = options.clock ?? ((): number => Date.now());
  const now: InstantSource = options.now ?? ((): string => new Date(clock()).toISOString());
  const secretPatterns = options.secretPatterns ?? [];
  const newReservationId = options.newReservationId ?? systemReservationId;
  const decisionLogSpaceKey = text(options.decisionLogSpaceKey);

  if (!identity.resolved && options.installationId === undefined) {
    // One line, once per cold start: every unresolved installation shares a daily call bucket, so
    // this is a figure the operator needs rather than a detail.
    logger.warn('container.identityUnresolved', { environment, installationId });
  }

  /* ---------------------------------------------------------------------- */
  /* Storage                                                               */
  /* ---------------------------------------------------------------------- */

  const kvsClient: RepositoryKvsClient =
    options.kvsClient ?? createForgeRepositoryKvsClient(options.kvs ?? kvs);

  const contractStore = createContractRepository({ client: kvsClient, now });
  const recordStore = createDecisionRecordRepository({ client: kvsClient, now });
  const approvalStore = createApprovalRepository({ client: kvsClient, now });
  const configStore = createConfigRepository({ client: kvsClient, now });
  const coverageCache = createCoverageCacheRepository({ client: kvsClient, now });
  // Derived, advisory, write-once: kept apart from the Decision_Record (Req 25.18, 25.19).
  const pathToAllowStore: PathToAllowStore = createPathToAllowStore({ client: kvsClient, now });

  /* ---------------------------------------------------------------------- */
  /* Platform clients                                                      */
  /* ---------------------------------------------------------------------- */

  const jira: JiraClient =
    options.jira ??
    createJiraClient({
      now,
      logger: { warn: (event, payload) => logger.warn(event, payload) },
      devInfo: { enabled: options.devInfoEnabled === true },
    });

  const confluence: ConfluenceClient | null =
    options.confluence === undefined
      ? createConfluenceClient({
          nowIso: now,
          log: (event, fields) => logger.warn(event, fields),
          secretPatterns,
        })
      : options.confluence;

  const twg: TwgClient = options.twg ?? createTwgClient({ logger });

  /* ---------------------------------------------------------------------- */
  /* The Drift_Configuration in force (Req 9.5)                            */
  /* ---------------------------------------------------------------------- */

  /**
   * One read per call, deliberately uncached.
   *
   * A container outlives an invocation in a warm Forge container, so a cache here would serve a
   * threshold the administrator changed minutes ago. Every consumer already handles a rejection
   * by degrading — the panel reports `configFallback`, an action opens on
   * `defaultConfiguration()` and reports `degraded`, the verdict service floors at ASK — so the
   * failure is surfaced rather than swallowed.
   */
  const config = async (): Promise<DriftConfiguration> =>
    (await configStore.current(environment)).configuration;

  /* ---------------------------------------------------------------------- */
  /* Spend (Req 6.5)                                                       */
  /* ---------------------------------------------------------------------- */

  const counters = createSpendCounterStore({
    logger,
    ...(options.counterStore ?? {}),
    ...(options.counterStore?.kvsClient === undefined ? { kvsClient } : {}),
  });

  /**
   * Rate loaders are per configuration version and shared across calls.
   *
   * The loader *is* the price cache (`llmRateCacheTtlMs`), so a fresh one per reserve would fetch
   * pricing on every LLM call. Keyed by configuration version because the static fallback table
   * and the TTL both live in the configuration; the map is cleared rather than grown without
   * bound, since versions are monotonic and a long-lived container could otherwise accumulate one
   * entry per admin edit.
   */
  const rateLoaders = new Map<number, RateTableSource>();

  const rateLoaderFor = (cfg: DriftConfiguration): RateTableSource => {
    const version = Number.isFinite(cfg?.version) ? cfg.version : 0;
    const existing = rateLoaders.get(version);

    if (existing !== undefined) {
      return existing;
    }

    if (rateLoaders.size >= 8) {
      rateLoaders.clear();
    }

    const loader = createForgeLlmRateLoader(cfg, {
      ...(options.llmClient === undefined ? {} : { client: options.llmClient }),
      clock,
    });
    rateLoaders.set(version, loader);

    return loader;
  };

  const guardFor = (cfg: DriftConfiguration): LlmSpendGuard =>
    createLlmSpendGuard({
      store: counters.store,
      cfg,
      rates: rateLoaderFor(cfg),
      newReservationId,
    });

  /**
   * The spend guard, indirected through the configuration in force.
   *
   * `SpendGuardDeps.cfg` is a value — budget, caps, token limits, static rates — and the
   * configuration cannot be read synchronously, so the guard is built per call over the version in
   * force. The facade preserves the contract the rest of the app depends on: `reserve` **refuses
   * rather than throws** when it cannot establish that there is budget, which includes not being
   * able to read the configuration at all. The `FORGE_LLM` provider does not catch around
   * `reserve`, and a rejection there would unwind a half-built verdict; a denial degrades
   * Criteria_Coverage to DETERMINISTIC instead, which costs nothing (Req 6.5, 11.2).
   */
  const spendGuard: LlmSpendGuard = {
    reserve: async (request: ReserveRequest, ctx: SpendContext): Promise<ReserveResult> => {
      try {
        return await guardFor(await config()).reserve(request, ctx);
      } catch {
        logger.warn('spend.configurationUnreadable', { environment, phase: 'reserve' });

        return { granted: false, reason: 'LLM_BUDGET_EXHAUSTED' };
      }
    },

    reconcile: async (reservation, usage: ReconcileUsage): Promise<void> => {
      try {
        await guardFor(await config()).reconcile(reservation, usage);
      } catch {
        // Bookkeeping is best-effort once the call has happened; the reservation TTL reclaims it.
        logger.warn('spend.configurationUnreadable', { environment, phase: 'reconcile' });
      }
    },

    // Rejects on an unreadable configuration. Both readers — the admin page and the dashboard —
    // catch and report spend as unavailable, which is the honest answer rather than $0.
    usage: async (ctx): Promise<SpendSummary> => guardFor(await config()).usage(ctx),
  };

  /* ---------------------------------------------------------------------- */
  /* Coverage providers (Req 6.1, 22.7)                                    */
  /* ---------------------------------------------------------------------- */

  const coverage = withSubstitutionLogging(
    createCoverageProviderRegistry({
      environment,
      allowTestProviders: options.allowTestProviders === true,
    }),
    logger,
  );

  // DETERMINISTIC is registered by the registry and cannot be replaced. FORGE_LLM is registered
  // here, through the injection pattern that keeps `@forge/llm` out of `src/core` (Req 8.7).
  // STUB is registered by nobody: this file does not import it, so a production bundle has no
  // factory for it to resolve to (Req 22.7).
  const forgeLlmRegistered = registerForgeLlmCoverageProvider(coverage, {
    spendGuard,
    ...(options.llmClient === undefined ? {} : { client: options.llmClient }),
    secretPatterns,
  });

  if (!forgeLlmRegistered) {
    logger.warn('coverage.forgeLlmUnregistered', { environment });
  }

  const criteria = createCriteriaCoverageComponent({
    registry: coverage,
    cache: coverageCache,
    secretPatterns,
  });

  /* ---------------------------------------------------------------------- */
  /* Services                                                              */
  /* ---------------------------------------------------------------------- */

  const audit = createAuditStore({
    records: recordStore,
    // Runs as the requesting user, which is what Req 18.4's read-side filter rests on.
    permissions: jira,
    configFor: (versions) => configStore.resolver(versions, environment),
    now,
    clock,
    logger,
  });

  const queue: WriteBackQueue = options.queue ?? createForgeWriteBackQueue();

  /** The Decision_Log target for a record, or null when the site has none (Req 13.3). */
  const decisionLogFor = (): DecisionLogTarget | null =>
    decisionLogSpaceKey === '' ? null : { spaceKey: decisionLogSpaceKey };

  /**
   * One stored configuration version, or null when it is gone or no longer validates.
   *
   * ## The install-time default is stored on first need (Req 9.6, 13.5)
   *
   * `config()` falls back to `defaultConfiguration()` — version 1 — while nothing is stored, so a
   * Verdict decided on a fresh installation cites a version that exists only in memory. Storing it
   * used to be a side effect of the first read of the admin page, which left every Verdict
   * comment `WRITE_BACK_PENDING` until somebody happened to open it. When the version asked for is
   * exactly the install-time version and storage holds no valid configuration at all, it is
   * installed here, through the repository's conditional and idempotent `install`: two consumers
   * racing cannot mint two version 1s, and a lineage that already exists is never touched.
   *
   * What this deliberately does *not* do:
   * - it never stores anything other than `defaultConfiguration()` validated for this
   *   environment, so a `STUB` coverage provider cannot be introduced in production through here
   *   (Req 22.7);
   * - it never fills a gap in an existing lineage — if version 1 is missing but later versions
   *   are stored, `install` is a no-op and the context stays absent;
   * - a failed install is not an error to the caller: the lookup answers null and the record
   *   stays `WRITE_BACK_PENDING` for the next attempt, exactly as before.
   */
  const configVersion = async (version: number): Promise<DriftConfiguration | null> => {
    if (!Number.isInteger(version) || version <= 0) {
      return null;
    }

    let stored = await configStore.get(version, environment);

    if (stored === null && version === defaultConfiguration().version) {
      try {
        await configStore.install(environment);
        stored = await configStore.get(version, environment);
      } catch (error) {
        logger.warn('writeback.defaultConfigurationNotStored', {
          environment,
          error: error instanceof Error ? error.name : 'UnknownError',
        });

        return null;
      }
    }

    return stored === null || !stored.valid ? null : stored.configuration;
  };

  /**
   * The Verdict an `APPROVAL_OUTCOME` record decided, when it can be recovered.
   *
   * `ApprovalOutcomeRecord` carries no verdict id, so the only route back is the record id, which
   * `AuditStore.recordApprovalOutcome` derives as `{approvalRequestId | verdictId}.approval` and
   * `ApprovalService` prefixes with `ar.`. The derivation is a guess — but it is a guess the
   * lookup *validates*: `byVerdictId` only answers for a Verdict that really carries the id, so a
   * wrong derivation yields nothing and the context is simply absent. It can therefore never
   * attribute one Verdict's figures to another record.
   */
  const verdictBehindApproval = async (record: DecisionRecord): Promise<Verdict | null> => {
    const id = text(record.id);

    if (record.kind !== 'APPROVAL_OUTCOME' || !id.endsWith(APPROVAL_RECORD_SUFFIX)) {
      return null;
    }

    const anchor = id.slice(0, -APPROVAL_RECORD_SUFFIX.length);
    const candidates = anchor.startsWith(APPROVAL_REQUEST_PREFIX)
      ? [anchor.slice(APPROVAL_REQUEST_PREFIX.length), anchor]
      : [anchor];

    for (const candidate of candidates) {
      if (candidate === '') {
        continue;
      }

      const found = await recordStore.byVerdictId(candidate, { limit: 4 });
      const match = found.find((entry) => text(entry.verdict?.id) === candidate)?.verdict;

      if (match !== undefined) {
        return match;
      }
    }

    return null;
  };

  /**
   * What the consumer needs that the queue event does not carry (Req 13.5).
   *
   * The event is a record id, so the Drift_Configuration version the Verdict was decided under and
   * the Intent_Contract version it cites are read back here. Both are *required* for their
   * artefact to be written honestly — the comment quotes thresholds, the log entry quotes
   * criteria — and both absent defers rather than guesses.
   */
  const contextFor = async (record: DecisionRecord): Promise<WriteBackContext | null> => {
    try {
      const verdict = record.verdict ?? (await verdictBehindApproval(record));

      if (verdict === null || verdict === undefined) {
        return null;
      }

      const workItemKey = text(record.workItemKey);
      const [cfg, contract] = await Promise.all([
        configVersion(verdict.configVersion),
        workItemKey === ''
          ? Promise.resolve(null)
          : contractStore.get(workItemKey, verdict.contractVersion),
      ]);

      return {
        ...(record.verdict === undefined ? { verdict } : {}),
        ...(cfg === null ? {} : { cfg }),
        ...(contract?.contract === undefined ? {} : { contract: contract.contract }),
      };
    } catch (error) {
      logger.warn('writeback.contextUnavailable', {
        recordId: text(record.id),
        error: error instanceof Error ? error.name : 'UnknownError',
      });

      return null;
    }
  };

  const writeBack = createWriteBackService({
    audit,
    jira,
    confluence,
    queue,
    contextFor,
    decisionLogFor,
    secretPatterns,
    now,
    clock,
    logger,
  });

  const contracts = createIntentContractBuilder({
    assembly: {
      jira,
      ...(confluence === null ? {} : { confluence }),
      twg,
      priorDecisions: recordStore,
      secretPatterns,
      now,
    },
    contracts: contractStore,
    permissions: jira,
    audit,
    ...(confluence === null ? {} : { confluenceSummaries: confluence }),
    now,
    logger,
  });

  const blast = createBlastResolver({ twg, logger });

  const narrativeLlm: ForgeNarrativeClient | null =
    options.narrativeLlm === undefined
      ? createForgeNarrativeClient({
          ...(options.llmClient === undefined ? {} : { client: options.llmClient }),
        })
      : options.narrativeLlm;

  const explanations = createExplanationGenerator({
    llm: narrativeLlm,
    spendGuard,
    secretPatterns,
  });

  const ingestor = createChangeSetIngestor({
    jira,
    // The per-call configuration wins; this is the floor, so redaction applies even to a caller
    // that passed none.
    config: { secretPatterns },
    logger,
  });

  const verdicts = createVerdictService({
    contracts,
    criteria,
    blast,
    policies: configStore,
    config,
    audit,
    explanations,
    writeBack,
    pathToAllowStore,
    ingestor,
    installationId,
    environment,
    secretPatterns,
    clock,
    newVerdictId: options.newVerdictId ?? systemVerdictId,
    logger: { debug: logger.debug, warn: logger.warn },
  });

  const approvals = createApprovalService({
    approvals: approvalStore,
    subjects: createApprovalSubjectResolver({ records: recordStore, logger }),
    teams: options.teams ?? unresolvedApprovalTeamReader,
    jira,
    audit,
    config,
    writeBack,
    now,
    clock,
    logger,
  });

  /* ---------------------------------------------------------------------- */
  /* Transition_Gate (Req 24)                                              */
  /* ---------------------------------------------------------------------- */

  /**
   * The gate reads the stored repositories directly, as the app, through read-only slices, and
   * holds no verdict service, scorer, LLM, or TWG client (Req 24.9, 24.10). `config` rejects when
   * storage is unreadable, which the service turns into `GATE_UNAVAILABLE` (Req 24.8). The only
   * clock it sees is `now`, supplied here (Req 24.12).
   */
  const gate = createTransitionGate({
    reader: createGateStateReader({
      records: recordStore,
      approvals: approvalStore,
      contracts: contractStore,
      config,
      now,
    }),
    log: createGateEvaluationLog({ client: kvsClient, now }),
    nowIso: now,
    logger: { warn: (event, detail) => logger.warn(event, detail) },
  });

  /* ---------------------------------------------------------------------- */
  /* Surfaces                                                              */
  /* ---------------------------------------------------------------------- */

  const panel: PanelResolverDeps = {
    contracts,
    verdicts,
    explanations,
    approvals,
    approvalRequests: approvalStore,
    audit,
    config,
    // The stored Path_To_Allow the panel shows for ASK and BLOCK rows (Req 25.16).
    pathToAllow: pathToAllowStore,
    // Dev-info is off unless the scope is enabled, in which case the client reports the gap
    // through Context_Completeness and the panel falls back to pasted paths (Req 4.1).
    pullRequests: jira,
    secretPatterns,
    clock,
    now,
    logger: {
      warn: (event, detail) => logger.warn(event, detail),
    },
  };

  const dashboard = createDashboardResolver({
    audit,
    // Gate failures (Req 24.14): a separate read-side handle on the same append-only log, and the
    // as-user browse check that narrows the count to work items the viewer can read.
    gateLog: createGateEvaluationLog({ client: kvsClient, now }),
    permissions: jira,
    // Real Approval_Request creation instants for the rapid-approval insight (Req 26.1).
    approvalRequests: approvalStore,
    clock,
    spend: spendGuard,
    environment,
    now,
    logger,
  });

  const actions = createActionSurface({
    config,
    contracts,
    verdicts,
    approvals,
    audit,
    explanations,
    // `explain_verdict` reads the stored Path_To_Allow and never recomputes it (Req 25.17).
    pathToAllow: pathToAllowStore,
    now,
    clock,
    secretPatterns,
    logger,
  });

  /** The configuration the MCP envelope reports its budget from; defaults when unreadable. */
  const envelopeConfig = async (): Promise<DriftConfiguration | null> => {
    try {
      return await config();
    } catch {
      return null;
    }
  };

  const gaps: readonly ContainerGap[] = Object.freeze([
    ...(options.teams === undefined
      ? [
          {
            id: 'APPROVAL_TEAM_MEMBERSHIP',
            consequence:
              'No Teamwork Graph query returns team member account ids, so the owning-team approver pool is always empty and every override routes to the project administrators (Req 12.9). The pool can only narrow, never widen.',
          },
        ]
      : []),
    ...(decisionLogSpaceKey === ''
      ? [
          {
            id: 'DECISION_LOG_SPACE',
            consequence:
              'No Confluence space is nominated for the Decision_Log, and DriftConfiguration has no field for one, so Req 13.3/13.4 write-back is skipped. The Jira issue property and comment write-backs are unaffected.',
          },
        ]
      : []),
    ...(options.secretPatterns === undefined
      ? [
          {
            id: 'SITE_SECRET_PATTERNS',
            consequence:
              'Only the built-in secret classes are redacted. DriftConfiguration has no field for site-configured patterns, so Req 22.5 additions are unreachable from the admin page.',
          },
        ]
      : []),
    {
      id: 'PANEL_DEEP_LINK',
      consequence:
        'No site base URL is available to a backend function, so write-back comments name the work item without the Issue_Panel deep link of Req 13.2.',
    },
    {
      id: 'WORK_ITEM_ARI',
      consequence:
        'Jira REST exposes no Teamwork Graph ARI for a work item, so the DEPENDENCIES retrieval category is reported omitted rather than read (Req 1.1).',
    },
  ]);

  return {
    environment,
    installationId,
    identity,
    config,
    coverage,
    spendGuard,
    counters,
    audit,
    contracts,
    verdicts,
    pathToAllow: pathToAllowStore,
    approvals,
    gate,
    explanations,
    ingestor,
    blast,
    criteria,
    writeBack,
    panel,
    dashboard,

    admin: async (): Promise<AdminResolver> => {
      const counterStore: SpendCounterStore = await counters.kind();

      return createAdminResolver({
        store: configStore,
        jira,
        audit,
        spend: spendGuard,
        environment,
        spendCounterStore: counterStore,
        // SQL applies a reservation in one conditional statement, so it has no shards and no
        // overshoot; the page reads `shards × maxReservationUsd` as the bound for the fallback.
        spendShards: counterStore === 'SQL' ? 1 : counters.shards,
        clock,
        now,
        logger,
      });
    },

    actions,

    mcp: async (): Promise<McpToolSurface> => {
      const cfg = await envelopeConfig();

      return createMcpTools(actions, {
        ...(cfg === null ? {} : { cfg }),
        secretPatterns,
      });
    },

    channelOf: (raw: unknown): AgentChannel => agentChannelOf(raw, identity),

    gaps,
  };
};
