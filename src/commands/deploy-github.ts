import { stripVTControlCharacters } from "node:util";
import { Command } from "commander";
import type { PlatformAPIClient } from "../lib/api.js";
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
import { errorCatalog } from "../lib/error-codes.js";
import * as out from "../lib/output.js";
import { redactSupportText } from "../lib/support-redaction.js";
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
const MAX_UPSTREAM_MESSAGE_LENGTH = 300;
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/gu;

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
  readonly connectedAt?: string;
  readonly connectedBy?: string;
  readonly accountType?: GitHubAccountType;
  readonly repositorySelection?: GitHubRepositorySelection;
  readonly metadata?: Record<string, unknown>;
}

export interface GitHubConnectionPlan {
  readonly mode: "create" | "update" | "unchanged";
  readonly existing?: ExistingGitHubConnectionRecord;
  readonly data: GitHubConnectionResourceData;
}

/** Redact credentials, strip VT/control characters, and bound untrusted API text. */
export function sanitizeUpstreamMessage(
  value: string,
  fallback = "Request failed.",
): string {
  const clean = (input: string): string => {
    const plain = stripVTControlCharacters(input)
      .replace(/[\r\n\t]+/g, " ")
      .replace(CONTROL_CHARACTERS, "");
    const redacted = redactSupportText(plain).replace(/\s+/g, " ").trim();
    if (redacted.length <= MAX_UPSTREAM_MESSAGE_LENGTH) return redacted;
    return `${redacted.slice(0, MAX_UPSTREAM_MESSAGE_LENGTH - 3)}...`;
  };
  return clean(value) || clean(fallback);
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

/** Extract and validate `github-connection` list records, failing closed on malformed 200 payloads. */
export function extractGitHubConnectionRecords(
  payload: Record<string, unknown>,
  tenantId: string,
): ExistingGitHubConnectionRecord[] {
  const rawList = Array.isArray(payload.docs)
    ? payload.docs
    : Array.isArray(payload.items)
      ? payload.items
      : Array.isArray(payload.results)
        ? payload.results
        : Array.isArray(payload.value)
          ? payload.value
          : null;
  if (rawList === null) {
    fail(
      "GITHUB_CONNECTION_LIST_FAILED",
      "PublicAPI returned a malformed GitHub connection list response.",
      connectionApiNextAction(502, tenantId),
    );
  }
  const records: ExistingGitHubConnectionRecord[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) {
      fail(
        "GITHUB_CONNECTION_LIST_FAILED",
        "PublicAPI returned a malformed GitHub connection record.",
        connectionApiNextAction(502, tenantId),
      );
    }
    if (item.data !== undefined && !isRecord(item.data)) {
      fail(
        "GITHUB_CONNECTION_LIST_FAILED",
        "PublicAPI returned a malformed GitHub connection record payload.",
        connectionApiNextAction(502, tenantId),
      );
    }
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

/** Read all tenant `github-connection` records, failing closed on 4xx/5xx, malformed lists, or pagination truncation. */
export async function listTenantGitHubConnections(
  client: Pick<PlatformAPIClient, "listResources">,
  tenantId: string,
): Promise<ExistingGitHubConnectionRecord[]> {
  const existingRecords: ExistingGitHubConnectionRecord[] = [];
  for (let page = 1; page <= MAX_LIST_PAGES; page += 1) {
    const listResponse = await client.listResources(
      GITHUB_CONNECTION_OBJECT_TYPE,
      { page, limit: LIST_PAGE_LIMIT, sort: "-connectedAt" },
    );
    const listPayload = await responsePayload(listResponse);
    if (!listResponse.ok) {
      const fallback = `${listResponse.status} ${listResponse.statusText}`;
      fail(
        "GITHUB_CONNECTION_LIST_FAILED",
        sanitizeUpstreamMessage(apiMessage(listPayload, fallback), fallback),
        connectionApiNextAction(listResponse.status, tenantId),
      );
    }
    existingRecords.push(
      ...extractGitHubConnectionRecords(listPayload, tenantId),
    );
    if (listPayload.hasNextPage !== true) {
      return existingRecords;
    }
  }
  fail(
    "GITHUB_CONNECTION_LIST_FAILED",
    `Tenant ${tenantId} returned more than ${MAX_LIST_PAGES * LIST_PAGE_LIMIT} GitHub connection records; refusing to truncate and risk duplicate connections.`,
    "Clean up stale `github-connection` records in Admin Portal or PublicAPI, then retry.",
  );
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
  const targetTenant =
    typeof data.targetCompanyTenantId === "string"
      ? data.targetCompanyTenantId.trim()
      : "";
  const recordTenant =
    typeof data.tenantId === "string" ? data.tenantId.trim() : "";
  if (targetTenant && targetTenant !== tenantId) return false;
  if (recordTenant && recordTenant !== tenantId) return false;
  return true;
}

function connectedAtTimestamp(data: Record<string, unknown>): number {
  if (typeof data.connectedAt !== "string" || !data.connectedAt.trim()) {
    return Number.NEGATIVE_INFINITY;
  }
  const parsed = Date.parse(data.connectedAt);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

function sortRecordsNewestFirst(
  records: readonly ExistingGitHubConnectionRecord[],
): ExistingGitHubConnectionRecord[] {
  return [...records].sort(
    (left, right) =>
      connectedAtTimestamp(right.data) - connectedAtTimestamp(left.data),
  );
}

function isPortalOAuthRecord(data: Record<string, unknown>): boolean {
  if (!isRecord(data.metadata)) return false;
  return (
    data.metadata.proofKind === "github-user-oauth-v1" ||
    data.metadata.source === "github-user-oauth"
  );
}

function isCliOwnedRecord(data: Record<string, unknown>): boolean {
  return isRecord(data.metadata) && data.metadata.source === "eai-cli";
}

function matchesInstallationId(
  data: Record<string, unknown>,
  installationId: string,
): boolean {
  if (typeof data.installationId === "string") {
    return data.installationId.trim() === installationId;
  }
  if (
    typeof data.installationId === "number" &&
    Number.isSafeInteger(data.installationId)
  ) {
    return String(data.installationId) === installationId;
  }
  return false;
}

function validAccountLogin(data: Record<string, unknown>): string | undefined {
  if (typeof data.accountLogin !== "string") return undefined;
  const trimmed = data.accountLogin.trim();
  if (!trimmed || !GITHUB_REPOSITORY_PART_PATTERN.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function isActiveConnectionStatus(data: Record<string, unknown>): boolean {
  return exactStringMatch(data.status, "connected", true);
}

function isExplicitlyDisconnected(data: Record<string, unknown>): boolean {
  return (
    typeof data.status === "string" &&
    data.status.trim().length > 0 &&
    data.status.trim().toLowerCase() !== "connected"
  );
}

function isExactConnectedMatch(
  data: Record<string, unknown>,
  params: {
    readonly tenantId: string;
    readonly installationId: string;
    readonly repoOwner: string;
    readonly accountType?: GitHubAccountType;
    readonly repositorySelection?: GitHubRepositorySelection;
  },
): boolean {
  // PublicAPI requires exact lowercase status="connected", targetCompanyTenantId, string installationId, and accountLogin.
  if (
    data.status !== "connected" ||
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
}

function cloneStoredRecordData(
  data: Record<string, unknown>,
): GitHubConnectionResourceData {
  return {
    ...data,
    ...(isRecord(data.metadata) ? { metadata: { ...data.metadata } } : {}),
  } as GitHubConnectionResourceData;
}

function requireUpdatableRecord(
  record: ExistingGitHubConnectionRecord,
  tenantId: string,
): asserts record is ExistingGitHubConnectionRecord & {
  readonly id: string;
  readonly version: number;
} {
  const hasId = typeof record.id === "string" && record.id.trim().length > 0;
  const hasVersion =
    typeof record.version === "number" &&
    Number.isInteger(record.version) &&
    record.version >= 0;
  if (!hasId || !hasVersion) {
    fail(
      "GITHUB_CONNECTION_RECORD_UNUPDATABLE",
      `Existing GitHub connection record for tenant ${tenantId} is missing a valid resource ID or integer version and cannot be updated in place.`,
      "Inspect the tenant `github-connection` records in Admin Portal or PublicAPI and repair or remove the malformed record before retrying.",
    );
  }
}

function buildMergedSameInstallationPayload(
  existingData: Record<string, unknown>,
  params: {
    readonly tenantId: string;
    readonly installationId: string;
    readonly repoOwner: string;
    readonly repoSlug: string;
    readonly connectedBy?: string;
    readonly accountType?: GitHubAccountType;
    readonly repositorySelection?: GitHubRepositorySelection;
    readonly connectedAt?: string;
  },
  options: { readonly portalOAuth: boolean; readonly preserveAccountLogin: boolean },
): GitHubConnectionResourceData {
  const existingConnectedBy =
    typeof existingData.connectedBy === "string" &&
    existingData.connectedBy.trim()
      ? existingData.connectedBy
      : undefined;
  const connectedBy = existingConnectedBy ?? params.connectedBy;
  const accountType =
    params.accountType ?? optionalAccountType(existingData.accountType);
  const repositorySelection =
    params.repositorySelection ??
    optionalRepositorySelection(existingData.repositorySelection);
  const accountLogin =
    options.preserveAccountLogin &&
    typeof existingData.accountLogin === "string" &&
    existingData.accountLogin.trim()
      ? existingData.accountLogin
      : params.repoOwner;
  const existingConnectedAt =
    typeof existingData.connectedAt === "string" &&
    existingData.connectedAt.trim()
      ? existingData.connectedAt
      : undefined;
  const connectedAt =
    options.portalOAuth && isActiveConnectionStatus(existingData) && existingConnectedAt
      ? existingConnectedAt
      : (params.connectedAt ?? new Date().toISOString());
  const existingMetadata = isRecord(existingData.metadata)
    ? { ...existingData.metadata }
    : {};
  const metadata: Record<string, unknown> = options.portalOAuth
    ? {
        ...existingMetadata,
        ...(existingMetadata.repository === undefined
          ? { repository: params.repoSlug }
          : {}),
      }
    : {
        ...existingMetadata,
        source:
          typeof existingMetadata.source === "string" &&
          existingMetadata.source.trim()
            ? existingMetadata.source
            : "eai-cli",
        repository: params.repoSlug,
      };
  return {
    ...existingData,
    tenantId: params.tenantId,
    targetCompanyTenantId: params.tenantId,
    installationId: params.installationId,
    accountLogin,
    status: "connected",
    connectedAt,
    ...(connectedBy ? { connectedBy } : {}),
    ...(accountType ? { accountType } : {}),
    ...(repositorySelection ? { repositorySelection } : {}),
    metadata,
  };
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

function failPortalConnectionConflict(
  record: ExistingGitHubConnectionRecord,
  tenantId: string,
  repoOwner: string,
): never {
  const existingId = sanitizeUpstreamMessage(record.id ?? "unknown", "unknown");
  const existingInstallation = sanitizeUpstreamMessage(
    String(record.data.installationId ?? "unknown"),
    "unknown",
  );
  fail(
    "GITHUB_PORTAL_CONNECTION_CONFLICT",
    `Account "${repoOwner}" already has an Admin Portal OAuth-verified GitHub connection (resource ${existingId}, installation ${existingInstallation}) on tenant ${tenantId}.`,
    `Reconnect or update the GitHub App installation for ${repoOwner} in Admin Portal deployment settings, or disconnect the existing Portal OAuth record (${existingId}) first.`,
  );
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
  const tenantRecords = sortRecordsNewestFirst(
    params.records.filter((record) =>
      belongsToTenant(record.data, params.tenantId),
    ),
  );

  // Never silently rewrite an active connection binding this installationId to a different account.
  const crossAccountConflict = tenantRecords.find((record) => {
    if (!matchesInstallationId(record.data, params.installationId)) return false;
    if (!isActiveConnectionStatus(record.data)) return false;
    const existingLogin = validAccountLogin(record.data);
    return (
      existingLogin !== undefined &&
      existingLogin.toLowerCase() !== params.repoOwner.toLowerCase()
    );
  });
  if (crossAccountConflict) {
    const existingLogin = sanitizeUpstreamMessage(
      validAccountLogin(crossAccountConflict.data) ?? "unknown",
      "unknown",
    );
    const conflictId = sanitizeUpstreamMessage(
      crossAccountConflict.id ?? "unknown",
      "unknown",
    );
    fail(
      "GITHUB_INSTALLATION_ACCOUNT_CONFLICT",
      `GitHub App installation ${params.installationId} is already actively connected to account "${existingLogin}" (resource ${conflictId}) on tenant ${params.tenantId}.`,
      `Confirm --installation-id and --repo refer to the same GitHub account, or disconnect resource ${conflictId} before binding installation ${params.installationId} to ${params.repoOwner}.`,
    );
  }

  const accountMatches = tenantRecords.filter((record) =>
    exactStringMatch(record.data.accountLogin, params.repoOwner, true),
  );
  if (accountMatches.length > 0) {
    // Evaluate the newest record for (tenantId, accountLogin) first so older duplicates cannot mask newer changes.
    const newestAccountMatch = accountMatches[0];
    if (isExactConnectedMatch(newestAccountMatch.data, params)) {
      return {
        mode: "unchanged",
        existing: newestAccountMatch,
        data: cloneStoredRecordData(newestAccountMatch.data),
      };
    }

    // Fail closed before selecting any CLI-owned row if an active Portal OAuth record binds this account to a different installationId.
    const activePortalConflict = accountMatches.find(
      (record) =>
        isPortalOAuthRecord(record.data) &&
        !isExplicitlyDisconnected(record.data) &&
        !matchesInstallationId(record.data, params.installationId),
    );
    if (activePortalConflict) {
      failPortalConnectionConflict(
        activePortalConflict,
        params.tenantId,
        params.repoOwner,
      );
    }

    // Prefer matching CLI-owned records for in-place PUT updates to avoid touching Portal OAuth records.
    const target =
      accountMatches.find((record) => isCliOwnedRecord(record.data)) ??
      newestAccountMatch;
    const sameInstallation = matchesInstallationId(
      target.data,
      params.installationId,
    );

    if (isPortalOAuthRecord(target.data)) {
      // Never reactivate a disconnected/revoked Portal OAuth record in-place, even for the same installationId.
      if (isExplicitlyDisconnected(target.data)) {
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
      if (!sameInstallation) {
        failPortalConnectionConflict(target, params.tenantId, params.repoOwner);
      }
      requireUpdatableRecord(target, params.tenantId);
      return {
        mode: "update",
        existing: target,
        data: buildMergedSameInstallationPayload(target.data, params, {
          portalOAuth: true,
          preserveAccountLogin: true,
        }),
      };
    }

    requireUpdatableRecord(target, params.tenantId);
    if (sameInstallation) {
      return {
        mode: "update",
        existing: target,
        data: buildMergedSameInstallationPayload(target.data, params, {
          portalOAuth: false,
          preserveAccountLogin: false,
        }),
      };
    }
    return {
      mode: "update",
      existing: target,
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

  // Only match by installationId when the record's accountLogin is blank/malformed (schema repair) or status !== connected.
  const installationMatches = tenantRecords.filter(
    (record) =>
      matchesInstallationId(record.data, params.installationId) &&
      (validAccountLogin(record.data) === undefined ||
        !isActiveConnectionStatus(record.data)),
  );
  const byInstallation =
    installationMatches.find((record) => isCliOwnedRecord(record.data)) ??
    installationMatches[0];
  if (byInstallation) {
    const repairBlankLogin = validAccountLogin(byInstallation.data) === undefined;
    if (isPortalOAuthRecord(byInstallation.data)) {
      if (repairBlankLogin) {
        const existingId = sanitizeUpstreamMessage(
          byInstallation.id ?? "unknown",
          "unknown",
        );
        fail(
          "GITHUB_PORTAL_CONNECTION_CONFLICT",
          `GitHub App installation ${params.installationId} matches an Admin Portal OAuth-verified record (${existingId}) with an unreadable account login on tenant ${params.tenantId}.`,
          `Reconnect the GitHub App installation in Admin Portal deployment settings or disconnect record ${existingId} first.`,
        );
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
    requireUpdatableRecord(byInstallation, params.tenantId);
    if (repairBlankLogin) {
      return {
        mode: "update",
        existing: byInstallation,
        data: buildMergedSameInstallationPayload(byInstallation.data, params, {
          portalOAuth: false,
          preserveAccountLogin: false,
        }),
      };
    }
    return {
      mode: "update",
      existing: byInstallation,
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
  return "Inspect PublicAPI and tenant resource storage health for this tenant, then retry.";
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
        onError: (code, message) => {
          const entry = errorCatalog[code];
          fail(
            code,
            sanitizeUpstreamMessage(message ?? entry.message, entry.message),
            entry.suggestion,
          );
        },
      });
      const tenantId = requireManagedScopeIdentifier(
        context.tenantId,
        "Tenant ID",
      );
      if (input.tenantId && tenantId !== input.tenantId) {
        fail(
          "TENANT_ACCOUNT_MISMATCH",
          `Active tenant ${tenantId} does not match ${input.tenantId}.`,
          `Run \`eai tenant select ${input.tenantId}\`, then confirm with \`eai whoami\`.`,
        );
      }
      const existingRecords = await listTenantGitHubConnections(
        context.client,
        tenantId,
      );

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
            const fallback = `${createResponse.status} ${createResponse.statusText}`;
            fail(
              "GITHUB_CONNECTION_WRITE_FAILED",
              sanitizeUpstreamMessage(
                apiMessage(createPayload, fallback),
                fallback,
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
        } else if (plan.mode === "update") {
          if (
            plan.existing?.id === undefined ||
            plan.existing.version === undefined
          ) {
            fail(
              "GITHUB_CONNECTION_RECORD_UNUPDATABLE",
              `Existing GitHub connection record for tenant ${tenantId} is missing a valid resource ID or integer version.`,
              "Inspect the tenant `github-connection` records in Admin Portal or PublicAPI and retry.",
            );
          }
          const updateResponse = await context.client.updateResource(
            GITHUB_CONNECTION_OBJECT_TYPE,
            plan.existing.id,
            plan.data,
            plan.existing.version,
          );
          const updatePayload = await responsePayload(updateResponse);
          if (!updateResponse.ok) {
            const fallback = `${updateResponse.status} ${updateResponse.statusText}`;
            fail(
              "GITHUB_CONNECTION_WRITE_FAILED",
              sanitizeUpstreamMessage(
                apiMessage(updatePayload, fallback),
                fallback,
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
