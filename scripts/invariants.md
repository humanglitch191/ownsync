# Local text editing invariants

Scope is the pure string functions in `plugin/src/merge/markdown.ts` and
`resolveRange` in `plugin/src/engine/item.ts`. All offsets count JavaScript UTF-16
code units. Assume finite strings, sufficient memory and exact integer offsets.
No editor normalization occurs between sampling and replay. LF and CRLF are
line endings. A lone CR is ordinary text in the span checks.

## Reproductions at 053a734

Inputs below use escaped strings in the order `combine(base, mine, theirs)`.

| Inputs | Observed | Required |
| --- | --- | --- |
| `"A\nB\n", "A\nB", "A\n"` | Clean `"A"` | Clean `"A\n"` |
| `"A\nB", "A\n", "A\nC"` | Choosing theirs at [2,2] returns `"A\nC\n"` | `"A\nC"` |
| `"B", "", "C"` | Choosing theirs at [0,0] returns `"C\n"` | `"C"` |

The first case needs a surviving line. In the second case the third row
shows the same failure with that line removed. The old
`mergeInCanonicalOrder` (lines 330–339) padded unterminated lines, then
decided whether to trim the visible result from the three input endings.
That could strip a real separator from the preceding line or leave a
synthetic terminator in the alternative.

## Independent probe comparison

The first correction aligned unpadded lines. It regressed
`combine("A\nA", "A\n", "X\nA\n")` from a dispute at 053a734 to a clean
`"X\nA\n"`. The second A reappeared because alignment could match the
retained A to the newly terminated final A. The corrected merge disputes
both orders and offers the exact two input strings. Another failure,
`combine("A\nB\n", "A\n", "B\nB")`, silently returned `"B"` in both earlier
versions. The B could represent either line, so this also requires a choice.

The verifier's `ends.mjs` and `short.mjs` use the same 225,492 histories.
The middle column below uses the saved `ends.log` and `short.log`.
The outer columns use reruns against the baseline and the corrected source.

| Observation | 053a734 | First correction | Corrected |
| --- | ---: | ---: | ---: |
| Clean result differs from the edited retained prefix | 16,938 | 4,094 | 0 |
| Dispute over a deleted line fails to reproduce both originals | 21,744 | 1,956 | 0 |
| Independent edit requires a user choice | 23,168 | 41,828 | 58,432 |
| New X absent from both alternatives | 0 | 0 | 0 |

The first row includes incorrect line endings and resurrected lines. The
third counts conservative disputes. The generator knows which index changed.
The merge only observes strings and can see multiple plausible histories.
The regression test separately verifies that every dispute in this domain
preserves both originals. The cost is more manual choices on repeated lines.

## Properties and arguments

* **Nested deletion.** Let P be empty or end in LF, L be a nonempty single
  line without CR or LF, and E be LF or CRLF. For base P+L+E and edits P
  and P+L, the deletions overlap and their union removes exactly L+E.
  After identity checks, P satisfies the prefix guard. The last line bodies
  match and all retained lines are unchanged. The branch returns P with no
  hunks. Swapping sides preserves a clean result by `combine` at line 379.
  This argument covers arbitrary P, including repeated lines.
* **Prefix deletion versus a line edit.** In `markdown.ts:330–363`, assume
  one side retains the first k complete lines and the other preserves the
  base line count. The suffix loop accumulates the bodies of deleted lines.
  After each iteration every inspected body agrees at the same index or
  the function has returned a dispute. The prefix loop rejects a changed
  line whose old or new body occurs in that set. The only clean candidate
  concatenates exactly the first k edited lines with their own endings.
  It still passes through `preservesTokens`. A change to a deleted line's
  body always reaches `disputeLines`, which factors out only shared complete
  lines and offers both exact remainders. This assumes line-ending-only
  changes to deleted lines do not require restoring them. Unequal line
  counts use general alignment and are outside this argument.
* **Exact span replay.** In `forwardEdits` and `alignInterval` (lines 41–130),
  induct on the sum of the interval lengths. Equal ends require no edits.
  A wholesale replacement gives the target interval directly. In the
  matrix walk, each step consumes at least one token. Each matched pair is
  equal and each intervening gap is emitted as its exact right-hand slice,
  including the final gap. For a split, strictly ordered equal anchors leave
  strictly smaller disjoint gaps. Reverse push order processes the gaps
  left to right. Induction reconstructs each gap, and copying anchors
  reconstructs the interval. The tokenizer at line 19 covers every character.
  In `spans` (line 409), trimming equal code points from both ends of a
  replacement preserves its effect. Offsets advance by their UTF-16 lengths.
  Thus copying untouched gaps and applying all spans in original coordinates
  yields the target. For well-formed input this also preserves surrogate
  boundaries. Grapheme boundaries are outside this claim.
* **Local replacement.** `resolveRange` at `item.ts:514` and `choose` at
  `markdown.ts:395` reject missing, invalid or mismatched ranges. For a
  matching factorization P + observed + S, their slice expressions return
  P + selected + S. By induction, applying ordered disjoint hunks right to
  left leaves every earlier observed slice at its original offsets. This
  assumes a valid range mapping. Equal slices elsewhere or stale empty
  insertions cannot be identified from the observed string alone.
* **Merge choices.** `combine` uses a canonical side order. Given ordered
  valid canonical hunks, its reversal loop copies each intervening gap and
  swaps each pair of alternatives, rebasing offsets through `append` at
  line 29. Induction on the emitted hunks yields the same text as choosing
  every opposite alternative. Agreement and unchanged-side identities follow
  from the early returns at lines 319–322. These facts alone cannot establish
  conservation of all authored text. Both old failures could survive a
  side-symmetry check.

## Executable bounds

Run from `plugin/` with the installed dependencies.

```sh
node --import jiti/register --test 'test/merge/*.test.ts' 'test/engine/invariants*.test.ts'
node --import jiti/register test/engine/invariants.test.ts
```

The second command exposes individual checks when Node reports file totals.
`test/engine/invariants.test.ts` calls the production functions directly.

| Check | Exhaustive domain |
| --- | --- |
| Span replay | 24,336 ordered pairs of strings of length 0–3 over a, space, CR, LF, 📝. Three extra large examples exercise the matrix cutoff. |
| Range replacement | 150,579 calls over strings of length 0–2 over a, LF, 📝 for text, observed and replacement. Both endpoints range over 0 through length+1, −1, 0.5, NaN and Infinity, plus a null range. |
| Merge | 9,261 triples of strings of length 0–2 over a, b, space, LF. Check identities, hunk bounds, side reversal and availability of each new whole word in at least one alternative. |
| Nested deletion | 688 cases across 43 prefixes, four last lines, LF or CRLF and both side orders. |
| Delete versus edit | 774 cases across those prefixes, all nine pairs of absent, LF and CRLF endings, and both side orders. Check the original hunk and all choices. |
| Prefix deletion versus replacement | 225,492 histories over 2–5 lines containing A, B or empty text. Retain any proper prefix and replace one line with X, B, one space, A or empty text. Vary both final endings independently. Exclude unchanged replacements and unrepresentable empty unterminated final lines. |

Prefixes contain zero to two lines drawn from `A\n`, `B\n`, `C\n`, `\n`,
`📝\r\n` and `B\r\n`. These finite checks cannot prove general merge
correctness, infer author intent from repeated text, or establish host
persistence. No live Obsidian session was used.
