# Plan 010: Rule on the two DO storage alarms, then drop the one that pure-lazy work replaces

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- server/src/index.ts server/test/server.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P3 (documentation ruling first; the code change is small)
- **Effort**: S
- **Risk**: MED if the Vault alarm is removed incorrectly (multipart unblocking would only happen on the next device connection — acceptable, see below, but must be verified against tests)
- **Depends on**: none
- **Category**: tech-debt / docs
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

The binding constitution (kept in the coordination repo, `ownsync-lab/constitution.md`, Invariant 5) says: **"Zero Worker background timers. No alarms or intervals that keep it awake. All pruning runs lazily in ordinary writes."** The codebase has two Durable Object storage alarms: one is load-bearing for a security property (Pairing expiry), the other (multipart unblocking) duplicates work that already runs lazily on every connection. This plan records the ruling that keeps the invariant honest and removes the redundant alarm.

## Current state

- `server/src/index.ts:1203` — inside `refreshMultipart()`: `if (!activeOld && expiry !== undefined) this.ctx.waitUntil(this.ctx.storage.setAlarm(expiry + SCOPED_SINCE_MS));` schedules a Vault alarm up to 30 days out.
- `server/src/index.ts:1214` — `async alarm() { this.refreshMultipart(); }`
- `refreshMultipart()` already runs lazily at: every device `status` frame (`index.ts:1233`), every socket close (`index.ts:1078`), leave reports (`index.ts:419`), names reports (`index.ts:284`), and `hello` paths. A device connecting is the event that needs the multipart state re-evaluated; the alarm only accelerates it between connections.
- `server/src/index.ts:1687,1702-1705` — Pairing: `setAlarm(Date.now() + PAIRING_TTL_MS)` on PUT, and `alarm()` deletes the sealed payload after the 2-minute TTL. This is load-bearing: without it, an abandoned pairing room keeps the sealed VMK in storage until someone happens to request it. (Note: plan 005 extends this alarm with a tombstone TTL — coordinate the ordering: either land 005 first or make this plan leave Pairing alone entirely, which it does.)
- No `setInterval`, no `scheduled` handler, no `[triggers]` in `wrangler.toml` (verified at HEAD).

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Server typecheck/tests | `cd server && npm run typecheck && npm test` | exit 0 / all pass |
| Targeted | `cd server && npm test -- --test-name-pattern multipart` | multipart tests pass |

## Scope

**In scope**:
- `server/src/index.ts` (remove the Vault `setAlarm` call at ~1203 and the `alarm()` method at ~1214; leave Pairing untouched)
- `server/test/` — only if a test asserts the Vault alarm (grep first)
- The decision record: `ownsync-lab/decisions-2026-12-03.md` (or a new decisions file in the coordination repo at `/home/paseo/workspace/ownsync-lab/`) — **append-only, one paragraph**

**Out of scope**:
- `Pairing.alarm` and its `setAlarm` — load-bearing, kept, and documented by the ruling.
- `refreshMultipart()`'s logic — untouched except for the deleted alarm-scheduling line.
- Any change to the constitution file itself (that is the owner's document; the decision record proposes wording, the owner applies it).

## Git workflow

Two commits across two repos is fine (this repo's branch `plan/010-alarms-ruling`; the lab repo's own conventions for the decision note — if you lack write access there, put the proposed paragraph in your report instead). Never push.

## Steps

### Step 1: Write the ruling

Append one paragraph to the coordination repo's decisions file (`/home/paseo/workspace/ownsync-lab/decisions-2026-12-03.md`, create if absent, matching that repo's decision style — read a prior decisions file first, e.g. `decisions-2026-12-01.md`):

> Invariant 5 ("no alarms or intervals that keep it awake") permits one-shot Durable Object storage alarms whose only job is cleaning up state the object already holds, because they do not keep the object awake between fires. Ruling: (a) the Pairing alarm stays — it enforces the two-minute expiry of a sealed pairing payload, a documented security property; (b) the Vault multipart alarm is removed — `refreshMultipart` already runs lazily on every status, close, leave and names request, so a connection is the correct trigger for re-evaluating multipart readiness.

### Step 2: Remove the Vault alarm

In `index.ts`, delete the `setAlarm` scheduling line (~1203, the whole `if (!activeOld && expiry !== undefined) ...` statement) and the `alarm()` method (~1214). Grep `server/test/` for multipart alarm assertions first — `itemsReopen.test.ts` covers Vault alarm preservation for a different alarm concern (read it: if it tests THIS alarm, adapt the test to assert lazy unblocking on the next connection instead; if it tests another object's alarm, leave it).

**Verify**: `cd server && npm run typecheck && npm test` → all pass; `grep -n "alarm" server/src/index.ts` → only the Pairing class's alarm remains.

## Test plan

- Existing multipart tests (search `multipart` in `server/test/`) must pass. The behavior change: a vault whose last old device ages out becomes multipart-capable at the next status/close/names event instead of at the alarm's fire time — every test that matters drives one of those events.
- No new test required; if you can cheaply add one (status frame from a fresh device after `SCOPED_SINCE_MS` passes → multipart enabled), do so in the file that already covers `refreshMultipart`.

## Done criteria

- [ ] Decision paragraph exists in the lab repo (or in your report if write access was unavailable)
- [ ] `grep -c "setAlarm" server/src/index.ts` → 1 (Pairing only)
- [ ] `cd server && npm run typecheck && npm test` pass
- [ ] `git status` (ownsync repo) shows only `server/src/index.ts` (+ possibly one test file) modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- A server test fails because it explicitly waits for the multipart alarm to fire — report the test name; adapting it is allowed, deleting its intent is not.
- `refreshMultipart()` at your HEAD has other callers of `setAlarm` beyond line 1203.

## Maintenance notes

- If multipart latency-on-first-connection ever becomes a support issue, the alarm can return **with** an updated ruling — do not re-add it silently.
- The constitution file itself is the owner's; the decision record here proposes the clarifying sentence but does not edit it.
