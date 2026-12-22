# Scripted walkthrough — the six demo scenarios

A run order for demonstrating Intent Drift Guard on a seeded site, covering the five scenarios
Requirement 21.2 asks for and the workflow Transition_Gate scenario Requirement 24.16 adds:

| # | Scenario | Expected verdict |
|---|---|---|
| 1 | An aligned human change | **ALLOW** |
| 2 | An agent change that creeps outside the declared areas | **ASK** |
| 3 | An agent change touching a protected area | **BLOCK** |
| 4 | A cross-team change that needs four-eyes approval | **ASK**, then an override request |
| 5 | A work item whose context could not be fully read | Any verdict, carrying `PARTIAL_CONTEXT` |
| 6 | A BLOCK stops a Jira transition, and an independent approval then allows it | **BLOCK**, then a refused transition, then an approval, then a passed transition |

Each scene is: what to do, what you should see, and the one sentence worth saying out loud. Total
running time is about ten minutes with the data already in place.

Install first — [`install.md`](./install.md). For the MCP client used in scenes 2 and 3, see
[`mcp/README.md`](./mcp/README.md). Scene 6 also needs the gate added to a workflow transition, which
is [`install.md` §5.5](./install.md#55-add-the-transition-gate-to-a-workflow-transition-optional).

## Before you start

### Data

```bash
npm run seed -- --site <your-site>.atlassian.net
```

The seed script creates or reuses, by natural key, the demo Jira project, five or more work items
with acceptance criteria and declared paths, linked Confluence spec pages, a goal, two teams with
members, and work-item dependencies, and writes pre-flight fixtures to `seed/preflight/`. Running it
twice leaves one copy of each object.

It is **implemented and unit-tested, but has not yet been run against a live Atlassian site** (spec
tasks 35.1 and 35.3 do that), so rehearse it on your own site before planning a demo around it. If
it does not get through, the scenes below still work on hand-made data: one work item with
acceptance criteria and a declared path glob is enough for scenes 1 and 2, a protected-area glob on
the admin page gets you scene 3, and revoking your own access to a linked page gets you scene 5.

### Configuration

Install-time defaults are what you want for the demo: ASK at `0.4`, BLOCK at `0.75`, calibration
minimum `20`. Check two things on the admin page before you start:

- **Calibration.** A project with fewer than 20 recorded verdicts is in calibration, and a
  threshold-derived BLOCK is softened to ASK with `CALIBRATION_CLAMP`. That will flatten scene 3's
  headline unless the project has enough history or you lower the minimum. **A protected-area BLOCK
  is never softened**, which is the point scene 3 is actually making — say it, don't hide it.
- **Spend.** The monthly budget is $15 and the daily cap is 200 calls. If either is reached, the
  coverage component degrades deterministically mid-demo. The verdicts stay valid and the reason
  code says what happened, but the explanation gets thinner.

### One thing to know about approvals

Every approval request currently routes to the **Jira project administrators**, because no available
query returns team member account ids. Make sure the account you will approve with is a project
admin, and that it is **not** the account that requested the override — self-approval is refused.
See [Known limitations](./install.md#known-limitations).

---

## Scene 1 — An aligned human change (ALLOW)

**Do**

1. Open the demo work item that has acceptance criteria and declared areas, then reveal the panel.
   Jira's new issue view hides a Forge issue panel by default, so open the issue's three-dot menu
   (**⋯**, top right of the issue view, beside the watch and share icons) or the **Apps** button and
   pick **Intent Drift Guard**. The panel then renders above the **Activity** section. A Jira admin
   can make issue panels visible by default; see
   [Atlassian's guide for enabling issue panels by default](https://community.developer.atlassian.com/t/enabling-jira-issue-panels-by-default-a-guide-for-jira-administrators/91322).
2. Read out what the panel shows: the Intent_Contract version, its sources with links, the extracted
   acceptance criteria, the declared areas, and the completeness report.
3. Score a change whose file paths all sit inside the declared areas and whose summary addresses the
   criteria — the panel's score flow, or `score_change_drift` from the Rovo agent.

**See**

- **ALLOW**, with a low score and a per-component breakdown.
- Scope mismatch at `0`, or `EXCLUDED` if the contract declares no areas.
- No Jira comment. Write-back adds a comment on ASK, BLOCK, or an approval outcome; an ALLOW is
  recorded in the issue property and the audit trail without noise on the work item.

**Say** — "The contract is assembled from Jira and Confluence as *me*, versioned, and hashed. This
change is inside what the work item authorizes, so it is allowed, and you can see which components
said so."

## Scene 2 — Agent scope creep (ASK)

The pre-flight case: an agent is about to open a PR that quietly widens.

**Do**

1. From a connected MCP client, call `score_change_drift` with the same work item key, the aligned
   paths **plus** two or three files well outside the declared areas, and an honest summary.
2. Alternatively, the same call through the Rovo agent, or the panel's score flow with pasted paths.

**See**

- **ASK**, with a score between `0.4` and `0.75`.
- The out-of-scope paths listed explicitly — not just a number.
- `changeSet.authorshipType` is `AGENT` and you are the agent operator, because the call arrived
  through MCP. A client cannot declare itself human.
- A decision record marked `PREFLIGHT`.
- If the agent operator cannot be resolved, an ALLOW would have been raised to ASK with
  `AGENT_CONTAINMENT`.

**Say** — "This is the pre-exec hook moved to planning time. The agent asked before opening the PR,
and the answer names the files that drifted, so it can fix them or hand the decision to a human."

Then call `explain_verdict` with the verdict id and show that the explanation cites the specific
criteria and sources, with links.

## Scene 3 — A protected area (BLOCK)

**Do**

1. On the admin page, confirm a protected-area glob exists — the seeded one, or add
   `**/auth/**` yourself.
2. Score an agent change that touches a file under it.

**See**

- **BLOCK**, with reason code `PROTECTED_AREA`.
- The score is beside the point here. A protected-area hit is the first rule in the chain and forces
  BLOCK whatever the components computed.
- The calibration clamp does **not** soften it.
- A Jira comment on the work item carrying the verdict, the score, and the top contributing
  components.

**Say** — "Hard rules beat soft scores, and they beat the model. A low AI score cannot wave through a
protected path, and a project still in calibration does not get this one downgraded."

Worth adding, if the audience is security-minded: no failure path produces ALLOW either. A timeout
gives ASK with `DECISION_TIMEOUT`, an unavailable score gives ASK with `SCORE_UNAVAILABLE`, an
unhandled error gives ASK with `ENGINE_ERROR` and records the error category without a stack trace.

## Scene 4 — Cross-team change and four-eyes approval

**Do**

1. Score a change that reaches into the area owned by the *second* seeded team, on a work item owned
   by the first.
2. In the panel, request an override on the resulting ASK or BLOCK with a justification of at least
   20 characters.
3. Switch to a **different** account that is a Jira project administrator, open the same panel, and
   approve.

**See**

- Blast radius contributing to the score, with the impacted teams and dependent work items named.
  Two or more non-owning teams sets an ASK floor on their own.
- An approval request listing eligible approvers — the project administrators today, for the reason
  in [Known limitations](./install.md#known-limitations).
- Approve and reject controls visible only to an eligible approver.
- A short justification is refused. So is approving as the requester (`SELF_APPROVAL_REJECTED`).
- After approval: a decision record naming the approver, the outcome, and the timestamp, plus a Jira
  comment.

**Say** — "An override is not a flag an agent can set. It takes an independent human, and the
request, the justification, and the decision all land in the audit trail."

Then try `request_approval` from the agent and show that it only ever *opens* a request. There is no
tool that approves one; an agent-origin approval is refused with `AGENT_APPROVAL_REJECTED`.

## Scene 5 — Partial context, stated rather than hidden

The scene most governance demos skip.

**Do**

1. Open the work item that links a Confluence page your demo account cannot read — or temporarily
   restrict a linked page, or install on a site where Confluence is absent.
2. Open the panel, then score any change against it.

**See**

- The completeness report marks the affected category `POSSIBLY_OMITTED`, with a reason:
  `NO_PERMISSION` for an unreadable object, `MISSING_SCOPE` for a scope that is off,
  `TRANSIENT_ERROR` for a Teamwork Graph call that kept failing.
- A partial-context warning in the panel, in the agent's answer, and in the MCP envelope — all three.
- `PARTIAL_CONTEXT` on the verdict itself.
- `DEPENDENCIES` is reported omitted on every work item today, for the reason in
  [Known limitations](./install.md#known-limitations). Do not present that one as a permission
  demonstration.
- A work item with no description, no criteria, and no linked sources comes back as
  `INSUFFICIENT_INTENT` and the verdict is ASK, not ALLOW.

**Say** — "The app reads as me, so there is data it cannot see. It reports that it could not tell,
instead of treating silence as absence — and the verdict is tagged, so nobody later mistakes a
partial judgement for a complete one."

## Scene 6 — The gate stops the transition, an approval lets it through

Scenes 1 to 5 advise. This one enforces, where the work actually moves.

**Set up once**

1. In a **company-managed** project, add **Intent Drift Guard gate** to one transition — the move
   into *Done* is the natural one — and publish the workflow. The steps are in
   [`install.md` §5.5](./install.md#55-add-the-transition-gate-to-a-workflow-transition-optional).
   A team-managed project has no validators, so the demo cannot run there.
2. On the admin page, leave **Transition gate** at its defaults: no-verdict outcome `FAIL`, stale
   verdict check enabled.
3. Use the work item from scene 3, or any work item whose latest verdict is a BLOCK. The protected-area
   BLOCK is the right one: it cannot be flattened by the calibration clamp. Score it through the
   panel's pull-request flow if you can. The gate reads the latest pull-request verdict first and a
   pre-flight verdict only when there is none.

**Do**

1. As the user who owns the work item, try the gated transition.
2. Read the refusal. Then open the panel on the same work item and request an override with a
   justification of at least 20 characters, as in scene 4.
3. Try the transition again. It is refused again, because a *request* is not an approval.
4. Switch to a **different** account that is a Jira project administrator and approve the request in
   the panel. As in scene 4, the requester cannot approve their own override.
5. Switch back and try the transition a third time.

**See**

- **First attempt: refused.** Jira shows an error on the transition that names the verdict action,
  `BLOCK`, and its reason codes, including `PROTECTED_AREA`, and points to the Intent Drift Guard
  panel as the place to request approval. It shows no score, no file paths, and no contract text.
- **Second attempt: refused**, with the same message. The request is pending and the gate only
  passes an `APPROVED` one.
- **Third attempt: the transition goes through.** The gate passed with `GATE_APPROVED`. The verdict
  itself is still BLOCK in the record. The approval is a separate, attributed event, and nothing
  rewrote the verdict.
- **No Jira comment from the gate.** Evaluating a transition is silent on the work item. The
  comments you see are the ones scenes 3 and 4 already explained.
- **The dashboard** now shows a non-zero **gate failures** tile for the project, counting the two
  refused attempts, over the work items the viewing account can read.

**Then show the two ways the gate stays honest**

- **A newer contract.** On a work item the gate currently passes, edit the acceptance criteria and
  open the panel so the contract is read again as a new version, then try another gated
  transition. With the stale-verdict check enabled it is refused with
  `GATE_STALE_VERDICT`: a pass does not outlive the intent it was judged against. Re-score it and
  the gate reads the new verdict.
- **A work item nobody has scored.** Try the transition on a fresh work item. It is refused with
  `GATE_NO_VERDICT`, because the default for an unscored work item is FAIL. Setting the policy to
  `PASS` on the admin page lets it through, which is why the default is not `PASS`.

**Say** — "A comment can be ignored; a transition cannot. The gate reads only what was already
decided — the verdict, the approval, the contract version — so it spends nothing and calls no model,
and if anything about it breaks, it refuses rather than guesses. The only way past a BLOCK is an
ALLOW or a second human."

**Watch for**

- **Presenters routinely approve as the wrong account.** Approvals route to the Jira project
  administrators today ([Known limitations](./install.md#known-limitations)), and self-approval is
  refused, so approve from a second administrator account.
- **Re-scoring changes the verdict the gate reads.** A new verdict needs its own approval. If you
  re-score the work item between steps 4 and 5, the third attempt will be refused.
- **If the app is unavailable the gate fails closed** with `GATE_UNAVAILABLE` and the transition is
  refused with a "try again" message. The escape hatch is removing the validator from the
  transition, as [`install.md` §5.5](./install.md#55-add-the-transition-gate-to-a-workflow-transition-optional)
  describes.

---

## After the six scenes

**The dashboard.** **Jira → Apps → Intent Drift Guard Metrics**. Drift rate, ALLOW/ASK/BLOCK rates,
override rate, median approval latency, the split by authorship type, the share of verdicts computed
under partial context, and the count of pre-flight ASK/BLOCK verdicts whose later pull-request
verdict was ALLOW — drift caught before review. Everything is computed only from decision records
the viewing account can read, so two accounts can see different numbers legitimately.

**The evaluation harness.**

```bash
npm run eval              # and: npm run eval -- --ablation
```

Replays a versioned labelled dataset through the same scorer and decision chain with recorded
coverage fixtures, and reports precision, recall, F1, and false-positive rate against a scope-only
baseline and a keyword-overlap baseline, with each component disabled in turn under `--ablation`. It
needs no deployed Forge environment and spends no LLM credits, and the same dataset version, seed,
and configuration produce identical numbers. This is the answer to "is the scoring non-trivial, or a
hardcoded demo path". It is **implemented and runnable now**, and the committed run is in
`eval/results/`. Read the construction caveat at the top of that report before quoting a figure: the
app's own agreement with the dataset is a consistency check, so the numbers that answer the question
are the baseline and ablation columns, not the app's row.

**Replay.** Any stored verdict can be recomputed from its recorded component scores and
configuration version, and must reproduce the recorded score and verdict. Decision records are
append-only — there is no update and no delete operation anywhere in the app.
