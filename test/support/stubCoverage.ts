/**
 * The STUB coverage provider: a scripted {@link CoverageProvider} for tests, the evaluation
 * harness, and demo scenarios (Req 6.3, 6.4, 20.4).
 *
 * `FORGE_LLM` is the only component that reaches outside the app, and it is the only one that can
 * fail in interesting ways: a timeout (Req 6.4), a malformed or out-of-schema response (Req 6.3),
 * a disabled provider, an exhausted monthly budget, a spent daily cap (Req 6.5). The fallback
 * chain and the fallback floor exist for exactly those cases, and none of them can be exercised
 * by calling a real LLM — a real LLM mostly succeeds, slowly, and costs money. So the tests drive
 * this provider instead: it answers from a script, so every branch of the chain is reachable and
 * the answer is the same on every run and every machine (Req 20.4).
 *
 * ## It lives under `test/`, and stays pure anyway
 *
 * The `src/core/` purity lint does not reach this file, but the discipline still applies: no
 * wall-clock read, no randomness, no I/O, no platform SDK. The evaluation harness replays a
 * versioned dataset through the scorer and must produce byte-identical results across runs
 * (Property 23), and it gets its coverage scores from here. A stub that consulted a clock would
 * make the harness's determinism property a coin flip.
 *
 * Time therefore only ever arrives through the injected {@link Deadline}, and the one script that
 * cares about time ({@link StubTimeoutScript}) elapses the caller's own clock through
 * {@link StubCoverageOptions.onElapse} rather than sleeping.
 *
 * ## Two ways to drive it
 *
 * **A single script**, for the common test that wants one specific outcome:
 *
 * ```ts
 * const provider = createStubCoverageProvider({ script: stubScripts.timeout() });
 * ```
 *
 * **Keyed fixtures**, for the harness and the demo scenarios, where each case has its own
 * recorded assessment. Fixtures are keyed by `(contractHash, changeSetHash)` flattened to a
 * string by {@link stubFixtureKey}, which is the shape a JSON fixture file already has. Since
 * {@link CoverageProvider.assess} is handed the redacted input and nothing else — no hashes, by
 * design — the caller binds the key with {@link StubCoverageProvider.forKey}:
 *
 * ```ts
 * const stub = createStubCoverageProvider({ fixtures: assessmentFixtures(recorded) });
 * const forCase = stub.forKey({ contractHash, changeSetHash });   // a CoverageProvider
 * ```
 *
 * A provider with no script and no matching fixture reports `LLM_INVALID_RESPONSE`. An
 * unconfigured stub is a test wiring mistake, and the strict reading surfaces it: it never
 * invents a score of 0, which would read as "every criterion addressed" and quietly loosen a
 * Verdict.
 *
 * ## What it refuses to do
 *
 * Outcomes depend only on the script, the fixture key, and the input — never on how many times
 * `assess` has been called. There is deliberately no "fail once, then succeed" mode: a provider
 * whose answer drifts between identical calls would make the coverage cache (Property 32) and the
 * harness's determinism untestable. Call *observation* is separate and lives in
 * {@link StubCoverageProvider.calls}, which is how a test asserts that a cache hit skipped the
 * provider entirely.
 */

import type {
  CoverageAssessments,
  CoverageContext,
  CoverageFailure,
  CoverageInput,
  CoverageOutcome,
  CoverageProvider,
  CoverageSuccess,
  CoverageUsage,
} from '../../src/core/coverage/types';
import type { Deadline } from '../../src/core/deadline';
import type { Assessment, CoverageProviderKind, ReasonCode } from '../../src/core/types';

/* -------------------------------------------------------------------------- */
/* Fixture keys                                                               */
/* -------------------------------------------------------------------------- */

/**
 * What a recorded coverage fixture is filed under (Req 6.6): the Intent_Contract's `contentHash`
 * and the Change_Set's hash. The same pair identifies the real coverage cache entry, so a fixture
 * recorded from a `FORGE_LLM` run can be replayed against the same contract and change forever.
 */
export interface CoverageFixtureKey {
  readonly contractHash: string;
  readonly changeSetHash: string;
}

/**
 * Separates the two hashes in a flattened fixture key. `::` cannot occur inside a sha256 hex
 * digest, so the flattening is unambiguous and reversible by eye when a fixture file is read.
 */
export const FIXTURE_KEY_SEPARATOR = '::';

/**
 * The flat string a fixture is keyed by: `<contractHash>::<changeSetHash>`.
 *
 * Accepts an already-flattened key unchanged, so callers can pass either form and a JSON fixture
 * file can use the flat keys directly.
 */
export const stubFixtureKey = (key: CoverageFixtureKey | string): string =>
  typeof key === 'string'
    ? key
    : `${key.contractHash}${FIXTURE_KEY_SEPARATOR}${key.changeSetHash}`;

/* -------------------------------------------------------------------------- */
/* Scripts                                                                    */
/* -------------------------------------------------------------------------- */

/** Per-criterion assessments, returned verbatim. The scripted-success case. */
export interface StubAssessScript {
  readonly mode: 'ASSESS';
  /** Returned exactly as given: nothing is filled in, filtered, or reordered. */
  readonly assessments: CoverageAssessments;
  /**
   * Reported as the producing provider. Defaults to `STUB`; set `FORGE_LLM` when replaying a
   * fixture recorded from a real call and the Verdict's `coverageProvider` is under test.
   */
  readonly provider?: CoverageProviderKind;
  readonly model?: string;
  readonly usage?: CoverageUsage;
  readonly reasonCodes?: readonly ReasonCode[];
}

/**
 * One assessment applied to every Acceptance_Criterion in the input.
 *
 * Saves a test from restating ids it does not care about, and gives the harness a cheap way to
 * pin the two ends of the coverage score: `ADDRESSED` scores 0, `NOT_ADDRESSED` scores 1
 * (Req 6.2).
 */
export interface StubUniformScript {
  readonly mode: 'UNIFORM';
  readonly assessment: Assessment;
  readonly provider?: CoverageProviderKind;
  readonly model?: string;
  readonly usage?: CoverageUsage;
}

/**
 * A reported failure: the normal way a provider declines (Req 6.3, 6.4, 6.5). Covers
 * `LLM_TIMEOUT`, `LLM_INVALID_RESPONSE`, `LLM_DISABLED`, `LLM_BUDGET_EXHAUSTED`, and
 * `LLM_DAILY_CAP`.
 */
export interface StubFailScript {
  readonly mode: 'FAIL';
  readonly reason: ReasonCode;
}

/**
 * A rejected promise, for the chain's catch-all (Req 6.3).
 *
 * `value` throws anything at all — a string, `undefined`, a plain object — because a provider that
 * reaches a platform SDK can reject with a non-`Error`, and the chain must still convert it to
 * `LLM_INVALID_RESPONSE` rather than unwind into the scorer.
 */
export interface StubThrowScript {
  readonly mode: 'THROW';
  readonly message?: string;
  readonly value?: unknown;
}

/**
 * A provider that ran out of time (Req 6.4).
 *
 * Elapses `elapseMs` on the caller's clock through {@link StubCoverageOptions.onElapse} — default
 * one millisecond past whatever the deadline had left — and then reports `LLM_TIMEOUT`. A test
 * that wires `onElapse` to a manual clock therefore sees the *shared* deadline expire, which is
 * what the scorer and the decision chain react to; a test that does not wire it still gets the
 * `LLM_TIMEOUT` outcome. Nothing sleeps, so the suite stays fast and deterministic.
 */
export interface StubTimeoutScript {
  readonly mode: 'TIMEOUT';
  readonly elapseMs?: number;
}

/**
 * The rejection a real provider produces when the model's reply is not JSON at all: the
 * `SyntaxError` from `JSON.parse` (Req 6.3). Distinct from {@link StubThrowScript} in the type it
 * throws, which is the point — the chain must catch any throwable, not just `Error`.
 */
export interface StubMalformedJsonScript {
  readonly mode: 'MALFORMED_JSON';
  /** The unparseable text. Defaults to a truncated object, the usual shape of a cut-off reply. */
  readonly text?: string;
}

/**
 * A partial result: a success whose assessments omit criteria that were asked about.
 *
 * Real schema validation rejects this (`LLM_INVALID_RESPONSE`), but the component downstream of
 * the provider must still behave when it arrives — the score is computed over the assessments
 * present, so an omitted criterion must not be read as addressed. Defaults to omitting the first
 * criterion.
 */
export interface StubMissingCriterionScript {
  readonly mode: 'MISSING_CRITERION';
  readonly omit?: readonly string[];
  /** The assessment for the criteria that are kept. Defaults to `ADDRESSED`. */
  readonly base?: Assessment;
}

/**
 * The other partial result: a success carrying an id nobody asked about. Also an
 * `LLM_INVALID_RESPONSE` under real validation, and also something the component must survive.
 */
export interface StubExtraKeyScript {
  readonly mode: 'EXTRA_KEY';
  /** The unsolicited entries. Defaults to a single `AC-STUB-EXTRA`. */
  readonly extra?: Readonly<Record<string, Assessment>>;
  /** The assessment for the criteria that were asked about. Defaults to `ADDRESSED`. */
  readonly base?: Assessment;
}

/** Everything the STUB can be told to do. */
export type StubCoverageScript =
  | StubAssessScript
  | StubUniformScript
  | StubFailScript
  | StubThrowScript
  | StubTimeoutScript
  | StubMalformedJsonScript
  | StubMissingCriterionScript
  | StubExtraKeyScript;

/** The id used when {@link StubExtraKeyScript} is not told which extra entry to add. */
export const DEFAULT_EXTRA_CRITERION_ID = 'AC-STUB-EXTRA';

/** The unparseable text {@link StubMalformedJsonScript} uses by default. */
export const DEFAULT_MALFORMED_JSON = '{"AC-1": "ADDRESSED"';

/**
 * Named constructors for every script, so a test reads as the behaviour it is pinning rather than
 * as an object literal: `stubScripts.dailyCap()` instead of `{ mode: 'FAIL', reason: ... }`.
 */
export const stubScripts = {
  /** Scripted assessments, returned verbatim. */
  assess: (
    assessments: CoverageAssessments,
    options: Omit<StubAssessScript, 'mode' | 'assessments'> = {},
  ): StubAssessScript => ({ mode: 'ASSESS', assessments, ...options }),

  /** One assessment for every criterion in the input. */
  uniform: (
    assessment: Assessment,
    options: Omit<StubUniformScript, 'mode' | 'assessment'> = {},
  ): StubUniformScript => ({ mode: 'UNIFORM', assessment, ...options }),

  /** Every criterion addressed: coverage score 0 (Req 6.2). */
  allAddressed: (): StubUniformScript => ({ mode: 'UNIFORM', assessment: 'ADDRESSED' }),

  /** No criterion addressed: coverage score 1 (Req 6.2). */
  noneAddressed: (): StubUniformScript => ({ mode: 'UNIFORM', assessment: 'NOT_ADDRESSED' }),

  /** An arbitrary reported failure. */
  fail: (reason: ReasonCode): StubFailScript => ({ mode: 'FAIL', reason }),

  /** Reply present but unusable (Req 6.3). */
  invalidResponse: (): StubFailScript => ({ mode: 'FAIL', reason: 'LLM_INVALID_RESPONSE' }),

  /** Provider turned off in configuration (Req 6.5). */
  disabled: (): StubFailScript => ({ mode: 'FAIL', reason: 'LLM_DISABLED' }),

  /** Monthly spend cap reached (Req 6.5). */
  budgetExhausted: (): StubFailScript => ({ mode: 'FAIL', reason: 'LLM_BUDGET_EXHAUSTED' }),

  /** Per-installation daily call cap reached (Req 6.5). */
  dailyCap: (): StubFailScript => ({ mode: 'FAIL', reason: 'LLM_DAILY_CAP' }),

  /** Out of time (Req 6.4); elapses the caller's clock if one is wired. */
  timeout: (elapseMs?: number): StubTimeoutScript =>
    elapseMs === undefined ? { mode: 'TIMEOUT' } : { mode: 'TIMEOUT', elapseMs },

  /** Rejects with an `Error`, or with `value` as-is when given. */
  throws: (message?: string, value?: unknown): StubThrowScript =>
    value === undefined
      ? message === undefined
        ? { mode: 'THROW' }
        : { mode: 'THROW', message }
      : { mode: 'THROW', message, value },

  /** Rejects with the `SyntaxError` `JSON.parse` raises (Req 6.3). */
  malformedJson: (text?: string): StubMalformedJsonScript =>
    text === undefined ? { mode: 'MALFORMED_JSON' } : { mode: 'MALFORMED_JSON', text },

  /** A success missing criteria that were asked about. */
  missingCriterion: (
    omit?: readonly string[],
    base?: Assessment,
  ): StubMissingCriterionScript => ({ mode: 'MISSING_CRITERION', omit, base }),

  /** A success carrying an id nobody asked about. */
  extraKey: (
    extra?: Readonly<Record<string, Assessment>>,
    base?: Assessment,
  ): StubExtraKeyScript => ({ mode: 'EXTRA_KEY', extra, base }),
} as const;

/**
 * Every way the provider can fail to deliver a clean assessment, in one list.
 *
 * This is the fault space Property 27 (fallback-chain totality) and Property 29 (budget
 * exhaustion never loosens the verdict) quantify over: `fc.constantFrom(...STUB_FAULT_SCRIPTS)`
 * reaches each reported failure, both throw shapes, the timeout, and both partial results. Listed
 * here rather than in `test/arbitraries/` because it is a property of this provider, and it stays
 * correct when a mode is added.
 */
export const STUB_FAULT_SCRIPTS: readonly StubCoverageScript[] = Object.freeze([
  stubScripts.timeout(),
  stubScripts.throws(),
  stubScripts.malformedJson(),
  stubScripts.invalidResponse(),
  stubScripts.disabled(),
  stubScripts.budgetExhausted(),
  stubScripts.dailyCap(),
  stubScripts.missingCriterion(),
  stubScripts.extraKey(),
]);

/* -------------------------------------------------------------------------- */
/* Provider                                                                   */
/* -------------------------------------------------------------------------- */

/** One `assess` call, as observed. Recording it never changes what the call returns. */
export interface StubCoverageCall {
  /** The fixture key this call resolved to, or null when the call was unkeyed. */
  readonly key: string | null;
  /** True when `key` matched a configured fixture; false when the default script applied. */
  readonly matchedFixture: boolean;
  readonly mode: StubCoverageScript['mode'];
  /** The ids the call asked about, in input order. */
  readonly criteriaIds: readonly string[];
  /** Milliseconds left on the deadline when the call arrived (Req 6.4). */
  readonly remainingMs: number;
  readonly ctx: CoverageContext;
}

export interface StubCoverageOptions {
  /**
   * Applied when no fixture matches, or when the call is unkeyed. Defaults to
   * `LLM_INVALID_RESPONSE`: an unconfigured stub declines rather than inventing a score.
   */
  readonly script?: StubCoverageScript;
  /**
   * Recorded outcomes keyed by {@link stubFixtureKey}. Reached by binding a key with
   * {@link StubCoverageProvider.forKey} or by supplying {@link StubCoverageOptions.keyOf}.
   */
  readonly fixtures?: Readonly<Record<string, StubCoverageScript>>;
  /**
   * Derives the fixture key from the call itself, for a caller that cannot bind one. Returning
   * null falls through to {@link StubCoverageOptions.script}. Must be deterministic.
   */
  readonly keyOf?: (
    input: CoverageInput,
    ctx: CoverageContext,
  ) => CoverageFixtureKey | string | null;
  /**
   * When true (the default), a call arriving with nothing left on the deadline reports
   * `LLM_TIMEOUT` whatever its script says — a real provider handed a zero allotment cannot do
   * better (Req 6.4). Set false to script an outcome under an already-expired deadline.
   */
  readonly honorDeadline?: boolean;
  /**
   * Advances the caller's clock, so {@link StubTimeoutScript} can expire the *shared* deadline
   * instead of only reporting a timeout. Wire it to a manual clock's advance function.
   */
  readonly onElapse?: (ms: number) => void;
}

/** A {@link CoverageProvider} driven by a script, plus the observation a test needs. */
export interface StubCoverageProvider extends CoverageProvider {
  readonly kind: 'STUB';
  /**
   * A provider bound to one fixture key, for a caller that assesses several cases through the
   * same fixture set. Calls through it are recorded on this stub.
   */
  forKey(key: CoverageFixtureKey | string): CoverageProvider;
  /** Every call so far, oldest first. */
  calls(): readonly StubCoverageCall[];
  callCount(): number;
  /** Forgets the recorded calls. The script and fixtures are unchanged. */
  reset(): void;
}

/** Tolerates a non-array arriving from a fixture file or an untyped boundary. */
const asArray = <T>(value: readonly T[] | undefined | null): readonly T[] =>
  Array.isArray(value) ? value : [];

/**
 * The criterion ids a call asked about: trimmed, blanks dropped, duplicates collapsed, input
 * order kept. Mirrors how the DETERMINISTIC provider keys its result, so the two providers can be
 * compared on the same input.
 */
const criteriaIdsOf = (input: CoverageInput | null | undefined): readonly string[] => {
  const ids: string[] = [];
  for (const criterion of asArray(input?.criteria)) {
    const id = typeof criterion?.id === 'string' ? criterion.id.trim() : '';
    if (id.length > 0 && !ids.includes(id)) {
      ids.push(id);
    }
  }
  return ids;
};

/** Milliseconds left on the deadline; unbounded when no usable deadline was supplied. */
const remainingMsOf = (deadline: Deadline | null | undefined): number =>
  typeof deadline?.remainingMs === 'function' ? deadline.remainingMs() : Number.POSITIVE_INFINITY;

/** One assessment per id, frozen so a caller cannot mutate a fixture out from under a later call. */
const uniformAssessments = (
  ids: readonly string[],
  assessment: Assessment,
): CoverageAssessments => {
  const assessments: Record<string, Assessment> = {};
  for (const id of ids) {
    assessments[id] = assessment;
  }
  return Object.freeze(assessments);
};

/** The optional provenance fields a script may carry onto a success. */
type StubSuccessExtras = Pick<StubAssessScript, 'provider' | 'model' | 'usage' | 'reasonCodes'>;

/**
 * A {@link CoverageSuccess} with `provider` defaulting to `STUB`.
 *
 * Absent fields are left off rather than set to `undefined`, so an outcome compared with
 * `toEqual` says what it means: `model` missing is what the Verdict records for a provider that
 * has no model, which is not the same as a model named `undefined`.
 */
const success = (
  assessments: CoverageAssessments,
  extras: StubSuccessExtras = {},
): CoverageSuccess => {
  const outcome: {
    ok: true;
    assessments: CoverageAssessments;
    provider: CoverageProviderKind;
    model?: string;
    usage?: CoverageUsage;
    reasonCodes?: readonly ReasonCode[];
  } = { ok: true, assessments, provider: extras.provider ?? 'STUB' };

  if (extras.model !== undefined) {
    outcome.model = extras.model;
  }
  if (extras.usage !== undefined) {
    outcome.usage = Object.freeze({ ...extras.usage });
  }
  if (extras.reasonCodes !== undefined) {
    outcome.reasonCodes = Object.freeze([...extras.reasonCodes]);
  }
  return Object.freeze(outcome);
};

const failure = (reason: ReasonCode): CoverageFailure =>
  Object.freeze({ ok: false as const, reason });

/**
 * Runs one script. Async throughout, so a fault surfaces as a rejected promise rather than a
 * synchronous throw — `assess` promises a `Promise`, and the chain is entitled to rely on it.
 */
const runScript = async (
  script: StubCoverageScript,
  ids: readonly string[],
  remainingMs: number,
  onElapse: ((ms: number) => void) | undefined,
): Promise<CoverageOutcome> => {
  switch (script.mode) {
    case 'ASSESS':
      // A copy, frozen: the same script can be replayed any number of times, and a caller that
      // mutated the result would change what the next call returns.
      return success(Object.freeze({ ...script.assessments }), script);

    case 'UNIFORM':
      return success(uniformAssessments(ids, script.assessment), script);

    case 'FAIL':
      return failure(script.reason);

    case 'TIMEOUT': {
      // One past whatever was left, so the shared deadline is genuinely spent rather than
      // merely close. Infinity means no deadline was supplied; there is nothing to elapse.
      const elapseMs =
        script.elapseMs ?? (Number.isFinite(remainingMs) ? remainingMs + 1 : 0);
      if (onElapse !== undefined && elapseMs > 0) {
        onElapse(elapseMs);
      }
      return failure('LLM_TIMEOUT');
    }

    case 'THROW':
      if ('value' in script && script.value !== undefined) {
        throw script.value;
      }
      throw new Error(script.message ?? 'stub coverage provider failure');

    case 'MALFORMED_JSON':
      // Parsed rather than hand-rolled, so the rejection is the exact SyntaxError a real
      // provider would surface, not an imitation of one.
      JSON.parse(script.text ?? DEFAULT_MALFORMED_JSON);
      throw new SyntaxError('stub coverage provider returned malformed JSON');

    case 'MISSING_CRITERION': {
      const omit = script.omit ?? ids.slice(0, 1);
      const kept = ids.filter((id) => !omit.includes(id));
      return success(uniformAssessments(kept, script.base ?? 'ADDRESSED'));
    }

    case 'EXTRA_KEY': {
      const base = script.base ?? 'ADDRESSED';
      const extra = script.extra ?? { [DEFAULT_EXTRA_CRITERION_ID]: base };
      return success(Object.freeze({ ...uniformAssessments(ids, base), ...extra }));
    }
  }

  throw new TypeError(
    `Unknown stub coverage script mode: ${String((script as { mode?: unknown }).mode)}`,
  );
};

/**
 * Builds the STUB provider (Req 6.3, 6.4, 20.4).
 *
 * Resolution order for a call: the bound or derived fixture key, then the configured fixture for
 * that key, then {@link StubCoverageOptions.script}, then `LLM_INVALID_RESPONSE`. The deadline
 * check comes first when {@link StubCoverageOptions.honorDeadline} is on.
 *
 * `kind` is `'STUB'`, which configuration validation rejects in production (Req 9.2) and the
 * production bundle never registers — this provider exists only where a fixture is wanted.
 */
export const createStubCoverageProvider = (
  options: StubCoverageOptions = {},
): StubCoverageProvider => {
  const fixtures = options.fixtures ?? {};
  const defaultScript = options.script ?? stubScripts.invalidResponse();
  const honorDeadline = options.honorDeadline ?? true;
  const calls: StubCoverageCall[] = [];

  const assessWithKey = async (
    boundKey: string | null,
    input: CoverageInput,
    deadline: Deadline,
    ctx: CoverageContext,
  ): Promise<CoverageOutcome> => {
    const derived = boundKey ?? options.keyOf?.(input, ctx) ?? null;
    const key = derived === null ? null : stubFixtureKey(derived);
    const fixture = key === null ? undefined : fixtures[key];
    const remainingMs = remainingMsOf(deadline);

    const expired = honorDeadline && remainingMs <= 0;
    const script = expired ? stubScripts.timeout(0) : (fixture ?? defaultScript);
    const ids = criteriaIdsOf(input);

    calls.push(
      Object.freeze({
        key,
        matchedFixture: fixture !== undefined,
        mode: script.mode,
        criteriaIds: Object.freeze(ids),
        remainingMs,
        ctx,
      }),
    );

    return runScript(script, ids, remainingMs, options.onElapse);
  };

  return Object.freeze({
    kind: 'STUB' as const,
    assess: (input: CoverageInput, deadline: Deadline, ctx: CoverageContext) =>
      assessWithKey(null, input, deadline, ctx),
    forKey: (key: CoverageFixtureKey | string): CoverageProvider => {
      const bound = stubFixtureKey(key);
      return Object.freeze({
        kind: 'STUB' as const,
        assess: (input: CoverageInput, deadline: Deadline, ctx: CoverageContext) =>
          assessWithKey(bound, input, deadline, ctx),
      });
    },
    calls: (): readonly StubCoverageCall[] => Object.freeze([...calls]),
    callCount: (): number => calls.length,
    reset: (): void => {
      calls.length = 0;
    },
  });
};

/**
 * Turns a recorded fixture file — `{ "<contractHash>::<changeSetHash>": { "AC-1": "ADDRESSED" } }`
 * — into the script map {@link StubCoverageOptions.fixtures} wants.
 *
 * The recorded assessments are returned verbatim, which is the point of a recording: the harness
 * replays exactly what `FORGE_LLM` said, including whatever it got wrong.
 */
export const assessmentFixtures = (
  recorded: Readonly<Record<string, CoverageAssessments>>,
  options: Omit<StubAssessScript, 'mode' | 'assessments'> = {},
): Readonly<Record<string, StubCoverageScript>> => {
  const fixtures: Record<string, StubCoverageScript> = {};
  for (const [key, assessments] of Object.entries(recorded)) {
    fixtures[key] = stubScripts.assess(assessments, options);
  }
  return Object.freeze(fixtures);
};
