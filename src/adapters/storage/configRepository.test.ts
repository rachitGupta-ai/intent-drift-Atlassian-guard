/**
 * Tests for the configuration, Policy_Rule, and Protected_Area store
 * (Req 4.3, 9.2, 9.3, 9.4, 9.6, 10.2, 10.3, 18.5, 22.3).
 *
 * The behaviour worth defending here is what happens to a configuration that *does not validate*.
 * Req 9.3 is usually read as a rule about writes — a rejected submission leaves the stored version
 * in force — but it is worth nothing if a stored version that became invalid later is then used
 * anyway. So the central group below stores invalid versions directly, bypassing the write path,
 * and asserts that every read reports them and uses something else: the newest valid version, or
 * the install-time defaults.
 *
 * The other two things under test are the lineage (`applyConfigUpdate` counts versions, this store
 * has to keep that sequence contiguous and immutable) and the read side that `replayDecisions`
 * depends on: a version resolver that answers `undefined` rather than handing replay a
 * configuration this repository would refuse to decide with.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

import { defaultConfiguration, validateConfiguration } from '../../core/config';
import { replayDecisions } from '../../core/replay';
import { matchPolicyRules, matchProtectedAreas } from '../../core/policy';
import type { ChangeSet, DecisionRecord, DriftConfiguration, PolicyRule } from '../../core/types';
import { driftConfigurationArb } from '../../../test/arbitraries';

import { createInMemoryKvs, type InMemoryKvs } from './inMemoryKvs';
import {
  CONFIG_NAMESPACE,
  MAX_CONFIG_LOOKBACK,
  POLICY_NAMESPACE,
  createConfigRepository,
  policyRuleDigest,
  type ConfigRepository,
} from './configRepository';
import { kvsKey } from './kvsRepository';

const forgeKvs = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), delete: vi.fn(), query: vi.fn() }));
vi.mock('@forge/kvs', () => ({ kvs: forgeKvs, default: forgeKvs }));

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const INSTANT = '2025-03-10T12:00:00.000Z';
const ADMIN = 'acct-admin';

/** The editable fields of the default configuration, as an admin form would submit them. */
const submission = (overrides: Partial<DriftConfiguration> = {}): DriftConfiguration => ({
  ...defaultConfiguration(),
  ...overrides,
});

/** Write a configuration version straight to storage, bypassing validation. */
const seedVersion = (kvs: InMemoryKvs, version: number, configuration: unknown): void => {
  kvs.seed(kvsKey(CONFIG_NAMESPACE, [String(version)]), {
    schema: 1,
    storedAt: INSTANT,
    expiresAtMs: null,
    payload: { configuration },
  });
  kvs.seed(kvsKey(CONFIG_NAMESPACE, ['latest']), {
    schema: 1,
    storedAt: INSTANT,
    expiresAtMs: null,
    payload: { version },
  });
};

const rule = (overrides: Partial<PolicyRule> = {}): PolicyRule => ({
  id: 'deny-migrations',
  pattern: 'db/migrations/**',
  action: 'DENY',
  ...overrides,
});

let kvs: InMemoryKvs;
let repo: ConfigRepository;

beforeEach(() => {
  kvs = createInMemoryKvs();
  repo = createConfigRepository({ client: kvs.client, now: () => INSTANT });
});

/* -------------------------------------------------------------------------- */
/* An invalid stored configuration                                            */
/* -------------------------------------------------------------------------- */

describe('an invalid stored configuration is reported, never used (Req 9.3)', () => {
  it('falls back to the install-time defaults and reports the version it refused', async () => {
    seedVersion(kvs, 1, { ...defaultConfiguration(), askThreshold: 0.9, blockThreshold: 0.2 });

    const inForce = await repo.current('production');

    expect(inForce.stored).toBe(false);
    expect(inForce.configuration).toEqual(defaultConfiguration());
    expect(inForce.rejected).toHaveLength(1);
    expect(inForce.rejected[0]?.version).toBe(1);
    expect(inForce.rejected[0]?.errors.map((error) => error.field)).toContain('askThreshold');
  });

  it('walks back to the newest valid version and reports every one it skipped', async () => {
    const valid = submission({ askThreshold: 0.3, version: 1 });
    seedVersion(kvs, 1, valid);
    seedVersion(kvs, 2, { ...valid, weights: { scope: 0, criteria: 0, blast: 0 }, version: 2 });
    seedVersion(kvs, 3, { ...valid, decisionBudgetMs: -1, version: 3 });

    const inForce = await repo.current('production');

    expect(inForce.stored).toBe(true);
    expect(inForce.configuration.version).toBe(1);
    expect(inForce.configuration.askThreshold).toBe(0.3);
    expect(inForce.rejected.map((entry) => entry.version)).toEqual([3, 2]);
  });

  it('refuses a STUB coverage provider that survived a promotion to production', async () => {
    seedVersion(kvs, 1, submission({ coverageProvider: 'STUB' }));

    // Valid in development, not in production: the same stored bytes, read two ways.
    expect((await repo.current('development')).stored).toBe(true);
    const production = await repo.current('production');
    expect(production.stored).toBe(false);
    expect(production.rejected[0]?.errors.map((error) => error.field)).toContain('coverageProvider');
  });

  it('reports an invalid version from `get` rather than substituting a valid one', async () => {
    seedVersion(kvs, 1, submission({ blockThreshold: 2 }));

    const stored = await repo.get(1, 'production');
    expect(stored?.valid).toBe(false);
    expect(stored?.errors.map((error) => error.field)).toContain('blockThreshold');
    // The caller is handed the version as recorded, labelled: this is the audit view.
    expect(stored?.configuration.blockThreshold).toBe(2);
  });

  it('stops walking back after the lookback bound rather than reading unboundedly', async () => {
    const broken = submission({ askThreshold: -1 });
    for (let version = 1; version <= MAX_CONFIG_LOOKBACK + 3; version += 1) {
      seedVersion(kvs, version, { ...broken, version });
    }
    // Version 1 is valid but far out of reach.
    seedVersion(kvs, 1, submission({ version: 1 }));
    kvs.seed(kvsKey(CONFIG_NAMESPACE, ['latest']), {
      schema: 1,
      storedAt: INSTANT,
      expiresAtMs: null,
      payload: { version: MAX_CONFIG_LOOKBACK + 3 },
    });

    const inForce = await repo.current('production');
    expect(inForce.stored).toBe(false);
    expect(inForce.rejected).toHaveLength(MAX_CONFIG_LOOKBACK);
  });

  it('treats an unparseable stored document as absent and keeps walking', async () => {
    seedVersion(kvs, 1, submission({ version: 1 }));
    seedVersion(kvs, 2, 'not a configuration');

    const inForce = await repo.current('production');
    expect(inForce.configuration.version).toBe(1);
  });
});

/* -------------------------------------------------------------------------- */
/* Legacy versions without the Transition_Gate fields                         */
/* -------------------------------------------------------------------------- */

describe('legacy versions without Transition_Gate fields (Req 24.6, 24.7, 24.15)', () => {
  /** A version as stored before the gate fields existed. */
  const legacy = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
    const { gateUnscoredPolicy: _p, gateStaleVerdictCheck: _s, ...rest } = submission({ askThreshold: 0.3 });
    return { ...rest, ...overrides };
  };

  it('accepts a legacy version, reading the missing gate fields as the defaults', async () => {
    seedVersion(kvs, 1, legacy({ version: 1 }));

    const inForce = await repo.current('production');

    expect(inForce.stored).toBe(true);
    expect(inForce.rejected).toEqual([]);
    expect(inForce.configuration.askThreshold).toBe(0.3);
    expect(inForce.configuration.gateUnscoredPolicy).toBe('FAIL');
    expect(inForce.configuration.gateStaleVerdictCheck).toBe(true);

    const got = await repo.get(1, 'production');
    expect(got?.valid).toBe(true);
    const configFor = await repo.resolver([1], 'production');
    expect(configFor(1)?.gateUnscoredPolicy).toBe('FAIL');
  });

  it('fills only the missing field and keeps a valid stored value for the other', async () => {
    seedVersion(kvs, 1, legacy({ version: 1, gateUnscoredPolicy: 'PASS' }));

    const inForce = await repo.current('production');
    expect(inForce.configuration.gateUnscoredPolicy).toBe('PASS');
    expect(inForce.configuration.gateStaleVerdictCheck).toBe(true);
  });

  it('does not rewrite the stored document, and the next edit is stored with explicit gate fields', async () => {
    seedVersion(kvs, 1, legacy({ version: 1 }));
    const key = kvsKey(CONFIG_NAMESPACE, ['1']);
    const before = JSON.stringify(kvs.raw(key));

    await repo.current('production');
    expect(JSON.stringify(kvs.raw(key))).toBe(before);

    const outcome = await repo.update(submission({ askThreshold: 0.4 }), ADMIN, 'production');
    expect(outcome.accepted).toBe(true);
    expect(outcome.configuration.version).toBe(2);
    expect(JSON.stringify(kvs.raw(key))).toBe(before);
    expect((await repo.get(1, 'production'))?.valid).toBe(true);
  });

  it('still rejects a stored version whose gate value is present but invalid', async () => {
    seedVersion(kvs, 1, legacy({ version: 1, gateUnscoredPolicy: 'MAYBE' }));
    seedVersion(kvs, 2, legacy({ version: 2, gateStaleVerdictCheck: 'yes' }));
    seedVersion(kvs, 3, legacy({ version: 3, gateUnscoredPolicy: null }));

    const inForce = await repo.current('production');

    expect(inForce.stored).toBe(false);
    expect(inForce.rejected.map((entry) => entry.version)).toEqual([3, 2, 1]);
    expect(inForce.rejected[0]?.errors.map((error) => error.field)).toContain('gateUnscoredPolicy');
    expect(inForce.rejected[1]?.errors.map((error) => error.field)).toContain('gateStaleVerdictCheck');
    expect((await repo.get(1, 'production'))?.valid).toBe(false);
    expect((await repo.resolver([1], 'production'))(1)).toBeUndefined();
  });

  it('still rejects an admin submission that lacks a gate field or carries an invalid one', async () => {
    await repo.install('production');
    const { gateUnscoredPolicy: _p, ...noPolicy } = submission();
    const { gateStaleVerdictCheck: _s, ...noStale } = submission();

    const missingPolicy = await repo.update(noPolicy as DriftConfiguration, ADMIN, 'production');
    const missingStale = await repo.update(noStale as DriftConfiguration, ADMIN, 'production');
    const invalid = await repo.update(
      submission({ gateUnscoredPolicy: 'MAYBE' as unknown as 'PASS' }),
      ADMIN,
      'production',
    );

    expect(missingPolicy.accepted).toBe(false);
    expect(missingPolicy.errors.map((error) => error.field)).toContain('gateUnscoredPolicy');
    expect(missingStale.accepted).toBe(false);
    expect(missingStale.errors.map((error) => error.field)).toContain('gateStaleVerdictCheck');
    expect(invalid.accepted).toBe(false);
    expect(await repo.versions()).toEqual([1]);
  });
});

/* -------------------------------------------------------------------------- */
/* The version lineage                                                        */
/* -------------------------------------------------------------------------- */

describe('the version lineage (Req 9.4, 9.6)', () => {
  it('stores the install-time defaults as version 1 (Req 9.6)', async () => {
    const installed = await repo.install('production');

    expect(installed.stored).toBe(true);
    expect(installed.configuration).toEqual(defaultConfiguration());
    expect(await repo.versions()).toEqual([1]);
  });

  it('is idempotent on install', async () => {
    await repo.install('production');
    await repo.install('production');
    expect(await repo.versions()).toEqual([1]);
  });

  it('counts an accepted edit off the version in force and records the editor', async () => {
    await repo.install('production');
    const outcome = await repo.update(submission({ askThreshold: 0.5 }), ADMIN, 'production');

    expect(outcome.accepted).toBe(true);
    expect(outcome.stored).toBe(true);
    expect(outcome.configuration.version).toBe(2);
    expect(outcome.configuration.editedBy).toBe(ADMIN);
    expect(outcome.configuration.askThreshold).toBe(0.5);
  });

  it('keeps the lineage contiguous from version 1 even when the first write is an edit', async () => {
    // No `install` call: the first edit still has to leave version 1 answerable, or every Verdict
    // decided before it would replay as CONFIG_UNAVAILABLE.
    const outcome = await repo.update(submission({ askThreshold: 0.5 }), ADMIN, 'production');

    expect(outcome.configuration.version).toBe(2);
    expect(await repo.versions()).toEqual([1, 2]);
    expect((await repo.get(1, 'production'))?.configuration).toEqual(defaultConfiguration());
  });

  it('writes nothing when a submission fails validation, leaving the version in force (Req 9.3)', async () => {
    await repo.install('production');
    const outcome = await repo.update(
      submission({ askThreshold: 0.9, blockThreshold: 0.2 }),
      ADMIN,
      'production',
    );

    expect(outcome.accepted).toBe(false);
    expect(outcome.stored).toBe(false);
    expect(outcome.errors.length).toBeGreaterThan(0);
    expect(outcome.configuration).toEqual(defaultConfiguration());
    expect(await repo.versions()).toEqual([1]);
  });

  it('ignores a submitted version and editor, so an admin cannot pin or rewrite history', async () => {
    await repo.install('production');
    const outcome = await repo.update(
      submission({ version: 99, editedBy: 'someone-else' }),
      ADMIN,
      'production',
    );

    expect(outcome.configuration.version).toBe(2);
    expect(outcome.configuration.editedBy).toBe(ADMIN);
  });

  it('leaves every earlier version readable and unchanged', async () => {
    await repo.install('production');
    await repo.update(submission({ askThreshold: 0.5 }), ADMIN, 'production');
    await repo.update(submission({ askThreshold: 0.6 }), ADMIN, 'production');

    expect(await repo.versions()).toEqual([1, 2, 3]);
    expect((await repo.get(1, 'production'))?.configuration.askThreshold).toBe(0.4);
    expect((await repo.get(2, 'production'))?.configuration.askThreshold).toBe(0.5);
  });

  it('treats an identical collision on a version number as already done', async () => {
    await repo.install('production');
    const first = await repo.update(submission({ askThreshold: 0.5 }), ADMIN, 'production');

    // Roll the pointer back as though its write had been lost; the version document stands.
    kvs.seed(kvsKey(CONFIG_NAMESPACE, ['latest']), {
      schema: 1,
      storedAt: INSTANT,
      expiresAtMs: null,
      payload: { version: 1 },
    });

    const retry = await repo.update(submission({ askThreshold: 0.5 }), ADMIN, 'production');
    expect(retry.accepted).toBe(true);
    expect(retry.stored).toBe(false);
    expect(retry.configuration.version).toBe(first.configuration.version);
  });

  it('reports a divergent collision on a version number as a conflict', async () => {
    await repo.install('production');
    await repo.update(submission({ askThreshold: 0.5 }), ADMIN, 'production');

    kvs.seed(kvsKey(CONFIG_NAMESPACE, ['latest']), {
      schema: 1,
      storedAt: INSTANT,
      expiresAtMs: null,
      payload: { version: 1 },
    });

    // Overwriting would rewrite the configuration a stored Verdict already cites.
    await expect(
      repo.update(submission({ askThreshold: 0.65 }), ADMIN, 'production'),
    ).rejects.toMatchObject({ name: 'KvsRepositoryError', fault: 'CONFLICT' });
  });

  it('recovers the newest version by scan when the pointer is lost', async () => {
    await repo.install('production');
    await repo.update(submission({ askThreshold: 0.5 }), ADMIN, 'production');
    await kvs.client.delete(kvsKey(CONFIG_NAMESPACE, ['latest']));

    // A lost pointer must not mint a second version 1 beside the existing lineage.
    expect((await repo.current('production')).configuration.version).toBe(2);
    const next = await repo.update(submission({ askThreshold: 0.6 }), ADMIN, 'production');
    expect(next.configuration.version).toBe(3);
  });

  it('accepts any valid generated configuration and reads it back unchanged', async () => {
    await fc.assert(
      fc.asyncProperty(driftConfigurationArb(), async (generated) => {
        if (validateConfiguration(generated, 'production').length > 0) return true;

        const store = createInMemoryKvs();
        const repository = createConfigRepository({ client: store.client, now: () => INSTANT });
        const outcome = await repository.update(generated, ADMIN, 'production');
        const inForce = await repository.current('production');

        return (
          outcome.accepted &&
          inForce.stored &&
          inForce.rejected.length === 0 &&
          inForce.configuration.askThreshold === generated.askThreshold &&
          inForce.configuration.blockThreshold === generated.blockThreshold &&
          inForce.configuration.version === outcome.configuration.version
        );
      }),
      { numRuns: 50 },
    );
  });
});

/* -------------------------------------------------------------------------- */
/* The replay resolver                                                        */
/* -------------------------------------------------------------------------- */

describe('the replay resolver (Req 18.5)', () => {
  const verdictRecord = (configVersion: number): DecisionRecord => ({
    id: `r-${configVersion}`,
    kind: 'VERDICT',
    workItemKey: 'PAY-137',
    verdict: {
      id: `v-${configVersion}`,
      action: 'ALLOW',
      driftScore: 0,
      componentScores: {
        scope: { value: 0 },
        criteria: { value: 0 },
        blast: { value: 0 },
      },
      matchedRules: [],
      reasonCodes: [],
      decidingRule: 'THRESHOLD',
      contractVersion: 1,
      contractHash: 'a'.repeat(64),
      changeSetHash: 'b'.repeat(64),
      configVersion,
      authorshipType: 'HUMAN',
      preflight: false,
      coverageProvider: 'DETERMINISTIC',
      surface: 'PANEL',
      createdAt: INSTANT,
    },
    writeBackState: 'DONE',
    actor: 'acct-1',
    createdAt: INSTANT,
  });

  it('resolves a stored valid version for replay', async () => {
    await repo.install('production');
    const configFor = await repo.resolver([1], 'production');

    expect(configFor(1)?.version).toBe(1);
    const results = replayDecisions([verdictRecord(1)], configFor);
    expect(results[0]?.reasons).not.toContain('CONFIG_UNAVAILABLE');
  });

  it('answers undefined for a version that fails validation, so replay stays indeterminate', async () => {
    seedVersion(kvs, 1, submission({ coverageProvider: 'STUB' }));
    const configFor = await repo.resolver([1], 'production');

    expect(configFor(1)).toBeUndefined();
    const results = replayDecisions([verdictRecord(1)], configFor);
    // Better an honest INDETERMINATE than a verdict re-derived from a configuration this
    // repository would refuse to decide with.
    expect(results[0]?.status).toBe('INDETERMINATE');
    expect(results[0]?.reasons).toContain('CONFIG_UNAVAILABLE');
  });

  it('answers undefined for a version that was never stored', async () => {
    await repo.install('production');
    const configFor = await repo.resolver([1, 7], 'production');

    expect(configFor(7)).toBeUndefined();
  });

  it('ignores unusable version numbers in the request', async () => {
    await repo.install('production');
    const configFor = await repo.resolver([0, -3, 1.5, 1], 'production');

    expect(configFor(1)?.version).toBe(1);
    expect(configFor(0)).toBeUndefined();
  });
});

/* -------------------------------------------------------------------------- */
/* Registered agents                                                          */
/* -------------------------------------------------------------------------- */

describe('registered agents (Req 4.3)', () => {
  it('reads the agent accounts from the version in force', async () => {
    await repo.update(
      submission({ registeredAgentAccountIds: ['acct-bot-b', 'acct-bot-a'] }),
      ADMIN,
      'production',
    );

    expect(await repo.registeredAgents('production')).toEqual(['acct-bot-a', 'acct-bot-b']);
  });

  it('changes them as a normal versioned edit, so a Verdict can cite the version that decided', async () => {
    await repo.install('production');
    const outcome = await repo.setRegisteredAgents(['acct-bot-a'], ADMIN, 'production');

    expect(outcome.accepted).toBe(true);
    expect(outcome.configuration.version).toBe(2);
    expect(outcome.configuration.registeredAgentAccountIds).toEqual(['acct-bot-a']);
    // The previous version still says what it said.
    expect((await repo.get(1, 'production'))?.configuration.registeredAgentAccountIds).toEqual([]);
  });

  it('rejects a blank account id through the same validation as any other field', async () => {
    await repo.install('production');
    const outcome = await repo.setRegisteredAgents(['  '], ADMIN, 'production');

    expect(outcome.accepted).toBe(false);
    expect(outcome.errors.map((error) => error.field)).toContain('registeredAgentAccountIds');
    expect(await repo.versions()).toEqual([1]);
  });

  it('reports no agents when nothing is stored, rather than guessing', async () => {
    expect(await repo.registeredAgents('production')).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Policy rules                                                               */
/* -------------------------------------------------------------------------- */

describe('Policy_Rules (Req 10.3)', () => {
  const change: ChangeSet = {
    changeSetHash: 'c'.repeat(64),
    workItemKey: 'PAY-137',
    changedPaths: ['db/migrations/004_add_refunds.sql'],
    diffSummary: 'one migration added',
    commitMessages: [],
    authorshipType: 'HUMAN',
    agentOperator: null,
    source: 'PULL_REQUEST',
  };

  it('stores a rule and hands it back in the shape the matcher consumes', async () => {
    const written = await repo.putPolicyRule(rule());
    expect(written.accepted).toBe(true);

    const { rules, rejected } = await repo.policyRules();
    expect(rejected).toEqual([]);

    const evaluation = matchPolicyRules(change, rules);
    expect(evaluation.matches.map((entry) => entry.ruleId)).toEqual(['deny-migrations']);
    expect(evaluation.faults).toEqual([]);
  });

  it('rejects an invalid rule without writing it (Req 9.3)', async () => {
    const written = await repo.putPolicyRule(rule({ pattern: 'db/[unterminated' }));

    expect(written.accepted).toBe(false);
    expect(written.rule).toBeNull();
    expect(written.errors.map((error) => error.field)).toContain('pattern');
    expect((await repo.policyRules()).rules).toEqual([]);
  });

  it('keys a rule by the digest of its id, so any admin-authored id is storable', async () => {
    await repo.putPolicyRule(rule({ id: 'api/*-deny', pattern: 'src/api/**', action: 'REQUIRE_APPROVAL' }));

    expect(kvs.keys()).toContain(kvsKey(POLICY_NAMESPACE, [policyRuleDigest('api/*-deny')]));
    expect((await repo.policyRules()).rules[0]?.id).toBe('api/*-deny');
  });

  it('replaces a rule with the same id rather than accumulating duplicates', async () => {
    await repo.putPolicyRule(rule({ action: 'DENY' }));
    await repo.putPolicyRule(rule({ action: 'REQUIRE_APPROVAL' }));

    const { rules } = await repo.policyRules();
    expect(rules).toHaveLength(1);
    expect(rules[0]?.action).toBe('REQUIRE_APPROVAL');
  });

  it('returns rules in a stable order by id', async () => {
    await repo.putPolicyRule(rule({ id: 'zeta', pattern: 'src/z/**' }));
    await repo.putPolicyRule(rule({ id: 'alpha', pattern: 'src/a/**' }));

    expect((await repo.policyRules()).rules.map((entry) => entry.id)).toEqual(['alpha', 'zeta']);
  });

  it('reports a stored rule that will not parse rather than dropping it silently', async () => {
    await repo.putPolicyRule(rule());
    kvs.seed(kvsKey(POLICY_NAMESPACE, [policyRuleDigest('damaged')]), {
      schema: 1,
      storedAt: INSTANT,
      expiresAtMs: null,
      payload: { rule: { id: 'damaged', pattern: '', action: 'DENY' } },
    });

    const { rules, rejected } = await repo.policyRules();
    // A DENY rule that quietly vanished is indistinguishable from one never authored, so the
    // caller is told and can fail closed.
    expect(rules.map((entry) => entry.id)).toEqual(['deny-migrations']);
    expect(rejected.map((entry) => entry.id)).toEqual(['damaged']);
  });

  it('reports an unreadable stored rule document', async () => {
    kvs.seed(kvsKey(POLICY_NAMESPACE, [policyRuleDigest('x')]), {
      schema: 1,
      storedAt: INSTANT,
      expiresAtMs: null,
      payload: { rule: 'nonsense' },
    });

    const { rules, rejected } = await repo.policyRules();
    expect(rules).toEqual([]);
    expect(rejected).toEqual([{ id: null, errors: [{ field: 'rule', message: 'stored rule is unreadable' }] }]);
  });

  it('deletes a rule, and deleting an absent one is not an error', async () => {
    await repo.putPolicyRule(rule());
    await repo.deletePolicyRule('deny-migrations');
    await repo.deletePolicyRule('never-existed');

    expect((await repo.policyRules()).rules).toEqual([]);
  });

  it('stores no field the data model does not declare', async () => {
    await repo.putPolicyRule({
      ...rule(),
      note: 'internal token ghp_abcdefghij1234567890',
    } as unknown as PolicyRule);

    const stored = JSON.stringify(kvs.raw(kvsKey(POLICY_NAMESPACE, [policyRuleDigest('deny-migrations')])));
    expect(stored).not.toContain('note');
    expect(stored).not.toContain('ghp_abcdefghij1234567890');
  });
});

/* -------------------------------------------------------------------------- */
/* Protected areas                                                            */
/* -------------------------------------------------------------------------- */

describe('Protected_Areas (Req 10.2)', () => {
  it('stores and reads back the admin globs in the shape the matcher consumes', async () => {
    await repo.setProtectedAreas({ globs: ['infra/**', 'src/auth/**'] });

    const areas = await repo.protectedAreas();
    expect(areas.globs).toEqual(['infra/**', 'src/auth/**']);
    expect(matchProtectedAreas({ changedPaths: ['src/auth/token.ts'] }, areas).hit).toBe(true);
  });

  it('trims, de-duplicates, and sorts the stored globs', async () => {
    const stored = await repo.setProtectedAreas({ globs: ['src/b/**', ' src/a/** ', 'src/b/**', ''] });
    expect(stored.globs).toEqual(['src/a/**', 'src/b/**']);
  });

  it('reads an unwritten document as no admin globs', async () => {
    expect(await repo.protectedAreas()).toEqual({ globs: [] });
  });

  it('reports a malformed document rather than reading it as nothing protected', async () => {
    kvs.seed(kvsKey('protected', ['areas']), {
      schema: 1,
      storedAt: INSTANT,
      expiresAtMs: null,
      payload: { globs: 'src/auth/**' },
    });

    // An empty list would silently retire the protected-area override: a fail-open.
    await expect(repo.protectedAreas()).rejects.toMatchObject({
      name: 'KvsRepositoryError',
      fault: 'MALFORMED',
    });
  });
});

/* -------------------------------------------------------------------------- */
/* What reaches storage                                                       */
/* -------------------------------------------------------------------------- */

describe('what reaches storage (Req 22.3)', () => {
  it('writes only configuration, policy, and protected-area keys', async () => {
    await repo.install('production');
    await repo.putPolicyRule(rule());
    await repo.setProtectedAreas({ globs: ['infra/**'] });

    for (const key of kvs.keys()) {
      expect(['config:', 'policy:', 'protected:'].some((prefix) => key.startsWith(prefix))).toBe(true);
    }
  });

  it('surfaces a storage failure rather than silently falling back to the defaults', async () => {
    kvs.failOnce('get');
    await expect(repo.current('production')).rejects.toMatchObject({ fault: 'STORAGE' });
  });
});
