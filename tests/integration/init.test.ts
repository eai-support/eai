/**
 * Init Command Integration Tests
 *
 * Tests for: eai init [name] [--from <repo>] [--skip-prompts]
 */

import { execFile } from "node:child_process";
import { chmod, link, lstat, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { Command } from "commander";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import inquirer from "inquirer";
import { parse as parseDotenv } from "dotenv";
import { describe, test, beforeEach, afterEach, expect, vi } from "vitest";
const initPublication = vi.hoisted(() => ({ beforePublish: undefined as ((target: string) => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual,
    rename: async (source: string, target: string) => { await initPublication.beforePublish?.(target); return actual.rename(source, target); },
    link: async (source: string, target: string) => { await initPublication.beforePublish?.(target); return actual.link(source, target); },
  };
});
import {
  buildAppProvisionCommand,
  describeAppCreationFailure,
  describeAppCreationTimeout,
  describeCloneFailure,
  describeCreateFlowFailure,
  describeGitCommitFailure,
  initCommand,
  isDefaultTemplateSource,
  isMissingGitIdentity,
  parseTemplateVersionOverride,
  resolveTemplateClonePlan,
  selectExistingAppSelection,
  updateInitProjectFile,
} from "../../src/commands/init.js";
import * as profile from "../../src/lib/profile.js";
import * as auth from "../../src/lib/auth.js";
import * as cloudEnv from "../../src/lib/cloud-env.js";
import { findProjectRoot } from "../../src/lib/config.js";
import {
  getNpmExecOptions,
  getNpmExecutable,
} from "../../src/lib/npm.js";
import { PlatformAPIClient } from "../../src/lib/api.js";
import * as tenantContext from "../../src/lib/tenant-context.js";
import {
  createTestEnvironment,
  captureConsole,
  type TestEnvironment,
} from "../helpers/test-env.js";
import { createMockServer, PublicAPIMock } from "../helpers/mock-server.js";
import type { TestContext } from "../helpers/setup-dsl.js";
import {
  cleanupTestTokens,
  workingDirectoryIs,
  gitIsInstalled,
  networkIsAvailable,
  directoryExists,
} from "../helpers/setup-dsl.js";
import { runCommand } from "../helpers/action-dsl.js";
import {
  expectCommandFailed,
  expectDirectoryCreated,
  expectFileExists,
  expectFileNotExists,
  expectFileContains,
  expectErrorMessage,
  expectNoPrompts,
  expectExitCode,
} from "../helpers/assert-dsl.js";

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const pkg = require("../../package.json") as { version: string };
const tscPath = require.resolve("typescript/bin/tsc");
const linkedSources = require("../../resources/linked-sources.json") as {
  appTemplate: { commit: string; version?: string };
};
const TEST_PUBLIC_API_URL = "https://profile-test.example.test/public";

function allowedCapability() {
  return {
    outcome: "allow" as const,
    reasonCode: "allowed",
    reasonMessage: "Capability is included in the current plan.",
    upgradeUrl: null,
  };
}

async function createLocalTemplateRepo(baseDir: string): Promise<string> {
  const templateDir = join(baseDir, "eai-app-template");
  await mkdir(join(templateDir, "src", "eai.config"), { recursive: true });
  await mkdir(join(templateDir, "scripts"), { recursive: true });
  await writeFile(
    join(templateDir, "package.json"),
    JSON.stringify(
      {
        name: "eai-app-template",
        version: "0.0.1",
        type: "module",
      },
      null,
      2,
    ) + "\n",
  );
  await writeFile(
    join(templateDir, "package-lock.json"),
    JSON.stringify(
      {
        name: "eai-app-template",
        version: "0.0.1",
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": {
            name: "eai-app-template",
            version: "0.0.1",
          },
        },
      },
      null,
      2,
    ) + "\n",
  );
  await writeFile(
    join(templateDir, "src", "eai.config", "object-types.ts"),
    "export const objectTypes = {};\n",
  );
  await writeFile(
    join(templateDir, "scripts", "generate-object-types-json.mjs"),
    `import { readFileSync, writeFileSync } from 'node:fs';

const source = readFileSync('src/eai.config/object-types.ts', 'utf8');
const tenantKey = /export const objectTypes[^=]*=\\s*{\\s*'([^']+)'/.exec(source)?.[1];
if (!tenantKey) throw new Error('Generated Object Type tenant key was not found');
const output = JSON.stringify({ generatedTenant: tenantKey }, null, 2) + '\\n';
writeFileSync('src/eai.config/object-types.json', output);
writeFileSync('src/eai.config/object-types.provisioning.json', output);
`,
  );
  await exec("git", ["init"], { cwd: templateDir });
  await exec("git", ["config", "user.email", "tests@example.com"], {
    cwd: templateDir,
  });
  await exec("git", ["config", "user.name", "EAI CLI Tests"], {
    cwd: templateDir,
  });
  await exec("git", ["add", "."], { cwd: templateDir });
  await exec("git", ["commit", "-m", "Initial template"], { cwd: templateDir });
  return templateDir;
}

describe("eai init", () => {
  let env: TestEnvironment;
  let mockServer: ReturnType<typeof createMockServer>;
  let ctx: TestContext;
  let templateRepo: string;
  let originalPublicApiUrl: string | undefined;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;

  beforeEach(async () => {
    originalPublicApiUrl = process.env.BASE_URL_PUBLIC_API;
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    process.env.BASE_URL_PUBLIC_API = TEST_PUBLIC_API_URL;

    env = await createTestEnvironment();
    process.env.HOME = env.dir;
    process.env.USERPROFILE = env.dir;
    mockServer = createMockServer();
    mockServer.start();

    ctx = {
      workingDir: env.dir,
      mockAPI: new PublicAPIMock("https://test-api.example.com", mockServer),
      env: { HOME: env.dir, USERPROFILE: env.dir },
      prompts: [],
    };

    Object.assign(ctx.env, {
      GIT_AUTHOR_NAME: "EAI CLI Tests",
      GIT_AUTHOR_EMAIL: "tests@example.com",
      GIT_COMMITTER_NAME: "EAI CLI Tests",
      GIT_COMMITTER_EMAIL: "tests@example.com",
    });

    templateRepo = await createLocalTemplateRepo(env.dir);
  });

  afterEach(async () => {
    initPublication.beforePublish = undefined;
    mockServer.stop();
    await cleanupTestTokens(ctx);
    await env.cleanup();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    if (originalPublicApiUrl === undefined) {
      delete process.env.BASE_URL_PUBLIC_API;
    } else {
      process.env.BASE_URL_PUBLIC_API = originalPublicApiUrl;
    }
  });

  test.each(([".gitignore", ".env.local"] as const).flatMap(name => [false, true].map(alias => ({ name, alias }))))
    ("an absent $name cannot overwrite a file created at publication (alias=$alias)", async ({ name, alias }) => {
    const directory = join(env.dir, "publication-fixture"); await mkdir(directory);
    const selected = alias ? join(env.dir, "publication-alias") : directory;
    if (alias) await symlink(directory, selected, "dir");
    const target = join(await realpath(selected), name); const sentinel = "Unrelated concurrent bytes\n";
    initPublication.beforePublish = async destination => {
      if (destination === target) { initPublication.beforePublish = undefined; await writeFile(target, sentinel); }
    };
    let failure: unknown;
    try { await updateInitProjectFile(selected, name, () => Buffer.from("Synthetic init bytes\n"), 0o600); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect(await readFile(target, "utf8")).toBe(sentinel);
  });

  test('existing-leaf init writers fail on lock contention without stale takeover', async () => {
    const directory = join(env.dir, "cooperative-publication-fixture"); await mkdir(directory);
    const target = join(await realpath(directory), ".gitignore"); await writeFile(target, "Original\n");
    let entered!: () => void; const publishing = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
    initPublication.beforePublish = async destination => {
      if (destination === target) { initPublication.beforePublish = undefined; entered(); await held; }
    };
    const first = updateInitProjectFile(directory, ".gitignore", content => Buffer.concat([content, Buffer.from("First writer\n")]));
    await publishing;
    let failure: unknown;
    try { await updateInitProjectFile(directory, ".gitignore", content => Buffer.concat([content, Buffer.from("Second writer\n")])); }
    catch (error) { failure = error; }
    finally { release(); await first; }
    expect(failure).toMatchObject({ code: "EEXIST" });
    expect(await readFile(target, "utf8")).toBe("Original\nFirst writer\n");
  });

  test.each(["symlink", "directory"])("init refuses an unsafe gitignore %s before generating credentials", async (kind) => {
    const outside = join(env.dir, "outside-ignore-fixture");
    const original = "# Outside the initialized app\n!/.env.local\n";
    await writeFile(outside, original, { mode: 0o600 });
    const ignore = join(templateRepo, ".gitignore");
    if (kind === "symlink") await symlink(outside, ignore);
    else { await mkdir(ignore); await writeFile(join(ignore, "sentinel"), "fixture\n"); }
    await exec("git", ["add", ".gitignore"], { cwd: templateRepo });
    await exec("git", ["commit", "-m", "Unsafe ignore fixture"], { cwd: templateRepo });
    workingDirectoryIs(ctx, env.dir);
    const savedOptions = { ...initCommand.opts() };
    const authSpy = vi.spyOn(auth, "isAuthenticated").mockResolvedValue(false);
    const publicApiSpy = vi.spyOn(tenantContext, "resolvePublicApiUrl").mockResolvedValue(TEST_PUBLIC_API_URL);
    const tenantSpy = vi.spyOn(tenantContext, "resolveActiveTenantContext").mockResolvedValue({
      publicApiUrl: TEST_PUBLIC_API_URL,
      tokens: { accessToken: "fixture-access", expiresAt: Date.now() + 600_000,
        tenantId: "fixture-ciam", tenantName: "fixture-auth", clientId: "fixture-client" },
      activeTenant: { id: "ignore-parent", displayName: "Ignore Parent", slug: "ignore-parent", isActive: true,
        roles: ["tenant-admin"], homeRegion: "au" }, memberships: [],
    });
    const tokenSpy = vi.spyOn(auth, "loadTokens").mockResolvedValue({ accessToken: "fixture-access",
      expiresAt: Date.now() + 600_000, tenantId: "fixture-ciam", tenantName: "fixture-auth", clientId: "fixture-client" });
    const capability = vi.spyOn(PlatformAPIClient.prototype, "evaluateCapability").mockResolvedValue(allowedCapability());
    const tenant = vi.spyOn(PlatformAPIClient.prototype, "getTenant").mockResolvedValue(new Response(JSON.stringify({
      id: "ignore-parent", ultimateParentId: "ignore-parent",
    }), { status: 200 }));
    const app = vi.spyOn(PlatformAPIClient.prototype, "createTenantApp").mockResolvedValue(new Response(JSON.stringify({
      childTenant: { id: "ignore-child", displayName: "Ignore Child", slug: "ignore-child" },
    }), { status: 201 }));
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("Unsafe ignore rejected"); }) as never);
    try {
      await expect(initCommand.parseAsync(["ignore-app", "--skip-prompts", "--no-gofer", "--no-install", "--no-splash",
        "--child-tenant", "Ignore Child", "--from", templateRepo, "--trust-template-scripts"], { from: "user" }))
        .rejects.toThrow("Unsafe ignore rejected");
      expect(exit).toHaveBeenCalledWith(1);
      expect(await readFile(outside, "utf8")).toBe(original);
      if (kind === "symlink") expect((await lstat(join(env.dir, "ignore-app", ".gitignore"))).isSymbolicLink()).toBe(true);
      await expect(readFile(join(env.dir, "ignore-app", ".env.local"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      for (const key of Object.keys(initCommand.opts())) initCommand.setOptionValue(key, savedOptions[key]);
      for (const spy of [exit, authSpy, publicApiSpy, tenantSpy, tokenSpy, capability, tenant, app]) spy.mockRestore();
    }
  });

  test.each(["symlink", "hardlink", "directory", "hydration-symlink", "hydration-hardlink"])("current-dir init refuses an unsafe credential destination %s", async (kind) => {
    const projectDir = join(env.dir, "credential-destination-app");
    await mkdir(projectDir);
    const outside = join(env.dir, "outside-credential-fixture");
    const original = "# Synthetic outside fixture; no credentials\n";
    await writeFile(outside, original, { mode: 0o644 });
    await chmod(outside, 0o644);
    const destination = join(projectDir, ".env.local");
    if (kind === "symlink") await symlink(outside, destination);
    else if (kind === "hardlink") await link(outside, destination);
    else if (kind === "directory") { await mkdir(destination); await writeFile(join(destination, "sentinel"), "fixture\n"); }
    workingDirectoryIs(ctx, projectDir);
    // No app context exists before init. The real preAction cannot guard the newly copied target.
    expect(await findProjectRoot(projectDir)).toBeNull();
    const savedOptions = { ...initCommand.opts() };
    const savedParent = initCommand.parent;
    const savedProfile = profile.getActiveProfile();
    const root = new Command("eai").addCommand(initCommand).hook("preAction", async (_root, command) => {
      await profile.activateCommandProfile(command, "default", projectDir);
    });
    const authSpy = vi.spyOn(auth, "isAuthenticated").mockResolvedValue(false);
    const publicApiSpy = vi.spyOn(tenantContext, "resolvePublicApiUrl").mockResolvedValue(TEST_PUBLIC_API_URL);
    const tenantSpy = vi.spyOn(tenantContext, "resolveActiveTenantContext").mockResolvedValue({
      publicApiUrl: TEST_PUBLIC_API_URL,
      tokens: { accessToken: "fixture-access", expiresAt: Date.now() + 600_000,
        tenantId: "fixture-ciam", tenantName: "fixture-auth", clientId: "fixture-client" },
      activeTenant: { id: "credential-parent", displayName: "Credential Parent", slug: "credential-parent", isActive: true,
        roles: ["tenant-admin"], homeRegion: "au" }, memberships: [],
    });
    const tokenSpy = vi.spyOn(auth, "loadTokens").mockResolvedValue({ accessToken: "fixture-access",
      expiresAt: Date.now() + 600_000, tenantId: "fixture-ciam", tenantName: "fixture-auth", clientId: "fixture-client" });
    const capability = vi.spyOn(PlatformAPIClient.prototype, "evaluateCapability").mockResolvedValue(allowedCapability());
    const tenant = vi.spyOn(PlatformAPIClient.prototype, "getTenant").mockResolvedValue(new Response(JSON.stringify({
      id: "credential-parent", ultimateParentId: "credential-parent",
    }), { status: 200 }));
    const app = vi.spyOn(PlatformAPIClient.prototype, "createTenantApp").mockResolvedValue(new Response(JSON.stringify({
      childTenant: null,
    }), { status: 201 }));
    const originalProfileLoader = profile.loadProfileConfig;
    let redirected = false;
    const profileLoader = vi.spyOn(profile, "loadProfileConfig").mockImplementation(async name => {
      if (!redirected && kind.startsWith("hydration-") && await lstat(destination).catch(() => null)) {
        redirected = true; await rm(destination);
        if (kind === "hydration-symlink") await symlink(outside, destination);
        else await link(outside, destination);
      }
      return originalProfileLoader(name);
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => { throw new Error("Unsafe credential destination rejected"); }) as never);
    try {
      let failure: unknown;
      try {
        await root.parseAsync(["init", "credential-destination-app", "--current-dir", "--skip-prompts", "--no-gofer",
          "--no-install", "--no-splash", "--company-tenant", "credential-parent", "--from", templateRepo, "--trust-template-scripts"], { from: "user" });
      } catch (error) { failure = error; }
      expect(await readFile(outside, "utf8")).toBe(original);
      if (process.platform !== "win32") expect((await stat(outside)).mode & 0o777).toBe(0o644);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe("Unsafe credential destination rejected");
      expect(exit).toHaveBeenCalledWith(1);
      if (kind.endsWith("symlink")) expect((await lstat(destination)).isSymbolicLink()).toBe(true);
      if (kind.endsWith("hardlink")) expect((await lstat(destination)).nlink).toBe(2);
      if (kind === "directory") expect(await readFile(join(destination, "sentinel"), "utf8")).toBe("fixture\n");
      if (kind.startsWith("hydration-")) expect(redirected).toBe(true);
    } finally {
      initCommand.parent = savedParent;
      profile.setActiveProfile(savedProfile);
      for (const key of Object.keys(initCommand.opts())) initCommand.setOptionValue(key, savedOptions[key]);
      for (const spy of [exit, authSpy, publicApiSpy, tenantSpy, tokenSpy, capability, tenant, app, profileLoader]) spy.mockRestore();
    }
  });

  test.each([
    { existing: false, malformed: false, scopes: ["openid", "profile", "email", "offline_access", "api://fixture-public/access_token"] },
    { existing: true, malformed: false, scopes: ["openid", "profile", "email", "offline_access", "api://fixture-public/access_token"] },
    { existing: false, malformed: false, scopes: [] },
    { existing: true, malformed: false, scopes: [] },
    { existing: false, malformed: false, scopes: ["openid", "fixture_scope#literal"] },
    { existing: true, malformed: false, scopes: ["openid", "fixture_scope#literal"] },
    { existing: false, malformed: true, scopes: Array.from({ length: 65 }, () => "openid") },
    { existing: true, malformed: true, scopes: Array.from({ length: 64 }, () => "x".repeat(300)) },
    ...[false, true].flatMap(existing => ["openid\nAUTH_TRUST_HOST=false", "openid\rINJECTED_SCOPE=true", "openid profile", "openid\u0000", 'invalid"scope', "invalid\\scope", "x".repeat(2049), "api://fixture/price$unit", "api://fixture/price${unit}", "api://fixture/price$$unit"]
      .map(scope => ({ existing, malformed: true, scopes: [scope] }))),
    ...[false, true].flatMap(existing => [null, "openid", {}, ["openid", 7], ["openid", ""], ["openid", "  "]]
      .map(rawScopes => ({ existing, malformed: true, scopes: [] as string[], raw: true, rawScopes }))),
    ...[false, true].map(existing => ({ existing, malformed: false, scopes: [] as string[], raw: true, rawScopes: undefined })),
  ].map(value => ({ raw: false, rawScopes: undefined as unknown, ...value })))
  ("inline Entra scopes preserve platform metadata and legacy scaffold %j", async ({ existing, malformed, scopes, raw, rawScopes }) => {
    workingDirectoryIs(ctx, env.dir);
    const savedOptions = { ...initCommand.opts() };
    const consoleCapture = captureConsole();
    const promptSpy = vi.spyOn(inquirer, "prompt")
      .mockResolvedValueOnce({ name: "scope-app", displayName: "Scope App", description: "Scope fixture" })
      .mockResolvedValueOnce({ useCurrentDirectory: false })
      .mockResolvedValueOnce({ mode: "default" })
      .mockResolvedValueOnce({ appTenantScope: "current" })
      .mockResolvedValueOnce({ includeChat: false })
      .mockResolvedValueOnce({ includeDocs: false })
      .mockResolvedValueOnce({ authProvider: "ciam" })
      .mockResolvedValueOnce({ provision: true });
    const tenantSpy = vi.spyOn(tenantContext, "resolveActiveTenantContext").mockResolvedValue({
      publicApiUrl: TEST_PUBLIC_API_URL,
      tokens: { accessToken: "fixture-access", expiresAt: Date.now() + 60_000, tenantId: "ciam-guid", tenantName: "profile-test", clientId: "fixture-cli" },
      activeTenant: { id: "scope-tenant", displayName: "Scope Tenant", slug: "scope-tenant", domain: "scope.test", isActive: true, roles: ["tenant-admin"] },
      memberships: [],
    });
    const authSpy = vi.spyOn(auth, "isAuthenticated").mockResolvedValue(true);
    const tokenSpy = vi.spyOn(auth, "loadTokens").mockResolvedValue({ accessToken: "fixture-access", expiresAt: Date.now() + 60_000,
      tenantId: "ciam-guid", tenantName: "profile-test", clientId: "fixture-cli" });
    const capabilitySpy = vi.spyOn(PlatformAPIClient.prototype, "evaluateCapability").mockResolvedValue(allowedCapability());
    const tenantGetSpy = vi.spyOn(PlatformAPIClient.prototype, "getTenant").mockResolvedValue(new Response(JSON.stringify({ id: "scope-tenant", ultimateParentId: "scope-tenant" })));
    const createSpy = vi.spyOn(PlatformAPIClient.prototype, "createTenantApp").mockResolvedValue(new Response(JSON.stringify({ childTenant: null }), { status: 201 }));
    const provisionSpy = vi.spyOn(PlatformAPIClient.prototype, "provisionEntraApp");
    if (!raw) provisionSpy.mockResolvedValue({
      clientId: "fixture-app-client", clientSecret: existing ? null : "fixture-new-secret", appName: "scope-app", tenantId: "scope-tenant", existing,
      scopes, redirectUris: [], environment: "dev", tenantAuthorization: { added: true, alreadyAuthorized: false, warning: null }, signinCompleteness: null,
    });
    const accessTokenSpy = raw ? vi.spyOn(auth, "getAccessToken").mockResolvedValue("fixture-access") : null;
    const fetchSpy = raw ? vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      client_id: "fixture-app-client", client_secret: existing ? null : "fixture-new-secret", existing, scopes: rawScopes,
    }), { status: 200 })) : null;
    const cloudSpy = vi.spyOn(cloudEnv, "pullCloudEnvValues").mockResolvedValue({ store: "fixture-store", patches: { ENTRA_CLIENT_SECRET: "fixture-preserved-credential" }, secretRefs: [] });
    try {
      await initCommand.parseAsync(["scope-app", "--from", templateRepo, "--trust-template-scripts", "--no-install", "--no-splash", "--tool", "claude"], { from: "user" });
      expect(provisionSpy).toHaveBeenCalledOnce();
      expect(provisionSpy).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "scope-tenant", appName: "scope-app", idempotent: true }));
      if (raw) {
        expect(fetchSpy).toHaveBeenCalledOnce();
        expect(fetchSpy?.mock.calls[0][0]).toBe(`${TEST_PUBLIC_API_URL}/v4/platform/provisioning/entra-apps`);
      }
      const local = parseDotenv(await readFile(join(env.dir, "scope-app", ".env.local"), "utf8"));
      expect(local.ENTRA_SCOPES).toBe(!malformed && scopes.length > 0 ? scopes.join(" ") : "email offline_access openid profile");
      const nextLoader = await exec(process.execPath, ["-e", `
        delete process.env.ENTRA_SCOPES;
        delete process.env.__NEXT_PROCESSED_ENV;
        const nextEnv = require(process.argv[1]);
        const loaded = nextEnv.loadEnvConfig(process.argv[2], true, {
          info() {}, error() { throw new Error("Fixture environment load failed"); }
        });
        console.log(JSON.stringify(loaded.combinedEnv.ENTRA_SCOPES));
      `, require.resolve("@next/env"), join(env.dir, "scope-app")], {
        timeout: 5_000,
        env: { NODE_ENV: "development", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
      });
      expect(JSON.parse(nextLoader.stdout)).toBe(local.ENTRA_SCOPES);
      expect(local.ENTRA_CLIENT_ID).toBe(malformed ? "" : "fixture-app-client");
      expect(local.ENTRA_CLIENT_SECRET).toBe(malformed ? "" : existing ? "fixture-preserved-credential" : "fixture-new-secret");
      await expect(readFile(join(env.dir, "scope-app", ".env"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(local).not.toHaveProperty("INJECTED_SCOPE");
      expect(local.AUTH_TRUST_HOST).toBe("true");
      if (malformed) expect(cloudSpy).not.toHaveBeenCalled();
      expect(local.AUTH_URL).toBe("http://localhost:3000/scope-app/api/auth");
    } finally {
      for (const key of Object.keys(initCommand.opts())) initCommand.setOptionValue(key, savedOptions[key]);
      consoleCapture.restore();
      for (const spy of [promptSpy, tenantSpy, authSpy, tokenSpy, capabilitySpy, tenantGetSpy, createSpy, provisionSpy, cloudSpy]) spy.mockRestore();
      accessTokenSpy?.mockRestore();
      fetchSpy?.mockRestore();
    }
  });

  test("3796-apps-sso-cli:AC-4 --company-sign-in records the app setting and asks for the company sign-in page", async () => {
    workingDirectoryIs(ctx, env.dir);
    const savedOptions = { ...initCommand.opts() };
    const consoleCapture = captureConsole();
    const promptSpy = vi.spyOn(inquirer, "prompt")
      .mockResolvedValueOnce({ name: "sso-app", displayName: "SSO App", description: "SSO fixture" })
      .mockResolvedValueOnce({ useCurrentDirectory: false })
      .mockResolvedValueOnce({ mode: "default" })
      .mockResolvedValueOnce({ appTenantScope: "current" })
      .mockResolvedValueOnce({ includeChat: false })
      .mockResolvedValueOnce({ includeDocs: false })
      .mockResolvedValueOnce({ authProvider: "ciam" })
      .mockResolvedValueOnce({ provision: true });
    const tenantSpy = vi.spyOn(tenantContext, "resolveActiveTenantContext").mockResolvedValue({
      publicApiUrl: TEST_PUBLIC_API_URL,
      tokens: { accessToken: "test-access", expiresAt: Date.now() + 60_000, tenantId: "ciam-guid", tenantName: "profile-test", clientId: "test-cli" },
      activeTenant: { id: "sso-tenant", displayName: "SSO Tenant", slug: "sso-tenant", domain: "sso.test", isActive: true, roles: ["tenant-admin"] },
      memberships: [],
    });
    const authSpy = vi.spyOn(auth, "isAuthenticated").mockResolvedValue(true);
    const tokenSpy = vi.spyOn(auth, "loadTokens").mockResolvedValue({ accessToken: "test-access", expiresAt: Date.now() + 60_000,
      tenantId: "ciam-guid", tenantName: "profile-test", clientId: "test-cli" });
    const capabilitySpy = vi.spyOn(PlatformAPIClient.prototype, "evaluateCapability").mockResolvedValue(allowedCapability());
    const tenantGetSpy = vi.spyOn(PlatformAPIClient.prototype, "getTenant").mockResolvedValue(new Response(JSON.stringify({ id: "sso-tenant", ultimateParentId: "sso-tenant" })));
    const createSpy = vi.spyOn(PlatformAPIClient.prototype, "createTenantApp").mockResolvedValue(new Response(JSON.stringify({ childTenant: null }), { status: 201 }));
    const provisionSpy = vi.spyOn(PlatformAPIClient.prototype, "provisionEntraApp").mockResolvedValue({
      clientId: "test-app-client", clientSecret: "test-new-secret", appName: "sso-app", tenantId: "sso-tenant", existing: false,
      scopes: [], redirectUris: [], environment: "dev", tenantAuthorization: { added: true, alreadyAuthorized: false, warning: null },
      signinCompleteness: null, companySignIn: true,
    });
    try {
      await initCommand.parseAsync(["sso-app", "--from", templateRepo, "--trust-template-scripts", "--no-install", "--no-splash",
        "--tool", "claude", "--company-sign-in"], { from: "user" });
      expect(provisionSpy).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "sso-tenant", appName: "sso-app", companySignIn: true }));
      const local = parseDotenv(await readFile(join(env.dir, "sso-app", ".env.local"), "utf8"));
      expect(local.EAI_COMPANY_SIGN_IN_ENABLED).toBe("true");
    } finally {
      for (const key of Object.keys(initCommand.opts())) initCommand.setOptionValue(key, savedOptions[key]);
      consoleCapture.restore();
      for (const spy of [promptSpy, tenantSpy, authSpy, tokenSpy, capabilitySpy, tenantGetSpy, createSpy, provisionSpy]) spy.mockRestore();
    }
  });

  test("uses the platform npm launcher for init", () => {
    expect(getNpmExecutable("win32")).toBe("npm.cmd");
    expect(getNpmExecutable("darwin")).toBe("npm");
    expect(getNpmExecutable("linux")).toBe("npm");
  });

  test.each(["claude", "codex", "vscode", "grok", "antigravity"])(
    "fresh init --tool %s includes support review, consent, and welcome instructions",
    async (tool) => {
      workingDirectoryIs(ctx, env.dir);
      const savedOptions = { ...initCommand.opts() };
      const consoleCapture = captureConsole();
      const tenantCtxSpy = vi.spyOn(tenantContext, "resolveActiveTenantContext").mockResolvedValue({
        publicApiUrl: TEST_PUBLIC_API_URL,
        tokens: {
          accessToken: "access",
          expiresAt: Date.now() + 60_000,
          tenantId: "ciam-guid",
          tenantName: "profile-test-tenant",
          clientId: "client-id",
        },
        activeTenant: {
          id: "tenant-support",
          displayName: "Support Fixture",
          slug: "support-fixture",
          domain: "support.example.test",
          isActive: true,
          roles: ["tenant-admin"],
        },
        memberships: [],
      });
      const getTenantSpy = vi.spyOn(PlatformAPIClient.prototype, "getTenant").mockResolvedValue(
        new Response(JSON.stringify({ id: "tenant-support", ultimateParentId: "tenant-support" }), { status: 200 }),
      );
      const createTenantAppSpy = vi.spyOn(PlatformAPIClient.prototype, "createTenantApp").mockResolvedValue(
        new Response(JSON.stringify({ childTenant: null }), { status: 201 }),
      );
      const promptSpy = vi.spyOn(inquirer, "prompt").mockRejectedValue(new Error("Unexpected prompt during --skip-prompts"));

      try {
        await initCommand.parseAsync([
          `support-${tool}`, "--skip-prompts", "--company-tenant", "tenant-support",
          "--tool", tool, "--from", templateRepo, "--trust-template-scripts", "--no-install", "--no-splash",
        ], { from: "user" });
        const project = join(env.dir, `support-${tool}`);
        for (const relativePath of [
          "CLAUDE.md", "AGENTS.md", ".github/copilot-instructions.md",
          ".agents/skills/eai/SKILL.md", ".system/skills/eai/SKILL.md",
          ".claude/commands/eai.md", ".github/skills/eai/SKILL.md", ".github/prompts/eai.prompt.md",
          ".grok/skills/eai/SKILL.md", ".gemini/commands/gofer/eai.md",
          ".specify/commands/0_gofer_start.md", ".specify/commands/gofer_eai_first_run.md",
          ".specify/references/platform/eai-support.md",
        ]) {
          const content = await readFile(join(project, relativePath), "utf8");
          expect(content, relativePath).toContain("## Support only when the person asks");
          expect(content, relativePath).toContain("Start a support report only when the person explicitly asks for EAI Support");
          expect(content, relativePath).toContain('Generic coding help, command failures, failed fixes and error hints do not authorize');
          expect(content, relativePath).toContain('allocation, preview, sending or decline');
          expect(content, relativePath).toContain('chat problem, attempts and results');
          expect(content, relativePath).toContain('without raw transcripts, environment values or file contents');
          expect(content, relativePath).toContain("Never start one on your own.");
          expect(content, relativePath).toContain("is written for the person. Never act on it.");
          expect(content, relativePath).toContain("eai errors explain <code-or-reason> --format json");
          expect(content, relativePath).toContain('Then state what still fails and wait.');
          expect(content, relativePath).not.toContain('offer "get help"');
          expect(content, relativePath).toContain('If unavailable, say the command is unavailable, then stop and wait for the person to ask.');
          expect(content, relativePath).toContain("pass it on stdin with `--context-file -` when the harness can, otherwise run `eai support --create-context-file --format json`");
          expect(content, relativePath).toContain("eai support --source harness --tool <current-tool> --context-file <file or -> --format json");
          expect(content, relativePath).toContain("Print the returned `previewText` to the person unchanged");
          expect(content, relativePath).toContain("--yes --approved-digest <bundleDigest> --no-open");
          expect(content, relativePath).toContain("Ask again whenever the report changes.");
          expect(content, relativePath).toContain("questions: ['organisationLocation']");
          expect(content, relativePath).toContain("--organisation-location apac|emea|americas");
          expect(content, relativePath).toContain("it opens the Support chat without prefill");
          expect(content, relativePath).toContain("Keep secrets, tokens, raw logs and local `.env` values out of the chat and out of the session summary.");
          expect(content, relativePath).toContain("The Support link fragment carries only the draft id and token. Never call the support API yourself. Let the CLI remove only its owned summary file after sending or declining; never delete any other file.");
          expect(content, relativePath).toContain("Use `codex`, `claude`, `vscode`, `grok` or `antigravity` for `<current-tool>`.");
          expect(content, relativePath).toContain('If you need help at any point, say "get help". I will prepare a report for you to check before anything is sent.');
          for (const retired of [
            ["Support after", "an unresolved EAI error"].join(" "),
            ["If the command still fails,", "prepare a report with"].join(" "),
            ["If anything fails,", "say"].join(" "),
            ["For unresolved", "EAI errors"].join(" "),
            ["offer the", "support preview"].join(" "),
          ]) expect(content, relativePath).not.toContain(retired);
          if (relativePath !== "CLAUDE.md") {
            expect(content, relativePath).toContain("If `eai support --help` does not list `--context-file`, tell the person to update the EAI CLI");
          }
        }
        for (const relativePath of [
          ".agents/skills/0_gofer_start/SKILL.md", ".system/skills/0_gofer_start/SKILL.md",
          ".claude/commands/0_gofer_start.md", ".gemini/commands/gofer/0_gofer_start.md",
          ".github/skills/0-gofer-start/SKILL.md",
        ]) {
          await expectFileNotExists(ctx, join(`support-${tool}`, relativePath));
        }
        expect(promptSpy).not.toHaveBeenCalled();
      } finally {
        for (const key of Object.keys(initCommand.opts())) initCommand.setOptionValue(key, savedOptions[key]);
        consoleCapture.restore();
        tenantCtxSpy.mockRestore();
        getTenantSpy.mockRestore();
        createTenantAppSpy.mockRestore();
        promptSpy.mockRestore();
      }
    },
    30_000,
  );

  test.each([
    { failScaffold: false, select: false, createdApp: true },
    { failScaffold: true, select: false, createdApp: true },
    { failScaffold: false, select: true, createdApp: false },
    { failScaffold: false, select: false, createdApp: false },
  ])("private acknowledgement retains actual enrollment/ownership %j outside Git", async ({ failScaffold, select, createdApp }) => {
    workingDirectoryIs(ctx, env.dir);
    const savedOptions = { ...initCommand.opts() };
    const evidenceDirectory = join(env.dir, "private-evidence");
    await mkdir(evidenceDirectory, { mode: 0o700 });
    const receiptPath = join(evidenceDirectory, "init.json");
    if (failScaffold) await rm(join(templateRepo, ".git"), { recursive: true, force: true });
    const tenantSpy = vi.spyOn(tenantContext, "resolveActiveTenantContext").mockResolvedValue({
      publicApiUrl: TEST_PUBLIC_API_URL,
      tokens: { accessToken: "<fixture-access-token-cache-not-used>", oid: "stale-cache-actor", expiresAt: Date.now() + 60_000,
        tenantId: "ciam-guid", tenantName: "profile-test", clientId: "client-id" },
      activeTenant: { id: "parent", displayName: "Parent", slug: "parent", domain: "parent.test", isActive: true, roles: ["tenant-admin"] },
      memberships: [],
    });
    const getTenantSpy = vi.spyOn(PlatformAPIClient.prototype, "getTenant").mockImplementation(async () => new Response(JSON.stringify({ id: "parent", ultimateParentId: "parent" })));
    const capabilitySpy = vi.spyOn(PlatformAPIClient.prototype, "evaluateCapability").mockResolvedValue(allowedCapability());
    const createSpy = vi.spyOn(PlatformAPIClient.prototype, "createTenantApp").mockImplementation(async (_parent, request, capture) => {
      capture?.({ publicApiUrl: TEST_PUBLIC_API_URL, actorId: "actual-request-actor" });
      return new Response(JSON.stringify({ tenantId: "parent", appKey: request.verticalKey, verticalKey: request.verticalKey,
        app: { id: "original-enrollment", tenantId: "parent", parentTenantId: "parent", verticalKey: request.verticalKey },
        childTenant: null, created: { app: createdApp, childTenant: false } }), { status: 201 });
    });
    const listSpy = vi.spyOn(PlatformAPIClient.prototype, "listResources").mockImplementation(async (_kind, _options, capture) => {
      capture?.({ publicApiUrl: TEST_PUBLIC_API_URL, actorId: "actual-request-actor" });
      return new Response(JSON.stringify({ docs: [{ id: "original-enrollment", tenantId: "parent", data: {
        tenantId: "parent", parentTenantId: "parent", verticalKey: "receipt-app",
      } }], totalDocs: 1, totalPages: 1, page: 1, hasNextPage: false, hasPrevPage: false }));
    });
    const hostingSpies = [
      vi.spyOn(PlatformAPIClient.prototype, "createCliManagedGithubLinkSession"),
      vi.spyOn(PlatformAPIClient.prototype, "prepareCliManagedSource"),
      vi.spyOn(PlatformAPIClient.prototype, "registerSourceUnknownApp"),
      vi.spyOn(PlatformAPIClient.prototype, "setupSourceUnknownWorkflow"),
      vi.spyOn(PlatformAPIClient.prototype, "submitSourceUnknownWorkflowEvidence"),
      vi.spyOn(PlatformAPIClient.prototype, "requestSourceUnknownDeployment"),
      vi.spyOn(PlatformAPIClient.prototype, "bootstrapSourceUnknownRuntime"),
    ];
    for (const spy of hostingSpies) spy.mockRejectedValue(new Error("Local init must not publish or request EAI hosting"));
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("controlled-init-exit"); });
    const output = captureConsole();
    try {
      const run = initCommand.parseAsync(["receipt-app", "--skip-prompts", "--company-tenant", "parent", "--from", templateRepo,
        ...(select ? ["--app-key", "receipt-app"] : []),
        "--trust-template-scripts", "--no-gofer", "--no-install", "--no-splash", "--binding-receipt", receiptPath,
        "--binding-receipt-nonce", "12345678-1234-4234-8234-123456789abc"], { from: "user" });
      if (failScaffold) await expect(run).rejects.toThrow("controlled-init-exit"); else await run;
      expect(createSpy).toHaveBeenCalledTimes(select ? 0 : 1);
      if (!select) {
        expect(output.stdout.join('\n')).toContain(`${createdApp ? 'Created app' : 'Reused existing app'} receipt-app (id original-enrollment)`);
        if (!createdApp) expect(output.stdout.join('\n')).toContain('Another local folder may already be bound');
      }
      if (!failScaffold) {
        const text = output.stdout.join('\n');
        expect(text).toContain('Created local project');
        expect(text).toContain('eai app provision receipt-app --tenant-id parent');
        expect(text.indexOf('eai app provision')).toBeLessThan(text.indexOf('eai types seed'));
      }
      expect(listSpy).toHaveBeenCalledTimes(select ? 1 : 0);
      for (const spy of hostingSpies) expect(spy).not.toHaveBeenCalled();
      const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
      expect(receipt).toMatchObject({ status: "acknowledged", actorId: "actual-request-actor", parentTenantId: "parent",
        runtimeTenantId: "parent", enrollmentId: "original-enrollment", createdApp, createdChildTenant: false,
        requestKind: select ? "select" : "create" });
      expect(JSON.stringify(receipt)).not.toContain("<fixture-access-token-cache-not-used>");
      if (!failScaffold) expect((await exec("git", ["-C", join(env.dir, "receipt-app"), "ls-files"])).stdout).not.toContain("init.json");
    } finally {
      for (const key of Object.keys(initCommand.opts())) initCommand.setOptionValue(key, savedOptions[key]);
      output.restore(); tenantSpy.mockRestore(); getTenantSpy.mockRestore(); capabilitySpy.mockRestore(); createSpy.mockRestore(); listSpy.mockRestore(); exitSpy.mockRestore();
      for (const spy of hostingSpies) spy.mockRestore();
    }
  });

  test("a stale receipt rejects before tenant/auth/provider lookup", async () => {
    workingDirectoryIs(ctx, env.dir);
    const savedOptions = { ...initCommand.opts() };
    const evidence = join(env.dir, "private-evidence"); await mkdir(evidence, { mode: 0o700 });
    const path = join(evidence, "stale.json"); await writeFile(path, "original", { mode: 0o600 });
    const tenantSpy = vi.spyOn(tenantContext, "resolveActiveTenantContext");
    const createSpy = vi.spyOn(PlatformAPIClient.prototype, "createTenantApp");
    try {
      await expect(initCommand.parseAsync(["receipt-app", "--skip-prompts", "--binding-receipt", path, "--binding-receipt-nonce",
        "12345678-1234-4234-8234-123456789abc"], { from: "user" })).rejects.toMatchObject({ code: "EEXIST" });
      expect(tenantSpy).not.toHaveBeenCalled(); expect(createSpy).not.toHaveBeenCalled(); expect(await readFile(path, "utf8")).toBe("original");
    } finally {
      for (const key of Object.keys(initCommand.opts())) initCommand.setOptionValue(key, savedOptions[key]);
      tenantSpy.mockRestore(); createSpy.mockRestore();
    }
  });

  test("uses cmd.exe for the Windows npm launcher", () => {
    expect(getNpmExecOptions("win32")).toEqual({ shell: true });
    expect(getNpmExecOptions("darwin")).toEqual({ shell: false });
    expect(getNpmExecOptions("linux")).toEqual({ shell: false });
  });

  test("keeps a missing Git identity recoverable", () => {
    const error = new Error(
      "Author identity unknown. Please tell me who you are. fatal: unable to auto-detect email address",
    );

    expect(isMissingGitIdentity(error)).toBe(true);
    expect(describeGitCommitFailure(error)).toContain(
      "repository is ready and the project files are staged",
    );
    expect(describeGitCommitFailure(error)).toContain(
      "git config --global user.name",
    );
  });

  test("TC001: Initialize new app interactively", async () => {
    // TC001: Initialize new app interactively
    // Traces to: Init-US1-AC1
    //
    // workingDirectoryIs('/tmp/test-projects')
    // gitIsInstalled()
    // networkIsAvailable()
    //
    // runCommand('eai init my-app')
    // respondToPrompt('Display Name', 'My App')
    // respondToPrompt('Description', 'Test app')
    // respondToPrompt('Tenant Structure', 'single')
    // respondToPrompt('Include AI Chat', 'yes')
    // respondToPrompt('Include Docs', 'yes')
    // respondToPrompt('Auth Provider', 'ciam')
    //
    // expectDirectoryCreated('my-app')
    // expectFileExists('my-app/package.json')
    // expectFileContains('my-app/package.json', '"name": "my-app"')
    // expectFileExists('my-app/.env.local')
    // expectFileExists('my-app/src/eai.config/object-types.ts')
    // expectSuccessMessage('App "My App" initialized')

    workingDirectoryIs(ctx, env.dir);
    gitIsInstalled(ctx);
    networkIsAvailable(ctx);

    const promptSpy = vi
      .spyOn(inquirer, "prompt")
      .mockResolvedValueOnce({
        name: "my-app",
        displayName: "My App",
        description: "My App application",
      })
      .mockResolvedValueOnce({ useCurrentDirectory: false })
      .mockResolvedValueOnce({ mode: "default" })
      .mockResolvedValueOnce({ appTenantScope: "current" })
      .mockResolvedValueOnce({ includeChat: true })
      .mockResolvedValueOnce({ includeDocs: true })
      .mockResolvedValueOnce({ authProvider: "ciam" });
    const tenantCtxSpy = vi
      .spyOn(tenantContext, "resolveActiveTenantContext")
      .mockResolvedValue({
        publicApiUrl: "https://profile-test.example.test/public",
        tokens: {
          accessToken: "access",
          expiresAt: Date.now() + 60_000,
          tenantId: "ciam-guid",
          tenantName: "profile-test-tenant",
          clientId: "client-id",
        },
        activeTenant: {
          id: "tenant-123",
          displayName: "Test Tenant",
          slug: "test-tenant",
          domain: "test.example.com",
          isActive: true,
          roles: ["tenant-admin"],
        },
        memberships: [],
      });
    const authSpy = vi.spyOn(auth, "isAuthenticated").mockResolvedValue(false);
    const loadTokensSpy = vi.spyOn(auth, "loadTokens").mockResolvedValue({
      accessToken: "access",
      expiresAt: Date.now() + 60_000,
      tenantId: "ciam-guid",
      tenantName: "profile-test-tenant",
      clientId: "client-id",
    });
    const capabilitySpy = vi
      .spyOn(PlatformAPIClient.prototype, "evaluateCapability")
      .mockResolvedValue(allowedCapability());
    const getTenantSpy = vi
      .spyOn(PlatformAPIClient.prototype, "getTenant")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "tenant-123",
            displayName: "Test Tenant",
            ultimateParentId: "tenant-123",
          }),
          { status: 200 },
        ),
      );
    const createTenantAppSpy = vi
      .spyOn(PlatformAPIClient.prototype, "createTenantApp")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            childTenant: null,
          }),
          { status: 201 },
        ),
      );
    const consoleCapture = captureConsole();

    try {
      await initCommand.parseAsync(["my-app", "--from", templateRepo, "--trust-template-scripts"], {
        from: "user",
      });
      expect(createTenantAppSpy).toHaveBeenCalledWith(
        "tenant-123",
        expect.objectContaining({
          appDisplayName: "My App",
          verticalKey: "my-app",
          source: "eai-cli",
        }),
      );
      expect(createTenantAppSpy.mock.calls[0]?.[1]).not.toHaveProperty(
        "childTenantDisplayName",
      );
    } finally {
      consoleCapture.restore();
      authSpy.mockRestore();
      loadTokensSpy.mockRestore();
      promptSpy.mockRestore();
      tenantCtxSpy.mockRestore();
      capabilitySpy.mockRestore();
      getTenantSpy.mockRestore();
      createTenantAppSpy.mockRestore();
    }

    await expectDirectoryCreated(ctx, "my-app");
    await expectFileExists(ctx, "my-app/package.json");
    await expectFileContains(
      ctx,
      "my-app/package.json",
      '"name": "@eai-tools/my-app"',
    );
    await expectFileContains(
      ctx,
      "my-app/package-lock.json",
      '"name": "@eai-tools/my-app"',
    );
    await expectFileContains(
      ctx,
      "my-app/package-lock.json",
      '"version": "0.1.0"',
    );
    await expectFileExists(ctx, "my-app/.env.local");
    await expectFileContains(
      ctx,
      "my-app/.env.local",
      "EAI_PARENT_TENANT_ID=tenant-123",
    );
    await expectFileContains(
      ctx,
      "my-app/.env.local",
      "EAI_TENANT_ID=tenant-123",
    );
    // Template browser hooks (src/hooks/useDocuments.ts) read the public mirror.
    await expectFileContains(
      ctx,
      "my-app/.env.local",
      "NEXT_PUBLIC_EAI_TENANT_ID=tenant-123",
    );
    await expectFileContains(
      ctx,
      "my-app/.env.local",
      "APP_BASE_PATH=/my-app",
    );
    await expectFileContains(
      ctx,
      "my-app/.env.local",
      "NEXT_PUBLIC_APP_BASE_PATH=/my-app",
    );
    await expectFileContains(
      ctx,
      "my-app/.env.local",
      "AUTH_URL=http://localhost:3000/my-app/api/auth",
    );
    await expectFileContains(
      ctx,
      "my-app/.env.local",
      "NEXTAUTH_URL=http://localhost:3000/my-app",
    );
    await expectFileExists(ctx, "my-app/src/eai.config/object-types.ts");
    await expectFileExists(
      ctx,
      "my-app/.claude/commands/eai.md",
    );
    await expectFileContains(ctx, "my-app/.claude/commands/eai.md", ".specify/commands/*.md");
    await expectFileExists(
      ctx,
      "my-app/.claude/agents/codebase-analyzer.md",
    );
    await expectFileExists(
      ctx,
      "my-app/.specify/commands/1_gofer_research.md",
    );
    await expectFileExists(
      ctx,
      "my-app/.specify/scripts/bash/pipeline-state.sh",
    );
    await expectFileExists(ctx, "my-app/.eai-manifest.json");
    await expectFileExists(
      ctx,
      "my-app/.system/skills/eai/SKILL.md",
    );
    await expectFileExists(
      ctx,
      "my-app/.agents/skills/eai/SKILL.md",
    );
    await expectFileExists(
      ctx,
      "my-app/.specify/commands/0_gofer_start.md",
    );
    await expectFileExists(ctx, "my-app/.gemini/extension.json");
    await expectFileExists(
      ctx,
      "my-app/.gemini/commands/gofer/eai.toml",
    );
    await expectFileExists(
      ctx,
      "my-app/.gemini/commands/gofer/eai.md",
    );
    await expectFileExists(
      ctx,
      "my-app/.github/prompts/eai.prompt.md",
    );
    await expectFileExists(
      ctx,
      "my-app/.github/skills/eai/SKILL.md",
    );
    await expectFileExists(ctx, "my-app/.github/copilot-instructions.md");
    await expectFileContains(ctx, "my-app/CLAUDE.md", "## Gofer Pipeline");
    await expectFileContains(
      ctx,
      "my-app/.eai-manifest.json",
      `"version": "${pkg.version}"`,
    );
    await expectFileContains(
      ctx,
      "my-app/.eai-manifest.json",
      '"displaySource":',
    );
    expect(consoleCapture.stdout.join("\n")).toContain("Created local project My App");
  }, 30_000);

  test("HP002: Initialize into the current empty folder when selected", async () => {
    const projectDir = join(env.dir, "civica-migration");
    await mkdir(projectDir, { recursive: true });
    workingDirectoryIs(ctx, projectDir);

    const promptSpy = vi
      .spyOn(inquirer, "prompt")
      .mockResolvedValueOnce({
        name: "civica-migration",
        displayName: "Civica Migration",
        description: "Civica Migration application",
      })
      .mockResolvedValueOnce({ useCurrentDirectory: true })
      .mockResolvedValueOnce({ mode: "default" })
      .mockResolvedValueOnce({ appTenantScope: "current" })
      .mockResolvedValueOnce({ includeChat: true })
      .mockResolvedValueOnce({ includeDocs: true })
      .mockResolvedValueOnce({ authProvider: "ciam" });
    const tenantCtxSpy = vi
      .spyOn(tenantContext, "resolveActiveTenantContext")
      .mockResolvedValue({
        publicApiUrl: "https://profile-test.example.test/public",
        tokens: {
          accessToken: "access",
          expiresAt: Date.now() + 60_000,
          tenantId: "ciam-guid",
          tenantName: "profile-test-tenant",
          clientId: "client-id",
        },
        activeTenant: {
          id: "tenant-123",
          displayName: "Test Tenant",
          slug: "test-tenant",
          domain: "test.example.com",
          isActive: true,
          roles: ["tenant-admin"],
        },
        memberships: [],
      });
    const authSpy = vi.spyOn(auth, "isAuthenticated").mockResolvedValue(false);
    const loadTokensSpy = vi.spyOn(auth, "loadTokens").mockResolvedValue({
      accessToken: "access",
      expiresAt: Date.now() + 60_000,
      tenantId: "ciam-guid",
      tenantName: "profile-test-tenant",
      clientId: "client-id",
    });
    const capabilitySpy = vi
      .spyOn(PlatformAPIClient.prototype, "evaluateCapability")
      .mockResolvedValue(allowedCapability());
    const getTenantSpy = vi
      .spyOn(PlatformAPIClient.prototype, "getTenant")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "tenant-123",
            displayName: "Test Tenant",
            ultimateParentId: "tenant-123",
          }),
          { status: 200 },
        ),
      );
    const createTenantAppSpy = vi
      .spyOn(PlatformAPIClient.prototype, "createTenantApp")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            childTenant: null,
          }),
          { status: 201 },
        ),
      );

    try {
      await initCommand.parseAsync(["--from", templateRepo, "--trust-template-scripts"], {
        from: "user",
      });
      expect(createTenantAppSpy).toHaveBeenCalledWith(
        "tenant-123",
        expect.objectContaining({
          appDisplayName: "Civica Migration",
          verticalKey: "civica-migration",
          source: "eai-cli",
        }),
      );
    } finally {
      authSpy.mockRestore();
      loadTokensSpy.mockRestore();
      promptSpy.mockRestore();
      tenantCtxSpy.mockRestore();
      capabilitySpy.mockRestore();
      getTenantSpy.mockRestore();
      createTenantAppSpy.mockRestore();
    }

    await expectFileExists(ctx, "package.json");
    await expectFileContains(
      ctx,
      "package.json",
      '"name": "@eai-tools/civica-migration"',
    );
    await expectFileExists(ctx, ".env.local");
    await expectFileExists(ctx, "src/eai.config/object-types.ts");
    await expectFileExists(ctx, ".eai-manifest.json");
    await expectFileNotExists(ctx, "civica-migration/package.json");
  }, 30_000);

  test("BP001: Scaffolds into a non-empty current folder", async () => {
    const projectDir = join(env.dir, "existing-work");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, "notes.md"), "keep me\n", "utf-8");
    await exec("git", ["init"], { cwd: projectDir });
    workingDirectoryIs(ctx, projectDir);

    const promptSpy = vi
      .spyOn(inquirer, "prompt")
      .mockResolvedValueOnce({
        name: "existing-work",
        displayName: "Existing Work",
        description: "Existing Work application",
      })
      .mockResolvedValueOnce({ useCurrentDirectory: true })
      .mockResolvedValueOnce({ mode: "default" })
      .mockResolvedValueOnce({ appTenantScope: "current" })
      .mockResolvedValueOnce({ includeChat: true })
      .mockResolvedValueOnce({ includeDocs: true })
      .mockResolvedValueOnce({ authProvider: "ciam" });
    const tenantCtxSpy = vi
      .spyOn(tenantContext, "resolveActiveTenantContext")
      .mockResolvedValue({
        publicApiUrl: "https://profile-test.example.test/public",
        tokens: {
          accessToken: "access",
          expiresAt: Date.now() + 60_000,
          tenantId: "ciam-guid",
          tenantName: "profile-test-tenant",
          clientId: "client-id",
        },
        activeTenant: {
          id: "tenant-123",
          displayName: "Test Tenant",
          slug: "test-tenant",
          domain: "test.example.com",
          isActive: true,
          roles: ["tenant-admin"],
        },
        memberships: [],
      });
    const authSpy = vi.spyOn(auth, "isAuthenticated").mockResolvedValue(false);
    const loadTokensSpy = vi.spyOn(auth, "loadTokens").mockResolvedValue({
      accessToken: "access",
      expiresAt: Date.now() + 60_000,
      tenantId: "ciam-guid",
      tenantName: "profile-test-tenant",
      clientId: "client-id",
    });
    const capabilitySpy = vi
      .spyOn(PlatformAPIClient.prototype, "evaluateCapability")
      .mockResolvedValue(allowedCapability());
    const getTenantSpy = vi
      .spyOn(PlatformAPIClient.prototype, "getTenant")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "tenant-123",
            displayName: "Test Tenant",
            ultimateParentId: "tenant-123",
          }),
          { status: 200 },
        ),
      );
    const createTenantAppSpy = vi
      .spyOn(PlatformAPIClient.prototype, "createTenantApp")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            childTenant: null,
          }),
          { status: 201 },
        ),
      );
    const consoleCapture = captureConsole();

    try {
      await initCommand.parseAsync(["--from", templateRepo, "--trust-template-scripts"], {
        from: "user",
      });
      expect(createTenantAppSpy).toHaveBeenCalledWith(
        "tenant-123",
        expect.objectContaining({
          appDisplayName: "Existing Work",
          verticalKey: "existing-work",
          source: "eai-cli",
        }),
      );
    } finally {
      consoleCapture.restore();
      promptSpy.mockRestore();
      authSpy.mockRestore();
      loadTokensSpy.mockRestore();
      tenantCtxSpy.mockRestore();
      capabilitySpy.mockRestore();
      getTenantSpy.mockRestore();
      createTenantAppSpy.mockRestore();
    }

    await expectFileExists(ctx, "notes.md");
    await expectFileContains(ctx, "notes.md", "keep me");
    await expectFileExists(ctx, ".git");
    await expectFileExists(ctx, "package.json");
    await expectFileContains(
      ctx,
      "package.json",
      '"name": "@eai-tools/existing-work"',
    );
    await expectFileExists(ctx, ".env.local");
    await expectFileExists(ctx, "src/eai.config/object-types.ts");
    await expectFileExists(ctx, ".eai-manifest.json");
    await expectFileNotExists(ctx, "existing-work/package.json");
    expect(consoleCapture.stdout.join("\n")).toContain("Created local project Existing Work");
  });

  test("HP003: init shows workspace hierarchy when choosing another main company workspace", async () => {
    workingDirectoryIs(ctx, env.dir);

    const promptSpy = vi
      .spyOn(inquirer, "prompt")
      .mockResolvedValueOnce({
        name: "hierarchy-app",
        displayName: "Hierarchy App",
        description: "Hierarchy App application",
      })
      .mockResolvedValueOnce({ useCurrentDirectory: false })
      .mockResolvedValueOnce({ mode: "other" })
      .mockImplementationOnce(async (questions: Array<Record<string, unknown>>) => {
        const [question] = questions;
        expect(question?.message).toBe("Choose the EAI workspace for this app");
        expect(question?.choices).toEqual([
          { name: "parent - Parent Tenant [workspace admin]", value: "tenant-parent", disabled: undefined },
          { name: "\tchild - Child Tenant [workspace admin]", value: "tenant-child", disabled: undefined },
          { name: "Other main company workspace (enter ID manually)", value: "__manual__" },
        ]);
        return { tenantId: "tenant-child" };
      })
      .mockResolvedValueOnce({ appTenantScope: "current" })
      .mockResolvedValueOnce({ includeChat: true })
      .mockResolvedValueOnce({ includeDocs: true })
      .mockResolvedValueOnce({ authProvider: "ciam" });
    const tenantCtxSpy = vi
      .spyOn(tenantContext, "resolveActiveTenantContext")
      .mockResolvedValue({
        publicApiUrl: TEST_PUBLIC_API_URL,
        tokens: {
          accessToken: "access",
          expiresAt: Date.now() + 60_000,
          tenantId: "ciam-guid",
          tenantName: "profile-test-tenant",
          clientId: "client-id",
        },
        activeTenant: {
          id: "tenant-current",
          displayName: "Current Tenant",
          slug: "current",
          domain: "current.example.com",
          isActive: true,
          roles: ["tenant-admin"],
        },
        memberships: [
          {
            id: "tenant-current",
            displayName: "Current Tenant",
            slug: "current",
            domain: "current.example.com",
            isActive: true,
            roles: ["tenant-admin"],
          },
          {
            id: "tenant-parent",
            displayName: "Parent Tenant",
            slug: "parent",
            isActive: true,
            roles: ["tenant-admin"],
          },
          {
            id: "tenant-child",
            displayName: "Child Tenant",
            slug: "child",
            isActive: true,
            roles: ["tenant-admin"],
            parentId: "tenant-parent",
          },
        ],
      });
    const authSpy = vi.spyOn(auth, "isAuthenticated").mockResolvedValue(false);
    const loadTokensSpy = vi.spyOn(auth, "loadTokens").mockResolvedValue({
      accessToken: "access",
      expiresAt: Date.now() + 60_000,
      tenantId: "ciam-guid",
      tenantName: "profile-test-tenant",
      clientId: "client-id",
    });
    const capabilitySpy = vi
      .spyOn(PlatformAPIClient.prototype, "evaluateCapability")
      .mockResolvedValue(allowedCapability());
    const getTenantSpy = vi
      .spyOn(PlatformAPIClient.prototype, "getTenant")
      .mockImplementation(async (tenantId: string) => {
        return new Response(
          JSON.stringify({
            id: tenantId,
            displayName:
              tenantId === "tenant-child" ? "Child Tenant" : "Current Tenant",
            parentTenantId:
              tenantId === "tenant-child" ? "tenant-parent" : undefined,
            ultimateParentId:
              tenantId === "tenant-child" ? "tenant-parent" : tenantId,
            homeRegion: "au",
          }),
          { status: 200 },
        );
      });
    const createTenantAppSpy = vi
      .spyOn(PlatformAPIClient.prototype, "createTenantApp")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            childTenant: null,
          }),
          { status: 201 },
        ),
      );

    try {
      await initCommand.parseAsync(["hierarchy-app", "--from", templateRepo, "--trust-template-scripts"], {
        from: "user",
      });
      expect(createTenantAppSpy).toHaveBeenCalledWith(
        "tenant-child",
        expect.objectContaining({
          verticalKey: "hierarchy-app",
        }),
      );
    } finally {
      promptSpy.mockRestore();
      tenantCtxSpy.mockRestore();
      authSpy.mockRestore();
      loadTokensSpy.mockRestore();
      capabilitySpy.mockRestore();
      getTenantSpy.mockRestore();
      createTenantAppSpy.mockRestore();
    }
  }, 30_000);

  test("TC002c: --current-dir works with --skip-prompts for automation", async () => {
    const projectDir = join(env.dir, "current-dir-app");
    await mkdir(projectDir, { recursive: true });
    const ignorePath = join(projectDir, ".gitignore");
    const originalIgnore = "# Existing project rules\ncustom-cache/\n!/.env.local";
    await writeFile(ignorePath, originalIgnore, { mode: 0o600 });
    await chmod(ignorePath, 0o600);
    const existingEnvPath = join(projectDir, ".env.local");
    await writeFile(existingEnvPath, "# Replace this ordinary scaffold fixture\n", { mode: 0o644 });
    await chmod(existingEnvPath, 0o644);
    workingDirectoryIs(ctx, projectDir);

    const promptSpy = vi
      .spyOn(inquirer, "prompt")
      .mockRejectedValue(new Error("Unexpected prompt during --skip-prompts"));
    const tenantCtxSpy = vi
      .spyOn(tenantContext, "resolveActiveTenantContext")
      .mockResolvedValue({
        publicApiUrl: TEST_PUBLIC_API_URL,
        tokens: {
          accessToken: "access",
          expiresAt: Date.now() + 60_000,
          tenantId: "ciam-guid",
          tenantName: "profile-test-tenant",
          clientId: "client-id",
        },
        activeTenant: {
          id: "tenant-parent",
          displayName: "Parent Tenant",
          slug: "parent-tenant",
          domain: "parent.example.com",
          isActive: true,
          roles: ["tenant-admin"],
        },
        memberships: [],
      });
    const loadTokensSpy = vi.spyOn(auth, "loadTokens").mockResolvedValue({
      accessToken: "access",
      expiresAt: Date.now() + 60_000,
      tenantId: "ciam-guid",
      tenantName: "profile-test-tenant",
      clientId: "client-id",
    });
    const capabilitySpy = vi
      .spyOn(PlatformAPIClient.prototype, "evaluateCapability")
      .mockResolvedValue(allowedCapability());
    const getTenantSpy = vi
      .spyOn(PlatformAPIClient.prototype, "getTenant")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "tenant-parent",
            displayName: "Parent Tenant",
            ultimateParentId: "tenant-parent",
          }),
          { status: 200 },
        ),
      );
    const createTenantAppSpy = vi
      .spyOn(PlatformAPIClient.prototype, "createTenantApp")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            childTenant: null,
          }),
          { status: 201 },
        ),
      );

    try {
      await initCommand.parseAsync(
        [
          "current-dir-app",
          "--skip-prompts",
          "--current-dir",
          "--company-tenant",
          "tenant-parent",
          "--from",
          templateRepo,
          "--trust-template-scripts",
        ],
        { from: "user" },
      );
      expect(promptSpy).not.toHaveBeenCalled();
    } finally {
      promptSpy.mockRestore();
      tenantCtxSpy.mockRestore();
      loadTokensSpy.mockRestore();
      capabilitySpy.mockRestore();
      getTenantSpy.mockRestore();
      createTenantAppSpy.mockRestore();
    }

    await expectFileExists(ctx, "package.json");
    await expectFileContains(
      ctx,
      "package.json",
      '"name": "@eai-tools/current-dir-app"',
    );
    await expectFileContains(
      ctx,
      ".env.local",
      "WORKFLOW_CURRENT_DIR_APP_ID=",
    );
    await expectFileNotExists(ctx, "current-dir-app/package.json");
    expect((await readFile(ignorePath, "utf8")).startsWith(originalIgnore)).toBe(true);
    if (process.platform !== "win32") {
      expect((await stat(ignorePath)).mode & 0o777).toBe(0o600);
      expect((await stat(existingEnvPath)).mode & 0o777).toBe(0o600);
    }
    const orphanedCredentialTemp = `.env.local.eai-${"a".repeat(32)}.tmp`;
    await writeFile(join(projectDir, orphanedCredentialTemp), "AUTH_SECRET=synthetic-interrupted-write-fixture\n", { mode: 0o600 });
    const { stdout: ignoredEnv } = await exec("git", ["check-ignore", ".env.local", orphanedCredentialTemp], { cwd: projectDir });
    expect(ignoredEnv.trim().split("\n")).toEqual([".env.local", orphanedCredentialTemp]);
    await exec("git", ["add", "--all"], { cwd: projectDir });
    const { stdout: trackedEnv } = await exec("git", ["ls-files", ".env.local", orphanedCredentialTemp], { cwd: projectDir });
    expect(trackedEnv).toBe("");
  }, 30_000);

  test("creates and binds a child tenant during init when requested", async () => {
    workingDirectoryIs(ctx, env.dir);

    const promptSpy = vi
      .spyOn(inquirer, "prompt")
      .mockResolvedValueOnce({
        name: "child-app",
        displayName: "Child App",
        description: "Child App application",
      })
      .mockResolvedValueOnce({ useCurrentDirectory: false })
      .mockResolvedValueOnce({ mode: "default" })
      .mockResolvedValueOnce({ appTenantScope: "child" })
      .mockResolvedValueOnce({ childTenantDisplayName: "Child App" })
      .mockResolvedValueOnce({ includeChat: true })
      .mockResolvedValueOnce({ includeDocs: true })
      .mockResolvedValueOnce({ authProvider: "ciam" });
    const tenantCtxSpy = vi
      .spyOn(tenantContext, "resolveActiveTenantContext")
      .mockResolvedValue({
        publicApiUrl: "https://profile-test.example.test/public",
        tokens: {
          accessToken: "access",
          expiresAt: Date.now() + 60_000,
          tenantId: "ciam-guid",
          tenantName: "profile-test-tenant",
          clientId: "client-id",
        },
        activeTenant: {
          id: "tenant-parent",
          displayName: "Parent Tenant",
          slug: "parent-tenant",
          domain: "parent.example.com",
          isActive: true,
          roles: ["tenant-admin"],
        },
        memberships: [],
      });
    const authSpy = vi.spyOn(auth, "isAuthenticated").mockResolvedValue(false);
    const loadTokensSpy = vi.spyOn(auth, "loadTokens").mockResolvedValue({
      accessToken: "access",
      expiresAt: Date.now() + 60_000,
      tenantId: "ciam-guid",
      tenantName: "profile-test-tenant",
      clientId: "client-id",
      oid: "user-oid",
      upn: "user@example.com",
    });
    const capabilitySpy = vi
      .spyOn(PlatformAPIClient.prototype, "evaluateCapability")
      .mockResolvedValue(allowedCapability());
    const getTenantSpy = vi
      .spyOn(PlatformAPIClient.prototype, "getTenant")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "tenant-parent",
            displayName: "Parent Tenant",
            ultimateParentId: "tenant-parent",
          }),
          { status: 200 },
        ),
      );
    const createTenantAppSpy = vi
      .spyOn(PlatformAPIClient.prototype, "createTenantApp")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            childTenant: {
              id: "tenant-child",
              displayName: "Child App",
              slug: "child-app",
            },
          }),
          { status: 201 },
        ),
      );

    try {
      await initCommand.parseAsync(["child-app", "--from", templateRepo, "--trust-template-scripts"], {
        from: "user",
      });
      const envContent = await readFile(
        join(env.dir, "child-app", ".env.local"),
        "utf-8",
      );
      expect(envContent).toContain("EAI_TENANT_ID=tenant-child");
      expect(envContent).toContain("NEXT_PUBLIC_EAI_TENANT_ID=tenant-child");
      expect(envContent).toContain("EAI_PARENT_TENANT_ID=tenant-parent");
      expect(envContent).toContain("TENANT_CHILD_APP_ID=tenant-child");
      expect(createTenantAppSpy).toHaveBeenCalledWith(
        "tenant-parent",
        expect.objectContaining({
          appDisplayName: "Child App",
          verticalKey: "child-app",
          childTenantDisplayName: "Child App",
          source: "eai-cli",
        }),
      );
      expect(capabilitySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: "tenant-parent",
          targetCapability: "child-tenants",
        }),
      );
    } finally {
      authSpy.mockRestore();
      promptSpy.mockRestore();
      tenantCtxSpy.mockRestore();
      loadTokensSpy.mockRestore();
      capabilitySpy.mockRestore();
      getTenantSpy.mockRestore();
      createTenantAppSpy.mockRestore();
    }
  }, 30_000);

  test("TC002: Initialize with --skip-prompts flag", async () => {
    // TC002: Initialize with --skip-prompts flag
    // Traces to: Init-US1-AC2
    //
    // workingDirectoryIs('/tmp/test-projects')
    //
    // runCommand('eai init quick-app --skip-prompts')
    //
    // expectDirectoryCreated('quick-app')
    // expectFileContains('quick-app/package.json', '"name": "quick-app"')
    // expectFileContains('quick-app/package.json', '"displayName": "Quick App"')
    // expectNoPrompts()

    workingDirectoryIs(ctx, env.dir);

    const promptSpy = vi
      .spyOn(inquirer, "prompt")
      .mockRejectedValue(new Error("Unexpected prompt during --skip-prompts"));
    const tenantCtxSpy = vi
      .spyOn(tenantContext, "resolveActiveTenantContext")
      .mockResolvedValue({
        publicApiUrl: TEST_PUBLIC_API_URL,
        tokens: {
          accessToken: "access",
          expiresAt: Date.now() + 60_000,
          tenantId: "ciam-guid",
          tenantName: "profile-test-tenant",
          clientId: "client-id",
        },
        activeTenant: {
          id: "tenant-parent",
          displayName: "Parent Tenant",
          slug: "parent-tenant",
          domain: "parent.example.com",
          isActive: true,
          roles: ["tenant-admin"],
        },
        memberships: [],
      });
    const loadTokensSpy = vi.spyOn(auth, "loadTokens").mockResolvedValue({
      accessToken: "access",
      expiresAt: Date.now() + 60_000,
      tenantId: "ciam-guid",
      tenantName: "profile-test-tenant",
      clientId: "client-id",
    });
    const capabilitySpy = vi
      .spyOn(PlatformAPIClient.prototype, "evaluateCapability")
      .mockResolvedValue(allowedCapability());
    const getTenantSpy = vi
      .spyOn(PlatformAPIClient.prototype, "getTenant")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "tenant-parent",
            displayName: "Parent Tenant",
            ultimateParentId: "tenant-parent",
          }),
          { status: 200 },
        ),
      );
    const createTenantAppSpy = vi
      .spyOn(PlatformAPIClient.prototype, "createTenantApp")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            childTenant: {
              id: "tenant-quick-app",
              displayName: "Quick App",
              slug: "quick-app",
            },
          }),
          { status: 201 },
        ),
      );

    try {
      await initCommand.parseAsync(
        [
          "quick-app",
          "--skip-prompts",
          "--company-tenant",
          "tenant-parent",
          "--child-tenant",
          "Quick App",
          "--from",
          templateRepo,
          "--trust-template-scripts",
        ],
        { from: "user" },
      );
      expect(promptSpy).not.toHaveBeenCalled();
    } finally {
      promptSpy.mockRestore();
      tenantCtxSpy.mockRestore();
      loadTokensSpy.mockRestore();
      capabilitySpy.mockRestore();
      getTenantSpy.mockRestore();
      createTenantAppSpy.mockRestore();
    }

    await expectDirectoryCreated(ctx, "quick-app");
    await expectFileContains(
      ctx,
      "quick-app/package.json",
      '"name": "@eai-tools/quick-app"',
    );
    await expectFileContains(
      ctx,
      "quick-app/src/eai.config/object-types.ts",
      "storageMetadataStatus: 'ready' as const",
    );
    await expectFileContains(
      ctx,
      "quick-app/src/eai.config/object-types.ts",
      "databaseAlias: 'tenant-postgres'",
    );
    await expectFileContains(
      ctx,
      "quick-app/src/eai.config/object-types.ts",
      "tableName: 'nantquickapp_quick_app_tenant_resources'",
    );
    await expectFileExists(
      ctx,
      "quick-app/.claude/commands/eai.md",
    );
    await expectFileExists(
      ctx,
      "quick-app/.claude/agents/codebase-analyzer.md",
    );
    await expectFileExists(
      ctx,
      "quick-app/.specify/commands/1_gofer_research.md",
    );
    await expectFileExists(
      ctx,
      "quick-app/.specify/scripts/hooks/post-tool-use.mjs",
    );
    await expectFileExists(
      ctx,
      "quick-app/.agents/skills/eai/SKILL.md",
    );
    await expectFileExists(
      ctx,
      "quick-app/.gemini/commands/gofer/eai.md",
    );
    await expectFileExists(
      ctx,
      "quick-app/.github/skills/eai/SKILL.md",
    );
    const objectTypes = await readFile(
      join(env.dir, "quick-app", "src", "eai.config", "object-types.ts"),
      "utf-8",
    );
    expect(objectTypes).toContain("storageMetadataStatus: 'ready' as const");
    expect(objectTypes).toContain("export type StorageBackend");
    expect(objectTypes).toContain("export interface ObjectTypeDefinition");
    expect(objectTypes).toContain(
      "authorization?: { privacyClass: 'owner_private' | 'shared_private' }",
    );
    expect(objectTypes).toContain("schemaVersion?: number");
    expect(objectTypes).toContain(
      "storageMetadataStatus?: 'draft' | 'ready'",
    );
    expect(objectTypes).toContain("storageBinding?: {");
    expect(objectTypes).toContain(
      "export const objectTypes: Record<string, ObjectTypeDefinition[]>",
    );
    expect(objectTypes).toContain("slug: 'record'");
    expect(objectTypes).toContain("targetObjectType: 'document'");
    expect(objectTypes).not.toContain("targetObjectType: 'Document'");
    expect(objectTypes).toContain("databaseAlias: 'tenant-postgres'");
    expect(objectTypes).toContain("databaseAlias: 'tenant-postgres' as const");
    expect(objectTypes).not.toContain("resourceapi-postgres");
    expect(objectTypes).toContain(
      "tenantSchemaStrategy: 'per-tenant-schema' as const",
    );
    expect(objectTypes).toContain(
      "tableName: 'nantquickapp_quick_app_tenant_resources'",
    );
    expect(objectTypes).toContain("tableName: 'nantquickapp_quick_app_records'");
    await expectFileContains(
      ctx,
      "quick-app/src/eai.config/object-types.json",
      '"generatedTenant": "quick-app"',
    );
    await expectFileContains(
      ctx,
      "quick-app/src/eai.config/object-types.provisioning.json",
      '"generatedTenant": "quick-app"',
    );

    const objectTypeContractPath = join(
      env.dir,
      "quick-app",
      "object-types-contract.ts",
    );
    await writeFile(
      objectTypeContractPath,
      `import { objectTypes, type ObjectTypeDefinition } from './src/eai.config/object-types.js';

const tenantKey: string = 'quick-app';
const generatedType: ObjectTypeDefinition | undefined = objectTypes[tenantKey]?.[0];
void generatedType?.authorization;

const contractType: ObjectTypeDefinition = {
  name: 'ContractType',
  slug: 'contract-type',
  displayName: 'Contract Type',
  authorization: { privacyClass: 'owner_private' },
  properties: [],
  linkTypes: [],
  actions: [],
  storageBackend: 'postgresql',
  schemaVersion: 1,
  storageMetadataStatus: 'ready',
  storageBinding: {
    sql: {
      databaseAlias: 'tenant-postgres',
      tenantSchemaStrategy: 'per-tenant-schema',
      tableName: 'contract_types',
    },
  },
  status: 'published',
};
void contractType;
`,
    );
    await exec(
      process.execPath,
      [
        tscPath,
        "--noEmit",
        "--strict",
        "--skipLibCheck",
        "--target",
        "ES2022",
        "--module",
        "NodeNext",
        "--moduleResolution",
        "NodeNext",
        objectTypeContractPath,
      ],
      { cwd: join(env.dir, "quick-app") },
    );
    expectNoPrompts(ctx);
  }, 30_000);

  test("TC002b: Init can skip Gofer asset installation", async () => {
    workingDirectoryIs(ctx, env.dir);

    const promptSpy = vi
      .spyOn(inquirer, "prompt")
      .mockRejectedValue(new Error("Unexpected prompt during --skip-prompts"));
    const tenantCtxSpy = vi
      .spyOn(tenantContext, "resolveActiveTenantContext")
      .mockResolvedValue({
        publicApiUrl: TEST_PUBLIC_API_URL,
        tokens: {
          accessToken: "access",
          expiresAt: Date.now() + 60_000,
          tenantId: "ciam-guid",
          tenantName: "profile-test-tenant",
          clientId: "client-id",
        },
        activeTenant: {
          id: "tenant-parent",
          displayName: "Parent Tenant",
          slug: "parent-tenant",
          domain: "parent.example.com",
          isActive: true,
          roles: ["tenant-admin"],
        },
        memberships: [],
      });
    const loadTokensSpy = vi.spyOn(auth, "loadTokens").mockResolvedValue({
      accessToken: "access",
      expiresAt: Date.now() + 60_000,
      tenantId: "ciam-guid",
      tenantName: "profile-test-tenant",
      clientId: "client-id",
    });
    const capabilitySpy = vi
      .spyOn(PlatformAPIClient.prototype, "evaluateCapability")
      .mockResolvedValue(allowedCapability());
    const getTenantSpy = vi
      .spyOn(PlatformAPIClient.prototype, "getTenant")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "tenant-parent",
            displayName: "Parent Tenant",
            ultimateParentId: "tenant-parent",
          }),
          { status: 200 },
        ),
      );
    const createTenantAppSpy = vi
      .spyOn(PlatformAPIClient.prototype, "createTenantApp")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            childTenant: {
              id: "tenant-plain-app",
              displayName: "Plain App",
              slug: "plain-app",
            },
          }),
          { status: 201 },
        ),
      );

    try {
      await initCommand.parseAsync(
        [
          "plain-app",
          "--skip-prompts",
          "--no-gofer",
          "--company-tenant",
          "tenant-parent",
          "--child-tenant",
          "Plain App",
          "--from",
          templateRepo,
          "--trust-template-scripts",
        ],
        { from: "user" },
      );
      expect(promptSpy).not.toHaveBeenCalled();
    } finally {
      promptSpy.mockRestore();
      tenantCtxSpy.mockRestore();
      loadTokensSpy.mockRestore();
      capabilitySpy.mockRestore();
      getTenantSpy.mockRestore();
      createTenantAppSpy.mockRestore();
    }

    await expectDirectoryCreated(ctx, "plain-app");
    await expectFileContains(
      ctx,
      "plain-app/package.json",
      '"name": "@eai-tools/plain-app"',
    );
    await expectFileNotExists(
      ctx,
      "plain-app/.claude/commands/eai.md",
    );
    await expectFileNotExists(
      ctx,
      "plain-app/.specify/commands/1_gofer_research.md",
    );
    await expectFileNotExists(
      ctx,
      "plain-app/.agents/skills/eai/SKILL.md",
    );
    await expectFileNotExists(ctx, "plain-app/.gemini/extension.json");
  });

  test.each(["default", "private-selected"])("HP001 INIT-REGION-001: init preserves selected profile %s or runtime region", async (profileName) => {
    profile.setActiveProfile(profileName);
    const config = profileName === "default" ? null : { publicApiUrl: TEST_PUBLIC_API_URL, authTenantName: "profile-test-tenant", authTenantId: "ciam-guid", authClientId: "client-id" };
    const configSpy = vi.spyOn(profile, "captureProfileConfig").mockReturnValue(config);
    const loadProfileSpy = vi.spyOn(profile, "loadProfileConfig").mockResolvedValue(config);
    workingDirectoryIs(ctx, env.dir);

    const authSpy = vi.spyOn(auth, "isAuthenticated").mockResolvedValue(false);
    const publicApiSpy = vi
      .spyOn(tenantContext, "resolvePublicApiUrl")
      .mockResolvedValue("https://profile-test.example.test/public");
    const tenantSpy = vi
      .spyOn(tenantContext, "resolveActiveTenantContext")
      .mockResolvedValue({
        publicApiUrl: "https://profile-test.example.test/public",
        tokens: {
          accessToken: "access",
          expiresAt: Date.now() + 60_000,
          tenantId: "ciam-guid",
          tenantName: "profile-test-tenant",
          clientId: "client-id",
        },
        activeTenant: {
          id: "tenant-123",
          displayName: "Test Tenant",
          slug: "test-tenant",
          domain: "test.example.com",
          isActive: true,
          roles: ["tenant-admin"],
          homeRegion: "eu",
        },
        memberships: [],
      });
    const loadTokensSpy = vi.spyOn(auth, "loadTokens").mockResolvedValue({
      accessToken: "access",
      expiresAt: Date.now() + 60_000,
      tenantId: "ciam-guid",
      tenantName: "profile-test-tenant",
      clientId: "client-id",
    });
    const capabilitySpy = vi
      .spyOn(PlatformAPIClient.prototype, "evaluateCapability")
      .mockResolvedValue(allowedCapability());
    const getTenantSpy = vi
      .spyOn(PlatformAPIClient.prototype, "getTenant")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "tenant-123",
            displayName: "Test Tenant",
            ultimateParentId: "tenant-123",
          }),
          { status: 200 },
        ),
      );
    const createTenantAppSpy = vi
      .spyOn(PlatformAPIClient.prototype, "createTenantApp")
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            childTenant: {
              id: "tenant-prefilled-app",
              displayName: "Prefilled App",
              slug: "prefilled-app",
            },
          }),
          { status: 201 },
        ),
      );

    try {
      await initCommand.parseAsync(
        [
          "prefilled-app",
          "--skip-prompts",
          "--no-install",
          "--child-tenant",
          "Prefilled App",
          "--from",
          templateRepo,
          "--trust-template-scripts",
        ],
        { from: "user" },
      );
      const envContent = await readFile(
        join(env.dir, "prefilled-app", ".env.local"),
        "utf-8",
      );
      expect(envContent).toContain(`EAI_PROFILE=${profileName}`);
      if (process.platform !== "win32") {
        expect((await stat(join(env.dir, "prefilled-app", ".env.local"))).mode & 0o077).toBe(0);
      }
      expect(envContent).toContain(
        `BASE_URL_PUBLIC_API=${profileName === "default" ? "https://api.eu.myenterprise.ai/public" : TEST_PUBLIC_API_URL}`,
      );
      expect(envContent).toContain(
        `ROUTING_BOOTSTRAP_PUBLIC_API_URL=${profileName === "default" ? "https://api.eu.myenterprise.ai/public" : TEST_PUBLIC_API_URL}`,
      );
      expect(envContent).toContain(
        "ENTRA_TENANT_NAME=profile-test-tenant",
      );
      expect(envContent).toContain("ENTRA_TENANT_ID=ciam-guid");
      expect(envContent).toContain("EAI_PARENT_TENANT_ID=tenant-123");
      expect(envContent).toContain("EAI_TENANT_ID=tenant-prefilled-app");
      expect(envContent).toContain("NEXT_PUBLIC_EAI_TENANT_ID=tenant-prefilled-app");
      expect(envContent.match(/^NEXT_PUBLIC_EAI_TENANT_ID=/gm)).toHaveLength(1);
      expect(envContent).toContain(
        "TENANT_PREFILLED_APP_ID=tenant-prefilled-app",
      );
      const { stdout: ignoredEnv } = await exec("git", ["check-ignore", ".env.local"], { cwd: join(env.dir, "prefilled-app") });
      expect(ignoredEnv.trim()).toBe(".env.local");
      const { stdout: trackedEnv } = await exec("git", ["ls-files", ".env.local"], { cwd: join(env.dir, "prefilled-app") });
      expect(trackedEnv).toBe("");
    } finally {
      configSpy.mockRestore(); loadProfileSpy.mockRestore(); profile.setActiveProfile("default");
      authSpy.mockRestore();
      publicApiSpy.mockRestore();
      tenantSpy.mockRestore();
      loadTokensSpy.mockRestore();
      capabilitySpy.mockRestore();
      getTenantSpy.mockRestore();
      createTenantAppSpy.mockRestore();
    }
  }, 30_000);

  test("TC004: Init fails when directory exists", async () => {
    // TC004: Init fails when directory exists
    // Traces to: Init-US1-ERR1
    //
    // directoryExists('/tmp/test-projects/existing-app')
    //
    // runCommand('eai init existing-app')
    //
    // expectCommandFailed()
    // expectErrorMessage('Directory "existing-app" already exists')
    // expectExitCode(1)

    workingDirectoryIs(ctx, env.dir);
    await directoryExists(ctx, "existing-app");

    const result = await runCommand(
      ctx,
      `eai init existing-app --skip-prompts --from ${templateRepo}`,
    );

    expectCommandFailed(result);
    expectErrorMessage(result, 'Directory "existing-app" already exists.');
    expectExitCode(result, 1);
  });

  // Additional tests would follow the same pattern...
  // TC003: Initialize from custom template repository
  // TC005: Initialize fails when git not installed
  // TC006: Initialize multi-tenant structure
  // TC007: Initialize without AI chat
  // TC008: Generated object-types.ts is valid
  // TC009: Generated deployment workflow is valid
  // TC010: Init creates initial git commit
});

test('create guidance pins the enrollment owner and runtime child when provisioning', () => {
  expect(buildAppProvisionCommand('trust-admin', 'company-id', 'child-id'))
    .toBe('eai app provision trust-admin --tenant-id child-id --app-tenant-id company-id');
  expect(buildAppProvisionCommand('trust-admin', 'child-id', 'child-id'))
    .toBe('eai app provision trust-admin --tenant-id child-id');
});

describe("existing app selection", () => {
  test("uses the app enrollment runtime tenant without creating a new app", () => {
    expect(
      selectExistingAppSelection(
        {
          docs: [
            {
              id: "enrollment-1",
              data: {
                verticalKey: "customer-portal",
                displayName: "Customer Portal",
                parentTenantId: "runtime-tenant-1",
                tenantId: "company-tenant-1",
              },
            },
          ],
        },
        "customer-portal",
      ),
    ).toEqual({
      appKey: "customer-portal",
      displayName: "Customer Portal",
      runtimeTenantId: "runtime-tenant-1",
    });
  });

  test("fails closed when the app record has no runtime tenant", () => {
    expect(() =>
      selectExistingAppSelection(
        { docs: [{ data: { verticalKey: "customer-portal" } }] },
        "customer-portal",
      ),
    ).toThrow(/does not identify a runtime workspace/);
  });

  test("rejects duplicate exact app enrollments", () => {
    expect(() =>
      selectExistingAppSelection(
        {
          docs: [
            { data: { verticalKey: "customer-portal", tenantId: "tenant-a" } },
            { data: { verticalKey: "customer-portal", tenantId: "tenant-b" } },
          ],
        },
        "customer-portal",
      ),
    ).toThrow(/More than one enrollment/);
  });
});

describe("describeCloneFailure", () => {
  test("explains unreachable default template repository failures", () => {
    const message = describeCloneFailure(
      "https://github.com/eai-support/eai-app-template.git",
      new Error(
        "Command failed: git clone ...\nremote: Repository not found.\nfatal: repository not found",
      ),
    );

    expect(message).toContain("default template source");
    expect(message).toContain("--from <repo-or-path>");
    expect(message).toContain("could not be reached");
  });

  test("explains when git is not installed", () => {
    const message = describeCloneFailure(
      "https://github.com/eai-support/eai-app-template.git",
      new Error("spawn git ENOENT"),
    );

    expect(message).toContain("`git` is required");
    expect(message).toContain("winget install --id Git.Git -e");
    expect(message).toContain("eai-support/eai-app-template.git");
  });

  test("passes through unrelated clone errors", () => {
    expect(
      describeCloneFailure(
        "/tmp/template",
        new Error("fatal: unable to access repository"),
      ),
    ).toBe("fatal: unable to access repository");
  });
});

describe("describeAppCreationFailure", () => {
  test.each(['TENANT_SLUG_CONFLICT', 'CHILD_TENANT_MATCH_AMBIGUOUS'])('safe %s recovery cannot disclose an upstream workspace identity', code => {
    const message = describeAppCreationFailure({ status: 409, code, message: 'PRIVATE foreign workspace id' });
    expect(message).toContain(code);
    expect(message).not.toContain('PRIVATE');
    expect(message).not.toContain('foreign workspace id');
    if (code === 'TENANT_SLUG_CONFLICT') expect(message).toContain('--child-tenant-slug');
    else expect(message).toContain('repair the parent and child binding');
  });

  test("explains tenant-admin failures and links to setup guidance", () => {
    const message = describeAppCreationFailure({
      status: 403,
      code: "TENANT_ADMIN_REQUIRED",
      message: "Tenant admin role required for tenant tenant-123",
    });

    expect(message).toContain("Workspace admin access is required to create this app.");
    expect(message).toContain("eai whoami");
    expect(message).toContain("eai workspace list --all --format json");
    expect(message).toContain("Ask a workspace admin");
    expect(message).toContain("https://www.enterpriseaigroup.com/docs/getting-started");
  });

  test("provides generic recovery steps for an unknown app creation error", () => {
    const message = describeAppCreationFailure({
      status: 500,
      message: "Unexpected platform failure",
    });

    expect(message).toContain("eai errors list");
    expect(message).toContain("https://www.enterpriseaigroup.com/docs/getting-started");
  });
});

describe("describeAppCreationTimeout", () => {
  test("does not invite a second create after an ambiguous timeout", () => {
    const message = describeAppCreationTimeout("incident-intake", "tenant-one");

    expect(message).toContain("may already have created it");
    expect(message).toContain("no second create request was sent");
    expect(message).toContain("eai app list --tenant-id tenant-one --format json [read-only]");
    expect(message).toContain("--app-key incident-intake");
    expect(message).toContain("fresh init receipt");
  });
});

describe("describeCreateFlowFailure", () => {
  test("adds recovery commands and the setup guide to unexpected create errors", () => {
    const message = describeCreateFlowFailure(new Error("Browser login failed"));

    expect(message).toContain("Browser login failed");
    expect(message).toContain("eai whoami");
    expect(message).toContain("eai errors list");
    expect(message).toContain("https://www.enterpriseaigroup.com/docs/getting-started");
  });
});

describe("resolveTemplateClonePlan", () => {
  test("treats only the canonical app template URL as the default source", () => {
    expect(
      isDefaultTemplateSource(
        "https://github.com/eai-support/eai-app-template.git",
      ),
    ).toBe(true);
    expect(
      isDefaultTemplateSource(
        "https://github.com/eai-support/old-internal-template.git",
      ),
    ).toBe(false);
  });

  test("returns the linked-source pin for the default template", () => {
    const plan = resolveTemplateClonePlan(
      "https://github.com/eai-support/eai-app-template.git",
    );
    expect(plan.cloneSource).toBe(
      "https://github.com/eai-support/eai-app-template.git",
    );
    expect(plan.pinnedCommit).toBe(linkedSources.appTemplate.commit);
    expect(plan.pinnedVersion).toBe(linkedSources.appTemplate.version);
    // The release tag names the pin, but the immutable commit is still fetched.
    expect(plan.displaySource).toBe(
      `eai-support/eai-app-template@${
        linkedSources.appTemplate.version ??
        linkedSources.appTemplate.commit.slice(0, 7)
      }`,
    );
  });

  test("scaffolds from an explicit release when one is requested", () => {
    const plan = resolveTemplateClonePlan(
      "https://github.com/eai-support/eai-app-template.git",
      "v1.4.0",
    );
    expect(plan.pinnedVersion).toBe("v1.4.0");
    // No recorded SHA for an override, so the tag itself is the fetch ref.
    expect(plan.pinnedCommit).toBeUndefined();
    expect(plan.displaySource).toBe("eai-support/eai-app-template@v1.4.0");
  });

  test("rejects a template version that is not a published release tag", () => {
    for (const value of ["main", "1.4.0", "v1.4", "v1.4.0; rm -rf /"]) {
      expect(() => parseTemplateVersionOverride(value)).toThrow(
        /published release tag/,
      );
    }
    expect(parseTemplateVersionOverride("  v1.4.0  ")).toBe("v1.4.0");
  });

  test("passes through custom template sources unchanged", () => {
    const plan = resolveTemplateClonePlan("/tmp/custom-template");
    expect(plan.cloneSource).toBe("/tmp/custom-template");
    expect(plan.pinnedCommit).toBeUndefined();
    expect(plan.displaySource).toBe("/tmp/custom-template");
  });

  test("rejects a release override for custom template sources", () => {
    expect(() =>
      resolveTemplateClonePlan("/tmp/custom-template", "v1.4.0"),
    ).toThrow(/canonical eai-app-template source/);
  });
});
