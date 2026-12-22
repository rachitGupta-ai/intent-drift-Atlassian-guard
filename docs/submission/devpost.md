# Devpost submission text: Intent Drift Guard

Copy-paste text for each Devpost field, for Codegeist 2026. Every claim is taken from this
repository (`README.md`, `docs/install.md`, `docs/walkthrough.md`, `docs/mcp/README.md`,
`eval/results/v1-20260131.md`, `manifest.yml`, the sources). Where something has **not** been
verified on a live site, the text says so. Do not paste a claim from here into another field
without its qualifier.

Fields in this file:

1. [Project name and tagline](#project-name-and-tagline)
2. [Elevator pitch](#elevator-pitch)
3. [Full description](#full-description)
4. [How it meets the main technology requirement](#how-it-meets-the-main-technology-requirement)
5. [Category and bonus prizes](#category-and-bonus-prizes)
6. [Built with](#built-with)
7. [Testing instructions for judges](#testing-instructions-for-judges)
8. [Prepared answers](#prepared-answers)
9. [Links and other fields](#links-and-other-fields)

---

## Project name and tagline

**Name:** Intent Drift Guard

**Tagline (53 characters):** Pre-flight AI code changes against the intent in Jira

---

## Elevator pitch

Intent Drift Guard is a Forge app that checks a code change, or an AI coding agent's plan, against
the intent its Jira work item and linked Confluence pages declare, and answers ALLOW, ASK, or BLOCK
with the files and acceptance criteria that drifted. Agents call it over Atlassian's MCP before they
open a pull request, and a Jira workflow validator enforces the verdict at the transition. It runs
as the signed-in user, uses only Forge-hosted LLMs, and fails safe: no timeout or error produces
ALLOW.

---

## Full description

### Inspiration and the problem

AI coding agents open pull requests faster than people can check them against what the ticket
actually authorized. A work item says "add a refund endpoint in `src/payments/`"; the agent also
touches billing, and the drift shows up in review, or after. Jira already holds the intent
(acceptance criteria, linked specs, owning team, dependencies). Nothing compares a change to it
before the change exists.

The idea comes from IntentGuard, a semantic firewall for the Linux shell that scores a command for
divergence from declared intent and answers allow, ask, or block. Intent Drift Guard carries that
pattern into the software lifecycle. The unit of judgement is a **Change_Set** (an agent's planned
change, or a pull request surfaced in Jira), and it is judged against a versioned, permission-aware
**Intent_Contract** assembled from Jira, Confluence, and the Teamwork Graph.

### What it does

- **Builds an Intent_Contract** for a work item from the work item, its parent epic, issue links,
  components, and linked Confluence pages. The contract is versioned and hashed, lists its
  acceptance criteria and declared areas, and carries a completeness report that says which sources
  could not be read.
- **Scores a change** with a Drift_Score: a renormalized weighted mean of Scope_Mismatch,
  Criteria_Coverage, and Blast_Radius, with an Authorship_Risk uplift that can only raise it. An
  ordered decision chain turns the score into ALLOW (below 0.4), ASK (0.4 up to 0.75), or BLOCK.
- **Pre-flight for AI agents over MCP.** One `rovo:mcp` module exposes four tools:
  `get_intent_contract`, `score_change_drift`, `request_approval`, `explain_verdict`. An agent
  asks before it opens a pull request and gets the verdict, the out-of-scope paths, and the
  unaddressed criteria.
- **Path_To_Allow.** For an ASK or BLOCK, the app searches removals of up to three planned paths and
  reports which ones would make the verdict less restrictive, with the resulting score. It is
  advisory and plan-level: coverage and blast radius are held at the recorded values, and a revised
  plan is scored again as a new verdict.
- **Hard rules beat soft scores.** A protected-area match or a policy DENY forces BLOCK whatever the
  score says. A project still in calibration softens only a threshold-derived BLOCK to ASK, never a
  protected-area one.
- **Fail-safe.** A timeout gives ASK (`DECISION_TIMEOUT`), an unavailable score gives ASK
  (`SCORE_UNAVAILABLE`), an unhandled error gives ASK (`ENGINE_ERROR`). An agent change whose
  operator cannot be resolved is raised from ALLOW to ASK. No failure path yields ALLOW.
- **Agents cannot approve or edit contracts.** `request_approval` only opens a request. Approval
  happens in the Jira issue panel by a different human; an agent-origin approval is refused
  (`AGENT_APPROVAL_REJECTED`), self-approval is refused (`SELF_APPROVAL_REJECTED`), and no tool
  creates, amends, or deletes a contract. A client cannot declare its own authorship: a change that
  arrives over MCP is read as agent-authored.
- **Enforcement at the transition.** A `jira:workflowValidator`, the Transition_Gate, can be added
  to a transition of a company-managed project. It passes only on an ALLOW verdict or an
  independent human's approval, and it fails closed.
- **Honest partial-context reporting.** Everything is read as the user, so some context may be
  unreadable. Each affected category is marked `POSSIBLY_OMITTED` with a reason (`NO_PERMISSION`,
  `MISSING_SCOPE`, `TRANSIENT_ERROR`), and the verdict carries `PARTIAL_CONTEXT`. The app reports
  "could not tell" and never treats silence as "nothing there".
- **Dashboard and insights.** Drift rate, ALLOW/ASK/BLOCK rates, override rate, median approval
  latency, the split by authorship, the share of partial-context verdicts, drift caught before
  review, gate failures, rapid approvals, approver concentration, and repeat drifters. All of it is
  computed from decision records the viewing account can read.

### How we built it

- **Layers.** `src/core` is pure and deterministic: no `@forge/*` imports, no clock, no randomness.
  `src/adapters` holds the platform boundaries (Jira, Confluence, Teamwork Graph, Forge LLM,
  storage). `src/services` orchestrates, `src/surfaces` holds the panel, dashboard, admin page, the
  four actions, and the gate. `src/container.ts` is the only module that knows all of them.
- **Deterministic and replayable.** The same inputs under the same configuration give the same
  verdict. Every verdict records the configuration version it was decided under, and a stored
  verdict can be recomputed from its recorded component scores. Decision records are append-only.
- **Everything runs `asUser()`.** `asApp()` is not called anywhere. A user who cannot read a work
  item cannot read it through the panel, the Rovo agent, or an MCP tool.
- **Forge-hosted LLM only.** The one LLM-backed component (criteria coverage) goes through the
  Forge `llm` module, so the app declares no external fetch egress. It sits behind a provider chain
  (`FORGE_LLM`, then `DETERMINISTIC`, then excluded) and a spend guard. Only criteria text, the
  change summary, and file paths are sent, after secret redaction. Raw diffs are never sent, stored,
  or logged.
- **Spend cap.** Default $15 a month per environment and 200 calls a day per installation, enforced
  by a reservation taken before each call (Forge SQL counters, with a sharded KVS fallback).
  Reaching a cap degrades coverage to the deterministic provider. It never loosens a verdict.
- **Evaluation harness.** `npm run eval` replays a versioned 114-case labelled dataset through the
  real scorer and decision chain against baselines. It needs no Forge environment and spends no LLM
  credits.
- **Testing.** 3091 tests in 137 files at the last run, all passing. The design lists 39
  correctness properties, each with a fast-check property test; 47 of the 137 files use fast-check.
  Further tests keep the documentation, the manifest, and the shipped defaults from drifting apart.

### Challenges

- **No pull-request trigger.** Forge does not allow Bitbucket workspace scopes alongside
  Jira/Confluence site scopes in one app. There is no Bitbucket trigger, so pull requests reach the
  app through pre-flight calls, the panel's pasted-paths flow, and (off by default) Jira
  development information.
- **Reading as the user means gaps.** The Teamwork Graph cannot be queried as an app, and a missing
  graph scope is silently omitted by the platform. We had to model "could not tell" as data.
- **Teamwork Graph in Preview.** The curated schema is still in Preview and the query field names
  in `src/adapters/twg/twgClient.ts` follow our reading of it. They are not recorded as verified
  against a live site, and a failed read is reported as an omission.
- **Enabling MCP tools.** A documented platform bug can make "enable tools" fail while the app is
  connected to both Jira and Confluence. The documented workaround is to enable tools first on a
  Jira-only install.
- **A manifest block the tooling rejects.** `app.rovo` becomes required for `rovo:mcp` apps from
  2027-01-05, but `forge lint` on the CLI we used rejects it, so it is staged in a comment.
- **Making failure safe.** Every error, timeout, budget cap, and unreadable-configuration path had to
  land on ASK, BLOCK, or a refusal, never ALLOW.

### Accomplishments

- A tested MCP pre-flight with a four-tool surface, one handler per tool, and a documented refusal
  vocabulary. Refusals are returned, never thrown, and never carry an action or a score.
- A counterfactual (Path_To_Allow) that turns "no" into "here is what would change the answer".
- An evaluation that reports its own limits. The app's own result on the dataset is a consistency
  check by construction, because the dataset generator rejects any case that does not produce the
  action its family authored. The informative result is the baselines: on the same 114 cases,
  keyword-overlap flags every case (false-positive rate 1.0), scope-only catches 0.42 of the drifted
  cases, and deterministic-coverage alone catches 0.82. The full pipeline catches all 66 with no
  false positives, and the report says plainly why that number is not independent.
- Path_To_Allow on the same run, which uses recorded coverage fixtures rather than a live model: of
  the 66 flagged cases, 28 get at least one removal alternative and 24 reach ALLOW by removing paths
  alone. The other 38 get "no path", including every missing-criteria and cross-team case, because
  removing paths cannot fix those.
- Every limitation is reported at runtime through `Container.gaps` and written down in
  `docs/install.md`, rather than hidden.

### What we learned

- Reporting "could not tell" is more useful than a guess, and it has to be a field on the verdict, or
  nobody reads it.
- A hard rule and a soft score need an explicit order. Putting the protected-area and policy rules
  ahead of the score is what makes the system explainable to a security reviewer.
- A self-authored benchmark can only show consistency. The baselines and the ablation columns are
  where the information is, and we say so in the report.
- Forge platform constraints (user-only reads, scope exclusivity, the Preview graph schema) shaped
  the design more than the scoring maths did.

### What's next

These are the open items the repository already tracks:

- Decide and declare the pull-request metadata scope (`read:dev-info:jira` or
  `read:graph:pull-request:external`) after checking which one a live site exposes.
- Route approvals to the owning team instead of the project administrators. No available query
  returns team member account ids today (`APPROVAL_TEAM_MEMBERSHIP`).
- Read the `DEPENDENCIES` category: Jira REST exposes no Teamwork Graph ARI for a work item
  (`WORK_ITEM_ARI`).
- Add admin fields for the Confluence Decision_Log space (`DECISION_LOG_SPACE`) and for
  site-specific secret patterns (`SITE_SECRET_PATTERNS`).
- Uncomment `app.rovo` once the manifest schema accepts it, and before 2027-01-05.
- Verify, against a real `rovo:mcp` invocation, which module key the platform reports, and record
  the MCP pre-flight and cost checks in `docs/verification/`.

---

## How it meets the main technology requirement

Intent Drift Guard is a Forge app. It runs on the Forge runtime (`nodejs24.x`), is built with Forge
UI Kit (`render: native`), and declares no external fetch egress: its only model access is the Forge
`llm` module. The production deployment (version 2.0.0) is *Runs on Atlassian* eligible, as recorded
by the maintainer after the deploy.

Modules declared in `manifest.yml`:

| Module | Key | What it is for |
|---|---|---|
| `jira:issuePanel` | `idg-issue-panel` | The contract, verdict history with score breakdowns, Path to ALLOW, override and approval controls, and "Score a change" |
| `jira:globalPage` | `idg-dashboard` | The metrics dashboard: Intent Drift Guard Metrics |
| `jira:adminPage` | `idg-admin` | The versioned Drift_Configuration: Intent Drift Guard Config |
| `rovo:agent` | `idg-agent` | The Rovo agent, prompt in `resources/agent-prompt.txt`, with four actions |
| `action` (four) | `get-intent-contract`, `score-change-drift`, `request-approval`, `explain-verdict` | Declared once and shared by the agent and the MCP module |
| `rovo:mcp` | `idg-mcp` | The single MCP module, exposing the same four actions as tools |
| `jira:workflowValidator` | `idg-transition-gate` | The Transition_Gate, for company-managed projects |
| `llm` | `idg-llm` | Forge-hosted LLM access, model family `claude` |
| `sql` | `idg-sql` (MySQL engine) | Atomic LLM spend and call counters |
| `consumer` | `idg-writeback-consumer` (queue `writeback`) | Asynchronous write-back, which keeps resolvers inside their budget |
| `function` (nine) | three resolvers, four actions, the write-back worker, the gate | Each handler resolves to a named export of `src/index.ts` |

Also used: Forge key-value storage (`@forge/kvs`, under the `storage:app` scope) for contract
versions, decision records, approvals, configuration versions, and the coverage cache.

Scopes (nine): `read:jira-work`, `write:jira-work`, `read:confluence-content.summary`,
`write:confluence-content`, `read:graph:issue:jira`, `read:graph:project:jira`,
`read:graph:page:confluence`, `read:graph:user:atlassian`, `storage:app`. The Teamwork Graph
scopes are read-only.

Compatibility: Jira required, Confluence optional. The manifest has no `licensing` entry.

---

## Category and bonus prizes

**Category:** Apps for Software Teams.

**Bonus prizes to select:** Best Agents. Best app with Atlassian MCP. Best apps with Teamwork Graph
integration.

**Not claimed:** the Marketplace bonus. The manifest declares no `licensing` entry, and we are not
claiming that prize.

### Best Agents (`rovo:agent` and actions)

The `rovo:agent` module `idg-agent` is a Rovo agent whose prompt (`resources/agent-prompt.txt`)
tells it to judge nothing itself: every claim about intent, drift, or a verdict must come from one
of its four actions, and it must say when the context was partial. The actions are `action` modules
(`get-intent-contract`, `score-change-drift`, `request-approval`, `explain-verdict`) whose handlers
live in `src/surfaces/actions/`. The agent can read a contract, score a planned change, explain a
verdict, and open an override request. It cannot approve one, and it cannot change a contract. An
agent-origin approval is refused with `AGENT_APPROVAL_REJECTED`, and the refusal is audited.
`test/agentPrompt.test.ts` keeps the prompt consistent with the manifest. The conversation starters
in the manifest include "Score my planned change against the work item's intent" and "Why was my
change blocked?".

### Best app with Atlassian MCP (`rovo:mcp`)

The manifest declares exactly one `rovo:mcp` module, `idg-mcp`, exposing the same four action keys
as tools, with one handler per key and no second implementation. The endpoint is
`https://mcp.atlassian.com/forge/06837cf2-62b4-42f7-bd4e-2fc1474a8c0b` after an admin enables the
tools. The pre-flight is the point: an external coding agent (Kiro, Cursor, or Claude Code) calls
`score_change_drift` before it opens a pull request. The app reads the call as agent-authored,
names the calling human as operator, returns the out-of-scope paths and unaddressed criteria, and
adds Path_To_Allow. `docs/mcp/` has client configurations for the three clients, drop-in steering
text for the agent (`agent-instruction.md`), four worked tool calls, and the refusal vocabulary. The
response shaping is in `src/surfaces/actions/mcpResponse.ts`. **Not verified live:** which module
key the platform reports for an MCP-reached action (spec task 35.2). Until it is confirmed, such a
call may be served by the plain action envelope rather than the MCP pre-flight envelope, with the
same answer and the same guardrails.

### Best apps with Teamwork Graph integration (consumes the TWG API)

The app consumes the Teamwork Graph API and provides no connector (no `graph:connector`). It
declares four read-only scopes: `read:graph:issue:jira`, `read:graph:project:jira`,
`read:graph:page:confluence`, and `read:graph:user:atlassian`. Reads go through
`src/adapters/twg/twgClient.ts`, which calls `requestTeamworkGraph` as the user, validates the
operation name, paginates, retries inside the surface deadline, and rejects raw Cypher. Two
persisted queries are registered, `twg.teamOwnership.v1` and `twg.workItemDependents.v1`. The
Intent_Contract builder (`src/services/intentContractBuilder.ts`) and the Blast_Radius resolver
(`src/services/blastResolver.ts`) use them for impacted teams and dependent work items, and every
outcome is classified (found, empty, partial, unavailable, error) so that a scope an admin switched
off shows up as `MISSING_SCOPE` in the completeness report. **Honest limits:** the query field
names follow the Preview schema as documented and are not recorded as verified against a live
site; the `DEPENDENCIES` category is reported omitted today because Jira REST gives no graph ARI for
a work item; and team membership is not available for approver routing.

---

## Built with

Atlassian Forge, Forge UI Kit (`@forge/react`), Rovo agents and actions (`rovo:agent`, `action`),
Rovo MCP (`rovo:mcp`), Atlassian Teamwork Graph API, Forge LLM (`@forge/llm`, Claude models), Forge
Key-Value Store (`@forge/kvs`), Forge SQL (`@forge/sql`), Forge Events queues (`@forge/events`),
Jira workflow validator (`jira:workflowValidator`), Jira Cloud and Confluence Cloud REST via
`asUser()`, Model Context Protocol, TypeScript, Node.js 24, Vitest, fast-check (property-based
testing), ESLint, Kiro (MCP client and spec-driven development).

---

## Testing instructions for judges

**Installation link** (public, intended to be shared; copy the whole line):

```text
https://developer.atlassian.com/console/install/06837cf2-62b4-42f7-bd4e-2fc1474a8c0b?signature=AYABeLcutOB2mbY3tgs3pMEB%2BNUAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB2YKVmKwjG%2BFGpQxjcz6mVgAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDAzeP9pzST5r7mm%2FRgIBEIA7l1WgmN%2FoOgtV%2BLOYt7aAVippcrcRPO23rYMQddyI3fOLi%2Fv4dQZAaVi0wSVHiytxOzhfcAUDwUMahXYAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgH1iZg5t7qtk7ILwF3nZCz2AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMa9RduWvOxY%2BKJEifAgEQgDviaZhYicx2TXfI6%2FY%2FObM9a6QqW4NGK6RzOcU704nXwiIIlWRSwIgcA%2F444iMbDBi4L5%2FXfM3wDfuSbAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAbZ8zGERrBG8fAELUwd1s0EAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAy0OsxFSI4IL2qEzjUCARCAOwsqHNO81HLAJU9kCCXoTiIWyLj56PybTj5%2FhP9v77nVg2jHtmpAcUsCHDYlCh%2FygKOVUiwdYtMOu4tiAgAAAAAMAAAQAAAAAAAAAAAAAAAAACjJF8mniU0fknBTdU%2BE%2F2j%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJ8OPkblcV0BEGLV0thX%2BwV5rGQPzwKlWr%2B96KLXgLTazicXAIS1bMXOz%2Byh8NLVklfm%2BQJjPZ60kesJx0TkMJ4WT8%3D&product=jira&product=confluence
```

**Requirements**

- Install on a site that has **both Jira and Confluence**. The link installs for both products.
- A **site admin** installs. The per-object Teamwork Graph scopes (`read:graph:*`) need an **org
  admin**.
- **Rovo** must be on for the Rovo agent and the MCP tools. The issue panel, the dashboard, and the
  admin page work without it.
- Source and docs: <https://github.com/rachitGupta-ai/intent-drift-Atlassian-guard>. Privacy policy:
  [PRIVACY.md](https://github.com/rachitGupta-ai/intent-drift-Atlassian-guard/blob/main/docs/legal/PRIVACY.md).
  Terms:
  [TERMS.md](https://github.com/rachitGupta-ai/intent-drift-Atlassian-guard/blob/main/docs/legal/TERMS.md).

**Steps without the seed script.** Allow about ten minutes.

1. **Create a company-managed project** in Jira (a company-managed project is needed for the
   workflow gate in step 9; the panel itself does not depend on it).
2. **Create a work item** in it. Use this as the description, and format the two titles as headings
   (the app looks for a heading called "Acceptance criteria"; the path under "Declared areas"
   becomes a declared area):

   ```text
   Add a refund endpoint to the payments service.

   ## Declared areas
   - src/payments/**

   ## Acceptance criteria
   - A refund larger than the original payment is rejected with status 400.
   - Every refund is written to the audit log.
   ```

3. **Open the work item and reveal the panel.** Jira's new issue view hides a Forge issue panel by
   default, so the **Intent Drift Guard** panel is not on the page until you ask for it. At the top
   right of the issue view, beside the watch and share icons, open the three-dot menu (**⋯**) or the
   **Apps** button, and pick **Intent Drift Guard**. The panel then renders above the **Activity**
   section. It shows the Intent_Contract version, its sources, the criteria, the declared areas, and
   the completeness report. A Jira admin can make issue panels visible by default; see
   [Atlassian's guide for enabling issue panels by default](https://community.developer.atlassian.com/t/enabling-jira-issue-panels-by-default-a-guide-for-jira-administrators/91322).
4. **Score a change with pasted paths.** In the panel's **Score a change** section, paste into
   **Paths you are about to change**:

   ```text
   src/payments/refund.ts
   src/payments/README.md
   ```

   Optionally add a **Change summary** such as "Adds a refund endpoint that rejects over-refunds and
   logs each refund". Click **Score the pasted paths against** your work item key. Read the verdict,
   the per-component breakdown, and the explanation. These paths sit inside the declared area, so
   they add no scope mismatch.
5. **Score drift.** Paste these paths and score again:

   ```text
   src/payments/refund.ts
   src/billing/invoice.ts
   infra/deploy.yaml
   ```

   The two paths outside `src/payments/**` are listed explicitly in the explanation. On an ASK or
   BLOCK the panel may also show a **Path to ALLOW** section with removals that make the verdict
   less restrictive, and a **Request an override** button.
6. **Set up a protected area.** Open **Jira → Apps → Intent Drift Guard Config**. Under **Administrator
   check**, enter your work item key in **Reference work item key** (every save checks your project
   administration permission against it). Then:
   - Under **Decision thresholds**, set **Calibration minimum (verdicts)** to `0` and click **Save 1
     changed setting as a new version**. A project with fewer recorded verdicts than this minimum
     softens a threshold-derived BLOCK to ASK, and a fresh site has none.
   - Under **Protected areas**, put `**/auth/**` in **Protected path patterns (one per line)** and
     click **Replace the protected path patterns**.
7. **Score a protected path.** Back on the work item (reveal the panel again as in step 3 if it is
   not showing), paste `src/payments/refund.ts` and `src/auth/session.ts` and score. By design this
   is a **BLOCK** with the reason code `PROTECTED_AREA`, whatever the score, and a Jira comment is
   added to the work item. This behaviour is covered by the automated tests; it has not been
   recorded as run on a live site.
8. **Dashboard.** Open **Jira → Apps → Intent Drift Guard Metrics**. It reports the verdicts you just
   produced, filtered to what your account can read.
9. **Workflow gate (optional).** In the company-managed project, edit the workflow in the **new
   workflow editor**, select a transition, open its **Validators** tab, **Add validator**, pick
   **Intent Drift Guard gate**, **Update** the transition, and **Publish** the workflow. A gated
   transition on a work item with no verdict is refused (`GATE_NO_VERDICT`). On a BLOCK it is refused
   until an independent human approves. Details: `docs/install.md` §5.5.
10. **Approval (optional, needs a second account).** Raise an override on the BLOCK with **Request an
    override** and a justification of at least 20 characters. A **different** account that is a
    project administrator approves it with **Approve override**. Approving as the requester is
    refused (`SELF_APPROVAL_REJECTED`), and so is any agent-origin approval. Every override currently
    routes to the project administrators (`APPROVAL_TEAM_MEMBERSHIP` in `docs/install.md`).

**MCP and the Rovo agent**

1. Enable the tools: **Atlassian Administration → Apps → Sites → *your site* → Connected apps → Intent
   Drift Guard → Details**, then **Enable tools**. Do this ideally **before** connecting Confluence:
   a documented platform bug can make enabling tools fail while the app is connected to both Jira and
   Confluence
   ([community thread](https://community.developer.atlassian.com/t/rovo-mcp-external-endpoint-returns-not-allowed-to-expose-its-tools-when-enable-tools-is-turned-on-while-the-app-is-connected-to-jira-confluence/103670)).
   The manifest declares compatibility (Jira required, Confluence optional) so one installation
   connects both products. If enabling fails, that bug is the likely cause and the workaround is
   to enable tools while only Jira is connected.
2. The endpoint is
   `https://mcp.atlassian.com/forge/06837cf2-62b4-42f7-bd4e-2fc1474a8c0b`. Client configurations
   for Kiro, Cursor, and Claude Code are in `docs/mcp/`; no token goes in them. The first connection
   opens an OAuth consent screen.
3. Check it with `npx @modelcontextprotocol/inspector` (Streamable HTTP transport): `tools/list`
   should return exactly `get_intent_contract`, `score_change_drift`, `request_approval`,
   `explain_verdict`. Then call `score_change_drift` with your work item key and the paths from step
   5. The response carries the verdict, the out-of-scope paths, and `pathToAllow`.
4. The Rovo agent is **Intent Drift Guard**. Ask "What is the intent contract for this work item?"
   with your work item key.

**Optional seed script.** It creates a demo project (`IDG` by default), work items with criteria and
declared paths, linked Confluence pages, and pre-flight fixtures in `seed/preflight/`. It is
implemented and unit-tested, but has **not** been run against a live site by the repository's tests,
so treat it as a convenience. It needs Node 24 and the repository checkout:

```bash
git clone https://github.com/rachitGupta-ai/intent-drift-Atlassian-guard
cd intent-drift-Atlassian-guard
npm install
export ATLASSIAN_SITE_URL=https://<your-site>.atlassian.net
export ATLASSIAN_EMAIL=<the email of the account the seed runs as>
export ATLASSIAN_API_TOKEN=<an API token for that account>
npm run seed -- --dry-run     # reports what it would create, writes nothing
npm run seed
```

The credentials are read from the environment only, never from a flag, and never printed. Create an
API token at https://id.atlassian.com/manage-profile/security/api-tokens. The seed cannot write app
configuration, so it prints the protected-area, calibration, and second-administrator steps as work
left for you (steps 6 and 10 above).

**Cost safety.** Criteria coverage can call a Forge-hosted LLM. The defaults cap it at **$15 a
month** per environment and **200 calls a day** per installation, enforced by a reservation taken
before each call. At a cap, or if the model fails, coverage falls back to a deterministic provider
and the verdict says so; it is never loosened. To avoid any LLM use, open **Jira → Apps → Intent
Drift Guard Config**, and under **Coverage provider and models** set **Coverage provider** to
`DETERMINISTIC` (or set **Forge LLM coverage provider** to Disabled), then save. Re-scoring an
unchanged change and contract pair is free.

---

## Prepared answers

### What did you test?

Automated: 3091 tests in 137 files, all passing at the last run, plus a clean type check and lint.
They include unit tests for every module, fast-check property tests for the 39 correctness
properties in the design (scoring bounds, decision-chain ordering, the fail-safe rules, approval
independence, replay determinism, gate decisions), and drift guards that fail if the documentation
and the manifest, scopes, or defaults disagree. The evaluation harness (`npm run eval`) replays 114
labelled cases through the real scorer against baselines, with an ablation mode.
Note the limit: the app's 100% on that dataset is a consistency check, because the dataset generator
rejects any case that does not produce its authored action. The informative result is the baselines:
keyword-overlap flags all 114 cases, scope-only has recall 0.42, deterministic-coverage alone has
recall 0.82.

Live: the app is deployed to production (version 2.0.0), the sharing link was generated, and a
development install on a demo site was used to record the demo video. The repository holds no
recorded results of the demo-site smoke test, the MCP pre-flight check, or the cost check
(`docs/verification/` are unfilled templates), and the seed script has not been run against a live
site by the tests.

### What are the known limitations?

- Pull-request file paths come from pre-flight calls or the panel's pasted paths. The Jira
  development-information probe is off by default, because the scope for pull-request metadata
  (`read:dev-info:jira` or `read:graph:pull-request:external`) is undecided and neither is declared.
- Every override routes to the Jira project administrators (`APPROVAL_TEAM_MEMBERSHIP`). The
  approver pool can only narrow, so four-eyes still holds.
- The `DEPENDENCIES` completeness category is always reported omitted (`WORK_ITEM_ARI`).
- Write-back comments carry no deep link to the panel (`PANEL_DEEP_LINK`). Confluence Decision_Log
  write-back is skipped because the admin page has no space field (`DECISION_LOG_SPACE`). Only the
  built-in secret patterns are redacted (`SITE_SECRET_PATTERNS`). Jira issue-property and comment
  write-back are unaffected.
- Not verified live: the Teamwork Graph query shapes, and which module key the platform reports for
  an MCP-reached action. A call that reports neither the agent nor the MCP key gets the plain action
  envelope: same answer, same guardrails.
- The gate fails closed. If the app is unavailable, a gated transition is refused until the
  validator is removed from the transition or the app recovers.

### Why is `app.rovo` commented out, and what are the lint and CLI warnings?

From 2027-01-05, an app that declares a `rovo:mcp` module must also declare `app.rovo` discovery
metadata. The block is written and staged as a comment in `manifest.yml`, because `forge lint` on the
CLI we used (14.2.0, `@forge/manifest` 13.7.0) rejects the property, and the newer manifest package
versions we checked do not carry it either. With it commented out, `forge lint` reports no errors and
one warning: that `app.rovo` will be required. The plan is to uncomment it as soon as lint accepts
it, and in any case before the deadline. Other Node-version or CLI-version notices printed by npm or
the Forge CLI come from the developer toolchain and do not affect the deployed app, which runs on
`nodejs24.x`.

---

## Links and other fields

| Field | Value |
|---|---|
| Public repository | <https://github.com/rachitGupta-ai/intent-drift-Atlassian-guard> |
| Installation link | See [Testing instructions for judges](#testing-instructions-for-judges) |
| Forge app id | `06837cf2-62b4-42f7-bd4e-2fc1474a8c0b` |
| MCP endpoint | `https://mcp.atlassian.com/forge/06837cf2-62b4-42f7-bd4e-2fc1474a8c0b` (after an admin enables the tools) |
| Privacy policy | <https://github.com/rachitGupta-ai/intent-drift-Atlassian-guard/blob/main/docs/legal/PRIVACY.md> |
| Terms | <https://github.com/rachitGupta-ai/intent-drift-Atlassian-guard/blob/main/docs/legal/TERMS.md> |
| Demo video | Paste the URL after recording. Script: [`video-script.md`](./video-script.md) |
