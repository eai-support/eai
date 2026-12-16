# Add --target-tenant-id to eai app deploy-source-unknown-status

Issue [#3881](https://github.com/enterpriseaigroup/Issues2025/issues/3881)

## Problem

An app enrolled at a company workspace A that deploys into a child runtime workspace B (the
`eai create` layout) cannot have its latest source-unknown deployment read. The CLI never sends
`targetTenantId`, so PublicAPI assumes target == A and answers `502 ADMINAPI_DEPLOYMENT_SCOPE_MISMATCH`.

## Acceptance criteria

- AC-1. `eai app deploy-source-unknown-status <key> --target-tenant-id <id>` appends
  `?targetTenantId=<encoded id>` to `.../source-unknown/deployments/latest`.
- AC-2. Omitting the option keeps the exact existing request (no query string).
- AC-3. An empty or unsafe value fails with `E305` before any network call, like `eai app delete`.
- AC-4. When neither `--target-tenant-id` nor `--tenant-id` is given from a child runtime
  workspace, `deploy-source-unknown-status` resolves the owning company workspace and runtime
  target via the authorized app-binding route (`GET .../apps/<key>/binding`, on empty enrollment
  lookup or on initial 404 under `--skip-validate`), sends `?targetTenantId=<encoded runtime>`,
  and surfaces it in text (`Target Workspace:`) and JSON (`targetTenantId`) output. Same-workspace
  active tenants and explicit `--tenant-id` without `--target-tenant-id` omit the query string.
- AC-5. On an `ADMINAPI_DEPLOYMENT_SCOPE_MISMATCH` error response, `deploy-source-unknown-status`
  fails via `fail(..., { format })` with an actionable hint to run from the child workspace or
  pass `--target-tenant-id <child-workspace-id>`.

## Out of scope

PublicAPI behaviour, other commands.
