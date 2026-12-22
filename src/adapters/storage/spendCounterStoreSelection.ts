/**
 * Which {@link CounterStore} backs the LLM spend ledger: Forge SQL, or the sharded KVS fallback
 * (Req 6.5, design "Concurrency across invocations").
 *
 * Both stores exist and both are tested against the core's reference model. Nothing chose between
 * them until now, which is the gap this module closes. The design is explicit about the ordering
 * and about why it matters:
 *
 * > Primary: Forge SQL, one row per bucket, updated with a single conditional statement inside a
 * > transaction; zero affected rows = denied. Fallback if SQL is unavailable: KVS with N sharded
 * > counters per bucket and optimistic compare-and-set retries. **The SQL path never overshoots.**
 * > The sharded path can overshoot by at most one in-flight reservation's worst-case cost per
 * > shard (≤ `N × maxReservationUsd`), which is accepted and shown on the admin page.
 *
 * So the two stores are not interchangeable: one of them can spend past the configured budget and
 * the other cannot. That asymmetry decides every choice below.
 *
 * ## How availability is established
 *
 * By applying the schema. {@link probeSqlAvailability} runs the spend migrations, which is the
 * work SQL needs anyway before its first statement, and reads the result as the answer:
 *
 * | probe | reading | store |
 * |---|---|---|
 * | resolved | SQL is provisioned and the schema is in place | `SQL` |
 * | rejected, naming a provisioning condition | SQL is not available to this installation | `KVS_SHARDED` |
 * | rejected for anything else, or timed out | **inconclusive** | `SQL` |
 *
 * The inconclusive row is the load-bearing one. A transient failure — a rate limit, a cold
 * database, a network blip, an error shape this module has never seen — is not evidence that SQL
 * is unavailable, and leaving the primary on a guess means adopting a ledger that *can* overshoot
 * the budget on the strength of one failed call. Staying on SQL cannot overspend: if SQL really is
 * down, every `reserve` rejects, the guard reads a rejection as `LLM_BUDGET_EXHAUSTED`, and
 * Criteria_Coverage degrades to the DETERMINISTIC provider, which costs nothing. The failure mode
 * of guessing wrong in this direction is a cheaper score; in the other direction it is real money
 * past a real cap.
 *
 * The marker list is therefore deliberately *narrow* rather than generous: it is an allow-list of
 * conditions that mean "this installation has no Forge SQL", and anything outside it keeps the
 * primary. An installation that needs the fallback regardless can say so without touching code —
 * {@link SpendCounterStoreOptions.preference} takes `'KVS_SHARDED'` explicitly, and the admin page
 * already renders which store is in force together with its overshoot bound.
 *
 * ## The probe runs once, and never on the construction path
 *
 * A composition root is built synchronously, for every invocation including the ones that never
 * touch the ledger. So {@link createSpendCounterStore} returns a `CounterStore` immediately and
 * defers the probe to the first operation, memoizing it for the life of the container (one probe
 * per cold start). The probe is raced against a timeout so a hung migration cannot eat the
 * decision budget, and it never rejects: an unreachable probe is an outcome, not an error.
 */

import type {
  CounterStore,
  CounterStoreReadRequest,
  CounterStoreReadResult,
  CounterStoreReconcileRequest,
  CounterStoreReserveOutcome,
  CounterStoreReserveRequest,
} from '../../core/spend/spendGuard';

import {
  createKvsShardedCounterStore,
  DEFAULT_SHARDS,
  type KvsClient,
} from './kvsShardedCounterStore';
import { createSqlCounterStore, type SqlExecutor } from './sqlCounterStore';
import { runSpendMigrations } from './spendSchema';

/* -------------------------------------------------------------------------- */
/* Kinds                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Which store is in force. Structurally the admin page's `SpendCounterStoreKind`, declared here
 * because an adapter may not import a surface (Req 8.7).
 */
export const SPEND_COUNTER_STORES = ['SQL', 'KVS_SHARDED'] as const;
export type SpendCounterStore = (typeof SPEND_COUNTER_STORES)[number];

/** What the composition root asks for. `AUTO` runs {@link probeSqlAvailability}. */
export type SpendCounterStorePreference = SpendCounterStore | 'AUTO';

/** The primary, and what an inconclusive probe keeps. */
export const PRIMARY_COUNTER_STORE: SpendCounterStore = 'SQL';

/* -------------------------------------------------------------------------- */
/* The probe                                                                  */
/* -------------------------------------------------------------------------- */

export const SQL_PROBE_OUTCOMES = ['AVAILABLE', 'UNAVAILABLE', 'INCONCLUSIVE'] as const;
export type SqlProbeOutcome = (typeof SQL_PROBE_OUTCOMES)[number];

/**
 * Conditions that mean Forge SQL is not available to this installation at all.
 *
 * Matched case-insensitively against the error's name, code, and message. Narrow on purpose — see
 * the module header: everything not listed here is inconclusive and keeps the primary.
 */
export const SQL_UNAVAILABLE_MARKERS: readonly RegExp[] = Object.freeze([
  /NOT[\s_-]?PROVISIONED/i,
  /NOT[\s_-]?ENABLED/i,
  /NOT[\s_-]?CONFIGURED/i,
  /NO[\s_-]?SUCH[\s_-]?DATABASE/i,
  /DATABASE[\s_-]?NOT[\s_-]?FOUND/i,
  /SQL[\s_-]?(MODULE|DATABASE)[\s_-]?(IS[\s_-]?)?(NOT|MISSING|ABSENT)/i,
  /MODULE[\s_-]?NOT[\s_-]?(FOUND|DECLARED)/i,
]);

/** Default budget for the probe. One schema call, inside an invocation whose own limit is 25 s. */
export const DEFAULT_SQL_PROBE_TIMEOUT_MS = 4_000;

/** A pending elapse the prober releases once it no longer cares. */
export interface ProbeTimerHandle {
  readonly elapsed: Promise<void>;
  readonly cancel: () => void;
}

/** How the probe waits out its timeout. Injected so a test needs no real timer. */
export type ProbeTimer = (ms: number) => ProbeTimerHandle;

/** `setTimeout`, unref'd so a pending probe timer cannot hold the runtime open. */
export const systemProbeTimer: ProbeTimer = (ms: number): ProbeTimerHandle => {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<void>((resolve) => {
    handle = setTimeout(resolve, Math.max(0, Math.floor(ms)));
    handle.unref?.();
  });

  return {
    elapsed,
    cancel: (): void => {
      if (handle !== undefined) {
        clearTimeout(handle);
      }
    },
  };
};

/** Diagnostics sink. Detail is categories and enums only (Req 22.4). */
export interface SpendCounterStoreLogger {
  warn(event: string, detail?: unknown): void;
}

/** The text an error offers for classification: its name, code, and message. */
const describe = (error: unknown): string => {
  if (error == null) {
    return '';
  }

  if (typeof error === 'string') {
    return error;
  }

  const candidate = error as { name?: unknown; code?: unknown; message?: unknown };

  return [candidate.name, candidate.code, candidate.message]
    .filter((part): part is string => typeof part === 'string')
    .join(' ');
};

/**
 * A probe rejection, read as `UNAVAILABLE` only when it names a provisioning condition.
 *
 * Exported so the classification can be tested directly rather than through a store.
 */
export const classifySqlProbeFailure = (error: unknown): Exclude<SqlProbeOutcome, 'AVAILABLE'> => {
  const described = describe(error);

  return SQL_UNAVAILABLE_MARKERS.some((marker) => marker.test(described))
    ? 'UNAVAILABLE'
    : 'INCONCLUSIVE';
};

export interface SqlProbeOptions {
  /** Defaults to {@link runSpendMigrations}: applying the schema *is* the probe. */
  readonly migrate?: () => Promise<unknown>;
  /** Defaults to {@link DEFAULT_SQL_PROBE_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  readonly timer?: ProbeTimer;
  readonly logger?: SpendCounterStoreLogger;
}

/** The symbol the timeout arm resolves with, so a timeout is a value rather than a rejection. */
const TIMED_OUT = Symbol('SQL_PROBE_TIMED_OUT');

/**
 * Whether Forge SQL is available to this installation.
 *
 * Never rejects. A timeout is `INCONCLUSIVE`, which keeps the primary — a probe that did not
 * answer is not evidence of anything.
 */
export const probeSqlAvailability = async (
  options: SqlProbeOptions = {},
): Promise<SqlProbeOutcome> => {
  const migrate = options.migrate ?? runSpendMigrations;
  const timer = options.timer ?? systemProbeTimer;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_SQL_PROBE_TIMEOUT_MS;

  const handle = timer(timeoutMs);

  try {
    const raced = await Promise.race<SqlProbeOutcome | typeof TIMED_OUT>([
      migrate().then(
        (): SqlProbeOutcome => 'AVAILABLE',
        // The error itself never reaches a log line; only the classification does (Req 22.4).
        (error: unknown): SqlProbeOutcome => classifySqlProbeFailure(error),
      ),
      handle.elapsed.then(() => TIMED_OUT),
    ]);

    if (raced === TIMED_OUT) {
      options.logger?.warn('spend.sqlProbe', { outcome: 'INCONCLUSIVE', cause: 'TIMEOUT' });

      return 'INCONCLUSIVE';
    }

    if (raced !== 'AVAILABLE') {
      options.logger?.warn('spend.sqlProbe', { outcome: raced, cause: 'REJECTED' });
    }

    return raced;
  } catch {
    // `migrate` threw synchronously rather than rejecting. Same reading: nothing established.
    options.logger?.warn('spend.sqlProbe', { outcome: 'INCONCLUSIVE', cause: 'THREW' });

    return 'INCONCLUSIVE';
  } finally {
    handle.cancel();
  }
};

/** Which store a preference and a probe outcome select. */
export const counterStoreFor = (
  preference: SpendCounterStorePreference,
  probe: SqlProbeOutcome,
): SpendCounterStore => {
  if (preference !== 'AUTO') {
    return preference;
  }

  // Only established unavailability leaves the primary (module header).
  return probe === 'UNAVAILABLE' ? 'KVS_SHARDED' : PRIMARY_COUNTER_STORE;
};

/* -------------------------------------------------------------------------- */
/* The binding                                                               */
/* -------------------------------------------------------------------------- */

export interface SpendCounterStoreOptions {
  /** Defaults to `AUTO`. */
  readonly preference?: SpendCounterStorePreference;
  /** Shard count for the KVS fallback; decides its overshoot bound. Defaults to 8. */
  readonly shards?: number;
  /** KVS client for the fallback store. Defaults to the `@forge/kvs` binding. */
  readonly kvsClient?: KvsClient;
  /** SQL executor for the primary store. Defaults to the `@forge/sql` binding. */
  readonly executor?: SqlExecutor;
  /** Probe settings, including the `migrate` seam a test drives. */
  readonly probe?: SqlProbeOptions;
  readonly logger?: SpendCounterStoreLogger;
}

/** The ledger, plus which store answered and how far it can overshoot. */
export interface SpendCounterStoreBinding {
  /** Delegates to the selected store, resolving the selection on first use. */
  readonly store: CounterStore;
  /** Shard count of the KVS fallback. `1` is reported for SQL, which has no shards. */
  readonly shards: number;
  /** The selected store, resolving the selection if it has not happened yet. */
  kind(): Promise<SpendCounterStore>;
  /** The selection if it has already been made, or null before the first use. */
  settled(): SpendCounterStore | null;
}

/**
 * Builds the ledger binding.
 *
 * Synchronous: the probe is deferred to the first `reserve`, `reconcile`, or `read`, and memoized
 * from then on. The returned store never throws for a selection problem — a store that could not
 * be selected would deny, which is the guard's fail-safe direction (Req 6.5, 22.6).
 */
export const createSpendCounterStore = (
  options: SpendCounterStoreOptions = {},
): SpendCounterStoreBinding => {
  const preference = options.preference ?? 'AUTO';
  const shards = Math.max(1, Math.trunc(options.shards ?? DEFAULT_SHARDS) || DEFAULT_SHARDS);
  const logger = options.logger;

  let resolved: SpendCounterStore | null = null;
  let selection: Promise<CounterStore> | null = null;

  const build = (kind: SpendCounterStore): CounterStore => {
    resolved = kind;

    return kind === 'SQL'
      ? createSqlCounterStore({
          ...(options.executor === undefined ? {} : { executor: options.executor }),
        })
      : createKvsShardedCounterStore({
          ...(options.kvsClient === undefined ? {} : { client: options.kvsClient }),
          shards,
        });
  };

  /** The probe's own options, with this binding's logger standing in for an unset one. */
  const probeOptions: SqlProbeOptions = {
    ...(options.probe ?? {}),
    ...(options.probe?.logger === undefined && logger !== undefined ? { logger } : {}),
  };

  /** One probe per cold start; concurrent first operations await the same selection. */
  const select = (): Promise<CounterStore> => {
    selection ??= (async (): Promise<CounterStore> => {
      if (preference !== 'AUTO') {
        return build(preference);
      }

      const outcome = await probeSqlAvailability(probeOptions);
      const kind = counterStoreFor(preference, outcome);

      logger?.warn('spend.counterStore', { kind, probe: outcome, shards: kind === 'SQL' ? 1 : shards });

      return build(kind);
    })();

    return selection;
  };

  const store: CounterStore = {
    reserve: async (request: CounterStoreReserveRequest): Promise<CounterStoreReserveOutcome> =>
      (await select()).reserve(request),
    reconcile: async (request: CounterStoreReconcileRequest): Promise<void> =>
      (await select()).reconcile(request),
    read: async (request: CounterStoreReadRequest): Promise<CounterStoreReadResult> =>
      (await select()).read(request),
  };

  return {
    store,
    shards,
    kind: async (): Promise<SpendCounterStore> => {
      await select();

      // `build` sets `resolved` before returning, so this cannot be null here.
      return resolved ?? PRIMARY_COUNTER_STORE;
    },
    settled: (): SpendCounterStore | null => resolved,
  };
};
