/**
 * Forge function entry point (spec task 29.1).
 *
 * Every `function` declared in `manifest.yml` resolves to a named export of this module, and this
 * module is deliberately the thinnest thing in the repository: it adapts a Forge invocation
 * envelope to a call on something `src/container.ts` already built, and does nothing else. No
 * scoring, no permission rule, no threshold, no storage key, no error shaping.
 *
 * | manifest function key  | handler               | shape                                   |
 * |------------------------|-----------------------|-----------------------------------------|
 * | panel-resolver         | index.panel           | UI Kit resolver (jira:issuePanel)       |
 * | dashboard-resolver     | index.dashboard       | UI Kit resolver (jira:globalPage)       |
 * | admin-resolver         | index.admin           | UI Kit resolver (jira:adminPage)        |
 * | act-get-contract       | index.getContract     | Rovo/MCP action (GET)                   |
 * | act-score              | index.score           | Rovo/MCP action (GET)                   |
 * | act-request-approval   | index.requestApproval | Rovo/MCP action (CREATE)                |
 * | act-explain            | index.explain         | Rovo/MCP action (GET)                   |
 * | writeback-worker       | index.writeback       | async queue consumer (`writeback`)      |
 * | gate-validator         | index.gate            | jira:workflowValidator function (Req 24)|
 *
 * (`gate-validator` is declared in the manifest by task 37.7; the export exists from 37.6.)
 *
 * Renaming any of the eight breaks `forge deploy`, which resolves each manifest `handler` string
 * against this module's exports.
 *
 * ## Why every export is a factory applied to a lazy container
 *
 * The graph is built on first use rather than at module load, for two reasons. A construction
 * failure inside an invocation is a refusal the surface can report; the same failure at module
 * load takes down every function in the app. And a cold start that only ever serves one surface
 * pays for one surface. The container is memoized after the first build, so a warm container
 * reuses it — which is what makes the cost of lazily building it zero.
 *
 * The factories are exported alongside the handlers so the wiring can be exercised against a
 * container built over fakes, rather than only through a Forge runtime.
 *
 * ## The two things the adapters here actually decide
 *
 * - **Who the caller is.** A UI Kit resolver's `context.accountId` becomes an `Actor` with
 *   `origin: 'HUMAN_UI'`, and it is the only place in the app that mints one: an action's caller
 *   goes through `callerFor`, which cannot produce a human origin (Req 2.5, 12.4, 17.2). An
 *   invocation with no account id is refused rather than defaulted.
 * - **Which channel an action arrived through.** The four actions are shared by `rovo:agent` and
 *   `rovo:mcp`, so an MCP call is shaped into the Req 17.3 pre-flight envelope and an agent call
 *   into the plain action envelope. The channel comes from the platform's module key, never from
 *   the payload — see `agentChannelOf`.
 *
 * Layering rule (Req 8.7):
 *   src/core      pure, deterministic, no `@forge/*` imports, no clock or randomness
 *   src/adapters  platform boundaries (Jira, Confluence, Teamwork Graph, Forge LLM, storage)
 *   src/services  orchestration across core + adapters, and no `@forge/*` value import
 *   src/surfaces  resolvers and action handlers, wired here
 */

import Resolver from '@forge/resolver';

import type { SubmittedConfiguration } from './core/config';
import type { Actor } from './core/types';

import { createContainer, type Container, type ContainerOptions } from './container';
import type { WriteBackEvent } from './adapters/events/writeBackQueue';
import { actionContextFrom, type ActionResult } from './surfaces/actions';
import type { McpResponse } from './surfaces/actions/mcpResponse';
import {
  createGateValidator,
  failClosed as gateFailClosed,
  type GateValidatorHandler,
} from './surfaces/gate/validator';
import { createPanelResolver } from './surfaces/panel/resolver';
import type { AdminRefused, AdminResult } from './surfaces/admin/resolver';

/** What `Resolver.getDefinitions()` hands back: the function a manifest `handler` string names. */
type Definitions = ReturnType<Resolver['getDefinitions']>;

/* -------------------------------------------------------------------------- */
/* The container                                                              */
/* -------------------------------------------------------------------------- */

let instance: Container | null = null;

/**
 * The app's graph, built once per cold start.
 *
 * Exported so a test, the evaluation harness, and the seed script can observe the same wiring the
 * handlers use; `options` is read only on the build that actually happens.
 */
export const container = (options?: ContainerOptions): Container => {
  instance ??= createContainer(options);

  return instance;
};

/* -------------------------------------------------------------------------- */
/* Small shared adapters                                                      */
/* -------------------------------------------------------------------------- */

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** A UI Kit invocation context, as far as this module reads it. */
interface ResolverContext {
  readonly accountId?: unknown;
  readonly extension?: { readonly issue?: { readonly key?: unknown; readonly id?: unknown } };
}

/**
 * The human behind a UI Kit invocation, or null when the platform named no account.
 *
 * `HUMAN_UI` is minted here and nowhere else in the backend. It is what the contract builder's
 * amend gate and the approval gate both require (Req 2.5, 12.4), so an invocation without an
 * account id must be refused rather than given a placeholder.
 */
const viewerOf = (context: unknown): Actor | null => {
  const accountId = text((context as ResolverContext | undefined)?.accountId);

  return accountId === '' ? null : { accountId, origin: 'HUMAN_UI' };
};

/** The admin page's own refusal shape, for the one refusal this module can produce itself. */
const unidentifiedActor = (): AdminRefused => ({
  ok: false,
  reason: 'UNIDENTIFIED_ACTOR',
  message: 'The invocation carried no account id, so no administrator could be recorded as the editor.',
  errors: [],
});

const asRecord = (value: unknown): Record<string, unknown> =>
  value != null && typeof value === 'object' ? (value as Record<string, unknown>) : {};

/* -------------------------------------------------------------------------- */
/* panel-resolver (Req 15.1-15.4, 15.6)                                       */
/* -------------------------------------------------------------------------- */

/**
 * The `jira:issuePanel` resolver.
 *
 * `createPanelResolver` registers all eight `PANEL_DEFINITION_KEYS` and builds the invocation
 * envelope itself, so there is nothing to adapt here: the whole binding is one call.
 */
export const createPanelHandler = (app: Container): Definitions =>
  createPanelResolver(app.panel);

/* -------------------------------------------------------------------------- */
/* dashboard-resolver (Req 19.1-19.6)                                         */
/* -------------------------------------------------------------------------- */

/**
 * The `jira:globalPage` metrics resolver.
 *
 * One definition. The resolver takes `{ payload, context }` structurally — it holds no platform
 * import of its own — so the envelope is forwarded rather than rebuilt.
 */
export const createDashboardHandler = (app: Container): Definitions => {
  const resolver = new Resolver();

  resolver.define('getMetrics', (request) =>
    app.dashboard.getMetrics({
      payload: asRecord(request.payload),
      context: { accountId: text((request.context as ResolverContext | undefined)?.accountId) },
    }),
  );

  return resolver.getDefinitions();
};

/* -------------------------------------------------------------------------- */
/* admin-resolver (Req 9.1-9.4, 9.6)                                          */
/* -------------------------------------------------------------------------- */

/**
 * The `jira:adminPage` configuration resolver.
 *
 * Every mutating definition needs two things the page cannot be trusted to supply together: the
 * caller's identity, which comes from the invocation context, and `authorityWorkItemKey`, a work
 * item in the project whose administration authority is probed as that caller. The second one does
 * come from the payload — it names *what* to check, not *who* — and a request without an identity
 * is refused here, before the resolver is built.
 *
 * The resolver is built per invocation because it reports which spend counter store is in force,
 * and that selection is only known once the SQL probe has answered. Building it is closures over
 * collaborators that already exist.
 */
export const createAdminHandler = (app: Container): Definitions => {
  const resolver = new Resolver();

  /** A definition that needs no authority: the page's own read. */
  const read = <T>(run: (admin: Awaited<ReturnType<Container['admin']>>) => Promise<AdminResult<T>>) =>
    async (): Promise<AdminResult<T>> => run(await app.admin());

  /** A definition that writes: identity from the context, target from the payload. */
  const write =
    <T>(
      run: (
        admin: Awaited<ReturnType<Container['admin']>>,
        request: { actor: Actor; authorityWorkItemKey: string; payload: Record<string, unknown> },
      ) => Promise<AdminResult<T>>,
    ) =>
    async (invocation: { payload?: unknown; context?: unknown }): Promise<AdminResult<T>> => {
      const actor = viewerOf(invocation.context);

      if (actor === null) {
        return unidentifiedActor();
      }

      const payload = asRecord(invocation.payload);

      return run(await app.admin(), {
        actor,
        authorityWorkItemKey: text(payload.authorityWorkItemKey),
        payload,
      });
    };

  resolver.define('getConfiguration', read((admin) => admin.getConfiguration()));

  resolver.define(
    'updateConfiguration',
    write((admin, { actor, authorityWorkItemKey, payload }) =>
      admin.updateConfiguration({
        actor,
        authorityWorkItemKey,
        // Asserted, not trusted. `validateConfiguration` accepts any object and answers with a
        // named error per offending or missing field, and the repository writes nothing on a
        // rejection, so an incomplete submission comes back as VALIDATION_FAILED with the
        // configuration still in force attached (Req 9.3).
        configuration: asRecord(payload.configuration) as SubmittedConfiguration,
      }),
    ),
  );

  resolver.define(
    'setRegisteredAgents',
    write((admin, { actor, authorityWorkItemKey, payload }) =>
      admin.setRegisteredAgents({
        actor,
        authorityWorkItemKey,
        accountIds: Array.isArray(payload.accountIds) ? (payload.accountIds as string[]) : [],
      }),
    ),
  );

  resolver.define(
    'putPolicyRule',
    write((admin, { actor, authorityWorkItemKey, payload }) =>
      admin.putPolicyRule({
        actor,
        authorityWorkItemKey,
        // The rule is validated by `putPolicyRule` against the core's parser; an unusable one
        // comes back as VALIDATION_FAILED with its offending fields named (Req 9.3).
        rule: payload.rule as Parameters<
          Awaited<ReturnType<Container['admin']>>['putPolicyRule']
        >[0]['rule'],
      }),
    ),
  );

  resolver.define(
    'deletePolicyRule',
    write((admin, { actor, authorityWorkItemKey, payload }) =>
      admin.deletePolicyRule({ actor, authorityWorkItemKey, id: text(payload.id) }),
    ),
  );

  resolver.define(
    'setProtectedAreas',
    write((admin, { actor, authorityWorkItemKey, payload }) =>
      admin.setProtectedAreas({
        actor,
        authorityWorkItemKey,
        globs: Array.isArray(payload.globs) ? (payload.globs as string[]) : [],
      }),
    ),
  );

  resolver.define('getSpendUsage', async (request) => {
    const payload = asRecord(request.payload);

    return (await app.admin()).getSpendUsage({
      ...(text(payload.month) === '' ? {} : { month: text(payload.month) }),
      ...(text(payload.day) === '' ? {} : { day: text(payload.day) }),
    });
  });

  resolver.define('exportUsageJson', async (request) => {
    const payload = asRecord(request.payload);

    return (await app.admin()).exportUsageJson({
      ...(text(payload.month) === '' ? {} : { month: text(payload.month) }),
      ...(text(payload.day) === '' ? {} : { day: text(payload.day) }),
    });
  });

  return resolver.getDefinitions();
};

/* -------------------------------------------------------------------------- */
/* The four actions (Req 16.2-16.6, 17.1-17.3)                                */
/* -------------------------------------------------------------------------- */

/** One action handler, as Forge invokes it: the declared inputs, then the platform's context. */
export type ActionHandler<T> = (
  payload: unknown,
  forgeContext?: unknown,
) => Promise<ActionResult<T> | McpResponse<unknown>>;

export interface ActionHandlers {
  readonly getContract: ActionHandler<unknown>;
  readonly score: ActionHandler<unknown>;
  readonly requestApproval: ActionHandler<unknown>;
  readonly explain: ActionHandler<unknown>;
}

/**
 * The four handlers, each routed by the channel it was reached through.
 *
 * An MCP call is shaped by `createMcpTools`, which pins the channel to `MCP` and wraps the answer
 * in the pre-flight envelope of Req 17.3 — the Verdict with its out-of-scope paths, unaddressed
 * criteria, corrective suggestions, and partial-context warning. A `rovo:agent` call gets the
 * plain action envelope. Both run the *same* handler underneath: there is one implementation per
 * manifest action key and no second code path for MCP (Req 16.2, 17.1).
 */
export const createActionHandlers = (app: Container): ActionHandlers => {
  const route = <T>(
    plain: (payload: unknown, ctx: ReturnType<typeof actionContextFrom>) => Promise<ActionResult<T>>,
    mcp: (tools: Awaited<ReturnType<Container['mcp']>>) => (
      payload: unknown,
      forgeContext: unknown,
    ) => Promise<McpResponse<unknown>>,
  ): ActionHandler<T> =>
    async (payload, forgeContext) => {
      const channel = app.channelOf(forgeContext);

      if (channel === 'MCP') {
        return mcp(await app.mcp())(payload, forgeContext);
      }

      return plain(payload, actionContextFrom(forgeContext, channel));
    };

  return {
    getContract: route(
      (payload, ctx) => app.actions.getContract(payload, ctx),
      (tools) => tools.getIntentContract,
    ),
    score: route(
      (payload, ctx) => app.actions.score(payload, ctx),
      (tools) => tools.scoreChangeDrift,
    ),
    requestApproval: route(
      (payload, ctx) => app.actions.requestApproval(payload, ctx),
      (tools) => tools.requestApproval,
    ),
    explain: route(
      (payload, ctx) => app.actions.explain(payload, ctx),
      (tools) => tools.explainVerdict,
    ),
  };
};

/* -------------------------------------------------------------------------- */
/* writeback-worker (Req 13.5, 22.6)                                          */
/* -------------------------------------------------------------------------- */

/**
 * The `writeback` queue consumer, declared in the manifest with `method: event-listener`.
 *
 * The event carries a record id, an attempt number, and nothing else: the record in app storage is
 * the copy Req 13.5 treats as authoritative, and `consume` resolves it from there. It never
 * throws — a delivery that could not be completed leaves the record `WRITE_BACK_PENDING` for the
 * next attempt or the sweep (Req 22.6).
 */
export const createWriteBackHandler = (app: Container): Definitions => {
  const resolver = new Resolver();

  resolver.define('event-listener', async (request) => {
    const event = asRecord(request.payload);

    return app.writeBack.consume({
      recordId: text(event.recordId),
      ...(text(event.workItemKey) === '' ? {} : { workItemKey: text(event.workItemKey) }),
      attempt: Number(event.attempt) || 1,
    } satisfies WriteBackEvent);
  });

  return resolver.getDefinitions();
};

/* -------------------------------------------------------------------------- */
/* gate-validator (Req 24.1, 24.2, 24.8)                                      */
/* -------------------------------------------------------------------------- */

/**
 * The `jira:workflowValidator` function.
 *
 * Not a resolver: Jira invokes it with the validator argument directly and reads
 * `{ result, errorMessage }` from the return value, so the handler is the validator itself rather
 * than a `Resolver` definition. It never rejects (Req 24.8).
 */
export const createGateHandler = (app: Container): GateValidatorHandler =>
  createGateValidator(app.gate);

/* -------------------------------------------------------------------------- */
/* The manifest's exports                                                     */
/* -------------------------------------------------------------------------- */

/** Builds `handler` on first invocation and reuses it thereafter. */
const lazyDefinitions = (build: (app: Container) => Definitions): Definitions => {
  let bound: Definitions | null = null;

  return (payload, backendRuntimePayload) => {
    bound ??= build(container());

    return bound(payload, backendRuntimePayload);
  };
};

const lazyAction = (pick: (handlers: ActionHandlers) => ActionHandler<unknown>): ActionHandler<unknown> => {
  let bound: ActionHandlers | null = null;

  return (payload, forgeContext) => {
    bound ??= createActionHandlers(container());

    return pick(bound)(payload, forgeContext);
  };
};

/** `panel-resolver` (manifest: `index.panel`). */
export const panel: Definitions = lazyDefinitions(createPanelHandler);

/** `dashboard-resolver` (manifest: `index.dashboard`). */
export const dashboard: Definitions = lazyDefinitions(createDashboardHandler);

/** `admin-resolver` (manifest: `index.admin`). */
export const admin: Definitions = lazyDefinitions(createAdminHandler);

/** `act-get-contract` — the `get_intent_contract` action and MCP tool (Req 16.3). */
export const getContract: ActionHandler<unknown> = lazyAction((handlers) => handlers.getContract);

/** `act-score` — the `score_change_drift` action and MCP tool (Req 16.4, 17.2, 17.3). */
export const score: ActionHandler<unknown> = lazyAction((handlers) => handlers.score);

/** `act-request-approval` — `request_approval`. Requests, never approves (Req 16.5, 16.8). */
export const requestApproval: ActionHandler<unknown> = lazyAction(
  (handlers) => handlers.requestApproval,
);

/** `act-explain` — the `explain_verdict` action and MCP tool (Req 16.6). */
export const explain: ActionHandler<unknown> = lazyAction((handlers) => handlers.explain);

/** `writeback-worker` — the async consumer on the `writeback` queue (Req 13.5, 22.6). */
export const writeback: Definitions = lazyDefinitions(createWriteBackHandler);

/**
 * `gate-validator` — the Transition_Gate (Req 24). Built on first invocation like the others, but
 * a container that cannot be built answers FAIL rather than rejecting (Req 24.8).
 */
export const gate: GateValidatorHandler = (() => {
  let bound: GateValidatorHandler | null = null;

  return async (argument) => {
    try {
      bound ??= createGateHandler(container());
    } catch {
      return gateFailClosed();
    }

    return bound(argument);
  };
})();
