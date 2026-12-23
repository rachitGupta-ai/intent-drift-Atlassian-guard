# Intent Drift Guard demo: cue sheet

Narration: narration.m4a (voice Daniel, 178 words a minute, total 4:49; Codegeist asks for less than 5 minutes).

Slides come from intent-drift-guard-slides.pptx. The live scenes follow docs/submission/video-script.md: run its **Before you record** checklist first (calibration minimum 0, protected area `**/auth/**`, the gate on the Done transition, a second project-admin account, no secrets on screen).

If the S4 take returns `NO_PATH_TO_ALLOW`, the S4 narration no longer matches: rehearse Path_To_Allow on the exact fixture first, as the video script says.

| Start | End | Seg | What to show on screen |
|---|---|---|---|
| 0:00 | 0:22 | S1 | SLIDES 1-2: title, then the problem |
| 0:23 | 0:43 | S2 | SLIDE 3: the solution |
| 0:44 | 1:10 | S3 | LIVE (video scene 2): IDG-3 in Jira, reveal the panel, walk the contract |
| 1:11 | 1:58 | S4 | LIVE (video scene 3): Kiro pre-flight over MCP: ASK, Path_To_Allow, then ALLOW |
| 1:59 | 2:35 | S5 | LIVE (video scene 4): IDG-4 protected-area BLOCK, then a refused self-approval |
| 2:36 | 3:10 | S6 | LIVE (video scene 5): the workflow gate on IDG-4 |
| 3:11 | 3:34 | S7 | LIVE (video scene 6): Intent Drift Guard Metrics, then partial context on IDG-6 |
| 3:35 | 3:45 | S8 | SLIDE 4: key features (switch back to the deck) |
| 3:46 | 4:16 | S9 | SLIDE 5: security, a hijacked agent |
| 4:17 | 4:31 | S10 | LIVE (video scene 7): eval/results/v1-20260131.md on GitHub, the baselines table |
| 4:32 | 4:48 | S11 | SLIDE 6: roadmap, then close |

## Shot list (every on-screen action, in order)

| At | Seg | Action |
|---|---|---|
| 0:05 | S1 | Click to slide 2 |
| 0:44 | S3 | Open IDG-3. Reveal the panel: the issue's ⋯ menu or Apps > Intent Drift Guard |
| 0:46 | S3 | The panel renders above Activity; scroll to it |
| 0:57 | S3 | Point to the contract version, then the sources with links |
| 1:02 | S3 | Point to the acceptance criteria, then the declared areas |
| 1:03 | S3 | Point to the completeness report; hold the cursor there |
| 1:11 | S4 | Kiro: show the MCP panel listing the four tools |
| 1:20 | S4 | Type: 'Implement IDG-3. Before you open a pull request, pre-flight the change with Intent Drift Guard.' Press enter |
| 1:29 | S4 | Show the five paths in the arguments (seed/preflight/02-agent-scope-creep.json), approve the call, wait for the result |
| 1:32 | S4 | Result: ASK. Point to the three out-of-scope paths, then authorshipType: AGENT |
| 1:39 | S4 | Point to pathToAllow: the removal, its resulting score, reachesAllow |
| 1:48 | S4 | The agent drops the three paths and calls score_change_drift again |
| 1:51 | S4 | Approve the call; the result is ALLOW. Do not open a pull request |
| 1:59 | S5 | Kiro: run score_change_drift with the paths from seed/preflight/03-protected-area.json (includes src/auth/tokenVerifier.ts); approve the call |
| 2:02 | S5 | Result: BLOCK. Point to the reason code PROTECTED_AREA |
| 2:15 | S5 | Switch to IDG-4 in Jira, reveal the panel, show the BLOCK card and the app's Jira comment |
| 2:19 | S5 | Request an override of the BLOCK verdict, type a justification of 20+ characters, Submit the override request |
| 2:25 | S5 | Same account: click Approve override. Show SELF_APPROVAL_REJECTED |
| 2:35 | S5 | Kiro: show the tool list once more; no tool approves anything |
| 2:36 | S6 | As the requester, click the gated transition into Done |
| 2:43 | S6 | Jira shows the refusal: BLOCK, its reason codes, and a pointer to the panel |
| 2:48 | S6 | Try the transition again |
| 2:54 | S6 | Switch to the second account (project admin), open IDG-4, reveal the panel, Approve override |
| 3:00 | S6 | Back to the first account; try the transition a third time |
| 3:10 | S6 | Show the panel: the BLOCK verdict and the separate approval event |
| 3:11 | S7 | Jira > Apps > Intent Drift Guard Metrics: headline rates, split by authorship, gate failures |
| 3:18 | S7 | Open IDG-6 (links a page you cannot read) and reveal the panel |
| 3:22 | S7 | Point to the POSSIBLY_OMITTED category and its reason; score any change |
| 3:30 | S7 | Point to PARTIAL_CONTEXT on the verdict and the panel warning |
| 4:17 | S10 | Show the baselines table: keyword-overlap, scope-only, deterministic-coverage rows. No terminal |
| 4:43 | S11 | Hold on the closing line |

## Narration text

**S1 (0:00)** Every team now has AI coding agents writing changes. They are fast, but they drift. This ticket asks for catalogue caching. The agent's plan also changes the edge deployment, the release pipeline, and the lock file. Review finds that late, or never. The intent is already written down, in Jira and in Confluence. Nothing compares the change to it.

**S2 (0:23)** Intent Drift Guard moves that check before the pull request. It builds a versioned intent contract from the work item and its linked pages, as you, with your permissions. It scores the planned change, and answers allow, ask, or block, with the reasons. An agent can ask before it opens a pull request: a pre-flight check.

**S3 (0:44)** Here is that ticket in Jira. The app has assembled the intent contract from the work item, its epic, its links, and the linked Confluence page. Here are the sources, the acceptance criteria, and the declared areas. This report says which sources the app could not read. The app can see no more than I can, and it says when something is missing.

**S4 (1:11)** Now the same ticket from the agent's side. Kiro is connected to the app's MCP endpoint, with four tools, and no tool that approves anything. Before the pull request, the agent calls score change drift with the paths it plans to touch. The answer is ask. The app names the three paths outside the declared areas, and it read the change as agent-authored. Then path to allow: which planned paths, if left out, would make the verdict less restrictive. It is advice, and the revised plan is scored again. The agent drops those paths and asks again. Allow. The mistake cost an edit, not a review cycle.

**S5 (1:59)** Now a change that touches an auth path. Block, with the reason code protected area. The score is low, and it does not matter. Hard rules beat soft scores, and a calibration period never softens them. An override needs a human. I raise one with a justification, and then I try to approve my own request. Refused. An agent cannot approve either. The request approval tool only opens a request, and an agent-origin approval is rejected and audited.

**S6 (2:36)** The panel advises. The gate enforces. This workflow validator is on the transition into Done. The first attempt is refused, and the message names the block and its reasons. A pending request is not an approval, so the second attempt is refused too. Now a second person, a project administrator, approves. The third attempt goes through. The verdict is still block in the record, and the approval is a separate, attributed event.

**S7 (3:11)** The dashboard tracks drift rate, override rate, who approves, and how many failures the gate stopped. This work item links a page I cannot read. The report marks that category as possibly omitted, with the reason, and the verdict is tagged partial context. The app says it could not tell, instead of treating silence as nothing there.

**S8 (3:35)** All of this runs on Atlassian, as the user, through one set of four actions shared by Rovo and the MCP server, with a hard monthly spend cap on the model.

**S9 (3:46)** The same check also contains a hijacked agent. If a prompt injection turns an agent against you, it might reach for the release pipeline, the dependencies, the auth code, or the tests. Those are risk markers, so the score goes up, and a protected area is blocked outright. The agent cannot approve its own change, or rewrite the intent to match. One limit: the guard reads paths and the change summary, not the code. A malicious line inside an in-scope file still needs code review.

**S10 (4:17)** On 114 labelled cases, keyword overlap flags everything, and scope-only misses more than half the drift. Our own perfect score is a consistency check, so the baselines are the evidence.

**S11 (4:32)** Next: verify the Teamwork Graph reads on more sites, score pull requests from Bitbucket and GitHub, add a merge check, and learn each team's normal change profile. Intent Drift Guard. Checking the plan against the intent, before the code exists.
