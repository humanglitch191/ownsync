# Plan 006: Strip Unicode format characters from stored names, matching the documented guarantee

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- server/src/index.ts server/public/app.js server/test/server.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

`docs/security.md:30` promises "control and format characters stripped" for names arriving from other devices. The plugin enforces that (`memberSettings.ts:3` strips `\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}`), but the **server's** sanitizer strips only C0 controls and DEL — so a vault member can store a device or vault name containing bidi overrides and zero-width characters that the dashboard renders raw (text nodes, no HTML injection, but visual bidi spoofing). The implementation drifts below the documented guarantee; this plan makes the server match the doc.

## Current state

- Server sanitizer, `server/src/index.ts:273` (inside the `names` action handler):
  ```ts
  // No control characters: kept to printable text.
  const clean = (x: unknown) => (typeof x === "string" ? Array.from(x).filter((c) => c >= " " && c !== "\u007f").join("").trim().slice(0, 40) : "");
  ```
- Plugin sanitizer (the contract to match), `plugin/src/ui/memberSettings.ts:2-4`:
  ```ts
  export function cleanName(name: unknown): string {
      return typeof name === "string" ? [...name.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "")].slice(0, MAX_NAME).join("").trim() : "";
  }
  ```
- The same `clean()` result is stored in the `devices` and `vault_name` tables and echoed in the `names` reply (`index.ts:286,293-298`) and dashboard `stats()` (`index.ts:1435-1465`).
- Wrangler's build target supports Unicode property escapes (ES2018+; the Workers runtime is current V8) — but **verify** the check in Step 1 catches any transpile surprise.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Server typecheck | `cd server && npm run typecheck` | exit 0 |
| Server tests | `cd server && npm test` | all pass |

## Scope

**In scope**:
- `server/src/index.ts` (the `clean()` function only)
- `server/test/server.test.ts` (one new case in the names test section)

**Out of scope**:
- `plugin/src/ui/memberSettings.ts` (already correct).
- The dashboard UI (`server/public/app.js`) — names stored clean need no render-side change. (If you want defense-in-depth there, propose it in the report; do not change app.js in this plan.)
- Any other name handling (`devices` upsert at `index.ts:275` uses `clean()` already and inherits the fix).

## Git workflow

Branch `plan/006-name-sanitizer`. Single commit; plain imperative subject; never push.

## Steps

### Step 1: Widen `clean()` to the plugin's character classes

Replace `index.ts:273` with:
```ts
// No control or format characters (bidi overrides, zero-width marks, surrogates,
// line/paragraph separators): kept to printable text, as the plugin's own display path does.
const clean = (x: unknown) => (typeof x === "string" ? x.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "").trim().slice(0, 40) : "");
```
Note the semantics change slightly (`.slice(0,40)` after removal rather than filtering per code point then trimming) — that is exactly `cleanName`'s behavior and is the intended alignment.

**Verify**: `cd server && npm run typecheck` → exit 0.

### Step 2: Regression test

In `server/test/server.test.ts`, find the `names` action tests (search for `"names"` or the JSON body builder used there) and add one case: POST `/vault/<id>/names` with a device name containing a bidi override (U+202E), a zero-width joiner (U+200D), and a normal word; assert the stored/echoed name contains only the normal word (the reply's `names` map and a subsequent names POST both reflect the cleaned value).

**Verify**: `cd server && npm test` → all pass including the new case.

## Test plan

One new test as in Step 2. Existing names tests must pass unchanged (legitimate names contain none of the stripped classes).

## Done criteria

- [ ] `cd server && npm run typecheck` exits 0
- [ ] `cd server && npm test` passes with the new case
- [ ] `grep -n "p{Cc}" server/src/index.ts` → one match in `clean()`
- [ ] `git status` shows only `server/src/index.ts` and `server/test/server.test.ts` modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The `clean()` at index.ts:273 has moved or already strips format characters.
- The Workers runtime rejects the regex (typecheck or a test failure mentioning invalid regular expression) — report; do not fall back to a hand-rolled code-point filter without confirming the runtime constraint.

## Maintenance notes

- Names already stored with format characters remain until the owning device next reports (devices re-send names hourly; self-healing within an hour of the deploy).
- If `clean()` is ever reused for other inbound strings, keep the character classes in sync with `plugin/src/ui/memberSettings.ts:3` — they are one contract.
