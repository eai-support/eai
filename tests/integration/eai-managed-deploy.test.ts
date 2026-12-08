import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTestEnvironment, type TestEnvironment } from '../helpers/test-env.js';
import { clearTokens, storeTokens } from '../../src/lib/auth.js';
import * as commandContext from '../../src/lib/context.js';
import {
  DEFAULT_PROD_AUTH_CLIENT_ID,
  DEFAULT_PROD_AUTH_TENANT_ID,
  DEFAULT_PROD_AUTH_TENANT_NAME,
  getActiveProfile,
  setActiveProfile,
} from '../../src/lib/profile.js';
import { loadManagedRetryAuthority, saveManagedRecoveryAuthority } from '../../src/commands/eai-managed-deploy-recovery.js';
import { eaiManagedDeployCommand } from '../../src/commands/eai-managed-deploy.js';
import { deployCommand } from '../../src/commands/deploy.js';
import { buildCliManagedSourceBundle } from '../../src/lib/eai-managed-source.js';
import { claimManagedDeployDispatch, installCanonicalManagedDeployFiles, buildManagedDeployConfigHash, managedDeployNonceSha256, managedDeployStatePath, saveManagedDeployState, type ManagedDeployState } from '../../src/lib/eai-managed-deploy.js';

const exec = promisify(execFile);
const API_BASE = 'https://test-api.au.myenterprise.ai/public';
const TENANT_ID = 'company-tenant';
const ACTOR_BINDING = {
  actorId: 'test-user-oid', githubLinkSessionId: 'github-link-123', githubUserId: 123,
  githubLogin: 'linked-user', githubProofId: 'proof-123',
} as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function linkedGitHubSession(
  status: 'verified' | 'pending' = 'verified',
  targetTenantId = TENANT_ID,
): Record<string, unknown> {
  return {
    schemaVersion: 'eai.cli_managed_github_link_session.v1', sessionId: 'github-link-123', status,
    tenantId: TENANT_ID, appKey: 'planning-portal', targetTenantId, environment: 'preview', actorId: 'test-user-oid',
    expiresAt: new Date(Date.now() + 600_000).toISOString(), browserUrl: 'https://dev-admin-portal.myenterprise.ai/api/platform/generated-apps/github-user?ticket=fixture',
    ...(status === 'verified' ? { verifiedGithubUser: { id: 123, login: 'linked-user', proofId: 'proof-123', actorId: 'test-user-oid' } } : {}),
  };
}

function completeUnifiedOperation(options: {
  targetTenantId?: string;
  branch?: string;
  commitSha?: string;
  configHash?: string;
  environment?: string;
  operationId?: string;
  sourceMode?: 'source-unknown' | 'eai-cli-generated';
  repoOwner?: string;
  repoName?: string;
} = {}): Record<string, unknown> {
  const targetTenantId = options.targetTenantId ?? TENANT_ID;
  const branch = options.branch ?? 'main';
  const commitSha = options.commitSha ?? 'a'.repeat(40);
  const configHash = options.configHash ?? `sha256:${'b'.repeat(64)}`;
  const environment = options.environment ?? 'preview';
  const operationId = options.operationId ?? 'source-unknown-abc123';
  const sourceMode = options.sourceMode ?? 'source-unknown';
  const repoOwner = options.repoOwner ?? 'enterprise';
  const repoName = options.repoName ?? 'planning-portal';
  return {
    tenantId: TENANT_ID, appScopeTenantId: TENANT_ID, targetTenantId,
    appKey: 'planning-portal', operationId, environment,
    sourceMode, sourceStatus: 'completed', configHash, status: 'active',
    requiresTenantInfra: true, deploymentId: 'dep-1', activeUrl: 'https://planning.example.com',
    latestPointerVersion: 3, expectedLatestVersion: 3,
    runtimeIdentity: { clientId: 'runtime-client', principalId: 'runtime-principal' },
    deployment: { deploymentId: 'dep-1', status: 'active' },
    doctor: {
      deploymentId: 'dep-1', status: 'active', ready: true,
      scope: { tenantId: targetTenantId, appKey: 'planning-portal', environment },
    },
    sourceRevision: {
      operationId, sourceMode,
      appScopeTenantId: TENANT_ID, targetTenantId,
      repoOwner, repoName, repositoryId: 123, installationId: 12345,
      branchRef: `refs/heads/${branch}`, workflowPath: '.github/workflows/eai-app.yml',
      workflowHeadBranch: branch, sourceCommitSha: commitSha, commitSha, workflowRunId: '789',
      workflowBlobSha: 'f'.repeat(40), collectorDigest: `sha256:${'1'.repeat(64)}`, configHash,
      ...(sourceMode === 'eai-cli-generated' ? { reviewHeadSha: commitSha } : {}),
      artifactDigest: `sha256:${'c'.repeat(64)}`,
      imageArtifact: { id: '987', name: 'eai-generated-app-image', archiveDigest: `sha256:${'d'.repeat(64)}` },
      imageDigest: `sha256:${'e'.repeat(64)}`,
    },
    setup: {
      targetTenantId, environment, repo: { owner: repoOwner, name: repoName },
      repositoryId: 123, installationId: 12345,
      workflowPath: '.github/workflows/eai-app.yml', ref: `refs/heads/${branch}`, commitSha, sourceCommitSha: commitSha, configHash,
      ...(sourceMode === 'eai-cli-generated' ? { reviewHeadSha: commitSha } : {}),
      nonceSha256: managedDeployNonceSha256('one-time-nonce'), deployOnSuccess: true,
      ...ACTOR_BINDING,
    },
  };
}

function completedManagedPublication(): Record<string, unknown> {
  return {
    schemaVersion: 'eai.cli_managed_source_operation.v1', sourceMode: 'eai-cli-generated',
    operationId: 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', status: 'completed',
    tenantId: TENANT_ID, targetTenantId: TENANT_ID, appKey: 'planning-portal', environment: 'preview',
    actorId: 'test-user-oid', templateCommitSha: 'a'.repeat(40),
    bundleSha256: `sha256:${'b'.repeat(64)}`, configHash: `sha256:${'c'.repeat(64)}`,
    verifiedGithubUser: linkedGitHubSession().verifiedGithubUser,
    repository: { owner: 'eai-generated-apps', name: 'app' },
    review: { mergedSha: 'a'.repeat(40) },
    deployment: { status: 'ready', liveUrl: 'https://live.example.test' },
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  };
}

function failedManagedPublication(): Record<string, unknown> {
  return {
    ...completedManagedPublication(),
    status: 'failed',
    review: undefined,
    deployment: undefined,
    error: { code: 'PUBLICATION_FAILED' },
  };
}

function customerRetryState(options: {
  targetTenantId?: string;
  environment?: string;
  publicApiUrl?: string;
} = {}): ManagedDeployState {
  return {
    profileName: 'default', schema: 'eai.managed-deploy-state.v1', tenantId: TENANT_ID,
    targetTenantId: options.targetTenantId ?? TENANT_ID,
    appKey: 'planning-portal', operationId: 'source-unknown-abc123', nonce: 'one-time-nonce',
    repo: 'enterprise/planning-portal', branch: 'main', ref: 'refs/heads/main',
    commitSha: 'a'.repeat(40), workflowPath: '.github/workflows/eai-app.yml',
    configHash: `sha256:${'b'.repeat(64)}`, environment: options.environment ?? 'preview',
    installationId: 12345, publicApiUrl: options.publicApiUrl ?? API_BASE,
    ...ACTOR_BINDING,
  };
}

function customerOperationSetup(
  state: ManagedDeployState,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    targetTenantId: state.targetTenantId,
    environment: state.environment,
    workflowPath: state.workflowPath,
    ref: state.ref,
    commitSha: state.commitSha, sourceCommitSha: state.commitSha,
    repositoryId: 123, installationId: state.installationId,
    configHash: state.configHash,
    nonceSha256: managedDeployNonceSha256(state.nonce),
    actorId: state.actorId,
    githubLinkSessionId: state.githubLinkSessionId,
    repo: { owner: 'enterprise', name: 'planning-portal' },
    deployOnSuccess: true,
    ...extra,
  };
}

describe('eai deploy app --target eai', () => {
  let env: TestEnvironment;
  let projectRoot: string;
  let original: NodeJS.ProcessEnv;

  function stubManagedOperation(operation?: Record<string, unknown>): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${API_BASE}/v4/identity/tenants`) {
        return jsonResponse({ tenants: [{ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] }] });
      }
      if (url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}` || url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}/management`) {
        return jsonResponse({ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] });
      }
      if (url.includes('/managed-deployments/operations/')) {
        if (operation) return jsonResponse({ ...(!Object.hasOwn(operation, 'environment') ? { environment: 'preview' } : {}), ...operation });
        if (url.includes('/operations/cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')) return jsonResponse(completeUnifiedOperation({ operationId: 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', sourceMode: 'eai-cli-generated', repoOwner: 'eai-generated-apps', repoName: 'app', configHash: `sha256:${'c'.repeat(64)}` }));
        return jsonResponse({ message: 'operation missing' }, 404);
      }
      if (url.endsWith('/cli-managed-source/github-link-sessions') || url.includes('/cli-managed-source/github-link-sessions/github-link-123?')) return jsonResponse(linkedGitHubSession());
      return jsonResponse({ message: `Unhandled GET ${url}` }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  beforeEach(async () => {
    original = { ...process.env };
    env = await createTestEnvironment();
    projectRoot = join(env.dir, 'project');
    await mkdir(projectRoot, { mode: 0o700 });
    setActiveProfile('default');
    process.chdir(projectRoot);
    process.env.HOME = env.dir;
    process.env.USERPROFILE = env.dir;
    await saveManagedRecoveryAuthority({ profileName: 'default', schema: 'eai.managed-recovery-authority.v1', operationId: 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', tenantId: TENANT_ID, targetTenantId: TENANT_ID, appKey: 'planning-portal', actorId: 'test-user-oid', publicApiUrl: API_BASE });
    expect(managedDeployStatePath('source-unknown-fixture')).toContain(env.dir);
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
      upn: 'builder@example.com',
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

  test('source move opens only the exact Portal handoff after active source readback', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const sourceOperationId = 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const calls: string[] = [];
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url === `${API_BASE}/v4/identity/tenants`) return jsonResponse({ tenants: [{ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] }] });
      if (url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}` || url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}/management`) return jsonResponse({ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] });
      if (url.includes(`/cli-managed-source/operations/${sourceOperationId}?`)) return jsonResponse({
        ...completedManagedPublication(),
        repository: { owner: 'eai-generated-apps', name: 'app', id: 123, nodeId: 'R_fixture' },
        review: { mergedCommitSha: 'a'.repeat(40) },
      });
      if (url.includes(`/managed-deployments/operations/${sourceOperationId}?`)) return jsonResponse(completeUnifiedOperation({
        operationId: sourceOperationId, sourceMode: 'eai-cli-generated', repoOwner: 'eai-generated-apps', repoName: 'app', configHash: `sha256:${'c'.repeat(64)}`,
      }));
      if (url.includes('/cli-managed-source/github-link-sessions/github-link-123?')) return jsonResponse(linkedGitHubSession());
      return jsonResponse({ message: `Unhandled ${url}` }, 500);
    }));

    await deployCommand.parseAsync(['source', 'move', 'planning-portal', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID, '--environment', 'preview', '--source-operation', sourceOperationId, '--no-open', '--format', 'json'], { from: 'user' });
    expect(process.exitCode).toBe(0);
    const result = JSON.parse(output.mock.calls.map(call => String(call[0])).join('')) as Record<string, unknown>;
    expect(result).toMatchObject({ status: 'browser_handoff', sourceOperationId, repositoryId: 123 });
    expect(result.portalUrl).toBe(`https://test-admin-portal.myenterprise.ai/platform/apps/planning-portal/deployment?sourceChoice=move&sourceOperationId=${sourceOperationId}`);
    expect(calls.some(call => !call.startsWith('GET '))).toBe(false);
    expect(calls.some(call => call.includes('/github-link-sessions/'))).toBe(false);
  });

  test('source move fails closed when the active deployment is a different source', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const sourceOperationId = 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${API_BASE}/v4/identity/tenants`) return jsonResponse({ tenants: [{ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] }] });
      if (url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}` || url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}/management`) return jsonResponse({ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] });
      if (url.includes(`/cli-managed-source/operations/${sourceOperationId}?`)) return jsonResponse({
        ...completedManagedPublication(), githubLinkSessionId: 'github-link-123',
        repository: { owner: 'eai-generated-apps', name: 'app', id: 123, nodeId: 'R_fixture' },
        review: { mergedCommitSha: 'a'.repeat(40) },
      });
      if (url.includes(`/managed-deployments/operations/${sourceOperationId}?`)) return jsonResponse(completeUnifiedOperation({
        operationId: sourceOperationId, sourceMode: 'source-unknown', repoOwner: 'eai-generated-apps', repoName: 'app', configHash: `sha256:${'c'.repeat(64)}`,
      }));
      return jsonResponse({ message: `Unhandled ${url}` }, 500);
    }));

    await deployCommand.parseAsync(['source', 'move', 'planning-portal', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID, '--environment', 'preview', '--source-operation', sourceOperationId, '--no-open', '--format', 'json'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(output.mock.calls.map(call => String(call[0])).join(''))).toMatchObject({ error: { code: 'SOURCE_MOVE_DEPLOYMENT_MISMATCH' } });
  });

  test.each(['unapproved', 'accepted', 'lost-response', 'unsafe-directory', 'existing-authority'] as const)('checks ignored file approval and saves recovery authority before source upload: %s', async (uploadOutcome) => {
    const authorityPath = managedDeployStatePath('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    let retainedAuthority: string | undefined;
    if (uploadOutcome === 'existing-authority') {
      const retained = JSON.parse(await readFile(authorityPath, 'utf8'));
      retained.publicApiUrl = 'https://test-api.ca.myenterprise.ai/public';
      retainedAuthority = `${JSON.stringify(retained)}\n`;
      await writeFile(authorityPath, retainedAuthority, { mode: 0o600 });
    } else {
      await rm(authorityPath);
    }
    await mkdir(join(projectRoot, 'src/app'), { recursive: true, mode: 0o700 });
    await writeFile(join(projectRoot, 'src/app/page.tsx'), 'export default function Page() { return "local source"; }', { mode: 0o644 });
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}', { mode: 0o644 });
    await writeFile(join(projectRoot, '.eai-manifest.json'), JSON.stringify({ template: { commit: 'a'.repeat(40) } }), { mode: 0o644 });
    await exec('git', ['init', '-b', 'main'], { cwd: projectRoot });
    await exec('git', ['add', '.'], { cwd: projectRoot });
    await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial scaffold from template\n\nCreated by: eai init'], { cwd: projectRoot });
    expect((await exec('git', ['remote'], { cwd: projectRoot })).stdout).toBe('');
    const ignoredPath = 'local-theme.json';
    const ignoredContents = '{"theme":"blue"}';
    await writeFile(join(projectRoot, '.git/info/exclude'), ignoredPath + '\n');
    await writeFile(join(projectRoot, ignoredPath), ignoredContents);
    const identity = stubManagedOperation().getMockImplementation()!;
    let prepared: Record<string, unknown> = {};
    let uploaded: Record<string, unknown> = {};
    const envelope = (status: string): Record<string, unknown> => ({
      schemaVersion: 'eai.cli_managed_source_operation.v1', sourceMode: 'eai-cli-generated', operationId: 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', status,
      tenantId: TENANT_ID, targetTenantId: TENANT_ID, appKey: 'planning-portal', environment: 'preview', actorId: 'test-user-oid',
      templateCommitSha: prepared.templateCommitSha, bundleSha256: prepared.bundleSha256, configHash: prepared.configHash,
      bundleSchemaVersion: prepared.bundleSchemaVersion,
      githubLinkSessionId: prepared.githubLinkSessionId,
      verifiedGithubUser: (linkedGitHubSession().verifiedGithubUser), repository: { owner: 'eai-generated-apps', name: 'server-derived-app' },
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      upload: { url: 'https://dev-admin-portal.myenterprise.ai/api/platform/generated-apps/cli-managed-source/uploads/cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ticket: 'one-use-ticket', expiresAt: new Date(Date.now() + 300_000).toISOString(), sha256: prepared.bundleSha256 },
    });
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith('/cli-managed-source/preparations')) {
        prepared = JSON.parse(String(init?.body));
        if (uploadOutcome === 'unsafe-directory') await chmod(join(env.dir, '.eai', 'managed-deployments'), 0o770);
        return jsonResponse(envelope('accepted'));
      }
      if (url.startsWith('https://dev-admin-portal.myenterprise.ai/')) {
        const authority = JSON.parse(await readFile(managedDeployStatePath('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), 'utf8'));
        expect(authority).toMatchObject({ profileName: 'default', schema: 'eai.managed-recovery-authority.v1', operationId: 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', publicApiUrl: API_BASE, tenantId: TENANT_ID, targetTenantId: TENANT_ID, appKey: 'planning-portal', actorId: 'test-user-oid' });
        if (uploadOutcome === 'lost-response') throw new Error('provider response lost');
        uploaded = JSON.parse(String(init?.body)).bundle;
        expect(init?.redirect).toBe('error');
        expect(init?.headers).toMatchObject({ 'X-EAI-Upload-Ticket': 'one-use-ticket' });
        return jsonResponse({ status: 'pending_review' }, 202);
      }
      if (url.includes('/cli-managed-source/operations/')) return jsonResponse(envelope('pending_review'));
      return identity(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID, '--source', 'eai-managed', '--no-wait', '--format', 'json',
      ...(uploadOutcome === 'unapproved' ? [] : ['--allow-ignored-file', ignoredPath]),
    ], { from: 'user' });
    const result = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
    if (uploadOutcome === 'unapproved') {
      expect(process.exitCode).toBe(1);
      expect(result).toMatchObject({ ok: false, error: { code: 'SOURCE_IGNORED_FILES', details: { paths: [ignoredPath] } } });
      expect(requests.some(url => url.endsWith('/cli-managed-source/preparations') || url.startsWith('https://dev-admin-portal.myenterprise.ai/'))).toBe(false);
      await expect(readFile(join(projectRoot, '.eai/cli-managed-source-receipt.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(authorityPath)).rejects.toMatchObject({ code: 'ENOENT' });
      return;
    }
    if (uploadOutcome !== 'accepted') {
      expect(process.exitCode).toBe(1);
      expect(result).toMatchObject({ ok: false, error: { code: uploadOutcome === 'lost-response' ? 'MANAGED_SOURCE_UPLOAD_UNCERTAIN' : 'MANAGED_SOURCE_RECOVERY_UNAVAILABLE' } });
      if (retainedAuthority) expect(await readFile(authorityPath, 'utf8')).toBe(retainedAuthority);
      expect(result.error.message).toContain('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      expect(requests.filter(url => url.startsWith('https://dev-admin-portal.myenterprise.ai/'))).toHaveLength(uploadOutcome === 'lost-response' ? 1 : 0);
      if (uploadOutcome === 'lost-response') await expect(loadManagedRetryAuthority('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', TENANT_ID, TENANT_ID, 'planning-portal')).resolves.toMatchObject({ publicApiUrl: API_BASE, actorId: 'test-user-oid' });
      else if (uploadOutcome === 'unsafe-directory') await expect(readFile(managedDeployStatePath('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'))).rejects.toMatchObject({ code: 'ENOENT' });
      return;
    }
    expect(process.exitCode).toBe(0);
    expect(result).toMatchObject({ source: 'eai-managed', sourceMode: 'eai-cli-generated', classification: 'pending', status: 'pending_review', operationId: 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
    expect(JSON.stringify(result)).not.toContain('one-use-ticket');
    expect(prepared).not.toHaveProperty('repo');
    expect(requests.some(url => url.includes('/source-unknown/'))).toBe(false);
    expect(uploaded.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: ignoredPath, contentBase64: Buffer.from(ignoredContents).toString('base64') }),
    ]));
    const receipt = JSON.parse(await readFile(join(projectRoot, '.eai/cli-managed-source-receipt.json'), 'utf8'));
    expect(receipt.bundleSha256).toBe(uploaded.bundleSha256);
    expect(receipt.bundleSha256).toBe(result.bundleSha256);
  });

  test.each(['eai-managed', 'customer-owned'] as const)('requires browser verification before accepting the %s source choice', async source => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const identity = stubManagedOperation().getMockImplementation()!;
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      requests.push(url);
      return url.endsWith('/github-link-sessions') ? jsonResponse(linkedGitHubSession('pending')) : identity(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync(['planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID, '--source', source,
      ...(source === 'customer-owned' ? ['--repo', 'enterprise/planning-portal', '--installation-id', '12345'] : []), '--format', 'json'], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ ok: false, error: { code: 'GITHUB_LINK_REQUIRED', message: expect.stringContaining('--github-link-session github-link-123') } });
    expect(requests.some(url => url.endsWith('/preparations') || url.includes('/source-unknown/'))).toBe(false);
    expect(requests.filter(url => url.endsWith('/github-link-sessions'))).toHaveLength(1);
    expect(requests.some(url => new URL(url).hostname === 'api.github.com')).toBe(false);
  });

  test('stops an outdated EAI-managed project before the GitHub link step (Issues2025#3574)', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    await writeFile(join(projectRoot, '.eai-manifest.json'), JSON.stringify({ template: { version: 'v1.0.7', commit: '3af817f688d374b6260dcffcecb53c4bb94675ef' } }));
    const identity = stubManagedOperation().getMockImplementation()!;
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      requests.push(url);
      if (url.includes('/cli-managed-source/template-requirement?')) {
        return jsonResponse({
          schemaVersion: 'eai.cli_managed_template_requirement.v1', tenantId: TENANT_ID, appKey: 'planning-portal',
          requiredTemplateCommitSha: '3162df8dffd36465ef2cec474eee4f8e6285ec3c', requiredTemplateVersion: 'v1.0.17',
        });
      }
      return identity(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync(['planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID, '--source', 'eai-managed', '--format', 'json'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false,
      error: {
        code: 'TEMPLATE_VERSION_NOT_APPROVED',
        message: 'Your project uses app template v1.0.7 (3af817f); this environment requires v1.0.17 (3162df8).',
        nextAction: expect.stringContaining('template migration'),
        details: { currentTemplateCommitSha: '3af817f688d374b6260dcffcecb53c4bb94675ef', requiredTemplateCommitSha: '3162df8dffd36465ef2cec474eee4f8e6285ec3c' },
      },
    });
    expect(requests.find(url => url.includes('/template-requirement?'))).toBe(
      `${API_BASE}/v4/platform/tenants/${TENANT_ID}/apps/planning-portal/cli-managed-source/template-requirement?targetTenantId=${TENANT_ID}&environment=preview`,
    );
    expect(requests.some(url => url.includes('/github-link-sessions') || url.endsWith('/preparations'))).toBe(false);
  });

  test('rejects an unapproved PublicAPI origin before any authenticated request', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    process.env.BASE_URL_PUBLIC_API = 'https://attacker.example/public';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID,
      '--target-tenant-id', TENANT_ID, '--source', 'eai-managed', '--format', 'json',
    ], { from: 'user' });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false,
      error: { code: 'EAI_MANAGED_DEPLOY_FAILED', message: expect.stringContaining('trusted EAI regional PublicAPI') },
    });
    expect(process.exitCode).toBe(1);
  });

  test('rejects redirects for authenticated tenant-context setup traffic', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const requests: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const fetchMock = vi.fn(async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const url = String(input);
      requests.push({ url, redirect: init?.redirect });
      if (url === `${API_BASE}/v4/identity/tenants`) {
        return jsonResponse({ tenants: [{ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] }] });
      }
      if (url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}` || url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}/management`) {
        return jsonResponse({ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] });
      }
      if (url.endsWith('/cli-managed-source/github-link-sessions')) {
        return jsonResponse(linkedGitHubSession('pending'));
      }
      return jsonResponse({ message: `Unhandled request ${url}` }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID,
      '--target-tenant-id', TENANT_ID, '--source', 'eai-managed', '--format', 'json',
    ], { from: 'user' });

    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false,
      error: { code: 'GITHUB_LINK_REQUIRED' },
    });
    expect(requests.filter(({ url }) => url.startsWith(API_BASE))).not.toHaveLength(0);
    expect(requests.filter(({ url, redirect }) => url.startsWith(API_BASE) && redirect !== 'error')).toEqual([]);
  });

  test.each([
    ['--resume', false], ['--retry', false], ['--retry', true],
  ] as const)("%s observes or retries publication using the original upload authority (expired=%s)", async (recoveryFlag, ticketExpired) => {
    await mkdir(join(projectRoot, "src/app"), { recursive: true, mode: 0o700 });
    await writeFile(join(projectRoot, "eai.runtime.json"), "{}", { mode: 0o644 });
    await writeFile(
      join(projectRoot, "src/app/page.tsx"),
      'export default function Page() { return "retry"; }',
      { mode: 0o644 },
    );
    await writeFile(
      join(projectRoot, ".eai-manifest.json"),
      JSON.stringify({ template: { commit: "a".repeat(40) } }),
      { mode: 0o644 },
    );
    await exec("git", ["init", "-b", "main"], { cwd: projectRoot });
    await exec("git", ["add", "."], { cwd: projectRoot });
    await exec(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "Initial scaffold from template\n\nCreated by: eai init",
      ],
      { cwd: projectRoot },
    );
    const { bundle } = await buildCliManagedSourceBundle(projectRoot);
    const originalReceipt = await readFile(managedDeployStatePath('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), 'utf8');
    if (recoveryFlag === '--retry') process.env.BASE_URL_PUBLIC_API = 'https://dev-api.au.myenterprise.ai/public';
    const identity = stubManagedOperation().getMockImplementation()!;
    let operationReads = 0;
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (
          input: Parameters<typeof fetch>[0],
          init?: Parameters<typeof fetch>[1],
        ) => {
          const url = String(input);
          requests.push(url);
          if (
            url.includes(
              "/cli-managed-source/github-link-sessions/github-link-123",
            )
          )
            return jsonResponse(linkedGitHubSession());
          if (url.startsWith("https://dev-admin-portal.myenterprise.ai/")) {
            expect(init?.headers).toMatchObject({
              "X-EAI-Upload-Ticket": ticketExpired ? "renewed-upload-ticket" : "original-upload-ticket",
            });
            expect(JSON.parse(String(init?.body)).bundle.bundleSha256).toBe(
              bundle.bundleSha256,
            );
            return jsonResponse({ status: "pending_review" }, 202);
          }
          if (url.endsWith("/cli-managed-source/preparations") && ticketExpired) {
            expect(JSON.parse(String(init?.body))).toMatchObject({
              githubLinkSessionId: "github-link-123", bundleSha256: bundle.bundleSha256,
            });
            return jsonResponse({
              schemaVersion: "eai.cli_managed_source_operation.v1", sourceMode: "eai-cli-generated",
              operationId: "cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", status: "publishing",
              tenantId: TENANT_ID, targetTenantId: TENANT_ID, appKey: "planning-portal",
              environment: "preview", actorId: "test-user-oid", templateCommitSha: bundle.templateCommitSha,
              bundleSha256: bundle.bundleSha256, configHash: bundle.configHash, bundleSchemaVersion: bundle.schemaVersion,
              githubLinkSessionId: "github-link-123", verifiedGithubUser: linkedGitHubSession().verifiedGithubUser,
              repository: { owner: "eai-generated-apps", name: "server-derived-app", private: true },
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              upload: {
                url: "https://dev-admin-portal.myenterprise.ai/api/platform/generated-apps/cli-managed-source/uploads/cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                ticket: "renewed-upload-ticket", expiresAt: new Date(Date.now() + 300_000).toISOString(),
                sha256: bundle.bundleSha256,
              },
            });
          }
          if (url.includes("/cli-managed-source/operations/"))
            return jsonResponse({
              schemaVersion: "eai.cli_managed_source_operation.v1",
              sourceMode: "eai-cli-generated",
              operationId: "cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              status: operationReads++ === 0 ? "publishing" : "pending_review",
              tenantId: TENANT_ID,
              targetTenantId: TENANT_ID,
              appKey: "planning-portal",
              environment: "preview",
              actorId: "test-user-oid",
              templateCommitSha: bundle.templateCommitSha,
              bundleSha256: bundle.bundleSha256,
              bundleSchemaVersion: bundle.schemaVersion,
              configHash: bundle.configHash,
              githubLinkSessionId: "github-link-123",
              verifiedGithubUser: linkedGitHubSession().verifiedGithubUser,
              repository: {
                owner: "eai-generated-apps",
                name: "server-derived-app",
                private: true,
              },
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              ...(!ticketExpired || operationReads > 1 ? { upload: {
                url: "https://dev-admin-portal.myenterprise.ai/api/platform/generated-apps/cli-managed-source/uploads/cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                ticket: "original-upload-ticket",
                expiresAt: new Date(Date.now() + 300_000).toISOString(),
                sha256: bundle.bundleSha256,
              } } : {}),
            });
          return identity(input);
        },
      ),
    );
    const output = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync(
      [
        "planning-portal",
        "--target",
        "eai",
        "--tenant-id",
        TENANT_ID,
        "--target-tenant-id",
        TENANT_ID,
        "--source",
        "eai-managed",
        recoveryFlag,
        "cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "--no-wait",
        "--format",
        "json",
      ],
      { from: "user" },
    );
    expect(
      JSON.parse(output.mock.calls.map(([value]) => String(value)).join("")),
    ).toMatchObject({
      classification: "pending",
      publicationStatus: recoveryFlag === '--retry' ? "pending_review" : "publishing",
    });
    expect(
      requests.filter((url) => url.startsWith("https://dev-admin-portal.myenterprise.ai/")),
    ).toHaveLength(recoveryFlag === '--retry' ? 1 : 0);
    expect(requests.some((url) => url.endsWith("/cli-managed-source/preparations"))).toBe(ticketExpired);
    expect(await readFile(managedDeployStatePath('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), 'utf8')).toBe(originalReceipt);
    if (recoveryFlag === '--retry') expect(requests.every(url => url.startsWith(API_BASE) || url.startsWith('https://dev-admin-portal.myenterprise.ai/'))).toBe(true);
  });

  test.each(['accepted', 'publishing'] as const)('resume is read-only for %s even with upload authority and no local source', async status => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    await rm(managedDeployStatePath('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'));
    const identity = stubManagedOperation().getMockImplementation()!;
    const requests: Array<{ url: string; method: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      requests.push({ url, method: init?.method || 'GET' });
      if (url.includes('/cli-managed-source/operations/')) return jsonResponse({
        ...completedManagedPublication(), status, githubLinkSessionId: 'github-link-123',
        upload: { url: 'https://dev-admin-portal.myenterprise.ai/api/platform/generated-apps/cli-managed-source/uploads/cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ticket: 'unused-ticket', sha256: `sha256:${'b'.repeat(64)}`, expiresAt: new Date(Date.now() + 300_000).toISOString() },
      });
      return identity(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
      '--resume', 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ publicationStatus: status, classification: 'pending' });
    expect(requests.every(({ method }) => method === 'GET')).toBe(true);
    expect(requests.some(({ url }) => url.includes('/github-link-sessions') || url.includes('/uploads/'))).toBe(false);
    await expect(readFile(join(projectRoot, '.eai/cli-managed-source-receipt.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(process.exitCode).toBe(0);
  });

  test.each(['--resume', '--retry'] as const)(
    'requires a fresh EAI-maintained operation after terminal publication failure for %s',
    async recoveryFlag => {
      await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
      const identity = stubManagedOperation().getMockImplementation()!;
      const requests: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        requests.push(url);
        if (url.includes('/cli-managed-source/operations/')) {
          return jsonResponse(failedManagedPublication());
        }
        return identity(input);
      }));
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

      await eaiManagedDeployCommand.parseAsync([
        'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID,
        '--target-tenant-id', TENANT_ID, '--source', 'eai-managed',
        recoveryFlag, 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--no-wait', '--format', 'json',
      ], { from: 'user' });

      expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
        ok: false,
        error: {
          code: 'SOURCE_OPERATION_INACTIVE',
          nextAction: expect.stringContaining('fresh source operation and nonce'),
        },
      });
      expect(requests.filter(url => url.includes('/cli-managed-source/operations/'))).toHaveLength(1);
      expect(requests.filter(url => url.includes('/managed-deployments/operations/'))).toHaveLength(1);
      expect(process.exitCode).toBe(1);
    },
  );

  test.each(['--resume', '--retry'] as const)('rejects an explicit source conflict before recovery mutation for %s', async flag => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const state = customerRetryState();
    if (flag === '--retry') await saveManagedDeployState(state);
    const fetchMock = stubManagedOperation(completeUnifiedOperation());
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID,
      '--target-tenant-id', TENANT_ID, '--source', 'eai-managed', flag, state.operationId,
      '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ ok: false, error: { code: 'RECOVERY_SOURCE_MISMATCH' } });
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/cli-managed-source/operations/'))).toBe(false);
  });

  test.each(['dev', 'test', 'prod'] as const)('uses the sealed managed recovery environment %s without a flag', async environment => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const identity = stubManagedOperation(completeUnifiedOperation({ operationId: 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', sourceMode: 'eai-cli-generated', environment, repoOwner: 'eai-generated-apps', repoName: 'app', configHash: `sha256:${'c'.repeat(64)}` })).getMockImplementation()!;
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async input => {
      const url = String(input);
      requests.push(url);
      if (url.includes('/cli-managed-source/operations/')) return jsonResponse({ ...completedManagedPublication(), environment });
      return identity(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
      '--resume', 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(requests.filter(url => url.includes('/cli-managed-source/operations/')).every(url => url.includes(`environment=${environment}`))).toBe(true);
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ classification: 'succeeded' });
  });

  describe('waiting through pending_review (Issues2025#3676)', () => {
    const operationId = 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const mergedSha = 'a'.repeat(40);
    const failedCheck = {
      name: 'Validate generated source',
      conclusion: 'failure',
      htmlUrl: 'https://github.com/eai-generated-apps/app/runs/42',
    };

    function useFastPollClock(): { getNow: () => number; advance: (ms: number) => void; sleeps: number[] } {
      let now = Date.now();
      const sleeps: number[] = [];
      const realSetTimeout = globalThis.setTimeout.bind(globalThis);
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        callback: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0 && ms <= 10_000) {
          sleeps.push(ms);
          now += ms;
          queueMicrotask(() => callback(...args));
          return 0 as unknown as ReturnType<typeof setTimeout>;
        }
        return realSetTimeout(callback, ms, ...args);
      }) as typeof setTimeout);
      return { getNow: () => now, advance: (ms: number) => { now += ms; }, sleeps };
    }

    function managedPublication(
      status: string,
      overrides: Record<string, unknown> = {},
    ): Record<string, unknown> {
      return {
        ...completedManagedPublication(),
        status,
        review: status === 'completed' ? { mergedCommitSha: mergedSha } : undefined,
        deployment: undefined,
        ...overrides,
      };
    }

    function unifiedManagedOp(
      overrides: Record<string, unknown> = {},
    ): Record<string, unknown> {
      const configHash = typeof overrides.configHash === 'string'
        ? overrides.configHash
        : `sha256:${'c'.repeat(64)}`;
      return {
        ...completeUnifiedOperation({
          operationId,
          sourceMode: 'eai-cli-generated',
          repoOwner: 'eai-generated-apps',
          repoName: 'app',
          commitSha: mergedSha,
          configHash,
        }),
        ...overrides,
      };
    }

    test.each(['start', 'resume'] as const)(
      'polls through pending_review and deploying to unified active operation (%s)',
      async (mode) => {
        await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
        let prepared: Record<string, unknown> = {};
        if (mode === 'start') {
          await rm(managedDeployStatePath(operationId));
          await mkdir(join(projectRoot, 'src/app'), { recursive: true, mode: 0o700 });
          await writeFile(join(projectRoot, 'src/app/page.tsx'), 'export default function Page() { return "local source"; }', { mode: 0o644 });
          await writeFile(join(projectRoot, '.eai-manifest.json'), JSON.stringify({ template: { commit: mergedSha } }), { mode: 0o644 });
          await exec('git', ['init', '-b', 'main'], { cwd: projectRoot });
          await exec('git', ['add', '.'], { cwd: projectRoot });
          await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial scaffold from template\n\nCreated by: eai init'], { cwd: projectRoot });
        }
        const identity = stubManagedOperation(unifiedManagedOp({ status: 'pending', sourceStatus: 'pending_review' })).getMockImplementation()!;
        const { sleeps } = useFastPollClock();
        const sequence = ['pending_review', 'deploying', 'completed'];
        let publicationReads = 0;
        let unifiedReads = 0;
        vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const url = String(input);
          if (url.endsWith('/cli-managed-source/preparations')) {
            prepared = JSON.parse(String(init?.body));
            return jsonResponse(managedPublication('accepted', {
              templateCommitSha: prepared.templateCommitSha,
              bundleSha256: prepared.bundleSha256,
              configHash: prepared.configHash,
              bundleSchemaVersion: prepared.bundleSchemaVersion,
              githubLinkSessionId: prepared.githubLinkSessionId,
              upload: {
                url: `https://dev-admin-portal.myenterprise.ai/api/platform/generated-apps/cli-managed-source/uploads/${operationId}`,
                ticket: 'one-use-ticket',
                expiresAt: new Date(Date.now() + 300_000).toISOString(),
                sha256: prepared.bundleSha256,
              },
            }));
          }
          if (url.startsWith('https://dev-admin-portal.myenterprise.ai/')) {
            return jsonResponse({ status: 'pending_review' }, 202);
          }
          if (url.includes(`/cli-managed-source/operations/${operationId}?`)) {
            const nextStatus = sequence[Math.min(publicationReads++, sequence.length - 1)];
            return jsonResponse(managedPublication(nextStatus, mode === 'start' ? {
              templateCommitSha: prepared.templateCommitSha,
              bundleSha256: prepared.bundleSha256,
              configHash: prepared.configHash,
              bundleSchemaVersion: prepared.bundleSchemaVersion,
              githubLinkSessionId: prepared.githubLinkSessionId,
            } : {}));
          }
          if (url.includes(`/managed-deployments/operations/${operationId}?`)) {
            unifiedReads += 1;
            const configHash = mode === 'start' ? String(prepared.configHash) : `sha256:${'c'.repeat(64)}`;
            if (mode === 'resume' && unifiedReads === 1) {
              return jsonResponse(unifiedManagedOp({ status: 'pending', sourceStatus: 'pending_review', configHash }));
            }
            return jsonResponse(unifiedManagedOp({ configHash }));
          }
          return identity(input);
        }));

        const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        const args = mode === 'start'
          ? ['planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID, '--source', 'eai-managed', '--wait', '--format', 'json']
          : ['planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID, '--resume', operationId, '--wait', '--format', 'json'];
        await eaiManagedDeployCommand.parseAsync(args, { from: 'user' });
        const result = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
        expect(result).toMatchObject({
          operationId,
          source: 'eai-managed',
          status: 'active',
          publicationStatus: 'completed',
          classification: 'succeeded',
        });
        expect(process.exitCode).toBe(0);
        expect(publicationReads).toBe(3);
        expect(sleeps).toEqual([2_000, 2_000]);
      },
    );

    test.each(['json', 'text'] as const)(
      'stops immediately when pending_review transitions to failed and prints failed check details (%s)',
      async (format) => {
        await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
        const identity = stubManagedOperation(unifiedManagedOp({ status: 'pending', sourceStatus: 'pending_review' })).getMockImplementation()!;
        const { sleeps } = useFastPollClock();
        let publicationReads = 0;
        let unifiedReads = 0;
        const failurePayload = {
          code: 'managed_review_checks_failed',
          message: 'Required EAI review checks failed.',
          failedChecks: format === 'text'
            ? [
                failedCheck,
                { name: 'Untrusted link check', conclusion: 'failure', htmlUrl: 'https://evil.example/phish' },
                { name: '\u0007\u200b  ', conclusion: '\u0000\t', htmlUrl: '\u001f ' },
              ]
            : [failedCheck],
        };
        vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
          const url = String(input);
          if (url.includes(`/cli-managed-source/operations/${operationId}?`)) {
            publicationReads += 1;
            return jsonResponse(
              publicationReads === 1
                ? managedPublication('pending_review')
                : managedPublication('failed', { error: failurePayload }),
            );
          }
          if (url.includes(`/managed-deployments/operations/${operationId}?`)) {
            unifiedReads += 1;
            return jsonResponse(unifiedManagedOp({ status: 'pending', sourceStatus: 'pending_review' }));
          }
          return identity(input);
        }));

        const stdoutLines: string[] = [];
        const stderrLines: string[] = [];
        vi.spyOn(process.stdout, 'write').mockImplementation((value) => { stdoutLines.push(String(value)); return true; });
        vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { stdoutLines.push(args.map(String).join(' ')); });
        vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { stderrLines.push(args.map(String).join(' ')); });

        await eaiManagedDeployCommand.parseAsync([
          'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
          '--resume', operationId, '--wait', '--format', format,
        ], { from: 'user' });

        expect(process.exitCode).toBe(1);
        expect(publicationReads).toBe(2);
        expect(unifiedReads).toBe(1);
        expect(sleeps).toEqual([2_000]);
        if (format === 'json') {
          const result = JSON.parse(stdoutLines.join(''));
          expect(result).toMatchObject({
            operationId,
            status: 'failed',
            classification: 'failed',
            error: failurePayload,
          });
          expect(result).not.toHaveProperty('timedOut');
          expect(result).not.toHaveProperty('waitElapsedSeconds');
        } else {
          const combined = [...stdoutLines, ...stderrLines].join('\n');
          expect(combined).toContain('Required EAI review checks failed.');
          expect(combined).toContain(`${failedCheck.name}: ${failedCheck.conclusion} - ${failedCheck.htmlUrl}`);
          expect(combined).toContain('Untrusted link check: failure');
          expect(combined).not.toContain('https://evil.example/phish');
          expect(stdoutLines).toHaveLength(3);
        }
      },
    );

    test.each(['json', 'text'] as const)(
      'reports elapsed wait time and recovery guidance when --wait --timeout 1 expires in pending_review (%s)',
      async (format) => {
        await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
        const identity = stubManagedOperation(unifiedManagedOp({ status: 'pending', sourceStatus: 'pending_review' })).getMockImplementation()!;
        const { sleeps } = useFastPollClock();
        vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
          const url = String(input);
          if (url.includes(`/cli-managed-source/operations/${operationId}?`)) {
            return jsonResponse(managedPublication('pending_review'));
          }
          if (url.includes(`/managed-deployments/operations/${operationId}?`)) {
            return jsonResponse(unifiedManagedOp({ status: 'pending', sourceStatus: 'pending_review' }));
          }
          return identity(input);
        }));

        const stdoutLines: string[] = [];
        const warnLines: string[] = [];
        vi.spyOn(process.stdout, 'write').mockImplementation((value) => { stdoutLines.push(String(value)); return true; });
        vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { stdoutLines.push(args.map(String).join(' ')); });
        vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnLines.push(args.map(String).join(' ')); });

        await eaiManagedDeployCommand.parseAsync([
          'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
          '--resume', operationId, '--wait', '--timeout', '1', '--format', format,
        ], { from: 'user' });

        expect(process.exitCode).toBe(1);
        expect(sleeps).toEqual([1_000]);
        if (format === 'json') {
          const result = JSON.parse(stdoutLines.join(''));
          expect(result).toMatchObject({
            operationId,
            status: 'pending_review',
            classification: 'pending',
            timedOut: true,
            waitElapsedSeconds: 1,
          });
          expect(result.nextAction).toContain('1s');
          expect(result.nextAction).toContain(`--resume ${operationId}`);
          expect(result.nextAction).toContain(`--recover-failed-review ${operationId}`);
          expect(result.nextAction).not.toContain(`--source eai-managed --recover-failed-review`);
        } else {
          const combined = [...stdoutLines, ...warnLines].join('\n');
          expect(combined).toContain('1s');
          expect(combined).toContain(`--resume ${operationId}`);
          expect(combined).toContain(`--recover-failed-review ${operationId}`);
        }
      },
    );

    test('--no-wait returns pending_review immediately on the first read with exit code 0 and no timedOut field', async () => {
      await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
      const identity = stubManagedOperation(unifiedManagedOp({ status: 'pending', sourceStatus: 'pending_review' })).getMockImplementation()!;
      const { sleeps } = useFastPollClock();
      let publicationReads = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        if (url.includes(`/cli-managed-source/operations/${operationId}?`)) {
          publicationReads += 1;
          return jsonResponse(managedPublication('pending_review'));
        }
        if (url.includes(`/managed-deployments/operations/${operationId}?`)) {
          return jsonResponse(unifiedManagedOp({ status: 'pending', sourceStatus: 'pending_review' }));
        }
        return identity(input);
      }));

      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await eaiManagedDeployCommand.parseAsync([
        'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
        '--resume', operationId, '--no-wait', '--format', 'json',
      ], { from: 'user' });

      expect(process.exitCode).toBe(0);
      expect(publicationReads).toBe(1);
      expect(sleeps).toEqual([]);
      const result = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
      expect(result).toMatchObject({
        operationId,
        status: 'pending_review',
        classification: 'pending',
      });
      expect(result).not.toHaveProperty('timedOut');
      expect(result).not.toHaveProperty('waitElapsedSeconds');
    });

    test('shares --timeout budget across managed publication polling and unified operation polling', async () => {
      await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
      const identity = stubManagedOperation(unifiedManagedOp({ status: 'pending', sourceStatus: 'pending_review' })).getMockImplementation()!;
      const { getNow, sleeps } = useFastPollClock();
      const startedAt = getNow();
      const sequence = ['pending_review', 'deploying', 'completed'];
      let publicationReads = 0;
      vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        if (url.includes(`/cli-managed-source/operations/${operationId}?`)) {
          const nextStatus = sequence[Math.min(publicationReads++, sequence.length - 1)];
          return jsonResponse(managedPublication(nextStatus));
        }
        if (url.includes(`/managed-deployments/operations/${operationId}?`)) {
          return jsonResponse(unifiedManagedOp({ status: 'building', sourceStatus: 'completed' }));
        }
        return identity(input);
      }));

      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await eaiManagedDeployCommand.parseAsync([
        'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
        '--resume', operationId, '--wait', '--timeout', '5', '--format', 'json',
      ], { from: 'user' });

      expect(process.exitCode).toBe(1);
      expect(publicationReads).toBe(3);
      expect(getNow() - startedAt).toBe(5_000);
      expect(sleeps).toEqual([2_000, 2_000, 1_000]);
      const result = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
      expect(result).toMatchObject({
        ok: false,
        error: { code: 'SOURCE_OPERATION_TIMEOUT' },
      });
    });

    test.each([
      {
        unifiedStatus: 'building' as const,
        expectedExitCode: 1,
        expectedOutput: { ok: false, error: { code: 'SOURCE_OPERATION_TIMEOUT' } },
      },
      {
        unifiedStatus: 'active' as const,
        expectedExitCode: 0,
        expectedOutput: {
          operationId,
          source: 'eai-managed',
          status: 'active',
          publicationStatus: 'completed',
          classification: 'succeeded',
        },
      },
    ])(
      'handles zero remaining --timeout budget before unified poll when unified status is $unifiedStatus',
      async ({ unifiedStatus, expectedExitCode, expectedOutput }) => {
        await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
        const identity = stubManagedOperation(unifiedManagedOp({ status: 'pending', sourceStatus: 'pending_review' })).getMockImplementation()!;
        const { getNow, advance, sleeps } = useFastPollClock();
        const startedAt = getNow();
        const sequence = ['pending_review', 'deploying', 'completed'];
        let publicationReads = 0;
        let unifiedReads = 0;
        vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
          const url = String(input);
          if (url.includes(`/cli-managed-source/operations/${operationId}?`)) {
            const nextStatus = sequence[Math.min(publicationReads++, sequence.length - 1)];
            if (nextStatus === 'completed') advance(1_000);
            return jsonResponse(managedPublication(nextStatus));
          }
          if (url.includes(`/managed-deployments/operations/${operationId}?`)) {
            unifiedReads += 1;
            return jsonResponse(
              unifiedReads === 1
                ? unifiedManagedOp({ status: 'pending', sourceStatus: 'pending_review' })
                : unifiedManagedOp({ status: unifiedStatus, sourceStatus: 'completed' }),
            );
          }
          return identity(input);
        }));

        const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        await eaiManagedDeployCommand.parseAsync([
          'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
          '--resume', operationId, '--wait', '--timeout', '5', '--format', 'json',
        ], { from: 'user' });

        expect(process.exitCode).toBe(expectedExitCode);
        expect(publicationReads).toBe(3);
        expect(unifiedReads).toBe(2);
        expect(getNow() - startedAt).toBe(5_000);
        expect(sleeps).toEqual([2_000, 2_000]);
        const result = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
        expect(result).toMatchObject(expectedOutput);
      },
    );
  });

  describe('--recover-failed-review', () => {
    const reviewOperationId = 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const recoveryUrl = 'https://test-admin-portal.myenterprise.ai/api/platform/generated-apps/cli-managed-source/managed-review-failure';
    const failedCheck = { name: 'Validate generated source', conclusion: 'failure', checkRunId: 1, htmlUrl: 'https://github.com/eai-generated-apps/app/runs/1' };

    beforeEach(async () => { await writeFile(join(projectRoot, 'eai.runtime.json'), '{}'); });

    function stubRecovery(
      operation: Record<string, unknown>,
      check = failedCheck,
    ): { requests: Array<{ url: string; init?: RequestInit }> } {
      const identity = stubManagedOperation(operation).getMockImplementation()!;
      const requests: Array<{ url: string; init?: RequestInit }> = [];
      vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        requests.push({ url, init });
        if (url === recoveryUrl) return jsonResponse({
          operationId: reviewOperationId, status: 'failed',
          error: { code: 'managed_review_checks_failed', failedChecks: [check] },
        });
        return identity(input);
      }));
      return { requests };
    }

    function recover(extra: string[] = [], format = 'json'): Promise<unknown> {
      return eaiManagedDeployCommand.parseAsync([
        'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
        '--recover-failed-review', reviewOperationId, ...extra, '--format', format,
      ], { from: 'user' });
    }

    const managedOperation = (environment = 'preview'): Record<string, unknown> => completeUnifiedOperation({
      operationId: reviewOperationId, sourceMode: 'eai-cli-generated', environment,
      repoOwner: 'eai-generated-apps', repoName: 'app', configHash: `sha256:${'c'.repeat(64)}`,
    });

    test.each([
      failedCheck,
      {
        name: 'chromium (ubuntu-latest, x64)',
        conclusion: 'failure',
        checkRunId: 2,
        workflowRunId: 42,
        htmlUrl: 'https://github.com/eai-generated-apps/app/actions/runs/42/job/2',
      },
    ])('recovers the exact operation and prints $name and the next publish command', async check => {
      const { requests } = stubRecovery(managedOperation('dev'), check);
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await recover();
      const readIndex = requests.findIndex(({ url }) => url.includes(`/managed-deployments/operations/${reviewOperationId}?`));
      const postIndex = requests.findIndex(({ url }) => url === recoveryUrl);
      expect(readIndex).toBeGreaterThanOrEqual(0);
      expect(postIndex).toBeGreaterThan(readIndex);
      expect(requests[postIndex].init?.method).toBe('POST');
      expect(JSON.parse(String(requests[postIndex].init?.body))).toEqual({
        tenantId: TENANT_ID, appKey: 'planning-portal', targetTenantId: TENANT_ID, environment: 'dev', operationId: reviewOperationId,
      });
      expect(requests.some(({ url }) => url.includes('/cli-managed-source/operations/'))).toBe(false);
      const result = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
      expect(result).toMatchObject({
        ok: true, operationId: reviewOperationId, status: 'failed',
        error: {
          code: 'managed_review_checks_failed',
          failedChecks: [{ name: check.name, conclusion: check.conclusion, htmlUrl: check.htmlUrl }],
        },
      });
      expect(result.nextAction).toBe(
        `Fix the failing checks in your app, then publish again: eai deploy app planning-portal --target eai --tenant-id ${TENANT_ID} --target-tenant-id ${TENANT_ID} --environment dev --source eai-managed`,
      );
      expect(process.exitCode).toBe(0);
    });

    test('prints the failed checks and next publish command as text', async () => {
      stubRecovery(managedOperation());
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
      vi.spyOn(process.stdout, 'write').mockImplementation((value) => { lines.push(String(value)); return true; });
      await recover([], 'text');
      const text = lines.join('\n');
      expect(text).toContain(`EAI review for ${reviewOperationId} was closed`);
      expect(text).toContain(`${failedCheck.name}: failure - ${failedCheck.htmlUrl}`);
      expect(process.exitCode).toBe(0);
    });

    test('3811-cli-review-recovery-409-message:AC-1 prints sanitized HTTP 409 Portal refusal details in json and text formats', async () => {
      const identity = stubManagedOperation(managedOperation('preview')).getMockImplementation()!;
      vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
        if (String(input) === recoveryUrl) {
          return jsonResponse(
            { error: 'cli_managed_review_failure', message: 'No required EAI review check failed.' },
            409,
          );
        }
        return identity(input);
      }));
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await recover([], 'json');
      const payload = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
      expect(payload).toMatchObject({
        ok: false,
        error: {
          code: 'MANAGED_REVIEW_RECOVERY_REFUSED',
          message: expect.stringContaining('No required EAI review check failed.'),
          details: {
            httpStatus: 409,
            operationId: reviewOperationId,
            serverMessage: 'No required EAI review check failed.',
          },
        },
      });
      expect(process.exitCode).toBe(1);

      const errLines: string[] = [];
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errLines.push(args.map(String).join(' ')); });
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await recover([], 'text');
      expect(errLines.join('\n')).toContain('No required EAI review check failed.');
      expect(process.exitCode).toBe(1);
    });

    test('rejects a customer-owned operation before any Portal request', async () => {
      const { requests } = stubRecovery({ ...managedOperation(), sourceMode: 'source-unknown' });
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await recover();
      expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ ok: false, error: { code: 'RECOVERY_SOURCE_MISMATCH' } });
      expect(requests.some(({ url }) => url.includes('/managed-deployments/operations/'))).toBe(true);
      expect(requests.some(({ url }) => url === recoveryUrl)).toBe(false);
      expect(process.exitCode).toBe(1);
    });

    test('rejects an explicit environment that differs from the sealed operation before any Portal request', async () => {
      const { requests } = stubRecovery(managedOperation('dev'));
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await recover(['--environment', 'prod']);
      expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ ok: false, error: { code: 'RECOVERY_ENVIRONMENT_MISMATCH' } });
      expect(requests.some(({ url }) => url === recoveryUrl)).toBe(false);
    });

    test('accepts an explicit environment that matches the sealed operation', async () => {
      const { requests } = stubRecovery(managedOperation('dev'));
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await recover(['--environment', 'dev']);
      expect(requests.some(({ url }) => url === recoveryUrl)).toBe(true);
      expect(process.exitCode).toBe(0);
    });

    test.each([
      ['--source', 'eai-managed'], ['--repo', 'customer/app'], ['--github-link-session', 'github-link-123'],
      ['--installation-id', '123'], ['--commit', 'a'.repeat(40)],
    ])('rejects %s before any request', async (flag, value) => {
      const { requests } = stubRecovery(managedOperation());
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await recover([flag, value]);
      expect(JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join(''))).toMatchObject({ ok: false, error: { code: 'RECOVERY_OPTION_CONFLICT' } });
      expect(requests).toHaveLength(0);
    });
  });

  describe('3800-managed-deploy-workflow-recovery:AC-1 and AC-2 --recover-failed-deploy', () => {
    const deployOperationId = 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const workflowFailure = {
      schemaVersion: 'eai.cli_managed_deployment_workflow_failure.v1',
      receiptSha256: `sha256:${'f'.repeat(64)}`,
      workflowRunId: 654321,
      runAttemptCount: 2,
      recordedAt: '2026-12-08T08:15:00.000Z',
    };

    beforeEach(async () => {
      await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    });

    const unifiedOp = (environment = 'dev', overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      ...completeUnifiedOperation({
        operationId: deployOperationId,
        sourceMode: 'eai-cli-generated',
        environment,
        repoOwner: 'eai-generated-apps',
        repoName: 'app',
        configHash: `sha256:${'c'.repeat(64)}`,
      }),
      status: 'pending',
      sourceStatus: 'deploying',
      ...overrides,
    });

    const sourceOp = (
      status: string,
      environment = 'dev',
      overrides: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      ...completedManagedPublication(),
      operationId: deployOperationId,
      environment,
      status,
      githubLinkSessionId: 'github-link-123',
      repositoryAuthority: 'eai-managed',
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      ...overrides,
    });

    function recoverDeploy(extra: string[] = [], format = 'json'): Promise<unknown> {
      return eaiManagedDeployCommand.parseAsync([
        'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
        '--recover-failed-deploy', deployOperationId, ...extra, '--format', format,
      ], { from: 'user' });
    }

    function stubDeployRecovery(options: {
      unified?: Record<string, unknown>;
      getSource?: Response;
      postRecovery?: Response;
    } = {}): { requests: Array<{ url: string; init?: RequestInit }> } {
      const unified = options.unified ?? unifiedOp('dev');
      const identity = stubManagedOperation(unified).getMockImplementation()!;
      const requests: Array<{ url: string; init?: RequestInit }> = [];
      vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input);
        requests.push({ url, init });
        if (url.includes(`/cli-managed-source/operations/${deployOperationId}/deployment-workflow-failure`)) {
          return options.postRecovery ?? jsonResponse(sourceOp('failed', String(unified.environment ?? 'dev'), {
            error: {
              code: 'deployment_workflow_failed',
              message: 'Deployment workflow run 654321 failed in GitHub Actions.',
              retryable: false,
            },
            workflowFailure,
          }));
        }
        if (url.includes(`/cli-managed-source/operations/${deployOperationId}?`)) {
          return options.getSource ?? jsonResponse(sourceOp('deploying', String(unified.environment ?? 'dev')));
        }
        return identity(input);
      }));
      return { requests };
    }

    test.each(['json', 'text'] as const)(
      'recovers a deploying eai-managed operation and prints publish-again guidance (%s)',
      async (format) => {
        const { requests } = stubDeployRecovery();
        const lines: string[] = [];
        vi.spyOn(process.stdout, 'write').mockImplementation((value) => { lines.push(String(value)); return true; });
        vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });

        await recoverDeploy([], format);

        expect(process.exitCode).toBe(0);
        const getSourceIdx = requests.findIndex(({ url }) =>
          url.includes(`/cli-managed-source/operations/${deployOperationId}?`) && url.includes('environment=dev'),
        );
        const postIdx = requests.findIndex(({ url }) =>
          url.includes(`/cli-managed-source/operations/${deployOperationId}/deployment-workflow-failure`),
        );
        expect(getSourceIdx).toBeGreaterThan(-1);
        expect(postIdx).toBeGreaterThan(getSourceIdx);
        expect(requests[postIdx].init?.method).toBe('POST');
        const posted = JSON.parse(String(requests[postIdx].init?.body)) as Record<string, unknown>;
        expect(posted).toEqual({
          schemaVersion: 'eai.cli_managed_deployment_workflow_failure_request.v1',
          targetTenantId: TENANT_ID,
          environment: 'dev',
          githubLinkSessionId: 'github-link-123',
        });
        expect(Object.hasOwn(posted, 'workflowRunId')).toBe(false);

        if (format === 'json') {
          const result = JSON.parse(lines.join(''));
          expect(result).toMatchObject({
            ok: true,
            operationId: deployOperationId,
            status: 'failed',
            alreadyRecovered: false,
            error: {
              code: 'deployment_workflow_failed',
              retryable: false,
            },
            workflowFailure,
          });
          expect(result.nextAction).toContain('failed deployment lock is cleared');
          expect(result.nextAction).toContain(
            `eai deploy app planning-portal --target eai --tenant-id ${TENANT_ID} --target-tenant-id ${TENANT_ID} --environment dev --source eai-managed`,
          );
        } else {
          const text = lines.join('\n');
          expect(text).toContain(`Failed deployment ${deployOperationId} was closed`);
          expect(text).toContain('Workflow run: 654321');
          expect(text).toContain('failed deployment lock is cleared');
          expect(text).toContain('--environment dev --source eai-managed');
        }
      },
    );

    test('forwards --workflow-run-id to PublicAPI when explicitly supplied', async () => {
      const { requests } = stubDeployRecovery();
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

      await recoverDeploy(['--workflow-run-id', '654321'], 'json');

      expect(process.exitCode).toBe(0);
      const postReq = requests.find(({ url }) => url.endsWith('/deployment-workflow-failure'));
      expect(JSON.parse(String(postReq?.init?.body))).toMatchObject({ workflowRunId: 654321 });
      const result = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join(''));
      expect(result.workflowFailure.workflowRunId).toBe(654321);
    });

    test('rejects pending_review operation and suggests --recover-failed-review without POSTing', async () => {
      const { requests } = stubDeployRecovery({
        getSource: jsonResponse(sourceOp('pending_review', 'dev')),
      });
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

      await recoverDeploy();

      expect(process.exitCode).toBe(1);
      expect(requests.some(({ url }) => url.endsWith('/deployment-workflow-failure'))).toBe(false);
      const result = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join(''));
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: 'MANAGED_DEPLOY_RECOVERY_STATUS_INVALID',
          nextAction: expect.stringContaining(`--recover-failed-review ${deployOperationId}`),
        },
      });
    });

    test('rejects source-unknown operation and mismatched explicit --environment before POSTing', async () => {
      const { requests: sourceRequests } = stubDeployRecovery({
        unified: unifiedOp('dev', { sourceMode: 'source-unknown' }),
      });
      const out1 = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await recoverDeploy();
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(out1.mock.calls.map(([chunk]) => String(chunk)).join(''))).toMatchObject({
        ok: false,
        error: { code: 'RECOVERY_SOURCE_MISMATCH' },
      });
      expect(sourceRequests.some(({ url }) => url.endsWith('/deployment-workflow-failure'))).toBe(false);

      process.exitCode = 0;
      const { requests: envRequests } = stubDeployRecovery({ unified: unifiedOp('dev') });
      out1.mockClear();
      await recoverDeploy(['--environment', 'prod']);
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(out1.mock.calls.map(([chunk]) => String(chunk)).join(''))).toMatchObject({
        ok: false,
        error: { code: 'RECOVERY_ENVIRONMENT_MISMATCH' },
      });
      expect(envRequests.some(({ url }) => url.endsWith('/deployment-workflow-failure'))).toBe(false);
    });

    test('surfaces CLI_MANAGED_WORKFLOW_FAILURE_LIMIT, sanitized 4xx refusals, and generic 5xx fallbacks', async () => {
      stubDeployRecovery({
        postRecovery: jsonResponse(
          { error: 'CLI_MANAGED_WORKFLOW_FAILURE_LIMIT', message: 'Recovery limit exceeded.' },
          409,
        ),
      });
      const outLimit = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await recoverDeploy();
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(outLimit.mock.calls.map(([chunk]) => String(chunk)).join(''))).toMatchObject({
        ok: false,
        error: { code: 'CLI_MANAGED_WORKFLOW_FAILURE_LIMIT' },
      });

      process.exitCode = 0;
      stubDeployRecovery({
        postRecovery: jsonResponse(
          { message: 'Run\u001b[31m active\u200b Bear\u200ber opaque-cli-canary-42\u001b[0m' },
          409,
        ),
      });
      outLimit.mockClear();
      await recoverDeploy();
      expect(process.exitCode).toBe(1);
      const parsed4xx = JSON.parse(outLimit.mock.calls.map(([chunk]) => String(chunk)).join(''));
      expect(parsed4xx.error.code).toBe('MANAGED_DEPLOY_RECOVERY_REFUSED');
      expect(parsed4xx.error.message).toContain('Bearer [redacted]');
      expect(parsed4xx.error.message).not.toContain('opaque-cli-canary-42');
      expect(parsed4xx.error.message).not.toContain('\u001b');
      expect(parsed4xx.error.message).not.toContain('\u200b');

      process.exitCode = 0;
      stubDeployRecovery({
        postRecovery: new Response('RAW_5XX_INTERNAL_DETAIL', { status: 502 }),
      });
      outLimit.mockClear();
      await recoverDeploy();
      expect(process.exitCode).toBe(1);
      const raw5xxJson = outLimit.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(JSON.parse(raw5xxJson)).toMatchObject({
        ok: false,
        error: { code: 'MANAGED_DEPLOY_RECOVERY_UNAVAILABLE' },
      });
      expect(raw5xxJson).not.toContain('RAW_5XX_INTERNAL_DETAIL');
    });

    test('sanitizes 409 VT/Bearer/session-token bodies and genericizes 502 stack traces on initial unified GET', async () => {
      const identity = stubManagedOperation().getMockImplementation()!;
      const activeTokenSplit = '<fixture-access-\u200btoken>';
      const refreshTokenSplit = '<fixture-refresh-\u200btoken>';

      // 1. 502 raw stack trace from initial unified operation GET is genericized cleanly.
      vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        if (url.includes(`/managed-deployments/operations/${deployOperationId}`)) {
          return new Response('<html>502 Bad Gateway Traceback: INTERNAL_UNIFIED_STACK_TRACE</html>', { status: 502 });
        }
        return identity(input);
      }));
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await recoverDeploy();
      expect(process.exitCode).toBe(1);
      const raw502 = output.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(JSON.parse(raw502)).toMatchObject({
        ok: false,
        error: {
          code: 'SOURCE_OPERATION_READ_FAILED',
          message: expect.stringContaining('HTTP 502'),
        },
      });
      expect(raw502).not.toContain('INTERNAL_UNIFIED_STACK_TRACE');
      expect(raw502).not.toContain('<html>');

      // 2. 409 VT/Bearer and obfuscated active session tokens from initial unified GET are sanitized.
      process.exitCode = 0;
      output.mockClear();
      vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        if (url.includes(`/managed-deployments/operations/${deployOperationId}`)) {
          return jsonResponse(
            {
              message: `Conflict\u001b[31m Bear\u200ber\vopaque-unified-canary and ${activeTokenSplit} and ${refreshTokenSplit}\u001b[0m`,
            },
            409,
          );
        }
        return identity(input);
      }));
      await recoverDeploy();
      expect(process.exitCode).toBe(1);
      const parsed409 = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join(''));
      expect(parsed409.error.code).toBe('SOURCE_OPERATION_READ_FAILED');
      expect(parsed409.error.message).toContain('Bearer [redacted]');
      expect(parsed409.error.message).toContain('[redacted]');
      expect(parsed409.error.message).not.toContain('opaque-unified-canary');
      expect(parsed409.error.message).not.toContain('<fixture-access-token>');
      expect(parsed409.error.message).not.toContain('<fixture-refresh-token>');
      expect(parsed409.error.message).not.toContain('\u001b');
      expect(parsed409.error.message).not.toContain('\u200b');

      // 3. Obfuscated active session token in POST 409 refusal is also redacted via forwarded sensitiveValues.
      process.exitCode = 0;
      output.mockClear();
      stubDeployRecovery({
        postRecovery: jsonResponse(
          { message: `Refused ${activeTokenSplit} and Bearer\vopaque-post-canary` },
          409,
        ),
      });
      await recoverDeploy();
      expect(process.exitCode).toBe(1);
      const post409 = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join(''));
      expect(post409.error.code).toBe('MANAGED_DEPLOY_RECOVERY_REFUSED');
      expect(post409.error.message).toBe('Refused [redacted] and Bearer [redacted]');
      expect(post409.error.message).not.toContain('<fixture-access-token>');
      expect(post409.error.message).not.toContain('opaque-post-canary');
    });

    test.each([
      { label: 'non-expired --no-wait', expiresAt: '2099-01-01T00:00:00.000Z', waitArgs: ['--no-wait'], expectedExit: 0 },
      { label: 'expired --no-wait', expiresAt: '2020-01-01T00:00:00.000Z', waitArgs: ['--no-wait'], expectedExit: 0 },
    ])('--resume on deploying ($label) points to --recover-failed-deploy without --source', async ({ expiresAt, waitArgs, expectedExit }) => {
      const identity = stubManagedOperation(unifiedOp('preview')).getMockImplementation()!;
      vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        if (url.includes(`/cli-managed-source/operations/${deployOperationId}?`)) {
          return jsonResponse(sourceOp('deploying', 'preview', { expiresAt }));
        }
        return identity(input);
      }));
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

      await eaiManagedDeployCommand.parseAsync([
        'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
        '--resume', deployOperationId, ...waitArgs, '--format', 'json',
      ], { from: 'user' });

      expect(process.exitCode).toBe(expectedExit);
      const result = JSON.parse(output.mock.calls.map(([chunk]) => String(chunk)).join(''));
      expect(result.status).toBe('deploying');
      expect(result.nextAction).toContain(`--recover-failed-deploy ${deployOperationId}`);
      expect(result.nextAction).not.toContain('--source eai-managed --recover-failed-deploy');
      if (expiresAt.startsWith('2020')) {
        expect(result.nextAction).toContain('past its expiry');
      }
    });
  });

  test('loads original retry authority independently of the source-operation namespace', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const state = { ...customerRetryState({ publicApiUrl: 'https://test-api.ca.myenterprise.ai/public' }), operationId: 'other-customer-operation' };
    await saveManagedDeployState(state);
    const operation = completeUnifiedOperation({ operationId: state.operationId });
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async input => {
      const url = String(input); calls.push(url);
      expect(url.startsWith(state.publicApiUrl)).toBe(true);
      if (url.includes('/managed-deployments/operations/')) return jsonResponse(operation);
      if (url.endsWith('/identity/tenants')) return jsonResponse({ tenants: [{ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] }] });
      return jsonResponse({ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] });
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
      '--retry', state.operationId, '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(calls.some(url => url.includes('/managed-deployments/operations/other-customer-operation'))).toBe(true);
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ classification: 'succeeded' });
  });

  test('does not silently choose customer-owned source from repository flags', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const fetchMock = stubManagedOperation();
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync(['planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID, '--repo', 'customer/app', '--installation-id', '123', '--format', 'json'], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ ok: false, error: { code: 'SOURCE_CHOICE_REQUIRED' } });
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/github-link-sessions'))).toBe(false);
  });

  test('keeps managed completion pending until the unified operation has exact doctor proof', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const identity = stubManagedOperation().getMockImplementation()!;
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      requests.push(url);
      if (url.includes('/cli-managed-source/operations/')) return jsonResponse(completedManagedPublication());
      if (url.includes('/managed-deployments/operations/')) {
        const operation = completeUnifiedOperation({
          operationId: 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', sourceMode: 'eai-cli-generated',
          repoOwner: 'eai-generated-apps', repoName: 'app', configHash: `sha256:${'c'.repeat(64)}`,
        });
        (operation.doctor as Record<string, unknown>).ready = false;
        return jsonResponse(operation);
      }
      return identity(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync(['planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID, '--source', 'eai-managed', '--resume', 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--no-wait', '--format', 'json'], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      source: 'eai-managed', sourceMode: 'eai-cli-generated', classification: 'pending', publicationStatus: 'completed',
    });
    expect(requests.some(url => url.includes('/managed-deployments/operations/cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'))).toBe(true);
    expect(requests.some(url => url.includes('/source-unknown/') || url.endsWith('/github-link-sessions'))).toBe(false);
    expect(process.exitCode).toBe(0);
  });

  test.each([
    ['legacy', { mergedSha: 'a'.repeat(40) }],
    ['native', { mergedCommitSha: 'a'.repeat(40) }],
    ['matching aliases', { mergedSha: 'a'.repeat(40), mergedCommitSha: 'a'.repeat(40) }],
  ] as const)('reports EAI-maintained success from %s merge evidence and exact unified doctor proof', async (_label, review) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const identity = stubManagedOperation().getMockImplementation()!;
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      requests.push(url);
      if (url.includes('/cli-managed-source/operations/')) return jsonResponse({ ...completedManagedPublication(), review });
      if (url.includes('/managed-deployments/operations/')) return jsonResponse(completeUnifiedOperation({
        operationId: 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', sourceMode: 'eai-cli-generated',
        repoOwner: 'eai-generated-apps', repoName: 'app', configHash: `sha256:${'c'.repeat(64)}`,
      }));
      return identity(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
      '--resume', 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      source: 'eai-managed', sourceMode: 'eai-cli-generated', status: 'active',
      classification: 'succeeded', publicationStatus: 'completed',
      sourceBinding: {
        repository: 'eai-generated-apps/app', workflowPath: '.github/workflows/eai-app.yml',
        artifactDigest: expect.stringMatching(/^sha256:/), imageDigest: expect.stringMatching(/^sha256:/),
      },
    });
    expect(requests.some(url => url.includes('/managed-deployments/operations/cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'))).toBe(true);
    expect(process.exitCode).toBe(0);
  });

  test.each([
    ['missing', {}],
    ['malformed legacy', { mergedSha: 'not-a-commit' }],
    ['mismatched native', { mergedCommitSha: 'd'.repeat(40) }],
    ['conflicting aliases', { mergedSha: 'a'.repeat(40), mergedCommitSha: 'd'.repeat(40) }],
  ] as const)('rejects %s EAI-maintained merged commit evidence', async (_label, review) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const identity = stubManagedOperation().getMockImplementation()!;
    const publication = completedManagedPublication();
    publication.review = review;
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('/cli-managed-source/operations/')) return jsonResponse(publication);
      if (url.includes('/managed-deployments/operations/')) return jsonResponse(completeUnifiedOperation({
        operationId: 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', sourceMode: 'eai-cli-generated',
        repoOwner: 'eai-generated-apps', repoName: 'app', configHash: `sha256:${'c'.repeat(64)}`,
      }));
      return identity(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID,
      '--target-tenant-id', TENANT_ID, '--source', 'eai-managed',
      '--resume', 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false, error: { code: 'MANAGED_SOURCE_BINDING_MISMATCH' },
    });
    expect(process.exitCode).toBe(1);
  });

  test.each([
    ['configuration', { configHash: `sha256:${'d'.repeat(64)}` }],
    ['repository', { repoName: 'other-app' }],
  ])('rejects a unified EAI-maintained %s substitution', async (_label, replacement) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const identity = stubManagedOperation().getMockImplementation()!;
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('/cli-managed-source/operations/')) return jsonResponse(completedManagedPublication());
      if (url.includes('/managed-deployments/operations/')) return jsonResponse(completeUnifiedOperation({
        operationId: 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', sourceMode: 'eai-cli-generated',
        repoOwner: 'eai-generated-apps', repoName: 'app', configHash: `sha256:${'c'.repeat(64)}`,
        ...replacement,
      }));
      return identity(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
      '--source', 'eai-managed', '--resume', 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false, error: { code: 'MANAGED_SOURCE_BINDING_MISMATCH' },
    });
    expect(process.exitCode).toBe(1);
  });

  test('rejects an unsupported new deployment environment before any API or repository work', async () => {
    const fetchMock = stubManagedOperation();
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID,
      '--environment', 'staging', '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ ok: false, error: { code: 'DEPLOY_ENVIRONMENT_INVALID' } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test.each(['eai-managed', 'customer-owned'] as const)('requires an explicit initial target tenant for %s source before any request', async source => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--source', source,
      ...(source === 'customer-owned' ? ['--repo', 'enterprise/planning-portal', '--installation-id', '12345'] : []),
      '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ ok: false, error: { code: 'TARGET_TENANT_REQUIRED' } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test.each(['configured', 'install-commit-retry', 'cross-tenant', 'failed', 'wrong-target', 'retry', 'crash-before-claim', 'source-mismatch', 'already-dispatched', 'dispatched-awaiting-runtime', 'uncertain-dispatch', 'lost-response', 'no-wait', 'slow-runtime'] as const)('sets up the runtime identity only after dispatch and accepted build evidence (3764-customer-deploy-runtime-after-evidence:AC-1, AC-2, AC-4): %s', async (bootstrap) => {
    const targetTenantId = bootstrap === 'cross-tenant' ? 'runtime-child' : TENANT_ID;
    await mkdir(join(projectRoot, 'src', 'eai.config'), { recursive: true, mode: 0o700 });
    await writeFile(join(projectRoot, 'src', 'eai.config', 'object-types.ts'), 'export const objectTypes = {};\n', { mode: 0o644 });
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{"schemaVersion":"1"}\n', { mode: 0o644 });
    if (bootstrap !== 'install-commit-retry') await installCanonicalManagedDeployFiles(projectRoot);
    await exec('git', ['init', '-b', 'main'], { cwd: projectRoot });
    await exec('git', ['config', 'user.name', 'EAI Test'], { cwd: projectRoot });
    await exec('git', ['config', 'user.email', 'eai-test@example.com'], { cwd: projectRoot });
    await exec('git', ['remote', 'add', 'origin', 'git@github.com:enterprise/planning-portal.git'], { cwd: projectRoot });
    await exec('git', ['add', '.'], { cwd: projectRoot });
    await exec('git', ['commit', '-m', 'test fixture'], { cwd: projectRoot });
    if (bootstrap === 'install-commit-retry') {
      const scaffoldHead = (await exec('git', ['rev-parse', 'HEAD'], { cwd: projectRoot })).stdout.trim();
      const installFetch = stubManagedOperation();
      const installOutput = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      await eaiManagedDeployCommand.parseAsync([
        'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID,
        '--target-tenant-id', targetTenantId, '--source', 'customer-owned',
        '--repo', 'enterprise/planning-portal', '--installation-id', '12345', '--format', 'json',
      ], { from: 'user' });
      expect(JSON.parse(installOutput.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
        ok: false, error: { code: 'CANONICAL_WORKFLOW_UPDATE_REQUIRED' },
      });
      expect(installFetch.mock.calls.some(([input]) => String(input).includes('/source-unknown/'))).toBe(false);
      expect(await readFile(join(projectRoot, '.github/workflows/eai-app.yml'), 'utf8')).toContain('workflow_dispatch:');
      expect(await readFile(join(projectRoot, 'scripts/source-unknown-deployment-evidence.mjs'), 'utf8')).toContain('node:crypto');
      await exec('git', ['add', '.github/workflows/eai-app.yml', 'scripts/source-unknown-deployment-evidence.mjs'], { cwd: projectRoot });
      await exec('git', ['commit', '-m', 'Review canonical deployment workflow and collector'], { cwd: projectRoot });
      expect((await exec('git', ['rev-parse', 'HEAD'], { cwd: projectRoot })).stdout.trim()).not.toBe(scaffoldHead);
      installOutput.mockRestore();
      process.exitCode = 0;
    }
    const { stdout: shaOutput } = await exec('git', ['rev-parse', 'HEAD'], { cwd: projectRoot });
    const commitSha = shaOutput.trim();

    const binDir = join(env.dir, 'bin');
    const ghLog = join(env.dir, 'gh.log');
    await mkdir(binDir, { mode: 0o700 });
    const ghPath = join(binDir, 'gh');
    await writeFile(ghPath, `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
if [ "$1 $2" = "repo view" ]; then
  printf '{"viewerPermission":"WRITE","isArchived":false,"isPrivate":true}\\n'
elif [ "$1 $2" = "api user" ]; then
  printf '{"id":123,"login":"linked-user"}\\n'
elif [ "$1" = "api" ]; then
  printf '{"object":{"sha":"%s"}}\\n' "$FAKE_GIT_SHA"
elif [ "$1 $2" = "workflow run" ]; then
  test -f "$HOME/.eai/managed-deployments/source-unknown-abc123.json.dispatch" || exit 90
  grep -q '"status": "dispatching"' "$HOME/.eai/managed-deployments/source-unknown-abc123.json.dispatch" || exit 91
  ${bootstrap === 'lost-response' ? 'touch "$HOME/lost-response-accepted"; exit 1' : ':'}
elif [ "$1 $2" = "run list" ]; then
  if [ -f "$HOME/lost-response-accepted" ]; then
    printf '[{"databaseId":789,"displayTitle":"EAI deploy planning-portal (source-unknown-abc123)","createdAt":"%s","headSha":"%s","event":"workflow_dispatch"}]\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$FAKE_GIT_SHA"
  else
    printf '[]\\n'
  fi
fi
`);
    await chmod(ghPath, 0o755);
    process.env.PATH = `${binDir}:${original.PATH}`;
    process.env.FAKE_GH_LOG = ghLog;
    process.env.FAKE_GIT_SHA = commitSha;

    const configHash = await buildManagedDeployConfigHash(projectRoot);
    const retryState: ManagedDeployState = {
      profileName: 'default', schema: 'eai.managed-deploy-state.v1', tenantId: TENANT_ID, targetTenantId,
      appKey: 'planning-portal', operationId: 'source-unknown-abc123', nonce: 'one-time-nonce',
      repo: 'enterprise/planning-portal', branch: 'main', ref: 'refs/heads/main', commitSha,
      workflowPath: '.github/workflows/eai-app.yml', configHash, environment: 'preview', installationId: 12345,
      publicApiUrl: API_BASE,
      ...ACTOR_BINDING,
    };
    const dispatchedEarlier = bootstrap === 'already-dispatched' || bootstrap === 'dispatched-awaiting-runtime';
    const retryMode = dispatchedEarlier || ['retry', 'crash-before-claim', 'uncertain-dispatch'].includes(bootstrap);
    if (dispatchedEarlier) retryState.dispatchedAt = new Date().toISOString();
    if (bootstrap === 'crash-before-claim' || bootstrap === 'uncertain-dispatch') retryState.dispatchStartedAt = new Date().toISOString();
    if (retryMode) await saveManagedDeployState(retryState);
    if (bootstrap === 'uncertain-dispatch') await claimManagedDeployDispatch(retryState);
    // This fake follows the service's order: the workflow's build evidence exists only after dispatch,
    // the deployment is then held until a runtime identity exists, and an earlier request is refused.
    const evidenceAccepted = async (): Promise<boolean> => dispatchedEarlier
      || (await readFile(ghLog, 'utf8').catch(() => '')).includes('workflow run');
    let runtimeConfigured = bootstrap === 'already-dispatched';
    let refusedRuntimeRequests = 0;
    let operationReads = 0;
    const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = String(init?.method || 'GET').toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      requests.push({ url, method, body });
      if (url === `${API_BASE}/v4/identity/tenants`) {
        return jsonResponse({ tenants: [{ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] }] });
      }
      if (url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}` || url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}/management`) {
        return jsonResponse({ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] });
      }
      if (url.endsWith('/source-unknown/register')) return jsonResponse({ status: 'registered' });
      if (url.endsWith('/cli-managed-source/github-link-sessions') || url.includes('/cli-managed-source/github-link-sessions/github-link-123?')) return jsonResponse(linkedGitHubSession('verified', targetTenantId));
      if (url.endsWith('/source-unknown/workflow-setup')) {
        return jsonResponse({ status: 'issued', operationId: 'source-unknown-abc123', nonce: 'one-time-nonce' });
      }
      if (url.endsWith('/environments/preview/runtime-bootstrap')) {
        if (!(await evidenceAccepted())) {
          refusedRuntimeRequests += 1;
          return jsonResponse({ detail: {
            error: 'SOURCE_OPERATION_NOT_EVIDENCE_AUTHORIZED',
            message: 'Runtime bootstrap requires accepted workflow evidence for this operation.',
          } }, 409);
        }
        if (bootstrap === 'failed') return jsonResponse({ message: 'runtime setup unavailable' }, 503);
        if (bootstrap === 'slow-runtime') {
          // First-time runtime setup can outlast the client; the request ends only when its deadline does.
          const signal = init!.signal!;
          return new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        }
        runtimeConfigured = bootstrap !== 'wrong-target';
        // PublicAPI's own reply shape: `tenantId` is the runtime tenant and there is no `targetTenantId`.
        return jsonResponse({
          status: 'configured', sourceOperationId: 'source-unknown-abc123', environment: 'preview',
          tenantId: bootstrap === 'wrong-target' ? 'different-child' : targetTenantId, appKey: 'planning-portal',
          clientId: '33333333-3333-4333-8333-333333333333', runtimeUrl: 'https://planning.example.com',
          authCallbackUrl: 'https://planning.example.com/api/auth/callback/entra',
          identityCreated: true, authSecretCreated: true,
        });
      }
      if (url.endsWith(`/managed-deployments/operations/source-unknown-abc123?targetTenantId=${targetTenantId}`)) {
        const issued = {
          appScopeTenantId: TENANT_ID, targetTenantId, appKey: retryState.appKey, operationId: retryState.operationId, environment: retryState.environment,
          sourceMode: 'source-unknown', sourceStatus: 'issued', status: 'issued',
          setup: {
            ...retryState, nonceSha256: managedDeployNonceSha256(retryState.nonce), repo: { owner: 'enterprise', name: 'planning-portal' }, deployOnSuccess: true,
            ...(bootstrap === 'source-mismatch' ? { commitSha: 'f'.repeat(40) } : {}),
          },
        };
        // A retry first sees the operation as it was when the earlier command stopped.
        const firstRetryRead = dispatchedEarlier && operationReads === 0;
        operationReads += 1;
        if (firstRetryRead || !(await evidenceAccepted())) return jsonResponse(issued);
        if (!runtimeConfigured) return jsonResponse({
          ...issued, sourceStatus: 'handoff_pending', status: 'awaiting-runtime',
          deployment: { deploymentId: 'dep-1', status: 'awaiting-runtime' },
        });

        return jsonResponse({
          ...completeUnifiedOperation({ targetTenantId, commitSha, configHash }),
          setup: {
            targetTenantId,
            repo: { owner: 'enterprise', name: 'planning-portal' },
            workflowPath: '.github/workflows/eai-app.yml',
            ref: 'refs/heads/main',
            commitSha,
            sourceCommitSha: commitSha, repositoryId: 123, installationId: 12345,
            configHash,
            environment: 'preview',
            deployOnSuccess: true,
            nonceSha256: managedDeployNonceSha256(retryState.nonce),
            actorId: ACTOR_BINDING.actorId,
            githubLinkSessionId: ACTOR_BINDING.githubLinkSessionId,
          },
          evidence: { status: 'accepted' },
          deploymentRequest: { status: 'active' },
        });
      }
      return jsonResponse({ message: `Unhandled ${method} ${url}` }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await eaiManagedDeployCommand.parseAsync([
      'planning-portal',
      '--target', 'eai',
      '--tenant-id', TENANT_ID,
      '--target-tenant-id', targetTenantId,
      '--source', 'customer-owned', '--repo', 'enterprise/planning-portal',
      '--installation-id', '12345',
      ...(retryMode ? ['--retry', retryState.operationId] : []),
      bootstrap === 'no-wait' ? '--no-wait' : '--wait',
      ...(bootstrap === 'slow-runtime' ? ['--timeout', '1'] : []),
      '--format', 'json',
    ], { from: 'user' });

    expect(refusedRuntimeRequests).toBe(0);
    const registration = requests.find((request) => request.url.endsWith('/source-unknown/register'));
    const setup = requests.find((request) => request.url.endsWith('/source-unknown/workflow-setup'));
    if (retryMode) {
      expect(registration).toBeUndefined();
      expect(setup).toBeUndefined();
    } else {
      expect(registration?.body).toMatchObject({
        repoOwner: 'enterprise',
        repoName: 'planning-portal',
        installationId: 12345,
        targetTenantId,
        commitSha,
        githubLinkSessionId: ACTOR_BINDING.githubLinkSessionId,
      });
      expect(setup?.body).toMatchObject({
        deployOnSuccess: true,
        ref: 'refs/heads/main',
        commitSha,
        targetTenantId,
        githubLinkSessionId: ACTOR_BINDING.githubLinkSessionId,
      });
    }
    if (bootstrap === 'already-dispatched') {
      expect(requests.some(request => request.url.endsWith('/runtime-bootstrap'))).toBe(false);
      expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ classification: 'succeeded' });
      await expect(readFile(ghLog, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      return;
    }
    if (bootstrap === 'uncertain-dispatch') {
      const result = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
      expect(result).toMatchObject({ ok: false, error: { code: 'GITHUB_WORKFLOW_DISPATCH_UNCERTAIN' } });
      expect(await readFile(ghLog, 'utf8')).not.toContain('workflow run');
      expect(process.exitCode).toBe(1);
      return;
    }
    if (bootstrap === 'source-mismatch') {
      expect(await readFile(ghLog, 'utf8')).not.toContain('workflow run');
      expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
        ok: false, error: { code: 'WORKFLOW_SETUP_BINDING_MISMATCH' },
      });
      expect(requests.some(request => request.url.endsWith('/runtime-bootstrap'))).toBe(false);
      expect(process.exitCode).toBe(1);
      return;
    }
    if (bootstrap === 'no-wait') {
      expect(await readFile(ghLog, 'utf8')).toContain('workflow run');
      expect(requests.some(request => request.url.endsWith('/runtime-bootstrap'))).toBe(false);
      const pending = JSON.parse(output.mock.calls.map(([value]) => String(value)).join('')) as Record<string, unknown>;
      expect(pending).toMatchObject({ classification: 'pending', status: 'awaiting-runtime' });
      expect(String(pending.nextAction)).toContain('--retry source-unknown-abc123 --wait');
      expect(String(pending.nextAction)).not.toContain('--resume source-unknown-abc123');
      expect(process.exitCode).toBe(0);
      return;
    }
    const runtimeRequests = requests.filter(request => request.url.endsWith('/runtime-bootstrap'));
    expect(runtimeRequests).toHaveLength(1);
    expect(runtimeRequests[0]?.body).toEqual({
      sourceOperationId: 'source-unknown-abc123', targetTenantId, sourceMode: 'source-unknown',
    });
    if (bootstrap === 'dispatched-awaiting-runtime') {
      const linkCheckIndex = requests.findIndex(request => request.url.includes('/cli-managed-source/github-link-sessions/github-link-123?'));
      expect(linkCheckIndex).toBeGreaterThan(-1);
      expect(linkCheckIndex).toBeLessThan(requests.findIndex(request => request.url.endsWith('/runtime-bootstrap')));
      expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ classification: 'succeeded' });
      await expect(readFile(ghLog, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(process.exitCode).toBe(0);
      return;
    }
    if (bootstrap === 'failed' || bootstrap === 'wrong-target' || bootstrap === 'slow-runtime') {
      expect(await readFile(ghLog, 'utf8')).toContain('workflow run');
      const stopped = JSON.parse(output.mock.calls.map(([value]) => String(value)).join('')) as { ok: boolean; error: { code: string; nextAction: string } };
      expect(stopped).toMatchObject({ ok: false, error: { code: {
        failed: 'RUNTIME_BOOTSTRAP_FAILED', 'wrong-target': 'RUNTIME_BOOTSTRAP_BINDING_MISMATCH', 'slow-runtime': 'RUNTIME_BOOTSTRAP_TIMEOUT',
      }[bootstrap] } });
      if (bootstrap !== 'wrong-target') expect(stopped.error.nextAction).toContain('--retry source-unknown-abc123');
      expect(process.exitCode).toBe(1);
      return;
    }
    expect(requests.some((request) => request.url.includes('/deployments/latest'))).toBe(false);
    expect(requests.some((request) => request.url.includes('/managed-deployments/operations/source-unknown-abc123'))).toBe(true);
    expect(requests.some((request) => request.url.includes('/source-unknown/operations/'))).toBe(false);
    const result = JSON.parse(output.mock.calls.map(([value]) => String(value)).join('')) as Record<string, unknown>;
    const ghCalls = await readFile(ghLog, 'utf8');
    expect(ghCalls).not.toContain('variable set');
    expect(ghCalls, JSON.stringify(result)).toContain(`commit_sha=${commitSha}`);
    expect(ghCalls).toContain(`public_api_url=${API_BASE}`);
    expect(ghCalls).toContain(`target_tenant_id=${targetTenantId}`);
    expect(ghCalls).toContain('source_mode=source-unknown');
    expect(ghCalls).toContain('workflow run .github/workflows/eai-app.yml');
    expect(ghCalls).toContain('operation_id=source-unknown-abc123');
    if (bootstrap === 'lost-response') {
      expect(result).toMatchObject({ classification: 'succeeded', status: 'active' });
      const saved = JSON.parse(await readFile(managedDeployStatePath(retryState.operationId), 'utf8'));
      expect(saved.dispatchStartedAt).toBeTruthy();
      expect(saved.dispatchedAt).toBeTruthy();
      expect(saved.githubRunId).toBe(789);
      expect((await readFile(ghLog, 'utf8')).match(/workflow run/g)).toHaveLength(1);
      expect(requests.filter(request => request.url.endsWith('/runtime-bootstrap'))).toHaveLength(1);
      expect(process.exitCode).toBe(0);
      return;
    }
    expect(result).toMatchObject({
      targetTenantId,
      status: 'active',
      classification: 'succeeded',
      deploymentId: 'dep-1',
      activeUrl: 'https://planning.example.com',
      requiresTenantInfra: true,
      sourceBinding: {
        repository: 'enterprise/planning-portal',
        ref: 'refs/heads/main',
        commitSha,
      },
    });
    expect(String(result.nextAction)).toContain('eai deploy doctor --operation-id source-unknown-abc123');
    expect(process.exitCode).toBe(0);
  });

  test('resume stops observing a deployment held for its runtime identity and points to retry (3764-customer-deploy-runtime-after-evidence:AC-3)', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{"schemaVersion":"1"}\n');
    const fetchMock = stubManagedOperation({
      appScopeTenantId: TENANT_ID, targetTenantId: TENANT_ID, appKey: 'planning-portal',
      operationId: 'source-unknown-abc123', sourceMode: 'source-unknown',
      sourceStatus: 'handoff_pending', status: 'awaiting-runtime',
      setup: customerOperationSetup(customerRetryState()),
      deployment: { deploymentId: 'dep-1', status: 'awaiting-runtime' },
    });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
      '--resume', 'source-unknown-abc123', '--wait', '--format', 'json',
    ], { from: 'user' });
    expect(fetchMock.mock.calls.every(([, init]) => String(init?.method || 'GET').toUpperCase() === 'GET')).toBe(true);
    const held = JSON.parse(output.mock.calls.map(([value]) => String(value)).join('')) as Record<string, unknown>;
    expect(held).toMatchObject({ classification: 'pending', status: 'awaiting-runtime' });
    expect(String(held.nextAction)).toContain('--retry source-unknown-abc123 --wait');
    expect(process.exitCode).toBe(0);
  });

  test.each([
    ['accepted', 'handoff_pending', 'preview'], ['consumed', 'handoff_pending', 'dev'],
    ['accepted', 'expired', 'test'], ['consumed', 'expired', 'prod'],
    ['accepted', 'revoked', 'test'], ['consumed', 'revoked', 'prod'],
  ] as const)('retries server %s evidence handoff in %s for %s without redispatch or Git checkout', async (evidenceState, operationStatus, environment) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const state = customerRetryState({
      targetTenantId: 'runtime-child',
      environment,
    });
    await saveManagedDeployState(state);
    let deployed = false;
    const requests: Array<{ url: string; body: unknown }> = [];
    const identityFetch = stubManagedOperation();
    const identityImpl = identityFetch.getMockImplementation()!;
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes('/managed-deployments/operations/')) return jsonResponse({
        appScopeTenantId: TENANT_ID, targetTenantId: 'runtime-child', appKey: 'planning-portal',
        operationId: 'source-unknown-abc123', environment, sourceMode: 'source-unknown',
        sourceStatus: deployed ? 'queued' : operationStatus, status: deployed ? 'queued' : operationStatus,
        setup: customerOperationSetup(state, {
          status: evidenceState === 'consumed' ? 'consumed' : 'issued',
        }),
        evidence: evidenceState === 'accepted' ? { status: 'accepted' } : undefined,
      });
      if (url.endsWith('/source-unknown/deploy')) { deployed = true; return jsonResponse({ status: 'queued' }, 202); }
      if (url.includes('/cli-managed-source/github-link-sessions/')) return jsonResponse({
        ...linkedGitHubSession('verified', 'runtime-child'), environment,
      });
      return identityImpl(input);
    });
    vi.stubGlobal('fetch', fetchMock);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', 'runtime-child',
      '--retry', 'source-unknown-abc123', '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(requests.filter(request => request.url.endsWith('/source-unknown/deploy'))).toEqual([{
      url: `${API_BASE}/v4/platform/tenants/${TENANT_ID}/apps/planning-portal/source-unknown/deploy`,
      body: { operationId: 'source-unknown-abc123', targetTenantId: 'runtime-child', environment },
    }]);
    expect(requests.some(request => request.url.endsWith('/workflow-setup') || request.url.endsWith('/runtime-bootstrap'))).toBe(false);
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ status: 'queued' });
    expect(process.exitCode).toBe(0);
  });

  test.each(['handoff', 'poll', 'github-link', 'accepted-github-link'] as const)('rejects redirect responses from the protected retry authority during %s', async (boundary) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const state = customerRetryState({ targetTenantId: 'runtime-child' });
    await saveManagedDeployState(state);
    let handedOff = false;
    const requests: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const identityImpl = stubManagedOperation().getMockImplementation()!;
    const redirectedHost = 'https://attacker.example/steal-authority';
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      requests.push({ url, redirect: init?.redirect });
      const redirectResponse = () => new Response(null, { status: 307, headers: { Location: redirectedHost } });
      if (url.includes('/managed-deployments/operations/')) {
        if (boundary === 'poll' && handedOff) return redirectResponse();
        return jsonResponse({
          appScopeTenantId: TENANT_ID, targetTenantId: 'runtime-child', appKey: state.appKey,
          operationId: state.operationId, environment: state.environment, sourceMode: 'source-unknown',
          sourceStatus: boundary === 'github-link' ? 'prepared' : 'handoff_pending',
          status: boundary === 'github-link' ? 'prepared' : 'handoff_pending',
          setup: customerOperationSetup(state, { status: 'issued' }),
          ...(boundary === 'github-link' ? {} : { evidence: { status: 'accepted' } }),
        });
      }
      if (url.endsWith('/source-unknown/deploy')) {
        handedOff = true;
        return boundary === 'handoff' ? redirectResponse() : jsonResponse({ status: 'queued' }, 202);
      }
      if (url.includes('/cli-managed-source/github-link-sessions/')) return boundary.endsWith('github-link')
        ? redirectResponse()
        : jsonResponse(linkedGitHubSession('verified', 'runtime-child'));
      return identityImpl(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      state.appKey, '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', 'runtime-child',
      '--retry', state.operationId, '--no-wait', '--format', 'json',
    ], { from: 'user' });

    expect(requests.filter(({ url }) => url.startsWith(API_BASE)).every(({ redirect }) => redirect === 'error')).toBe(true);
    expect(requests.some(({ url }) => url.startsWith(redirectedHost))).toBe(false);
    expect(requests.some(({ url }) => url.includes('/cli-managed-source/github-link-sessions/'))).toBe(true);
    expect(handedOff).toBe(!boundary.endsWith('github-link'));
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false, error: { code: boundary === 'handoff' ? 'DEPLOYMENT_HANDOFF_FAILED' : boundary === 'poll' ? 'SOURCE_OPERATION_READ_FAILED' : 'RETRY_GITHUB_AUTHORITY_UNAVAILABLE' },
    });
    expect(process.exitCode).toBe(1);
  });

  test.each([
    ['failed', { status: 'failed' }, 'GITHUB_LINK_FAILED'],
    ['expired', { status: 'expired' }, 'GITHUB_LINK_EXPIRED'],
    ['pending', { status: 'pending', verifiedGithubUser: undefined }, 'RETRY_GITHUB_BINDING_MISMATCH'],
    ['other actor', { actorId: 'other-actor' }, 'GITHUB_LINK_BINDING_MISMATCH'],
    ['other GitHub user', { verifiedGithubUser: { id: 456, login: 'other-user', proofId: 'proof-123', actorId: ACTOR_BINDING.actorId } }, 'RETRY_GITHUB_BINDING_MISMATCH'],
    ['other proof', { verifiedGithubUser: { id: 123, login: 'linked-user', proofId: 'replacement-proof', actorId: ACTOR_BINDING.actorId } }, 'RETRY_GITHUB_BINDING_MISMATCH'],
  ])('checks fresh GitHub authority before undispatched accepted-evidence handoff: %s', async (_label, replacement, code) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const state = customerRetryState({ targetTenantId: 'runtime-child' });
    await saveManagedDeployState(state);
    const requests: Array<{ url: string; method: string }> = [];
    const identityImpl = stubManagedOperation().getMockImplementation()!;
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      requests.push({ url, method: init?.method || 'GET' });
      if (url.includes('/managed-deployments/operations/')) return jsonResponse({
        appScopeTenantId: TENANT_ID, targetTenantId: state.targetTenantId, appKey: state.appKey,
        operationId: state.operationId, environment: state.environment, sourceMode: 'source-unknown',
        sourceStatus: 'handoff_pending', status: 'handoff_pending',
        setup: customerOperationSetup(state), evidence: { status: 'accepted' },
      });
      if (url.includes('/cli-managed-source/github-link-sessions/')) return jsonResponse({
        ...linkedGitHubSession('verified', state.targetTenantId), ...replacement,
      });
      return identityImpl(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      state.appKey, '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', state.targetTenantId,
      '--retry', state.operationId, '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(requests.some(({ url }) => url.includes('/cli-managed-source/github-link-sessions/'))).toBe(true);
    expect(requests.some(({ method }) => method !== 'GET')).toBe(false);
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false, error: { code },
    });
    expect(await readFile(managedDeployStatePath(state.operationId), 'utf8')).not.toContain('dispatchedAt');
    expect(process.exitCode).toBe(1);
  });

  test.each(['undispatched-expired-verified', 'already-dispatched'] as const)('preserves bound accepted-evidence recovery for %s', async (mode) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const state = customerRetryState({ targetTenantId: 'runtime-child' });
    if (mode === 'already-dispatched') state.dispatchedAt = new Date().toISOString();
    await saveManagedDeployState(state);
    const requests: string[] = [];
    const identityImpl = stubManagedOperation().getMockImplementation()!;
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      requests.push(url);
      if (url.includes('/managed-deployments/operations/')) return jsonResponse({
        appScopeTenantId: TENANT_ID, targetTenantId: state.targetTenantId, appKey: state.appKey,
        operationId: state.operationId, environment: state.environment, sourceMode: 'source-unknown',
        sourceStatus: 'handoff_pending', status: 'handoff_pending',
        setup: customerOperationSetup(state), evidence: { status: 'accepted' },
      });
      if (url.includes('/cli-managed-source/github-link-sessions/')) return jsonResponse(
        linkedGitHubSession('verified', state.targetTenantId),
      );
      if (url.endsWith('/source-unknown/deploy')) return jsonResponse({ status: 'queued' }, 202);
      return identityImpl(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      state.appKey, '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', state.targetTenantId,
      '--retry', state.operationId, '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(requests.filter(url => url.endsWith('/source-unknown/deploy'))).toHaveLength(1);
    expect(requests.some(url => url.includes('/cli-managed-source/github-link-sessions/'))).toBe(true);
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ status: 'handoff_pending' });
    expect(process.exitCode).toBe(0);
  });

  test.each(['github-link', 'handoff', 'operation-poll'] as const)('bounds a stalled %s retry while preserving original receipt and dispatch authority', async (boundary) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const state = customerRetryState({ targetTenantId: 'runtime-child' });
    await saveManagedDeployState(state);
    const originalReceipt = await readFile(managedDeployStatePath(state.operationId), 'utf8');
    process.env.BASE_URL_PUBLIC_API = 'https://dev-api.au.myenterprise.ai/public';
    let handedOff = false;
    const requests: Array<{ url: string; method: string; signal?: AbortSignal | null }> = [];
    const identityImpl = stubManagedOperation().getMockImplementation()!;
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      requests.push({ url, method: init?.method || 'GET', signal: init?.signal });
      const stalled = (boundary === 'github-link' && url.includes('/cli-managed-source/github-link-sessions/'))
        || (boundary === 'handoff' && url.endsWith('/source-unknown/deploy'))
        || (boundary === 'operation-poll' && handedOff && url.includes('/managed-deployments/operations/'));
      if (stalled) {
        const signal = init?.signal;
        if (!signal) throw new Error('The managed request must supply its bounded deadline');
        // Hold the mock request open like native HTTP I/O until the real deadline fires.
        const alive = setInterval(() => {}, 1000);
        try {
          return await new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        } finally { clearInterval(alive); }
      }
      if (url.includes('/managed-deployments/operations/')) return jsonResponse({
        appScopeTenantId: TENANT_ID, targetTenantId: state.targetTenantId, appKey: state.appKey,
        operationId: state.operationId, environment: state.environment, sourceMode: 'source-unknown',
        sourceStatus: 'handoff_pending', status: 'handoff_pending',
        setup: customerOperationSetup(state), evidence: { status: 'accepted' },
      });
      if (url.includes('/cli-managed-source/github-link-sessions/')) return jsonResponse(linkedGitHubSession('verified', state.targetTenantId));
      if (url.endsWith('/source-unknown/deploy')) { handedOff = true; return jsonResponse({ status: 'queued' }, 202); }
      return identityImpl(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      state.appKey, '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', state.targetTenantId,
      '--retry', state.operationId, '--timeout', '1', '--no-wait', '--format', 'json',
    ], { from: 'user' });
    const result = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
    expect(result).toMatchObject({
      ok: false,
      error: {
        code:
          boundary === 'operation-poll'
            ? 'SOURCE_OPERATION_TIMEOUT'
            : boundary === 'handoff'
              ? 'DEPLOYMENT_HANDOFF_TIMEOUT'
              : 'EAI_MANAGED_DEPLOY_FAILED',
      },
    });
    if (boundary === 'handoff') {
      expect(result.error.nextAction).toContain(`--resume ${state.operationId}`);
    }
    if (boundary === 'operation-poll') {
      expect(result.error.nextAction).toContain(`--retry ${state.operationId} against its saved gateway`);
      expect(result.error.nextAction).not.toContain('--resume');
    }
    expect(await readFile(managedDeployStatePath(state.operationId), 'utf8')).toBe(originalReceipt);
    expect(requests.every(({ url }) => url.startsWith(API_BASE))).toBe(true);
    expect(requests.filter(({ url }) => url.endsWith('/source-unknown/deploy'))).toHaveLength(boundary === 'github-link' ? 0 : 1);
    expect(requests.some(({ url }) => url.endsWith('/runtime-bootstrap') || url.endsWith('/workflow-setup'))).toBe(false);
    expect(requests.some(({ signal }) => signal?.aborted)).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  test.each([900, 10] as const)('uses the 180s runtime-setup ceiling for source-unknown/deploy when --timeout %s permits it (3814-deploy-retry-timeout:AC-1)', async (timeoutSec) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const state = customerRetryState({ targetTenantId: 'runtime-child' });
    await saveManagedDeployState(state);
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const timeoutCallsByPath: Array<{ url: string; timeoutMs: number | undefined }> = [];
    let deployed = false;
    const identityImpl = stubManagedOperation().getMockImplementation()!;
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      const lastTimeoutCall = timeoutSpy.mock.calls.at(-1);
      timeoutCallsByPath.push({ url, timeoutMs: lastTimeoutCall?.[0] });
      if (url.includes('/managed-deployments/operations/')) return jsonResponse({
        appScopeTenantId: TENANT_ID, targetTenantId: state.targetTenantId, appKey: state.appKey,
        operationId: state.operationId, environment: state.environment, sourceMode: 'source-unknown',
        sourceStatus: deployed ? 'queued' : 'handoff_pending', status: deployed ? 'queued' : 'handoff_pending',
        setup: customerOperationSetup(state), evidence: { status: 'accepted' },
      });
      if (url.includes('/cli-managed-source/github-link-sessions/')) return jsonResponse(linkedGitHubSession('verified', state.targetTenantId));
      if (url.endsWith('/source-unknown/deploy')) { deployed = true; return jsonResponse({ status: 'queued' }, 202); }
      return identityImpl(input);
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      state.appKey, '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', state.targetTenantId,
      '--retry', state.operationId, '--timeout', String(timeoutSec), '--no-wait', '--format', 'json',
    ], { from: 'user' });
    const deployCall = timeoutCallsByPath.find(({ url }) => url.endsWith('/source-unknown/deploy'));
    expect(deployCall?.timeoutMs).toBe(timeoutSec === 900 ? 180_000 : 10_000);
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ status: 'queued' });
    expect(process.exitCode).toBe(0);
  });

  test.each([
    ['hung-body', 'json'],
    ['hung-request', 'text'],
    ['gateway-504', 'json'],
  ] as const)('advises --resume <operationId> when source-unknown/deploy times out during --retry (%s, %s) (3814-deploy-retry-timeout:AC-2)', async (mode, outputFormat) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const state = customerRetryState({ targetTenantId: 'runtime-child' });
    await saveManagedDeployState(state);
    const identityImpl = stubManagedOperation().getMockImplementation()!;
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      if (url.includes('/managed-deployments/operations/')) return jsonResponse({
        appScopeTenantId: TENANT_ID, targetTenantId: state.targetTenantId, appKey: state.appKey,
        operationId: state.operationId, environment: state.environment, sourceMode: 'source-unknown',
        sourceStatus: 'handoff_pending', status: 'handoff_pending',
        setup: customerOperationSetup(state), evidence: { status: 'accepted' },
      });
      if (url.includes('/cli-managed-source/github-link-sessions/')) return jsonResponse(linkedGitHubSession('verified', state.targetTenantId));
      if (url.endsWith('/source-unknown/deploy')) {
        if (mode === 'gateway-504') return jsonResponse({ message: 'Gateway timeout' }, 504);
        const signal = init?.signal;
        if (!signal) throw new Error('The managed request must supply its bounded deadline');
        if (mode === 'hung-body') {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              const alive = setInterval(() => {}, 1000);
              signal.addEventListener('abort', () => {
                clearInterval(alive);
                controller.error(new DOMException('Native body read aborted', 'AbortError'));
              }, { once: true });
              controller.enqueue(new TextEncoder().encode('{'));
            },
          });
          return new Response(body, { status: 202, headers: { 'Content-Type': 'application/json' } });
        }
        const alive = setInterval(() => {}, 1000);
        try {
          return await new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        } finally { clearInterval(alive); }
      }
      return identityImpl(input);
    }));
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await eaiManagedDeployCommand.parseAsync([
      state.appKey, '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', state.targetTenantId,
      '--retry', state.operationId, '--timeout', '1', '--no-wait', '--format', outputFormat,
    ], { from: 'user' });
    const expectedCode = mode === 'gateway-504' ? 'DEPLOYMENT_HANDOFF_FAILED' : 'DEPLOYMENT_HANDOFF_TIMEOUT';
    if (outputFormat === 'json') {
      const result = JSON.parse(stdoutSpy.mock.calls.map(([value]) => String(value)).join(''));
      expect(result).toMatchObject({ ok: false, error: { code: expectedCode } });
      expect(result.error.nextAction).toContain(`--resume ${state.operationId}`);
    } else {
      const text = [
        ...stdoutSpy.mock.calls.map(([value]) => String(value)),
        ...stderrSpy.mock.calls.map(([value]) => String(value)),
        ...logSpy.mock.calls.map(args => args.map(String).join(' ')),
        ...errSpy.mock.calls.map(args => args.map(String).join(' ')),
      ].join('\n');
      expect(text).toContain(expectedCode);
      expect(text).toContain(`--resume ${state.operationId}`);
    }
    expect(process.exitCode).toBe(1);
  });

  test.each([undefined, 'staging'] as const)('refuses accepted-evidence retry without a supported server environment (%s)', async (environment) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const state = customerRetryState({ targetTenantId: 'runtime-child' });
    await saveManagedDeployState(state);
    const requests: string[] = [];
    const identityFetch = stubManagedOperation();
    const identityImpl = identityFetch.getMockImplementation()!;
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      requests.push(url);
      if (url.includes('/managed-deployments/operations/')) return jsonResponse({
        appScopeTenantId: TENANT_ID, targetTenantId: 'runtime-child', appKey: 'planning-portal',
        operationId: 'source-unknown-abc123', environment, sourceMode: 'source-unknown',
        sourceStatus: 'handoff_pending', status: 'handoff_pending',
        setup: customerOperationSetup(state, { status: 'issued' }),
        evidence: { status: 'accepted' },
      });
      return identityImpl(input, init);
    });
    vi.stubGlobal('fetch', fetchMock);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', 'runtime-child',
      '--retry', 'source-unknown-abc123', '--no-wait', '--format', 'json',
    ], { from: 'user' });

    expect(requests.some(url => url.endsWith('/source-unknown/deploy'))).toBe(false);
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false, error: { code: 'SOURCE_OPERATION_ENVIRONMENT_INVALID' },
    });
    expect(process.exitCode).toBe(1);
  });

  test.each([
    ['expired', '--resume'], ['revoked', '--resume'],
    ['failed', '--resume'], ['rejected', '--resume'],
    ['expired', '--retry'], ['revoked', '--retry'],
    ['failed', '--retry'], ['rejected', '--retry'],
  ] as const)('stops %s %s immediately and requests a new setup without dispatch', async (status, mode) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    if (mode === '--retry') await saveManagedDeployState(customerRetryState());
    const fetchMock = stubManagedOperation({
      appScopeTenantId: TENANT_ID, targetTenantId: TENANT_ID, appKey: 'planning-portal',
      operationId: 'source-unknown-abc123', sourceMode: 'source-unknown', sourceStatus: status,
      status, setup: { status, targetTenantId: TENANT_ID },
    });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
      mode, 'source-unknown-abc123', '--wait', '--format', 'json',
    ], { from: 'user' });

    const result = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
    expect(result).toMatchObject(mode === '--retry'
      ? { ok: false, error: { code: 'SOURCE_OPERATION_INACTIVE' } }
      : { status, classification: 'failed' });
    if (mode === '--retry') expect(result.error.nextAction).toContain('fresh source operation and nonce');
    else expect(result.nextAction).toContain('fresh source operation and nonce');
    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes('/managed-deployments/operations/'))).toHaveLength(1);
    expect(fetchMock.mock.calls.every(([input]) => !String(input).endsWith('/deploy')
      && !String(input).endsWith('/runtime-bootstrap') && !String(input).endsWith('/workflow-setup'))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  test('refuses pre-evidence retry when protected state differs from server setup', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const state: ManagedDeployState = {
      profileName: 'default', schema: 'eai.managed-deploy-state.v1', tenantId: TENANT_ID, targetTenantId: TENANT_ID,
      appKey: 'planning-portal', operationId: 'source-unknown-abc123', nonce: 'original-nonce',
      repo: 'enterprise/planning-portal', branch: 'main', ref: 'refs/heads/main', commitSha: 'a'.repeat(40),
      workflowPath: '.github/workflows/eai-app.yml', configHash: `sha256:${'b'.repeat(64)}`,
      environment: 'preview', installationId: 12345,
      publicApiUrl: API_BASE,
      ...ACTOR_BINDING,
    };
    await saveManagedDeployState(state);
    const fetchMock = stubManagedOperation({
      appScopeTenantId: TENANT_ID, targetTenantId: TENANT_ID, appKey: state.appKey, operationId: state.operationId,
      environment: state.environment, configHash: state.configHash,
      sourceMode: 'source-unknown', sourceStatus: 'issued', status: 'issued',
      setup: { ...state, nonceSha256: managedDeployNonceSha256(state.nonce), repo: { owner: 'enterprise', name: 'planning-portal' }, commitSha: 'c'.repeat(40), deployOnSuccess: true },
    });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      state.appKey, '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
      '--retry', state.operationId, '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ ok: false, error: { code: 'RETRY_SERVER_BINDING_MISMATCH' } });
    expect(fetchMock.mock.calls.every(([input]) => !String(input).endsWith('/deploy') && !String(input).endsWith('/runtime-bootstrap'))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  test.each([
    { githubUserId: 999 }, { githubLogin: 'different-user' }, { githubProofId: 'different-proof' },
  ])('rejects changed local GitHub proof before retry provider mutation: %j', async changed => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const originalState = customerRetryState();
    const state = { ...originalState, ...changed };
    await saveManagedDeployState(state);
    const fetchMock = stubManagedOperation({
      appScopeTenantId: TENANT_ID, targetTenantId: TENANT_ID, appKey: state.appKey,
      operationId: state.operationId, environment: state.environment, configHash: state.configHash,
      sourceMode: 'source-unknown', sourceStatus: 'issued', status: 'issued',
      setup: customerOperationSetup(originalState),
    });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      state.appKey, '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
      '--retry', state.operationId, '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false, error: { code: 'RETRY_GITHUB_BINDING_MISMATCH' },
    });
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/github-link-sessions/github-link-123?'))).toBe(true);
    expect(fetchMock.mock.calls.every(([input]) => !String(input).endsWith('/runtime-bootstrap')
      && !String(input).endsWith('/deploy') && !String(input).endsWith('/workflow-setup'))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  test('tightens recovery directory before saving and reading original endpoint authority', async () => {
    const directory = join(env.dir, '.eai', 'managed-deployments');
    const authority = {
      profileName: 'default', schema: 'eai.managed-recovery-authority.v1' as const, operationId: 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      tenantId: TENANT_ID, targetTenantId: TENANT_ID, appKey: 'planning-portal',
      actorId: 'test-user-oid', publicApiUrl: API_BASE,
    };
    await chmod(directory, 0o755);
    await saveManagedRecoveryAuthority(authority);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(managedDeployStatePath(authority.operationId))).mode & 0o777).toBe(0o600);
    await chmod(directory, 0o755);
    await expect(loadManagedRetryAuthority(authority.operationId, TENANT_ID, TENANT_ID, authority.appKey))
      .resolves.toMatchObject({ publicApiUrl: API_BASE, actorId: authority.actorId });
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
  });

  test('rejects a missing CLI-source receipt before authenticated exact-operation recovery', async () => {
    const cliId = 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const path = managedDeployStatePath(cliId);
    await rm(path);
    await expect(loadManagedRetryAuthority(cliId, TENANT_ID, TENANT_ID, 'planning-portal'))
      .rejects.toMatchObject({ code: 'RETRY_AUTHORITY_UNAVAILABLE' });
    await expect(loadManagedRetryAuthority('source-unknown-abc123', TENANT_ID, TENANT_ID, 'planning-portal'))
      .rejects.toMatchObject({ code: 'RETRY_AUTHORITY_UNAVAILABLE' });
    await writeFile(path, '{invalid', { mode: 0o600 });
    await expect(loadManagedRetryAuthority(cliId, TENANT_ID, TENANT_ID, 'planning-portal'))
      .rejects.toMatchObject({ code: 'RETRY_AUTHORITY_UNAVAILABLE' });
  });

  test.each(['missing-authority', 'existing-authority', 'approved-ignored-file', 'unapproved-ignored-file'] as const)('retries the original accepted managed publication: %s', async scenario => {
    const operationId = 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const authorityPath = managedDeployStatePath(operationId);
    const originalAuthority = await readFile(authorityPath, 'utf8');
    if (scenario === 'missing-authority') await rm(authorityPath);
    await mkdir(join(projectRoot, 'src/app'), { recursive: true, mode: 0o700 });
    await writeFile(join(projectRoot, 'src/app/page.tsx'), 'export default function Page() { return "local source"; }', { mode: 0o644 });
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}', { mode: 0o644 });
    await writeFile(join(projectRoot, '.eai-manifest.json'), JSON.stringify({ template: { commit: 'a'.repeat(40) } }), { mode: 0o644 });
    await exec('git', ['init', '-b', 'main'], { cwd: projectRoot });
    await exec('git', ['add', '.'], { cwd: projectRoot });
    await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial scaffold from template\n\nCreated by: eai init'], { cwd: projectRoot });
    const ignoredPath = 'local-theme.json';
    const ignoredContents = '{"theme":"blue"}';
    const originalApprovals = scenario.endsWith('-ignored-file') ? [ignoredPath] : [];
    if (originalApprovals.length) {
      await writeFile(join(projectRoot, '.git/info/exclude'), `${ignoredPath}\n`);
      await writeFile(join(projectRoot, ignoredPath), ignoredContents);
    }
    const { bundle } = await buildCliManagedSourceBundle(projectRoot, originalApprovals);
    const original = { ...linkedGitHubSession(), expiresAt: '2000-01-01T00:00:00Z' };
    let request: Record<string, unknown> | undefined;
    let uploads = 0;
    const identity = stubManagedOperation().getMockImplementation()!;
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      if (url.includes('/cli-managed-source/github-link-sessions/github-link-123?')) return jsonResponse(original);
      if (url.endsWith('/cli-managed-source/preparations')) {
        request = JSON.parse(String(init?.body));
        return jsonResponse({ ...publication('accepted'), upload: {
          url: 'https://dev-admin-portal.myenterprise.ai/api/platform/generated-apps/cli-managed-source/uploads/' + operationId,
          ticket: 'original-operation-renewed-ticket', expiresAt: new Date(Date.now() + 300_000).toISOString(),
          sha256: request!.bundleSha256,
        } });
      }
      if (url.includes('/cli-managed-source/operations/')) return jsonResponse(publication(uploads ? 'pending_review' : 'accepted'));
      if (url.startsWith('https://dev-admin-portal.myenterprise.ai/api/platform/generated-apps/cli-managed-source/uploads/')) {
        uploads += 1;
        expect(await loadManagedRetryAuthority(operationId, TENANT_ID, TENANT_ID, 'planning-portal'))
          .toMatchObject({ actorId: 'test-user-oid', publicApiUrl: API_BASE });
        expect(init?.headers).toMatchObject({ 'X-EAI-Upload-Ticket': 'original-operation-renewed-ticket' });
        if (originalApprovals.length) {
          expect(JSON.parse(String(init?.body)).bundle).toMatchObject({
            bundleSha256: bundle.bundleSha256,
            files: expect.arrayContaining([
              expect.objectContaining({ path: ignoredPath, contentBase64: Buffer.from(ignoredContents).toString('base64') }),
            ]),
          });
        }
        return jsonResponse({ status: 'pending_review' }, 202);
      }
      return identity(input);
    }));
    const publication = (status: string): Record<string, unknown> => ({
      schemaVersion: 'eai.cli_managed_source_operation.v1', sourceMode: 'eai-cli-generated', operationId,
      tenantId: TENANT_ID, targetTenantId: TENANT_ID, appKey: 'planning-portal', environment: 'preview',
      actorId: 'test-user-oid', status, githubLinkSessionId: 'github-link-123',
      templateCommitSha: bundle.templateCommitSha,
      bundleSha256: bundle.bundleSha256, configHash: bundle.configHash, bundleSchemaVersion: bundle.schemaVersion,
      verifiedGithubUser: linkedGitHubSession().verifiedGithubUser,
      repository: { owner: 'eai-generated-apps', name: 'server-derived-app', private: true },
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
      '--retry', operationId, '--no-wait', '--format', 'json',
      ...(scenario === 'approved-ignored-file' ? ['--source', 'eai-managed', '--allow-ignored-file', ignoredPath] : []),
    ], { from: 'user' });
    const result = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
    if (scenario === 'missing-authority' || scenario === 'unapproved-ignored-file') {
      expect(process.exitCode).toBe(1);
      expect(uploads).toBe(0);
      expect(request).toBeUndefined();
      const error = scenario === 'missing-authority'
        ? { code: 'RETRY_AUTHORITY_UNAVAILABLE' }
        : { code: 'SOURCE_IGNORED_FILES', details: { paths: [ignoredPath] } };
      expect(result).toMatchObject({ ok: false, error });
    } else {
      expect(process.exitCode).toBe(0);
      expect(uploads).toBe(1);
      expect(request).toMatchObject({ githubLinkSessionId: 'github-link-123', idempotencyKey: expect.any(String) });
      expect(result).toMatchObject({ operationId, sourceMode: 'eai-cli-generated', status: 'pending_review' });
    }
    if (scenario !== 'missing-authority') expect(await readFile(authorityPath, 'utf8')).toBe(originalAuthority);
  });

  test.each(['schema', 'operationId', 'tenantId', 'targetTenantId', 'appKey', 'publicApiUrl', 'actorId', 'profileName'] as const)('never replaces an existing protected recovery binding with changed %s', async field => {
    const path = managedDeployStatePath('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const authority = JSON.parse(await readFile(path, 'utf8'));
    const retained = { ...authority, [field]: field === 'publicApiUrl' ? 'https://test-api.ca.myenterprise.ai/public' : 'different-authority' };
    const bytes = `${JSON.stringify(retained)}\n`;
    await writeFile(path, bytes, { mode: 0o600 });
    const before = await stat(path);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(saveManagedRecoveryAuthority(authority)).rejects.toThrow('original recovery authority');
    expect(await readFile(path, 'utf8')).toBe(bytes);
    expect((await stat(path)).ino).toBe(before.ino);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(['managed-source', 'customer-source'])('same-URL profile switches cannot select protected %s retry authority', async (source) => {
    const origin = 'original-profile';
    const named = { publicApiUrl: API_BASE, authTenantName: 'fixture', authTenantId: 'fixture', authClientId: 'fixture' };
    await writeFile(join(env.dir, '.eai/config.json'), JSON.stringify({ profiles: { [origin]: named, other: named } }), { mode: 0o600 });
    setActiveProfile(origin);
    const operationId = source === 'managed-source' ? 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' : 'source-unknown-abc123';
    if (source === 'managed-source') {
      await rm(managedDeployStatePath(operationId));
      await saveManagedRecoveryAuthority({ schema: 'eai.managed-recovery-authority.v1', profileName: origin,
        operationId, tenantId: TENANT_ID, targetTenantId: TENANT_ID, appKey: 'planning-portal', actorId: 'test-user-oid', publicApiUrl: API_BASE });
    } else await saveManagedDeployState({ ...customerRetryState(), profileName: origin });
    const path = managedDeployStatePath(operationId); const retained = await readFile(path, 'utf8');
    const requests = vi.fn(); vi.stubGlobal('fetch', requests);
    for (const replacement of ['default', 'other']) {
      setActiveProfile(replacement);
      await expect(loadManagedRetryAuthority(operationId, TENANT_ID, TENANT_ID, 'planning-portal'))
        .rejects.toMatchObject({ code: 'RETRY_PROFILE_BINDING_MISMATCH' });
      expect(getActiveProfile()).toBe(replacement); expect(requests).not.toHaveBeenCalled();
      expect(await readFile(path, 'utf8')).toBe(retained);
    }
    setActiveProfile(origin);
    await expect(loadManagedRetryAuthority(operationId, TENANT_ID, TENANT_ID, 'planning-portal')).resolves.toMatchObject({ publicApiUrl: API_BASE });
    const legacy = JSON.parse(retained); delete legacy.profileName;
    await writeFile(path, JSON.stringify(legacy), { mode: 0o600 });
    await expect(loadManagedRetryAuthority(operationId, TENANT_ID, TENANT_ID, 'planning-portal'))
      .rejects.toMatchObject({ code: 'RETRY_PROFILE_BINDING_MISMATCH' });
    expect(requests).not.toHaveBeenCalled();
  });

  test('reuses identical recovery authority without replacing its bytes or inode', async () => {
    const path = managedDeployStatePath('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const bytes = await readFile(path, 'utf8');
    const before = await stat(path);
    await saveManagedRecoveryAuthority(JSON.parse(bytes));
    expect(await readFile(path, 'utf8')).toBe(bytes);
    expect((await stat(path)).ino).toBe(before.ino);
  });

  test('does not normalize a different saved gateway into original recovery authority', async () => {
    const path = managedDeployStatePath('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const bytes = await readFile(path, 'utf8');
    const authority = JSON.parse(bytes);
    await expect(saveManagedRecoveryAuthority({ ...authority, publicApiUrl: `${API_BASE}/` })).rejects.toThrow('original recovery authority');
    expect(await readFile(path, 'utf8')).toBe(bytes);
  });

  test.each(['inherited', 'oversized'] as const)('rejects %s original receipt authority without provider I/O', async kind => {
    const path = managedDeployStatePath('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const bytes = await readFile(path, 'utf8');
    const authority = JSON.parse(bytes);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    if (kind === 'oversized') await writeFile(path, `${bytes}${' '.repeat(16 * 1024)}`, { mode: 0o600 });
    const retained = await readFile(path, 'utf8');
    await expect(saveManagedRecoveryAuthority(kind === 'inherited' ? Object.create(authority) : authority)).rejects.toThrow(kind === 'inherited' ? 'original recovery authority' : 'size bound');
    expect(await readFile(path, 'utf8')).toBe(retained);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(['.eai', '.eai/managed-deployments'])('rejects a shared writable recovery parent before authority load or save: %s', async unsafe => {
    const path = managedDeployStatePath('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const before = await readFile(path, 'utf8');
    await chmod(join(env.dir, unsafe), 0o770);
    await expect(loadManagedRetryAuthority('cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', TENANT_ID, TENANT_ID, 'planning-portal'))
      .rejects.toMatchObject({ code: 'RETRY_AUTHORITY_UNAVAILABLE' });
    await expect(saveManagedRecoveryAuthority({
      profileName: 'default', schema: 'eai.managed-recovery-authority.v1', operationId: 'cli-managed-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      tenantId: TENANT_ID, targetTenantId: TENANT_ID, appKey: 'planning-portal',
      actorId: 'test-user-oid', publicApiUrl: API_BASE,
    })).rejects.toThrow('untrusted directory');
    expect(await readFile(path, 'utf8')).toBe(before);
    expect((await stat(join(env.dir, unsafe))).mode & 0o777).toBe(0o770);
  });

  test.each(['terminal success', 'accepted evidence'] as const)(
    'binds protected retry state before accepting %s',
    async (phase) => {
      await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
      const state = customerRetryState();
      await saveManagedDeployState(state);
      const operation = completeUnifiedOperation();
      (operation.setup as Record<string, unknown>).commitSha = 'c'.repeat(40);
      if (phase === 'accepted evidence') {
        operation.sourceStatus = 'handoff_pending';
        operation.status = 'handoff_pending';
        operation.evidence = { status: 'accepted' };
      }
      const fetchMock = stubManagedOperation(operation);
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

      await eaiManagedDeployCommand.parseAsync([
        state.appKey, '--target', 'eai', '--tenant-id', TENANT_ID,
        '--target-tenant-id', TENANT_ID, '--retry', state.operationId,
        '--no-wait', '--format', 'json',
      ], { from: 'user' });

      expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
        ok: false, error: { code: 'RETRY_SERVER_BINDING_MISMATCH' },
      });
      expect(fetchMock.mock.calls.every(([input]) => !String(input).endsWith('/deploy'))).toBe(true);
      expect(process.exitCode).toBe(1);
    },
  );

  test.each(['before dispatch', 'already dispatched', 'accepted evidence', 'terminal success'] as const)(
    'rejects a changed persisted installation before retry %s without mutation',
    async phase => {
      await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
      const state = { ...customerRetryState(), installationId: 67890 };
      if (phase === 'already dispatched') state.dispatchedAt = new Date().toISOString();
      await saveManagedDeployState(state);
      const operation = completeUnifiedOperation();
      if (phase === 'before dispatch' || phase === 'already dispatched') {
        operation.sourceStatus = 'issued';
        operation.status = 'issued';
      } else if (phase === 'accepted evidence') {
        operation.sourceStatus = 'handoff_pending';
        operation.status = 'handoff_pending';
        operation.evidence = { status: 'accepted' };
      }
      const fetchMock = stubManagedOperation(operation);
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

      await eaiManagedDeployCommand.parseAsync([
        state.appKey, '--target', 'eai', '--tenant-id', TENANT_ID,
        '--target-tenant-id', TENANT_ID, '--retry', state.operationId,
        '--no-wait', '--format', 'json',
      ], { from: 'user' });

      expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
        ok: false, error: { code: 'RETRY_SERVER_BINDING_MISMATCH', message: expect.stringContaining('installationId') },
      });
      expect(fetchMock.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
      expect(fetchMock.mock.calls.every(([input]) => !String(input).startsWith('https://api.github.com/'))).toBe(true);
      expect(process.exitCode).toBe(1);
    },
  );

  test.each(['--resume', '--retry'] as const)('rejects conflicting explicit source hints for %s before recovery mutation', async (mode) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const state = customerRetryState({ targetTenantId: 'runtime-child' });
    if (mode === '--retry') await saveManagedDeployState(state);
    const fetchMock = stubManagedOperation(completeUnifiedOperation({ targetTenantId: state.targetTenantId }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    for (const [flag, value, code] of [
      ['--repo', 'other/repository', 'RECOVERY_OPTION_MISMATCH'],
      ['--installation-id', '99999', 'RECOVERY_OPTION_MISMATCH'],
      ['--branch', 'release', 'RECOVERY_OPTION_MISMATCH'],
      ['--workflow', '.github/workflows/other.yml', 'WORKFLOW_PATH_INVALID'],
      ['--commit', 'f'.repeat(40), 'RECOVERY_OPTION_MISMATCH'],
      ['--github-link-session', 'different-session', 'RECOVERY_OPTION_MISMATCH'],
    ]) {
      output.mockClear();
      fetchMock.mockClear();
      process.exitCode = 0;
      await eaiManagedDeployCommand.parseAsync([
        state.appKey, '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', state.targetTenantId,
        mode, state.operationId, flag, value, '--no-wait', '--format', 'json',
      ], { from: 'user' });
      expect(JSON.parse(output.mock.calls.map(([entry]) => String(entry)).join(''))).toMatchObject({
        ok: false, error: { code },
      });
      expect(fetchMock.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
      expect(process.exitCode).toBe(1);
    }
  });

  test.each(['--resume', '--retry'] as const)('accepts matching explicitly supplied recovery source hints for %s', async (mode) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const state = customerRetryState({ targetTenantId: 'runtime-child' });
    if (mode === '--retry') await saveManagedDeployState(state);
    const fetchMock = stubManagedOperation(completeUnifiedOperation({ targetTenantId: state.targetTenantId }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      state.appKey, '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', state.targetTenantId,
      mode, state.operationId, '--repo', 'Enterprise/Planning-Portal', '--installation-id', '12345',
      '--branch', 'main', '--workflow', '.github/workflows/eai-app.yml', '--commit', state.commitSha,
      '--github-link-session', state.githubLinkSessionId!, '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([entry]) => String(entry)).join(''))).toMatchObject({ classification: 'succeeded' });
    expect(fetchMock.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
    expect(process.exitCode).toBe(0);
  });

  test.each([
    ['--repo', 'enterprise/planning-portal', 'repo'],
    ['--installation-id', '12345', 'installationId'],
    ['--branch', 'main', 'ref'],
    ['--workflow', '.github/workflows/eai-app.yml', 'workflowPath'],
    ['--commit', 'a'.repeat(40), 'commitSha'],
    ['--github-link-session', ACTOR_BINDING.githubLinkSessionId, 'githubLinkSessionId'],
  ])('rejects explicit recovery hint %s without its independently sealed setup field', async (flag, value, field) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const operation = completeUnifiedOperation();
    delete (operation.setup as Record<string, unknown>)[field];
    stubManagedOperation(operation);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID, '--target-tenant-id', TENANT_ID,
      '--resume', 'source-unknown-abc123', flag, value,
      '--no-wait', '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([entry]) => String(entry)).join(''))).toMatchObject({
      ok: false, error: { code: 'RECOVERY_OPTION_MISMATCH' },
    });
    expect(process.exitCode).toBe(1);
  });

  test('requires the target tenant when resuming an exact operation', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{"schemaVersion":"1"}\n');
    stubManagedOperation();
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await eaiManagedDeployCommand.parseAsync([
      'planning-portal',
      '--target', 'eai',
      '--tenant-id', TENANT_ID,
      '--resume', 'source-unknown-abc123',
      '--format', 'json',
    ], { from: 'user' });

    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false, error: { code: 'TARGET_TENANT_REQUIRED' },
    });
    expect(process.exitCode).toBe(1);
  });

  test('rejects an unsafe target tenant before context resolution or network access', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID,
      '--target-tenant-id', '../runtime?tenant=other', '--source', 'customer-owned',
      '--repo', 'enterprise/planning-portal', '--installation-id', '12345', '--format', 'json',
    ], { from: 'user' });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false, error: { code: 'TARGET_TENANT_INVALID' },
    });
    expect(process.exitCode).toBe(1);
  });

  test.each(['../app', './app', 'enterprise/..', 'enterprise/.'])('rejects repository %s before resolving credentials or making provider calls', async repo => {
    const context = vi.spyOn(commandContext, 'resolveCommandContext');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID,
      '--target-tenant-id', TENANT_ID, '--source', 'customer-owned',
      '--repo', repo, '--installation-id', '12345', '--format', 'json',
    ], { from: 'user' });
    expect(context).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false, error: { message: expect.stringContaining('exact owner/name') },
    });
    expect(process.exitCode).toBe(1);
  });

  test.each([
    ['--resume', '../other?operation=1'],
    ['--retry', '../other?operation=1'],
    ['--resume', ' source-unknown-abc123 '],
    ['--retry', ' source-unknown-abc123 '],
  ] as const)(
    'rejects an unsafe %s operation ID %s before context, state lookup, or network access',
    async (recoveryFlag, operationId) => {
      await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

      await eaiManagedDeployCommand.parseAsync([
        'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID,
        '--target-tenant-id', TENANT_ID, recoveryFlag, operationId,
        '--format', 'json',
      ], { from: 'user' });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
        ok: false,
        error: { code: 'SOURCE_OPERATION_ID_INVALID' },
      });
      expect(process.exitCode).toBe(1);
    },
  );

  test('rejects retry without original endpoint authority before any request', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID,
      '--target-tenant-id', TENANT_ID, '--retry', 'source-unknown-missing',
      '--format', 'json',
    ], { from: 'user' });

    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false, error: { code: 'RETRY_AUTHORITY_UNAVAILABLE' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test('rejects a resumed operation bound to a different child tenant', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{"schemaVersion":"1"}\n');
    stubManagedOperation({
      appScopeTenantId: TENANT_ID,
      targetTenantId: 'different-child',
      appKey: 'planning-portal',
      operationId: 'source-unknown-abc123',
      sourceMode: 'source-unknown',
      sourceStatus: 'handoff_pending',
      status: 'handoff_pending',
      setup: { targetTenantId: 'different-child' },
    });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await eaiManagedDeployCommand.parseAsync([
      'planning-portal',
      '--target', 'eai',
      '--tenant-id', TENANT_ID,
      '--target-tenant-id', 'runtime-child',
      '--resume', 'source-unknown-abc123',
      '--no-wait',
      '--format', 'json',
    ], { from: 'user' });

    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false, error: { code: 'SOURCE_OPERATION_TARGET_MISMATCH' },
    });
    expect(process.exitCode).toBe(1);
  });

  test.each([
    ['source mode', { sourceMode: 'eai-cli-generated' }],
    ['app-scope tenant', { appScopeTenantId: 'other-tenant' }],
    ['app key', { appKey: 'other-app' }],
    ['operation ID', { operationId: 'source-unknown-other' }],
  ])('rejects a unified operation with a substituted %s', async (_label, replacement) => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{"schemaVersion":"1"}\n');
    stubManagedOperation({
      ...completeUnifiedOperation({ targetTenantId: 'runtime-child' }),
      ...replacement,
    });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID,
      '--target-tenant-id', 'runtime-child', '--source', 'customer-owned',
      '--resume', 'source-unknown-abc123',
      '--no-wait', '--format', 'json',
    ], { from: 'user' });

    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      ok: false, error: { code: replacement.sourceMode ? 'RECOVERY_SOURCE_MISMATCH' : 'SOURCE_OPERATION_BINDING_MISMATCH' },
    });
    expect(process.exitCode).toBe(1);
  });

  test('prints the exact child target, source binding, and active URL on resume', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{"schemaVersion":"1"}\n');
    stubManagedOperation({
      ...completeUnifiedOperation({ targetTenantId: 'runtime-child', branch: 'release' }),
      setup: {
        targetTenantId: 'runtime-child', environment: 'preview', repositoryId: 123, installationId: 12345,
        repo: { owner: 'enterprise', name: 'planning-portal' },
        workflowPath: '.github/workflows/eai-app.yml',
        ref: 'refs/heads/release',
        commitSha: 'a'.repeat(40), sourceCommitSha: 'a'.repeat(40),
        configHash: `sha256:${'b'.repeat(64)}`,
      },
    });
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await eaiManagedDeployCommand.parseAsync([
      'planning-portal',
      '--target', 'eai',
      '--tenant-id', TENANT_ID,
      '--target-tenant-id', 'runtime-child',
      '--resume', 'source-unknown-abc123',
      '--wait',
      '--format', 'json',
    ], { from: 'user' });

    const result = JSON.parse(output.mock.calls.map(([value]) => String(value)).join('')) as Record<string, unknown>;
    expect(result).toMatchObject({
      targetTenantId: 'runtime-child',
      classification: 'succeeded',
      activeUrl: 'https://planning.example.com',
      sourceBinding: {
        repository: 'enterprise/planning-portal',
        ref: 'refs/heads/release',
        commitSha: 'a'.repeat(40),
        configHash: `sha256:${'b'.repeat(64)}`,
      },
    });
    expect(String(result.nextAction)).toContain('eai deploy doctor --operation-id source-unknown-abc123');
    expect(process.exitCode).toBe(0);
  });

  test('binds every retry request to the protected original PublicAPI endpoint', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), '{}');
    const originalApi = 'https://test-api.ca.myenterprise.ai/public';
    await saveManagedDeployState(customerRetryState({ publicApiUrl: originalApi }));
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      requests.push(url);
      if (url === `${originalApi}/v4/identity/tenants`) {
        return jsonResponse({ tenants: [{ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'], homeRegion: 'au' }] });
      }
      if (url === `${originalApi}/v4/platform/tenants/${TENANT_ID}`
        || url === `${originalApi}/v4/platform/tenants/${TENANT_ID}/management`) {
        return jsonResponse({ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'], homeRegion: 'au' });
      }
      if (url.includes('/managed-deployments/operations/source-unknown-abc123')) {
        return jsonResponse(completeUnifiedOperation());
      }
      return jsonResponse({ message: `Unexpected ${url}` }, 500);
    });
    vi.stubGlobal('fetch', fetchMock);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await eaiManagedDeployCommand.parseAsync([
      'planning-portal', '--target', 'eai', '--tenant-id', TENANT_ID,
      '--target-tenant-id', TENANT_ID, '--retry', 'source-unknown-abc123',
      '--no-wait', '--format', 'json',
    ], { from: 'user' });

    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every(url => url.startsWith(`${originalApi}/`))).toBe(true);
    expect(requests.every(url => !url.startsWith(`${API_BASE}/`))).toBe(true);
    await expect(readFile(join(projectRoot, '.env.local'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      operationId: 'source-unknown-abc123', classification: 'succeeded',
    });
    expect(process.exitCode).toBe(0);
  });

  test('writes owner-only doctor evidence bound to one exact active managed operation', async () => {
    await writeFile(join(projectRoot, 'eai.runtime.json'), JSON.stringify({
      schemaVersion: 1,
      capabilities: { authjsEntraSignIn: true, publicApiBffAccess: true, tenantWorkflowConfiguration: true },
      environment: {
        required: ['BASE_URL_PUBLIC_API', 'TENANT_KEYS', 'ENTRA_CLIENT_ID', 'AUTH_URL'],
        tenantKeyPattern: { keysEnv: 'TENANT_KEYS', tenantIdEnv: 'TENANT_{KEY}_ID', workflowIdEnv: 'WORKFLOW_{KEY}_ID' },
      },
      secrets: { required: ['AUTH_SECRET', 'ENTRA_CLIENT_SECRET', 'EAI_READINESS_PROBE_TOKEN'], optional: [] },
      auth: { callbackPath: '/api/auth/callback/microsoft-entra-id' },
      endpoints: {
        health: '/health', authProviders: '/api/auth/providers', runtimeConfig: '/api/eai/config', bffBasePath: '/api/eai', public: [],
        smokeTests: [
          { name: 'health', method: 'GET', path: '/health', expectedStatus: 200, category: 'app_not_running' },
          { name: 'auth-providers', method: 'GET', path: '/api/auth/providers', expectedStatus: 200, category: 'authjs_config' },
          { name: 'runtime-config', method: 'GET', path: '/api/eai/config', expectedStatus: 200, category: 'tenant_workflow_config' },
          { name: 'readiness', method: 'GET', path: '/api/eai/readiness', expectedStatus: 200, category: 'app_code_runtime_error', headers: { authorization: 'Bearer ${EAI_READINESS_PROBE_TOKEN}' }, requiresSecret: 'EAI_READINESS_PROBE_TOKEN' },
        ],
      },
    }, null, 2), { mode: 0o644 });
    await writeFile(join(projectRoot, '.env.example'), 'TENANT_KEYS=template\nTENANT_TEMPLATE_ID=<tenant-id>\nWORKFLOW_TEMPLATE_ID=<workflow-id>\n', { mode: 0o644 });
    process.env.EAI_READINESS_PROBE_TOKEN = 'doctor-secret-value';
    let replacementRoot = '';
    let displacedRoot = '';
    let replaceRootOnOperationRead = false;
    let replaceRootOnProbe = false;
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      if (url === `${API_BASE}/v4/identity/tenants`) return jsonResponse({ tenants: [{ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] }] });
      if (url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}` || url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}/management`) return jsonResponse({ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] });
      if (url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}/apps/planning-portal/managed-deployments/operations/source-unknown-abc123?targetTenantId=runtime-child`) {
        if (replaceRootOnOperationRead) {
          replaceRootOnOperationRead = false;
          await rename(projectRoot, displacedRoot);
          await rename(replacementRoot, projectRoot);
        }
        return jsonResponse({
          ...completeUnifiedOperation({ targetTenantId: 'runtime-child' }),
          setup: { targetTenantId: 'runtime-child', environment: 'preview', repositoryId: 123, installationId: 12345, repo: { owner: 'enterprise', name: 'planning-portal' }, workflowPath: '.github/workflows/eai-app.yml', ref: 'refs/heads/main', commitSha: 'a'.repeat(40), sourceCommitSha: 'a'.repeat(40), configHash: `sha256:${'b'.repeat(64)}` },
        });
      }
      if (replaceRootOnProbe && url.endsWith('/health')) {
        replaceRootOnProbe = false;
        await rename(projectRoot, displacedRoot);
        await rename(replacementRoot, projectRoot);
      }
      expect(init?.redirect).toBe('error');
      if (url.endsWith('/api/eai/readiness')) expect(new Headers(init?.headers).get('authorization')).toBe('Bearer doctor-secret-value');
      if (url.endsWith('/api/auth/providers')) return jsonResponse({ entra: { id: 'entra' } });
      if (url.endsWith('/api/eai/config')) return jsonResponse({ tenants: { template: { tenantId: 'runtime-child', workflowId: 'workflow-1' } } });
      return jsonResponse({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await deployCommand.parseAsync([
      'doctor', '--operation-id', 'source-unknown-abc123', '--app-key', 'planning-portal',
      '--tenant-id', TENANT_ID, '--target-tenant-id', 'runtime-child',
      '--evidence-out', '.eai/deploy-doctor.json', '--format', 'json',
    ], { from: 'user' });
    const result = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
    expect(result).toMatchObject({
      schemaVersion: 'eai.managed-deploy-doctor-evidence.v1', status: 'pass', authenticatedReadiness: true,
      operation: { operationId: 'source-unknown-abc123', tenantId: TENANT_ID, targetTenantId: 'runtime-child', configHash: `sha256:${'b'.repeat(64)}` },
      sourceBinding: { repository: 'enterprise/planning-portal', commitSha: 'a'.repeat(40) },
      deployment: { deploymentId: 'dep-1', runtimeIdentity: { clientId: 'runtime-client', principalId: 'runtime-principal' } },
    });
    expect(JSON.stringify(result)).not.toContain('doctor-secret-value');
    const evidencePath = join(projectRoot, '.eai', 'deploy-doctor.json');
    expect(JSON.parse(await readFile(evidencePath, 'utf8'))).toEqual(result);
    expect((await stat(evidencePath)).mode & 0o777).toBe(0o600);
    expect(process.exitCode).toBe(0);

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
      process.exitCode = Number(code);
      return undefined as never;
    }) as typeof process.exit);
    output.mockClear();
    const outsideEvidence = join(env.dir, 'outside-doctor.json');
    await deployCommand.parseAsync([
      'doctor', '--operation-id', 'source-unknown-abc123', '--app-key', 'planning-portal',
      '--tenant-id', TENANT_ID, '--target-tenant-id', 'runtime-child',
      '--evidence-out', outsideEvidence, '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      status: 'fail', error: expect.stringContaining('inside the application root'),
    });
    expect(exitSpy).toHaveBeenCalledWith(1);
    await expect(readFile(outsideEvidence, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    replacementRoot = join(env.dir, 'replacement-project');
    displacedRoot = join(env.dir, 'project-original');
    await mkdir(replacementRoot, { mode: 0o700 });
    replaceRootOnProbe = true;
    output.mockClear(); fetchMock.mockClear();
    await deployCommand.parseAsync([
      'doctor', '--operation-id', 'source-unknown-abc123', '--app-key', 'planning-portal',
      '--tenant-id', TENANT_ID, '--target-tenant-id', 'runtime-child',
      '--evidence-out', '.eai/probe-race-doctor.json', '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({ status: 'fail', error: expect.stringContaining('project root changed') });
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith('/api/eai/readiness'))).toBe(false);
    await rename(projectRoot, replacementRoot);
    await rename(displacedRoot, projectRoot);
    replaceRootOnOperationRead = true;
    output.mockClear();
    await deployCommand.parseAsync([
      'doctor', '--operation-id', 'source-unknown-abc123', '--app-key', 'planning-portal',
      '--tenant-id', TENANT_ID, '--target-tenant-id', 'runtime-child',
      '--evidence-out', '.eai/replaced-root-doctor.json', '--format', 'json',
    ], { from: 'user' });
    expect(JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''))).toMatchObject({
      status: 'fail', error: expect.stringContaining('project root changed'),
    });
    await expect(readFile(join(projectRoot, '.eai', 'replaced-root-doctor.json'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('passes managed deploy doctor on healthy custom CLI app without local readiness secret or workflowId (3815-deploy-doctor-custom-apps:AC-3)', async () => {
    const readinessEnvName = 'EAI_READINESS_PROBE_TOKEN';
    await writeFile(join(projectRoot, 'eai.runtime.json'), JSON.stringify({
      schemaVersion: 1,
      capabilities: { authjsEntraSignIn: true, publicApiBffAccess: true, tenantWorkflowConfiguration: true },
      environment: {
        required: ['BASE_URL_PUBLIC_API', 'TENANT_KEYS', 'ENTRA_CLIENT_ID', 'AUTH_URL'],
        tenantKeyPattern: { keysEnv: 'TENANT_KEYS', tenantIdEnv: 'TENANT_{KEY}_ID', workflowIdEnv: 'WORKFLOW_{KEY}_ID' },
      },
      secrets: { required: ['AUTH_SECRET', 'ENTRA_CLIENT_SECRET', readinessEnvName], optional: [] },
      auth: { callbackPath: '/api/auth/callback/microsoft-entra-id' },
      endpoints: {
        health: '/health', authProviders: '/api/auth/providers', runtimeConfig: '/api/eai/config', bffBasePath: '/api/eai', public: [],
        smokeTests: [
          { name: 'health', method: 'GET', path: '/health', expectedStatus: 200, category: 'app_not_running' },
          { name: 'auth-providers', method: 'GET', path: '/api/auth/providers', expectedStatus: 200, category: 'authjs_config' },
          { name: 'runtime-config', method: 'GET', path: '/api/eai/config', expectedStatus: 200, category: 'tenant_workflow_config' },
          {
            name: 'readiness', method: 'GET', path: '/api/eai/readiness', expectedStatus: 200, category: 'config_missing',
            headers: {
              'x-eai-readiness-probe': 'tenantinfra',
              'x-eai-tenant-id': '${NEXT_PUBLIC_EAI_TENANT_ID}',
              'x-eai-app-key': '${EAI_PRODUCT_SLUG}',
              'x-eai-environment': '${EAI_ENVIRONMENT}',
              'x-eai-config-hash': '${EAI_CONFIG_HASH}',
              'x-eai-deployment-id': '${EAI_DEPLOYMENT_ID}',
              authorization: `Bearer \${${readinessEnvName}}`,
            },
            requiresSecret: readinessEnvName,
          },
        ],
      },
    }, null, 2), { mode: 0o644 });
    await writeFile(join(projectRoot, '.env.example'), 'TENANT_KEYS=template\nTENANT_TEMPLATE_ID=<tenant-id>\nWORKFLOW_TEMPLATE_ID=<workflow-id>\n', { mode: 0o644 });
    await writeFile(join(projectRoot, '.env.local'), 'TENANT_KEYS=planning-portal\nTENANT_PLANNING_PORTAL_ID=runtime-child\nWORKFLOW_PLANNING_PORTAL_ID=\n', { mode: 0o644 });
    delete process.env.EAI_READINESS_PROBE_TOKEN;
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url === `${API_BASE}/v4/identity/tenants`) return jsonResponse({ tenants: [{ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] }] });
      if (url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}` || url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}/management`) return jsonResponse({ id: TENANT_ID, displayName: 'Builder Workspace', slug: 'builder-workspace', isActive: true, roles: ['tenant-admin'] });
      if (url === `${API_BASE}/v4/platform/tenants/${TENANT_ID}/apps/planning-portal/managed-deployments/operations/source-unknown-abc123?targetTenantId=runtime-child`) {
        return jsonResponse({
          ...completeUnifiedOperation({ targetTenantId: 'runtime-child' }),
          setup: { targetTenantId: 'runtime-child', environment: 'preview', repositoryId: 123, installationId: 12345, repo: { owner: 'enterprise', name: 'planning-portal' }, workflowPath: '.github/workflows/eai-app.yml', ref: 'refs/heads/main', commitSha: 'a'.repeat(40), sourceCommitSha: 'a'.repeat(40), configHash: `sha256:${'b'.repeat(64)}` },
        });
      }
      if (url.endsWith('/api/auth/providers')) return jsonResponse({ entra: { id: 'entra' } });
      if (url.endsWith('/api/eai/config')) return jsonResponse({ tenants: { 'planning-portal': { tenantId: 'runtime-child' } } });
      return jsonResponse({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    process.exitCode = 0;

    await deployCommand.parseAsync([
      'doctor', '--operation-id', 'source-unknown-abc123', '--app-key', 'planning-portal',
      '--tenant-id', TENANT_ID, '--target-tenant-id', 'runtime-child',
      '--evidence-out', '.eai/custom-app-doctor.json', '--format', 'json',
    ], { from: 'user' });

    const localEvidence = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
    expect(localEvidence).toMatchObject({
      status: 'pass',
      authenticatedReadiness: false,
      doctor: { status: 'pass', summary: { fail: 0, skip: 1 } },
    });
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith('/api/eai/readiness'))).toBe(false);
    expect(process.exitCode).toBe(0);

    // Operator run with EAI_READINESS_PROBE_TOKEN gets operation metadata headers auto-populated.
    const probeVal = ['operator', 'probe', 'val'].join('-');
    process.env[readinessEnvName] = probeVal;
    let capturedReadinessHeaders: Headers | null = null;
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      if (url.endsWith('/api/eai/readiness')) {
        capturedReadinessHeaders = new Headers(init?.headers);
        return jsonResponse({ ok: true });
      }
      return fetchMock(input);
    }));
    output.mockClear();
    await deployCommand.parseAsync([
      'doctor', '--operation-id', 'source-unknown-abc123', '--app-key', 'planning-portal',
      '--tenant-id', TENANT_ID, '--target-tenant-id', 'runtime-child',
      '--evidence-out', '.eai/operator-app-doctor.json', '--format', 'json',
    ], { from: 'user' });
    const operatorEvidence = JSON.parse(output.mock.calls.map(([value]) => String(value)).join(''));
    expect(operatorEvidence).toMatchObject({ status: 'pass', authenticatedReadiness: true });
    expect(capturedReadinessHeaders?.get('x-eai-tenant-id')).toBe('runtime-child');
    expect(capturedReadinessHeaders?.get('x-eai-app-key')).toBe('planning-portal');
    expect(capturedReadinessHeaders?.get('x-eai-environment')).toBe('preview');
    expect(capturedReadinessHeaders?.get('x-eai-config-hash')).toBe(`sha256:${'b'.repeat(64)}`);
    expect(capturedReadinessHeaders?.get('x-eai-deployment-id')).toBe('dep-1');
    expect(JSON.stringify(operatorEvidence)).not.toContain(probeVal);
  });
});
