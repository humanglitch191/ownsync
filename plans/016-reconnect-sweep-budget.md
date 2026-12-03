# Plan 016 (revised): Measure the reconnect sweep, then gate it correctly

> **Executor instructions**: Follow this plan step by step. Step 0's measurement gates everything — do not touch engine code before it exists and its numbers are recorded. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/engine/client/vault.ts plugin/src/engine/client/database.ts plugin/src/session.ts plugin/test/engine/vault.test.ts`
> On any diff, compare the "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

> **Revision note (2026-12-03)**: The original plan gated the post-startup sweep on `this.sessions.has(item)`. That gate is WRONG: `openKnown()` opens every stored item at startup, so `sessions` contains nearly every known item and the gate would reduce nothing. The corrected design uses a `touched` set maintained at mutation time, with the FIRST post-startup sweep running full so persisted pending offline edits still flush on restart. The magnitude claims are also downgraded: the ~270K-transaction figure was a code-derived estimate; key scans do NOT deserialize note bodies (only `state()`/`turn` reads do). Step 0 measures the real cost before any change lands.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED — the sweep is also the recovery path for interrupted projections and persisted pending offline edits; the gating must be measured, not assumed
- **Depends on**: plan 011 (same drain/publish code; the quarantine-once revision must land first), plan 013/014 (same `session.ts`)
- **Category**: perf
- **Planned at**: commit `10c8932`, 2026-12-03 (revised same day per review)

## Why this matters

Every transition to `synced`/`daily limit` runs `syncPass()` → `recover()`, which iterates **all** stored items and pays multiple strict IndexedDB transactions per item — including `state()` reads that deserialize the full state row (note text included). On a large vault that is a per-phone-resume cost paid on every offline/online flap. But the real magnitude is unmeasured: only the `state()`/`turn` reads deserialize bodies; the `db.keys` scans do not. This plan (1) builds a measurement harness and records the real numbers, (2) removes the uncached oversize re-reads, and (3) gates the sweep so that, after the session's first full pass, only items with inbox rows or in-session mutations are reprocessed — while preserving the restart recovery of persisted pending edits.

## Current state

- `vault.ts:195-198` — `changeStatus` fires `syncPass()` on `synced`/`daily limit`.
- `vault.ts:410-427` — `recover()`: builds `ids` from inbox keys ∪ all `'item/'` rows; per item: `sizePaused` → `storedItem` → `drain` → `publish`.
- `vault.ts:518-523` — `sizePaused`: only the *positive* verdict is cached (`this.oversized`); normal items pay a `db.update` readwrite transaction on every call, and it is called from `drain:562`, `publish:640`, `cursor:123`, `recover:423`, `waitingReason:531`, `itemStatus:539`.
- `vault.ts:561-607` — `drain` does a per-item `db.keys(this.prefix+"in/"+item+"/")` scan at `:563`; the catch retains rows and breaks only on `TooLarge`.
- `vault.ts:399-401` — `syncPass` computes the inbox item set once.
- Startup, `session.ts`: `openKnown()` runs at `start()` and opens **every** stored item (populating `sessions` for all of them) — this is why `sessions.has` cannot be the gate. `openKnown` materializes files but does NOT flush persisted pending attempts; that flush happens on the first post-connect `syncPass` — so the first sweep must stay full.
- `changeBudget` (`vault.ts:552-556`) invalidates the positive oversize cache via `retrySizePaused`.
- The engine test suite's fake-indexeddb harness exists in `plugin/test/engine/` (see `vault.test.ts`, `localItem.test.ts` for the fixture patterns).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |
| Bench run | `cd plugin && npm test -- --test-name-pattern "reconnect bench"` | prints the measurement table |

## Scope

**In scope**:
- `plugin/test/engine/` — a new measurement test/bench file (Step 0) plus regression cases in `vault.test.ts`
- `plugin/src/engine/client/vault.ts` (`sizePaused`, `recover`, the `touched` set)
- `plugin/src/engine/client/database.ts` — only if instrumentation needs a test-only hook (see Step 0; production counters are NOT wanted)

**Out of scope**:
- `openKnown` internals (its settle-at-startup role is load-bearing for this design).
- `publish`'s internal turn sequence — only its *reachability* changes.
- `connection.ts`.

## Git workflow

Branch: the one your worktree was created with. Commit per step; plain imperative subjects; never push.

## Steps

### Step 0: Build the reconnect bench and record the baseline (gates everything)

Create `plugin/test/engine/reconnect-bench.test.ts`:
1. Seed a synthetic vault into the fake-indexeddb harness: N = 2,000 items (scale down only if the harness makes 2,000 impractically slow; never below 500; record the chosen N). Use the fixture builders from `vault.test.ts` — settled rows with small note bodies, a realistic mix (say 95% clean, 5% with persisted `attempts`/`placement`), no inbox rows (the *reconnect* case, not catch-up).
2. Instrument transaction counts WITHOUT touching production code: wrap/subclass the test's `ClientDatabase` (or monkey-patch its `update`/`keys` methods in the test) to count calls and per-call deserialized bytes; count elapsed time with `Date.now()` around one full `recover()` cycle (drive it via the client's status transition, the way existing reconnect tests do).
3. Print and record a table: item count, `db.keys` scan count, `state()`/`turn` read count (these deserialize bodies), `sizePaused` read count, elapsed ms.
4. Run it and put the numbers in your handoff. **Gate**: if the measured per-reconnect cost at N=2,000 is under ~1 second total and state reads are under ~3×N, report the numbers and mark the plan REJECTED-with-evidence instead of proceeding — the sweep is not the problem the audit estimated.

**Verify**: the bench runs, prints the table, and its numbers are in your handoff.

### Step 1: Negative cache for `sizePaused` (independent of the gate)

Add `private fitItems=new Set<string>()` and `private lastBudget=this.codec.allowance.bytes`. Rewrite `sizePaused`:
```ts
private async sizePaused(item:string){
    if(this.oversized.get(item)===this.codec.allowance.bytes)return true;
    if(this.codec.allowance.bytes===this.lastBudget && this.fitItems.has(item))return false;
    const limit=await this.db.update<number,number|undefined>(this.prefix+"oversize/"+item,n=>({result:n}));
    if(limit===this.codec.allowance.bytes){ ...existing positive-cache lines...; this.fitItems.delete(item); return true }
    if(this.codec.allowance.bytes===this.lastBudget)this.fitItems.add(item);
    return false;
}
```
Invalidate in `changeBudget` (`fitItems.clear(); this.lastBudget=bytes;`) and in `retryItem` (remove the item from `fitItems`).

**Verify**: `cd plugin && npx tsc -noEmit && npm test` → pass; the Step-0 bench's `sizePaused` read count should drop to ~N on the first pass and ~0 on a second sweep — record the after-numbers.

### Step 2: The corrected gate — `touched`, with the first post-startup pass full

1. Add `private touchedItems=new Set<string>()` and `private settledOnce=false`.
2. Mark `touched` at: `create`, `replace`, `resolve`, `restoreVersion`, `answerMissing`, `retryItem`, in `receive`'s item-frame branch, **and at the top of `flush()`** (the universal post-mutation trigger for all host-side LocalItem flows). Amendment (2026-12-03, executor-discovered): the client mutation methods alone are NOT a complete marking list — Obsidian's host events (modify/delete/rename/typing) mutate items through `LocalItem` methods (`diskRemoved`/`outsideSave`/`diskSaved`/`retry`) that reach the engine only via `flush()`, persisting a `sending` attempt with no inbox row; gating without marking `flush` stalls offline edits (empirical repro: an offline save calls zero of the client mutation methods, and today's sweep is the only thing that re-sends it). The cost of marking at `flush`'s entry is bounded over-marking (focus-close flushes mark their focused items).
3. Rewrite `recover()`:
   - Inbox items: always `storedItem` + `drain` + `publish` (unchanged — the delivery-recovery path).
   - Non-inbox items: if `!this.settledOnce` → full treatment (`storedItem` + `publish`) — this is the restart flush of persisted pending offline edits. If `this.settledOnce` → `publish` **only if `touchedItems.has(item)`**; skip otherwise.
   - When a full pass completes (the `!settledOnce` branch runs to the end of its iteration): set `this.settledOnce=true; this.touchedItems.clear();` — the settle point. Subsequent reconnect sweeps then cost only inbox + touched items.
   - Record as a comment at the skip site: *the first pass after startup is full by design — persisted pending edits flush there; later passes trust that any mutation goes through a marking path.*
4. `publish` and `drain` must NOT mark `touched` themselves (they run for already-touched/inbox items; self-marking would make the set grow to everything). `flush` DOES mark — at its entry, before it calls drain/publish — because flush is the choke point host mutations reach first.

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 3: Regression tests (the reviewer's constraint is the headline case)

Add to `vault.test.ts`:
1. **Pending offline edits survive restart**: seed a persisted attempt (`attempts` with `sending`) for an item, construct a FRESH client (simulating restart), connect, and assert the pending edit publishes on the first sweep.
2. **Second reconnect skips untouched items**: after a full pass with no mutations, drive a second `synced` transition with the instrumented db from Step 0 and assert zero `state()`/`turn` reads for the untouched majority (and no behavioral change — all items still reported ready).
3. **Host-mutation flow publishes on reconnect**: this is the executor-discovered case (amendment above) — simulate an Obsidian-style offline save through the LocalItem path (`local.outsideSave` or equivalent, spying that NONE of create/replace/resolve/restoreVersion/answerMissing/retryItem is called), confirm a `sending` attempt persists with no inbox row, then disconnect/reconnect and assert the attempt re-sends (puts 0→1). This test is the gating's fourth and most important regression case.
4. Existing reconnect/replay/restart cases pass unchanged — especially any that pin retry-on-reconnect behavior.

**Verify**: `cd plugin && npm test` → all pass including the three new cases; re-run the Step-0 bench and record the after-table.

## Test plan

Step 0's bench (kept in the tree as a permanent measurement test) and Step 3's cases. The 751-line `vault.test.ts` is the characterization net.

## Done criteria

- [ ] Step-0 bench exists, runs, and its before/after tables (items, tx counts by class, elapsed) are in the handoff
- [ ] Pending offline edits publish on the first post-restart sweep (tested)
- [ ] Second-pass sweeps perform no state reads for untouched items (instrumented assertion)
- [ ] `sizePaused` negative cache invalidated on budget change and retry
- [ ] `cd plugin && npx tsc -noEmit && npm test` pass
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The bench shows the sweep is already cheap (Step 0's gate) — report numbers, mark REJECTED-with-evidence.
- You find a mutation path that writes item state without going through a marking method (grep `this.db.update` with `item/` keys outside `open`/`storedItem`/`LocalItem` — if one exists, STOP and report the path; the gate is unsafe as written).
- Plan 011's quarantine revision has NOT landed at your HEAD (this plan's drain expectations assume it).
- Any existing reconnect test fails after Step 2 — do not adapt it; report.

## Maintenance notes

- The gate leans on two invariants: "mutations mark `touched`" and "the first pass is full". Any future API that writes item state directly must either mark `touched` or be counted as a startup flush.
- The bench stays in the tree: future sweep changes re-run it and compare tables (it is the audit's measurement discipline made permanent).
- Reviewer: scrutinize test 1 (pending-offline-edit restart) — it is the case that would falsify the whole gating design.
