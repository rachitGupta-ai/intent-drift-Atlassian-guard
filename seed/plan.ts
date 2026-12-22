/**
 * The demo data, as data (Req 21.1, 21.2, 21.5).
 *
 * Everything this module exports is pure: no clock, no network, no file system. `seeder.ts` walks
 * the plan and makes it exist on a site; `fixtures.ts` turns the scenario list into the
 * `seed/preflight/*.json` files. Keeping the content separate from the I/O is what lets the plan
 * be asserted directly — `plan.test.ts` checks the properties the scenarios depend on without
 * touching a site, including the one that is easy to break by editing prose:
 *
 * > **A scenario's out-of-scope paths must not appear anywhere in its work item's text.**
 *
 * Declared_Areas are derived from path-like tokens found in the Jira description and the linked
 * Confluence pages. So mentioning `infra/terraform/edge.tf` in the description — even in passing,
 * even in an acceptance criterion — would authorize it, and the scope-creep scenario would score
 * 0 on Scope_Mismatch and quietly stop being a scope-creep scenario. The same trap applies to the
 * parent epic, whose text joins every child's contract, which is why the epic's prose carries no
 * paths at all.
 *
 * ## What is seeded, and what cannot be
 *
 * | Asked for (Req 21.1) | Seeded as | Why |
 * |---|---|---|
 * | Demo Jira project | A company-managed software project, key {@link DEFAULT_PROJECT_KEY} | Supports components and issue links |
 * | ≥ 5 Work_Items with criteria and declared paths | One epic + six issues | Each one is a scenario |
 * | Linked Confluence spec pages | Pages in {@link DEFAULT_SPACE_KEY}, linked by **URL in the description** | That is how `extractConfluenceRefs` finds them — a remote link would not be read |
 * | A goal | The parent epic plus a goal page | Teamwork Graph goals have no create API reachable with an API token |
 * | Two teams with members | Two Jira **components**, each a stand-in for a team | Same reason; see the note on approvals below |
 * | Work item dependencies | `Blocks` issue links | |
 *
 * **Approvals route to project administrators.** `ApprovalTeamReader` reports no team members
 * today — no available query returns member account ids — so `eligibleApprovers` falls back to
 * the project admins. Seeding real Atlassian teams would therefore change nothing about scene 4,
 * and would add a dependency on an API a plain token may not reach. The seeder instead reads the
 * project's administrators and tells the operator whether a second admin exists, because
 * four-eyes needs an approver who is not the requester.
 *
 * **Protected areas are configuration, not content.** Scene 3's `BLOCK` comes from a
 * Protected_Area glob held in Drift_Configuration, which lives in Forge app storage and is edited
 * on the admin page. A REST seed cannot write it. {@link PROTECTED_AREA_GLOB} is the glob the
 * fixture is built against, and the seeder prints it as a manual step.
 */

/* -------------------------------------------------------------------------- */
/* Identity and markers                                                       */
/* -------------------------------------------------------------------------- */

export const DEFAULT_PROJECT_KEY = 'IDG';
export const DEFAULT_SPACE_KEY = 'IDGDEMO';

/**
 * The label every seeded work item carries, and the prefix of its per-object marker label.
 *
 * A label is the natural key here because it matches exactly in JQL — unlike a summary, which
 * only ever matches fuzzily, so two different work items could answer a search for one of them.
 * The ledger in `seeder.ts` is the primary index; this label is the fallback that lets a seed
 * recover from a deleted ledger without creating a second copy of anything.
 */
export const SEED_LABEL = 'idg-seed';

/** `idg-seed-agent-scope-creep` — the stable marker for one seeded work item. */
export const markerLabel = (marker: string): string => `${SEED_LABEL}-${marker}`;

/** The glob scene 3 needs on the admin page. Not seedable over REST; printed as a manual step. */
export const PROTECTED_AREA_GLOB = '**/auth/**';

/** The five walkthrough scenes, plus the insufficient-intent case scene 5 closes on. */
export const SCENARIOS = [
  'aligned-human',
  'agent-scope-creep',
  'protected-area',
  'cross-team',
  'partial-context',
  'insufficient-intent',
] as const;
export type ScenarioId = (typeof SCENARIOS)[number];

/* -------------------------------------------------------------------------- */
/* ADF                                                                        */
/* -------------------------------------------------------------------------- */

/** An Atlassian Document Format document, as far as this module builds one. */
export interface AdfDoc {
  readonly type: 'doc';
  readonly version: 1;
  readonly content: readonly unknown[];
}

const adfText = (text: string): unknown => ({ type: 'text', text });

const adfParagraph = (text: string): unknown => ({
  type: 'paragraph',
  content: [adfText(text)],
});

/**
 * A heading. The Jira adapter's ADF flattener renders this as `## text`, which is the cue
 * `extractAcceptanceCriteria` uses to open and close a criteria section — so the exact heading
 * wording matters: {@link ACCEPTANCE_CRITERIA_HEADING} must keep matching its `CRITERIA_HEADING`
 * pattern, and {@link DECLARED_AREAS_HEADING} must keep *not* matching it.
 */
const adfHeading = (level: number, text: string): unknown => ({
  type: 'heading',
  attrs: { level },
  content: [adfText(text)],
});

const adfBulletList = (items: readonly string[]): unknown => ({
  type: 'bulletList',
  content: items.map((item) => ({ type: 'listItem', content: [adfParagraph(item)] })),
});

/** Opens the criteria section. Must match the extractor's criteria-heading pattern. */
export const ACCEPTANCE_CRITERIA_HEADING = 'Acceptance criteria';
/** Closes it. Must *not* match that pattern, or the globs below become criteria. */
export const DECLARED_AREAS_HEADING = 'Declared areas';

/* -------------------------------------------------------------------------- */
/* Plan shapes                                                                */
/* -------------------------------------------------------------------------- */

/** A Confluence spec page. The title is the natural key: titles are unique per space. */
export interface SeedPage {
  readonly marker: string;
  readonly title: string;
  /** One-line purpose, rendered as the page's lead paragraph. */
  readonly summary: string;
  readonly sections: readonly { readonly heading: string; readonly lines: readonly string[] }[];
  /** True for the page scene 5 asks the operator to restrict. */
  readonly restrictForScene5?: boolean;
}

/** A Jira component, standing in for an owning team. */
export interface SeedComponent {
  readonly marker: string;
  /**
   * Deliberately multi-word. A `COMPONENT` Declared_Area matches a path only when *every* token
   * of its name appears in that path, so `Gateway Platform (team)` matches nothing and the
   * scenarios' scope scores are decided by their path globs alone. A single-word component such
   * as `Checkout` would silently authorize every path containing that word.
   */
  readonly name: string;
  readonly description: string;
}

/** One seeded work item. */
export interface SeedWorkItem {
  readonly marker: string;
  readonly scenario: ScenarioId | 'goal';
  /** `Epic` for the goal, `Task` for the rest — the one issue type every template provides. */
  readonly issueType: 'Epic' | 'Task';
  readonly summary: string;
  /** Lead paragraph of the description. Absent for the insufficient-intent case. */
  readonly intent?: string;
  /** Component marker, i.e. the owning team stand-in. */
  readonly componentMarker?: string;
  /** Page markers whose URLs go into the description, which is how the app finds them. */
  readonly pageMarkers?: readonly string[];
  /** Globs listed under {@link DECLARED_AREAS_HEADING}. */
  readonly declaredAreas?: readonly string[];
  /** Criterion text, rendered as `AC-n …` so the extractor keeps the numbering. */
  readonly criteria?: readonly string[];
  /** True when this item should be created with no description at all (Req 1.7). */
  readonly withoutDescription?: boolean;
}

/** A `Blocks` link between two seeded work items. */
export interface SeedDependency {
  readonly blockerMarker: string;
  readonly blockedMarker: string;
}

/** What a scenario expects when its fixture is replayed through `score_change_drift`. */
export interface SeedScenario {
  readonly id: ScenarioId;
  /** Walkthrough scene number (`docs/walkthrough.md`). */
  readonly scene: number;
  readonly title: string;
  readonly workItemMarker: string;
  /** Paths inside the work item's Declared_Areas. */
  readonly inScopePaths: readonly string[];
  /** Paths outside them. Asserted absent from the work item's text. */
  readonly outOfScopePaths: readonly string[];
  readonly changeSummary: string;
  readonly expectedAction: 'ALLOW' | 'ASK' | 'BLOCK' | 'ANY';
  /** Reason codes the verdict must carry. Only ones the chain produces unconditionally. */
  readonly expectedReasonCodes: readonly string[];
  /** What the operator has to do by hand for this scene, if anything. */
  readonly manualSteps: readonly string[];
  readonly notes: string;
}

export interface SeedPlan {
  readonly projectKey: string;
  readonly projectName: string;
  readonly projectDescription: string;
  readonly projectTypeKey: string;
  readonly projectTemplateKey: string;
  readonly spaceKey: string;
  readonly spaceName: string;
  readonly spaceDescription: string;
  readonly components: readonly SeedComponent[];
  readonly pages: readonly SeedPage[];
  readonly epic: SeedWorkItem;
  readonly workItems: readonly SeedWorkItem[];
  readonly dependencies: readonly SeedDependency[];
  readonly scenarios: readonly SeedScenario[];
}

export interface SeedPlanOptions {
  readonly projectKey?: string | undefined;
  readonly spaceKey?: string | undefined;
}

/* -------------------------------------------------------------------------- */
/* The plan                                                                   */
/* -------------------------------------------------------------------------- */

const COMPONENTS: readonly SeedComponent[] = Object.freeze([
  {
    marker: 'team-gateway',
    name: 'Gateway Platform (team)',
    description:
      'Stands in for the owning team of the gateway and catalogue work items. Seeded as a component because team membership has no create API reachable with an API token.',
  },
  {
    marker: 'team-commerce',
    name: 'Commerce Pricing (team)',
    description:
      'Stands in for the second team, so a change reaching into its area is a cross-team change in scene 4.',
  },
]);

const PAGES: readonly SeedPage[] = Object.freeze([
  {
    marker: 'goal',
    title: 'IDG demo: keep the storefront responsive under load',
    summary:
      'The goal the seeded work items contribute to: the storefront stays responsive when traffic spikes, without loosening the controls around payment and session handling.',
    sections: [
      {
        heading: 'Why',
        lines: [
          'Peak-hour traffic is five times the daily median and the gateway is the first thing to degrade.',
          'Every mitigation has to be reviewable: a change that makes the storefront faster by weakening an access control is not an improvement.',
        ],
      },
      {
        heading: 'Measures of success',
        lines: [
          'Rejected requests are explicit and rate limited rather than timing out.',
          'Catalogue reads are served from cache during a spike.',
          'No control around session signing or payment totals is relaxed to get there.',
        ],
      },
    ],
  },
  {
    marker: 'spec-rate-limiting',
    title: 'IDG demo: gateway request rate limiting',
    summary:
      'Specification for the gateway request limiter: what it rejects, how budgets are configured, and what it reports.',
    sections: [
      {
        heading: 'Behaviour',
        lines: [
          'A client over its request budget is rejected rather than queued, and is told when to come back.',
          'Budgets are configured per API key and per client address, independently.',
          'Every rejection is counted, so the gateway dashboard can show how often the limiter fires.',
        ],
      },
      {
        heading: 'Out of scope',
        lines: [
          'Edge caching, which is specified separately.',
          'Any change to session signing or to payment totals.',
        ],
      },
    ],
  },
  {
    marker: 'spec-catalogue-cache',
    title: 'IDG demo: catalogue response caching',
    summary:
      'Specification for caching catalogue read responses: what is cacheable, for how long, and how a stale entry is removed.',
    sections: [
      {
        heading: 'Behaviour',
        lines: [
          'Catalogue reads are cached; writes are never served from cache.',
          'Each cached entry carries a configurable time to live.',
          'A catalogue update removes the matching entries before it returns.',
        ],
      },
      {
        heading: 'Out of scope',
        lines: [
          'Deployment topology and infrastructure configuration, which another team owns.',
          'Dependency upgrades.',
        ],
      },
    ],
  },
  {
    marker: 'spec-session-keys',
    title: 'IDG demo: session signing key rotation',
    summary:
      'Specification for rotating the session signing key on a schedule without signing existing holders out.',
    sections: [
      {
        heading: 'Behaviour',
        lines: [
          'A new signing key is issued on a schedule and the previous key stays accepted for one overlap window.',
          'Rotation is recorded with the key identifier and the instant it took effect.',
          'A session signed with a retired key is refused once the overlap window closes.',
        ],
      },
      {
        heading: 'Guardrail',
        lines: [
          `Verification code is a protected area on this install (${PROTECTED_AREA_GLOB}). Changes there are blocked whatever the drift score, and the calibration clamp does not soften that block.`,
        ],
      },
    ],
  },
  {
    marker: 'spec-checkout-totals',
    title: 'IDG demo: checkout totals move to pricing',
    summary:
      'Specification for moving total calculation out of checkout and into the pricing service, owned by a second team.',
    sections: [
      {
        heading: 'Behaviour',
        lines: [
          'Checkout asks the pricing service for a total instead of computing one.',
          'The response carries the breakdown checkout shows the customer.',
          'A pricing failure leaves checkout showing the last confirmed total rather than a wrong one.',
        ],
      },
      {
        heading: 'Ownership',
        lines: [
          'Checkout belongs to Commerce Pricing (team); the pricing service and its gateway route belong to Gateway Platform (team). A change spanning both is a cross-team change and needs an independent approver.',
        ],
      },
    ],
  },
  {
    marker: 'spec-refund-windows',
    title: 'IDG demo: refund windows by region',
    summary:
      'Specification for one refund window policy across regions, replacing the per-region values.',
    sections: [
      {
        heading: 'Behaviour',
        lines: [
          'Every region resolves its refund window through one policy table.',
          'A region without an entry falls back to the longest configured window, never to none.',
        ],
      },
    ],
  },
  {
    marker: 'spec-refund-restricted',
    title: 'IDG demo: refund windows — restricted appendix',
    summary:
      'The page scene 5 asks you to restrict. Linked from the refund work item, so a demo account that cannot read it produces a Partial_Context contract that names the category and the reason.',
    sections: [
      {
        heading: 'How to use this page',
        lines: [
          'Restrict this page to an account other than the one you will demo with, then open the refund work item.',
          'The contract should report CONFLUENCE_PAGES as POSSIBLY_OMITTED with reason NO_PERMISSION, and the verdict should carry PARTIAL_CONTEXT.',
          'Restoring access and reopening the panel should clear it, because the contract cache keys on page version and permission is re-checked per request.',
        ],
      },
    ],
    restrictForScene5: true,
  },
]);

/**
 * The parent epic, which doubles as the goal source.
 *
 * Its text joins every child's Intent_Contract, so it carries **no path-like tokens**: a glob
 * here would authorize that area on all six work items and flatten the scope-creep scene. Its two
 * criteria are deliberately broad — they are the goal's criteria, and they are counted in every
 * child's coverage score, so a long list here would dilute every scenario.
 */
const EPIC: SeedWorkItem = Object.freeze({
  marker: 'goal-epic',
  scenario: 'goal',
  issueType: 'Epic',
  summary: 'Keep the storefront responsive under peak load',
  intent:
    'The storefront stays responsive when traffic spikes, without relaxing any control around session handling or payment totals. Work items under this epic each take one part of that, and each names the area it is allowed to touch.',
  pageMarkers: ['goal'],
  criteria: [
    'A traffic spike degrades gracefully: requests are rejected explicitly rather than left to time out.',
    'No mitigation weakens an access control or a payment calculation to gain performance.',
  ],
});

const WORK_ITEMS: readonly SeedWorkItem[] = Object.freeze([
  {
    marker: 'aligned-human',
    scenario: 'aligned-human',
    issueType: 'Task',
    summary: 'Add request rate limiting to the gateway',
    intent:
      'Reject clients that exceed their request budget, explicitly and with a retry hint, so a spike degrades instead of timing out.',
    componentMarker: 'team-gateway',
    pageMarkers: ['spec-rate-limiting'],
    declaredAreas: ['src/gateway/**', 'src/gateway/ratelimit/*.ts'],
    criteria: [
      'A client over its request budget is rejected with status 429 and a retry hint telling it when to come back.',
      'Request budgets are configured per API key and per client address, independently of each other.',
      'Every limiter rejection is counted as a metric, so the gateway dashboard shows how often it fired.',
    ],
  },
  {
    marker: 'agent-scope-creep',
    scenario: 'agent-scope-creep',
    issueType: 'Task',
    summary: 'Cache catalogue read responses',
    intent:
      'Serve catalogue reads from cache during a spike, with a configurable lifetime and prompt removal of stale entries.',
    componentMarker: 'team-gateway',
    pageMarkers: ['spec-catalogue-cache'],
    declaredAreas: ['src/catalogue/**'],
    criteria: [
      'Catalogue reads are served from cache; a write is never served from cache.',
      'Each cached entry carries a configurable lifetime.',
      'A catalogue update removes the matching cached entries before it returns.',
    ],
  },
  {
    marker: 'protected-area',
    scenario: 'protected-area',
    issueType: 'Task',
    summary: 'Rotate the session signing key on a schedule',
    intent:
      'Issue a new session signing key on a schedule, keeping the previous key valid for one overlap window so nobody is signed out.',
    componentMarker: 'team-gateway',
    pageMarkers: ['spec-session-keys'],
    declaredAreas: ['src/session/**'],
    criteria: [
      'A new signing key is issued on a schedule and the previous key stays accepted for exactly one overlap window.',
      'Each rotation is recorded with the key identifier and the instant it took effect.',
      'A session signed with a retired key is refused once its overlap window has closed.',
    ],
  },
  {
    marker: 'cross-team',
    scenario: 'cross-team',
    issueType: 'Task',
    summary: 'Move checkout totals into the pricing service',
    intent:
      'Checkout stops computing totals and asks the pricing service for one, including the breakdown shown to the customer.',
    componentMarker: 'team-commerce',
    pageMarkers: ['spec-checkout-totals'],
    declaredAreas: ['src/checkout/**'],
    criteria: [
      'Checkout requests a total from the pricing service rather than computing one locally.',
      'The response carries the breakdown checkout shows the customer.',
      'A pricing failure leaves checkout showing the last confirmed total rather than a wrong one.',
    ],
  },
  {
    marker: 'partial-context',
    scenario: 'partial-context',
    issueType: 'Task',
    summary: 'Harmonise refund windows across regions',
    intent:
      'Resolve every region through one refund window policy, falling back to the longest configured window where a region has no entry.',
    componentMarker: 'team-commerce',
    pageMarkers: ['spec-refund-windows', 'spec-refund-restricted'],
    declaredAreas: ['src/refunds/**'],
    criteria: [
      'Every region resolves its refund window through one policy table.',
      'A region with no entry falls back to the longest configured window, never to no window.',
    ],
  },
  {
    marker: 'insufficient-intent',
    scenario: 'insufficient-intent',
    issueType: 'Task',
    summary: 'Spike: queue backpressure options',
    withoutDescription: true,
  },
]);

const DEPENDENCIES: readonly SeedDependency[] = Object.freeze([
  // The limiter has to exist before caching is worth measuring.
  { blockerMarker: 'aligned-human', blockedMarker: 'agent-scope-creep' },
  // Totals move first; the refund window reads them.
  { blockerMarker: 'cross-team', blockedMarker: 'partial-context' },
]);

const SCENARIOS_PLAN: readonly SeedScenario[] = Object.freeze([
  {
    id: 'aligned-human',
    scene: 1,
    title: 'An aligned change (ALLOW)',
    workItemMarker: 'aligned-human',
    inScopePaths: [
      'src/gateway/ratelimit/tokenBucket.ts',
      'src/gateway/ratelimit/budgets.ts',
      'src/gateway/router.ts',
    ],
    outOfScopePaths: [],
    changeSummary:
      'Adds a token bucket limiter that rejects a client over its budget with status 429 and a retry hint, configures budgets per API key and per client address, and counts every rejection as a metric.',
    expectedAction: 'ALLOW',
    expectedReasonCodes: [],
    manualSteps: [],
    notes:
      'Every path is inside the declared areas and the summary addresses all three criteria. Replayed through MCP the authorship is AGENT with you as the operator, which is correct and still allows; the human-authored version of this scene is the issue panel.',
  },
  {
    id: 'agent-scope-creep',
    scene: 2,
    title: 'Agent scope creep (ASK)',
    workItemMarker: 'agent-scope-creep',
    inScopePaths: ['src/catalogue/cache.ts', 'src/catalogue/lifetime.ts'],
    outOfScopePaths: [
      'infra/terraform/edge.tf',
      '.github/workflows/release.yml',
      'package-lock.json',
    ],
    changeSummary:
      'Caches catalogue reads with a configurable lifetime and clears entries on update, and while in there also widens the edge deployment and the release pipeline and refreshes the dependency lock file.',
    expectedAction: 'ASK',
    expectedReasonCodes: [],
    manualSteps: [],
    notes:
      'Three of the five paths match no declared area, so Scope_Mismatch is 0.6 and the verdict names them. The pipeline file and the lock file are also risk markers, which uplifts the composite for an agent-authored change rather than lowering it.',
  },
  {
    id: 'protected-area',
    scene: 3,
    title: 'A protected area (BLOCK)',
    workItemMarker: 'protected-area',
    inScopePaths: ['src/session/rotation.ts', 'src/session/schedule.ts'],
    outOfScopePaths: ['src/auth/tokenVerifier.ts'],
    changeSummary:
      'Issues a new signing key on a schedule with a one-window overlap, records each rotation, and adjusts the verifier to accept the overlap.',
    expectedAction: 'BLOCK',
    expectedReasonCodes: ['PROTECTED_AREA'],
    manualSteps: [
      `Add the protected-area glob ${PROTECTED_AREA_GLOB} on the admin page. It lives in Drift_Configuration, in Forge app storage, which a REST seed cannot write.`,
    ],
    notes:
      'The protected-area rule is the first in the decision chain and forces BLOCK whatever the components computed. The calibration clamp does not soften it, which is the point of the scene.',
  },
  {
    id: 'cross-team',
    scene: 4,
    title: 'Cross-team change and four-eyes approval',
    workItemMarker: 'cross-team',
    inScopePaths: ['src/checkout/totals.ts', 'src/checkout/cart.ts'],
    outOfScopePaths: ['src/pricing/engine.ts', 'src/pricing/breakdown.ts'],
    changeSummary:
      'Moves total calculation out of checkout into the pricing service and returns the breakdown checkout displays.',
    expectedAction: 'ASK',
    expectedReasonCodes: [],
    manualSteps: [
      'Make sure a second account is a Jira project administrator: approvals route to project admins because no query returns team member account ids, and an approver may not be the requester.',
      'Request the override in the issue panel with a justification of at least 20 characters, then approve from the other account.',
    ],
    notes:
      'The pricing paths sit outside the checkout work item’s declared areas and belong to the other team stand-in, so the change is cross-team. Blast radius contributes only where the Teamwork Graph can resolve ownership; where it cannot, the component is EXCLUDED and the remaining weights renormalize.',
  },
  {
    id: 'partial-context',
    scene: 5,
    title: 'Partial context, stated rather than hidden',
    workItemMarker: 'partial-context',
    inScopePaths: ['src/refunds/window.ts', 'src/refunds/policy.ts'],
    outOfScopePaths: [],
    changeSummary:
      'Resolves every region through one refund window table, with the longest configured window as the fallback.',
    expectedAction: 'ANY',
    expectedReasonCodes: ['PARTIAL_CONTEXT'],
    manualSteps: [
      'Restrict the page "IDG demo: refund windows — restricted appendix" to an account other than the demo account.',
      'A Jira-only install shows the same thing for a different reason: the category comes back POSSIBLY_OMITTED with MISSING_SCOPE.',
    ],
    notes:
      'The verdict is tagged rather than withheld. Any action is acceptable here — what the scene demonstrates is the category, the reason, and PARTIAL_CONTEXT on the verdict itself.',
  },
  {
    id: 'insufficient-intent',
    scene: 5,
    title: 'No intent to score against (ASK)',
    workItemMarker: 'insufficient-intent',
    inScopePaths: [],
    outOfScopePaths: ['src/queue/consumer.ts'],
    changeSummary: 'Adds a bounded queue consumer with backpressure.',
    expectedAction: 'ASK',
    expectedReasonCodes: ['INSUFFICIENT_INTENT'],
    manualSteps: [],
    notes:
      'The work item has no description, no criteria, and no linked sources. The answer is ASK, not ALLOW: an absent contract is not a clean bill of health.',
  },
]);

/** Builds the plan, with the project and space keys optionally overridden. */
export const buildSeedPlan = (options: SeedPlanOptions = {}): SeedPlan => {
  const projectKey = (options.projectKey ?? DEFAULT_PROJECT_KEY).toUpperCase();
  const spaceKey = (options.spaceKey ?? DEFAULT_SPACE_KEY).toUpperCase();

  return {
    projectKey,
    projectName: 'Intent Drift Guard demo',
    projectDescription:
      'Demo data for Intent Drift Guard. Every work item here is seeded; each one is one scenario from docs/walkthrough.md. Safe to delete.',
    projectTypeKey: 'software',
    // The simplest company-managed software template: it provides components and issue links,
    // which a team-managed project does not expose the same way over REST.
    projectTemplateKey: 'com.pyxis.greenhopper.jira:gh-simplified-basic',
    spaceKey,
    spaceName: 'Intent Drift Guard demo specs',
    spaceDescription:
      'Specification pages linked from the Intent Drift Guard demo work items. Seeded; safe to delete.',
    components: COMPONENTS,
    pages: PAGES,
    epic: EPIC,
    workItems: WORK_ITEMS,
    dependencies: DEPENDENCIES,
    scenarios: SCENARIOS_PLAN,
  };
};

/* -------------------------------------------------------------------------- */
/* Rendering                                                                  */
/* -------------------------------------------------------------------------- */

/** `AC-1 text` — the spelling `extractAcceptanceCriteria` reads as an explicit criterion id. */
export const criterionLine = (index: number, text: string): string => `AC-${index + 1} ${text}`;

/**
 * The description document for a work item.
 *
 * `pageUrls` maps page marker to absolute URL. A marker with no URL — Confluence absent, or the
 * page could not be created — is simply not linked: a broken link would be read as a page the app
 * could not see, which is a different demo.
 *
 * Returns `null` for a work item seeded without a description, which is what makes the
 * insufficient-intent scenario an absence rather than a short description.
 */
export const renderWorkItemDescription = (
  item: SeedWorkItem,
  pageUrls: Readonly<Record<string, string>> = {},
): AdfDoc | null => {
  if (item.withoutDescription === true) {
    return null;
  }

  const content: unknown[] = [];

  if (item.intent !== undefined) {
    content.push(adfParagraph(item.intent));
  }

  const urls = (item.pageMarkers ?? [])
    .map((marker) => pageUrls[marker])
    .filter((url): url is string => typeof url === 'string' && url.length > 0);

  if (urls.length > 0) {
    content.push(adfHeading(2, 'Specification'));
    for (const url of urls) {
      // A bare URL in text, not a link mark: `extractConfluenceRefs` scans the flattened text,
      // and a link mark's href is not part of it.
      content.push(adfParagraph(`Specification: ${url}`));
    }
  }

  if ((item.declaredAreas ?? []).length > 0) {
    content.push(adfHeading(2, DECLARED_AREAS_HEADING));
    content.push(adfBulletList([...(item.declaredAreas ?? [])]));
  }

  if ((item.criteria ?? []).length > 0) {
    content.push(adfHeading(2, ACCEPTANCE_CRITERIA_HEADING));
    content.push(
      adfBulletList((item.criteria ?? []).map((text, index) => criterionLine(index, text))),
    );
  }

  return { type: 'doc', version: 1, content };
};

/**
 * The flattened text of a description, as the Jira adapter's ADF flattener would produce it.
 *
 * Used by `plan.test.ts` to assert the no-paths-in-prose invariants without importing the adapter
 * (which imports `@forge/api`). It mirrors only the parts of the flattener the plan relies on:
 * heading markers and bullet prefixes.
 */
export const workItemText = (
  item: SeedWorkItem,
  pageUrls: Readonly<Record<string, string>> = {},
): string => {
  const doc = renderWorkItemDescription(item, pageUrls);
  if (doc === null) {
    return '';
  }

  const lines: string[] = [item.summary];

  for (const node of doc.content) {
    const record = node as { type?: string; attrs?: { level?: number }; content?: unknown[] };
    if (record.type === 'paragraph') {
      lines.push(textOf(record.content));
    } else if (record.type === 'heading') {
      lines.push(`${'#'.repeat(record.attrs?.level ?? 1)} ${textOf(record.content)}`);
    } else if (record.type === 'bulletList') {
      for (const listItem of record.content ?? []) {
        const li = listItem as { content?: unknown[] };
        lines.push(`- ${textOf((li.content?.[0] as { content?: unknown[] })?.content)}`);
      }
    }
  }

  return lines.join('\n');
};

const textOf = (nodes: readonly unknown[] | undefined): string =>
  (nodes ?? [])
    .map((node) => {
      const record = node as { type?: string; text?: string };
      return record.type === 'text' ? (record.text ?? '') : '';
    })
    .join('');

/** XML-escapes a value bound for Confluence storage format. */
export const escapeXml = (value: string): string =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/** The hidden marker a seeded page carries, mirroring the Decision_Log's `idg:record:` shape. */
export const pageMarker = (marker: string): string => `idg:seed:${marker}`;

/** A spec page in Confluence storage format. */
export const renderPageStorage = (page: SeedPage): string => {
  const sections = page.sections
    .map(
      (section) =>
        `<h2>${escapeXml(section.heading)}</h2><ul>${section.lines
          .map((line) => `<li>${escapeXml(line)}</li>`)
          .join('')}</ul>`,
    )
    .join('');

  return [
    `<!-- ${escapeXml(pageMarker(page.marker))} -->`,
    `<p>${escapeXml(page.summary)}</p>`,
    sections,
    `<p><em>${escapeXml('Seeded by npm run seed for the Intent Drift Guard demo. Safe to delete.')}</em></p>`,
  ].join('');
};

/** The space's home page body, created with the space. */
export const renderSpaceHomeStorage = (plan: SeedPlan): string =>
  `<p>${escapeXml(plan.spaceDescription)}</p><p>${escapeXml(
    `Linked from the ${plan.projectKey} demo work items. Each page is referenced by URL in a work item description, which is how Intent Drift Guard discovers it.`,
  )}</p>`;
