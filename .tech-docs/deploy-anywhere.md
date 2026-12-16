---
generated: false
title: Deploy An EAI App Anywhere
---

# Deploy An EAI App Anywhere

Start with EAI-managed container hosting when you want EAI to host your app.
You can also deploy the same app to another supported provider. The app keeps
the same runtime contract across hosting options.

## Hosting Options

### EAI-Managed Containers

Validate your generated app source, then deploy it to EAI-managed containers:

```bash
eai deploy source validate --format json
eai deploy app <app-key> \
  --target eai \
  --tenant-id <owner-tenant-id> \
  --target-tenant-id <runtime-tenant-id> \
  --environment preview \
  --source eai-managed \
  --wait
```

Use the tenant that owns the app for `--tenant-id`. Set
`--target-tenant-id` to the workspace where the app will run. If both are the
same workspace, use the same ID for both options. Source validation checks the
local project without publishing. The deployment command waits for the operation
to finish; check its final result before treating the app as deployed.

### Other Hosting Providers

You can also host the app with Vercel, Docker, AWS, Azure, Kubernetes or a VM.
Your hosting provider manages that environment. The EAI CLI prepares the
required environment settings and checks the deployed app.

```bash
eai deploy env --provider vercel
```

## Local Contract Validation

```bash
eai runtime validate
```

The validator checks that required env names and secrets are declared, tenant
and workflow key patterns are consistent, the Auth.js callback path is valid,
public endpoints are declared, public endpoints do not claim anonymous
server-side platform access, and post-deploy smoke tests are present.

## Deployed Runtime Doctor

```bash
eai deploy doctor --url https://your-app.example.com
```

The deploy doctor checks `/health`, `/api/auth/providers`,
`/api/eai/config`, declared public endpoints, and declared smoke tests. It
classifies failures as host/infrastructure, app not running, Auth.js config,
Entra callback config, EAI PublicAPI config, tenant/workflow config, PublicAPI
authorization, or app runtime error.

`/health` returning 200 is not enough. Gofer should treat deployment as
incomplete until runtime smoke tests pass.

Custom CLI apps that do not declare a generated workflow only require a
non-empty `tenantId` in `/api/eai/config`. When `EAI_READINESS_PROBE_TOKEN`
(a TenantInfra-only secret) is absent from a local developer shell, the
`readiness` check reports `status: "skip"` (`authenticatedReadiness: false`)
rather than failing the overall verdict; pass `--require-authenticated-readiness`
in platform/CI verification to fail closed if the token is missing.

## Tenant Data Access

Tenant apps use user-delegated access for EAI data-plane calls. Browser code
calls the local BFF at `/api/eai/...`; the BFF forwards to PublicAPI with the
current user's session token. PublicAPI, OPA/Authz, and ResourceAPI then
evaluate the user, app, and tenant together.

Do not add app-only `client_credentials` PublicAPI credentials for ordinary
ResourceAPI reads, writes, files, or search. If work must continue after the
user leaves the page, have the user request a platform workflow/job and pass
tenant, app, and user context into that workflow.
