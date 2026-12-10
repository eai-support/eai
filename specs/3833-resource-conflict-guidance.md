# Resource Version Conflict Guidance

HTTP 409 optimistic-locking conflicts from `eai resources update` and resource mutations must report dedicated version-conflict guidance instead of falling back to `E205` (`child_relation_invalid`).

- AC-1. HTTP 409 version conflicts from `eai resources update` and resource mutations resolve to `resource_version_conflict` (`E277`) via operation-aware guidance lookup rather than matching `child_relation_invalid`.
- AC-2. The returned guidance instructs the caller to fetch the current record with `eai resources get <type> <id>` and retry with the latest `--version`, with no mutating workspace-repair suggestions (`workspace bootstrap-admin`, `user invite`).
- AC-3. Existing `child_relation_invalid` (`E205`) guidance continues to work for `workspace.bootstrap-admin`, `user.role`, and `user.invite`, and generated error-guidance docs stay synchronized.

Run `npx vitest run tests/integration/resources-command.test.ts tests/integration/error-guidance.test.ts`.
