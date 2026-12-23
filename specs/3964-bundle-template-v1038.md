# Bundle the template v1.0.38 release

Issue: https://github.com/enterpriseaigroup/Issues2025/issues/3964

**HOLD: merge and release only after every PROD region selects v1.0.38.**

## Problem

Template v1.0.38 at `45527171cc06bd13747bcbf65e1982a04647c17a` lets apps sign in
and out with Microsoft Entra on a custom domain. The CLI still bundles v1.0.31, so
`eai create` scaffolds apps whose custom-domain sign-in fails. AdminAPI refuses a
managed deployment whose template is not the region's approved pin, so releasing
the CLI before the regions move would break deployments of new apps.

## Acceptance criteria

- AC-1. `resources/linked-sources.json` and the producer pin name v1.0.38 at that exact commit, and `node scripts/verify-managed-deploy-producer-pin.cjs` passes. The Gofer pin does not change.
- AC-2. No region is recorded as approving v1.0.38 yet, so `node scripts/verify-platform-approved-template.cjs` fails and blocks `release.sh` and the release workflow.

## Before removing the hold

1. TEST and PROD (AE, CC and SWC) read back v1.0.38 after the Infra2025 pin rollout.
2. On this branch, update `.eai/platform-approved-app-template.json`: the Infra2025 merge commit, the verification date, all six `environments` pins and all six `bundledTemplateEnvironments`.
3. Rebase on `main`, move to the next unpublished version and regenerate the release files, so the published version and release date are right. Never replace the archive of a published version.
4. `node scripts/verify-platform-approved-template.cjs` passes, and the changelog entry names the regions that select v1.0.38.

Merging early also blocks every other CLI release, because the approval check would fail on `main`.

## Out of scope

Publishing the CLI, and Gofer or other linked-source updates.

## Config keys added

None.
