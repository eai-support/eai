import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Ora } from "ora";
import type {
  ManagedDeploymentOperationResponse,
  PlatformAPIClient,
} from "../lib/api.js";
import type { CommandContext } from "../lib/context.js";
import { readManagedPublicResponseText } from "../lib/api.js";
import { isManagedScopeIdentifier } from "../lib/eai-managed-identifiers.js";
import type { CliManagedSourceScope } from "../lib/eai-managed-source-client.js";
import type { ManagedDeployState } from "../lib/eai-managed-deploy.js";

const exec = promisify(execFile);
export const DEFAULT_TIMEOUT_SECONDS = 1_200;
export const POLL_INTERVALS_MS = [2_000, 3_000, 5_000, 10_000] as const;
export const MANAGED_DEPLOY_ENVIRONMENTS = new Set([
  "preview",
  "dev",
  "test",
  "prod",
]);
export const NEW_SOURCE_OPERATION_ACTION =
  "Start a new EAI managed deployment with --repo and --installation-id, without --resume or --retry, to issue a fresh source operation and nonce.";

export type ManagedDeployCommandRunner = (
  command: string,
  args: string[],
  cwd?: string,
) => Promise<string>;

export interface ManagedDeployOptions {
  target: string;
  tenantId: string;
  targetTenantId?: string;
  repo?: string;
  source?: string;
  allowIgnoredFile?: readonly string[];
  githubLinkSession?: string;
  installationId?: string;
  branch: string;
  workflow: string;
  environment: string;
  commit?: string;
  resume?: string;
  retry?: string;
  recoverFailedReview?: string;
  recoverFailedDeploy?: string;
  workflowRunId?: string;
  wait: boolean;
  timeout: string;
  format: string;
  json?: boolean;
}

export interface ManagedDeployExecutionContext {
  context: CommandContext;
  client: PlatformAPIClient;
  managedScope: CliManagedSourceScope;
  options: ManagedDeployOptions;
  appKey: string;
  targetTenantId: string;
  workflowPath: string;
  timeoutSeconds: number;
  format: string;
  spinner: Ora | null;
  retryState?: ManagedDeployState;
  missingCliSourceRetryAuthority?: boolean;
  recoveryOperation?: ManagedDeploymentOperationResponse;
}

export interface VerifiedGitHubActor {
  id: number;
  login: string;
}

export class ManagedDeployFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly nextAction: string,
    /** Lets a waiting status poll tell a transient answer from a final one; it is never printed. */
    readonly httpStatus?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export function fail(code: string, message: string, nextAction: string, httpStatus?: number, options?: ErrorOptions): never {
  throw new ManagedDeployFailure(code, message, nextAction, httpStatus, options);
}

/**
 * A timed-out read cannot justify redispatch or replacement of the original authority. A caller that
 * knows the exact observe-only command passes it, so the next step is to look, not to act.
 */
export function failOperationReadTimeout(
  operationId: string, message: string, options: { resumeCommand?: string; cause?: unknown } = {},
): never {
  fail(
    "SOURCE_OPERATION_TIMEOUT", message,
    options.resumeCommand
      ? `Keep the original recovery receipt and continue observing with: ${options.resumeCommand}; do not dispatch a duplicate workflow.`
      : `Keep the original recovery receipt and use --retry ${operationId} against its saved gateway; do not dispatch a duplicate workflow.`,
    undefined, options.cause === undefined ? undefined : { cause: options.cause },
  );
}

export async function run(
  command: string,
  args: string[],
  cwd?: string,
): Promise<string> {
  try {
    const { stdout } = await exec(command, args, { cwd });
    return stdout.trim();
  } catch (error) {
    const stderr =
      typeof error === "object" && error !== null && "stderr" in error
        ? String((error as { stderr?: unknown }).stderr || "").trim()
        : "";
    throw new Error(
      stderr || (error instanceof Error ? error.message : String(error)),
      { cause: error },
    );
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A managed body deadline propagates before parsing or accepting any partial operation. */
export async function responsePayload(
  response: Response,
): Promise<Record<string, unknown>> {
  const raw = await readManagedPublicResponseText(response);
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return isRecord(value) ? value : { value };
  } catch {
    return { message: raw };
  }
}

export function apiMessage(
  payload: Record<string, unknown>,
  fallback: string,
): string {
  if (typeof payload.message === "string") return payload.message;
  if (typeof payload.detail === "string") return payload.detail;
  if (isRecord(payload.detail) && typeof payload.detail.message === "string")
    return payload.detail.message;
  return fallback;
}

export function apiErrorCode(
  payload: Record<string, unknown>,
): string | undefined {
  if (typeof payload.code === "string" && payload.code.trim())
    return payload.code.trim();
  if (typeof payload.error === "string" && payload.error.trim())
    return payload.error.trim();
  if (
    isRecord(payload.error) &&
    typeof payload.error.code === "string" &&
    payload.error.code.trim()
  ) {
    return payload.error.code.trim();
  }
  if (isRecord(payload.detail)) {
    if (
      typeof payload.detail.error === "string" &&
      payload.detail.error.trim()
    ) {
      return payload.detail.error.trim();
    }
    if (typeof payload.detail.code === "string" && payload.detail.code.trim()) {
      return payload.detail.code.trim();
    }
  }
  return undefined;
}

const REPO_SLUG_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
const INSTALLATION_ID_PATTERN = /^[1-9]\d{0,18}$/;

function safeNextActionTenantId(tenantId: string): string {
  const trimmed = tenantId.trim();
  return isManagedScopeIdentifier(trimmed) ? trimmed : "<tenant-id>";
}

function safeNextActionRepo(repo: string): string {
  const trimmed = repo.trim();
  return REPO_SLUG_PATTERN.test(trimmed) ? trimmed : "<owner/repo>";
}

function safeNextActionInstallationId(
  installationId?: string | number,
): string {
  if (typeof installationId === "number") {
    return Number.isSafeInteger(installationId) && installationId > 0
      ? String(installationId)
      : "<installation-id>";
  }
  if (typeof installationId === "string") {
    const trimmed = installationId.trim();
    return INSTALLATION_ID_PATTERN.test(trimmed)
      ? trimmed
      : "<installation-id>";
  }
  return "<installation-id>";
}

export function repositoryNextAction(
  status: number,
  message: string,
  tenantId: string,
  repo: string,
  errorCode?: string,
  installationId?: string | number,
): string {
  const normalized = message.toLowerCase();
  const normalizedCode = (errorCode ?? "").trim().toUpperCase();
  const displayTenant = safeNextActionTenantId(tenantId);
  const displayRepo = safeNextActionRepo(repo);
  const installFlag = safeNextActionInstallationId(installationId);
  const connectAction = `Bind the GitHub App installation to tenant ${displayTenant} with \`eai deploy github connect --tenant-id ${displayTenant} --installation-id ${installFlag} --repo ${displayRepo}\` or in Admin Portal deployment settings, then retry.`;
  const installAction = `Install the EAI GitHub App for ${displayRepo}, then retry with the exact installation ID.`;
  if (status === 401)
    return "Run `eai login`, confirm the account with `eai whoami`, then retry.";
  if (status < 500) {
    if (normalizedCode === "GITHUB_CONNECTION_NOT_AUTHORIZED") {
      return connectAction;
    }
    if (
      normalizedCode === "GITHUB_REPOSITORY_NOT_AUTHORIZED" ||
      normalizedCode === "GITHUB_REPOSITORY_AUTHORITY_MISMATCH"
    ) {
      return installAction;
    }
    const hasConflictingNonConnectionCode =
      normalizedCode.length > 0 &&
      normalizedCode !== "FORBIDDEN" &&
      normalizedCode !== "HTTP_403";
    const isGitHubConnectionMessage =
      normalized.includes("github_connection_not_authorized") ||
      normalized.includes("github-connection") ||
      normalized.includes("github connection") ||
      (normalized.includes("connection") && normalized.includes("github"));
    if (!hasConflictingNonConnectionCode && isGitHubConnectionMessage) {
      return connectAction;
    }
    if (
      (!hasConflictingNonConnectionCode ||
        normalizedCode.startsWith("GITHUB_")) &&
      normalized.includes("installation")
    ) {
      return installAction;
    }
  }
  if (status === 403 && normalized.includes("tenant")) {
    return `Select an account with access to tenant ${displayTenant}, then run \`eai whoami\` and retry.`;
  }
  if (status === 403)
    return "Ask a tenant administrator for app-source permission, then retry.";
  return "Use the returned request ID to inspect PublicAPI and AdminAPI, then retry the same command.";
}

export async function requireApiSuccess(
  response: Response,
  code: string,
  nextAction: (payload: Record<string, unknown>, status: number) => string,
): Promise<Record<string, unknown>> {
  const payload = await responsePayload(response);
  if (!response.ok) {
    fail(
      code,
      apiMessage(payload, `${response.status} ${response.statusText}`),
      nextAction(payload, response.status),
      response.status,
    );
  }
  return payload;
}
