# Request depth=0 when reading published Object Types

Issue [#3850](https://github.com/enterpriseaigroup/Issues2025/issues/3850)

## Problem

`PlatformAPIClient.getPublishedObjectTypes` omits `depth=0`, so Configurator's
Payload REST API defaults to `depth=2` and embeds the full populated `Tenants`
and `parentTenant` documents inside every Object Type row (~16 KB per type).
`readConsistentObjectTypes` (`eai types pull`, `eai types seed`, `eai types diff`)
runs two full consecutive scans and compares every returned field byte-for-byte,
so unrelated tenant-document updates or read skew between scans trigger false
`"Object Types changed during pull..."` failures.

## Change

- Include `depth: 0` in the query parameters constructed by
  `PlatformAPIClient.getPublishedObjectTypes` (`src/lib/api.ts`) so Configurator
  returns unpopulated string `tenant` IDs rather than `depth=2` hydrated tenant
  documents.
- Preserve `readConsistentObjectTypes`'s call signature and every existing
  caller contract.

## Acceptance criteria

- AC-1. `PlatformAPIClient.getPublishedObjectTypes` sends `depth=0` on default,
  paginated/sorted export, `matching`, and capped-limit requests to
  `GET /v4/data/resources/object-types`.
- AC-2. `readConsistentObjectTypes` and `pullObjectTypesToFile` succeed with a
  real `PlatformAPIClient` sending `depth=0` on both scans and accept
  unpopulated string `tenant` IDs without changing `readConsistentObjectTypes`'s
  option shape.

## Out of scope

Configurator `ObjectTypes.tenant` schema (`maxDepth`) and AdminAPI publish error
handling (tracked separately under `#3850`).

## Config keys added

None.

## Verification

`npm run build`, `npm run typecheck`, `npm run lint`, `npm run test:eai-cli:ci`,
and `npm test`.
