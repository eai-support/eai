import { afterEach, describe, expect, test, vi } from 'vitest';
import { PlatformAPIClient, isManagedPublicRequestTimeout } from '../../src/lib/api.js';
import * as auth from '../../src/lib/auth.js';
import * as profile from '../../src/lib/profile.js';
import { responseOperation } from '../../src/lib/eai-managed-source-operation-client.js';
import { recoverFailedCliManagedReview } from '../../src/lib/eai-managed-source-review-failure-client.js';
import { validateManagedDeployInput } from '../../src/commands/eai-managed-deploy-validation.js';
import type { CliManagedSourceScope } from '../../src/lib/eai-managed-source-client.js';
import type { ManagedDeployOptions } from '../../src/commands/eai-managed-deploy-contract.js';

const scope: CliManagedSourceScope = { tenantId: 'company', appKey: 'my-app', targetTenantId: 'runtime', environment: 'preview', actorId: 'eai-user-oid' };
const operationId = 'cli-managed-' + 'e'.repeat(32);
const portal = 'https://test-admin-portal.myenterprise.ai';
const failedChecks = [{
  name: 'Validate generated source',
  conclusion: 'failure',
  checkRunId: 1,
  htmlUrl: 'https://github.com/eai-generated-apps/app/runs/1',
}];
const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => { vi.restoreAllMocks(); profile.setActiveProfile('default'); });

function client(): PlatformAPIClient {
  vi.spyOn(auth, 'getAccessToken').mockResolvedValue('cli-access-token');
  return new PlatformAPIClient('https://test-api.au.myenterprise.ai/public', scope.tenantId);
}

describe('EAI-managed review failure recovery', () => {
  test('posts only the exact operation scope with the CLI bearer and returns the failing checks', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({
      operationId, status: 'failed', error: { code: 'managed_review_checks_failed', failedChecks },
    }));
    const result = await recoverFailedCliManagedReview(client(), scope, operationId, portal);
    expect(result).toEqual({
      operationId,
      status: 'failed',
      failedChecks: [{ name: 'Validate generated source', conclusion: 'failure', htmlUrl: failedChecks[0].htmlUrl }],
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${portal}/api/platform/generated-apps/cli-managed-source/managed-review-failure`);
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer cli-access-token');
    expect(JSON.parse(String(init!.body))).toEqual({
      tenantId: 'company', appKey: 'my-app', targetTenantId: 'runtime', environment: 'preview', operationId,
    });
    expect(init!.redirect).toBe('error');
  });

  test('3811-cli-review-recovery-409-message:AC-1 surfaces sanitized Portal 4xx refusal messages while redacting credentials and terminal controls', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(
      { error: 'cli_managed_review_failure', message: 'EAI review checks are still running; try again when they finish.' }, 409,
    ));
    await expect(recoverFailedCliManagedReview(client(), scope, operationId, portal)).rejects.toMatchObject({
      code: 'MANAGED_REVIEW_RECOVERY_REFUSED',
      message: `The EAI review recovery did not return a confirmed result (HTTP 409): EAI review checks are still running; try again when they finish. Preserve operation ${operationId} and inspect it before starting another publication.`,
      details: {
        httpStatus: 409,
        operationId,
        serverMessage: 'EAI review checks are still running; try again when they finish.',
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(
      { error: 'cli_managed_review_failure', message: 'No required EAI review check failed.' }, 409,
    ));
    await expect(recoverFailedCliManagedReview(client(), scope, operationId, portal)).rejects.toMatchObject({
      code: 'MANAGED_REVIEW_RECOVERY_REFUSED',
      message: expect.stringContaining('No required EAI review check failed.'),
      details: { httpStatus: 409, operationId, serverMessage: 'No required EAI review check failed.' },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(
      { error: 'cli_managed_review_failure', message: 'CLI source operation is not available to this actor.' }, 404,
    ));
    await expect(recoverFailedCliManagedReview(client(), scope, operationId, portal)).rejects.toMatchObject({
      code: 'MANAGED_REVIEW_RECOVERY_UNAVAILABLE',
      message: expect.stringContaining('(HTTP 404): CLI source operation is not available to this actor.'),
      details: { httpStatus: 404, operationId, serverMessage: 'CLI source operation is not available to this actor.' },
    });
    const credentialKey = 'token';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(
      {
        error: 'cli_managed_review_failure',
        message: `Refused\u001b[31m \u202eBearer abc leaked with ${credentialKey}=fixture-val and cli-access-token\nnext line\u001b]8;;https://evil.example\u0007link\u001b]8;;\u0007`,
      },
      409,
    ));
    const secretErr = await recoverFailedCliManagedReview(client(), scope, operationId, portal).catch((err: unknown) => err) as Error & { details?: Record<string, unknown> };
    expect(secretErr.message).toContain('Bearer [redacted]');
    expect(secretErr.message).toContain(`${credentialKey}=[redacted]`);
    expect(secretErr.message).not.toContain('Bearer abc');
    expect(secretErr.message).not.toContain('fixture-val');
    expect(secretErr.message).not.toContain('cli-access-token');
    expect(secretErr.message).not.toContain('\u001b');
    expect(secretErr.message).not.toContain('\u202e');
    expect(secretErr.message).not.toContain('\n');
    expect(secretErr.message).not.toContain('evil.example');
    expect(secretErr.details?.serverMessage).toBe(`Refused Bearer [redacted] leaked with ${credentialKey}=[redacted] and [redacted] next linelink`);
  });

  test.each([
    ['Bearer SGR split', `Bearer \u001b[31m${'secret123'}`, 'Bearer [redacted]', ['secret123', '\u001b']],
    ['Basic SGR split', `Basic \u001b[31m${'dXNlcjp' + 'wYXNz'} leaked`, 'Basic [redacted] leaked', ['dXNlcjp' + 'wYXNz', '\u001b']],
    ['Bearer zero-width split', `Bearer \u200b${'secret123'}`, 'Bearer [redacted]', ['secret123', '\u200b']],
    ['credential key zero-width split', `${'tok'}\u200b${'en'}=fixture-val`, `${'tok'}${'en'}=[redacted]`, ['fixture-val', '\u200b']],
    ['access credential zero-width split', `${'cli-access-'}\u200b${'token'}`, '[redacted]', ['cli-access-' + 'token', '\u200b']],
    ['access credential SGR split', `${'cli-access-'}\u001b[31m${'token'}`, '[redacted]', ['cli-access-' + 'token', '\u001b']],
    ['query sig zero-width split', `https://blob.example/?si\u200bg=${'sas123'}`, 'https://blob.example/?sig=[redacted]', ['sas123', '\u200b']],
  ])('3811-cli-review-recovery-409-message:AC-1 strips VT escapes and format controls before redacting (%s)', async (_label, rawMessage, expectedServerMessage, forbiddenSubstrings) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(
      { error: 'cli_managed_review_failure', message: rawMessage }, 409,
    ));
    const err = await recoverFailedCliManagedReview(client(), scope, operationId, portal)
      .catch((error: unknown) => error) as Error & { code?: string; details?: Record<string, unknown> };
    expect(err.code).toBe('MANAGED_REVIEW_RECOVERY_REFUSED');
    expect(err.details).toEqual({
      httpStatus: 409,
      operationId,
      serverMessage: expectedServerMessage,
    });
    expect(err.message).toContain(expectedServerMessage);
    for (const forbidden of forbiddenSubstrings) {
      expect(err.message).not.toContain(forbidden);
      expect(String(err.details?.serverMessage)).not.toContain(forbidden);
    }
  });

  test('3811-cli-review-recovery-409-message:AC-1 caps sanitized Portal 4xx messages at 300 characters', async () => {
    const longMessage = `${'a'.repeat(300)}overflow-tail`;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(
      { error: 'cli_managed_review_failure', message: longMessage }, 409,
    ));
    const err = await recoverFailedCliManagedReview(client(), scope, operationId, portal)
      .catch((error: unknown) => error) as Error & { code?: string; details?: Record<string, unknown> };
    expect(err.code).toBe('MANAGED_REVIEW_RECOVERY_REFUSED');
    expect(err.details).toEqual({
      httpStatus: 409,
      operationId,
      serverMessage: 'a'.repeat(300),
    });
    expect((err.details?.serverMessage as string).length).toBe(300);
    expect(err.message).toBe(
      `The EAI review recovery did not return a confirmed result (HTTP 409): ${'a'.repeat(300)}. Preserve operation ${operationId} and inspect it before starting another publication.`,
    );
    expect(err.message).not.toContain('overflow-tail');

    const spacedLongMessage = `${'b'.repeat(299)} ${'c'.repeat(20)}`;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(
      { error: 'cli_managed_review_failure', message: spacedLongMessage }, 409,
    ));
    const spacedErr = await recoverFailedCliManagedReview(client(), scope, operationId, portal)
      .catch((error: unknown) => error) as Error & { code?: string; details?: Record<string, unknown> };
    expect(spacedErr.details).toEqual({
      httpStatus: 409,
      operationId,
      serverMessage: 'b'.repeat(299),
    });
    expect(spacedErr.message).toContain(`(HTTP 409): ${'b'.repeat(299)}. Preserve operation`);
  });

  test.each([123, {}, [], null])(
    '3811-cli-review-recovery-409-message:AC-1 ignores non-string Portal 4xx JSON message (%j)',
    async nonStringMessage => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(
        { error: 'cli_managed_review_failure', message: nonStringMessage }, 409,
      ));
      const err = await recoverFailedCliManagedReview(client(), scope, operationId, portal)
        .catch((error: unknown) => error) as Error & { code?: string; details?: Record<string, unknown> };
      expect(err.code).toBe('MANAGED_REVIEW_RECOVERY_REFUSED');
      expect(err.message).toBe(
        `The EAI review recovery did not return a confirmed result (HTTP 409). Preserve operation ${operationId} and inspect it before starting another publication.`,
      );
      expect(err.details).toEqual({ httpStatus: 409, operationId });
      expect(err.details).not.toHaveProperty('serverMessage');
    },
  );

  test('replaces Portal refusal text with fixed guidance and the known operation', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(
      { error: 'cli_managed_review_failure', message: 'Internal upstream stack trace' }, 503,
    ));
    const serverErr = await recoverFailedCliManagedReview(client(), scope, operationId, portal).catch((err: unknown) => err) as Error & { details?: Record<string, unknown> };
    expect(serverErr.message).toBe(
      `The EAI review recovery did not return a confirmed result (HTTP 503). Preserve operation ${operationId} and inspect it before starting another publication.`,
    );
    expect(serverErr.details).toEqual({ httpStatus: 503, operationId });

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('not-json', { status: 409 }));
    await expect(recoverFailedCliManagedReview(client(), scope, operationId, portal)).rejects.toMatchObject({
      code: 'MANAGED_REVIEW_RECOVERY_REFUSED',
      message: `The EAI review recovery did not return a confirmed result (HTTP 409). Preserve operation ${operationId} and inspect it before starting another publication.`,
      details: { httpStatus: 409, operationId },
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(
      { error: 'cli_managed_review_failure', message: '\u001b[31m\u200b   \n' }, 409,
    ));
    await expect(recoverFailedCliManagedReview(client(), scope, operationId, portal)).rejects.toMatchObject({
      code: 'MANAGED_REVIEW_RECOVERY_REFUSED',
      message: `The EAI review recovery did not return a confirmed result (HTTP 409). Preserve operation ${operationId} and inspect it before starting another publication.`,
      details: { httpStatus: 409, operationId },
    });
  });

  test('strips terminal control sequences and refuses links that are not plain GitHub URLs', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({
      operationId, status: 'failed',
      error: { code: 'managed_review_checks_failed', failedChecks: [{ ...failedChecks[0], name: 'Validate\u001b[31m source' }] },
    }));
    const result = await recoverFailedCliManagedReview(client(), scope, operationId, portal);
    expect(result.failedChecks[0].name).toBe('Validate[31m source');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({
      operationId, status: 'failed',
      error: { code: 'managed_review_checks_failed', failedChecks: [{ ...failedChecks[0], htmlUrl: 'https://github.com/x/\u001b]8;;evil' }] },
    }));
    await expect(recoverFailedCliManagedReview(client(), scope, operationId, portal)).rejects.toMatchObject({
      code: 'MANAGED_REVIEW_RECOVERY_UNCERTAIN',
    });
  });

  test('strips Unicode format and bidi characters from check names', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({
      operationId, status: 'failed',
      error: { code: 'managed_review_checks_failed', failedChecks: [{ ...failedChecks[0], name: 'Validate\u202e\u200b\u2066 source\ufeff', conclusion: 'fail\u200dure' }] },
    }));
    const result = await recoverFailedCliManagedReview(client(), scope, operationId, portal);
    expect(result.failedChecks[0]).toMatchObject({ name: 'Validate source', conclusion: 'failure' });
  });

  test.each(['null', '[]', '"failed"', '42'])('treats a successful non-object body %s as uncertain', async body => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 200 }));
    await expect(recoverFailedCliManagedReview(client(), scope, operationId, portal)).rejects.toMatchObject({
      code: 'MANAGED_REVIEW_RECOVERY_UNCERTAIN',
    });
  });

  test.each([200, 409, 503])('treats a failed body read after a %i response as uncertain', async status => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new TypeError('socket reset')); },
    }), { status }));
    await expect(recoverFailedCliManagedReview(client(), scope, operationId, portal)).rejects.toMatchObject({
      code: 'MANAGED_REVIEW_RECOVERY_UNCERTAIN',
      message: expect.stringContaining(`--recover-failed-review ${operationId}`),
    });
  });

  test('treats a body read that outlives the managed deadline as uncertain', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({
      start() { /* never delivers */ },
    }), { status: 409 }));
    const managed = client();
    const controller = new AbortController();
    vi.spyOn(managed, 'managedSourceUploadSignal').mockReturnValue(controller.signal);
    const pending = recoverFailedCliManagedReview(managed, scope, operationId, portal);
    setTimeout(() => controller.abort(new Error('deadline')), 10);
    await expect(pending).rejects.toMatchObject({ code: 'MANAGED_REVIEW_RECOVERY_UNCERTAIN' });
  });

  test('stops reading an oversized Portal response instead of buffering it', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(16 * 1024).fill(0x20);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
      pull(controller) { pulled += 1; controller.enqueue(chunk); },
    }), { status: 200 }));
    await expect(recoverFailedCliManagedReview(client(), scope, operationId, portal)).rejects.toMatchObject({
      code: 'MANAGED_REVIEW_RECOVERY_UNCERTAIN',
    });
    expect(pulled).toBeLessThan(10);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('x'.repeat(1024 * 1024), { status: 409 }));
    await expect(recoverFailedCliManagedReview(client(), scope, operationId, portal)).rejects.toMatchObject({
      code: 'MANAGED_REVIEW_RECOVERY_REFUSED',
      message: `The EAI review recovery did not return a confirmed result (HTTP 409). Preserve operation ${operationId} and inspect it before starting another publication.`,
    });
  });

  test('treats a mismatched result as uncertain', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({
      operationId: 'cli-managed-' + 'f'.repeat(32), status: 'failed', error: { code: 'managed_review_checks_failed', failedChecks },
    }));
    await expect(recoverFailedCliManagedReview(client(), scope, operationId, portal)).rejects.toMatchObject({
      code: 'MANAGED_REVIEW_RECOVERY_UNCERTAIN',
    });
  });

  test('refuses an unapproved Portal or operation before sending anything', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    await expect(recoverFailedCliManagedReview(client(), scope, operationId, 'https://attacker.example')).rejects.toMatchObject({
      code: 'MANAGED_REVIEW_RECOVERY_INVALID',
    });
    await expect(recoverFailedCliManagedReview(client(), scope, 'source-unknown-1', portal)).rejects.toMatchObject({
      code: 'MANAGED_REVIEW_RECOVERY_INVALID',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('safe managed-source conflicts (Issues2025#3637)', () => {
  test('names an active earlier publish and the recovery command', async () => {
    await expect(responseOperation(json(
      { error: 'CLI_MANAGED_SOURCE_OPERATION_ACTIVE', message: 'An earlier CLI managed source operation is still active.' }, 409,
    ))).rejects.toMatchObject({
      code: 'CLI_MANAGED_SOURCE_OPERATION_ACTIVE',
      message: expect.stringContaining('--recover-failed-review <operation-id>'),
    });
  });

  test.each([
    ['CLI_MANAGED_SOURCE_PREDECESSOR_AMBIGUOUS', 'More than one earlier failed EAI publish could be continued'],
    ['CLI_MANAGED_REVIEW_FAILURE_LIMIT', 'reached the limit of failed EAI reviews'],
  ])('maps %s to fixed support guidance', async (code, text) => {
    await expect(responseOperation(json({ error: code, message: 'Upstream detail.' }, 409))).rejects.toMatchObject({
      code,
      message: expect.stringContaining(text),
      nextAction: expect.stringContaining('confirm the outcome'),
    });
  });

  test('keeps unknown rejections generic', async () => {
    await expect(responseOperation(json(
      { error: 'CLI_MANAGED_SOURCE_UPSTREAM_REJECTED', message: 'The managed source request was rejected.' }, 409,
    ))).rejects.toMatchObject({ code: 'MANAGED_SOURCE_UNAVAILABLE' });
  });

  test.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])('does not read inherited guidance for %s', async code => {
    await expect(responseOperation(json({ error: code }, 409))).rejects.toMatchObject({
      code: 'MANAGED_SOURCE_UNAVAILABLE',
      message: expect.stringContaining('Managed source operation is unavailable (409)'),
    });
  });

  test('keeps the managed request timeout when a 409 body read expires', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    let reading!: () => void;
    const bodyReadStarted = new Promise<void>(resolve => { reading = resolve; });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const signal = init!.signal!;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
        pull() { reading(); },
      }, { highWaterMark: 0 });
      return new Response(body, { status: 409 });
    });
    const response = await new PlatformAPIClient('https://example.test', 'tenant-parent')
      .getAppProvisioningJob('planning-portal', 'app-prov-owned', 'runtime-child', 25);
    const failure = responseOperation(response).catch((error: unknown) => error);
    // Expire only after the body reader starts; CPU contention cannot move this timeout before response headers.
    await bodyReadStarted;
    const reason = new DOMException('Fixture managed deadline', 'TimeoutError');
    deadline.abort(reason);
    expect(timeout).toHaveBeenCalledWith(25);
    const error = await failure;
    expect(error).toBe(reason);
    expect(isManagedPublicRequestTimeout(error)).toBe(true);
  });
});

describe('--recover-failed-review input', () => {
  const base = {
    target: 'eai', tenantId: 'company', targetTenantId: 'runtime', workflow: '.github/workflows/eai-app.yml',
    environment: 'preview', timeout: '60', branch: 'main', format: 'text',
  } as unknown as ManagedDeployOptions;

  test('accepts one exact EAI-maintained operation ID', () => {
    expect(validateManagedDeployInput('my-app', { ...base, recoverFailedReview: operationId }).recoverReviewOperationId)
      .toBe(operationId);
  });

  test.each([
    [{ recoverFailedReview: operationId, resume: operationId }, 'DEPLOY_MODE_CONFLICT'],
    [{ recoverFailedReview: operationId, retry: operationId }, 'DEPLOY_MODE_CONFLICT'],
    [{ recoverFailedReview: 'source-unknown-abc123' }, 'SOURCE_OPERATION_ID_INVALID'],
    [{ recoverFailedReview: operationId, source: 'eai-managed' }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedReview: operationId, source: 'customer-owned' }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedReview: operationId, repo: 'customer/app' }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedReview: operationId, githubLinkSession: 'github-link-123' }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedReview: operationId, installationId: '123' }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedReview: operationId, commit: 'a'.repeat(40) }, 'RECOVERY_OPTION_CONFLICT'],
    [{ recoverFailedReview: operationId, branch: 'release' }, 'RECOVERY_OPTION_CONFLICT'],
  ])('rejects %o', (changes, code) => {
    expect(() => validateManagedDeployInput('my-app', { ...base, ...changes } as ManagedDeployOptions))
      .toThrow(expect.objectContaining({ code }));
  });
});
