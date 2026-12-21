# Windows: app sign-in setup can save its local credential

Issue: https://github.com/enterpriseaigroup/Issues2025/issues/3920

## Problem

On Windows, `eai provision entra --create-local-secret` always stops with "App credential recovery
requires an owner-only local file." after the app registration and sign-in wiring succeed, and
no credential is requested. Seen 21 Dec 2026 in EAI Setup 0.3.46 (CLI 3.20.23, Windows 11).

`privateFile()` in `src/lib/local-app-credential.ts` refuses any file with group or other mode
bits. Windows has no POSIX mode bits: Node reports every file as 0o666 (0o444 when read-only),
so the check on `.env.local` (and on the lock and journal the CLI itself creates) always fails.
The check arrived in eai 339 with the same rule in `src/lib/profile.ts`, which already skips the
mode bits on win32; this file did not.

## Change

On win32, `privateFile()` no longer judges POSIX mode bits. It still requires a regular file
that is not a link and has exactly one hard link, and the owner uid where the platform has one.
macOS and Linux keep the full owner-only check. This matches `profile.ts`, which guards the
CLI's sign-in tokens the same way.

Security trade-off: on Windows the files get the project folder's inherited ACL. Under the user
profile that is the user, SYSTEM and Administrators; a project outside the profile (for example
under C:\ or on a data drive) may be readable by other local accounts, so it has no owner-only
guarantee. The CLI cannot see ACLs through Node, so the old check never measured this; it only
refused.

## Config keys added

None.

## Acceptance criteria

- AC-1. With a Windows file status (mode 0o100666, uid 0, no `process.getuid`), setup issues the
  credential once and writes it to `.env.local`.
- AC-2. On POSIX the same 0o666 status is still refused with "owner-only" and no credential is
  requested.

## Out of scope

`init --binding-receipt` stays POSIX-only (EAI Setup uses it only in its E2E mode). Mode checks
in `ai-surfaces.ts` (`eai start`) are not on the Setup path.

## Verification

`npx vitest run tests/unit/local-app-credential.test.ts`, then `./gas ci eai-cli`.
