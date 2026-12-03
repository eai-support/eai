# Explain "out of credits" in the CLI

Issue [#3502](https://github.com/enterpriseaigroup/Issues2025/issues/3502)

## Problem

Credit metering is live in PROD Australia. When the credit gate moves to
`enforce`, PublicAPI refuses usage from a workspace with no credits left with
HTTP 402 and `{"error": "CREDITS_EXHAUSTED", "message": "This workspace has run
out of credits.", "recovery": [...]}`. The CLI had no guidance for that code, and
each command reports failures its own way, so a person saw only a generic
"<operation> failed" line with no reason and no next step.

## Acceptance criteria

- AC-1. Error guidance `E259` (`credits_exhausted`) resolves HTTP 402 with
  server code `CREDITS_EXHAUSTED`. It says the workspace ran out of credits, that
  nothing changed, that retrying does not help, and that a workspace admin tops
  up or upgrades in the Admin Portal.
- AC-2. Every PublicAPI request made through `PlatformAPIClient` checks for that
  402. The first one in a run prints the E259 guidance to stderr once; the
  command then reports its own failure as before. The response body is left
  unread for the command.
- AC-3. Machine-readable runs (`--format json`, `--json`, `--describe`) print
  nothing extra, so stderr keeps only their JSON envelope; the code is still
  recorded for `eai support`.
- AC-4. Other 402 codes, non-JSON bodies and other statuses print nothing.

## Out of scope

- Buying credits from the CLI (the Admin Portal owns plans and top-ups).
- Showing the server's `recovery` list per caller; the guidance names the Admin
  Portal for every case.

## Tests

`tests/unit/credits-exhausted.test.ts` (also in `test:eai-cli:ci`) covers AC-1 to
AC-4 through `PlatformAPIClient.requestPublicApi` with a stubbed 402.
