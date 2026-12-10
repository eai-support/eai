/**
 * eai deploy — deployment management.
 *
 * setup:   Generate deploy-demo.yml + configure GitHub secrets
 * trigger: Trigger deployment workflow
 * status:  Check deployment status
 */

import { Command } from 'commander';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import ora from 'ora';
import chalk from 'chalk';
import { findProjectRoot, loadEnvFile } from '../lib/config.js';
import * as out from '../lib/output.js';
import { ErrorCode, exitWithError } from '../lib/error-codes.js';
import {
  expectedStatuses,
  interpolateTenantEnvPattern,
  loadRuntimeContract,
  readProjectRuntimeEnv,
  RUNTIME_CONTRACT_FILE,
  validateRuntimeContract,
  type NormalizedRuntimeContract,
  type RuntimeSmokeTest,
} from '../lib/runtime-contract.js';
import { eaiManagedDeployCommand } from './eai-managed-deploy.js';
import { eaiManagedSourceCommand } from './eai-managed-source-move.js';
import { deployGitHubCommand } from './deploy-github.js';
import { resolveCommandContext } from '../lib/context.js';
import {
  classifyManagedOperationStatus,
  requireCommitSha,
  requireConfigHash,
  requireManagedPublicApiUrl,
  isContained,
  writeManagedDeployEvidence,
} from '../lib/eai-managed-deploy.js';
import { awaitManagedRequestDeadline, type ManagedDeploymentOperationResponse } from '../lib/api.js';
import { bindManagedProjectRoot, type ManagedProjectRootBinding } from '../lib/eai-managed-root-binding.js';
import {
  requireManagedDeploymentIdentifier,
  requireManagedScopeIdentifier,
} from '../lib/eai-managed-identifiers.js';

const exec = promisify(execFile);

export const deployCommand = new Command('deploy')
  .description('Deployment management');

deployCommand.addCommand(eaiManagedDeployCommand);
deployCommand.addCommand(eaiManagedSourceCommand);
deployCommand.addCommand(deployGitHubCommand);

// ─── eai deploy setup ─────────────────────────────────────────────────────

deployCommand
  .command('setup')
  .description('Generate deployment workflow and configure GitHub secrets')
  .option('--repo <repo>', 'GitHub repo (org/name)')
  .action(async (options) => {
    const root = await findProjectRoot();
    if (!root) { exitWithError(ErrorCode.E001); }

    const envVars = await loadEnvFile(root);
    const appName = envVars.NEXT_PUBLIC_APP_NAME || 'my-app';

    // Check if workflow already exists
    const workflowPath = join(root, '.github', 'workflows', 'deploy-demo.yml');
    try {
      await access(workflowPath);
      out.warn('deploy-demo.yml already exists. Skipping workflow generation.');
    } catch {
      const spinner = ora('Generating deploy-demo.yml...').start();
      const workflowDir = join(root, '.github', 'workflows');
      await mkdir(workflowDir, { recursive: true });

      const workflow = generateWorkflow(appName);
      await writeFile(workflowPath, workflow, 'utf-8');
      spinner.succeed('Created .github/workflows/deploy-demo.yml');
    }

    // Configure GitHub secrets if repo is available
    const repo = options.repo;
    if (repo) {
      out.heading('Configuring GitHub secrets');
      out.info(`Repository: ${chalk.cyan(repo)}`);

      const secrets = [
        { name: 'AZUREAPPSERVICE_CLIENTID', desc: 'Azure AD app client ID for deployment' },
        { name: 'AZUREAPPSERVICE_TENANTID', desc: 'Azure AD tenant ID' },
        { name: 'AZUREAPPSERVICE_SUBSCRIPTIONID', desc: 'Azure subscription ID' },
        { name: 'AZURE_RESOURCE_GROUP', desc: 'Resource group name' },
        { name: 'AZURE_WEBAPP_NAME', desc: 'App Service name' },
      ];

      for (const secret of secrets) {
        try {
          await exec('gh', ['secret', 'list', '--repo', repo]);
          out.info(`Configure ${chalk.cyan(secret.name)}: ${secret.desc}`);
        } catch {
          out.warn(`Could not check secrets for ${repo}. Install and authenticate gh CLI.`);
          break;
        }
      }

      out.blank();
      out.info('Set secrets with: gh secret set SECRET_NAME --repo ' + repo);
    } else {
      out.blank();
      out.info('To configure GitHub secrets, re-run with --repo org/name');
    }
  });

// ─── eai deploy trigger ──────────────────────────────────────────────────

deployCommand
  .command('trigger')
  .description('Trigger deployment workflow')
  .option('--repo <repo>', 'GitHub repo (org/name)')
  .option('--branch <branch>', 'Branch to deploy', 'main')
  .option('--workflow <name>', 'Workflow filename', 'deploy-demo.yml')
  .option('--format <format>', 'Output format (text|json)', 'text')
  .option('--json', 'Output raw JSON (deprecated, use --format json)', false)
  .addHelpText('after', `
Examples:
  $ eai deploy trigger
  $ eai deploy trigger --branch develop
  $ eai deploy trigger --repo eai-support/my-app --format json
  `)
  .action(async (options) => {
    let repo = options.repo;

    if (options.json) options.format = 'json';

    if (!repo) {
      // Try to detect from git remote
      try {
        const { stdout } = await exec('git', ['remote', 'get-url', 'origin']);
        const match = stdout.trim().match(/github\.com[:/](.+?)(?:\.git)?$/);
        if (match) repo = match[1];
      } catch { /* can't detect */ }
    }

    if (!repo) {
      exitWithError(ErrorCode.E305, { details: 'Could not detect GitHub repository. Use --repo org/name' }, options.format);
    }

    const spinner = options.format === 'json' ? null : ora(`Triggering ${options.workflow} on ${repo}...`).start();
    try {
      await exec('gh', [
        'workflow', 'run', options.workflow,
        '--repo', repo,
        '--ref', options.branch,
      ]);

      if (options.format === 'json') {
        out.json({
          triggered: true,
          repo,
          branch: options.branch,
          workflow: options.workflow
        });
      } else {
        spinner!.succeed(`Triggered deployment on ${chalk.cyan(repo)}@${options.branch}`);
        out.info(`Check status: ${chalk.dim(`eai deploy status --repo ${repo}`)}`);
      }
    } catch (err) {
      if (spinner) spinner.fail(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

// ─── eai deploy status ──────────────────────────────────────────────────

deployCommand
  .command('status')
  .description('Check deployment status')
  .option('--repo <repo>', 'GitHub repo (org/name)')
  .option('--format <format>', 'Output format (text|json)', 'text')
  .option('--json', 'Output raw JSON (deprecated, use --format json)', false)
  .action(async (options) => {
    let repo = options.repo;

    if (options.json) options.format = 'json';

    if (!repo) {
      try {
        const { stdout } = await exec('git', ['remote', 'get-url', 'origin']);
        const match = stdout.trim().match(/github\.com[:/](.+?)(?:\.git)?$/);
        if (match) repo = match[1];
      } catch { /* can't detect */ }
    }

    if (!repo) {
      exitWithError(ErrorCode.E305, { details: 'Could not detect GitHub repository. Use --repo org/name' }, options.format);
    }

    const spinner = options.format === 'json' ? null : ora('Checking deployment status...').start();
    try {
      const { stdout } = await exec('gh', [
        'run', 'list',
        '--repo', repo,
        '--limit', '5',
        '--json', 'status,conclusion,name,createdAt,headBranch',
      ]);

      const runs = JSON.parse(stdout) as Array<{
        status: string;
        conclusion: string;
        name: string;
        createdAt: string;
        headBranch: string;
      }>;

      if (options.format === 'json') {
        out.json({ repo, runs });
      } else {
        spinner!.succeed(`Recent deployments for ${chalk.cyan(repo)}`);
        for (const run of runs) {
          const icon = run.conclusion === 'success' ? out.symbols.success
            : run.conclusion === 'failure' ? out.symbols.error
            : run.status === 'in_progress' ? chalk.blue('⟳')
            : out.symbols.pending;
          const time = new Date(run.createdAt).toLocaleString();
          out.info(`${icon} ${run.name} — ${chalk.dim(run.headBranch)} — ${chalk.dim(time)}`);
        }
      }
    } catch (err) {
      if (spinner) spinner.fail(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

// ─── eai deploy env ──────────────────────────────────────────────────────

const DEPLOY_PROVIDERS = ['vercel', 'docker', 'aws', 'azure', 'kubernetes', 'vm', 'generic'] as const;
type DeployProvider = (typeof DEPLOY_PROVIDERS)[number];

interface DeployEnvPlan {
  provider: DeployProvider;
  contract: string;
  requiredEnv: string[];
  optionalEnv: string[];
  requiredSecrets: string[];
  optionalSecrets: string[];
  notes: string[];
}

function isDeployProvider(value: string): value is DeployProvider {
  return DEPLOY_PROVIDERS.includes(value as DeployProvider);
}

function providerNotes(provider: DeployProvider): string[] {
  switch (provider) {
    case 'vercel':
      return [
        'Add required environment variables and secrets in Project Settings > Environment Variables.',
        'Add the deployed Auth.js callback URL to the Entra app registration.',
        'Run eai deploy doctor --url against preview and production URLs before marking deployment complete.',
      ];
    case 'docker':
      return [
        'Put non-secret values in an env file or container environment.',
        'Inject secrets through the runtime or orchestrator secret store, not the image.',
        'Run eai deploy doctor --url against the exposed container URL.',
      ];
    case 'aws':
      return [
        'Map required env vars to the app runtime configuration for the selected AWS service.',
        'Store secrets in the provider secret store and inject them at runtime.',
        'Run eai deploy doctor --url against the public load balancer or app URL.',
      ];
    case 'azure':
      return [
        'Map required env vars to App Settings or the selected Azure container runtime.',
        'Store secrets in the platform secret store or Key Vault-backed settings.',
        'Run eai deploy doctor --url against the deployed app URL after restart.',
      ];
    case 'kubernetes':
      return [
        'Put non-secret values in a ConfigMap and secrets in a Secret.',
        'Mount both into the workload as environment variables.',
        'Run eai deploy doctor --url against the ingress URL after rollout.',
      ];
    case 'vm':
      return [
        'Provide env vars and secrets through the process manager or host secret mechanism.',
        'Do not commit runtime secret files to the repo.',
        'Run eai deploy doctor --url against the public or internal app URL.',
      ];
    case 'generic':
      return [
        'Translate the runtime contract into your host environment and secret mechanism.',
        'Configure the Auth.js callback URL in the Entra app registration.',
        'Run eai deploy doctor --url after deployment; /health alone is not enough.',
      ];
  }
}

function buildDeployEnvPlan(provider: DeployProvider, contractPath: string, validation: Awaited<ReturnType<typeof validateRuntimeContract>>): DeployEnvPlan {
  return {
    provider,
    contract: contractPath,
    requiredEnv: validation.summary.requiredEnv,
    optionalEnv: validation.summary.optionalEnv,
    requiredSecrets: validation.summary.requiredSecrets,
    optionalSecrets: validation.summary.optionalSecrets,
    notes: providerNotes(provider),
  };
}

deployCommand
  .command('env')
  .description('Print provider-neutral runtime env and secret requirements')
  .requiredOption('--provider <provider>', `Target provider (${DEPLOY_PROVIDERS.join('|')})`)
  .option('--format <format>', 'Output format (text|json)', 'text')
  .option('--json', 'Output raw JSON (deprecated, use --format json)', false)
  .addHelpText('after', `
Examples:
  $ eai deploy env --provider generic
  $ eai deploy env --provider vercel --format json
  $ eai deploy env --provider kubernetes
  `)
  .action(async (options) => {
    if (options.json) options.format = 'json';
    if (!isDeployProvider(options.provider)) {
      exitWithError(ErrorCode.E305, { details: `Unknown provider ${options.provider}. Use one of ${DEPLOY_PROVIDERS.join(', ')}` }, options.format);
    }

    const validation = await validateRuntimeContract();
    const plan = buildDeployEnvPlan(options.provider, validation.contractPath, validation);

    if (options.format === 'json') {
      out.json({
        provider: plan.provider,
        contract: plan.contract,
        requiredEnv: plan.requiredEnv,
        optionalEnv: plan.optionalEnv,
        requiredProtectedEnvNames: plan.requiredSecrets,
        optionalProtectedEnvNames: plan.optionalSecrets,
        notes: plan.notes,
        validationStatus: validation.status,
        validationFindings: validation.findings,
      });
      if (validation.status === 'fail') process.exit(1);
      return;
    }

    out.heading(`EAI Deploy Env: ${options.provider}`);
    out.table([
      ['Contract', plan.contract],
      ['Validation', validation.status === 'pass' ? 'PASS' : 'FAIL'],
    ]);

    out.blank();
    out.heading('Required Environment Variables');
    for (const name of plan.requiredEnv) {
      out.info(name);
    }

    if (plan.optionalEnv.length > 0) {
      out.blank();
      out.heading('Optional Environment Variables');
      for (const name of plan.optionalEnv) {
        out.info(name);
      }
    }

    out.blank();
    out.heading('Required Secrets');
    for (const name of plan.requiredSecrets) {
      out.info(name);
    }

    if (plan.optionalSecrets.length > 0) {
      out.blank();
      out.heading('Optional Secrets');
      for (const name of plan.optionalSecrets) {
        out.info(name);
      }
    }

    out.blank();
    out.heading('Provider Notes');
    for (const note of plan.notes) {
      out.info(note);
    }

    if (validation.status === 'fail') {
      out.blank();
      for (const finding of validation.findings) {
        out.error(`${finding.code}: ${finding.message}`);
        if (finding.fix) out.info(`Fix: ${finding.fix}`);
      }
      process.exit(1);
    }
  });

// ─── eai deploy doctor ───────────────────────────────────────────────────

type DeployDoctorCategory =
  | 'host/infrastructure'
  | 'app_not_running'
  | 'authjs_config'
  | 'entra_client_redirect_config'
  | 'eai_publicapi_config'
  | 'tenant_workflow_config'
  | 'config_missing'
  | 'authenticated_probe_not_available'
  | 'app_bff_authorization'
  | 'publicapi_authorization'
  | 'app_code_runtime_error';

interface DeployDoctorCheck {
  name: string;
  method: string;
  path: string;
  url: string;
  category: DeployDoctorCategory;
  status: 'pass' | 'fail' | 'warning' | 'skip';
  httpStatus?: number;
  message: string;
  fix?: string;
  authenticated?: boolean;
}

interface DeployDoctorResult {
  url: string;
  contract: string;
  status: 'pass' | 'fail';
  checks: DeployDoctorCheck[];
  summary: {
    pass: number;
    fail: number;
    warning: number;
    skip: number;
  };
  authenticatedReadiness: boolean;
}

function normalizeBaseUrl(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString().replace(/\/$/, '');
}

function combineUrl(baseUrl: string, pathValue: string): string {
  return `${baseUrl}${pathValue.startsWith('/') ? pathValue : `/${pathValue}`}`;
}

function coerceDoctorCategory(value: string | undefined, fallback: DeployDoctorCategory): DeployDoctorCategory {
  const allowed = new Set<DeployDoctorCategory>([
    'host/infrastructure',
    'app_not_running',
    'authjs_config',
    'entra_client_redirect_config',
    'eai_publicapi_config',
    'tenant_workflow_config',
    'config_missing',
    'authenticated_probe_not_available',
    'app_bff_authorization',
    'publicapi_authorization',
    'app_code_runtime_error',
  ]);
  return value && allowed.has(value as DeployDoctorCategory) ? (value as DeployDoctorCategory) : fallback;
}

function isPublicApiFailure(pathValue: string, body: unknown): boolean {
  if (pathValue.startsWith('/v4/')) return true;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const payload = body as Record<string, unknown>;
  const source = String(payload.source ?? payload.upstream ?? '').toLowerCase();
  const code = String(payload.code ?? payload.error ?? '').toUpperCase();
  return source === 'publicapi' || code.startsWith('PUBLICAPI_');
}

function classifyStatus(
  pathValue: string,
  httpStatus: number,
  fallback: DeployDoctorCategory,
  body: unknown,
): DeployDoctorCategory {
  if (httpStatus === 401 || httpStatus === 403) {
    return isPublicApiFailure(pathValue, body)
      ? 'publicapi_authorization'
      : 'app_bff_authorization';
  }
  if (httpStatus === 404 && pathValue.includes('/api/auth')) return 'authjs_config';
  if (httpStatus === 503) return 'app_code_runtime_error';
  if (httpStatus >= 500 && pathValue.includes('/api/eai')) return 'app_code_runtime_error';
  if (httpStatus >= 500) return 'app_not_running';
  return fallback;
}

async function readJsonSafely(response: Response, signal: AbortSignal): Promise<unknown> {
  const text = await awaitManagedRequestDeadline(signal, response.text());
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function hasTenantWorkflowProblem(
  body: unknown,
  requiresWorkflowId: (key: string) => boolean,
): { message: string; fix: string } | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      message: 'Runtime config did not return a JSON object.',
      fix: 'Verify /api/eai/config returns a JSON object with a tenants map.',
    };
  }
  const tenants = (body as Record<string, unknown>).tenants;
  if (!tenants || typeof tenants !== 'object' || Array.isArray(tenants)) {
    return {
      message: 'Runtime config did not include the workspace map in its tenants field.',
      fix: 'Set TENANT_KEYS and TENANT_{KEY}_ID for the deployed app.',
    };
  }
  for (const [key, value] of Object.entries(tenants as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return {
        message: `Workspace key ${key} did not return an object.`,
        fix: 'Set TENANT_KEYS and TENANT_{KEY}_ID for the deployed app.',
      };
    }
    const tenant = value as Record<string, unknown>;
    if (typeof tenant.tenantId !== 'string' || tenant.tenantId.trim() === '') {
      return {
        message: `Workspace key ${key} is missing a workspace ID (tenantId runtime field).`,
        fix: 'Set TENANT_KEYS and TENANT_{KEY}_ID for the deployed app.',
      };
    }
    if (requiresWorkflowId(key) && (typeof tenant.workflowId !== 'string' || tenant.workflowId.trim() === '')) {
      return {
        message: `Workspace key ${key} is missing workflowId.`,
        fix: 'Set TENANT_KEYS plus TENANT_{KEY}_ID and WORKFLOW_{KEY}_ID for the deployed app.',
      };
    }
  }
  return null;
}

async function buildWorkflowRequirementCheck(
  projectRoot: string,
  contract: NormalizedRuntimeContract,
): Promise<(key: string) => boolean> {
  const capabilities =
    contract.raw.capabilities && typeof contract.raw.capabilities === 'object' && !Array.isArray(contract.raw.capabilities)
      ? (contract.raw.capabilities as Record<string, unknown>)
      : {};
  if (capabilities.generatedWorkflow === true || capabilities.generatedWorkflowRuntime === true) {
    return () => true;
  }
  if (capabilities.tenantWorkflowConfiguration === false) {
    return () => false;
  }
  const workflowIdPattern = contract.environment.tenantKeyPattern?.workflowIdEnv;
  if (!workflowIdPattern) {
    return () => false;
  }
  const projectEnv = await readProjectRuntimeEnv(projectRoot);
  return (key: string): boolean => {
    const workflowEnv = interpolateTenantEnvPattern(workflowIdPattern, key);
    if (!workflowEnv) return false;
    const declaredValue = projectEnv[workflowEnv];
    return typeof declaredValue === 'string' && declaredValue.trim().length > 0;
  };
}

function hasAuthProvidersProblem(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return 'Auth.js providers endpoint did not return a JSON object.';
  }
  if (Object.keys(body as Record<string, unknown>).length === 0) {
    return 'Auth.js providers endpoint returned no providers.';
  }
  return null;
}

interface ResolvedSmokeHeaders {
  headers?: Record<string, string>;
  missing: string[];
  missingSecret: boolean;
}

const ENV_REFERENCE_PATTERN = /\$\{([A-Z_][A-Z0-9_]*)\}/g;
const TENANT_INFRA_READINESS_PROBE_ENV = 'EAI_READINESS_PROBE_TOKEN';
const MANAGED_READINESS_PROBE = {
  name: 'readiness',
  method: 'GET',
  path: '/api/eai/readiness',
} as const;

function isOperatorManagedReadinessProbe(test: RuntimeSmokeTest): boolean {
  return (
    test.name === MANAGED_READINESS_PROBE.name &&
    test.method === MANAGED_READINESS_PROBE.method &&
    test.path === MANAGED_READINESS_PROBE.path &&
    test.requiresSecret === TENANT_INFRA_READINESS_PROBE_ENV
  );
}

function resolveSmokeHeaders(
  test: RuntimeSmokeTest,
  environment: NodeJS.ProcessEnv,
): ResolvedSmokeHeaders {
  const missing = new Set<string>();
  const headers: Record<string, string> = {};

  if (test.requiresSecret && !environment[test.requiresSecret]?.trim()) {
    missing.add(test.requiresSecret);
  }

  for (const [name, template] of Object.entries(test.headers ?? {})) {
    headers[name] = template.replace(ENV_REFERENCE_PATTERN, (_match, variable: string) => {
      const value = environment[variable];
      if (value === undefined || value.trim() === '') {
        missing.add(variable);
        return '';
      }
      return value.trim();
    });
  }

  return {
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    missing: [...missing],
    missingSecret: Boolean(test.requiresSecret && missing.has(test.requiresSecret)),
  };
}

function usesDeclaredSecret(test: RuntimeSmokeTest): boolean {
  if (!test.requiresSecret) return false;
  const reference = `\${${test.requiresSecret}}`;
  return Object.values(test.headers ?? {}).some(template => template.includes(reference));
}

async function runDoctorCheck(
  baseUrl: string,
  test: RuntimeSmokeTest,
  fallbackCategory: DeployDoctorCategory,
  environment: NodeJS.ProcessEnv,
  options: {
    requiresWorkflowId: (key: string) => boolean;
    requireAuthenticatedReadiness?: boolean;
  },
): Promise<DeployDoctorCheck> {
  const url = combineUrl(baseUrl, test.path);
  const expected = expectedStatuses(test);
  const category = coerceDoctorCategory(test.category, fallbackCategory);
  const resolved = resolveSmokeHeaders(test, environment);
  const authenticated = usesDeclaredSecret(test);
  if (resolved.missing.length > 0) {
    const missingNames = resolved.missing.join(', ');
    if (
      isOperatorManagedReadinessProbe(test) &&
      resolved.missingSecret &&
      !options.requireAuthenticatedReadiness
    ) {
      return {
        name: test.name,
        method: test.method,
        path: test.path,
        url,
        category: 'authenticated_probe_not_available',
        status: 'skip',
        message: `Skipped in local developer CLI run because TenantInfra-only readiness probe configuration is unavailable: ${missingNames}.`,
        fix: 'Authenticated readiness is verified server-side by TenantInfra. Operators running strict readiness checks can set EAI_READINESS_PROBE_TOKEN and runtime metadata headers, or pass --require-authenticated-readiness.',
        authenticated,
      };
    }
    const forceStrictFail =
      isOperatorManagedReadinessProbe(test) && Boolean(options.requireAuthenticatedReadiness);
    return {
      name: test.name,
      method: test.method,
      path: test.path,
      url,
      category: resolved.missingSecret
        ? 'authenticated_probe_not_available'
        : 'config_missing',
      status: !forceStrictFail && test.optional ? 'warning' : 'fail',
      message: `Probe was not sent because required environment configuration is unavailable: ${missingNames}.`,
      fix: `Set ${missingNames} in the deploy-doctor process environment, then run the command again.`,
      authenticated,
    };
  }
  try {
    const signal = AbortSignal.timeout(10_000);
    const response = await fetch(url, {
      method: test.method,
      redirect: 'error',
      ...(resolved.headers ? { headers: resolved.headers } : {}),
      signal,
    });
    const body = await readJsonSafely(response, signal);

    if (!expected.includes(response.status)) {
      const failureCategory = classifyStatus(test.path, response.status, category, body);
      const optionalStatus = test.optional ? 'warning' : 'fail';
      return {
        name: test.name,
        method: test.method,
        path: test.path,
        url,
        category: failureCategory,
        status: optionalStatus,
        httpStatus: response.status,
        message: `Expected HTTP ${expected.join(' or ')}, received ${response.status}.`,
        fix: 'Check the deployed app logs and the runtime contract for this endpoint.',
        authenticated,
      };
    }

    if (test.path.includes('/api/eai/config')) {
      const problem = hasTenantWorkflowProblem(body, options.requiresWorkflowId);
      if (problem) {
        return {
          name: test.name,
          method: test.method,
          path: test.path,
          url,
          category: 'tenant_workflow_config',
          status: test.optional ? 'warning' : 'fail',
          httpStatus: response.status,
          message: problem.message,
          fix: problem.fix,
          authenticated,
        };
      }
    }

    if (test.path.includes('/api/auth/providers')) {
      const problem = hasAuthProvidersProblem(body);
      if (problem) {
        return {
          name: test.name,
          method: test.method,
          path: test.path,
          url,
          category: 'authjs_config',
          status: test.optional ? 'warning' : 'fail',
          httpStatus: response.status,
          message: problem,
          fix: 'Check AUTH_SECRET, AUTH_URL, Entra client settings, and callback URL registration.',
          authenticated,
        };
      }
    }

    return {
      name: test.name,
      method: test.method,
      path: test.path,
      url,
      category,
      status: 'pass',
      httpStatus: response.status,
      message: `HTTP ${response.status}`,
      authenticated,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      name: test.name,
      method: test.method,
      path: test.path,
      url,
      category: test.path === '/health' ? 'app_not_running' : 'host/infrastructure',
      status: test.optional ? 'warning' : 'fail',
      message,
      fix: 'Confirm the deployed URL is reachable from this machine and the app process is running.',
      authenticated,
    };
  }
}

function dedupeSmokeTests(tests: RuntimeSmokeTest[]): RuntimeSmokeTest[] {
  const unique = new Map<string, RuntimeSmokeTest>();
  for (const test of tests) {
    const key = `${test.method}:${test.path}`;
    const previous = unique.get(key);
    unique.set(key, previous ? { ...previous, ...test } : test);
  }
  return [...unique.values()];
}

/** Execute declared runtime probes without returning resolved header or secret values. */
export async function runDeployDoctor(
  url: string,
  options: {
    environment?: NodeJS.ProcessEnv;
    rootBinding?: ManagedProjectRootBinding;
    requireAuthenticatedReadiness?: boolean;
  } = {},
): Promise<DeployDoctorResult> {
  const baseUrl = normalizeBaseUrl(url);
  await options.rootBinding?.assert();
  const validation = await validateRuntimeContract(options.rootBinding?.path);
  await options.rootBinding?.assert();
  const loaded = await loadRuntimeContract(options.rootBinding?.path ?? validation.projectRoot);
  await options.rootBinding?.assert();
  const requiresWorkflowId = await buildWorkflowRequirementCheck(loaded.projectRoot, loaded.contract);
  await options.rootBinding?.assert();
  const checks: DeployDoctorCheck[] = [];

  if (validation.status === 'fail') {
    for (const finding of validation.findings) {
      checks.push({
        name: finding.code,
        method: 'LOCAL',
        path: RUNTIME_CONTRACT_FILE,
        url: validation.contractPath,
        category: 'eai_publicapi_config',
        status: 'fail',
        message: finding.message,
        fix: finding.fix,
      });
    }
  }

  const contract = loaded.contract;
  const tests = dedupeSmokeTests([
    {
      name: 'health',
      method: 'GET',
      path: contract.endpoints.health || '/health',
      expectedStatus: 200,
      category: 'app_not_running',
    },
    {
      name: 'auth-providers',
      method: 'GET',
      path: contract.endpoints.authProviders || '/api/auth/providers',
      expectedStatus: 200,
      category: 'authjs_config',
    },
    {
      name: 'runtime-config',
      method: 'GET',
      path: contract.endpoints.runtimeConfig || '/api/eai/config',
      expectedStatus: 200,
      category: 'tenant_workflow_config',
    },
    ...contract.endpoints.public.map((endpoint, index) => ({
      name: `public-${index + 1}`,
      method: endpoint.method || 'GET',
      path: endpoint.path || '/',
      expectedStatus: 200,
      category: endpoint.serverSidePlatformAccess
        ? 'publicapi_authorization'
        : 'app_code_runtime_error',
    })),
    ...contract.endpoints.smokeTests,
  ]);

  for (const test of tests) {
    await options.rootBinding?.assert();
    checks.push(
      await runDoctorCheck(
        baseUrl,
        test,
        'app_code_runtime_error',
        options.environment ?? process.env,
        {
          requiresWorkflowId,
          requireAuthenticatedReadiness: options.requireAuthenticatedReadiness,
        },
      ),
    );
    await options.rootBinding?.assert();
  }

  const hasBffSmoke = tests.some(
    (test) =>
      contract.endpoints.bffBasePath &&
      test.path.startsWith(contract.endpoints.bffBasePath) &&
      test.path !== contract.endpoints.runtimeConfig,
  );
  if (!hasBffSmoke) {
    checks.push({
      name: 'publicapi-bff-smoke-declared',
      method: 'CONTRACT',
      path: contract.endpoints.bffBasePath || '/api/eai',
      url: contract.endpoints.bffBasePath || '/api/eai',
      category: 'eai_publicapi_config',
      status: 'warning',
      message: 'No deployed BFF/PublicAPI smoke endpoint is declared; doctor cannot prove PublicAPI reachability through the app.',
      fix: 'Add a safe read-only smoke endpoint to endpoints.smokeTests when the app exposes one.',
    });
  }

  const authenticatedReadiness = checks.some(check =>
    check.name === MANAGED_READINESS_PROBE.name
    && check.method === MANAGED_READINESS_PROBE.method
    && check.path === MANAGED_READINESS_PROBE.path
    && check.authenticated
    && check.status === 'pass');

  if (options.requireAuthenticatedReadiness && !authenticatedReadiness) {
    const hasFailedReadiness = checks.some(
      (check) =>
        check.name === MANAGED_READINESS_PROBE.name &&
        check.method === MANAGED_READINESS_PROBE.method &&
        check.path === MANAGED_READINESS_PROBE.path &&
        check.status === 'fail',
    );
    if (!hasFailedReadiness) {
      checks.push({
        name: MANAGED_READINESS_PROBE.name,
        method: MANAGED_READINESS_PROBE.method,
        path: MANAGED_READINESS_PROBE.path,
        url: combineUrl(baseUrl, MANAGED_READINESS_PROBE.path),
        category: 'authenticated_probe_not_available',
        status: 'fail',
        message:
          'Authenticated readiness was required, but the canonical GET /api/eai/readiness probe did not pass with a declared secret.',
        fix: 'Declare the canonical readiness smoke test with requiresSecret and supply its environment variables, then run deploy doctor again.',
        authenticated: false,
      });
    }
  }

  const summary = {
    pass: checks.filter((check) => check.status === 'pass').length,
    fail: checks.filter((check) => check.status === 'fail').length,
    warning: checks.filter((check) => check.status === 'warning').length,
    skip: checks.filter((check) => check.status === 'skip').length,
  };

  return {
    url: baseUrl,
    contract: loaded.contractPath,
    status: summary.fail > 0 ? 'fail' : 'pass',
    checks,
    summary,
    authenticatedReadiness,
  };
}

interface ManagedDoctorOptions {
  operationId: string;
  appKey: string;
  tenantId: string;
  targetTenantId: string;
  evidenceOut: string;
  requireAuthenticatedReadiness?: boolean;
}

interface ManagedDeployDoctorEvidence {
  schemaVersion: 'eai.managed-deploy-doctor-evidence.v1';
  status: 'pass' | 'fail';
  observedAt: string;
  operation: Record<string, unknown>;
  sourceBinding: Record<string, unknown>;
  deployment: Record<string, unknown>;
  authenticatedReadiness: boolean;
  doctor: DeployDoctorResult;
}

/** Read one exact active operation, run its declared probes, and seal portable evidence. */
async function runManagedDeployDoctor(options: ManagedDoctorOptions): Promise<ManagedDeployDoctorEvidence> {
  const operationId = requireManagedDeploymentIdentifier(options.operationId, 'Operation ID');
  const appKey = requireManagedScopeIdentifier(options.appKey, 'App key');
  const tenantId = requireManagedScopeIdentifier(options.tenantId, 'Tenant ID');
  const targetTenantId = requireManagedScopeIdentifier(options.targetTenantId, 'Target tenant ID');
  const context = await resolveCommandContext({
    tenantId,
    interactive: false,
    forceRefresh: true,
    validatePublicApiUrl: requireManagedPublicApiUrl,
  });
  const rootBinding = await bindManagedProjectRoot(context.root);
  await rootBinding.assert();
  if (context.tenantId !== tenantId) throw new Error(`Active tenant ${context.tenantId} does not match ${tenantId}.`);
  const response = await context.client.getManagedDeploymentOperation(tenantId, appKey, operationId, targetTenantId);
  if (!response.ok) throw new Error(`Managed deployment operation read failed (${response.status}).`);
  const operation = await response.json() as ManagedDeploymentOperationResponse;
  await rootBinding.assert();
  if (operation.operationId !== operationId || operation.appKey !== appKey
    || operation.appScopeTenantId !== tenantId
    || operation.targetTenantId !== targetTenantId
    || !['source-unknown', 'eai-cli-generated'].includes(operation.sourceMode)) {
    throw new Error('Managed deployment operation response does not match the requested exact scope.');
  }
  if (classifyManagedOperationStatus(operation) !== 'succeeded') {
    throw new Error(`Managed deployment operation ${operationId} does not contain complete exact source, deployment, and doctor evidence.`);
  }
  const configHash = requireConfigHash(operation.configHash);
  const revision = operation.sourceRevision;
  const commitSha = requireCommitSha(revision.commitSha);
  const doctorEnvironment: NodeJS.ProcessEnv = { ...process.env };
  const setFromOperation = (key: string, value: unknown): void => {
    if (typeof value === 'string' && value.trim()) {
      doctorEnvironment[key] = value.trim();
    }
  };
  const operationEnvironment =
    (operation.setup && typeof operation.setup === 'object' && !Array.isArray(operation.setup)
      ? (operation.setup as Record<string, unknown>).environment
      : undefined) ?? operation.environment;
  setFromOperation('NEXT_PUBLIC_EAI_TENANT_ID', targetTenantId);
  setFromOperation('EAI_TENANT_ID', targetTenantId);
  setFromOperation('EAI_PRODUCT_SLUG', appKey);
  setFromOperation('EAI_ENVIRONMENT', operationEnvironment);
  setFromOperation('EAI_CONFIG_HASH', configHash);
  setFromOperation('EAI_DEPLOYMENT_ID', operation.deploymentId);

  const strictReadiness =
    Boolean(options.requireAuthenticatedReadiness) ||
    Boolean(process.env[TENANT_INFRA_READINESS_PROBE_ENV]?.trim());
  const doctor = await runDeployDoctor(String(operation.activeUrl), {
    environment: doctorEnvironment,
    rootBinding,
    requireAuthenticatedReadiness: strictReadiness,
  });
  await rootBinding.assert();
  const status =
    doctor.status === 'pass' && (!strictReadiness || doctor.authenticatedReadiness)
      ? 'pass'
      : 'fail';
  const evidence: ManagedDeployDoctorEvidence = {
    schemaVersion: 'eai.managed-deploy-doctor-evidence.v1',
    status,
    observedAt: new Date().toISOString(),
    operation: {
      operationId,
      sourceMode: operation.sourceMode,
      tenantId,
      targetTenantId,
      appKey,
      status: operation.status,
      configHash,
    },
    sourceBinding: {
      repository: `${revision.repoOwner}/${revision.repoName}`,
      repositoryId: revision.repositoryId,
      installationId: revision.installationId,
      sourceCommitSha: revision.sourceCommitSha,
      reviewHeadSha: revision.reviewHeadSha,
      commitSha,
      workflowPath: revision.workflowPath,
      ref: revision.branchRef,
      workflowHeadBranch: revision.workflowHeadBranch,
      workflowRunId: revision.workflowRunId,
      workflowBlobSha: revision.workflowBlobSha,
      collectorDigest: revision.collectorDigest,
      artifactDigest: revision.artifactDigest,
      imageArtifact: revision.imageArtifact,
      imageDigest: revision.imageDigest,
    },
    deployment: {
      deploymentId: operation.deploymentId,
      activeUrl: operation.activeUrl,
      runtimeIdentity: operation.runtimeIdentity,
      latestPointerVersion: operation.latestPointerVersion,
      expectedLatestVersion: operation.expectedLatestVersion,
      requiresTenantInfra: operation.requiresTenantInfra,
    },
    authenticatedReadiness: doctor.authenticatedReadiness,
    doctor,
  };
  const evidencePath = resolve(rootBinding.path, options.evidenceOut);
  if (evidencePath === rootBinding.path || !isContained(rootBinding.path, evidencePath)) {
    throw new Error('Managed deployment doctor evidence must remain inside the application root.');
  }
  await rootBinding.assert();
  await writeManagedDeployEvidence(evidencePath, evidence, rootBinding);
  await rootBinding.assert();
  return evidence;
}

deployCommand
  .command('doctor')
  .description('Black-box check a deployed EAI app runtime')
  .option('--url <url>', 'Deployed app base URL')
  .option('--operation-id <id>', 'Exact managed deployment operation')
  .option('--app-key <key>', 'Exact managed app key')
  .option('--tenant-id <id>', 'App-scope tenant for the managed operation')
  .option('--target-tenant-id <id>', 'Runtime tenant for the managed operation')
  .option('--evidence-out <path>', 'Owner-only operation-bound evidence output')
  .option('--require-authenticated-readiness', 'Require the TenantInfra authenticated readiness probe to pass', false)
  .option('--format <format>', 'Output format (text|json)', 'text')
  .option('--json', 'Output raw JSON (deprecated, use --format json)', false)
  .addHelpText('after', `
Examples:
  $ eai deploy doctor --url https://my-app.example.com
  $ eai deploy doctor --url https://my-app.example.com --format json
  $ eai deploy doctor --operation-id source-unknown-abc123 --app-key my-app --tenant-id company --target-tenant-id runtime --evidence-out .eai/deploy-doctor.json --format json

Authenticated probes resolve declared \${ENV_NAME} header values from this
process environment. Secret values are sent only to the declared endpoint and
are never included in doctor output.
  `)
  .action(async (options) => {
    if (options.json) options.format = 'json';

    let result: DeployDoctorResult | ManagedDeployDoctorEvidence;
    try {
      const operationFields = [options.operationId, options.appKey, options.tenantId, options.targetTenantId, options.evidenceOut];
      const usesOperation = operationFields.some(Boolean);
      if (Boolean(options.url) === usesOperation) {
        throw new Error('Choose either --url, or all operation-bound doctor options.');
      }
      if (usesOperation && operationFields.some(value => !value)) {
        throw new Error('--operation-id, --app-key, --tenant-id, --target-tenant-id and --evidence-out are all required together.');
      }
      result = usesOperation
        ? await runManagedDeployDoctor(options as ManagedDoctorOptions)
        : await runDeployDoctor(options.url, {
            requireAuthenticatedReadiness: Boolean(options.requireAuthenticatedReadiness),
          });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (options.format === 'json') {
        out.json({ status: 'fail', error: message });
      } else {
        out.error(message);
      }
      process.exit(1);
      return;
    }

    if (options.format === 'json') {
      out.json(result);
      if (result.status === 'fail') process.exit(1);
      return;
    }

    if ('schemaVersion' in result) {
      out.heading('EAI Managed Deploy Doctor');
      out.table([
        ['Operation', String(result.operation.operationId || '')],
        ['Status', result.status === 'pass' ? 'PASS' : 'FAIL'],
        ['Evidence', options.evidenceOut],
      ]);
      if (result.status === 'pass') out.success('Operation-bound deployment evidence passed.');
      else { out.error('Operation-bound deployment evidence failed.'); process.exit(1); }
      return;
    }

    out.heading('EAI Deploy Doctor');
    out.table([
      ['URL', result.url],
      ['Contract', result.contract],
      ['Status', result.status === 'pass' ? 'PASS' : 'FAIL'],
      ['Passed', String(result.summary.pass)],
      ['Failed', String(result.summary.fail)],
      ['Warnings', String(result.summary.warning)],
      ...(result.summary.skip > 0 ? [['Skipped', String(result.summary.skip)] as [string, string]] : []),
    ]);

    out.blank();
    for (const check of result.checks) {
      const icon =
        check.status === 'pass'
          ? out.symbols.success
          : check.status === 'warning'
            ? out.symbols.warning
            : check.status === 'skip'
              ? out.symbols.info
              : out.symbols.error;
      console.log(`${icon} ${check.name} [${check.category}] ${check.method} ${check.path}: ${check.message}`);
      if (check.fix && check.status !== 'pass') out.info(`Fix: ${check.fix}`);
    }

    out.blank();
    if (result.status === 'pass') {
      out.success('Deployment runtime checks passed.');
    } else {
      out.error('Deployment runtime checks failed.');
      process.exit(1);
    }
  });

function generateWorkflow(appName: string): string {
  return `name: Deploy ${appName}

on:
  push:
    branches: [main]
  workflow_dispatch:

env:
  APP_NAME: ${appName}
  NODE_VERSION: '24.x'

jobs:
  build-and-deploy:
    runs-on: ubuntu-latest
    environment: demo
    permissions:
      id-token: write
      contents: read

    steps:
      - uses: actions/checkout@v4

      - name: Set up Node.js
        uses: actions/setup-node@v4
        with:
          node-version: \${{ env.NODE_VERSION }}
          cache: 'npm'

      - name: Install dependencies
        run: npm ci

      - name: Build Object Types JSON
        run: npm run build:object-types

      - name: Build
        run: npm run build
        env:
          APP_BASE_PATH: /\${{ env.APP_NAME }}

      - name: Package standalone output
        run: |
          mkdir -p deploy/\${{ env.APP_NAME }}
          cp -r .next/standalone/. deploy/\${{ env.APP_NAME }}/
          cp -r .next/static deploy/\${{ env.APP_NAME }}/.next/
          cp -r public deploy/\${{ env.APP_NAME }}/ 2>/dev/null || true
          cd deploy && zip -r ../app-content.zip \${{ env.APP_NAME }}

      - name: Azure Login
        uses: azure/login@v2
        with:
          client-id: \${{ secrets.AZUREAPPSERVICE_CLIENTID }}
          tenant-id: \${{ secrets.AZUREAPPSERVICE_TENANTID }}
          subscription-id: \${{ secrets.AZUREAPPSERVICE_SUBSCRIPTIONID }}

      - name: Deploy to Azure
        run: |
          az webapp deploy \\
            --resource-group \${{ secrets.AZURE_RESOURCE_GROUP }} \\
            --name \${{ secrets.AZURE_WEBAPP_NAME }} \\
            --src-path app-content.zip \\
            --type zip \\
            --target-path /home/site/wwwroot/\${{ env.APP_NAME }}

      - name: Restart App Service
        run: |
          az webapp restart \\
            --resource-group \${{ secrets.AZURE_RESOURCE_GROUP }} \\
            --name \${{ secrets.AZURE_WEBAPP_NAME }}
`;
}
