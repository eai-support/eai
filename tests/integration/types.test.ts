/**
 * Tenant resolution tests for eai types.
 */

import { mkdir, readFile, readdir, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, test, vi } from 'vitest';
const exportFilesystem = vi.hoisted(() => ({ missingPosixFlags: false, windowsModes: false, onPublish: undefined as ((target: string) => Promise<void>) | undefined }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, constants: new Proxy({ ...actual.constants }, {
    get(target, key: keyof typeof actual.constants) {
      if (exportFilesystem.missingPosixFlags && (key === 'O_NOFOLLOW' || key === 'O_NONBLOCK')) return 0;
      return target[key];
    },
  }) };
});
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const windowsMode = (status: import('node:fs').Stats): import('node:fs').Stats => {
    if (exportFilesystem.windowsModes && status.isFile()) status.mode = (status.mode & ~0o777) | 0o666;
    return status;
  };
  return { ...actual,
    rename: async (source: import('node:fs').PathLike, target: import('node:fs').PathLike) => {
      await actual.rename(source, target);
      if (basename(String(source)).startsWith('.eai-types-pull-')) {
        const hook = exportFilesystem.onPublish;
        exportFilesystem.onPublish = undefined;
        await hook?.(String(target));
      }
    },
    lstat: async (path: import('node:fs').PathLike) => windowsMode(await actual.lstat(path)),
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const stat = handle.stat.bind(handle);
      handle.stat = (async () => windowsMode(await stat())) as typeof handle.stat;
      return handle;
    },
  };
});

import * as commandContext from '../../src/lib/context.js';
import { buildPayloadEqualsParams, PlatformAPIClient } from '../../src/lib/api.js';
import {
  canonicalizeObjectTypeRelationshipTargets,
  loadObjectTypes,
  validateObjectTypeDefinitions,
  type ObjectTypeDefinition,
  type ObjectTypeProperty,
} from '../../src/lib/config.js';
import { validateObjectTypeDefaultValues } from '../../src/lib/object-type-defaults.js';
import { objectTypeExportOpenFlags } from '../../src/lib/object-type-export-filesystem.js';
import {
  appOwnedSqlTablePrefix,
  appObjectTypePublishFallbackReason,
  buildTypeSeedDryRunResult,
  collectTypeDefaultValueValidationIssues,
  collectTypeStorageValidationIssues,
  describeFailedPlatformResponse,
  diffObjectTypesForTenant,
  findMatchingRemoteTypes,
  resolveDefaultTenantKey,
  resolveTenantIdForKey,
  resolveTypesPullOutputPath,
  pullObjectTypesToFile,
  generatePulledTypesTypeScript,
  typesCommand,
  shouldFailTypeSeedRun,
  publishAppObjectTypesForRuntime,
  summarizeAppObjectTypePublish,
  summarizeResourceApiSchemaSync,
  toAppManifestObjectTypes,
  trySeedViaAppManifestPublish,
  validateObjectTypeAppOwnedStorageMetadata,
  validateObjectTypeAppUserPermissions,
  validateObjectTypeStorageMetadata,
  verifyTypeSeedConvergence,
  verifyTypeSeedConvergenceWithRetry,
  waitForResourceApiSchemaVisibility,
} from '../../src/commands/types.js';
import { createTestEnvironment } from '../helpers/test-env.js';

describe('resolveTenantIdForKey', () => {
  test('uses the explicit CLI tenant override when present', () => {
    const resolution = resolveTenantIdForKey(
      'council',
      'tenant-council-id',
    );

    expect(resolution).toEqual({
      tenantId: 'tenant-council-id',
      source: 'option',
    });
  });

  test('uses the active tenant when no explicit override is provided', () => {
    const resolution = resolveTenantIdForKey(
      'template',
      undefined,
      'active-tenant-id',
    );

    expect(resolution).toEqual({
      tenantId: 'active-tenant-id',
      source: 'active:tenant',
    });
  });

  test('returns unresolved details when no active tenant or override exists', () => {
    const resolution = resolveTenantIdForKey('council');

    expect(resolution).toEqual({
      source: 'unresolved',
    });
  });
});

describe('resolveDefaultTenantKey', () => {
  test('prefers the only configured key', () => {
    expect(resolveDefaultTenantKey({
      council: [],
    })).toBe('council');
  });

  test('prefers an exact match on the active tenant slug', () => {
    expect(resolveDefaultTenantKey({
      council: [],
      template: [],
    }, 'council')).toBe('council');
  });

  test('falls back to template before default when multiple keys exist', () => {
    expect(resolveDefaultTenantKey({
      council: [],
      template: [],
      default: [],
    })).toBe('template');
  });
});

describe('resolveTypesPullOutputPath', () => {
  test('preserves absolute output paths and roots relative paths', async () => {
    const absolute = join('/tmp', 'eai-object-types.generated.ts');

    await expect(resolveTypesPullOutputPath('/project', absolute)).resolves.toBe(absolute);
    await expect(resolveTypesPullOutputPath('/project', 'src/eai.config/object-types.generated.ts')).resolves.toBe(
      join('/project', 'src/eai.config/object-types.generated.ts'),
    );
  });
});

function pullPage(docs: unknown[]): Record<string, unknown> {
  return { docs, totalDocs: docs.length, limit: 100, totalPages: 1, page: 1, pagingCounter: 1,
    hasPrevPage: false, hasNextPage: false, prevPage: null, nextPage: null };
}

describe('Object Type pull source and response contract', () => {
  const tenantId = 'owned-runtime';
  const secret = '<fixture-private-pull-content>';
  const modelSource = `export interface ObjectTypeDefinition {
  name: string; slug: string; displayName: string;
  description?: string; authorization?: { privacyClass: 'owner_private' | 'shared_private' };
  properties: { name: string; type: string; required: boolean }[];
  linkTypes: unknown[]; actions: unknown[];
  storageBackend: 'postgresql' | 'documentdb' | 'blob' | 'search';
  storageBinding?: { sql?: { databaseAlias: 'tenant-postgres'; tenantSchemaStrategy: 'per-tenant-schema'; tableName: string } };
  status: 'draft' | 'published' | 'deprecated';
}
`;
  const documents = [{
    id: 'stored-definition', name: 'ObservabilityAISummary', slug: 'observability-aisummary', displayName: 'Historical Summary',
    createdAt: '2026-10-08T00:00:00Z', publishedAt: '2026-10-08T01:00:00Z', status: 'published', storageBackend: 'documentdb',
    authorization: { privacyClass: 'shared_private', organizationWideDefault: 'private', permissionMap: { read: 'view' } },
    properties: [{ name: 'title', type: 'text', required: true, indexed: true, serverOnly: false, id: 'stored-property' }],
    linkTypes: [{ name: 'measure', targetObjectType: 'opa-measure', cardinality: 'many-to-one', id: 'stored-link' }],
    actions: [], storageBinding: { documentdb: { databaseAlias: 'tenant-documentdb', collectionName: 'authoritative_collection', indexes: [] } },
    platformMetadata: { retained: true, nested: ['exact', 42, null] },
  }];
  function decodedSource(source: string): Record<string, unknown[]> {
    const file = ts.createSourceFile('generated.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const declaration = file.statements.filter(ts.isVariableStatement).flatMap(statement => [...statement.declarationList.declarations])
      .find(value => ts.isIdentifier(value.name) && value.name.text === 'pulledTypes');
    const initializer = declaration?.initializer;
    if (!initializer || !ts.isCallExpression(initializer) || initializer.expression.getText(file) !== 'JSON.parse'
      || initializer.arguments.length !== 1 || !ts.isStringLiteral(initializer.arguments[0])) throw new Error('Expected serialized JSON source.');
    return JSON.parse(initializer.arguments[0].text);
  }
  afterEach(() => { exportFilesystem.onPublish = undefined; vi.restoreAllMocks(); });

  test.each([{ tenant: { slug: 'foreign-tenant' } }, { tenant: { id: 42 } }, { tenantId: 42 }, { tenant_id: null }])
    ('malformed workspace markers fail before replacing the generated output: %j', async marker => {
      const env = await createTestEnvironment();
      try {
        const output = join(env.dir, 'generated.ts'); const original = 'Original generated bytes\n';
        await writeFile(output, original);
        const docs = [{ ...documents[0], ...marker }];
        const client = { getPublishedObjectTypes: vi.fn(async () => new Response(JSON.stringify(pullPage(docs)), { status: 200 })) };
        await expect(pullObjectTypesToFile(client, tenantId, env.dir, output)).rejects.toThrow('workspace marker');
        expect(await readFile(output, 'utf8')).toBe(original);
        expect(client.getPublishedObjectTypes).toHaveBeenCalledTimes(1);
      } finally { await env.cleanup(); }
    });

  test.each(['src/eai.config/object-types.generated.ts', 'src/types/generated.ts', 'custom folder/deeper/generated.ts'])
    ('[3850-types-pull-depth-zero:AC-2] writes compiler-compatible source with an exact model import for %s and preserves all remote data', async output => {
      const env = await createTestEnvironment();
      try {
        const model = join(env.dir, 'src', 'eai.config', 'object-types.ts'); await mkdir(dirname(model), { recursive: true }); await writeFile(model, modelSource);
        const client = { getPublishedObjectTypes: vi.fn(async () => new Response(JSON.stringify(pullPage(documents)), { status: 200 })) };
        const result = await pullObjectTypesToFile(client, tenantId, env.dir, output);
        expect(client.getPublishedObjectTypes).toHaveBeenCalledTimes(2);
        expect(client.getPublishedObjectTypes).toHaveBeenCalledWith({ limit: 100, sort: 'id', page: 1, timeoutMs: expect.any(Number) });
        expect(result).toEqual({ count: 1, outputPath: join(env.dir, output) });
        const source = await readFile(result.outputPath, 'utf8'); expect(decodedSource(source)).toEqual({ [tenantId]: documents });
        const program = ts.createProgram([result.outputPath], { noEmit: true, strict: true, skipLibCheck: true, types: [],
          target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler });
        expect(ts.getPreEmitDiagnostics(program).map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))).toEqual([]);
        expect(await readFile(model, 'utf8')).toBe(modelSource);
      } finally { await env.cleanup(); }
    });

  test('[3850-types-pull-depth-zero:AC-2] pulls object types through PlatformAPIClient with depth=0 and unpopulated string tenant IDs', async () => {
    const env = await createTestEnvironment();
    vi.stubEnv('EAI_ACCESS_TOKEN', '<fixture-access-token>');
    try {
      const docs = [{ ...documents[0], tenant: tenantId }];
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(pullPage(docs)), { status: 200 }));
      const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', tenantId);
      const result = await pullObjectTypesToFile(client, tenantId, env.dir, 'src/types/generated.ts');
      expect(result).toEqual({ count: 1, outputPath: join(env.dir, 'src/types/generated.ts') });
      expect(decodedSource(await readFile(result.outputPath, 'utf8'))).toEqual({ [tenantId]: docs });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const [input] of fetchMock.mock.calls) {
        const url = new URL(String(input));
        expect(url.pathname).toBe('/public/v4/data/resources/object-types');
        expect(url.searchParams.get('depth')).toBe('0');
        expect(url.searchParams.get('limit')).toBe('100');
        expect(url.searchParams.get('sort')).toBe('id');
        expect(url.searchParams.get('page')).toBe('1');
        expect(url.searchParams.get('where[tenant][equals]')).toBe(tenantId);
      }
    } finally {
      vi.unstubAllEnvs();
      await env.cleanup();
    }
  });

  test('serialized tenant keys and data cannot become executable source syntax', () => {
    const key = "owned' }; throw new Error('unsafe'); //";
    const payload = [{ ...documents[0], description: "quote'\"` ${literal} \\ line\nseparator\u2028exact" }];
    const source = generatePulledTypesTypeScript(payload, key, '../eai.config/object-types');
    expect(decodedSource(source)).toEqual({ [key]: payload });
    expect(ts.createSourceFile('generated.ts', source, ts.ScriptTarget.Latest, true).parseDiagnostics).toEqual([]);
  });

  test('an explicitly empty successful docs list writes a valid empty tenant group', async () => {
    const env = await createTestEnvironment();
    try {
      const result = await pullObjectTypesToFile({ getPublishedObjectTypes: async () => new Response(JSON.stringify(pullPage([])), { status: 200 }) }, tenantId, env.dir, 'src/types/generated.ts');
      expect(result.count).toBe(0); expect(decodedSource(await readFile(result.outputPath, 'utf8'))).toEqual({ [tenantId]: [] });
    } finally { await env.cleanup(); }
  });

  test.each([
    ['partial-page', new Response(JSON.stringify({ docs: documents, hasNextPage: true }), { status: 200 })],
    ['malformed-page-flag', new Response(JSON.stringify({ docs: documents, hasNextPage: 'false' }), { status: 200 })],
    ['null-page-flag', new Response(JSON.stringify({ docs: documents, hasNextPage: null }), { status: 200 })],
    ['HTTP403', new Response(JSON.stringify({ docs: documents, debug: secret }), { status: 403 })],
    ['HTTP503', new Response(JSON.stringify({ docs: documents, debug: secret }), { status: 503 })],
    ['malformed-json', new Response('{invalid ' + secret, { status: 200 })],
    ['null', new Response('null', { status: 200 })],
    ['missing-docs', new Response(JSON.stringify({ error: secret }), { status: 200 })],
    ['null-docs', new Response('{"docs":null}', { status: 200 })],
    ['object-docs', new Response('{"docs":{}}', { status: 200 })],
    ['string-document', new Response(JSON.stringify(pullPage([secret])), { status: 200 })],
    ['missing-slug', new Response(JSON.stringify(pullPage([{ ...documents[0], slug: undefined }])), { status: 200 })],
    ['missing-name', new Response(JSON.stringify(pullPage([{ ...documents[0], name: undefined }])), { status: 200 })],
    ['invalid-properties', new Response(JSON.stringify(pullPage([{ ...documents[0], properties: {} }])), { status: 200 })],
    ['invalid-links', new Response(JSON.stringify(pullPage([{ ...documents[0], linkTypes: false }])), { status: 200 })],
    ['invalid-actions', new Response(JSON.stringify(pullPage([{ ...documents[0], actions: false }])), { status: 200 })],
  ])('rejects %s before overwriting existing output and without exposing upstream content', async (_label, response) => {
    const env = await createTestEnvironment();
    try {
      const output = join(env.dir, 'existing-generated.ts'); const original = Buffer.from('Existing source\r\n'); await writeFile(output, original);
      let error: unknown;
      try { await pullObjectTypesToFile({ getPublishedObjectTypes: async () => response }, tenantId, env.dir, output); }
      catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(Error); expect(String(error)).not.toContain(secret); expect(error).not.toHaveProperty('cause');
      expect((await readFile(output)).equals(original)).toBe(true);
    } finally { await env.cleanup(); }
  });

  test('network failures preserve output bytes and omit raw request error content', async () => {
    const env = await createTestEnvironment();
    try {
      const output = join(env.dir, 'generated.ts'); const original = Buffer.from('Existing source\n'); await writeFile(output, original);
      await expect(pullObjectTypesToFile({ getPublishedObjectTypes: async () => { throw new Error(secret); } }, tenantId, env.dir, output))
        .rejects.toThrow('Object Type pull request failed.');
      expect((await readFile(output)).equals(original)).toBe(true);
    } finally { await env.cleanup(); }
  });

  test('refuses to overwrite the producer model module', async () => {
    const env = await createTestEnvironment();
    try {
      const output = join(env.dir, 'src', 'eai.config', 'object-types.ts'); await mkdir(dirname(output), { recursive: true }); await writeFile(output, modelSource);
      await expect(pullObjectTypesToFile({ getPublishedObjectTypes: async () => new Response(JSON.stringify({ docs: documents }), { status: 200 }) }, tenantId, env.dir, output))
        .rejects.toThrow('preserve src/eai.config/object-types.ts');
      expect(await readFile(output, 'utf8')).toBe(modelSource);
    } finally { await env.cleanup(); }
  });

  test('refuses a symbolic-link alias to the producer before making any request', async () => {
    const env = await createTestEnvironment();
    try {
      const model = join(env.dir, 'src', 'eai.config', 'object-types.ts');
      await mkdir(dirname(model), { recursive: true }); await writeFile(model, modelSource);
      const alias = join(env.dir, 'model-alias.ts'); await symlink(model, alias);
      const client = { getPublishedObjectTypes: vi.fn() };
      await expect(pullObjectTypesToFile(client, tenantId, env.dir, alias)).rejects.toThrow('preserve src/eai.config/object-types.ts');
      expect(client.getPublishedObjectTypes).not.toHaveBeenCalled(); expect(await readFile(model, 'utf8')).toBe(modelSource);
    } finally { await env.cleanup(); }
  });

  test('preserves existing output on a later-page HTTP failure', async () => {
    const env = await createTestEnvironment();
    try {
      const output = join(env.dir, 'generated.ts'); const original = Buffer.from('Retain existing generated bytes\r\n');
      await writeFile(output, original);
      const docs = Array.from({ length: 100 }, (_, index) => ({ ...documents[0], id: `id-${index}` }));
      const client = { getPublishedObjectTypes: async (options?: { page?: number }) => options?.page === 2
        ? new Response(JSON.stringify({ secret }), { status: 503 })
        : new Response(JSON.stringify({ docs, totalDocs: 150, totalPages: 2, limit: 100, page: 1, pagingCounter: 1,
          hasPrevPage: false, hasNextPage: true, prevPage: null, nextPage: 2 }), { status: 200 }) };
      await expect(pullObjectTypesToFile(client, tenantId, env.dir, output)).rejects.toThrow('HTTP 503');
      expect((await readFile(output)).equals(original)).toBe(true);
      expect((await readdir(env.dir)).some(file => file.startsWith('.eai-'))).toBe(false);
    } finally { await env.cleanup(); }
  });

  test('reports an unverifiable publication truthfully after atomic replacement already succeeded', async () => {
    const env = await createTestEnvironment();
    try {
      const parent = join(env.dir, 'generated'); const displaced = join(env.dir, 'displaced');
      await mkdir(parent);
      const output = join(parent, 'generated.ts'); const original = 'Original generated bytes\n';
      await writeFile(output, original);
      exportFilesystem.onPublish = async () => {
        await rename(parent, displaced); await mkdir(parent);
        await writeFile(output, 'Unrelated replacement bytes\n');
      };
      const client = { getPublishedObjectTypes: async () => new Response(JSON.stringify(pullPage(documents)), { status: 200 }) };
      let error: unknown;
      try { await pullObjectTypesToFile(client, tenantId, env.dir, output); } catch (failure) { error = failure; }
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain('could not publish or verify');
      expect(String(error)).not.toContain('Existing output is preserved');
      expect(String(error)).not.toContain(env.dir);
      expect(decodedSource(await readFile(join(displaced, 'generated.ts'), 'utf8'))).toEqual({ [tenantId]: documents });
      expect(await readFile(output, 'utf8')).toBe('Unrelated replacement bytes\n');
    } finally { await env.cleanup(); }
  });

  test('portable export relaxes absent POSIX flags only for Windows', () => {
    expect(objectTypeExportOpenFlags({}, 'win32')).toBe(0);
    expect(() => objectTypeExportOpenFlags({}, 'linux')).toThrow('requires no-follow and nonblocking');
    expect(() => objectTypeExportOpenFlags({}, 'darwin')).toThrow('requires no-follow and nonblocking');
  });

  test.each([
    { missingPosixFlags: false, windowsModes: false },
    { missingPosixFlags: true, windowsModes: false },
    { missingPosixFlags: false, windowsModes: true },
    { missingPosixFlags: true, windowsModes: true },
  ])('portable export supports Windows simulation flags=$missingPosixFlags modes=$windowsModes', async capabilities => {
    const env = await createTestEnvironment();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      const canonicalRoot = await realpath(env.dir);
      const output = join(canonicalRoot, 'generated.ts');
      await writeFile(output, 'Original generated source\n');
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      exportFilesystem.missingPosixFlags = capabilities.missingPosixFlags;
      exportFilesystem.windowsModes = capabilities.windowsModes;
      const client = { getPublishedObjectTypes: async () => new Response(JSON.stringify(pullPage(documents)), { status: 200 }) };
      const result = await pullObjectTypesToFile(client, tenantId, canonicalRoot, output);
      expect(decodedSource(await readFile(result.outputPath, 'utf8'))).toEqual({ [tenantId]: documents });
      expect((await readdir(canonicalRoot)).some(file => file.startsWith('.eai-'))).toBe(false);
    } finally {
      exportFilesystem.missingPosixFlags = false; exportFilesystem.windowsModes = false;
      Object.defineProperty(process, 'platform', platform);
      await env.cleanup();
    }
  });

  test('legitimate generated exports larger than the init file-read limit retain all metadata', async () => {
    const env = await createTestEnvironment();
    try {
      const large = [{ ...documents[0], platformMetadata: { retained: true, body: 'x'.repeat(2 * 1024 * 1024) } }];
      const client = { getPublishedObjectTypes: async () => new Response(JSON.stringify(pullPage(large)), { status: 200 }) };
      const result = await pullObjectTypesToFile(client, tenantId, env.dir, 'generated.ts');
      expect(decodedSource(await readFile(result.outputPath, 'utf8'))).toEqual({ [tenantId]: large });
    } finally { await env.cleanup(); }
  });

  test('preserves explicitly selected absolute generated outputs outside the project', async () => {
    const env = await createTestEnvironment();
    try {
      const root = join(env.dir, 'project');
      const output = join(env.dir, 'custom folder', 'generated.ts');
      await mkdir(root);
      const client = { getPublishedObjectTypes: async () => new Response(JSON.stringify(pullPage(documents)), { status: 200 }) };
      const result = await pullObjectTypesToFile(client, tenantId, root, output);
      expect(result.outputPath).toBe(output);
      expect(decodedSource(await readFile(output, 'utf8'))).toEqual({ [tenantId]: documents });
      expect(await readFile(output, 'utf8')).toContain('../project/src/eai.config/object-types');
    } finally { await env.cleanup(); }
  });

  test.each(['object-types.ts', 'OBJECT-TYPES.TS'])('reserves model filename %s even in an unrelated directory', async filename => {
    const env = await createTestEnvironment();
    try {
      const client = { getPublishedObjectTypes: vi.fn() };
      await expect(pullObjectTypesToFile(client, tenantId, env.dir, join(env.dir, 'generated', filename)))
        .rejects.toThrow('preserve src/eai.config/object-types.ts');
      expect(client.getPublishedObjectTypes).not.toHaveBeenCalled();
    } finally { await env.cleanup(); }
  });

  test.each(['symlink', 'directory'])('refuses a %s output-parent replacement during the authoritative read', async kind => {
    const env = await createTestEnvironment();
    try {
      const parent = join(env.dir, 'generated');
      const displaced = join(env.dir, 'displaced');
      const outside = join(env.dir, 'unrelated');
      await mkdir(parent); await mkdir(outside);
      const output = join(parent, 'generated.ts');
      const original = 'Original generated bytes\n';
      const unrelated = 'Unrelated destination bytes\n';
      await writeFile(output, original);
      await writeFile(join(outside, 'generated.ts'), unrelated);
      let calls = 0;
      const client = { getPublishedObjectTypes: async () => {
        calls += 1;
        if (calls === 1) {
          await rename(parent, displaced);
          if (kind === 'symlink') await symlink(outside, parent, 'dir');
          else { await mkdir(parent); await writeFile(output, unrelated); }
        }
        return new Response(JSON.stringify(pullPage(documents)), { status: 200 });
      } };
      await expect(pullObjectTypesToFile(client, tenantId, env.dir, output)).rejects.toThrow('could not publish or verify');
      expect(await readFile(join(displaced, 'generated.ts'), 'utf8')).toBe(original);
      expect(await readFile(output, 'utf8')).toBe(unrelated);
      expect(await readFile(join(outside, 'generated.ts'), 'utf8')).toBe(unrelated);
    } finally { await env.cleanup(); }
  });

  test('failed atomic replacement removes its temporary file and preserves the destination', async () => {
    const env = await createTestEnvironment();
    try {
      const output = join(env.dir, 'occupied'); await mkdir(output); await writeFile(join(output, 'keep.txt'), 'Keep this directory');
      const client = { getPublishedObjectTypes: async () => new Response(JSON.stringify(pullPage(documents)), { status: 200 }) };
      await expect(pullObjectTypesToFile(client, tenantId, env.dir, output)).rejects.toThrow('could not publish or verify');
      expect(await readFile(join(output, 'keep.txt'), 'utf8')).toBe('Keep this directory');
      expect((await readdir(env.dir)).some(file => file.startsWith('.eai-'))).toBe(false);
    } finally { await env.cleanup(); }
  });

  test.each(['text', 'json'])('types define is explicitly unsupported in %s without context or network calls', async format => {
    const context = vi.spyOn(commandContext, 'resolveCommandContext');
    const fetch = vi.spyOn(globalThis, 'fetch');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('Controlled CLI exit'); }) as never);
    await expect(typesCommand.parseAsync(['define', '--format', format], { from: 'user' })).rejects.toThrow('Controlled CLI exit');
    expect(exit).toHaveBeenCalledWith(1); expect(context).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    if (format === 'json') expect(JSON.parse(String(log.mock.calls[0][0])).error.code).toBe('TYPES_DEFINE_UNSUPPORTED');
  });

  test.each(['http-failure', 'invalid-list'])('the pull command fails on %s and preserves the selected output', async kind => {
    const env = await createTestEnvironment();
    try {
      const output = join(env.dir, 'generated.ts'); const original = Buffer.from('Keep current generated file\n'); await writeFile(output, original);
      const client = { getPublishedObjectTypes: async () => new Response(JSON.stringify(kind === 'http-failure' ? { docs: documents, debug: secret } : { error: secret }), { status: kind === 'http-failure' ? 503 : 200 }) };
      vi.spyOn(commandContext, 'resolveCommandContext').mockResolvedValue({ root: env.dir, tenantId, client } as unknown as commandContext.CommandContext);
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('Controlled CLI exit'); }) as never);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      await expect(typesCommand.parseAsync(['pull', '--tenant-id', tenantId, '--output', output], { from: 'user' })).rejects.toThrow('Controlled CLI exit');
      expect(exit).toHaveBeenCalledWith(1); expect((await readFile(output)).equals(original)).toBe(true);
      expect(errors.mock.calls.flat().join(' ')).not.toContain(secret);
    } finally { await env.cleanup(); }
  });
});

describe('app object-type publish helpers', () => {
  test('documents separate app-owner and runtime-child IDs without changing the old tenant option', () => {
    const help = typesCommand.commands.find((command) => command.name() === 'seed')?.helpInformation();
    expect(help).toContain('--tenant-id <id>');
    expect(help).toContain('--app-tenant-id <id>');
    expect(help).toContain('Parent tenant that owns this app enrollment');
  });
  test('diffObjectTypesForTenant reports local, remote, changed, and unchanged groups', () => {
    const result = diffObjectTypesForTenant(
      'smoke-app',
      'tenant-1',
      'option',
      [
        {
          name: 'Workflow',
          displayName: 'Workflow',
          properties: [
            { name: 'title', type: 'text', required: true },
            { name: 'status', type: 'text', required: false },
          ],
          linkTypes: [],
          actions: [],
        } as ObjectTypeDefinition,
        {
          name: 'LocalOnly',
          displayName: 'Local only',
          properties: [],
          linkTypes: [],
          actions: [],
        } as ObjectTypeDefinition,
        {
          name: 'Unchanged',
          displayName: 'Unchanged',
          properties: [{ name: 'title', type: 'text', required: true }],
          linkTypes: [],
          actions: [],
        } as ObjectTypeDefinition,
      ],
      [
        {
          name: 'Workflow',
          slug: 'workflow',
          properties: [{ name: 'title', type: 'text', required: true }, { name: 'oldField' }],
          linkTypes: [],
          actions: [],
        },
        {
          name: 'Unchanged',
          slug: 'unchanged',
          properties: [{ name: 'title', type: 'text', required: true }],
          linkTypes: [],
          actions: [],
        },
        {
          name: 'RemoteOnly',
          slug: 'remote-only',
          properties: [],
          linkTypes: [],
          actions: [],
        },
      ],
    );

    expect(result).toMatchObject({
      tenantKey: 'smoke-app',
      tenantId: 'tenant-1',
      resolutionSource: 'option',
      localCount: 3,
      remoteCount: 3,
    });
    expect(result.localOnly.map((entry) => entry.name)).toEqual(['LocalOnly']);
    expect(result.remoteOnly.map((entry) => entry.name)).toEqual(['RemoteOnly']);
    expect(result.unchanged.map((entry) => entry.name)).toEqual(['Unchanged']);
    expect(result.changed).toEqual([
      {
        name: 'Workflow',
        slug: 'workflow',
        addedProperties: ['status'],
        removedProperties: ['oldField'],
        unchangedProperties: ['title'],
      },
    ]);
  });

  test.each([
    [{ type: 'date' }, false],
    [{ type: 'date', required: false }, false],
    [{ type: 'text' }, true],
    [{ type: 'date', required: true }, true],
    [{}, true],
  ] as const)('diff compares the type and optionality of a published field %j', (remoteField, changed) => {
    const local: ObjectTypeDefinition = {
      name: 'Lesson',
      displayName: 'Lesson',
      status: 'published',
      properties: [{ name: 'reviewedAt', type: 'date', required: false }],
      linkTypes: [],
      actions: [],
    };
    const remote = { ...local, properties: [{ name: 'reviewedAt', ...remoteField }] };
    const report = diffObjectTypesForTenant('molt', 'child', 'option', [local], [remote]);
    expect(report.changed.map(entry => entry.changedProperties)).toEqual(changed ? [['reviewedAt']] : []);
    expect(report.unchanged).toHaveLength(changed ? 0 : 1);
  });

  test('marks manifest object types as published when status is omitted', () => {
    const objectType = {
      name: 'SubmissionFile',
      displayName: 'Submission file',
      properties: [],
      linkTypes: [],
      actions: [],
      storageBackend: 'blob',
      storageMetadataStatus: 'ready',
    } as unknown as ObjectTypeDefinition;

    expect(toAppManifestObjectTypes([objectType])).toEqual([
      {
        ...objectType,
        status: 'published',
      },
    ]);
  });

  test('uses explicit source slugs without losing relationship slugs', () => {
    const objectType = {
      name: 'SubmissionFile',
      slug: 'submission-file',
      displayName: 'Submission file',
      properties: [],
      linkTypes: [
        {
          name: 'submission',
          targetObjectType: 'workflow-submission',
          cardinality: 'many-to-one',
        },
      ],
      actions: [],
    } as unknown as ObjectTypeDefinition;

    expect(toAppManifestObjectTypes([objectType])).toEqual([
      {
        name: 'SubmissionFile',
        slug: 'submission-file',
        displayName: 'Submission file',
        properties: [],
        linkTypes: [
          {
            name: 'submission',
            targetObjectType: 'workflow-submission',
            cardinality: 'many-to-one',
          },
        ],
        actions: [],
        status: 'published',
      },
    ]);
  });

  test('preserves established slugs that must not be re-derived from names', () => {
    const objectTypes = [
      {
        name: 'GitHubConnection',
        slug: 'github-connection',
        displayName: 'GitHub connection',
        properties: [],
        linkTypes: [],
        actions: [],
      },
      {
        name: 'OPAMeasure',
        slug: 'opameasure',
        displayName: 'OPA measure',
        properties: [],
        linkTypes: [],
        actions: [],
      },
    ] as ObjectTypeDefinition[];

    expect(
      toAppManifestObjectTypes(objectTypes).map((type) => type.slug),
    ).toEqual(['github-connection', 'opameasure']);
  });

  test('retries without top-level source slugs for an older deployed receiver', async () => {
    const objectType = {
      name: 'SubmissionFile',
      slug: 'submission-file',
      displayName: 'Submission file',
      properties: [],
      linkTypes: [],
      actions: [],
      status: 'published',
    } as ObjectTypeDefinition;
    const savedPayloads: Record<string, unknown>[][] = [];
    const client = {
      saveAppObjectTypeManifest: async (
        _appKey: string,
        objectTypes: Record<string, unknown>[],
      ) => {
        savedPayloads.push(objectTypes);
        return savedPayloads.length === 1
          ? new Response(JSON.stringify({ message: 'Request validation failed' }), {
              status: 422,
              headers: { 'content-type': 'application/json' },
            })
          : new Response('{}', { status: 200 });
      },
      publishAppObjectTypes: async () =>
        new Response(
          JSON.stringify({
            results: [{ name: 'SubmissionFile', status: 'created' }],
            verification: {
              tenantId: 'tenant-1',
              requestedTypes: ['SubmissionFile'],
              matchedTypes: ['SubmissionFile'],
              missingTypes: [],
              driftedTypes: [],
              createdCount: 1,
              updatedCount: 0,
              failedCount: 0,
              converged: true,
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
    } as unknown as PlatformAPIClient;

    const outcome = await trySeedViaAppManifestPublish(
      client,
      'no-code-builder',
      'tenant-1',
      [objectType],
    );

    expect(savedPayloads).toEqual([
      [
        {
          name: 'SubmissionFile',
          slug: 'submission-file',
          displayName: 'Submission file',
          properties: [],
          linkTypes: [],
          actions: [],
          status: 'published',
        },
      ],
      [
        {
          name: 'SubmissionFile',
          displayName: 'Submission file',
          properties: [],
          linkTypes: [],
          actions: [],
          status: 'published',
        },
      ],
    ]);
    expect(outcome.result?.appManifestRequestShape).toBe(
      'name-derived-slug',
    );
  });

  test('does not use name-derived compatibility when it would change a historical slug', async () => {
    const objectType = {
      name: 'OPAMeasure',
      slug: 'opameasure',
      displayName: 'OPA measure',
      properties: [],
      linkTypes: [],
      actions: [],
      status: 'published',
    } as ObjectTypeDefinition;
    const savedPayloads: Record<string, unknown>[][] = [];
    const client = {
      saveAppObjectTypeManifest: async (
        _appKey: string,
        objectTypes: Record<string, unknown>[],
      ) => {
        savedPayloads.push(objectTypes);
        return new Response(JSON.stringify({ message: 'Request validation failed' }), {
          status: 422,
          headers: { 'content-type': 'application/json' },
        });
      },
      publishAppObjectTypes: async () => {
        throw new Error('publish must not run when the exact slug cannot be preserved');
      },
    } as unknown as PlatformAPIClient;

    await expect(
      trySeedViaAppManifestPublish(
        client,
        'observability',
        'tenant-1',
        [objectType],
      ),
    ).rejects.toThrow(/requires explicit slug support.*OPAMeasure.*opameasure/s);

    expect(savedPayloads).toHaveLength(1);
    expect(savedPayloads[0]?.[0]).toMatchObject({
      name: 'OPAMeasure',
      slug: 'opameasure',
    });
  });

  test('preserves list-valued requiredStatus rules for app manifest publication', () => {
    const objectType = {
      name: 'Draft',
      displayName: 'Draft',
      properties: [],
      linkTypes: [],
      actions: [
        {
          name: 'approve',
          displayName: 'Approve',
          requiredRole: 'tenant-admin',
          validationRules: {
            requiredStatus: ['draft', 'review'],
          },
          sideEffects: [],
        },
      ],
    } as unknown as ObjectTypeDefinition;

    expect(toAppManifestObjectTypes([objectType])).toEqual([
      {
        ...objectType,
        status: 'published',
      },
    ]);
  });

  test('summarizes platform publish results including ResourceAPI sync metadata', () => {
    const objectType = {
      name: 'SubmissionFile',
      displayName: 'Submission file',
      properties: [],
      linkTypes: [],
      actions: [],
      status: 'published',
    } as ObjectTypeDefinition;

    expect(summarizeAppObjectTypePublish('no-code-builder', 'tenant-1', [objectType], {
      results: [
        { name: 'SubmissionFile', status: 'created' },
      ],
      verification: {
        tenantId: 'tenant-1',
        requestedTypes: ['SubmissionFile'],
        matchedTypes: ['SubmissionFile'],
        missingTypes: [],
        driftedTypes: [],
        createdCount: 1,
        updatedCount: 0,
        failedCount: 0,
        converged: true,
      },
      resourceApiSchemaSync: {
        status: 'queued',
      },
    })).toEqual({
      tenantKey: 'no-code-builder',
      tenantId: 'tenant-1',
      created: 1,
      updated: 0,
      failed: 0,
      publishingMode: 'app-manifest',
      resourceApiSchemaSync: {
        status: 'queued',
      },
      verification: {
        tenantId: 'tenant-1',
        requestedTypes: ['SubmissionFile'],
        matchedTypes: ['SubmissionFile'],
        missingTypes: [],
        driftedTypes: [],
        createdCount: 1,
        updatedCount: 0,
        failedCount: 0,
        converged: true,
      },
    });
  });

  test('does not fall back to direct object-type writes when manifest validation fails', async () => {
    await expect(appObjectTypePublishFallbackReason(new Response('{}', { status: 422 }), 'publish')).resolves.toBeNull();
  });

  test('adds app-owned storage repair guidance to manifest publish validation failures', async () => {
    const objectType = {
      name: 'FeedItem',
      displayName: 'Feed item',
      properties: [],
      linkTypes: [],
      actions: [],
      storageBackend: 'postgresql',
      storageMetadataStatus: 'ready',
      status: 'published',
    } as ObjectTypeDefinition;
    const client = {
      saveAppObjectTypeManifest: async () => new Response('{}', { status: 200 }),
      publishAppObjectTypes: async () => new Response(JSON.stringify({
        error: 'VALIDATION_ERROR',
        message: 'postgresql storageBinding databaseAlias "resourceapi-postgres" is not authorized for this tenant app',
      }), {
        status: 422,
        statusText: 'Unprocessable Entity',
        headers: { 'content-type': 'application/json' },
      }),
    } as unknown as PlatformAPIClient;

    await expect(
      trySeedViaAppManifestPublish(client, 'post-pilot', '5dd8db37-0993-f01c-0487-e8f0fae6c3d7', [objectType]),
    ).rejects.toThrow(/workspace app Object Types must use app-owned storage bindings/);
  });

  test('does not fall back to direct object-type writes when manifest route is missing', async () => {
    await expect(appObjectTypePublishFallbackReason(new Response('{}', { status: 404 }), 'publish')).resolves.toBeNull();
  });

  test('falls back to direct object-type writes when the tenant has no app enrollment (404 app not found)', async () => {
    const res = new Response('App was not found for this company.', { status: 404 });
    await expect(appObjectTypePublishFallbackReason(res, 'save')).resolves.toMatch(/no app enrollment/);
  });

  test('uses AdminAPI resource schema sync metadata from manifest publication', async () => {
    const objectType = {
      name: 'SubmissionFile',
      displayName: 'Submission file',
      properties: [],
      linkTypes: [],
      actions: [],
      storageBackend: 'blob',
      storageMetadataStatus: 'ready',
      status: 'published',
    } as ObjectTypeDefinition;
    const client = {
      saveAppObjectTypeManifest: async () => new Response('{}', { status: 200 }),
      publishAppObjectTypes: async () => new Response(JSON.stringify({
        results: [
          { name: 'SubmissionFile', status: 'created' },
        ],
        verification: {
          tenantId: 'tenant-1',
          requestedTypes: ['SubmissionFile'],
          matchedTypes: ['SubmissionFile'],
          missingTypes: [],
          driftedTypes: [],
          createdCount: 1,
          updatedCount: 0,
          failedCount: 0,
          converged: true,
        },
        resourceApiSchemaSync: {
          status: 'queued',
        },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      syncStorageSchema: async () => {
        throw new Error('app manifest path must not call direct ResourceAPI sync');
      },
    } as unknown as PlatformAPIClient;

    const outcome = await trySeedViaAppManifestPublish(client, 'no-code-builder', 'tenant-1', [objectType]);

    expect(outcome.fallbackReason).toBeUndefined();
    expect(outcome.result?.appManifestRequestShape).toBe('explicit-name-and-slug');
    expect(outcome.result?.resourceApiSchemaSync).toMatchObject({
      status: 'queued',
    });
  });

  test('publishes through the parent app only after an exact child enrollment read', async () => {
    const calls: string[] = [];
    const client = {
      getBoundAppProvisioningJobs: async (key: string, child: string) => {
        calls.push(`read:${key}:${child}`);
        return new Response(JSON.stringify({
          tenantId: 'parent-1', targetTenantId: child, appKey: key,
          enrollment: { childTenantId: child },
        }), { status: 200 });
      },
      saveAppObjectTypeManifest: async (_key: string, _types: unknown[], child: string) => {
        calls.push(`save:${child}`);
        return new Response('{}', { status: 200 });
      },
      publishAppObjectTypes: async (_key: string, child: string) => {
        calls.push(`publish:${child}`);
        return new Response(JSON.stringify({
          tenantId: 'parent-1',
          results: [{ name: 'Task', status: 'updated' }],
          verification: { tenantId: 'child-1', requestedTypes: ['Task'], matchedTypes: ['Task'], missingTypes: [], driftedTypes: [], converged: true },
          resourceApiSchemaSync: { status: 'queued', installId: 'child-install', schemaHash: 'a'.repeat(64) },
        }), { status: 200 });
      },
    } as unknown as PlatformAPIClient;
    const type = { name: 'Task', slug: 'task', properties: [], linkTypes: [], actions: [] } as ObjectTypeDefinition;
    const result = await trySeedViaAppManifestPublish(client, 'my-app', 'parent-1', [type], 'child-1');
    expect(calls).toEqual(['read:my-app:child-1', 'save:child-1', 'publish:child-1']);
    expect(result.result).toMatchObject({ tenantId: 'child-1', publishingMode: 'app-manifest', verification: { tenantId: 'child-1', converged: true } });
  });

  test('checks queued schema visibility on the child client after parent publication', async () => {
    const calls: string[] = [];
    const appClient = {
      getBoundAppProvisioningJobs: async () => new Response(JSON.stringify({ tenantId: 'parent-1', targetTenantId: 'child-1', appKey: 'my-app', enrollment: { childTenantId: 'child-1' } }), { status: 200 }),
      saveAppObjectTypeManifest: async () => { calls.push('parent:save'); return new Response('{}', { status: 200 }); },
      publishAppObjectTypes: async () => {
        calls.push('parent:publish');
        return new Response(JSON.stringify({
          tenantId: 'parent-1',
          results: [{ name: 'Task', status: 'updated' }],
          verification: { tenantId: 'child-1', requestedTypes: ['Task'], matchedTypes: ['Task'], missingTypes: [], driftedTypes: [], converged: true },
          resourceApiSchemaSync: { status: 'queued', installId: 'child-install', schemaHash: 'a'.repeat(64) },
        }), { status: 200 });
      },
      getResourceStorageSchemaStatus: async () => { throw new Error('parent schema must not be read'); },
    } as unknown as PlatformAPIClient;
    const runtimeClient = {
      getResourceStorageSchemaStatus: async () => {
        calls.push('child:schema');
        return new Response(JSON.stringify({ tenantId: 'child-1', installId: 'child-install', available: true, state: 'active', schemaHash: 'a'.repeat(64), objectTypeSlugs: ['task'] }), { status: 200 });
      },
    } as unknown as PlatformAPIClient;
    const type = { name: 'Task', slug: 'task', properties: [], linkTypes: [], actions: [] } as ObjectTypeDefinition;
    const outcome = await publishAppObjectTypesForRuntime(appClient, runtimeClient, 'my-app', 'parent-1', 'child-1', [type]);
    expect(calls).toEqual(['parent:save', 'parent:publish', 'child:schema']);
    expect(outcome.result).toMatchObject({ tenantId: 'child-1', resourceApiSchemaSync: { status: 'synced', schemaVisibilitySource: 'storage.schema-status' } });
  });

  test.each(['wrapped', 'flat'])('uses the published %s manifest canonical binding for legacy no-hash verification', async shape => {
    const source: ObjectTypeDefinition = {
      name: 'Task', slug: 'task', displayName: 'Task', status: 'published', properties: [], linkTypes: [], actions: [],
      storageBinding: { sql: { databaseAlias: 'tenant-postgres', tenantSchemaStrategy: 'per-tenant-schema', tableName: 'source_tasks' } },
    };
    const installed = { ...source, storageBinding: { sql: { ...source.storageBinding!.sql!, tableName: 'canonical_tasks' } } };
    const data = { config: { objectTypes: [installed] } };
    const client = {
      saveAppObjectTypeManifest: async () => new Response('{}'),
      publishAppObjectTypes: async () => new Response(JSON.stringify({
        tenantId: 'tenant-1', results: [{ name: 'Task', status: 'updated' }],
        verification: { tenantId: 'tenant-1', requestedTypes: ['Task'], matchedTypes: ['Task'], missingTypes: [], driftedTypes: [], converged: true },
        resourceApiSchemaSync: { status: 'queued' }, config: shape === 'wrapped' ? { id: 'config-1', data } : data,
      })),
      getResourceStorageSchemaStatus: async () => new Response('{}', { status: 404 }),
      getSchema: async () => new Response(JSON.stringify({ tenant_id: 'tenant-1', object_types: [installed] })),
    } as unknown as PlatformAPIClient;
    const outcome = await publishAppObjectTypesForRuntime(client, client, 'my-app', 'tenant-1', 'tenant-1', [source]);
    expect(outcome.result?.resourceApiSchemaSync).toMatchObject({ status: 'synced', schemaVerification: 'definitions' });
  });

  test('does not replace requested feature fields with stale fields in a legacy manifest response', async () => {
    const source: ObjectTypeDefinition = { name: 'Task', slug: 'task', displayName: 'Task', status: 'published',
      properties: [{ name: 'owner', type: 'relationship', required: true, targetObjectType: 'party' }], linkTypes: [], actions: [] };
    const client = {
      saveAppObjectTypeManifest: async () => new Response('{}'),
      publishAppObjectTypes: async () => new Response(JSON.stringify({
        tenantId: 'tenant-1', results: [{ name: 'Task', status: 'updated' }],
        resourceApiSchemaSync: { status: 'queued' },
        config: { data: { config: { objectTypes: [{ ...source, properties: [], storageBinding: null }] } } },
      })),
    } as unknown as PlatformAPIClient;
    const outcome = await trySeedViaAppManifestPublish(client, 'my-app', 'tenant-1', [source]);
    expect(outcome.expectedDefinitions?.[0].properties).toEqual(source.properties);
  });

  test('accepts an exact runtime child declared in enrollment metadata', async () => {
    const calls: string[] = [];
    const client = {
      getBoundAppProvisioningJobs: async () => new Response(JSON.stringify({ tenantId: 'parent-1', targetTenantId: 'child-1', appKey: 'my-app', enrollment: { metadata: { childTenantId: 'child-1' } } }), { status: 200 }),
      saveAppObjectTypeManifest: async () => { calls.push('save'); return new Response('{}', { status: 200 }); },
      publishAppObjectTypes: async () => { calls.push('publish'); return new Response(JSON.stringify({ tenantId: 'parent-1', verification: { tenantId: 'child-1', converged: true } }), { status: 200 }); },
    } as unknown as PlatformAPIClient;
    await trySeedViaAppManifestPublish(client, 'my-app', 'parent-1', [], 'child-1');
    expect(calls).toEqual(['save', 'publish']);
  });

  test.each([
    ['missing enrollment', new Response('{}', { status: 404 })],
    ['missing child', new Response(JSON.stringify({ tenantId: 'parent-1', targetTenantId: 'child-1', appKey: 'my-app', enrollment: {} }), { status: 200 })],
    ['parent-only child value', new Response(JSON.stringify({ tenantId: 'parent-1', targetTenantId: 'child-1', appKey: 'my-app', enrollment: { parentTenantId: 'child-1' } }), { status: 200 })],
    ['metadata parent-only child value', new Response(JSON.stringify({ tenantId: 'parent-1', targetTenantId: 'child-1', appKey: 'my-app', enrollment: { metadata: { parentTenantId: 'child-1' } } }), { status: 200 })],
    ['crossed child', new Response(JSON.stringify({ tenantId: 'parent-1', targetTenantId: 'child-1', appKey: 'my-app', enrollment: { childTenantId: 'other-child' } }), { status: 200 })],
    ['conflicting child fields', new Response(JSON.stringify({ tenantId: 'parent-1', targetTenantId: 'child-1', appKey: 'my-app', enrollment: { childTenantId: 'child-1', metadata: { childTenantId: 'other-child' } } }), { status: 200 })],
    ['crossed parent', new Response(JSON.stringify({ tenantId: 'other-parent', targetTenantId: 'child-1', appKey: 'my-app', enrollment: { childTenantId: 'child-1' } }), { status: 200 })],
  ])('denies split-scope %s before any manifest mutation', async (_name, bindingResponse) => {
    let writes = 0;
    const client = {
      getBoundAppProvisioningJobs: async () => bindingResponse,
      saveAppObjectTypeManifest: async () => { writes++; return new Response('{}'); },
      publishAppObjectTypes: async () => { writes++; return new Response('{}'); },
    } as unknown as PlatformAPIClient;
    await expect(trySeedViaAppManifestPublish(client, 'my-app', 'parent-1', [], 'child-1')).rejects.toThrow(/binding preflight/);
    expect(writes).toBe(0);
  });

  test('never falls back to direct writes after a split-scope manifest 404', async () => {
    const client = {
      getBoundAppProvisioningJobs: async () => new Response(JSON.stringify({ tenantId: 'parent-1', targetTenantId: 'child-1', appKey: 'my-app', enrollment: { childTenantId: 'child-1' } }), { status: 200 }),
      saveAppObjectTypeManifest: async () => new Response('App was not found for this company.', { status: 404 }),
      publishAppObjectTypes: async () => { throw new Error('publish must not run'); },
    } as unknown as PlatformAPIClient;
    await expect(trySeedViaAppManifestPublish(client, 'my-app', 'parent-1', [], 'child-1')).rejects.toThrow(/bound runtime tenant/);
  });

  test('never falls back to direct writes after a split-scope publish 405', async () => {
    const client = {
      getBoundAppProvisioningJobs: async () => new Response(JSON.stringify({ tenantId: 'parent-1', targetTenantId: 'child-1', appKey: 'my-app', enrollment: { childTenantId: 'child-1' } }), { status: 200 }),
      saveAppObjectTypeManifest: async () => new Response('{}', { status: 200 }),
      publishAppObjectTypes: async () => new Response('{}', { status: 405 }),
    } as unknown as PlatformAPIClient;
    await expect(trySeedViaAppManifestPublish(client, 'my-app', 'parent-1', [], 'child-1')).rejects.toThrow(/bound runtime tenant/);
  });

  test('rejects a successful split-scope publish whose verification names another child', async () => {
    const client = {
      getBoundAppProvisioningJobs: async () => new Response(JSON.stringify({ tenantId: 'parent-1', targetTenantId: 'child-1', appKey: 'my-app', enrollment: { childTenantId: 'child-1' } }), { status: 200 }),
      saveAppObjectTypeManifest: async () => new Response('{}', { status: 200 }),
      publishAppObjectTypes: async () => new Response(JSON.stringify({ tenantId: 'parent-1', verification: { tenantId: 'other-child', converged: true } }), { status: 200 }),
    } as unknown as PlatformAPIClient;
    await expect(trySeedViaAppManifestPublish(client, 'my-app', 'parent-1', [], 'child-1')).rejects.toThrow(/exact parent and runtime tenant/);
  });
});

describe('ResourceAPI schema sync summary', () => {
  test('marks a successful schema sync payload as synced', async () => {
    const response = new Response(JSON.stringify({
      tenantId: 'tenant-1',
      dryRun: false,
      results: [
        { objectType: 'Project', backend: 'postgresql', status: 'provisioned' },
      ],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

    await expect(summarizeResourceApiSchemaSync(response, ['project'])).resolves.toEqual({
      tenantId: 'tenant-1',
      dryRun: false,
      results: [
        { objectType: 'Project', backend: 'postgresql', status: 'provisioned' },
      ],
      status: 'synced',
    });
  });

  test('marks schema sync as failed when no result proves requested bindings', async () => {
    const response = new Response(JSON.stringify({
      tenantId: 'tenant-1',
      results: [],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

    await expect(summarizeResourceApiSchemaSync(response, ['Project'])).resolves.toMatchObject({
      status: 'failed',
      missingObjectTypes: ['project'],
    });
  });

  test('marks schema sync as failed when any binding fails', async () => {
    const response = new Response(JSON.stringify({
      tenantId: 'tenant-1',
      results: [
        { objectType: 'Project', backend: 'postgresql', status: 'failed' },
      ],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

    await expect(summarizeResourceApiSchemaSync(response)).resolves.toMatchObject({
      status: 'failed',
    });
  });

  test('marks schema sync as failed when requested binding is skipped', async () => {
    const response = new Response(JSON.stringify({
      tenantId: 'tenant-1',
      results: [
        { objectType: 'Project', backend: 'postgresql', status: 'skipped' },
      ],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

    await expect(summarizeResourceApiSchemaSync(response, ['Project'])).resolves.toMatchObject({
      status: 'failed',
      missingObjectTypes: ['project'],
    });
  });

  test('adds actionable guidance for untrusted ResourceAPI background applies', async () => {
    const response = new Response(JSON.stringify({
      tenantId: 'tenant-1',
      errorCode: 'RESOURCEAPI_SCHEMA_BACKGROUND_APPLY_UNTRUSTED_INSTALL',
      message: 'ResourceAPI runtime schema refresh skipped.',
      result: {
        installTrustFingerprint: {
          installId: 'eai-prod-ae-resourceapi',
          mode: 'customer-hosted-passive',
        },
      },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

    await expect(summarizeResourceApiSchemaSync(response, ['FactBatchLoad'])).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'RESOURCEAPI_SCHEMA_BACKGROUND_APPLY_UNTRUSTED_INSTALL',
      missingObjectTypes: ['fact-batch-load'],
      guidance: {
        platformActionRequired: true,
        currentState: expect.stringContaining('published to platform metadata'),
        reason: expect.stringContaining('mode=customer-hosted-passive'),
        fix: expect.stringContaining('mode=eai-hosted'),
        nextSteps: expect.arrayContaining([
          expect.stringContaining('eai resources schema --tenant-id tenant-1'),
          expect.stringContaining('--install-id eai-prod-ae-resourceapi'),
        ]),
      },
    });
  });

  test('captures non-2xx schema sync responses as failed', async () => {
    const response = new Response(JSON.stringify({
      detail: 'storage sync failed',
    }), {
      status: 500,
      statusText: 'Internal Server Error',
      headers: { 'content-type': 'application/json' },
    });

    await expect(summarizeResourceApiSchemaSync(response)).resolves.toMatchObject({
      status: 'failed',
      error: expect.stringContaining('500 Internal Server Error'),
    });
  });

  test('redacts secrets in failed ResourceAPI result details', async () => {
    const response = new Response(JSON.stringify({
      tenantId: 'tenant-1',
      results: [
        {
          objectType: 'Project',
          backend: 'documentdb',
          status: 'failed',
          reason: 'connect failed for mongodb://admin:s3cr3t@cluster.example:27017/db',
          details: {
            issues: ['auth rejected, password=hunter2 supplied'],
          },
          error: 'mongodb://user:pass@host/db unreachable',
        },
      ],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

    const summary = await summarizeResourceApiSchemaSync(response, ['Project']);
    const serialized = JSON.stringify(summary);

    expect(summary).toMatchObject({ status: 'failed' });
    expect(serialized).not.toContain('s3cr3t');
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('user:pass');
    expect(serialized).toContain('[redacted]');
  });
});

describe('verifyTypeSeedConvergence', () => {
  test('reports converged when all requested types are published remotely', () => {
    expect(verifyTypeSeedConvergence(
      'tenant-1',
      ['Customer', 'Project'],
      {
        docs: [
          { name: 'Customer', slug: 'customer', status: 'published' },
          { name: 'Project', slug: 'project', status: 'published' },
        ],
      },
      {
        createdCount: 1,
        updatedCount: 1,
        failedCount: 0,
      },
    )).toEqual({
      tenantId: 'tenant-1',
      requestedTypes: ['Customer', 'Project'],
      matchedTypes: ['Customer', 'Project'],
      missingTypes: [],
      driftedTypes: [],
      createdCount: 1,
      updatedCount: 1,
      failedCount: 0,
      converged: true,
    });
  });

  test('reports partial when some requested types are still drafts remotely', () => {
    expect(verifyTypeSeedConvergence(
      'tenant-1',
      ['Customer', 'Project'],
      {
        docs: [
          { name: 'Customer', slug: 'customer', status: 'published' },
          { name: 'Project', slug: 'project', status: 'draft' },
        ],
      },
      {
        createdCount: 0,
        updatedCount: 1,
        failedCount: 0,
      },
    )).toEqual({
      tenantId: 'tenant-1',
      requestedTypes: ['Customer', 'Project'],
      matchedTypes: ['Customer'],
      missingTypes: [],
      driftedTypes: ['Project'],
      createdCount: 0,
      updatedCount: 1,
      failedCount: 0,
      converged: false,
    });
  });

  test('reports partial when requested types are missing or writes failed', () => {
    expect(verifyTypeSeedConvergence(
      'tenant-1',
      ['Customer', 'Project'],
      {
        docs: [
          { name: 'Customer', slug: 'customer', status: 'published' },
        ],
      },
      {
        createdCount: 1,
        updatedCount: 0,
        failedCount: 1,
      },
    )).toEqual({
      tenantId: 'tenant-1',
      requestedTypes: ['Customer', 'Project'],
      matchedTypes: ['Customer'],
      missingTypes: ['Project'],
      driftedTypes: [],
      createdCount: 1,
      updatedCount: 0,
      failedCount: 1,
      converged: false,
    });
  });

  test('dedupes duplicate remote slugs by newest published type before comparing convergence', () => {
    expect(verifyTypeSeedConvergence(
      'tenant-1',
      ['ConversationMessage'],
      {
        docs: [
          {
            name: 'ConversationMessage',
            slug: 'conversation-message',
            status: 'published',
            publishedAt: '2026-04-04T00:00:00.000Z',
            properties: [{ name: 'councilName' }],
          },
          {
            name: 'ConversationMessage',
            slug: 'conversation-message',
            status: 'published',
            publishedAt: '2026-04-05T00:00:00.000Z',
            properties: [{ name: 'messageId' }],
          },
        ],
      },
      {
        createdCount: 0,
        updatedCount: 1,
        failedCount: 0,
      },
    )).toEqual({
      tenantId: 'tenant-1',
      requestedTypes: ['ConversationMessage'],
      matchedTypes: ['ConversationMessage'],
      missingTypes: [],
      driftedTypes: [],
      createdCount: 0,
      updatedCount: 1,
      failedCount: 0,
      converged: true,
    });
  });
});

describe('verifyTypeSeedConvergenceWithRetry', () => {
  test('waits for payload publication before checking schema convergence', async () => {
    let bulkCalls = 0;

    const client = {
      getPublishedObjectTypes: async (options?: { name?: string }) => {
        if (!options?.name) {
          bulkCalls += 1;
        }
        const published = bulkCalls >= 2;
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            docs: published
              ? [{ name: 'Customer', slug: 'customer', status: 'published' }]
              : [],
          }),
        };
      },
      getSchema: async () => {
        throw new Error('schema fallback should not run after published convergence');
      },
    } as unknown as PlatformAPIClient;

    const verification = await verifyTypeSeedConvergenceWithRetry(
      client,
      'tenant-1',
      ['Customer'],
      {
        createdCount: 1,
        updatedCount: 0,
        failedCount: 0,
      },
      {
        attempts: 3,
        delayMs: 0,
      },
    );

    expect(verification.converged).toBe(true);
    expect(verification.matchedTypes).toEqual(['Customer']);
    expect(bulkCalls).toBe(2);
  });

  test('uses precise published lookups when the bulk page misses requested types', async () => {
    const calls: Array<{ name?: string; limit?: number }> = [];
    const client = {
      getPublishedObjectTypes: async (options?: { name?: string; limit?: number }) => {
        calls.push(options ?? {});
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            docs: options?.name === 'Customer'
              ? [{ name: 'Customer', slug: 'customer', status: 'published' }]
              : [{ name: 'OtherType', slug: 'other-type', status: 'published' }],
          }),
        };
      },
      getSchema: async () => {
        throw new Error('schema fallback should not run after precise published convergence');
      },
    } as unknown as PlatformAPIClient;

    const verification = await verifyTypeSeedConvergenceWithRetry(
      client,
      'tenant-1',
      ['Customer'],
      {
        createdCount: 1,
        updatedCount: 0,
        failedCount: 0,
      },
      {
        attempts: 1,
        delayMs: 0,
      },
    );

    expect(verification.converged).toBe(true);
    expect(verification.matchedTypes).toEqual(['Customer']);
    expect(calls).toEqual([
      { limit: 20 },
      { name: 'Customer', limit: 10 },
    ]);
  });

  test('retries until published types converge', async () => {
    const payloads = [
      {
        docs: [
          { name: 'Customer', slug: 'customer', status: 'draft' },
        ],
      },
      {
        docs: [
          { name: 'Customer', slug: 'customer', status: 'published' },
        ],
      },
    ];

    const client = {
      getSchema: async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => payloads.shift(),
      }),
    } as unknown as PlatformAPIClient;

    const verification = await verifyTypeSeedConvergenceWithRetry(
      client,
      'tenant-1',
      ['Customer'],
      {
        createdCount: 1,
        updatedCount: 0,
        failedCount: 0,
      },
      {
        attempts: 2,
        delayMs: 0,
      },
    );

    expect(verification.converged).toBe(true);
    expect(verification.matchedTypes).toEqual(['Customer']);
  });

  test('returns the last partial verification when convergence never happens', async () => {
    const client = {
      getSchema: async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          docs: [{ name: 'Customer', slug: 'customer', status: 'draft' }],
        }),
      }),
    } as unknown as PlatformAPIClient;

    const verification = await verifyTypeSeedConvergenceWithRetry(
      client,
      'tenant-1',
      ['Customer'],
      {
        createdCount: 1,
        updatedCount: 0,
        failedCount: 0,
      },
      {
        attempts: 2,
        delayMs: 0,
      },
    );

    expect(verification.converged).toBe(false);
    expect(verification.driftedTypes).toEqual(['Customer']);
  });
});

describe('waitForResourceApiSchemaVisibility', () => {
  test('the bounded default waits for exact runtime install/hash visibility without repeating mutations', async () => {
    vi.useFakeTimers();
    const getResourceStorageSchemaStatus = vi.fn(async () => new Response(JSON.stringify({
      tenantId: 'tenant-1', available: true, state: 'active', installId: 'install-1',
      schemaHash: getResourceStorageSchemaStatus.mock.calls.length === 45 ? 'a'.repeat(64) : 'b'.repeat(64),
      objectTypeSlugs: ['customer'],
    })));
    const getSchema = vi.fn();
    try {
      const result = waitForResourceApiSchemaVisibility({ getResourceStorageSchemaStatus, getSchema } as unknown as PlatformAPIClient,
        'tenant-1', ['customer'], { status: 'synced', installId: 'install-1', schemaHash: 'a'.repeat(64) });
      await vi.advanceTimersByTimeAsync(44_000);
      expect(await result).toMatchObject({ status: 'synced', schemaVisibilitySource: 'storage.schema-status', schemaVerification: 'hash' });
      expect(getResourceStorageSchemaStatus).toHaveBeenCalledTimes(45);
      expect(getSchema).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  const customer: ObjectTypeDefinition = { name: 'Customer', slug: 'customer', displayName: 'Customer',
    properties: [], linkTypes: [], actions: [], status: 'published' };
  test('waits for queued app-manifest ResourceAPI sync to become schema-visible', async () => {
    let schemaCalls = 0;
    const client = {
      getResourceStorageSchemaStatus: async () => ({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      }),
      getSchema: async () => {
        schemaCalls += 1;
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            objectTypes: schemaCalls >= 2
              ? [customer]
              : [],
          }),
        };
      },
    } as unknown as PlatformAPIClient;

    await expect(waitForResourceApiSchemaVisibility(
      client,
      'tenant-1',
      ['Customer'],
      { status: 'queued', objectTypes: ['customer'] },
      { attempts: 3, delayMs: 0, expectedDefinitions: [customer] },
    )).resolves.toMatchObject({
      status: 'synced',
      schemaVisibility: 'visible',
    });
    expect(schemaCalls).toBe(2);
  });

  test('accepts the exact active prepared install/hash with all requested slugs', async () => {
    const client = {
      getResourceStorageSchemaStatus: async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          tenantId: 'tenant-1', installId: 'install-1', available: true, state: 'active', schemaHash: 'a'.repeat(64),
          objectTypeSlugs: ['customer', 'order-line'],
        }),
      }),
      getSchema: async () => {
        throw new Error('generic schema should not be polled after schema-status converges');
      },
    } as unknown as PlatformAPIClient;

    await expect(waitForResourceApiSchemaVisibility(
      client,
      'tenant-1',
      ['Customer', 'OrderLine'],
      { status: 'queued', installId: 'install-1', schemaHash: 'a'.repeat(64), objectTypes: ['customer', 'order-line'] },
      { attempts: 3, delayMs: 0 },
    )).resolves.toMatchObject({
      status: 'synced',
      schemaVisibility: 'visible',
      schemaVisibilitySource: 'storage.schema-status',
    });
  });

  test.each([
    ['old hash', { schemaHash: 'b'.repeat(64) }],
    ['missing hash', { schemaHash: undefined }],
    ['old install', { installId: 'previous-install' }],
    ['missing install', { installId: undefined }],
    ['other tenant', { tenantId: 'other-tenant' }],
    ['unavailable snapshot', { available: false }],
    ['inactive snapshot', { state: 'pending' }],
    ['missing requested type', { objectTypeSlugs: [] }],
  ])('rejects %s even with already-present slugs and matching definitions', async (_label, change) => {
    const getSchema = vi.fn(async () => new Response(JSON.stringify({ tenant_id: 'tenant-1', object_types: [customer] })));
    const client = {
      getResourceStorageSchemaStatus: async () => new Response(JSON.stringify({
        tenantId: 'tenant-1', installId: 'install-1', available: true, state: 'active', schemaHash: 'a'.repeat(64), objectTypeSlugs: ['customer'], ...change,
      })),
      getSchema,
    } as unknown as PlatformAPIClient;
    await expect(waitForResourceApiSchemaVisibility(client, 'tenant-1', ['customer'],
      { status: 'queued', installId: 'install-1', schemaHash: 'a'.repeat(64) },
      { attempts: 2, delayMs: 0, expectedDefinitions: [customer] },
    )).resolves.toMatchObject({ status: 'failed', errorCode: 'RESOURCEAPI_SCHEMA_VISIBILITY_TIMEOUT', details: { verificationMode: 'hash' } });
    expect(getSchema).not.toHaveBeenCalled();
  });

  const withBehavior: ObjectTypeDefinition = {
    ...customer,
    properties: [
      { name: 'owner', type: 'relationship', required: true, targetObjectType: 'party' },
      { name: 'status', type: 'text', required: true, defaultValue: 'draft' },
    ],
    linkTypes: [{ name: 'orders', targetObjectType: 'order', cardinality: 'one-to-many' }],
    actions: [{ name: 'approve', displayName: 'Approve', requiredRole: 'tenant-admin',
      validationRules: { requiredFields: ['owner'], requiredStatus: 'draft' },
      sideEffects: [{ type: 'set_field', field: 'status', value: 'approved' }] }],
  };

  test.each([
    ['added property', { ...withBehavior, properties: withBehavior.properties.slice(0, 1) }],
    ['removed property', { ...withBehavior, properties: [...withBehavior.properties, { name: 'note', type: 'text', required: false }] }],
    ['property rule', { ...withBehavior, properties: withBehavior.properties.map(property => ({ ...property, required: false })) }],
    ['relationship target only', { ...withBehavior, properties: withBehavior.properties.map(property => property.type === 'relationship' ? { ...property, targetObjectType: 'person' } : property) }],
    ['link target only', { ...withBehavior, linkTypes: [{ ...withBehavior.linkTypes[0], targetObjectType: 'invoice' }] }],
    ['new action', { ...withBehavior, actions: [] }],
    ['action role only', { ...withBehavior, actions: [{ ...withBehavior.actions[0], requiredRole: 'tenant-viewer' }] }],
    ['action precondition only', { ...withBehavior, actions: [{ ...withBehavior.actions[0], validationRules: { requiredStatus: 'open' } }] }],
    ['action side effect only', { ...withBehavior, actions: [{ ...withBehavior.actions[0], sideEffects: [{ type: 'set_field', field: 'status', value: 'rejected' }] }] }],
  ])('does not accept stale already-present types after a %s update without a hash', async (_label, installed) => {
    const client = {
      getResourceStorageSchemaStatus: async () => new Response(JSON.stringify({ objectTypeSlugs: ['customer'] })),
      getSchema: async () => new Response(JSON.stringify({ tenant_id: 'tenant-1', object_types: [installed] })),
    } as unknown as PlatformAPIClient;
    await expect(waitForResourceApiSchemaVisibility(client, 'tenant-1', ['customer'], { status: 'synced' },
      { attempts: 1, delayMs: 0, expectedDefinitions: [withBehavior] },
    )).resolves.toMatchObject({ status: 'failed', details: { driftedTypes: ['customer'], verificationMode: 'definitions' } });
  });

  test('accepts matching canonical definitions with read-model defaults and normalized action rules', async () => {
    const installed = { ...withBehavior, id: 'registry-id', publishedAt: '2026-11-11T00:00:00Z',
      properties: withBehavior.properties.toReversed().map(property => ({ indexed: false, options: null, description: null,
        defaultValue: null, targetObjectType: null, customizationEligibility: null, ...property })),
      linkTypes: withBehavior.linkTypes.map(link => ({ cascadeDelete: false, ...link })),
      actions: withBehavior.actions.map(action => ({ ...action, validationRules: { requiredStatus: ['draft'], requiredFields: ['owner'], custom: [] } })),
      storageBackend: 'postgresql', schemaVersion: 1, storageMetadataStatus: 'draft', storageBinding: null,
      authorization: null, provisioningHints: null, indexes: [], description: null,
    };
    const client = {
      getResourceStorageSchemaStatus: async () => new Response('{}', { status: 404 }),
      getSchema: async () => new Response(JSON.stringify({ tenant_id: 'tenant-1', object_types: [installed] })),
    } as unknown as PlatformAPIClient;
    await expect(waitForResourceApiSchemaVisibility(client, 'tenant-1', ['customer'], { status: 'queued' },
      { attempts: 1, delayMs: 0, expectedDefinitions: [withBehavior] },
    )).resolves.toMatchObject({ status: 'synced', schemaVisibilitySource: 'schema', schemaVerification: 'definitions' });
  });

  test.each([
    ['slug-only schema', { tenant_id: 'tenant-1', object_types: [{ slug: 'customer' }] }, [customer]],
    ['missing expected definitions', { tenant_id: 'tenant-1', object_types: [customer] }, []],
    ['wrong runtime schema', { tenant_id: 'other-tenant', object_types: [customer] }, [customer]],
    ['duplicate installed definitions', { tenant_id: 'tenant-1', object_types: [customer, customer] }, [customer]],
  ])('rejects insufficient legacy evidence: %s', async (_label, payload, expectedDefinitions) => {
    const client = {
      getResourceStorageSchemaStatus: async () => new Response(JSON.stringify({ objectTypeSlugs: ['customer'] })),
      getSchema: async () => new Response(JSON.stringify(payload)),
    } as unknown as PlatformAPIClient;
    await expect(waitForResourceApiSchemaVisibility(client, 'tenant-1', ['customer'], { status: 'queued' },
      { attempts: 1, delayMs: 0, expectedDefinitions },
    )).resolves.toMatchObject({ status: 'failed', details: { driftedTypes: ['customer'] } });
  });

  test.each(['install-1', 'old-install'])('preserves a known install boundary without a hash: observed %s', async installId => {
    const client = {
      getResourceStorageSchemaStatus: async () => new Response(JSON.stringify({ tenantId: 'tenant-1', installId, available: true, state: 'active', objectTypeSlugs: ['customer'] })),
      getSchema: async () => new Response(JSON.stringify({ tenant_id: 'tenant-1', object_types: [customer] })),
    } as unknown as PlatformAPIClient;
    await expect(waitForResourceApiSchemaVisibility(client, 'tenant-1', ['customer'], { status: 'queued', installId: 'install-1' },
      { attempts: 1, delayMs: 0, expectedDefinitions: [customer] },
    )).resolves.toMatchObject({ status: installId === 'install-1' ? 'synced' : 'failed' });
  });

  test.each([undefined, {}, { status: 'failed' }, { status: 'skipped' }, { status: 'blocked' }])('does not turn missing/failed sync metadata %j green', async metadata => {
    const getSchema = vi.fn();
    const getResourceStorageSchemaStatus = vi.fn();
    const observed = await waitForResourceApiSchemaVisibility({ getSchema, getResourceStorageSchemaStatus } as unknown as PlatformAPIClient,
      'tenant-1', ['customer'], metadata, { attempts: 1, delayMs: 0, expectedDefinitions: [customer] });
    expect(observed).toEqual(metadata);
    expect(shouldFailTypeSeedRun([{ verification: { tenantId: 'tenant-1', requestedTypes: ['Customer'], matchedTypes: ['Customer'],
      missingTypes: [], driftedTypes: [], createdCount: 0, updatedCount: 1, failedCount: 0, converged: true }, resourceApiSchemaSync: observed }])).toBe(true);
    expect(getSchema).not.toHaveBeenCalled();
    expect(getResourceStorageSchemaStatus).not.toHaveBeenCalled();
  });

  test('marks queued app-manifest sync as failed when ResourceAPI schema stays stale', async () => {
    const client = {
      getResourceStorageSchemaStatus: async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ objectTypeSlugs: [] }),
      }),
      getSchema: async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ objectTypes: [] }),
      }),
    } as unknown as PlatformAPIClient;

    await expect(waitForResourceApiSchemaVisibility(
      client,
      'tenant-1',
      ['Customer'],
      { status: 'queued', objectTypes: ['customer'] },
      { attempts: 2, delayMs: 0, expectedDefinitions: [customer] },
    )).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'RESOURCEAPI_SCHEMA_VISIBILITY_TIMEOUT',
      guidance: {
        platformActionRequired: true,
        title: expect.stringContaining('visibility timed out'),
      },
      details: {
        missingTypes: ['Customer'],
      },
    });
  });

  test('does not trust terminal sync metadata without runtime schema visibility', async () => {
    const client = {
      getResourceStorageSchemaStatus: async () => {
        throw new Error('schema status should not be polled for terminal metadata');
      },
      getSchema: async () => {
        throw new Error('schema should not be polled for terminal metadata');
      },
    } as unknown as PlatformAPIClient;

    await expect(waitForResourceApiSchemaVisibility(
      client,
      'tenant-1',
      ['Customer'],
      { status: 'synced' },
      { attempts: 1, delayMs: 0 },
    )).resolves.toMatchObject({ status: 'failed', errorCode: 'RESOURCEAPI_SCHEMA_VISIBILITY_TIMEOUT' });
  });
});

describe('findMatchingRemoteTypes', () => {
  test('prefers the most recently published duplicate when multiple docs share a slug', () => {
    const matches = findMatchingRemoteTypes(
      [
        {
          id: 'older',
          name: 'ConversationMessage',
          slug: 'conversation-message',
          properties: [],
          linkTypes: [],
          actions: [],
          status: 'published',
          publishedAt: '2026-04-04T00:00:00.000Z',
        },
        {
          id: 'newer',
          name: 'ConversationMessage',
          slug: 'conversation-message',
          properties: [],
          linkTypes: [],
          actions: [],
          status: 'published',
          publishedAt: '2026-04-05T00:00:00.000Z',
        },
      ],
      'ConversationMessage',
    );

    expect(matches.map((doc) => doc.id)).toEqual(['newer', 'older']);
  });
});

describe('shouldFailTypeSeedRun', () => {
  test('returns false for dry-run results without convergence claims', () => {
    expect(shouldFailTypeSeedRun([
      {
        dryRun: true,
      },
    ])).toBe(false);
  });

  test('fails when metadata converged without evidence of runtime schema synchronization', () => {
    expect(shouldFailTypeSeedRun([
      {
        verification: {
          tenantId: 'tenant-1',
          requestedTypes: ['Customer'],
          matchedTypes: ['Customer'],
          missingTypes: [],
          driftedTypes: [],
          createdCount: 1,
          updatedCount: 0,
          failedCount: 0,
          converged: true,
        },
      },
    ])).toBe(true);
  });

  test('returns true when any tenant verification did not converge', () => {
    expect(shouldFailTypeSeedRun([
      {
        verification: {
          tenantId: 'tenant-1',
          requestedTypes: ['Customer'],
          matchedTypes: [],
          missingTypes: ['Customer'],
          driftedTypes: [],
          createdCount: 0,
          updatedCount: 0,
          failedCount: 0,
          converged: false,
        },
      },
    ])).toBe(true);
  });

  test('returns true when ResourceAPI schema sync failed after convergence', () => {
    expect(shouldFailTypeSeedRun([
      {
        verification: {
          tenantId: 'tenant-1',
          requestedTypes: ['Customer'],
          matchedTypes: ['Customer'],
          missingTypes: [],
          driftedTypes: [],
          createdCount: 1,
          updatedCount: 0,
          failedCount: 0,
          converged: true,
        },
        resourceApiSchemaSync: {
          status: 'failed',
        },
      },
    ])).toBe(true);
  });

  test('fails when ResourceAPI schema sync is still queued after metadata convergence', () => {
    expect(shouldFailTypeSeedRun([
      {
        verification: {
          tenantId: 'tenant-1',
          requestedTypes: ['Customer'],
          matchedTypes: ['Customer'],
          missingTypes: [],
          driftedTypes: [],
          createdCount: 1,
          updatedCount: 0,
          failedCount: 0,
          converged: true,
        },
        resourceApiSchemaSync: {
          status: 'queued',
        },
      },
    ])).toBe(true);
  });

  test('fails when ResourceAPI schema sync is still pending after metadata convergence', () => {
    expect(shouldFailTypeSeedRun([
      {
        verification: {
          tenantId: 'tenant-1',
          requestedTypes: ['Customer'],
          matchedTypes: ['Customer'],
          missingTypes: [],
          driftedTypes: [],
          createdCount: 1,
          updatedCount: 0,
          failedCount: 0,
          converged: true,
        },
        resourceApiSchemaSync: {
          status: 'pending',
        },
      },
    ])).toBe(true);
  });

  test('returns true when ResourceAPI schema sync is skipped after convergence', () => {
    expect(shouldFailTypeSeedRun([
      {
        verification: {
          tenantId: 'tenant-1',
          requestedTypes: ['Customer'],
          matchedTypes: ['Customer'],
          missingTypes: [],
          driftedTypes: [],
          createdCount: 1,
          updatedCount: 0,
          failedCount: 0,
          converged: true,
        },
        resourceApiSchemaSync: {
          status: 'skipped',
        },
      },
    ])).toBe(true);
  });

  test('returns true when ResourceAPI schema sync is blocked after convergence', () => {
    expect(shouldFailTypeSeedRun([
      {
        verification: {
          tenantId: 'tenant-1',
          requestedTypes: ['Customer'],
          matchedTypes: ['Customer'],
          missingTypes: [],
          driftedTypes: [],
          createdCount: 1,
          updatedCount: 0,
          failedCount: 0,
          converged: true,
        },
        resourceApiSchemaSync: {
          status: 'blocked',
        },
      },
    ])).toBe(true);
  });
});

describe('buildTypeSeedDryRunResult', () => {
  test('reports source names and slugs without claiming a tenant write', () => {
    expect(buildTypeSeedDryRunResult(
      'nic-app',
      'tenant-1',
      [
        {
          name: 'AttendanceRecord',
          slug: 'attendance-record',
          displayName: 'Attendance record',
          properties: [],
        },
      ],
    )).toEqual({
      tenantKey: 'nic-app',
      tenantId: 'tenant-1',
      dryRun: true,
      requestedObjectTypes: [
        {
          name: 'AttendanceRecord',
          slug: 'attendance-record',
        },
      ],
      created: 0,
      updated: 0,
      failed: 0,
      publishingMode: 'app-manifest',
      appManifestRequestShape: 'explicit-name-and-slug',
    });
  });
});

describe('loadObjectTypes', () => {
  test('resolves relationship model names through the declared stored slug without deriving at runtime', () => {
    const definitions: Record<string, ObjectTypeDefinition[]> = {
      template: [
        {
          name: 'OPAMeasure',
          slug: 'opameasure',
          displayName: 'OPA measure',
          properties: [],
          linkTypes: [],
          actions: [],
          status: 'published',
        },
        {
          name: 'BusinessCase',
          slug: 'business-case',
          displayName: 'Business case',
          properties: [],
          linkTypes: [
            {
              name: 'opaMeasures',
              targetObjectType: 'OPAMeasure',
              cardinality: 'one-to-many',
            },
          ],
          actions: [],
          status: 'published',
        },
      ],
    };

    expect(() => validateObjectTypeDefinitions(definitions)).not.toThrow();
    const canonical = canonicalizeObjectTypeRelationshipTargets(definitions);

    expect(canonical.template?.[1]?.linkTypes[0]?.targetObjectType).toBe('opameasure');
    expect(definitions.template?.[1]?.linkTypes[0]?.targetObjectType).toBe('OPAMeasure');
  });

  test('rejects an unresolved relationship model name instead of guessing a route slug', () => {
    expect(() => validateObjectTypeDefinitions({
      template: [{
        name: 'BusinessCase',
        slug: 'business-case',
        displayName: 'Business case',
        properties: [],
        linkTypes: [{
          name: 'opaMeasures',
          targetObjectType: 'OPAMeasure',
          cardinality: 'one-to-many',
        }],
        actions: [],
        status: 'published',
      }],
    })).toThrow(/OBJECT_TYPE_LINK_TARGET_UNRESOLVED/);
  });

  test('rejects a new source definition with a missing or unsupported mismatched slug before provisioning', () => {
    expect(() => validateObjectTypeDefinitions({
      template: [{
        name: 'GitHubConnection',
        displayName: 'GitHub connection',
        properties: [],
        linkTypes: [],
        actions: [],
        status: 'draft',
      }],
    })).toThrow(/OBJECT_TYPE_SLUG_MISSING/);

    expect(() => validateObjectTypeDefinitions({
      template: [{
        name: 'BusinessCase',
        slug: 'businesscase',
        displayName: 'Business case',
        properties: [],
        linkTypes: [],
        actions: [],
        status: 'draft',
      }],
    })).toThrow(/OBJECT_TYPE_SLUG_DERIVATION_MISMATCH/);
  });

  test('loads object types through a file URL compatible temp import path', async () => {
    const env = await createTestEnvironment();
    const objectTypesDir = join(env.dir, 'src', 'eai.config');

    try {
      await mkdir(objectTypesDir, { recursive: true });
      await writeFile(
        join(objectTypesDir, 'object-types.ts'),
        'export const objectTypes = { template: [{ name: "TestType", displayName: "Test Type", properties: [], linkTypes: [], actions: [], status: "draft" }] };\n',
        'utf-8',
      );

      await expect(loadObjectTypes(env.dir)).resolves.toEqual({
        template: [
          {
            name: 'TestType',
            displayName: 'Test Type',
            properties: [],
            linkTypes: [],
            actions: [],
            status: 'draft',
          },
        ],
      });
    } finally {
      await env.cleanup();
    }
  });

  test('loads generated storage binding contract values while evaluating object types', async () => {
    const env = await createTestEnvironment();
    const objectTypesDir = join(env.dir, 'src', 'eai.config');
    const contractDir = join(env.dir, '.eai');

    try {
      await mkdir(objectTypesDir, { recursive: true });
      await mkdir(contractDir, { recursive: true });
      await writeFile(
        join(contractDir, 'storage-bindings.json'),
        JSON.stringify({
          schemaVersion: 1,
          tenantId: '5dd8db37-0993-f01c-0487-e8f0fae6c3d7',
          appKey: 'post-pilot',
          storageNamePrefixes: {
            sql: 'e8f0fae6c3d7_post_pilot_',
          },
        }),
        'utf-8',
      );
      await writeFile(
        join(objectTypesDir, 'object-types.ts'),
        `function appSqlStorage(logicalTableName) {
          return {
            storageBackend: 'postgresql',
            storageMetadataStatus: 'ready',
            storageBinding: {
              sql: {
                databaseAlias: 'tenant-postgres',
                tenantSchemaStrategy: 'per-tenant-schema',
                tableName: process.env.EAI_STORAGE_TABLE_PREFIX + logicalTableName,
              },
            },
          };
        }
        export const objectTypes = {
          'post-pilot': [{
            name: 'FeedItem',
            displayName: 'Feed item',
            properties: [],
            linkTypes: [],
            actions: [],
            status: 'published',
            ...appSqlStorage('feed_items'),
          }],
        };\n`,
        'utf-8',
      );

      await expect(loadObjectTypes(env.dir)).resolves.toEqual({
        'post-pilot': [
          expect.objectContaining({
            name: 'FeedItem',
            storageBinding: {
              sql: expect.objectContaining({
                tableName: 'e8f0fae6c3d7_post_pilot_feed_items',
              }),
            },
          }),
        ],
      });
    } finally {
      await env.cleanup();
    }
  });
});

function buildObjectType(properties: ObjectTypeProperty[]): ObjectTypeDefinition {
  return {
    name: 'Workflow',
    displayName: 'Workflow',
    properties,
    linkTypes: [],
    actions: [],
    status: 'draft',
  };
}

describe('validateObjectTypeDefaultValues', () => {
  test.each([
    ['text string', { name: 'title', type: 'text', required: false, defaultValue: 'Untitled' }],
    ['text empty string', { name: 'summary', type: 'text', required: false, defaultValue: '' }],
    [
      'select simple string',
      {
        name: 'status',
        type: 'select',
        required: false,
        defaultValue: 'draft',
        options: [{ label: 'Draft', value: 'draft' }],
      },
    ],
    [
      'select hyphenated value',
      {
        name: 'stage',
        type: 'select',
        required: false,
        defaultValue: 'in-review',
        options: [{ label: 'In Review', value: 'in-review' }],
      },
    ],
    [
      'select numeric-looking value',
      {
        name: 'priorityCode',
        type: 'select',
        required: false,
        defaultValue: '1',
        options: [{ label: 'One', value: '1' }],
      },
    ],
    ['date date-only string', { name: 'submittedOn', type: 'date', required: false, defaultValue: '2026-04-23' }],
    ['date timestamp string', { name: 'submittedAt', type: 'date', required: false, defaultValue: '2026-04-23T10:00:00Z' }],
    ['file URL string', { name: 'documentUrl', type: 'file', required: false, defaultValue: 'https://blob.example/doc.pdf' }],
    ['file blob reference string', { name: 'documentRef', type: 'file', required: false, defaultValue: 'tenant/workflow/doc.pdf' }],
    ['relationship UUID string', { name: 'ownerId', type: 'relationship', required: false, defaultValue: '550e8400-e29b-41d4-a716-446655440000' }],
    ['integer number', { name: 'priority', type: 'number', required: false, defaultValue: 1 }],
    ['decimal number', { name: 'score', type: 'number', required: false, defaultValue: 1.5 }],
    ['boolean true', { name: 'active', type: 'boolean', required: false, defaultValue: true }],
    ['boolean false', { name: 'archived', type: 'boolean', required: false, defaultValue: false }],
    ['json object', { name: 'metadata', type: 'json', required: false, defaultValue: { source: 'seed' } }],
    ['json array', { name: 'tags', type: 'json', required: false, defaultValue: ['seeded', 'workflow'] }],
    ['json string', { name: 'jsonText', type: 'json', required: false, defaultValue: 'literal' }],
    ['json number', { name: 'jsonNumber', type: 'json', required: false, defaultValue: 7 }],
    ['json boolean', { name: 'jsonFlag', type: 'json', required: false, defaultValue: false }],
    ['explicit null', { name: 'optionalNote', type: 'text', required: false, defaultValue: null }],
  ])('accepts %s default values', (_label, property) => {
    expect(validateObjectTypeDefaultValues(buildObjectType([property as ObjectTypeProperty]))).toEqual([]);
  });

  test.each([
    [
      'select default outside option values',
      {
        name: 'status',
        type: 'select',
        required: false,
        defaultValue: 'archived',
        options: [{ label: 'Draft', value: 'draft' }],
      },
      'must match one of the select option values',
    ],
    [
      'select default without options',
      { name: 'status', type: 'select', required: false, defaultValue: 'draft' },
      'select property has no options',
    ],
    [
      'text default as number',
      { name: 'title', type: 'text', required: false, defaultValue: 1 },
      'must be a string',
    ],
    [
      'number default as string',
      { name: 'priority', type: 'number', required: false, defaultValue: '1' },
      'must be a finite number',
    ],
    [
      'boolean default as string',
      { name: 'active', type: 'boolean', required: false, defaultValue: 'true' },
      'must be a boolean',
    ],
  ])('rejects %s', (_label, property, message) => {
    expect(validateObjectTypeDefaultValues(buildObjectType([property as ObjectTypeProperty]))).toEqual([
      expect.stringContaining(message),
    ]);
  });
});

describe('collectTypeDefaultValueValidationIssues', () => {
  test('reports tenant and type context for seed-time defaultValue failures', () => {
    const issues = collectTypeDefaultValueValidationIssues({
      template: [
        buildObjectType([
          {
            name: 'status',
            type: 'select',
            required: false,
            defaultValue: 'archived',
            options: [{ label: 'Draft', value: 'draft' }],
          },
        ]),
      ],
    });

    expect(issues).toEqual([
      {
        tenantKey: 'template',
        typeName: 'Workflow',
        issue: expect.stringContaining('must match one of the select option values'),
      },
    ]);
  });
});

describe('appUserPermissions (3796-apps-sso-cli:AC-3)', () => {
  test.each([
    { name: 'absent (read only)', permissions: undefined },
    { name: 'empty', permissions: [] },
    { name: 'all four', permissions: ['create', 'update_own', 'update_any', 'delete_own'] },
  ])('3796-apps-sso-cli:AC-3 accepts $name', ({ permissions }) => {
    const type = { ...buildObjectType([]), ...(permissions ? { appUserPermissions: permissions } : {}) } as ObjectTypeDefinition;
    expect(validateObjectTypeAppUserPermissions(type)).toEqual([]);
  });

  test.each([
    { name: 'an unknown value', permissions: ['create', 'delete_any'] },
    { name: 'a duplicate', permissions: ['create', 'create'] },
    { name: 'a non-list', permissions: 'create' },
  ])('3796-apps-sso-cli:AC-3 refuses $name', ({ permissions }) => {
    const type = { ...buildObjectType([]), appUserPermissions: permissions } as unknown as ObjectTypeDefinition;
    expect(validateObjectTypeAppUserPermissions(type)).toEqual([
      expect.stringContaining('appUserPermissions must list unique values from: create, update_own, update_any, delete_own'),
    ]);
  });

  test('3796-apps-sso-cli:AC-3 the app manifest publishes the declared permissions', () => {
    const type: ObjectTypeDefinition = { ...buildObjectType([]), slug: 'workflow', appUserPermissions: ['create', 'update_own'] };
    expect(toAppManifestObjectTypes([type])[0]).toMatchObject({ slug: 'workflow', appUserPermissions: ['create', 'update_own'] });
  });
});

describe('validateObjectTypeStorageMetadata', () => {
  test('rejects published types that are not storage-ready', () => {
    expect(validateObjectTypeStorageMetadata({
      ...buildObjectType([]),
      status: 'published',
    })).toEqual([
      expect.stringContaining('published Object Types require storageMetadataStatus "ready"'),
    ]);
  });

  test('accepts tenant-app PostgreSQL storage metadata shape', () => {
    expect(validateObjectTypeStorageMetadata({
      ...buildObjectType([]),
      status: 'published',
      schemaVersion: 1,
      storageBackend: 'postgresql',
      storageMetadataStatus: 'ready',
      storageBinding: {
        sql: {
          databaseAlias: 'tenant-postgres',
          tenantSchemaStrategy: 'per-tenant-schema',
          tableName: 'e8f0fae6c3d7_template_workflows',
        },
      },
    })).toEqual([]);
  });

  test('reports missing backend-specific binding fields', () => {
    expect(validateObjectTypeStorageMetadata({
      ...buildObjectType([]),
      status: 'published',
      storageBackend: 'documentdb',
      storageMetadataStatus: 'ready',
      storageBinding: {
        documentdb: {
          databaseAlias: 'resourceapi-cosmos',
          databaseName: 'resources',
          collectionName: 'tenantResources',
          partitionKey: '',
        },
      },
    })).toEqual([
      'DocumentDB storageBinding is incomplete. Missing: partitionKey',
    ]);
  });

  test('preserves canonical manifest index fields and Search mappings without changing the binding', () => {
    const type: ObjectTypeDefinition = {
      ...buildObjectType([]),
      status: 'published',
      storageBackend: 'postgresql',
      storageMetadataStatus: 'ready',
      storageBinding: {
        sql: {
          databaseAlias: 'tenant-postgres', tenantSchemaStrategy: 'per-tenant-schema',
          tableName: 'e8f0fae6c3d7_template_workflows',
          indexes: [{ name: 'title_idx', fields: ['title'], unique: false }],
        },
        documentdb: {
          databaseAlias: 'tenant-documentdb', databaseName: 'fixture', collectionName: 'records',
          partitionKey: 'tenantId', indexes: [{ fields: ['tenantId', 'title'], unique: true }],
        },
        search: {
          searchServiceAlias: 'tenant-search', indexName: 'fixture',
          fieldMappings: { title: 'title', body: 'content' },
        },
      },
    };
    const original = structuredClone(type.storageBinding);
    expect(validateObjectTypeStorageMetadata(type)).toEqual([]);
    expect(toAppManifestObjectTypes([type])[0].storageBinding).toEqual(original);
    expect(type.storageBinding).toEqual(original);
  });

  test.each([
    ['sql', [{ name: 'title' }]],
    ['sql', { name: 'title' }],
    ['documentdb', [{ name: 'title' }]],
    ['documentdb', { name: 'title' }],
    ['sql', ['title', { path: 'body' }]],
    ['documentdb', ['tenantId', 42]],
  ])('rejects receiver-incompatible %s index fields without flattening %j', (scope, fields) => {
    const binding = { [String(scope)]: { indexes: [{ name: 'fixture_idx', fields }] } };
    const original = structuredClone(binding);
    const type = {
      ...buildObjectType([]), status: 'draft', storageMetadataStatus: 'draft', storageBinding: binding,
    } as unknown as ObjectTypeDefinition;
    expect(validateObjectTypeStorageMetadata(type)).toEqual([
      `storageBinding.${scope}.indexes[0].fields must be an array of strings for app manifests; field objects and dictionaries are unsupported`,
    ]);
    expect(type.storageBinding).toEqual(original);
  });

  test.each([
    { fieldMappings: [{ sourceFieldName: 'title', targetFieldName: 'content' }] },
    { fieldMappings: { title: { targetFieldName: 'content' } } },
    { fieldMappings: { title: 42 } },
    { fieldMappings: { title: null } },
  ])('rejects receiver-incompatible Search mapping %j before it reaches seed publication', ({ fieldMappings }) => {
    const binding = { search: { searchServiceAlias: 'tenant-search', fieldMappings } };
    const original = structuredClone(binding);
    const type = {
      ...buildObjectType([]), status: 'draft', storageMetadataStatus: 'draft', storageBinding: binding,
    } as unknown as ObjectTypeDefinition;
    expect(collectTypeStorageValidationIssues({ template: [type] })).toEqual([{
      tenantKey: 'template', typeName: type.name,
      issue: 'storageBinding.search.fieldMappings must be an object containing only string values for app manifests; mapping arrays are unsupported',
    }]);
    expect(type.storageBinding).toEqual(original);
  });

  test('checks inactive binding shapes for ready types because the receiver validates the whole manifest', () => {
    const type = {
      ...buildObjectType([]), status: 'published', storageBackend: 'postgresql', storageMetadataStatus: 'ready',
      storageBinding: {
        sql: { databaseAlias: 'tenant-postgres', tenantSchemaStrategy: 'per-tenant-schema', tableName: 'fixture' },
        documentdb: { indexes: [{ fields: [{ name: 'title' }] }] },
        search: { fieldMappings: [{ sourceFieldName: 'title', targetFieldName: 'content' }] },
      },
    } as unknown as ObjectTypeDefinition;
    expect(validateObjectTypeStorageMetadata(type)).toEqual([
      'storageBinding.documentdb.indexes[0].fields must be an array of strings for app manifests; field objects and dictionaries are unsupported',
      'storageBinding.search.fieldMappings must be an object containing only string values for app manifests; mapping arrays are unsupported',
    ]);
  });

  test('accepts omitted or null optional manifest index and mapping fields', () => {
    const type = {
      ...buildObjectType([]), status: 'draft', storageMetadataStatus: 'draft',
      storageBinding: { sql: { indexes: null }, documentdb: {}, search: { fieldMappings: null } },
    } as unknown as ObjectTypeDefinition;
    expect(validateObjectTypeStorageMetadata(type)).toEqual([]);
  });

});

describe('collectTypeStorageValidationIssues', () => {
  test('accepts published types with ready PostgreSQL storage metadata', () => {
    const issues = collectTypeStorageValidationIssues({
      template: [
        {
          ...buildObjectType([]),
          status: 'published',
          storageBackend: 'postgresql',
          storageMetadataStatus: 'ready',
          storageBinding: {
            sql: {
              databaseAlias: 'tenant-postgres',
              tenantSchemaStrategy: 'per-tenant-schema',
              tableName: 'e8f0fae6c3d7_template_workflows',
            },
          },
        },
      ],
    }, {
      tenantIdsByKey: {
        template: '5dd8db37-0993-f01c-0487-e8f0fae6c3d7',
      },
    });

    expect(issues).toEqual([]);
  });

  test('rejects legacy shared PostgreSQL aliases for app Object Types', () => {
    const issues = collectTypeStorageValidationIssues({
      template: [
        {
          ...buildObjectType([]),
          status: 'published',
          storageBackend: 'postgresql',
          storageMetadataStatus: 'ready',
          storageBinding: {
            sql: {
              databaseAlias: 'resourceapi-postgres',
              tenantSchemaStrategy: 'per-tenant-schema',
              tableName: 'workflows',
            },
          },
        },
      ],
    });

    expect(issues).toEqual([
      {
        tenantKey: 'template',
        typeName: 'Workflow',
        issue: expect.stringContaining('legacy shared platform alias'),
      },
    ]);
  });

  test('rejects tenant-app PostgreSQL table names without the app key fragment', () => {
    const issues = validateObjectTypeAppOwnedStorageMetadata({
      ...buildObjectType([]),
      status: 'published',
      storageBackend: 'postgresql',
      storageMetadataStatus: 'ready',
      storageBinding: {
        sql: {
          databaseAlias: 'tenant-postgres',
          tenantSchemaStrategy: 'per-tenant-schema',
          tableName: 'feed_items',
        },
      },
    }, 'post-pilot');

    expect(issues).toEqual([
      expect.stringContaining('does not include the app key fragment "post_pilot_"'),
    ]);
  });

  test('rejects tenant-app PostgreSQL table names without the exact tenant prefix', () => {
    const tenantId = '5dd8db37-0993-f01c-0487-e8f0fae6c3d7';
    expect(appOwnedSqlTablePrefix(tenantId, 'post-pilot')).toBe(
      'e8f0fae6c3d7_post_pilot_',
    );

    const issues = validateObjectTypeAppOwnedStorageMetadata({
      ...buildObjectType([]),
      status: 'published',
      storageBackend: 'postgresql',
      storageMetadataStatus: 'ready',
      storageBinding: {
        sql: {
          databaseAlias: 'tenant-postgres',
          tenantSchemaStrategy: 'per-tenant-schema',
          tableName: 'post_pilot_feed_items',
        },
      },
    }, 'post-pilot', tenantId);

    expect(issues).toEqual([
      expect.stringContaining(
        'must start with app-owned prefix "e8f0fae6c3d7_post_pilot_"',
      ),
    ]);
  });

  test('rejects published types without ready storage metadata', () => {
    const issues = collectTypeStorageValidationIssues({
      template: [
        {
          ...buildObjectType([]),
          status: 'published',
        },
      ],
    });

    expect(issues).toEqual([
      {
        tenantKey: 'template',
        typeName: 'Workflow',
        issue: expect.stringContaining('published Object Types require storageMetadataStatus "ready"'),
      },
    ]);
  });

  test('rejects ready PostgreSQL metadata with incomplete binding', () => {
    const issues = collectTypeStorageValidationIssues({
      template: [
        {
          ...buildObjectType([]),
          storageBackend: 'postgresql',
          storageMetadataStatus: 'ready',
          storageBinding: {
            sql: {
              databaseAlias: 'tenant-postgres',
              tenantSchemaStrategy: 'per-tenant-schema',
              tableName: '',
            },
          },
        },
      ],
    });

    expect(issues).toEqual([
      {
        tenantKey: 'template',
        typeName: 'Workflow',
        issue: expect.stringContaining('tableName'),
      },
    ]);
  });
});

describe('describeFailedPlatformResponse', () => {
  test('includes server validation detail from JSON error responses', async () => {
    const response = new Response(
      JSON.stringify({ errors: [{ message: 'Properties 1 > Default Value: This field has an invalid input.' }] }),
      {
        status: 400,
        statusText: 'Bad Request',
        headers: { 'x-request-id': 'request-123' },
      },
    );

    await expect(describeFailedPlatformResponse(response)).resolves.toBe(
      '400 Bad Request - Properties 1 > Default Value: This field has an invalid input. (request request-123)',
    );
  });

  test('does not throw when the server nests a structured object in message', async () => {
    // Regression: a non-string `message` previously crashed on `.trim()`
    // (the post-seed schema-sync summary observed this against ResourceAPI).
    const response = new Response(
      JSON.stringify({ message: { reason: 'conflict', fields: ['slug'] } }),
      { status: 409, statusText: 'Conflict', headers: { 'x-request-id': 'req-9' } },
    );

    const detail = await describeFailedPlatformResponse(response);
    expect(detail).toContain('409 Conflict');
    expect(detail).toContain('conflict');
    expect(detail).toContain('(request req-9)');
  });

  test('falls back to status when there is no body', async () => {
    const response = new Response('', { status: 404, statusText: 'Not Found' });
    await expect(describeFailedPlatformResponse(response)).resolves.toBe('404 Not Found');
  });
});

describe('buildPayloadEqualsParams', () => {
  test('serializes Payload filters using flat query parameter keys', () => {
    expect(buildPayloadEqualsParams(
      {
        tenant: 'tenant-1',
        name: 'ConversationMessage',
      },
      {
        limit: 1,
        sort: 'name',
      },
    )).toEqual({
      'where[tenant][equals]': 'tenant-1',
      'where[name][equals]': 'ConversationMessage',
      limit: 1,
      sort: 'name',
    });
  });
});
