# Surface sanitized Portal refusal messages on failed review recovery

Issue [#3811](https://github.com/enterpriseaigroup/Issues2025/issues/3811)

## Problem

When `POST /api/platform/generated-apps/cli-managed-source/managed-review-failure` returns HTTP 409 or another 4xx refusal with a JSON `message` (for example `"No required EAI review check failed."` or `"EAI review checks are still running; try again when they finish."`), `recoverFailedCliManagedReview` in `src/lib/eai-managed-source-review-failure-client.ts` discarded the entire response body and emitted only a generic `MANAGED_REVIEW_RECOVERY_REFUSED (HTTP 409)` error, leaving operators without actionable context.

## Acceptance criteria

- AC-1. On HTTP 409 and other 4xx responses from `managed-review-failure`, `recoverFailedCliManagedReview` parses the JSON `message` field, redacts credential-shaped values and the active CLI bearer token via `redactSupportText`, strips terminal VT escape sequences plus C0/C1/Unicode format controls, bounds length, and surfaces the sanitized refusal reason in the thrown `ManagedSourceError` message and `details.serverMessage`; empty, malformed, oversized 4xx bodies and 5xx responses fall back to the generic guidance without leaking raw upstream text.

## Out of scope

- Admin-Portal workflow polling window and `managed-review-failure` check verification (tracked in the sibling Admin-Portal PR).
- Surfacing raw HTTP 5xx server error bodies.

## Tests

Vitest tests tagged `3811-cli-review-recovery-409-message:AC-1` in `tests/unit/eai-managed-source-review-failure.test.ts` and `tests/integration/eai-managed-deploy.test.ts`.
