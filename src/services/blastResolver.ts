/**
 * Blast-radius resolution (Req 7.1, 7.3, 7.4).
 *
 * One job, and it is assembly: ask the Teamwork Graph who owns the areas this change touched and
 * what depends on the Work_Item, then hand both answers to the pure Blast_Radius component as a
 * single {@link BlastRadiusResolution}. The service owns the two reads and the honesty of the
 * report; it owns no arithmetic and no exclusion rule.
 *
 * ## What belongs here and what does not
 *
 * `src/core/scoring/blast.ts` already de-duplicates the rows, drops the contract's own owning
 * team, computes the saturating score, and returns `EXCLUDED` / `BLAST_RADIUS_UNAVAILABLE` when
 * both categories came back unanswered (Req 7.2, 7.4). None of that is repeated here. This module
 * decides only three things the core cannot:
 *
 * 1. **Which areas to ask ownership about.** Req 7.1 says "the changed areas", so the areas are
 *    derived from the Change_Set's `changedPaths` — the evidence of what the change actually
 *    touched — and not from the contract's Declared_Areas, which describe what the work item was
 *    *authorized* to touch. Counting the owner of an authorized-but-untouched component as
 *    impacted would inflate reach with areas the change never reached.
 * 2. **Which Work_Item to ask dependents of.** TWG needs an ARI; a `ChangeSet` carries only a
 *    work-item key. The ARI is read off the contract's own `WORK_ITEM` Intent_Source, whose `ref`
 *    is an ARI or a URL (Req 1.3). No ARI means the question cannot be asked.
 * 3. **How an unaskable question reads.** See below — this is the one subtle part.
 *
 * ## Graceful degradation (Req 3.2, 7.4)
 *
 * TWG trouble never blocks a verdict. Every failure mode lands on a `POSSIBLY_OMITTED` entry with
 * an {@link OmissionReason} and an empty-or-partial row list, which the component reads as a
 * narrower score or a clean exclusion. Nothing here throws, including a resolver dependency that
 * throws at us.
 *
 * Two rules carry the weight:
 *
 * - **A `PARTIAL` read still contributes its rows.** The adapter returns rows *and* a
 *   `POSSIBLY_OMITTED` entry when it read some pages and not others; both are passed straight
 *   through. Rows can only widen blast radius, never narrow it, so partial data is safe to score
 *   on, while the entry is what stops a caller reading the list as complete.
 * - **A question we could not ask is never reported as `EMPTY`.** No changed paths, or no
 *   Work_Item ARI, means the app could not see the reach — not that there is none. `EMPTY` would
 *   contribute a genuine zero to the score, which is a soft push towards ALLOW on the back of
 *   missing input; `POSSIBLY_OMITTED` / `TRANSIENT_ERROR` ({@link UNANSWERED}) instead lets the
 *   component drop the category and renormalize (Req 3.2, 8.1). This is why the empty-area case
 *   is answered here rather than delegated to `TwgClient.teamOwnership`, which reads an empty area
 *   list as a genuine `EMPTY` — the right reading for the contract builder asking about
 *   *declared* areas, the wrong one for a change whose file list nobody could see.
 *
 * ## Deadline (Req 11.1)
 *
 * The two reads run concurrently under the caller's deadline rather than one after the other, so
 * the pair costs one wall-clock budget instead of two and a slow ownership traversal cannot eat
 * the dependency read's time. Neither can overrun: `TwgClient` clamps every attempt to
 * `min(callTimeoutMs, deadline.remainingMs())` and ends pagination on an expired deadline. An
 * already-spent budget skips both calls — starting a traversal that cannot finish would only push
 * the request past its budget, and it spends the customer's Rovo credits for nothing.
 *
 * ## Logs (Req 22.4)
 *
 * Categories only: counts, outcomes, completeness states, and the actor's account id. ARIs,
 * titles, and paths stay out of the log line, and everything that does reach it passes through
 * {@link sanitizeForLog}.
 */

import { normalizePaths } from '../core/changeSet';
import type { Deadline } from '../core/deadline';
import { sanitizeForLog } from '../core/redact';
import type {
  BlastRadiusResolution,
  BlastResolver,
  ImpactedDependent,
  ImpactedTeam,
} from '../core/scoring/blast';
import type {
  Actor,
  ChangeSet,
  CompletenessEntry,
  DeclaredArea,
  IntentContract,
  OmissionReason,
} from '../core/types';
import type { TwgClassification, TwgClient, TwgOutcome } from '../adapters/twg/twgClient';

/* -------------------------------------------------------------------------- */
/* Completeness entries                                                       */
/* -------------------------------------------------------------------------- */

/**
 * How a category reads when the app could not answer it: a question that was not asked, a read
 * that failed, or a row list known to be incomplete.
 *
 * `TRANSIENT_ERROR` is the catch-all of the `OmissionReason` vocabulary — the two specific
 * reasons, `MISSING_SCOPE` and `NO_PERMISSION`, can only be told apart from an upstream error
 * body, which happens inside `TwgClient` and reaches us already classified on its entry.
 */
export const UNANSWERED: CompletenessEntry = Object.freeze({
  state: 'POSSIBLY_OMITTED',
  reason: 'TRANSIENT_ERROR' satisfies OmissionReason,
});

/** A defensive copy of an adapter's entry; an absent or unusable one reads as unanswered. */
const entryOf = (entry: CompletenessEntry | null | undefined): CompletenessEntry =>
  entry == null ? UNANSWERED : { state: entry.state, reason: entry.reason ?? null };

/** True when the category gave an answer, complete or not; `POSSIBLY_OMITTED` is not one. */
const omitted = (entry: CompletenessEntry): boolean => entry.state === 'POSSIBLY_OMITTED';

/* -------------------------------------------------------------------------- */
/* Deriving the question                                                      */
/* -------------------------------------------------------------------------- */

/** A trimmed, non-empty string, or `null`. */
const text = (value: unknown): string | null => {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : null;
};

/**
 * Most changed areas sent in one ownership read.
 *
 * A thousand-path refactor would otherwise put a thousand strings into one GraphQL variables
 * payload, which is slower and likelier to be rejected than it is useful: beyond a point every
 * extra path is a path whose owner some earlier path already found. The cap is well above any
 * realistic review — and when it does bite, the ownership category is reported
 * `POSSIBLY_OMITTED` rather than complete, because the app knowingly did not ask about
 * everything.
 */
export const MAX_OWNERSHIP_AREAS = 200;

/** `sourceRef` for an area derived from the change itself rather than from an Intent_Source. */
export const CHANGE_SET_AREA_SOURCE = 'CHANGE_SET';

/** The areas of one ownership read, and whether the cap dropped any of them. */
export interface OwnershipAreas {
  readonly areas: DeclaredArea[];
  /** True when {@link MAX_OWNERSHIP_AREAS} dropped paths from the question. */
  readonly truncated: boolean;
}

/**
 * The changed areas of a Change_Set, as `PATH_GLOB` areas (Req 7.1).
 *
 * Paths go through `normalizePaths`, so they arrive deduplicated and sorted: the same change
 * produces the same question whatever order its paths were listed in (Req 8.5, 8.7). An empty
 * result means the change exposed no file list, which {@link createBlastResolver} reports as
 * unanswered rather than as an absence of owners.
 */
export const deriveOwnershipAreas = (
  changeSet: ChangeSet | null | undefined,
  limit: number = MAX_OWNERSHIP_AREAS,
): OwnershipAreas => {
  const paths = normalizePaths(changeSet?.changedPaths);
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : MAX_OWNERSHIP_AREAS;
  const sourceRef = text(changeSet?.changeSetHash) ?? CHANGE_SET_AREA_SOURCE;

  return {
    areas: paths.slice(0, cap).map((value) => ({
      kind: 'PATH_GLOB',
      value,
      sourceRef,
    })),
    truncated: paths.length > cap,
  };
};

/** An ARI, loosely: the scheme prefix and no whitespace. A URL `ref` fails this on purpose. */
const ARI_PATTERN = /^ari:\S*$/i;

/**
 * The Work_Item's ARI, read off the contract's own `WORK_ITEM` Intent_Source, or `null`.
 *
 * An `IntentSource.ref` is "an ARI or a URL" (Req 1.3). Only the ARI form can be handed to the
 * dependents traversal, so a URL-only source reads the same as no source at all: the dependency
 * question cannot be asked.
 */
export const workItemAriOf = (contract: IntentContract | null | undefined): string | null => {
  for (const source of contract?.intentSources ?? []) {
    if (source?.category !== 'WORK_ITEM') {
      continue;
    }

    const ref = text(source.ref);

    if (ref !== null && ARI_PATTERN.test(ref)) {
      return ref;
    }
  }

  return null;
};

/* -------------------------------------------------------------------------- */
/* Dependencies                                                               */
/* -------------------------------------------------------------------------- */

/** Where this module's categorical diagnostics go. */
export interface BlastResolverLogger {
  debug(message: string, payload: unknown): void;
  warn(message: string, payload: unknown): void;
}

const defaultLogger: BlastResolverLogger = {
  debug: (message, payload) => console.debug(message, payload),
  warn: (message, payload) => console.warn(message, payload),
};

export interface BlastResolverDeps {
  /** The only platform boundary this service touches. Reads run as the requesting user. */
  readonly twg: TwgClient;
  readonly logger?: BlastResolverLogger;
}

export interface BlastResolverOptions {
  /** Cap on areas per ownership read. Defaults to {@link MAX_OWNERSHIP_AREAS}. */
  readonly maxOwnershipAreas: number;
}

export const DEFAULT_BLAST_RESOLVER_OPTIONS: BlastResolverOptions = Object.freeze({
  maxOwnershipAreas: MAX_OWNERSHIP_AREAS,
});

/* -------------------------------------------------------------------------- */
/* One side of the resolution                                                 */
/* -------------------------------------------------------------------------- */

/** Why a category was never put to the graph. Logged; never returned. */
const NOT_ASKED = 'NOT_ASKED';
/** The dependency threw at us. Logged as a category; its message is not read. */
const THREW = 'THREW';

/** What one of the two reads produced. */
interface SideRead<T> {
  readonly rows: T[];
  readonly entry: CompletenessEntry;
  /** Categorical outcome for the log line. */
  readonly outcome: TwgOutcome | typeof NOT_ASKED | typeof THREW;
}

/** A category the app could not ask about, or could not read. */
const unanswered = <T>(outcome: SideRead<T>['outcome']): SideRead<T> => ({
  rows: [],
  entry: UNANSWERED,
  outcome,
});

/**
 * Runs one classified read, converting a thrown dependency into an unanswered category.
 *
 * `TwgClient` is documented not to throw for a graph-side problem, so this catch is for the
 * cases the contract does not cover: a stub, a future transport, a bug. A component that
 * converts its own failures into a reportable state is the pattern (design, "Component
 * degradation"); so is a service that converts its dependencies'.
 */
const read = async <T>(
  run: () => Promise<TwgClassification<T>>,
): Promise<SideRead<T>> => {
  let classification: TwgClassification<T> | null | undefined;

  try {
    classification = await run();
  } catch {
    // No message, no stack: an upstream error string can carry a credential (Req 22.4, 22.5).
    return unanswered(THREW);
  }

  if (classification == null) {
    return unanswered(THREW);
  }

  return {
    // Rows stand even on a POSSIBLY_OMITTED entry: a PARTIAL read's findings are real, and reach
    // that was found can only widen the radius.
    rows: [...(classification.rows ?? [])],
    entry: entryOf(classification.entry),
    outcome: classification.outcome ?? THREW,
  };
};

/* -------------------------------------------------------------------------- */
/* The service                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Builds the {@link BlastResolver} the Blast_Radius component is constructed over.
 *
 * Returns a resolution in every case, including an expired deadline, an unavailable graph, and a
 * client that throws. The component decides what the resolution means (Req 7.4).
 */
export const createBlastResolver = (
  deps: BlastResolverDeps,
  overrides: Partial<BlastResolverOptions> = {},
): BlastResolver => {
  const { twg } = deps;
  const logger = deps.logger ?? defaultLogger;
  const options: BlastResolverOptions = { ...DEFAULT_BLAST_RESOLVER_OPTIONS, ...overrides };

  /** Teams owning the changed areas: the `TEAM_OWNERSHIP` category (Req 7.1). */
  const readOwnership = async (
    { areas, truncated }: OwnershipAreas,
    actor: Actor,
    deadline: Deadline,
  ): Promise<SideRead<ImpactedTeam>> => {
    if (areas.length === 0) {
      // Nothing to ask about is not an answer of "no other team owns any of this".
      return unanswered(NOT_ASKED);
    }

    const side = await read(() => twg.teamOwnership(areas, actor, deadline));

    // A complete-looking read of an incomplete question is still incomplete. The rows stay.
    return truncated && !omitted(side.entry) ? { ...side, entry: UNANSWERED } : side;
  };

  /** Work items and services depending on the Work_Item: the `DEPENDENCIES` category (Req 7.1). */
  const readDependents = async (
    workItemAri: string | null,
    actor: Actor,
    deadline: Deadline,
  ): Promise<SideRead<ImpactedDependent>> => {
    if (workItemAri === null) {
      // `TwgClient.dependents` would refuse a blank ARI to the same POSSIBLY_OMITTED reading;
      // answering here keeps the refusal out of the adapter's log and off the graph.
      return unanswered(NOT_ASKED);
    }

    return read(() => twg.dependents(workItemAri, actor, deadline));
  };

  return {
    resolve: async (contract, changeSet, deadline, actor): Promise<BlastRadiusResolution> => {
      const startedAtMs = deadline.elapsedMs();
      const ownershipAreas = deriveOwnershipAreas(changeSet, options.maxOwnershipAreas);
      const workItemAri = workItemAriOf(contract);

      const spent = deadline.expired();

      // One budget, two reads, run together. Serializing them would make the slower one's cost
      // the faster one's problem (Req 11.1).
      const [ownership, dependencies] = spent
        ? [unanswered<ImpactedTeam>(NOT_ASKED), unanswered<ImpactedDependent>(NOT_ASKED)]
        : await Promise.all([
            readOwnership(ownershipAreas, actor, deadline),
            readDependents(workItemAri, actor, deadline),
          ]);

      const payload = sanitizeForLog({
        workItemKey: contract?.workItemKey,
        accountId: actor.accountId,
        origin: actor.origin,
        budgetSpent: spent,
        areaCount: ownershipAreas.areas.length,
        areasTruncated: ownershipAreas.truncated,
        workItemAriKnown: workItemAri !== null,
        ownership: {
          outcome: ownership.outcome,
          state: ownership.entry.state,
          reason: ownership.entry.reason,
          rows: ownership.rows.length,
        },
        dependencies: {
          outcome: dependencies.outcome,
          state: dependencies.entry.state,
          reason: dependencies.entry.reason,
          rows: dependencies.rows.length,
        },
        elapsedMs: Math.max(0, deadline.elapsedMs() - startedAtMs),
      });

      if (omitted(ownership.entry) || omitted(dependencies.entry)) {
        logger.warn('blast.resolve.incomplete', payload);
      } else {
        logger.debug('blast.resolve', payload);
      }

      return {
        impactedTeams: ownership.rows,
        dependents: dependencies.rows,
        ownership: ownership.entry,
        dependencies: dependencies.entry,
      };
    },
  };
};
