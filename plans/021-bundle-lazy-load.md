# Plan 021: Stop parsing the legacy move reader and QR library on every plugin load

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/esbuild.config.mjs plugin/src/pairing.ts plugin/test/import/boundary.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S for the function-wrapper; M for the separate-artifact variant (choose ONE — the wrapper is the default)
- **Risk**: LOW for the wrapper variant (no packaging changes); MED for the separate-artifact variant (release flow must ship an extra file — do not attempt it without the owner)
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

`main.js` (419,894 bytes minified at HEAD) inlines the fully bundled move-reader IIFE — yjs, lib0, and the whole `import/` backup stack — as raw source inside `loadMoveReader`, so every Obsidian startup on every device parses code that only a legacy 0.2.6 vault ever executes. `qrcode` is statically imported and initialized at module load although the QR renders only on the pairing screen. The wrapper variant defers **parsing** of the move reader to first legacy entry without changing what ships; the QR becomes a dynamic import.

## Current state

- `plugin/esbuild.config.mjs:13-24` — the `move-reader` esbuild plugin:
  ```js
  build.onLoad({filter: /^reader$/, namespace: "ownsync"}, async () => {
      const reader = await esbuild.build({entryPoints:["src/import/obsidianMove.ts"], bundle:true,
          format:"iife", globalName:"moveReader", target:"es2018", external, minify:true, write:false, metafile:true});
      return {contents:"export function loadMoveReader(){"+reader.outputFiles[0].text+";return moveReader;}",
          watchFiles:Object.keys(reader.metafile.inputs).map(p=>resolve(p))};
  });
  ```
- `plugin/src/app/main.ts:24` — `import {loadMoveReader} from 'ownsync:move-reader';` — called only when `moving` (a legacy vault's first engine start, `main.ts:538-551`).
- `plugin/src/pairing.ts:8` — `import QRCode from "qrcode"` (or named — check the exact form); used at `:185` only inside the pairing screen: `void QRCode.toCanvas(canvas, ...)`.
- `plugin/test/import/boundary.test.ts` — asserts the live engine imports no Yjs/`src/import/` modules; it builds the graph and must keep passing.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Build | `cd plugin && OWNSYNC_OPEN_BYTES=8000000 npm run build` | exit 0; main.js written |
| Plugin tests | `cd plugin && npm test` | all pass (includes boundary.test.ts's graph build) |
| Size sanity | `wc -c plugin/main.js` | prints (record before/after) |

## Scope

**In scope** (wrapper variant — the default):
- `plugin/esbuild.config.mjs` (the `onLoad` contents string only)
- `plugin/src/pairing.ts` (dynamic import)
- `plugin/src/app/main.ts` (the `loadMoveReader()` call site — becomes `await loadMoveReader()`; check the surrounding context is async first)

**Out of scope**:
- Any change to `src/import/**` code itself.
- `scripts/sync-manifest.mjs`, release workflows, or packaging (the separate-artifact variant is out unless the owner approves; see Maintenance notes).
- `yjs`/`lib0` staying in `dependencies` — they must stay (the bundle includes them; `npm audit` coverage relies on the manifest).

## Git workflow

Branch `plan/021-bundle-lazy`. Single commit; plain imperative subject; never push.

## Steps

### Step 1: Wrap the move-reader source so it is parsed on first use, not at load

Change the `onLoad` contents to embed the IIFE text as a **string** evaluated via the `Function` constructor:
```js
return {contents:"export function loadMoveReader(){const src=" + JSON.stringify(reader.outputFiles[0].text)
    + ";return new Function(src + ';return moveReader;')();}",
    watchFiles:Object.keys(reader.metafile.inputs).map(p=>resolve(p))};
```
Notes:
- `JSON.stringify` produces a safe JS string literal of the bundle; the engine no longer parses the IIFE at load — it is one string constant.
- The esbuild IIFE assigns to `var moveReader` at its top level; inside the `Function` body that declaration is local, hence the appended `;return moveReader;`.
- `new Function` is allowed in Obsidian's plugin context (plugins are plain scripts loaded by the app; no CSP restriction applies to plugin code on desktop or mobile — if you find evidence otherwise while testing, STOP).
- Update `main.ts:540`'s call site: it currently does `const reader=loadMoveReader()` — with the wrapper this stays **synchronous** (the Function call happens at first invocation, still sync). No await needed. Confirm by reading the call site.

**Verify**: `cd plugin && OWNSYNC_OPEN_BYTES=8000000 npm run build` → exit 0; `wc -c plugin/main.js` → roughly unchanged size (the bytes moved into a string literal; parse-time is the win, not bytes).

### Step 2: Make the QR import dynamic

In `pairing.ts`, remove the top-level import; at `:185` replace with:
```ts
const { default: QRCode } = await import("qrcode");
void QRCode.toCanvas(canvas, pairPage(this.link), { width: 220, margin: 2 }).catch(() => canvas.replaceWith(createEl("p", { text: "Could not draw the QR code; use the link instead." })));
```
esbuild in `format:"cjs"` transforms dynamic imports of bundled modules into a deferred `require` — the module still ships in `main.js` but no longer executes at plugin init. Check that the enclosing function is async (read the method; the `.catch` pattern suggests the call is already fire-and-forget inside an async open-modal flow — if the enclosing function is sync, make it async and fix its callers).

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 3: Full regression including the boundary test

**Verify**: `cd plugin && npm test` → all pass. `test/import/boundary.test.ts` builds the graph and asserts no live-engine Yjs imports — the wrapper changes where the import graph materializes, so if the boundary test inspects `main.js` contents, read its assertion mechanism first and make sure it still holds (it asserts on module imports, not on string literals; verify).

## Test plan

- Existing suites; the boundary test is the guardrail that yjs remains confined to the legacy path.
- No new test (parse-time deferral is not unit-testable in this harness); note in the commit message that manual verification is: install the built plugin, confirm startup, then open a legacy vault's move screen once.

## Done criteria

- [ ] `cd plugin && OWNSYNC_OPEN_BYTES=8000000 npm run build` exits 0
- [ ] `cd plugin && npx tsc -noEmit && npm test` pass
- [ ] `loadMoveReader`'s implementation is `new Function(<string>)()` (grep the built `main.js` for `function loadMoveReader` to eyeball the shape)
- [ ] `pairing.ts` has no top-level `qrcode` import
- [ ] `git status` shows only in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The boundary test fails because it greps `main.js` for yjs symbols as plain code (not string) — report; the test's mechanism needs the owner's input, do not weaken it.
- `new Function` proves unavailable in the Obsidian mobile runtime (you find documented CSP evidence) — STOP and report; the separate-artifact variant becomes the only path and it needs the owner's release-flow approval.

## Maintenance notes

- Deferred (owner decision): shipping `move-reader.js` as a separate artifact loaded via `adapter.read` + `new Function` — it removes the bytes from `main.js` entirely but changes the release packaging (`sync-manifest.mjs`, release assets, the Deploy button flow). The wrapper here achieves the parse-time win at zero packaging risk.
- The Function-wrapped source is still ordinary minified JS in the bundle; `npm audit` and the manifest must keep declaring `yjs`/`lib0` (they do — untouched).
