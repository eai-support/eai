# Recover failed post-merge managed deployment workflows

Issue [#3800](https://github.com/enterpriseaigroup/Issues2025/issues/3800)

## Problem

When an EAI-managed publish merges its bot PR and enters `deploying`, a failing
GitHub Actions deployment workflow can leave the operation active and block
subsequent publishes with `409 CLI_MANAGED_SOURCE_OPERATION_ACTIVE`. Builders
need a safe CLI recovery command to close the failed deployment lock and clear
recovery guidance when observing `deploying` or hitting the recovery limit.

## Change

- Add `eai deploy app --recover-failed-deploy <operation-id>` (with optional
  `--workflow-run-id <id>`) calling PublicAPI
  `POST /v4/platform/tenants/{tenantId}/apps/{appKey}/cli-managed-source/operations/{operationId}/deployment-workflow-failure`.
- Validate exact `cli-managed-*` operation IDs, mutual exclusivity with
  `--resume`, `--retry`, `--recover-failed-review` and source flags, and
  positive integer `--workflow-run-id` before any network request.
- Inspect the exact operation via `GET .../cli-managed-source/operations/{operationId}`,
  idempotently replay already-recorded `workflowFailure`, reject `pending_review`
  (suggesting `--recover-failed-review`) and other non-`deploying` statuses,
  sanitize 4xx refusals (stripping VT and `\p{Cf}` controls before redaction),
  keep 5xx generic, and fail closed on unverified or mismatched responses.
- Map `409 CLI_MANAGED_WORKFLOW_FAILURE_LIMIT` in conflict guidance and `E263`,
  and surface `--recover-failed-deploy` in `CLI_MANAGED_SOURCE_OPERATION_ACTIVE`
  and `--resume` output for `deploying`.

## Acceptance criteria

- AC-1. `eai deploy app --recover-failed-deploy <operation-id>` (with optional
  `--workflow-run-id <id>`) validates inputs, reads and verifies the exact
  `deploying` operation (or replays an already-recorded `workflowFailure`),
  calls `POST .../deployment-workflow-failure`, sanitizes 4xx refusals without
  leaking controls/tokens or raw 5xx bodies, fails closed on unverified or
  mismatched responses, and prints clear JSON and text publish-again guidance.
- AC-2. `CLI_MANAGED_WORKFLOW_FAILURE_LIMIT` and
  `CLI_MANAGED_SOURCE_OPERATION_ACTIVE` surface actionable guidance (including
  `E263`), and `--resume` on a `deploying` EAI-managed operation points to
  `--recover-failed-deploy <operation-id>` when the post-merge workflow failed.

## Out of scope

PublicAPI/AdminAPI server endpoints and GitHub workflow execution logic.

## Config keys added

None.

## Verification

`npm run build`, `npm run typecheck`, `npm run lint`,
`npm run security:public-hygiene`, `npm run guidance:verify`,
`npm run docs:verify-api`, doc/smoke `--check` scripts, and
`npm run test:eai-cli:ci`.
