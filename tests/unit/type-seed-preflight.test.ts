import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { PlatformAPIClient } from '../../src/lib/api.js';
import * as context from '../../src/lib/context.js';
import { checkTypeSeedPreflight, resolveTypeSeedBinding, TypeSeedPreflightError } from '../../src/lib/type-seed-preflight.js';
import { diffObjectTypesForTenant, isPublishedTypeUnchanged, shouldFailTypeSeedRun, typesCommand } from '../../src/commands/types.js';
import { findGuidance } from '../../src/lib/error-guidance/match.js';
import { loadObjectTypes } from '../../src/lib/config.js';

const owner = '22222222-2222-4222-8222-222222222222';
const runtime = '11111111-1111-4111-8111-111111111111';
const binding = { appKey: 'my-app', ownerTenantId: owner, runtimeTenantId: runtime, appBound: true };
const roots: string[] = [];
const originalExitCode = process.exitCode;
afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
const enrollment = (ready = true) => ({ tenantId: owner, targetTenantId: runtime, appKey: 'my-app', enrollment: {
  tenantId: owner, verticalKey: 'my-app', childTenantId: runtime,
  provisioningState: ready ? 'ready' : 'pending',
} });

function catalogPage(docs: Record<string, unknown>[] = []): Response {
  return Response.json({ docs, totalDocs: docs.length, totalPages: 1, page: 1, limit: 100, pagingCounter: 1,
    hasPrevPage: false, hasNextPage: false, prevPage: null, nextPage: null });
}

async function fixture(tableName = 't111111111111_my_app_records', strategy = 'per-tenant-schema'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'eai-seed-preflight-'));
  roots.push(root);
  await mkdir(join(root, 'src/eai.config'), { recursive: true });
  await writeFile(join(root, '.env.local'), `EAI_APP_KEY=my-app\nEAI_PARENT_TENANT_ID=${owner}\nEAI_TENANT_ID=${runtime}\n`);
  await writeFile(join(root, 'src/eai.config/object-types.ts'), `export const objectTypes = { 'my-app': [{ name: 'Record', slug: 'record', displayName: 'Record', properties: [], linkTypes: [], actions: [], status: 'published', storageBackend: 'postgresql', storageMetadataStatus: 'ready', storageBinding: { sql: { databaseAlias: 'tenant-postgres', tenantSchemaStrategy: '${strategy}', tableName: '${tableName}' } } }] };`);
  vi.spyOn(context, 'resolveCommandContext').mockResolvedValue({ root, publicApiUrl: 'https://test-api.example.com', tenantId: runtime,
    activeTenant: { id: runtime, slug: 'my-app', name: 'My app' }, memberships: [], tokens: {} } as context.CommandContext);
  vi.spyOn(PlatformAPIClient.prototype, 'getPublishedObjectTypes').mockImplementation(async () => catalogPage());
  return root;
}

describe('Object Type publication prerequisites', () => {
  test('diff reports a select choice change even when the property name stays the same', async () => {
    const root = await fixture();
    const [template] = (await loadObjectTypes(root))['my-app'];
    const original = { label: 'Draft', value: 'draft' };
    const field = { name: 'stage', type: 'select' as const, required: false, options: [original] };
    const local = { ...template, properties: [{ ...field, options: [original, { label: 'Ready', value: 'ready' }] }] };
    const published = { ...template, properties: [{ ...field, options: [{ ...original, id: 'catalog-row' }] }] };
    expect(diffObjectTypesForTenant('my-app', runtime, 'option', [local], [published]).changed[0]?.changedProperties).toEqual(['stage']);
    expect(diffObjectTypesForTenant('my-app', runtime, 'option', [{ ...template, properties: [field] }], [published]).changed).toEqual([]);
  });

  test.each(['unchanged', 'alongside stored draft', 'alongside draft with published row', 'unclaimed', 'diff', 'changed required', 'new type', 'changed description', 'new property', 'different target', 'ambiguous', 'duplicate request', 'missing scope'])('checks a legacy relationship against the published runtime: %s', async scenario => {
    const root = await fixture();
    const field = { name: 'clientId', type: 'relationship', description: 'Parent client', required: true, indexed: true };
    const [definition] = (await loadObjectTypes(root))['my-app'];
    const desiredField = ['diff', 'changed required'].includes(scenario) ? { ...field, required: false } : field;
    const desired = { ...definition, properties: [desiredField, { name: 'notes', type: 'text' }] };
    const withDraft = scenario === 'alongside stored draft' || scenario === 'alongside draft with published row';
    const draft = {
      ...definition, name: 'DraftNote', slug: 'draft-note', displayName: 'Draft note', status: 'draft', properties: [],
      storageBinding: { sql: { ...definition.storageBinding?.sql, tableName: 't111111111111_my_app_draft_notes' } },
    };
    const requested: Record<string, unknown>[] = scenario === 'duplicate request' ? [desired, desired] : [desired];
    if (withDraft) requested.push(draft);
    await writeFile(join(root, 'src/eai.config/object-types.ts'), 'export const objectTypes = ' + JSON.stringify({ 'my-app': requested }) + ';');
    const stored = { id: 'published-child', tenant: runtime, scope: scenario === 'missing scope' ? undefined : 'tenant',
      ...definition, properties: [{ ...field, id: 'catalog-field-id', options: [],
        ...(scenario === 'changed description' ? { description: 'Another client' } : {}),
        ...(scenario === 'new property' ? { name: 'previousId' } : {}),
        ...(scenario === 'different target' ? { targetObjectType: 'client' } : {}) }] };
    const docs: Record<string, unknown>[] = scenario === 'new type' ? [] : scenario === 'ambiguous' ? [stored, { ...stored, id: 'other-copy' }] : [stored];
    if (withDraft) {
      docs.push({ ...draft, id: 'draft-row', tenant: runtime, scope: 'tenant',
        status: scenario === 'alongside stored draft' ? 'draft' : 'published' });
    }
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(Response.json(enrollment()));
    vi.mocked(PlatformAPIClient.prototype.getPublishedObjectTypes).mockImplementation(async () => catalogPage(docs));
    const ownership = vi.spyOn(PlatformAPIClient.prototype, 'getAppDeletionPlan').mockResolvedValue(Response.json({
      tenantId: owner, targetTenantId: runtime, appKey: 'my-app', status: 'planned', deletionComplete: false,
      enrollmentOwner: { tenantId: owner, installId: 'owner-install' }, installIds: ['owner-install', 'child-install'],
      retainedSharedObjectTypes: [], ownershipManifestHash: '1'.repeat(64), tenantObjectTypeDocumentIds: [stored.id],
      resourcePartitions: [{ tenantId: runtime, installId: 'child-install', resourceScopes: scenario === 'unclaimed' ? []
        : [{ objectType: 'record', ownershipMode: 'exclusive' }] }],
    }));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('unexpected offline rejection'); });
    if (scenario === 'diff') {
      await typesCommand.parseAsync(['diff', '--tenant-key', 'my-app', '--tenant-id', runtime, '--format', 'json'], { from: 'user' });
      const report = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
      expect(report.tenants[0].error).toBeUndefined();
      expect(report.tenants[0].changed).toMatchObject([{ changedProperties: ['clientId'], addedProperties: ['notes'] }]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(ownership).not.toHaveBeenCalled();
    } else {
      await typesCommand.parseAsync(['seed', '--dry-run', '--format', 'json'], { from: 'user' });
      const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
      if (scenario === 'unchanged' || withDraft) {
        expect(result.preflight?.ready).toBe(true);
        expect(ownership).toHaveBeenCalledExactlyOnceWith(owner, 'my-app', runtime);
      } else if (scenario === 'unclaimed') expect(result.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
      else expect(result.error).toContain('clientId');
    }
    expect(save).not.toHaveBeenCalled();
  });

  test('resolves the company/runtime hint and corroborates it with one read', async () => {
    const root = await fixture();
    expect(await resolveTypeSeedBinding(root, 'template', runtime)).toEqual(binding);
    const get = vi.fn(async () => new Response(JSON.stringify(enrollment())));
    await checkTypeSeedPreflight({ getBoundAppProvisioningJobs: get } as unknown as PlatformAPIClient, binding);
    expect(get).toHaveBeenCalledExactlyOnceWith('my-app', runtime);
  });

  test.each([404, 409])('missing prerequisite HTTP %i has a catalogued code and exact recovery', async status => {
    const client = { getBoundAppProvisioningJobs: async () => new Response('{}', { status }) } as PlatformAPIClient;
    await expect(checkTypeSeedPreflight(client, binding)).rejects.toThrow(new RegExp(`eai app provision my-app --tenant-id ${runtime} --app-tenant-id ${owner}`));
    await expect(checkTypeSeedPreflight(client, binding)).rejects.toBeInstanceOf(TypeSeedPreflightError);
    expect(findGuidance({ serverCode: 'EAI_PROVISION_REQUIRED_FOR_TYPES' })?.code).toBe('E262');
  });

  test('rejects a mismatched runtime before any mutation', async () => {
    const response = enrollment();
    response.enrollment.childTenantId = owner;
    await expect(checkTypeSeedPreflight({ getBoundAppProvisioningJobs: async () => new Response(JSON.stringify(response)) } as PlatformAPIClient, binding)).rejects.toThrow(/exact owner, app, and runtime/);
  });

  test.each([undefined, owner])('requires targetTenantId to identify the exact requested runtime (%s)', async targetTenantId => {
    const payload = { ...enrollment(), targetTenantId };
    await expect(checkTypeSeedPreflight({ getBoundAppProvisioningJobs: async () => new Response(JSON.stringify(payload)) } as PlatformAPIClient, binding)).rejects.toThrow(/exact owner, app, and runtime/);
  });

  test('identifies a missing runtime in the regional response even when owner and runtime are the same', async () => {
    const sameWorkspace = { ...binding, ownerTenantId: runtime };
    const payload = { ...enrollment(), tenantId: runtime, targetTenantId: undefined,
      enrollment: { verticalKey: binding.appKey, tenantId: runtime, provisioningState: 'ready' } };
    const client = { getBoundAppProvisioningJobs: async () => Response.json(payload) } as PlatformAPIClient;
    await expect(checkTypeSeedPreflight(client, sameWorkspace)).rejects.toThrow('targetTenantId');
  });

  test.each([
    { provisioningState: 'failed', readiness: { ready: true, status: 'ready' } },
    { provisioningState: 'ready', readiness: { ready: false, status: 'ready' } },
    { provisioningState: 'ready', metadata: { appProvisioning: { status: 'running' } } },
  ])('rejects contradictory readiness before publication (%j)', async patch => {
    const payload = enrollment();
    Object.assign(payload.enrollment, patch);
    await expect(checkTypeSeedPreflight({ getBoundAppProvisioningJobs: async () => new Response(JSON.stringify(payload)) } as PlatformAPIClient, binding)).rejects.toBeInstanceOf(TypeSeedPreflightError);
  });

  test.each([true, false])('dry-run checks readiness before reading catalog; readiness=%s', async ready => {
    await fixture();
    const reads = vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(new Response(JSON.stringify(enrollment(ready))));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest');
    const publish = vi.spyOn(PlatformAPIClient.prototype, 'publishAppObjectTypes');
    const sync = vi.spyOn(PlatformAPIClient.prototype, 'syncStorageSchema');
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['seed', '--dry-run', '--format', 'json'], { from: 'user' });
    expect(reads, JSON.stringify(log.mock.calls)).toHaveBeenCalledOnce();
    expect(vi.mocked(PlatformAPIClient.prototype.getPublishedObjectTypes).mock.calls.length > 0).toBe(ready);
    expect(save).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(payload.tenants[0].dryRun).toBe(true);
    if (ready) expect(payload.tenants[0].preflight.ready).toBe(true);
    else {
      expect(payload.tenants[0].errorCode).toBe('EAI_PROVISION_REQUIRED_FOR_TYPES');
      expect(process.exitCode).toBe(1);
    }
  });

  test.each(["verified","wrong definition","wrong enrollment"])(
    'uses only an exact server preview for an inherited binding (%s)',
    async (scenario) => {
      const root = await fixture('template_my_app_records', 'per-tenant-database');
      const [baseType] = (await loadObjectTypes(root))['my-app'];
      const type = { ...baseType, properties: [{ name: 'notes', type: 'text' as const, required: false }] };
      await writeFile(join(root, 'src/eai.config/object-types.ts'), 'export const objectTypes = ' + JSON.stringify({ 'my-app': [type] }) + ';');
      const stored = { ...baseType, id: 'child-copy', scope: 'tenant', tenant: runtime, updatedAt: 'revision' };
      vi.mocked(PlatformAPIClient.prototype.getPublishedObjectTypes).mockImplementation(async () =>
        catalogPage([stored]),
      );
      vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockImplementation(async () =>
        Response.json({ ...enrollment(), enrollmentId: 'install' }),
      );
      const review = vi
        .spyOn(PlatformAPIClient.prototype, 'previewAppObjectTypeManifest')
        .mockImplementation(async () =>
          Response.json({
            mode: 'preview',
            tenantId: owner,
            targetTenantId: runtime,
            appKey: 'my-app',
            enrollmentId: scenario === 'wrong enrollment' ? 'other-install' : 'install',
            objectTypes: [
              {
                id: scenario === 'wrong definition' ? 'another-copy' : 'child-copy',
                slug: type.slug,
                version: 'revision',
                grantId: 'a-grant',
                changed: true,
              },
            ],
          }),
        );
      const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest');
      const direct = vi.spyOn(PlatformAPIClient.prototype, 'updateObjectType');
      const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      await typesCommand.parseAsync(
        ['seed', '--tenant-key', 'my-app', '--tenant-id', runtime, '--dry-run', '--format', 'json'],
        { from: 'user' },
      );
      const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
      expect(review).toHaveBeenCalledOnce();
      expect(result.preflight?.ready === true).toBe(scenario === 'verified');
      expect(save).not.toHaveBeenCalled();
      expect(direct).not.toHaveBeenCalled();
    },
  );

  test.each([
    { name: 'mixed grants in reverse order', inherited: true, legacy: false, pins: ['child', 'template'], ready: true },
    { name: 'ungranted runtime table', inherited: true, legacy: false, pins: ['template'], ready: true },
    { name: 'runtime grant with a published legacy relationship', inherited: false, legacy: true, pins: ['child'], ready: true },
    { name: 'ungranted runtime legacy relationship needs exclusive ownership', inherited: false, legacy: true, pins: [], ready: false },
    { name: 'runtime table with no grants', inherited: false, legacy: false, pins: [], ready: true },
    { name: 'missing inherited grant', inherited: true, legacy: false, pins: ['child'], ready: false },
    { name: 'stale runtime grant', inherited: true, legacy: false, pins: ['template', 'stale'], ready: false },
    { name: 'duplicate runtime grant', inherited: true, legacy: false, pins: ['template', 'child', 'child'], ready: false },
    { name: 'grant outside the manifest', inherited: false, legacy: false, pins: ['extra'], ready: false },
  ] as const)('matches regional grants to the catalog: $name', async ({ inherited, legacy, pins, ready }) => {
    const root = await fixture('template_my_app_records', 'per-tenant-database');
    const [storedTemplate] = (await loadObjectTypes(root))['my-app'];
    const template = { ...storedTemplate, properties: [{ name: 'notes', type: 'text' as const, required: false }] };
    const child = { ...storedTemplate, name: 'ChildRecord', slug: 'child-record',
      properties: legacy ? [{ name: 'parentId', type: 'relationship' }] : [],
      storageBinding: { sql: { ...storedTemplate.storageBinding?.sql, tableName: 't111111111111_my_app_child_records' } } };
    const types = inherited ? [template, child] : [child];
    await writeFile(join(root, 'src/eai.config/object-types.ts'), 'export const objectTypes = ' + JSON.stringify({ 'my-app': types }) + ';');
    const docs = (inherited ? [storedTemplate, child] : [child]).map(type => ({ ...type, id: type.slug + '-id', updatedAt: type.slug + '-rev', scope: 'tenant', tenant: runtime }));
    vi.mocked(PlatformAPIClient.prototype.getPublishedObjectTypes).mockImplementation(async () => catalogPage(docs));
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockImplementation(async () =>
      Response.json({ ...enrollment(), enrollmentId: 'install' }));
    const childPin = { id: 'child-record-id', slug: 'child-record', version: 'child-record-rev', grantId: 'grant-child', changed: false };
    const receipts = {
      child: childPin,
      template: { id: 'record-id', slug: 'record', version: 'record-rev', grantId: 'grant-template', changed: true },
      stale: { ...childPin, version: 'old-rev' },
      extra: { ...childPin, id: 'extra-id', slug: 'extra', version: 'extra-rev' },
    };
    const preview = vi.spyOn(PlatformAPIClient.prototype, 'previewAppObjectTypeManifest').mockImplementation(async () =>
      Response.json({ mode: 'preview', tenantId: owner, targetTenantId: runtime, appKey: 'my-app',
        enrollmentId: 'install', objectTypes: pins.map(pin => receipts[pin]) }));
    const ownership = vi.spyOn(PlatformAPIClient.prototype, 'getAppDeletionPlan').mockResolvedValue(new Response(null, { status: 409 }));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest');
    const publish = vi.spyOn(PlatformAPIClient.prototype, 'publishAppObjectTypes');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['seed', '--dry-run', '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(preview).toHaveBeenCalledExactlyOnceWith('my-app', types.map(type => expect.objectContaining({ slug: type.slug })), runtime);
    if (ready) expect(result.preflight?.ready, result.error).toBe(true);
    else expect(result.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(ownership).toHaveBeenCalledTimes(legacy && pins.length === 0 ? 1 : 0);
    expect(save).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  test('a bound app refuses direct fallback after a manifest route failure', async () => {
    await fixture();
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockImplementation(async () => new Response(JSON.stringify(enrollment())));
    vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest').mockResolvedValue(new Response('{}', { status: 405 }));
    const direct = vi.spyOn(PlatformAPIClient.prototype, 'createObjectType');
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['seed', '--format', 'json'], { from: 'user' });
    expect(direct).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).tenants[0].verification.converged).toBe(false);
  });

  test.each([
    ['template_my_app_records', true, runtime],
    ['template_my_app_records', false, owner],
    ['t111111111111_my_app_records', true, owner],
  ] as const)('seed preserves existing storage: table=%s dryRun=%s owner=%s', async (table, dryRun, ownerId) => {
    await fixture(table, 'per-tenant-database');
    const readEnrollment = vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs')
      .mockResolvedValue(Response.json({ ...enrollment(), tenantId: ownerId, enrollment: { ...enrollment().enrollment, tenantId: ownerId } }));
    const stored = { sql: { databaseAlias: 'tenant-postgres', tenantSchemaStrategy: 'per-tenant-database', tableName: 'template_my_app_records' } };
    const readCatalog = vi.mocked(PlatformAPIClient.prototype.getPublishedObjectTypes).mockImplementation(async () =>
      catalogPage([{ id: 'child-definition', name: 'Record', slug: 'record', scope: 'tenant', tenant: runtime,
        status: 'published', storageBackend: 'postgresql', storageMetadataStatus: 'ready', storageBinding: stored }]));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest');
    const publish = vi.spyOn(PlatformAPIClient.prototype, 'publishAppObjectTypes');
    const create = vi.spyOn(PlatformAPIClient.prototype, 'createObjectType');
    const update = vi.spyOn(PlatformAPIClient.prototype, 'updateObjectType');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['seed', '--tenant-key', 'my-app', '--tenant-id', runtime, '--app-tenant-id', ownerId, '--format', 'json', ...(dryRun ? ['--dry-run'] : [])], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(readEnrollment).toHaveBeenCalledExactlyOnceWith('my-app', runtime);
    expect(readCatalog).toHaveBeenCalled();
    expect(result.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(result.error).toContain('record');
    expect(result.error).toContain('ownership');
    expect(result.error).not.toContain('eai app provision');
    expect(save).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test.each([true, false])('a backend switch still checks a published definition with the same name: dryRun=%s', async dryRun => {
    const root = await fixture();
    const requested = { name: 'Record', slug: 'record', displayName: 'Record', properties: [], actions: [], linkTypes: [],
      status: 'published', storageBackend: 'blob', storageMetadataStatus: 'ready',
      storageBinding: { blob: { storageAccountAlias: 'tenant-blob', containerName: 'runtime-my-app-record' } } };
    await writeFile(join(root, 'src/eai.config/object-types.ts'), `export const objectTypes = ${JSON.stringify({ 'my-app': [requested] })};`);
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(Response.json(enrollment()));
    vi.mocked(PlatformAPIClient.prototype.getPublishedObjectTypes).mockImplementation(async () => catalogPage([{
      id: 'published-copy', name: 'Record', slug: 'historical-record', scope: 'tenant', tenant: runtime, status: 'published',
      storageBackend: 'postgresql', storageMetadataStatus: 'ready',
      storageBinding: { sql: { databaseAlias: 'tenant-postgres', tenantSchemaStrategy: 'per-tenant-database', tableName: 'template_my_app_records' } },
    }]));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest').mockResolvedValue(new Response(null, {status: 405}));
    const direct = vi.spyOn(PlatformAPIClient.prototype, 'updateObjectType');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['seed', '--format', 'json', ...(dryRun ? ['--dry-run'] : [])], { from: 'user' });
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0].errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(save).not.toHaveBeenCalled();
    expect(direct).not.toHaveBeenCalled();
  });

  test('rechecks the catalog before a compatibility fallback can write', async () => {
    const root = await fixture();
    await writeFile(join(root, '.env.local'), `EAI_TENANT_ID=${runtime}\n`);
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(Response.json({
      ...enrollment(), tenantId: runtime, enrollment: { ...enrollment().enrollment, tenantId: runtime },
    }));
    const stored = { id: 'published-copy', name: 'Record', slug: 'record', tenant: runtime, scope: 'tenant', status: 'published',
      storageBackend: 'postgresql', storageMetadataStatus: 'ready', storageBinding: {sql: { databaseAlias: 'tenant-postgres',
        tenantSchemaStrategy: 'per-tenant-database', tableName: 'template_my_app_records' }} };
    vi.mocked(PlatformAPIClient.prototype.getPublishedObjectTypes)
      .mockImplementationOnce(async () => catalogPage()).mockImplementationOnce(async () => catalogPage())
      .mockImplementation(async () => catalogPage([stored]));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest').mockResolvedValue(new Response(null, {status: 405}));
    const update = vi.spyOn(PlatformAPIClient.prototype, 'updateObjectType');
    const create = vi.spyOn(PlatformAPIClient.prototype, 'createObjectType');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['seed', '--format', 'json'], { from: 'user' });
    expect(save).toHaveBeenCalledOnce();
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0].errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  test('preview cannot rename an existing dedicated table even when both names have the current prefix', async () => {
    const root = await fixture('t111111111111_my_app_replacement', 'per-tenant-database');
    const [current] = (await loadObjectTypes(root))['my-app'];
    const sql = { ...current.storageBinding!.sql!, tableName: 't111111111111_my_app_original' };
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(Response.json(enrollment()));
    vi.mocked(PlatformAPIClient.prototype.getPublishedObjectTypes).mockImplementation(async () => catalogPage([{
      ...current, id: 'dedicated-copy', scope: 'tenant', tenant: runtime, storageBinding: { sql },
    }]));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['seed', '--dry-run', '--format', 'json'], { from: 'user' });
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0].errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(save).not.toHaveBeenCalled();
  });

  test.each(['failed', 'synced'])('seed overall convergence reflects runtime sync %s', async status => {
    const root = await fixture();
    const expectedDefinitions = (await loadObjectTypes(root))['my-app'];
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockImplementation(async () => new Response(JSON.stringify(enrollment())));
    vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest').mockResolvedValue(new Response('{}'));
    vi.spyOn(PlatformAPIClient.prototype, 'publishAppObjectTypes').mockResolvedValue(new Response(JSON.stringify({
      tenantId: owner, results: [{ name: 'Record', status: 'created' }],
      verification: { tenantId: runtime, requestedTypes: ['Record'], matchedTypes: ['Record'], missingTypes: [], driftedTypes: [], failedCount: 0, converged: true },
      resourceApiSchemaSync: { status },
    })));
    vi.spyOn(PlatformAPIClient.prototype, 'getResourceStorageSchemaStatus').mockResolvedValue(new Response(JSON.stringify({ objectTypeSlugs: ['record'] })));
    vi.spyOn(PlatformAPIClient.prototype, 'getSchema').mockResolvedValue(new Response(JSON.stringify({ tenant_id: runtime, object_types: expectedDefinitions })));
    const direct = vi.spyOn(PlatformAPIClient.prototype, 'createObjectType');
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await typesCommand.parseAsync(['seed'], { from: 'user' });
    expect(direct).not.toHaveBeenCalled();
    const text = output.mock.calls.flat().join('\n');
    if (status === 'failed') {
      expect(text).not.toContain('Verification: converged');
      expect(process.exitCode).toBe(1);
    } else expect(text).toContain('Verification: converged');
  });

  test.each([
    ['new type', [], true],
    ['wrong workspace', [{ id: 'copy', name: 'Record', slug: 'record', tenant: owner }], false],
    ['incomplete type', [{ name: 'Record', slug: 'record' }], false],
  ] as const)('dedicated storage preview checks the runtime catalog: %s', async (_label, docs, allowed) => {
    await fixture('t111111111111_my_app_records', 'per-tenant-database');
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(Response.json(enrollment()));
    vi.mocked(PlatformAPIClient.prototype.getPublishedObjectTypes).mockImplementation(async () => catalogPage([...docs]));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest');
    const publish = vi.spyOn(PlatformAPIClient.prototype, 'publishAppObjectTypes');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['seed', '--dry-run', '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    if (allowed) expect(result.preflight?.ready).toBe(true);
    else {
      expect(result.error).toMatch(/catalog/i);
      expect(process.exitCode).toBe(1);
    }
    expect(save).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  test.each(['save', 'alternate save', 'publish'])('surfaces a binding conflict on %s without reprovisioning or direct writes', async phase => {
    await fixture('t111111111111_my_app_records', 'per-tenant-database');
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockImplementation(async () => Response.json(enrollment()));
    const conflict = () => Response.json({ detail: { error: 'EAI_PUBLISHED_BINDING_REVIEW_REQUIRED',
      details: { objectTypes: [{ slug: 'record', reason: 'binding_changed' }] } } }, { status: 409 });
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest').mockResolvedValue(phase === 'publish' ? Response.json({}) : conflict());
    if (phase === 'alternate save') save.mockResolvedValueOnce(Response.json({ detail: 'unsupported slug' }, { status: 422 }));
    const publish = vi.spyOn(PlatformAPIClient.prototype, 'publishAppObjectTypes').mockResolvedValue(conflict());
    const direct = vi.spyOn(PlatformAPIClient.prototype, 'updateObjectType');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['seed', '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(result.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(result.error).toContain('record');
    expect(result.error).not.toContain('eai app provision');
    expect(save).toHaveBeenCalledTimes(phase === 'alternate save' ? 2 : 1);
    expect(publish).toHaveBeenCalledTimes(phase === 'publish' ? 1 : 0);
    expect(direct).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test('preserves the typed backend provisioning refusal if readiness changes after preflight', async () => {
    await fixture();
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockImplementation(async () => new Response(JSON.stringify(enrollment())));
    vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest').mockResolvedValue(new Response('{}'));
    vi.spyOn(PlatformAPIClient.prototype, 'publishAppObjectTypes').mockResolvedValue(new Response(JSON.stringify({ detail: {
      error: 'EAI_PROVISION_REQUIRED_FOR_TYPES', message: 'App resources must be provisioned before publishing object types.',
      details: { appKey: 'my-app', ownerTenantId: owner, runtimeTenantId: runtime },
    } }), { status: 409 }));
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['seed', '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(result.errorCode).toBe('EAI_PROVISION_REQUIRED_FOR_TYPES');
    expect(result.error).toContain(`eai app provision my-app --tenant-id ${runtime} --app-tenant-id ${owner}`);
    expect(result.verification.converged).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  test('synchronized runtime evidence is required for success', () => {
    const verification = { tenantId: runtime, requestedTypes: ['Record'], matchedTypes: ['Record'], missingTypes: [], driftedTypes: [], createdCount: 1, updatedCount: 0, failedCount: 0, converged: true };
    expect(shouldFailTypeSeedRun([{ verification, resourceApiSchemaSync: { status: 'synced' } }])).toBe(false);
    expect(shouldFailTypeSeedRun([{ dryRun: true, error: 'not provisioned' }])).toBe(true);
  });

  test('diff exposes a changed relationship target even when property names match', () => {
    const local = { name: 'Role', slug: 'role', displayName: 'Role', status: 'published' as const,
      properties: [{ name: 'trust', type: 'relationship' as const, required: true, targetObjectType: 'trust' }], linkTypes: [], actions: [] };
    const result = diffObjectTypesForTenant('my-app', runtime, 'option', [local], [{ ...local, properties: [{ ...local.properties[0], targetObjectType: 'party' }] }]);
    expect(result.unchanged).toHaveLength(0);
    expect(result.changed[0].changedProperties).toEqual(['trust']);
    expect(result.changed[0].unchangedProperties).toEqual([]);
  });

  test.each([true, false])('[3834-types-seed-unchanged-binding:AC-1] unchanged legacy-prefix published types are clean no-ops (dryRun=%s)', async dryRun => {
    const appKey = 'trust-administration-v2';
    const root = await mkdtemp(join(tmpdir(), 'eai-seed-3834-'));
    roots.push(root);
    await mkdir(join(root, 'src/eai.config'), { recursive: true });
    await writeFile(join(root, '.env.local'), `EAI_APP_KEY=${appKey}\nEAI_TENANT_ID=${runtime}\n`);
    const slugs = ['trust', 'party', 'trust-party-role', 'trust-document', 'document-review', 'trust-case', 'trust-asset', 'trust-deadline'];
    const names = ['Trust', 'Party', 'TrustPartyRole', 'TrustDocument', 'DocumentReview', 'TrustCase', 'TrustAsset', 'TrustDeadline'];
    const localTypes = slugs.map((slug, index) => ({
      name: names[index],
      slug,
      displayName: names[index],
      description: `${names[index]} records`,
      status: 'published' as const,
      storageBackend: 'postgresql',
      storageMetadataStatus: 'ready' as const,
      storageBinding: {
        sql: {
          databaseAlias: 'tenant-postgres',
          tenantSchemaStrategy: 'per-tenant-database' as const,
          tableName: `t111111111111_trust_administration_tenant_resources_${slug.replace(/-/g, '_')}`,
          indexes: [{ name: `idx_${slug.replace(/-/g, '_')}_title`, fields: ['title'] }],
        },
      },
      properties: [
        { name: 'title', type: 'text' as const, required: true },
        { name: 'stage', type: 'select' as const, required: false, options: [{ label: 'Open', value: 'open' }] },
      ],
      linkTypes: [],
      actions: [],
    }));
    await writeFile(join(root, 'src/eai.config/object-types.ts'), 'export const objectTypes = ' + JSON.stringify({ [appKey]: localTypes }) + ';');
    vi.spyOn(context, 'resolveCommandContext').mockResolvedValue({
      root, publicApiUrl: 'https://test-api.example.com', tenantId: runtime,
      activeTenant: { id: runtime, slug: appKey, name: 'Trust child' }, memberships: [], tokens: {},
    } as context.CommandContext);
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(Response.json({
      tenantId: runtime, targetTenantId: runtime, appKey, enrollmentId: 'enr-trust',
      enrollment: { tenantId: runtime, verticalKey: appKey, childTenantId: runtime, provisioningState: 'ready' },
    }));
    const remoteRows = localTypes.map((type, index) => ({
      ...type,
      id: `def-${index + 1}`,
      scope: 'tenant',
      tenant: runtime,
      updatedAt: '2026-12-01T00:00:00.000Z',
      schemaVersion: 1,
      provisioningHints: null,
      authorization: { privacyClass: 'tenant_private', spiceDbResourceType: `eai/${type.slug}` },
      storageBinding: {
        sql: {
          ...type.storageBinding.sql,
          schemaName: null,
          indexes: [{ id: `idx-row-${index}`, name: type.storageBinding.sql.indexes[0].name, fields: ['title'], unique: false }],
        },
        documentdb: { databaseAlias: null, databaseName: null, collectionName: null, partitionKey: 'tenantId', indexes: [] },
        blob: { storageAccountAlias: null, containerName: null, blobPrefix: null, metadataSchema: null },
        search: { searchServiceAlias: null, indexName: 'aicore-chunks-002', sourceObjectTypes: null, fieldMappings: null },
      },
      properties: [
        { id: `p-${index}-1`, name: 'title', type: 'text', required: true, indexed: false, defaultValue: null, description: null, targetObjectType: null, options: [] },
        { id: `p-${index}-2`, name: 'stage', type: 'select', required: false, indexed: false, defaultValue: null, description: null, targetObjectType: null, options: [{ id: `o-${index}`, label: 'Open', value: 'open' }] },
      ],
    }));
    vi.spyOn(PlatformAPIClient.prototype, 'getPublishedObjectTypes').mockImplementation(async () => catalogPage(remoteRows));
    const preview = vi.spyOn(PlatformAPIClient.prototype, 'previewAppObjectTypeManifest').mockResolvedValue(new Response('{}', { status: 409 }));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest');
    const publish = vi.spyOn(PlatformAPIClient.prototype, 'publishAppObjectTypes');
    const create = vi.spyOn(PlatformAPIClient.prototype, 'createObjectType');
    const update = vi.spyOn(PlatformAPIClient.prototype, 'updateObjectType');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await typesCommand.parseAsync(['seed', '--tenant-key', appKey, '--format', 'json', ...(dryRun ? ['--dry-run'] : [])], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(result.error).toBeUndefined();
    expect(result.errorCode).toBeUndefined();
    expect(result.skipped).toBe(8);
    expect(result.unchangedObjectTypes).toEqual([...slugs].sort());
    if (dryRun) {
      expect(result.preflight?.ready).toBe(true);
      expect(result.requestedObjectTypes).toEqual([]);
    } else {
      expect(result.created).toBe(0);
      expect(result.updated).toBe(0);
      expect(result.failed).toBe(0);
      expect(result.verification?.converged).toBe(true);
      expect(result.resourceApiSchemaSync?.status).toBe('synced');
    }
    expect(preview).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
  });

  test('[3834-types-seed-unchanged-binding:AC-1] unchanged legacy-prefix siblings do not block publishing a granted changed type', async () => {
    const appKey = 'trust-administration-v2';
    const root = await mkdtemp(join(tmpdir(), 'eai-seed-3834-granted-'));
    roots.push(root);
    await mkdir(join(root, 'src/eai.config'), { recursive: true });
    await writeFile(join(root, '.env.local'), `EAI_APP_KEY=${appKey}\nEAI_PARENT_TENANT_ID=${owner}\nEAI_TENANT_ID=${runtime}\n`);
    const baseTrust = {
      name: 'Trust', slug: 'trust', displayName: 'Trust', status: 'published' as const,
      storageBackend: 'postgresql', storageMetadataStatus: 'ready' as const,
      storageBinding: { sql: { databaseAlias: 'tenant-postgres', tenantSchemaStrategy: 'per-tenant-database' as const, tableName: 't111111111111_trust_administration_tenant_resources_trust' } },
      properties: [{ name: 'title', type: 'text' as const, required: true }], linkTypes: [], actions: [],
    };
    const baseReview = {
      name: 'DocumentReview', slug: 'document-review', displayName: 'Document Review', status: 'published' as const,
      storageBackend: 'postgresql', storageMetadataStatus: 'ready' as const,
      storageBinding: { sql: { databaseAlias: 'tenant-postgres', tenantSchemaStrategy: 'per-tenant-database' as const, tableName: 't111111111111_trust_administration_tenant_resources_document_review' } },
      properties: [{ name: 'summary', type: 'text' as const, required: false }], linkTypes: [], actions: [],
    };
    const changedReview = {
      ...baseReview,
      properties: [...baseReview.properties, { name: 'analysis', type: 'json' as const, required: false }],
    };
    await writeFile(join(root, 'src/eai.config/object-types.ts'), 'export const objectTypes = ' + JSON.stringify({ [appKey]: [baseTrust, changedReview] }) + ';');
    vi.spyOn(context, 'resolveCommandContext').mockResolvedValue({
      root, publicApiUrl: 'https://test-api.example.com', tenantId: runtime,
      activeTenant: { id: runtime, slug: appKey, name: 'Trust child' }, memberships: [], tokens: {},
    } as context.CommandContext);
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockImplementation(async () => Response.json({
      tenantId: owner, targetTenantId: runtime, appKey, enrollmentId: 'enr-1',
      enrollment: { tenantId: owner, verticalKey: appKey, childTenantId: runtime, provisioningState: 'ready' },
    }));
    vi.spyOn(PlatformAPIClient.prototype, 'getPublishedObjectTypes').mockImplementation(async () => catalogPage([
      { ...baseTrust, id: 'def-trust', scope: 'tenant', tenant: runtime, updatedAt: '2026-12-01T00:00:00.000Z' },
      { ...baseReview, id: 'def-review', scope: 'tenant', tenant: runtime, updatedAt: '2026-12-02T00:00:00.000Z' },
    ]));
    const preview = vi.spyOn(PlatformAPIClient.prototype, 'previewAppObjectTypeManifest').mockResolvedValue(Response.json({
      mode: 'preview', tenantId: owner, targetTenantId: runtime, appKey, enrollmentId: 'enr-1',
      objectTypes: [{ id: 'def-review', slug: 'document-review', version: '2026-12-02T00:00:00.000Z', grantId: 'grant-review', changed: true }],
    }));
    const readManifest = vi.spyOn(PlatformAPIClient.prototype, 'getAppObjectTypeManifest').mockResolvedValue(Response.json({ objectTypes: [] }));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest').mockResolvedValue(Response.json({}));
    const publish = vi.spyOn(PlatformAPIClient.prototype, 'publishAppObjectTypes').mockResolvedValue(Response.json({
      tenantId: owner,
      results: [{ name: 'DocumentReview', status: 'updated' }],
      verification: { tenantId: runtime, requestedTypes: ['DocumentReview'], matchedTypes: ['DocumentReview'], missingTypes: [], driftedTypes: [], createdCount: 0, updatedCount: 1, failedCount: 0, converged: true },
      resourceApiSchemaSync: { status: 'synced' },
    }));
    vi.spyOn(PlatformAPIClient.prototype, 'getResourceStorageSchemaStatus').mockResolvedValue(Response.json({ objectTypeSlugs: ['document-review'] }));
    vi.spyOn(PlatformAPIClient.prototype, 'getSchema').mockResolvedValue(Response.json({ tenant_id: runtime, object_types: [changedReview] }));
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await typesCommand.parseAsync(['seed', '--tenant-key', appKey, '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(preview).toHaveBeenCalledExactlyOnceWith(appKey, [expect.objectContaining({ slug: 'document-review' })], runtime);
    expect(readManifest).toHaveBeenCalledExactlyOnceWith(appKey, runtime);
    expect(save).toHaveBeenCalledExactlyOnceWith(appKey, [expect.objectContaining({ slug: 'document-review' })], runtime);
    expect(publish).toHaveBeenCalledOnce();
    expect(result.error).toBeUndefined();
    expect(result.updated).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.unchangedObjectTypes).toEqual(['trust']);
    expect(result.verification?.converged).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  test('[3834-types-seed-unchanged-binding:AC-1] unchanged legacy-prefix siblings do not block publishing a new runtime-prefixed type without grants', async () => {
    const appKey = 'trust-administration-v2';
    const root = await mkdtemp(join(tmpdir(), 'eai-seed-3834-new-type-'));
    roots.push(root);
    await mkdir(join(root, 'src/eai.config'), { recursive: true });
    await writeFile(join(root, '.env.local'), `EAI_APP_KEY=${appKey}\nEAI_TENANT_ID=${runtime}\n`);
    const unchangedTrust = {
      name: 'Trust', slug: 'trust', displayName: 'Trust', status: 'published' as const,
      storageBackend: 'postgresql', storageMetadataStatus: 'ready' as const,
      storageBinding: { sql: { databaseAlias: 'tenant-postgres', tenantSchemaStrategy: 'per-tenant-database' as const, tableName: 't111111111111_trust_administration_tenant_resources_trust' } },
      properties: [{ name: 'title', type: 'text' as const, required: true }], linkTypes: [], actions: [],
    };
    const newAuditNote = {
      name: 'AuditNote', slug: 'audit-note', displayName: 'Audit Note', status: 'published' as const,
      storageBackend: 'postgresql', storageMetadataStatus: 'ready' as const,
      storageBinding: { sql: { databaseAlias: 'tenant-postgres', tenantSchemaStrategy: 'per-tenant-database' as const, tableName: 't111111111111_trust_administration_v2_audit_note' } },
      properties: [{ name: 'body', type: 'text' as const, required: false }], linkTypes: [], actions: [],
    };
    await writeFile(join(root, 'src/eai.config/object-types.ts'), 'export const objectTypes = ' + JSON.stringify({ [appKey]: [unchangedTrust, newAuditNote] }) + ';');
    vi.spyOn(context, 'resolveCommandContext').mockResolvedValue({
      root, publicApiUrl: 'https://test-api.example.com', tenantId: runtime,
      activeTenant: { id: runtime, slug: appKey, name: 'Trust child' }, memberships: [], tokens: {},
    } as context.CommandContext);
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(Response.json({
      tenantId: runtime, targetTenantId: runtime, appKey, enrollmentId: 'enr-new',
      enrollment: { tenantId: runtime, verticalKey: appKey, childTenantId: runtime, provisioningState: 'ready' },
    }));
    vi.spyOn(PlatformAPIClient.prototype, 'getPublishedObjectTypes').mockImplementation(async () => catalogPage([
      { ...unchangedTrust, id: 'def-trust', scope: 'tenant', tenant: runtime, updatedAt: '2026-12-01T00:00:00.000Z' },
    ]));
    const preview = vi.spyOn(PlatformAPIClient.prototype, 'previewAppObjectTypeManifest');
    const readManifest = vi.spyOn(PlatformAPIClient.prototype, 'getAppObjectTypeManifest').mockResolvedValue(Response.json({ objectTypes: [] }));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest').mockResolvedValue(Response.json({}));
    const publish = vi.spyOn(PlatformAPIClient.prototype, 'publishAppObjectTypes').mockResolvedValue(Response.json({
      tenantId: runtime,
      results: [{ name: 'AuditNote', status: 'created' }],
      verification: { tenantId: runtime, requestedTypes: ['AuditNote'], matchedTypes: ['AuditNote'], missingTypes: [], driftedTypes: [], createdCount: 1, updatedCount: 0, failedCount: 0, converged: true },
      resourceApiSchemaSync: { status: 'synced' },
    }));
    vi.spyOn(PlatformAPIClient.prototype, 'getResourceStorageSchemaStatus').mockResolvedValue(Response.json({ objectTypeSlugs: ['audit-note'] }));
    vi.spyOn(PlatformAPIClient.prototype, 'getSchema').mockResolvedValue(Response.json({ tenant_id: runtime, object_types: [newAuditNote] }));
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await typesCommand.parseAsync(['seed', '--tenant-key', appKey, '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(preview).not.toHaveBeenCalled();
    expect(readManifest).toHaveBeenCalledExactlyOnceWith(appKey, undefined);
    expect(save).toHaveBeenCalledExactlyOnceWith(appKey, [expect.objectContaining({ slug: 'audit-note' })], undefined);
    expect(publish).toHaveBeenCalledOnce();
    expect(result.error).toBeUndefined();
    expect(result.created).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.unchangedObjectTypes).toEqual(['trust']);
    expect(result.verification?.converged).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  test.each([
    ['added optional field', { properties: [{ name: 'title', type: 'text' as const, required: true }, { name: 'analysis', type: 'json' as const, required: false }] }],
    ['added select choice', { properties: [{ name: 'title', type: 'text' as const, required: true }, { name: 'stage', type: 'select' as const, required: false, options: [{ label: 'Open', value: 'open' }, { label: 'Closed', value: 'closed' }] }] }],
    ['changed sql index unique', { storageBinding: { sql: { databaseAlias: 'tenant-postgres', tenantSchemaStrategy: 'per-tenant-database' as const, tableName: 'template_my_app_records', indexes: [{ name: 'idx_title', fields: ['title'], unique: true }] } } }],
    ['changed status', { status: 'draft' as const }],
    ['changed appUserPermissions', { appUserPermissions: ['create' as const] }],
    ['changed description', { description: 'Updated description' }],
  ] as const)('[3834-types-seed-unchanged-binding:AC-1] %s on a legacy-prefix type is NOT skipped and fails closed without a grant', async (_label, patch) => {
    const root = await fixture('template_my_app_records', 'per-tenant-database');
    const [base] = (await loadObjectTypes(root))['my-app'];
    const remoteBase = {
      ...base,
      description: 'Original description',
      storageBinding: { sql: { ...base.storageBinding!.sql!, indexes: [{ name: 'idx_title', fields: ['title'], unique: false }] } },
      properties: [
        { name: 'title', type: 'text' as const, required: true },
        { name: 'stage', type: 'select' as const, required: false, options: [{ label: 'Open', value: 'open' }] },
      ],
    };
    const mutated = { ...remoteBase, ...patch };
    expect(isPublishedTypeUnchanged(mutated, { ...remoteBase, id: 'def-1', scope: 'tenant', tenant: runtime, updatedAt: 'rev-1' })).toBe(false);
    await writeFile(join(root, 'src/eai.config/object-types.ts'), 'export const objectTypes = ' + JSON.stringify({ 'my-app': [mutated] }) + ';');
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(Response.json({ ...enrollment(), enrollmentId: 'install' }));
    vi.mocked(PlatformAPIClient.prototype.getPublishedObjectTypes).mockImplementation(async () => catalogPage([
      { ...remoteBase, id: 'def-1', scope: 'tenant', tenant: runtime, updatedAt: 'rev-1' },
    ]));
    vi.spyOn(PlatformAPIClient.prototype, 'previewAppObjectTypeManifest').mockResolvedValue(Response.json({
      detail: { error: 'EAI_PUBLISHED_BINDING_REVIEW_REQUIRED', details: { objectTypes: [{ slug: 'record', reason: 'ownership_required' }] } },
    }, { status: 409 }));
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['seed', '--dry-run', '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(result.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(process.exitCode).toBe(1);
  });

  test.each([
    { scope: 'same-workspace', ownerId: runtime, format: 'json' },
    { scope: 'parent-owned', ownerId: owner, format: 'json' },
    { scope: 'same-workspace-text', ownerId: runtime, format: 'text' },
  ] as const)('[3834-types-seed-unchanged-binding:AC-2] 1 of 8 changed legacy-prefix types reports only the changed slug with actionable nextAction ($scope)', async ({ ownerId, format }) => {
    const appKey = 'trust-administration-v2';
    const root = await mkdtemp(join(tmpdir(), 'eai-seed-3834-ac2-'));
    roots.push(root);
    await mkdir(join(root, 'src/eai.config'), { recursive: true });
    await writeFile(
      join(root, '.env.local'),
      `EAI_APP_KEY=${appKey}\n${ownerId !== runtime ? `EAI_PARENT_TENANT_ID=${ownerId}\n` : ''}EAI_TENANT_ID=${runtime}\n`,
    );
    const unchangedSlugs = ['trust', 'party', 'trust-party-role', 'trust-document', 'trust-case', 'trust-asset', 'trust-deadline'];
    const unchangedNames = ['Trust', 'Party', 'TrustPartyRole', 'TrustDocument', 'TrustCase', 'TrustAsset', 'TrustDeadline'];
    const makeType = (name: string, slug: string, extraProperties: Record<string, unknown>[] = []) => ({
      name,
      slug,
      displayName: name,
      status: 'published' as const,
      storageBackend: 'postgresql',
      storageMetadataStatus: 'ready' as const,
      storageBinding: {
        sql: {
          databaseAlias: 'tenant-postgres',
          tenantSchemaStrategy: 'per-tenant-database' as const,
          tableName: `t111111111111_trust_administration_tenant_resources_${slug.replace(/-/g, '_')}`,
        },
      },
      properties: [{ name: 'title', type: 'text' as const, required: true }, ...extraProperties],
      linkTypes: [],
      actions: [],
    });
    const unchangedTypes = unchangedSlugs.map((slug, index) => makeType(unchangedNames[index], slug));
    const remoteReview = makeType('DocumentReview', 'document-review');
    const localReview = makeType('DocumentReview', 'document-review', [{ name: 'analysis', type: 'json', required: false }]);
    await writeFile(
      join(root, 'src/eai.config/object-types.ts'),
      'export const objectTypes = ' + JSON.stringify({ [appKey]: [...unchangedTypes, localReview] }) + ';',
    );
    vi.spyOn(context, 'resolveCommandContext').mockResolvedValue({
      root, publicApiUrl: 'https://test-api.example.com', tenantId: runtime,
      activeTenant: { id: runtime, slug: appKey, name: 'Trust child' }, memberships: [], tokens: {},
    } as context.CommandContext);
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(Response.json({
      tenantId: ownerId, targetTenantId: runtime, appKey, enrollmentId: 'enr-trust-42',
      enrollment: { tenantId: ownerId, verticalKey: appKey, childTenantId: runtime, provisioningState: 'ready' },
    }));
    vi.spyOn(PlatformAPIClient.prototype, 'getPublishedObjectTypes').mockImplementation(async () => catalogPage([
      ...unchangedTypes.map((type, index) => ({ ...type, id: `def-unchanged-${index}`, scope: 'tenant', tenant: runtime, updatedAt: '2026-12-01T00:00:00.000Z' })),
      { ...remoteReview, id: 'def-document-review', scope: 'tenant', tenant: runtime, updatedAt: '2026-12-05T10:00:00.000Z' },
    ]));
    const preview = vi.spyOn(PlatformAPIClient.prototype, 'previewAppObjectTypeManifest').mockResolvedValue(Response.json({
      detail: { error: 'EAI_PUBLISHED_BINDING_REVIEW_REQUIRED', details: { objectTypes: [{ slug: 'document-review', reason: 'ownership_required' }] } },
    }, { status: 409 }));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest');
    const publish = vi.spyOn(PlatformAPIClient.prototype, 'publishAppObjectTypes');
    const update = vi.spyOn(PlatformAPIClient.prototype, 'updateObjectType');
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});

    await typesCommand.parseAsync(['seed', '--tenant-key', appKey, '--format', format], { from: 'user' });
    expect(preview).toHaveBeenCalledExactlyOnceWith(appKey, [expect.objectContaining({ slug: 'document-review' })], runtime);
    expect(save).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);

    const expectedGrantPath = `eai publicapi put /v4/platform/tenants/${runtime}/apps/${appKey}/schema-permissions/def-document-review --tenant-id ${runtime}`;
    const expectedSourceTenant = ownerId !== runtime ? ownerId : '<parent-tenant-id>';
    const expectedPreviewCmd = `eai types seed --dry-run --tenant-key ${appKey} --tenant-id ${runtime}${ownerId !== runtime ? ` --app-tenant-id ${ownerId}` : ''} --format json`;

    if (format === 'json') {
      const result = JSON.parse(String(stdout.mock.calls.at(-1)?.[0])).tenants[0];
      expect(result.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
      expect(result.error).toContain('(document-review)');
      expect(result.error).toContain('ownership');
      expect(result.error).not.toContain('eai app provision');
      const nextActionWithoutAppContext = String(result.nextAction)
        .replaceAll(appKey, '')
        .replaceAll('enr-trust-42', '');
      for (const sibling of unchangedSlugs) {
        expect(result.error).not.toContain(sibling);
        expect(nextActionWithoutAppContext).not.toContain(sibling);
      }
      expect(result.nextAction).toContain('permission for document-review with:');
      expect(result.nextAction).toContain(expectedGrantPath);
      expect(result.nextAction).toContain(`"ownerTenantId":"${ownerId}"`);
      expect(result.nextAction).toContain('"enrollmentId":"enr-trust-42"');
      expect(result.nextAction).toContain(`"sourceTenantId":"${expectedSourceTenant}"`);
      expect(result.nextAction).toContain('"sourceTypeId":"<parent-object-type-id>"');
      expect(result.nextAction).toContain('"version":"2026-12-05T10:00:00.000Z"');
      expect(result.nextAction).toContain('"basis":"workspace-admin"');
      expect(result.nextAction).toContain(expectedPreviewCmd);
      expect(result.nextAction).not.toContain('eai app provision');
    } else {
      const errorText = consoleError.mock.calls.flat().join('\n');
      const infoText = consoleLog.mock.calls.flat().join('\n');
      const infoWithoutAppContext = infoText
        .replaceAll(appKey, '')
        .replaceAll('enr-trust-42', '');
      expect(errorText).toContain('(document-review)');
      for (const sibling of unchangedSlugs) {
        expect(errorText).not.toContain(sibling);
        expect(infoWithoutAppContext).not.toContain(sibling);
      }
      expect(infoText).toContain('Next action:');
      expect(infoText).toContain(expectedGrantPath);
      expect(infoText).toContain(expectedPreviewCmd);
    }
  });

  test('[3834-types-seed-unchanged-binding:AC-2] backend 409 missingOwnershipEvidence populates definitionId in nextAction', async () => {
    await fixture('t111111111111_my_app_records', 'per-tenant-database');
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockImplementation(async () =>
      Response.json({ ...enrollment(), enrollmentId: 'enr-409' }),
    );
    vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest').mockResolvedValue(Response.json({
      detail: {
        error: 'EAI_PUBLISHED_BINDING_REVIEW_REQUIRED',
        details: {
          objectTypes: [{ slug: 'record', reason: 'ownership_required' }],
          missingOwnershipEvidence: {
            appKey: 'my-app',
            runtimeTenantId: runtime,
            publishedDefinitionIds: { record: 'child-def-789' },
          },
        },
      },
    }, { status: 409 }));
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['seed', '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(result.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(result.nextAction).toContain(`/v4/platform/tenants/${runtime}/apps/my-app/schema-permissions/child-def-789`);
    expect(result.nextAction).toContain('"enrollmentId":"enr-409"');
    expect(result.nextAction).toContain(`eai types seed --dry-run --tenant-key my-app --tenant-id ${runtime} --app-tenant-id ${owner} --format json`);
    expect(process.exitCode).toBe(1);
  });

  test('[3834-types-seed-unchanged-binding:AC-2] binding-changed conflict guides restoring published storageBinding instead of schema-permissions', async () => {
    const root = await fixture('t111111111111_my_app_replacement', 'per-tenant-database');
    const [current] = (await loadObjectTypes(root))['my-app'];
    const sql = { ...current.storageBinding!.sql!, tableName: 't111111111111_my_app_original' };
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(Response.json({ ...enrollment(), enrollmentId: 'install' }));
    vi.mocked(PlatformAPIClient.prototype.getPublishedObjectTypes).mockImplementation(async () => catalogPage([
      { ...current, id: 'dedicated-copy', scope: 'tenant', tenant: runtime, updatedAt: 'rev-1', storageBinding: { sql } },
    ]));
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['seed', '--dry-run', '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(result.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(result.nextAction).toContain(`eai types pull --tenant-id ${runtime}`);
    expect(result.nextAction).toContain(`eai resources storage status --tenant-id ${runtime} --format json`);
    expect(result.nextAction).toContain('restore the published storageBinding');
    expect(result.nextAction).not.toContain('schema-permissions');
    expect(result.nextAction).not.toContain('eai app provision');
  });

  test('[3834-types-seed-unchanged-binding:AC-1] fail-closed schema comparison catches reorders, unknown keys, partial secondary bindings, and top-level indexes', () => {
    const base = {
      name: 'Record',
      slug: 'record',
      displayName: 'Record',
      status: 'published' as const,
      storageBackend: 'postgresql',
      storageMetadataStatus: 'ready' as const,
      storageBinding: {
        sql: {
          databaseAlias: 'tenant-postgres',
          tenantSchemaStrategy: 'per-tenant-database' as const,
          tableName: 'template_my_app_records',
          indexes: [{ name: 'idx_title', fields: ['title'], unique: false }],
        },
      },
      properties: [
        { name: 'title', type: 'text' as const, required: true },
        { name: 'stage', type: 'select' as const, required: false, options: [{ label: 'Open', value: 'open' }] },
      ],
      linkTypes: [
        { name: 'owner', targetObjectType: 'party', cardinality: 'many-to-one' as const, cascadeDelete: false },
        { name: 'parent', targetObjectType: 'trust', cardinality: 'many-to-one' as const, cascadeDelete: false },
      ],
      actions: [
        {
          name: 'approve',
          displayName: 'Approve',
          requiredRole: 'tenant-admin' as const,
          validationRules: { requiredFields: ['title', 'stage'], requiredStatus: 'open' as const },
          sideEffects: [{ type: 'set_field' as const, field: 'stage', value: 'approved' }],
        },
        {
          name: 'archive',
          displayName: 'Archive',
          requiredRole: 'tenant-admin' as const,
          validationRules: {},
          sideEffects: [],
        },
      ],
    };
    const remoteBase: Record<string, unknown> = {
      ...base,
      id: 'def-1',
      scope: 'tenant',
      tenant: runtime,
      updatedAt: 'rev-1',
      properties: base.properties.map((field, index) => ({
        ...field,
        id: `prop-${index}`,
        indexed: false,
        defaultValue: null,
        description: null,
        targetObjectType: null,
        options: field.options ? field.options.map((opt, optIdx) => ({ ...opt, id: `opt-${optIdx}` })) : [],
      })),
      linkTypes: base.linkTypes.map((link, index) => ({ ...link, id: `link-${index}` })),
      actions: base.actions.map((action, index) => ({ ...action, id: `act-${index}` })),
      storageBinding: {
        sql: {
          ...base.storageBinding.sql,
          schemaName: null,
          indexes: [{ id: 'idx-row-1', name: 'idx_title', fields: ['title'], unique: false }],
        },
        documentdb: { databaseAlias: null, databaseName: null, collectionName: null, partitionKey: 'tenantId', indexes: [] },
        blob: { storageAccountAlias: null, containerName: null, blobPrefix: null, metadataSchema: null },
        search: { searchServiceAlias: null, indexName: 'aicore-chunks-002', sourceObjectTypes: null, fieldMappings: null },
      },
      indexes: [],
    };

    expect(isPublishedTypeUnchanged(base, remoteBase)).toBe(true);

    // Reordered properties, linkTypes, actions
    expect(isPublishedTypeUnchanged({ ...base, properties: [base.properties[1], base.properties[0]] }, remoteBase)).toBe(false);
    expect(isPublishedTypeUnchanged({ ...base, linkTypes: [base.linkTypes[1], base.linkTypes[0]] }, remoteBase)).toBe(false);
    expect(isPublishedTypeUnchanged({ ...base, actions: [base.actions[1], base.actions[0]] }, remoteBase)).toBe(false);

    // Action label, unknown action key, unknown validationRules/sideEffects/option keys
    expect(isPublishedTypeUnchanged(
      { ...base, actions: [{ ...base.actions[0], label: 'Approve Now' } as unknown as (typeof base.actions)[number], base.actions[1]] },
      remoteBase,
    )).toBe(false);
    expect(isPublishedTypeUnchanged(
      { ...base, actions: [{ ...base.actions[0], confirmationMessage: 'Confirm?' } as unknown as (typeof base.actions)[number], base.actions[1]] },
      remoteBase,
    )).toBe(false);
    expect(isPublishedTypeUnchanged(
      { ...base, actions: [{ ...base.actions[0], validationRules: { ...base.actions[0].validationRules, custom: { expr: 'title != ""' } } } as unknown as (typeof base.actions)[number], base.actions[1]] },
      remoteBase,
    )).toBe(false);
    expect(isPublishedTypeUnchanged(
      { ...base, actions: [{ ...base.actions[0], validationRules: { requiredFields: ['stage', 'title'], requiredStatus: 'open' } }, base.actions[1]] },
      remoteBase,
    )).toBe(false);
    expect(isPublishedTypeUnchanged(
      { ...base, actions: [{ ...base.actions[0], validationRules: { requiredFields: ['title', 'stage'], requiredStatus: ['open'] } }, base.actions[1]] },
      remoteBase,
    )).toBe(false);
    expect(isPublishedTypeUnchanged(
      { ...base, actions: [{ ...base.actions[0], sideEffects: [{ ...base.actions[0].sideEffects[0], when: 'always' } as unknown as (typeof base.actions)[number]['sideEffects'][number]] }, base.actions[1]] },
      remoteBase,
    )).toBe(false);
    expect(isPublishedTypeUnchanged(
      { ...base, properties: [base.properties[0], { ...base.properties[1], options: [{ label: 'Open', value: 'open', badge: 'green' } as unknown as { label: string; value: string }] }] },
      remoteBase,
    )).toBe(false);

    // sql.tenantIdField change and partial secondary storageBinding.blob addition
    expect(isPublishedTypeUnchanged(
      { ...base, storageBinding: { sql: { ...base.storageBinding.sql, tenantIdField: 'tenant_id' } as unknown as typeof base.storageBinding.sql } },
      remoteBase,
    )).toBe(false);
    expect(isPublishedTypeUnchanged(
      { ...base, storageBinding: { ...base.storageBinding, blob: { storageAccountAlias: 'tenant-blob' } as unknown as { storageAccountAlias: string; containerName: string } } },
      remoteBase,
    )).toBe(false);

    // Top-level indexes removal & addition
    const remoteWithTopIndexes = {
      ...remoteBase,
      indexes: [{ id: 'top-idx-1', fields: ['title'], unique: false }],
    };
    expect(isPublishedTypeUnchanged(base, remoteWithTopIndexes)).toBe(false);
    expect(isPublishedTypeUnchanged(
      { ...base, indexes: [{ fields: ['title'] }] } as unknown as typeof base,
      remoteWithTopIndexes,
    )).toBe(true);
    expect(isPublishedTypeUnchanged(
      { ...base, indexes: [{ fields: ['title'], unique: true }] } as unknown as typeof base,
      remoteWithTopIndexes,
    )).toBe(false);
  });

  test('[3834-types-seed-unchanged-binding:AC-1] unchanged legacy-prefix type declaring authorization matches Payload-hydrated remote row and fails closed on drift', async () => {
    const appKey = 'trust-administration-v2';
    const root = await mkdtemp(join(tmpdir(), 'eai-seed-3834-authz-'));
    roots.push(root);
    await mkdir(join(root, 'src/eai.config'), { recursive: true });
    await writeFile(join(root, '.env.local'), `EAI_APP_KEY=${appKey}\nEAI_TENANT_ID=${runtime}\n`);
    const localType = {
      name: 'Trust',
      slug: 'trust',
      displayName: 'Trust',
      status: 'published' as const,
      storageBackend: 'postgresql',
      storageMetadataStatus: 'ready' as const,
      storageBinding: {
        sql: {
          databaseAlias: 'tenant-postgres',
          tenantSchemaStrategy: 'per-tenant-database' as const,
          tableName: 't111111111111_trust_administration_tenant_resources_trust',
        },
      },
      authorization: { privacyClass: 'owner_private' },
      properties: [{ name: 'title', type: 'text' as const, required: true }],
      linkTypes: [],
      actions: [],
    };
    const remoteHydrated = {
      ...localType,
      id: 'def-trust',
      scope: 'tenant',
      tenant: runtime,
      updatedAt: '2026-12-01T00:00:00.000Z',
      authorization: {
        privacyClass: 'owner_private',
        organizationWideDefault: null,
        spiceDbResourceType: null,
        permissionMap: null,
        filePermissionMap: null,
        linkPermissionMap: null,
      },
    };
    expect(isPublishedTypeUnchanged(localType as unknown as Parameters<typeof isPublishedTypeUnchanged>[0], remoteHydrated)).toBe(true);
    expect(isPublishedTypeUnchanged(
      localType as unknown as Parameters<typeof isPublishedTypeUnchanged>[0],
      { ...remoteHydrated, authorization: { ...remoteHydrated.authorization, organizationWideDefault: 'private' } },
    )).toBe(false);
    expect(isPublishedTypeUnchanged(
      localType as unknown as Parameters<typeof isPublishedTypeUnchanged>[0],
      { ...remoteHydrated, authorization: { ...remoteHydrated.authorization, privacyClass: 'shared_private' } },
    )).toBe(false);

    await writeFile(join(root, 'src/eai.config/object-types.ts'), 'export const objectTypes = ' + JSON.stringify({ [appKey]: [localType] }) + ';');
    vi.spyOn(context, 'resolveCommandContext').mockResolvedValue({
      root, publicApiUrl: 'https://test-api.example.com', tenantId: runtime,
      activeTenant: { id: runtime, slug: appKey, name: 'Trust child' }, memberships: [], tokens: {},
    } as context.CommandContext);
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(Response.json({
      tenantId: runtime, targetTenantId: runtime, appKey, enrollmentId: 'enr-authz',
      enrollment: { tenantId: runtime, verticalKey: appKey, childTenantId: runtime, provisioningState: 'ready' },
    }));
    vi.spyOn(PlatformAPIClient.prototype, 'getPublishedObjectTypes').mockImplementation(async () => catalogPage([remoteHydrated]));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await typesCommand.parseAsync(['seed', '--tenant-key', appKey, '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(result.error).toBeUndefined();
    expect(result.skipped).toBe(1);
    expect(result.unchangedObjectTypes).toEqual(['trust']);
    expect(save).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
  });

  test.each([
    ['contains skipped slug', Response.json({ tenantId: runtime, appKey: 'trust-administration-v2', objectTypes: [{ name: 'Trust', slug: 'trust' }] }), false],
    ['contains skipped legacy name-only entry', Response.json({ tenantId: runtime, appKey: 'trust-administration-v2', objectTypes: [{ name: 'Trust' }] }), false],
    ['manifest read returns HTTP 500', new Response('boom', { status: 500 }), false],
    ['manifest read returns non-array objectTypes', Response.json({ objectTypes: null }), false],
    ['manifest only contains non-skipped entry', Response.json({ tenantId: runtime, appKey: 'trust-administration-v2', objectTypes: [{ name: 'AuditNote', slug: 'audit-note' }] }), true],
  ] as const)('[3834-types-seed-unchanged-binding:AC-1] mixed partial manifest guard prevents silent truncation (%s)', async (_label, manifestResponse, shouldSucceed) => {
    const appKey = 'trust-administration-v2';
    const root = await mkdtemp(join(tmpdir(), 'eai-seed-3834-manifest-guard-'));
    roots.push(root);
    await mkdir(join(root, 'src/eai.config'), { recursive: true });
    await writeFile(join(root, '.env.local'), `EAI_APP_KEY=${appKey}\nEAI_TENANT_ID=${runtime}\n`);
    const unchangedTrust = {
      name: 'Trust', slug: 'trust', displayName: 'Trust', status: 'published' as const,
      storageBackend: 'postgresql', storageMetadataStatus: 'ready' as const,
      storageBinding: { sql: { databaseAlias: 'tenant-postgres', tenantSchemaStrategy: 'per-tenant-database' as const, tableName: 't111111111111_trust_administration_tenant_resources_trust' } },
      properties: [{ name: 'title', type: 'text' as const, required: true }], linkTypes: [], actions: [],
    };
    const newAuditNote = {
      name: 'AuditNote', slug: 'audit-note', displayName: 'Audit Note', status: 'published' as const,
      storageBackend: 'postgresql', storageMetadataStatus: 'ready' as const,
      storageBinding: { sql: { databaseAlias: 'tenant-postgres', tenantSchemaStrategy: 'per-tenant-database' as const, tableName: 't111111111111_trust_administration_v2_audit_note' } },
      properties: [{ name: 'body', type: 'text' as const, required: false }], linkTypes: [], actions: [],
    };
    await writeFile(join(root, 'src/eai.config/object-types.ts'), 'export const objectTypes = ' + JSON.stringify({ [appKey]: [unchangedTrust, newAuditNote] }) + ';');
    vi.spyOn(context, 'resolveCommandContext').mockResolvedValue({
      root, publicApiUrl: 'https://test-api.example.com', tenantId: runtime,
      activeTenant: { id: runtime, slug: appKey, name: 'Trust child' }, memberships: [], tokens: {},
    } as context.CommandContext);
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(Response.json({
      tenantId: runtime, targetTenantId: runtime, appKey, enrollmentId: 'enr-guard',
      enrollment: { tenantId: runtime, verticalKey: appKey, childTenantId: runtime, provisioningState: 'ready' },
    }));
    vi.spyOn(PlatformAPIClient.prototype, 'getPublishedObjectTypes').mockImplementation(async () => catalogPage([
      { ...unchangedTrust, id: 'def-trust', scope: 'tenant', tenant: runtime, updatedAt: '2026-12-01T00:00:00.000Z' },
    ]));
    const readManifest = vi.spyOn(PlatformAPIClient.prototype, 'getAppObjectTypeManifest').mockResolvedValue(manifestResponse);
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest').mockResolvedValue(Response.json({}));
    const publish = vi.spyOn(PlatformAPIClient.prototype, 'publishAppObjectTypes').mockResolvedValue(Response.json({
      tenantId: runtime,
      results: [{ name: 'AuditNote', status: 'created' }],
      verification: { tenantId: runtime, requestedTypes: ['AuditNote'], matchedTypes: ['AuditNote'], missingTypes: [], driftedTypes: [], createdCount: 1, updatedCount: 0, failedCount: 0, converged: true },
      resourceApiSchemaSync: { status: 'synced' },
    }));
    vi.spyOn(PlatformAPIClient.prototype, 'getResourceStorageSchemaStatus').mockResolvedValue(Response.json({ objectTypeSlugs: ['audit-note'] }));
    vi.spyOn(PlatformAPIClient.prototype, 'getSchema').mockResolvedValue(Response.json({ tenant_id: runtime, object_types: [newAuditNote] }));
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await typesCommand.parseAsync(['seed', '--tenant-key', appKey, '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(readManifest).toHaveBeenCalledExactlyOnceWith(appKey, undefined);
    if (shouldSucceed) {
      expect(result.error).toBeUndefined();
      expect(save).toHaveBeenCalledExactlyOnceWith(appKey, [expect.objectContaining({ slug: 'audit-note' })], undefined);
      expect(publish).toHaveBeenCalledOnce();
      expect(process.exitCode ?? 0).toBe(0);
    } else {
      expect(result.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
      expect(result.error).toContain('trust');
      expect(result.nextAction).toContain(`eai types pull --tenant-id ${runtime}`);
      expect(result.nextAction).toContain(`eai resources storage status --tenant-id ${runtime} --format json`);
      expect(result.nextAction).not.toContain('schema-permissions');
      expect(save).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    }
  });

  test.each(['ambiguous_definition', 'revision_or_enrollment_required'] as const)('[3834-types-seed-unchanged-binding:AC-2] %s maps to review-required nextAction without schema-permissions', async reason => {
    await fixture('t111111111111_my_app_records', 'per-tenant-database');
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockImplementation(async () =>
      Response.json({ ...enrollment(), enrollmentId: 'enr-review' }),
    );
    vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest').mockResolvedValue(Response.json({
      detail: {
        error: 'EAI_PUBLISHED_BINDING_REVIEW_REQUIRED',
        details: { objectTypes: [{ slug: 'record', reason }] },
      },
    }, { status: 409 }));
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await typesCommand.parseAsync(['seed', '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(result.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(result.nextAction).toContain('record');
    expect(result.nextAction).toContain(`eai types pull --tenant-id ${runtime}`);
    expect(result.nextAction).toContain(`eai resources storage status --tenant-id ${runtime} --format json`);
    expect(result.nextAction).toContain(`eai types seed --dry-run --tenant-key my-app --tenant-id ${runtime} --app-tenant-id ${owner} --format json`);
    expect(result.nextAction).not.toContain('schema-permissions');
    expect(process.exitCode).toBe(1);
  });

  test('[3834-types-seed-unchanged-binding:AC-2] catalog review-required conflict emits inspection guidance without schema-permissions', async () => {
    const root = await fixture('t111111111111_my_app_records', 'per-tenant-database');
    const [current] = (await loadObjectTypes(root))['my-app'];
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockResolvedValue(Response.json({ ...enrollment(), enrollmentId: 'install' }));
    vi.mocked(PlatformAPIClient.prototype.getPublishedObjectTypes).mockImplementation(async () => catalogPage([
      { ...current, id: 'copy-1', scope: 'tenant', tenant: runtime },
    ]));
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await typesCommand.parseAsync(['seed', '--dry-run', '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(result.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(result.nextAction).toContain(`eai types pull --tenant-id ${runtime}`);
    expect(result.nextAction).toContain(`eai resources storage status --tenant-id ${runtime} --format json`);
    expect(result.nextAction).not.toContain('schema-permissions');
    expect(process.exitCode).toBe(1);
  });

  test('[3834-types-seed-unchanged-binding:AC-2] mixed binding_changed and ownership_required response separates binding restoration from schema-permissions guidance', async () => {
    await fixture('t111111111111_my_app_records', 'per-tenant-database');
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockImplementation(async () =>
      Response.json({ ...enrollment(), enrollmentId: 'enr-mixed' }),
    );
    vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest').mockResolvedValue(Response.json({
      detail: {
        error: 'EAI_PUBLISHED_BINDING_REVIEW_REQUIRED',
        details: {
          objectTypes: [
            { slug: 'trust', reason: 'binding_changed' },
            { slug: 'document-review', reason: 'ownership_required' },
          ],
          missingOwnershipEvidence: {
            publishedDefinitionIds: { 'document-review': 'def-doc-review-1' },
          },
        },
      },
    }, { status: 409 }));
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await typesCommand.parseAsync(['seed', '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(result.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(result.nextAction).toContain('For trust (binding changed):');
    expect(result.nextAction).toContain('restore the published storageBinding');
    expect(result.nextAction).toContain('For document-review (schema-update permission required):');
    expect(result.nextAction).toContain(`/v4/platform/tenants/${runtime}/apps/my-app/schema-permissions/def-doc-review-1`);
    expect(result.nextAction).toContain('permission for document-review with:');
    expect(result.nextAction).toContain(`eai types seed --dry-run --tenant-key my-app --tenant-id ${runtime} --app-tenant-id ${owner} --format json`);
    expect(process.exitCode).toBe(1);
  });

  test('[3834-types-seed-unchanged-binding:AC-2] sanitizes unsafe definitionId, tenantKey, and server-returned slugs in nextAction', async () => {
    const unsafeTenantKey = 'bad; rm -rf /';
    const root = await mkdtemp(join(tmpdir(), 'eai-seed-3834-sanitize-'));
    roots.push(root);
    await mkdir(join(root, 'src/eai.config'), { recursive: true });
    await writeFile(join(root, '.env.local'), `EAI_APP_KEY=my-app\nEAI_PARENT_TENANT_ID=${owner}\nEAI_TENANT_ID=${runtime}\n`);
    await writeFile(
      join(root, 'src/eai.config/object-types.ts'),
      'export const objectTypes = ' + JSON.stringify({
        [unsafeTenantKey]: [{
          name: 'Record',
          slug: 'record',
          displayName: 'Record',
          properties: [],
          linkTypes: [],
          actions: [],
          status: 'published',
          storageBackend: 'postgresql',
          storageMetadataStatus: 'ready',
          storageBinding: { sql: { databaseAlias: 'tenant-postgres', tenantSchemaStrategy: 'per-tenant-database', tableName: 't111111111111_my_app_records' } },
        }],
      }) + ';',
    );
    vi.spyOn(context, 'resolveCommandContext').mockResolvedValue({
      root, publicApiUrl: 'https://test-api.example.com', tenantId: runtime,
      activeTenant: { id: runtime, slug: 'my-app', name: 'My app' }, memberships: [], tokens: {},
    } as context.CommandContext);
    vi.spyOn(PlatformAPIClient.prototype, 'getPublishedObjectTypes').mockImplementation(async () => catalogPage());
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockImplementation(async () =>
      Response.json({ ...enrollment(), enrollmentId: '--bad-flag' }),
    );
    vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest').mockResolvedValue(Response.json({
      detail: {
        error: 'EAI_PUBLISHED_BINDING_REVIEW_REQUIRED',
        details: {
          objectTypes: [
            { slug: 'record', reason: 'ownership_required' },
            { slug: '../etc/passwd', reason: 'ownership_required' },
            { slug: 'bad; rm -rf /', reason: 'ownership_required' },
          ],
          missingOwnershipEvidence: {
            publishedDefinitionIds: { record: '..' },
          },
        },
      },
    }, { status: 409 }));
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await typesCommand.parseAsync(['seed', '--tenant-key', unsafeTenantKey, '--format', 'json'], { from: 'user' });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(result.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(result.error).toContain('(record)');
    expect(result.error).not.toContain('../etc/passwd');
    expect(result.error).not.toContain('rm -rf');
    expect(result.nextAction).toContain(`/v4/platform/tenants/${runtime}/apps/my-app/schema-permissions/<definition-id>`);
    expect(result.nextAction).toContain('"enrollmentId":"<enrollment-id>"');
    expect(result.nextAction).toContain(`eai types seed --dry-run --tenant-key <tenant-key> --tenant-id ${runtime} --app-tenant-id ${owner} --format json`);
    expect(result.nextAction).not.toContain('..');
    expect(result.nextAction).not.toContain('--bad-flag');
    expect(result.nextAction).not.toContain('rm -rf');
    expect(result.nextAction).not.toContain('../etc/passwd');
    expect(process.exitCode).toBe(1);
  });

  test('[3834-types-seed-unchanged-binding:AC-1] unchanged per-tenant-schema legacy-prefix types with legacy relationships skip cleanly while changed sibling fails closed', async () => {
    const appKey = 'trust-administration-v2';
    const root = await mkdtemp(join(tmpdir(), 'eai-seed-3834-schema-legacy-'));
    roots.push(root);
    await mkdir(join(root, 'src/eai.config'), { recursive: true });
    await writeFile(join(root, '.env.local'), `EAI_APP_KEY=${appKey}\nEAI_TENANT_ID=${runtime}\n`);
    const baseStorage = {
      storageBackend: 'postgresql',
      storageMetadataStatus: 'ready' as const,
      storageBinding: {
        sql: {
          databaseAlias: 'tenant-postgres',
          tenantSchemaStrategy: 'per-tenant-schema' as const,
          tableName: 't111111111111_trust_administration_tenant_resources',
        },
      },
    };
    const trustType = {
      name: 'Trust',
      slug: 'trust',
      displayName: 'Trust',
      status: 'published' as const,
      ...baseStorage,
      properties: [
        { name: 'trustName', type: 'text' as const, required: true },
        { name: 'decidedBy', type: 'relationship' as const, required: false, indexed: true },
      ],
      linkTypes: [],
      actions: [],
    };
    const reviewType = {
      name: 'DocumentReview',
      slug: 'document-review',
      displayName: 'Document Review',
      status: 'published' as const,
      ...baseStorage,
      properties: [
        { name: 'trust', type: 'relationship' as const, required: true, indexed: true },
      ],
      linkTypes: [],
      actions: [],
    };
    const remoteRows = [
      { ...trustType, id: 'def-trust', scope: 'tenant', tenant: runtime, updatedAt: '2026-12-01T00:00:00.000Z' },
      { ...reviewType, id: 'def-review', scope: 'tenant', tenant: runtime, updatedAt: '2026-12-01T00:00:00.000Z' },
    ];
    await writeFile(
      join(root, 'src/eai.config/object-types.ts'),
      'export const objectTypes = ' + JSON.stringify({ [appKey]: [trustType, reviewType] }) + ';',
    );
    vi.spyOn(context, 'resolveCommandContext').mockResolvedValue({
      root, publicApiUrl: 'https://test-api.example.com', tenantId: runtime,
      activeTenant: { id: runtime, slug: appKey, name: 'Trust child' }, memberships: [], tokens: {},
    } as context.CommandContext);
    vi.spyOn(PlatformAPIClient.prototype, 'getBoundAppProvisioningJobs').mockImplementation(async () => Response.json({
      tenantId: runtime, targetTenantId: runtime, appKey, enrollmentId: 'enr-trust',
      enrollment: { tenantId: runtime, verticalKey: appKey, childTenantId: runtime, provisioningState: 'ready' },
    }));
    vi.spyOn(PlatformAPIClient.prototype, 'getPublishedObjectTypes').mockImplementation(async () => catalogPage(remoteRows));
    const ownership = vi.spyOn(PlatformAPIClient.prototype, 'getAppDeletionPlan').mockImplementation(async () => new Response(null, { status: 404 }));
    const save = vi.spyOn(PlatformAPIClient.prototype, 'saveAppObjectTypeManifest');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    // 1. All unchanged: dry-run & seed succeed cleanly without invoking ownership/write endpoints.
    await typesCommand.parseAsync(['seed', '--dry-run', '--tenant-key', appKey, '--format', 'json'], { from: 'user' });
    const dryRun = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(dryRun.error).toBeUndefined();
    expect(dryRun.failed).toBe(0);
    expect(dryRun.skipped).toBe(2);
    expect([...dryRun.unchangedObjectTypes].sort()).toEqual(['document-review', 'trust']);
    expect(dryRun.requestedObjectTypes).toEqual([]);
    expect(ownership).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);

    // 2. One changed type: unchanged sibling is skipped; only changed type hits fail-closed review.
    const changedReview = {
      ...reviewType,
      properties: [...reviewType.properties, { name: 'analysis', type: 'json' as const, required: false }],
    };
    await writeFile(
      join(root, 'src/eai.config/object-types.ts'),
      'export const objectTypes = ' + JSON.stringify({ [appKey]: [trustType, changedReview] }) + ';',
    );
    await typesCommand.parseAsync(['seed', '--dry-run', '--tenant-key', appKey, '--format', 'json'], { from: 'user' });
    const partial = JSON.parse(String(output.mock.calls.at(-1)?.[0])).tenants[0];
    expect(partial.errorCode).toBe('EAI_PUBLISHED_BINDING_REVIEW_REQUIRED');
    expect(partial.error).toContain('document-review');
    expect(partial.error).not.toContain('(trust');
    expect(partial.error).not.toContain('trust,');
    expect(ownership).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});
