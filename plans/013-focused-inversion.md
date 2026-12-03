# Plan 013: Derive open notes in one workspace pass instead of one DOM sweep per note

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/session.ts plugin/src/adapter/editor.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1 — smallest effort, largest hot-path win in the audit
- **Effort**: S
- **Risk**: LOW–MED (the collector must reproduce `hasOpenNote`'s rules exactly, including the deferred-embed fallback)
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

On every `file-open`, `layout-change`, and `active-leaf-change` (plus every visibility resume), `focused()` calls `hasOpenNote` **once per known note** — and `hasOpenNote` iterates all workspace leaves, walks the DOM of every document (`querySelectorAll('.cm-editor, iframe, frame')`), and may do a second deferred-embed pass. On a 30K-note vault, one tab switch costs 30K full leaf-iterations plus 30K DOM scans on the UI thread. Inverting the loop — one pass over leaves collecting the set of open note paths, then Set lookups — makes the event O(leaves + notes).

## Current state

- `plugin/src/session.ts:441-445` — the hot loop:
  ```ts
  const focused=async()=>{
      const ids=new Set<string>();
      for(const loc of this.paths.values())if(loc.path&&loc.kind==='note'&&hasOpenNote(this.app,loc.path))ids.add(loc.item);
      await this.client.focusItems(ids);
  };
  ```
  Registered at `:446-448` for `file-open`, `layout-change`, `active-leaf-change`, and re-run from the `visibilitychange` handler at `:452-457`.
- `plugin/src/adapter/editor.ts:7-50` — `hasOpenNote(app, path)`: checks the active editor's file; iterates all leaves keeping context-pane and deferred semantics; if a deferred markdown view exists, a second `iterateAllLeaves` pass resolving `.markdown-embed` `src` attributes against `metadataCache.getFirstLinkpathDest`; then a per-document pass collecting iframe documents and matching `.cm-editor` views by `EditorView.findFromDOM(el)?.state.field(editorInfoField,false)` with `info?.app===app && info.file?.path===path`.
- `this.paths` is `Map<path, {item, path, kind, disk?...}>`-shaped (read its type at the top of `session.ts`); items are also needed, and each entry carries `item`.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |

## Scope

**In scope**:
- `plugin/src/adapter/editor.ts` (new exported `openNotePaths(app): Set<string>`; `hasOpenNote` stays for its single-path callers)
- `plugin/src/session.ts` (the `focused` closure only)

**Out of scope**:
- `hasOpenNote` itself and its other callers (`session.ts`'s write guards, `joinCandidate` etc. — they want the single-path semantics; leave them).
- `focusItems`/presence logic (`vault.ts`) — unchanged.
- The `visibilitychange` handler's other branches.

## Git workflow

Branch `plan/013-focused-inversion`. Single commit; plain imperative subject; never push.

## Steps

### Step 1: Write `openNotePaths(app)` mirroring `hasOpenNote`'s rules

In `editor.ts`, add an exported function that produces, in **one** pass over the workspace, the set of paths `hasOpenNote` would return true for:
1. If `ws.activeEditor?.file?.path` exists → add it.
2. Iterate all leaves once. For each leaf: add the markdown view's file path; track `context` panes (their retained note counts as open — same rule as `hasOpenNote`'s `(context||state.state?.file!==path)` line: if in doubt, re-read that line and mirror it); record whether any deferred markdown view exists.
3. If a deferred view exists, do the second `iterateAllLeaves` pass exactly as `hasOpenNote` does, but **collect** every resolvable `.markdown-embed` target path into the set (and, matching the original's conservative `open=true` when a embed has no source, add the view's own file path).
4. Iterate documents once: expand iframe/frame documents as the original does, and for each `.cm-editor` with `info?.app===app`, add `info.file?.path`.
The result must be conservative in the same direction as the original: when the original would return `true` for a path, the set must contain it. When a rule is ambiguous, prefer adding the path (false-positive "open" keeps the note's editor-projection active — the safe direction, same as the original's context-pane conservatism).

**Verify**: `cd plugin && npx tsc -noEmit` → exit 0.

### Step 2: Use it in `focused()`

```ts
const focused=async()=>{
    const open=openNotePaths(this.app);
    const ids=new Set<string>();
    for(const loc of this.paths.values())if(loc.path&&loc.kind==='note'&&open.has(loc.path))ids.add(loc.item);
    await this.client.focusItems(ids);
};
```

**Verify**: `cd plugin && npx tsc -noEmit && npm test` → all pass.

## Test plan

- Existing engine/adapter tests must pass unchanged (none drive the DOM, but `control-characters.test.ts` and the ui-small family pin surrounding behavior).
- There is no DOM test harness; the safety net is (a) the conservative-add rule, (b) `hasOpenNote` remaining for single-path callers, (c) a manual smoke note in the commit message asking the coordinator to open a few tabs (deferred, canvas-embedded, split) on a desktop vault during review.

## Done criteria

- [ ] `openNotePaths` exported and implemented as one workspace pass
- [ ] `focused()` uses the set; no per-note `hasOpenNote` loop remains
- [ ] `cd plugin && npx tsc -noEmit && npm test` pass
- [ ] `hasOpenNote` still exists for its single-path callers (`grep -n "hasOpenNote" plugin/src` shows them)
- [ ] `git status` shows only the two in-scope files modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- `hasOpenNote`'s semantics at editor.ts:7-50 have drifted (read it first; if its rules changed beyond recognition, STOP).
- You cannot reproduce one of its rules in the collector without guessing (report the specific rule rather than guessing — the deferred-embed `origins` map logic is the one to scrutinize).
- Any existing test fails and the cause is the new collector — do not adapt tests to mask a behavioral difference; report it.

## Maintenance notes

- `openNotePaths` and `hasOpenNote` must stay in lockstep: any rule change to one must be mirrored in the other. A comment on each saying so is required.
- If Obsidian ever ships an official "open files" API, both collapse to it — replace, don't maintain.
- Reviewer: manually verify a deferred (unloaded) tab keeps its note marked open, and that a canvas-embedded note inside another note does the same — those are the two subtle rules.
