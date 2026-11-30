# Protect existing storage during type seed

An inherited SQL label can refer to records in the child's dedicated database. Use the published binding for updates and the runtime prefix for new definitions.

- AC-1. Read the exact app, owner and runtime workspace and check provisioning before saving or publishing. Conflicting readiness or an incomplete catalog blocks a seed.
- AC-2. For published dedicated PostgreSQL bindings, preview the whole manifest through regional PublicAPI. Match every returned grant to the bound enrollment and the exact child definition and revision, regardless of table prefix. An inherited prefix requires a grant. A runtime-prefixed table without a grant follows ordinary ownership checks. A changed binding stops the batch. Dry-run performs no schema or record writes.
- AC-3. A verified grant covers added optional fields and dropdown choices. Preserve existing choices and legacy relationships. After publication, `types diff` reports a field whose type or required flag differs. Ordinary legacy publication requires an exclusive claim for each existing type being published. Draft and deprecated entries are outside this ownership check. Direct CRUD fallback cannot publish an inherited type.

Run `npm test -- tests/integration/types.test.ts tests/unit/type-seed-preflight.test.ts`.
