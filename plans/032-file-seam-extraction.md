# Plan 032: Split the two god files along their natural seams (pure moves, optional plan)

> **Executor instructions**: This plan is OPTIONAL — pure structural moves with zero intended behavior change. It should land LAST, after plans 026 and 027 removed the dead weight these files carried. Follow this plan step by step; every step's verification is the full test suite. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plans/README.md.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/app/main.ts plugin/src/engine/client/vault.ts plugin/test`
> On any diff, compare the "Current state" line counts against the live files before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P3 — structure, not reduction; zero net lines removed by design
- **Effort**: M
- **Risk**: LOW for the settings-tab move (self-contained class); MED for the vault.ts seams (the sealed engine — the risk is reviewability of the diff, not behavior)
- **Depends on**: plans 026 and 027 (dead code out first so the moves carry less); plan 011 if landed (touching the same vault.ts region)
- **Category**: tech-debt
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

`plugin/src/app/main.ts` (1204 lines at planning time) mixes four responsibilities: the plugin lifecycle, the leave/delete protocol (the riskiest code in the plugin — it deletes identities), the Worker-names reporting block, and an entire settings-tab class. `plugin/src/engine/client/vault.ts` (1019 lines) contains two self-contained subsystems (the snapshot protocol ~137 lines; the presence/live protocol ~150 lines). Pure moves make the two most-touched files reviewable modules without changing any behavior. The constitution's "no speculative abstractions" rule is honored: these are **moves along existing seams**, not new layers — each extracted module keeps exactly its current code and its current tests pass unchanged.

## Current state

- `main.ts` seams (line numbers at planning time — re-locate at your HEAD):
  - Settings tab: `OwnsyncSettingTab`, `OwnsyncSettingRow`, `isSettingVisible` at ~968-1204 (~236 lines) — a complete class, touching the plugin only through its public surface.
  - Leave/delete: `legacyLeave` (~489-500), `leaveSession` (~701-762), `pendingLeaves`/`savePendingLeaves`/`isCurrentInstallation`/`retryLeaveReports` (~764-805), `deleteCurrentVault` (~812-828), plus the `UNFINISHED_MOVE`/`OTHER_IDENTITY` consts (~40-41).
  - Names: `reportNames`/`refreshNames`/`deviceUpdateNeeded`/`offerUpdate` (~285-381) plus the `deviceNames`/`leftDevices`/`refusedDevices` state.
  - The prefix expression `this.identityName(vaultId)+':'+hex(keys.me.id)` is rebuilt three times (~513, 668, 709).
- `vault.ts` seams:
  - Snapshots: `snapshotRows`/`snapshot`/`snapshots`/`readSnapshots`/`snapshotPut`/`finishSnapshot`/`snapshotDelete` (~771-907) + the `SnapshotRequest` type (~1019) — touches the rest of `VaultClient` only through `query`, `serialize`, `db`, `codec`, `chunk`, `upload`.
  - Presence/live: `liveActivity` (~45-55), the peer/presence maps (~83-91), `relay`/`presence`/`clearPresenceWake`/`schedulePresence`/`focusItems`/`focus`/`incomingRelay` (~908-1017) — hangs off `connection.send`, `codec.sealRelay/openRelay`, `adapter.relay`.
- Tests that pin these regions: `plugin/test/settings.test.ts` (both renderer row orders), `plugin/test/leave.test.ts` (the leave interruption matrix), `plugin/test/engine/vault.test.ts` (751 lines, the engine net).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass, unchanged counts |

## Scope

**In scope**:
- `plugin/src/app/main.ts` → new files `plugin/src/app/settingsTab.ts`, `plugin/src/app/leave.ts`, `plugin/src/app/names.ts` (Step 1-3; the leave move is the required one, the others follow the same recipe)
- `plugin/src/engine/client/vault.ts` → optionally new `plugin/src/engine/client/snapshots.ts`, `plugin/src/engine/client/presence.ts` (Step 4; only if Step 4's gate passes)
- Import updates in `plugin/src/app/main.ts`'s consumers (none expected — main.ts is the root) and the test files that import moved symbols **only if** they import from the file path (grep; most import the plugin class)

**Out of scope**:
- Any logic edit, rename, or "improvement" while moving — a moved hunk that differs by more than imports/`this`-qualification is a STOP.
- `OwnsyncPlugin`'s public surface (tests and Obsidian address it).
- Extracting anything not on the seam list.

## Git workflow

Branch `plan/032-file-seams`. One commit per extraction; plain imperative subjects; never push.

## Steps

### Step 1: Move the settings tab

Move the `OwnsyncSettingTab` class (+ its two helper types) verbatim into `plugin/src/app/settingsTab.ts`, exporting the class and importing it in `main.ts`. Private members referenced across the split (e.g. `plugin.deviceName`, `plugin.problems`) are already public surface — verify with the typechecker; if the tab references a private member, STOP (that reference needs an explicit accessor decision, not an improvised visibility change).

**Verify**: `cd plugin && npx tsc -noEmit && npm test` → pass unchanged.

### Step 2: Move the leave/delete machinery

Move the methods and consts listed in Current state into `plugin/src/app/leave.ts` as functions taking the plugin (or a narrow interface of its public members — **prefer passing the plugin class type itself; do not invent a port interface**, that would be the speculative abstraction the constitution forbids). `main.ts` keeps one-line delegating methods with their current names/signatures so all call sites (commands, modals) are unchanged. The tests (`leave.test.ts`) must not notice.

**Verify**: `cd plugin && npx tsc -noEmit && npm test` → pass unchanged.

### Step 3: Move the names block (same recipe as Step 2)

Include the three state fields (`deviceNames`, `leftDevices`, `refusedDevices`) — they move with the block; `main.ts` exposes them via getters if other code reads them (grep first: `refreshStatus` reads `refusedDevices`; keep a read-only accessor).

**Verify**: `cd plugin && npx tsc -noEmit && npm test` → pass unchanged.

### Step 4 (gated): vault.ts seams — only if the gate passes

Gate: read the two regions and confirm they touch the rest of `VaultClient` **only** via the six/four members listed in Current state. If true, move each into its own file with `VaultClient` passed as a parameter object of exactly those members (`{query, serialize, db, codec, chunk, upload}` for snapshots; `{connection, codec, adapter, ...}` for presence) — the parameter type defined **in the new file**, kept structurally minimal. If the gate fails (a region reaches for more private state), skip Step 4 entirely and mark it REJECTED-partial in the row with the discovered coupling as the reason.

**Verify**: `cd plugin && npx tsc -noEmit && npm test` → pass unchanged; `vault.ts`'s engine tests are the net.

## Test plan

- The existing suites with unchanged test counts after every step. No new tests — the moves are verified by the suites that already pin the behavior.

## Done criteria

- [ ] `wc -l plugin/src/app/main.ts` → roughly 700-750 after Steps 1-3 (from 1204)
- [ ] `plugin/src/app/leave.ts` exists and `leave.test.ts` passes unchanged
- [ ] `cd plugin && npx tsc -noEmit && npm test` pass at every step
- [ ] No behavior diffs: each commit's `git diff` shows only moved hunks, imports, and delegating one-liners
- [ ] `plans/README.md` status row updated (note Step 4's gate outcome either way)

## STOP conditions

- Any move requires changing a member's visibility or inventing a new interface beyond the two narrow parameter objects — report the specific coupling; the move is not as clean as the seam suggested.
- A test fails after a move in a way that is not an import-path fix — revert the move, report.
- The vault.ts gate fails — skip Step 4 (that is a legitimate outcome, recorded, not a failure of the plan).

## Maintenance notes

- The leave module now owns the riskiest flow in the plugin — future leave/delete changes happen there, with `leave.test.ts` as the local net.
- If Step 4 landed, the two new vault modules carry their own seams; do not extract further from `vault.ts` without a new audit's evidence.
