import { appOwnershipScopeGuidance } from './catalog-app-ownership-scope.js';
import { billingGuidance } from './catalog-billing.js';
import { capacityGuidance } from './catalog-capacity.js';
import { appOwnershipGuidance } from './catalog-app-ownership.js';
import { capabilityGuidance } from './catalog-capability.js';
import type { ErrorGuidance } from './types.js';
import { typesProvisioningGuidance } from './catalog-types-provisioning.js';
import { appRecoveryGuidance } from './catalog-app-recovery.js';

export const errorGuidanceCatalog = [
  {
    code: 'E001',
    reasonCode: 'not_in_eai_project',
    title: 'Not in an EAI project.',
    category: 'project',
    severity: 'error',
    appliesTo: ['project.resolve', 'verify', 'types', 'env', 'deploy', 'provision', 'template', 'gofer'],
    publicSafe: true,
    why: [
      'The current folder does not contain the project markers created by eai init.',
      'The command needs a project root so it can read local app configuration safely.',
      'You may be one directory above or below the generated app folder.',
    ],
    evidenceToCheck: [
      'Current working directory.',
      'Whether package.json and src/eai.config/object-types.ts exist.',
      'Whether eai verify reports the same project-root issue.',
    ],
    diagnostics: [
      {
        command: 'pwd',
        purpose: 'Confirm the current folder before changing anything.',
        mutates: false,
      },
      {
        command: 'eai verify',
        purpose: 'Check whether the current folder is an EAI project.',
        mutates: false,
      },
      {
        command: 'eai template check --format json',
        purpose: 'If this is an EAI project, inspect template drift without writing files.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'cd <existing-eai-project>',
        purpose: 'Move into a folder that has already been initialized.',
        mutates: false,
      },
      {
        command: 'eai init <app-name>',
        purpose: 'Create a new EAI app project when this folder should become one.',
        mutates: true,
      },
    ],
    retry: {
      allowed: true,
      maxAttempts: 1,
      stopWhen: ['The folder still has no EAI project markers after eai init or changing directory.'],
    },
    escalation: {
      audience: 'eai-maintainer',
      neededWhen: ['A freshly generated project still cannot be detected as an EAI project.'],
      include: ['command', 'CLI version', 'working directory shape without secrets'],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
  },
  {
    code: 'E101',
    reasonCode: 'not_logged_in',
    title: 'Not logged in.',
    category: 'authentication',
    severity: 'error',
    appliesTo: ['auth', 'workspace', 'provision', 'resources', 'types', 'workflow', 'publicapi'],
    publicSafe: true,
    why: [
      'The CLI does not have a usable local sign-in token.',
      'The token may have expired or been created for a different local profile.',
      'The command needs a user session before it can resolve workspace access.',
    ],
    evidenceToCheck: [
      'eai whoami status.',
      'Active profile, if a local profile is selected.',
      'Whether the command is running on a machine or Codespace that has completed browser sign-in.',
    ],
    diagnostics: [
      {
        command: 'eai whoami',
        purpose: 'Show the current login and active workspace status.',
        mutates: false,
      },
      {
        command: 'eai workspace list --format json',
        purpose: 'Confirm workspace memberships after login succeeds.',
        mutates: false,
        when: 'After eai login succeeds.',
      },
    ],
    fixes: [
      {
        command: 'eai login',
        purpose: 'Authenticate with the EAI identity flow.',
        mutates: true,
      },
      {
        command: 'eai login --callback-port <port>',
        purpose: 'Use a fixed local callback port for Codespaces or locked-down environments.',
        mutates: true,
        when: 'Use when the browser callback cannot reach the CLI.',
      },
    ],
    retry: {
      allowed: true,
      maxAttempts: 2,
      stopWhen: ['The browser sign-in flow repeatedly fails with the same identity error.'],
    },
    escalation: {
      audience: 'tenant-admin',
      neededWhen: ['Login succeeds but no expected workspace membership is visible.'],
      include: ['signed-in email', 'CLI version', 'active profile', 'workspace list output without secrets'],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
  },
  {
    code: 'E102',
    reasonCode: 'access_token_expired',
    title: 'Access token expired.',
    category: 'authentication',
    severity: 'error',
    appliesTo: ['auth', 'workspace', 'provision', 'resources', 'types', 'workflow', 'publicapi'],
    publicSafe: true,
    why: [
      'The saved user session is older than the identity provider allows.',
      'The CLI cannot refresh the session silently in this environment.',
      'The command needs a fresh user token before it can call workspace-scoped APIs.',
    ],
    evidenceToCheck: ['eai whoami token status.', 'Whether the active profile changed since the last login.'],
    diagnostics: [
      {
        command: 'eai whoami',
        purpose: 'Confirm the expired session and active profile.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'eai login',
        purpose: 'Refresh the local user session.',
        mutates: true,
      },
    ],
    retry: {
      allowed: true,
      maxAttempts: 1,
      stopWhen: ['A fresh login still returns an expired-token result.'],
    },
    escalation: {
      audience: 'eai-maintainer',
      neededWhen: ['A newly completed login immediately reports an expired token.'],
      include: ['CLI version', 'active profile', 'token expiry time without token values'],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
  },
  {
    code: 'E204',
    reasonCode: 'permission_denied',
    title: 'Permission denied.',
    category: 'authorization',
    severity: 'error',
    appliesTo: ['workspace', 'user', 'vertical', 'provision', 'types', 'resources', 'workflow'],
    publicSafe: true,
    why: [
      'The signed-in user can authenticate, but does not have the role required for this action.',
      'The active workspace may not be the workspace where the user has the needed role.',
      'The app or resource may require workspace admin or builder access.',
    ],
    evidenceToCheck: [
      'Active workspace in eai whoami.',
      'Roles returned by eai workspace list --all --format json.',
      'The exact command and request ID, if the server returned one.',
    ],
    diagnostics: [
      {
        command: 'eai whoami',
        purpose: 'Confirm the signed-in user and active workspace.',
        mutates: false,
      },
      {
        command: 'eai workspace list --all --format json',
        purpose: 'List visible workspace memberships and roles.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'eai workspace select <workspace>',
        purpose: 'Switch to a workspace where the user has the required role.',
        mutates: true,
      },
      {
        command: 'eai user invite --email <email> --workspace <workspace-id> --role tenant-admin',
        purpose: 'Add or refresh a user membership and assign a workspace role when you already have workspace admin access.',
        mutates: true,
        when: 'Use for normal "add this person as a workspace member/admin" requests.',
      },
      {
        command: 'eai user roles --workspace <workspace-id> --format json',
        purpose: 'List assignable workspace roles before choosing a role for an invite.',
        mutates: false,
      },
      {
        command: 'eai workspace bootstrap-admin --parent <parent-id> --child <child-id>',
        purpose: 'Repair workspace admin access for an immediate child workspace.',
        mutates: true,
        when: 'Only when the target workspace is an immediate child of the supplied parent and does not already have usable workspace admin access.',
      },
    ],
    retry: {
      allowed: false,
      stopWhen: ['The user lacks the required workspace role. Retrying will not change authorization.'],
    },
    escalation: {
      audience: 'tenant-admin',
      neededWhen: ['No visible workspace membership has the role required by the command.'],
      include: ['signed-in email', 'active workspace slug', 'requested command', 'request ID if present'],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        serverCode: 'TENANT_ADMIN_REQUIRED',
      },
      {
        messageIncludes: ['Tenant admin role required'],
      },
      {
        operation: 'workspace app create',
        status: 403,
      },
    ],
  },
  {
    code: 'E205',
    reasonCode: 'child_relation_invalid',
    title: 'The supplied workspace is not an immediate child of the supplied parent.',
    category: 'authorization',
    severity: 'error',
    appliesTo: ['workspace.bootstrap-admin', 'user.role', 'user.invite'],
    publicSafe: true,
    why: [
      'The child-workspace bootstrap command is intentionally narrow.',
      'It only works when the parent ID is the direct parent of the child workspace.',
      'This error often appears when an agent uses bootstrap-admin for normal user addition instead of the workspace member invite flow.',
    ],
    evidenceToCheck: [
      'Whether the task is normal user addition or first-admin child workspace repair.',
      'The active workspace shown by eai whoami.',
      'The target workspace shown by eai workspace info <workspace-id>.',
    ],
    diagnostics: [
      {
        command: 'eai whoami',
        purpose: 'Confirm the signed-in user and active workspace.',
        mutates: false,
      },
      {
        command: 'eai workspace info <workspace-id> --format json',
        purpose: 'Inspect the target workspace before retrying a workspace relationship command.',
        mutates: false,
      },
      {
        command: 'eai user roles --workspace <workspace-id> --format json',
        purpose: 'List assignable roles when the intended task is adding or updating a user.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'eai user invite --email <email> --workspace <workspace-id> --role tenant-admin',
        purpose: 'Add or update a user as a workspace admin.',
        mutates: true,
        when: 'Use when the goal is to add a person to a workspace or app context.',
      },
      {
        command: 'eai workspace bootstrap-admin --parent <direct-parent-id> --child <immediate-child-id>',
        purpose: 'Retry the child bootstrap repair with the direct parent and immediate child IDs.',
        mutates: true,
        when: 'Use only for first-admin child workspace repair, not normal member management.',
      },
    ],
    retry: {
      allowed: false,
      stopWhen: ['The supplied parent and child are not a direct parent-child pair.'],
    },
    escalation: {
      audience: 'tenant-admin',
      neededWhen: ['The direct parent workspace is not visible to the signed-in user.'],
      include: ['signed-in email', 'active workspace slug', 'target workspace slug', 'requested command'],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        serverCode: 'CHILD_RELATION_INVALID',
      },
      {
        messageIncludes: ['CHILD_RELATION_INVALID', 'not an immediate child'],
      },
    ],
  },
  {
    code: 'E245',
    reasonCode: 'user_invite_external_service_existing_member',
    title: 'workspace member invite failed, but an existing member role repair may be available.',
    category: 'external_service',
    severity: 'error',
    appliesTo: ['user.invite', 'user.role.set', 'workspace.member.management'],
    publicSafe: true,
    why: [
      'The invite/add flow reached an external identity or notification dependency that returned a server-side failure.',
      'The target person may already exist as a direct workspace member with a lower role, so retrying the same invite can fail without changing access.',
      'When a member record already exists, the supported recovery is to update that member through EAI CLI instead of editing data stores or cloud portals directly.',
      'Applications may cache workspace role claims in their Auth.js session or JWT, so the user may need to sign out and sign back in after a role change.',
    ],
    evidenceToCheck: [
      'HTTP status, server code, and request ID from the failed invite/add command.',
      'Active workspace and profile from eai whoami.',
      'Assignable roles from eai user roles --workspace <workspace-id> --format json.',
      'Existing member record from eai user list --workspace <workspace-id> --search <email> --format json.',
      'Read-back role after any eai user role set command.',
    ],
    diagnostics: [
      {
        command: 'eai whoami',
        purpose: 'Confirm the signed-in user, active workspace, and profile before changing membership.',
        mutates: false,
      },
      {
        command: 'eai user roles --workspace <workspace-id> --format json',
        purpose: 'Confirm the target role is assignable in this workspace.',
        mutates: false,
      },
      {
        command: 'eai user list --workspace <workspace-id> --search <email> --format json',
        purpose: 'Check whether the person already exists as a direct workspace member and capture the member ID.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'eai user role set --workspace <workspace-id> --member-id <member-id> --role tenant-admin --format json',
        purpose: 'Update the direct workspace member role through the approved EAI endpoint.',
        mutates: true,
        when: 'Use only after eai user list confirms the existing member ID and the user approves the role change.',
      },
      {
        command: 'eai user invite --email <email> --workspace <workspace-id> --role <role> --format json',
        purpose: 'Retry the normal invite/add flow when no existing direct member is found and the failure was transient.',
        mutates: true,
        when: 'Use only within the retry limit and after read-only diagnostics confirm the workspace and role.',
      },
    ],
    retry: {
      allowed: true,
      maxAttempts: 2,
      backoffSeconds: [10, 30],
      stopWhen: [
        'The same external service error repeats after bounded retry.',
        'The existing member is found but role update is not approved by the user.',
        'The signed-in user is not allowed to change workspace membership.',
      ],
    },
    escalation: {
      audience: 'platform-support',
      neededWhen: [
        'No existing direct member is found and the invite/add flow keeps returning a 5xx or EXTERNAL_SERVICE_ERROR.',
      ],
      include: [
        'request ID',
        'HTTP status',
        'server code',
        'CLI version',
        'active workspace slug',
        'redacted command shape',
      ],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        status: 502,
        operation: 'user invite',
        serverCode: 'EXTERNAL_SERVICE_ERROR',
      },
      {
        operation: 'user invite',
        messageIncludes: ['EXTERNAL_SERVICE_ERROR'],
      },
      {
        operation: 'user role set',
        messageIncludes: ['EXTERNAL_SERVICE_ERROR'],
      },
      {
        messageIncludes: ['user invite', 'EXTERNAL_SERVICE_ERROR'],
      },
    ],
    learnedFrom: ['workspace member invite returned a 502 while the user already existed with a lower workspace role.'],
  },
  {
    code: 'E246',
    reasonCode: 'app_token_tenant_context_required',
    title: 'App-token platform user lookup is missing workspace context.',
    category: 'tenant_context',
    severity: 'error',
    appliesTo: ['publicapi', 'platform.user.lookup', 'workspace.member.management', 'verify.calls'],
    publicSafe: true,
    why: [
      'The platform call authenticated, but the request did not carry the workspace context required for app-token user or membership operations.',
      'This is commonly seen as MISSING_TENANT or "Tenant context required for app tokens" on platform user lookup or membership prerequisite calls.',
      'Do not treat this as the first signal to edit workspace members, role definitions, Entra configuration, databases, or cloud portals.',
      'For platform automation app-token flows outside workspace app runtime, use the workspace-scoped platform routes instead of root user lookup routes.',
      'If the same route works in current main but fails in an environment, the deployed PublicAPI/AdminAPI may be behind the release that adds workspace-scoped routing hardening.',
    ],
    evidenceToCheck: [
      'The failed path and whether it is a root platform user route such as /v4/platform/users/by-email or /v4/platform/users/{oid}/memberships.',
      'Whether the caller is using an app token rather than an end-user identity route.',
      'Active workspace from eai whoami and eai workspace list --format json.',
      'PublicAPI/AdminAPI deployed versions when the failure happens in a shared environment.',
      'Whether a workspace-scoped path succeeds for the same operation.',
    ],
    diagnostics: [
      {
        command: 'eai whoami',
        purpose: 'Confirm login, active workspace, profile, and PublicAPI context.',
        mutates: false,
      },
      {
        command: 'eai workspace list --format json',
        purpose: 'Confirm the target workspace is visible before retrying workspace-scoped calls.',
        mutates: false,
      },
      {
        command: 'eai publicapi get /v4/platform/tenants/<tenant-id>/users/by-email?email=<email>',
        purpose: 'Verify user lookup through the workspace-scoped platform route.',
        mutates: false,
      },
      {
        command: 'eai publicapi get /v4/platform/tenants/<tenant-id>/users/<oid>/memberships',
        purpose: 'Verify membership lookup through the workspace-scoped platform route.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'eai workspace select <workspace>',
        purpose: 'Select the workspace that should provide app-token context.',
        mutates: true,
      },
      {
        command: 'Use /v4/platform/tenants/<tenant-id>/users/by-email?email=<email>',
        purpose: 'Replace root platform user lookup with the workspace-scoped V4 route in platform automation app-token flows.',
        mutates: false,
      },
      {
        command: 'Use /v4/platform/tenants/<tenant-id>/users/<oid>/memberships',
        purpose: 'Replace root platform membership lookup with the workspace-scoped V4 route in platform automation app-token flows.',
        mutates: false,
      },
      {
        command: 'Use /v4/platform/tenants/<tenant-id>/members and /v4/platform/tenants/<tenant-id>/role-definitions',
        purpose: 'Keep workspace member and role-definition reads on the workspace-scoped V4 surface.',
        mutates: false,
      },
    ],
    retry: {
      allowed: true,
      maxAttempts: 1,
      stopWhen: [
        'The workspace-scoped route returns the same MISSING_TENANT result.',
        'The environment is running older PublicAPI/AdminAPI versions than the release with workspace-scoped platform routing hardening.',
      ],
    },
    escalation: {
      audience: 'platform-support',
      neededWhen: [
        'workspace-scoped routes still return MISSING_TENANT after confirming the workspace and current deployed versions.',
        'Production or another shared environment is behind the release that contains workspace-scoped platform routing hardening.',
      ],
      include: [
        'CLI version',
        'redacted route shape',
        'HTTP status',
        'server code',
        'active workspace slug',
        'deployed PublicAPI/AdminAPI versions if visible',
      ],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        serverCode: 'MISSING_TENANT',
      },
      {
        messageIncludes: ['MISSING_TENANT'],
      },
      {
        messageIncludes: ['Tenant context required for app tokens'],
      },
    ],
    learnedFrom: [
      'App-token platform user lookup returned MISSING_TENANT until the caller used workspace-scoped V4 platform routes and the environment ran the matching PublicAPI/AdminAPI release.',
    ],
  },
  {
    code: 'E247',
    reasonCode: 'calling_application_not_authorized',
    title: 'The application making this request is not authorized for the workspace.',
    category: 'app_provisioning',
    severity: 'error',
    appliesTo: ['user.provision-me'],
    publicSafe: true,
    why: [
      'The authorization decision applies to the client ID in the current CLI token.',
      'It does not evaluate a different workspace app client, even when provision-me was run while diagnosing that app.',
      'If the current user already has direct membership, provisioning is unnecessary.',
    ],
    evidenceToCheck: [
      'callingApplication.clientId in the structured error.',
      'eai whoami active workspace and direct membership.',
      'The intended app client from eai app auth status when diagnosing another app.',
    ],
    diagnostics: [
      {
        command: 'eai whoami',
        purpose: 'Confirm the current CLI identity, active workspace, and calling client context.',
        mutates: false,
      },
      {
        command: 'eai app auth status <app-key> --tenant-id <tenant-id> --client-id <app-client-id> --format json',
        purpose: 'Inspect a different app client without changing workspace authorization.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'Ask platform support to authorize the reported calling CLI client only if provision-me is required',
        purpose: 'Repair the caller-specific authorization without changing the target app or creating credentials.',
        mutates: true,
      },
    ],
    retry: {
      allowed: false,
      maxAttempts: 0,
      backoffSeconds: [],
      stopWhen: ['Authorization state has not changed.'],
    },
    escalation: {
      audience: 'platform-support',
      neededWhen: ['Direct membership is absent and the reported calling CLI client must perform user provisioning.'],
      include: ['request ID', 'CLI version', 'workspace ID', 'callingApplication.clientId', 'reason code'],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        serverCode: 'CALLING_APPLICATION_NOT_AUTHORIZED',
      },
      {
        operation: 'user provision-me',
        messageIncludes: ['Application not authorized for this tenant'],
      },
    ],
  },
  {
    code: 'E242',
    reasonCode: 'tenant_authorization_incomplete',
    title: 'Workspace data access authorization is incomplete.',
    category: 'app_provisioning',
    severity: 'error',
    appliesTo: ['provision.entra', 'types.seed', 'vertical.provision'],
    publicSafe: true,
    why: [
      'The app registration exists, but the selected workspace has not completed app authorization.',
      'The active workspace may not be the workspace this app was provisioned for.',
      'The authorization retry may need to run again after sign-in wiring is refreshed.',
    ],
    evidenceToCheck: [
      'eai whoami active workspace.',
      'eai provision entra --force --debug workspace authorization summary.',
      'Request ID and platform status if debug output includes one.',
    ],
    diagnostics: [
      {
        command: 'eai whoami',
        purpose: 'Confirm login, active workspace, profile, and public API context.',
        mutates: false,
      },
      {
        command: 'eai workspace list --format json',
        purpose: 'Confirm the intended workspace is visible to the user.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'eai workspace select <workspace>',
        purpose: 'Select the workspace that should own the app.',
        mutates: true,
      },
      {
        command: 'eai provision entra --force --debug',
        purpose: 'Refresh sign-in wiring and retry app authorization for the active workspace.',
        mutates: true,
        writesSecrets: true,
      },
      {
        command: 'eai user provision-me',
        purpose: 'Create or refresh the current user membership after app authorization succeeds.',
        mutates: true,
        when: 'Run only after provision entra no longer reports incomplete workspace authorization.',
      },
    ],
    retry: {
      allowed: true,
      maxAttempts: 3,
      backoffSeconds: [10, 30, 60],
      stopWhen: ['The same platform 5xx or authorization status remains after bounded retry.'],
    },
    escalation: {
      audience: 'platform-support',
      neededWhen: ['The platform authorization step continues to fail after bounded retry.'],
      include: ['request ID', 'CLI version', 'active workspace slug', 'command', 'reason code'],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: true,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        messageIncludes: ['Tenant data-plane authorization incomplete'],
      },
    ],
  },
  {
    code: 'E243',
    reasonCode: 'tenant_authorization_platform_error',
    title: 'workspace app authorization could not be completed because the platform returned a server error.',
    category: 'platform',
    severity: 'error',
    appliesTo: ['provision.entra'],
    publicSafe: true,
    why: [
      'The CLI tried to authorize the app for the selected workspace, but the platform returned a server-side failure.',
      'This is usually not fixed by changing local files or repeatedly rotating app credentials.',
      'The safest next step is a bounded retry followed by escalation with the request evidence.',
    ],
    evidenceToCheck: [
      'HTTP status from eai provision entra --force --debug.',
      'Request ID if present.',
      'Whether the same status repeats after bounded retry.',
    ],
    diagnostics: [
      {
        command: 'eai provision entra --force --debug',
        purpose: 'Retry once with product-safe diagnostics and request identifiers.',
        mutates: true,
        writesSecrets: true,
      },
      {
        command: 'eai whoami',
        purpose: 'Confirm the active workspace and profile are still correct.',
        mutates: false,
      },
    ],
    fixes: [],
    retry: {
      allowed: true,
      maxAttempts: 3,
      backoffSeconds: [10, 30, 60],
      stopWhen: ['The same 5xx status repeats after bounded retry.'],
    },
    escalation: {
      audience: 'platform-support',
      neededWhen: ['A platform 5xx repeats for the same authorization command.'],
      include: ['request ID', 'HTTP status', 'CLI version', 'command', 'active workspace slug'],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: true,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        status: 502,
        operation: 'provisionEntraApp',
      },
      {
        messageIncludes: ['tenant_authorize_status_502'],
      },
    ],
  },
  {
    code: 'E250',
    reasonCode: 'paid_upgrade_required',
    title: 'workspace plan does not allow this builder operation.',
    category: 'capability',
    severity: 'error',
    appliesTo: ['workflow.readiness', 'types.seed', 'vertical.create', 'workflow.request'],
    publicSafe: true,
    why: [
      'The workspace is reachable, but the requested builder operation is gated by the workspace plan.',
      'The CLI cannot self-upgrade a workspace plan.',
      'Read-only checks may still work while write/build actions are blocked.',
      'This does not block AI chat in your own app, which needs only the signed-in user\'s workspace access and AI credits. The app calls chat through the template useChat hook as the signed-in user, with a prompt saved for that workflow and stage in Admin Portal or a string runtime_context (the system prompt) plus an ai_config object.',
      'Each chat message spends the workspace AI credits. When none are left, chat can be refused with HTTP 402 CREDITS_EXHAUSTED until the workspace adds credits or changes plan.',
    ],
    evidenceToCheck: [
      'Workflow readiness status and reason code.',
      'workspace active status from eai whoami.',
      'Which command attempted a builder write.',
    ],
    diagnostics: [
      {
        command: 'eai workflow readiness --format json',
        purpose: 'Confirm whether builder operations are available for the active workspace.',
        mutates: false,
      },
      {
        command: 'eai whoami',
        purpose: 'Confirm the active workspace before asking an admin to change plan state.',
        mutates: false,
      },
    ],
    fixes: [],
    retry: {
      allowed: false,
      stopWhen: ['The readiness reason is paid_upgrade_required. Retrying does not activate the workspace plan.'],
    },
    escalation: {
      audience: 'tenant-admin',
      neededWhen: ['A builder operation is required and readiness reports paid_upgrade_required.'],
      include: ['active workspace slug', 'command', 'readiness reason code'],
    },
    safety: {
      mutatesState: false,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        messageIncludes: ['paid_upgrade_required', 'paid upgrade required', 'plan is not active'],
      },
    ],
  },
  {
    code: 'E260',
    reasonCode: 'object_type_validation_failed',
    title: 'Object Type validation failed.',
    category: 'schema',
    severity: 'error',
    appliesTo: ['types.validate', 'types.seed'],
    publicSafe: true,
    why: [
      'At least one local Object Type definition does not match the schema rules enforced by the CLI or platform.',
      'Common causes include invalid default values, incomplete storage metadata, or missing required fields.',
      'Publishing cannot continue until the local definitions validate.',
    ],
    evidenceToCheck: [
      'Validation details printed by eai types validate.',
      'Object Type name and property path in the error output.',
      'Whether the Object Type is marked published before storage metadata is ready.',
    ],
    diagnostics: [
      {
        command: 'eai types validate',
        purpose: 'Validate local Object Types without publishing them.',
        mutates: false,
      },
      {
        command: 'eai types diff',
        purpose: 'Compare local definitions with published workspace state after validation passes.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'eai types seed',
        purpose: 'Publish the corrected definitions after validation passes.',
        mutates: true,
        when: 'Run only after eai types validate is clean.',
      },
    ],
    retry: {
      allowed: false,
      stopWhen: ['The same validation issue is reported. Fix the local Object Type definition before retrying.'],
    },
    escalation: {
      audience: 'eai-maintainer',
      neededWhen: ['The definition appears valid but the CLI still rejects it.'],
      include: ['Object Type name', 'validation message', 'CLI version'],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
  },
  {
    code: 'E261',
    reasonCode: 'app_manifest_validation_failed',
    title: 'The app Object Type manifest request did not match the deployed platform contract.',
    category: 'schema',
    severity: 'error',
    appliesTo: ['types.seed'],
    publicSafe: true,
    why: [
      'The source Object Type schema is not the app-manifest HTTP request schema.',
      'Some deployed platform releases derive the transport slug from the validated model name. Other releases accept the explicit source slug.',
      'The CLI stops instead of using name derivation when that would change an established stored slug.',
      'The current CLI supports both request shapes. A repeated failure can indicate an older CLI or a separate field validation error.',
    ],
    evidenceToCheck: [
      'Installed CLI version and update status.',
      'Local Object Type validation result.',
      'The request ID returned after the CLI tried both supported request shapes.',
    ],
    diagnostics: [
      {
        command: 'eai update --check',
        purpose: 'Check whether the installed CLI includes app-manifest compatibility support.',
        mutates: false,
      },
      {
        command: 'eai types validate --tenant-key <key> --tenant-id <workspace-id>',
        purpose: 'Validate source names, slugs, relationships, and storage metadata without publishing.',
        mutates: false,
      },
      {
        command: 'eai types seed --tenant-key <key> --tenant-id <workspace-id> --dry-run --format json',
        purpose: 'Confirm the CLI can load the intended workspace scope without changing platform state.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'eai update',
        purpose: 'Install the CLI release that negotiates the deployed app-manifest request shape.',
        mutates: true,
        when: 'Run when eai update --check reports an older CLI.',
      },
      {
        command: 'eai types seed --tenant-key <key> --tenant-id <workspace-id> --format json',
        purpose: 'Publish once through the maintained compatibility adapter.',
        mutates: true,
        when: 'Run after update and local validation succeed.',
      },
    ],
    retry: {
      allowed: true,
      maxAttempts: 1,
      stopWhen: [
        'The current CLI reports that both supported app-manifest request shapes failed.',
        'The CLI reports that the deployed platform needs explicit slug support to preserve an established stored slug.',
      ],
    },
    escalation: {
      audience: 'platform-support',
      neededWhen: [
        'Both supported request shapes fail after the CLI is current and local validation succeeds.',
        'The deployed platform cannot accept an established slug that differs from name derivation.',
      ],
      include: [
        'CLI version',
        'app key',
        'workspace ID',
        'Object Type names only',
        'request IDs for both rejected requests',
      ],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        operation: 'types.seed',
        status: 422,
      },
      {
        messageIncludes: [
          'app manifest save failed',
          'app manifest save failed for both supported request shapes',
        ],
      },
    ],
  },
  {
    code: 'E270',
    reasonCode: 'object_type_not_published',
    title: 'Object Type is not published for the active workspace.',
    category: 'resource_data',
    severity: 'error',
    appliesTo: ['resources.list', 'resources.create', 'resources.update', 'resources.search', 'resources.query'],
    publicSafe: true,
    why: [
      'The resource command is asking for a type that is not available in the active workspace schema.',
      'The local Object Types may not have been published yet.',
      'The active workspace may not be the workspace where the Object Type was published.',
    ],
    evidenceToCheck: [
      'Published type list from eai resources schema.',
      'Active workspace from eai whoami.',
      'Local Object Type definitions from eai types validate.',
    ],
    diagnostics: [
      {
        command: 'eai resources schema --format json',
        purpose: 'List published Object Types visible to the active workspace.',
        mutates: false,
      },
      {
        command: 'eai types validate',
        purpose: 'Check local definitions before publishing.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'eai types seed',
        purpose: 'Publish local Object Types to the active workspace.',
        mutates: true,
      },
      {
        command: 'eai workspace select <workspace>',
        purpose: 'Switch to the workspace where the Object Type was published.',
        mutates: true,
        when: 'Use when the active workspace is wrong.',
      },
    ],
    retry: {
      allowed: true,
      maxAttempts: 2,
      backoffSeconds: [10, 30],
      stopWhen: ['The type is still absent from eai resources schema after publishing and schema propagation.'],
    },
    escalation: {
      audience: 'eai-maintainer',
      neededWhen: ['types seed reports convergence but resources schema never shows the Object Type.'],
      include: ['Object Type name', 'active workspace slug', 'CLI version', 'types seed summary'],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        messageIncludes: ['Object type', 'is not published'],
      },
      {
        messageIncludes: ['No published object types were found'],
      },
    ],
  },
  {
    code: 'E275',
    reasonCode: 'resource_search_embedding_required',
    title: 'Semantic resource search is not ready for this workspace.',
    category: 'resource_data',
    severity: 'warning',
    appliesTo: ['resources.search', 'resources.storage.doctor', 'verify.storage'],
    publicSafe: true,
    why: [
      'The v4 resource search endpoint can be available for full-text search while semantic search modes are still not ready.',
      'Hybrid and vector search need an additional semantic-search capability before the platform can create query embeddings.',
      'This is not fixed by retrying the same hybrid or vector search command; use full-text search or check readiness first.',
      'This guidance applies to eai resources commands using the public v4 resource surface.',
    ],
    evidenceToCheck: [
      'Search capabilities from eai resources storage doctor.',
      'Whether the failed command used --hybrid, --vector, or the default hybrid mode.',
      'Published Object Types from eai resources schema.',
    ],
    diagnostics: [
      {
        command: 'eai resources storage doctor --format json',
        purpose: 'Check whether fulltext, hybrid, and vector search are ready for the active workspace.',
        mutates: false,
      },
      {
        command: 'eai resources schema --format json',
        purpose: 'Confirm the workspace has published Object Types to search.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'eai resources search "<query>" --fulltext',
        purpose: 'Run a full-text search path that does not require semantic-search readiness.',
        mutates: false,
        when: 'Use this when storage doctor reports fulltext ready but hybrid/vector unavailable.',
      },
    ],
    retry: {
      allowed: true,
      maxAttempts: 1,
      stopWhen: [
        'The same hybrid or vector command still reports semantic-search readiness as unavailable.',
        'Full-text search also fails, which means the issue is broader than semantic-search readiness.',
      ],
    },
    escalation: {
      audience: 'platform-support',
      neededWhen: ['The app requires hybrid or vector search and storage doctor keeps reporting those modes unavailable.'],
      include: ['active workspace slug', 'search mode used', 'storage doctor search capabilities', 'CLI version'],
    },
    safety: {
      mutatesState: false,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        operation: 'resources.search',
        messageIncludes: ['search vector embedding endpoint is not configured'],
      },
      {
        operation: 'resources.search',
        messageIncludes: ['Configure Azure OpenAI embedding endpoint and deployment before vector or hybrid search'],
      },
      {
        messageIncludes: ['search_embedding_required'],
      },
    ],
  },
  {
    code: 'E276',
    reasonCode: 'resource_mutation_contract_invalid',
    title: 'The PublicAPI v4 resource mutation contract is invalid.',
    category: 'resource_data',
    severity: 'error',
    appliesTo: ['resources.create', 'resources.update', 'resources.action', 'publicapi'],
    publicSafe: true,
    why: [
      'PublicAPI v4 intentionally rejects legacy flat resource bodies and PATCH updates.',
      'Create requires POST with {"data": {...}}.',
      'Update requires PUT with {"data": {...}, "version": n}, where n is the latest resource version.',
      'A resource action requires POST with {"params": {...}} and returns the new version for any follow-up update.',
    ],
    evidenceToCheck: [
      'The HTTP method and path used by the failed request.',
      'The server error code and expected contract in the response.',
      'The latest resource version when an update follows another mutation or action.',
    ],
    diagnostics: [
      {
        command: 'eai resources get <type> <id> --format json',
        purpose: 'Read the current resource and version before an update.',
        mutates: false,
        when: 'Required for updates, especially after an action or another writer.',
      },
    ],
    fixes: [
      {
        command:
          'eai publicapi post /v4/data/resources/<tenant-id>/<type> --data \'{"data":{...}}\'',
        purpose: 'Create a resource using the strict v4 data envelope.',
        mutates: true,
      },
      {
        command:
          'eai publicapi put /v4/data/resources/<tenant-id>/<type>/<id> --data \'{"data":{...},"version":<current-version>}\'',
        purpose: 'Update a resource with PUT and the latest optimistic-lock version.',
        mutates: true,
      },
      {
        command:
          'eai publicapi post /v4/data/resources/<tenant-id>/<type>/<id>/actions/<action> --data \'{"params":{...}}\'',
        purpose: 'Execute a resource action with the strict params envelope.',
        mutates: true,
      },
    ],
    retry: {
      allowed: true,
      maxAttempts: 1,
      stopWhen: [
        'The corrected method and body still return the same contract error.',
        'The update uses the latest version but returns a version conflict.',
      ],
    },
    escalation: {
      audience: 'eai-maintainer',
      neededWhen: [
        'A request matching the documented strict v4 method and envelope is still rejected.',
      ],
      include: ['command without secrets', 'HTTP status', 'server error code', 'request ID'],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        serverCode: 'RESOURCE_MUTATION_CONTRACT_INVALID',
      },
      {
        serverCode: 'RESOURCE_MUTATION_METHOD_NOT_ALLOWED',
      },
      {
        messageIncludes: [
          'RESOURCE_MUTATION_CONTRACT_INVALID',
          'RESOURCE_MUTATION_METHOD_NOT_ALLOWED',
        ],
      },
    ],
    releaseNotes:
      'Canonical contract: https://docs.eai.software/services/publicapi/v4/resource-mutation-contract',
  },
  {
    code: 'E277',
    reasonCode: 'resource_version_conflict',
    title: 'Resource version conflict; the record changed before this update ran.',
    category: 'resource_data',
    severity: 'error',
    appliesTo: ['resources.update', 'resources.action', 'resources.batch-update', 'publicapi'],
    publicSafe: true,
    why: [
      'Optimistic locking rejected the update because the supplied --version is older than the stored resource version.',
      'Another writer or a resource action updated the record after you last read it.',
      'Reusing the stale --version will fail again until you read the latest record and version.',
    ],
    evidenceToCheck: [
      'The current record and version returned by eai resources get <type> <id> --format json.',
      'The expected and actual version numbers in the 409 conflict message.',
    ],
    diagnostics: [
      {
        command: 'eai resources get <type> <id> --format json',
        purpose: 'Fetch the current record data and latest version before retrying.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'eai resources update <type> <id> --data \'<json>\' --version <current-version>',
        purpose: 'Retry the full replacement update using the latest version from eai resources get.',
        mutates: true,
        when: 'Run after merging any concurrent changes into your replacement --data payload.',
      },
    ],
    retry: {
      allowed: true,
      maxAttempts: 1,
      stopWhen: [
        'The refreshed version still returns a 409 version conflict because another writer is actively modifying the record.',
        'The resource was deleted or permission changed between the read and retry.',
      ],
    },
    escalation: {
      audience: 'eai-maintainer',
      neededWhen: [
        'An update using the immediately fetched current version still returns a 409 version conflict with no concurrent writer.',
      ],
      include: ['resource type and ID (no secrets)', 'HTTP status', 'request ID', 'CLI version'],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        operation: 'resources.update',
        status: 409,
      },
      {
        operation: 'resources.batch-update',
        status: 409,
      },
      {
        serverCode: 'VERSION_CONFLICT',
      },
      {
        serverCode: 'RESOURCE_VERSION_CONFLICT',
      },
      {
        status: 409,
        messageIncludes: ['version conflict', 'version mismatch', 'expected version'],
      },
      {
        messageIncludes: ['version conflict on resource', 'version conflict:'],
      },
    ],
  },
  {
    code: 'E280',
    reasonCode: 'workflow_operator_required',
    title: 'Workflow runtime binding is not provisioned yet.',
    category: 'workflow',
    severity: 'warning',
    appliesTo: ['workflow.readiness', 'workflow.status', 'workflow.request', 'chat.send', 'chat.stream'],
    publicSafe: true,
    why: [
      'The workspace and workflow key are recognized, but an executable runtime binding is not provisioned yet.',
      'This does not block AI chat in your own app, which needs only the signed-in user\'s workspace access and AI credits. The app calls chat through the template useChat hook as the signed-in user, with a prompt saved for that workflow and stage in Admin Portal or a string runtime_context (the system prompt) plus an ai_config object; each message spends the workspace AI credits.',
      'Self-serve runtime binding is available via eai workflow provision --bind-ai-runtime using a workspace integration key or platform-managed azure-openai.',
      'Legacy eai workflow request checks the workspace capability and reports runtime binding status; it does not notify or queue a ticket for a platform operator.',
    ],
    evidenceToCheck: [
      'workflow readiness status and reason code.',
      'workflow status for the specific workflow key.',
      'AI provider integration key (or platform-managed azure-openai) and model name.',
    ],
    diagnostics: [
      {
        command: 'eai workflow readiness <workflow-key> --format json',
        purpose: 'Check workspace, plan, and workflow readiness.',
        mutates: false,
      },
      {
        command: 'eai workflow status <workflow-key> --format json',
        purpose: 'Check whether the workflow has an executable runtime binding.',
        mutates: false,
      },
    ],
    fixes: [
      {
        command: 'eai workflow provision <workflow-key> --app <app-key> --stage <stage> --bind-ai-runtime --ai-provider azure-openai --ai-model <model>',
        purpose: 'Provision the workflow config and self-serve AI runtime binding for this workspace and app.',
        mutates: true,
        when: 'Run when the app needs a provisioned workflow runtime and readiness or status reports runtime_workflow_not_bound or operator_required. App chat that uses a saved prompt, or sends runtime_context with ai_config, does not need it.',
      },
    ],
    retry: {
      allowed: true,
      maxAttempts: 2,
      backoffSeconds: [30, 60],
      stopWhen: ['Workflow status remains unbound after running eai workflow provision --bind-ai-runtime.'],
    },
    escalation: {
      audience: 'platform-support',
      neededWhen: ['Self-serve eai workflow provision --bind-ai-runtime fails or workflow status remains unbound.'],
      include: ['workflow key', 'app key', 'active workspace slug', 'CLI version'],
    },
    safety: {
      mutatesState: true,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        messageIncludes: ['operator_required', 'runtime_workflow_not_bound'],
      },
    ],
  },
  {
    code: 'E244',
    reasonCode: 'tenant_data_install_no_match',
    title: 'workspace data/schema setup is not fully provisioned.',
    category: 'app_provisioning',
    severity: 'error',
    appliesTo: ['types.seed', 'platform.verify', 'workflow.readiness', 'resources.read'],
    publicSafe: true,
    why: [
      'The platform could not resolve an active data/schema install for this workspace.',
      'This is a workspace setup issue, not a transient outage: the data/schema capability is reachable but has no active install registered for this workspace.',
      'Object Type publish (eai types seed) and schema reads cannot complete until the workspace setup is completed. Retrying does not create that setup.',
    ],
    evidenceToCheck: [
      'The reason code in the response body.',
      'Active workspace from eai whoami — confirm you are on the intended workspace.',
      'Whether the same workspace also fails the data/schema check in eai verify.',
    ],
    diagnostics: [
      {
        command: 'eai whoami',
        purpose: 'Confirm the active workspace that failed to resolve a data/schema install.',
        mutates: false,
      },
      {
        command: 'eai verify',
        purpose: 'Confirm whether the data/schema service can resolve an install for this workspace.',
        mutates: false,
      },
    ],
    fixes: [],
    retry: {
      allowed: false,
      stopWhen: [
        'The response indicates no active workspace data/schema install. Retrying does not provision the workspace setup — it must be fixed by platform support.',
      ],
    },
    escalation: {
      audience: 'platform-support',
      neededWhen: ['A workspace cannot resolve an active data/schema install on publish or schema reads.'],
      include: [
        'active workspace slug and id (eai whoami)',
        'the command that failed',
        'the request id from the error',
        'the reason code from the error response',
      ],
    },
    safety: {
      mutatesState: false,
      mayWriteSecrets: false,
      mayDeleteData: false,
      publicSafe: true,
    },
    match: [
      {
        serverCode: 'RESOURCEAPI_INSTALL_REGISTRY_NO_MATCH',
      },
      {
        messageIncludes: [
          'RESOURCEAPI_INSTALL_REGISTRY_NO_MATCH',
          'did not resolve an active install',
          'install registry did not resolve',
        ],
      },
    ],
  },
  ...capabilityGuidance,
  ...capacityGuidance,
  ...appRecoveryGuidance,
  ...billingGuidance,
  ...appOwnershipGuidance,
  ...appOwnershipScopeGuidance,
  typesProvisioningGuidance,
] satisfies ErrorGuidance[];

export function listErrorGuidance(): ErrorGuidance[] {
  return [...errorGuidanceCatalog];
}

export function findGuidanceByCode(code: string): ErrorGuidance | undefined {
  const normalized = code.trim().toUpperCase();
  return errorGuidanceCatalog.find((entry) => entry.code.toUpperCase() === normalized);
}

/** Case-insensitive form shared by reason code and server code lookups; hyphens read as underscores. */
export function normalizeGuidanceIdentifier(value: string): string {
  return value.trim().toLowerCase().replace(/-/g, '_');
}

export function findGuidanceByReason(reasonCode: string): ErrorGuidance | undefined {
  const normalized = normalizeGuidanceIdentifier(reasonCode);
  return errorGuidanceCatalog.find((entry) => entry.reasonCode.toLowerCase() === normalized);
}

export function findGuidanceByCodeOrReason(value: string): ErrorGuidance | undefined {
  return findGuidanceByCode(value) ?? findGuidanceByReason(value);
}

/** Resolve a server error code that an entry lists as an alias in `match[].serverCode`. */
export function findGuidanceByServerCode(serverCode: string): ErrorGuidance | undefined {
  const normalized = normalizeGuidanceIdentifier(serverCode);
  if (!normalized) return undefined;
  return listErrorGuidance().find((entry) =>
    entry.match?.some(
      (matcher) =>
        matcher.serverCode !== undefined && normalizeGuidanceIdentifier(matcher.serverCode) === normalized,
    ),
  );
}

/** Resolve any identifier a user may copy from an error: guidance code, reason code, or server code alias. */
export function findGuidanceByIdentifier(value: string): ErrorGuidance | undefined {
  return findGuidanceByCodeOrReason(value) ?? findGuidanceByServerCode(value);
}
