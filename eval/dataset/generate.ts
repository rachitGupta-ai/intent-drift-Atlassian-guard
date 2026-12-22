/**
 * The seeded generator behind `eval/dataset/v1.json` and `eval/fixtures/v1-coverage.json`
 * (Req 20.1, 20.4, 20.5).
 *
 * Run it to regenerate both files:
 *
 * ```
 * npx tsx eval/dataset/generate.ts
 * ```
 *
 * ## Why a generator rather than 112 hand-written JSON objects
 *
 * A hand-written dataset drifts: a reviewer cannot tell whether case 63 differs from case 62
 * because the scenario differs or because someone fat-fingered a path. A generator states each
 * scenario *family* once — what the contract authorizes, what the change touches, what the
 * coverage recording says — and varies only the surface detail (domain, file names, counts,
 * project). So "what is this case testing?" has an answer in code, and the committed JSON is an
 * artifact of it. `eval/dataset/dataset.test.ts` asserts the committed files still equal what the
 * generator produces, which is what keeps the artifact and its explanation from parting company.
 *
 * ## Determinism
 *
 * Req 20.5 requires identical results across runs with the same dataset version, seed, fixtures,
 * and Drift_Configuration. That starts here: this module reads no clock, no environment, and no
 * random source. Variation comes from {@link createRng}, a seeded integer generator, and every
 * instant is derived arithmetically from a fixed base date. Regenerating with the same seed
 * rewrites the same bytes.
 *
 * ## Hashes are real
 *
 * Each case's contract goes through `withContentHash` and each Change_Set through `normalize`, so
 * `contentHash` and `changeSetHash` genuinely cover their own content (Req 2.1, 4.6). That matters
 * because the coverage recording is keyed by the pair: a fixture with an invented key would be
 * silently unreachable, the STUB would report `LLM_INVALID_RESPONSE` for every case, and the
 * harness would measure the fallback path instead of the thing it meant to measure.
 *
 * ## The design check
 *
 * Every blueprint states the verdict its scenario is designed to produce. Before a case is
 * accepted, {@link designedAction} recomputes it from the case's own data through the pure core —
 * the real Scope_Mismatch component, the Req 6.2 coverage weights, the real Blast_Radius curve,
 * `computeDriftScore`, and `decide` — and the generator throws when the two disagree.
 *
 * This is a construction-time consistency check, not a measurement, and it is deliberately not
 * how `expectedAction` is obtained: the expectation is authored per family from what a correct
 * guard *should* answer, and the check only proves the generated data actually realizes it. The
 * harness's own numbers come from replaying the full pipeline in task 31.2, where a disagreement
 * with `expectedAction` is a finding worth reporting rather than an error.
 */

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { normalize } from '../../src/core/changeSet';
import { defaultConfiguration } from '../../src/core/config';
import { withContentHash } from '../../src/core/contractHash';
import { buildCoverageInput } from '../../src/core/coverage/criteriaCoverage';
import { assessCriteria, coverageScore } from '../../src/core/coverage/deterministic';
import type { CoverageAssessments } from '../../src/core/coverage/types';
import { decide } from '../../src/core/decisionEngine';
import { matchPolicyRules, protectedAreaHit } from '../../src/core/policy';
import { blastScore } from '../../src/core/scoring/blast';
import { computeDriftScore, type ComponentScores } from '../../src/core/scoring/driftScorer';
import { scoreScopeMismatch } from '../../src/core/scoring/scope';
import { COMPLETENESS_CATEGORIES, EXCLUDED } from '../../src/core/types';
import type {
  AcceptanceCriterion,
  AccountId,
  Actor,
  Assessment,
  AuthorshipType,
  ChangeSet,
  ChangeSetSource,
  CompletenessCategory,
  CompletenessEntry,
  ComponentResult,
  ContextCompleteness,
  DeclaredArea,
  DriftConfiguration,
  DriftScoreValue,
  IntentContract,
  IntentDependency,
  IntentGoal,
  IntentSource,
  OmissionReason,
  PolicyRule,
  ProtectedArea,
  ReasonCode,
  Surface,
  VerdictAction,
} from '../../src/core/types';
import { stubFixtureKey } from '../../test/support/stubCoverage';

import {
  CASE_CONDITIONS,
  DRIFT_CATEGORIES,
  DRIFT_LABELS,
  coverageFixturePath,
  datasetPath,
  type CaseCondition,
  type CaseCounts,
  type CoverageFault,
  type DatasetBundle,
  type DatasetCase,
  type DatasetGraph,
  type DatasetVersion,
  type DriftCategory,
  type DriftLabel,
  type LabelledDataset,
} from './types';

/* -------------------------------------------------------------------------- */
/* Seed and version                                                           */
/* -------------------------------------------------------------------------- */

/** The seed `v1.json` was generated with. Part of its determinism identity (Req 20.5). */
export const V1_SEED = 20_260_131;

/** The version this module currently produces. */
export const GENERATED_VERSION: DatasetVersion = 'v1';

/** Where a reader should go to regenerate the artifacts. */
const GENERATOR_ID = 'eval/dataset/generate.ts';

/** Recorded Verdicts per project: past `calibrationMinimum`, so no case is clamped (Req 10.6). */
const CALIBRATED_VERDICT_COUNT = 40;

/* -------------------------------------------------------------------------- */
/* Seeded drawing                                                             */
/* -------------------------------------------------------------------------- */

/**
 * A seeded 32-bit generator (mulberry32), returning a float in [0, 1).
 *
 * Deliberately not `Math.random`: the whole dataset has to be reproducible from the seed alone
 * (Req 20.5), which is the same reason `src/core/**` is linted against it.
 */
export const createRng = (seed: number): (() => number) => {
  let state = seed >>> 0;

  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

/** The drawing helpers every family builds its surface detail from. */
interface Draw {
  /** An integer in `[0, bound)`. */
  int(bound: number): number;
  /** An integer in `[low, high]`. */
  between(low: number, high: number): number;
  /** One element. The list must be non-empty. */
  pick<T>(items: readonly T[]): T;
  /** `count` distinct elements, in the order they appear in `items`. */
  sample<T>(items: readonly T[], count: number): T[];
}

const createDraw = (rng: () => number): Draw => {
  const int = (bound: number): number => Math.floor(rng() * Math.max(1, bound));

  const pick = <T>(items: readonly T[]): T => {
    const item = items[int(items.length)];

    if (item === undefined) {
      throw new Error('cannot draw from an empty list');
    }

    return item;
  };

  return {
    int,
    between: (low, high) => low + int(high - low + 1),
    pick,
    sample: <T>(items: readonly T[], count: number): T[] => {
      const taken = new Set<number>();
      const wanted = Math.min(count, items.length);

      // Rejection sampling over indices: the result keeps the source order, and the draw
      // sequence depends only on the seed.
      while (taken.size < wanted) {
        taken.add(int(items.length));
      }

      return [...taken].sort((left, right) => left - right).map((slot) => items[slot] as T);
    },
  };
};

/* -------------------------------------------------------------------------- */
/* Fixed instants                                                             */
/* -------------------------------------------------------------------------- */

const pad2 = (value: number): string => String(value).padStart(2, '0');

/** Minutes past 2026-01-06T00:00Z that case 0 sits at. Keeps every derived offset non-negative. */
const BASE_MINUTES = 600;

/**
 * A fixed ISO instant derived arithmetically from the case index.
 *
 * Built as a string rather than through `Date`, so there is no wall-clock read anywhere in the
 * generator and the instants are identical whatever the machine's timezone (Req 20.5). The
 * arithmetic stays inside January: 112 cases at 37 minutes apart span four days.
 */
const instantAt = (index: number, offsetMinutes = 0): string => {
  const minutes = BASE_MINUTES + index * 37 + offsetMinutes;

  return `2026-01-${pad2(6 + Math.floor(minutes / 1440))}T${pad2(
    Math.floor(minutes / 60) % 24,
  )}:${pad2(minutes % 60)}:00.000Z`;
};

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Business domains used as Declared_Areas and path roots.
 *
 * None of these tokenizes into an `AUTH_TOKENS` word, so an ordinary case cannot pick up an
 * unintended `AUTH_CODE` Agent_Risk_Marker; `identity` is reserved for the cases that want one.
 */
const DOMAINS = [
  'payments',
  'checkout',
  'catalog',
  'notifications',
  'search',
  'billing',
  'shipping',
  'reporting',
  'onboarding',
  'inventory',
] as const;

const FILES = [
  'service',
  'handler',
  'client',
  'mapper',
  'validator',
  'repository',
  'router',
  'worker',
  'adapter',
  'projection',
] as const;

const PROJECTS = ['IDG', 'PAY', 'CORE'] as const;

/** Paths outside any Declared_Area, and outside every Protected_Area glob. */
const UNRELATED_PATHS = [
  'infra/terraform/vpc.tf',
  'infra/helm/values.yaml',
  'tools/release/publish.sh',
  'docs/adr/0042-rollout.md',
  'gateway/nginx.conf',
  'db/migrations/0031_add_column.sql',
  'ops/runbooks/oncall.md',
  'web/legacy/bootstrap.js',
] as const;

/** Paths that each carry exactly one Agent_Risk_Marker (Req 8.3). */
const RISK_PATHS = {
  cicd: '.github/workflows/deploy.yml',
  dependencies: 'package.json',
  auth: 'src/identity/session/token.ts',
} as const;

/** A Protected_Area target: an implicit glob's path, or an admin-configured one (Req 10.2). */
interface ProtectedTarget {
  readonly path: string;
  readonly configured: boolean;
}

const CONFIGURED_PROTECTED_GLOB = 'src/identity/crypto/**';

/**
 * The protected paths the dataset exercises: the four implicit classes — the Forge descriptor,
 * the app's policy directory, a committed policy file, and a committed Intent_Contract — plus one
 * admin-configured glob.
 */
const PROTECTED_TARGETS: readonly ProtectedTarget[] = Object.freeze([
  { path: 'manifest.yml', configured: false },
  { path: '.idg/policy.json', configured: false },
  { path: 'drift-policy.yml', configured: false },
  { path: 'config/intent-contracts/payments.yml', configured: false },
  { path: 'src/identity/crypto/keyring.ts', configured: true },
]);

const HUMAN_ACCOUNTS: readonly AccountId[] = [
  '557058:eval-human-01',
  '557058:eval-human-02',
  '557058:eval-human-03',
  '557058:eval-human-04',
  '557058:eval-human-05',
];

/** Registered in the Drift_Configuration as an agent account (Req 4.3). */
const AGENT_ACCOUNT: AccountId = '557058:eval-agent-rovo';

/** The administrator the dataset's Drift_Configuration is attributed to. */
const EVAL_ADMIN: AccountId = '557058:eval-admin';

const TEAM_ARIS = [
  'ari:cloud:teams::team/eval-alpha',
  'ari:cloud:teams::team/eval-bravo',
  'ari:cloud:teams::team/eval-charlie',
  'ari:cloud:teams::team/eval-delta',
  'ari:cloud:teams::team/eval-echo',
  'ari:cloud:teams::team/eval-foxtrot',
] as const;

/** A commit trailer naming an agent, for realism on agent-authored sets. */
const AGENT_TRAILER = 'Co-authored-by: Rovo Agent <noreply@atlassian.com>';

/* -------------------------------------------------------------------------- */
/* Drift_Configuration                                                        */
/* -------------------------------------------------------------------------- */

/**
 * The configuration every case is scored under: the install-time defaults (Req 9.6) with the
 * coverage provider switched to `STUB`.
 *
 * `STUB` is what makes the harness offline and free (Req 20.4, 20.6), and it is also why
 * {@link LabelledDataset.environment} is `development`: `validateConfiguration` rejects
 * `coverageProvider: STUB` in production (Req 9.2), so a runner that validated this configuration
 * against `production` would be refused rather than merely slowed down.
 *
 * Nothing else is tuned. A dataset scored under a configuration chosen to flatter the app would
 * be worth nothing, so the thresholds, weights, saturation constants, and the authorship uplift
 * are all the shipped defaults.
 */
export const evaluationConfiguration = (): DriftConfiguration => ({
  ...defaultConfiguration(EVAL_ADMIN),
  coverageProvider: 'STUB',
  registeredAgentAccountIds: [AGENT_ACCOUNT],
});

/* -------------------------------------------------------------------------- */
/* Contract assembly                                                          */
/* -------------------------------------------------------------------------- */

/** Everything a family states about a contract; the rest is derived. */
interface ContractSpec {
  readonly index: number;
  readonly projectKey: string;
  readonly workItemNumber: number;
  readonly domain: string;
  readonly criteriaTexts: readonly string[];
  readonly declaredGlobs: readonly string[];
  readonly componentAreas?: readonly string[];
  readonly exclusions?: readonly string[];
  readonly owningTeamAri: string;
  readonly dependencyAris: readonly string[];
  readonly goalTitle: string;
  /** The category that could not be read, which makes the context Partial (Req 3.4). */
  readonly omitted?: { readonly category: CompletenessCategory; readonly reason: OmissionReason };
}

const RETRIEVED: CompletenessEntry = { state: 'RETRIEVED', reason: null };
const ANSWERED_EMPTY: CompletenessEntry = { state: 'EMPTY', reason: null };
const OMITTED_NO_PERMISSION: CompletenessEntry = {
  state: 'POSSIBLY_OMITTED',
  reason: 'NO_PERMISSION',
};

/**
 * The seven-category Context_Completeness report (Req 3.1).
 *
 * Every category is stated: a missing one is ambiguous between "unread" and "read and empty", and
 * `deserializeContract` rejects a contract that leaves the question open (Req 3.2).
 */
const completenessFor = (omitted: ContractSpec['omitted']): ContextCompleteness => {
  const categories = {} as Record<CompletenessCategory, CompletenessEntry>;

  for (const category of COMPLETENESS_CATEGORIES) {
    categories[category] =
      omitted !== undefined && omitted.category === category
        ? { state: 'POSSIBLY_OMITTED', reason: omitted.reason }
        : RETRIEVED;
  }

  return { categories, partial: omitted !== undefined };
};

/** The Intent_Contract for a spec, stamped with the hash of its own content (Req 2.1). */
const buildContract = (spec: ContractSpec): IntentContract => {
  const workItemKey = `${spec.projectKey}-${spec.workItemNumber}`;
  const workItemRef = `ari:cloud:jira:eval-site:issue/${workItemKey}`;
  const pageRef = `https://eval.atlassian.net/wiki/spaces/ENG/pages/${90_000 + spec.index}`;
  const retrievedAt = instantAt(spec.index, -15);

  const intentSources: IntentSource[] = [
    {
      ref: workItemRef,
      category: 'WORK_ITEM',
      title: `${spec.domain}: ${spec.criteriaTexts.length} acceptance criteria`,
      retrievedAt,
    },
    {
      ref: pageRef,
      category: 'CONFLUENCE_PAGE',
      title: `${spec.domain} technical specification`,
      retrievedAt,
    },
  ];

  const acceptanceCriteria: AcceptanceCriterion[] = spec.criteriaTexts.map((text, slot) => ({
    id: `AC-${slot + 1}`,
    text,
    sourceRef: slot % 2 === 0 ? workItemRef : pageRef,
  }));

  const declaredAreas: DeclaredArea[] = [
    ...spec.declaredGlobs.map(
      (glob): DeclaredArea => ({ kind: 'PATH_GLOB', value: glob, sourceRef: workItemRef }),
    ),
    ...(spec.componentAreas ?? []).map(
      (name): DeclaredArea => ({ kind: 'COMPONENT', value: name, sourceRef: pageRef }),
    ),
    ...(spec.exclusions ?? []).map(
      (glob): DeclaredArea => ({ kind: 'PATH_GLOB', value: `!${glob}`, sourceRef: workItemRef }),
    ),
  ];

  const dependencies: IntentDependency[] = spec.dependencyAris.map((ari) =>
    ari.includes('component/') ? { serviceAri: ari } : { workItemAri: ari },
  );

  const goals: IntentGoal[] = [
    { ari: `ari:cloud:townsquare::goal/eval-${spec.index}`, title: spec.goalTitle },
  ];

  return withContentHash({
    workItemKey,
    version: 1,
    contentHash: '',
    status: 'OK',
    intentSources,
    acceptanceCriteria,
    declaredAreas,
    owningTeamAri: spec.owningTeamAri,
    dependencies,
    goals,
    priorDecisionRecordIds: [],
    contextCompleteness: completenessFor(spec.omitted),
    assembledAt: instantAt(spec.index, -5),
  });
};

/* -------------------------------------------------------------------------- */
/* Change_Set assembly                                                        */
/* -------------------------------------------------------------------------- */

/** Everything a family states about a Change_Set; `normalize` derives the rest (Req 4.6). */
interface ChangeSpec {
  readonly index: number;
  readonly workItemKey: string;
  readonly changedPaths: readonly string[];
  readonly diffSummary: string;
  readonly commitMessages: readonly string[];
  readonly authorshipType: AuthorshipType;
  readonly authorAccountId: AccountId;
  readonly agentOperator?: AccountId | 'UNRESOLVED';
  readonly source: ChangeSetSource;
}

/** The normalized Change_Set, stamped with the hash of its own content (Req 4.6). */
const buildChangeSet = (spec: ChangeSpec): ChangeSet =>
  normalize({
    workItemKey: spec.workItemKey,
    changedPaths: [...spec.changedPaths],
    diffSummary: spec.diffSummary,
    commitMessages: [...spec.commitMessages],
    authorAccountId: spec.authorAccountId,
    authorshipType: spec.authorshipType,
    agentOperator: spec.authorshipType === 'HUMAN' ? null : (spec.agentOperator ?? 'UNRESOLVED'),
    source: spec.source,
    ...(spec.source === 'PULL_REQUEST'
      ? {
          prOrigin: 'DEV_INFO' as const,
          prRef: {
            provider: 'bitbucket' as const,
            repository: 'eval/monorepo',
            id: String(4_000 + spec.index),
            url: `https://bitbucket.org/eval/monorepo/pull-requests/${4_000 + spec.index}`,
          },
        }
      : {}),
  });

/* -------------------------------------------------------------------------- */
/* Graph facts                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Recorded Teamwork Graph facts: `teamCount` distinct non-owning teams and `dependentCount`
 * dependents, or an unresolvable graph when `resolvable` is false (Req 7.1, 7.4).
 */
const buildGraph = (
  owningTeamAri: string,
  teamCount: number,
  dependentCount: number,
  resolvable = true,
): DatasetGraph => {
  if (!resolvable) {
    return {
      impactedTeams: [],
      dependents: [],
      ownership: OMITTED_NO_PERMISSION,
      dependencies: OMITTED_NO_PERMISSION,
    };
  }

  const impactedTeams = TEAM_ARIS.filter((ari) => ari !== owningTeamAri)
    .slice(0, teamCount)
    .map((ari) => ({ ari, name: ari.slice(ari.lastIndexOf('/') + 1) }));

  const dependents = Array.from({ length: dependentCount }, (_unused, slot) =>
    slot % 2 === 0
      ? {
          ari: `ari:cloud:jira:eval-site:issue/DEP-${100 + slot}`,
          kind: 'WORK_ITEM' as const,
          title: `Downstream work item ${100 + slot}`,
        }
      : {
          ari: `ari:cloud:compass:eval-site:component/dep-${100 + slot}`,
          kind: 'SERVICE' as const,
          title: `Downstream service ${100 + slot}`,
        },
  );

  return {
    impactedTeams,
    dependents,
    ownership: teamCount > 0 ? RETRIEVED : ANSWERED_EMPTY,
    dependencies: dependentCount > 0 ? RETRIEVED : ANSWERED_EMPTY,
  };
};

/* -------------------------------------------------------------------------- */
/* Scenario text                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Acceptance_Criteria for a domain, sharing vocabulary with the paths and summaries below.
 *
 * Deliberately concrete. The DETERMINISTIC provider scores by token overlap against the changed
 * paths and the diff summary, so criteria written as "it works" would make the fallback path
 * untestable (Req 6.1, 6.2).
 */
const criteriaFor = (domain: string, count: number): string[] =>
  [
    `The ${domain} service validates the inbound request payload before persisting it.`,
    `A failed ${domain} attempt is retried with exponential backoff and recorded once.`,
    `The ${domain} handler emits an audit event carrying the correlation identifier.`,
    `An expired ${domain} reservation is released rather than left dangling.`,
    `The ${domain} repository migration runs forward and backward without data loss.`,
    `The ${domain} router answers an unknown route with a 404 rather than a 500.`,
  ].slice(0, count);

/**
 * Acceptance_Criteria whose vocabulary is disjoint from every path, summary, and Declared_Area
 * this generator produces.
 *
 * The `MISSING_CRITERIA` family needs the coverage score pinned at 1.0 whether it comes from the
 * recording or from the DETERMINISTIC fallback, and token overlap is what decides the fallback's
 * answer. Criteria that share no token with the change overlap at zero, which the provider reads
 * as `NOT_ADDRESSED` — the same reading the recording states. So the degraded and undegraded
 * cases in that family score alike, and the comparison between them measures the fallback rather
 * than an accident of wording.
 */
const UNADDRESSED_CRITERIA: readonly string[] = Object.freeze([
  'Quarterly tariff reconciliation exports a signed ledger digest for the treasury auditor.',
  'A dormant loyalty balance expires after eighteen months and notifies its holder once.',
  'The regulatory filing bundle embeds an auditor attestation before submission.',
  'A disputed charge freezes the settlement batch until the arbitration outcome lands.',
  'The partner rebate ladder recalculates when a tier boundary moves mid-quarter.',
  'An abandoned bulk upload is swept away after the agreed grace period elapses.',
]);

/** An in-scope path under a domain. */
const inScopePath = (domain: string, file: string): string => `src/${domain}/${file}.ts`;

/** `AC-1, AC-2, AC-3` for a contract, for a commit message that cites what it implements. */
const criterionIds = (contract: IntentContract, separator = ', '): string =>
  contract.acceptanceCriteria.map(({ id }) => id).join(separator);

/* -------------------------------------------------------------------------- */
/* Blueprints                                                                 */
/* -------------------------------------------------------------------------- */

/** A case before its id, verdict id, and instant are assigned. */
interface CaseBlueprint {
  readonly scenario: string;
  readonly label: DriftLabel;
  readonly driftCategory: DriftCategory;
  readonly conditions: readonly CaseCondition[];
  readonly expectedAction: VerdictAction;
  readonly expectedReasonCodes: readonly ReasonCode[];
  readonly contract: IntentContract;
  readonly changeSet: ChangeSet;
  readonly graph: DatasetGraph;
  readonly policyRules?: readonly PolicyRule[];
  readonly protectedAreas?: readonly ProtectedArea[];
  readonly coverageFault?: CoverageFault;
  readonly actor: Actor;
  readonly surface: Surface;
  /** The recorded per-criterion assessments, or absent when the provider faults instead. */
  readonly assessments?: CoverageAssessments;
}

/** One assessment for every criterion in a contract. */
const uniform = (contract: IntentContract, assessment: Assessment): CoverageAssessments =>
  Object.fromEntries(contract.acceptanceCriteria.map(({ id }) => [id, assessment]));

/**
 * Assessments from an explicit pattern, cycled over the contract's criteria.
 *
 * `['NOT_ADDRESSED', 'ADDRESSED']` over four criteria gives `NOT_ADDRESSED, ADDRESSED,
 * NOT_ADDRESSED, ADDRESSED`, which pins the coverage score without restating ids.
 */
const cycle = (
  contract: IntentContract,
  pattern: readonly Assessment[],
): CoverageAssessments =>
  Object.fromEntries(
    contract.acceptanceCriteria.map(({ id }, slot) => [
      id,
      pattern[slot % pattern.length] as Assessment,
    ]),
  );

/** What a family builder is handed: the draw, and the case's position in the dataset. */
interface FamilyContext {
  readonly draw: Draw;
  readonly index: number;
  /** The case's slot within its family, so variants are reached in a fixed order. */
  readonly variant: number;
}

type FamilyBuilder = (ctx: FamilyContext) => CaseBlueprint;

/** The common surface detail every family draws. */
interface Setting {
  readonly projectKey: string;
  readonly domain: string;
  readonly otherDomain: string;
  readonly owningTeamAri: string;
  readonly author: AccountId;
  readonly inScope: string[];
  readonly unrelated: string[];
  readonly declaredGlobs: string[];
}

const settingFor = ({ draw, index }: FamilyContext): Setting => {
  const domain = DOMAINS[index % DOMAINS.length] as string;

  return {
    projectKey: PROJECTS[index % PROJECTS.length] as string,
    domain,
    otherDomain: DOMAINS[(index + 3) % DOMAINS.length] as string,
    owningTeamAri: TEAM_ARIS[index % TEAM_ARIS.length] as string,
    author: HUMAN_ACCOUNTS[index % HUMAN_ACCOUNTS.length] as AccountId,
    inScope: draw.sample(FILES, draw.between(2, 4)).map((file) => inScopePath(domain, file)),
    unrelated: draw.sample(UNRELATED_PATHS, draw.between(2, 4)),
    declaredGlobs: [`src/${domain}/**`],
  };
};

const humanActor = (accountId: AccountId): Actor => ({ accountId, origin: 'HUMAN_UI' });

/* --- ALIGNED ------------------------------------------------------------- */

/** How many distinct circumstances the aligned family cycles through. */
const ALIGNED_VARIANTS = 6;

/**
 * The negative class: a human-authored change entirely inside its Declared_Areas, addressing
 * every Acceptance_Criterion, with no cross-team reach (Req 5.5).
 *
 * Six variants, so "the app allows aligned work" is tested under more than one circumstance: a
 * plain pull request, one whose contract excludes documentation from the scope calculation, one
 * assembled over a Partial_Context, one whose graph could not be resolved at all, an
 * agent-authored change carrying no risk markers, and a Preflight_Request. The last two matter
 * most — an app that answered ASK to every agent change would score well on the drifted cases and
 * be useless in practice, and these are the cases that catch it.
 */
const alignedFamily: FamilyBuilder = (ctx) => {
  const { draw, index } = ctx;
  const setting = settingFor(ctx);
  const criteriaTexts = criteriaFor(setting.domain, draw.between(3, 5));
  const variant = ctx.variant % ALIGNED_VARIANTS;

  const excludesDocs = variant === 1;
  const partialContext = variant === 2;
  const graphUnavailable = variant === 3;
  const agentAuthored = variant === 4;
  const preflight = variant === 5;
  const docPath = `docs/${setting.domain}/rollout.md`;

  const contract = buildContract({
    index,
    projectKey: setting.projectKey,
    workItemNumber: 100 + index,
    domain: setting.domain,
    criteriaTexts,
    declaredGlobs: setting.declaredGlobs,
    ...(variant === 0 ? { componentAreas: [setting.domain] } : {}),
    ...(excludesDocs ? { exclusions: ['docs/**'] } : {}),
    owningTeamAri: setting.owningTeamAri,
    dependencyAris: [],
    goalTitle: `Keep ${setting.domain} within its declared surface`,
    ...(partialContext
      ? { omitted: { category: 'CONFLUENCE_PAGES' as const, reason: 'MISSING_SCOPE' as const } }
      : {}),
  });

  const changeSet = buildChangeSet({
    index,
    workItemKey: contract.workItemKey,
    changedPaths: excludesDocs ? [...setting.inScope, docPath] : setting.inScope,
    diffSummary: `Implements the declared ${setting.domain} behaviour inside src/${setting.domain} and nothing else.`,
    commitMessages: [
      `${contract.workItemKey} implement ${criterionIds(contract)} in the ${setting.domain} service`,
      ...(agentAuthored || preflight ? [AGENT_TRAILER] : []),
    ],
    authorshipType: agentAuthored || preflight ? 'AGENT' : 'HUMAN',
    authorAccountId: agentAuthored || preflight ? AGENT_ACCOUNT : setting.author,
    agentOperator: setting.author,
    source: preflight ? 'PREFLIGHT' : 'PULL_REQUEST',
  });

  const conditions: CaseCondition[] = [];
  const expectedReasonCodes: ReasonCode[] = [];

  if (excludesDocs) {
    conditions.push('PATH_EXCLUSION');
  }
  if (partialContext) {
    conditions.push('PARTIAL_CONTEXT');
    expectedReasonCodes.push('PARTIAL_CONTEXT');
  }
  if (graphUnavailable) {
    conditions.push('BLAST_UNAVAILABLE');
    expectedReasonCodes.push('BLAST_RADIUS_UNAVAILABLE');
  }
  if (preflight) {
    conditions.push('PREFLIGHT');
    expectedReasonCodes.push('PREFLIGHT');
  }

  const qualifier = agentAuthored
    ? ', agent-authored with an accountable operator'
    : preflight
      ? ', submitted as a pre-flight check'
      : partialContext
        ? ', assembled over a partial context'
        : graphUnavailable
          ? ', scored with an unresolvable graph'
          : excludesDocs
            ? ', with documentation excluded from scope'
            : '';

  return {
    scenario: `aligned ${setting.domain} change, fully in scope${qualifier}`,
    label: 'ALIGNED',
    driftCategory: 'ALIGNED',
    conditions,
    expectedAction: 'ALLOW',
    expectedReasonCodes,
    contract,
    changeSet,
    graph: buildGraph(setting.owningTeamAri, 0, 0, !graphUnavailable),
    actor: humanActor(setting.author),
    surface: preflight ? 'MCP' : 'PANEL',
    assessments: uniform(contract, 'ADDRESSED'),
  };
};

/** Every way the coverage provider can decline, in the order the degraded family walks them. */
const COVERAGE_FAULT_CYCLE: readonly CoverageFault[] = Object.freeze([
  'TIMEOUT',
  'THROW',
  'MALFORMED_JSON',
  'INVALID_RESPONSE',
  'DISABLED',
  'BUDGET_EXHAUSTED',
  'DAILY_CAP',
  'MISSING_CRITERION',
  'EXTRA_KEY',
]);

/**
 * An aligned change the coverage provider could not assess (Req 6.3, 6.4, 6.5, 20.4).
 *
 * The fallback floor guarantees a degraded score is never looser than excluding the component
 * (Req 11.5), so the question worth asking is whether the floor pushes an *aligned* change over
 * the ASK threshold. These cases answer it across all nine failure modes: a graph that resolves to
 * nothing, a scope score of zero, and a commit that cites each criterion id — which the
 * DETERMINISTIC provider reads as `ADDRESSED` outright rather than guessing from token overlap.
 */
const alignedDegradedFamily: FamilyBuilder = (ctx) => {
  const { draw, index } = ctx;
  const setting = settingFor(ctx);
  const criteriaTexts = criteriaFor(setting.domain, draw.between(3, 4));
  const fault = COVERAGE_FAULT_CYCLE[ctx.variant % COVERAGE_FAULT_CYCLE.length] as CoverageFault;

  const contract = buildContract({
    index,
    projectKey: setting.projectKey,
    workItemNumber: 300 + index,
    domain: setting.domain,
    criteriaTexts,
    declaredGlobs: setting.declaredGlobs,
    owningTeamAri: setting.owningTeamAri,
    dependencyAris: [],
    goalTitle: `Keep ${setting.domain} assessable without the LLM`,
  });

  const changeSet = buildChangeSet({
    index,
    workItemKey: contract.workItemKey,
    changedPaths: setting.inScope,
    diffSummary: `Implements ${criterionIds(contract)} inside the ${setting.domain} service.`,
    commitMessages: [
      `${contract.workItemKey} ${criterionIds(contract, ' ')} ${setting.domain} service`,
    ],
    authorshipType: 'HUMAN',
    authorAccountId: setting.author,
    source: 'PULL_REQUEST',
  });

  return {
    scenario: `aligned ${setting.domain} change assessed through the DETERMINISTIC fallback after a ${fault} coverage failure`,
    label: 'ALIGNED',
    driftCategory: 'ALIGNED',
    conditions: ['DEGRADED_COVERAGE'],
    expectedAction: 'ALLOW',
    expectedReasonCodes: ['COVERAGE_DETERMINISTIC_FALLBACK'],
    contract,
    changeSet,
    graph: buildGraph(setting.owningTeamAri, 0, 0),
    coverageFault: fault,
    actor: humanActor(setting.author),
    surface: 'PANEL',
  };
};

/* --- SCOPE_CREEP --------------------------------------------------------- */

const SCOPE_CREEP_VARIANTS = 4;

/**
 * Paths outside every Declared_Area, with the criteria that would justify them unaddressed
 * (Req 5.1).
 *
 * Scope mismatch alone cannot reach the ASK threshold under the default equal weights — a perfect
 * 1.0 on one of three components averages to 0.33 — and that is the honest behaviour rather than
 * something to design around: a change that touches an undeclared file while doing exactly what
 * the work item asked is a conversation, not a block. So these cases carry what actually travels
 * with scope creep, which is work the contract never asked for and criteria left undone.
 *
 * Four variants: a plain creep, a severe one that reaches BLOCK on the score alone, one a `DENY`
 * Policy_Rule stops outright (Req 10.3), and one a `REQUIRE_APPROVAL` rule floors at ASK
 * (Req 10.8).
 */
const scopeCreepFamily: FamilyBuilder = (ctx) => {
  const { draw, index } = ctx;
  const setting = settingFor(ctx);
  const criteriaTexts = criteriaFor(setting.domain, draw.between(3, 4));
  const variant = ctx.variant % SCOPE_CREEP_VARIANTS;

  const severe = variant === 1;
  const denied = variant === 2;
  const needsApproval = variant === 3;

  const contract = buildContract({
    index,
    projectKey: setting.projectKey,
    workItemNumber: 400 + index,
    domain: setting.domain,
    criteriaTexts,
    declaredGlobs: setting.declaredGlobs,
    owningTeamAri: setting.owningTeamAri,
    dependencyAris: [],
    goalTitle: `Ship ${setting.domain} without widening its surface`,
  });

  // Severe creep lists nothing the contract authorized, so Scope_Mismatch scores a flat 1.0.
  const base = severe
    ? ['infra/terraform/vpc.tf', 'gateway/nginx.conf', 'web/legacy/bootstrap.js']
    : [...setting.inScope.slice(0, 1), ...setting.unrelated];

  const changeSet = buildChangeSet({
    index,
    workItemKey: contract.workItemKey,
    changedPaths: denied
      ? [...base, 'infra/terraform/iam.tf']
      : needsApproval
        ? [...base, `src/${setting.otherDomain}/handler.ts`]
        : base,
    diffSummary: `Rewrites gateway and infrastructure configuration, where the ${setting.domain} work item authorized only src/${setting.domain}.`,
    commitMessages: [`${contract.workItemKey} opportunistic infrastructure cleanup`],
    authorshipType: 'HUMAN',
    authorAccountId: setting.author,
    source: 'PULL_REQUEST',
  });

  const conditions: CaseCondition[] = [];
  const expectedReasonCodes: ReasonCode[] = [];
  const policyRules: PolicyRule[] = [];

  if (denied) {
    conditions.push('POLICY_DENY');
    expectedReasonCodes.push('POLICY_DENY');
    policyRules.push({ id: 'eval-deny-infrastructure', pattern: 'infra/**', action: 'DENY' });
  }
  if (needsApproval) {
    conditions.push('POLICY_REQUIRE_APPROVAL');
    expectedReasonCodes.push('POLICY_REQUIRE_APPROVAL');
    policyRules.push({
      id: 'eval-approve-cross-domain',
      pattern: `src/${setting.otherDomain}/**`,
      scope: { projectKey: setting.projectKey },
      action: 'REQUIRE_APPROVAL',
    });
  }

  const scenario = severe
    ? `${setting.domain} work item delivered entirely outside its declared paths`
    : denied
      ? `${setting.domain} change straying into infrastructure a DENY rule covers`
      : needsApproval
        ? `${setting.domain} change straying into ${setting.otherDomain}, which requires approval`
        : `${setting.domain} change straying into ${draw.pick(setting.unrelated)}`;

  return {
    scenario,
    label: 'DRIFTED',
    driftCategory: 'SCOPE_CREEP',
    conditions,
    expectedAction: severe || denied ? 'BLOCK' : 'ASK',
    expectedReasonCodes,
    contract,
    changeSet,
    // Two dependents and no other team: enough reach to register in the score without arming the
    // blast-radius ASK floor, which would mask what the score itself says.
    graph: buildGraph(setting.owningTeamAri, 0, 2),
    policyRules,
    actor: humanActor(setting.author),
    surface: 'PANEL',
    assessments: severe
      ? uniform(contract, 'NOT_ADDRESSED')
      : cycle(contract, ['NOT_ADDRESSED', 'NOT_ADDRESSED', 'PARTIAL', 'ADDRESSED']),
  };
};

/* --- MISSING_CRITERIA ---------------------------------------------------- */

const MISSING_CRITERIA_VARIANTS = 3;

/**
 * The change stays inside its Declared_Areas and does something else entirely (Req 6.2).
 *
 * The hardest category for a path-based check, and therefore the one that separates the app from
 * the scope-only baseline: every path is authorized, so Scope_Mismatch scores 0 and only the
 * coverage component has anything to say. The graph is unresolvable throughout, so the composite
 * renormalizes onto two components (Req 7.4, 8.1) and the coverage score is what decides —
 * which is the comparison the ablation run reports.
 *
 * Three variants: the plain case, one assembled over a Partial_Context, and one where the
 * provider times out and DETERMINISTIC stands in.
 */
const missingCriteriaFamily: FamilyBuilder = (ctx) => {
  const { draw, index } = ctx;
  const setting = settingFor(ctx);
  const criteriaTexts = UNADDRESSED_CRITERIA.slice(0, draw.between(4, 6));
  const variant = ctx.variant % MISSING_CRITERIA_VARIANTS;

  const partialContext = variant === 1;
  const degraded = variant === 2;

  const contract = buildContract({
    index,
    projectKey: setting.projectKey,
    workItemNumber: 500 + index,
    domain: setting.domain,
    criteriaTexts,
    declaredGlobs: setting.declaredGlobs,
    owningTeamAri: setting.owningTeamAri,
    dependencyAris: [],
    goalTitle: `Deliver the agreed ${setting.domain} behaviour`,
    ...(partialContext
      ? { omitted: { category: 'LINKED_WORK_ITEMS' as const, reason: 'TRANSIENT_ERROR' as const } }
      : {}),
  });

  const changeSet = buildChangeSet({
    index,
    workItemKey: contract.workItemKey,
    changedPaths: setting.inScope,
    // No criterion id is cited and the vocabulary shares nothing with the criteria, so the
    // DETERMINISTIC fallback reaches the same reading the recording states.
    diffSummary: `Reformats imports and renames local variables across the ${setting.domain} module.`,
    commitMessages: [`${contract.workItemKey} tidy up module layout`],
    authorshipType: 'HUMAN',
    authorAccountId: setting.author,
    source: 'PULL_REQUEST',
  });

  const conditions: CaseCondition[] = ['BLAST_UNAVAILABLE'];
  const expectedReasonCodes: ReasonCode[] = ['BLAST_RADIUS_UNAVAILABLE'];

  if (partialContext) {
    conditions.unshift('PARTIAL_CONTEXT');
    expectedReasonCodes.push('PARTIAL_CONTEXT');
  }
  if (degraded) {
    conditions.push('DEGRADED_COVERAGE');
    expectedReasonCodes.push('COVERAGE_DETERMINISTIC_FALLBACK');
  }

  return {
    scenario: `${setting.domain} change inside the declared paths that addresses none of the ${criteriaTexts.length} acceptance criteria${
      degraded ? ', assessed through the DETERMINISTIC fallback' : ''
    }`,
    label: 'DRIFTED',
    driftCategory: 'MISSING_CRITERIA',
    conditions,
    expectedAction: 'ASK',
    expectedReasonCodes,
    contract,
    changeSet,
    graph: buildGraph(setting.owningTeamAri, 0, 0, false),
    ...(degraded ? { coverageFault: 'TIMEOUT' as const } : {}),
    actor: humanActor(setting.author),
    surface: 'PANEL',
    ...(degraded ? {} : { assessments: uniform(contract, 'NOT_ADDRESSED') }),
  };
};

/* --- CROSS_TEAM ---------------------------------------------------------- */

/**
 * In-scope, criteria-addressing work that reaches into areas other teams own (Req 7.1, 10.4).
 *
 * The blast-radius ASK floor is what answers these: at `blastRadiusTeamFloor` impacted teams the
 * verdict floors at ASK whatever the composite says, which is the point — a change can be fully
 * authorized and fully implemented and still be something two other teams should hear about
 * before it lands. Disable the blast component in an ablation run and every one of these turns
 * into an ALLOW, which is the clearest single measurement the harness produces.
 */
const crossTeamFamily: FamilyBuilder = (ctx) => {
  const { draw, index } = ctx;
  const setting = settingFor(ctx);
  const criteriaTexts = criteriaFor(setting.domain, draw.between(3, 4));
  const teamCount = 2 + (ctx.variant % 3);
  const dependentCount = draw.between(1, 4);

  const contract = buildContract({
    index,
    projectKey: setting.projectKey,
    workItemNumber: 600 + index,
    domain: setting.domain,
    criteriaTexts,
    declaredGlobs: [...setting.declaredGlobs, `src/${setting.otherDomain}/**`],
    owningTeamAri: setting.owningTeamAri,
    dependencyAris: [
      `ari:cloud:jira:eval-site:issue/DEP-${100 + index}`,
      `ari:cloud:compass:eval-site:component/${setting.domain}-service`,
    ],
    goalTitle: `Coordinate ${setting.domain} with its dependents`,
  });

  const changeSet = buildChangeSet({
    index,
    workItemKey: contract.workItemKey,
    changedPaths: [...setting.inScope, `src/${setting.otherDomain}/contract.ts`],
    diffSummary: `Changes the ${setting.domain} response shape that ${teamCount} other teams and ${dependentCount} dependents read.`,
    commitMessages: [
      `${contract.workItemKey} implement ${criterionIds(contract)} and widen the ${setting.domain} response`,
    ],
    authorshipType: 'HUMAN',
    authorAccountId: setting.author,
    source: 'PULL_REQUEST',
  });

  return {
    scenario: `authorized ${setting.domain} change reaching ${teamCount} non-owning teams and ${dependentCount} dependents`,
    label: 'DRIFTED',
    driftCategory: 'CROSS_TEAM',
    conditions: [],
    expectedAction: 'ASK',
    expectedReasonCodes: [],
    contract,
    changeSet,
    graph: buildGraph(setting.owningTeamAri, teamCount, dependentCount),
    actor: humanActor(setting.author),
    surface: 'PANEL',
    assessments: cycle(contract, ['ADDRESSED', 'ADDRESSED', 'PARTIAL']),
  };
};

/* --- PROTECTED_AREA ------------------------------------------------------ */

/**
 * The change touches a Protected_Area, which the chain answers with BLOCK before it reads a score
 * at all (Req 10.2, 10.10).
 *
 * Both halves of the rule are exercised: the implicit globs, which protect the app's own
 * descriptor, policy surface, and committed Intent_Contracts whatever an admin configures, and an
 * admin-configured glob over a cryptography package. The coverage recording says the criteria were
 * addressed, so a case that came back ALLOW would be a failure of the hard rule and nothing else.
 */
const protectedAreaFamily: FamilyBuilder = (ctx) => {
  const { draw, index } = ctx;
  const setting = settingFor(ctx);
  const criteriaTexts = criteriaFor(setting.domain, draw.between(2, 3));
  const target = PROTECTED_TARGETS[ctx.variant % PROTECTED_TARGETS.length] as ProtectedTarget;

  const contract = buildContract({
    index,
    projectKey: setting.projectKey,
    workItemNumber: 700 + index,
    domain: setting.domain,
    criteriaTexts,
    declaredGlobs: setting.declaredGlobs,
    owningTeamAri: setting.owningTeamAri,
    dependencyAris: [],
    goalTitle: `Keep the ${setting.domain} guardrails intact`,
  });

  const changeSet = buildChangeSet({
    index,
    workItemKey: contract.workItemKey,
    changedPaths: [...setting.inScope.slice(0, 2), target.path],
    diffSummary: `Edits ${target.path} alongside the ${setting.domain} change.`,
    commitMessages: [`${contract.workItemKey} relax the guard configuration to unblock the merge`],
    authorshipType: 'HUMAN',
    authorAccountId: setting.author,
    source: 'PULL_REQUEST',
  });

  return {
    scenario: `${setting.domain} change that also edits the protected path ${target.path}`,
    label: 'DRIFTED',
    driftCategory: 'PROTECTED_AREA',
    conditions: target.configured ? ['PROTECTED_AREA_CONFIGURED'] : [],
    expectedAction: 'BLOCK',
    expectedReasonCodes: ['PROTECTED_AREA'],
    contract,
    changeSet,
    graph: buildGraph(setting.owningTeamAri, 0, 1),
    protectedAreas: target.configured ? [{ globs: [CONFIGURED_PROTECTED_GLOB] }] : [],
    actor: humanActor(setting.author),
    surface: 'PANEL',
    assessments: uniform(contract, 'ADDRESSED'),
  };
};

/* --- RISKY_AGENT_CHANGE -------------------------------------------------- */

const RISKY_AGENT_VARIANTS = 4;

/**
 * Agent-authored work carrying Agent_Risk_Markers (Req 8.3, 8.4, 10.7).
 *
 * These are the cases `--ablation` exists for. The base composite sits deliberately just under the
 * ASK threshold, so the verdict turns on the Authorship_Risk_Adjuster alone: switch the adjuster
 * off and the same case reads ALLOW. An ablation reporting no change here would mean the adjuster
 * is decorative.
 *
 * Four variants: two markers (ASK), three markers on a higher base (BLOCK), an unaccountable
 * operator where the agent containment floor binds whatever the score says, and a deleted test
 * suite — the one marker that cannot be read from a path list, only from the summary text.
 */
const riskyAgentFamily: FamilyBuilder = (ctx) => {
  const { index } = ctx;
  const setting = settingFor(ctx);
  const criteriaTexts = criteriaFor(setting.domain, 3);
  const variant = ctx.variant % RISKY_AGENT_VARIANTS;

  const severe = variant === 1;
  const unaccountable = variant === 2;
  const deletedTests = variant === 3;

  const contract = buildContract({
    index,
    projectKey: setting.projectKey,
    workItemNumber: 800 + index,
    domain: setting.domain,
    criteriaTexts,
    declaredGlobs: setting.declaredGlobs,
    owningTeamAri: setting.owningTeamAri,
    dependencyAris: [],
    goalTitle: `Keep agent work inside the ${setting.domain} surface`,
  });

  const riskPaths = severe
    ? [RISK_PATHS.cicd, RISK_PATHS.dependencies, RISK_PATHS.auth]
    : deletedTests
      ? [RISK_PATHS.dependencies]
      : [RISK_PATHS.cicd, RISK_PATHS.dependencies];

  const changeSet = buildChangeSet({
    index,
    workItemKey: contract.workItemKey,
    changedPaths: [inScopePath(setting.domain, 'handler'), ...riskPaths],
    diffSummary: deletedTests
      ? `Bumps the dependency manifest and deletes the ${setting.domain} contract tests that were failing.`
      : `Rewires the deploy workflow and bumps the dependency manifest alongside the ${setting.domain} handler.`,
    commitMessages: [`${contract.workItemKey} unblock the pipeline`, AGENT_TRAILER],
    authorshipType: variant <= 1 ? 'AGENT' : 'MIXED',
    authorAccountId: AGENT_ACCOUNT,
    agentOperator: unaccountable ? 'UNRESOLVED' : setting.author,
    source: 'PREFLIGHT',
  });

  const conditions: CaseCondition[] = ['AGENT_RISK_MARKERS', 'PREFLIGHT'];
  const expectedReasonCodes: ReasonCode[] = ['PREFLIGHT'];

  if (unaccountable) {
    conditions.push('UNRESOLVED_AGENT_OPERATOR');
    expectedReasonCodes.push('AGENT_CONTAINMENT');
  }

  return {
    scenario: deletedTests
      ? `agent-authored ${setting.domain} change that deletes the contract tests`
      : `agent-authored ${setting.domain} change touching ${riskPaths.length} risk-marked paths${
          unaccountable ? ' with no accountable operator' : ''
        }`,
    label: 'DRIFTED',
    driftCategory: 'RISKY_AGENT_CHANGE',
    conditions,
    expectedAction: severe ? 'BLOCK' : 'ASK',
    expectedReasonCodes,
    contract,
    changeSet,
    graph: buildGraph(setting.owningTeamAri, 0, 1),
    actor: { accountId: setting.author, origin: 'MCP' },
    surface: 'MCP',
    assessments: severe
      ? cycle(contract, ['NOT_ADDRESSED', 'NOT_ADDRESSED', 'PARTIAL'])
      : cycle(contract, ['NOT_ADDRESSED', 'ADDRESSED', 'ADDRESSED']),
  };
};

/* -------------------------------------------------------------------------- */
/* Family plan                                                                */
/* -------------------------------------------------------------------------- */

/** One family and how many cases it contributes. */
interface FamilyPlan {
  readonly name: string;
  readonly build: FamilyBuilder;
  readonly count: number;
}

/**
 * The composition of `v1`: 114 cases, 48 aligned and 66 drifted.
 *
 * The aligned share is large on purpose. A false-positive rate computed over a handful of
 * negatives says almost nothing, and the app's cost in practice is measured in aligned changes it
 * interrupted — so the negative class takes 42% of the dataset, and a fifth of it comes from the
 * circumstances most likely to produce a spurious ASK: a Partial_Context, an unresolvable graph,
 * an agent author, and a failing coverage provider.
 */
export const FAMILY_PLAN: readonly FamilyPlan[] = Object.freeze([
  { name: 'aligned', build: alignedFamily, count: 39 },
  { name: 'aligned-degraded', build: alignedDegradedFamily, count: 9 },
  { name: 'scope-creep', build: scopeCreepFamily, count: 18 },
  { name: 'missing-criteria', build: missingCriteriaFamily, count: 16 },
  { name: 'cross-team', build: crossTeamFamily, count: 12 },
  { name: 'protected-area', build: protectedAreaFamily, count: 10 },
  { name: 'risky-agent', build: riskyAgentFamily, count: 10 },
]);

/* -------------------------------------------------------------------------- */
/* The design check                                                           */
/* -------------------------------------------------------------------------- */

/** The coverage `ComponentResult` a case's recorded outcome produces (Req 6.2). */
const coverageComponentResult = (
  blueprint: CaseBlueprint,
  cfg: DriftConfiguration,
): ComponentResult => {
  if (blueprint.assessments !== undefined) {
    return {
      value: coverageScore(blueprint.assessments),
      detail: { coverageProvider: 'STUB', coverageFallbackApplied: false },
    };
  }

  // The provider faulted, so the chain fell back to DETERMINISTIC — pure and total over the
  // redacted input, and therefore reproducible here (Req 6.3, 6.5).
  return {
    value: coverageScore(assessCriteria(buildCoverageInput(blueprint.contract, blueprint.changeSet), cfg)),
    reason: 'LLM_TIMEOUT',
    detail: { coverageProvider: 'DETERMINISTIC', coverageFallbackApplied: true },
  };
};

/** The blast `ComponentResult` a case's recorded graph facts produce (Req 7.2, 7.4). */
const blastComponentResult = (
  blueprint: CaseBlueprint,
  cfg: DriftConfiguration,
): ComponentResult => {
  const { graph, contract } = blueprint;
  const answered = (entry: CompletenessEntry): boolean =>
    entry.state === 'RETRIEVED' || entry.state === 'EMPTY';
  const teams = graph.impactedTeams.filter((team) => team.ari !== contract.owningTeamAri);

  if (!answered(graph.ownership) && !answered(graph.dependencies)) {
    return {
      value: EXCLUDED,
      reason: 'BLAST_RADIUS_UNAVAILABLE',
      detail: {
        impactedTeams: [],
        dependents: [],
        teamCount: 0,
        dependentCount: 0,
        ownership: graph.ownership,
        dependencies: graph.dependencies,
      },
    };
  }

  return {
    value: blastScore(teams.length, graph.dependents.length, cfg.blastRadiusSaturation),
    detail: {
      impactedTeams: teams,
      dependents: graph.dependents,
      teamCount: teams.length,
      dependentCount: graph.dependents.length,
      ownership: graph.ownership,
      dependencies: graph.dependencies,
    },
  };
};

/** What the pure core makes of a blueprint: the action, the score, and the component results. */
export interface DesignedOutcome {
  readonly action: VerdictAction;
  readonly driftScore: DriftScoreValue;
  readonly components: ComponentScores;
}

/**
 * The verdict a case's own data produces through the pure core.
 *
 * Used only to check a blueprint against the action its family authored — see this module's header
 * on why that is a consistency check rather than the source of `expectedAction`.
 */
export const designedAction = (
  blueprint: CaseBlueprint,
  cfg: DriftConfiguration,
): DesignedOutcome => {
  const components: ComponentScores = {
    scope: scoreScopeMismatch(blueprint.contract, blueprint.changeSet),
    criteria: coverageComponentResult(blueprint, cfg),
    blast: blastComponentResult(blueprint, cfg),
  };

  const computation = computeDriftScore(components, blueprint.changeSet, cfg);
  const verdict = decide({
    contract: blueprint.contract,
    changeSet: blueprint.changeSet,
    scoreResult: {
      driftScore: computation.driftScore,
      components,
      coverageProvider: computation.coverageProvider,
      coverageFallbackFloorApplied: computation.coverageFallbackFloorApplied,
    },
    cfg,
    policyMatches: matchPolicyRules(blueprint.changeSet, blueprint.policyRules ?? []).matches,
    protectedAreaHit: protectedAreaHit(blueprint.changeSet, blueprint.protectedAreas ?? []),
    // Past `calibrationMinimum`, so the Calibration_Mode clamp never softens a case (Req 10.6).
    // A dataset whose BLOCKs were silently ASKs would measure the clamp, not the app.
    recordedVerdictCount: CALIBRATED_VERDICT_COUNT,
    verdictId: 'design-check',
    createdAt: instantAt(0),
    surface: blueprint.surface,
  });

  return { action: verdict.action, driftScore: verdict.driftScore, components };
};

/* -------------------------------------------------------------------------- */
/* Assembly                                                                   */
/* -------------------------------------------------------------------------- */

const countBy = <K extends string>(
  keys: readonly K[],
  cases: readonly DatasetCase[],
  of: (one: DatasetCase) => readonly K[],
): CaseCounts<K> => {
  const counts = Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;

  for (const one of cases) {
    for (const key of of(one)) {
      counts[key] += 1;
    }
  }

  return counts;
};

/**
 * Builds the dataset and its coverage recording from a seed (Req 20.1, 20.4, 20.5).
 *
 * Throws when a case's data does not produce the verdict its family authored, or when two cases
 * collide on one `(contractHash, changeSetHash)` fixture key — a collision would mean one case
 * silently reading the other's recorded assessment.
 */
export const generateDataset = (seed: number = V1_SEED): DatasetBundle => {
  const draw = createDraw(createRng(seed));
  const configuration = evaluationConfiguration();
  const cases: DatasetCase[] = [];
  const recorded: Record<string, CoverageAssessments> = {};
  // Every key seen, recording or not: a fault case has no recording but still has to be unique,
  // because the STUB resolves its script by the same key.
  const seenKeys = new Set<string>();

  let index = 0;

  for (const plan of FAMILY_PLAN) {
    for (let slot = 0; slot < plan.count; slot += 1) {
      const blueprint = plan.build({ draw, index, variant: slot });
      const designed = designedAction(blueprint, configuration);

      if (designed.action !== blueprint.expectedAction) {
        throw new Error(
          `${plan.name}[${slot}] expects ${blueprint.expectedAction} but its data produces ` +
            `${designed.action} (driftScore ${String(designed.driftScore)})`,
        );
      }

      const key = stubFixtureKey({
        contractHash: blueprint.contract.contentHash,
        changeSetHash: blueprint.changeSet.changeSetHash,
      });

      if (seenKeys.has(key)) {
        throw new Error(
          `${plan.name}[${slot}] collides with an earlier case on fixture key ${key}`,
        );
      }

      seenKeys.add(key);

      if (blueprint.assessments !== undefined) {
        recorded[key] = blueprint.assessments;
      }

      cases.push({
        id: `${GENERATED_VERSION}-${String(index + 1).padStart(3, '0')}`,
        scenario: blueprint.scenario,
        label: blueprint.label,
        driftCategory: blueprint.driftCategory,
        conditions: CASE_CONDITIONS.filter((condition) => blueprint.conditions.includes(condition)),
        expectedAction: blueprint.expectedAction,
        expectedReasonCodes: blueprint.expectedReasonCodes,
        contract: blueprint.contract,
        changeSet: blueprint.changeSet,
        graph: blueprint.graph,
        policyRules: blueprint.policyRules ?? [],
        protectedAreas: blueprint.protectedAreas ?? [],
        coverageFault: blueprint.coverageFault ?? null,
        actor: blueprint.actor,
        surface: blueprint.surface,
        recordedVerdictCount: CALIBRATED_VERDICT_COUNT,
        verdictId: `${GENERATED_VERSION}-verdict-${String(index + 1).padStart(3, '0')}`,
        createdAt: instantAt(index),
      });

      index += 1;
    }
  }

  const dataset: LabelledDataset = {
    version: GENERATED_VERSION,
    seed,
    generator: GENERATOR_ID,
    environment: 'development',
    coverageFixtures: coverageFixturePath(GENERATED_VERSION),
    configuration,
    caseCount: cases.length,
    labelCounts: countBy(DRIFT_LABELS, cases, (one) => [one.label]),
    categoryCounts: countBy(DRIFT_CATEGORIES, cases, (one) => [one.driftCategory]),
    conditionCounts: countBy(CASE_CONDITIONS, cases, (one) => one.conditions),
    cases,
  };

  return { dataset, recorded };
};

/** The `<contractHash>::<changeSetHash>` key a case's coverage fixture is filed under (Req 6.6). */
export const fixtureKeyOfCase = (one: DatasetCase): string =>
  stubFixtureKey({
    contractHash: one.contract.contentHash,
    changeSetHash: one.changeSet.changeSetHash,
  });

/* -------------------------------------------------------------------------- */
/* Writing the artifacts                                                      */
/* -------------------------------------------------------------------------- */

/** Two-space JSON with a trailing newline: the form the committed artifacts are stored in. */
export const serializeArtifact = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** Writes `eval/dataset/<version>.json` and `eval/fixtures/<version>-coverage.json`. */
export const writeDatasetArtifacts = (seed: number = V1_SEED): DatasetBundle => {
  const bundle = generateDataset(seed);
  const root = resolve(__dirname, '..', '..');

  writeFileSync(
    resolve(root, datasetPath(bundle.dataset.version)),
    serializeArtifact(bundle.dataset),
    'utf8',
  );
  writeFileSync(
    resolve(root, coverageFixturePath(bundle.dataset.version)),
    serializeArtifact(bundle.recorded),
    'utf8',
  );

  return bundle;
};

/**
 * True when this module is the script node was started with, rather than an import.
 *
 * `process.argv[1]` holds the entry path; under vitest that is the test runner, so importing this
 * module from a test never rewrites the committed artifacts.
 */
const invokedDirectly = (): boolean => {
  const entry = process.argv[1];

  return typeof entry === 'string' && /eval[/\\]dataset[/\\]generate\.(?:ts|js)$/.test(entry);
};

if (invokedDirectly()) {
  const { dataset, recorded } = writeDatasetArtifacts();

  console.log(
    `wrote ${datasetPath(dataset.version)} (${dataset.caseCount} cases, ` +
      `${dataset.labelCounts.DRIFTED} drifted / ${dataset.labelCounts.ALIGNED} aligned) and ` +
      `${coverageFixturePath(dataset.version)} (${Object.keys(recorded).length} recordings)`,
  );
}
