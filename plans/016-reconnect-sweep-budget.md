# Plan 016: Stop the full-vault IDB sweep on every reconnect

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/engine/client/vault.ts plugin/src/engine/client/database.ts plugin/test/engine/vault.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED — the sweep is also the recovery path for interrupted projections; the gating argument (Step 2) must hold exactly
- **Depends on**: plan 011 (same code area; land the poison-frame escape first so a wedged row has an exit before the sweep gets smarter)
- **Category**: perf
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

Every transition to `synced`/`daily limit` runs `syncPass()` → `recover()`, which iterates **all** stored items and pays ~9 strict IndexedDB transactions per item (three uncached `sizePaused` reads, an inbox key scan, a full state-row deserialize, and the prepare/dispatch/finish/freeze/enqueue turns). On a 30K-note vault that is ~270K transactions **per phone resume**, each deserializing the full note text. Two fixes remove most of it: a negative cache for the oversize check, and gating the sweep on "has inbox rows or is open-and-possibly-dirty".

## Current state

- `vault.ts:195-198` — `changeStatus` fires `syncPass()` on `synced`/`daily limit`.
- `vault.ts:410-427` — `recover()`: builds `ids` from the inbox keys ∪ **all** `'item/'` rows, then per item: `sizePaused` → `storedItem` → `drain` → `publish`.
- `vault.ts:518-523` — `sizePaused`: only the *positive* verdict is cached (`this.oversized` map); normal items pay a `db.update` readwrite transaction on **every** call, and it is called from `drain:562`, `publish:640`, `cursor:123`, `recover:423`, `waitingReason:531`, `itemStatus:539`, `drain:562` again inside publish...
- `vault.ts:561-607` — `drain` also does a per-item `db.keys(this.prefix+"in/"+item+"/")` scan (`:563`).
- `vault.ts:399-401` — `syncPass` already computes the inbox item set once (`this.db.keys(inbox)`) — `recover` does not reuse it.
- Startup ordering, `plugin/src/session.ts:435-459`: `openKnown()` (which opens and settles **every** stored item) completes **before** `connect()`; therefore at any later reconnect within the same session, an item that is neither in the inbox nor in `this.sessions` was settled by `openKnown` and has not been touched since (all mutation paths open the item first — `create`, `replace`, `resolve`, `restoreVersion`, `answerMissing`, `retryItem` all go through `this.open`/`storedItem`, which populate `sessions`).
- `changeBudget` (`vault.ts:552-556`) already invalidates the positive oversize cache via `retrySizePaused`.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |
| Targeted | `cd plugin && npm test -- --test-name-pattern "reconnect|recover|restart"` | reconnect behavior cases pass |

## Scope

**In scope**:
- `plugin/src/engine/client/vault.ts` (`sizePaused`, `recover`, `drain`'s key scan)
- `plugin/test/engine/vault.test.ts` (regression cases)

**Out of scope**:
- `openKnown` (startup behavior — plan 019 handles the connect overlap).
- `publish`'s internal turn sequence — only its *reachability* changes.
- `session.ts`, `connection.ts`.

## Git workflow

Branch `plan/016-reconnect-sweep`. Commit per step; plain imperative subjects; never push.

## Steps

### Step 1: Negative cache for `sizePaused`

Add `private fitItems=new Set<string>()` (items known to fit the current budget). Rewrite:
```ts
private async sizePaused(item:string){
    if(this.oversized.get(item)===this.codec.allowance.bytes)return true;
    if(this.codec.allowance.bytes===this.lastBudget && this.fitItems.has(item))return false;
    const limit=await this.db.update<number,number|undefined>(this.prefix+"oversize/"+item,n=>({result:n}));
    if(limit===this.codec.allowance.bytes){...existing positive cache...; this.fitItems.delete(item); return true}
    if(this.codec.allowance.bytes===this.lastBudget)this.fitItems.add(item);
    return false;
}
```
with `private lastBudget=this.codec.allowance.bytes` updated in `changeBudget` (`fitItems.clear(); this.lastBudget=bytes`) and in `retryItem` (remove the item from `fitItems` so the next check re-reads). The generation guard matters: an item that fit budget X must be re-read when the budget shrinks.

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0; `npm test` passes.

### Step 2: Gate the recover sweep on inbox-or-opened

Rewrite `recover()`:
1. Build the inbox item set once (reuse the `db.keys(this.prefix+"in/")` pattern from `syncPass:399`).
2. Items **in the inbox**: unchanged behavior — `storedItem` + `drain` + `publish` (this is the delivery-recovery path; the cursor clamp means these must all be attempted).
3. Items **not in the inbox**: run `publish` **only if `this.sessions.has(item)`** (opened this session → may hold unsent state). Skip `drain` entirely (empty by construction — no inbox rows) and skip `storedItem`. Items absent from both inbox and `sessions` are skipped: `openKnown` settled them at startup and no mutation path can have touched them since (see "Current state" for the argument — record it as a comment at the skip site).
4. Keep the snapshot-completion loop (`:417-421`) unchanged.

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 3: One inbox scan instead of per-item scans

In `drain` (`:563`), the per-item `db.keys(this.prefix+"in/"+item+"/")` remains necessary for ordering — leave it. But in `recover`, do not call `drain` for items discovered to have no inbox rows after the Step-2 gate (they never reach `drain`). No further change needed here; note it so a later executor doesn't "optimize" the per-item scan away (it provides the ordering guarantee).

### Step 4: Regression tests

Add to `vault.test.ts` (reuse its reconnect/fixture helpers — grep for how tests cycle status):
1. **No-loss guard (the important one)**: seed an item with a pending attempt/dirty state, disconnect, reconnect; assert the item still publishes (the gating must not strand unsent state). Two variants: item opened (in `sessions`) and item dirty-but-unopened (seed the dirty row directly — **this variant must fail the gating if it exists; if the fixture cannot produce a dirty-unopened state, that is evidence for the safety argument — record it**).
2. **Inbox path intact**: an inbox row for an unopened item still drains and publishes after reconnect.

**Verify**: `cd plugin && npm test` → all pass including the two new cases.

## Test plan

As in Step 4; the 751-line `vault.test.ts` is the characterization net — every existing reconnect/replay/restart case must pass unchanged.

## Done criteria

- [ ] `cd plugin && npx tsc -noEmit && npm test` pass, including the new cases
- [ ] `recover()` no longer iterates items absent from both inbox and `sessions`
- [ ] `sizePaused` returns false from memory for fit items within one budget generation
- [ ] The safety argument is recorded as a comment at the skip site
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- You find a mutation path that can make an **unopened** item dirty (grep `this.db.update` with `item/` keys outside `open`/`storedItem`/`LocalItem` — if one exists, e.g. a direct state write from an import or recovery flow, STOP and report the path; the gating is unsafe as written).
- `openKnown`'s settle-before-connect ordering (session.ts:435-459) has changed at your HEAD.
- Any existing reconnect test fails after Step 2 — do not adapt it; report.

## Maintenance notes

- The gating leans on "mutations require opening" — any future API that writes item state without opening must either open first or extend the recover gate.
- Plan 017 (status panel) builds on the same incremental philosophy; land this first.
- Reviewer: scrutinize the dirty-unopened test variant — it is the one scenario that would falsify the whole plan.
