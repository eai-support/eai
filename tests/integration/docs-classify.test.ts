import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PlatformAPIClient, validateDocumentUploadContext, type DocumentUploadContext } from '../../src/lib/api.js';
import { docsCommand, readDocumentErrorDetails, readResponseError } from '../../src/commands/docs.js';
import { createMockServer } from '../helpers/mock-server.js';
import { createTestEnvironment, createTestProject, type TestEnvironment } from '../helpers/test-env.js';
import { cleanupTestTokens, type TestContext, userIsLoggedIn } from '../helpers/setup-dsl.js';

test.each(['app-template/service-patterns.md', 'examples/ai-chat.md'])(
  'bundled guidance uses one configured classification submission: %s',
  async (path) => {
    const guide = await readFile(new URL(`../../.tech-docs/${path}`, import.meta.url), 'utf8');
    expect(guide).toContain('verticalKey: "business-docs"');
    expect(guide).toContain('workflowKey: "document-review"');
    expect(guide).toContain('business-document-v1');
    expect(guide).not.toContain('application_id: applicationId');
    expect(guide).not.toContain('await classify([file]);');
    expect(guide).not.toContain('uploaded.documentId');
  },
);

test('release bundle matches active document guides without duplicate submission instructions', async () => {
  const bundle = await readFile(new URL('../../docs-site/static/llms-full.txt', import.meta.url), 'utf8');
  for (const path of ['app-template/service-patterns.md', 'app-template/documents-and-files.md', 'examples/ai-chat.md']) {
    const guide = await readFile(new URL(`../../.tech-docs/${path}`, import.meta.url), 'utf8');
    const content = guide.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
    expect(bundle).toContain(content);
  }
  expect(bundle).not.toContain('application_id: applicationId');
  expect(bundle).not.toContain('await classify([file]);');
  expect(bundle).not.toContain('uploaded.documentId');
  expect(bundle).not.toContain('POST /v4/data/documents/classify`');
  const scenarios = await readFile(new URL('../TEST_SCENARIOS.md', import.meta.url), 'utf8');
  expect(scenarios).not.toContain("expectAPICalledPOST('/v4/data/documents/classify'");
});

describe('PlatformAPIClient.classifyDocument', () => {
  let env: TestEnvironment;
  let mockServer: ReturnType<typeof createMockServer>;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;
  let originalAccessToken: string | undefined;
  let originalCwd: string;
  let originalExitCode: typeof process.exitCode;
  let ctx: TestContext;

  beforeEach(async () => {
    for (const command of docsCommand.commands) {
      for (const option of command.options) {
        command.setOptionValue(option.attributeName(), option.defaultValue);
      }
    }
    originalCwd = process.cwd();
    originalExitCode = process.exitCode;
    env = await createTestEnvironment();
    mockServer = createMockServer();
    mockServer.server.listen({ onUnhandledRequest: 'error' });
    mockServer.server.use(
      http.get('https://test-api.example.com/v4/identity/tenants', () => HttpResponse.json({
        tenants: [{ id: 'tenant-one', slug: 'tenant-one', displayName: 'Tenant One', roles: ['tenant-admin'] }],
      })),
      http.get('https://test-api.example.com/v4/platform/tenants/tenant-one', () => HttpResponse.json({
        id: 'tenant-one', slug: 'tenant-one', displayName: 'Tenant One', parentId: null,
      })),
    );
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    originalAccessToken = process.env.EAI_ACCESS_TOKEN;
    process.env.HOME = env.dir;
    process.env.USERPROFILE = env.dir;
    delete process.env.EAI_ACCESS_TOKEN;

    ctx = {
      workingDir: env.dir,
      mockAPI: {} as TestContext['mockAPI'],
      env: {},
      prompts: [],
    };

    await userIsLoggedIn(ctx, { email: 'jane@example.com', tenant: 'tenant-one' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    process.exitCode = originalExitCode;
    mockServer.stop();
    await cleanupTestTokens(ctx);
    await env.cleanup();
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
  });

  test('posts classification requests to the Curate queued upload endpoint', async () => {
    const filePath = join(env.dir, 'sample.pdf');
    await writeFile(filePath, 'pdf-bytes');

    mockServer.server.use(
      http.post('https://test-api.example.com/v4/data/documents/upload', async ({ request }) => {
        expect(request.headers.get('authorization')).toBe('Bearer <fixture-access-token>');
        expect(request.headers.get('x-tenant-id')).toBe('tenant-one');

        const formData = await request.formData();
        expect(formData.get('tenant_id')).toBe('tenant-one');
        expect(formData.get('processing_mode')).toBe('classification');

        const uploaded = formData.get('files');
        expect(uploaded).toBeInstanceOf(File);
        expect((uploaded as File).name).toBe('sample.pdf');
        expect((uploaded as File).type).toBe('application/pdf');

        return HttpResponse.json({
          status: 'accepted',
          jobId: 'job-123',
          documents: [{ documentId: 'doc-123' }],
        });
      }),
    );

    const client = new PlatformAPIClient('https://test-api.example.com', 'tenant-one');
    const response = await client.classifyDocument(filePath, { planningApplicationId: 'project-1' });
    const payload = await response.json() as {
      status: string;
      jobId: string;
      documents: Array<{ documentId: string }>;
    };

    expect(response.ok).toBe(true);
    expect(payload).toMatchObject({
      status: 'accepted',
      jobId: 'job-123',
      documents: [{ documentId: 'doc-123' }],
    });
  });

  test('preserves supported Office document MIME types for upload requests', async () => {
    const filePath = join(env.dir, 'brief.docx');
    await writeFile(filePath, 'docx-bytes');

    mockServer.server.use(
      http.post('https://test-api.example.com/v4/data/documents/upload', async ({ request }) => {
        expect(request.headers.get('authorization')).toBe('Bearer <fixture-access-token>');
        expect(request.headers.get('x-tenant-id')).toBe('tenant-one');

        const formData = await request.formData();
        expect(formData.get('tenant_id')).toBe('tenant-one');
        expect(formData.get('processing_mode')).toBe('full');

        const uploaded = formData.get('files');
        expect(uploaded).toBeInstanceOf(File);
        expect((uploaded as File).name).toBe('brief.docx');
        expect((uploaded as File).type).toBe(
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        );

        return HttpResponse.json({
          status: 'accepted',
          jobId: 'job-456',
          documents: [{ documentId: 'doc-456' }],
        });
      }),
    );

    const client = new PlatformAPIClient('https://test-api.example.com', 'tenant-one');
    const response = await client.uploadDocument(filePath, { planningApplicationId: 'project-1' });
    const payload = await response.json() as {
      status: string;
      jobId: string;
      documents: Array<{ documentId: string }>;
    };

    expect(response.ok).toBe(true);
    expect(payload).toMatchObject({
      status: 'accepted',
      jobId: 'job-456',
      documents: [{ documentId: 'doc-456' }],
    });
  });

  test.each(['classification', 'full'] as const)('uses the DAISY queued upload route for contextual %s', async (mode) => {
    const filePath = join(env.dir, 'sample.pdf');
    await writeFile(filePath, 'pdf-bytes');
    let called = false;
    mockServer.server.use(http.post('https://test-api.example.com/v4/data/documents/upload', async ({ request }) => {
      called = true;
      expect(request.headers.get('authorization')).toBe('Bearer <fixture-access-token>');
      expect(request.headers.get('x-tenant-id')).toBe('tenant-one');
      const form = await request.formData();
      expect(Object.fromEntries([...form.entries()].filter(([key]) => key !== 'files'))).toEqual({
        tenant_id: 'tenant-one', processing_mode: mode, storage_target: 'resourceapi',
        business_request_id: 'BR-1', planning_application_id: 'project-1',
        verticalKey: 'sample-app', workflowKey: 'sample-workflow',
      });
      expect((form.get('files') as File).type).toBe('application/pdf');
      return HttpResponse.json({ jobId: 'job_123', documents: [{ documentId: 'DOC-123' }] }, { status: 202 });
    }));
    const client = new PlatformAPIClient('https://test-api.example.com', 'tenant-one');
    const context = { storageTarget: 'resourceapi' as const, businessRequestId: 'BR-1',
      planningApplicationId: 'project-1', verticalKey: 'sample-app', workflowKey: 'sample-workflow' };
    const response = mode === 'full'
      ? await client.uploadDocument(filePath, context)
      : await client.classifyDocument(filePath, context);
    expect(response.status).toBe(202);
    expect(called).toBe(true);
  });

  test('a project context alone selects Curate and preserves the authenticated tenant', async () => {
    const filePath = join(env.dir, 'sample.pdf');
    await writeFile(filePath, 'pdf-bytes');
    let called = false;
    mockServer.server.use(http.post('https://test-api.example.com/v4/data/documents/upload', async ({ request }) => {
      called = true;
      const form = await request.formData();
      expect(form.get('storage_target')).toBe('resourceapi');
      expect(form.get('planning_application_id')).toBe('project-1');
      expect(form.get('tenant_id')).toBe('tenant-one');
      expect(form.has('verticalKey')).toBe(false);
      return HttpResponse.json({ jobId: 'job_123' }, { status: 202 });
    }));
    const client = new PlatformAPIClient('https://test-api.example.com', 'tenant-one');
    expect((await client.classifyDocument(filePath, { planningApplicationId: 'project-1' })).status).toBe(202);
    expect(called).toBe(true);
  });

  test.each([
    {},
    { storageTarget: 'resourceapi' },
    { verticalKey: 'sample-app' },
    { workflowKey: 'sample-workflow' },
    { businessRequestId: 'BR-1', verticalKey: 'sample-app' },
    { businessRequestId: 'BR-1', workflowKey: 'sample-workflow' },
    { businessRequestId: ' ' },
    { businessRequestId: 'BR-1', storageTarget: 'legacy' },
  ])('rejects incomplete context before file reads or network calls: %j', async (context) => {
    const client = new PlatformAPIClient('https://test-api.example.com', 'tenant-one');
    await expect(client.classifyDocument('/nonexistent.pdf', context as DocumentUploadContext)).rejects.toThrow(
      /Legacy document uploads are deprecated|Curate document uploads require|Supply --vertical-key|must not be empty|only resourceapi/,
    );
  });

  test.each(['classification', 'full'] as const)('preserves configured standalone %s admission or rejection without retry', async (mode) => {
    const filePath = join(env.dir, 'trust-deed.pdf');
    await writeFile(filePath, 'pdf-bytes');
    let calls = 0;
    mockServer.server.use(http.post('https://test-api.example.com/v4/data/documents/upload', async ({ request }) => {
      calls += 1;
      expect(request.headers.get('authorization')).toBe('Bearer <fixture-access-token>');
      const form = await request.formData();
      expect(Object.fromEntries([...form.entries()].filter(([key]) => key !== 'files'))).toEqual({
        tenant_id: 'tenant-one', processing_mode: mode, storage_target: 'resourceapi',
        verticalKey: 'business-docs', workflowKey: 'trust-review',
      });
      expect(form.has('planning_application_id')).toBe(false);
      expect(form.has('business_request_id')).toBe(false);
      expect(form.has('documentLifecycle')).toBe(false);
      return mode === 'full'
        ? HttpResponse.json({ error: 'DOCUMENT_LIFECYCLE_MODE_UNSUPPORTED' }, { status: 400 })
        : HttpResponse.json({ jobId: 'job_business', documents: [{ documentId: 'DOC-BUSINESS' }] }, { status: 202 });
    }));
    const client = new PlatformAPIClient('https://test-api.example.com', 'tenant-one');
    const context = { verticalKey: 'business-docs', workflowKey: 'trust-review' };
    const response = mode === 'full'
      ? await client.uploadDocument(filePath, context)
      : await client.classifyDocument(filePath, context);
    expect(response.status).toBe(mode === 'full' ? 400 : 202);
    expect(await response.json()).toMatchObject(mode === 'full'
      ? { error: 'DOCUMENT_LIFECYCLE_MODE_UNSUPPORTED' } : { jobId: 'job_business' });
    expect(calls).toBe(1);
  });

  test.each(['classify', 'upload'])('%s forwards command context and returns clean acceptance JSON', async (command) => {
    const project = await createTestProject(env.dir, { name: 'app', hasEnvFile: true, hasObjectTypes: true });
    process.chdir(project);
    const filePath = join(env.dir, 'sample.pdf');
    await writeFile(filePath, 'pdf-bytes');
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const mode = command === 'classify' ? 'classification' : 'full';
    mockServer.server.use(http.post('https://test-api.example.com/v4/data/documents/upload', async ({ request }) => {
      expect(request.headers.get('x-tenant-id')).toBe('tenant-one');
      const form = await request.formData();
      expect(form.get('planning_application_id')).toBe('project-1');
      expect(form.get('business_request_id')).toBe('BR-1');
      expect(form.get('storage_target')).toBe('resourceapi');
      expect(form.get('verticalKey')).toBe('sample-app');
      expect(form.get('workflowKey')).toBe('sample-workflow');
      expect(form.get('processing_mode')).toBe(mode);
      return HttpResponse.json({ jobId: 'job_123', processingMode: mode }, { status: 202 });
    }));
    await docsCommand.parseAsync([command, filePath, '--tenant-id', 'tenant-one', '--storage-target', 'resourceapi',
      '--planning-application-id', 'project-1', '--business-request-id', 'BR-1',
      '--vertical-key', 'sample-app', '--workflow-key', 'sample-workflow', '--format', 'json'], { from: 'user' });
    expect(JSON.parse(output.mock.calls.flat().join(''))).toEqual({
      ok: true, status: 202, body: { jobId: 'job_123', processingMode: mode },
    });
  });

  test.each(['classify', 'upload'])('%s reports the standalone server verdict without inventing a job or retry', async (command) => {
    const project = await createTestProject(env.dir, { name: 'app', hasEnvFile: true, hasObjectTypes: true });
    process.chdir(project);
    const filePath = join(env.dir, 'standalone.pdf');
    await writeFile(filePath, 'pdf-bytes');
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let calls = 0;
    mockServer.server.use(http.post('https://test-api.example.com/v4/data/documents/upload', async ({ request }) => {
      calls += 1;
      const form = await request.formData();
      expect(form.get('verticalKey')).toBe('business-docs');
      expect(form.get('workflowKey')).toBe('trust-review');
      expect(form.has('planning_application_id')).toBe(false);
      expect(form.has('business_request_id')).toBe(false);
      expect(form.get('processing_mode')).toBe(command === 'upload' ? 'full' : 'classification');
      return command === 'upload'
        ? HttpResponse.json({ error: 'DOCUMENT_LIFECYCLE_MODE_UNSUPPORTED' }, { status: 400 })
        : HttpResponse.json({ jobId: 'job_business', status: 'processing' }, { status: 202 });
    }));
    await docsCommand.parseAsync([command, filePath, '--tenant-id', 'tenant-one',
      '--vertical-key', 'business-docs', '--workflow-key', 'trust-review', '--format', 'json'], { from: 'user' });
    expect(calls).toBe(1);
    const result = JSON.parse(output.mock.calls.flat().join(''));
    if (command === 'upload') {
      expect(process.exitCode).toBe(1);
      expect(result).toMatchObject({
        ok: false, status: 400,
        error: { message: expect.stringContaining('DOCUMENT_LIFECYCLE_MODE_UNSUPPORTED') },
      });
      expect(result).not.toHaveProperty('body');
    } else {
      expect(result).toEqual({
        ok: true, status: 202, body: { jobId: 'job_business', status: 'processing' },
      });
    }
  });

  test.each(['classify', 'upload'])('%s reports HTTP rejection as failure JSON', async (command) => {
    const project = await createTestProject(env.dir, { name: 'app', hasEnvFile: true, hasObjectTypes: true });
    process.chdir(project);
    const filePath = join(env.dir, 'sample.pdf');
    await writeFile(filePath, 'pdf-bytes');
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mockServer.server.use(http.post('https://test-api.example.com/v4/data/documents/upload', () =>
      HttpResponse.json({ detail: 'Project access denied' }, { status: 403 })));
    await docsCommand.parseAsync([command, filePath, '--tenant-id', 'tenant-one',
      '--planning-application-id', 'project-1', '--format', 'json'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(output.mock.calls.flat().join(''))).toMatchObject({
      ok: false, status: 403, error: { message: expect.stringContaining('Project access denied') },
    });
  });

  test('exposes the project, classifier and JSON options on both document commands', () => {
    for (const name of ['upload', 'classify']) {
      const command = docsCommand.commands.find((entry) => entry.name() === name)!;
      const flags = command.options.map((option) => option.long);
      expect(flags).toEqual(expect.arrayContaining(['--tenant-id', '--storage-target', '--business-request-id',
        '--planning-application-id', '--vertical-key', '--workflow-key', '--format']));
    }
    expect(() => validateDocumentUploadContext({})).toThrow('Legacy document uploads are deprecated');
  });
  test('document errors preserve field-level validation guidance', async () => {
    const message = await readResponseError(new Response(JSON.stringify({
      error: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      invalidFields: [
        { path: 'body.storagePath', code: 'missing' },
      ],
      rejectedValue: 'tax-file-secret',
    }), {
      status: 422,
      statusText: 'Unprocessable Entity',
    }));

    expect(message).toBe('VALIDATION_ERROR: body.storagePath: Field required');
    expect(message).not.toContain('tax-file-secret');
  });

  describe('docs get missing job-id remediation', () => {
    const cases = [
      {
        label: 'DOCUMENT_JOB_ID_REQUIRED',
        status: 400,
        body: {
          error: 'DOCUMENT_JOB_ID_REQUIRED',
          message: 'Reading a business document record requires job_id.',
        },
      },
      {
        label: 'legacy nested PASSIVE_SCHEMA_OBJECT_TYPE_NOT_PROVISIONED',
        status: 404,
        body: {
          error: {
            code: 'PASSIVE_SCHEMA_OBJECT_TYPE_NOT_PROVISIONED',
            message: "Passive ResourceAPI schema does not include Object Type 'planning-application-document' for tenant tenant-one",
          },
        },
      },
      {
        label: 'legacy flat PASSIVE_SCHEMA_OBJECT_TYPE_NOT_PROVISIONED',
        status: 404,
        body: {
          error: 'PASSIVE_SCHEMA_OBJECT_TYPE_NOT_PROVISIONED',
          message: "Passive ResourceAPI schema does not include Object Type 'planning-application-document'",
        },
      },
    ] as const;

    test.each(cases)(
      '3825-cli-docs-get-job-id-hint:AC-1 prints --job-id remediation in json and text output for $label',
      async ({ status, body }) => {
        const project = await createTestProject(env.dir, { name: 'app', hasEnvFile: true, hasObjectTypes: true });
        process.chdir(project);
        mockServer.server.use(
          http.get('https://test-api.example.com/v4/data/documents/records/doc-123', ({ request }) => {
            expect(new URL(request.url).searchParams.get('job_id')).toBeNull();
            return HttpResponse.json(body, { status });
          }),
        );

        const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        await docsCommand.parseAsync(['get', 'doc-123', '--tenant-id', 'tenant-one', '--format', 'json'], { from: 'user' });
        expect(process.exitCode).toBe(1);
        const jsonResult = JSON.parse(stdout.mock.calls.flat().join('')) as {
          ok: boolean;
          status: number;
          documentId: string;
          error: { code: string; message: string };
        };
        expect(jsonResult).toMatchObject({
          ok: false,
          status,
          documentId: 'doc-123',
          error: {
            code: 'DOCUMENT_JOB_ID_REQUIRED',
          },
        });
        expect(jsonResult.error.message).toContain('--job-id <jobId>');
        expect(jsonResult.error.message).toContain('eai docs get doc-123 --job-id <jobId> --tenant-id tenant-one');

        process.exitCode = 0;
        const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
        await docsCommand.parseAsync(['get', 'doc-123', '--tenant-id', 'tenant-one', '--format', 'text'], { from: 'user' });
        expect(process.exitCode).toBe(1);
        const textOutput = stderr.mock.calls.flat().join(' ');
        expect(textOutput).toContain('--job-id <jobId>');
        expect(textOutput).toContain('eai docs get doc-123 --job-id <jobId> --tenant-id tenant-one');
      },
    );

    test.each([
      {
        name: 'missing planning type when --job-id was already provided',
        args: ['get', 'doc-123', '--tenant-id', 'tenant-one', '--job-id', 'job-planning', '--format', 'json'],
        message: "Passive ResourceAPI schema does not include Object Type 'planning-application-document'",
      },
      {
        name: 'missing non-planning type when --job-id was omitted',
        args: ['get', 'doc-123', '--tenant-id', 'tenant-one', '--format', 'json'],
        message: "Passive ResourceAPI schema does not include Object Type 'business-document'",
      },
    ])(
      '3825-cli-docs-get-job-id-hint:AC-2 preserves PASSIVE_SCHEMA_OBJECT_TYPE_NOT_PROVISIONED for $name',
      async ({ args, message }) => {
        const project = await createTestProject(env.dir, { name: 'app', hasEnvFile: true, hasObjectTypes: true });
        process.chdir(project);
        mockServer.server.use(
          http.get('https://test-api.example.com/v4/data/documents/records/doc-123', () =>
            HttpResponse.json({ error: { code: 'PASSIVE_SCHEMA_OBJECT_TYPE_NOT_PROVISIONED', message } }, { status: 404 }),
          ),
        );

        const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
        await docsCommand.parseAsync(args, { from: 'user' });
        expect(process.exitCode).toBe(1);
        expect(JSON.parse(stdout.mock.calls.flat().join(''))).toMatchObject({
          ok: false,
          status: 404,
          error: {
            code: 'PASSIVE_SCHEMA_OBJECT_TYPE_NOT_PROVISIONED',
            message,
          },
        });
      },
    );

    test('3825-cli-docs-get-job-id-hint:AC-2 preserves normal docs get reads with and without --job-id', async () => {
      const project = await createTestProject(env.dir, { name: 'app', hasEnvFile: true, hasObjectTypes: true });
      process.chdir(project);
      mockServer.server.use(
        http.get('https://test-api.example.com/v4/data/documents/records/doc-123', ({ request }) => {
          const jobId = new URL(request.url).searchParams.get('job_id');
          return HttpResponse.json({
            documentId: 'doc-123',
            tenantId: 'tenant-one',
            storageTarget: 'resourceapi',
            processingStatus: 'completed',
            ...(jobId ? { jobId } : {}),
          });
        }),
      );

      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      process.exitCode = 0;
      await docsCommand.parseAsync(['get', 'doc-123', '--tenant-id', 'tenant-one', '--job-id', 'job-123', '--format', 'json'], { from: 'user' });
      expect(process.exitCode).toBe(0);
      expect(JSON.parse(stdout.mock.calls.flat().join(''))).toMatchObject({
        ok: true,
        status: 200,
        body: { documentId: 'doc-123', jobId: 'job-123', processingStatus: 'completed' },
      });

      stdout.mockClear();
      process.exitCode = 0;
      await docsCommand.parseAsync(['get', 'doc-123', '--tenant-id', 'tenant-one', '--format', 'json'], { from: 'user' });
      expect(process.exitCode).toBe(0);
      expect(JSON.parse(stdout.mock.calls.flat().join(''))).toMatchObject({
        ok: true,
        status: 200,
        body: { documentId: 'doc-123', processingStatus: 'completed' },
      });
    });
  });

  test.each([
    { command: 'classify', format: 'json' },
    { command: 'classify', format: 'text' },
    { command: 'upload', format: 'json' },
    { command: 'upload', format: 'text' },
  ] as const)(
    '3828-docs-classify-error-details:AC-1 %s surfaces per-document error details in %s output',
    async ({ command, format }) => {
      const project = await createTestProject(env.dir, { name: 'app', hasEnvFile: true, hasObjectTypes: true });
      process.chdir(project);
      const filePath = join(env.dir, 'sample.pdf');
      await writeFile(filePath, '%PDF-1.4\n%%EOF');
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      mockServer.server.use(http.post('https://test-api.example.com/v4/data/documents/upload', () =>
        HttpResponse.json({
          error: 'DOCUMENT_LIFECYCLE_NOT_ACCEPTED',
          acceptedJobs: 0,
          documents: [
            {
              document_id: 'DOC-9001',
              filename: 'sample.pdf',
              status: 'failed',
              error: 'Failed to initialize document analysis',
            },
          ],
        }, { status: 503 })));

      await docsCommand.parseAsync([
        command, filePath, '--tenant-id', 'tenant-one',
        '--vertical-key', 'business-docs', '--workflow-key', 'trust-review',
        '--format', format,
      ], { from: 'user' });

      expect(process.exitCode).toBe(1);
      if (format === 'json') {
        const result = JSON.parse(stdoutSpy.mock.calls.flat().join(''));
        expect(result).toMatchObject({
          ok: false,
          status: 503,
          error: {
            code: 'DOCUMENT_LIFECYCLE_NOT_ACCEPTED',
            message: expect.stringContaining('Failed to initialize document analysis'),
            documents: [
              {
                documentId: 'DOC-9001',
                filename: 'sample.pdf',
                status: 'failed',
                error: 'Failed to initialize document analysis',
              },
            ],
          },
        });
        expect(result.error.message).toContain('DOC-9001');
      } else {
        const textOutput = stderrSpy.mock.calls.flat().join('\n');
        expect(textOutput).toContain('DOCUMENT_LIFECYCLE_NOT_ACCEPTED');
        expect(textOutput).toContain('DOC-9001');
        expect(textOutput).toContain('Failed to initialize document analysis');
      }
    },
  );

  test.each([
    { command: 'classify', format: 'json' },
    { command: 'classify', format: 'text' },
    { command: 'upload', format: 'json' },
    { command: 'upload', format: 'text' },
  ] as const)(
    '3828-docs-classify-error-details:AC-2 %s surfaces accepted formats for 415 rejections in %s output',
    async ({ command, format }) => {
      const project = await createTestProject(env.dir, { name: 'app', hasEnvFile: true, hasObjectTypes: true });
      process.chdir(project);
      const filePath = join(env.dir, 'notes.fixture');
      await writeFile(filePath, 'fixture-content');
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      mockServer.server.use(http.post('https://test-api.example.com/v4/data/documents/upload', () =>
        HttpResponse.json({
          error: 'UNSUPPORTED_MEDIA_TYPE',
          message: "Unsupported Media Type: File type '.fixture' not supported",
          supportedExtensions: ['.docx', '.jpeg', '.jpg', '.pdf', '.png'],
          supportedContentTypes: ['application/pdf', 'image/png'],
        }, { status: 415 })));

      await docsCommand.parseAsync([
        command, filePath, '--tenant-id', 'tenant-one',
        '--vertical-key', 'business-docs', '--workflow-key', 'trust-review',
        '--format', format,
      ], { from: 'user' });

      expect(process.exitCode).toBe(1);
      if (format === 'json') {
        const result = JSON.parse(stdoutSpy.mock.calls.flat().join(''));
        expect(result).toMatchObject({
          ok: false,
          status: 415,
          error: {
            code: 'UNSUPPORTED_MEDIA_TYPE',
            message: expect.stringContaining('.pdf'),
            supportedExtensions: ['.docx', '.jpeg', '.jpg', '.pdf', '.png'],
            supportedContentTypes: ['application/pdf', 'image/png'],
          },
        });
        expect(result.error.message).toContain('Accepted formats:');
      } else {
        const textOutput = stderrSpy.mock.calls.flat().join('\n');
        expect(textOutput).toContain('UNSUPPORTED_MEDIA_TYPE');
        expect(textOutput).toContain(".fixture");
        expect(textOutput).toContain('Accepted formats: .docx, .jpeg, .jpg, .pdf, .png');
      }
    },
  );

  test('3828-docs-classify-error-details:AC-2 readResponseError formats detail envelopes, acceptedFormats, and avoids duplicate format lists while preserving 422 redaction', async () => {
    const publicApi415 = await readResponseError(new Response(JSON.stringify({
      error: 'UNSUPPORTED_MEDIA_TYPE',
      message: "Unsupported Media Type: File type '.fixture' not supported. Allowed types: .docx, .jpeg, .jpg, .pdf, .png",
      supportedExtensions: ['.docx', '.jpeg', '.jpg', '.pdf', '.png'],
      supportedContentTypes: ['application/pdf'],
    }), { status: 415 }));
    expect(publicApi415).toBe(
      "UNSUPPORTED_MEDIA_TYPE: Unsupported Media Type: File type '.fixture' not supported. Allowed types: .docx, .jpeg, .jpg, .pdf, .png",
    );

    const detail415 = await readResponseError(new Response(JSON.stringify({
      detail: {
        error: 'KB_UNSUPPORTED_FILE_TYPE',
        message: 'Unsupported Knowledge Base file type',
        acceptedFormats: ['.pdf', '.txt'],
      },
    }), { status: 415 }));
    expect(detail415).toBe('KB_UNSUPPORTED_FILE_TYPE: Unsupported Knowledge Base file type (Accepted formats: .pdf, .txt)');

    const docOnly503 = await readResponseError(new Response(JSON.stringify({
      error: 'DOCUMENT_LIFECYCLE_NOT_ACCEPTED',
      acceptedJobs: 0,
      documents: [{ document_id: 'DOC-42', status: 'failed', error: 'ResourceAPI unavailable' }],
    }), { status: 503 }));
    expect(docOnly503).toBe('DOCUMENT_LIFECYCLE_NOT_ACCEPTED: DOC-42: ResourceAPI unavailable');

    const redacted422 = await readResponseError(new Response(JSON.stringify({
      error: 'VALIDATION_ERROR',
      message: 'tax-file-secret',
      documents: [{ document_id: 'DOC-99', error: 'tax-file-secret' }],
      supportedExtensions: ['tax-file-secret'],
    }), { status: 422, statusText: 'Unprocessable Entity' }));
    expect(redacted422).toBe('VALIDATION_ERROR: Request validation failed');
    expect(redacted422).not.toContain('tax-file-secret');
  });

  test('readDocumentErrorDetails redacts secrets and strips terminal escapes across extracted fields', async () => {
    const fakeJwt = ['eyJaaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'].join('.');
    const fakeBearer = ['fixture', 'opaque', 'bearer', '9876'].join('-');
    const credentialLabel = 'client' + 'Secret';
    const leakedValue = 'opaque-fixture-val';

    const details = await readDocumentErrorDetails(new Response(JSON.stringify({
      error: 'DOCUMENT_LIFECYCLE_NOT_ACCEPTED',
      documents: [
        {
          document_id: `\u001b[31mDOC-77\u001b[0m`,
          filename: `\u001b]8;;https://example.invalid\u0007sample.pdf\u001b]8;;\u0007`,
          status: 'failed\r\u0000',
          error: `\u001b]8;;https://example.invalid\u0007Upstream rejected Bearer \u001b[31m${fakeBearer}\u001b[0m ${fakeJwt} ${credentialLabel}=${leakedValue}\u001b]8;;\u0007`,
        },
      ],
      supportedExtensions: [`.pdf`, `Bearer ${fakeBearer}`],
    }), { status: 503 }));

    expect(details.documents).toEqual([
      {
        documentId: 'DOC-77',
        filename: 'sample.pdf',
        status: 'failed',
        error: `Upstream rejected Bearer [redacted] [redacted-jwt] ${credentialLabel}=[redacted]`,
      },
    ]);
    expect(details.supportedExtensions).toEqual(['.pdf', 'Bearer [redacted]']);
    expect(details.message).not.toContain(fakeBearer);
    expect(details.message).not.toContain(fakeJwt);
    expect(details.message).not.toContain(leakedValue);
    expect(details.message).not.toContain('\u001b]8;;');
    expect(details.message).not.toContain('\u001b[31m');
    expect(details.message).toContain('Bearer [redacted]');
    expect(details.message).toContain('[redacted-jwt]');
  });

  test.each([
    { command: 'classify', mode: 'json' },
    { command: 'classify', mode: 'text' },
    { command: 'classify', mode: 'tty' },
    { command: 'upload', mode: 'json' },
    { command: 'upload', mode: 'tty' },
  ] as const)(
    '%s redacts Bearer/secret material in documents[].error for %s output',
    async ({ command, mode }) => {
      const project = await createTestProject(env.dir, { name: 'app', hasEnvFile: true, hasObjectTypes: true });
      process.chdir(project);
      const filePath = join(env.dir, 'sample.pdf');
      await writeFile(filePath, '%PDF-1.4\n%%EOF');

      const fakeJwt = ['eyJaaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'].join('.');
      const fakeBearer = ['fixture', 'opaque', 'bearer', '4321'].join('-');
      const credentialLabel = 'client' + 'Secret';
      const leakedValue = 'opaque-leak-val';
      const upstreamError = `\u001b]8;;https://example.invalid\u0007Auth failed: Bearer ${fakeBearer} ${fakeJwt} ${credentialLabel}=${leakedValue}\u001b]8;;\u0007`;

      mockServer.server.use(http.post('https://test-api.example.com/v4/data/documents/upload', () =>
        HttpResponse.json({
          error: 'DOCUMENT_LIFECYCLE_NOT_ACCEPTED',
          documents: [{ document_id: 'DOC-SEC-1', filename: 'sample.pdf', status: 'failed', error: upstreamError }],
        }, { status: 503 })));

      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const stderrWriteSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const originalStdoutTty = process.stdout.isTTY;
      Object.defineProperty(process.stdout, 'isTTY', { value: mode === 'tty', configurable: true });
      try {
        await docsCommand.parseAsync([
          command, filePath, '--tenant-id', 'tenant-one',
          '--vertical-key', 'business-docs', '--workflow-key', 'trust-review',
          '--format', mode === 'json' ? 'json' : 'text',
        ], { from: 'user' });
      } finally {
        Object.defineProperty(process.stdout, 'isTTY', { value: originalStdoutTty, configurable: true });
      }

      expect(process.exitCode).toBe(1);
      const captured = mode === 'json'
        ? stdoutSpy.mock.calls.flat().join('')
        : mode === 'tty'
          ? stderrWriteSpy.mock.calls.flat().join('')
          : consoleErrorSpy.mock.calls.flat().join('\n');

      expect(captured).toContain('DOCUMENT_LIFECYCLE_NOT_ACCEPTED');
      expect(captured).toContain('Bearer [redacted]');
      expect(captured).toContain('[redacted-jwt]');
      expect(captured).toContain(`${credentialLabel}=[redacted]`);
      expect(captured).not.toContain(fakeBearer);
      expect(captured).not.toContain(fakeJwt);
      expect(captured).not.toContain(leakedValue);
      expect(captured).not.toContain('\u001b]8;;');

      if (mode === 'json') {
        const parsed = JSON.parse(captured);
        expect(parsed.error.documents[0].error).toBe(
          `Auth failed: Bearer [redacted] [redacted-jwt] ${credentialLabel}=[redacted]`,
        );
      }
    },
  );

  test('interactive TTY spinner.fail redacts secrets from thrown command errors', async () => {
    const project = await createTestProject(env.dir, { name: 'app', hasEnvFile: true, hasObjectTypes: true });
    process.chdir(project);
    const filePath = join(env.dir, 'sample.pdf');
    await writeFile(filePath, '%PDF-1.4\n%%EOF');

    const fakeBearer = ['fixture', 'thrown', 'bearer', '7777'].join('-');
    vi.spyOn(PlatformAPIClient.prototype, 'classifyDocument').mockRejectedValueOnce(
      new Error(`Network proxy failed with Bearer ${fakeBearer}`),
    );
    const stderrWriteSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const originalStdoutTty = process.stdout.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      await docsCommand.parseAsync([
        'classify', filePath, '--tenant-id', 'tenant-one',
        '--vertical-key', 'business-docs', '--workflow-key', 'trust-review',
        '--format', 'text',
      ], { from: 'user' });
    } finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: originalStdoutTty, configurable: true });
    }

    expect(process.exitCode).toBe(1);
    const ttyOutput = stderrWriteSpy.mock.calls.flat().join('');
    expect(ttyOutput).toContain('Bearer [redacted]');
    expect(ttyOutput).not.toContain(fakeBearer);
  });

  test('readDocumentErrorDetails preserves parseApiError sanitized summary on non-422 invalidFields and array detail payloads', async () => {
    const invalidFields400 = await readDocumentErrorDetails(new Response(JSON.stringify({
      error: 'VALIDATION_ERROR',
      invalidFields: [{ path: 'body.storagePath', code: 'missing' }],
      rejectedValue: 'private-rejected-value',
      documents: [{ document_id: 'DOC-400', filename: 'sample.pdf', error: 'Document validation failed' }],
    }), { status: 400, statusText: 'Bad Request' }));

    expect(invalidFields400.code).toBe('VALIDATION_ERROR');
    expect(invalidFields400.message).toBe(
      'VALIDATION_ERROR: body.storagePath: Field required; sample.pdf (DOC-400): Document validation failed',
    );
    expect(invalidFields400.message).not.toContain('private-rejected-value');
    expect(invalidFields400.documents).toEqual([
      { documentId: 'DOC-400', filename: 'sample.pdf', error: 'Document validation failed' },
    ]);

    const arrayDetail400 = await readDocumentErrorDetails(new Response(JSON.stringify({
      detail: [{ loc: ['body', 'files'], type: 'missing', msg: 'raw-detail-msg' }],
      documents: [{ document_id: 'DOC-401', error: 'Missing file payload' }],
    }), { status: 400, statusText: 'Bad Request' }));

    expect(arrayDetail400.message).toBe('body.files: Field required; DOC-401: Missing file payload');
    expect(arrayDetail400.message).not.toContain('raw-detail-msg');
  });
});
