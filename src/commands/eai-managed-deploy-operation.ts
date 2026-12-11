import chalk from "chalk";
import {
  PlatformAPIClient,
  isManagedPublicRequestTimeout,
  type ManagedDeploymentOperationResponse,
} from "../lib/api.js";
import {
  assertManagedDeployStateMatchesOperation,
  classifyManagedOperationStatus,
  type ManagedDeployState,
} from "../lib/eai-managed-deploy.js";
import { InterruptedStatusReads, type StatusWaitOptions } from "../lib/eai-managed-status-wait.js";
import * as out from "../lib/output.js";
import {
  NEW_SOURCE_OPERATION_ACTION,
  fail,
  failOperationReadTimeout,
  isRecord,
  requireApiSuccess,
} from "./eai-managed-deploy-contract.js";
import { managedDeployPollDelayMs } from "./eai-managed-deploy-github.js";

// TenantInfra registers the deployment when build evidence arrives, then holds it under this
// status until the runtime identity exists.
const HELD_FOR_RUNTIME_STATUS = "awaiting-runtime";
// A customer-owned deployment reports these until its runtime identity exists; only --retry moves it on.
const BEFORE_RUNTIME_STATUSES = new Set(["issued", "handoff_pending", HELD_FOR_RUNTIME_STATUS]);

function operationStatus(operation: ManagedDeploymentOperationResponse): string {
  return String(operation.status || "").toLowerCase();
}

export function isHeldForRuntime(
  operation: ManagedDeploymentOperationResponse,
): boolean {
  return operationStatus(operation) === HELD_FOR_RUNTIME_STATUS;
}

async function readBoundExactOperation(
  client: PlatformAPIClient,
  tenantId: string,
  targetTenantId: string,
  appKey: string,
  operationId: string,
  expectedSourceMode?: ManagedDeploymentOperationResponse["sourceMode"],
  timeoutMs?: number,
  resumeCommand?: string,
): Promise<ManagedDeploymentOperationResponse> {
  let payload: Record<string, unknown>;
  try {
    const response = await client.getManagedDeploymentOperation(
      tenantId, appKey, operationId, targetTenantId, timeoutMs,
    );
    payload = await requireApiSuccess(
      response,
      "SOURCE_OPERATION_READ_FAILED",
      () =>
        `Confirm ${operationId} belongs to tenant ${tenantId} and app ${appKey}, then retry with --resume.`,
    );
  } catch (error) {
    if (isManagedPublicRequestTimeout(error)) {
      failOperationReadTimeout(operationId, `The exact operation ${operationId} did not complete its bounded HTTP read.`, { resumeCommand, cause: error });
    }
    throw error;
  }
  if (
    payload.operationId !== operationId ||
    payload.appKey !== appKey ||
    payload.appScopeTenantId !== tenantId ||
    !["source-unknown", "eai-cli-generated"].includes(String(payload.sourceMode)) ||
    (expectedSourceMode !== undefined && payload.sourceMode !== expectedSourceMode)
  ) {
    fail(
      "SOURCE_OPERATION_BINDING_MISMATCH",
      "PublicAPI returned an operation with a different source, tenant, app, or operation ID.",
      "Stop and escalate with the PublicAPI request ID.",
    );
  }
  if (payload.targetTenantId !== targetTenantId) {
    fail(
      "SOURCE_OPERATION_TARGET_MISMATCH",
      `PublicAPI returned target tenant ${String(payload.targetTenantId || "<missing>")} instead of ${targetTenantId}.`,
      "Use the exact target tenant recorded by the source operation; do not retry against another tenant.",
    );
  }
  return payload as unknown as ManagedDeploymentOperationResponse;
}

/** Read one exact operation while allowing its sealed source mode to select recovery routing. */
export async function readUnifiedExactOperation(
  client: PlatformAPIClient,
  tenantId: string,
  targetTenantId: string,
  appKey: string,
  operationId: string,
): Promise<ManagedDeploymentOperationResponse> {
  return readBoundExactOperation(client, tenantId, targetTenantId, appKey, operationId);
}

/** Exact scope reads retain the optional remaining budget and distinguish issued deadline errors. */
export async function readExactOperation(
  client: PlatformAPIClient,
  tenantId: string,
  targetTenantId: string,
  appKey: string,
  operationId: string,
  expectedSourceMode: ManagedDeploymentOperationResponse["sourceMode"] = "source-unknown",
  timeoutMs?: number,
): Promise<ManagedDeploymentOperationResponse> {
  return readBoundExactOperation(
    client, tenantId, targetTenantId, appKey, operationId,
    expectedSourceMode,
    timeoutMs,
  );
}

/**
 * Every read uses the remaining deadline; expiration preserves authority without redispatch.
 * With `statusWait`, a waiting poll repeats transiently failed reads until that deadline.
 */
export async function pollExactOperation(
  client: PlatformAPIClient,
  state: Pick<
    ManagedDeployState,
    "tenantId" | "targetTenantId" | "appKey" | "operationId"
  >,
  wait: boolean,
  timeoutSeconds: number,
  expectedSourceMode: ManagedDeploymentOperationResponse["sourceMode"] = "source-unknown",
  keepWaiting?: (pending: ManagedDeploymentOperationResponse) => Promise<boolean>,
  statusWait?: StatusWaitOptions,
): Promise<ManagedDeploymentOperationResponse> {
  const deadline = Date.now() + timeoutSeconds * 1_000;
  const interruptions = wait && statusWait ? new InterruptedStatusReads(deadline, statusWait.onInterruptedRead) : undefined;
  let lastPendingStatus: string | undefined;
  let pendingReadsAtStatus = 0;
  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      failOperationReadTimeout(state.operationId, `Operation ${state.operationId} did not finish within the polling deadline.${interruptions?.deadlineNote() ?? ""}`, statusWait);
    }
    const statusRead = (): Promise<ManagedDeploymentOperationResponse> => readBoundExactOperation(
      client, state.tenantId, state.targetTenantId, state.appKey, state.operationId, expectedSourceMode, remainingMs,
      statusWait?.resumeCommand,
    );
    const operation = interruptions ? await interruptions.read(statusRead) : await statusRead();
    if (!operation) continue;
    if ("commitSha" in state) {
      try {
        assertManagedDeployStateMatchesOperation(
          state as ManagedDeployState,
          operation,
        );
      } catch (error) {
        fail(
          "SOURCE_OPERATION_SOURCE_MISMATCH",
          error instanceof Error ? error.message : String(error),
          "Stop and inspect the exact operation source binding; do not accept this runtime as the requested deployment.",
        );
      }
    }
    const classification = classifyManagedOperationStatus(operation);
    if (!wait || classification !== "pending") return operation;
    if (keepWaiting && !(await keepWaiting(operation))) return operation;
    if (Date.now() >= deadline) {
      failOperationReadTimeout(state.operationId, `Operation ${state.operationId} is still ${operation.status}.`, statusWait);
    }
    const pendingStatus = String(operation.status || "unknown").toLowerCase();
    pendingReadsAtStatus =
      pendingStatus === lastPendingStatus ? pendingReadsAtStatus + 1 : 1;
    lastPendingStatus = pendingStatus;
    const delayMs = managedDeployPollDelayMs(
      pendingReadsAtStatus,
      deadline - Date.now(),
    );
    await new Promise((resolvePromise) => setTimeout(resolvePromise, delayMs));
  }
}

export function hasAcceptedWorkflowEvidence(
  operation: ManagedDeploymentOperationResponse,
): boolean {
  return (
    ["handoff_pending", "completed"].includes(operation.sourceStatus) ||
    operation.evidence?.status === "accepted" ||
    operation.setup?.status === "consumed"
  );
}

export function requiresNewSourceOperation(
  operation: ManagedDeploymentOperationResponse,
): boolean {
  return (
    classifyManagedOperationStatus(operation) === "failed" &&
    !hasAcceptedWorkflowEvidence(operation)
  );
}

export function printOperation(
  format: string,
  operation: ManagedDeploymentOperationResponse,
  extra: Record<string, unknown> = {},
): void {
  const classification = classifyManagedOperationStatus(operation);
  const setup = isRecord(operation.setup) ? operation.setup : {};
  const repository = isRecord(setup.repo) ? setup.repo : {};
  const revision: Record<string, unknown> = isRecord(operation.sourceRevision)
    ? (operation.sourceRevision as unknown as Record<string, unknown>)
    : {};
  const targetTenantId = operation.targetTenantId;
  const revisionRepository =
    typeof revision.repoOwner === "string" &&
    typeof revision.repoName === "string"
      ? `${revision.repoOwner}/${revision.repoName}`
      : undefined;
  const sourceBinding = {
    repository:
      revisionRepository ??
      (typeof repository.owner === "string" &&
      typeof repository.name === "string"
        ? `${repository.owner}/${repository.name}`
        : extra.repo),
    workflowPath: revision.workflowPath ?? setup.workflowPath,
    ref: revision.branchRef ?? setup.ref ?? extra.ref,
    commitSha: revision.commitSha ?? setup.commitSha ?? extra.commitSha,
    configHash:
      revision.configHash ??
      operation.configHash ??
      setup.configHash ??
      extra.configHash,
    workflowRunId: revision.workflowRunId,
    workflowBlobSha: revision.workflowBlobSha,
    collectorDigest: revision.collectorDigest,
    artifactDigest: revision.artifactDigest,
    imageDigest: revision.imageDigest,
  };
  const sourceOption =
    operation.sourceMode === "eai-cli-generated" ? " --source eai-managed" : "";
  const exactCommand =
    `eai deploy app ${operation.appKey} --target eai --tenant-id ${operation.appScopeTenantId}` +
    ` --target-tenant-id ${targetTenantId || "<target-tenant-id>"}${sourceOption}`;
  const nextAction = requiresNewSourceOperation(operation)
    ? NEW_SOURCE_OPERATION_ACTION
    : classification === "succeeded"
      ? `Run \`eai deploy doctor --operation-id ${operation.operationId} --app-key ${operation.appKey} --tenant-id ${operation.appScopeTenantId} --target-tenant-id ${targetTenantId} --evidence-out .eai/deploy-doctor.json --format json\`.`
      : classification === "failed"
        ? `Inspect the exact operation and workflow evidence, then run \`${exactCommand} --retry ${operation.operationId} --wait --format json\`.`
        : operation.sourceMode === "source-unknown" &&
            BEFORE_RUNTIME_STATUSES.has(operationStatus(operation))
          ? `Run \`${exactCommand} --retry ${operation.operationId} --wait --format json\` to follow the build and set up the runtime identity once its evidence is accepted; --resume only observes.`
          : `Resume with \`${exactCommand} --resume ${operation.operationId} --wait --format json\`; source ${operation.sourceStatus} and deployment ${operation.status} do not yet have complete exact evidence.`;
  const result = {
    tenantId: operation.appScopeTenantId,
    targetTenantId,
    appKey: operation.appKey,
    operationId: operation.operationId,
    source:
      operation.sourceMode === "eai-cli-generated"
        ? "eai-managed"
        : "customer-owned",
    sourceMode: operation.sourceMode,
    status: operation.status,
    sourceStatus: operation.sourceStatus,
    classification,
    requiresTenantInfra: operation.requiresTenantInfra,
    deploymentId: operation.deploymentId,
    activeUrl: operation.activeUrl,
    latestPointerVersion: operation.latestPointerVersion,
    expectedLatestVersion: operation.expectedLatestVersion,
    runtimeIdentity: operation.runtimeIdentity,
    sourceBinding,
    nextAction,
    ...extra,
  };
  if (format === "json") {
    out.json(result);
    return;
  }
  const statusMessage = `EAI managed deployment is ${chalk.cyan(operation.status)}.`;
  if (classification === "succeeded") out.success(statusMessage);
  else if (classification === "failed") out.error(statusMessage);
  else out.warn(statusMessage);
  out.info(`Operation: ${operation.operationId}`);
  out.info(`Target tenant: ${targetTenantId || "<missing>"}`);
  if (typeof sourceBinding.repository === "string")
    out.info(
      `Source: ${sourceBinding.repository}@${String(sourceBinding.commitSha || "<missing>")}`,
    );
  if (typeof operation.activeUrl === "string")
    out.info(`URL: ${operation.activeUrl}`);
  out.info(nextAction);
}
