/**
 * Display formatting for the issue panel.
 *
 * It follows the rule `static/dashboard/src/format.ts` established — **an empty population is
 * "no data", never 0** — and adds the one the panel needs on top of it: a Drift_Score of
 * `UNAVAILABLE` is not a score of zero. A verdict whose composite could not be computed carries
 * `SCORE_UNAVAILABLE` and is decided by the chain's fallback, so rendering it as `0.00` would
 * read as "no drift found" when the truth is "no drift could be measured" (Req 11.5).
 *
 * Duplicating a handful of helpers across the two surfaces is deliberate. Each UI Kit resource is
 * bundled separately by the Forge CLI, so a shared module between `static/panel` and
 * `static/dashboard` would be a shared *source* dependency with no shared bundle to show for it.
 *
 * Every function here is a pure function of its argument, which is what lets
 * `test/panel/panelView.test.ts` assert the panel's wording without rendering a component.
 */

/** What a figure with nothing behind it renders as. Never `0`. */
export const NO_DATA = 'No data';

/** A score the engine could not compute. Never `0.00` (Req 11.5). */
export const SCORE_UNAVAILABLE = 'Not available';

/** A component the composite deliberately left out, with its weight renormalized away. */
export const COMPONENT_EXCLUDED = 'Excluded';

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/** A whole count, grouped: `1234` renders as `1,234`. */
export const formatCount = (value: unknown): string => {
  const numeric = finite(value);
  if (numeric === null) {
    return NO_DATA;
  }
  const whole = Math.trunc(numeric);
  const grouped = Math.abs(whole)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return whole < 0 ? `-${grouped}` : grouped;
};

/**
 * A Drift_Score as two decimals, or {@link SCORE_UNAVAILABLE}.
 *
 * `UNAVAILABLE` is the string the core uses for "no composite could be computed"; anything else
 * non-numeric is a malformed response and gets the same treatment rather than `NaN`.
 */
export const formatScore = (value: unknown): string => {
  if (value === 'UNAVAILABLE') {
    return SCORE_UNAVAILABLE;
  }
  const numeric = finite(value);
  return numeric === null ? SCORE_UNAVAILABLE : numeric.toFixed(2);
};

/** One Component_Score: a number, or {@link COMPONENT_EXCLUDED} for an excluded component. */
export const formatComponentValue = (value: unknown): string => {
  if (value === 'EXCLUDED') {
    return COMPONENT_EXCLUDED;
  }
  const numeric = finite(value);
  return numeric === null ? NO_DATA : numeric.toFixed(2);
};

/** A share in [0, 1] as a percentage, or {@link NO_DATA} when the population is empty. */
export const formatShare = (value: unknown, population: unknown): string => {
  const total = finite(population);
  const share = finite(value);
  if (total === null || total <= 0 || share === null) {
    return NO_DATA;
  }
  return `${(share * 100).toFixed(1)}%`;
};

/** A duration in milliseconds, in the largest unit that keeps it legible. */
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

/**
 * An ISO instant as UTC calendar time: `2026-02-01 10:00 UTC`.
 *
 * UTC rather than the viewer's locale, because every instant the app records — contract assembly,
 * verdict creation, approval expiry — is UTC, and two calendars side by side invite a comparison
 * that does not hold.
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
  return sentence
    .replace(/\bllm\b/gi, 'LLM')
    .replace(/\bmcp\b/gi, 'MCP')
    .replace(/\bpr\b/gi, 'PR')
    .replace(/\bari\b/gi, 'ARI');
};

/** A list as prose, or {@link NO_DATA} for an empty one: `a, b and c`. */
export const formatList = (values: readonly unknown[] | null | undefined): string => {
  const items = (values ?? [])
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter((value) => value !== '');
  if (items.length === 0) {
    return NO_DATA;
  }
  if (items.length === 1) {
    return items[0] as string;
  }
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1] as string}`;
};

/** Completeness category names as prose, for a partial-context list. */
export const formatCategoryList = (values: readonly unknown[] | null | undefined): string =>
  formatList((values ?? []).map((value) => formatBucketLabel(value)));

/** A count with its noun, pluralized: `1 record`, `3 records`, `0 records`. */
export const formatPlural = (count: unknown, singular: string, plural?: string): string => {
  const numeric = finite(count);
  if (numeric === null) {
    return `${NO_DATA} ${plural ?? `${singular}s`}`;
  }
  const whole = Math.trunc(numeric);
  return `${formatCount(whole)} ${whole === 1 ? singular : (plural ?? `${singular}s`)}`;
};

/** `IDG-42 version 3`, the way the panel names a contract version in running text. */
export const formatContractVersion = (workItemKey: unknown, version: unknown): string => {
  const key = typeof workItemKey === 'string' && workItemKey.trim() !== '' ? workItemKey.trim() : NO_DATA;
  const numeric = finite(version);
  return numeric === null ? key : `${key} version ${Math.trunc(numeric)}`;
};

/** A hash, shortened for display but never silently: `9f2c1ab…` with the full value on hover. */
export const formatHash = (value: unknown): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    return NO_DATA;
  }
  const hash = value.trim();
  return hash.length <= 12 ? hash : `${hash.slice(0, 12)}…`;
};
