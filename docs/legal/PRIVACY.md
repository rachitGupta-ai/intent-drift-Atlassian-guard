# Intent Drift Guard: Privacy Policy

Effective 22 December 2026. Developer: Rachit Gupta (independent developer). Contact: grachit8@gmail.com

Intent Drift Guard is an Atlassian Forge app that scores a code change against the intent declared
in a Jira work item and returns ALLOW, ASK, or BLOCK. This page says what the app reads, what it
stores, and where that data goes.

## Where the data stays

The app runs on Atlassian Forge. It has no servers of its own, no external database, and makes no
outbound network requests (the manifest declares no `external.fetch` egress). All data the app
stores lives in Forge-hosted storage on Atlassian's infrastructure, in the installing site's
installation. The developer has no access to your Jira or Confluence content through the app.

## What the app reads

When a user opens the issue panel, runs the dashboard, or an agent calls one of its tools, the app
reads, **as that user** and with that user's permissions only:

- the Jira work item, its parent epic, links, and components;
- Confluence pages linked to the work item;
- Teamwork Graph team and dependency information;
- the change being scored: file paths, a short change summary, and commit messages supplied by the
  caller.

Anything the user cannot read is excluded, and the verdict says so rather than guessing.

## What the app stores

Stored in Forge-hosted storage for the installation:

- **Intent contracts:** versioned acceptance criteria and declared areas taken from the work item.
- **Decision records:** the verdict (ALLOW, ASK, or BLOCK), the score, the reason codes, the
  changed file paths, and the Atlassian **account IDs** of the people involved (the author, the
  operator, the requester, and the approver).
- **Approval requests and outcomes**, including the written justification an approver enters.
- **Configuration**, including its version history.
- **Usage counters** for the AI spend cap, and a gate-evaluation log that expires after 400 days.

The app does **not** store display names, email addresses, avatars, source code, or diffs.
People are identified by account ID only, and names are looked up from Atlassian when displayed.
Secrets, credentials, and email addresses are removed from anything written to logs.

## AI processing

For the optional acceptance-criteria check, the app sends the acceptance-criteria text, the
changed file paths, and a short change summary to Atlassian's Forge-hosted language models
(Anthropic Claude). Commit messages and declared areas are not sent, and secret-like values are
redacted first. The call goes through the Forge LLM module and stays on Atlassian's platform. The
check can be turned off in the admin page, in which case the app uses a deterministic check that
makes no model calls.

## Write-back to Jira and Confluence

The app writes a verdict comment and an issue property to the work item, and appends an entry to a
Decision_Log page in Confluence. These writes are made as the user who triggered them.

## Retention and deletion

Decision records are append-only and are kept while the app is installed. Uninstalling the app
ends the app's access; deletion of the installation's Forge-hosted data then follows Atlassian's
[data lifecycle for Forge-hosted storage](https://developer.atlassian.com/platform/forge/storage-reference/hosted-storage-data-lifecycle/).
To ask for data to be removed sooner, contact the address above.

## Sharing

The developer does not sell data, does not share it with third parties, and does not receive any
of it. Atlassian processes it as the platform provider under your agreement with Atlassian.

## Changes

If this policy changes, the new version is published at this address with a new effective date.
