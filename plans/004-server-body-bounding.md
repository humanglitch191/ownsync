# Plan 004: Read request bodies with a hard byte cap instead of trusting Content-Length

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- server/src/index.ts server/src/dashboard.ts server/src/wire.ts server/test`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

Three unauthenticated body-reading paths buffer the entire request before checking size, and the dashboard's 64 KB cap is derived from the client-supplied `Content-Length` header — a chunked request without that header bypasses the cap entirely. All `/api/*` traffic serializes on the single Owner Durable Object, so an attacker can burn the Worker's memory/CPU on the account owner's dashboard. The Vault already has the correct pattern (`readBoundedBody`); this plan applies it everywhere.

## Current state

- The correct pattern, `Vault.readBoundedBody` (`server/src/index.ts:423-444`): reads via `req.body.getReader()` in a loop, slices each chunk to the remaining budget (`limit + 1` so oversized bodies can be *detected* after auth checks), cancels the reader on overflow.
- Bypass 1 — `server/src/dashboard.ts:158-160`:
  ```ts
  const length = Number(req.headers.get("content-length") ?? 0);
  if (length > 64 * 1024) return fail(413, "too large");
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  ```
- Bypass 2 — `server/src/index.ts:86-87` (`/api/setup`): `const proof = await req.text(); if (proof.length > 1024) return Response.json({ error: "wrong key" }, { status: 400 });`
- Bypass 3 — `server/src/index.ts:1681` (Pairing PUT): `const body = req.method === "PUT" ? new Uint8Array(await req.arrayBuffer()) : null;` followed by a `body.length > 1024` check.
- `dashboard.ts` funnels every `/api/*` POST through that one read (`index.ts:97` routes `/api/` to the Owner DO).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Server typecheck | `cd server && npm run typecheck` | exit 0 |
| Server tests | `cd server && npm test` | all pass (plugin deps must be installed) |

## Scope

**In scope**:
- `server/src/wire.ts` (add one exported helper)
- `server/src/index.ts` (setup + Pairing reads)
- `server/src/dashboard.ts` (the 64 KB read)
- `server/test/dashboard.test.ts` (new case) or a new `server/test/bounded-body.test.ts`

**Out of scope**:
- `Vault.fetch` action routes — they already use `readBoundedBody`.
- Any change to route auth, CORS, cookies, or response shapes.
- Protocol/wire frame formats.

## Git workflow

Branch `plan/004-body-bounding`. Commit per step; plain imperative subjects; never push.

## Steps

### Step 1: Extract a reusable bounded reader

Move the body of `Vault.readBoundedBody` (`index.ts:423-444`) into an exported standalone function in `server/src/wire.ts`:
`export async function boundedBody(req: Request, limit: number): Promise<Uint8Array>` — identical semantics (keep the `limit + 1` detection byte and the reader-cancel). Replace `readBoundedBody` in `index.ts` with a one-line private method (or direct call) delegating to it, so the Vault routes behave identically.

**Verify**: `cd server && npm run typecheck` → exit 0; `grep -n "readBoundedBody" server/src/index.ts` still shows the Vault call sites working via the new function.

### Step 2: Bound the Pairing PUT and `/api/setup` reads

- Pairing (`index.ts:1681`): replace `new Uint8Array(await req.arrayBuffer())` with `await boundedBody(req, 1024)` and keep the existing `body.length === 0 || body.length > 1024` checks (they now detect rather than prevent, which is fine — the buffer never exceeded 1025 bytes). Preserve the comment about reading before state (no await between check and write) — check the ordering still holds: the bounded read itself is an await, same as `arrayBuffer()` was, so the "read body first, then read state" ordering is unchanged.
- `/api/setup` (`index.ts:86-87`): replace `await req.text()` with a bounded read of 1025 bytes and decode with `new TextDecoder()`. Keep the existing `proof.length > 1024` response exactly as is.

**Verify**: `cd server && npm test` → all pass (existing pairing tests in `server/test/server.test.ts` cover PUT size limits).

### Step 3: Bound the dashboard body read

In `dashboard.ts:158-160`, replace the Content-Length check + `req.json()` with:
```ts
const bytes = await boundedBody(req, 64 * 1024);
if (bytes.length > 64 * 1024) return fail(413, "too large");
const body = (JSON.parse(new TextDecoder().decode(bytes)).catch?.(...) ?? {}) ...
```
Concretely: wrap the parse so a JSON error still yields `{}` exactly as `(await req.json().catch(() => ({})))` does today (`try { body = JSON.parse(...) } catch { body = {} }`). Import `boundedBody` from `./wire` (check dashboard.ts's existing import style). Remove the now-dead `content-length` read.

**Verify**: `cd server && npm test` → dashboard tests pass unchanged.

### Step 4: Add a regression test that a CL-less oversized body is rejected

In `server/test/dashboard.test.ts` (it drives the real Worker via `devServer.ts`), add one test: POST to an `/api/` route with a body larger than 64 KB sent **without** a Content-Length header (Node's fetch does this if you pass a stream body; if the harness cannot easily do chunked, use `duplex: "half"` with a ReadableStream of >64 KB). Expect `413` (or the harness's equivalent) rather than a hang or a 200.

If the harness makes streaming impractical, fall back to asserting the code path directly: import `boundedBody` in a small unit test and assert it returns ≤ limit+1 bytes and rejects (throws/cancels) on a stream larger than the limit.

**Verify**: the new test passes and fails if `boundedBody` is swapped back to an unbounded read (spot-check by reverting mentally — at minimum, assert the returned length ≤ 1025 for a 1 MB stream).

## Test plan

- New test(s) as in Step 4; model after the harness style in `server/test/dashboard.test.ts` (devServer-based) or the unit style of `server/test/move.test.ts`.
- Existing pairing size tests and dashboard tests must pass unchanged.

## Done criteria

- [ ] `cd server && npm run typecheck` exits 0
- [ ] `cd server && npm test` passes including the new bounded-body test
- [ ] `grep -n "content-length" server/src/dashboard.ts` → no matches
- [ ] `grep -rn "req.json()\|req.text()\|req.arrayBuffer()" server/src` → no matches outside generated files (all reads now bounded)
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The dashboard or Pairing code at the cited lines has drifted (different cap values, moved routes).
- Any existing test asserts the old error text/behavior of these paths in a way your change breaks and cannot be adapted without changing the test's intent.
- A bounded read breaks a route that legitimately receives bodies > its current cap (none known: 1024 and 64 KB are the enforced caps).

## Maintenance notes

- Any future `/api/*` route must use `boundedBody` — the AGENTS.md from plan 001 should gain one line saying so (add it in this plan's commit if AGENTS.md already exists).
- Reviewer: confirm the Pairing DO still reads its body **before** storage state (the comment at index.ts:1681 explains why — no await may split the check and the write).
