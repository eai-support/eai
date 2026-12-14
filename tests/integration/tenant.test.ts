/**
 * Tenant command filtering tests.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import inquirer from 'inquirer';
import * as auth from '../../src/lib/auth.js';
import type { StoredTokens } from '../../src/lib/auth.js';
import * as config from '../../src/lib/config.js';
import * as profile from '../../src/lib/profile.js';
import * as tenantContext from '../../src/lib/tenant-context.js';
import { tenantCommand } from '../../src/commands/tenant.js';
import { PlatformAPIClient } from '../../src/lib/api.js';
import {
  buildTenantBootstrapAdminStatusMessages,
  buildTenantHierarchy,
  buildTenantHierarchyTreeLines,
  buildTenantCreateStatusMessages,
  buildTenantListZeroState,
  extractCreatedTenantRecord,
  loadTenantHierarchy,
  resolveCreatedTenantId,
  tenantMatchesParent,
  type TenantCreateOutcome,
} from '../../src/commands/tenant.js';
import {
  buildPublicApiEnvSyncNotice,
  DEFAULT_PUBLIC_API_URL,
  evaluateTenantUsability,
  filterTenantAdminEntries,
  normalizeTenantEntries,
  publicApiUrlForHomeRegion,
  fetchTenantAdminMemberships,
  TenantMembershipAuthError,
  resolvePublicApiUrl,
  resolveActiveTenantContext,
  resolveMainCompanyTenantId,
  syncProjectPublicApiUrlForTenant,
  tenantEntryHasTenantAdminRole,
  toTenantMembership,
  type TenantMembership,
  type TenantEntry,
} from '../../src/lib/tenant-context.js';
import { flattenTenantHierarchy } from '../../src/lib/tenant-hierarchy.js';

function createTenantEntry(
  overrides: Partial<TenantEntry> = {},
): TenantEntry {
  return {
    tenant: {
      id: 'tenant-1',
      displayName: 'Tenant One',
      slug: 'tenant-one',
      isActive: true,
    },
    roleAssignments: [],
    ...overrides,
  };
}

const profileFixture = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => profileFixture.home || actual.homedir() };
});

const originalBaseUrlPublicApi = process.env.BASE_URL_PUBLIC_API;
const originalRoutingBootstrapPublicApiUrl = process.env.ROUTING_BOOTSTRAP_PUBLIC_API_URL;

function storedTokens(overrides: Partial<StoredTokens> = {}): StoredTokens {
  return {
    accessToken: '<fixture-cached-access-value>',
    expiresAt: Date.now() + 60_000,
    tenantId: profile.DEFAULT_PROD_AUTH_TENANT_ID,
    tenantName: profile.DEFAULT_PROD_AUTH_TENANT_NAME,
    clientId: profile.DEFAULT_PROD_AUTH_CLIENT_ID,
    ...overrides,
  };
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function parseJsonOutput(spy: ReturnType<typeof vi.spyOn>): unknown[] {
  return spy.mock.calls
    .flat()
    .map((value) => {
      if (typeof value !== 'string') {
        return null;
      }
      try {
        return JSON.parse(value);
      } catch {
        return null;
      }
    })
    .filter((value) => value !== null);
}

beforeEach(() => {
  delete process.env.BASE_URL_PUBLIC_API;
  delete process.env.ROUTING_BOOTSTRAP_PUBLIC_API_URL;
  vi.spyOn(profile, 'getActiveProfile').mockReturnValue('default');
  vi.spyOn(profile, 'loadProfileConfig').mockResolvedValue(null);
  vi.spyOn(config, 'findProjectRoot').mockResolvedValue(null);
  vi.spyOn(config, 'loadEnvFile').mockResolvedValue({});
  vi.spyOn(auth, 'loadTokens').mockResolvedValue(null);
  vi.spyOn(auth, 'getAccessToken').mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  restoreEnv('BASE_URL_PUBLIC_API', originalBaseUrlPublicApi);
  restoreEnv('ROUTING_BOOTSTRAP_PUBLIC_API_URL', originalRoutingBootstrapPublicApiUrl);
});

describe('workspace info', () => {
  test.each([undefined, 'other-slug'])('resolves the selected workspace or explicit override %s outside a project', async id => {
    const tenant = { id: id ? 'other-id' : 'selected-id', slug: id ?? 'selected', displayName: 'Workspace',
      isActive: true, roles: ['tenant-admin'], parentId: 'parent-id', homeRegion: 'au' };
    const context = vi.spyOn(tenantContext, 'fetchTenantAdminMemberships').mockResolvedValue({
      publicApiUrl: DEFAULT_PUBLIC_API_URL, tokens: storedTokens({ activeTenantId: 'selected-id' }),
      memberships: id ? [{ ...tenant, id: 'selected-id', slug: 'selected' }, tenant] : [tenant],
    });
    const read = vi.spyOn(PlatformAPIClient.prototype, 'getTenant').mockResolvedValue(Response.json({
      id: tenant.id, tier: 'enterprise', parentTenantId: 'parent-id', homeRegion: 'au', ignoredSecret: 'omitted',
    }));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await tenantCommand.parseAsync(['info', ...(id ? [id] : []), '--format', 'json'], { from: 'user' });
    expect(context).toHaveBeenCalledWith(expect.any(String), undefined, { managementDetails: 'none' });
    expect(read).toHaveBeenCalledWith(tenant.id);
    const result = JSON.parse(output.mock.calls.flat().join(''));
    expect(result).toMatchObject({ id: tenant.id, slug: tenant.slug, tier: 'enterprise', parentId: 'parent-id', homeRegion: 'au' });
    expect(result).not.toHaveProperty('ignoredSecret');
  });

  test('renders IDs and available metadata without guessing an unavailable tier', async () => {
    const tenant = { id: 'selected-id', slug: 'selected', displayName: 'Workspace', isActive: true, roles: ['tenant-admin'], parentId: null, homeRegion: 'eu' };
    vi.spyOn(tenantContext, 'fetchTenantAdminMemberships').mockResolvedValue({
      publicApiUrl: DEFAULT_PUBLIC_API_URL, tokens: storedTokens({ activeTenantId: tenant.id }), memberships: [tenant],
    });
    vi.spyOn(PlatformAPIClient.prototype, 'getTenant').mockResolvedValue(Response.json({ id: tenant.id, homeRegion: 'eu' }));
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    await tenantCommand.parseAsync(['info', '--format', 'text'], { from: 'user' });
    expect(output.mock.calls.flat().join('\n')).toContain('selected-id');
    expect(output.mock.calls.flat().join('\n')).toContain('not available');
    expect(output.mock.calls.flat().join('\n')).toContain('eu');
  });
});

describe('tenant list filtering', () => {
  test('recognises tenant-admin via role assignments', () => {
    const entry = createTenantEntry({
      roleAssignments: [{ baseRole: 'tenant-admin', displayName: 'Admin' }],
    });

    expect(tenantEntryHasTenantAdminRole(entry)).toBe(true);
  });

  test('recognises tenant-admin via compatibility fields', () => {
    expect(tenantEntryHasTenantAdminRole(createTenantEntry({ isTenantAdmin: true }))).toBe(true);
    expect(tenantEntryHasTenantAdminRole(createTenantEntry({ roles: ['tenant-user', 'tenant-admin'] }))).toBe(true);
    expect(tenantEntryHasTenantAdminRole(createTenantEntry({ role: 'tenant-admin' }))).toBe(true);
  });

  test('filters out non-admin and inactive memberships', () => {
    const entries: TenantEntry[] = [
      createTenantEntry({
        tenant: {
          id: 'tenant-admin',
          displayName: 'Tenant Admin',
          slug: 'tenant-admin',
          isActive: true,
        },
        roleAssignments: [{ baseRole: 'tenant-admin', displayName: 'Admin' }],
      }),
      createTenantEntry({
        tenant: {
          id: 'tenant-staff',
          displayName: 'Tenant Staff',
          slug: 'tenant-staff',
          isActive: true,
        },
        roleAssignments: [{ baseRole: 'tenant-staff', displayName: 'Staff' }],
      }),
      createTenantEntry({
        tenant: {
          id: 'tenant-inactive',
          displayName: 'Tenant Inactive',
          slug: 'tenant-inactive',
          isActive: false,
        },
        roleAssignments: [{ baseRole: 'tenant-admin', displayName: 'Admin' }],
      }),
    ];

    expect(filterTenantAdminEntries(entries)).toEqual([entries[0]]);
  });

  test('builds a clear zero-state for users without tenant-admin memberships', () => {
    expect(buildTenantListZeroState({
      tenantName: 'profile-dev-tenant',
      tenantId: 'dev-tenant-id',
    })).toEqual({
      headline: 'No active workspace admin memberships found for the current login.',
      tenantContext: 'Authenticated workspace: profile-dev-tenant (dev-tenant-id)',
      hint: 'Use `eai whoami` to inspect the authenticated workspace.',
    });
  });

  test('matches parent tenant via parent metadata or direct tenant id fallback', () => {
    const childEntry = createTenantEntry({
      tenant: {
        id: 'child-tenant',
        displayName: 'Child Tenant',
        slug: 'child-tenant',
        isActive: true,
        parent: { id: 'parent-tenant' },
      },
    });

    const directEntry = createTenantEntry({
      tenant: {
        id: 'direct-tenant',
        displayName: 'Direct Tenant',
        slug: 'direct-tenant',
        isActive: true,
      },
    });

    expect(tenantMatchesParent(childEntry, 'parent-tenant')).toBe(true);
    expect(tenantMatchesParent(directEntry, 'direct-tenant')).toBe(true);
    expect(tenantMatchesParent(childEntry, 'other-tenant')).toBe(false);
  });

  test('builds a tenant hierarchy tree with direct memberships marked selectable', () => {
    const roots = buildTenantHierarchy([
      {
        id: 'parent-tenant',
        displayName: 'Parent Tenant',
        slug: 'parent',
        isActive: true,
        roles: ['tenant-admin'],
      },
      {
        id: 'child-tenant',
        displayName: 'Child Tenant',
        slug: 'child',
        isActive: true,
        roles: ['tenant-admin'],
        parentId: 'parent-tenant',
      },
    ], [
      {
        id: 'child-tenant',
        displayName: 'Child Tenant',
        slug: 'child',
        parentTenant: { id: 'parent-tenant' },
      },
      {
        id: 'grandchild-tenant',
        displayName: 'Grandchild Tenant',
        slug: 'grandchild',
        parentTenant: 'child-tenant',
      },
    ]);

    expect(buildTenantHierarchyTreeLines(roots)).toEqual([
      'parent - Parent Tenant [workspace admin]',
      '\tchild - Child Tenant [workspace admin]',
      '\t\tgrandchild - Grandchild Tenant [visible via parent]',
    ]);
  });

  test('loads direct tenant memberships without expanding every tenant hierarchy', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('child tenant lookup should not run for the default list');
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await loadTenantHierarchy({
      publicApiUrl: DEFAULT_PUBLIC_API_URL,
      memberships: [
        {
          id: 'tenant-a',
          displayName: 'Tenant A',
          slug: 'tenant-a',
          isActive: true,
          roles: ['tenant-admin'],
        },
        {
          id: 'tenant-b',
          displayName: 'Tenant B',
          slug: 'tenant-b',
          isActive: true,
          roles: ['tenant-admin'],
          parentId: 'tenant-a',
        },
      ],
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(buildTenantHierarchyTreeLines(result.roots)).toEqual([
      'tenant-a - Tenant A [workspace admin]',
      '\ttenant-b - Tenant B [workspace admin]',
    ]);
    expect(result.warnings).toEqual([]);
  });

  test('builds hierarchy from tenantPath when parentId is absent', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('child tenant lookup should not run for the default list');
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await loadTenantHierarchy({
      publicApiUrl: DEFAULT_PUBLIC_API_URL,
      memberships: [
        {
          id: 'tenant-eai',
          displayName: 'EAI',
          slug: 'eai',
          tenantPath: '/eai',
          depth: 1,
          isActive: true,
          roles: ['tenant-admin'],
        },
        {
          id: 'tenant-compliance',
          displayName: 'Compliance',
          slug: 'compliance',
          tenantPath: '/eai/compliance',
          depth: 2,
          isActive: true,
          roles: ['tenant-admin'],
        },
      ],
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(buildTenantHierarchyTreeLines(result.roots)).toEqual([
      'eai - EAI [workspace admin]',
      '\tcompliance - Compliance [workspace admin]',
    ]);
    expect(result.warnings).toEqual([]);
  });

  test('interactive tenant selection shows hierarchy tree choices', async () => {
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({ oid: 'user-oid' }));
    vi.mocked(auth.getAccessToken).mockResolvedValue('access-token');
    vi.spyOn(auth, 'getActiveAuthConfigMismatch').mockResolvedValue(null);
    vi.spyOn(auth, 'storeTokens').mockResolvedValue();
    vi.spyOn(profile, 'getActiveProfile').mockReturnValue('default');

    const promptSpy = vi.spyOn(inquirer, 'prompt').mockImplementation(async (questions: Array<Record<string, unknown>>) => {
      const [question] = questions;
      expect(question?.message).toBe('Select the workspace to work with now');
      expect(question?.choices).toEqual([
        { name: 'parent - Parent Tenant [workspace admin]', value: 'parent-tenant', disabled: undefined },
        { name: '\tchild - Child Tenant [workspace admin]', value: 'child-tenant', disabled: undefined },
      ]);
      return { tenantId: 'child-tenant' };
    });

    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href === `${DEFAULT_PUBLIC_API_URL}/v4/identity/tenants`) {
        return new Response(
          JSON.stringify({
            tenants: [
              {
                id: 'parent-tenant',
                displayName: 'Parent Tenant',
                slug: 'parent',
                role: 'tenant-admin',
                isActive: true,
                tenantPath: '/parent',
                depth: 1,
              },
              {
                id: 'child-tenant',
                displayName: 'Child Tenant',
                slug: 'child',
                role: 'tenant-admin',
                isActive: true,
                tenantPath: '/parent/child',
                depth: 2,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (href === `${DEFAULT_PUBLIC_API_URL}/v4/platform/tenants/parent-tenant/management`) {
        return new Response(
          JSON.stringify({
            id: 'parent-tenant',
            displayName: 'Parent Tenant',
            slug: 'parent',
            homeRegion: 'au',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (href === `${DEFAULT_PUBLIC_API_URL}/v4/platform/tenants/child-tenant/management`) {
        return new Response(
          JSON.stringify({
            id: 'child-tenant',
            displayName: 'Child Tenant',
            slug: 'child',
            parentTenantId: 'parent-tenant',
            homeRegion: 'au',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(`Unhandled request: ${href}`, { status: 500 });
    }));

    const originalStdinTty = process.stdin.isTTY;
    const originalStdoutTty = process.stdout.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });

    try {
      const context = await resolveActiveTenantContext({
        publicApiUrl: DEFAULT_PUBLIC_API_URL,
        interactive: true,
        forcePrompt: true,
      });

      expect(context.activeTenant.id).toBe('child-tenant');
      expect(promptSpy).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: originalStdinTty, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: originalStdoutTty, configurable: true });
    }
  });

  test('loads child tenant hierarchy only for an explicit parent', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (
        href ===
        `${DEFAULT_PUBLIC_API_URL}/v4/platform/tenants/parent-tenant/children?include_descendants=true&limit=100`
      ) {
        return new Response(
          JSON.stringify({
            children: [
              {
                id: 'child-tenant',
                displayName: 'Child Tenant',
                slug: 'child',
                parentTenant: { id: 'parent-tenant' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(`Unhandled request: ${href}`, { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await loadTenantHierarchy({
      publicApiUrl: DEFAULT_PUBLIC_API_URL,
      parentId: 'parent-tenant',
      memberships: [
        {
          id: 'parent-tenant',
          displayName: 'Parent Tenant',
          slug: 'parent',
          isActive: true,
          roles: ['tenant-admin'],
        },
        {
          id: 'other-tenant',
          displayName: 'Other Tenant',
          slug: 'other',
          isActive: true,
          roles: ['tenant-admin'],
        },
      ],
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(buildTenantHierarchyTreeLines(result.roots)).toEqual([
      'parent - Parent Tenant [workspace admin]',
      '\tchild - Child Tenant [visible via parent]',
    ]);
    expect(result.warnings).toEqual([]);
  });

  test('merges the caller memberships into child rows for an explicit parent', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href === `${DEFAULT_PUBLIC_API_URL}/v4/platform/tenants/parent-tenant/children?include_descendants=true&limit=100`) {
        return new Response(JSON.stringify({ children: [
          { id: 'member-child', displayName: 'Member Child', slug: 'member-child', parentTenant: { id: 'parent-tenant' } },
          { id: 'visible-child', displayName: 'Visible Child', slug: 'visible-child', parentTenant: { id: 'parent-tenant' } },
        ] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(`Unhandled request: ${href}`, { status: 500 });
    }));

    const result = await loadTenantHierarchy({
      publicApiUrl: DEFAULT_PUBLIC_API_URL,
      parentId: 'parent-tenant',
      memberships: [
        { id: 'parent-tenant', displayName: 'Parent Tenant', slug: 'parent', isActive: true, roles: ['tenant-admin'] },
        { id: 'member-child', displayName: 'Member Child', slug: 'member-child', isActive: true, roles: ['tenant-admin'] },
        { id: 'other-tenant', displayName: 'Other Tenant', slug: 'other', isActive: true, roles: ['tenant-admin'] },
      ],
    });

    expect(flattenTenantHierarchy(result.roots).map(({ id, roles, directMembership, parentId }) =>
      ({ id, roles, directMembership, parentId }))).toEqual([
      { id: 'parent-tenant', roles: ['tenant-admin'], directMembership: true, parentId: undefined },
      { id: 'member-child', roles: ['tenant-admin'], directMembership: true, parentId: 'parent-tenant' },
      { id: 'visible-child', roles: [], directMembership: false, parentId: 'parent-tenant' },
    ]);
  });

  test('normalizes parent tenant metadata from flat membership payloads', () => {
    const [entry] = normalizeTenantEntries({
      tenants: [{
        id: 'tenant-child',
        displayName: 'Child Tenant',
        slug: 'child-tenant',
        isTenantAdmin: true,
        roles: ['tenant-admin'],
        parentTenant: { id: 'tenant-parent' },
      }],
    });

    expect(entry).toEqual({
      tenant: {
        id: 'tenant-child',
        displayName: 'Child Tenant',
        slug: 'child-tenant',
        isActive: true,
        parent: { id: 'tenant-parent' },
        parentId: undefined,
        tenantPath: undefined,
        depth: undefined,
        domain: undefined,
      },
      isTenantAdmin: true,
      roles: ['tenant-admin'],
    });
    expect(toTenantMembership(entry!)).toEqual(expect.objectContaining({
      id: 'tenant-child',
      parentId: 'tenant-parent',
    }));
  });

  test('normalizes flat admin membership payloads into tenant entries', () => {
    expect(normalizeTenantEntries({
      tenants: [{
        id: 'tenant-admin',
        displayName: 'Tenant Admin',
        slug: 'tenant-admin',
        isTenantAdmin: true,
        roles: ['tenant-admin'],
      }],
    })).toEqual([{
      tenant: {
        id: 'tenant-admin',
        displayName: 'Tenant Admin',
        slug: 'tenant-admin',
        isActive: true,
        parent: undefined,
        parentId: undefined,
        tenantPath: undefined,
        depth: undefined,
        domain: undefined,
      },
      isTenantAdmin: true,
      roles: ['tenant-admin'],
    }]);
  });

  test('normalizes PublicAPI tenant membership payloads with singular role', () => {
    const entries = normalizeTenantEntries({
      tenants: [{
        id: 'tenant-mikeno',
        displayName: 'Mikeno',
        slug: 'dev-mikeno-41b96a77',
        role: 'tenant-admin',
        depth: 1,
        createdAt: '2026-05-08T00:00:00Z',
      }],
      totalCount: 1,
      cacheHit: false,
    });

    expect(filterTenantAdminEntries(entries)).toEqual([{
      tenant: {
        id: 'tenant-mikeno',
        displayName: 'Mikeno',
        slug: 'dev-mikeno-41b96a77',
        isActive: true,
        parent: undefined,
        parentId: undefined,
        tenantPath: undefined,
        depth: 1,
        domain: undefined,
      },
      role: 'tenant-admin',
      roles: undefined,
      isTenantAdmin: undefined,
    }]);
  });

  test('HP003 preserves homeRegion so Canada accounts use the Canada PublicAPI URL', () => {
    const [entry] = normalizeTenantEntries({
      tenants: [{
        id: 'tenant-ca',
        displayName: 'Canada Workspace',
        slug: 'canada-workspace',
        role: 'tenant-admin',
        tenantPath: '/canada-workspace',
        depth: 1,
        createdAt: '2026-05-08T00:00:00Z',
        homeRegion: 'ca',
        hqCountryCode: 'CA',
      }],
    });

    expect(entry).toBeDefined();
    const membership = toTenantMembership(entry!);

    expect(membership.homeRegion).toBe('ca');
    expect(membership.tenantPath).toBe('/canada-workspace');
    expect(membership.depth).toBe(1);
    expect(publicApiUrlForHomeRegion(membership.homeRegion)).toBe(
      'https://api.ca.myenterprise.ai/public',
    );
  });

  test('HP004 hydrates missing membership homeRegion from tenant management details', async () => {
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({ oid: 'user-oid' }));
    vi.mocked(auth.getAccessToken).mockResolvedValue('access-token');
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href === `${DEFAULT_PUBLIC_API_URL}/v4/identity/tenants`) {
        return new Response(
          JSON.stringify({
            tenants: [{
              id: 'tenant-eu',
              displayName: 'Denmark Workspace',
              slug: 'denmark-workspace',
              role: 'tenant-admin',
              isActive: true,
            }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (href === `${DEFAULT_PUBLIC_API_URL}/v4/platform/tenants/tenant-eu/management`) {
        return new Response(
          JSON.stringify({
            id: 'tenant-eu',
            displayName: 'Denmark Workspace',
            slug: 'denmark-workspace',
            homeRegion: 'eu',
            hqCountryCode: 'DK',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(`Unhandled request: ${href}`, { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchTenantAdminMemberships(DEFAULT_PUBLIC_API_URL);

    expect(result.memberships[0]?.homeRegion).toBe('eu');
    expect(result.memberships[0]?.hqCountryCode).toBe('DK');
    expect(fetchMock).toHaveBeenCalledWith(
      `${DEFAULT_PUBLIC_API_URL}/v4/platform/tenants/tenant-eu/management`,
      expect.objectContaining({ method: 'GET' }),
    );
  });

  test('hydrates missing parentId from tenant management details even when region metadata already exists', async () => {
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({ oid: 'user-oid' }));
    vi.mocked(auth.getAccessToken).mockResolvedValue('access-token');
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href === `${DEFAULT_PUBLIC_API_URL}/v4/identity/tenants`) {
        return new Response(
          JSON.stringify({
            tenants: [{
              id: 'tenant-child',
              displayName: 'Child Tenant',
              slug: 'child-tenant',
              role: 'tenant-admin',
              isActive: true,
              homeRegion: 'au',
              hqCountryCode: 'AU',
            }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (href === `${DEFAULT_PUBLIC_API_URL}/v4/platform/tenants/tenant-child/management`) {
        return new Response(
          JSON.stringify({
            id: 'tenant-child',
            displayName: 'Child Tenant',
            slug: 'child-tenant',
            homeRegion: 'au',
            hqCountryCode: 'AU',
            parentTenantId: 'tenant-parent',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(`Unhandled request: ${href}`, { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchTenantAdminMemberships(DEFAULT_PUBLIC_API_URL);

    expect(result.memberships[0]).toEqual(expect.objectContaining({
      id: 'tenant-child',
      parentId: 'tenant-parent',
      homeRegion: 'au',
      hqCountryCode: 'AU',
    }));
    expect(fetchMock).toHaveBeenCalledWith(
      `${DEFAULT_PUBLIC_API_URL}/v4/platform/tenants/tenant-child/management`,
      expect.objectContaining({ method: 'GET' }),
    );
  });

  test.each(['context', 'memberships'])('typed auth mismatch stops %s before token or transport dispatch', async source => {
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({ oid: 'user-oid' }));
    vi.spyOn(auth, 'getActiveAuthConfigMismatch').mockResolvedValue('Private stored authority and client diagnostic');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const result = source === 'context'
      ? resolveActiveTenantContext({ publicApiUrl: DEFAULT_PUBLIC_API_URL, interactive: false })
      : fetchTenantAdminMemberships(DEFAULT_PUBLIC_API_URL);
    await expect(result).rejects.toMatchObject({ name: 'TenantAuthConfigMismatchError',
      safeMessage: 'Stored CLI login does not match the active auth configuration for this environment. Run `eai login` again for this environment before using workspace or provisioning commands.' });
    expect(auth.getAccessToken).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
  });

  test('returns login refresh guidance when no access token can be loaded for membership lookup', async () => {
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({ oid: 'user-oid' }));
    vi.mocked(auth.getAccessToken).mockResolvedValue(null);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = fetchTenantAdminMemberships(DEFAULT_PUBLIC_API_URL);

    await expect(result).rejects.toMatchObject({
      name: 'TenantMembershipAuthError',
      message: 'Authentication is missing or expired. Run `eai login` to refresh your session.',
      status: 401,
    });
    await expect(result).rejects.toBeInstanceOf(TenantMembershipAuthError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('returns login refresh guidance when PublicAPI rejects membership lookup as unauthorized', async () => {
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({ oid: 'user-oid' }));
    vi.mocked(auth.getAccessToken).mockResolvedValue('expired-token');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({
        error: 'MISSING_AUTHORIZATION',
        message: 'Authorization header is required',
      }),
      { status: 401, statusText: 'Unauthorized', headers: { 'content-type': 'application/json' } },
    )));

    await expect(fetchTenantAdminMemberships(DEFAULT_PUBLIC_API_URL)).rejects.toMatchObject({
      name: 'TenantMembershipAuthError',
      message: 'Authentication is missing or expired. Run `eai login` to refresh your session.',
      status: 401,
    });
  });

  test('HP005 resolves PublicAPI URL from tenant management when cached homeRegion is missing', async () => {
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({
      oid: 'user-oid',
      activeTenantId: 'tenant-eu',
      activeTenantName: 'Denmark Workspace',
      activeTenantSlug: 'denmark-workspace',
      activeTenantHomeRegion: null,
      membershipsCachedAt: Date.now(),
    }));
    const storeTokensSpy = vi.spyOn(auth, 'storeTokens').mockResolvedValue();
    vi.mocked(auth.getAccessToken).mockResolvedValue('access-token');
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href === `${DEFAULT_PUBLIC_API_URL}/v4/identity/tenants`) {
        return new Response(
          JSON.stringify({
            tenants: [{
              id: 'tenant-eu',
              displayName: 'Denmark Workspace',
              slug: 'denmark-workspace',
              role: 'tenant-admin',
              isActive: true,
            }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (href === `${DEFAULT_PUBLIC_API_URL}/v4/platform/tenants/tenant-eu/management`) {
        return new Response(
          JSON.stringify({
            id: 'tenant-eu',
            displayName: 'Denmark Workspace',
            slug: 'denmark-workspace',
            homeRegion: 'eu',
            hqCountryCode: 'DK',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(`Unhandled request: ${href}`, { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(resolvePublicApiUrl()).resolves.toBe('https://api.eu.myenterprise.ai/public');

    expect(storeTokensSpy).toHaveBeenCalledWith(expect.objectContaining({
      activeTenantHomeRegion: 'eu',
      activeTenantHqCountryCode: 'DK',
    }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('evaluates a created-only tenant as not yet usable', () => {
    expect(evaluateTenantUsability('tenant-1', [])).toEqual({
      tenantId: 'tenant-1',
      created: true,
      bootstrapped: false,
      membershipConfirmed: false,
      adminConfirmed: false,
      usable: false,
      autoSelected: false,
    });
  });

  test('evaluates a direct tenant-admin membership as usable', () => {
    const memberships: TenantMembership[] = [{
      id: 'tenant-1',
      displayName: 'Tenant One',
      slug: 'tenant-one',
      isActive: true,
      roles: ['tenant-admin'],
    }];

    expect(evaluateTenantUsability('tenant-1', memberships, {
      bootstrapped: true,
      autoSelected: true,
    })).toEqual({
      tenantId: 'tenant-1',
      created: true,
      bootstrapped: true,
      membershipConfirmed: true,
      adminConfirmed: true,
      usable: true,
      autoSelected: true,
    });
  });

  test('describes a bootstrapped and auto-selected child tenant truthfully', () => {
    const outcome: TenantCreateOutcome = {
      tenant: { id: 'tenant-1', slug: 'tenant-one' },
      bootstrap: {
        parentTenantId: 'parent-1',
        childTenantId: 'tenant-1',
        userOid: 'user-1',
        membershipCreated: true,
        adminAssigned: true,
        usable: true,
        status: 'bootstrapped',
        reason: null,
      },
      usability: {
        tenantId: 'tenant-1',
        created: true,
        bootstrapped: true,
        membershipConfirmed: true,
        adminConfirmed: true,
        usable: true,
        autoSelected: true,
      },
    };

    expect(buildTenantCreateStatusMessages(outcome)).toEqual([
      'Workspace setup: admin access was added for the current login.',
      'Ready: workspace admin access confirmed and the new workspace is selected.',
    ]);
  });

  test('describes missing bootstrap confirmation without overstating readiness', () => {
    const outcome: TenantCreateOutcome = {
      tenant: { id: 'tenant-1', slug: 'tenant-one' },
      bootstrapError: {
        status: 409,
        code: 'CHILD_ALREADY_HAS_ADMIN',
        message: 'Tenant tenant-1 already has a tenant admin',
      },
      usability: {
        tenantId: 'tenant-1',
        created: true,
        bootstrapped: false,
        membershipConfirmed: false,
        adminConfirmed: false,
        usable: false,
        autoSelected: false,
      },
    };

    expect(buildTenantCreateStatusMessages(outcome)).toEqual([
      'Workspace setup was not confirmed (CHILD_ALREADY_HAS_ADMIN). The CLI will check workspace admin access before reporting readiness.',
      'Workspace access is not confirmed. The workspace exists, but admin access is not visible yet.',
    ]);
  });

  test('describes bootstrap failure as non-fatal when direct tenant-admin is already confirmed', () => {
    const outcome: TenantCreateOutcome = {
      tenant: { id: 'tenant-1', slug: 'tenant-one' },
      bootstrapError: {
        status: 403,
        code: 'TENANT_ACCESS_DENIED',
        message: 'User does not have access to tenant tenant-1',
      },
      usability: {
        tenantId: 'tenant-1',
        created: true,
        bootstrapped: false,
        membershipConfirmed: true,
        adminConfirmed: true,
        usable: true,
        autoSelected: true,
      },
    };

    expect(buildTenantCreateStatusMessages(outcome)).toEqual([
      'Workspace setup was not confirmed (TENANT_ACCESS_DENIED). The CLI will check workspace admin access before reporting readiness.',
      'Ready: workspace admin access confirmed and the new workspace is selected.',
    ]);
  });

  test('describes retrospective child tenant admin bootstrap truthfully', () => {
    expect(buildTenantBootstrapAdminStatusMessages({
      parentTenantId: 'parent-1',
      childTenantId: 'child-1',
      userOid: 'user-1',
      membershipCreated: true,
      adminAssigned: true,
      usable: true,
      status: 'bootstrapped',
      reason: null,
    })).toEqual([
      'Workspace setup: admin access was added for the target user.',
      'Membership: child workspace membership was created.',
      'Role: workspace admin access was assigned on the child workspace.',
      'Usable: workspace admin access confirmed for the child workspace.',
    ]);

    expect(buildTenantBootstrapAdminStatusMessages({
      parentTenantId: 'parent-1',
      childTenantId: 'child-1',
      userOid: 'user-1',
      membershipCreated: false,
      adminAssigned: false,
      usable: true,
      status: 'already-usable',
      reason: 'target_user_already_child_tenant_admin',
    })).toEqual([
      'Workspace setup: the target user already has admin access to the child workspace.',
      'Membership: child workspace membership already existed or did not need creation.',
      'Role: workspace admin access was already present or did not need assignment.',
      'Usable: workspace admin access confirmed for the child workspace.',
    ]);
  });

  test('extracts the created tenant record from nested create responses', () => {
    expect(extractCreatedTenantRecord({
      doc: {
        id: 'tenant-2',
        slug: 'tenant-two',
      },
      message: 'Tenant successfully created.',
    })).toEqual({
      id: 'tenant-2',
      slug: 'tenant-two',
    });

    expect(extractCreatedTenantRecord({
      tenant: {
        id: 'tenant-3',
        slug: 'tenant-three',
      },
    })).toEqual({
      id: 'tenant-3',
      slug: 'tenant-three',
    });

    expect(extractCreatedTenantRecord({
      id: 'tenant-1',
      slug: 'tenant-one',
    })).toEqual({
      id: 'tenant-1',
      slug: 'tenant-one',
    });
  });

  test('normalizes created tenant IDs to trimmed non-empty strings or finite numbers', () => {
    expect(resolveCreatedTenantId('  tenant-123  ')).toBe('tenant-123');
    expect(resolveCreatedTenantId(42)).toBe('42');
    expect(resolveCreatedTenantId(0)).toBe('0');
    expect(resolveCreatedTenantId('')).toBeNull();
    expect(resolveCreatedTenantId('   \t\n  ')).toBeNull();
    expect(resolveCreatedTenantId(Number.NaN)).toBeNull();
    expect(resolveCreatedTenantId(Number.POSITIVE_INFINITY)).toBeNull();
    expect(resolveCreatedTenantId({ id: 'nested' })).toBeNull();
    expect(resolveCreatedTenantId(['tenant-1'])).toBeNull();
    expect(resolveCreatedTenantId(true)).toBeNull();
    expect(resolveCreatedTenantId(null)).toBeNull();
    expect(resolveCreatedTenantId(undefined)).toBeNull();
  });
});

describe('child workspace creation admission', () => {
  beforeEach(() => {
    vi.spyOn(tenantContext, 'resolvePublicApiUrl').mockResolvedValue('https://api.example.test');
    vi.spyOn(tenantContext, 'resolveActiveTenantContext').mockResolvedValue({
      activeTenant: {
        id: 'parent-tenant', displayName: 'Parent Workspace', slug: 'parent-tenant', isActive: true, homeRegion: 'au',
      },
    } as Awaited<ReturnType<typeof tenantContext.resolveActiveTenantContext>>);
  });

  test.each([
    { status: 409, code: 'TENANT_SLUG_CONFLICT', field: 'slug', message: 'A child workspace with this slug already exists under this parent. Choose a different slug.' },
    { status: 422, code: 'HOME_REGION_REQUIRED', field: 'homeRegion', message: 'The parent workspace has no home region for the child workspace to inherit. Ask a platform admin to repair the parent workspace home region.' },
    { status: 422, code: 'CHILD_HOME_REGION_REQUIRED', field: 'homeRegion', message: 'The existing child workspace has no supported home region. Ask a platform admin to repair the child workspace home region before reuse or recovery.' },
  ])('emits a structured immediate $status rejection without creating or bootstrapping a workspace', async ({ status, code, field, message }) => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _options?: RequestInit) => new Response(JSON.stringify({
      error: code, message: 'Rejected value: tax-file-secret', details: { field, input: 'tax-file-secret' },
    }), { status }));
    vi.stubGlobal('fetch', fetchMock);
    const outputSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const refreshSpy = vi.spyOn(tenantContext, 'refreshTenantUsabilityStatus');
    vi.spyOn(process, 'exit').mockImplementation(((exitCode?: string | number | null) => {
      throw new Error(`process.exit ${exitCode}`);
    }) as never);

    await expect(tenantCommand.parseAsync([
      'create', '--name', 'Child Workspace', '--slug', 'child-workspace', '--parent', 'parent-tenant', '--format', 'json',
    ], { from: 'user' })).rejects.toThrow('process.exit 1');

    expect(parseJsonOutput(outputSpy)).toContainEqual({ ok: false, status, error: { status, code, field, message } });
    expect(JSON.stringify([...outputSpy.mock.calls, ...stderrSpy.mock.calls])).not.toContain('tax-file-secret');
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.has('Prefer')).toBe(false);
  });

  test('does not describe a root workspace conflict as a child conflict', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: 'TENANT_SLUG_CONFLICT', message: 'A workspace with this slug already exists.', field: 'slug',
    }), { status: 409 })));
    const outputSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation(((exitCode?: string | number | null) => {
      throw new Error(`process.exit ${exitCode}`);
    }) as never);

    await expect(tenantCommand.parseAsync([
      'create', '--name', 'Root Workspace', '--slug', 'root-workspace', '--allow-root', '--home-region', 'au', '--format', 'json',
    ], { from: 'user' })).rejects.toThrow('process.exit 1');

    const output = JSON.stringify(parseJsonOutput(outputSpy));
    expect(output).toContain('TENANT_SLUG_CONFLICT');
    expect(output).toContain('A workspace with this slug already exists.');
    expect(output).not.toContain('under this parent');
  });

  test('displays actionable immediate validation guidance in text output', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: 'TENANT_SLUG_INVALID', field: 'slug', message: 'Rejected value: tax-file-secret',
    }), { status: 422 })));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation(((exitCode?: string | number | null) => {
      throw new Error(`process.exit ${exitCode}`);
    }) as never);

    await expect(tenantCommand.parseAsync([
      'create', '--name', 'Child Workspace', '--slug', 'child-workspace', '--parent', 'parent-tenant', '--format', 'text',
    ], { from: 'user' })).rejects.toThrow('process.exit 1');

    const output = stderrSpy.mock.calls.flat().join('');
    expect(output).toContain('TENANT_SLUG_INVALID');
    expect(output).toContain('lowercase kebab-case');
    expect(output).toContain('(field: slug)');
    expect(output).not.toContain('tax-file-secret');
  });

  test('includes the allowlisted rejected field in text output without echoing upstream text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: 'TENANT_SLUG_CONFLICT', field: 'portalSlug', message: 'Rejected value: tax-file-secret',
    }), { status: 409 })));
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation(((exitCode?: string | number | null) => {
      throw new Error(`process.exit ${exitCode}`);
    }) as never);

    await expect(tenantCommand.parseAsync([
      'create', '--name', 'Child Workspace', '--slug', 'child-workspace', '--parent', 'parent-tenant', '--format', 'text',
    ], { from: 'user' })).rejects.toThrow('process.exit 1');

    const output = stderrSpy.mock.calls.flat().join('');
    expect(output).toContain(
      '409: TENANT_SLUG_CONFLICT: This portal slug is already in use. Choose a different portal slug. (field: portalSlug)',
    );
    expect(output).not.toContain('tax-file-secret');
  });

  test('never prompts for or sends a child home region, so the child inherits its parent region', async () => {
    const originalStdinTty = process.stdin.isTTY;
    const originalStdoutTty = process.stdout.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    const promptSpy = vi.spyOn(inquirer, 'prompt');
    const fetchMock = vi.fn(async (_url: string | URL | Request, _options?: RequestInit) => new Response(
      JSON.stringify({ id: 'child-tenant', slug: 'child-workspace', homeRegion: 'au' }),
      { status: 201 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(tenantContext, 'refreshTenantUsabilityStatus').mockResolvedValue({ status: {
      tenantId: 'child-tenant', created: true, bootstrapped: false, membershipConfirmed: true,
      adminConfirmed: true, usable: true, autoSelected: false,
    } });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      await tenantCommand.parseAsync([
        'create', '--name', 'Child Workspace', '--slug', 'child-workspace', '--parent', 'parent-tenant',
      ], { from: 'user' });
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: originalStdinTty, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: originalStdoutTty, configurable: true });
    }

    expect(promptSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.test/v4/platform/tenants/parent-tenant/children');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).not.toHaveProperty('homeRegion');
  });

  test('refuses --home-region for a child workspace before sending any request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation(((exitCode?: string | number | null) => {
      throw new Error(`process.exit ${exitCode}`);
    }) as never);

    await expect(tenantCommand.parseAsync([
      'create', '--name', 'Child Workspace', '--slug', 'child-workspace', '--parent', 'parent-tenant',
      '--home-region', 'eu', '--format', 'json',
    ], { from: 'user' })).rejects.toThrow('process.exit 1');

    expect(errorSpy.mock.calls.flat().join('')).toContain(
      "--home-region is only for root workspaces (--allow-root). A child workspace inherits its parent's home region.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('still requires --home-region for a root workspace', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((exitCode?: string | number | null) => {
      throw new Error(`process.exit ${exitCode}`);
    }) as never);

    await expect(tenantCommand.parseAsync([
      'create', '--name', 'Root Workspace', '--slug', 'root-workspace', '--allow-root', '--format', 'json',
    ], { from: 'user' })).rejects.toThrow('process.exit 1');

    expect(errorSpy.mock.calls.flat().join('')).toContain('--home-region au|ca|eu is required with --allow-root');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('sends the selected home region for a root workspace', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _options?: RequestInit) => new Response(
      JSON.stringify({ id: 'root-tenant', slug: 'root-workspace', homeRegion: 'eu' }),
      { status: 201 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(tenantContext, 'refreshTenantUsabilityStatus').mockResolvedValue({ status: {
      tenantId: 'root-tenant', created: true, bootstrapped: false, membershipConfirmed: true,
      adminConfirmed: true, usable: true, autoSelected: false,
    } });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await tenantCommand.parseAsync([
      'create', '--name', 'Root Workspace', '--slug', 'root-workspace', '--allow-root', '--home-region', 'eu',
      '--format', 'json',
    ], { from: 'user' });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.test/v4/platform/tenants');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ homeRegion: 'eu' });
  });

  test('accepts synchronous existing-child reuse without opting in to an operation', async () => {
    const tenant = { doc: { id: 'existing-child', slug: 'child-workspace' }, reused: true };
    const fetchMock = vi.fn(async (_url: string | URL | Request, _options?: RequestInit) => new Response(JSON.stringify(tenant), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(tenantContext, 'refreshTenantUsabilityStatus').mockResolvedValue({ status: {
      tenantId: 'existing-child', created: true, bootstrapped: false, membershipConfirmed: true,
      adminConfirmed: true, usable: true, autoSelected: true,
    } });
    const outputSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await tenantCommand.parseAsync([
      'create', '--name', 'Child Workspace', '--slug', 'child-workspace', '--parent', 'parent-tenant', '--format', 'json',
    ], { from: 'user' });

    const [payload] = parseJsonOutput(outputSpy) as Array<Record<string, unknown>>;
    expect(Object.keys(payload!).slice(0, 2)).toEqual(['id', 'slug']);
    expect(payload).toMatchObject({
      id: 'existing-child',
      slug: 'child-workspace',
      tenant,
      bootstrap: null,
      bootstrapError: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.test/v4/platform/tenants/parent-tenant/children');
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).has('Prefer')).toBe(false);
  });

  test('forwards --domain on child workspace creation and places id and slug first in JSON output', async () => {
    const createCmd = tenantCommand.commands.find(item => item.name() === 'create')!;
    createCmd.setOptionValue('domain', undefined);
    const tenant = { id: 'child-domain-id', slug: 'child-domain', domain: 'child.example.com', homeRegion: 'au' };
    const fetchMock = vi.fn(async (_url: string | URL | Request, _options?: RequestInit) =>
      new Response(JSON.stringify(tenant), { status: 201 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(tenantContext, 'refreshTenantUsabilityStatus').mockResolvedValue({ status: {
      tenantId: 'child-domain-id', created: true, bootstrapped: false, membershipConfirmed: true,
      adminConfirmed: true, usable: true, autoSelected: true,
    } });
    const outputSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    try {
      await tenantCommand.parseAsync([
        'create', '--name', 'Child Domain Workspace', '--slug', 'child-domain',
        '--parent', 'parent-tenant', '--domain', 'child.example.com', '--format', 'json',
      ], { from: 'user' });
    } finally {
      createCmd.setOptionValue('domain', undefined);
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.test/v4/platform/tenants/parent-tenant/children');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      displayName: 'Child Domain Workspace',
      slug: 'child-domain',
      domain: 'child.example.com',
      usecase: 'generic',
    });

    const [payload] = parseJsonOutput(outputSpy) as Array<Record<string, unknown>>;
    expect(Object.keys(payload!)).toEqual(['id', 'slug', 'tenant', 'bootstrap', 'bootstrapError', 'usability']);
    expect(payload).toMatchObject({
      id: 'child-domain-id',
      slug: 'child-domain',
      tenant,
      bootstrap: null,
      bootstrapError: null,
    });
  });

  test('prints ID and Slug first in deterministic order before status lines in text mode', async () => {
    const createCmd = tenantCommand.commands.find(item => item.name() === 'create')!;
    createCmd.setOptionValue('format', 'text');
    createCmd.setOptionValue('json', false);
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ doc: { id: 'child-text-id', slug: 'child-text-slug' } }), { status: 201 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(tenantContext, 'refreshTenantUsabilityStatus').mockResolvedValue({ status: {
      tenantId: 'child-text-id', created: true, bootstrapped: false, membershipConfirmed: true,
      adminConfirmed: true, usable: true, autoSelected: true,
    } });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await tenantCommand.parseAsync([
      'create', '--name', 'Child Text Workspace', '--slug', 'child-text-slug',
      '--parent', 'parent-tenant', '--format', 'text',
    ], { from: 'user' });

    const stdoutLines = logSpy.mock.calls.map(args => args.join(' '));
    expect(stdoutLines.length).toBeGreaterThanOrEqual(3);
    expect(stdoutLines[0]).toMatch(/ID\s+child-text-id/);
    expect(stdoutLines[1]).toMatch(/Slug\s+child-text-slug/);
    expect(stdoutLines.slice(2).join('\n')).toContain('Ready: workspace admin access confirmed');

    const stderrText = stderrSpy.mock.calls.flat().join('');
    expect(stderrText).toContain('Created workspace');
    expect(stderrText.indexOf('child-text-id')).toBeGreaterThanOrEqual(0);
    expect(stderrText.indexOf('child-text-id')).toBeLessThan(stderrText.indexOf('child-text-slug'));
  });

  test.each([
    { label: 'whitespace-only string', rawId: '   ' },
    { label: 'object value', rawId: { nested: 'id' } },
  ])('normalizes invalid created tenant id ($label) to null instead of raw whitespace or [object Object]', async ({ rawId }) => {
    const createCmd = tenantCommand.commands.find(item => item.name() === 'create')!;
    createCmd.setOptionValue('format', 'json');
    createCmd.setOptionValue('json', false);
    const tenant = { id: rawId, slug: 'bad-id-workspace' };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(tenant), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    const refreshSpy = vi.spyOn(tenantContext, 'refreshTenantUsabilityStatus');
    const outputSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await tenantCommand.parseAsync([
      'create', '--name', 'Bad ID Workspace', '--slug', 'bad-id-workspace',
      '--parent', 'parent-tenant', '--format', 'json',
    ], { from: 'user' });

    expect(refreshSpy).not.toHaveBeenCalled();
    const [payload] = parseJsonOutput(outputSpy) as Array<Record<string, unknown>>;
    expect(payload).toMatchObject({
      id: null,
      slug: 'bad-id-workspace',
      tenant,
    });
  });
});

describe('tenant delete hard purge contract', () => {
  beforeEach(() => {
    const command = tenantCommand.commands.find(item => item.name() === 'delete')!;
    command.setOptionValue('parent', undefined);
    command.setOptionValue('force', false);
    command.setOptionValue('forceHardPurge', false);
    command.setOptionValue('json', false);
    command.setOptionValue('format', 'text');
    vi.spyOn(tenantContext, 'resolvePublicApiUrl').mockResolvedValue('https://api.example.test');
    vi.spyOn(tenantContext, 'resolveActiveTenantContext').mockResolvedValue({
      activeTenant: {
        id: 'parent-tenant', displayName: 'Parent Tenant', slug: 'parent-tenant',
        isActive: true, roles: ['tenant-admin'],
      },
    } as Awaited<ReturnType<typeof tenantContext.resolveActiveTenantContext>>);
  });

  test('a parent tenant admin deletes only the requested leaf and receives its exact parent receipt', async () => {
    const receipt = { id: 'tenant-1', parentTenantId: 'parent-tenant', status: 'hard_purged' };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(receipt), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const outputSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await tenantCommand.parseAsync([
      'delete', 'tenant-1', '--parent', 'parent-tenant', '--force', '--force-hard-purge', '--format', 'json',
    ], { from: 'user' });

    expect(tenantContext.resolveActiveTenantContext).toHaveBeenCalledWith({
      projectRoot: undefined, publicApiUrl: 'https://api.example.test', interactive: true,
      tenantId: 'parent-tenant',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.test/v4/platform/tenants/parent-tenant/children/tenant-1/delete');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('X-Tenant-Id')).toBe('parent-tenant');
    expect(JSON.parse(String(init.body))).toEqual({
      forceHardPurge: true, confirmationTenantId: 'tenant-1', reason: 'eai tenant delete --force-hard-purge',
    });
    expect(parseJsonOutput(outputSpy)).toEqual([{ id: 'tenant-1', deleted: true, hardPurged: true, response: receipt }]);
  });

  test.each([
    { status: 403, error: 'CHILD_RELATION_INVALID' },
    { status: 409, error: 'CHILD_TENANTS_EXIST' },
  ])('propagates a parent-authorized backend $status without reporting deletion', async ({ status, error }) => {
    const body = JSON.stringify({ error });
    const fetchMock = vi.fn(async () => new Response(body, { status }));
    vi.stubGlobal('fetch', fetchMock);
    const outputSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
      throw new Error(`process.exit ${code}`);
    }) as never);

    await expect(tenantCommand.parseAsync([
      'delete', 'tenant-1', '--parent', 'parent-tenant', '--force', '--force-hard-purge', '--format', 'json',
    ], { from: 'user' })).rejects.toThrow('process.exit 1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(parseJsonOutput(outputSpy)).toEqual([{ id: 'tenant-1', deleted: false, status, error: body }]);
  });

  test.each([
    { id: 'another-child', parentTenantId: 'parent-tenant', status: 'hard_purged' },
    { id: 'tenant-1', parentTenantId: 'another-parent', status: 'hard_purged' },
    { id: 'tenant-1', status: 'hard_purged' },
    { id: 'tenant-1', parentTenantId: 'parent-tenant', status: 'deleted' },
  ])('rejects a parent delete receipt that does not prove the exact requested operation: %j', async receipt => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(receipt), { status: 200 })));
    const outputSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
      throw new Error(`process.exit ${code}`);
    }) as never);

    await expect(tenantCommand.parseAsync([
      'delete', 'tenant-1', '--parent', 'parent-tenant', '--force', '--force-hard-purge', '--format', 'json',
    ], { from: 'user' })).rejects.toThrow('process.exit 1');
    expect(parseJsonOutput(outputSpy)).toEqual([expect.objectContaining({
      id: 'tenant-1', deleted: false, hardPurged: false, requestedHardPurge: true, response: receipt,
    })]);
  });

  test.each([
    ['delete', 'tenant-1', '--parent', 'tenant-1', '--force-hard-purge', '--format', 'json'],
    ['delete', 'tenant-1', '--parent', 'parent-tenant', '--format', 'json'],
  ])('rejects invalid parent flags before confirmation, membership lookup, or API calls: %j', async (...args) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const prompt = vi.spyOn(inquirer, 'prompt');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
      throw new Error(`process.exit ${code}`);
    }) as never);

    await expect(tenantCommand.parseAsync(args, { from: 'user' })).rejects.toThrow('process.exit 1');
    expect(parseJsonOutput(errorSpy)).toEqual([expect.objectContaining({ error: expect.objectContaining({ code: 'E305' }) })]);
    expect(prompt).not.toHaveBeenCalled();
    expect(config.findProjectRoot).not.toHaveBeenCalled();
    expect(tenantContext.resolvePublicApiUrl).not.toHaveBeenCalled();
    expect(tenantContext.resolveActiveTenantContext).not.toHaveBeenCalled();
    expect(auth.getAccessToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('preserves the existing no-parent system-admin hard purge route and receipt', async () => {
    const receipt = { id: 'tenant-1', status: 'hard_purged' };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(receipt), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const outputSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await tenantCommand.parseAsync([
      'delete', 'tenant-1', '--force', '--force-hard-purge', '--format', 'json',
    ], { from: 'user' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.test/v4/platform/tenants/tenant-1/delete');
    expect(JSON.parse(String(init.body))).toEqual({
      forceHardPurge: true, confirmationTenantId: 'tenant-1', reason: 'eai tenant delete --force-hard-purge',
    });
    expect(parseJsonOutput(outputSpy)).toEqual([{ id: 'tenant-1', deleted: true, hardPurged: true, response: receipt }]);
  });

  test('fails when the backend only reports a soft delete for a requested hard purge', async () => {
    vi.spyOn(tenantContext, 'resolvePublicApiUrl').mockResolvedValue('https://api.example.test');
    vi.spyOn(tenantContext, 'resolveActiveTenantContext').mockResolvedValue({
      activeTenant: {
        id: 'parent-tenant',
        displayName: 'Parent Tenant',
        slug: 'parent-tenant',
        isActive: true,
      },
    } as Awaited<ReturnType<typeof tenantContext.resolveActiveTenantContext>>);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      id: 'tenant-1',
      status: 'deleted',
      message: 'Account deleted',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));

    const outputSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: string | number | null) => {
      throw new Error(`process.exit ${code}`);
    }) as never);

    await expect(
      tenantCommand.parseAsync([
        'delete',
        'tenant-1',
        '--force',
        '--force-hard-purge',
        '--format',
        'json',
      ], { from: 'user' }),
    ).rejects.toThrow('process.exit 1');

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(parseJsonOutput(outputSpy)).toContainEqual({
      id: 'tenant-1',
      deleted: true,
      hardPurged: false,
      requestedHardPurge: true,
      error: 'Tenant delete completed but the backend did not confirm a hard purge. Stale tenant-owned data may remain.',
      response: {
        id: 'tenant-1',
        status: 'deleted',
        message: 'Account deleted',
      },
    });
  });
});

describe('workspace info', () => {
  beforeEach(() => {
    vi.spyOn(tenantContext, 'resolvePublicApiUrl').mockResolvedValue('https://api.example.test');
    vi.spyOn(tenantContext, 'fetchTenantAdminMemberships').mockResolvedValue({
      publicApiUrl: 'https://api.example.test',
      tokens: storedTokens({ oid: 'user-oid' }),
      memberships: [{ id: 'known-tenant', displayName: 'Known Workspace', slug: 'known', isActive: true, roles: ['tenant-admin'] }],
    });
    vi.spyOn(PlatformAPIClient.prototype, 'getTenant').mockResolvedValue(Response.json({ id: 'known-tenant' }));
    vi.spyOn(process, 'exit').mockImplementation(((exitCode?: string | number | null) => {
      throw new Error(`process.exit ${exitCode}`);
    }) as never);
  });

  test('emits a not-found JSON error envelope and exits non-zero for an unknown workspace', async () => {
    const outputSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(tenantCommand.parseAsync(['info', 'missing-tenant', '--format', 'json'], { from: 'user' }))
      .rejects.toThrow('process.exit 1');

    expect(outputSpy).not.toHaveBeenCalled();
    expect(parseJsonOutput(errorSpy)).toEqual([{ error: {
      code: 'E202', message: 'Workspace not found', suggestion: 'Verify the Workspace ID or name and try again', exitCode: 1,
    } }]);
  });

  test('still prints the matched workspace as JSON', async () => {
    const outputSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await tenantCommand.parseAsync(['info', 'known', '--format', 'json'], { from: 'user' });

    expect(parseJsonOutput(outputSpy)).toEqual([expect.objectContaining({ id: 'known-tenant', slug: 'known' })]);
  });
});

describe('workspace list roles', () => {
  type ListedWorkspace = { id: string; roles: string[]; directMembership: boolean };
  type ListPayload = { tenants: ListedWorkspace[]; count: number; selectableCount: number };

  beforeEach(() => {
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({ oid: 'user-oid' }));
    vi.mocked(auth.getAccessToken).mockResolvedValue('access-token');
    vi.spyOn(tenantContext, 'resolvePublicApiUrl').mockResolvedValue(DEFAULT_PUBLIC_API_URL);
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href === `${DEFAULT_PUBLIC_API_URL}/v4/identity/tenants`) {
        return new Response(JSON.stringify({ tenants: [
          { id: 'admin-tenant', displayName: 'Admin Workspace', slug: 'admin', role: 'tenant-admin', isActive: true },
          { id: 'viewer-tenant', displayName: 'Viewer Workspace', slug: 'viewer', role: 'tenant-viewer', isActive: true },
          { id: 'inactive-tenant', displayName: 'Inactive Workspace', slug: 'inactive', role: 'tenant-viewer', isActive: false },
        ] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (href === `${DEFAULT_PUBLIC_API_URL}/v4/platform/tenants/admin-tenant/children?include_descendants=true&limit=100`) {
        return new Response(JSON.stringify({ children: [
          { id: 'viewer-tenant', displayName: 'Viewer Workspace', slug: 'viewer', parentTenant: { id: 'admin-tenant' } },
          { id: 'plain-child', displayName: 'Plain Child', slug: 'plain', parentTenant: { id: 'admin-tenant' } },
        ] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    }));
  });

  async function listWorkspaces(args: string[]): Promise<ListPayload> {
    const outputSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await tenantCommand.parseAsync(['list', ...args, '--format', 'json'], { from: 'user' });
    const [payload] = parseJsonOutput(outputSpy) as ListPayload[];
    outputSpy.mockRestore();
    return payload!;
  }

  const rows = (payload: ListPayload): ListedWorkspace[] =>
    payload.tenants.map(({ id, roles, directMembership }) => ({ id, roles, directMembership }));

  test('lists only active workspace admin memberships by default', async () => {
    const payload = await listWorkspaces([]);
    expect(rows(payload)).toEqual([{ id: 'admin-tenant', roles: ['tenant-admin'], directMembership: true }]);
    expect(payload).toMatchObject({ count: 1, selectableCount: 1 });
  });

  test('--all includes active memberships of every role but keeps only admin memberships selectable', async () => {
    const payload = await listWorkspaces(['--all']);
    expect(rows(payload)).toEqual([
      { id: 'admin-tenant', roles: ['tenant-admin'], directMembership: true },
      { id: 'viewer-tenant', roles: ['tenant-viewer'], directMembership: true },
    ]);
    expect(payload).toMatchObject({ count: 2, selectableCount: 1 });
  });

  test.each([
    { args: [], viewer: { roles: [], directMembership: false } },
    { args: ['--all'], viewer: { roles: ['tenant-viewer'], directMembership: true } },
  ])('--parent $args reports the caller direct membership on child rows', async ({ args, viewer }) => {
    const payload = await listWorkspaces(['--parent', 'admin-tenant', ...args]);
    expect(rows(payload)).toEqual([
      { id: 'admin-tenant', roles: ['tenant-admin'], directMembership: true },
      { id: 'plain-child', roles: [], directMembership: false },
      { id: 'viewer-tenant', ...viewer },
    ]);
    expect(payload.selectableCount).toBe(1);
  });
});

describe('PublicAPI URL routing order', () => {
  test('uses named profile PublicAPI URL before environment or tenant routing', async () => {
    process.env.BASE_URL_PUBLIC_API = 'https://env.example.test/public';
    vi.mocked(profile.getActiveProfile).mockReturnValue('canada');
    vi.mocked(profile.loadProfileConfig).mockResolvedValue({
      publicApiUrl: 'https://profile.example.test/public',
      authTenantName: 'Profile Tenant',
      authTenantId: 'profile-tenant',
      authClientId: 'profile-client',
    });

    await expect(resolvePublicApiUrl('/workspace')).resolves.toBe(
      'https://profile.example.test/public',
    );
    expect(config.loadEnvFile).not.toHaveBeenCalled();
    expect(auth.loadTokens).not.toHaveBeenCalled();
  });

  test('uses BASE_URL_PUBLIC_API before stored tenant region routing', async () => {
    vi.mocked(config.findProjectRoot).mockResolvedValue('/workspace');
    vi.mocked(config.loadEnvFile).mockResolvedValue({
      BASE_URL_PUBLIC_API: 'https://env.example.test/public',
    });
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({
      activeTenantHomeRegion: 'ca',
    }));

    await expect(resolvePublicApiUrl()).resolves.toBe(
      'https://env.example.test/public',
    );
    expect(auth.loadTokens).not.toHaveBeenCalled();
  });

  test('uses stored active tenant home region before session routing', async () => {
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({
      activeTenantId: 'tenant-eu',
      activeTenantHomeRegion: 'eu',
    }));

    await expect(resolvePublicApiUrl('/workspace')).resolves.toBe(
      'https://api.eu.myenterprise.ai/public',
    );
    expect(auth.getAccessToken).not.toHaveBeenCalled();
  });

  test('uses trusted session routing when no override or stored home region exists', async () => {
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({
      activeTenantId: 'tenant-ca',
    }));
    vi.mocked(auth.getAccessToken).mockResolvedValue('session-token');
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({
        status: 'resolved',
        apiBaseUrl: 'https://api.ca.myenterprise.ai',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);

    await expect(resolvePublicApiUrl('/workspace')).resolves.toBe(
      'https://api.ca.myenterprise.ai/public',
    );
    expect(fetchMock).toHaveBeenCalledWith(
      `${DEFAULT_PUBLIC_API_URL}/v4/identity/session/resolve`,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer session-token',
        }),
        body: JSON.stringify({
          product: 'eai-cli',
          requestedTenantId: 'tenant-ca',
        }),
      }),
    );
  });

  test('allows loopback session routing for local dev-stack smoke tests', async () => {
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({
      activeTenantId: 'tenant-local',
    }));
    vi.mocked(auth.getAccessToken).mockResolvedValue('session-token');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({
        status: 'resolved',
        apiBaseUrl: 'http://localhost:8000',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));

    await expect(resolvePublicApiUrl('/workspace')).resolves.toBe(
      'http://localhost:8000',
    );
  });

  test('falls back to AU when session routing returns an untrusted host', async () => {
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({
      activeTenantId: 'tenant-ca',
    }));
    vi.mocked(auth.getAccessToken).mockResolvedValue('session-token');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({
        status: 'resolved',
        apiBaseUrl: 'https://attacker.example/public',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));

    await expect(resolvePublicApiUrl('/workspace')).resolves.toBe(
      DEFAULT_PUBLIC_API_URL,
    );
  });

  test('falls back to AU when no routing input is available', async () => {
    await expect(resolvePublicApiUrl('/workspace')).resolves.toBe(
      DEFAULT_PUBLIC_API_URL,
    );
  });
});

describe('active tenant PublicAPI env sync', () => {
  test('named profiles preserve their configured endpoint when tenant metadata has a production region', async () => {
    const home = await mkdtemp(join(tmpdir(), 'eai-tenant-profile-'));
    profileFixture.home = home;
    vi.mocked(profile.getActiveProfile).mockReturnValue('local');
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({ oid: 'user-oid' }));
    vi.mocked(auth.getAccessToken).mockResolvedValue('access-token');
    vi.spyOn(auth, 'getActiveAuthConfigMismatch').mockResolvedValue(null);
    const patchEnvFileSpy = vi.spyOn(config, 'patchEnvFile').mockResolvedValue();
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href === 'http://localhost:8000/v4/identity/tenants') {
        return new Response(
          JSON.stringify({
            tenants: [{
              id: 'tenant-au',
              displayName: 'Local Tenant',
              slug: 'local-tenant',
              role: 'tenant-admin',
              isActive: true,
              parentId: null,
              homeRegion: 'au',
              hqCountryCode: 'AU',
            }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(`Unhandled request: ${href}`, { status: 500 });
    }));

    try {
      await mkdir(join(home, '.eai'), { mode: 0o700 });
      await writeFile(join(home, '.eai', 'config.json'), JSON.stringify({
        profiles: {
          local: {
            publicApiUrl: 'http://localhost:8000',
            authTenantName: 'fixture-tenant',
            authTenantId: 'fixture-tenant-id',
            authClientId: 'fixture-client-id',
          },
        },
      }), { mode: 0o600 });
      const context = await resolveActiveTenantContext({
        projectRoot: '/workspace',
        publicApiUrl: 'http://localhost:8000',
        interactive: false,
        tenantId: 'tenant-au',
      });

      expect(context.publicApiUrl).toBe('http://localhost:8000');
      expect(context.publicApiEnvSync).toBeUndefined();
      expect(patchEnvFileSpy).not.toHaveBeenCalled();
    } finally {
      profileFixture.home = '';
      profile.setActiveProfile('default');
      await rm(home, { recursive: true, force: true });
    }
  });

  test('HP001 TENANT-REGION-001: selecting an EU tenant updates stale AU BASE_URL_PUBLIC_API', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'eai-tenant-region-'));
    await writeFile(
      join(projectRoot, '.env.local'),
      `BASE_URL_PUBLIC_API=${DEFAULT_PUBLIC_API_URL}\nNEXT_PUBLIC_APP_NAME=molt\n`,
    );
    vi.mocked(config.loadEnvFile).mockResolvedValue({
      BASE_URL_PUBLIC_API: DEFAULT_PUBLIC_API_URL,
      NEXT_PUBLIC_APP_NAME: 'molt',
    });
    vi.mocked(auth.loadTokens).mockResolvedValue(storedTokens({ oid: 'user-oid' }));
    vi.mocked(auth.getAccessToken).mockResolvedValue('access-token');
    const storeTokensSpy = vi.spyOn(auth, 'storeTokens').mockResolvedValue();
    vi.spyOn(auth, 'getActiveAuthConfigMismatch').mockResolvedValue(null);
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href === `${DEFAULT_PUBLIC_API_URL}/v4/identity/tenants`) {
        return new Response(
          JSON.stringify({
            tenants: [{
              id: 'tenant-eu',
              displayName: 'MOLT',
              slug: 'molt',
              role: 'tenant-admin',
              isActive: true,
              homeRegion: 'eu',
              hqCountryCode: 'DK',
            }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(`Unhandled request: ${href}`, { status: 500 });
    }));

    try {
      const context = await resolveActiveTenantContext({
        projectRoot,
        publicApiUrl: DEFAULT_PUBLIC_API_URL,
        interactive: false,
        tenantId: 'tenant-eu',
      });

      expect(context.publicApiEnvSync).toMatchObject({
        status: 'updated',
        projectRoot,
        publicApiUrl: 'https://api.eu.myenterprise.ai/public',
        previousPublicApiUrl: DEFAULT_PUBLIC_API_URL,
        homeRegion: 'eu',
      });
      expect(context.publicApiUrl).toBe('https://api.eu.myenterprise.ai/public');
      expect(buildPublicApiEnvSyncNotice(context.publicApiEnvSync)).toEqual({
        level: 'warn',
        message:
          '.env.local BASE_URL_PUBLIC_API=https://api.eu.myenterprise.ai/public ' +
          `for active workspace region eu (was ${DEFAULT_PUBLIC_API_URL}).`,
      });
      expect(storeTokensSpy).toHaveBeenCalledWith(expect.objectContaining({
        activeTenantId: 'tenant-eu',
        activeTenantHomeRegion: 'eu',
        publicApiUrl: 'https://api.eu.myenterprise.ai/public',
      }));
      await expect(readFile(join(projectRoot, '.env.local'), 'utf-8')).resolves.toContain(
        'BASE_URL_PUBLIC_API=https://api.eu.myenterprise.ai/public',
      );
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  test('BP001 TENANT-REGION-001: unsupported homeRegion leaves BASE_URL_PUBLIC_API unchanged', async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'eai-tenant-region-'));
    await writeFile(
      join(projectRoot, '.env.local'),
      `BASE_URL_PUBLIC_API=${DEFAULT_PUBLIC_API_URL}\n`,
    );
    vi.mocked(config.loadEnvFile).mockResolvedValue({
      BASE_URL_PUBLIC_API: DEFAULT_PUBLIC_API_URL,
    });

    try {
      await expect(
        syncProjectPublicApiUrlForTenant({ homeRegion: 'manual_review' }, projectRoot),
      ).resolves.toEqual({
        status: 'skipped',
        reason: 'unresolved-home-region',
        homeRegion: 'manual_review',
      });
      await expect(readFile(join(projectRoot, '.env.local'), 'utf-8')).resolves.toContain(
        `BASE_URL_PUBLIC_API=${DEFAULT_PUBLIC_API_URL}`,
      );
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('main company tenant resolution', () => {
  test('HP001 uses the selected tenant even when public metadata includes parent fields', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith('/v4/platform/tenants/builder-child/management')) {
        return new Response(
          JSON.stringify({
            id: 'builder-child',
            tier: 'developer',
            parentTenantId: 'builder-workspace',
            ultimateParentId: 'eai-developers',
          }),
          { status: 200 },
        );
      }
      return new Response('unexpected parent lookup', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      resolveMainCompanyTenantId('https://test-api.example.com', 'builder-child'),
    ).resolves.toBe('builder-child');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('HP002 uses the selected Builder workspace when tenant tier is omitted', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.endsWith('/v4/platform/tenants/builder-workspace/management')) {
        return new Response(
          JSON.stringify({
            id: 'builder-workspace',
            displayName: 'Builder Workspace',
            slug: 'builder-workspace',
            parentTenant: 'eai-developers',
            ultimateParent: 'eai-developers',
          }),
          { status: 200 },
        );
      }
      return new Response('unexpected parent lookup', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      resolveMainCompanyTenantId('https://test-api.example.com', 'builder-workspace'),
    ).resolves.toBe('builder-workspace');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('HP003 ignores ultimateParentId in public management metadata', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({
        id: 'team-child',
        tier: 'business',
        parentTenantId: 'team-department',
        ultimateParentId: 'team-root',
      }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      resolveMainCompanyTenantId('https://test-api.example.com', 'team-child'),
    ).resolves.toBe('team-child');
  });

  test('BP001 rejects unresolved selected tenants instead of guessing a company root', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('missing', { status: 404 })));

    await expect(
      resolveMainCompanyTenantId('https://test-api.example.com', 'missing-tenant'),
    ).rejects.toThrow('Tenant missing-tenant could not be resolved (404). missing');
  });
});
