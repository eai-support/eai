/**
 * Platform API client for CLI — wraps PublicAPI calls with auth.
 *
 * Unlike the Platform SDK (which goes through the BFF proxy),
 * the CLI calls PublicAPI directly with a Bearer token from browser-based
 * authorization code flow with PKCE.
 */

import { getAccessToken } from './auth.js';
import { recordQaTransportResponse } from './cli-qa-transport.js';
import { explainCreditsExhausted } from './credits-exhausted.js';
import {
  isManagedDeploymentIdentifier,
  isManagedScopeIdentifier,
} from './eai-managed-identifiers.js';
import { requireManagedPublicApiUrl } from './managed-public-api.js';
import { captureProfileConfig, getActiveProfile, getProfileCaptureGeneration } from './profile.js';
import { toObjectTypeSlug } from './utils.js';
import { isCanonicalObjectTypeSlug } from './object-type-identifiers.js';
import { safePlatformDiagnostics, type SafeRotationFailure } from './platform-diagnostics.js';
import type { ContentUnderstandingManifest } from './content-understanding-manifest.js';

export type PlatformMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
/** Sanitized authority from the exact bearer and gateway used by an opted-in init request. */
export interface InitRequestAuthority {
  publicApiUrl: string;
  actorId: string;
}
/** Captures sanitized exact-request identity once; the bearer secret never enters receipt evidence. */
export type InitRequestAuthorityObserver = (authority: InitRequestAuthority) => void;
type ResourceWhere = Record<string, unknown>;

const PUBLIC_AI_PATH = '/v4/ai';
const PUBLIC_DATA_DOCUMENTS_PATH = '/v4/data/documents';
const PUBLIC_DATA_KNOWLEDGE_BASE_PATH = '/v4/data/knowledge-base';
const PUBLIC_DATA_RESOURCES_PATH = '/v4/data/resources';
const PUBLIC_GEO_PATH = '/v4/geo';
const PUBLIC_IDENTITY_PATH = '/v4/identity';
const PUBLIC_INTEGRATIONS_PATH = '/v4/integrations';
const PUBLIC_PLATFORM_PATH = '/v4/platform';
const PUBLIC_REALTIME_PATH = '/v4/realtime';
const PUBLIC_VERTICALS_DAISY_PATH = '/v4/verticals/daisy';
const PUBLIC_WEBHOOKS_PATH = '/v4/webhooks';
const PUBLIC_WORKFLOWS_PATH = '/v4/workflows';
export const PUBLIC_API_REACHABILITY_PATH = `${PUBLIC_DATA_RESOURCES_PATH}/health`;
export const MANAGED_PUBLIC_REQUEST_TIMEOUT_MS = 30_000;
export const MANAGED_SOURCE_UPLOAD_TIMEOUT_MS = 180_000;
// The first runtime setup for a workspace registers its sign-in app; hosted Test took about 60 seconds.
export const MANAGED_RUNTIME_SETUP_TIMEOUT_MS = 180_000;
export const INIT_APP_CREATE_REQUEST_TIMEOUT_MS = 90_000;
const managedResponseSignals = new WeakMap<Response, AbortSignal>();
const managedTimeoutReasons = new WeakSet<object>();
/** Safe scope captured at dispatch and bound to that exact returned response. */
export interface PublicRequestObservation {
  readonly publicApiUrl: string;
  readonly tenantId: string | null;
  readonly proofKind: 'transport-response';
}
const publicResponseRequests = new WeakMap<Response, Readonly<PublicRequestObservation> | null>();

/** Backend-provided request assertions cannot override the actual transport scope. */
export function withPublicRequestObservation<T extends Record<string, unknown>>(
  payload: T,
  response: Response,
): Omit<T, 'request'> & { request: Readonly<PublicRequestObservation> } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Resource mutation response must be a JSON object.');
  }
  const request = publicResponseRequests.get(response);
  if (!request) throw new Error('Resource mutation response lacks an exact unredirected PublicAPI transport observation.');
  return { ...payload, request };
}

/** Distinguish this client's issued deadline from unrelated provider/caller aborts. */
export function isManagedPublicRequestTimeout(error: unknown): boolean {
  return typeof error === 'object' && error !== null && managedTimeoutReasons.has(error);
}

/** Bound the managed caller while retaining the issued signal's exact abort reason. */
export async function awaitManagedRequestDeadline<T>(signal: AbortSignal, result: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener('abort', abort);
    const abort = (): void => { cleanup(); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    // Own both outcomes of the already-started request, including an expired signal at entry.
    void result.then(
      value => { cleanup(); resolve(value); },
      (error: unknown) => { cleanup(); reject(error); },
    );
    if (signal.aborted) abort();
  });
}

/** Native body reads may expose AbortError; retain the actual managed timeout reason. */
export async function readManagedPublicResponseText(response: Response): Promise<string> {
  const signal = managedResponseSignals.get(response);
  try {
    return signal ? await awaitManagedRequestDeadline(signal, response.text()) : await response.text();
  } catch (error) {
    if (signal?.aborted && isManagedPublicRequestTimeout(signal.reason)) throw signal.reason;
    throw error;
  }
}

/**
 * Stream-limit a managed response body to `maxBytes` UTF-8 bytes before buffering;
 * cancels and returns `undefined` on overflow while retaining the managed timeout reason.
 */
export async function readManagedPublicResponseTextBounded(
  response: Response,
  maxBytes: number,
): Promise<string | undefined> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('Managed response byte limit must be a non-negative safe integer.');
  }
  const signal = managedResponseSignals.get(response);
  const readBounded = async (): Promise<string | undefined> => {
    const declaredLength = response.headers.get('content-length');
    if (declaredLength !== null && declaredLength.trim() !== '') {
      const parsedLength = Number(declaredLength);
      if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        return undefined;
      }
    }
    if (!response.body) {
      const text = await response.text();
      return Buffer.byteLength(text, 'utf8') <= maxBytes ? text : undefined;
    }
    const reader = response.body.getReader();
    const cancelOnAbort = (): void => {
      void reader.cancel(signal?.reason).catch(() => undefined);
    };
    signal?.addEventListener('abort', cancelOnAbort, { once: true });
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let overflowed = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          overflowed = true;
          await reader.cancel().catch(() => undefined);
          return undefined;
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks, totalBytes).toString('utf8');
    } finally {
      signal?.removeEventListener('abort', cancelOnAbort);
      if (!overflowed) {
        try { reader.releaseLock(); } catch { /* already released or cancelled */ }
      }
    }
  };
  try {
    return signal ? await awaitManagedRequestDeadline(signal, readBounded()) : await readBounded();
  } catch (error) {
    if (signal?.aborted && isManagedPublicRequestTimeout(signal.reason)) throw signal.reason;
    throw error;
  }
}

export function probePublicApiReachability(baseUrl: string, timeoutMs: number): Promise<Response> {
  const authorized = captureProfileConfig(getActiveProfile())?.managedDeploymentApiUrl !== undefined;
  const endpoint = authorized ? requireManagedPublicApiUrl(baseUrl) : baseUrl;
  return fetch(`${endpoint}${PUBLIC_API_REACHABILITY_PATH}`, {
    signal: AbortSignal.timeout(timeoutMs),
    ...(authorized ? { redirect: 'error' as const } : {}),
  });
}

/** Stable public error code for index apply, rejected before authentication or network dispatch. */
export const RESOURCE_INDEX_APPLY_UNSUPPORTED_CODE = 'RESOURCE_INDEX_APPLY_UNSUPPORTED';
/** Product guidance for unsupported index application and the available read-only planning command. */
export const RESOURCE_INDEX_APPLY_UNSUPPORTED_MESSAGE =
  'Resource index apply is unavailable through PublicAPI. Use eai resources indexes-plan --object-type <slug...> to preview changes. Applying changes requires a supported platform operator workflow.';

/** Require a bounded exact published selection; never derive or rename stored slugs. */
export function validateResourceIndexObjectTypes(objectTypes: unknown): string[] {
  if (!Array.isArray(objectTypes) || objectTypes.length < 1 || objectTypes.length > 1000) {
    throw new Error('Index planning requires 1 to 1,000 explicit published Object Type slugs (--object-type <slug...>).');
  }
  if (objectTypes.some(item => typeof item !== 'string' || item.length > 255
    || item !== item.trim() || !isCanonicalObjectTypeSlug(item))) {
    throw new Error('Index planning accepts only exact non-reserved lowercase kebab-case Object Type slugs of 1 to 255 characters.');
  }
  return [...objectTypes] as string[];
}

const PUBLIC_API_V4_PATH_PREFIXES = [
  PUBLIC_AI_PATH,
  PUBLIC_DATA_DOCUMENTS_PATH,
  PUBLIC_DATA_RESOURCES_PATH,
  PUBLIC_GEO_PATH,
  PUBLIC_IDENTITY_PATH,
  PUBLIC_INTEGRATIONS_PATH,
  PUBLIC_PLATFORM_PATH,
  PUBLIC_REALTIME_PATH,
  PUBLIC_VERTICALS_DAISY_PATH,
  PUBLIC_WEBHOOKS_PATH,
  PUBLIC_WORKFLOWS_PATH,
] as const;

export interface PublicApiRequestOptions {
  method?: PlatformMethod;
  body?: unknown;
  params?: Record<string, unknown>;
}

/** Resolve file media types for resource and document uploads; never accept header parameters or newlines. */
export function resolveUploadContentType(filePath: string, contentType?: string): string {
  if (contentType !== undefined) {
    if (contentType.length > 255 || !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(contentType)) {
      throw new Error('Content type must be a MIME type such as application/pdf, without parameters.');
    }
    return contentType;
  }
  const extension = filePath.toLowerCase().slice(filePath.lastIndexOf('.'));
  const contentTypes: Record<string, string> = {
    '.csv': 'text/csv',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.gif': 'image/gif',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.json': 'application/json',
    '.md': 'text/markdown',
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.txt': 'text/plain',
    '.webp': 'image/webp',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.xml': 'application/xml',
  };
  return contentTypes[extension] ?? 'application/octet-stream';
}

/**
 * Caller-selected workflow or existing project. Runtime input stays stringly
 * typed until validation so unsupported storage targets are rejected clearly.
 * The server, not the caller, resolves and authorizes storage mappings.
 */
export interface DocumentUploadContext {
  storageTarget?: string;
  businessRequestId?: string;
  planningApplicationId?: string;
  verticalKey?: string;
  workflowKey?: string;
}

/** Validate explicit Curate context before reading file bytes; throws on absent or incomplete context. */
export function validateDocumentUploadContext(context: DocumentUploadContext): boolean {
  const fields = [context.storageTarget, context.businessRequestId, context.planningApplicationId,
    context.verticalKey, context.workflowKey];
  const contextual = fields.some((value) => value !== undefined);
  if (!contextual) {
    throw new Error('Legacy document uploads are deprecated. Supply --vertical-key and --workflow-key for a configured document lifecycle, or --business-request-id or --planning-application-id for an existing authorized Curate project.');
  }
  if (fields.some((value) => value !== undefined && (typeof value !== 'string' || !value.trim()))) {
    throw new Error('Document upload context fields must not be empty.');
  }
  if (context.storageTarget !== undefined && context.storageTarget !== 'resourceapi') {
    throw new Error('Contextual uploads support only resourceapi storage.');
  }
  if (Boolean(context.verticalKey) !== Boolean(context.workflowKey)) {
    throw new Error('Supply --vertical-key and --workflow-key together.');
  }
  if (!context.businessRequestId && !context.planningApplicationId && !context.verticalKey) {
    throw new Error('Curate document uploads require a configured app/workflow or an existing authorized project.');
  }
  return true;
}

export interface ChildTenantBootstrapRequest {
  userOid: string;
  userEmail?: string;
}

export interface TenantMemberInviteRequest {
  email: string;
  role?: string;
  roleDefinitionId?: string;
  firstName?: string;
  lastName?: string;
  message?: string;
  redirectUri?: string;
}

export interface TenantMemberListOptions {
  page?: number;
  limit?: number;
  sort?: string;
  search?: string;
}

export interface TenantMemberRoleUpdateRequest {
  role?: string;
  roleDefinitionId?: string;
}

export type TenantUsecase = 'council' | 'retail' | 'healthcare' | 'finance' | 'manufacturing' | 'generic';
export type TenantHomeRegion = 'au' | 'ca' | 'eu';

export interface ChildTenantBootstrapResult {
  parentTenantId: string;
  childTenantId: string;
  userOid: string;
  membershipCreated: boolean;
  adminAssigned: boolean;
  usable: boolean;
  status: 'bootstrapped' | 'already-usable';
  reason?: string | null;
}

export interface TenantAppCreateRequest {
  appDisplayName: string;
  verticalKey: string;
  parentTenantId?: string;
  childTenantDisplayName?: string;
  childTenantSlug?: string;
  templateKey?: string;
  source?: string;
  appUrl?: string;
  usecase?: TenantUsecase;
  industry?: string;
  homeRegion?: TenantHomeRegion;
}

export interface SourceUnknownSchemaProvenance {
  templateVersion: string;
  baseTemplateSha?: string;
  approvedSourceSha?: string;
  approvedReleaseId?: string;
  schemaDigest: string;
  validatorDigest: string;
}

/**
 * Existing repository binding for tenant apps whose source is not owned by the
 * generated-source export pipeline.
 */
export interface SourceUnknownAppRegistrationRequest {
  repoOwner: string;
  repoName: string;
  repoUrl?: string;
  defaultBranch?: string;
  workflowPath?: string;
  ref?: string;
  commitSha?: string;
  configPath?: string;
  runtimePath?: string;
  sourceMode?: 'source-unknown';
  installationId?: number;
  githubLinkSessionId?: string;
  targetTenantId?: string;
  adoptionMode?: 'connect-existing' | 'adopted-observed';
  schemaProvenance?: SourceUnknownSchemaProvenance;
  observedDeployment?: {
    environment: string;
    activeUrl: string;
    status: 'adopted_observed';
    observedAt: string;
    deploymentId?: string;
    imageDigest?: string;
    configHash?: string;
  };
  validationSummary?: Record<string, unknown>;
}

/** Immutable source binding used to issue a server-owned workflow operation. */
export interface SourceUnknownWorkflowSetupRequest {
  environment?: string;
  workflowPath?: string;
  ref?: string;
  commitSha?: string;
  configHash?: string;
  targetTenantId?: string;
  deployOnSuccess?: boolean;
  localE2eTunnel?: boolean;
  githubLinkSessionId?: string;
  handoverIntent?: 'no-code-to-cli';
}

/** Collector-produced build proof; GitHub OIDC supplies authority at the server. */
export interface SourceUnknownWorkflowEvidenceRequest {
  operationId: string;
  nonce: string;
  sourceMode?: 'source-unknown' | 'eai-cli-generated';
  targetTenantId?: string;
  environment?: string;
  workflowPath: string;
  workflowBlobSha: string;
  collectorDigest: string;
  ref: string;
  commitSha: string;
  configHash: string;
  artifactDigest: string;
  imageArtifact: {
    id: string | number;
    name: 'eai-generated-app-image';
    archiveDigest: string;
  };
  imageDigest: string;
  schemaProvenance: SourceUnknownSchemaProvenance;
  workflowRun: { id: string | number; attempt: string | number; workflow?: string; job?: string };
  validationSummary: { status: 'passed' };
}

export interface SourceUnknownDeploymentRequest {
  operationId: string;
  targetTenantId?: string;
  environment?: string;
  repoOwner?: string;
  repoName?: string;
  workflowPath?: string;
  ref?: string;
  commitSha?: string;
  workflowRunId?: string;
  configHash?: string;
  artifactDigest?: string;
  imageDigest?: string;
  deploymentTarget?: Record<string, unknown>;
  validationSummary?: Record<string, unknown>;
}

/** Browser OAuth proof is scoped to the authenticated EAI actor, app and runtime intent. */
export interface CliManagedGithubLinkRequest {
  schemaVersion: 'eai.cli_managed_github_link.v1';
  targetTenantId: string;
  environment: 'preview' | 'dev' | 'test' | 'prod';
  idempotencyKey: string;
}

/** A GitHub login or matching email alone is not a verified actor association. */
export interface CliManagedGithubLinkSession {
  schemaVersion: 'eai.cli_managed_github_link_session.v1';
  sessionId: string;
  status: 'pending' | 'verified' | 'expired' | 'failed';
  tenantId: string;
  appKey: string;
  targetTenantId: string;
  environment: string;
  actorId: string;
  expiresAt: string;
  browserUrl: string;
  verifiedGithubUser?: { id: number; login: string; proofId: string; actorId: string };
}

/** The server selects the managed repository; no client GitHub credential or destination is accepted. */
export interface CliManagedSourcePreparationRequest {
  schemaVersion: 'eai.cli_managed_source_preparation.v1';
  bundleSchemaVersion?: 'eai.cli_managed_source_bundle.v1' | 'eai.cli_managed_source_bundle.v2';
  repairReview?: true;
  templateCommitSha: string;
  bundleSha256: string;
  configHash: string;
  fileCount: number;
  totalBytes: number;
  idempotencyKey: string;
  githubLinkSessionId: string;
  targetTenantId: string;
  environment: 'preview' | 'dev' | 'test' | 'prod';
}

/** Explicit customer consent after merge; never a claim of GitHub APPROVED review. */
export interface CliCustomerCommitRequest {
  schemaVersion: 'eai.cli_customer_commit_request.v1';
  targetTenantId: string;
  environment: 'preview' | 'dev' | 'test' | 'prod';
  githubLinkSessionId: string;
  idempotencyKey: string;
  predecessor: { operationId: string; integrityHash: string; mergedCommitSha: string };
  pullRequestNumber: number;
  expectedMergedCommitSha: string;
  customerAuthorization: { kind: 'authenticated-exact-commit'; pullRequestNumber: number; mergedCommitSha: string };
}

/** Request to close a deploying operation whose post-merge deployment workflow failed. */
export interface CliManagedDeploymentWorkflowFailureRequest {
  schemaVersion: 'eai.cli_managed_deployment_workflow_failure_request.v1';
  targetTenantId: string;
  environment: 'preview' | 'dev' | 'test' | 'prod';
  githubLinkSessionId: string;
  workflowRunId?: number;
}

/** Exact source operation; callers must not substitute the latest deployment. */
export interface SourceUnknownOperationResponse {
  tenantId: string;
  targetTenantId?: string;
  appKey: string;
  operationId: string;
  environment?: string;
  configHash?: string;
  status: string;
  requiresTenantInfra?: boolean;
  deploymentId?: string;
  activeUrl?: string;
  latestPointerVersion?: number;
  expectedLatestVersion?: number;
  runtimeIdentity?: {
    clientId?: string;
    principalId?: string;
  };
  setup: Record<string, unknown>;
  evidence?: Record<string, unknown> | null;
  deploymentRequest?: Record<string, unknown> | null;
  history?: Array<Record<string, unknown>>;
}

export interface ManagedDeploymentSourceRevision {
  operationId: string;
  sourceOperationId?: string;
  sourceMode: 'source-unknown' | 'eai-cli-generated';
  appScopeTenantId: string;
  targetTenantId: string;
  repoOwner: string;
  repoName: string;
  repositoryId: string | number;
  installationId: string | number;
  branchRef: string;
  workflowPath: string;
  workflowHeadBranch: string;
  sourceCommitSha: string;
  reviewHeadSha?: string;
  commitSha: string;
  workflowRunId: string | number;
  workflowBlobSha: string;
  collectorDigest: string;
  configHash: string;
  artifactDigest: string;
  imageArtifact: {
    id: string | number;
    name: string;
    archiveDigest: string;
  };
  imageDigest: string;
}

/** Unified exact-operation projection used by status and operation-bound deploy doctor. */
export type ManagedDeploymentOperationResponse = Omit<SourceUnknownOperationResponse, 'tenantId'> & {
  sourceMode: 'source-unknown' | 'eai-cli-generated';
  sourceStatus: string;
  appScopeTenantId: string;
  environment: string;
  configHash: string;
  actorId?: string;
  source?: Record<string, unknown>;
  sourceRevision: ManagedDeploymentSourceRevision;
  deployment: {
    deploymentId: string;
    status: string;
    [key: string]: unknown;
  };
  doctor: {
    deploymentId: string;
    status: string;
    ready: boolean;
    scope: {
      tenantId: string;
      appKey: string;
      environment: string;
    };
    [key: string]: unknown;
  };
};

export interface CapabilityEvaluationRequest {
  tenantId: string;
  targetCapability: 'child-tenants' | 'ai-chat' | 'documents' | 'auth-b2b' | 'auth-dual';
  requestedOperation?: 'create' | 'enable' | 'configure' | 'inspect';
}

export interface CapabilityDecision {
  outcome: 'allow' | 'deny' | 'upgrade-required';
  reasonCode: string;
  reasonMessage: string;
  upgradeUrl?: string | null;
}

export type RuntimeWorkflowStatus =
  | 'available'
  | 'not_ready'
  | 'blocked'
  | 'operator_required'
  | 'paid_upgrade_required'
  | 'rate_limited'
  | 'upgrade_required'
  | 'unsupported';

export interface RuntimeWorkflowStatusResult {
  workflowKey: string;
  tenantId: string | null;
  status: RuntimeWorkflowStatus;
  reasonCode: string;
  reasonMessage: string;
  runtimeWorkflowRef: string | null;
  nextAction: string | null;
  checkedAt?: string | null;
}

export interface RuntimeWorkflowRequestResult {
  requestId: string;
  workflowKey: string;
  tenantId: string;
  status: RuntimeWorkflowStatus;
  reasonCode: string;
  reasonMessage: string;
  runtimeWorkflowRef: string | null;
  nextAction: string | null;
}

export interface BuilderReadinessCheck {
  key: string;
  status: RuntimeWorkflowStatus;
  reasonCode: string;
  reasonMessage: string;
  nextAction: string | null;
}

export interface BuilderReadinessResult {
  tenantId: string;
  status: RuntimeWorkflowStatus;
  checks: BuilderReadinessCheck[];
  checkedAt?: string | null;
}

export interface RotateEntraSecretResult {
  appName: string | null;
  clientId: string;
  clientSecret: string;
  tenantId: string;
  expiresAt: string | null;
  credentialKeyId?: string;
  localSignin?: LocalSigninReceipt;
}

/** Current native enrollment authority; names and client IDs never replace these pins. */
export interface LocalSigninBinding {
  runtimeTenantId: string;
  enrollmentOwnerTenantId: string;
  enrollmentId: string;
  appKey: string;
}

/** A credential key is returned only after the native durable credential-issued acknowledgement. */
export interface LocalSigninReceipt {
  registrationId: string;
  version: number;
  stage: 'ready' | 'credential-issued' | 'blocked';
  credentialKeyId?: string;
  providerOperation?: 'credential-issue' | 'credential-reissue';
  failureCode?: 'APP_IDENTITY_PROVIDER_REJECTED';
}

export interface ProvisionEntraAppResult {
  appName: string | null;
  clientId: string;
  clientSecret: string | null;
  existing: boolean;
  scopes: string[];
  redirectUris: string[];
  environment: string | null;
  tenantId: string | null;
  tenantAuthorization: TenantAuthorizationSummary | null;
  signinCompleteness: SigninCompletenessSummary | null;
  objectId?: string;
  localSignin?: LocalSigninReceipt;
  /** Present only when the platform reports which sign-in page the app is on. */
  companySignIn?: boolean;
}

/** Which sign-in page the app is on, from the platform's answer, never from the request alone. */
export function describeSigninPage(requested: boolean, result: Pick<ProvisionEntraAppResult, 'companySignIn'>): { warn: boolean; text: string } {
  if (result.companySignIn === true) return { warn: false, text: 'Sign-in page: company sign-in (people use their organisation\'s Microsoft sign-in)' };
  if (requested) return { warn: true, text: 'The platform did not confirm company sign-in, so the app may still use the standard EAI sign-in page. Retry with `eai provision entra --company-sign-in`.' };
  return { warn: false, text: 'Sign-in page: standard EAI sign-in' };
}

/** Hosted deployments read the setting from the app repository's GitHub variables, which the CLI does not write. */
export function hostedSigninSettingHint(companySignIn: boolean): string {
  return `Hosted deployments read this from the app repository's GitHub variables; set it there too: gh variable set EAI_COMPANY_SIGN_IN_ENABLED --body ${companySignIn} --repo <owner>/<repo>`;
}

const CREDENTIAL_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function localSigninReceipt(value: unknown): LocalSigninReceipt | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const receipt = value as Record<string, unknown>;
  if (typeof receipt.registrationId !== 'string' || !CREDENTIAL_UUID.test(receipt.registrationId)
    || !Number.isSafeInteger(receipt.version) || Number(receipt.version) < 1
    || typeof receipt.stage !== 'string' || !['ready', 'credential-issued', 'blocked'].includes(receipt.stage)
    || Object.keys(receipt).some(key => !['registrationId', 'version', 'stage', 'credentialKeyId', 'providerOperation', 'failureCode'].includes(key))
    || (receipt.stage !== 'blocked' && receipt.failureCode !== undefined)
    || (receipt.stage === 'ready' && receipt.providerOperation !== undefined && receipt.providerOperation !== 'signin-configure')
    || (receipt.stage === 'credential-issued' && receipt.providerOperation !== undefined
      && receipt.providerOperation !== 'credential-issue' && receipt.providerOperation !== 'credential-reissue')
    || (receipt.credentialKeyId !== undefined && (typeof receipt.credentialKeyId !== 'string' || !CREDENTIAL_UUID.test(receipt.credentialKeyId)))
    || (receipt.stage === 'credential-issued' && receipt.credentialKeyId === undefined)
    || (receipt.stage === 'blocked' && (receipt.failureCode !== 'APP_IDENTITY_PROVIDER_REJECTED'
      || (receipt.providerOperation !== 'credential-issue' && receipt.providerOperation !== 'credential-reissue')
      || (receipt.providerOperation === 'credential-issue' && receipt.credentialKeyId !== undefined)
      || (receipt.providerOperation === 'credential-reissue' && receipt.credentialKeyId === undefined)))) return undefined;
  return { registrationId: receipt.registrationId, version: Number(receipt.version),
    stage: receipt.stage as LocalSigninReceipt['stage'],
    ...(typeof receipt.credentialKeyId === 'string' ? { credentialKeyId: receipt.credentialKeyId } : {}),
    ...(receipt.stage === 'blocked' ? { providerOperation: receipt.providerOperation as LocalSigninReceipt['providerOperation'],
      failureCode: 'APP_IDENTITY_PROVIDER_REJECTED' as const } : {}) };
}

function assertLocalSigninBinding(binding: LocalSigninBinding, tenantId: string, appName?: string): void {
  if (!binding || Object.keys(binding).length !== 4
    || ![binding.runtimeTenantId, binding.enrollmentOwnerTenantId, binding.enrollmentId, binding.appKey].every(isManagedScopeIdentifier)
    || binding.runtimeTenantId !== tenantId || binding.appKey !== appName) {
    throw new Error('Local sign-in requires the exact current runtime, enrollment owner, enrollment and app binding.');
  }
}

export interface TenantDeauthorizationSummary {
  removed: boolean;
  alreadyAbsent: boolean;
}

export interface DeprovisionEntraAppResult {
  clientId: string;
  tenantId: string;
  tenantDeauthorization: TenantDeauthorizationSummary;
  appRegistrationFound: boolean;
  appRegistrationDeleted: boolean;
  appRegistrationAlreadyAbsent: boolean;
  appRegistrationAbsenceVerified: boolean;
}

/** Safe API error summary; validation and known child-create errors omit raw response bodies. */
export interface ParsedApiError {
  status: number;
  code?: string;
  field?: 'slug' | 'portalSlug' | 'homeRegion';
  message: string;
  bodyText?: string;
}

const PARENT_HOME_REGION_REPAIR_GUIDANCE =
  'The parent workspace has no home region for the child workspace to inherit. Ask a platform admin to repair the parent workspace home region.';

const CHILD_TENANT_ADMISSION_GUIDANCE: Record<string, {
  status: number;
  fields: readonly NonNullable<ParsedApiError['field']>[];
  message: string;
}> = {
  TENANT_SLUG_CONFLICT: {
    status: 409,
    fields: ['slug', 'portalSlug'],
    message: 'A child workspace with this slug already exists under this parent. Choose a different slug.',
  },
  CHILD_TENANT_MATCH_AMBIGUOUS: {
    status: 409,
    fields: [],
    message: 'More than one child workspace matches this request. Ask the platform team to repair the parent and child binding before retrying. No workspace identity was selected.',
  },
  TENANT_SLUG_INVALID: {
    status: 422,
    fields: ['slug'],
    message: 'Use a lowercase kebab-case workspace slug, beginning and ending with a letter or number.',
  },
  TENANT_PORTAL_SLUG_INVALID: {
    status: 422,
    fields: ['portalSlug'],
    message: 'Use a lowercase kebab-case portal slug, beginning and ending with a letter or number.',
  },
  HOME_REGION_REQUIRED: {
    status: 422,
    fields: ['homeRegion'],
    message: PARENT_HOME_REGION_REPAIR_GUIDANCE,
  },
  HOME_REGION_INVALID: {
    status: 422,
    fields: ['homeRegion'],
    message: 'The parent workspace home region is not supported for a child workspace. Ask a platform admin to repair the parent workspace home region.',
  },
  PARENT_HOME_REGION_REQUIRED: {
    status: 422,
    fields: ['homeRegion'],
    message: PARENT_HOME_REGION_REPAIR_GUIDANCE,
  },
  CHILD_HOME_REGION_REQUIRED: {
    status: 422,
    fields: ['homeRegion'],
    message: 'The existing child workspace has no supported home region. Ask a platform admin to repair the child workspace home region before reuse or recovery.',
  },
  CHILD_TENANT_REGION_MUST_MATCH_PARENT: {
    status: 409,
    fields: ['homeRegion'],
    message: "A child workspace inherits its parent workspace home region. Omit homeRegion, or send the parent's region.",
  },
};

/** Request context that lets callers opt in to response guidance specific to one operation. */
export interface ParseApiErrorContext {
  childTenantCreate?: boolean;
  appCreate?: boolean;
}

const CHILD_TENANT_CREATE_PATH = /^\/v4\/platform\/tenants\/[^/?#]+\/children\/?$/;
const PLATFORM_TENANT_CREATE_PATH = /^\/v4\/platform\/tenants\/?$/;

/** Child creates use the parent's children route, or the tenant route with a parent in the body. */
export function isChildTenantCreateRequest(method: string, path: string, body?: unknown): boolean {
  if (method.toUpperCase() !== 'POST') return false;
  const pathname = path.split(/[?#]/, 1)[0] ?? '';
  if (CHILD_TENANT_CREATE_PATH.test(pathname)) return true;
  if (!PLATFORM_TENANT_CREATE_PATH.test(pathname)) return false;
  const parent = body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>).parentTenant
    : undefined;
  return typeof parent === 'string' && parent.trim() !== '';
}

function childTenantAdmissionError(status: number, body: unknown): ParsedApiError | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;
  const detail = record.detail && typeof record.detail === 'object' && !Array.isArray(record.detail)
    ? record.detail as Record<string, unknown>
    : undefined;
  const envelope = typeof detail?.error === 'string' ? detail : record;
  const code = typeof envelope.error === 'string' ? envelope.error : undefined;
  const guidance = code && Object.hasOwn(CHILD_TENANT_ADMISSION_GUIDANCE, code) ? CHILD_TENANT_ADMISSION_GUIDANCE[code] : undefined;
  if (!guidance || guidance.status !== status) return undefined;
  const details = envelope.details && typeof envelope.details === 'object' && !Array.isArray(envelope.details)
    ? envelope.details as Record<string, unknown>
    : undefined;
  const rawField = envelope.field ?? details?.field ?? detail?.field;
  const field = guidance.fields.find((candidate) => candidate === rawField);

  // SECURITY: derive known admission guidance from codes; upstream text can echo rejected values.
  return {
    status,
    code,
    ...(field ? { field } : {}),
    message: code === 'TENANT_SLUG_CONFLICT' && field === 'portalSlug'
      ? 'This portal slug is already in use. Choose a different portal slug.'
      : guidance.message,
  };
}

interface ValidationFieldIssue {
  path?: unknown;
  code?: unknown;
}

const VALIDATION_PATH_SEGMENT = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const VALIDATION_CODE = /^[a-z][a-z0-9_.]{0,63}$/;
const CALLER_CONTROLLED_LOCATION_CODES = new Set(['extra_forbidden', 'invalid_key']);

function normalizeValidationCode(value: unknown): string {
  return typeof value === 'string' && VALIDATION_CODE.test(value) ? value : 'invalid';
}

function normalizeValidationPath(value: unknown, code: string): string | undefined {
  const rawParts = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split('.')
      : [];
  if (rawParts.length === 0) {
    return undefined;
  }

  const parts = rawParts.slice(0, 8).map((part) => {
    if (typeof part === 'number') {
      return '*';
    }
    if (part === '*' || part === '<field>') {
      return part;
    }
    return typeof part === 'string' && VALIDATION_PATH_SEGMENT.test(part)
      ? part
      : '<field>';
  });
  if (CALLER_CONTROLLED_LOCATION_CODES.has(code) && parts.length > 1) {
    parts[parts.length - 1] = '<field>';
  }
  return parts.join('.');
}

function formatValidationIssues(issues: ValidationFieldIssue[]): string | undefined {
  const messages = issues
    .map((issue) => {
      const code = normalizeValidationCode(issue.code);
      const path = normalizeValidationPath(issue.path, code);
      if (!path) {
        return null;
      }
      const guidance = code === 'missing'
        ? 'Field required'
        : code === 'extra_forbidden'
          ? 'Unexpected field'
          : 'Invalid value';
      return `${path}: ${guidance}`;
    })
    .filter((value): value is string => Boolean(value));
  return messages.length > 0 ? [...new Set(messages)].join('; ') : undefined;
}

export interface PlatformAPIRequestErrorOptions {
  operation: string;
  status: number;
  statusText: string;
  serverMessage?: string;
  serverCode?: string;
  requestId?: string;
  rawBody?: string;
  supportReference?: string;
  rotationFailure?: SafeRotationFailure;
  registrationId?: string;
}

function formatApiRequestErrorMessage(options: PlatformAPIRequestErrorOptions): string {
  return `${options.operation} failed`;
}

export class PlatformAPIRequestError extends Error {
  readonly operation: string;
  readonly status: number;
  readonly statusText: string;
  readonly serverMessage?: string;
  readonly serverCode?: string;
  readonly requestId?: string;
  readonly rawBody?: string;
  readonly supportReference?: string;
  readonly rotationFailure?: SafeRotationFailure;
  readonly registrationId?: string;

  constructor(options: PlatformAPIRequestErrorOptions) {
    super(formatApiRequestErrorMessage(options));
    this.name = 'PlatformAPIRequestError';
    this.operation = options.operation;
    this.status = options.status;
    this.statusText = options.statusText;
    this.serverMessage = options.serverMessage;
    this.serverCode = options.serverCode;
    this.requestId = options.requestId;
    this.rawBody = options.rawBody;
    this.supportReference = options.supportReference;
    this.rotationFailure = options.rotationFailure;
    this.registrationId = options.registrationId;
  }
}

/**
 * Best-effort extraction of server-provided diagnostic context from a failed
 * Response. Tolerates non-JSON bodies and FastAPI/Pydantic error envelopes
 * (``{detail: "..."}``, ``{detail: {message, code}}``, ``{errors: [...]}``).
 *
 * Always returns the raw text so ``--debug`` can show the full body, even
 * when no message field could be parsed.
 */
/**
 * Coerce a server-provided error field to a string. Platform responses
 * sometimes nest a structured object in message/error/detail/code despite the
 * declared string shape; returning a non-string here previously crashed
 * callers that assume a string (e.g. `.trim()`).
 */
function coerceServerMessage(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (value == null) {
    return undefined;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export async function extractServerErrorContext(res: Response): Promise<{
  serverMessage?: string;
  serverCode?: string;
  requestId?: string;
  rawBody: string;
}> {
  const requestId = res.headers.get('x-request-id') ?? res.headers.get('x-correlation-id') ?? undefined;
  const rawBody = await res.text().catch(() => '');
  if (!rawBody) {
    return { requestId, rawBody: '' };
  }

  try {
    const parsed = JSON.parse(rawBody) as {
      detail?: string | { message?: string; error?: string; code?: string };
      message?: string;
      error?: string;
      code?: string;
      errors?: { message?: string; code?: string }[];
    };
    let serverMessage: string | undefined;
    let serverCode: string | undefined;

    if (typeof parsed.detail === 'string') {
      serverMessage = parsed.detail;
    } else if (parsed.detail && typeof parsed.detail === 'object') {
      serverMessage = coerceServerMessage(parsed.detail.message ?? parsed.detail.error);
      serverCode = coerceServerMessage(parsed.detail.code);
    }
    if (!serverMessage) {
      serverMessage = coerceServerMessage(parsed.message ?? parsed.error);
    }
    if (!serverMessage && Array.isArray(parsed.errors) && parsed.errors[0]?.message) {
      serverMessage = coerceServerMessage(parsed.errors[0].message);
      serverCode = serverCode ?? coerceServerMessage(parsed.errors[0].code);
    }
    serverCode = serverCode ?? coerceServerMessage(parsed.code);

    return { serverMessage, serverCode, requestId, rawBody };
  } catch {
    return { requestId, rawBody };
  }
}

export function buildPayloadEqualsParams(
  filters: Record<string, string>,
  extras?: Record<string, unknown>,
): Record<string, unknown> {
  const params: Record<string, unknown> = { ...(extras || {}) };
  for (const [field, value] of Object.entries(filters)) {
    params[`where[${field}][equals]`] = value;
  }
  return params;
}

function appendParams(path: string, params?: Record<string, unknown>): string {
  if (!params || Object.keys(params).length === 0) {
    return path;
  }

  const searchParams = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined && item !== null) {
          searchParams.append(key, String(item));
        }
      }
      continue;
    }
    searchParams.set(key, String(value));
  }

  const qs = searchParams.toString();
  return qs ? `${path}?${qs}` : path;
}

function normalizePublicApiV4Path(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) {
    throw new Error('PublicAPI path is required.');
  }

  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (!normalized.startsWith('/v4/')) {
    throw new Error('Only PublicAPI V4 paths are supported. Start the path with /v4/.');
  }

  const knowledgeBasePath = normalized.split('?')[0];
  const mountedKnowledgeBasePath = !normalized.includes('#') && ['documents', 'reconcile', 'resolve', 'reindex', 'deindex', 'delete']
    .some(action => knowledgeBasePath === `${PUBLIC_DATA_KNOWLEDGE_BASE_PATH}/${action}`);
  const allowed = mountedKnowledgeBasePath || PUBLIC_API_V4_PATH_PREFIXES.some((prefix) => (
    normalized === prefix || normalized.startsWith(`${prefix}/`)
  ));
  if (!allowed) {
    throw new Error(`Unsupported PublicAPI V4 path: ${normalized}`);
  }

  return normalized;
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function encodeSafeResourcePathSegment(
  value: string,
  label: string,
  options?: { allowSlash?: boolean },
): string {
  if (!value || !value.trim() || value === '.' || value === '..' || value.includes('\\') || hasAsciiControlChar(value)) {
    throw new Error(`Invalid resource ${label}: must be a safe non-empty path segment`);
  }
  if (options?.allowSlash) {
    if (value.split('/').some((part) => part === '.' || part === '..')) {
      throw new Error(`Invalid resource ${label}: path traversal segments are not allowed`);
    }
  } else if (value.includes('/')) {
    throw new Error(`Invalid resource ${label}: must be a safe non-empty path segment`);
  }
  return encodeURIComponent(value);
}

/**
 * Extracts published validation locations or compatible FastAPI detail metadata
 * without returning rejected values or server-provided validation messages.
 * Child-create guidance applies only when the caller identifies that request.
 */
export async function parseApiError(
  response: Response,
  context: ParseApiErrorContext = {},
): Promise<ParsedApiError> {
  const bodyText = await readManagedPublicResponseText(response);
  const validationCode = response.status === 422 ? 'VALIDATION_ERROR' : undefined;
  const safeBodyText = validationCode ? {} : { bodyText };

  if (!bodyText) {
    return {
      status: response.status,
      code: validationCode,
      message: response.statusText || `HTTP ${response.status}`,
    };
  }

  try {
    const body = JSON.parse(bodyText) as {
      detail?: {
        error?: string;
        message?: string;
      } | Array<{
        loc?: Array<string | number>;
        msg?: string;
        type?: string;
      }> | string;
      error?: string;
      message?: string;
      details?: string | { message?: string };
      invalidFields?: ValidationFieldIssue[];
    };

    const admissionError = context.childTenantCreate || context.appCreate
      ? childTenantAdmissionError(response.status, body)
      : undefined;
    if (admissionError) return admissionError;

    const publishedValidationMessage = Array.isArray(body.invalidFields)
      ? formatValidationIssues(body.invalidFields)
      : undefined;
    if (publishedValidationMessage) {
      return {
        status: response.status,
        code: typeof body.error === 'string' ? body.error : validationCode,
        message: publishedValidationMessage,
        ...safeBodyText,
      };
    }

    const detail = body.detail;
    if (Array.isArray(detail)) {
      const validationMessage = formatValidationIssues(
        detail
          .filter((issue): issue is NonNullable<typeof issue> => Boolean(issue) && typeof issue === 'object')
          .map((issue) => ({ path: issue.loc, code: issue.type })),
      );
      return {
        status: response.status,
        code: validationCode,
        message: validationMessage || response.statusText || `HTTP ${response.status}`,
        ...safeBodyText,
      };
    }

    if (validationCode) {
      return {
        status: response.status,
        code: typeof body.error === 'string' ? body.error : validationCode,
        message: 'Request validation failed',
      };
    }

    if (detail && typeof detail === 'object') {
      return {
        status: response.status,
        code: detail.error || validationCode,
        message: detail.message || response.statusText || `HTTP ${response.status}`,
        ...safeBodyText,
      };
    }

    const details = typeof body.details === 'string'
      ? body.details
      : body.details?.message;
    return {
      status: response.status,
      code: typeof body.error === 'string' ? body.error : validationCode,
      message: typeof body.message === 'string'
        ? body.message
        : typeof detail === 'string'
          ? detail
          : details
            ? details
            : response.statusText || `HTTP ${response.status}`,
      ...safeBodyText,
    };
  } catch {
    return {
      status: response.status,
      code: validationCode,
      message: validationCode
        ? response.statusText || `HTTP ${response.status}`
        : bodyText,
      ...safeBodyText,
    };
  }
}

function readStringField(body: Record<string, unknown>, camelKey: string, snakeKey: string): string | null {
  const value = body[camelKey] ?? body[snakeKey];
  return typeof value === 'string' && value.trim() ? value : null;
}

function readEntraReceiptField(body: Record<string, unknown>, camelKey: string, snakeKey: string): unknown {
  const camel = body[camelKey];
  const snake = body[snakeKey];
  // An ambiguous successful response cannot authorize local credential cleanup.
  if (camel !== undefined && snake !== undefined && camel !== snake) return undefined;
  return camel ?? snake;
}

function readWorkflowStatus(value: unknown): RuntimeWorkflowStatus {
  if (value === 'upgrade-required' || value === 'paid-upgrade-required') {
    return 'paid_upgrade_required';
  }
  if (
    value === 'available'
    || value === 'not_ready'
    || value === 'blocked'
    || value === 'operator_required'
    || value === 'paid_upgrade_required'
    || value === 'rate_limited'
    || value === 'upgrade_required'
    || value === 'unsupported'
  ) {
    return value;
  }
  return 'operator_required';
}

function parseRuntimeWorkflowStatus(body: Record<string, unknown>): RuntimeWorkflowStatusResult {
  return {
    workflowKey: readStringField(body, 'workflowKey', 'workflow_key') ?? 'unknown',
    tenantId: readStringField(body, 'tenantId', 'tenant_id'),
    status: readWorkflowStatus(body.status),
    reasonCode: readStringField(body, 'reasonCode', 'reason_code') ?? 'runtime_workflow_status_unknown',
    reasonMessage: readStringField(body, 'reasonMessage', 'reason_message') ?? 'Runtime workflow status is unknown.',
    runtimeWorkflowRef: readStringField(body, 'runtimeWorkflowRef', 'runtime_workflow_ref'),
    nextAction: readStringField(body, 'nextAction', 'next_action'),
    checkedAt: readStringField(body, 'checkedAt', 'checked_at'),
  };
}

function parseRuntimeWorkflowRequest(body: Record<string, unknown>): RuntimeWorkflowRequestResult {
  return {
    requestId: readStringField(body, 'requestId', 'request_id') ?? 'unknown',
    workflowKey: readStringField(body, 'workflowKey', 'workflow_key') ?? 'unknown',
    tenantId: readStringField(body, 'tenantId', 'tenant_id') ?? 'unknown',
    status: readWorkflowStatus(body.status),
    reasonCode: readStringField(body, 'reasonCode', 'reason_code') ?? 'runtime_workflow_requested',
    reasonMessage: readStringField(body, 'reasonMessage', 'reason_message') ?? 'Runtime workflow request submitted.',
    runtimeWorkflowRef: readStringField(body, 'runtimeWorkflowRef', 'runtime_workflow_ref'),
    nextAction: readStringField(body, 'nextAction', 'next_action'),
  };
}

function parseBuilderReadiness(body: Record<string, unknown>): BuilderReadinessResult {
  const checks = Array.isArray(body.checks)
    ? body.checks.filter((check): check is Record<string, unknown> => Boolean(check) && typeof check === 'object')
    : [];

  return {
    tenantId: readStringField(body, 'tenantId', 'tenant_id') ?? 'unknown',
    status: readWorkflowStatus(body.status),
    checkedAt: readStringField(body, 'checkedAt', 'checked_at'),
    checks: checks.map((check) => ({
      key: readStringField(check, 'key', 'key') ?? 'unknown',
      status: readWorkflowStatus(check.status),
      reasonCode: readStringField(check, 'reasonCode', 'reason_code') ?? 'builder_check_unknown',
      reasonMessage: readStringField(check, 'reasonMessage', 'reason_message') ?? 'Builder check did not return detail.',
      nextAction: readStringField(check, 'nextAction', 'next_action'),
    })),
  };
}

/** Validate a forwarding scope without changing the configured request basis. */
function requireSafePublicApiScopeUrl(value: string): string {
  const message = 'PublicAPI request scope requires a safe HTTP(S) gateway without credentials, query or fragment.';
  if (typeof value !== 'string' || !value || value.length > 4096 || value.trim() !== value
    || Array.from(value).some(character => character === '\\' || character.charCodeAt(0) <= 0x20 || character.charCodeAt(0) === 0x7f)
    || value.includes('?') || value.includes('#')) {
    throw new Error(message);
  }
  let gateway: URL;
  try { gateway = new URL(value); } catch { throw new Error(message); }
  if (!['http:', 'https:'].includes(gateway.protocol) || gateway.username || gateway.password || gateway.search || gateway.hash) {
    throw new Error(message);
  }
  return value;
}

export class PlatformAPIClient {
  private readonly profileAuthorizedGateway: boolean;
  private readonly profileCaptureGeneration = getProfileCaptureGeneration();
  private readonly profileName = getActiveProfile();
  constructor(
    private readonly baseUrl: string,
    private readonly tenantId: string,
    private readonly requestOptions: {
      publicRequestRedirect?: RequestRedirect;
      managedRequestTimeoutMs?: number;
    } = {},
  ) {
    this.profileAuthorizedGateway = captureProfileConfig(getActiveProfile())?.managedDeploymentApiUrl !== undefined;
    if (this.profileAuthorizedGateway) this.baseUrl = requireManagedPublicApiUrl(baseUrl);
  }

  private async fetchPublic(url: string, options: RequestInit): Promise<Response> {
    this.assertProfileAuthority();
    // Snapshot only safe gateway/tenant scope before the request starts. Neither
    // mutable "last request" state nor backend JSON can supply this evidence.
    const gateway = new URL(this.baseUrl);
    const dispatchedUrl = new URL(url);
    const safeGateway = !gateway.username && !gateway.password && !gateway.search && !gateway.hash
      && ['http:', 'https:'].includes(gateway.protocol) && dispatchedUrl.origin === gateway.origin
      && dispatchedUrl.pathname.startsWith(gateway.pathname.replace(/\/$/, '') + '/')
      && !dispatchedUrl.username && !dispatchedUrl.password && !dispatchedUrl.hash;
    const tenantId = new Headers(options.headers).get('X-Tenant-Id');
    const observation = Object.freeze({ publicApiUrl: this.baseUrl.replace(/\/$/, ''), tenantId,
      proofKind: 'transport-response' as const });
    // SECURITY: an explicitly authorized private gateway cannot redirect its credentials to another destination.
    const response = await fetch(url, this.profileAuthorizedGateway
      ? { ...options, redirect: 'error' }
      : this.requestOptions.publicRequestRedirect
        ? { ...options, redirect: options.redirect ?? this.requestOptions.publicRequestRedirect }
        : options);
    // A redirected, foreign or reused response handle cannot identify this
    // invocation, even if an earlier request once qualified the same handle.
    const observed = safeGateway && !response.redirected && (!response.url || response.url === new URL(url).href)
      && !publicResponseRequests.has(response);
    publicResponseRequests.set(response, observed ? observation : null);
    recordQaTransportResponse(observation, String(options.method || 'GET').toUpperCase(), dispatchedUrl.pathname, observed);
    await explainCreditsExhausted(response);
    return response;
  }

  /** SECURITY: callers sending directly to a bound upload origin must recheck this after credential awaits. */
  assertProfileAuthority(): void {
    if (this.profileCaptureGeneration !== getProfileCaptureGeneration()
      || this.profileName !== getActiveProfile()) {
      throw new Error('Private managed API client authority changed; create a new client for the selected profile.');
    }
  }

  /** Public forwarding identity from this bound client; contains no credentials or provider topology. */
  getRequestScope(): { publicApiUrl: string; tenantId: string } {
    this.assertProfileAuthority();
    return { publicApiUrl: requireSafePublicApiScopeUrl(this.baseUrl), tenantId: this.tenantId };
  }

  private async headers(): Promise<Record<string, string>> {
    this.assertProfileAuthority();
    const token = await getAccessToken();
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (token) {
      h['Authorization'] = `Bearer ${token}`;
    }
    if (this.tenantId && this.tenantId !== 'system') {
      h['X-Tenant-Id'] = this.tenantId;
    }
    return h;
  }

  private async initReceiptHeaders(observer?: InitRequestAuthorityObserver, signal?: AbortSignal): Promise<Record<string, string>> {
    if (!observer) return this.headers();
    if (this.baseUrl.length > 4096) throw new Error('Init receipt gateway exceeds its size bound.');
    const gateway = new URL(this.baseUrl);
    if (gateway.username || gateway.password || gateway.search || gateway.hash
      || (gateway.protocol !== 'https:' && !(gateway.protocol === 'http:'
        && ['localhost', '127.0.0.1', '[::1]'].includes(gateway.hostname)))) {
      throw new Error('Init receipt requires an original HTTPS or private localhost gateway.');
    }
    const headers = await this.headers();
    signal?.throwIfAborted();
    const token = headers.Authorization?.replace(/^Bearer /, '');
    if (!token || token.length > 32 * 1024 || token.split('.').length !== 3) {
      throw new Error('Init receipt requires a bounded original bearer actor oid.');
    }
    let claims: unknown;
    try { claims = JSON.parse(Buffer.from(token?.split('.')[1] || '', 'base64url').toString('utf8')); }
    catch { throw new Error('Init receipt requires the original bearer actor oid.'); }
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)
      || !Object.hasOwn(claims, 'oid')) throw new Error('Init receipt requires the original bearer actor oid.');
    const actorId = (claims as Record<string, unknown>).oid;
    if (typeof actorId !== 'string' || !/^[A-Za-z0-9._:@-]{1,256}$/.test(actorId)) {
      throw new Error('Init receipt requires the original bearer actor oid.');
    }
    observer({ publicApiUrl: this.baseUrl, actorId });
    return headers;
  }

  // --------------- V4 PublicAPI routing ---------------

  private async publicRequest(
    path: string,
    method: PlatformMethod = 'GET',
    body?: unknown,
    params?: Record<string, unknown>,
    initAuthority?: InitRequestAuthorityObserver,
    initRequestCeilingMs?: number,
    requestTimeoutMs?: number,
  ): Promise<Response> {
    const signal = initAuthority
      ? (initRequestCeilingMs === undefined
        ? this.managedRequestSignal()
        : this.boundedManagedRequestSignal(initRequestCeilingMs))
      : requestTimeoutMs === undefined ? undefined : this.managedRequestSignal(requestTimeoutMs);
    const headers = signal ? await awaitManagedRequestDeadline(signal, this.initReceiptHeaders(initAuthority, signal))
      : await this.headers();
    signal?.throwIfAborted();
    const request = this.fetchPublic(`${this.baseUrl}${appendParams(path, params)}`, {
      method,
      headers,
      ...(signal ? { signal, redirect: 'error' as const } : {}),
      ...(this.requestOptions.publicRequestRedirect
        && !signal
        ? { redirect: this.requestOptions.publicRequestRedirect }
        : {}),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const response = signal ? await awaitManagedRequestDeadline(signal, request) : await request;
    if (signal) managedResponseSignals.set(response, signal);
    return response;
  }

  /** Shared managed requests keep the 30s ceiling. */
  managedRequestSignal(timeoutMs?: number): AbortSignal {
    return this.boundedManagedRequestSignal(MANAGED_PUBLIC_REQUEST_TIMEOUT_MS, timeoutMs);
  }

  /** Source publication may copy verified Git objects before recording one durable review. */
  managedSourceUploadSignal(timeoutMs?: number): AbortSignal {
    return this.boundedManagedRequestSignal(MANAGED_SOURCE_UPLOAD_TIMEOUT_MS, timeoutMs);
  }

  /** The init create POST may use a longer ceiling; client and per-read limits can only tighten it. */
  private boundedManagedRequestSignal(ceilingMs: number, timeoutMs?: number): AbortSignal {
    const budgets = [ceilingMs,
      this.requestOptions.managedRequestTimeoutMs, timeoutMs]
      .filter((value): value is number => value !== undefined);
    if (budgets.some((value) => !Number.isSafeInteger(value) || value < 1)) {
      throw new RangeError('Managed HTTP timeout must be a positive bounded integer.');
    }
    const signal = AbortSignal.timeout(Math.min(...budgets));
    signal.addEventListener('abort', () => managedTimeoutReasons.add(signal.reason), { once: true });
    return signal;
  }

  /** Keep the managed deadline active through response consumption and reject redirects. */
  private async managedPublicRequest(
    path: string,
    method: PlatformMethod = 'GET',
    body?: unknown,
    options?: { timeoutMs?: number; bearerToken?: string; ceilingMs?: number },
  ): Promise<Response> {
    this.assertProfileAuthority();
    const baseUrl = requireManagedPublicApiUrl(this.baseUrl);
    const signal = this.boundedManagedRequestSignal(
      options?.ceilingMs ?? MANAGED_PUBLIC_REQUEST_TIMEOUT_MS, options?.timeoutMs,
    );
    const headers = await awaitManagedRequestDeadline(signal, this.headers());
    signal.throwIfAborted();
    if (options?.bearerToken !== undefined) headers.Authorization = `Bearer ${options.bearerToken}`;
    try {
      const response = await this.fetchPublic(`${baseUrl}${path}`, {
        method, headers, redirect: 'error', signal,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      managedResponseSignals.set(response, signal);
      return response;
    } catch (error) {
      if (signal.aborted && isManagedPublicRequestTimeout(signal.reason)) throw signal.reason;
      throw error;
    }
  }

  async requestPublicApi(path: string, options?: PublicApiRequestOptions): Promise<Response> {
    return this.publicRequest(
      normalizePublicApiV4Path(path),
      options?.method ?? 'GET',
      options?.body,
      options?.params,
    );
  }

  // --------------- Resources ---------------

  async listResources(
    objectType: string,
    options?: {
      page?: number;
      limit?: number;
      sort?: string;
      where?: ResourceWhere;
      cursor?: string;
    },
    initAuthority?: InitRequestAuthorityObserver,
  ): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    const params = new URLSearchParams();
    if (options?.page) params.set('page', String(options.page));
    if (options?.limit) params.set('limit', String(options.limit));
    if (options?.sort) params.set('sort', options.sort);
    if (options?.where) params.set('where', JSON.stringify(options.where));
    if (options?.cursor) params.set('cursor', options.cursor);
    const qs = params.toString();
    return this.publicRequest(`${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}${qs ? `?${qs}` : ''}`,
      'GET', undefined, undefined, initAuthority);
  }

  async streamResources(
    objectType: string,
    options?: { limit?: number; sort?: string; where?: ResourceWhere; cursor?: string },
  ): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    const params = new URLSearchParams();
    if (options?.limit) params.set('limit', String(options.limit));
    if (options?.sort) params.set('sort', options.sort);
    if (options?.where) params.set('where', JSON.stringify(options.where));
    if (options?.cursor) params.set('cursor', options.cursor);
    const qs = params.toString();
    const url = `${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/stream${qs ? `?${qs}` : ''}`;
    return this.fetchPublic(url, { headers: await this.headers() });
  }

  async getResource(objectType: string, id: string): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    return this.fetchPublic(
      `${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/${id}`,
      { headers: await this.headers() },
    );
  }

  /** Fetch paginated audit history for a single resource from PublicAPI v4. */
  async getResourceHistory(
    objectType: string,
    id: string,
    options?: {
      page?: number;
      limit?: number;
    },
  ): Promise<Response> {
    const tenantSegment = encodeSafeResourcePathSegment(this.tenantId, 'tenant ID');
    const normalizedObjectType = encodeSafeResourcePathSegment(toObjectTypeSlug(objectType), 'object type');
    const encodedId = encodeSafeResourcePathSegment(id, 'ID', { allowSlash: true });
    const params = new URLSearchParams();
    if (options?.page !== undefined) params.set('page', String(options.page));
    if (options?.limit !== undefined) params.set('limit', String(options.limit));
    const qs = params.toString();
    return this.publicRequest(
      `${PUBLIC_DATA_RESOURCES_PATH}/${tenantSegment}/${normalizedObjectType}/${encodedId}/history${qs ? `?${qs}` : ''}`,
      'GET',
    );
  }

  async createResource(objectType: string, data: Record<string, unknown>): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({ data }),
    });
  }

  async updateResource(
    objectType: string,
    id: string,
    data: Record<string, unknown>,
    version: number,
  ): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/${id}`, {
      method: 'PUT',
      headers: await this.headers(),
      body: JSON.stringify({ data, version }),
    });
  }

  async deleteResource(objectType: string, id: string): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/${id}`, {
      method: 'DELETE',
      headers: await this.headers(),
    });
  }

  async batchCreateResources(
    objectType: string,
    items: Array<{ data: Record<string, unknown> }>,
  ): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/batch/create`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({ items }),
    });
  }

  async batchImportResources(
    objectType: string,
    items: Array<{ data: Record<string, unknown> }>,
    options?: { projectionMode?: 'deferred' | 'sync' },
  ): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/batch/import`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({
        items,
        projectionMode: options?.projectionMode ?? 'deferred',
      }),
    });
  }

  async batchUpdateResources(
    objectType: string,
    items: Array<{ id: string; data: Record<string, unknown>; version: number }>,
  ): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/batch/update`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({ items }),
    });
  }

  async batchDeleteResources(objectType: string, ids: string[]): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/batch/delete`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({ ids }),
    });
  }

  async aggregateResources(
    objectType: string,
    request: {
      groupBy: string[];
      metrics: Record<string, unknown>;
      where?: ResourceWhere;
      limit?: number;
    },
  ): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/aggregate`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify(request),
    });
  }

  async executeAction(
    objectType: string,
    id: string,
    action: string,
    params?: Record<string, unknown>,
  ): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    return this.fetchPublic(
      `${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/${encodeURIComponent(id)}/actions/${encodeURIComponent(action)}`,
      {
        method: 'POST',
        headers: await this.headers(),
        body: JSON.stringify({ params: params || {} }),
      },
    );
  }

  async queryResources(query: {
    object_types: string[];
    where?: Record<string, unknown>;
    join?: unknown;
    limit?: number;
  }): Promise<Response> {
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/query`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({
        ...query,
        object_types: query.object_types.map(toObjectTypeSlug),
      }),
    });
  }

  async getPublishedObjectTypes(options?: {
    name?: string;
    matching?: ReadonlyArray<{ name: string; slug?: string }>;
    limit?: number;
    sort?: string;
    page?: number;
    timeoutMs?: number;
  }): Promise<Response> {
    const filters: Record<string, string> = {
      tenant: this.tenantId,
    };
    if (options?.name) {
      filters.name = options.name;
    }
    const params = buildPayloadEqualsParams(options?.matching?.length ? {} : filters, {
      limit: Math.min(options?.limit ?? 100, 100),
      depth: 0,
      sort: options?.sort ?? 'name',
      ...(options?.page === undefined ? {} : { page: options.page }),
    });
    if (options?.matching?.length) {
      const names = options.matching.map(type => type.name);
      const slugs = options.matching.flatMap(type => type.slug ? [type.slug] : []);
      params.where = JSON.stringify({ and: [
        ...Object.entries(filters).map(([field, value]) => ({ [field]: { equals: value } })),
        { or: [{ name: { in: names } }, { slug: { in: slugs } }] },
      ] });
    }

    return this.publicRequest(
      `${PUBLIC_DATA_RESOURCES_PATH}/object-types`,
      'GET',
      undefined,
      params,
      undefined,
      undefined,
      options?.timeoutMs,
    );
  }

  async createObjectType(data: Record<string, unknown>): Promise<Response> {
    return this.publicRequest(`${PUBLIC_DATA_RESOURCES_PATH}/object-types`, 'POST', data);
  }

  async updateObjectType(objectTypeId: string, data: Record<string, unknown>): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_DATA_RESOURCES_PATH}/object-types/${encodeURIComponent(objectTypeId)}`,
      'PATCH',
      data,
    );
  }

  async previewAppObjectTypeManifest(
    verticalKey: string,
    objectTypes: Record<string, unknown>[],
    targetTenantId: string,
  ): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(this.tenantId)}/apps/${encodeURIComponent(verticalKey)}/object-types/preview`,
      'POST',
      { objectTypes },
      { targetTenantId },
    );
  }

  async getAppObjectTypeManifest(
    verticalKey: string,
    targetTenantId?: string,
  ): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(this.tenantId)}/apps/${encodeURIComponent(verticalKey)}/object-types/manifest`,
      'GET',
      undefined,
      targetTenantId ? { targetTenantId } : undefined,
    );
  }

  async saveAppObjectTypeManifest(
    verticalKey: string,
    objectTypes: Record<string, unknown>[],
    targetTenantId?: string,
  ): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(this.tenantId)}/apps/${encodeURIComponent(verticalKey)}/object-types/manifest`,
      'PUT',
      { objectTypes },
      targetTenantId ? { targetTenantId } : undefined,
    );
  }

  async publishAppObjectTypes(verticalKey: string, targetTenantId?: string): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(this.tenantId)}/apps/${encodeURIComponent(verticalKey)}/object-types/publish`,
      'POST',
      undefined,
      targetTenantId ? { targetTenantId } : undefined,
    );
  }

  async getBoundAppProvisioningJobs(verticalKey: string, targetTenantId: string): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(this.tenantId)}/apps/${encodeURIComponent(verticalKey)}/provisioning-jobs`,
      'GET',
      undefined,
      { targetTenantId },
    );
  }

  async getSchema(): Promise<Response> {
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/schema/${this.tenantId}`, {
      method: 'GET',
      headers: await this.headers(),
    });
  }

  async getStorageStatus(): Promise<Response> {
    return this.getResourceStorageStatus();
  }

  async getResourceStorageStatus(): Promise<Response> {
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/storage`, {
      method: 'GET',
      headers: await this.headers(),
    });
  }

  async getStorageDoctor(): Promise<Response> {
    return this.getResourceStorageDoctor();
  }

  async getResourceStorageDoctor(): Promise<Response> {
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/storage/doctor`, {
      method: 'GET',
      headers: await this.headers(),
    });
  }

  async getResourceStorageSchemaStatus(): Promise<Response> {
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/storage/schema-status`, {
      method: 'GET',
      headers: await this.headers(),
    });
  }

  async provisionStorage(options: {
    backend?: string;
    dryRun?: boolean;
    rebuildSearch?: boolean;
    provisioningMode?: string;
  }): Promise<Response> {
    const backend = options.backend === 'mongodb' ? 'documentdb' : options.backend;
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/storage/provision`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({
        backend: backend || 'all',
        dry_run: Boolean(options.dryRun),
        rebuild_search: Boolean(options.rebuildSearch),
        provisioning_mode: options.provisioningMode ?? 'dedicated-tenant-storage',
      }),
    });
  }

  async syncStorageSchema(options?: {
    backend?: string;
    dryRun?: boolean;
    objectTypes?: string[];
  }): Promise<Response> {
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/storage/sync-schema`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({
        backend: options?.backend,
        dry_run: options?.dryRun ?? false,
        objectTypes: options?.objectTypes,
      }),
    });
  }

  async planResourceIndexes(objectTypes?: string[]): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(this.tenantId)}/resourceapi/index-plan`,
      'POST',
      { objectTypes: validateResourceIndexObjectTypes(objectTypes) },
    );
  }

  /** PublicAPI exposes dry-run planning only; do not turn apply into a successful plan. */
  async applyResourceIndexes(_objectTypes?: string[]): Promise<Response> {
    throw Object.assign(new Error(RESOURCE_INDEX_APPLY_UNSUPPORTED_MESSAGE), {
      code: RESOURCE_INDEX_APPLY_UNSUPPORTED_CODE,
    });
  }

  async refreshResourceCache(objectTypes: string[] | undefined, reason: string): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(this.tenantId)}/resourceapi/cache-refresh`,
      'POST',
      { objectTypes, reason },
    );
  }

  async searchResources(request: {
    query: string;
    objectTypes?: string[];
    mode?: string;
    limit?: number;
    includePayload?: boolean;
  }): Promise<Response> {
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/search`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({
        query: request.query,
        objectTypes: request.objectTypes?.map(toObjectTypeSlug),
        mode: request.mode || 'hybrid',
        limit: request.limit ?? 10,
        includePayload: request.includePayload ?? true,
      }),
    });
  }

  async uploadResourceFile(
    objectType: string,
    id: string,
    propertyName: string,
    filePath: string,
    contentType?: string,
  ): Promise<Response> {
    const mediaType = resolveUploadContentType(filePath, contentType);
    const { readFile } = await import('node:fs/promises');
    const { basename } = await import('node:path');
    const normalizedObjectType = toObjectTypeSlug(objectType);
    const content = await readFile(filePath);
    const h = await this.headers();
    h['Content-Type'] = mediaType;

    const filename = encodeURIComponent(basename(filePath));
    return this.fetchPublic(
      `${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/${id}/files/${propertyName}?filename=${filename}`,
      {
        method: 'POST',
        headers: h,
        body: content,
      },
    );
  }

  async downloadResourceFile(
    objectType: string,
    id: string,
    propertyName: string,
  ): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/${id}/files/${propertyName}`, {
      method: 'GET',
      headers: await this.headers(),
    });
  }

  async deleteResourceFile(
    objectType: string,
    id: string,
    propertyName: string,
  ): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/${id}/files/${propertyName}`, {
      method: 'DELETE',
      headers: await this.headers(),
    });
  }

  async getHistory(objectType: string, id: string): Promise<Response> {
    const normalizedObjectType = toObjectTypeSlug(objectType);
    return this.fetchPublic(
      `${this.baseUrl}${PUBLIC_DATA_RESOURCES_PATH}/${this.tenantId}/${normalizedObjectType}/${id}/history`,
      { headers: await this.headers() },
    );
  }

  // --------------- Chat ---------------

  async sendChat(
    workflowId: string,
    stage: string,
    message: string,
    conversationId: string,
    params?: Record<string, unknown>,
  ): Promise<Response> {
    return this.fetchPublic(
      `${this.baseUrl}${PUBLIC_AI_PATH}/chat/${this.tenantId}/${workflowId}/${stage}`,
      {
        method: 'POST',
        headers: await this.headers(),
        body: JSON.stringify({
          message,
          conversation_id: conversationId,
          params: params || {},
        }),
      },
    );
  }

  async streamChat(
    workflowId: string,
    stage: string,
    message: string,
    conversationId: string,
    params?: Record<string, unknown>,
  ): Promise<Response> {
    return this.fetchPublic(
      `${this.baseUrl}${PUBLIC_AI_PATH}/chat/stream/${this.tenantId}/${workflowId}/${stage}`,
      {
        method: 'POST',
        headers: await this.headers(),
        body: JSON.stringify({
          message,
          conversation_id: conversationId,
          params: params || {},
        }),
      },
    );
  }

  // --------------- Builder / Workflows ---------------

  async getBuilderReadiness(options?: {
    tenantId?: string;
    workflowKeys?: string[];
  }): Promise<BuilderReadinessResult> {
    const params = new URLSearchParams();
    params.set('tenant_id', options?.tenantId || this.tenantId);
    for (const workflowKey of options?.workflowKeys || []) {
      params.append('workflow_keys', workflowKey);
    }

    const response = await this.fetchPublic(`${this.baseUrl}${PUBLIC_INTEGRATIONS_PATH}/builder/readiness?${params.toString()}`, {
      method: 'GET',
      headers: await this.headers(),
    });

    if (!response.ok) {
      const context = await extractServerErrorContext(response);
      throw new PlatformAPIRequestError({
        operation: 'Builder readiness check',
        status: response.status,
        statusText: response.statusText,
        ...context,
      });
    }

    return parseBuilderReadiness(await response.json() as Record<string, unknown>);
  }

  async getRuntimeWorkflowStatus(
    workflowKey: string,
    tenantId = this.tenantId,
  ): Promise<RuntimeWorkflowStatusResult> {
    const params = new URLSearchParams({ tenant_id: tenantId });
    const response = await this.fetchPublic(
      `${this.baseUrl}${PUBLIC_WORKFLOWS_PATH}/runtime/${encodeURIComponent(workflowKey)}/status?${params.toString()}`,
      {
        method: 'GET',
        headers: await this.headers(),
      },
    );

    if (!response.ok) {
      const context = await extractServerErrorContext(response);
      throw new PlatformAPIRequestError({
        operation: `Runtime workflow status (${workflowKey})`,
        status: response.status,
        statusText: response.statusText,
        ...context,
      });
    }

    return parseRuntimeWorkflowStatus(await response.json() as Record<string, unknown>);
  }

  async requestRuntimeWorkflow(request: {
    tenantId?: string;
    workflowKey: string;
    displayName?: string;
    reason?: string;
  }): Promise<RuntimeWorkflowRequestResult> {
    const response = await this.fetchPublic(`${this.baseUrl}${PUBLIC_WORKFLOWS_PATH}/runtime-requests`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({
        tenant_id: request.tenantId || this.tenantId,
        workflow_key: request.workflowKey,
        display_name: request.displayName,
        reason: request.reason,
      }),
    });

    if (!response.ok) {
      const context = await extractServerErrorContext(response);
      throw new PlatformAPIRequestError({
        operation: `Runtime workflow request (${request.workflowKey})`,
        status: response.status,
        statusText: response.statusText,
        ...context,
      });
    }

    return parseRuntimeWorkflowRequest(await response.json() as Record<string, unknown>);
  }

  // --------------- Documents ---------------

  private inferUploadContentType(filePath: string): string {
    return resolveUploadContentType(filePath);
  }

  private async uploadDocumentBatch(
    filePath: string,
    processingMode: 'full' | 'classification',
    context: DocumentUploadContext = {},
  ): Promise<Response> {
    const contextual = validateDocumentUploadContext(context);
    const { readFile } = await import('node:fs/promises');
    const { basename } = await import('node:path');
    const content = await readFile(filePath);
    const form = new FormData();
    form.append(
      'files',
      new File([content], basename(filePath), {
        type: this.inferUploadContentType(filePath),
      }),
    );
    form.append('tenant_id', this.tenantId);
    form.append('processing_mode', processingMode);
    if (contextual) {
      // Use the same queued Curate upload handler as DAISY, never a URL-analysis bypass.
      form.append('storage_target', 'resourceapi');
      const contextFields = {
        business_request_id: context.businessRequestId,
        planning_application_id: context.planningApplicationId,
        verticalKey: context.verticalKey,
        workflowKey: context.workflowKey,
      };
      for (const [name, value] of Object.entries(contextFields)) {
        if (value !== undefined) form.append(name, value.trim());
      }
    }

    const token = await getAccessToken();
    const h: Record<string, string> = {};
    if (token) h['Authorization'] = `Bearer ${token}`;
    h['X-Tenant-Id'] = this.tenantId;

    const endpoint = `${PUBLIC_DATA_DOCUMENTS_PATH}/upload`;

    return this.fetchPublic(`${this.baseUrl}${endpoint}`, {
      method: 'POST',
      headers: h,
      body: form,
    });
  }

  async uploadDocument(filePath: string, context: DocumentUploadContext = {}): Promise<Response> {
    return this.uploadDocumentBatch(filePath, 'full', context);
  }

  async classifyDocument(filePath: string, context: DocumentUploadContext = {}): Promise<Response> {
    return this.uploadDocumentBatch(filePath, 'classification', context);
  }

  async indexDocument(documentId: string): Promise<Response> {
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_DATA_DOCUMENTS_PATH}/rag-index`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({
        documentId,
        tenantId: this.tenantId,
      }),
    });
  }

  /** Read existing document work; a polling timeout never submits another upload. */
  async getDocumentJob(jobId: string, timeoutMs?: number): Promise<Response> {
    return this.publicRequest(`${PUBLIC_DATA_DOCUMENTS_PATH}/jobs/${encodeURIComponent(jobId)}`, 'GET', undefined,
      undefined, undefined, undefined, timeoutMs ?? 30000);
  }

  async getDocumentRecord(documentId: string, jobId?: string, timeoutMs?: number): Promise<Response> {
    return this.publicRequest(`${PUBLIC_DATA_DOCUMENTS_PATH}/records/${encodeURIComponent(documentId)}`, 'GET', undefined,
      { storage_target: 'resourceapi', ...(jobId ? { job_id: jobId } : {}) }, undefined, undefined, timeoutMs ?? 30000);
  }

  /** Typed document configuration uses the selected trusted PublicAPI gateway only. */
  async getContentUnderstandingCapabilities(timeoutMs?: number): Promise<Response> {
    return this.managedPublicRequest(`${PUBLIC_DATA_DOCUMENTS_PATH}/content-understanding/capabilities?${new URLSearchParams({ tenant_id: this.tenantId })}`,
      'GET', undefined, { timeoutMs });
  }

  async planContentUnderstandingConfiguration(manifest: ContentUnderstandingManifest, timeoutMs?: number): Promise<Response> {
    return this.managedPublicRequest(`${PUBLIC_DATA_DOCUMENTS_PATH}/content-understanding/configurations/plan`,
      'POST', { tenantId: this.tenantId, manifest }, { timeoutMs });
  }

  async applyContentUnderstandingConfiguration(manifest: ContentUnderstandingManifest, planDigest: string,
    expectedVersions: Record<string, unknown>, operationId?: string, timeoutMs?: number): Promise<Response> {
    return this.managedPublicRequest(`${PUBLIC_DATA_DOCUMENTS_PATH}/content-understanding/configurations/apply`, 'POST',
      { tenantId: this.tenantId, manifest, planDigest, expectedVersions, ...(operationId ? { operationId } : {}) }, { timeoutMs });
  }

  async getContentUnderstandingOperation(operationId: string, timeoutMs?: number): Promise<Response> {
    return this.managedPublicRequest(`${PUBLIC_DATA_DOCUMENTS_PATH}/content-understanding/configurations/operations/${encodeURIComponent(operationId)}?${new URLSearchParams({ tenant_id: this.tenantId })}`,
      'GET', undefined, { timeoutMs });
  }

  // --------------- Tenants ---------------

  async listTenants(parentId?: string): Promise<Response> {
    const params: Record<string, unknown> = { limit: 100 };
    if (parentId) {
      params['where[parentTenant][equals]'] = parentId;
    }
    return this.publicRequest(`${PUBLIC_PLATFORM_PATH}/tenants`, 'GET', undefined, params);
  }

  async getTenant(id: string): Promise<Response> {
    return this.publicRequest(`${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(id)}/management`, 'GET');
  }

  async listTenantChildren(
    tenantId: string,
    options?: {
      includeDescendants?: boolean;
      limit?: number;
      offset?: number;
    },
  ): Promise<Response> {
    const params: Record<string, unknown> = {};
    if (options?.includeDescendants !== undefined) {
      params.include_descendants = options.includeDescendants;
    }
    if (options?.limit !== undefined) {
      params.limit = options.limit;
    }
    if (options?.offset !== undefined) {
      params.offset = options.offset;
    }
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/children`,
      'GET',
      undefined,
      params,
    );
  }

  async createTenantApp(parentTenantId: string, data: TenantAppCreateRequest, initAuthority?: InitRequestAuthorityObserver): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(parentTenantId)}/apps`,
      'POST',
      data,
      undefined,
      initAuthority,
      INIT_APP_CREATE_REQUEST_TIMEOUT_MS,
    );
  }

  async getAppDeletionPlan(tenantId: string, appKey: string, targetTenantId?: string): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/apps/${encodeURIComponent(appKey)}/deletion-plan`,
      'GET',
      undefined,
      targetTenantId === undefined ? undefined : { targetTenantId },
    );
  }

  async deleteApp(
    tenantId: string,
    appKey: string,
    request: {
      confirmationAppKey: string;
      ownershipManifestHash: string;
      environments: string[];
      targetTenantId?: string;
    },
  ): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/apps/${encodeURIComponent(appKey)}`,
      'DELETE',
      request,
    );
  }

  /** Read the tenant's exact app-client allowlist without mutating authorization. */
  async getTenantAuthorizedApps(tenantId: string): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/authorized-apps`,
      'GET',
    );
  }

  /** Complete app projection for the exact selected runtime; lineage resolution belongs to the platform. */
  async listApps(): Promise<Response> {
    return this.publicRequest(`${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(this.tenantId)}/apps/bindings`, 'GET');
  }

  /** Optional owner is an exact pin checked by the server, never a client-side lookup hint. */
  async getAppBinding(appKey: string, appTenantId?: string): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(this.tenantId)}/apps/${encodeURIComponent(appKey)}/binding`,
      'GET', undefined, appTenantId !== undefined ? { appTenantId } : undefined,
    );
  }

  async createAppProvisioningJob(verticalKey: string, targetTenantId?: string): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(this.tenantId)}/apps/${encodeURIComponent(verticalKey)}/provisioning-jobs`,
      'POST',
      targetTenantId ? { targetTenantId } : undefined,
      undefined, undefined, undefined, MANAGED_PUBLIC_REQUEST_TIMEOUT_MS,
    );
  }

  /** Read the exact persisted job while retaining its company and runtime binding. */
  async getAppProvisioningJob(
    verticalKey: string,
    jobId: string,
    targetTenantId?: string,
    timeoutMs = MANAGED_PUBLIC_REQUEST_TIMEOUT_MS,
  ): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(this.tenantId)}/apps/${encodeURIComponent(verticalKey)}/provisioning-jobs/${encodeURIComponent(jobId)}`,
      'GET',
      undefined,
      targetTenantId ? { targetTenantId } : undefined,
      undefined, undefined, timeoutMs,
    );
  }

  async registerSourceUnknownApp(
    tenantId: string,
    appKey: string,
    data: SourceUnknownAppRegistrationRequest,
  ): Promise<Response> {
    return this.managedPublicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/apps/${encodeURIComponent(appKey)}/source-unknown/register`,
      'POST',
      data,
    );
  }

  /** Start a one-time browser proof or reuse an existing verified actor connection. */
  async createCliManagedGithubLinkSession(tenantId: string, appKey: string, data: CliManagedGithubLinkRequest, timeoutMs?: number): Promise<Response> {
    return this.managedPublicRequest(
      `${this.cliManagedSourcePath(tenantId, appKey)}/github-link-sessions`,
      'POST', data, { timeoutMs },
    );
  }

  /** Read only the exact actor-bound browser operation, never a latest-session pointer. */
  async getCliManagedGithubLinkSession(tenantId: string, appKey: string, sessionId: string, targetTenantId: string, environment: string, timeoutMs?: number): Promise<Response> {
    return this.managedPublicRequest(
      `${this.cliManagedSourcePath(tenantId, appKey, sessionId)}/github-link-sessions/${encodeURIComponent(sessionId)}?targetTenantId=${encodeURIComponent(targetTenantId)}&environment=${encodeURIComponent(environment)}`,
      'GET',
      undefined, { timeoutMs },
    );
  }

  /** Read this environment's approved app template pin; callers must fail open when it is unavailable. */
  async getCliManagedTemplateRequirement(
    tenantId: string,
    appKey: string,
    targetTenantId: string,
    environment: CliManagedGithubLinkRequest['environment'],
    timeoutMs?: number,
  ): Promise<Response> {
    if (!isManagedScopeIdentifier(targetTenantId)) throw new Error('Managed source target must be a safe path identifier.');
    if (environment !== 'preview' && environment !== 'dev' && environment !== 'test' && environment !== 'prod') {
      throw new Error('Managed source environment must be preview, dev, test, or prod.');
    }
    return this.managedPublicRequest(
      `${this.cliManagedSourcePath(tenantId, appKey)}/template-requirement?targetTenantId=${encodeURIComponent(targetTenantId)}&environment=${encodeURIComponent(environment)}`,
      'GET', undefined, { timeoutMs },
    );
  }

  /** Prepare bounded local source; successful preparation does not mean it has been deployed. */
  async prepareCliManagedSource(tenantId: string, appKey: string, data: CliManagedSourcePreparationRequest): Promise<Response> {
    return this.managedPublicRequest(
      `${this.cliManagedSourcePath(tenantId, appKey)}/preparations`,
      'POST', data,
    );
  }

  async authorizeCliCustomerCommit(tenantId: string, appKey: string, data: CliCustomerCommitRequest): Promise<Response> {
    return this.managedPublicRequest(
      `${this.cliManagedSourcePath(tenantId, appKey)}/customer-merged-commits`, 'POST', data,
    );
  }

  async getCliManagedSourceAnchor(tenantId: string, appKey: string, targetTenantId: string, environment: string): Promise<Response> {
    if (!isManagedScopeIdentifier(targetTenantId)) throw new Error('Managed source target must be a safe path identifier.');
    return this.managedPublicRequest(
      `${this.cliManagedSourcePath(tenantId, appKey)}/source-anchor?targetTenantId=${encodeURIComponent(targetTenantId)}&environment=${encodeURIComponent(environment)}`,
      'GET', undefined,
    );
  }

  /** Read the exact managed publication, including its bot review and deployment progress. */
  async getCliManagedSourceOperation(tenantId: string, appKey: string, operationId: string, targetTenantId: string, environment: string, timeoutMs?: number): Promise<Response> {
    return this.managedPublicRequest(
      `${this.cliManagedSourcePath(tenantId, appKey, operationId)}/operations/${encodeURIComponent(operationId)}?targetTenantId=${encodeURIComponent(targetTenantId)}&environment=${encodeURIComponent(environment)}`,
      'GET',
      undefined, { timeoutMs },
    );
  }

  /** Record a verified post-merge deployment workflow failure so the next publish can proceed. */
  async recoverCliManagedDeploymentWorkflowFailure(
    tenantId: string,
    appKey: string,
    operationId: string,
    data: CliManagedDeploymentWorkflowFailureRequest,
    timeoutMs?: number,
  ): Promise<Response> {
    if (!isManagedScopeIdentifier(data.targetTenantId)) {
      throw new Error('Managed source target must be a safe path identifier.');
    }
    if (data.environment !== 'preview' && data.environment !== 'dev' && data.environment !== 'test' && data.environment !== 'prod') {
      throw new Error('Managed source environment must be preview, dev, test, or prod.');
    }
    return this.managedPublicRequest(
      `${this.cliManagedSourcePath(tenantId, appKey, operationId)}/operations/${encodeURIComponent(operationId)}/deployment-workflow-failure`,
      'POST',
      data,
      { timeoutMs, ceilingMs: MANAGED_SOURCE_UPLOAD_TIMEOUT_MS },
    );
  }

  /** Read one sealed managed deployment operation; the server derives source mode and environment. */
  async getManagedDeploymentOperation(
    tenantId: string,
    appKey: string,
    operationId: string,
    targetTenantId: string,
    timeoutMs?: number,
  ): Promise<Response> {
    if (!isManagedScopeIdentifier(tenantId)
      || !isManagedScopeIdentifier(appKey)
      || !isManagedDeploymentIdentifier(operationId)
      || !isManagedScopeIdentifier(targetTenantId)) {
      throw new Error('Managed deployment identifiers must be safe opaque path segments.');
    }
    return this.managedPublicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/apps/${encodeURIComponent(appKey)}/managed-deployments/operations/${encodeURIComponent(operationId)}?targetTenantId=${encodeURIComponent(targetTenantId)}`,
      'GET',
      undefined, { timeoutMs },
    );
  }

  private cliManagedSourcePath(tenantId: string, appKey: string, operationId?: string): string {
    if (!isManagedScopeIdentifier(tenantId)
      || !isManagedScopeIdentifier(appKey)
      || (operationId !== undefined && !isManagedDeploymentIdentifier(operationId))) {
      throw new Error('Managed source tenant, app and operation identifiers must be safe opaque path segments.');
    }
    return `${PUBLIC_PLATFORM_PATH}/tenants/${tenantId}/apps/${appKey}/cli-managed-source`;
  }

  async setupSourceUnknownWorkflow(
    tenantId: string,
    appKey: string,
    data: SourceUnknownWorkflowSetupRequest,
  ): Promise<Response> {
    return this.managedPublicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/apps/${encodeURIComponent(appKey)}/source-unknown/workflow-setup`,
      'POST',
      data,
    );
  }

  async submitSourceUnknownWorkflowEvidence(
    tenantId: string,
    appKey: string,
    data: SourceUnknownWorkflowEvidenceRequest,
    githubOidcToken: string,
  ): Promise<Response> {
    return this.managedPublicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/apps/${encodeURIComponent(appKey)}/source-unknown/workflow-evidence`,
      'POST', data, { bearerToken: githubOidcToken },
    );
  }

  /** Request or release the source-unknown deployment handoff; runtime rollout setup may take ~60s+. */
  async requestSourceUnknownDeployment(
    tenantId: string,
    appKey: string,
    data: SourceUnknownDeploymentRequest,
    timeoutMs?: number,
  ): Promise<Response> {
    return this.managedPublicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/apps/${encodeURIComponent(appKey)}/source-unknown/deploy`,
      'POST',
      data,
      { ceilingMs: MANAGED_RUNTIME_SETUP_TIMEOUT_MS, timeoutMs },
    );
  }

  /** Set up the source-bound runtime identity; the service accepts this only after build evidence. */
  async bootstrapSourceUnknownRuntime(
    tenantId: string,
    appKey: string,
    environment: string,
    sourceOperationId: string,
    targetTenantId: string,
  ): Promise<Response> {
    return this.managedPublicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/apps/${encodeURIComponent(appKey)}/environments/${encodeURIComponent(environment)}/runtime-bootstrap`,
      'POST',
      { sourceOperationId, targetTenantId, sourceMode: 'source-unknown' },
      { ceilingMs: MANAGED_RUNTIME_SETUP_TIMEOUT_MS },
    );
  }

  async getLatestSourceUnknownDeployment(
    tenantId: string,
    appKey: string,
    targetTenantId?: string,
  ): Promise<Response> {
    const query = targetTenantId
      ? `?targetTenantId=${encodeURIComponent(targetTenantId)}`
      : '';
    return this.managedPublicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/apps/${encodeURIComponent(appKey)}/source-unknown/deployments/latest${query}`,
      'GET',
    );
  }

  /** Read one tenant/app-bound source operation by its server-issued identifier. */
  async getSourceUnknownOperation(
    tenantId: string,
    appKey: string,
    operationId: string,
    targetTenantId?: string,
  ): Promise<Response> {
    if (!isManagedScopeIdentifier(tenantId)
      || !isManagedScopeIdentifier(appKey)
      || !isManagedDeploymentIdentifier(operationId)
      || (targetTenantId !== undefined && !isManagedScopeIdentifier(targetTenantId))) {
      throw new Error('Source-unknown operation identifiers must be safe opaque path segments.');
    }
    const query = targetTenantId
      ? `?targetTenantId=${encodeURIComponent(targetTenantId)}`
      : '';
    return this.managedPublicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/apps/${encodeURIComponent(appKey)}/source-unknown/operations/${encodeURIComponent(operationId)}${query}`,
      'GET',
    );
  }

  async createTenant(data: {
    name: string;
    slug: string;
    parent?: string;
    domain?: string;
    usecase?: TenantUsecase;
    industry?: string;
    starterTemplate?: string;
    /** Root workspaces only; a child always inherits its parent's home region. */
    homeRegion?: TenantHomeRegion;
  }): Promise<Response> {
    if (data.parent) {
      return this.publicRequest(
        `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(data.parent)}/children`,
        'POST',
        {
          displayName: data.name,
          slug: data.slug,
          ...(data.domain ? { domain: data.domain } : {}),
          usecase: data.usecase || 'generic',
          ...(data.industry ? { industry: data.industry } : {}),
          ...(data.starterTemplate ? { starterTemplate: data.starterTemplate } : {}),
        },
      );
    }

    return this.publicRequest(`${PUBLIC_PLATFORM_PATH}/tenants`, 'POST', {
      displayName: data.name,
      slug: data.slug,
      ...(data.domain ? { domain: data.domain } : {}),
      usecase: data.usecase || 'generic',
      ...(data.homeRegion ? { homeRegion: data.homeRegion } : {}),
      ...(data.industry ? { industry: data.industry } : {}),
      ...(data.starterTemplate ? { starterTemplate: data.starterTemplate } : {}),
    });
  }

  async deleteTenant(
    tenantId: string,
    options: { forceHardPurge?: boolean; reason?: string; parentTenantId?: string } = {},
  ): Promise<Response> {
    const parentTenantId = options.parentTenantId;
    if (parentTenantId !== undefined) {
      if (!parentTenantId || parentTenantId.trim() !== parentTenantId || parentTenantId === tenantId) {
        throw new Error('Parent-authorized deletion requires a distinct, nonempty parent workspace ID.');
      }
      if (!options.forceHardPurge) {
        throw new Error('Parent-authorized deletion requires forceHardPurge.');
      }
      if (parentTenantId === 'system' || this.tenantId !== parentTenantId) {
        throw new Error('Parent-authorized deletion requires the API client workspace context to match the parent.');
      }
    }
    const body = options.forceHardPurge
      ? {
          forceHardPurge: true,
          confirmationTenantId: tenantId,
          reason: options.reason || 'eai tenant delete --force-hard-purge',
        }
      : undefined;
    return this.publicRequest(
      parentTenantId === undefined
        ? `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/delete`
        : `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(parentTenantId)}/children/${encodeURIComponent(tenantId)}/delete`,
      'POST',
      body,
    );
  }

  async bootstrapChildTenantAdmin(
    parentTenantId: string,
    childTenantId: string,
    body: ChildTenantBootstrapRequest,
  ): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(parentTenantId)}/children/${encodeURIComponent(childTenantId)}/bootstrap-admin`,
      'POST',
      body,
    );
  }

  async evaluateCapability(request: CapabilityEvaluationRequest): Promise<CapabilityDecision> {
    const response = await this.fetchPublic(`${this.baseUrl}${PUBLIC_PLATFORM_PATH}/capabilities/evaluate`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({
        tenant_id: request.tenantId,
        target_capability: request.targetCapability,
        requested_operation: request.requestedOperation || 'inspect',
      }),
    });

    if (!response.ok) {
      const context = await extractServerErrorContext(response);
      throw new PlatformAPIRequestError({
        operation: `POST ${PUBLIC_PLATFORM_PATH}/capabilities/evaluate (${request.targetCapability})`,
        status: response.status,
        statusText: response.statusText,
        serverMessage: context.serverMessage,
        serverCode: context.serverCode,
        requestId: context.requestId,
        rawBody: context.rawBody,
      });
    }

    return await response.json() as CapabilityDecision;
  }

  // --------------- Users ---------------

  async getUserMemberships(tenantId: string, oid: string): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/users/${encodeURIComponent(oid)}/memberships`,
      'GET',
    );
  }

  async provisionMe(): Promise<Response> {
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_IDENTITY_PATH}/me/provision`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({ tenant_id: this.tenantId }),
    });
  }

  async lookupUserByEmail(tenantId: string, email: string): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/users/by-email`,
      'GET',
      undefined,
      { email },
    );
  }

  async listCurrentUserTenants(): Promise<Response> {
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_IDENTITY_PATH}/tenants`, {
      method: 'GET',
      headers: await this.headers(),
      ...(this.requestOptions.publicRequestRedirect
        ? { redirect: this.requestOptions.publicRequestRedirect }
        : {}),
    });
  }

  async provisionUserToTenant(tenantId: string, userOid?: string): Promise<Response> {
    if (userOid) {
      return this.publicRequest(
        `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/users/${encodeURIComponent(userOid)}/provision`,
        'POST',
        { tenant_id: tenantId },
      );
    }

    const body: Record<string, string> = { tenant_id: tenantId };
    return this.fetchPublic(`${this.baseUrl}${PUBLIC_IDENTITY_PATH}/me/provision`, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify(body),
    });
  }

  async inviteTenantMember(tenantId: string, request: TenantMemberInviteRequest): Promise<Response> {
    const body: Record<string, string> = {
      email: request.email,
    };
    if (request.roleDefinitionId) {
      body.roleDefinitionId = request.roleDefinitionId;
    }
    if (request.role || !request.roleDefinitionId) {
      body.role = request.role || 'tenant-viewer';
    }
    if (request.firstName) body.firstName = request.firstName;
    if (request.lastName) body.lastName = request.lastName;
    if (request.message) body.message = request.message;
    if (request.redirectUri) body.redirectUri = request.redirectUri;

    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/members/invite`,
      'POST',
      body,
    );
  }

  async listTenantMembers(tenantId: string, options?: TenantMemberListOptions): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/members`,
      'GET',
      undefined,
      {
        page: options?.page,
        limit: options?.limit,
        sort: options?.sort,
        search: options?.search,
      },
    );
  }

  async listTenantRoleDefinitions(tenantId: string): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/role-definitions`,
      'GET',
    );
  }

  async updateTenantMemberRole(
    tenantId: string,
    memberId: string,
    request: TenantMemberRoleUpdateRequest,
  ): Promise<Response> {
    const body: Record<string, string> = {};
    if (request.roleDefinitionId) {
      body.roleDefinitionId = request.roleDefinitionId;
    }
    if (request.role || !request.roleDefinitionId) {
      body.role = request.role || 'tenant-viewer';
    }

    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(tenantId)}/members/${encodeURIComponent(memberId)}/roles`,
      'PATCH',
      body,
    );
  }

  // --------------- Provisioning ---------------

  async provisionEntraApp(request: {
    tenantId: string;
    appName: string;
    redirectUris: string[];
    existingClientId?: string;
    idempotent?: boolean;
    requireAppBinding?: boolean;
    localSigninBinding?: LocalSigninBinding;
    companySignIn?: boolean;
  }): Promise<ProvisionEntraAppResult> {
    if (request.localSigninBinding !== undefined) assertLocalSigninBinding(request.localSigninBinding, request.tenantId, request.appName);
    if (request.requireAppBinding && !request.localSigninBinding) {
      throw new Error('Scoped sign-in provisioning requires the current native enrollment binding.');
    }
    const binding = request.localSigninBinding ? { ...request.localSigninBinding } : undefined;
    const body = {
      tenant_id: request.tenantId,
      app_name: request.appName,
      redirect_uris: request.redirectUris,
      ...(request.existingClientId ? { existing_client_id: request.existingClientId } : {}),
      idempotent: request.idempotent ?? false,
      ...(binding ? { require_app_binding: true, localSigninBinding: binding } : {}),
      ...(request.companySignIn ? { companySignIn: true } : {}),
    };

    const endpoint = `${PUBLIC_PLATFORM_PATH}/provisioning/entra-apps`;
    const url = `${this.baseUrl}${endpoint}`;
    const res = await this.fetchPublic(url, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const ctx = await extractServerErrorContext(res);
      let payload: unknown;
      try { payload = JSON.parse(ctx.rawBody) as unknown; } catch { payload = undefined; }
      const diagnostics = safePlatformDiagnostics(res.status, payload, res.headers);
      throw new PlatformAPIRequestError({
        operation: 'Entra app provisioning',
        status: res.status,
        statusText: res.statusText,
        ...ctx,
        ...(binding ? { serverMessage: undefined, rawBody: undefined } : {}),
        serverCode: diagnostics.code,
        requestId: diagnostics.requestId,
        supportReference: diagnostics.supportReference,
        registrationId: diagnostics.registrationId,
      });
    }

    const data = await res.json() as {
      client_id?: string;
      client_secret?: string | null;
      clientId?: string;
      clientSecret?: string | null;
      existing?: boolean;
      scopes?: unknown;
      redirect_uris?: unknown;
      redirectUris?: unknown;
      environment?: unknown;
      tenant_id?: unknown;
      tenantId?: unknown;
      tenant_authorization?: unknown;
      tenantAuthorization?: unknown;
      signin_completeness?: unknown;
      signinCompleteness?: unknown;
      objectId?: unknown;
      object_id?: unknown;
      localSignin?: unknown;
      local_signin?: unknown;
      companySignIn?: unknown;
      company_sign_in?: unknown;
    };
    const clientId = data.clientId ?? data.client_id;
    const objectId = data.objectId ?? data.object_id;
    const nativeReceipt = localSigninReceipt(data.localSignin ?? data.local_signin);

    if (typeof clientId !== 'string' || clientId.trim() === ''
      || (request.localSigninBinding && (!nativeReceipt || typeof objectId !== 'string' || !CREDENTIAL_UUID.test(objectId)
        || (data.clientSecret ?? data.client_secret ?? null) !== null
        || readStringField(data as Record<string, unknown>, 'appName', 'app_name') !== request.appName
        || readStringField(data as Record<string, unknown>, 'tenantId', 'tenant_id') !== request.tenantId))) {
      throw new PlatformAPIRequestError({
        operation: 'Entra app provisioning',
        status: res.status,
        statusText: 'Invalid provisioning response',
      });
    }

    const toStringArray = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : [];

    // Reject malformed scope metadata instead of silently persisting a filtered subset.
    const scopes = data.scopes;
    if ('scopes' in data && (!Array.isArray(scopes) || scopes.some(value => typeof value !== 'string' || value.trim() === ''))) {
      throw new PlatformAPIRequestError({
        operation: 'Entra app provisioning',
        status: res.status,
        statusText: 'Invalid provisioning response',
      });
    }

    const signinCompleteness = parseSigninCompleteness(data.signinCompleteness ?? data.signin_completeness, Boolean(binding));
    return {
      appName: readStringField(data as Record<string, unknown>, 'appName', 'app_name'),
      clientId,
      clientSecret: data.clientSecret ?? data.client_secret ?? null,
      existing: Boolean(data.existing),
      scopes: (scopes as string[] | undefined) ?? [],
      redirectUris: toStringArray(data.redirectUris ?? data.redirect_uris),
      environment: typeof data.environment === 'string' ? data.environment : null,
      tenantId: typeof (data.tenantId ?? data.tenant_id) === 'string'
        ? (data.tenantId ?? data.tenant_id) as string
        : null,
      tenantAuthorization: parseTenantAuthorization(data.tenantAuthorization ?? data.tenant_authorization),
      signinCompleteness,
      ...(typeof objectId === 'string' ? { objectId } : {}),
      ...(nativeReceipt ? { localSignin: nativeReceipt } : {}),
      ...(typeof (data.companySignIn ?? data.company_sign_in) === 'boolean'
        ? { companySignIn: (data.companySignIn ?? data.company_sign_in) as boolean }
        // PublicAPI names the requested flow, adding a note when the app stayed elsewhere; only a reported bind confirms it.
        : request.companySignIn && readStringField(data as Record<string, unknown>, 'signinFlow', 'signin_flow')
          ? { companySignIn: !readStringField(data as Record<string, unknown>, 'signinFlowNote', 'signin_flow_note')
              && signinCompleteness?.signinFlowBound === true }
          : {}),
    };
  }

  /** Move an app that already has sign-in to the company sign-in page or back (tenant admin of this workspace). */
  async moveAppSigninFlow(appKey: string, companySignIn: boolean): Promise<Response> {
    return this.publicRequest(
      `${PUBLIC_PLATFORM_PATH}/tenants/${encodeURIComponent(this.tenantId)}/apps/${encodeURIComponent(appKey)}/signin-flow`,
      'POST',
      { companySignIn },
    );
  }

  async rotateEntraAppSecret(request: {
    tenantId: string;
    clientId: string;
    appName?: string;
    localSigninBinding?: LocalSigninBinding;
    reissue?: boolean;
    expectedCredentialKeyId?: string;
  }): Promise<RotateEntraSecretResult> {
    if (request.localSigninBinding !== undefined) {
      assertLocalSigninBinding(request.localSigninBinding, request.tenantId, request.appName);
      if ((request.reissue !== undefined && typeof request.reissue !== 'boolean')
        || (request.reissue === true ? typeof request.expectedCredentialKeyId !== 'string'
          || !CREDENTIAL_UUID.test(request.expectedCredentialKeyId) : request.expectedCredentialKeyId !== undefined)) {
        throw new Error('Credential reissue requires the fresh native issued-key receipt; first issuance must not provide an expected key.');
      }
    } else if (request.reissue !== undefined || request.expectedCredentialKeyId !== undefined) {
      throw new Error('Credential reissue requires the exact current enrollment binding.');
    }
    const binding = request.localSigninBinding ? { ...request.localSigninBinding } : undefined;
    const response = await this.fetchPublic(
      `${this.baseUrl}${PUBLIC_PLATFORM_PATH}/provisioning/entra-apps/${encodeURIComponent(request.clientId)}/rotate-secret`,
      {
        method: 'POST',
        headers: await this.headers(),
        body: JSON.stringify({ tenant_id: request.tenantId, ...(request.appName ? { app_name: request.appName } : {}),
          ...(binding ? { localSigninBinding: binding, reissue: request.reissue ?? false,
            ...(request.expectedCredentialKeyId ? { expectedCredentialKeyId: request.expectedCredentialKeyId } : {}) } : {}) }),
      },
    );

    if (!response.ok) {
      const context = await extractServerErrorContext(response);
      let payload: unknown;
      try { payload = JSON.parse(context.rawBody) as unknown; } catch { payload = undefined; }
      const diagnostics = safePlatformDiagnostics(response.status, payload, response.headers);
      throw new PlatformAPIRequestError({
        operation: 'Entra app secret rotation',
        status: response.status,
        statusText: response.statusText,
        ...context,
        ...(binding ? { serverMessage: undefined, rawBody: undefined } : {}),
        serverCode: diagnostics.code,
        requestId: diagnostics.requestId,
        supportReference: diagnostics.supportReference,
        rotationFailure: diagnostics.rotationFailure,
        registrationId: diagnostics.registrationId,
      });
    }

    const invalidRotation = (): PlatformAPIRequestError => new PlatformAPIRequestError({
      operation: 'Entra app secret rotation', status: response.status, statusText: 'Invalid secret rotation response',
      serverCode: 'ENTRA_ROTATION_FAILED', rotationFailure: { reason: 'outcome_unknown', outcome: 'unknown', retryable: false },
    });
    let rawData: unknown;
    try { rawData = await response.json(); } catch { throw invalidRotation(); }
    if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) throw invalidRotation();
    const data = rawData as Record<string, unknown>;
    const clientId = readStringField(data, 'clientId', 'client_id');
    const clientSecret = readStringField(data, 'clientSecret', 'client_secret');
    const tenantId = readStringField(data, 'tenantId', 'tenant_id');
    const appName = readStringField(data, 'appName', 'app_name');
    const credentialKeyId = readStringField(data, 'credentialKeyId', 'credential_key_id');
    const nativeReceipt = localSigninReceipt(data.localSignin ?? data.local_signin);
    if (!clientId || !clientSecret || clientId !== request.clientId || tenantId !== request.tenantId
      || (request.appName !== undefined && appName !== request.appName)
      || (request.localSigninBinding && (!credentialKeyId || !CREDENTIAL_UUID.test(credentialKeyId)
        || !nativeReceipt || nativeReceipt.stage !== 'credential-issued' || nativeReceipt.credentialKeyId !== credentialKeyId))) {
      throw invalidRotation();
    }

    return {
      appName,
      clientId,
      clientSecret,
      tenantId,
      expiresAt: readStringField(data, 'expiresAt', 'expires_at'),
      ...(credentialKeyId ? { credentialKeyId } : {}),
      ...(nativeReceipt ? { localSignin: nativeReceipt } : {}),
    };
  }

  async deprovisionEntraApp(request: {
    tenantId: string;
    clientId: string;
    deleteRegistration?: boolean;
  }): Promise<DeprovisionEntraAppResult> {
    const response = await this.fetchPublic(
      `${this.baseUrl}${PUBLIC_PLATFORM_PATH}/provisioning/entra-apps/${encodeURIComponent(request.clientId)}`,
      {
        method: 'DELETE',
        headers: await this.headers(),
        body: JSON.stringify({
          tenant_id: request.tenantId,
          delete_registration: request.deleteRegistration ?? true,
        }),
      },
    );

    if (!response.ok) {
      const payload: unknown = await response.json().catch(() => undefined);
      const diagnostics = safePlatformDiagnostics(response.status, payload, response.headers);
      throw new PlatformAPIRequestError({
        operation: 'Entra app deprovisioning',
        status: response.status,
        statusText: response.statusText,
        serverCode: diagnostics.code,
        requestId: diagnostics.requestId,
        supportReference: diagnostics.supportReference,
      });
    }

    const invalidResponse = (): PlatformAPIRequestError => new PlatformAPIRequestError({
      operation: 'Entra app deprovisioning',
      status: response.status,
      statusText: 'Invalid deprovision response',
    });
    let rawData: unknown;
    try { rawData = await response.json(); } catch { throw invalidResponse(); }
    if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) throw invalidResponse();
    const data = rawData as Record<string, unknown>;
    const clientId = readEntraReceiptField(data, 'clientId', 'client_id');
    const tenantId = readEntraReceiptField(data, 'tenantId', 'tenant_id');
    const authorization = readEntraReceiptField(data, 'tenantDeauthorization', 'tenant_deauthorization');
    if (!authorization || typeof authorization !== 'object' || Array.isArray(authorization)) throw invalidResponse();
    const summary = authorization as Record<string, unknown>;
    const removed = summary.removed;
    const alreadyAbsent = readEntraReceiptField(summary, 'alreadyAbsent', 'already_absent');
    const appRegistrationFound = readEntraReceiptField(data, 'appRegistrationFound', 'app_registration_found');
    const appRegistrationDeleted = readEntraReceiptField(data, 'appRegistrationDeleted', 'app_registration_deleted');
    const appRegistrationAlreadyAbsent = readEntraReceiptField(data, 'appRegistrationAlreadyAbsent', 'app_registration_already_absent');
    const appRegistrationAbsenceVerified = readEntraReceiptField(data, 'appRegistrationAbsenceVerified', 'app_registration_absence_verified');
    const deleteRegistration = request.deleteRegistration ?? true;
    if (clientId !== request.clientId || tenantId !== request.tenantId
      || typeof removed !== 'boolean' || typeof alreadyAbsent !== 'boolean' || removed === alreadyAbsent
      || typeof appRegistrationFound !== 'boolean' || typeof appRegistrationDeleted !== 'boolean'
      || typeof appRegistrationAlreadyAbsent !== 'boolean' || typeof appRegistrationAbsenceVerified !== 'boolean'
      || (deleteRegistration
        ? !appRegistrationAbsenceVerified || appRegistrationDeleted === appRegistrationAlreadyAbsent
          || (appRegistrationDeleted && !appRegistrationFound)
        : appRegistrationDeleted || appRegistrationAlreadyAbsent || appRegistrationAbsenceVerified)) {
      throw invalidResponse();
    }

    return {
      clientId,
      tenantId,
      tenantDeauthorization: { removed, alreadyAbsent },
      appRegistrationFound,
      appRegistrationDeleted,
      appRegistrationAlreadyAbsent,
      appRegistrationAbsenceVerified,
    };
  }
}

/**
 * AdminAPI's per-step rollup of the post-provision sign-in wiring it
 * performed against MS Graph (requiredResourceAccess merge, admin consent,
 * preAuthorizedApplications). PublicAPI relays this verbatim. `signin_ready`
 * is True only when every step the user-session sign-in path depends on
 * landed; False is the silent-failure pattern that produces AADSTS650057
 * the moment an app's BFF proxy tries to call PublicAPI.
 */
export interface SigninCompletenessSummary {
  graphPermsAdded: boolean;
  publicapiPermsAdded: boolean;
  consentGranted: boolean;
  publicapiPreauthorized: boolean;
  signinFlowBound: boolean | null;
  signinReady: boolean;
  warnings: string[];
}

export interface TenantAuthorizationSummary {
  added: boolean;
  alreadyAuthorized: boolean;
  warning: string | null;
}

function parseTenantAuthorization(value: unknown): TenantAuthorizationSummary | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const v = value as Record<string, unknown>;
  const warning = v.warning;
  return {
    added: Boolean(v.added),
    alreadyAuthorized: Boolean(v.already_authorized ?? v.alreadyAuthorized),
    warning: typeof warning === 'string' && warning.trim() !== '' ? warning : null,
  };
}

function parseSigninCompleteness(value: unknown, native = false): SigninCompletenessSummary | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const v = value as Record<string, unknown>;
  const warnings = Array.isArray(v.warnings)
    ? v.warnings.filter((w): w is string => typeof w === 'string')
    : [];
  const graphPermsAdded = (v.graph_perms_added ?? v.graphPermsAdded) === true;
  const publicapiPermsAdded = (v.publicapi_perms_added ?? v.publicapiPermsAdded) === true;
  const consentGranted = (v.consent_granted ?? v.consentGranted) === true;
  const publicapiPreauthorized = (v.publicapi_preauthorized ?? v.publicapiPreauthorized) === true;
  const flow = v.signin_flow_bound ?? v.signinFlowBound;
  const signinFlowBound = typeof flow === 'boolean' ? flow : null;
  return {
    graphPermsAdded, publicapiPermsAdded, consentGranted, publicapiPreauthorized, signinFlowBound,
    // Native setup confirms all six exact booleans; legacy deployments retain their historical optional metadata.
    signinReady: graphPermsAdded && publicapiPermsAdded && consentGranted && publicapiPreauthorized
      && (native ? signinFlowBound === true && (v.signin_ready ?? v.signinReady) === true
        : signinFlowBound !== false && (v.signin_ready ?? v.signinReady) !== false),
    warnings,
  };
}
