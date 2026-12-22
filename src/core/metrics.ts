/**
 * Metrics aggregation for the Measurement Dashboard (Req 19.1–19.4, 19.6).
 *
 * The dashboard resolver loads the Decision_Records the viewing user may read (Req 19.5 is
 * enforced *there*, by querying as the user) and hands them to {@link aggregateMetrics} with a
 * scope. Everything the page renders — rates, authorship split, drift caught before review,
 * partial-context share, coverage-provider mix, budget-exhausted counts — comes out of that one
 * call. Spend month-to-date is the single figure this module does not produce: it comes from
 * `LlmSpendGuard.usage`, because it is accounted in buckets rather than in records.
 *
 * ## Every dimension is a total partition
 *
 * Req 19.6 asks for one invariant: the ALLOW, ASK, and BLOCK counts sum to the verdict count.
 * This module generalizes it, because a dashboard figure that quietly drops records is worse than
 * no figure at all. Each dimension is a {@link MetricsPartition}: a fixed, enumerated set of
 * buckets whose counts sum to a stated total, with the rate per bucket computed from the same
 * total. Totality is structural rather than tested-for:
 *
 * - every dimension carries an `UNKNOWN` bucket, so a record whose enum field is corrupt (a value
 *   outside `VERDICT_ACTIONS`, say) lands somewhere instead of vanishing;
 * - derived dimensions are two-valued (`PARTIAL` / `COMPLETE`, `PREFLIGHT` / `POST_CHANGE`,
 *   `SCORED` / `UNAVAILABLE`), so there is no third case to forget;
 * - the input count itself is partitioned: `IN_SCOPE` + `OUT_OF_SCOPE` equals the records passed
 *   in, so filtering is visible rather than silent.
 *
 * {@link partitionChecks} enumerates every dimension with the total it must sum to, which is what
 * the Property 22 test (task 9.2) and the dashboard's own self-check iterate over.
 *
 * The one deliberate exception is {@link DriftMetrics.reasonCodes}: a Verdict carries several
 * reason codes at once (a BLOCK can be `POLICY_DENY` *and* `PARTIAL_CONTEXT` *and*
 * `COVERAGE_DETERMINISTIC_FALLBACK`), so those counts are a multiset over verdicts, not a
 * partition of them, and they are typed and documented as such rather than smuggled into the
 * partition list.
 *
 * ## Determinism
 *
 * Counting is commutative, so bucket counts do not depend on input order. The two figures that
 * involve sequence — approval latency and drift caught before review — are computed from the
 * *instants on the records*, never from array position, and ties are resolved by a documented
 * rule rather than by whichever record arrived first. No clock is read: a time window is an
 * injected pair of instants (Req 8.5, 8.7).
 *
 * ## What leaves this module
 *
 * Counts, rates, and the echoed scope. No work item keys, no account ids, no criteria text: the
 * groupings that need a work item key use it internally and report only how many. The one place
 * record-derived text becomes an output key — the deciding-rule breakdown — is passed through
 * {@link sanitizeForLog}, so a malformed or hand-edited record cannot put a credential-shaped
 * string on the dashboard.
 */

import { sanitizeForLog } from './redact';
import {
  AUTHORSHIP_TYPES,
  COVERAGE_PROVIDER_KINDS,
  DECISION_RECORD_KINDS,
  REASON_CODES,
  SURFACES,
  VERDICT_ACTIONS,
  type AuthorshipType,
  type CoverageProviderKind,
  type DecisionRecord,
  type DecisionRecordKind,
  type ReasonCode,
  type Surface,
  type Verdict,
  type VerdictAction,
} from './types';

/* -------------------------------------------------------------------------- */
/* Buckets                                                                    */
/* -------------------------------------------------------------------------- */

/** The bucket a value outside its enum lands in. Zero for well-formed records. */
export const UNKNOWN_BUCKET = 'UNKNOWN';
export type UnknownBucket = typeof UNKNOWN_BUCKET;

/** `IN_SCOPE` + `OUT_OF_SCOPE` partitions the records passed to {@link aggregateMetrics}. */
export const SCOPE_BUCKETS = ['IN_SCOPE', 'OUT_OF_SCOPE'] as const;
export type ScopeBucket = (typeof SCOPE_BUCKETS)[number];

export const RECORD_KIND_BUCKETS = [...DECISION_RECORD_KINDS, UNKNOWN_BUCKET] as const;
export type RecordKindBucket = DecisionRecordKind | UnknownBucket;

export const VERDICT_ACTION_BUCKETS = [...VERDICT_ACTIONS, UNKNOWN_BUCKET] as const;
export type VerdictActionBucket = VerdictAction | UnknownBucket;

export const AUTHORSHIP_BUCKETS = [...AUTHORSHIP_TYPES, UNKNOWN_BUCKET] as const;
export type AuthorshipBucket = AuthorshipType | UnknownBucket;

/** The coverage-provider mix: which backend scored Criteria_Coverage, or that none did. */
export const COVERAGE_PROVIDER_BUCKETS = [
  ...COVERAGE_PROVIDER_KINDS,
  'EXCLUDED',
  UNKNOWN_BUCKET,
] as const;
export type CoverageProviderBucket = CoverageProviderKind | 'EXCLUDED' | UnknownBucket;

export const SURFACE_BUCKETS = [...SURFACES, UNKNOWN_BUCKET] as const;
export type SurfaceBucket = Surface | UnknownBucket;

/** Whether a Verdict was computed under Partial_Context (Req 3.5, 19.4). */
export const CONTEXT_BUCKETS = ['PARTIAL', 'COMPLETE'] as const;
export type ContextBucket = (typeof CONTEXT_BUCKETS)[number];

/** Pre-review (MCP / action Preflight_Request) versus a verdict on an actual change. */
export const PHASE_BUCKETS = ['PREFLIGHT', 'POST_CHANGE'] as const;
export type PhaseBucket = (typeof PHASE_BUCKETS)[number];

/** Whether a Drift_Score was available, or every component was excluded (Req 8.2). */
export const SCORE_BUCKETS = ['SCORED', 'UNAVAILABLE'] as const;
export type ScoreBucket = (typeof SCORE_BUCKETS)[number];

export const APPROVAL_OUTCOME_BUCKETS = ['APPROVED', 'REJECTED', UNKNOWN_BUCKET] as const;
export type ApprovalOutcomeBucket = (typeof APPROVAL_OUTCOME_BUCKETS)[number];

/* -------------------------------------------------------------------------- */
/* Partitions                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * One dimension of the aggregation: a fixed set of buckets, their counts, their shares, and the
 * total they sum to.
 *
 * `keys` is the render and iteration order — a dashboard column order and a test's loop order are
 * the same thing, and both must be stable. `rates[k]` is `counts[k] / total`, or 0 when `total`
 * is 0, so an empty scope yields zeros rather than NaN.
 */
export interface MetricsPartition<K extends string> {
  readonly keys: readonly K[];
  readonly counts: Readonly<Record<K, number>>;
  readonly rates: Readonly<Record<K, number>>;
  /** The sum of `counts`, by construction. */
  readonly total: number;
}

/** A partition seen without its key type, for generic iteration over dimensions. */
export interface AnyPartition {
  readonly keys: readonly string[];
  readonly counts: Readonly<Record<string, number>>;
  readonly rates: Readonly<Record<string, number>>;
  readonly total: number;
}

/** One dimension paired with the population it must account for, for invariant checks. */
export interface PartitionCheck {
  /** Field name on {@link DriftMetrics}, e.g. `verdictActions`. */
  readonly dimension: string;
  readonly partition: AnyPartition;
  /** The count this dimension's buckets must sum to. */
  readonly expectedTotal: number;
}

/* -------------------------------------------------------------------------- */
/* Result shape                                                              */
/* -------------------------------------------------------------------------- */

/** The scope the figures describe; echoed back so a rendered page can label itself. */
export interface MetricsScope {
  /** Jira project key, matched case-insensitively against the record's work item key. */
  readonly projectKey?: string;
  /** Window start, inclusive. ISO-8601 instant, injected by the caller — never a clock read. */
  readonly fromInstant?: string;
  /** Window end, exclusive. */
  readonly toInstant?: string;
}

/** Record populations the dimensions below are computed over. */
export interface MetricsTotals {
  /** Records handed to {@link aggregateMetrics}, before scope filtering. */
  readonly inputRecords: number;
  readonly scopedRecords: number;
  readonly outOfScopeRecords: number;
  /** In-scope records of kind `VERDICT` that carry a Verdict payload. */
  readonly verdicts: number;
  /** In-scope `VERDICT` records with no payload; excluded from the verdict dimensions. */
  readonly verdictRecordsMissingPayload: number;
  /** In-scope records of kind `APPROVAL_OUTCOME` that carry an approval payload. */
  readonly approvalOutcomes: number;
  readonly approvalRecordsMissingPayload: number;
}

/** The headline rates (Req 19.1, 19.4). All in [0, 1]; 0 when the population is empty. */
export interface MetricsRates {
  /** Share of verdicts that were not ALLOW — the drift rate (Req 19.1). */
  readonly driftRate: number;
  readonly allowRate: number;
  readonly askRate: number;
  readonly blockRate: number;
  /** Share of verdicts carrying `PARTIAL_CONTEXT` (Req 19.4). */
  readonly partialContextShare: number;
  /** Share of verdicts whose Drift_Score was UNAVAILABLE (Req 8.2). */
  readonly scoreUnavailableShare: number;
}

/** Drift and BLOCK rates for one Authorship_Type (Req 19.2). */
export interface AuthorshipMetrics {
  readonly verdicts: number;
  /** Verdicts that were ASK or BLOCK. */
  readonly drifted: number;
  readonly blocked: number;
  readonly driftRate: number;
  readonly blockRate: number;
}

/**
 * Overrides of flagged verdicts (Req 19.1).
 *
 * `rate` is `approved / flaggedVerdicts`: of the verdicts in scope that asked a human to decide,
 * how many were overridden. It can exceed 1 at a window boundary — an approval granted inside the
 * window for a verdict issued before it is counted in the numerator but not the denominator —
 * which is why the counts are reported alongside it rather than the rate alone.
 */
export interface OverrideMetrics {
  readonly approved: number;
  readonly rejected: number;
  readonly flaggedVerdicts: number;
  readonly rate: number;
}

/**
 * Median approval latency (Req 19.1): the interval from a flagged Verdict to the approver's
 * decision.
 *
 * An approval outcome is paired with the latest in-scope ASK/BLOCK Verdict for the same work item
 * at or before the outcome's instant. An outcome with no work item key, no such Verdict in scope,
 * or an unparseable instant contributes to `unpairedOutcomes` instead of to the median — the
 * common case being an approval whose Verdict predates the window.
 */
export interface ApprovalLatencyMetrics {
  /** Median of the paired latencies in milliseconds; null when nothing could be paired. */
  readonly medianMs: number | null;
  readonly sampleCount: number;
  readonly unpairedOutcomes: number;
}

/**
 * Drift caught before review (Req 19.3): PREFLIGHT verdicts that were ASK or BLOCK and whose
 * later verdict on the actual change, for the same work item, was ALLOW.
 *
 * "Later" is strict — an ALLOW stamped at the same instant as the preflight verdict does not
 * count, because nothing was corrected in between.
 */
export interface DriftCaughtMetrics {
  /** Preflight verdicts that were later cleared. */
  readonly preflightVerdicts: number;
  /** Distinct work items those verdicts belong to. */
  readonly workItems: number;
}

/** Convenience projection of the reason codes a dashboard calls out (Req 6.5, 19.1). */
export interface BudgetMetrics {
  readonly llmBudgetExhausted: number;
  readonly llmDailyCap: number;
  readonly coverageDeterministicFallback: number;
  readonly llmTimeout: number;
  readonly llmInvalidResponse: number;
  readonly decisionTimeout: number;
  readonly engineError: number;
}

/**
 * Everything the Measurement Dashboard renders from Decision_Records.
 *
 * Dimensions and the population each partitions:
 *
 * | Field | Partitions |
 * |---|---|
 * | `scopeFilter` | `totals.inputRecords` |
 * | `recordKinds` | `totals.scopedRecords` |
 * | `verdictActions`, `authorship`, `coverageProviders`, `contextCompleteness`, `phases`, `surfaces`, `scoreAvailability`, `decidingRules` | `totals.verdicts` |
 * | `approvalOutcomes` | `totals.approvalOutcomes` |
 *
 * `reasonCodes` is the documented exception: a multiset over verdicts, since one Verdict carries
 * several codes.
 */
export interface DriftMetrics {
  readonly scope: MetricsScope;
  readonly totals: MetricsTotals;

  readonly scopeFilter: MetricsPartition<ScopeBucket>;
  readonly recordKinds: MetricsPartition<RecordKindBucket>;

  readonly verdictActions: MetricsPartition<VerdictActionBucket>;
  readonly authorship: MetricsPartition<AuthorshipBucket>;
  readonly coverageProviders: MetricsPartition<CoverageProviderBucket>;
  readonly contextCompleteness: MetricsPartition<ContextBucket>;
  readonly phases: MetricsPartition<PhaseBucket>;
  readonly surfaces: MetricsPartition<SurfaceBucket>;
  readonly scoreAvailability: MetricsPartition<ScoreBucket>;
  /** Which chain step decided each verdict; keys are sanitized and sorted. */
  readonly decidingRules: MetricsPartition<string>;

  readonly approvalOutcomes: MetricsPartition<ApprovalOutcomeBucket>;

  readonly rates: MetricsRates;
  readonly authorshipSplit: Readonly<Record<AuthorshipBucket, AuthorshipMetrics>>;
  readonly overrides: OverrideMetrics;
  readonly approvalLatency: ApprovalLatencyMetrics;
  readonly driftCaughtBeforeReview: DriftCaughtMetrics;
  /**
   * Verdicts carrying each reason code. **Not a partition**: a Verdict contributes to every code
   * it carries, and a code repeated on one Verdict is counted once.
   */
  readonly reasonCodes: Readonly<Record<ReasonCode, number>>;
  readonly budget: BudgetMetrics;
}

/* -------------------------------------------------------------------------- */
/* Small pure helpers                                                         */
/* -------------------------------------------------------------------------- */

const zeroCounts = <K extends string>(keys: readonly K[]): Record<K, number> => {
  const counts = {} as Record<K, number>;
  for (const key of keys) {
    counts[key] = 0;
  }
  return counts;
};

/** A share with an empty population defined as 0 rather than NaN. */
const share = (count: number, total: number): number => (total === 0 ? 0 : count / total);

const toPartition = <K extends string>(
  keys: readonly K[],
  counts: Record<K, number>,
): MetricsPartition<K> => {
  let total = 0;
  for (const key of keys) {
    total += counts[key] ?? 0;
  }

  const rates = {} as Record<K, number>;
  for (const key of keys) {
    rates[key] = share(counts[key] ?? 0, total);
  }

  return { keys: [...keys], counts, rates, total };
};

/** Membership test that narrows an arbitrary value to a member of `keys`. */
const bucketOf = <K extends string>(value: unknown, keys: readonly K[]): K | UnknownBucket =>
  typeof value === 'string' && (keys as readonly string[]).includes(value)
    ? (value as K)
    : UNKNOWN_BUCKET;

/**
 * The Jira project key a work item key belongs to: everything before the last `-`.
 *
 * Returns null for an absent, blank, or unsplittable key, which is what excludes such a record
 * from a project-scoped aggregation — a record that cannot be attributed to a project must not be
 * counted in one.
 */
export const projectKeyOf = (workItemKey: string | undefined | null): string | null => {
  if (typeof workItemKey !== 'string') {
    return null;
  }
  const trimmed = workItemKey.trim();
  const separator = trimmed.lastIndexOf('-');
  if (separator <= 0) {
    return null;
  }
  const project = trimmed.slice(0, separator);
  return project.length === 0 ? null : project;
};

/** Grouping key for a work item: trimmed and upper-cased, since Jira keys are case-insensitive. */
const workItemGroup = (workItemKey: string | undefined): string | null => {
  if (typeof workItemKey !== 'string') {
    return null;
  }
  const trimmed = workItemKey.trim();
  return trimmed.length === 0 ? null : trimmed.toUpperCase();
};

/** Epoch milliseconds for an ISO instant, or null when it cannot be read. */
const instantMs = (instant: string | undefined | null): number | null => {
  if (typeof instant !== 'string' || instant.trim().length === 0) {
    return null;
  }
  const parsed = Date.parse(instant);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * The median of a multiset of numbers: the middle value, or the mean of the two middle values for
 * an even count. Null for an empty sample. Order-independent — the input is sorted here.
 */
export const median = (values: readonly number[]): number | null => {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  const upper = sorted[middle] as number;
  if (sorted.length % 2 === 1) {
    return upper;
  }
  const lower = sorted[middle - 1] as number;
  return (lower + upper) / 2;
};

/**
 * A dashboard-safe label for text taken off a record.
 *
 * `decidingRule` is written by the decision chain, so in practice it is one of a handful of
 * constants — but it is a `string` on a persisted document, and this module's output is rendered.
 * Running it through {@link sanitizeForLog} means a record that was hand-edited or restored from
 * a bad migration cannot put a secret-shaped value on the page.
 */
const safeLabel = (value: unknown): string => {
  if (typeof value !== 'string') {
    return UNKNOWN_BUCKET;
  }
  const sanitized = sanitizeForLog(value.trim());
  return typeof sanitized === 'string' && sanitized.length > 0 ? sanitized : UNKNOWN_BUCKET;
};

/* -------------------------------------------------------------------------- */
/* Record classification                                                      */
/* -------------------------------------------------------------------------- */

/** An in-scope record of kind `VERDICT` that carries its payload. */
const verdictOf = (record: DecisionRecord): Verdict | null =>
  record.kind === 'VERDICT' && record.verdict != null ? record.verdict : null;

/** ASK and BLOCK are the flagged actions: the change did not pass unremarked. */
const isFlagged = (action: VerdictActionBucket): boolean => action === 'ASK' || action === 'BLOCK';

/**
 * Whether a verdict record is a Preflight_Request (Req 17.4).
 *
 * The flag lives on the Verdict and is denormalized onto the record for indexing. Either one
 * being set marks the pre-review path: both are written by the same code, so disagreement means a
 * damaged record, and the pre-review reading is the one that cannot overstate enforcement.
 */
const isPreflight = (record: DecisionRecord, verdict: Verdict): boolean =>
  verdict.preflight === true || record.preflight === true;

/** Reason codes present on a verdict, deduplicated and restricted to known codes. */
const reasonCodesOf = (verdict: Verdict): Set<ReasonCode> => {
  const codes = new Set<ReasonCode>();
  if (!Array.isArray(verdict.reasonCodes)) {
    return codes;
  }
  for (const code of verdict.reasonCodes) {
    if ((REASON_CODES as readonly string[]).includes(code)) {
      codes.add(code);
    }
  }
  return codes;
};

/* -------------------------------------------------------------------------- */
/* Scope                                                                      */
/* -------------------------------------------------------------------------- */

/** A validated window, resolved once per aggregation. */
interface ResolvedScope {
  readonly projectKey: string | null;
  readonly fromMs: number | null;
  readonly toMs: number | null;
}

const resolveBound = (name: string, instant: string | undefined): number | null => {
  if (instant === undefined) {
    return null;
  }
  const ms = instantMs(instant);
  if (ms === null) {
    // Widening the window silently would report figures for a range nobody asked for.
    throw new TypeError(`MetricsScope.${name} is not an ISO-8601 instant: ${String(instant)}`);
  }
  return ms;
};

const resolveScope = (scope: MetricsScope): ResolvedScope => {
  const projectKey =
    typeof scope.projectKey === 'string' && scope.projectKey.trim().length > 0
      ? scope.projectKey.trim()
      : null;

  return {
    projectKey,
    fromMs: resolveBound('fromInstant', scope.fromInstant),
    toMs: resolveBound('toInstant', scope.toInstant),
  };
};

/**
 * Whether a record falls in scope: the right project, and inside `[fromInstant, toInstant)`.
 *
 * A record whose `createdAt` cannot be parsed is out of scope whenever a window is given — it
 * cannot be placed in one — and in scope when no window is given, where only the project matters.
 */
const inScope = (record: DecisionRecord, scope: ResolvedScope): boolean => {
  if (scope.projectKey !== null) {
    const project = projectKeyOf(record.workItemKey);
    if (project === null || project.toUpperCase() !== scope.projectKey.toUpperCase()) {
      return false;
    }
  }

  if (scope.fromMs === null && scope.toMs === null) {
    return true;
  }

  const created = instantMs(record.createdAt);
  if (created === null) {
    return false;
  }
  if (scope.fromMs !== null && created < scope.fromMs) {
    return false;
  }
  if (scope.toMs !== null && created >= scope.toMs) {
    return false;
  }
  return true;
};

/* -------------------------------------------------------------------------- */
/* Aggregation                                                                */
/* -------------------------------------------------------------------------- */

/** Per-work-item instants needed by the two sequence-sensitive figures. */
interface WorkItemTrack {
  /** Instants of in-scope ASK/BLOCK verdicts, for approval-latency pairing. */
  readonly flagged: number[];
  /** Instants of in-scope PREFLIGHT verdicts that were ASK or BLOCK (Req 19.3). */
  readonly preflightFlagged: number[];
  /** Instants of in-scope non-preflight ALLOW verdicts (Req 19.3). */
  readonly clearedOnChange: number[];
}

const newTrack = (): WorkItemTrack => ({
  flagged: [],
  preflightFlagged: [],
  clearedOnChange: [],
});

const trackFor = (tracks: Map<string, WorkItemTrack>, group: string): WorkItemTrack => {
  const existing = tracks.get(group);
  if (existing !== undefined) {
    return existing;
  }
  const created = newTrack();
  tracks.set(group, created);
  return created;
};

/** The greatest instant in `candidates` that is at or before `at`, or null when there is none. */
const latestAtOrBefore = (candidates: readonly number[], at: number): number | null => {
  let best: number | null = null;
  for (const candidate of candidates) {
    if (candidate <= at && (best === null || candidate > best)) {
      best = candidate;
    }
  }
  return best;
};

/**
 * Aggregates Decision_Records into the dashboard's figures (Req 19.1–19.4, 19.6).
 *
 * @param records The records the viewing user may read. Req 19.5 — only readable records — is the
 *   caller's responsibility: this function counts exactly what it is given.
 * @param scope Optional project key and `[fromInstant, toInstant)` window. Both bounds are
 *   injected instants; nothing here reads a clock.
 * @returns Figures for the in-scope records. An empty input, or a scope nothing falls into,
 *   yields zeroed counts, zeroed rates, and a null median rather than NaN or a missing field.
 * @throws TypeError when a window bound is not an ISO-8601 instant.
 *
 * The result does not depend on the order of `records`.
 */
export const aggregateMetrics = (
  records: readonly DecisionRecord[],
  scope: MetricsScope = {},
): DriftMetrics => {
  const resolved = resolveScope(scope);
  const safeRecords = Array.isArray(records) ? records : [];

  const scopeCounts = zeroCounts(SCOPE_BUCKETS);
  const kindCounts = zeroCounts(RECORD_KIND_BUCKETS);
  const actionCounts = zeroCounts(VERDICT_ACTION_BUCKETS);
  const authorshipCounts = zeroCounts(AUTHORSHIP_BUCKETS);
  const providerCounts = zeroCounts(COVERAGE_PROVIDER_BUCKETS);
  const contextCounts = zeroCounts(CONTEXT_BUCKETS);
  const phaseCounts = zeroCounts(PHASE_BUCKETS);
  const surfaceCounts = zeroCounts(SURFACE_BUCKETS);
  const scoreCounts = zeroCounts(SCORE_BUCKETS);
  const outcomeCounts = zeroCounts(APPROVAL_OUTCOME_BUCKETS);
  const reasonCounts = zeroCounts(REASON_CODES);
  const ruleCounts = new Map<string, number>();

  const driftedByAuthorship = zeroCounts(AUTHORSHIP_BUCKETS);
  const blockedByAuthorship = zeroCounts(AUTHORSHIP_BUCKETS);

  const tracks = new Map<string, WorkItemTrack>();
  /** Instants of in-scope approval outcomes, with the work item they belong to. */
  const outcomeInstants: { group: string | null; at: number | null }[] = [];

  let verdicts = 0;
  let verdictRecordsMissingPayload = 0;
  let approvalOutcomes = 0;
  let approvalRecordsMissingPayload = 0;

  for (const record of safeRecords) {
    // A null entry cannot be attributed to a project or a window, so it is out of scope rather
    // than skipped: `scopeFilter` has to account for every element of the input.
    if (record == null || !inScope(record, resolved)) {
      scopeCounts.OUT_OF_SCOPE += 1;
      continue;
    }
    scopeCounts.IN_SCOPE += 1;
    kindCounts[bucketOf(record.kind, DECISION_RECORD_KINDS)] += 1;

    const group = workItemGroup(record.workItemKey);
    const createdMs = instantMs(record.createdAt);

    const verdict = verdictOf(record);
    if (verdict !== null) {
      verdicts += 1;

      const action = bucketOf(verdict.action, VERDICT_ACTIONS);
      const authorship = bucketOf(verdict.authorshipType, AUTHORSHIP_TYPES);
      const flagged = isFlagged(action);
      const preflight = isPreflight(record, verdict);
      const codes = reasonCodesOf(verdict);

      actionCounts[action] += 1;
      authorshipCounts[authorship] += 1;
      providerCounts[bucketOf(verdict.coverageProvider, COVERAGE_PROVIDER_BUCKETS)] += 1;
      contextCounts[codes.has('PARTIAL_CONTEXT') ? 'PARTIAL' : 'COMPLETE'] += 1;
      phaseCounts[preflight ? 'PREFLIGHT' : 'POST_CHANGE'] += 1;
      surfaceCounts[bucketOf(verdict.surface, SURFACES)] += 1;
      scoreCounts[
        typeof verdict.driftScore === 'number' && Number.isFinite(verdict.driftScore)
          ? 'SCORED'
          : 'UNAVAILABLE'
      ] += 1;

      const rule = safeLabel(verdict.decidingRule);
      ruleCounts.set(rule, (ruleCounts.get(rule) ?? 0) + 1);

      for (const code of codes) {
        reasonCounts[code] += 1;
      }

      if (flagged) {
        driftedByAuthorship[authorship] += 1;
      }
      if (action === 'BLOCK') {
        blockedByAuthorship[authorship] += 1;
      }

      if (group !== null && createdMs !== null) {
        const track = trackFor(tracks, group);
        if (flagged) {
          track.flagged.push(createdMs);
          if (preflight) {
            track.preflightFlagged.push(createdMs);
          }
        }
        if (action === 'ALLOW' && !preflight) {
          track.clearedOnChange.push(createdMs);
        }
      }
      continue;
    }

    if (record.kind === 'VERDICT') {
      verdictRecordsMissingPayload += 1;
      continue;
    }

    if (record.kind === 'APPROVAL_OUTCOME') {
      if (record.approval == null) {
        approvalRecordsMissingPayload += 1;
        continue;
      }
      approvalOutcomes += 1;
      outcomeCounts[bucketOf(record.approval.outcome, ['APPROVED', 'REJECTED'] as const)] += 1;
      // The approver's own instant is the decision time; the record's is the fallback.
      outcomeInstants.push({ group, at: instantMs(record.approval.at) ?? createdMs });
    }
  }

  /* -- sequence-sensitive figures, computed from instants only -------------- */

  const latencies: number[] = [];
  let unpairedOutcomes = 0;
  for (const outcome of outcomeInstants) {
    const track = outcome.group === null ? undefined : tracks.get(outcome.group);
    const at = outcome.at;
    if (track === undefined || at === null) {
      unpairedOutcomes += 1;
      continue;
    }
    const verdictAt = latestAtOrBefore(track.flagged, at);
    if (verdictAt === null) {
      unpairedOutcomes += 1;
      continue;
    }
    latencies.push(at - verdictAt);
  }

  let caughtVerdicts = 0;
  let caughtWorkItems = 0;
  for (const track of tracks.values()) {
    if (track.preflightFlagged.length === 0 || track.clearedOnChange.length === 0) {
      continue;
    }
    const latestClearance = track.clearedOnChange.reduce((best, at) => (at > best ? at : best));
    const caught = track.preflightFlagged.filter((at) => at < latestClearance).length;
    if (caught > 0) {
      caughtVerdicts += caught;
      caughtWorkItems += 1;
    }
  }

  /* -- derived views -------------------------------------------------------- */

  const flaggedVerdicts = actionCounts.ASK + actionCounts.BLOCK;

  const authorshipSplit = {} as Record<AuthorshipBucket, AuthorshipMetrics>;
  for (const bucket of AUTHORSHIP_BUCKETS) {
    const total = authorshipCounts[bucket];
    authorshipSplit[bucket] = {
      verdicts: total,
      drifted: driftedByAuthorship[bucket],
      blocked: blockedByAuthorship[bucket],
      driftRate: share(driftedByAuthorship[bucket], total),
      blockRate: share(blockedByAuthorship[bucket], total),
    };
  }

  const ruleKeys = [...ruleCounts.keys()].sort((a, b) => a.localeCompare(b));
  const decidingRuleCounts: Record<string, number> = {};
  for (const key of ruleKeys) {
    decidingRuleCounts[key] = ruleCounts.get(key) ?? 0;
  }

  return {
    scope: { ...scope },
    totals: {
      inputRecords: safeRecords.length,
      scopedRecords: scopeCounts.IN_SCOPE,
      outOfScopeRecords: scopeCounts.OUT_OF_SCOPE,
      verdicts,
      verdictRecordsMissingPayload,
      approvalOutcomes,
      approvalRecordsMissingPayload,
    },

    scopeFilter: toPartition(SCOPE_BUCKETS, scopeCounts),
    recordKinds: toPartition(RECORD_KIND_BUCKETS, kindCounts),

    verdictActions: toPartition(VERDICT_ACTION_BUCKETS, actionCounts),
    authorship: toPartition(AUTHORSHIP_BUCKETS, authorshipCounts),
    coverageProviders: toPartition(COVERAGE_PROVIDER_BUCKETS, providerCounts),
    contextCompleteness: toPartition(CONTEXT_BUCKETS, contextCounts),
    phases: toPartition(PHASE_BUCKETS, phaseCounts),
    surfaces: toPartition(SURFACE_BUCKETS, surfaceCounts),
    scoreAvailability: toPartition(SCORE_BUCKETS, scoreCounts),
    decidingRules: toPartition(ruleKeys, decidingRuleCounts),

    approvalOutcomes: toPartition(APPROVAL_OUTCOME_BUCKETS, outcomeCounts),

    rates: {
      driftRate: share(flaggedVerdicts, verdicts),
      allowRate: share(actionCounts.ALLOW, verdicts),
      askRate: share(actionCounts.ASK, verdicts),
      blockRate: share(actionCounts.BLOCK, verdicts),
      partialContextShare: share(contextCounts.PARTIAL, verdicts),
      scoreUnavailableShare: share(scoreCounts.UNAVAILABLE, verdicts),
    },
    authorshipSplit,
    overrides: {
      approved: outcomeCounts.APPROVED,
      rejected: outcomeCounts.REJECTED,
      flaggedVerdicts,
      rate: share(outcomeCounts.APPROVED, flaggedVerdicts),
    },
    approvalLatency: {
      medianMs: median(latencies),
      sampleCount: latencies.length,
      unpairedOutcomes,
    },
    driftCaughtBeforeReview: {
      preflightVerdicts: caughtVerdicts,
      workItems: caughtWorkItems,
    },
    reasonCodes: reasonCounts,
    budget: {
      llmBudgetExhausted: reasonCounts.LLM_BUDGET_EXHAUSTED,
      llmDailyCap: reasonCounts.LLM_DAILY_CAP,
      coverageDeterministicFallback: reasonCounts.COVERAGE_DETERMINISTIC_FALLBACK,
      llmTimeout: reasonCounts.LLM_TIMEOUT,
      llmInvalidResponse: reasonCounts.LLM_INVALID_RESPONSE,
      decisionTimeout: reasonCounts.DECISION_TIMEOUT,
      engineError: reasonCounts.ENGINE_ERROR,
    },
  };
};

/**
 * Every dimension of `metrics` paired with the count its buckets must sum to (Req 19.6).
 *
 * This is the partition invariant in machine-readable form: the Property 22 test iterates it, and
 * so can a dashboard self-check. `reasonCodes` is deliberately absent — it is a multiset over
 * verdicts, not a partition of them.
 */
export const partitionChecks = (metrics: DriftMetrics): PartitionCheck[] => {
  const { totals } = metrics;

  return [
    { dimension: 'scopeFilter', partition: metrics.scopeFilter, expectedTotal: totals.inputRecords },
    {
      dimension: 'recordKinds',
      partition: metrics.recordKinds,
      expectedTotal: totals.scopedRecords,
    },
    {
      dimension: 'verdictActions',
      partition: metrics.verdictActions,
      expectedTotal: totals.verdicts,
    },
    { dimension: 'authorship', partition: metrics.authorship, expectedTotal: totals.verdicts },
    {
      dimension: 'coverageProviders',
      partition: metrics.coverageProviders,
      expectedTotal: totals.verdicts,
    },
    {
      dimension: 'contextCompleteness',
      partition: metrics.contextCompleteness,
      expectedTotal: totals.verdicts,
    },
    { dimension: 'phases', partition: metrics.phases, expectedTotal: totals.verdicts },
    { dimension: 'surfaces', partition: metrics.surfaces, expectedTotal: totals.verdicts },
    {
      dimension: 'scoreAvailability',
      partition: metrics.scoreAvailability,
      expectedTotal: totals.verdicts,
    },
    {
      dimension: 'decidingRules',
      partition: metrics.decidingRules,
      expectedTotal: totals.verdicts,
    },
    {
      dimension: 'approvalOutcomes',
      partition: metrics.approvalOutcomes,
      expectedTotal: totals.approvalOutcomes,
    },
  ];
};
