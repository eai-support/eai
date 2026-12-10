# Resource audit history command (`eai resources history`)

Issue [#3832](https://github.com/enterpriseaigroup/Issues2025/issues/3832)

## Problem

PublicAPI exposes `GET /v4/data/resources/{tenant_id}/{object_type}/{resource_id}/history`
(`proxy_history_v4`, backed by ResourceAPI's `get_history`), returning paginated
audit entries (`previous_data`, `new_data`, `changed_by`, `changed_at`, etc.),
but `eai resources` lacked a `history` subcommand.

## Change

- Add `PlatformAPIClient.getResourceHistory(objectType, id, { page, limit })`
  in `src/lib/api.ts` using `toObjectTypeSlug`, `encodeURIComponent(id)`, and
  `this.publicRequest(..., 'GET')`.
- Add `eai resources history <type> <id>` in `src/commands/resources.ts` with
  `--tenant-id`, `--page` (`>= 1`, default `1`), `--limit` (`1..100`, default
  `25`), `--format <text|json>`, and `--json`.

## Acceptance criteria

- AC-1. `eai resources history <type> <id>` resolves workspace context via
  active selection or `--tenant-id`, converts `<type>` via `toObjectTypeSlug`,
  validates `--page` (`>= 1`) and `--limit` (`1..100`) before auth/HTTP, and
  requests `GET /v4/data/resources/{tenantId}/{slug}/{encodedId}/history`
  with optional `page` and `limit` query parameters.
- AC-2. `--format json` (and `--json`) emits the redacted `HistoryListResponse`
  JSON on stdout; text mode prints a paginated summary header, handles empty
  `docs`, renders redacted field diffs or data snapshots with timestamp, action,
  id, and actor, and prints a `--page` hint when `hasNextPage` is true.
- AC-3. Non-2xx HTTP responses route through `failResourceResponse`
  (`resources.history`) to emit the CLI error envelope in JSON mode or guidance
  text in text mode; invalid JSON or non-object 200 payloads fail closed with
  `E203` without leaking secrets.

## Out of scope

- Filtering history by action or actor (not exposed by PublicAPI/ResourceAPI).
- Live deployed ResourceAPI mutation/history smoke in `eai-full-e2e-smoke.cjs`.

## Tests

`tests/integration/resources-command.test.ts`, `tests/integration/resources.test.ts`,
and `tests/integration/platform-api-client.test.ts` (all in `test:eai-cli:ci`)
cover `AC-1`..`AC-3` with MSW and `PlatformAPIClient` transport checks.
