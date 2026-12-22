/**
 * Property 28: Spend guard never over-grants (Req 6.5, 22.6).
 *
 * Design statement: *for any* interleaving of concurrent reserve and reconcile operations against
 * the atomic counter store, no reservation is granted when
 * `spent + reserved + worstCase > llmMonthlyBudgetUsd` for the month bucket or when
 * `calls + 1 > llmDailyCallCapPerInstall` for the day bucket, where buckets are derived only from
 * the passed-in event timestamp. For the sharded-KVS variant, total committed plus reserved spend
 * never exceeds the budget by more than `N × maxReservationUsd`.
 *
 * The property is checked against both stores the guard can run over, with the real
 * {@link createLlmSpendGuard} on top (so pricing, bucket naming, and the reserve/reconcile
 * handshake are all in the loop), in two complementary ways:
 *
 * 1. **Model-based, sequential** (`fc.commands`). Random sequences of `reserve`, `reconcile`, and
 *    `expire` (a clock advance, which the store applies lazily on the next reserve) run against
 *    the guard and against a reference model. After every command the stored ledger is read back
 *    and checked: per month bucket `spent + reserved ≤ budget`, per day bucket `calls ≤ cap`.
 *    For the single-row store the reference model also predicts every grant and every ledger
 *    value exactly, so a store that granted *less* than it should, or drifted, fails too.
 *    The sharded store legitimately refuses more than a single row would (a call routed to a full
 *    shard is refused while another shard has room), so it is held to the safety bound only.
 * 2. **Scheduled interleavings** (`fc.scheduler`). Many reserve/reconcile chains start at once and
 *    every store call is released in an order the scheduler chooses; the ledger is checked after
 *    each store call completes, which is where an interleaving that broke atomicity would show
 *    up. The sharded store's `reconcile` awaits across shards, so it genuinely interleaves with
 *    other operations here.
 *
 * Budgets, caps, token limits, and instants are drawn small and close to one another so denials,
 * TTL expiry, and month/day rollover all occur in a meaningful share of runs; a budget generator
 * that rarely bound would pass vacuously.
 *
 * Scope: the safety invariant over arbitrary schedules. The individual transitions, key
 * derivation, and edge cases are `spendGuard.test.ts`.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { defaultConfiguration } from '../config';
import { ENVIRONMENTS, type DriftConfiguration, type Environment } from '../types';
import {
  WORST_CASE,
  callsBucketKey,
  cost,
  createInMemoryCounterStore,
  createLlmSpendGuard,
  createShardedCounterStore,
  spendBucketKey,
  staticRateTable,
  type CounterStore,
  type GrantedReservation,
  type InMemoryCounterStore,
  type LlmSpendGuard,
  type ReconcileUsage,
} from './spendGuard';

/** The plan's minimum of 100 cases per property. */
const RUNS = { numRuns: 100 } as const;

const MODELS = ['claude-haiku-5-5', 'claude-sonnet-5'] as const;
const INSTALLATIONS = ['inst-a', 'inst-b'] as const;

/** 2025-03-30T12:00:00Z, so a few advances cross a day boundary and some cross into April. */
const START_MS = Date.UTC(2025, 2, 30, 12, 0, 0);

const toMicros = (usd: number): number => Math.round(usd * 1_000_000);
// The test is the injected clock: it formats an instant it chose, it never reads the wall clock.
// eslint-disable-next-line no-restricted-syntax
const iso = (epochMs: number): string => new Date(epochMs).toISOString();

/* -------------------------------------------------------------------------- */
/* Generation                                                                 */
/* -------------------------------------------------------------------------- */

type StoreKind =
  | { kind: 'single' }
  | { kind: 'sharded'; shards: number; routing: 'hash' | 'first' };

const storeKindArb: fc.Arbitrary<StoreKind> = fc.oneof(
  fc.constant<StoreKind>({ kind: 'single' }),
  fc
    .record({
      shards: fc.integer({ min: 1, max: 5 }),
      routing: fc.constantFrom<'hash' | 'first'>('hash', 'first'),
    })
    .map((sharded): StoreKind => ({ kind: 'sharded', ...sharded })),
);

/** Budgets around one to ten worst-case calls, so the budget binds often. */
const configArb: fc.Arbitrary<DriftConfiguration> = fc
  .record({
    budgetThousandths: fc.integer({ min: 0, max: 60 }),
    dailyCap: fc.integer({ min: 0, max: 8 }),
    maxInput: fc.integer({ min: 100, max: 4000 }),
    maxOutput: fc.integer({ min: 50, max: 600 }),
    ttlMs: fc.integer({ min: 60_000, max: 180_000 }),
  })
  .map(({ budgetThousandths, dailyCap, maxInput, maxOutput, ttlMs }) => ({
    ...defaultConfiguration(),
    llmMonthlyBudgetUsd: budgetThousandths / 1000,
    llmDailyCallCapPerInstall: dailyCap,
    llmMaxInputTokens: maxInput,
    llmMaxOutputTokens: maxOutput,
    llmReservationTtlMs: ttlMs,
  }));

interface CallSpec {
  model: (typeof MODELS)[number];
  maxInputTokens: number;
  maxOutputTokens: number;
  installationId: (typeof INSTALLATIONS)[number];
  environment: Environment;
}

const callArb: fc.Arbitrary<CallSpec> = fc.record({
  model: fc.constantFrom(...MODELS),
  maxInputTokens: fc.integer({ min: 0, max: 6000 }),
  maxOutputTokens: fc.integer({ min: 0, max: 900 }),
  installationId: fc.constantFrom(...INSTALLATIONS),
  environment: fc.constantFrom(...ENVIRONMENTS),
});

/** What a call turned out to have cost; actual usage may exceed its own caps (a misbehaving LLM). */
const usageArb: fc.Arbitrary<ReconcileUsage> = fc.oneof(
  fc.constant<ReconcileUsage>(null),
  fc.constant<ReconcileUsage>(WORST_CASE),
  fc.record({
    inputTokens: fc.integer({ min: 0, max: 100_000 }),
    outputTokens: fc.integer({ min: 0, max: 20_000 }),
  }),
);

/** Clock advances: none, within the TTL, just past it, and across day/month boundaries. */
const advanceArb: fc.Arbitrary<number> = fc.oneof(
  fc.constant(0),
  fc.integer({ min: 1, max: 59_000 }),
  fc.integer({ min: 181_000, max: 600_000 }),
  fc.integer({ min: 3_600_000, max: 86_400_000 }),
);

/* -------------------------------------------------------------------------- */
/* Rig                                                                        */
/* -------------------------------------------------------------------------- */

const makeStore = (kind: StoreKind): InMemoryCounterStore =>
  kind.kind === 'single'
    ? createInMemoryCounterStore()
    : createShardedCounterStore({
        shards: kind.shards,
        ...(kind.routing === 'first' ? { shardFor: () => 0 } : {}),
      });

const makeGuard = (
  store: CounterStore,
  cfg: DriftConfiguration,
): { guard: LlmSpendGuard } => {
  let counter = 0;
  const guard = createLlmSpendGuard({
    store,
    cfg,
    rates: () => staticRateTable(cfg),
    newReservationId: () => `res-${(counter += 1)}`,
  });
  return { guard };
};

/** The logical (shard-merged) ledger: month spend and day call counts, in integer micro-dollars. */
interface Ledger {
  spend: Map<string, { spent: number; reserved: number }>;
  calls: Map<string, number>;
}

const readLedger = (store: InMemoryCounterStore): Ledger => {
  const ledger: Ledger = { spend: new Map(), calls: new Map() };
  for (const bucket of Object.values(store.snapshot())) {
    const logical = bucket.bucket.split('#')[0] ?? bucket.bucket;
    if (logical.startsWith('spend:')) {
      const current = ledger.spend.get(logical) ?? { spent: 0, reserved: 0 };
      current.spent += toMicros(bucket.spentUsd);
      current.reserved += bucket.reservations.reduce((sum, r) => sum + toMicros(r.usd), 0);
      ledger.spend.set(logical, current);
    } else if (logical.startsWith('calls:')) {
      ledger.calls.set(logical, (ledger.calls.get(logical) ?? 0) + bucket.calls);
    }
  }
  return ledger;
};

/**
 * The safety invariant, as a list of violations (empty when it holds).
 *
 * `spent + reserved ≤ budget` is the single-row guarantee, and it holds for the sharded model too
 * because the shard budgets sum to exactly the budget. The design's weaker sharded bound,
 * `budget + N × maxReservationUsd`, is checked as well, so a regression that loosened the model
 * to the documented tolerance rather than to nothing would still be caught by the first line.
 */
const violations = (
  store: InMemoryCounterStore,
  cfg: DriftConfiguration,
  shards: number,
): string[] => {
  const found: string[] = [];
  const budget = toMicros(cfg.llmMonthlyBudgetUsd);
  const maxReservation = Math.max(
    ...MODELS.map((model) =>
      toMicros(
        cost(
          model,
          // The guard prices at the larger of the request and configured caps; 6000/900 bound the
          // request caps this test generates.
          Math.max(cfg.llmMaxInputTokens, 6000),
          Math.max(cfg.llmMaxOutputTokens, 900),
          cfg.llmStaticRates,
        ) ?? 0,
      ),
    ),
  );
  const ledger = readLedger(store);

  for (const [key, { spent, reserved }] of ledger.spend) {
    if (spent + reserved > budget) {
      found.push(`${key}: spent+reserved ${spent + reserved} > budget ${budget}`);
    }
    if (spent + reserved > budget + shards * maxReservation) {
      found.push(`${key}: exceeds the sharded bound budget + N x maxReservation`);
    }
  }
  for (const [key, calls] of ledger.calls) {
    if (calls > cfg.llmDailyCallCapPerInstall) {
      found.push(`${key}: calls ${calls} > cap ${cfg.llmDailyCallCapPerInstall}`);
    }
  }
  return found;
};

/* -------------------------------------------------------------------------- */
/* Reference model (exact for the single-row store)                           */
/* -------------------------------------------------------------------------- */

interface ModelBucket {
  spent: number;
  reservations: Map<string, { micros: number; atMs: number }>;
}

interface Model {
  cfg: DriftConfiguration;
  exact: boolean;
  shards: number;
  clockMs: number;
  granted: GrantedReservation[];
  spend: Map<string, ModelBucket>;
  calls: Map<string, number>;
}

interface Real {
  store: InMemoryCounterStore;
  guard: LlmSpendGuard;
}

const bucketOf = (model: Model, key: string): ModelBucket => {
  const existing = model.spend.get(key);
  if (existing != null) return existing;
  const created: ModelBucket = { spent: 0, reservations: new Map() };
  model.spend.set(key, created);
  return created;
};

/** The single-row store's expected decision for one reserve, applying it to the model. */
const predictReserve = (
  model: Model,
  call: CallSpec,
  id: string,
): { granted: boolean } => {
  const { cfg } = model;
  const ctxTs = iso(model.clockMs);
  const spendKey = spendBucketKey(call.environment, ctxTs) as string;
  const callsKey = callsBucketKey(call.installationId, ctxTs) as string;
  const worst = toMicros(
    cost(
      call.model,
      Math.max(call.maxInputTokens, cfg.llmMaxInputTokens),
      Math.max(call.maxOutputTokens, cfg.llmMaxOutputTokens),
      cfg.llmStaticRates,
    ) as number,
  );

  const bucket = bucketOf(model, spendKey);
  for (const [reservationId, held] of bucket.reservations) {
    if (model.clockMs - held.atMs > cfg.llmReservationTtlMs) bucket.reservations.delete(reservationId);
  }
  const reserved = [...bucket.reservations.values()].reduce((sum, r) => sum + r.micros, 0);
  const calls = model.calls.get(callsKey) ?? 0;

  if (bucket.spent + reserved + worst > toMicros(cfg.llmMonthlyBudgetUsd)) return { granted: false };
  if (calls + 1 > cfg.llmDailyCallCapPerInstall) return { granted: false };

  bucket.reservations.set(id, { micros: worst, atMs: model.clockMs });
  model.calls.set(callsKey, calls + 1);
  return { granted: true };
};

const applyModelReconcile = (
  model: Model,
  handle: GrantedReservation,
  usage: ReconcileUsage,
): void => {
  const bucket = bucketOf(model, handle.spendBucket);
  const held = bucket.reservations.get(handle.reservationId);
  if (held == null) return;
  let requested: number;
  if (usage == null) requested = 0;
  else if (usage === WORST_CASE) requested = held.micros;
  else {
    requested = toMicros(
      cost(handle.model, usage.inputTokens, usage.outputTokens, model.cfg.llmStaticRates) as number,
    );
  }
  bucket.spent += Math.min(requested, held.micros);
  bucket.reservations.delete(handle.reservationId);
};

/** Fail with every violation of the safety invariant, and (single-row) any drift from the model. */
const verify = (model: Model, real: Real, when: string): void => {
  expect(violations(real.store, model.cfg, model.shards), when).toEqual([]);
  if (!model.exact) return;

  const ledger = readLedger(real.store);
  for (const [key, bucket] of model.spend) {
    const actual = ledger.spend.get(key) ?? { spent: 0, reserved: 0 };
    const reserved = [...bucket.reservations.values()].reduce((sum, r) => sum + r.micros, 0);
    expect({ key, ...actual }, `${when}: ledger of ${key}`).toEqual({
      key,
      spent: bucket.spent,
      reserved,
    });
  }
  for (const [key, calls] of model.calls) {
    expect({ key, calls: ledger.calls.get(key) ?? 0 }, `${when}: calls of ${key}`).toEqual({
      key,
      calls,
    });
  }
};

/* -------------------------------------------------------------------------- */
/* Commands                                                                   */
/* -------------------------------------------------------------------------- */

class ReserveCommand implements fc.AsyncCommand<Model, Real> {
  constructor(private readonly call: CallSpec) {}

  check = (): boolean => true;

  async run(model: Model, real: Real): Promise<void> {
    const result = await real.guard.reserve(
      {
        model: this.call.model,
        maxInputTokens: this.call.maxInputTokens,
        maxOutputTokens: this.call.maxOutputTokens,
      },
      {
        installationId: this.call.installationId,
        environment: this.call.environment,
        eventTimestamp: iso(model.clockMs),
      },
    );

    if (model.exact) {
      const prediction = predictReserve(model, this.call, result.granted ? result.reservationId : '');
      expect(result.granted, 'grant decision matches the reference model').toBe(prediction.granted);
    }
    if (result.granted) model.granted.push(result);
    verify(model, real, `after ${this.toString()}`);
  }

  toString = (): string => `reserve(${JSON.stringify(this.call)})`;
}

class ReconcileCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    private readonly pick: number,
    private readonly usage: ReconcileUsage,
  ) {}

  check = (model: Model): boolean => model.granted.length > 0;

  async run(model: Model, real: Real): Promise<void> {
    // Picks from every reservation ever granted, so re-reconciling and reconciling after expiry
    // (both no-ops) are exercised alongside the live case.
    const handle = model.granted[this.pick % model.granted.length] as GrantedReservation;
    await real.guard.reconcile(handle, this.usage);
    if (model.exact) applyModelReconcile(model, handle, this.usage);
    verify(model, real, `after ${this.toString()}`);
  }

  toString = (): string => `reconcile(#${this.pick}, ${JSON.stringify(this.usage)})`;
}

/**
 * Time passing. Stale reservations are reclaimed lazily, by the next reserve in the bucket, so
 * this command only moves the clock; what it exercises is every reserve that follows it.
 */
class ExpireCommand implements fc.AsyncCommand<Model, Real> {
  constructor(private readonly advanceMs: number) {}

  check = (): boolean => true;

  async run(model: Model, real: Real): Promise<void> {
    model.clockMs += this.advanceMs;
    verify(model, real, `after ${this.toString()}`);
  }

  toString = (): string => `expire(+${this.advanceMs}ms)`;
}

const commandsArb = fc.commands(
  [
    callArb.map((call) => new ReserveCommand(call)),
    fc
      .tuple(fc.nat(50), usageArb)
      .map(([pick, usage]) => new ReconcileCommand(pick, usage)),
    advanceArb.map((advanceMs) => new ExpireCommand(advanceMs)),
  ],
  { maxCommands: 60 },
);

/* -------------------------------------------------------------------------- */
/* Properties                                                                 */
/* -------------------------------------------------------------------------- */

describe('Property 28: Spend guard never over-grants', () => {
  // Feature: intent-drift-guard, Property 28: Spend guard never over-grants
  // **Validates: Requirements 6.5, 22.6**
  it('holds for every sequence of reserve, reconcile, and expire over both stores', async () => {
    await fc.assert(
      fc.asyncProperty(storeKindArb, configArb, commandsArb, async (kind, cfg, commands) => {
        const store = makeStore(kind);
        const { guard } = makeGuard(store, cfg);
        const model: Model = {
          cfg,
          exact: kind.kind === 'single',
          shards: kind.kind === 'single' ? 1 : kind.shards,
          clockMs: START_MS,
          granted: [],
          spend: new Map(),
          calls: new Map(),
        };
        await fc.asyncModelRun(() => ({ model, real: { store, guard } }), commands);
      }),
      RUNS,
    );
  });

  // Feature: intent-drift-guard, Property 28: Spend guard never over-grants
  // **Validates: Requirements 6.5, 22.6**
  it('holds under scheduler-chosen interleavings of concurrent reserve/reconcile chains', async () => {
    const taskArb = fc.record({
      call: callArb,
      offsetMs: fc.integer({ min: 0, max: 400_000 }),
      usage: usageArb,
      /** Whether the reservation is reconciled at all, and how many times. */
      reconciles: fc.constantFrom(0, 1, 2),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        storeKindArb,
        configArb,
        fc.array(taskArb, { minLength: 1, maxLength: 24 }),
        async (scheduler, kind, cfg, tasks) => {
          const store = makeStore(kind);
          const shards = kind.kind === 'single' ? 1 : kind.shards;
          const found: string[] = [];

          // Every store call is checked the moment it completes, then released by the scheduler.
          const checked = (): void => {
            found.push(...violations(store, cfg, shards));
          };
          const scheduled: CounterStore = {
            reserve: scheduler.scheduleFunction(async (request) => {
              const outcome = await store.reserve(request);
              checked();
              return outcome;
            }),
            reconcile: scheduler.scheduleFunction(async (request) => {
              await store.reconcile(request);
              checked();
            }),
            read: (request) => store.read(request),
          };
          const { guard } = makeGuard(scheduled, cfg);

          const grantsByCallBucket = new Map<string, number>();
          const run = async (task: (typeof tasks)[number]): Promise<void> => {
            const eventTimestamp = iso(START_MS + task.offsetMs);
            const result = await guard.reserve(
              {
                model: task.call.model,
                maxInputTokens: task.call.maxInputTokens,
                maxOutputTokens: task.call.maxOutputTokens,
              },
              {
                installationId: task.call.installationId,
                environment: task.call.environment,
                eventTimestamp,
              },
            );
            if (!result.granted) return;

            const key = callsBucketKey(task.call.installationId, eventTimestamp) as string;
            grantsByCallBucket.set(key, (grantsByCallBucket.get(key) ?? 0) + 1);
            for (let attempt = 0; attempt < task.reconciles; attempt += 1) {
              await guard.reconcile(result, task.usage);
            }
          };

          await scheduler.waitFor(Promise.all(tasks.map(run)));

          expect(found).toEqual([]);
          expect(violations(store, cfg, shards)).toEqual([]);
          // Calls are never refunded, so grants per day bucket can never pass the cap, whatever
          // the order the grants were interleaved in.
          for (const [key, grants] of grantsByCallBucket) {
            expect(grants, key).toBeLessThanOrEqual(cfg.llmDailyCallCapPerInstall);
          }
        },
      ),
      RUNS,
    );
  });
});
