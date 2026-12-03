# Plan 027: Remove the production-dead two-rotation device-removal flow (VaultKeys.remove + nextRecovery)

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/keys.ts plugin/src/devices.ts plugin/test/keys.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED — persisted `KeyState.nextRecovery` from older plugin builds may sit in real devices' IndexedDB; the removal must tolerate and clear it, not choke on it
- **Depends on**: none (separate from plan 026 by design — this one changes protocol-state semantics, that one does not)
- **Category**: tech-debt
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

Production removes devices exclusively through the one-rotation `removeFromEngine` flow (`plugin/src/devices.ts:110`); the two-rotation `VaultKeys.remove()` — which defers a new recovery key into `KeyState.nextRecovery` for a second rotation — is called **only by tests**. Its deferral machinery (a persisted state field, re-queue logic in `accept`, clears in `setHead`/`blocked`, and `legacyNext` threading through `rotate`/`queue`) is ~30 lines of protocol state that no production code can set. `removeFromEngine`'s own comment documents the supersession (`keys.ts:270-271`: "Engine removal includes the already-confirmed kit in the one pending record").

## Current state

(All `plugin/src/keys.ts` unless noted — read each before editing:)
- `:266-268` — `remove()`: the only setter of `nextRecovery` via `queueRemoval(id, undefined, recovery)` → `rotate(..., legacyNext)` (`:488`) → `queue` (`:497`) → `:507`: `if (wrap?.legacyNext) this.s.nextRecovery = {...}`.
- `:42-46` — `nextRecovery?: { pub: Uint8Array; sealed: Uint8Array }` — a **persisted** `KeyState` field.
- Consumers of the field: re-queue in `accept` (`:429-433`), clear in `setHead` (`:446`, adjacent to a pending-superseded alert — only the `s.nextRecovery = undefined;` line is removable there), clear in `blocked` (`:523`).
- Test callers: `plugin/test/keys.test.ts:74,144,179,186,204,221,228` (grep `\.remove(` in that file at your HEAD and enumerate the exact cases; some assert `nextRecovery` behavior, e.g. `:196`).
- `removeFromEngine` (`keys.ts:270+`) — the live path; **untouched**.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |
| Targeted | `cd plugin && npm test -- --test-name-pattern "keys|removal|recovery"` | keys family passes |

## Scope

**In scope**:
- `plugin/src/keys.ts`
- `plugin/test/keys.test.ts` (port the recovery-after-removal cases to `removeFromEngine`)

**Out of scope**:
- `removeFromEngine`, the rotation wire, `Head`/record verification — all untouched.
- `plugin/src/devices.ts` (the caller of the live path).
- Server-side rotation handling (`installRotationList` etc. — the server accepts what arrives; nothing persisted references `nextRecovery` there).

## Git workflow

Branch `plan/027-next-recovery-removal`. Commit per step; plain imperative subjects; never push.

## Steps

### Step 1: Port the tests first

In `keys.test.ts`, find every case calling `remove()` (grep `.remove(` — mind `removeEventListener` noise). For each: read its intent. Cases verifying *removal itself* (epoch bump, member list, token rotation) port to `removeFromEngine` with the same assertions. Cases verifying the **deferred second rotation** (`nextRecovery` set → later rotation carries the new recovery) have no production analog — delete them, and record the deletions in the commit message (their behavior is the thing being removed).

**Verify**: `cd plugin && npm test -- --test-name-pattern keys` → passes with the ported cases.

### Step 2: Delete the machinery

- Delete `remove()` (`:266-268`) and `queueRemoval`'s recovery-deferral parameter threading (read its signature — only `remove` passes the recovery; `removeFromEngine` uses a different queueing call — do not change the live path's call).
- Delete the `nextRecovery` field from `KeyState` (`:42-46`), the re-queue in `accept` (`:429-433`), the clear in `setHead` (`:446` — only that one line; keep the surrounding alert logic), the clear in `blocked` (`:523` — again only the field's line), and the `legacyNext` parameter on `rotate`/`queue` (`:488`, `:497`, `:507`).

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0; `grep -c "nextRecovery\|legacyNext" plugin/src` → 0.

### Step 3: Tolerate stale persisted state

A device that ran an older plugin build may still hold `nextRecovery` in its stored `KeyState`. In `VaultKeys.open` (or wherever the stored state is first read/validated — find the state-reading path and its tolerance patterns for unknown fields; the state loader likely ignores unknown fields already — **verify**), add a one-line normalization: if a loaded state object carries a truthy `nextRecovery`, delete it before use (a one-time inert-field cleanup; the field's consumers are gone, so it is harmless either way — this is belt-and-braces for future state-shape strictness).

**Verify**: `cd plugin && npx tsc -noEmit && npm test` → all pass.

## Test plan

- The ported `keys.test.ts` cases (removal via `removeFromEngine`) are the regression net for the live path.
- Optionally add one case: a hand-seeded `KeyState` with a stale `nextRecovery` loads cleanly and the field is gone after `open` (proves Step 3).

## Done criteria

- [ ] `grep -rn "nextRecovery\|legacyNext" plugin/src` → no matches
- [ ] `grep -c "\.remove(" plugin/test/keys.test.ts` → 0 (all cases ported or deliberately deleted, listed in the commit message)
- [ ] `cd plugin && npx tsc -noEmit && npm test` pass
- [ ] Stale persisted `nextRecovery` is tolerated (Step 3, tested)
- [ ] `git status` shows only the two in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- `removeFromEngine` at your HEAD also reads or sets `nextRecovery` (grep before Step 2) — that would mean the deferral is live after all; STOP and report.
- A keys test case cannot be ported without changing what it verifies (i.e. it depends on the two-rotation sequencing itself) — delete it, list it in the commit message, and continue (that is the plan's intent), but report any case whose deletion loses coverage of the **live** removal path.
- The state loader validates stored fields strictly (unknown-field rejection) — then Step 3 is mandatory, not belt-and-braces; implement it and note it.

## Maintenance notes

- The deleted tests are the only record of the two-rotation design; the commit message should name each and one-line why the flow was retired (superseded by `removeFromEngine`'s one-rotation record, per the comment at `keys.ts:270-271`).
- If a future feature wants deferred-recovery-after-removal again, it must re-derive from the sealed-list protocol, not resurrect this field.
