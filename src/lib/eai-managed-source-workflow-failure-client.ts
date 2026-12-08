import { stripVTControlCharacters } from "node:util";
import {
  PlatformAPIClient,
  readManagedPublicResponseTextBounded,
  type CliManagedDeploymentWorkflowFailureRequest,
} from "./api.js";
import { ManagedSourceError } from "./eai-managed-source.js";
import { CLI_MANAGED_SOURCE_OPERATION_ID } from "./eai-managed-identifiers.js";
import type {
  CliManagedDeploymentWorkflowFailure,
  CliManagedSourceOperation,
  CliManagedSourceScope,
} from "./eai-managed-source-client-types.js";
import {
  responseOperation,
  validateCliManagedSourceOperation,
} from "./eai-managed-source-operation-client.js";
import { sourceConflictGuidance } from "./eai-managed-template-requirement.js";
import { redactSupportText } from "./support-redaction.js";

export const DEPLOYMENT_WORKFLOW_FAILURE_CODE = "deployment_workflow_failed";
export const WORKFLOW_FAILURE_REQUEST_SCHEMA_VERSION =
  "eai.cli_managed_deployment_workflow_failure_request.v1";
export const WORKFLOW_FAILURE_SCHEMA_VERSION =
  "eai.cli_managed_deployment_workflow_failure.v1";

const GITHUB_LINK_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RECEIPT_SHA256 = /^(?:sha256:)?[a-f0-9]{64}$/;
const STRICT_ISO_8601_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_RECOVERY_RESPONSE_BYTES = 32 * 1024;
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/gu;
const C1_CSI_SEQUENCE = /\u009b[0-?]*[ -/]*[@-~]/g;

const WORKFLOW_FAILURE_REFUSAL_GUIDANCE: Readonly<
  Record<
    string,
    {
      readonly message: string;
      readonly nextAction: (operationId: string) => string;
    }
  >
> = {
  CLI_MANAGED_WORKFLOW_FAILURE_MISMATCH: {
    message:
      "The deployment workflow failure details did not match the recorded operation or GitHub workflow run.",
    nextAction: (operationId) =>
      `Preserve operation ${operationId} and inspect it with --resume ${operationId} before retrying recovery.`,
  },
  CLI_MANAGED_WORKFLOW_FAILURE_AUTHORITY_MISMATCH: {
    message:
      "The operation's repository authority did not match the deployment workflow recovery request.",
    nextAction: (operationId) =>
      `Inspect operation ${operationId} with --resume ${operationId} and verify whether --workflow-run-id is required for this repository.`,
  },
  CLI_MANAGED_WORKFLOW_FAILURE_FORBIDDEN: {
    message:
      "Your signed-in account is not authorized to recover this failed deployment workflow.",
    nextAction: () =>
      "Sign in as the original EAI actor or a tenant administrator, confirm with `eai whoami`, then retry.",
  },
  CLI_MANAGED_WORKFLOW_FAILURE_USER_REQUIRED: {
    message:
      "An authenticated EAI user session is required to recover a failed deployment workflow.",
    nextAction: () =>
      "Run `eai login` with a user account, confirm with `eai whoami`, then retry.",
  },
};

function workflowFailureRefusalGuidance(
  value: unknown,
):
  | {
      readonly code: string;
      readonly message: string;
      readonly nextAction: (operationId: string) => string;
    }
  | undefined {
  if (
    typeof value !== "string" ||
    !Object.hasOwn(WORKFLOW_FAILURE_REFUSAL_GUIDANCE, value)
  ) {
    return undefined;
  }
  const entry = WORKFLOW_FAILURE_REFUSAL_GUIDANCE[value];
  return { code: value, message: entry.message, nextAction: entry.nextAction };
}

export interface ManagedDeployWorkflowFailureResult {
  readonly operationId: string;
  readonly status: "failed";
  readonly repositoryAuthority: "eai-managed" | "customer-owned";
  readonly error: {
    readonly code: typeof DEPLOYMENT_WORKFLOW_FAILURE_CODE;
    readonly message: string;
    readonly retryable: false;
  };
  readonly workflowFailure: CliManagedDeploymentWorkflowFailure;
  readonly alreadyRecovered: boolean;
}

export interface RecoverFailedDeployWorkflowOptions {
  readonly workflowRunId?: number;
  readonly timeoutMs?: number;
  readonly sensitiveValues?: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate a strict timezone-aware ISO-8601 timestamp (rejecting RFC 2822 comments). */
export function isStrictIso8601Timestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    STRICT_ISO_8601_TIMESTAMP.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

/**
 * Strip VT escapes and Cc/Cf controls BEFORE credential redaction so control or
 * zero-width characters cannot split credential keys or Bearer prefixes.
 */
export function sanitizeWorkflowFailureServerText(
  raw: string,
  maxLength = 400,
  sensitiveValues: readonly string[] = [],
): string {
  const normalized = stripVTControlCharacters(raw.replace(C1_CSI_SEQUENCE, ""))
    .replace(/[\r\n\t\v\f]+/g, " ")
    .replace(CONTROL_CHARACTERS, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "";
  return redactSupportText(normalized, sensitiveValues)
    .replace(CONTROL_CHARACTERS, "")
    .trim()
    .slice(0, maxLength);
}

/** Validate the server-recorded workflow failure receipt strictly. */
export function parseWorkflowFailure(
  value: unknown,
): CliManagedDeploymentWorkflowFailure | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.schemaVersion !== WORKFLOW_FAILURE_SCHEMA_VERSION ||
    typeof value.receiptSha256 !== "string" ||
    !RECEIPT_SHA256.test(value.receiptSha256) ||
    typeof value.workflowRunId !== "number" ||
    !Number.isSafeInteger(value.workflowRunId) ||
    value.workflowRunId < 1 ||
    typeof value.runAttemptCount !== "number" ||
    !Number.isSafeInteger(value.runAttemptCount) ||
    value.runAttemptCount < 1 ||
    !isStrictIso8601Timestamp(value.recordedAt)
  ) {
    return undefined;
  }
  return {
    schemaVersion: WORKFLOW_FAILURE_SCHEMA_VERSION,
    receiptSha256: value.receiptSha256,
    workflowRunId: value.workflowRunId,
    runAttemptCount: value.runAttemptCount,
    recordedAt: value.recordedAt,
  };
}

function uncertainDeployRecovery(operationId: string): ManagedSourceError {
  return new ManagedSourceError(
    "MANAGED_DEPLOY_RECOVERY_UNCERTAIN",
    `The deployment workflow recovery did not return a confirmed result. Run --recover-failed-deploy ${operationId} again; it is safe to repeat.`,
    {
      nextAction: `Run the same --recover-failed-deploy ${operationId} command again to confirm the outcome.`,
      details: { operationId },
    },
  );
}

function workflowRunIdMismatchError(
  operationId: string,
  recordedWorkflowRunId: number,
  requestedWorkflowRunId: number,
  repositoryAuthority: "eai-managed" | "customer-owned",
  alreadyRecovered: boolean,
): ManagedSourceError {
  const nextAction =
    repositoryAuthority === "customer-owned"
      ? `Inspect operation ${operationId} with --resume ${operationId} or pass --workflow-run-id ${recordedWorkflowRunId} to confirm the recorded run.`
      : `Inspect operation ${operationId} with --resume ${operationId} or omit --workflow-run-id to confirm the recorded run.`;
  return new ManagedSourceError(
    alreadyRecovered
      ? "MANAGED_DEPLOY_RECOVERY_REFUSED"
      : "MANAGED_DEPLOY_RECOVERY_UNCERTAIN",
    `Operation ${operationId} recorded failed workflow run ${recordedWorkflowRunId}, which does not match requested --workflow-run-id ${requestedWorkflowRunId}.`,
    {
      nextAction,
      details: {
        operationId,
        recordedWorkflowRunId,
        requestedWorkflowRunId,
      },
    },
  );
}

function requireConfirmedWorkflowFailure(
  operation: CliManagedSourceOperation,
  operationId: string,
  expectedWorkflowRunId: number | undefined,
  alreadyRecovered: boolean,
  sensitiveValues: readonly string[] = [],
  expectedExisting?: CliManagedDeploymentWorkflowFailure,
): ManagedDeployWorkflowFailureResult {
  const workflowFailure = parseWorkflowFailure(operation.workflowFailure);
  const errorRecord = isRecord(operation.error) ? operation.error : undefined;
  if (
    operation.status !== "failed" ||
    !workflowFailure ||
    !errorRecord ||
    errorRecord.code !== DEPLOYMENT_WORKFLOW_FAILURE_CODE ||
    errorRecord.retryable !== false
  ) {
    throw uncertainDeployRecovery(operationId);
  }
  if (
    expectedExisting &&
    (workflowFailure.receiptSha256 !== expectedExisting.receiptSha256 ||
      workflowFailure.workflowRunId !== expectedExisting.workflowRunId)
  ) {
    throw uncertainDeployRecovery(operationId);
  }
  const repositoryAuthority = operation.repositoryAuthority ?? "eai-managed";
  if (
    expectedWorkflowRunId !== undefined &&
    workflowFailure.workflowRunId !== expectedWorkflowRunId
  ) {
    throw workflowRunIdMismatchError(
      operationId,
      workflowFailure.workflowRunId,
      expectedWorkflowRunId,
      repositoryAuthority,
      false,
    );
  }
  const message =
    typeof errorRecord.message === "string"
      ? sanitizeWorkflowFailureServerText(
          errorRecord.message,
          400,
          sensitiveValues,
        )
      : "";
  return {
    operationId,
    status: "failed",
    repositoryAuthority,
    error: {
      code: DEPLOYMENT_WORKFLOW_FAILURE_CODE,
      message: message || "The post-merge deployment workflow failed.",
      retryable: false,
    },
    workflowFailure,
    alreadyRecovered,
  };
}

function scopeCommandPrefix(scope: CliManagedSourceScope): string {
  return (
    `eai deploy app ${scope.appKey} --target eai --tenant-id ${scope.tenantId} ` +
    `--target-tenant-id ${scope.targetTenantId} --environment ${scope.environment}`
  );
}

function customerAuthorizeCommand(scope: CliManagedSourceScope): string {
  return (
    `eai deploy source authorize-commit ${scope.appKey} --tenant-id ${scope.tenantId} ` +
    `--target-tenant-id ${scope.targetTenantId} --environment ${scope.environment}`
  );
}

/**
 * Inspect an exact CLI-managed operation and ask regional PublicAPI to verify
 * and close its failed post-merge deployment workflow so the next publish can proceed.
 */
export async function recoverFailedCliManagedDeploymentWorkflow(
  client: PlatformAPIClient,
  scope: CliManagedSourceScope,
  operationId: string,
  options: RecoverFailedDeployWorkflowOptions = {},
): Promise<ManagedDeployWorkflowFailureResult> {
  if (!CLI_MANAGED_SOURCE_OPERATION_ID.test(operationId)) {
    throw new ManagedSourceError(
      "MANAGED_DEPLOY_RECOVERY_INVALID",
      "The operation ID is not an exact CLI-managed operation ID. Nothing was changed.",
      {
        nextAction: "Use the cli-managed-... operation ID returned by the earlier publish.",
      },
    );
  }
  if (
    options.workflowRunId !== undefined &&
    (!Number.isSafeInteger(options.workflowRunId) || options.workflowRunId < 1)
  ) {
    throw new ManagedSourceError(
      "WORKFLOW_RUN_ID_INVALID",
      "--workflow-run-id must be a positive integer GitHub Actions workflow run ID. Nothing was changed.",
      {
        nextAction: "Pass the numeric run ID from the failed deployment workflow, or omit --workflow-run-id for EAI-maintained apps.",
      },
    );
  }

  const getResponse = await client.getCliManagedSourceOperation(
    scope.tenantId,
    scope.appKey,
    operationId,
    scope.targetTenantId,
    scope.environment,
    options.timeoutMs,
  );
  const operation = validateCliManagedSourceOperation(
    await responseOperation(getResponse, operationId),
    scope,
    { operationId },
  );

  const repositoryAuthority = operation.repositoryAuthority ?? "eai-managed";
  let alreadyRecovered = false;
  let existingWorkflowFailure: CliManagedDeploymentWorkflowFailure | undefined;

  if (operation.status === "failed") {
    const parsedExisting = parseWorkflowFailure(operation.workflowFailure);
    const existingError = isRecord(operation.error) ? operation.error : undefined;
    if (
      parsedExisting &&
      existingError?.code === DEPLOYMENT_WORKFLOW_FAILURE_CODE &&
      existingError.retryable === false
    ) {
      alreadyRecovered = true;
      existingWorkflowFailure = parsedExisting;
      if (
        options.workflowRunId !== undefined &&
        parsedExisting.workflowRunId !== options.workflowRunId
      ) {
        throw workflowRunIdMismatchError(
          operationId,
          parsedExisting.workflowRunId,
          options.workflowRunId,
          repositoryAuthority,
          true,
        );
      }
    } else {
      const nextAction =
        repositoryAuthority === "customer-owned"
          ? `Authorize a new merged commit with: ${customerAuthorizeCommand(scope)}`
          : `Publish a fresh build with: ${scopeCommandPrefix(scope)} --source eai-managed`;
      throw new ManagedSourceError(
        "MANAGED_DEPLOY_RECOVERY_STATUS_INVALID",
        `Operation ${operationId} is already failed and does not have a deploying lock to clear.`,
        {
          nextAction,
          details: { operationId, status: operation.status },
        },
      );
    }
  } else if (operation.status === "pending_review") {
    throw new ManagedSourceError(
      "MANAGED_DEPLOY_RECOVERY_STATUS_INVALID",
      `Operation ${operationId} is still in pending_review, not deploying.`,
      {
        nextAction: `If the EAI review checks failed, recover the review with: ${scopeCommandPrefix(scope)} --recover-failed-review ${operationId}`,
        details: { operationId, status: operation.status },
      },
    );
  } else if (operation.status !== "deploying") {
    throw new ManagedSourceError(
      "MANAGED_DEPLOY_RECOVERY_STATUS_INVALID",
      `Operation ${operationId} has status ${operation.status} and cannot be recovered as a failed deployment workflow.`,
      {
        nextAction: `Inspect operation ${operationId} with: ${scopeCommandPrefix(scope)} --source eai-managed --resume ${operationId} --format json`,
        details: { operationId, status: operation.status },
      },
    );
  }

  if (
    typeof operation.githubLinkSessionId !== "string" ||
    !GITHUB_LINK_SESSION_ID.test(operation.githubLinkSessionId)
  ) {
    throw new ManagedSourceError(
      "MANAGED_DEPLOY_RECOVERY_INVALID",
      `Operation ${operationId} is missing a valid GitHub link session binding. Nothing was changed.`,
      {
        nextAction: `Inspect operation ${operationId} with --resume ${operationId} or contact EAI support with the operation ID.`,
        details: { operationId },
      },
    );
  }

  if (
    repositoryAuthority === "customer-owned" &&
    options.workflowRunId === undefined
  ) {
    throw new ManagedSourceError(
      "WORKFLOW_RUN_ID_REQUIRED",
      `Operation ${operationId} uses a customer-owned repository and requires --workflow-run-id <run-id> to verify the failed deployment workflow.`,
      {
        nextAction: `Re-run with --recover-failed-deploy ${operationId} --workflow-run-id <run-id>.`,
        details: { operationId, repositoryAuthority },
      },
    );
  }

  const requestBody: CliManagedDeploymentWorkflowFailureRequest = {
    schemaVersion: WORKFLOW_FAILURE_REQUEST_SCHEMA_VERSION,
    targetTenantId: scope.targetTenantId,
    environment: scope.environment,
    githubLinkSessionId: operation.githubLinkSessionId,
    ...(options.workflowRunId !== undefined
      ? { workflowRunId: options.workflowRunId }
      : {}),
  };

  let response: Response;
  try {
    response = await client.recoverCliManagedDeploymentWorkflowFailure(
      scope.tenantId,
      scope.appKey,
      operationId,
      requestBody,
      options.timeoutMs,
    );
  } catch (error) {
    if (error instanceof ManagedSourceError) throw error;
    throw uncertainDeployRecovery(operationId);
  }

  let body: string | undefined;
  try {
    body = await readManagedPublicResponseTextBounded(
      response,
      MAX_RECOVERY_RESPONSE_BYTES,
    );
  } catch {
    throw uncertainDeployRecovery(operationId);
  }

  if (!response.ok) {
    if (response.status >= 400 && response.status < 500) {
      let parsed: Record<string, unknown> = {};
      try {
        const value: unknown = body ? JSON.parse(body) : undefined;
        if (isRecord(value)) parsed = value;
      } catch {
        // Non-JSON 4xx bodies fall back to fixed refusal guidance below.
      }
      const nested = isRecord(parsed.detail) ? parsed.detail : {};
      const conflict =
        response.status === 409
          ? sourceConflictGuidance(parsed.error) ??
            sourceConflictGuidance(parsed.code) ??
            sourceConflictGuidance(nested.error) ??
            sourceConflictGuidance(nested.code)
          : undefined;
      if (conflict) {
        throw new ManagedSourceError(conflict.code, conflict.message, {
          nextAction: `Preserve operation ${operationId} and inspect it with --resume ${operationId} before starting another publication.`,
          details: {
            httpStatus: response.status,
            serverCode: conflict.code,
            operationId,
          },
        });
      }
      const refusal =
        workflowFailureRefusalGuidance(parsed.error) ??
        workflowFailureRefusalGuidance(parsed.code) ??
        workflowFailureRefusalGuidance(nested.error) ??
        workflowFailureRefusalGuidance(nested.code);
      if (refusal) {
        throw new ManagedSourceError(
          "MANAGED_DEPLOY_RECOVERY_REFUSED",
          refusal.message,
          {
            nextAction: refusal.nextAction(operationId),
            details: {
              httpStatus: response.status,
              serverCode: refusal.code,
              operationId,
            },
          },
        );
      }
      const rawMessage =
        typeof parsed.message === "string"
          ? parsed.message
          : typeof parsed.detail === "string"
            ? parsed.detail
            : typeof nested.message === "string"
              ? nested.message
              : "";
      const sanitized = rawMessage
        ? sanitizeWorkflowFailureServerText(
            rawMessage,
            400,
            options.sensitiveValues,
          )
        : "";
      const nextAction =
        response.status === 401
          ? "Run `eai login`, confirm the account with `eai whoami`, then retry."
          : `Preserve operation ${operationId} and inspect it with --resume ${operationId} before starting another publication.`;
      throw new ManagedSourceError(
        "MANAGED_DEPLOY_RECOVERY_REFUSED",
        sanitized ||
          `The deployment workflow recovery was refused (HTTP ${response.status}). Preserve operation ${operationId} and inspect it before starting another publication.`,
        {
          nextAction,
          details: { httpStatus: response.status, operationId },
        },
      );
    }
    throw new ManagedSourceError(
      "MANAGED_DEPLOY_RECOVERY_UNAVAILABLE",
      `The deployment workflow recovery could not be confirmed (HTTP ${response.status}). Preserve operation ${operationId} and inspect it before starting another publication.`,
      {
        nextAction: `Run --recover-failed-deploy ${operationId} again to confirm the outcome; it is safe to repeat.`,
        details: { httpStatus: response.status, operationId },
      },
    );
  }

  let parsed: unknown;
  try {
    parsed = body ? JSON.parse(body) : undefined;
  } catch {
    throw uncertainDeployRecovery(operationId);
  }
  if (!isRecord(parsed)) {
    throw uncertainDeployRecovery(operationId);
  }

  let verified: CliManagedSourceOperation;
  try {
    verified = validateCliManagedSourceOperation(
      parsed as unknown as CliManagedSourceOperation,
      scope,
      {
        operationId,
        templateCommitSha: operation.templateCommitSha,
        bundleSha256: operation.bundleSha256,
        configHash: operation.configHash,
        githubLinkSessionId: operation.githubLinkSessionId,
        verifiedGithubUser: operation.verifiedGithubUser,
        sourceKind: operation.sourceProvenance
          ? "customer-merged-commit"
          : "bundle",
        sourceProvenance: operation.sourceProvenance,
        customerAuthorization: operation.customerAuthorization,
      },
    );
  } catch {
    throw uncertainDeployRecovery(operationId);
  }

  if ((verified.repositoryAuthority ?? "eai-managed") !== repositoryAuthority) {
    throw uncertainDeployRecovery(operationId);
  }

  return requireConfirmedWorkflowFailure(
    verified,
    operationId,
    options.workflowRunId,
    alreadyRecovered,
    options.sensitiveValues,
    existingWorkflowFailure,
  );
}
