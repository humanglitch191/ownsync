# Plan 028: Consolidate the server's repeated route idioms and drop its dead exports

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- server/src/index.ts server/src/dashboard.ts server/src/itemsWire.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P3
- **Effort**: S
- **Risk**: LOW (helpers wrapping existing behavior); the error-shape step is gated on plan 023
- **Depends on**: plans 023/024 ideally landed first (they remove most plain-text error sites); the error-shape step is **skipped** if 023 Phase 1 has not landed
- **Category**: tech-debt
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

The dashboard repeats a five-line existence-check + RPC + error-mapping block six times with **inconsistent** status codes (move → 409; cleanup/settings/clear → 400); `index.ts` repeats the `ws.deserializeAttachment() as Session` cast 22× and the spread-patch idiom 37× (a future field addition that misses one spread silently drops session state); and four server exports are production-dead or test-only. Consolidation removes ~60-70 lines and, more importantly, the places where per-route drift hides.

## Current state

- `server/src/dashboard.ts:205-250` — the six vault-scoped routes (label ~207, device label ~215, move ~223, cleanup ~230, settings ~239, clear ~246), each: `this.vaults().some(v => v.id === X[1]!)` → `fail(404, "no such vault")` → `this.vault(id)` → `"error" in result ? fail(...)` with the status drift (move 409 at ~225; others 400).
- `server/src/index.ts` — session idioms at (approximate) `:723,730,737,755,849,861,917,1102,1134,1199,1209` and the `refuseUpdate`/`status` handlers nearby; the pattern: `ws.serializeAttachment({ ...(ws.deserializeAttachment() as Session), x })`.
- Dead/test-only exports:
  - `server/src/itemsWire.ts:9-13` — `requireItemEngine` — only `server/test/itemsWorker.ts:54` calls it.
  - `index.ts:1560` (`periodStart`) and `index.ts:1577` (`network`) — exported, referenced only within index.ts.
  - `wire.ts`'s `packGenesis`/`estimateGenesis` — deleted by plan 024 if that landed; skip otherwise.
- Error shapes in `index.ts`: ~30 `Response.json({error})` vs ~16 plain-text `new Response("...", {status})` (e.g. `:241` "Move in progress", `:248`, `:264`, `:304`) — all plain-text survivors are on legacy-gated paths.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Server typecheck/tests | `cd server && npm run typecheck && npm test` | exit 0 / all pass |

## Scope

**In scope**:
- `server/src/dashboard.ts` (one route helper + the six call sites)
- `server/src/index.ts` (two session helpers + mechanical replacement; unexport `periodStart`/`network`)
- `server/src/itemsWire.ts` + `server/test/itemsWorker.ts` (`requireItemEngine` relocation)

**Out of scope**:
- The Vault's route auth (already centralized at `index.ts:257-261` — do not restructure).
- Any behavior change to the routes' responses beyond the (deliberate) unified error status — the dashboard UI treats error strings, and the plugin matches status codes; unifying to 409 changes only the HTTP number for cleanup/settings/clear (verify the plugin/dashboard never branch on 400 for these — grep `400` in `server/public/app.js` and `plugin/src` first).
- The `Repo`/generated files.

## Git workflow

Branch `plan/028-server-consolidation`. Commit per step; plain imperative subjects; never push.

## Steps

### Step 1: One vault-route helper in the dashboard

Add a private helper next to the route dispatch:
```ts
private vaultRoute<X extends RegExpMatchArray>(m: X, fn: (v: VaultRpc) => Promise<unknown>): Promise<Response> {
    const id = m[1]!;
    if (!this.vaults().some(v => v.id === id)) return fail(404, "no such vault");
    return this.vault(id).then(v => fn(v)).then(r =>
        (r as { error?: string }).error ? fail(409, (r as { error: string }).error) : json(r));
}
```
(Read `fail`/`json`'s exact signatures in `dashboard.ts` first and match them; the return types must line up with the existing route returns.) Convert the six routes to use it, each body becoming just the RPC call. **Before unifying the status**: grep `server/public/app.js` for `400`/`409` handling of these routes; if the UI distinguishes, keep per-route statuses by passing the code into the helper instead — the consistency is the goal, the specific number is negotiable.

**Verify**: `cd server && npm run typecheck && npm test` → pass; the dashboard tests (`dashboard.test.ts`, `moveUi.test.ts`) cover these routes' error paths.

### Step 2: Session helpers in index.ts

Add near the top of the `Vault` class:
```ts
private sessionOf(ws: WebSocket): Session { return ws.deserializeAttachment() as Session; }
private patchSession(ws: WebSocket, patch: Partial<Session>): void { ws.serializeAttachment({ ...this.sessionOf(ws), ...patch }); }
```
Replace every `ws.deserializeAttachment() as Session` read with `this.sessionOf(ws)` and every `ws.serializeAttachment({...session, patch})` with `this.patchSession(ws, {patch})`. **Special care**: several sites spread a *local variable* captured earlier (e.g. the `session` local in `webSocketMessage`) — replace those only where the local is itself `sessionOf(ws)` read in the same tick; sites that intentionally patch a stale copy (grep for the pattern of capturing, mutating a copy, then serializing — e.g. `mark`'s `session = {...session, listFrom}` at `:1274,1293`) must keep their copy-semantics: use `patchSession` only for the straightforward `{...(deserialize), x}` inline cases and leave the copy-then-patch sites with a `sessionOf` read. Enumerate your replacements in the commit message.

**Verify**: `cd server && npm run typecheck && npm test` → pass (the session-heavy tests — `rotation-session.test.ts`, `itemsConnection.test.ts` — are the net).

### Step 3: Dead exports

- Move `requireItemEngine` (`itemsWire.ts:9-13`) into `server/test/itemsWorker.ts` (its only consumer) and unexport from itemsWire.
- Drop the `export` keyword on `periodStart` (`index.ts:1560`) and `network` (`index.ts:1577`) after grepping `server/test` and `plugin/src` for any import of them (expect none; a match is a STOP).

**Verify**: `cd server && npm run typecheck && npm test` → pass.

### Step 4 (conditional): Error-shape consolidation

Only if plan 023 Phase 1 has landed (the legacy write paths closed): convert the remaining plain-text `new Response("Move in progress"/"use engine protocol"/"expected websocket", ...)` sites to `Response.json({error: "..."}, {status})` keeping the same statuses. If 023 has not landed, skip this step and note it as blocked-by-023 in the plan row.

**Verify**: `cd server && npm test` → pass; `grep -c 'new Response("' server/src/index.ts` → only sites that are legitimately non-error payloads (e.g. binary streams use `new Response(stream)` — match the quoted-string form only).

## Test plan

- Existing suites; the dashboard and rotation-session tests pin the affected behavior. No new tests — the consolidation must be behavior-preserving except the (verified) status unification.

## Done criteria

- [ ] The six dashboard routes share one helper; the status mapping is uniform (or per-route by argument, per the Step 1 grep)
- [ ] `grep -c "deserializeAttachment() as Session" server/src/index.ts` → 0
- [ ] `requireItemEngine` lives only in the test tree; `periodStart`/`network` are not exported
- [ ] `cd server && npm run typecheck && npm test` pass
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The dashboard UI or plugin distinguishes 400 from 409 on the affected routes (grep evidence) — keep per-route statuses via the helper argument and note it.
- Any session-patch replacement changes behavior (a rotation or connection test fails) — revert that site to the original idiom and report which site and why (likely a stale-copy semantic).
- `periodStart`/`network` turn out to be imported elsewhere (tests/plugin) — keep their exports and strike them.

## Maintenance notes

- New session fields now have one place to be added correctly (`patchSession`); a missed-spread class of bug is gone while the idiom is used.
- Step 4's completion should be tracked against plan 023's Phase 2 — the plain-text survivors are exactly the legacy-gated paths.
