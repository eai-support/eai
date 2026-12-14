import { PlatformAPIClient } from "../lib/api.js";
import { classifyManagedOperationStatus } from "../lib/eai-managed-deploy.js";
import { ManagedSourceError } from "../lib/eai-managed-source.js";
import {
  classifyCliManagedSourceOperation, isStrictIso8601Timestamp, parseWorkflowFailure,
  type CliManagedSourceOperation, type CliManagedSourceScope,
} from "../lib/eai-managed-source-client.js";
import { managedSourceResumeCommand, type InterruptedStatusRead } from "../lib/eai-managed-status-wait.js";
import * as out from "../lib/output.js";
import { ManagedDeployFailure, fail, failOperationReadTimeout, isRecord } from "./eai-managed-deploy-contract.js";
import { pollExactOperation, printOperation } from "./eai-managed-deploy-operation.js";

const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/gu;
const GITHUB_CHECK_URL = /^https:\/\/github\.com\/[\x21-\x7e]{1,400}$/;
const MAX_PRINTED_FAILED_CHECKS = 20;

export interface ManagedSourceWaitTimeout {
  readonly timedOut: boolean;
  readonly elapsedSeconds: number;
}

export interface ManagedSourceCompletionTiming {
  readonly waitDeadlineMs?: number;
  readonly waitElapsedSeconds?: number;
}

function sanitizeText(value: string, maxLength = 400): string {
  return value.replace(CONTROL_CHARACTERS, "").slice(0, maxLength);
}

function printManagedSourceFailureDetails(error: unknown): void {
  if (!isRecord(error)) return;
  if (typeof error.message === "string") {
    const message = sanitizeText(error.message, 500).trim();
    if (message) out.error(message);
  }
  if (!Array.isArray(error.failedChecks)) return;
  for (const item of error.failedChecks.slice(0, MAX_PRINTED_FAILED_CHECKS)) {
    if (!isRecord(item)) continue;
    const name = typeof item.name === "string" ? sanitizeText(item.name, 200).trim() : "";
    const conclusion = typeof item.conclusion === "string" ? sanitizeText(item.conclusion, 40).trim() : "";
    const candidate = typeof item.htmlUrl === "string" ? sanitizeText(item.htmlUrl, 400).trim() : "";
    const htmlUrl = GITHUB_CHECK_URL.test(candidate) ? candidate : "";
    if (!name && !conclusion && !htmlUrl) continue;
    const summary = [name, conclusion].filter(Boolean).join(": ");
    out.info(htmlUrl ? (summary ? `${summary} - ${htmlUrl}` : htmlUrl) : summary);
  }
}

/** Emit structured JSON or human error output with optional server-supplied diagnostics and exit status 1. */
export function printFailure(format: string, error: unknown): void {
  const failure =
    error instanceof ManagedDeployFailure
      ? error
      : new ManagedDeployFailure(
          error instanceof ManagedSourceError
            ? error.code
            : "EAI_MANAGED_DEPLOY_FAILED",
          error instanceof Error ? error.message : String(error),
          error instanceof ManagedSourceError
            ? (error.nextAction ?? error.message)
            : "Fix the reported problem, then retry the same exact command.",
        );
  const details =
    error instanceof ManagedSourceError ? error.details : undefined;
  if (format === "json") {
    out.json({
      ok: false,
      error: {
        code: failure.code,
        message: failure.message,
        nextAction: failure.nextAction,
        ...(details ? { details } : {}),
      },
    });
  } else {
    out.error(`${failure.code}: ${failure.message}`);
    out.info(failure.nextAction);
    if (typeof details?.operationId === "string")
      out.info(`Operation: ${details.operationId}`);
  }
  process.exitCode = 1;
}

function managedSourceCommit(
  operation: CliManagedSourceOperation,
): string | undefined {
  const references = [
    operation.sourceProvenance?.commitSha,
    operation.review?.mergedCommitSha,
    operation.review?.mergedSha,
  ];
  const commit = references.find((reference) => reference !== undefined);
  return references.every(
    (reference) => reference === undefined || reference === commit,
  )
    ? commit
    : undefined;
}

export function printManagedSourceOperation(
  format: string,
  operation: CliManagedSourceOperation,
  waitTimeout?: ManagedSourceWaitTimeout,
): void {
  const classification = classifyCliManagedSourceOperation(operation);
  const timedOut = waitTimeout?.timedOut === true;
  const elapsedSeconds = waitTimeout?.elapsedSeconds ?? 0;
  const scopePrefix = `eai deploy app ${operation.appKey} --target eai --tenant-id ${operation.tenantId} --target-tenant-id ${operation.targetTenantId} --environment ${operation.environment}`;
  const command = managedSourceResumeCommand(operation, operation.operationId);
  const recoverReviewCommand = `${scopePrefix} --recover-failed-review ${operation.operationId} --format json`;
  const recoverDeployCommand =
    operation.repositoryAuthority === "customer-owned"
      ? `${scopePrefix} --recover-failed-deploy ${operation.operationId} --workflow-run-id <run-id> --format json`
      : `${scopePrefix} --recover-failed-deploy ${operation.operationId} --format json`;
  const validExpiresAt = isStrictIso8601Timestamp(operation.expiresAt);
  const expiresAtMs = validExpiresAt ? Date.parse(operation.expiresAt) : Number.NaN;
  const deployExpired = validExpiresAt && expiresAtMs <= Date.now();
  const formattedExpiresAt = validExpiresAt ? new Date(expiresAtMs).toISOString() : "";
  const workflowFailure = parseWorkflowFailure(operation.workflowFailure);
  const nextAction =
    timedOut && operation.status === "pending_review"
      ? `Review is still pending after ${elapsedSeconds}s. Resume with: ${command}, or if checks failed recover with: ${recoverReviewCommand}`
      : timedOut && operation.status === "deploying"
        ? `Deployment is still deploying after ${elapsedSeconds}s. Continue observing with: ${command}, or if the post-merge deployment workflow failed recover with: ${recoverDeployCommand}`
        : timedOut
          ? `Publication is still ${operation.status} after ${elapsedSeconds}s. Continue observing the exact platform operation with: ${command}`
          : operation.status === "pending_review"
            ? `EAI must complete the bot PR checks and merge before deployment. Resume the exact operation with: ${command}`
            : operation.status === "deploying"
              ? deployExpired
                ? `Deployment operation ${operation.operationId} is still deploying past its expiry (${formattedExpiresAt}). Continue observing with: ${command}, or if the post-merge deployment workflow failed recover with: ${recoverDeployCommand}`
                : `Continue observing the exact platform operation with: ${command}, or if the post-merge deployment workflow failed recover with: ${recoverDeployCommand}`
              : classification === "failed" || classification === "incomplete"
                ? `Ask EAI to repair the reported publication or missing deployment evidence. Read its exact status with: ${command}`
                : `Continue observing the exact platform operation with: ${command}`;
  const result = {
    tenantId: operation.tenantId,
    targetTenantId: operation.targetTenantId,
    appKey: operation.appKey,
    operationId: operation.operationId,
    source: "eai-managed",
    sourceMode: operation.sourceMode,
    status: operation.status,
    publicationStatus: operation.status,
    error: operation.error,
    ...(workflowFailure ? { workflowFailure } : {}),
    classification,
    ...(timedOut ? { timedOut: true, waitElapsedSeconds: elapsedSeconds } : {}),
    templateCommitSha: operation.templateCommitSha,
    bundleSha256: operation.bundleSha256,
    configHash: operation.configHash,
    sourceBinding: {
      repository: `${operation.repository.owner}/${operation.repository.name}`,
      commitSha: managedSourceCommit(operation),
    },
    review: operation.review,
    ...(operation.sourceProvenance
      ? {
          sourceProvenance: operation.sourceProvenance,
          customerAuthorization: operation.customerAuthorization,
          githubApprovedReviewClaim: false,
        }
      : {}),
    deploymentId: operation.deployment?.requestId,
    activeUrl: operation.deployment?.liveUrl,
    runtimeIdentity: operation.deployment?.runtimeIdentity,
    requiresTenantInfra: operation.deployment?.requiresTenantInfra,
    latestPointerVersion: operation.deployment?.latestPointerVersion,
    expectedLatestVersion: operation.deployment?.expectedLatestVersion,
    nextAction,
  };
  if (format === "json") out.json(result);
  else {
    if (timedOut) {
      out.warn(`Timed out waiting for EAI-maintained publication ${operation.operationId} after ${elapsedSeconds}s (status: ${result.status}).`);
    } else if (operation.status === "failed") {
      out.error(`EAI-maintained publication ${operation.operationId}: ${result.status}`);
    } else {
      out.info(`EAI-maintained publication ${operation.operationId}: ${result.status}`);
    }
    if (operation.status === "failed") {
      printManagedSourceFailureDetails(operation.error);
      if (workflowFailure) out.info(`Workflow run: ${workflowFailure.workflowRunId} (attempts: ${workflowFailure.runAttemptCount})`);
    }
    if (result.activeUrl) out.info(`URL: ${result.activeUrl}`);
    out.info(nextAction);
  }
  if (classification === "failed" || classification === "incomplete" || timedOut) process.exitCode = 1;
}

export async function printManagedSourceCompletion(
  client: PlatformAPIClient,
  scope: CliManagedSourceScope,
  publication: CliManagedSourceOperation,
  wait: boolean,
  timeoutSeconds: number,
  format: string,
  timing?: ManagedSourceCompletionTiming,
  onInterruptedRead?: (read: InterruptedStatusRead) => void,
): Promise<void> {
  if (publication.status !== "completed") {
    const waitTimeout: ManagedSourceWaitTimeout | undefined =
      wait && publication.status !== "failed"
        ? {
            timedOut: true,
            elapsedSeconds: timing?.waitElapsedSeconds ?? timeoutSeconds,
          }
        : undefined;
    printManagedSourceOperation(format, publication, waitTimeout);
    return;
  }
  let pollWait = wait;
  let pollTimeoutSeconds = timeoutSeconds;
  let timedOutBeforeUnifiedPoll = false;
  if (wait && timing?.waitDeadlineMs !== undefined) {
    const remainingMs = timing.waitDeadlineMs - Date.now();
    if (remainingMs <= 0) {
      pollWait = false;
      pollTimeoutSeconds = 1;
      timedOutBeforeUnifiedPoll = true;
    } else {
      pollTimeoutSeconds = Math.max(1, Math.ceil(remainingMs / 1_000));
    }
  }
  const statusWait = { resumeCommand: managedSourceResumeCommand(scope, publication.operationId), onInterruptedRead };
  const operation = await pollExactOperation(
    client,
    {
      tenantId: scope.tenantId,
      targetTenantId: scope.targetTenantId,
      appKey: scope.appKey,
      operationId: publication.operationId,
    },
    pollWait,
    pollTimeoutSeconds,
    "eai-cli-generated",
    undefined,
    statusWait,
  );
  if (
    timedOutBeforeUnifiedPoll &&
    classifyManagedOperationStatus(operation) === "pending"
  ) {
    failOperationReadTimeout(
      publication.operationId,
      `Operation ${publication.operationId} is still ${operation.status}.`,
      statusWait,
    );
  }
  const revision = isRecord(operation.sourceRevision)
    ? operation.sourceRevision
    : undefined;
  const mergedSha = managedSourceCommit(publication);
  const hasExactMergedSha =
    typeof mergedSha === "string" && /^[a-f0-9]{40}$/.test(mergedSha);
  if (
    !hasExactMergedSha ||
    operation.environment !== publication.environment ||
    operation.configHash !== publication.configHash ||
    !revision ||
    revision.repoOwner !== publication.repository.owner ||
    revision.repoName !== publication.repository.name ||
    revision.commitSha !== mergedSha
  ) {
    fail(
      "MANAGED_SOURCE_BINDING_MISMATCH",
      "Unified deployment evidence does not match the exact EAI-maintained publication.",
      `Stop and inspect publication ${publication.operationId}; do not accept another source, environment, repository, commit, or configuration.`,
    );
  }
  printOperation(format, operation, {
    source: "eai-managed",
    publicationStatus: publication.status,
    templateCommitSha: publication.templateCommitSha,
    bundleSha256: publication.bundleSha256,
    ...(publication.sourceProvenance
      ? {
          sourceProvenance: publication.sourceProvenance,
          customerAuthorization: publication.customerAuthorization,
          githubApprovedReviewClaim: false,
        }
      : {}),
  });
  if (classifyManagedOperationStatus(operation) === "failed")
    process.exitCode = 1;
}
