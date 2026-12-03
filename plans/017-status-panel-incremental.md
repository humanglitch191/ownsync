# Plan 017: The status panel stops rescanning every item on each incoming change

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/app/main.ts plugin/src/ui/status.ts plugin/src/session.ts plugin/test/ui-small-status.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: LOW (read-only aggregation behind an existing coalescing guard)
- **Depends on**: none (independent of plan 016, but nicer after it)
- **Category**: perf
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

With the status modal open, `refreshStatus` iterates every item with ~3 strict IDB transactions each (two `sizePaused` reads + a full state-row deserialize that includes the note's text) — ~90K transactions on a 30K vault per pass. And every `changed` callback re-triggers the full pass, so during active sync the panel loops full-vault scans back-to-back. The panel needs the same data maintained incrementally, not recomputed from scratch per render.

## Current state

- `plugin/src/app/main.ts:578-598` — the full-vault loop (with the status modal open / `flow.redraw` set): per id — `client.itemStatus(id)` (a `sizePaused` transaction), `running.review(id)` (a `state()` transaction, full row deserialize), `client.waitingReason(id, state)` (another `sizePaused` transaction). Coalescing exists: `statusRead = {again}` while one pass is in flight (`:575-576,598-600`).
- `plugin/src/app/main.ts:519-520` — `changed(id, state)` and `itemStatus` callbacks each call `this.refreshStatus()` when `this.flow.redraw` is set.
- `plugin/src/ui/status.ts` — `StatusFlow.update(state)` / `StatusModal.draw(state)` consume a `SyncStatusState` (`waiting: WaitingRow[]`, `missingFiles: number`, `unsavedOffers`, `devices`, ...). Read the type at `plugin/src/ui/status.ts:31-81`.
- The session already has the transition hooks needed for incremental maintenance: the `changed(id, state)` callback (called per item change) and `itemStatus` callback (called on too-large/missing/ready transitions).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |
| Targeted | `cd plugin && npm test -- --test-name-pattern status` | status UI tests pass |

## Scope

**In scope**:
- `plugin/src/app/main.ts` (refreshStatus + the changed/itemStatus callbacks)
- `plugin/src/session.ts` (a per-item `waitingReason`-derived row cache, if you choose that shape — see Step 2)
- `plugin/test/ui-small-status.test.ts` (extend)

**Out of scope**:
- `plugin/src/ui/status.ts` render logic (it already takes a state object; only its input changes).
- `sizePaused` internals (plan 016's negative cache already removes two of the three transactions — this plan removes the rescan itself).
- The status bar (`mountBar`) — it uses the cheap `state` summary, not the loop (verify: the loop only runs when `this.flow.redraw` is set, i.e. the modal is open).

## Git workflow

Branch `plan/017-status-panel-incremental`. Commit per step; plain imperative subjects; never push.

## Steps

### Step 0: Measure the panel scan before touching it

Before any change, capture status-panel timings with the same instrumentation pattern as plan 016's reconnect bench (test-tree instrumentation of the `ClientDatabase` — no production counters): with the panel open over a seeded vault (N = 2,000 synthetic items), record item count, per-item `sizePaused`/`state()` read counts, and elapsed ms for one `refreshStatus` pass — and the displayed counts (`waiting`, `missingFiles`, `unsavedOffers`) the pass produces. Record the same numbers after your change and confirm the displayed counts are IDENTICAL before vs after (the incremental path must reproduce the same rows). Put both tables in your handoff. If the before-measurement shows the open-panel pass is already sub-second at N=2,000, report the numbers and mark the plan REJECTED-with-evidence instead of proceeding.

### Step 1: Build the waiting/missing map once per panel open, then update it incrementally

- Keep the existing full pass as the **initial** build when the panel opens (`openStatus` → `refreshStatus` with an empty cache).
- Add `private waitingRows=new Map<string,WaitingRow>()` and `private missingCount=0` on the plugin (or the session — see Step 2).
- In the `changed(id, state)` callback (`main.ts:520`): instead of `this.refreshStatus()`, recompute **that one item's** row: `await running.review(id)` + `client.waitingReason(id, state)`; if a reason exists, upsert the row in `waitingRows`; else delete it; adjust `missingCount` from `observation.missing`. Then call a new light `refreshStatusFromCache()` that assembles `SyncStatusState` from the maps and calls `flow.update` — no per-item loop.
- Keep the coalescing guard for the initial pass; the incremental update needs no coalescing (it is O(1) per change).

### Step 2: Decide the map's home and keep the transition hooks fed

Two acceptable shapes — pick the simpler one after reading `session.ts`:
(a) Map on the plugin (`main.ts`), updated from the `changed` callback. Simple, but the callback's `state` argument is the item's full state — reading `waitingReason` still costs one `sizePaused` read (cheap after plan 016's cache).
(b) Map on `VaultSession`, updated wherever `client.itemStatus`/`changed` transitions fire. Better encapsulation; more surface.
Prefer (a). Whichever you choose, the `itemStatus` callback (`main.ts:519`) must also maintain the "too large"/"no room" special rows it currently derives (`main.ts:584-590` — read that block and mirror its attachment-off / note-kind filter exactly).

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 3: Regression + new case

- Existing `ui-small-status.test.ts` cases must pass (the state object shape is unchanged — the panel still receives `waiting`/`missingFiles`/etc.).
- Add one case: with the panel "open" (the test harness's equivalent of `flow.redraw`), simulate two `changed` callbacks for the same item (a waiting-then-ready transition) and assert the row disappears without a second full-scan pass. If the harness cannot observe scan counts, assert on the row map's contents via the rendered list.

**Verify**: `cd plugin && npm test` → all pass.

## Test plan

Covered in Step 3. The structural pattern is `plugin/test/ui-small-status.test.ts` (read its stub-driven style first).

## Done criteria

- [ ] `cd plugin && npx tsc -noEmit && npm test` pass
- [ ] `changed(item)` while the panel is open triggers a single-item update, not the full loop
- [ ] The full-vault loop runs only on panel open (grep the loop's location and confirm its caller)
- [ ] `SyncStatusState`'s shape is unchanged (status.ts untouched or import-only changes)
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The `changed` callback's `state` argument turns out not to carry what `waitingReason` needs (compare `main.ts:520`'s callback signature with `waitingReason(id, state)`'s — if the shapes differ, read `session.ts`'s `changed` emission and report before improvising).
- The status harness cannot simulate an open panel — then land the incremental path with the initial-pass fallback only and note the untested surface.

## Maintenance notes

- New waiting reasons (added to `waitingReason`) must be mirrored in the incremental updater — a one-line note in `vault.ts`'s `waitingReason` comment pointing at the panel's map is required.
- Plan 016's negative cache is what makes the single-item update cheap; if 016 is rejected, this plan still stands but each incremental update costs one IDB read — acceptable.
