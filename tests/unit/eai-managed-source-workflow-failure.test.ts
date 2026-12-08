import { afterEach, describe, expect, test, vi } from 'vitest';
import { PlatformAPIClient } from '../../src/lib/api.js';
import * as auth from '../../src/lib/auth.js';
import * as profile from '../../src/lib/profile.js';
import { responseOperation } from '../../src/lib/eai-managed-source-operation-client.js';
import {
  DEPLOYMENT_WORKFLOW_FAILURE_CODE,
  WORKFLOW_FAILURE_REQUEST_SCHEMA_VERSION,
  WORKFLOW_FAILURE_SCHEMA_VERSION,
  recoverFailedCliManagedDeploymentWorkflow,
  sanitizeWorkflowFailureServerText,
} from '../../src/lib/eai-managed-source-workflow-failure-client.js';
import { validateManagedDeployInput } from '../../src/commands/eai-managed-deploy-validation.js';
import type {
  CliManagedDeploymentWorkflowFailure,
  CliManagedSourceOperation,
  CliManagedSourceScope,
} from '../../src/lib/eai-managed-source-client.js';
import type { ManagedDeployOptions } from '../../src/commands/eai-managed-deploy-contract.js';

const scope: CliManagedSourceScope = {
  tenantId: 'company',
  appKey: 'my-app',
  targetTenantId: 'runtime',
  environment: 'preview',
  actorId: 'eai-user-oid',
};
const operationId = 'cli-managed-' + 'd'.repeat(32);
const apiBase = 'https://test-api.au.myenterprise.ai/public';
const getUrl = `${apiBase}/v4/platform/tenants/${scope.tenantId}/apps/${scope.appKey}/cli-managed-source/operations/${operationId}?targetTenantId=${scope.targetTenantId}&environment=${scope.environment}`;
const postUrl = `${apiBase}/v4/platform/tenants/${scope.tenantId}/apps/${scope.appKey}/cli-managed-source/operations/${operationId}/deployment-workflow-failure`;

const workflowFailureReceipt = (
  overrides: Partial<CliManagedDeploymentWorkflowFailure> = {},
): CliManagedDeploymentWorkflowFailure => ({
  schemaVersion: WORKFLOW_FAILURE_SCHEMA_VERSION,
  receiptSha256: `sha256:${'f'.repeat(64)}`,
  workflowRunId: 456789,
  runAttemptCount: 1,
  recordedAt: '2026-12-08T08:00:00.000Z',
  ...overrides,
});

function managedOperation(
  status: CliManagedSourceOperation['status'] = 'deploying',
  overrides: Partial<CliManagedSourceOperation> = {},
): CliManagedSourceOperation {
  return {
    schemaVersion: 'eai.cli_managed_source_operation.v1',
    sourceMode: 'eai-cli-generated',
    operationId,
    status,
    tenantId: scope.tenantId,
    targetTenantId: scope.targetTenantId,
    appKey: scope.appKey,
    environment: scope.environment,
    actorId: scope.actorId,
    githubLinkSessionId: 'github-link-123',
    templateCommitSha: 'a'.repeat(40),
    bundleSha256: `sha256:${'b'.repeat(64)}`,
    configHash: `sha256:${'c'.repeat(64)}`,
    verifiedGithubUser: {
      id: 123,
      login: 'linked-user',
      proofId: 'proof-123',
      actorId: scope.actorId,
    },
    repositoryAuthority: 'eai-managed',
    repository: { owner: 'eai-generated-apps', name: 'my-app' },
    expiresAt: '2026-12-08T09:00:00.000Z',
    ...overrides,
  };
}

function confirmedFailedOperation(
  workflowOverrides: Partial<CliManagedDeploymentWorkflowFailure> = {},
  opOverrides: Partial<CliManagedSourceOperation> = {},
): CliManagedSourceOperation {
  return managedOperation('failed', {
    error: {
      code: DEPLOYMENT_WORKFLOW_FAILURE_CODE,
      message: 'GitHub Actions deployment workflow run 456789 failed.',
      retryable: false,
    },
    workflowFailure: workflowFailureReceipt(workflowOverrides),
    ...opOverrides,
  });
}

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });

afterEach(() => {
  vi.restoreAllMocks();
  profile.setActiveProfile('default');
});

function client(): PlatformAPIClient {
  vi.spyOn(auth, 'getAccessToken').mockResolvedValue('<fixture-cli-bearer>');
  return new PlatformAPIClient(apiBase, scope.tenantId);
}

describe('3800-managed-deploy-workflow-recovery:AC-1 --recover-failed-deploy validation and client', () => {
  const base = {
    target: 'eai',
    tenantId: 'company',
    targetTenantId: 'runtime',
    workflow: '.github/workflows/eai-app.yml',
    environment: 'preview',
    timeout: '60',
    branch: 'main',
    format: 'text',
  } as unknown as ManagedDeployOptions;

  test('accepts one exact cli-managed operation ID with or without a positive integer --workflow-run-id', () => {
    expect(
      validateManagedDeployInput('my-app', {
        ...base,
        recoverFailedDeploy: operationId,
      }),
    ).toMatchObject({
      recoverDeployOperationId: operationId,
      workflowRunId: undefined,
    });
    expect(
      validateManagedDeployInput('my-app', {
        ...base,
        recoverFailedDeploy: operationId,
        workflowRunId: '123456',
      }),
    ).toMatchObject({
      recoverDeployOperationId: operationId,
      workflowRunId: 123456,
    });
  });

  test.each([
    [{ recoverFailedDeploy: operationId, resume: operationId }, 'DEPLOY_MODE_CONFLICT'],
    [{ recoverFailedDeploy: operationId, retry: operationId }, 'DEPLOY_MODE_CONFLICT'],
    [{ recoverFailedDeploy: operationId, recoverFailedReview: operationId }, 'DEPLOY_MODE_CONFLICT'],
    [{ recoverFailedDeploy: 'source-unknown-abc123' }, 'SOURCE_OPERATION_ID_INVALID'],
    [{ recoverFailedDeploy: 'cli-managed-short' }, 'SOURCE_OPERATION_ID_INVALID'],
    [{ recoverFailedDeploy: '../escape' }, 'SOURCE_OPERATION_ID_INVALID'],
    [{ recoverFailedDeploy: operationId, source: 'eai-managed' }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedDeploy: operationId, source: 'customer-owned' }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedDeploy: operationId, repo: 'customer/app' }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedDeploy: operationId, githubLinkSession: 'github-link-123' }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedDeploy: operationId, installationId: '123' }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedDeploy: operationId, commit: 'a'.repeat(40) }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedDeploy: operationId, branch: 'release' }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedDeploy: operationId, allowIgnoredFile: ['data.json'] }, 'SOURCE_CHOICE_CONFLICT'],
    [{ workflowRunId: '123456' }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedDeploy: operationId, workflowRunId: '0' }, 'WORKFLOW_RUN_ID_INVALID'],
    [{ recoverFailedDeploy: operationId, workflowRunId: '-7' }, 'WORKFLOW_RUN_ID_INVALID'],
    [{ recoverFailedDeploy: operationId, workflowRunId: 'abc' }, 'WORKFLOW_RUN_ID_INVALID'],
    [{ recoverFailedDeploy: operationId, workflowRunId: '12.5' }, 'WORKFLOW_RUN_ID_INVALID'],
    [{ recoverFailedDeploy: operationId, workflowRunId: '1e5' }, 'WORKFLOW_RUN_ID_INVALID'],
    [{ recoverFailedDeploy: operationId, workflowRunId: ' 123 ' }, 'WORKFLOW_RUN_ID_INVALID'],
    [{ recoverFailedDeploy: operationId, workflowRunId: '9007199254740992' }, 'WORKFLOW_RUN_ID_INVALID'],
  ])('rejects invalid input %o with %s', (changes, code) => {
    expect(() =>
      validateManagedDeployInput('my-app', {
        ...base,
        ...changes,
      } as ManagedDeployOptions),
    ).toThrow(expect.objectContaining({ code }));
  });

  test('reads the deploying operation and posts deployment-workflow-failure without workflowRunId for eai-managed', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === getUrl) return json(managedOperation('deploying'));
      if (url === postUrl) return json(confirmedFailedOperation());
      return json({ message: `unexpected ${url}` }, 500);
    });

    const result = await recoverFailedCliManagedDeploymentWorkflow(
      client(),
      scope,
      operationId,
    );

    expect(result).toEqual({
      operationId,
      status: 'failed',
      repositoryAuthority: 'eai-managed',
      error: {
        code: DEPLOYMENT_WORKFLOW_FAILURE_CODE,
        message: 'GitHub Actions deployment workflow run 456789 failed.',
        retryable: false,
      },
      workflowFailure: workflowFailureReceipt(),
      alreadyRecovered: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [calledPostUrl, init] = fetchMock.mock.calls[1];
    expect(calledPostUrl).toBe(postUrl);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      'Bearer <fixture-cli-bearer>',
    );
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      schemaVersion: WORKFLOW_FAILURE_REQUEST_SCHEMA_VERSION,
      targetTenantId: scope.targetTenantId,
      environment: scope.environment,
      githubLinkSessionId: 'github-link-123',
    });
    expect(Object.hasOwn(body, 'workflowRunId')).toBe(false);
  });

  test('forwards explicit workflowRunId when pinned by caller', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === getUrl) return json(managedOperation('deploying'));
      if (url === postUrl) return json(confirmedFailedOperation({ workflowRunId: 987654 }));
      return json({ message: `unexpected ${url}` }, 500);
    });

    const result = await recoverFailedCliManagedDeploymentWorkflow(
      client(),
      scope,
      operationId,
      { workflowRunId: 987654 },
    );

    expect(result.workflowFailure.workflowRunId).toBe(987654);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
      schemaVersion: WORKFLOW_FAILURE_REQUEST_SCHEMA_VERSION,
      targetTenantId: scope.targetTenantId,
      environment: scope.environment,
      githubLinkSessionId: 'github-link-123',
      workflowRunId: 987654,
    });
  });

  test('idempotently replays an already-failed operation with verified workflowFailure without POSTing', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      json(confirmedFailedOperation()),
    );

    const result = await recoverFailedCliManagedDeploymentWorkflow(
      client(),
      scope,
      operationId,
    );

    expect(result.alreadyRecovered).toBe(true);
    expect(result.workflowFailure).toEqual(workflowFailureReceipt());
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Explicit mismatched --workflow-run-id fails closed instead of confirming a different run.
    await expect(
      recoverFailedCliManagedDeploymentWorkflow(client(), scope, operationId, {
        workflowRunId: 111111,
      }),
    ).rejects.toMatchObject({
      code: 'MANAGED_DEPLOY_RECOVERY_REFUSED',
      message: expect.stringContaining('456789'),
    });
  });

  test('fails closed on pending_review and suggests --recover-failed-review without POSTing', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      json(managedOperation('pending_review')),
    );

    await expect(
      recoverFailedCliManagedDeploymentWorkflow(client(), scope, operationId),
    ).rejects.toMatchObject({
      code: 'MANAGED_DEPLOY_RECOVERY_STATUS_INVALID',
      message: expect.stringContaining('pending_review'),
      nextAction: expect.stringContaining(`--recover-failed-review ${operationId}`),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test.each(['completed', 'accepted', 'publishing', 'handoff_pending', 'failed'] as const)(
    'refuses non-deploying status %s (without workflowFailure) before POSTing',
    async (status) => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        json(managedOperation(status)),
      );

      await expect(
        recoverFailedCliManagedDeploymentWorkflow(client(), scope, operationId),
      ).rejects.toMatchObject({
        code: 'MANAGED_DEPLOY_RECOVERY_STATUS_INVALID',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  test('refuses missing githubLinkSessionId before POSTing', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      json(managedOperation('deploying', { githubLinkSessionId: undefined })),
    );

    await expect(
      recoverFailedCliManagedDeploymentWorkflow(client(), scope, operationId),
    ).rejects.toMatchObject({
      code: 'MANAGED_DEPLOY_RECOVERY_INVALID',
      message: expect.stringContaining('GitHub link session'),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('refuses customer-owned deploying operation without --workflow-run-id before POSTing', async () => {
    const customerOp = managedOperation('deploying', {
      repositoryAuthority: 'customer-owned',
      repository: {
        owner: 'customer-org',
        name: 'my-app',
        id: 77,
        nodeId: 'R_kgDOFixture',
        defaultBranch: 'main',
        installationId: '42',
        private: true,
      },
      predecessor: {
        operationId: 'cli-managed-' + '1'.repeat(32),
        integrityHash: `sha256:${'2'.repeat(64)}`,
        mergedCommitSha: '3'.repeat(40),
      },
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(customerOp));

    await expect(
      recoverFailedCliManagedDeploymentWorkflow(client(), scope, operationId),
    ).rejects.toMatchObject({
      code: 'WORKFLOW_RUN_ID_REQUIRED',
      message: expect.stringContaining('--workflow-run-id'),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('strips VT/SGR/C1/Cf controls BEFORE redacting obfuscated credentials in 4xx refusals', async () => {
    const sampleBearer = 'opaque-canary-fixture-1';
    const sampleValue = 'opaque-canary-fixture-2';
    const obfuscated =
      `Workflow\u001b[31m run\u009b31m still running\u200b \u202eBear\u200ber ${sampleBearer} and to\u001b[31mken\u200b=${sampleValue}\u001b[0m`;
    const cleaned = sanitizeWorkflowFailureServerText(obfuscated);
    expect(cleaned).not.toContain('\u001b');
    expect(cleaned).not.toContain('\u009b');
    expect(cleaned).not.toContain('\u200b');
    expect(cleaned).not.toContain('\u202e');
    expect(cleaned).not.toContain('[31m');
    expect(cleaned).not.toContain(sampleBearer);
    expect(cleaned).not.toContain(sampleValue);
    expect(cleaned).toContain('Bearer [redacted]');
    expect(cleaned).toContain(['token', '[redacted]'].join('='));

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) === getUrl) return json(managedOperation('deploying'));
      return json({ error: 'WORKFLOW_STILL_RUNNING', message: obfuscated }, 409);
    });

    let thrown: unknown;
    try {
      await recoverFailedCliManagedDeploymentWorkflow(client(), scope, operationId);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      code: 'MANAGED_DEPLOY_RECOVERY_REFUSED',
      details: { httpStatus: 409, operationId },
    });
    const message = (thrown as Error).message;
    expect(message).toContain('Workflow run still running');
    expect(message).toContain('Bearer [redacted]');
    expect(message).not.toContain(sampleBearer);
    expect(message).not.toContain(sampleValue);
    expect(message).not.toContain('\u001b');
    expect(message).not.toContain('\u200b');
  });

  test('keeps 5xx responses completely generic without leaking raw upstream bodies', async () => {
    const upstreamMarker = 'opaque-5xx-fixture-777';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) === getUrl) return json(managedOperation('deploying'));
      return new Response(`INTERNAL_STACK_TRACE ${upstreamMarker}`, {
        status: 503,
      });
    });

    let thrown: unknown;
    try {
      await recoverFailedCliManagedDeploymentWorkflow(client(), scope, operationId);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      code: 'MANAGED_DEPLOY_RECOVERY_UNAVAILABLE',
      details: { httpStatus: 503, operationId },
    });
    expect(JSON.stringify(thrown)).not.toContain('INTERNAL_STACK_TRACE');
    expect(JSON.stringify(thrown)).not.toContain(upstreamMarker);
  });

  test.each([
    ['non-object body', () => new Response('null', { status: 200 })],
    ['wrong operationId', () => json(confirmedFailedOperation({}, { operationId: 'cli-managed-' + 'e'.repeat(32) }))],
    ['status still deploying', () => json(managedOperation('deploying'))],
    ['missing workflowFailure', () => json(managedOperation('failed', { error: { code: DEPLOYMENT_WORKFLOW_FAILURE_CODE, message: 'failed', retryable: false } }))],
    ['invalid workflowFailure schemaVersion', () => json(confirmedFailedOperation({ schemaVersion: 'wrong.v0' as 'eai.cli_managed_deployment_workflow_failure.v1' }))],
    ['invalid receiptSha256', () => json(confirmedFailedOperation({ receiptSha256: 'not-a-digest' }))],
    ['wrong error code', () => json(confirmedFailedOperation({}, { error: { code: 'other_error', message: 'nope', retryable: false } }))],
    ['retryable true', () => json(confirmedFailedOperation({}, { error: { code: DEPLOYMENT_WORKFLOW_FAILURE_CODE, message: 'nope', retryable: true } }))],
    ['mismatched workflowRunId', () => json(confirmedFailedOperation({ workflowRunId: 999999 }))],
  ])('fails closed when POST 200 response is unverified (%s)', async (_label, makeResponse) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) === getUrl) return json(managedOperation('deploying'));
      return makeResponse();
    });

    await expect(
      recoverFailedCliManagedDeploymentWorkflow(client(), scope, operationId, {
        workflowRunId: 456789,
      }),
    ).rejects.toMatchObject({
      code: 'MANAGED_DEPLOY_RECOVERY_UNCERTAIN',
    });
  });

  test('cancels oversized POST responses and treats stream errors as uncertain', async () => {
    let pulls = 0;
    const chunk = new Uint8Array(16 * 1024).fill(0x20);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) === getUrl) return json(managedOperation('deploying'));
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            controller.enqueue(chunk);
          },
        }),
        { status: 200 },
      );
    });
    await expect(
      recoverFailedCliManagedDeploymentWorkflow(client(), scope, operationId),
    ).rejects.toMatchObject({ code: 'MANAGED_DEPLOY_RECOVERY_UNCERTAIN' });
    expect(pulls).toBeLessThan(10);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) === getUrl) return json(managedOperation('deploying'));
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new TypeError('socket reset'));
          },
        }),
        { status: 200 },
      );
    });
    await expect(
      recoverFailedCliManagedDeploymentWorkflow(client(), scope, operationId),
    ).rejects.toMatchObject({ code: 'MANAGED_DEPLOY_RECOVERY_UNCERTAIN' });
  });

  test('refuses invalid operation ID or workflowRunId before any HTTP call', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    await expect(
      recoverFailedCliManagedDeploymentWorkflow(client(), scope, 'source-unknown-1'),
    ).rejects.toMatchObject({ code: 'MANAGED_DEPLOY_RECOVERY_INVALID' });
    await expect(
      recoverFailedCliManagedDeploymentWorkflow(client(), scope, operationId, {
        workflowRunId: 0,
      }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_RUN_ID_INVALID' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('3800-managed-deploy-workflow-recovery:AC-2 safe 409 workflow failure codes', () => {
  test('maps 409 CLI_MANAGED_WORKFLOW_FAILURE_LIMIT cleanly in both responseOperation and workflow recovery', async () => {
    await expect(
      responseOperation(
        json(
          {
            error: 'CLI_MANAGED_WORKFLOW_FAILURE_LIMIT',
            message: 'CLI managed deployment workflow failures exceed the recovery limit.',
          },
          409,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'CLI_MANAGED_WORKFLOW_FAILURE_LIMIT',
      message: expect.stringContaining('limit of failed deployment workflows'),
      details: { httpStatus: 409, serverCode: 'CLI_MANAGED_WORKFLOW_FAILURE_LIMIT' },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) === getUrl) return json(managedOperation('deploying'));
      return json(
        {
          detail: {
            error: 'CLI_MANAGED_WORKFLOW_FAILURE_LIMIT',
            message: 'CLI managed deployment workflow failures exceed the recovery limit.',
          },
        },
        409,
      );
    });
    await expect(
      recoverFailedCliManagedDeploymentWorkflow(client(), scope, operationId),
    ).rejects.toMatchObject({
      code: 'CLI_MANAGED_WORKFLOW_FAILURE_LIMIT',
      message: expect.stringContaining('limit of failed deployment workflows'),
      details: {
        httpStatus: 409,
        serverCode: 'CLI_MANAGED_WORKFLOW_FAILURE_LIMIT',
        operationId,
      },
    });
  });

  test('CLI_MANAGED_SOURCE_OPERATION_ACTIVE guidance names both --recover-failed-review and --recover-failed-deploy', async () => {
    await expect(
      responseOperation(
        json(
          {
            error: 'CLI_MANAGED_SOURCE_OPERATION_ACTIVE',
            message: 'An earlier CLI managed source operation is still active.',
          },
          409,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'CLI_MANAGED_SOURCE_OPERATION_ACTIVE',
      message: expect.stringMatching(
        /--recover-failed-review <operation-id>.*--recover-failed-deploy <operation-id>/,
      ),
    });
  });
});
