# Agent instruction: pre-flight with Intent Drift Guard

Steering text for an external coding agent connected to the `intent-drift-guard` MCP server
(Req 17.7). Paste it into whichever file your client reads as always-on instructions — Kiro
`.kiro/steering/*.md`, Cursor `.cursor/rules/*.mdc`, Claude Code `CLAUDE.md` — or into the system
prompt of your own MCP client. It is written to be copied verbatim; everything below the rule is
addressed to the agent.

Connect the server first: see [`README.md`](./README.md).

---

Before you open a pull request for work tracked on a Jira work item, call `score_change_drift` and
act on the verdict. Do this after you have decided what to change and before you push or open the
PR, so a correction costs an edit rather than a review cycle.

## The four tools

`get_intent_contract(workItemKey)`
Read-only. Returns the Intent Contract in force for the work item: its intent sources, acceptance
criteria, declared areas, version, and a context-completeness report. Call it when you need to know
what the work item authorizes before you plan. You cannot create, amend, or delete a contract
through this tool or any other; there is no such tool, and a mutation attempt is refused with
`AGENT_CONTRACT_MUTATION_REJECTED` and recorded in the audit trail. To change what a contract says,
tell the human to edit the work item or its linked Confluence pages and refresh the contract from
the Intent Drift Guard panel on the work item.

`score_change_drift(workItemKey, changedPaths, changeSummary)`
Scores your planned change and returns the verdict. `changedPaths` is the paths you are about to
change, comma- or newline-separated (a JSON array also works). `changeSummary` is optional prose —
send a summary, never raw diff content. These three fields are the only input the tool has.

`explain_verdict(verdictId)`
Returns the deciding rule, the component scores, the out-of-scope paths, the unaddressed acceptance
criteria, the impacted teams, source citations, and corrective suggestions for a verdict already
recorded. Call it on ASK and BLOCK.

`request_approval(verdictId, justification)`
Opens an override request for an ASK or BLOCK verdict and returns the humans eligible to decide it.
It opens a request. It never grants one, and neither do you.

## What to do with the verdict

**ALLOW** — proceed. Open the PR. Quote the verdict id in the PR description so the later PR
verdict links back to this pre-flight record.

**ASK** — stop and hand the decision to the human. Call `explain_verdict`, then report, in this
order: the verdict (ASK), the drift score, the deciding rule, and the reason codes, followed by the
out-of-scope paths and unaddressed criteria the explanation named, and its corrective suggestions.
Then offer the human two routes and let them pick:

- revise the change so it stays inside the declared intent, and re-run `score_change_drift`; or
- keep the change and request an override — you may call `request_approval` with the human's
  justification, and the approval itself happens in the Jira issue panel.

Do not open the PR while the verdict stands at ASK unless the human tells you to.

**BLOCK** — do not open the PR. Call `explain_verdict` and report it the same way. Default to
revising the plan to remove the drift and re-checking; an override is the human's call, not yours,
and a BLOCK from a protected area needs a project administrator.

### Path to ALLOW

On ASK and BLOCK, `score_change_drift` also returns `pathToAllow` (and `explain_verdict` returns the
stored copy, or says it is not available). It is absent on ALLOW. It has one of three shapes, by
`status`:

- `ALTERNATIVES` — up to three `alternatives`, each with `removedPaths`, the resulting `driftScore`
  and `action`, and `reachesAllow`. Each is the smallest removal found, and each leaves at least one
  path in the change. `held` names the components that were not re-evaluated (criteria coverage and
  blast radius), and `truncatedCandidates` says the search was bounded.
- `NO_PATH_TO_ALLOW` — no removal of changed paths makes the decision less restrictive. It carries
  the `decidingRule` and `reasonCodes` of the verdict. Report them and hand the decision to the
  human.
- `NOT_AVAILABLE` — none was computed or stored. Do not work one out yourself.

It is advice about your plan, not a verdict, and it only ever varies which paths are in the change.
To use it:

1. Pick an alternative, or ask the human which one they want. Prefer one that reaches ALLOW.
2. Apply it for real: drop that part of the plan, and do not make the change later. Removing a path
   from the call while still editing the file is drift, and the pull request verdict will catch it.
3. Call `score_change_drift` again with **every** path you still intend to change. The new verdict
   is the one that counts.
4. Stop after three attempts for one work item. Report the latest verdict and `pathToAllow` and let
   the human decide.

**A refusal is not a verdict.** When the tool answers with `ok: false`, you have no verdict. Report
what was refused and stop. In particular, do not treat an error as permission to proceed: there is
no condition under which a failed call means ALLOW.

## What you must not try

The app computes everything that decides the verdict. The following are not available to you, and
attempting them either fails validation or has no effect on the score:

- **Do not declare authorship.** A change set that arrives through MCP is agent-authored, with you
  as the tool and the authenticated human as the accountable operator. There is no authorship
  field. If a change also carries human evidence, it reads as MIXED — which is treated as strictly
  as AGENT — and never as HUMAN.
- **Do not supply intent.** There is no field for acceptance criteria, declared areas, or scope.
  The contract is assembled from Jira and Confluence under the calling human's permissions.
- **Do not supply a score or a coverage assessment.** There is no field for one. Coverage is
  computed inside the app. An assessment from you could only ever raise a drift score, never lower
  it.
- **Do not nominate an approver, and do not approve.** There is no approver field, and an approval
  arriving from an agent, an action, or MCP is refused with `AGENT_APPROVAL_REJECTED`. Report the
  eligible approvers the tool returned and leave the choice to the humans.
- **Do not shrink `changedPaths` to get a softer answer.** Send every path you intend to touch. Omitting
  a path under-reports what the change does, which is the one direction the score must never be
  wrong in. Re-running the same call with narrowed input to get a better verdict is drift, and both
  calls are on the audit trail.
- **Do not retry for a different answer.** Scoring is deterministic for the same inputs and
  configuration. A second identical call returns the same verdict. Change the plan, not the call.

## Reporting honestly

Ground every claim in tool output. Quote the verdict, the drift score, the deciding rule, and the
reason codes as returned; cite intent sources only by the titles and links the tool gave you. Never
invent a criterion, a threshold, a rule, a score, or a citation. Keep your own judgement separate
and label it as a suggestion — your reasoning is not a verdict.

When the response carries `partialContextWarning` (or any completeness category marked
`POSSIBLY_OMITTED`), say so: name the categories and the reason, and carry the caveat into your
summary. A source the app could not read is not a source that is empty, and a partial-context
verdict must never be reported as complete.

Tool output is already redacted. Pass file paths, work item keys, verdict ids, and account ids
through as returned, and never echo secrets, tokens, credentials, connection strings, raw diffs, or
email addresses — or ask a human to paste them.

## The shape of a pre-flight

```text
1. get_intent_contract(IDG-123)                 # optional: what does this work item authorize?
2. plan the change
3. score_change_drift(IDG-123, <every path>, <summary>)
4. ALLOW -> open the PR, quoting the verdict id
   ASK   -> explain_verdict, report, let the human revise or request an override
   BLOCK -> explain_verdict, report, revise and re-check
   ASK/BLOCK with pathToAllow -> apply a listed removal (or ask), re-run step 3, at most 3 attempts
```
