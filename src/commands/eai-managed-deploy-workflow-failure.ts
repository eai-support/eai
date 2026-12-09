import {
  PlatformAPIClient,
  isManagedPublicRequestTimeout,
  readManagedPublicResponseTextBounded,
  type ManagedDeploymentOperationResponse,
} from "../lib/api.js";
import type { CliManagedSourceScope } from "../lib/eai-managed-source-client-types.js";
import {
  recoverFailedCliManagedDeploymentWorkflow,
  sanitizeWorkflowFailureServerText,
  type ManagedDeployWorkflowFailureResult,
} from "../lib/eai-managed-source-workflow-failure-client.js";
import * as out from "../lib/output.js";
import {
  MANAGED_DEPLOY_ENVIRONMENTS,
  apiMessage,
  fail,
  failOperationReadTimeout,
  isRecord,
  type ManagedDeployExecutionContext,
} from "./eai-managed-deploy-contract.js";

const MAX_UNIFIED_ERROR_RESPONSE_BYTES = 32 * 1024;
const MAX_UNIFIED_OPERATION_RESPONSE_BYTES = 256 * 1024;

async function readUnifiedOperationForWorkflowRecovery(
  client: PlatformAPIClient,
  tenantId: string,
  targetTenantId: string,
  appKey: string,
  operationId: string,
  sensitiveValues: readonly string[],
  timeoutMs: number,
): Promise<ManagedDeploymentOperationResponse> {
  let response: Response;
  try {
    response = await client.getManagedDeploymentOperation(
      tenantId,
      appKey,
      operationId,
      targetTenantId,
      timeoutMs,
    );
  } catch (error) {
    if (isManagedPublicRequestTimeout(error)) {
      failOperationReadTimeout(
        operationId,
        `The exact operation ${operationId} did not complete its bounded HTTP read.`,
      );
    }
    throw error;
  }

  if (!response.ok) {
    if (response.status >= 400 && response.status < 500) {
      let body: string | undefined;
      try {
        body = await readManagedPublicResponseTextBounded(
          response,
          MAX_UNIFIED_ERROR_RESPONSE_BYTES,
        );
      } catch (error) {
        if (isManagedPublicRequestTimeout(error)) {
          failOperationReadTimeout(
            operationId,
            `The exact operation ${operationId} did not complete its bounded HTTP read.`,
          );
        }
        body = undefined;
      }
      let parsed: Record<string, unknown> = {};
      try {
        const value: unknown = body ? JSON.parse(body) : undefined;
        if (isRecord(value)) parsed = value;
      } catch {
        // Non-JSON 4xx bodies fall back to fixed guidance below.
      }
      const rawMessage = apiMessage(parsed, "");
      const sanitized = rawMessage
        ? sanitizeWorkflowFailureServerText(rawMessage, 400, sensitiveValues)
        : "";
      const nextAction =
        response.status === 401
          ? "Run `eai login`, confirm the account with `eai whoami`, then retry."
          : `Confirm ${operationId} belongs to tenant ${tenantId} and app ${appKey}, then retry with --resume.`;
      fail(
        "SOURCE_OPERATION_READ_FAILED",
        sanitized || `Could not read operation ${operationId} (HTTP ${response.status}).`,
        nextAction,
      );
    }
    await response.body?.cancel().catch(() => undefined);
    fail(
      "SOURCE_OPERATION_READ_FAILED",
      `Could not read operation ${operationId} (HTTP ${response.status}).`,
      `Run --recover-failed-deploy ${operationId} again once the platform is available; it is safe to repeat.`,
    );
  }

  let raw: string | undefined;
  try {
    raw = await readManagedPublicResponseTextBounded(
      response,
      MAX_UNIFIED_OPERATION_RESPONSE_BYTES,
    );
  } catch (error) {
    if (isManagedPublicRequestTimeout(error)) {
      failOperationReadTimeout(
        operationId,
        `The exact operation ${operationId} did not complete its bounded HTTP read.`,
      );
    }
    throw error;
  }
  let payload: Record<string, unknown> | undefined;
  try {
    const value: unknown = raw ? JSON.parse(raw) : undefined;
    if (isRecord(value)) payload = value;
  } catch {
    payload = undefined;
  }
  if (!payload) {
    fail(
      "SOURCE_OPERATION_READ_FAILED",
      `PublicAPI returned an invalid operation payload for ${operationId}.`,
      `Confirm ${operationId} belongs to tenant ${tenantId} and app ${appKey}, then retry with --resume.`,
    );
  }
  if (
    payload.operationId !== operationId ||
    payload.appKey !== appKey ||
    payload.appScopeTenantId !== tenantId ||
    !["source-unknown", "eai-cli-generated"].includes(String(payload.sourceMode))
  ) {
    fail(
      "SOURCE_OPERATION_BINDING_MISMATCH",
      "PublicAPI returned an operation with a different source, tenant, app, or operation ID.",
      "Stop and escalate with the PublicAPI request ID.",
    );
  }
  if (payload.targetTenantId !== targetTenantId) {
    const returnedTarget =
      sanitizeWorkflowFailureServerText(
        String(payload.targetTenantId || ""),
        128,
        sensitiveValues,
      ) || "<missing>";
    fail(
      "SOURCE_OPERATION_TARGET_MISMATCH",
      `PublicAPI returned target tenant ${returnedTarget} instead of ${targetTenantId}.`,
      "Use the exact target tenant recorded by the source operation; do not retry against another tenant.",
    );
  }
  return payload as unknown as ManagedDeploymentOperationResponse;
}

function publishAgainCommand(
  execution: ManagedDeployExecutionContext,
  repositoryAuthority: ManagedDeployWorkflowFailureResult["repositoryAuthority"],
): string {
  const { appKey, targetTenantId, managedScope } = execution;
  if (repositoryAuthority === "customer-owned") {
    return (
      `eai deploy source authorize-commit ${appKey} --tenant-id ${managedScope.tenantId} ` +
      `--target-tenant-id ${targetTenantId} --environment ${managedScope.environment}`
    );
  }
  return (
    `eai deploy app ${appKey} --target eai --tenant-id ${managedScope.tenantId} ` +
    `--target-tenant-id ${targetTenantId} --environment ${managedScope.environment} --source eai-managed`
  );
}

function printDeployWorkflowRecovery(
  execution: ManagedDeployExecutionContext,
  result: ManagedDeployWorkflowFailureResult,
): void {
  const publishCommand = publishAgainCommand(execution, result.repositoryAuthority);
  const nextAction =
    result.repositoryAuthority === "customer-owned"
      ? `The failed deployment lock is cleared. Fix the deployment failure in your repository, then authorize the new merged commit with: ${publishCommand}`
      : `The failed deployment lock is cleared. Fix the deployment failure in your app, then publish a fresh build with: ${publishCommand}`;
  if (execution.format === "json") {
    out.json({
      ok: true,
      operationId: result.operationId,
      status: result.status,
      alreadyRecovered: result.alreadyRecovered,
      error: result.error,
      workflowFailure: result.workflowFailure,
      nextAction,
    });
    return;
  }
  out.success(
    result.alreadyRecovered
      ? `Deployment workflow failure for ${result.operationId} was already recorded (workflow run ${result.workflowFailure.workflowRunId}).`
      : `Failed deployment ${result.operationId} was closed after verifying workflow run ${result.workflowFailure.workflowRunId}.`,
  );
  out.info(
    `Workflow run: ${result.workflowFailure.workflowRunId} (attempts: ${result.workflowFailure.runAttemptCount}, recorded: ${result.workflowFailure.recordedAt})`,
  );
  if (result.error.message) out.info(`Failure: ${result.error.message}`);
  out.info(nextAction);
}

/** Verify the sealed operation scope, then ask regional PublicAPI to close a failed post-merge deployment workflow. */
export async function recoverFailedManagedDeploy(
  execution: ManagedDeployExecutionContext,
  operationId: string,
  explicitEnvironment?: string,
  workflowRunId?: number,
): Promise<void> {
  const { client, context, managedScope, appKey, targetTenantId, timeoutSeconds, spinner } =
    execution;
  const sensitiveValues = [
    context.tokens.accessToken,
    context.tokens.refreshToken,
  ].filter((value): value is string => Boolean(value));
  const operation = await readUnifiedOperationForWorkflowRecovery(
    client,
    context.tenantId,
    targetTenantId,
    appKey,
    operationId,
    sensitiveValues,
    timeoutSeconds * 1_000,
  );
  if (operation.sourceMode !== "eai-cli-generated") {
    fail(
      "RECOVERY_SOURCE_MISMATCH",
      "Only CLI-managed deployment workflows can be recovered with --recover-failed-deploy.",
      "Inspect the customer-owned workflow run in GitHub, then use --resume or --retry for its operation.",
    );
  }
  if (!MANAGED_DEPLOY_ENVIRONMENTS.has(operation.environment)) {
    fail(
      "SOURCE_OPERATION_ENVIRONMENT_INVALID",
      "The operation has no supported environment binding.",
      "Contact EAI support with the operation ID.",
    );
  }
  if (
    explicitEnvironment !== undefined &&
    explicitEnvironment !== operation.environment
  ) {
    fail(
      "RECOVERY_ENVIRONMENT_MISMATCH",
      "The requested environment conflicts with the sealed operation.",
      "Omit --environment or use the original operation's environment.",
    );
  }
  const scope: CliManagedSourceScope = {
    ...managedScope,
    environment: operation.environment as CliManagedSourceScope["environment"],
  };
  execution.managedScope = scope;
  spinner?.start("Checking the failed deployment workflow...");
  const result = await recoverFailedCliManagedDeploymentWorkflow(
    client,
    scope,
    operationId,
    {
      workflowRunId,
      timeoutMs: timeoutSeconds * 1_000,
      sensitiveValues,
    },
  );
  spinner?.stop();
  printDeployWorkflowRecovery(execution, result);
}
