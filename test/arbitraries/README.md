# `test/arbitraries` — fast-check generators

Custom arbitraries for `IntentContract`, `ChangeSet`, component-score vectors, `DriftConfiguration`
(valid and deliberately invalid), policy rules, and protected areas. Generators constrain inputs to
the meaningful space rather than filtering broadly.

Property tests live next to the code they validate and are tagged:

```ts
// Feature: intent-drift-guard, Property N: <title>
```

Each runs with at least `{ numRuns: 100 }`. The `STUB` coverage provider (`test/support/`) replaces
the Forge LLM in every test, so no test spends LLM credits.
