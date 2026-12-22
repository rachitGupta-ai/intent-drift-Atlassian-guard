/**
 * The installation's own identity, read from the Forge runtime (Req 6.5, 9.2, 22.6).
 *
 * Two values decide behaviour that nothing else in the app can supply:
 *
 * - **`environment`** names the monthly LLM spend bucket (`spend:{env}:{YYYY-MM}`) and gates the
 *   `STUB` coverage provider — `validateConfiguration` rejects STUB in production, and
 *   `createCoverageProviderRegistry` refuses to register it there at all (Req 6.5, 9.2).
 * - **`installationId`** names the daily call-cap bucket (`calls:{installationId}:{YYYY-MM-DD}`),
 *   so two installations of the same app cannot spend each other's daily allowance (Req 6.5).
 *
 * Both are platform facts, so they are read here rather than passed down from a surface: a
 * resolver payload is attacker-controlled, and an installation that could name its own
 * environment could name `development` and unlock the fixture provider.
 *
 * ## Every failure reads as production
 *
 * `getAppContext()` throws outside a Forge runtime — a test, the evaluation harness, the seed
 * script — and a runtime that answered with an environment type the app does not know is just as
 * unusable. Both fall back to `production`, which is the strictest reading available: it is the
 * one environment in which the STUB provider cannot be registered. The same choice
 * `createCoverageProviderRegistry` makes internally, made here so the two cannot disagree.
 *
 * The installation id has no strict reading, only a usable one. It becomes a storage key segment,
 * so an id that is absent or not a legal segment is replaced by
 * {@link UNRESOLVED_INSTALLATION_ID} — a constant, shared bucket. That is deliberately a *worse*
 * outcome than a real id (every unresolved installation shares one daily cap) rather than a
 * silently wider one, and {@link AppRuntimeIdentity.resolved} says it happened so the composition
 * root can log it.
 */

import { getAppContext } from '@forge/api';

import { ENVIRONMENTS, type Environment } from '../../core/types';
import { KVS_KEY_PATTERN } from '../storage/kvsRepository';

/**
 * The bucket segment used when the runtime named no usable installation id.
 *
 * A constant rather than a generated one: a fresh id per cold start would hand every container
 * its own daily call cap, which is the one direction this must not fail in.
 */
export const UNRESOLVED_INSTALLATION_ID = 'installation-unresolved';

/**
 * Longest installation id carried into a bucket key.
 *
 * The SQL ledger's key columns are `VARCHAR(191)`, and a call bucket is
 * `calls:{id}:{YYYY-MM-DD}` — 17 characters of scaffolding. 120 leaves ample head-room for the
 * 36-character ARI id Forge actually supplies while keeping the key inside the column.
 */
export const MAX_INSTALLATION_ID_CHARS = 120;

/** The slice of the `@forge/api` app context this module reads. */
export interface ForgeAppContextLike {
  readonly environmentType?: unknown;
  readonly installationAri?: { readonly installationId?: unknown } | null;
  readonly moduleKey?: unknown;
}

/** Injected so the identity can be driven without a Forge runtime. */
export type AppContextReader = () => ForgeAppContextLike;

/** Who and where this invocation is running as. */
export interface AppRuntimeIdentity {
  readonly environment: Environment;
  /** A legal KVS/SQL key segment, always. {@link UNRESOLVED_INSTALLATION_ID} when none was read. */
  readonly installationId: string;
  /** The module key the function was reached through, when the runtime named one. */
  readonly moduleKey: string | null;
  /** False when the runtime was unreachable, or named no usable installation id. */
  readonly resolved: boolean;
}

/** Forge's `environmentType` values, mapped onto the app's own three environments. */
const ENVIRONMENT_BY_TYPE: Readonly<Record<string, Environment>> = Object.freeze({
  DEVELOPMENT: 'development',
  STAGING: 'staging',
  PRODUCTION: 'production',
});

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * The app environment a Forge `environmentType` names.
 *
 * Accepts both the platform's upper-case spelling and the app's own lower-case one, so a value
 * that has already been normalized survives a second pass. Anything else — absent, misspelled, a
 * new platform value — reads as `production`, which withholds the STUB provider (Req 9.2).
 */
export const environmentOf = (environmentType: unknown): Environment => {
  const named = text(environmentType);
  const mapped = ENVIRONMENT_BY_TYPE[named.toUpperCase()];

  if (mapped !== undefined) {
    return mapped;
  }

  const lowered = named.toLowerCase();

  return (ENVIRONMENTS as readonly string[]).includes(lowered)
    ? (lowered as Environment)
    : 'production';
};

/** `value` as a bucket-key segment, or null when it cannot be one. */
export const installationIdOf = (value: unknown): string | null => {
  const id = text(value);

  if (id === '' || id.length > MAX_INSTALLATION_ID_CHARS || !KVS_KEY_PATTERN.test(id)) {
    return null;
  }

  return id;
};

/**
 * The installation's identity, or the safe reading of not being able to obtain it.
 *
 * Never throws: a composition root is built before anything can handle an error, and a container
 * that failed to construct would take every surface down rather than degrading one figure.
 */
export const readAppRuntimeIdentity = (
  read: AppContextReader = getAppContext,
): AppRuntimeIdentity => {
  const reportedContext = (): ForgeAppContextLike | null => {
    try {
      return read() ?? null;
    } catch {
      // Outside a Forge runtime (`Forge runtime not found.`), or a runtime that refused. Neither
      // is an error here, and neither message may be logged (Req 22.4).
      return null;
    }
  };

  const context = reportedContext();

  const installationId = installationIdOf(context?.installationAri?.installationId);
  const moduleKey = text(context?.moduleKey);

  return {
    environment: environmentOf(context?.environmentType),
    installationId: installationId ?? UNRESOLVED_INSTALLATION_ID,
    moduleKey: moduleKey === '' ? null : moduleKey,
    resolved: context !== null && installationId !== null,
  };
};
