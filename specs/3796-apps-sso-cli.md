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
  send `companySignIn: true` on the provisioning request (both the ordinary and
  the scoped app paths) and record `EAI_COMPANY_SIGN_IN_ENABLED=true` in
  `.env.local`. A recorded setting is sent again on later runs, so re-running
  provisioning never moves the app back. Without the flag or setting the request
  is unchanged.
- Provisioning prints which sign-in page the app is on, from the platform's
  `companySignIn` answer. If company sign-in was asked for and not confirmed, it
  warns that the app may still be on the standard page.
- The runtime contract accepts `environment.optional`. `EAI_TENANT_MODE` must be
  `fixed` or `group`, and `EAI_COMPANY_SIGN_IN_ENABLED` must be `true`, `false`
  or unset. In group mode `NEXT_PUBLIC_EAI_TENANT_ID` moves from required to
  optional. `eai deploy env` lists optional variables.
- Object Types accept `appUserPermissions`: unique values from `create`,
  `update_own`, `update_any`, `delete_own`; absent means read only.
  `eai types validate` and `eai types seed` refuse anything else, and the app
  manifest publishes the field.

## Acceptance criteria

- AC-1. `eai provision entra` sends `companySignIn: true` only when asked or
  recorded, records the setting, and reports the confirmed page or an
  unconfirmed warning.
- AC-2. The runtime contract accepts both settings, refuses invalid values, and
  makes `NEXT_PUBLIC_EAI_TENANT_ID` optional only in group mode.
- AC-3. `appUserPermissions` is accepted when absent, empty or a unique subset of
  the four values, refused otherwise, and published through the app manifest.
- AC-4. `eai create` forwards `--company-sign-in` to `init`, which records the
  setting and asks for company sign-in when it provisions sign-in.

## Out of scope

The platform choosing and confirming the page (AdminAPI, PublicAPI) and the
template's sign-in screens (eai-app-template). Seed convergence does not yet
compare `appUserPermissions`. The template's pre-sign-in
`/api/auth/company-route` stays undeclared in `endpoints.public`, and the rule
against anonymous platform access is unchanged (PublicAPI admits that app-only
call for one route family only).

## Config keys added

None. `EAI_COMPANY_SIGN_IN_ENABLED` and `EAI_TENANT_MODE` are app runtime
settings, not App Configuration keys.
