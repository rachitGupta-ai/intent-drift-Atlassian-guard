/**
 * Sanity tests for the admin page resolver (Req 9.1, 9.2, 9.3, 9.4, 9.6, 18.1).
 *
 * The resolver owns no rules, so what is worth defending here is the *surfacing*: that a rejected
 * submission comes back with per-field errors and the configuration still in force, that a stored
 * version which no longer validates is reported rather than quietly used, and that a write is
 * refused unless Jira positively confirmed the caller administers the project — including when it
 * could not answer at all.
 *
 * The repository is a hand-written fake rather than the real one over a KVS: it keeps the version
 * lineage in a map and delegates every *decision* to the same core functions the real repository
 * calls (`applyConfigUpdate`, `validateConfiguration`, `validatePolicyRule`), so the behaviour
 * these tests lean on is the real behaviour, with no platform in the way. `seedVersion` writes
 * straight into the map, bypassing validation, which is the only way to produce the
 * invalid-stored-version case the read path has to report.
 *
 * Task 25.3: non-admin rejection, invalid config rejected with the last valid version retained,
 * version increment and editor recorded, and STUB rejected in production.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import {
  applyConfigUpdate,
  defaultConfiguration,
  validateConfiguration,
  validatePolicyRule,
  type SubmittedConfiguration,
} from '../../core/config';
import type {
  AccountId,
  Actor,
  DriftConfiguration,
  Environment,
  PolicyRule,
  ProtectedArea,
  SpendSummary,
} from '../../core/types';
import type { JiraResult } from '../../adapters/jira/jiraClient';
import type {
  ConfigUpdateOutcome,
  ConfigurationInForce,
  PolicyRuleRead,
  PolicyRuleWriteOutcome,
  RejectedConfiguration,
} from '../../adapters/storage/configRepository';

import {
  createAdminResolver,
  type AdminConfigStore,
  type AdminResolver,
  type AdminSpendReader,
} from './resolver';

/* -------------------------------------------------------------------------- */
/* Fakes                                                                      */
/* -------------------------------------------------------------------------- */

const INSTANT = '2025-03-10T12:00:00.000Z';
const ADMIN: AccountId = 'acct-admin';
const WORK_ITEM = 'IDG-1';

const humanAdmin: Actor = { accountId: ADMIN, origin: 'HUMAN_UI' };

/** The editable fields of a configuration, as an admin form would submit them. */
const submission = (overrides: Partial<DriftConfiguration> = {}): SubmittedConfiguration => ({
  ...defaultConfiguration(),
  ...overrides,
});

interface FakeStore extends AdminConfigStore {
  /** Every stored version, by number. Written straight for the invalid-stored-version case. */
  readonly versions: Map<number, DriftConfiguration>;
  readonly protectedDocument: { globs: string[]; readable: boolean };
  readonly storedRules: Map<string, PolicyRule>;
}

/**
 * An in-memory stand-in for `createConfigRepository`: immutable versions keyed by number, a
 * latest pointer implied by the highest key, and a read that walks back to the newest version
 * that still validates while reporting everything it skipped.
 */
const createFakeStore = (): FakeStore => {
  const versions = new Map<number, DriftConfiguration>();
  const storedRules = new Map<string, PolicyRule>();
  const protectedDocument = { globs: [] as string[], readable: true };

  const inForce = (environment: Environment): ConfigurationInForce => {
    const rejected: RejectedConfiguration[] = [];
    const newest = Math.max(0, ...versions.keys());

    for (let version = newest; version > 0; version -= 1) {
      const configuration = versions.get(version);
      if (configuration === undefined) continue;
      const errors = validateConfiguration(configuration, environment);
      if (errors.length === 0) return { configuration, stored: true, rejected };
      rejected.push({ version, errors });
    }

    return { configuration: defaultConfiguration(), stored: false, rejected };
  };

  const ensureBaseline = (environment: Environment): ConfigurationInForce => {
    const current = inForce(environment);
    if (current.stored) return current;
    versions.set(1, current.configuration);
    return { configuration: current.configuration, stored: true, rejected: current.rejected };
  };

  const update = async (
    submitted: SubmittedConfiguration,
    editor: AccountId,
    environment: Environment,
  ): Promise<ConfigUpdateOutcome> => {
    const baseline = ensureBaseline(environment);
    const result = applyConfigUpdate(baseline.configuration, submitted, editor, environment);
    if (!result.accepted) {
      return { accepted: false, configuration: result.configuration, errors: result.errors, stored: false };
    }
    versions.set(result.configuration.version, result.configuration);
    return { accepted: true, configuration: result.configuration, errors: [], stored: true };
  };

  return {
    versions,
    storedRules,
    protectedDocument,
    current: async (environment) => inForce(environment),
    install: async (environment) => ensureBaseline(environment),
    update,
    setRegisteredAgents: async (accountIds, editor, environment) => {
      const baseline = ensureBaseline(environment);
      return update(
        { ...baseline.configuration, registeredAgentAccountIds: [...accountIds] },
        editor,
        environment,
      );
    },
    registeredAgents: async (environment) => [
      ...new Set(inForce(environment).configuration.registeredAgentAccountIds),
    ].sort(),
    policyRules: async (): Promise<PolicyRuleRead> => ({
      rules: [...storedRules.values()].sort((left, right) => left.id.localeCompare(right.id)),
      rejected: [],
    }),
    putPolicyRule: async (rule): Promise<PolicyRuleWriteOutcome> => {
      const errors = validatePolicyRule(rule);
      if (errors.length > 0) return { accepted: false, rule: null, errors };
      storedRules.set(rule.id, rule);
      return { accepted: true, rule, errors: [] };
    },
    deletePolicyRule: async (id) => {
      storedRules.delete(id);
    },
    protectedAreas: async (): Promise<ProtectedArea> => {
      if (!protectedDocument.readable) {
        throw new Error('stored Protected_Areas document does not hold a glob list');
      }
      return { globs: [...protectedDocument.globs] };
    },
    setProtectedAreas: async (areas) => {
      protectedDocument.globs = [
        ...new Set(areas.globs.map((glob) => glob.trim()).filter((glob) => glob !== '')),
      ].sort();
      return { globs: [...protectedDocument.globs] };
    },
  };
};

/** The authority probe, answering whatever the test pins. */
const createFakeJira = (): {
  isProjectAdmin: (key: string, deadline: unknown) => Promise<JiraResult<boolean>>;
  answer: { value: JiraResult<boolean> | 'THROW' };
  calls: string[];
} => {
  const answer: { value: JiraResult<boolean> | 'THROW' } = { value: { ok: true, data: true } };
  const calls: string[] = [];

  return {
    answer,
    calls,
    isProjectAdmin: async (key) => {
      calls.push(key);
      if (answer.value === 'THROW') throw new Error('permission read failed');
      return answer.value;
    },
  };
};

const createFakeAudit = (): {
  recordConfigChange: (input: { configVersion: number; actor: unknown }) => Promise<never[]>;
  recorded: { configVersion: number; actor: unknown }[];
} => {
  const recorded: { configVersion: number; actor: unknown }[] = [];
  return {
    recorded,
    recordConfigChange: async (input) => {
      recorded.push({ configVersion: input.configVersion, actor: input.actor });
      return [] as never[];
    },
  };
};

const SUMMARY: SpendSummary = {
  monthToDateUsd: 2.5,
  reservedUsd: 0.25,
  budgetUsd: 15,
  callsTodayByInstall: { 'install-a': 12 },
  rateSource: 'STATIC',
};

const fakeSpend: AdminSpendReader = { usage: async () => SUMMARY };

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

let store: FakeStore;
let jira: ReturnType<typeof createFakeJira>;
let audit: ReturnType<typeof createFakeAudit>;

const build = (environment: Environment = 'development'): AdminResolver => {
  // `recordConfigChange` is satisfied structurally; the audit store's richer return type is not
  // what this surface reads.
  const recorder = audit as unknown as Parameters<typeof createAdminResolver>[0]['audit'];
  return createAdminResolver({
    store,
    jira,
    audit: recorder,
    spend: fakeSpend,
    environment,
    clock: () => 0,
    now: () => INSTANT,
    spendCounterStore: 'SQL',
  });
};

const write = { actor: humanAdmin, authorityWorkItemKey: WORK_ITEM } as const;

beforeEach(() => {
  store = createFakeStore();
  jira = createFakeJira();
  audit = createFakeAudit();
});

/* -------------------------------------------------------------------------- */
/* Reads                                                                      */
/* -------------------------------------------------------------------------- */

describe('reading the current configuration (Req 9.1, 9.6)', () => {
  it('seeds the install-time default on first read and returns the page state', async () => {
    const resolver = build();

    const result = await resolver.getConfiguration();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.configuration.version).toBe(1);
    expect(result.data.configuration.askThreshold).toBe(0.4);
    expect(result.data.configuration.blockThreshold).toBe(0.75);
    expect(result.data.stored).toBe(true);
    expect(result.data.initialized).toBe(true);
    expect(result.data.rejectedVersions).toEqual([]);
    expect(result.data.policyRules).toEqual([]);
    expect(result.data.protectedAreas).toEqual({ globs: [] });
    expect(result.data.protectedAreasReadable).toBe(true);
    expect(result.data.registeredAgents).toEqual([]);
    expect(result.data.warnings).toEqual([]);
    expect(store.versions.get(1)?.version).toBe(1);
  });

  it('reports a stored version that no longer validates rather than using it (Req 9.3)', async () => {
    store.versions.set(1, defaultConfiguration(ADMIN));
    // Written straight to storage: ASK above BLOCK could never have passed the write path.
    store.versions.set(2, { ...defaultConfiguration(ADMIN), version: 2, askThreshold: 0.9, blockThreshold: 0.2 });

    const result = await build().getConfiguration();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.configuration.version).toBe(1);
    expect(result.data.rejectedVersions.map((entry) => entry.version)).toEqual([2]);
    expect(result.data.rejectedVersions[0]?.errors.map((error) => error.field)).toContain(
      'askThreshold',
    );
    expect(result.data.warnings.map((warning) => warning.area)).toContain('CONFIGURATION');
  });

  it('reports an unreadable Protected_Areas document instead of showing an empty list', async () => {
    store.protectedDocument.readable = false;

    const result = await build().getConfiguration();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.protectedAreasReadable).toBe(false);
    expect(result.data.warnings.map((warning) => warning.area)).toContain('PROTECTED_AREAS');
  });
});

/* -------------------------------------------------------------------------- */
/* Configuration writes                                                       */
/* -------------------------------------------------------------------------- */

describe('a valid configuration update (Req 9.2, 9.4, 18.1)', () => {
  it('is accepted with the version bumped and the editing admin recorded', async () => {
    const admin = build();
    await admin.getConfiguration();

    const result = await admin.updateConfiguration({
      ...write,
      configuration: submission({ askThreshold: 0.5 }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.version).toBe(2);
    expect(result.data.editedBy).toBe(ADMIN);
    expect(result.data.configuration.askThreshold).toBe(0.5);
    expect(result.data.stored).toBe(true);
    expect(result.data.recorded).toBe(true);
    expect(store.versions.get(2)?.editedBy).toBe(ADMIN);
    expect(audit.recorded).toEqual([{ configVersion: 2, actor: humanAdmin }]);
  });
});

describe('an invalid configuration update (Req 9.3)', () => {
  it('is rejected per field, leaving the last valid version in effect', async () => {
    const admin = build();
    await admin.getConfiguration();

    const result = await admin.updateConfiguration({
      ...write,
      configuration: submission({ askThreshold: 0.9, blockThreshold: 0.2 }),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('VALIDATION_FAILED');
    expect(result.errors.map((error) => error.field)).toContain('askThreshold');
    // The last valid version, unchanged and still in force.
    expect(result.inForce?.version).toBe(1);
    expect(result.inForce?.askThreshold).toBe(0.4);
    expect(store.versions.size).toBe(1);
    expect(audit.recorded).toEqual([]);
  });

  it('rejects STUB coverage in production as a field error rather than crashing (Req 9.2)', async () => {
    const admin = build('production');
    await admin.getConfiguration();

    const result = await admin.updateConfiguration({
      ...write,
      configuration: submission({ coverageProvider: 'STUB' }),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('VALIDATION_FAILED');
    expect(result.errors.map((error) => error.field)).toContain('coverageProvider');
    expect(result.inForce?.coverageProvider).toBe('FORGE_LLM');
    expect(store.versions.size).toBe(1);
  });
});

describe('version lineage across successive edits (Req 9.3, 9.4)', () => {
  it('retains the last valid version after a rejection, and the next accepted edit follows it', async () => {
    const admin = build();
    await admin.getConfiguration();

    const first = await admin.updateConfiguration({
      ...write,
      configuration: submission({ askThreshold: 0.5 }),
    });
    const rejected = await admin.updateConfiguration({
      ...write,
      configuration: submission({ askThreshold: 0.9, blockThreshold: 0.2 }),
    });
    const second = await admin.updateConfiguration({
      ...write,
      configuration: submission({ askThreshold: 0.45 }),
    });

    expect(first.ok && first.data.version).toBe(2);
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    // The rejection reports version 2, the last valid one, as still in force.
    expect(rejected.inForce?.version).toBe(2);
    expect(rejected.inForce?.askThreshold).toBe(0.5);
    expect(second.ok && second.data.version).toBe(3);
    expect([...store.versions.keys()].sort()).toEqual([1, 2, 3]);
    expect(audit.recorded.map((entry) => entry.configVersion)).toEqual([2, 3]);
  });

  it('records the authenticated admin as editor, ignoring a submitted version or editor', async () => {
    const admin = build();
    await admin.getConfiguration();

    const result = await admin.updateConfiguration({
      ...write,
      configuration: {
        ...submission({ askThreshold: 0.5 }),
        version: 99,
        editedBy: 'acct-someone-else',
      } as SubmittedConfiguration,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.version).toBe(2);
    expect(result.data.editedBy).toBe(ADMIN);
    expect(store.versions.has(99)).toBe(false);
  });
});

describe('coverage provider STUB by environment (Req 9.2)', () => {
  it('is accepted outside production', async () => {
    const admin = build('development');
    await admin.getConfiguration();

    const result = await admin.updateConfiguration({
      ...write,
      configuration: submission({ coverageProvider: 'STUB' }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.configuration.coverageProvider).toBe('STUB');
  });

  it('is reported, not used, when a STUB version is already stored in production', async () => {
    store.versions.set(1, defaultConfiguration(ADMIN));
    store.versions.set(2, { ...defaultConfiguration(ADMIN), version: 2, coverageProvider: 'STUB' });

    const result = await build('production').getConfiguration();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.configuration.version).toBe(1);
    expect(result.data.rejectedVersions.map((entry) => entry.version)).toEqual([2]);
    expect(result.data.rejectedVersions[0]?.errors.map((error) => error.field)).toContain(
      'coverageProvider',
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Authority                                                                  */
/* -------------------------------------------------------------------------- */

describe('authority to change enforcement thresholds (Req 9.1)', () => {
  it('refuses a caller who does not administer the project', async () => {
    jira.answer.value = { ok: true, data: false };
    const admin = build();
    await admin.getConfiguration();

    const result = await admin.updateConfiguration({
      ...write,
      configuration: submission({ askThreshold: 0.5 }),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('NOT_AUTHORIZED');
    expect(store.versions.size).toBe(1);
    expect(audit.recorded).toEqual([]);
  });

  it('refuses an authority it could not resolve, never treating it as a pass', async () => {
    jira.answer.value = {
      ok: false,
      failure: {
        kind: 'TRANSIENT_ERROR',
        cause: 'HTTP',
        operation: 'getPermissions',
        status: 503,
        attempts: 3,
      },
    };
    const admin = build();
    await admin.getConfiguration();

    const result = await admin.updateConfiguration({
      ...write,
      configuration: submission({ askThreshold: 0.5 }),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('AUTHORITY_UNRESOLVED');
    expect(result.detail).toBe('TRANSIENT_ERROR');
    expect(store.versions.size).toBe(1);
  });

  it('refuses when the probe throws and when no reference work item was given', async () => {
    jira.answer.value = 'THROW';
    const admin = build();

    const thrown = await admin.updateConfiguration({
      ...write,
      configuration: submission({ askThreshold: 0.5 }),
    });
    const unreferenced = await admin.updateConfiguration({
      actor: humanAdmin,
      authorityWorkItemKey: '  ',
      configuration: submission({ askThreshold: 0.5 }),
    });

    expect(thrown.ok).toBe(false);
    expect(unreferenced.ok).toBe(false);
    if (thrown.ok || unreferenced.ok) return;
    expect(thrown.reason).toBe('AUTHORITY_UNRESOLVED');
    expect(unreferenced.reason).toBe('AUTHORITY_UNRESOLVED');
    // The unreferenced request never reached Jira at all.
    expect(jira.calls).toEqual([WORK_ITEM]);
  });

  it('refuses a configuration change that did not come from a human admin interaction', async () => {
    const admin = build();

    const result = await admin.updateConfiguration({
      actor: { accountId: 'acct-agent', origin: 'ROVO_AGENT' },
      authorityWorkItemKey: WORK_ITEM,
      configuration: submission({ askThreshold: 0.5 }),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('ORIGIN_NOT_PERMITTED');
    expect(jira.calls).toEqual([]);
    expect(store.versions.size).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Policy_Rules and agents                                                    */
/* -------------------------------------------------------------------------- */

describe('Policy_Rule and registered-agent writes (Req 4.3, 9.3, 10.3)', () => {
  it('surfaces a pattern syntax error against the pattern field', async () => {
    const result = await build().putPolicyRule({
      ...write,
      rule: { id: 'deny-migrations', pattern: 'db/[migrations/**', action: 'DENY' },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('VALIDATION_FAILED');
    expect(result.errors.map((error) => error.field)).toEqual(['pattern']);
    expect(store.storedRules.size).toBe(0);
  });

  it('stores a valid rule and the registered agents as a versioned configuration edit', async () => {
    const admin = build();
    await admin.getConfiguration();

    const rule: PolicyRule = { id: 'deny-migrations', pattern: 'db/migrations/**', action: 'DENY' };
    const stored = await admin.putPolicyRule({ ...write, rule });
    const agents = await admin.setRegisteredAgents({ ...write, accountIds: ['acct-bot'] });

    expect(stored.ok).toBe(true);
    expect(agents.ok).toBe(true);
    if (!stored.ok || !agents.ok) return;
    expect(stored.data.rule).toEqual(rule);
    expect(agents.data.version).toBe(2);
    expect(agents.data.configuration.registeredAgentAccountIds).toEqual(['acct-bot']);
    expect(audit.recorded).toEqual([{ configVersion: 2, actor: humanAdmin }]);
  });
});

/* -------------------------------------------------------------------------- */
/* Spend                                                                      */
/* -------------------------------------------------------------------------- */

describe('the spend panel (Req 9.1)', () => {
  it('reports usage, reservations, rate source, and the overshoot bound', async () => {
    const sql = await build().getSpendUsage();

    expect(sql.ok).toBe(true);
    if (!sql.ok) return;
    expect(sql.data.month).toBe('2025-03');
    expect(sql.data.day).toBe('2025-03-10');
    expect(sql.data.summary).toEqual(SUMMARY);
    expect(sql.data.reservedUsd).toBe(0.25);
    expect(sql.data.rateSource).toBe('STATIC');
    expect(sql.data.monthlyBudgetUsd).toBe(15);
    expect(sql.data.dailyCallCap).toBe(200);
    // The SQL path applies a reservation in one conditional statement; it cannot overshoot.
    expect(sql.data.overshootBoundUsd).toBe(0);
    expect(sql.data.maxReservationUsd).toBeGreaterThan(0);

    const sharded = createAdminResolver({
      store,
      jira,
      audit: audit as unknown as Parameters<typeof createAdminResolver>[0]['audit'],
      spend: fakeSpend,
      environment: 'development',
      clock: () => 0,
      now: () => INSTANT,
      spendCounterStore: 'KVS_SHARDED',
      spendShards: 4,
    });
    const fallback = await sharded.getSpendUsage();

    expect(fallback.ok).toBe(true);
    if (!fallback.ok) return;
    expect(fallback.data.overshootBoundUsd).toBeCloseTo(4 * (fallback.data.maxReservationUsd ?? 0), 9);
  });

  it('exports the same view as JSON and refuses an unusable month', async () => {
    const admin = build();

    const exported = await admin.exportUsageJson();
    const badMonth = await admin.getSpendUsage({ month: 'March' });

    expect(exported.ok).toBe(true);
    expect(badMonth.ok).toBe(false);
    if (!exported.ok || badMonth.ok) return;
    expect(exported.data.generatedAt).toBe(INSTANT);
    expect(JSON.parse(exported.data.json)).toMatchObject({ month: '2025-03', summary: SUMMARY });
    expect(badMonth.reason).toBe('INVALID_REQUEST');
  });
});
