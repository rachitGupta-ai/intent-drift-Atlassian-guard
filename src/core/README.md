# `src/core` — pure deterministic core

Everything in this directory is a pure function over structured inputs: shared types, configuration
validation, contract hashing and versioning, Change_Set normalization, the scoring components, the
deterministic coverage provider, the ordered decision chain, approval rules, spend-guard math,
metrics aggregation, and verdict replay.

Rules enforced by ESLint (`eslint.config.mjs`, Req 8.5 / 8.7):

- no `@forge/*` imports — platform access arrives through injected interfaces
- no imports from `src/adapters`, `src/services`, or `src/surfaces` — dependencies point inward only
- no `Date.now()`, `new Date()`, `performance.now()`, `process.hrtime`, or `Math.random()` —
  a caller injects the start instant, clock, or seed

Given identical component scores and `DriftConfiguration`, the scorer and decision chain must
produce identical output. No iteration-order dependence: keys are visited in a fixed order.
