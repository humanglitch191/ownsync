# Plan 002: Make declared dependencies match reality and refresh the stale lockfile

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/package.json plugin/package-lock.json server/package.json scripts/sync-manifest.mjs`
> On any diff, compare "Current state" against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW–MED (declaring `miniflare`/`esbuild` at a wrong version could break the test harness — follow the version-pinning instruction exactly)
- **Depends on**: none (001 recommended first so one command verifies everything)
- **Category**: tech-debt
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

The server test suite imports `esbuild`, `miniflare`, and `ws` without declaring them (they only resolve because wrangler hoists them), and loads `fake-indexeddb` from the **plugin's** node_modules. Any wrangler update that changes its dependency tree, or a bare `npm ci --prefix server && npm test`, breaks the suite with module-not-found. Separately, `plugin/package-lock.json` still records version 0.2.6 while the package is 0.2.12, because `scripts/sync-manifest.mjs` bumps `package.json` but never the lockfile.

## Current state

- `server/package.json` devDependencies declare only `@cloudflare/workers-types`, `typescript` ("5.8"), `wrangler`.
- Undeclared imports: `server/test/itemsConnection.test.ts:7-8` (`esbuild`, `ws`) and `:656` (`fake-indexeddb` via the plugin's package), `itemsRefusal.test.ts:4-5`, `itemsReopen.test.ts:4-5`, `itemsSweep.test.ts:4-5`, `moveHarness.ts:5-6` (`esbuild`, `miniflare`), `rotation-session.test.ts:8` (`typescript`).
- `plugin/package-lock.json:3,9` say `"version": "0.2.6"`; `plugin/package.json:3` says `"version": "0.2.12"`.
- `server/tsconfig.json:13` includes only `["src", "worker-configuration.d.ts"]`; the self-contained generated `worker-configuration.d.ts` (from `wrangler types`) appears to make `@cloudflare/workers-types` unused — this plan verifies that before removing it.
- Typescript is pinned differently per package (`server`: "5.8", `plugin`: "5.8.3").

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Server deps | `cd server && npm ci` | exit 0 |
| Server tests | `cd server && npm test` | all pass (plugin deps must be installed: `cd plugin && npm ci` first) |
| Server typecheck | `cd server && npm run typecheck` | exit 0 |
| Check hoisted versions | `cd server && npm ls esbuild miniflare ws --depth=1` | prints resolved versions |
| Plugin tests | `cd plugin && npm test` | all pass |
| Root verify | `npm run verify` (after plan 001) | exit 0 |

## Scope

**In scope**:
- `server/package.json` (+ lockfile `server/package-lock.json`)
- `plugin/package-lock.json` (version refresh only)
- `scripts/sync-manifest.mjs` (one lockfile-refresh hook)

**Out of scope**:
- Any file under `plugin/src`, `server/src`, `protocol`.
- `plugin/package.json` dependency changes (those belong to the lib0 plan, plan 026).
- Introducing npm workspaces.

## Git workflow

Branch `plan/002-deps-hygiene`. Commit per step; plain imperative subjects; never push.

## Steps

### Step 1: Declare the test-only dependencies at the versions wrangler already resolves

Run `cd server && npm ls esbuild miniflare ws --depth=1` and note the exact resolved versions. Add to `server/package.json` devDependencies, **pinned exactly** to those resolved versions:
- `esbuild`, `miniflare`, `ws` (from wrangler's tree), plus `fake-indexeddb` (use the version from `plugin/package.json`, `6.2.8`, since that is the copy the tests actually load).
Then `cd server && npm install --package-lock-only` to record them without touching node_modules.

**Verify**: `cd server && rm -rf node_modules && npm ci && npm test` → all pass (this proves the suite no longer depends on wrangler's hoisting or on plugin/node_modules for the three named modules; `fake-indexeddb` resolution through the plugin remains and is documented in AGENTS.md — if the test still resolves it via the plugin, that is expected and acceptable).

### Step 2: Verify `@cloudflare/workers-types` is unused, then remove it

Remove `"@cloudflare/workers-types"` from `server/package.json` and run `cd server && npm install --package-lock-only && npm run typecheck`.

**Verify**: typecheck exits 0. If it fails with missing types, restore the devDep and mark this step REJECTED in the plan row (with the failing type names) — do not force it.

### Step 3: Refresh the plugin lockfile version and keep it fresh

- `cd plugin && npm install --package-lock-only` → lockfile `"version"` fields become `0.2.12`.
- In `scripts/sync-manifest.mjs`, after the step that writes `plugin/package.json`'s version, add a child-process call to `npm install --package-lock-only` run with `cwd` set to the `plugin/` directory (match the script's existing style for spawning processes; if it spawns nothing today, use `node:child_process` `execFileSync` with `stdio: "inherit"` and a clear error message on failure). Read the whole script first.

**Verify**: `grep -m2 '"version"' plugin/package-lock.json` → `0.2.12`; `node scripts/sync-manifest.mjs --help` (or a dry-run if the script supports one — read it first; if it always writes, run it on a scratch copy instead of the real tree and report).

### Step 4: Align the typescript pins

Set `server/package.json` `"typescript": "5.8.3"` (the exact version `plugin` pins) and `npm install --package-lock-only`.

**Verify**: `cd server && npm run typecheck` → exit 0.

## Test plan

- No new tests. The existing suites passing after a **clean** `npm ci` in `server` (no plugin install needed except for `fake-indexeddb`) is the deliverable.

## Done criteria

- [ ] `cd server && rm -rf node_modules && npm ci && npm test` passes
- [ ] `npm ls esbuild miniflare ws` in `server` shows them as direct (declared) dependencies
- [ ] `plugin/package-lock.json` version fields read `0.2.12`
- [ ] `scripts/sync-manifest.mjs` refreshes the plugin lockfile
- [ ] `git status` shows no files outside the in-scope list modified (lockfiles regenerated in-place are expected)
- [ ] `plans/README.md` status row updated

## STOP conditions

- Declaring `miniflare` at the resolved version changes workerd behavior or breaks `npm test` in a way that pinning back does not fix.
- `@cloudflare/workers-types` turns out to be required by some import (report which).
- `scripts/sync-manifest.mjs` has no safe insertion point (e.g. it is release-only with side effects you cannot test locally) — in that case leave it untouched and report; the lockfile refresh can be a release-checklist line instead.

## Maintenance notes

- When wrangler is upgraded, re-run `npm ls` and re-pin `esbuild`/`miniflare`/`ws` to the new resolved versions — they must track wrangler's workerd.
- The `fake-indexeddb` cross-package load remains a documented quirk (AGENTS.md); a root workspace would remove it but is deliberately out of scope.
