# Record the PROD v1.0.31 template approval

Issue: https://github.com/enterpriseaigroup/Issues2025/issues/3796

## Problem

The CLI bundles template v1.0.31 at `80be06483771d6fa65e0365b3da7d224084bc615`,
but its approval record still lists PROD at v1.0.27, so
`verify-platform-approved-template.cjs` blocks the CLI release.
Infra2025 1477 (merge commit `b723104a4797f05f97722c0b70a64f77f52a4d14`) moved the
PROD pins to v1.0.31, and on 14 Dec 2026 they were published to PROD AE and CC
(`template-pins-only`, Infra2025 runs 49183778132 and 49184805051) and to PROD SWC
(protected Sweden publication, Infra2025 run 49186492280).

## Acceptance criteria

- AC-1. The approval record names v1.0.31 at `80be0648…` for PROD AE, CC and SWC, cites the Infra2025 merge commit that selects it, and lists all six regions as approved.
- AC-2. `node scripts/verify-platform-approved-template.cjs` passes on this branch.

## Out of scope

Publishing the CLI release (`./release.sh`) and EAI Setup, which follow this merge
with the owner's OK. No CLI code, template or test changes.

## Config keys added

None.
