#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const DOCS_DIR = path.join(ROOT, ".tech-docs");
const STATIC_DIR = path.join(ROOT, "docs-site", "static");
const PKG = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf-8"),
);
const VERSION = PKG.version;
const STATIC_REGISTRY_SETUP =
  "npm config set @enterpriseai:registry https://eai-support.github.io/eai/registry/ --location=user";
const RECOMMENDED_INSTALL_CMD = "npm install -g eai-cli";
const CANONICAL_INSTALL_CMD = "npm install -g @enterpriseai/cli";
const STATIC_FALLBACK_INSTALL_CMD =
  "npm install -g @enterpriseai/cli --@enterpriseai:registry=https://eai-support.github.io/eai/registry/";
const DOC_ORDER = [
  "installer-setup.md",
  "start-here.md",
  "manual-and-managed-setup.md",
  "eai-cli.md",
  "eai-gofer.md",
  "eai-app-template.md",
  "examples/index.md",
  "examples/task-tracker.md",
  "examples/ai-chat.md",
  "app-template/service-patterns.md",
  "app-template/documents-and-files.md",
  "app-template/config-driven-ui.md",
  "configuration.md",
  "content-understanding.md",
  "error-guidance.md",
  "api-reference.md",
];
const HELP_COMMANDS = [
  { label: "eai types --help", args: ["dist/index.js", "types", "--help"] },
  { label: "eai types seed --help", args: ["dist/index.js", "types", "seed", "--help"] },
  { label: "eai types actions --help", args: ["dist/index.js", "types", "actions", "--help"] },
  { label: "eai resources action --help", args: ["dist/index.js", "resources", "action", "--help"] },
  { label: "eai resources update --help", args: ["dist/index.js", "resources", "update", "--help"] },
  { label: "eai workspace info --help", args: ["dist/index.js", "workspace", "info", "--help"] },
  { label: "eai app auth status --help", args: ["dist/index.js", "app", "auth", "status", "--help"] },
  { label: "eai content-understanding capabilities --help", args: ["dist/index.js", "content-understanding", "capabilities", "--help"] },
  { label: "eai kb upload --help", args: ["dist/index.js", "kb", "upload", "--help"] },
  { label: "eai content-understanding --help", args: ["dist/index.js", "content-understanding", "--help"] },
  { label: "eai docs configure-type --help", args: ["dist/index.js", "docs", "configure-type", "--help"] },
  { label: "eai docs job --help", args: ["dist/index.js", "docs", "job", "--help"] },
  { label: "eai docs get --help", args: ["dist/index.js", "docs", "get", "--help"] },
  { label: "eai --help", args: ["dist/index.js", "--help"] },
  { label: "eai init --help", args: ["dist/index.js", "init", "--help"] },
  { label: "eai update --help", args: ["dist/index.js", "update", "--help"] },
  { label: "eai doctor --help", args: ["dist/index.js", "doctor", "--help"] },
  { label: "eai deploy app --help", args: ["dist/index.js", "deploy", "app", "--help"] },
  { label: "eai deploy github connect --help", args: ["dist/index.js", "deploy", "github", "connect", "--help"] },
  { label: "eai app delete --help", args: ["dist/index.js", "app", "delete", "--help"] },
  { label: "eai deploy source validate --help", args: ["dist/index.js", "deploy", "source", "validate", "--help"] },
  { label: "eai errors --help", args: ["dist/index.js", "errors", "--help"] },
  { label: "eai support --help", args: ["dist/index.js", "support", "--help"] },
  {
    label: "eai errors explain --help",
    args: ["dist/index.js", "errors", "explain", "--help"],
  },
  {
    label: "eai agent guide --help",
    args: ["dist/index.js", "agent", "guide", "--help"],
  },
  { label: "eai gofer --help", args: ["dist/index.js", "gofer", "--help"] },
  {
    label: "eai gofer refresh --help",
    args: ["dist/index.js", "gofer", "refresh", "--help"],
  },
  {
    label: "eai template --help",
    args: ["dist/index.js", "template", "--help"],
  },
  {
    label: "eai template check --help",
    args: ["dist/index.js", "template", "check", "--help"],
  },
];
const OUTPUTS = [
  { path: path.join(STATIC_DIR, "llms.txt"), build: buildLlmsIndex },
  { path: path.join(STATIC_DIR, "llms-full.txt"), build: buildLlmsFull },
  { path: path.join(STATIC_DIR, "cli-help.txt"), build: buildCliHelp },
];

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!match) {
    return { frontmatter: {}, body: markdown.trim() };
  }

  const frontmatter = {};
  for (const line of match[1].split("\n")) {
    const separator = line.indexOf(":");
    if (separator === -1) {
      continue;
    }
    const key = line.slice(0, separator).trim();
    const value = line
      .slice(separator + 1)
      .trim()
      .replace(/^['"]|['"]$/g, "");
    frontmatter[key] = value;
  }

  return {
    frontmatter,
    body: markdown.slice(match[0].length).trim(),
  };
}

function readDoc(filename) {
  const absolutePath = path.join(DOCS_DIR, filename);
  const raw = fs.readFileSync(absolutePath, "utf-8");
  const { frontmatter, body } = parseFrontmatter(raw);
  const heading = body.match(/^#\s+(.+)$/m)?.[1];
  const slug = filename.replace(/\.md$/, "");
  return {
    filename,
    slug: slug === "examples/index" ? "examples" : slug,
    title: frontmatter.title || heading || filename.replace(/\.md$/, ""),
    body: body
      .replace(/^import Link from ['"]@docusaurus\/Link['"];?\r?\n/gm, "")
      .replace(/<Link to="([^"]+)">([^<]+)<\/Link>/g, "[$2]($1)"),
  };
}

function readAllDocs() {
  return DOC_ORDER.filter((filename) =>
    fs.existsSync(path.join(DOCS_DIR, filename)),
  ).map(readDoc);
}

function readHelpSnapshots() {
  return HELP_COMMANDS.map(({ label, args }) => ({
    label,
    output: execFileSync("node", args, {
      cwd: ROOT,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim(),
  }));
}

function buildCliHelp(context) {
  const sections = context.helpSnapshots
    .map(
      ({ label, output }) =>
        `${label}
${"=".repeat(label.length)}

${output}`,
    )
    .join("\n\n---\n\n");

  return `# EAI CLI Help Snapshot
Package source version: ${context.version}

Install / update the CLI:
${RECOMMENDED_INSTALL_CMD}

Canonical package:
${CANONICAL_INSTALL_CMD}

Static fallback:
${STATIC_FALLBACK_INSTALL_CMD}

Persistent static fallback setup:
${STATIC_REGISTRY_SETUP}
${CANONICAL_INSTALL_CMD}

${sections}
`;
}

function buildLlmsIndex(context) {
  const docsList = context.docs
    .map((doc) => `- [${doc.title}](/eai/docs/${doc.slug})`)
    .join("\n");

  return `# EAI CLI Documentation

> Source documentation surfaces for \`@enterpriseai/cli\` package source v${context.version}. This snapshot does not certify release-channel publication.

## Install

\`\`\`bash
${RECOMMENDED_INSTALL_CMD}
\`\`\`

Canonical package:

\`\`\`bash
${CANONICAL_INSTALL_CMD}
\`\`\`

Static registry fallback:

\`\`\`bash
${STATIC_FALLBACK_INSTALL_CMD}
\`\`\`

Persistent static fallback setup:

\`\`\`bash
${STATIC_REGISTRY_SETUP}
${CANONICAL_INSTALL_CMD}
\`\`\`

## Key Commands

- \`eai update\` updates the installed CLI package only.
- \`eai agent guide --format json\` explains how AI agents should discover commands and recover from known errors.
- \`eai doctor --check-updates\` reports CLI, Gofer, and template drift.
- \`eai gofer refresh --check\` previews safe Gofer-managed file updates in an existing repo.

## Documentation

${docsList}

## Help & AI Bundles

- [cli-help.txt](/eai/cli-help.txt): Current CLI help snapshots used for release validation
- [llms-full.txt](/eai/llms-full.txt): Full release-aligned documentation bundle for AI agents
- [error-guidance.json](/eai/error-guidance.json): Machine-readable error guidance for AI agents
- [Registry](/eai/registry/): Static EAI package registry fallback on GitHub Pages
`;
}

function buildLlmsFull(context) {
  const helpSections = context.helpSnapshots
    .map(
      ({ label, output }) =>
        `## ${label}

\`\`\`text
${output}
\`\`\``,
    )
    .join("\n\n");

  const docsSections = context.docs
    .map(
      (doc) =>
        `---

# ${doc.title}

${doc.body.trim()}`,
    )
    .join("\n\n");

  return `# EAI CLI — Full Documentation
> Source documentation bundle for \`@enterpriseai/cli\` package source v${context.version}. This snapshot does not certify release-channel publication.
> Generated from the public documentation set plus current CLI help output.

## Install

\`\`\`bash
${RECOMMENDED_INSTALL_CMD}
\`\`\`

Canonical package:

\`\`\`bash
${CANONICAL_INSTALL_CMD}
\`\`\`

Static registry fallback:

\`\`\`bash
${STATIC_FALLBACK_INSTALL_CMD}
\`\`\`

Persistent static fallback setup:

\`\`\`bash
${STATIC_REGISTRY_SETUP}
${CANONICAL_INSTALL_CMD}
\`\`\`

## Update & Refresh Model

- \`eai update\` reinstalls the latest CLI from npmjs, with the static registry as a fallback.
- \`eai gofer refresh\` updates Gofer-managed assets without blindly overwriting local work.
- \`eai template check\` previews app-template and UI drift without writing files.
- Template and UI drift are reported by \`eai doctor --check-updates\` and still require manual review.

# CLI Help

${helpSections}

${docsSections}
`;
}

function buildContext() {
  return {
    version: VERSION,
    docs: readAllDocs(),
    helpSnapshots: readHelpSnapshots(),
  };
}

function writeOutputs(context, checkOnly) {
  let hasDiff = false;

  for (const output of OUTPUTS) {
    const contents = `${output.build(context).trim()}\n`;
    const current = fs.existsSync(output.path)
      ? fs.readFileSync(output.path, "utf-8")
      : "";
    if (current !== contents) {
      hasDiff = true;
      if (!checkOnly) {
        fs.mkdirSync(path.dirname(output.path), { recursive: true });
        fs.writeFileSync(output.path, contents, "utf-8");
      }
    }
  }

  if (checkOnly && hasDiff) {
    console.error(
      "Release-facing docs are stale. Run node scripts/generate-release-docs.cjs",
    );
    process.exit(1);
  }
}

function main() {
  const checkOnly = process.argv.includes("--check");
  const context = buildContext();
  writeOutputs(context, checkOnly);

  if (checkOnly) {
    console.log("✓ Release-facing docs surfaces are up to date");
    return;
  }

  console.log("✓ Generated release-facing docs surfaces");
  for (const output of OUTPUTS) {
    console.log(`  - ${path.relative(ROOT, output.path)}`);
  }
}

main();
