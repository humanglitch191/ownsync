# Plan 014: Index the paths map so relay, presence, and attachment reads stop scanning every entry

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/session.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW (pure index duplication; risk is a missed maintenance site, which the done-criteria grep guards)
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

`pathOf(item)` does a linear scan over the whole `paths` map — and it sits in the hottest path the plugin has: every incoming live keystroke/presence frame from a peer (`session.ts:58`), every presence announcement (`:50-56`), every `changed` callback, and every status-panel row. `readAttachment` does the same per attachment lookup in the publish path (`vault.ts` calls it via `adapter.readAttachment`). On a 30K-note vault, every remote keystroke pays a 30K-entry scan.

## Current state

- `plugin/src/session.ts:127` — `pathOf(item:string){for(const loc of this.paths.values())if(loc.item===item)return loc.path}`
- `plugin/src/session.ts:50-56` — `presenceDetails` calls `this.pathOf(id)` per announcement.
- `plugin/src/session.ts:57-70` — the `relay` callback calls `this.pathOf(id)` per incoming frame.
- `plugin/src/session.ts:73-80` — `readAttachment` scans `this.paths.values()` matching `loc.disk` with `equal(loc.disk,ref)` (a `{hash,size}` comparison for non-string values) plus a `stat` size check.
- The map is maintained wherever `this.paths` is mutated — `session.ts:154-158`'s `move()` is the primary writer; **grep `this.paths.set\|this.paths.delete\|this.paths.clear` before editing and enumerate every site** (expect a handful: initial enrollment, move, delete).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |

## Scope

**In scope**:
- `plugin/src/session.ts` (two private index maps + their maintenance + the three readers)

**Out of scope**:
- `vault.ts` (the caller; its interface is unchanged).
- The `paths` map itself — it stays the source of truth; the indexes are shadows.
- `itemAt(path)` — already a map lookup, fine.

## Git workflow

Branch `plan/014-path-indexes`. Single commit; plain imperative subject; never push.

## Steps

### Step 1: Add and maintain `byItem` (item → path)

Add `private byItem=new Map<string,string>();`. At **every** `this.paths` mutation site found by the grep above, update `byItem` in the same statement block: `set(path, loc)` → `byItem.set(loc.item, path)`; delete → `byItem.delete(loc.item)`; clear → `byItem.clear()`. Then:
```ts
pathOf(item:string){return this.byItem.get(item)}
```

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 2: Add and maintain `byDisk` (hash:size → path) for attachment reads

`readAttachment` matches locations whose `loc.disk` is a non-string Value equal to `ref` (hash + size). Add `private byDisk=new Map<string,string>();` keyed by `` `${hash}:${size}` `` — populate it only for locations whose `disk` is a non-string value (read how `disk` is typed in the loc type; the `equal` helper is in `session.ts`'s imports — check where it comes from and use the same fields). Maintain it at the same mutation sites (a `loc.disk` can also change without the loc moving — grep for `\.disk=` assignments and maintain there too; enumerate them). Then:
```ts
readAttachment:async ref=>{
    const cached=this.byDisk.get(`${ref.hash}:${ref.size}`);
    const loc=cached!==undefined?this.paths.get(cached):undefined;
    if(cached!==undefined&&(!loc?.path||!loc.disk||!equal(loc.disk,ref)))return this.scanForAttachment(ref); // stale shadow: fall back once
    ...
}
```
Keep the original scan as the fallback `scanForAttachment` (do not delete it) — a stale shadow entry must degrade to today's behavior, not to a wrong answer. The `stat` size check and `files.read` tail of the method stay identical.

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 3: Regression

**Verify**: `cd plugin && npm test` → all pass; the engine suite (`test/engine/vault.test.ts`) exercises attachment reads and relays end-to-end through the shared harness, so an index bug surfaces there.

## Test plan

No new test file required — the engine suite covers attachment read paths and presence relays. If you can cheaply add a unit case in the suite that moves an item (rename) and asserts `pathOf` returns the new path and `readAttachment` still finds the attachment, do so.

## Done criteria

- [ ] `pathOf` is a single map lookup (grep shows no loop)
- [ ] `readAttachment` is index-first with the scan retained as fallback
- [ ] Every `this.paths` mutation site found by the grep also maintains both indexes (list them in the commit message)
- [ ] `cd plugin && npx tsc -noEmit && npm test` pass
- [ ] `git status` shows only `plugin/src/session.ts` modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The grep finds a `paths` mutation site inside code too tangled to update atomically (e.g. a bulk rebuild during enrollment) — for bulk sites, rebuilding the indexes wholesale at the end of that block is acceptable; per-entry maintenance inside a hot loop is not required.
- `loc.disk` semantics are richer than hash+size (read `equal()`'s definition first; if string disks also participate in `readAttachment`, report — the audit found the scan skips `!loc.disk`, implying only non-string disks matter).
- Any engine test fails after the change — do not adapt tests; report the failing interaction.

## Maintenance notes

- The indexes are shadows; any future `paths` writer must maintain them — add one line to AGENTS.md (or note it in the commit message if AGENTS.md is absent).
- If `readAttachment`'s fallback scan ever fires in practice (log or assert in dev), the shadow maintenance has a bug — fix the maintenance, never delete the fallback.
