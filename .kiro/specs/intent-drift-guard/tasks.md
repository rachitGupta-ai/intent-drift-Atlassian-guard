# Implementation Plan: Intent Drift Guard

## Overview

Build the Intent Drift Guard Forge app (Node.js 24, TypeScript) as a single Jira-context app (design Option A). Work proceeds bottom-up: scaffold and manifest, then the pure deterministic core (types, config validation, scoring components, deterministic coverage, decision chain, hashing, approval rules, spend-guard math), then platform adapters (TwgClient, Jira/Confluence, Forge LLM, storage/SQL counters), then services, then UI and Rovo/MCP surfaces, then wiring, evaluation harness, seed script, and demo-site verification.

Tests use vitest + fast-check. Tasks 37–41 were added after the first plan for the Transition_Gate (Requirement 24), Path_To_Allow counterfactuals (Requirement 25), and optional governance insights (Requirement 26). They are numbered after the original tasks so existing task identifiers stay valid, but the dependency graph runs them before the demo-site verification (35) and the final checkpoint (36). Each design correctness property (1–39) has its own property-test sub-task tagged `// Feature: intent-drift-guard, Property N: <title>` with `{ numRuns: 100 }`, placed next to the code it validates. Requirement 22.7 names Jest; this plan uses vitest (Jest-compatible API) as directed. Where the design deviates from requirement wording (see the design's "Requirement Impact" table), tasks follow the design and cite the closest existing requirement IDs.

## Tasks

- [x] 1. Scaffold the Forge project and manifest
  - [x] 1.1 Create the TypeScript project scaffold
    - Create `package.json` (Node 24 engines, pinned versions of `@forge/api`, `@forge/resolver`, `@forge/kvs`, `@forge/sql`, `@forge/llm`, `@forge/events`, `@forge/react`, `@forge/bridge`, `typescript`, `vitest`, `fast-check`, `eslint`), `tsconfig.json` (strict), `vitest.config.ts`, `.eslintrc`
    - Create the source layout: `src/core/` (pure, no Forge imports), `src/adapters/`, `src/services/`, `src/surfaces/`, `src/index.ts`, `static/{panel,dashboard,admin}/`, `resources/`, `test/arbitraries/`, `eval/`, `seed/`, `scripts/`, `docs/`
    - Add an ESLint `no-restricted-imports` rule that forbids `@forge/*` imports and `Date.now`/`Math.random` inside `src/core/` (Req 8.7)
    - Add npm scripts: `build`, `test` (`vitest --run`), `lint`, `eval`, `seed`
    - _Requirements: 8.7, 20.6, 22.7_

  - [x] 1.2 Write `manifest.yml` per the design
    - `runtime.name: nodejs24.x`; `app.compatibility` (jira required, confluence optional); `app.rovo.description`; no `licensing`
    - Scopes: `read:jira-work`, `write:jira-work`, `read:confluence-content.summary`, `write:confluence-content`, `read:graph:issue:jira`, `read:graph:project:jira`, `read:graph:page:confluence`, `read:graph:user:atlassian`, `storage:app`; leave a marked TODO for the dev-info / TWG pull-request scope to verify on the demo site
    - Modules: `llm` (`idg-llm`, claude), `sql` (`idg-sql`), `jira:issuePanel`, `jira:globalPage`, `jira:adminPage`, `rovo:agent` (`idg-agent`), four `action` modules (`get-intent-contract`, `score-change-drift`, `request-approval` with `actionVerb: CREATE`, `explain-verdict`), exactly one `rovo:mcp` (`idg-mcp`) referencing the same four action keys, `consumer` (`idg-writeback-consumer` on queue `writeback`), function and resource entries
    - No `avi:bitbucket:*` trigger, no Bitbucket workspace scopes, no `external.fetch` LLM egress, no `graph:connector`
    - Create stub handlers in `src/index.ts` for every declared function so `forge lint` passes
    - _Requirements: 13.7, 16.1, 16.2, 17.1, 22.1, 22.2, 22.6_

  - [x] 1.3 Write the manifest snapshot test
    - Parse `manifest.yml` in vitest and assert: `nodejs24.x`; `llm` and `app.compatibility` present; exactly one `rovo:mcp`; its tools equal the agent's action keys; `request-approval` is the only non-GET action; no action key contains approve/amend/delete; absence of `avi:bitbucket:*`, Bitbucket scopes, `external.fetch`, `graph:connector`, and `licensing`
    - _Requirements: 13.7, 16.8, 17.1, 22.2_

- [x] 2. Implement shared types, configuration, and utilities (pure core)
  - [x] 2.1 Define shared types and data models in `src/core/types.ts`
    - `ReasonCode` (including `LLM_BUDGET_EXHAUSTED`, `LLM_DAILY_CAP`, `COVERAGE_DETERMINISTIC_FALLBACK`), `CoverageProviderKind`, `VerdictAction` with an `ALLOW < ASK < BLOCK` rank helper and `maxAction`, `AuthorshipType`, `Assessment`, `CompletenessState`, `OmissionReason` (including `TRANSIENT_ERROR`), `EXCLUDED`, `ComponentValue`, `ComponentResult`
    - Data models: `IntentContract`, `IntentSource`, `AcceptanceCriterion`, `DeclaredArea`, `ContextCompleteness` (seven categories), `ChangeSet`, `PullRequestRef`, `AgentRiskMarker`, `Verdict` (with `coverageProvider`, `coverageModel`, `coverageFallbackFloorApplied`, `surface`), `DriftConfiguration`, `PolicyRule`, `ProtectedArea`, `ApprovalRequest`, `DecisionRecord`, `SpendBucket`, `SpendSummary`, `Actor` (account id + origin `HUMAN_UI | ROVO_AGENT | ACTION | MCP`)
    - Add fast-check arbitraries for these models in `test/arbitraries/`
    - _Requirements: 1.3, 3.1, 4.3, 8.3, 18.2_

  - [x] 2.2 Implement default configuration and validation in `src/core/config.ts`
    - `defaultConfiguration()` with ASK 0.4, BLOCK 0.75, Calibration_Minimum 20, `decisionBudgetMs` 20000, `panelBudgetMs` 20000, `actionBudgetMs` 12000, `coverageShare` 0.6, `coverageProvider` FORGE_LLM, `claude-haiku-5-5` / `claude-sonnet-5`, escalation 8 / 1500, fallback on, det thresholds 0.5 / 0.2, budget $15, daily cap 200, token limits 4000 / 600, TTLs
    - `validateConfiguration(cfg, environment)` returning a list of field errors: weights non-negative with at least one positive, `0 ≤ ask < block ≤ 1`, provider enum with STUB rejected in production, `0 ≤ detPartial < detAddressed ≤ 1`, non-negative caps, positive token limits, `0 < actionBudgetMs ≤ decisionBudgetMs`, `0 < panelBudgetMs ≤ min(decisionBudgetMs, 24000)`, `0 < coverageShare < 1`, non-empty model ids
    - `applyConfigUpdate(lastValid, submitted, editor)` that returns the new version (version + 1, `editedBy`) or the errors plus the unchanged last valid version
    - `validatePolicyRule(rule)` for pattern syntax and action enum
    - _Requirements: 9.2, 9.3, 9.4, 9.6_

  - [x] 2.3 Write property test for configuration validation
    - **Property 16: Configuration validation invariants**
    - **Validates: Requirements 9.2, 9.3**

  - [x] 2.4 Write property test for provider and budget configuration validation
    - **Property 31: Provider and budget configuration validation**
    - **Validates: Requirements 9.2, 9.3**

  - [x] 2.5 Implement deadline and surface-budget utilities in `src/core/deadline.ts`
    - `Deadline` built from an injected start instant and budget (no wall-clock reads in core; the adapter supplies a clock)
    - `surfaceBudgetMs(surface, cfg)`: PANEL → `panelBudgetMs`, ACTION/MCP → `min(actionBudgetMs, decisionBudgetMs)`
    - `componentAllotment(deadline, cfg)` for Criteria_Coverage (`coverageShare × budget` minus a fixed margin for the deterministic fallback and decision chain)
    - _Requirements: 6.4, 11.1, 22.6_

  - [x] 2.6 Implement secret redaction and log sanitization in `src/core/redact.ts`
    - `redactSecrets(text, patterns)` covering API keys, private keys, passwords, and connection strings, plus configurable patterns
    - `sanitizeForLog(obj)` that drops tokens, secrets-like values, diff content, and email addresses, and keeps account ids
    - _Requirements: 6.7, 22.4, 22.5_

  - [x] 2.7 Write unit tests for deadline and redaction utilities
    - Per-surface budget selection, allotment margins, each secret pattern, email removal in logs
    - _Requirements: 6.7, 11.1, 22.4, 22.5_

- [x] 3. Implement contract hashing, versioning, and Change_Set normalization (pure core)
  - [x] 3.1 Implement canonicalization and hashing in `src/core/contractHash.ts`
    - `canonicalize(contract)` omitting version, contentHash, assembledAt, and retrieval timestamps; sorting sources by ref, criteria by id, declared areas by (kind, value); sorted-key JSON
    - `contentHash = sha256(canonical)`; `serializeContract` / `deserializeContract`
    - _Requirements: 2.1, 2.6_

  - [x] 3.2 Write property test for contract serialization round-trip
    - **Property 1: Contract serialization round-trip**
    - **Validates: Requirements 2.6**

  - [x] 3.3 Implement the pure version-decision function in `src/core/contractVersion.ts`
    - `nextVersion(latest, assembled, amendedBy?)` returns the latest version unchanged when hashes match, otherwise `latest.version + 1` (or 1) with `amendedBy` recorded for human amends
    - _Requirements: 2.1, 2.3, 2.4_

  - [x] 3.4 Write property test for version idempotence
    - **Property 2: Contract version idempotence on unchanged content**
    - **Validates: Requirements 2.3**

  - [x] 3.5 Implement Change_Set normalization, hashing, authorship, and risk markers in `src/core/changeSet.ts`
    - `normalize(cs)`: path normalization (strip `./`, collapse separators), dedupe and sort paths, trim messages; `changeSetHash` over the normalized form
    - `classifyAuthorship(draft, registeredAgents)` from commit trailers (e.g. `Co-authored-by` agent markers), registered agent accounts, and PREFLIGHT source; operator `UNRESOLVED` for AGENT/MIXED without an operator
    - `detectRiskMarkers(cs)`: CICD_CONFIG, DEPENDENCY_MANIFEST, AUTH_CODE, SECRETS_LIKE_FILE, TEST_DELETION by deterministic path/summary rules
    - _Requirements: 4.3, 4.4, 4.6, 8.3_

  - [x] 3.6 Write property test for Change_Set normalization idempotence
    - **Property 3: Change_Set normalization idempotence**
    - **Validates: Requirements 4.6**

  - [x] 3.7 Write unit tests for authorship classification and risk markers
    - HUMAN / AGENT / MIXED cases, UNRESOLVED operator, each risk marker
    - _Requirements: 4.3, 4.4, 8.3_

- [x] 4. Implement scoring components and the composite scorer (pure core)
  - [x] 4.1 Implement the glob matcher and ScopeMismatchComponent in `src/core/scoring/scope.ts`
    - Match PATH_GLOB, COMPONENT, and SERVICE Declared_Areas against changed paths
    - Score = fraction of unmatched paths; EXCLUDED when no Declared_Areas or no changed paths; return the unmatched path list
    - _Requirements: 5.1, 5.2, 5.3_

  - [x] 4.2 Write property test for scope mismatch order-independence and zero-in-scope
    - **Property 4: Scope mismatch is order-independent and zero when fully in scope**
    - **Validates: Requirements 5.4, 5.5**

  - [x] 4.3 Write property test for scope mismatch exclusion
    - **Property 5: Scope mismatch exclusion**
    - **Validates: Requirements 5.2**

  - [x] 4.4 Implement BlastRadiusComponent in `src/core/scoring/blast.ts`
    - Pure `blastScore(t, d, cfg) = 1 - exp(-(t/teamK + d/depK))`
    - Component takes an injected `BlastResolver` (implemented in task 17.3) returning impacted teams and dependents with ARIs plus completeness; EXCLUDED with `BLAST_RADIUS_UNAVAILABLE` when ownership and dependencies are both omitted or unavailable
    - _Requirements: 7.2, 7.3, 7.4_

  - [x] 4.5 Write property test for blast radius monotonicity
    - **Property 6: Blast radius monotonicity**
    - **Validates: Requirements 7.5**

  - [x] 4.6 Implement AuthorshipRiskAdjuster in `src/core/scoring/authorshipRisk.ts`
    - For AGENT/MIXED with markers: `min(1, base + uplift × markers)`; otherwise unchanged; never lowers
    - _Requirements: 8.3, 8.4_

  - [x] 4.7 Write property test for the authorship risk adjuster
    - **Property 7: Authorship risk adjuster never lowers the score**
    - **Validates: Requirements 8.3, 8.4**

  - [x] 4.8 Implement composite scoring, fallback floor, and the DriftScorer in `src/core/scoring/driftScorer.ts`
    - `compositeScore(components, cfg)`: fixed key order (`scope`, `criteria`, `blast`), drop EXCLUDED and `disabledComponents`, renormalize, UNAVAILABLE when none remain
    - Fallback floor: when coverage came from a fallback, `max(withFallback, withExcluded)` before the adjuster; set `coverageFallbackFloorApplied`
    - `DriftScorer.score` runs the three components concurrently under a shared deadline, converts any component throw into EXCLUDED, returns `driftScore`, `preAdjustmentScore`, components, and risk markers
    - _Requirements: 8.1, 8.2, 8.3, 8.5, 8.6, 8.7, 8.8_

  - [x] 4.9 Write property test for bounded deterministic renormalized mean
    - **Property 8: Drift score is a bounded, deterministic renormalized mean**
    - **Validates: Requirements 8.1, 8.5, 8.6**

  - [x] 4.10 Write property test for all-excluded UNAVAILABLE
    - **Property 9: All-excluded yields UNAVAILABLE**
    - **Validates: Requirements 8.2, 8.8**

  - [x] 4.11 Write unit tests for scorer edge cases
    - Uplift cap at 1.0, single active component, ablation of each component, floor chooses the EXCLUDED composite
    - _Requirements: 8.1, 8.3, 8.8_

- [x] 5. Implement criteria coverage providers and the fallback chain (pure core)
  - [x] 5.1 Implement the CoverageProvider interface and DETERMINISTIC provider in `src/core/coverage/deterministic.ts`
    - Tokenizer: lowercase, split on non-alphanumerics, camel/snake split for paths, drop stop-words and tokens < 3 chars
    - Explicit criterion-ID reference (e.g. `AC-3`) in commit or summary text → ADDRESSED; else overlap ratio against `detAddressedThreshold` / `detPartialThreshold`
    - `coverageScore(assessments)` with ADDRESSED 0, PARTIAL 0.5, NOT_ADDRESSED 1
    - _Requirements: 6.1, 6.2_

  - [x] 5.2 Write property test for deterministic coverage purity
    - **Property 25: Deterministic coverage provider is pure**
    - **Validates: Requirements 6.2, 8.5, 20.5**

  - [x] 5.3 Implement `estimateTokens` and `selectModel` in `src/core/coverage/modelSelect.ts`
    - `estimateTokens(s) = ceil(utf8Length(s) / 4)`; escalate iff count > `escalationCriteriaCount` or tokens > `escalationCriteriaTokens`
    - _Requirements: 6.1, 8.5_

  - [x] 5.4 Write property test for model escalation determinism
    - **Property 26: Model escalation rule is deterministic**
    - **Validates: Requirements 6.1, 8.5**

  - [x] 5.5 Implement the STUB provider in `test/support/stubCoverage.ts`
    - Fixtures keyed by `(contractHash, changeSetHash)`; fault-injection modes: timeout, throw, malformed JSON, missing criterion, extra key, `LLM_BUDGET_EXHAUSTED`, `LLM_DAILY_CAP`
    - Expose a provider registry in `src/core/coverage/registry.ts` that registers STUB only when a non-production build flag is set
    - _Requirements: 6.3, 6.4, 20.4_

  - [x] 5.6 Implement the fallback chain and CriteriaCoverageComponent in `src/core/coverage/criteriaCoverage.ts`
    - `buildCoverageInput(contract, cs, patterns)` applying redaction; `buildLlmPayload(input)` containing only criteria text, changed paths, and diff summary
    - `assessCoverage` per the design pseudocode: LLM_DISABLED when `llmEnabled` is false; catch-all to LLM_INVALID_RESPONSE; DETERMINISTIC fallback tagged `COVERAGE_DETERMINISTIC_FALLBACK` plus the original reason; otherwise EXCLUDED with reason
    - Component returns EXCLUDED for empty criteria; cache lookup/store through an injected `CoverageCache` keyed by `(contractHash, changeSetHash, provider, model)` checked before any provider or spend-guard call
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7_

  - [x] 5.7 Write property test for fallback chain totality
    - **Property 27: Coverage fallback chain is total**
    - **Validates: Requirements 6.3, 6.4, 6.5, 11.2**

  - [x] 5.8 Write property test for coverage dedup
    - **Property 32: Coverage dedup makes repeat checks free**
    - **Validates: Requirements 6.6**

  - [x] 5.9 Write property test for LLM payload minimization and redaction
    - **Property 33: LLM payload minimization and redaction**
    - **Validates: Requirements 6.7, 22.5**

- [x] 6. Implement policy matching and the ordered decision chain (pure core)
  - [x] 6.1 Implement policy and protected-area matchers in `src/core/policy.ts`
    - Match Policy_Rules over paths and change attributes with optional project and authorship scope; return matches in a stable order
    - `protectedAreaHit(cs, areas)` including implicit app policy files and Intent_Contract paths
    - _Requirements: 10.2, 10.3, 10.8_

  - [x] 6.2 Implement `DecisionEngine.decide` in `src/core/decisionEngine.ts`
    - Pure, synchronous chain per the design: engine error → budget exceeded → INSUFFICIENT_INTENT → NO_LINKED_INTENT → protected area BLOCK → policy DENY BLOCK (name the rule) → blast-radius floor → threshold map / SCORE_UNAVAILABLE → calibration clamp (threshold-derived BLOCK only) → agent containment → REQUIRE_APPROVAL floor → final floor; stamp PARTIAL_CONTEXT; record `decidingRule`, `matchedRules`, config version, contract version and hash, coverage provider and model
    - _Requirements: 3.5, 4.5, 9.5, 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 11.1, 11.2, 11.3, 11.4_

  - [x] 6.3 Write property test for fail-safe decisions
    - **Property 10: Decision chain fails safe**
    - **Validates: Requirements 11.1, 11.2, 11.3, 11.4, 11.5**

  - [x] 6.4 Write property test for hard rules forcing BLOCK
    - **Property 11: Hard rules force BLOCK**
    - **Validates: Requirements 10.2, 10.3, 10.10**

  - [x] 6.5 Write property test for post-threshold monotonicity
    - **Property 12: Post-threshold monotonicity**
    - **Validates: Requirements 10.9**

  - [x] 6.6 Write property test for the calibration clamp
    - **Property 13: Calibration clamp only softens threshold BLOCKs**
    - **Validates: Requirements 10.6**

  - [x] 6.7 Write property test for agent containment
    - **Property 14: Agent containment floor**
    - **Validates: Requirements 10.7**

  - [x] 6.8 Write property test for the threshold map
    - **Property 15: Threshold map correctness**
    - **Validates: Requirements 10.5**

  - [x] 6.9 Write property test for budget exhaustion never loosening the verdict
    - **Property 29: Budget exhaustion never loosens the verdict**
    - Compose `compositeScore` (with fallback floor) and `decide` over STUB fault modes
    - **Validates: Requirements 6.3, 6.4, 8.1, 11.5**

  - [x] 6.10 Write unit tests for decision boundaries and reason codes
    - Scores exactly at ASK and BLOCK thresholds, calibration clamp vs. protected-area BLOCK, PARTIAL_CONTEXT stamping, DENY rule naming
    - _Requirements: 3.5, 10.3, 10.5, 10.6_

- [x] 7. Implement approval rules (pure core) in `src/core/approvalRules.ts`
  - [x] 7.1 Implement approval rule functions
    - `validateJustification` (≥ 20 chars); `eligibleApprovers(owningMembers, impactedMembers, author, operator)` excluding author and operator; empty set routes to project admins
    - `checkApproval(req, approver, ctx)`: AGENT_APPROVAL_REJECTED when origin is not HUMAN_UI; SELF_APPROVAL_REJECTED for author, operator, or requester; BLOCK requires an owning-team member or project admin; protected-area BLOCK requires a project admin
    - `isExpired(req, now)` keeping the original Verdict on expiry
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 12.8, 12.9_

  - [x] 7.2 Write property test for self- and agent-approval rejection
    - **Property 18: Self-approval and agent-approval rejected**
    - **Validates: Requirements 12.3, 12.4**

  - [x] 7.3 Write property test for eligible approver exclusion
    - **Property 19: Eligible approvers exclude author and operator**
    - **Validates: Requirements 12.2**

  - [x] 7.4 Write unit tests for approval authority and expiry
    - BLOCK and protected-area authority, admin routing, justification boundary at 19/20 chars, expiry
    - _Requirements: 12.1, 12.5, 12.6, 12.8, 12.9_

- [x] 8. Implement LlmSpendGuard math and counter-store models (pure core)
  - [x] 8.1 Implement spend-guard logic in `src/core/spend/spendGuard.ts`
    - `cost(model, in, out, rates)` with $0.10 / $0.50 per credit; bucket keys `spend:{env}:{YYYY-MM}` and `calls:{installationId}:{YYYY-MM-DD}` from `ctx.eventTimestamp` (UTC)
    - `LlmSpendGuard` over a `CounterStore` interface: `reserve` (expire stale reservations, conditional increments, deny on store error), `reconcile` (actual, WORST_CASE for timed-out sent calls, release when not sent), `usage`
    - `InMemoryAtomicCounterStore` (mirrors SQL conditional-update semantics) and `ShardedKvsCounterModel` (N shards, per-shard budget, CAS retries)
    - _Requirements: 6.5, 22.6_

  - [x] 8.2 Write model-based property test for spend-guard over-grant safety
    - **Property 28: Spend guard never over-grants**
    - Use `fc.commands` / `fc.scheduler` interleavings of reserve, reconcile, and expire over both stores
    - **Validates: Requirements 6.5, 22.6**

  - [x] 8.3 Write unit tests for spend-guard edge cases
    - Stale reservation expiry, worst-case charge on timeout, denial on store error, daily-cap 0 disables calls
    - _Requirements: 6.5_

- [x] 9. Implement metrics aggregation and verdict replay (pure core)
  - [x] 9.1 Implement metrics aggregation in `src/core/metrics.ts`
    - Per project and time range: drift rate, ALLOW/ASK/BLOCK rates, median approval latency, override rate, drift and BLOCK rates by authorship, PREFLIGHT ASK/BLOCK later ALLOW on PR ("drift caught before review"), partial-context share, coverage-provider mix, budget-exhausted counts
    - _Requirements: 19.1, 19.2, 19.3, 19.4_

  - [x] 9.2 Write property test for metrics partition
    - **Property 22: Metrics counts partition the total**
    - **Validates: Requirements 19.6**

  - [x] 9.3 Implement replay in `src/core/replay.ts`
    - Recompute Drift_Score and Verdict from a Decision_Record's recorded component scores, recorded inputs to `decide`, and the referenced config version, without calling any provider
    - _Requirements: 18.2, 18.5_

  - [x] 9.4 Write property test for decision record replay
    - **Property 21: Decision record replay**
    - **Validates: Requirements 18.5**

- [x] 10. Checkpoint - Pure core complete
  - Ensure all tests pass, ask the user if questions arise.

- [x] 11. Implement the TwgClient wrapper adapter
  - [x] 11.1 Implement `src/adapters/twg/twgClient.ts`
    - `asUser()` only on the backend; frontend reads go through `requestTeamworkGraph` helpers in `static/*/src/twg.ts`
    - Operation-name constants `idg_<operation>` in `src/adapters/twg/operations.ts`; persisted-query registry keyed by query key (no raw Cypher)
    - Success only when `data` is present and `errors` is empty; bounded exponential backoff for rate-limit/transient errors within the caller's deadline; paginate until `hasNextPage === false` with a max-page guard
    - Return `TwgResult<T>` mapping missing scope → `MISSING_SCOPE`, permission denial → `NO_PERMISSION`, exhausted retries or page guard → `TRANSIENT_ERROR`
    - Implement `classifyTwgResponses(pages)` as a pure function so it can be property-tested
    - _Requirements: 1.2, 1.8, 3.2, 3.3, 22.1_

  - [x] 11.2 Write property test for TWG response classification
    - **Property 34: TWG response classification never reports failure as empty**
    - **Validates: Requirements 3.2, 3.3, 22.1**

  - [x] 11.3 Write unit tests for TwgClient
    - Operation-name format (company ≥ 3 chars, operation ≥ 4 chars), HTTP 200 with `errors`, rate-limit retry, short page with `hasNextPage: true`, raw-Cypher rejection
    - _Requirements: 1.8, 3.2, 22.1_

- [x] 12. Implement Jira and Confluence adapters
  - [x] 12.1 Implement `src/adapters/jira/jiraClient.ts` (`requestJira` as user)
    - Read issue (summary, description, parent epic, issue links, components, `updated`), check browse and edit permission, check project admin, list project admins
    - Read linked pull requests from Jira development information (verify fields on the demo site; return `changedPaths` only if exposed)
    - Write issue property `intent-drift-guard.decisions`; add comment containing a hidden idempotency marker `idg:record:<id>`; find existing comment by marker
    - _Requirements: 1.1, 2.4, 4.1, 13.1, 13.2, 15.4, 15.6_

  - [x] 12.2 Implement `src/adapters/confluence/confluenceClient.ts` (`requestConfluence` as user)
    - Read linked pages with permission-aware results (`NO_PERMISSION` on 403/404 for an existing reference), return page version for cache change detection
    - Find or create the project Decision_Log page in the configured space; append an entry carrying an idempotency marker; skip when the marker exists
    - _Requirements: 1.1, 3.3, 13.3, 13.4, 13.6_

  - [x] 12.3 Write unit tests for Jira and Confluence adapters
    - Mocked `requestJira` / `requestConfluence`: permission denial mapping, marker-based dedupe, Decision_Log creation when absent
    - _Requirements: 3.3, 13.1, 13.2, 13.3, 13.4_

- [x] 13. Implement the Forge LLM coverage provider adapter
  - [x] 13.1 Implement `src/adapters/llm/forgeLlmProvider.ts`
    - `@forge/llm` `chat()` with `selectModel`, structured JSON prompt from `buildLlmPayload`, `max_tokens = llmMaxOutputTokens`, input truncation to `llmMaxInputTokens`, deadline-bound timeout → `LLM_TIMEOUT`
    - Strict JSON-schema validation (every criterion id exactly once, enum values, no extra keys) → `LLM_INVALID_RESPONSE`
    - `spendGuard.reserve` before the call and `reconcile` after (actual usage, WORST_CASE on sent-but-timed-out, release when not sent)
    - Rate loader from `@forge/llm` `list()` cached for `llmRateCacheTtlMs`, falling back to `llmStaticRates`
    - _Requirements: 6.1, 6.3, 6.4, 6.5, 6.7_

  - [x] 13.2 Write unit tests for the Forge LLM provider
    - Mocked SDK: valid response, missing criterion, extra key, timeout charging, spend denial, `list()` failure → static rates
    - _Requirements: 6.3, 6.4, 6.5_

- [x] 14. Implement storage adapters
  - [x] 14.1 Implement the Forge SQL spend counter store in `src/adapters/storage/sqlCounterStore.ts`
    - Migrations for `llm_spend` and `llm_calls`; lazy bucket creation with `INSERT ... ON DUPLICATE KEY` no-op; single conditional `UPDATE` per bucket inside a transaction; zero affected rows → deny; rollback on daily-cap denial
    - `KvsShardedCounterStore` fallback implementing the same `CounterStore` interface
    - _Requirements: 6.5, 22.3_

  - [x] 14.2 Implement KVS repositories in `src/adapters/storage/`
    - `ContractRepository` (immutable versions keyed `contract:<workItemKey>:<version>` plus a latest pointer; contract cache keyed by `(workItemKey, contractHash)` with source change markers)
    - `DecisionRecordRepository` (append-only; no update/delete methods except the `writeBackState` status index stored separately; indexes by work item, project, and preflight)
    - `ConfigRepository` (versioned config, policies, protected areas, registered agents), `ApprovalRepository`, `CoverageCacheRepository`
    - Persist only app data, contract versions, Change_Set metadata (no raw diff), and Decision_Records
    - _Requirements: 2.2, 6.6, 9.4, 18.1, 18.3, 22.3_

  - [x] 14.3 Write unit tests for storage adapters
    - In-memory KVS/SQL fakes: append-only enforcement, latest-version pointer, conditional update denial, no raw diff fields stored
    - _Requirements: 2.2, 6.5, 18.3, 22.3_

- [x] 15. Checkpoint - Adapters complete
  - Ensure all tests pass, ask the user if questions arise.

- [x] 16. Implement the IntentContractBuilder service
  - [x] 16.1 Implement source retrieval and contract assembly in `src/services/intentContractBuilder.ts`
    - Retrieve work item, parent epic, linked Confluence pages, linked work items, goals, owning team, and dependencies via JiraClient, ConfluenceClient, and TwgClient as the requesting user
    - Record each Intent_Source with ARI/URL, category, and retrieval timestamp; extract Acceptance_Criteria (headings, checklists, "Given/When/Then", `AC-n`) linked to their source; derive Declared_Areas from file paths, components, and service names
    - Include prior Decision_Record ids for the work item and parent epic; build the seven-category Context_Completeness report; mark `INSUFFICIENT_INTENT` when description, criteria, and linked sources are all absent
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 3.1, 3.2, 3.3_

  - [x] 16.2 Implement versioning, caching, and mutation guards
    - `getOrAssemble`: re-check the user's read access, use the contract cache when source change markers (Jira `updated`, Confluence page versions) are unchanged, else assemble and apply `nextVersion`
    - `refresh`: require edit permission on the Work_Item and record the amending user
    - Reject create/amend/delete when `actor.origin` is ROVO_AGENT, ACTION, or MCP; append an `AGENT_MUTATION_REJECTED` Decision_Record with `AGENT_CONTRACT_MUTATION_REJECTED`
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 15.4, 15.6_

  - [x] 16.3 Write property test for agent contract mutation rejection
    - **Property 17: Agent cannot mutate contracts**
    - **Validates: Requirements 2.5**

  - [x] 16.4 Write integration tests for contract assembly
    - Mocked adapters: MISSING_SCOPE, NO_PERMISSION (content excluded), TRANSIENT_ERROR, INSUFFICIENT_INTENT, cache hit without TWG calls, cache miss after source update
    - _Requirements: 1.7, 3.2, 3.3, 3.4_

- [x] 17. Implement the ChangeSetIngestor and blast-radius resolver
  - [x] 17.1 Implement `src/services/changeSetIngestor.ts`
    - `fromPreflight(req, actor)`: accept only `workItemKey`, `changedPaths` (comma/newline-separated string parsed to a list), and `changeSummary`; AGENT authorship for MCP and actions, operator = authenticated caller
    - `fromPullRequest(pr, panelInput, actor)`: build from dev-info PR metadata plus optional user-supplied paths and diff summary, `prOrigin` DEV_INFO or PANEL
    - Apply `normalize`, `classifyAuthorship` (registered agents from config), and UNRESOLVED operator handling; leave `workItemKey` empty when none is referenced
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 17.2_

  - [x] 17.2 Write unit tests for the ingestor
    - Path parsing, dev-info without paths, panel-supplied paths, unresolved operator, missing work item
    - _Requirements: 4.1, 4.2, 4.4, 4.5_

  - [x] 17.3 Implement `src/services/blastResolver.ts`
    - Resolve owning teams of changed areas and dependents of the Work_Item through TwgClient as the user; report ownership and dependency completeness so BlastRadiusComponent can return `BLAST_RADIUS_UNAVAILABLE`
    - _Requirements: 7.1, 7.3, 7.4_

- [x] 18. Implement the AuditStore service in `src/services/auditStore.ts`
  - [x] 18.1 Implement Decision_Record writing and querying
    - Append Decision_Records for Verdicts (all fields in Req 18.2 plus recorded `decide` inputs for replay), approval outcomes, agent mutation rejections, and config changes
    - Mark PREFLIGHT records; when a PR-sourced Verdict is recorded, set `linkedPreflightIds` to prior PREFLIGHT records for the same Work_Item
    - `query(workItemKey | projectKey, range, actor)` returning only records for Work_Items the user can browse
    - `calibrationMode(projectKey)` = recorded Verdict count < `calibrationMinimum`
    - _Requirements: 9.5, 10.6, 17.4, 17.5, 18.1, 18.2, 18.3, 18.4_

  - [x] 18.2 Write unit tests for the AuditStore
    - Preflight linkage, permission filtering, calibration count, append-only behavior
    - _Requirements: 17.5, 18.3, 18.4_

- [x] 19. Implement the ApprovalService in `src/services/approvalService.ts`
  - [x] 19.1 Implement request, eligibility, approve/reject, and expiry
    - `request`: validate justification, resolve owning and impacted team members via TwgClient, apply `eligibleApprovers`, route to project admins when empty, persist PENDING with `expiresAt`
    - `approve` / `reject`: lazily expire first, apply `checkApproval`, persist the outcome, append an `APPROVAL_OUTCOME` Decision_Record, enqueue write-back
    - `expireDue(now)` used lazily on read and from the write-back consumer
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 12.7, 12.8, 12.9_

  - [x] 19.2 Write unit tests for the ApprovalService
    - Mocked team resolution: admin routing, protected-area admin requirement, expiry keeping the original Verdict, Decision_Record contents
    - _Requirements: 12.6, 12.7, 12.8, 12.9_

- [x] 20. Implement the WriteBackService and async consumer
  - [x] 20.1 Implement `src/services/writeBackService.ts`
    - `enqueue(record)` pushes to the `writeback` queue via `@forge/events` and returns fast
    - `flush(record)`: write issue property summary; add a comment for ASK/BLOCK Verdicts and approval outcomes (Verdict, Drift_Score, top components, Issue_Panel link); append to the Decision_Log (create if absent); dedupe by `idg:record:<id>` markers
    - On failure keep the record, mark `WRITE_BACK_PENDING`, re-enqueue with exponential backoff up to 5 attempts
    - Consumer handler `writeback-worker`
    - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 22.6_

  - [x] 20.2 Write property test for write-back idempotence
    - **Property 20: Write-back idempotence**
    - Use in-memory Jira/Confluence fakes with injected transient failures
    - **Validates: Requirements 13.6**

- [x] 21. Implement the ExplanationGenerator in `src/services/explanationGenerator.ts`
  - [x] 21.1 Implement template explanation, citations, suggestions, and optional narrative
    - Deterministic template naming the Verdict, deciding rule, top components, out-of-scope paths, unaddressed criteria, impacted teams, and partial-context categories; cite each Intent_Source by title and link
    - Corrective suggestions derived from the template fields (remove out-of-scope paths, address criteria, involve impacted teams)
    - Optional Forge LLM narrative grounded only in Verdict and contract fields, through the spend guard and deadline; on failure return the template alone
    - _Requirements: 14.1, 14.2, 14.3, 14.4, 17.3_

  - [x] 21.2 Write unit tests for the ExplanationGenerator
    - Template rendering per reason code, citations, narrative failure fallback
    - _Requirements: 14.1, 14.3, 14.4_

- [x] 22. Implement the VerdictService pipeline in `src/services/verdictService.ts`
  - [x] 22.1 Wire the request-to-verdict flow
    - `evaluate(changeSet, actor, surface, eventTimestamp)`: build the surface Deadline; short-circuit NO_LINKED_INTENT; `getOrAssemble` contract; run DriftScorer with real components (scope, criteria via CoverageProvider + spend guard + cache, blast via BlastResolver); load policies, protected areas, calibration mode; call `decide`
    - Wrap the path in a deadline guard (→ `budgetExceeded`) and a catch-all (→ `engineError` with error category only, logged via `sanitizeForLog`)
    - Persist the Decision_Record, enqueue write-back, attach the explanation, return the Verdict
    - _Requirements: 4.5, 8.1, 11.1, 11.2, 17.4, 18.1, 22.4, 22.6_

  - [x] 22.2 Write integration tests for the VerdictService
    - STUB coverage and in-memory adapters: the five demo scenarios (ALLOW, ASK scope creep, BLOCK protected area, cross-team ASK, partial context), deadline expiry → DECISION_TIMEOUT, thrown adapter → ENGINE_ERROR, budget exhaustion → DETERMINISTIC fallback with reason codes
    - _Requirements: 3.5, 10.2, 10.4, 11.1, 11.2_

- [x] 23. Checkpoint - Services complete
  - Ensure all tests pass, ask the user if questions arise.

- [x] 24. Implement the Jira issue panel
  - [x] 24.1 Implement the panel resolver in `src/surfaces/panel/resolver.ts`
    - `getPanelData`: latest contract, sources, criteria, Declared_Areas, completeness with partial-context warning, Verdicts with breakdown, reason codes, explanation, authorship, coverage provider, approval status; only data the viewer can read
    - `refreshContract` (edit permission), `listLinkedPullRequests`, `scorePullRequest` (PANEL surface budget, optional pasted paths/diff summary), `requestApproval`, `approve` / `reject` with `origin: HUMAN_UI`
    - _Requirements: 3.4, 4.1, 12.1, 15.1, 15.2, 15.3, 15.4, 15.6_

  - [x] 24.2 Build the panel UI in `static/panel/` with Forge UI Kit (`@forge/react`)
    - Contract view, completeness table, Verdict list with Lozenge plus text labels (not color alone), score breakdown, "Score PR" form, approval request form with justification counter, approve/reject controls for eligible approvers only
    - _Requirements: 15.1, 15.2, 15.3, 15.5_

  - [x] 24.3 Write resolver tests for the panel
    - Permission-scoped loading, refresh without edit permission rejected, approve control visibility, scorePullRequest with and without paths
    - _Requirements: 15.3, 15.4, 15.6_

- [x] 25. Implement the admin configuration page
  - [x] 25.1 Implement the admin resolver in `src/surfaces/admin/resolver.ts`
    - Require Jira site admin; get/save Drift_Configuration (via `applyConfigUpdate`), Policy_Rules, Protected_Areas, registered agent accounts; return validation errors on reject; append `CONFIG_CHANGE` Decision_Records
    - `getSpendUsage` returning `SpendSummary`, reservations, rate source, and sharded-overshoot bound; `exportUsageJson` for the cost check
    - Initialize the default configuration on first read when none exists (install-time default)
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.6, 18.1_

  - [x] 25.2 Build the admin UI in `static/admin/` with UI Kit
    - Forms for weights, thresholds, surface budgets, coverage provider and models, escalation thresholds, fallback toggle, spend caps, token limits, policies, protected areas, agent accounts; field-level error display; spend panel
    - _Requirements: 9.1, 9.3_

  - [x] 25.3 Write resolver tests for the admin page
    - Non-admin rejection, invalid config rejected with last valid version retained, version increment and editor recorded, STUB rejected in production
    - _Requirements: 9.1, 9.3, 9.4_

- [x] 26. Implement the metrics dashboard
  - [x] 26.1 Implement the dashboard resolver and UI
    - `src/surfaces/dashboard/resolver.ts`: project and time-range inputs; load readable Decision_Records via `AuditStore.query`; compute with `src/core/metrics.ts`; include `LlmSpendGuard.usage`
    - `static/dashboard/` UI Kit page: rates, authorship split, drift caught before review, partial-context share, coverage-provider mix, spend month-to-date, budget-exhausted counts, with text labels
    - _Requirements: 19.1, 19.2, 19.3, 19.4, 19.5_

  - [x] 26.2 Write resolver tests for the dashboard
    - Records the viewer cannot read are excluded from all metrics
    - _Requirements: 19.5_

- [x] 27. Implement Rovo actions and the Rovo agent
  - [x] 27.1 Implement stateless action handlers in `src/surfaces/actions/`
    - Typed input schemas with errors that name invalid fields; unknown fields dropped before ingestion
    - `get_intent_contract` → latest contract + completeness + partial-context warning; `score_change_drift` → `fromPreflight` + VerdictService (ACTION or MCP surface budget) returning Verdict, Drift_Score, components, reason codes; `request_approval` → ApprovalService.request returning eligible approvers; `explain_verdict` → explanation, or a typed "not found on this installation" error
    - Determine `actor.origin` (ACTION vs MCP) from the invocation context; no operation creates, amends, or deletes contracts or approves requests
    - Add `combineAgentCoverage(appScore, agentScore) = max(...)` for any future agent-supplied assessment path, recorded separately on the Verdict
    - _Requirements: 3.4, 16.2, 16.3, 16.4, 16.5, 16.6, 16.7, 16.8, 17.2_

  - [x] 27.2 Write the Rovo agent prompt in `resources/agent-prompt.txt`
    - Ground answers only in action results; show partial-context warnings; direct users to the issue panel to request and approve overrides; never claim to approve
    - _Requirements: 16.1, 16.8_

  - [x] 27.3 Write property test for agent-supplied input isolation
    - **Property 30: Agent-supplied assessments never lower the Drift_Score**
    - **Validates: Requirements 8.4, 17.2**

  - [x] 27.4 Write unit tests for action handlers
    - Schema errors naming fields, not-found on installation, no state carried between calls
    - _Requirements: 16.3, 16.6, 16.7_

- [x] 28. Implement the MCP pre-flight surface
  - [x] 28.1 Implement MCP-specific response shaping in `src/surfaces/actions/mcpResponse.ts`
    - When `origin` is MCP: treat input as a Preflight_Request with AGENT authorship and the caller as Agent_Operator; return Verdict, out-of-scope paths, unaddressed criteria, corrective suggestions, and partial-context warning; mark the Decision_Record PREFLIGHT
    - _Requirements: 3.4, 17.2, 17.3, 17.4, 17.6_

  - [x] 28.2 Add MCP client samples in `docs/mcp/`
    - `kiro-mcp.json` (and Cursor / Claude Code equivalents) pointing at `https://mcp.atlassian.com/forge/<appId>`; `agent-instruction.md` steering text telling the agent to call `score_change_drift` before opening a PR and follow the ALLOW / ASK / BLOCK branch
    - _Requirements: 17.7_

  - [x] 28.3 Write unit tests for MCP response shaping
    - PREFLIGHT marking, AGENT authorship, caller as operator, suggestion and warning fields present
    - _Requirements: 17.2, 17.3, 17.4_

- [x] 29. Wire handlers and the production build
  - [x] 29.1 Implement the composition root and handlers in `src/index.ts` and `src/container.ts`
    - Build adapters, repositories, spend guard (SQL store, KVS fallback), providers (FORGE_LLM and DETERMINISTIC; STUB excluded from the production bundle), services, and resolvers; export `panel`, `dashboard`, `admin`, `getContract`, `score`, `requestApproval`, `explain`, `writeback`
    - Supply the real clock only at the composition root; pass `eventTimestamp` into core and spend guard
    - Fallback when a stored config names STUB in production: resolve to DETERMINISTIC and log an `ENGINE_ERROR` category
    - _Requirements: 6.5, 8.7, 11.2, 22.6_

  - [x] 29.2 Write end-to-end integration tests across surfaces
    - In-memory Forge fakes: MCP preflight then panel PR score links records and counts as drift caught before review; approval flow through the panel writes back exactly once; production bundle contains no STUB provider
    - _Requirements: 13.6, 17.5, 19.3_

- [x] 30. Checkpoint - App feature-complete
  - Ensure all tests pass, ask the user if questions arise.

- [x] 31. Implement the evaluation harness
  - [x] 31.1 Create the versioned dataset and fixtures in `eval/dataset/`
    - Seeded generator `eval/generate.ts` producing `v1.json` with ≥ 100 cases (Intent_Contract, Change_Set, ALIGNED/DRIFTED label, drift category: scope creep, missing criteria, cross-team, protected area, risky agent change, aligned)
    - Recorded coverage fixtures `eval/fixtures/v1-coverage.json` keyed by `(contractHash, changeSetHash)` for the STUB provider
    - _Requirements: 20.1, 20.4_

  - [x] 31.2 Implement baselines and the runner in `eval/`
    - Baselines: scope-only path check, keyword-overlap check, and DETERMINISTIC-coverage-only as an extra baseline
    - Runner replays cases through DriftScorer and `decide` (STUB fixtures), reports precision, recall, F1, and FPR; `--ablation` disables each component and the authorship adjuster in turn; writes `eval/results/<dataset>-<seed>.json` and a Markdown table
    - Wire `npm run eval` with no Forge environment required
    - _Requirements: 20.2, 20.3, 20.4, 20.6_

  - [x] 31.3 Write property test for harness determinism
    - **Property 23: Evaluation harness determinism**
    - **Validates: Requirements 20.5**

- [x] 32. Implement the seed script
  - [x] 32.1 Implement `seed/seed.ts` against Jira and Confluence REST (API token from env vars, never logged)
    - Create or reuse by natural key: demo project, ≥ 5 Work_Items with acceptance criteria and declared paths, linked Confluence spec pages, a goal, two teams with members, and work item dependencies
    - Cover the five demo scenarios (ALLOW human, ASK agent scope creep, BLOCK protected area, cross-team four-eyes, Partial_Context); write Preflight_Request fixtures to `seed/preflight/*.json` for sites without Bitbucket
    - Wire `npm run seed -- --site <url>`
    - _Requirements: 21.1, 21.2, 21.3, 21.5_

  - [x] 32.2 Write property test for seed idempotence
    - **Property 24: Seed script idempotence**
    - Run against an in-memory fake site API for 1..N repeated runs
    - **Validates: Requirements 21.3**

- [x] 33. Write installation and scope documentation in the repository
  - Create `README.md` and `docs/install.md`: installation (sharing) link placeholder, required scopes table mapping each scope to the requirement that uses it, admin steps (install in Jira, then Confluence; enable external MCP tools on a Jira-only install before connecting Confluence), and `docs/walkthrough.md` scripted demo of the five scenarios
  - _Requirements: 17.7, 21.4, 22.2_

- [x] 34. Checkpoint - Harness, seed, and docs complete
  - Ensure all tests pass and `npm run eval` produces results, ask the user if questions arise.

- [ ] 35. Verify on the demo development site
  - [-] 35.1 Deploy and smoke test with scripts
    - Add `scripts/deploy-demo.sh`: `npm run build && npm test`, `forge lint`, `forge deploy -e development`, `forge install --upgrade --site $DEMO_SITE --product jira -e development`, then the same for `--product confluence`; fail on any non-zero exit
    - Add `scripts/smoke-demo.ts`: after `npm run seed`, verify through REST that each scenario Work_Item has the `intent-drift-guard.decisions` property, ASK/BLOCK comments exist exactly once, and the Decision_Log page has one entry per record
    - Resolve the dev-info / TWG pull-request scope TODO from task 1.2: record which PR fields are exposed and update the manifest and `docs/install.md`
    - _Requirements: 4.1, 13.1, 13.2, 13.3, 13.6, 21.4, 22.2_

  - [~] 35.2 Validate MCP pre-flight with MCP Inspector and Kiro
    - Add `scripts/mcp-preflight-check.ts` using the MCP TypeScript SDK client against `https://mcp.atlassian.com/forge/<appId>` (after enabling external tools on a Jira-only install): list tools, assert exactly the four action tools, call `score_change_drift` with each `seed/preflight/*.json` fixture, and assert the expected Verdict, PREFLIGHT record, and AGENT authorship
    - Connect Kiro using `docs/mcp/kiro-mcp.json` and the agent instruction; save the MCP Inspector and Kiro transcripts to `docs/verification/mcp-preflight.md`
    - _Requirements: 17.1, 17.2, 17.3, 17.4, 17.6, 17.7_

  - [~] 35.3 Rehearse judge installation via sharing link on a non-Rovo site
    - On a second developer site without Rovo, install through the sharing link, run `npm run seed -- --site $JUDGE_SITE` and `scripts/smoke-demo.ts --site $JUDGE_SITE --no-rovo`
    - Confirm panel, admin, and dashboard work without Rovo and the Rovo agent absence does not break resolvers; fix failures and record results in `docs/verification/judge-rehearsal.md`
    - _Requirements: 21.2, 21.4, 21.5_

  - [~] 35.4 Run the LLM cost check
    - Add `scripts/cost-check.ts`: read the admin `exportUsageJson` output and a developer-console Forge LLM usage figure (passed as an argument), assert the guard's month-to-date spend is within a configured tolerance, and assert the "budget exhausted" demo path (`llmDailyCallCapPerInstall = 0`) yields `LLM_DAILY_CAP` + `COVERAGE_DETERMINISTIC_FALLBACK`
    - Record results in `docs/verification/cost-check.md`
    - _Requirements: 6.5, 19.1_

- [~] 36. Final checkpoint - Ensure all tests pass
  - Ensure all tests pass, `forge lint` is clean, and verification records exist, ask the user if questions arise.

- [x] 37. Implement the Transition_Gate (Requirement 24)
  - [x] 37.1 Add the gate fields to the configuration
    - Add `gateUnscoredPolicy` (`'PASS' | 'FAIL'`, default `'FAIL'`) and `gateStaleVerdictCheck` (boolean, default `true`) to `DriftConfiguration` in `src/core/types.ts`; add defaults and validation in `src/core/config.ts` (reject any other value and retain the last valid version)
    - Add both fields to the admin resolver form in `src/surfaces/admin/resolver.ts` and to `static/admin/`
    - Update `driftConfigurationArb` in `test/arbitraries/` and extend `src/core/config.test.ts`; Properties 16 and 31 must stay green
    - _Requirements: 24.6, 24.7, 24.15_

  - [x] 37.2 Implement the pure gate decision in `src/core/gate.ts`
    - `GateReasonCode`, `GateState`, `GateDecision`; `evaluateGate(state)` applying the five-row decision order (no Gate_Verdict, stale verdict, ALLOW, APPROVED approval, otherwise FAIL); the failure message names the verdict action and reason codes and points to the Issue_Panel, with no scores, paths, or contract text
    - `selectGateVerdict(records)`: latest `VERDICT` record with `preflight` false, else latest pre-flight record, else null; ties on `createdAt` break on record id
    - No Forge imports, clock reads, or randomness
    - _Requirements: 24.2, 24.3, 24.4, 24.5, 24.6, 24.7, 24.11_

  - [x] 37.3 Write property test for the gate decision table
    - **Property 37: Gate decision matches the reference decision table**
    - **Validates: Requirements 24.2, 24.3, 24.4, 24.5, 24.6, 24.7, 24.11**

  - [x] 37.4 Write property test for Gate_Verdict selection
    - **Property 38: Gate_Verdict selection prefers the latest pull request verdict regardless of order**
    - **Validates: Requirements 24.2**

  - [x] 37.5 Implement the gate ports, evaluation log, and service
    - `src/adapters/storage/gateLog.ts`: append-only `GateEvaluationLog` in KVS under `gate:{projectKey}:{YYYYMMDD}:{id}` with `append` and `countFailures(projectKey, from, to)`; no update or delete
    - `GateStateReader` (read-only type with no write method) over the repositories behind `AuditStore`, `ApprovalService`, and the contract store, reading as the app
    - `src/services/transitionGate.ts`: `createTransitionGate({ reader, log, nowIso })` returning `validate(args)`; read, `evaluateGate`, best-effort append in its own try/catch, and any error becomes FAIL with `GATE_UNAVAILABLE`; no LLM, TWG, or scorer dependency
    - _Requirements: 24.8, 24.9, 24.10, 24.12, 24.13_

  - [x] 37.6 Implement the validator handler and wire it
    - `src/surfaces/gate/validator.ts` maps the Forge argument (`issue.key`, `user.accountId`, `transition`) to `{ result, errorMessage }`
    - Export `gate` from `src/index.ts`; build the service in `src/container.ts` with the clock supplied only at the composition root
    - _Requirements: 24.1, 24.2, 24.5, 24.8_

  - [x] 37.7 Declare the module in the manifest and extend the snapshot test
    - Add `jira:workflowValidator` `idg-transition-gate` (`function: gate-validator`, `projectTypes: ['company-managed']`) and the `gate-validator` function to `manifest.yml`; add no scope
    - Extend `test/manifest.test.ts`: exactly one `jira:workflowValidator` module that names a declared function, the scope list is unchanged, and the action invariants still hold
    - _Requirements: 24.1_

  - [x] 37.8 Show gate failures on the dashboard
    - `src/surfaces/dashboard/resolver.ts`: call `countFailures` for the selected project and range, filter to work items the viewer can read; add a "gate failures" tile in `static/dashboard/` with a text label
    - _Requirements: 24.14_

  - [x] 37.9 Write unit tests for the gate service and handler
    - Error message content per FAIL reason; throwing reader gives `GATE_UNAVAILABLE`; spies prove no LLM, TWG, or scorer call; a gate entry is appended and no Jira comment is added; an append failure leaves the decision unchanged; dashboard count excludes unreadable work items
    - _Requirements: 24.5, 24.8, 24.9, 24.10, 24.12, 24.13, 24.14_

  - [x] 37.10 Document the gate and add the walkthrough scenario
    - `docs/install.md`: how an administrator adds the validator in the new workflow editor of a company-managed project, the `gateUnscoredPolicy` and `gateStaleVerdictCheck` settings, and removing the validator as the escape hatch
    - `docs/walkthrough.md`: scenario 6, a BLOCK verdict stops the transition and an independent approval then allows it
    - _Requirements: 24.16_

- [x] 38. Implement Path_To_Allow counterfactuals (Requirement 25)
  - [x] 38.1 Implement the analyzer in `src/core/counterfactual.ts`
    - `analyzePathToAllow(req)` per the design: NOT_APPLICABLE for ALLOW; NO_PATH_TO_ALLOW without searching for DECISION_TIMEOUT, ENGINE_ERROR, INSUFFICIENT_INTENT, NO_LINKED_INTENT, or SCORE_UNAVAILABLE; candidates are out-of-scope, protected or DENY-matched, or risk-marker paths, at most 12 in lexicographic order (`truncatedCandidates` when more); removal sets of 1 to 3 paths, never all paths; minimality filter; top 3 ordered by fewest removals, lowest score, lexicographic paths
    - Rescore with the existing pure functions (`scoreScopeMismatch`, `computeDriftScore`, `matchPolicyRules`, `protectedAreaHit`, `decide`), holding the `criteria` and `blast` component values from `recorded` and naming them in `held`
    - No Forge imports, I/O, clock, or randomness; inputs are not mutated
    - _Requirements: 25.1, 25.2, 25.3, 25.4, 25.5, 25.6, 25.7, 25.8, 25.9, 25.10, 25.11_

  - [x] 38.2 Write property test for soundness, improvement, minimality, and bounds
    - **Property 35: Path_To_Allow is sound, improving, minimal, and bounded**
    - Compare against an independent brute-force reference that enumerates every bounded removal set and calls `decide` directly
    - **Validates: Requirements 25.1, 25.2, 25.4, 25.5, 25.6, 25.7, 25.8, 25.9, 25.11, 25.12, 25.13**

  - [x] 38.3 Write property test for determinism and path-order invariance
    - **Property 36: Path_To_Allow is deterministic and independent of path order**
    - **Validates: Requirements 25.14**

  - [x] 38.4 Write unit tests for analyzer edge cases
    - Removing a protected-area path lowers a BLOCK; removing a DENY-matched path; a blast-radius floor gives NO_PATH_TO_ALLOW with the deciding rule; each non-path reason code returns NO_PATH_TO_ALLOW without searching; 13 candidates set `truncatedCandidates`; a single-path change is never emptied; frozen inputs are not mutated
    - _Requirements: 25.7, 25.9, 25.10, 25.11, 25.18_

  - [x] 38.5 Integrate the analyzer into the VerdictService with a write-once store
    - `src/adapters/storage/pathToAllowStore.ts`: KVS `idg:p2a:{verdictId}`, written once, holding only paths, scores, and actions; wire it in `src/container.ts`
    - `src/services/verdictService.ts`: after `decide`, for ASK and BLOCK only, call the analyzer inside its own try/catch and skip it when the deadline margin is gone; return `pathToAllow` in the result envelope; never change the Verdict, its record, or replay
    - _Requirements: 25.1, 25.18, 25.19, 25.20_

  - [x] 38.6 Surface the Path_To_Allow
    - `score_change_drift` action and `src/surfaces/actions/mcpResponse.ts`: include `pathToAllow` with `held` for ASK and BLOCK
    - `explain_verdict`: return the stored value, or "not available"; panel resolver and `static/panel/`: show alternatives, the held components, or "no path to ALLOW" with the deciding rule
    - Update `resources/agent-prompt.txt` and `docs/mcp/agent-instruction.md`: apply a listed removal or ask the operator, re-run `score_change_drift`, and stop after a bounded number of attempts
    - _Requirements: 25.15, 25.16, 25.17_

  - [x] 38.7 Write tests for the Path_To_Allow surfaces and integration
    - Response includes `pathToAllow` for ASK and BLOCK and omits it for ALLOW; panel view model shows alternatives or "no path"; `explain_verdict` stored and missing cases; an analyzer throw or store failure leaves the Verdict unchanged; stored entries hold only paths, scores, and actions
    - _Requirements: 25.15, 25.16, 25.17, 25.19, 25.20_

  - [x] 38.8 Report counterfactual coverage in the evaluation harness
    - In `eval/`, add the share of DRIFTED cases that have alternatives, the mean removed paths, and the share that reach ALLOW to the results table, using STUB fixtures
    - _Requirements: 25.8, 20.2_

- [x] 39. Checkpoint - Gate and counterfactuals complete
  - Ensure all tests pass, `forge lint` is clean, and the manifest snapshot test passes, ask the user if questions arise.

- [x] 40. Implement governance insights and the drift trend (Requirement 26, optional)
  - [x] 40.1 Implement `src/core/insights.ts`
    - `rapidApprovals` (under 60 seconds), `approverConcentration` (at least 5 approvals and a share of at least 0.6), `repeatDrifters` (at least 3 ASK or BLOCK verdicts on AGENT-authored change sets, ordered by count descending then account ID), and `driftTrend` for one work item; canonical ordering before aggregation; thresholds are exported constants
    - _Requirements: 26.1, 26.2, 26.3, 23.4_

  - [x] 40.2 Write property test for insight order-independence and consistency
    - **Property 39: Governance insights are order-independent and consistent**
    - **Validates: Requirements 26.1, 26.2, 26.3, 26.5**

  - [x] 40.3 Add the insights section to the dashboard
    - `src/surfaces/dashboard/resolver.ts` and `static/dashboard/`: rapid approvals, approver concentration flag, repeat drifters, and the per-work-item trend, from readable records only; resolver test that unreadable records are excluded
    - _Requirements: 26.4, 23.4_

- [ ] 41. Verify the extensions end to end
  - [ ] 41.1 Extend the integration tests across surfaces
    - In-memory Forge fakes: an MCP pre-flight BLOCK returns `pathToAllow`, and a revised pre-flight is ALLOW; a BLOCK pull request verdict fails the gate, an approval by an eligible human passes it, and an agent cannot approve; a contract refresh makes the verdict stale and fails the gate; a pre-flight ALLOW alone does not pass a work item that has a BLOCK pull request verdict
    - _Requirements: 24.2, 24.4, 24.5, 24.7, 25.15, 17.5_

  - [~] 41.2 Verify the gate on the demo site
    - Add the validator to a transition of a company-managed project on the demo site; record in `docs/verification/gate.md`: whether `forge lint` accepts the function-only declaration, latency, whether Jira evaluates the validator more than once per attempt, the new-editor requirement, and the behavior after uninstall
    - Extend `scripts/smoke-demo.ts`: a transition attempt through the Jira transitions REST endpoint fails with the gate message for a BLOCK work item and succeeds after an approval
    - _Requirements: 24.1, 24.16_

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP; core implementation tasks are never optional.
- Each property test lives in its own file (`<module>.p<N>.property.test.ts`), tagged `// Feature: intent-drift-guard, Property N: <title>` and run with `{ numRuns: 100 }`. Unit tests live in `<module>.test.ts`. This keeps parallel tasks off the same file.
- `src/core/` stays free of Forge imports, wall-clock reads, and randomness, so scoring, decisions, and replay are deterministic and testable without Forge.
- Property and CI tests use the STUB coverage provider only; no Forge LLM calls run in tests.
- Task 1.2 leaves the dev-info / TWG pull-request scope as a TODO, resolved on the demo site in task 35.1.
- Design deviations from requirement wording (Req 4.1 PR ingestion, 6.1/6.3–6.5 fallback, 9.6 per-surface budgets, 3.2/3.3 TRANSIENT_ERROR) follow the design's "Requirement Impact" table; tasks cite the closest existing requirement IDs. `requirements.md` is unchanged.
- Requirement 22.7 names Jest; this plan uses vitest with its Jest-compatible API.
- Stretch items (Requirement 23) are out of scope for this plan, except 23.4 (drift trend), which the optional `driftTrend` function in tasks 40.1 and 40.3 delivers.
- Task 40 and its sub-tasks, and task 38.8, are optional (`*`). Build the gate (37) and counterfactuals (38) first, and start 40 only after task 41.2 has verified the gate on the demo site.
- Tasks 37.1 and 38.5 touch shared files (`src/core/types.ts`, `test/arbitraries/`, `src/container.ts`, `src/services/verdictService.ts`); the graph keeps them out of the same wave as any other task that edits those files.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "2.1"] },
    { "id": 2, "tasks": ["1.3", "2.2", "2.5", "2.6", "3.1"] },
    { "id": 3, "tasks": ["2.3", "2.4", "2.7", "3.2", "3.3", "3.5"] },
    { "id": 4, "tasks": ["3.4", "3.6", "3.7", "4.1", "4.4", "4.6", "5.1", "5.3", "6.1", "7.1", "8.1", "9.1"] },
    { "id": 5, "tasks": ["4.2", "4.3", "4.5", "4.7", "5.2", "5.4", "5.5", "7.2", "7.3", "7.4", "8.2", "8.3", "9.2"] },
    { "id": 6, "tasks": ["4.8", "5.6"] },
    { "id": 7, "tasks": ["4.9", "4.10", "4.11", "5.7", "5.8", "5.9", "6.2"] },
    { "id": 8, "tasks": ["6.3", "6.4", "6.5", "6.6", "6.7", "6.8", "6.9", "6.10", "9.3"] },
    { "id": 9, "tasks": ["9.4"] },
    { "id": 10, "tasks": ["10"] },
    { "id": 11, "tasks": ["11.1", "12.1", "12.2", "13.1", "14.1", "14.2"] },
    { "id": 12, "tasks": ["11.2", "11.3", "12.3", "13.2", "14.3"] },
    { "id": 13, "tasks": ["15"] },
    { "id": 14, "tasks": ["16.1", "17.1", "17.3", "18.1", "21.1"] },
    { "id": 15, "tasks": ["16.2", "17.2", "18.2", "19.1", "20.1", "21.2"] },
    { "id": 16, "tasks": ["16.3", "16.4", "19.2", "20.2", "22.1"] },
    { "id": 17, "tasks": ["22.2"] },
    { "id": 18, "tasks": ["23"] },
    { "id": 19, "tasks": ["24.1", "25.1", "26.1", "27.1", "27.2"] },
    { "id": 20, "tasks": ["24.2", "25.2", "26.2", "27.3", "27.4", "28.1", "28.2"] },
    { "id": 21, "tasks": ["24.3", "25.3", "28.3"] },
    { "id": 22, "tasks": ["29.1"] },
    { "id": 23, "tasks": ["29.2"] },
    { "id": 24, "tasks": ["30"] },
    { "id": 25, "tasks": ["31.1", "32.1", "33"] },
    { "id": 26, "tasks": ["31.2", "32.2"] },
    { "id": 27, "tasks": ["31.3"] },
    { "id": 28, "tasks": ["34"] },
    { "id": 29, "tasks": ["37.1", "38.1"] },
    { "id": 30, "tasks": ["37.2", "38.2", "38.3", "38.4"] },
    { "id": 31, "tasks": ["37.3", "37.4", "37.5", "38.5", "40.1"] },
    { "id": 32, "tasks": ["37.6", "37.8", "38.6", "40.2"] },
    { "id": 33, "tasks": ["37.7", "37.9", "38.7", "40.3"] },
    { "id": 34, "tasks": ["37.10", "38.8"] },
    { "id": 35, "tasks": ["39"] },
    { "id": 36, "tasks": ["41.1"] },
    { "id": 37, "tasks": ["35.1"] },
    { "id": 38, "tasks": ["35.2", "35.3", "41.2"] },
    { "id": 39, "tasks": ["35.4"] },
    { "id": 40, "tasks": ["36"] }
  ]
}
```
