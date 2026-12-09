# Company sign-in for apps: read the platform's sign-in answer

Issue: https://github.com/enterpriseaigroup/Issues2025/issues/3796

## Problem

Found in the 9 Dec TEST hand test of `eai provision entra --company-sign-in`:

- The CLI looks for `companySignIn` in the setup answer, but PublicAPI sends `signinFlow`, plus
  `signinFlowNote` when a company sign-in request left the app on another flow. So the CLI warned
  "The platform did not confirm company sign-in" for an app that was on the company sign-in flow.
- After a failed credential call (a 502 that happened before AdminAPI began issuing), the local
  pending record made every rerun require `--reissue-local-secret`, although nothing was issued.

## Change

- With company sign-in requested, a `signinFlow` without `signinFlowNote` confirms it only when
  `signinCompleteness` reports the flow bound (the unscoped path names the requested flow even
  when its best-effort bind failed). With the note it doesn't. An explicit `companySignIn` wins.
- A pending local record no longer blocks a new request when the fresh platform receipt is
  `ready` with no credential key: the platform never began issuing for this registration. Any
  other receipt (`credential-issued`, `blocked`, a key present) still requires the explicit flag.

## Config keys added

None.

## Acceptance criteria

- AC-1. `eai provision entra --company-sign-in` reports company sign-in when the platform names a
  flow without a note and reports it bound; it warns when the note is present or the bind failed.
- AC-2. After a failed credential call, a rerun with `--create-local-secret` issues the credential
  without `--reissue-local-secret` when the platform receipt is still `ready` with no key.

## Verification

`npx vitest run tests/integration/provision.test.ts`, then `npm test`, `npm run lint`, `npm run typecheck`.
The prepared 3.20.21 archive and registry listings are rebuilt (`npm run build`, `npm pack --ignore-scripts`,
`node scripts/generate-registry.cjs`), as for any source change without a version bump.
