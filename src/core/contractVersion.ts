/**
 * The version decision for an Intent_Contract (Req 2.1, 2.3, 2.4).
 *
 * Assembly and versioning are separate questions. {@link ./contractHash} answers *what does this
 * contract say* by projecting a contract onto its content and hashing it. This module answers the
 * only question left: given the version already stored for a work item and a freshly assembled
 * one, does the new assembly become version *n + 1*, or is it the stored version all over again?
 *
 * The rule is the design's `assembleVersion`, minus the storage:
 *
 * - content identical to the stored latest → hand the stored version back, create nothing
 *   (Req 2.3);
 * - otherwise → `latest.version + 1`, or version 1 when nothing is stored yet, stamped with the
 *   hash of its own content (Req 2.1) and, on a human amend, with the amending user (Req 2.4).
 *
 * Keeping this a pure decision rather than a storage routine matters for two reasons. It is the
 * whole of the versioning logic in one testable place — `IntentContractBuilder.getOrAssemble`
 * consults it and then either stores the returned contract or returns the stored one it already
 * had. And it is what makes immutability (Req 2.2) structural: this module never rewrites a
 * stored version, it only ever decides between reusing one and describing a new one.
 *
 * ## Why re-assembly is usually free
 *
 * Assembly reads Jira, Confluence, and the Teamwork Graph, so every assembly carries a fresh
 * `assembledAt` and fresh per-source `retrievedAt` instants, and upstream is free to return
 * sources, criteria, and areas in a different order each time. None of that is content, so none of
 * it reaches the hash, so none of it mints a version. Without that projection, a work item polled
 * every few minutes would accumulate a version per poll and every Verdict would cite a different
 * contract version for an unchanged mandate.
 *
 * ## An amend with identical content records nothing
 *
 * `amendedBy` is outside the hash (see {@link ./contractHash}), so a human refresh that changes
 * nothing takes the reuse branch and the amending user is *not* recorded: Req 2.3 wins over
 * Req 2.4, because there is no new version to record them on. This is deliberate — the
 * alternative is a version whose only difference from its predecessor is the name of the person
 * who pressed refresh, which defeats the dedup that Req 2.3 asks for. A caller that wants to tell
 * the user "nothing has changed since v3" branches on `created === false`.
 *
 * The module is pure: no clock, no randomness, no platform imports (Req 8.5, 8.7). The instants a
 * contract carries are supplied by its assembler.
 */

import { contentHash } from './contractHash';
import type { AccountId, IntentContract } from './types';

/** The version number of a work item's first stored contract (Req 2.1). */
export const FIRST_VERSION = 1;

/**
 * What to do with a freshly assembled contract.
 *
 * `contract` is the version the caller should return to the user either way: the stored latest
 * when `created` is false, or the new version to store immutably when it is true. Its
 * `contentHash` always agrees with its own content, so the hash a Verdict cites (and the coverage
 * cache keys off, Req 6.6) is trustworthy whichever branch produced it.
 */
export interface VersionDecision {
  /** True when `contract` is a new version that the caller must store (Req 2.1, 2.2). */
  readonly created: boolean;
  /** The version in force: the reused stored one, or the new one to store. */
  readonly contract: IntentContract;
  /** `contentHash(contract)` — equal to `contract.contentHash`. */
  readonly contentHash: string;
  /** The stored latest's version number, or null when this is the work item's first contract. */
  readonly previousVersion: number | null;
}

/**
 * The next version number after `previous`.
 *
 * Monotonicity (Req 2.1) is enforced here rather than assumed: a stored version number that is
 * absent, non-finite, fractional, or non-positive still yields a number strictly greater than it
 * and at least {@link FIRST_VERSION}, so a damaged counter cannot produce a version that collides
 * with or precedes one already stored.
 */
const nextVersionNumber = (previous: number | null): number => {
  if (previous === null || !Number.isFinite(previous)) {
    return FIRST_VERSION;
  }
  return Math.max(Math.trunc(previous), FIRST_VERSION - 1) + 1;
};

/** An account id with surrounding whitespace removed; blank or absent reads as "no amender". */
const normalizeAmender = (amendedBy: AccountId | null | undefined): AccountId | undefined => {
  if (typeof amendedBy !== 'string') {
    return undefined;
  }
  const trimmed = amendedBy.trim();
  return trimmed.length === 0 ? undefined : trimmed;
};

/**
 * Decides whether `assembled` reuses the stored `latest` or becomes the next version
 * (Req 2.1, 2.3, 2.4).
 *
 * @param latest The work item's latest stored contract, or null/undefined when it has none.
 * @param assembled A freshly assembled contract. Its `version` and `contentHash` fields are
 *   treated as placeholders and restamped; its own `amendedBy` is ignored in favour of the
 *   `amendedBy` argument, so an app-assembled version cannot inherit the name of whoever amended
 *   an earlier one.
 * @param amendedBy The human who requested this amendment, for the human refresh/amend path
 *   (Req 2.4). Omitted for an app-initiated assembly. Recorded only on a version that is actually
 *   created — see this module's header.
 * @throws TypeError when `latest` belongs to a different work item: version numbers are monotonic
 *   *per work item*, so counting off another item's lineage would hand out a colliding version.
 */
export const nextVersion = (
  latest: IntentContract | null | undefined,
  assembled: IntentContract,
  amendedBy?: AccountId | null,
): VersionDecision => {
  const hash = contentHash(assembled);

  if (latest != null) {
    if (latest.workItemKey !== assembled.workItemKey) {
      throw new TypeError(
        `Intent_Contract version lineage mismatch: latest belongs to ${latest.workItemKey}, ` +
          `assembled to ${assembled.workItemKey}`,
      );
    }

    // Reuse needs both the content to match and the stored stamp to be honest about it. A stored
    // version whose `contentHash` disagrees with its own content is not handed back: it would go
    // on to be cited by Verdicts and used as a coverage cache key under a hash that describes
    // something else. Appending a correctly stamped version costs one version, once.
    if (latest.contentHash === hash && contentHash(latest) === hash) {
      return {
        created: false,
        contract: latest,
        contentHash: hash,
        previousVersion: latest.version,
      };
    }
  }

  const previousVersion = latest == null ? null : latest.version;
  const amender = normalizeAmender(amendedBy);
  const { amendedBy: _ignored, ...content } = assembled;

  return {
    created: true,
    contract: {
      ...content,
      version: nextVersionNumber(previousVersion),
      contentHash: hash,
      ...(amender === undefined ? {} : { amendedBy: amender }),
    },
    contentHash: hash,
    previousVersion,
  };
};
