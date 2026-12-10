import {
  assertManagedDeployStateMatchesOperation,
  classifyManagedOperationStatus,
  loadManagedDeployState,
  type ManagedDeployState,
} from "../lib/eai-managed-deploy.js";
import {
  PlatformAPIClient,
  isManagedPublicRequestTimeout,
  type CliManagedGithubLinkSession,
} from "../lib/api.js";
import { validateCliGithubLinkSession, type CliManagedSourceScope } from "../lib/eai-managed-source-client.js";
import {
  MANAGED_DEPLOY_ENVIRONMENTS,
  NEW_SOURCE_OPERATION_ACTION,
  fail,
  requireApiSuccess,
  type ManagedDeployExecutionContext,
} from "./eai-managed-deploy-contract.js";
import {
  dispatchWorkflow,
  verifyLocalSource,
} from "./eai-managed-deploy-github.js";
import {
  hasAcceptedWorkflowEvidence,
  isHeldForRuntime,
  pollExactOperation,
  printOperation,
  readExactOperation,
  requiresNewSourceOperation,
} from "./eai-managed-deploy-operation.js";
import { pollCustomerSourceOperation } from "./eai-managed-deploy-runtime.js";

function requireRetryServerBinding(
  state: ManagedDeployState,
  operation: Parameters<typeof assertManagedDeployStateMatchesOperation>[1],
): void {
  try {
    assertManagedDeployStateMatchesOperation(state, operation);
  } catch (error) {
    fail(
      "RETRY_SERVER_BINDING_MISMATCH",
      error instanceof Error ? error.message : String(error),
      "Do not edit retry state. Resume the exact server operation, or start a new deployment from the intended immutable commit.",
    );
  }
}

async function requireRetryGithubBinding(
  client: PlatformAPIClient,
  state: ManagedDeployState,
): Promise<void> {
  const link = validateCliGithubLinkSession(
    await requireApiSuccess(
      await client.getCliManagedGithubLinkSession(
        state.tenantId, state.appKey, state.githubLinkSessionId!,
        state.targetTenantId, state.environment,
      ),
      "RETRY_GITHUB_AUTHORITY_UNAVAILABLE",
      () => "Repair the original server-bound GitHub link; do not edit local retry state.",
    ) as unknown as CliManagedGithubLinkSession,
    {
      tenantId: state.tenantId, appKey: state.appKey, targetTenantId: state.targetTenantId,
      environment: state.environment as CliManagedSourceScope["environment"], actorId: state.actorId!,
    },
    state.githubLinkSessionId,
    true,
  );
  if (link.status !== "verified" || !link.verifiedGithubUser || link.verifiedGithubUser.id !== state.githubUserId
    || link.verifiedGithubUser.login.toLowerCase() !== state.githubLogin!.toLowerCase()
    || link.verifiedGithubUser.proofId !== state.githubProofId) {
    fail(
      "RETRY_GITHUB_BINDING_MISMATCH",
      "Stored GitHub identity does not match the original server-bound browser proof.",
      "Restore the original retry authority; do not dispatch under a different GitHub account.",
    );
  }
}

export async function loadCustomerRetryAuthority(
  operationId: string,
  tenantId: string,
  targetTenantId: string,
  appKey: string,
): Promise<ManagedDeployState> {
  let state: ManagedDeployState;
  try {
    state = await loadManagedDeployState(operationId);
  } catch {
    fail(
      "RETRY_AUTHORITY_UNAVAILABLE",
      "Protected retry state with the original PublicAPI authority is unavailable.",
      NEW_SOURCE_OPERATION_ACTION,
    );
  }
  if (
    state.tenantId !== tenantId ||
    state.targetTenantId !== targetTenantId ||
    state.appKey !== appKey
  ) {
    fail(
      "RETRY_BINDING_MISMATCH",
      "Retry state does not match the requested tenant, target tenant, and app.",
      "Use the exact original tenant and app values.",
    );
  }
  return state;
}

function finishOperation(
  execution: ManagedDeployExecutionContext,
  operation: Parameters<typeof printOperation>[1],
  extra?: Parameters<typeof printOperation>[2],
): void {
  execution.spinner?.stop();
  printOperation(execution.format, operation, extra);
  if (classifyManagedOperationStatus(operation) === "failed") process.exitCode = 1;
}

async function requireRetryActorState(
  execution: ManagedDeployExecutionContext,
  operationId: string,
): Promise<ManagedDeployState> {
  const { context, targetTenantId, appKey } = execution;
  const state = execution.retryState ?? await loadCustomerRetryAuthority(
    operationId, context.tenantId, targetTenantId, appKey,
  );
  if (!state.actorId || !state.githubLinkSessionId || !state.githubUserId || !state.githubLogin || !state.githubProofId) {
    fail("RETRY_ACTOR_BINDING_MISSING", "Retry state predates the required EAI and GitHub actor proof.", NEW_SOURCE_OPERATION_ACTION);
  }
  if (state.actorId !== context.tokens.oid) {
    fail("RETRY_ACTOR_MISMATCH", "The signed-in EAI actor does not own this retry authority.", "Sign in as the original EAI actor, then retry the exact operation.");
  }
  return state;
}

async function handoffAcceptedDeployment(
  execution: ManagedDeployExecutionContext,
  retryClient: PlatformAPIClient,
  state: ManagedDeployState,
  current: Parameters<typeof assertManagedDeployStateMatchesOperation>[1],
  operationId: string,
): Promise<void> {
  const { context, targetTenantId, appKey, options, timeoutSeconds } = execution;
  const environment = typeof current.environment === "string" ? current.environment : "";
  if (!MANAGED_DEPLOY_ENVIRONMENTS.has(environment)) {
    fail(
      "SOURCE_OPERATION_ENVIRONMENT_INVALID",
      `Source operation ${operationId} has no supported environment binding.`,
      "Do not retry this operation. Start a new EAI managed deployment so the server can issue an environment-bound source operation.",
    );
  }
  await requireRetryGithubBinding(retryClient, state);
  const timeoutHint = `Run --resume ${operationId} --wait to check whether the server already completed the rollout before re-retrying.`;
  try {
    await requireApiSuccess(
      await retryClient.requestSourceUnknownDeployment(context.tenantId, appKey, { operationId, targetTenantId, environment }),
      "DEPLOYMENT_HANDOFF_FAILED",
      (_payload, status) =>
        status === 408 || status === 504
          ? `Deployment handoff timed out on the server. ${timeoutHint}`
          : `Repair the reported runtime or TenantInfra problem, then retry ${operationId}; accepted build evidence will be reused.`,
    );
  } catch (error) {
    if (!isManagedPublicRequestTimeout(error)) throw error;
    // The server may still complete the rollout after the client request deadline expires.
    fail("DEPLOYMENT_HANDOFF_TIMEOUT", `Deployment handoff for ${operationId} timed out before PublicAPI replied.`, timeoutHint);
  }
  const operation = await pollExactOperation(
    retryClient, { tenantId: context.tenantId, targetTenantId, appKey, operationId }, options.wait, timeoutSeconds,
  );
  finishOperation(execution, operation);
}

export async function resumeCustomerSource(
  execution: ManagedDeployExecutionContext,
  operationId: string,
): Promise<void> {
  const { client, context, targetTenantId, appKey, options, timeoutSeconds, recoveryOperation } = execution;
  const operation = recoveryOperation && (!options.wait || classifyManagedOperationStatus(recoveryOperation) !== "pending")
    ? recoveryOperation
    : await pollExactOperation(
        client,
        { tenantId: context.tenantId, targetTenantId, appKey, operationId },
        options.wait,
        timeoutSeconds,
        "source-unknown",
        // Resume only observes, and a deployment held for its runtime identity moves only on --retry.
        async (pending) => !isHeldForRuntime(pending),
      );
  finishOperation(execution, operation);
}

export async function retryCustomerSource(
  execution: ManagedDeployExecutionContext,
  operationId: string,
): Promise<void> {
  const { context, targetTenantId, appKey, options, timeoutSeconds } = execution;
  const state = await requireRetryActorState(execution, operationId);
  const retryClient = new PlatformAPIClient(state.publicApiUrl, state.tenantId, {
    managedRequestTimeoutMs: timeoutSeconds * 1_000,
  });
  const current = execution.recoveryOperation ?? await readExactOperation(
    retryClient, context.tenantId, targetTenantId, appKey, operationId,
  );
  const classification = classifyManagedOperationStatus(current);
  const acceptedEvidence = hasAcceptedWorkflowEvidence(current);
  const wasDispatched = Boolean(state.dispatchedAt);
  if (classification === "succeeded" || acceptedEvidence) {
    requireRetryServerBinding(state, current);
  }
  if (classification === "succeeded") {
    finishOperation(execution, current);
    return;
  }
  if (acceptedEvidence) {
    await handoffAcceptedDeployment(execution, retryClient, state, current, operationId);
    return;
  }
  if (requiresNewSourceOperation(current)) {
    fail(
      "SOURCE_OPERATION_INACTIVE",
      `Source operation ${current.operationId} is ${current.sourceStatus} and cannot dispatch a workflow.`,
      NEW_SOURCE_OPERATION_ACTION,
    );
  }
  requireRetryServerBinding(state, current);
  if (!MANAGED_DEPLOY_ENVIRONMENTS.has(state.environment)) {
    fail("SOURCE_OPERATION_ENVIRONMENT_INVALID", "The stored operation has an unsupported environment.", NEW_SOURCE_OPERATION_ACTION);
  }
  if (!wasDispatched) {
    await requireRetryGithubBinding(retryClient, state);
    const source = await verifyLocalSource(context.root, state.repo, state.branch, state.commitSha);
    if (source.commitSha !== state.commitSha) {
      fail("RETRY_SHA_CHANGED", "The current commit differs from the stored operation commit.", `Check out ${state.commitSha}, then retry the same operation.`);
    }
    await dispatchWorkflow(state, state.publicApiUrl, context.root);
  }
  const operation = await pollCustomerSourceOperation(
    retryClient,
    state,
    options.wait,
    timeoutSeconds,
    // A retry that dispatched just now has already checked the GitHub proof.
    wasDispatched ? () => requireRetryGithubBinding(retryClient, state) : undefined,
  );
  finishOperation(
    execution,
    operation,
    wasDispatched ? {} : { repo: state.repo, ref: state.ref, commitSha: state.commitSha, configHash: state.configHash },
  );
}
