# Extend source-unknown deploy timeout and advise --resume on retry timeout

Issue [#3814](https://github.com/enterpriseaigroup/Issues2025/issues/3814)

## Problem

`eai deploy app --retry` uses `PlatformAPIClient.requestSourceUnknownDeployment`
to release accepted build evidence via `POST .../source-unknown/deploy`. Because
that call fell back to the 30-second `MANAGED_PUBLIC_REQUEST_TIMEOUT_MS` ceiling
even when `--timeout 900` was supplied, slow rollouts (~60s+) timed out on the
client while completing on the server, and the CLI emitted a generic failure
advising to retry instead of `--resume <operationId>`.

## Acceptance criteria

- AC-1. `PlatformAPIClient.requestSourceUnknownDeployment` passes
  `{ ceilingMs: MANAGED_RUNTIME_SETUP_TIMEOUT_MS }` (180s, matching
  `bootstrapSourceUnknownRuntime`) and remains bounded by `managedRequestTimeoutMs`
  (`--timeout`) and an optional per-request `timeoutMs` budget.
- AC-2. When `requestSourceUnknownDeployment` times out during
  `eai deploy app --retry`, the CLI fails with clear recovery guidance advising
  the builder to run `--resume <operationId>` to check server progress before
  re-retrying.

## Out of scope

Server-side PublicAPI / TenantInfra rollout timeouts and `eai-managed` bundle
publication paths are unchanged.

## Config keys added

None.
