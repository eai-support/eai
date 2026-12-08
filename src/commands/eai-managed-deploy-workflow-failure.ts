import type { CliManagedSourceScope } from "../lib/eai-managed-source-client-types.js";
import {
  recoverFailedCliManagedDeploymentWorkflow,
  type ManagedDeployWorkflowFailureResult,
} from "../lib/eai-managed-source-workflow-failure-client.js";
import * as out from "../lib/output.js";
import {
  MANAGED_DEPLOY_ENVIRONMENTS,
  fail,
  type ManagedDeployExecutionContext,
} from "./eai-managed-deploy-contract.js";
import { readUnifiedExactOperation } from "./eai-managed-deploy-operation.js";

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
  const operation = await readUnifiedExactOperation(
    client,
    context.tenantId,
    targetTenantId,
    appKey,
    operationId,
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
    },
  );
  spinner?.stop();
  printDeployWorkflowRecovery(execution, result);
}
