import { describe, expect, test } from 'vitest';
import {
  apiErrorCode,
  repositoryNextAction,
} from '../../src/commands/eai-managed-deploy-contract.js';
import {
  buildGitHubConnectionPayload,
  extractGitHubConnectionRecords,
  listTenantGitHubConnections,
  planGitHubConnectionUpsert,
  sanitizeUpstreamMessage,
  validateGitHubConnectInput,
  type ExistingGitHubConnectionRecord,
} from '../../src/commands/deploy-github.js';
import { ManagedDeployFailure } from '../../src/commands/eai-managed-deploy-contract.js';

describe('3812-github-connection-cli-flow:AC-1 repositoryNextAction 403 precedence', () => {
  test.each([
    {
      label: 'exact PublicAPI 403 GITHUB_CONNECTION_NOT_AUTHORIZED with tenant word in message',
      status: 403,
      message: "The repository is not bound to the tenant's approved GitHub connection.",
      errorCode: 'GITHUB_CONNECTION_NOT_AUTHORIZED',
      installationId: 12345,
      expectedCommand: 'eai deploy github connect --tenant-id tenant-1 --installation-id 12345 --repo enterprise/planning-portal',
    },
    {
      label: 'exact PublicAPI 403 message without explicit errorCode argument',
      status: 403,
      message: "The repository is not bound to the tenant's approved GitHub connection.",
      errorCode: undefined,
      installationId: undefined,
      expectedCommand: 'eai deploy github connect --tenant-id tenant-1 --installation-id <installation-id> --repo enterprise/planning-portal',
    },
    {
      label: 'HTTP 403 GITHUB_CONNECTION_NOT_AUTHORIZED with generic Forbidden message',
      status: 403,
      message: 'Forbidden for tenant tenant-1',
      errorCode: 'GITHUB_CONNECTION_NOT_AUTHORIZED',
      installationId: '98765',
      expectedCommand: 'eai deploy github connect --tenant-id tenant-1 --installation-id 98765 --repo enterprise/planning-portal',
    },
    {
      label: 'HTTP 403 mentioning github-connection alongside tenant',
      status: 403,
      message: 'Tenant github-connection record is missing.',
      errorCode: undefined,
      installationId: 42,
      expectedCommand: 'eai deploy github connect --tenant-id tenant-1 --installation-id 42 --repo enterprise/planning-portal',
    },
  ])(
    '3812-github-connection-cli-flow:AC-1 prioritizes github connect guidance for $label',
    ({ status, message, errorCode, installationId, expectedCommand }) => {
      const action = repositoryNextAction(
        status,
        message,
        'tenant-1',
        'enterprise/planning-portal',
        errorCode,
        installationId,
      );
      expect(action).toContain(expectedCommand);
      expect(action).toContain('Admin Portal deployment settings');
      expect(action).not.toContain('eai whoami');
      expect(action).not.toContain('Select an account');
    },
  );

  test('3812-github-connection-cli-flow:AC-1 preserves tenant account-switch guidance for non-connection 403 tenant errors', () => {
    const action = repositoryNextAction(
      403,
      'Caller does not belong to tenant tenant-1.',
      'tenant-1',
      'enterprise/planning-portal',
      'TENANT_ACCESS_DENIED',
      12345,
    );
    expect(action).toBe(
      'Select an account with access to tenant tenant-1, then run `eai whoami` and retry.',
    );
  });

  test('3812-github-connection-cli-flow:AC-1 preserves installation, 401, and 503 guidance', () => {
    expect(
      repositoryNextAction(
        403,
        'The GitHub App is not installed for the requested repository.',
        'tenant-1',
        'enterprise/planning-portal',
        'GITHUB_REPOSITORY_NOT_AUTHORIZED',
        12345,
      ),
    ).toBe(
      'Install the EAI GitHub App for enterprise/planning-portal, then retry with the exact installation ID.',
    );
    expect(
      repositoryNextAction(401, 'Unauthorized', 'tenant-1', 'enterprise/planning-portal'),
    ).toBe('Run `eai login`, confirm the account with `eai whoami`, then retry.');
    expect(
      repositoryNextAction(
        503,
        'The tenant GitHub connection could not be verified.',
        'tenant-1',
        'enterprise/planning-portal',
        'GITHUB_CONNECTION_UNAVAILABLE',
        12345,
      ),
    ).toContain('PublicAPI and AdminAPI');
  });

  test.each([
    {
      label: 'TENANT_ACCESS_DENIED with connection in message',
      message: 'Tenant integration connection denied for caller.',
      errorCode: 'TENANT_ACCESS_DENIED',
    },
    {
      label: 'TENANT_ACCESS_DENIED with github connection in message',
      message: 'Tenant GitHub connection access denied for caller.',
      errorCode: 'TENANT_ACCESS_DENIED',
    },
    {
      label: 'no errorCode with bare non-GitHub connection word alongside tenant',
      message: 'Tenant integration connection denied for caller.',
      errorCode: undefined,
    },
  ])(
    '3812-github-connection-cli-flow:AC-1 keeps tenant account-switch guidance for $label',
    ({ message, errorCode }) => {
      const action = repositoryNextAction(
        403,
        message,
        'tenant-1',
        'enterprise/planning-portal',
        errorCode,
        12345,
      );
      expect(action).toBe(
        'Select an account with access to tenant tenant-1, then run `eai whoami` and retry.',
      );
    },
  );

  test.each([
    'GITHUB_REPOSITORY_NOT_AUTHORIZED',
    'GITHUB_REPOSITORY_AUTHORITY_MISMATCH',
  ])(
    '3812-github-connection-cli-flow:AC-1 dispatches explicit %s before connection message fallback',
    (errorCode) => {
      const action = repositoryNextAction(
        403,
        'GitHub connection repository is not authorized for this installation.',
        'tenant-1',
        'enterprise/planning-portal',
        errorCode,
        12345,
      );
      expect(action).toBe(
        'Install the EAI GitHub App for enterprise/planning-portal, then retry with the exact installation ID.',
      );
      expect(action).not.toContain('eai deploy github connect');
    },
  );

  test('3812-github-connection-cli-flow:AC-1 defensively sanitizes interpolated identifiers in repositoryNextAction', () => {
    const action = repositoryNextAction(
      403,
      "The repository is not bound to the tenant's approved GitHub connection.",
      'tenant-1; rm -rf /',
      'evil/$(whoami)',
      'GITHUB_CONNECTION_NOT_AUTHORIZED',
      '12345; echo pwned',
    );
    expect(action).toContain(
      'eai deploy github connect --tenant-id <tenant-id> --installation-id <installation-id> --repo <owner/repo>',
    );
    expect(action).not.toContain('rm -rf');
    expect(action).not.toContain('whoami');
    expect(action).not.toContain('echo pwned');
  });

  test.each([
    [{ error: 'GITHUB_CONNECTION_NOT_AUTHORIZED' }, 'GITHUB_CONNECTION_NOT_AUTHORIZED'],
    [{ code: 'GITHUB_CONNECTION_NOT_AUTHORIZED' }, 'GITHUB_CONNECTION_NOT_AUTHORIZED'],
    [{ detail: { error: 'GITHUB_CONNECTION_NOT_AUTHORIZED' } }, 'GITHUB_CONNECTION_NOT_AUTHORIZED'],
    [{ detail: { code: 'GITHUB_REPOSITORY_NOT_AUTHORIZED' } }, 'GITHUB_REPOSITORY_NOT_AUTHORIZED'],
    [{ error: { code: 'FORBIDDEN' } }, 'FORBIDDEN'],
    [{ message: 'no code' }, undefined],
  ])('3812-github-connection-cli-flow:AC-1 extracts structured apiErrorCode from %j', (payload, expected) => {
    expect(apiErrorCode(payload)).toBe(expected);
  });
});

describe('3812-github-connection-cli-flow:AC-2 github-connection validation and upsert planning', () => {
  test('3812-github-connection-cli-flow:AC-2 validates and normalizes valid connect options', () => {
    const validated = validateGitHubConnectInput({
      installationId: '123456',
      repo: 'https://github.com/Acme-Org/planning-portal.git',
      tenantId: 'tenant-1',
      accountType: 'organization',
      repositorySelection: 'selected',
      dryRun: true,
      format: 'text',
      json: true,
    });
    expect(validated).toEqual({
      installationId: '123456',
      repoOwner: 'Acme-Org',
      repoName: 'planning-portal',
      repoSlug: 'Acme-Org/planning-portal',
      tenantId: 'tenant-1',
      accountType: 'Organization',
      repositorySelection: 'selected',
      dryRun: true,
      format: 'json',
    });
  });

  test.each([
    { label: 'non-positive installationId', patch: { installationId: '0' }, pattern: /positive integer/i },
    { label: 'leading-zero installationId', patch: { installationId: '0123' }, pattern: /positive integer/i },
    { label: 'malformed repo', patch: { repo: 'not-a-repo' }, pattern: /owner\/name/i },
    { label: 'dot-prefixed owner', patch: { repo: '.hidden/app' }, pattern: /canonical GitHub/i },
    { label: 'invalid accountType', patch: { accountType: 'Bot' }, pattern: /account type/i },
    { label: 'invalid repositorySelection', patch: { repositorySelection: 'some' }, pattern: /repository selection/i },
    { label: 'invalid format', patch: { format: 'yaml' }, pattern: /text or json/i },
    { label: 'invalid tenantId', patch: { tenantId: '../escape' }, pattern: /Tenant ID/i },
  ])('3812-github-connection-cli-flow:AC-2 rejects $label before network access', ({ patch, pattern }) => {
    expect(() =>
      validateGitHubConnectInput({
        installationId: '12345',
        repo: 'acme/app',
        format: 'json',
        ...patch,
      }),
    ).toThrow(pattern);
  });

  test('3812-github-connection-cli-flow:AC-2 builds the exact PublicAPI github-connection schema with string installationId', () => {
    const data = buildGitHubConnectionPayload({
      tenantId: 'tenant-1',
      installationId: '12345',
      repoOwner: 'acme',
      repoSlug: 'acme/planning-portal',
      connectedBy: 'user-oid-1',
      accountType: 'Organization',
      repositorySelection: 'selected',
      connectedAt: '2026-12-08T09:00:00.000Z',
    });
    expect(data).toEqual({
      tenantId: 'tenant-1',
      targetCompanyTenantId: 'tenant-1',
      installationId: '12345',
      accountLogin: 'acme',
      status: 'connected',
      connectedAt: '2026-12-08T09:00:00.000Z',
      connectedBy: 'user-oid-1',
      accountType: 'Organization',
      repositorySelection: 'selected',
      metadata: {
        source: 'eai-cli',
        repository: 'acme/planning-portal',
      },
    });
    expect(typeof data.installationId).toBe('string');
  });

  test('3812-github-connection-cli-flow:AC-2 plans create, unchanged, update, and schema repair without duplicates', () => {
    const baseInput = {
      tenantId: 'tenant-1',
      installationId: '12345',
      repoOwner: 'Acme',
      repoSlug: 'Acme/app-one',
      connectedBy: 'user-oid-1',
      connectedAt: '2026-12-08T09:00:00.000Z',
    };

    expect(planGitHubConnectionUpsert({ ...baseInput, records: [] }).mode).toBe('create');

    const alreadyConnected: ExistingGitHubConnectionRecord = {
      id: 'conn-1',
      version: 2,
      data: {
        tenantId: 'tenant-1',
        targetCompanyTenantId: 'tenant-1',
        installationId: '12345',
        accountLogin: 'acme',
        status: 'connected',
        connectedBy: 'existing-oid',
        connectedAt: '2026-12-01T00:00:00.000Z',
        accountType: 'Organization',
      },
    };
    const unchanged = planGitHubConnectionUpsert({
      ...baseInput,
      records: [alreadyConnected],
    });
    expect(unchanged.mode).toBe('unchanged');
    expect(unchanged.existing?.id).toBe('conn-1');

    const reinstalled = planGitHubConnectionUpsert({
      ...baseInput,
      installationId: '99999',
      records: [alreadyConnected],
    });
    expect(reinstalled.mode).toBe('update');
    expect(reinstalled.existing?.id).toBe('conn-1');
    expect(reinstalled.existing?.version).toBe(2);
    expect(reinstalled.data.installationId).toBe('99999');
    expect(reinstalled.data.accountType).toBeUndefined();

    // Numeric installationId or missing targetCompanyTenantId fails PublicAPI exact-string checks -> repair in place.
    const brokenRecord: ExistingGitHubConnectionRecord = {
      id: 'conn-broken',
      version: 1,
      data: {
        tenantId: 'tenant-1',
        installationId: 12345,
        accountLogin: 'acme',
        status: 'connected',
      },
    };
    const repaired = planGitHubConnectionUpsert({
      ...baseInput,
      records: [brokenRecord],
    });
    expect(repaired.mode).toBe('update');
    expect(repaired.existing?.id).toBe('conn-broken');
    expect(repaired.data.installationId).toBe('12345');
    expect(repaired.data.targetCompanyTenantId).toBe('tenant-1');

    // Different accountLogin on same tenant creates a separate connection without overwriting the first.
    const otherOrg = planGitHubConnectionUpsert({
      ...baseInput,
      repoOwner: 'other-org',
      repoSlug: 'other-org/app-two',
      installationId: '77777',
      records: [alreadyConnected],
    });
    expect(otherOrg.mode).toBe('create');
  });

  test('3812-github-connection-cli-flow:AC-2 protects Portal OAuth metadata, connectedBy, and extra fields across unchanged, repair, and conflict paths', () => {
    const baseInput = {
      tenantId: 'tenant-1',
      installationId: '12345',
      repoOwner: 'Acme',
      repoSlug: 'Acme/app-one',
      connectedBy: 'cli-user-oid',
      connectedAt: '2026-12-08T09:00:00.000Z',
    };

    const portalRecord: ExistingGitHubConnectionRecord = {
      id: 'conn-portal-1',
      version: 5,
      data: {
        tenantId: 'tenant-1',
        targetCompanyTenantId: 'tenant-1',
        installationId: '12345',
        accountLogin: 'Acme',
        status: 'connected',
        connectedBy: 'portal-admin-oid',
        connectedAt: '2026-12-01T00:00:00.000Z',
        accountType: 'Organization',
        repositorySelection: 'selected',
        customPortalField: 'preserve-me',
        metadata: {
          source: 'github-user-oauth',
          proofKind: 'github-user-oauth-v1',
          verifiedGithubUserId: 4242,
          verifiedAccountId: 4242,
        },
      },
    };

    // Exact match returns actual stored data/metadata rather than synthesizing source=eai-cli.
    const unchanged = planGitHubConnectionUpsert({
      ...baseInput,
      records: [portalRecord],
    });
    expect(unchanged.mode).toBe('unchanged');
    expect(unchanged.data).toEqual(portalRecord.data);
    expect(unchanged.data.metadata).toEqual({
      source: 'github-user-oauth',
      proofKind: 'github-user-oauth-v1',
      verifiedGithubUserId: 4242,
      verifiedAccountId: 4242,
    });

    // Same-installation repair preserves all non-conflicting fields, connectedBy, and OAuth metadata.
    const portalMissingTarget: ExistingGitHubConnectionRecord = {
      ...portalRecord,
      data: {
        ...portalRecord.data,
        targetCompanyTenantId: undefined,
      },
    };
    const repaired = planGitHubConnectionUpsert({
      ...baseInput,
      repositorySelection: 'all',
      records: [portalMissingTarget],
    });
    expect(repaired.mode).toBe('update');
    expect(repaired.existing?.id).toBe('conn-portal-1');
    expect(repaired.data.targetCompanyTenantId).toBe('tenant-1');
    expect(repaired.data.connectedBy).toBe('portal-admin-oid');
    expect(repaired.data.customPortalField).toBe('preserve-me');
    expect(repaired.data.repositorySelection).toBe('all');
    expect(repaired.data.metadata).toMatchObject({
      source: 'github-user-oauth',
      proofKind: 'github-user-oauth-v1',
      verifiedGithubUserId: 4242,
      verifiedAccountId: 4242,
      repository: 'Acme/app-one',
    });

    // Portal OAuth record with proofKind only (no source) does not get source='eai-cli' stamped on repair.
    const proofOnlyPortal: ExistingGitHubConnectionRecord = {
      id: 'conn-portal-proof-only',
      version: 2,
      data: {
        tenantId: 'tenant-1',
        installationId: '12345',
        accountLogin: 'Acme',
        status: 'connected',
        connectedBy: 'portal-admin-oid',
        metadata: {
          proofKind: 'github-user-oauth-v1',
          verifiedGithubUserId: 777,
        },
      },
    };
    const repairedProofOnly = planGitHubConnectionUpsert({
      ...baseInput,
      records: [proofOnlyPortal],
    });
    expect(repairedProofOnly.mode).toBe('update');
    expect(repairedProofOnly.data.metadata).toEqual({
      proofKind: 'github-user-oauth-v1',
      verifiedGithubUserId: 777,
      repository: 'Acme/app-one',
    });

    // Different installationId against an active Portal OAuth record fails closed with conflict.
    let conflictError: unknown;
    try {
      planGitHubConnectionUpsert({
        ...baseInput,
        installationId: '99999',
        records: [portalRecord],
      });
    } catch (error) {
      conflictError = error;
    }
    expect(conflictError).toBeInstanceOf(ManagedDeployFailure);
    expect((conflictError as ManagedDeployFailure).code).toBe('GITHUB_PORTAL_CONNECTION_CONFLICT');
    expect((conflictError as ManagedDeployFailure).nextAction).toContain('Admin Portal');
    expect((conflictError as ManagedDeployFailure).nextAction).toContain('disconnect');

    // Disconnected Portal OAuth record with a different installation creates a fresh CLI record without copying proof.
    const disconnectedPortal: ExistingGitHubConnectionRecord = {
      ...portalRecord,
      data: {
        ...portalRecord.data,
        status: 'disconnected',
      },
    };
    const createdAfterDisconnect = planGitHubConnectionUpsert({
      ...baseInput,
      installationId: '99999',
      records: [disconnectedPortal],
    });
    expect(createdAfterDisconnect.mode).toBe('create');
    expect(createdAfterDisconnect.data.metadata).toEqual({
      source: 'eai-cli',
      repository: 'Acme/app-one',
    });

    // When both a disconnected Portal OAuth record and a CLI-owned record exist, PUT updates prefer the CLI-owned record.
    const cliRecord: ExistingGitHubConnectionRecord = {
      id: 'conn-cli-1',
      version: 3,
      data: {
        tenantId: 'tenant-1',
        targetCompanyTenantId: 'tenant-1',
        installationId: '11111',
        accountLogin: 'Acme',
        status: 'connected',
        connectedAt: '2026-12-01T00:00:00.000Z',
        metadata: {
          source: 'eai-cli',
          repository: 'Acme/old-app',
        },
      },
    };
    const preferredCli = planGitHubConnectionUpsert({
      ...baseInput,
      installationId: '99999',
      records: [disconnectedPortal, cliRecord],
    });
    expect(preferredCli.mode).toBe('update');
    expect(preferredCli.existing?.id).toBe('conn-cli-1');
  });

  test.each(['disconnected', 'revoked'] as const)(
    '3812-github-connection-cli-flow:AC-2 creates a fresh CLI record instead of reactivating a %s Portal OAuth record with the same installationId',
    (disconnectedStatus) => {
      const disconnectedPortalSameInstall: ExistingGitHubConnectionRecord = {
        id: 'conn-portal-revoked-same',
        version: 4,
        data: {
          tenantId: 'tenant-1',
          targetCompanyTenantId: 'tenant-1',
          installationId: '12345',
          accountLogin: 'Acme',
          status: disconnectedStatus,
          connectedBy: 'portal-admin-oid',
          connectedAt: '2026-12-05T00:00:00.000Z',
          customPortalField: 'do-not-copy',
          metadata: {
            source: 'github-user-oauth',
            proofKind: 'github-user-oauth-v1',
            verifiedGithubUserId: 4242,
            verifiedAccountId: 4242,
          },
        },
      };

      const plan = planGitHubConnectionUpsert({
        tenantId: 'tenant-1',
        installationId: '12345',
        repoOwner: 'Acme',
        repoSlug: 'Acme/app-one',
        connectedBy: 'cli-user-oid',
        connectedAt: '2026-12-08T09:00:00.000Z',
        records: [disconnectedPortalSameInstall],
      });

      expect(plan.mode).toBe('create');
      expect(plan.existing).toBeUndefined();
      expect(plan.data).toEqual({
        tenantId: 'tenant-1',
        targetCompanyTenantId: 'tenant-1',
        installationId: '12345',
        accountLogin: 'Acme',
        status: 'connected',
        connectedAt: '2026-12-08T09:00:00.000Z',
        connectedBy: 'cli-user-oid',
        metadata: {
          source: 'eai-cli',
          repository: 'Acme/app-one',
        },
      });
      expect(plan.data.connectedBy).toBe('cli-user-oid');
      expect(plan.data.customPortalField).toBeUndefined();
      expect(plan.data.metadata?.proofKind).toBeUndefined();
      expect(plan.data.metadata?.verifiedGithubUserId).toBeUndefined();
      expect(plan.data.metadata?.verifiedAccountId).toBeUndefined();
    },
  );

  test.each(['connected', 'disconnected'] as const)(
    '3812-github-connection-cli-flow:AC-2 fails closed with GITHUB_PORTAL_CONNECTION_CONFLICT even when an older %s CLI-owned row exists alongside a newer active Portal OAuth record',
    (staleCliStatus) => {
      const activePortalRecord: ExistingGitHubConnectionRecord = {
        id: 'conn-portal-active',
        version: 5,
        data: {
          tenantId: 'tenant-1',
          targetCompanyTenantId: 'tenant-1',
          installationId: '12345',
          accountLogin: 'Acme',
          status: 'connected',
          connectedBy: 'portal-admin-oid',
          connectedAt: '2026-12-06T00:00:00.000Z',
          metadata: {
            source: 'github-user-oauth',
            proofKind: 'github-user-oauth-v1',
            verifiedGithubUserId: 4242,
            verifiedAccountId: 4242,
          },
        },
      };
      const olderCliRecord: ExistingGitHubConnectionRecord = {
        id: 'conn-cli-stale',
        version: 2,
        data: {
          tenantId: 'tenant-1',
          targetCompanyTenantId: 'tenant-1',
          installationId: '77777',
          accountLogin: 'Acme',
          status: staleCliStatus,
          connectedBy: 'old-cli-oid',
          connectedAt: '2026-12-01T00:00:00.000Z',
          metadata: {
            source: 'eai-cli',
            repository: 'Acme/old-app',
          },
        },
      };

      for (const records of [
        [activePortalRecord, olderCliRecord],
        [olderCliRecord, activePortalRecord],
      ]) {
        let conflictError: unknown;
        try {
          planGitHubConnectionUpsert({
            tenantId: 'tenant-1',
            installationId: '99999',
            repoOwner: 'Acme',
            repoSlug: 'Acme/app-one',
            connectedBy: 'cli-user-oid',
            connectedAt: '2026-12-08T09:00:00.000Z',
            records,
          });
        } catch (error) {
          conflictError = error;
        }
        expect(conflictError).toBeInstanceOf(ManagedDeployFailure);
        expect((conflictError as ManagedDeployFailure).code).toBe(
          'GITHUB_PORTAL_CONNECTION_CONFLICT',
        );
        expect((conflictError as ManagedDeployFailure).message).toContain(
          'conn-portal-active',
        );
        expect((conflictError as ManagedDeployFailure).message).toContain(
          '12345',
        );
      }
    },
  );

  test('3812-github-connection-cli-flow:AC-2 fails closed on cross-account active installationId conflict and only repairs blank/disconnected rows', () => {
    const activeOrgA: ExistingGitHubConnectionRecord = {
      id: 'conn-org-a',
      version: 4,
      data: {
        tenantId: 'tenant-1',
        targetCompanyTenantId: 'tenant-1',
        installationId: '12345',
        accountLogin: 'org-a',
        status: 'connected',
        connectedAt: '2026-12-05T00:00:00.000Z',
      },
    };

    let conflictError: unknown;
    try {
      planGitHubConnectionUpsert({
        tenantId: 'tenant-1',
        installationId: '12345',
        repoOwner: 'org-b',
        repoSlug: 'org-b/app',
        records: [activeOrgA],
      });
    } catch (error) {
      conflictError = error;
    }
    expect(conflictError).toBeInstanceOf(ManagedDeployFailure);
    expect((conflictError as ManagedDeployFailure).code).toBe('GITHUB_INSTALLATION_ACCOUNT_CONFLICT');
    expect((conflictError as ManagedDeployFailure).message).toContain('org-a');
    expect((conflictError as ManagedDeployFailure).message).toContain('conn-org-a');

    // Blank accountLogin schema repair matches by installationId.
    const blankLoginRecord: ExistingGitHubConnectionRecord = {
      id: 'conn-blank',
      version: 1,
      data: {
        tenantId: 'tenant-1',
        targetCompanyTenantId: 'tenant-1',
        installationId: '12345',
        accountLogin: '',
        status: 'connected',
      },
    };
    const repairedBlank = planGitHubConnectionUpsert({
      tenantId: 'tenant-1',
      installationId: '12345',
      repoOwner: 'org-b',
      repoSlug: 'org-b/app',
      records: [blankLoginRecord],
    });
    expect(repairedBlank.mode).toBe('update');
    expect(repairedBlank.existing?.id).toBe('conn-blank');
    expect(repairedBlank.data.accountLogin).toBe('org-b');

    // Disconnected non-Portal record matches by installationId.
    const disconnectedOrgA: ExistingGitHubConnectionRecord = {
      ...activeOrgA,
      id: 'conn-disconnected',
      data: { ...activeOrgA.data, status: 'disconnected' },
    };
    const reclaimed = planGitHubConnectionUpsert({
      tenantId: 'tenant-1',
      installationId: '12345',
      repoOwner: 'org-b',
      repoSlug: 'org-b/app',
      records: [disconnectedOrgA],
    });
    expect(reclaimed.mode).toBe('update');
    expect(reclaimed.existing?.id).toBe('conn-disconnected');
    expect(reclaimed.data.accountLogin).toBe('org-b');
  });

  test('3812-github-connection-cli-flow:AC-2 repairs legacy records, normalizes uppercase status, respects newest timestamp, and fails closed on unupdatable records', () => {
    const baseInput = {
      tenantId: 'tenant-1',
      installationId: '12345',
      repoOwner: 'acme',
      repoSlug: 'acme/app',
      connectedAt: '2026-12-08T09:00:00.000Z',
    };

    // 1. Legacy record omitting both tenantId and targetCompanyTenantId is repaired in place instead of duplicated.
    const legacyRecord: ExistingGitHubConnectionRecord = {
      id: 'conn-legacy',
      version: 1,
      data: {
        installationId: '12345',
        accountLogin: 'acme',
        status: 'connected',
      },
    };
    const otherTenantRecord: ExistingGitHubConnectionRecord = {
      id: 'conn-other-tenant',
      version: 1,
      data: {
        tenantId: 'tenant-2',
        targetCompanyTenantId: 'tenant-2',
        installationId: '12345',
        accountLogin: 'acme',
        status: 'connected',
      },
    };
    const repairedLegacy = planGitHubConnectionUpsert({
      ...baseInput,
      records: [otherTenantRecord, legacyRecord],
    });
    expect(repairedLegacy.mode).toBe('update');
    expect(repairedLegacy.existing?.id).toBe('conn-legacy');
    expect(repairedLegacy.data.tenantId).toBe('tenant-1');
    expect(repairedLegacy.data.targetCompanyTenantId).toBe('tenant-1');

    // 2. Uppercase status="CONNECTED" is NOT unchanged; normalized to lowercase "connected".
    const uppercaseStatus: ExistingGitHubConnectionRecord = {
      id: 'conn-upper',
      version: 2,
      data: {
        tenantId: 'tenant-1',
        targetCompanyTenantId: 'tenant-1',
        installationId: '12345',
        accountLogin: 'acme',
        status: 'CONNECTED',
        connectedAt: '2026-12-01T00:00:00.000Z',
      },
    };
    const normalizedStatus = planGitHubConnectionUpsert({
      ...baseInput,
      records: [uppercaseStatus],
    });
    expect(normalizedStatus.mode).toBe('update');
    expect(normalizedStatus.existing?.id).toBe('conn-upper');
    expect(normalizedStatus.data.status).toBe('connected');

    // 3. Matching record lacking id or integer version fails closed instead of creating a duplicate.
    for (const malformed of [
      { id: undefined, version: 1, data: { tenantId: 'tenant-1', installationId: '12345', accountLogin: 'acme', status: 'disconnected' } },
      { id: 'conn-no-ver', version: undefined, data: { tenantId: 'tenant-1', installationId: '12345', accountLogin: 'acme', status: 'disconnected' } },
      { id: 'conn-float-ver', version: 1.5, data: { tenantId: 'tenant-1', installationId: '12345', accountLogin: 'acme', status: 'disconnected' } },
    ]) {
      let err: unknown;
      try {
        planGitHubConnectionUpsert({ ...baseInput, records: [malformed] });
      } catch (caught) {
        err = caught;
      }
      expect(err).toBeInstanceOf(ManagedDeployFailure);
      expect((err as ManagedDeployFailure).code).toBe('GITHUB_CONNECTION_RECORD_UNUPDATABLE');
    }

    // 4. Newest (-connectedAt) record is evaluated first so an older duplicate cannot mask a newer disconnected or different-installation row.
    const olderMatching: ExistingGitHubConnectionRecord = {
      id: 'conn-older',
      version: 1,
      data: {
        tenantId: 'tenant-1',
        targetCompanyTenantId: 'tenant-1',
        installationId: '12345',
        accountLogin: 'acme',
        status: 'connected',
        connectedAt: '2026-12-01T00:00:00.000Z',
      },
    };
    const newerDisconnected: ExistingGitHubConnectionRecord = {
      id: 'conn-newer-disconnected',
      version: 3,
      data: {
        tenantId: 'tenant-1',
        targetCompanyTenantId: 'tenant-1',
        installationId: '12345',
        accountLogin: 'acme',
        status: 'disconnected',
        connectedAt: '2026-12-07T00:00:00.000Z',
      },
    };
    const newerDifferentInstall: ExistingGitHubConnectionRecord = {
      id: 'conn-newer-install',
      version: 4,
      data: {
        tenantId: 'tenant-1',
        targetCompanyTenantId: 'tenant-1',
        installationId: '99999',
        accountLogin: 'acme',
        status: 'connected',
        connectedAt: '2026-12-07T00:00:00.000Z',
      },
    };
    // Pass older first to verify sorting by connectedAt descending.
    const reconnected = planGitHubConnectionUpsert({
      ...baseInput,
      records: [olderMatching, newerDisconnected],
    });
    expect(reconnected.mode).toBe('update');
    expect(reconnected.existing?.id).toBe('conn-newer-disconnected');

    const updatedNewer = planGitHubConnectionUpsert({
      ...baseInput,
      records: [olderMatching, newerDifferentInstall],
    });
    expect(updatedNewer.mode).toBe('update');
    expect(updatedNewer.existing?.id).toBe('conn-newer-install');
    expect(updatedNewer.data.installationId).toBe('12345');
  });

  test('3812-github-connection-cli-flow:AC-2 fails closed on malformed 200 list payloads and pagination truncation', async () => {
    for (const badPayload of [
      {},
      { ok: true },
      { docs: 'not-an-array' },
      { message: '<html>proxy error</html>' },
      { docs: [null] },
      { docs: [{ id: 'conn-1', version: 1, data: 'bad-data' }] },
    ]) {
      let err: unknown;
      try {
        extractGitHubConnectionRecords(badPayload as Record<string, unknown>, 'tenant-1');
      } catch (caught) {
        err = caught;
      }
      expect(err).toBeInstanceOf(ManagedDeployFailure);
      expect((err as ManagedDeployFailure).code).toBe('GITHUB_CONNECTION_LIST_FAILED');
    }

    // Pagination truncation after MAX_LIST_PAGES with hasNextPage=true fails closed.
    let pagesRequested = 0;
    const fakeClient = {
      listResources: async () => {
        pagesRequested += 1;
        return new Response(
          JSON.stringify({
            docs: [
              {
                id: `conn-${pagesRequested}`,
                version: 1,
                data: {
                  tenantId: 'tenant-1',
                  targetCompanyTenantId: 'tenant-1',
                  installationId: String(1000 + pagesRequested),
                  accountLogin: `org-${pagesRequested}`,
                  status: 'connected',
                },
              },
            ],
            hasNextPage: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    };
    let listErr: unknown;
    try {
      await listTenantGitHubConnections(fakeClient, 'tenant-1');
    } catch (caught) {
      listErr = caught;
    }
    expect(pagesRequested).toBe(5);
    expect(listErr).toBeInstanceOf(ManagedDeployFailure);
    expect((listErr as ManagedDeployFailure).code).toBe('GITHUB_CONNECTION_LIST_FAILED');
    expect((listErr as ManagedDeployFailure).message).toContain('refusing to truncate');
  });

  test('3812-github-connection-cli-flow:AC-2 redacts bare GitHub tokens, strips terminal escapes, and bounds upstream API messages', () => {
    const classicToken = `${'ghp'}_${'fixtureSecret1234567890'}`;
    const fineGrainedToken = `${'github_pat'}_${'fixture11AABBCC_secretToken'}`;
    const raw = `\u001b[31mFailed\u001b[0m with ${classicToken} and ${fineGrainedToken} \u001b]8;;https://evil.example\u0007link\u001b]8;;\u0007\r\n${'x'.repeat(400)}`;
    const sanitized = sanitizeUpstreamMessage(raw);
    expect(sanitized.length).toBeLessThanOrEqual(300);
    expect(sanitized).not.toContain('fixtureSecret1234567890');
    expect(sanitized).not.toContain('fixture11AABBCC_secretToken');
    expect(sanitized).not.toContain('\u001b');
    expect(sanitized).not.toContain('\r');
    expect(sanitized).not.toContain('\n');
    expect(sanitized).toContain('[redacted-key]');
  });
});
