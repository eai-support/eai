# Clarify workflow --ai-provider and workflow request CLI wording

Issue [#3874](https://github.com/enterpriseaigroup/Issues2025/issues/3874)

## Problem

1. `eai workflow provision --ai-provider <integrationKey>` help text only mentioned a
   workspace integration key, hiding that platform-managed `azure-openai` is also accepted.
2. `eai workflow request` and `E280` (`workflow_operator_required`) error guidance implied
   that `eai workflow request` queues a ticket for a platform operator, whereas PublicAPI#1495
   made `eai workflow provision --bind-ai-runtime` self-serve and `workflow request` only
   checks/reports runtime binding status.

## Acceptance criteria

- AC-1. `--ai-provider <integrationKey>` option help clearly states it accepts a workspace AI
  provider integration key or platform-managed `azure-openai`.
- AC-2. `eai workflow request` description, `--reason` help, and `eai --help` examples
  accurately describe `request` as a legacy status check and steer builders to
  `eai workflow provision <workflow-key> ... --bind-ai-runtime`.
- AC-3. `E280` in `error-codes.ts` and `error-guidance/catalog.ts` recommends
  `eai workflow provision <workflow-key> --app <app-key> --stage <stage> --bind-ai-runtime --ai-provider azure-openai --ai-model <model>`
  first without implying `workflow request` notifies an operator.
- AC-4. Generated docs (`error-guidance`, `release-assets`, `experience-assets`) and tests
  are updated and verified.

## Out of scope

Changing CLI command names, flags, exit codes, or PublicAPI routes.

## Config keys added

None.
