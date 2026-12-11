# Keep hosted publish waits alive and read only the workspaces a command uses

Issue [#3861](https://github.com/enterpriseaigroup/Issues2025/issues/3861)

## Problem

`eai deploy app --source eai-managed` stopped waiting on the first failed status
read. A 503 while PublicAPI or its upstream restarted, a rate limit, a read that
timed out or a dropped connection ended the command, and the guidance pointed to
`--retry`, which may upload or dispatch again, instead of the read-only
`--resume`. Separately, every command that loads workspace memberships read the
management details of every workspace at once: 100 workspaces sent 100
`getTenant` requests in parallel, even for a deploy that uses one workspace.

## Acceptance criteria

- AC-1. While waiting, the publication poll and the deployment-readiness poll
  read the status again with jittered backoff (2 s floor, growing to about 30 s)
  after HTTP 429, 500, 502, 503 or 504, a status read that timed out, or a
  network failure, until the existing `--timeout` deadline. No write is repeated.
- AC-2. 403, 404, 409 and other 4xx answers stay final.
- AC-3. Text output prints one still-waiting line per failed read. JSON output
  stays a single document with nothing extra.
- AC-4. When the deadline arrives, the result names the exact read-only command
  `eai deploy app <app> --target eai --tenant-id <owner> --target-tenant-id
  <runtime> --environment <env> --source eai-managed --resume <id> --format json`.
  A failed publication status read names the same command instead of `--retry`.
- AC-5. A deploy, provision or other command that names a workspace (flag or
  active workspace) reads management details for that workspace only.
  `eai whoami` and `eai workspace info` read none from the membership list.
- AC-6. `eai workspace list`, `eai workspace select` without an argument and the
  interactive workspace prompt shown when no workspace is selected still read
  every workspace, with at most 4 requests in flight.

## Out of scope

Customer-owned (`source-unknown`) polls and their `--retry` guidance, which that
flow needs to move a held deployment on. The first routing read of `--resume`
and `--retry` stays a single read. `Retry-After` is not read.

## Config keys added

None.
