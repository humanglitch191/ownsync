# Plan 025: Consolidate duplicated byte primitives (hex ×4, digest ×3, constants, b64url)

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- protocol/ownsync.ts server/src/index.ts server/src/dashboard.ts server/src/itemsWire.ts server/src/itemsHistory.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S–M
- **Risk**: LOW for hex/digest/constants; **do not merge the three Reader classes** (their error semantics differ load-bearingly — see Current state)
- **Depends on**: land after plans 023/024 if those are approved (they shrink `wire.ts` and change what remains)
- **Category**: tech-debt
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

The byte-level helpers are re-implemented across the packages: `hex` exists four times (including **twice in one file**), the SHA-256 digest three times, b64url twice, and the paging constants are duplicated with a comment that already warns of drift ("Same page allowance as the existing Vault"). Consolidating removes ~120-160 lines and, more importantly, the copies where future wire bugs would drift apart.

## Current state

- `hex` ×4: `server/src/index.ts:36` (`toHex`, accepts `ArrayBuffer|Uint8Array`) **and** `index.ts:1588` (`hex`, `Uint8Array` only) — two near-identical functions in the same file; `protocol/ownsync.ts:31-32` (`hex`/`unhex`); `server/src/itemsCodec.ts:68` (hex via lookup table — used in the hot codec path; leave it: see Scope).
- SHA-256 digest ×3: `index.ts:1586` (`digest`), `dashboard.ts:95`, `protocol/ownsync.ts:53` (async WebCrypto `sha256`).
- b64url ×2: `protocol/ownsync.ts:33`, `dashboard.ts:93`.
- Duplicated constants: `PAGE_ROWS = 400` / `PAGE_BYTES = 4 MB` at `index.ts:52-53` **and** `itemsWire.ts:6-7` (with the drift-warning comment); `DAY_MS` at `index.ts:57` vs `DAY` in `itemsHistory.ts:3` (index already imports `DAY` at `index.ts:15`).
- `Reader` ×3 (`protocol/ownsync.ts:35-49`, `wire.ts:172-211`, `itemsCodec.ts:147-233`) — **intentionally NOT consolidated**: the plugin relies on the RangeError-vs-other-error distinction (`itemsWire.ts:42`, `index.ts:682`), and each Reader carries file-specific validation. Record this as a decision, do not "fix" it.
- Import direction note: `protocol/ownsync.ts:4` re-exports from `../server/src/leaveProof.ts` — an inverted dependency for a 14-line module; folding `leaveProof.ts` into `protocol/` is in this plan's optional Step 5.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Server typecheck/tests | `cd server && npm run typecheck && npm test` | exit 0 / all pass |
| Plugin typecheck/tests | `cd plugin && npx tsc -noEmit && npm test` | exit 0 / all pass |
| Protocol tests | `cd protocol && npm test` | all pass |

## Scope

**In scope**:
- `server/src/index.ts`, `server/src/dashboard.ts`, `server/src/itemsWire.ts`, `server/src/itemsHistory.ts` (import consolidation)
- `protocol/ownsync.ts` (receives the shared helpers if Step 4 is taken; otherwise untouched)
- `server/src/leaveProof.ts` + `protocol/ownsync.ts` (optional Step 5)

**Out of scope**:
- The three `Reader` classes and the two frame builders (`wire.ts build`, `itemsCodec.ts Writer`) — deliberate decision, recorded in Maintenance notes.
- `itemsCodec.ts:68`'s table-driven hex — hot-path, format-critical; leave.
- Any wire-format byte.

## Git workflow

Branch `plan/025-byte-primitives`. Commit per step; plain imperative subjects; never push.

## Steps

### Step 1: Kill the in-file hex duplicate

In `index.ts`, delete the local `hex` (`:1588`) and make `toHex` (`:36`) delegate: `const toHex = (b: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");` — i.e. one function accepting both. Update the `hex(...)` call sites inside index.ts's `Owner` class to use `toHex` (they pass `Uint8Array`, which `toHex` accepts).

**Verify**: `cd server && npm run typecheck` → exit 0; `grep -c "const hex\|const toHex" server/src/index.ts` → 1.

### Step 2: Share the digest

Replace `index.ts:1586`'s `digest` and `dashboard.ts:95`'s local digest with an import of the async `sha256` from `protocol/ownsync` (both call sites are async already — verify each caller with grep `digest(` before editing). Keep the function name `digest` locally as a one-line alias if the call sites are many: `const digest = P.sha256;` style (match each file's import idiom — `index.ts` imports from `protocol/ownsync` elsewhere; check).

**Verify**: `cd server && npm run typecheck` → exit 0; server tests pass.

### Step 3: Share the constants

- `itemsWire.ts:6-7`: import `PAGE_ROWS`/`PAGE_BYTES` from their `index.ts` definition instead of re-declaring — check for an import cycle: `index.ts` imports from `itemsWire` (`index.ts:17`), so importing index from itemsWire **is** a cycle. Resolution: move the two constants into `itemsWire.ts` (or a tiny `server/src/paging.ts`) and have `index.ts` import them — direction index→itemsWire already exists and is acyclic.
- `index.ts:57`'s `DAY_MS`: replace uses with the already-imported `DAY` from `itemsHistory` (`index.ts:15`) — value-identical (`24*60*60*1000`).

**Verify**: `cd server && npm run typecheck && npm test` → pass; `grep -c "PAGE_ROWS" server/src/index.ts server/src/itemsWire.ts` → one definition, one import.

### Step 4 (optional, take it only if trivial): b64url

Replace `dashboard.ts:93`'s local b64url with the `protocol/ownsync.ts:33` one, if and only if their alphabets/padding behavior match byte-for-byte (read both first; padding differences are a silent corruption bug — if they differ, leave both and note it).

### Step 5 (optional): Fix the protocol→server inverted dependency

Move `server/src/leaveProof.ts` (14 lines) into `protocol/` as `protocol/leaveProof.ts`, update `protocol/ownsync.ts:4`'s re-export, and update the plugin/server importers (grep `leaveProof` across both `src` trees — `server/src/index.ts:9` and likely plugin files). The generated `server/worker-configuration.d.ts` does not reference it; a clean typecheck proves the move.

**Verify**: `cd server && npm run typecheck && npm test` and `cd plugin && npx tsc -noEmit && npm test` → pass.

## Test plan

- All existing suites (server, plugin, protocol) are the net — the consolidations must be byte-identical behavior. The protocol vectors (`protocol/vectors.test.ts`) pin the shared codec's byte handling.

## Done criteria

- [ ] `grep -c "toString(16).padStart" server/src/index.ts` → 1 (one hex implementation in the file)
- [ ] No local `crypto.subtle.digest("SHA-256"` wrapper remains in `index.ts`/`dashboard.ts` outside the single shared import
- [ ] `PAGE_ROWS`/`PAGE_BYTES` have exactly one definition
- [ ] All three suites pass
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- Any digest call site is synchronous (the shared `sha256` is async) — leave that site's local sync wrapper and note it.
- The b64url pair differ in alphabet/padding — skip Step 4 and record.
- Moving `leaveProof.ts` (Step 5) breaks an import you cannot resolve cleanly (e.g. it uses `server`-side types) — skip Step 5 and record.

## Maintenance notes

- **Recorded decision**: the three `Reader` classes stay separate on purpose — `wire.ts`/`itemsCodec.ts` throw `RangeError` on truncation, which `itemsWire.ts:42` and `index.ts:682` treat specially (never send a completion checkpoint after a partial page); a shared Reader would have to standardize error types across both. Anyone tempted to merge them must first unify that semantics with the owner.
- New byte helpers go in `protocol/ownsync.ts` (imported by every package) — never re-implement locally.
