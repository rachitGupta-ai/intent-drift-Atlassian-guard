/**
 * Display formatting for the admin configuration page.
 *
 * Two rules drive this file.
 *
 * **A value and its consequence are shown together.** This page edits the numbers that decide
 * every later Verdict, so `20000` is formatted as `20,000 ms (20 s)` and `0.4` as `0.4` next to
 * the label that says what crossing it does. A millisecond budget that reads as a bare five-digit
 * number invites an admin to type another digit.
 *
 * **An absent value is never formatted as a zero or an empty list.** `Not set` and `Not readable`
 * are different statements from `0` and `None`, and on a page whose fields include safety
 * controls the difference is the whole point — see `protectedAreasStatus` in `view.ts`.
 *
 * Everything here is a pure string function of its input, so the page holds no formatting logic
 * and `test/adminUi.test.ts` can assert the rendered text directly.
 */

/** A figure with nothing behind it. Never `0`. */
export const NO_DATA = 'No data';

/** A field that holds no value. Never `0`, never an empty string on screen. */
export const NOT_SET = 'Not set';

/** A list with no entries, where empty is a real and meaningful state. */
export const NONE = 'None';

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/** A whole count, digit-grouped: `1234` → `1,234`. */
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
 * A number as the admin typed it, with digit grouping above four figures.
 *
 * Decimals are preserved exactly rather than rounded: `0.75` is a BLOCK threshold, and a
 * displayed `0.8` next to a stored `0.75` would be a lie about what is in force.
 */
export const formatNumber = (value: unknown): string => {
  const numeric = finite(value);
  if (numeric === null) {
    return NO_DATA;
  }
  if (Number.isInteger(numeric)) {
    return formatCount(numeric);
  }
  const [whole = '0', fraction = ''] = Math.abs(numeric).toString().split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const body = fraction === '' ? grouped : `${grouped}.${fraction}`;
  return numeric < 0 ? `-${body}` : body;
};

/** US dollars to the cent: `$12.34`. */
export const formatUsd = (value: unknown): string => {
  const numeric = finite(value);
  return numeric === null ? NO_DATA : `$${numeric.toFixed(2)}`;
};

/**
 * A duration in milliseconds, with the human unit alongside: `20,000 ms (20 s)`.
 *
 * The raw millisecond count stays first because it is the value stored and validated; the
 * parenthesised unit exists so a budget cannot be mis-read by an order of magnitude.
 */
export const formatMs = (value: unknown): string => {
  const numeric = finite(value);
  if (numeric === null) {
    return NO_DATA;
  }
  const ms = `${formatCount(numeric)} ms`;
  const magnitude = Math.abs(numeric);
  if (magnitude < SECOND_MS) {
    return ms;
  }
  if (magnitude < MINUTE_MS) {
    return `${ms} (${Number((numeric / SECOND_MS).toFixed(2))} s)`;
  }
  if (magnitude < HOUR_MS) {
    return `${ms} (${Number((numeric / MINUTE_MS).toFixed(2))} min)`;
  }
  if (magnitude < DAY_MS) {
    return `${ms} (${Number((numeric / HOUR_MS).toFixed(2))} h)`;
  }
  return `${ms} (${Number((numeric / DAY_MS).toFixed(2))} d)`;
};

/**
 * A boolean as the two words that describe what it does.
 *
 * The caller supplies both words, so a toggle never renders as a bare `true` and never relies on
 * a switch position alone to say which state is in force.
 */
export const formatBoolean = (
  value: unknown,
  labels: { readonly on: string; readonly off: string } = { on: 'Enabled', off: 'Disabled' },
): string => {
  if (value === true || value === 'true') {
    return labels.on;
  }
  if (value === false || value === 'false') {
    return labels.off;
  }
  return NOT_SET;
};

/** A list as comma-separated text, or {@link NONE} when it is empty. */
export const formatList = (values: unknown): string => {
  if (!Array.isArray(values)) {
    return NO_DATA;
  }
  const entries = values.map((value) => String(value).trim()).filter((value) => value !== '');
  return entries.length === 0 ? NONE : entries.join(', ');
};

/** A share of a population as a percentage, or {@link NO_DATA} when the population is empty. */
export const formatPercentOf = (value: unknown, population: unknown): string => {
  const total = finite(population);
  const numeric = finite(value);
  if (total === null || total <= 0 || numeric === null) {
    return NO_DATA;
  }
  return `${((numeric / total) * 100).toFixed(1)}%`;
};

/** An ISO instant as UTC calendar time: `2026-02-01 10:00 UTC`. Every bound in the app is UTC. */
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

/** An enum bucket as prose: `KVS_SHARDED` → `KVS sharded`. */
export const formatBucketLabel = (key: unknown): string => {
  if (typeof key !== 'string' || key.trim() === '') {
    return 'Unknown';
  }
  const words = key.trim().replace(/_/g, ' ').toLowerCase();
  const sentence = words.charAt(0).toUpperCase() + words.slice(1);
  return sentence
    .replace(/\bllm\b/gi, 'LLM')
    .replace(/\bkvs\b/gi, 'KVS')
    .replace(/\bsql\b/gi, 'SQL')
    .replace(/\bmcp\b/gi, 'MCP');
};

/**
 * The static rate table as one editable line per model: `claude-haiku-5-5 = 5, 5`.
 *
 * Model ids are sorted so the same table always renders the same text and the "current" column
 * does not appear to change when nothing did.
 */
export const formatRateTable = (rates: unknown): string => {
  if (rates == null || typeof rates !== 'object' || Array.isArray(rates)) {
    return '';
  }
  return Object.entries(rates as Record<string, unknown>)
    .map(([model, rate]): [string, string] => {
      const value = rate == null || typeof rate !== 'object' ? {} : (rate as Record<string, unknown>);
      const input = finite(value.inCreditsPer1M);
      const output = finite(value.outCreditsPer1M);
      return [model, `${model} = ${input ?? ''}, ${output ?? ''}`];
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, line]) => line)
    .join('\n');
};

/** The rate table as prose for the read-only "current value" column. */
export const describeRateTable = (rates: unknown): string => {
  const text = formatRateTable(rates);
  if (text === '') {
    return NONE;
  }
  const models = text.split('\n').length;
  return `${formatCount(models)} model${models === 1 ? '' : 's'} priced: ${text
    .split('\n')
    .map((line) => line.split(' = ')[0] ?? '')
    .join(', ')}`;
};
