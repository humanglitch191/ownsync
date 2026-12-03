# Plan 003: Release publishes only after tests pass; CI caches dependencies

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- .github/workflows/ci.yml .github/workflows/release.yml`
> On any diff, compare "Current state" against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1 — this gate should exist before any other plan's changes land
- **Effort**: S
- **Risk**: LOW for caching/concurrency; MED for the test gate (slower releases)
- **Depends on**: none
- **Category**: dx / security (release supply chain)
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

`release.yml` builds and attests `main.js` with **no test run and no dependency on CI** (verified: no `npm test` and no `needs:` key in the file at HEAD). A signed tag can publish while the test job is still running, or after it failed. Separately, every CI run re-downloads both dependency trees and workerd because `actions/setup-node` is used without `cache: npm`, and pushes run to completion even when superseded.

The product's security story leans on the release signature and build attestation (`docs/security.md:56-57`); publishing untested builds is the weakest link in that chain.

## Current state

- `.github/workflows/ci.yml` (~lines 17-22): `actions/setup-node@v7` with a Node 26 version, **no `cache:` key**; triggers on every push and pull_request; no `concurrency:` block; runs protocol → server → plugin suites sequentially in one job.
- `.github/workflows/release.yml`: `checkout@v7`, `setup-node@v7`, `attest-build-provenance@v4` as floating major tags (~lines 21, 32, 52); a Build step (`npm run build` — note: this step needs `OWNSYNC_OPEN_BYTES` in the environment or it fails; check the file for how it is currently provided) and no test invocations, no `needs:`.
- `server/.github/workflows/update-ownsync.yml:30` pins its action to a commit SHA — the repo already has a pinning precedent.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Workflow lint (best available) | `python3 -c "import yaml,sys; yaml.safe_load(open('.github/workflows/release.yml')); yaml.safe_load(open('.github/workflows/ci.yml'))"` | exit 0 |
| Resolve action SHAs | `git ls-remote https://github.com/actions/checkout refs/tags/v7.*` (etc.) | prints refs |
| Root verify | `npm run verify` (after plan 001) | exit 0 |

## Scope

**In scope**:
- `.github/workflows/ci.yml`
- `.github/workflows/release.yml`

**Out of scope**:
- `server/.github/workflows/update-ownsync.yml` (already SHA-pinned)
- `.github/workflows/site.yml`
- Any product code, any test.

## Git workflow

Branch `plan/003-release-gate`. Commit per step; plain imperative subjects; never push.

## Steps

### Step 1: Add dependency caching and run cancellation to `ci.yml`

- Add to the `setup-node` step: `cache: npm` and `cache-dependency-path: |` listing `plugin/package-lock.json` and `server/package-lock.json`.
- Add at workflow level:
  ```yaml
  concurrency:
    group: ci-${{ github.ref }}
    cancel-in-progress: true
  ```

**Verify**: YAML parses (command above); `git diff` shows only additions in ci.yml.

### Step 2: Gate the release on tests

In `release.yml`, before the existing Build step, add a step (or a `tests` job the release job `needs:`) that runs the three suites:
```yaml
- run: npm ci --prefix plugin && npm test --prefix plugin
- run: npm ci --prefix server && npm test --prefix server
- run: npm test --prefix protocol
```
Match the file's existing step style (read it fully first). If the workflow is single-job, prefer adding the steps inline before Build — simplest and keeps the attestation in the same job. If it is multi-job, add `needs: tests` to the publish/attest job.

**Verify**: YAML parses; `grep -n "npm test" .github/workflows/release.yml` → ≥ 2 matches.

### Step 3: Pin the actions used by `release.yml`

For each `uses:` with a floating tag (expect `actions/checkout@v7`, `actions/setup-node@v7`, `actions/attest-build-provenance@v4`), resolve the exact commit SHA the tag points at (`git ls-remote https://github.com/actions/<repo> refs/tags/<tag>` — use the tag's current commit) and change the line to `uses: actions/<repo>@<sha> # v<major>.<minor>`. Match the pinning style of `server/.github/workflows/update-ownsync.yml:30`.

**Verify**: `grep -n "uses:" .github/workflows/release.yml` → every line pins a 40-hex SHA.

## Test plan

- No automated test for workflows; the parse check plus a pushed-run observation (coordinator's job) is the verification. Note in the commit message that the first release after this change will run ~minutes longer.

## Done criteria

- [ ] Both workflows parse as YAML
- [ ] `ci.yml` has `cache: npm` with both lockfile paths and a `concurrency` block
- [ ] `release.yml` runs all three suites before building/attesting
- [ ] All `uses:` in `release.yml` are SHA-pinned with the version in a trailing comment
- [ ] `git status` shows only the two workflow files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- `release.yml` structure differs materially from the description (e.g. it already has a test gate, or the build step already receives `OWNSYNC_OPEN_BYTES` some other way that your change would break).
- You cannot resolve an action's SHA (network unavailable) — leave that one tagged and report it.
- The Build step needs `OWNSYNC_OPEN_BYTES` and adding tests changes how env reaches it — if in doubt, only add test steps and leave the Build step untouched.

## Maintenance notes

- Release wall-time increases by roughly the plugin+server suite duration; if that becomes painful, the suites can move to a `needs:` job that CI already runs (dedupe via workflow_run) — out of scope here.
- When actions get upgraded, re-resolve SHAs; the trailing comments keep the human-readable version.
