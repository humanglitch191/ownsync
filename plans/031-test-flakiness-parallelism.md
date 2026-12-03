# Plan 031: Bound the flaky patterns in server tests and parallelize the plugin suite

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- server/test/devServer.ts server/test/dashboard.test.ts server/test/itemsConnection.test.ts server/test/server.test.ts plugin/package.json server/package.json`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P3
- **Effort**: S–M
- **Risk**: LOW for timeouts/polling; MED for the concurrency split (a parallelization that exposes hidden shared state must be reverted for that file, not fought)
- **Depends on**: plan 002 ideally (declared test deps make lockstep version changes safe)
- **Category**: tests / dx
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

The server suite's worst failure modes are environmental: a `wrangler dev` spawn that waits for "Ready on" **with no timeout** hangs the whole CI run for 30 minutes; fixed sleeps and 50×50 ms poll loops flake on slow runners. Meanwhile the plugin suite runs entirely serialized (`--test-concurrency=1`) although Node's runner isolates test files in separate processes — the stated reason (shared `fake-indexeddb` globals) does not hold across files, so most plugin unit files pay serialization they do not need.

## Current state

- `server/test/devServer.ts:42` — random port pick without retry; `:45` — spawns `npx wrangler dev`; `:50-55` — waits for "Ready on" with **no timeout**.
- `server/test/dashboard.test.ts:102` — polls 50×50 ms for a device row to appear.
- `server/test/itemsConnection.test.ts:34-36` — waits up to 800×10 ms.
- `server/test/server.test.ts:297,331` — fixed 20 ms sleeps.
- `plugin/package.json:9` and `server/package.json:8` — both pin `--test-concurrency=1`.
- Node's test runner runs each test file in its own child process; `fake-indexeddb/auto` globals are per-file (`plugin/test/engine/localItem.test.ts:1` etc.). Server tests spawn real Workers (devServer), which does justify staying serial **there**.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Server tests (serial, stays) | `cd server && npm test` | all pass |
| Plugin tests (new split) | `cd plugin && npm test` | all pass |
| Plugin parallel dry run | `cd plugin && node --import jiti/register --test "test/**/*.test.ts" --exclude-files "test/import/**"` (default concurrency) | passes or names its failing files |

## Scope

**In scope**:
- `server/test/devServer.ts`, `server/test/dashboard.test.ts`, `server/test/itemsConnection.test.ts`, `server/test/server.test.ts` (timeouts/polling only)
- `plugin/package.json` (test scripts)

**Out of scope**:
- `server/package.json`'s `--test-concurrency=1` — stays (real Worker spawns).
- Any assertion logic; only waiting/timeout mechanics change.
- The plugin's import/integration family if it needs isolation — they stay serial via the script split, not by reverting everything.

## Git workflow

Branch `plan/031-test-flakiness`. Commit per part; plain imperative subjects; never push.

## Steps

### Step 1: Bounded readiness in devServer

In `devServer.ts`: wrap the "Ready on" wait in a deadline (e.g. 60 s); on expiry, kill the spawned process, print its captured stderr (add stderr capture if absent), and fail the test with a message naming the port and the last output line. Retry a port collision once with a fresh random port before failing.

**Verify**: `cd server && npm test` → passes; simulate failure once by pointing the spawn at a bad entry (scratch change, revert) and confirm the error is quick and diagnostic rather than a hang.

### Step 2: Condition polling under deadlines

- `dashboard.test.ts:102` and `itemsConnection.test.ts:34-36`: keep the existing poll loops but add a deadline (the existing bounds are already generous — mainly ensure the failure path reports the unmet condition's name).
- `server.test.ts:297,331`: replace the fixed 20 ms sleeps with a short condition wait only if the surrounding assertion depends on time passing; if the sleep is merely sequencing, leave it (20 ms fixed is harmless) and note it as accepted.

**Verify**: `cd server && npm test` → passes.

### Step 3: Split the plugin suite by isolation class

In `plugin/package.json`:
```json
"test": "npm run test:parallel && npm run test:serial",
"test:parallel": "node --import jiti/register --test \"test/**/*.test.ts\"",
"test:serial": "node --import jiti/register --test --test-concurrency=1 \"test/import/**\" test/engine/pairingJoin.test.ts"
```
(The exact serial list is empirical — see the verification loop below.) Method:
1. Run the full suite at default concurrency; note failures.
2. Each failing file either has real shared state (socket harness, indexedDB file handles, clock) → move it to `test:serial` — or the failure is a genuine isolation bug worth reporting separately; do not paper over it.
3. Iterate until `npm test` (the chained form) is green twice in a row.
Record the final serial list in the commit message.

**Verify**: `cd plugin && npm test` twice consecutively → both green; compare wall time before/after (`time npm test`) and record the delta.

## Test plan

- Every existing test passes; the deliverables are the timeout guard (Step 1) and the measured wall-time delta (Step 3's `time` output in the commit message).

## Done criteria

- [ ] devServer readiness has a deadline, kills on expiry, and prints stderr
- [ ] `cd server && npm test` passes
- [ ] `plugin/package.json` has the split scripts; `cd plugin && npm test` passes twice consecutively
- [ ] Wall-time delta recorded in the commit message
- [ ] `plans/README.md` status row updated

## STOP conditions

- Default-concurrency failures persist after moving every plausibly-stateful file to the serial list (>5 files) — revert to `--test-concurrency=1` for everything and report the file list (that itself is a finding: hidden cross-file coupling worth an owner's attention).
- A parallelization failure looks like product nondeterminism rather than test isolation (e.g. two files' fake transports interacting) — revert the split, report; do not add sleeps.

## Maintenance notes

- New plugin test files default to `test:parallel`; only a demonstrated shared-state need moves a file into `test:serial` — the list should stay short.
- The devServer deadline (60 s) can tighten once observed; start generous.
