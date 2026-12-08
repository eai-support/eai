# Allow untouched staged-template evidence tests in local managed-source validation

Issue [#3799](https://github.com/enterpriseaigroup/Issues2025/issues/3799)

## Problem

During staged template rollouts, TEST can require a newer reviewed
`eai-app-template` commit (for example `v1.0.30` for `#3653`) while PROD and the
CLI's `resources/linked-sources.json` remain on the previous cross-environment
pin (`v1.0.27`, enforced by `#3639`). When the newer template updates
`tests/source-unknown-deployment-evidence.test.mjs`, `buildCliManagedSourceBundle`
in `src/lib/eai-managed-source.ts` rejects untouched scaffolds with
`MANAGED_SOURCE_EVIDENCE_TEST_STALE`, deadlocking managed publishing on TEST.

## Acceptance criteria

- AC-1. A project initialized directly from a non-bundled template commit
  (`!templateChanged && templateCommitSha !== bundledTemplateCommitSha()`)
  whose `tests/source-unknown-deployment-evidence.test.mjs` is present in and
  unchanged from the initial `eai init` scaffold commit passes local managed
  source validation (`buildCliManagedSourceBundle` / `deploy source validate`)
  so the target environment's EAI-managed review workflow verifies it.
- AC-2. Editing `tests/source-unknown-deployment-evidence.test.mjs` after the
  initial scaffold commit on a staged-template project fails closed with
  `MANAGED_SOURCE_EVIDENCE_TEST_STALE` unless it matches the canonical copy.
- AC-3. A project whose `templateCommitSha` equals the CLI's bundled template
  commit (`resources/linked-sources.json`) fails closed with
  `MANAGED_SOURCE_EVIDENCE_TEST_STALE` whenever its evidence test differs from
  the CLI's canonical copy, even if present in the initial scaffold commit.
- AC-4. A project with a committed template migration (`templateChanged === true`)
  whose evidence test does not match the CLI's canonical copy continues to fail
  closed with `MANAGED_SOURCE_EVIDENCE_TEST_STALE`.

## Out of scope

- Changing `#3639` CLI release-gate checks (`verify-platform-approved-template.cjs`)
  or bumping `resources/linked-sources.json` ahead of PROD template promotion.
- Relaxing server-side AdminAPI template-pin admission or GitHub review checks.

## Tests

`tests/unit/eai-managed-source.test.ts` covers AC-1 through AC-4 alongside the
existing stale-evidence-test regression test.
