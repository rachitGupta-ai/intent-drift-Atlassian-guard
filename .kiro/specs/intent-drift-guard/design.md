# Design Document

## Overview

Intent Drift Guard is an Atlassian Forge app (Node.js/TypeScript runtime) that extends the IntentGuard pattern — *score divergence from declared intent, then ALLOW / ASK / BLOCK* — from the Linux shell into the AI-native SDLC. Instead of a shell command, the unit of judgment is a **Change_Set** (an agent's pre-flight planned change, or a pull request surfaced through Jira development information / the issue panel) scored against a versioned, permission-aware **Intent_Contract** assembled from the Teamwork Graph (TWG), Jira, and Confluence.

The app ships as a **single Jira-context Forge app** (Jira required, Confluence optional). A Forge app cannot hold Jira/Confluence site scopes and Bitbucket workspace scopes at once, so there is no Bitbucket PR trigger in the main app; PR-event automation is documented as a separate companion-app extension (see [Bitbucket Integration Strategy](#bitbucket-integration-strategy)).

The app is deterministic-first: a renormalized, weighted multi-component **Drift_Score** feeds an **ordered decision chain** in which hard rules (protected areas, policy denies, blast-radius floors) always beat soft scores. The single LLM-backed component (acceptance-criteria coverage) sits behind a pluggable `CoverageProvider` (`FORGE_LLM` → `DETERMINISTIC` → `EXCLUDED`) and an `LlmSpendGuard` that caps monthly spend and daily calls. It degrades gracefully: on timeout, malformed output, budget exhaustion, or when disabled, it falls back to the deterministic provider (if enabled) or is marked `EXCLUDED` and the remaining component weights renormalize. Every verdict and approval is written back to Jira (issue property + comment) and Confluence (a per-project Decision Log), so accountability flows back into the TWG and context compounds over time.

Two decision-time extensions close the loop between a verdict and what happens next. A **Transition_Gate** (`jira:workflowValidator`) makes Jira refuse a transition until the latest verdict is ALLOW or an independent human approved the override (Req 24). A **Path_To_Allow** analysis re-scores the change with out-of-scope, protected, or risky paths removed and tells the developer or agent the smallest removals that would make the verdict less restrictive (Req 25). An optional governance-insights extension adds approval and agent-behavior indicators to the dashboard (Req 26).

The app ships five surfaces plus an offline evaluation harness and a seed script:

| Surface | Forge module | Purpose |
|---|---|---|
| Jira issue panel | `jira:issuePanel` | Show the Intent_Contract, verdicts, and approval controls where work lives |
| Rovo agent + actions | `rovo:agent` + `action` × 4 | Conversational access; reusable actions `get_intent_contract`, `score_change_drift`, `request_approval`, `explain_verdict` |
| MCP pre-flight | `rovo:mcp` (exactly one) | External coding agents (Kiro, Cursor, Claude Code) check a planned change before opening a PR |
| Measurement dashboard | `jira:globalPage` | Governance metrics per project and time range |
| Admin config | `jira:adminPage` | Weights, thresholds, policy rules, protected areas, registered agents, gate policy |
| Transition gate | `jira:workflowValidator` | Fail-closed Jira transition rule driven by the stored verdict and approval state (Req 24) |

### Design goals and non-goals

- **Deterministic core.** Given identical `Component_Scores` and `Drift_Configuration`, the scorer and decision chain produce identical output (Req 8.5, 8.7). No wall-clock, randomness, or iteration-order dependence in the scoring path.
- **Fail safe.** No failure path ever yields ALLOW silently; every timeout/error/unavailable path degrades to ASK or BLOCK (Req 11).
- **Humans stay accountable.** ASK/BLOCK overrides need an independent human approver; agents can neither mutate contracts nor approve requests (Req 2.5, 12.3, 12.4, 16.8).
- **Platform-honest.** TWG reads always run as the user; a missing scope silently omits data, surfaced through `Context_Completeness` rather than an error (Req 3, 22.1); the app uses the TWG API and declares **no** `graph:connector` (Req 13.7).
- **Cost-bounded.** LLM use is optional, defaults to the cheapest adequate model, is deduplicated per `(contractHash, changeSetHash, provider, model)`, and is capped by a spend guard. Budget exhaustion never makes a verdict less restrictive than excluding the component (Req 6.3–6.5, 11.5).
- **Agents never grade themselves.** Criteria coverage is always computed inside the app; nothing an MCP client or agent supplies can lower a Drift_Score (Req 8.4, 17.2).
- **Enforce, then explain how to comply.** A verdict is enforced at the Jira transition (Req 24) and paired with the smallest path removals that would change it (Req 25). Both are derived from stored state or pure re-scoring, so neither adds an LLM call, a TWG call, or a way for an agent to loosen a verdict.
- **Non-goal:** persisting raw diff content (Req 22.3); writing to the graph (TWG API is read-only); blocking on asynchronous write-back (Req 22.6); automatic Bitbucket PR-event scoring in the core submission (see [Requirement Impact](#requirement-impact-and-proposed-requirement-changes)).

## Research Summary

Key platform facts that shaped the design (sourced from Atlassian Forge / Teamwork Graph developer docs; content rephrased for compliance with licensing restrictions):

- **Rovo MCP module.** An app may declare [at most one `rovo:mcp` module](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-mcp/); it exposes existing `action` keys as tools (max 50). External MCP exposure is **disabled by default** and a site/org admin must turn it on per installation before third-party clients can connect at `https://mcp.atlassian.com/forge/<appId>`. Tool calls run under the invoking user's permissions. From 5 Jan 2027, such apps must also declare `app.rovo` metadata. This directly supports Req 17.1, 17.6, and the "enable external MCP access" admin step in Req 21.4.
- **Teamwork Graph API.** [Reads always run as the current user](https://developer.atlassian.com/platform/forge/apis-reference/ui-api-bridge/requestTeamworkGraph/) (`asUser` on the backend, `requestTeamworkGraph` from the UI bridge); an app cannot query the graph as the app. This grounds Req 22.1 and the permission-aware assembly in Req 1.2.
- **Scopes.** [Every object type has its own read-only scope](https://developer.atlassian.com/platform/teamwork-graph/scopes/) of the form `read:graph:<object>:<product>` (e.g. `read:graph:issue:jira`). An admin can toggle individual scopes off, in which case queries for that entity are blocked server-side — this is exactly the "missing scope silently omits data" behavior that `Context_Completeness` must report (Req 3.2). Forge caps an app at 50 scopes.
- **Persisted / curated queries.** [Raw Cypher at request time is refused for new apps](https://developer.atlassian.com/platform/teamwork-graph/persisted-cypher-queries/); apps use curated GraphQL fields or **persisted Cypher queries** registered ahead of time and invoked by a query key with parameters. This is the mechanism behind Req 1.8 (retrieve a relationship "through a registered persisted query identified by a query key").
- **Connector exclusivity.** An app either calls the TWG API or provides a `graph:connector`, not both. The app therefore writes back to Jira/Confluence (which the TWG indexes) rather than ingesting via a connector (Req 13.7).

Additional findings from `docs/atlassian-setup-testing-integration-cost.md` (sections 4, 5, 7):

- **Bitbucket scope conflict (blocking).** One Forge app cannot combine Bitbucket workspace scopes with Jira/Confluence site scopes; deploy fails, and a Bitbucket-context app cannot call `requestJira` ([community](https://community.developer.atlassian.com/t/access-jira-and-bitbucket-scopes-in-the-same-forge-app/79065), [Codegeist thread](https://community.developer.atlassian.com/t/codegeist-2026-two-installation-links-and-which-bitbucket-plan-do-judges-test-on/103715)). Drives the single-Jira-app "Option A" below.
- **Runtime.** Node 20 reached EOL on 30 Apr 2026; Forge recommends `nodejs22.x` or `nodejs24.x` ([Node.js runtime](https://developer.atlassian.com/platform/forge/function-reference/nodejs-runtime/)). The manifest uses `nodejs24.x`.
- **Forge LLMs.** The `llm` module with `@forge/llm` gives Claude models without egress, keeping "Runs on Atlassian" eligibility; adding the module is a major version upgrade ([llm module](https://developer.atlassian.com/platform/forge/manifest-reference/modules/llm/)). There is **no free tier**; billing is per credit (input $0.10/credit, output $0.50/credit), roughly Haiku 5.5 ≈ $0.50 / $2.50 and Sonnet 5 ≈ $2 / $10 per 1M input/output tokens ([pricing](https://developer.atlassian.com/platform/forge/runtime-reference/forge-llms-api-pricing/)).
- **Invocation limits.** Resolvers have a 25 s hard limit; action functions 55 s, but Rovo chat was observed giving up after ~20 s; async consumers can run up to 900 s ([limits](https://developer.atlassian.com/platform/forge/limits-invocation/)). Drives the per-surface budgets.
- **TWG Preview pitfalls.** Queries need an operation name shaped `<company>_<operation>`; failures can return HTTP 200 with an `errors` body; rate limiting can look like an empty result; curated queries page at 25 rows and a short page may still report `hasNextPage: true` ([field notes](https://community.developer.atlassian.com/t/reading-the-teamwork-graph-api-from-a-forge-rovo-agent-the-failures-that-return-http-200-or-an-empty-list/103629)).
- **Rovo credits.** Enriched TWG calls consume the customer's Rovo credits (typically 1–10 each; overage $0.01/credit from 3 Dec 2026) ([Rovo credits](https://support.atlassian.com/rovo/docs/rovo-usage-limits/)). Intent Contracts are cached per `contractHash` to limit this.
- **Rovo action caveats.** Agents run from Automation rules do not call non-GET actions, and non-GET actions were reported unreliable in chat; a Rovo session opened from Atlassian Home may resolve to a different installation with empty app storage, so actions must be stateless.
- **Workflow validators.** [`jira:workflowValidator`](https://developer.atlassian.com/platform/forge/manifest-reference/modules/jira-workflow-validator/) is a Preview module for company-managed projects by default. A function validator receives the issue key, acting user, and transition statuses and returns `{ result, errorMessage }`; a failed validator keeps the work item in its status and shows the message. Function-validator create and edit work only in the new workflow editor, and no invocation time limit is documented. This grounds Req 24 and its "verify on the demo site" items.
- **`rovo:mcp` enable-tools bug.** Enabling tools while the app is already connected to Confluence fails; workaround is to enable on a Jira-only install, then connect Confluence ([community](https://community.developer.atlassian.com/t/rovo-mcp-external-endpoint-returns-not-allowed-to-expose-its-tools-when-enable-tools-is-turned-on-while-the-app-is-connected-to-jira-confluence/103670)).

Content was rephrased for compliance with licensing restrictions.

## Architecture

### System context

```mermaid
graph TB
    subgraph Clients
        DEV[Developer in Jira]
        EXT[External coding agent<br/>Kiro / Cursor / Claude Code]
        ROVO[Rovo chat user]
    end

    subgraph "Forge App: Intent Drift Guard"
        PANEL[jira:issuePanel]
        DASH[jira:globalPage<br/>Metrics Dashboard]
        ADMIN[jira:adminPage<br/>Config]
        AGENT[rovo:agent]
        ACTIONS[action x4<br/>get_intent_contract / score_change_drift<br/>request_approval / explain_verdict]
        MCP[rovo:mcp<br/>single module]

        subgraph "Resolvers / Core (Node.js backend)"
            ICB[IntentContractBuilder]
            CSI[ChangeSetIngestor]
            SCORER[DriftScorer]
            ENGINE[DecisionEngine]
            APPROVAL[ApprovalService]
            WB[WriteBackService]
            EXPL[ExplanationGenerator]
            CFG[ConfigService]
            AUDIT[AuditStore]
            COV[CoverageProvider<br/>FORGE_LLM / DETERMINISTIC / STUB]
            SPEND[LlmSpendGuard]
            TWGC[TwgClient wrapper]
        end

        STORE[(Forge Storage<br/>KVS + SQL: contracts, records,<br/>config, spend counters)]
    end

    subgraph "Systems of Record / Platform"
        TWG[(Teamwork Graph API<br/>asUser)]
        JIRA[(Jira + dev-info<br/>PR metadata)]
        CONF[(Confluence Decision Log)]
        LLM[Forge LLM<br/>@forge/llm Claude]
    end

    subgraph "Future extension (Option B, separate app)"
        BBAPP[Bitbucket companion app<br/>PR trigger / mergeCheck]
    end

    DEV --> PANEL
    DEV --> DASH
    ROVO --> AGENT --> ACTIONS
    EXT -->|OAuth 2.1| MCP --> ACTIONS
    PANEL & DASH & ADMIN --> ICB & SCORER & ENGINE & APPROVAL & CFG & AUDIT
    PANEL -->|Score PR| CSI
    ACTIONS --> CSI & ICB & SCORER & ENGINE & APPROVAL & EXPL

    ICB --> TWGC --> TWG
    ICB --> JIRA & CONF
    CSI -->|dev-info / TWG PR objects| JIRA
    CSI --> ENGINE
    SCORER --> COV
    COV --> SPEND
    COV -->|FORGE_LLM only| LLM
    ENGINE --> WB
    WB --> JIRA & CONF
    ICB & ENGINE & APPROVAL & AUDIT & CFG & SPEND --> STORE
    BBAPP -.->|signed payload to webtrigger| CSI
```

Rovo is a conversation and explanation surface only; it is **not** a coverage provider. Coverage is always computed inside the app by the configured `CoverageProvider`.

### Request-to-verdict flow

```mermaid
sequenceDiagram
    participant C as Client (MCP / Rovo / Panel "Score PR")
    participant CSI as ChangeSetIngestor
    participant ICB as IntentContractBuilder
    participant S as DriftScorer
    participant E as DecisionEngine
    participant A as AuditStore
    participant WB as WriteBackService (async)

    C->>CSI: change (PR or Preflight_Request)
    CSI->>CSI: normalize + classify Authorship_Type
    alt no linked Work_Item
        CSI-->>E: ASK / NO_LINKED_INTENT
    else linked
        CSI->>ICB: get/assemble Intent_Contract (asUser)
        ICB-->>S: Intent_Contract (+ Context_Completeness)
        CSI->>S: Change_Set
        par components (within Decision_Budget)
            S->>S: Scope_Mismatch
            S->>S: Criteria_Coverage (CoverageProvider + SpendGuard, FORGE_LLM → DETERMINISTIC → EXCLUDED)
            S->>S: Blast_Radius (TWG asUser, may EXCLUDE)
        end
        S->>S: composite + Authorship_Risk_Adjuster
        S-->>E: Drift_Score + Component_Scores
        E->>E: ordered decision chain
    end
    E->>A: persist Decision_Record (append-only)
    E-->>C: Verdict (+ explanation)
    E->>WB: enqueue write-back (async, retried)
    WB->>WB: Jira property + comment, Confluence Decision_Log
```

### External agent pre-flight flow (Kiro / any MCP client)

Any MCP client (Kiro, Cursor, Claude Code, MCP Inspector) connects to the app's single `rovo:mcp` endpoint (`https://mcp.atlassian.com/forge/<appId>`) after an admin enables external tools. Before opening a PR, the agent submits its planned `changedPaths` and summary; the app treats this as a `Preflight_Request` with `AGENT` authorship and the authenticated user as Agent_Operator (Req 17.2). The agent never supplies coverage assessments; the app computes them itself.

```mermaid
sequenceDiagram
    participant K as Kiro / MCP client
    participant M as rovo:mcp (idg-mcp)
    participant A as score_change_drift action (stateless)
    participant CSI as ChangeSetIngestor
    participant ICB as IntentContractBuilder
    participant S as DriftScorer
    participant G as LlmSpendGuard
    participant E as DecisionEngine
    participant R as AuditStore
    participant WB as WriteBackService (async)

    K->>M: tools/call score_change_drift {workItemKey, changedPaths, changeSummary}
    M->>A: invoke as authenticated user (asUser)
    A->>CSI: fromPreflight (Authorship=AGENT, operator=caller)
    CSI->>ICB: getOrAssemble (cache by contractHash)
    ICB-->>S: Intent_Contract
    par within action budget (~12 s)
        S->>S: Scope_Mismatch
        S->>G: reserve(worst-case cost) for FORGE_LLM
        alt reservation granted
            S->>S: Criteria_Coverage via @forge/llm, then G.reconcile(actual usage)
        else budget/cap exhausted or LLM fails
            S->>S: DETERMINISTIC fallback or EXCLUDED
        end
        S->>S: Blast_Radius (TWG asUser)
    end
    S-->>E: Drift_Score + components (+ coverageProvider/model)
    E-->>A: Verdict
    A->>R: append PREFLIGHT Decision_Record
    A->>WB: enqueue write-back
    A-->>M: Verdict, out-of-scope paths, unaddressed criteria, suggestions, partial-context warning
    M-->>K: tool result
    alt ALLOW
        K->>K: proceed and open PR
    else ASK
        K->>K: pause, show rationale, ask human (approval via issue panel)
    else BLOCK
        K->>K: stop, revise plan to remove drift, re-check
    end
```

The sample agent instruction shipped with the docs (Req 17.7) tells the agent to call `score_change_drift` before opening a PR and to follow the ALLOW/ASK/BLOCK branch above.

### Deployment and timing model

Each synchronous surface has its own budget, all below the Forge hard limits (Req 11.1, 22.6):

| Surface | Budget (default) | Hard limit | Rationale |
|---|---|---|---|
| Rovo action / MCP tool | `actionBudgetMs` ≈ 12 s | 55 s action limit | Rovo chat observed giving up after ~20 s |
| Issue panel / admin / dashboard resolver | `panelBudgetMs` ≈ 20 s | 25 s resolver limit | Leaves headroom for storage writes |
| Async consumer (write-back, future PR events) | n/a | 900 s | Off the user-facing path |

The effective `Decision_Budget` for a request is the budget of the invoking surface. `decisionBudgetMs` (Req 9.6 default 20 s) remains the configured upper bound and is used for the panel; the action/MCP budget is `min(actionBudgetMs, decisionBudgetMs)`. The scorer runs its three components concurrently under a shared deadline; each component's time allotment is derived from the surface budget (e.g. Criteria_Coverage gets `coverageShare × surfaceBudget` minus a fixed margin for the deterministic fallback and decision chain). The LLM-backed provider self-excludes on timeout (Req 6.4). Write-back retries and Decision_Log updates run asynchronously via a Forge queue consumer (Req 22.6).

### Bitbucket Integration Strategy

**Adopted: Option A — single Jira app.** PR-derived Change_Sets arrive through three paths, none needing Bitbucket workspace scopes:

| Path | Source | Change_Set fields | Notes |
|---|---|---|---|
| (a) Pre-flight | `score_change_drift` via Rovo action or MCP tool | Planned `changedPaths`, summary, AGENT authorship | Primary path for coding agents (Req 4.2, 17) |
| (b) PR metadata | Jira development information / TWG pull-request objects linked to the Work_Item | PR ref, title, author, status; changed paths **if exposed (verify)** | Exact scopes (e.g. `read:dev-info:jira`, `read:graph:pull-request:<provider>`) and whether file paths are available are **to verify** on the demo site |
| (c) Panel "Score PR" | Issue panel lists linked PRs from (b); user picks one, optionally pastes changed paths / diff summary | As (b), plus user-supplied paths | Human-triggered, runs in the panel budget |

When (b) yields no changed paths, the panel prompts for them (c); if none are supplied, Scope_Mismatch returns EXCLUDED for lack of paths and the verdict proceeds on the remaining components.

**Future extension: Option B — Bitbucket companion app.** A separate Forge app installed in the Bitbucket workspace subscribes to `avi:bitbucket:created:pullrequest` / `avi:bitbucket:updated:pullrequest` (and optionally provides `bitbucket:mergeCheck`). It builds a minimal payload (PR ref, changed paths, commit messages, author, Work_Item key from branch/title) and POSTs it, HMAC-signed with a shared secret stored as a Forge secret, to a `webtrigger` on the Jira app. The Jira app verifies signature and timestamp, then enqueues async scoring. Trade-offs: two install links (organiser acceptance unconfirmed), egress to the webtrigger domain, secret management, and merge checks only block on Bitbucket Premium. Option C (direct Bitbucket REST via egress and a workspace token) is rejected: it runs as a bot, not the user, and loses "Runs on Atlassian".

## Components and Interfaces

All backend reads against Jira, Confluence, and the Teamwork Graph run as the requesting user. TWG calls use `@forge/api` `asUser` on resolvers and the `requestTeamworkGraph` bridge from the frontend (Req 1.2, 22.1).

### Shared types (excerpt)

```typescript
type ReasonCode =
  | 'INSUFFICIENT_INTENT' | 'PARTIAL_CONTEXT' | 'NO_LINKED_INTENT'
  | 'AGENT_CONTRACT_MUTATION_REJECTED' | 'LLM_INVALID_RESPONSE' | 'LLM_TIMEOUT'
  | 'LLM_DISABLED' | 'BLAST_RADIUS_UNAVAILABLE' | 'PROTECTED_AREA'
  | 'CALIBRATION_CLAMP' | 'AGENT_CONTAINMENT' | 'DECISION_TIMEOUT'
  | 'ENGINE_ERROR' | 'SCORE_UNAVAILABLE' | 'SELF_APPROVAL_REJECTED'
  | 'AGENT_APPROVAL_REJECTED' | 'POLICY_DENY' | 'POLICY_REQUIRE_APPROVAL'
  | 'PREFLIGHT'
  | 'LLM_BUDGET_EXHAUSTED'           // monthly spend cap reached (LlmSpendGuard)
  | 'LLM_DAILY_CAP'                  // per-installation daily call cap reached
  | 'COVERAGE_DETERMINISTIC_FALLBACK'; // coverage score produced by DETERMINISTIC after FORGE_LLM failed

type CoverageProviderKind = 'FORGE_LLM' | 'DETERMINISTIC' | 'STUB';

type VerdictAction = 'ALLOW' | 'ASK' | 'BLOCK';          // ordered ALLOW < ASK < BLOCK
type AuthorshipType = 'HUMAN' | 'AGENT' | 'MIXED';
type Assessment = 'ADDRESSED' | 'PARTIAL' | 'NOT_ADDRESSED';
type CompletenessState = 'RETRIEVED' | 'EMPTY' | 'POSSIBLY_OMITTED';
type OmissionReason = 'MISSING_SCOPE' | 'NO_PERMISSION' | 'TRANSIENT_ERROR' | null;
// TRANSIENT_ERROR: TWG rate-limit / transient failure after retries (see TwgClient wrapper rules)

// A component returns either a score in [0,1] or the EXCLUDED marker with a reason.
const EXCLUDED = Symbol('EXCLUDED');
type ComponentValue = number | typeof EXCLUDED;
```

### IntentContractBuilder

Assembles and versions permission-aware Intent_Contracts (Req 1, 2, 3).

```typescript
interface IntentContractBuilder {
  // Returns the latest contract, assembling a new version only if content changed (Req 2.3).
  getOrAssemble(workItemKey: string, actor: Actor): Promise<IntentContract>;

  // Human-initiated refresh/amend; creates a new version recording the amending user (Req 2.4).
  // Rejects agent-originated create/amend/delete with AGENT_CONTRACT_MUTATION_REJECTED (Req 2.5).
  refresh(workItemKey: string, actor: Actor): Promise<IntentContract>;

  getVersion(workItemKey: string, version: number): Promise<IntentContract | null>;
}

// Internal collaborators
interface TwgReader {
  // Curated field or persisted Cypher query by key; never raw Cypher at request time (Req 1.8).
  runPersisted<T>(queryKey: string, params: Record<string, unknown>, actor: Actor): Promise<TwgResult<T>>;
}
// TwgResult distinguishes "returned empty" from "omitted: scope/permission" so the builder
// can fill Context_Completeness correctly (Req 3.2, 3.3).
type TwgResult<T> = { data: T; omitted: false } | { omitted: true; reason: OmissionReason };
```

**TwgClient wrapper rules** (all TWG access goes through it; Req 1.2, 3.2, 22.1):

1. `asUser()` only (backend) or `requestTeamworkGraph` (UI bridge); no app-identity reads.
2. Every query carries an operation name `<company>_<operation>` (e.g. `idg_contractSources`; company ≥ 3 chars, operation ≥ 4 chars). Names are constants, checked by a unit test.
3. A call succeeds only when `data` is present **and** `errors` is empty. HTTP 200 with an `errors` body is a failure.
4. Rate-limit and transient errors retry with bounded exponential backoff inside the caller's deadline; if still failing, the category is `POSSIBLY_OMITTED` (never `EMPTY`). This requires widening `OmissionReason` to include `TRANSIENT_ERROR` (see [Requirement Impact](#requirement-impact-and-proposed-requirement-changes)).
5. Curated queries are paginated until `hasNextPage === false` (25-row pages; a short page may still have more), bounded by a max-page guard that marks the category `POSSIBLY_OMITTED` if hit.
6. Raw Cypher is never sent; only curated fields or persisted queries by key (Req 1.8).

**Contract caching.** Assembled contracts are cached per `(workItemKey, contractHash)` with source-level change detection (Jira `updated` timestamps, Confluence page versions). A cache hit skips enriched TWG traversals, saving compute and the customer's Rovo credits. Cache reads never bypass permission: the requesting user's read access to the work item is re-checked before a cached contract is returned (Req 15.6, 18.4).

Assembly steps: resolve work item summary/description/parent epic, linked Confluence pages, linked work items, contributing goals, owning team (Req 1.1); record each `Intent_Source` with ARI/URL, category, timestamp (Req 1.3); extract `Acceptance_Criteria` linked to their source (Req 1.4); derive `Declared_Areas` from referenced paths/components/services (Req 1.5); include prior `Decision_Record` references for the item and parent epic (Req 1.6). If description, criteria, and linked sources are all absent, produce `INSUFFICIENT_INTENT` (Req 1.7). Build the `Context_Completeness` report across the seven categories (Req 3.1).

### ChangeSetIngestor

```typescript
interface ChangeSetIngestor {
  // Option A: PR metadata from Jira dev-info / TWG PR objects, plus optional user-supplied
  // paths from the panel "Score PR" flow. Option B (future) feeds the same method from a
  // verified companion-app webtrigger payload.
  fromPullRequest(pr: PullRequestRef, extra: PanelPrInput | null, actor: Actor): Promise<ChangeSet>; // Req 4.1
  fromPreflight(req: PreflightRequest, actor: Actor): Promise<ChangeSet>;    // Req 4.2
  classifyAuthorship(cs: ChangeSetDraft): AuthorshipType;                    // Req 4.3
  normalize(cs: ChangeSet): ChangeSet;                                       // idempotent (Req 4.6)
}
```

Authorship is classified from commit trailers, author accounts registered as agents in config, and the preflight source (Req 4.3). An unresolved operator on an AGENT/MIXED set is recorded as `UNRESOLVED` (Req 4.4). A change referencing no work item short-circuits to an ASK verdict with `NO_LINKED_INTENT` (Req 4.5).

### DriftScorer and components

```typescript
interface ScoringComponent {
  readonly key: ComponentKey;                 // 'scope' | 'criteria' | 'blast'
  score(contract: IntentContract, cs: ChangeSet, cfg: DriftConfiguration,
        deadline: Deadline, actor: Actor): Promise<ComponentResult>;
}
interface ComponentResult {
  value: ComponentValue;                       // number in [0,1] or EXCLUDED
  reason?: ReasonCode;                         // set when EXCLUDED
  detail?: unknown;                            // e.g. out-of-scope paths, impacted teams
}

interface DriftScorer {
  score(contract: IntentContract, cs: ChangeSet, cfg: DriftConfiguration,
        deadline: Deadline, actor: Actor): Promise<DriftScoreResult>;
}
interface DriftScoreResult {
  driftScore: number | 'UNAVAILABLE';          // Req 8.1, 8.2
  components: Record<ComponentKey, ComponentResult>;
  preAdjustmentScore: number | 'UNAVAILABLE';  // for the invariant in Req 8.4
  riskMarkers: AgentRiskMarker[];
}
```

- **ScopeMismatchComponent** — fraction of changed paths matching no `Declared_Area`; `EXCLUDED` when the contract has no Declared_Areas; returns the unmatched path list; order-independent; returns 0 when all paths match (Req 5).
- **CriteriaCoverageComponent** — per-criterion `ADDRESSED | PARTIAL | NOT_ADDRESSED`; score = weighted fraction not addressed (0 / 0.5 / 1); delegates the assessment to the configured `CoverageProvider` and runs the fallback chain (see below); `EXCLUDED` on malformed response (`LLM_INVALID_RESPONSE`), timeout (`LLM_TIMEOUT`), disabled provider (`LLM_DISABLED`), or spend limits (`LLM_BUDGET_EXHAUSTED`, `LLM_DAILY_CAP`) when no fallback applies; caches by `(contractHash, changeSetHash, provider, model)`; sends only criteria text, diff summary, and paths after secret redaction (Req 6).
- **BlastRadiusComponent** — resolves owning teams of changed areas and dependent work items/services via TWG as the user; monotonic saturating score; returns impacted teams + dependents with ARIs; `EXCLUDED` (`BLAST_RADIUS_UNAVAILABLE`) when both ownership and dependency categories are omitted/unavailable (Req 7).
- **AuthorshipRiskAdjuster** — for AGENT/MIXED sets carrying ≥1 `Agent_Risk_Marker`, raises the drift score by the configured per-marker uplift, capped at 1.0; never lowers (Req 8.3, 8.4).

```typescript
interface AuthorshipRiskAdjuster {
  // Returns max(input, input + Σ uplift) capped at 1.0; result >= input always (Req 8.4).
  adjust(base: number, cs: ChangeSet, cfg: DriftConfiguration): { score: number; markers: AgentRiskMarker[] };
}
```

### CoverageProvider

`CriteriaCoverageComponent` selects a provider from `DriftConfiguration.coverageProvider` (Req 6.1, 6.5, 20.4).

```typescript
interface CoverageProvider {
  readonly kind: CoverageProviderKind;
  assess(input: CoverageInput, deadline: Deadline, ctx: CoverageContext): Promise<CoverageOutcome>;
}
interface CoverageInput {                    // already redacted (Req 6.7, 22.5)
  criteria: { id: string; text: string }[];
  changedPaths: string[];
  diffSummary: string;                       // summary only, never the full diff
  commitMessages: string[];                  // DETERMINISTIC only; not sent to the LLM
  declaredAreas: DeclaredArea[];             // DETERMINISTIC only
}
interface CoverageContext {
  installationId: string;
  environment: 'development' | 'staging' | 'production';
  eventTimestamp: string;                    // from the request; used for spend buckets, never Date.now()
}
type CoverageOutcome =
  | { ok: true; assessments: Record<string, Assessment>; provider: CoverageProviderKind; model?: string;
      usage?: { inputTokens: number; outputTokens: number } }
  | { ok: false; reason: ReasonCode };       // LLM_TIMEOUT | LLM_INVALID_RESPONSE | LLM_DISABLED
                                             // | LLM_BUDGET_EXHAUSTED | LLM_DAILY_CAP
```

| Provider | Use | Behavior |
|---|---|---|
| `FORGE_LLM` | Hackathon/demo default | `@forge/llm` `chat()` with Claude. Default `forgeLlmDefaultModel` = `claude-haiku-5-5`; escalates to `forgeLlmEscalationModel` = `claude-sonnet-5` by the deterministic rule below. Requests structured JSON `{ criteriaId: ADDRESSED\|PARTIAL\|NOT_ADDRESSED }`, `max_tokens = llmMaxOutputTokens`, input truncated to `llmMaxInputTokens`. Output validated against a JSON schema: every criterion id present exactly once, values in the enum, no extra keys. Any violation → `LLM_INVALID_RESPONSE` (Req 6.3). Calls go through `LlmSpendGuard`. |
| `DETERMINISTIC` | $0 fallback and budget-exhausted path | Pure function. Per criterion: tokenize (lowercase, split on non-alphanumerics, drop stop-words and tokens < 3 chars) and compute overlap with tokens from declared areas, changed paths (path segments + camel/snake split), diff summary, and commit messages. An explicit criterion-ID reference (e.g. `AC-3` in commit or PR text) → ADDRESSED. Otherwise overlap ratio `r = |T_c ∩ T_change| / |T_c|`: `r ≥ detAddressedThreshold` (default 0.5) → ADDRESSED, `r ≥ detPartialThreshold` (default 0.2) → PARTIAL, else NOT_ADDRESSED. No clock, randomness, or LLM. |
| `STUB` | Automated tests / CI only | Returns fixtures keyed by `(contractHash, changeSetHash)`. Config validation rejects `STUB` when `environment == production`, and the production build does not register the STUB provider. |

**Model escalation rule (deterministic).** Escalate from the default to the escalation model iff `criteria.length > escalationCriteriaCount` (default 8) **or** `Σ estimateTokens(criterion.text) > escalationCriteriaTokens` (default 1,500), where `estimateTokens(s) = ceil(utf8Length(s) / 4)`. The rule reads only the redacted input and config, so the same input always selects the same model.

**Fallback chain.**

```
assessCoverage(input, cfg, deadline, ctx):
  primary = providerFor(cfg.coverageProvider)         # FORGE_LLM | DETERMINISTIC | STUB
  if not cfg.llmEnabled and primary.kind == FORGE_LLM: out = { ok:false, reason: LLM_DISABLED }
  else: out = try primary.assess(...) catch -> { ok:false, reason: LLM_INVALID_RESPONSE }
  if out.ok: return out
  if primary.kind == FORGE_LLM and cfg.deterministicFallbackEnabled:
      det = DETERMINISTIC.assess(input)                # pure; cannot fail on valid input
      det.reasonCodes += [out.reason, COVERAGE_DETERMINISTIC_FALLBACK]
      return det
  return EXCLUDED + out.reason                         # renormalize remaining weights (Req 8.1)
```

The chain never throws to the scorer: every path returns a score or `EXCLUDED` with a reason. The provider and model that produced the score are recorded on the Verdict (`coverageProvider`, `coverageModel`).

**Fallback floor.** When coverage comes from a *fallback* (DETERMINISTIC after a FORGE_LLM failure, budget exhaustion, or daily cap), the scorer computes the composite twice, with the fallback coverage score and with coverage EXCLUDED, and uses the more restrictive value: `driftScore = max(withFallback, withExcluded)`, where UNAVAILABLE ranks above every number (if `withExcluded` is UNAVAILABLE, the drift score is UNAVAILABLE and the chain yields ASK with `SCORE_UNAVAILABLE`, exactly as when coverage is excluded). A degraded LLM path therefore never produces a less restrictive verdict than the pre-existing EXCLUDED behavior. When `DETERMINISTIC` is the configured primary provider, no floor is applied.

**Self-grading guardrail.** Coverage is always computed inside the app. Neither `score_change_drift` (Rovo or MCP) nor any other input accepts a client-supplied coverage assessment, and the Kiro/MCP pre-flight path passes only `workItemKey`, `changedPaths`, and `changeSummary`. If a future path accepts agent-supplied assessments, they are combined as `max(appScore, agentScore)` and recorded separately, so they can only raise the Drift_Score, never lower it.

### LlmSpendGuard

Bounds Forge LLM spend. It sits outside the deterministic scorer, so its storage reads do not affect Req 8.7; it only decides whether a `FORGE_LLM` call may happen.

```typescript
interface LlmSpendGuard {
  // Reserve worst-case cost before the call. Denied -> LLM_BUDGET_EXHAUSTED or LLM_DAILY_CAP.
  reserve(req: { model: string; maxInputTokens: number; maxOutputTokens: number },
          ctx: CoverageContext): Promise<{ granted: true; reservationId: string; reservedUsd: number }
                                       | { granted: false; reason: 'LLM_BUDGET_EXHAUSTED' | 'LLM_DAILY_CAP' }>;
  // Replace the reservation with the actual cost from returned token usage (or release it on failure).
  reconcile(reservationId: string, usage: { inputTokens: number; outputTokens: number } | null): Promise<void>;
  usage(ctx: { environment: string; month: string }): Promise<SpendSummary>;   // admin page + dashboard
}
```

- **Rates.** Per-model credit rates come from `@forge/llm` `list()` pricing, cached per environment for `llmRateCacheTtlMs`. On failure the guard uses `llmStaticRates` from config. Cost = `inputTokens × inCreditsPer1M / 1e6 × $0.10 + outputTokens × outCreditsPer1M / 1e6 × $0.50`. Defaults: Haiku 5.5 = 5 credits per 1M (≈ $0.50 in / $2.50 out); Sonnet 5 = 20 (≈ $2 / $10).
- **Caps.** `llmMonthlyBudgetUsd` (default 15) per app environment, bucket `spend:{env}:{YYYY-MM}`. `llmDailyCallCapPerInstall` (default 200), bucket `calls:{installationId}:{YYYY-MM-DD}`. Buckets use the UTC month/day of `ctx.eventTimestamp`, which the caller passes in (no wall-clock reads inside the guard).
- **Check before, reconcile after.** `reserve` computes worst-case cost from `llmMaxInputTokens`/`llmMaxOutputTokens` and grants only if `spent + reserved + worstCase ≤ budget` and `calls + 1 ≤ dailyCap`. `reconcile` swaps the reservation for actual cost (release on failure). Stale reservations older than `llmReservationTtlMs` are expired by the next reserve on that bucket.
- **Concurrency across invocations.** Forge functions run concurrently, so counters are updated atomically. Primary: Forge SQL, one row per bucket, updated with a single conditional statement (`UPDATE llm_spend SET reserved_usd = reserved_usd + ? WHERE bucket = ? AND spent_usd + reserved_usd + ? <= ?`) inside a transaction; zero affected rows = denied. Fallback if SQL is unavailable: KVS with N sharded counters per bucket and optimistic compare-and-set retries, using a per-shard budget of `budget / N`. The SQL path never overshoots. The sharded path can overshoot by at most one in-flight reservation's worst-case cost per shard (≤ `N × maxReservationUsd`), which is accepted and shown on the admin page.
- **Exhaustion.** A denied reservation makes `FORGE_LLM` return `LLM_BUDGET_EXHAUSTED` / `LLM_DAILY_CAP`, and the fallback chain applies (DETERMINISTIC or EXCLUDED). Never ALLOW silently: an exhausted budget yields the same or a stricter verdict than excluding the component.
- **Dedup.** A cache hit on `(contractHash, changeSetHash, provider, model)` bypasses the guard entirely, so repeat checks cost $0.
- **Visibility.** The admin page shows month-to-date spend, reservations, today's calls per installation, rate source (live/static), and cap settings. The dashboard shows LLM-vs-deterministic coverage share and budget-exhausted counts.

### DecisionEngine

```typescript
interface DecisionEngine {
  decide(input: DecisionInput): Verdict;       // pure, synchronous, deterministic (Req 8.7, 10)
}
interface DecisionInput {
  contract: IntentContract;
  changeSet: ChangeSet;
  scoreResult: DriftScoreResult;
  cfg: DriftConfiguration;
  policyMatches: PolicyMatch[];
  protectedAreaHit: boolean;
  calibrationMode: boolean;
  budgetExceeded: boolean;                      // feeds DECISION_TIMEOUT (Req 11.1)
  engineError: boolean;                         // feeds ENGINE_ERROR (Req 11.2)
}
```

The chain is a pure function (no I/O) so it is trivially deterministic and replayable (Req 18.5). Ordering and rules are in [Key Algorithms](#key-algorithms).

### ApprovalService

```typescript
interface ApprovalService {
  request(verdictId: string, requester: Actor, justification: string): Promise<ApprovalRequest>; // Req 12.1
  eligibleApprovers(req: ApprovalRequest, actor: Actor): Promise<AccountId[]>;                    // Req 12.2,12.5,12.6,12.9
  approve(reqId: string, approver: HumanInteraction): Promise<ApprovalOutcome>;                   // Req 12.3,12.4,12.7
  expireDue(now: Instant): Promise<number>;                                                       // Req 12.8
}
```

Eligible approvers are members of the owning team and impacted teams resolved via TWG, excluding the change author and the Agent_Operator (Req 12.2). Self-approval (author/operator/requester) is rejected with `SELF_APPROVAL_REJECTED` (Req 12.3); any approval arriving via Rovo agent, action, or MCP rather than a human UI interaction is rejected with `AGENT_APPROVAL_REJECTED` (Req 12.4). BLOCK overrides require an owning-team member or project admin; protected-area BLOCKs require a project admin (Req 12.5, 12.6). No eligible approver → route to project admins (Req 12.9); expiry keeps the original verdict (Req 12.8).

### WriteBackService

```typescript
interface WriteBackService {
  enqueue(record: DecisionRecord): Promise<void>;   // called from the sync path, returns fast
  flush(record: DecisionRecord): Promise<WriteBackState>; // async worker; idempotent (Req 13.6)
}
type WriteBackState = 'DONE' | 'WRITE_BACK_PENDING';
```

Writes a Decision_Record summary to a Jira issue property (Req 13.1); adds a Jira comment for ASK/BLOCK verdicts and approval outcomes (Req 13.2); appends to the project's Confluence Decision_Log, creating the page if absent (Req 13.3, 13.4). Failures keep the record in app storage and retry with exponential backoff up to 5 attempts, marking it `WRITE_BACK_PENDING` until success (Req 13.5). Idempotency keys on the Decision_Record id guarantee exactly one comment and one log entry per record even under retries (Req 13.6). The app declares no `graph:connector` (Req 13.7).

### ExplanationGenerator

```typescript
interface ExplanationGenerator {
  explain(verdict: Verdict, contract: IntentContract, cfg: DriftConfiguration): Explanation;
}
interface Explanation {
  template: string;                 // deterministic, always present (Req 14.1, 14.3)
  narrative?: string;               // LLM, grounded only in verdict + contract (Req 14.2)
  citations: SourceCitation[];      // title + link per referenced Intent_Source (Req 14.4)
  suggestions: string[];            // corrective hints surfaced to MCP pre-flight (Req 17.3)
}
```

### TransitionGate (Req 24)

A `jira:workflowValidator` implemented with a **function**, not a Jira expression, because the decision needs approval state that lives in app storage. Jira calls the function on every transition that carries the validator and passes `{ issue: { id, key }, user: { accountId }, transition: { from, to }, context: { cloudId } }`. The function returns `{ result: boolean, errorMessage?: string }`; on `false` Jira keeps the work item in its current status and shows the message ([module reference](https://developer.atlassian.com/platform/forge/manifest-reference/modules/jira-workflow-validator/)).

```typescript
type GateOutcome = 'PASS' | 'FAIL';
type GateReasonCode =                  // separate from Verdict ReasonCode so exhaustive Verdict switches are untouched
  | 'GATE_VERDICT_ALLOW' | 'GATE_APPROVED' | 'GATE_NOT_APPROVED'
  | 'GATE_NO_VERDICT' | 'GATE_STALE_VERDICT' | 'GATE_UNAVAILABLE';

interface GateState {                  // everything the pure function reads
  gateVerdict: { id: string; action: VerdictAction; reasonCodes: ReasonCode[]; contractVersion: number } | null;
  approvalStatuses: ApprovalStatus[];  // statuses of the Approval_Requests for gateVerdict.id
  latestContractVersion: number | null;
  cfg: Pick<DriftConfiguration, 'gateUnscoredPolicy' | 'gateStaleVerdictCheck'>;
}
interface GateDecision { outcome: GateOutcome; reasonCode: GateReasonCode; message?: string }

evaluateGate(state: GateState): GateDecision                     // src/core/gate.ts, pure, deterministic
selectGateVerdict(records: DecisionRecord[]): DecisionRecord | null  // pure; Gate_Verdict rule below
```

**Decision order (first match wins; Req 24.3–24.8).**

| # | Condition | Outcome | Reason |
|---|---|---|---|
| 1 | no Gate_Verdict | `cfg.gateUnscoredPolicy` (default `FAIL`) | `GATE_NO_VERDICT` |
| 2 | `gateStaleVerdictCheck` and `latestContractVersion > gateVerdict.contractVersion` | `FAIL` | `GATE_STALE_VERDICT` |
| 3 | `gateVerdict.action == ALLOW` | `PASS` | `GATE_VERDICT_ALLOW` |
| 4 | any approval status is `APPROVED` | `PASS` | `GATE_APPROVED` |
| 5 | otherwise (ASK or BLOCK, no approved override) | `FAIL` | `GATE_NOT_APPROVED` |

`GATE_UNAVAILABLE` is produced by the service wrapper, never by the pure function, whenever reading state or evaluating throws (Req 24.8). Staleness is checked before ALLOW so a pass cannot outlive the intent it was judged against.

**Gate_Verdict selection.** `selectGateVerdict` keeps `VERDICT` records, prefers the latest record whose `preflight` is false (a pull request verdict), and falls back to the latest pre-flight verdict only when no pull request verdict exists. Ties on `createdAt` break on record id so the choice is deterministic. Without this rule an agent could pre-flight an innocent plan, build something else, and be passed on the plan alone.

**Failure message.** The `errorMessage` on `GATE_NOT_APPROVED` names the verdict action and reason codes and points to the Issue Panel ("Request approval from the Intent Drift Guard panel on this work item"). It carries no scores, paths, contract text, or approver names, because the gate reads storage as the app rather than as a user (see below).

```mermaid
sequenceDiagram
    participant U as User
    participant J as Jira workflow engine
    participant G as Transition_Gate function
    participant S as App storage
    U->>J: transition work item to Done
    J->>G: validate with issue key, user, transition
    G->>S: read Gate_Verdict, approvals, contract version, config
    alt gate decision is PASS
        G-->>J: result true
        J-->>U: transition applied
    else gate decision is FAIL
        G-->>J: result false with error message
        J-->>U: transition rejected and message shown
    end
    G->>S: append Gate_Evaluation_Entry, best effort
```

**Ports and wiring (Req 24.9, 24.10, 24.12, 24.13).**

```typescript
interface GateStateReader {            // read-only; no write method exists on this type
  read(workItemKey: string): Promise<GateState>;
}
interface GateEvaluationLog {          // append-only; no update or delete (mirrors Req 18.3)
  append(entry: GateEvaluationEntry): Promise<void>;
  countFailures(projectKey: string, fromIso: string, toIso: string): Promise<{ workItemKey: string }[]>;
}
interface GateEvaluationEntry {
  id: string; workItemKey: string; projectKey: string;
  transitionFromId?: string; transitionToId?: string;
  actor: AccountId; outcome: GateOutcome; reasonCode: GateReasonCode; createdAt: string;
}
```

`createTransitionGate({ reader, log, nowIso })` returns `validate(args) → { result, errorMessage? }`. It reads state, calls `evaluateGate`, appends the entry inside its own try/catch (a failed append never changes the decision, Req 24.13), and wraps the whole path so any error becomes `FAIL` with `GATE_UNAVAILABLE`. It receives no LLM provider, TWG client, scorer, or write-capable service, so Req 24.9 holds structurally. The clock is supplied at the composition root, so `src/core/` stays clock-free.

**Reading as the app.** A validator runs inside a transition request, so the gate reads stored records without the per-user readability filter that `AuditStore.query` applies for display (Req 18.4). That is acceptable because the output is limited to the verdict action, reason codes, and a pointer to the panel, and the caller already holds Browse and Transition permission on the work item. The dashboard count, which does display derived data, applies the readable-work-item filter (Req 24.14).

**Gate evaluation log.** Entries are kept apart from `DecisionRecord`s, so the Req 19.6 partition, replay (Req 18.5), and write-back (no Jira comment, Req 24.12) are untouched. They are stored in KVS under `gate:{projectKey}:{YYYYMMDD}:{id}` so the dashboard can count by project and day range with a prefix query. The log is best effort and not a compliance record of every Jira-side attempt: Jira may evaluate a validator more than once for one user action (verify on the demo site), so the dashboard labels the figure "gate failures", not "blocked transitions".

**Why an agent cannot unlock the gate.** `APPROVED` is set only by `ApprovalService.approve` from a human UI interaction, never from an action or MCP call (Req 12.3, 12.4); `request_approval` only creates a `PENDING` request; the gate's reader type has no write method (Req 24.10).

**Platform notes to verify (task 41.2).**
- `jira:workflowValidator` is a **Preview** module, enabled for company-managed projects by default (`projectTypes`). Create and edit for function validators work only in the new workflow editor.
- The module reference does not state an invocation time limit. The gate makes at most four storage reads and no network calls; measure it on the demo site.
- The property table lists `resolver` as required, while the reference example declares only `function`. Confirm `forge lint` accepts the manifest below.
- The behavior when the app is uninstalled is not documented for function validators. The documented administrator escape hatch is removing the validator from the transition in the workflow editor.
- **Rejected alternative:** a Jira-expression validator reading the `intent-drift-guard.decisions` issue property. Write-back is asynchronous and can lag (`WRITE_BACK_PENDING`), so the gate would judge stale state.

### CounterfactualAnalyzer (Req 25)

A pure function in `src/core/counterfactual.ts` that answers: *which of the paths I changed, if removed, would make this verdict less restrictive?* It reuses the existing pure building blocks (`scoreScopeMismatch`, the risk-marker derivation inside `computeDriftScore`, `matchPolicyRules`, `protectedAreaHit`, `decide`) over a Change_Set with fewer paths. It calls no provider and no storage.

```typescript
interface CounterfactualRequest {
  contract: IntentContract;
  changeSet: ChangeSet;
  original: Verdict;
  cfg: DriftConfiguration;
  policyRules: PolicyRule[];
  protectedAreas: ProtectedArea;
  recorded: Record<ComponentKey, RecordedComponentScore>;  // 'criteria' and 'blast' are held at these values
  blastTeamCount: number;
  calibrationMode: boolean;
}

type PathToAllow =
  | { status: 'ALTERNATIVES'; held: ComponentKey[]; alternatives: PathAlternative[]; truncatedCandidates: boolean }
  | { status: 'NO_PATH_TO_ALLOW'; held: ComponentKey[]; decidingRule: string; reasonCodes: ReasonCode[] }
  | { status: 'NOT_APPLICABLE' };                          // original action is ALLOW

interface PathAlternative {
  removedPaths: string[];            // lexicographic
  remainingPathCount: number;        // always >= 1
  driftScore: number | 'UNAVAILABLE';
  action: VerdictAction;             // strictly less restrictive than original.action
  reachesAllow: boolean;
  decidingRule: string;
}

analyzePathToAllow(req: CounterfactualRequest): PathToAllow
```

**Algorithm (Req 25.4–25.11).**

```
analyzePathToAllow(req):
  if original.action == ALLOW: return NOT_APPLICABLE
  if original.reasonCodes intersects {DECISION_TIMEOUT, ENGINE_ERROR, INSUFFICIENT_INTENT,
                                      NO_LINKED_INTENT, SCORE_UNAVAILABLE}:
       return NO_PATH_TO_ALLOW                                      # no path removal can fix these
  candidates = sorted unique changed paths that are
       outside every Declared_Area, or hit a Protected_Area, or match a DENY Policy_Rule,
       or carry an Agent_Risk_Marker
  truncated  = |candidates| > 12;  candidates = first 12 in lexicographic order
  accepted   = []
  for k in 1..3:                                                    # fewest removals first
    for subset in combinations(candidates, k) in lexicographic order:
      if subset covers all changed paths: continue                  # never an empty change
      if any a in accepted with a.removed ⊂ subset and a.action <= action(subset): continue   # not minimal
      v = decide(rescore(changeSet minus subset, held 'criteria' and 'blast'))
      if rank(v.action) < rank(original.action): accepted.push({subset, v})
  if accepted is empty: return NO_PATH_TO_ALLOW(original.decidingRule, original.reasonCodes)
  return top 3 of accepted ordered by (|removed|, driftScore asc, removed joined lexicographic)
```

`rescore` recomputes the scope component, the Agent_Risk_Markers, the Protected_Area hit, and the Policy_Rule matches from the remaining paths, takes `criteria` and `blast` from `req.recorded`, then calls `compositeScore` and `decide` with `blastTeamCount`, `calibrationMode`, and the unchanged config, contract, policies, and areas. The search is bounded at 12 + 66 + 220 = 298 pure evaluations, so the cost per verdict is negligible and needs no deadline accounting beyond a guard.

**What the result honestly means.**
- Coverage and blast radius are **held** at their recorded values and named in `held`. If a verdict is ASK because of the blast-radius floor, no path removal appears to help, and the analyzer says `NO_PATH_TO_ALLOW` with the deciding rule instead of inventing one.
- It is advice about a *plan*. An agent that removes a file from its plan and then edits the file anyway is caught only when the pull request is scored (Req 17.5 links the pull request verdict to earlier pre-flight records, and the Gate_Verdict rule prefers the pull request verdict).
- It varies only paths. It never suggests editing the contract, loosening policies, or changing thresholds, so it cannot become a way to talk the guard out of a decision (Req 25.2, 2.5).

**Integration.** `VerdictService.evaluate` calls the analyzer after `decide` for ASK and BLOCK verdicts. The call sits in its own try/catch and is skipped when the surface deadline has under a small margin left; either way the Verdict is returned unchanged (Req 25.20). The result is returned in the service's result envelope and stored through a `PathToAllowStore` (KVS key `idg:p2a:{verdictId}`, written once, holding only paths, scores, and actions, Req 25.19). It is deliberately **not** a field on `Verdict` or `DecisionRecord`, so the replay property (Req 18.5), the record shape, and the Req 18.3 append-only rule are unaffected. `explain_verdict` reads the stored value (Req 25.17); a missing entry returns "not available", never a recomputation from conversation text.

**Agent loop.** The MCP response for ASK or BLOCK carries `pathToAllow`. The sample agent instruction tells the agent to apply a listed removal to its plan (or ask its operator), call `score_change_drift` again, and stop after a bounded number of attempts, so the Kiro demo reads: pre-flight → BLOCK → `pathToAllow` → revised pre-flight → ALLOW.

### Governance insights (Req 26, optional)

Pure functions in `src/core/insights.ts`, called by the dashboard resolver over the same readable Decision_Records the existing metrics use (Req 26.4):

- `rapidApprovals(records, thresholdMs = 60000)`: approvals whose outcome time minus request creation time is below the threshold, with count and share.
- `approverConcentration(records, minApprovals = 5, share = 0.6)`: the top approver's share and a flag.
- `repeatDrifters(records, minVerdicts = 3)`: Agent_Operators with at least that many ASK or BLOCK verdicts on AGENT-authored change sets, ordered by count descending then account ID.
- `driftTrend(records, workItemKey)` (delivers Req 23.4 when built): the Drift_Score series for one work item in creation order.

All inputs are sorted into a canonical order before aggregation, so results do not depend on record order (Property 38). The thresholds are exported constants rather than configuration, to avoid growing the admin surface for an optional feature.

### Surface resolvers

- **Issue panel** (Req 15): renders latest contract + sources + criteria + declared areas + completeness; verdict list with score breakdown, reason codes, explanation, authorship, approval status; approve/reject controls for eligible approvers; refresh for users with edit permission; UI Kit components with text labels alongside color; shows only data the viewer may read. For ASK and BLOCK verdicts it also shows the stored **Path_To_Allow** (removed paths, resulting score and action, and the held components) or "no path to ALLOW" with the deciding rule (Req 25.16), and a one-line note when the Transition_Gate would currently pass or fail the work item (read from `evaluateGate`, Req 24).
- **Rovo agent + actions** (Req 16): agent prompt grounds answers in contracts/verdicts from its actions; four typed actions; schema-invalid input returns an error naming the bad fields; **no** action creates/amends/deletes contracts or approves requests. Rovo is used for conversation and verdict explanation only, never as a coverage provider.
  - **Stateless actions.** Each action derives everything from its inputs plus Forge storage keyed by work item / verdict id. No session state is kept between calls, because a Rovo session opened from Atlassian Home may resolve to a different installation with empty app storage. A missing verdict id returns a "not found on this installation" error instead of a guess.
  - **Approval path.** `request_approval` is `actionVerb: CREATE`. Agents run from Automation rules do not call non-GET actions, and non-GET actions were reported unreliable in chat. The action is kept for completeness, but the **issue panel is the primary approval path**, and the agent prompt tells users to request and approve overrides there. Approving is never exposed as an action (Req 12.4, 16.8).
- **MCP server** (Req 17): one `rovo:mcp` module exposing the same four action keys as tools; `score_change_drift` via MCP is treated as a `Preflight_Request` with `AGENT` authorship and the authenticated user as Agent_Operator; returns verdict + out-of-scope paths + unaddressed criteria + suggestions + `pathToAllow` for ASK/BLOCK (Req 25.15); writes a `PREFLIGHT` Decision_Record; later PR verdicts link back to prior PREFLIGHT records; every tool call runs under the caller's permissions.
- **Metrics dashboard** (Req 19): drift rate, ALLOW/ASK/BLOCK rates, median approval latency, override rate per project/time range; split by authorship; "drift caught before review" count; share of partial-context verdicts; computed only from readable records. Also shows coverage-provider mix (FORGE_LLM / DETERMINISTIC / EXCLUDED), LLM spend month-to-date, and budget-exhausted counts from `LlmSpendGuard.usage`, plus the count of gate failures per project and time range from `GateEvaluationLog.countFailures`, filtered to readable work items (Req 24.14). The optional governance insights (rapid approvals, approver concentration, repeat drifters, drift trend) render in a separate section (Req 26).
- **Admin page** (Req 9): in addition to weights/thresholds/policies, edits coverage provider, models, escalation thresholds, fallback toggle, spend caps, token limits, and surface budgets, and displays live spend/usage, and edits the gate policy (`gateUnscoredPolicy`, `gateStaleVerdictCheck`, Req 24.6, 24.7, 24.15).
- **Transition gate** (Req 24): `src/surfaces/gate/validator.ts` exports the `gate` handler wired by the composition root; it is the only surface that reads state as the app.

## Data Models

```typescript
interface IntentContract {
  workItemKey: string;
  version: number;                 // monotonic per work item (Req 2.1)
  contentHash: string;             // over canonicalized content (Req 2.1)
  status: 'OK' | 'INSUFFICIENT_INTENT';
  intentSources: IntentSource[];
  acceptanceCriteria: AcceptanceCriterion[];
  declaredAreas: DeclaredArea[];
  owningTeamAri?: string;
  dependencies: { workItemAri?: string; serviceAri?: string }[];
  goals: { ari: string; title: string }[];
  priorDecisionRecordIds: string[];
  contextCompleteness: ContextCompleteness;
  amendedBy?: AccountId;           // set for human amend (Req 2.4)
  assembledAt: string;             // ISO instant
}

interface IntentSource {
  ref: string;                     // ARI or URL (Req 1.3)
  category: 'WORK_ITEM' | 'PARENT_EPIC' | 'CONFLUENCE_PAGE' | 'GOAL'
          | 'LINKED_WORK_ITEM' | 'PRIOR_DECISION';
  title: string;
  retrievedAt: string;
}

interface AcceptanceCriterion { id: string; text: string; sourceRef: string; } // Req 1.4
interface DeclaredArea { kind: 'PATH_GLOB' | 'COMPONENT' | 'SERVICE'; value: string; sourceRef: string; } // Req 1.5

interface ContextCompleteness {
  categories: Record<CompletenessCategory, { state: CompletenessState; reason: OmissionReason }>;
  partial: boolean;                // true if any category POSSIBLY_OMITTED (Partial_Context, Req 3)
}
type CompletenessCategory =
  | 'WORK_ITEM' | 'PARENT_EPIC' | 'CONFLUENCE_PAGES' | 'LINKED_WORK_ITEMS'
  | 'GOALS' | 'TEAM_OWNERSHIP' | 'DEPENDENCIES';   // Req 3.1

interface ChangeSet {
  changeSetHash: string;
  workItemKey?: string;            // absent -> NO_LINKED_INTENT (Req 4.5)
  changedPaths: string[];
  diffSummary: string;             // summary only; raw diff never persisted (Req 22.3)
  commitMessages: string[];
  authorAccountId?: AccountId;
  authorshipType: AuthorshipType;  // Req 4.3
  agentOperator: AccountId | 'UNRESOLVED' | null;  // Req 4.4
  prRef?: PullRequestRef;          // present for PR-sourced sets (Req 4.1)
  source: 'PULL_REQUEST' | 'PREFLIGHT';            // Req 4.2
  prOrigin?: 'DEV_INFO' | 'PANEL' | 'COMPANION_APP';  // Option A paths; COMPANION_APP = future Option B
}

interface PullRequestRef {         // from Jira dev-info / TWG PR objects (fields: verify on demo site)
  provider: 'bitbucket' | 'github' | 'other';
  repository: string;
  id: string;
  url: string;
  ari?: string;
}

type AgentRiskMarker =
  | 'CICD_CONFIG' | 'DEPENDENCY_MANIFEST' | 'AUTH_CODE'
  | 'SECRETS_LIKE_FILE' | 'TEST_DELETION';          // Req 8.3 / glossary

interface Verdict {
  id: string;
  action: VerdictAction;
  driftScore: number | 'UNAVAILABLE';
  componentScores: Record<ComponentKey, { value: number | 'EXCLUDED'; reason?: ReasonCode }>;
  matchedRules: string[];
  reasonCodes: ReasonCode[];
  decidingRule: string;
  contractVersion: number;
  contractHash: string;
  changeSetHash: string;
  configVersion: number;           // Req 9.5
  authorshipType: AuthorshipType;
  preflight: boolean;              // Req 17.4
  coverageProvider: CoverageProviderKind | 'EXCLUDED';  // which provider produced the criteria score
  coverageModel?: string;          // e.g. 'claude-haiku-5-5'; absent for DETERMINISTIC/STUB/EXCLUDED
  coverageFallbackFloorApplied?: boolean;               // true if max(withFallback, withExcluded) chose withExcluded
  surface: 'PANEL' | 'ACTION' | 'MCP' | 'ASYNC';        // determines the budget used
  createdAt: string;
}

interface DriftConfiguration {
  version: number;                 // Req 9.4
  weights: Record<ComponentKey, number>;           // non-negative, >=1 positive (Req 9.2)
  askThreshold: number;            // default 0.4 (Req 9.6)
  blockThreshold: number;          // default 0.75; 0<=ask<block<=1 (Req 9.2, 9.6)
  calibrationMinimum: number;      // default 20 (Req 9.6)
  decisionBudgetMs: number;        // default 20000 (Req 9.6, 11.1); upper bound for all surfaces
  panelBudgetMs: number;           // default 20000; must be < 25000 resolver limit
  actionBudgetMs: number;          // default 12000; Rovo action + MCP tool path
  coverageShare: number;           // fraction of surface budget allotted to Criteria_Coverage, default 0.6
  authorshipUpliftPerMarker: number;
  blastRadiusTeamFloor: number;    // teams -> ASK floor (Req 10.4)
  blastRadiusSaturation: { teamK: number; depK: number };  // Req 7.2
  approvalExpiryMs: number;        // Req 12.8
  llmEnabled: boolean;             // Req 6.5
  coverageProvider: CoverageProviderKind;          // default 'FORGE_LLM'; 'STUB' rejected in production
  forgeLlmDefaultModel: string;    // default 'claude-haiku-5-5'
  forgeLlmEscalationModel: string; // default 'claude-sonnet-5'
  escalationCriteriaCount: number; // default 8
  escalationCriteriaTokens: number;// default 1500
  deterministicFallbackEnabled: boolean;           // default true
  detAddressedThreshold: number;   // default 0.5
  detPartialThreshold: number;     // default 0.2; 0 <= partial < addressed <= 1
  llmMonthlyBudgetUsd: number;     // default 15, per app environment
  llmDailyCallCapPerInstall: number; // default 200
  llmMaxInputTokens: number;       // default 4000
  llmMaxOutputTokens: number;      // default 600
  llmStaticRates: Record<string, { inCreditsPer1M: number; outCreditsPer1M: number }>; // fallback rates
  llmRateCacheTtlMs: number;       // default 86400000
  llmReservationTtlMs: number;     // default 120000
  disabledComponents: ComponentKey[];  // ablation (Req 8.8)
  registeredAgentAccountIds: AccountId[];
  gateUnscoredPolicy: 'PASS' | 'FAIL';   // Transition_Gate outcome when no Verdict exists; default 'FAIL' (Req 24.6)
  gateStaleVerdictCheck: boolean;        // fail a verdict older than the latest contract; default true (Req 24.7)
  editedBy: AccountId;             // Req 9.4
}

interface PolicyRule {
  id: string;
  pattern: string;                 // over file paths or change attributes
  scope?: { projectKey?: string; authorshipType?: AuthorshipType };
  action: 'DENY' | 'REQUIRE_APPROVAL' | 'ALLOW';   // Req 10.3, 10.8
}
interface ProtectedArea { globs: string[]; } // plus implicit app policy files + contracts (Req 10.2)

interface ApprovalRequest {
  id: string;
  verdictId: string;
  requester: AccountId;
  justification: string;           // >= 20 chars (Req 12.1)
  eligibleApprovers: AccountId[];
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED';
  originalAction: VerdictAction;
  fromProtectedArea: boolean;      // Req 12.6
  createdAt: string; expiresAt: string;
}

interface DecisionRecord {         // append-only (Req 18.3)
  id: string;
  kind: 'VERDICT' | 'APPROVAL_OUTCOME' | 'AGENT_MUTATION_REJECTED' | 'CONFIG_CHANGE';
  workItemKey?: string;
  verdict?: Verdict;               // full fields for replay (Req 18.2, 18.5)
  approval?: { approver: AccountId; outcome: 'APPROVED' | 'REJECTED'; at: string }; // Req 12.7
  preflight?: boolean;             // Req 17.4
  linkedPreflightIds?: string[];   // Req 17.5
  writeBackState: WriteBackState;  // Req 13.5
  actor: AccountId;
  createdAt: string;
}
```

```typescript
interface SpendBucket {            // Forge SQL row (primary) or KVS shard set (fallback)
  bucket: string;                  // 'spend:{env}:{YYYY-MM}' | 'calls:{installationId}:{YYYY-MM-DD}'
  spentUsd: number;                // reconciled actual cost
  reservedUsd: number;             // outstanding worst-case reservations
  calls: number;                   // for daily-cap buckets
  reservations: { id: string; usd: number; at: string }[];  // expired after llmReservationTtlMs
}
interface SpendSummary {
  monthToDateUsd: number; reservedUsd: number; budgetUsd: number;
  callsTodayByInstall: Record<string, number>; rateSource: 'LIVE' | 'STATIC';
}
```

**Configuration validation additions** (extending Req 9.2, 9.3): `coverageProvider ∈ {FORGE_LLM, DETERMINISTIC, STUB}` and `STUB` rejected when the environment is production; `0 ≤ detPartialThreshold < detAddressedThreshold ≤ 1`; `llmMonthlyBudgetUsd ≥ 0`, `llmDailyCallCapPerInstall ≥ 0` (0 disables FORGE_LLM calls); `llmMaxInputTokens, llmMaxOutputTokens > 0`; `0 < actionBudgetMs ≤ decisionBudgetMs`, `0 < panelBudgetMs ≤ min(decisionBudgetMs, 24000)`; `0 < coverageShare < 1`; both model ids non-empty.

**Gate and counterfactual additions.** `gateUnscoredPolicy` must be `'PASS'` or `'FAIL'` and `gateStaleVerdictCheck` must be a boolean; otherwise the submission is rejected and the last valid version is retained (Req 24.15, extending Req 9.3). Two new stores hold derived data outside the immutable records:

```typescript
interface StoredPathToAllow {      // KVS key idg:p2a:{verdictId}; written once; paths, scores, and actions only (Req 25.19)
  verdictId: string;
  workItemKey: string;
  result: PathToAllow;
  computedAt: string;              // ISO instant from the request, never the wall clock
}
// GateEvaluationEntry: see TransitionGate; KVS key gate:{projectKey}:{YYYYMMDD}:{id}; append-only
```

Persistence lives in Forge storage and holds only app data, contract versions, change-set metadata, decision records, gate evaluation entries, stored Path_To_Allow results, and spend counters — never raw diff content (Req 22.3). Contract versions and decision records are immutable/append-only (Req 2.2, 18.3).

## Key Algorithms

### Contract versioning and hashing (Req 2.1, 2.3, 6.6)

```
canonicalize(contract):
  omit version, contentHash, assembledAt, retrieval timestamps
  sort sources by ref; sort criteria by id; sort declaredAreas by (kind,value)
  JSON-stringify with sorted keys
assembleVersion(workItemKey, actor):
  content  = canonicalize(assembledContent)
  hash     = sha256(content)
  latest   = storage.latest(workItemKey)
  if latest and latest.contentHash == hash: return latest        # no new version (Req 2.3)
  version  = (latest?.version ?? 0) + 1
  store immutably; return
```

`contentHash` keyed canonicalization also gives the serialize/deserialize round-trip identity (Req 2.6) and the Criteria_Coverage cache key (Req 6.6).

### Composite Drift Score (Req 8.1, 8.2, 8.4, 8.6, 8.8)

```
compositeScore(components, cfg):
  active = { k: v.value | k in components,
             v.value is number,
             k not in cfg.disabledComponents }          # ablation excludes (Req 8.8)
  if active is empty: return UNAVAILABLE                  # all EXCLUDED (Req 8.2)
  num = Σ_k cfg.weights[k] * active[k]
  den = Σ_k cfg.weights[k]
  base = num / den                                        # renormalized (Req 8.1)
  { score, markers } = authorshipRiskAdjuster.adjust(base, changeSet, cfg)
  assert score >= base and 0 <= score <= 1                # Req 8.4, 8.6
  return score
```

Pure arithmetic over a weight map iterated in a fixed key order — no clock, randomness, or hash-set iteration (Req 8.7), guaranteeing determinism (Req 8.5).

When the coverage score came from a fallback, the scorer applies the fallback floor: `final = max(composite(withFallback), composite(coverage EXCLUDED))` before the authorship adjuster, with UNAVAILABLE ranking above every number. The coverage provider kind and model are inputs recorded on the Verdict, so replay (Req 18.5) recomputes from the recorded component scores without re-calling any provider.

### Ordered decision chain (Req 10, 11)

```
decide(input):
  if input.engineError:    return ASK + ENGINE_ERROR        # Req 11.2
  if input.budgetExceeded: return ASK + DECISION_TIMEOUT    # Req 11.1
  if contract.status == INSUFFICIENT_INTENT: return ASK + INSUFFICIENT_INTENT  # Req 11.4
  if changeSet.workItemKey absent: return ASK + NO_LINKED_INTENT               # Req 4.5

  # 1 protected-area override (hard)
  if input.protectedAreaHit: return BLOCK + PROTECTED_AREA                     # Req 10.2
  # 2 policy DENY (hard)
  if any DENY in policyMatches: return BLOCK + POLICY_DENY (name rule)         # Req 10.3
  # 3 blast-radius floor
  floor = ALLOW
  if blastTeams >= cfg.blastRadiusTeamFloor: floor = ASK                       # Req 10.4
  # 4 threshold map
  if driftScore == UNAVAILABLE: base = ASK + SCORE_UNAVAILABLE                 # Req 11.3
  else: base = map(driftScore, askThreshold, blockThreshold) -> ALLOW/ASK/BLOCK# Req 10.5
  v = max(base, floor)                                     # ALLOW<ASK<BLOCK
  # 5 calibration clamp (only threshold-derived BLOCK -> ASK)
  if calibrationMode and v == BLOCK and decidingRule == THRESHOLD:
       v = ASK + CALIBRATION_CLAMP                                             # Req 10.6
  # 6 agent containment
  if v == ALLOW and authorship in {AGENT,MIXED} and operator == UNRESOLVED:
       v = ASK + AGENT_CONTAINMENT                                            # Req 10.7
  # 7 policy REQUIRE_APPROVAL floor
  if any REQUIRE_APPROVAL in policyMatches and v == ALLOW:
       v = ASK + POLICY_REQUIRE_APPROVAL                                      # Req 10.8
  # 8 final action floor: every rule after threshold (except calibration) only tightens
  if contextCompleteness.partial: add reason PARTIAL_CONTEXT                   # Req 3.5
  return v
```

Each post-threshold rule other than the calibration clamp produces a verdict at least as restrictive as its input (Req 10.9); protected-area and policy-DENY short-circuit to BLOCK before any softening can occur (Req 10.10); every failure/degradation branch returns ASK or BLOCK (Req 11.5).

### Blast radius score (Req 7.2, 7.5)

```
blastScore(teams, deps, cfg):
  t = distinct non-owning teams touched
  d = dependent work items affected
  # monotonic saturating: more impact never lowers the score
  return 1 - exp(-(t/cfg.teamK + d/cfg.depK))
```

Monotonic non-decreasing in both `t` and `d`, so a superset impact set scores ≥ a subset (Req 7.5).

### Criteria coverage (Req 6.1–6.7)

```
coverage(contract, changeSet, cfg, deadline, ctx):
  if contract.acceptanceCriteria empty: return EXCLUDED           # nothing to assess
  input = redactSecrets({ criteria, changedPaths, diffSummary,    # Req 6.7, 22.5
                          commitMessages, declaredAreas })
  model = (provider == FORGE_LLM) ? selectModel(input.criteria, cfg) : null
  key   = (contractHash, changeSetHash, provider, model)
  if cache[key]: return cache[key]                                # repeat checks cost $0 (Req 6.6)

  FORGE_LLM.assess(input, deadline, ctx):
    r = spendGuard.reserve({model, cfg.llmMaxInputTokens, cfg.llmMaxOutputTokens}, ctx)
    if !r.granted: return { ok:false, reason: r.reason }          # LLM_BUDGET_EXHAUSTED | LLM_DAILY_CAP
    resp = forgeLlm.chat(model, prompt(input.criteria, input.changedPaths, input.diffSummary),
                         max_tokens = cfg.llmMaxOutputTokens, deadline)
    # actual usage if returned; on timeout keep worst-case as spent (call may still be billed);
    # release (null) only if the request was never sent
    spendGuard.reconcile(r.reservationId, resp?.usage ?? (sent ? WORST_CASE : null))
    if timeout:              return { ok:false, reason: LLM_TIMEOUT }          # Req 6.4
    if !schemaValid(resp):   return { ok:false, reason: LLM_INVALID_RESPONSE } # Req 6.3
    return { ok:true, assessments, provider: FORGE_LLM, model, usage }

  out = assessCoverage(input, cfg, deadline, ctx)                 # fallback chain (CoverageProvider)
  if out is EXCLUDED: return out
  score = Σ w(assessment) / |criteria|        # ADDRESSED 0, PARTIAL .5, NOT_ADDRESSED 1 (Req 6.2)
  cache[key] = score; return score

selectModel(criteria, cfg):                                       # deterministic escalation
  tokens = Σ ceil(utf8Length(c.text) / 4)
  return (|criteria| > cfg.escalationCriteriaCount or tokens > cfg.escalationCriteriaTokens)
         ? cfg.forgeLlmEscalationModel : cfg.forgeLlmDefaultModel
```

Only criteria text, changed paths, and the diff summary are sent to the LLM; commit messages and declared areas are used by the DETERMINISTIC provider only.

### Spend guard reservation (atomic)

```
reserve(req, ctx):
  month = utcMonth(ctx.eventTimestamp); day = utcDay(ctx.eventTimestamp)   # no Date.now()
  worst = cost(req.model, req.maxInputTokens, req.maxOutputTokens, rates())
  BEGIN
    expireStaleReservations(spend:{env}:{month}, calls:{install}:{day}, ctx.eventTimestamp)
    n1 = UPDATE llm_spend SET reserved_usd = reserved_usd + worst
         WHERE bucket = 'spend:{env}:{month}' AND spent_usd + reserved_usd + worst <= budget
    if n1 == 0: ROLLBACK; return denied(LLM_BUDGET_EXHAUSTED)
    n2 = UPDATE llm_calls SET calls = calls + 1
         WHERE bucket = 'calls:{install}:{day}' AND calls + 1 <= dailyCap
    if n2 == 0: ROLLBACK; return denied(LLM_DAILY_CAP)
  COMMIT; return granted(worst)

reconcile(id, usage):
  actual = usage == WORST_CASE ? worst(id)
         : usage ? cost(model, usage.inputTokens, usage.outputTokens, rates()) : 0
  UPDATE ... SET reserved_usd = reserved_usd - worst(id), spent_usd = spent_usd + actual
```

Bucket rows are created lazily with `INSERT ... ON DUPLICATE KEY` no-op semantics before the update.

## Forge Manifest

```yaml
app:
  id: ari:cloud:ecosystem::app/<uuid>
  runtime:
    name: nodejs24.x                      # Node 20 EOL 30 Apr 2026
  compatibility:                          # install in both products for cross-product calls
    jira:
      required: true
    confluence:
      required: false
  rovo:                                   # required for rovo:mcp apps from 2027-01-05
    description: Scores code changes for divergence from declared Jira/Confluence intent.
  # No `licensing` entry: it disables the sharing link judges install from.

permissions:
  scopes:
    # Jira / Confluence read + write-back (Req 13, 15, 22.2)
    - read:jira-work
    - write:jira-work                     # issue property + comment write-back (Req 13.1,13.2)
    - read:confluence-content.summary
    - write:confluence-content            # Decision_Log page create/append (Req 13.3,13.4)
    # Teamwork Graph per-object read-only scopes, each mapped to a using requirement (Req 22.2)
    - read:graph:issue:jira               # work items, links, dependencies (Req 1.1,7.1)
    - read:graph:project:jira             # project / space (Req 1.1)
    - read:graph:page:confluence          # linked spec pages (Req 1.1)
    - read:graph:user:atlassian           # team membership / approvers (Req 7.1,12.2)
    # PR metadata via Jira dev-info / TWG PR objects (Req 4.1, Option A). Exact scopes: VERIFY
    # on the demo site, e.g. read:dev-info:jira and/or read:graph:pull-request:<provider>.
    - storage:app                         # KVS + Forge SQL: contracts, records, spend counters
    # No Bitbucket workspace scopes: they cannot coexist with Jira/Confluence site scopes.
    # No external egress: Forge LLM is reached through the `llm` module, not fetch.

modules:
  llm:                                    # Forge LLMs (adding this is a MAJOR version upgrade)
    - key: idg-llm
      model:
        - claude
  sql:                                    # Forge SQL for atomic spend counters (verify module syntax)
    - key: idg-sql
      engine: mysql
  jira:issuePanel:
    - key: idg-issue-panel
      resource: panel-ui
      resolver: { function: panel-resolver }
      title: Intent Drift Guard
  jira:globalPage:
    - key: idg-dashboard
      resource: dashboard-ui
      resolver: { function: dashboard-resolver }
      title: Intent Drift Guard Metrics
  jira:adminPage:
    - key: idg-admin
      resource: admin-ui
      resolver: { function: admin-resolver }
      title: Intent Drift Guard Config
  rovo:agent:
    - key: idg-agent
      name: Intent Drift Guard
      description: Grounds answers in Intent Contracts and Verdicts from its actions.
      prompt: resource://agent-prompt
      actions: [get-intent-contract, score-change-drift, request-approval, explain-verdict]
  action:
    - key: get-intent-contract
      name: get_intent_contract
      function: act-get-contract
      actionVerb: GET
      inputs: { workItemKey: { type: string, required: true } }
    - key: score-change-drift
      name: score_change_drift
      function: act-score
      actionVerb: GET
      inputs:
        workItemKey: { type: string, required: true }
        changedPaths: { type: string, required: true }
        changeSummary: { type: string, required: false }
    - key: request-approval
      name: request_approval
      function: act-request-approval
      actionVerb: CREATE
      inputs:
        verdictId: { type: string, required: true }
        justification: { type: string, required: true }
    - key: explain-verdict
      name: explain_verdict
      function: act-explain
      actionVerb: GET
      inputs: { verdictId: { type: string, required: true } }
  rovo:mcp:                               # exactly one (Req 17.1)
    - key: idg-mcp
      name: Intent Drift Guard
      tools: [get-intent-contract, score-change-drift, request-approval, explain-verdict]
  jira:workflowValidator:                 # Transition_Gate (Req 24); Preview module, no new scopes needed
    - key: idg-transition-gate
      name: Intent Drift Guard gate
      description: Allows the transition only when the latest verdict is ALLOW or an independent human approved the override.
      function: gate-validator
      projectTypes: ['company-managed']
  # No avi:bitbucket:* trigger (Option A). Future Option B adds a `webtrigger` here that
  # receives signed PR payloads from a separate Bitbucket companion app.
  consumer:                               # async write-back queue (Req 13.5, 22.6)
    - key: idg-writeback-consumer
      queue: writeback
      resolver: { function: writeback-worker }

function:
  - { key: panel-resolver, handler: index.panel }
  - { key: dashboard-resolver, handler: index.dashboard }
  - { key: admin-resolver, handler: index.admin }
  - { key: act-get-contract, handler: index.getContract }
  - { key: act-score, handler: index.score }
  - { key: act-request-approval, handler: index.requestApproval }
  - { key: act-explain, handler: index.explain }
  - { key: writeback-worker, handler: index.writeback }
  - { key: gate-validator, handler: index.gate }

resources:
  - { key: panel-ui, path: static/panel/build }
  - { key: dashboard-ui, path: static/dashboard/build }
  - { key: admin-ui, path: static/admin/build }
  - { key: agent-prompt, path: resources/agent-prompt.txt }
```

Manifest changes versus the earlier draft: runtime `nodejs20.x` → `nodejs24.x`; added `llm` (`idg-llm`) and `sql` modules; removed the `api.atlassian.com` egress entry that was there for the LLM; added `app.compatibility` (Jira required, Confluence optional); removed the `avi:bitbucket:*` trigger and its `pr-event-handler` function (scope conflict, see [Bitbucket Integration Strategy](#bitbucket-integration-strategy)). Adding `llm` and any scope change are major version upgrades (`forge deploy` then `forge install --upgrade`), so they land early in the build.

The `jira:workflowValidator` module reads only app storage, so it needs no scope beyond those already listed (`read:jira-work` is already present and is what attaches `modifiedFields` to the validator argument). It is not an `action`, so the "exactly four action keys" and "only `request-approval` is non-GET" invariants of the manifest snapshot test still hold; the test gains an assertion that exactly one `jira:workflowValidator` module exists and that it names a declared function.

The four actions are declared once and referenced by both `rovo:agent.actions` and `rovo:mcp.tools`, so the agent and external MCP clients share the same reusable actions. None of the actions mutate contracts or approve requests (Req 16.8). The app declares no `graph:connector`, keeping it compatible with TWG API use (Req 13.7).

## Platform Constraints and How They Are Honored

| Constraint | Handling | Requirement |
|---|---|---|
| TWG reads run as the user | `asUser` on resolvers, `requestTeamworkGraph` from UI; no app-level graph calls | 1.2, 22.1 |
| Missing TWG scope silently omits data | `TwgReader` distinguishes `omitted:true {reason}` from empty; builder marks `POSSIBLY_OMITTED` / `MISSING_SCOPE`; surfaced in panel/agent/MCP and tagged on verdicts | 3.2, 3.4, 3.5 |
| No permission on a referenced object | Category marked `POSSIBLY_OMITTED` / `NO_PERMISSION`; object content excluded | 3.3 |
| App calls TWG API **or** provides `graph:connector`, not both | No `graph:connector`; write-back to Jira/Confluence which TWG indexes | 13.7 |
| At most one `rovo:mcp` module | Single `idg-mcp` module referencing the four action keys | 17.1 |
| External MCP disabled by default | Admin enablement documented as a setup step | 21.4 |
| Forge invocation time limit (resolver 25 s, action 55 s; Rovo chat gives up ~20 s) | Per-surface budgets: action/MCP ≈ 12 s, panel ≈ 20 s; components share a deadline derived from the surface budget; write-back async (consumer up to 900 s) | 11.1, 22.6 |
| Raw Cypher refused at request time | Curated fields or persisted queries by key | 1.8 |
| No raw diff in storage/logs/LLM | Diff summary only persisted; secret redaction before LLM; logs omit secrets/diff/email, identify by account id | 6.7, 22.3, 22.4, 22.5 |
| Bitbucket workspace scopes cannot coexist with Jira/Confluence site scopes | Single Jira app (Option A); PRs via pre-flight, dev-info/TWG PR objects, panel "Score PR"; companion app (Option B) as future extension | 4.1, 4.2, 23.2 |
| Node 20 EOL | `runtime.name: nodejs24.x` | 22.6 |
| Forge LLMs have no free tier; `llm` module add is a major upgrade | `CoverageProvider` with DETERMINISTIC fallback; `LlmSpendGuard` caps; `llm` module added early | 6.1, 6.5 |
| Cross-product calls need install in both products | `app.compatibility` Jira required, Confluence optional; setup docs install in both | 13.3, 21.4 |
| TWG operation naming; HTTP 200 with errors; rate-limit looks empty; 25-row pages | `TwgClient` wrapper rules (operation names, `data && !errors`, retry then `POSSIBLY_OMITTED`, paginate to `hasNextPage=false`) | 1.2, 3.2, 22.1 |
| Enriched TWG calls cost customer Rovo credits | Contracts cached per `contractHash`; free single-product REST used where a cross-product traversal is not needed | 1.1, 7.1 |
| Automation-run agents skip non-GET actions; non-GET unreliable in chat | Issue panel is the primary approval path; `request_approval` kept as secondary | 12.1, 16.5 |
| Rovo from Atlassian Home may hit a different installation | Stateless actions; storage keyed by work item / verdict id | 16.3–16.6 |
| `rovo:mcp` enable-tools fails if Confluence already connected (fix rolling out) | Setup docs: enable tools on a Jira-only install first, then connect Confluence | 17.1, 21.4 |
| `licensing` entry disables sharing link | No `licensing` in manifest for Codegeist; revisit for Marketplace stretch | 21.4, 23.3 |
| `jira:workflowValidator` is Preview, company-managed by default, function validators configured only in the new workflow editor | `projectTypes: ['company-managed']`; docs and walkthrough use the new editor; verified on the demo site | 24.1, 24.16 |
| Validator invocation time limit is undocumented | Gate does at most four storage reads and no network or LLM calls; fails closed with `GATE_UNAVAILABLE` on any error | 24.8, 24.9 |
| A validator runs without a user-scoped read context for stored records | Output limited to verdict action, reason codes, and a pointer to the panel; dashboard count applies the readable-work-item filter | 24.5, 24.14 |
| Preflight plans can differ from the code actually written | Gate prefers the pull request verdict; Path_To_Allow is labelled advisory and plan-level | 24.2, 25.18 |

## Requirement Impact and Proposed Requirement Changes

The design adapts to platform constraints in ways that do not fully match some requirement wording. Requirements 1–23 are unchanged by this table; Requirements 24–26 were added after the first plan and are already worded to match this design. These are proposed edits for review:

| Requirement | Impact under this design | Proposed change |
|---|---|---|
| 4.1 (automatic PR ingestion on open/update) | No Bitbucket PR event trigger in the single Jira app. PRs are scored via dev-info/TWG PR objects and the panel "Score PR" flow; changed paths from dev-info are unverified | Reword to "WHEN a pull request linked to a Work_Item is selected for scoring or reported through Jira development information…"; move event-driven ingestion to Req 23 (Stretch, companion app) |
| 6.1, glossary `LLM_Provider` ("Rovo or Forge LLM") | Rovo is not a coverage provider; coverage uses `CoverageProvider` (FORGE_LLM / DETERMINISTIC / STUB) | Redefine LLM_Provider as Forge LLM; add a criterion for the DETERMINISTIC fallback and its reason code `COVERAGE_DETERMINISTIC_FALLBACK` |
| 6.3, 6.4, 6.5 (EXCLUDED on invalid/timeout/disabled) | With `deterministicFallbackEnabled`, the component returns a DETERMINISTIC score (floored at the EXCLUDED composite) instead of EXCLUDED; the LLM reason code is still recorded | Add "unless deterministic fallback is enabled" plus new criteria for `LLM_BUDGET_EXHAUSTED` and `LLM_DAILY_CAP` |
| 9.6 (Decision_Budget 20 s) | Action/MCP path uses ≈ 12 s; 20 s kept for the panel and as the upper bound | Add per-surface budgets to Drift_Configuration defaults |
| 3.2, 3.3 (omission reasons) | TWG rate-limit/transient failures also map to `POSSIBLY_OMITTED` with new reason `TRANSIENT_ERROR` | Add a criterion for transient omission |
| 9.1, 19 | Admin page and dashboard also show LLM spend/usage | Add spend-visibility criteria |
| 22.2 | dev-info / TWG PR-object scopes still to verify | Update the scope list after verification |
| 23.2 (merge check, Stretch) | Requires Option B companion app | Note the dependency on the companion app |
| 9.1–9.6 (configuration) | `Drift_Configuration` gains `gateUnscoredPolicy` and `gateStaleVerdictCheck` (Req 24.6, 24.7, 24.15) | Already stated in Requirement 24; no edit to Requirement 9 |
| 18.1 (what is persisted as a Decision_Record) | Gate evaluations and Path_To_Allow results are stored apart from Decision_Records so replay, the metrics partition, and write-back are unchanged | None; Requirement 18.1 does not list them |
| 19 (dashboard) | Dashboard also shows gate failures (Req 24.14) and, optionally, governance insights (Req 26) | Stated in Requirements 24 and 26; no edit to Requirement 19 |
| 22.2 (scopes) | The gate adds no scope | None |
| 23.4 (drift trend, Stretch) | Delivered by the optional `driftTrend` function in the governance-insights task | Cite 23.4 in that task |

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

The core scoring, decision, and serialization logic of this app are pure functions over structured inputs with large, varied input spaces (contracts, change sets, score vectors, configurations) — exactly where property-based testing (fast-check) earns its keep. The LLM call, TWG/Jira/Confluence I/O, and UI rendering are **not** property targets; they are covered by example and integration tests with mocked boundaries (see Testing Strategy).

### Property 1: Contract serialization round-trip

*For any* assembled Intent_Contract, serializing then deserializing it yields an equivalent contract with an identical `contentHash`.
**Validates: Requirements 2.6**

### Property 2: Contract version idempotence on unchanged content

*For any* work item whose assembled content is unchanged, re-assembly returns the existing latest version and creates no new version.
**Validates: Requirements 2.3**

### Property 3: Change_Set normalization idempotence

*For any* Change_Set, normalizing an already-normalized Change_Set produces an identical Change_Set.
**Validates: Requirements 4.6**

### Property 4: Scope mismatch is order-independent and zero when fully in scope

*For any* Change_Set and Intent_Contract with ≥1 Declared_Area, the Scope_Mismatch score is invariant under permutation of the changed paths, and equals 0 when every changed path matches some Declared_Area.
**Validates: Requirements 5.4, 5.5**

### Property 5: Scope mismatch exclusion

*For any* Intent_Contract with no Declared_Areas, the Scope_Mismatch_Component returns EXCLUDED.
**Validates: Requirements 5.2**

### Property 6: Blast radius monotonicity

*For any* pair of Change_Sets where one's impacted-team set is a superset of the other's (with dependents held equal or also superset), the Blast_Radius score of the superset is ≥ that of the subset.
**Validates: Requirements 7.5**

### Property 7: Authorship risk adjuster never lowers the score

*For any* base Drift_Score and Change_Set, the adjusted Drift_Score is ≥ the pre-adjustment score and ≤ 1.0.
**Validates: Requirements 8.3, 8.4**

### Property 8: Drift score is a bounded, deterministic renormalized mean

*For any* Component_Scores and Drift_Configuration, the Drift_Score is within [0, 1], equals the weight-renormalized sum of non-excluded components, and recomputing from identical inputs yields an identical value.
**Validates: Requirements 8.1, 8.5, 8.6**

### Property 9: All-excluded yields UNAVAILABLE

*For any* component set in which every component is EXCLUDED (including via ablation), the Drift_Score is UNAVAILABLE.
**Validates: Requirements 8.2, 8.8**

### Property 10: Decision chain fails safe

*For any* decision input on a failure or degradation path (budget exceeded, engine error, score unavailable, insufficient intent, no linked intent), the resulting Verdict action is ASK or BLOCK, never ALLOW.
**Validates: Requirements 11.1, 11.2, 11.3, 11.4, 11.5**

### Property 11: Hard rules force BLOCK

*For any* decision input where a protected area is touched or a DENY policy matches, the final Verdict is BLOCK regardless of the Drift_Score.
**Validates: Requirements 10.2, 10.3, 10.10**

### Property 12: Post-threshold monotonicity

*For any* decision input, each rule after the threshold map other than the calibration clamp produces a Verdict at least as restrictive as its input under ALLOW < ASK < BLOCK.
**Validates: Requirements 10.9**

### Property 13: Calibration clamp only softens threshold BLOCKs

*For any* project in Calibration_Mode, a threshold-derived BLOCK becomes ASK, while BLOCKs from the protected-area override or DENY policy remain BLOCK.
**Validates: Requirements 10.6**

### Property 14: Agent containment floor

*For any* Change_Set with Authorship_Type AGENT or MIXED and an UNRESOLVED operator whose threshold verdict is ALLOW, the Verdict is raised to ASK.
**Validates: Requirements 10.7**

### Property 15: Threshold map correctness

*For any* available Drift_Score and valid thresholds, the threshold map yields ALLOW below the ASK threshold, ASK in [ASK, BLOCK), and BLOCK at or above the BLOCK threshold.
**Validates: Requirements 10.5**

### Property 16: Configuration validation invariants

*For any* submitted Drift_Configuration, it is accepted only if all weights are non-negative, at least one weight is positive, and 0 ≤ ASK threshold < BLOCK threshold ≤ 1; otherwise the last valid version is retained.
**Validates: Requirements 9.2, 9.3**

### Property 17: Agent cannot mutate contracts

*For any* create/amend/delete contract request originating from the Rovo agent, an action, or the MCP server, the request is rejected with AGENT_CONTRACT_MUTATION_REJECTED and no new version is stored.
**Validates: Requirements 2.5**

### Property 18: Self-approval and agent-approval rejected

*For any* approval attempt by the change author, Agent_Operator, or requester, or submitted via agent/action/MCP rather than a human interaction, the approval is rejected (SELF_APPROVAL_REJECTED / AGENT_APPROVAL_REJECTED).
**Validates: Requirements 12.3, 12.4**

### Property 19: Eligible approvers exclude author and operator

*For any* Approval_Request, the computed eligible approver set excludes the Change_Set author and the Agent_Operator.
**Validates: Requirements 12.2**

### Property 20: Write-back idempotence

*For any* Decision_Record written back any number of times, exactly one Jira comment and one Decision_Log entry exist for that record.
**Validates: Requirements 13.6**

### Property 21: Decision record replay

*For any* stored Verdict Decision_Record, recomputing the Drift_Score from its recorded Component_Scores and Drift_Configuration version reproduces the recorded Drift_Score and deterministic Verdict.
**Validates: Requirements 18.5**

### Property 22: Metrics counts partition the total

*For any* set of readable Verdicts in a scope, the ALLOW, ASK, and BLOCK counts sum to the total Verdict count.
**Validates: Requirements 19.6**

### Property 23: Evaluation harness determinism

*For any* run with the same dataset version, seed, fixtures, and Drift_Configuration, the Evaluation_Harness produces identical results.
**Validates: Requirements 20.5**

### Property 24: Seed script idempotence

*For any* number of runs against the same site, the Seed_Script leaves exactly one copy of each demo object.
**Validates: Requirements 21.3**

Properties 25–34 cover the coverage-provider, spend-guard, and TWG-wrapper logic added in this revision. All are tested over pure functions or in-memory models with the Forge LLM, KVS/SQL, and TWG mocked.

### Property 25: Deterministic coverage provider is pure

*For any* CoverageInput, the DETERMINISTIC provider returns identical per-criterion assessments and an identical score in [0, 1] on repeated calls and on inputs that differ only in the order of changed paths and commit messages; any criterion whose ID (e.g. `AC-3`) appears in commit or PR text is assessed ADDRESSED.
**Validates: Requirements 6.2, 8.5, 20.5**

### Property 26: Model escalation rule is deterministic

*For any* criteria list and Drift_Configuration, `selectModel` returns the same model on every call, and returns the escalation model if and only if the criteria count exceeds `escalationCriteriaCount` or the estimated criterion tokens exceed `escalationCriteriaTokens`.
**Validates: Requirements 6.1, 8.5**

### Property 27: Coverage fallback chain is total

*For any* CoverageInput, configuration, and primary-provider outcome (success, timeout, thrown error, malformed or out-of-schema output, disabled, LLM_BUDGET_EXHAUSTED, LLM_DAILY_CAP), the fallback chain returns either a score in [0, 1] or EXCLUDED with a reason code, never throws to the scorer, and returns a DETERMINISTIC score tagged COVERAGE_DETERMINISTIC_FALLBACK exactly when the primary is FORGE_LLM, it failed, and `deterministicFallbackEnabled` is true.
**Validates: Requirements 6.3, 6.4, 6.5, 11.2**

### Property 28: Spend guard never over-grants

*For any* interleaving of concurrent reserve and reconcile operations against the atomic counter store, no reservation is granted when `spent + reserved + worstCase > llmMonthlyBudgetUsd` for the month bucket or when `calls + 1 > llmDailyCallCapPerInstall` for the day bucket, where buckets are derived only from the passed-in event timestamp. For the sharded-KVS variant, total committed plus reserved spend never exceeds the budget by more than `N × maxReservationUsd`.
**Validates: Requirements 6.5, 22.6**

### Property 29: Budget exhaustion never loosens the verdict

*For any* component scores, decision input, and configuration, the Verdict produced when the coverage provider is denied by the spend guard or fails (whether DETERMINISTIC fallback is used under the fallback floor or the component is EXCLUDED) is at least as restrictive, under ALLOW < ASK < BLOCK, as the Verdict produced with the coverage component EXCLUDED.
**Validates: Requirements 6.3, 6.4, 8.1, 11.5**

### Property 30: Agent-supplied assessments never lower the Drift_Score

*For any* app-computed Drift_Score and any agent- or MCP-client-supplied coverage assessment, the combined Drift_Score is greater than or equal to the app-computed Drift_Score; and for any `score_change_drift` input, fields other than `workItemKey`, `changedPaths`, and `changeSummary` have no effect on the computed coverage.
**Validates: Requirements 8.4, 17.2**

### Property 31: Provider and budget configuration validation

*For any* submitted Drift_Configuration, it is rejected (and the last valid version retained) if `coverageProvider` is STUB in the production environment, if `detPartialThreshold ≥ detAddressedThreshold` or either is outside [0, 1], if a spend cap is negative, if token limits are non-positive, or if `actionBudgetMs` / `panelBudgetMs` violate their bounds; otherwise these fields are accepted.
**Validates: Requirements 9.2, 9.3**

### Property 32: Coverage dedup makes repeat checks free

*For any* sequence of coverage requests, a request whose `(contractHash, changeSetHash, provider, model)` key was previously computed returns the cached score without invoking the provider or reserving spend.
**Validates: Requirements 6.6**

### Property 33: LLM payload minimization and redaction

*For any* CoverageInput containing values that match configured secret patterns, the payload sent to the Forge LLM contains no matching value and contains only criteria text, changed paths, and the diff summary (no commit messages, declared areas, or raw diff).
**Validates: Requirements 6.7, 22.5**

### Property 34: TWG response classification never reports failure as empty

*For any* TWG response sequence (data present or absent, non-empty `errors`, rate-limit or transient status, paginated pages with arbitrary `hasNextPage`), the TwgClient classifies the result as RETRIEVED or EMPTY only when every page had `data` and no `errors` and pagination reached `hasNextPage = false`; otherwise it yields POSSIBLY_OMITTED with a reason.
**Validates: Requirements 3.2, 3.3, 22.1**

Properties 35–39 cover the Path_To_Allow analyzer, the Transition_Gate decision, and the optional governance insights. All are tested over pure functions with no Forge, LLM, or storage dependency.

### Property 35: Path_To_Allow is sound, improving, minimal, and bounded

*For any* decision input whose Verdict is ASK or BLOCK and whose reason codes exclude DECISION_TIMEOUT, ENGINE_ERROR, INSUFFICIENT_INTENT, NO_LINKED_INTENT, and SCORE_UNAVAILABLE, every alternative returned by `analyzePathToAllow` (a) removes at most 3 paths, all drawn from the candidate set, and leaves at least one changed path; (b) reproduces its reported Drift_Score and action when the decision chain is applied independently to the Change_Set minus the removed paths with the criteria and blast components held at their recorded values; (c) has an action strictly less restrictive than the original; and (d) has no proper subset of removed paths whose action is at most as restrictive as the reported action. At most 3 alternatives are returned, ordered by fewest removals, then lowest Drift_Score, then lexicographic removed paths. The status is NO_PATH_TO_ALLOW exactly when an exhaustive reference search over the same bounded candidates finds no improving removal set, and NOT_APPLICABLE when the original action is ALLOW. The analyzer does not mutate its inputs.
**Validates: Requirements 25.1, 25.2, 25.4, 25.5, 25.6, 25.7, 25.8, 25.9, 25.11, 25.12, 25.13**

### Property 36: Path_To_Allow is deterministic and independent of path order

*For any* analyzer input, repeated calls return deep-equal results, and permuting the order of the changed paths (and of the commit messages) returns a deep-equal result.
**Validates: Requirements 25.14**

### Property 37: Gate decision matches the reference decision table

*For any* GateState (a Gate_Verdict that is absent or has action ALLOW, ASK, or BLOCK; any multiset of approval statuses drawn from PENDING, APPROVED, REJECTED, and EXPIRED; a latest contract version that is absent, lower than, equal to, or higher than the Gate_Verdict's contract version; any `gateUnscoredPolicy`; the stale check on or off), `evaluateGate` returns the outcome and reason code of the five-row decision order, and returns PASS for a state that has a Gate_Verdict only when that verdict is ALLOW or an APPROVED approval exists.
**Validates: Requirements 24.2, 24.3, 24.4, 24.5, 24.6, 24.7, 24.11**

### Property 38: Gate_Verdict selection prefers the latest pull request verdict regardless of order

*For any* set of Decision_Records, `selectGateVerdict` returns the latest `VERDICT` record whose `preflight` is false when one exists, otherwise the latest pre-flight `VERDICT` record, otherwise null, with ties on `createdAt` broken by record id, and returns the same record for every ordering of the input.
**Validates: Requirements 24.2**

### Property 39: Governance insights are order-independent and consistent

*For any* set of Decision_Records, the Governance_Insights computed over any permutation of the records are deep-equal; the rapid-approval count never exceeds the approval count; the approver-concentration flag is set exactly when the project has at least 5 approvals and the top approver's share is at least 0.6; and the repeat drifters are ordered by Verdict count descending then account ID, each with at least 3 qualifying Verdicts.
**Validates: Requirements 26.1, 26.2, 26.3, 26.5**

## Error Handling

- **Decision budget / engine errors.** The sync path wraps scoring and decision in a deadline guard. On timeout the engine emits ASK/`DECISION_TIMEOUT`; on unhandled error ASK/`ENGINE_ERROR`, recording only an error *category* — no stack traces or payload content (Req 11.1, 11.2, 22.4).
- **Component degradation.** Each component converts its own failures into `EXCLUDED` + reason (`LLM_TIMEOUT`, `LLM_INVALID_RESPONSE`, `LLM_DISABLED`, `LLM_BUDGET_EXHAUSTED`, `LLM_DAILY_CAP`, `BLAST_RADIUS_UNAVAILABLE`) rather than throwing; the scorer renormalizes over survivors and marks the score `UNAVAILABLE` only if none survive (Req 6.3–6.5, 7.4, 8.2).
- **Coverage fallback chain.** FORGE_LLM failure (timeout, invalid JSON/schema, thrown error, disabled, spend denial) → DETERMINISTIC if `deterministicFallbackEnabled` (tagged `COVERAGE_DETERMINISTIC_FALLBACK`, original reason also recorded, fallback floor applied) → otherwise EXCLUDED with renormalization. The chain never throws to the scorer, and a degraded path never yields a less restrictive verdict than EXCLUDED (Properties 27, 29).
- **Spend guard failures.** If the counter store is unreachable or the atomic update errors, `reserve` **denies** (`LLM_BUDGET_EXHAUSTED`) rather than granting, so storage outages cannot cause unbounded spend. `reconcile` failures are retried asynchronously; until then the worst-case reservation stays counted (conservative). Rate lookup failure falls back to `llmStaticRates`.
- **LLM call after timeout.** A timed-out call is charged at its worst-case reservation, because it may still be billed.
- **STUB in production.** Rejected at config validation; the production build does not register the STUB provider, so a tampered stored config resolves to DETERMINISTIC with an `ENGINE_ERROR` category logged.
- **TWG failures.** HTTP 200 with `errors`, rate limiting, and transient errors are retried with backoff inside the deadline, then mapped to `POSSIBLY_OMITTED` (`TRANSIENT_ERROR`), never `EMPTY`; the verdict carries `PARTIAL_CONTEXT` (Req 3.5).
- **PR metadata gaps (Option A).** If dev-info / TWG PR objects expose no changed paths and the user supplies none, Scope_Mismatch is EXCLUDED and the verdict proceeds on the remaining components; the panel shows why.
- **Stateless action misses.** An action that cannot find a verdict/contract on the resolved installation returns a typed "not found on this installation" error; it never reconstructs a verdict from conversation text.
- **Insufficient / absent intent.** `INSUFFICIENT_INTENT` contracts and work-item-less change sets resolve to ASK before the hard-rule chain (Req 11.4, 4.5).
- **Partial context.** Never an error; categories are marked `POSSIBLY_OMITTED`, surfaced in UI/agent/MCP, and `PARTIAL_CONTEXT` is stamped on every affected verdict (Req 3.2–3.5).
- **Write-back failures.** Isolated from the verdict path; the Decision_Record is persisted first, then write-back retries with exponential backoff up to 5 attempts, staying `WRITE_BACK_PENDING` until success (Req 13.5).
- **Config validation failures.** Rejected atomically; validation errors returned; last valid version retained (Req 9.3).
- **Approval edge cases.** No eligible approver routes to project admins (Req 12.9); expiry keeps the original verdict (Req 12.8).
- **Transition gate failures.** Any error or unreadable state inside the gate becomes `FAIL` with `GATE_UNAVAILABLE`, so an outage never lets a transition through (Req 24.8). A failed gate-log append is swallowed and the computed decision is returned unchanged (Req 24.13). The gate never calls the LLM or TWG, so those outages cannot affect it (Req 24.9). The administrator escape hatch is removing the validator from the transition.
- **Counterfactual failures.** The analyzer runs in its own try/catch after `decide`. A thrown error, an exhausted deadline margin, or an unwritable `PathToAllowStore` yields a Verdict without a Path_To_Allow and never changes the Verdict (Req 25.20). Reason codes that no path removal can fix return `NO_PATH_TO_ALLOW` without searching (Req 25.10). A candidate list over 12 paths sets `truncatedCandidates` so the UI can say the search was bounded.

## Testing Strategy

**Dual approach.** Property-based tests (fast-check) verify the universal properties above over the pure core; example-based unit tests cover specific scenarios, edge cases, and error branches; integration tests cover the Forge/TWG/Jira/Confluence/LLM boundaries with mocks.

**Property-based tests (fast-check).**
- One fast-check property test per correctness property (Properties 1–39), each run with a minimum of 100 iterations.
- Properties 35 and 36 generate contracts with Declared_Areas, change sets with in-scope, out-of-scope, protected, DENY-matched, and risk-marker paths, and policies and protected areas that match some of them. Property 35 compares the analyzer with an independent brute-force reference that enumerates every removal set within the same bounds and calls `decide` directly (reference-model equivalence).
- Property 37 generates `GateState` values over the full cross product of verdict action, approval statuses, contract-version relation, policy, and stale-check flag, and compares `evaluateGate` with a table-driven reference. Property 38 shuffles generated record sets.
- Property 39 (optional) shuffles generated approval and verdict records and checks the insight invariants.
- Each test is tagged with a comment referencing the design property, format: **Feature: intent-drift-guard, Property {number}: {property_text}**.
- Custom arbitraries generate Intent_Contracts, Change_Sets, Component_Score vectors, Drift_Configurations (respecting the validation invariants where valid configs are required), and policy/protected-area sets.
- The LLM is replaced by the `STUB` provider (fixtures) in property tests so Criteria_Coverage behavior is reproducible (mirrors Req 20.4). Failure modes for Property 27/29 come from a fault-injecting STUB (timeout, throw, malformed JSON, missing criterion, spend denial).
- Property 28 uses a model-based test: an in-memory atomic counter store that mirrors the SQL conditional-update semantics, plus a sharded-KVS model with CAS, driven by `fc.commands` / `fc.scheduler` interleavings of reserve/reconcile/expire.

**Provider usage by environment.**

| Context | Coverage provider | Spend guard |
|---|---|---|
| Unit, property, integration tests, CI | `STUB` only (no Forge LLM calls, $0) | In-memory model |
| Evaluation harness (Req 20) | `STUB` fixtures (recorded from FORGE_LLM) and `DETERMINISTIC` as an extra baseline | n/a |
| Demo and judging sites | `FORGE_LLM` (Haiku default, Sonnet escalation) | Live, `llmMonthlyBudgetUsd = 15`, daily cap 200 |
| "Budget exhausted" demo path | Set `llmDailyCallCapPerInstall = 0` (or a tiny monthly cap) → FORGE_LLM denied → `DETERMINISTIC` with `LLM_DAILY_CAP` / `COVERAGE_DETERMINISTIC_FALLBACK` shown in the panel | Live |

**Example-based unit tests.**
- Threshold boundary cases (exactly at ASK and BLOCK thresholds), empty Declared_Areas, single-criterion contracts, cap at 1.0 for authorship uplift, calibration clamp vs. protected-area BLOCK.
- Reason-code plumbing for each failure branch in Error Handling.
- Explanation template rendering with and without the LLM narrative (Req 14.1–14.4).

**Integration / boundary tests (mocked, 1–3 examples each — not PBT).**
- `TwgReader` omitted-vs-empty distinction feeding Context_Completeness (Req 3.2, 3.3).
- Write-back to Jira issue property/comment and Confluence Decision_Log creation + idempotency key (Req 13.1–13.4).
- Panel "Score PR" from dev-info / TWG PR objects (with and without changed paths); MCP preflight (via MCP Inspector and Kiro) → PREFLIGHT record with AGENT authorship and caller as operator, and later PR linkage (Req 4.1, 17.2–17.5).
- `@forge/llm` adapter: `list()` pricing parse and static-rate fallback, structured-output schema validation, token-usage reconciliation (mocked SDK).
- Forge SQL spend counter: conditional update returns zero rows when over budget; transaction rollback on daily-cap denial (run on the demo site's development environment).
- `TwgClient`: operation-name constants, 200-with-errors, rate-limit, short page with `hasNextPage: true` fixtures (Req 3.2, 22.1).
- Rovo action schema validation errors (Req 16.7).
- Transition gate: error message content for each `FAIL` reason (Req 24.5); `GATE_UNAVAILABLE` on a throwing reader (Req 24.8); spies prove no LLM, TWG, or scorer call and that the reader type exposes no write method (Req 24.9, 24.10); a gate entry is appended and no Jira comment is added (Req 24.12); an append failure leaves the decision unchanged (Req 24.13); gate-failure count on the dashboard excludes unreadable work items (Req 24.14); `gateUnscoredPolicy` and `gateStaleVerdictCheck` validation (Req 24.15).
- Path_To_Allow surfaces: `score_change_drift` returns `pathToAllow` for ASK and BLOCK and omits it for ALLOW (Req 25.15); the panel shows alternatives or "no path to ALLOW" (Req 25.16); `explain_verdict` returns the stored value or "not available" (Req 25.17); the analyzer throwing or the store failing leaves the Verdict unchanged (Req 25.20); stored entries hold only paths, scores, and actions (Req 25.19).
- End to end (in-memory Forge fakes): MCP pre-flight BLOCK → `pathToAllow` → revised pre-flight ALLOW; gate FAIL on a BLOCK pull request verdict → request approval in the panel → approval by an eligible human → gate PASS; gate FAIL after a contract refresh makes the verdict stale.
- UI panel permission-scoped data loading (Req 15.6) via resolver tests.

**Evaluation harness (Req 20).**
- Loads a versioned seeded dataset of ≥100 labelled cases; reports precision/recall/F1/FPR for the app and two baselines (scope-only, keyword-overlap); ablation mode disables each component and the authorship adjuster in turn; uses recorded LLM fixtures when the provider is unavailable; runs locally via a single npm script with no deployed Forge environment; deterministic across runs (covered by Property 23).

**Smoke / platform checks (single execution, not PBT).**
- Demo site: add the Transition_Gate to a transition of a company-managed project, record the observed invocation behavior (repeat evaluation, latency, uninstall), and rehearse the BLOCK → approve → transition scenario (Req 24.16).
- `forge lint` on the manifest; snapshot test asserting `nodejs24.x`, presence of `llm` and `app.compatibility`, exactly one `jira:workflowValidator` module that names a declared function and adds no scope, absence of any `avi:bitbucket:*` trigger, Bitbucket workspace scope, `external.fetch` LLM egress, and `licensing`.
- Deploy + `forge install --upgrade` on the demo site; enable MCP tools on a Jira-only install before connecting Confluence (enable-tools ordering bug).
- Cost check: after a demo run, compare `LlmSpendGuard.usage` with the developer console's Forge LLM usage.

**Coverage mandate.** Per Req 22.7, every component (including `CoverageProvider` implementations, `LlmSpendGuard`, and `TwgClient`) has Jest unit tests and every stated property has a fast-check property test.
