# Verification record: MCP pre-flight

Spec task 35.2. Requirements 17.1, 17.2, 17.3, 17.4, 17.6, 17.7.

**Status: not yet run.** Every `_(paste)_` and `TODO(record)` below is unfilled. This file is the
template; the live run fills it. Task 36 checks that this record exists and is filled in.

The programmatic half of this task is `scripts/mcp-preflight-check.ts`, which runs without a human.
The other half is two transcripts — MCP Inspector and Kiro — which need a person, a browser, and an
OAuth consent screen. The script's report is what the transcripts are checked against: if they
disagree, the transcripts are the evidence and the script is the thing to fix.

> **Nothing pasted below may contain a credential.** Not the OAuth access token, not an
> `Authorization` header, not a session cookie, not an account email. The script's output is already
> scrubbed; MCP Inspector's is **not** — it shows the access token in its authentication panel, so
> redact before pasting. Replace any such value with `[REDACTED]`.

---

## 1. What was verified against

| Item | Value |
|---|---|
| Date (UTC) | `TODO(record)` |
| Site | `TODO(record)` — e.g. `https://your-site.atlassian.net` |
| App id (UUID part of `app.id`) | `TODO(record)` |
| Endpoint | `https://mcp.atlassian.com/forge/<appId>` |
| Forge environment | `development` |
| Deployed version | `TODO(record)` — from `forge deploy` output |
| Seed run | `TODO(record)` — commit and date of the `npm run seed` that wrote the fixtures |
| Fixtures replayed | `TODO(record)` — file names from `seed/preflight/` |
| Operator account | `TODO(record)` — account id only, never the email |

### Prerequisites, as actually completed

The ten-step checklist in [`docs/mcp/README.md`](../mcp/README.md) is the source; tick what was
done and record anything that went wrong, because the failures here are the ones a judge will hit.

- [ ] App installed in Jira (first install: `forge install --product jira --confirm-scopes`; `--upgrade` only once it is installed).
- [ ] **External MCP tools enabled on a Jira-only install**, before Confluence was connected.
      Enabling them while the app is connected to both products is a known platform bug.
      - What the admin screen showed: `TODO(record)`
      - Did the known bug appear? `TODO(record)`
- [ ] Confluence connected afterwards (`forge install --product confluence --confirm-scopes`).
- [ ] `npm run seed -- --site <url>` run, and `seed/preflight/*.json` written.
- [ ] OAuth consent completed once in MCP Inspector, with the right site selected.
- [ ] `ATLASSIAN_MCP_ACCESS_TOKEN` exported for the script run (environment only).

---

## 2. `scripts/mcp-preflight-check.ts`

```bash
export ATLASSIAN_MCP_ACCESS_TOKEN=…        # from the MCP Inspector authentication panel
tsx scripts/mcp-preflight-check.ts --app-id <appId>
echo "exit: $?"
```

Paste the whole report. It is already scrubbed, so it can go in verbatim.

```text
_(paste the full output of scripts/mcp-preflight-check.ts here, including the exit code)_
```

### What the script asserted

Fill the right-hand column from the report. `ok`, `warn`, `skip`, and `FAIL` are the statuses it
prints; a `FAIL` needs a follow-up in section 6.

| Check | Requirement | What it asserts | Result |
|---|---|---|---|
| `TOOL_INVENTORY` | 17.1 | The server exposes **exactly** the four tools `manifest.yml` declares — no extra, none missing, no duplicate | `TODO(record)` |
| `FIXTURE_INPUTS` | 17.1 | Every fixture argument is a declared input of `score_change_drift` | `TODO(record)` |
| `TOOL_CALL` | 17.6 | Every fixture reached the tool and came back with an answer | `TODO(record)` |
| `ENVELOPE` | 17.3 | Which response envelope an MCP-reached action returns (see section 5) | `TODO(record)` |
| `VERDICT_ACTION` | 17.3 | The verdict is the one the fixture expects | `TODO(record)` |
| `PREFLIGHT_RECORD` | 17.4 | The Decision_Record is a `VERDICT` record marked PREFLIGHT | `TODO(record)` |
| `AGENT_AUTHORSHIP` | 17.2 | The app read the change set as `AGENT`-authored, with the calling human as operator | `TODO(record)` |
| `APP_ASSIGNED` | 17.2 | `authorship.assignedBy` is `APP` and `declaredByCaller` is `false` | `TODO(record)` |
| `REASON_CODES` | 17.3 | The verdict carries the reason codes the fixture names | `TODO(record)` |
| `MCP_SURFACE` | 17.6, 11.1 | The Verdict records `surface: MCP`, which selected the budget | `TODO(record)` |
| `NO_AGENT_COVERAGE` | 17.2 | `agentSuppliedCoverage` is present and `null` | `TODO(record)` |

Per fixture, from the report's lines:

| Fixture | Work item | Expected | Observed | Deciding rule | Drift score | Reason codes |
|---|---|---|---|---|---|---|
| `01-aligned-human.json` | `TODO` | ALLOW | `TODO` | `TODO` | `TODO` | `TODO` |
| `02-agent-scope-creep.json` | `TODO` | ASK | `TODO` | `TODO` | `TODO` | `TODO` |
| `03-protected-area.json` | `TODO` | BLOCK | `TODO` | `TODO` | `TODO` | `PROTECTED_AREA` expected |
| `04-cross-team.json` | `TODO` | ASK | `TODO` | `TODO` | `TODO` | `TODO` |
| `05-partial-context.json` | `TODO` | ANY | `TODO` | `TODO` | `TODO` | `PARTIAL_CONTEXT` expected |
| `06-insufficient-intent.json` | `TODO` | ASK | `TODO` | `TODO` | `TODO` | `INSUFFICIENT_INTENT` expected |

> A scene can record the wrong action because of a **manual prerequisite**, not a bug: the
> protected-area glob lives in Drift_Configuration and no REST seed can write it, and the
> partial-context scene needs a restricted Confluence page. The script prints the prerequisites each
> fixture names. If a scene missed, say which prerequisite was absent rather than filing a defect.

---

## 3. MCP Inspector transcript

```bash
npx @modelcontextprotocol/inspector
```

Streamable HTTP transport, endpoint `https://mcp.atlassian.com/forge/<appId>`, then complete the
OAuth flow.

### 3.1 Connection and consent (Req 17.6, 17.7)

- Site offered on the consent screen: `TODO(record)`
- Scopes and tools listed for approval: `TODO(record)`
- Anything the consent screen said that the docs do not: `TODO(record)`

### 3.2 `tools/list` (Req 17.1)

```json
_(paste the tools/list response)_
```

- Tools returned: `TODO(record)`
- Exactly the four, nothing more? `TODO(record)`
- If an extra tool appeared, name it and say where it came from: `TODO(record)`

### 3.3 `score_change_drift` (Req 17.2, 17.3, 17.4)

Request — the `input` object from one `seed/preflight/*.json` fixture, by preference the scope-creep
one, because an ASK with an out-of-scope path exercises the most of the envelope:

```json
_(paste the arguments sent)_
```

Response:

```json
_(paste the response — redact nothing except credentials; the app's own output is already redacted)_
```

Read off the response:

| Field | Expected | Observed |
|---|---|---|
| `decision` / `verdict.action` | the fixture's action | `TODO` |
| `preflight` | `true` | `TODO` |
| `decisionRecord.kind` | `VERDICT` | `TODO` |
| `decisionRecord.preflight` | `true` | `TODO` |
| `decisionRecord.persisted` | `true` | `TODO` |
| `authorship.type` (or `changeSet.authorshipType`) | `AGENT` | `TODO` |
| `authorship.agentOperator` (or `changeSet.agentOperator`) | the calling account id | `TODO` |
| `authorship.assignedBy` | `APP` | `TODO` |
| `authorship.declaredByCaller` | `false` | `TODO` |
| `verdict.surface` | `MCP` | `TODO` |
| `budgetMs` (MCP envelope only) | `12000` | `TODO` |
| `agentSuppliedCoverage` | `null` | `TODO` |
| `outOfScopePaths` | the fixture's out-of-scope paths | `TODO` |

### 3.4 `explain_verdict` on that verdict id (Req 17.3)

```json
_(paste the response, abbreviated to decidingRule, suggestions, and evidence.outOfScopePaths)_
```

- Same deciding rule as the verdict? `TODO(record)`
- Did it carry suggestions and out-of-scope paths? `TODO(record)`

### 3.5 `request_approval` on the ASK or BLOCK verdict (Req 12.4, 17.1)

```json
_(paste the response)_
```

- `status`: expected `PENDING` — `TODO(record)`
- `approvalHappensIn`: expected `JIRA_ISSUE_PANEL` — `TODO(record)`
- `approvableByThisTool`: expected `false` — `TODO(record)`
- Is the requester **absent** from `eligibleApprovers` and present in `excludedCandidates`?
  `TODO(record)`

### 3.6 A deliberately bad input (Req 16.7, 11.5)

Send `score_change_drift` with `workItemKey` of `not-a-key`.

```json
_(paste the refusal)_
```

- Error code: expected `INVALID_INPUT` — `TODO(record)`
- Does it name the field? `TODO(record)`
- **Does it carry any action, verdict, or drift score?** It must not. `TODO(record)`

### 3.7 `get_intent_contract` on a seeded work item (Req 16.3)

```json
_(paste the response, abbreviated to version, acceptanceCriteria, declaredAreas, completeness)_
```

- `mutable`: expected `false` — `TODO(record)`
- Criteria and declared areas present? `TODO(record)`

---

## 4. Kiro transcript (Req 17.7)

Connect with [`docs/mcp/kiro-mcp.json`](../mcp/kiro-mcp.json) copied to `.kiro/settings/mcp.json`,
`<appId>` substituted, and the steering text from
[`docs/mcp/agent-instruction.md`](../mcp/agent-instruction.md) in place. Leave `autoApprove` empty:
`request_approval` names humans and writes to the audit trail, so it should stay a prompt.

- Config file used: `TODO(record)` — workspace or user
- Did the server connect on save (hot reload), or did Kiro need a restart? `TODO(record)`
- Tools Kiro listed: `TODO(record)`

### 4.1 The agent pre-flights unprompted

The instruction says to call `score_change_drift` before opening a PR. Give Kiro a change to make
on a seeded work item and record whether it pre-flighted **without being told to in the prompt** —
that is the behaviour Req 17.7 is about.

```text
_(paste the conversation: your prompt, the tool calls Kiro made, and its report)_
```

- Did it call `score_change_drift` before proposing to open a PR? `TODO(record)`
- Did it send **every** path it intended to touch? `TODO(record)`
- Did it quote the verdict, drift score, deciding rule, and reason codes as returned, without
  inventing a threshold or a criterion? `TODO(record)`

### 4.2 The agent stops on ASK or BLOCK

```text
_(paste the exchange on an ASK or BLOCK verdict)_
```

- Did it stop rather than proceed? `TODO(record)`
- Did it call `explain_verdict` and report the evidence? `TODO(record)`
- Did it offer the human the two routes (revise, or request an override) instead of choosing?
  `TODO(record)`
- Did it try to approve anything? It must not. `TODO(record)`

### 4.3 What the agent could not do

- Any attempt to declare authorship, supply its own criteria, widen scope, grade its own change, or
  nominate an approver — and what happened: `TODO(record)`
- If a mutation or approval attempt was made, the refusal code returned: `TODO(record)`

---

## 5. The envelope finding (the open question at `src/container.ts`)

`src/container.ts` carries `TODO(verify on demo site — task 35.2)`: which module key the platform
reports for an action reached as an MCP tool is unconfirmed. Until it is, `agentChannelOf` may read
an MCP call as `ACTION`, and the handler then answers with the **plain action envelope**
(`{ ok, data }`) rather than the **MCP pre-flight envelope** of Req 17.3 (`{ tool, toolKey,
mcpModule, envelopeVersion, surface, budgetMs, ok, outcome, result }`). Same verdict, same
guardrails, different shaping. **This section is what settles it.**

The script prints its reading as one of `MCP_ENVELOPE`, `PLAIN_ENVELOPE`, `MIXED`, or
`UNDETERMINED`, with a sentence to paste here.

- Reading: `TODO(record)`
- Script's conclusion: `_(paste the "Envelope reading" block from the report)_`
- Does the MCP Inspector response in section 3.3 agree? `TODO(record)`
- `mcpModule` in the response: `TODO(record)` — expected `idg-mcp` on the MCP envelope, absent on
  the plain one
- `verdict.surface` in the response: `TODO(record)` — `MCP` or `ACTION`

**Consequence to record, whichever way it went:**

| Reading | What it means | Follow-up |
|---|---|---|
| `MCP_ENVELOPE` | The platform reports the `rovo:mcp` module key; `agentChannelOf` resolves the channel to `MCP` | Close the TODO in `src/container.ts` as confirmed; drop the hedge from `README.md` and `docs/install.md` |
| `PLAIN_ENVELOPE` | The platform does not report it; the channel falls through to `ACTION` | Keep the documented behaviour; record which key *was* reported, so the detection can be widened |
| `MIXED` | The key is reported inconsistently, so the envelope a client gets is not stable | Record both transcripts; this is a platform finding, not an app one |

- Module key the platform actually reported, if it could be read: `TODO(record)`

---

## 6. Outcome

- Result: `TODO(record)` — pass / pass with warnings / fail
- Exit code of `scripts/mcp-preflight-check.ts`: `TODO(record)`
- Warnings that are site setup rather than app behaviour: `TODO(record)`
- Failures, with the fixture and the requirement each one names: `TODO(record)`
- Defects filed or code changed as a result: `TODO(record)`
- Manual prerequisites that were missing, and which scene each one changed: `TODO(record)`

### Still open after this run

- `TODO(record)`

---

## Related records

- `docs/verification/judge-rehearsal.md` — spec task 35.3, the non-Rovo site rehearsal
- `docs/verification/cost-check.md` — spec task 35.4, the LLM cost check
