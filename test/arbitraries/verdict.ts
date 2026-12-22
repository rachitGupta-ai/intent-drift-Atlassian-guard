/**
 * Arbitraries for Component_Scores and the Verdict (Req 8, 10, 18.2).
 *
 * `verdictArb` keeps the recorded coverage metadata consistent with the component scores it
 * reports: an UNAVAILABLE Drift_Score excludes every component and carries
 * `SCORE_UNAVAILABLE` (Req 8.2, 11.3); an excluded criteria component names no provider; and a
 * model id appears only for FORGE_LLM, since DETERMINISTIC and STUB have no model.
 */

import fc from 'fast-check';

import {
  ASSESSMENTS,
  COMPONENT_KEYS,
  COVERAGE_PROVIDER_KINDS,
  EXCLUDED,
  REASON_CODES,
  SURFACES,
  VERDICT_ACTIONS,
  type Assessment,
  type ComponentKey,
  type ComponentResult,
  type ComponentValue,
  type CoverageProviderKind,
  type DriftScoreValue,
  type ReasonCode,
  type RecordedComponentScore,
  type Surface,
  type Verdict,
  type VerdictAction,
} from '../../src/core/types';
import { idArb, isoInstantArb, sha256Arb } from './primitives';
import { authorshipTypeArb } from './changeSet';

export const reasonCodeArb = (): fc.Arbitrary<ReasonCode> => fc.constantFrom(...REASON_CODES);

export const reasonCodesArb = (minLength = 0, maxLength = 4): fc.Arbitrary<ReasonCode[]> =>
  fc.uniqueArray(reasonCodeArb(), { minLength, maxLength });

export const verdictActionArb = (): fc.Arbitrary<VerdictAction> =>
  fc.constantFrom(...VERDICT_ACTIONS);

export const surfaceArb = (): fc.Arbitrary<Surface> => fc.constantFrom(...SURFACES);

export const componentKeyArb = (): fc.Arbitrary<ComponentKey> => fc.constantFrom(...COMPONENT_KEYS);

export const assessmentArb = (): fc.Arbitrary<Assessment> => fc.constantFrom(...ASSESSMENTS);

export const coverageProviderKindArb = (): fc.Arbitrary<CoverageProviderKind> =>
  fc.constantFrom(...COVERAGE_PROVIDER_KINDS);

/** A score in [0, 1]. Two decimals keep counter-examples readable without losing coverage. */
export const unitIntervalArb = (): fc.Arbitrary<number> =>
  fc.integer({ min: 0, max: 100 }).map((hundredths) => hundredths / 100);

/** A Component_Score: a number in [0, 1] or the EXCLUDED marker. */
export const componentValueArb = (): fc.Arbitrary<ComponentValue> =>
  fc.oneof(unitIntervalArb(), fc.constant(EXCLUDED));

/** A component result; `reason` is present exactly when the value is EXCLUDED. */
export const componentResultArb = (): fc.Arbitrary<ComponentResult> =>
  componentValueArb().chain(
    (value): fc.Arbitrary<ComponentResult> =>
      value === EXCLUDED
        ? fc.record({ value: fc.constant(value), reason: reasonCodeArb() })
        : fc.record({ value: fc.constant(value) }),
  );

/** One result per component key, in the fixed `COMPONENT_KEYS` order. */
export const componentResultsArb = (): fc.Arbitrary<Record<ComponentKey, ComponentResult>> =>
  fc.record({
    scope: componentResultArb(),
    criteria: componentResultArb(),
    blast: componentResultArb(),
  });

export const recordedComponentScoreArb = (): fc.Arbitrary<RecordedComponentScore> =>
  componentResultArb().map((result) =>
    result.value === EXCLUDED
      ? { value: 'EXCLUDED' as const, ...(result.reason ? { reason: result.reason } : {}) }
      : { value: result.value },
  );

const allExcludedScores = (): fc.Arbitrary<Record<ComponentKey, RecordedComponentScore>> =>
  fc.record({
    scope: fc.record({ value: fc.constant<'EXCLUDED'>('EXCLUDED'), reason: reasonCodeArb() }),
    criteria: fc.record({ value: fc.constant<'EXCLUDED'>('EXCLUDED'), reason: reasonCodeArb() }),
    blast: fc.record({ value: fc.constant<'EXCLUDED'>('EXCLUDED'), reason: reasonCodeArb() }),
  });

export interface VerdictConstraints {
  action?: VerdictAction;
  /** `true` generates the all-components-excluded case (Req 8.2, 11.3). */
  unavailable?: boolean;
  preflight?: boolean;
  surface?: Surface;
}

/** A Verdict with internally consistent score, component, and coverage metadata. */
export const verdictArb = (constraints: VerdictConstraints = {}): fc.Arbitrary<Verdict> =>
  fc
    .tuple(
      constraints.unavailable === undefined ? fc.boolean() : fc.constant(constraints.unavailable),
      fc.constantFrom<CoverageProviderKind | 'EXCLUDED'>(
        ...COVERAGE_PROVIDER_KINDS,
        'EXCLUDED',
      ),
    )
    .chain(([unavailable, coverageProvider]) => {
      const effectiveProvider: CoverageProviderKind | 'EXCLUDED' = unavailable
        ? 'EXCLUDED'
        : coverageProvider;

      return fc
        .record({
          id: idArb(),
          action: constraints.action === undefined ? verdictActionArb() : fc.constant(constraints.action),
          driftScore: unavailable
            ? fc.constant<DriftScoreValue>('UNAVAILABLE')
            : unitIntervalArb(),
          componentScores: unavailable
            ? allExcludedScores()
            : fc.record({
                scope: recordedComponentScoreArb(),
                criteria:
                  effectiveProvider === 'EXCLUDED'
                    ? fc.record({
                        value: fc.constant<'EXCLUDED'>('EXCLUDED'),
                        reason: reasonCodeArb(),
                      })
                    : fc.record({ value: unitIntervalArb() }),
                blast: recordedComponentScoreArb(),
              }),
          matchedRules: fc.uniqueArray(idArb(), { maxLength: 3 }),
          reasonCodes: unavailable
            ? reasonCodesArb(0, 3).map((codes) => [
                'SCORE_UNAVAILABLE' as ReasonCode,
                ...codes.filter((code) => code !== 'SCORE_UNAVAILABLE'),
              ])
            : reasonCodesArb(0, 4),
          decidingRule: fc.constantFrom(
            'THRESHOLD',
            'PROTECTED_AREA',
            'POLICY_DENY',
            'BLAST_RADIUS_FLOOR',
            'AGENT_CONTAINMENT',
            'SCORE_UNAVAILABLE',
          ),
          contractVersion: fc.integer({ min: 1, max: 25 }),
          contractHash: sha256Arb(),
          changeSetHash: sha256Arb(),
          configVersion: fc.integer({ min: 1, max: 40 }),
          authorshipType: authorshipTypeArb(),
          preflight:
            constraints.preflight === undefined ? fc.boolean() : fc.constant(constraints.preflight),
          coverageProvider: fc.constant(effectiveProvider),
          coverageModel:
            effectiveProvider === 'FORGE_LLM'
              ? fc.constantFrom('claude-haiku-5-5', 'claude-sonnet-5')
              : fc.constant(undefined),
          coverageFallbackFloorApplied: fc.option(fc.boolean(), { nil: undefined }),
          surface: constraints.surface === undefined ? surfaceArb() : fc.constant(constraints.surface),
          createdAt: isoInstantArb(),
        })
        .map((verdict) => {
          const result: Verdict = {
            id: verdict.id,
            action: verdict.action,
            driftScore: verdict.driftScore,
            componentScores: verdict.componentScores,
            matchedRules: verdict.matchedRules,
            reasonCodes: verdict.reasonCodes,
            decidingRule: verdict.decidingRule,
            contractVersion: verdict.contractVersion,
            contractHash: verdict.contractHash,
            changeSetHash: verdict.changeSetHash,
            configVersion: verdict.configVersion,
            authorshipType: verdict.authorshipType,
            preflight: verdict.preflight,
            coverageProvider: verdict.coverageProvider,
            surface: verdict.surface,
            createdAt: verdict.createdAt,
          };
          if (verdict.coverageModel !== undefined) result.coverageModel = verdict.coverageModel;
          if (verdict.coverageFallbackFloorApplied !== undefined) {
            result.coverageFallbackFloorApplied = verdict.coverageFallbackFloorApplied;
          }
          return result;
        });
    });
