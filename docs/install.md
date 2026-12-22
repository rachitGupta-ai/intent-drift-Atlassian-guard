# Installing Intent Drift Guard

Everything a site administrator needs in order to install this app, in the order it has to happen,
plus an honest account of what is and is not wired. Requirements 17.7, 21.4, and 22.2.

If you are connecting an external coding agent rather than installing the app, go to
[`mcp/README.md`](./mcp/README.md) instead. That document is not repeated here.

Contents:

1. [Before you start](#1-before-you-start)
2. [Register, deploy, install](#2-register-deploy-install)
3. [The scopes you are approving](#3-the-scopes-you-are-approving)
4. [Everything runs as the user](#4-everything-runs-as-the-user)
5. [Admin steps after install](#5-admin-steps-after-install)
6. [Configuration](#6-configuration)
7. [Verify the install](#7-verify-the-install)
8. [Sharing the app with a judge](#sharing-the-app-with-a-judge)
9. [Deploy checklist — outstanding](#deploy-checklist--outstanding)
10. [Known limitations](#known-limitations)

---

## 1. Before you start

| Requirement | Why |
|---|---|
| Node.js 24 or later | `engines.node >= 24`; the Forge runtime is `nodejs24.x` because Node 20 reached EOL |
| Forge CLI (`npm install -g @forge/cli@latest`), logged in with an API token | Register, deploy, install, lint |
| An Atlassian site with **Jira**, and ideally **Confluence** on the same site | Jira is required; Confluence is optional but the Decision_Log and linked spec pages need it |
| **Org admin** to install | The per-object Teamwork Graph scopes (`read:graph:*`) require an org-admin install |
| A billing method on the developer account, **only if** you leave the LLM coverage provider on | Forge LLMs have no free tier, and development-environment usage is billed too |

Site provisioning options, their Rovo and Teamwork Graph availability, and lifetimes are compared
in [`atlassian-setup-testing-integration-cost.md` §3.2](./atlassian-setup-testing-integration-cost.md).

**Installation (sharing) link:** [Install Intent Drift Guard](https://developer.atlassian.com/console/install/06837cf2-62b4-42f7-bd4e-2fc1474a8c0b?signature=AYABeLcutOB2mbY3tgs3pMEB%2BNUAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB2YKVmKwjG%2BFGpQxjcz6mVgAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDAzeP9pzST5r7mm%2FRgIBEIA7l1WgmN%2FoOgtV%2BLOYt7aAVippcrcRPO23rYMQddyI3fOLi%2Fv4dQZAaVi0wSVHiytxOzhfcAUDwUMahXYAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgH1iZg5t7qtk7ILwF3nZCz2AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMa9RduWvOxY%2BKJEifAgEQgDviaZhYicx2TXfI6%2FY%2FObM9a6QqW4NGK6RzOcU704nXwiIIlWRSwIgcA%2F444iMbDBi4L5%2FXfM3wDfuSbAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAbZ8zGERrBG8fAELUwd1s0EAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAy0OsxFSI4IL2qEzjUCARCAOwsqHNO81HLAJU9kCCXoTiIWyLj56PybTj5%2FhP9v77nVg2jHtmpAcUsCHDYlCh%2FygKOVUiwdYtMOu4tiAgAAAAAMAAAQAAAAAAAAAAAAAAAAACjJF8mniU0fknBTdU%2BE%2F2j%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJ8OPkblcV0BEGLV0thX%2BwV5rGQPzwKlWr%2B96KLXgLTazicXAIS1bMXOz%2Byh8NLVklfm%2BQJjPZ60kesJx0TkMJ4WT8%3D&product=jira&product=confluence) — the production
deployment, shared for Jira and Confluence. Source repository:
<https://github.com/rachitGupta-ai/intent-drift-Atlassian-guard>. See
[Sharing the app with a judge](#sharing-the-app-with-a-judge) for what is and is not verified about
the link.

## 2. Register, deploy, install

### 2.1 Register first — the committed app id is a placeholder

`manifest.yml` ships with

```yaml
app:
  id: ari:cloud:ecosystem::app/00000000-0000-0000-0000-000000000000
```

That placeholder exists only to keep the manifest schema-valid in the repository. It identifies no
app. `forge register` rewrites the line in place with the id of the app it registers:

```bash
npm install
forge register                 # rewrites app.id in manifest.yml
git diff manifest.yml          # confirm the id changed before going further
```

Everything downstream depends on this: `forge deploy` targets `app.id`, and the MCP endpoint is
`https://mcp.atlassian.com/forge/<appId>`, where `<appId>` is the UUID part of the rewritten id.
Deploying without registering does not reach your app.

### 2.2 Build, lint, deploy

```bash
npm run build && npm test      # type check, then the full suite
forge lint                     # manifest validity, separate from `npm run lint`
forge deploy -e development
```

### 2.3 Install in Jira, then Confluence — in that order

The order matters, and not for a cosmetic reason: a known platform bug makes *enabling external MCP
tools* fail if the app is already connected to both Jira and Confluence. The workaround is to enable
on a Jira-only install and connect Confluence afterwards
([community thread](https://community.developer.atlassian.com/t/rovo-mcp-external-endpoint-returns-not-allowed-to-expose-its-tools-when-enable-tools-is-turned-on-while-the-app-is-connected-to-jira-confluence/103670)).

```bash
# 1. Jira — the first install on a site is a plain `forge install`
forge install --site <your-site>.atlassian.net --product jira -e development --confirm-scopes

# 2. Enable external MCP tools now — see §5.2

# 3. Confluence — also a first install
forge install --site <your-site>.atlassian.net --product confluence -e development --confirm-scopes
```

`--upgrade` is **not** for the first install. On a site where the app is not installed yet,
`forge install --upgrade` fails with `Error: Could not find an installation for the provided
Atlassian app`. `--confirm-scopes` skips the interactive scope confirmation, and `--non-interactive`
(also offered by the CLI) stops any other prompt, which is what you want in a script.

Installing a `development` environment on a site prints a warning that you are installing a
development app on a production site. For the demo site that is expected, not an error.

On a Codegeist demo site, `forge install --demo-site` (short form `-d`) installs onto your demo site
without a `--site` value. It is a first install like any other, so the same rules apply: plain
`forge install` the first time, `--upgrade` for later scope changes.

`scripts/deploy-demo.sh` does this for you and works on both a fresh and an already-installed site:
for each product it tries `forge install --upgrade` first and, only on the "Could not find an
installation" error, runs the plain `forge install` instead. Any other failure stops the run.

Cross-product reads only work when the app is installed in **both** products. The manifest declares
this as `compatibility`: Jira required, Confluence optional. On a Jira-only site the app still
works; the Confluence-sourced parts of a contract are reported as unavailable rather than silently
dropped.

Once the app is installed, later scope changes use `forge install --upgrade` instead: run
`forge deploy`, then `forge install --upgrade --site <your-site>.atlassian.net --product jira -e development --confirm-scopes`,
and the same for Confluence. A scope addition is a major version bump and is not picked up by a
deploy alone.

## 3. The scopes you are approving

Nine scopes, each mapped to the requirement that uses it (Req 22.2). The app requests nothing
beyond this list.

| Scope | Used for | Requirement |
|---|---|---|
| `read:jira-work` | Read the work item, its parent epic, issue links, and components — the raw material of an Intent_Contract. Also the permission probes that decide whether you may read a work item at all | 1.1, 4.1 |
| `write:jira-work` | Write the decision record summary to a work item property, and add the verdict comment on ASK, BLOCK, or an approval outcome | 13.1, 13.2 |
| `read:confluence-content.summary` | Read linked Confluence spec pages for acceptance criteria and declared areas. **Summary only** — not full page content | 1.1, 3.3 |
| `write:confluence-content` | Create and append to the per-project Decision_Log page | 13.3, 13.4 |
| `read:graph:issue:jira` | Teamwork Graph work items, issue links, and dependency relationships | 1.1, 7.1 |
| `read:graph:project:jira` | Teamwork Graph project context | 1.1 |
| `read:graph:page:confluence` | Teamwork Graph linked spec pages | 1.1 |
| `read:graph:user:atlassian` | Resolve team membership and eligible approvers | 7.1, 12.2 |
| `storage:app` | The app's own storage: Intent_Contract versions, decision records, approval requests, configuration versions, the coverage cache, and the Forge SQL spend counters | 18.1, 22.3 |

### What is deliberately *not* requested

| Not requested | Why it matters to you |
|---|---|
| Any Bitbucket workspace scope | Bitbucket workspace scopes cannot coexist with Jira/Confluence site scopes in one Forge app. There is no Bitbucket trigger; pull requests reach the app through pre-flight calls and the panel's "Score PR" flow |
| `permissions.external.fetch` | The app makes **no outbound network calls at all**. The LLM is reached through the Forge `llm` module, inside Atlassian |
| `graph:connector` | An app either reads the Teamwork Graph API or provides a connector, not both. This app reads, and writes its records back to Jira and Confluence, which the graph then indexes |
| Full Confluence content read | Only `read:confluence-content.summary` is requested |
| A `licensing` entry | Declaring it would disable the sharing link used to install the app for judging |

### Pull-request metadata: undecided, not declared

Reading changed file paths from a pull request needs one more scope, and **which one is not yet
decided**. Two candidates are staged as comments in `manifest.yml` and **neither is declared**:

| Candidate | What it would read |
|---|---|
| `read:dev-info:jira` | Jira development information — pull requests linked to an issue |
| `read:graph:pull-request:external` | Teamwork Graph pull-request objects |

Which one works depends on what the target site actually exposes, and that is verified on the demo
site in spec task 35.1. Until then the Jira dev-info probe is **off by default**, the change-set
ingestor uses the file paths the panel or the MCP caller supplies, and the gap is reported through
Context_Completeness rather than hidden. Adding whichever scope wins is a major version bump.

### Other scope facts worth knowing

- **A missing Teamwork Graph scope does not raise an error.** The platform silently omits the data.
  The app treats that as `POSSIBLY_OMITTED` / `MISSING_SCOPE` and tags every verdict computed under
  it with `PARTIAL_CONTEXT`, so a scope you switch off becomes visible in the panel rather than
  invisible in the result.
- **An admin can toggle individual `read:graph:*` scopes off** after install. Doing so narrows what
  the app can assemble; it never makes a verdict less restrictive.
- Forge caps an app at 50 scopes. This app uses nine.

## 4. Everything runs as the user

Every Jira, Confluence, and Teamwork Graph call is made with `asUser()`. `asApp()` is never called
— it is not even imported in the adapters that reach those products — and the Teamwork Graph API
cannot be queried under an app identity at all (Req 1.2, 22.1).

What that buys you:

- **No privilege escalation through the app.** A user who cannot read a work item cannot read it
  through the panel, the Rovo agent, or an MCP tool. The audit history is filtered the same way:
  you see decision records only for work items you can read.
- **Honest gaps instead of app-level reads.** Where a referenced object is unreadable *by you*, the
  category is marked `POSSIBLY_OMITTED` / `NO_PERMISSION` and its content is excluded from the
  contract and from anything sent to the LLM.
- **An unauthenticated invocation is refused**, not defaulted. An MCP call the platform attaches no
  account to comes back as `UNAUTHENTICATED`, because there is no identity to read as.

Write-back is the same: the issue property, the comment, and the Decision_Log page are written as
the user whose action produced the record.

## 5. Admin steps after install

### 5.1 Confirm Rovo is on

**Atlassian Administration → AI and Rovo** — Rovo enabled, and this app not on the blocklist.
Without Rovo the agent surface is unavailable; the panel, dashboard, and admin page still work.

### 5.2 Enable external MCP tools (do this while the app is Jira-only)

External MCP exposure is **off by default**, per installation. Turn it on at
**Atlassian Administration → Apps → Sites → *your site* → Connected apps → Intent Drift Guard →
Details → Enable tools**.

Do it before connecting Confluence, for the reason in §2.3. Once enabled, the endpoint is
`https://mcp.atlassian.com/forge/<appId>`; client configuration, the OAuth consent flow, and four
worked tool calls are in [`mcp/README.md`](./mcp/README.md).

### 5.3 Open the admin page once

**Jira → Apps → Intent Drift Guard Config**. Opening it is enough to see the configuration in
force; the install-time defaults are usable as they are. Review them against §6 before a demo.

### 5.4 If you want the Confluence Decision_Log

It will not write today. See [Known limitations](#known-limitations) — there is no admin field for
the space key, so write-back to Confluence is skipped unless the container is wired with one. The
Jira issue property and comment write-backs work regardless.

### 5.5 Add the transition gate to a workflow transition (optional)

The app declares one `jira:workflowValidator` module, **Intent Drift Guard gate**
(`idg-transition-gate`). Installing the app does not attach it to anything: until an administrator
adds it to a transition, no transition is gated and nothing about the workflow changes (Req 24.1).
A validator is a Jira feature of **company-managed** projects, so the gate cannot be added to a
team-managed project, and the manifest scopes the module to `company-managed` projects.

Adding the gate takes project-administrator rights on the project and a workflow that the project
actually uses:

1. **Project settings → Workflows** (or **Jira administration → Issues → Workflows**), then edit
   the workflow in the **new workflow editor**. A workflow shared by several projects is edited
   once for all of them; a workflow that no project is assigned to is never run, so confirm the
   project is on it.
2. Select the **transition** you want to gate — the one into *Done*, *Ready for release*, or
   wherever work should not move without a verdict. Gate one transition first and widen later.
3. Open the transition's **Validators** tab and choose **Add validator**.
4. Pick **Intent Drift Guard gate** from the list of validators, and **Update** the transition.
5. **Publish** the workflow. Nothing is enforced until the draft is published.

The validator has no per-transition fields. Its two policy settings live in the
Drift_Configuration, so there is one place to review them (§6, *Transition gate*).

What the gate decides, in the order it checks (Req 24.2 to 24.7):

| # | Situation | Result | Reason code |
|---|---|---|---|
| 1 | The work item has **no verdict** | per `gateUnscoredPolicy` — **FAIL** by default | `GATE_NO_VERDICT` |
| 2 | `gateStaleVerdictCheck` is on and the intent contract has a **newer version** than the one the verdict was scored against | FAIL | `GATE_STALE_VERDICT` |
| 3 | The latest verdict is **ALLOW** | PASS | `GATE_VERDICT_ALLOW` |
| 4 | The verdict is ASK or BLOCK and an **independent human approved** the override | PASS | `GATE_APPROVED` |
| 5 | The verdict is ASK or BLOCK and **no approval** has been granted | FAIL | `GATE_NOT_APPROVED` |

**Which verdict the gate reads.** The latest pull-request verdict if the work item has one, and
otherwise the latest pre-flight verdict. A pre-flight verdict is a plan, not the change, so a later
pull-request verdict always takes over from it: an agent cannot pre-flight an innocent plan, build
something else, and be passed on the plan alone. The approval must be for **that** verdict. Scoring
again produces a new verdict, and an approval granted to an older one does not carry over.

**What the person on the transition sees.** A refused transition shows an error that names the
verdict action and its reason codes and points to the Intent Drift Guard panel on the work item,
which is where approval is requested. It carries no scores, paths, or contract text, because the
gate reads stored state as the app rather than as the user.

**What the gate never does.** It reads stored verdicts, approvals, contract versions, and
configuration only. It does not call the LLM, the Teamwork Graph, or the scorer, so a transition
never waits on a model and never spends from the LLM budget. It has no operation that creates or
changes a verdict, an approval, a contract, or the configuration, and it adds **no Jira comment**.
Each evaluation appends one entry to the append-only gate log, and a failure to write that entry
does not change the decision.

**Fail closed.** If anything goes wrong while the gate decides — an unhandled error, stored state
that cannot be read, a malformed invocation — the answer is **FAIL** with `GATE_UNAVAILABLE`, and
the transition is refused with a message telling the user to try again and, if it persists, to ask
an administrator to check the app. Nothing is passed because the app is unwell. The same holds for
a missing or invalid policy value: only an exact `PASS` policy, an exact `ALLOW` verdict, and an
exact `APPROVED` status ever open the gate.

**The escape hatch is removing the validator.** Because the gate fails closed, an outage of the app
blocks every gated transition until it recovers. An administrator who needs work to move anyway
removes **Intent Drift Guard gate** from the transition's **Validators** tab and publishes the
workflow; adding it back restores enforcement. Uninstalling the app has the same effect. This is a
deliberate, auditable workflow edit rather than a switch inside the app, so the app cannot be
talked or configured into passing a change quietly. The two settings in §6 are the only ways to
soften the gate without editing the workflow.

**Seeing it work.** Refused transitions are counted per project and time range on the dashboard's
**gate failures** tile, over the work items the viewing account can read. Scene 6 of
[`walkthrough.md`](./walkthrough.md) rehearses the whole path.

## 6. Configuration

One versioned `Drift_Configuration` per environment. A submitted update is validated on the server;
a rejection names each offending field and keeps the last valid version in force. A successful
update gets a new version number and records the editing administrator, and every verdict records
the configuration version it was decided under, which is what makes replay possible.

Field groups on the admin page: Scoring weights · Decision thresholds · Surface budgets · Coverage
provider and models · Escalation and deterministic coverage · Blast radius and authorship · Spend
caps and token limits · Ablation · Transition gate · Registered agent accounts · Protected areas ·
Policy rules · LLM spend · Administrator check.

Install-time defaults:

| Setting | Default |
|---|---|
| ASK threshold | `0.4` |
| BLOCK threshold | `0.75` |
| Calibration minimum | `20` recorded verdicts |
| Component weights (scope / criteria / blast) | `1 / 1 / 1` |
| Decision budget | `20 000 ms` (panel `20 000 ms`, action and MCP `12 000 ms`) |
| Coverage provider | `FORGE_LLM`, falling back to `DETERMINISTIC` |
| Default model / escalation model | `claude-haiku-5-5` / `claude-sonnet-5` past 8 criteria or 1500 tokens |
| LLM monthly budget | **$15** per environment |
| LLM daily call cap | **200 calls** per installation |
| LLM token limits | 4000 input / 600 output |
| Approval expiry | 24 h |
| Blast-radius team floor | 2 non-owning teams → ASK floor |
| Authorship uplift per risk marker | `0.1` |
| Gate outcome for a work item with no verdict (`gateUnscoredPolicy`) | `FAIL` |
| Gate stale-verdict check (`gateStaleVerdictCheck`) | `true` (enabled) |

Validation rules the page enforces for you: every weight non-negative with at least one positive,
`0 ≤ ASK < BLOCK ≤ 1`, `0 < action budget ≤ decision budget`, and
`0 < panel budget ≤ min(decision budget, 24 000 ms)` — the panel runs inside a Forge resolver whose
hard limit is 25 seconds.

### Thresholds, in plain terms

A score below the ASK threshold is ALLOW. At or above ASK but below BLOCK is ASK. At or above BLOCK
is BLOCK. Then the chain runs: a protected-area hit or a policy DENY forces BLOCK regardless of
score; a project still in calibration has a *threshold-derived* BLOCK softened to ASK (and only
that kind); an agent change with no resolvable operator is raised from ALLOW to ASK; and every
later rule can only make the verdict more restrictive, never less.

### Transition gate

Two fields, in the **Transition gate** group, set how the Transition_Gate from §5.5 behaves. A
submission that sets `gateUnscoredPolicy` to anything but `PASS` or `FAIL`, or
`gateStaleVerdictCheck` to anything but a boolean, is rejected, each offending field is named, and
the last valid version stays in force (Req 24.15).

| Field | Values | Default | What it does |
|---|---|---|---|
| `gateUnscoredPolicy` | `PASS` or `FAIL` | `FAIL` | The outcome for a work item that has **never been scored** (`GATE_NO_VERDICT`). `FAIL` refuses the transition until someone scores it. `PASS` lets an unscored work item through, which is the right choice only while you roll the gate out over a backlog nobody has scored yet |
| `gateStaleVerdictCheck` | enabled or disabled | enabled | Fails a work item whose latest verdict was scored against an **older intent contract version** than the one now stored (`GATE_STALE_VERDICT`). Disabled, a verdict can outlive the intent it judged: edit the acceptance criteria after an ALLOW and the gate still passes |

Both defaults are the fail-closed ones, and neither setting can make an ASK or BLOCK pass on its
own: only an ALLOW verdict or an independent approval does that. `gateUnscoredPolicy: PASS` only
decides the case where there is no verdict at all. The settings are read on every transition, so
an update applies to the next attempt without redeploying the workflow.

### LLM spend

The budget is a hard cap, enforced by a reservation taken before each call and reconciled after.
Reaching the monthly budget or the daily cap does not fail the verdict and does not loosen it: the
coverage component degrades to the deterministic provider, or is excluded and the remaining weights
renormalize. The reason code (`LLM_BUDGET_EXHAUSTED`, `LLM_DAILY_CAP`,
`COVERAGE_DETERMINISTIC_FALLBACK`) is recorded on the verdict. Assessments are deduplicated per
`(contractHash, changeSetHash, provider, model)`, so re-scoring an unchanged pair is free.

Only the acceptance-criteria text, the diff summary, and the file paths are sent to the model, after
secret redaction. Raw diff content is never sent, never persisted, and never logged.

Spend is visible on the admin page and on the dashboard, including which counter store is in force:
Forge SQL (primary, cannot overshoot) or the sharded KVS fallback (adopted only when SQL is
established to be unavailable, and able to overshoot by at most `shards × max reservation`).

## 7. Verify the install

1. **Panel.** Open a work item that has a description and acceptance criteria, then reveal the
   panel. Jira's new issue view hides a Forge issue panel by default, so open the issue's three-dot
   menu (**⋯**, top right of the issue view, beside the watch and share icons) or the **Apps**
   button and pick **Intent Drift Guard**. The panel then renders above the **Activity** section. It
   shows the Intent_Contract version, its sources, criteria, declared areas, and the completeness
   report. A Jira admin can make issue panels visible by default; see
   [Atlassian's guide for enabling issue panels by default](https://community.developer.atlassian.com/t/enabling-jira-issue-panels-by-default-a-guide-for-jira-administrators/91322).
2. **Score something.** Use the panel, the Rovo agent (`score_change_drift`), or an MCP client. A
   verdict appears with its score breakdown and reason codes.
3. **Write-back.** An ASK or BLOCK verdict adds a Jira comment on the work item and a decision
   record summary in an issue property.
4. **Dashboard.** **Jira → Apps → Intent Drift Guard Metrics** reports the verdicts you just
   produced, filtered to what you can read.
5. **Admin page.** Thresholds match §6, and the spend panel reports a figure rather than an error.
6. **MCP.** `npx @modelcontextprotocol/inspector`, Streamable HTTP transport, the endpoint from
   §5.2. `tools/list` returns exactly four tools. Full checklist in
   [`mcp/README.md`](./mcp/README.md).

7. **Gate (only if you added it, §5.5).** Attempt the gated transition on a work item with no
   verdict: it is refused with a message that points to the panel. Score the item to ALLOW and the
   same transition goes through.

The scripted six-scenario demo is in [`walkthrough.md`](./walkthrough.md).

## Sharing the app with a judge

### What has been done

Recorded by the maintainer after the production deploy. The documentation tests do **not** check
these facts against the developer console; they check only that the link below is well formed.

| Item | Value |
|---|---|
| Source repository | <https://github.com/rachitGupta-ai/intent-drift-Atlassian-guard> |
| Forge app id | `06837cf2-62b4-42f7-bd4e-2fc1474a8c0b` (the UUID part of `app.id` in `manifest.yml`) |
| Deployment | Production, version 2.0.0, *Runs on Atlassian* eligible |
| Distribution status | Sharing (anyone), for Jira and Confluence |
| Legal pages | [`legal/PRIVACY.md`](./legal/PRIVACY.md) and [`legal/TERMS.md`](./legal/TERMS.md), published on the repository's `main` branch |

The judge install link is public and meant to be shared. It is long and carries percent-escapes, so
copy all of it, including both `product=` parameters:

```text
https://developer.atlassian.com/console/install/06837cf2-62b4-42f7-bd4e-2fc1474a8c0b?signature=AYABeLcutOB2mbY3tgs3pMEB%2BNUAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB2YKVmKwjG%2BFGpQxjcz6mVgAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDAzeP9pzST5r7mm%2FRgIBEIA7l1WgmN%2FoOgtV%2BLOYt7aAVippcrcRPO23rYMQddyI3fOLi%2Fv4dQZAaVi0wSVHiytxOzhfcAUDwUMahXYAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgH1iZg5t7qtk7ILwF3nZCz2AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMa9RduWvOxY%2BKJEifAgEQgDviaZhYicx2TXfI6%2FY%2FObM9a6QqW4NGK6RzOcU704nXwiIIlWRSwIgcA%2F444iMbDBi4L5%2FXfM3wDfuSbAAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAbZ8zGERrBG8fAELUwd1s0EAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAy0OsxFSI4IL2qEzjUCARCAOwsqHNO81HLAJU9kCCXoTiIWyLj56PybTj5%2FhP9v77nVg2jHtmpAcUsCHDYlCh%2FygKOVUiwdYtMOu4tiAgAAAAAMAAAQAAAAAAAAAAAAAAAAACjJF8mniU0fknBTdU%2BE%2F2j%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJ8OPkblcV0BEGLV0thX%2BwV5rGQPzwKlWr%2B96KLXgLTazicXAIS1bMXOz%2Byh8NLVklfm%2BQJjPZ60kesJx0TkMJ4WT8%3D&product=jira&product=confluence
```

It points at `developer.atlassian.com/console/install/<app id>` with `product=jira` and
`product=confluence`, so one link installs the app on both products.

### What a judge needs

- A site that has **both Jira and Confluence**. Cross-product reads only work when the app is
  installed in both (§2.3).
- A **site admin** to install, and an **org admin** for the `read:graph:*` scopes (§1).
- Rovo on the site for the Rovo agent and the MCP tools. The panel, dashboard, and admin page work
  without it (§5.1).
- Enabling the MCP tools is a separate admin step, ideally before Confluence is connected (§5.2).

Step-by-step testing instructions, written for a judge, are in
[`submission/devpost.md`](./submission/devpost.md#testing-instructions-for-judges).

### What is not verified

- Nothing in this repository shows that the link was opened and used by an account other than the
  maintainer's. Do not read the link's presence as a tested install path.
- [`verification/mcp-preflight.md`](./verification/mcp-preflight.md) and
  [`verification/cost-check.md`](./verification/cost-check.md) remain unfilled templates. The
  repository holds no recorded results of the MCP pre-flight check, the cost check, or the
  demo-site smoke test.
- A development install on a separate demo site was used to record the demo video. Judges use the
  production link above, not that site.

### Regenerating the link

1. `forge deploy -e production`, then `forge install -e production --site <site>` once (a first
   install; later scope changes use `--upgrade`).
2. Developer console → the app → **Distribution → Distribution controls → Edit → Sharing**. Pick
   *sharing*, not "within organization", which a judge cannot reach. Copy the per-product install
   link.
3. Keep the manifest free of a `licensing` entry; it disables that link.
4. The installer must be a site admin, and an **org** admin for the `read:graph:*` scopes. Say so
   in the submission notes.
5. Paste the resulting link into this section, the [Judge quick start](../README.md#judge-quick-start)
   in `README.md`, and [`submission/devpost.md`](./submission/devpost.md). `test/installDocs.test.ts`
   checks that the link in `README.md` and in this file has the same shape (host, the app id from
   `manifest.yml`, both `product=` parameters) and is identical in both. It does not compare the
   signature, so a regenerated link passes as long as it is updated everywhere.

## Deploy checklist — outstanding

The production deploy and the sharing link are done (see
[Sharing the app with a judge](#sharing-the-app-with-a-judge)). Two manifest items are still open,
one is done, and one manual setup step is needed on every site that runs the approval scenes. The
open manifest items are marked with a matching `TODO` comment in `manifest.yml`. They are listed
here as actions, not as resolved facts.

### 1. The app id and the production deploy — done

`forge register` has been run for this repository, and
`app.id` in `manifest.yml` is the real registered id. **Do not run `forge register` again** (it
would disconnect the app) and do not hand-edit the id.

The app is deployed to production (version 2.0.0, *Runs on Atlassian* eligible) and its
distribution status is *Sharing* for Jira and Confluence. The install link and what is verified
about it are under [Sharing the app with a judge](#sharing-the-app-with-a-judge).

A fresh fork starts from the placeholder
`ari:cloud:ecosystem::app/00000000-0000-0000-0000-000000000000`, which is schema-valid and
identifies nothing. There, run `forge register` before the first deploy and confirm the rewrite
with `git diff manifest.yml`. `forge register` also rewrites `manifest.yml`, and it drops the
commented-out `app.rovo` block below, so restore that block after registering.

### 2. The `app.rovo` block is staged and commented out

```yaml
  # rovo:
  #   tag: idg
  #   description: Scores code changes for divergence from declared Jira/Confluence intent.
  #   keywords:
  #     - intent
  #     - drift
  #     - verdict
```

The shape follows the Forge manifest reference: `tag` (at most 8 characters), `description` (at
most 100), and `keywords` (combined length at most 50), all required.

It is commented out because no published manifest schema accepts it yet. `forge lint` on CLI 14.2.0
(`@forge/manifest` 13.7.0) fails with "app should NOT have additional property 'rovo'". The latest
`@forge/manifest` 13.10.0 (behind `@forge/cli` 16.1.0) and 13.11.0-next.6 do not carry it either.
With the block commented out, `forge lint` reports 0 errors and one warning: `app.rovo` is required
for `rovo:skill` or `rovo:mcp` apps from 5 Jan 2027.

**Action:** uncomment it as soon as `forge lint` accepts the property, and in any case before
**2027-01-05**. From that date an app declaring a `rovo:mcp` module is required to declare
`app.rovo` discovery metadata as well, and a deploy without it is blocked. Upgrade the CLI past
16.1.0 when a release carries the schema; re-run `forge lint` to confirm before relying on it.

### 3. The pull-request metadata scope is undecided

Candidates, neither declared: `read:dev-info:jira` and `read:graph:pull-request:external`.

**Action:** verify on the demo site (spec task 35.1) which one that site exposes, declare it above
the comment block in `manifest.yml`, then `forge deploy` **and** `forge install --upgrade` — a scope
addition is a major version bump.

**Current behaviour, which is what the app does today:** the dev-info probe is off by default, so
pull-request ingestion relies on panel-supplied or caller-supplied file paths, and the missing
source is reported through Context_Completeness rather than assumed empty.

### 4. Second-account setup — manual, per site

The approval scenes ([`walkthrough.md`](./walkthrough.md) scenes 4 and 6) need two people. Every
override routes to the Jira project administrators (see
[Known limitations](#known-limitations)), and the requester can never approve their own override
(`SELF_APPROVAL_REJECTED`). The app cannot set this up, and the seed script does not either: it
prints these as steps left to do by hand.

1. Add a **second Atlassian account** to the site, with access to Jira and to the demo project.
2. Make that account a **Jira project administrator** of the demo project. An approver must be one,
   and must not be the account that requested the override.
3. Optional, for the partial-context scene: restrict one linked Confluence page to an account other
   than the one you demo with, which produces the `NO_PERMISSION` omission.
4. Rehearse switching between the two accounts before recording or presenting. The app reads as
   the signed-in user, so the second account sees only what it may read.

The repository holds no record of these steps being run on a live site.

### Housekeeping, not a blocker

The three UI `resources` entries point at `static/*/src/index.tsx` rather than a `static/*/build`
directory, and an in-manifest note still describes those files as placeholders. **The note is
stale.** The files are real and complete, the paths resolve, and the Forge CLI bundles them, so the
project needs no separate UI build step. Only the comment needs correcting.

## Known limitations

Confirmed at the spec task 30 checkpoint. The container reports each of these at runtime through
`Container.gaps` rather than hiding it, and the ids below are the ones it uses.

### `APPROVAL_TEAM_MEMBERSHIP` — every override routes to project administrators

`ApprovalTeamReader` is wired to the fail-safe binding, which reports **no** team members: no
available query returns team member account ids for a work item's owning or impacted teams. So the
owning-team approver pool is always empty and every approval request falls through to the Jira
project administrators (Req 12.9).

Four-eyes approval still holds. The pool can only **narrow**, never widen: the change-set author,
the agent operator, and the requester remain excluded, self-approval is refused with
`SELF_APPROVAL_REJECTED`, and an agent-origin approval is refused with `AGENT_APPROVAL_REJECTED`.
What you lose is the ability to route an override to the right team instead of to the admins.

### `PANEL_DEEP_LINK` — write-back comments carry no panel link

No site base URL is available to a backend Forge function, so a write-back comment names the work
item and its verdict but cannot link into the issue panel (Req 13.2, partially met). The reader has
to open the panel themselves.

### `WORK_ITEM_ARI` — the `DEPENDENCIES` category is reported omitted

Jira REST exposes no Teamwork Graph ARI for a work item, and the dependency traversal needs one. The
`DEPENDENCIES` Context_Completeness category is therefore reported as omitted rather than read, and
the blast-radius component works from what ownership data it does have — or returns
`BLAST_RADIUS_UNAVAILABLE` and is excluded from the score.

### `DECISION_LOG_SPACE` — Confluence Decision_Log write-back is skipped

`Drift_Configuration` has no field for the Decision_Log Confluence space key. It is a container
option, which means an administrator cannot nominate a space from the admin page, and with no space
nominated the Req 13.3/13.4 write-back is a silent skip. Jira issue property and comment write-back
are unaffected.

### `SITE_SECRET_PATTERNS` — only built-in secret classes are redacted

Same shape of gap: site-configured secret patterns are a container option with no
`Drift_Configuration` field, so the Req 22.5 additions are unreachable from the admin page. The
built-in classes (API keys, private keys, passwords, connection strings) are always applied, before
anything reaches the LLM, storage, or a log.

### MCP channel detection is unconfirmed

Which module key the platform reports for an action reached as an MCP tool has not been verified
against a real `rovo:mcp` invocation. Until it is (spec task 35.2), a call that reports neither the
agent nor the MCP module key is served by the plain action envelope rather than the MCP pre-flight
envelope: **the same answer and the same guardrails, shaped for an agent rather than for an MCP
client**. Nothing about the verdict changes.

### The harness and the seed script stay out of the Forge graph

`npm run eval` and `npm run seed` must not import `src/container.ts` or `src/index.ts`. `@forge/llm`
builds its client at import time and throws outside a Forge sandbox, so an import of the composition
root would take the harness down before it ran. Both compose what they need directly. Keep it that
way when extending them.

---

Sources: Atlassian Forge and Teamwork Graph developer documentation, plus the community threads
linked above. Content was rephrased for compliance with licensing restrictions.
