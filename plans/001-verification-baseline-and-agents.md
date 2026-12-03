# Plan 001: Establish a one-command verification baseline and an AGENTS.md source of truth

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- package.json plugin/package.json server/package.json protocol/package.json docs/development.md .github/workflows/ci.yml`
> If any in-scope file changed since this plan was written, compare the "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1 — this plan is a prerequisite for trust in every other plan's verification
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: dx
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

The repository (three packages: `plugin/`, `server/`, `protocol/`) has no root manifest, no one-command verification, no agent instructions file, and no declared Node version. Server tests silently require `plugin/node_modules` (cross-package `fake-indexeddb`), so "the server suite passed" can mean an incomplete run, and any executor model must guess commands and boundaries. This plan makes "the repo works" a single command and writes down the rules agents must know.

## Current state

- Repo root contains only: `.github/`, `docs/`, `plugin/`, `protocol/`, `scripts/`, `server/`, `LICENSE`, `README.md`, `manifest.json`, `versions.json`. No root `package.json`, no `AGENTS.md`/`CLAUDE.md`, no `.nvmrc`, no `.editorconfig`.
- Per-package commands (verified at HEAD):
  - `plugin`: `npm test` = `node --import jiti/register --test --test-concurrency=1 "test/**/*.test.ts"`; `npm run build` = `tsc -noEmit && node esbuild.config.mjs` and **refuses without `OWNSYNC_OPEN_BYTES`** (see `plugin/esbuild.config.mjs:8-10`).
  - `server`: `npm test` = `node --test --test-concurrency=1 test/*.test.ts`; `npm run typecheck` = `wrangler types && tsc -p .` (regenerates `server/worker-configuration.d.ts`).
  - `protocol`: `npm test` = `node --test`.
- `server/test/itemsConnection.test.ts:656` loads `fake-indexeddb/auto` via `createRequire(new URL("../../plugin/package.json", ...))` — server tests only run if the plugin's dependencies are installed.
- `.github/workflows/ci.yml` targets Node 26; no `engines` field exists in any package.json.
- `docs/development.md:8` documents per-package installs but no Node version, no plugin-before-server prerequisite, and no `OWNSYNC_OPEN_BYTES` note.
- `.github/workflows/ci.yml:31` contains a comment claiming the plugin's tests run the Worker under `wrangler dev` — plugin tests use mocked sockets; it is the **server** tests that spawn `npx wrangler dev` (`server/test/devServer.ts:45`). Verify the exact comment text before editing.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Install plugin deps | `cd plugin && npm ci` | exit 0 |
| Install server deps | `cd server && npm ci` | exit 0 |
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |
| Server tests | `cd server && npm test` | all pass |
| Protocol tests | `cd protocol && npm test` | all pass |
| Root verify (after this plan) | `npm run verify` (repo root) | all of the above pass in sequence |

Node ≥ 22.18 required (server tests use native TS type-stripping and `node:sqlite`; CI uses 26).

## Scope

**In scope** (the only files you should create or modify):
- `/package.json` (create)
- `/AGENTS.md` (create)
- `/.nvmrc` (create)
- `plugin/package.json`, `server/package.json`, `protocol/package.json` (add `engines` only)
- `docs/development.md`
- `.github/workflows/ci.yml` (comment fix only)

**Out of scope**:
- No code changes anywhere under `plugin/src`, `server/src`, `protocol`.
- No npm workspaces — the release flow and Deploy-to-Cloudflare path assume a self-contained `server/`.
- Do not commit generated `plugin/main.js`, `server/worker-configuration.d.ts`, or `.wrangler/`.

## Git workflow

- Branch `plan/001-verify-baseline` off `main`. Commit per step; subject lines are plain imperative one-liners matching `git log` style (e.g. "A note no longer stays 'sending' after an editor opens mid-projection"). Never push.

## Steps

### Step 1: Create the root `package.json` with a `verify` script

Create `/package.json`:

```json
{
	"name": "ownsync",
	"private": true,
	"scripts": {
		"verify": "npm test --prefix protocol && npm ci --prefix plugin && npm test --prefix plugin && OWNSYNC_OPEN_BYTES=8000000 npm run build --prefix plugin && npm ci --prefix server && npm run typecheck --prefix server && npm test --prefix server"
	}
}
```

Notes: `npm ci` steps are included so `verify` is self-sufficient on a fresh checkout; `OWNSYNC_OPEN_BYTES=8000000` is an arbitrary legal value for the build gate only. Do not add `"workspaces"`.

**Verify**: `npm run verify` from the repo root → exit 0, all suites pass.

### Step 2: Write `/AGENTS.md`

Create `AGENTS.md` at the root containing exactly these facts (keep it under ~60 lines):
- The three packages and their test/typecheck commands (from the Commands table above), plus "server tests require plugin deps installed first".
- Node requirement (≥22.18; CI uses 26; `.nvmrc` present).
- `OWNSYNC_OPEN_BYTES` is required for `plugin`'s build; typecheck alone needs nothing.
- Generated/never-commit files: `plugin/main.js` (committed only by the release flow), `server/worker-configuration.d.ts` (regenerated by `wrangler types`), `.wrangler/`.
- The load-bearing architectural constraint: `yjs`/`lib0` may be imported **only** under `plugin/src/import/**` (the 0.2.6 import path); `plugin/test/import/boundary.test.ts` enforces this — never weaken that test.
- Hard invariants (paraphrase, one line each): never overwrite/drop user text silently; every save is sealed with a revision check; zero-knowledge Worker (no content inspection, no room logic); every disk write goes through the exact-text writer in `plugin/src/adapter/files.ts` or the editor-diff path; no Worker background timers (all pruning lazy, inside ordinary writes); bounded memory and message sizes (per-file limits + total decrypt budget).
- Git rule: executors work on `plan/NNN-*` branches, never push; the coordinator merges.

**Verify**: file exists; `grep -c "OWNSYNC_OPEN_BYTES" AGENTS.md` → ≥ 1.

### Step 3: Pin the Node version

- Add `"engines": { "node": ">=22.18" }` to `plugin/package.json`, `server/package.json`, `protocol/package.json`.
- Create `/.nvmrc` containing `26`.

**Verify**: `cd server && npm test` still passes (engines is advisory unless engine-strict).

### Step 4: Fix `docs/development.md` and the CI comment

- In `docs/development.md`, replace the install instructions (around line 8) with: the Node version requirement; "install `plugin/` first, then `server/` (server tests use the plugin's `fake-indexeddb`)"; the root `npm run verify` one-liner; and the `OWNSYNC_OPEN_BYTES` build requirement.
- In `.github/workflows/ci.yml`, correct the comment at ~line 31 so it says the **server** suite runs the Worker under `wrangler dev`, not the plugin suite. Read the surrounding lines first and only fix what is factually wrong.

**Verify**: `git diff .github/workflows/ci.yml` shows a comment-only change (no YAML structure changes).

## Test plan

No new tests — this plan is verification infrastructure. The root `npm run verify` command is the deliverable and its clean exit is the test.

## Done criteria

- [ ] `npm run verify` from repo root exits 0 on a clean checkout
- [ ] `AGENTS.md`, `.nvmrc`, root `package.json` exist
- [ ] All three package.json files carry `"engines": { "node": ">=22.18" }`
- [ ] `git status` shows no modifications outside the in-scope list
- [ ] `plans/README.md` status row updated

## STOP conditions

- `npm run verify` fails in a way not caused by this plan's own files (i.e. the suites were already broken) — report which suite and the failure, do not fix product code.
- The CI comment at ci.yml:31 does not match the description above (text moved or already correct).
- Any step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Every later plan's executor should be pointed at `AGENTS.md` first; keep it current when commands change.
- If npm workspaces are ever introduced (rejected here deliberately), revisit the root verify script.
- Reviewer: check that `verify` includes the plugin **build**, not just tests — the build's `tsc -noEmit` plus esbuild define-gate is the only place type errors in `plugin/src` fail.
