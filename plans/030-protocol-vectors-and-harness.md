# Plan 030: Fill the protocol vector gaps and deduplicate the server test harness

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- protocol/vectors.test.ts protocol/vectors.json protocol/ownsync.ts server/test`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P3
- **Effort**: S–M
- **Risk**: LOW (test-only; vectors are generated, never hand-written — use the `vectors` script)
- **Depends on**: none
- **Category**: tests
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

The shared protocol's fixed vectors pin every sealed format **except** the history and vault-snapshot codecs — `packHistory`/`unpackHistory`, `packVaultSnapshotPart`/`unpackVaultSnapshotPart`, `gzipVaultSnapshot`/`gunzipVaultSnapshot` have no vector coverage, so a layout change there passes `protocol npm test` and fails only in higher-level tests. Separately, five server test files each hand-roll the same Miniflare bundle+session harness (~150-250 duplicated test lines, five places to fix the next workerd/wrangler breakage).

## Current state

- `protocol/vectors.test.ts:60-91` builds the pinned outputs (envelopes, records, wraps, chunk names, pairing, recovery, parts, stored records). It never calls `packHistory`/`unpackHistory` (`protocol/ownsync.ts:179,190`), `packVaultSnapshotPart`/`unpackVaultSnapshotPart` (`:238,248`), or `gzipVaultSnapshot`/`gunzipVaultSnapshot` (`:272,279`).
- Vector regeneration: `protocol/package.json` — `"vectors": "UPDATE_VECTORS=1 node --test"` writes `protocol/vectors.json`. **Never hand-edit vectors.json.**
- Harness duplication: `server/test/itemsRefusal.test.ts:4-5,10-16`, `itemsReopen.test.ts:4-5,14`, `itemsSweep.test.ts:3-4,8-10`, `moveHarness.ts:5-7`, `itemsConnection.test.ts:7,18-23` — each: esbuild-bundle `itemsCodec` → `data:text/javascript;base64` import → `new Miniflare(convertV4MiniflareOptions({...}))` → a WS session helper, with per-file micro-variations (worker wrapper class, fault injection, clock override). `headListHarness.ts` shows the shared-harness pattern exists.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Protocol tests | `cd protocol && npm test` | all pass |
| Regenerate vectors | `cd protocol && UPDATE_VECTORS=1 node --test` | vectors.json updated, tests pass |
| Server tests | `cd server && npm test` | all pass |

## Scope

**In scope**:
- `protocol/vectors.test.ts`, `protocol/vectors.json` (regenerated only)
- `server/test/` — a new shared harness module + the five consuming files

**Out of scope**:
- `protocol/ownsync.ts` (production — no change; only tests for its uncovered codecs).
- The per-test fault/clock hooks (they stay as parameters of the shared harness).
- A single "universal" harness for everything — the goal is the items-family's 80% shared boilerplate, not a framework.

## Git workflow

Branch `plan/030-vectors-harness`. Commit per part; plain imperative subjects; never push.

## Steps

### Step 1: Vector coverage for the three codec families

In `vectors.test.ts`, following the file's existing case style (read one envelope case and one record case fully first):
1. **History**: pack a small history frame, assert the pinned output; unpack it back and round-trip; one expiry/rejection case (whatever `unpackHistory` validates — read its checks).
2. **Vault snapshot parts**: pack a two-part snapshot frame at a boundary size, pin it; unpack round-trip; one tamper/oversize rejection case mirroring the function's guards.
3. **gzip round-trip**: gzip a representative payload, gunzip, assert equality; assert the oversize/truncation rejection paths (read `gunzipVaultSnapshot`'s limits first and pin them).
Then run `UPDATE_VECTORS=1 node --test` to write the new pinned outputs, and `node --test` to confirm.

**Verify**: `cd protocol && npm test` → all pass, new cases included; `git diff protocol/vectors.json` shows only additions.

### Step 2: Extract the items-family harness

Create `server/test/itemsHarness.ts` (next to `moveHarness.ts`, matching its export style) exposing:
```ts
export async function benchHarness(workerWrapper: string, options?: {clock?: (now:number)=>number; failWrites?: ...}): Promise<{mf: Miniflare; codec: ...; session(url: string): Promise<WebSocket>}>
```
built from the shared 80%: the esbuild bundle of `itemsCodec`, the `data:text` import, the `Miniflare(convertV4MiniflareOptions(...))` construction, and a session helper. Read all five current implementations first and enumerate their deltas (worker wrapper class name, injected fault, clock override); each becomes a harness parameter. Convert the five files to use it, keeping their assertions untouched. If one file's variation cannot be parameterized cleanly (e.g. `itemsConnection.test.ts` also cross-imports the plugin), leave that file as is and convert the other four — report the holdout.

**Verify**: `cd server && npm test` → all pass with identical test counts (no test was deleted, only the plumbing deduplicated).

## Test plan

- Step 1 adds vector cases (they are their own verification — the round-trip assertions run even without the pinned file).
- Step 2 must not change test counts: `grep -c "^test(\|test("` per converted file before/after, or compare the runner's reported pass counts.

## Done criteria

- [ ] `protocol npm test` passes with history/snapshot-part/gzip vector cases
- [ ] `vectors.json` regenerated via the script (never hand-edited — `git diff` shows additions consistent with the new cases)
- [ ] A shared `itemsHarness.ts` exists and ≥4 of the 5 items-family files use it with unchanged assertions
- [ ] `cd server && npm test` passes with the same test count as before the refactor
- [ ] `plans/README.md` status row updated

## STOP conditions

- Any codec's pinned output is platform-dependent (the vector script regenerates identical bytes only on your machine — compare a regenerated vectors.json twice and revert if it churns without code changes).
- A harness conversion changes a test's behavior (fault injection timing, clock ordering) — leave that file on its own harness and report the specific incompatibility.

## Maintenance notes

- New protocol codecs must add vector cases in the same commit that adds them — one line in AGENTS.md (plan 001's file) saying so.
- The harness is deliberately per-family (items), not universal; the move/dashboard harnesses keep their own.
