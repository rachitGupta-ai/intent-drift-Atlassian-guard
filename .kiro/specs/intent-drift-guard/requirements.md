# Requirements Document

## Introduction

Intent Drift Guard carries the IntentGuard idea ("score divergence from declared intent, then allow, ask, or block") from the Linux shell into the AI-native SDLC. It is an Atlassian Forge app (Node.js/TypeScript) for the Codegeist 2026 "Apps for Software Teams" category.

For a Jira work item, the app assembles a versioned, permission-aware Intent Contract from the Teamwork Graph (TWG): linked specs, acceptance criteria, parent epic, goals, owning team, dependencies, and prior decisions. When a human or an AI coding agent proposes or opens a change (a pull request, or a planned change submitted as a pre-flight check), the app computes a deterministic, renormalized multi-component Drift Score. An ordered decision chain then produces an ALLOW / ASK / BLOCK Verdict. ASK and BLOCK overrides need four-eyes approval. Every verdict and its rationale goes back to Jira and Confluence so the accountability record flows into the TWG.

The app has four surfaces: a Jira issue panel, a Rovo agent with reusable Rovo actions, a `rovo:mcp` module that external coding agents call before opening a PR, and a measurement dashboard. A reproducible evaluation harness and a seed script support judging and the demo.

Two decision-time extensions turn the Verdict from advice into an actionable control loop. A **Transition Gate** (a Jira workflow validator) stops a work item from moving to a protected status until its latest Verdict is ALLOW or an independent human has approved the override (Requirement 24). A **Path to ALLOW** analysis tells a human or an agent which changed paths, if removed, would make the Verdict less restrictive, so an agent can revise its plan and re-check it (Requirement 25). An optional governance-insights extension adds approval and agent-behavior indicators to the dashboard (Requirement 26).

Scope priorities for the Codegeist deadline (22 Dec 2026, 12:00 PST):
- **Core (MVP):** Requirements 1–19, 21–22, and 24–25.
- **Core, reduced if time runs short:** Requirement 20 (the evaluation harness may ship with a smaller dataset).
- **Optional, only after the core is verified:** Requirement 26.
- **Stretch:** Requirement 23. Stretch items are also labelled inline with "(Stretch)". Requirement 23 sits before Requirements 24–26 only because it was numbered first; it is not a prerequisite for them.

Platform constraints that shape these requirements:
- TWG API calls always run as the user (`asUser`).
- A missing TWG scope silently omits data instead of raising an error.
- An app can either call the TWG API or provide a `graph:connector`, not both. Write-back therefore targets Jira and Confluence, which the TWG indexes.
- An app can have at most one `rovo:mcp` module.

## Glossary

- **Drift_Guard_App**: The Forge app as a whole, including all modules, resolvers, storage, and UI.
- **Work_Item**: A Jira issue that a change is meant to implement.
- **Intent_Contract**: A versioned, immutable record of what a Work_Item authorizes. It holds intent sources, acceptance criteria, Declared_Areas, owning team, dependencies, goals, prior decisions, and a Context_Completeness report.
- **Intent_Contract_Builder**: The component that assembles Intent_Contracts from Jira, Confluence, and the TWG as the requesting user.
- **Intent_Source**: One item contributing to an Intent_Contract: the Work_Item description, a parent epic, a linked Confluence page, a goal, a linked work item, or a prior Decision_Record. Each is identified by an ARI or URL.
- **Acceptance_Criterion**: One discrete, testable statement of required behavior, extracted from the Work_Item or a linked Intent_Source.
- **Declared_Area**: A path glob or component name that the Intent_Contract authorizes the change to touch.
- **Context_Completeness**: A per-category report in the Intent_Contract stating, for each expected source category, whether data was retrieved, empty, or possibly omitted because of a missing scope or permission.
- **Partial_Context**: The state where at least one Context_Completeness category is marked possibly omitted.
- **Change_Set**: A normalized description of a code change: changed file paths, diff summary, commit messages, author identity, Authorship_Type, and an optional source PR reference. It comes from a Bitbucket pull request or from a Preflight_Request.
- **Authorship_Type**: One of HUMAN, AGENT, or MIXED, describing who authored a Change_Set.
- **Agent_Operator**: The human Atlassian account accountable for an AI agent that authors or submits a Change_Set.
- **Preflight_Request**: A Change_Set submitted through the MCP_Server or a Rovo_Action before a PR exists.
- **Drift_Scorer**: The component that computes Component_Scores and the Drift_Score for a (Intent_Contract, Change_Set) pair.
- **Component_Score**: A value in [0, 1] produced by one scoring component, or the marker EXCLUDED.
- **Scope_Mismatch_Component**: The component that measures how much of a Change_Set falls outside the Declared_Areas.
- **Criteria_Coverage_Component**: The LLM-backed component that measures how many Acceptance_Criteria the Change_Set fails to address.
- **Blast_Radius_Component**: The component that measures cross-team and cross-dependency impact using TWG ownership and dependency data.
- **Authorship_Risk_Adjuster**: The component that raises the Drift_Score of AGENT or MIXED Change_Sets that carry Agent_Risk_Markers. It only ever raises the score.
- **Agent_Risk_Marker**: A deterministic signal on an agent-authored Change_Set: changes to CI/CD configuration, dependency manifests, authentication or authorization code, secrets-like files, or test deletions.
- **Drift_Score**: The renormalized weighted sum of non-excluded Component_Scores after the Authorship_Risk_Adjuster runs. A value in [0, 1].
- **LLM_Provider**: The configured language-model backend, either Rovo or Forge LLM.
- **Drift_Configuration**: The versioned per-site configuration: component weights, ASK and BLOCK thresholds, Decision_Budget, Calibration_Minimum, and feature toggles.
- **Policy_Rule**: An admin-authored rule with a pattern over file paths or change attributes, an optional scope (project, Authorship_Type), and an action of DENY, REQUIRE_APPROVAL, or ALLOW.
- **Protected_Area**: An admin-defined set of path globs, or the Drift_Guard_App's own policy files and Intent_Contracts. A change touching one triggers the protected-area override.
- **Decision_Engine**: The component that applies the ordered decision chain to produce a Verdict.
- **Verdict**: The decision ALLOW, ASK, or BLOCK, with the Drift_Score, Component_Scores, matched rules, reason codes, and the Intent_Contract version used.
- **Decision_Budget**: The maximum wall-clock time allowed to produce a Verdict for one request. Default 20 seconds, configurable, and below the Forge invocation limit.
- **Calibration_Mode**: The state of a Jira project with fewer recorded Verdicts than the Calibration_Minimum (default 20).
- **Approval_Service**: The component that runs four-eyes approval for ASK and BLOCK overrides.
- **Approval_Request**: A pending request to override an ASK or BLOCK Verdict. It records the requester, the eligible approvers, and the status.
- **Decision_Record**: The persisted audit entry for each Verdict and each approval outcome.
- **Write_Back_Service**: The component that writes Decision_Records to Jira (issue property and comment) and to the Confluence Decision_Log.
- **Decision_Log**: A Confluence page per Jira project that lists Decision_Records in chronological order.
- **Explanation_Generator**: The component that produces a plain-language rationale for a Verdict.
- **Issue_Panel**: The Jira issue panel UI (UI Kit) that shows the Intent_Contract, Verdicts, and approval controls.
- **Rovo_Agent**: The "Intent Drift Guard" `rovo:agent` module.
- **Rovo_Action**: A reusable `action` module invocable by the Rovo_Agent and by other agents. The actions are get_intent_contract, score_change_drift, request_approval, and explain_verdict.
- **MCP_Server**: The single `rovo:mcp` module that exposes the Rovo_Actions as MCP tools to external coding agents.
- **Metrics_Dashboard**: The Jira global page or project page that shows governance metrics.
- **Evaluation_Harness**: The offline, reproducible benchmark that replays a seeded dataset of (Intent_Contract, Change_Set, expected Verdict) cases through the Drift_Scorer and Decision_Engine.
- **Seed_Script**: The script that populates a fresh Atlassian developer site with demo Jira, Confluence, and Bitbucket data.
- **Gate_Verdict**: The Verdict the Transition_Gate judges a Work_Item by: the latest Verdict whose Change_Set source is a pull request, or, when the Work_Item has no pull request Verdict, the latest Verdict of any source.
- **Gate_Decision**: The outcome PASS or FAIL that the Transition_Gate computes for one transition attempt from the Gate_Verdict, the Approval_Requests for that Verdict, and the Drift_Configuration.
- **Transition_Gate**: The `jira:workflowValidator` module that a Jira administrator adds to a workflow transition. It allows the transition only when the Gate_Decision is PASS.
- **Gate_Evaluation_Entry**: An append-only record of one Gate_Decision, kept separately from Decision_Records. It holds the Work_Item key, the transition identifier, the actor account ID, the Gate_Decision, the reason codes, and the timestamp.
- **Counterfactual_Analyzer**: The pure component that re-scores a Change_Set with some changed paths removed, to find which removals make the Verdict less restrictive.
- **Path_To_Allow**: The Counterfactual_Analyzer's result for an ASK or BLOCK Verdict: up to three alternatives, each a minimal set of changed paths to remove with the resulting Drift_Score and action, or the marker NO_PATH_TO_ALLOW.
- **Governance_Insight**: A deterministic indicator computed over Decision_Records and shown on the Metrics_Dashboard: rapid approvals (approvals decided less than 60 seconds after the Approval_Request was created), approver concentration (the share of approvals made by the most frequent approver, flagged at 5 or more approvals and a share of at least 60 percent), and repeat drifters (Agent_Operators with at least 3 ASK or BLOCK Verdicts on AGENT-authored Change_Sets in the selected time range).

## Requirements

### Requirement 1: Intent Contract Assembly

**User Story:** As a developer or AI agent working a Jira work item, I want the app to assemble everything the work item authorizes from the Teamwork Graph, so that changes are judged against real, connected intent instead of a single ticket description.

#### Acceptance Criteria

1. WHEN an Intent_Contract is requested for a Work_Item, THE Intent_Contract_Builder SHALL retrieve the Work_Item summary, description, parent epic, linked Confluence pages, linked work items, contributing goals, and owning team.
2. THE Intent_Contract_Builder SHALL perform every Teamwork Graph, Jira, and Confluence read for Intent_Contract assembly as the requesting user.
3. WHEN Intent_Sources are retrieved, THE Intent_Contract_Builder SHALL record each Intent_Source with its ARI or URL, its source category, and its retrieval timestamp.
4. WHEN Intent_Sources contain acceptance-criteria content, THE Intent_Contract_Builder SHALL extract that content into a list of discrete Acceptance_Criteria, each linked to its originating Intent_Source.
5. WHEN Intent_Sources reference file paths, repository components, or service names, THE Intent_Contract_Builder SHALL derive Declared_Areas from those references.
6. WHEN prior Decision_Records exist for the Work_Item or its parent epic, THE Intent_Contract_Builder SHALL include references to those Decision_Records in the Intent_Contract.
7. IF the Work_Item has no description, no acceptance criteria, and no linked Intent_Sources, THEN THE Intent_Contract_Builder SHALL produce an Intent_Contract marked as INSUFFICIENT_INTENT.
8. WHEN the Teamwork Graph does not expose a curated query for a required relationship, THE Intent_Contract_Builder SHALL retrieve that relationship through a registered persisted query identified by a query key.

### Requirement 2: Intent Contract Versioning and Immutability

**User Story:** As an engineering lead, I want intent contracts to be versioned and tamper-resistant, so that every verdict can be traced to the exact intent that was in force and agents cannot rewrite their own mandate.

#### Acceptance Criteria

1. WHEN an Intent_Contract is assembled, THE Intent_Contract_Builder SHALL assign a monotonically increasing version number per Work_Item and a content hash computed over the canonicalized contract content.
2. THE Drift_Guard_App SHALL store each Intent_Contract version as immutable.
3. WHEN the assembled content of an Intent_Contract is identical to the latest stored version, THE Intent_Contract_Builder SHALL return the latest stored version without creating a new version.
4. WHEN a human user with edit permission on the Work_Item refreshes or amends an Intent_Contract, THE Intent_Contract_Builder SHALL create a new version that records the amending user.
5. IF a request to create, amend, or delete an Intent_Contract originates from the Rovo_Agent, a Rovo_Action, or the MCP_Server, THEN THE Drift_Guard_App SHALL reject the request and write a Decision_Record with reason code AGENT_CONTRACT_MUTATION_REJECTED.
6. FOR ALL Intent_Contracts, serializing then deserializing the contract SHALL produce an equivalent contract with an identical content hash (round-trip property).

### Requirement 3: Partial Context Detection

**User Story:** As a reviewer, I want to know when the intent contract may be missing data because of scopes or permissions, so that I do not mistake silence for absence.

#### Acceptance Criteria

1. THE Intent_Contract_Builder SHALL include a Context_Completeness report covering, at minimum, these categories: work item, parent epic, Confluence pages, linked work items, goals, team ownership, and dependencies.
2. WHEN the Drift_Guard_App lacks the Teamwork Graph scope required for a category, THE Intent_Contract_Builder SHALL mark that category as POSSIBLY_OMITTED with reason MISSING_SCOPE.
3. WHEN a Jira or Confluence reference is present but the requesting user cannot read the referenced object, THE Intent_Contract_Builder SHALL mark the category as POSSIBLY_OMITTED with reason NO_PERMISSION and exclude the object content.
4. WHILE an Intent_Contract is in Partial_Context state, THE Issue_Panel, the Rovo_Agent, and the MCP_Server SHALL display or return a partial-context warning that lists the affected categories.
5. WHILE an Intent_Contract is in Partial_Context state, THE Decision_Engine SHALL record reason code PARTIAL_CONTEXT on every Verdict computed against that Intent_Contract.

### Requirement 4: Change Set Ingestion

**User Story:** As a developer, I want my pull request or planned change converted into a uniform change description, so that the same scoring applies whether the change comes from Bitbucket or from an agent's pre-flight call.

#### Acceptance Criteria

1. WHEN a Bitbucket pull request linked to a Work_Item is opened or updated, THE Drift_Guard_App SHALL build a Change_Set containing changed file paths, a diff summary, commit messages, author identity, and the pull request reference.
2. WHEN a Preflight_Request is received, THE Drift_Guard_App SHALL build a Change_Set from the submitted planned file paths, change summary, Authorship_Type, and Agent_Operator.
3. THE Drift_Guard_App SHALL classify each Change_Set's Authorship_Type as HUMAN, AGENT, or MIXED, using commit trailers, author accounts registered as agents in Drift_Configuration, and the Preflight_Request source.
4. IF a Change_Set has Authorship_Type AGENT or MIXED and no Agent_Operator can be resolved, THEN THE Drift_Guard_App SHALL record the Agent_Operator as UNRESOLVED.
5. IF a Change_Set references no Work_Item, THEN THE Drift_Guard_App SHALL produce a Verdict of ASK with reason code NO_LINKED_INTENT.
6. FOR ALL Change_Sets, normalizing an already-normalized Change_Set SHALL produce an identical Change_Set (idempotence property).

### Requirement 5: Scope Mismatch Component

**User Story:** As a tech lead, I want to see when a change touches files outside the areas its work item authorizes, so that scope creep and off-intent edits are caught early.

#### Acceptance Criteria

1. WHEN a Change_Set and an Intent_Contract with at least one Declared_Area are scored, THE Scope_Mismatch_Component SHALL compute the Component_Score as the fraction of changed file paths that match no Declared_Area.
2. IF the Intent_Contract has no Declared_Areas, THEN THE Scope_Mismatch_Component SHALL return EXCLUDED.
3. THE Scope_Mismatch_Component SHALL return a list of the changed file paths that match no Declared_Area.
4. FOR ALL Change_Sets, the Scope_Mismatch_Component score SHALL be independent of the order of changed file paths (confluence property).
5. FOR ALL Change_Sets whose changed file paths all match a Declared_Area, THE Scope_Mismatch_Component SHALL return 0.

### Requirement 6: Acceptance Criteria Coverage Component

**User Story:** As a reviewer, I want an assessment of whether a change addresses the acceptance criteria, so that I can catch gaps between what was asked and what was built.

#### Acceptance Criteria

1. WHEN a Change_Set is scored against an Intent_Contract with at least one Acceptance_Criterion, THE Criteria_Coverage_Component SHALL request from the LLM_Provider a per-criterion assessment of ADDRESSED, PARTIAL, or NOT_ADDRESSED.
2. WHEN per-criterion assessments are returned, THE Criteria_Coverage_Component SHALL compute the Component_Score as the weighted fraction of Acceptance_Criteria not addressed, with ADDRESSED = 0, PARTIAL = 0.5, and NOT_ADDRESSED = 1.
3. IF the LLM_Provider response is malformed, missing a criterion, or out of schema, THEN THE Criteria_Coverage_Component SHALL return EXCLUDED with reason code LLM_INVALID_RESPONSE.
4. IF the LLM_Provider does not respond within the component time allotment derived from the Decision_Budget, THEN THE Criteria_Coverage_Component SHALL return EXCLUDED with reason code LLM_TIMEOUT.
5. WHERE the LLM_Provider is disabled in Drift_Configuration, THE Criteria_Coverage_Component SHALL return EXCLUDED with reason code LLM_DISABLED.
6. WHEN an assessment is computed, THE Criteria_Coverage_Component SHALL cache the assessment keyed by Intent_Contract content hash and Change_Set hash, and SHALL reuse the cached assessment for identical inputs.
7. THE Criteria_Coverage_Component SHALL send to the LLM_Provider only the Acceptance_Criteria text, the diff summary, and file paths, after secrets-like values are redacted.

### Requirement 7: Cross-Team Blast Radius Component

**User Story:** As an engineering manager, I want to know when a change reaches into areas owned by other teams or dependent work, so that impacted teams are involved before merge.

#### Acceptance Criteria

1. WHEN a Change_Set is scored, THE Blast_Radius_Component SHALL resolve, through the Teamwork Graph as the requesting user, the owning teams of the changed areas and the work items and services that depend on the Work_Item.
2. WHEN ownership data is resolved, THE Blast_Radius_Component SHALL compute the Component_Score from the number of distinct non-owning teams touched and the number of dependent work items affected, using a monotonic saturating function defined in Drift_Configuration.
3. THE Blast_Radius_Component SHALL return the list of impacted teams and dependent work items with their ARIs.
4. IF the ownership and dependency categories are both POSSIBLY_OMITTED or unavailable, THEN THE Blast_Radius_Component SHALL return EXCLUDED with reason code BLAST_RADIUS_UNAVAILABLE.
5. FOR ALL pairs of Change_Sets where the impacted team set of one is a superset of the other's, THE Blast_Radius_Component score of the superset SHALL be greater than or equal to the score of the subset (metamorphic property).

### Requirement 8: Composite Drift Score

**User Story:** As a platform engineer, I want a single, reproducible drift score with a visible breakdown, so that verdicts are explainable and stable.

#### Acceptance Criteria

1. WHEN Component_Scores are available, THE Drift_Scorer SHALL compute the Drift_Score as the weighted sum of non-excluded Component_Scores divided by the sum of their weights.
2. IF all Component_Scores are EXCLUDED, THEN THE Drift_Scorer SHALL mark the Drift_Score as UNAVAILABLE.
3. WHEN a Change_Set has Authorship_Type AGENT or MIXED and carries at least one Agent_Risk_Marker, THE Authorship_Risk_Adjuster SHALL raise the Drift_Score by the configured uplift per marker, capped at 1.0.
4. FOR ALL Change_Sets, THE Authorship_Risk_Adjuster SHALL produce a Drift_Score greater than or equal to the pre-adjustment Drift_Score (invariant property).
5. FOR ALL identical Component_Scores and Drift_Configuration inputs, THE Drift_Scorer SHALL produce an identical Drift_Score (determinism property).
6. FOR ALL Drift_Score computations, THE Drift_Scorer SHALL produce a value within [0, 1] (invariant property).
7. THE Drift_Scorer SHALL use no wall-clock time, randomness, or iteration-order-dependent structures when computing the Drift_Score from Component_Scores.
8. WHERE a scoring component is disabled through Drift_Configuration for ablation, THE Drift_Scorer SHALL treat that component as EXCLUDED and renormalize the remaining weights.

### Requirement 9: Drift Configuration and Policy Management

**User Story:** As a Jira admin, I want to configure weights, thresholds, protected areas, and policy rules safely, so that governance matches my organization without risking a broken configuration.

#### Acceptance Criteria

1. THE Drift_Guard_App SHALL provide an admin page where Jira site administrators edit Drift_Configuration, Policy_Rules, Protected_Areas, and registered agent accounts.
2. WHEN a Drift_Configuration update is submitted, THE Drift_Guard_App SHALL validate that every weight is non-negative, at least one weight is positive, and 0 ≤ ASK threshold < BLOCK threshold ≤ 1.
3. IF a submitted Drift_Configuration or Policy_Rule fails validation, THEN THE Drift_Guard_App SHALL reject the update, return the validation errors, and retain the last valid version.
4. WHEN a valid update is saved, THE Drift_Guard_App SHALL assign a new configuration version and record the editing administrator.
5. THE Decision_Engine SHALL record the Drift_Configuration version on every Verdict.
6. WHEN the Drift_Guard_App is installed, THE Drift_Guard_App SHALL initialize a default Drift_Configuration with ASK threshold 0.4, BLOCK threshold 0.75, Calibration_Minimum 20, and Decision_Budget 20 seconds.

### Requirement 10: Ordered Decision Chain

**User Story:** As a security-minded engineering lead, I want hard rules to always beat soft scores, so that a low AI score can never wave through a protected or denied change.

#### Acceptance Criteria

1. THE Decision_Engine SHALL evaluate rules in this order: protected-area override, Policy_Rule DENY, blast-radius floor, threshold map, Calibration_Mode clamp, agent containment, Policy_Rule REQUIRE_APPROVAL floor, final action floor.
2. WHEN a Change_Set touches a Protected_Area, THE Decision_Engine SHALL produce a BLOCK Verdict with reason code PROTECTED_AREA.
3. WHEN a Policy_Rule with action DENY matches a Change_Set, THE Decision_Engine SHALL produce a BLOCK Verdict that names the matched Policy_Rule.
4. WHEN the Blast_Radius_Component reports at least the configured number of impacted non-owning teams, THE Decision_Engine SHALL set the action floor to ASK.
5. WHEN the Drift_Score is available, THE Decision_Engine SHALL map a Drift_Score below the ASK threshold to ALLOW, a Drift_Score at or above the ASK threshold and below the BLOCK threshold to ASK, and a Drift_Score at or above the BLOCK threshold to BLOCK.
6. WHILE a Jira project is in Calibration_Mode, THE Decision_Engine SHALL downgrade a threshold-derived BLOCK to ASK with reason code CALIBRATION_CLAMP, leaving BLOCK Verdicts from the protected-area override and Policy_Rule DENY unchanged.
7. WHEN a Change_Set has Authorship_Type AGENT or MIXED and the Agent_Operator is UNRESOLVED, THE Decision_Engine SHALL raise an ALLOW Verdict to ASK with reason code AGENT_CONTAINMENT.
8. WHEN a Policy_Rule with action REQUIRE_APPROVAL matches a Change_Set, THE Decision_Engine SHALL raise an ALLOW Verdict to ASK.
9. FOR ALL Verdicts, each rule after the threshold map other than the Calibration_Mode clamp SHALL produce a Verdict at least as restrictive as its input, under the ordering ALLOW < ASK < BLOCK (monotonicity property).
10. FOR ALL Verdicts produced by the protected-area override or Policy_Rule DENY, the final Verdict SHALL be BLOCK (invariant property).

### Requirement 11: Fail-Safe Behavior

**User Story:** As an engineering lead, I want the guard to fail safe, so that an outage or timeout never silently approves a change.

#### Acceptance Criteria

1. IF the Verdict cannot be produced within the Decision_Budget, THEN THE Decision_Engine SHALL produce an ASK Verdict with reason code DECISION_TIMEOUT.
2. IF an unhandled error occurs while producing a Verdict, THEN THE Decision_Engine SHALL produce an ASK Verdict with reason code ENGINE_ERROR and record the error category without stack traces or payload content.
3. IF the Drift_Score is UNAVAILABLE and no hard rule applies, THEN THE Decision_Engine SHALL produce an ASK Verdict with reason code SCORE_UNAVAILABLE.
4. IF the Intent_Contract is marked INSUFFICIENT_INTENT, THEN THE Decision_Engine SHALL produce an ASK Verdict with reason code INSUFFICIENT_INTENT.
5. FOR ALL failure paths in Verdict production, the resulting Verdict SHALL be ASK or BLOCK (invariant property).

### Requirement 12: Four-Eyes Approval

**User Story:** As a team lead accountable for a codebase, I want overrides of ASK and BLOCK verdicts to require an independent human approver, ideally from an impacted team, so that accountability stays with humans in governed agent loops.

#### Acceptance Criteria

1. WHEN a user requests an override of an ASK or BLOCK Verdict, THE Approval_Service SHALL create an Approval_Request that records the requester, the Verdict, and a justification of at least 20 characters.
2. WHEN an Approval_Request is created, THE Approval_Service SHALL compute eligible approvers as members of the Work_Item's owning team and of impacted teams, resolved through the Teamwork Graph, excluding the Change_Set author and the Agent_Operator.
3. IF the approving user is the Change_Set author, the Agent_Operator, or the requester, THEN THE Approval_Service SHALL reject the approval with reason code SELF_APPROVAL_REJECTED.
4. IF an approval is submitted by the Rovo_Agent, a Rovo_Action, or the MCP_Server rather than a human user interaction, THEN THE Approval_Service SHALL reject the approval with reason code AGENT_APPROVAL_REJECTED.
5. WHERE the original Verdict is BLOCK, THE Approval_Service SHALL require approval from a member of the owning team or a Jira project administrator.
6. IF the original Verdict was produced by the protected-area override, THEN THE Approval_Service SHALL require approval from a Jira project administrator.
7. WHEN an Approval_Request is approved or rejected, THE Approval_Service SHALL write a Decision_Record with the approver, the outcome, and the timestamp.
8. IF an Approval_Request receives no decision within the configured approval expiry, THEN THE Approval_Service SHALL mark the Approval_Request EXPIRED and keep the original Verdict.
9. IF no eligible approver can be resolved, THEN THE Approval_Service SHALL route the Approval_Request to the Jira project administrators.

### Requirement 13: Write-Back to Systems of Record

**User Story:** As an engineering leader, I want every verdict and approval captured in Jira and Confluence, so that agent activity flows back into the Teamwork Graph and context compounds over time.

#### Acceptance Criteria

1. WHEN a Verdict or approval outcome is recorded, THE Write_Back_Service SHALL store a Decision_Record summary in a Jira issue property on the Work_Item.
2. WHEN a Verdict is ASK or BLOCK, or an approval outcome is recorded, THE Write_Back_Service SHALL add a Jira comment on the Work_Item containing the Verdict, Drift_Score, top contributing components, and a link to the Issue_Panel.
3. WHEN a Decision_Record is written, THE Write_Back_Service SHALL append an entry to the Decision_Log page of the Work_Item's Jira project.
4. IF the Decision_Log page does not exist in the configured Confluence space, THEN THE Write_Back_Service SHALL create the page.
5. IF a write-back to Jira or Confluence fails, THEN THE Write_Back_Service SHALL keep the Decision_Record in app storage, retry with exponential backoff up to 5 attempts, and mark the Decision_Record WRITE_BACK_PENDING until a retry succeeds.
6. WHEN the same Decision_Record is written back more than once, THE Write_Back_Service SHALL produce exactly one Jira comment and one Decision_Log entry for that Decision_Record (idempotence property).
7. THE Drift_Guard_App SHALL write Decision_Records to Jira and Confluence, and SHALL leave out any `graph:connector` module, so that the app stays compatible with its Teamwork Graph API use.

### Requirement 14: Verdict Explanations

**User Story:** As a developer who receives an ASK or BLOCK, I want a plain-language explanation that points to the specific intent and files involved, so that I can fix the drift or justify an override.

#### Acceptance Criteria

1. WHEN a Verdict is produced, THE Explanation_Generator SHALL produce a deterministic, template-based explanation naming the Verdict, the deciding rule, the top contributing Component_Scores, out-of-scope file paths, unaddressed Acceptance_Criteria, and impacted teams.
2. WHERE the LLM_Provider is enabled, THE Explanation_Generator SHALL produce an additional natural-language summary grounded only in the Verdict fields and Intent_Contract content.
3. IF the LLM_Provider summary fails or times out, THEN THE Explanation_Generator SHALL return the template-based explanation alone.
4. THE Explanation_Generator SHALL cite each referenced Intent_Source by title and link.

### Requirement 15: Jira Issue Panel

**User Story:** As a Jira user, I want a panel on the work item showing the intent contract, the latest verdicts, and approval actions, so that governance is visible where the work lives.

#### Acceptance Criteria

1. WHEN a user opens a Work_Item, THE Issue_Panel SHALL display the latest Intent_Contract version, its Intent_Sources, Acceptance_Criteria, Declared_Areas, and the Context_Completeness report.
2. WHEN Verdicts exist for the Work_Item, THE Issue_Panel SHALL display each Verdict with its Drift_Score, Component_Score breakdown, reason codes, explanation, Authorship_Type, and approval status.
3. WHEN an eligible approver views an ASK or BLOCK Verdict with a pending Approval_Request, THE Issue_Panel SHALL display approve and reject controls.
4. WHEN a user with edit permission on the Work_Item selects refresh, THE Issue_Panel SHALL request a new Intent_Contract assembly.
5. THE Issue_Panel SHALL be built with Forge UI Kit components and SHALL present Verdict states with text labels in addition to color.
6. WHEN the Issue_Panel loads data, THE Issue_Panel SHALL show only data the viewing user is permitted to read.

### Requirement 16: Rovo Agent and Reusable Actions

**User Story:** As a team member using Rovo, I want an Intent Drift Guard agent and reusable actions, so that I and other agents can check intent, score changes, and request approvals conversationally.

#### Acceptance Criteria

1. THE Drift_Guard_App SHALL declare a `rovo:agent` module named "Intent Drift Guard" whose prompt instructs it to ground answers in Intent_Contracts and Verdicts returned by its actions.
2. THE Drift_Guard_App SHALL declare Rovo_Action modules get_intent_contract, score_change_drift, request_approval, and explain_verdict, each with a typed input schema.
3. WHEN get_intent_contract is invoked with a Work_Item key, THE Rovo_Action SHALL return the latest Intent_Contract and its Context_Completeness report.
4. WHEN score_change_drift is invoked with a Work_Item key and a Change_Set description, THE Rovo_Action SHALL return the Verdict, Drift_Score, Component_Scores, and reason codes.
5. WHEN request_approval is invoked, THE Rovo_Action SHALL create an Approval_Request and return the eligible approvers.
6. WHEN explain_verdict is invoked with a Verdict identifier, THE Rovo_Action SHALL return the explanation produced by the Explanation_Generator.
7. IF a Rovo_Action receives input that fails its schema, THEN THE Rovo_Action SHALL return an error that names the invalid fields.
8. THE Rovo_Actions SHALL provide no operation that creates, amends, or deletes Intent_Contracts, or that approves an Approval_Request.

### Requirement 17: MCP Pre-Flight for External Coding Agents

**User Story:** As a developer using an external coding agent (Kiro, Cursor, Claude Code), I want the agent to check its planned change against intent before opening a PR, so that drift is caught at planning time, like IntentGuard's shell pre-exec hook.

#### Acceptance Criteria

1. THE Drift_Guard_App SHALL declare exactly one `rovo:mcp` module that exposes get_intent_contract, score_change_drift, request_approval, and explain_verdict as MCP tools.
2. WHEN score_change_drift is invoked through the MCP_Server, THE Drift_Guard_App SHALL treat the input as a Preflight_Request with Authorship_Type AGENT and the authenticated user as the Agent_Operator.
3. WHEN a pre-flight Verdict is produced, THE MCP_Server SHALL return the Verdict, the out-of-scope file paths, the unaddressed Acceptance_Criteria, and a list of corrective suggestions derived from the explanation.
4. WHEN a pre-flight Verdict is produced, THE Drift_Guard_App SHALL write a Decision_Record marked PREFLIGHT.
5. WHEN a later Bitbucket pull request for the same Work_Item is scored, THE Drift_Guard_App SHALL link the resulting Decision_Record to prior PREFLIGHT Decision_Records for that Work_Item.
6. THE MCP_Server SHALL execute every tool call under the authenticated user's permissions.
7. THE Drift_Guard_App documentation SHALL include a sample MCP client configuration and a sample agent instruction that tells the agent to call score_change_drift before opening a pull request.

### Requirement 18: Audit Trail

**User Story:** As a compliance reviewer, I want a complete, queryable audit trail of verdicts, approvals, and rejected agent mutations, so that governance decisions can be defended.

#### Acceptance Criteria

1. THE Drift_Guard_App SHALL persist a Decision_Record for every Verdict, Approval_Request outcome, rejected agent mutation, and Drift_Configuration change.
2. THE Drift_Guard_App SHALL include in each Verdict Decision_Record the Intent_Contract version and hash, the Change_Set hash, the Drift_Configuration version, the Component_Scores, the reason codes, the Verdict, the actor, the Authorship_Type, and the timestamp.
3. THE Drift_Guard_App SHALL store Decision_Records as append-only, with no update or delete operation exposed.
4. WHEN a user queries Decision_Records for a Work_Item or Jira project, THE Drift_Guard_App SHALL return only the Decision_Records for Work_Items the user can read.
5. FOR ALL stored Verdict Decision_Records, recomputing the Drift_Score from the recorded Component_Scores and Drift_Configuration version SHALL reproduce the recorded Drift_Score and deterministic Verdict (replay property).

### Requirement 19: Measurement Dashboard

**User Story:** As an engineering leader following the AI SDLC playbook, I want governance metrics, so that I can measure whether AI-assisted delivery stays aligned with intent.

#### Acceptance Criteria

1. THE Metrics_Dashboard SHALL display, per Jira project and selectable time range, the drift rate, the ALLOW/ASK/BLOCK rates, the median approval latency, and the override rate.
2. THE Metrics_Dashboard SHALL display drift rate and BLOCK rate split by Authorship_Type.
3. THE Metrics_Dashboard SHALL display the count of PREFLIGHT Verdicts that were ASK or BLOCK and whose later pull request Verdict for the same Work_Item was ALLOW, labelled as drift caught before review.
4. THE Metrics_Dashboard SHALL display the share of Verdicts computed under Partial_Context.
5. WHEN the Metrics_Dashboard computes metrics, THE Metrics_Dashboard SHALL compute them only from Decision_Records the viewing user can read.
6. FOR ALL metric computations, the ALLOW, ASK, and BLOCK counts SHALL sum to the total Verdict count for the selected scope (invariant property).

### Requirement 20: Reproducible Evaluation Harness

**User Story:** As the submitter, I want a reproducible benchmark with baselines and ablations, so that judges can verify the scoring is non-trivial and not a hardcoded demo path.

#### Acceptance Criteria

1. THE Evaluation_Harness SHALL load a versioned seeded dataset of at least 100 cases, each with an Intent_Contract, a Change_Set, a ground-truth label of ALIGNED or DRIFTED, and a drift category.
2. WHEN the Evaluation_Harness runs, THE Evaluation_Harness SHALL report precision, recall, F1, and false-positive rate for the Drift_Guard_App and for at least two baselines: a scope-only path check and a keyword-overlap check.
3. WHEN the Evaluation_Harness runs in ablation mode, THE Evaluation_Harness SHALL report the same metrics with each scoring component disabled in turn and with the Authorship_Risk_Adjuster disabled.
4. WHERE the LLM_Provider is unavailable during evaluation, THE Evaluation_Harness SHALL use recorded deterministic LLM fixtures for the Criteria_Coverage_Component.
5. FOR ALL runs with the same dataset version, seed, fixtures, and Drift_Configuration, THE Evaluation_Harness SHALL produce identical results (determinism property).
6. THE Evaluation_Harness SHALL run locally through a single npm script without a deployed Forge environment.

### Requirement 21: Demo Data and Judge Installation

**User Story:** As a Codegeist judge, I want to install the app and see it work on a fresh site within minutes, so that I can evaluate it without bespoke setup.

#### Acceptance Criteria

1. THE Seed_Script SHALL create, on a fresh Atlassian developer site, a demo Jira project with at least 5 Work_Items, linked Confluence spec pages, a goal, two teams with members, and work item dependencies.
2. THE Seed_Script SHALL cover at least these demo scenarios: an aligned human change (ALLOW), an agent change with scope creep (ASK), an agent change touching a Protected_Area (BLOCK), a cross-team change requiring four-eyes approval, and a Partial_Context contract.
3. WHEN the Seed_Script is run more than once against the same site, THE Seed_Script SHALL leave exactly one copy of each demo object (idempotence property).
4. THE Drift_Guard_App repository SHALL include an installation link, setup instructions listing required scopes and admin steps (including enabling external MCP access), and a scripted walkthrough of the demo scenarios.
5. IF Bitbucket is unavailable on the judging site, THEN THE Seed_Script SHALL provide equivalent Preflight_Request fixtures so that every demo scenario can be exercised through the Rovo_Agent or the MCP_Server.

### Requirement 22: Security, Privacy, and Platform Constraints

**User Story:** As a site administrator, I want the app to respect permissions, minimize data exposure, and stay within Forge limits, so that it is safe to install.

#### Acceptance Criteria

1. THE Drift_Guard_App SHALL call the Teamwork Graph API only through `asUser` on the backend or `requestTeamworkGraph` from the frontend bridge.
2. THE Drift_Guard_App SHALL request only the scopes listed in the installation documentation, each mapped to a requirement that uses it.
3. THE Drift_Guard_App SHALL persist only Drift_Guard_App data, Intent_Contract versions, Change_Set metadata, and Decision_Records in Forge storage, and SHALL leave raw diff content out of persistence.
4. WHEN the Drift_Guard_App writes logs, THE Drift_Guard_App SHALL omit tokens, secrets-like values, diff content, and email addresses, and SHALL identify users by account ID.
5. WHEN text is sent to the LLM_Provider, THE Drift_Guard_App SHALL redact values that match configured secret patterns (API keys, private keys, passwords, connection strings).
6. THE Drift_Guard_App SHALL complete each synchronous resolver or action invocation within the Decision_Budget, and SHALL run write-back retries and Decision_Log updates asynchronously.
7. THE Drift_Guard_App SHALL include Jest unit tests for every component and fast-check property-based tests for every property stated in these requirements.

### Requirement 23: Stretch Goals (Stretch)

**User Story:** As the submitter, I want clearly separated stretch goals, so that core scope ships by the deadline and extras add bonus-prize value only if time allows.

#### Acceptance Criteria

1. WHERE GitHub support is enabled (Stretch), THE Drift_Guard_App SHALL build Change_Sets from GitHub pull requests linked to Work_Items through Jira development information.
2. WHERE the Bitbucket merge check is enabled (Stretch), THE Drift_Guard_App SHALL report a failing merge check for a pull request whose latest Verdict is BLOCK, or ASK without an approved Approval_Request.
3. WHERE Marketplace publishing is pursued (Stretch), THE Drift_Guard_App SHALL meet Atlassian Marketplace listing requirements, including a privacy policy and a data-handling statement.
4. WHERE intent-drift trend tracking is enabled (Stretch), THE Metrics_Dashboard SHALL display, per Work_Item, the Drift_Score trend across successive Change_Sets.
5. WHERE learned per-team baselines are enabled (Stretch), THE Drift_Scorer SHALL add a Behavioral_Deviation component that measures distance from a team's historical ALLOW change profile, learned only from Change_Sets with final Verdict ALLOW.

### Requirement 24: Workflow Transition Gate

**User Story:** As an engineering lead, I want a Jira transition to be blocked until the latest Verdict is ALLOW or an independent human has approved the override, so that governance is enforced where work moves and not only advised in a comment.

#### Acceptance Criteria

1. THE Drift_Guard_App SHALL declare a Transition_Gate that a Jira administrator can add to a transition of a company-managed workflow.
2. WHEN a transition that carries the Transition_Gate is attempted on a Work_Item, THE Transition_Gate SHALL compute a Gate_Decision from the Gate_Verdict, the Approval_Requests for that Verdict, and the Drift_Configuration, and SHALL allow the transition only when the Gate_Decision is PASS.
3. WHEN the Gate_Verdict is ALLOW, THE Transition_Gate SHALL return PASS.
4. WHEN the Gate_Verdict is ASK or BLOCK and an Approval_Request for that Verdict has status APPROVED, THE Transition_Gate SHALL return PASS.
5. WHEN the Gate_Verdict is ASK or BLOCK and no Approval_Request for that Verdict has status APPROVED, THE Transition_Gate SHALL return FAIL with an error message that names the Verdict action, its reason codes, and the Issue_Panel as the place to request approval.
6. IF no Verdict exists for the Work_Item, THEN THE Transition_Gate SHALL return the outcome set by the gateUnscoredPolicy field of the Drift_Configuration, with reason code GATE_NO_VERDICT, and the default policy SHALL be FAIL.
7. WHILE the gateStaleVerdictCheck field of the Drift_Configuration is enabled, WHEN the latest stored Intent_Contract version for the Work_Item is higher than the contract version recorded on the Gate_Verdict, THE Transition_Gate SHALL return FAIL with reason code GATE_STALE_VERDICT.
8. IF an unhandled error occurs or the stored state cannot be read while the Transition_Gate computes a Gate_Decision, THEN THE Transition_Gate SHALL return FAIL with reason code GATE_UNAVAILABLE.
9. THE Transition_Gate SHALL read only the stored Decision_Records, Approval_Requests, Intent_Contract versions, and Drift_Configuration, and SHALL leave the LLM_Provider, the Teamwork Graph API, and the Criteria_Coverage_Component uncalled.
10. THE Transition_Gate SHALL provide no operation that creates or changes a Verdict, an Approval_Request, an Intent_Contract, or the Drift_Configuration.
11. FOR ALL Work_Items that have a Gate_Verdict, THE Transition_Gate SHALL return PASS only when the Gate_Verdict is ALLOW or an Approval_Request for the Gate_Verdict has status APPROVED (invariant property).
12. WHEN the Transition_Gate computes a Gate_Decision, THE Drift_Guard_App SHALL append a Gate_Evaluation_Entry and SHALL add no Jira comment.
13. IF appending a Gate_Evaluation_Entry fails, THEN THE Transition_Gate SHALL return the Gate_Decision it computed, unchanged.
14. THE Metrics_Dashboard SHALL display, per Jira project and selectable time range, the number of Gate_Decisions that were FAIL, counted only from Work_Items the viewing user can read.
15. IF a submitted Drift_Configuration has a gateUnscoredPolicy other than PASS or FAIL, or a gateStaleVerdictCheck that is not a boolean, THEN THE Drift_Guard_App SHALL reject the submission and retain the last valid version.
16. THE Drift_Guard_App documentation SHALL describe how a Jira administrator adds the Transition_Gate to a workflow transition, and the demo walkthrough SHALL include a scenario in which a BLOCK Verdict stops a transition and an independent approval then allows it.

### Requirement 25: Path-to-ALLOW Counterfactuals

**User Story:** As a developer or an AI coding agent that received an ASK or BLOCK Verdict, I want to know which changed paths, if removed, would make the Verdict less restrictive, so that I can revise the change and re-check it instead of guessing.

#### Acceptance Criteria

1. WHEN a Verdict is ASK or BLOCK, THE Counterfactual_Analyzer SHALL compute a Path_To_Allow from the Change_Set, the Intent_Contract, and the component inputs recorded for that Verdict.
2. THE Counterfactual_Analyzer SHALL vary only the set of changed paths, and SHALL leave the Intent_Contract, the Drift_Configuration, the Policy_Rules, the Protected_Areas, and the Authorship_Type unchanged.
3. THE Counterfactual_Analyzer SHALL be a pure function that performs no I/O and leaves the LLM_Provider, the Teamwork Graph API, and the spend guard uncalled.
4. WHEN the Counterfactual_Analyzer evaluates a candidate set of removed paths, THE Counterfactual_Analyzer SHALL recompute the Scope_Mismatch_Component, the Agent_Risk_Markers, the Protected_Area hit, and the Policy_Rule matches from the remaining changed paths.
5. WHEN the Counterfactual_Analyzer evaluates a candidate set of removed paths, THE Counterfactual_Analyzer SHALL hold the Criteria_Coverage_Component and the Blast_Radius_Component at their recorded values and SHALL name those held components in its result.
6. WHEN the Counterfactual_Analyzer evaluates a candidate set of removed paths, THE Counterfactual_Analyzer SHALL apply the ordered decision chain of Requirement 10 to the recomputed inputs.
7. THE Counterfactual_Analyzer SHALL draw candidate paths only from changed paths that are outside the Declared_Areas, that hit a Protected_Area or a DENY Policy_Rule, or that carry an Agent_Risk_Marker, and SHALL search removal sets of at most 3 paths drawn from at most 12 candidate paths in lexicographic order.
8. WHEN at least one candidate removal set produces an action less restrictive than the original Verdict, THE Counterfactual_Analyzer SHALL return up to 3 alternatives, each holding the removed paths, the resulting Drift_Score, the resulting action, and whether the action is ALLOW, ordered by fewest removed paths, then lowest resulting Drift_Score, then removed paths in lexicographic order.
9. IF no candidate removal set within the search bound produces an action less restrictive than the original Verdict, THEN THE Counterfactual_Analyzer SHALL return NO_PATH_TO_ALLOW with the deciding rule and reason codes of the original Verdict.
10. IF the reason codes of the original Verdict include DECISION_TIMEOUT, ENGINE_ERROR, INSUFFICIENT_INTENT, NO_LINKED_INTENT, or SCORE_UNAVAILABLE, THEN THE Counterfactual_Analyzer SHALL return NO_PATH_TO_ALLOW without searching.
11. THE Counterfactual_Analyzer SHALL leave at least one changed path in every alternative it returns.
12. FOR ALL returned alternatives, applying the decision chain to the Change_Set without the alternative's removed paths, with the Criteria_Coverage_Component and the Blast_Radius_Component held at their recorded values, SHALL produce the alternative's reported Drift_Score and action (soundness property).
13. FOR ALL returned alternatives, the reported action SHALL be less restrictive than the original Verdict's action, and no proper subset of the alternative's removed paths SHALL produce an action at most as restrictive as the reported action (improvement and minimality property).
14. FOR ALL equal inputs, THE Counterfactual_Analyzer SHALL return identical results, including when the changed paths are supplied in a different order (determinism property).
15. WHEN score_change_drift is invoked through the MCP_Server or as a Rovo_Action and the Verdict is ASK or BLOCK, THE Drift_Guard_App SHALL include the Path_To_Allow, with its held components, in the response.
16. WHEN the Issue_Panel displays an ASK or BLOCK Verdict, THE Issue_Panel SHALL display the Path_To_Allow for that Verdict, or state that none exists.
17. WHEN explain_verdict is invoked for an ASK or BLOCK Verdict, THE Rovo_Action SHALL return the stored Path_To_Allow for that Verdict, or state that none is available.
18. THE Counterfactual_Analyzer SHALL leave every stored Verdict and Decision_Record unchanged, and a Path_To_Allow SHALL be advisory: a revised Change_Set receives a new Verdict through the normal flow.
19. THE Drift_Guard_App SHALL store a computed Path_To_Allow separately from the Decision_Record, keyed by the Verdict identifier, and SHALL include only file paths, Drift_Scores, and actions in it.
20. IF the Counterfactual_Analyzer fails, or the Decision_Budget leaves no time for it, THEN THE Drift_Guard_App SHALL return the Verdict without a Path_To_Allow and SHALL leave the Verdict unchanged.

### Requirement 26: Governance Insights (Optional)

**User Story:** As an engineering leader, I want indicators of weak approvals and repeated agent drift, so that I can see where four-eyes review is a formality and which agent operators need attention.

#### Acceptance Criteria

1. THE Metrics_Dashboard SHALL display, per Jira project and selectable time range, the count and share of approvals that were rapid approvals.
2. THE Metrics_Dashboard SHALL display, per Jira project and selectable time range, the approver concentration, and SHALL flag it when the project has at least 5 approvals and the most frequent approver made at least 60 percent of them.
3. THE Metrics_Dashboard SHALL list, per Jira project and selectable time range, the repeat drifters, ordered by Verdict count descending and then by account ID.
4. WHEN the Metrics_Dashboard computes Governance_Insights, THE Metrics_Dashboard SHALL compute them only from Decision_Records the viewing user can read and SHALL identify users by account ID.
5. FOR ALL sets of Decision_Records, THE Metrics_Dashboard SHALL compute identical Governance_Insights for any ordering of the records (permutation invariance property).
