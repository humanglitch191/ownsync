# Plan 024: Delete the 0.1.x genesis migration machinery no client can reach

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- server/src/index.ts server/src/wire.ts server/test/server.test.ts server/public/app.js server/src/dashboard.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S–M
- **Risk**: LOW–MED (see the upgrade-path argument below; the one exposed edge is a user jumping 0.1.x → a cached 0.2.0-0.2.6 binary, whose staged parts would be refused — which is already the case for 0.2.12)
- **Depends on**: coordinate with plan 023 (if both are approved, land this first — it shrinks 023's blast radius); either order works
- **Category**: tech-debt
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

The genesis staging path (`migrationEstimate` → `stagePart` → `genesis` → `installGenesis`) migrated 0.1.x vaults to the attachment-table format. **No client that can exist on the current release path sends these frames**: the 0.2.12 plugin contains zero references to `stagePart`/`genesis`/`migrationEstimate` (grep-verified), and a 0.2.12 plugin facing a non-migrated legacy vault is closed with "Vault requires migration" (`index.ts:702`) — it cannot complete or resume a table migration either. The only senders are 0.1.x-era binaries with their own baked codec. ~250-300 source lines plus their tests and settings bookkeeping serve that unreachable population.

## Current state

(All `server/src/index.ts` unless noted — verify each at your HEAD before deleting:)
- Frame branches: `:741-775` — `migrationEstimate` (budget query + `migrationNeedsWrites` bookkeeping at `:756-760`), `stageRow` refusal (`:763`), `stagePart`/`genesis` staging.
- Handlers: `:858-871` `migrationFailed`, `:873-881` `cleanAbandonedParts` (**read its other callers first** — it also cleans `update_parts`, which serves 0.2.0-0.2.6 multipart note updates and is NOT genesis-only), `:883-886` `discardParts` (same caution), `:888-894` `genesisParts`, `:898-922` `genesis`, `:924-958` `installGenesis`.
- Schema: `genesis_parts` table (`:213`); `update_parts` (`:189`) is multipart-note-update, **keep** unless plan 023's Phase 2 removed multipart too.
- Fields: `migrationNeedsWrites`/`migrationFailureDay` (`:120-121`), surfaced in `stats()` (`:1456-1458`) and the dashboard UI (`server/public/app.js` — grep `migration` there).
- Wire codecs: `server/src/wire.ts:396-457` — `estimateGenesis`/`packGenesis` are imported **only by `server/test/server.test.ts:11`**; `unpackGenesis`/`genesisWrites`/frame codes 19/20/23/24 at `:141-142` are imported by index.ts and tests.
- `LEGACY_CHUNKS = -1` and the genesis marker logic (`:48`, `installGenesis`) — genesis-only.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Confirm zero client references | `grep -rn "stagePart\|migrationEstimate\|packGenesis\|estimateGenesis" plugin/src` | no matches |
| Server typecheck/tests | `cd server && npm run typecheck && npm test` | exit 0 / all pass |
| Dashboard grep | `grep -n "migration" server/public/app.js server/src/dashboard.ts` | enumeration before UI removal |

## Scope

**In scope**:
- `server/src/index.ts` (the genesis-only branches/handlers/fields listed above)
- `server/src/wire.ts` (`estimateGenesis`, `packGenesis`, `unpackGenesis`, `genesisWrites`, genesis frame codes — keep `update_parts`-serving codecs)
- `server/test/server.test.ts` (genesis sections; move `packGenesis`/`estimateGenesis` imports out with them)
- `server/public/app.js` + `server/src/dashboard.ts` (the migration status UI fields, only if they exist solely for the 0.1.x migration UX)
- `server/src/items.ts` — no (engine paths untouched)

**Out of scope**:
- `update_parts`/`finishUpdate`/multipart note updates (0.2.0-0.2.6 clients) — those belong to plan 023's ruling.
- The `attachments`/`versions`/`version_chunks` schema tables and any data-migration ALTERs in `schema()` — existing vaults' data.
- `refreshMultipart` and the devices-table multipart columns.

## Git workflow

Branch `plan/024-genesis-removal`. Commit in the order of the steps; plain imperative subjects; never push.

## Steps

### Step 1: Confirm the reachability argument at your HEAD

Run the Commands' first grep (zero plugin references) and read `index.ts:702` (the 0.2.12 "Vault requires migration" close). Also grep `server/test/` for which tests exercise genesis (`grep -n "genesis\|stagePart" server/test/server.test.ts`) — those sections move or go.

### Step 2: Delete the genesis path

- Remove the frame branches (`migrationEstimate`, `stageRow` refusal, `stagePart`, `genesis`) from `webSocketMessage`. Sessions sending those frame codes now fall to the trailing bad-message close — acceptable for unreachable frames (add one comment: "0.1.x-only frames; no client on any release path sends them").
- Delete `genesisParts`, `genesis`, `installGenesis`, `migrationFailed` (read its callers — it is also called from the `stagePart` catch; with both gone, check whether `migrationFailed` has non-genesis callers before deleting).
- Slim `cleanAbandonedParts`/`discardParts` to the `update_parts` leg only (keep the function; remove the `genesis_parts` leg and the table name from its union).
- Delete `migrationNeedsWrites`/`migrationFailureDay` fields and their `stats()` surfacing; remove the dashboard UI elements that display them (grep `app.js` — if the UI also renders the *table-migration* status that 0.2.0-0.2.6 plugins still report via other means, keep that part; read carefully).
- Delete from `wire.ts`: `estimateGenesis`, `packGenesis`, `unpackGenesis`, `genesisWrites`, and the genesis-only client/server frame codes — **before removing each, grep the whole `server/` tree for its consumers**; `MAX_TABLE_FRAME`/`GENESIS_PART_BYTES` may be shared (`wire.ts:444-446` bounds staged rows) — keep shared constants, delete genesis-only ones.

**Verify**: `cd server && npm run typecheck` → exit 0.

### Step 3: Tests

Remove the genesis test sections from `server.test.ts` (their subject no longer exists). Keep any test that covers `update_parts`/multipart note updates. If a removed section also asserted the `migrationFailed` UX used by note updates, split rather than delete.

**Verify**: `cd server && npm run typecheck && npm test` → all pass.

## Test plan

- The surviving suite must cover: hello/auth, membership, note updates (multipart), reads, move, snapshots, history. The removed sections' coverage goes with the feature.
- Add nothing; the point is deletion.

## Done criteria

- [ ] `grep -rn "stagePart\|migrationEstimate\|packGenesis\|estimateGenesis\|installGenesis\|genesisWrites" server/src` → no matches
- [ ] `grep -c "genesis" server/src/index.ts` → 0 (schema comments about historical tables may remain; no live code)
- [ ] `cd server && npm run typecheck && npm test` pass
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- Any surviving caller of `cleanAbandonedParts`/`discardParts`/`migrationFailed` exists that serves non-genesis flows you cannot cleanly separate — leave that function intact and delete only its genesis legs; report the remainder.
- `unpackGenesis` turns out to be used by a **read** path (the move/import flow reading a staged-but-never-committed vault) — grep `plugin/src/import` for it before deleting; if found, keep it and delete only the write side.
- A dashboard test (`dashboard.test.ts`, `device-status-ui.test.ts`) pins the migration UX fields — adapt only the fields this plan removes; if the test's intent is broader (migration status generally), STOP and report.

## Maintenance notes

- A vault with staged-but-uncommitted `genesis_parts` rows at upgrade time: those rows become inert orphans inside the DO's storage. Optionally add them to `erase()`'s table list if not already there (read `:1474` — `genesis_parts` is already in the erase list at HEAD; no action).
- After plan 023 Phase 2 lands, revisit whether `update_parts` follows the same fate — it is the 0.2.0-0.2.6 analog.
