# Plan 020: The daily snapshot check consults a cached list before downloading every manifest

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/app/main.ts plugin/src/engine/client/vault.ts plugin/test/engine/vault.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S–M
- **Risk**: LOW — the server's one-snapshot-per-day uniqueness is the correctness backstop, so a stale cache can only cause a refused duplicate upload, never a lost one
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

Once a day per device, `snapshotDue` fires on visibility change and every names reply, and to decide "already snapshotted today" it downloads and decrypts **every retained snapshot manifest** (~11 × 720 KB of refs on a 30K vault ≈ 8 MB of wire plus a decrypt each) — most days, to learn the answer is "yes, done". A cached `(id, at)` list answers the same question for free, and when the cache is stale the server's per-day uniqueness (`snapshots` table, `UNIQUE(day)`; upload returns 409 "taken") makes the worst case a single refused upload.

## Current state

- `plugin/src/app/main.ts:237-260` — `snapshotDue()`:
  - `:240-241` — the day guard via localStorage key `'ownsync-snapshot-day-'+hex(vaultId)+'-'+hex(deviceId)` — **already** a once-a-day-per-device marker: `if(Number(window.localStorage.getItem(key))>=day)return;`
  - `:245-246` — `const snapshots=await s.client.snapshots();` — the full manifest download+decrypt (`vault.ts:786-817`: every root, every page, every names blob) — then `if(!snapshots.some(m=>dayOf(m.at)===day))` decides whether to take one.
  - `:247-251` — when taking one: full `s.ids()` + per-item review to build refs/names.
  - `:256-257` — `snapshotsToPrune` deletions of old snapshots.
- Server uniqueness: `server/src/index.ts:570` — `if(!saved && this.sql.exec("SELECT 1 FROM snapshots WHERE day = ?", day)...) return Response.json({ error: "taken" }, { status: 409 })` — **verify the exact line at your HEAD; the engine snapshot path may live in `server/src/items.ts` — grep `"taken"` in `server/src` and confirm the engine snapshotPut refusal reason**. The audit's evidence for the engine path is `items.ts`'s snapshot handling with refusal reasons (`"part"|"id"` seen in `vault.ts:867-877`).
- The localStorage day marker at `:258` is written only after a full successful pass.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |
| Targeted | `cd plugin && npm test -- --test-name-pattern snapshot` | snapshot family passes |

## Scope

**In scope**:
- `plugin/src/app/main.ts` (`snapshotDue` only)
- `plugin/test/engine/vault.test.ts` (only if it pins `snapshotDue` behavior — grep first)

**Out of scope**:
- `vault.ts`'s `snapshots()`/`readSnapshots` (still used on the cache-miss path and by the snapshots UI).
- Server snapshot handling (the uniqueness is the backstop; no change).
- The `snapshotsToPrune` deletion loop (stays; it runs after a cache-miss pass anyway).

## Git workflow

Branch `plan/020-snapshot-day-check`. Single commit; plain imperative subject; never push.

## Steps

### Step 1: Cache the day answer; pay the full listing only on cache miss

Change `snapshotDue` to:
1. Keep the existing localStorage day guard exactly as is (it prevents repeat *work* within a day).
2. Add a second guard **before** `s.client.snapshots()`: read a db-cached marker `this.prefix+"snapshot-days"` (via the session's db — find how `main.ts` reaches the client db; if it has no handle, use the client: add a small method `client.snapshotDayCached(day): Promise<boolean>` on `VaultClient` reading a `snapshot/days` list record `{days:number[]}` capped at 31 entries). If the cached list contains `day`, **write the localStorage marker too** (the day is provably done — this is the case where another device took the snapshot and a previous full pass recorded it) and return.
3. On cache miss: run today's full flow unchanged, and on completion record `day` in the cached list (and trim to the newest 31 days).
4. When `snapshotPut` is attempted and the server answers "taken" (find the refusal string in `vault.ts`'s `finishSnapshot` — grep `reason(` around `snapshotAnswer`), record `day` as done in both markers before returning — this is the stale-cache self-heal.

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 2: Regression

**Verify**: `cd plugin && npm test` → all pass; the snapshot tests in `vault.test.ts` (grep `snapshot`) cover the full path that still runs on cache miss.

## Test plan

- If `vault.test.ts` has no `snapshotDue`-level test (likely — it is app-level), add a small unit case for the new `snapshotDayCached` record read/write/trim on the client db harness used by other vault tests.

## Done criteria

- [ ] `cd plugin && npx tsc -noEmit && npm test` pass
- [ ] On a warm cache, `snapshotDue` performs **no** `client.snapshots()` call (grep the guard placement to confirm the call sits behind it)
- [ ] A "taken" refusal marks the day done
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The engine snapshot upload refusal for a same-day duplicate is not a clean reason string the client can observe (grep `items.ts`'s `snapshotPut` — if the engine path has no "taken" equivalent, the client-side cache must NOT mark done on refusal; report and drop Step 1-4).
- `main.ts` cannot reach the client db for the marker without new plumbing — then use a second localStorage key (acceptable: it is advisory state, the server backstop still holds) and note the choice.

## Maintenance notes

- The cache is per (vault, device); pruning changing retained snapshots only affects the miss path, which refreshes the cache.
- A device that restores an old db (cached days from another vault epoch) at worst takes one refused upload — the server backstop keeps the invariant; no migration needed.
