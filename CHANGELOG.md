# Changelog

## Unreleased

- Bundle template v1.0.38 (up from v1.0.31), so new apps support Microsoft
  Entra sign-in and sign-out on a custom domain and only follow sign-in
  redirects back to the app's own address. The deploy workflow and evidence
  collector are unchanged from v1.0.31. TEST and PROD still select v1.0.31, so
  no release is published from this change until all six regions select v1.0.38.

- Bundle template v1.0.31 (up from v1.0.27), which adds company sign-in for
  apps: CLI-managed deploy evidence carries the app's
  `EAI_COMPANY_SIGN_IN_ENABLED` and `EAI_TENANT_MODE` settings, and an invalid
  value in either fails the build in every deploy mode. It also brings
  v1.0.28 to v1.0.30: the deploy workflow now fails on high-severity production
  dependency advisories (`npm audit --omit=dev --audit-level=high`) and checks,
  rather than installs, the Linux CSS bindings. A customer-owned app adopting
  the new workflow may need to refresh its dependencies first; see the
  template's [Zod 4 migration notes](https://github.com/eai-support/eai-app-template/blob/v1.0.31/README.md#migrating-existing-apps-to-zod-4).
  TEST and PROD (AE, CC and SWC) select v1.0.31.

- Add repeatable `--allow-ignored-file` approval for exact Git-ignored paths in
  EAI-managed deployment and source validation. Unapproved paths block upload,
  and approved files still go through credential checks.

- Bundle the template v1.0.27 deployment workflow, which repairs the evidence
  check that failed customer-owned deployments. DEV and TEST select v1.0.27;
  PROD stays on v1.0.23, so no release is published from this change.

- Fix `eai deploy app --source customer-owned`: dispatch the workflow first and
  set up the runtime identity once the service holds the deployment for it.
  The earlier order was refused before any workflow ran. `--resume` stays
  read-only and names the `--retry` command when a deployment is held.
  Runtime setup now allows 180 seconds, reports a timeout with the retry
  command, and accepts PublicAPI's reply shape.

- Prepare 3.20.11 with template v1.0.23 and its exact managed deployment
  producer. Linked-source refresh captures the producer, Gofer version and
  complete bundle identity together; scheduled validation prepares matching
  registry archives and documentation before tests. Publication remains separate.

- Remove retired deployed CLI surfaces from owner coverage declarations while
  retaining native tests/checks and existing PublicAPI declarations.

- Add `eai login --switch-account`, which sends `prompt=select_account` on
  the authorize request so the browser shows its account picker instead of
  reusing the session it already holds. EAI Setup runs `eai logout` and then
  this command for its Use a different account action. Prepared as 3.20.10.

- Support nonempty UTF-8 Markdown KB files (`.md`/`.markdown`) with canonical
  `text/markdown` headers and metadata. Normalize the compatibility alias and
  limit empty/octet/plain MIME fallback to Markdown filenames. Preserve bytes,
  filenames and existing upload/readback/index custody; keep generic resource,
  configured document and typed-CU policies unchanged.

- Reuse safe supported-format guidance when an identity-verified KB indexing
  response explicitly reports an unsupported content type. Keep stored-document
  warnings and all unknown-error, single-request and no-cleanup behavior.

## 3.20.8 — prepared

- Preserve PDF, Word and other filename MIME types for resource file uploads,
  with an optional validated content type.
- Add tenant-explicit Knowledge Base upload and indexing through the existing
  Portal API flow, resolving the workspace's regional API before writing.
- Reject unsupported KB extraction types before record creation, with specific
  safe input errors. General resource and Curate uploads stay unchanged.
- Keep failed, uncertain and pending outcomes visible without automatic retries
  or deletion. Preserve upload-owned file metadata through a readback instead
  of a redundant record update. Configured document and Curate upload behavior
  is unchanged.

This local release preparation has not been published or deployed.
