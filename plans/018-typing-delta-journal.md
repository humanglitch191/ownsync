# Plan 018: Persist typing drafts as base + deltas instead of the whole document per keystroke

> **Executor instructions**: This is the most delicate performance plan in the set. Follow it step by step, keep `plugin/test/adapter/typing.test.ts` green after every step, and honor the STOP conditions strictly — crash-recovery correctness is the entire point of the code you are changing. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/adapter/typingCopy.ts plugin/src/session.ts plugin/test/adapter/typing.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P3 (real cost, but the risk/reward is the weakest of the perf set)
- **Effort**: M
- **Risk**: MED — the store exists to survive crashes mid-typing; any reconstruction bug is silent data loss at the worst moment
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

Each typing drain cycle serializes the **whole document** (`p.doc.toString()`) and writes it to IndexedDB with `durability:'strict'` — in a 1 MB note that is ~1 MB of serialization plus a flushed IDB put per write cycle, sustained while typing, on phones. The same store already reconstructs text from spans in its `offers()` path, so storing a base text plus composed deltas and rebuilding on read fits the existing architecture.

## Current state

(Read `plugin/src/adapter/typingCopy.ts` in full before starting — the audit's evidence:)
- `:36` — `TypingStore.update` opens a fresh readwrite transaction with `durability:'strict'`; `:41-51` — `drafts.put(draft, ...)` stores the whole text.
- `:145-157` — the drain cycle: `p.doc.toString()` then `store.write(...)`; coalesced only while a previous write is in flight (`:140-144`).
- `:132` — the remote-edit path does a double full-doc stringify plus `spans(live.toString(), ref.toString())` word-diff per remote frame (independent of this plan; **do not touch it** — it is correctness-load-bearing).
- `plugin/src/session.ts:496-502` — the ViewPlugin calls `copy.track(tr)` per keystroke transaction.
- Consumers of the store: `savedCopies()` / `typingOffers()` (via `session.savedTypingCopies()`, used by the leave/removed-device export flows) and the recovery screen's unsaved-typing list — all of which go through the merge/`spans` machinery.
- The characterization net: `plugin/test/adapter/typing.test.ts` covers drain, recovery, remote-track, and offer reconstruction — it is strong; rely on it.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |
| Targeted (run after EVERY step) | `cd plugin && npm test -- --test-name-pattern typing` | all typing tests pass |

## Scope

**In scope**:
- `plugin/src/adapter/typingCopy.ts` (the persisted record shape and its writers/readers)
- `plugin/test/adapter/typing.test.ts` (new reconstruction cases)

**Out of scope**:
- The remote-track `spans()` path (`:129-135`).
- `TypingStore`'s transaction/durability settings (the strict durability stays — crash safety is the point).
- The ViewPlugin's `track` call sites in `session.ts`.

## Git workflow

Branch `plan/018-typing-journal`. Commit per step; plain imperative subjects; never push.

## Steps

### Step 1: Change the persisted record to base + delta log

New per-draft record shape (versioned, migration-aware):
```ts
type StoredDraft = { v: 2; base: string; deltas: unknown[] } | { v: 1; text: string };
```
- On first write for a draft (host editor save or draft creation — find where a fresh draft key appears), store `{v:2, base: <current text>, deltas: []}`.
- On each tracked transaction, append the composed CodeMirror `ChangeSet` since the last persisted point (serialize with its `.toJSON()`; read `@codemirror/state`'s docs/types in `node_modules` for the exact API — `ChangeSet.prototype.toJSON` exists and `ChangeSet.fromJSON` reconstructs).
- On host save (the point where the store currently clears/compacts), compact: new base = current text, deltas = [].
- Cap the delta log: when `deltas.length > 200`, rewrite base from the reconstructed current text (the reconstruction already exists for `offers()` — reuse it) and clear the log. One line comment: the cap bounds both the replay cost and the record size.

### Step 2: Reconstruct on read at exactly the existing read points

Every consumer that today reads `draft.text` must read `reconstruct(record)`:
- `v:1` records (existing installs): `text` as-is.
- `v:2`: `base` + fold the deltas via `ChangeSet.fromJSON(d)` applied over a `EditorState`-free reconstruction. CodeMirror `ChangeSet` applies to a text via `Text.applyChanges` / `changeSet.apply(text)`? — **read the `@codemirror/state` typings in `plugin/node_modules` and use the sanctioned text-application API** (typically `changes.apply(text: Text): Text`); do not hand-roll offset arithmetic.
- The read points: `savedCopies()`, `typingOffers()`/`rows()`, and any direct `drafts.get` (grep them inside typingCopy.ts; external readers go through the store's methods — confirm with `grep -rn "TypingStore" plugin/src`).

**Verify** after this step: targeted typing tests pass.

### Step 3: Keep the write path strict and single-transaction

The per-keystroke write becomes: one readwrite tx that appends one small delta (or starts a base when absent). The full-doc `toString()` serialization per cycle disappears. Keep the coalescing behavior (`:140-144`) as is.

**Verify**: `cd plugin && npx tsc -noEmit && npm test` → all pass.

### Step 4: New reconstruction tests

Add to `plugin/test/adapter/typing.test.ts` (model on its existing fixtures):
1. Type a long sequence (simulate 50+ transactions), crash-simulate (drop the in-memory state, reopen the store), and assert the reconstructed text equals the live text exactly — including a CRLF case and a multi-cursor/surrogate-pair case (the suite has precedent for both; grep for `surrogate`).
2. A `v:1` record written by hand still reads correctly (migration).
3. The 200-delta cap: force 250 transactions, assert a compaction happened (record's `deltas.length` reset) and reconstruction is still exact.

**Verify**: `cd plugin && npm test` → all pass including the three new cases.

## Test plan

As in Step 4. The existing suite is the hard net: if any pre-existing typing test fails at any step, STOP.

## Done criteria

- [ ] `cd plugin && npx tsc -noEmit && npm test` pass, including the three new cases
- [ ] `grep -n "toString()" plugin/src/adapter/typingCopy.ts` → no full-document serialization in the per-keystroke write path
- [ ] `v:1` records (pre-upgrade installs) read correctly (tested)
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- `ChangeSet.toJSON/fromJSON` round-tripping proves lossy or unavailable in the pinned `@codemirror/state` (`6.5.0` — read its typings; if the JSON form cannot reconstruct applied text faithfully in your Step 4-1 test, STOP: the fallback is plan REJECTED, not a hand-rolled diff format).
- Any pre-existing typing test fails after a step — revert that step and report; do not adapt the test.
- The reconstruction cost at the cap (200 deltas) is visibly slower in the tests than a single `toString()` — report measurements; the win may not be worth it on small notes.

## Maintenance notes

- The `v:2` record shape is now on-disk state for real users: any future change to the delta encoding must keep a reader for every shipped `v`.
- Reviewer: the crash-recovery tests (Step 4-1) are the only thing standing between this plan and silent data loss — run them twice.
