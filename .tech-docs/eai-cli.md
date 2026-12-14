---
generated: false
title: EAI CLI
---

# EAI CLI

`eai` is the supported command-line interface for building and operating apps on
the EAI platform. It wraps authentication, workspace context, Object Types,
ResourceAPI data, document processing, chat workflows, deployment, diagnostics,
and gofer asset refresh.

## Release Snapshot

| Field | Value |
| --- | --- |
| Version | 3.20.22 |
| Released | 2026-12-14 |
| Last Material Change | Keep managed deploy waits through transient reads and scope workspace reads (#464) |
| Source Commit | `a6755d31f8708116110de95aeefc84755935f055` |


## Install

For a new desktop computer, use [EAI Setup](./installer-setup.md) first. It is
the standard guided path for Windows (x64 and ARM64) and Apple Silicon Mac
users. It prepares prerequisites, installs the CLI, opens browser sign-in,
creates the project, and installs its dependencies.

Use the commands below for CI, managed developer environments, or manual setup.

Recommended install:

```bash
npm install -g eai-cli
```

Canonical package install:

```bash
npm install -g @enterpriseai/cli
```

Static registry fallback:

```bash
npm install -g @enterpriseai/cli --@enterpriseai:registry=https://eai-support.github.io/eai/registry/
```

Persistent static fallback setup:

```bash
npm config set @enterpriseai:registry https://eai-support.github.io/eai/registry/ --location=user
npm install -g @enterpriseai/cli
```

## Common Workflow

```bash
eai login
eai workspace list --format json
eai workspace select <workspace-slug>
eai whoami

eai app provision <app-key> --tenant-id <workspace-id> --format json
eai types validate
eai types seed --tenant-key <scope-key> --tenant-id <workspace-id> --format json
eai types diff --tenant-key <scope-key> --tenant-id <workspace-id>
eai resources schema --tenant-id <workspace-id> --format json

eai dev
```

For an app enrolled under a parent workspace with a separate runtime child, use:

```bash
eai app provision <app-key> --tenant-id <runtime-child-id> --app-tenant-id <parent-id> --format json
eai types seed --tenant-key <app-key> --tenant-id <runtime-child-id> --app-tenant-id <parent-id> --format json
```

App list and provisioning read the typed binding for the selected runtime. The
platform resolves authorized lineage; the CLI never scans ancestor enrollment
collections. `--app-tenant-id` pins the exact enrollment owner and cannot select
among ambiguous bindings. An owner-only provision command for a child app stops
with the explicit runtime command instead of switching workspaces.

Successful provisioning persists `EAI_PARENT_TENANT_ID` as the enrollment owner
and both runtime tenant variables as the selected runtime. Storage readiness
and browser sign-in readiness are separate: use `eai provision entra` for sign-in
setup. `--skip-validate` cannot bypass binding verification.

The CLI checks the exact parent/app/child enrollment before publishing through
the parent app route and reads schema visibility from the child. This mode
stops if the manifest route or binding is unavailable; it does not switch to
direct Object Type writes.

`types seed --dry-run` also checks enrollment and provisioning readiness without
writing. An unready app receives the exact provision command and an unsuccessful
exit status. A real seed reports success only after publication and runtime
schema verification complete; failed or timed-out synchronization is a failure.

Delete that app through its owning parent and explicitly identify the runtime child:

```bash
eai app delete <app-key> --tenant-id <parent-id> --target-tenant-id <runtime-child-id> --confirm <app-key> --non-interactive --format json
```

The CLI keeps the parent as the enrollment owner, passes the child to the ownership
plan and deletion request, and verifies the same owner, child, manifest and runtime
targets in the final receipt. A mismatched plan stops before deletion. Omit
`--target-tenant-id` for an app whose enrollment and runtime use the same workspace.

## Check Source Before EAI Hosting

After building an app, check its source before choosing EAI-managed publication:

```bash
eai deploy source validate --format json
```

The check uses the same source guard as publication. It reads local files without
signing in, publishing, or writing a deployment receipt. The upload includes the
complete authored app: frontend and backend code, custom runners, tests, scripts,
assets, documentation and ordinary config files. Executable script permissions
are bound into the source digest and retained in GitHub. NCB's generation layout
does not constrain Installer/CLI source.

If Git ignores a file that EAI would upload, validation and deployment stop and
report its path. To include a non-secret file you have reviewed, add
`--allow-ignored-file local-theme.json` to `eai deploy source validate` and to
`eai deploy app` with `--source eai-managed`. Repeat the option for each exact
path relative to your app root. The file stays out of your local Git history and
becomes part of the EAI-maintained GitHub source. Repeat the approvals if you
use `--retry` to rebuild and upload the same source. Keep secrets and local-only
files out of the upload.

Deployment-owned Docker, workflow, platform authentication and tenant-binding
controls remain protected. Credentials, dependencies, build caches and local
agent state are excluded. A custom runtime needs an approved runtime contract;
it cannot be silently replaced by the template runtime. The check reports
unsupported controls and preserves your changes. A passing source check does
not prove that the build, deployment or hosted readiness has completed.

For customer-owned repositories deployed through `eai deploy app --source customer-owned`,
bind the GitHub App installation to the owning tenant first:

```bash
eai deploy github connect --tenant-id <tenant-id> --installation-id <installation-id> --repo <owner/repo>
```

This idempotently creates or updates the tenant's `github-connection` record.
PublicAPI still verifies live GitHub App installation access to the private
repository during deployment.

## Object Type Identifiers

Do not move every Object Type field to kebab-case. A definition keeps both a
PascalCase source/model `name`, such as `BoardAppUser`, and an explicit exact
transport/storage `slug`, such as `board-app-user`.

Generated and persisted `properties[].targetObjectType` and
`linkTypes[].targetObjectType`, runtime `target_type`,
path parameters, and other governed v4 fields contain slugs. The CLI accepts a
same-manifest PascalCase relationship target only as authoring shorthand and
resolves it through that target's declared slug before diff or seed. An
unresolved model name is an error; the CLI does not guess.

For existing Object Types, the exact stored slug is authoritative even when
today's derivation from the name would differ. Do not normalize or rename it.
App code should use `useResources` or `client.resources` so the SDK owns route
construction.

## Relationships, Actions and Resource Errors

A relationship property declares its target type explicitly:

```typescript
{ name: 'trustId', type: 'relationship', required: true, targetObjectType: 'trust' }
```

Resource writes validate the target in the selected workspace. New or changed
relationships require an explicit target. Inspect `eai resources schema --format json`
to review a legacy relationship with a missing target.

For a published starter copy, keep the child's existing SQL binding. Run
`eai types seed --dry-run` with the same workspace and app as the intended publish.
The regional preview verifies the exact enrollment, definition revision and permission
to add optional fields or dropdown choices. Existing legacy fields keep their targets.
The child keeps its records and the copy stays outside the app's uninstall scope.

Discover and execute the actions installed in the selected workspace:

```bash
eai types actions trust --format json
eai resources action trust <record-id> submitForReview --params '{}' --format json
```

The action list includes role requirements, status preconditions and side effects.
Action execution uses the platform's role checks and installed schema.

`resources update` replaces the complete record data, so include every required
field. It retains optimistic version checking and does not merge partial input.
Validation errors identify fields and rules in text. With `--format json`, HTTP
failures from `resources create`, `resources update` and `resources action` emit
one error object on stdout and exit unsuccessfully. Structured field errors are
in `error.diagnostics.fields`, alongside status and safe request and server-code
diagnostics. Other commands retain their existing error streams.

Workspace commands such as `user list`, `user roles`, `user invite` and
`classifier list` can run before an app project exists. Explicit workspace
selection overrides the selected workspace. `workspace info` and
`content-understanding capabilities` use the selected workspace when no override
is supplied. `app auth status` identifies the enrollment owner and runtime
authorization workspace separately.

## Command Groups

| Command                                 | Purpose                                                                                   |
| --------------------------------------- | ----------------------------------------------------------------------------------------- |
| `eai init`                              | Scaffold an app from the EAI App Template.                                                |
| `eai start`                             | Detect or open a supported AI workspace for the current EAI app.                          |
| `eai login`, `eai logout`, `eai whoami` | Manage local authentication and inspect active context.                                   |
| `eai workspace`                         | List, select, create, inspect, and administer workspace context. `eai tenant` remains available as a compatibility alias.     |
| `eai types`                             | Validate, seed, diff, and pull Object Type definitions.                                   |
| `eai resources`                         | List, get, create, update, delete, history, query, aggregate, search, and manage ResourceAPI data. |
| `eai docs`                              | Upload, classify, and index documents for platform processing and RAG.                    |
| `eai kb upload`                         | Upload and index one tenant-explicit Knowledge Base file using its resolved regional API. |
| `eai chat`                              | Send or stream chat requests through configured AI workflows.                             |
| `eai publicapi`                         | Call authorized PublicAPI V4 routes when a named command does not exist yet.              |
| `eai runtime`                           | Validate the host-neutral `eai.runtime.json` app runtime contract.                        |
| `eai deploy`                            | Translate provider env/secrets and black-box doctor deployed EAI app runtimes.            |
| `eai gofer`                             | Install and refresh repo-local agent workflow assets.                                     |
| `eai template`                          | Check template drift or create a read-only, UI-preserving AI adoption plan.               |
| `eai update`                            | Update the CLI, force-refresh backed-up Gofer assets, and run a read-only template check. |
| `eai verify`, `eai doctor`              | Run connectivity, contract, update, and troubleshooting checks.                           |

## Output Modes

Use machine-readable output for automation:

```bash
eai workspace list --format json
eai resources schema --tenant-id <workspace-id> --format json
eai whoami --simple
eai doctor --no-color
```

## Named Commands Before Raw Routes

Prefer product-shaped commands before `eai publicapi`:

| Need                 | Preferred CLI                                            |
| -------------------- | -------------------------------------------------------- |
| Scaffold app         | `eai init <name>` or `eai init <name> --current-dir`     |
| Start AI workspace   | `eai start --check`, then `eai start`                    |
| Select workspace        | `eai workspace list`, `eai workspace select <slug>`            |
| Publish Object Types | `eai types validate`, `eai types seed`, `eai types diff` |
| Inspect schemas      | `eai resources schema --tenant-id <workspace-id>`           |
| Work with resources  | `eai resources list/get/create/update/delete/history/query` |
| Discover or execute actions | `eai types actions <type>`, `eai resources action <type> <id> <action>` |
| Search resources     | `eai resources search "<query>" --mode hybrid`           |
| Work with documents  | `eai docs configure-type`, `eai docs upload`, `eai docs classify`, `eai docs job/get` |
| Index a Knowledge Base file | `eai kb upload <file> --tenant-id <workspace-id>` |
| Attach resource files | `eai resources file upload/get/delete`                   |
| Use chat workflows   | `eai chat send`, `eai chat stream`                       |
| Advanced route       | `eai publicapi <method> /v4/...`                         |

`eai kb upload` accepts nonempty UTF-8 `.md`/`.markdown` files, including
uppercase extensions. It preserves the original filename and bytes and sends
canonical `text/markdown` in the record, upload and verification flow. The
`text/x-markdown` alias is normalized; empty/octet/plain MIME fallback is
limited to known Markdown filenames. It does not render or fetch links/images.
General resource uploads and configured document/classifier behavior remain
unchanged. See [the KB upload reference](api-reference.md#eai-kb-upload-file---tenant-id-id).

For protected POSIX qualification, named `eai init <name> --skip-prompts` can
optionally pair `--binding-receipt <absolute-path>` with
`--binding-receipt-nonce <canonical-UUIDv4>`. The destination must be fresh, in
an owner-only directory outside the project and Git trees. A pending reservation
grants no creation ownership. An acknowledged `eai.init_app_binding.v1` record
retains the original request gateway/actor, actual immutable enrollment and
parent/runtime tenant IDs, and actual creation flags, including after later
scaffold failure. Selected or concurrently reused apps keep false flags.
Preserve an existing receipt and choose a fresh private path/nonce for a new
invocation; an existing destination rejects before provider work. Keep this
private evidence out of Git and source bundles. Normal init produces no extra
binding receipt; Windows delivery requires separate evidence.

## Related Reference

- [Configuration](./configuration.md)
- [API Reference](./api-reference.md)
- [Platform Service Patterns](./app-template/service-patterns.md)
- [V4 Documents And Files](./app-template/documents-and-files.md)
- [Examples](./examples/index.md)
