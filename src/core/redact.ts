/**
 * Secret redaction and log sanitization (Req 6.7, 22.4, 22.5).
 *
 * Two one-way filters sit on the app's two outbound text paths:
 *
 * - {@link redactSecrets} runs over everything bound for the LLM_Provider. Req 22.5 names four
 *   classes of value to remove — API keys, private keys, passwords, connection strings — and
 *   allows extra site-configured patterns on top.
 * - {@link sanitizeForLog} runs over everything bound for a log line. Req 22.4 additionally
 *   requires that diff content and email addresses never appear, and that users be identified by
 *   account id, so account-id fields are deliberately preserved.
 *
 * Both are pure: no clock, no randomness, no I/O (Req 8.5, 8.7). Redaction is substitution, not
 * encryption or hashing — nothing here can be reversed, and nothing here needs a key.
 *
 * Two design choices are worth stating plainly.
 *
 * **Built-in patterns cannot be switched off.** The `patterns` argument *adds* to
 * {@link DEFAULT_SECRET_PATTERNS}; it does not replace them. A caller that passes an empty list,
 * or forgets the argument, still gets the Req 22.5 classes removed. Configuration can only ever
 * tighten this filter.
 *
 * **The filter prefers a false positive to a leak.** Keyword-assignment matching (`token: ...`,
 * `MY_API_KEY=...`) will occasionally redact prose that merely looks like an assignment, which
 * costs a little fidelity in an Acceptance_Criterion sent for coverage assessment. That trade is
 * deliberate: a redacted criterion degrades one component score, a leaked credential does not
 * degrade gracefully at all.
 */

/* -------------------------------------------------------------------------- */
/* Placeholders                                                               */
/* -------------------------------------------------------------------------- */

/**
 * The class of value a pattern removes. The first four mirror the classes Req 22.5 enumerates;
 * `CUSTOM` is the default for site-configured patterns.
 */
export const SECRET_CATEGORIES = [
  'API_KEY',
  'PRIVATE_KEY',
  'PASSWORD',
  'CONNECTION_STRING',
  'CUSTOM',
] as const;
export type SecretCategory = (typeof SECRET_CATEGORIES)[number];

/**
 * Prefix shared by every replacement this module writes. Patterns refuse to match text that
 * already starts with it, which is what makes redaction idempotent: redacting redacted text
 * returns it unchanged rather than nesting placeholders.
 */
export const REDACTION_PREFIX = '[REDACTED:';

/** The placeholder written in place of a removed value, e.g. `[REDACTED:API_KEY]`. */
export const redactionPlaceholder = (category: SecretCategory | 'EMAIL'): string =>
  `${REDACTION_PREFIX}${category}]`;

/** Marker left in a sanitized log in place of a dropped field's value. */
export const OMITTED_SECRET = '[OMITTED:SECRET]';
/** Marker left in place of diff, patch, or raw-content fields (Req 22.3, 22.4). */
export const OMITTED_DIFF = '[OMITTED:DIFF]';
/** Marker left in place of an email-bearing field; users are identified by account id (Req 22.4). */
export const OMITTED_EMAIL = '[OMITTED:EMAIL]';

/* -------------------------------------------------------------------------- */
/* Secret patterns                                                            */
/* -------------------------------------------------------------------------- */

/**
 * One rule for finding and replacing a secret.
 *
 * `replacement` may reference capture groups, which is how the keyword rules keep the field name
 * and drop only the value (`password=[REDACTED:PASSWORD]` rather than a bare placeholder): the
 * name is useful context and is not itself a secret. When omitted, the whole match is replaced by
 * the placeholder for `category`.
 */
export interface SecretPattern {
  /** Stable identifier, used in diagnostics rather than in output. */
  readonly name: string;
  readonly category: SecretCategory;
  /** Applied with the `g` flag added; the pattern's own flags are otherwise preserved. */
  readonly regex: RegExp;
  /** Replacement string, may use `$1`. Defaults to `redactionPlaceholder(category)`. */
  readonly replacement?: string;
}

/** Keyword fragments that introduce an API key, token, or other shared secret. */
const API_KEY_KEYWORDS = [
  'api[_\\-.]?key',
  'api[_\\-.]?secret',
  'api[_\\-.]?token',
  'access[_\\-.]?key',
  'access[_\\-.]?token',
  'auth[_\\-.]?token',
  'refresh[_\\-.]?token',
  'id[_\\-.]?token',
  'bearer[_\\-.]?token',
  'secret[_\\-.]?key',
  'client[_\\-.]?secret',
  'private[_\\-.]?key',
  'authorization',
  'credential',
  'secret',
  'token',
].join('|');

/** Keyword fragments that introduce a password. */
const PASSWORD_KEYWORDS = ['password', 'passwd', 'passphrase', 'pwd'].join('|');

/**
 * A value in `key = value` / `key: value` form.
 *
 * - `(?!\[REDACTED:)` keeps the rule off its own output, giving idempotence.
 * - A quoted value is consumed whole, so a password containing spaces does not survive in part.
 * - An unquoted value stops at whitespace or a separator (`,;&)}]`), which is what makes
 *   `Server=db;Password=pw;Encrypt=true` lose exactly one field.
 */
const assignedValue = '(?!\\[REDACTED:)(?:"[^"\\n]*"|\'[^\'\\n]*\'|[^\\s"\',;&)}\\]]+)';

/**
 * A keyword prefix permitting surrounding identifier text, so `MY_API_KEY`, `githubToken`, and
 * `x-api-key` all match. This is the source of the module's accepted false positives.
 */
const keywordAssignment = (keywords: string): string =>
  `([\\w.\\-]*(?:${keywords})["']?\\s*[:=]\\s*)${assignedValue}`;

/**
 * The built-in patterns, applied in order. Order matters in one place: credentials embedded in a
 * URI are removed before the keyword rules run, so a `DATABASE_URL=postgres://u:p@h/db` line
 * loses its credentials rather than its whole value.
 *
 * Shape-based rules (an AWS key id, a JWT, a PEM block) carry no false-positive risk worth
 * mentioning — the shapes do not occur in prose. The keyword rules at the end do.
 */
export const DEFAULT_SECRET_PATTERNS: readonly SecretPattern[] = Object.freeze([
  {
    // A PEM block, including an unterminated one: everything from BEGIN to END or end of text.
    name: 'pem-private-key',
    category: 'PRIVATE_KEY',
    regex: /-----BEGIN[ A-Z0-9]*PRIVATE KEY-----[\s\S]*?(?:-----END[ A-Z0-9]*PRIVATE KEY-----|$)/g,
  },
  {
    name: 'openssh-private-key',
    category: 'PRIVATE_KEY',
    regex: /-----BEGIN OPENSSH PRIVATE KEY-----[\s\S]*?(?:-----END OPENSSH PRIVATE KEY-----|$)/g,
  },
  {
    // scheme://user:password@host — the credentials go, the scheme and host stay as context.
    name: 'uri-credentials',
    category: 'CONNECTION_STRING',
    regex: /\b([a-z][a-z0-9+.-]*:\/\/)(?!\[REDACTED:)[^\s:@/]+:[^\s@/]+@/gi,
    replacement: `$1${redactionPlaceholder('CONNECTION_STRING')}@`,
  },
  {
    name: 'aws-access-key-id',
    category: 'API_KEY',
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA|AIDA|AROA|AIPA|ANPA|ANVA|AGPA)[0-9A-Z]{16}\b/g,
  },
  {
    name: 'github-token',
    category: 'API_KEY',
    regex: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  },
  {
    name: 'atlassian-api-token',
    category: 'API_KEY',
    regex: /\bATATT[A-Za-z0-9_\-=]{20,}/g,
  },
  {
    name: 'google-api-key',
    category: 'API_KEY',
    regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  },
  {
    name: 'slack-token',
    category: 'API_KEY',
    regex: /\bxox[abeprs]-[A-Za-z0-9-]{8,}\b/g,
  },
  {
    name: 'stripe-key',
    category: 'API_KEY',
    regex: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
  },
  {
    // A three-segment JWT; the signature segment may be empty for an unsigned token.
    name: 'jwt',
    category: 'API_KEY',
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  },
  {
    name: 'bearer-header',
    category: 'API_KEY',
    regex: /\b(bearer\s+)(?!\[REDACTED:)[A-Za-z0-9._~+/-]{12,}={0,2}/gi,
    replacement: `$1${redactionPlaceholder('API_KEY')}`,
  },
  {
    name: 'api-key-assignment',
    category: 'API_KEY',
    regex: new RegExp(keywordAssignment(API_KEY_KEYWORDS), 'gi'),
    replacement: `$1${redactionPlaceholder('API_KEY')}`,
  },
  {
    name: 'password-assignment',
    category: 'PASSWORD',
    regex: new RegExp(keywordAssignment(PASSWORD_KEYWORDS), 'gi'),
    replacement: `$1${redactionPlaceholder('PASSWORD')}`,
  },
] satisfies SecretPattern[]);

/**
 * An email address. Kept separate from the secret patterns: an address is not a credential, and
 * only the log path has to drop it (Req 22.4). The LLM payload carries criteria text and paths,
 * neither of which is a place addresses are expected.
 */
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}/g;

/* -------------------------------------------------------------------------- */
/* redactSecrets                                                              */
/* -------------------------------------------------------------------------- */

/** A fresh global copy, so no shared `lastIndex` state leaks between calls. */
const globalCopy = (regex: RegExp): RegExp =>
  new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);

const applyPattern = (text: string, pattern: SecretPattern): string =>
  text.replace(
    globalCopy(pattern.regex),
    pattern.replacement ?? redactionPlaceholder(pattern.category),
  );

/**
 * Replaces every secret-looking value in `text` with a placeholder naming only its class
 * (Req 6.7, 22.5).
 *
 * `patterns` are site-configured additions applied after the built-ins; they cannot disable a
 * built-in. The function is idempotent — `redactSecrets(redactSecrets(t))` equals
 * `redactSecrets(t)` — provided configured patterns do not match this module's placeholders,
 * which {@link compileSecretPattern} guards against for admin-supplied sources.
 *
 * A non-string input (an optional field that arrived as `undefined`) yields `''` rather than
 * throwing: the caller is on a path where the alternative to a redacted value is a leaked one.
 */
export const redactSecrets = (
  text: string,
  patterns: readonly SecretPattern[] = [],
): string => {
  if (typeof text !== 'string' || text.length === 0) {
    return '';
  }

  const all = [...DEFAULT_SECRET_PATTERNS, ...patterns];

  return all.reduce(applyPattern, text);
};

/** Replaces every email address with `[REDACTED:EMAIL]` (Req 22.4). */
export const redactEmails = (text: string): string =>
  typeof text === 'string' && text.length > 0
    ? text.replace(globalCopy(EMAIL_REGEX), redactionPlaceholder('EMAIL'))
    : '';

/**
 * Compiles an admin-supplied pattern source into a {@link SecretPattern}, or returns `null` when
 * the source is unusable.
 *
 * Rejected: an invalid regular expression, an empty source, and — importantly — a source that
 * matches this module's own placeholder prefix, which would break idempotence by re-redacting
 * already-redacted text.
 */
export const compileSecretPattern = (
  name: string,
  source: string,
  category: SecretCategory = 'CUSTOM',
): SecretPattern | null => {
  if (typeof source !== 'string' || source.trim().length === 0) {
    return null;
  }

  let probe: RegExp;
  try {
    // Probed without `g` so the two `test` calls below share no `lastIndex` state.
    probe = new RegExp(source, 'i');
  } catch {
    return null;
  }

  if (probe.test(redactionPlaceholder(category)) || probe.test(REDACTION_PREFIX)) {
    return null;
  }

  return { name, category, regex: new RegExp(source, 'gi') };
};

/** Compiles many sources, reporting the names that could not be compiled. */
export const compileSecretPatterns = (
  sources: readonly { name: string; source: string; category?: SecretCategory }[],
): { patterns: SecretPattern[]; invalid: string[] } => {
  const patterns: SecretPattern[] = [];
  const invalid: string[] = [];

  for (const spec of sources) {
    const compiled = compileSecretPattern(spec.name, spec.source, spec.category);
    if (compiled) {
      patterns.push(compiled);
    } else {
      invalid.push(spec.name);
    }
  }

  return { patterns, invalid };
};

/**
 * Redacts every string inside a JSON-shaped value, leaving its structure intact.
 *
 * This is the form the Criteria_Coverage input builder needs: the design's
 * `redactSecrets({ criteria, changedPaths, diffSummary, commitMessages, declaredAreas })` is a
 * structure-preserving map, because the provider still needs the criterion ids and the shape of
 * the payload (Req 6.7).
 */
export const redactSecretsDeep = <T>(value: T, patterns: readonly SecretPattern[] = []): T => {
  if (typeof value === 'string') {
    return redactSecrets(value, patterns) as unknown as T;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsDeep(item, patterns)) as unknown as T;
  }

  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = redactSecretsDeep(item, patterns);
    }
    return out as unknown as T;
  }

  return value;
};

/* -------------------------------------------------------------------------- */
/* sanitizeForLog                                                             */
/* -------------------------------------------------------------------------- */

/** Nesting depth beyond which a log line stops being useful and starts being a liability. */
export const LOG_MAX_DEPTH = 6;
/** Longest string kept in a log value; a longer one is truncated with a visible marker. */
export const LOG_MAX_STRING_LENGTH = 512;
/** Most array items kept; the rest collapse into one marker. */
export const LOG_MAX_ARRAY_ITEMS = 100;

/**
 * Field-name words that mark a value as a credential. Matching is by *word*, not substring, so
 * `authorshipType` and `workItemKey` survive while `githubToken` and `MY_API_KEY` do not.
 */
const SENSITIVE_KEY_WORDS = new Set([
  'token',
  'tokens',
  'secret',
  'secrets',
  'password',
  'passwords',
  'passwd',
  'pwd',
  'passphrase',
  'credential',
  'credentials',
  'authorization',
  'auth',
  'cookie',
  'cookies',
  'signature',
  'bearer',
  'apikey',
  'apisecret',
  'apitoken',
  'accesskey',
  'accesstoken',
  'secretkey',
  'privatekey',
  'clientsecret',
  'sessionid',
  'jwt',
  'otp',
]);

/** Field names whose value is, or may carry, raw change content (Req 22.3, 22.4). */
const DIFF_KEY_NAMES = new Set([
  'diff',
  'rawdiff',
  'diffcontent',
  'diffcontents',
  'diffhunk',
  'diffhunks',
  'diffbody',
  'patch',
  'patchcontent',
  'filecontent',
  'filecontents',
  'content',
  'contents',
  'body',
  'rawbody',
  'blob',
  'stack',
  'stacktrace',
]);

/** Field-name words that mark a value as an email address. */
const EMAIL_KEY_WORDS = new Set(['email', 'emails', 'mail', 'mailto']);

/** `authorAccountId` -> `['author', 'account', 'id']`; splits camelCase, snake_case, kebab-case. */
const keyWords = (key: string): string[] =>
  key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.toLowerCase());

/** `apiKey` -> `apikey`, so compound names match the word sets without a substring test. */
const joinedKey = (words: string[]): string => words.join('');

const hasSensitiveWord = (words: string[]): boolean => {
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] as string;
    if (SENSITIVE_KEY_WORDS.has(word)) {
      return true;
    }
    const next = words[i + 1];
    if (next !== undefined && SENSITIVE_KEY_WORDS.has(`${word}${next}`)) {
      return true;
    }
  }
  return false;
};

/** Why a field was dropped, or `null` when it may be kept (after value-level redaction). */
const dropMarkerFor = (key: string): string | null => {
  const words = keyWords(key);

  if (words.some((word) => EMAIL_KEY_WORDS.has(word))) {
    return OMITTED_EMAIL;
  }
  if (DIFF_KEY_NAMES.has(joinedKey(words))) {
    return OMITTED_DIFF;
  }
  if (hasSensitiveWord(words)) {
    return OMITTED_SECRET;
  }
  return null;
};

const sanitizeString = (value: string, patterns: readonly SecretPattern[]): string => {
  const filtered = redactEmails(redactSecrets(value, patterns));

  return filtered.length > LOG_MAX_STRING_LENGTH
    ? `${filtered.slice(0, LOG_MAX_STRING_LENGTH)}[TRUNCATED:+${filtered.length - LOG_MAX_STRING_LENGTH} chars]`
    : filtered;
};

const sanitizeValue = (
  value: unknown,
  patterns: readonly SecretPattern[],
  depth: number,
  seen: WeakSet<object>,
): unknown => {
  if (value === null) {
    return null;
  }

  switch (typeof value) {
    case 'string':
      return sanitizeString(value, patterns);
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'boolean':
      return value;
    case 'bigint':
      return value.toString();
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
    default:
      break;
  }

  const object = value as object;

  if (seen.has(object)) {
    return '[CIRCULAR]';
  }
  if (depth >= LOG_MAX_DEPTH) {
    return '[TRUNCATED:DEPTH]';
  }

  seen.add(object);
  try {
    if (object instanceof Date) {
      // A valid instant is an ISO string; an invalid one must not throw inside a logger.
      return Number.isFinite(object.getTime()) ? object.toISOString() : '[INVALID_DATE]';
    }

    if (object instanceof Error) {
      // The stack can carry file contents and credentials from upstream frames; name and a
      // redacted message are what a log reader needs.
      return { name: object.name, message: sanitizeString(object.message, patterns) };
    }

    if (Array.isArray(object)) {
      const kept = object
        .slice(0, LOG_MAX_ARRAY_ITEMS)
        .map((item) => sanitizeValue(item, patterns, depth + 1, seen));

      return object.length > LOG_MAX_ARRAY_ITEMS
        ? [...kept, `[TRUNCATED:+${object.length - LOG_MAX_ARRAY_ITEMS} items]`]
        : kept;
    }

    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(object)) {
      const marker = dropMarkerFor(key);
      if (marker !== null) {
        out[key] = marker;
        continue;
      }
      const sanitized = sanitizeValue(item, patterns, depth + 1, seen);
      if (sanitized !== undefined) {
        out[key] = sanitized;
      }
    }
    return out;
  } finally {
    seen.delete(object);
  }
};

/**
 * Returns a JSON-safe copy of `value` fit to log (Req 22.4).
 *
 * What it does, and why:
 *
 * - A field whose name denotes a credential, raw change content, or an email address keeps its
 *   name and loses its value to a marker ({@link OMITTED_SECRET}, {@link OMITTED_DIFF},
 *   {@link OMITTED_EMAIL}). The name is context a log reader needs; the marker says the omission
 *   was deliberate rather than a gap in the data.
 * - Every surviving string still goes through {@link redactSecrets} and {@link redactEmails}, so
 *   a credential pasted into an innocuous field is removed on its value, not on its name.
 * - Account-id fields are untouched: Req 22.4 requires users be identified by account id, and
 *   `accountId`, `authorAccountId`, `editedBy`, `approver`, and `agentOperator` are all kept.
 * - Structure is bounded — depth, array length, and string length — and cycles become
 *   `'[CIRCULAR]'`, because a logger must never be the thing that fails or floods.
 *
 * Key order follows the input, so sanitizing the same object twice gives the same output.
 *
 * Only JSON-shaped data, `Date`, and `Error` are given meaning. A `Map`, `Set`, or class
 * instance is read through its own enumerable properties, which for a `Map` or `Set` is an empty
 * object — convert those before logging if their contents matter.
 */
export const sanitizeForLog = (value: unknown, patterns: readonly SecretPattern[] = []): unknown =>
  sanitizeValue(value, patterns, 0, new WeakSet<object>());
