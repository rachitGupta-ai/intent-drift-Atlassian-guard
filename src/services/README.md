# `src/services` — orchestration

Services compose the pure core with adapters and own the request-to-verdict flow:
`IntentContractBuilder`, `ChangeSetIngestor`, `BlastResolver`, `ApprovalService`,
`WriteBackService`, `ExplanationGenerator`, `AuditStore`, and `VerdictService`.

`VerdictService` is the composition point: it is the only module that calls `decide`, and every
surface reaches a Verdict through it. The design's `ConfigService` is realized as the
`ConfigRepository` adapter (`src/adapters/storage/configRepository.ts`) rather than as a service.

All Jira, Confluence, and Teamwork Graph reads run as the requesting user (Req 1.2, 22.1).
Failures degrade to `POSSIBLY_OMITTED` context or an `EXCLUDED` component — never a silent ALLOW.
