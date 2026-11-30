# Managed browser test guidance

Issues2025 #3647

- AC-1. A changed `.github/workflows/ci.yml` still fails managed source
  validation with `SOURCE_SCOPE_UNSUPPORTED`.
- AC-2. The error points to `test:e2e`, `tests/e2e` and
  `tests/business-scenarios` for an approved template with browser CI.
- AC-3. `--recover-failed-review` displays the failed Chromium check and the
  command to publish corrected source in the same hosting slot.

## Black-box / lifecycle tests

The CLI's existing source validation suite exercises the local command
without GitHub or publishing credentials.
