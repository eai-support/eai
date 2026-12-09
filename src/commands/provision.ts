/**
 * eai provision — provision platform resources for an app.
 */

import { Command } from 'commander';
import { appSigninFailureGuidance, companySignInNextStep, formatSafePlatformFailure, safePlatformDiagnostics, safeRegistrationReference, safeSupportReference, type SafeRotationFailure } from '../lib/platform-diagnostics.js';
import chalk from 'chalk';
import { chmod, lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { entraScopeEnvPatch, findProjectRoot, loadEnvFile, patchEnvFile } from '../lib/config.js';
import { resolveActiveTenantContext, resolvePublicApiUrl } from '../lib/tenant-context.js';
import {
  describeSigninPage,
  hostedSigninSettingHint,
  PlatformAPIClient,
  PlatformAPIRequestError,
  type LocalSigninBinding,
  type ProvisionEntraAppResult,
  type SigninCompletenessSummary,
  type TenantAuthorizationSummary,
} from '../lib/api.js';
import { getAccessToken, loadTokens } from '../lib/auth.js';
import * as out from '../lib/output.js';
import { ErrorCode, exitWithError } from '../lib/error-codes.js';
import { buildPassiveResourceApiBundle, extractObjectTypesForPassiveBundle } from '../lib/resourceapi-bundle.js';
import { findGuidanceByCode } from '../lib/error-guidance/catalog.js';
import { formatGuidanceText } from '../lib/error-guidance/render.js';
import { resolveAppBinding } from '../lib/app-binding.js';
import { pullCloudEnvValues } from '../lib/cloud-env.js';
import { createLocalAppCredential, LocalAppCredentialError } from '../lib/local-app-credential.js';

interface ScopedEntraOptions {
  companyTenant?: string;
  appKey?: string;
  tenantId?: string;
  rotateSecret?: boolean;
  deauthorize?: boolean;
  createLocalSecret?: boolean;
  reissueLocalSecret?: boolean;
}

function hasScopedEntraContext(env: Record<string, string>, options: ScopedEntraOptions): boolean {
  // An explicitly empty current-app selector is invalid scope, never permission to use the legacy name path.
  return env.EAI_APP_KEY !== undefined || env.EAI_PARENT_TENANT_ID !== undefined
    || options.companyTenant !== undefined || options.appKey !== undefined || options.tenantId !== undefined
    || options.createLocalSecret === true || options.reissueLocalSecret === true;
}

/** SECURITY: Setup derives its runtime from the exact enrolled app, never the cached active workspace. */
async function scopedEntraBinding(
  root: string, env: Record<string, string>, publicApiUrl: string, options: ScopedEntraOptions,
): Promise<LocalSigninBinding | undefined> {
  if (options.reissueLocalSecret && !options.createLocalSecret)
    throw new Error("Explicit credential reissue requires scoped --create-local-secret setup.");
  const appKey = options.appKey ?? env.EAI_APP_KEY;
  const ownerPin = options.companyTenant ?? env.EAI_PARENT_TENANT_ID;
  if (!hasScopedEntraContext(env, options)) return undefined;
  if (Boolean(options.companyTenant) !== Boolean(options.appKey)
    || !appKey || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(appKey) || options.deauthorize
    || (env.EAI_APP_KEY !== undefined && env.EAI_APP_KEY !== appKey)
    || (options.companyTenant !== undefined && env.EAI_PARENT_TENANT_ID !== undefined && env.EAI_PARENT_TENANT_ID !== options.companyTenant)) {
    throw new Error('App sign-in setup must match this project and its selected company workspace.');
  }
  const envPath = join(root, '.env.local');
  const file = await lstat(envPath);
  if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1
    || (process.getuid && file.uid !== process.getuid())) {
    throw new Error('App sign-in setup requires a private local environment file.');
  }
  const runtimeTenantId = env.EAI_TENANT_ID || env.NEXT_PUBLIC_EAI_TENANT_ID;
  if (!runtimeTenantId || (env.EAI_TENANT_ID && env.NEXT_PUBLIC_EAI_TENANT_ID && env.EAI_TENANT_ID !== env.NEXT_PUBLIC_EAI_TENANT_ID))
    throw new Error('App sign-in setup requires the exact runtime workspace in .env.local.');
  const client = new PlatformAPIClient(publicApiUrl, runtimeTenantId);
  const binding = await resolveAppBinding(client, appKey, runtimeTenantId, ownerPin);
  if (options.tenantId !== undefined && options.tenantId !== binding.runtimeTenantId)
    throw new Error('The requested app sign-in workspace differs from its enrolled runtime.');
  await chmod(envPath, 0o600);
  return { appKey: binding.appKey, runtimeTenantId: binding.runtimeTenantId,
    enrollmentOwnerTenantId: binding.enrollmentOwnerTenantId, enrollmentId: binding.enrollmentId };
}

interface ErrorContext {
  status?: number;
  serverMessage?: string;
  serverCode?: string;
  requestId?: string;
  rawBody?: string;
  supportReference?: string;
  rotationFailure?: SafeRotationFailure;
  registrationId?: string;
}

interface ServerDetailOptions {
  includeServerMessage?: boolean;
  includeServerCode?: boolean;
}

function readErrorContext(err: unknown): ErrorContext {
  if (err instanceof PlatformAPIRequestError) {
    return {
      status: err.status,
      serverMessage: err.serverMessage,
      serverCode: err.serverCode,
      requestId: err.requestId,
      rawBody: err.rawBody,
      supportReference: err.supportReference,
      rotationFailure: err.rotationFailure,
      registrationId: err.registrationId,
    };
  }
  return {};
}

interface DiagnosticsContext {
  tenantSlug?: string;
  tenantId?: string;
  userOid?: string;
  debug: boolean;
}

function normalizeLocalEntraSetting(value: string | undefined): string | null {
  const normalized = value?.trim();
  if (!normalized) {
    return null;
  }
  if (['empty', 'changeme', 'placeholder', '<empty>'].includes(normalized.toLowerCase())) {
    return null;
  }
  return normalized;
}

function hasUsableLocalEntraSecret(env: Record<string, string>): boolean {
  return normalizeLocalEntraSetting(env.ENTRA_CLIENT_SECRET) !== null;
}

/** Move an app that already has sign-in between pages; the setting is recorded only when the platform confirms. */
async function moveSigninPage(root: string, client: PlatformAPIClient, appKey: string, companySignIn: boolean): Promise<void> {
  const unknownOutcome = 'The outcome is unknown: the app may already be on the other page. Run the same command again; it confirms which page the app is on before recording anything.';
  let response: Response;
  try {
    response = await client.moveAppSigninFlow(appKey, companySignIn);
  } catch {
    out.error('Moving the app to another sign-in page failed: the platform did not answer.');
    out.info(unknownOutcome);
    out.info('.env.local is unchanged.');
    process.exit(1);
  }
  let payload: unknown;
  try { payload = await response.json(); } catch { payload = undefined; }
  const confirmed = payload && typeof payload === 'object' ? (payload as { companySignIn?: unknown }).companySignIn : undefined;
  if (!response.ok || confirmed !== companySignIn) {
    const diagnostics = safePlatformDiagnostics(response.status, payload, response.headers);
    out.error(formatSafePlatformFailure('Moving the app to another sign-in page', diagnostics));
    // Only a refusal (4xx) proves nothing moved. A server error, an unconfirmed answer or an unrecognised 409
    // (the journal write after the move can conflict) may come after the move.
    const refused = response.status >= 400 && response.status < 500 && response.status !== 409;
    out.info(companySignInNextStep(diagnostics.code) ?? (refused ? 'The app stays on its current sign-in page.' : unknownOutcome));
    out.info('.env.local is unchanged.');
    process.exit(1);
  }
  await patchEnvFile(root, { EAI_COMPANY_SIGN_IN_ENABLED: String(companySignIn) });
  out.success(describeSigninPage(companySignIn, { companySignIn }).text);
  out.info(hostedSigninSettingHint(companySignIn));
}

function hasUsableLocalEntraClientId(env: Record<string, string>): boolean {
  return normalizeLocalEntraSetting(env.ENTRA_CLIENT_ID) !== null;
}

async function removeEnvFileKeys(projectRoot: string, keys: string[]): Promise<void> {
  const envPath = join(projectRoot, '.env.local');
  let content: string;
  try {
    content = await readFile(envPath, 'utf-8');
  } catch {
    return;
  }

  const keySet = new Set(keys);
  const updatedLines = content
    .split('\n')
    .filter((line) => {
      const trimmed = line.trimStart();
      for (const key of keySet) {
        if (line.startsWith(`${key}=`) || trimmed.startsWith(`export ${key}=`)) {
          return false;
        }
      }
      return true;
    });
  const normalized = updatedLines.join('\n').replace(/\n{3,}/g, '\n\n');
  await writeFile(envPath, normalized.endsWith('\n') ? normalized : `${normalized}\n`, 'utf-8');
}

function printServerDetail(
  ctx: ErrorContext,
  diag: DiagnosticsContext,
  options: ServerDetailOptions = {},
): void {
  const includeServerCode = options.includeServerCode ?? true;
  const requestId = safeSupportReference(ctx.requestId);
  const supportReference = safeSupportReference(ctx.supportReference);
  if (requestId) {
    out.info(`Request ID: ${requestId}`);
  }
  if (supportReference) {
    out.info(`Support reference: ${supportReference}`);
  }
  if (diag.debug && ctx.status) {
    out.info(`HTTP status: ${ctx.status}`);
  }
  const code = safePlatformDiagnostics(ctx.status ?? 0, { code: ctx.serverCode }).code;
  if (diag.debug && includeServerCode && code) {
    out.info(`Server code: ${code}`);
  }
}

function printProvisionFallback(reference: string): void {
  out.info(`Reference: ${reference}`);
  out.info('Retry after confirming you are logged in and have selected the correct workspace.');
  out.info('If this continues, contact your platform administrator.');
  out.info('Manual fallback: set ENTRA_CLIENT_ID and ENTRA_CLIENT_SECRET in .env.local.');
}

function printGuidance(code: ErrorCode, context?: Record<string, string>): void {
  const guidance = findGuidanceByCode(code);
  if (guidance) {
    out.error(formatGuidanceText(guidance, context));
  }
}

function tenantLabel(diag: DiagnosticsContext): string {
  if (diag.tenantSlug && diag.tenantId) {
    return `${chalk.cyan(diag.tenantSlug)} (${chalk.dim(diag.tenantId)})`;
  }
  return chalk.cyan(diag.tenantSlug ?? diag.tenantId ?? 'unknown');
}

function isAuthConfigErrorMessage(message: string): boolean {
  return message.includes('Stored CLI login does not match the active auth configuration')
    || message.includes('no CLI public client ID was provided');
}

function printAppSigninFailure(ctx: ErrorContext, diag: DiagnosticsContext): boolean {
  const guidance = appSigninFailureGuidance(ctx.serverCode);
  if (!guidance) return false;
  out.error(`${ctx.serverCode}: ${guidance.message}`);
  out.info(guidance.nextAction);
  const registrationId = safeRegistrationReference(ctx.registrationId);
  if (registrationId) out.info(`Registration reference: ${registrationId}`);
  printServerDetail(ctx, diag, { includeServerCode: false });
  return true;
}

function handleProvisionError(err: unknown, diag: DiagnosticsContext): never {
  const ctx = readErrorContext(err);
  const status = ctx.status;
  if (printAppSigninFailure(ctx, diag)) process.exit(1);
  const companySignInStep = companySignInNextStep(ctx.serverCode);
  if (companySignInStep) {
    out.error(`App sign-in setup was refused [${ctx.serverCode}].`);
    out.info(companySignInStep);
    printServerDetail(ctx, diag, { includeServerMessage: false, includeServerCode: false });
    process.exit(1);
  }

  if (status === 404) {
    out.error('Entra provisioning is not available for this workspace or platform instance.');
    printServerDetail(ctx, diag, { includeServerMessage: false, includeServerCode: false });
    printProvisionFallback('EAI-PROVISION-UNAVAILABLE');
    process.exit(1);
  }
  if (status === 501) {
    out.error('Entra provisioning is not available on this platform instance.');
    printServerDetail(ctx, diag, { includeServerMessage: false, includeServerCode: false });
    printProvisionFallback('EAI-PROVISION-UNAVAILABLE');
    process.exit(1);
  }
  if (status === 403) {
    out.error(`Permission denied for workspace ${tenantLabel(diag)}.`);
    printServerDetail(ctx, diag);
    out.info('Confirm role with: eai whoami --verbose && eai workspace list');
    if (diag.userOid) {
      const tenantId = diag.tenantId ?? '<tenant-id>';
      out.info(
        `Platform team can verify membership at /v4/platform/tenants/${tenantId}/users/${diag.userOid}/memberships`,
      );
    }
    out.info('Reference: EAI-PROVISION-FORBIDDEN');
    printGuidance(ErrorCode.E204);
    process.exit(1);
  }
  if (status === 409 && ctx.serverCode === 'TENANT_QUOTA_EXCEEDED') {
    out.error('The workspace quota has been reached.');
    printServerDetail(ctx, diag);
    out.info('Reference: EAI-PROVISION-LIMIT');
    out.info('Contact your platform administrator.');
    process.exit(1);
  }
  if (status === 409) {
    out.error('App sign-in setup conflicted with the current platform state.');
    out.info('Your app and local credentials are preserved. Ask support to inspect the original request before another provider change.');
    printServerDetail(ctx, diag);
    out.info('Reference: EAI-PROVISION-CONFLICT');
    process.exit(1);
  }
  out.error('Entra provisioning failed.');
  printServerDetail(ctx, diag);
  printProvisionFallback('EAI-PROVISION-FAILED');
  process.exit(1);
}

function handleSecretRotationError(err: unknown, diag: DiagnosticsContext): never {
  const ctx = readErrorContext(err);
  if (printAppSigninFailure(ctx, diag)) process.exit(1);
  out.error('Entra client secret rotation failed.');
  printServerDetail(ctx, diag);
  out.info('Reference: EAI-PROVISION-ROTATE-SECRET-FAILED');
  if (ctx.rotationFailure?.outcome === 'unknown') {
    out.info('The credential creation outcome is unknown. Keep your existing local settings and ask the platform team to check the operation using the support reference before issuing another credential.');
  } else if (ctx.rotationFailure?.retryable) {
    out.info('The platform confirmed that no credential was issued. Wait for the reported provider condition to clear before requesting another rotation.');
  } else if (ctx.status === 403 || ctx.status === 404) {
    out.info('Confirm you have workspace admin access and ENTRA_CLIENT_ID belongs to the selected app and workspace.');
  } else {
    out.info('Keep your existing local settings. Ask the platform team to check the failed operation using the support reference before issuing another credential.');
  }
  process.exit(1);
}

function handleDeprovisionError(err: unknown, diag: DiagnosticsContext): never {
  const ctx = readErrorContext(err);
  out.error('Entra app deprovisioning failed.');
  printServerDetail(ctx, diag);
  out.info('Reference: EAI-PROVISION-DEAUTHORIZE-FAILED');
  if (ctx.status === 409 && ctx.serverCode === 'APP_REGISTRATION_CLEANUP_OWNERSHIP_REQUIRED') {
    out.info('The app registration and workspace authorization were retained because an exact owned registration cleanup manifest was not supplied.');
    out.info('Keep your local credentials. Ask EAI support for the reviewed registration cleanup manifest and exact app/runtime scope before retrying this registration cleanup.');
    process.exit(1);
  }
  out.info('Confirm you have workspace admin access and the client id belongs to the active workspace.');
  process.exit(1);
}

async function formatJsonResponseError(response: Response, label: string): Promise<string> {
  const text = await response.text();
  if (!text) {
    return `${label} failed: ${response.status} ${response.statusText}`;
  }

  try {
    const payload = JSON.parse(text) as {
      detail?: { message?: string; error?: string } | string;
      error?: string;
      message?: string;
    };
    const detail = payload.detail;
    const message = typeof detail === 'object'
      ? detail.message || detail.error
      : detail || payload.message || payload.error;
    return `${label} failed: ${response.status} ${response.statusText}${message ? ` — ${message}` : ''}`;
  } catch {
    return `${label} failed: ${response.status} ${response.statusText} — ${text.slice(0, 300)}`;
  }
}

async function formatProvisionResponseError(response: Response): Promise<string> {
  const text = await response.text();
  if (!text) {
    return `Storage provisioning failed: ${response.status} ${response.statusText}`;
  }

  try {
    const payload = JSON.parse(text) as {
      detail?: { message?: string; error?: string } | string;
      error?: string;
      message?: string;
    };
    const detail = payload.detail;
    const message = typeof detail === 'object'
      ? detail.message || detail.error
      : detail || payload.message || payload.error;
    return `Storage provisioning failed: ${response.status} ${response.statusText}${message ? ` — ${message}` : ''}`;
  } catch {
    return `Storage provisioning failed: ${response.status} ${response.statusText} — ${text.slice(0, 300)}`;
  }
}

export const provisionCommand = new Command('provision')
  .description('Provision platform resources for this app');

// ─── eai provision entra ──────────────────────────────────────────────────

provisionCommand
  .command('entra')
  .description('Create an Entra app registration for end-user auth (Auth.js)')
  .option('--company-tenant <id>', 'Verify the exact existing app in this company workspace before sign-in setup')
  .option('--app-key <key>', 'App key paired with --company-tenant; derive sign-in workspace from its enrollment')
  .option('--tenant-id <id>', 'Require the scoped app enrollment to use this runtime workspace')
  .option('--force', 'Re-check the remote app registration even if ENTRA_CLIENT_ID already exists locally', false)
  .option('--rotate-secret', 'Explicitly issue a replacement local credential for the current app registration', false)
  .option('--reissue-local-secret', 'Explicitly authorize one additional credential after an uncertain local setup request; requires --create-local-secret and exact app scope', false)
  .option('--create-local-secret', 'For scoped app setup only, issue a local credential when none is available; preserve existing credentials', false)
  .option('--deauthorize', 'Remove workspace authorization and delete the Entra app registration for cleanup', false)
  .option('--client-id <id>', 'Client ID to deauthorize; defaults to ENTRA_CLIENT_ID in .env.local')
  .option('--keep-registration', 'Only remove workspace authorization; do not delete the Entra app registration', false)
  .option(
    '--redirect-uri <uri>',
    'Additional OAuth redirect URI to register (e.g. a deployed callback). Repeatable. Registered alongside the local callback; the platform merges with existing URIs.',
    (val: string, prev: string[]) => prev.concat(val),
    [] as string[],
  )
  .option('--company-sign-in', 'Put the app on the company sign-in page, so people sign in with their organisation\'s Microsoft account')
  .option('--no-company-sign-in', 'Move an app that already has sign-in back to the standard EAI sign-in page')
  .option('--debug', 'Print product-safe diagnostic status and request identifiers on failure', false)
  .addHelpText('after', `
Examples:
  $ eai provision entra
  $ eai provision entra --company-sign-in
  $ eai provision entra --force
  $ eai provision entra --rotate-secret
  $ eai provision entra --deauthorize --force
  $ eai provision entra --redirect-uri https://abc.com/api/auth/callback/microsoft-entra-id
  $ eai provision entra --company-tenant <workspace-id> --app-key <enrolled-app-key>

What happens:
  - Calls the platform provisioning API to create an Entra app registration
  - Writes ENTRA_CLIENT_ID and an explicitly issued local credential to .env.local
  - If the registration already exists, confirms ENTRA_CLIENT_ID without rotating the secret
  - With --rotate-secret, rotates the existing app registration secret through the platform API
  - With --deauthorize --force, removes tenant authorization, deletes the app registration, and removes local ENTRA_CLIENT_ID/SECRET
  - With --company-sign-in (or EAI_COMPANY_SIGN_IN_ENABLED=true in .env.local), asks for the company sign-in page,
    records EAI_COMPANY_SIGN_IN_ENABLED=true and prints which sign-in page the platform put the app on
  - With --company-sign-in or --no-company-sign-in on an app that already has ENTRA_CLIENT_ID, moves it between the
    company and standard sign-in pages (workspace admin) and records the setting only when the platform confirms
  - With --redirect-uri, registers the given deployed callback(s) in addition to the local one (the platform merges them with any already registered)
  - With --company-tenant and --app-key, verifies this project's exact enrollment and runtime access before idempotent sign-in setup; existing secrets are preserved
  - Existing enrolled projects retain their current app scope even when those flags are omitted
  - With --create-local-secret and that exact scope, creates a credential for a fresh local project only when its secret is missing; existing app credentials remain valid

Diagnostics:
  - Uses the PublicAPI URL from the active profile, .env.local BASE_URL_PUBLIC_API, environment, or the default API
  - Default/no profile uses the public API; private profiles use their locally configured API
  - The platform chooses the matching CIAM from its deployment configuration; the CLI never sends a CIAM selector
  - Errors are product-safe and include a support reference without exposing platform internals
  `)
  .action(async (options) => {
    const root = await findProjectRoot();
    if (!root) {
      exitWithError(ErrorCode.E001);
    }

    const env = await loadEnvFile(root);
    const scoped = hasScopedEntraContext(env, options);
    let appName = env.NEXT_PUBLIC_APP_NAME || (scoped ? options.appKey ?? env.EAI_APP_KEY : undefined);

    if (!appName) {
      out.error('NEXT_PUBLIC_APP_NAME is not set in .env.local. Run `eai init` to scaffold an app first.');
      process.exit(1);
    }

    // A page move on an app with sign-in runs on its own, so no other requested change is silently skipped.
    const otherEntraChanges = Boolean((options.redirectUri as string[] | undefined)?.length || options.force || options.rotateSecret
      || options.deauthorize || options.createLocalSecret || options.reissueLocalSecret);
    if (options.companySignIn !== undefined && hasUsableLocalEntraClientId(env) && otherEntraChanges) {
      out.error('Run the sign-in page move on its own: `eai provision entra --company-sign-in` (or `--no-company-sign-in`).');
      out.info('Then run the other options in a separate `eai provision entra` command. Nothing was changed.');
      process.exit(1);
    }

    // Check if ENTRA_CLIENT_ID already exists
    if (!scoped && hasUsableLocalEntraClientId(env) && !options.force && !options.rotateSecret && !options.deauthorize
      && options.companySignIn === undefined) {
      out.warn(`ENTRA_CLIENT_ID is already set for ${chalk.cyan(appName)}.`);
      out.info(`Use ${chalk.cyan('eai provision entra --force')} to re-check the remote registration and confirm ENTRA_CLIENT_ID.`);
      out.info(`Use ${chalk.cyan('eai provision entra --rotate-secret')} to rotate and write a new ENTRA_CLIENT_SECRET.`);
      out.info(`Use ${chalk.cyan('eai provision entra --deauthorize --force')} to clean up the app registration.`);
      process.exit(0);
    }

    const publicApiUrl = await resolvePublicApiUrl(root);
    let tenantId: string;
    let tenantSlug: string | undefined;
    let userOid: string | undefined;
    let localSigninBinding: LocalSigninBinding | undefined;

    try {
      const binding = await scopedEntraBinding(root, env, publicApiUrl, options);
      localSigninBinding = binding;
      if (binding) appName = binding.appKey;
      const context = await resolveActiveTenantContext({
        projectRoot: root, publicApiUrl, interactive: !binding,
        tenantId: binding?.runtimeTenantId, forceRefresh: Boolean(binding), pinPublicApiUrl: Boolean(binding),
      });
      tenantId = context.activeTenant.id;
      tenantSlug = (context.activeTenant as { slug?: string }).slug;
      userOid = (context as { user?: { oid?: string; id?: string } }).user?.oid
        ?? (context as { user?: { id?: string } }).user?.id;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isAuthConfigErrorMessage(message)) {
        out.error(message);
        out.info('Run `eai login` again after sourcing the intended environment, then retry provisioning.');
        process.exit(1);
      }
      if (scoped) {
        out.error('App sign-in setup could not verify this existing app and workspace.');
        out.info('Your app and project are preserved. Check their workspace access, then retry this setup step.');
        process.exit(1);
      }
      out.error('Failed to resolve the active workspace.');
      out.info(`Run ${chalk.cyan('eai login')} and ${chalk.cyan('eai workspace select')} first.`);
      process.exit(1);
    }

    const diag: DiagnosticsContext = { tenantSlug, tenantId, userOid, debug: Boolean(options.debug) };
    const retryCommand = localSigninBinding ? `eai provision entra --company-tenant ${localSigninBinding.enrollmentOwnerTenantId} --app-key ${localSigninBinding.appKey} --tenant-id ${tenantId} --force` : 'eai provision entra --force';

    const client = new PlatformAPIClient(publicApiUrl, tenantId);

    if (options.companySignIn !== undefined && hasUsableLocalEntraClientId(env)) {
      await moveSigninPage(root, client, appName, options.companySignIn);
      return;
    }

    if (options.deauthorize) {
      if (options.rotateSecret) {
        out.error('Choose either --deauthorize or --rotate-secret, not both.');
        process.exit(1);
      }
      if ((options.redirectUri as string[] | undefined)?.length) {
        out.error('Do not combine --deauthorize with --redirect-uri.');
        process.exit(1);
      }
      if (!options.force) {
        out.error('Refusing to deauthorize without explicit confirmation.');
        out.info(`Re-run with ${chalk.cyan('eai provision entra --deauthorize --force')}.`);
        process.exit(1);
      }

      const localClientId = normalizeLocalEntraSetting(env.ENTRA_CLIENT_ID);
      const clientId = normalizeLocalEntraSetting(options.clientId) ?? localClientId;
      if (!clientId) {
        out.error('No Entra client id was provided or found in .env.local.');
        out.info('Pass --client-id <id>, or run from a project with ENTRA_CLIENT_ID in .env.local.');
        process.exit(1);
      }

      out.info(`Deauthorizing Entra app registration for ${chalk.cyan(appName)}...`);
      try {
        const result = await client.deprovisionEntraApp({
          tenantId,
          clientId,
          deleteRegistration: !options.keepRegistration,
        });
        const localEnvCleaned = localClientId === clientId;
        if (localEnvCleaned) {
          await removeEnvFileKeys(root, ['ENTRA_CLIENT_ID', 'ENTRA_CLIENT_SECRET']);
        } else if (localClientId) {
          out.warn('Local ENTRA_CLIENT_ID belongs to a different app; leaving .env.local unchanged.');
        }
        out.success(`Entra app cleanup complete for ${chalk.cyan(appName)}`);
        out.table([
          ['Client ID', chalk.dim(result.clientId)],
          ['Workspace authorization removed', result.tenantDeauthorization.removed ? chalk.green('yes') : chalk.yellow('already absent')],
          ['App registration found', result.appRegistrationFound ? 'yes' : 'no'],
          ['App registration deleted', result.appRegistrationDeleted ? 'yes' : options.keepRegistration ? 'kept' : 'already absent'],
          ['Local env cleaned', localEnvCleaned ? 'ENTRA_CLIENT_ID, ENTRA_CLIENT_SECRET' : 'not changed'],
        ]);
        return;
      } catch (err) {
        handleDeprovisionError(err, diag);
      }
    }

    if (options.rotateSecret && !localSigninBinding) {
      if (!hasUsableLocalEntraClientId(env)) {
        out.error('ENTRA_CLIENT_ID is not set in .env.local. Run `eai provision entra` first.');
        process.exit(1);
      }
      out.info(`Rotating Entra client secret for ${chalk.cyan(appName)}...`);
      try {
        const rotated = await client.rotateEntraAppSecret({
          tenantId,
          clientId: normalizeLocalEntraSetting(env.ENTRA_CLIENT_ID)!,
          appName,
        });
        await patchEnvFile(root, {
          ENTRA_CLIENT_ID: rotated.clientId,
          ENTRA_CLIENT_SECRET: rotated.clientSecret,
          EAI_TENANT_ID: rotated.tenantId,
          NEXT_PUBLIC_EAI_TENANT_ID: rotated.tenantId,
        });
        out.success(`Entra client secret rotated for ${chalk.cyan(appName)}`);
        out.table([
          ['Client ID', chalk.dim(rotated.clientId)],
          ['Client Secret', chalk.dim('[written to .env.local]')],
          ['Expires', chalk.dim(rotated.expiresAt || 'unknown')],
        ]);
        out.warn('The new client secret has been written to .env.local and cannot be retrieved again.');
        out.warn('Do NOT commit .env.local to source control.');
        return;
      } catch (err) {
        handleSecretRotationError(err, diag);
      }
    }

    out.info(`Provisioning Entra app registration for ${chalk.cyan(appName)}...`);

    let result: ProvisionEntraAppResult;
    const authRuntime = resolveAuthRuntime(env);
    const localCallback = `${authRuntime.siteUrl}/api/auth/callback/microsoft-entra-id`;
    // Local callback first, then any deployed callbacks passed via --redirect-uri,
    // deduped. The platform merges these with already-registered URIs (additive),
    // so this never drops a previously-registered deployed callback.
    const extraRedirectUris = (options.redirectUri as string[] | undefined) ?? [];
    const redirectUris = [localCallback, ...extraRedirectUris.filter((u) => u !== localCallback)];
    const existingClientId = normalizeLocalEntraSetting(env.ENTRA_CLIENT_ID);
    // A recorded choice keeps the app on its page when provisioning is re-run without the flag.
    const companySignIn = options.companySignIn ?? env.EAI_COMPANY_SIGN_IN_ENABLED === 'true';

    try {
      result = await client.provisionEntraApp({
        tenantId,
        appName,
        redirectUris,
        existingClientId: existingClientId ?? undefined,
        requireAppBinding: Boolean(localSigninBinding),
        ...(localSigninBinding ? { localSigninBinding } : {}),
        companySignIn,
        // The platform route is intentionally idempotent: it creates on first run and
        // returns the existing app ID on later runs without attempting secret rotation.
        idempotent: true,
      });
    } catch (err) {
      handleProvisionError(err, diag);
    }

    if (localSigninBinding && (result.appName !== appName || result.tenantId !== tenantId || !result.localSignin)) {
      out.error("The platform did not confirm the selected app registration. Existing credentials are preserved.");
      process.exit(1);
    }

    if (scoped && result.tenantId && result.tenantId !== tenantId) {
      out.error('App sign-in setup returned a different workspace from the verified app enrollment.');
      out.info('Your existing app and local credentials are preserved. Retry this setup step after workspace access is checked.');
      process.exit(1);
    }

    if (existingClientId && result.clientId !== existingClientId) {
      out.error('Platform returned a different Entra client id than the one already recorded locally.');
      out.info(`Local ENTRA_CLIENT_ID: ${chalk.dim(existingClientId)}`);
      out.info(`Platform ENTRA_CLIENT_ID: ${chalk.dim(result.clientId)}`);
      out.info('Run `eai provision entra --deauthorize --client-id <old-client-id> --force` for registrations you want to remove, or delete the stale local ENTRA_CLIENT_ID after confirming it is no longer needed.');
      process.exit(1);
    }

    // Build env-var patches that derive from the platform response so the
    // CLI persists scopes / redirect URIs / environment / tenant id without
    // requiring manual portal clicks. Older PublicAPI versions return empty
    // arrays; in that case we leave the keys untouched rather than writing
    // empty strings.
    const signinPage = describeSigninPage(companySignIn, result);
    if (signinPage.warn) out.warn(signinPage.text);
    else out.info(signinPage.text);
    if (options.companySignIn !== undefined) out.info(hostedSigninSettingHint(options.companySignIn));

    const optionalEnv = entraScopeEnvPatch(result.scopes);
    if (options.companySignIn !== undefined) optionalEnv.EAI_COMPANY_SIGN_IN_ENABLED = String(options.companySignIn);
    optionalEnv.ENTRA_REDIRECT_URIS = redirectUris.join(' ');
    optionalEnv.AUTH_URL = authRuntime.authUrl;
    optionalEnv.NEXTAUTH_URL = authRuntime.siteUrl;
    optionalEnv.AUTH_TRUST_HOST = 'true';
    if (result.environment) {
      optionalEnv.ENTRA_ENVIRONMENT = result.environment;
    }
    if (scoped || result.tenantId) {
      // The app template reads NEXT_PUBLIC_EAI_TENANT_ID first, so keep it equal to EAI_TENANT_ID.
      optionalEnv.EAI_TENANT_ID = scoped ? tenantId : result.tenantId!;
      optionalEnv.NEXT_PUBLIC_EAI_TENANT_ID = optionalEnv.EAI_TENANT_ID;
    }

    // Persist the Entra directory (authority) tenant id + name from the
    // authenticated session so Auth.js can construct the issuer URL without a
    // follow-up `eai env pull`. These come from the login token, not the
    // platform provision response.
    const tokens = await loadTokens();
    if (tokens?.tenantId) {
      optionalEnv.ENTRA_TENANT_ID = tokens.tenantId;
    }
    if (tokens?.tenantName) {
      optionalEnv.ENTRA_TENANT_NAME = tokens.tenantName;
    }

    if ((result.existing || localSigninBinding) && !result.clientSecret) {
      out.info(`App registration ${result.existing ? 'already exists' : 'is ready'} for ${chalk.cyan(appName)}.`);
      let localCredentialSaved = false;
      if (localSigninBinding && (!hasUsableLocalEntraSecret(env) || options.rotateSecret || options.reissueLocalSecret)) {
        if (options.createLocalSecret || options.rotateSecret) {
          reportAppSignin(result.tenantAuthorization, result.signinCompleteness, result.clientId, true, retryCommand, Boolean(result.localSignin));
          if (result.tenantId !== tenantId) {
            out.error('App credential setup did not return the verified workspace.');
            process.exit(1);
          }
          // SECURITY: Only explicit, enrolled-app setup can issue a credential; a valid local secret is never replaced.
          const currentEnv = await loadEnvFile(root);
          if (JSON.stringify(currentEnv) !== JSON.stringify(env)) {
            out.error('The local app configuration changed during setup. Existing credentials are preserved.');
            process.exit(1);
          }
          try {
            env.ENTRA_CLIENT_SECRET = await createLocalAppCredential({ root,
              binding: { tenantId, appName, clientId: result.clientId, localSigninBinding,
                registrationId: result.localSignin!.registrationId }, patches: optionalEnv, expectedEnv: currentEnv,
              reissue: options.reissueLocalSecret === true || options.rotateSecret === true,
              currentCredentialKeyId: result.localSignin!.credentialKeyId,
              providerIssuedNothing: result.localSignin!.stage === 'ready' && result.localSignin!.credentialKeyId === undefined,
              issue: async () => {
                const native = result.localSignin!;
                if (native.credentialKeyId && !options.reissueLocalSecret && !options.rotateSecret)
                  throw new LocalAppCredentialError('A credential was already issued but its local acknowledgement is missing. Restore the original private credential or explicitly rerun with --create-local-secret --reissue-local-secret; no new credential was requested.');
                const issued = await client.rotateEntraAppSecret({ tenantId, clientId: result.clientId, appName, localSigninBinding,
                  reissue: Boolean(native.credentialKeyId),
                  ...(native.credentialKeyId ? { expectedCredentialKeyId: native.credentialKeyId } : {}) });
                if (issued.appName !== appName || issued.clientId !== result.clientId || issued.tenantId !== tenantId
                  || !hasUsableLocalEntraSecret({ ENTRA_CLIENT_SECRET: issued.clientSecret })
                  || !issued.localSignin || issued.localSignin.registrationId !== native.registrationId
                  || issued.localSignin.version <= native.version || !issued.credentialKeyId)
                  throw new Error('App credential response does not match the verified registration.');
                return { clientSecret: issued.clientSecret, credentialKeyId: issued.credentialKeyId };
              },
            });
            localCredentialSaved = true;
          } catch (error) {
            if (error instanceof LocalAppCredentialError) {
              out.error(error.message);
              out.info("Your existing app and credentials are preserved. A recovered credential never triggers another automatic request.");
              process.exit(1);
            }
            handleSecretRotationError(error, diag);
          }
        } else if (result.existing) try {
          const { patches } = await pullCloudEnvValues({ label: appName, includeSecrets: true });
          if (patches.ENTRA_CLIENT_ID === result.clientId && hasUsableLocalEntraSecret(patches)) {
            await patchEnvFile(root, { ENTRA_CLIENT_SECRET: patches.ENTRA_CLIENT_SECRET });
            env.ENTRA_CLIENT_SECRET = patches.ENTRA_CLIENT_SECRET;
          }
        } catch { /* Existing credentials remain unchanged when cloud recovery is unavailable. */ }
      }
      if (hasUsableLocalEntraSecret(env)) {
        out.info(localCredentialSaved ? 'Your local credential was saved privately in .env.local.' : 'Your existing ENTRA_CLIENT_SECRET in .env.local remains valid.');
      } else {
        out.error('No usable ENTRA_CLIENT_SECRET is available locally for this app registration.');
        out.info(scoped
          ? `Your app and project are preserved. Restore their stored sign-in credential, or explicitly issue one with \`${retryCommand} --create-local-secret\`. An already-issued credential requires explicit --reissue-local-secret.`
          : 'Run `eai provision entra --rotate-secret` to generate a new local secret, or set ENTRA_CLIENT_SECRET in .env.local.');
        process.exit(1);
      }
      await patchEnvFile(root, { ENTRA_CLIENT_ID: result.clientId, ...optionalEnv });
      out.success(`ENTRA_CLIENT_ID confirmed: ${chalk.dim(result.clientId)}`);
      if (Object.keys(optionalEnv).length > 0) {
        out.info(`Refreshed env vars from platform response: ${Object.keys(optionalEnv).join(', ')}`);
      } else {
        out.warn('Platform response did not include scopes/redirect URIs — set ENTRA_SCOPES manually.');
      }
      reportAppSignin(result.tenantAuthorization, result.signinCompleteness, result.clientId, scoped, retryCommand, Boolean(localSigninBinding && result.localSignin));
      return;
    }

    if (!result.clientSecret) {
      out.error('Platform returned a registration but no clientSecret. Contact your platform administrator.');
      process.exit(1);
    }

    await patchEnvFile(root, {
      ENTRA_CLIENT_ID: result.clientId,
      ENTRA_CLIENT_SECRET: result.clientSecret,
      ...optionalEnv,
    });

    out.success(`Entra app registration created for ${chalk.cyan(appName)}`);
    const tableRows: Array<[string, string]> = [
      ['Client ID', chalk.dim(result.clientId)],
      ['Client Secret', chalk.dim('[written to .env.local]')],
    ];
    if (optionalEnv.ENTRA_SCOPES) {
      tableRows.push(['Scopes', chalk.dim(optionalEnv.ENTRA_SCOPES)]);
    }
    if (optionalEnv.ENTRA_REDIRECT_URIS) {
      tableRows.push(['Redirect URIs', chalk.dim(optionalEnv.ENTRA_REDIRECT_URIS)]);
    }
    if (optionalEnv.ENTRA_ENVIRONMENT) {
      tableRows.push(['Environment', chalk.dim(optionalEnv.ENTRA_ENVIRONMENT)]);
    }
    if (optionalEnv.ENTRA_TENANT_ID) {
      tableRows.push(['Directory Tenant ID', chalk.dim(optionalEnv.ENTRA_TENANT_ID)]);
    }
    if (optionalEnv.ENTRA_TENANT_NAME) {
      tableRows.push(['Directory Tenant', chalk.dim(optionalEnv.ENTRA_TENANT_NAME)]);
    }
    out.table(tableRows);
    out.warn('The client secret has been written to .env.local and cannot be retrieved again.');
    out.warn('Do NOT commit .env.local to source control.');

    if (!optionalEnv.ENTRA_SCOPES) {
      out.warn('Platform response did not include scopes — set ENTRA_SCOPES manually.');
    }
    if (!optionalEnv.ENTRA_REDIRECT_URIS) {
      out.warn('Platform response did not include redirect URIs — set ENTRA_REDIRECT_URIS manually.');
    }

    // Surface the management API's post-provision sign-in wiring rollup. When the API
    // permission merge / admin consent / preAuthorizedApplications steps
    // failed silently, the app reg looks "created" but cannot reach
    // platform API from a user session — sign-in then fails with AADSTS650057
    // the moment the app's BFF proxy makes its first call. Refusing to
    // exit 0 here turns that silent failure into a loud, actionable one.
    reportAppSignin(result.tenantAuthorization, result.signinCompleteness, result.clientId, scoped, retryCommand);
  });

// ─── eai provision resourceapi-refresh ──────────────────────────────────

provisionCommand
  .command('resourceapi-refresh')
  .description('Refresh a passive customer storage schema snapshot through PublicAPI v4')
  .option('--tenant-id <id>', 'Workspace ID the refresh is scoped to')
  .option('--install-id <id>', 'Customer storage install registry ID')
  .option('--apply', 'Apply the refreshed snapshot after planning', false)
  .option('--dry-run', 'With --apply, ask the storage service to plan schema application without writing', false)
  .option('--backend <backend>', 'postgresql|mongodb|documentdb|blob|search|all', 'all')
  .option('--rebuild-search', 'Request search projection rebuild after schema sync', false)
  .option('--force-overwrite', 'Allow the passive snapshot to overwrite an existing schema version', false)
  .option('--no-verify', 'Skip storage schema-status verification after apply')
  .option('--no-update-install-registry', 'Do not update the workspace install registry schema hash after apply')
  .option('--reason <text>', 'Human-readable reason for a real schema refresh apply')
  .option('--change-ticket <id>', 'Support/change ticket for audit trail')
  .option('--product <key>', 'Product/app key this refresh enables')
  .option('--schema-version <version>', 'Workspace schema version to stamp into metadata', '1')
  .option('--format <format>', 'Output format (text|json)', 'text')
  .option('--json', 'Output raw JSON (deprecated, use --format json)', false)
  .addHelpText('after', `
Examples:
  $ eai provision resourceapi-refresh --tenant-id <tenantId> --install-id <installId>
  $ eai provision resourceapi-refresh --tenant-id <tenantId> --install-id <installId> --apply --dry-run --force-overwrite
  $ eai provision resourceapi-refresh --tenant-id <tenantId> --install-id <installId> --apply --force-overwrite --reason "Repair passive schema drift"

Notes:
  - This is a super-admin repair path for passive customer storage schema metadata.
  - Server-backed refresh always goes through PublicAPI v4 before AdminAPI.
  - It updates the tenant install registry only after the storage service accepts and verifies the refreshed snapshot.
  `)
  .action(async (options) => {
    const jsonOutput = options.json || options.format === 'json';
    const root = await findProjectRoot();
    if (!root) {
      exitWithError(ErrorCode.E001);
    }

    let publicApiUrl = await resolvePublicApiUrl(root);
    let tenantId: string = options.tenantId;
    try {
      const context = await resolveActiveTenantContext({
        projectRoot: root,
        publicApiUrl,
        tenantId,
        interactive: !tenantId,
        forceRefresh: Boolean(tenantId),
      });
      tenantId = context.activeTenant.id;
      publicApiUrl = context.publicApiUrl;
    } catch (err) {
      out.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }

    const token = await getAccessToken();
    if (!token) {
      out.error('Not logged in. Run `eai login` before calling PublicAPI-backed provisioning.');
      process.exit(1);
    }

    const response = await fetch(
      `${publicApiUrl}/v4/platform/tenants/${encodeURIComponent(tenantId)}/resourceapi/passive-refresh`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          installId: options.installId,
          productKey: options.product,
          schemaVersion: options.schemaVersion,
          apply: Boolean(options.apply),
          dryRun: Boolean(options.dryRun),
          backend: options.backend,
          rebuildSearch: Boolean(options.rebuildSearch),
          forceOverwrite: Boolean(options.forceOverwrite),
          verify: options.verify !== false,
          updateInstallRegistry: options.updateInstallRegistry !== false,
          reason: options.reason,
          changeTicket: options.changeTicket,
        }),
      },
    );
    if (!response.ok) {
      out.error(await formatJsonResponseError(response, 'passive customer storage schema refresh'));
      process.exit(1);
    }

    const payload = await response.json() as {
      tenantId: string;
      installId: string;
      schemaHash: string;
      objectTypeCount: number;
      storageBackends: string[];
      verified: boolean;
      installRegistryUpdated: boolean;
      currentDiff?: { missingObjectTypes?: string[] };
      verifyDiff?: { missingObjectTypes?: string[] } | null;
    };

    if (jsonOutput) {
      out.json(payload);
      return;
    }

    out.success(options.apply ? 'Passive customer storage schema refresh applied' : 'Passive customer storage schema refresh planned');
    out.info(`Workspace: ${chalk.cyan(payload.tenantId)}`);
    out.info(`Install: ${chalk.dim(payload.installId)}`);
    out.info(`Object Types: ${payload.objectTypeCount}`);
    out.info(`Storage Backends: ${payload.storageBackends.join(', ')}`);
    out.info(`Schema Hash: ${chalk.dim(payload.schemaHash)}`);
    out.info(`Verified: ${payload.verified ? 'yes' : 'no'}`);
    out.info(`Install Registry Updated: ${payload.installRegistryUpdated ? 'yes' : 'no'}`);
    const missing = payload.verifyDiff?.missingObjectTypes || payload.currentDiff?.missingObjectTypes || [];
    if (missing.length) {
      out.warn(`Missing Object Types: ${missing.join(', ')}`);
    }
  });

function normaliseBasePath(value: string | undefined): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed || trimmed === '/') {
    return '';
  }
  return `/${trimmed.replace(/^\/+|\/+$/g, '')}`;
}

function stripAuthEndpointPath(pathname: string): string {
  if (pathname === '/api/auth') {
    return '/';
  }
  return pathname.endsWith('/api/auth')
    ? pathname.slice(0, -'/api/auth'.length) || '/'
    : pathname;
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function resolveAuthRuntime(env: Record<string, string>): { authUrl: string; siteUrl: string } {
  const basePath = normaliseBasePath(env.APP_BASE_PATH);
  const rawUrl = env.NEXTAUTH_URL || env.AUTH_URL || 'http://localhost:3000';

  try {
    const url = new URL(rawUrl);
    url.pathname = basePath || stripAuthEndpointPath(url.pathname);
    url.search = '';
    url.hash = '';
    const siteUrl = stripTrailingSlash(url.toString());
    return {
      authUrl: basePath ? `${siteUrl}/api/auth` : siteUrl,
      siteUrl,
    };
  } catch {
    const siteUrl = `http://localhost:3000${basePath}`;
    return {
      authUrl: basePath ? `${siteUrl}/api/auth` : siteUrl,
      siteUrl,
    };
  }
}

function reportAppSignin(authorization: TenantAuthorizationSummary | null, signin: SigninCompletenessSummary | null,
  clientId: string, scoped: boolean, retryCommand: string, native = false): void {
  if (scoped && (!signin || (!native && !authorization))) {
    out.error('App sign-in setup could not confirm complete sign-in and workspace access.');
    out.info('Your existing app, credentials and project are preserved. Retry this setup step when workspace access is available.');
    process.exit(1);
  }
  if (native && !authorization) {
    // Native ready acknowledges actual runtime authorization before success; no legacy best-effort summary is fabricated.
    out.success('Workspace access was confirmed for this app sign-in setup.');
  } else reportTenantAuthorization(authorization, clientId);
  reportSigninCompleteness(signin, clientId, retryCommand);
}

function reportSigninCompleteness(
  summary: SigninCompletenessSummary | null,
  clientId: string,
  retryCommand: string,
): void {
  if (!summary) {
    // Older PublicAPI deployments don't relay this field. We can't tell
    // success from failure, so don't claim either way — silent.
    return;
  }
  if (summary.signinReady) {
    out.success('Sign-in wiring complete: app reg has Graph + PublicAPI delegated permissions, admin consent, and preAuthorizedApplications.');
    return;
  }
  // Not ready — emit a structured error block and exit non-zero so
  // onboarding scripts fail fast instead of producing a broken app.
  out.error('Sign-in wiring incomplete. The app registration is preserved, but browser sign-in is not ready.');
  const stepRow = (label: string, ok: boolean): [string, string] => [
    label,
    ok ? chalk.green('✓ done') : chalk.red('✗ missing'),
  ];
  out.table([
    stepRow('Graph delegated perms', summary.graphPermsAdded),
    stepRow('PublicAPI delegated perms', summary.publicapiPermsAdded),
    stepRow('Admin consent', summary.consentGranted),
    stepRow('preAuthorizedApplications', summary.publicapiPreauthorized),
    ...(summary.signinFlowBound === null ? [] : [stepRow('Sign-in user flow binding', summary.signinFlowBound)]),
  ]);
  const permissionsReady = summary.graphPermsAdded && summary.publicapiPermsAdded
    && summary.consentGranted && summary.publicapiPreauthorized;
  if (summary.signinFlowBound === false) {
    const capacity = summary.warnings.some(warning => /\bsignin_flow_capacity_exceeded\b/i.test(warning)
      || (/signin_flow_bind_failed/i.test(warning) && /50\s*(?:kb|kilobytes)|51200/i.test(warning)));
    out.warn(capacity
      ? 'The sign-in user flow reached its provider capacity limit (50 KB). Ask the platform team to free capacity or configure another supported user flow.'
      : 'The registration could not join its configured sign-in user flow. Ask the platform team to repair that flow binding.');
  }
  if (!permissionsReady) {
    out.warn(`Ask the platform team to repair the missing delegated permissions or consent for app registration ${clientId}.`);
  }
  out.info(`After the platform repair, retry the same registration with: ${retryCommand}`);
  out.info('This retry preserves the existing registration and local credential; no additional secret rotation is needed.');
  process.exit(1);
}

function reportTenantAuthorization(
  summary: TenantAuthorizationSummary | null,
  clientId: string,
): void {
  if (!summary) {
    out.warn('Workspace data access status was not reported by PublicAPI.');
    out.warn('Run `eai user provision-me` after provisioning to verify workspace access.');
    return;
  }

  if (summary.warning || (!summary.added && !summary.alreadyAuthorized)) {
    if (summary.warning) {
      out.warn(`Reason: ${summary.warning}`);
    }
    out.warn(`App client ID: ${chalk.cyan(clientId)}`);
    const code = summary.warning?.includes('502') || summary.warning?.includes('5xx')
      ? ErrorCode.E243
      : ErrorCode.E242;
    printGuidance(code);
    process.exit(1);
  }

  out.success(
    summary.added
      ? 'Workspace data access authorization complete: the app was added to the workspace allowlist.'
      : 'Workspace data access authorization complete: the app was already on the workspace allowlist.',
  );
}

async function readObjectTypeSlugsFromSchema(schemaPath: string): Promise<string[]> {
  const raw = await readFile(schemaPath, 'utf-8');
  const schemaExport = JSON.parse(raw) as unknown;
  const slugs = extractObjectTypesForPassiveBundle(schemaExport)
    .map((objectType) => {
      const slug = objectType.slug;
      if (typeof slug === 'string' && slug.trim()) {
        return slug.trim();
      }
      const name = objectType.name;
      return typeof name === 'string' && name.trim() ? name.trim() : null;
    })
    .filter((slug): slug is string => Boolean(slug));

  if (slugs.length === 0) {
    throw new Error('Schema export did not contain any published object type slugs.');
  }

  return Array.from(new Set(slugs)).sort();
}

// ─── eai provision storage ───────────────────────────────────────────────

provisionCommand
  .command('storage')
  .description('Provision storage for the active workspace')
  .option('--tenant-id <id>', 'Provision storage for a specific workspace')
  .option('--backend <backend>', 'postgresql|mongodb|documentdb|blob|search|all', 'all')
  .option('--dry-run', 'Plan actions without applying changes', false)
  .option('--rebuild-search', 'Request search projection rebuild after provisioning', false)
  .option('--format <format>', 'Output format (text|json)', 'text')
  .option('--json', 'Output raw JSON (deprecated, use --format json)', false)
  .action(async (options) => {
    const root = await findProjectRoot();
    if (!root) {
      exitWithError(ErrorCode.E001);
    }

    let publicApiUrl = await resolvePublicApiUrl(root);
    let tenantId: string = options.tenantId;

    try {
      const context = await resolveActiveTenantContext({
        projectRoot: root,
        publicApiUrl,
        tenantId,
        interactive: !tenantId,
        forceRefresh: Boolean(tenantId),
      });
      tenantId = context.activeTenant.id;
      publicApiUrl = context.publicApiUrl;
    } catch (err) {
      out.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }

    const client = new PlatformAPIClient(publicApiUrl, tenantId);
    const jsonOutput = options.json || options.format === 'json';
    if (!jsonOutput) {
      out.info(`${options.dryRun ? 'Planning' : 'Provisioning'} storage for workspace ${tenantId}...`);
    }

    const response = await client.provisionStorage({
      backend: options.backend,
      dryRun: Boolean(options.dryRun),
      rebuildSearch: Boolean(options.rebuildSearch),
    });

    if (!response.ok) {
      out.error(await formatProvisionResponseError(response));
      process.exit(1);
    }

    const payload = await response.json() as {
      tenantId: string;
      dryRun: boolean;
      results: Array<{
        objectType: string;
        backend: string;
        status: string;
        actions?: string[];
      }>;
    };

    if (jsonOutput) {
      out.json(payload);
      return;
    }

    out.success(options.dryRun ? 'Storage plan complete' : 'Storage provisioning complete');
    for (const result of payload.results) {
      out.info(`${chalk.cyan(result.objectType)} ${chalk.dim(result.backend)} ${result.status}`);
      for (const action of result.actions || []) {
        out.dim(`  ${action}`);
      }
    }
  });

// ─── eai provision resourceapi-bundle ────────────────────────────────────

provisionCommand
  .command('resourceapi-bundle')
  .description('Prepare a customer-hosted storage schema bundle')
  .option('--schema <file>', 'Object-types export JSON for local bundle generation')
  .option('--tenant-id <id>', 'Workspace ID the bundle is scoped to')
  .option('--install-id <id>', 'Customer storage install registry ID')
  .option('--apply', 'Ask PublicAPI to push the signed bundle to the customer storage install', false)
  .option('--dry-run', 'Plan schema application without applying customer storage changes', false)
  .option('--backend <backend>', 'postgresql|mongodb|documentdb|blob|search|all', 'all')
  .option('--rebuild-search', 'Request search projection rebuild after schema sync', false)
  .option('--product <key>', 'Product/app key this bundle enables')
  .option('--schema-version <version>', 'Workspace schema version to stamp into metadata', '1')
  .option('--out <file>', 'Write bundle JSON to this file')
  .option('--format <format>', 'Output format (text|json)', 'text')
  .option('--json', 'Output raw JSON (deprecated, use --format json)', false)
  .addHelpText('after', `
Examples:
  $ eai provision resourceapi-bundle --schema object-types.json --tenant-id <tenantId> --install-id <installId> --out resourceapi-bundle.json
  $ eai provision resourceapi-bundle --tenant-id <tenantId> --install-id <installId> --apply
  $ eai provision resourceapi-bundle --schema object-types.json --tenant-id <tenantId> --install-id <installId> --product daisy-assist --format json

Notes:
  - Without --schema, PublicAPI reads the platform schema source of truth, signs the bundle, and can push it.
  - Local --schema mode without --apply is for offline inspection only and does not own provisioning policy.
  - With --schema --apply, the command still calls PublicAPI v4 and sends only the selected object type slugs.
  `)
  .action(async (options) => {
    const jsonOutput = options.json || options.format === 'json';
    const schemaPath = String(options.schema || '').trim();

    if (!schemaPath || options.apply) {
      const root = await findProjectRoot();
      if (!root) {
        exitWithError(ErrorCode.E001);
      }
      let publicApiUrl = await resolvePublicApiUrl(root);
      let tenantId: string = options.tenantId;
      try {
        const context = await resolveActiveTenantContext({
          projectRoot: root,
          publicApiUrl,
          tenantId,
          interactive: !tenantId,
          forceRefresh: Boolean(tenantId),
        });
        tenantId = context.activeTenant.id;
        publicApiUrl = context.publicApiUrl;
      } catch (err) {
        out.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }

      const token = await getAccessToken();
      if (!token) {
        out.error('Not logged in. Run `eai login` before calling PublicAPI-backed provisioning.');
        process.exit(1);
      }

      const objectTypes = schemaPath ? await readObjectTypeSlugsFromSchema(schemaPath) : undefined;
      const body: Record<string, unknown> = {
        installId: options.installId,
        productKey: options.product,
        schemaVersion: options.schemaVersion,
        apply: Boolean(options.apply),
        dryRun: Boolean(options.dryRun),
        backend: options.backend,
        rebuildSearch: Boolean(options.rebuildSearch),
      };
      if (objectTypes) {
        body.objectTypes = objectTypes;
      }

      const response = await fetch(
        `${publicApiUrl}/v4/platform/tenants/${encodeURIComponent(tenantId)}/resourceapi/passive-bundle`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
      );
      if (!response.ok) {
        out.error(await formatJsonResponseError(response, 'storage schema bundle provisioning'));
        process.exit(1);
      }

      const payload = await response.json() as {
        tenantId: string;
        installId: string;
        objectTypeCount: number;
        storageBackends: string[];
        bundle: Record<string, unknown>;
        applyResult?: Record<string, unknown> | null;
      };

      if (options.out) {
        await writeFile(options.out, `${JSON.stringify(payload.bundle, null, 2)}\n`, 'utf-8');
      }

      if (jsonOutput) {
        out.json(payload);
        return;
      }

      if (options.apply) {
        out.success('Storage schema bundle applied through PublicAPI');
      } else if (options.out) {
        out.success(`Storage schema bundle written to ${chalk.cyan(options.out)}`);
      } else {
        out.success('Storage schema bundle prepared through PublicAPI');
      }
      out.info(`Workspace: ${chalk.cyan(payload.tenantId)}`);
      out.info(`Install: ${chalk.dim(payload.installId)}`);
      out.info(`Object Types: ${payload.objectTypeCount}`);
      out.info(`Storage Backends: ${payload.storageBackends.join(', ')}`);
      return;
    }

    if (!schemaPath || !options.tenantId || !options.installId) {
      out.error('--schema, --tenant-id (workspace ID), and --install-id are required for local bundle generation.');
      out.info('Omit --schema to let PublicAPI build the bundle from the platform schema source of truth.');
      process.exit(1);
    }

    const raw = await readFile(schemaPath, 'utf-8');
    const schemaExport = JSON.parse(raw) as unknown;
    const bundle = buildPassiveResourceApiBundle(schemaExport, {
      tenantId: options.tenantId,
      installId: options.installId,
      productKey: options.product,
      schemaVersion: options.schemaVersion,
      source: schemaPath,
    });

    if (options.out) {
      await writeFile(options.out, `${JSON.stringify(bundle, null, 2)}\n`, 'utf-8');
    }

    if (jsonOutput) {
      out.json(bundle);
      return;
    }

    if (options.out) {
      out.success(`Storage schema bundle written to ${chalk.cyan(options.out)}`);
    } else {
      out.info(JSON.stringify(bundle, null, 2));
    }
    out.info(`Workspace: ${chalk.cyan(bundle.tenantId)}`);
    out.info(`Install: ${chalk.dim(bundle.installId)}`);
    out.info(`Object Types: ${bundle.objectTypes.length}`);
    out.info(`Storage Backends: ${bundle.storageBackends.join(', ')}`);
  });
