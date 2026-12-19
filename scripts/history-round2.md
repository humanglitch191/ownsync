# OwnSync round 2 history inventory

Scope: the 14 commits in `053a734..ab4beef` on `plan/222-native`. Thirteen change production behavior; `99c9a22` adds history tests and documentation. This is a source regression inventory, not live Obsidian evidence.

`R` means `plugin/test/round2-history.test.ts`; other paths below are relative to `plugin/test/` and omit `.test.ts`. A generated property varies inputs or schedules and asserts an invariant on production logic. A single fixed example is not generated coverage. Finite enumerations qualify, but repeated identical calls alone do not expand the input domain. No timing benchmark is used.

## Commit mapping

| Commit | Contract | Deterministic property and limits |
|---|---|---|
| c550a55 | Preserve mounted controls and avoid redundant UI work. | `native-ui`: `status changes preserve focus, accessible text and a single click target` generates 1,000 state transitions; `only pending confirmations need keys and every changed revision cancels the choice` enumerates list sizes and changed rows. `native-ui-panel` enumerates refresh bursts and closed/open panels. Native focus and styling still need live checks. |
| 163d4ff | Removing a final line preserves exact terminators and selectable conflicts. | `engine/invariants`: `deleting a final line and deleting only its terminator preserve the preceding line`, `choosing an edited last line over deletion restores its exact terminator`, and `a prefix deletion and a line edit keep the exact edited prefix or offer both` enumerate short prefixes, terminators and operand orders. No new duplicate merge oracle here. |
| 99c9a22 | History inventory and generated regression checks only. | No new production fix. Existing `history-sync`, `legacy-history`, `import/history-mobile` and server `history-storage` suites are recorded in the preceding history inventories. Their counts are not included in R. |
| 70b752d | Idle recovery does no per-item work; latest focus wins asynchronous races. | `engine/vault-speed`: `idle reconnect schedules no item work across ... notes` enumerates 0/1/17/128 notes, and `a newer layout wins during a delayed ... and every close flushes` enumerates open/close/flush gates and asserts final focus and flush ownership. These assert counts and state, not elapsed speed. |
| 8b1f5d8 | Index open paths; delayed attachment and old incarnations cannot steal ownership. | `adapter/session-speed`: `an attachment read or deferred note bind cannot overwrite a newer binding` enumerates note/attachment and same/different paths; `reopening clears every incarnation even after the latest path was detached` enumerates all eight detach masks. R `wrong note blocks pending wake` adds six text inputs. Save/rename error branches remain fixed finite outcomes in `modify racing rename retries only the same moved file and preserves errors`. |
| db74020 | Typing recovery stays with its originating document through note switches. | R `wrong note blocks pending wake` asserts no outgoing upload after a path switch across six payloads. `adapter/typing-identity`: `a host load before the file getter changes cannot replace the previous draft, addToHistory=...` enumerates annotation absence/false and asserts both owners after reopening storage. Gap: arbitrary getter/load/composition interleavings and Android behavior remain broader than these domains. |
| d7f24c8 | Interrupted installed downloads settle without a second host disk event. | R `an interrupted first download settles after ... without another disk event` enumerates verify/dispatch cuts and asserts no pending intent, send, write or dirty state; `an outside edit after recovery from ... stays current and publishes without a conflict` checks both cuts and exact outside text. Gap: arbitrary process crash points, real filesystem failures. |
| adf92a8 | Recognize delayed local saves without erasing continued typing. | R `recover a delayed disk snapshot when the put loses:` varies six payloads and three rejection/restart orders, asserting the exact snapshot remains a kept copy after a later competing revision. This exercises late save recognition but does not cover every duplicate/split-view schedule; those are examples in `engine/sameDeviceResume`. |
| d65bf1e | Revision rejection must keep a delayed save recoverable across restart. | Same R property explicitly checks the original sealed operation is retried, the losing snapshot is kept exactly, the new head survives, one clash is reported, and pins clear only after acknowledgment. 18 combinations. |
| 0cd2a19 | Quiet editor saves publish after a pause; settled startup rows batch without changing behavior. | R `quiet save exact text` enumerates six payloads and checks no put at 199 ms, one at 200 ms and exact acknowledged content. `engine/startupMapping`: `a mixed vault opens to the same mapping, rows and reports as opening every note alone` generates 25 deterministic rounds of 90 mixed rows using seed 7 and a Park–Miller recurrence. It compares production batch and individual paths, including malformed, dirty, deleted and conflicting path rows. This is a differential oracle, so a defect shared by both paths can escape it. |
| 4a11a6f | Verified whole-document restore discards the stale detached fallback. | R `offline whole-document restore then openFile without a modify event cannot freeze the discarded draft` varies six payloads and burst lengths, restores original disk text, switches the leaf, reconnects and asserts the discarded draft never publishes. |
| 8553951 | Interrupted unsent startup projection retains the note binding and outside text. | R `interrupted startup keeps the unsent note bound, outside edit` enumerates six unsent payloads × unchanged/edited disk. It closes/reopens IndexedDB, checks path ownership, exact target text and kept outside text, revision expectation, one guarded write and cleared intent. 12 combinations. |
| c37664f | Online recovery shares startup mapping and prioritizes pending work. | The 25-round `engine/startupMapping` differential property covers mapping semantics. `going online ... mapping examines idle notes in groups and sends nothing` enumerates during/after schedules with bounded transaction assertions. Gap: pending-work prioritization is currently the fixed example `unsent edits, queued deliveries and uncovered outside edits never wait for mapping to finish`, not a generated priority property. |
| ab4beef | Connectivity changes during startup mapping are honored once and respect lifecycle gates. | R `connectivity during vault mapping:` enumerates regained/already-online/offline/lost/hidden/explicit-false/closed states. A promise gate deterministically pauses mapping; assertions check exact connect/disconnect calls, including duplicate online events. Gap: browser event delivery and actual sockets. |

## Counts and reproduction

R has **8 property families and 59 individually named cases**: 18 delayed-save rejection cases, 6 quiet-save cases, 6 wrong-note wake cases, 12 interrupted unsent cases, 7 connectivity states, 6 restored-fallback cases, and two download recovery families of 2 cuts each. The domains are literal arrays and loop bounds in source; TAP names include the payload/order/cut needed to reproduce each failure. This count excludes every referenced existing suite.

All 13 production commits map to generated checks, with partial coverage explicitly identified above. This does not mean every changed branch has a generated oracle. The largest remaining property gaps are startup pending-work priority and arbitrary document-identity interleavings. The history-only commit has no runtime contract.

Run from repository root:

```sh
git log --reverse --format='%h %s' 053a734..ab4beef
git rev-list --count 053a734..ab4beef
# Check each range SHA has exactly one inventory row; expect no output.
diff <(git rev-list 053a734..ab4beef | cut -c1-7 | sort) <(awk -F'|' '/^\| [0-9a-f]/ {gsub(/ /,"",$2); print $2}' scripts/history-round2.md | sort)
(cd plugin && node --import jiti/register test/round2-history.test.ts)
(cd plugin && ./node_modules/.bin/tsc --noEmit)
```

To exercise the referenced existing properties without heavy benchmarks:

```sh
(cd plugin && node --import jiti/register --test test/native-ui.test.ts test/native-ui-panel.test.ts test/engine/invariants.test.ts test/engine/vault-speed.test.ts test/adapter/session-speed.test.ts test/adapter/typing-identity.test.ts test/engine/startupMapping.test.ts)
```

The round 2 suite uses production VaultSession, LocalItem, item state machine, exact writer and ClientDatabase with fake IndexedDB, fake CodeMirror/Obsidian ports, mocked transport, and deterministic mock timers. Encryption uses the existing simulator; this checks behavior and interoperability, not cryptographic strength. Database names and operation IDs are opaque random identities; no oracle depends on their literal values. No servers, live apps, dependency changes or benchmarks were used. Referenced existing suites are mapped by source inspection, not claimed as executed in this pass.

Observed checks after shared fixture extraction: R 59/59 passed; direct `engine/sameDeviceResume` 48/48 passed; direct `engine/interruptedDownload` 23/23 passed; `./node_modules/.bin/tsc --noEmit` exited 0. The two original suites now import their test-only `.fixture.ts` modules; their existing cases are preserved. These checks ran against the shared worktree, whose concurrent production edits are outside this task. No live tests were performed.
