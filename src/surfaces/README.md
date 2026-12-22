# `src/surfaces` — resolvers and action handlers

One sub-directory per Forge surface, each with its own budget (Req 11.1, 22.6):

- `panel/` — `jira:issuePanel` resolver (~20 s, `panelBudgetMs`)
- `dashboard/` — `jira:globalPage` metrics resolver
- `admin/` — `jira:adminPage` configuration resolver
- `actions/` — the four Rovo/MCP actions, shared by `rovo:agent` and the single `rovo:mcp` module
  (`get_intent_contract`, `score_change_drift`, `request_approval`, `explain_verdict`), ~12 s
- `writeback/` — the async queue consumer

Actions are stateless: a Rovo session may resolve to a different installation, so everything is
keyed by work item or verdict id and read from storage.
