# Windows: EAI Setup recognises VS Code installed from the website

Issue: https://github.com/enterpriseaigroup/Issues2025/issues/3943

## Problem

On Windows, EAI Setup's last step (the AI hand-off) waits forever after the user installs VS Code
from code.visualstudio.com. Found in the EAI Setup 0.3.48 release check (x64 Setup on the
Windows 11 ARM64 test machine, 21 Dec 2026).

`eai start --check` accepted only one exact build: VS Code 1.136.1 for ARM64, installed for all
users under Program Files, with every file hash pinned and an administrator-only ACL on every
file, and the build had to match the CLI's own CPU. The website's default User Installer goes to
`%LOCALAPPDATA%\Programs\Microsoft VS Code`, a CLI running as x64 (every Intel or AMD PC, and
x64 Setup under emulation on ARM64) had no pinned build, and any newer release changed the
hashes, so a normal install was never reported as installed.

## Change

VS Code on Windows (user or system install, x64 or ARM64, any stable release) is recognised when:

- `Code.exe` has a valid Authenticode signature from Microsoft Corporation, product name
  "Visual Studio Code", an x64 or ARM64 build (an ARM64 PC runs both, and the CLI may run as
  x64 there), and no reparse point on its path;
- VS Code's own `bin\code.cmd` names the version folder its CLI runs from, and that folder's
  `product.json` is stable Visual Studio Code with a matching commit;
- the built-in GitHub Copilot Chat extension is present.

Just before launch EAI repeats these checks and requires the same `Code.exe` bytes, version,
commit and CLI script. Launch is unchanged: `Code.exe cli.js chat -m agent <prompt>`.

Security trade-off: Authenticode covers `Code.exe`, not VS Code's JavaScript. That code is
protected by the install folder's permissions, as for the other Windows Electron surfaces EAI
already accepts (Claude, GitHub Copilot app, Antigravity). A user install can be changed by
programs running as that user, who can already change the EAI CLI itself (also a per-user
install); a system install only by administrators. The old exact-hash catalog blocked that case
but recognised no install a customer actually has.

## Config keys added

None.

## Acceptance criteria

- AC-1. A Microsoft-signed user or system install of an unpinned stable VS Code (x64 build, or
  ARM64 build with an x64 CLI) is reported installed with the initial prompt, and a changed
  `Code.exe` is refused at launch.
- AC-2. An unsigned or non-Microsoft `Code.exe`, a `code.cmd` that points elsewhere, or no
  built-in Copilot is not reported installed.

## Out of scope

Other Windows apps keep requiring the CLI's own CPU. macOS and Linux detection are unchanged.
A new CLI release, then an EAI Setup release that bundles it, are separate work.

## Verification

`npx vitest run tests/unit/ai-surfaces.test.ts`, then `./gas ci eai-cli`. Not run on Windows.
