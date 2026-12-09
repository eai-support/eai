import {
  EAI_MANAGED_WORKFLOW_PATH,
  parseGitHubRepository,
  requireBranch,
  requireCommitSha,
  requireInstallationId,
  requireWorkflowPath,
} from "../lib/eai-managed-deploy.js";
import type { ManagedDeploymentOperationResponse } from "../lib/api.js";
import {
  isManagedScopeIdentifier,
  requireManagedDeploymentIdentifier,
} from "../lib/eai-managed-identifiers.js";
import {
  MANAGED_DEPLOY_ENVIRONMENTS,
  fail,
  isRecord,
  type ManagedDeployOptions,
} from "./eai-managed-deploy-contract.js";

export const RECOVERY_SOURCE_OPTIONS = [
  "repo", "installationId", "branch", "workflow", "commit", "githubLinkSession",
] as const;

/** Explicit recovery hints must agree with the server's independently sealed setup. */
export function requireRecoverySourceOptions(
  options: ManagedDeployOptions,
  supplied: ReadonlyArray<(typeof RECOVERY_SOURCE_OPTIONS)[number]>,
  operation: ManagedDeploymentOperationResponse,
): void {
  const setup = isRecord(operation.setup) ? operation.setup : {};
  const repo = isRecord(setup.repo) ? setup.repo : undefined;
  const expectedRepo = repo && typeof repo.owner === "string" && typeof repo.name === "string"
    ? `${repo.owner}/${repo.name}`.toLowerCase()
    : undefined;
  for (const option of supplied) {
    let expected: unknown;
    let actual: unknown;
    switch (option) {
      case "repo":
        expected = expectedRepo;
        actual = parseGitHubRepository(options.repo!).slug.toLowerCase();
        break;
      case "installationId":
        expected = setup.installationId === undefined ? undefined : String(setup.installationId);
        actual = String(requireInstallationId(options.installationId!));
        break;
      case "branch":
        expected = setup.ref;
        actual = `refs/heads/${requireBranch(options.branch)}`;
        break;
      case "workflow":
        expected = setup.workflowPath;
        actual = options.workflow;
        break;
      case "commit":
        expected = setup.commitSha;
        actual = requireCommitSha(options.commit!);
        break;
      case "githubLinkSession":
        expected = setup.githubLinkSessionId;
        actual = options.githubLinkSession;
        break;
    }
    if (typeof expected !== "string" || !expected || expected !== actual) {
      fail(
        "RECOVERY_OPTION_MISMATCH",
        `Explicit recovery option ${option} does not match the sealed operation setup.`,
        "Omit new-source options or use the exact values recorded by the original operation; recovery cannot change its source authority.",
      );
    }
  }
}

export interface ValidatedManagedDeployInput {
  appKey: string;
  targetTenantId: string;
  workflowPath: string;
  timeoutSeconds: number;
  resumeOperationId?: string;
  retryOperationId?: string;
  recoverReviewOperationId?: string;
  recoverDeployOperationId?: string;
  workflowRunId?: number;
}

export function validateManagedSourceRepositoryChoice(
  source: string | undefined,
  options: ManagedDeployOptions,
): void {
  if (source === "eai-managed" && (options.repo || options.installationId || options.commit || options.branch !== "main")) {
    fail(
      "SOURCE_CHOICE_CONFLICT",
      "EAI derives the maintained repository, branch and merged commit.",
      "Omit --repo, --installation-id, --branch and --commit for EAI-maintained local source.",
    );
  }
}

function validateRecoveryOperationOption(
  flag: "--recover-failed-review" | "--recover-failed-deploy",
  operationId: string,
  options: ManagedDeployOptions,
): void {
  if (!/^cli-managed-[a-f0-9]{32}$/.test(operationId)) {
    fail(
      "SOURCE_OPERATION_ID_INVALID",
      `${flag} needs an exact ${flag === "--recover-failed-review" ? "EAI-maintained" : "CLI-managed"} operation ID.`,
      "Use the cli-managed-... operation ID returned by the earlier publish.",
    );
  }
  if (
    options.source !== undefined ||
    options.repo !== undefined ||
    options.githubLinkSession !== undefined ||
    options.installationId !== undefined ||
    options.commit !== undefined ||
    options.branch !== "main"
  ) {
    fail(
      "RECOVERY_OPTION_CONFLICT",
      `${flag} uses the source recorded by the exact operation.`,
      `Omit --source, --repo, --github-link-session, --installation-id, --branch and --commit when recovering a failed ${flag === "--recover-failed-review" ? "review" : "deployment"}.`,
    );
  }
}

/** Reject unsafe caller-controlled scope, recovery and repository identifiers before authentication or I/O. */
export function validateManagedDeployInput(
  appKeyValue: string,
  options: ManagedDeployOptions,
): ValidatedManagedDeployInput {
  if (options.target !== "eai") {
    fail(
      "HOSTING_TARGET_INVALID",
      "This command supports --target eai.",
      "Use the existing deploy commands for customer-owned hosting.",
    );
  }
  if (!isManagedScopeIdentifier(options.tenantId)) {
    fail(
      "TENANT_ID_INVALID",
      "--tenant-id must be a safe exact managed-deployment scope.",
      "Use the exact app-scope tenant shown by `eai tenant list --format json`.",
    );
  }
  if (options.resume && options.retry) {
    fail(
      "DEPLOY_MODE_CONFLICT",
      "--resume and --retry cannot be used together.",
      "Choose one exact operation action.",
    );
  }
  if (options.recoverFailedReview !== undefined && (options.resume || options.retry)) {
    fail(
      "DEPLOY_MODE_CONFLICT",
      "--recover-failed-review cannot be combined with --resume or --retry.",
      "Recover the failed review first, then publish again without an operation ID.",
    );
  }
  if (options.recoverFailedDeploy !== undefined && (options.resume || options.retry || options.recoverFailedReview !== undefined)) {
    fail(
      "DEPLOY_MODE_CONFLICT",
      "--recover-failed-deploy cannot be combined with --resume, --retry, or --recover-failed-review.",
      "Recover the failed deployment first, then publish again without an operation ID.",
    );
  }
  if (options.recoverFailedReview !== undefined) {
    validateRecoveryOperationOption("--recover-failed-review", options.recoverFailedReview, options);
  }
  if (options.recoverFailedDeploy !== undefined) {
    validateRecoveryOperationOption("--recover-failed-deploy", options.recoverFailedDeploy, options);
  }
  if (options.workflowRunId !== undefined && options.recoverFailedDeploy === undefined) {
    fail(
      "RECOVERY_OPTION_CONFLICT",
      "--workflow-run-id can only be used with --recover-failed-deploy.",
      "Pass --recover-failed-deploy <operation-id> with --workflow-run-id, or omit --workflow-run-id.",
    );
  }
  let workflowRunId: number | undefined;
  if (options.workflowRunId !== undefined) {
    const parsedRunId = /^[1-9][0-9]*$/.test(options.workflowRunId) ? Number(options.workflowRunId) : Number.NaN;
    if (!Number.isSafeInteger(parsedRunId) || parsedRunId < 1) {
      fail(
        "WORKFLOW_RUN_ID_INVALID",
        "--workflow-run-id must be a positive integer GitHub Actions workflow run ID.",
        "Pass the numeric run ID from the failed GitHub Actions deployment workflow, or omit --workflow-run-id for EAI-maintained apps.",
      );
    }
    workflowRunId = parsedRunId;
  }
  let resumeOperationId: string | undefined;
  let retryOperationId: string | undefined;
  try {
    resumeOperationId = options.resume === undefined
      ? undefined
      : requireManagedDeploymentIdentifier(options.resume, "--resume operation ID");
    retryOperationId = options.retry === undefined
      ? undefined
      : requireManagedDeploymentIdentifier(options.retry, "--retry operation ID");
  } catch (error) {
    fail(
      "SOURCE_OPERATION_ID_INVALID",
      error instanceof Error ? error.message : String(error),
      "Use the exact operation ID returned by the managed deployment command.",
    );
  }
  if (
    options.source &&
    !["eai-managed", "customer-owned"].includes(options.source)
  ) {
    fail(
      "SOURCE_CHOICE_INVALID",
      "Choose --source eai-managed or --source customer-owned.",
      "Use the source mode recorded by the exact operation.",
    );
  }
  if (options.allowIgnoredFile?.length &&
    (options.source !== "eai-managed" || options.resume !== undefined || options.recoverFailedReview !== undefined || options.recoverFailedDeploy !== undefined)) {
    fail(
      "SOURCE_CHOICE_CONFLICT",
      "--allow-ignored-file applies to EAI-maintained source publication and upload retries.",
      "Use --source eai-managed when publishing or retrying with --allow-ignored-file.",
    );
  }
  validateManagedSourceRepositoryChoice(options.source, options);
  if (
    ((!options.resume && !options.retry) || options.source === "eai-managed") &&
    !MANAGED_DEPLOY_ENVIRONMENTS.has(options.environment)
  ) {
    fail(
      "DEPLOY_ENVIRONMENT_INVALID",
      "Managed deployment supports preview, dev, test, or prod.",
      "Choose a supported environment before registering the source operation.",
    );
  }
  if (options.repo) parseGitHubRepository(options.repo);
  const appKey = appKeyValue.trim();
  if (!/^[a-z0-9][a-z0-9.-]{1,62}$/.test(appKey)) {
    fail(
      "APP_KEY_INVALID",
      "App key must use lowercase letters, numbers, dots, and hyphens.",
      "Use the exact app key shown by `eai app list --format json`.",
    );
  }
  const workflowPath = requireWorkflowPath(options.workflow);
  if (workflowPath !== EAI_MANAGED_WORKFLOW_PATH) {
    fail(
      "WORKFLOW_PATH_INVALID",
      `Managed deployment requires ${EAI_MANAGED_WORKFLOW_PATH}.`,
      "Remove --workflow or use the canonical path.",
    );
  }
  const timeoutSeconds = Number(options.timeout);
  if (
    !Number.isFinite(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > 7_200
  ) {
    fail(
      "DEPLOY_TIMEOUT_INVALID",
      "--timeout must be between 1 and 7200 seconds.",
      "Choose a bounded wait time and retry.",
    );
  }
  const targetTenantId = options.targetTenantId?.trim();
  if (!targetTenantId) {
    fail(
      "TARGET_TENANT_REQUIRED",
      "--target-tenant-id is required for every managed deployment, including same-tenant deployment.",
      "Pass the exact runtime tenant. For same-tenant deployment, repeat the --tenant-id value.",
    );
  }
  if (!isManagedScopeIdentifier(targetTenantId)) {
    fail(
      "TARGET_TENANT_INVALID",
      "--target-tenant-id must be a safe exact managed-deployment identifier.",
      "Use the exact runtime tenant ID without paths, query text, or delimiters.",
    );
  }
  return {
    appKey,
    targetTenantId,
    workflowPath,
    timeoutSeconds,
    resumeOperationId,
    retryOperationId,
    recoverReviewOperationId: options.recoverFailedReview,
    recoverDeployOperationId: options.recoverFailedDeploy,
    workflowRunId,
  };
}
