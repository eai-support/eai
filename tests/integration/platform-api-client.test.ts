import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'

vi.mock('../../src/lib/auth.js', () => ({
  getAccessToken: vi.fn(async () => '<fixture-access-token>'),
}))

import { INIT_APP_CREATE_REQUEST_TIMEOUT_MS, MANAGED_PUBLIC_REQUEST_TIMEOUT_MS, MANAGED_RUNTIME_SETUP_TIMEOUT_MS, MANAGED_SOURCE_UPLOAD_TIMEOUT_MS, PlatformAPIClient, isChildTenantCreateRequest, isManagedPublicRequestTimeout, parseApiError, readManagedPublicResponseText, withPublicRequestObservation } from '../../src/lib/api.js'
import { getAccessToken } from '../../src/lib/auth.js'
import { pollExactOperation, readExactOperation } from '../../src/commands/eai-managed-deploy-operation.js'
import { readConsistentObjectTypes } from '../../src/lib/object-type-export.js'

describe('app deletion owner and target transport', () => {
  afterEach(() => vi.restoreAllMocks())
  test.each([undefined, 'runtime-child'])('pins the optional target %s without changing the owner header', async targetTenantId => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'))
    const client = new PlatformAPIClient('https://example.test/public', 'parent-owner')
    await client.getAppDeletionPlan('parent-owner', 'owned-app', targetTenantId)
    const body = { confirmationAppKey: 'owned-app', ownershipManifestHash: 'a'.repeat(64),
      environments: ['preview', 'dev', 'test', 'prod'], ...(targetTenantId === undefined ? {} : { targetTenantId }) }
    await client.deleteApp('parent-owner', 'owned-app', body)
    const path = 'https://example.test/public/v4/platform/tenants/parent-owner/apps/owned-app'
    expect(fetchMock.mock.calls).toEqual([
      [path + '/deletion-plan' + (targetTenantId === undefined ? '' : '?targetTenantId=runtime-child'),
        expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ 'X-Tenant-Id': 'parent-owner' }) })],
      [path, expect.objectContaining({ method: 'DELETE', body: JSON.stringify(body),
        headers: expect.objectContaining({ 'X-Tenant-Id': 'parent-owner' }) })],
    ])
  })
})

describe('QA primary scope follows declared client routes', () => {
  const { primaryTransportMatches, observedScopeVerified } = createRequire(import.meta.url)('../../scripts/cli-qa-execution-scope.cjs')
  const tenant = '11111111-1111-4111-8111-111111111111'
  const executionId = '22222222-2222-4222-8222-222222222222'
  const routes: { name: string; command: string; invoke: (client: PlatformAPIClient) => Promise<Response>; refuse?: string[] }[] = [
    { name: 'child creation', command: 'eai workspace create', invoke: client => client.createTenant({ name: 'Owned', slug: 'owned', parent: tenant }) },
    { name: 'root creation', command: 'eai workspace create', invoke: client => client.createTenant({ name: 'Owned', slug: 'owned' }) },
    { name: 'child bootstrap', command: 'eai workspace bootstrap-admin', invoke: client => client.bootstrapChildTenantAdmin(tenant, 'owned-child', { userOid: 'owned-actor', userEmail: 'owned@example.invalid' }) },
    { name: 'parent deletion', command: 'eai workspace delete', invoke: client => client.deleteTenant('owned-child', { parentTenantId: tenant, forceHardPurge: true }) },
    { name: 'direct deletion', command: 'eai workspace delete', invoke: client => client.deleteTenant(tenant) },
    { name: 'storage inventory', command: 'eai workspace storage list', invoke: client => client.getStorageStatus() },
    { name: 'storage readiness', command: 'eai workspace storage verify', invoke: client => client.getStorageDoctor() },
    { name: 'app creation', command: 'eai app create', invoke: client => client.createTenantApp(tenant, { appDisplayName: 'Owned', verticalKey: 'owned-app' }), refuse: ['eai app auth status', 'eai vertical auth status'] },
    { name: 'app inventory', command: 'eai app list', invoke: client => client.listResources('tenant-vertical-enrollment'), refuse: ['eai app auth status', 'eai vertical auth status'] },
    { name: 'app selection', command: 'eai app select', invoke: client => client.listResources('tenant-vertical-enrollment') },
    { name: 'app provisioning start', command: 'eai app provision', invoke: client => client.createAppProvisioningJob('owned-app'), refuse: ['eai app auth status', 'eai vertical auth status'] },
    { name: 'app provisioning observation', command: 'eai app provision', invoke: client => client.getAppProvisioningJob('owned-app', 'owned-operation'), refuse: ['eai app auth status', 'eai vertical auth status'] },
    { name: 'app deletion', command: 'eai app delete', invoke: client => client.deleteApp(tenant, 'owned-app', { confirmationAppKey: 'owned-app', ownershipManifestHash: 'a'.repeat(64), environments: [] }), refuse: ['eai app auth status', 'eai vertical auth status'] },
    { name: 'app authorization status', command: 'eai app auth status', invoke: client => client.getTenantAuthorizedApps(tenant) },
    { name: 'membership inventory', command: 'eai user list', invoke: client => client.listTenantMembers(tenant) },
    { name: 'role definitions', command: 'eai user roles', invoke: client => client.listTenantRoleDefinitions(tenant) },
    { name: 'member invitation', command: 'eai user invite', invoke: client => client.inviteTenantMember(tenant, { email: 'owned@example.invalid', role: 'tenant-viewer' }) },
    { name: 'email role assignment', command: 'eai user role set', invoke: client => client.inviteTenantMember(tenant, { email: 'owned@example.invalid', role: 'tenant-viewer' }) },
    { name: 'member role update', command: 'eai user role set', invoke: client => client.updateTenantMemberRole(tenant, 'owned-member', { role: 'tenant-viewer' }) },
    { name: 'index planning', command: 'eai resources indexes-plan', invoke: client => client.planResourceIndexes(['owned-resource']) },
    { name: 'object type verification', command: 'eai verify', invoke: client => client.getPublishedObjectTypes({ limit: 1 }) },
    { name: 'schema verification', command: 'eai verify', invoke: client => client.getSchema() },
    { name: 'doctor identity read', command: 'eai doctor', invoke: client => client.requestPublicApi('/v4/identity/me') },
    { name: 'Object Type diff inventory', command: 'eai types diff', invoke: client => client.getPublishedObjectTypes() },
    { name: 'Object Type pull inventory', command: 'eai types pull', invoke: client => client.getPublishedObjectTypes() },
    { name: 'Object Type pull schema fallback', command: 'eai types pull', invoke: client => client.getSchema() },
    { name: 'Object Type seed inventory', command: 'eai types seed', invoke: client => client.getPublishedObjectTypes() },
    { name: 'Object Type seed readback', command: 'eai types seed', invoke: client => client.getSchema() },
    { name: 'Object Type seed creation', command: 'eai types seed', invoke: client => client.createObjectType({ name: 'OwnedResource', slug: 'owned-resource' }), refuse: ['eai types diff', 'eai types pull'] },
    { name: 'Object Type seed update', command: 'eai types seed', invoke: client => client.updateObjectType('owned-definition', { slug: 'owned-resource' }), refuse: ['eai types diff', 'eai types pull'] },
    { name: 'chat send', command: 'eai chat send', invoke: client => client.sendChat('owned-workflow', 'chat', 'controlled', 'owned-conversation'), refuse: ['eai chat stream'] },
    { name: 'chat stream', command: 'eai chat stream', invoke: client => client.streamChat('owned-workflow', 'chat', 'controlled', 'owned-conversation'), refuse: ['eai chat send'] },
    { name: 'PublicAPI passive bundle request', command: 'eai provision resourceapi-bundle', invoke: client => client.requestPublicApi(`/v4/platform/tenants/${tenant}/resourceapi/passive-bundle`, { method: 'POST', body: { installId: 'owned-install', apply: true } }) },
    { name: 'workspace storage provisioning', command: 'eai provision storage', invoke: client => client.provisionStorage({ backend: 'all' }) },
    { name: 'PublicAPI passive refresh request', command: 'eai provision resourceapi-refresh', invoke: client => client.requestPublicApi(`/v4/platform/tenants/${tenant}/resourceapi/passive-refresh`, { method: 'POST', body: { installId: 'owned-install' } }) },
    { name: 'storage verification inventory', command: 'eai verify storage', invoke: client => client.getResourceStorageStatus() },
    { name: 'storage verification doctor', command: 'eai verify storage', invoke: client => client.getResourceStorageDoctor() },
  ]
  afterEach(() => vi.restoreAllMocks())
  test.each(routes.flatMap(route => ['https://example.test', 'https://example.test/public'].map(gateway => ({ ...route, gateway }))))(
    'accepts actual $name at $gateway and refuses wrong methods', async ({ command, invoke, refuse, gateway }) => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
      await invoke(new PlatformAPIClient(gateway, tenant))
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, request] = fetchMock.mock.calls[0]
      const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: gateway,
        tenantId: new Headers(request?.headers).get('X-Tenant-Id'), proofKind: 'transport-response',
        method: request?.method || 'GET', path: new URL(String(url)).pathname }
      expect(observed.tenantId).toBe(tenant)
      expect(primaryTransportMatches(command, observed)).toBe(true)
      expect(observedScopeVerified({ command, executionId, scopeTenantId: tenant, publicApiUrl: gateway, transportObservations: [observed] })).toBe(true)
      const invalidMethod = observed.method === 'GET' ? 'DELETE' : 'HEAD'
      expect(primaryTransportMatches(command, { ...observed, method: invalidMethod })).toBe(false)
      for (const candidate of refuse || []) {
        expect(primaryTransportMatches(candidate, observed)).toBe(false)
        expect(observedScopeVerified({ command: candidate, executionId, scopeTenantId: tenant, publicApiUrl: gateway, transportObservations: [observed] })).toBe(false)
      }
      const alias = command.startsWith('eai workspace ') ? command.replace('eai workspace ', 'eai tenant ')
        : command.startsWith('eai app ') ? command.replace('eai app ', 'eai vertical ') : undefined
      if (alias) expect(primaryTransportMatches(alias, observed)).toBe(true)
    })
  test.each([
    { command: 'eai workspace create', method: 'POST', path: `/v4/platform/tenants/${tenant}/children-malicious` },
    { command: 'eai workspace create', method: 'POST', path: `/v4/platform/tenants/${tenant}/children/unexpected` },
    { command: 'eai workspace bootstrap-admin', method: 'POST', path: `/v4/platform/tenants/${tenant}-foreign/children/child/bootstrap-admin` },
    { command: 'eai workspace bootstrap-admin', method: 'POST', path: `/v4/platform/tenants/${tenant}/children/child/bootstrap-admin-malicious` },
    { command: 'eai workspace delete', method: 'POST', path: `/v4/platform/tenants/${tenant}-foreign/delete` },
    { command: 'eai workspace delete', method: 'DELETE', path: `/v4/platform/tenants/${tenant}-foreign` },
    { command: 'eai workspace delete', method: 'DELETE', path: `/v4/platform/tenants/${tenant}/children/child/delete-malicious` },
    { command: 'eai app create', method: 'POST', path: `/v4/platform/tenants/${tenant}/apps-malicious` },
    { command: 'eai app list', method: 'GET', path: `/v4/data/resources/${tenant}/tenant-vertical-enrollment-malicious` },
    { command: 'eai app select', method: 'GET', path: `/v4/data/resources/${tenant}/tenant-vertical-enrollment-malicious/id` },
    { command: 'eai app auth status', method: 'GET', path: `/v4/platform/tenants/${tenant}/authorized-apps-malicious` },
    { command: 'eai app auth status', method: 'GET', path: `/v4/platform/tenants/${tenant}-foreign/authorized-apps` },
    { command: 'eai user list', method: 'GET', path: `/v4/platform/tenants/${tenant}-foreign/users` },
    { command: 'eai user roles', method: 'GET', path: `/v4/platform/tenants/${tenant}-foreign/role-definitions` },
    { command: 'eai user invite', method: 'POST', path: `/v4/platform/users/foreign/invite` },
    { command: 'eai resources indexes-plan', method: 'POST', path: '/v4/data/resources/schema/indexes/plan-malicious' },
    { command: 'eai verify', method: 'GET', path: '/v4/data/resources/object-types-malicious' },
    { command: 'eai verify', method: 'POST', path: '/v4/data/resources/object-types' },
  ])('does not qualify undeclared $command route $path', ({ command, method, path }) => {
    const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: 'https://example.test/public',
      tenantId: tenant, proofKind: 'transport-response', method, path: '/public' + path }
    expect(primaryTransportMatches(command, observed)).toBe(false)
    expect(observedScopeVerified({ command, executionId, scopeTenantId: tenant, publicApiUrl: observed.publicApiUrl,
      transportObservations: [observed] })).toBe(false)
  })
  test.each(['/health', '/v4/identity/me'].flatMap(path =>
    ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].map(method => ({ path, method }))))
    ('doctor refuses $method on the read-only $path transport', ({ path, method }) => {
      const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: 'https://example.test/public',
        tenantId: tenant, proofKind: 'transport-response', method, path: '/public' + path }
      expect(primaryTransportMatches('eai doctor', { ...observed, method: 'GET' })).toBe(true)
      expect(primaryTransportMatches('eai doctor', observed)).toBe(false)
      expect(observedScopeVerified({ command: 'eai doctor', executionId, scopeTenantId: tenant,
        publicApiUrl: observed.publicApiUrl, transportObservations: [observed] })).toBe(false)
    })
})

describe('QA self-provisioning uses actual identity route and header namespace', () => {
  const { primaryTransportMatches, observedScopeVerified } = createRequire(import.meta.url)('../../scripts/cli-qa-execution-scope.cjs')
  const tenant = '11111111-1111-4111-8111-111111111111', executionId = '22222222-2222-4222-8222-222222222222'
  afterEach(() => vi.restoreAllMocks())
  test.each([tenant, 'system', ''].flatMap(namespace => ['https://example.test', 'https://example.test/public'].map(gateway => ({ namespace, gateway }))))(
    'matches actual provisionMe at $gateway with namespace $namespace without borrowing body scope', async ({ namespace, gateway }) => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
      const response = await new PlatformAPIClient(gateway, namespace).provisionMe()
      const [url, request] = fetchMock.mock.calls[0]
      const metadata = withPublicRequestObservation({}, response).request as { tenantId: string | null; publicApiUrl: string; proofKind: string }
      const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, ...metadata,
        method: request?.method || 'GET', path: new URL(String(url)).pathname }
      expect(new Headers(request?.headers).get('X-Tenant-Id')).toBe(namespace === tenant ? tenant : null)
      expect(metadata.tenantId).toBe(namespace === tenant ? tenant : null)
      expect(JSON.parse(String(request?.body))).toEqual({ tenant_id: namespace })
      expect(primaryTransportMatches('eai user provision-me', observed)).toBe(true)
      expect(observedScopeVerified({ command: 'eai user provision-me', executionId, scopeTenantId: tenant,
        publicApiUrl: gateway, transportObservations: [observed] })).toBe(namespace === tenant)
      expect(primaryTransportMatches('eai user provision-me', { ...observed, method: 'GET' })).toBe(false)
    })
  test.each(['https://example.test', 'https://example.test/public'])(
    'another user provisioning SDK route cannot qualify provision-me at %s', async gateway => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
      await new PlatformAPIClient(gateway, tenant).provisionUserToTenant(tenant, 'another-user')
      const [url, request] = fetchMock.mock.calls[0]
      const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: gateway,
        tenantId: new Headers(request?.headers).get('X-Tenant-Id'), proofKind: 'transport-response',
        method: request?.method || 'GET', path: new URL(String(url)).pathname }
      expect(primaryTransportMatches('eai user provision-me', observed)).toBe(false)
      expect(observedScopeVerified({ command: 'eai user provision-me', executionId, scopeTenantId: tenant,
        publicApiUrl: gateway, transportObservations: [observed] })).toBe(false)
    })
})

describe('QA provision and deploy require their declared primary routes', () => {
  const { primaryTransportMatches, observedScopeVerified, requiresProtectedScope } = createRequire(import.meta.url)('../../scripts/cli-qa-execution-scope.cjs')
  const tenant = '11111111-1111-4111-8111-111111111111', executionId = '22222222-2222-4222-8222-222222222222'
  const appKey = 'owned-app', operationId = 'cli-managed-owned', targetTenant = 'owned-runtime'
  const routes: { name: string; commands: string[]; invoke: (client: PlatformAPIClient) => Promise<unknown>; response?: Record<string, unknown> }[] = [
    { name: 'Entra create', commands: ['eai provision entra'], invoke: client => client.provisionEntraApp({ tenantId: tenant, appName: appKey, redirectUris: [] }), response: { client_id: 'owned-client' } },
    { name: 'Entra rotate', commands: ['eai provision entra'], invoke: client => client.rotateEntraAppSecret({ tenantId: tenant, clientId: 'owned-client' }), response: { client_id: 'owned-client', tenant_id: tenant, client_secret: '<fixture-secret>' } },
    { name: 'Entra delete', commands: ['eai provision entra'], invoke: client => client.deprovisionEntraApp({ tenantId: tenant, clientId: 'owned-client' }), response: {
      client_id: 'owned-client', tenant_id: tenant, tenant_deauthorization: { removed: true, already_absent: false },
      app_registration_found: true, app_registration_deleted: true, app_registration_already_absent: false, app_registration_absence_verified: true,
    } },
    { name: 'managed source preparation', commands: ['eai deploy app'], invoke: client => client.prepareCliManagedSource(tenant, appKey, {
      schemaVersion: 'eai.cli_managed_source_preparation.v1', templateCommitSha: 'a'.repeat(40), bundleSha256: 'sha256:' + 'b'.repeat(64),
      configHash: 'sha256:' + 'c'.repeat(64), fileCount: 2, totalBytes: 120, githubLinkSessionId: 'owned-link',
      targetTenantId: targetTenant, environment: 'preview', idempotencyKey: executionId,
    }) },
    // Shared prerequisite reads do not prove the Portal handoff or external doctor probes.
    { name: 'exact managed source read', commands: ['eai deploy app'], invoke: client => client.getCliManagedSourceOperation(tenant, appKey, operationId, targetTenant, 'preview') },
    { name: 'managed deploy workflow failure recovery', commands: ['eai deploy app'], invoke: client => client.recoverCliManagedDeploymentWorkflowFailure(tenant, appKey, operationId, {
      schemaVersion: 'eai.cli_managed_deployment_workflow_failure_request.v1', targetTenantId: targetTenant, environment: 'preview', githubLinkSessionId: 'owned-link',
    }) },
    { name: 'exact deployment read', commands: ['eai deploy app'], invoke: client => client.getManagedDeploymentOperation(tenant, appKey, operationId, targetTenant) },
    { name: 'customer source registration', commands: ['eai deploy app'], invoke: client => client.registerSourceUnknownApp(tenant, appKey, { repoOwner: 'controlled', repoName: 'owned', adoptionMode: 'connect-existing' }) },
    { name: 'customer workflow setup', commands: ['eai deploy app'], invoke: client => client.setupSourceUnknownWorkflow(tenant, appKey, { environment: 'preview', targetTenantId: targetTenant }) },
    { name: 'customer runtime bootstrap', commands: ['eai deploy app'], invoke: client => client.bootstrapSourceUnknownRuntime(tenant, appKey, 'preview', 'source-unknown-owned', targetTenant) },
    { name: 'customer retry handoff', commands: ['eai deploy app'], invoke: client => client.requestSourceUnknownDeployment(tenant, appKey, { operationId: 'source-unknown-owned', targetTenantId: targetTenant }) },
    { name: 'tenant github connection list', commands: ['eai deploy github connect'], invoke: client => client.listResources('github-connection', { limit: 100 }) },
    { name: 'tenant github connection create', commands: ['eai deploy github connect'], invoke: client => client.createResource('github-connection', { tenantId: tenant, targetCompanyTenantId: tenant, installationId: '12345', accountLogin: 'acme', status: 'connected' }) },
    { name: 'tenant github connection update', commands: ['eai deploy github connect'], invoke: client => client.updateResource('github-connection', 'conn-1', { tenantId: tenant, targetCompanyTenantId: tenant, installationId: '12345', accountLogin: 'acme', status: 'connected' }, 1) },
  ]
  const candidates = ['eai provision entra', 'eai provision unknown-action', 'eai deploy app', 'eai deploy github connect', 'eai deploy doctor',
    'eai deploy source move', 'eai deploy source unknown-action', 'eai deploy unknown-action', 'eai deploy trigger', 'eai deploy status',
    'eai deploy setup', 'eai deploy env', 'eai deploy source validate']
  const gateways = ['https://dev-api.au.myenterprise.ai/public', 'https://test-api.au.myenterprise.ai/public']
  afterEach(() => vi.restoreAllMocks())
  test.each(routes.flatMap(route => gateways.map(gateway => ({ ...route, gateway }))))(
    '$name binds the actual SDK method and path at $gateway', async ({ commands, invoke, response, gateway }) => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(response || {})))
      await invoke(new PlatformAPIClient(gateway, tenant))
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, request] = fetchMock.mock.calls[0]
      const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: gateway,
        tenantId: new Headers(request?.headers).get('X-Tenant-Id'), proofKind: 'transport-response', method: request?.method || 'GET', path: new URL(String(url)).pathname }
      expect(observed.tenantId).toBe(tenant)
      for (const command of commands) {
        expect(primaryTransportMatches(command, observed)).toBe(true)
        expect(observedScopeVerified({ command, executionId, scopeTenantId: tenant, publicApiUrl: gateway, transportObservations: [observed] })).toBe(true)
        expect(primaryTransportMatches(command, { ...observed, method: 'HEAD' })).toBe(false)
      }
      for (const command of candidates) {
        const expected = commands.includes(command)
        expect(primaryTransportMatches(command, observed), `${command} cannot borrow ${request?.method} ${observed.path}`).toBe(expected)
        expect(observedScopeVerified({ command, executionId, scopeTenantId: tenant, publicApiUrl: gateway, transportObservations: [observed] })).toBe(expected)
      }
    })
  test.each([
    { name: 'app enrollment', invoke: (client: PlatformAPIClient) => client.createTenantApp(tenant, { appDisplayName: 'Owned', verticalKey: appKey }) },
    { name: 'actor link creation', invoke: (client: PlatformAPIClient) => client.createCliManagedGithubLinkSession(tenant, appKey, { schemaVersion: 'eai.cli_managed_github_link.v1', targetTenantId: targetTenant, environment: 'preview', idempotencyKey: executionId }) },
    { name: 'actor link read', invoke: (client: PlatformAPIClient) => client.getCliManagedGithubLinkSession(tenant, appKey, 'owned-link', targetTenant, 'preview') },
    { name: 'latest deployment pointer', invoke: (client: PlatformAPIClient) => client.getLatestSourceUnknownDeployment(tenant, appKey) },
    { name: 'schema inventory', invoke: (client: PlatformAPIClient) => client.getSchema() },
  ])('$name cannot substitute for a primary provision or deploy call', async ({ invoke }) => {
    const gateway = gateways[0], fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
    await invoke(new PlatformAPIClient(gateway, tenant))
    const [url, request] = fetchMock.mock.calls[0]
    const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: gateway,
      tenantId: new Headers(request?.headers).get('X-Tenant-Id'), proofKind: 'transport-response', method: request?.method || 'GET', path: new URL(String(url)).pathname }
    for (const command of candidates) {
      expect(primaryTransportMatches(command, observed)).toBe(false)
      expect(observedScopeVerified({ command, executionId, scopeTenantId: tenant, publicApiUrl: gateway, transportObservations: [observed] })).toBe(false)
    }
  })
  test.each([
    { command: 'eai provision entra', method: 'POST', path: '/v4/platform/provisioning/another-capability' },
    { command: 'eai provision entra', method: 'GET', path: '/v4/platform/provisioning/entra-apps' },
    { command: 'eai provision entra', method: 'DELETE', path: '/v4/platform/provisioning/entra-apps' },
    { command: 'eai provision entra', method: 'POST', path: '/v4/platform/provisioning/entra-apps/owned-client' },
    { command: 'eai provision entra', method: 'POST', path: '/v4/platform/provisioning/entra-apps/owned-client/rotate-secret/extra' },
    { command: 'eai provision entra', method: 'DELETE', path: '/v4/platform/provisioning/entra-apps/owned-client/rotate-secret' },
    { command: 'eai deploy app', method: 'POST', path: `/v4/platform/tenants/${tenant}/apps/${appKey}/source-unknown/another-capability` },
    { command: 'eai deploy app', method: 'GET', path: `/v4/platform/tenants/${tenant}/apps/${appKey}/managed-deployments/operations/${operationId}/extra` },
    { command: 'eai deploy source move', method: 'GET', path: `/v4/platform/tenants/${tenant}/apps/${appKey}/cli-managed-source/operations/${operationId}/extra` },
    { command: 'eai deploy doctor', method: 'GET', path: `/v4/platform/tenants/${tenant}-foreign/apps/${appKey}/managed-deployments/operations/${operationId}` },
  ])('rejects undeclared $command $method $path', ({ command, method, path }) => {
    const gateway = gateways[0], observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: gateway,
      tenantId: tenant, proofKind: 'transport-response', method, path: '/public' + path }
    expect(primaryTransportMatches(command, observed)).toBe(false)
    expect(observedScopeVerified({ command, executionId, scopeTenantId: tenant, publicApiUrl: gateway, transportObservations: [observed] })).toBe(false)
  })
  test.each([
    { command: 'eai deploy source move', invoke: (client: PlatformAPIClient) => client.getCliManagedSourceOperation(tenant, appKey, operationId, targetTenant, 'preview') },
    { command: 'eai deploy doctor', invoke: (client: PlatformAPIClient) => client.getManagedDeploymentOperation(tenant, appKey, operationId, targetTenant) },
  ])('$command cannot qualify external work from its actual prerequisite SDK read', async ({ command, invoke }) => {
    const gateway = gateways[0], fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
    await invoke(new PlatformAPIClient(gateway, tenant))
    const [url, request] = fetchMock.mock.calls[0]
    const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: gateway,
      tenantId: new Headers(request?.headers).get('X-Tenant-Id'), proofKind: 'transport-response', method: request?.method || 'GET', path: new URL(String(url)).pathname }
    expect(observed.tenantId).toBe(tenant)
    expect(primaryTransportMatches(command, observed)).toBe(false)
    expect(observedScopeVerified({ command, executionId, scopeTenantId: tenant, publicApiUrl: gateway, transportObservations: [observed] })).toBe(false)
  })
  test.each(['system', ''])('Entra body scope cannot replace the actual %s client namespace', async clientTenant => {
    const gateway = gateways[0], fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ client_id: 'owned-client' })))
    await new PlatformAPIClient(gateway, clientTenant).provisionEntraApp({ tenantId: tenant, appName: appKey, redirectUris: [] })
    const [url, request] = fetchMock.mock.calls[0]
    const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: gateway,
      tenantId: new Headers(request?.headers).get('X-Tenant-Id'), proofKind: 'transport-response', method: request?.method || 'GET', path: new URL(String(url)).pathname }
    expect(observed.tenantId).toBeNull()
    expect(observedScopeVerified({ command: 'eai provision entra', executionId, scopeTenantId: tenant, publicApiUrl: gateway, transportObservations: [observed] })).toBe(false)
  })
  test.each(['eai deploy setup', 'eai deploy env', 'eai deploy source validate'])('preserves offline scope exemption for %s', command => {
    expect(requiresProtectedScope(command)).toBe(false)
  })
})

describe('QA app source actions require their declared primary routes', () => {
  const { primaryTransportMatches, observedScopeVerified } = createRequire(import.meta.url)('../../scripts/cli-qa-execution-scope.cjs')
  const tenant = '11111111-1111-4111-8111-111111111111', executionId = '22222222-2222-4222-8222-222222222222'
  const routes: { action: string; invoke: (client: PlatformAPIClient) => Promise<Response>; equivalent?: string[] }[] = [
    { action: 'connect-existing', invoke: client => client.registerSourceUnknownApp(tenant, 'owned-app', { repoOwner: 'controlled', repoName: 'owned', adoptionMode: 'connect-existing' }), equivalent: ['adopt-observed'] },
    { action: 'adopt-observed', invoke: client => client.registerSourceUnknownApp(tenant, 'owned-app', { repoOwner: 'controlled', repoName: 'owned', adoptionMode: 'adopted-observed' }), equivalent: ['connect-existing'] },
    { action: 'workflow-setup', invoke: client => client.setupSourceUnknownWorkflow(tenant, 'owned-app', { environment: 'dev' }) },
    { action: 'workflow-evidence', invoke: client => client.submitSourceUnknownWorkflowEvidence(tenant, 'owned-app', {
      operationId: 'source-unknown-owned', nonce: 'controlled-nonce', workflowPath: '.github/workflows/eai-app.yml', workflowBlobSha: 'a'.repeat(40),
      collectorDigest: 'sha256:' + 'b'.repeat(64), ref: 'refs/heads/main', commitSha: 'a'.repeat(40), configHash: 'b'.repeat(64),
      artifactDigest: 'sha256:' + 'b'.repeat(64), imageArtifact: { id: 1, name: 'eai-generated-app-image', archiveDigest: 'sha256:' + 'b'.repeat(64) },
      imageDigest: 'sha256:' + 'b'.repeat(64), schemaProvenance: { templateVersion: 'controlled', baseTemplateSha: 'a'.repeat(40), schemaDigest: 'sha256:' + 'b'.repeat(64), validatorDigest: 'sha256:' + 'b'.repeat(64) },
      workflowRun: { id: 1, attempt: 1 }, validationSummary: { status: 'passed' },
    }, 'controlled-oidc-token') },
    { action: 'deploy-source-unknown', invoke: client => client.requestSourceUnknownDeployment(tenant, 'owned-app', { operationId: 'source-unknown-owned' }) },
    { action: 'deploy-source-unknown-status', invoke: client => client.getLatestSourceUnknownDeployment(tenant, 'owned-app') },
  ]
  const candidates = [...routes.map(row => row.action), 'create', 'delete', 'provision', 'auth status', 'unknown-action']
  afterEach(() => vi.restoreAllMocks())
  test.each(routes.flatMap(route => ['https://dev-api.au.myenterprise.ai/public', 'https://test-api.au.myenterprise.ai/public'].map(gateway => ({ ...route, gateway }))))(
    '$action uses its actual SDK primary route at $gateway', async ({ action, invoke, equivalent, gateway }) => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
      const client = new PlatformAPIClient(gateway, tenant)
      await invoke(client)
      const [url, request] = fetchMock.mock.calls[0]
      const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: gateway,
        tenantId: new Headers(request?.headers).get('X-Tenant-Id'), proofKind: 'transport-response', method: request?.method || 'GET', path: new URL(String(url)).pathname }
      expect(fetchMock).toHaveBeenCalledTimes(1)
      for (const candidate of candidates) for (const group of ['app', 'vertical']) {
        const expected = candidate === action || equivalent?.includes(candidate) === true, command = `eai ${group} ${candidate}`
        expect(primaryTransportMatches(command, observed), `${command} cannot borrow ${action}`).toBe(expected)
        expect(observedScopeVerified({ command, executionId, scopeTenantId: tenant, publicApiUrl: gateway, transportObservations: [observed] })).toBe(expected)
      }
      const command = 'eai app ' + action
      expect(primaryTransportMatches(command, { ...observed, method: observed.method === 'GET' ? 'POST' : 'GET' })).toBe(false)
      fetchMock.mockClear(); await client.listResources('tenant-vertical-enrollment')
      const [readUrl, readRequest] = fetchMock.mock.calls[0]
      const auxiliary = { ...observed, method: readRequest?.method || 'GET', path: new URL(String(readUrl)).pathname }
      expect(primaryTransportMatches(command, auxiliary)).toBe(false)
      expect(observedScopeVerified({ command, executionId, scopeTenantId: tenant, publicApiUrl: gateway, transportObservations: [auxiliary] })).toBe(false)
    })
})

describe('QA resource operations require their actual route shape', () => {
  const { primaryTransportMatches, observedScopeVerified, observationValid } = createRequire(import.meta.url)('../../scripts/cli-qa-execution-scope.cjs')
  const tenant = '11111111-1111-4111-8111-111111111111'
  const executionId = '22222222-2222-4222-8222-222222222222'
  const routes: { command: string; invoke: (client: PlatformAPIClient, type: string, file: string) => Promise<Response>;
    equivalent?: string[] }[] = [
    { command: 'eai resources list', invoke: (client, type) => client.listResources(type) },
    { command: 'eai resources get', invoke: (client, type) => client.getResource(type, 'owned-id') },
    { command: 'eai resources history', invoke: (client, type) => client.getResourceHistory(type, 'owned-id') },
    { command: 'eai resources create', invoke: (client, type) => client.createResource(type, { value: 0 }) },
    { command: 'eai resources update', invoke: (client, type) => client.updateResource(type, 'owned-id', { value: 0 }, 1) },
    { command: 'eai resources delete', invoke: (client, type) => client.deleteResource(type, 'owned-id') },
    { command: 'eai resources batch-create', invoke: (client, type) => client.batchCreateResources(type, [{ data: { value: 0 } }]) },
    { command: 'eai resources batch-import', invoke: (client, type) => client.batchImportResources(type, [{ data: { value: 0 } }], { projectionMode: 'deferred' }) },
    { command: 'eai resources batch-update', invoke: (client, type) => client.batchUpdateResources(type, [{ id: 'owned-id', data: { value: 0 }, version: 1 }]) },
    { command: 'eai resources batch-delete', invoke: (client, type) => client.batchDeleteResources(type, ['owned-id']) },
    { command: 'eai resources aggregate', invoke: (client, type) => client.aggregateResources(type, { groupBy: ['value'], metrics: { count: { operation: 'count' } } }) },
    { command: 'eai resources query', invoke: (client, type) => client.queryResources({ object_types: [type], limit: 1 }) },
    { command: 'eai resources search', invoke: (client, type) => client.searchResources({ query: 'owned', objectTypes: [type] }) },
    { command: 'eai resources storage status', invoke: client => client.getResourceStorageStatus() },
    { command: 'eai resources storage doctor', invoke: client => client.getResourceStorageDoctor(), equivalent: ['eai resources doctor'] },
    { command: 'eai resources doctor', invoke: client => client.getStorageDoctor(), equivalent: ['eai resources storage doctor'] },
    { command: 'eai resources performance-status', invoke: client => client.getResourceStorageSchemaStatus() },
    { command: 'eai resources sync-schema', invoke: client => client.syncStorageSchema({ objectTypes: ['owned-resource'] }) },
    { command: 'eai resources schema', invoke: client => client.getSchema() },
    { command: 'eai resources indexes-plan', invoke: client => client.planResourceIndexes(['owned-resource']) },
    { command: 'eai resources cache-refresh', invoke: client => client.refreshResourceCache(['owned-resource'], 'Controlled scope') },
    { command: 'eai resources file upload', invoke: (client, type, file) => client.uploadResourceFile(type, 'owned-id', 'document', file) },
    { command: 'eai resources file get', invoke: (client, type) => client.downloadResourceFile(type, 'owned-id', 'document') },
    { command: 'eai resources file delete', invoke: (client, type) => client.deleteResourceFile(type, 'owned-id', 'document') },
  ]
  const candidates = [...routes.map(route => route.command), 'eai resources indexes-apply', 'eai resources unsupported-action']
  afterEach(() => vi.restoreAllMocks())
  test.each(routes.flatMap(route => ['https://example.test', 'https://example.test/public'].flatMap(gateway =>
    ['owned-resource', 'OwnedResource'].map(type => ({ ...route, gateway, type })))))
    ('$command uses its declared operation with $type at $gateway', async ({ command, invoke, equivalent, gateway, type }) => {
      const home = await mkdtemp(join(tmpdir(), 'eai-resource-route-contract-'))
      try {
        const file = join(home, 'owned.txt'); await writeFile(file, 'controlled')
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
        const response = await invoke(new PlatformAPIClient(gateway, tenant), type, file)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const [url, request] = fetchMock.mock.calls[0]
        const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: gateway,
          tenantId: new Headers(request?.headers).get('X-Tenant-Id'), proofKind: 'transport-response',
          method: request?.method || 'GET', path: new URL(String(url)).pathname }
        expect(observed.tenantId).toBe(tenant)
        for (const candidate of candidates) {
          const expected = candidate === command || equivalent?.includes(candidate) === true
          expect(primaryTransportMatches(candidate, observed), `${candidate} cannot borrow ${command} evidence`).toBe(expected)
          expect(observedScopeVerified({ command: candidate, executionId, scopeTenantId: tenant, publicApiUrl: gateway,
            transportObservations: [observed] })).toBe(expected)
        }
        if (command === 'eai resources batch-import') {
          expect(observed.path.endsWith('/owned-resource/batch/import')).toBe(true)
          expect(JSON.parse(String(request?.body))).toEqual({ items: [{ data: { value: 0 } }], projectionMode: 'deferred' })
        }
        const wrongMethod = observed.method === 'GET' ? 'PATCH' : 'HEAD'
        expect(primaryTransportMatches(command, { ...observed, method: wrongMethod })).toBe(false)
        if (['create', 'batch-create', 'batch-import', 'delete', 'batch-delete'].includes(command.split(' ')[2])) {
          const metadata = withPublicRequestObservation({}, response).request as Record<string, unknown>
          const responseScope = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, ...metadata, source: 'resource-json' }
          expect(metadata).toEqual({ publicApiUrl: gateway, tenantId: tenant, proofKind: 'transport-response' })
          expect(observationValid(responseScope, executionId)).toBe(true)
          // Exact response scope is supplementary; it cannot replace this request's route receipt.
          expect(primaryTransportMatches(command, responseScope)).toBe(false)
          const entry = { command, executionId, scopeTenantId: tenant, publicApiUrl: gateway }
          expect(observedScopeVerified({ ...entry, transportObservations: [responseScope] })).toBe(false)
          expect(observedScopeVerified({ ...entry, transportObservations: [observed, responseScope] })).toBe(true)
          for (const refused of [
            { ...observed, method: wrongMethod },
            { ...observed, method: 'GET', path: new URL(gateway).pathname.replace(/\/$/, '') + `/v4/data/resources/${tenant}/project` },
            { ...observed, executionId: '33333333-3333-4333-8333-333333333333' },
          ]) expect(observedScopeVerified({ ...entry, transportObservations: [refused, responseScope] })).toBe(false)
        }
      } finally { await rm(home, { recursive: true, force: true }) }
    })
  test('actual SDK stream output cannot qualify the CLI single-resource get or list command', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
    await new PlatformAPIClient('https://example.test/public', tenant).streamResources('owned-resource')
    const [url, request] = fetchMock.mock.calls[0]
    const observed = { publicApiUrl: 'https://example.test/public', tenantId: tenant, method: request?.method || 'GET', path: new URL(String(url)).pathname }
    expect(primaryTransportMatches('eai resources get', observed)).toBe(false)
    expect(primaryTransportMatches('eai resources list', observed)).toBe(false)
  })
  test.each([
    ['create', 'POST', '/owned-resource/batch/delete'],
    ['create', 'POST', '/query'], ['create', 'POST', '/search'],
    ['create', 'POST', '/storage/provision'], ['create', 'POST', '/operations/repair'],
    ['create', 'POST', '/metering'], ['create', 'POST', '/%71uery'],
    ['list', 'GET', '/storage'], ['list', 'GET', '/metering'],
    ['get', 'GET', '/owned-resource/owned-id/files/document'],
    ['get', 'GET', '/owned-resource/%73tream'],
    ['history', 'GET', '/owned-resource/owned-id'],
    ['history', 'POST', '/owned-resource/owned-id/history'],
    ['history', 'GET', '/owned-resource/owned-id/files/document'],
    ['update', 'PATCH', '/owned-resource/owned-id'],
    ['delete', 'DELETE', '/owned-resource/batch/delete'],
    ['batch-delete', 'DELETE', '/owned-resource/batch/delete'],
    ['batch-import', 'POST', '/owned-resource/batch/create'],
    ['batch-update', 'PUT', '/owned-resource/batch/update'],
    ['aggregate', 'POST', '/owned-resource/owned-id/actions/aggregate'],
    ['query', 'POST', '/owned-resource'], ['search', 'GET', '/search'],
    ['storage status', 'GET', '/storage/doctor'],
    ['file get', 'GET', '/owned-resource/owned-id/files/document/sas'],
    ['file delete', 'DELETE', '/owned-resource/owned-id'],
    ['create', 'POST', '/owned-resource/'], ['create', 'POST', '//owned-resource'],
    ['get', 'GET', '/owned-resource/'], ['get', 'GET', '/owned-resource/owned%2fid'],
    ['get', 'GET', '/owned-resource/owned%5cid'],
    ['get', 'GET', '/owned-resource/%'],
  ])('refuses mismatched resources %s %s route %s', (action, method, suffix) => {
    const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: 'https://example.test/public',
      tenantId: tenant, proofKind: 'transport-response', method, path: `/public/v4/data/resources/${tenant}${suffix}` }
    const command = 'eai resources ' + action
    expect(primaryTransportMatches(command, observed)).toBe(false)
    expect(observedScopeVerified({ command, executionId, scopeTenantId: tenant, publicApiUrl: observed.publicApiUrl,
      transportObservations: [observed] })).toBe(false)
  })
})

describe('QA classifier document and workflow actions require their actual primary routes', () => {
  const { primaryTransportMatches, observedScopeVerified, requiresProtectedScope } = createRequire(import.meta.url)('../../scripts/cli-qa-execution-scope.cjs')
  const tenant = '11111111-1111-4111-8111-111111111111'
  const executionId = '22222222-2222-4222-8222-222222222222'
  const classifier = '/v4/data/documents/content-understanding/classifiers/owned-classifier'
  const cu = '/v4/data/documents/content-understanding'
  const workflowTypes = ['shared-workflow-config', 'vertical-product-config', 'shared-ai-profile', 'shared-chatbot-config']
  const routes: { name: string; command: string; invoke: (client: PlatformAPIClient, file: string) => Promise<unknown>;
    equivalent?: string[]; processingMode?: string }[] = [
    { name: 'classifier inventory', command: 'eai classifier list', invoke: client => client.listResources('shared-document-classifier') },
    { name: 'classifier draft create', command: 'eai classifier save', invoke: client => client.createResource('shared-document-classifier', { classifierKey: 'owned-classifier' }) },
    { name: 'classifier draft update', command: 'eai classifier save', invoke: client => client.updateResource('shared-document-classifier', 'owned-draft', { classifierKey: 'owned-classifier' }, 1) },
    ...['publish', 'target', 'disable', 'enable'].map(action => ({ name: 'classifier ' + action, command: 'eai classifier ' + action,
      invoke: (client: PlatformAPIClient) => client.requestPublicApi(classifier + '/' + (action === 'target' ? 'targets' : action), { method: 'POST', body: { tenantId: tenant } }) })),
    { name: 'classifier delete', command: 'eai classifier delete', invoke: client => client.requestPublicApi(classifier, { method: 'DELETE', body: { tenantId: tenant, expectedVersion: 1, confirmation: 'owned-classifier' } }) },
    { name: 'document upload', command: 'eai docs upload', invoke: (client, file) => client.uploadDocument(file, { verticalKey: 'owned-app', workflowKey: 'owned-workflow' }), equivalent: ['eai docs classify'], processingMode: 'full' },
    { name: 'document classify', command: 'eai docs classify', invoke: (client, file) => client.classifyDocument(file, { verticalKey: 'owned-app', workflowKey: 'owned-workflow' }), equivalent: ['eai docs upload'], processingMode: 'classification' },
    { name: 'document index', command: 'eai docs index', invoke: client => client.indexDocument('owned-document') },
    // These inherited CU/read routes use the existing SDK dispatcher here;
    // their specialized SDK/command routines are owned by the stacked CU tests.
    { name: 'document job read', command: 'eai docs job', invoke: client => client.requestPublicApi('/v4/data/documents/jobs/owned-job', { method: 'GET' }) },
    { name: 'document record read', command: 'eai docs get', invoke: client => client.requestPublicApi('/v4/data/documents/records/owned-document', { method: 'GET', params: { storage_target: 'resourceapi' } }) },
    { name: 'typed CU capabilities', command: 'eai content-understanding capabilities', invoke: client => client.requestPublicApi(cu + '/capabilities', { method: 'GET', params: { tenant_id: tenant } }) },
    { name: 'typed CU plan', command: 'eai content-understanding plan', invoke: client => client.requestPublicApi(cu + '/configurations/plan', { method: 'POST', body: { tenantId: tenant, manifest: {} } }) },
    { name: 'typed CU apply', command: 'eai content-understanding apply', invoke: client => client.requestPublicApi(cu + '/configurations/apply', { method: 'POST', body: { tenantId: tenant, manifest: {} } }) },
    { name: 'typed CU status', command: 'eai content-understanding status', invoke: client => client.requestPublicApi(cu + '/configurations/operations/22222222-2222-4222-8222-222222222223', { method: 'GET', params: { tenant_id: tenant } }) },
    { name: 'workflow readiness', command: 'eai workflow readiness', invoke: client => client.getBuilderReadiness() },
    { name: 'workflow status', command: 'eai workflow status', invoke: client => client.getRuntimeWorkflowStatus('owned-workflow') },
    { name: 'workflow request', command: 'eai workflow request', invoke: client => client.requestRuntimeWorkflow({ workflowKey: 'owned-workflow', reason: 'Controlled route check' }) },
    ...workflowTypes.flatMap(type => [
      { name: 'workflow ' + type + ' create', command: 'eai workflow provision', invoke: (client: PlatformAPIClient) => client.createResource(type, { workflowKey: 'owned-workflow' }) },
      { name: 'workflow ' + type + ' update', command: 'eai workflow provision', invoke: (client: PlatformAPIClient) => client.updateResource(type, 'owned-config', { workflowKey: 'owned-workflow' }, 1) },
    ]),
  ]
  const candidates = [...new Set(routes.map(route => route.command))]
  afterEach(() => vi.restoreAllMocks())
  test.each(routes.flatMap(route => ['https://example.test', 'https://example.test/public'].map(gateway => ({ ...route, gateway }))))
    ('$name binds its actual SDK primary route at $gateway', async ({ command, invoke, equivalent, processingMode, gateway }) => {
      const directory = await mkdtemp(join(tmpdir(), 'eai-primary-action-'))
      try {
        const file = join(directory, 'owned.txt'); await writeFile(file, 'controlled document')
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
        await invoke(new PlatformAPIClient(gateway, tenant), file)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        const [url, request] = fetchMock.mock.calls[0]
        const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: gateway,
          tenantId: new Headers(request?.headers).get('X-Tenant-Id'), proofKind: 'transport-response',
          method: request?.method || 'GET', path: new URL(String(url)).pathname }
        expect(observed.tenantId).toBe(tenant)
        for (const candidate of candidates) {
          const expected = candidate === command || equivalent?.includes(candidate) === true
          expect(primaryTransportMatches(candidate, observed), `${candidate} cannot borrow ${command} evidence`).toBe(expected)
          expect(observedScopeVerified({ command: candidate, executionId, scopeTenantId: tenant, publicApiUrl: gateway,
            transportObservations: [observed] })).toBe(expected)
        }
        expect(primaryTransportMatches(command, { ...observed, method: 'HEAD' })).toBe(false)
        if (processingMode) {
          expect(request?.body).toBeInstanceOf(FormData)
          expect((request?.body as FormData).get('processing_mode')).toBe(processingMode)
        }
      } finally { await rm(directory, { recursive: true, force: true }) }
    })
  test.each(workflowTypes.flatMap(type => ['https://example.test', 'https://example.test/public'].map(gateway => ({ type, gateway }))))
    ('workflow discovery of $type at $gateway is auxiliary to provisioning', async ({ type, gateway }) => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
      await new PlatformAPIClient(gateway, tenant).listResources(type)
      const [url, request] = fetchMock.mock.calls[0]
      const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: gateway, tenantId: tenant,
        proofKind: 'transport-response', method: request?.method || 'GET', path: new URL(String(url)).pathname }
      for (const command of candidates) {
        expect(primaryTransportMatches(command, observed)).toBe(false)
        expect(observedScopeVerified({ command, executionId, scopeTenantId: tenant, publicApiUrl: gateway, transportObservations: [observed] })).toBe(false)
      }
    })
  test.each([
    ['eai classifier list', 'GET', `/v4/data/resources/${tenant}/shared-document-classifier-other`],
    ['eai classifier delete', 'DELETE', classifier + '/targets'],
    ['eai docs job', 'GET', '/v4/data/documents/jobs/owned-job/status'],
    ['eai docs get', 'GET', '/v4/data/documents/records/owned-document/extra'],
    ['eai content-understanding status', 'GET', cu + '/configurations/operations/22222222-2222-4222-8222-222222222223/extra'],
    ['eai content-understanding capabilities', 'GET', cu + '/capabilities-other'],
    ['eai workflow readiness', 'GET', '/v4/integrations/builder/readiness-other'],
    ['eai workflow status', 'GET', '/v4/workflows/runtime/owned-workflow/status/extra'],
    ['eai workflow provision', 'PUT', `/v4/data/resources/${tenant}/vertical-product-config/owned-id/actions/extra`],
    ['eai workflow provision', 'POST', `/v4/data/resources/${tenant}-foreign/shared-workflow-config`],
  ])('refuses %s %s with undeclared shape %s', (command, method, path) => {
    const observed = { schemaVersion: 'eai.cli-qa-transport.v1', executionId, publicApiUrl: 'https://example.test/public',
      tenantId: tenant, proofKind: 'transport-response', method, path: '/public' + path }
    expect(primaryTransportMatches(command, observed)).toBe(false)
    expect(observedScopeVerified({ command, executionId, scopeTenantId: tenant, publicApiUrl: observed.publicApiUrl, transportObservations: [observed] })).toBe(false)
  })
  test.each(['schema', 'validate'])('local CU %s requires no protected backend and cannot manufacture primary transport', action => {
    const command = 'eai content-understanding ' + action
    expect(requiresProtectedScope(command)).toBe(false)
    expect(primaryTransportMatches(command, { publicApiUrl: 'https://example.test/public', tenantId: tenant,
      method: 'GET', path: '/public' + cu + '/capabilities' })).toBe(false)
  })
})

describe('compiled managed deadline rejection handling', () => {
  test.each(['transport', 'body', 'deadline', 'late-rejection', 'success', 'already-aborted-input', 'already-aborted-body', 'expired-response-body'])
    ('handles %s without an uncaught secondary rejection', async mode => {
      const home = await mkdtemp(join(tmpdir(), 'eai-deadline-process-'))
      try {
        const script = `
          import assert from 'node:assert/strict';
          import { getEventListeners } from 'node:events';
          import { createServer } from 'node:http';
          import { setTimeout as delay } from 'node:timers/promises';
          import { awaitManagedRequestDeadline, PlatformAPIClient, readManagedPublicResponseText, isManagedPublicRequestTimeout } from ${JSON.stringify(new URL('../../dist/lib/api.js', import.meta.url).href)};
          const mode = ${JSON.stringify(mode)};
          const controller = new AbortController();
          const reason = new DOMException('Owned deadline', 'TimeoutError');
          const failure = new Error('Owned native read failure');
          let server;
          let reader;
          try {
            let input;
            let expected = failure;
            if (mode === 'transport') {
              server = createServer(request => request.socket.destroy());
              await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
              input = fetch('http://127.0.0.1:' + server.address().port).catch(error => { expected = error; throw error; });
            } else if (mode === 'expired-response-body') {
              server = createServer((_request, response) => { response.writeHead(200); response.write('{'); });
              await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
              const nativeFetch = globalThis.fetch;
              let requestSignal;
              globalThis.fetch = (url, options) => { requestSignal = options.signal; return nativeFetch(url, options); };
              const client = new PlatformAPIClient('http://127.0.0.1:' + server.address().port, 'owned-workspace');
              const response = await client.getPublishedObjectTypes({ timeoutMs: 250 });
              if (!requestSignal.aborted) await new Promise(resolve => requestSignal.addEventListener('abort', resolve, { once: true }));
              expected = requestSignal.reason;
              assert.equal(isManagedPublicRequestTimeout(expected), true);
              input = readManagedPublicResponseText(response);
            } else if (mode === 'body' || mode === 'already-aborted-body') {
              reader = new ReadableStream({ start(stream) { stream.error(failure); } }).getReader();
              input = reader.read();
            } else if (mode === 'deadline' || mode === 'late-rejection') {
              expected = reason;
              input = new Promise((_resolve, reject) => {
                if (mode === 'late-rejection') setTimeout(() => reject(failure), 20);
              });
              setTimeout(() => controller.abort(reason), 5);
            } else if (mode === 'success') {
              input = Promise.resolve({ preserved: true });
            } else {
              input = Promise.reject(failure);
            }
            if (mode.startsWith('already-aborted')) {
              controller.abort(reason);
              expected = reason;
            }
            if (mode === 'success') {
              assert.deepEqual(await awaitManagedRequestDeadline(controller.signal, input), { preserved: true });
            } else {
              let caught;
              try { await awaitManagedRequestDeadline(controller.signal, input); } catch (error) { caught = error; }
              assert.equal(caught, expected);
            }
            await delay(30);
            assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
            console.log(JSON.stringify({ mode, originalErrorRetained: true, abortListeners: 0 }));
          } finally {
            reader?.releaseLock();
            if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
          }
        `
        const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', script], {
          encoding: 'utf8', timeout: 5000,
          env: { ...process.env, HOME: home, USERPROFILE: home, EAI_PROFILE: '', EAI_ACCESS_TOKEN: '<owned-loopback-token>', EAI_NO_UPDATE_CHECK: '1' },
        })
        expect(result.error).toBeUndefined()
        expect(result.signal).toBeNull()
        expect(result.stderr).toBe('')
        expect(result.status).toBe(0)
        expect(JSON.parse(result.stdout)).toEqual({ mode, originalErrorRetained: true, abortListeners: 0 })
      } finally { await rm(home, { recursive: true, force: true }) }
    })
})

describe('compiled private QA transport pipe', () => {
  test('spawnSync drains the actual private pipe while its child emits beyond a pipe capacity', () => {
    const script = `
      import { recordQaTransportResponse } from ${JSON.stringify(new URL('../../dist/lib/cli-qa-transport.js', import.meta.url).href)};
      for (let index = 0; index < 6000; index++) recordQaTransportResponse({ publicApiUrl: 'https://dev-api.au.myenterprise.ai/public',
        tenantId: '11111111-1111-4111-8111-111111111111', proofKind: 'transport-response' }, 'GET', '/public/v4/data/resources/11111111-1111-4111-8111-111111111111/project', true);
      process.stdout.write(JSON.stringify({ emitted: 6000 }));
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 10000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      env: { ...process.env, EAI_CLI_QA_TRANSPORT_FD: '3', EAI_CLI_QA_EXECUTION_ID: '22222222-2222-4222-8222-222222222222' },
    })
    expect(result.error).toBeUndefined(); expect(result.signal).toBeNull(); expect(result.status).toBe(0)
    expect(result.stderr).toBe(''); expect(JSON.parse(String(result.stdout))).toEqual({ emitted: 6000 })
    const pipe = String(result.output[3]); expect(Buffer.byteLength(pipe)).toBeGreaterThan(1024 * 1024)
    expect(pipe.trim().split('\n')).toHaveLength(6000)
  })
  test.each(['enabled', 'absent', 'invalid-uuid', 'regular-file', 'redirected'])(
    'captures only exact response scope for %s without changing normal API output', async mode => {
      const home = await mkdtemp(join(tmpdir(), 'eai-qa-pipe-process-'))
      const fs = await import('node:fs')
      const file = join(home, 'reserved-regular-file')
      fs.writeFileSync(file, 'untouched', { mode: 0o600 })
      const descriptor = mode === 'regular-file' ? fs.openSync(file, 'r+') : undefined
      try {
        const script = `
          import assert from 'node:assert/strict';
          import { createServer } from 'node:http';
          import { PlatformAPIClient, withPublicRequestObservation } from ${JSON.stringify(new URL('../../dist/lib/api.js', import.meta.url).href)};
          const received = [];
          const server = createServer((request, response) => {
            received.push({ path: new URL(request.url, 'http://local.invalid').pathname, tenant: request.headers['x-tenant-id'] });
            if (${JSON.stringify(mode)} === 'redirected' && request.url.includes('/resources/')) {
              response.writeHead(302, { location: '/redirected' }); response.end();
            } else { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end('{"id":"owned-row","secret":"private-body"}'); }
          });
          await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
          try {
            const gateway = 'http://127.0.0.1:' + server.address().port;
            const resource = await new PlatformAPIClient(gateway, '11111111-1111-4111-8111-111111111111').createResource('project', { secret: 'private-request-body' });
            assert.equal(resource.ok, true); assert.equal((await resource.json()).id, 'owned-row');
            await new PlatformAPIClient(gateway, 'system').requestPublicApi('/v4/identity/me?ticket=private-query', { method: 'GET' });
            console.log(JSON.stringify({ normalOutputPreserved: true, received, gateway,
              request: ${JSON.stringify(mode)} === 'enabled' ? withPublicRequestObservation({}, resource).request : undefined }));
          } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        `
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
          encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe', descriptor ?? 'pipe'],
          env: { ...process.env, HOME: home, USERPROFILE: home, EAI_PROFILE: '', EAI_ACCESS_TOKEN: '<private-header-canary>',
            EAI_CLI_QA_TRANSPORT_FD: mode === 'absent' ? '' : '3',
            EAI_CLI_QA_EXECUTION_ID: mode === 'invalid-uuid' ? 'invalid' : '22222222-2222-4222-8222-222222222222' },
        })
        expect(result.status).toBe(0); expect(result.signal).toBeNull(); expect(result.stderr).toBe('')
        const normal = JSON.parse(String(result.stdout)); expect(normal.normalOutputPreserved).toBe(true)
        const pipe = String(result.output[3] || '')
        for (const secret of ['private-header-canary', 'private-body', 'private-request-body', 'private-query']) expect(pipe).not.toContain(secret)
        if (['absent', 'invalid-uuid', 'regular-file'].includes(mode)) expect(pipe).toBe('')
        else {
          const observations = pipe.trim().split('\n').map(value => JSON.parse(value))
          expect(observations).toHaveLength(2)
          expect(observations[1]).toEqual({ schemaVersion: 'eai.cli-qa-transport.v1', executionId: '22222222-2222-4222-8222-222222222222',
            publicApiUrl: normal.gateway, tenantId: null, proofKind: 'transport-response', method: 'GET', path: '/v4/identity/me' })
          expect(observations[0]).toEqual(mode === 'redirected'
            ? { schemaVersion: 'eai.cli-qa-transport.v1', executionId: '22222222-2222-4222-8222-222222222222', proofKind: 'unverified-response' }
            : { schemaVersion: 'eai.cli-qa-transport.v1', executionId: '22222222-2222-4222-8222-222222222222', publicApiUrl: normal.gateway,
              tenantId: '11111111-1111-4111-8111-111111111111', proofKind: 'transport-response', method: 'POST', path: '/v4/data/resources/11111111-1111-4111-8111-111111111111/project' })
          if (mode === 'enabled') {
            const { primaryTransportMatches, observedScopeVerified } = createRequire(import.meta.url)('../../scripts/cli-qa-execution-scope.cjs')
            const responseScope = { schemaVersion: 'eai.cli-qa-transport.v1', executionId: observations[0].executionId,
              ...normal.request, source: 'resource-json' }
            expect(primaryTransportMatches('eai resources create', responseScope)).toBe(false)
            expect(observedScopeVerified({ command: 'eai resources create', executionId: observations[0].executionId,
              scopeTenantId: observations[0].tenantId, publicApiUrl: normal.gateway,
              transportObservations: [...observations, responseScope] })).toBe(true)
          }
        }
        expect(fs.readFileSync(file, 'utf8')).toBe('untouched')
      } finally { if (descriptor !== undefined) fs.closeSync(descriptor); await rm(home, { recursive: true, force: true }) }
    })
})

describe('PlatformAPIClient', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('resource transport observations remain bound to their exact response across concurrent reversed completion', async () => {
    const pending: Array<{ resolve: (response: Response) => void; url: string; tenant: string | null }> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, options) => new Promise<Response>(resolve => {
      pending.push({ resolve, url: String(input), tenant: new Headers(options?.headers).get('X-Tenant-Id') })
    }))
    const first = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'first-owned-tenant').createResource('project', {})
    const second = new PlatformAPIClient('https://dev-api.au.myenterprise.ai/public', 'second-owned-tenant').createResource('project', {})
    await vi.waitFor(() => expect(pending).toHaveLength(2))
    const secondResponse = new Response('{}'), firstResponse = new Response('{}')
    pending[1].resolve(secondResponse); pending[0].resolve(firstResponse)
    const [a, b] = await Promise.all([first, second])
    expect(a).toBe(firstResponse); expect(b).toBe(secondResponse)
    expect(withPublicRequestObservation({ id: 'a', request: { tenantId: 'forged', secret: 'do-not-emit' } }, a).request).toEqual({
      publicApiUrl: 'https://test-api.au.myenterprise.ai/public', tenantId: 'first-owned-tenant', proofKind: 'transport-response',
    })
    expect(withPublicRequestObservation({ id: 'b' }, b).request).toEqual({
      publicApiUrl: 'https://dev-api.au.myenterprise.ai/public', tenantId: 'second-owned-tenant', proofKind: 'transport-response',
    })
    expect(JSON.stringify(withPublicRequestObservation({ id: 'a' }, a))).not.toContain('fixture-access-token')
    expect(() => withPublicRequestObservation({}, new Response('{}'))).toThrow('exact unredirected')
  })

  test.each(['https://example.test', 'http://localhost:18000'])(
    'root gateway %s retains exact response-bound resource scope', async gateway => {
      const response = new Response('{"id":"owned-resource"}')
      Object.defineProperty(response, 'url', { value: gateway + '/v4/data/resources/owned-tenant/project' })
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response)
      const observed = await new PlatformAPIClient(gateway, 'owned-tenant').createResource('project', {})
      expect(fetchMock).toHaveBeenCalledWith(gateway + '/v4/data/resources/owned-tenant/project', expect.objectContaining({
        method: 'POST', headers: expect.objectContaining({ 'X-Tenant-Id': 'owned-tenant' }),
      }))
      expect(observed).toBe(response)
      expect(withPublicRequestObservation({ id: 'owned-resource' }, observed).request).toEqual({
        publicApiUrl: gateway, tenantId: 'owned-tenant', proofKind: 'transport-response',
      })
    })

  test.each(['redirected', 'foreign-response-url', 'gateway-query', 'gateway-credentials', 'reused-response'])(
    'resource response scope cannot be manufactured from %s transport state', async kind => {
      const response = new Response('{}')
      if (kind === 'redirected') Object.defineProperty(response, 'redirected', { value: true })
      if (kind === 'foreign-response-url') Object.defineProperty(response, 'url', { value: 'https://foreign.invalid/result?token=secret' })
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(response)
      const gateway = kind === 'gateway-query' ? 'https://test-api.au.myenterprise.ai/public?token=secret'
        : kind === 'gateway-credentials' ? 'https://user:secret@test-api.au.myenterprise.ai/public' : 'https://test-api.au.myenterprise.ai/public'
      const client = new PlatformAPIClient(gateway, 'owned-tenant')
      await client.createResource('project', {})
      if (kind === 'reused-response') await client.createResource('project', {})
      expect(() => withPublicRequestObservation({ request: { publicApiUrl: gateway, tenantId: 'owned-tenant' } }, response)).toThrow('exact unredirected')
    })

  test('[3850-types-pull-depth-zero:AC-1] preserves exact tenant filter, depth=0, stable sorting and bounded deadlines on every type export page', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'))
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'owned-tenant')
    for (const page of [1, 2, 3]) await client.getPublishedObjectTypes({ page, limit: 100, sort: 'id', timeoutMs: 500 })
    expect(fetch).toHaveBeenCalledTimes(3)
    for (const [index, [input, options]] of fetch.mock.calls.entries()) {
      const url = new URL(String(input))
      expect(url.pathname).toBe('/public/v4/data/resources/object-types')
      expect(url.searchParams.get('where[tenant][equals]')).toBe('owned-tenant')
      expect(url.searchParams.get('depth')).toBe('0')
      expect(url.searchParams.get('page')).toBe(String(index + 1))
      expect(url.searchParams.get('sort')).toBe('id')
      expect(url.searchParams.get('limit')).toBe('100')
      expect(url.searchParams.has('where[status][equals]')).toBe(false)
      expect(options?.headers).toMatchObject({ 'X-Tenant-Id': 'owned-tenant', Authorization: 'Bearer <fixture-access-token>' })
      expect(options?.signal).toBeInstanceOf(AbortSignal)
    }
  })

  test('[3850-types-pull-depth-zero:AC-1] sends depth=0 on default published object type reads', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    const client = new PlatformAPIClient('https://example.test', 'tenant-123')
    await client.getPublishedObjectTypes()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    const calledUrl = new URL(String(url))
    expect(calledUrl.pathname).toBe('/v4/data/resources/object-types')
    expect(calledUrl.searchParams.get('depth')).toBe('0')
    expect(calledUrl.searchParams.get('limit')).toBe('100')
    expect(calledUrl.searchParams.get('sort')).toBe('name')
    expect(calledUrl.searchParams.get('where[tenant][equals]')).toBe('tenant-123')
    expect(init?.method).toBe('GET')
  })

  test('[3850-types-pull-depth-zero:AC-2] readConsistentObjectTypes sends depth=0 on both scans and accepts unpopulated string tenant IDs', async () => {
    const pageBody = {
      docs: [{ id: 'ot-1', name: 'EngagementCharter', slug: 'engagement-charter', tenant: 'owned-tenant', properties: [] }],
      totalDocs: 1,
      totalPages: 1,
      limit: 100,
      page: 1,
      pagingCounter: 1,
      hasPrevPage: false,
      hasNextPage: false,
      prevPage: null,
      nextPage: null,
    }
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(pageBody), { status: 200 }))
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'owned-tenant')
    const docs = await readConsistentObjectTypes(client, 'owned-tenant')
    expect(docs).toEqual(pageBody.docs)
    expect(fetch).toHaveBeenCalledTimes(2)
    for (const [input] of fetch.mock.calls) {
      const url = new URL(String(input))
      expect(url.pathname).toBe('/public/v4/data/resources/object-types')
      expect(url.searchParams.get('depth')).toBe('0')
      expect(url.searchParams.get('sort')).toBe('id')
      expect(url.searchParams.get('limit')).toBe('100')
      expect(url.searchParams.get('page')).toBe('1')
      expect(url.searchParams.get('where[tenant][equals]')).toBe('owned-tenant')
    }
  })

  test('reads the parent-owned enrollment for one exact runtime child', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
    const client = new PlatformAPIClient('https://example.test', 'parent-1')
    await client.getBoundAppProvisioningJobs('my-app', 'child-1')
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.test/v4/platform/tenants/parent-1/apps/my-app/provisioning-jobs?targetTenantId=child-1',
      expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ Authorization: 'Bearer <fixture-access-token>', 'X-Tenant-Id': 'parent-1' }) }),
    )
  })

  test('caps managed requests and preserves a tighter client or per-read budget', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'))
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one')
    await client.getManagedDeploymentOperation('tenant-one', 'my-app', 'operation-one', 'runtime-tenant')
    await client.getManagedDeploymentOperation('tenant-one', 'my-app', 'operation-one', 'runtime-tenant', 50)
    const tight = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one', { managedRequestTimeoutMs: 75 })
    await tight.getManagedDeploymentOperation('tenant-one', 'my-app', 'operation-one', 'runtime-tenant', 5000)
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([MANAGED_PUBLIC_REQUEST_TIMEOUT_MS, 50, 75])
    expect(fetchMock.mock.calls.every(([, init]) => init?.signal instanceof AbortSignal && init.redirect === 'error')).toBe(true)
  })

  test('gives only source upload a bounded longer deadline while preserving tighter command budgets', () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one')
    const tight = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one', { managedRequestTimeoutMs: 75 })
    client.managedSourceUploadSignal()
    client.managedSourceUploadSignal(50)
    tight.managedSourceUploadSignal()
    client.managedRequestSignal()
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([
      MANAGED_SOURCE_UPLOAD_TIMEOUT_MS, 50, 75, MANAGED_PUBLIC_REQUEST_TIMEOUT_MS,
    ])
  })

  test('gives deployment workflow failure recovery the 180s ceiling while preserving tighter budgets', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'))
    const body = {
      schemaVersion: 'eai.cli_managed_deployment_workflow_failure_request.v1' as const,
      targetTenantId: 'runtime-tenant',
      environment: 'preview' as const,
      githubLinkSessionId: 'link-one',
    }
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one')
    const wide = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one', { managedRequestTimeoutMs: 1_200_000 })
    const tight = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one', { managedRequestTimeoutMs: 45_000 })
    await client.recoverCliManagedDeploymentWorkflowFailure('tenant-one', 'my-app', 'operation-one', body)
    await wide.recoverCliManagedDeploymentWorkflowFailure('tenant-one', 'my-app', 'operation-one', body, 1_200_000)
    await client.recoverCliManagedDeploymentWorkflowFailure('tenant-one', 'my-app', 'operation-one', body, 50)
    await tight.recoverCliManagedDeploymentWorkflowFailure('tenant-one', 'my-app', 'operation-one', body, 120_000)
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([
      MANAGED_SOURCE_UPLOAD_TIMEOUT_MS, MANAGED_SOURCE_UPLOAD_TIMEOUT_MS, 50, 45_000,
    ])
  })

  test.each([0, -1, Infinity, NaN, 0.5])('rejects invalid managed HTTP budget %s before credentials or fetch', async timeoutMs => {
    const token = vi.mocked(getAccessToken)
    token.mockClear()
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one')
    await expect(client.getManagedDeploymentOperation('tenant-one', 'my-app', 'operation-one', 'runtime-tenant', timeoutMs)).rejects.toThrow('positive bounded integer')
    expect(token).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('aborts an actual hung fetch lifetime without retrying or dropping the original authority', async () => {
    let requestSignal: AbortSignal | undefined
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      requestSignal = init?.signal ?? undefined
      if (!requestSignal) throw new Error('A managed deadline signal is required')
      // A real in-flight fetch owns a live socket; this mock retains that lifetime until abort.
      const alive = setInterval(() => {}, 1000)
      try {
        return await new Promise<Response>((_resolve, reject) => {
          requestSignal!.addEventListener('abort', () => reject(requestSignal!.reason), { once: true })
        })
      } finally { clearInterval(alive) }
    })
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one')
    let error: unknown
    try { await client.getManagedDeploymentOperation('tenant-one', 'my-app', 'operation-one', 'runtime-tenant', 25) }
    catch (caught) { error = caught }
    expect(requestSignal?.aborted).toBe(true)
    expect(isManagedPublicRequestTimeout(error)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]).toEqual([
      'https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-one/apps/my-app/managed-deployments/operations/operation-one?targetTenantId=runtime-tenant',
      expect.objectContaining({ method: 'GET', redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer <fixture-access-token>' }) }),
    ])
  })

  test('keeps the deadline active after headers and classifies a hung exact-operation body', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const signal = init?.signal
      if (!signal) throw new Error('A managed deadline signal is required')
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const alive = setInterval(() => {}, 1000)
          signal.addEventListener('abort', () => {
            clearInterval(alive)
            controller.error(new DOMException('Native body read aborted', 'AbortError'))
          }, { once: true })
          controller.enqueue(new TextEncoder().encode('{'))
        },
      })
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one')
    await expect(readExactOperation(client, 'tenant-one', 'runtime-tenant', 'my-app', 'operation-one', 'source-unknown', 25)).rejects.toMatchObject({
      code: 'SOURCE_OPERATION_TIMEOUT',
      nextAction: 'Keep the original recovery receipt and use --retry operation-one against its saved gateway; do not dispatch a duplicate workflow.',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })

  test('times out slow credential acquisition before any managed authority is sent', async () => {
    let finishToken!: (value: string) => void
    vi.mocked(getAccessToken).mockImplementationOnce(() => new Promise(resolve => { finishToken = resolve }))
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const alive = setInterval(() => {}, 1000)
    try {
      const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one', { managedRequestTimeoutMs: 25 })
      await expect(client.getCliManagedGithubLinkSession('tenant-one', 'my-app', 'link-one', 'runtime-tenant', 'preview')).rejects.toMatchObject({ name: 'TimeoutError' })
      finishToken('<fixture-access-token>')
      await Promise.resolve()
      expect(fetchMock).not.toHaveBeenCalled()
    } finally { clearInterval(alive) }
  })

  test.each(['AbortError', 'TimeoutError'])('does not misclassify an unrelated provider %s as its own deadline', async name => {
    const error = new DOMException('Provider aborted independently', name)
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(error)
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one')
    await expect(readExactOperation(client, 'tenant-one', 'runtime-tenant', 'my-app', 'operation-one')).rejects.toBe(error)
    expect(isManagedPublicRequestTimeout(error)).toBe(false)
  })

  test('passes only the remaining polling budget into the next exact HTTP read', async () => {
    let now = 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      now += 990
      return new Response(JSON.stringify({ operationId: 'operation-one', appKey: 'my-app', appScopeTenantId: 'tenant-one', targetTenantId: 'runtime-tenant', sourceMode: 'source-unknown', environment: 'preview', status: 'pending', sourceStatus: 'issued', setup: {} }))
    })
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one')
    await expect(pollExactOperation(client, { tenantId: 'tenant-one', targetTenantId: 'runtime-tenant', appKey: 'my-app', operationId: 'operation-one' }, true, 1)).rejects.toMatchObject({ code: 'SOURCE_OPERATION_TIMEOUT' })
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([1000, 10])
  })

  test('applies the same body-active deadline to legacy OIDC evidence without replacing its credential', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
    const digest = `sha256:${'b'.repeat(64)}`
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one')
    const response = await client.submitSourceUnknownWorkflowEvidence('tenant-one', 'my-app', {
      operationId: 'source-unknown-abc123', nonce: 'one-time-nonce', sourceMode: 'source-unknown',
      workflowPath: '.github/workflows/eai-app.yml', workflowBlobSha: 'a'.repeat(40), collectorDigest: digest,
      ref: 'refs/heads/main', commitSha: 'a'.repeat(40), configHash: digest, artifactDigest: digest,
      imageArtifact: { id: '123', name: 'eai-generated-app-image', archiveDigest: digest }, imageDigest: digest,
      schemaProvenance: { templateVersion: '3.12.0', schemaDigest: digest, validatorDigest: digest },
      workflowRun: { id: '456', attempt: '1' }, validationSummary: { status: 'passed' },
    }, '<fixture-github-oidc>')
    expect(await readManagedPublicResponseText(response)).toBe('{}')
    expect(timeout).toHaveBeenCalledExactlyOnceWith(MANAGED_PUBLIC_REQUEST_TIMEOUT_MS)
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-one/apps/my-app/source-unknown/workflow-evidence',
      expect.objectContaining({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal), headers: expect.objectContaining({ Authorization: 'Bearer <fixture-github-oidc>' }) }),
    )
  })

  test('keeps managed source preparation and actor linking on tenant/app-scoped v4 routes', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one')
    const link = { schemaVersion: 'eai.cli_managed_github_link.v1' as const, targetTenantId: 'runtime-tenant', environment: 'preview' as const, idempotencyKey: '12345678-1234-1234-1234-123456789abc' }
    await client.createCliManagedGithubLinkSession('tenant-one', 'my-app', link)
    await client.getCliManagedGithubLinkSession('tenant-one', 'my-app', 'link-one', 'runtime-tenant', 'preview')
    const prep = {
      schemaVersion: 'eai.cli_managed_source_preparation.v1' as const, templateCommitSha: 'a'.repeat(40),
      bundleSha256: `sha256:${'b'.repeat(64)}`, configHash: `sha256:${'c'.repeat(64)}`, fileCount: 2, totalBytes: 120, githubLinkSessionId: 'link-one',
      targetTenantId: link.targetTenantId, environment: link.environment, idempotencyKey: link.idempotencyKey,
    }
    await client.prepareCliManagedSource('tenant-one', 'my-app', prep)
    await client.getCliManagedSourceOperation('tenant-one', 'my-app', 'operation-one', 'runtime-tenant', 'preview')
    const workflowFailureReq = {
      schemaVersion: 'eai.cli_managed_deployment_workflow_failure_request.v1' as const,
      targetTenantId: 'runtime-tenant',
      environment: 'preview' as const,
      githubLinkSessionId: 'link-one',
      workflowRunId: 123456,
    }
    await client.recoverCliManagedDeploymentWorkflowFailure('tenant-one', 'my-app', 'operation-one', workflowFailureReq)
    await client.getManagedDeploymentOperation('tenant-one', 'my-app', 'operation-one', 'runtime-tenant')
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-one/apps/my-app/cli-managed-source/github-link-sessions', 'POST'],
      ['https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-one/apps/my-app/cli-managed-source/github-link-sessions/link-one?targetTenantId=runtime-tenant&environment=preview', 'GET'],
      ['https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-one/apps/my-app/cli-managed-source/preparations', 'POST'],
      ['https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-one/apps/my-app/cli-managed-source/operations/operation-one?targetTenantId=runtime-tenant&environment=preview', 'GET'],
      ['https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-one/apps/my-app/cli-managed-source/operations/operation-one/deployment-workflow-failure', 'POST'],
      ['https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-one/apps/my-app/managed-deployments/operations/operation-one?targetTenantId=runtime-tenant', 'GET'],
    ])
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual(link)
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toEqual(prep)
    expect(JSON.parse(String(fetchMock.mock.calls[4][1]?.body))).toEqual(workflowFailureReq)
    expect(fetchMock.mock.calls[2][1]?.headers).toMatchObject({ Authorization: 'Bearer <fixture-access-token>' })
    expect(fetchMock.mock.calls[4][1]?.headers).toMatchObject({ Authorization: 'Bearer <fixture-access-token>' })
    expect(fetchMock.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true)
  })

  test.each(['operation/other', '../operation', '', 'operation?query=value'])('rejects a non-opaque managed operation ID %s before an HTTP request', async operationId => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one')
    await expect(client.getCliManagedSourceOperation('tenant-one', 'my-app', operationId, 'runtime-tenant', 'preview')).rejects.toThrow('safe opaque path segments')
    await expect(client.recoverCliManagedDeploymentWorkflowFailure('tenant-one', 'my-app', operationId, {
      schemaVersion: 'eai.cli_managed_deployment_workflow_failure_request.v1',
      targetTenantId: 'runtime-tenant',
      environment: 'preview',
      githubLinkSessionId: 'link-one',
    })).rejects.toThrow('safe opaque path segments')
    await expect(client.getManagedDeploymentOperation('tenant-one', 'my-app', operationId, 'runtime-tenant')).rejects.toThrow('safe opaque path segments')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('preserves dotted app and tenant scope segments on managed operation routes', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant.parent')

    await client.getManagedDeploymentOperation(
      'tenant.parent',
      'planning.portal',
      'source-unknown-abc123',
      'runtime.child',
    )

    expect(fetchMock).toHaveBeenCalledWith(
      'https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant.parent/apps/planning.portal/managed-deployments/operations/source-unknown-abc123?targetTenantId=runtime.child',
      expect.objectContaining({ method: 'GET', redirect: 'error' }),
    )
  })

  test.each([
    ['operation/other', 'runtime-tenant'],
    ['../operation', 'runtime-tenant'],
    ['', 'runtime-tenant'],
    ['operation?query=value', 'runtime-tenant'],
    ['source-unknown-abc123', '../runtime-tenant'],
  ])('rejects unsafe legacy operation binding %s / %s before an HTTP request', async (operationId, targetTenantId) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-one')
    await expect(client.getSourceUnknownOperation(
      'tenant-one',
      'my-app',
      operationId,
      targetTenantId,
    )).rejects.toThrow('safe opaque path segments')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('rejects an untrusted managed PublicAPI origin before acquiring or sending a bearer token', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const tokenMock = vi.mocked(getAccessToken)
    tokenMock.mockClear()
    const client = new PlatformAPIClient('https://attacker.example/public', 'tenant-parent')

    await expect(
      client.getLatestSourceUnknownDeployment('tenant-parent', 'rates-review'),
    ).rejects.toThrow('trusted EAI regional PublicAPI')
    expect(tokenMock).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('formats FastAPI field validation details with a stable reason code', async () => {
    const parsed = await parseApiError(new Response(JSON.stringify({
      detail: [
        {
          type: 'missing',
          loc: ['body', 'storagePath'],
          msg: 'Field required',
          input: { documentId: 'DOC-123' },
        },
        {
          type: 'value_error',
          loc: ['body', 'documentId'],
          msg: 'Invalid document state: tax-file-secret',
          input: 'tax-file-secret',
        },
      ],
    }), {
      status: 422,
      statusText: 'Unprocessable Entity',
    }))

    expect(parsed.code).toBe('VALIDATION_ERROR')
    expect(parsed.message).toBe(
      'body.storagePath: Field required; body.documentId: Invalid value',
    )
    expect(parsed.message).not.toContain('tax-file-secret')
    expect(parsed.bodyText).toBeUndefined()
  })

  test('parses the PublicAPI validation envelope without exposing rejected values', async () => {
    const parsed = await parseApiError(new Response(JSON.stringify({
      error: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      invalidFields: [
        { path: 'body.storagePath', code: 'missing' },
        { path: 'body.<field>', code: 'extra_forbidden' },
      ],
      rejectedValue: 'tax-file-secret',
    }), {
      status: 422,
      statusText: 'Unprocessable Entity',
    }))

    expect(parsed.code).toBe('VALIDATION_ERROR')
    expect(parsed.message).toBe(
      'body.storagePath: Field required; body.<field>: Unexpected field',
    )
    expect(parsed.message).not.toContain('tax-file-secret')
    expect(parsed.bodyText).toBeUndefined()
  })

  test('does not expose opaque validation response bodies', async () => {
    const parsed = await parseApiError(new Response('tax-file-secret', {
      status: 422,
      statusText: 'Unprocessable Entity',
    }))

    expect(parsed).toEqual({
      status: 422,
      code: 'VALIDATION_ERROR',
      message: 'Unprocessable Entity',
    })
  })

  test.each([
    { status: 409, code: 'TENANT_SLUG_CONFLICT', field: 'slug', message: 'A child workspace with this slug already exists under this parent. Choose a different slug.' },
    { status: 409, code: 'TENANT_SLUG_CONFLICT', field: 'portalSlug', message: 'This portal slug is already in use. Choose a different portal slug.' },
    { status: 422, code: 'TENANT_SLUG_INVALID', field: 'slug', message: 'Use a lowercase kebab-case workspace slug, beginning and ending with a letter or number.' },
    { status: 422, code: 'TENANT_PORTAL_SLUG_INVALID', field: 'portalSlug', message: 'Use a lowercase kebab-case portal slug, beginning and ending with a letter or number.' },
    { status: 422, code: 'HOME_REGION_REQUIRED', field: 'homeRegion', message: 'The parent workspace has no home region for the child workspace to inherit. Ask a platform admin to repair the parent workspace home region.' },
    { status: 422, code: 'HOME_REGION_INVALID', field: 'homeRegion', message: 'The parent workspace home region is not supported for a child workspace. Ask a platform admin to repair the parent workspace home region.' },
    { status: 422, code: 'PARENT_HOME_REGION_REQUIRED', field: 'homeRegion', message: 'The parent workspace has no home region for the child workspace to inherit. Ask a platform admin to repair the parent workspace home region.' },
    { status: 422, code: 'CHILD_HOME_REGION_REQUIRED', field: 'homeRegion', message: 'The existing child workspace has no supported home region. Ask a platform admin to repair the child workspace home region before reuse or recovery.' },
    { status: 409, code: 'CHILD_TENANT_REGION_MUST_MATCH_PARENT', field: 'homeRegion', message: "A child workspace inherits its parent workspace home region. Omit homeRegion, or send the parent's region." },
  ])('keeps safe child-create guidance for $code/$field without rejected input', async ({ status, code, field, message }) => {
    for (const body of [
      { error: code, message: 'tax-file-secret', field, input: 'tax-file-secret' },
      { error: code, message: 'tax-file-secret', details: { field, input: 'tax-file-secret' } },
      { error: code, message: 'tax-file-secret', detail: { field, input: 'tax-file-secret' } },
      { detail: { error: code, message: 'tax-file-secret', field, input: 'tax-file-secret' } },
      { detail: { error: code, message: 'tax-file-secret', details: { field, input: 'tax-file-secret' } } },
    ]) {
      const parsed = await parseApiError(new Response(JSON.stringify(body), { status }), { childTenantCreate: true })
      expect(parsed).toEqual({ status, code, field, message })
      expect(JSON.stringify(parsed)).not.toContain('tax-file-secret')
    }
  })

  test.each([
    { status: 422, code: 'TENANT_SLUG_CONFLICT' },
    { status: 409, code: 'TENANT_RENAME_CONFLICT' },
  ])('leaves an unexpected $code/$status child-create error to the generic parser', async ({ status, code }) => {
    const body = { error: code, message: 'Server explanation', field: 'slug' }
    const scoped = await parseApiError(new Response(JSON.stringify(body), { status }), { childTenantCreate: true })
    const generic = await parseApiError(new Response(JSON.stringify(body), { status }))
    expect(scoped).toEqual(generic)
    expect(scoped).not.toHaveProperty('field')
  })

  test('keeps the server meaning of tenant codes outside a child-create request', async () => {
    const parsed = await parseApiError(new Response(JSON.stringify({
      error: 'TENANT_SLUG_CONFLICT',
      message: 'A workspace with this slug already exists.',
      field: 'slug',
    }), { status: 409 }))
    expect(parsed.code).toBe('TENANT_SLUG_CONFLICT')
    expect(parsed.message).toBe('A workspace with this slug already exists.')
    expect(parsed).not.toHaveProperty('field')
  })

  test.each([
    ['POST', '/v4/platform/tenants/parent-tenant/children', undefined, true],
    ['POST', '/v4/platform/tenants/parent-tenant/children/', undefined, true],
    ['post', '/v4/platform/tenants', { parentTenant: 'parent-tenant' }, true],
    ['POST', '/v4/platform/tenants', { slug: 'root-workspace' }, false],
    ['POST', '/v4/platform/tenants', { parentTenant: '' }, false],
    ['GET', '/v4/platform/tenants/parent-tenant/children', undefined, false],
    ['POST', '/v4/platform/tenants/parent-tenant/apps', undefined, false],
  ])('recognises only child-create requests (%s %s)', (method, path, body, expected) => {
    expect(isChildTenantCreateRequest(method, path, body)).toBe(expected)
  })

  test('does not relay a caller-controlled field or arbitrary provider validation message', async () => {
    const parsed = await parseApiError(new Response(JSON.stringify({
      error: 'TENANT_SLUG_INVALID',
      message: 'Rejected value: tax-file-secret',
      field: 'tax-file-secret',
    }), { status: 422 }), { childTenantCreate: true })
    expect(parsed).toEqual({
      status: 422,
      code: 'TENANT_SLUG_INVALID',
      message: 'Use a lowercase kebab-case workspace slug, beginning and ending with a letter or number.',
    })

    const provider = await parseApiError(new Response(JSON.stringify({
      error: 'PROVIDER_VALIDATION_FAILED',
      message: 'Rejected value: tax-file-secret',
      field: 'slug',
    }), { status: 422 }))
    expect(provider).toEqual({ status: 422, code: 'PROVIDER_VALIDATION_FAILED', message: 'Request validation failed' })
    expect(JSON.stringify(provider)).not.toContain('tax-file-secret')
  })
  test('scope a publication catalog query to the runtime workspace and exact names or slugs', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}))
    const client = new PlatformAPIClient('https://example.test', 'runtime-1')
    await client.getPublishedObjectTypes({ matching: [{name: 'BoardAppUser', slug: 'boardappuser'}, {name: 'Topic', slug: 'topic'}], page: 1 })
    const [url, init] = fetchMock.mock.calls[0]
    const parsed = new URL(String(url))
    expect(parsed.pathname).toBe('/v4/data/resources/object-types')
    expect(parsed.searchParams.get('depth')).toBe('0')
    expect(JSON.parse(parsed.searchParams.get('where')!)).toEqual({and: [
      {tenant: {equals: 'runtime-1'}},
      {or: [{ name: {in: ['BoardAppUser', 'Topic']} }, {slug: {in: ['boardappuser', 'topic']}}]},
    ]})
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
  })

  test('caps published object type preflight lookups at the orchestrator limit', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-123')
    await client.getPublishedObjectTypes({ limit: 200 })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    const calledUrl = new URL(String(url))

    expect(calledUrl.origin).toBe('https://example.test')
    expect(calledUrl.pathname).toBe('/v4/data/resources/object-types')
    expect(calledUrl.searchParams.get('depth')).toBe('0')
    expect(calledUrl.searchParams.get('limit')).toBe('100')
    expect(calledUrl.searchParams.get('where[tenant][equals]')).toBe('tenant-123')
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
  })

  test('creates object types through the public data resources router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 201 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-123')
    await client.createObjectType({ name: 'Customer', tenant: 'tenant-123' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/data/resources/object-types')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ name: 'Customer', tenant: 'tenant-123' })
  })

  test('updates object types through the public data resources router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-123')
    await client.updateObjectType('type-id-123', { status: 'draft' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/data/resources/object-types/type-id-123')
    expect(init?.method).toBe('PATCH')
    expect(JSON.parse(String(init?.body))).toEqual({ status: 'draft' })
  })

  test('scopes ResourceAPI schema sync to requested object types', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-123')
    await client.syncStorageSchema({
      dryRun: false,
      objectTypes: ['draft-workflow', 'submission-file'],
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/data/resources/tenant-123/storage/sync-schema')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      dry_run: false,
      objectTypes: ['draft-workflow', 'submission-file'],
    })
  })

  test('plans only explicit exact slugs through the strict PublicAPI index-plan receiver', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      expect(String(input)).toBe('https://example.test/v4/platform/tenants/tenant-123/resourceapi/index-plan')
      expect(init?.method).toBe('POST')
      const body = JSON.parse(String(init?.body))
      // PublicAPI ResourceAPIIndexPlanRequest forbids client apply/dryRun fields.
      expect(Object.keys(body)).toEqual(['objectTypes'])
      expect(body.objectTypes).toEqual(['opameasure', 'observability-aisummary'])
      return new Response(JSON.stringify({ tenantId: 'tenant-123', objectTypeCount: 2 }))
    })

    const client = new PlatformAPIClient('https://example.test', 'tenant-123')
    const response = await client.planResourceIndexes(['opameasure', 'observability-aisummary'])

    expect(response.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test.each([
    undefined, null, 'project', [], [''], ['Project'], ['project_name'], ['project '],
    ['project\n'], ['project/other'], ['storage'], [42], ['a'.repeat(256)], Array(1001).fill('project'),
  ])('rejects invalid or unbounded index scope %# before auth or fetch', async objectTypes => {
    const token = vi.mocked(getAccessToken)
    token.mockClear()
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const client = new PlatformAPIClient('https://example.test', 'tenant-123')

    await expect(client.planResourceIndexes(objectTypes as string[])).rejects.toThrow('Index planning')

    expect(token).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('accepts the exact public selection limits without rewriting the slugs', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
    const objectTypes = Array(1000).fill('a'.repeat(255))
    const client = new PlatformAPIClient('https://example.test', 'tenant-123')

    await client.planResourceIndexes(objectTypes)

    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ objectTypes })
  })

  test.each([undefined, ['fact-batch-load']])('rejects index apply without turning it into a dry run %#', async objectTypes => {
    const token = vi.mocked(getAccessToken)
    token.mockClear()
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const client = new PlatformAPIClient('https://example.test', 'tenant-123')

    await expect(client.applyResourceIndexes(objectTypes)).rejects.toMatchObject({
      code: 'RESOURCE_INDEX_APPLY_UNSUPPORTED',
      message: expect.stringContaining('unavailable through PublicAPI'),
    })

    expect(token).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('refreshes cache through the system-admin AdminAPI route with an audit reason', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-123')
    await client.refreshResourceCache(['fact-batch-load'], 'INC-1234')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://example.test/v4/platform/tenants/tenant-123/resourceapi/cache-refresh')
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      objectTypes: ['fact-batch-load'], reason: 'INC-1234',
    })
  })

  test('reads ResourceAPI passive schema status through the public data router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-123')
    await client.getResourceStorageSchemaStatus()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/data/resources/tenant-123/storage/schema-status')
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
  })

  test('reads app object type manifests through the public platform router with optional targetTenantId', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'parent-1')
    await client.getAppObjectTypeManifest('no-code-builder')
    await client.getAppObjectTypeManifest('my-app', 'child-1')

    expect(fetchMock.mock.calls.map(([url, init]) => [String(url), init?.method, init?.body])).toEqual([
      ['https://example.test/v4/platform/tenants/parent-1/apps/no-code-builder/object-types/manifest', 'GET', undefined],
      ['https://example.test/v4/platform/tenants/parent-1/apps/my-app/object-types/manifest?targetTenantId=child-1', 'GET', undefined],
    ])
  })

  test('saves app object type manifests through the public platform router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-123')
    await client.saveAppObjectTypeManifest('no-code-builder', [
      { name: 'SubmissionFile', status: 'published' },
    ])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-123/apps/no-code-builder/object-types/manifest')
    expect(init?.method).toBe('PUT')
    expect(JSON.parse(String(init?.body))).toEqual({
      objectTypes: [
        { name: 'SubmissionFile', status: 'published' },
      ],
    })
  })

  test('pins the exact runtime child on both parent-scoped manifest writes', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    const client = new PlatformAPIClient('https://example.test', 'parent-1')
    await client.saveAppObjectTypeManifest('my-app', [{ name: 'Task' }], 'child-1')
    await client.publishAppObjectTypes('my-app', 'child-1')
    expect(fetchMock.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      ['https://example.test/v4/platform/tenants/parent-1/apps/my-app/object-types/manifest?targetTenantId=child-1', 'PUT'],
      ['https://example.test/v4/platform/tenants/parent-1/apps/my-app/object-types/publish?targetTenantId=child-1', 'POST'],
    ])
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBeUndefined()
  })

  test('publishes app object types through the public platform router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-123')
    await client.publishAppObjectTypes('no-code-builder')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-123/apps/no-code-builder/object-types/publish')
    expect(init?.method).toBe('POST')
    expect(init?.body).toBeUndefined()
  })

  test('indexes documents through the public rag-index route without a client-side record lookup', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-123')
    await client.indexDocument('DOC-123')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/data/documents/rag-index')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      documentId: 'DOC-123',
      tenantId: 'tenant-123',
    })
  })

  test('reads tenant details through the public management tenant route', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-123')
    await client.getTenant('tenant-123')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-123/management')
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
  })

  test('routes tenant deletion through the public platform router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.deleteTenant('tenant-child')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-child/delete')
    expect(init?.method).toBe('POST')
    expect(init?.body).toBeUndefined()
  })

  test('sends force-hard-purge confirmation when deleting a tenant permanently', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.deleteTenant('tenant-child', { forceHardPurge: true })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-child/delete')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      forceHardPurge: true,
      confirmationTenantId: 'tenant-child',
      reason: 'eai tenant delete --force-hard-purge',
    })
  })

  test('hard purges one immediate child through the exact parent-authorized route and header', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      id: 'tenant-child', parentTenantId: 'tenant-parent', status: 'hard_purged',
    }), { status: 200 }))
    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')

    await client.deleteTenant('tenant-child', {
      parentTenantId: 'tenant-parent',
      forceHardPurge: true,
      reason: 'Disposable QA child cleanup',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-parent/children/tenant-child/delete')
    expect(init?.method).toBe('POST')
    expect(new Headers(init?.headers).get('X-Tenant-Id')).toBe('tenant-parent')
    expect(JSON.parse(String(init?.body))).toEqual({
      forceHardPurge: true,
      confirmationTenantId: 'tenant-child',
      reason: 'Disposable QA child cleanup',
    })
  })

  test.each([
    { parentTenantId: 'tenant-child', forceHardPurge: true, scope: 'tenant-child' },
    { parentTenantId: 'tenant-parent', forceHardPurge: false, scope: 'tenant-parent' },
    { parentTenantId: 'tenant-parent', forceHardPurge: true, scope: 'another-tenant' },
    { parentTenantId: 'system', forceHardPurge: true, scope: 'system' },
    { parentTenantId: '', forceHardPurge: true, scope: '' },
  ])('rejects unsafe parent delete arguments before credentials or fetch: %j', async options => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const token = vi.mocked(getAccessToken)
    token.mockClear()
    const client = new PlatformAPIClient('https://example.test', options.scope)

    await expect(client.deleteTenant('tenant-child', options)).rejects.toThrow(/Parent-authorized deletion/)
    expect(token).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('routes child tenant admin bootstrap through the public platform router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.bootstrapChildTenantAdmin('tenant-parent', 'tenant-child', {
      userOid: 'user-oid',
      userEmail: 'user@example.com',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-parent/children/tenant-child/bootstrap-admin')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      userOid: 'user-oid',
      userEmail: 'user@example.com',
    })
  })

  test('lists child tenants through the public platform router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ children: [] }), { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.listTenantChildren('tenant-parent', {
      includeDescendants: true,
      limit: 100,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe(
      'https://example.test/v4/platform/tenants/tenant-parent/children?include_descendants=true&limit=100',
    )
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
  })

  test('invites tenant members through the public platform member route', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.inviteTenantMember('tenant-child', {
      email: 'poppy@example.com',
      role: 'tenant-admin',
      firstName: 'Poppy',
      lastName: 'Lucas',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-child/members/invite')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      email: 'poppy@example.com',
      role: 'tenant-admin',
      firstName: 'Poppy',
      lastName: 'Lucas',
    })
  })

  test('invites tenant members with a role definition id without adding a default role', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.inviteTenantMember('tenant-child', {
      email: 'poppy@example.com',
      roleDefinitionId: 'role-definition-123',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-child/members/invite')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      email: 'poppy@example.com',
      roleDefinitionId: 'role-definition-123',
    })
  })

  test('lists tenant members through the public platform member route', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.listTenantMembers('tenant-child', {
      page: 2,
      limit: 50,
      sort: 'email',
      search: 'poppy@example.com',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-child/members?page=2&limit=50&sort=email&search=poppy%40example.com')
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
  })

  test('lists tenant role definitions through the public platform member route', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.listTenantRoleDefinitions('tenant-child')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-child/role-definitions')
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
  })

  test('looks up users and memberships through tenant-scoped public platform routes', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.lookupUserByEmail('tenant-child', 'jane@example.com')
    await client.getUserMemberships('tenant-child', 'user-123')

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://example.test/v4/platform/tenants/tenant-child/users/by-email?email=jane%40example.com',
      expect.objectContaining({ method: 'GET' }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://example.test/v4/platform/tenants/tenant-child/users/user-123/memberships',
      expect.objectContaining({ method: 'GET' }),
    )
  })

  test('updates tenant member role through the public platform member route', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.updateTenantMemberRole('tenant-child', 'user-123', {
      role: 'tenant-admin',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-child/members/user-123/roles')
    expect(init?.method).toBe('PATCH')
    expect(JSON.parse(String(init?.body))).toEqual({
      role: 'tenant-admin',
    })
  })

  test('creates a child tenant without homeRegion so it inherits its parent region', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 201 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.createTenant({
      name: 'Elevate',
      slug: 'elevate',
      parent: 'tenant-parent',
      usecase: 'generic',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-parent/children')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      displayName: 'Elevate',
      slug: 'elevate',
      usecase: 'generic',
    })
  })

  test('forwards domain when creating a child tenant', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 201 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.createTenant({
      name: 'Elevate',
      slug: 'elevate',
      parent: 'tenant-parent',
      domain: 'elevate.example.com',
      usecase: 'generic',
      industry: 'saas',
      starterTemplate: 'eai-app-template',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-parent/children')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      displayName: 'Elevate',
      slug: 'elevate',
      domain: 'elevate.example.com',
      usecase: 'generic',
      industry: 'saas',
      starterTemplate: 'eai-app-template',
    })
  })

  test('sends homeRegion only when creating a root tenant', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 201 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.createTenant({
      name: 'Elevate',
      slug: 'elevate',
      usecase: 'generic',
      homeRegion: 'eu',
    })

    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://example.test/v4/platform/tenants')
    expect(JSON.parse(String(init?.body))).toEqual({
      displayName: 'Elevate',
      slug: 'elevate',
      usecase: 'generic',
      homeRegion: 'eu',
    })
  })

  test('creates apps through the public company app route', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 201 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.createTenantApp('tenant-parent', {
      appDisplayName: 'DEF',
      verticalKey: 'def',
      parentTenantId: 'tenant-def',
      childTenantDisplayName: 'IJK',
      source: 'eai-cli',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant-parent/apps')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      appDisplayName: 'DEF',
      verticalKey: 'def',
      parentTenantId: 'tenant-def',
      childTenantDisplayName: 'IJK',
      source: 'eai-cli',
    })
  })

  test('gives only receipt-bound app creation a 90s ceiling without retrying the POST', async () => {
    const token = `header.${Buffer.from(JSON.stringify({ oid: 'exact-create-actor' })).toString('base64url')}.signature`
    vi.mocked(getAccessToken).mockResolvedValueOnce(token).mockResolvedValueOnce(token)
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"docs":[]}'))
    const client = new PlatformAPIClient('http://localhost:18000', 'tenant-parent')
    const capture = vi.fn()

    await client.createTenantApp('tenant-parent', { appDisplayName: 'App', verticalKey: 'app' }, capture)
    await client.listResources('tenant-vertical-enrollment', { where: { verticalKey: 'app' } }, capture)

    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([
      INIT_APP_CREATE_REQUEST_TIMEOUT_MS,
      MANAGED_PUBLIC_REQUEST_TIMEOUT_MS,
    ])
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET'])
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error', signal: expect.any(AbortSignal) })
  })

  test('a timed-out create POST is not retried or converted into a read acknowledgement', async () => {
    const token = `header.${Buffer.from(JSON.stringify({ oid: 'exact-create-actor' })).toString('base64url')}.signature`
    vi.mocked(getAccessToken).mockResolvedValueOnce(token)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const signal = init?.signal
      if (!signal) throw new Error('The exact create request must carry a deadline')
      return await new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    const client = new PlatformAPIClient('http://localhost:18000', 'tenant-parent', { managedRequestTimeoutMs: 20 })
    const capture = vi.fn()

    let failure: unknown
    try {
      await client.createTenantApp('tenant-parent', { appDisplayName: 'App', verticalKey: 'app' }, capture)
    } catch (error) {
      failure = error
    }
    expect(isManagedPublicRequestTimeout(failure)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST')
    expect(capture).toHaveBeenCalledExactlyOnceWith({ publicApiUrl: 'http://localhost:18000', actorId: 'exact-create-actor' })
  })

  test('init acknowledgement captures the exact refreshed bearer actor once, without an identity read', async () => {
    const token = `header.${Buffer.from(JSON.stringify({ oid: 'actual-request-actor' })).toString('base64url')}.signature`
    const acquire = vi.mocked(getAccessToken)
    acquire.mockClear(); acquire.mockResolvedValueOnce(token)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 201 }))
    const capture = vi.fn()
    await new PlatformAPIClient('http://localhost:18000', 'parent', { publicRequestRedirect: 'follow' })
      .createTenantApp('parent', { appDisplayName: 'App', verticalKey: 'app' }, capture)
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(capture).toHaveBeenCalledExactlyOnceWith({ publicApiUrl: 'http://localhost:18000', actorId: 'actual-request-actor' })
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error', signal: expect.any(AbortSignal), headers: { Authorization: `Bearer ${token}` } })
    expect(JSON.stringify(capture.mock.calls)).not.toContain(token)
  })

  test('ordinary listResources keeps its query, redirect option and single token acquisition without a receipt deadline', async () => {
    const acquire = vi.mocked(getAccessToken)
    acquire.mockClear()
    const deadline = vi.spyOn(AbortSignal, 'timeout')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"docs":[]}'))
    await new PlatformAPIClient('https://example.test/public', 'parent', { publicRequestRedirect: 'manual' })
      .listResources('tenant_vertical_enrollment', { page: 2, limit: 17, sort: '-createdAt', where: { verticalKey: 'a+b' } })
    expect(acquire).toHaveBeenCalledTimes(1); expect(fetchMock).toHaveBeenCalledTimes(1)
    const [input, init] = fetchMock.mock.calls[0]
    const url = new URL(String(input))
    expect(url.pathname).toBe('/public/v4/data/resources/parent/tenant-vertical-enrollment')
    expect(Object.fromEntries(url.searchParams)).toEqual({ page: '2', limit: '17', sort: '-createdAt', where: JSON.stringify({ verticalKey: 'a+b' }) })
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual', headers: { Authorization: 'Bearer <fixture-access-token>', 'X-Tenant-Id': 'parent' } })
    expect(init?.signal).toBeUndefined(); expect(deadline).not.toHaveBeenCalled()
  })

  test('opted-in init stops slow headers before fetch or authority capture, including late token completion', async () => {
    let finish!: (token: string) => void
    vi.mocked(getAccessToken).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const capture = vi.fn()
    const alive = setInterval(() => {}, 1000)
    try {
      await expect(new PlatformAPIClient('http://localhost:18000', 'parent', { managedRequestTimeoutMs: 25 })
        .createTenantApp('parent', { appDisplayName: 'App' }, capture)).rejects.toMatchObject({ name: 'TimeoutError' })
      finish(`header.${Buffer.from(JSON.stringify({ oid: 'late-actor' })).toString('base64url')}.signature`)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(fetchMock).not.toHaveBeenCalled(); expect(capture).not.toHaveBeenCalled()
    } finally { clearInterval(alive) }
  })

  test('opted-in init body remains within the original request deadline even if its body never settles', async () => {
    vi.mocked(getAccessToken).mockResolvedValueOnce(`header.${Buffer.from(JSON.stringify({ oid: 'actual-actor' })).toString('base64url')}.signature`)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const response = new Response('{}')
      vi.spyOn(response, 'text').mockImplementation(() => new Promise(() => {}))
      return response
    })
    const capture = vi.fn()
    const alive = setInterval(() => {}, 1000)
    try {
      const response = await new PlatformAPIClient('http://localhost:18000', 'parent', { managedRequestTimeoutMs: 25 })
        .createTenantApp('parent', { appDisplayName: 'App' }, capture)
      await expect(readManagedPublicResponseText(response)).rejects.toMatchObject({ name: 'TimeoutError' })
      expect(fetchMock).toHaveBeenCalledTimes(1); expect(capture).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true)
    } finally { clearInterval(alive) }
  })

  test('opted-in selection captures its exact bearer with one enrollment GET and no create', async () => {
    const token = `header.${Buffer.from(JSON.stringify({ oid: 'selected-actor' })).toString('base64url')}.signature`
    const acquire = vi.mocked(getAccessToken)
    acquire.mockClear(); acquire.mockResolvedValueOnce(token)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"docs":[]}'))
    const capture = vi.fn()
    await new PlatformAPIClient('http://localhost:18000', 'parent').listResources('tenant-vertical-enrollment', { where: { verticalKey: 'app' } }, capture)
    expect(acquire).toHaveBeenCalledTimes(1); expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('GET')
    expect(capture).toHaveBeenCalledExactlyOnceWith({ publicApiUrl: 'http://localhost:18000', actorId: 'selected-actor' })
  })

  test('missing actor and unsafe init gateway fail before the next provider call, without fallback', async () => {
    const acquire = vi.mocked(getAccessToken)
    acquire.mockClear()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
    const capture = vi.fn()
    await expect(new PlatformAPIClient('https://user:secret@example.test', 'parent').createTenantApp('parent', { appDisplayName: 'App' }, capture)).rejects.toThrow(/gateway/)
    expect(acquire).not.toHaveBeenCalled()
    acquire.mockResolvedValueOnce(`header.${Buffer.from(JSON.stringify({ sub: 'not-an-oid' })).toString('base64url')}.signature`)
    await expect(new PlatformAPIClient('http://localhost:18000', 'parent').createTenantApp('parent', { appDisplayName: 'App' }, capture)).rejects.toThrow(/oid/)
    expect(acquire).toHaveBeenCalledTimes(1); expect(fetchMock).not.toHaveBeenCalled(); expect(capture).not.toHaveBeenCalled()
  })

  test('registers source-unknown app repositories through the public platform router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-parent')
    await client.registerSourceUnknownApp('tenant-parent', 'rates-review', {
      repoOwner: 'enterpriseaigroup',
      repoName: 'rates-review',
      repoUrl: 'https://github.com/enterpriseaigroup/rates-review',
      defaultBranch: 'main',
      workflowPath: '.github/workflows/eai-app.yml',
      ref: 'refs/heads/main',
      commitSha: 'abcdef1234567890',
      configPath: 'src/eai.config/index.ts',
      runtimePath: 'src/eai.runtime.ts',
      sourceMode: 'source-unknown',
      schemaProvenance: {
        templateVersion: 'eai.generated_app_config.v1',
        baseTemplateSha: '483c609cd974fa732c8ccb5ce37855911f881d76',
        schemaDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        validatorDigest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      },
      validationSummary: { status: 'registered_by_cli' },
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-parent/apps/rates-review/source-unknown/register')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      repoOwner: 'enterpriseaigroup',
      repoName: 'rates-review',
      repoUrl: 'https://github.com/enterpriseaigroup/rates-review',
      defaultBranch: 'main',
      workflowPath: '.github/workflows/eai-app.yml',
      ref: 'refs/heads/main',
      commitSha: 'abcdef1234567890',
      configPath: 'src/eai.config/index.ts',
      runtimePath: 'src/eai.runtime.ts',
      sourceMode: 'source-unknown',
      schemaProvenance: {
        templateVersion: 'eai.generated_app_config.v1',
        baseTemplateSha: '483c609cd974fa732c8ccb5ce37855911f881d76',
        schemaDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        validatorDigest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      },
      validationSummary: { status: 'registered_by_cli' },
    })
  })

  test('registers observed-only source-unknown app adoption metadata', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-parent')
    await client.registerSourceUnknownApp('tenant-parent', 'rates-review', {
      repoOwner: 'enterpriseaigroup',
      repoName: 'rates-review',
      repoUrl: 'https://github.com/enterpriseaigroup/rates-review',
      defaultBranch: 'main',
      workflowPath: '.github/workflows/eai-app.yml',
      ref: 'refs/heads/main',
      commitSha: 'abcdef1234567890',
      configPath: 'src/eai.config/index.ts',
      runtimePath: 'src/eai.runtime.ts',
      sourceMode: 'source-unknown',
      adoptionMode: 'adopted-observed',
      observedDeployment: {
        environment: 'production',
        activeUrl: 'https://rates.example.com',
        status: 'adopted_observed',
        observedAt: '2026-07-02T00:00:00.000Z',
        deploymentId: 'aca-revision-42',
      },
      validationSummary: {
        status: 'adopted_observed_by_cli',
        destructiveOperationsBlocked: true,
      },
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-parent/apps/rates-review/source-unknown/register')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      repoOwner: 'enterpriseaigroup',
      repoName: 'rates-review',
      repoUrl: 'https://github.com/enterpriseaigroup/rates-review',
      defaultBranch: 'main',
      workflowPath: '.github/workflows/eai-app.yml',
      ref: 'refs/heads/main',
      commitSha: 'abcdef1234567890',
      configPath: 'src/eai.config/index.ts',
      runtimePath: 'src/eai.runtime.ts',
      sourceMode: 'source-unknown',
      adoptionMode: 'adopted-observed',
      observedDeployment: {
        environment: 'production',
        activeUrl: 'https://rates.example.com',
        status: 'adopted_observed',
        observedAt: '2026-07-02T00:00:00.000Z',
        deploymentId: 'aca-revision-42',
      },
      validationSummary: {
        status: 'adopted_observed_by_cli',
        destructiveOperationsBlocked: true,
      },
    })
  })

  test('issues source-unknown workflow setup through the public platform router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-parent')
    await client.setupSourceUnknownWorkflow('tenant-parent', 'rates-review', {
      environment: 'preview',
      workflowPath: '.github/workflows/eai-app.yml',
      ref: 'refs/heads/main',
      commitSha: 'abcdef1234567890',
      configHash: 'sha256:config',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-parent/apps/rates-review/source-unknown/workflow-setup')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      environment: 'preview',
      workflowPath: '.github/workflows/eai-app.yml',
      ref: 'refs/heads/main',
      commitSha: 'abcdef1234567890',
      configHash: 'sha256:config',
    })
  })

  test('submits source-unknown workflow evidence through the public platform router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-parent')
    await client.submitSourceUnknownWorkflowEvidence('tenant-parent', 'rates-review', {
      operationId: 'source-unknown-op',
      nonce: 'nonce-token',
      environment: 'preview',
      workflowPath: '.github/workflows/eai-app.yml',
      ref: 'refs/heads/main',
      commitSha: 'a'.repeat(40),
      configHash: `sha256:${'e'.repeat(64)}`,
      artifactDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      imageDigest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      imageArtifact: { id: '98765', name: 'eai-generated-app-image', archiveDigest: `sha256:${'f'.repeat(64)}` },
      schemaProvenance: { templateVersion: '1', baseTemplateSha: 'b'.repeat(40), schemaDigest: `sha256:${'c'.repeat(64)}`, validatorDigest: `sha256:${'d'.repeat(64)}` },
      workflowRun: { id: '123456789', attempt: 1 },
      validationSummary: { status: 'passed' },
    }, 'github-oidc-token')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-parent/apps/rates-review/source-unknown/workflow-evidence')
    expect(init?.method).toBe('POST')
    expect(init?.headers).toEqual(expect.objectContaining({
      Authorization: 'Bearer github-oidc-token',
    }))
    expect(JSON.parse(String(init?.body))).toEqual({
      operationId: 'source-unknown-op',
      nonce: 'nonce-token',
      environment: 'preview',
      workflowPath: '.github/workflows/eai-app.yml',
      ref: 'refs/heads/main',
      commitSha: 'a'.repeat(40),
      configHash: `sha256:${'e'.repeat(64)}`,
      artifactDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      imageDigest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      imageArtifact: { id: '98765', name: 'eai-generated-app-image', archiveDigest: `sha256:${'f'.repeat(64)}` },
      schemaProvenance: { templateVersion: '1', baseTemplateSha: 'b'.repeat(40), schemaDigest: `sha256:${'c'.repeat(64)}`, validatorDigest: `sha256:${'d'.repeat(64)}` },
      workflowRun: { id: '123456789', attempt: 1 },
      validationSummary: { status: 'passed' },
    })
  })

  test('bootstraps a source-unknown runtime with the exact operation and explicit target', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-parent')
    await client.bootstrapSourceUnknownRuntime('tenant-parent', 'rates-review', 'preview', 'source-unknown-op', 'tenant-runtime')
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-parent/apps/rates-review/environments/preview/runtime-bootstrap')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ sourceOperationId: 'source-unknown-op', targetTenantId: 'tenant-runtime', sourceMode: 'source-unknown' })
  })

  test('requests source-unknown deployment handoff through the public platform router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 202 }))

    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-parent')
    await client.requestSourceUnknownDeployment('tenant-parent', 'rates-review', {
      operationId: 'source-unknown-op',
      environment: 'preview',
      repoOwner: 'enterpriseaigroup',
      repoName: 'rates-review',
      workflowPath: '.github/workflows/eai-app.yml',
      ref: 'refs/heads/main',
      commitSha: 'abcdef1234567890',
      workflowRunId: '123456789',
      configHash: 'sha256:config',
      artifactDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      imageDigest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      deploymentTarget: {
        kind: 'tenantinfra',
        releaseChannel: 'preview',
      },
      validationSummary: {
        status: 'deployment_requested_by_cli',
        requiresTenantInfra: true,
      },
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-parent/apps/rates-review/source-unknown/deploy')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      operationId: 'source-unknown-op',
      environment: 'preview',
      repoOwner: 'enterpriseaigroup',
      repoName: 'rates-review',
      workflowPath: '.github/workflows/eai-app.yml',
      ref: 'refs/heads/main',
      commitSha: 'abcdef1234567890',
      workflowRunId: '123456789',
      configHash: 'sha256:config',
      artifactDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      imageDigest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      deploymentTarget: {
        kind: 'tenantinfra',
        releaseChannel: 'preview',
      },
      validationSummary: {
        status: 'deployment_requested_by_cli',
        requiresTenantInfra: true,
      },
    })
  })

  test('bounds source-unknown deployment handoff to runtime-setup ceiling while respecting tighter budgets (3814-deploy-retry-timeout:AC-1)', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 202 }))
    const payload = {
      operationId: 'source-unknown-op',
      targetTenantId: 'tenant-runtime',
      environment: 'preview',
    }

    const defaultClient = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-parent')
    const wideClient = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-parent', {
      managedRequestTimeoutMs: 900_000,
    })
    const tightClient = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-parent', {
      managedRequestTimeoutMs: 45_000,
    })

    await defaultClient.requestSourceUnknownDeployment('tenant-parent', 'rates-review', payload)
    await wideClient.requestSourceUnknownDeployment('tenant-parent', 'rates-review', payload)
    await tightClient.requestSourceUnknownDeployment('tenant-parent', 'rates-review', payload)
    await wideClient.requestSourceUnknownDeployment('tenant-parent', 'rates-review', payload, 12_000)

    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([
      MANAGED_RUNTIME_SETUP_TIMEOUT_MS,
      MANAGED_RUNTIME_SETUP_TIMEOUT_MS,
      45_000,
      12_000,
    ])
  })

  test('aborts a hung source-unknown deployment handoff as a managed request timeout (3814-deploy-retry-timeout:AC-1)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const signal = init?.signal
      if (!signal) throw new Error('A managed deadline signal is required')
      const alive = setInterval(() => {}, 1000)
      try {
        return await new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      } finally { clearInterval(alive) }
    })

    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-parent', {
      managedRequestTimeoutMs: 25,
    })
    let error: unknown
    try {
      await client.requestSourceUnknownDeployment('tenant-parent', 'rates-review', {
        operationId: 'source-unknown-op',
        targetTenantId: 'tenant-runtime',
        environment: 'preview',
      })
    } catch (caught) {
      error = caught
    }
    expect(isManagedPublicRequestTimeout(error)).toBe(true)
  })

  test('reads latest source-unknown deployment handoff status through the public platform router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-parent')
    await client.getLatestSourceUnknownDeployment('tenant-parent', 'rates-review')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe('https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-parent/apps/rates-review/source-unknown/deployments/latest')
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
  })

  test('3881-source-unknown-status-target:AC-1 reads latest source-unknown deployment status for an explicit runtime target tenant', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-parent')
    await client.getLatestSourceUnknownDeployment('tenant-parent', 'rates-review', 'runtime/child 1')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-parent/apps/rates-review/source-unknown/deployments/latest?targetTenantId=runtime%2Fchild%201')
    expect(init?.method).toBe('GET')
  })

  test('reads one exact source-unknown operation with the authorized target tenant', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', 'tenant-parent')
    await client.getSourceUnknownOperation(
      'tenant-parent',
      'rates-review',
      'source-unknown-abc123',
      'tenant-runtime',
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe(
      'https://test-api.au.myenterprise.ai/public/v4/platform/tenants/tenant-parent/apps/rates-review/source-unknown/operations/source-unknown-abc123?targetTenantId=tenant-runtime',
    )
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
  })

  test('creates app provisioning jobs through the public company app route', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 202 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.createAppProvisioningJob('planning-portal')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]

    expect(String(url)).toBe(
      'https://example.test/v4/platform/tenants/tenant-parent/apps/planning-portal/provisioning-jobs',
    )
    expect(init?.method).toBe('POST')
    expect(init?.body).toBeUndefined()
    expect(new Headers(init?.headers).get('X-Tenant-Id')).toBe('tenant-parent')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  test('reads the exact app provisioning job with company authority, encoded identifiers and runtime query', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
    const client = new PlatformAPIClient('https://example.test', 'tenant/parent')
    await client.getAppProvisioningJob('planning/portal', 'app-prov/exact', 'runtime/child', 1250)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://example.test/v4/platform/tenants/tenant%2Fparent/apps/planning%2Fportal/provisioning-jobs/app-prov%2Fexact?targetTenantId=runtime%2Fchild')
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(init?.redirect).toBe('error')
    expect(new Headers(init?.headers).get('X-Tenant-Id')).toBe('tenant/parent')
    expect(timeout).toHaveBeenCalledWith(1250)
  })

  test('keeps the app provisioning read deadline active through a hung response body', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const signal = init?.signal
      if (!signal) throw new Error('Provisioning reads require a deadline')
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        const alive = setInterval(() => {}, 1000)
        signal.addEventListener('abort', () => { clearInterval(alive); controller.error(signal.reason) }, { once: true })
      } })
      return new Response(body)
    })
    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    const response = await client.getAppProvisioningJob('planning-portal', 'app-prov-owned', 'runtime-child', 25)
    let error: unknown
    try { await readManagedPublicResponseText(response) } catch (caught) { error = caught }
    expect(isManagedPublicRequestTimeout(error)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })

  test('binds a parent app provisioning job to the runtime child and reads its exact job', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')

    await client.createAppProvisioningJob('planning-portal', 'tenant-child')
    await client.getAppProvisioningJob('planning-portal', 'job-123', 'tenant-child')

    expect(fetchMock).toHaveBeenNthCalledWith(1,
      'https://example.test/v4/platform/tenants/tenant-parent/apps/planning-portal/provisioning-jobs',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ targetTenantId: 'tenant-child' }) }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(2,
      'https://example.test/v4/platform/tenants/tenant-parent/apps/planning-portal/provisioning-jobs/job-123?targetTenantId=tenant-child',
      expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) }),
    )
  })

  test('binds a parent app provisioning job to the runtime child and reads its exact job', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')

    await client.createAppProvisioningJob('planning-portal', 'tenant-child')
    await client.getAppProvisioningJob('planning-portal', 'job-123', 'tenant-child')

    expect(fetchMock).toHaveBeenNthCalledWith(1,
      'https://example.test/v4/platform/tenants/tenant-parent/apps/planning-portal/provisioning-jobs',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ targetTenantId: 'tenant-child' }) }),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(2,
      'https://example.test/v4/platform/tenants/tenant-parent/apps/planning-portal/provisioning-jobs/job-123?targetTenantId=tenant-child',
      expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) }),
    )
  })

  test('posts capability evaluation requests to the public capability router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({
        outcome: 'allow',
        reasonCode: 'allowed',
        reasonMessage: 'Capability is included in the current plan.',
      }), { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    const result = await client.evaluateCapability({
      tenantId: 'tenant-parent',
      targetCapability: 'child-tenants',
      requestedOperation: 'create',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://example.test/v4/platform/capabilities/evaluate')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      tenant_id: 'tenant-parent',
      target_capability: 'child-tenants',
      requested_operation: 'create',
    })
    expect(result.outcome).toBe('allow')
  })

  test('gets runtime workflow status from the public workflow router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({
        workflow_key: 'strategy-monitor',
        tenant_id: 'tenant-parent',
        status: 'operator_required',
        reason_code: 'runtime_workflow_not_bound',
        reason_message: 'Workflow is not bound.',
      }), { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    const result = await client.getRuntimeWorkflowStatus('strategy-monitor')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe(
      'https://example.test/v4/workflows/runtime/strategy-monitor/status?tenant_id=tenant-parent',
    )
    expect(init?.method).toBe('GET')
    expect(result.status).toBe('operator_required')
    expect(result.reasonCode).toBe('runtime_workflow_not_bound')
  })

  test('gets builder readiness with repeated workflow key query params', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({
        tenant_id: 'tenant-parent',
        status: 'operator_required',
        checks: [
          {
            key: 'tenant-access',
            status: 'available',
            reason_code: 'tenant_access_allowed',
            reason_message: 'Tenant is available.',
          },
        ],
      }), { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    const result = await client.getBuilderReadiness({
      workflowKeys: ['strategy-monitor', 'advisory'],
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe(
      'https://example.test/v4/integrations/builder/readiness?tenant_id=tenant-parent&workflow_keys=strategy-monitor&workflow_keys=advisory',
    )
    expect(init?.method).toBe('GET')
    expect(result.checks[0]?.key).toBe('tenant-access')
  })

  test('posts runtime workflow requests to the public workflow router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({
        request_id: 'rwf_123',
        workflow_key: 'strategy-monitor',
        tenant_id: 'tenant-parent',
        status: 'operator_required',
        reason_code: 'runtime_workflow_operator_required',
        reason_message: 'Operator required.',
      }), { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    const result = await client.requestRuntimeWorkflow({
      workflowKey: 'strategy-monitor',
      reason: 'CEO strategy cockpit',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://example.test/v4/workflows/runtime-requests')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      tenant_id: 'tenant-parent',
      workflow_key: 'strategy-monitor',
      reason: 'CEO strategy cockpit',
    })
    expect(result.requestId).toBe('rwf_123')
  })

  test('posts chat requests with PublicAPI conversation id', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.streamChat('workflow-1', 'analyze-process', 'Hello', 'conv-123', { topic: 'onboarding' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://example.test/v4/ai/chat/stream/tenant-parent/workflow-1/analyze-process')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      message: 'Hello',
      conversation_id: 'conv-123',
      params: { topic: 'onboarding' },
    })
  })

  test('posts non-streaming chat requests with PublicAPI conversation id', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.sendChat('workflow-1', 'analyze-process', 'Hello', 'conv-123', { topic: 'onboarding' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://example.test/v4/ai/chat/tenant-parent/workflow-1/analyze-process')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      message: 'Hello',
      conversation_id: 'conv-123',
      params: { topic: 'onboarding' },
    })
  })

  test('calls arbitrary allowed PublicAPI V4 paths through the guarded request helper', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await client.requestPublicApi('/v4/geo/resolve-location', {
      method: 'POST',
      body: { query: 'Copenhagen' },
      params: { locale: 'da-DK' },
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://example.test/v4/geo/resolve-location?locale=da-DK')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ query: 'Copenhagen' })
  })

  test('rejects non-v4 paths in the public request helper', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await expect(client.requestPublicApi('/orchestrate', { method: 'POST' }))
      .rejects
      .toThrow('Only PublicAPI V4 paths are supported')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('rotates Entra app secrets through the public provision router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({
        client_id: 'client-1',
        client_secret: '<fixture-client-secret>',
        tenant_id: 'tenant-parent',
        expires_at: '2026-12-31T00:00:00Z',
      }), { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    const result = await client.rotateEntraAppSecret({
      tenantId: 'tenant-parent',
      clientId: 'client-1',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://example.test/v4/platform/provisioning/entra-apps/client-1/rotate-secret')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ tenant_id: 'tenant-parent' })
    expect(result.clientSecret).toBe('<fixture-client-secret>')
  })

  const localSigninBinding = { runtimeTenantId: 'runtime', enrollmentOwnerTenantId: 'company', enrollmentId: 'enrollment', appKey: 'my-app' }
  const nativeLocalSignin = { registrationId: '11111111-1111-4111-8111-111111111111', version: 1, stage: 'ready' }
  const issuedKey = '22222222-2222-4222-8222-222222222222'

  const serverReceipts = createRequire(import.meta.url)('../fixtures/local-signin-server-receipts.json') as {
    binding: { runtimeTenantId: string; enrollmentOwnerTenantId: string; enrollmentId: string; appKey: string };
    cases: { id: string; clientId: string; objectId: string; localSignin: Record<string, unknown> }[];
  }

  test.each(serverReceipts.cases)('accepts actual native/Admin/Public serialized receipt $id', async row => {
    const pins = serverReceipts.binding
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      app_name: pins.appKey, tenant_id: pins.runtimeTenantId, client_id: row.clientId, objectId: row.objectId,
      client_secret: null, existing: true, localSignin: row.localSignin,
      signin_completeness: { graph_perms_added: true, publicapi_perms_added: true, consent_granted: true,
        publicapi_preauthorized: true, signin_flow_bound: true, signin_ready: true },
    }), { status: 200 }))
    const result = await new PlatformAPIClient('https://example.test', pins.runtimeTenantId).provisionEntraApp({
      tenantId: pins.runtimeTenantId, appName: pins.appKey, redirectUris: [], localSigninBinding: pins,
    })
    const { providerOperation: _operation, ...acknowledgement } = row.localSignin
    expect(result.localSignin).toEqual(row.localSignin.stage === 'blocked' ? row.localSignin : acknowledgement)
    expect(result.clientSecret).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test.each(serverReceipts.cases.filter(row => row.localSignin.stage === 'credential-issued'))(
    'accepts actual native/Admin/Public credential acknowledgement $id', async row => {
      const pins = serverReceipts.binding
      const reissue = row.localSignin.providerOperation === 'credential-reissue'
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
        app_name: pins.appKey, tenant_id: pins.runtimeTenantId, client_id: row.clientId,
        client_secret: '<controlled-once-wire-fixture>', credentialKeyId: row.localSignin.credentialKeyId,
        localSignin: row.localSignin,
      }), { status: 200 }))
      const result = await new PlatformAPIClient('https://example.test', pins.runtimeTenantId).rotateEntraAppSecret({
        tenantId: pins.runtimeTenantId, appName: pins.appKey, clientId: row.clientId, localSigninBinding: pins,
        reissue, ...(reissue ? { expectedCredentialKeyId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' } : {}),
      })
      expect(result.localSignin?.credentialKeyId).toBe(row.localSignin.credentialKeyId)
      expect(result.clientSecret).toBe('<controlled-once-wire-fixture>')
      expect(fetchMock).toHaveBeenCalledTimes(1)
    },
  )

  test.each([false, true])('scoped identity errors retain only the actual canonical native reference (nested %s)', async nested => {
    const safe = { error: 'CIAM_USER_FLOW_CAPACITY_EXCEEDED', message: 'PRIVATE provider credential /internal/graph',
      details: { registrationId: nativeLocalSignin.registrationId, supportReference: issuedKey, secret: 'PRIVATE' } }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(nested ? { detail: safe } : safe), { status: 409 }))
    const error = await new PlatformAPIClient('https://example.test', 'runtime').provisionEntraApp({
      tenantId: 'runtime', appName: 'my-app', redirectUris: [], localSigninBinding,
    }).catch(value => value)
    expect(error).toMatchObject({ serverCode: safe.error, registrationId: nativeLocalSignin.registrationId, supportReference: issuedKey })
    expect(error.rawBody).toBeUndefined()
    expect(error.serverMessage).toBeUndefined()
    expect(JSON.stringify(error)).not.toContain('PRIVATE')
  })

  test.each([undefined, null, 123, 'req-invented', 'https://private.example/PRIVATE', 'ABCDEFAB-1234-4ABC-8DEF-ABCDEFABCDEF'])
  ('scoped identity errors do not invent or normalize a native registration reference: %j', async registrationId => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: 'APP_LOCAL_SECRET_OUTCOME_UNKNOWN',
      message: 'PRIVATE provider data', details: { registrationId } }), { status: 503 }))
    const error = await new PlatformAPIClient('https://example.test', 'runtime').rotateEntraAppSecret({
      tenantId: 'runtime', appName: 'my-app', clientId: 'native-client', localSigninBinding, reissue: false,
    }).catch(value => value)
    expect(error.serverCode).toBe('APP_LOCAL_SECRET_OUTCOME_UNKNOWN')
    expect(error.registrationId).toBeUndefined()
    expect(JSON.stringify(error)).not.toContain('PRIVATE')
  })

  test('scoped Entra provision carries every native enrollment pin without requesting a credential', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      appName: 'my-app', tenantId: 'runtime', clientId: 'native-client', objectId: '33333333-3333-4333-8333-333333333333',
      clientSecret: null, existing: false, localSignin: nativeLocalSignin,
    }), { status: 200 }))
    const result = await new PlatformAPIClient('https://example.test', 'runtime').provisionEntraApp({
      tenantId: 'runtime', appName: 'my-app', redirectUris: [], idempotent: true, localSigninBinding,
    })
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      tenant_id: 'runtime', app_name: 'my-app', require_app_binding: true, localSigninBinding,
    })
    expect(result).toMatchObject({ localSignin: nativeLocalSignin, objectId: '33333333-3333-4333-8333-333333333333', clientSecret: null })
  })

  test.each([
    { stage: 'blocked', version: 2, providerOperation: 'credential-issue', failureCode: 'APP_IDENTITY_PROVIDER_REJECTED' },
    { stage: 'blocked', version: 3, providerOperation: 'credential-reissue', failureCode: 'APP_IDENTITY_PROVIDER_REJECTED', credentialKeyId: issuedKey },
  ])('scoped Entra provision preserves a positively rejected credential attempt without inventing a key: %j', async receipt => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      appName: 'my-app', tenantId: 'runtime', clientId: 'native-client', objectId: '33333333-3333-4333-8333-333333333333',
      clientSecret: null, localSignin: { ...nativeLocalSignin, ...receipt },
    }), { status: 200 }))
    const result = await new PlatformAPIClient('https://example.test', 'runtime').provisionEntraApp({
      tenantId: 'runtime', appName: 'my-app', redirectUris: [], localSigninBinding,
    })
    expect(result.localSignin).toEqual({ ...nativeLocalSignin, ...receipt })
  })

  test.each([
    { ...localSigninBinding, runtimeTenantId: 'crossed' },
    { ...localSigninBinding, appKey: 'crossed' },
    { ...localSigninBinding, enrollmentId: '' },
    { ...localSigninBinding, enrollmentOwnerTenantId: '' },
  ])('scoped Entra provisioning refuses incomplete/crossed pins before fetch: %j', async pins => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    await expect(new PlatformAPIClient('https://example.test', 'runtime').provisionEntraApp({
      tenantId: 'runtime', appName: 'my-app', redirectUris: [], localSigninBinding: pins,
    })).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test.each([
    { stage: 'ready', version: 0 },
    { stage: 'ready', version: Number.MAX_SAFE_INTEGER + 1 },
    { stage: 'configuring', version: 1 },
    { stage: 'credential-issued', version: 1 },
    { stage: 'ready', version: 1, credentialKeyId: issuedKey, providerOperation: 'credential-issue' },
    { stage: 'ready', version: 1, credentialKeyId: 'malformed-key' },
    { stage: 'ready', version: 1, providerOperation: null },
    { stage: 'credential-issued', version: 7, credentialKeyId: issuedKey, providerOperation: 'signin-configure' },
    { stage: 'blocked', version: 1, failureCode: 'APP_IDENTITY_OUTCOME_UNKNOWN', providerOperation: 'credential-issue' },
    { stage: 'blocked', version: 1, failureCode: 'APP_IDENTITY_PROVIDER_REJECTED', providerOperation: 'application-create' },
  ])('scoped Entra provision rejects incomplete/uncertain native identity receipts: %j', async receipt => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      appName: 'my-app', tenantId: 'runtime', clientId: 'native-client', objectId: '33333333-3333-4333-8333-333333333333',
      clientSecret: null, localSignin: { ...nativeLocalSignin, ...receipt },
    }), { status: 200 }))
    await expect(new PlatformAPIClient('https://example.test', 'runtime').provisionEntraApp({
      tenantId: 'runtime', appName: 'my-app', redirectUris: [], localSigninBinding,
    })).rejects.toMatchObject({ statusText: 'Invalid provisioning response' })
  })

  test('scoped Entra rotation carries the fresh native expected key and preserves the issued key receipt', async () => {
    const nextKey = '44444444-4444-4444-8444-444444444444'
    const receipt = { ...nativeLocalSignin, version: 2, stage: 'credential-issued', credentialKeyId: nextKey }
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      app_name: 'my-app', tenant_id: 'runtime', client_id: 'native-client', client_secret: '<fixture-once>',
      credentialKeyId: nextKey, localSignin: receipt,
    }), { status: 200 }))
    const result = await new PlatformAPIClient('https://example.test', 'runtime').rotateEntraAppSecret({
      tenantId: 'runtime', appName: 'my-app', clientId: 'native-client', localSigninBinding,
      reissue: true, expectedCredentialKeyId: issuedKey,
    })
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      tenant_id: 'runtime', app_name: 'my-app', localSigninBinding, reissue: true, expectedCredentialKeyId: issuedKey,
    })
    expect(result).toMatchObject({ credentialKeyId: nextKey, localSignin: receipt })
  })

  test.each([
    { reissue: true },
    { reissue: false, expectedCredentialKeyId: issuedKey },
    { reissue: true, expectedCredentialKeyId: 'guessed-key' },
    { reissue: false, localSigninBinding: { ...localSigninBinding, runtimeTenantId: 'crossed' } },
  ])('invalid scoped Entra rotation authority refuses before fetch: %j', async override => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    await expect(new PlatformAPIClient('https://example.test', 'runtime').rotateEntraAppSecret({
      tenantId: 'runtime', appName: 'my-app', clientId: 'native-client', localSigninBinding, ...override,
    })).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('scoped Entra rotation refuses a secret without a matching native issued-key ACK', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      app_name: 'my-app', tenant_id: 'runtime', client_id: 'native-client', client_secret: '<fixture-once>',
      credentialKeyId: issuedKey, localSignin: { ...nativeLocalSignin, stage: 'credential-issued', credentialKeyId: '44444444-4444-4444-8444-444444444444' },
    }), { status: 200 }))
    await expect(new PlatformAPIClient('https://example.test', 'runtime').rotateEntraAppSecret({
      tenantId: 'runtime', appName: 'my-app', clientId: 'native-client', localSigninBinding, reissue: false,
    })).rejects.toMatchObject({ statusText: 'Invalid secret rotation response' })
  })

  test('passes an existing Entra client id when provisioning should reconcile a local registration', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({
        client_id: 'client-1',
        client_secret: null,
        existing: true,
      }), { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    const result = await client.provisionEntraApp({
      tenantId: 'tenant-parent',
      appName: 'my-app',
      redirectUris: ['http://localhost:3000/api/auth/callback/microsoft-entra-id'],
      existingClientId: 'client-1',
      idempotent: true,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://example.test/v4/platform/provisioning/entra-apps')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      tenant_id: 'tenant-parent',
      app_name: 'my-app',
      redirect_uris: ['http://localhost:3000/api/auth/callback/microsoft-entra-id'],
      existing_client_id: 'client-1',
      idempotent: true,
    })
    expect(result.clientId).toBe('client-1')
    expect(result.existing).toBe(true)
  })

  test.each([null, 'openid', {}, ['openid', 7], ['openid', ''], ['openid', '  ']])(
    'rejects malformed present Entra scopes without dropping entries: %j', async scopes => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
        client_id: 'client-1', client_secret: '<fixture-client-secret>', scopes,
      }), { status: 200 }))
      const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
      await expect(client.provisionEntraApp({ tenantId: 'tenant-parent', appName: 'my-app', redirectUris: [] }))
        .rejects.toMatchObject({ statusText: 'Invalid provisioning response' })
      expect(fetchMock).toHaveBeenCalledOnce()
    },
  )

  test.each([{}, { scopes: [] }, { scopes: ['openid', 'fixture_scope#literal'] }, { scopes: [' openid '] }])(
    'preserves complete Entra scope arrays and absent legacy metadata: %j', async metadata => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ client_id: 'client-1', ...metadata }), { status: 200 }))
      const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
      const result = await client.provisionEntraApp({ tenantId: 'tenant-parent', appName: 'my-app', redirectUris: [] })
      expect(result.scopes).toEqual('scopes' in metadata ? metadata.scopes : [])
    },
  )

  test('deprovisions Entra app registrations through the public provision router', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({
        client_id: 'client-1',
        tenant_id: 'tenant-parent',
        tenant_deauthorization: {
          removed: true,
          already_absent: false,
        },
        app_registration_found: true,
        app_registration_deleted: true,
        app_registration_already_absent: false,
        app_registration_absence_verified: true,
      }), { status: 200 }))

    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    const result = await client.deprovisionEntraApp({
      tenantId: 'tenant-parent',
      clientId: 'client-1',
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('https://example.test/v4/platform/provisioning/entra-apps/client-1')
    expect(init?.method).toBe('DELETE')
    expect(JSON.parse(String(init?.body))).toEqual({
      tenant_id: 'tenant-parent',
      delete_registration: true,
    })
    expect(result.tenantDeauthorization.removed).toBe(true)
    expect(result.appRegistrationDeleted).toBe(true)
    expect(result.appRegistrationAlreadyAbsent).toBe(false)
    expect(result.appRegistrationAbsenceVerified).toBe(true)
  })

  test.each(['snake', 'camel'])('accepts exact verified idempotent Entra deletion with %s receipt fields', async style => {
    const receipt = style === 'snake' ? {
      client_id: 'client-1', tenant_id: 'tenant-parent',
      tenant_deauthorization: { removed: false, already_absent: true },
      app_registration_found: false, app_registration_deleted: false,
      app_registration_already_absent: true, app_registration_absence_verified: true,
    } : {
      clientId: 'client-1', tenantId: 'tenant-parent',
      tenantDeauthorization: { removed: false, alreadyAbsent: true },
      appRegistrationFound: false, appRegistrationDeleted: false,
      appRegistrationAlreadyAbsent: true, appRegistrationAbsenceVerified: true,
    }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(receipt), { status: 200 }))
    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await expect(client.deprovisionEntraApp({ tenantId: 'tenant-parent', clientId: 'client-1' })).resolves.toEqual({
      clientId: 'client-1', tenantId: 'tenant-parent',
      tenantDeauthorization: { removed: false, alreadyAbsent: true },
      appRegistrationFound: false, appRegistrationDeleted: false,
      appRegistrationAlreadyAbsent: true, appRegistrationAbsenceVerified: true,
    })
  })

  test('kept registration is explicitly unverified while runtime deauthorization is proven', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      client_id: 'client-1', tenant_id: 'tenant-parent',
      tenant_deauthorization: { removed: true, already_absent: false },
      app_registration_found: true, app_registration_deleted: false,
      app_registration_already_absent: false, app_registration_absence_verified: false,
    }), { status: 200 }))
    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    const result = await client.deprovisionEntraApp({ tenantId: 'tenant-parent', clientId: 'client-1', deleteRegistration: false })
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).delete_registration).toBe(false)
    expect(result.tenantDeauthorization.removed).toBe(true)
    expect(result.appRegistrationAbsenceVerified).toBe(false)
  })

  test.each([
    { label: 'wrong-client', change: { client_id: 'foreign-client' } },
    { label: 'wrong-tenant', change: { tenant_id: 'foreign-tenant' } },
    { label: 'conflicting-client-alias', change: { clientId: 'foreign-client' } },
    { label: 'conflicting-tenant-alias', change: { tenantId: 'foreign-tenant' } },
    { label: 'missing-deauthorization', change: { tenant_deauthorization: undefined } },
    { label: 'redacted-deauthorization', change: { tenant_deauthorization: '[redacted]' } },
    { label: 'serialized-deauthorization', change: { tenant_deauthorization: '{"removed":true,"already_absent":false}' } },
    { label: 'truthy-removed', change: { tenant_deauthorization: { removed: 'true', already_absent: false } } },
    { label: 'missing-already-absent', change: { tenant_deauthorization: { removed: true } } },
    { label: 'neither-deauthorized', change: { tenant_deauthorization: { removed: false, already_absent: false } } },
    { label: 'contradictory-deauthorization', change: { tenant_deauthorization: { removed: true, already_absent: true } } },
    { label: 'conflicting-deauthorization-alias', change: { tenant_deauthorization: { removed: true, already_absent: false, alreadyAbsent: true } } },
    { label: 'conflicting-authorization-summary', change: { tenantDeauthorization: { removed: false, alreadyAbsent: true } } },
    { label: 'missing-registration-found', change: { app_registration_found: undefined } },
    { label: 'truthy-registration-deleted', change: { app_registration_deleted: 'true' } },
    { label: 'unverified-registration', change: { app_registration_absence_verified: false } },
    { label: 'missing-verification', change: { app_registration_absence_verified: undefined } },
    { label: 'truthy-verification', change: { app_registration_absence_verified: 'true' } },
    { label: 'conflicting-verification-alias', change: { appRegistrationAbsenceVerified: false } },
    { label: 'contradictory-registration', change: { app_registration_already_absent: true } },
    { label: 'no-registration-action', change: { app_registration_deleted: false } },
    { label: 'deleted-but-not-found', change: { app_registration_found: false } },
  ])('rejects $label deletion receipts without leaking upstream content', async ({ change }) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      client_id: 'client-1', tenant_id: 'tenant-parent',
      tenant_deauthorization: { removed: true, already_absent: false },
      app_registration_found: true, app_registration_deleted: true,
      app_registration_already_absent: false, app_registration_absence_verified: true,
      client_secret: '<fixture-private-deletion-content>', ...change,
    }), { status: 200 }))
    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    let caught: unknown
    try { await client.deprovisionEntraApp({ tenantId: 'tenant-parent', clientId: 'client-1' }) }
    catch (error) { caught = error }
    expect(caught).toBeInstanceOf(Error)
    expect(caught).toMatchObject({ operation: 'Entra app deprovisioning', status: 200, statusText: 'Invalid deprovision response' })
    expect(String(caught)).not.toContain('<fixture-private-deletion-content>')
    expect(caught).not.toHaveProperty('cause')
  })

  test.each(['null', '[]', '"<fixture-private-deletion-content>"', '{bad <fixture-private-deletion-content>'])('rejects malformed successful deletion bodies %s safely', async body => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 200 }))
    const client = new PlatformAPIClient('https://example.test', 'tenant-parent')
    await expect(client.deprovisionEntraApp({ tenantId: 'tenant-parent', clientId: 'client-1' })).rejects.toMatchObject({
      operation: 'Entra app deprovisioning', status: 200, statusText: 'Invalid deprovision response', rawBody: undefined,
    })
  })
})
