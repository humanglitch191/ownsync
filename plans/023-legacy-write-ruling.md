# Plan 023: Rule on legacy writes, then gate and retire the pre-engine write protocol

> **Executor instructions**: This plan is DECISION-GATED. Step 1 produces the ruling material for the owner; do not execute Step 2+ until the ruling is recorded as instructed. If the ruling is "defer", stop after Step 1. Run every verification command and confirm the expected result before moving to the next step. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- server/src/index.ts server/src/wire.ts server/src/itemsWire.ts server/test/server.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1 (ruling) — the largest code reduction in the audit and a constitution-alignment fix
- **Effort**: M for Phase 1 (the gate); L for Phase 2 (the deletion, a later release)
- **Risk**: MED–HIGH for users who still run pre-0.2.7 plugins against un-migrated vaults — that is precisely what the ruling decides
- **Depends on**: none (but plans 024 genesis-removal and 028 consolidation both shrink *after* this lands)
- **Category**: security / tech-debt / migration
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

The binding constitution (coordination repo `ownsync-lab/constitution.md`, Principle 5) states: *"0.2.6 clients are refused early, before the connection opens ('update needed', HTTP 426), so that they don't burn daily quotas or force mixed-fleet code."* The implementation only honors this **on engine vaults**: the 426 gate is `if (this.items && ...)` (`index.ts:242-243`) — a vault created by a pre-engine Worker version still accepts the **full legacy write protocol** from 0.2.6-and-older clients. Two consequences: (1) the stated invariant is conditional on vault era, not policy; (2) ~500-800 lines of write handlers and wire encoders (plus the bulk of the 1607-line `server.test.ts`) exist solely for a client population the policy excludes. The current plugin speaks legacy wire for exactly four frames: `hello`, `fetch`, `append`, `rotate` (`plugin/src/engine/client/connection.ts:68,146,170`, `membership.ts:13`) — reads and membership only. The move/import flows read legacy storage through `moveReader` sessions (`index.ts:240`) and `/history`/`/snapshot` reads — those stay.

## Current state

- The gate, `server/src/index.ts:242-243`:
  ```ts
  if (this.items && !action && req.headers.get("Upgrade") === "websocket" && !itemEngineOffered(req))
      return new Response("Update needed", {status: 426});
  ```
- Legacy write branches in `webSocketMessage` (`index.ts:687-834`): `publish`, `snapshot`, `live`, `put`, `vput`, `mark`, `set`, `del`, `restore`, `reseal`, `stageUpdate`, `finishUpdate`, plus `table`/`enableMultipart` negotiation — served whenever `this.items` is unset (legacy vault).
- Legacy write handlers: `changeAttachment` (`:970-1047`), `vput` (`:1239-1265`), `mark` (`:1270-1296`), `finishUpdate` (`:838-856`), multipart gating `refreshMultipart` (`:1182-1212`).
- Frames the current plugin still sends on the legacy wire (KEEP): `hello` (`:692-709`), `fetch` (`:692` — pre-hello record read, deliberate and test-covered at `server/test/server.test.ts:238` "reading needs no token, writing does"), `append`/`rotate` (`:794`), `status` (**verify**: grep `t:"status"` / `encodeClient({t:` in `plugin/src` and enumerate what the 0.2.12 client actually sends before deciding its fate), reads `since`/`subscribe`/`get` (move-reader + import flows).
- Wire encoders: ~20 client frame encoders in `server/src/wire.ts:239-269` serve only legacy writes (client-side encoders also used by tests).
- `MOVE_RESERVED_WRITES = 25_000` (`index.ts:31`) stays reserved while legacy vaults remain writable.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Enumerate plugin's legacy frames | `grep -rn "encodeClient\|{t:\"" plugin/src/engine/client/connection.ts plugin/src/engine/client/membership.ts` | list of frames sent |
| Server typecheck/tests | `cd server && npm run typecheck && npm test` | exit 0 / all pass |

## Scope

**In scope**:
- Phase 0: a decision record (coordination repo, append-only)
- Phase 1: `server/src/index.ts` (the refusal gate + the write branches it closes), `server/test/server.test.ts` (gate tests)
- Phase 2 (separate release, only after Phase 1 has been live): `server/src/index.ts`, `server/src/wire.ts`, `server/src/itemsWire.ts` deletions + `server/test/server.test.ts` section removal

**Out of scope**:
- `hello`/`fetch`/`append`/`rotate` and every read path (`since`, `subscribe`, `get`, `/history/*`, `/snapshot/*`, move-reader sessions) — required by the current plugin and the move/import flows.
- The 0.1.x genesis machinery (plan 024 — separable; coordinate ordering so 024 lands first if both are approved, as it shrinks this plan's blast radius).
- `plugin/src` — no client change in Phase 1.

## Git workflow

Branch `plan/023-legacy-write-ruling` per phase. Plain imperative subjects; never push.

## Steps

### Step 1 (Phase 0): Produce the ruling material

Write into the coordination repo's decisions file (match its style; read `decisions-2026-12-01.md` first) a proposal with exactly this content:
- The evidence above (conditional 426 vs Principle 5; the four-frame legacy footprint of the current plugin; MOVE_RESERVED_WRITES held for writable legacy vaults).
- Option A (recommended): refuse legacy **writes** on all vaults now — legacy sessions become read+membership only (exactly what a `moveReader` session is today: `index.ts:240` shows the pattern). Pre-0.2.7-plugin users on un-migrated vaults get "update needed" on write, exactly as the constitution promises; the move/import flow remains their sanctioned migration path.
- Option B: defer one release cycle with a dashboard-visible count of write-bearing legacy sessions (the Owner DO can count refused-after-write frames cheaply), refuse in the next release.
- Either way Phase 2 (deletion of the write path) follows once no writes are accepted.

**Ruling recorded 2026-12-03: Option A** (the owner's decision, `decisions-2026-12-03.md` in the coordination repo). Skip the proposal above and proceed directly to Phase 1.

### Step 2 (Phase 1, Option A only): Gate legacy writes

1. Enumerate the frames the 0.2.12 plugin actually sends on the legacy socket (the Commands grep). Everything **not** in {hello, fetch, append, rotate, status (if sent), since/subscribe/get (reads)} is closed with the existing `refuseUpdate(ws)` close (`index.ts:1164-1180`) — the same UX the engine vaults already deliver, including the device-bookkeeping the method performs.
2. In `webSocketMessage`'s legacy branch, insert the gate right after the `session.token === null` hello handling (`index.ts:694-710`): a frame type in the closed set → `refuseUpdate(ws)` and return. Keep the frozen-vault read set (`:691`) exactly as is.
3. Update the 426 at `:242-243`? No — leave it; it governs engine vaults' websocket negotiation. The new gate governs frames.
4. Tests: in `server.test.ts`, for each closed frame type, assert a legacy-vault session receives the update-needed close on send. Keep every read/membership test untouched.

**Verify**: `cd server && npm run typecheck && npm test` → all pass including the new gate tests.

### Step 3 (Phase 2 — a later release, after Phase 1 ships): Delete the closed path

Once Phase 1 has been deployed for a release cycle (per the ruling): delete the closed write branches, their handlers (`changeAttachment`, `vput`, `mark`, `finishUpdate`, `refreshMultipart` + the multipart gate pieces), the write-only wire encoders (client shapes `publish`/`snapshot`/`live`/`put`/`vput`/`mark`/`set`/`del`/`restore`/`reseal`/`stageUpdate`/`finishUpdate`/`enableMultipart`/`stageRow`/`stagePart`/`migrationEstimate`), the matching server encoders, and the corresponding `server.test.ts` sections. Leave the schema tables in place (they hold existing vaults' data); only the **handlers** go.

**Verify**: `cd server && npm run typecheck && npm test` → pass; `grep -c "changeAttachment\|vput\|finishUpdate" server/src/index.ts` → 0.

## Test plan

- Phase 1: one gate test per closed frame type (the close code and reason string asserted); all read/membership/move tests unchanged.
- Phase 2: the removed sections' tests go with the code; run the full suite.

## Done criteria

Phase 1 (this execution):
- [ ] Ruling recorded (Option A) or plan REJECTED (Option B → reschedule)
- [ ] Every legacy write frame on a legacy vault closes with the update-needed close (tests prove it)
- [ ] hello/fetch/append/rotate and all reads still work (existing tests prove it)
- [ ] `cd server && npm run typecheck && npm test` pass
- [ ] `plans/README.md` status row updated (mark Phase 2 as a deferred follow-up in the row)

## STOP conditions

- The frame enumeration (Step 2-1) finds a legacy frame the current plugin sends that is not in the keep-set — report before closing it; the keep-set is empirical, not assumption.
- The ruling is Option B — stop after the decision record and mark the plan BLOCKED-pending-release.
- Any read/move test fails after the gate — the gate is too broad; report the exact frame.

## Maintenance notes

- Phase 2's line-count win (~450-550 in index.ts, ~250-300 in wire.ts, the bulk of `server.test.ts`) only materializes after a release cycle of Phase 1 — do not rush it into the same release.
- `MOVE_RESERVED_WRITES` can shrink (or move into the move budget) in Phase 2; that is a budget-policy change, keep it explicit.
- The dashboard's "migration: legacy" status field (`index.ts:1456-1458`) becomes permanently historical in Phase 2 — plan 028 should fold its removal in.
