# Stop telling free-plan builders that AI chat is blocked

Issue [#3919](https://github.com/enterpriseaigroup/Issues2025/issues/3919)

## Problem

A builder on the free Experiment plan asked an AI coding assistant to add AI chat to
their app. Following the CLI's guidance, the assistant ran `eai workflow status` and
`eai workflow readiness`, got `runtime_workflow_not_bound` and `paid_upgrade_required`,
and said chat was blocked. It is not:

- `eai workflow status` reports operator-managed runtime workflows only.
- Builder readiness reports `paid_upgrade_required` whenever the workspace has no
  active paid subscription.
- The app's own chat call (template `useChat(workflowId, stage)`, as the signed-in
  user) works on every plan when it sends a string `runtime_context` with an
  `ai_config` object, or when a prompt is saved for that workflow and stage in Admin
  Portal. Each message spends workspace AI credits; with none left, chat can be
  refused with `credits_exhausted`.

## Acceptance criteria

- AC-1. The bundled Gofer AI-assistant guidance (Claude, Codex, Gemini and other
  copies) states the behaviour above and that workflow status and readiness codes do
  not decide whether app chat works. It lands by pinning the Gofer release that
  carries it; the bundled tree must still match that pin.
- AC-2. `eai errors explain E250` and `E280` say app AI chat is not blocked, name
  `runtime_context` with `ai_config`, and say chat spends workspace AI credits. E280
  keeps `eai workflow provision --bind-ai-runtime` as its fix, only for apps that need
  a provisioned workflow runtime.
- AC-3. Generated error-guidance docs match the catalog.

## Out of scope

What `eai workflow status` and `eai workflow readiness` check, plan rules (owned by
the platform's plan metadata and access policy), prices and credit amounts.

## Config keys added

None.
