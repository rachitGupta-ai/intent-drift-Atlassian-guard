# Intent Drift Guard: Atlassian Setup, Testing, Integration and Cost Analysis

Researched 29 Nov 2026 against current Atlassian developer docs, the Codegeist 2026 page, and the
Atlassian developer community. Prices and Preview behaviour change often, so re-check the linked
pages before committing money or a demo script. Source content was rephrased for compliance with
licensing restrictions.

## 1. TL;DR

- **Hackathon cost can be close to $0.** A Forge *demo site* gives you Jira, Confluence, JSM and
  Rovo (enterprise editions) free for 90 days. Forge compute/storage/logs fit comfortably in the
  free tier. The only line item with **no free tier is Forge LLMs** (single-digit dollars for the
  whole build if you use Haiku/Sonnet and cache).
- **Do not use the free cloud developer site for Rovo testing.** Atlassian staff confirmed it
  does not include Rovo; use `forge site provision` instead.
- **Blocking design issue: Bitbucket.** One Forge app cannot hold Jira/Confluence *site* scopes
  and Bitbucket *workspace* scopes together. The current manifest in `design.md` mixes them
  (`avi:bitbucket:*` trigger + Jira scopes) and will not deploy. See section 5.1.
- **Hidden customer cost: Teamwork Graph reads consume the customer's Rovo credits** (enriched
  TWG calls are typically 1-10 credits each; overage $0.01/credit from 3 Dec 2026). Cache
  Intent Contracts per version to keep this low.
- **Judging risk:** judges install via a sharing link on their own site. Whether that site has
  Rovo, and whether Preview TWG works there, is unconfirmed by organisers. The app's graceful
  degradation paths must be demo-able.

## 2. Atlassian services we use

| Service | Used for | Status (Nov 2026) | Who pays |
|---|---|---|---|
| Forge platform (functions, KVS/SQL, queues, logs) | All backend logic, storage, async write-back | GA, consumption pricing since 1 Jan 2026 | App developer (developer space) |
| Jira Cloud | Issue panel, admin page, global page, issue properties, comments | GA | Customer subscription |
| Confluence Cloud | Spec pages (read), Decision Log (write) | GA | Customer subscription |
| Teamwork Graph API | Cross-product context for Intent Contracts, blast radius | **Preview** | Customer (Rovo credits for enriched calls) |
| Rovo (`rovo:agent`, `action`) | Conversational surface + reusable actions | GA on paid plans | Customer (Rovo credits per agent message) |
| `rovo:mcp` | External MCP clients (Claude Code, etc.) | **Preview** | Customer (Rovo credits likely for TWG context) |
| Forge LLMs (`@forge/llm`, Claude) | Criteria_Coverage component | Preview/GA, **no free tier** | App developer |
| Bitbucket Cloud | Pull request Change_Sets | GA | Customer subscription |

## 3. Environment setup

### 3.1 Accounts and tooling

1. Atlassian account. For a real customer site Rovo needs an org admin on a **verified business
   domain** (not gmail/outlook) ([Rovo credits doc](https://support.atlassian.com/rovo/docs/rovo-usage-limits/)).
   Demo sites side-step this.
2. Node.js 22 or 24 LTS locally. Node 20 hit EOL on 30 Apr 2026; Forge recommends `nodejs22.x`
   or `nodejs24.x` ([Node.js runtime](https://developer.atlassian.com/platform/forge/function-reference/nodejs-runtime/)).
3. Forge CLI and login with a scoped API token
   ([Getting started](https://developer.atlassian.com/platform/forge/getting-started-learn/)):

```bash
npm install -g @forge/cli@latest
forge login            # use an Atlassian API token
forge create           # template: Jira, UI Kit or Custom UI
```

4. Developer space with a payment method **only if** you enable Forge LLMs. Usage in the
   development environment is billed too.

### 3.2 Test sites

| Option | Rovo | TWG | Lifetime | Use it for |
|---|---|---|---|---|
| **Forge demo site** (`forge site provision`) | Yes (enterprise) | Yes | 90 days, one per developer | Primary dev + demo video |
| Free cloud developer bundle (`go.atlassian.com/cloud-dev`) | **No** | Curated queries answered in community tests | Long-lived | "Judge without Rovo" degradation test |
| Paid trial (Standard) | Yes after trial starts | Yes | Trial length | Fallback if demo pool is full |
| Bitbucket Cloud **team** workspace (Free, up to 5 users) | n/a | via dev-info links | Permanent | PR source. Forge apps don't run on personal workspaces |

```bash
forge site provision          # returns existing active demo site if you have one
forge deploy
forge install --demo-site     # or: forge install -d
forge install --product confluence --site <demo-site>.atlassian.net   # cross-product calls (first install; --upgrade only afterwards)
```

A demo site provisioned today (29 Nov) expires around late Feb 2027, which covers the
22 Dec 2026 deadline and judging. Sources: [Provision a demo development site](https://developer.atlassian.com/platform/forge/provision-a-demo-development-site/),
[community: dev site has no Rovo](https://community.developer.atlassian.com/t/rovo-agents-chat-not-appearing-on-new-cloud-developer-bundle-site-cant-test-forge-rovo-agent-rovo-mcp-app-for-codegeist/104157).

### 3.3 Site configuration checklist

1. **Install as an org admin.** Per-object TWG scopes (`read:graph:issue:jira`, ...) require org-admin
   install. Any scope change is a **major version**: `forge deploy` then `forge install --upgrade`.
2. **Install in Jira and Confluence** on the same site. Cross-product REST calls only work when the
   app is installed in both. Declare compatibility (Jira required, Confluence optional) in the manifest.
3. **Rovo:** Admin > AI and Rovo > confirm Rovo is enabled and the app is not on the blocklist.
4. **External MCP:** Admin > Apps > Sites > Connected apps > Intent Drift Guard > Details > Enable
   tools. Known bug (fix rolling out): enabling while Confluence is already connected fails. Workaround:
   enable on a Jira-only install first, then connect Confluence
   ([community thread](https://community.developer.atlassian.com/t/rovo-mcp-external-endpoint-returns-not-allowed-to-expose-its-tools-when-enable-tools-is-turned-on-while-the-app-is-connected-to-jira-confluence/103670)).
5. **Persisted Cypher queries** (if used): register them ahead of time. In community tests this only
   worked from a logged-in browser session, not an API token.
6. **Seed data:** one Jira project with ~10 issues carrying acceptance criteria, linked Confluence spec
   pages, two Atlassian Teams with component ownership, a protected path list, and a Bitbucket repo
   with PRs referencing issue keys (so dev-info links appear on issues).

## 4. Integration by surface

| Surface | Forge module | Calls made | Time limit that applies | Notes |
|---|---|---|---|---|
| Issue panel | `jira:issuePanel` + resolver | Jira REST (`asUser`), TWG via `requestTeamworkGraph` bridge or `asUser()` | 25 s per resolver invocation | Read issue key from `view.getContext()` in the browser to avoid extra invocations |
| Admin config | `jira:adminPage` | KVS / Forge SQL | 25 s | Weights, thresholds, policies, protected areas |
| Dashboard | `jira:globalPage` | KVS / Forge SQL aggregates | 25 s | Pre-aggregate in the async consumer, not at view time |
| Rovo agent + actions | `rovo:agent`, `action` x4 | Same services as panel | Action function 55 s, but **Rovo chat gave up after ~20 s** in community tests | Keep action responses well under 1 MB |
| MCP server | `rovo:mcp` (exactly one) | Re-exposes the same `action` keys | Same as actions | Endpoint `https://mcp.atlassian.com/forge/<appId>`; admin must enable; runs as the invoking user |
| Async write-back / PR scoring | `consumer` + queue | Jira properties/comments, Confluence Decision Log | Up to 900 s (`timeoutSeconds`) | Keeps the sync path inside budget |
| Criteria coverage | `llm` module + `@forge/llm` | Claude (Haiku/Sonnet/Opus) | Inside caller's budget | No egress, keeps "Runs on Atlassian" eligibility |

Sources: [invocation limits](https://developer.atlassian.com/platform/forge/limits-invocation/),
[llm module](https://developer.atlassian.com/platform/forge/manifest-reference/modules/llm/),
[TWG Rovo agent field notes](https://community.developer.atlassian.com/t/reading-the-teamwork-graph-api-from-a-forge-rovo-agent-the-failures-that-return-http-200-or-an-empty-list/103629).

### 4.1 Teamwork Graph integration pitfalls (all observed in Preview)

- `requestTeamworkGraph` exists only on `asUser()`; there is no app-identity read.
- **Every query needs an operation name** shaped `<company>_<operation>` (company >= 3 chars,
  operation >= 4 chars). A missing/short name returns **HTTP 200 with an error body**. Treat a call as
  successful only when `data` is present **and** `errors` is empty.
- **Rate limiting can look like an empty result** (one caller hit the limit after ~128 calls in 20 s).
  Map rate-limit/transient errors to `POSSIBLY_OMITTED`, never to `EMPTY`, and retry with backoff.
- Curated queries return at most 25 rows a page, and a short page may still have `hasNextPage: true`.
- A missing scope silently drops rows (already modelled as `Context_Completeness`). Scope changes take
  about a minute to propagate.
- Raw Cypher is refused for new apps; use curated queries or persisted queries.
- Basic auth with an API token cannot read graph data, so integration tests must run through a deployed
  Forge app, not a script with a token.

## 5. Changes needed in design.md

### 5.1 Bitbucket scope conflict (blocking)

A Forge app cannot combine Bitbucket workspace scopes with Jira/Confluence site scopes; deploy fails
with *"Workspace scopes can not be used with site scopes"*, and a Bitbucket-context app cannot call
`requestJira` ([community](https://community.developer.atlassian.com/t/access-jira-and-bitbucket-scopes-in-the-same-forge-app/79065),
[Codegeist thread](https://community.developer.atlassian.com/t/codegeist-2026-two-installation-links-and-which-bitbucket-plan-do-judges-test-on/103715)).
Multi-product compatibility covers Jira + Confluence only.

| Option | How PR Change_Sets arrive | Pros | Cons |
|---|---|---|---|
| **A. Jira app only (recommended for Codegeist)** | (1) Pre-flight Change_Sets from the Rovo agent / MCP tool with `changedPaths`; (2) PR metadata via Jira dev-info / TWG pull-request objects; (3) panel "Score PR" button where the user pastes or picks the PR | One install link, one app, simplest judging | No automatic PR-event scoring; changed paths for PRs depend on what dev-info/TWG exposes (verify) |
| B. Jira app + Bitbucket companion app | Companion app's `avi:bitbucket:*` trigger (and optional `bitbucket:mergeCheck`) posts a signed payload to the Jira app's `webtrigger` | Real PR automation and merge gating | Two install links (organiser not yet confirmed), egress to the web-trigger domain, shared-secret management, merge checks only *block* on Bitbucket Premium |
| C. Jira app + Bitbucket REST via egress | Jira app calls `api.bitbucket.org` with a workspace access token stored as a Forge secret | One app | Token handling, egress declaration, loses "Runs on Atlassian", runs as a bot not the user |

Recommendation: build A for the submission, design B as the documented extension, avoid C.

### 5.2 Other manifest and design fixes

1. `runtime.name: nodejs20.x` -> `nodejs24.x` (or `nodejs22.x`).
2. Add the LLM module and drop the `api.atlassian.com` egress entry that was there "for the LLM":

```yaml
modules:
  llm:
    - key: idg-llm
      model:
        - claude
```

   Adding `llm` is a major version upgrade, so add it early.
3. Add `app.compatibility` for Jira (required) and Confluence (optional), and install in both products.
4. **Decision budget:** the 20 s default equals the point where Rovo chat was observed to give up.
   Use ~12 s for action/MCP calls and ~20 s for the issue panel (25 s resolver hard limit).
5. `request-approval` uses `actionVerb: CREATE`. Agents run from Automation rules will not call
   non-GET actions, and non-GET actions were reported unreliable in chat. Keep it, but make the issue
   panel the primary approval path and say so in the agent prompt.
6. TWG client wrapper must implement the rules in 4.1 (operation naming, 200-with-errors, rate-limit
   => `POSSIBLY_OMITTED`, pagination).
7. Cache Intent Contracts per `contractHash` and rebuild only when a source changes, to save both
   compute and the customer's Rovo credits (section 7.3).
8. Keep actions stateless: a Rovo session opened from Atlassian Home may resolve to a different
   installation with empty app storage.

## 6. Testing process

| Layer | What | Where it runs | Command / action |
|---|---|---|---|
| L0 Core logic | Drift_Scorer, decision chain, hashing, renormalisation, approval rules, plus fast-check properties from `design.md` | Local / CI, no Forge | `npx vitest --run` |
| L1 Adapter contracts | TWG/Jira/Confluence/LLM adapters against recorded fixtures: 200-with-errors, rate-limit-as-empty, missing scope, short page with `hasNextPage`, LLM timeout/invalid JSON | Local / CI | same runner, fixture-driven |
| L2 Platform smoke | Manifest validity, scopes, deploy, live resolver debugging | Demo site, `development` env | `forge lint`, `forge deploy -e development`, `forge tunnel` |
| L3 Surface E2E | Issue panel verdicts; Rovo chat prompts per action; MCP tool list + calls from an external client; dashboard numbers vs seeded data | Demo site | Scripted checklist + screen recording |
| L4 Judge rehearsal | Install from the sharing link as a different admin on a site you don't own; run with Rovo **off** (dev bundle site) and on; verify degradation messaging | Second site | See 6.1 |
| L5 Cost check | Confirm usage stays in free tier; measure LLM spend and Rovo credits per scoring | Developer console, Atlassian Administration | Usage and costs; Admin > Usage > Meters > Rovo credits > Export |

### 6.1 Sharing for judges

1. `forge deploy -e production` and `forge install -e production --site <demo-site>` once.
2. Developer console > app > Distribution > Distribution controls > Edit > **Sharing** (not "within
   organization", which judges cannot reach). Copy the install link per Atlassian app.
3. Keep **no `licensing` entry** in the manifest; it disables the sharing link. This conflicts with
   the Marketplace bonus, so decide early whether to chase that bonus.
4. The installer must be a site admin (org admin for TWG scopes). Put this in the submission notes.

Sources: [Distribute your apps](https://developer.atlassian.com/platform/forge/distribute-your-apps/),
[Codegeist 2026 rules page](https://codegeist2026.devpost.com/).

### 6.2 CI

Bitbucket Pipelines or GitHub Actions with `FORGE_EMAIL` and `FORGE_API_TOKEN` as secured variables:
run L0/L1, then `forge lint` and `forge deploy --non-interactive -e staging`. Promote to production
manually before recording the demo.

## 7. Cost analysis

### 7.1 Price list (as of Nov 2026)

**Forge platform, per app per month** ([Optimise Forge costs](https://developer.atlassian.com/platform/forge/optimise-forge-costs/)):

| Capability | Free allowance | Above allowance |
|---|---|---|
| Functions duration | 200,000 GB-seconds | $0.000025 / GB-s |
| KVS reads / writes | 0.1 GB each | $0.055 / GB read, $1.09 / GB written |
| Logs written | 1 GB | $1.005 / GB |
| Forge SQL compute | 1 hr, 100k requests | $0.143 / hr, $1.929 / 1M requests |
| Forge SQL storage | 730 GB-hours | $0.0007685 / GB-hour |
| Forge LLMs | **none** | per model, below |
| Forge Containers | **none** | not used by this app |

The Jan 2026 announcement listed 100,000 GB-s for functions; the current docs show 200,000.

**Forge LLMs, effective USD per 1M tokens** ([Forge LLMs pricing](https://developer.atlassian.com/platform/forge/runtime-reference/forge-llms-api-pricing/)):

| Model | Input | Output |
|---|---|---|
| Haiku 5.5 | $0.50 | $2.50 |
| Sonnet 5 / 5.5 | $2 | $10 |
| Opus 5.5 | $4 | $20 |

**Customer-side Rovo credits** ([How Rovo credits work](https://support.atlassian.com/rovo/docs/rovo-usage-limits/)):
included per user per month: Jira/Confluence/Bitbucket Standard 25, Premium 70, Enterprise 150 (Jira,
Confluence), pooled across the org. Basic agent message: 10 credits. Enriched TWG API calls: variable,
mostly 1-10 credits; single-product lookups and writes are free. Overage $0.01 per credit from
3 Dec 2026, on by default unless an admin caps it.

**Subscriptions** (customer side; check official pricing pages): Jira Free (10 users) and Bitbucket
Free (5 users) have no Rovo. Third-party summaries list Jira Standard around $9.70/user/month and
Bitbucket Standard $3.65/user/month.

### 7.2 Scenario A: Codegeist build and demo (now to 22 Dec)

Assumptions: ~3,000 function invocations at 512 MB averaging 4 s; ~600 criteria-coverage calls at
~4k input / ~600 output tokens.

| Item | Estimate |
|---|---|
| Demo site (Jira, Confluence, JSM, Rovo) | $0 |
| Bitbucket Free team workspace | $0 |
| Forge compute (~6,000 GB-s), KVS, logs | $0 (within free tier) |
| Forge LLMs | Haiku 5.5 ~$2, Sonnet 5 ~$8, Opus 5.5 ~$17 |
| **Total** | **~$2-17**, only if LLM billing is enabled |

Codegeist provides no Forge LLM credits and says LLM use is optional. To stay at $0, ship with
`llmEnabled=false` (Criteria_Coverage marked `EXCLUDED`, weights renormalise) and enable it only for
the recorded demo.

### 7.3 Scenario B: pilot team (illustrative)

Assumptions: 25 developers on Jira + Confluence + Bitbucket Standard, 1,000 PRs/month, 3 scorings
per PR, 5,000 panel views, 400 active work items, 20 agent messages per developer.

| Item | Who pays | Estimate / month |
|---|---|---|
| Forge compute (~11,500 GB-s), KVS, logs | Developer | $0 (free tier) |
| Forge LLMs, 3,000 coverage calls | Developer | Haiku 5.5 ~$10, Sonnet 5 ~$42 |
| Rovo agent messages (500 x 10 credits) | Customer | 5,000 credits |
| TWG enriched calls, contracts cached per version (~2,400 calls x ~5 credits) | Customer | ~12,000 credits |
| TWG enriched calls if blast radius is queried on every scoring (+3,000 calls) | Customer | +~15,000 credits |
| Included Rovo pool (25 users x 25 credits x 3 products) | Customer | 1,875 credits |
| **Customer overage** | Customer | **~$150/month cached, ~$300 uncached** |

Takeaways:

- Forge infrastructure is effectively free at this scale. The two real costs are LLM tokens (developer)
  and Rovo credits for TWG context (customer).
- Biggest cost lever: cache Intent Contracts and team-ownership lookups per `contractHash`, and use
  free single-product Jira/Confluence REST where a cross-product TWG traversal isn't needed.
- Default to Haiku for coverage; escalate to Sonnet only for long or ambiguous criteria.
- Dedupe LLM calls on `(contractHash, changeSetHash)`, as the design already specifies.
- Unknown: whether Preview TWG calls from Forge apps are billed yet (beta features are exempt unless
  stated). Measure with the Rovo credits CSV export on the demo site before quoting a customer.

## 8. Open questions to track

| Question | Status | Fallback |
|---|---|---|
| Do judges' sites have Rovo? | Asked on community, unanswered | Panel + MCP work without Rovo chat; video shows both |
| Can an install-link app call Preview TWG on a non-EAP site? | Community reports no allowlisting needed since Oct 2026; docs still mention "App not allowlisted" | Jira-only context with `POSSIBLY_OMITTED` flags |
| Is a two-app submission (Jira + Bitbucket) acceptable? | Unconfirmed | Option A (single Jira app) |
| Are TWG Preview calls billed in Rovo credits? | Unclear | Measure on demo site |
| `rovo:mcp` enable-tools bug on Jira + Confluence installs | Fix rolling out | Enable on Jira-only install, then connect Confluence |

## 9. Agreed LLM plan for the hackathon

| Role | Provider | Cost to us |
|---|---|---|
| Criteria coverage | Forge LLM, Haiku 5.5 default, Sonnet 5 escalation, behind `LlmSpendGuard` ($15/month cap, per-install daily cap) | ~$10, hard-capped |
| Chat and verdict explanations | Rovo agent | $0 (site's Rovo credits) |
| External agent pre-flight demo | Kiro or MCP Inspector as MCP client of `rovo:mcp` | $0 extra |
| Over budget / LLM off | Deterministic coverage (token overlap + `AC-n` references) | $0 |
| Automated tests / CI | Stub fixtures (rejected in production config) | $0 |

Rejected: BT internal LLM (employer policy/IP, not reachable from Forge, egress and data-residency
impact) and Kiro's LLM as the app's runtime model (no runtime API; Kiro acts only as an MCP client,
and coverage is always computed inside the app so a calling agent never grades its own change).

Forge LLM cost per coverage call (~4k in / ~600 out tokens): Haiku 5.5 ~$0.0035, Sonnet 5 ~$0.014.
Judge usage is billed to the app developer, which is why the spend guard exists. A payment method in
the developer space is required to enable Forge LLM.
