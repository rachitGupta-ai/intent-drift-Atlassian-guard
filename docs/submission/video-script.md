# Demo video script: Intent Drift Guard (about 4:30)

A timed script and shot list for the Codegeist 2026 demo video. It follows the scenes in
[`../walkthrough.md`](../walkthrough.md) and uses the seeded fixtures in `seed/preflight/`.
Narration is written to be read at 130 to 140 words a minute, which leaves gaps for the on-screen
action. Each block is sized to its time slot.

| Time | Scene | Walkthrough scene |
|---|---|---|
| 0:00 to 0:30 | 1. The problem | none |
| 0:30 to 1:00 | 2. The contract in the panel | 1 |
| 1:00 to 2:00 | 3. Pre-flight from Kiro over MCP: ASK, Path_To_Allow, ALLOW | 2 |
| 2:00 to 2:45 | 4. Protected-area BLOCK, and approvals an agent or the requester cannot give | 3 and 4 |
| 2:45 to 3:30 | 5. The gate stops the transition until a second person approves | 6 |
| 3:30 to 4:10 | 6. Dashboard, insights, and partial context | 5 |
| 4:10 to 4:30 | 7. Trust and evaluation, closing | after the scenes |

## Before you record

This video is recorded on the **development install** on the demo site `one-atlas-qnyz.atlassian.net`.
Judges install the production link, not that site. Say so in the video description.

**Nothing below has been recorded as verified on a live site.** `docs/verification/mcp-preflight.md`
and `cost-check.md` are unfilled templates, and the seed script has only run against test doubles.
Rehearse every scene once end to end before the real take.

### Accounts and data

- [ ] **Two Atlassian accounts** on the demo site. The second one is a **Jira project administrator**
      of the demo project, and is not the account that raises the override. Scenes 4 and 5 need it.
      Open the second account in a separate browser profile so you can switch without signing out.
- [ ] Demo data exists: a company-managed project with work items that match the fixtures in
      `seed/preflight/` (`IDG-3` scope creep, `IDG-4` protected area, `IDG-6` partial context are the
      keys used in the fixtures; check yours). Either `npm run seed` has run, or you made the work
      items by hand (see the testing instructions in [`devpost.md`](./devpost.md)).
- [ ] **The panel is hidden until you reveal it, and the reveal is rehearsed.** Jira's new issue view
      hides a Forge issue panel by default. On each work item you show (scenes 2, 4, 5, and 6),
      open the issue's three-dot menu (**⋯**, top right of the issue view, beside the watch and share
      icons) or the **Apps** button and pick **Intent Drift Guard**. The panel then renders above the
      **Activity** section. Practise it until it fits the six seconds scene 2 gives it (0:30 to 0:36).
      A Jira admin can make issue panels visible by default; see
      [Atlassian's guide for enabling issue panels by default](https://community.developer.atlassian.com/t/enabling-jira-issue-panels-by-default-a-guide-for-jira-administrators/91322).
- [ ] **Calibration minimum set to `0`** on the admin page (**Jira → Apps → Intent Drift Guard
      Config → Decision thresholds → Calibration minimum (verdicts)**). Without it a threshold-derived
      BLOCK is softened to ASK on a fresh site.
- [ ] **Protected area `**/auth/**`** added under **Protected areas → Protected path patterns (one per
      line)**, saved with **Replace the protected path patterns**. Both saves need a work item key in
      **Reference work item key**.
- [ ] The **Intent Drift Guard gate** validator is on one transition (the move into Done) of the demo
      workflow, and the workflow is **published** (`docs/install.md` §5.5).
- [ ] Do not score `IDG-4` again between scene 4 and scene 5. A new verdict needs its own approval, and
      the gate reads the latest one.
- [ ] One work item links a Confluence page your demo account cannot read (scene 6), or has no
      Confluence page at all.
- [ ] Spend is fine: the defaults are $15 a month and 200 calls a day. Check the **LLM spend** section
      of the admin page so a cap does not thin out the explanation mid-take.

### Tools and the agent

- [ ] **Rovo is enabled** for the site and the **Intent Drift Guard** agent is enabled and not on the
      blocklist (**Atlassian Administration → AI and Rovo**).
- [ ] **MCP tools enabled** under **Atlassian Administration → Apps → Sites → *the site* → Connected
      apps → Intent Drift Guard → Details**, using **Enable tools**.
- [ ] Kiro has the server in `.kiro/settings/mcp.json`, with the endpoint
      `https://mcp.atlassian.com/forge/06837cf2-62b4-42f7-bd4e-2fc1474a8c0b` (copy
      `docs/mcp/kiro-mcp.json`). The OAuth consent has already been completed, so the take does not
      show it. `autoApprove` stays empty so Kiro asks before `request_approval`.
- [ ] The steering text from `docs/mcp/agent-instruction.md` is in `.kiro/steering/`.
- [ ] Kiro's tool list shows **exactly four tools**: `get_intent_contract`, `score_change_drift`,
      `request_approval`, `explain_verdict`.
- [ ] **Path_To_Allow rehearsed on the exact fixture you will use.** It lists a removal only when
      dropping paths alone brings the score under the ASK threshold. If your rehearsal returns
      `NO_PATH_TO_ALLOW`, pick a work item where one out-of-scope path is the only drift. The eval
      report shows that removal reaches ALLOW in 9 of 18 scope-creep cases, not all of them.

### Screen and safety

- [ ] **1080p** (1920 by 1080), browser zoom 125% so panel text is readable, one monitor captured.
- [ ] **Clear notifications**: do-not-disturb on, email and chat closed, no browser notification
      prompts, no other tabs visible, bookmarks bar hidden.
- [ ] **No secrets on screen.** No API token, no `ATLASSIAN_*` variable, no `.env` file, no OAuth
      token, no cookie or session value. **Do not show a terminal with environment variables.** If you
      show the eval report, show the committed file `eval/results/v1-20260131.md`, not a shell.
- [ ] No employer account, employer email, or unrelated tenant name visible in the browser profile
      menu, the Jira avatar menu, or the Kiro account menu.
- [ ] Do not paste the install link or any signed URL into the take. It is on the end card and in the
      description instead.

## Scene 1: The problem (0:00 to 0:30)

**Screen:** The Jira work item **Cache catalogue read responses** (or your equivalent), showing the
description, **Declared areas**, and **Acceptance criteria** headings. Then a Kiro window with an
agent that has a finished diff touching `infra/terraform/edge.tf` and `package-lock.json`.

**Actions**
1. 0:00: Hold on the work item for 5 seconds, scrolling slowly past the declared areas.
2. 0:12: Cut to Kiro showing the agent's list of changed files, with the two out-of-scope paths
   visible.

**Narration** (about 65 words)

> AI agents open pull requests faster than anyone can check them against the ticket. This ticket
> says catalogue caching. The agent also changed the edge deployment and the lock file. Review finds
> that late, or never. Intent Drift Guard moves the check before the pull request. It scores a change
> against the intent declared in Jira and Confluence, and answers allow, ask, or block.

## Scene 2: The contract in the panel (0:30 to 1:00)

**Screen:** The same work item, with the **Intent Drift Guard** issue panel open.

**Actions**
1. 0:30: Open the work item. Reveal the panel first: open the three-dot menu (**⋯**, top right,
   beside the watch and share icons) or the **Apps** button and pick **Intent Drift Guard**. Then
   scroll to the panel above the **Activity** section.
2. 0:36: Point to the contract version, then the sources with links.
3. 0:43: Point to the acceptance criteria, then the declared areas.
4. 0:50: Point to the completeness report. Leave the cursor on it for two seconds.

**Narration** (about 70 words)

> The app assembles an intent contract from the work item, its epic, its links, and the linked
> Confluence page. It is versioned and hashed. Here are the sources, the acceptance criteria, and
> the declared areas. This report says which sources the app could not read. Everything runs as me,
> through the signed-in user's permissions, so the app can see no more than I can, and it says when
> something is missing.

## Scene 3: Pre-flight from Kiro over MCP (1:00 to 2:00)

**Screen:** Kiro, split with the Jira work item on the right if space allows.

**Actions**
1. 1:00: Show Kiro's MCP panel listing the four tools. Hold for 3 seconds.
2. 1:05: Type the prompt: `Implement IDG-3. Before you open a pull request, pre-flight the change
   with Intent Drift Guard.` (use your own work item key). Press enter.
3. 1:12: Kiro asks to run `score_change_drift`. Show the arguments (the five paths from
   `seed/preflight/02-agent-scope-creep.json`), then approve the call.
4. 1:22: The result arrives: **ASK**. Point to the out-of-scope paths
   (`infra/terraform/edge.tf`, `.github/workflows/release.yml`, `package-lock.json`) and to
   `authorshipType: AGENT`.
5. 1:32: Point to `pathToAllow`: the alternative that removes those paths, its resulting score, and
   `reachesAllow`. Say that it is advice, not a verdict.
6. 1:42: The agent drops the three paths and calls `score_change_drift` again. Approve the call.
7. 1:50: The result is **ALLOW**. The agent says it is now safe to open the pull request. Do not
   actually open one.

**Narration** (about 130 words)

> Here is the same ticket from an agent's side. Kiro is connected to the app's MCP endpoint, with
> four tools and no tool that approves anything. Before the pull request, the agent calls score
> change drift with the paths it plans to touch.
>
> The answer is ask. The app names the three paths outside the declared areas, and it read the
> change as agent-authored. A client cannot declare itself human. Then path to allow: which planned
> paths, if left out, would make the verdict less restrictive. It is advice, and the revised plan is
> scored again.
>
> The agent drops those paths and asks again. Allow. The mistake cost an edit, not a review cycle.
> Hard rules still beat scores, and a timeout or an error never produces allow.

**If the take returns `NO_PATH_TO_ALLOW`:** keep the take and change the narration for the last two
paragraphs: "No removal of paths alone helps here, and the app says so, with the deciding rule. That
is the honest answer." Then call `explain_verdict` and show its suggestions. The example in
`docs/mcp/README.md` shows this case.

## Scene 4: Protected area, and approvals nobody can fake (2:00 to 2:45)

**Screen:** Kiro, then the Jira panel for the protected-area work item (`IDG-4` in the fixtures),
then the same panel signed in as the requester.

**Actions**
1. 2:00: In Kiro, run `score_change_drift` with the paths from `seed/preflight/03-protected-area.json`
   (including `src/auth/tokenVerifier.ts`). Approve the call.
2. 2:07: The result is **BLOCK** with the reason code `PROTECTED_AREA`. Point to the reason code. Say
   that the score is low and it does not matter.
3. 2:15: Switch to the Jira work item `IDG-4`. Reveal the panel first (three-dot menu **⋯** or the
   **Apps** button, then **Intent Drift Guard**). Show the BLOCK card and the Jira comment the app
   added.
4. 2:22: Click the **Request an override of the BLOCK verdict** button, type a justification of at least 20
   characters, and click **Submit the override request**.
5. 2:30: With the **same account**, click **Approve override**. Show the refusal
   (`SELF_APPROVAL_REJECTED`).
6. 2:37: Back in Kiro, show the tool list once more: `request_approval` can open a request, and
   there is no tool that approves one.

**Narration** (about 95 words)

> Now a change that touches an auth path. The verdict is block, and the reason code is protected
> area. The score is low, and it does not matter: a hard rule is the first step in the decision
> chain, and a calibration period never softens it.
>
> An override needs a human. I raise one with a justification, and then I try to approve my own
> request. Refused. An agent cannot approve either: the request approval tool only opens a request,
> and an agent-origin approval is rejected and audited. Approval needs a different person, in the
> Jira panel.

## Scene 5: The gate stops the transition (2:45 to 3:30)

**Screen:** The `IDG-4` work item in the company-managed project, the transition control, then the
second account's browser profile.

**Actions**
1. 2:45: As the requester, click the gated transition (into Done). Jira shows the refusal. Read the
   message: it names the verdict, `BLOCK`, and its reason codes, and points to the panel.
2. 2:55: Try again. It is refused again, because a request is not an approval.
3. 3:02: Cut to the second account's profile. Open the same work item and reveal the panel first if
   it is not showing (three-dot menu **⋯** or the **Apps** button, then **Intent Drift Guard**). Click
   **Approve override**.
4. 3:12: Cut back to the first account. Try the transition a third time. It goes through.
5. 3:20: Show the panel: the verdict is still BLOCK in the record, and the approval is a separate,
   attributed event.

**Narration** (about 100 words)

> The panel advises. The gate enforces. This workflow validator is on the transition into Done.
> The first attempt is refused, and the message names the block and its reasons without leaking any
> contract text.
>
> A pending request is not an approval, so the second attempt is refused too. Now a second person,
> a project administrator, approves. The third attempt goes through. The verdict is still block in
> the record; the approval is a separate, attributed event.
>
> The gate reads only stored state. It calls no model and spends nothing, and if anything about it
> fails, it refuses instead of guessing.

## Scene 6: Dashboard, insights, and partial context (3:30 to 4:10)

**Screen:** **Jira → Apps → Intent Drift Guard Metrics**, then the partial-context work item.

**Actions**
1. 3:30: Open **Intent Drift Guard Metrics**. Point to the headline rates, then the split by
   authorship type.
2. 3:38: Point to the **gate failures** figures, which now count the two refused attempts, and to the
   drift-caught-before-review figure.
3. 3:46: Scroll to the insights (rapid approvals, approver concentration, repeat drifters). One
   second each, no explanation.
4. 3:52: Open the work item that links the page your account cannot read (`IDG-6` in the fixtures).
   Reveal the panel first (three-dot menu **⋯** or the **Apps** button, then **Intent Drift Guard**).
   Show the completeness report with a `POSSIBLY_OMITTED` category and its reason.
5. 4:00: Score any change. Point to `PARTIAL_CONTEXT` on the verdict and the warning in the panel.

**Narration** (about 80 words)

> The dashboard turns decisions into governance: drift rate, override rate, who approves, which
> agent accounts keep drifting, and how many failures the gate stopped. It shows only records the
> viewer may read.
>
> One more thing most tools skip. This work item links a page I cannot read. The report marks that
> category as possibly omitted, with the reason, and the verdict is tagged partial context.
> The app says it could not tell, instead of treating silence as nothing there.

## Scene 7: Trust and evaluation, closing (4:10 to 4:30)

**Screen:** The committed report `eval/results/v1-20260131.md` on GitHub (the baselines table), then
the end card.

**Actions**
1. 4:10: Show the baselines table: the `keyword-overlap`, `scope-only`, and `deterministic-coverage`
   rows. Do not open a terminal.
2. 4:20: End card: project name, the repository
   `github.com/rachitGupta-ai/intent-drift-Atlassian-guard`, and "Install link in the description".

**Narration** (about 50 words)

> On 114 labelled cases, keyword overlap flags everything, and scope-only misses more than half the
> drift. Our own hundred percent is a consistency check, so the baselines are the evidence. 3091
> tests, Forge-hosted models only, every call as the user, and no failure path that allows.
> Intent Drift Guard.

## After recording

- [ ] Total length between 4:15 and 4:45. If a scene runs over, cut from scene 6 first.
- [ ] Watch the whole video once with sound off: every action and result should be readable.
- [ ] Watch it once looking only at the edges of the screen for tokens, emails, tenant names, and
      notifications.
- [ ] Put the description: the install link (it is on the public repository README), the repository
      URL, and the line "Recorded on a development install; the judges' link is the production
      deployment."
- [ ] Do not claim anything on screen or in narration that the scene did not show. In particular, if
      scene 3 returned `NO_PATH_TO_ALLOW`, use the alternate narration.
