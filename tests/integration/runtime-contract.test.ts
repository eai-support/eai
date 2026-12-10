import { afterEach, describe, expect, test, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { access, chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { validateRuntimeContract } from '../../src/lib/runtime-contract.js';
import { deployCommand, runDeployDoctor } from '../../src/commands/deploy.js';

const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../../dist/index.js', import.meta.url));

async function createRuntimeProject(): Promise<string> {
  const root = join(tmpdir(), `eai-runtime-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, 'eai.runtime.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        capabilities: {
          authjsEntraSignIn: true,
          publicApiBffAccess: true,
          tenantWorkflowConfiguration: true,
        },
        environment: {
          required: [
            'BASE_URL_PUBLIC_API',
            'TENANT_KEYS',
            'ENTRA_CLIENT_ID',
            'AUTH_URL',
          ],
          tenantKeyPattern: {
            keysEnv: 'TENANT_KEYS',
            tenantIdEnv: 'TENANT_{KEY}_ID',
            workflowIdEnv: 'WORKFLOW_{KEY}_ID',
          },
        },
        secrets: {
          required: ['AUTH_SECRET', 'ENTRA_CLIENT_SECRET'],
          optional: [],
        },
        auth: {
          callbackPath: '/api/auth/callback/microsoft-entra-id',
        },
        endpoints: {
          health: '/health',
          authProviders: '/api/auth/providers',
          runtimeConfig: '/api/eai/config',
          bffBasePath: '/api/eai',
          public: [],
          smokeTests: [
            {
              name: 'health',
              method: 'GET',
              path: '/health',
              expectedStatus: 200,
              category: 'app_not_running',
            },
            {
              name: 'auth-providers',
              method: 'GET',
              path: '/api/auth/providers',
              expectedStatus: 200,
              category: 'authjs_config',
            },
            {
              name: 'runtime-config',
              method: 'GET',
              path: '/api/eai/config',
              expectedStatus: 200,
              category: 'tenant_workflow_config',
            },
          ],
        },
      },
      null,
      2,
    ),
  );
  await writeFile(
    join(root, '.env.example'),
    [
      'TENANT_KEYS=template',
      'TENANT_TEMPLATE_ID=<tenant-id>',
      'WORKFLOW_TEMPLATE_ID=<workflow-id>',
    ].join('\n'),
  );
  return root;
}

async function addProtectedReadinessSmoke(root: string): Promise<void> {
  const contract = JSON.parse(
    await readFile(join(root, 'eai.runtime.json'), 'utf8'),
  ) as Record<string, unknown>;
  const endpoints = contract.endpoints as Record<string, unknown>;
  endpoints.smokeTests = [
    ...(endpoints.smokeTests as unknown[]),
    {
      name: 'readiness',
      method: 'GET',
      path: '/api/eai/readiness',
      expectedStatus: 200,
      category: 'app_code_runtime_error',
      headers: {
        'x-eai-readiness-probe': 'tenantinfra',
        authorization: 'Bearer ${EAI_READINESS_PROBE_TOKEN}',
        'x-eai-tenant-id': '${EAI_TENANT_ID}',
        'x-eai-app-key': 'boardapp-og',
        'x-eai-environment': '${EAI_ENVIRONMENT}',
        'x-eai-config-hash': '${EAI_CONFIG_HASH}',
      },
      requiresSecret: 'EAI_READINESS_PROBE_TOKEN',
    },
  ];
  await writeFile(join(root, 'eai.runtime.json'), JSON.stringify(contract, null, 2));
}

describe('runtime contract validation and deploy doctor', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('own Azure setup and trigger use the customer workflow without EAI hosting requests', async () => {
    const root = await createRuntimeProject();
    const originalCwd = process.cwd();
    const originalPath = process.env.PATH;
    const originalLog = process.env.FAKE_GH_LOG;
    const binDir = join(root, 'bin');
    const ghLog = join(root, 'gh.log');
    const fetchMock = vi.fn(() => { throw new Error('Own Azure must not request EAI hosting'); });
    vi.stubGlobal('fetch', fetchMock);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await mkdir(binDir);
      await writeFile(join(binDir, 'gh'), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
case "$1 $2" in
  'secret list') printf '[]\\n' ;;
  'workflow run') exit 0 ;;
  *) exit 91 ;;
esac
`);
      await chmod(join(binDir, 'gh'), 0o755);
      await writeFile(join(root, '.env.local'), 'NEXT_PUBLIC_APP_NAME=customer-azure\n');
      process.env.PATH = `${binDir}:${originalPath ?? ''}`;
      process.env.FAKE_GH_LOG = ghLog;
      process.chdir(root);

      await deployCommand.parseAsync(['setup', '--repo', 'customer/azure-app'], { from: 'user' });
      const workflow = await readFile(join(root, '.github/workflows/deploy-demo.yml'), 'utf8');
      expect(workflow).toContain('uses: azure/login@v2');
      expect(workflow).toContain('az webapp deploy');
      expect(workflow).toContain('client-id: ${{ secrets.AZUREAPPSERVICE_CLIENTID }}');
      expect(workflow).toContain('subscription-id: ${{ secrets.AZUREAPPSERVICE_SUBSCRIPTIONID }}');
      expect(workflow).not.toContain('source-unknown');
      expect(workflow).not.toContain('cli-managed');

      output.mockClear();
      await deployCommand.parseAsync(['env', '--provider', 'azure', '--format', 'json'], { from: 'user' });
      expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
        provider: 'azure', validationStatus: 'pass',
        requiredProtectedEnvNames: expect.arrayContaining(['AUTH_SECRET', 'ENTRA_CLIENT_SECRET']),
      });
      await deployCommand.parseAsync([
        'trigger', '--repo', 'customer/azure-app', '--branch', 'customer-preview', '--format', 'json',
      ], { from: 'user' });
      expect((await readFile(ghLog, 'utf8')).trim().split('\n')).toEqual([
        ...Array<string>(5).fill('secret list --repo customer/azure-app'),
        'workflow run deploy-demo.yml --repo customer/azure-app --ref customer-preview',
      ]);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      process.chdir(originalCwd);
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalLog === undefined) delete process.env.FAKE_GH_LOG;
      else process.env.FAKE_GH_LOG = originalLog;
      vi.unstubAllGlobals();
      await rm(root, { recursive: true, force: true });
    }
  });

  test('validates a provider-neutral runtime contract with tenant/workflow keys', async () => {
    const root = await createRuntimeProject();
    try {
      const result = await validateRuntimeContract(root);
      expect(result.status).toBe('pass');
      expect(result.summary.requiredEnv).toContain('BASE_URL_PUBLIC_API');
      expect(result.summary.requiredSecrets).toContain('AUTH_SECRET');
      expect(result.summary.smokeTests).toHaveLength(3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  async function withAppSettings(
    settings: string[],
    check: (result: Awaited<ReturnType<typeof validateRuntimeContract>>) => void,
  ): Promise<void> {
    const root = await createRuntimeProject();
    try {
      const contractPath = join(root, 'eai.runtime.json');
      const contract = JSON.parse(await readFile(contractPath, 'utf8')) as {
        environment: { required: string[]; optional?: string[] };
      };
      contract.environment.required.push('NEXT_PUBLIC_EAI_TENANT_ID');
      contract.environment.optional = ['EAI_TENANT_MODE', 'EAI_COMPANY_SIGN_IN_ENABLED'];
      await writeFile(contractPath, JSON.stringify(contract));
      await writeFile(join(root, '.env.local'), `${settings.join('\n')}\n`);
      check(await validateRuntimeContract(root));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  test.each([
    { name: 'default fixed mode', settings: [] },
    { name: 'explicit fixed mode, company sign-in on', settings: ['EAI_TENANT_MODE=fixed', 'EAI_COMPANY_SIGN_IN_ENABLED=true'] },
  ])('3796-apps-sso-cli:AC-2 accepts the app settings ($name) and keeps the workspace ID required', async ({ settings }) => {
    await withAppSettings(settings, (result) => {
      expect(result.status).toBe('pass');
      expect(result.summary.requiredEnv).toContain('NEXT_PUBLIC_EAI_TENANT_ID');
      expect(result.summary.optionalEnv).toEqual(['EAI_TENANT_MODE', 'EAI_COMPANY_SIGN_IN_ENABLED']);
    });
  });

  test('3796-apps-sso-cli:AC-2 group mode makes the workspace ID optional', async () => {
    await withAppSettings(['EAI_TENANT_MODE=group'], (result) => {
      expect(result.status).toBe('pass');
      expect(result.summary.requiredEnv).not.toContain('NEXT_PUBLIC_EAI_TENANT_ID');
      expect(result.summary.optionalEnv).toContain('NEXT_PUBLIC_EAI_TENANT_ID');
    });
  });

  test.each([
    { setting: 'EAI_TENANT_MODE=groups', code: 'runtime_tenant_mode_invalid' },
    { setting: 'EAI_COMPANY_SIGN_IN_ENABLED=TRUE', code: 'runtime_company_sign_in_invalid' },
  ])('3796-apps-sso-cli:AC-2 refuses $setting', async ({ setting, code }) => {
    await withAppSettings([setting], (result) => {
      expect(result.status).toBe('fail');
      expect(result.findings).toEqual(expect.arrayContaining([expect.objectContaining({ code, severity: 'error' })]));
    });
  });

  test('fails validation when a TENANT_KEYS entry lacks a workflow id declaration', async () => {
    const root = await createRuntimeProject();
    try {
      await writeFile(
        join(root, '.env.example'),
        ['TENANT_KEYS=template', 'TENANT_TEMPLATE_ID=<tenant-id>'].join('\n'),
      );
      const result = await validateRuntimeContract(root);
      expect(result.status).toBe('fail');
      expect(result.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'runtime_tenant_key_missing_workflow_id',
            severity: 'error',
          }),
        ]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('JSON commands expose protected environment variable names without redaction', async () => {
    const root = await createRuntimeProject();
    try {
      const commandEnv = {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        NO_UPDATE_NOTIFIER: '1',
      };
      const runtime = await execFileAsync(
        process.execPath,
        [cliEntry, 'runtime', 'validate', '--format', 'json'],
        { cwd: root, env: commandEnv },
      );
      const runtimeJson = JSON.parse(runtime.stdout) as {
        summary: {
          requiredProtectedEnvNames: string[];
          optionalProtectedEnvNames: string[];
        };
      };

      expect(runtimeJson.summary.requiredProtectedEnvNames).toContain('AUTH_SECRET');
      expect(runtimeJson.summary.optionalProtectedEnvNames).not.toContain('EAI_SERVICE_CLIENT_SECRET');
      expect(runtime.stdout).not.toContain('[redacted]');

      const deploy = await execFileAsync(
        process.execPath,
        [cliEntry, 'deploy', 'env', '--provider', 'generic', '--format', 'json'],
        { cwd: root, env: commandEnv },
      );
      const deployJson = JSON.parse(deploy.stdout) as {
        requiredProtectedEnvNames: string[];
        optionalProtectedEnvNames: string[];
      };

      expect(deployJson.requiredProtectedEnvNames).toContain('ENTRA_CLIENT_SECRET');
      expect(deployJson.optionalProtectedEnvNames).not.toContain('OBO_CLIENT_SECRET');
      expect(deploy.stdout).not.toContain('[redacted]');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('deploy doctor classifies runtime config failures even when health passes', async () => {
    const root = await createRuntimeProject();
    const originalCwd = process.cwd();
    process.chdir(root);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/health')) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.endsWith('/api/auth/providers')) {
          return new Response(JSON.stringify({ 'microsoft-entra-id': { id: 'microsoft-entra-id' } }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ tenants: { template: { tenantId: 'tenant-id' } } }),
          { status: 200 },
        );
      }),
    );

    try {
      const result = await runDeployDoctor('https://app.example.com');
      expect(result.status).toBe('fail');
      expect(result.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'runtime-config',
            category: 'tenant_workflow_config',
            status: 'fail',
          }),
        ]),
      );
    } finally {
      process.chdir(originalCwd);
      await rm(root, { recursive: true, force: true });
    }
  });

  test('deploy doctor bounds a stalled response body with the probe deadline', async () => {
    const root = await createRuntimeProject();
    const originalCwd = process.cwd();
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    process.chdir(root);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => nativeTimeout(25));
    let body!: ReadableStreamDefaultController;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/health')
      ? new Response(new ReadableStream({ start(controller) { body = controller; } }), { status: 200 })
      : new Response(JSON.stringify({ ok: true }), { status: 200 })));
    try {
      const result = await runDeployDoctor('https://app.example.com');
      expect(result.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'health', category: 'app_not_running', status: 'fail' }),
      ]));
    } finally {
      body.close();
      process.chdir(originalCwd);
      await rm(root, { recursive: true, force: true });
    }
  });

  test('preserves, interpolates, and sends authenticated readiness headers without exposing secrets', async () => {
    const root = await createRuntimeProject();
    await addProtectedReadinessSmoke(root);
    const originalCwd = process.cwd();
    process.chdir(root);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/auth/providers')) {
        return new Response(JSON.stringify({ entra: { id: 'entra' } }), { status: 200 });
      }
      if (url.endsWith('/api/eai/config')) {
        return new Response(JSON.stringify({
          tenants: { boardapp: { tenantId: 'tenant-id', workflowId: 'workflow-id' } },
        }), { status: 200 });
      }
      if (url.endsWith('/api/eai/readiness')) {
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer probe-secret-value');
        expect(headers.get('x-eai-readiness-probe')).toBe('tenantinfra');
        expect(headers.get('x-eai-tenant-id')).toBe('tenant-id');
        expect(headers.get('x-eai-app-key')).toBe('boardapp-og');
        expect(headers.get('x-eai-environment')).toBe('production');
        expect(headers.get('x-eai-config-hash')).toBe('config-hash');
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const validation = await validateRuntimeContract(root);
      expect(validation.summary.smokeTests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'readiness',
            requiresSecret: 'EAI_READINESS_PROBE_TOKEN',
            headers: expect.objectContaining({
              authorization: 'Bearer ${EAI_READINESS_PROBE_TOKEN}',
            }),
          }),
        ]),
      );

      const result = await runDeployDoctor('https://app.example.com', {
        environment: {
          EAI_READINESS_PROBE_TOKEN: 'probe-secret-value',
          EAI_TENANT_ID: 'tenant-id',
          EAI_ENVIRONMENT: 'production',
          EAI_CONFIG_HASH: 'config-hash',
        },
      });

      expect(result.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'readiness', status: 'pass', httpStatus: 200, authenticated: true }),
        ]),
      );
      expect(result.authenticatedReadiness).toBe(true);
      expect(JSON.stringify(result)).not.toContain('probe-secret-value');
      await expect(access(join(root, '.eai', 'deploy-doctor.json'))).rejects.toThrow();
    } finally {
      process.chdir(originalCwd);
      await rm(root, { recursive: true, force: true });
    }
  });

  test('does not treat a literal authorization header as authenticated readiness', async () => {
    const root = await createRuntimeProject();
    await addProtectedReadinessSmoke(root);
    const contract = JSON.parse(await readFile(join(root, 'eai.runtime.json'), 'utf8')) as {
      endpoints: { smokeTests: Array<{ name: string; headers?: Record<string, string> }> };
    };
    const readiness = contract.endpoints.smokeTests.find(testCase => testCase.name === 'readiness');
    if (!readiness?.headers) throw new Error('Readiness fixture is missing headers.');
    readiness.headers.authorization = 'Bearer literal-value';
    await writeFile(join(root, 'eai.runtime.json'), JSON.stringify(contract, null, 2));
    const originalCwd = process.cwd();
    process.chdir(root);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/api/auth/providers')) return new Response(JSON.stringify({ entra: { id: 'entra' } }), { status: 200 });
      if (url.endsWith('/api/eai/config')) {
        return new Response(JSON.stringify({ tenants: { boardapp: { tenantId: 'tenant-id', workflowId: 'workflow-id' } } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    try {
      const result = await runDeployDoctor('https://app.example.com', {
        environment: {
          EAI_READINESS_PROBE_TOKEN: 'present-but-unused',
          EAI_TENANT_ID: 'tenant-id',
          EAI_ENVIRONMENT: 'production',
          EAI_CONFIG_HASH: 'config-hash',
        },
      });
      expect(result.authenticatedReadiness).toBe(false);
      expect(result.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'readiness', status: 'pass', authenticated: false }),
      ]));
    } finally {
      process.chdir(originalCwd);
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    { name: 'other-authenticated-probe', path: '/api/eai/readiness' },
    { name: 'readiness', path: '/api/eai/other-authenticated-probe' },
  ])('does not substitute another authenticated probe for canonical readiness: $name $path', async probe => {
    const root = await createRuntimeProject();
    const contract = JSON.parse(await readFile(join(root, 'eai.runtime.json'), 'utf8')) as {
      endpoints: { smokeTests: unknown[] };
    };
    contract.endpoints.smokeTests.push({
      ...probe,
      method: 'GET',
      expectedStatus: 200,
      headers: { authorization: 'Bearer ${OTHER_PROBE_TOKEN}' },
      requiresSecret: 'OTHER_PROBE_TOKEN',
    });
    await writeFile(join(root, 'eai.runtime.json'), JSON.stringify(contract, null, 2));
    const originalCwd = process.cwd();
    process.chdir(root);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/api/auth/providers')) return new Response(JSON.stringify({ entra: { id: 'entra' } }), { status: 200 });
      if (url.endsWith('/api/eai/config')) {
        return new Response(JSON.stringify({ tenants: { boardapp: { tenantId: 'tenant-id', workflowId: 'workflow-id' } } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    try {
      const result = await runDeployDoctor('https://app.example.com', {
        environment: { OTHER_PROBE_TOKEN: 'other-probe-secret' },
      });
      expect(result.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: probe.name, path: probe.path, status: 'pass', authenticated: true }),
      ]));
      expect(result.authenticatedReadiness).toBe(false);
    } finally {
      process.chdir(originalCwd);
      await rm(root, { recursive: true, force: true });
    }
  });

  test('does not send a protected readiness request when the required secret is missing', async () => {
    const root = await createRuntimeProject();
    await addProtectedReadinessSmoke(root);
    const originalCwd = process.cwd();
    process.chdir(root);
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/api/auth/providers')) {
        return new Response(JSON.stringify({ entra: { id: 'entra' } }), { status: 200 });
      }
      if (url.endsWith('/api/eai/config')) {
        return new Response(JSON.stringify({
          tenants: { boardapp: { tenantId: 'tenant-id', workflowId: 'workflow-id' } },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const strictResult = await runDeployDoctor('https://app.example.com', {
        environment: {
          EAI_TENANT_ID: 'tenant-id',
          EAI_ENVIRONMENT: 'production',
          EAI_CONFIG_HASH: 'config-hash',
        },
        requireAuthenticatedReadiness: true,
      });

      expect(strictResult.status).toBe('fail');
      expect(strictResult.authenticatedReadiness).toBe(false);
      expect(strictResult.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'readiness',
            status: 'fail',
            category: 'authenticated_probe_not_available',
            message: expect.stringContaining('EAI_READINESS_PROBE_TOKEN'),
          }),
        ]),
      );
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/api/eai/readiness'))).toBe(false);
    } finally {
      process.chdir(originalCwd);
      await rm(root, { recursive: true, force: true });
    }
  });

  test('skips TenantInfra readiness probe in local developer CLI runs without failing verdict (3815-deploy-doctor-custom-apps:AC-2)', async () => {
    const root = await createRuntimeProject();
    await addProtectedReadinessSmoke(root);
    const originalCwd = process.cwd();
    process.chdir(root);
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/api/auth/providers')) {
        return new Response(JSON.stringify({ entra: { id: 'entra' } }), { status: 200 });
      }
      if (url.endsWith('/api/eai/config')) {
        return new Response(JSON.stringify({
          tenants: { boardapp: { tenantId: 'tenant-id', workflowId: 'workflow-id' } },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const localResult = await runDeployDoctor('https://app.example.com', {
        environment: {
          EAI_TENANT_ID: 'tenant-id',
          EAI_ENVIRONMENT: 'production',
          EAI_CONFIG_HASH: 'config-hash',
        },
      });

      expect(localResult.status).toBe('pass');
      expect(localResult.authenticatedReadiness).toBe(false);
      expect(localResult.summary.skip).toBe(1);
      expect(localResult.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'readiness',
            status: 'skip',
            category: 'authenticated_probe_not_available',
            message: expect.stringContaining('EAI_READINESS_PROBE_TOKEN'),
          }),
        ]),
      );
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/api/eai/readiness'))).toBe(false);
    } finally {
      process.chdir(originalCwd);
      await rm(root, { recursive: true, force: true });
    }
  });

  test('passes runtime-config without workflowId for custom CLI apps while requiring tenantId (3815-deploy-doctor-custom-apps:AC-1)', async () => {
    const root = await createRuntimeProject();
    await addProtectedReadinessSmoke(root);
    // Real eai-app-template scaffolds ship these reserved directories even on custom apps without workflows.
    await mkdir(join(root, 'src', 'lib', 'generated-workflow'), { recursive: true });
    await mkdir(join(root, 'src', 'components', 'generated-workflow'), { recursive: true });
    await writeFile(
      join(root, '.env.local'),
      [
        'TENANT_KEYS=trust-administration-v2',
        'TENANT_TRUST_ADMINISTRATION_V2_ID=2ad0094c-1baf-8efd-7c4e-84cc9b4fa66b',
        'WORKFLOW_TRUST_ADMINISTRATION_V2_ID=',
      ].join('\n'),
    );
    const originalCwd = process.cwd();
    process.chdir(root);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/health')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
        if (url.endsWith('/api/auth/providers')) {
          return new Response(JSON.stringify({ 'microsoft-entra-id': { id: 'microsoft-entra-id' } }), { status: 200 });
        }
        if (url.endsWith('/api/eai/config')) {
          return new Response(
            JSON.stringify({ tenants: { 'trust-administration-v2': { tenantId: '2ad0094c-1baf-8efd-7c4e-84cc9b4fa66b' } } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );

    try {
      const passing = await runDeployDoctor('https://app.example.com', { environment: {} });
      expect(passing.status).toBe('pass');
      expect(passing.authenticatedReadiness).toBe(false);
      expect(passing.summary.fail).toBe(0);
      expect(passing.summary.skip).toBe(1);
      expect(passing.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'runtime-config', status: 'pass', httpStatus: 200 }),
          expect.objectContaining({ name: 'readiness', status: 'skip', category: 'authenticated_probe_not_available' }),
        ]),
      );

      // Whitespace-only readiness token is treated as missing (never sent).
      const probeEnvName = 'EAI_READINESS_PROBE_TOKEN';
      const whitespaceTokenResult = await runDeployDoctor('https://app.example.com', {
        environment: { [probeEnvName]: '   ' },
      });
      expect(whitespaceTokenResult.status).toBe('pass');
      expect(whitespaceTokenResult.authenticatedReadiness).toBe(false);
      expect(whitespaceTokenResult.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'readiness', status: 'skip', category: 'authenticated_probe_not_available' }),
        ]),
      );

      // When EAI_READINESS_PROBE_TOKEN IS set, missing another required probe header still fails closed (AC-2).
      const missingHeaderResult = await runDeployDoctor('https://app.example.com', {
        environment: {
          [probeEnvName]: ['probe', 'fixture', 'val'].join('-'),
          EAI_TENANT_ID: 'tenant-id',
          EAI_ENVIRONMENT: 'production',
        },
      });
      expect(missingHeaderResult.status).toBe('fail');
      expect(missingHeaderResult.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'readiness',
            status: 'fail',
            category: 'config_missing',
            message: expect.stringContaining('EAI_CONFIG_HASH'),
          }),
        ]),
      );

      // --require-authenticated-readiness fails closed in --url mode even if readiness probe is omitted from contract (AC-2).
      const noReadinessRoot = await createRuntimeProject();
      try {
        process.chdir(noReadinessRoot);
        const strictMissingProbe = await runDeployDoctor('https://app.example.com', {
          environment: {},
          requireAuthenticatedReadiness: true,
        });
        expect(strictMissingProbe.status).toBe('fail');
        expect(strictMissingProbe.authenticatedReadiness).toBe(false);
        expect(strictMissingProbe.checks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: 'readiness',
              status: 'fail',
              category: 'authenticated_probe_not_available',
            }),
          ]),
        );
      } finally {
        process.chdir(root);
        await rm(noReadinessRoot, { recursive: true, force: true });
      }

      // Still fails when tenantId is missing for a custom CLI app.
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url.endsWith('/api/auth/providers')) {
            return new Response(JSON.stringify({ entra: { id: 'entra' } }), { status: 200 });
          }
          if (url.endsWith('/api/eai/config')) {
            return new Response(
              JSON.stringify({ tenants: { 'trust-administration-v2': { tenantId: '' } } }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }),
      );
      const missingTenant = await runDeployDoctor('https://app.example.com', { environment: {} });
      expect(missingTenant.status).toBe('fail');
      expect(missingTenant.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'runtime-config',
            status: 'fail',
            category: 'tenant_workflow_config',
            message: expect.stringContaining('tenantId'),
          }),
        ]),
      );
    } finally {
      process.chdir(originalCwd);
      await rm(root, { recursive: true, force: true });
    }
  });

  test('classifies a local BFF 401 separately from PublicAPI authorization', async () => {
    const root = await createRuntimeProject();
    await addProtectedReadinessSmoke(root);
    const originalCwd = process.cwd();
    process.chdir(root);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/api/auth/providers')) {
        return new Response(JSON.stringify({ entra: { id: 'entra' } }), { status: 200 });
      }
      if (url.endsWith('/api/eai/config')) {
        return new Response(JSON.stringify({
          tenants: { boardapp: { tenantId: 'tenant-id', workflowId: 'workflow-id' } },
        }), { status: 200 });
      }
      if (url.endsWith('/api/eai/readiness')) {
        return new Response(JSON.stringify({ code: 'UNAUTHORIZED' }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    try {
      const result = await runDeployDoctor('https://app.example.com', {
        environment: {
          EAI_READINESS_PROBE_TOKEN: 'probe-secret-value',
          EAI_TENANT_ID: 'tenant-id',
          EAI_ENVIRONMENT: 'production',
          EAI_CONFIG_HASH: 'config-hash',
        },
      });
      expect(result.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'readiness',
            status: 'fail',
            category: 'app_bff_authorization',
            httpStatus: 401,
          }),
        ]),
      );
    } finally {
      process.chdir(originalCwd);
      await rm(root, { recursive: true, force: true });
    }
  });

  test('rejects app-only service identity and anonymous platform access in tenant app contracts', async () => {
    const root = await createRuntimeProject();
    try {
      const contract = JSON.parse(
        await readFile(join(root, 'eai.runtime.json'), 'utf8'),
      ) as Record<string, unknown>;
      contract.serviceIdentity = {
        preferred: {
          clientId: 'EAI_SERVICE_CLIENT_ID',
          clientSecret: 'EAI_SERVICE_CLIENT_SECRET',
          targetScope: 'EAI_SERVICE_TARGET_SCOPE',
          tenantName: 'EAI_SERVICE_TENANT_NAME',
        },
      };
      contract.endpoints = {
        ...(contract.endpoints as Record<string, unknown>),
        public: [
          {
            method: 'GET',
            path: '/api/public/feed',
            serverSidePlatformAccess: true,
          },
        ],
      };
      await writeFile(join(root, 'eai.runtime.json'), JSON.stringify(contract, null, 2));

      const result = await validateRuntimeContract(root);
      expect(result.status).toBe('fail');
      expect(result.findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'runtime_service_identity_not_supported',
            severity: 'error',
          }),
          expect.objectContaining({
            code: 'runtime_anonymous_platform_access_not_supported',
            severity: 'error',
          }),
        ]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
