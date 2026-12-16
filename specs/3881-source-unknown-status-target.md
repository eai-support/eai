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

## Out of scope

PublicAPI behaviour, other commands, output shape.
