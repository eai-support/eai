# Tenant GitHub connection CLI flow and 403 guidance

Issue [#3812](https://github.com/enterpriseaigroup/Issues2025/issues/3812)

## Problem

When `eai deploy app --source customer-owned` fails repository registration with
HTTP 403 `GITHUB_CONNECTION_NOT_AUTHORIZED` (`"The repository is not bound to the
tenant's approved GitHub connection."`), `repositoryNextAction` matches `"tenant"`
before `"connection"` and prints misleading account-switch guidance (`eai whoami`).
In addition, workspace administrators have no supported CLI command to create or
update the tenant `github-connection` record that `PublicAPI` requires before
verifying the live GitHub App installation.

## Change

- Check explicit `GITHUB_CONNECTION_NOT_AUTHORIZED` and GitHub connection terms in
  `repositoryNextAction` before the generic 403 `"tenant"` check, pointing directly
  to `eai deploy github connect` (with exact `--tenant-id`, `--installation-id`,
  and `--repo`) and Admin Portal deployment settings.
- Add `eai deploy github connect --installation-id <id> --repo <owner/repo> [--tenant-id <id>] [--account-type <Organization|User>] [--repository-selection <all|selected>] [--dry-run] [--format text|json]`.
- Validate inputs before network calls, read existing tenant `github-connection`
  resources to avoid duplicates, and idempotently create, update, or report an
  unchanged record matching `PublicAPI`'s `github-connection` schema (`tenantId`,
  `targetCompanyTenantId`, string `installationId`, `accountLogin`,
  `status: "connected"`, `connectedAt`, `connectedBy`, optional `accountType` /
  `repositorySelection`, and `metadata`).

## Acceptance criteria

- AC-1. HTTP 403 `GITHUB_CONNECTION_NOT_AUTHORIZED` (and 4xx messages mentioning
  both `"tenant"` and `"connection"` / `"github-connection"`) emits remediation
  pointing to `eai deploy github connect` (with `--tenant-id`, `--installation-id`,
  and `--repo`) and Admin Portal deployment settings instead of tenant
  account-switch guidance; non-connection 403 tenant errors retain account-switch
  guidance.
- AC-2. `eai deploy github connect` validates inputs before network access,
  lists existing tenant `github-connection` resources to avoid duplicates,
  creates or updates the `github-connection` resource with `PublicAPI`'s exact
  schema (including string `installationId` and `targetCompanyTenantId`), keeps
  already-connected matches unchanged, supports `--dry-run`, and formats both
  `json` and `text` output.

## Out of scope

Changing `PublicAPI`'s live GitHub App installation check or `Authz` policies.
`PublicAPI` continues to enforce workspace-admin write permissions on
`github-connection` and live GitHub App private-repository verification during
deployment.

## Config keys added

None.
