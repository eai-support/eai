# Company sign-in for apps in the CLI

Issue [#3796](https://github.com/enterpriseaigroup/Issues2025/issues/3796)

## Problem

Apps built on EAI can put their users on a company sign-in page, where people
sign in with their organisation's Microsoft account. The builder needs to ask
for that page when the app's sign-in is set up, the app needs its runtime
settings (`EAI_COMPANY_SIGN_IN_ENABLED`, `EAI_TENANT_MODE`) accepted by the
runtime contract, and an app's Object Types need to declare what App users may
do with their records (`appUserPermissions`).

## Change

- `eai provision entra --company-sign-in` and `eai create|init --company-sign-in`
  send `companySignIn: true` on the provisioning request (ordinary and scoped
  paths), record `EAI_COMPANY_SIGN_IN_ENABLED=true` and print the page the
  platform confirms (or warn). A recorded setting is sent again on later runs.
- On an app that already has `ENTRA_CLIENT_ID`, `--company-sign-in` or
  `--no-company-sign-in` moves it between pages through PublicAPI
  `POST .../apps/{app_key}/signin-flow` and records the setting only on success.
- The runtime contract accepts `environment.optional`, `EAI_TENANT_MODE`
  (`fixed`|`group`; group makes `NEXT_PUBLIC_EAI_TENANT_ID` optional) and
  `EAI_COMPANY_SIGN_IN_ENABLED` (`true`, `false` or unset).
- Object Types accept unique `appUserPermissions` from `create`, `update_own`,
  `update_any`, `delete_own`; `eai types validate|seed` refuse anything else.

## Acceptance criteria

- AC-1. `eai provision entra` sends `companySignIn` only when asked or recorded, on both paths, records the setting and reports the confirmed page or a warning.
- AC-2. The runtime contract accepts both settings, refuses invalid values, and makes `NEXT_PUBLIC_EAI_TENANT_ID` optional only in group mode.
- AC-3. `appUserPermissions` is accepted when absent, empty or a unique subset of the four values, refused otherwise, and published through the app manifest.
- AC-4. `eai create` forwards `--company-sign-in` to `init`, which records the setting and asks for company sign-in when it provisions sign-in.
- AC-5. On an app with sign-in, the flag moves it between pages and records the confirmed setting; a refused move, or a move combined with other options, changes nothing and exits non-zero.
- AC-6. A refused company sign-in request (first-time setup or a move) prints the safe error code and a one-line next step, never upstream text; a move failure that is not a refusal is reported as an unknown outcome.

## Out of scope

The platform choosing the page (AdminAPI, PublicAPI) and the template's screens.
Seed convergence ignores `appUserPermissions`. The template's pre-sign-in
`/api/auth/company-route` stays undeclared; the anonymous-access rule is
unchanged. Hosted deployments read the settings from the app repository's
GitHub variables, which the CLI does not write: after a sign-in page change it
prints the `gh variable set EAI_COMPANY_SIGN_IN_ENABLED ...` step. The bundled
deploy workflow that sends them is re-pinned by `npm run sync:linked-sources`
once the template change is released; the pin accepts only a release tag.

## Config keys added

None. `EAI_COMPANY_SIGN_IN_ENABLED` and `EAI_TENANT_MODE` are app runtime
settings, not App Configuration keys.
