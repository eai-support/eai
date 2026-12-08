import { createHash } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import inquirer from 'inquirer';
import { buildManagedDeployConfigHash, canonicalManagedDeployResourceRoot } from './eai-managed-deploy.js';
import { isContained, managedFileOpenFlags, writePrivateFileNoFollow } from './eai-managed-deploy-filesystem.js';
import {
  bindManagedProjectRoot,
  type ManagedProjectRootBinding,
} from './eai-managed-root-binding.js';

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
export const CLI_MANAGED_SOURCE_SCHEMA = 'eai.cli_managed_source_bundle.v2';
/** INVARIANT: V1 uploads are partial; only the digest-bound V2 schema authorizes omission deletions. */
export type CliManagedSourceSchema = 'eai.cli_managed_source_bundle.v1' | typeof CLI_MANAGED_SOURCE_SCHEMA;
export const CLI_MANAGED_SOURCE_RECEIPT_PATH = '.eai/cli-managed-source-receipt.json';
export const CLI_MANAGED_SOURCE_LIMITS = { maxFiles: 500, maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 20 * 1024 * 1024 } as const;
/** Repository ownership is separate from the EAI Azure hosting choice. */
export type ManagedDeploySource = 'eai-managed' | 'customer-owned';

const ROOT_FILES = new Set([
  'package.json', 'package-lock.json', 'eai.config.ts', 'eai.runtime.json', 'next.config.js', 'next.config.mjs', 'next.config.ts',
  'postcss.config.js', 'postcss.config.mjs', 'postcss.config.ts', 'tailwind.config.js', 'tailwind.config.ts', 'tsconfig.json',
]);
const RESERVED_PREFIXES = [
  'src/app/api/auth/', 'src/app/api/eai/', 'src/app/api/platform/', 'src/app/auth/', 'src/app/health/',
  'src/components/generated-workflow/', 'src/lib/generated-workflow/', 'src/lib/platform/',
];
const RESERVED_FILES = new Set(['Dockerfile', 'src/auth.ts', 'src/middleware.ts', 'src/lib/api-helpers.ts', 'src/eai.config/register.ts', 'src/eai.config/deployment-contract.ts']);
const NON_SOURCE_ROOTS = new Set(['.next', 'node_modules', '.specify', '.claude', '.agents', '.gemini', '.grok', '.system', '.eai', '.vscode', '.cursor', '.codex', 'coverage', 'test-results', 'playwright-report']);
const NON_SOURCE_FILES = new Set(['.eai-manifest.json', '.DS_Store', '.last_package_hash', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'GROK.md', 'codex-config.toml', 'next-env.d.ts', 'tsconfig.tsbuildinfo', '.github/copilot-instructions.md']);
const NON_SOURCE_PREFIXES = ['.husky/_/', '.github/prompts/', '.github/skills/', '.github/instructions/', '.github/agents/'];
const EVIDENCE_TEST_PATH = 'tests/source-unknown-deployment-evidence.test.mjs';

/** Checksums and size describe the decoded bytes, not the base64 text. */
export interface CliManagedSourceFile {
  path: string;
  type: 'file';
  mode?: '100644' | '100755';
  size: number;
  sha256: string;
  contentBase64: string;
}

/** Authored-file snapshot; the server derives repository authority and platform-owned files. */
export interface CliManagedSourceBundle {
  schemaVersion: CliManagedSourceSchema;
  templateCommitSha: string;
  bundleSha256: string;
  configHash: string;
  files: CliManagedSourceFile[];
}

/** Stable failure codes keep unsupported local source separate from server deployment failure. */
export class ManagedSourceError extends Error {
  readonly nextAction?: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    readonly code: string,
    message: string,
    options: { nextAction?: string; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.nextAction = options.nextAction;
    this.details = options.details;
  }
}

async function bindSourceProjectRoot(
  projectRoot: string,
  code: 'SOURCE_PATH_INVALID' | 'SOURCE_RECEIPT_PATH_INVALID',
): Promise<ManagedProjectRootBinding> {
  try {
    return await bindManagedProjectRoot(projectRoot);
  } catch (error) {
    throw new ManagedSourceError(
      code,
      `The application root changed or is untrusted: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function assertSourceProjectRoot(
  binding: ManagedProjectRootBinding,
  code: 'SOURCE_CHANGED_DURING_READ' | 'SOURCE_RECEIPT_PATH_INVALID' = 'SOURCE_CHANGED_DURING_READ',
): Promise<void> {
  try {
    await binding.assert();
  } catch (error) {
    throw new ManagedSourceError(
      code,
      `The application root changed during the operation: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function digest(value: Buffer | string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function bundledTemplateCommitSha(): string | undefined {
  try {
    const commit = (require('../../resources/linked-sources.json') as {
      appTemplate?: { commit?: unknown };
    }).appTemplate?.commit;
    return typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit) ? commit : undefined;
  } catch {
    return undefined;
  }
}

/** Mirrors the server boundary: complete authored source cannot replace deployment-owned controls. */
export function isManagedAppSourcePath(path: string): boolean {
  const parts = path.split('/');
  return path === path.trim() && path.length > 0 && path.length <= 240
    && !path.startsWith('/') && !path.includes('\\') && !path.includes(':') && !Array.from(path).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    && parts.every(part => part && part !== '..' && part !== '.')
    && !RESERVED_FILES.has(path) && !RESERVED_PREFIXES.some(prefix => path.startsWith(prefix))
    && parts[0] !== '.github' && !isCredentialPath(path) && !isNonSourcePath(path);
}

function isCredentialPath(path: string): boolean {
  return path.split('/').some(part => /^\.env/i.test(part) || ['.npmrc', '.netrc', '.pypirc'].includes(part.toLowerCase()))
    || /\.(?:pem|key|p12|pfx)$/i.test(path);
}

function isNonSourcePath(path: string): boolean {
  const parts = path.split('/');
  return parts.includes('.git') || NON_SOURCE_ROOTS.has(parts[0]) || NON_SOURCE_FILES.has(path) || NON_SOURCE_PREFIXES.some(prefix => path.startsWith(prefix))
    || (!path.startsWith('src/') && !path.startsWith('public/') && isCredentialPath(path));
}

/** Credentials never enter a managed GitHub publication, even when embedded in an app-owned file. */
function assertNoEmbeddedCredential(bytes: Buffer, path: string): void {
  if (/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/.test(bytes.toString('utf8'))) {
    throw new ManagedSourceError('SOURCE_CREDENTIAL_DETECTED', `Remove the credential from ${path} before publishing source. Use platform-managed configuration for secrets.`);
  }
}

async function readBoundedSourceFile(
  root: string,
  path: string,
  rootBinding: ManagedProjectRootBinding,
): Promise<{ bytes: Buffer; mode: '100644' | '100755'; identity: Stats }> {
  await assertSourceProjectRoot(rootBinding);
  const directoryIdentities: Array<{ path: string; dev: number; ino: number }> = [];
  let parent = dirname(join(root, path));
  while (parent !== root) {
    const status = await lstat(parent);
    if (!status.isDirectory() || status.isSymbolicLink()) throw new ManagedSourceError('SOURCE_SYMLINK_UNSUPPORTED', `Source cannot pass through a symlink: ${path}`);
    directoryIdentities.push({ path: parent, dev: status.dev, ino: status.ino });
    const next = dirname(parent);
    if (next === parent || relative(root, next).startsWith('..')) throw new ManagedSourceError('SOURCE_PATH_INVALID', `Source escaped the project: ${path}`);
    parent = next;
  }
  const rootStatus = await lstat(root);
  if (!rootStatus.isDirectory() || rootStatus.isSymbolicLink()) throw new ManagedSourceError('SOURCE_PATH_INVALID', 'Use the real generated-app directory, not a symlink.');
  directoryIdentities.push({ path: root, dev: rootStatus.dev, ino: rootStatus.ino });
  const target = join(root, path);
  const status = await lstat(target);
  if (!status.isFile() || status.isSymbolicLink() || status.nlink !== 1) throw new ManagedSourceError('SOURCE_SYMLINK_UNSUPPORTED', `Only regular source files can be published: ${path}`);
  const handle = await open(target, constants.O_RDONLY | managedFileOpenFlags());
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== status.dev || actual.ino !== status.ino
      || actual.size !== status.size || actual.mode !== status.mode || actual.mtimeMs !== status.mtimeMs || actual.ctimeMs !== status.ctimeMs) {
      throw new ManagedSourceError('SOURCE_CHANGED_DURING_READ', `Source changed before packaging: ${path}. Retry after editing has stopped.`);
    }
    for (const identity of directoryIdentities) {
      const current = await lstat(identity.path);
      if (!current.isDirectory() || current.isSymbolicLink()
        || current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new ManagedSourceError('SOURCE_CHANGED_DURING_READ', `Source path changed before packaging: ${path}. Retry after editing has stopped.`);
      }
    }
    const [canonicalRoot, canonicalTarget, rebound] = await Promise.all([
      realpath(root),
      realpath(target),
      lstat(target),
    ]);
    await assertSourceProjectRoot(rootBinding);
    if (!isContained(canonicalRoot, canonicalTarget) || rebound.isSymbolicLink() || rebound.nlink !== 1
      || rebound.dev !== actual.dev || rebound.ino !== actual.ino) {
      throw new ManagedSourceError('SOURCE_CHANGED_DURING_READ', `Source path changed before packaging: ${path}. Retry after editing has stopped.`);
    }
    if (actual.size > CLI_MANAGED_SOURCE_LIMITS.maxFileBytes) throw new ManagedSourceError('SOURCE_FILE_LIMIT', `Source file exceeds the 2 MiB limit: ${path}`);
    const buffer = Buffer.alloc(actual.size + 1);
    let count = 0;
    while (count < buffer.length) {
      const { bytesRead } = await handle.read(buffer, count, buffer.length - count, count);
      if (!bytesRead) break;
      count += bytesRead;
    }
    const after = await handle.stat();
    for (const identity of directoryIdentities) {
      const current = await lstat(identity.path);
      if (!current.isDirectory() || current.isSymbolicLink()
        || current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new ManagedSourceError('SOURCE_CHANGED_DURING_READ', `Source path changed while packaging: ${path}. Retry after editing has stopped.`);
      }
    }
    const [finalRoot, finalTarget, finalPath] = await Promise.all([
      realpath(root),
      realpath(target),
      lstat(target),
    ]);
    await assertSourceProjectRoot(rootBinding);
    if (count !== actual.size || after.nlink !== 1 || after.dev !== actual.dev || after.ino !== actual.ino
      || after.size !== actual.size || after.mode !== actual.mode || after.mtimeMs !== actual.mtimeMs || after.ctimeMs !== actual.ctimeMs
      || finalPath.isSymbolicLink() || !finalPath.isFile() || finalPath.nlink !== 1
      || finalPath.dev !== actual.dev || finalPath.ino !== actual.ino || finalPath.size !== actual.size
      || !isContained(finalRoot, finalTarget)) {
      throw new ManagedSourceError('SOURCE_CHANGED_DURING_READ', `Source changed while packaging: ${path}. Retry after editing has stopped.`);
    }
    const bytes = buffer.subarray(0, count);
    assertNoEmbeddedCredential(bytes, path);
    return { bytes, mode: actual.mode & 0o111 ? '100755' : '100644', identity: actual };
  } finally {
    await handle.close();
  }
}

/** Inventory local files for deployment-control validation and source selection. */
async function sourceInventory(
  root: string,
  rootBinding: ManagedProjectRootBinding,
): Promise<string[]> {
  const files: string[] = [];
  let entriesSeen = 0;
  async function visit(directory: string): Promise<void> {
    await assertSourceProjectRoot(rootBinding);
    const path = join(root, directory);
    const before = await lstat(path);
    if (!before.isDirectory() || before.isSymbolicLink()) throw new ManagedSourceError('SOURCE_SYMLINK_UNSUPPORTED', `Source directory is not a regular directory: ${directory}`);
    const assertDirectory = async (): Promise<void> => {
      const current = await lstat(path);
      if (!current.isDirectory() || current.isSymbolicLink()
        || current.dev !== before.dev || current.ino !== before.ino
        || current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs) {
        throw new ManagedSourceError('SOURCE_CHANGED_DURING_READ', `Source directory changed during inventory: ${directory}`);
      }
    };
    const entries = await readdir(path, { withFileTypes: true });
    await assertDirectory();
    for (const entry of entries) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (path.includes('/') && !NON_SOURCE_ROOTS.has(path.split('/')[0]) && isCredentialPath(path)) {
        throw new ManagedSourceError('SOURCE_CREDENTIAL_DETECTED', `Remove the credential path ${path} from app source before publishing.`);
      }
      if (isNonSourcePath(path)) continue;
      if (++entriesSeen > 10_000) throw new ManagedSourceError('SOURCE_INVENTORY_LIMIT', 'The local source inventory exceeds 10,000 entries. Remove generated artifacts from the app source.');
      if (entry.isSymbolicLink()) throw new ManagedSourceError('SOURCE_SYMLINK_UNSUPPORTED', `Only regular source files can be published: ${path}`);
      await assertDirectory();
      if (entry.isDirectory()) await visit(path);
      else files.push(path);
    }
    await assertDirectory();
  }
  await visit('');
  return files.sort();
}

async function readSourceGit(binding: ManagedProjectRootBinding, args: string[]): Promise<string> {
  await assertSourceProjectRoot(binding);
  const { stdout } = await exec('git', args, { cwd: binding.path, maxBuffer: 4 * 1024 * 1024 });
  await assertSourceProjectRoot(binding);
  return stdout;
}

async function inspectSourceGit(
  rootBinding: ManagedProjectRootBinding,
  paths: readonly string[],
  approvedIgnoredPaths: ReadonlySet<string>,
): Promise<{ indexedModes: Map<string, '100644' | '100755'>; indexSnapshot?: string }> {
  const ignoredPaths = new Set<string>();
  const indexedModes = new Map<string, '100644' | '100755'>();
  // Windows has no executable file bit. Keep each repository's reviewed Git modes.
  const windowsIndexes: string[] | undefined = process.platform === 'win32' ? [] : undefined;

  async function inspectRepository(binding: ManagedProjectRootBinding, prefix: string, candidates: readonly string[]): Promise<void> {
    const index = await readSourceGit(binding, ['ls-files', '--stage', '-z']);
    windowsIndexes?.push(prefix, index);
    const submodules = new Map<string, string[]>();
    for (const entry of index.split('\0')) {
      if (!entry) continue;
      const match = /^(\d{6}) (?:[a-f0-9]{40}|[a-f0-9]{64}) ([0-3])\t([\s\S]+)$/.exec(entry);
      if (!match) throw new ManagedSourceError('SOURCE_BASELINE_REQUIRED', 'Resolve the source index before publishing. Its file modes are invalid.');
      const [, mode, stage, path] = match;
      if (mode === '160000' && stage === '0') {
        submodules.set(path, []);
        continue;
      }
      if (!windowsIndexes || !isManagedAppSourcePath(prefix + path)) continue;
      if (stage !== '0' || (mode !== '100644' && mode !== '100755')) {
        throw new ManagedSourceError('SOURCE_BASELINE_REQUIRED', 'Resolve the source index before publishing. Only regular, unconflicted app files are supported.');
      }
      indexedModes.set(prefix + path, mode);
    }

    const localPaths: string[] = [];
    const submoduleEntries = [...submodules];
    for (const path of candidates) {
      const submodule = submoduleEntries.find(([name]) => path.startsWith(name + '/'));
      if (submodule) {
        const [name, submodulePaths] = submodule;
        submodulePaths.push(path.slice(name.length + 1));
      } else {
        localPaths.push(path);
      }
    }

    if (localPaths.length) {
      const result = spawnSync('git', ['check-ignore', '--stdin', '-z'], {
        cwd: binding.path,
        encoding: 'utf8',
        input: localPaths.join('\0') + '\0',
      });
      await assertSourceProjectRoot(binding);
      if (result.error || (result.status !== 0 && result.status !== 1)) {
        throw new ManagedSourceError('SOURCE_IGNORE_CHECK_FAILED', 'Git could not check ignore rules for the local source. Verify the project Git working tree and retry.');
      }
      for (const path of result.stdout.split('\0')) {
        if (path) ignoredPaths.add(prefix + path);
      }
    }

    for (const [path, submodulePaths] of submoduleEntries) {
      if (!submodulePaths.length) continue;
      const submodule = await bindSourceProjectRoot(join(binding.path, path), 'SOURCE_PATH_INVALID');
      if (!isContained(binding.path, submodule.path)) {
        throw new ManagedSourceError('SOURCE_PATH_INVALID', 'The submodule working tree escaped the app directory.');
      }
      const gitRoot = (await readSourceGit(submodule, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
      if (await realpath(gitRoot) !== submodule.path) {
        throw new ManagedSourceError('SOURCE_IGNORE_CHECK_FAILED', 'Git could not verify the submodule ' + JSON.stringify(prefix + path) + '. Initialize its checkout and retry.');
      }
      await inspectRepository(submodule, prefix + path + '/', submodulePaths);
    }
  }

  await inspectRepository(rootBinding, '', paths);
  await assertSourceProjectRoot(rootBinding);
  const unapprovedPaths = [...ignoredPaths].filter(path => !approvedIgnoredPaths.has(path)).sort();
  if (unapprovedPaths.length) {
    throw new ManagedSourceError(
      'SOURCE_IGNORED_FILES',
      `Git ignores ${unapprovedPaths.map(path => JSON.stringify(path)).join(', ')}, which managed publication would include.`,
      {
        nextAction: 'Review each file before uploading. Pass --allow-ignored-file with the exact project-relative path for each intended non-secret file. Move local-only files outside the project or into test-results/.',
        details: { paths: unapprovedPaths },
      },
    );
  }
  const invalidApprovals = [...approvedIgnoredPaths].filter(path => !ignoredPaths.has(path)).sort();
  if (invalidApprovals.length) {
    throw new ManagedSourceError(
      'SOURCE_IGNORED_FILE_INVALID',
      `The requested approvals do not match eligible Git-ignored source files: ${invalidApprovals.map(path => JSON.stringify(path)).join(', ')}.`,
      {
        nextAction: 'Use exact project-relative paths to existing Git-ignored app source files with --allow-ignored-file.',
        details: { paths: invalidApprovals },
      },
    );
  }
  return { indexedModes, indexSnapshot: windowsIndexes && JSON.stringify(windowsIndexes) };
}

/** Local history binds the init pin and manifest-only migrations; the server independently authorizes each reviewed template. */
export async function buildCliManagedSourceBundle(
  projectRoot: string,
  allowedIgnoredFiles: readonly string[] = [],
): Promise<{ bundle: CliManagedSourceBundle; totalBytes: number }> {
  const approvedIgnoredPaths = new Set(allowedIgnoredFiles);
  const rootBinding = await bindSourceProjectRoot(resolve(projectRoot), 'SOURCE_PATH_INVALID');
  const root = rootBinding.path;
  const manifestPath = join(root, '.eai-manifest.json');
  const manifestStatus = await lstat(manifestPath);
  if (!manifestStatus.isFile() || manifestStatus.isSymbolicLink() || manifestStatus.size > 1024 * 1024) throw new ManagedSourceError('TEMPLATE_PIN_REQUIRED', 'The project needs a valid eai init template manifest.');
  const manifest = JSON.parse((await readBoundedSourceFile(root, '.eai-manifest.json', rootBinding)).bytes.toString('utf8')) as { template?: { commit?: unknown; repo?: unknown } };
  const templateCommitSha = manifest.template?.commit;
  if (typeof templateCommitSha !== 'string' || !/^[a-f0-9]{40}$/.test(templateCommitSha)) throw new ManagedSourceError('TEMPLATE_PIN_REQUIRED', 'EAI-maintained source requires an exact reviewed template pin from eai init; enroll a custom template before using this source option.');
  const git = (args: string[]): Promise<string> => readSourceGit(rootBinding, args);
  const initialCommits = (await git(['rev-list', '--max-parents=0', 'HEAD'])).trim().split('\n');
  if (initialCommits.length !== 1 || !/^[a-f0-9]{40}$/.test(initialCommits[0])) throw new ManagedSourceError('SOURCE_BASELINE_REQUIRED', 'Restore the original eai init scaffold history before publishing EAI-maintained source.');
  const initialCommit = initialCommits[0];
  const message = await git(['show', '-s', '--format=%B', initialCommit]);
  if (!/Initial scaffold from template/.test(message) || !/Created by:\s*eai init/.test(message)) throw new ManagedSourceError('SOURCE_BASELINE_REQUIRED', 'EAI-maintained source requires the original eai init scaffold baseline; use an approved source enrollment for imported projects.');
  let initialTemplateCommitSha: unknown;
  let initialTemplateRepository: unknown;
  try {
    const initialManifest = JSON.parse(await git(['show', `${initialCommit}:.eai-manifest.json`])) as { template?: { commit?: unknown; repo?: unknown } };
    initialTemplateCommitSha = initialManifest.template?.commit;
    initialTemplateRepository = initialManifest.template?.repo;
  } catch {
    throw new ManagedSourceError('SOURCE_BASELINE_REQUIRED', 'The original eai init scaffold must contain its reviewed template manifest.');
  }
  if (typeof initialTemplateCommitSha !== 'string' || !/^[a-f0-9]{40}$/.test(initialTemplateCommitSha)) {
    throw new ManagedSourceError('SOURCE_BASELINE_REQUIRED', 'The original eai init scaffold must contain an exact reviewed template pin.');
  }
  const currentTemplateRepository = manifest.template?.repo;
  const templateChanged = templateCommitSha !== initialTemplateCommitSha || currentTemplateRepository !== initialTemplateRepository;
  if (templateChanged) {
    const rejectMigration = (): never => {
      throw new ManagedSourceError('TEMPLATE_PIN_CHANGED', 'The template pin differs from the verified eai init or committed template migration lineage. Restore the manifest or commit an explicit single-file migration before publishing.');
    };
    const githubRepository = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/;
    if (typeof initialTemplateRepository !== 'string' || !githubRepository.test(initialTemplateRepository) || typeof currentTemplateRepository !== 'string' || !githubRepository.test(currentTemplateRepository)) rejectMigration();
    const committedManifest = JSON.parse(await git(['show', 'HEAD:.eai-manifest.json'])) as { template?: { commit?: unknown; repo?: unknown } };
    if (committedManifest.template?.commit !== templateCommitSha || committedManifest.template?.repo !== currentTemplateRepository) rejectMigration();
    const manifestCommits = (await git(['log', '--reverse', '--format=%H', '--', '.eai-manifest.json'])).trim().split('\n');
    if (manifestCommits.length < 2 || manifestCommits.length > 64 || manifestCommits[0] !== initialCommit || manifestCommits.some(sha => !/^[a-f0-9]{40}$/.test(sha))) rejectMigration();
    let verifiedCommit: string = initialTemplateCommitSha;
    let verifiedRepository: string = initialTemplateRepository as string;
    let migrations = 0;
    for (const commit of manifestCommits.slice(1)) {
      const version = JSON.parse(await git(['show', `${commit}:.eai-manifest.json`])) as { template?: { commit?: unknown; repo?: unknown } };
      const nextCommit = version.template?.commit;
      const nextRepository = version.template?.repo;
      if (nextCommit === verifiedCommit && nextRepository === verifiedRepository) continue;
      if (typeof nextCommit !== 'string' || !/^[a-f0-9]{40}$/.test(nextCommit) || typeof nextRepository !== 'string' || !githubRepository.test(nextRepository) || ++migrations > 8) rejectMigration();
      const [parents, message, changedPaths] = await Promise.all([
        git(['show', '-s', '--format=%P', commit]),
        git(['show', '-s', '--format=%B', commit]),
        git(['diff-tree', '--no-commit-id', '--name-only', '-r', commit]),
      ]);
      const parent = parents.trim().split(/\s+/);
      if (parent.length !== 1 || !/^[a-f0-9]{40}$/.test(parent[0]) || changedPaths.trim() !== '.eai-manifest.json') rejectMigration();
      const before = JSON.parse(await git(['show', `${parent[0]}:.eai-manifest.json`])) as { template?: { commit?: unknown; repo?: unknown } };
      if (before.template?.commit !== verifiedCommit || before.template?.repo !== verifiedRepository) rejectMigration();
      const trailers = [
        ['EAI-Template-Migration-From', verifiedCommit],
        ['EAI-Template-Migration-To', nextCommit],
        ['EAI-Template-Migration-Repository', nextRepository],
      ] as const;
      if (trailers.some(([key, value]) => {
        const lines = message.split('\n').filter(line => line.startsWith(`${key}: `));
        return lines.length !== 1 || lines[0] !== `${key}: ${value}`;
      })) rejectMigration();
      verifiedCommit = nextCommit as string;
      verifiedRepository = nextRepository as string;
    }
    if (migrations === 0 || verifiedCommit !== templateCommitSha || verifiedRepository !== currentTemplateRepository) rejectMigration();
  }
  const [inventory, changed, baselineFiles] = await Promise.all([
    sourceInventory(root, rootBinding),
    git(['diff', '--name-only', '-z', initialCommit, '--']),
    git(['ls-tree', '-r', '--name-only', '-z', initialCommit]),
  ]);
  const baseline = new Set(baselineFiles.split('\0'));
  const current = new Set(inventory);
  const changes = new Set([...changed.split('\0'), ...inventory.filter(path => !baseline.has(path))]);
  // Missing root configs retain platform defaults; treating their deletion as source would silently change intent.
  const excludedChanges = [...changes].filter(path => path && !isNonSourcePath(path)
    && (!isManagedAppSourcePath(path) || (ROOT_FILES.has(path) && !current.has(path)))).sort();
  if (excludedChanges.length) {
    const browserCi = excludedChanges.includes('.github/workflows/ci.yml')
      ? ' Keep the scaffold CI workflow and put Playwright specs in tests/e2e or tests/business-scenarios. The stock CI runs the test:e2e script on approved templates with browser CI (introduced in v1.0.25).'
      : '';
    throw new ManagedSourceError(
      'SOURCE_SCOPE_UNSUPPORTED',
      `These changes affect deployment-owned controls and cannot be omitted from the app: ${excludedChanges.join(', ')}.${browserCi} Use the supported runtime contract or enroll the custom runtime before publishing; authored app files are uploaded in full.`,
    );
  }
  const paths = inventory.filter(path => isManagedAppSourcePath(path));
  if (paths.length < 1 || paths.length > CLI_MANAGED_SOURCE_LIMITS.maxFiles) throw new ManagedSourceError('SOURCE_FILE_COUNT_LIMIT', 'EAI-maintained source requires 1 to 500 app-owned files.');
  const { indexedModes, indexSnapshot } = await inspectSourceGit(rootBinding, paths, approvedIgnoredPaths);
  let verifiedEvidenceTest: Awaited<ReturnType<typeof readBoundedSourceFile>> | undefined;
  if (paths.includes(EVIDENCE_TEST_PATH)) {
    const localTest = await readBoundedSourceFile(root, EVIDENCE_TEST_PATH, rootBinding);
    verifiedEvidenceTest = localTest;
    const canonicalTest = await readFile(join(canonicalManagedDeployResourceRoot(), EVIDENCE_TEST_PATH));
    // INVARIANT: During staged rollouts, an environment (e.g. TEST) may pin a reviewed template
    // ahead of PROD and the CLI's bundled template (#3639/#3799). Enforce the bundled digest
    // whenever the project uses the bundled template or migrated its pin, and require an untouched
    // scaffold baseline for staged-template projects so server review verifies the target contract.
    const bundledCommit = bundledTemplateCommitSha();
    const matchesBundledCanonical = digest(localTest.bytes) === digest(canonicalTest);
    let matchesUntouchedStagedBaseline = false;
    if (
      !matchesBundledCanonical
      && !templateChanged
      && Boolean(bundledCommit)
      && templateCommitSha !== bundledCommit
      && baseline.has(EVIDENCE_TEST_PATH)
      && !changes.has(EVIDENCE_TEST_PATH)
    ) {
      try {
        const baselineTest = await git(['show', `${initialCommit}:${EVIDENCE_TEST_PATH}`]);
        matchesUntouchedStagedBaseline =
          localTest.bytes.toString('utf8').replace(/\r\n/g, '\n') === baselineTest.replace(/\r\n/g, '\n');
      } catch {
        matchesUntouchedStagedBaseline = false;
      }
    }
    if (!matchesBundledCanonical && !matchesUntouchedStagedBaseline) {
      throw new ManagedSourceError(
        'MANAGED_SOURCE_EVIDENCE_TEST_STALE',
        `The scaffold's ${EVIDENCE_TEST_PATH} does not match the reviewed deployment workflow. Review the current app-template test, commit the migration, then retry the source review.`,
      );
    }
  }
  const files: CliManagedSourceFile[] = [];
  const identities = new Map<string, Stats>([['.eai-manifest.json', manifestStatus]]);
  let totalBytes = 0;
  for (let offset = 0; offset < paths.length; offset += 8) {
    const batch = paths.slice(offset, offset + 8);
    const loaded = await Promise.all(batch.map(async path => {
      if (isCredentialPath(path)) throw new ManagedSourceError('SOURCE_CREDENTIAL_DETECTED', `Remove the credential file ${path} from app source before publishing.`);
      const { bytes, mode, identity } = path === EVIDENCE_TEST_PATH && verifiedEvidenceTest
        ? verifiedEvidenceTest
        : await readBoundedSourceFile(root, path, rootBinding);
      identities.set(path, identity);
      return { path, type: 'file' as const, mode: indexedModes.get(path) ?? mode, size: bytes.length, sha256: digest(bytes), contentBase64: bytes.toString('base64') };
    }));
    for (const file of loaded) {
      totalBytes += file.size;
      if (totalBytes > CLI_MANAGED_SOURCE_LIMITS.maxTotalBytes) throw new ManagedSourceError('SOURCE_TOTAL_LIMIT', 'App source exceeds the 20 MiB managed publication limit.');
      files.push(file);
    }
  }
  await assertSourceProjectRoot(rootBinding);
  const finalInventory = await sourceInventory(root, rootBinding);
  if (inventory.length !== finalInventory.length || inventory.some((path, index) => path !== finalInventory[index])) {
    throw new ManagedSourceError('SOURCE_CHANGED_DURING_READ', 'Source inventory changed during packaging. Retry after editing has stopped.');
  }
  const configHash = await buildManagedDeployConfigHash(root, rootBinding);
  await assertSourceProjectRoot(rootBinding);
  if (indexSnapshot !== (await inspectSourceGit(rootBinding, paths, approvedIgnoredPaths)).indexSnapshot) {
    throw new ManagedSourceError('SOURCE_CHANGED_DURING_READ', 'Source file permissions changed in the index during packaging. Retry after editing has stopped.');
  }
  // INVARIANT: later reads must not conceal an edit to a file already captured in this snapshot.
  for (const [path, captured] of identities) {
    const current = await lstat(join(root, path));
    if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1
      || ['dev', 'ino', 'size', 'mode', 'mtimeMs', 'ctimeMs'].some(key => current[key as keyof Stats] !== captured[key as keyof Stats])) {
      throw new ManagedSourceError('SOURCE_CHANGED_DURING_READ', `Source changed during packaging: ${path}. Retry after editing has stopped.`);
    }
  }
  await assertSourceProjectRoot(rootBinding);
  const bundleSha256 = digest(JSON.stringify([CLI_MANAGED_SOURCE_SCHEMA, templateCommitSha, configHash, files.map(file => [file.path, file.size, file.sha256, file.mode])]));
  return { bundle: { schemaVersion: CLI_MANAGED_SOURCE_SCHEMA, templateCommitSha, bundleSha256, configHash, files }, totalBytes };
}

/** Local evidence is recomputable from source bytes; it grants no GitHub or deployment authority. */
export async function writeCliManagedSourceReceipt(projectRoot: string, bundle: CliManagedSourceBundle): Promise<string> {
  const rootBinding = await bindSourceProjectRoot(resolve(projectRoot), 'SOURCE_RECEIPT_PATH_INVALID');
  const root = rootBinding.path;
  const directory = join(root, '.eai');
  await assertSourceProjectRoot(rootBinding, 'SOURCE_RECEIPT_PATH_INVALID');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await assertSourceProjectRoot(rootBinding, 'SOURCE_RECEIPT_PATH_INVALID');
  const directoryStatus = await lstat(directory);
  if (!directoryStatus.isDirectory() || directoryStatus.isSymbolicLink()) throw new ManagedSourceError('SOURCE_RECEIPT_PATH_INVALID', 'The local source receipt directory cannot be a symlink.');
  const target = join(root, CLI_MANAGED_SOURCE_RECEIPT_PATH);
  const existing = await lstat(target).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new ManagedSourceError('SOURCE_RECEIPT_PATH_INVALID', 'The local source receipt must be a regular file.');
  try {
    await assertSourceProjectRoot(rootBinding, 'SOURCE_RECEIPT_PATH_INVALID');
    await writePrivateFileNoFollow(target, `${JSON.stringify({
      schemaVersion: 'eai.cli_managed_source_local_receipt.v1',
      sourceMode: 'eai-cli-generated',
      bundleSchemaVersion: bundle.schemaVersion,
      templateCommitSha: bundle.templateCommitSha,
      bundleSha256: bundle.bundleSha256,
      configHash: bundle.configHash,
      totalBytes: bundle.files.reduce((total, file) => total + file.size, 0),
      files: bundle.files.map(({ path, size, sha256, mode }) => ({ path, size, sha256, mode })),
    }, null, 2)}\n`, rootBinding);
    await assertSourceProjectRoot(rootBinding, 'SOURCE_RECEIPT_PATH_INVALID');
  } catch (error) {
    if (error instanceof ManagedSourceError) throw error;
    throw new ManagedSourceError('SOURCE_RECEIPT_PATH_INVALID', `The local source receipt path changed before it could be written: ${error instanceof Error ? error.message : String(error)}`);
  }
  return target;
}

/** Invoke only after the platform verifies GitHub identity for the signed-in EAI actor. */
export async function chooseManagedDeploySource(options: { source?: string; repo?: string; format: string }, interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)): Promise<ManagedDeploySource> {
  if (options.source && !['eai-managed', 'customer-owned'].includes(options.source)) throw new ManagedSourceError('SOURCE_CHOICE_INVALID', 'Choose --source eai-managed or --source customer-owned.');
  if (options.source === 'eai-managed' && options.repo) throw new ManagedSourceError('SOURCE_CHOICE_CONFLICT', 'EAI selects the maintained repository; omit --repo when choosing --source eai-managed.');
  if (options.source) return options.source as ManagedDeploySource;
  if (!interactive || options.format === 'json') throw new ManagedSourceError('SOURCE_CHOICE_REQUIRED', 'Choose --source eai-managed for EAI to maintain the repository, or --source customer-owned for your GitHub repository.');
  const answer = await inquirer.prompt<{ source: ManagedDeploySource }>([{
    type: 'list', name: 'source', message: 'Who should maintain the app source?',
    choices: [
      { name: 'EAI-maintained GitHub repository — EAI publishes and deploys my app', value: 'eai-managed' },
      { name: 'My GitHub repository — I manage source access and changes', value: 'customer-owned' },
    ],
  }]);
  return answer.source;
}
