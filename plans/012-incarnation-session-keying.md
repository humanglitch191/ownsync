# Plan 012: Key LocalItem sessions by (item, incarnation) — investigate, then fix if the hazard is real

> **Executor instructions**: This plan is investigation-first. Do NOT change engine code until Step 1's repro test demonstrates the hazard. If the repro cannot be produced after a genuine attempt, close the plan as REJECTED with your evidence. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/engine/client/vault.ts plugin/src/engine/item.ts plugin/src/engine/client/localItem.ts plugin/src/import plugin/test/engine`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S for the investigation; S–M for the fix if confirmed
- **Risk**: MED — touches session lookup used by every publish/drain path
- **Depends on**: none (but informs plan 011's poison-row family)
- **Category**: bug (structural, unconfirmed reachability)
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

`VaultClient.sessions` maps **item id** → LocalItem, while durable storage rows and wire frames are keyed by **(item, incarnation)**. If two incarnations of one item id ever coexist locally (import/move replay, restored backup), `storedState` picks an arbitrary row and frames for the "wrong" incarnation get routed to a session whose `check()` throws — seeding exactly the permanent poison rows that plan 011 mitigates. The server enforces one incarnation per item id, and ids are fresh UUIDs, so likelihood is LOW — but the consequence is a wedged item.

## Current state

- `plugin/src/engine/client/vault.ts:70` — `private sessions = new Map<string,Promise<Local>>()` (item id key).
- `:217-218` — `open()` dedupes on `h.item` alone.
- `:248-251` — `storedState(item, key?)`: when no key given, `key ??= (await this.db.keys('item/'+JSON.stringify([this.codec.vault,item]).slice(0,-1)+','))[0]` — **`[0]`, an arbitrary incarnation** if two rows exist.
- `:489-492` — `openCurrent` reads the exact `(item, inc)` row for epoch flooring.
- `plugin/src/engine/item.ts:125-129` — `check()` throws on incarnation mismatch.
- `plugin/src/engine/item.ts:399` — `advance`'s early guard checks rev/epoch only, so a higher-rev different-incarnation head reaches `check()` and throws.
- `server/src/items.ts:148` — the server refuses differing-incarnation puts with reason `"rev"` **and the current head attached**; `vault.ts:456-468` stores that head in the inbox **before** `local.receive` throws on the inc check — the poison-row seeding path.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |
| Targeted repro | `cd plugin && npm test -- --test-name-pattern incarnation` | repro outcome (see Step 1) |

## Scope

**In scope** (fix steps only run if the repro confirms):
- `plugin/src/engine/client/vault.ts`
- `plugin/test/engine/vault.test.ts` (the repro test, which stays as a regression test if the fix lands)

**Out of scope**:
- `plugin/src/import/**` — do not "fix" the import to avoid the state; the engine must tolerate it.
- Server incarnation enforcement (already correct).

## Git workflow

Branch `plan/012-incarnation-keying`. Commit the repro test separately from any fix; plain imperative subjects; never push.

## Steps

### Step 1: Attempt the repro

Write a test in `plugin/test/engine/vault.test.ts` (model on the existing refused-head cases — grep `refused` in that file for the fixture style):
1. Create an item; get it to a settled state with incarnation A.
2. Directly write a second stored row for the same item id with a different incarnation B and a **higher** revision (use the harness's direct-db access the way the existing tests seed state).
3. Deliver a wire frame for incarnation B with a revision higher than the stored A row, and observe: which row does `storedState` pick, and does `drain` end with `check()` throwing (the poison behavior) or a clean open of incarnation B?

**Interpretation**: if the frame routes to a mismatched session and throws, the hazard is CONFIRMED → continue to Step 2. If the engine handles it cleanly (e.g. `open()` is always called with the frame's own head, making the stored-row ambiguity irrelevant), write one paragraph in your report explaining which invariant makes it safe, mark this plan REJECTED, and keep the test only if it documents real behavior.

**Verify**: the test runs and its outcome is recorded either way.

### Step 2 (only if confirmed): Key sessions by (item, inc) and resolve `storedState` deterministically

- Change `sessions` to `Map<string,Promise<Local>>` keyed by `` `${item}/${incarnation}` `` (a composite string is fine; keep it private). Update `open()`'s dedupe (`:217-218`) and every `this.sessions.get(...)` site (grep `sessions.get` — including `itemStatus`, `publish`, `retryItem`, `storedItem`).
- In `storedState` (`:248-251`), when multiple rows exist, resolve the row whose parsed `[vault, item, inc]` matches the incarnation the caller is asking about; callers that have no incarnation (settings-tab lookups by item id) may keep picking `[0]` **only if** Step 1 showed such lookups cannot feed frames. If the refused-head path (`:456-468`) can store an other-incarnation head in the inbox, add the same-incarnation check there *before* the inbox write, and route the mismatch to a `problem()` report instead (never a silent drop — the frame stays quarantined per plan 011's pattern if that plan has landed).

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 3: Full regression

**Verify**: `cd plugin && npm test` → all pass, including the import/move suites (`test/import/opening.test.ts` exercises multi-row scenarios) and the Step-1 test.

## Test plan

The Step-1 repro doubles as the regression test. Additionally run the whole `test/import/` family — it is the only realistic producer of multi-incarnation rows.

## Done criteria

Either REJECTED path:
- [ ] One-paragraph evidence note in the report; `plans/README.md` row marked REJECTED with that rationale
Or fix path:
- [ ] `sessions` keyed by the composite; `storedState` resolves incarnation deterministically
- [ ] `cd plugin && npx tsc -noEmit && npm test` pass
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The composite-key change forces changes in more than `vault.ts` (i.e. other modules read `sessions`) — report the blast radius before proceeding.
- The import/move suites fail after the change in a way that reveals the two-incarnation state is *load-bearing* somewhere — STOP and report; the engine's intended semantics for reincarnation must come from the owner, not from this plan.

## Maintenance notes

- If REJECTED: record in `plans/README.md`'s rejected list so nobody re-audits this without new evidence.
- If fixed: the refused-head inbox write now guards incarnation — any future frame type that stores heads must repeat that guard.
