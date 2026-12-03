# Plan 026: Delete the plugin's production-dead code, drop the lib0 dependency, tidy exports

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src plugin/package.json plugin/package-lock.json plugin/test`
> On any diff, compare the "Current state" list against the live code before proceeding (each deletion below was grep-verified at planning time, but re-verify each with the given command); on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW for the dead exports; LOW–MED for the lib0 swap (the 0.2.6 import path is heavily tested — run its full suite)
- **Depends on**: none
- **Category**: tech-debt
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

The plugin carries ~60-80 lines of production-unreachable code: four exported functions with zero callers, test-only helpers exported from production files, a duplicated error reporter, and a direct `lib0` dependency whose only import is a synchronous sha256 that the shared protocol package already provides (async). Deleting them shrinks the shipped artifact and, more usefully, shrinks the apparent API surface every future audit must rule out.

## Current state

Each item was grep-verified (definition-site only) at planning time — **re-run the grep before each deletion**:

1. Dead exports (zero callers in `plugin/src` and `plugin/test`):
   - `plugin/src/engine/client/rotation.ts:85-87` — `openWinner()` (wrapper over `openHeadList`).
   - `plugin/src/import/backup.ts:270` — `capturePrivate` (alias of `capture`; only `captureLegacy` is used, by `moveVault.ts`).
   - `plugin/src/import/move.ts:72-74` — `waitingFor()`.
   - `plugin/src/import/move.ts:224-231` — `releaseMove()` (its comment claims a dashboard entry point that does not exist; its body is re-implemented inline in `driveMove` at `move.ts:139`).
2. Test-only production exports:
   - `plugin/src/adapter/files.ts:185-198` — `notePort`/`attachmentPort`; only `plugin/test/adapter/files.test.ts` imports them.
   - `plugin/src/ui/recovery.ts:150-154` — `createRecoveryFlow`/`recoveryModal`; only `plugin/test/ui-small-recovery.test.ts` imports them.
3. Near-duplicate reporters in `plugin/src/app/main.ts`: `problem()` (`:941-947`) and `alert()` (`:960-965`) — same dedupe-into-`recentProblems`+`setStatus` tail; they differ only in Notice stickiness and dedupe key.
4. `lib0`: `plugin/src/import/noteHash.ts:1` — `import { digest } from "lib0/hash/sha256"` is the plugin's only lib0 import; all callers are already async (`import/backup.ts:43,133,136,138,145,147,156`; `import/moveVault.ts:14,187,210`; `import/note.ts`). `protocol/ownsync.ts:53` exports an async WebCrypto `sha256`. `lib0` remains a transitive dep of yjs, so the bundle keeps working either way; the direct pin buys only the sync digest.
5. Unnecessary `export` keywords (in-file-only symbols — unexport, do not delete): `adapter/typingCopy.ts:7,13` (`Offer`, `RecoveryVersion`); `engine/client/rotation.ts:13,81` (`RotationWire`, `lookup`); `import/backupFolder.ts:6` (`FolderPort`); `import/move.ts:27,36` (`MovePort`, `MoveJournal`); `import/moveVault.ts:30` (`moveEndpoint`); `import/note.ts` (`PlacementPlan`, `NoteAction`); `import/returnDevice.ts` (`ReturnPort`, `recoverCut`); `import/legacyBases.ts` (`GenesisRow`, `checkLocalPaths`, `conflictSuffix`); `import/legacyTypes.ts:2,66,98,117,127` (`DocId`, `RecordData`, `NoteRecord`, `NoteRequest`, `EditorMode`); `keys.ts:24,61,68` (`Identity`, `KeyOptions`, `newIdentity`); `merge/markdown.ts:1` (`Hunk`); `pairing.ts:41` (`createPairingLink`); `setup.ts:11` (`SetupHost`); `ui/flow.ts:4` (`ResultCode`); `ui/live.ts:10,11,17,65,635` (`LiveRev`, `LiveSession`, `CursorPresence`, `defaultLiveSession`, `LiveLettersHandle`); `ui/missing.ts:5` (`MissingHost`); `ui/resolve.ts:16` (`ResolveHost`); `ui/status.ts:31,41,46,64,72,81` (`OpenTarget`, `OldDeviceInfo`, `DeviceInfo`, `StatusCallbacks`, `WaitingRow`, `StatusSummary`); `ui/unsaved.ts:15` (`UnsavedHost`).
   **Caveat**: a type export used in a `import type` by a test is a legitimate export — grep each name across `plugin/test` too before unexporting; skip any that tests import (types used by tests may stay exported or move to the test).
6. `main.ts` `problem`/`alert` note: `alert`'s sticky-Notice contract comes from `keys.ts:62-63` (read it before merging).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass — the `test/import/` family is the lib0-swap net |
| No dangling refs | `grep -rn "<symbol>" plugin/src plugin/test` | only intended matches |

## Scope

**In scope**:
- The files named in Current state items 1-5, plus `plugin/package.json`/`package-lock.json` (lib0 removal), plus `plugin/test/adapter/` (new ports helper) and `plugin/test/ui-small-recovery.test.ts` (moved helpers).

**Out of scope**:
- `VaultKeys.remove()` and the `nextRecovery` machinery — **separate plan 027**; do not touch.
- The settings dual-renderer (a product decision; not in this plan).
- Anything under `plugin/src/import` beyond the named symbols — the 0.2.6 import cluster is constitutionally required and already well-factored.

## Git workflow

Branch `plan/026-plugin-dead-code`. Commit per group (dead exports / test-only moves / reporter merge / lib0 / export sweep); plain imperative subjects; never push.

## Steps

### Step 1: Delete the four dead exports

Re-grep each name; delete only on zero non-definition matches. Keep `driveMove`'s inline reclaim loop (`move.ts:139`) — it is the live copy.

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 2: Move test-only helpers into the test tree

- Create `plugin/test/adapter/ports.ts` containing `notePort`/`attachmentPort` (copy from `adapter/files.ts:185-198`); change `plugin/test/adapter/files.test.ts` imports to it; delete from `files.ts`.
- Move `createRecoveryFlow`/`recoveryModal` into `plugin/test/ui-small-recovery.test.ts` (or a small `plugin/test/ui-small-recovery-helpers.ts` if two test files use them — grep first); delete from `ui/recovery.ts`.

**Verify**: `cd plugin && npx tsc -noEmit && npm test` → pass (both suites still exercise the same production surfaces through the relocated helpers).

### Step 3: Merge the two reporters

Combine into one private method `report(line: string, sticky: boolean)` on the plugin class: dedupe into `recentProblems` (slice -20), `setStatus(this.status)`, and emit a `Notice` — sticky (duration 0) for the `alert` callers, transient for `problem`'s. Preserve the exact dedupe keys today's callers rely on (read both bodies first; `problem` dedupes by full line, `alert` by message). Keep both public method names as thin wrappers so call sites are unchanged.

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 4: Drop lib0

- Rewrite `plugin/src/import/noteHash.ts` to use the protocol's async sha256 (keep the module's exported name/signature otherwise identical, making it async): read its current export shape first (`noteHash`/`digest` used at the ~10 call sites listed in Current state).
- Await at every call site (all verified async at planning time; re-check each).
- Remove `"lib0"` from `plugin/package.json` dependencies; `npm install` to refresh the lock (lib0 stays in the tree transitively via yjs — that is expected and fine).

**Verify**: `cd plugin && npx tsc -noEmit && npm test` → all pass, especially `test/import/{opening,reader,writer,move-review}.test.ts`.

### Step 5: Unexport sweep

For each symbol in Current state item 5: grep `plugin/src` **and** `plugin/test`; if the only consumer is the defining file, drop `export`. If a test imports it, leave it exported and strike it from your report list.

**Verify**: `cd plugin && npx tsc -noEmit && npm test` → pass.

## Test plan

- No new tests; every existing suite must pass untouched. The import family (Step 4) is the one genuinely exercised change — its suite is comprehensive per the coverage audit.

## Done criteria

- [ ] All four dead exports gone (`grep -rn "openWinner\|capturePrivate\|waitingFor\|releaseMove" plugin/src` → no matches)
- [ ] `notePort`/`attachmentPort`/`createRecoveryFlow`/`recoveryModal` live only under `plugin/test/`
- [ ] `grep -n "lib0" plugin/package.json` → no matches
- [ ] `cd plugin && npx tsc -noEmit && npm test` pass
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated (include the struck-through export list for the record)

## STOP conditions

- Any "dead" symbol turns out to have a caller at your HEAD (the greps in each step are the gate — a match means STOP, not re-planning).
- The lib0 swap makes any import-path behavior observably different in tests (hash outputs are deterministic — any failure is a real bug in the swap; report rather than adapting fixtures).
- A test imports one of the sweep symbols in a way that requires keeping it exported — fine, keep it; not a STOP, just a strike-through.

## Maintenance notes

- After this lands, the module→test map in the tests-deps audit holds: `files.test.ts` now owns its ports; future port helpers belong in the test tree.
- The reporter merge must keep `alert`'s sticky contract (`keys.ts:62-63` documents it) — a reviewer should confirm the sticky Notice still never auto-hides.
