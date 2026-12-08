# Bundle the template v1.0.31 deployment workflow

Issue [#3796](https://github.com/enterpriseaigroup/Issues2025/issues/3796)

## Problem

Template v1.0.31 at `80be06483771d6fa65e0365b3da7d224084bc615` adds company
sign-in for apps. Its deploy workflow and evidence collector send the app's
`companySignIn` and `tenantMode` settings with CLI-managed deploy evidence.
The CLI still bundles v1.0.27, and the daily linked-source sync fails because
the approved TEST regions no longer match the newest template release.

## Acceptance criteria

- AC-1. The CLI bundles the v1.0.31 workflow, collector and evidence test, and its producer pin verifies at that exact commit.
- AC-2. The checked-in platform expectation records v1.0.31 for TEST AE, CC and SWC at the Infra2025 commit that selects it, and records PROD at its v1.0.27 pin.

## Out of scope

Publishing a CLI release, which stays held until the PROD pins carry the
bundled template (all six regions, `verify-platform-approved-template.cjs`).
Gofer and other linked-source drift.

## Config keys added

None.
