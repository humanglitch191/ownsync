# Early tagged history through 0.2.11

The 201 commits reachable from the local `0.*` tags and absent from `053a734` form a separate set from [the 0.2.17 ancestry](history-coverage.md). The table follows Git log order. The counts below classify commits by primary intent from subjects, bodies and selected diffs. A mixed commit counts once as a fix if it includes a correction. A feature, performance change, release, document or added test alone counts as a non-fix. Fixes to tooling or tests count as fixes.

| Class | Fixes | Non-fixes |
|---|---:|---:|
| No retirement marked | F 39 | N 75 |
| Superseded implementation or policy | OF 56 | ON 31 |
| Total | 95 | 106 |

The O prefix marks the old implementation, even where the user-facing requirement survives. `43f08a6` retired the original document engine. `e9a0068` replaced the table planner, document merge, transport and history implementations with the item engine and migration reader. Individual reversals also appear below. The absence of O does not certify that every line of a change survives.

## Evidence and limits

The last column gives test name prefixes in [legacy-history.test.ts](../plugin/test/legacy-history.test.ts). **38 fix commits** (21 F and 17 OF) and 4 non-fixes have a related property. The original audit left 57 fixes without a generated check. The round 222 classifications below replace those Gap markers, distinguish partial current equivalents, and preserve open boundaries. A mapping covers only the behavior specified below. It may be an analogous invariant in the current implementation. Multiple rows can share a property. These counts provide no estimate of independent defects fixed or full regression coverage.

| Property | What the generated cases check | Remaining boundary |
|---|---|---|
| Words | Shared Unicode word edges, intact opposing choices, shifted selection and stale text rejection | Banner grouping and successive saves |
| Panes | Stale context state releases the path while a live file still protects it in both workspace queries | Obsidian pane lifecycle |
| Switch | A replaced or missing view cancels an edit even with identical text | History routing and actual tab transitions |
| Folder | Missing, inaccessible and failing backup directories on Windows and POSIX paths | Real filesystems and setup screens |
| Names | Legacy ID normalization, multibyte component limits, reserved devices, hidden and custom config directories | Whole migrations, links and status reporting |
| Claims | Deleted identities, equal ID prefixes and reserved conflict names produce unique deterministic legacy placements | Runtime recovery allocation and attachment collisions |
| Reads | Missing before read, errors, disappearance, short reads, changed timestamps and exact BOM text | The retired table adapter and host races |
| Copies | An unprovable baseline keeps distinct held, pending, editor and disk text. A supplied reused path excludes even a case alias | Detection of reuse upstream, durable replay and History |
| Rename | A pending rename followed by typing and acknowledgement keeps the new path, identity, revision and text | Delayed filesystem events |
| Revival | Completed deletion releases the name. A later file survives a path refusal with a notice and alternate name | Vault-wide repair of old records and binary versions |
| Restart | A fresh item over retained state distinguishes old, known and divergent disk text after a refused save | Process crashes, persistent storage and catch-up ordering |
| Replace | Revision, editor and disk checks precede a restore. The replacement holds the head and preserves the draft at the same path | History selection and banner refresh |
| Delete | A newer unseen note edit cancels deletion. A no-op permits retry against the new revision | Attachment versions, incomplete indexes and startup detection |
| Reset | Simulated time reaches the next UTC midnight and a second refusal waits 30 seconds | Transient error classification and real pop-out timers |
| Enrollment | Mixed-case Markdown enrolls independently of attachment settings. Waiting status and enrollment agree at both sides of device and memory limits | Incoming transfers and UI rendering |
| Shutdown | Closing suppresses a queued create and drains pending writes and client work before closing stores in either completion order | Real host listener teardown and concurrent session starts |
| RemoteMove | A remote rename uses the vault API without link rewriting, preserves the sampled text and updates path indexes. Changed sources and occupied destinations block the rename | Real vault events and link index |
| Avatars | Header and floating groups move between simulated documents. Clicks target the reordered roster, overflow is bounded and clearing removes both groups | Actual phone layout, active document wake events and modal handlers |
| Atomic | The vault process callback rechecks changed text, path moves and late editor opens before returning a replacement | Native filesystem atomicity |

The tests use production functions with in-memory ports and the existing Obsidian stub. The 19 properties each use 96 independent seeds from 1296505 through 1296600 inclusive. The seeds select new scenarios, not recordings from old fuzzers. Failures print the property and seed. These are bounded checks. They do not prove all schedules, measure speed, or exercise a live vault.

## Reproduction

Run from the repository root in Bash with the same local tags. The diff should be empty. The direct invocation exposes the individual TAP results where the test runner reports one file.

```sh
git log -n 201 --tags='0.*' --not 053a734 --format='%h %s'
git rev-list --count --tags='0.*' --not 053a734
diff <(git rev-list --tags='0.*' --not 053a734 | cut -c1-7 | sort) <(awk -F'|' '/^\| [0-9a-f]/ {print $2}' scripts/history-early.md | tr -d ' ' | sort)
(cd plugin && node --import jiti/register --test "test/legacy-history*.test.ts")
(cd plugin && node --import jiti/register test/legacy-history.test.ts)
```

## Commit inventory

| Commit | Class | Historical change | Generated property |
|---|---|---|---|
| d66bd0b | N | 0.2.11 release | — |
| 322c6a8 | F | Stale context panes after closing an editor | Panes |
| d934c11 | F | Reused names, offline restore and path ownership | Copies, Revival |
| 265378b | F | Repair of erroneous 0.2.10 revivals and history | Revival |
| e3262d3 | F | Reused live names during migration and status reporting | Copies |
| 4d9bc6b | F | Backup errors, clash banner, path errors and dashboard refresh | Folder |
| e1e0c38 | F | Cleanup availability and date on dashboard | Executable property — [legacy222](../server/test/legacy222.test.ts), “cleanup eligibility follows its timestamp” (12 day/boundary combinations; VM DOM/API ports). CSS and actual cleanup backend remain open. |
| 2b6d612 | F | Rechecking a choice and grouping successive banner versions | Words, Replace |
| a8ea18a | N | Clash card layout | — |
| c2d9ee3 | N | Move cleanup explanation | — |
| 5c9c616 | F | Tombstone incorrectly owns live path | Revival |
| 90ce6cf | N | 0.2.10 release | — |
| d8b944a | F | Missing backup folder feedback | Folder |
| fd6c3b2 | F | Handling unsupported filenames during migration | Names |
| c215206 | N | 0.2.9 release | — |
| 787e7b2 | F | Legacy short identities in moves and links | Names |
| f2ed79a | N | 0.2.8 release | — |
| afe60e4 | F | Plugin review warnings and settings discovery | Executable property (partial) — [plugin legacy222](../plugin/test/legacy222.test.ts), “settings index preserves pairing provenance and visibility” generates 3 identities × left/present × keyed/unkeyed (12 cases). Searchable flags equal current visibility, and indexing never fetches names. Obsidian review warnings and actual settings search remain host risks. |
| 021e9b2 | N | Attachment limit documentation | — |
| cd308fa | N | Setup guide and screenshots | — |
| f698cf5 | F | Node 26 dashboard test transpilation | Not product — Node 26 dashboard test transpilation; package checks do not establish that historical CI environment. |
| 620bce9 | N | README and deployment link | — |
| c212756 | F | CI dependencies and release allowance | Not product — CI dependency installation and release allowance wiring; requires release pipeline validation. |
| 9bbb5b2 | N | 0.2.7 release | — |
| b9251e6 | N | Release opening budget | — |
| e9a0068 | N | Item engine and migration from 0.2.6 | — |
| e5a2f1a | N | Website build triggers | — |
| 17e52ef | OF | Undo absence inference on read failure | Reads |
| 40d4d0a | OF | Vanished file as absence, reverted by 17e52ef | Retired behavior — vanished-read absence inference was explicitly reverted by 17e52ef; current Reads property preserves read uncertainty. |
| 36968ed | OF | Rename and subsequent saves on one document | Rename, RemoteMove |
| 930b117 | F | UTC retry and transient errors | Reset |
| 470ad71 | F | Pairing details after Leave | Executable property — same plugin settings-index property keeps the left device’s pairing provenance, pairing device and timestamp description under the 12-state domain. Actual rendered modal/device UI remains a host risk. |
| 98399b8 | F | Pairing pin read order | Executable property (partial) — [pairing-history222](../plugin/test/pairing-history222.test.ts), “pairing read stays outside transitions” runs 16 schedules. The pending read leaves the transition queue free. Unload, Leave and newer attempts invalidate the delayed result. Native shutdown and cleanup of a populated replica remain open. |
| 80d9eeb | OF | Socket negotiation retry for table sync | Retired behavior — table-sync socket negotiation replaced by item-engine capabilities. Current handshake retry remains an open risk, not inferred covered. |
| 017c4f3 | OF | Quarantine notices and re-seal queue counts | Retired behavior — table quarantine/re-seal queue counters replaced by item-engine state; current status accuracy remains open. |
| dc1f1e1 | OF | Private backup cleanup during recovery | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| db42982 | F | Rename fixture types | Not product — rename fixture type correction; plugin typecheck passes, without claiming a runtime regression property. |
| 4e00b71 | OF | Anonymous refusal deduplication | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| f066b98 | F | Avoid link rewrites on remote rename | RemoteMove |
| b3c7541 | OF | Anonymous refusal routing | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| 50190c3 | OF | Attachment refusal reason | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| d0e1662 | N | Refusal deletion test | — |
| 29ecc94 | N | Upgrade and Leave documentation | — |
| 7e36621 | ON | Refusal dismissal and status UI | — |
| 1a621e9 | ON | Large note compatibility gate | — |
| 159c116 | N | Shared Leave derivation and test vector | — |
| 21f58d5 | F | Scoped Leave and local completion | Executable property (partial) — [plugin legacy222](../plugin/test/legacy222.test.ts), “leave reports skip current installation and retain transient failures” enumerates 4 response statuses × current/other installation (8 cases), asserting exact host/vault route, proof+device body size, skipped current identity, terminal removal and transient retention. Full interrupted local cleanup remains open. |
| 66ee158 | OF | Deleted folder count past preview cutoff | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| 5c5530e | OF | Root restore selection | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| 41fa862 | ON | Folder restore workflow | — |
| d4f754b | N | Cache documentation and tests | — |
| e9938f1 | OF | Delayed rename recognition | Executable property (current equivalent) — [legacy-history](../plugin/test/legacy-history.test.ts), “Rename” generates 96 pending-rename/text/ack cases on Item; filesystem rename-event delay remains open. |
| 660003d | N | Old Worker migration tests | — |
| 8f6f85d | OF | Quarantine warning on restart | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| e178fd0 | N | Crash recovery tests | — |
| 0a12df8 | N | Replacement and recovery documentation | — |
| c0abe62 | OF | Legacy Worker migration gate | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| 099aaed | OF | Parked files before replica erasure | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| b31345f | OF | Open files during replacement and rename | Switch |
| fb39489 | ON | Indexed note queue optimization | — |
| 4aea7c7 | F | Oversize attachment feedback | Enrollment |
| 7474897 | OF | Re-seal retries and UTC reset | Reset |
| f42f9e4 | OF | Device exclusions and hidden rename requests | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| 83fa11e | N | Indexed history tests | — |
| 0510276 | F | Pairing checks and confirmation scope | Executable property (partial) — [legacy222](../plugin/test/legacy222.test.ts), “invitation requires its exact record before setup” (4 key inputs × exact/missing record, real VaultKeys with memory ports). Destructive confirmation scope is still open. |
| c777aa7 | ON | Retention and history lookup optimization | — |
| 38d6494 | OF | Legacy write capabilities and quarantine | Retired behavior — table write/quarantine protocol replaced by item-engine capabilities; current compatibility gates need separate evidence. |
| b6552a4 | OF | Offline startup and outbox retry | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| a7a543f | N | Multipart sync documentation | — |
| 4bf8063 | OF | Wire ID and concurrent resnapshot | Retired behavior — original wire resnapshot identity mechanism replaced by item operations; no claim of coverage for current rotation races. |
| bb506e7 | N | Merge of re-seal work | — |
| 4188aca | F | Incomplete older-key chain | Executable property (partial) — [pairing-history222](../plugin/test/pairing-history222.test.ts), “older history gates catch-up” runs six schedules. Missing history and fetch failure each close the socket before hello or an item scan. Complete history allows catch-up. Downloading a pre-rotation attachment remains open. |
| 15471bd | F | Markdown extension consistency and settings | Enrollment |
| 277699e | ON | Startup and edit scan reduction | — |
| 6e22402 | F | Wake reconnect and editor rebind | Executable property — [legacy222](../plugin/test/legacy222.test.ts), “wake reconnect retains exact editor edit” (4 texts × blur/hidden; shared session fixture, fake timers/IndexedDB and socket ports). Real pop-out wake remains open. |
| 6a4569e | F | Session serialization and listener lifecycle | Shutdown |
| 392cddd | ON | File table key rotation and sealed deletion | — |
| f11f9d7 | OF | Note refusal isolation and restore feedback | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| 32f5161 | F | Leave cleanup and setup validation | Executable property (partial) — [legacy222](../plugin/test/legacy222.test.ts), “setup parsing keeps complete scoped origins” (4 origins × valid and invalid paths/query/scheme). Replica deletion and interrupted setup are still open. |
| a01371e | F | Hidden paths and deleted note publishing | Names |
| 00e5a2e | OF | Mutation isolation by file | Executable property (partial current equivalent) — [round2-history](../plugin/test/round2-history.test.ts), “wrong note blocks pending wake” varies editor payloads and checks unchanged original base/no upload after switching paths. Cross-item binary mutations remain open. |
| 23afcb8 | ON | Multipart document updates | — |
| f7ee410 | N | 0.2.6 release | — |
| 71482ca | N | File table documentation | — |
| b7b8ed1 | N | File table design | — |
| 43f08a6 | N | Retire original document engine | — |
| cf2e91e | F | Migration trigger test connection | Not product — migration trigger test connection correction; no claim about current runtime migration behavior. |
| 3e24a1e | OF | Held text during deletion | Copies |
| e35250b | OF | Confirm ownership before displacement | Executable property (current equivalent) — [legacy-history](../plugin/test/legacy-history.test.ts), “Copies” generates reused-path and private-version combinations and excludes reused destinations. Upstream identity detection remains open. |
| 301af16 | ON | Planner activation and migration | — |
| 491cac2 | OF | Planner crash recovery and stale saves | Executable property (partial) — [round2-history](../plugin/test/round2-history.test.ts), “recover a delayed disk snapshot when the put loses” varies refusal/restart/pull order and exact text with persisted fake IndexedDB. Old table planner is retired; current attachment crash schedules remain open. |
| 75e3764 | ON | Pure note planner | — |
| 8745a67 | N | Concurrent word regression tests | Words |
| a52e069 | N | File table design | — |
| 814343a | OF | Shared edges fragment concurrent replacements | Words |
| 278f827 | OF | Pending rename edits, placement and text merge | Rename |
| 8a480ba | ON | Migration quota estimates | — |
| 03fe617 | OF | Missing files, unsaved typing and initial publication | Reads, Delete |
| 2e08369 | ON | Genesis, restore and history by identity | — |
| d776f9c | ON | Closed note merge against agreed text | — |
| 17b1c16 | ON | Packed genesis and live typing | — |
| f899251 | ON | Worker note table and deletion vectors | — |
| 61dabf1 | OF | Editor opened before initial scan | Executable property (partial) — [round2-history](../plugin/test/round2-history.test.ts), quiet-save text domain exercises a startup-created editor on production session logic. Arbitrary editor-before-scan ordering remains open. |
| 70c6634 | OF | First-write recovery with removed text | Executable property (partial current equivalent) — [round2-history](../plugin/test/round2-history.test.ts), interrupted unsent startup projection varies exact mine/outside text and asserts kept outside edits across restart. Initial absent-file publication remains open. |
| 009e9f7 | OF | Attachment placement convergence | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| 7dbcba9 | OF | Moved files before startup guesses | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| 0293791 | OF | Recheck saved attachment steps for path conflicts | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| 379e97a | OF | First-write edit recovery and attachment identity | Executable property (partial current equivalent) — same [round2-history](../plugin/test/round2-history.test.ts) interrupted unsent property checks exact first-write recovery, but attachment identity remains open. |
| 67db988 | OF | Interrupted downloads and migration renames | Executable property (partial) — [round2-history](../plugin/test/round2-history.test.ts), “an interrupted first download settles after” and “interrupted startup keeps the unsent note bound” vary crash cuts and unsent text (production item/session with fake storage/files). Migration rename schedules remain open. |
| 6eea6a0 | ON | Attachment table migration | — |
| 4f9183c | OF | Stalled attachment steps and pending hashes | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| 7c65f9a | ON | Attachment disk planner | — |
| 489ab5a | OF | Accepted replies, IDs and stale base checks | Executable property (partial current equivalent) — [round2-history](../plugin/test/round2-history.test.ts), delayed-save refusal/restart property checks exact sealed operation identity before rejection and retained losing text. General attachment reply routes remain open. |
| e1032c1 | ON | Worker attachment table | — |
| 6d1551b | ON | Duplicate conflict cleanup button | — |
| 31a63be | OF | Identical attachments and interrupted note creation | Executable property (partial) — [round2-history](../plugin/test/round2-history.test.ts), interrupted first-download verify/dispatch cuts preserve ownership and settle without duplicate sends. Identical attachment placement remains open. |
| 70b0957 | OF | Undo hidden identical copies from 090b52d | Retired behavior — reversal of the hidden-copy implementation; current attachment visibility still needs its own property. |
| 7836805 | N | Undo test shard from 0704301 | — |
| 0704301 | N | Identical attachment fuzz and compatibility tests | — |
| 090b52d | OF | Hidden identical copies, reverted by 70b0957 | Retired behavior — hidden identical-copy policy explicitly reverted by 70b0957; do not revive it through a new oracle. |
| f15b3ca | OF | Moved file recognized after interrupted write | Executable property (partial current equivalent) — [legacy-history](../plugin/test/legacy-history.test.ts), “Rename” verifies pending rename/typing/ack identity. Interrupted native move detection remains open. |
| 77080d4 | OF | Chunk version and first-write ownership | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| 3a92106 | OF | Attachment retention and outside edits after deletion | Revival |
| 189b28a | OF | Editor reopening before initial catch-up | Restart |
| ba1ab84 | F | README image cache | Not product — README image cache refresh; visual documentation delivery is outside runtime regression properties. |
| 2453dc1 | N | Dashboard screenshots | — |
| 95a94ac | N | 0.2.5 release | — |
| 2f8ee96 | ON | Identical attachment collapse, superseded by 31a63be | — |
| 6f460d8 | N | 0.2.4 release | — |
| 78c70e1 | OF | Avoid redundant recovery of known editor saves | Restart |
| 26e606f | F | Avatar visibility on phones | Avatars |
| 7f6fe13 | OF | Orphaned attachment conflicts in review | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| 86dd3fe | F | Updater pipe failure | Not product — updater shell pipe failure handling; needs shell fault injection rather than product state-machine tests. |
| ca8f5ba | N | Dashboard CSS | — |
| 5d50cbc | N | 0.2.3 release | — |
| c80dd93 | F | Pop-out document and click handling | Avatars |
| 65929a2 | N | Cleanup layout and privacy test | — |
| 9d8eaa3 | N | 0.2.2 release | — |
| c117c77 | N | Review wording | — |
| 6deec76 | N | Storage dashboard redesign | — |
| e65db16 | OF | Removed snapshot listing | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| 46b7353 | ON | Dashboard removal of backups and snapshots | — |
| fe36038 | ON | Dashboard backup settings | — |
| 0566fee | ON | Header avatar placement, superseded by 26e606f | — |
| 2e65873 | N | 0.2.1 release | — |
| 8979523 | F | Custom config folder and Obsidian API review | Names |
| fb72a3a | OF | Device protection, cleanup and restore consistency | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| a56e0b4 | OF | Deleted attachment retention window | Open risk — historical implementation was replaced, but the surviving user requirement has no verified generated current equivalent in this pass. |
| ebce221 | ON | Deleted attachments until cleanup, superseded by a56e0b4 | — |
| 3e29dbd | ON | Period cleanup and versioned chunk storage | — |
| ad6d137 | N | Retention design | — |
| 9f0de86 | F | Per-snapshot limit versus aggregate limit | Executable property — [server legacy222](../server/test/legacy222.test.ts), “snapshot upload enforces per snapshot cap before aggregate allowance” generates 3 part sizes × immediately below/at/above the 50 MiB cap (9 cases), with aggregate storage empty. Real Worker uploadSnapshot runs on simulated stored metadata; accepted writes and rejected no-write cases are asserted. No large allocation is needed; aggregate policy beyond existing pruning properties remains bounded evidence. |
| 7a41bd7 | F | Hibernation counter writes | Executable property (partial) — [server legacy222](../server/test/legacy222.test.ts), “usage counting honors restored flush deadline” enumerates 0/1/59999/60000/60001 ms since the persisted timestamp and asserts actual Worker count calls flush only at/after 60 seconds, with exact request/row increments. Port initializes restored flushedAt directly; constructor reload and actual Durable Object hibernation remain open. |
| d945336 | N | Presence policy and snapshot budget | — |
| 521b034 | N | Pairing and history screen changes | — |
| 1ba6459 | N | Header avatars | Avatars |
| 0cbde0e | N | Device display names | — |
| 4d17b65 | N | History screen wording and dates | — |
| 4c4fd2a | OF | No-op update prevents deletion | Delete |
| 048b4ab | OF | Remote deletion order and path reuse | Claims, Revival |
| 2956429 | OF | Failed saves, restore placement and Worker limits | Restart, Replace |
| c48fe53 | N | Device names and note links | — |
| e48cb09 | OF | History isolation and editor binding after path reuse | Switch |
| 6926584 | F | Test directory cleanup | Not product — test directory cleanup; no production contract. |
| 6f875f5 | ON | Restore preview and backup controls | — |
| 895d207 | ON | Daily snapshot system | — |
| a888f56 | N | 0.2.0 release | — |
| ecb73ee | ON | History backup and recently deleted list | — |
| 523bf5e | ON | Distributed note restore | — |
| 845972e | N | Signed releases and automated updates | — |
| e674633 | N | Worker update UI | — |
| 6f97c13 | ON | History and attachment review UI | — |
| 09be184 | OF | Recovered copy collisions and late outside edits | Claims, Copies, Restart, Atomic |
| 6ebf6f0 | N | README vocabulary | — |
| 07ba5b2 | N | Website rebuild workflow | — |
| 1635a22 | N | 0.1.5 release | — |
| 15058f5 | OF | Crash identity, unseen attachments and incomplete index | Delete |
| 8c64719 | N | README hosting description | — |
| 485c413 | N | Attachment field notes | — |
| 379162e | N | Build order documentation | — |
| 6652732 | N | Website link | — |
| 0be495b | N | Absolute documentation links | — |
| 4676762 | N | 0.1.4 release | — |
| 3d4633c | F | Pop-out timers and release review | Reset |
| fa3b155 | N | 0.1.3 release | — |
| cd95d3e | F | Atomic vault processing and plugin review | Atomic |
| 7b7768e | N | 0.1.2 release | — |
| a1ff666 | N | Dashboard creation workflow | — |
| 3c8cee3 | N | Vault and device names | — |
| ad9ad28 | N | Worker updater and custom domains | — |
| 07893b3 | N | 0.1.1 release | — |
| 4122604 | N | Guided setup | — |
| 92fd6b3 | N | Per-device attachment preference | Enrollment |
| 5f28fce | N | Documentation and release automation | — |
| 386c084 | N | Documentation and release automation | — |
| d2b732b | N | Owner dashboard | — |
| 9050663 | N | Welcome and pairing pages | — |
| 9a13b76 | N | Initial plugin | — |
| e333656 | N | Initial Worker | — |
| d62694e | ON | Document engine and deterministic filename allocation | Claims |
| a23987a | N | Initial design and protocol | — |

## Round 222 gap review

All 57 original Gap rows now have an explicit classification. Classification counts (a partial property counts only as mapped for its stated contract):

```json
{
  "F": {
    "Executable property": 11,
    "Open risk": 0,
    "Not product": 7
  },
  "OF": {
    "Retired behavior": 7,
    "Open risk": 21,
    "Executable property": 11
  }
}
```

The plugin pairing-history222 suite adds two property families with 22 cases. Plugin legacy222 has 5 property families / 36 named cases (invitation checks additionally enumerate exact/missing record within each case). Server legacy222 has 4 families / 30 named cases (12 cleanup clock boundaries and 4 retention row counts, each also checked in reverse input order). These are finite generated domains, not random fuzz counts or fixed examples presented as properties. The new uploadSnapshot property separately checks the historical per-snapshot upload cap. Partial mappings do not close their stated residual risks. No policy changes were made.

Reproduce:

```sh
(cd plugin && node --import jiti/register test/legacy222.test.ts)
(cd plugin && node --import jiti/register test/pairing-history222.test.ts)
(cd server && node --test test/legacy222.test.ts)
# Expose individual TAP cases where --test output aggregates the file:
(cd server && node test/legacy222.test.ts)
(cd plugin && ./node_modules/.bin/tsc --noEmit)
(cd server && ./node_modules/.bin/tsc --noEmit)
```

Observed after the focused final pass: plugin direct suite 36/36 passed; server requested --test command passed its one file, and direct invocation exposed 30/30 passed. Both package typechecks exited 0. Server tsconfig includes src only; the new server test runs through Node's TypeScript stripping, so its test types are not covered by that package typecheck. Existing round2-history properties were verified in the preceding round (59/59); legacy-history mappings here reuse its documented generated domains and are not claimed as rerun in this timebox. All execution was synthetic: shared session fixture with fake host/timers/IndexedDB, in-memory key ports, and VM-rendered production dashboard function with mocked API. Retention executes bundled production code. No network ports or live vaults were used. Actual Worker cleanup, hibernation, native pane lifecycle and destructive setup/Leave interleavings remain open.

The new server test itself also passed this targeted strict typecheck (exit 0): `cd server && ./node_modules/.bin/tsc --noEmit --target ES2022 --module ESNext --moduleResolution bundler --allowImportingTsExtensions --skipLibCheck --strict test/legacy222.test.ts`. This supplements the source-only server project check. The original 38 mapped fixes plus 22 new mappings give 60 fixes with some generated evidence (32 F and 28 OF). Of the 57 original gaps, 21 remain open risks, all in OF, 7 concern tooling or tests and 7 cover retired behavior. Partial mappings retain the limits in their rows.

### Focused final pass limits

All seven targeted F rows now have executable mappings. Five are explicitly partial. The two additional properties exercise current behavior through simulated schedules. Related OF rows keep their individual classifications.

- For `98399b8`, the historical session test interrupted a pending Worker read. Current [Ownsync.setUp](../plugin/src/app/main.ts) still reads membership before entering the local transition. The property crosses zero or two rotations with records delivered before or after interruption and four actions (unload, Leave, successful newer setup or failed newer setup). It holds the end-of-records frame until the action completes and checks the queue, rejection, database opens and erasures, saved settings and secret writes. Leave starts without an installed replica. The fixture uses fake IndexedDB, an in-memory host and a stubbed restart. It cannot establish native teardown or behavior after the first attempt has begun replacing local storage.
- For `4188aca`, the old transport was replaced. Current [EngineConnection.connect](../plugin/src/engine/client/connection.ts) still requires older history before sending hello and since. Production enrollment and removal create two or three rotations. The invitation supplies the newest epoch and its anchor supplies the previous one. Each remaining required rotation record is omitted in turn. That response and a failed fetch occur in both orders, followed by a complete response. Each failure must close the engine socket without reading the cursor or checkpointing. The retry must restore every epoch, scan once, checkpoint and reach synced after enrollment. The fixture controls sockets and retry callbacks. Real backoff timing, restart between retries and the historical attachment transfer are outside this check.

Worker tests bundle the complete production index with esbuild; only the Cloudflare DurableObject base class is replaced by a context holder. uploadSnapshot receives tiny real envelopes and synthetic preexisting size metadata; usage count receives a synthetic persisted flush timestamp and observes its flush callback. This checks production method decisions, not database persistence, native sockets, cryptographic strength or actual hibernation. The plugin settings property uses real definitions with synthetic membership/names; the Leave property uses real retryLeaveReports and isCurrentInstallation with synthetic current session/secret storage and mocked requestUrl, restoring the global navigator after every case.

The pairing follow-up passed 22 of 22 cases and the plugin typecheck. Combined with the earlier legacy222 runs, the three suites account for 58 plugin cases and 30 server cases (88 total). The follow-up used simulated scheduling and no live apps or servers.
