# Plan 008: Store the vault owner code in Obsidian's secret storage, not plaintext plugin storage

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/app/main.ts plugin/test/leave.test.ts plugin/test/settings.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

The owner code identifies this installation as the vault's creator to the Worker. It is persisted in Obsidian's per-vault **localStorage** — a plaintext store whose file-based persistence is exactly the channel the vault key is protected against (`docs/security.md:45`: secret storage "so it doesn't end up in iCloud, Dropbox or git"). The two sibling credentials already use secret storage correctly: the key ring (`main.ts:475-476`) and the signed leave proofs (`main.ts:773`). The exposure window is the setup period (create → first "synced"), but a backup or folder-sync made during that window carries a live Worker credential.

## Current state

All sites (grep `ownsync-owner-code` in `plugin/src/app/main.ts` to confirm at your HEAD):
- `main.ts:136-138` — the getter:
  ```ts
  get ownerCode(): string {
      return (this.app.loadLocalStorage("ownsync-owner-code") as string | null) ?? "";
  }
  ```
- `main.ts:871` — saved on setup: `this.app.saveLocalStorage("ownsync-owner-code", ownerCode || null);`
- `main.ts:529` — used once per `start()` on the engine hello: `this.settings.createdHere===vaultId && this.ownerCode?unhex(this.ownerCode):undefined` (inside `start()`, already async).
- `main.ts:925` — cleared when status first becomes `synced`: `this.app.saveLocalStorage('ownsync-owner-code',null);` (inside `setStatus`, a **sync** method — the replacement becomes fire-and-forget).
- `main.ts:751` — cleared on Leave: `this.app.saveLocalStorage('ownsync-owner-code',null);` (inside `leaveSession`, async).

The empty-string sentinel pattern for secretStorage already exists: `leaveSession` sets the ring to `''` and treats absence accordingly (`main.ts:747-748`). `secretStorage.getSecret/setSecret` are async.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |

## Scope

**In scope**:
- `plugin/src/app/main.ts` (the four sites above)
- `plugin/test/leave-obsidian.cjs` and `plugin/test/settings.test.ts` **only if** they stub `loadLocalStorage` for this key (grep first; extend the stub with async secretStorage equivalents)

**Out of scope**:
- `plugin/src/engine/client/connection.ts` (receives the value; unchanged).
- Any change to when the code is cleared (first-synced and Leave semantics stay).
- The `PENDING_LEAVES` secret-storage code (pattern to copy, not modify).

## Git workflow

Branch `plan/008-owner-code-storage`. Single commit; plain imperative subject; never push.

## Steps

### Step 1: Replace the sync getter with an async read at the point of use

- Delete the `get ownerCode()` property.
- In `start()` (`main.ts:529`), read it inline: `const ownerCode = (this.app.secretStorage.getSecret("ownsync-owner-code") ?? "")` awaited before the `VaultSession` construction; pass `ownerCode` (string) forward exactly as the getter's value was used. Keep the `createdHere===vaultId &&` guard unchanged.

### Step 2: Route writes and clears through secretStorage

- `main.ts:871`: `await this.app.secretStorage.setSecret("ownsync-owner-code", ownerCode || "");` (the method is async; the `|| null` semantics become `|| ""` — absent and empty read the same).
- `main.ts:925` (sync context): `void this.app.secretStorage.setSecret("ownsync-owner-code", "").catch(() => {});` — fire-and-forget, matching how `setStatus` treats best-effort side effects.
- `main.ts:751` (async context): `await this.app.secretStorage.setSecret("ownsync-owner-code", "");`

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0; `grep -n "ownsync-owner-code" plugin/src/app/main.ts` → every site uses `secretStorage`, none uses `loadLocalStorage`/`saveLocalStorage`.

### Step 3: Test stubs

Grep `plugin/test` for `ownsync-owner-code` and for `loadLocalStorage` stubs that cover it. Extend the plugin stub (likely `plugin/test/leave-obsidian.cjs` or the settings stub) with an async `secretStorage` (`getSecret`/`setSecret` backed by a plain object, `''` returned for absent). The existing leave/settings tests must still exercise the clear-on-leave path — adjust the assertion to await the async clear (the fire-and-forget in `setStatus` may need the test to flush a microtask; prefer making the leave path's `await` the assertion point).

**Verify**: `cd plugin && npm test` → all pass, including leave and settings suites.

## Test plan

- No new test file; extend the existing stub and keep `leave.test.ts` covering the clear-on-leave behavior (now async).
- The migration concern for existing installations: a user mid-setup at upgrade time would have the code in localStorage and not in secretStorage. Handle it in Step 2's clear/read sites: in `start()`, before the secretStorage read, do a one-time migration — if `loadLocalStorage("ownsync-owner-code")` returns non-null, `await this.app.secretStorage.setSecret(...)` with that value and `saveLocalStorage(...,null)`. One small block, then delete it never (it no-ops after the first run). Add this as Step 2b and note it in the commit message.

## Done criteria

- [ ] `cd plugin && npx tsc -noEmit` exits 0
- [ ] `cd plugin && npm test` passes
- [ ] `grep -n "ownsync-owner-code" plugin/src/app/main.ts` → no `loadLocalStorage`/`saveLocalStorage` outside the one-time migration block
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- `main.ts` at the cited lines has drifted (e.g. the getter was already replaced or has other callers — grep first and report any caller outside the four listed).
- Tests cannot express the async clear without rewriting the leave harness — report rather than rearchitecting the harness.

## Maintenance notes

- The one-time migration block in `start()` can be deleted after a few releases (when no installation can be mid-setup across the upgrade).
- Reviewer: confirm the hello still sends the owner code only while `createdHere === vaultId`, and that the clear-on-first-synced behavior is preserved (it bounds the credential's lifetime).
