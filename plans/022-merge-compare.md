# Plan 022: Compare merge hunks structurally instead of via double JSON.stringify

> **Executor instructions**: Follow this plan step by step. Run every verification command and confirm the expected result before moving to the next step. If anything in the "STOP conditions" section occurs, stop and report — do not improvise. When done, update the status row for this plan in `plans/README.md`.

> **Drift check (run first)**: `git diff --stat 10c8932..HEAD -- plugin/src/merge/markdown.ts plugin/test/merge/markdown.test.ts`
> On any diff, compare "Current state" excerpts against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P3 — deliberate lowest-leverage perf item; the double alignment stays (it is load-bearing)
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `10c8932`, 2026-12-03

## Why this matters

Every three-way merge runs the full alignment **twice** (forward and reverse — a deliberate correctness cross-check; keep it) and then compares the two results with `JSON.stringify(f.hunks) !== JSON.stringify(r.hunks)` — two full serializations of hunk arrays whose entries embed the complete disputed region text. A structural comparison removes the serialization while keeping the exact same accept/reject decisions.

## Current state

- `plugin/src/merge/markdown.ts:237-238` — `mergeRegion` computes `alignment(false)` and `alignment(true)`, each running two diffs; agreement is then checked with `JSON.stringify(f.hunks) !== JSON.stringify(r.hunks)` (read the exact lines at your HEAD — the audit's citation).
- `Hunk` type at `markdown.ts:1` (exported; fields include the region texts — read the type definition first).
- The merge suite `plugin/test/merge/markdown.test.ts` is exhaustive (property-style over many cases) and pins the behavior.

## Commands you will need

| Purpose | Command | Expected on success |
|---|---|---|
| Plugin typecheck | `cd plugin && npx tsc -noEmit` | exit 0 |
| Plugin tests | `cd plugin && npm test` | all pass |
| Targeted | `cd plugin && npm test -- --test-name-pattern merge` | merge suite passes |

## Scope

**In scope**:
- `plugin/src/merge/markdown.ts` (replace the JSON comparison with a local `hunksEqual`; optional: share tokenized line/word splits between the two alignments if trivially reachable — do not restructure for it)
- `plugin/test/merge/markdown.test.ts` (only if you add a direct `hunksEqual` case — optional)

**Out of scope**:
- The double alignment (`alignment(false)` + `alignment(true)`) — load-bearing cross-check; untouched.
- `preservesTokens` and the diff machinery.
- Any change to hunk ordering or the accept/reject semantics.

## Git workflow

Branch `plan/022-merge-compare`. Single commit; plain imperative subject; never push.

## Steps

### Step 1: Write `hunksEqual` and use it

Add a module-private (non-exported) function:
```ts
const hunksEqual=(a:Hunk[],b:Hunk[])=>a===b||a.length===b.length&&a.every((h,i)=>{
    const o=b[i]!;
    return h.base===o.base&&h.mine===o.mine&&h.theirs===o.theirs&&/* compare every remaining Hunk field exactly */;
});
```
Read the `Hunk` type at `markdown.ts:1` and compare **every** field (expect `base`, `mine`, `theirs` strings plus offset/length numbers — enumerate from the type, do not guess). `JSON.stringify` also implicitly keys on field *order* — a structural compare must not (field order is irrelevant to equality), which is the only semantic difference and is safe: if the two alignments produce the same values, they agreed, regardless of construction order.

Replace the comparison at `:238`.

**Verify**: `cd plugin && npx tsc -noEmit && npm test` → all pass; the merge suite's exhaustive cases prove equivalence.

## Test plan

The existing merge suite is the equivalence proof. Optional: one direct `hunksEqual` case in `markdown.test.ts` covering the field-order-irrelevance property (same values, different construction order → equal).

## Done criteria

- [ ] `grep -n "JSON.stringify" plugin/src/merge/markdown.ts` → no hunk-comparison matches (other uses, if any, remain)
- [ ] `cd plugin && npx tsc -noEmit && npm test` pass
- [ ] The double alignment is untouched
- [ ] `git status` shows only `markdown.ts` (+ optionally the test) modified
- [ ] `plans/README.md` status row updated

## STOP conditions

- The `Hunk` type contains fields whose structural equality is subtler than `===` (e.g. nested arrays or `undefined`-vs-absent distinctions that JSON would collapse differently) — enumerate first; if so, mirror JSON's equality semantics for exactly those fields and say so in a comment.
- Any merge test fails — revert; the JSON comparison's semantics were load-bearing in a way the type did not reveal.

## Maintenance notes

- `hunksEqual` must grow with `Hunk`: a new field added to the type must join the comparison (a comment on the type saying so is required).
- The forward/reverse double alignment remains intentionally duplicated work — do not "optimize" it away in the future without the owner; it is the merge's correctness cross-check.
