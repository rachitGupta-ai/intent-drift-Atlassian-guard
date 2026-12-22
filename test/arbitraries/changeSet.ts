/**
 * Arbitraries for the Change_Set and its parts (Req 4, 8.3).
 *
 * The generator only produces internally consistent sets, because the inconsistent combinations
 * are not states the ingestor can reach:
 *
 * - a `HUMAN` set has no Agent_Operator; an `AGENT`/`MIXED` set has an operator account or the
 *   `UNRESOLVED` marker (Req 4.3, 4.4);
 * - a `PULL_REQUEST` set carries a `prRef` and a `prOrigin`; a `PREFLIGHT` set carries neither
 *   (Req 4.1, 4.2);
 * - `changedPaths` are distinct and sorted, as `normalize` leaves them (Req 4.6).
 */

import fc from 'fast-check';

import {
  AGENT_RISK_MARKERS,
  AUTHORSHIP_TYPES,
  PR_ORIGINS,
  type AgentRiskMarker,
  type AuthorshipType,
  type ChangeSet,
  type ChangeSetSource,
  type PrOrigin,
  type PullRequestRef,
} from '../../src/core/types';
import {
  accountIdArb,
  ariArb,
  commitMessagesArb,
  filePathsArb,
  phraseArb,
  sha256Arb,
  wordArb,
  workItemKeyArb,
} from './primitives';

export const authorshipTypeArb = (): fc.Arbitrary<AuthorshipType> =>
  fc.constantFrom(...AUTHORSHIP_TYPES);

/** AGENT and MIXED are the sets the Authorship_Risk_Adjuster and agent containment act on. */
export const agentAuthorshipTypeArb = (): fc.Arbitrary<AuthorshipType> =>
  fc.constantFrom<AuthorshipType>('AGENT', 'MIXED');

export const agentRiskMarkerArb = (): fc.Arbitrary<AgentRiskMarker> =>
  fc.constantFrom(...AGENT_RISK_MARKERS);

/** Distinct risk markers; the adjuster's uplift is per distinct marker (Req 8.3). */
export const agentRiskMarkersArb = (minLength = 0, maxLength = 5): fc.Arbitrary<AgentRiskMarker[]> =>
  fc.uniqueArray(agentRiskMarkerArb(), { minLength, maxLength });

export const prOriginArb = (): fc.Arbitrary<PrOrigin> => fc.constantFrom(...PR_ORIGINS);

export const pullRequestRefArb = (): fc.Arbitrary<PullRequestRef> =>
  fc
    .tuple(
      fc.constantFrom<PullRequestRef['provider']>('bitbucket', 'github', 'other'),
      wordArb(),
      fc.integer({ min: 1, max: 999 }),
      fc.option(ariArb('graph', 'pull-request'), { nil: undefined }),
    )
    .map(([provider, repository, id, ari]) => ({
      provider,
      repository,
      id: String(id),
      url: `https://example.com/${repository}/pull-requests/${id}`,
      ...(ari === undefined ? {} : { ari }),
    }));

export interface ChangeSetConstraints {
  source?: ChangeSetSource;
  authorshipType?: AuthorshipType;
  /** Pin the work item key, e.g. to match a contract. */
  workItemKey?: string;
  /** `false` generates the no-linked-intent case that short-circuits to ASK (Req 4.5). */
  withWorkItem?: boolean;
  /** `true` generates the `UNRESOLVED` operator that triggers agent containment (Req 4.4, 10.7). */
  unresolvedOperator?: boolean;
  /** Pin the changed paths, e.g. to control scope matching. */
  changedPaths?: string[];
  minPaths?: number;
}

/** A normalized Change_Set. */
export const changeSetArb = (constraints: ChangeSetConstraints = {}): fc.Arbitrary<ChangeSet> =>
  fc
    .tuple(
      constraints.source === undefined
        ? fc.constantFrom<ChangeSetSource>('PULL_REQUEST', 'PREFLIGHT')
        : fc.constant(constraints.source),
      constraints.authorshipType === undefined
        ? authorshipTypeArb()
        : fc.constant(constraints.authorshipType),
    )
    .chain(([source, authorshipType]) => {
      const agentAuthored = authorshipType !== 'HUMAN';
      const operatorArb: fc.Arbitrary<ChangeSet['agentOperator']> = !agentAuthored
        ? fc.constant(null)
        : constraints.unresolvedOperator === true
          ? fc.constant('UNRESOLVED' as const)
          : constraints.unresolvedOperator === false
            ? accountIdArb()
            : fc.oneof(accountIdArb(), fc.constant('UNRESOLVED' as const));

      const keyArb: fc.Arbitrary<string | undefined> =
        constraints.workItemKey !== undefined
          ? fc.constant(constraints.workItemKey)
          : constraints.withWorkItem === false
            ? fc.constant(undefined)
            : constraints.withWorkItem === true
              ? workItemKeyArb()
              : fc.option(workItemKeyArb(), { nil: undefined });

      return fc
        .record({
          changeSetHash: sha256Arb(),
          workItemKey: keyArb,
          changedPaths:
            constraints.changedPaths === undefined
              ? filePathsArb(constraints.minPaths ?? 0, 6)
              : fc.constant(constraints.changedPaths),
          diffSummary: phraseArb(3, 12),
          commitMessages: source === 'PREFLIGHT' ? fc.constant<string[]>([]) : commitMessagesArb(1, 4),
          authorAccountId: fc.option(accountIdArb(), { nil: undefined }),
          authorshipType: fc.constant(authorshipType),
          agentOperator: operatorArb,
          source: fc.constant(source),
          prRef: source === 'PULL_REQUEST' ? pullRequestRefArb() : fc.constant(undefined),
          prOrigin:
            source === 'PULL_REQUEST'
              ? fc.constantFrom<PrOrigin>('DEV_INFO', 'PANEL')
              : fc.constant(undefined),
        })
        .map((changeSet) => {
          // Drop the absent optionals rather than carrying explicit `undefined` values, so a
          // generated set serializes exactly like one the ingestor built.
          const normalized: ChangeSet = {
            changeSetHash: changeSet.changeSetHash,
            changedPaths: changeSet.changedPaths,
            diffSummary: changeSet.diffSummary,
            commitMessages: changeSet.commitMessages,
            authorshipType: changeSet.authorshipType,
            agentOperator: changeSet.agentOperator,
            source: changeSet.source,
          };
          if (changeSet.workItemKey !== undefined) normalized.workItemKey = changeSet.workItemKey;
          if (changeSet.authorAccountId !== undefined) {
            normalized.authorAccountId = changeSet.authorAccountId;
          }
          if (changeSet.prRef !== undefined) normalized.prRef = changeSet.prRef;
          if (changeSet.prOrigin !== undefined) normalized.prOrigin = changeSet.prOrigin;
          return normalized;
        });
    });
