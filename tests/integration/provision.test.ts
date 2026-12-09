/**
 * Integration tests for eai provision entra
 *
 * Tests the happy path, existing registration path, and HTTP error paths.
 * Uses MSW to intercept HTTP calls and in-process command invocation.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { mkdir, writeFile, readFile, stat, link } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { parse as parseDotenv } from 'dotenv';
import { loadEnvFile } from '../../src/lib/config.js';
import { createMockServer } from '../helpers/mock-server.js';
import { createTestEnvironment, type TestEnvironment } from '../helpers/test-env.js';
import { storeTokens, clearTokens } from '../../src/lib/auth.js';
import { provisionCommand } from '../../src/commands/provision.js';
import { getActiveProfile, setActiveProfile } from '../../src/lib/profile.js';
import { DEFAULT_PUBLIC_API_URL } from '../../src/lib/tenant-context.js';
import * as cloudEnv from '../../src/lib/cloud-env.js';

const exec = promisify(execFile);
const require = createRequire(import.meta.url);

const API_BASE = 'https://test-api.example.com';
const EU_API_BASE = 'https://api.eu.myenterprise.ai/public';
const PROFILE_API_BASE = 'https://profile-test.example.test/public';
const DEV_PROFILE_API_BASE = 'https://profile-dev.example.test/public';
const PROD_AUTH_TENANT_NAME = 'enterpriseaiplatform';
const PROD_AUTH_TENANT_ID = 'f3035369-5c1a-45f7-8ca5-5cb0ad291d26';
const PROD_AUTH_CLIENT_ID = 'd704bde5-fe36-44ff-9a26-221d53772dd0';
const EXAMPLE_AUTH_TENANT_NAME = 'example-ciam';
const EXAMPLE_AUTH_TENANT_ID = '00000000-0000-4000-8000-000000000001';
const EXAMPLE_PUBLIC_API_SCOPE = 'api://00000000-0000-4000-8000-000000000002/.default';
const EXAMPLE_CLI_CLIENT_ID = '00000000-0000-4000-8000-000000000003';
const TENANT_AUTH_ADDED = {
  tenant_authorization: {
    added: true,
    already_authorized: false,
    warning: null,
  },
};
const TENANT_AUTH_EXISTING = {
  tenant_authorization: {
    added: false,
    already_authorized: true,
    warning: null,
  },
};
const SIGNIN_READY = { signin_completeness: {
  graph_perms_added: true, publicapi_perms_added: true, consent_granted: true,
  publicapi_preauthorized: true, signin_flow_bound: true, signin_ready: true, warnings: [],
} };

function createJwt(payload: Record<string, string>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.signature`;
}

function setTestHome(dir: string): void {
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
}

async function setupProject(dir: string): Promise<void> {
  await mkdir(join(dir, 'src', 'eai.config'), { recursive: true });
  await writeFile(join(dir, 'src', 'eai.config', 'object-types.ts'), 'export const objectTypes = {};\n');
  await writeFile(
    join(dir, '.env.local'),
    `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\n`,
  );
}

async function storeTestTokens(
  dir: string,
  overrides?: Partial<Parameters<typeof storeTokens>[0]>,
): Promise<void> {
  setTestHome(dir);
  await storeTokens({
    accessToken: overrides?.accessToken ?? '<fixture-access-token>',
    refreshToken: '<fixture-refresh-token>',
    expiresAt: Date.now() + 3600000,
    upn: 'test@example.com',
    oid: 'test-oid',
    tenantId: PROD_AUTH_TENANT_ID,
    tenantName: PROD_AUTH_TENANT_NAME,
    clientId: PROD_AUTH_CLIENT_ID,
    activeTenantId: 'test-tenant-id',
    activeTenantName: 'Test Tenant',
    activeTenantSlug: 'test-tenant',
    publicApiUrl: API_BASE,
    membershipsCachedAt: Date.now(),
    ...overrides,
  });
}

function joinedConsoleOutput(...spies: Array<{ mock: { calls: unknown[][] } }>): string {
  return spies.flatMap((spy) => spy.mock.calls.flat()).join(' ');
}

function expectNoProvisionInternals(output: string): void {
  expect(output).not.toContain(API_BASE);
  expect(output).not.toContain('/v4/platform/provisioning/entra-apps');
  expect(output).not.toContain('POST ');
  expect(output).not.toContain('PublicAPI');
  expect(output).not.toContain('AdminAPI');
  expect(output).not.toContain('tenant_not_found');
  expect(output).not.toContain('test-tenant-id');
  expect(output).not.toContain('Tenant test-tenant-id was not found');
  expect(output).not.toContain('not implemented');
}

describe('eai provision entra', () => {
  let env: TestEnvironment;
  let mockServer: ReturnType<typeof createMockServer>;
  let originalCwd: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;
  let originalAccessToken: string | undefined;
  let originalProfile: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    originalAccessToken = process.env.EAI_ACCESS_TOKEN;
    originalProfile = getActiveProfile();

    env = await createTestEnvironment();
    mockServer = createMockServer();
    mockServer.start();

    process.env.EAI_ACCESS_TOKEN = '<fixture-access-token>';
    await mkdir(join(env.dir, '.eai'), { mode: 0o700 });
    await storeTestTokens(env.dir);
    await setupProject(env.dir);
    process.chdir(env.dir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    mockServer.stop();
    await clearTokens();
    setActiveProfile(originalProfile);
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
  });

  async function setupScopedProject(extra = ''): Promise<void> {
    await writeFile(join(env.dir, '.env.local'),
      `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=Display name\nEAI_APP_KEY=my-app\nEAI_PARENT_TENANT_ID=company\nEAI_TENANT_ID=runtime\nAUTH_URL=http://localhost:3002/my-app\n${extra}`);
  }

  function mockScopedAccess(options: { runtime?: string; member?: boolean; complete?: boolean; binding?: Record<string, unknown> } = {}): void {
    const runtime = options.runtime ?? 'runtime';
    mockServer.server.use(
      http.get(`${API_BASE}/v4/platform/tenants/runtime/apps/my-app/binding`, ({ request }) => {
        expect(new URL(request.url).searchParams.get('appTenantId')).toBe('company');
        return options.complete === false ? HttpResponse.json({ error: 'APP_ENROLLMENT_AMBIGUOUS' }, { status: 409 })
          : HttpResponse.json({ enrollmentId: 'enrollment', enrollmentOwnerTenantId: 'company', runtimeTenantId: runtime,
            appKey: 'my-app', bindingStatus: 'resolved', version: 1, bindingVersion: null,
            capabilities: { read: true, configure: true, readiness: true, source: true, deploy: true, delete: true, manageObjectTypes: true }, ...options.binding });
      }),
      http.get(`${API_BASE}/v4/identity/tenants`, () => HttpResponse.json({ tenants: options.member === false ? [] : [{
        id: runtime, displayName: 'App runtime', slug: 'app-runtime', isActive: true,
        roles: ['tenant-admin'], isTenantAdmin: true, homeRegion: 'au', hqCountryCode: 'AU', parentId: 'company',
      }] })),
    );
  }

  const scopedArgs = ['entra', '--company-tenant', 'company', '--app-key', 'my-app'];
  const localSigninBinding = { runtimeTenantId: 'runtime', enrollmentOwnerTenantId: 'company', enrollmentId: 'enrollment', appKey: 'my-app' };
  const registrationId = '11111111-1111-4111-8111-111111111111';
  const credentialKeyId = '22222222-2222-4222-8222-222222222222';
  const nextCredentialKeyId = '44444444-4444-4444-8444-444444444444';
  const readyReceipt = { registrationId, version: 1, stage: 'ready' };
  const issuedReceipt = { registrationId, version: 2, stage: 'credential-issued', credentialKeyId };
  function nativeProvisionResponse(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { app_name: 'my-app', tenant_id: 'runtime', client_id: 'app-client', client_secret: null, existing: true,
      objectId: '33333333-3333-4333-8333-333333333333', localSignin: readyReceipt, tenant_authorization: null, ...SIGNIN_READY, ...extra };
  }
  function nativeCredentialResponse(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { app_name: 'my-app', tenant_id: 'runtime', client_id: 'app-client', client_secret: '<fixture-native-secret>',
      credentialKeyId, localSignin: issuedReceipt, ...extra };
  }

  const nativeFailureCases = [
    { code: 'APP_SIGNIN_NOT_CONFIGURED', status: 422, guidance: 'not configured' },
    { code: 'APP_SIGNIN_CALLBACKS_INVALID', status: 422, guidance: 'callback' },
    { code: 'APP_SIGNIN_BINDING_MISMATCH', status: 409, guidance: 'binding' },
    { code: 'APP_SIGNIN_BINDING_NOT_FOUND', status: 409, guidance: 'binding' },
    { code: 'APP_IDENTITY_REGISTRATION_UNVERIFIED', status: 409, guidance: 'verified' },
    { code: 'APP_IDENTITY_PROVIDER_UNCERTAIN', status: 503, guidance: 'uncertain' },
    { code: 'APP_IDENTITY_CONFIGURATION_INCOMPLETE', status: 409, guidance: 'configuration' },
    { code: 'CIAM_USER_FLOW_CAPACITY_EXCEEDED', status: 409, guidance: '50 KB' },
    { code: 'APP_LOCAL_SECRET_OUTCOME_UNKNOWN', status: 503, guidance: 'uncertain' },
    { code: 'APP_LOCAL_SECRET_ALREADY_ISSUED', status: 409, guidance: 'already issued' },
    { code: 'APP_LOCAL_SECRET_REISSUE_CONFLICT', status: 409, guidance: 'current credential' },
    { code: 'APP_IDENTITY_OWNERSHIP_REQUIRED', status: 409, guidance: 'binding' },
  ];

  test.each(nativeFailureCases)('native $code displays static scoped recovery and the real registration reference', async ({ code, status, guidance }) => {
    await setupScopedProject('ENTRA_CLIENT_ID=app-client\nENTRA_CLIENT_SECRET=<fixture-preserved-secret>\n'); mockScopedAccess();
    const before = await readFile(join(env.dir, '.env.local'), 'utf8'); let rotations = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json({ error: code,
        message: 'PRIVATE_PROVIDER_SECRET /internal/graph', details: { registrationId } }, { status })),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => { rotations++; return HttpResponse.json({}); }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {}); const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    const output = joinedConsoleOutput(log, warn, error);
    expect(output).toContain(code); expect(output.toLowerCase()).toContain(guidance.toLowerCase());
    expect(output).toContain(`Registration reference: ${registrationId}`);
    expect(output).not.toContain('PRIVATE'); expect(output).not.toContain('/internal/graph');
    expect(output).not.toContain('maximum number of app registrations');
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toBe(before); expect(rotations).toBe(0);
    if (code === 'CIAM_USER_FLOW_CAPACITY_EXCEEDED') { expect(output).toContain('without rotating'); expect(output).toContain('stale'); }
  });

  test.each([undefined, 'not-a-uuid', 'req-invented', 'https://private.example/PRIVATE', 123])
  ('native capacity error never invents a registration reference from %j', async reference => {
    await setupScopedProject(); mockScopedAccess();
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json({ detail: {
      error: 'CIAM_USER_FLOW_CAPACITY_EXCEEDED', message: 'PRIVATE provider raw body', details: { registrationId: reference },
    } }, { status: 409 })));
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {}); const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync(scopedArgs, { from: 'user' })).rejects.toThrow('process.exit called');
    const output = joinedConsoleOutput(log, error);
    expect(output).toContain('CIAM_USER_FLOW_CAPACITY_EXCEEDED'); expect(output).not.toContain('Registration reference:'); expect(output).not.toContain('PRIVATE');
  });

  test('native credential uncertainty preserves the local journal and its real registration reference without another issuance', async () => {
    await setupScopedProject('ENTRA_CLIENT_ID=app-client\nENTRA_CLIENT_SECRET=<fixture-preserved-secret>\n'); mockScopedAccess();
    const before = await readFile(join(env.dir, '.env.local'), 'utf8'); let rotations = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json(nativeProvisionResponse({ localSignin: issuedReceipt }))),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => { rotations++; return HttpResponse.json({
        error: 'APP_LOCAL_SECRET_OUTCOME_UNKNOWN', message: 'PRIVATE provider detail', details: { registrationId },
      }, { status: 503 }); }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {}); const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--rotate-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    expect(rotations).toBe(1); expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toBe(before);
    expect(JSON.parse(await readFile(join(env.dir, '.env.credential.local'), 'utf8')).phase).toBe('pending');
    expect(joinedConsoleOutput(log, error)).toContain('APP_LOCAL_SECRET_OUTCOME_UNKNOWN');
    expect(joinedConsoleOutput(log, error)).toContain(`Registration reference: ${registrationId}`);
    expect(joinedConsoleOutput(log, error)).not.toContain('PRIVATE');
  });

  test('unknown identity code cannot nominate a registration reference or inject provider guidance', async () => {
    await setupScopedProject(); mockScopedAccess();
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json({
      error: 'APP_IDENTITY_UNRECOGNIZED_PRIVATE', message: 'PRIVATE provider body', details: { registrationId },
    }, { status: 409 })));
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {}); const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--debug'], { from: 'user' })).rejects.toThrow('process.exit called');
    const output = joinedConsoleOutput(log, error);
    expect(output).toContain('conflicted'); expect(output).not.toContain('Registration reference:'); expect(output).not.toContain('PRIVATE');
    expect(output).not.toContain('maximum number of app registrations');
  });

  test.each([false, true])('every current-enrollment provision carries native pins without a credential opt-in (implicit %s)', async implicit => {
    await setupScopedProject('ENTRA_CLIENT_ID=app-client\nENTRA_CLIENT_SECRET=<fixture-preserved-secret>\n');
    mockScopedAccess();
    let calls = 0;
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
      calls++;
      expect(await request.json()).toMatchObject({ tenant_id: 'runtime', app_name: 'my-app', require_app_binding: true, localSigninBinding });
      return HttpResponse.json(nativeProvisionResponse());
    }));
    await provisionCommand.parseAsync(implicit ? ['entra'] : scopedArgs, { from: 'user' });
    expect(calls).toBe(1);
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toContain('ENTRA_CLIENT_SECRET=<fixture-preserved-secret>');
  });

  test('scoped sign-in setup needs no parent configure, source, deploy or cleanup capability', async () => {
    await setupScopedProject('ENTRA_CLIENT_ID=app-client\nENTRA_CLIENT_SECRET=<fixture-preserved-secret>\n');
    mockScopedAccess({ binding: { capabilities: { read: true, configure: false, readiness: false, source: false,
      deploy: false, delete: false, manageObjectTypes: false } } });
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json(nativeProvisionResponse())));
    await provisionCommand.parseAsync(scopedArgs, { from: 'user' });
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toContain('ENTRA_CLIENT_SECRET=<fixture-preserved-secret>');
  });

  test.each([
    { label: 'empty current app key', extra: 'EAI_APP_KEY=\n', args: ['entra'] },
    { label: 'empty current owner', extra: 'EAI_PARENT_TENANT_ID=\n', args: ['entra'] },
    { label: 'empty explicit scope selectors', extra: '', args: ['entra', '--company-tenant', '', '--app-key', ''] },
  ])('$label cannot fall back to legacy provisioning', async ({ extra, args }) => {
    await setupProject(env.dir);
    await writeFile(join(env.dir, '.env.local'), `${await readFile(join(env.dir, '.env.local'), 'utf8')}${extra}`);
    let mutations = 0;
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => {
      mutations++; return HttpResponse.json({ client_id: 'fixture-legacy-client', client_secret: '<fixture-legacy-secret>' });
    }));
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync(args, { from: 'user' })).rejects.toThrow('process.exit called');
    expect(mutations).toBe(0);
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).not.toContain('ENTRA_CLIENT_SECRET=');
  });

  test('an empty explicit runtime pin is refused before any scoped mutation', async () => {
    await setupScopedProject('ENTRA_CLIENT_ID=app-client\nENTRA_CLIENT_SECRET=<fixture-preserved-secret>\n'); mockScopedAccess();
    let mutations = 0;
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => { mutations++; return HttpResponse.json(nativeProvisionResponse()); }));
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--tenant-id', ''], { from: 'user' })).rejects.toThrow('process.exit called');
    expect(mutations).toBe(0);
  });

  test('a current enrolled app resolves its native identity without a legacy display-name variable', async () => {
    await setupScopedProject('ENTRA_CLIENT_ID=app-client\nENTRA_CLIENT_SECRET=<fixture-preserved-secret>\n'); mockScopedAccess();
    const path = join(env.dir, '.env.local');
    await writeFile(path, (await readFile(path, 'utf8')).replace(/^NEXT_PUBLIC_APP_NAME=.*\n/m, ''));
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
      expect(await request.json()).toMatchObject({ app_name: 'my-app', localSigninBinding });
      return HttpResponse.json(nativeProvisionResponse());
    }));
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    await provisionCommand.parseAsync(['entra'], { from: 'user' });
    expect(await readFile(path, 'utf8')).toContain('ENTRA_CLIENT_SECRET=<fixture-preserved-secret>');
  });

  test.each([
    { label: 'missing enrollment', binding: { enrollmentId: undefined } },
    { label: 'crossed owner', binding: { enrollmentOwnerTenantId: 'other-company' } },
    { label: 'crossed app', binding: { appKey: 'other-app' } },
    { label: 'ambiguous', binding: { bindingStatus: 'ambiguous' } },
    { label: 'deleting', binding: { bindingStatus: 'deleting' } },
  ])('current native $label binding refuses every scoped mutation', async ({ binding }) => {
    await setupScopedProject('ENTRA_CLIENT_ID=app-client\nENTRA_CLIENT_SECRET=<fixture-preserved-secret>\n');
    mockScopedAccess({ binding });
    let mutations = 0;
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/*`, () => { mutations++; return HttpResponse.json({}); }));
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--rotate-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    expect(mutations).toBe(0);
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toContain('ENTRA_CLIENT_SECRET=<fixture-preserved-secret>');
  });

  test('a newly created scoped registration uses explicit local custody after the native journal ACK', async () => {
    await setupScopedProject(); mockScopedAccess();
    let issued = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json(nativeProvisionResponse({ existing: false }))),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, async ({ request }) => {
        issued++;
        expect(await request.json()).toEqual({ tenant_id: 'runtime', app_name: 'my-app', localSigninBinding, reissue: false });
        return HttpResponse.json(nativeCredentialResponse());
      }),
    );
    await provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' });
    expect(issued).toBe(1);
    const journal = JSON.parse(await readFile(join(env.dir, '.env.credential.local'), 'utf8'));
    expect(journal).toMatchObject({ localSigninBinding, registrationId, credentialKeyId, phase: 'complete' });
    expect(journal.secret).toBeUndefined();
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toContain('ENTRA_CLIENT_SECRET=<fixture-native-secret>');
  });

  test.each([
    ...['graph_perms_added', 'publicapi_perms_added', 'consent_granted', 'publicapi_preauthorized', 'signin_flow_bound', 'signin_ready']
      .map(field => ({ field, value: false, label: `false ${field}` })),
    { field: 'signin_flow_bound', value: undefined, label: 'missing native flow confirmation' },
    { field: 'signin_ready', value: undefined, label: 'missing native readiness confirmation' },
  ])('native sign-in setup refuses $label before credential issuance', async ({ field, value }) => {
    await setupScopedProject(); mockScopedAccess();
    let issued = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json(nativeProvisionResponse({
        ...TENANT_AUTH_EXISTING, signin_completeness: { ...SIGNIN_READY.signin_completeness, [field]: value },
      }))),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => { issued++; return HttpResponse.json(nativeCredentialResponse()); }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    expect(issued).toBe(0);
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).not.toContain('ENTRA_CLIENT_SECRET=');
  });

  test('scoped rotation uses the current native issued key rather than a stale local custody key', async () => {
    await setupScopedProject('ENTRA_CLIENT_ID=app-client\nENTRA_CLIENT_SECRET=<fixture-old-secret>\n'); mockScopedAccess();
    await writeFile(join(env.dir, '.env.credential.local'), JSON.stringify({ schema: 'eai.local_app_credential.v2', phase: 'complete',
      tenantId: 'runtime', appName: 'my-app', clientId: 'app-client', localSigninBinding, registrationId,
      credentialKeyId: '55555555-5555-4555-8555-555555555555', baseSha256: 'a'.repeat(64) }), { mode: 0o600 });
    let issued = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json(nativeProvisionResponse({ localSignin: issuedReceipt }))),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, async ({ request }) => {
        issued++;
        expect(await request.json()).toEqual({ tenant_id: 'runtime', app_name: 'my-app', localSigninBinding, reissue: true, expectedCredentialKeyId: credentialKeyId });
        return HttpResponse.json(nativeCredentialResponse({ credentialKeyId: nextCredentialKeyId,
          localSignin: { ...issuedReceipt, version: 3, credentialKeyId: nextCredentialKeyId } }));
      }),
    );
    await provisionCommand.parseAsync([...scopedArgs, '--rotate-secret'], { from: 'user' });
    expect(issued).toBe(1);
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toContain('ENTRA_CLIENT_SECRET=<fixture-native-secret>');
  });

  test('a fresh scoped registration without local opt-in requests explicit custody instead of reporting a missing server secret', async () => {
    await setupScopedProject(); mockScopedAccess();
    let issued = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json(nativeProvisionResponse({ existing: false }))),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => { issued++; return HttpResponse.json({}); }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync(scopedArgs, { from: 'user' })).rejects.toThrow('process.exit called');
    expect(issued).toBe(0);
    expect(joinedConsoleOutput(log, error)).toContain('--create-local-secret');
    expect(joinedConsoleOutput(log, error)).not.toContain('Platform returned a registration but no clientSecret');
  });

  test('missing local ACK for a native issued credential never causes an automatic additional credential', async () => {
    await setupScopedProject(); mockScopedAccess();
    let issued = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json(nativeProvisionResponse({ localSignin: issuedReceipt }))),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => { issued++; return HttpResponse.json({}); }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    await expect(provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    expect(issued).toBe(0);
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).not.toContain('ENTRA_CLIENT_SECRET=');
  });

  test('3796-cli-signin-receipt:AC-2 a credential call that failed before the platform began issuing can be retried without a reissue flag', async () => {
    await setupScopedProject(); mockScopedAccess();
    let issued = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json(nativeProvisionResponse())),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, async ({ request }) => {
        expect(await request.json()).toEqual({ tenant_id: 'runtime', app_name: 'my-app', localSigninBinding, reissue: false });
        if (++issued === 1) return HttpResponse.json({ error: 'EXTERNAL_SERVICE_ERROR' }, { status: 502 });
        return HttpResponse.json(nativeCredentialResponse());
      }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    expect(JSON.parse(await readFile(join(env.dir, '.env.credential.local'), 'utf8')).phase).toBe('pending');
    await provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' });
    expect(issued).toBe(2);
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toContain('ENTRA_CLIENT_SECRET=<fixture-native-secret>');
  });

  test('an explicit retry after a positively rejected first issue uses no invented expected key', async () => {
    await setupScopedProject(); mockScopedAccess();
    let issued = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json(nativeProvisionResponse({
        localSignin: issued ? { ...readyReceipt, version: 2, stage: 'blocked', providerOperation: 'credential-issue', failureCode: 'APP_IDENTITY_PROVIDER_REJECTED' } : readyReceipt,
      }))),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, async ({ request }) => {
        expect(await request.json()).toEqual({ tenant_id: 'runtime', app_name: 'my-app', localSigninBinding, reissue: false });
        if (++issued === 1) return HttpResponse.json({ detail: { error: 'APP_IDENTITY_PROVIDER_REJECTED' } }, { status: 502 });
        return HttpResponse.json(nativeCredentialResponse({ localSignin: { ...issuedReceipt, version: 3 } }));
      }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    await expect(provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    expect(issued).toBe(1);
    await provisionCommand.parseAsync([...scopedArgs, '--create-local-secret', '--reissue-local-secret'], { from: 'user' });
    expect(issued).toBe(2);
  });

  test('private scoped issued-secret recovery validates the fresh receipt and never issues another password', async () => {
    await setupScopedProject(); mockScopedAccess();
    const before = await readFile(join(env.dir, '.env.local'), 'utf8');
    let issued = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json(nativeProvisionResponse({ localSignin: issued ? issuedReceipt : readyReceipt }))),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, async () => {
        issued++;
        await writeFile(join(env.dir, '.env.local'), 'ENTRA_CLIENT_SECRET=<fixture-concurrent-secret>\n');
        return HttpResponse.json(nativeCredentialResponse());
      }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    await writeFile(join(env.dir, '.env.local'), before);
    await provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' });
    expect(issued).toBe(1);
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toContain('ENTRA_CLIENT_SECRET=<fixture-native-secret>');
  });

  const invalidReturnedScopes = [
    { label: 'newline injection', scopes: ['openid\nINJECTED_SCOPE=true'] },
    { label: 'carriage return', scopes: ['openid\rINJECTED_SCOPE=true'] },
    { label: 'embedded space', scopes: ['openid profile'] },
    { label: 'control character', scopes: ['openid\u0000'] },
    { label: 'quote', scopes: ['invalid"scope'] },
    { label: 'backslash', scopes: ['invalid\\scope'] },
    { label: 'dotenv expansion', scopes: ['api://fixture/price$unit'] },
    { label: 'dotenv braced expansion', scopes: ['api://fixture/price${unit}'] },
    { label: 'dotenv double dollar', scopes: ['api://fixture/price$$unit'] },
    { label: 'long token', scopes: ['x'.repeat(2049)] },
    { label: 'too many tokens', scopes: Array.from({ length: 65 }, () => 'openid') },
    { label: 'aggregate bound', scopes: Array.from({ length: 64 }, () => 'x'.repeat(300)) },
    { label: 'present null', scopes: null },
    { label: 'non-array', scopes: 'openid' },
    { label: 'numeric member', scopes: ['openid', 7] },
    { label: 'empty member', scopes: ['openid', ''] },
    { label: 'whitespace member', scopes: ['openid', '  '] },
  ];

  test.each(['new', 'existing-recovery', 'existing-issuance'].flatMap(branch =>
    invalidReturnedScopes.map(value => ({ branch, ...value }))))
  ('provision scope metadata refuses $label before credential writes ($branch)', async ({ branch, scopes }) => {
    await setupScopedProject('ENTRA_SCOPES="openid legacy_scope"\nAUTH_SECRET=fixture-auth-secret\n');
    await writeFile(join(env.dir, '.env'), 'UNRELATED=fixture-preserved\n');
    mockScopedAccess();
    const before = await readFile(join(env.dir, '.env.local'), 'utf8');
    const beforeBase = await readFile(join(env.dir, '.env'), 'utf8');
    const cloud = vi.spyOn(cloudEnv, 'pullCloudEnvValues').mockResolvedValue({
      store: 'fixture-store', patches: { ENTRA_CLIENT_ID: 'app-client', ENTRA_CLIENT_SECRET: '<fixture-recovered-secret>' }, secretRefs: [],
    });
    let calls = 0;
    let issued = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
        calls++;
        expect(await request.json()).toMatchObject({ tenant_id: 'runtime', app_name: 'my-app', idempotent: true });
        return HttpResponse.json(nativeProvisionResponse({ existing: branch !== 'new', scopes, ...TENANT_AUTH_ADDED }));
      }),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => {
        issued++;
        return HttpResponse.json({ app_name: 'my-app', tenant_id: 'runtime', client_id: 'app-client', client_secret: '<fixture-issued-secret>' });
      }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const command = provisionCommand.commands.find(value => value.name() === 'entra')!;
    const saved = { ...command.opts() };
    try {
      await expect(provisionCommand.parseAsync([...scopedArgs,
        ...(branch === 'existing-issuance' ? ['--create-local-secret'] : [])], { from: 'user' })).rejects.toThrow();
      expect(calls).toBe(1);
      expect(issued).toBe(0);
      expect(cloud).not.toHaveBeenCalled();
      expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toBe(before);
      expect(await readFile(join(env.dir, '.env'), 'utf8')).toBe(beforeBase);
    } finally {
      for (const key of Object.keys(command.opts())) command.setOptionValue(key, saved[key]);
    }
  });

  test.each([false, true].flatMap(existing => [
    { label: 'complete scopes', scopes: ['openid', 'profile', 'email', 'offline_access', 'api://fixture-public/access_token'] },
    { label: 'literal hash', scopes: ['openid', 'fixture_scope#literal'] },
    { label: 'empty legacy', scopes: [] },
    { label: 'absent legacy', scopes: undefined },
  ].map(value => ({ existing, ...value }))))
  ('provision scope metadata retains literal loader equality for $label (existing $existing)', async ({ existing, scopes }) => {
    await setupScopedProject(`ENTRA_SCOPES="openid legacy_scope"\nAUTH_SECRET=fixture-auth-secret\n${existing
      ? 'ENTRA_CLIENT_ID=app-client\nENTRA_CLIENT_SECRET=<fixture-original-secret>\n' : ''}`);
    mockScopedAccess();
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
      HttpResponse.json(nativeProvisionResponse({ existing, scopes, ...TENANT_AUTH_ADDED }))),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => HttpResponse.json(nativeCredentialResponse({ client_secret: '<fixture-new-secret>' }))));
    await provisionCommand.parseAsync(existing ? scopedArgs : [...scopedArgs, '--create-local-secret'], { from: 'user' });
    const text = await readFile(join(env.dir, '.env.local'), 'utf8');
    const parsed = parseDotenv(text);
    const expected = scopes?.length ? scopes.join(' ') : 'openid legacy_scope';
    const loaded = await exec(process.execPath, ['-e', `
      const loaded = require(process.argv[1]).loadEnvConfig(process.argv[2], true, {
        info() {}, error() { throw new Error('Fixture environment load failed'); }
      });
      console.log(JSON.stringify(loaded.combinedEnv.ENTRA_SCOPES));
    `, require.resolve('@next/env'), env.dir], {
      timeout: 5_000,
      env: { NODE_ENV: 'development', ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    });
    expect(JSON.parse(loaded.stdout)).toBe(expected);
    expect(parsed.ENTRA_SCOPES).toBe(expected);
    expect((await loadEnvFile(env.dir)).ENTRA_SCOPES).toBe(expected);
    expect(parsed.ENTRA_CLIENT_ID).toBe('app-client');
    expect(parsed.ENTRA_CLIENT_SECRET).toBe(existing ? '<fixture-original-secret>' : '<fixture-new-secret>');
    expect(parsed.AUTH_SECRET).toBe('fixture-auth-secret');
    expect(parsed).not.toHaveProperty('INJECTED_SCOPE');
  });

  test('explicit scoped local setup issues one credential for a fresh existing-app folder without Azure access', async () => {
    await setupScopedProject();
    mockScopedAccess();
    const cloud = vi.spyOn(cloudEnv, 'pullCloudEnvValues').mockRejectedValue(new Error('Azure is not configured'));
    let issued = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json(nativeProvisionResponse({ scopes: ['openid', 'fixture_scope#literal'], localSignin: issued ? issuedReceipt : readyReceipt }))),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, async ({ request }) => {
        issued++;
        expect(await request.json()).toEqual({ tenant_id: 'runtime', app_name: 'my-app', localSigninBinding, reissue: false });
        return HttpResponse.json(nativeCredentialResponse({ client_secret: '<fixture-private-local-secret>' }));
      }),
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const args = [...scopedArgs, '--create-local-secret'];
    await provisionCommand.parseAsync(args, { from: 'user' });
    const content = await readFile(join(env.dir, '.env.local'), 'utf8');
    expect(content).toContain('ENTRA_CLIENT_ID=app-client');
    expect(content).toContain('ENTRA_CLIENT_SECRET=<fixture-private-local-secret>');
    expect(content).toContain('EAI_TENANT_ID=runtime');
    expect(content).toContain('NEXT_PUBLIC_EAI_TENANT_ID=runtime');
    expect(parseDotenv(content).ENTRA_SCOPES).toBe('openid fixture_scope#literal');
    expect((await loadEnvFile(env.dir)).ENTRA_SCOPES).toBe('openid fixture_scope#literal');
    if (process.platform !== 'win32') expect((await stat(join(env.dir, '.env.local'))).mode & 0o777).toBe(0o600);
    await provisionCommand.parseAsync(args, { from: 'user' });
    expect(issued).toBe(1);
    expect(cloud).not.toHaveBeenCalled();
    expect((await readFile(join(env.dir, '.env.local'), 'utf8')).trimEnd()).toBe(content.trimEnd());
    expect(joinedConsoleOutput(log, error)).not.toContain('<fixture-private-local-secret>');
  });

  test.each([
    ['foreign app', { app_name: 'other-app', client_id: 'app-client', tenant_id: 'runtime', client_secret: '<fixture-secret>' }],
    ['absent app proof', { client_id: 'app-client', tenant_id: 'runtime', client_secret: '<fixture-secret>' }],
    ['foreign client', { app_name: 'my-app', client_id: 'other-client', tenant_id: 'runtime', client_secret: '<fixture-secret>' }],
    ['foreign tenant', { app_name: 'my-app', client_id: 'app-client', tenant_id: 'other-runtime', client_secret: '<fixture-secret>' }],
    ['absent tenant', { app_name: 'my-app', client_id: 'app-client', client_secret: '<fixture-secret>' }],
    ['absent secret', { app_name: 'my-app', client_id: 'app-client', tenant_id: 'runtime' }],
  ])('scoped local credential setup refuses %s without persisting the issuer response', async (_label, response) => {
    await setupScopedProject(); mockScopedAccess();
    const before = await readFile(join(env.dir, '.env.local'), 'utf8');
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json(nativeProvisionResponse())),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => HttpResponse.json({ credentialKeyId, localSignin: issuedReceipt, ...response })),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toBe(before);
    expect(joinedConsoleOutput(log, error)).not.toContain('<fixture-secret>');
  });

  test.each(['missing scope', 'missing issuer tenant', 'missing app proof', 'crossed app proof', 'incomplete sign-in', 'local drift'])('scoped local credential setup refuses %s before issuance', async (failure) => {
    await setupScopedProject(); mockScopedAccess();
    if (failure === 'missing scope') await setupProject(env.dir);
    let issued = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async () => {
        if (failure === 'local drift') await writeFile(join(env.dir, '.env.local'), 'ENTRA_CLIENT_SECRET=<fixture-concurrent-secret>\n');
        return HttpResponse.json({ ...(failure === 'missing app proof' ? {} : { app_name: failure === 'crossed app proof' ? 'other-app' : 'my-app' }), ...(failure === 'missing issuer tenant' ? {} : { tenant_id: 'runtime' }), client_id: 'app-client', existing: true,
          objectId: '33333333-3333-4333-8333-333333333333', localSignin: readyReceipt,
          ...TENANT_AUTH_EXISTING, ...(failure === 'incomplete sign-in' ? {} : SIGNIN_READY) });
      }),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => { issued++; return HttpResponse.json({}); }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    const args = failure === 'missing scope' ? ['entra', '--create-local-secret'] : [...scopedArgs, '--create-local-secret'];
    await expect(provisionCommand.parseAsync(args, { from: 'user' })).rejects.toThrow('process.exit called');
    expect(issued).toBe(0);
    const content = await readFile(join(env.dir, '.env.local'), 'utf8');
    if (failure === 'local drift') expect(content).toBe('ENTRA_CLIENT_SECRET=<fixture-concurrent-secret>\n');
    else expect(content).not.toContain('ENTRA_CLIENT_SECRET=');
  });

  test('scoped local setup preserves a concurrently restored secret after an issuance response', async () => {
    await setupScopedProject(); mockScopedAccess();
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json(nativeProvisionResponse())),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, async () => {
        await writeFile(join(env.dir, '.env.local'), 'ENTRA_CLIENT_SECRET=<fixture-concurrent-secret>\n');
        return HttpResponse.json(nativeCredentialResponse({ client_secret: '<fixture-issued-secret>' }));
      }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toBe('ENTRA_CLIENT_SECRET=<fixture-concurrent-secret>\n');
  });

  test.each([403, 503])('scoped local setup preserves the fresh folder on issuer %s without retry', async (status) => {
    await setupScopedProject(); mockScopedAccess();
    const before = await readFile(join(env.dir, '.env.local'), 'utf8');
    let calls = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json(nativeProvisionResponse())),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => {
        calls++; return HttpResponse.json({ detail: 'unavailable' }, { status });
      }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    expect(calls).toBe(1);
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toBe(before);
  });

  test('scoped setup refuses a provider secret without the native credential journal acknowledgement', async () => {
    await setupScopedProject(); mockScopedAccess();
    let issued = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json(nativeProvisionResponse({ client_secret: '<fixture-first-secret>', existing: false }))),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => { issued++; return HttpResponse.json({}); }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' })).rejects.toThrow('process.exit called');
    expect(issued).toBe(0);
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).not.toContain('ENTRA_CLIENT_SECRET=');
  });

  test('scoped setup binds the enrolled runtime and callback despite a different cached workspace', async () => {
    await setupScopedProject();
    mockScopedAccess();
    let requestBody: unknown;
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
      requestBody = await request.json();
      return HttpResponse.json(nativeProvisionResponse({ existing: false }));
    }), http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => HttpResponse.json(nativeCredentialResponse({ client_secret: '<fixture-new-app-secret>' }))));
    await provisionCommand.parseAsync([...scopedArgs, '--create-local-secret'], { from: 'user' });
    expect(requestBody).toEqual({ tenant_id: 'runtime', app_name: 'my-app', idempotent: true,
      redirect_uris: ['http://localhost:3002/my-app/api/auth/callback/microsoft-entra-id'], require_app_binding: true, localSigninBinding });
    const content = await readFile(join(env.dir, '.env.local'), 'utf8');
    expect(content).toContain('ENTRA_CLIENT_ID=app-client');
    expect(content).toContain('ENTRA_CLIENT_SECRET=<fixture-new-app-secret>');
    expect(content).toContain('AUTH_URL=http://localhost:3002/my-app');
    expect(content).toContain('EAI_TENANT_ID=runtime');
    expect(content).toContain('NEXT_PUBLIC_EAI_TENANT_ID=runtime');
    if (process.platform !== 'win32') expect((await stat(join(env.dir, '.env.local'))).mode & 0o777).toBe(0o600);
  });

  test('scoped retry confirms the same registration without rotating or replacing its local secret', async () => {
    await setupScopedProject('ENTRA_CLIENT_ID=app-client\nENTRA_CLIENT_SECRET=<fixture-original-secret>\n');
    mockScopedAccess();
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
      const body = await request.json();
      expect(body).toMatchObject({ tenant_id: 'runtime', app_name: 'my-app', idempotent: true });
      expect(body).not.toHaveProperty('rotate_secret');
      return HttpResponse.json(nativeProvisionResponse());
    }));
    const cloud = vi.spyOn(cloudEnv, 'pullCloudEnvValues');
    await provisionCommand.parseAsync(scopedArgs, { from: 'user' });
    expect(cloud).not.toHaveBeenCalled();
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toContain('ENTRA_CLIENT_SECRET=<fixture-original-secret>');
  });

  test.each([true, false])('scoped missing-secret recovery accepts only the exact registered client (match %s)', async (matches) => {
    await setupScopedProject();
    mockScopedAccess();
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
      HttpResponse.json(nativeProvisionResponse())));
    vi.spyOn(cloudEnv, 'pullCloudEnvValues').mockResolvedValue({ store: 'configured-store', secretRefs: [],
      patches: { ENTRA_CLIENT_ID: matches ? 'app-client' : 'different-client', ENTRA_CLIENT_SECRET: '<fixture-stored-secret>', AUTH_URL: 'https://unrelated.example' } });
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    if (matches) await provisionCommand.parseAsync(scopedArgs, { from: 'user' });
    else await expect(provisionCommand.parseAsync(scopedArgs, { from: 'user' })).rejects.toThrow('process.exit called');
    const content = await readFile(join(env.dir, '.env.local'), 'utf8');
    expect(content.includes('ENTRA_CLIENT_SECRET=<fixture-stored-secret>')).toBe(matches);
    expect(content).toContain('AUTH_URL=http://localhost:3002/my-app');
    expect(joinedConsoleOutput(log, error)).not.toContain('<fixture-stored-secret>');
    if (!matches) expect(exit).toHaveBeenCalledWith(1);
  });

  test.each([
    ['missing scope pair', ['entra', '--company-tenant', 'company'], {}],
    ['foreign app', [...scopedArgs.slice(0, -1), 'foreign-app'], {}],
    ['foreign runtime', [...scopedArgs, '--tenant-id', 'foreign-runtime'], {}],
    ['deauthorization', [...scopedArgs, '--deauthorize', '--force'], {}],
    ['missing membership', scopedArgs, { member: false }],
    ['incomplete enrollment', scopedArgs, { complete: false }],
  ])('scoped setup refuses %s before any provisioning mutation', async (_case, args, access) => {
    await setupScopedProject();
    mockScopedAccess(access);
    let calls = 0;
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => { calls++; return HttpResponse.json({}); }));
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync(args, { from: 'user' })).rejects.toThrow('process.exit called');
    expect(calls).toBe(0);
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).not.toContain('ENTRA_CLIENT_SECRET=');
  });

  test('scoped setup refuses a hard-linked environment file before enrollment or provisioning', async () => {
    await setupScopedProject();
    await link(join(env.dir, '.env.local'), join(env.dir, 'foreign-env'));
    let requests = 0;
    mockServer.server.use(http.all(`${API_BASE}/*`, () => { requests++; return HttpResponse.json({}); }));
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync(scopedArgs, { from: 'user' })).rejects.toThrow('process.exit called');
    expect(requests).toBe(0);
    expect(await readFile(join(env.dir, 'foreign-env'), 'utf8')).not.toContain('ENTRA_CLIENT_SECRET=');
  });

  test.each([undefined, null])('scoped setup retains the existing local credential but fails missing native sign-in status %#', async (summary) => {
    await setupScopedProject('ENTRA_CLIENT_ID=app-client\nENTRA_CLIENT_SECRET=<fixture-preserved-secret>\n');
    mockScopedAccess();
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
      HttpResponse.json(nativeProvisionResponse({ signin_completeness: summary }))));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync(scopedArgs, { from: 'user' })).rejects.toThrow('process.exit called');
    expect(exit).toHaveBeenCalledWith(1);
    expect(joinedConsoleOutput(log, error)).toContain('could not confirm complete sign-in');
    expect(joinedConsoleOutput(log, error)).not.toContain('<fixture-preserved-secret>');
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toContain('ENTRA_CLIENT_SECRET=<fixture-preserved-secret>');
  });

  test.each([
    { label: 'stable user-flow capacity marker', warnings: ['signin_flow_capacity_exceeded'], expected: '50 KB' },
    { label: 'user-flow capacity', warnings: ['signin_flow_bind_failed: provider exceeded maximum size of 50KB PRIVATE'], expected: '50 KB' },
    { label: 'user-flow binding', warnings: ['signin_flow_bind_failed: PRIVATE'], expected: 'repair that flow binding' },
  ])('reports $label without confusing it with delegated permissions or rotating credentials', async ({ warnings, expected }) => {
    await setupScopedProject('ENTRA_CLIENT_ID=app-client\nENTRA_CLIENT_SECRET=<fixture-preserved-secret>\n');
    mockScopedAccess();
    let issued = 0;
    let rechecks = 0;
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => {
        const complete = rechecks++ > 0;
        return HttpResponse.json(nativeProvisionResponse({
        signin_completeness: complete ? SIGNIN_READY.signin_completeness : { ...SIGNIN_READY.signin_completeness, signin_flow_bound: false, signin_ready: false, warnings },
      })); }),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => { issued++; return HttpResponse.json({}); }),
    );
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync([...scopedArgs, '--force'], { from: 'user' })).rejects.toThrow('process.exit called');
    const output = joinedConsoleOutput(log, warn, error);
    expect(output).toContain(expected);
    expect(output).toContain('eai provision entra --company-tenant company --app-key my-app --tenant-id runtime --force');
    expect(output).not.toContain('AADSTS650057');
    expect(output).not.toContain('PRIVATE');
    await provisionCommand.parseAsync([...scopedArgs, '--force'], { from: 'user' });
    expect(rechecks).toBe(2);
    expect(issued).toBe(0);
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toContain('ENTRA_CLIENT_SECRET=<fixture-preserved-secret>');
  });

  test('scoped setup refuses a response for a different runtime before writing credentials', async () => {
    await setupScopedProject();
    mockScopedAccess();
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
      HttpResponse.json({ tenant_id: 'foreign-runtime', client_id: 'foreign-client', client_secret: '<fixture-foreign-secret>', existing: false, ...TENANT_AUTH_ADDED, ...SIGNIN_READY })));
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync(scopedArgs, { from: 'user' })).rejects.toThrow('process.exit called');
    const content = await readFile(join(env.dir, '.env.local'), 'utf8');
    expect(content).not.toContain('foreign-runtime');
    expect(content).not.toContain('foreign-client');
    expect(content).not.toContain('<fixture-foreign-secret>');
  });

  test('happy path: writes ENTRA_CLIENT_ID and ENTRA_CLIENT_SECRET to .env.local', { timeout: 10000 }, async () => {
    let requestBody: unknown;

    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          client_id: 'cid-1',
          client_secret: '<fixture-client-secret>',
          existing: false,
          ...TENANT_AUTH_ADDED,
        });
      }),
    );

    await provisionCommand.parseAsync(['entra'], { from: 'user' });

    expect(requestBody).toEqual({
      tenant_id: 'test-tenant-id',
      app_name: 'my-app',
      redirect_uris: ['http://localhost:3000/api/auth/callback/microsoft-entra-id'],
      idempotent: true,
    });

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).toContain('ENTRA_CLIENT_ID=cid-1');
    expect(content).toContain('ENTRA_CLIENT_SECRET=<fixture-client-secret>');
    expect(content).toContain('AUTH_URL=http://localhost:3000');
    expect(content).toContain('NEXTAUTH_URL=http://localhost:3000');
    expect(content).toContain('AUTH_TRUST_HOST=true');
    expect(content).toContain('NEXT_PUBLIC_APP_NAME=my-app');
  });

  test('--redirect-uri registers deployed callbacks alongside the local one', { timeout: 10000 }, async () => {
    let requestBody: unknown;
    const deployed = 'https://abc.com/api/auth/callback/microsoft-entra-id';

    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          client_id: 'cid-1',
          client_secret: '<fixture-client-secret>',
          existing: false,
          ...TENANT_AUTH_ADDED,
        });
      }),
    );

    await provisionCommand.parseAsync(['entra', '--redirect-uri', deployed], { from: 'user' });

    expect(requestBody).toEqual({
      tenant_id: 'test-tenant-id',
      app_name: 'my-app',
      redirect_uris: ['http://localhost:3000/api/auth/callback/microsoft-entra-id', deployed],
      idempotent: true,
    });

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).toContain(
      `ENTRA_REDIRECT_URIS=http://localhost:3000/api/auth/callback/microsoft-entra-id ${deployed}`,
    );
  });

  describe('company sign-in (3796-apps-sso-cli:AC-1)', () => {
    function mockProvision(response: Record<string, unknown>): { body?: Record<string, unknown> } {
      const seen: { body?: Record<string, unknown> } = {};
      mockServer.server.use(
        http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
          seen.body = await request.json() as Record<string, unknown>;
          return HttpResponse.json({ client_id: 'cid-1', client_secret: '<fixture-client-secret>', existing: false,
            ...TENANT_AUTH_ADDED, ...response });
        }),
      );
      return seen;
    }

    test('3796-apps-sso-cli:AC-1 --company-sign-in asks for the company sign-in page and records the app setting', { timeout: 10000 }, async () => {
      const seen = mockProvision({ companySignIn: true });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      await provisionCommand.parseAsync(['entra', '--company-sign-in'], { from: 'user' });

      expect(seen.body).toMatchObject({ app_name: 'my-app', companySignIn: true });
      expect(parseDotenv(await readFile(join(env.dir, '.env.local'), 'utf-8')).EAI_COMPANY_SIGN_IN_ENABLED).toBe('true');
      expect(joinedConsoleOutput(log)).toContain('Sign-in page: company sign-in');
      expect(joinedConsoleOutput(log)).toContain('gh variable set EAI_COMPANY_SIGN_IN_ENABLED --body true');
    });

    function mockMove(status: number, body: Record<string, unknown>): { bodies: unknown[]; provisioned: number } {
      const seen = { bodies: [] as unknown[], provisioned: 0 };
      mockServer.server.use(
        http.post(`${API_BASE}/v4/platform/tenants/test-tenant-id/apps/my-app/signin-flow`, async ({ request }) => {
          seen.bodies.push(await request.json());
          return HttpResponse.json(body, { status });
        }),
        http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => { seen.provisioned++; return HttpResponse.json({}); }),
      );
      return seen;
    }

    async function setupExistingApp(extra = ''): Promise<void> {
      await writeFile(join(env.dir, '.env.local'),
        `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\nENTRA_CLIENT_ID=cid-1\n${extra}`);
    }

    test.each([true, false])('3796-apps-sso-cli:AC-5 an app with sign-in moves to companySignIn=%s and records it only when confirmed', async (companySignIn) => {
      await setupExistingApp(companySignIn ? '' : 'EAI_COMPANY_SIGN_IN_ENABLED=true\n');
      const seen = mockMove(200, { tenantId: 'test-tenant-id', appKey: 'my-app', companySignIn, applications: [] });
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      await provisionCommand.parseAsync(['entra', companySignIn ? '--company-sign-in' : '--no-company-sign-in'], { from: 'user' });

      expect(seen.bodies).toEqual([{ companySignIn }]);
      expect(seen.provisioned).toBe(0);
      expect(parseDotenv(await readFile(join(env.dir, '.env.local'), 'utf-8')).EAI_COMPANY_SIGN_IN_ENABLED).toBe(String(companySignIn));
      expect(joinedConsoleOutput(log)).toContain(companySignIn ? 'Sign-in page: company sign-in' : 'Sign-in page: standard EAI sign-in');
      expect(joinedConsoleOutput(log)).toContain(`gh variable set EAI_COMPANY_SIGN_IN_ENABLED --body ${companySignIn}`);
    });

    test.each([
      ['--redirect-uri', 'https://app.example.test/api/auth/callback/microsoft-entra-id'],
      ['--force'],
      ['--rotate-secret'],
      ['--deauthorize'],
      ['--create-local-secret'],
    ])('3796-apps-sso-cli:AC-5 a page move with %s on an app with sign-in is refused before any change', async (...extra) => {
      await setupExistingApp();
      const before = await readFile(join(env.dir, '.env.local'), 'utf-8');
      const seen = mockMove(200, { companySignIn: true });
      vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'log').mockImplementation(() => {});

      await expect(provisionCommand.parseAsync(['entra', '--company-sign-in', ...extra], { from: 'user' }))
        .rejects.toThrow('process.exit called');

      expect(process.exit).toHaveBeenCalledWith(1);
      expect(joinedConsoleOutput(error)).toContain('Run the sign-in page move on its own');
      expect(seen.bodies).toEqual([]);
      expect(seen.provisioned).toBe(0);
      expect(await readFile(join(env.dir, '.env.local'), 'utf-8')).toBe(before);
    });

    test('3796-apps-sso-cli:AC-6 a refused move shows its known code and next step', async () => {
      const code = 'APP_REGISTRATION_OWNERSHIP_UNVERIFIED';
      await setupExistingApp();
      mockMove(409, { error: code, message: 'PRIVATE upstream text' });
      vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      await expect(provisionCommand.parseAsync(['entra', '--company-sign-in'], { from: 'user' })).rejects.toThrow('process.exit called');

      const output = joinedConsoleOutput(error, log);
      expect(output).toContain(`[${code}]`);
      expect(output).toContain('Ask EAI support to check it before retrying');
      expect(output).not.toContain('The outcome is unknown');
      expect(output).not.toContain('PRIVATE');
    });

    test('3796-apps-sso-cli:AC-6 a refused first-time company sign-in shows the code and its next step', { timeout: 10000 }, async () => {
      mockServer.server.use(
        http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => HttpResponse.json(
          { detail: { error: 'COMPANY_SIGN_IN_APPS_DISABLED', message: 'PRIVATE upstream text' } }, { status: 422 })),
      );
      vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      await expect(provisionCommand.parseAsync(['entra', '--company-sign-in'], { from: 'user' })).rejects.toThrow('process.exit called');

      const output = joinedConsoleOutput(error, log);
      expect(output).toContain('COMPANY_SIGN_IN_APPS_DISABLED');
      expect(output).toContain("isn't switched on in this environment yet, so nothing was created or changed");
      expect(output).toContain('eai provision entra --no-company-sign-in');
      expect(output).not.toContain('keeps the standard');
      expect(output).not.toContain('PRIVATE');
    });

    test.each([
      { name: 'an unrecognised 5xx answer', respond: () => HttpResponse.json({ error: 'DOWNSTREAM_TIMEOUT' }, { status: 504 }) },
      { name: 'an unrecognised 409 answer', respond: () => HttpResponse.json({ error: 'APP_IDENTITY_REGISTRATION_CONCURRENT_CHANGE' }, { status: 409 }) },
      { name: 'no answer', respond: () => HttpResponse.error() },
    ])('3796-apps-sso-cli:AC-6 after $name the move outcome is reported as unknown', async ({ respond }) => {
      await setupExistingApp();
      const before = await readFile(join(env.dir, '.env.local'), 'utf-8');
      mockServer.server.use(http.post(`${API_BASE}/v4/platform/tenants/test-tenant-id/apps/my-app/signin-flow`, respond));
      vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      await expect(provisionCommand.parseAsync(['entra', '--company-sign-in'], { from: 'user' })).rejects.toThrow('process.exit called');

      const output = joinedConsoleOutput(error, log);
      expect(output).toContain('The outcome is unknown');
      expect(output).toContain('Run the same command again');
      expect(output).not.toContain('stays on its current sign-in page');
      expect(await readFile(join(env.dir, '.env.local'), 'utf-8')).toBe(before);
    });

    test('3796-apps-sso-cli:AC-1 the scoped sign-in path sends companySignIn with its binding and records the setting', async () => {
      await setupScopedProject(); mockScopedAccess();
      let provisionBody: unknown;
      mockServer.server.use(
        http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
          provisionBody = await request.json();
          return HttpResponse.json(nativeProvisionResponse({ existing: false, companySignIn: true }));
        }),
        http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/app-client/rotate-secret`, () => HttpResponse.json(nativeCredentialResponse())),
      );
      vi.spyOn(console, 'log').mockImplementation(() => {});

      await provisionCommand.parseAsync([...scopedArgs, '--create-local-secret', '--company-sign-in'], { from: 'user' });

      expect(provisionBody).toMatchObject({ app_name: 'my-app', localSigninBinding, require_app_binding: true, companySignIn: true });
      expect(parseDotenv(await readFile(join(env.dir, '.env.local'), 'utf-8')).EAI_COMPANY_SIGN_IN_ENABLED).toBe('true');
    });

    test('3796-apps-sso-cli:AC-1 a recorded company sign-in setting keeps the app on that page when re-run', { timeout: 10000 }, async () => {
      await writeFile(join(env.dir, '.env.local'),
        `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\nEAI_COMPANY_SIGN_IN_ENABLED=true\n`);
      const seen = mockProvision({ companySignIn: true });
      vi.spyOn(console, 'log').mockImplementation(() => {});

      await provisionCommand.parseAsync(['entra'], { from: 'user' });

      expect(seen.body).toMatchObject({ companySignIn: true });
    });

    test('3796-apps-sso-cli:AC-1 an unconfirmed request says the app may still be on the standard page', { timeout: 10000 }, async () => {
      mockProvision({});
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await provisionCommand.parseAsync(['entra', '--company-sign-in'], { from: 'user' });

      const output = joinedConsoleOutput(log, warn);
      expect(output).toContain('did not confirm company sign-in');
      expect(output).not.toContain('Sign-in page: company sign-in');
    });

    test.each([
      [{ signinFlow: 'Apps-Company-SSO', ...SIGNIN_READY }, true],
      [{ signinFlow: 'Apps-Company-SSO', signin_completeness: { ...SIGNIN_READY.signin_completeness, signin_flow_bound: false } }, false],
      [{ signinFlow: 'Login', signinFlowNote: 'This app stays on the Login sign-in flow.', ...SIGNIN_READY }, false],
    ])('3796-cli-signin-receipt:AC-1 the platform answer %j confirms company sign-in: %s', { timeout: 10000 }, async (answer, confirmed) => {
      mockProvision(answer);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);

      // A failed bind ends in the existing "wiring incomplete" exit; the page report comes first.
      await provisionCommand.parseAsync(['entra', '--company-sign-in'], { from: 'user' }).catch(() => {});

      expect(exit.mock.calls.length > 0).toBe(answer.signin_completeness.signin_flow_bound === false);
      const output = joinedConsoleOutput(log, warn);
      expect(output.includes('Sign-in page: company sign-in')).toBe(confirmed);
      expect(output.includes('did not confirm company sign-in')).toBe(!confirmed);
    });

    test('3796-apps-sso-cli:AC-1 without the flag the request is unchanged and the standard page is reported', { timeout: 10000 }, async () => {
      const seen = mockProvision({});
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      await provisionCommand.parseAsync(['entra'], { from: 'user' });

      expect(seen.body).not.toHaveProperty('companySignIn');
      expect(parseDotenv(await readFile(join(env.dir, '.env.local'), 'utf-8'))).not.toHaveProperty('EAI_COMPANY_SIGN_IN_ENABLED');
      expect(joinedConsoleOutput(log)).toContain('Sign-in page: standard EAI sign-in');
    });
  });

  test('HP001 provision entra basePath projects register and persist matching Auth.js URLs', { timeout: 10000 }, async () => {
    await writeFile(
      join(env.dir, '.env.local'),
      [
        `BASE_URL_PUBLIC_API=${API_BASE}`,
        'NEXT_PUBLIC_APP_NAME=no-code-builder',
        'APP_BASE_PATH=/no-code-builder',
        'NEXTAUTH_URL=http://localhost:3000',
        '',
      ].join('\n'),
    );

    let requestBody: unknown;

    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          client_id: 'cid-basepath',
          client_secret: '<fixture-basepath-credential>',
          existing: false,
          redirectUris: ['http://localhost:3000/no-code-builder/api/auth/callback/microsoft-entra-id'],
          ...TENANT_AUTH_ADDED,
        });
      }),
    );

    await provisionCommand.parseAsync(['entra'], { from: 'user' });

    expect(requestBody).toEqual({
      tenant_id: 'test-tenant-id',
      app_name: 'no-code-builder',
      redirect_uris: ['http://localhost:3000/no-code-builder/api/auth/callback/microsoft-entra-id'],
      idempotent: true,
    });

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).toContain('AUTH_URL=http://localhost:3000/no-code-builder/api/auth');
    expect(content).toContain('NEXTAUTH_URL=http://localhost:3000/no-code-builder');
    expect(content).toContain('ENTRA_REDIRECT_URIS=http://localhost:3000/no-code-builder/api/auth/callback/microsoft-entra-id');
  });

  test('HP002 provision entra persists requested callback when platform response contains stale defaults', { timeout: 10000 }, async () => {
    await writeFile(
      join(env.dir, '.env.local'),
      [
        `BASE_URL_PUBLIC_API=${API_BASE}`,
        'NEXT_PUBLIC_APP_NAME=no-code-builder',
        'APP_BASE_PATH=/no-code-builder',
        'AUTH_URL=http://localhost:3000/no-code-builder',
        'ENTRA_CLIENT_SECRET=<fixture-existing-credential>',
        'ENTRA_REDIRECT_URIS=http://localhost:3000/api/auth/callback/microsoft-entra-id',
        '',
      ].join('\n'),
    );

    let requestBody: unknown;

    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          client_id: 'cid-stale-response',
          client_secret: null,
          existing: true,
          redirectUris: ['http://localhost:3000/api/auth/callback/microsoft-entra-id'],
          ...TENANT_AUTH_EXISTING,
        });
      }),
    );

    await provisionCommand.parseAsync(['entra'], { from: 'user' });

    expect(requestBody).toEqual({
      tenant_id: 'test-tenant-id',
      app_name: 'no-code-builder',
      redirect_uris: ['http://localhost:3000/no-code-builder/api/auth/callback/microsoft-entra-id'],
      idempotent: true,
    });

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).toContain('AUTH_URL=http://localhost:3000/no-code-builder/api/auth');
    expect(content).toContain('NEXTAUTH_URL=http://localhost:3000/no-code-builder');
    expect(content).toContain('ENTRA_REDIRECT_URIS=http://localhost:3000/no-code-builder/api/auth/callback/microsoft-entra-id');
  });

  test('BP001 provision entra falls back to localhost basePath when Auth.js URL is malformed', { timeout: 10000 }, async () => {
    await writeFile(
      join(env.dir, '.env.local'),
      [
        `BASE_URL_PUBLIC_API=${API_BASE}`,
        'NEXT_PUBLIC_APP_NAME=no-code-builder',
        'APP_BASE_PATH=/no-code-builder',
        'NEXTAUTH_URL=not-a-url',
        '',
      ].join('\n'),
    );

    let requestBody: unknown;

    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          client_id: 'cid-bad-url',
          client_secret: '<fixture-bad-url-credential>',
          existing: false,
          redirectUris: ['http://localhost:3000/no-code-builder/api/auth/callback/microsoft-entra-id'],
          ...TENANT_AUTH_ADDED,
        });
      }),
    );

    await provisionCommand.parseAsync(['entra'], { from: 'user' });

    expect(requestBody).toEqual({
      tenant_id: 'test-tenant-id',
      app_name: 'no-code-builder',
      redirect_uris: ['http://localhost:3000/no-code-builder/api/auth/callback/microsoft-entra-id'],
      idempotent: true,
    });

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).toContain('AUTH_URL=http://localhost:3000/no-code-builder/api/auth');
    expect(content).toContain('NEXTAUTH_URL=http://localhost:3000/no-code-builder');
  });

  test('storage provisioning dogfoods the PublicAPI provision route', { timeout: 10000 }, async () => {
    let requestBody: unknown;

    mockServer.server.use(
      http.post(`${API_BASE}/v4/data/resources/test-tenant-id/storage/provision`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          tenantId: 'test-tenant-id',
          dryRun: true,
          results: [
            {
              objectType: 'Customer',
              backend: 'documentdb',
              status: 'planned',
              actions: ['create_collection'],
            },
          ],
        });
      }),
    );

    await provisionCommand.parseAsync([
      'storage',
      '--backend',
      'mongodb',
      '--dry-run',
      '--rebuild-search',
      '--format',
      'json',
    ], { from: 'user' });

    expect(requestBody).toEqual({
      backend: 'documentdb',
      dry_run: true,
      rebuild_search: true,
      provisioning_mode: 'dedicated-tenant-storage',
    });
  });

  test('resourceapi bundle provisioning uses the PublicAPI v4 passive route', { timeout: 10000 }, async () => {
    let requestBody: unknown;

    mockServer.server.use(
      http.get(`${API_BASE}/v4/identity/tenants`, async ({ request }) => {
        expect(request.headers.get('authorization')).toBe('Bearer <fixture-access-token>');
        return HttpResponse.json({
          tenants: [
            {
              id: 'test-tenant-id',
              displayName: 'Test Tenant',
              slug: 'test-tenant',
              isActive: true,
              roles: ['tenant-admin'],
              isTenantAdmin: true,
              homeRegion: 'au',
              hqCountryCode: 'AU',
            },
          ],
        });
      }),
      http.post(
        `${DEFAULT_PUBLIC_API_URL}/v4/platform/tenants/test-tenant-id/resourceapi/passive-bundle`,
        async ({ request }) => {
          expect(request.headers.get('authorization')).toBe('Bearer <fixture-access-token>');
          requestBody = await request.json();
          return HttpResponse.json({
            tenantId: 'test-tenant-id',
            installId: 'install-1',
            objectTypeCount: 2,
            storageBackends: ['documentdb', 'search'],
            bundle: { tenantId: 'test-tenant-id' },
            applyResult: { results: [] },
          });
        },
      ),
    );

    await provisionCommand.parseAsync([
      'resourceapi-bundle',
      '--tenant-id',
      'test-tenant-id',
      '--install-id',
      'install-1',
      '--product',
      'daisy-assist',
      '--schema-version',
      '42',
      '--apply',
      '--dry-run',
      '--backend',
      'all',
      '--rebuild-search',
      '--format',
      'json',
    ], { from: 'user' });

    expect(requestBody).toEqual({
      installId: 'install-1',
      productKey: 'daisy-assist',
      schemaVersion: '42',
      apply: true,
      dryRun: true,
      backend: 'all',
      rebuildSearch: true,
    });
  });

  test('resourceapi refresh uses the PublicAPI v4 super-admin repair route', { timeout: 10000 }, async () => {
    let requestBody: unknown;

    mockServer.server.use(
      http.get(`${API_BASE}/v4/identity/tenants`, async ({ request }) => {
        expect(request.headers.get('authorization')).toBe('Bearer <fixture-access-token>');
        return HttpResponse.json({
          tenants: [
            {
              id: 'test-tenant-id',
              displayName: 'Test Tenant',
              slug: 'test-tenant',
              isActive: true,
              roles: ['tenant-admin'],
              isTenantAdmin: true,
              homeRegion: 'au',
              hqCountryCode: 'AU',
            },
          ],
        });
      }),
      http.post(
        `${DEFAULT_PUBLIC_API_URL}/v4/platform/tenants/test-tenant-id/resourceapi/passive-refresh`,
        async ({ request }) => {
          expect(request.headers.get('authorization')).toBe('Bearer <fixture-access-token>');
          requestBody = await request.json();
          return HttpResponse.json({
            tenantId: 'test-tenant-id',
            installId: 'install-1',
            schemaHash: 'snapshot-hash',
            objectTypeCount: 2,
            storageBackends: ['documentdb', 'search'],
            verified: true,
            installRegistryUpdated: true,
            currentDiff: { missingObjectTypes: ['tenant-common-config'] },
            verifyDiff: { missingObjectTypes: [], schemaHashMatches: true },
          });
        },
      ),
    );

    await provisionCommand.parseAsync([
      'resourceapi-refresh',
      '--tenant-id',
      'test-tenant-id',
      '--install-id',
      'install-1',
      '--product',
      'daisy-assist',
      '--schema-version',
      '42',
      '--apply',
      '--dry-run',
      '--backend',
      'all',
      '--rebuild-search',
      '--force-overwrite',
      '--reason',
      'Repair passive schema drift',
      '--format',
      'json',
    ], { from: 'user' });

    expect(requestBody).toEqual({
      installId: 'install-1',
      productKey: 'daisy-assist',
      schemaVersion: '42',
      apply: true,
      dryRun: true,
      backend: 'all',
      rebuildSearch: true,
      forceOverwrite: true,
      verify: true,
      updateInstallRegistry: true,
      reason: 'Repair passive schema drift',
    });
  });

  test('resourceapi refresh posts to the selected tenant regional PublicAPI URL', { timeout: 10000 }, async () => {
    let staleRegionHit = false;
    let regionalRequestBody: unknown;

    mockServer.server.use(
      http.get(`${API_BASE}/v4/identity/tenants`, async ({ request }) => {
        expect(request.headers.get('authorization')).toBe('Bearer <fixture-access-token>');
        return HttpResponse.json({
          tenants: [
            {
              id: 'tenant-eu',
              displayName: 'EU Tenant',
              slug: 'eu-tenant',
              isActive: true,
              roles: ['tenant-admin'],
              isTenantAdmin: true,
              homeRegion: 'eu',
              hqCountryCode: 'DK',
            },
          ],
        });
      }),
      http.post(`${API_BASE}/v4/platform/tenants/tenant-eu/resourceapi/passive-refresh`, async () => {
        staleRegionHit = true;
        return HttpResponse.json({ ok: true });
      }),
      http.post(`${EU_API_BASE}/v4/platform/tenants/tenant-eu/resourceapi/passive-refresh`, async ({ request }) => {
        regionalRequestBody = await request.json();
        return HttpResponse.json({
          tenantId: 'tenant-eu',
          installId: 'install-1',
          schemaHash: 'snapshot-hash',
          objectTypeCount: 2,
          storageBackends: ['documentdb', 'search'],
          verified: true,
          installRegistryUpdated: true,
          currentDiff: { missingObjectTypes: [] },
          verifyDiff: { missingObjectTypes: [], schemaHashMatches: true },
        });
      }),
    );

    await provisionCommand.parseAsync([
      'resourceapi-refresh',
      '--tenant-id',
      'tenant-eu',
      '--install-id',
      'install-1',
      '--apply',
      '--dry-run',
      '--format',
      'json',
    ], { from: 'user' });

    expect(staleRegionHit).toBe(false);
    expect(regionalRequestBody).toEqual(expect.objectContaining({
      installId: 'install-1',
      apply: true,
      dryRun: true,
    }));
  });

  test('resourceapi bundle with schema and apply still mutates through PublicAPI v4', { timeout: 10000 }, async () => {
    let requestBody: unknown;
    await writeFile(
      join(env.dir, 'smoke-object-types.json'),
      JSON.stringify({
        objectTypes: [
          { slug: 'planning-application', status: 'published', storageBackend: 'mongo' },
          { slug: 'draft-only', status: 'draft', storageBackend: 'postgresql' },
        ],
      }),
    );

    mockServer.server.use(
      http.get(`${API_BASE}/v4/identity/tenants`, async ({ request }) => {
        expect(request.headers.get('authorization')).toBe('Bearer <fixture-access-token>');
        return HttpResponse.json({
          tenants: [
            {
              id: 'test-tenant-id',
              displayName: 'Test Tenant',
              slug: 'test-tenant',
              isActive: true,
              roles: ['tenant-admin'],
              isTenantAdmin: true,
              homeRegion: 'au',
              hqCountryCode: 'AU',
            },
          ],
        });
      }),
      http.post(`${DEFAULT_PUBLIC_API_URL}/v4/platform/tenants/test-tenant-id/resourceapi/passive-bundle`, async ({ request }) => {
        expect(request.headers.get('authorization')).toBe('Bearer <fixture-access-token>');
        requestBody = await request.json();
        return HttpResponse.json({
          tenantId: 'test-tenant-id',
          installId: 'install-1',
          objectTypeCount: 1,
          storageBackends: ['documentdb'],
          bundle: { tenantId: 'test-tenant-id', objectTypes: ['planning-application'] },
          applyResult: { results: [{ operation: 'apply', status: 'planned' }] },
        });
      }),
    );

    await provisionCommand.parseAsync([
      'resourceapi-bundle',
      '--schema',
      'smoke-object-types.json',
      '--tenant-id',
      'test-tenant-id',
      '--install-id',
      'install-1',
      '--apply',
      '--dry-run',
      '--backend',
      'all',
      '--rebuild-search',
      '--product',
      'daisy-assist',
      '--schema-version',
      '42',
      '--format',
      'json',
    ], { from: 'user' });

    expect(requestBody).toEqual({
      installId: 'install-1',
      productKey: 'daisy-assist',
      schemaVersion: '42',
      apply: true,
      dryRun: true,
      backend: 'all',
      rebuildSearch: true,
      objectTypes: ['planning-application'],
    });
  });

  test('resourceapi bundle posts to the selected tenant regional PublicAPI URL', { timeout: 10000 }, async () => {
    let staleRegionHit = false;
    let regionalRequestBody: unknown;

    mockServer.server.use(
      http.get(`${API_BASE}/v4/identity/tenants`, async ({ request }) => {
        expect(request.headers.get('authorization')).toBe('Bearer <fixture-access-token>');
        return HttpResponse.json({
          tenants: [
            {
              id: 'tenant-eu',
              displayName: 'EU Tenant',
              slug: 'eu-tenant',
              isActive: true,
              roles: ['tenant-admin'],
              isTenantAdmin: true,
              homeRegion: 'eu',
              hqCountryCode: 'DK',
            },
          ],
        });
      }),
      http.post(`${API_BASE}/v4/platform/tenants/tenant-eu/resourceapi/passive-bundle`, async () => {
        staleRegionHit = true;
        return HttpResponse.json({ ok: true });
      }),
      http.post(`${EU_API_BASE}/v4/platform/tenants/tenant-eu/resourceapi/passive-bundle`, async ({ request }) => {
        regionalRequestBody = await request.json();
        return HttpResponse.json({
          tenantId: 'tenant-eu',
          installId: 'install-1',
          objectTypeCount: 1,
          storageBackends: ['documentdb'],
          bundle: { tenantId: 'tenant-eu' },
          applyResult: { results: [] },
        });
      }),
    );

    await provisionCommand.parseAsync([
      'resourceapi-bundle',
      '--tenant-id',
      'tenant-eu',
      '--install-id',
      'install-1',
      '--apply',
      '--dry-run',
      '--format',
      'json',
    ], { from: 'user' });

    expect(staleRegionHit).toBe(false);
    expect(regionalRequestBody).toEqual(expect.objectContaining({
      installId: 'install-1',
      apply: true,
      dryRun: true,
    }));
  });

  test('default profile provisions through the prod PublicAPI when no local API URL is configured', { timeout: 10000 }, async () => {
    await clearTokens();
    await storeTokens({
      accessToken: '<fixture-access-token>',
      refreshToken: '<fixture-refresh-token>',
      expiresAt: Date.now() + 3600000,
      upn: 'test@example.com',
      oid: 'test-oid',
      tenantId: PROD_AUTH_TENANT_ID,
      tenantName: PROD_AUTH_TENANT_NAME,
      clientId: PROD_AUTH_CLIENT_ID,
      activeTenantId: 'test-tenant-id',
      activeTenantName: 'Test Tenant',
      activeTenantSlug: 'test-tenant',
      publicApiUrl: API_BASE,
      membershipsCachedAt: Date.now(),
    });
    await writeFile(join(env.dir, '.env.local'), 'NEXT_PUBLIC_APP_NAME=my-app\n');

    let requestBody: unknown;
    let staleTokenApiHit = false;

    mockServer.server.use(
      http.post(`${DEFAULT_PUBLIC_API_URL}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          client_id: 'prod-client-id',
          client_secret: '<fixture-prod-credential>',
          existing: false,
          ...TENANT_AUTH_ADDED,
        });
      }),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => {
        staleTokenApiHit = true;
        return HttpResponse.json({ detail: 'stale token URL used' }, { status: 500 });
      }),
    );

    await provisionCommand.parseAsync(['entra'], { from: 'user' });

    expect(requestBody).toEqual({
      tenant_id: 'test-tenant-id',
      app_name: 'my-app',
      redirect_uris: ['http://localhost:3000/api/auth/callback/microsoft-entra-id'],
      idempotent: true,
    });
    expect(staleTokenApiHit).toBe(false);

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).toContain('ENTRA_CLIENT_ID=prod-client-id');
    expect(content).toContain('ENTRA_CLIENT_SECRET=<fixture-prod-credential>');
  });

  test('existing registration: preserves .env.local keys and confirms ENTRA_CLIENT_ID when a local secret is already present', { timeout: 10000 }, async () => {
    await writeFile(
      join(env.dir, '.env.local'),
      `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\nENTRA_CLIENT_SECRET=<fixture-existing-credential>\nEXISTING_KEY=keep-me\n`,
    );

    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json({
          client_id: 'cid-1',
          client_secret: null,
          existing: true,
          ...TENANT_AUTH_EXISTING,
        }),
      ),
    );

    await provisionCommand.parseAsync(['entra'], { from: 'user' });

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).toContain('ENTRA_CLIENT_ID=cid-1');
    expect(content).toContain('ENTRA_CLIENT_SECRET=<fixture-existing-credential>');
    expect(content).toContain('EXISTING_KEY=keep-me');
  });

  test('existing registration without a usable local secret exits with a rotate-secret instruction', { timeout: 10000 }, async () => {
    await writeFile(
      join(env.dir, '.env.local'),
      `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\nENTRA_CLIENT_SECRET=empty\n`,
    );

    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json({
          client_id: 'cid-1',
          client_secret: null,
          existing: true,
          ...TENANT_AUTH_EXISTING,
        }),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      provisionCommand.parseAsync(['entra', '--force'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const output = joinedConsoleOutput(errSpy, logSpy);
    expect(output).toContain('No usable ENTRA_CLIENT_SECRET is available locally');
    expect(output).toContain('eai provision entra --rotate-secret');
  });

  test('placeholder ENTRA_CLIENT_ID values do not short-circuit provisioning', { timeout: 10000 }, async () => {
    let requestBody: unknown;

    await writeFile(
      join(env.dir, '.env.local'),
      `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\nENTRA_CLIENT_ID=empty\nENTRA_CLIENT_SECRET=empty\n`,
    );

    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          client_id: 'fresh-client-id',
          client_secret: '<fixture-fresh-secret>',
          existing: false,
          ...TENANT_AUTH_ADDED,
        });
      }),
    );

    await provisionCommand.parseAsync(['entra'], { from: 'user' });

    expect(requestBody).toEqual({
      tenant_id: 'test-tenant-id',
      app_name: 'my-app',
      redirect_uris: ['http://localhost:3000/api/auth/callback/microsoft-entra-id'],
      idempotent: true,
    });

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).toContain('ENTRA_CLIENT_ID=fresh-client-id');
    expect(content).toContain('ENTRA_CLIENT_SECRET=<fixture-fresh-secret>');
  });

  test('tenant authorization warning exits before reporting provisioning as usable', { timeout: 10000 }, async () => {
    await writeFile(
      join(env.dir, '.env.local'),
      `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\nENTRA_CLIENT_SECRET=<fixture-existing-credential>\n`,
    );

    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json({
          client_id: 'cid-tenant-blocked',
          client_secret: null,
          existing: true,
          tenant_authorization: {
            added: false,
            already_authorized: false,
            warning: 'tenant_authorize_status_404',
          },
        }),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      provisionCommand.parseAsync(['entra', '--force'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const output = joinedConsoleOutput(errSpy, warnSpy);
    expect(output).toContain('Workspace data access authorization is incomplete.');
    expect(output).toContain('tenant_authorize_status_404');
  });

  test('force re-checks an existing local ENTRA_CLIENT_ID without expecting a new secret', { timeout: 10000 }, async () => {
    let requestBody: unknown;

    await writeFile(
      join(env.dir, '.env.local'),
      `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\nENTRA_CLIENT_ID=local-client\nENTRA_CLIENT_SECRET=<fixture-existing-credential>\n`,
    );

    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          client_id: 'local-client',
          client_secret: null,
          existing: true,
          ...TENANT_AUTH_EXISTING,
        });
      }),
    );

    await provisionCommand.parseAsync(['entra', '--force'], { from: 'user' });

    expect(requestBody).toEqual({
      tenant_id: 'test-tenant-id',
      app_name: 'my-app',
      redirect_uris: ['http://localhost:3000/api/auth/callback/microsoft-entra-id'],
      existing_client_id: 'local-client',
      idempotent: true,
    });

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).toContain('ENTRA_CLIENT_ID=local-client');
  });

  test('refuses to overwrite a local ENTRA_CLIENT_ID with a different platform registration', { timeout: 10000 }, async () => {
    await writeFile(
      join(env.dir, '.env.local'),
      `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\nENTRA_CLIENT_ID=local-client\nENTRA_CLIENT_SECRET=<fixture-existing-credential>\n`,
    );

    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json({
          client_id: 'different-client',
          client_secret: '<fixture-new-secret>',
          existing: false,
          ...TENANT_AUTH_ADDED,
        }),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      provisionCommand.parseAsync(['entra', '--force'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const output = joinedConsoleOutput(errSpy, logSpy);
    expect(output).toContain('Platform returned a different Entra client id');
    expect(output).toContain('local-client');
    expect(output).toContain('different-client');

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).toContain('ENTRA_CLIENT_ID=local-client');
    expect(content).toContain('ENTRA_CLIENT_SECRET=<fixture-existing-credential>');
    expect(content).not.toContain('different-client');
    expect(content).not.toContain('<fixture-new-secret>');
  });

  test('rotate-secret writes a new ENTRA_CLIENT_SECRET without creating a new app', { timeout: 10000 }, async () => {
    let rotateBody: unknown;
    let createEndpointHit = false;

    await writeFile(
      join(env.dir, '.env.local'),
      `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\nENTRA_CLIENT_ID=client-1\n`,
    );

    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/client-1/rotate-secret`, async ({ request }) => {
        rotateBody = await request.json();
        return HttpResponse.json({
          client_id: 'client-1',
          app_name: 'my-app',
          client_secret: '<fixture-rotated-credential>',
          tenant_id: 'test-tenant-id',
          expires_at: '2026-12-31T00:00:00Z',
        });
      }),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => {
        createEndpointHit = true;
        return HttpResponse.json({ detail: 'should not create' }, { status: 500 });
      }),
    );

    await provisionCommand.parseAsync(['entra', '--rotate-secret'], { from: 'user' });

    expect(rotateBody).toEqual({ tenant_id: 'test-tenant-id', app_name: 'my-app' });
    expect(createEndpointHit).toBe(false);

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).toContain('ENTRA_CLIENT_ID=client-1');
    expect(content).toContain('ENTRA_CLIENT_SECRET=<fixture-rotated-credential>');
    expect(content).toContain('EAI_TENANT_ID=test-tenant-id');
    expect(content).toContain('NEXT_PUBLIC_EAI_TENANT_ID=test-tenant-id');
  });

  test.each(['unknown', 'not_issued'])('rotation %s preserves local bytes, dispatches once and exposes only safe diagnostics', async outcome => {
    const original = Buffer.from(`BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\nENTRA_CLIENT_ID=client-1\nENTRA_CLIENT_SECRET=<fixture-existing-credential>\r\n`);
    const envPath = join(env.dir, '.env.local'); await writeFile(envPath, original);
    let calls = 0;
    const supportReference = '9285486c-d8fd-44d9-98ed-c59511c0db38';
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps/client-1/rotate-secret`, async ({ request }) => {
      calls += 1; expect(await request.json()).toEqual({ tenant_id: 'test-tenant-id', app_name: 'my-app' });
      return HttpResponse.json({ error: 'ENTRA_ROTATION_FAILED', message: 'PRIVATE-SECRET /internal/path AdminAPI',
        details: { reason: outcome === 'unknown' ? 'outcome_unknown' : 'throttled', retryable: outcome !== 'unknown', outcome, supportReference } },
      { status: 503, headers: { 'x-request-id': 'd681b292-2bfd-4c50-a8ce-392f642b1816' } });
    }));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('Controlled rotation exit'); }) as never);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync(['entra', '--rotate-secret', '--debug'], { from: 'user' })).rejects.toThrow('Controlled rotation exit');
    expect(exit).toHaveBeenCalledWith(1); expect(calls).toBe(1); expect((await readFile(envPath)).equals(original)).toBe(true);
    const output = joinedConsoleOutput(errors, log);
    expect(output).toContain(supportReference); expect(output).toContain('d681b292-2bfd-4c50-a8ce-392f642b1816'); expect(output).toContain('HTTP status: 503');
    expect(output).not.toContain('PRIVATE-SECRET'); expect(output).not.toContain('/internal/path'); expect(output).not.toContain('AdminAPI');
    expect(output).toContain(outcome === 'unknown' ? 'outcome is unknown' : 'confirmed that no credential was issued');
  });

  test('deauthorize refuses to clean up without explicit force', { timeout: 10000 }, async () => {
    await writeFile(
      join(env.dir, '.env.local'),
      `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\nENTRA_CLIENT_ID=client-1\nENTRA_CLIENT_SECRET=<fixture-existing-credential>\n`,
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      provisionCommand.parseAsync(['entra', '--deauthorize'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const output = joinedConsoleOutput(errSpy, logSpy);
    expect(output).toContain('Refusing to deauthorize without explicit confirmation');
    expect(output).toContain('eai provision entra --deauthorize --force');
  });

  test('retains local credentials and explains exact ownership refusal without suggesting app deletion', async () => {
    await setupProject(env.dir);
    await writeFile(join(env.dir, '.env.local'), `BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\nENTRA_CLIENT_ID=client-1\nENTRA_CLIENT_SECRET=<fixture-preserved-secret>\n`);
    await storeTestTokens(env.dir);
    const original = await readFile(join(env.dir, '.env.local'), 'utf8');
    mockServer.server.use(http.delete(`${API_BASE}/v4/platform/provisioning/entra-apps/client-1`, () => HttpResponse.json({
      detail: { error: 'APP_REGISTRATION_CLEANUP_OWNERSHIP_REQUIRED', message: 'PRIVATE provider identity' },
    }, { status: 409 })));
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync(['entra', '--deauthorize', '--force'], { from: 'user' })).rejects.toThrow('process.exit called');
    const output = joinedConsoleOutput(log, error);
    expect(output).toContain('registration and workspace authorization were retained');
    expect(output).toContain('Keep your local credentials');
    expect(output).toContain('reviewed registration cleanup manifest');
    expect(output).not.toContain('eai app delete');
    expect(output).not.toContain('PRIVATE provider identity');
    expect(await readFile(join(env.dir, '.env.local'), 'utf8')).toBe(original);
  });

  test('deauthorize deletes the app registration and removes local Entra credentials', { timeout: 10000 }, async () => {
    let deleteBody: unknown;
    let createEndpointHit = false;

    await writeFile(
      join(env.dir, '.env.local'),
      [
        `BASE_URL_PUBLIC_API=${API_BASE}`,
        'NEXT_PUBLIC_APP_NAME=my-app',
        'ENTRA_CLIENT_ID=client-1',
        'ENTRA_CLIENT_SECRET=<fixture-existing-credential>',
        'EXISTING_KEY=keep-me',
        '',
      ].join('\n'),
    );

    mockServer.server.use(
      http.delete(`${API_BASE}/v4/platform/provisioning/entra-apps/client-1`, async ({ request }) => {
        deleteBody = await request.json();
        return HttpResponse.json({
          client_id: 'client-1',
          tenant_id: 'test-tenant-id',
          tenant_deauthorization: {
            removed: true,
            already_absent: false,
          },
          app_registration_found: true,
          app_registration_deleted: true,
          app_registration_already_absent: false,
          app_registration_absence_verified: true,
        });
      }),
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () => {
        createEndpointHit = true;
        return HttpResponse.json({ detail: 'should not create' }, { status: 500 });
      }),
    );

    await provisionCommand.parseAsync(['entra', '--deauthorize', '--force'], { from: 'user' });

    expect(deleteBody).toEqual({
      tenant_id: 'test-tenant-id',
      delete_registration: true,
    });
    expect(createEndpointHit).toBe(false);

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).not.toContain('ENTRA_CLIENT_ID=');
    expect(content).not.toContain('ENTRA_CLIENT_SECRET=');
    expect(content).toContain('EXISTING_KEY=keep-me');
  });

  test('deauthorize keeps local credentials when explicit client id differs from project env', { timeout: 10000 }, async () => {
    await writeFile(
      join(env.dir, '.env.local'),
      [
        `BASE_URL_PUBLIC_API=${API_BASE}`,
        'NEXT_PUBLIC_APP_NAME=my-app',
        'ENTRA_CLIENT_ID=local-client',
        'ENTRA_CLIENT_SECRET=<fixture-existing-credential>',
        '',
      ].join('\n'),
    );

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    mockServer.server.use(
      http.delete(`${API_BASE}/v4/platform/provisioning/entra-apps/other-client`, () => HttpResponse.json({
        client_id: 'other-client',
        tenant_id: 'test-tenant-id',
        tenant_deauthorization: {
          removed: true,
          already_absent: false,
        },
        app_registration_found: true,
        app_registration_deleted: true,
        app_registration_already_absent: false,
        app_registration_absence_verified: true,
      })),
    );

    await provisionCommand.parseAsync(['entra', '--deauthorize', '--client-id', 'other-client', '--force'], { from: 'user' });

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).toContain('ENTRA_CLIENT_ID=local-client');
    expect(content).toContain('ENTRA_CLIENT_SECRET=<fixture-existing-credential>');
    expect(joinedConsoleOutput(warnSpy)).toContain('leaving .env.local unchanged');
  });

  test.each(['wrong-client', 'wrong-tenant', 'unverified-absence', 'unproved-deauthorization'])('deauthorize preserves local credential bytes on a %s successful HTTP receipt', { timeout: 10000 }, async kind => {
    const envPath = join(env.dir, '.env.local');
    const original = Buffer.from(`BASE_URL_PUBLIC_API=${API_BASE}\nNEXT_PUBLIC_APP_NAME=my-app\nENTRA_CLIENT_ID=client-1\nENTRA_CLIENT_SECRET=<fixture-existing-credential>\nEXISTING_KEY=keep-me\n`);
    await writeFile(envPath, original);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockServer.server.use(http.delete(`${API_BASE}/v4/platform/provisioning/entra-apps/client-1`, () => HttpResponse.json({
      client_id: kind === 'wrong-client' ? 'foreign-client' : 'client-1',
      tenant_id: kind === 'wrong-tenant' ? 'foreign-tenant' : 'test-tenant-id',
      tenant_deauthorization: { removed: kind !== 'unproved-deauthorization', already_absent: false },
      app_registration_found: true, app_registration_deleted: true,
      app_registration_already_absent: false, app_registration_absence_verified: kind !== 'unverified-absence',
      client_secret: '<fixture-private-upstream-content>',
    })));

    await expect(provisionCommand.parseAsync(['entra', '--deauthorize', '--force'], { from: 'user' })).rejects.toThrow('process.exit called');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect((await readFile(envPath)).equals(original)).toBe(true);
    const output = joinedConsoleOutput(errSpy, logSpy);
    expect(output).not.toContain('Entra app cleanup complete');
    expect(output).not.toContain('<fixture-private-upstream-content>');
    expect(output).not.toContain('<fixture-existing-credential>');
  });

  test('named profile API URL overrides local env when provisioning', { timeout: 10000 }, async () => {
    setActiveProfile('test');
    await mkdir(join(env.dir, '.eai'), { recursive: true, mode: 0o700 });
    await writeFile(
      join(env.dir, '.eai', 'config.json'),
      JSON.stringify({
        profiles: {
          test: {
            publicApiUrl: PROFILE_API_BASE,
            authTenantName: 'profile-test-tenant',
            authTenantId: 'test-ciam-tenant-id',
            authClientId: 'test-cli-client-id',
          },
        },
      }, null, 2),
      { mode: 0o600 },
    );
    await storeTestTokens(env.dir, {
      tenantName: 'profile-test-tenant',
      tenantId: 'test-ciam-tenant-id',
      clientId: 'test-cli-client-id',
    });

    let requestBody: unknown;

    mockServer.server.use(
      http.post(`${PROFILE_API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          client_id: 'profile-client-id',
          client_secret: '<fixture-profile-credential>',
          existing: false,
          ...TENANT_AUTH_ADDED,
        });
      }),
    );

    await provisionCommand.parseAsync(['entra'], { from: 'user' });

    expect(requestBody).toEqual({
      tenant_id: 'test-tenant-id',
      app_name: 'my-app',
      redirect_uris: ['http://localhost:3000/api/auth/callback/microsoft-entra-id'],
      idempotent: true,
    });
  });

  test('dev profile provisions through the dev PublicAPI and ignores local env API URL', { timeout: 10000 }, async () => {
    setActiveProfile('dev');
    await mkdir(join(env.dir, '.eai'), { recursive: true, mode: 0o700 });
    await writeFile(
      join(env.dir, '.eai', 'config.json'),
      JSON.stringify({
        profiles: {
          dev: {
            publicApiUrl: DEV_PROFILE_API_BASE,
            authTenantName: 'profile-dev-tenant',
            authTenantId: 'dev-ciam-tenant-id',
            authClientId: 'dev-cli-client-id',
          },
        },
      }, null, 2),
      { mode: 0o600 },
    );
    await storeTestTokens(env.dir, {
      tenantName: 'profile-dev-tenant',
      tenantId: 'dev-ciam-tenant-id',
      clientId: 'dev-cli-client-id',
    });

    let requestBody: unknown;

    mockServer.server.use(
      http.post(`${DEV_PROFILE_API_BASE}/v4/platform/provisioning/entra-apps`, async ({ request }) => {
        requestBody = await request.json();
        return HttpResponse.json({
          client_id: 'dev-client-id',
          client_secret: '<fixture-dev-credential>',
          existing: false,
          ...TENANT_AUTH_ADDED,
        });
      }),
    );

    await provisionCommand.parseAsync(['entra'], { from: 'user' });

    expect(requestBody).toEqual({
      tenant_id: 'test-tenant-id',
      app_name: 'my-app',
      redirect_uris: ['http://localhost:3000/api/auth/callback/microsoft-entra-id'],
      idempotent: true,
    });
  });

  test('tenant-context failures do not expose platform response details', { timeout: 10000 }, async () => {
    await storeTokens({
      accessToken: '<fixture-access-token>',
      refreshToken: '<fixture-refresh-token>',
      expiresAt: Date.now() + 3600000,
      upn: 'test@example.com',
      oid: 'test-oid',
      tenantId: PROD_AUTH_TENANT_ID,
      tenantName: PROD_AUTH_TENANT_NAME,
      clientId: PROD_AUTH_CLIENT_ID,
      publicApiUrl: API_BASE,
    });

    mockServer.server.use(
      http.get(`${API_BASE}/v4/identity/tenants`, () =>
        HttpResponse.json(
          { detail: 'Identity tenant membership lookup failed for tenant test-tenant-id' },
          { status: 500 },
        ),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      provisionCommand.parseAsync(['entra'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const output = joinedConsoleOutput(errSpy, logSpy);
    expect(output).toContain('Failed to resolve the active workspace.');
    expectNoProvisionInternals(output);
    expect(output).not.toContain('tenant membership lookup failed');
  });

  test('auth-config mismatch exits before tenant resolution with a re-login instruction', { timeout: 10000 }, async () => {
    await storeTokens({
      accessToken: createJwt({
        aud: '833fc5ab-f1c9-4c60-b344-64e366f241cc',
        preferred_username: 'test@example.com',
        oid: 'test-oid',
      }),
      refreshToken: '<fixture-refresh-token>',
      expiresAt: Date.now() + 3600000,
      upn: 'test@example.com',
      oid: 'test-oid',
      tenantId: 'f3035369-5c1a-45f7-8ca5-5cb0ad291d26',
      tenantName: 'enterpriseaiplatform',
      clientId: 'd704bde5-fe36-44ff-9a26-221d53772dd0',
    });

    await writeFile(
      join(env.dir, '.env.local'),
      [
        `BASE_URL_PUBLIC_API=${API_BASE}`,
        'NEXT_PUBLIC_APP_NAME=my-app',
        `ENTRA_TENANT_NAME=${EXAMPLE_AUTH_TENANT_NAME}`,
        `ENTRA_TENANT_ID=${EXAMPLE_AUTH_TENANT_ID}`,
        `ENTRA_SCOPES=openid profile email offline_access ${EXAMPLE_PUBLIC_API_SCOPE}`,
        '',
      ].join('\n'),
    );
    process.env.EAI_CLI_CLIENT_ID = EXAMPLE_CLI_CLIENT_ID;

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      provisionCommand.parseAsync(['entra'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const output = joinedConsoleOutput(errSpy, logSpy);
    expect(output).toContain('Stored CLI login does not match the active auth configuration');
    expect(output).toContain('Run `eai login` again');

    delete process.env.EAI_CLI_CLIENT_ID;
  });

  test('HTTP 403: exits with code 1 and reports permission denied', { timeout: 10000 }, async () => {
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json({ error: 'forbidden' }, { status: 403 }),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      provisionCommand.parseAsync(['entra'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('Permission denied');
  });

  test('an untyped HTTP409 is a preserved-state conflict and never an assumed registration quota', { timeout: 10000 }, async () => {
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json({ error: 'conflict' }, { status: 409 }),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      provisionCommand.parseAsync(['entra'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errSpy.mock.calls.flat().join(' ')).not.toContain('maximum number of app registrations');
  });

  test('only a positive published workspace-quota code receives quota guidance', async () => {
    mockServer.server.use(http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
      HttpResponse.json({ error: 'TENANT_QUOTA_EXCEEDED', message: 'PRIVATE provider message' }, { status: 409 })));
    vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {}); const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(provisionCommand.parseAsync(['entra'], { from: 'user' })).rejects.toThrow('process.exit called');
    expect(joinedConsoleOutput(log, error)).toContain('workspace quota');
    expect(joinedConsoleOutput(log, error)).not.toContain('PRIVATE');
  });

  test('HTTP 404: exits with code 1 and reports product-safe diagnostics', { timeout: 10000 }, async () => {
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json(
          { error: { code: 'tenant_not_found', message: 'Tenant test-tenant-id was not found' } },
          { status: 404 },
        ),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      provisionCommand.parseAsync(['entra'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const output = joinedConsoleOutput(errSpy, logSpy);
    expect(output).toContain('Entra provisioning is not available');
    expect(output).toContain('EAI-PROVISION-UNAVAILABLE');
    expect(output).toContain('Manual fallback');
    expectNoProvisionInternals(output);
  });

  test('HTTP 404 with --debug reports support-safe request diagnostics', { timeout: 10000 }, async () => {
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json(
          { error: { code: 'tenant_not_found', message: 'Tenant test-tenant-id was not found' } },
          { status: 404, headers: { 'x-request-id': 'req-404' } },
        ),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      provisionCommand.parseAsync(['entra', '--debug'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const output = joinedConsoleOutput(errSpy, logSpy);
    expect(output).toContain('Entra provisioning is not available');
    expect(output).toContain('Request ID: req-404');
    expect(output).toContain('HTTP status: 404');
    expect(output).not.toContain('Server code');
    expectNoProvisionInternals(output);
  });

  test('HTTP 501: exits with code 1 and does not expose implementation details', { timeout: 10000 }, async () => {
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.text('not implemented', { status: 501 }),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      provisionCommand.parseAsync(['entra'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const output = joinedConsoleOutput(errSpy, logSpy);
    expect(output).toContain('Entra provisioning is not available');
    expect(output).toContain('EAI-PROVISION-UNAVAILABLE');
    expectNoProvisionInternals(output);
  });

  test.each([
    ['missing client id', { client_secret: '<fixture-missing-client-credential>', existing: false }],
    ['empty client id', { client_id: '', client_secret: '<fixture-empty-client-credential>', existing: false }],
  ])('malformed success response with %s exits safely without writing credentials', async (_case, responseBody) => {
    mockServer.server.use(
      http.post(`${API_BASE}/v4/platform/provisioning/entra-apps`, () =>
        HttpResponse.json(responseBody),
      ),
    );

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      provisionCommand.parseAsync(['entra'], { from: 'user' }),
    ).rejects.toThrow('process.exit called');

    expect(exitSpy).toHaveBeenCalledWith(1);
    const output = joinedConsoleOutput(errSpy, logSpy);
    expect(output).toContain('Entra provisioning failed.');
    expectNoProvisionInternals(output);

    const content = await readFile(join(env.dir, '.env.local'), 'utf-8');
    expect(content).not.toContain('ENTRA_CLIENT_ID=');
    expect(content).not.toContain('ENTRA_CLIENT_SECRET=');
  }, 10000);
});
