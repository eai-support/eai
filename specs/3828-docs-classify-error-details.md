# Surface document upload and classify error details in the CLI

Issue [#3828](https://github.com/enterpriseaigroup/Issues2025/issues/3828)

## Problem

When `POST /v4/data/documents/upload` rejects a document with `415 UNSUPPORTED_MEDIA_TYPE` or `503 DOCUMENT_LIFECYCLE_NOT_ACCEPTED`, `readResponseError` in `src/commands/docs.ts` only reads top-level `code` and `message`, collapsing per-document `documents[].error` entries to `"HTTP 503"` and dropping structured accepted-format lists (`supportedExtensions`, `supportedContentTypes`, `acceptedFormats`).

## Change

- Add `readDocumentErrorDetails` and `handleDocumentSubmissionFailure` in `src/commands/docs.ts` to extract per-document error entries (`documentId`, `filename`, `status`, `error`) and accepted format lists (`supportedExtensions`, `supportedContentTypes`, `acceptedFormats`), while keeping HTTP 422 field-validation redaction intact.
- Update `readResponseError`, `eai docs upload`, and `eai docs classify` so both text and JSON error outputs surface per-document error details and accepted formats.

## Acceptance criteria

- AC-1. `eai docs classify` and `eai docs upload` surface per-document `error` details (filename/document ID and error message) from rejected upload responses in both text and JSON formats instead of collapsing to bare HTTP status text.
- AC-2. `eai docs classify` and `eai docs upload` surface accepted file formats (`supportedExtensions`, `supportedContentTypes`, `acceptedFormats`) from 415/validation rejections in both text and JSON formats while preserving 422 field-validation redaction.

## Out of scope

Changing PublicAPI validation status codes (handled in the PublicAPI sibling PR) or modifying `eai kb upload` error formatting.

## Config keys added

None.

## Tests

`tests/integration/docs-classify.test.ts` (included in `test:eai-cli:ci`) covers AC-1 and AC-2 across text and JSON output modes.
