# Verification record: LLM cost check

Spec task 35.4. Requirements 6.5, 19.1.

**Status: half filled.** The offline half (section 3) runs without a site and its result is
recorded below, reproducibly. The live half (section 2) needs a deployed app, a demo session that
actually spent something, and a figure a human reads off the Forge developer console — every
`_(paste)_` and `TODO(record)` in that section is unfilled. Task 36 checks that this record exists
and is filled in.

The two halves answer different questions, and only one of them can be answered from a laptop:

| | Question | Needs |
|---|---|---|
| **Month-to-date reconciliation** | Is the budget the guard enforces the budget Atlassian is billing? | A deployed app, a demo run, the admin page export, and the developer console figure |
| **Budget-exhausted demo path** | When the cap refuses a call, does the verdict degrade instead of loosening or failing? | Nothing. It drives the real spend guard and the real fallback chain in process |

> **Nothing pasted below may contain a credential.** The script's own output is scrubbed — literal
> secret-shaped strings and email addresses are removed before anything is printed — but the
> developer console's pages are not, and neither is a terminal scrollback. The script itself reads
> no credential at all and refuses a credential-shaped flag rather than ignoring it. Replace any
> token, `Authorization` header, cookie, or account email with `[REDACTED]`.

---

## 1. What was verified against

| Item | Value |
|---|---|
| Date (UTC) | `TODO(record)` |
| Site | `TODO(record)` — e.g. `https://your-site.atlassian.net` |
| App id (UUID part of `app.id`) | `TODO(record)` |
| Forge environment | `development` |
| Deployed version | `TODO(record)` — from `forge deploy` output |
| Month reconciled (`YYYY-MM`) | `TODO(record)` |
| Demo session | `TODO(record)` — which walkthrough scenes were run, and how many times |
| Counter store in force | `TODO(record)` — `SQL` or `KVS_SHARDED`, from the export |
| Rate source | `TODO(record)` — `LIVE` or `STATIC`, from the export |
| Repository commit | `TODO(record)` |

### Prerequisites, as actually completed

- [ ] App deployed and installed on the demo site (`scripts/deploy-demo.sh`).
- [ ] Enough of `docs/walkthrough.md` run that `FORGE_LLM` coverage actually happened. A session
      served entirely from the coverage cache (Req 6.6) spends nothing, and reconciling $0 against
      $0 proves nothing.
- [ ] Admin page opened, spend panel read, and `exportUsageJson` saved to a file.
- [ ] Developer console → the app → **Forge LLM usage**, for the **same environment and month**,
      read and written down.
      - Figure as the console displayed it: `TODO(record)`
      - Unit the console used: `TODO(record)` — dollars, or credits with a conversion
      - Period the console figure covers: `TODO(record)`

> The console reports per app and per environment. A figure that covers a different month, or both
> environments, is not comparable with the export and will read as a divergence that is not one.

---

## 2. Month-to-date reconciliation (Req 6.5, 19.1)

```bash
# Save the admin page's exportUsageJson answer first, then:
tsx scripts/cost-check.ts --export docs/verification/usage-export.json --console-usd <figure>
echo "exit: $?"
```

Options worth knowing: `--tolerance-usd` widens or narrows the comparison (default `$0.05`), and
the export can be piped on stdin instead of passed as a path. No credential is read.

Paste the whole report. It is already scrubbed, so it can go in verbatim.

```text
_(paste the full output of scripts/cost-check.ts here, including the exit code)_
```

### 2.1 The two figures

Everything in this table is in the report. The comparison is made in **integer micro-dollars**,
because that is the unit `src/core/spend/spendGuard.ts` accounts in — a float comparison would be
looser than the budget it is checking.

| Figure | Dollars | Micro-dollars |
|---|---|---|
| Guard month-to-date (`summary.monthToDateUsd`) | `TODO` | `TODO` |
| Developer console | `TODO` | `TODO` |
| Difference (guard − console) | `TODO` | `TODO` |
| Tolerance used | `TODO` | `TODO` |
| In-flight reservations (`summary.reservedUsd`) | `TODO` | — |
| Committed + reserved | `TODO` | — |
| Overshoot bound (`overshootBoundUsd`) | `TODO` | — |

- Within tolerance? `TODO(record)`
- Did the console figure land inside the reservation band `[monthToDate, monthToDate + reserved]`?
  `TODO(record)` — an unreconciled in-flight call is the legitimate way it lands above
  month-to-date
- Monthly budget and daily cap the export reported: `TODO(record)` — expected `$15` and `200`
- Calls today per installation, from the export: `TODO(record)`
- Admin page warnings carried in the export: `TODO(record)`

### 2.2 Reading the result

| Direction | What it means | Follow-up |
|---|---|---|
| Within tolerance | The rate table prices calls the way Atlassian bills them, so the $15 cap bounds the real spend | None. Record the figures |
| Guard **below** console | The rate table under-prices. The enforced cap is bounding a number smaller than the real spend, so the real spend can pass $15 | Correct `llmStaticRates` against the console's credit prices, or move to `LIVE` rates; re-run |
| Guard **above** console | The rate table over-prices, or reservations were committed for calls that were never sent (a timed-out call is charged its worst case on purpose) | Check `rateSource` and how many calls timed out in the session; over-pricing is safe but wastes budget |
| `rateSource: STATIC` | The comparison measured the configured fallback table rather than live pricing | Check `llmStaticRates` first, whichever direction the difference ran in |

- Direction observed: `TODO(record)`
- Cause, if it was outside tolerance: `TODO(record)`
- Changes made as a result: `TODO(record)`

---

## 3. The budget-exhausted demo path (Req 6.5)

This half needs no site. It sets `llmDailyCallCapPerInstall = 0` on `defaultConfiguration()` and
scores a fixture through the **real** `LlmSpendGuard` (over the in-memory counter store, which is
the reference model for the SQL and KVS stores) and the **real** coverage fallback chain inside the
**real** `DriftScorer`. A cap of `0` fails the admission test `calls + 1 ≤ cap` on the first call,
in `applyReserve` and identically in the SQL store's conditional `countCall`, so the denial is a
property of the money model rather than of any one backend.

```bash
tsx scripts/cost-check.ts --offline-only
echo "exit: $?"
```

Recorded run — reproducible, so a re-run should match this exactly:

| | Capped run (`llmDailyCallCapPerInstall = 0`) | Control run (default cap `200`) |
|---|---|---|
| Coverage provider on the Verdict | `DETERMINISTIC` | `FORGE_LLM` |
| Reason codes | `LLM_DAILY_CAP`, `COVERAGE_DETERMINISTIC_FALLBACK` | none |
| `ComponentResult.reason` | `LLM_DAILY_CAP` | absent |
| Fallback floor armed | yes | no |
| Model calls made | **0** | 1 |
| Committed to the ledger | `$0.000000` | `$0.001000` (exactly 1 000 micro-dollars) |
| Criteria_Coverage score | `0.5` | `0` |
| Drift_Score | `0.1666…` | `0` |

Three things that result says, which one run alone would not:

1. **The two reason codes are both present, in the chain's order** — the original failure first,
   then the tag for the substitution. The script imports them as `ReasonCode` members rather than
   as string literals, so renaming either one breaks the build instead of silently weakening the
   check.
2. **The cap is what denied the call.** The control run differs only in the cap: it reaches the
   model, spends real micro-dollars, and carries neither code. The capped run reaches the model
   **zero** times, so the refusal happened before any egress.
3. **Degrading made the verdict stricter, not looser.** Coverage went from `0` to `0.5` and the
   composite from `0` to `0.167`. A denied budget never loosens a Verdict (design, "Fallback
   floor").

Live re-run on the demo site, through the panel rather than in process:

- Date and site: `TODO(record)`
- Configuration version minted for the change, and the version rolled back to afterwards:
  `TODO(record)`
- What the issue panel showed: `TODO(record)` — expected the two reason codes and a
  `DETERMINISTIC` coverage provider
- What the admin spend panel showed for the day's call count: `TODO(record)` — expected unchanged,
  because the call was never authorized
- Verdict action before and after the cap change: `TODO(record)` — the degraded verdict must be the
  same or stricter
- Was `llmDailyCallCapPerInstall` restored to `200` afterwards? `TODO(record)`

> Leaving the cap at `0` disables Forge LLM coverage for the whole installation. Every later
> verdict is then a DETERMINISTIC fallback, which is correct but is not what a judge should be
> shown. Restore it.

---

## 4. Outcome

- Result: `TODO(record)` — pass / pass with warnings / fail
- Exit code of `scripts/cost-check.ts`: `TODO(record)`
- Warnings that are configuration rather than app behaviour (a `STATIC` rate table, an admin page
  warning): `TODO(record)`
- Failures, with the figures and the requirement each one names: `TODO(record)`
- Defects filed or code changed as a result: `TODO(record)`

### Still open after this run

- `TODO(record)`

---

## Related records

- `docs/verification/mcp-preflight.md` — spec task 35.2, the MCP pre-flight validation
- `docs/verification/judge-rehearsal.md` — spec task 35.3, the non-Rovo site rehearsal
