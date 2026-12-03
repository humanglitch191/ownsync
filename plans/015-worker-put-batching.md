# Plan 015: Batch the Worker's per-chunk size queries into one IN-list per put

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- server/src/items.ts server/test`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW — read-only size aggregation; the refusal must still name the first missing id in the original order
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

Every engine `put` runs one SQL probe per chunk of the content — and again for every kept clash copy — inside a single synchronous `transactionSync`. `MAX_MARK = 1024` chunks per item (`server/src/wire.ts`), so a ~100 MB attachment costs ~100 sequential indexed queries per put (×1+keep copies) on the Worker's synchronous CPU budget. The ids are already in hand; one batched `IN`-list per ≤999 ids collapses the loop to O(chunks/999) queries.

## Current state

`server/src/items.ts:128-139` and `:241-244` (verbatim at HEAD):
```ts
private size(c: Content, file: boolean) {
    if (!c.head.length || c.head.length > MAX_ENVELOPE || c.chunks.length > MAX_MARK) throw new ContentTooLarge();
    let size = 0;
    for (const id of c.chunks) {
        const r = this.chunkSize(id);
        if (!r) throw new MissingChunk();
        size += r.size;
    }
    if (file && size > FILE_BYTES + CHUNK_OVERHEAD * c.chunks.length) throw new ContentTooLarge();
    return size + c.head.length;
}
private chunkSize(id: string) {
    return this.query<{ size: number }>("SELECT length(sealed) size FROM engine_chunks WHERE id=?", id)[0]
        ?? (this.moved ? this.query<{ size: number }>("SELECT length(envelope) size FROM chunks WHERE name=unhex(?)", id)[0] : undefined);
}
```
Callers: `put` (main content) and `keptSizes` (`items.ts:152` — `Array.from(p.keep, c => this.size(c, true))`), plus wherever `size()` is called during snapshot sealing (grep `this.size(` first and enumerate).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Server typecheck | `cd server && npm run typecheck` | exit 0 |
| Server tests | `cd server && npm test` | all pass (the items suite covers put refusals and size accounting) |

## Scope

**In scope**:
- `server/src/items.ts` (the `size`/`chunkSize` pair and their internal callers)

**Out of scope**:
- `server/src/itemsWire.ts`, `itemsCodec.ts`, the wire format.
- Any change to `MAX_MARK`, `FILE_BYTES`, or refusal reasons/semantics.
- `snapshots.ts`.

## Git workflow

Branch `plan/015-put-batching`. Single commit; plain imperative subject; never push.

## Steps

### Step 1: Add a batched size lookup that preserves per-id resolution

Add a private method:
```ts
private chunkSizes(ids: string[]): Map<string, number> {
    const found = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 999) {
        const batch = ids.slice(i, i + 999);
        const rows = this.query<{ id: string; size: number }>(
            `SELECT id, length(sealed) size FROM engine_chunks WHERE id IN (${batch.map(() => "?").join(",")})`, ...batch);
        for (const r of rows) found.set(r.id, r.size);
    }
    if (this.moved) {
        const missing = ids.filter(id => !found.has(id));
        for (let i = 0; i < missing.length; i += 999) {
            const batch = missing.slice(i, i + 999);
            const rows = this.query<{ name: ArrayBuffer; size: number }>(
                `SELECT name, length(envelope) size FROM chunks WHERE name IN (${batch.map(() => "unhex(?)").join(",")})`, ...batch);
            for (const r of rows) found.set([...ids].find(id => /* match by unhex(id) === name */ false) ? ... );
        }
    }
    return found;
}
```
**Important — do not copy that sketch blindly**: the legacy `chunks` table keys by BLOB name (`unhex(?)`), so matching rows back to string ids requires comparing `hex(r.name)` against the batch's ids. Read how `query` binds parameters (its `...args: unknown[]` style) and implement the legacy leg as: query with `unhex(?)` per batch id, then for each returned row find the id via `hex(r.name)`. Simpler alternative if it measures cleaner: loop the legacy misses one-by-one (they only occur for moved vaults' legacy chunks, which are rare) — a per-id fallback for the legacy table is acceptable; the primary `engine_chunks` leg must be batched.

### Step 2: Rewrite `size()` to use the map

```ts
private size(c: Content, file: boolean) {
    if (!c.head.length || c.head.length > MAX_ENVELOPE || c.chunks.length > MAX_MARK) throw new ContentTooLarge();
    const sizes = this.chunkSizes(c.chunks);
    let size = 0;
    for (const id of c.chunks) {
        const s = sizes.get(id);
        if (s === undefined) throw new MissingChunk();
        size += s;
    }
    if (file && size > FILE_BYTES + CHUNK_OVERHEAD * c.chunks.length) throw new ContentTooLarge();
    return size + c.head.length;
}
```
The first-missing-id semantics are preserved because the loop walks `c.chunks` in the original order and throws at the first absent id. Delete the now-unused `chunkSize` **only if** the grep shows no other callers; if `snapshotPut` (which already uses a `json_each` join at `items.ts:294-299`) or anything else calls it, keep it for those sites.

**Verify**: `cd server && npm run typecheck && npm test` → all pass. The refusal tests (`server/test/itemsRefusal.test.ts`, `items.test.ts` missing-chunk cases) prove both the MissingChunk behavior and the size accounting.

## Test plan

- Existing tests are the net (missing-chunk refusals, ContentTooLarge, put accounting). If none of them cover a >999-chunk content (unlikely — fixtures are small), add one to `items.test.ts` with 1000+ fake chunk rows asserting a complete put succeeds and a mid-list hole throws.

## Done criteria

- [ ] `grep -n "chunkSize(" server/src/items.ts` → no per-chunk loop inside `size()` (a retained helper for other callers is fine)
- [ ] `cd server && npm run typecheck && npm test` pass
- [ ] `git status` shows only `server/src/items.ts` (+ possibly one test file) modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The DO sqlite binding style rejects long `IN` lists (test with the 999 batch; if the harness errors, lower the batch size until it passes and note it).
- Any items-suite test fails on size accounting — the map must be exact, not approximate; report if a fixture reveals a semantic you missed (e.g. duplicate ids in `c.chunks` — a duplicate id must count twice; the map handles this since the loop adds per occurrence).

## Maintenance notes

- The 999 batching constant matches SQLite's default parameter cap; if the platform raises it, this still works — do not "optimize" the constant upward without a test at that size.
- Reviewer: the duplicate-id case (same chunk referenced twice in one content) must sum twice — confirm in the fixture if one exists.
