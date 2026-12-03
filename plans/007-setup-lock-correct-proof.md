# Plan 007: A correct setup key proof always enrols, even under global lockout pressure

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- server/src/dashboard.ts server/test/dashboard.test.ts docs/security.md`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

During the only 10-minute window in which first-time setup works, a botnet spraying wrong proofs from distinct addresses pushes the **global** wrong-try counter to its cap — and the lock check runs *before* the proof comparison, so once `all >= 1000`, even a **correct** proof from the real owner is rejected. The per-connection cap (`10/hour` per /64) is the real brute-force brake; the global cap only adds a denial-of-service on the onboarding path. `docs/security.md:38` documents only the per-connection rule, so the global lockout also exceeds the documented posture.

## Current state

`server/src/dashboard.ts:130-141` (the `setup` method — verbatim at HEAD):
```ts
async setup(given: Uint8Array, expected: Uint8Array, setupKey: Uint8Array, who: Uint8Array, deployed: number, origin: string): Promise<{ token?: string; error?: string }> {
    const now = Date.now();
    // Wrong tries count against the setup key they were made against: setting a new one starts afresh.
    this.sql.exec("DELETE FROM tries WHERE at < ? OR key != ?", now - LOCK_MS, setupKey);
    const mine = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tries WHERE who = ?", who).one().n;
    const all = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tries").one().n;
    if (mine >= MAX_TRIES || all >= MAX_TRIES_ALL) return { error: "locked" };
    if (!same(given, expected)) {
        this.sql.exec("INSERT INTO tries (at, key, who) VALUES (?, ?, ?)", now, setupKey, who);
        return { error: "wrong key" };
    }
    ...
```
Constants at `dashboard.ts:83-84`: `MAX_TRIES = 10, MAX_TRIES_ALL = 1000`. The `who` key is per /64 network (`index.ts:91`). The per-connection lock is checked first and stays.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Server typecheck | `cd server && npm run typecheck` | exit 0 |
| Server tests | `cd server && npm test` | all pass |

## Scope

**In scope**:
- `server/src/dashboard.ts` (the `setup` method and the `MAX_TRIES_ALL` constant)
- `server/test/dashboard.test.ts` (new case)
- `docs/security.md` (one sentence)

**Out of scope**:
- The per-connection lock (`MAX_TRIES = 10`) — untouched; it remains the guess-rate brake.
- The enrolment-token flow, passkey registration, cookie handling.
- `index.ts`'s `/api/setup` route (its status mapping of `"locked"` stays).

## Git workflow

Branch `plan/007-setup-lock`. Single commit; plain imperative subject; never push.

## Steps

### Step 1: Reorder so a correct proof wins; keep the global counter for recording only

Change the method to:
```ts
this.sql.exec("DELETE FROM tries WHERE at < ? OR key != ?", now - LOCK_MS, setupKey);
const mine = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tries WHERE who = ?", who).one().n;
if (mine >= MAX_TRIES) return { error: "locked" };
if (!same(given, expected)) {
    this.sql.exec("INSERT INTO tries (at, key, who) VALUES (?, ?, ?)", now, setupKey, who);
    return { error: "wrong key" };
}
```
i.e. **delete the `all` count and the `all >= MAX_TRIES_ALL` check entirely**, along with the now-unused `MAX_TRIES_ALL` constant (keep `MAX_TRIES`). Update the comment at `dashboard.ts:83` ("Wrong setup keys per connection per hour...") — the phrase "from everywhere together: only a large botnet reaches the second" goes away.

Security reasoning to inline as a comment where the lock was: the per-/64 cap bounds any single network's guess rate; a distributed attacker's aggregate rate is bounded by their footprint, and the proof comparison is a constant-time equality against a 12+ character passphrase — the global cap only ever rejected the legitimate owner.

**Verify**: `cd server && npm run typecheck` → exit 0; `grep -n "MAX_TRIES_ALL" server/src/dashboard.ts` → no matches.

### Step 2: Regression test

In `server/test/dashboard.test.ts` (devServer-based harness), add: insert ~1000 `tries` rows directly (or drive 1000 wrong proofs quickly via distinct fake `CF-Connecting-IP`s — the harness's `passkey.ts`/devServer plumbing shows how IPs are faked; direct SQL seeding via the harness's storage access is fine if it exists), then submit a **correct** proof from a clean address and assert enrolment succeeds (a token is returned).

**Verify**: `cd server && npm test` → all pass including the new case.

### Step 3: Align the doc

In `docs/security.md:38`, the sentence "Wrong keys are counted per internet connection: after 10 in an hour, that connection has to wait." remains accurate — confirm it needs no change, and check the surrounding paragraph for any implication that a global counter exists (there is none at HEAD; if you find one, fix it).

**Verify**: `git diff docs/security.md` → either empty or a one-sentence correction.

## Test plan

One new test as in Step 2; existing dashboard setup tests (wrong-key counting, per-connection lockout) must pass unchanged — they prove the brake is intact.

## Done criteria

- [ ] `cd server && npm run typecheck` exits 0
- [ ] `cd server && npm test` passes with the new case
- [ ] `grep -c "MAX_TRIES_ALL" server/src/dashboard.ts` → 0
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The `setup` method has drifted (different counting, different lock constants).
- Existing tests assert the global-lock behavior deliberately (a test that *expects* a correct proof to be locked out) — if so, STOP and report; that would mean the global cap is a deliberate owner decision, not drift.

## Maintenance notes

- The `tries` table now only ever holds per-/64 rows within the last hour — bounded, no growth concern.
- If the owner ever wants an aggregate signal for observation (not enforcement), count rows read-only in the dashboard stats — do not re-add a rejection path.
