# Skip unchanged legacy-prefix bindings and guide schema-update review

Issue: https://github.com/enterpriseaigroup/Issues2025/issues/3834

## Problem

When `eai types seed` runs on an app whose published dedicated PostgreSQL tables use an older app storage prefix, `readPublicationCatalog` requires an additive-schema grant for every published type, including unchanged sibling types with zero schema diff. When review is required for a changed type, the CLI does not print the supported command path to record the permission and preview the update.

## Acceptance criteria

- AC-1. Treat published PostgreSQL Object Types with older/inherited table prefixes (`per-tenant-database` and `per-tenant-schema`) whose local definition has zero schema diff against the verified remote published definition as clean no-ops during `eai types seed` and `eai types seed --dry-run`, without raising `EAI_PUBLISHED_BINDING_REVIEW_REQUIRED` or sending unchanged legacy-prefix definitions to preview or write endpoints. Preserve `#3704` fail-closed validation whenever metadata is incomplete/ambiguous, a storage binding changes, or any schema field changes on a legacy-prefix type.
- AC-2. When a changed published type requires binding review (`EAI_PUBLISHED_BINDING_REVIEW_REQUIRED`), preserve fail-closed enforcement, name only the affected changed slug(s), and emit an exact actionable `nextAction` (in JSON output and text guidance) giving the supported `eai publicapi put /v4/platform/tenants/<runtime>/apps/<appKey>/schema-permissions/<definitionId>` command and `eai types seed --dry-run` preview command (or binding-restoration commands when the storage binding itself changed).

## Out of scope

Platform schema-permission authorization policy, backend manifest handling, and ResourceAPI undeclared-field storage behavior.

## Config keys added

None.

## Verification

Run `npm run build && npm run typecheck && npm run lint` and `npx vitest run tests/unit/type-seed-preflight.test.ts tests/integration/types.test.ts`.
