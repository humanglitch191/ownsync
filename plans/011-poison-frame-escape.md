# Plan 011: Give a poison inbox frame a sanctioned escape (wire up recoverUnreadable), and close the silent receive no-op

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/engine/client/vault.ts plugin/src/engine/item.ts plugin/src/session.ts plugin/src/ui plugin/test/engine/vault.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1 — this is the highest-impact correctness finding of the audit
- **Effort**: M
- **Risk**: MED — the retained-inbox-row behavior is deliberate (never skip unverified data); the fix must add a *human-approved* escape, not a silent skip
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

One corrupt, hostile, or invalid-path **tip** frame (the newest of its incarnation, so no successor can supersede it) makes **every reconnect replay the entire vault stream from that sequence onward, forever**: the connection's `cursor()` clamps below every retained inbox row, the drain re-attempts and re-fails each time, and `retryItem` cannot clear it. On a phone this is every offline/online flap. The engine's designed escape hatch, `recoverUnreadable`, exists but has **zero callers** — dead code. Relatedly, `Item.receive` has no final `else`, so an unmatchable refusal leaves the attempt marked `sending` silently.

## Current state

All in `plugin/src/engine/client/vault.ts` unless noted:
- `:118-126` — the connection sink's `cursor()`:
  ```ts
  cursor:async()=>{
      let seq=await db.update<number,number>(this.prefix+"cursor",v=>({result:v??0}));
      // Re-fetch queued heads as well: the previous delivery may have been damaged.
      for(const key of await db.keys(this.prefix+"in/")){
          const [item,position]=key.slice((this.prefix+"in/").length).split("/");
          if(!await this.sizePaused(item!))seq=Math.min(seq,Number(position)-1);
      }
      return seq;
  },
  ```
- `:561-607` — `drain()`: on success the inbox row is removed (`:578`); a same-incarnation higher-rev successor removes older rows (`:580-584`); on failure the row is retained, `failed.add(item)`, and an `InvalidPath` frame is quarantined to `this.prefix+"unreadable/"+item+"/"+frame.seq` (`:593-594`).
- `:183` — `failed.clear()` on every `"connecting"` status, so each reconnect re-attempts.
- `:609-615` — `recoverUnreadable(item, seq)`: reads the quarantined wire head, verifies coordinates, and returns `this.codec.recoverContent(wire, n=>this.chunk(n))` — the recovered text. **Zero callers** (grep-verified).
- `:428` — `inbox(h) = this.prefix+"in/"+h.item+"/"+h.seq.toString().padStart(16,"0")`.
- `plugin/src/engine/item.ts:369-391` — `receive()` handles: `ok`; refused-with-newer-head; `attempt.sending && reason==='path'`; `reason==='epoch' && p.epoch!==current`. No final else. `enqueue()` (`:364-368`) keeps returning any attempt whose `sending` flag never cleared.
- Constitution Invariant 1 (paraphrase, binding): never repeat or lose an edit because an answer was lost — the retained-row, never-skip behavior is that invariant's delivery side and **must not be weakened to a silent skip**.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |
| Targeted | `cd plugin && npm test -- --test-name-pattern "unreadable|poison"` | new tests pass |

## Scope

**In scope**:
- `plugin/src/engine/client/vault.ts` (new listing + dismissal methods; drain's quarantine path already stores what is needed)
- `plugin/src/session.ts` (expose the new methods on `VaultSession` — find how `client` methods are surfaced, e.g. `review`, `ids`)
- `plugin/src/ui/sessionScreens.ts` and/or `plugin/src/ui/missing.ts` (a "blocked deliveries" row — model on the existing missing-files screen)
- `plugin/src/engine/item.ts` (the final `else` only)
- `plugin/test/engine/vault.test.ts` (new tests)

**Out of scope**:
- The cursor clamp itself — it stays; the fix removes the clamping *rows*, not the rule.
- `drain()`'s retention semantics and `retryItem`.
- Server code (the Worker cannot validate sealed paths; that is by design).

## Git workflow

Branch `plan/011-poison-frame-escape`. Commit per step; plain imperative subjects; never push.

## Steps

### Step 1: Close the `receive()` no-op (D3, small and independent)

In `item.ts:369-391`, add a final `else` inside the transaction after the `epoch` branch:
```ts
else attempt.sending = false; // An answer with no matching branch: never resend blindly; the next prepare() re-decides.
```
No new notice type (the item simply returns to the normal prepare path; `waitingReason` stops reporting `sending`).

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0; full suite later.

### Step 2: Add `unreadableDeliveries()` and `dismissDelivery()` to VaultClient

In `vault.ts`:
```ts
async unreadableDeliveries(): Promise<{item:string;seq:number}[]> {
    const rows:{item:string;seq:number}[]=[];
    for(const key of await this.db.keys(this.prefix+"unreadable/")){
        const [item,seq]=key.slice((this.prefix+"unreadable/").length).split("/");
        rows.push({item,seq:Number(seq)});
    }
    return rows;
}
```
And a dismissal that removes both rows — the quarantine row and the matching inbox row — under the item's `serialize` chain so it cannot race a drain:
```ts
async dismissDelivery(item:string,seq:number){
    return this.serialize(item,async()=>{
        const key=this.prefix+"unreadable/"+itemPart(item)+"/"+seq;
        const wire=await this.db.update<Head,Head|undefined>(key,h=>({result:h}));
        if(!wire||wire.item!==item||wire.seq!==seq)throw Error("Recovery version unavailable");
        await this.db.update(this.inbox(wire),()=>({remove:true,result:undefined}));
        await this.db.update(key,()=>({remove:true,result:undefined}));
    });
}
```
The inbox key comes from the quarantined frame itself via `this.inbox(wire)` — this is why the quarantine row must be read first (the inbox key format `in/<item>/<seq padded>` is produced by `inbox()` at `:428`).

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 3: Surface recovery in the UI

- In `session.ts`, add pass-throughs `unreadableDeliveries()` / `dismissDelivery(item, seq)` / `recoverUnreadable(item, seq)` on `VaultSession` next to the existing client delegations (find `review`/`ids` for the pattern).
- In the screens layer: the "Gone from this device" screen (`plugin/src/ui/missing.ts`, driven through `SessionScreens.openMissing()`) is the natural home. Add a section "Blocked deliveries" (empty unless `unreadableDeliveries()` returns rows) listing each as `<path or item id>` with two actions:
  - **Show content** — calls `recoverUnreadable(item, seq)`; on success, shows the recovered text in a read-only modal with a Copy button (model on the private-copies review modal, `plugin/src/ui/privateCopies.ts`), plus a clear sentence: "This delivery could not be applied. Showing it does not apply it."
  - **Dismiss** — calls `dismissDelivery(item, seq)` and refreshes the list. It must be labeled to make the consequence explicit: "Dismiss delivery (the change is not applied)".
- `sessionScreens.ts`'s recovery lists are built from callbacks — match the existing `Flow`/`ListModal` structure exactly (read `ui/flow.ts` usage first).

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 4: Tests

In `plugin/test/engine/vault.test.ts` (it already covers the InvalidPath retention case at ~line 147, "a path admission failure preserves the sealed delivery" — find and read it first):
1. Extend or add: after the poison-frame case, call `dismissDelivery` and assert the `unreadable/` row and the `in/` row are both gone; then simulate a reconnect (the harness has a pattern for status cycling) and assert the frame is **not** re-delivered (the cursor is no longer clamped — assert the cursor value directly through the db if the harness exposes it, or assert no second `problem` callback).
2. A case where `dismissDelivery` is called with a mismatched (item, seq) — it throws and removes nothing.

**Verify**: `cd plugin && npm test` → all pass including the two new cases.

## Test plan

Covered in Step 4. The structural pattern for the poison-frame setup already exists in `vault.test.ts:147` — reuse its fixture builder.

## Done criteria

- [ ] `cd plugin && npx tsc -noEmit && npm test` pass, including the new cases
- [ ] `grep -n "recoverUnreadable" plugin/src -r` → definition + at least one UI caller (no longer dead)
- [ ] `item.ts:receive` has a final `else` clearing `attempt.sending`
- [ ] The dismissal path removes both rows and nothing else; no silent skip path was added anywhere
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The quarantined frame at `unreadable/<item>/<seq>` does not carry enough of the head to rebuild the inbox key (verify `inbox(wire)` compiles and the test in Step 4-1 passes; if the stored head lacks `item`/`seq` fields, the quarantine write at `:593-594` must be consulted — it stores `frame`, which is a full `Head`).
- The missing-files screen cannot host the section without restructuring (then put the section in `sessionScreens.ts`'s own recovery list instead — but never create a new top-level modal without reporting first).
- `SessionScreens`/`missing.ts` structure has drifted from the description.

## Maintenance notes

- The escape is deliberately two-step (show, then dismiss) — do not merge it into one click; dismissal skips an unapplied change and must be a deliberate act.
- Plan 016 (reconnect sweep) builds on the same drain/publish code — land this first.
- Reviewer: confirm no code path removes an inbox row without either successful adoption or user-approved dismissal.
