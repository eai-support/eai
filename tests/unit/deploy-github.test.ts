import { describe, expect, test } from 'vitest';
import {
  apiErrorCode,
  repositoryNextAction,
} from '../../src/commands/eai-managed-deploy-contract.js';
import {
  buildGitHubConnectionPayload,
  planGitHubConnectionUpsert,
  validateGitHubConnectInput,
  type ExistingGitHubConnectionRecord,
} from '../../src/commands/deploy-github.js';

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
});
