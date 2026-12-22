# Intent Drift Guard demo: cue sheet

Narration: narration.m4a (voice Daniel, total 3:18).

| Start | End | Seg | What to show on screen |
|---|---|---|---|
| 0:00 | 0:25 | S1 | SLIDES 1-2: title, then the problem |
| 0:27 | 0:50 | S2 | SLIDE 3: the solution |
| 0:51 | 1:10 | S3 | LIVE: IDG-2, open Apps > Intent Drift Guard, show the contract and the warning |
| 1:11 | 1:20 | S4 | LIVE: IDG-2, paste scene 1 paths, click Score, show ALLOW 0.00 |
| 1:21 | 1:52 | S5 | LIVE: IDG-3, open the panel, paste scene 2 paths, 'An agent wrote it', Score, scroll to the breakdown |
| 1:53 | 2:17 | S6 | LIVE: IDG-4, paste scene 3 paths, 'An agent wrote it', Score, point at 0.60 then 'Decided by: Protected area' |
| 2:18 | 2:29 | S7 | LIVE: scroll to the Jira comment on IDG-3 or IDG-4, then sidebar Apps > Intent Drift Guard Metrics |
| 2:30 | 3:00 | S8 | SLIDE 4: key features |
| 3:01 | 3:18 | S9 | SLIDE 5: future scope, then end |

## Narration text

**S1 (0:00)** Every team now has A.I. coding agents writing changes. They are fast, but they drift. An agent asked to cache catalogue reads also edits the deployment pipeline, the infrastructure, and the dependency lock file. Reviewers have to catch that by hand, after the pull request already exists. The intent is already written down in Jira, in the acceptance criteria and the linked specs. Nothing compares the change to it.

**S2 (0:27)** Intent Drift Guard is a Forge app that does exactly that. It builds a versioned intent contract from the Jira work item and its linked Confluence pages, reading as you, with your permissions. It scores a planned change against that contract, and answers allow, ask, or block, with the reasons. An agent can ask before it opens a pull request. We call that a pre-flight check.

**S3 (0:51)** Here is a work item with acceptance criteria and declared areas. In the Intent Drift Guard panel, the app has assembled the contract. Notice the warning. Some sources could not be read on this site, so every verdict will carry a partial context flag. It tells you what it could not see, instead of guessing.

**S4 (1:11)** First, an aligned change. Three files, all inside the declared gateway areas. The verdict is allow, with a drift score of zero.

**S5 (1:21)** Now the scope creep case. An agent planned five files for a caching task. Three of them sit outside anything the ticket declares: the edge deployment, the release pipeline, and the lock file. The verdict is ask, with a score of zero point five. The breakdown shows why. Scope divergence is high, and a Forge hosted model checked the acceptance criteria. The explanation names exactly the files that drifted, so the agent can fix its plan, or hand the decision to a human.

**S6 (1:53)** Finally, a protected area. This agent also edits the app's own manifest, which would change the permissions the guard runs with. Look at the score. Zero point six. On its own, that would only ask. But the deciding rule is the protected area, so the verdict is block. Hard rules beat soft scores. And no timeout, model outage, or exhausted budget can ever produce an allow.

**S7 (2:18)** Every verdict is written back to Jira as the user, and recorded in an append only audit trail. The dashboard tracks drift rates, approvals, and drift caught before review.

**S8 (2:30)** The same four actions power a Rovo agent, and are exposed to coding agents over Atlassian's M C P server, so an agent can pre-flight its plan from the editor. For an ask or a block, the app also searches for the smallest set of files to drop to reach allow. Approvals need a second human: self approval and agent approval are refused. A Jira workflow validator can hold a work item until the verdict allows it. And everything runs on Atlassian, with a hard monthly spend cap on the model.

**S9 (3:01)** Next, we want to verify the Teamwork Graph reads on more sites, take pull requests directly from Bitbucket and GitHub, add a merge check, and learn each team's normal change profile. Intent Drift Guard. Checking the plan against the intent, before the code exists.
