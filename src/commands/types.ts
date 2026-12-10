/**
 * eai types — manage Object Type definitions.
 *
 * seed:     Push local Object Types to platform via PublicAPI
 * validate: Check types against platform schema rules
 * diff:     Compare local definitions with remote platform state
 * pull:     Download remote Object Types to local TypeScript
 * define:   Interactive Object Type builder (future)
 */

import { Command } from "commander";
import ora from "ora";
import chalk from "chalk";
import inquirer from "inquirer";
import { isDeepStrictEqual } from 'node:util';
import {
  findProjectRoot,
  loadObjectTypes,
  validateObjectTypeDefinitions,
  type ObjectTypeDefinition,
} from "../lib/config.js";
import { extractServerErrorContext, PlatformAPIClient } from "../lib/api.js";
import { resolveCommandContext } from "../lib/context.js";
import { validateObjectTypeDefaultValues } from "../lib/object-type-defaults.js";
import { deriveObjectTypeSlugV1, isCanonicalObjectTypeSlug } from "../lib/object-type-identifiers.js";
import { isRecord, toObjectTypeSlug } from "../lib/utils.js";
import * as out from "../lib/output.js";
import { ErrorCode, exitWithError } from "../lib/error-codes.js";
import { readConsistentObjectTypes } from "../lib/object-type-export.js";
import { extractPublishedSchemaTypes, matchPublishedType, failResourceResponse, buildMissingPublishedTypeMessage } from './resources.js';
import { normalizeFormat } from '../lib/context.js';
import { checkTypeSeedPreflight, resolveTypeSeedBinding, TypeSeedPreflightError, type TypeSeedBinding } from '../lib/type-seed-preflight.js';

export interface TenantResolution {
  tenantId?: string;
  source: "option" | "active:tenant" | "unresolved";
}

export interface TypeSeedVerificationResult {
  tenantId: string;
  requestedTypes: string[];
  matchedTypes: string[];
  missingTypes: string[];
  driftedTypes: string[];
  createdCount: number;
  updatedCount: number;
  failedCount: number;
  converged: boolean;
}

/** Reports either a planned or completed tenant-scoped Object Type publication. */
export interface TypeSeedResult {
  tenantKey: string;
  tenantId: string;
  dryRun?: boolean;
  requestedObjectTypes?: Array<{ name: string; slug?: string }>;
  created: number;
  updated: number;
  failed: number;
  skipped?: number;
  unchangedObjectTypes?: string[];
  verification?: TypeSeedVerificationResult;
  publishingMode?: "app-manifest" | "direct-object-types";
  appManifestRequestShape?:
    | "name-derived-slug"
    | "explicit-name-and-slug";
  resourceApiSchemaSync?: Record<string, unknown>;
  appManifestFallbackReason?: string;
  error?: string;
  errorCode?: string;
  nextAction?: string;
  preflight?: { ready: boolean; appKey: string; ownerTenantId: string; runtimeTenantId: string; recoveryCommand?: string };
}

interface TypeSeedPublishOutcome {
  result?: TypeSeedResult;
  fallbackReason?: string;
  expectedDefinitions?: ObjectTypeDefinition[];
}

export interface TypeDiffEntry {
  name: string;
  slug?: string;
  addedProperties: string[];
  removedProperties: string[];
  unchangedProperties: string[];
  changedProperties?: string[];
}

export interface TypeDiffResult {
  tenantKey: string;
  tenantId?: string;
  resolutionSource?: TenantResolution["source"];
  localCount: number;
  remoteCount: number;
  localOnly: TypeDiffEntry[];
  remoteOnly: TypeDiffEntry[];
  changed: TypeDiffEntry[];
  unchanged: TypeDiffEntry[];
  error?: string;
}

export interface RemoteObjectTypeDocument {
  id?: string;
  name: string;
  slug?: string;
  properties: unknown[];
  linkTypes: unknown[];
  actions: unknown[];
  storageBackend?: string;
  schemaVersion?: number;
  storageMetadataStatus?: string;
  storageBinding?: unknown;
  provisioningHints?: unknown;
  status?: string;
  publishedAt?: string | null;
}

/** Treats dry runs as plans and completed runs as successful only after convergence. */
export function shouldFailTypeSeedRun(
  results: Array<
    Pick<TypeSeedResult, "dryRun" | "verification" | "resourceApiSchemaSync" | "error" | "preflight">
  >,
): boolean {
  return results.some((result) => {
    if (result.dryRun) {
      return Boolean(result.error) || result.preflight?.ready === false;
    }
    const syncStatus = isRecord(result.resourceApiSchemaSync)
      ? String(result.resourceApiSchemaSync.status ?? "").toLowerCase()
      : undefined;
    return (
      !result.verification?.converged ||
      isBlockingResourceApiSchemaSyncStatus(syncStatus)
    );
  });
}

const RESOURCEAPI_SCHEMA_SYNC_NON_FAILURE_STATUSES = new Set([
  "synced",
]);
const RESOURCEAPI_SCHEMA_SYNC_ASYNC_STATUSES = new Set(["pending", "queued"]);
const RESOURCEAPI_SCHEMA_BACKGROUND_APPLY_UNTRUSTED_INSTALL =
  "RESOURCEAPI_SCHEMA_BACKGROUND_APPLY_UNTRUSTED_INSTALL";
const RESOURCEAPI_SCHEMA_VISIBILITY_TIMEOUT =
  "RESOURCEAPI_SCHEMA_VISIBILITY_TIMEOUT";

export interface ResourceApiSchemaSyncGuidance {
  title: string;
  currentState: string;
  reason: string;
  fix: string;
  nextSteps: string[];
  platformActionRequired: boolean;
}

function isBlockingResourceApiSchemaSyncStatus(
  status: string | undefined,
): boolean {
  if (status === undefined || status === "") {
    return true;
  }
  return !RESOURCEAPI_SCHEMA_SYNC_NON_FAILURE_STATUSES.has(status);
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const result = optionalString(value);
    if (result) {
      return result;
    }
  }
  return undefined;
}

function resourceApiSchemaSyncInstallContext(sync: Record<string, unknown>): {
  installId?: string;
  mode?: string;
  endpoint?: string;
  tenantId?: string;
} {
  const result = isRecord(sync.result) ? sync.result : {};
  const details = isRecord(sync.details) ? sync.details : {};
  const trustFingerprint = isRecord(sync.installTrustFingerprint)
    ? sync.installTrustFingerprint
    : isRecord(result.installTrustFingerprint)
      ? result.installTrustFingerprint
      : isRecord(details.installTrustFingerprint)
        ? details.installTrustFingerprint
        : {};

  return {
    installId: firstString(
      trustFingerprint.installId,
      result.installId,
      details.installId,
      sync.installId,
    ),
    mode: firstString(
      trustFingerprint.mode,
      result.mode,
      details.mode,
      sync.mode,
    ),
    endpoint: firstString(
      trustFingerprint.endpoint,
      result.endpoint,
      details.endpoint,
      sync.endpoint,
    ),
    tenantId: firstString(sync.tenantId, result.tenantId, details.tenantId),
  };
}

export function resourceApiSchemaSyncGuidance(
  sync: Record<string, unknown>,
): ResourceApiSchemaSyncGuidance | undefined {
  const errorCode = firstString(sync.errorCode, sync.error_code);
  if (errorCode === RESOURCEAPI_SCHEMA_BACKGROUND_APPLY_UNTRUSTED_INSTALL) {
    const { installId, mode, tenantId } =
      resourceApiSchemaSyncInstallContext(sync);
    const install = installId
      ? `EAI resource runtime install ${installId}`
      : "the selected EAI resource runtime install";
    const modeSentence = mode
      ? ` The tenant metadata currently says mode=${mode}.`
      : "";
    const tenantFlag = tenantId
      ? ` --tenant-id ${tenantId}`
      : " --tenant-id <tenant-id>";
    const installFlag = installId
      ? ` --install-id ${installId}`
      : " --install-id <install-id>";

    return {
      title:
        "EAI resource schema apply was skipped because the install is not trusted for automatic apply.",
      currentState:
        "The Object Types were published to platform metadata, but the live EAI resource runtime schema was not refreshed. The runtime can still serve an older schema snapshot, so reads or writes for the new Object Types may fail.",
      reason: `${install} was not accepted as an EAI-hosted install for the background schema apply.${modeSentence} EAI-managed eai-* installs should normally be mode=eai-hosted; customer-hosted-passive is only for an explicit customer-hosted passive install.`,
      fix: "A platform admin needs to repair the tenant resource runtime install metadata so the EAI-managed install is mode=eai-hosted, then re-run the resource schema apply or publish flow.",
      nextSteps: [
        `Check the current schema: eai resources schema${tenantFlag} --format json`,
        `Repair canonical EAI install metadata using platform administration tooling: npx tsx scripts-new/backfill-resourceapi-installs.ts --env <test|prod>${tenantFlag} --execute [--confirm-prod]`,
        `Refresh the EAI resource runtime after the metadata repair: eai provision resourceapi-refresh${tenantFlag}${installFlag} --apply --force-overwrite --reason "Repair EAI resource schema after install mode fix"`,
        "Retry the Object Type publish or seed command and confirm the EAI resource schema includes the new Object Types.",
      ],
      platformActionRequired: true,
    };
  }

  if (errorCode === RESOURCEAPI_SCHEMA_VISIBILITY_TIMEOUT) {
    return {
      title: "EAI resource schema visibility timed out.",
      currentState:
        "The schema apply was queued or started, but the CLI could not see the requested Object Types through the schema read path before its timeout.",
      reason:
        "This usually means the background apply is still running, the EAI resource runtime is serving a stale snapshot, or one of the requested Object Types failed to apply.",
      fix: "Check the EAI resource schema/status output and rerun the apply if the Object Types do not appear after the background work settles.",
      nextSteps: [
        "Check schema status: eai resources schema --format json",
        "If the types are still missing, rerun the EAI resource schema apply for the tenant.",
        "If it repeats, inspect platform administration and resource runtime logs for the schema apply request.",
      ],
      platformActionRequired: true,
    };
  }

  return undefined;
}

export function enrichResourceApiSchemaSync(
  sync: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!sync) {
    return undefined;
  }
  const guidance = resourceApiSchemaSyncGuidance(sync);
  return guidance ? { ...sync, guidance } : sync;
}

function readEmbeddedResourceApiSchemaSyncGuidance(
  value: unknown,
): ResourceApiSchemaSyncGuidance | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const nextSteps = readStringArray(value.nextSteps);
  if (
    typeof value.title !== "string" ||
    typeof value.currentState !== "string" ||
    typeof value.reason !== "string" ||
    typeof value.fix !== "string" ||
    nextSteps.length === 0
  ) {
    return undefined;
  }
  return {
    title: value.title,
    currentState: value.currentState,
    reason: value.reason,
    fix: value.fix,
    nextSteps,
    platformActionRequired: value.platformActionRequired === true,
  };
}

function printResourceApiSchemaSyncSummary(
  resourceApiSchemaSync: Record<string, unknown> | undefined,
): void {
  if (!resourceApiSchemaSync) {
    return;
  }
  const syncStatus = optionalString(resourceApiSchemaSync.status);
  if (!syncStatus) {
    return;
  }

  const line = `Resource schema sync: ${chalk.cyan(syncStatus)}`;
  if (isBlockingResourceApiSchemaSyncStatus(syncStatus.toLowerCase())) {
    out.warn(line);
  } else {
    out.info(line);
  }

  const guidance =
    readEmbeddedResourceApiSchemaSyncGuidance(resourceApiSchemaSync.guidance) ??
    resourceApiSchemaSyncGuidance(resourceApiSchemaSync);
  if (!guidance) {
    return;
  }

  out.warn(guidance.title);
  out.info(`Current state: ${guidance.currentState}`);
  out.info(`Reason: ${guidance.reason}`);
  out.info(`Fix: ${guidance.fix}`);
  out.info("Next steps:");
  guidance.nextSteps.forEach((step, index) => {
    out.info(`${index + 1}. ${step}`);
  });
}

export interface TypeDefaultValueValidationIssue {
  tenantKey: string;
  typeName: string;
  issue: string;
}

export interface TypeStorageValidationIssue {
  tenantKey: string;
  typeName: string;
  issue: string;
}

const VALID_STORAGE_BACKENDS = [
  "postgresql",
  "documentdb",
  "blob",
  "search",
] as const;
const VALID_STORAGE_METADATA_STATUSES = ["draft", "ready"] as const;
const APP_SQL_DATABASE_ALIAS = "tenant-postgres";
const LEGACY_SHARED_SQL_DATABASE_ALIAS = "resourceapi-postgres";

export function tenantStorageScope(tenantId: string): string {
  const scope =
    tenantId
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "")
      .slice(-12) || "tenant";
  return /^[a-z]/.test(scope) ? scope : `t${scope}`;
}

export function storageNamePrefix(parts: string[], separator = "_"): string {
  const replacement = separator === "-" ? "-" : "_";
  return parts
    .map((part) => String(part || "").toLowerCase().replace(/-/g, separator))
    .join(separator)
    .replace(/[^a-z0-9_-]+/g, replacement)
    .replace(/^[_-]+|[_-]+$/g, "");
}

export function appOwnedSqlTablePrefix(
  tenantId: string,
  tenantKey: string,
): string {
  return `${storageNamePrefix([tenantStorageScope(tenantId), tenantKey], "_")}_`;
}

export function collectTypeDefaultValueValidationIssues(
  objectTypes: Record<string, ObjectTypeDefinition[]>,
): TypeDefaultValueValidationIssue[] {
  return Object.entries(objectTypes).flatMap(([tenantKey, types]) =>
    types.flatMap((type) =>
      validateObjectTypeDefaultValues(type).map((issue) => ({
        tenantKey,
        typeName: type.name,
        issue,
      })),
    ),
  );
}

export interface TypeStorageValidationOptions {
  tenantIdsByKey?: Record<string, string | undefined>;
}

function hasStorageValue(value: unknown): boolean {
  return value !== null && value !== undefined && value !== "";
}

function getStorageBindingScope(
  binding: unknown,
  key: string,
): Record<string, unknown> | null {
  if (!isRecord(binding)) {
    return null;
  }

  const scope = binding[key];
  return isRecord(scope) ? scope : null;
}

function collectMissingStorageFields(
  scope: Record<string, unknown> | null,
  fields: string[],
): string[] {
  return fields.filter((field) => !hasStorageValue(scope?.[field]));
}

function formatStorageFieldIssue(label: string, missing: string[]): string {
  return `${label} is incomplete. Missing: ${missing.join(", ")}`;
}

/** Validate the app manifest's index and Search mapping wire shapes before publication. */
function validateStorageBindingManifestShape(binding: unknown): string[] {
  if (!isRecord(binding)) return [];
  const issues: string[] = [];

  for (const scopeKey of ["sql", "documentdb"] as const) {
    const scope = getStorageBindingScope(binding, scopeKey);
    const indexes = scope?.indexes;
    if (indexes === undefined || indexes === null) continue;
    if (!Array.isArray(indexes)) {
      issues.push(`storageBinding.${scopeKey}.indexes must be an array of objects for app manifests`);
      continue;
    }
    indexes.forEach((index, position) => {
      const fields = isRecord(index) ? index.fields : undefined;
      if (!Array.isArray(fields) || fields.some(field => typeof field !== "string")) {
        issues.push(`storageBinding.${scopeKey}.indexes[${position}].fields must be an array of strings for app manifests; field objects and dictionaries are unsupported`);
      }
    });
  }

  const mappings = getStorageBindingScope(binding, "search")?.fieldMappings;
  if (mappings !== undefined && mappings !== null
    && (!isRecord(mappings) || Object.values(mappings).some(value => typeof value !== "string"))) {
    issues.push("storageBinding.search.fieldMappings must be an object containing only string values for app manifests; mapping arrays are unsupported");
  }
  return issues;
}

export function validateObjectTypeStorageMetadata(
  type: ObjectTypeDefinition,
): string[] {
  const issues = validateStorageBindingManifestShape(type.storageBinding);
  const backend = type.storageBackend || "postgresql";
  const storageMetadataStatus = type.storageMetadataStatus || "draft";

  if (
    !VALID_STORAGE_BACKENDS.includes(
      backend as (typeof VALID_STORAGE_BACKENDS)[number],
    )
  ) {
    issues.push(
      `storageBackend "${backend}" must be one of: ${VALID_STORAGE_BACKENDS.join(", ")}`,
    );
  }

  if (
    !VALID_STORAGE_METADATA_STATUSES.includes(
      storageMetadataStatus as (typeof VALID_STORAGE_METADATA_STATUSES)[number],
    )
  ) {
    issues.push(
      `storageMetadataStatus "${storageMetadataStatus}" must be one of: ${VALID_STORAGE_METADATA_STATUSES.join(", ")}`,
    );
  }

  if (type.status === "published" && storageMetadataStatus !== "ready") {
    issues.push('published Object Types require storageMetadataStatus "ready"');
  }

  if (
    storageMetadataStatus !== "ready" ||
    !VALID_STORAGE_BACKENDS.includes(
      backend as (typeof VALID_STORAGE_BACKENDS)[number],
    )
  ) {
    return issues;
  }

  if (!isRecord(type.storageBinding)) {
    issues.push('storageMetadataStatus "ready" requires storageBinding');
    return issues;
  }

  if (backend === "postgresql") {
    const missing = collectMissingStorageFields(
      getStorageBindingScope(type.storageBinding, "sql"),
      ["databaseAlias", "tenantSchemaStrategy", "tableName"],
    );
    if (missing.length > 0) {
      issues.push(
        formatStorageFieldIssue("PostgreSQL storageBinding", missing),
      );
    }
  } else if (backend === "documentdb") {
    const missing = collectMissingStorageFields(
      getStorageBindingScope(type.storageBinding, "documentdb"),
      ["databaseAlias", "databaseName", "collectionName", "partitionKey"],
    );
    if (missing.length > 0) {
      issues.push(
        formatStorageFieldIssue("DocumentDB storageBinding", missing),
      );
    }
  } else if (backend === "blob") {
    const missing = collectMissingStorageFields(
      getStorageBindingScope(type.storageBinding, "blob"),
      ["storageAccountAlias", "containerName"],
    );
    if (missing.length > 0) {
      issues.push(formatStorageFieldIssue("Blob storageBinding", missing));
    }
  } else if (backend === "search") {
    const missing = collectMissingStorageFields(
      getStorageBindingScope(type.storageBinding, "search"),
      ["searchServiceAlias"],
    );
    if (missing.length > 0) {
      issues.push(formatStorageFieldIssue("Search storageBinding", missing));
    }
  }

  return issues;
}

const APP_USER_PERMISSIONS = ["create", "update_own", "update_any", "delete_own"];

/** App users get only the declared, unique permissions; absent means read only. */
export function validateObjectTypeAppUserPermissions(type: ObjectTypeDefinition): string[] {
  const value: unknown = type.appUserPermissions;
  if (value === undefined) return [];
  return Array.isArray(value) && value.every((item) => APP_USER_PERMISSIONS.includes(item)) && new Set(value).size === value.length
    ? []
    : [`appUserPermissions must list unique values from: ${APP_USER_PERMISSIONS.join(", ")}`];
}

export function validateObjectTypeAppOwnedStorageMetadata(
  type: ObjectTypeDefinition,
  tenantKey: string,
  tenantId?: string,
): string[] {
  const issues: string[] = [];
  const backend = type.storageBackend || "postgresql";
  const storageMetadataStatus = type.storageMetadataStatus || "draft";

  if (backend !== "postgresql" || storageMetadataStatus !== "ready") {
    return issues;
  }

  const sql = getStorageBindingScope(type.storageBinding, "sql");
  const databaseAlias = sql?.databaseAlias;
  const tableName = sql?.tableName;
  const appKeyFragment = `${storageNamePrefix([tenantKey], "_")}_`;

  if (databaseAlias === LEGACY_SHARED_SQL_DATABASE_ALIAS) {
    issues.push(
      `PostgreSQL storageBinding databaseAlias "${LEGACY_SHARED_SQL_DATABASE_ALIAS}" is a legacy shared platform alias. Use "${APP_SQL_DATABASE_ALIAS}" for tenant app Object Types.`,
    );
  }

  if (databaseAlias !== APP_SQL_DATABASE_ALIAS) {
    return issues;
  }

  if (typeof tableName !== "string" || tableName.trim() === "") {
    return issues;
  }

  if (tenantId) {
    const expectedPrefix = appOwnedSqlTablePrefix(tenantId, tenantKey);
    if (!tableName.startsWith(expectedPrefix)) {
      issues.push(
        `PostgreSQL storageBinding tableName "${tableName}" must start with app-owned prefix "${expectedPrefix}" for a new type. For a published type, keep its binding and verify the app’s schema-update permission in the runtime workspace.`,
      );
    }
    return issues;
  }

  if (!tableName.includes(appKeyFragment)) {
    issues.push(
      `PostgreSQL storageBinding tableName "${tableName}" does not include the app key fragment "${appKeyFragment}". Run eai types validate --tenant-key ${tenantKey} --tenant-id <tenant-id> to check the exact app-owned prefix.`,
    );
  }

  return issues;
}

export function collectTypeStorageValidationIssues(
  objectTypes: Record<string, ObjectTypeDefinition[]>,
  options: TypeStorageValidationOptions = {},
): TypeStorageValidationIssue[] {
  return Object.entries(objectTypes).flatMap(([tenantKey, types]) =>
    types.flatMap((type) =>
      [
        ...validateObjectTypeStorageMetadata(type),
        ...validateObjectTypeAppOwnedStorageMetadata(
          type,
          tenantKey,
          options.tenantIdsByKey?.[tenantKey],
        ),
      ].map((issue) => ({
        tenantKey,
        typeName: type.name,
        issue,
      })),
    ),
  );
}

export function resolveTenantIdForKey(
  tenantKey: string,
  explicitTenantId?: string,
  activeTenantId?: string,
): TenantResolution {
  if (explicitTenantId) {
    return { tenantId: explicitTenantId, source: "option" };
  }

  if (activeTenantId) {
    return { tenantId: activeTenantId, source: "active:tenant" };
  }

  return { source: "unresolved" };
}

function describeTenantResolutionSource(
  source: TenantResolution["source"],
): string {
  switch (source) {
    case "option":
      return "CLI override";
    case "active:tenant":
      return "active workspace";
    default:
      return "unresolved";
  }
}

function explainMissingTenantId(tenantKey: string): void {
  out.warn(`No active workspace is available for "${tenantKey}"`);
  out.info(
    `Run ${chalk.cyan("eai login")} and ${chalk.cyan("eai workspace select")} to choose the workspace to work with, or use ${chalk.cyan(`--tenant-key ${tenantKey} --tenant-id <uuid>`)}`,
  );
}

export function resolveDefaultTenantKey(
  objectTypes: Record<string, ObjectTypeDefinition[]>,
  activeTenantSlug?: string,
): string | null {
  const keys = Object.keys(objectTypes);
  if (keys.length === 1) {
    return keys[0];
  }
  if (activeTenantSlug && objectTypes[activeTenantSlug]) {
    return activeTenantSlug;
  }
  if (objectTypes.template) {
    return "template";
  }
  if (objectTypes.default) {
    return "default";
  }
  return null;
}

function toTimestamp(value: string | null | undefined): number {
  if (!value) {
    return 0;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function compareRemoteDocs(
  a: RemoteObjectTypeDocument,
  b: RemoteObjectTypeDocument,
): number {
  const publishedDelta =
    toTimestamp(b.publishedAt) - toTimestamp(a.publishedAt);
  if (publishedDelta !== 0) {
    return publishedDelta;
  }

  const aSlug = typeof a.slug === "string" ? a.slug : a.name;
  const bSlug = typeof b.slug === "string" ? b.slug : b.name;
  return aSlug.localeCompare(bSlug) || a.name.localeCompare(b.name);
}

function matchesRequestedType(
  doc: RemoteObjectTypeDocument,
  requestedType: string | Pick<ObjectTypeDefinition, "name" | "slug">,
): boolean {
  const requestedName = typeof requestedType === "string" ? requestedType : requestedType.name;
  const requestedSlug = typeof requestedType === "string"
    ? toObjectTypeSlug(requestedType)
    : requestedType.slug ?? toObjectTypeSlug(requestedType.name);
  return (
    doc.name === requestedName || doc.slug === requestedSlug
  );
}

export function findMatchingRemoteTypes(
  remoteDocs: RemoteObjectTypeDocument[],
  requestedType: string | Pick<ObjectTypeDefinition, "name" | "slug">,
): RemoteObjectTypeDocument[] {
  return remoteDocs
    .filter((doc) => matchesRequestedType(doc, requestedType))
    .sort(compareRemoteDocs);
}

function dedupeRemoteObjectTypeDocs(
  remoteDocs: RemoteObjectTypeDocument[],
): RemoteObjectTypeDocument[] {
  const bySlug = new Map<string, RemoteObjectTypeDocument>();

  for (const doc of remoteDocs) {
    const slug = typeof doc.slug === "string" ? doc.slug : doc.name;
    const existing = bySlug.get(slug);
    if (!existing || compareRemoteDocs(doc, existing) < 0) {
      bySlug.set(slug, doc);
    }
  }

  return Array.from(bySlug.values()).sort(compareRemoteDocs);
}

function extractRemoteTypeState(payload: unknown): {
  published: Set<string>;
  available: Set<string>;
} {
  const published = new Set<string>();
  const available = new Set<string>();

  const mark = (value: unknown, isPublished: boolean): void => {
    if (!isRecord(value) || typeof value.name !== "string") {
      return;
    }

    if (typeof value.slug === "string") {
      available.add(value.slug);
      if (isPublished) {
        published.add(value.slug);
      }
    }
  };

  if (isRecord(payload) && Array.isArray(payload.objectTypes)) {
    payload.objectTypes.forEach((value) => mark(value, true));
    return { published, available };
  }

  if (isRecord(payload) && Array.isArray(payload.object_types)) {
    payload.object_types.forEach((value) => mark(value, true));
    return { published, available };
  }

  if (isRecord(payload) && Array.isArray(payload.objectTypeSlugs)) {
    payload.objectTypeSlugs.forEach((value) => {
      if (typeof value !== "string" || !value.trim()) {
        return;
      }
      available.add(value);
      published.add(value);
    });
    return { published, available };
  }

  if (isRecord(payload) && Array.isArray(payload.docs)) {
    dedupeRemoteObjectTypeDocs(extractRemoteObjectTypeDocs(payload)).forEach(
      (value) => {
        const publishedState =
          value.status === "published" ||
          (value.publishedAt !== null && value.publishedAt !== undefined);
        mark(value, publishedState);
      },
    );
  }

  return { published, available };
}

function extractRemoteObjectTypeDocs(
  payload: unknown,
): RemoteObjectTypeDocument[] {
  if (!isRecord(payload) || !Array.isArray(payload.docs)) {
    return [];
  }

  return payload.docs
    .filter(
      (value): value is RemoteObjectTypeDocument =>
        isRecord(value) && typeof value.name === "string",
    )
    .map((value) => ({
      id: typeof value.id === "string" ? value.id : undefined,
      name: value.name,
      slug: typeof value.slug === "string" ? value.slug : undefined,
      properties: Array.isArray(value.properties) ? value.properties : [],
      linkTypes: Array.isArray(value.linkTypes) ? value.linkTypes : [],
      actions: Array.isArray(value.actions) ? value.actions : [],
      storageBackend:
        typeof value.storageBackend === "string"
          ? value.storageBackend
          : undefined,
      schemaVersion:
        typeof value.schemaVersion === "number"
          ? value.schemaVersion
          : undefined,
      storageMetadataStatus:
        typeof value.storageMetadataStatus === "string"
          ? value.storageMetadataStatus
          : undefined,
      storageBinding: isRecord(value.storageBinding)
        ? value.storageBinding
        : undefined,
      provisioningHints: isRecord(value.provisioningHints)
        ? value.provisioningHints
        : undefined,
      status: typeof value.status === "string" ? value.status : undefined,
      publishedAt:
        typeof value.publishedAt === "string" ? value.publishedAt : null,
    }))
    .sort(compareRemoteDocs);
}

function findMatchingRemoteType(
  remoteDocs: RemoteObjectTypeDocument[],
  requestedType: string | Pick<ObjectTypeDefinition, "name" | "slug">,
): RemoteObjectTypeDocument | undefined {
  return findMatchingRemoteTypes(remoteDocs, requestedType)[0];
}

function propertyNames(properties: unknown[]): string[] {
  return properties
    .map((property) =>
      isRecord(property) && typeof property.name === "string"
        ? property.name
        : null,
    )
    .filter((name): name is string => Boolean(name));
}

function diffEntry(
  name: string,
  slug: string | undefined,
  addedProperties: string[] = [],
  removedProperties: string[] = [],
  unchangedProperties: string[] = [],
): TypeDiffEntry {
  return {
    name,
    ...(slug ? { slug } : {}),
    addedProperties,
    removedProperties,
    unchangedProperties,
  };
}

export function diffObjectTypesForTenant(
  tenantKey: string,
  tenantId: string | undefined,
  resolutionSource: TenantResolution["source"] | undefined,
  localTypes: ObjectTypeDefinition[],
  remoteDocs: RemoteObjectTypeDocument[],
): TypeDiffResult {
  const matchedRemoteNames = new Set<string>();
  const result: TypeDiffResult = {
    tenantKey,
    tenantId,
    resolutionSource,
    localCount: localTypes.length,
    remoteCount: remoteDocs.length,
    localOnly: [],
    remoteOnly: [],
    changed: [],
    unchanged: [],
  };

  for (const localType of localTypes) {
    const remote = findMatchingRemoteType(remoteDocs, localType);
    if (!remote) {
      result.localOnly.push(
        diffEntry(localType.name, localType.slug ?? toObjectTypeSlug(localType.name)),
      );
      continue;
    }

    matchedRemoteNames.add(remote.name);
    const localPropNames = new Set(localType.properties.map((p) => p.name));
    const remotePropNames = new Set(propertyNames(remote.properties));
    const addedProperties = [...localPropNames].filter(
      (property) => !remotePropNames.has(property),
    );
    const removedProperties = [...remotePropNames].filter(
      (property) => !localPropNames.has(property),
    );
    const unchangedProperties = [...localPropNames].filter((property) =>
      remotePropNames.has(property),
    );
    const entry = diffEntry(
      localType.name,
      remote.slug ?? remote.name,
      addedProperties,
      removedProperties,
      unchangedProperties,
    );

    const changedProperties = localType.properties.filter(property => {
      const remoteProperty = remote.properties.find(value => isRecord(value) && value.name === property.name);
      if (!isRecord(remoteProperty)) return false;
      const requiredChanged = (remoteProperty.required ?? false) !== (property.required ?? false);
      if (remoteProperty.type !== property.type || requiredChanged) return true;
      if (property.type === 'relationship') return (remoteProperty.targetObjectType ?? null) !== (property.targetObjectType ?? null);
      if (property.type !== 'select') return false;
      const options = Array.isArray(remoteProperty.options) ? remoteProperty.options : [];
      return !isDeepStrictEqual(options.map(option => [option?.label, option?.value]),
        (property.options ?? []).map(option => [option.label, option.value]));
    }).map(property => property.name);
    if (changedProperties.length) {
      entry.changedProperties = changedProperties;
      entry.unchangedProperties = unchangedProperties.filter(property => !changedProperties.includes(property));
    }

    if (addedProperties.length === 0 && removedProperties.length === 0 && changedProperties.length === 0) {
      result.unchanged.push(entry);
    } else {
      result.changed.push(entry);
    }
  }

  for (const remote of remoteDocs) {
    if (!matchedRemoteNames.has(remote.name)) {
      result.remoteOnly.push(
        diffEntry(remote.name, remote.slug ?? remote.name),
      );
    }
  }

  return result;
}

export async function resolveTypesPullOutputPath(
  root: string,
  output: string,
): Promise<string> {
  const { isAbsolute, join: pathJoin } = await import("node:path");
  return isAbsolute(output) ? output : pathJoin(root, output);
}

/** Pull authoritative schema DTOs without rewriting files on a failed response. */
export async function pullObjectTypesToFile(
  client: Pick<PlatformAPIClient, "getPublishedObjectTypes">,
  tenantId: string,
  root: string,
  output: string,
): Promise<{ count: number; outputPath: string }> {
  const { basename, dirname, join: pathJoin, relative, resolve } = await import("node:path");
  const { lstat, mkdir: makeDirectory, realpath } = await import("node:fs/promises");
  const { assertDirectoryIdentities, snapshotNoLinkDirectoryPath } =
    await import('../lib/eai-managed-deploy-filesystem.js');
  const { writeObjectTypeExportFile } = await import('../lib/object-type-export-filesystem.js');
  const outputPath = await resolveTypesPullOutputPath(root, output);
  const modelPath = pathJoin(root, "src", "eai.config", "object-types");
  const canonicalPath = async (path: string): Promise<string> => {
    try { return await realpath(path); }
    catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') throw error;
      const parent = dirname(path);
      return parent === path ? resolve(path) : pathJoin(await canonicalPath(parent), basename(path));
    }
  };
  const assertGeneratedOutput = async (): Promise<void> => {
    if (await canonicalPath(resolve(outputPath)) === await canonicalPath(resolve(modelPath + ".ts"))) {
      throw new Error("Choose a generated output file; preserve src/eai.config/object-types.ts for its model definitions.");
    }
  };
  // A parent replacement redirects both sibling paths. Reserve the producer's
  // leaf name as well as its canonical path, including case-insensitive systems.
  if (basename(outputPath).toLowerCase() === 'object-types.ts') {
    throw new Error("Choose a generated output file; preserve src/eai.config/object-types.ts for its model definitions.");
  }
  await assertGeneratedOutput();
  let existingParent = dirname(resolve(outputPath));
  let parentIdentities: Awaited<ReturnType<typeof snapshotNoLinkDirectoryPath>>;
  try {
    while (true) {
      try { await lstat(existingParent); break; }
      catch (error) {
        if (!isRecord(error) || error.code !== 'ENOENT' || dirname(existingParent) === existingParent) throw error;
        existingParent = dirname(existingParent);
      }
    }
    parentIdentities = await snapshotNoLinkDirectoryPath(existingParent);
  } catch {
    throw new Error('Object Type pull could not publish or verify the generated output. Inspect the generated file before retrying.');
  }
  const docs = await readConsistentObjectTypes(client, tenantId);
  const modelRelative = relative(dirname(outputPath), modelPath).replace(/\\/g, "/");
  const modelImport = modelRelative.startsWith(".") ? modelRelative : "./" + modelRelative;
  const source = generatePulledTypesTypeScript(docs, tenantId, modelImport);
  const binding = { path: existingParent, assert: async (): Promise<void> => {
    await assertDirectoryIdentities(parentIdentities);
    await assertGeneratedOutput();
  } };
  try {
    await binding.assert();
    await makeDirectory(dirname(outputPath), { recursive: true });
    await binding.assert();
    await writeObjectTypeExportFile(outputPath, source, binding);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Choose a generated output')) throw error;
    // eslint-disable-next-line preserve-caught-error -- local I/O errors can reveal private paths; keep the public error static.
    throw new Error('Object Type pull could not publish or verify the generated output. Inspect the generated file before retrying.');
  }
  return { count: docs.length, outputPath };
}

export async function describeFailedPlatformResponse(
  response: Response,
): Promise<string> {
  const context = await extractServerErrorContext(response);
  const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
  // String() guards against a non-string slipping through (defense in depth;
  // extractServerErrorContext already coerces, but this line must never throw).
  const detail = String(context.serverMessage ?? context.rawBody ?? "").trim();

  if (!detail) {
    return status;
  }

  const truncatedDetail =
    detail.length > 500 ? `${detail.slice(0, 497)}...` : detail;
  const code = context.serverCode ? `[${context.serverCode}] ` : "";
  const requestId = context.requestId ? ` (request ${context.requestId})` : "";

  return `${status} - ${code}${truncatedDetail}${requestId}`;
}

interface PublishedBindingReviewCandidate {
  id: string;
  version: string;
}

type PublishedBindingReviewKind = "grant-required" | "binding-changed" | "review-required" | "mixed";

interface PublishedBindingReviewContext {
  binding: TypeSeedBinding;
  tenantKey: string;
  enrollmentId?: string;
  kind?: PublishedBindingReviewKind;
  candidates?: Record<string, PublishedBindingReviewCandidate>;
  definitionIds?: Record<string, string>;
  bindingChangedSlugs?: string[];
  grantRequiredSlugs?: string[];
  reviewRequiredSlugs?: string[];
  message?: string;
}

const SAFE_CLI_ARG_VALUE = /^[A-Za-z0-9_:@+][A-Za-z0-9._:@+-]{0,127}$/;

function safeCliPlaceholder(value: string | undefined, placeholder: string): string {
  if (!value || value === "." || value === ".." || !SAFE_CLI_ARG_VALUE.test(value)) {
    return placeholder;
  }
  return value;
}

function quoteSingleShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function typeSeedPreviewCommand(binding: TypeSeedBinding, tenantKey: string): string {
  const safeTenantKey = safeCliPlaceholder(tenantKey, "<tenant-key>");
  const safeRuntimeTenantId = safeCliPlaceholder(binding.runtimeTenantId, "<runtime-tenant-id>");
  const safeOwnerTenantId = safeCliPlaceholder(binding.ownerTenantId, "<owner-tenant-id>");
  const ownerFlag = binding.ownerTenantId === binding.runtimeTenantId
    ? ""
    : ` --app-tenant-id ${safeOwnerTenantId}`;
  return `eai types seed --dry-run --tenant-key ${safeTenantKey} --tenant-id ${safeRuntimeTenantId}${ownerFlag} --format json`;
}

function buildSchemaPermissionGrantCommand(
  targetSlugs: string[],
  context: PublishedBindingReviewContext,
): { command: string; scopeNote: string; safeRuntimeTenantId: string } {
  const { binding, enrollmentId, candidates, definitionIds } = context;
  const safeRuntimeTenantId = safeCliPlaceholder(binding.runtimeTenantId, "<runtime-tenant-id>");
  const safeOwnerTenantId = safeCliPlaceholder(binding.ownerTenantId, "<owner-tenant-id>");
  const safeAppKey = safeCliPlaceholder(binding.appKey, "<app-key>");
  const singleSlug = targetSlugs.length === 1 ? targetSlugs[0] : undefined;
  const singleCandidate = singleSlug ? candidates?.[singleSlug] : undefined;
  const singleDefinitionId = singleCandidate?.id ?? (singleSlug ? definitionIds?.[singleSlug] : undefined);
  const definitionIdArg = safeCliPlaceholder(singleDefinitionId, "<definition-id>");
  const grantPayload = {
    ownerTenantId: safeOwnerTenantId,
    enrollmentId: safeCliPlaceholder(enrollmentId, "<enrollment-id>"),
    sourceTenantId: binding.ownerTenantId !== binding.runtimeTenantId
      ? safeOwnerTenantId
      : "<parent-tenant-id>",
    sourceTypeId: "<parent-object-type-id>",
    version: safeCliPlaceholder(singleCandidate?.version, "<definition-updatedAt>"),
    basis: "workspace-admin",
  };
  const command =
    `eai publicapi put /v4/platform/tenants/${safeRuntimeTenantId}/apps/${safeAppKey}/schema-permissions/${definitionIdArg}` +
    ` --tenant-id ${safeRuntimeTenantId} --data ${quoteSingleShellArg(JSON.stringify(grantPayload))} --format json`;
  const affectedLabel = targetSlugs.length ? targetSlugs.join(", ") : "each changed child definition";
  const scopeNote = targetSlugs.length > 1
    ? `for each changed child definition (${affectedLabel})`
    : `for ${affectedLabel}`;
  return { command, scopeNote, safeRuntimeTenantId };
}

function buildPublishedBindingNextAction(
  slugs: string[],
  context?: PublishedBindingReviewContext,
): string {
  if (!context) {
    return "Inspect the published bindings with eai resources storage status --format json, record additive-schema permission for each changed child definition, then preview with eai types seed --dry-run --format json.";
  }
  const {
    binding,
    tenantKey,
    kind = "grant-required",
    bindingChangedSlugs = [],
    grantRequiredSlugs = [],
    reviewRequiredSlugs = [],
  } = context;
  const safeRuntimeTenantId = safeCliPlaceholder(binding.runtimeTenantId, "<runtime-tenant-id>");
  const previewCommand = typeSeedPreviewCommand(binding, tenantKey);
  const affectedLabel = slugs.length ? slugs.join(", ") : "each changed child definition";

  if (kind === "binding-changed") {
    return [
      `Keep the published PostgreSQL binding for ${affectedLabel}.`,
      `Inspect the published schema and storage bindings with eai types pull --tenant-id ${safeRuntimeTenantId} and eai resources storage status --tenant-id ${safeRuntimeTenantId} --format json,`,
      `restore the published storageBinding in src/eai.config/object-types.ts, then preview with ${previewCommand}.`,
    ].join(" ");
  }

  if (kind === "review-required") {
    return [
      `Review the published catalog, storage bindings, and app ownership for ${affectedLabel}.`,
      `Inspect the runtime workspace with eai types pull --tenant-id ${safeRuntimeTenantId} and eai resources storage status --tenant-id ${safeRuntimeTenantId} --format json,`,
      `then preview with ${previewCommand}.`,
    ].join(" ");
  }

  if (kind === "mixed") {
    const parts: string[] = [];
    if (bindingChangedSlugs.length > 0) {
      parts.push(
        `For ${bindingChangedSlugs.join(", ")} (binding changed): inspect the published schema and storage bindings with eai types pull --tenant-id ${safeRuntimeTenantId} and eai resources storage status --tenant-id ${safeRuntimeTenantId} --format json, and restore the published storageBinding in src/eai.config/object-types.ts.`,
      );
    }
    if (reviewRequiredSlugs.length > 0) {
      parts.push(
        `For ${reviewRequiredSlugs.join(", ")} (catalog/ownership review required): inspect the runtime workspace with eai types pull --tenant-id ${safeRuntimeTenantId} and eai resources storage status --tenant-id ${safeRuntimeTenantId} --format json.`,
      );
    }
    if (grantRequiredSlugs.length > 0) {
      const { command, scopeNote } = buildSchemaPermissionGrantCommand(grantRequiredSlugs, context);
      parts.push(
        `For ${grantRequiredSlugs.join(", ")} (schema-update permission required): have a workspace administrator of ${safeRuntimeTenantId} record additive-schema permission ${scopeNote} with: ${command}.`,
      );
    }
    if (parts.length === 0) {
      return [
        `Review the published catalog, storage bindings, and app ownership for ${affectedLabel}.`,
        `Inspect the runtime workspace with eai types pull --tenant-id ${safeRuntimeTenantId} and eai resources storage status --tenant-id ${safeRuntimeTenantId} --format json,`,
        `then preview with ${previewCommand}.`,
      ].join(" ");
    }
    parts.push(
      grantRequiredSlugs.length > 0
        ? `Then verify with ${previewCommand} and retry eai types seed.`
        : `Then preview with ${previewCommand}.`,
    );
    return parts.join(" ");
  }

  const { command, scopeNote } = buildSchemaPermissionGrantCommand(slugs, context);
  return `Have a workspace administrator of ${safeRuntimeTenantId} record additive-schema permission ${scopeNote} with: ${command}. Then verify with ${previewCommand} and retry eai types seed.`;
}

class PublishedBindingReviewError extends Error {
  readonly code = "EAI_PUBLISHED_BINDING_REVIEW_REQUIRED";
  readonly slugs: string[];
  readonly nextAction: string;

  constructor(slugs: string[], context?: PublishedBindingReviewContext) {
    const uniqueSlugs = [...new Set(slugs.filter((slug) => slug.length > 0))];
    const affected = uniqueSlugs.length ? ` (${uniqueSlugs.join(", ")})` : "";
    super(
      context?.message ??
        `Keep the published PostgreSQL binding${affected}. The app needs verified permission to add fields and choices to each named child definition. Existing storage and ownership are preserved.`,
    );
    this.name = "PublishedBindingReviewError";
    this.slugs = uniqueSlugs;
    this.nextAction = buildPublishedBindingNextAction(uniqueSlugs, context);
  }
}

function copyUnknownKeys(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  stripKeys: readonly string[] = [],
): Record<string, unknown> {
  const knownKeys = new Set([...Object.keys(target), ...stripKeys]);
  for (const [key, value] of Object.entries(source)) {
    if (!knownKeys.has(key) && value !== undefined) {
      target[key] = value;
    }
  }
  return target;
}

function normalizePublishedProperty(field: Record<string, unknown>): Record<string, unknown> {
  const options = field.options === undefined || field.options === null
    ? []
    : Array.isArray(field.options)
      ? field.options.map((option) =>
          isRecord(option)
            ? copyUnknownKeys(
                option,
                {
                  label: option.label ?? "",
                  value: option.value ?? "",
                },
                ["id"],
              )
            : option,
        )
      : field.options;
  return copyUnknownKeys(
    field,
    {
      name: field.name,
      type: field.type ?? "",
      required: field.required ?? false,
      indexed: field.indexed ?? false,
      serverOnly: field.serverOnly ?? false,
      defaultValue: field.defaultValue ?? null,
      description: field.description ?? null,
      label: field.label ?? null,
      targetObjectType: field.targetObjectType ?? null,
      customizationEligibility: field.customizationEligibility ?? null,
      options,
    },
    ["id"],
  );
}

function normalizePublishedLinkType(link: Record<string, unknown>): Record<string, unknown> {
  return copyUnknownKeys(
    link,
    {
      name: link.name,
      targetObjectType: link.targetObjectType ?? "",
      cardinality: link.cardinality ?? "",
      cascadeDelete: link.cascadeDelete ?? false,
    },
    ["id"],
  );
}

function normalizePublishedAction(action: Record<string, unknown>): Record<string, unknown> {
  return copyUnknownKeys(
    action,
    {
      name: action.name,
      displayName: action.displayName ?? "",
      requiredRole: action.requiredRole ?? null,
      validationRules: action.validationRules ?? null,
      sideEffects: action.sideEffects ?? null,
    },
    ["id"],
  );
}

function normalizePublishedStorageIndexes(items: unknown): unknown {
  if (items === undefined || items === null) return [];
  if (!Array.isArray(items)) return items;
  return items.map((item) =>
    isRecord(item)
      ? copyUnknownKeys(
          item,
          {
            name: item.name ?? null,
            fields: item.fields ?? [],
            unique: item.unique ?? false,
          },
          ["id"],
        )
      : item,
  );
}

function normalizePublishedTopLevelIndexes(items: unknown): unknown {
  if (items === undefined || items === null) return [];
  if (!Array.isArray(items)) return items;
  return items.map((item) =>
    isRecord(item)
      ? copyUnknownKeys(
          item,
          {
            fields: item.fields ?? [],
            unique: item.unique ?? false,
          },
          ["id"],
        )
      : item,
  );
}

function isStructurallyEmptyBindingValue(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    value === "" ||
    (Array.isArray(value) && value.length === 0)
  );
}

function isEmptyStorageBindingScope(
  scope: Record<string, unknown>,
  ignoredDefaultEntries?: Record<string, unknown>,
): boolean {
  return Object.entries(scope).every(([key, value]) => {
    if (isStructurallyEmptyBindingValue(value)) return true;
    return (
      ignoredDefaultEntries !== undefined &&
      Object.hasOwn(ignoredDefaultEntries, key) &&
      value === ignoredDefaultEntries[key]
    );
  });
}

function normalizePublishedStorageBinding(
  bindingValue: unknown,
  storageBackend: string,
  isRemote: boolean,
): unknown {
  if (bindingValue === undefined || bindingValue === null) {
    return { sql: null, documentdb: null, blob: null, search: null };
  }
  if (!isRecord(bindingValue)) return bindingValue;

  const normalizeScope = (
    name: string,
    defaults: Record<string, unknown>,
    hasIndexes: boolean,
    remoteInactiveDefaults?: Record<string, unknown>,
  ): unknown => {
    const item = bindingValue[name];
    if (item === undefined || item === null) return null;
    if (!isRecord(item)) return item;
    const isInactiveRemote = isRemote && storageBackend !== name;
    if (isEmptyStorageBindingScope(item, isInactiveRemote ? remoteInactiveDefaults : undefined)) {
      return null;
    }
    const target: Record<string, unknown> = {};
    for (const [key, fallback] of Object.entries(defaults)) {
      target[key] = item[key] ?? fallback;
    }
    if (hasIndexes) {
      target.indexes = normalizePublishedStorageIndexes(item.indexes);
    }
    return copyUnknownKeys(item, target);
  };

  return copyUnknownKeys(bindingValue, {
    sql: normalizeScope(
      "sql",
      {
        databaseAlias: null,
        tenantSchemaStrategy: "per-tenant-schema",
        schemaName: null,
        tableName: null,
      },
      true,
    ),
    documentdb: normalizeScope(
      "documentdb",
      {
        databaseAlias: null,
        databaseName: null,
        collectionName: null,
        partitionKey: "tenantId",
      },
      true,
      { partitionKey: "tenantId" },
    ),
    blob: normalizeScope(
      "blob",
      {
        storageAccountAlias: null,
        containerName: null,
        blobPrefix: null,
        metadataSchema: null,
      },
      false,
    ),
    search: normalizeScope(
      "search",
      {
        searchServiceAlias: null,
        indexName: "aicore-chunks-002",
        sourceObjectTypes: null,
        fieldMappings: null,
      },
      false,
      { indexName: "aicore-chunks-002" },
    ),
  });
}

function normalizePublishedAuthorization(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return value;
  const normalized = copyUnknownKeys(value, {
    privacyClass: value.privacyClass ?? null,
    organizationWideDefault: value.organizationWideDefault ?? null,
    spiceDbResourceType: value.spiceDbResourceType ?? null,
    permissionMap: value.permissionMap ?? null,
    filePermissionMap: value.filePermissionMap ?? null,
    linkPermissionMap: value.linkPermissionMap ?? null,
  });
  return Object.values(normalized).every((entry) => entry === null) ? null : normalized;
}

function normalizeNamedCollection(
  items: unknown,
  normalizeItem: (item: Record<string, unknown>) => Record<string, unknown>,
): Record<string, unknown>[] | null {
  if (!Array.isArray(items)) return null;
  const records: Record<string, unknown>[] = [];
  const names = new Set<string>();
  for (const item of items) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name || names.has(item.name)) {
      return null;
    }
    names.add(item.name);
    records.push(normalizeItem(item));
  }
  return records;
}

function normalizePublishedDefinitionForComparison(
  value: Record<string, unknown>,
  defaultStatus: string,
  isRemote: boolean,
): Record<string, unknown> | null {
  const properties = normalizeNamedCollection(value.properties, normalizePublishedProperty);
  const linkTypes = normalizeNamedCollection(value.linkTypes ?? [], normalizePublishedLinkType);
  const actions = normalizeNamedCollection(value.actions ?? [], normalizePublishedAction);
  if (!properties || !linkTypes || !actions) return null;
  const storageBackend = typeof value.storageBackend === "string" ? value.storageBackend : "postgresql";
  const permissions = value.appUserPermissions === undefined || value.appUserPermissions === null
    ? []
    : Array.isArray(value.appUserPermissions)
      ? [...value.appUserPermissions]
      : value.appUserPermissions;
  return {
    name: value.name ?? "",
    slug: value.slug ?? "",
    displayName: value.displayName ?? "",
    description: value.description ?? null,
    storageBackend: value.storageBackend ?? "postgresql",
    schemaVersion: value.schemaVersion ?? 1,
    storageMetadataStatus: value.storageMetadataStatus ?? "draft",
    status: value.status ?? defaultStatus,
    provisioningHints: value.provisioningHints === undefined || value.provisioningHints === null
      ? {}
      : value.provisioningHints,
    appUserPermissions: permissions,
    properties,
    linkTypes,
    actions,
    indexes: normalizePublishedTopLevelIndexes(value.indexes),
    storageBinding: normalizePublishedStorageBinding(value.storageBinding, storageBackend, isRemote),
  };
}

/** Returns true only when local definition has zero schema diff against the remote published catalog row. */
export function isPublishedTypeUnchanged(
  localType: ObjectTypeDefinition,
  remoteRow: Record<string, unknown>,
): boolean {
  if (!Array.isArray(remoteRow.properties)) return false;
  const localRecord = localType as unknown as Record<string, unknown>;
  const normalizedLocal = normalizePublishedDefinitionForComparison(localRecord, "published", false);
  const normalizedRemote = normalizePublishedDefinitionForComparison(remoteRow, "draft", true);
  if (!normalizedLocal || !normalizedRemote) return false;
  if (canonicalSchemaJson(normalizedLocal) !== canonicalSchemaJson(normalizedRemote)) {
    return false;
  }
  if (localRecord.authorization !== undefined) {
    if (
      canonicalSchemaJson(normalizePublishedAuthorization(localRecord.authorization)) !==
      canonicalSchemaJson(normalizePublishedAuthorization(remoteRow.authorization))
    ) {
      return false;
    }
  }
  const handledKeys = new Set([...Object.keys(normalizedLocal), "authorization"]);
  for (const [key, localValue] of Object.entries(localRecord)) {
    if (handledKeys.has(key) || localValue === undefined) continue;
    if (canonicalSchemaJson(localValue) !== canonicalSchemaJson(remoteRow[key])) {
      return false;
    }
  }
  return true;
}

function hasLegacyRelationship(type: ObjectTypeDefinition): boolean {
  return type.properties.some(field => field.type === 'relationship' && field.targetObjectType == null);
}

function publishedPropertyShape(field: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(field).filter(([key, value]) => {
    if (key === 'options' && Array.isArray(value) && value.length === 0) return false;
    if (['required', 'indexed', 'serverOnly'].includes(key) && value === false) return false;
    return !(value == null && ['targetObjectType', 'options', 'defaultValue', 'description', 'label', 'customizationEligibility'].includes(key));
  }));
}

function verifyPublishedRelationships(types: ObjectTypeDefinition[], records: Record<string, unknown>[], tenantId: string): void {
  for (const type of types.filter(hasLegacyRelationship)) {
    const matches = records.filter(row => row.name === type.name || row.slug === type.slug);
    const [row] = matches;
    const tenant = isRecord(row?.tenant) ? row.tenant.id : row?.tenant;
    const uniqueRequest = types.filter(local => local.name === type.name || local.slug === type.slug).length === 1;
    const published = uniqueRequest && matches.length === 1 && row.name === type.name && row.slug === type.slug
      && typeof row.id === 'string' && row.id.length > 0 && row.status === 'published' && row.scope === 'tenant'
      && tenant === tenantId && Array.isArray(row.properties) ? row.properties.filter(isRecord) : [];
    for (const field of type.properties.filter(field => field.type === 'relationship' && field.targetObjectType == null)) {
      const existing = published.filter(stored => stored.name === field.name);
      if (existing.length === 1 && type.properties.filter(local => local.name === field.name).length === 1) {
        const stored = { ...existing[0] };
        delete stored.id;
        if (isDeepStrictEqual(publishedPropertyShape(stored), publishedPropertyShape(field))) continue;
      }
      throw new Error(`OBJECT_TYPE_LINK_TARGET_UNRESOLVED: ${type.name}.${field.name} requires a target unless the identical relationship is already published in this workspace.`);
    }
  }
}

async function readPublicationCatalog(
  client: PlatformAPIClient,
  binding: TypeSeedBinding,
  types: ObjectTypeDefinition[],
  appClient: PlatformAPIClient,
  enrollmentId?: string,
  tenantKey: string = binding.appKey,
): Promise<{ docs: RemoteObjectTypeDocument[]; verified: Set<string>; skippedUnchanged: Set<string> }> {
  // Bound the name and slug lists in the encoded regional catalog query.
  const batches: ObjectTypeDefinition[][] = [];
  let batch: ObjectTypeDefinition[] = [];
  let size = 0;
  for (const type of types) {
    const entrySize = type.name.length + (type.slug?.length ?? 0) + 20;
    if (batch.length && size + entrySize > 1200) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(type);
    size += entrySize;
  }
  if (batch.length) batches.push(batch);

  const records = new Map<string, Record<string, unknown>>();
  for (const matching of batches) {
    let rows: Record<string, unknown>[];
    try {
      rows = await readConsistentObjectTypes({
        getPublishedObjectTypes: options => client.getPublishedObjectTypes({ ...options, matching }),
      }, binding.runtimeTenantId);
    } catch {
      throw new Error("Could not verify the published Object Type catalog for the runtime workspace.");
    }
    for (const row of rows) records.set(String(row.id), row);
  }
  const rows = [...records.values()];
  verifyPublishedRelationships(types, rows, binding.runtimeTenantId);
  const docs = extractRemoteObjectTypeDocs({ docs: rows })
    .filter(doc => types.some(type => matchesRequestedType(doc, type)));
  const prefix = appOwnedSqlTablePrefix(binding.runtimeTenantId, binding.appKey);
  const candidates = new Map<string, { id: string; version: string; requiresGrant: boolean }>();
  const skippedUnchanged = new Set<string>();
  for (const doc of docs) {
    if (!doc.status) throw new Error(`The runtime catalog is missing the status for ${doc.name}.`);
    if (doc.status !== "published" || (doc.storageBackend ?? "postgresql") !== "postgresql"
      || doc.storageMetadataStatus !== "ready") continue;
    const sql = getStorageBindingScope(doc.storageBinding, "sql");
    if (!sql || typeof sql.tableName !== "string" || !sql.tableName
      || typeof sql.databaseAlias !== "string" || typeof sql.tenantSchemaStrategy !== "string") {
      throw new Error(`The runtime catalog is missing the published SQL binding for ${doc.name}.`);
    }
    if (sql.databaseAlias !== APP_SQL_DATABASE_ALIAS) continue;
    const isDedicatedPostgres = sql.tenantSchemaStrategy === "per-tenant-database";
    const isLegacyPrefixedSchemaPostgres =
      sql.tenantSchemaStrategy === "per-tenant-schema" && !sql.tableName.startsWith(prefix);
    if (!isDedicatedPostgres && !isLegacyPrefixedSchemaPostgres) continue;
    const matches = types.filter(type => matchesRequestedType(doc, type));
    const [type] = matches;
    const row = doc.id ? records.get(doc.id) : undefined;
    const exactCatalogMatch =
      Boolean(doc.id) &&
      Boolean(doc.slug) &&
      matches.length === 1 &&
      type.name === doc.name &&
      type.slug === doc.slug &&
      !docs.some(other => other !== doc && matchesRequestedType(other, type)) &&
      Boolean(row) &&
      row?.scope === "tenant" &&
      (isRecord(row?.tenant) ? row.tenant.id : row?.tenant) === binding.runtimeTenantId &&
      typeof row?.updatedAt === "string" &&
      Boolean(row.updatedAt);
    if (!exactCatalogMatch) {
      if (!isDedicatedPostgres) continue;
      throw new PublishedBindingReviewError([doc.slug ?? doc.name], {
        binding,
        tenantKey,
        enrollmentId,
        kind: "review-required",
      });
    }
    const next = type.storageBinding?.sql;
    const exactSqlBinding =
      (type.storageBackend ?? "postgresql") === "postgresql" &&
      type.storageMetadataStatus === "ready" &&
      Boolean(next) &&
      next?.databaseAlias === sql.databaseAlias &&
      next?.tenantSchemaStrategy === sql.tenantSchemaStrategy &&
      (next?.schemaName ?? null) === (sql.schemaName ?? null) &&
      next?.tableName === sql.tableName;
    if (!exactSqlBinding) {
      if (!isDedicatedPostgres) continue;
      throw new PublishedBindingReviewError([doc.slug!], {
        binding,
        tenantKey,
        enrollmentId,
        kind: "binding-changed",
      });
    }
    const requiresGrant = !sql.tableName.startsWith(prefix);
    if (requiresGrant && row && isPublishedTypeUnchanged(type, row)) {
      skippedUnchanged.add(doc.slug!);
      continue;
    }
    if (!isDedicatedPostgres) continue;
    candidates.set(doc.slug!, { id: doc.id!, version: row!.updatedAt as string, requiresGrant });
  }
  const typesToPublish = types.filter(
    type => !skippedUnchanged.has(type.slug ?? deriveObjectTypeSlugV1(type.name)),
  );
  const verified = new Set<string>();
  if (candidates.size) {
    const requiredGrantSlugs = [...candidates.entries()]
      .filter(([, candidate]) => candidate.requiresGrant)
      .map(([slug]) => slug);
    const conflictSlugs = requiredGrantSlugs.length ? requiredGrantSlugs : [...candidates.keys()];
    const candidateMap = Object.fromEntries(
      [...candidates.entries()].map(([slug, candidate]) => [slug, { id: candidate.id, version: candidate.version }]),
    );
    const conflict = new PublishedBindingReviewError(conflictSlugs, {
      binding,
      tenantKey,
      enrollmentId,
      kind: "grant-required",
      candidates: candidateMap,
    });
    if (!enrollmentId) throw conflict;
    const response = await appClient.previewAppObjectTypeManifest(
      binding.appKey,
      toAppManifestObjectTypes(typesToPublish),
      binding.runtimeTenantId,
    );
    if (!response.ok) {
      const parsed = await parsePublishedBindingReviewResponse(response);
      if (parsed) {
        if (parsed.slugs.length > 0 && parsed.slugs.every(slug => candidates.has(slug))) {
          throw new PublishedBindingReviewError(parsed.slugs, {
            binding,
            tenantKey,
            enrollmentId,
            kind: parsed.kind,
            candidates: candidateMap,
            definitionIds: parsed.definitionIds,
            bindingChangedSlugs: parsed.bindingChangedSlugs,
            grantRequiredSlugs: parsed.grantRequiredSlugs,
            reviewRequiredSlugs: parsed.reviewRequiredSlugs,
          });
        }
        if (parsed.kind === "review-required") {
          throw new PublishedBindingReviewError(conflictSlugs, {
            binding,
            tenantKey,
            enrollmentId,
            kind: "review-required",
          });
        }
      }
      throw conflict;
    }
    const result: unknown = await response.json();
    if (
      !isRecord(result) ||
      result.mode !== 'preview' ||
      result.tenantId !== binding.ownerTenantId ||
      result.targetTenantId !== binding.runtimeTenantId ||
      result.appKey !== binding.appKey ||
      typeof result.enrollmentId !== 'string' ||
      result.enrollmentId !== enrollmentId ||
      !Array.isArray(result.objectTypes)
    )
      throw conflict;
    for (const pin of result.objectTypes) {
      if (!isRecord(pin) || typeof pin.slug !== 'string') throw conflict;
      const candidate = candidates.get(pin.slug);
      if (!candidate || verified.has(pin.slug) || pin.id !== candidate.id || pin.version !== candidate.version
        || typeof pin.grantId !== 'string' || !pin.grantId.trim() || typeof pin.changed !== 'boolean') throw conflict;
      verified.add(pin.slug);
    }
    const missingGrantSlugs = [...candidates.entries()]
      .filter(([slug, candidate]) => candidate.requiresGrant && !verified.has(slug))
      .map(([slug]) => slug);
    if (missingGrantSlugs.length) {
      throw new PublishedBindingReviewError(missingGrantSlugs, {
        binding,
        tenantKey,
        enrollmentId,
        kind: "grant-required",
        candidates: candidateMap,
      });
    }
  }
  const ordinaryPublishedTypes = typesToPublish.filter(type =>
    (type.status ?? 'published') === 'published' && !verified.has(type.slug ?? deriveObjectTypeSlugV1(type.name)),
  );
  if (ordinaryPublishedTypes.some(hasLegacyRelationship)) {
    const { ownerTenantId, runtimeTenantId, appKey } = binding;
    const response = await appClient.getAppDeletionPlan(ownerTenantId, appKey, runtimeTenantId);
    const plan: unknown = response.ok ? await response.json() : null;
    const claimedRows = rows.filter(row => ordinaryPublishedTypes.some(type => type.name === row.name || type.slug === row.slug));
    const conflict = new PublishedBindingReviewError(claimedRows.map(row => String(row.slug)), {
      binding,
      tenantKey,
      enrollmentId,
      kind: "review-required",
    });
    if (!isRecord(plan) || plan.tenantId !== ownerTenantId || plan.targetTenantId !== runtimeTenantId || plan.appKey !== appKey
      || plan.status !== 'planned' || plan.deletionComplete !== false || !isRecord(plan.enrollmentOwner)
      || plan.enrollmentOwner.tenantId !== ownerTenantId || typeof plan.enrollmentOwner.installId !== 'string'
      || !plan.enrollmentOwner.installId || !Array.isArray(plan.installIds) || !plan.installIds.includes(plan.enrollmentOwner.installId)
      || !Array.isArray(plan.resourcePartitions) || !Array.isArray(plan.tenantObjectTypeDocumentIds)
      || !Array.isArray(plan.retainedSharedObjectTypes)) throw conflict;
    const scopes: Record<string, unknown>[] = [];
    for (const part of plan.resourcePartitions) {
      if (!isRecord(part) || !Array.isArray(part.resourceScopes)) throw conflict;
      if (part.tenantId !== runtimeTenantId) continue;
      if (!plan.installIds.includes(part.installId) || !part.resourceScopes.every(isRecord)) throw conflict;
      scopes.push(...part.resourceScopes);
    }
    for (const row of claimedRows) {
      const matches = typesToPublish.filter(type => type.name === row.name || type.slug === row.slug);
      const modes = scopes.filter(scope => scope.objectType === row.slug);
      if (matches.length !== 1 || matches[0].name !== row.name || matches[0].slug !== row.slug
        || rows.filter(other => other.name === row.name || other.slug === row.slug).length !== 1
        || (isRecord(row.tenant) ? row.tenant.id : row.tenant) !== runtimeTenantId || row.scope !== 'tenant' || row.status !== 'published'
        || !plan.tenantObjectTypeDocumentIds.includes(row.id) || plan.retainedSharedObjectTypes.includes(row.slug)
        || !modes.length || modes.some(scope => scope.ownershipMode !== 'exclusive')) throw conflict;
    }
  }
  return { docs, verified, skippedUnchanged };
}

function appOwnedStoragePublishGuidance(
  message: string,
  tenantKey: string,
  tenantId: string,
): string {
  if (
    !/databaseAlias|storageBinding|app-owned prefix|not authorized|tableName/i.test(
      message,
    )
  ) {
    return "";
  }

  return [
    "",
    "Why this can happen: workspace app Object Types must use app-owned storage bindings. Shared platform aliases and generic table names are rejected by the platform.",
    `Inspect the current binding with eai resources storage status --tenant-id ${tenantId} --format json. Keep the published binding and verify schema-update permission for ${tenantKey} before retrying.`,
  ].join("\n");
}

async function archiveDuplicateRemoteTypes(
  client: PlatformAPIClient,
  duplicates: RemoteObjectTypeDocument[],
): Promise<number> {
  let archived = 0;

  for (const duplicate of duplicates) {
    if (!duplicate.id) {
      continue;
    }

    const response = await client.updateObjectType(duplicate.id, {
      status: "draft",
    });

    if (!response.ok) {
      throw new Error(
        `archive failed: ${await describeFailedPlatformResponse(response)}`,
      );
    }

    archived++;
  }

  return archived;
}

export async function appObjectTypePublishFallbackReason(
  response: Response,
  phase: "save" | "publish",
): Promise<string | null> {
  if (response.status === 405) {
    return `app object-type manifest ${phase} route unavailable`;
  }
  // Newer platforms expose the manifest route but return 404 "App was not found
  // for this company" when the tenant has no app enrollment for this vertical
  // (e.g. a freshly created tenant seeded straight from the repo). That is not a
  // hard failure — fall back to direct (tenant-scoped) Object Type writes, the
  // same behaviour older platforms gave via 405. Body-gated so genuine
  // route/resource 404s still surface.
  if (response.status === 404) {
    let body: string;
    try {
      body = await response.clone().text();
    } catch {
      body = "";
    }
    if (/app was not found|not found for this company/i.test(body)) {
      return `app object-type manifest ${phase} route unavailable (workspace has no app enrollment)`;
    }
  }
  return null;
}

/**
 * Serializes source Object Types into either deployed app-manifest request shape.
 * Relationship targets remain exact source slugs in both shapes.
 */
export function toAppManifestObjectTypes(
  types: ObjectTypeDefinition[],
  requestShape:
    | "name-derived-slug"
    | "explicit-name-and-slug" = "explicit-name-and-slug",
): Record<string, unknown>[] {
  return types.map((type) => {
    if (requestShape === "explicit-name-and-slug") {
      return {
        ...type,
        status: type.status ?? "published",
      };
    }

    const manifestType: Record<string, unknown> = { ...type };
    delete manifestType.slug;
    return {
      ...manifestType,
      status: type.status ?? "published",
    };
  });
}

/** Builds a converged no-op result when all published Object Types are unchanged. */
function buildUnchangedNoopSeedResult(
  tenantKey: string,
  tenantId: string,
  types: ObjectTypeDefinition[],
  skippedUnchanged: Set<string>,
  publishingMode: "app-manifest" | "direct-object-types",
  appManifestFallbackReason?: string,
): TypeSeedResult {
  return {
    tenantKey,
    tenantId,
    created: 0,
    updated: 0,
    failed: 0,
    skipped: skippedUnchanged.size,
    unchangedObjectTypes: [...skippedUnchanged],
    publishingMode,
    ...(appManifestFallbackReason ? { appManifestFallbackReason } : {}),
    verification: {
      tenantId,
      requestedTypes: types.map((type) => type.name),
      matchedTypes: types.map((type) => type.name),
      missingTypes: [],
      driftedTypes: [],
      createdCount: 0,
      updatedCount: 0,
      failedCount: 0,
      converged: true,
    },
    resourceApiSchemaSync: {
      status: "synced",
      reason: "unchanged",
    },
  };
}

/** Builds a non-mutating publication plan without claiming platform convergence. */
export function buildTypeSeedDryRunResult(
  tenantKey: string,
  tenantId: string,
  types: ObjectTypeDefinition[],
): TypeSeedResult {
  return {
    tenantKey,
    tenantId,
    dryRun: true,
    requestedObjectTypes: types.map((type) => ({
      name: type.name,
      ...(type.slug ? { slug: type.slug } : {}),
    })),
    created: 0,
    updated: 0,
    failed: 0,
    publishingMode: "app-manifest",
    appManifestRequestShape: "explicit-name-and-slug",
  };
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function readTypeSeedVerification(
  tenantId: string,
  requestedTypes: string[],
  value: unknown,
  counts: { createdCount: number; updatedCount: number; failedCount: number },
): TypeSeedVerificationResult {
  if (!isRecord(value)) {
    return {
      tenantId,
      requestedTypes,
      matchedTypes: [],
      missingTypes: requestedTypes,
      driftedTypes: [],
      ...counts,
      converged: false,
    };
  }

  return {
    tenantId: typeof value.tenantId === "string" ? value.tenantId : tenantId,
    requestedTypes: readStringArray(value.requestedTypes),
    matchedTypes: readStringArray(value.matchedTypes),
    missingTypes: readStringArray(value.missingTypes),
    driftedTypes: readStringArray(value.driftedTypes),
    createdCount:
      typeof value.createdCount === "number"
        ? value.createdCount
        : counts.createdCount,
    updatedCount:
      typeof value.updatedCount === "number"
        ? value.updatedCount
        : counts.updatedCount,
    failedCount:
      typeof value.failedCount === "number"
        ? value.failedCount
        : counts.failedCount,
    converged: value.converged === true,
  };
}

/** Converts the app-manifest publish response into the stable CLI seed result. */
export function summarizeAppObjectTypePublish(
  tenantKey: string,
  tenantId: string,
  types: ObjectTypeDefinition[],
  payload: unknown,
  appManifestRequestShape?: TypeSeedResult["appManifestRequestShape"],
): TypeSeedResult {
  const body = isRecord(payload) ? payload : {};
  const results = Array.isArray(body.results)
    ? body.results.filter(isRecord)
    : [];
  const created = results.filter(
    (result) => result.status === "created",
  ).length;
  const updated = results.filter(
    (result) => result.status === "updated",
  ).length;
  const failed = results.filter((result) => result.status === "failed").length;
  const counts = {
    createdCount: created,
    updatedCount: updated,
    failedCount: failed,
  };

  return {
    tenantKey,
    tenantId,
    created,
    updated,
    failed,
    verification: readTypeSeedVerification(
      tenantId,
      types.map((type) => type.name),
      body.verification,
      counts,
    ),
    publishingMode: "app-manifest",
    ...(appManifestRequestShape ? { appManifestRequestShape } : {}),
    resourceApiSchemaSync: isRecord(body.resourceApiSchemaSync)
      ? enrichResourceApiSchemaSync(body.resourceApiSchemaSync)
      : undefined,
  };
}

/**
 * Publishes through the app manifest and negotiates the receiver's slug shape once.
 * Falls back to legacy direct writes only when the app-manifest route is unavailable.
 */
export async function trySeedViaAppManifestPublish(
  client: PlatformAPIClient,
  tenantKey: string,
  tenantId: string,
  types: ObjectTypeDefinition[],
  runtimeTenantId: string = tenantId,
  allowDirectFallback = true,
  options?: {
    manifestTenantKey?: string;
    enrollmentId?: string;
    skippedUnchangedTypes?: ReadonlyArray<{ name: string; slug: string }>;
  },
): Promise<TypeSeedPublishOutcome> {
  const splitTenantScope = runtimeTenantId !== tenantId;
  let resolvedEnrollmentId = options?.enrollmentId;
  if (splitTenantScope) {
    const bindingResponse = await client.getBoundAppProvisioningJobs(tenantKey, runtimeTenantId);
    if (!bindingResponse.ok) {
      throw new Error(`app enrollment binding preflight failed: ${await describeFailedPlatformResponse(bindingResponse)}`);
    }
    const binding: unknown = await bindingResponse.json();
    const enrollment = isRecord(binding) && isRecord(binding.enrollment) ? binding.enrollment : null;
    const metadata = enrollment && isRecord(enrollment.metadata) ? enrollment.metadata : null;
    const childTenantIds = [enrollment?.childTenantId, metadata?.childTenantId]
      .filter((value) => value !== undefined && value !== null);
    if (!isRecord(binding) || binding.tenantId !== tenantId || binding.targetTenantId !== runtimeTenantId
      || binding.appKey !== tenantKey || childTenantIds.length === 0
      || childTenantIds.some((value) => value !== runtimeTenantId)) {
      throw new Error('app enrollment binding preflight did not match the exact parent, app, and runtime tenant');
    }
    if (!resolvedEnrollmentId && typeof binding.enrollmentId === "string" && binding.enrollmentId) {
      resolvedEnrollmentId = binding.enrollmentId;
    }
  }
  const manifestTenantKey = options?.manifestTenantKey ?? tenantKey;
  const provisioningBinding: TypeSeedBinding = { appKey: tenantKey, ownerTenantId: tenantId, runtimeTenantId, appBound: !allowDirectFallback || splitTenantScope };
  const skippedUnchangedTypes = options?.skippedUnchangedTypes ?? [];
  if (skippedUnchangedTypes.length > 0 && types.length > 0) {
    const skippedSlugs = skippedUnchangedTypes.map((item) => item.slug);
    let existingManifestResponse: Response;
    try {
      existingManifestResponse = await client.getAppObjectTypeManifest(
        tenantKey,
        splitTenantScope ? runtimeTenantId : undefined,
      );
    } catch {
      throw new PublishedBindingReviewError(skippedSlugs, {
        binding: provisioningBinding,
        tenantKey: manifestTenantKey,
        enrollmentId: resolvedEnrollmentId,
        kind: "review-required",
        message: `Could not verify the existing app object-type manifest before a partial write (${skippedSlugs.join(", ")}). Existing storage, manifest entries, and ownership are preserved.`,
      });
    }
    const readFallbackReason = await appObjectTypePublishFallbackReason(
      existingManifestResponse,
      "save",
    );
    if (readFallbackReason) {
      if (splitTenantScope || !allowDirectFallback) {
        throw new Error(`app manifest read failed for bound runtime tenant: ${readFallbackReason}`);
      }
      return { fallbackReason: readFallbackReason };
    }
    if (!existingManifestResponse.ok) {
      throw new PublishedBindingReviewError(skippedSlugs, {
        binding: provisioningBinding,
        tenantKey: manifestTenantKey,
        enrollmentId: resolvedEnrollmentId,
        kind: "review-required",
        message: `Could not verify the existing app object-type manifest before a partial write (${skippedSlugs.join(", ")}). Existing storage, manifest entries, and ownership are preserved.`,
      });
    }
    const existingManifest: unknown = await existingManifestResponse.json().catch(() => undefined);
    if (
      !isRecord(existingManifest) ||
      !Array.isArray(existingManifest.objectTypes) ||
      (existingManifest.tenantId !== undefined && existingManifest.tenantId !== tenantId) ||
      (existingManifest.appKey !== undefined && existingManifest.appKey !== tenantKey)
    ) {
      throw new PublishedBindingReviewError(skippedSlugs, {
        binding: provisioningBinding,
        tenantKey: manifestTenantKey,
        enrollmentId: resolvedEnrollmentId,
        kind: "review-required",
        message: `Could not verify the existing app object-type manifest shape before a partial write (${skippedSlugs.join(", ")}). Existing storage, manifest entries, and ownership are preserved.`,
      });
    }
    const storedSlugs = new Set<string>();
    const storedNames = new Set<string>();
    for (const entry of existingManifest.objectTypes) {
      if (!isRecord(entry)) {
        throw new PublishedBindingReviewError(skippedSlugs, {
          binding: provisioningBinding,
          tenantKey: manifestTenantKey,
          enrollmentId: resolvedEnrollmentId,
          kind: "review-required",
          message: `Could not verify the existing app object-type manifest entries before a partial write (${skippedSlugs.join(", ")}). Existing storage, manifest entries, and ownership are preserved.`,
        });
      }
      const entryName = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : undefined;
      const entrySlug = typeof entry.slug === "string" && entry.slug.trim()
        ? entry.slug.trim()
        : entryName
          ? deriveObjectTypeSlugV1(entryName)
          : undefined;
      if (!entryName && !entrySlug) {
        throw new PublishedBindingReviewError(skippedSlugs, {
          binding: provisioningBinding,
          tenantKey: manifestTenantKey,
          enrollmentId: resolvedEnrollmentId,
          kind: "review-required",
          message: `Could not verify the existing app object-type manifest entries before a partial write (${skippedSlugs.join(", ")}). Existing storage, manifest entries, and ownership are preserved.`,
        });
      }
      if (entryName) storedNames.add(entryName);
      if (entrySlug) storedSlugs.add(entrySlug);
    }
    const truncatedSlugs = skippedUnchangedTypes
      .filter((item) => storedSlugs.has(item.slug) || storedNames.has(item.name))
      .map((item) => item.slug);
    if (truncatedSlugs.length > 0) {
      throw new PublishedBindingReviewError(truncatedSlugs, {
        binding: provisioningBinding,
        tenantKey: manifestTenantKey,
        enrollmentId: resolvedEnrollmentId,
        kind: "review-required",
        message: `Refusing partial app-manifest write because it would drop existing app manifest entries (${truncatedSlugs.join(", ")}). Existing storage, manifest entries, and ownership are preserved.`,
      });
    }
  }
  let appManifestRequestShape: TypeSeedResult["appManifestRequestShape"] =
    "explicit-name-and-slug";
  let manifestResponse = await client.saveAppObjectTypeManifest(
    tenantKey,
    toAppManifestObjectTypes(types),
    splitTenantScope ? runtimeTenantId : undefined,
  );
  await throwIfTypePublicationBlocked(manifestResponse, provisioningBinding, manifestTenantKey, resolvedEnrollmentId);
  const manifestFallbackReason = await appObjectTypePublishFallbackReason(
    manifestResponse,
    "save",
  );
  if (manifestFallbackReason) {
    if (splitTenantScope || !allowDirectFallback) {
      throw new Error(`app manifest save failed for bound runtime tenant: ${manifestFallbackReason}`);
    }
    return { fallbackReason: manifestFallbackReason };
  }

  // INVARIANT: A 422 saves no manifest, so only that response permits the
  // one alternate-shape retry without duplicating a platform write.
  if (manifestResponse.status === 422) {
    const explicitFailure = await describeFailedPlatformResponse(
      manifestResponse,
    );
    const exactSlugType = types.find(
      (type) =>
        typeof type.slug === "string" &&
        type.slug !== deriveObjectTypeSlugV1(type.name),
    );
    if (exactSlugType) {
      throw new Error(
        [
          `app manifest save failed: ${explicitFailure}`,
          `The deployed platform requires explicit slug support to preserve Object Type "${exactSlugType.name}" with slug "${exactSlugType.slug}".`,
          "Do not remove or rename the source slug. Upgrade the platform receiver, then retry once.",
          "Run eai errors explain app_manifest_validation_failed --format json.",
        ].join("\n"),
      );
    }
    const nameDerivedResponse = await client.saveAppObjectTypeManifest(
      tenantKey,
      toAppManifestObjectTypes(types, "name-derived-slug"),
      splitTenantScope ? runtimeTenantId : undefined,
    );
    await throwIfTypePublicationBlocked(nameDerivedResponse, provisioningBinding, manifestTenantKey, resolvedEnrollmentId);
    if (nameDerivedResponse.ok) {
      manifestResponse = nameDerivedResponse;
      appManifestRequestShape = "name-derived-slug";
    } else {
      const nameDerivedFailure = await describeFailedPlatformResponse(
        nameDerivedResponse,
      );
      throw new Error(
        [
          "app manifest save failed for both supported request shapes",
          `explicit-name-and-slug: ${explicitFailure}`,
          `name-derived-slug: ${nameDerivedFailure}`,
          "Run eai errors explain app_manifest_validation_failed --format json.",
        ].join("\n"),
      );
    }
  }

  if (!manifestResponse.ok) {
    const detail = await describeFailedPlatformResponse(manifestResponse);
    throw new Error(
      `app manifest save failed: ${detail}${appOwnedStoragePublishGuidance(detail, tenantKey, runtimeTenantId)}`,
    );
  }

  const publishResponse = await client.publishAppObjectTypes(
    tenantKey, splitTenantScope ? runtimeTenantId : undefined,
  );
  await throwIfTypePublicationBlocked(publishResponse, provisioningBinding, manifestTenantKey, resolvedEnrollmentId);
  const publishFallbackReason = await appObjectTypePublishFallbackReason(
    publishResponse,
    "publish",
  );
  if (publishFallbackReason) {
    if (splitTenantScope || !allowDirectFallback) {
      throw new Error(`app manifest publish failed for bound runtime tenant: ${publishFallbackReason}`);
    }
    return { fallbackReason: publishFallbackReason };
  }
  if (!publishResponse.ok) {
    const detail = await describeFailedPlatformResponse(publishResponse);
    throw new Error(
      `app manifest publish failed: ${detail}${appOwnedStoragePublishGuidance(detail, tenantKey, runtimeTenantId)}`,
    );
  }

  const publishPayload: unknown = await publishResponse.json();
  if (splitTenantScope && (!isRecord(publishPayload)
    || publishPayload.tenantId !== tenantId
    || !isRecord(publishPayload.verification)
    || publishPayload.verification.tenantId !== runtimeTenantId)) {
    throw new Error('app manifest publish did not verify the exact parent and runtime tenant');
  }
  const result = summarizeAppObjectTypePublish(
    tenantKey,
    runtimeTenantId,
    types,
    publishPayload,
    appManifestRequestShape,
  );

  // The saved manifest contains server-owned canonical bindings that may differ
  // from source shorthand. Keep this expected projection out of CLI result JSON.
  const configRecord = isRecord(publishPayload) && isRecord(publishPayload.config) ? publishPayload.config : {};
  const configData = isRecord(configRecord.data) ? configRecord.data : configRecord;
  const manifest = isRecord(configData.config) ? configData.config : {};
  const publishedDefinitions = Array.isArray(manifest.objectTypes) ? manifest.objectTypes.filter(isRecord) : [];
  const expectedDefinitions = types.map(type => {
    const definition = publishedDefinitions.find(item => item.slug === type.slug && item.name === type.name);
    // Only physical storage bindings are server-owned. A stale/dropped feature
    // field in a legacy manifest response must not replace the requested fields.
    return definition && Object.hasOwn(definition, 'storageBinding')
      ? { ...type, storageBinding: (definition as unknown as ObjectTypeDefinition).storageBinding }
      : type;
  });
  return { result, expectedDefinitions };
}

async function parsePublishedBindingReviewResponse(response: Response): Promise<{
  slugs: string[];
  kind: PublishedBindingReviewKind;
  definitionIds?: Record<string, string>;
  bindingChangedSlugs: string[];
  grantRequiredSlugs: string[];
  reviewRequiredSlugs: string[];
} | null> {
  if (response.status !== 409) return null;
  const payload: unknown = await response.clone().json().catch(() => undefined);
  const detail = isRecord(payload) ? payload.detail ?? payload.error : undefined;
  const code = isRecord(detail) ? detail.error ?? detail.code : undefined;
  if (code !== "EAI_PUBLISHED_BINDING_REVIEW_REQUIRED") return null;
  const details = isRecord(detail) && isRecord(detail.details) ? detail.details : undefined;
  const issues = Array.isArray(details?.objectTypes) ? details.objectTypes : [];
  const slugs: string[] = [];
  const bindingChangedSlugs: string[] = [];
  const grantRequiredSlugs: string[] = [];
  const reviewRequiredSlugs: string[] = [];
  const reasons: string[] = [];
  const pushUnique = (list: string[], value: string): void => {
    if (!list.includes(value)) list.push(value);
  };
  for (const issue of issues) {
    if (!isRecord(issue)) continue;
    const reason = typeof issue.reason === "string" ? issue.reason : "";
    if (reason) reasons.push(reason);
    const slug = typeof issue.slug === "string" && isCanonicalObjectTypeSlug(issue.slug)
      ? issue.slug
      : undefined;
    if (!slug) continue;
    pushUnique(slugs, slug);
    if (reason === "binding_changed") {
      pushUnique(bindingChangedSlugs, slug);
    } else if (reason === "ownership_required") {
      pushUnique(grantRequiredSlugs, slug);
    } else {
      pushUnique(reviewRequiredSlugs, slug);
    }
  }
  const missingEvidence = details && isRecord(details.missingOwnershipEvidence)
    ? details.missingOwnershipEvidence
    : undefined;
  const definitionIds = missingEvidence && isRecord(missingEvidence.publishedDefinitionIds)
    ? Object.fromEntries(
        Object.entries(missingEvidence.publishedDefinitionIds).filter(
          (entry): entry is [string, string] =>
            isCanonicalObjectTypeSlug(entry[0]) && typeof entry[1] === "string" && entry[1].length > 0,
        ),
      )
    : undefined;

  let kind: PublishedBindingReviewKind;
  if (reasons.length === 0) {
    kind = "review-required";
  } else if (reasons.every((reason) => reason === "binding_changed")) {
    kind = "binding-changed";
  } else if (reasons.every((reason) => reason === "ownership_required")) {
    kind = "grant-required";
  } else if (
    reasons.every(
      (reason) =>
        reason === "ambiguous_definition" || reason === "revision_or_enrollment_required",
    )
  ) {
    kind = "review-required";
  } else {
    const hasBindingChanged = reasons.includes("binding_changed");
    const hasGrantRequired = reasons.includes("ownership_required");
    kind = hasBindingChanged || hasGrantRequired ? "mixed" : "review-required";
  }

  return {
    slugs,
    kind,
    definitionIds,
    bindingChangedSlugs,
    grantRequiredSlugs,
    reviewRequiredSlugs,
  };
}

async function throwIfTypePublicationBlocked(
  response: Response,
  binding: TypeSeedBinding,
  tenantKey: string = binding.appKey,
  enrollmentId?: string,
): Promise<void> {
  if (response.status !== 409) return;
  const parsedBindingReview = await parsePublishedBindingReviewResponse(response);
  if (parsedBindingReview) {
    throw new PublishedBindingReviewError(parsedBindingReview.slugs, {
      binding,
      tenantKey,
      enrollmentId,
      kind: parsedBindingReview.kind,
      definitionIds: parsedBindingReview.definitionIds,
      bindingChangedSlugs: parsedBindingReview.bindingChangedSlugs,
      grantRequiredSlugs: parsedBindingReview.grantRequiredSlugs,
      reviewRequiredSlugs: parsedBindingReview.reviewRequiredSlugs,
    });
  }
  const payload: unknown = await response.clone().json().catch(() => undefined);
  const detail = isRecord(payload) ? payload.detail ?? payload.error : undefined;
  const code = isRecord(detail) ? detail.error ?? detail.code : undefined;
  const message = isRecord(detail) ? detail.message : detail;
  if (code === 'EAI_PROVISION_REQUIRED_FOR_TYPES'
    || (typeof message === 'string' && /^App resources must be provisioned before publishing object types\.?$/i.test(message))) {
    throw new TypeSeedPreflightError(binding, 'App resources must be provisioned before publishing Object Types.');
  }
}

export async function publishAppObjectTypesForRuntime(
  appClient: PlatformAPIClient,
  runtimeClient: PlatformAPIClient,
  tenantKey: string,
  appTenantId: string,
  runtimeTenantId: string,
  types: ObjectTypeDefinition[],
  allowDirectFallback = true,
  options?: {
    manifestTenantKey?: string;
    enrollmentId?: string;
    skippedUnchangedTypes?: ReadonlyArray<{ name: string; slug: string }>;
  },
): Promise<TypeSeedPublishOutcome> {
  const outcome = await trySeedViaAppManifestPublish(
    appClient, tenantKey, appTenantId, types, runtimeTenantId, allowDirectFallback, options,
  );
  if (outcome.result) {
    outcome.result.resourceApiSchemaSync = await waitForResourceApiSchemaVisibility(
      runtimeClient,
      runtimeTenantId,
      types.map((type) => type.slug!),
      outcome.result.resourceApiSchemaSync,
      { expectedDefinitions: outcome.expectedDefinitions ?? types },
    );
    if (outcome.result.verification && shouldFailTypeSeedRun([outcome.result])) {
      outcome.result.verification.converged = false;
    }
  }
  return outcome;
}

const RESOURCEAPI_SYNC_SUCCESS_STATUSES = new Set([
  "applied",
  "already_applied",
  "planned",
  "provisioned",
  "synced",
]);

function syncResultObjectTypeSlug(
  result: Record<string, unknown>,
): string | null {
  return typeof result.objectType === "string" && result.objectType
    ? toObjectTypeSlug(result.objectType)
    : null;
}

export async function summarizeResourceApiSchemaSync(
  response: Response,
  requestedObjectTypes: string[] = [],
): Promise<Record<string, unknown>> {
  if (!response.ok) {
    return {
      status: "failed",
      error: await describeFailedPlatformResponse(response),
    };
  }

  const payload = (await response.json()) as unknown;
  const results =
    isRecord(payload) && Array.isArray(payload.results)
      ? payload.results.filter(isRecord)
      : [];
  const requestedSlugs = new Set(
    requestedObjectTypes.map((objectType) => toObjectTypeSlug(objectType)),
  );
  const successfulResultSlugs = new Set(
    results
      .filter(
        (result) =>
          typeof result.status === "string" &&
          RESOURCEAPI_SYNC_SUCCESS_STATUSES.has(result.status),
      )
      .map(syncResultObjectTypeSlug)
      .filter((slug): slug is string => typeof slug === "string"),
  );
  const missingObjectTypes = [...requestedSlugs].filter(
    (slug) => !successfulResultSlugs.has(slug),
  );
  const failedResults = results.filter((result) => result.status === "failed");
  const skippedRequestedResults = results.filter((result) => {
    const slug = syncResultObjectTypeSlug(result);
    return (
      slug !== null &&
      requestedSlugs.has(slug) &&
      !RESOURCEAPI_SYNC_SUCCESS_STATUSES.has(String(result.status ?? ""))
    );
  });
  const failed =
    results.length === 0 ||
    failedResults.length > 0 ||
    missingObjectTypes.length > 0 ||
    skippedRequestedResults.length > 0;
  // Redact secrets (connection strings, credential-bearing details.issues/
  // reason/error) that resource-store failed results can surface before they land
  // in CLI JSON output, logs, or release evidence. The AdminAPI manifest path
  // already sanitizes this shape; this hardens the direct fallback path too.
  return enrichResourceApiSchemaSync({
    ...(isRecord(payload) ? out.redactSensitiveDeep(payload) : {}),
    ...(missingObjectTypes.length > 0 ? { missingObjectTypes } : {}),
    status: failed ? "failed" : "synced",
  }) as Record<string, unknown>;
}

export function verifyTypeSeedConvergence(
  tenantId: string,
  requestedTypes: string[],
  payload: unknown,
  counts: {
    createdCount: number;
    updatedCount: number;
    failedCount: number;
  },
): TypeSeedVerificationResult {
  const remote = extractRemoteTypeState(payload);
  const matchedTypes: string[] = [];
  const missingTypes: string[] = [];
  const driftedTypes: string[] = [];

  for (const requestedType of requestedTypes) {
    const slug = toObjectTypeSlug(requestedType);
    if (remote.published.has(slug)) {
      matchedTypes.push(requestedType);
    } else if (remote.available.has(slug)) {
      driftedTypes.push(requestedType);
    } else {
      missingTypes.push(requestedType);
    }
  }

  return {
    tenantId,
    requestedTypes,
    matchedTypes,
    missingTypes,
    driftedTypes,
    createdCount: counts.createdCount,
    updatedCount: counts.updatedCount,
    failedCount: counts.failedCount,
    converged:
      counts.failedCount === 0 &&
      missingTypes.length === 0 &&
      driftedTypes.length === 0,
  };
}

export async function verifyTypeSeedConvergenceWithRetry(
  client: PlatformAPIClient,
  tenantId: string,
  requestedTypes: string[],
  counts: {
    createdCount: number;
    updatedCount: number;
    failedCount: number;
  },
  options?: {
    attempts?: number;
    delayMs?: number;
  },
): Promise<TypeSeedVerificationResult> {
  const attempts = Math.max(options?.attempts ?? 60, 1);
  const delayMs = Math.max(options?.delayMs ?? 1000, 0);

  let lastVerification: TypeSeedVerificationResult | null = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (typeof client.getPublishedObjectTypes === "function") {
      const publishedResponse = await client.getPublishedObjectTypes({
        limit: Math.max(requestedTypes.length, 20),
      });
      if (!publishedResponse.ok) {
        throw new Error(
          `published type re-fetch failed: ${publishedResponse.status} ${publishedResponse.statusText}`,
        );
      }

      const publishedPayload = (await publishedResponse.json()) as unknown;
      let publishedVerification = verifyTypeSeedConvergence(
        tenantId,
        requestedTypes,
        publishedPayload,
        counts,
      );

      if (
        !publishedVerification.converged &&
        publishedVerification.failedCount === 0
      ) {
        const preciseDocs: RemoteObjectTypeDocument[] = [];
        for (const requestedType of requestedTypes) {
          const preciseResponse = await client.getPublishedObjectTypes({
            name: requestedType,
            limit: 10,
          });
          if (!preciseResponse.ok) {
            throw new Error(
              `published type re-fetch failed for ${requestedType}: ${preciseResponse.status} ${preciseResponse.statusText}`,
            );
          }
          preciseDocs.push(
            ...extractRemoteObjectTypeDocs(
              (await preciseResponse.json()) as unknown,
            ),
          );
        }

        const preciseVerification = verifyTypeSeedConvergence(
          tenantId,
          requestedTypes,
          { docs: preciseDocs },
          counts,
        );
        if (
          preciseVerification.converged ||
          preciseVerification.matchedTypes.length >
            publishedVerification.matchedTypes.length
        ) {
          publishedVerification = preciseVerification;
        }
      }

      lastVerification = publishedVerification;
      if (
        publishedVerification.converged ||
        publishedVerification.failedCount > 0
      ) {
        return publishedVerification;
      }

      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
    }

    const schemaResponse = await client.getSchema();
    if (!schemaResponse.ok) {
      throw new Error(
        `schema re-fetch failed: ${schemaResponse.status} ${schemaResponse.statusText}`,
      );
    }

    const schemaPayload = (await schemaResponse.json()) as unknown;
    const verification = verifyTypeSeedConvergence(
      tenantId,
      requestedTypes,
      schemaPayload,
      counts,
    );

    lastVerification = verification;
    if (
      verification.converged ||
      verification.failedCount > 0 ||
      attempt === attempts
    ) {
      return verification;
    }

    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  if (lastVerification) {
    return lastVerification;
  }

  throw new Error("schema verification did not produce a result");
}

function schemaFields(value: unknown, defaults: Record<string, unknown>): Record<string, unknown> {
  const row = isRecord(value) ? value : {};
  return Object.fromEntries(Object.entries(defaults).map(([key, fallback]) => [key, row[key] ?? fallback]));
}

function schemaArray(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }

function canonicalSchemaJson(value: unknown): string {
  const ordered = (item: unknown): unknown => Array.isArray(item) ? item.map(ordered)
    : isRecord(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, ordered(item[key])])) : item;
  return JSON.stringify(ordered(value));
}

/** Normalize the published read contract's defaults, excluding IDs and timestamps. */
function canonicalInstalledDefinition(value: unknown): string {
  const row = isRecord(value) ? value : {};
  const named = (items: unknown, project: (item: Record<string, unknown>) => unknown): unknown[] => schemaArray(items)
    .filter(isRecord).sort((left, right) => String(left.name).localeCompare(String(right.name))).map(project);
  const strings = (items: unknown): unknown[] => (typeof items === 'string' ? [items] : schemaArray(items)).slice().sort();
  const indexes = (items: unknown): unknown[] => schemaArray(items).map(item => schemaFields(item, { name: null, fields: [], unique: false }));
  const binding = isRecord(row.storageBinding) ? row.storageBinding : {};
  const scope = (name: string, required: string[], defaults: Record<string, unknown>): unknown => {
    const item = binding[name];
    if (!isRecord(item) || required.some(key => !item[key])) return null;
    return { ...schemaFields(item, defaults), ...('indexes' in defaults ? { indexes: indexes(item.indexes) } : {}) };
  };
  return canonicalSchemaJson({
    ...schemaFields(row, { name: '', slug: '', displayName: '', description: null, storageBackend: 'postgresql',
      schemaVersion: 1, storageMetadataStatus: 'draft', status: 'draft', provisioningHints: {} }),
    properties: named(row.properties, property => ({
      ...schemaFields(property, { name: '', type: '', required: false, indexed: false, defaultValue: null,
        description: null, targetObjectType: null, customizationEligibility: null }),
      options: schemaArray(property.options).map(option => schemaFields(option, { label: '', value: '' })),
    })),
    linkTypes: named(row.linkTypes, link => schemaFields(link, { name: '', targetObjectType: '', cardinality: '', cascadeDelete: false })),
    actions: named(row.actions, action => {
      const rules = isRecord(action.validationRules) ? action.validationRules : {};
      return { ...schemaFields(action, { name: '', displayName: '', requiredRole: null }),
        validationRules: { requiredFields: strings(rules.requiredFields), requiredStatus: strings(rules.requiredStatus), custom: schemaArray(rules.custom) },
        sideEffects: schemaArray(action.sideEffects).map(effect => schemaFields(effect, { type: '', field: '', value: null })),
      };
    }),
    storageBinding: {
      sql: scope('sql', ['databaseAlias', 'tableName'], { databaseAlias: null, tenantSchemaStrategy: 'per-tenant-schema', schemaName: null, tableName: null, indexes: [] }),
      documentdb: scope('documentdb', ['databaseAlias', 'databaseName', 'collectionName'], { databaseAlias: null, databaseName: null, collectionName: null, partitionKey: 'tenantId', indexes: [] }),
      blob: scope('blob', ['storageAccountAlias', 'containerName'], { storageAccountAlias: null, containerName: null, blobPrefix: null, metadataSchema: null }),
      search: scope('search', ['searchServiceAlias'], { searchServiceAlias: null, indexName: 'aicore-chunks-002', sourceObjectTypes: null, fieldMappings: null }),
    },
    authorization: schemaFields(row.authorization, { privacyClass: 'tenant_public', organizationWideDefault: null,
      spiceDbResourceType: 'resourceapi/resource', permissionMap: {}, filePermissionMap: {}, linkPermissionMap: {} }),
    indexes: schemaArray(row.indexes),
  });
}

function verifyInstalledTypeDefinitions(
  tenantId: string,
  requestedTypes: string[],
  payload: unknown,
  expectedDefinitions: readonly ObjectTypeDefinition[],
): TypeSeedVerificationResult {
  const body = isRecord(payload) ? payload : {};
  const rows = schemaArray(body.objectTypes ?? body.object_types ?? body.docs).filter(isRecord);
  const scopeMatches = (body.tenantId === undefined || body.tenantId === tenantId)
    && (body.tenant_id === undefined || body.tenant_id === tenantId);
  const matchedTypes: string[] = [], missingTypes: string[] = [], driftedTypes: string[] = [];
  for (const requested of requestedTypes) {
    const expected = expectedDefinitions.find(type => type.slug === requested || type.name === requested);
    if (!expected?.slug || !scopeMatches) { driftedTypes.push(requested); continue; }
    const installed = rows.filter(type => type.slug === expected.slug);
    if (!installed.length) missingTypes.push(requested);
    else if (installed.length !== 1 || canonicalInstalledDefinition(installed[0]) !== canonicalInstalledDefinition(expected)) driftedTypes.push(requested);
    else matchedTypes.push(requested);
  }
  return { tenantId, requestedTypes, matchedTypes, missingTypes, driftedTypes,
    createdCount: 0, updatedCount: 0, failedCount: 0,
    converged: requestedTypes.length > 0 && matchedTypes.length === requestedTypes.length };
}

export async function waitForResourceApiSchemaVisibility(
  client: PlatformAPIClient,
  tenantId: string,
  requestedTypes: string[],
  resourceApiSchemaSync: Record<string, unknown> | undefined,
  options?: {
    attempts?: number;
    delayMs?: number;
    expectedDefinitions?: readonly ObjectTypeDefinition[];
  },
): Promise<Record<string, unknown> | undefined> {
  const status = isRecord(resourceApiSchemaSync)
    ? String(resourceApiSchemaSync.status ?? "").toLowerCase()
    : "";
  if (!RESOURCEAPI_SCHEMA_SYNC_ASYNC_STATUSES.has(status) && status !== 'synced') {
    return resourceApiSchemaSync;
  }

  const attempts = Math.max(options?.attempts ?? 45, 1);
  const delayMs = Math.max(options?.delayMs ?? 1000, 0);
  let lastVerification: TypeSeedVerificationResult | undefined;
  let lastError: string | undefined;
  const expectedHash = resourceApiSchemaSync?.schemaHash;
  const expectedInstall = resourceApiSchemaSync?.installId;
  const hasExpectedHash = expectedHash !== undefined && expectedHash !== null;
  const hasExpectedInstall = expectedInstall !== undefined && expectedInstall !== null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const schemaStatusResponse = await client.getResourceStorageSchemaStatus();
      let observedStatus: unknown;
      if (schemaStatusResponse.ok) {
        observedStatus = await schemaStatusResponse.json();
        const verification = verifyTypeSeedConvergence(
          tenantId,
          requestedTypes,
          observedStatus,
          {
            createdCount: 0,
            updatedCount: 0,
            failedCount: 0,
          },
        );
        lastVerification = verification;
        const activeScope = isRecord(observedStatus) && observedStatus.tenantId === tenantId
          && observedStatus.available === true && observedStatus.state === 'active';
        const installMatches = !hasExpectedInstall || (typeof expectedInstall === 'string' && expectedInstall.length > 0
          && isRecord(observedStatus) && observedStatus.installId === expectedInstall);
        if (verification.converged && activeScope && installMatches && hasExpectedHash
          && typeof expectedHash === 'string' && expectedHash.length > 0
          && isRecord(observedStatus) && observedStatus.schemaHash === expectedHash) {
          return {
            ...resourceApiSchemaSync,
            status: "synced",
            schemaVisibility: "visible",
            schemaVisibilitySource: "storage.schema-status",
            schemaVerification: 'hash',
          };
        }
        lastError = 'The active runtime snapshot does not match the published install/schema boundary.';
      } else {
        lastError = `schema-status re-fetch failed: ${schemaStatusResponse.status} ${schemaStatusResponse.statusText}`;
      }

      // A known expected hash is authoritative: matching definitions from an
      // unrelated/stale snapshot must never override a mismatched receipt.
      if (hasExpectedHash) {
        if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, delayMs));
        continue;
      }
      const installMatches = !hasExpectedInstall || (typeof expectedInstall === 'string' && expectedInstall.length > 0
        && isRecord(observedStatus) && observedStatus.tenantId === tenantId
        && observedStatus.available === true && observedStatus.state === 'active' && observedStatus.installId === expectedInstall);
      const schemaResponse = await client.getSchema();
      if (!schemaResponse.ok) {
        lastError = `schema re-fetch failed: ${schemaResponse.status} ${schemaResponse.statusText}`;
      } else {
        const verification = verifyInstalledTypeDefinitions(
          tenantId,
          requestedTypes,
          (await schemaResponse.json()) as unknown,
          options?.expectedDefinitions ?? [],
        );
        lastVerification = verification;
        if (verification.converged && installMatches) {
          return {
            ...resourceApiSchemaSync,
            status: "synced",
            schemaVisibility: "visible",
            schemaVisibilitySource: 'schema',
            schemaVerification: 'definitions',
          };
        }
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    if (attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  return enrichResourceApiSchemaSync({
    ...resourceApiSchemaSync,
    status: "failed",
    errorCode: RESOURCEAPI_SCHEMA_VISIBILITY_TIMEOUT,
    message:
      "The published schema did not match the active runtime snapshot or installed Object Type definitions before the CLI timeout.",
    details: {
      requestedTypes,
      verificationMode: hasExpectedHash ? 'hash' : 'definitions',
      ...(lastVerification
        ? {
            matchedTypes: lastVerification.matchedTypes,
            missingTypes: lastVerification.missingTypes,
            driftedTypes: lastVerification.driftedTypes,
          }
        : {}),
      ...(lastError ? { lastError } : {}),
    },
  }) as Record<string, unknown>;
}

async function selectTenantKey(
  objectTypes: Record<string, ObjectTypeDefinition[]>,
  explicitTenantKey?: string,
  activeTenantSlug?: string,
): Promise<string[]> {
  if (explicitTenantKey) {
    return [explicitTenantKey];
  }

  const defaultKey = resolveDefaultTenantKey(objectTypes, activeTenantSlug);
  if (defaultKey) {
    return [defaultKey];
  }

  const keys = Object.keys(objectTypes);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    exitWithError(ErrorCode.E303, { field: "--tenant-key" });
  }

  const { tenantKey } = await inquirer.prompt([
    {
      type: "select",
      name: "tenantKey",
      message: "Select the local object-type scope to publish or diff",
      choices: keys.map((key) => ({
        name: key,
        value: key,
      })),
    },
  ]);

  return [tenantKey as string];
}

export const typesCommand = new Command("types")
  .description("Manage Object Type definitions")
  .addHelpText(
    "after",
    `
Workflow:
  1. Validate local definitions:
       eai types validate
  2. Login and select the active workspace:
       eai login
       eai workspace select
  3. Preview remote differences:
       eai types diff --tenant-key <key>
  4. Publish:
       eai types seed --tenant-key <key>
  5. Verify published schema:
       eai resources schema
  `,
  );

typesCommand
  .command('actions <type>')
  .description('List published actions, required roles/statuses and side effects for an Object Type')
  .option('--tenant-id <id>', 'Read actions from a specific workspace')
  .option('--format <format>', 'Output format (text|json)', 'text')
  .option('--json', 'Output JSON (deprecated, use --format json)', false)
  .action(async (type: string, options) => {
    const format = normalizeFormat(options);
    const ctx = await resolveCommandContext({ tenantId: options.tenantId, interactive: !options.tenantId, allowOutsideProject: true });
    const response = await ctx.client.getSchema();
    if (!response.ok) {
      await failResourceResponse(response, format, null, 'types.actions');
      process.exitCode = 1;
      return;
    }
    const match = matchPublishedType(type, extractPublishedSchemaTypes(await response.json()));
    if (!match.matchedType) {
      if (format === 'json') out.json({ error: { code: 'E270', message: buildMissingPublishedTypeMessage(match), suggestion: 'Run eai resources schema --format json', exitCode: 1 } });
      else out.error(buildMissingPublishedTypeMessage(match));
      process.exitCode = 1;
      return;
    }
    const actions = match.matchedType.actions.filter(isRecord);
    if (format === 'json') {
      out.json({ type: match.matchedType.slug ?? match.matchedType.name, tenantId: ctx.tenantId, actions });
      return;
    }
    out.heading(`${match.matchedType.name}: ${actions.length} action(s)`);
    if (!actions.length) out.info('No actions are defined for this Object Type.');
    for (const action of actions) {
      const rules = isRecord(action.validationRules) ? action.validationRules : {};
      const status = Array.isArray(rules.requiredStatus) ? rules.requiredStatus.join(', ') : rules.requiredStatus;
      out.info(`${String(action.name)} — ${String(action.displayName ?? action.name)}`);
      out.info(`  Role: ${typeof action.requiredRole === 'string' ? action.requiredRole : 'not configured (unavailable)'}`);
      out.info(`  Required status: ${typeof status === 'string' && status ? status : 'any'}`);
      if (Array.isArray(rules.requiredFields) && rules.requiredFields.length) out.info(`  Required fields: ${rules.requiredFields.join(', ')}`);
      const effects = Array.isArray(action.sideEffects) ? action.sideEffects.filter(isRecord) : [];
      for (const effect of effects) out.info(`  Side effect: ${String(effect.type)} ${String(effect.field)}${effect.type === 'set_field' ? ` = ${JSON.stringify(effect.value)}` : ''}`);
    }
  });

// ─── eai types seed ────────────────────────────────────────────────────────

typesCommand
  .command("seed")
  .description("Push Object Types to platform")
  .option("--env <label>", "Optional deployment label for compatibility")
  .option("--tenant-key <key>", "Workspace scope key from object-types.ts (current option name)")
  .option(
    "--tenant-id <id>",
    "Override the resolved workspace ID (use with --tenant-key)",
  )
  .option(
    "--app-tenant-id <id>",
    "Parent tenant that owns this app enrollment; --tenant-id remains the runtime child",
  )
  .option(
    "--dry-run",
    "Show what would be seeded without making changes",
    false,
  )
  .option("--format <format>", "Output format (text|json)", "text")
  .option("--json", "Output raw JSON (deprecated, use --format json)", false)
  .addHelpText(
    "after",
    `
Examples:
  $ eai types seed
  $ eai types seed --dry-run
  $ eai types seed --tenant-key trial-portal
  $ eai types seed --tenant-key template --tenant-id 00000000-0000-4000-8000-000000000000
  $ eai types seed --tenant-key template --tenant-id <runtime-child-id> --app-tenant-id <parent-id>
  $ eai types seed --format json | jq
  `,
  )
  .action(async (options) => {
    // Backward compatibility: --json maps to --format json
    if (options.json) {
      options.format = "json";
    }

    if (options.appTenantId && (!options.tenantId || !options.tenantKey)) {
      exitWithError(ErrorCode.E303, { field: "--app-tenant-id requires --tenant-id and --tenant-key" }, options.format);
    }

    const ctx = await resolveCommandContext({ tenantId: options.tenantId });
    const { root, publicApiUrl, activeTenant: activeContextTenant } = ctx;
    // Wrap in shape expected by downstream helpers
    const activeContext = { activeTenant: activeContextTenant };

    const spinner =
      options.format === "json" ? null : ora("Loading Object Types...").start();

    let objectTypes: Record<string, ObjectTypeDefinition[]>;
    try {
      objectTypes = await loadObjectTypes(root);
      objectTypes = validateObjectTypeDefinitions(objectTypes, 'verify-published');
      const totalTypes = Object.values(objectTypes).reduce(
        (sum, types) => sum + types.length,
        0,
      );
      const tenantKeys = Object.keys(objectTypes);
      if (spinner) {
        spinner.succeed(
          `Found ${totalTypes} types across ${tenantKeys.length} workspace scope(s): ${tenantKeys.join(", ")}`,
        );
      }
    } catch (err) {
      if (spinner) spinner.fail("Failed to load Object Types");
      out.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }

    if (
      options.tenantId &&
      !options.tenantKey &&
      Object.keys(objectTypes).length > 1
    ) {
      exitWithError(
        ErrorCode.E303,
        {
          field:
            "--tenant-key when using --tenant-id with multiple tenant scopes",
        },
        options.format,
      );
    }

    const defaultValueIssues =
      collectTypeDefaultValueValidationIssues(objectTypes);
    if (defaultValueIssues.length > 0) {
      if (options.format === "json") {
        out.json({
          error: "Object Type defaultValue validation failed",
          issues: defaultValueIssues,
        });
      } else {
        out.error("Object Type defaultValue validation failed");
        for (const issue of defaultValueIssues) {
          out.error(`  [${issue.tenantKey}/${issue.typeName}] ${issue.issue}`);
        }
      }
      process.exit(1);
    }

    const storageIssues = Object.entries(objectTypes).flatMap(([tenantKey, types]) =>
      types.flatMap(type => [...validateObjectTypeAppUserPermissions(type), ...validateObjectTypeStorageMetadata(type)]
        .map(issue => ({ tenantKey, typeName: type.name, issue }))),
    );
    if (storageIssues.length > 0) {
      if (options.format === "json") {
        out.json({
          error: "Object Type metadata validation failed",
          issues: storageIssues,
        });
      } else {
        out.error("Object Type metadata validation failed");
        for (const issue of storageIssues) {
          out.error(`  [${issue.tenantKey}/${issue.typeName}] ${issue.issue}`);
        }
      }
      process.exit(1);
    }

    // Filter to specific tenant key if requested
    const keysToSeed = await selectTenantKey(
      objectTypes,
      options.tenantKey,
      activeContext.activeTenant.slug,
    );

    if (options.format !== "json") {
      out.blank();
    }

    const jsonResults: TypeSeedResult[] = [];

    for (const tenantKey of keysToSeed) {
      const types = objectTypes[tenantKey];
      if (!types || types.length === 0) {
        if (options.format !== "json") {
          out.warn(`No types for workspace key "${tenantKey}"`);
        }
        continue;
      }

      // Resolve tenant ID
      const resolution = resolveTenantIdForKey(
        tenantKey,
        options.tenantId,
        activeContext.activeTenant.id,
      );
      const tenantId = resolution.tenantId;

      if (!tenantId) {
        explainMissingTenantId(tenantKey);
        continue;
      }

      if (options.format !== "json") {
        out.heading(
          `Tenant: ${tenantKey} → ${chalk.dim(tenantId)} ${chalk.dim(`(${describeTenantResolutionSource(resolution.source)})`)}`,
        );
      }

      const dedicatedPostgres = types.some(type =>
        (type.storageBackend ?? "postgresql") === "postgresql" && type.storageMetadataStatus === "ready"
        && type.storageBinding?.sql?.databaseAlias === APP_SQL_DATABASE_ALIAS
        && type.storageBinding.sql.tenantSchemaStrategy === "per-tenant-database",
      );
      let binding: TypeSeedBinding;
      let client: PlatformAPIClient;
      let appClient: PlatformAPIClient;
      let enrollmentId: string | undefined;
      let verified: Set<string>;
      let skippedUnchanged: Set<string>;
      try {
        binding = await resolveTypeSeedBinding(root, tenantKey, tenantId, options.appTenantId);
        client = new PlatformAPIClient(publicApiUrl, tenantId);
        appClient =
          binding.ownerTenantId === tenantId ? client : new PlatformAPIClient(publicApiUrl, binding.ownerTenantId);
        enrollmentId = await checkTypeSeedPreflight(appClient, binding);
        ({ verified, skippedUnchanged } = await readPublicationCatalog(client, binding, types, appClient, enrollmentId, tenantKey));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (options.format !== 'json') {
          out.error(message);
          if (error instanceof PublishedBindingReviewError) {
            out.info(`Next action: ${error.nextAction}`);
          }
        }
        jsonResults.push({
          tenantKey,
          tenantId,
          dryRun: options.dryRun === true,
          created: 0,
          updated: 0,
          failed: types.length,
          error: message,
          ...(error instanceof PublishedBindingReviewError
            ? { errorCode: error.code, nextAction: error.nextAction }
            : error instanceof TypeSeedPreflightError
              ? { errorCode: error.code }
              : {}),
        });
        continue;
      }

      const typesToPublish = types.filter(
        (type) => !skippedUnchanged.has(type.slug ?? deriveObjectTypeSlugV1(type.name)),
      );

      const tenantScopedStorageIssues = collectTypeStorageValidationIssues(
        { [binding.appKey]: typesToPublish.filter(type=>!verified.has(type.slug ?? deriveObjectTypeSlugV1(type.name))) },
        { tenantIdsByKey: { [binding.appKey]: tenantId } },
      );
      if (tenantScopedStorageIssues.length > 0) {
        const message = "Object Type app-owned storage binding validation failed";
        if (options.format !== "json") {
          out.error(message);
          for (const issue of tenantScopedStorageIssues) {
            out.error(`  [${issue.tenantKey}/${issue.typeName}] ${issue.issue}`);
          }
          out.info(
            `Inspect the runtime binding with ${chalk.cyan(`eai resources storage status --tenant-id ${tenantId} --format json`)}.`,
          );
        }
        jsonResults.push({
          tenantKey,
          tenantId,
          dryRun: options.dryRun === true,
          created: 0,
          updated: 0,
          failed: types.length,
          publishingMode: "app-manifest",
          error: `${message}: ${tenantScopedStorageIssues.map((issue) => issue.issue).join("; ")}`,
          verification: {
            tenantId,
            requestedTypes: types.map((type) => type.name),
            matchedTypes: [],
            missingTypes: types.map((type) => type.name),
            driftedTypes: [],
            createdCount: 0,
            updatedCount: 0,
            failedCount: types.length,
            converged: false,
          },
        });
        continue;
      }

      if (options.dryRun) {
        const dryRunResult = buildTypeSeedDryRunResult(
          tenantKey,
          tenantId,
          typesToPublish,
        );
        if (skippedUnchanged.size > 0) {
          dryRunResult.skipped = skippedUnchanged.size;
          dryRunResult.unchangedObjectTypes = [...skippedUnchanged];
        }
        dryRunResult.preflight = { ready: true, appKey: binding.appKey, ownerTenantId: binding.ownerTenantId, runtimeTenantId: tenantId };
        if (options.format !== "json") {
          for (const type of typesToPublish) {
            out.info(`Would publish: ${chalk.cyan(type.name)}`);
          }
          for (const slug of skippedUnchanged) {
            out.info(`Unchanged (skipped): ${chalk.dim(slug)}`);
          }
          out.info(
            `App manifest request shape: ${chalk.cyan("explicit-name-and-slug")}`,
          );
          out.info("Dry run — no changes made");
        }
        jsonResults.push(dryRunResult);
        continue;
      }

      if (typesToPublish.length === 0) {
        const noopResult = buildUnchangedNoopSeedResult(
          tenantKey,
          tenantId,
          types,
          skippedUnchanged,
          "app-manifest",
        );
        if (options.format !== "json") {
          out.info(
            `All ${skippedUnchanged.size} published Object Type(s) are unchanged — no updates needed.`,
          );
          out.success(
            `Verification: converged (${types.length}/${types.length} published remotely)`,
          );
          out.blank();
        }
        jsonResults.push(noopResult);
        continue;
      }

      let created = 0,
        updated = 0,
        failed = 0;
      let remoteDocs: RemoteObjectTypeDocument[];
      let appManifestFallbackReason: string | undefined;

      try {
        const skippedUnchangedTypes = types
          .filter((type) => skippedUnchanged.has(type.slug ?? deriveObjectTypeSlugV1(type.name)))
          .map((type) => ({ name: type.name, slug: type.slug ?? deriveObjectTypeSlugV1(type.name) }));
        const appPublishOutcome = await publishAppObjectTypesForRuntime(
          appClient,
          client,
          binding.appKey,
          binding.ownerTenantId,
          tenantId,
          typesToPublish,
          !binding.appBound && !dedicatedPostgres && !typesToPublish.some(hasLegacyRelationship),
          { manifestTenantKey: tenantKey, enrollmentId, skippedUnchangedTypes },
        );
        if (appPublishOutcome.result) {
          if (skippedUnchanged.size > 0) {
            appPublishOutcome.result.skipped = skippedUnchanged.size;
            appPublishOutcome.result.unchangedObjectTypes = [...skippedUnchanged];
          }
          if (options.format !== "json") {
            out.info("Published via app object-type manifest");
            if (skippedUnchanged.size > 0) {
              out.info(
                `Skipped ${skippedUnchanged.size} unchanged published Object Type(s): ${[...skippedUnchanged].join(", ")}`,
              );
            }
            out.info(
              `Result: ${chalk.green(`${appPublishOutcome.result.created} created`)}, ${chalk.cyan(`${appPublishOutcome.result.updated} updated`)}, ${chalk.red(`${appPublishOutcome.result.failed} failed`)}`,
            );
            const verification = appPublishOutcome.result.verification;
            if (verification?.converged && !shouldFailTypeSeedRun([appPublishOutcome.result])) {
              out.success(
                `Verification: converged (${verification.matchedTypes.length}/${verification.requestedTypes.length} published remotely)`,
              );
            } else if (verification) {
              const issues = [
                verification.missingTypes.length > 0
                  ? `${verification.missingTypes.length} missing`
                  : null,
                verification.driftedTypes.length > 0
                  ? `${verification.driftedTypes.length} drifted`
                  : null,
                verification.failedCount > 0
                  ? `${verification.failedCount} failed writes`
                  : null,
              ]
                .filter(Boolean)
                .join(", ");
              out.warn(
                `Verification: partial (${issues || "remote schema did not converge"})`,
              );
            }
            printResourceApiSchemaSyncSummary(
              appPublishOutcome.result.resourceApiSchemaSync,
            );
            out.blank();
          }
          jsonResults.push(appPublishOutcome.result);
          continue;
        }

        appManifestFallbackReason = appPublishOutcome.fallbackReason;
        if (options.format !== "json") {
          out.warn(
            `${appManifestFallbackReason ?? "App manifest publish unavailable"}; falling back to direct Object Type writes.`,
          );
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (options.format !== "json") {
          out.error(message);
          if (err instanceof PublishedBindingReviewError) {
            out.info(`Next action: ${err.nextAction}`);
          }
        }
        jsonResults.push({
          tenantKey,
          tenantId,
          created: 0,
          updated: 0,
          failed: types.length,
          publishingMode: "app-manifest",
          error: message,
          ...(err instanceof PublishedBindingReviewError
            ? { errorCode: err.code, nextAction: err.nextAction }
            : err instanceof TypeSeedPreflightError
              ? { errorCode: err.code }
              : {}),
          verification: {
            tenantId,
            requestedTypes: types.map((type) => type.name),
            matchedTypes: [],
            missingTypes: types.map((type) => type.name),
            driftedTypes: [],
            createdCount: 0,
            updatedCount: 0,
            failedCount: types.length,
            converged: false,
          },
        });
        continue;
      }

      let directTypes: ObjectTypeDefinition[];
      try {
        const reviewed = await readPublicationCatalog(client, binding, typesToPublish, appClient, undefined, tenantKey);
        if (reviewed.verified.size) {
          throw new PublishedBindingReviewError([...reviewed.verified], {
            binding,
            tenantKey,
            kind: "grant-required",
          });
        }
        for (const slug of reviewed.skippedUnchanged) skippedUnchanged.add(slug);
        directTypes = typesToPublish.filter(
          (type) => !reviewed.skippedUnchanged.has(type.slug ?? deriveObjectTypeSlugV1(type.name)),
        );
        remoteDocs = reviewed.docs;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (options.format !== "json") {
          out.error(message);
          if (error instanceof PublishedBindingReviewError) {
            out.info(`Next action: ${error.nextAction}`);
          }
        }
        jsonResults.push({ tenantKey, tenantId, created: 0, updated: 0, failed: types.length, error: message,
          ...(error instanceof PublishedBindingReviewError
            ? { errorCode: error.code, nextAction: error.nextAction }
            : {}) });
        continue;
      }

      if (directTypes.length === 0) {
        const noopResult = buildUnchangedNoopSeedResult(
          tenantKey,
          tenantId,
          types,
          skippedUnchanged,
          "direct-object-types",
          appManifestFallbackReason,
        );
        if (options.format !== "json") {
          out.info(
            `All ${skippedUnchanged.size} published Object Type(s) are unchanged — no updates needed.`,
          );
          out.success(
            `Verification: converged (${types.length}/${types.length} published remotely)`,
          );
          out.blank();
        }
        jsonResults.push(noopResult);
        continue;
      }

      for (const type of directTypes) {
        const typeSpinner =
          options.format === "json" ? null : ora(`  ${type.name}`).start();

        try {
          const matches = findMatchingRemoteTypes(remoteDocs, type);
          const existing = matches[0];
          const duplicates = matches.slice(1).filter((doc) => doc.id);

          if (duplicates.length > 0) {
            const archivedCount = await archiveDuplicateRemoteTypes(
              client,
              duplicates,
            );
            if (archivedCount > 0) {
              remoteDocs = remoteDocs.filter(
                (doc) =>
                  !duplicates.some((duplicate) => duplicate.id === doc.id),
              );
            }
          }

          if (existing?.id) {
            // Update
            const updateRes = await client.updateObjectType(existing.id, {
              // Existing remote pairs may be legacy; a publish must not repair
              // their stored identifiers as a side effect.
              name: existing.name,
              ...(existing.slug ? { slug: existing.slug } : {}),
              tenant: tenantId,
              displayName: type.displayName,
              description: type.description,
              properties: type.properties,
              linkTypes: type.linkTypes,
              actions: type.actions,
              storageBackend: type.storageBackend,
              schemaVersion: type.schemaVersion,
              storageMetadataStatus: type.storageMetadataStatus,
              storageBinding: type.storageBinding,
              provisioningHints: type.provisioningHints,
              status: type.status,
            });

            if (updateRes.ok) {
              const archivedSuffix =
                duplicates.length > 0
                  ? chalk.dim(
                      ` + archived ${duplicates.length} duplicate${duplicates.length === 1 ? "" : "s"}`,
                    )
                  : "";
              if (typeSpinner) {
                typeSpinner.succeed(
                  `  ${type.name} ${chalk.cyan("(updated)")}${archivedSuffix}`,
                );
              }
              updated++;
              remoteDocs = remoteDocs.map((doc) =>
                doc.id === existing.id
                  ? {
                      ...doc,
                      name: existing.name,
                      slug: existing.slug,
                      properties: type.properties,
                      linkTypes: type.linkTypes,
                      actions: type.actions,
                      storageBackend: type.storageBackend,
                      schemaVersion: type.schemaVersion,
                      storageMetadataStatus: type.storageMetadataStatus,
                      storageBinding: type.storageBinding,
                      provisioningHints: type.provisioningHints,
                      status: type.status,
                    }
                  : doc,
              );
            } else {
              if (typeSpinner) {
                typeSpinner.fail(
                  `  ${type.name} — update failed: ${await describeFailedPlatformResponse(updateRes)}`,
                );
              }
              failed++;
            }
          } else {
            // Create
            const createRes = await client.createObjectType({
              name: type.name,
              slug: type.slug!,
              displayName: type.displayName,
              description: type.description,
              properties: type.properties,
              linkTypes: type.linkTypes,
              actions: type.actions,
              storageBackend: type.storageBackend,
              schemaVersion: type.schemaVersion,
              storageMetadataStatus: type.storageMetadataStatus,
              storageBinding: type.storageBinding,
              provisioningHints: type.provisioningHints,
              status: type.status,
              tenant: tenantId,
            });

            if (createRes.ok) {
              const archivedSuffix =
                duplicates.length > 0
                  ? chalk.dim(
                      ` + archived ${duplicates.length} duplicate${duplicates.length === 1 ? "" : "s"}`,
                    )
                  : "";
              if (typeSpinner) {
                typeSpinner.succeed(
                  `  ${type.name} ${chalk.green("(created)")}${archivedSuffix}`,
                );
              }
              created++;
              remoteDocs.push({
                name: type.name,
                slug: type.slug,
                properties: type.properties,
                linkTypes: type.linkTypes,
                actions: type.actions,
                storageBackend: type.storageBackend,
                schemaVersion: type.schemaVersion,
                storageMetadataStatus: type.storageMetadataStatus,
                storageBinding: type.storageBinding,
                provisioningHints: type.provisioningHints,
                status: type.status,
              });
            } else {
              if (typeSpinner) {
                typeSpinner.fail(
                  `  ${type.name} — create failed: ${await describeFailedPlatformResponse(createRes)}`,
                );
              }
              failed++;
            }
          }
        } catch (err) {
          if (typeSpinner) {
            typeSpinner.fail(
              `  ${type.name} — ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          failed++;
        }
      }

      if (options.format !== "json") {
        out.blank();
      }
      let verification: TypeSeedVerificationResult | undefined;
      let resourceApiSchemaSync: Record<string, unknown> | undefined;
      try {
        verification = await verifyTypeSeedConvergenceWithRetry(
          client,
          tenantId,
          directTypes.map((type) => type.name),
          {
            createdCount: created,
            updatedCount: updated,
            failedCount: failed,
          },
          {
            attempts: failed > 0 ? 1 : 6,
            delayMs: 1000,
          },
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        verification = {
          tenantId,
          requestedTypes: directTypes.map((type) => type.name),
          matchedTypes: [],
          missingTypes: directTypes.map((type) => type.name),
          driftedTypes: [],
          createdCount: created,
          updatedCount: updated,
          failedCount: failed,
          converged: false,
        };
        if (options.format !== "json") {
          out.warn(`Verification: ${message}`);
        }
      }

      if (verification.converged) {
        resourceApiSchemaSync = await summarizeResourceApiSchemaSync(
          await client.syncStorageSchema({
            dryRun: false,
            objectTypes: directTypes.map((type) => type.slug!),
          }),
          directTypes.map((type) => type.slug!),
        );
        resourceApiSchemaSync = await waitForResourceApiSchemaVisibility(client, tenantId, directTypes.map(type => type.slug!), resourceApiSchemaSync, { expectedDefinitions: directTypes });
        if (isBlockingResourceApiSchemaSyncStatus(optionalString(resourceApiSchemaSync?.status))) verification.converged = false;
      }

      if (options.format !== "json") {
        out.info(
          `Result: ${chalk.green(`${created} created`)}, ${chalk.cyan(`${updated} updated`)}, ${chalk.red(`${failed} failed`)}`,
        );
        if (verification.converged && !isBlockingResourceApiSchemaSyncStatus(optionalString(resourceApiSchemaSync?.status))) {
          out.success(
            `Verification: converged (${verification.matchedTypes.length}/${verification.requestedTypes.length} published remotely)`,
          );
        } else {
          const issues = [
            verification.missingTypes.length > 0
              ? `${verification.missingTypes.length} missing`
              : null,
            verification.driftedTypes.length > 0
              ? `${verification.driftedTypes.length} drifted`
              : null,
            verification.failedCount > 0
              ? `${verification.failedCount} failed writes`
              : null,
          ]
            .filter(Boolean)
            .join(", ");
          out.warn(
            `Verification: partial (${issues || "remote schema did not converge"})`,
          );
        }
        printResourceApiSchemaSyncSummary(resourceApiSchemaSync);
      }
      jsonResults.push({
        tenantKey,
        tenantId: tenantId!,
        created,
        updated,
        failed,
        ...(skippedUnchanged.size > 0
          ? { skipped: skippedUnchanged.size, unchangedObjectTypes: [...skippedUnchanged] }
          : {}),
        verification,
        publishingMode: "direct-object-types",
        resourceApiSchemaSync,
        appManifestFallbackReason,
      });
    }

    if (options.format === "json") {
      out.json({ tenants: jsonResults });
    }

    if (shouldFailTypeSeedRun(jsonResults)) {
      process.exitCode = 1;
    }
  });

// ─── eai types validate ────────────────────────────────────────────────────

typesCommand
  .command("validate")
  .description("Validate Object Types against platform schema rules")
  .option("--tenant-key <key>", "Workspace scope key from object-types.ts (current option name)")
  .option(
    "--tenant-id <id>",
    "Check app-owned storage naming for this tenant ID",
  )
  .addHelpText(
    "after",
    `
Examples:
  $ eai types validate
  $ eai types validate --tenant-key post-pilot --tenant-id 5dd8db37-0993-f01c-0487-e8f0fae6c3d7
  `,
  )
  .action(async (options: { tenantKey?: string; tenantId?: string }) => {
    const root = await findProjectRoot();
    if (!root) {
      exitWithError(ErrorCode.E001);
    }

    const spinner = ora("Loading Object Types...").start();

    let objectTypes: Record<string, ObjectTypeDefinition[]>;
    try {
      objectTypes = await loadObjectTypes(root);
      objectTypes = validateObjectTypeDefinitions(objectTypes);
      spinner.succeed("Loaded Object Types");
    } catch (err) {
      spinner.fail("Failed to load Object Types");
      out.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }

    if (
      options.tenantId &&
      !options.tenantKey &&
      Object.keys(objectTypes).length > 1
    ) {
      exitWithError(ErrorCode.E303, {
        field: "--tenant-key when using --tenant-id with multiple tenant scopes",
      });
    }

    if (options.tenantKey && !objectTypes[options.tenantKey]) {
      exitWithError(ErrorCode.E303, {
        field: `--tenant-key ${options.tenantKey} (no matching object-types scope)`,
      });
    }

    const entries = options.tenantKey
      ? ([[options.tenantKey, objectTypes[options.tenantKey] ?? []]] as Array<
          [string, ObjectTypeDefinition[]]
        >)
      : Object.entries(objectTypes);
    const tenantIdsByKey =
      options.tenantId && options.tenantKey
        ? { [options.tenantKey]: options.tenantId }
        : {};

    let errors = 0;
    let warnings = 0;

    for (const [tenantKey, types] of entries) {
      out.heading(`Workspace key: ${tenantKey}`);

      for (const type of types) {
        const issues: string[] = [];
        const warns: string[] = [];

        // Name must be PascalCase
        if (!/^[A-Z][a-zA-Z0-9]*$/.test(type.name)) {
          issues.push(`name "${type.name}" must be PascalCase`);
        }

        // Must have displayName
        if (!type.displayName) {
          issues.push("missing displayName");
        }

        // Status must be valid
        if (!["draft", "published", "deprecated"].includes(type.status)) {
          issues.push(`invalid status "${type.status}"`);
        }

        // Validate properties
        const propNames = new Set<string>();
        const validTypes = [
          "text",
          "number",
          "boolean",
          "date",
          "select",
          "json",
          "file",
          "relationship",
        ];

        for (const prop of type.properties) {
          if (propNames.has(prop.name)) {
            issues.push(`duplicate property name "${prop.name}"`);
          }
          propNames.add(prop.name);

          if (!validTypes.includes(prop.type)) {
            issues.push(
              `property "${prop.name}" has invalid type "${prop.type}"`,
            );
          }

          if (
            prop.type === "select" &&
            (!prop.options || prop.options.length === 0)
          ) {
            issues.push(`select property "${prop.name}" must have options`);
          }

          if (
            prop.type !== "select" &&
            prop.options &&
            prop.options.length > 0
          ) {
            warns.push(
              `property "${prop.name}" has options but type is "${prop.type}" (not select)`,
            );
          }
        }

        issues.push(...validateObjectTypeDefaultValues(type));
        issues.push(...validateObjectTypeAppUserPermissions(type));
        issues.push(...validateObjectTypeStorageMetadata(type));
        issues.push(
          ...validateObjectTypeAppOwnedStorageMetadata(
            type,
            tenantKey,
            tenantIdsByKey[tenantKey],
          ),
        );

        // Validate link types
        for (const link of type.linkTypes) {
          if (!link.targetObjectType) {
            issues.push(`link "${link.name}" missing targetObjectType`);
          }
          if (
            ![
              "one-to-one",
              "one-to-many",
              "many-to-one",
              "many-to-many",
            ].includes(link.cardinality)
          ) {
            issues.push(
              `link "${link.name}" has invalid cardinality "${link.cardinality}"`,
            );
          }
        }

        // Validate actions
        for (const action of type.actions) {
          if (!action.name) {
            issues.push("action missing name");
          }
          if (
            !["tenant-viewer", "tenant-builder", "tenant-admin"].includes(
              action.requiredRole,
            )
          ) {
            issues.push(
              `action "${action.name}" has invalid requiredRole "${action.requiredRole}"`,
            );
          }
          for (const effect of action.sideEffects) {
            if (
              !["set_field", "set_timestamp", "set_user"].includes(effect.type)
            ) {
              issues.push(
                `action "${action.name}" side effect has invalid type "${effect.type}"`,
              );
            }
            if (effect.type === "set_field" && !propNames.has(effect.field)) {
              warns.push(
                `action "${action.name}" side effect references unknown field "${effect.field}"`,
              );
            }
          }
        }

        // Print results
        if (issues.length === 0 && warns.length === 0) {
          out.success(
            `${type.name} — ${type.properties.length} props, ${type.linkTypes.length} links, ${type.actions.length} actions`,
          );
        } else {
          if (issues.length > 0) {
            out.error(`${type.name}`);
            for (const issue of issues) {
              out.error(`  ${issue}`);
            }
            errors += issues.length;
          }
          if (warns.length > 0) {
            if (issues.length === 0) out.warn(`${type.name}`);
            for (const w of warns) {
              out.warn(`  ${w}`);
            }
            warnings += warns.length;
          }
        }
      }
    }

    out.blank();
    if (errors > 0) {
      exitWithError(ErrorCode.E302, {
        details: `${errors} validation error(s), ${warnings} warning(s)`,
      });
    } else if (warnings > 0) {
      out.warn(`${warnings} warning(s), 0 errors`);
    } else {
      out.success("All Object Types are valid");
    }
  });

// ─── eai types diff ────────────────────────────────────────────────────────

typesCommand
  .command("diff")
  .description("Compare local Object Types with remote platform")
  .option("--tenant-key <key>", "Workspace scope key from object-types.ts (current option name)")
  .option(
    "--tenant-id <id>",
    "Override the resolved workspace ID (use with --tenant-key)",
  )
  .option("--format <format>", "Output format (text|json)", "text")
  .option("--json", "Output raw JSON (deprecated, use --format json)", false)
  .addHelpText(
    "after",
    `
Examples:
  $ eai types diff
  $ eai types diff --tenant-key council --tenant-id 423b7e9c-9a69-4763-5b9a-69570218f65d
  $ eai types diff --format json
  `,
  )
  .action(async (options) => {
    if (options.json) {
      options.format = "json";
    }
    if (!["text", "json"].includes(options.format)) {
      exitWithError(ErrorCode.E303, {
        field: "--format",
        value: options.format,
        expected: "text or json",
      });
    }
    const jsonOutput = options.format === "json";
    const ctx = await resolveCommandContext({ tenantId: options.tenantId });
    const { root, publicApiUrl } = ctx;
    const activeContext = options.tenantId ? null : ctx;

    const spinner = jsonOutput ? null : ora("Loading local Object Types...").start();

    let objectTypes: Record<string, ObjectTypeDefinition[]>;
    try {
      objectTypes = await loadObjectTypes(root);
      objectTypes = validateObjectTypeDefinitions(objectTypes, 'verify-published');
      spinner?.succeed("Loaded local types");
    } catch (err) {
      spinner?.fail("Failed to load local types");
      out.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }

    const keysToDiff = await selectTenantKey(
      objectTypes,
      options.tenantKey,
      activeContext?.activeTenant.slug,
    );
    const entries = keysToDiff.map(
      (key) =>
        [key, objectTypes[key] as ObjectTypeDefinition[] | undefined] as const,
    );

    if (
      options.tenantId &&
      !options.tenantKey &&
      Object.keys(objectTypes).length > 1
    ) {
      exitWithError(ErrorCode.E303, {
        field:
          "--tenant-key when using --tenant-id with multiple tenant scopes",
      });
    }

    const results: TypeDiffResult[] = [];

    for (const [tenantKey, localTypes] of entries) {
      if (!localTypes || localTypes.length === 0) {
        if (!jsonOutput) {
          out.warn(`No local Object Types found for "${tenantKey}"`);
        }
        results.push({
          tenantKey,
          tenantId: options.tenantId,
          resolutionSource: options.tenantId ? "option" : undefined,
          localCount: 0,
          remoteCount: 0,
          localOnly: [],
          remoteOnly: [],
          changed: [],
          unchanged: [],
        });
        continue;
      }

      const resolution = resolveTenantIdForKey(
        tenantKey,
        options.tenantId,
        activeContext?.activeTenant.id,
      );
      const tenantId = resolution.tenantId;
      if (!tenantId) {
        if (!jsonOutput) {
          explainMissingTenantId(tenantKey);
        }
        results.push({
          tenantKey,
          resolutionSource: resolution.source,
          localCount: localTypes.length,
          remoteCount: 0,
          localOnly: [],
          remoteOnly: [],
          changed: [],
          unchanged: [],
          error: "Tenant ID could not be resolved",
        });
        continue;
      }

      if (!jsonOutput) {
        out.heading(
          `Tenant: ${tenantKey} → ${chalk.dim(tenantId)} ${chalk.dim(`(${describeTenantResolutionSource(resolution.source)})`)}`,
        );
      }

      const client = new PlatformAPIClient(publicApiUrl, tenantId);
      const remoteSpinner = jsonOutput ? null : ora("  Fetching remote types...").start();

      try {
        let remoteDocs: RemoteObjectTypeDocument[];
        if (localTypes.some(hasLegacyRelationship)) {
          const docs = await readConsistentObjectTypes(client, tenantId);
          remoteDocs = extractRemoteObjectTypeDocs({ docs });
        } else {
          const res = await client.getPublishedObjectTypes({ limit: 100 });
          remoteDocs = extractRemoteObjectTypeDocs(await res.json());
        }
        remoteSpinner?.succeed(`  ${remoteDocs.length} remote types`);

        const result = diffObjectTypesForTenant(
          tenantKey,
          tenantId,
          resolution.source,
          localTypes,
          remoteDocs,
        );
        results.push(result);

        if (jsonOutput) {
          continue;
        }

        for (const entry of result.localOnly) {
          out.info(`  ${out.symbols.added} ${entry.name} — local only`);
        }

        for (const entry of result.unchanged) {
          out.info(
            `  ${out.symbols.unchanged} ${entry.name} — no changes`,
          );
        }

        for (const entry of result.changed) {
          out.info(`  ${out.symbols.changed} ${entry.name}`);
          for (const property of entry.addedProperties) {
            out.info(`    ${out.symbols.added} ${property}`);
          }
          for (const property of entry.removedProperties) {
            out.info(`    ${out.symbols.removed} ${property}`);
          }
          for (const property of entry.changedProperties ?? []) {
            out.info(`    ${out.symbols.changed} ${property} — field definition changed`);
          }
          if (entry.unchangedProperties.length > 0) {
            out.dim(`    ${entry.unchangedProperties.length} unchanged`);
          }
        }

        for (const entry of result.remoteOnly) {
          out.warn(
            `  ${out.symbols.warning} ${entry.name} — exists remotely but not locally`,
          );
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        remoteSpinner?.fail("  Failed to fetch remote types");
        if (!jsonOutput) {
          out.error(message);
        }
        results.push({
          tenantKey,
          tenantId,
          resolutionSource: resolution.source,
          localCount: localTypes.length,
          remoteCount: 0,
          localOnly: [],
          remoteOnly: [],
          changed: [],
          unchanged: [],
          error: message,
        });
      }
    }

    if (jsonOutput) {
      out.json({ tenants: results });
    }

    if (results.some((result) => result.error)) {
      process.exitCode = 1;
    }
  });

// ─── eai types pull ────────────────────────────────────────────────────────

typesCommand
  .command("pull")
  .description("Download remote Object Types to local TypeScript")
  .option("--tenant-id <id>", "platform workspace ID")
  .option(
    "--output <path>",
    "Output file path",
    "src/eai.config/object-types.generated.ts",
  )
  .addHelpText(
    "after",
    `
Examples:
  $ eai types pull
  $ eai types pull --output src/types/generated.ts
  `,
  )
  .action(async (options) => {
    const ctx = await resolveCommandContext({ tenantId: options.tenantId });

    const spinner = ora("Fetching remote Object Types...").start();

    try {
      const { client, tenantId, root } = ctx;
      const pulled = await pullObjectTypesToFile(client, tenantId, root, options.output);
      spinner.succeed(`Found ${pulled.count} remote types`);

      out.success(`Written to ${chalk.bold(options.output)}`);
      out.info("Review the generated file and merge into object-types.ts");
    } catch (err) {
      spinner.fail("Failed to pull types");
      out.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

// ─── eai types define ──────────────────────────────────────────────────────

typesCommand
  .command("define")
  .description("Interactive Object Type builder (unsupported)")
  .option('--format <format>', 'Output format (text|json)', 'text')
  .action(async (options) => {
    const message = 'Interactive Object Type definition is unavailable. Edit src/eai.config/object-types.ts and use eai types validate and eai types seed.';
    if (options.format === 'json') console.log(JSON.stringify({ error: { code: 'TYPES_DEFINE_UNSUPPORTED', message } }));
    else out.error(`TYPES_DEFINE_UNSUPPORTED: ${message}`);
    process.exit(1);
  });

// ─── Helpers ───────────────────────────────────────────────────────────────

/** Emit a review/merge module preserving complete read DTOs via JSON and the producer-relative type import. */
export function generatePulledTypesTypeScript(
  types: ReadonlyArray<Record<string, unknown>>,
  tenantKey: string,
  modelImport: string,
): string {
  const lines: string[] = [
    "/**",
    " * Object Types — auto-generated by `eai types pull`",
    ` * Generated: ${new Date().toISOString()}`,
    " *",
    " * Review and merge into object-types.ts.",
    " */",
    "",
    `import type { ObjectTypeDefinition } from ${JSON.stringify(modelImport)};`,
    "",
    "// Retain authoritative remote identifiers and metadata through the JSON data boundary.",
    `export const pulledTypes: Record<string, ObjectTypeDefinition[]> = JSON.parse(${JSON.stringify(JSON.stringify({ [tenantKey]: types }))});`,
    "",
  ];
  return lines.join("\n");
}
