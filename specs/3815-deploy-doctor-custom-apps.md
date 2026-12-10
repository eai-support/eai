# Deploy doctor passes on healthy custom CLI apps without workflowId or TenantInfra probe secrets

Issue: https://github.com/enterpriseaigroup/Issues2025/issues/3815

## Problem

Running `eai deploy doctor` right after deploying a healthy custom CLI app fails two checks:
1. `runtime-config` unconditionally requires `workflowId` in `/api/eai/config`, even when the app does not declare a generated workflow binding.
2. `readiness` fails the overall verdict when `EAI_READINESS_PROBE_TOKEN` (a TenantInfra-only secret unavailable to customers) is absent from the developer's local shell.

## Acceptance criteria

- AC-1. `deploy doctor`'s `runtime-config` check only requires `workflowId` when the app declares a generated workflow runtime binding (via explicit generated-workflow capability or a non-empty `WORKFLOW_{KEY}_ID` declaration for that workspace key), even when stock `eai-app-template` `src/lib/generated-workflow/` and `src/components/generated-workflow/` directories are present; custom CLI apps require a non-empty `tenantId`.
- AC-2. When `EAI_READINESS_PROBE_TOKEN` is absent in a local developer CLI run, the canonical `readiness` probe is never sent, is reported with `status: "skip"` and `authenticatedReadiness: false` instead of failing the overall verdict, and still fails closed when `--require-authenticated-readiness` is passed or when `EAI_READINESS_PROBE_TOKEN` is set but other required probe headers/assertions fail.
- AC-3. Running `eai deploy doctor` (both `--url` and `--operation-id` modes) against a healthy custom CLI app without `EAI_READINESS_PROBE_TOKEN` exits with `status: "pass"` while preserving truthful `authenticatedReadiness: false`, and automatically supplies verified operation metadata headers when `EAI_READINESS_PROBE_TOKEN` is present.

## Verification

Unit/integration tests tagged `3815-deploy-doctor-custom-apps:AC-1` through `AC-3` in `tests/integration/runtime-contract.test.ts` and `tests/integration/eai-managed-deploy.test.ts`.
