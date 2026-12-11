import type { CliManagedGithubLinkSession } from "../lib/api.js";
import {
  buildCliManagedSourceBundle,
  writeCliManagedSourceReceipt,
} from "../lib/eai-managed-source.js";
import {
  pollCliManagedSource,
  recoverAcceptedCliManagedSourceUpload,
  recoverLegacyCliManagedSourceReview,
  recoverReviewedCliManagedSourceEvidence,
  resumeCliManagedSourceUpload,
  submitCliManagedSource,
  type CliManagedSourceOperation,
} from "../lib/eai-managed-source-client.js";
import {
  NEW_SOURCE_OPERATION_ACTION,
  fail,
  type ManagedDeployExecutionContext,
} from "./eai-managed-deploy-contract.js";
import { saveManagedRecoveryAuthority } from "./eai-managed-deploy-recovery.js";
import { reportStillWaiting, type InterruptedStatusRead } from "../lib/eai-managed-status-wait.js";
import { getActiveProfile } from "../lib/profile.js";
import { printManagedSourceCompletion } from "./eai-managed-deploy-output.js";

function createRecoveryAuthoritySaver(
  execution: ManagedDeployExecutionContext,
): (prepared: { readonly operationId: string }) => Promise<void> {
  const { client, managedScope, context } = execution;
  return async (prepared) => {
    client.assertProfileAuthority();
    await saveManagedRecoveryAuthority({
      schema: "eai.managed-recovery-authority.v1",
      operationId: prepared.operationId,
      tenantId: managedScope.tenantId,
      targetTenantId: managedScope.targetTenantId,
      appKey: managedScope.appKey,
      actorId: managedScope.actorId,
      publicApiUrl: context.publicApiUrl,
      profileName: getActiveProfile(),
    });
  };
}

function updateManagedSourcePollProgress(
  spinner: ManagedDeployExecutionContext["spinner"],
  format: string,
  operation: CliManagedSourceOperation,
  elapsedMs: number,
): void {
  if (format !== "text" || !spinner) return;
  const elapsedSeconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  if (operation.status === "pending_review") {
    spinner.text = `Waiting for EAI review and merge (${elapsedSeconds}s elapsed)...`;
  } else if (
    operation.status !== "completed" &&
    operation.status !== "failed"
  ) {
    spinner.text = `Waiting for EAI managed deployment (${operation.status}, ${elapsedSeconds}s elapsed)...`;
  }
}

async function waitAndPrintManagedSource(
  execution: ManagedDeployExecutionContext,
  operationId: string,
  initial: CliManagedSourceOperation,
): Promise<void> {
  const { client, managedScope, options, timeoutSeconds, spinner, format } =
    execution;
  const waitStartedAtMs = Date.now();
  const waitDeadlineMs = waitStartedAtMs + timeoutSeconds * 1_000;
  const onInterruptedRead = (read: InterruptedStatusRead): void =>
    reportStillWaiting(format, operationId, read, spinner);
  const operation = await pollCliManagedSource(
    client,
    managedScope,
    operationId,
    { wait: options.wait, timeoutMs: Math.max(0, waitDeadlineMs - Date.now()) },
    initial,
    {
      onPoll: (currentOperation, elapsedMs) => {
        updateManagedSourcePollProgress(
          spinner,
          format,
          currentOperation,
          elapsedMs,
        );
      },
      onInterruptedRead,
    },
  );
  spinner?.stop();
  const waitElapsedSeconds = Math.max(
    0,
    Math.floor((Date.now() - waitStartedAtMs) / 1_000),
  );
  const remainingTimeoutSeconds = options.wait
    ? Math.max(1, Math.ceil((waitDeadlineMs - Date.now()) / 1_000))
    : timeoutSeconds;
  await printManagedSourceCompletion(
    client,
    managedScope,
    operation,
    options.wait,
    remainingTimeoutSeconds,
    format,
    options.wait ? { waitDeadlineMs, waitElapsedSeconds } : undefined,
    onInterruptedRead,
  );
}

/** Resume only observes; upload retry requires the orchestrator's protected original receipt. */
export async function resumeManagedSource(
  execution: ManagedDeployExecutionContext,
  operationId: string,
): Promise<void> {
  const {
    client,
    managedScope,
    context,
    options,
    timeoutSeconds,
    missingCliSourceRetryAuthority,
  } = execution;
  let current = await pollCliManagedSource(client, managedScope, operationId, {
    wait: false,
    timeoutMs: timeoutSeconds * 1_000,
  });
  if (current.status === "failed") {
    fail(
      "SOURCE_OPERATION_INACTIVE",
      `EAI-maintained source operation ${operationId} failed and cannot reuse its publication authority.`,
      NEW_SOURCE_OPERATION_ACTION,
    );
  }
  // INVARIANT: an expired ticket is omitted; only an advanced review head proves the sealed repair was applied.
  const unappliedReviewRepair =
    current.reviewRepair &&
    current.review &&
    (["number", "headBranch", "headSha", "baseSha"] as const).every(
      (key) =>
        current.review![key] === current.reviewRepair!.originalReview[key],
    );
  if (
    options.retry &&
    current.status === "pending_review" &&
    current.review &&
    current.repository.id &&
    current.repository.nodeId &&
    (!current.reviewRepair ||
      current.upload?.purpose === "review-repair" ||
      unappliedReviewRepair) &&
    (current.bundleSchemaVersion ?? "eai.cli_managed_source_bundle.v1") ===
      "eai.cli_managed_source_bundle.v1"
  ) {
    if (missingCliSourceRetryAuthority)
      fail(
        "RETRY_AUTHORITY_UNAVAILABLE",
        "The original review has no protected local retry authority.",
        `Restore its original recovery authority before retrying ${operationId}.`,
      );
    const { bundle } = await buildCliManagedSourceBundle(
      context.root,
      options.allowIgnoredFile,
    );
    current = await recoverLegacyCliManagedSourceReview(
      client,
      managedScope,
      current,
      bundle,
    );
  }
  if (
    options.retry &&
    current.status === "pending_review" &&
    current.review &&
    current.repository.id &&
    current.repository.nodeId &&
    (!current.reviewRepair ||
      current.upload?.purpose === "review-repair" ||
      unappliedReviewRepair) &&
    current.bundleSchemaVersion === "eai.cli_managed_source_bundle.v2"
  ) {
    if (missingCliSourceRetryAuthority)
      fail(
        "RETRY_AUTHORITY_UNAVAILABLE",
        "The original review has no protected local retry authority.",
        `Restore its original recovery authority before retrying ${operationId}.`,
      );
    const { bundle } = await buildCliManagedSourceBundle(
      context.root,
      options.allowIgnoredFile,
    );
    current = await recoverReviewedCliManagedSourceEvidence(
      client,
      managedScope,
      current,
      bundle,
    );
  }
  if (
    options.retry &&
    (current.status === "accepted" || current.status === "publishing")
  ) {
    const { bundle } = await buildCliManagedSourceBundle(context.root, options.allowIgnoredFile);
    if (current.status === "publishing" && missingCliSourceRetryAuthority) {
      fail(
        "RETRY_AUTHORITY_UNAVAILABLE",
        "The original publishing operation has no protected local retry authority.",
        `Restore its original recovery authority and retry ${operationId}; do not start another source operation.`,
      );
    }
    const uploadExpiresAt =
      current.upload && Date.parse(current.upload.expiresAt);
    const uploadExpired =
      uploadExpiresAt !== undefined &&
      Number.isFinite(uploadExpiresAt) &&
      uploadExpiresAt <= Date.now();
    if (
      (current.status === "accepted" &&
        (missingCliSourceRetryAuthority || !current.upload || uploadExpired)) ||
      (current.status === "publishing" && (!current.upload || uploadExpired))
    ) {
      client.assertProfileAuthority();
      current = await recoverAcceptedCliManagedSourceUpload(
        client,
        managedScope,
        current,
        bundle,
        createRecoveryAuthoritySaver(execution),
      );
    } else if (current.upload) {
      current = await resumeCliManagedSourceUpload(
        client,
        managedScope,
        current,
        bundle,
      );
    }
  }
  await waitAndPrintManagedSource(execution, operationId, current);
}

/** SECURITY: save the original profile and actor authority before any managed source upload. */
export async function startManagedSource(
  execution: ManagedDeployExecutionContext,
  link: CliManagedGithubLinkSession,
): Promise<void> {
  const { client, managedScope, context, options } = execution;
  const { bundle } = await buildCliManagedSourceBundle(
    context.root,
    options.allowIgnoredFile,
  );
  await writeCliManagedSourceReceipt(context.root, bundle);
  const submitted = await submitCliManagedSource(
    client,
    managedScope,
    link,
    bundle,
    createRecoveryAuthoritySaver(execution),
  );
  await waitAndPrintManagedSource(execution, submitted.operationId, submitted);
}
