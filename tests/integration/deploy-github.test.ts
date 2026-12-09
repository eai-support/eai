import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createTestEnvironment, type TestEnvironment } from '../helpers/test-env.js';
import { clearTokens, storeTokens } from '../../src/lib/auth.js';
import {
  DEFAULT_PROD_AUTH_CLIENT_ID,
  DEFAULT_PROD_AUTH_TENANT_ID,
  DEFAULT_PROD_AUTH_TENANT_NAME,
  setActiveProfile,
} from '../../src/lib/profile.js';
import { deployCommand } from '../../src/commands/deploy.js';
import { eaiManagedDeployCommand } from '../../src/commands/eai-managed-deploy.js';
import * as managedGithub from '../../src/commands/eai-managed-deploy-github.js';
import { installCanonicalManagedDeployFiles } from '../../src/lib/eai-managed-deploy.js';

const exec = promisify(execFile);
const API_BASE = 'https://test-api.au.myenterprise.ai/public';
const TENANT_ID = 'company-tenant';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('eai deploy github connect & 403 GITHUB_CONNECTION_NOT_AUTHORIZED flow', () => {
  let env: TestEnvironment;
  let workDir: string;
  let original: NodeJS.ProcessEnv;

  beforeEach(async () => {
    original = { ...process.env };
    env = await createTestEnvironment();
    workDir = join(env.dir, 'outside-project');
    await mkdir(workDir, { mode: 0o700 });
    setActiveProfile('default');
    process.chdir(workDir);
    process.env.HOME = env.dir;
    process.env.USERPROFILE = env.dir;
    process.env.BASE_URL_PUBLIC_API = API_BASE;
    process.env.EAI_ACCESS_TOKEN = '<fixture-access-token>';
    process.exitCode = 0;
    await storeTokens({
      accessToken: '<fixture-access-token>',
      refreshToken: '<fixture-refresh-token>',
      expiresAt: Date.now() + 3_600_000,
      tenantId: DEFAULT_PROD_AUTH_TENANT_ID,
      tenantName: DEFAULT_PROD_AUTH_TENANT_NAME,
      clientId: DEFAULT_PROD_AUTH_CLIENT_ID,
      oid: 'test-user-oid',
      upn: 'admin@example.com',
      activeTenantId: TENANT_ID,
      activeTenantName: 'Builder Workspace',
      activeTenantSlug: 'builder-workspace',
      publicApiUrl: API_BASE,
      membershipsCachedAt: Date.now(),
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await clearTokens();
    setActiveProfile('default');
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) delete process.env[key];
    }
    Object.assign(process.env, original);
    process.exitCode = 0;
    process.chdir('/');
    await env.cleanup();
  });

  function tenantIdentityResponse(url: string): Response | undefined {
    if (url === `${API_BASE}/v4/identity/tenants`) {
      return jsonResponse({
        tenants: [
          {
            id: TENANT_ID,
            displayName: 'Builder Workspace',
            slug: 'builder-workspace',
            isActive: true,
            roles: ['tenant-admin'],
          },
        ],
      });
    }
    if (
      url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}` ||
      url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}/management`
    ) {
      return jsonResponse({
        id: TENANT_ID,
        displayName: 'Builder Workspace',
        slug: 'builder-workspace',
        isActive: true,
        roles: ['tenant-admin'],
      });
    }
    return undefined;
  }

  test('3812-github-connection-cli-flow:AC-2 creates a tenant github-connection matching PublicAPI schema outside a project', async () => {
    let postedBody: Record<string, unknown> | undefined;
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);
        const identity = tenantIdentityResponse(url);
        if (identity) return identity;
        if (method === 'GET' && url.startsWith(`${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`)) {
          return jsonResponse({ docs: [], totalDocs: 0, page: 1, limit: 100, hasNextPage: false });
        }
        if (method === 'POST' && url === `${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`) {
          postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return jsonResponse({
            id: 'conn-created-1',
            tenant_id: TENANT_ID,
            object_type: 'github-connection',
            version: 1,
            data: postedBody.data,
          }, 201);
        }
        return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500);
      }),
    );

    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await deployCommand.parseAsync(
      [
        'github',
        'connect',
        '--installation-id',
        '123456',
        '--repo',
        'acme-corp/planning-portal',
        '--tenant-id',
        TENANT_ID,
        '--account-type',
        'Organization',
        '--repository-selection',
        'selected',
        '--format',
        'json',
      ],
      { from: 'user' },
    );

    expect(process.exitCode).toBe(0);
    expect(postedBody).toEqual({
      data: {
        tenantId: TENANT_ID,
        targetCompanyTenantId: TENANT_ID,
        installationId: '123456',
        accountLogin: 'acme-corp',
        status: 'connected',
        connectedBy: 'test-user-oid',
        connectedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        accountType: 'Organization',
        repositorySelection: 'selected',
        metadata: {
          source: 'eai-cli',
          repository: 'acme-corp/planning-portal',
        },
      },
    });
    const result = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join('')) as Record<string, unknown>;
    expect(result).toMatchObject({
      ok: true,
      action: 'created',
      dryRun: false,
      tenantId: TENANT_ID,
      objectType: 'github-connection',
      resourceId: 'conn-created-1',
      version: 1,
    });
    expect(calls).toContain(`POST ${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`);
  });

  test('3812-github-connection-cli-flow:AC-2 updates an existing account connection in-place via PUT without creating duplicates', async () => {
    let putBody: Record<string, unknown> | undefined;
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);
        const identity = tenantIdentityResponse(url);
        if (identity) return identity;
        if (method === 'GET' && url.startsWith(`${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`)) {
          return jsonResponse({
            docs: [
              {
                id: 'conn-existing-1',
                version: 3,
                data: {
                  tenantId: TENANT_ID,
                  targetCompanyTenantId: TENANT_ID,
                  installationId: '11111',
                  accountLogin: 'acme-corp',
                  status: 'connected',
                  connectedAt: '2026-12-01T00:00:00.000Z',
                },
              },
            ],
            hasNextPage: false,
          });
        }
        if (method === 'PUT' && url === `${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection/conn-existing-1`) {
          putBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return jsonResponse({
            id: 'conn-existing-1',
            version: 4,
            data: putBody.data,
          });
        }
        return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500);
      }),
    );

    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await deployCommand.parseAsync(
      [
        'github',
        'connect',
        '--installation-id',
        '22222',
        '--repo',
        'acme-corp/planning-portal',
        '--format',
        'json',
      ],
      { from: 'user' },
    );

    expect(process.exitCode).toBe(0);
    expect(putBody).toMatchObject({
      version: 3,
      data: {
        tenantId: TENANT_ID,
        targetCompanyTenantId: TENANT_ID,
        installationId: '22222',
        accountLogin: 'acme-corp',
        status: 'connected',
      },
    });
    expect(calls.some((call) => call.startsWith('POST '))).toBe(false);
    const result = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join('')) as Record<string, unknown>;
    expect(result).toMatchObject({
      ok: true,
      action: 'updated',
      resourceId: 'conn-existing-1',
      version: 4,
    });
  });

  test.each([
    { label: 'idempotent unchanged match', dryRun: false, existingInstall: '123456', expectedAction: 'unchanged' },
    { label: 'dry-run create preview', dryRun: true, existingInstall: undefined, expectedAction: 'create' },
  ])(
    '3812-github-connection-cli-flow:AC-2 performs no write for $label',
    async ({ dryRun, existingInstall, expectedAction }) => {
      const calls: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const method = init?.method ?? 'GET';
          calls.push(`${method} ${url}`);
          const identity = tenantIdentityResponse(url);
          if (identity) return identity;
          if (method === 'GET' && url.startsWith(`${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`)) {
            return jsonResponse({
              docs: existingInstall
                ? [
                    {
                      id: 'conn-existing-1',
                      version: 2,
                      data: {
                        tenantId: TENANT_ID,
                        targetCompanyTenantId: TENANT_ID,
                        installationId: existingInstall,
                        accountLogin: 'acme-corp',
                        status: 'connected',
                        connectedAt: '2026-12-01T00:00:00.000Z',
                      },
                    },
                  ]
                : [],
              hasNextPage: false,
            });
          }
          return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500);
        }),
      );

      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await deployCommand.parseAsync(
        [
          'github',
          'connect',
          '--installation-id',
          '123456',
          '--repo',
          'acme-corp/planning-portal',
          ...(dryRun ? ['--dry-run'] : []),
          '--format',
          'json',
        ],
        { from: 'user' },
      );

      expect(process.exitCode).toBe(0);
      expect(calls.some((call) => call.startsWith('POST ') || call.startsWith('PUT '))).toBe(false);
      const result = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join('')) as Record<string, unknown>;
      expect(result).toMatchObject({
        ok: true,
        action: expectedAction,
        dryRun,
        tenantId: TENANT_ID,
      });
    },
  );

  test('3812-github-connection-cli-flow:AC-2 reports clear workspace-admin guidance on HTTP 403 write refusal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        const identity = tenantIdentityResponse(url);
        if (identity) return identity;
        if (method === 'GET' && url.startsWith(`${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`)) {
          return jsonResponse({ docs: [], hasNextPage: false });
        }
        if (method === 'POST' && url === `${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`) {
          return jsonResponse({ detail: { error: 'FORBIDDEN', message: 'Workspace admin role required.' } }, 403);
        }
        return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500);
      }),
    );

    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await deployCommand.parseAsync(
      [
        'github',
        'connect',
        '--installation-id',
        '123456',
        '--repo',
        'acme-corp/planning-portal',
        '--format',
        'json',
      ],
      { from: 'user' },
    );

    expect(process.exitCode).toBe(1);
    const result = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join('')) as {
      ok: boolean;
      error: { code: string; message: string; nextAction: string };
    };
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('GITHUB_CONNECTION_WRITE_FAILED');
    expect(result.error.nextAction).toContain('workspace administrator');
    expect(result.error.nextAction).toContain('Admin Portal deployment settings');
  });

  test('3812-github-connection-cli-flow:AC-2 rejects invalid inputs before network access and formats text output cleanly', async () => {
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const identity = tenantIdentityResponse(url);
      if (identity) return identity;
      if (method === 'GET' && url.startsWith(`${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`)) {
        return jsonResponse({ docs: [], hasNextPage: false });
      }
      if (method === 'POST' && url === `${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`) {
        return jsonResponse({ id: 'conn-text-1', version: 1, data: JSON.parse(String(init?.body)).data }, 201);
      }
      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);

    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await deployCommand.parseAsync(
      ['github', 'connect', '--installation-id', 'not-a-number', '--repo', 'acme-corp/app', '--format', 'json'],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();

    process.exitCode = 0;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await deployCommand.parseAsync(
      ['github', 'connect', '--installation-id', '55555', '--repo', 'acme-corp/app', '--format', 'text'],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(0);
    const printed = [
      ...stdoutSpy.mock.calls.map(([chunk]) => String(chunk)),
      ...logSpy.mock.calls.map((args) => args.join(' ')),
    ].join('\n');
    expect(printed).toContain('55555');
    expect(printed).toContain('acme-corp/app');
    expect(printed).toContain('conn-text-1');
    expect(printed).not.toContain('<fixture-access-token>');
  });

  test('3812-github-connection-cli-flow:AC-1 eai deploy app customer-owned 403 GITHUB_CONNECTION_NOT_AUTHORIZED recommends eai deploy github connect', async () => {
    const projectRoot = join(env.dir, 'customer-app');
    await mkdir(projectRoot, { mode: 0o700 });
    process.chdir(projectRoot);
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}\n');
    await installCanonicalManagedDeployFiles(projectRoot);
    await exec('git', ['init', '-b', 'main'], { cwd: projectRoot });
    await exec('git', ['remote', 'add', 'origin', 'https://github.com/enterprise/planning-portal.git'], { cwd: projectRoot });
    await exec('git', ['add', '.'], { cwd: projectRoot });
    await exec(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial commit'],
      { cwd: projectRoot },
    );

    vi.spyOn(managedGithub, 'verifyGitHubAccess').mockResolvedValue(undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        const identity = tenantIdentityResponse(url);
        if (identity) return identity;
        if (url.endsWith('/cli-managed-source/github-link-sessions')) {
          return jsonResponse({
            schemaVersion: 'eai.cli_managed_github_link_session.v1',
            sessionId: 'github-link-123',
            status: 'verified',
            tenantId: TENANT_ID,
            appKey: 'planning-portal',
            targetTenantId: TENANT_ID,
            environment: 'preview',
            actorId: 'test-user-oid',
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            browserUrl: 'https://test-admin-portal.myenterprise.ai/api/platform/generated-apps/github-user?ticket=fixture',
            verifiedGithubUser: {
              id: 123,
              login: 'linked-user',
              proofId: 'proof-123',
              actorId: 'test-user-oid',
            },
          });
        }
        if (method === 'POST' && url.endsWith('/source-unknown/register')) {
          return jsonResponse(
            {
              detail: {
                error: 'GITHUB_CONNECTION_NOT_AUTHORIZED',
                message: "The repository is not bound to the tenant's approved GitHub connection.",
              },
            },
            403,
          );
        }
        return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500);
      }),
    );

    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync(
      [
        'planning-portal',
        '--target',
        'eai',
        '--tenant-id',
        TENANT_ID,
        '--target-tenant-id',
        TENANT_ID,
        '--source',
        'customer-owned',
        '--repo',
        'enterprise/planning-portal',
        '--installation-id',
        '12345',
        '--format',
        'json',
      ],
      { from: 'user' },
    );

    expect(process.exitCode).toBe(1);
    const result = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join('')) as {
      ok: boolean;
      error: { code: string; message: string; nextAction: string };
    };
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('REPOSITORY_REGISTRATION_FAILED');
    expect(result.error.message).toBe(
      "The repository is not bound to the tenant's approved GitHub connection.",
    );
    expect(result.error.nextAction).toContain(
      `eai deploy github connect --tenant-id ${TENANT_ID} --installation-id 12345 --repo enterprise/planning-portal`,
    );
    expect(result.error.nextAction).toContain('Admin Portal deployment settings');
    expect(result.error.nextAction).not.toContain('eai whoami');
    expect(result.error.nextAction).not.toContain('Select an account');
  });

  test.each([
    { label: 'live run', dryRun: false },
    { label: 'dry-run', dryRun: true },
  ])(
    '3812-github-connection-cli-flow:AC-2 fails closed on GET 404 during $label without swallowing as empty list',
    async ({ dryRun }) => {
      const calls: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const method = init?.method ?? 'GET';
          calls.push(`${method} ${url}`);
          const identity = tenantIdentityResponse(url);
          if (identity) return identity;
          if (method === 'GET' && url.startsWith(`${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`)) {
            return jsonResponse({ message: 'Object type github-connection is not provisioned' }, 404);
          }
          return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500);
        }),
      );

      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await deployCommand.parseAsync(
        [
          'github',
          'connect',
          '--installation-id',
          '123456',
          '--repo',
          'acme-corp/planning-portal',
          ...(dryRun ? ['--dry-run'] : []),
          '--format',
          'json',
        ],
        { from: 'user' },
      );

      expect(process.exitCode).toBe(1);
      expect(calls.some((call) => call.startsWith('POST ') || call.startsWith('PUT '))).toBe(false);
      const result = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join('')) as {
        ok: boolean;
        error: { code: string; message: string; nextAction: string };
      };
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('GITHUB_CONNECTION_LIST_FAILED');
      expect(result.error.nextAction).toContain('github-connection');
      expect(result.error.nextAction).toContain('provisioned');
    },
  );

  test('3812-github-connection-cli-flow:AC-2 preserves Portal OAuth metadata on same-installation repair and blocks conflicting installationId without PUT', async () => {
    let putBody: Record<string, unknown> | undefined;
    const calls: string[] = [];
    let currentRecords = [
      {
        id: 'conn-portal-1',
        version: 2,
        data: {
          tenantId: TENANT_ID,
          installationId: '123456',
          accountLogin: 'acme-corp',
          status: 'connected',
          connectedBy: 'portal-admin-oid',
          connectedAt: '2026-12-01T00:00:00.000Z',
          customPortalFlag: true,
          metadata: {
            source: 'github-user-oauth',
            proofKind: 'github-user-oauth-v1',
            verifiedGithubUserId: 9001,
            verifiedAccountId: 9001,
          },
        },
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);
        const identity = tenantIdentityResponse(url);
        if (identity) return identity;
        if (method === 'GET' && url.startsWith(`${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`)) {
          return jsonResponse({ docs: currentRecords, hasNextPage: false });
        }
        if (method === 'PUT' && url === `${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection/conn-portal-1`) {
          putBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return jsonResponse({ id: 'conn-portal-1', version: 3, data: putBody.data });
        }
        return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500);
      }),
    );

    // Same installationId missing targetCompanyTenantId repairs in-place while preserving OAuth proof and connectedBy.
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await deployCommand.parseAsync(
      [
        'github',
        'connect',
        '--installation-id',
        '123456',
        '--repo',
        'acme-corp/planning-portal',
        '--format',
        'json',
      ],
      { from: 'user' },
    );

    expect(process.exitCode).toBe(0);
    expect(putBody).toMatchObject({
      version: 2,
      data: {
        tenantId: TENANT_ID,
        targetCompanyTenantId: TENANT_ID,
        installationId: '123456',
        accountLogin: 'acme-corp',
        status: 'connected',
        connectedBy: 'portal-admin-oid',
        customPortalFlag: true,
        metadata: {
          source: 'github-user-oauth',
          proofKind: 'github-user-oauth-v1',
          verifiedGithubUserId: 9001,
          verifiedAccountId: 9001,
        },
      },
    });

    // Different installationId against active Portal OAuth record fails closed with zero PUT/POST writes.
    calls.length = 0;
    output.mockClear();
    process.exitCode = 0;
    currentRecords = [
      {
        ...currentRecords[0],
        data: { ...currentRecords[0].data, targetCompanyTenantId: TENANT_ID } as typeof currentRecords[0]['data'],
      },
    ];
    await deployCommand.parseAsync(
      [
        'github',
        'connect',
        '--installation-id',
        '999999',
        '--repo',
        'acme-corp/planning-portal',
        '--format',
        'json',
      ],
      { from: 'user' },
    );

    expect(process.exitCode).toBe(1);
    expect(calls.some((call) => call.startsWith('PUT ') || call.startsWith('POST '))).toBe(false);
    const conflictResult = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join('')) as {
      ok: boolean;
      error: { code: string; nextAction: string };
    };
    expect(conflictResult.ok).toBe(false);
    expect(conflictResult.error.code).toBe('GITHUB_PORTAL_CONNECTION_CONFLICT');
    expect(conflictResult.error.nextAction).toContain('Admin Portal');
  });

  test('3812-github-connection-cli-flow:AC-2 creates a fresh CLI record via POST without PUT when a disconnected Portal OAuth record has the same installationId', async () => {
    let postedBody: Record<string, unknown> | undefined;
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);
        const identity = tenantIdentityResponse(url);
        if (identity) return identity;
        if (method === 'GET' && url.startsWith(`${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`)) {
          return jsonResponse({
            docs: [
              {
                id: 'conn-portal-disconnected-1',
                version: 4,
                data: {
                  tenantId: TENANT_ID,
                  targetCompanyTenantId: TENANT_ID,
                  installationId: '123456',
                  accountLogin: 'acme-corp',
                  status: 'disconnected',
                  connectedBy: 'portal-admin-oid',
                  connectedAt: '2026-12-01T00:00:00.000Z',
                  customPortalFlag: true,
                  metadata: {
                    source: 'github-user-oauth',
                    proofKind: 'github-user-oauth-v1',
                    verifiedGithubUserId: 9001,
                    verifiedAccountId: 9001,
                  },
                },
              },
            ],
            hasNextPage: false,
          });
        }
        if (method === 'POST' && url === `${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`) {
          postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          return jsonResponse(
            {
              id: 'conn-cli-fresh-1',
              version: 1,
              data: postedBody.data,
            },
            201,
          );
        }
        return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500);
      }),
    );

    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await deployCommand.parseAsync(
      [
        'github',
        'connect',
        '--installation-id',
        '123456',
        '--repo',
        'acme-corp/planning-portal',
        '--format',
        'json',
      ],
      { from: 'user' },
    );

    expect(process.exitCode).toBe(0);
    expect(calls.some((call) => call.startsWith('PUT '))).toBe(false);
    expect(calls).toContain(`POST ${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`);
    expect(postedBody).toEqual({
      data: {
        tenantId: TENANT_ID,
        targetCompanyTenantId: TENANT_ID,
        installationId: '123456',
        accountLogin: 'acme-corp',
        status: 'connected',
        connectedBy: 'test-user-oid',
        connectedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        metadata: {
          source: 'eai-cli',
          repository: 'acme-corp/planning-portal',
        },
      },
    });
    const postedData = postedBody?.data as Record<string, unknown>;
    const postedMetadata = postedData.metadata as Record<string, unknown>;
    expect(postedData.connectedBy).toBe('test-user-oid');
    expect(postedData.customPortalFlag).toBeUndefined();
    expect(postedMetadata.proofKind).toBeUndefined();
    expect(postedMetadata.verifiedGithubUserId).toBeUndefined();
    expect(postedMetadata.verifiedAccountId).toBeUndefined();

    const result = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join('')) as {
      ok: boolean;
      action: string;
      resourceId: string;
      version: number;
      connection: { connectedBy?: string; metadata?: Record<string, unknown> };
    };
    expect(result).toMatchObject({
      ok: true,
      action: 'created',
      resourceId: 'conn-cli-fresh-1',
      version: 1,
      connection: {
        connectedBy: 'test-user-oid',
        metadata: {
          source: 'eai-cli',
          repository: 'acme-corp/planning-portal',
        },
      },
    });
  });

  test('3812-github-connection-cli-flow:AC-2 emits structured JSON on auth failure and sanitizes leaked tokens in API errors', async () => {
    // 1. Auth failure under --format json uses resolveCommandContext onError instead of process.exit text output.
    await clearTokens();
    delete process.env.EAI_ACCESS_TOKEN;
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await deployCommand.parseAsync(
      [
        'github',
        'connect',
        '--installation-id',
        '123456',
        '--repo',
        'acme-corp/planning-portal',
        '--tenant-id',
        TENANT_ID,
        '--format',
        'json',
      ],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);
    const authResult = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join('')) as {
      ok: boolean;
      error: { code: string; message: string; nextAction: string };
    };
    expect(authResult.ok).toBe(false);
    expect(authResult.error.code).toBe('E101');
    expect(authResult.error.nextAction).toContain('eai login');

    // 2. Restore tokens and verify upstream API error redacts bare GitHub tokens, strips escapes, and bounds length.
    process.exitCode = 0;
    output.mockClear();
    process.env.EAI_ACCESS_TOKEN = '<fixture-access-token>';
    await storeTokens({
      accessToken: '<fixture-access-token>',
      refreshToken: '<fixture-refresh-token>',
      expiresAt: Date.now() + 3_600_000,
      tenantId: DEFAULT_PROD_AUTH_TENANT_ID,
      tenantName: DEFAULT_PROD_AUTH_TENANT_NAME,
      clientId: DEFAULT_PROD_AUTH_CLIENT_ID,
      oid: 'test-user-oid',
      upn: 'admin@example.com',
      activeTenantId: TENANT_ID,
      activeTenantName: 'Builder Workspace',
      activeTenantSlug: 'builder-workspace',
      publicApiUrl: API_BASE,
      membershipsCachedAt: Date.now(),
    });
    const classicToken = `${'ghp'}_${'fixtureSecret1234567890'}`;
    const fineGrainedToken = `${'github_pat'}_${'fixture11SECRET_token'}`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        const identity = tenantIdentityResponse(url);
        if (identity) return identity;
        if (method === 'GET' && url.startsWith(`${API_BASE}/v4/data/resources/${TENANT_ID}/github-connection`)) {
          return jsonResponse(
            {
              message: `\u001b[31mDenied\u001b[0m ${classicToken} ${fineGrainedToken} ${'z'.repeat(400)}`,
            },
            500,
          );
        }
        return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500);
      }),
    );

    await deployCommand.parseAsync(
      [
        'github',
        'connect',
        '--installation-id',
        '123456',
        '--repo',
        'acme-corp/planning-portal',
        '--format',
        'json',
      ],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);
    const apiErr = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join('')) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(apiErr.ok).toBe(false);
    expect(apiErr.error.code).toBe('GITHUB_CONNECTION_LIST_FAILED');
    expect(apiErr.error.message.length).toBeLessThanOrEqual(300);
    expect(apiErr.error.message).not.toContain('fixtureSecret1234567890');
    expect(apiErr.error.message).not.toContain('fixture11SECRET_token');
    expect(apiErr.error.message).not.toContain('\u001b');
    expect(apiErr.error.message).toContain('[redacted-key]');
  });
});
