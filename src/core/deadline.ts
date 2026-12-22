/**
 * Deadlines and per-surface time budgets (Req 6.4, 11.1, 22.6).
 *
 * Every synchronous request runs under a `Decision_Budget` chosen by the surface that invoked it,
 * and every budget sits below the Forge hard limit for that surface:
 *
 * | Surface              | Budget                               | Hard limit |
 * |----------------------|--------------------------------------|------------|
 * | `PANEL`              | `panelBudgetMs` (20 s)               | 25 s resolver |
 * | `ACTION` / `MCP`     | `min(actionBudgetMs, decisionBudgetMs)` (12 s) | 55 s action |
 * | `ASYNC`              | `decisionBudgetMs`, the configured bound | 900 s consumer |
 *
 * This module stays pure. A `Deadline` is built from a start reading and a budget, both supplied
 * by the caller, plus an injected {@link Clock} that an adapter implements over the platform's
 * wall or monotonic clock (Req 8.5, 8.7). Nothing here reads time on its own, so a test can drive
 * a deadline through its whole life with a counter.
 */

import type { DriftConfiguration, Surface } from './types';

/**
 * A millisecond reading, injected by an adapter (`() => Date.now()` on Forge, a counter in
 * tests). Only differences between readings matter, so any monotonically non-decreasing source
 * works; the reading that opens a `Deadline` must come from the same source as the clock.
 */
export type Clock = () => number;

/**
 * Time reserved out of the Criteria_Coverage allotment for the work that must still happen after
 * the provider returns or gives up: the DETERMINISTIC fallback assessment (Req 6.4), the
 * composite scorer, and the decision chain. All three are pure and fast, so a fixed margin is
 * enough — it does not scale with the budget, because the work it protects does not either.
 */
export const COVERAGE_MARGIN_MS = 1_500;

/**
 * A shared time budget. Components race against it concurrently (Req 8.7) and the enclosing
 * service turns an exceeded deadline into a fail-safe verdict rather than a silent ALLOW
 * (Req 11.1).
 */
export interface Deadline {
  /** The reading the deadline was opened at, in the injected clock's units. */
  readonly startMs: number;
  /** The total budget, a non-negative whole number of milliseconds. */
  readonly budgetMs: number;
  /** `startMs + budgetMs`: the reading at which the budget is spent. */
  readonly expiresAtMs: number;
  /** Milliseconds left, floored at 0. */
  remainingMs(): number;
  /** Milliseconds consumed since `startMs`, floored at 0. */
  elapsedMs(): number;
  /** True once the budget is spent. A zero-budget deadline is expired from the start. */
  expired(): boolean;
  /**
   * A nested deadline for one step, expiring at the earlier of `ms` from now and this deadline.
   * Used to hand a component or provider its allotment without letting it outlive the request.
   */
  narrow(ms: number): Deadline;
}

/** Whole, non-negative milliseconds; anything unusable (NaN, Infinity, negative) becomes 0. */
const durationMs = (value: number): number =>
  Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/**
 * Opens a deadline at `startMs` for `budgetMs`, reading the current time through `clock`.
 *
 * A non-finite or negative budget is treated as no budget at all: the deadline is expired
 * immediately, which the decision chain reads as a budget-exceeded verdict instead of crashing
 * mid-request. A non-finite `startMs` has no such safe reading and is rejected.
 */
export const createDeadline = (startMs: number, budgetMs: number, clock: Clock): Deadline => {
  if (!Number.isFinite(startMs)) {
    throw new RangeError(`Deadline startMs must be a finite clock reading, got ${startMs}`);
  }

  const budget = durationMs(budgetMs);
  const expiresAtMs = startMs + budget;

  const remainingMs = (): number => Math.max(0, Math.floor(expiresAtMs - clock()));
  const elapsedMs = (): number => Math.max(0, Math.floor(clock() - startMs));

  return Object.freeze({
    startMs,
    budgetMs: budget,
    expiresAtMs,
    remainingMs,
    elapsedMs,
    expired: (): boolean => remainingMs() === 0,
    narrow: (ms: number): Deadline => {
      const now = clock();
      return createDeadline(now, Math.min(durationMs(ms), Math.max(0, expiresAtMs - now)), clock);
    },
  });
};

/**
 * The `Decision_Budget` for a surface (Req 11.1).
 *
 * `decisionBudgetMs` is the configured upper bound for every surface, so each branch is clamped
 * to it. Configuration validation already guarantees `actionBudgetMs <= decisionBudgetMs` and
 * `panelBudgetMs <= min(decisionBudgetMs, 24000)`; the clamp means an unvalidated or
 * partially-migrated configuration still yields a budget inside the platform limits rather than
 * one that would be killed mid-flight. `ASYNC` runs off the user-facing path, far below the
 * 900 s consumer limit, so the configured bound applies unchanged.
 */
export const surfaceBudgetMs = (surface: Surface, cfg: DriftConfiguration): number => {
  const ceiling = durationMs(cfg.decisionBudgetMs);

  switch (surface) {
    case 'PANEL':
      return Math.min(durationMs(cfg.panelBudgetMs), ceiling);
    case 'ACTION':
    case 'MCP':
      return Math.min(durationMs(cfg.actionBudgetMs), ceiling);
    case 'ASYNC':
      return ceiling;
  }
};

/** Opens a deadline for the invoking surface's budget. */
export const createSurfaceDeadline = (
  surface: Surface,
  cfg: DriftConfiguration,
  startMs: number,
  clock: Clock,
): Deadline => createDeadline(startMs, surfaceBudgetMs(surface, cfg), clock);

/**
 * The Criteria_Coverage time allotment: `coverageShare × budget`, minus {@link COVERAGE_MARGIN_MS}
 * for the deterministic fallback and the decision chain, and never more than the time actually
 * left on the deadline.
 *
 * The other two components (Scope_Mismatch, Blast_Radius) are pure arithmetic over data the
 * service has already fetched, so they need no reservation of their own; coverage is the only
 * component that can call out to a provider.
 *
 * Returns 0 when too little time remains to be worth a provider call. A caller that hands 0 to a
 * provider gets an immediate timeout, which is the intended outcome: the chain falls back to
 * DETERMINISTIC with the margin still unspent (Req 6.4).
 */
export const componentAllotment = (deadline: Deadline, cfg: DriftConfiguration): number => {
  const share = Number.isFinite(cfg.coverageShare)
    ? Math.min(Math.max(cfg.coverageShare, 0), 1)
    : 0;
  const ceiling = Math.min(share * deadline.budgetMs, deadline.remainingMs());

  return Math.max(0, Math.floor(ceiling - COVERAGE_MARGIN_MS));
};
