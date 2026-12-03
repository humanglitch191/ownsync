# Plan 029: Test the two untested critical paths — the move wire and the removed-device export

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/devices.ts plugin/src/import plugin/test server/test`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: LOW (test-only)
- **Depends on**: none
- **Category**: tests
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

Two of the product's highest-stakes paths have no tests at their real boundaries:
1. **The move wire** — plugin `moveVault` and server `VaultMove` are each tested against hand-written mirrors of the other (`opening.test.ts`'s fake `post`; `move.test.ts`'s fake `send`). The 0.2.6→new move is the one-time, dangerous migration every legacy device performs; a drift in op names or fields would surface only during a real user's migration.
2. **`exportRemovedNotes`** (`plugin/src/devices.ts:166-197`) — the data-rescue path for a removed device: it gathers candidate texts from `mine`, `disk`, `placement`, `intent`, `textBeforeDelete`, attempts, pins, the file on disk, and open editors, dedupes, and writes every string out of the vault. Zero tests reference it. A bug silently drops a version the user believes was rescued.

## Current state

- Move: `plugin/test/import/opening.test.ts:111,154-169` drives `moveVault` with an in-process fake implementing the server's JSON ops; `plugin/test/import/move.test.ts:20-55` drives `driveMove` with a fake `send`; `server/test/move.test.ts:5` exercises the real `VaultMove` only via `server/test/moveHarness.ts`. No test imports `moveEndpoint` against a real `VaultMove`.
- `exportRemovedNotes` (read `plugin/src/devices.ts:166-197` at your HEAD — its exact gathering/dedupe/writing contract): the only adjacent test is `plugin/test/control-characters.test.ts:12-18` covering `sanitizeExportName` alone.
- Harness assets to reuse: `server/test/moveHarness.ts` (real Worker `VaultMove`), the plugin's import fixtures (`plugin/test/import/` — a legacy-store fixture exists for `reader.test.ts`/`opening.test.ts`), and `plugin/test/import/move-review.test.ts`'s fixture builders.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin tests | `cd plugin && npm test` | all pass |
| Server tests | `cd server && npm test` | all pass |
| New targeted | `npm test` with the new files' name patterns | the two new suites pass |

## Scope

**In scope** (create):
- `plugin/test/import/move-wire.test.ts` — end-to-end move across the real both-sides boundary
- `plugin/test/devices-export.test.ts` — `exportRemovedNotes` characterization

**Out of scope**:
- Any change to `plugin/src` or `server/src` (if a test exposes a bug, that is a finding for the report, not a fix in this plan).
- The existing move tests (they stay; the new test covers the boundary they cannot).

## Git workflow

Branch `plan/029-test-critical-paths`. Commit per suite; plain imperative subjects; never push.

## Steps

### Step 1: Move-wire integration test

Build `plugin/test/import/move-wire.test.ts`:
1. Start the real server side via `server/test/moveHarness.ts`'s harness (read how it constructs the Worker DO with `VaultMove`; if the harness is server-test-shaped, adapt by importing the same `Miniflare` construction — follow `moveHarness.ts`'s bundle+import pattern).
2. Construct a minimal legacy source: a tiny in-memory fixture shaped like `opening.test.ts`'s source (reuse its fixture builder — read how `opening.test.ts` builds the legacy store rows).
3. Point a real `VaultKeys` + `moveVault` (via `moveEndpoint`'s real HTTP `post` against the harness's URL) through the full op sequence: `status → claim → stage/cut/part/keys → freeze → publish`, asserting success.
4. Assert two refusal paths: a wrong generation claim, and a stage against a frozen vault.
Keep the fixture **small** (a handful of rows); the test's value is the wire shape, not volume.

**Verify**: `cd plugin && npm test -- --test-name-pattern "move-wire"` → passes; a deliberate field rename in a local scratch copy (do not commit it) makes it fail (spot-check the sensitivity once, then restore).

### Step 2: exportRemovedNotes characterization

Build `plugin/test/devices-export.test.ts`:
1. Read `devices.ts:166-197` and enumerate every source it gathers from (the list in Why-this-matters; confirm against the code).
2. Construct a fake `App`/vault + a `ClientDatabase` seeded with `State` rows covering: a `placement` with unsaved text; `pins` holding two kept versions; an `intent.target` distinct from base; a `textBeforeDelete`; one attempt's `put.keep`; the vault file on disk differing from `mine`; an open-editor buffer (however the function models it — read the code; if it reads editors via a port, fake the port).
3. Drive it with a write collector (array of `(path, text)`), and assert the **exact multiset** of writes: every distinct text recovered, none duplicated, and the disk file's current text NOT overwritten (read the function's contract on the file's own text — mirror what the code does, and pin it).
4. One negative case: still-a-member state → the function throws / refuses (read its guard; pin whatever it does).

**Verify**: `cd plugin && npm test -- --test-name-pattern "devices-export"` → passes.

## Test plan

Both steps ARE the test plan. Model fixture/harness style on `opening.test.ts` and `moveHarness.ts` respectively; keep the new files' stubbing minimal (reuse `plugin/test/`'s existing obsidian stand-ins where applicable).

## Done criteria

- [ ] `plugin/test/import/move-wire.test.ts` exists, drives the real `VaultMove` through the real `moveVault`, and passes
- [ ] `plugin/test/devices-export.test.ts` exists, characterizes every gathering source of `exportRemovedNotes`, and passes
- [ ] `cd plugin && npm test` and `cd server && npm test` both pass in full
- [ ] No production file modified (`git status` shows only the two new test files, plus fixtures they introduce under `plugin/test/`)
- [ ] `plans/README.md` status row updated

## STOP conditions

- The move harness cannot be driven from the plugin test tree (e.g. it requires wrangler's workerd and the plugin suite runs without it) — then invert: put the integration test under `server/test/` importing the plugin's `moveVault` via the same cross-package `createRequire` pattern `itemsConnection.test.ts:656` already uses for `fake-indexeddb` (that precedent proves cross-package test imports work in this repo).
- A test exposes an actual bug in `exportRemovedNotes` or the move wire — STOP, do not fix production code in this plan; report the divergence with the failing assertion as a finding for a follow-up plan.
- The `exportRemovedNotes` signature at your HEAD differs materially from the description (it may take ports/callbacks the plan did not enumerate).

## Maintenance notes

- The move-wire test pins op/field names — any protocol change to the move must update it deliberately (that is its purpose).
- The export characterization pins current behavior, bugs included; when a fix lands for any bug it exposes, tighten the assertions to the corrected contract.
