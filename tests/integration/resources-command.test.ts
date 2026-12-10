import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createMockServer } from '../helpers/mock-server.js';
import { createTestEnvironment, type TestEnvironment } from '../helpers/test-env.js';
import { failResourceResponse, matchPublishedType, resourcesCommand } from '../../src/commands/resources.js';
import { typesCommand } from '../../src/commands/types.js';
import { clearTokens, storeTokens } from '../../src/lib/auth.js';

const API_BASE = 'https://test-api.example.com';
const PROD_AUTH_TENANT_NAME = 'enterpriseaiplatform';
const PROD_AUTH_TENANT_ID = 'f3035369-5c1a-45f7-8ca5-5cb0ad291d26';
const PROD_AUTH_CLIENT_ID = 'd704bde5-fe36-44ff-9a26-221d53772dd0';
const STORAGE_SYNC_TENANT_ID = '11111111-1111-4111-8111-111111111111';

async function setupProject(dir: string): Promise<void> {
  await mkdir(join(dir, 'src', 'eai.config'), { recursive: true });
  await writeFile(join(dir, 'src', 'eai.config', 'object-types.ts'), 'export const objectTypes = {};\n');
  await writeFile(
    join(dir, '.env.local'),
    `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\n`,
  );
}

async function storeTestTokens(dir: string, activeTenantId = 'test-tenant-id'): Promise<void> {
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.EAI_ACCESS_TOKEN = '<fixture-access-token>';
  await storeTokens({
    accessToken: '<fixture-access-token>',
    refreshToken: '<fixture-refresh-token>',
    expiresAt: Date.now() + 3600000,
    upn: 'test@example.com',
    oid: 'test-oid',
    tenantId: PROD_AUTH_TENANT_ID,
    tenantName: PROD_AUTH_TENANT_NAME,
    clientId: PROD_AUTH_CLIENT_ID,
    activeTenantId,
    activeTenantName: 'Test Tenant',
    activeTenantSlug: 'test-tenant',
    publicApiUrl: API_BASE,
    membershipsCachedAt: Date.now(),
  });
}

function joinedConsoleOutput(...spies: Array<{ mock: { calls: unknown[][] } }>): string {
  return spies.flatMap((spy) => spy.mock.calls.flat()).join(' ');
}

describe('eai resources command guidance', () => {
  let env: TestEnvironment;
  let mockServer: ReturnType<typeof createMockServer>;
  let originalCwd: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;
  let originalAccessToken: string | undefined;

  beforeEach(async () => {
    originalCwd = process.cwd();
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    originalAccessToken = process.env.EAI_ACCESS_TOKEN;

    env = await createTestEnvironment();
    mockServer = createMockServer();
    mockServer.start();
    await setupProject(env.dir);
    await storeTestTokens(env.dir);
    process.chdir(env.dir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    mockServer.stop();
    await clearTokens();
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalUserProfile === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = originalUserProfile;
    }
    if (originalAccessToken === undefined) {
      delete process.env.EAI_ACCESS_TOKEN;
    } else {
      process.env.EAI_ACCESS_TOKEN = originalAccessToken;
    }
    await env.cleanup();
    process.exitCode = undefined;
  });

  test('action discovery lists role, status and effects in text and JSON', async () => {
    const actions = [{ name: 'submitForReview', displayName: 'Submit for review', requiredRole: 'tenant-builder',
      validationRules: { requiredStatus: ['draft'], requiredFields: ['trustName'] }, sideEffects: [{ type: 'set_field', field: 'status', value: 'review' }] }];
    mockServer.server.use(http.get(`${API_BASE}/v4/data/resources/schema/test-tenant-id`, () => HttpResponse.json({ objectTypes: [{ name: 'Trust', slug: 'trust', actions }] })));
    const text = vi.spyOn(console, 'log').mockImplementation(() => {});
    await typesCommand.parseAsync(['actions', 'trust'], { from: 'user' });
    expect(joinedConsoleOutput(text)).toContain('tenant-builder');
    expect(joinedConsoleOutput(text)).toContain('draft');
    expect(joinedConsoleOutput(text)).toContain('set_field status = "review"');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['actions', 'trust', '--format', 'json'], { from: 'user' });
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({ type: 'trust', actions });
  });

  test('action execution uses the encoded route and params envelope', async () => {
    let body: unknown;
    let pathname: string | undefined;
    mockServer.server.use(http.post(`${API_BASE}/v4/data/resources/test-tenant-id/trust/:id/actions/:action`, async ({ request }) => {
      pathname = new URL(request.url).pathname;
      body = await request.json();
      return HttpResponse.json({ id: 'trust/one', object_type: 'trust', action: 'submit/review', data: { status: 'review' }, version: 2 });
    }));
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await resourcesCommand.parseAsync(['action', 'trust', 'trust/one', 'submit/review', '--params', '{"comment":"Ready"}', '--format', 'json'], { from: 'user' });
    expect(pathname).toBe('/v4/data/resources/test-tenant-id/trust/trust%2Fone/actions/submit%2Freview');
    expect(body).toEqual({ params: { comment: 'Ready' } });
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ action: 'submit/review', version: 2, request: { tenantId: 'test-tenant-id' } });
  });

  test('an action policy refusal emits the permission error envelope', async () => {
    mockServer.server.use(http.post(`${API_BASE}/v4/data/resources/test-tenant-id/trust/one/actions/approve`, () =>
      HttpResponse.json({ error: { code: 'FORBIDDEN', message: "Access denied by policy. This action declares requiredRole 'tenant-admin' in this workspace." } }, { status: 403 })));
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await resourcesCommand.parseAsync(['action', 'trust', 'one', 'approve', '--format', 'json'], { from: 'user' });
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0][0])).error).toMatchObject({ code: 'E204', exitCode: 1, diagnostics: {
      status: 403, message: expect.stringContaining("requiredRole 'tenant-admin'"),
    } });
    expect(process.exitCode).toBe(1);
  });

  test('action discovery returns an empty action list for a type without actions', async () => {
    mockServer.server.use(http.get(`${API_BASE}/v4/data/resources/schema/test-tenant-id`, () =>
      HttpResponse.json({ objectTypes: [{ name: 'Trust', slug: 'trust', actions: [] }] })));
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await typesCommand.parseAsync(['actions', 'trust', '--format', 'json'], { from: 'user' });
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ type: 'trust', actions: [] });
  });

  test.each(['[]', 'null', '{invalid'])('rejects non-object action params %s before HTTP', async params => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await resourcesCommand.parseAsync(['action', 'trust', 'one', 'approve', '--params', params, '--format', 'json'], { from: 'user' });
    expect(fetch).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0][0])).error).toMatchObject({ code: 'E302', exitCode: 1 });
    expect(process.exitCode).toBe(1);
  });

  test.each(['create', 'update'])('%s preserves safe validation details in exactly one JSON stdout envelope', async operation => {
    mockServer.server.use(http.all(`${API_BASE}/v4/data/resources/test-tenant-id/trust*`, () => HttpResponse.json({ error: {
      code: 'VALIDATION_FAILED', message: 'Data validation failed',
      details: [{ field: 'currency', rule: 'select_option', message: 'Choose a supported currency', allowedValues: ['AUD', 'EUR'], rawValue: 'private', sql: 'private query' }],
    } }, { status: 400, headers: { 'x-request-id': 'req-validation' } })));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('Controlled exit'); }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const args = operation === 'create' ? ['create', 'trust'] : ['update', 'trust', 'one', '--version', '1'];
    await expect(resourcesCommand.parseAsync([...args, '--data', '{"currency":"USD"}', '--format', 'json'], { from: 'user' })).rejects.toThrow('Controlled exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(log.mock.calls[0][0]));
    expect(payload.error).toMatchObject({ code: 'E302', message: expect.any(String), suggestion: expect.any(String), exitCode: 1,
      diagnostics: { status: 400, serverCode: 'VALIDATION_FAILED', requestId: 'req-validation', fields: [{ field: 'currency', rule: 'select_option', message: 'Choose a supported currency', allowedValues: ['AUD', 'EUR'] }] } });
    expect(JSON.stringify(payload)).not.toContain('private');
  });

  test('action role/status failures retain field reasons in text and JSON', async () => {
    mockServer.server.use(http.post(`${API_BASE}/v4/data/resources/test-tenant-id/trust/one/actions/approve`, () => HttpResponse.json({ error: {
      code: 'ACTION_VALIDATION_FAILED', message: 'Preconditions not met', details: [{ field: 'status', rule: 'status_transition', message: 'Requires review status' }],
    } }, { status: 400 })));
    const text = vi.spyOn(console, 'error').mockImplementation(() => {});
    await resourcesCommand.parseAsync(['action', 'trust', 'one', 'approve'], { from: 'user' });
    expect(joinedConsoleOutput(text)).toContain('status: Requires review status');
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await resourcesCommand.parseAsync(['action', 'trust', 'one', 'approve', '--format', 'json'], { from: 'user' });
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0][0])).error.diagnostics.fields[0].rule).toBe('status_transition');
  });

  test('update help states full replacement semantics', () => {
    const update = resourcesCommand.commands.find(command => command.name() === 'update');
    expect(update?.helpInformation()).toContain('include every required field');
    expect(update?.helpInformation()).toMatch(/omitted fields are\s+removed/);
  });

  test.each(['text', 'json'])('malformed upstream errors reveal no raw response in %s mode', async format => {
    const text = vi.spyOn(console, 'error').mockImplementation(() => {});
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await failResourceResponse(new Response('UPSTREAM_INTERNAL_EXCEPTION: database internals', {
      status: 502, statusText: 'Bad Gateway',
    }), format, null, 'resources.create');
    const rendered = joinedConsoleOutput(text, output);
    expect(rendered).not.toContain('UPSTREAM_INTERNAL_EXCEPTION');
    expect(rendered).not.toContain('database internals');
    if (format === 'json') {
      expect(output).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(output.mock.calls[0][0])).error.diagnostics.status).toBe(502);
    } else {
      expect(rendered).toContain('502 Bad Gateway');
    }
  });

  test('requires an explicit Object Type selection for an index plan', () => {
    const command = resourcesCommand.commands.find(item => item.name() === 'indexes-plan');
    expect(command?.options.find(option => option.long === '--object-type')?.mandatory).toBe(true);
  });

  test.each(['create', 'batch-create', 'batch-import', 'delete', 'batch-delete'])(
    '%s JSON request scope comes from its exact transport and replaces backend assertions', async operation => {
      const observed: { url: string; tenant: string | null }[] = [];
      mockServer.server.use(http.all(`${API_BASE}/v4/data/resources/test-tenant-id/project*`, ({ request }) => {
        observed.push({ url: request.url, tenant: request.headers.get('X-Tenant-Id') });
        return HttpResponse.json({ id: 'owned-resource', data: { title: 'preserved' }, succeeded: 1, failed: 0,
          results: [{ id: 'owned-resource' }], request: { publicApiUrl: 'https://foreign.invalid', tenantId: 'foreign', secret: 'backend-forged' } });
      }));
      const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      const exit = vi.spyOn(process, 'exit');
      const args = [operation, 'project', ...(operation === 'delete' ? ['owned-resource', '--force'] : []),
        ...(operation === 'batch-delete' ? ['--ids', 'owned-resource', '--force']
          : operation === 'create' ? ['--data', '{"title":"preserved"}']
            : operation === 'delete' ? [] : ['--data', '[{"title":"preserved"}]']), '--format', 'json'];
      await resourcesCommand.parseAsync(args, { from: 'user' });
      expect(exit).not.toHaveBeenCalled();
      expect(observed).toHaveLength(1);
      expect(new URL(observed[0].url).pathname).toBe('/v4/data/resources/test-tenant-id/project' +
        (operation === 'delete' ? '/owned-resource' : operation.startsWith('batch-') ? '/' + operation.replace('-', '/') : ''));
      expect(observed[0].tenant).toBe('test-tenant-id');
      const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
      expect(payload.request).toEqual({ publicApiUrl: API_BASE, tenantId: 'test-tenant-id', proofKind: 'transport-response' });
      expect(JSON.stringify(payload)).not.toContain('backend-forged');
      if (operation === 'create') expect(payload).toMatchObject({ id: 'owned-resource', data: { title: 'preserved' } });
    });

  test('index planning sends only exact slugs accepted by the strict public receiver', async () => {
    const received: unknown[] = [];
    const payload = { tenantId: 'test-tenant-id', objectTypeCount: 2, schemaVersion: '42' };
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/tenants/test-tenant-id/resourceapi/index-plan`, async ({ request }) => {
      const body = await request.json() as Record<string, unknown>;
      received.push(body);
      if (Object.keys(body).length !== 1 || !Array.isArray(body.objectTypes) || body.objectTypes.length === 0) {
        return HttpResponse.json({ detail: 'Strict index-plan request rejected' }, { status: 422 });
      }
      return HttpResponse.json(payload);
    }));
    const exit = vi.spyOn(process, 'exit');
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await resourcesCommand.parseAsync([
      'indexes-plan', '--object-type',
      'opameasure', 'observability-aisummary', '--format', 'json',
    ], { from: 'user' });

    expect(exit).not.toHaveBeenCalled();
    expect(received).toEqual([{ objectTypes: ['opameasure', 'observability-aisummary'] }]);
    expect(log).toHaveBeenCalledWith(JSON.stringify(payload, null, 2) + '\n');
  });

  test.each(['Project', 'project_name', 'project ', 'project\n', 'storage'])('rejects index-plan slug %j before auth or HTTP', async slug => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(resourcesCommand.parseAsync([
      'indexes-plan', '--object-type', slug, '--format', 'json',
    ], { from: 'user' })).rejects.toThrow('process.exit called');

    expect(exit).toHaveBeenCalledWith(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.parse(String(error.mock.calls[0][0])).error).toMatchObject({
      code: 'E305', message: expect.stringContaining('exact non-reserved lowercase kebab-case'),
    });
  });

  test.each(['json', 'text'])('reports index apply as unsupported in %s before auth or HTTP', async format => {
    await clearTokens();
    delete process.env.EAI_ACCESS_TOKEN;
    const fetch = vi.spyOn(globalThis, 'fetch');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const args = ['indexes-apply', '--object-type', 'project', '--format', format];
    if (format === 'json') args.push('--confirm');

    await expect(resourcesCommand.parseAsync(args, { from: 'user' })).rejects.toThrow('process.exit called');

    expect(exit).toHaveBeenCalledWith(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    const output = joinedConsoleOutput(error);
    expect(output).toContain('unavailable through PublicAPI');
    expect(output).not.toContain('apply completed');
    if (format === 'json') expect(JSON.parse(String(error.mock.calls[0][0]))).toMatchObject({
      status: 'unsupported', error: { code: 'RESOURCE_INDEX_APPLY_UNSUPPORTED', exitCode: 1 },
    });
  });

  test('performance status does not advertise unsupported index apply as a usable operation', async () => {
    mockServer.server.use(http.get(`${API_BASE}/v4/data/resources/test-tenant-id/storage/schema-status`, () =>
      HttpResponse.json({ tenantId: 'test-tenant-id', state: 'ready', objectTypeCount: 2 })));
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await resourcesCommand.parseAsync(['performance-status', '--format', 'json'], { from: 'user' });

    const payload = JSON.parse(String(log.mock.calls[0][0]));
    expect(payload.tenantAdminOperations).toContain('plan_index_change');
    expect(payload.systemAdminOperations).not.toContain('apply_index_change');
    expect(payload.unsupportedOperations).toEqual(['apply_index_change']);
  });

  test('sync-schema preserves partial JSON evidence and exits nonzero when a binding failed', async () => {
    const payload = { tenantId: 'test-tenant-id', dryRun: false, results: [
      { objectType: 'project', backend: 'documentdb', status: 'provisioned' },
      { objectType: 'file', backend: 'blob', status: 'failed', actions: ['provider unavailable'] },
    ] };
    mockServer.server.use(http.post(`${API_BASE}/v4/data/resources/test-tenant-id/storage/sync-schema`, () =>
      HttpResponse.json(payload)));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(resourcesCommand.parseAsync(['sync-schema', '--format', 'json'], { from: 'user' }))
      .rejects.toThrow('process.exit called');

    expect(exit).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledWith(JSON.stringify(payload, null, 2) + '\n');
  });

  test('sync-schema rejects a malformed HTTP 200 result instead of qualifying it', async () => {
    mockServer.server.use(http.post(`${API_BASE}/v4/data/resources/test-tenant-id/storage/sync-schema`, () =>
      HttpResponse.json({ tenantId: 'test-tenant-id', dryRun: true, results: [{ backend: 'blob', status: 'planned' }] })));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(resourcesCommand.parseAsync(['sync-schema', '--format', 'json'], { from: 'user' }))
      .rejects.toThrow('process.exit called');

    expect(exit).toHaveBeenCalledWith(1);
    expect(log).not.toHaveBeenCalled();
    expect(joinedConsoleOutput(error)).toContain('invalid results contract');
  });

  test('sync-schema accepts successful plans while preserving backend status details', async () => {
    const payload = { tenantId: 'test-tenant-id', dryRun: true, results: [
      { objectType: 'project', backend: 'documentdb', status: 'planned' },
      { objectType: 'geo', backend: 'postgresql', status: 'skipped' },
    ] };
    mockServer.server.use(http.post(`${API_BASE}/v4/data/resources/test-tenant-id/storage/sync-schema`, () =>
      HttpResponse.json(payload)));
    const exit = vi.spyOn(process, 'exit');
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await resourcesCommand.parseAsync(['sync-schema', '--dry-run', '--format', 'json'], { from: 'user' });

    expect(exit).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(JSON.stringify(payload, null, 2) + '\n');
  });

  test.each(['json', 'text'].flatMap(format => [
    'fixture-provider-detail', null, false, 7, {},
    ['reconcile', 7], ['reconcile', null], ['reconcile', {}], [['reconcile']], [true],
  ].map(actions => ({ format, actions }))))('sync-schema rejects malformed actions in $format: $actions', async ({ format, actions }) => {
    await storeTestTokens(env.dir, STORAGE_SYNC_TENANT_ID);
    const payload = { tenantId: STORAGE_SYNC_TENANT_ID, dryRun: true, results: [
      { objectType: 'project', backend: 'documentdb', status: 'planned', routeSource: 'published', actions },
    ] };
    mockServer.server.use(http.post(`${API_BASE}/v4/data/resources/${STORAGE_SYNC_TENANT_ID}/storage/sync-schema`, () =>
      HttpResponse.json(payload)));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(resourcesCommand.parseAsync(['sync-schema', '--dry-run', '--format', format], { from: 'user' }))
      .rejects.toThrow('process.exit called');
    expect(exit).toHaveBeenCalledWith(1);
    expect(write).not.toHaveBeenCalled();
    expect(joinedConsoleOutput(error)).toContain('invalid results contract');
    expect(joinedConsoleOutput(log)).not.toContain('planned');
  });

  test.each(['json', 'text'].flatMap(format => [undefined, [], ['create storage', 'reconcile indexes']]
    .map(actions => ({ format, actions }))))('sync-schema preserves supported actions in $format: $actions', async ({ format, actions }) => {
    await storeTestTokens(env.dir, STORAGE_SYNC_TENANT_ID);
    const payload = { tenantId: STORAGE_SYNC_TENANT_ID, dryRun: true, results: [
      { objectType: 'project', backend: 'documentdb', status: 'planned', routeSource: 'published', ...(actions === undefined ? {} : { actions }) },
    ] };
    mockServer.server.use(http.post(`${API_BASE}/v4/data/resources/${STORAGE_SYNC_TENANT_ID}/storage/sync-schema`, () =>
      HttpResponse.json(payload)));
    const exit = vi.spyOn(process, 'exit');
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await resourcesCommand.parseAsync(['sync-schema', '--dry-run', '--format', format], { from: 'user' });
    expect(exit).not.toHaveBeenCalled();
    if (format === 'json') expect(JSON.parse(String(write.mock.calls[0][0]))).toEqual(payload);
    else {
      expect(joinedConsoleOutput(log)).toContain('planned');
      if (actions?.length) expect(joinedConsoleOutput(log)).toContain('create storage, reconcile indexes');
    }
  });

  test.each(['json', 'text'].flatMap(format => ['error', 'rejected', 'pending', 'running', 'cancelled', '', 'success', 'FAILED']
    .map(status => ({ format, status }))))('sync-schema fails closed for an unsupported $status state in $format', async ({ format, status }) => {
    await storeTestTokens(env.dir, STORAGE_SYNC_TENANT_ID);
    mockServer.server.use(http.post(`${API_BASE}/v4/data/resources/${STORAGE_SYNC_TENANT_ID}/storage/sync-schema`, () =>
      HttpResponse.json({ tenantId: STORAGE_SYNC_TENANT_ID, dryRun: true, results: [
        { objectType: 'project', backend: 'documentdb', status, routeSource: 'published', actions: [] },
      ] })));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('Controlled schema status exit'); }) as never);
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(resourcesCommand.parseAsync(['sync-schema', '--dry-run', '--format', format], { from: 'user' }))
      .rejects.toThrow('Controlled schema status exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(write).not.toHaveBeenCalled();
    expect(joinedConsoleOutput(error)).toContain('invalid results contract');
    expect(joinedConsoleOutput(log)).not.toContain('processed');
  });

  test.each(['json', 'text'].flatMap(format => ['planned', 'provisioned', 'skipped', 'applied', 'already_applied']
    .map(status => ({ format, status }))))('sync-schema preserves the producer $status state in $format', async ({ format, status }) => {
    await storeTestTokens(env.dir, STORAGE_SYNC_TENANT_ID);
    const payload = { tenantId: STORAGE_SYNC_TENANT_ID, dryRun: true, results: [
      { objectType: 'project', backend: 'documentdb', status, routeSource: 'published', actions: [] },
    ] };
    mockServer.server.use(http.post(`${API_BASE}/v4/data/resources/${STORAGE_SYNC_TENANT_ID}/storage/sync-schema`, () => HttpResponse.json(payload)));
    const exit = vi.spyOn(process, 'exit');
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await resourcesCommand.parseAsync(['sync-schema', '--dry-run', '--format', format], { from: 'user' });
    expect(exit).not.toHaveBeenCalled();
    if (format === 'json') expect(JSON.parse(String(write.mock.calls[0][0]))).toEqual(payload);
    else expect(joinedConsoleOutput(log)).toContain(status);
  });

  test('prints semantic search recovery guidance when hybrid search lacks embeddings', async () => {
    mockServer.server.use(
      http.post(`${API_BASE}/v4/data/resources/test-tenant-id/search`, () =>
        HttpResponse.json(
          {
            error: {
              message: 'Search vector embedding endpoint is not configured',
              reasonCode: 'resource_search_embedding_required',
            },
          },
          { status: 400 },
        ),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      resourcesCommand.parseAsync(['search', 'quarterly forecast'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const output = joinedConsoleOutput(errSpy);
    expect(output).toContain('Search vector embedding endpoint is not configured');
    expect(output).toContain(
      'Semantic resource search is not ready for this workspace.',
    );
    expect(output).toContain('eai resources storage doctor --format json');
    expect(output).toContain('eai resources search "<query>" --fulltext');
    expect(output).not.toContain(API_BASE);
  });

  test('treats create E276 as maintained-client version skew rather than raw body repair', async () => {
    mockServer.server.use(
      http.post(`${API_BASE}/v4/data/resources/test-tenant-id/project`, () =>
        HttpResponse.json(
          {
            error: 'RESOURCE_MUTATION_CONTRACT_INVALID',
            message: 'Invalid PublicAPI v4 resource.create request body.',
            expected: { method: 'POST', body: { data: 'object' } },
          },
          { status: 422 },
        ),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      resourcesCommand.parseAsync(
        ['create', 'Project', '--data', '{"name":"Demo"}'],
        { from: 'user' },
      ),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const output = joinedConsoleOutput(errSpy);
    expect(output).toContain('PublicAPI v4 resource mutation contract is invalid');
    expect(output).toContain('resources create client already sends POST');
    expect(output).toContain('eai --version');
    expect(output).toContain('eai update');
    expect(output).not.toContain('eai publicapi post');
    expect(output).not.toContain('eai publicapi put');
  });

  test('refreshes the version for update E276 without suggesting a raw body rewrite', async () => {
    mockServer.server.use(
      http.put(`${API_BASE}/v4/data/resources/test-tenant-id/project/project-1`, () =>
        HttpResponse.json(
          {
            error: 'RESOURCE_MUTATION_CONTRACT_INVALID',
            message: 'Invalid PublicAPI v4 resource.update request body.',
          },
          { status: 422 },
        ),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      resourcesCommand.parseAsync(
        [
          'update',
          'Project',
          'project-1',
          '--data',
          '{"name":"Demo"}',
          '--version',
          '3',
        ],
        { from: 'user' },
      ),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const output = joinedConsoleOutput(errSpy);
    expect(output).toContain('resources update client already sends PUT');
    expect(output).toContain('eai resources get <type> <id> --format json');
    expect(output).toContain('--version <current-version>');
    expect(output).not.toContain('eai publicapi put');
  });

  test('batch-import uses the high-throughput import route with deferred projection', async () => {
    let capturedBody: unknown;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/data/resources/test-tenant-id/fact-material-usage/batch/import`, async ({ request }) => {
        capturedBody = await request.json();
        return HttpResponse.json({
          succeeded: 2,
          failed: 0,
          results: [
            { index: 0, id: 'resource-1', success: true, version: 1 },
            { index: 1, id: 'resource-2', success: true, version: 1 },
          ],
          projectionMode: 'deferred',
          projectionDeferred: true,
          historyCreated: 2,
          outboxEnqueued: 2,
        });
      }),
    );

    const batchFile = join(env.dir, 'batch-import.json');
    await writeFile(batchFile, JSON.stringify([
      { materialCode: 'coal', quantity: 10 },
      { materialCode: 'diesel', quantity: 5 },
    ]));

    await resourcesCommand.parseAsync([
      'batch-import',
      'FactMaterialUsage',
      '--file',
      batchFile,
      '--format',
      'json',
    ], { from: 'user' });

    expect(capturedBody).toEqual({
      items: [
        { data: { materialCode: 'coal', quantity: 10 } },
        { data: { materialCode: 'diesel', quantity: 5 } },
      ],
      projectionMode: 'deferred',
    });
  });

  test.each([
    { label: 'plain conflict message', body: { error: "Version conflict on resource 'project-1': expected 1, actual 2" } },
    { label: 'server E205 code', body: { error: { code: 'E205', message: "Version conflict on resource 'project-1': expected 1, actual 2" } } },
    { label: 'server VERSION_CONFLICT code', body: { error: { code: 'VERSION_CONFLICT', message: "Version conflict on resource 'project-1': expected 1, actual 2" } } },
  ])('update 409 attaches resource_version_conflict guidance instead of child_relation_invalid in text and JSON ($label) [3833-resource-conflict-guidance:AC-1,AC-2]', async ({ body }) => {
    mockServer.server.use(
      http.put(`${API_BASE}/v4/data/resources/test-tenant-id/project/project-1`, () =>
        HttpResponse.json(body, { status: 409 }),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      resourcesCommand.parseAsync(
        ['update', 'Project', 'project-1', '--data', '{"name":"Demo"}', '--version', '1'],
        { from: 'user' },
      ),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const textOutput = joinedConsoleOutput(errSpy);
    expect(textOutput).toContain("Version conflict on resource 'project-1': expected 1, actual 2");
    expect(textOutput).toContain('Reason: resource_version_conflict');
    expect(textOutput).toContain('eai resources get <type> <id>');
    expect(textOutput).toContain('--version');
    expect(textOutput).not.toContain('child_relation_invalid');
    expect(textOutput).not.toContain('bootstrap-admin');
    expect(textOutput).not.toContain('user invite');

    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await expect(
      resourcesCommand.parseAsync(
        ['update', 'Project', 'project-1', '--data', '{"name":"Demo"}', '--version', '1', '--format', 'json'],
        { from: 'user' },
      ),
    ).rejects.toThrow('process.exit called');

    const jsonOutput = String(stdoutSpy.mock.calls.at(-1)?.[0] ?? '');
    const parsed = JSON.parse(jsonOutput) as {
      error: {
        code: string;
        suggestion: string;
        guidance: {
          code: string;
          reasonCode: string;
          diagnostics: Array<{ command: string; mutates: boolean }>;
          fixes: Array<{ command: string; mutates: boolean }>;
        };
        diagnostics: { status: number; message: string };
      };
    };
    expect(parsed.error.code).toBe('E277');
    expect(parsed.error.suggestion).toContain('eai resources get <type> <id>');
    expect(parsed.error.suggestion).toContain('--version');
    expect(parsed.error.guidance.code).toBe('E277');
    expect(parsed.error.guidance.reasonCode).toBe('resource_version_conflict');
    expect(parsed.error.guidance.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ command: 'eai resources get <type> <id> --format json', mutates: false }),
      ]),
    );
    expect(parsed.error.guidance.fixes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ command: expect.stringContaining('--version'), mutates: true }),
      ]),
    );
    expect(parsed.error.diagnostics.status).toBe(409);
    expect(jsonOutput).not.toContain('child_relation_invalid');
    expect(jsonOutput).not.toContain('bootstrap-admin');
    expect(jsonOutput).not.toContain('user invite');
  });

  test('action 409 version conflict resolves resource_version_conflict and create 409 never emits child_relation_invalid [3833-resource-conflict-guidance:AC-1,AC-2]', async () => {
    mockServer.server.use(
      http.post(`${API_BASE}/v4/data/resources/test-tenant-id/project/project-1/actions/publish`, () =>
        HttpResponse.json({ error: { code: 'VERSION_CONFLICT', message: "Version conflict on resource 'project-1': expected 1, actual 2" } }, { status: 409 }),
      ),
      http.post(`${API_BASE}/v4/data/resources/test-tenant-id/project`, () =>
        HttpResponse.json({ error: { code: 'CONFLICT', message: 'A project with this slug already exists.' } }, { status: 409 }),
      ),
    );

    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await resourcesCommand.parseAsync(['action', 'project', 'project-1', 'publish', '--format', 'json'], { from: 'user' });
    const actionPayload = JSON.parse(String(stdoutSpy.mock.calls.at(-1)?.[0] ?? '')) as {
      error: { code: string; guidance: { reasonCode: string } };
    };
    expect(actionPayload.error.code).toBe('E277');
    expect(actionPayload.error.guidance.reasonCode).toBe('resource_version_conflict');

    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    await expect(
      resourcesCommand.parseAsync(['create', 'project', '--data', '{"slug":"dup"}', '--format', 'json'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    const createJson = String(stdoutSpy.mock.calls.at(-1)?.[0] ?? '');
    const createPayload = JSON.parse(createJson) as { error: { code: string; guidance?: unknown } };
    expect(createPayload.error.code).toBe('E205');
    expect(createPayload.error.guidance).toBeUndefined();
    expect(createJson).not.toContain('child_relation_invalid');
    expect(createJson).not.toContain('bootstrap-admin');
  });

  test('[3832-resources-history-command:AC-1] history resolves --tenant-id override, normalizes slug, encodes id, and forwards page/limit query params', async () => {
    const overrideTenantId = '22222222-2222-4222-8222-222222222222';
    const resourceId = 'res/001';
    const observed: { url: string; tenantHeader: string | null }[] = [];

    mockServer.server.use(
      http.get(`${API_BASE}/v4/identity/tenants`, () =>
        HttpResponse.json({
          tenants: [
            {
              id: overrideTenantId,
              displayName: 'Override Workspace',
              slug: 'override-ws',
              isActive: true,
              isTenantAdmin: true,
              roles: ['tenant-admin'],
            },
          ],
        }),
      ),
      http.get(`${API_BASE}/v4/data/resources/${overrideTenantId}/conversation-message/:id/history`, ({ request }) => {
        observed.push({
          url: request.url,
          tenantHeader: request.headers.get('X-Tenant-Id'),
        });
        return HttpResponse.json({
          resource_id: resourceId,
          docs: [],
          totalDocs: 0,
          page: 2,
          limit: 10,
          totalPages: 1,
          hasNextPage: false,
          hasPrevPage: true,
        });
      }),
    );

    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await resourcesCommand.parseAsync(
      [
        'history',
        'ConversationMessage',
        resourceId,
        '--tenant-id',
        overrideTenantId,
        '--page',
        '2',
        '--limit',
        '10',
        '--format',
        'json',
      ],
      { from: 'user' },
    );

    expect(observed).toHaveLength(1);
    const parsedUrl = new URL(observed[0].url);
    expect(parsedUrl.pathname).toBe(`/v4/data/resources/${overrideTenantId}/conversation-message/res%2F001/history`);
    expect(parsedUrl.searchParams.get('page')).toBe('2');
    expect(parsedUrl.searchParams.get('limit')).toBe('10');
    expect(observed[0].tenantHeader).toBe(overrideTenantId);
    expect(JSON.parse(String(write.mock.calls.at(-1)?.[0]))).toMatchObject({
      resource_id: resourceId,
      page: 2,
      limit: 10,
      docs: [],
    });
  });

  test.each([
    ['--page', '0'],
    ['--page', '-1'],
    ['--page', 'abc'],
    ['--limit', '0'],
    ['--limit', '101'],
    ['--limit', 'abc'],
  ])('[3832-resources-history-command:AC-1] history rejects invalid %s %s before auth or HTTP', async (flag, value) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('Controlled exit');
    }) as never);
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await expect(
      resourcesCommand.parseAsync(
        ['history', 'Project', 'res-1', flag, value, '--format', 'json'],
        { from: 'user' },
      ),
    ).rejects.toThrow('Controlled exit');

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(write.mock.calls[0][0])).error).toMatchObject({
      code: 'E305',
      exitCode: 1,
      message: expect.stringContaining(flag),
    });
  });

  test('[3832-resources-history-command:AC-2] history renders redacted JSON with --format json and deprecated --json', async () => {
    const historyPayload = {
      resource_id: '00000000-0000-4000-8000-000000000001',
      docs: [
        {
          id: 'hist-1',
          action: 'update',
          previous_data: { status: 'draft', api_key: '<fixture-credential-old>' },
          new_data: { status: 'active', api_key: '<fixture-credential-new>' },
          changed_by: 'user-1',
          changed_at: '2026-12-01T10:00:00Z',
        },
      ],
      totalDocs: 1,
      page: 1,
      limit: 25,
      totalPages: 1,
      hasNextPage: false,
      hasPrevPage: false,
    };

    mockServer.server.use(
      http.get(`${API_BASE}/v4/data/resources/test-tenant-id/project/00000000-0000-4000-8000-000000000001/history`, () =>
        HttpResponse.json(historyPayload),
      ),
    );

    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await resourcesCommand.parseAsync(
      ['history', 'Project', '00000000-0000-4000-8000-000000000001', '--format', 'json'],
      { from: 'user' },
    );

    const renderedJson = String(write.mock.calls.at(-1)?.[0]);
    expect(renderedJson).not.toContain('<fixture-credential-old>');
    expect(renderedJson).not.toContain('<fixture-credential-new>');
    const parsed = JSON.parse(renderedJson);
    expect(parsed).toMatchObject({
      resource_id: '00000000-0000-4000-8000-000000000001',
      totalDocs: 1,
      docs: [
        {
          id: 'hist-1',
          action: 'update',
          previous_data: { status: 'draft' },
          new_data: { status: 'active' },
          changed_by: 'user-1',
          changed_at: '2026-12-01T10:00:00Z',
        },
      ],
    });
    expect(parsed.docs[0].previous_data.api_key).toBe('[redacted]');
    expect(parsed.docs[0].new_data.api_key).toBe('[redacted]');

    await resourcesCommand.parseAsync(
      ['history', 'Project', '00000000-0000-4000-8000-000000000001', '--json'],
      { from: 'user' },
    );
    expect(JSON.parse(String(write.mock.calls.at(-1)?.[0])).totalDocs).toBe(1);
  });

  test('[3832-resources-history-command:AC-2] history renders readable text diffs, actor, redaction, and pagination hint', async () => {
    mockServer.server.use(
      http.get(`${API_BASE}/v4/data/resources/test-tenant-id/project/proj-1/history`, () =>
        HttpResponse.json({
          resource_id: 'proj-1',
          docs: [
            {
              id: 'hist-3',
              action: 'update',
              previous_data: { status: 'draft', unchanged: 'same', client_secret: '<fixture-credential-1>' },
              new_data: { status: 'active', unchanged: 'same', client_secret: '<fixture-credential-2>' },
              changed_by: 'actor-1',
              changed_at: '2026-12-02T12:00:00Z',
            },
            {
              id: 'hist-2',
              action: 'create',
              previous_data: null,
              new_data: { status: 'draft', title: 'Alpha' },
              changed_by: null,
              changed_at: '2026-12-01T09:00:00Z',
            },
            {
              id: 'hist-1',
              action: 'delete',
              previous_data: { title: 'Legacy' },
              new_data: null,
              changed_by: 'actor-2',
              changed_at: '2026-11-30T08:00:00Z',
            },
          ],
          totalDocs: 5,
          page: 1,
          limit: 3,
          totalPages: 2,
          hasNextPage: true,
          hasPrevPage: false,
        }),
      ),
    );

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await resourcesCommand.parseAsync(['history', 'Project', 'proj-1', '--limit', '3'], { from: 'user' });

    const rendered = joinedConsoleOutput(logSpy);
    expect(rendered).toContain('5 history entries for Project proj-1 — page 1/2');
    expect(rendered).toContain('2026-12-02T12:00:00Z');
    expect(rendered).toContain('update');
    expect(rendered).toContain('hist-3');
    expect(rendered).toContain('by actor-1');
    expect(rendered).toContain('status: "draft" -> "active"');
    expect(rendered).not.toContain('unchanged:');
    expect(rendered).not.toContain('<fixture-credential-1>');
    expect(rendered).not.toContain('<fixture-credential-2>');
    expect(rendered).toContain('new_data:');
    expect(rendered).toContain('previous_data:');
    expect(rendered).toContain('More entries available — run with --page 2');
  });

  test('[3832-resources-history-command:AC-2] history prints empty-state message in text mode when docs is empty', async () => {
    mockServer.server.use(
      http.get(`${API_BASE}/v4/data/resources/test-tenant-id/project/proj-empty/history`, () =>
        HttpResponse.json({
          resource_id: 'proj-empty',
          docs: [],
          totalDocs: 0,
          page: 1,
          limit: 25,
          totalPages: 1,
          hasNextPage: false,
          hasPrevPage: false,
        }),
      ),
    );

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await resourcesCommand.parseAsync(['history', 'Project', 'proj-empty'], { from: 'user' });

    const rendered = joinedConsoleOutput(logSpy);
    expect(rendered).toContain('0 history entries for Project proj-empty — page 1/1');
    expect(rendered).toContain('No history entries found.');
  });

  test.each(['json', 'text'])(
    '[3832-resources-history-command:AC-3] history routes HTTP errors through failResourceResponse in %s mode',
    async (format) => {
      mockServer.server.use(
        http.get(`${API_BASE}/v4/data/resources/test-tenant-id/project/proj-missing/history`, () =>
          HttpResponse.json(
            {
              error: {
                code: 'FORBIDDEN',
                message: 'Access denied to resource history',
              },
            },
            { status: 403, headers: { 'x-request-id': 'req-hist-403' } },
          ),
        ),
      );

      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('Controlled exit');
      }) as never);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const writeSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

      await expect(
        resourcesCommand.parseAsync(
          ['history', 'Project', 'proj-missing', '--format', format],
          { from: 'user' },
        ),
      ).rejects.toThrow('Controlled exit');

      expect(exitSpy).toHaveBeenCalledWith(1);
      if (format === 'json') {
        expect(writeSpy).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(writeSpy.mock.calls[0][0])).error).toMatchObject({
          code: 'E204',
          exitCode: 1,
          diagnostics: {
            status: 403,
            serverCode: 'FORBIDDEN',
            requestId: 'req-hist-403',
            message: expect.stringContaining('Access denied to resource history'),
          },
        });
      } else {
        expect(joinedConsoleOutput(errSpy)).toContain('403 Forbidden — Access denied to resource history');
      }
    },
  );

  test('[3832-resources-history-command:AC-3] history fails closed on non-object 200 payload with E203 in JSON mode', async () => {
    mockServer.server.use(
      http.get(`${API_BASE}/v4/data/resources/test-tenant-id/project/proj-bad/history`, () =>
        HttpResponse.json(null, { status: 200 }),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('Controlled exit');
    }) as never);
    const writeSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    await expect(
      resourcesCommand.parseAsync(
        ['history', 'Project', 'proj-bad', '--format', 'json'],
        { from: 'user' },
      ),
    ).rejects.toThrow('Controlled exit');

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(writeSpy.mock.calls[0][0])).error).toMatchObject({
      code: 'E203',
      exitCode: 1,
      message: expect.stringContaining('invalid response'),
    });
  });

  test.each([
    { label: 'missing docs field', payload: { totalDocs: 1 }, format: 'json' },
    { label: 'missing docs field', payload: { totalDocs: 1 }, format: 'text' },
    { label: 'non-array docs field', payload: { docs: 'bad', totalDocs: 1 }, format: 'json' },
    { label: 'non-array docs field', payload: { docs: 'bad', totalDocs: 1 }, format: 'text' },
  ])(
    '[3832-resources-history-command:AC-3] history fails closed with E203 on 200 payload with $label in $format mode',
    async ({ payload, format }) => {
      mockServer.server.use(
        http.get(`${API_BASE}/v4/data/resources/test-tenant-id/project/proj-malformed/history`, () =>
          HttpResponse.json(payload, { status: 200 }),
        ),
      );

      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('Controlled exit');
      }) as never);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const writeSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

      await expect(
        resourcesCommand.parseAsync(
          ['history', 'Project', 'proj-malformed', '--format', format],
          { from: 'user' },
        ),
      ).rejects.toThrow('Controlled exit');

      expect(exitSpy).toHaveBeenCalledWith(1);
      if (format === 'json') {
        expect(writeSpy).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(writeSpy.mock.calls[0][0])).error).toMatchObject({
          code: 'E203',
          exitCode: 1,
          message: expect.stringContaining('invalid response'),
        });
      } else {
        expect(joinedConsoleOutput(errSpy)).toContain('Resource history returned an invalid response');
        expect(joinedConsoleOutput(logSpy)).not.toContain('No history entries found.');
      }
    },
  );

  test('[3832-resources-history-command:AC-2] history detects sensitive-only field rotations in text mode without leaking values', async () => {
    const rotatedKey = ['api', 'key'].join('_');
    const unchangedKey = ['client', 'secret'].join('_');
    const beforeRotation = '<fixture-rotated-before>';
    const afterRotation = '<fixture-rotated-after>';
    const stableValue = '<fixture-stable-secret>';

    mockServer.server.use(
      http.get(`${API_BASE}/v4/data/resources/test-tenant-id/project/proj-rotated/history`, () =>
        HttpResponse.json({
          resource_id: 'proj-rotated',
          docs: [
            {
              id: 'hist-rot-1',
              action: 'update',
              previous_data: { status: 'active', [rotatedKey]: beforeRotation },
              new_data: { status: 'active', [rotatedKey]: afterRotation },
              changed_by: 'actor-rot',
              changed_at: '2026-12-03T10:00:00Z',
            },
            {
              id: 'hist-rot-2',
              action: 'update',
              previous_data: { status: 'active', [unchangedKey]: stableValue },
              new_data: { status: 'active', [unchangedKey]: stableValue },
              changed_by: 'actor-rot',
              changed_at: '2026-12-03T09:00:00Z',
            },
          ],
          totalDocs: 2,
          page: 1,
          limit: 25,
          totalPages: 1,
          hasNextPage: false,
          hasPrevPage: false,
        }),
      ),
    );

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await resourcesCommand.parseAsync(['history', 'Project', 'proj-rotated'], { from: 'user' });

    const rendered = joinedConsoleOutput(logSpy);
    const [rotatedEntrySection, unchangedEntrySection] = rendered.split('hist-rot-2');
    expect(rotatedEntrySection).toContain(`${rotatedKey}: [redacted] -> "[redacted]"`);
    expect(rotatedEntrySection).not.toContain('no field changes');
    expect(unchangedEntrySection).toContain('no field changes');
    expect(unchangedEntrySection).not.toContain(`${unchangedKey}:`);
    expect(rendered).not.toContain(beforeRotation);
    expect(rendered).not.toContain(afterRotation);
    expect(rendered).not.toContain(stableValue);
  });
});

describe('published Object Type identifier matching', () => {
  test('keeps a legacy remote slug readable without deriving a replacement from its name', () => {
    const legacy = {
      name: 'GitHubConnection',
      slug: 'github-connection',
      properties: [],
      linkTypes: [],
      actions: [],
    };

    expect(matchPublishedType('github-connection', [legacy]).matchedType).toEqual(legacy);
    expect(matchPublishedType('custom-github-connection', [legacy]).matchedType).toBeUndefined();
  });
});
