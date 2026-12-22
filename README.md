# Intent Drift Guard

An Atlassian Forge app that scores a code change against the intent its Jira work item actually
declares, and answers **ALLOW**, **ASK**, or **BLOCK**.

**Source:** <https://github.com/rachitGupta-ai/intent-drift-Atlassian-guard> · Codegeist 2026 submission ·
[Privacy policy](./docs/legal/PRIVACY.md) · [Terms](./docs/legal/TERMS.md)

## Judge quick start

1. **Install** with the public link from the developer console (production deployment, distribution
   status *Sharing*, Jira and Confluence):

   [Install Intent Drift Guard](https://developer.atlassian.com/console/install/06837cf2-62b4-42f7-bd4e-2fc1474a8c0b?signature=AYABeLcutOB2mbY3tgs3pMEB%2BNUAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB2YKVmKwjG%2BFGpQxjcz6mVgAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDAzeP9pzST5r7mm%2FRgIBEIA7l1WgmN%2FoOgtV%2BLOYt7aAVippcrcRPO23rYMQddyI3fOLi%2Fv4dQZAaVi0wSVHiytxOzhfcAUDwUMahXYAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgH1iZg5t7qtk7ILwF3nZCz2AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMa9RduWvOxY%2BKJEifAgEQgDviaZhYicx2TXfI6%2FY%2FObM9a6QqW4NGK6RzOcU704nXwiIIlWRSwIgcA%2F444iMbDBi4L5%2FXfM3wDfuSbAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAbZ8zGERrBG8fAELUwd1s0EAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAy0OsxFSI4IL2qEzjUCARCAOwsqHNO81HLAJU9kCCXoTiIWyLj56PybTj5%2FhP9v77nVg2jHtmpAcUsCHDYlCh%2FygKOVUiwdYtMOu4tiAgAAAAAMAAAQAAAAAAAAAAAAAAAAACjJF8mniU0fknBTdU%2BE%2F2j%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJ8OPkblcV0BEGLV0thX%2BwV5rGQPzwKlWr%2B96KLXgLTazicXAIS1bMXOz%2Byh8NLVklfm%2BQJjPZ60kesJx0TkMJ4WT8%3D&product=jira&product=confluence)

   Pick a site that has **both Jira and Confluence**. The installer must be a site admin, and an
   **org admin** for the Teamwork Graph `read:graph:*` scopes.
2. **Rovo is optional.** The Rovo agent and the MCP tools need Rovo on the site. The issue panel, the
   metrics dashboard, and the admin page work without it.
3. **Try it** with the step-by-step testing instructions in
   [`docs/submission/devpost.md`](./docs/submission/devpost.md#testing-instructions-for-judges): create a
   company-managed project and a work item, reveal the **Intent Drift Guard** panel, and score pasted
   paths. Jira's new issue view hides a Forge issue panel by default, so on the work item first open
   the three-dot menu (**⋯**, top right of the issue view, beside the watch and share icons) or the
   **Apps** button and pick **Intent Drift Guard**. The panel then renders above the **Activity**
   section. A Jira admin can make issue panels visible by default; see
   [Atlassian's guide for enabling issue panels by default](https://community.developer.atlassian.com/t/enabling-jira-issue-panels-by-default-a-guide-for-jira-administrators/91322).
   The scripted demo is [`docs/walkthrough.md`](./docs/walkthrough.md).
4. **External agent over MCP:** [`docs/mcp/README.md`](./docs/mcp/README.md).

The link is a Forge developer-console sharing link. Nothing in this repository verifies that it
installs; the documentation tests only check its structure. Details and the regeneration steps are
in [`docs/install.md`](./docs/install.md#sharing-the-app-with-a-judge).

It carries the IntentGuard pattern — *score divergence from declared intent, then allow, ask, or
block* — from the Linux shell into the AI-native SDLC. The unit of judgement is not a shell
command but a **Change_Set**: an AI agent's planned change submitted before it opens a pull
request, or a pull request surfaced through the Jira issue panel. The thing it is judged against
is a versioned, permission-aware **Intent_Contract** assembled from Jira, Confluence, and the
Teamwork Graph.

```
work item ─► Intent_Contract (versioned, hashed, immutable)
                   │
change ─────► Drift_Score = renormalized weighted mean of
                   │   Scope_Mismatch · Criteria_Coverage · Blast_Radius
                   │   (then Authorship_Risk uplift, which only ever raises it)
                   ▼
            ordered decision chain ─► ALLOW / ASK / BLOCK ─► write-back to Jira + Confluence
```

Hard rules beat soft scores: a protected area or a policy DENY forces BLOCK whatever the score
says, and no failure path — timeout, LLM outage, unreadable configuration, exhausted budget — can
produce ALLOW. The only LLM-backed component (acceptance-criteria coverage) sits behind a provider
chain (`FORGE_LLM` → `DETERMINISTIC` → `EXCLUDED`) and a spend guard.

## Documentation

| Document | What is in it |
|---|---|
| [`docs/install.md`](./docs/install.md) | **Start here to install.** Register, deploy, install, the scope table and why each scope is requested, admin steps, how to add the workflow Transition_Gate and its two policy settings, and the outstanding deploy checklist |
| [`docs/walkthrough.md`](./docs/walkthrough.md) | Scripted demo of the six scenarios (including the workflow Transition_Gate), with what to say and what to point at |
| [`docs/mcp/`](./docs/mcp/README.md) | Connecting an external coding agent over MCP: client configs for Kiro, Cursor, and Claude Code, four worked tool calls, the refusal vocabulary, and a pre-flight checklist |
| [`docs/mcp/agent-instruction.md`](./docs/mcp/agent-instruction.md) | Drop-in steering text telling an agent to pre-flight before opening a PR |
| [`docs/submission/devpost.md`](./docs/submission/devpost.md) | Codegeist 2026 submission text: description, how it meets the Forge requirement, bonus-prize write-ups, **testing instructions for judges**, prepared answers |
| [`docs/submission/video-script.md`](./docs/submission/video-script.md) | Timed script, shot list, and pre-recording checklist for the demo video |
| [`docs/legal/PRIVACY.md`](./docs/legal/PRIVACY.md), [`docs/legal/TERMS.md`](./docs/legal/TERMS.md) | Privacy policy and terms of use |
| [`docs/atlassian-setup-testing-integration-cost.md`](./docs/atlassian-setup-testing-integration-cost.md) | Platform research: site provisioning, per-surface limits, testing layers, cost analysis |
| [`.kiro/specs/intent-drift-guard/`](./.kiro/specs/intent-drift-guard/) | Requirements, design, and the implementation task list |

## Surfaces

| Surface | Forge module | What it does |
|---|---|---|
| Jira issue panel | `jira:issuePanel` | The Intent_Contract, its sources, acceptance criteria, declared areas, and completeness report; the verdict history with score breakdowns; approve/reject controls; "Score PR" for a linked pull request |
| Rovo agent | `rovo:agent` + 4 `action` modules | Conversational access, grounded only in contracts and verdicts the actions return |
| MCP pre-flight | `rovo:mcp` (exactly one) | The same four actions exposed as tools to external coding agents |
| Metrics dashboard | `jira:globalPage` | Drift rate, ALLOW/ASK/BLOCK rates, override rate, median approval latency, split by authorship, share of partial-context verdicts, drift caught before review |
| Admin config | `jira:adminPage` | Weights, thresholds, surface budgets, coverage provider, spend caps, protected areas, policy rules, registered agent accounts |

### The four actions, and the one set of MCP tools

Four `action` modules are declared **once** in `manifest.yml` and referenced by both `rovo:agent`
and the single `rovo:mcp` module. There is one handler per key and no second implementation for
the MCP path:

| Tool / action | Verb | Inputs |
|---|---|---|
| `get_intent_contract` | GET | `workItemKey` |
| `score_change_drift` | GET | `workItemKey`, `changedPaths`, `changeSummary?` |
| `request_approval` | CREATE | `verdictId`, `justification` |
| `explain_verdict` | GET | `verdictId` |

`request_approval` is the only non-GET tool, and all it does is open a request. No action creates,
amends, or deletes an Intent_Contract, and no action approves anything — approval happens in the
Jira issue panel, by a human, and an agent-origin approval is refused with
`AGENT_APPROVAL_REJECTED`.

For connecting a client, worked tool calls, and the refusal table, see
[`docs/mcp/README.md`](./docs/mcp/README.md). It is not repeated here.

## Every Jira and Confluence call runs as the user

All reads and writes to Jira, Confluence, and the Teamwork Graph go through `asUser()`. The app
never acts under its own identity: `asApp()` is not called anywhere in the codebase, and the
Teamwork Graph API cannot be queried as an app at all.

Two consequences worth understanding before you install:

- **The app can see no more than you can.** A work item or spec page you cannot read is excluded,
  and the affected Context_Completeness category is marked `POSSIBLY_OMITTED` with reason
  `NO_PERMISSION`. The same applies to a missing scope (`MISSING_SCOPE`) and to a Teamwork Graph
  call that kept failing (`TRANSIENT_ERROR`). Silence is reported as "could not tell", never as
  "nothing there".
- **Every verdict computed under partial context carries the `PARTIAL_CONTEXT` reason code**, and
  the panel, the agent, and the MCP envelope all state which categories were affected.

## Installation

Full steps, including the scope table a site admin is approving, are in
[`docs/install.md`](./docs/install.md). The short version:

```bash
npm install
forge register                 # rewrites the placeholder app.id in manifest.yml
npm run build && npm test
forge lint
forge deploy -e development
forge install --site <your-site>.atlassian.net --product jira -e development --confirm-scopes
# enable external MCP tools now, while the app is Jira-only, then:
forge install --site <your-site>.atlassian.net --product confluence -e development --confirm-scopes
```

The first install on a site is a plain `forge install`; `--upgrade` only works on an existing
installation (on a fresh site it fails with "Could not find an installation") and is for later
scope changes. Installing a development environment prints a "development app to a production
site" warning, which is expected. On a Codegeist demo site, `forge install --demo-site` also exists.
`scripts/deploy-demo.sh` handles both cases.

The app id in this repository's `manifest.yml` is already registered, so do not run `forge register` again here: it would disconnect the app. On a
fresh fork the id is the placeholder `ari:cloud:ecosystem::app/00000000-0000-0000-0000-000000000000`,
and `forge register` replaces it. Deploying a placeholder id will not reach your app.

**Sharing link for judges:** the app is deployed to production (version 2.0.0, *Runs on Atlassian*
eligible) with distribution status *Sharing*, for Jira and Confluence. The install link is in
[Judge quick start](#judge-quick-start) above and in
[`docs/install.md`](./docs/install.md#sharing-the-app-with-a-judge), which also says how to
regenerate it from the developer console (**app → Distribution → Distribution controls →
Sharing**). The manifest deliberately declares no `licensing` entry, because that entry disables
the sharing link. The link has not been checked by anything in this repository beyond its URL
structure.

## Commands

| Command | What it does |
|---|---|
| `npm run build` | TypeScript type check (`tsc -p tsconfig.json --noEmit`). Type errors only; no bundling. The Forge CLI bundles with ts-loader using the same `tsconfig.json`, so it must not set `noEmit`; the flag lives in the script |
| `npm test` | Full vitest suite: unit tests beside each module, plus fast-check property tests for every property in the design |
| `npm run test:watch` | The same suite in watch mode |
| `npm run lint` | ESLint over the repository. `forge lint` is separate and checks the manifest |
| `npm run eval` | Offline evaluation harness: replays a versioned labelled dataset through the scorer and decision chain against baselines, with an ablation mode. Needs no deployed Forge environment and spends no LLM credits. **Implemented and runnable now**; the committed run is in [`eval/results/`](./eval/results/) |
| `npm run seed` | Seeds a demo site with the project, work items, spec pages, goal, teams, and dependencies the walkthrough needs, idempotently by natural key. Credentials come from environment variables. **Implemented and unit-tested, not yet run against a live site** (spec tasks 35.1, 35.3) |

Node 24 or later (`engines.node >= 24`); the Forge runtime is `nodejs24.x`.

`npm run eval` and `npm run seed` run outside a Forge sandbox, so neither imports `src/container.ts`
or `src/index.ts`: `@forge/llm` builds its client at import time and throws when there is no sandbox
around it. They compose what they need directly.

## Configuration

One versioned `Drift_Configuration` per environment, edited on the Jira admin page
(**Apps → Manage apps → Intent Drift Guard Config**) by a site administrator. A submitted update
is validated server-side and a rejection names the offending field and keeps the last valid
version; a successful update gets a new version number and records the editing administrator. Every
verdict records the configuration version it was decided under.

The install-time defaults:

| Setting | Default | Effect |
|---|---|---|
| ASK threshold | `0.4` | Score below this → ALLOW |
| BLOCK threshold | `0.75` | At or above → BLOCK; between the two → ASK |
| Calibration minimum | `20` | Below this many recorded verdicts, a project is in calibration and a threshold-derived BLOCK is softened to ASK. Protected-area and policy DENY blocks are never softened |
| Component weights | `1 / 1 / 1` | Equal, so the score starts as the plain mean of the surviving components |
| Decision budget | `20 000 ms` | Panel 20 000 ms, action and MCP 12 000 ms. Exceeded → ASK with `DECISION_TIMEOUT` |
| LLM monthly budget | **$15** | Hard cap per environment. Exhausted → coverage degrades, never loosens |
| LLM daily call cap | **200 calls** per installation | Same degradation |
| Coverage provider | `FORGE_LLM` | `claude-haiku-5-5`, escalating to `claude-sonnet-5` past 8 criteria or 1500 tokens; falls back to `DETERMINISTIC` |
| Token limits | 4000 in / 600 out | Only criteria text, the diff summary, and file paths are sent, after secret redaction |
| Approval expiry | 24 h | Undecided requests expire and the original verdict stands |

Coverage assessments are deduplicated by `(contractHash, changeSetHash, provider, model)`, so
re-scoring an unchanged pair costs nothing. The admin page also reports live spend and which
counter store (Forge SQL, or the sharded KVS fallback) is backing the ledger.

## Repository layout

```
src/core        pure, deterministic. No @forge/* imports, no clock, no randomness
src/adapters    platform boundaries: Jira, Confluence, Teamwork Graph, Forge LLM, storage
src/services    orchestration across core + adapters
src/surfaces    panel, dashboard, admin resolvers and the four action handlers
src/container.ts  the composition root — the only module that knows all the others
src/index.ts    the eight named exports every manifest `function` handler resolves to
static/         UI Kit sources for the panel, dashboard, and admin pages
resources/      the Rovo agent prompt and the module icon
test/           cross-cutting tests: arbitraries, UI, and doc/manifest drift guards
eval/           offline evaluation harness and its dataset
seed/           demo-site seed script and pre-flight fixtures
```

`src/container.ts` self-reports what it could not wire through `Container.gaps`, which is why the
limitations below are specific rather than hedged.

## Deploy checklist — outstanding

The production deployment and the sharing link are done. Two items in `manifest.yml` are still open,
and one setup step has to be repeated by hand on every site. The manifest items carry the same `TODO`
markers in the manifest itself, and the full list is in
[`docs/install.md`](./docs/install.md#deploy-checklist--outstanding).

1. **App id and production deploy: done.** `forge register` has run and `app.id` is the real
   registered id. Do not run it again and do not hand-edit the id. The app is deployed to
   production (version 2.0.0, *Runs on Atlassian* eligible) and its distribution status is
   *Sharing* for Jira and Confluence. (A fresh fork starts from the placeholder
   `ari:cloud:ecosystem::app/00000000-...`, which points at nothing, and needs `forge register`.)
2. **The `app.rovo` block is staged, not active.** It is commented out in `manifest.yml` because no
   published manifest schema accepts it yet: `forge lint` on CLI 14.2.0 (`@forge/manifest` 13.7.0)
   fails with "app should NOT have additional property 'rovo'", and `@forge/manifest` 13.10.0 (the
   latest, behind `@forge/cli` 16.1.0) and 13.11.0-next.6 do not carry it either. With it commented
   out, `forge lint` reports 0 errors and one warning that `app.rovo` becomes required for
   `rovo:mcp` apps. **Action:** uncomment it once `forge lint` accepts it, and in any case before
   **2027-01-05**, after which an app declaring `rovo:mcp` without `app.rovo` is blocked.
3. **The pull-request metadata scope is undecided** between `read:dev-info:jira` and
   `read:graph:pull-request:external`. Neither is declared. **Action:** verify on the demo site
   (spec task 35.1) which one that site actually exposes, then declare it — a scope addition is a
   major version bump (`forge deploy`, then `forge install --upgrade`). Until then the Jira
   dev-info probe is **off by default**, so the change-set ingestor uses the paths the panel or the
   MCP caller supplies and reports the gap through Context_Completeness.
4. **A second account is needed for the approval scenes, and is set up by hand.** Overrides route to
   the Jira project administrators and the requester can never approve their own, so a second
   Atlassian account must be added to the site and made a project administrator of the demo
   project. The steps are in [`docs/install.md`](./docs/install.md#deploy-checklist--outstanding).

Housekeeping, not a blocker: the three UI `resources` entries point at `static/*/src/index.tsx`
rather than a `static/*/build` directory, and an in-manifest note still calls those files
placeholders. The note is stale — the files are real and complete, the paths resolve, and the Forge
CLI bundles them.

## Known limitations

Confirmed at the spec task 30 checkpoint and re-confirmed at task 34. These are real gaps in a live
installation, not hypotheticals, and the full list with consequences is in
[`docs/install.md`](./docs/install.md#known-limitations).

- **`APPROVAL_TEAM_MEMBERSHIP`** — no query returns team member account ids, so the fail-safe
  reader reports no members and **every override routes to the Jira project administrators**
  (Req 12.9). The approver pool can only narrow, never widen: the change-set author, the agent
  operator, and the requester are still excluded.
- **`PANEL_DEEP_LINK`** — no site base URL reaches a backend function, so a write-back comment
  names the work item but carries no deep link into the panel (Req 13.2, partial).
- **`WORK_ITEM_ARI`** — Jira REST exposes no Teamwork Graph ARI for a work item, so the
  `DEPENDENCIES` completeness category is reported omitted rather than read.
- **`DECISION_LOG_SPACE` and `SITE_SECRET_PATTERNS`** — `Drift_Configuration` has no field for the
  Decision_Log Confluence space key or for site-configured secret patterns. Both are container
  options today and unreachable from the admin page, so Confluence Decision_Log write-back is
  skipped unless it is wired, and only the built-in secret classes are redacted. Jira issue
  property and comment write-back are unaffected.
- **MCP channel detection is unconfirmed** on a real site. Until the module key the platform
  reports for an MCP-reached action is verified, such a call is served by the plain action envelope
  rather than the MCP pre-flight envelope: the same answer and the same guardrails, shaped for an
  agent rather than for an MCP client.

## Verifying a change

```bash
npm run build && npm run lint && npm test
```

`test/agentPrompt.test.ts`, `test/mcpDocs.test.ts`, and `test/installDocs.test.ts` keep the
repository's prose from drifting away from `manifest.yml` and the shipped defaults. If you change a
scope, a threshold default, an action input, or an npm script, one of them will tell you which
document now lies.
