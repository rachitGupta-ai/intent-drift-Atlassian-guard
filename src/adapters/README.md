# `src/adapters` — platform boundaries

Thin wrappers around the Atlassian platform, each returning typed results instead of throwing:

- `twg/` — Teamwork Graph client (`asUser` only, operation-name constants, persisted query keys,
  pagination to `hasNextPage === false`, `MISSING_SCOPE` / `NO_PERMISSION` / `TRANSIENT_ERROR`
  classification)
- `jira/` — issue reads, permission checks, development-information pull requests, issue property
  and comment write-back
- `confluence/` — linked page reads and the per-project Decision_Log page
- `llm/` — the `FORGE_LLM` coverage provider over `@forge/llm`, behind the spend guard
- `storage/` — Forge SQL spend counters (with a sharded KVS fallback for installations where the
  SQL module is unavailable) and KVS repositories

Adapters may read the clock and call the platform; the core may not.
