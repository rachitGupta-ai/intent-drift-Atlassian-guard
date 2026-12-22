/**
 * The four typed input schemas (Req 16.2, 16.7, 17.2).
 *
 * Each parser is a whitelist. It reads the fields `manifest.yml` declares for its action, builds
 * a fresh object from them, and returns that — so a field the caller invented is not rejected,
 * logged, or carried: it simply does not exist by the time anything downstream runs. That is the
 * structural half of Req 8.4 and Req 17.2 on this surface. The agent-supplied input that can
 * influence a Verdict is exactly the Change_Set under evaluation, because the parsed shapes have
 * no other field to influence it with:
 *
 * | the agent could try to supply | why it cannot |
 * |---|---|
 * | `authorshipType: 'HUMAN'` | not a declared field; dropped here, and `classifyAuthorship` reads an action-originated Preflight_Request as agent-authored regardless (Req 4.3, 17.2) |
 * | its own `acceptanceCriteria` or intent | not a declared field; the Intent_Contract is assembled from Jira and Confluence as the calling user (Req 1.1, 1.2) |
 * | a wider `declaredAreas` / scope | not a declared field; declared areas come from the contract, never from the request (Req 1.5) |
 * | a coverage assessment or `driftScore` | not a declared field; coverage is always computed inside the app (Req 6.1, 8.4) |
 * | an `approver` or `origin` | not a declared field; approving is not exposed at all (Req 12.4, 16.8) |
 *
 * Errors name the field that caused them, which is what Req 16.7 asks for. A value over its
 * length bound is an error rather than a silent truncation: a path list cut without saying so
 * would under-report what a change touches, which is the one direction a Drift_Score must never
 * be wrong in.
 */

import { validateJustification } from '../../core/approvalRules';
import { isKeySegment } from '../../adapters/storage/kvsRepository';
import type { ActionFieldError } from './invocation';

/* -------------------------------------------------------------------------- */
/* Results                                                                    */
/* -------------------------------------------------------------------------- */

export interface ParsedOk<T> {
  readonly ok: true;
  readonly value: T;
}

export interface ParsedInvalid {
  readonly ok: false;
  readonly fields: readonly ActionFieldError[];
}

export type Parsed<T> = ParsedOk<T> | ParsedInvalid;

/* -------------------------------------------------------------------------- */
/* Bounds                                                                     */
/* -------------------------------------------------------------------------- */

/** `IDG-12` shape, matching the ingestor's reading so one spelling reaches the contract cache. */
const WORK_ITEM_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

/** What separates paths in the single string an MCP client or a Rovo form supplies. */
const PATH_SEPARATOR = /[,\n\r]+/;

/**
 * Sanity bounds on what one invocation may carry.
 *
 * These are not the limits that matter — `DEFAULT_INGEST_LIMITS` caps the listing at 2 000 paths
 * and the summary at 2 000 characters, and reports the truncation through Context_Completeness.
 * These are only large enough to be certain the app is not asked to hold a payload that was
 * never a change description.
 */
export const MAX_PATH_INPUT_CHARS = 100_000;
export const MAX_SUMMARY_INPUT_CHARS = 20_000;
export const MAX_JUSTIFICATION_INPUT_CHARS = 5_000;
export const MAX_ID_INPUT_CHARS = 128;

/* -------------------------------------------------------------------------- */
/* Field readers                                                             */
/* -------------------------------------------------------------------------- */

/** The declared inputs, read as the untrusted object they are. */
type Payload = Readonly<Record<string, unknown>>;

const payloadOf = (raw: unknown): Payload =>
  raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Payload) : {};

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const invalid = (field: string, message: string): ActionFieldError => ({ field, message });

/**
 * The Work_Item key a request names (Req 16.3, 16.4).
 *
 * Upper-cased on the way through, since Jira keys are, and the lower-cased spelling would
 * otherwise assemble a second contract version for the same work item.
 */
const readWorkItemKey = (payload: Payload, errors: ActionFieldError[]): string => {
  const raw = payload.workItemKey;

  if (raw === undefined || raw === null || text(raw) === '') {
    errors.push(invalid('workItemKey', 'workItemKey is required, for example IDG-123'));
    return '';
  }

  if (typeof raw !== 'string') {
    errors.push(invalid('workItemKey', 'workItemKey must be a string, for example IDG-123'));
    return '';
  }

  const key = text(raw);

  if (!WORK_ITEM_KEY.test(key)) {
    errors.push(
      invalid('workItemKey', 'workItemKey must be a Jira work item key, for example IDG-123'),
    );
    return '';
  }

  return key.toUpperCase();
};

/**
 * An id that names something this installation stored (Req 16.6).
 *
 * Checked against the storage key charset rather than a UUID shape: an id that cannot be a key
 * segment cannot name a stored record, so it is a malformed field rather than a miss, and saying
 * so is more use to a caller than "not found".
 */
const readId = (payload: Payload, field: string, errors: ActionFieldError[]): string => {
  const raw = payload[field];

  if (raw === undefined || raw === null || text(raw) === '') {
    errors.push(invalid(field, `${field} is required`));
    return '';
  }

  if (typeof raw !== 'string') {
    errors.push(invalid(field, `${field} must be a string`));
    return '';
  }

  const id = text(raw);

  if (id.length > MAX_ID_INPUT_CHARS || !isKeySegment(id)) {
    errors.push(
      invalid(
        field,
        `${field} must be an identifier of letters, digits, '.', '_', or '-' (at most ${MAX_ID_INPUT_CHARS} characters)`,
      ),
    );
    return '';
  }

  return id;
};

/**
 * The planned or changed file paths (Req 4.2, 16.4).
 *
 * Accepts the manifest's single string and, for an MCP client that sends JSON, an array of them.
 * Both are reduced to raw candidates here and normalized by the ingestor, which owns path
 * normalization, deduplication, and the truncation report (Req 4.6).
 */
const readChangedPaths = (payload: Payload, errors: ActionFieldError[]): string[] => {
  const raw = payload.changedPaths;
  const field = 'changedPaths';

  if (raw === undefined || raw === null) {
    errors.push(
      invalid(field, 'changedPaths is required: the planned or changed file paths, comma-separated'),
    );
    return [];
  }

  let candidates: string[];
  let totalChars: number;

  if (typeof raw === 'string') {
    totalChars = raw.length;
    candidates = raw.split(PATH_SEPARATOR);
  } else if (Array.isArray(raw)) {
    const strings = raw.filter((entry): entry is string => typeof entry === 'string');
    totalChars = strings.reduce((sum, entry) => sum + entry.length, 0);
    candidates = strings.flatMap((entry) => entry.split(PATH_SEPARATOR));
  } else {
    errors.push(
      invalid(field, 'changedPaths must be a string of comma-separated paths, or an array of paths'),
    );
    return [];
  }

  if (totalChars > MAX_PATH_INPUT_CHARS) {
    errors.push(
      invalid(field, `changedPaths must be at most ${MAX_PATH_INPUT_CHARS} characters long`),
    );
    return [];
  }

  const paths = candidates.map((candidate) => candidate.trim()).filter((path) => path.length > 0);

  if (paths.length === 0) {
    errors.push(invalid(field, 'changedPaths must list at least one file path'));
    return [];
  }

  return paths;
};

/**
 * The prose summary of the change (Req 4.2, 22.3).
 *
 * Optional, and never required to be prose: the ingestor strips diff structure, redacts secrets,
 * and bounds the length, so a caller that pastes a patch here loses the patch rather than the
 * request.
 */
const readChangeSummary = (payload: Payload, errors: ActionFieldError[]): string | undefined => {
  const raw = payload.changeSummary;

  if (raw === undefined || raw === null) {
    return undefined;
  }

  if (typeof raw !== 'string') {
    errors.push(invalid('changeSummary', 'changeSummary must be a string'));
    return undefined;
  }

  if (raw.length > MAX_SUMMARY_INPUT_CHARS) {
    errors.push(
      invalid('changeSummary', `changeSummary must be at most ${MAX_SUMMARY_INPUT_CHARS} characters long`),
    );
    return undefined;
  }

  const summary = text(raw);

  return summary === '' ? undefined : summary;
};

/**
 * Why an override is needed (Req 12.1, 16.5).
 *
 * The twenty-character floor is the core's, read from `validateJustification`, so the surface and
 * the service measure the same thing and a caller is never told two different numbers.
 */
const readJustification = (payload: Payload, errors: ActionFieldError[]): string => {
  const raw = payload.justification;
  const field = 'justification';

  if (typeof raw === 'string' && raw.length > MAX_JUSTIFICATION_INPUT_CHARS) {
    errors.push(
      invalid(field, `justification must be at most ${MAX_JUSTIFICATION_INPUT_CHARS} characters long`),
    );
    return '';
  }

  const checked = validateJustification(raw);

  if (!checked.valid) {
    errors.push(invalid(field, checked.message ?? 'justification is too short'));
    return '';
  }

  return checked.justification;
};

const resolve = <T>(value: T, errors: readonly ActionFieldError[]): Parsed<T> =>
  errors.length > 0 ? { ok: false, fields: errors } : { ok: true, value };

/* -------------------------------------------------------------------------- */
/* The four schemas                                                           */
/* -------------------------------------------------------------------------- */

/** `get_intent_contract` (Req 16.3). */
export interface GetIntentContractInput {
  readonly workItemKey: string;
}

export const parseGetIntentContract = (raw: unknown): Parsed<GetIntentContractInput> => {
  const payload = payloadOf(raw);
  const errors: ActionFieldError[] = [];
  const workItemKey = readWorkItemKey(payload, errors);

  return resolve({ workItemKey }, errors);
};

/**
 * `score_change_drift` (Req 16.4, 17.2).
 *
 * These three fields are the whole of what an agent may say about a change, and the design says
 * so in as many words: "the Kiro/MCP pre-flight path passes only `workItemKey`, `changedPaths`,
 * and `changeSummary`". There is no authorship field, no coverage field, and no scope field,
 * which is what makes the self-grading guardrail structural rather than a check (Req 8.4).
 */
export interface ScoreChangeDriftInput {
  readonly workItemKey: string;
  readonly changedPaths: readonly string[];
  readonly changeSummary?: string;
}

export const parseScoreChangeDrift = (raw: unknown): Parsed<ScoreChangeDriftInput> => {
  const payload = payloadOf(raw);
  const errors: ActionFieldError[] = [];
  const workItemKey = readWorkItemKey(payload, errors);
  const changedPaths = readChangedPaths(payload, errors);
  const changeSummary = readChangeSummary(payload, errors);

  return resolve(
    {
      workItemKey,
      changedPaths,
      ...(changeSummary === undefined ? {} : { changeSummary }),
    },
    errors,
  );
};

/** `request_approval` (Req 16.5). Requests one; approving is not exposed (Req 16.8). */
export interface RequestApprovalInput {
  readonly verdictId: string;
  readonly justification: string;
}

export const parseRequestApproval = (raw: unknown): Parsed<RequestApprovalInput> => {
  const payload = payloadOf(raw);
  const errors: ActionFieldError[] = [];
  const verdictId = readId(payload, 'verdictId', errors);
  const justification = readJustification(payload, errors);

  return resolve({ verdictId, justification }, errors);
};

/** `explain_verdict` (Req 16.6). */
export interface ExplainVerdictInput {
  readonly verdictId: string;
}

export const parseExplainVerdict = (raw: unknown): Parsed<ExplainVerdictInput> => {
  const payload = payloadOf(raw);
  const errors: ActionFieldError[] = [];
  const verdictId = readId(payload, 'verdictId', errors);

  return resolve({ verdictId }, errors);
};
