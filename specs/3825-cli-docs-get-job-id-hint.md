# 3825 Surface --job-id remediation in eai docs get

Issue: https://github.com/enterpriseaigroup/Issues2025/issues/3825

## Problem

Running `eai docs get <documentId>` without `--job-id` on a business-document workspace surfaces a raw server failure (`DOCUMENT_JOB_ID_REQUIRED`, or on older PublicAPI builds `404 PASSIVE_SCHEMA_OBJECT_TYPE_NOT_PROVISIONED` for `planning-application-document`) without telling the user to pass `--job-id <jobId>`.

## Change

- Detect `DOCUMENT_JOB_ID_REQUIRED` and the legacy `PASSIVE_SCHEMA_OBJECT_TYPE_NOT_PROVISIONED` (`planning-application-document` when `--job-id` was omitted) in `docs get` (`src/commands/docs.ts`).
- Emit `error.code: "DOCUMENT_JOB_ID_REQUIRED"` and clear `--job-id <jobId>` remediation in both `--format json` and `--format text` output.

## Acceptance criteria

- AC-1. When PublicAPI returns `DOCUMENT_JOB_ID_REQUIRED` or an older server returns `PASSIVE_SCHEMA_OBJECT_TYPE_NOT_PROVISIONED` for `planning-application-document` while `--job-id` was omitted, `eai docs get <documentId>` exits non-zero and prints `--job-id <jobId>` remediation in both JSON and text output.
- AC-2. When `--job-id` is provided (or when `PASSIVE_SCHEMA_OBJECT_TYPE_NOT_PROVISIONED` is for another Object Type), the server error is preserved without rewriting it to `DOCUMENT_JOB_ID_REQUIRED`, and normal `eai docs get` reads succeed unchanged.

## Tests

`tests/integration/docs-classify.test.ts` covers AC-1 and AC-2 across JSON and text output.
