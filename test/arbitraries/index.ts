/**
 * fast-check generators for every Intent Drift Guard data model.
 *
 * Import from here rather than from the individual modules:
 *
 * ```ts
 * import { changeSetArb, driftConfigurationArb, intentContractArb } from '../../test/arbitraries';
 * ```
 *
 * Every generator is named `<model>Arb` and returns an `fc.Arbitrary`. Generators that have
 * interesting sub-cases take an optional constraints object (`intentContractArb({ status:
 * 'INSUFFICIENT_INTENT' })`, `changeSetArb({ withWorkItem: false })`) so a test can pin the case
 * it cares about and leave the rest free.
 */

export * from './primitives';
export * from './contract';
export * from './changeSet';
export * from './verdict';
export * from './configuration';
export * from './audit';
export * from './spend';
