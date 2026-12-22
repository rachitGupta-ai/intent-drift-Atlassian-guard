/**
 * The Authorship_Risk_Adjuster: the one step in scoring that can only tighten (Req 8.3, 8.4).
 *
 * An agent that edits a CI pipeline, bumps a dependency manifest, touches authentication code, or
 * deletes a test has done something a reviewer would want to look at even when the change sits
 * neatly inside its Declared_Areas and addresses every Acceptance_Criterion. The three scoring
 * components measure how far a change strayed from its stated intent; they say nothing about who
 * made it or what it touched on the way. This module adds that second reading as a post-pass over
 * the composite score: for AGENT and MIXED Change_Sets carrying Agent_Risk_Markers, the score
 * rises by the configured uplift per marker, capped at 1.0 (Req 8.3).
 *
 * ## One direction only
 *
 * The adjusted score is never below the pre-adjustment score, for every Change_Set (Req 8.4). That
 * invariant is what lets the rest of the system trust the adjuster: a client-declared
 * Authorship_Type (Req 17.2), a marker table that errs towards flagging, or a misconfigured uplift
 * can all make a verdict stricter and none of them can make it looser. The code earns the
 * invariant structurally rather than by assertion — the only arithmetic is adding a non-negative
 * quantity, and the cap is a `min` against 1.0, which cannot drop below an in-range input.
 *
 * ## What it does not decide
 *
 * Marker *detection* belongs to {@link ../changeSet.detectRiskMarkers}, which reads normalized
 * paths and the diff summary. This module decides only whether detected markers cost anything, and
 * markers are reported either way: a human-authored set carrying `CICD_CONFIG` lists that marker on
 * its Verdict at an unchanged score, because the evidence is worth showing even when it changes
 * nothing. Agent *containment* (an ALLOW floored to ASK when no human is accountable, Req 10.7) is
 * a decision-chain rule, not a score adjustment, and lives in the decision engine.
 *
 * Pure and deterministic: markers come back in `AGENT_RISK_MARKERS` declaration order, the uplift
 * is read from the Drift_Configuration in force, and the same inputs always produce the same score
 * (Req 8.5, 8.7).
 */

import { detectRiskMarkers, type ChangeSetDraft } from '../changeSet';
import type {
  AgentRiskMarker,
  AuthorshipType,
  ChangeSet,
  DriftConfiguration,
  DriftScoreValue,
} from '../types';

/* -------------------------------------------------------------------------- */
/* Contract                                                                   */
/* -------------------------------------------------------------------------- */

/** What the adjuster returns: the possibly-raised score, plus the markers it read. */
export interface AuthorshipRiskAdjustment {
  /** `min(1, base + uplift × markers)` for an uplifted set; the unchanged base otherwise. */
  score: number;
  /**
   * Every Agent_Risk_Marker detected on the Change_Set, in declaration order — reported for
   * HUMAN sets too, where they cost nothing (Req 8.3).
   */
  markers: AgentRiskMarker[];
}

/**
 * The adjuster the Drift_Scorer applies to the renormalized composite score (Req 8.3, 8.4).
 *
 * An interface rather than a bare function because the scorer holds it as a collaborator in the
 * design's pseudocode; {@link authorshipRiskAdjuster} is the only implementation, and
 * {@link adjustAuthorshipRisk} is the same logic as a free function for direct callers.
 */
export interface AuthorshipRiskAdjuster {
  /** Returns a score `>= base` and `<= 1`, for every Change_Set (Req 8.4). */
  adjust(base: number, cs: ChangeSet, cfg: DriftConfiguration): AuthorshipRiskAdjustment;
}

/* -------------------------------------------------------------------------- */
/* Input sanitization                                                         */
/* -------------------------------------------------------------------------- */

/**
 * True when an Authorship_Type carries the risk uplift: AGENT and MIXED do, HUMAN does not
 * (Req 8.3).
 *
 * `MIXED` is treated exactly like `AGENT` here. A change an agent and a human wrote together still
 * contains agent-authored edits, and the marker is about what was touched rather than how much of
 * it a human typed.
 *
 * An absent or unrecognized type — reachable only from an unnormalized draft, a damaged record, or
 * an untyped boundary — reads as agent-authored, the same convention
 * {@link ../changeSet.normalize} uses. Guessing wrong that way costs an unnecessary uplift;
 * guessing wrong the other way would silently drop one, and no defect in this module is allowed to
 * loosen a verdict (Req 11.5).
 */
export const takesAuthorshipUplift = (authorshipType: AuthorshipType | undefined): boolean =>
  authorshipType !== 'HUMAN';

/**
 * The configured per-marker uplift, floored at 0.
 *
 * Configuration validation already rejects a negative `authorshipUpliftPerMarker`
 * (see {@link ../config.validateConfiguration}), so this only matters for a configuration that
 * reached the scorer without passing validation. Reading an unusable value as "no uplift" keeps the
 * never-lowers invariant (Req 8.4) intact instead of letting a bad configuration subtract from a
 * score.
 */
const upliftPerMarker = (cfg: DriftConfiguration): number => {
  const configured = cfg.authorshipUpliftPerMarker;
  return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
    ? configured
    : 0;
};

/**
 * The base score as a usable number in [0, 1].
 *
 * A composite Drift_Score is already bounded (Req 8.6), so this is defence against an upstream
 * defect rather than an expected path. A value outside the range is not a score: it is clamped
 * into range before the uplift, which is why Req 8.4's never-lowers statement is made over
 * in-range inputs. A non-finite value is read as 1.0 — the most restrictive score — because the
 * fail-safe rules ask a broken computation to tighten rather than to pass a `NaN` down the chain
 * and have the threshold map compare it to nothing (Req 11.5).
 */
const sanitizeBase = (base: number): number => {
  if (typeof base !== 'number' || Number.isNaN(base)) {
    return 1;
  }
  return Math.min(1, Math.max(0, base));
};

/* -------------------------------------------------------------------------- */
/* Adjustment                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Raises `base` by the configured uplift for each Agent_Risk_Marker on an AGENT/MIXED
 * Change_Set, capped at 1.0; leaves it unchanged otherwise (Req 8.3, 8.4).
 *
 * Three ways the score comes back untouched, all of them ordinary: the set is HUMAN-authored, it
 * carries no markers, or the installation configured a zero uplift. In all three the markers are
 * still reported, so the panel can show what the change touched alongside a score that did not
 * move.
 *
 * Accepts a {@link ChangeSetDraft} so an unnormalized draft can be scored directly; a normalized
 * {@link ChangeSet} satisfies it as-is. Marker detection normalizes the paths it reads, so a draft
 * and its normalized form produce the same markers and the same score.
 */
export const adjustAuthorshipRisk = (
  base: number,
  cs: ChangeSetDraft,
  cfg: DriftConfiguration,
): AuthorshipRiskAdjustment => {
  const markers = detectRiskMarkers(cs);
  const score = sanitizeBase(base);

  if (!takesAuthorshipUplift(cs.authorshipType) || markers.length === 0) {
    return { score, markers };
  }

  // Non-negative addend, capped by `min`: the result cannot fall below `score` (Req 8.4) and
  // cannot exceed 1 (Req 8.6).
  return { score: Math.min(1, score + upliftPerMarker(cfg) * markers.length), markers };
};

/**
 * The same adjustment over a {@link DriftScoreValue}, for the Drift_Scorer's composite result.
 *
 * `UNAVAILABLE` — every component excluded (Req 8.2) — passes through: there is no number to
 * raise, and the decision chain already reads an unavailable score as ASK with `SCORE_UNAVAILABLE`
 * (Req 11.3), which is at least as restrictive as any uplift could make it. Markers are still
 * detected and returned so the Verdict can name them.
 */
export const adjustDriftScore = (
  base: DriftScoreValue,
  cs: ChangeSetDraft,
  cfg: DriftConfiguration,
): { score: DriftScoreValue; markers: AgentRiskMarker[] } =>
  base === 'UNAVAILABLE'
    ? { score: 'UNAVAILABLE', markers: detectRiskMarkers(cs) }
    : adjustAuthorshipRisk(base, cs, cfg);

/** The {@link AuthorshipRiskAdjuster} the Drift_Scorer uses. Stateless, so a singleton. */
export const authorshipRiskAdjuster: AuthorshipRiskAdjuster = Object.freeze({
  adjust: (base: number, cs: ChangeSet, cfg: DriftConfiguration): AuthorshipRiskAdjustment =>
    adjustAuthorshipRisk(base, cs, cfg),
});
