# Plan 009: Page the engine versions listing like every other listing

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- server/src/itemsWire.ts server/src/items.ts plugin/src/engine/client/vault.ts server/src/itemsCodec.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S–M (touches both sides of the wire; backward compatibility is required)
- **Risk**: LOW–MED (protocol addition; the old single-turn path must keep working for plugins older than this change)
- **Depends on**: none
- **Category**: security (DoS surface) / perf
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

`versions` is the only engine read with no paging: every row for one item streams in a single synchronous turn (`itemsWire.ts:66-67`). Clash rows are never auto-pruned (`server/src/items.ts` — `expiredVersion` returns false for `"clash"`), so an authenticated member can accumulate a very large `engine_versions` row set for one item (bounded only by the 100k-rows/day cap) and then request it, monopolizing the Durable Object's CPU. `since` and the clash listing already have the row/byte-capped page pattern; this plan gives `versions` the same.

## Current state

- Server, `server/src/itemsWire.ts:66-67`:
  ```ts
  case "versions": for (const v of store.versions(f.item, io.recovery)) io.send({ t: "versionInfo", ...v });
      return io.send({ t: "versionsDone", item: f.item });
  ```
- The paged precedents: clash pages at `itemsWire.ts:29-38` (rows/bytes budget, cursor in the reply), `since` at `itemsWire.ts:53-65`.
- Client, `plugin/src/engine/client/vault.ts:746-752`:
  ```ts
  versions(item:string){
      const rows:VersionInfo[]=[];
      return this.query("versions/"+item,{t:"versions",item},f=>{
          if(f.t==="versionInfo")rows.push(f);
          if(f.t==="versionsDone")return {result:rows};
      });
  }
  ```
- Client call sites of `versions()`: `vault.ts`'s own `version()` (single-row, unaffected) and the recovery/history UI listing (via `session` → find with `grep -n "versions(" plugin/src`).
- Fleet reality: 0.2.6 clients are refused at the gate; every live plugin is 0.2.7+, but during rollout an **old plugin can face a new Worker**, so the old single-turn behavior must remain the default when the request carries no cursor.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Server typecheck/tests | `cd server && npm run typecheck && npm test` | exit 0 / all pass |
| Plugin typecheck/tests | `cd plugin && npx tsc -noEmit && npm test` | exit 0 / all pass |
| Wire codec type shared | `grep -n "versions" server/src/itemsCodec.ts` | shape definitions to extend |

## Scope

**In scope**:
- `server/src/itemsCodec.ts` (request shape gains an optional `after` field)
- `server/src/itemsWire.ts` (the `versions` case)
- `server/src/items.ts` (`versions()` gains an `after` cursor parameter — read its current signature first)
- `plugin/src/engine/client/vault.ts` (`versions()` loops pages)
- `server/test/items.test.ts` or the items-suite file that covers versions (new paging test)

**Out of scope**:
- The single-row `version` request — unchanged.
- Any change to clash listing, `since`, or pruning policy (clash rows staying forever is a separate owner decision).
- `engine_versions` schema.

## Git workflow

Branch `plan/009-versions-paging`. Commit per step; plain imperative subjects; never push.

## Steps

### Step 1: Server — accept an optional cursor, page under the same budgets

- In `itemsCodec.ts`, extend the `versions` client frame with an optional `after?: number` (the row `n`/cursor you choose — read how clash pages key their cursor and use the same style; likely the version's `rev,n` or a row id).
- In `items.ts`, give `versions(item, recovery)` an optional `after` filter so rows resume strictly after the cursor, ordered as today.
- In `itemsWire.ts`, replace the single-turn loop with: stream rows while under the same row/byte budget used by the clash listing (reuse the constants), then either send `versionsDone` (complete) or a new `versionsMore {item, after}` frame carrying the resume cursor. **Critical**: when the request has **no** `after` field (old plugin), keep today's exact behavior — the full single-turn stream and `versionsDone` — so old clients are unaffected. Add `versionsMore` to the server frame encoder table following the existing entry pattern.

**Verify**: `cd server && npm run typecheck` → exit 0.

### Step 2: Server test

Extend the items-suite test covering `versions` (grep for `versionsDone` in `server/test/`): with more rows than one page's budget, a cursor-carrying request gets `versionsMore` until `versionsDone`; a no-cursor request gets everything in one turn (old behavior preserved).

**Verify**: `cd server && npm test` → all pass.

### Step 3: Client — loop pages, and only with a cursor request

In `vault.ts`, update `versions()` (lines 746-752): send `{t:"versions",item,after}` (absent on the first request); in the reply handler, accumulate `versionInfo` rows; on `versionsMore` re-send with the new cursor; on `versionsDone` resolve. The `query` dedupe key `"versions/"+item` stays. Frame types: add `versionsMore` to the client's `Frame` union import (type comes from `server/src/itemsCodec`).

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0; `cd plugin && npm test` → all pass (engine tests use the real codec, so a mismatch would surface).

## Test plan

- Server paging test (Step 2), modeled on the clash-page tests in the same file.
- No new plugin unit test is required if the engine suite's existing versions/history flows still pass; if `plugin/test/engine/vault.test.ts` has a versions listing case, it already exercises the new loop end-to-end through the shared codec.

## Done criteria

- [ ] `cd server && npm run typecheck && npm test` pass
- [ ] `cd plugin && npx tsc -noEmit && npm test` pass
- [ ] A cursor-carrying `versions` request is capped per turn (test proves `versionsMore`)
- [ ] A no-cursor request streams exactly as before (test proves old behavior)
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- `store.versions()`'s signature or the clash-page cursor style differs materially from the description.
- You find a third consumer of the `versions` frame besides the recovery UI (grep both sides) — report before changing the shape.
- The codec tables in `itemsCodec.ts` cannot express the new frame without renumbering existing codes (codes are wire-visible; adding at the END of the code space is fine, renumbering is not).

## Maintenance notes

- The no-cursor single-turn path can be deleted once every deployed plugin is ≥ the version shipping this change (the Worker auto-updates ahead of plugins by 3 days — check the rollout before removing).
- If clash rows ever get a retention policy, revisit whether paging is still needed; it likely stays as cheap insurance.
