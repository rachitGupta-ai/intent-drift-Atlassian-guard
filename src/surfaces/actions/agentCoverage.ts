/**
 * How an agent-supplied assessment would be combined, if one were ever accepted (Req 8.4, 17.2).
 *
 * No action accepts one today, and that is deliberate: coverage is always computed inside the
 * app, and the three fields `score_change_drift` declares leave a caller no way to grade its own
 * change (see `inputs.ts`). The design still fixes the rule for any future path, because the rule
 * is the guarantee:
 *
 * > If a future path accepts agent-supplied assessments, they are combined as
 * > `max(appScore, agentScore)` and recorded separately, so they can only raise the Drift_Score,
 * > never lower it.
 *
 * `max` is the whole of it. {@link combineAgentCoverage} is total and monotone in the app's own
 * score — `combine(app, anything) >= app` for every app score in [0, 1] — so there is no agent
 * input, including a hostile one, that moves a Verdict toward ALLOW through this function
 * (Property 30).
 *
 * Two smaller decisions follow from the same reasoning:
 *
 * - **An unusable agent score contributes nothing.** `NaN`, a string, `null`, a negative number:
 *   each reads as "no assessment", which leaves the app's score standing. Clamping a hostile
 *   `-1` to 0 rather than refusing it is the same answer by a shorter route.
 * - **An absent app score is not replaced by the agent's.** When the app could not score at all,
 *   the Drift_Score stays `UNAVAILABLE` and the chain answers `SCORE_UNAVAILABLE` / ASK. Letting
 *   an agent's number stand in would be the one thing this module exists to prevent: an agent
 *   grading itself. The claim is still recorded, separately and visibly, by
 *   {@link recordAgentCoverage}.
 */

import type { DriftScoreValue } from '../../core/types';

/** A Component_Score is a value in [0, 1]; anything outside is read as the nearest bound. */
const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** A finite number in [0, 1], or `null` when the input is not a usable score. */
export const usableScore = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? clamp01(value) : null;

/**
 * The combined coverage score: `max(appScore, agentScore)` (Req 8.4).
 *
 * @param appScore the score the app computed, in [0, 1].
 * @param agentScore the agent's claim. Anything that is not a finite number contributes nothing.
 * @returns a value in [0, 1] that is never below `clamp01(appScore)`.
 */
export const combineAgentCoverage = (appScore: number, agentScore: unknown): number => {
  const app = usableScore(appScore) ?? 0;
  const agent = usableScore(agentScore);

  return agent === null ? app : Math.max(app, agent);
};

/**
 * The same rule over a Drift_Score, which may be `UNAVAILABLE` (Req 8.2).
 *
 * `UNAVAILABLE` is preserved rather than filled in: see the module header.
 */
export const combineAgentDriftScore = (
  appScore: DriftScoreValue,
  agentScore: unknown,
): DriftScoreValue =>
  appScore === 'UNAVAILABLE' ? 'UNAVAILABLE' : combineAgentCoverage(appScore, agentScore);

/**
 * An agent-supplied assessment as it would be recorded on a Verdict: separately, next to the
 * app's own score, never in place of it (Req 8.4, 18.2).
 */
export interface AgentCoverageAssessment {
  /** What the app computed, unchanged. */
  readonly appScore: DriftScoreValue;
  /** What the agent claimed, clamped; `null` when it supplied nothing usable. */
  readonly agentScore: number | null;
  /** `max(appScore, agentScore)`, or `UNAVAILABLE` when the app had no score. */
  readonly combined: DriftScoreValue;
  /** True when the agent's claim raised the score. It can never lower it. */
  readonly raisedByAgent: boolean;
}

/** Builds the separately-recorded assessment (Req 8.4). */
export const recordAgentCoverage = (
  appScore: DriftScoreValue,
  agentScore: unknown,
): AgentCoverageAssessment => {
  const combined = combineAgentDriftScore(appScore, agentScore);
  const app = appScore === 'UNAVAILABLE' ? null : usableScore(appScore);

  return {
    appScore,
    agentScore: usableScore(agentScore),
    combined,
    raisedByAgent: app !== null && combined !== 'UNAVAILABLE' && combined > app,
  };
};

/**
 * What every action records today: no agent-supplied assessment, because none is accepted.
 *
 * Carried on the response so the absence is explicit rather than inferred — an MCP client reading
 * `agentSuppliedCoverage: null` can see that the app graded the change itself (Req 8.4, 17.2).
 */
export const NO_AGENT_COVERAGE = null;
