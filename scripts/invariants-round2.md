# Round 2 save clocks and interrupted note recovery

`plugin/test/engine/model222.test.ts` runs two finite models against production
code. The startup model exposed a reachable loss of ownership in the
`Item.startup` guard from 8553951, still present at ab4beef. The guard now
recognizes a dirty draft even when its text was compacted away.

## Shortest witnesses

Start with the mapped revision 1 of Trip.md containing `Trip`, with no
previous path. Type ` north`, undo it, then receive the host save of
`Trip north`. Disconnect without an acknowledgement. Open offline twice,
stopping after mapping each time. The first opening kept the correct
in-memory owner but committed a pending projection with `storedPath = null`.
During the second opening the disk text differed from the projection target,
so `VaultSession.attach` could not confirm the destination. Discovery
enrolled the same file under another item. The old row still had its text.
The failure was a split identity, with the risk that later saves go to
the wrong item.

A second shortest witness replaces the host save with a 200 ms wake, then
changes the file externally before opening offline. This needs no attempt,
delayed-save flag or network response. The dirty row contains neither
`mine` nor `disk`. The first opening pins the external text and schedules
restoration of `Trip`. It used to lose the path in that same transaction.
Both witnesses require three edit events in the model. Every shorter prefix
was checked with both disk outcomes and retained ownership.

| Synthetic cases | Before | After |
| --- | ---: | ---: |
| Clock graph and edit graph count checks | 2/2 | 2/2 |
| Two offline opens, unchanged disk | 11/17 | 17/17 |
| Two offline opens, outside edit | 9/17 | 17/17 |
| Compacted row through closed-file dispatch | 0/2 | 2/2 |
| Unknown source and first-join controls | 4/4 | 4/4 |
| Total passing | 26/42 | 42/42 |

## Why the binding survives

`LocalItem.turn` omits `mine` when equal to the base. A change in editor
generation can still make the row dirty after undo. Therefore field presence
alone cannot identify a draft. A pending attempt is also insufficient, as
the second witness shows.

Consider opening a live, positive-revision note with a defined file, no
intent or placement, and a dirty or explicitly stored draft. Assume one
owner, a stable path P, and successful serialized transactions. Before
projection, `storedPath` is the base path P. If startup creates a projection,
the new guard stores P as `previousPath` in the same transaction. The pending
branch of `storedPath` then returns P. Otherwise the base path continues to
apply. If startup clears dirty because file, sample, draft and base all
agree, no new projection is needed.

For the induction step, interrupt after any such opening and repeat before
dispatch with a present file and no intervening placement, deletion or
incoming head. An existing pending intent preserves its previous path.
Reprojection updates the sample and target without changing P. Compaction
can remove redundant text fields but leaves P untouched. With no intent
the opening argument applies again for the same draft conditions. Thus a
pending recovery keeps P through arbitrarily many such interruptions.
Successful dispatch of a live note records its base path again. This
argument does not establish progress if installation remains blocked.

The guard adds only dirty rows to the prior draft test. A fresh join has
no draft and requires a matching file and editors in `joinCandidate`.
An unmatched first download has no source to claim. An existing intent,
including a legacy recovery with absent or null source, cannot provide
new ownership evidence merely because its base names a destination.
A placement has its own path. The fix leaves these cases and same-session
observations alone. It does not repair a previously orphaned row by guessing.

For a dirty draft, a file distinct from both the remembered disk and draft
is pinned before projection. Reopening with the same file sees the updated
disk field and adds no duplicate. The controls verify exact empty and
BOM-prefixed CRLF text in both the pending pins and outgoing keep slots
after one guarded write, with revision expectation 1. Retention beyond
acknowledgement depends on the separate copy readback protocol.

## Finite edit and restart domain

The initial screen, disk and base are equal. The edit alphabet permits one
append, then at most one undo and one report of the appended bytes in either
order. A wake is enabled only after an edit. A wake or report consumes that
timer. No peer or acknowledgement arrives. Wake probes are at 199 and 200 ms
for a first burst, or 2999 and 3000 ms after a prior consumption. The oracle
tracks screen, disk, committed draft, dirty state, first frozen text and
conflict copies separately. Volatile typing alone carries no restart promise.

* Breadth-first enumeration includes the empty trace and all prefixes up
  to five events. The 17 nodes have 16 edges comprising one append, four
  undos, six reports and five wakes.
* Each prefix branches into unchanged disk or `outside 📝\n`, followed by
  a second offline opening without another disk change. This adds 34 first
  opens and 34 second opens, for 84 distinct tree edges. Replaying from
  scratch executes 104 edit transitions (32 appends, 24 undos, 20 reports,
  28 wakes) and 68 opens, for 172 transitions. A wake includes both timer
  probes. Initial fixture creation and inspections are outside the alphabet.
* Six separate controls exercise two exact outside texts, two unknown
  source representations and two join outcomes. They are fixed scenarios
  outside the graph counts.

## Clock quotient and induction

Measure time in 100 ms steps. Track the remaining solo cooldown C in
0 through 30. A burst is absent or has quiet time Q in 0 through 2 and
remaining maximum duration L in 0 through 6. Expired gates normalize to
zero. The test searches for the earliest eligible step for each peer mode.
Active eligibility permits 18 steps of the solo cooldown to remain.
Either burst gate may release the save.

Initially no burst exists and C is zero. A key resets Q to 2, starts L at
6 only if idle, and leaves C unchanged. Consuming a burst clears it and
sets C to 30. An empty consume preserves C. A time step subtracts one
from each present counter down to zero. These are exactly the residuals
of the production timestamps for last key, first key and last nonempty
consume. By induction equal residuals imply equal normalized waits in
both modes after any finite sequence of these actions. Absolute overdue
timestamps are deliberately indistinguishable.

The search reaches 527 states. Idle contributes 31. At burst age a from
0 through 6, capping older ages at 6, C has 31−a possibilities and Q has
min(a+1,3) possibilities. The last key may be anywhere within the burst.
Every combination is realizable by choosing the prior consume time and
key times. The sum is 31 + 31 + 60 + 3 × (29 + 28 + 27 + 26 + 25).
Each state contributes one key, one consume and one time step, including
self-loops. All 1,581 edges are replayed on `FlushClock` using a shortest
source trace, with 3,162 deadline comparisons.

The proof assumes nondecreasing exact time on this grid. The clock bounds
eligibility. Host timers, a blocked queue, disconnects, composition or loss
of document ownership can prevent dispatch. No bound on network completion
or on arbitrary wall-clock changes follows.

## Other layers and remaining evidence

| Invariant | Responsible code | Evidence boundary |
| --- | --- | --- |
| A queued wake still belongs to the visible document | `VaultSession.extension`, `VaultClient.runFlush` | Same-device tests cover selected lifecycle races. Arbitrary host event order remains open. |
| A stale save cannot clear newer typing | `LocalItem.diskSaved`, `Item.diskSaved` | Session, order, generation and equality checks depend on faithful host observation. |
| Every outgoing edit uses its base revision and losing text stays recoverable | `Item.freeze`, `advance`, `VaultClient.verifyCopies` | The graph checks pending operations. Refusal, retry and acknowledgement use separate tests. |
| A guarded install preserves external text | `ProjectionPort`, `Files.note`, editor diff | Two controls reach the production writer through a simulated vault. Host atomicity and real devices remain unverified. |
| A restart can find pending work and cannot reuse a superseded transaction | `ClientDatabase`, `LocalItem.turn`, `VaultClient.recover` | Fake IndexedDB exercises reopening. Concurrent writers, arbitrary interruption points and recovery fairness are outside the proof. |
| Exact merge alternatives and bounded resource use | Markdown merge, opening budget, row scanner and message limits | See `scripts/invariants.md` for local text properties. No general merge, memory or load proof here. |

## Reproduction

Run from the repository root with installed dependencies. All evidence is
synthetic. The fixtures use CodeMirror transactions, fake IndexedDB,
mocked host and transport, and deterministic timer advancement.

```sh
(cd plugin && node --import jiti/register test/engine/model222.test.ts)
(cd plugin && node --import jiti/register --test test/engine/{interruptedDownload,sameDeviceResume,startup,localItem,item,pairingJoin}.test.ts)
(cd plugin && ./node_modules/.bin/tsc --noEmit)
./node_modules/.bin/eslint --config scripts/review.config.mjs --parser-options '{"projectService":true}' --max-warnings 0 plugin/src/engine/item.ts plugin/test/engine/model222.test.ts
git diff --check
```
