/**
 * Display formatting for the metrics page.
 *
 * One rule drives this file: **an empty population is "no data", never 0%**. `aggregateMetrics`
 * defines a share over an empty population as 0 rather than NaN, which is the right answer for a
 * number but the wrong thing to draw: "0% of verdicts were blocked" and "no verdicts were
 * recorded" are different statements, and a governance page that renders the second as the first
 * invites a conclusion the data does not support. So every share is formatted *with* the
 * population it was computed over, and {@link NO_DATA} is what comes back when that population is
 * empty. `medianMs` arrives as `null` for the same reason and is formatted the same way.
 *
 * Everything here is a pure string function of its input, so the page has no formatting logic of
 * its own and `src/surfaces/dashboard/resolver.test.ts` can assert the empty-window rendering
 * against the real resolver output.
 */

/** What a figure with nothing behind it renders as. Never `0`, never `—` alone. */
export const NO_DATA = 'No data';

/** Shown where a figure exists but the platform could not supply it. */
export const NOT_AVAILABLE = 'Not available';

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** A finite number, or null. Guards against a malformed response reaching the renderer. */
const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/** A whole count. `1234` renders as `1,234` so long numbers stay readable. */
export const formatCount = (value: unknown): string => {
  const numeric = finite(value);
  if (numeric === null) {
    return NO_DATA;
  }
  const whole = Math.trunc(numeric);
  const digits = Math.abs(whole).toString();
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return whole < 0 ? `-${grouped}` : grouped;
};

/**
 * A share in [0, 1] as a percentage, or {@link NO_DATA} when the population is empty.
 *
 * `population` is mandatory precisely so a caller cannot forget it: the denominator is what makes
 * the percentage meaningful, and the one case that must not render as `0.0%` is the case where
 * there was nothing to divide by.
 */
export const formatShare = (rate: unknown, population: unknown): string => {
  const total = finite(population);
  const value = finite(rate);
  if (total === null || total <= 0 || value === null) {
    return NO_DATA;
  }
  return `${(value * 100).toFixed(1)}%`;
};

/** A count and its share of a population: `12 (34.0%)`, or {@link NO_DATA} for an empty one. */
export const formatCountAndShare = (count: unknown, population: unknown): string => {
  const total = finite(population);
  if (total === null || total <= 0) {
    return NO_DATA;
  }
  const value = finite(count) ?? 0;
  return `${formatCount(value)} (${((value / total) * 100).toFixed(1)}%)`;
};

/**
 * A duration in milliseconds, in the largest unit that keeps it legible.
 *
 * Null — which is what `approvalLatency.medianMs` is when no approval could be paired with a
 * flagged Verdict — renders as {@link NO_DATA} rather than `0 ms`.
 */
export const formatDurationMs = (ms: unknown): string => {
  const value = finite(ms);
  if (value === null || value < 0) {
    return NO_DATA;
  }
  if (value < SECOND_MS) {
    return `${Math.round(value)} ms`;
  }
  if (value < MINUTE_MS) {
    return `${(value / SECOND_MS).toFixed(1)} s`;
  }
  if (value < HOUR_MS) {
    return `${Math.round(value / MINUTE_MS)} min`;
  }
  if (value < DAY_MS) {
    const hours = Math.floor(value / HOUR_MS);
    const minutes = Math.round((value - hours * HOUR_MS) / MINUTE_MS);
    return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
  }
  const days = Math.floor(value / DAY_MS);
  const hours = Math.round((value - days * DAY_MS) / HOUR_MS);
  return hours === 0 ? `${days} d` : `${days} d ${hours} h`;
};

/** A Drift_Score in [0, 1] to two decimals: `0.35`. Anything else is {@link NO_DATA}. */
export const formatScore = (score: unknown): string => {
  const value = finite(score);
  return value === null ? NO_DATA : value.toFixed(2);
};

/** US dollars to the cent: `$12.34`. */
export const formatUsd = (value: unknown): string => {
  const numeric = finite(value);
  return numeric === null ? NO_DATA : `$${numeric.toFixed(2)}`;
};

/**
 * An ISO instant as a UTC calendar time: `2026-02-01 10:00 UTC`.
 *
 * UTC rather than the viewer's locale, because every bound in the app — window bounds, spend
 * buckets, record instants — is UTC, and a page that showed local time next to a `YYYY-MM` spend
 * bucket would be inviting the reader to compare two different calendars.
 */
export const formatInstant = (iso: unknown): string => {
  if (typeof iso !== 'string' || iso.trim() === '') {
    return NO_DATA;
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return NO_DATA;
  }
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
};

/** An enum bucket as prose: `LLM_BUDGET_EXHAUSTED` → `LLM budget exhausted`. */
export const formatBucketLabel = (key: unknown): string => {
  if (typeof key !== 'string' || key.trim() === '') {
    return 'Unknown';
  }
  const words = key.trim().replace(/_/g, ' ').toLowerCase();
  const sentence = words.charAt(0).toUpperCase() + words.slice(1);
  return sentence.replace(/\bllm\b/gi, 'LLM').replace(/\bmcp\b/gi, 'MCP');
};
