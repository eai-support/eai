import { Command } from "commander";
import { PlatformAPIClient } from "../lib/api.js";
import { makeSpinner, normalizeFormat, resolveCommandContext } from "../lib/context.js";
import { EAI_MANAGED_WORKFLOW_PATH, requireManagedPublicApiUrl } from "../lib/eai-managed-deploy.js";
import { chooseManagedDeploySource } from "../lib/eai-managed-source.js";
import { verifyCliGithubIdentity, type CliManagedSourceScope } from "../lib/eai-managed-source-client.js";
import { assertProjectTemplateApproved } from "../lib/eai-managed-template-requirement.js";
import { startCustomerSource } from "./eai-managed-deploy-customer-source.js";
import {
  DEFAULT_TIMEOUT_SECONDS, MANAGED_DEPLOY_ENVIRONMENTS, NEW_SOURCE_OPERATION_ACTION, fail,
  type ManagedDeployExecutionContext, type ManagedDeployOptions,
} from "./eai-managed-deploy-contract.js";
import { startManagedSource, resumeManagedSource } from "./eai-managed-deploy-managed-source.js";
import { printFailure } from "./eai-managed-deploy-output.js";
import { recoverFailedManagedReview } from "./eai-managed-deploy-review-failure.js";
import { recoverFailedManagedDeploy } from "./eai-managed-deploy-workflow-failure.js";
import { readUnifiedExactOperation } from "./eai-managed-deploy-operation.js";
import { resumeCustomerSource, retryCustomerSource } from "./eai-managed-deploy-retry.js";
import { loadManagedRetryAuthority } from "./eai-managed-deploy-recovery.js";
import {
  RECOVERY_SOURCE_OPTIONS, requireRecoverySourceOptions,
  validateManagedDeployInput, validateManagedSourceRepositoryChoice,
} from "./eai-managed-deploy-validation.js";

export { managedDeployPollDelayMs, verifyGitHubAccess } from "./eai-managed-deploy-github.js";
export type { VerifiedGitHubActor } from "./eai-managed-deploy-contract.js";

const TEMPLATE_PREFLIGHT_TIMEOUT_MS = 15_000;

export const eaiManagedDeployCommand = new Command("app")
  .description("Deploy local app source through EAI-maintained or customer-owned GitHub to TenantInfra")
  .argument("<app-key>", "Existing EAI app key")
  .requiredOption("--target <target>", "Hosting target (eai)")
  .requiredOption("--tenant-id <id>", "Company tenant that owns the app enrollment")
  .option("--target-tenant-id <id>", "Required exact tenant that receives the deployed runtime")
  .option("--repo <owner/name>", "Exact GitHub repository")
  .option("--source <source>", "Source ownership (eai-managed|customer-owned); required without an interactive prompt")
  .option(
    "--allow-ignored-file <path>",
    "Upload an exact project-relative Git-ignored source file with --source eai-managed (repeatable)",
    (path, previous: string[]) => [...previous, path],
    [],
  )
  .option("--github-link-session <session-id>", "Resume the exact EAI-account GitHub browser verification")
  .option("--installation-id <id>", "Exact EAI GitHub App installation ID")
  .option("--branch <branch>", "Exact branch to bind and dispatch", "main")
  .option("--workflow <path>", "Canonical EAI workflow path", EAI_MANAGED_WORKFLOW_PATH)
  .option("--environment <environment>", "Deployment environment", "preview")
  .option("--commit <sha>", "Expected exact 40 character commit SHA")
  .option("--resume <operation-id>", "Read and wait for one exact existing operation")
  .option("--retry <operation-id>", "Retry evidence handoff, resume dispatched work, or start an undispatched operation")
  .option(
    "--recover-failed-review <operation-id>",
    "Close an EAI-maintained review whose required checks failed so the next publish can open a new review",
  )
  .option(
    "--recover-failed-deploy <operation-id>",
    "Close a deploying CLI-managed operation whose post-merge deployment workflow failed so the next publish can proceed",
  )
  .option("--workflow-run-id <id>", "Optional GitHub Actions workflow run ID to pin with --recover-failed-deploy")
  .option("--wait", "Poll the exact operation until it reaches a terminal status", true)
  .option("--no-wait", "Return after dispatch instead of polling the exact operation")
  .option("--timeout <seconds>", "Maximum exact-operation polling time", String(DEFAULT_TIMEOUT_SECONDS))
  .option("--format <format>", "Output format (text|json)", "text")
  .option("--json", "Output raw JSON (deprecated, use --format json)", false)
  .addHelpText(
    "after",
    `
Examples:
  $ eai deploy app planning-portal --target eai --tenant-id tenant-1 --target-tenant-id tenant-1 --source eai-managed
  $ eai deploy app planning-portal --target eai --tenant-id tenant-1 --target-tenant-id tenant-1 --source customer-owned --repo org/planning-portal --installation-id 12345
  $ eai deploy app planning-portal --target eai --tenant-id tenant-1 --target-tenant-id tenant-1 --environment preview --source eai-managed --resume cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa --format json
  $ eai deploy app planning-portal --target eai --tenant-id tenant-1 --target-tenant-id tenant-1 --resume source-unknown-abc123 --wait --format json
  $ eai deploy app planning-portal --target eai --tenant-id tenant-1 --target-tenant-id tenant-1 --retry source-unknown-abc123 --wait
  $ eai deploy app planning-portal --target eai --tenant-id tenant-1 --target-tenant-id tenant-1 --recover-failed-review cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  $ eai deploy app planning-portal --target eai --tenant-id tenant-1 --target-tenant-id tenant-1 --recover-failed-deploy cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa

Managed source failures retain public error codes and an already-known operation
reference. Preserve the original recovery receipt. An unknown error does not
confirm whether remote preparation started; inspect that original operation
before starting another publish. Run eai errors explain managed_source_rejected.
`,
  )
  .action(async (appKeyValue: string, options: ManagedDeployOptions, command: Command) => {
    const format = normalizeFormat(options);
    const spinner = makeSpinner(format, "Preparing EAI managed deployment...");
    try {
      const {
        appKey,
        targetTenantId,
        workflowPath,
        timeoutSeconds,
        resumeOperationId,
        retryOperationId,
        recoverReviewOperationId,
        recoverDeployOperationId,
        workflowRunId,
      } = validateManagedDeployInput(appKeyValue, options);
      const recoveryOperationId = resumeOperationId || retryOperationId;
      const retryAuthority = retryOperationId
        ? await loadManagedRetryAuthority(retryOperationId, options.tenantId, targetTenantId, appKey)
        : undefined;
      const retryState = retryAuthority?.state;
      const context = await resolveCommandContext({
        tenantId: options.tenantId,
        interactive: false,
        forceRefresh: true,
        validatePublicApiUrl: requireManagedPublicApiUrl,
        publicApiUrl: retryAuthority?.publicApiUrl,
        pinPublicApiUrl: Boolean(retryAuthority),
      });
      if (context.tenantId !== options.tenantId) {
        fail(
          "TENANT_ACCOUNT_MISMATCH",
          `Active tenant ${context.tenantId} does not match ${options.tenantId}.`,
          `Run \`eai tenant select ${options.tenantId}\`, then confirm with \`eai whoami\`.`,
        );
      }
      if (retryAuthority?.actorId && retryAuthority.actorId !== context.tokens.oid) {
        fail("RETRY_ACTOR_MISMATCH", "The signed-in EAI actor does not own this retry authority.", "Sign in as the original EAI actor, then retry the exact operation.");
      }
      const managedScope: CliManagedSourceScope = {
        tenantId: context.tenantId,
        targetTenantId,
        appKey,
        environment:
          options.environment as CliManagedSourceScope["environment"],
        actorId: context.tokens.oid || "",
      };
      const managedClient = new PlatformAPIClient(context.publicApiUrl, context.tenantId, {
        managedRequestTimeoutMs: timeoutSeconds * 1_000,
      });
      const execution: ManagedDeployExecutionContext = {
        context,
        client: managedClient,
        managedScope,
        options,
        appKey,
        targetTenantId,
        workflowPath,
        timeoutSeconds,
        format,
        spinner,
        retryState,
        missingCliSourceRetryAuthority: Boolean(retryOperationId && !retryAuthority),
      };

      if (recoverReviewOperationId) {
        await recoverFailedManagedReview(
          execution,
          recoverReviewOperationId,
          command.getOptionValueSource("environment") === "default" ? undefined : options.environment,
        );
        return;
      }

      if (recoverDeployOperationId) {
        await recoverFailedManagedDeploy(
          execution,
          recoverDeployOperationId,
          command.getOptionValueSource("environment") === "default" ? undefined : options.environment,
          workflowRunId,
        );
        return;
      }

      let recoverySource = options.source;
      if (recoveryOperationId) {
        const exactOperation = await readUnifiedExactOperation(
          managedClient, context.tenantId, targetTenantId, appKey, recoveryOperationId,
        );
        recoverySource = exactOperation.sourceMode === "eai-cli-generated" ? "eai-managed" : "customer-owned";
        if (options.source && options.source !== recoverySource) {
          fail("RECOVERY_SOURCE_MISMATCH", "The requested source conflicts with the sealed operation source mode.", "Omit --source or use the original operation's source choice.");
        }
        if (!MANAGED_DEPLOY_ENVIRONMENTS.has(exactOperation.environment)) {
          fail("SOURCE_OPERATION_ENVIRONMENT_INVALID", "The sealed operation has no supported environment binding.", NEW_SOURCE_OPERATION_ACTION);
        }
        if (command.getOptionValueSource("environment") !== "default" && options.environment !== exactOperation.environment) {
          fail("RECOVERY_ENVIRONMENT_MISMATCH", "The requested environment conflicts with the sealed operation.", "Omit --environment or use the original operation's environment.");
        }
        requireRecoverySourceOptions(
          options,
          RECOVERY_SOURCE_OPTIONS.filter((option) => {
            const source = command.getOptionValueSource(option);
            return source !== undefined && source !== "default";
          }),
          exactOperation,
        );
        managedScope.environment = exactOperation.environment as CliManagedSourceScope["environment"];
        execution.recoveryOperation = exactOperation;
      }

      if (
        recoverySource === "eai-managed" &&
        recoveryOperationId
      ) {
        await resumeManagedSource(execution, recoveryOperationId);
        return;
      }
      if (execution.missingCliSourceRetryAuthority) {
        fail("RETRY_AUTHORITY_UNAVAILABLE", "Protected retry state is missing for this source operation.", NEW_SOURCE_OPERATION_ACTION);
      }
      if (resumeOperationId) {
        await resumeCustomerSource(execution, resumeOperationId);
        return;
      }
      if (retryOperationId) {
        await retryCustomerSource(execution, retryOperationId);
        return;
      }

      spinner?.stop();
      const sourceChoice = await chooseManagedDeploySource({
        source: options.source,
        repo: options.repo,
        format,
      });
      validateManagedSourceRepositoryChoice(sourceChoice, options);
      if (
        sourceChoice === "customer-owned" &&
        (!options.repo || !options.installationId)
      ) {
        fail(
          "REPOSITORY_AUTHORITY_REQUIRED",
          "--repo and --installation-id are required for a new EAI deployment.",
          "Connect the repository to the tenant, install the EAI GitHub App, then pass both exact values.",
        );
      }
      if (sourceChoice === "eai-managed") {
        // Issues2025#3574: name the required template before asking for a GitHub link.
        await assertProjectTemplateApproved(
          managedClient, managedScope, context.root, Math.min(timeoutSeconds * 1_000, TEMPLATE_PREFLIGHT_TIMEOUT_MS),
        );
      }
      const link = await verifyCliGithubIdentity(managedClient, managedScope, {
        sessionId: options.githubLinkSession,
        interactive: Boolean(
          process.stdin.isTTY && process.stdout.isTTY && format !== "json",
        ),
        timeoutMs: timeoutSeconds * 1_000,
      });
      spinner?.start();
      if (sourceChoice === "eai-managed") {
        await startManagedSource(execution, link);
        return;
      }
      await startCustomerSource(execution, link);
    } catch (error) {
      spinner?.fail("EAI managed deployment stopped");
      printFailure(format, error);
    }
  });
