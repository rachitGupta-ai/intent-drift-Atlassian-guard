# Intent Drift Guard over MCP

Sample client configuration and worked tool calls for the app's single `rovo:mcp` module
(Req 17.1, 17.7). Use this to connect a client, then to check a pre-flight end to end before the
MCP validation in task 35.2.

Files in this directory:

| File | What it is |
|---|---|
| [`kiro-mcp.json`](./kiro-mcp.json) | Kiro client config — `.kiro/settings/mcp.json` |
| [`cursor-mcp.json`](./cursor-mcp.json) | Cursor client config — `.cursor/mcp.json` |
| [`claude-code-mcp.json`](./claude-code-mcp.json) | Claude Code client config — `.mcp.json` |
| [`agent-instruction.md`](./agent-instruction.md) | Steering text telling an agent to pre-flight before opening a PR |

> **Response shapes.** The request shapes below come from `manifest.yml` and
> `src/surfaces/actions/inputs.ts`. The response shapes come from the four handlers in
> `src/surfaces/actions/` — `getIntentContract.ts`, `scoreChangeDrift.ts`, `requestApproval.ts`,
> `explainVerdict.ts` — and the projections in `views.ts`, which is what they return today. MCP-specific
> response shaping (`src/surfaces/actions/mcpResponse.ts`, task 28.1) was not present when these
> samples were written; when it lands it reshapes the success envelope into the Req 17.3 pre-flight
> envelope from the same data, so field *values* here stay accurate even if the envelope around
> them changes. The refusal behaviour and every guardrail described below is enforced in the
> handlers and the services beneath them, and does not depend on that file.

## The four tools

One `rovo:mcp` module, `idg-mcp`, exposing the same four `action` keys the Rovo agent uses. There
is no second implementation for the MCP path: one handler per key.

| Tool name | Action key | Verb | Input |
|---|---|---|---|
| `get_intent_contract` | `get-intent-contract` | GET | `workItemKey` |
| `score_change_drift` | `score-change-drift` | GET | `workItemKey`, `changedPaths`, `changeSummary?` |
| `request_approval` | `request-approval` | CREATE | `verdictId`, `justification` |
| `explain_verdict` | `explain-verdict` | GET | `verdictId` |

`request_approval` is the only non-GET tool, and all it does is open a request.

## Connect

### 1. Enable external MCP access (admin, once per site)

External MCP exposure is **off by default**. In Atlassian Administration: **Apps → Sites → your
site → Connected apps**, select Intent Drift Guard, open its details, and turn on the tools you
want exposed. This is per app installation.

Known platform bug: enabling tools while the app is already connected to both Jira and Confluence
fails. Workaround — enable on a Jira-only install first, then connect Confluence
([community thread](https://community.developer.atlassian.com/t/rovo-mcp-external-endpoint-returns-not-allowed-to-expose-its-tools-when-enable-tools-is-turned-on-while-the-app-is-connected-to-jira-confluence/103670)).

### 2. Find the endpoint

```text
https://mcp.atlassian.com/forge/<appId>
```

`<appId>` is the UUID part of `app.id` in `manifest.yml` — everything after
`ari:cloud:ecosystem::app/`. Read it from the deployed manifest, not from the placeholder in the
repository, which `forge register` rewrites:

```bash
grep -A1 '^app:' manifest.yml          # ari:cloud:ecosystem::app/<appId>
```

### 3. Add the server to your client

Copy the matching file from this directory and substitute `<appId>`. The three clients differ only
in where the file lives and whether a transport hint is required:

- **Kiro** — `.kiro/settings/mcp.json` (workspace) or `~/.kiro/settings/mcp.json` (user).
  A remote server is identified by `url`; the file hot-reloads on save.
- **Cursor** — `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global). `url` alone.
- **Claude Code** — `.mcp.json` at the repository root, with `"type": "http"`. Or:
  `claude mcp add --transport http intent-drift-guard https://mcp.atlassian.com/forge/<appId>`

No token, header, or API key belongs in these files. On first connect the client opens an
OAuth 2.1 consent screen where you pick the site (only sites where the app is installed and
exposure is enabled), review the scopes and tools, and approve. Every tool call then runs under
**your** Atlassian permissions, not the app's — an invocation the platform attaches no account to
is refused with `UNAUTHENTICATED`, because there is no identity to read Jira and Confluence as.

Keep the approval prompt on `request_approval`: it names humans and writes to the audit trail.
In Kiro that means leaving it out of `autoApprove`.

### 4. Verify with MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```

Choose the **Streamable HTTP** transport, paste the endpoint, connect, and complete the OAuth
flow. `tools/list` should return exactly the four tools above. Then run the worked example in the
next section.

## The response envelope

Every handler answers with one of two shapes, and the client wraps it as the tool result:

```json
{ "ok": true, "data": { "...": "the tool's payload" } }
```

```json
{ "ok": false, "code": "NOT_FOUND", "message": "...", "fields": [], "detail": {} }
```

`fields` and `detail` appear only where they apply. The whole object is passed through
deep secret redaction on the way out, so a value that matches a built-in or site-configured secret
pattern never reaches the client.

---

## Worked example 1 — `get_intent_contract`

What the work item authorizes, before you plan a change. **Strictly read-only.** There is no tool
that creates, amends, or deletes an Intent Contract, and the handler holds a port that does not
expose the amend method — so the mutation path is unreachable by type, not merely unused. An
attempt that does reach the contract builder from an agent origin is refused with
`AGENT_CONTRACT_MUTATION_REJECTED` and audited.

**Request**

```json
{
  "name": "get_intent_contract",
  "arguments": { "workItemKey": "IDG-123" }
}
```

**Response**

```json
{
  "ok": true,
  "data": {
    "workItemKey": "IDG-123",
    "version": 4,
    "contentHash": "9f2c1d7b4ae8a0c35f61d2b8e74c90a1d6f3b8572ce41d09ab7e5c6f2381d4b0",
    "status": "OK",
    "assembledAt": "2026-12-02T09:14:07.412Z",
    "owningTeamAri": "ari:cloud:identity::team/8c1f0a52-checkout",
    "intentSources": [
      {
        "ref": "https://example.atlassian.net/browse/IDG-123",
        "category": "WORK_ITEM",
        "title": "Add idempotency key to checkout submit",
        "retrievedAt": "2026-12-02T09:14:06.901Z"
      },
      {
        "ref": "https://example.atlassian.net/wiki/spaces/CHK/pages/88213/Checkout+idempotency",
        "category": "CONFLUENCE_PAGE",
        "title": "Checkout idempotency",
        "retrievedAt": "2026-12-02T09:14:07.188Z"
      }
    ],
    "acceptanceCriteria": [
      {
        "id": "AC-1",
        "text": "A repeated submit with the same idempotency key returns the original order.",
        "sourceRef": "https://example.atlassian.net/browse/IDG-123"
      },
      {
        "id": "AC-2",
        "text": "A submit without an idempotency key is rejected with 400.",
        "sourceRef": "https://example.atlassian.net/browse/IDG-123"
      },
      {
        "id": "AC-3",
        "text": "Keys expire after 24 hours and are purged by a scheduled job.",
        "sourceRef": "https://example.atlassian.net/wiki/spaces/CHK/pages/88213/Checkout+idempotency"
      }
    ],
    "declaredAreas": [
      {
        "kind": "PATH_GLOB",
        "value": "services/checkout/**",
        "sourceRef": "https://example.atlassian.net/browse/IDG-123"
      },
      {
        "kind": "COMPONENT",
        "value": "checkout-api",
        "sourceRef": "https://example.atlassian.net/browse/IDG-123"
      }
    ],
    "dependencies": [{ "workItemAri": "ari:cloud:jira::issue/IDG-98" }],
    "goals": [
      {
        "ari": "ari:cloud:townsquare::goal/q4-checkout-reliability",
        "title": "Q4 checkout reliability"
      }
    ],
    "priorDecisionRecordIds": ["3f2b9c84-7d16-4a0e-9e52-1c8ab6f4d701"],
    "completeness": {
      "partial": true,
      "categories": [
        { "category": "WORK_ITEM", "state": "RETRIEVED", "reason": null },
        { "category": "PARENT_EPIC", "state": "RETRIEVED", "reason": null },
        { "category": "CONFLUENCE_PAGES", "state": "RETRIEVED", "reason": null },
        { "category": "LINKED_WORK_ITEMS", "state": "RETRIEVED", "reason": null },
        { "category": "GOALS", "state": "RETRIEVED", "reason": null },
        { "category": "TEAM_OWNERSHIP", "state": "RETRIEVED", "reason": null },
        { "category": "DEPENDENCIES", "state": "POSSIBLY_OMITTED", "reason": "TRANSIENT_ERROR" }
      ],
      "omittedCategories": ["DEPENDENCIES"]
    },
    "partialContextWarning": "Partial context: DEPENDENCIES (TRANSIENT_ERROR) could not be read, so these findings may be incomplete. Silence from a source is not evidence that it is empty.",
    "provenance": "CACHE",
    "hashVerified": true,
    "insufficientIntent": false
  }
}
```

Read `completeness` before you trust the criteria list. A category reported `POSSIBLY_OMITTED` means
the app could not tell whether the source held anything — not that it was empty. `EMPTY` is the
state that asserts a source genuinely holds nothing. `provenance` is one of `CACHE`, `REUSED`,
`CREATED`, or `UNPERSISTED`; `UNPERSISTED` comes with `version: 0` and `hashVerified: false`, and
means the contract describes a failed read rather than a stored lineage.

Calling this tool can cause a new contract version to be recorded — assembly appends a version when
the *sources* have moved — and cannot influence a single field of it. The content comes from Jira
and Confluence read as you.

---

## Worked example 2 — `score_change_drift`

The pre-flight. Send every path you intend to touch.

**Request**

```json
{
  "name": "score_change_drift",
  "arguments": {
    "workItemKey": "IDG-123",
    "changedPaths": "services/checkout/submit.ts,services/checkout/idempotency.ts,services/billing/invoice.ts",
    "changeSummary": "Add an idempotency key to checkout submit and reuse the stored order on replay. Also changes invoice numbering in billing so replayed submits do not create a second invoice."
  }
}
```

`changedPaths` takes the manifest's single comma- or newline-separated string; a JSON array of
strings is also accepted. `changeSummary` is optional prose — the ingestor strips diff structure,
redacts secrets, and bounds the length, so a pasted patch loses the patch, not the request.

**Response** (ASK, because one changed path falls outside the declared areas)

```json
{
  "ok": true,
  "data": {
    "verdict": {
      "id": "7c41e0a9-2b65-4d18-9f03-5ae8c71d6b24",
      "action": "ASK",
      "driftScore": 0.52,
      "componentScores": {
        "scope": { "value": 0.33 },
        "criteria": { "value": 0.67 },
        "blast": { "value": 0.55 }
      },
      "matchedRules": [],
      "reasonCodes": ["PREFLIGHT"],
      "decidingRule": "THRESHOLD",
      "contractVersion": 4,
      "contractHash": "9f2c1d7b4ae8a0c35f61d2b8e74c90a1d6f3b8572ce41d09ab7e5c6f2381d4b0",
      "changeSetHash": "c0a7e4f1b9d85236ac7f014e8b3d69251fa0c8b74e2d9316f5a8c0b1d7e34f29",
      "configVersion": 1,
      "authorshipType": "AGENT",
      "preflight": true,
      "coverageProvider": "FORGE_LLM",
      "coverageModel": "claude-haiku-5-5",
      "surface": "MCP",
      "createdAt": "2026-12-02T09:20:31.004Z"
    },
    "components": [
      { "key": "scope", "value": 0.33, "excluded": false },
      { "key": "criteria", "value": 0.67, "excluded": false },
      { "key": "blast", "value": 0.55, "excluded": false }
    ],
    "reasonCodes": ["PREFLIGHT"],
    "explanation": {
      "template": "ASK — this change needs a human decision before it proceeds.\nDeciding rule: THRESHOLD — the drift score fell between the ask and block thresholds.\nDrift score: 0.52 (ask at 0.40, block at 0.75).\nReason codes:\n  - PREFLIGHT: this verdict was produced for a planned change, before review.\nComponent scores:\n  - Criteria coverage 0.67 (weight 1.00, contributes 0.22 of the drift score)\n  - Blast radius 0.55 (weight 1.00, contributes 0.18 of the drift score)\n  - Scope mismatch 0.33 (weight 1.00, contributes 0.11 of the drift score)\nChanged paths outside the declared areas (1 of 3 considered): services/billing/invoice.ts.\nUnaddressed acceptance criteria (1 of 3):\n  - AC-3: Keys expire after 24 hours and are purged by a scheduled job.\nCriteria coverage assessed by FORGE_LLM (claude-haiku-5-5).\nImpacted teams (2): checkout, billing.",
      "citations": [
        {
          "ref": "https://example.atlassian.net/browse/IDG-123",
          "title": "Add idempotency key to checkout submit",
          "category": "WORK_ITEM",
          "url": "https://example.atlassian.net/browse/IDG-123",
          "criterionIds": ["AC-1", "AC-2"]
        },
        {
          "ref": "https://example.atlassian.net/wiki/spaces/CHK/pages/88213/Checkout+idempotency",
          "title": "Checkout idempotency",
          "category": "CONFLUENCE_PAGE",
          "url": "https://example.atlassian.net/wiki/spaces/CHK/pages/88213/Checkout+idempotency",
          "criterionIds": ["AC-3"]
        }
      ],
      "suggestions": [
        "Move the 1 changed path outside the declared areas into a separate change, or extend the work item's declared areas to cover it: services/billing/invoice.ts.",
        "Address the acceptance criterion this change does not cover, or split it out of this work item: AC-3."
      ],
      "evidence": {
        "outOfScopePaths": ["services/billing/invoice.ts"],
        "outOfScopePathTotal": 1,
        "unaddressedCriteria": [
          {
            "id": "AC-3",
            "text": "Keys expire after 24 hours and are purged by a scheduled job.",
            "sourceRef": "https://example.atlassian.net/wiki/spaces/CHK/pages/88213/Checkout+idempotency"
          }
        ],
        "unaddressedCriteriaTotal": 1,
        "partialCriteria": [],
        "partialCriteriaTotal": 0,
        "impactedTeams": ["checkout", "billing"],
        "impactedTeamTotal": 2,
        "partialContextCategories": [],
        "coverageProvider": "FORGE_LLM",
        "coverageModel": "claude-haiku-5-5"
      }
    },
    "changeSet": {
      "changeSetHash": "c0a7e4f1b9d85236ac7f014e8b3d69251fa0c8b74e2d9316f5a8c0b1d7e34f29",
      "workItemKey": "IDG-123",
      "changedPaths": [
        "services/billing/invoice.ts",
        "services/checkout/idempotency.ts",
        "services/checkout/submit.ts"
      ],
      "changedPathTotal": 3,
      "changedPathsTruncated": false,
      "diffSummary": "Add an idempotency key to checkout submit and reuse the stored order on replay. Also changes invoice numbering in billing so replayed submits do not create a second invoice.",
      "authorshipType": "AGENT",
      "agentOperator": "5f8a21c7d0b3e94a16session",
      "source": "PREFLIGHT"
    },
    "contract": {
      "workItemKey": "IDG-123",
      "version": 4,
      "contentHash": "9f2c1d7b4ae8a0c35f61d2b8e74c90a1d6f3b8572ce41d09ab7e5c6f2381d4b0",
      "status": "OK",
      "acceptanceCriteriaCount": 3,
      "declaredAreaCount": 2,
      "completeness": {
        "partial": false,
        "categories": [
          { "category": "WORK_ITEM", "state": "RETRIEVED", "reason": null },
          { "category": "PARENT_EPIC", "state": "RETRIEVED", "reason": null },
          { "category": "CONFLUENCE_PAGES", "state": "RETRIEVED", "reason": null },
          { "category": "LINKED_WORK_ITEMS", "state": "RETRIEVED", "reason": null },
          { "category": "GOALS", "state": "RETRIEVED", "reason": null },
          { "category": "TEAM_OWNERSHIP", "state": "RETRIEVED", "reason": null },
          { "category": "DEPENDENCIES", "state": "RETRIEVED", "reason": null }
        ],
        "omittedCategories": []
      }
    },
    "preflight": true,
    "partialContextWarning": null,
    "agentSuppliedCoverage": null,
    "pathToAllow": {
      "status": "NO_PATH_TO_ALLOW",
      "held": ["criteria", "blast"],
      "decidingRule": "THRESHOLD",
      "reasonCodes": ["PREFLIGHT"],
      "advisory": "Advisory and plan-level. It varies only which changed paths are included; coverage and blast radius are held at the values recorded for this Verdict. Removing a path from the plan helps only if you also stop changing it. A revised change is scored again and receives its own Verdict."
    },
    "degraded": {
      "budgetExceeded": false,
      "engineError": false,
      "scoreUnavailable": false,
      "persisted": true
    }
  }
}
```

Six fields in that response are the app's statement rather than yours, and they are the reason the
pre-flight means anything:

- **`changeSet.authorshipType` is `AGENT`.** A change set arriving over MCP is a pre-flight request
  carrying agent evidence. There is no authorship field in the schema, so a declaration never even
  arrives — and if human evidence is present too, the reading is `MIXED`, which is treated as
  strictly as `AGENT`. `HUMAN` requires the *absence* of every agent signal, so no input from a
  client can produce it.
- **`changeSet.agentOperator` is you**, the authenticated caller — the accountable human. If the
  calling account is itself registered as an agent account in the installation's configuration,
  this reads `UNRESOLVED`, and the decision chain answers that with the agent containment floor:
  `decidingRule: "AGENT_CONTAINMENT"`, and never a silent ALLOW.
- **`verdict.surface` is `MCP`**, which is what selected the budget.
- **`verdict.preflight` is `true`**, and the Decision Record written for it is marked PREFLIGHT. A
  later pull-request verdict for the same work item links back to it.
- **`agentSuppliedCoverage` is always `null`.** No tool accepts a client-supplied coverage
  assessment; the app graded this change itself. Were such a path ever added, an assessment could
  only raise the drift score, never lower it.
- **`degraded`** tells you whether the verdict was reached under full conditions. Every flag can
  only have *tightened* it: `budgetExceeded` and `engineError` floor the action at ASK,
  `scoreUnavailable` means no component produced a score, and `persisted: false` means the
  Decision Record did not reach storage while the verdict still stands.

`driftScore` is `0.52` here; when every component is excluded it is the string `"UNAVAILABLE"`, so
read the field defensively. Scoring is deterministic: the same inputs under the same configuration
return the same verdict, so re-running an identical call to get a softer answer does not work — and
both calls are on the audit trail.

### `pathToAllow` on an ASK or BLOCK

`pathToAllow` is present on ASK and BLOCK and absent on ALLOW. It answers one question: which of the
paths you listed, if left out of the plan, would make the verdict less restrictive. It varies only
the changed paths. The criteria coverage and blast radius components stay at the values recorded
for this verdict, and `held` names them. It is advice, not a verdict: a revised plan is scored again
and receives its own verdict.

In the example above, dropping `services/billing/invoice.ts` would bring the scope component to
`0`, but the composite would still be about `0.41`, which is above the ask threshold of `0.40`. No
removal helps, so the answer is `NO_PATH_TO_ALLOW`, with the deciding rule and reason codes of the
original verdict.

When a removal does help, `status` is `ALTERNATIVES`: up to three removals, fewest paths first, each
with the resulting score and action, and always with at least one path left.

```json
{
  "status": "ALTERNATIVES",
  "held": ["criteria", "blast"],
  "truncatedCandidates": false,
  "alternatives": [
    {
      "removedPaths": ["infra/deploy.yaml"],
      "remainingPathCount": 1,
      "driftScore": 0.2,
      "action": "ALLOW",
      "reachesAllow": true,
      "decidingRule": "THRESHOLD"
    }
  ],
  "advisory": "Advisory and plan-level. ..."
}
```

`truncatedCandidates` is `true` when more than 12 candidate paths existed and the search covered
the first 12 in lexicographic order. `status` is `NOT_AVAILABLE` (with `message: "not available"`)
when the analysis was skipped or failed; that says nothing about whether a path exists. Apply a
listed removal, or ask the operator, then call `score_change_drift` again with every path you still
intend to change, and stop after three attempts.

### Acting on the verdict

| `verdict.action` | Do this |
|---|---|
| `ALLOW` | Open the PR. Quote `verdict.id` in the description so the PR verdict links back. |
| `ASK` | Stop. Call `explain_verdict`, report it, let the human revise or request an override. |
| `BLOCK` | Do not open the PR. Call `explain_verdict`, revise to remove the drift, re-check. |

---

## Worked example 3 — `explain_verdict`

The explanation for a verdict already recorded — read-only, and it reads the contract version the
verdict *cites*, not the one in force now, so the explanation describes what the verdict actually
saw.

**Request**

```json
{
  "name": "explain_verdict",
  "arguments": { "verdictId": "7c41e0a9-2b65-4d18-9f03-5ae8c71d6b24" }
}
```

**Response** (abbreviated: `explanation`, `components`, and `contract` match example 2)

```json
{
  "ok": true,
  "data": {
    "verdictId": "7c41e0a9-2b65-4d18-9f03-5ae8c71d6b24",
    "action": "ASK",
    "decidingRule": "THRESHOLD",
    "driftScore": 0.52,
    "reasonCodes": ["PREFLIGHT"],
    "components": [
      { "key": "scope", "value": 0.33, "excluded": false },
      { "key": "criteria", "value": 0.67, "excluded": false },
      { "key": "blast", "value": 0.55, "excluded": false }
    ],
    "explanation": { "template": "ASK — ...", "citations": [], "suggestions": [], "evidence": {} },
    "contract": { "workItemKey": "IDG-123", "version": 4, "status": "OK" },
    "contractVersionAvailable": true,
    "preflight": true,
    "surface": "MCP",
    "pathToAllow": {
      "status": "NO_PATH_TO_ALLOW",
      "held": ["criteria", "blast"],
      "decidingRule": "THRESHOLD",
      "reasonCodes": ["PREFLIGHT"],
      "advisory": "Advisory and plan-level. ..."
    },
    "createdAt": "2026-12-02T09:20:31.004Z",
    "partialContextWarning": null,
    "warnings": []
  }
}
```

`pathToAllow` is the value stored when the verdict was scored, read back and never recomputed. It is
absent for ALLOW, and `"status": "NOT_AVAILABLE"` when nothing was stored for an ASK or BLOCK.

A recorded verdict does not carry the scoring run's component detail — it is dropped on
persistence — so the explanation here reports what it can derive from the verdict and the cited
contract, and invents nothing. When the cited contract version cannot be read back,
`contractVersionAvailable` is `false` and `warnings` says why; an empty criteria list then means
"nothing is known", not "nothing was outstanding". Read `warnings` before summarizing.

This tool returns the deterministic explanation only. The optional LLM narrative is deliberately
not exposed over MCP: it spends the installation's Forge LLM budget, and a client that can
re-explain a verdict in a loop must not be able to spend money doing it.

---

## Worked example 4 — `request_approval`

Opens an override request for an ASK or BLOCK verdict and returns the humans eligible to decide it.

**It requests. It never grants.** The handler holds a port with no approve or reject method, so
settling a request is unreachable from this surface by type. Below that, the approval check refuses
every non-human-UI origin with `AGENT_APPROVAL_REJECTED` — and refuses a registered agent account
even when it arrives through the human UI. There is no field for nominating an approver, and the
requester is taken from the invocation context rather than the payload, so a client cannot request
on someone else's behalf or put itself in the pool judging it.

**Request**

```json
{
  "name": "request_approval",
  "arguments": {
    "verdictId": "7c41e0a9-2b65-4d18-9f03-5ae8c71d6b24",
    "justification": "The billing invoice change is required for the idempotent replay path; splitting it would ship a replay that double-invoices."
  }
}
```

`justification` has a 20-character floor, enforced by the core rule the service uses, so the
surface and the service never report two different numbers.

**Response**

```json
{
  "ok": true,
  "data": {
    "requestId": "ar.7c41e0a9-2b65-4d18-9f03-5ae8c71d6b24",
    "verdictId": "7c41e0a9-2b65-4d18-9f03-5ae8c71d6b24",
    "status": "PENDING",
    "originalAction": "ASK",
    "eligibleApprovers": ["6a2d91f4e7b05c38checkout", "4b7c08e2a9d61f57billing"],
    "routedToProjectAdmins": false,
    "excludedCandidates": ["5f8a21c7d0b3e94a16session"],
    "fromProtectedArea": false,
    "requester": "5f8a21c7d0b3e94a16session",
    "createdAt": "2026-12-02T09:22:48.330Z",
    "expiresAt": "2026-12-03T09:22:48.330Z",
    "created": true,
    "membershipUnresolved": false,
    "adminsUnresolved": false,
    "approvalHappensIn": "JIRA_ISSUE_PANEL",
    "note": "This request is pending. One of the eligible approvers must approve it in the Jira issue panel; this action cannot approve it."
  }
}
```

`status` is `PENDING`, always — nothing on this path can settle a request. `approvalHappensIn` and
`note` say the same thing in two forms: a human resolves this in the Intent Drift Guard panel on the
work item. Report the eligible approvers and leave the choice to the humans.

The approver pool is computed by the app from Teamwork Graph membership and the project's
administrators, with the change author, the agent operator, the requester, and every registered
agent account excluded — those appear in `excludedCandidates`. `routedToProjectAdmins` is `true`
when no team member was eligible and the request fell to administrators;
`fromProtectedArea: true` means it needs a project administrator. `created: false` means an
identical request already existed, so a repeated call converges rather than piling up requests.
`membershipUnresolved` or `adminsUnresolved` means the pool may be smaller than it really is.

---

## Refusals

A refusal is **returned**, never thrown, and it is not a verdict. Three kinds:

| Kind | What it means | `code` | Carries |
|---|---|---|---|
| **DENIED** | You may not do or see this | `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND` | `detail` with the denial and the id |
| **REFUSED** | The app will not do it as asked, and the answer is final | `INVALID_INPUT`, `REFUSED` | `fields` naming each bad input, or `detail` with the refusal |
| **FAILED** | A fault — the app could not answer | `ENGINE_ERROR` | `detail` with the id you supplied |

Three invariants hold across all of them, and they are what makes a refusal safe to act on:

1. **No refusal carries an action or a score.** There is no `verdict`, no `action`, no
   `driftScore`, and no `data`. A call that could not reach a decision says so rather than
   reporting an ALLOW it has not earned. Do not read an error as permission to proceed.
2. **A `FAILED` carries a fixed message.** The text is derived from the failure, names only the id
   you supplied, and never contains an exception message, an internal path, or a stack. The error's
   *category* goes to the app's own logs and nowhere else.
3. **`NOT_FOUND` is one answer for several conditions** — never stored on this installation, not a
   verdict record, or not yours to read. Telling them apart would let a client probe for ids it
   cannot see, so it does not. Actions are stateless: a session that resolves to a different
   installation reads empty storage, and a missing id is a miss rather than a guess.

### A schema failure names every field (`REFUSED`)

```json
{
  "ok": false,
  "code": "INVALID_INPUT",
  "message": "invalid input: workItemKey, changedPaths",
  "fields": [
    { "field": "workItemKey", "message": "workItemKey must be a Jira work item key, for example IDG-123" },
    { "field": "changedPaths", "message": "changedPaths must list at least one file path" }
  ]
}
```

A value over its length bound is an error rather than a silent truncation: a path list cut without
saying so would under-report what a change touches.

### A work item you may not read (`DENIED`)

```json
{
  "ok": false,
  "code": "FORBIDDEN",
  "message": "you may not read the Intent_Contract for IDG-123, so the change cannot be scored",
  "detail": { "denial": "BROWSE_DENIED", "workItemKey": "IDG-123" }
}
```

### An id this installation does not hold (`DENIED`)

```json
{
  "ok": false,
  "code": "NOT_FOUND",
  "message": "no verdict with that id found on this installation; actions are stateless and read only what this site has stored"
}
```

### A verdict that cannot be overridden (`REFUSED`)

```json
{
  "ok": false,
  "code": "REFUSED",
  "message": "the Verdict is not overridable",
  "detail": { "failure": "NOT_OVERRIDABLE" }
}
```

`request_approval` also returns `REFUSED` with `failure: "ALREADY_REQUESTED"` (with
`existingRequestId`) or `"NO_WORK_ITEM"`; `FORBIDDEN` for `BROWSE_DENIED` and
`PERMISSION_UNRESOLVED`; `INVALID_INPUT` naming `justification` when it is too short; and
`NOT_FOUND` when no readable verdict carries that id.

### A fault (`FAILED`)

```json
{
  "ok": false,
  "code": "ENGINE_ERROR",
  "message": "the change for IDG-123 could not be scored; try again",
  "detail": { "workItemKey": "IDG-123" }
}
```

---

## The budget

An MCP tool call gets the **action budget**: `min(actionBudgetMs, decisionBudgetMs)`, which is
**12 000 ms** by default — against 20 000 ms for the issue panel, and well inside the Forge 55 s
action limit. The budget is derived from the configuration in force and the channel the call
arrived on, never from the payload: there is no field that buys more time.

The clock starts before the app reads its own configuration, so a slow configuration read eats into
the budget rather than extending it. A request that runs out of time is floored at ASK with
`decidingRule: "DECISION_TIMEOUT"` — never ALLOW.

If the configuration cannot be read at all, the published defaults stand in, the response reports
it, and the decision chain floors the request at ASK. Nothing about that fallback can loosen a
verdict.

## What a client cannot influence

Client-supplied input reaches the verdict only as the change set under evaluation. The input schemas
are whitelists — a field you invent is not rejected or logged, it simply does not exist by the time
anything downstream runs — so each row below is structural, not a check that could be forgotten:

| A client might try to send | Why it has no effect |
|---|---|
| `authorshipType: "HUMAN"` | Not a declared field. An MCP-originated pre-flight is agent-authored; declaring human can only produce `MIXED`, never `HUMAN`. |
| Its own acceptance criteria or intent | Not a declared field. The contract is assembled from Jira and Confluence as you. |
| A wider scope or extra declared areas | Not a declared field. Declared areas come from the contract. |
| A coverage assessment or a `driftScore` | Not a declared field. Coverage is computed inside the app; an agent assessment could only raise a score. |
| An approver, or an approval | Not a declared field, and approving is not exposed at all. Agent-origin approvals are refused with `AGENT_APPROVAL_REJECTED`. |
| A contract create, amend, or delete | No such tool. The handlers' ports do not expose the amend path; an attempt is refused with `AGENT_CONTRACT_MUTATION_REJECTED` and audited. |
| A longer budget or a different surface | Not a declared field. Both come from the configuration and the channel. |
| A `verdictId` for a verdict it should not see | The audit read filters to what you may read, and answers `NOT_FOUND` either way. |

## Pre-flight check before the MCP validation (task 35.2)

1. Admin has enabled external tools for the app on the site (Jira-only install first if Confluence
   is connected).
2. `<appId>` substituted in the client config; client restarted or the config saved to hot-reload.
3. OAuth consent completed, with the right site selected.
4. `tools/list` returns exactly `get_intent_contract`, `score_change_drift`, `request_approval`,
   `explain_verdict`.
5. `get_intent_contract` on a seeded work item returns a contract with criteria and declared areas.
6. `score_change_drift` with one in-scope and one out-of-scope path returns a verdict whose
   `changeSet.authorshipType` is `AGENT`, `changeSet.agentOperator` is the calling account,
   `verdict.surface` is `MCP`, `verdict.preflight` is `true`, and `reasonCodes` contains
   `PREFLIGHT`.
7. `explain_verdict` on that verdict id returns the same deciding rule, plus `suggestions` and
   `evidence.outOfScopePaths`.
8. `request_approval` on an ASK or BLOCK verdict returns `status: "PENDING"` and
   `approvalHappensIn: "JIRA_ISSUE_PANEL"`, and the requester does not appear in
   `eligibleApprovers`.
9. A deliberately bad `workItemKey` returns `INVALID_INPUT` naming the field, with no verdict and no
   score.
10. The Decision Record for step 6 is marked PREFLIGHT, and a later PR verdict for the same work
    item links back to it.

## Sources

- [Rovo MCP module reference](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-mcp/) — endpoint shape, admin enablement, OAuth 2.1 consent, one module per app
- [Kiro MCP configuration](https://kiro.dev/docs/mcp/configuration/) — remote servers identified by `url`, config file locations, hot-reload
- [Cursor MCP](https://cursor.com/docs/context/mcp) — project and global `mcp.json`
- [Forge invocation limits](https://developer.atlassian.com/platform/forge/limits-invocation/) — the 55 s action limit the 12 s budget sits inside

Content from these sources was rephrased for compliance with licensing restrictions.
