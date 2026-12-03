# Plan 011 (revised): Undeliverable frames quarantine once after three honest cycles

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/engine/client/vault.ts plugin/src/engine/item.ts plugin/src/session.ts plugin/src/ui plugin/test/engine/vault.test.ts`
> If any in-scope file changed since this plan was written, compare the "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

> **Revision note**: This plan was rewritten on 2026-12-03 by owner ruling (recorded in the coordination repo's `decisions-2026-12-03.md`). The original design kept the never-skip rule absolute and required a human to dismiss each poison row through new UI. The adopted principle is simpler and stronger: **a delivery that cannot be applied after three honest connection cycles quarantines once** — the sealed head stays locally, the cursor advances, one notice is emitted, and recovery stays one click away in the existing screens. The engine stops the replay wedge by itself; no user action is required to stop the battery drain.

## Status

- **Priority**: P1 — the highest-impact correctness finding of the audit, now simpler than originally planned
- **Effort**: M
- **Risk**: MED — this deliberately changes the delivery philosophy from "never skip anything" to "never silently skip anything"; the quarantine must be a recorded, recoverable event, never a quiet drop
- **Depends on**: plan 013/014 landing first (same file: `plugin/src/session.ts`)
- **Category**: bug
- **Planned at**: commit `10c8932`, 2026-12-03 (revised same day)

## Why this matters

One corrupt, hostile, or invalid-path **tip** frame (the newest of its incarnation, so no successor can supersede it) makes **every reconnect replay the entire vault stream from that sequence onward, forever**: the connection's `cursor()` clamps below every retained inbox row, the drain re-attempts and re-fails each cycle, and `retryItem` cannot clear it. On a phone this is every offline/online flap. The engine already quarantines InvalidPath frames to a local `unreadable/` store — but the inbox row is retained, so the clamp stays. The fix honors the constitution's Invariant 1 (never lose an edit) by keeping the sealed head locally and the Worker's version retention (1 per 10 minutes, 7-30 days) server-side, while ending the infinite replay: after three honest cycles, the frame is *quarantined once*, not skipped silently.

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
  The clamp reads only `in/` rows — removing a row frees the cursor with no other change.
- `:561-607` — `drain()`: success removes the inbox row (`:578`); a same-incarnation higher-rev successor removes older rows (`:580-584`); on failure the row is retained, `failed.add(item)`, and an `InvalidPath` frame is quarantined to `this.prefix+"unreadable/"+item+"/"+frame.seq` storing the full wire `Head` (`:593-594`). The catch breaks the loop only on `TooLarge` (`:588`).
- `:183` — `failed.clear()` on every `"connecting"` status; `this.generation` increments in the same branch (`:181`) — **this is the honest-cycle counter source**.
- `:609-615` — `recoverUnreadable(item, seq)`: reads the quarantined wire head, verifies coordinates, returns `this.codec.recoverContent(wire, n=>this.chunk(n))`. **Zero callers** (grep-verified) — this plan wires it.
- `:428` — `inbox(h) = this.prefix+"in/"+h.item+"/"+h.seq.toString().padStart(16,"0")`.
- `plugin/src/engine/item.ts:369-391` — `receive()` handles: `ok`; refused-with-newer-head; `attempt.sending && reason==='path'`; `reason==='epoch' && p.epoch!==current`. No final else — an unmatchable refusal leaves the attempt silently `sending`.
- `plugin/src/engine/item.ts:125-129` — `check()` throws on incarnation mismatch (`'mismatched item header'`) — the other deterministic poison class.
- The notice channel: `plugin/src/app/main.ts:521-527` maps session notices (`clash`, `restored`, `delete-dropped`, `name-taken`, `identity-changed`) to user text; a new type must be added there and in the engine's notice union (find where the union is declared — grep `'name-taken'` in `plugin/src`).
- The recovery screens to extend: `plugin/src/ui/missing.ts` (driven through `SessionScreens.openMissing()`) — the natural home for a "Kept for review" section.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |
| Targeted | `cd plugin && npm test -- --test-name-pattern "quarantine|unreadable|poison"` | new tests pass |

## Scope

**In scope**:
- `plugin/src/engine/client/vault.ts` (the quarantine record, counting, cursor release, listing/drop methods)
- `plugin/src/engine/item.ts` (the final `else` only)
- `plugin/src/session.ts` (pass-throughs, next to the existing client delegations)
- `plugin/src/ui/missing.ts` and/or `plugin/src/ui/sessionScreens.ts` (the "Kept for review" section)
- `plugin/src/app/main.ts` (one new notice-type label, if you use the notice union)
- `plugin/test/engine/vault.test.ts` (new tests)

**Out of scope**:
- The cursor clamp itself — it stays; quarantine releases it by removing the clamping *row*, not by changing the rule.
- `drain()`'s success-path semantics and `retryItem`.
- Any server change (the Worker cannot validate sealed paths; by design).
- `exportRemovedNotes`, private-copies flows (read-only reuse at most).

## Git workflow

Branch: continue on the branch your worktree was created with. Commit per step; plain imperative subjects; never push.

## Steps

### Step 1: Close the `receive()` no-op (unchanged from the original plan)

In `item.ts:369-391`, add a final `else` inside the transaction after the `epoch` branch:
```ts
else attempt.sending = false; // An answer with no matching branch: never resend blindly; the next prepare() re-decides.
```
No new notice type here.

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 2: Version the quarantine record and count honest cycles

Change the `unreadable/<item>/<seq>` record from a bare wire `Head` to:
```ts
type Quarantined = { head: Head; failures: number; lastGeneration: number };
```
Read-tolerantly: a legacy bare `Head` (from installs predating this change) parses as `{ head: <record>, failures: 1, lastGeneration: -1 }` — conservative, it still needs two more honest cycles.

In `drain()`'s catch (`:587-596`), define the **quarantine-class** errors narrowly and explicitly:
- `InvalidPath` (existing quarantine write);
- the incarnation-mismatch error thrown by `item.ts:check()` (match by error identity if exported, else by its message text `'mismatched item header'` — prefer adding an exported error class in `item.ts` and matching with `instanceof`).
Everything else (`TooLarge`, `MissingOpening`, `ChunkStoreFailure`, network-shaped failures) keeps today's retention behavior exactly — those are transient or already handled.

For a quarantine-class failure of frame `f`:
1. Read-or-create the `unreadable/` record for `(item, f.seq)`.
2. If `record.lastGeneration !== this.generation`: `record.failures++`, `record.lastGeneration = this.generation`, persist. (`this.generation` increments on every reconnect at `vault.ts:181`; same-cycle retries do not double-count.)
3. If `record.failures >= 3`: remove the inbox row (`this.db.update(this.inbox(f),()=>({remove:true,result:undefined}))`), keep the quarantined record, call `this.adapter.problem(item, Error("A delivery for this item could not be applied; it is kept for review in Ownsync"))` **once** (guard with a flag inside the record, e.g. set `failures` to `-1` as a "noticed" marker, so a later cycle does not re-notify), and let the drain loop continue to later frames.
4. Below 3 failures: today's behavior (row retained, `failed.add(item)`).

Record the principle as a comment at the quarantine site, quoting it: *"A delivery that cannot be applied after three honest connection cycles quarantines once: sealed head kept locally, Worker retention keeps it re-fetchable, cursor advances, one notice — never a silent skip."*

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 3: Surface and resolve quarantined deliveries

- `vault.ts`: add `async quarantinedDeliveries(): Promise<{item:string;seq:number}[]>` (list `unreadable/` keys) and `async dropQuarantined(item:string,seq:number)` (remove the record only — the inbox row is already gone at quarantine time). `recoverUnreadable` (existing) provides the content.
- `session.ts`: pass-throughs, next to the existing client delegations (find `review`/`ids` for the pattern).
- In the missing-files screen (`plugin/src/ui/missing.ts` via `SessionScreens`), add a "Kept for review" section (empty unless the listing returns rows) with exactly two actions per row:
  - **Show** — `recoverUnreadable(item, seq)`; display read-only with a Copy button (model on the private-copies review modal, `plugin/src/ui/privateCopies.ts`) and the sentence "This delivery could not be applied. Showing it does not apply it."
  - **Drop record** — `dropQuarantined(item, seq)`; label states the consequence: "Drop the kept copy (the content will no longer be recoverable here)".
- A new notice type is optional: if the `adapter.problem` message of Step 2 is clear enough, skip the notice-union change (minimalism is part of this revision's intent). If you do add one, keep it to one label in `main.ts`'s map.

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 4: Tests

In `plugin/test/engine/vault.test.ts` (the InvalidPath retention case at ~line 147 — "a path admission failure preserves the sealed delivery" — is the fixture to extend):
1. A poison InvalidPath tip frame: after cycles 1 and 2, the inbox row is retained (replay still happens); after cycle 3, the inbox row is gone, a quarantined record exists, the problem callback fired once, and a simulated reconnect delivers nothing for that seq (cursor unclamped).
2. Same-cycle retries do not burn the budget: three failed drains within one `generation` leave `failures` at 1.
3. Transient `MissingOpening` never counts (frame still retained after 3+ cycles).
4. `recoverUnreadable` on the quarantined record still returns the content; `dropQuarantined` removes it.
5. A legacy bare-`Head` record (hand-seeded) parses conservatively and needs two more cycles.

**Verify**: `cd plugin && npm test` → all pass including the new cases.

## Test plan

Covered in Step 4. The structural pattern for the poison-frame fixture already exists in `vault.test.ts:147`; reuse its builder.

## Done criteria

- [ ] `cd plugin && npx tsc -noEmit && npm test` pass, including the new cases
- [ ] Three honest cycles quarantine a deterministic poison frame; the inbox row is released and reconnect no longer replays it
- [ ] Transient failures (`MissingOpening`, `TooLarge`, chunk-fetch) never count toward quarantine
- [ ] The quarantined record keeps the sealed head and is recoverable (`recoverUnreadable` wired, tested) and droppable via the recovery screen
- [ ] One problem/notice per quarantined delivery, never per cycle
- [ ] `item.ts:receive` has the final `else`
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The quarantined record's stored `Head` lacks fields needed by `recoverUnreadable`'s coordinate checks (it stores the full frame today — `:593-594` writes `frame`).
- You find a deterministic poison class beyond the two named (InvalidPath, mismatched-incarnation) — do not widen the class unilaterally; report it and leave it on today's retention behavior.
- Existing reconnect/replay tests fail after the change in a way that asserts *retention of a poison row* rather than replay mechanics — report the test name; the owner ruled for quarantine-once, but a pinned contrary test means the plan's model of a specific fixture is wrong, not the test.
- `item.ts:check()`'s mismatch error cannot be matched cleanly (no exported class, unstable message) — add the exported error class; if that proves entangled, STOP and report.

## Maintenance notes

- The quarantine-class set is deliberately minimal; widening it is an owner decision each time (the class defines what the engine gives up re-applying automatically).
- Plan 016 (reconnect sweep gating) builds on the same drain path — land this first.
- The three-cycle constant is recorded in the decision (`decisions-2026-12-03.md` in the coordination repo); changing it is a policy change, not a tune-up.
- Reviewer: confirm no code path removes an inbox row except successful adoption, successor supersession, or the three-cycle quarantine.
