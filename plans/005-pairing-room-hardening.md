# Plan 005: Pairing rooms no longer leave permanent unauthenticated storage behind

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- server/src/index.ts server/src/dashboard.ts server/test/server.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S–M
- **Risk**: LOW for the rate limit; LOW–MED for the tombstone TTL (one deliberate property changes: a room id becomes refillable 7 days after expiry — see Step 3 for why that is acceptable)
- **Depends on**: plan 004 (the Pairing PUT body read must already be bounded)
- **Category**: security
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

`PUT /pair/<any 32-hex id>` is unauthenticated, un-rate-limited, and persists a Durable Object plus a storage row and an alarm for **any** id, guessed or random. The alarm deletes the sealed payload but keeps `{expires, used}` forever — the room's storage never goes away. This is precisely the pattern the Vault DO was engineered against (`index.ts:129-131`: "a request for a random ID must not leave storage behind, or anyone could make objects that never go away"). A flooder spraying unique random ids burns the account's daily row-write quota (free plan 100k rows/day) and leaves permanent objects — no credential required.

## Current state

- `server/src/index.ts:1675-1706` — the whole `Pairing` DO:
  ```ts
  async fetch(req: Request): Promise<Response> {
      const body = req.method === "PUT" ? new Uint8Array(await req.arrayBuffer()) : null; // before reading state, so no await splits check and write
      const box = await this.ctx.storage.get<Box>("box");
      if (body) {
          if (body.length === 0 || body.length > 1024) return new Response("bad size", { status: 400 });
          if (box) return new Response("already used", { status: 409 });
          await this.ctx.storage.put("box", { sealed: body, expires: Date.now() + PAIRING_TTL_MS, used: false } satisfies Box);
          await this.ctx.storage.setAlarm(Date.now() + PAIRING_TTL_MS);
          return new Response(null, { status: 204 });
      }
      ...
  async alarm(): Promise<void> {
      const box = await this.ctx.storage.get<Box>("box");
      if (box?.sealed) await this.ctx.storage.put("box", { expires: box.expires, used: box.used } satisfies Box);
  }
  ```
  (`PAIRING_TTL_MS = 2 * 60 * 1000`, line 1673. If plan 004 landed, the PUT read is already bounded.)
- The Vault DO's contrasting design comment: `index.ts:129-131`.
- The default router at `index.ts:101-102` matches `/^\/pair\/([0-9a-f]{32})$/` and forwards to `env.PAIRING.get(env.PAIRING.idFromName(pair[1]!)).fetch(req)` — **this is where a per-IP gate can be inserted**, because the router sees `CF-Connecting-IP`.
- The Owner DO already has the per-connection rate-limit pattern to copy: `dashboard.ts:133-138` (a `tries` table keyed by a hash of the setup key + `network(ip)`, expired rows deleted each call). The `network()` helper (`index.ts:1577-1585`) collapses IPv6 to /64s.
- Legitimate pairing traffic: one PUT + one GET per pairing, minutes apart, from the pairing device's network; a household does a handful per year.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Server typecheck | `cd server && npm run typecheck` | exit 0 |
| Server tests | `cd server && npm test` | all pass (plugin deps installed first) |
| Targeted tests | `cd server && npm test -- --test-name-pattern pair` | pairing tests pass |

## Scope

**In scope**:
- `server/src/index.ts` (router + Pairing DO + Owner DO if the rate-limit table lives there)
- `server/test/server.test.ts` (pairing section: new tests)

**Out of scope**:
- The pairing protocol itself (room = hash of pairing code stays server-blind; PUT/GET semantics and status codes unchanged for legitimate use).
- `plugin/src/pairing.ts` — no client change.
- The Vault DO.

## Git workflow

Branch `plan/005-pairing-hardening`. Commit per step; plain imperative subjects; never push.

## Steps

### Step 1: Rate-limit Pairing PUTs per connecting network, in the default router

In the default `fetch` handler (`index.ts:75-105`), when `req.method === "PUT"` and the `/pair/` pattern matches, first consult the Owner DO: add a method to `Owner` (near its `setup` method's try-counting pattern) — `pairingPut(who: string): Promise<boolean>` — which maintains a small table `pair_puts (who TEXT PRIMARY KEY, at INTEGER NOT NULL, count INTEGER NOT NULL)`: delete rows with `at < now - 1h`, then if the row for `who` has `count >= 20` return false, else increment (upsert) and return true. Key `who` by `network(req.headers.get("CF-Connecting-IP"))`. If the Owner refuses, respond `new Response("try again later", { status: 429 })` **before** instantiating the Pairing DO. Keep the count in memory-adjacent storage exactly like `tries` (a real table, since the router handles many requests over the hour).

  Design note (inline this as a comment): legitimate pairing is 1 PUT per device; 20/hour per /64 leaves headroom for a household's bad network plus retries while making random-id spraying cost one Owner-round-trip per attempt.

**Verify**: `cd server && npm run typecheck` → exit 0.

### Step 2: Bound total live boxes per Worker

In `Owner.pairingPut`, before granting, also count live boxes: add a table `pair_rooms (id TEXT PRIMARY KEY, at INTEGER NOT NULL)` — the router inserts the room id on a granted PUT (same Owner round-trip as Step 1; do the insert there), and deletes rows with `at < now - 7d`. If `SELECT COUNT(*) FROM pair_rooms WHERE at > now - PAIRING_TTL` exceeds 1000, refuse with 429. This caps concurrent live mailboxes so even a distributed flood cannot stack more than ~1000 live 2-minute boxes.

**Verify**: typecheck passes; unit-testable behavior lands in Step 4's tests.

### Step 3: Give tombstones a TTL instead of keeping them forever

Change `Pairing.alarm()` (`index.ts:1702-1705`) to: read the box; if `box.sealed` is set, drop the sealed payload exactly as today **and** `setAlarm(now + 7d)`; when the alarm fires with no `sealed` present (the second firing), call `await this.ctx.storage.deleteAll()` — the room returns to pristine nothing. A one-line comment must state the tradeoff: the room becomes refillable 7 days after expiry, which is acceptable because a pairing link is consumed within minutes of being shown (the code the room hashes is single-use and short-lived; a 7-day-old link is dead by the pairing flow's own rules).

**Verify**: `grep -n "deleteAll" server/src/index.ts` → one match in the Pairing class.

### Step 4: Tests

In `server/test/server.test.ts`, find the existing pairing tests (search `pair`) and add:
1. A PUT flood from one fake IP (`CF-Connecting-IP` header, or the harness's equivalent) — the 21st unique-room PUT within the hour returns 429.
2. A room whose alarm fires twice (advance the harness clock or trigger the DO alarm as `itemsReopen.test.ts` does for Vault alarms) ends with empty storage (assert a subsequent GET returns 404 **and** the DO's storage is gone — check the harness's introspection helpers; if none exists, assert the GET no longer reports the tombstone's `410`-vs-`404` distinction, i.e. `404` on a never-PUT id and `404` on a TTL-expired id behave identically).

**Verify**: `cd server && npm test` → all pass including the two new tests.

## Test plan

Covered in Step 4. Model the alarm simulation on `server/test/itemsReopen.test.ts` (which exercises Vault alarm preservation).

## Done criteria

- [ ] `cd server && npm run typecheck` exits 0
- [ ] `cd server && npm test` passes with the two new pairing tests
- [ ] `PUT /pair/<id>` without a granted rate-limit slot returns 429 and does not instantiate the DO
- [ ] Pairing tombstones delete themselves after the 7-day alarm
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The `Pairing` class at `index.ts:1675-1706` has drifted (different TTL, different alarm semantics).
- The test harness cannot drive DO alarms (no precedent in itemsReopen.test.ts) — report and land Steps 1-2 with their tests only.
- You find legitimate pairing flows that PUT more than 20 times/hour from one network (none known; the client PUTs once per pairing).

## Maintenance notes

- The refillable-after-7-days property is new: if the owner judges it unacceptable, revert Step 3 only (Steps 1-2 stand alone).
- The rate-limit table grows with distinct /64s per hour; the 1h expiry bounds it. If pairing volume ever becomes real, consider merging `pair_puts`/`pair_rooms` into the existing `tries` pattern.
