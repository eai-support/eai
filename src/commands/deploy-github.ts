import { Command } from "commander";
import {
  makeSpinner,
  normalizeFormat,
  resolveCommandContext,
} from "../lib/context.js";
import {
  parseGitHubRepository,
  requireInstallationId,
  requireManagedPublicApiUrl,
} from "../lib/eai-managed-deploy.js";
import { requireManagedScopeIdentifier } from "../lib/eai-managed-identifiers.js";
import * as out from "../lib/output.js";
import {
  apiMessage,
  fail,
  isRecord,
  responsePayload,
} from "./eai-managed-deploy-contract.js";
import { printFailure } from "./eai-managed-deploy-output.js";

const GITHUB_CONNECTION_OBJECT_TYPE = "github-connection";
const GITHUB_REPOSITORY_PART_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
const MAX_LIST_PAGES = 5;
const LIST_PAGE_LIMIT = 100;

export type GitHubAccountType = "Organization" | "User";
export type GitHubRepositorySelection = "all" | "selected";

export interface DeployGitHubConnectOptions {
  installationId: string;
  repo: string;
  tenantId?: string;
  accountType?: string;
  repositorySelection?: string;
  dryRun?: boolean;
  format: string;
  json?: boolean;
}

export interface ValidatedGitHubConnectInput {
  readonly installationId: string;
  readonly repoOwner: string;
  readonly repoName: string;
  readonly repoSlug: string;
  readonly tenantId?: string;
  readonly accountType?: GitHubAccountType;
  readonly repositorySelection?: GitHubRepositorySelection;
  readonly dryRun: boolean;
  readonly format: "text" | "json";
}

export interface ExistingGitHubConnectionRecord {
  readonly id?: string;
  readonly version?: number;
  readonly data: Record<string, unknown>;
}

export interface GitHubConnectionResourceData extends Record<string, unknown> {
  readonly tenantId: string;
  readonly targetCompanyTenantId: string;
  readonly installationId: string;
  readonly accountLogin: string;
  readonly status: "connected";
  readonly connectedAt: string;
  readonly connectedBy?: string;
  readonly accountType?: GitHubAccountType;
  readonly repositorySelection?: GitHubRepositorySelection;
  readonly metadata: {
    readonly source: "eai-cli";
    readonly repository: string;
  };
}

export interface GitHubConnectionPlan {
  readonly mode: "create" | "update" | "unchanged";
  readonly existing?: ExistingGitHubConnectionRecord;
  readonly data: GitHubConnectionResourceData;
}

function normalizeAccountType(
  value: string | undefined,
): GitHubAccountType | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "organization") return "Organization";
  if (normalized === "user") return "User";
  fail(
    "GITHUB_ACCOUNT_TYPE_INVALID",
    `Unsupported GitHub account type "${value}".`,
    "Use --account-type Organization or --account-type User.",
  );
}

function normalizeRepositorySelection(
  value: string | undefined,
): GitHubRepositorySelection | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "all" || normalized === "selected") return normalized;
  fail(
    "GITHUB_REPOSITORY_SELECTION_INVALID",
    `Unsupported repository selection "${value}".`,
    "Use --repository-selection all or --repository-selection selected.",
  );
}

/** Validate all caller inputs before touching auth context or PublicAPI. */
export function validateGitHubConnectInput(
  options: DeployGitHubConnectOptions,
): ValidatedGitHubConnectInput {
  const format = normalizeFormat(options);
  if (format !== "text" && format !== "json") {
    fail(
      "FORMAT_INVALID",
      "Choose text or json output.",
      "Use --format text or --format json.",
    );
  }
  const repository = parseGitHubRepository(options.repo);
  if (
    !GITHUB_REPOSITORY_PART_PATTERN.test(repository.owner) ||
    !GITHUB_REPOSITORY_PART_PATTERN.test(repository.name)
  ) {
    fail(
      "GITHUB_REPOSITORY_INVALID",
      `Repository "${options.repo}" is not a canonical GitHub owner/name identifier.`,
      "Pass --repo <owner/name> using canonical GitHub owner and repository names.",
    );
  }
  const installationId = String(requireInstallationId(options.installationId));
  const tenantId =
    options.tenantId !== undefined
      ? requireManagedScopeIdentifier(options.tenantId, "Tenant ID")
      : undefined;
  const accountType = normalizeAccountType(options.accountType);
  const repositorySelection = normalizeRepositorySelection(
    options.repositorySelection,
  );
  return {
    installationId,
    repoOwner: repository.owner,
    repoName: repository.name,
    repoSlug: repository.slug,
    tenantId,
    accountType,
    repositorySelection,
    dryRun: Boolean(options.dryRun),
    format,
  };
}

function extractRecords(payload: Record<string, unknown>): ExistingGitHubConnectionRecord[] {
  const rawList = Array.isArray(payload.docs)
    ? payload.docs
    : Array.isArray(payload.items)
      ? payload.items
      : Array.isArray(payload.results)
        ? payload.results
        : Array.isArray(payload.value)
          ? payload.value
          : [];
  const records: ExistingGitHubConnectionRecord[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) continue;
    const data = isRecord(item.data) ? item.data : item;
    const id =
      typeof item.id === "string" && item.id.trim() ? item.id.trim() : undefined;
    const version =
      typeof item.version === "number" &&
      Number.isInteger(item.version) &&
      item.version >= 0
        ? item.version
        : undefined;
    records.push({ id, version, data });
  }
  return records;
}

function exactStringMatch(
  value: unknown,
  expected: string,
  caseInsensitive = false,
): boolean {
  if (typeof value !== "string" || !value) return false;
  return caseInsensitive
    ? value.toLowerCase() === expected.toLowerCase()
    : value === expected;
}

function optionalAccountType(value: unknown): GitHubAccountType | undefined {
  if (value === "Organization" || value === "User") return value;
  return undefined;
}

function optionalRepositorySelection(
  value: unknown,
): GitHubRepositorySelection | undefined {
  if (value === "all" || value === "selected") return value;
  return undefined;
}

function belongsToTenant(
  data: Record<string, unknown>,
  tenantId: string,
): boolean {
  if (typeof data.targetCompanyTenantId === "string" && data.targetCompanyTenantId) {
    return data.targetCompanyTenantId === tenantId;
  }
  return data.tenantId === tenantId;
}

/** Build the exact `github-connection` resource data payload accepted by PublicAPI. */
export function buildGitHubConnectionPayload(params: {
  readonly tenantId: string;
  readonly installationId: string;
  readonly repoOwner: string;
  readonly repoSlug: string;
  readonly connectedBy?: string;
  readonly accountType?: GitHubAccountType;
  readonly repositorySelection?: GitHubRepositorySelection;
  readonly connectedAt?: string;
}): GitHubConnectionResourceData {
  return {
    tenantId: params.tenantId,
    targetCompanyTenantId: params.tenantId,
    installationId: params.installationId,
    accountLogin: params.repoOwner,
    status: "connected",
    connectedAt: params.connectedAt ?? new Date().toISOString(),
    ...(params.connectedBy ? { connectedBy: params.connectedBy } : {}),
    ...(params.accountType ? { accountType: params.accountType } : {}),
    ...(params.repositorySelection
      ? { repositorySelection: params.repositorySelection }
      : {}),
    metadata: {
      source: "eai-cli",
      repository: params.repoSlug,
    },
  };
}

/** Determine whether to keep, update in-place, or create a tenant `github-connection` record. */
export function planGitHubConnectionUpsert(params: {
  readonly records: readonly ExistingGitHubConnectionRecord[];
  readonly tenantId: string;
  readonly installationId: string;
  readonly repoOwner: string;
  readonly repoSlug: string;
  readonly connectedBy?: string;
  readonly accountType?: GitHubAccountType;
  readonly repositorySelection?: GitHubRepositorySelection;
  readonly connectedAt?: string;
}): GitHubConnectionPlan {
  const tenantRecords = params.records.filter((record) =>
    belongsToTenant(record.data, params.tenantId),
  );

  // PublicAPI requires exact string status="connected", targetCompanyTenantId, installationId, and accountLogin.
  const exactConnected = tenantRecords.find((record) => {
    const { data } = record;
    if (
      !exactStringMatch(data.status, "connected", true) ||
      !exactStringMatch(data.tenantId, params.tenantId) ||
      !exactStringMatch(data.targetCompanyTenantId, params.tenantId) ||
      !exactStringMatch(data.installationId, params.installationId) ||
      !exactStringMatch(data.accountLogin, params.repoOwner, true)
    ) {
      return false;
    }
    if (
      params.accountType !== undefined &&
      data.accountType !== params.accountType
    ) {
      return false;
    }
    if (
      params.repositorySelection !== undefined &&
      data.repositorySelection !== params.repositorySelection
    ) {
      return false;
    }
    return true;
  });

  if (exactConnected) {
    return {
      mode: "unchanged",
      existing: exactConnected,
      data: buildGitHubConnectionPayload({
        tenantId: params.tenantId,
        installationId: params.installationId,
        repoOwner:
          typeof exactConnected.data.accountLogin === "string"
            ? exactConnected.data.accountLogin
            : params.repoOwner,
        repoSlug: params.repoSlug,
        connectedBy:
          typeof exactConnected.data.connectedBy === "string" &&
          exactConnected.data.connectedBy
            ? exactConnected.data.connectedBy
            : params.connectedBy,
        accountType:
          params.accountType ??
          optionalAccountType(exactConnected.data.accountType),
        repositorySelection:
          params.repositorySelection ??
          optionalRepositorySelection(exactConnected.data.repositorySelection),
        connectedAt:
          typeof exactConnected.data.connectedAt === "string" &&
          exactConnected.data.connectedAt
            ? exactConnected.data.connectedAt
            : params.connectedAt,
      }),
    };
  }

  const updatableByAccount = tenantRecords.find(
    (record) =>
      record.id !== undefined &&
      record.version !== undefined &&
      exactStringMatch(record.data.accountLogin, params.repoOwner, true),
  );
  const updatableByInstallation =
    updatableByAccount ??
    tenantRecords.find(
      (record) =>
        record.id !== undefined &&
        record.version !== undefined &&
        String(record.data.installationId ?? "") === params.installationId,
    );

  if (updatableByInstallation) {
    const sameInstallation =
      String(updatableByInstallation.data.installationId ?? "") ===
      params.installationId;
    return {
      mode: "update",
      existing: updatableByInstallation,
      data: buildGitHubConnectionPayload({
        tenantId: params.tenantId,
        installationId: params.installationId,
        repoOwner: params.repoOwner,
        repoSlug: params.repoSlug,
        connectedBy: params.connectedBy,
        accountType:
          params.accountType ??
          (sameInstallation
            ? optionalAccountType(updatableByInstallation.data.accountType)
            : undefined),
        repositorySelection:
          params.repositorySelection ??
          (sameInstallation
            ? optionalRepositorySelection(
                updatableByInstallation.data.repositorySelection,
              )
            : undefined),
        connectedAt: params.connectedAt,
      }),
    };
  }

  return {
    mode: "create",
    data: buildGitHubConnectionPayload({
      tenantId: params.tenantId,
      installationId: params.installationId,
      repoOwner: params.repoOwner,
      repoSlug: params.repoSlug,
      connectedBy: params.connectedBy,
      accountType: params.accountType,
      repositorySelection: params.repositorySelection,
      connectedAt: params.connectedAt,
    }),
  };
}

function connectionApiNextAction(status: number, tenantId: string): string {
  if (status === 401) {
    return "Run `eai login`, confirm the account with `eai whoami`, then retry.";
  }
  if (status === 403) {
    return `Confirm your account has workspace administrator permission on tenant ${tenantId} to manage GitHub connections, or connect GitHub in Admin Portal deployment settings.`;
  }
  if (status === 404) {
    return `Confirm tenant ${tenantId} storage and the \`github-connection\` resource type are provisioned, then retry.`;
  }
  if (status === 409) {
    return "The existing GitHub connection changed concurrently. Re-run the exact `eai deploy github connect` command.";
  }
  if (status === 400 || status === 422) {
    return "Check `--tenant-id`, `--installation-id`, and `--repo`, then retry.";
  }
  return "Inspect PublicAPI and ResourceAPI health for this tenant, then retry.";
}

export const deployGitHubCommand = new Command("github").description(
  "Manage tenant GitHub connections for deployments",
);

deployGitHubCommand
  .command("connect")
  .description(
    "Create or update a tenant GitHub connection for EAI-managed deployments",
  )
  .requiredOption(
    "--installation-id <id>",
    "Exact EAI GitHub App installation ID",
  )
  .requiredOption("--repo <owner/repo>", "Exact GitHub repository (owner/name)")
  .option(
    "--tenant-id <id>",
    "Target tenant ID (defaults to active workspace)",
  )
  .option(
    "--account-type <type>",
    "Optional GitHub account type (Organization|User)",
  )
  .option(
    "--repository-selection <selection>",
    "Optional installation repository scope (all|selected)",
  )
  .option(
    "--dry-run",
    "Validate and inspect existing tenant connections without writing",
    false,
  )
  .option("--format <format>", "Output format (text|json)", "text")
  .option("--json", "Output raw JSON (deprecated, use --format json)", false)
  .addHelpText(
    "after",
    `
Examples:
  $ eai deploy github connect --installation-id 12345 --repo org/my-app
  $ eai deploy github connect --tenant-id tenant-1 --installation-id 12345 --repo org/my-app --format json
  $ eai deploy github connect --tenant-id tenant-1 --installation-id 12345 --repo org/my-app --dry-run --format json

Requires workspace administrator permission on the target tenant. PublicAPI
still verifies live GitHub App installation access to the private repository
during \`eai deploy app\`.
`,
  )
  .action(async (options: DeployGitHubConnectOptions): Promise<void> => {
    const rawFormat = normalizeFormat(options);
    const spinner = makeSpinner(
      rawFormat,
      "Checking tenant GitHub connections...",
    );
    try {
      const input = validateGitHubConnectInput(options);
      const context = await resolveCommandContext({
        tenantId: input.tenantId,
        interactive: false,
        forceRefresh: true,
        allowOutsideProject: true,
        allowSelectedWorkspaceOutsideProject: true,
        validatePublicApiUrl: requireManagedPublicApiUrl,
      });
      if (input.tenantId && context.tenantId !== input.tenantId) {
        fail(
          "TENANT_ACCOUNT_MISMATCH",
          `Active tenant ${context.tenantId} does not match ${input.tenantId}.`,
          `Run \`eai tenant select ${input.tenantId}\`, then confirm with \`eai whoami\`.`,
        );
      }
      const tenantId = context.tenantId;
      const existingRecords: ExistingGitHubConnectionRecord[] = [];
      for (let page = 1; page <= MAX_LIST_PAGES; page += 1) {
        const listResponse = await context.client.listResources(
          GITHUB_CONNECTION_OBJECT_TYPE,
          { page, limit: LIST_PAGE_LIMIT, sort: "-connectedAt" },
        );
        if (page === 1 && listResponse.status === 404) break;
        const listPayload = await responsePayload(listResponse);
        if (!listResponse.ok) {
          fail(
            "GITHUB_CONNECTION_LIST_FAILED",
            apiMessage(
              listPayload,
              `${listResponse.status} ${listResponse.statusText}`,
            ),
            connectionApiNextAction(listResponse.status, tenantId),
          );
        }
        existingRecords.push(...extractRecords(listPayload));
        if (listPayload.hasNextPage !== true) break;
      }

      const plan = planGitHubConnectionUpsert({
        records: existingRecords,
        tenantId,
        installationId: input.installationId,
        repoOwner: input.repoOwner,
        repoSlug: input.repoSlug,
        connectedBy: context.tokens.oid || undefined,
        accountType: input.accountType,
        repositorySelection: input.repositorySelection,
      });

      let resourceId = plan.existing?.id;
      let version = plan.existing?.version;
      let action: "created" | "updated" | "unchanged" | "create" | "update" =
        plan.mode;

      if (!input.dryRun) {
        if (plan.mode === "create") {
          const createResponse = await context.client.createResource(
            GITHUB_CONNECTION_OBJECT_TYPE,
            plan.data,
          );
          const createPayload = await responsePayload(createResponse);
          if (!createResponse.ok) {
            fail(
              "GITHUB_CONNECTION_WRITE_FAILED",
              apiMessage(
                createPayload,
                `${createResponse.status} ${createResponse.statusText}`,
              ),
              connectionApiNextAction(createResponse.status, tenantId),
            );
          }
          if (typeof createPayload.id === "string" && createPayload.id.trim()) {
            resourceId = createPayload.id.trim();
          }
          if (
            typeof createPayload.version === "number" &&
            Number.isInteger(createPayload.version)
          ) {
            version = createPayload.version;
          }
          action = "created";
        } else if (
          plan.mode === "update" &&
          plan.existing?.id !== undefined &&
          plan.existing.version !== undefined
        ) {
          const updateResponse = await context.client.updateResource(
            GITHUB_CONNECTION_OBJECT_TYPE,
            plan.existing.id,
            plan.data,
            plan.existing.version,
          );
          const updatePayload = await responsePayload(updateResponse);
          if (!updateResponse.ok) {
            fail(
              "GITHUB_CONNECTION_WRITE_FAILED",
              apiMessage(
                updatePayload,
                `${updateResponse.status} ${updateResponse.statusText}`,
              ),
              connectionApiNextAction(updateResponse.status, tenantId),
            );
          }
          if (typeof updatePayload.id === "string" && updatePayload.id.trim()) {
            resourceId = updatePayload.id.trim();
          }
          if (
            typeof updatePayload.version === "number" &&
            Number.isInteger(updatePayload.version)
          ) {
            version = updatePayload.version;
          }
          action = "updated";
        } else {
          action = "unchanged";
        }
      }

      spinner?.stop();
      const nextAction = input.dryRun
        ? `Re-run without --dry-run to apply this tenant GitHub connection for ${input.repoSlug}.`
        : `Verify the EAI GitHub App is installed on ${input.repoSlug}, then run \`eai deploy app <app-key> --target eai --tenant-id ${tenantId} --target-tenant-id <target-tenant-id> --source customer-owned --repo ${input.repoSlug} --installation-id ${input.installationId}\`.`;
      const result = {
        ok: true,
        action,
        dryRun: input.dryRun,
        tenantId,
        objectType: GITHUB_CONNECTION_OBJECT_TYPE,
        ...(resourceId ? { resourceId } : {}),
        ...(version !== undefined ? { version } : {}),
        connection: plan.data,
        nextAction,
      };
      if (input.format === "json") {
        out.json(result);
        return;
      }

      const headline = input.dryRun
        ? `Dry run (${action}): tenant GitHub connection for ${input.repoSlug}`
        : action === "created"
          ? `Connected tenant GitHub installation ${input.installationId} for ${input.repoSlug}.`
          : action === "updated"
            ? `Updated tenant GitHub installation ${input.installationId} for ${input.repoSlug}.`
            : `Tenant GitHub installation ${input.installationId} for ${input.repoSlug} is already connected.`;
      out.success(headline);
      out.table([
        ["Tenant", tenantId],
        ["Account", plan.data.accountLogin],
        ["Repository", input.repoSlug],
        ["Installation ID", plan.data.installationId],
        ["Status", plan.data.status],
        ["Action", action],
        ...(resourceId ? [["Resource ID", resourceId] as [string, string]] : []),
      ]);
      out.info(
        "PublicAPI still verifies live GitHub App installation access to the private repository during deployment.",
      );
      out.info(nextAction);
    } catch (error) {
      spinner?.fail("GitHub connection setup stopped");
      printFailure(rawFormat, error);
    }
  });
