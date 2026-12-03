# Plan 019: Open the sync connection while local reconciliation is still running

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/session.ts plugin/src/engine/client/vault.ts plugin/test/engine plugin/test/engine/pairingJoin.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED — changes startup ordering; the safety argument (below) must be re-verified at execution time
- **Depends on**: none (but land after plan 016 to avoid rebasing both on the same lines)
- **Category**: perf
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

`start()` awaits `openKnown()` — a serialized full-vault disk read of every file plus ~2 IDB transactions per note — **before** the connection opens. On a 30K-note vault that is minutes on a phone during which the device neither sends nor receives. The engine's own design tolerates the opposite order: incoming frames buffer into the durable inbox, and every `open()` is serialized per item, so overlapping connection with reconciliation is safe **provided** the open-path dedupe holds under concurrency (it does today because both `openKnown` and the drain path run inside the same per-item `serialize` chains — verify in Step 0).

This plan only moves the `connect()` call earlier. The deeper change (stat-gating the per-file reads) is explicitly deferred — see Maintenance notes.

## Current state

`plugin/src/session.ts:435-459` (read the whole method at your HEAD):
```ts
// ordering per audit: ... await this.client.openKnown(); ... enrollFiles ... this.client.connect() at :459
```
- `openKnown` (`vault.ts:272-338`) iterates stored rows, per item within `this.serialize(item, ...)` chains, reading each file from disk via the adapter's `attach`.
- Incoming frames: `vault.ts:429-435` — `receive("item")` stores an inbox row and observes within `serialize(item)`, so a frame for an item `openKnown` is concurrently opening serializes behind it; the second `open()` call then hits the `sessions` dedupe (`vault.ts:217-218`) and returns the same Local.
- `syncPass()` (the catch-up trigger that fires on `synced`) independently re-reads the cursor and inbox — it does not assume `openKnown` has finished.
- Startup tests: `plugin/test/engine/startup.test.ts`, `pairingJoin.test.ts`, and the revival cases pin today's ordering outcomes (which items are presented, what happens when a peer edit lands during startup).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |
| Targeted | `cd plugin && npm test -- --test-name-pattern "startup|revival|pair"` | startup family passes |

## Scope

**In scope**:
- `plugin/src/session.ts` (the `start()` method's ordering only)
- `plugin/test/engine/startup.test.ts` (only if a test's fixture depends on connect-time state; adapt fixtures, not assertions)

**Out of scope**:
- `openKnown` internals, `vault.ts`, `connection.ts`.
- The visibility/reportNames flows.
- Stat-gating reads (deferred).

## Git workflow

Branch `plan/019-startup-overlap`. Single commit; plain imperative subject; never push.

## Steps

### Step 0: Verify the safety argument at your HEAD

Confirm, by reading the code (not from this plan):
1. `openKnown`'s per-item work runs inside `serialize(item)` chains (`vault.ts:274-283`).
2. `receive("item")`'s observe path also runs inside `serialize(item)` (`vault.ts:433-434`).
3. `open()`'s sessions dedupe is reached only through those chains.
If any of the three is false at your HEAD, STOP and report — the overlap is unsafe.

### Step 1: Move `connect()` ahead of `openKnown()`

In `start()`, reorder to: construct client (unchanged) → `this.client.connect()` → `await this.client.openKnown()` → `enrollFiles()` and the remaining setup (unchanged order relative to each other). Keep `session.start(navigator.onLine)` (or whatever the final wiring line is at your HEAD — read it) as the last step exactly as today. Rationale comment at the moved line: incoming frames buffer durably in the inbox; per-item serialize chains order them against reconciliation.

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 2: Regression run with attention to the startup family

**Verify**: `cd plugin && npm test` → all pass. Pay particular attention to:
- `startup.test.ts` — items presented with the connection live.
- `revivalCase`/`revivalPublish` — a delete arriving during startup.
- `pairingJoin.test.ts` — first-connect flows.
If a failure is a **fixture artifact** (the test assumed no socket before `openKnown` returns), adapt the fixture; if it is a **behavioral assertion** (ordering of presented items, exactly-once notices), STOP and report.

## Test plan

- All existing tests are the net; no new test is required for the reorder. If you can cheaply add one to `startup.test.ts` — an incoming frame for an item whose `openKnown` pass is still mid-flight resolves correctly (the suite's harness can interleave via its fake transport — read how existing tests inject frames) — add it.

## Done criteria

- [ ] `cd plugin && npx tsc -noEmit && npm test` pass
- [ ] `connect()` is called before `openKnown()` in `start()`
- [ ] No changes outside `session.ts` (+ possibly one test fixture)
- [ ] `plans/README.md` status row updated

## STOP conditions

- Step 0's three conditions do not all hold.
- Any startup/revival/pairing behavioral test fails (fixture adaptations only otherwise).
- You discover ordering state initialized between construct and connect that assumes the socket is absent (report it; the fix may be a one-line move, but it must be explicit).

## Maintenance notes

- Deferred (deliberately): stat-gating the per-file reads in `openKnown` — comparing a recorded size/mtime against `adapter.stat` and skipping the full read on a match. It changes the externally-edited-file detection envelope (constitution territory) and needs an owner decision; record it in `plans/README.md`'s deferred list.
- Reviewer: the riskiest window is a clash frame arriving for an item mid-reconciliation — the revival tests cover exactly that; run them twice.
