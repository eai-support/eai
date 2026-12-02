# Wait through pending_review during EAI-managed deploy

Issue [#3676](https://github.com/enterpriseaigroup/Issues2025/issues/3676)

## Problem

`eai deploy app <key> --source eai-managed --wait` returned immediately when
publication reached `pending_review`, even though `--wait` promises to poll
until a terminal state or `--timeout`. Callers had to manually loop `--resume`
until EAI review checks passed and merged.

## Acceptance criteria

- AC-1. `pollCliManagedSource` with `wait: true` continues polling through
  `pending_review` (as well as `deploying` and `handoff_pending`) until
  reaching `completed`, `failed`, or the `--timeout` deadline, invoking an
  optional progress callback with elapsed wait time.
- AC-2. `--no-wait` (`wait: false`) returns `pending_review` immediately on the
  first read with exit code `0` and without timeout fields.
- AC-3. `--timeout` is shared across `pollCliManagedSource` and the subsequent
  unified operation poll (`pollExactOperation`) so total wait time stays
  bounded by `--timeout`.
- AC-4. When `--wait` exhausts `--timeout` while still pending (such as
  `pending_review`), the CLI reports elapsed wait time (`timedOut: true` and
  `waitElapsedSeconds` in JSON, plus elapsed duration in text), includes
  `--resume` and `--recover-failed-review` guidance for `pending_review`, and
  exits non-zero (`process.exitCode = 1`).
- AC-5. When `pending_review` transitions to `failed` (such as
  `managed_review_checks_failed`), the CLI stops immediately, outputs failure
  details (`error.message` and `failedChecks` in text and JSON), and exits
  non-zero (`process.exitCode = 1`).

## Out of scope

Commander option help strings, `docs-site/static/` outputs, and PublicAPI /
Portal review-check workflows are unchanged.

## Config keys added

None.

## Verification

Run `npm run typecheck`, `npm run lint`, `npm run build`, and
`npm run test:eai-cli:ci`.
