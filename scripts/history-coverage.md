# Native sync regression inventory

The audit covers all **213 commits reachable from 053a734**, including side branches and merge commits. The first-parent chain alone has 107. Each short SHA appears once in the tables. Merges inherit the checks of their constituent changes. A row groups changes that share a contract, including the tests added to protect it. This counts commits, not independent bugs.

Reproduce from the repository root with untruncated Git output. The comparison should print nothing.

```sh
git rev-list --count 053a734
git log -n 213 --reverse --format='%h %s' 053a734
diff <(git rev-list 053a734 | cut -c1-7 | sort) <(awk -F'|' '/^\| [0-9a-f]/ {print $2}' scripts/history-coverage.md | tr ' ' '\n' | grep -Ex '[0-9a-f]{7}' | sort)
(cd plugin && node --import jiti/register --test 'test/history-*.test.ts')
```

**G** identifies a generated property by its title prefix in `plugin/test/history-sync.test.ts`. Cases start at seed 21801 for each property. Rerun the file directly with `node --import jiti/register test/history-sync.test.ts` in plugin for individual TAP results. Tests use production logic with simulated ports and IndexedDB. They do not start a server. **E** points to existing executable examples or checks, with paths relative to `plugin/test` and the suffix `.test.ts` omitted. **S** points to the separate [storage inventory](history-storage.md) and its `server/test/history-*.test.ts` and `plugin/test/import/history-*.test.ts` suites. **Gap** names missing evidence. An example alone leaves generated coverage open. This inventory does not certify that the referenced suites ran in this pass.

The 11 generated properties exercise 702 seeded cases. A pass only covers the sampled inputs. The [editing invariant suite](invariants.md) enumerates short strings and edit ranges. The [earlier release inventory](history-early.md) covers changes from other ancestry. In particular, 0.2.11 is not an ancestor of 053a734.

## Text, files and native behavior

| Commits | Change and invariant | Evidence and limits |
|---|---|---|
| 8ef89d8 fe9a54d | Structural hunk comparison must preserve independent edits and selectable conflicts. | G merge, E merge/markdown. Repeated-line ambiguity remains example-based. |
| 603270a 639cc49 | Workspace collection must include every open note, even with deferred tabs and unresolved embeds. | G workspace sweep, E adapter/files. Real pop-outs remain a host check. |
| e7fa08f 1f61a20 | Path indexes preserve item and disk routing alongside the workspace optimization. | E engine/pairingJoin, adapter/files. HG replayed path intent covers ownership across restarts. HG path index mutations checks production move, detach and setDisk against independent forward/reverse/disk maps, including retired incarnations. Native file/folder rename event wiring remains example-based (adapter/native222). |
| 9579e3d c64b126 | Reconnect retries must stop on pane changes and keep explicit answers through late failures. | E ui-small-resolve. G editor diff covers stale text only. Gap for generated banner lifecycles. |
| b9707c0 3fee701 | Host API and CSS review, safe trash and live UI. Changed sources must survive incoming deletion. | E adapter/session-delete, ui-small-live, ui-small-resolve. G closed note and editor diff cover replacements. Gap for native trash and styling on device. |
| 5843467 | Snapshot scheduling survives restarts and review changes preserve Leave behavior. | E snapshot-schedule, leave. G snapshot cache covers stored days. |
| 82ae4dc | Native selection must expose copyable text without clipboard access. | E settings, ui-small-flow, ui-small-modal, ui-small-status. HG copyable text checks exact Unicode/CRLF value, read-only state, accessible label, row count, focus and complete selection through production selectableText. Gap for system selection handles. |
| 05a56e5 | Discover eligible loaded files once and retain events during scans. | G inventory refresh, E adapter/inventory. |
| 699e832 d227fe6 | Settings extraction preserves settings actions. | E settings. |

## Durability, routing and transport

| Commits | Change and invariant | Evidence and limits |
|---|---|---|
| abed0fe df66899 d19a5a6 772ff12 | Reject mismatched headers. Count permanent failures once per connection and keep the third failure for review. | G kept deliveries, E engine/item and engine/vault for malformed and legacy rows. |
| 5c99858 2a6854f | Review can show, drop and report completion for kept copies. | E engine/vault and leave cover recovery and drop. HG kept review generates stale-selection cancellation, repeated cancel and confirmed drop. Show/preview rendering remains example-based. |
| cc8c413 9b6bfe6 d930b53 | Exact noticed replays must release the cursor. Dropping clears both records. Answered siblings still publish follow-ups. | G kept deliveries and restart resends, E engine/vault for refusal, restart replay and sibling follow-ups. |
| 0c957b9 ff50d35 290198b d25a1e4 | Route frames and replies to the originating incarnation and preserve foreign refused heads separately. | G restart resends, E engine/vault for mismatched refusal and changed active route. |
| c38125e 77d2f4a 7a6f022 c8c469a 546a665 54c3f3b 1c1c9e2 d35f59a 90eb434 c769d8c 1bdd8de | Reconnect must revisit durable mutations, creations, inbox work and unanswered sends. Retire marks only after serialized work settles. | G restart resends, E engine/vault and engine/vault-speed for mutations, daily limits, creations and idle reads. Gap for arbitrary interleavings. |
| 4f2594e 784597a f04d78e 44d72dc 3a88fc9 | First pass must preserve failed publications and every stored sibling while releasing deferred enrollments with no work. | G restart resends, E engine/vault for attach, publish and deferred failures. |
| 32178ae | Invalidate the cached size verdict on budget changes. | G opening budget and size verdict, E engine/vault. |
| f8a36b3 f8fe346 c0da523 6b9be15 | Startup may overlap connection. Displaced-copy reads must serialize without waiting on their own chain. | E engine/startup and engine/vault. HG interrupted download and HG unsent startup generate restart schedules and durable replay. Gap for concurrent connection/displaced-copy scheduling. |
| 07a76b3 7a689b5 | Cache only completed snapshot days, bounded to 31. Also integrates owner secret migration below. | G snapshot cache, E snapshot-schedule and settings. |
| 508e7b5 63d86a3 0d7ff6c | Resume version listings at the supplied cursor only with capable Workers. | G capability discovery, E engine/vault, S for Worker paging. |
| fbcfb9c a5d4658 41df940 76a02dc | Report once after capability discovery, including replacement sessions. | G capability discovery, E engine/statusReport and settings. Gap for generated session replacement races. |
| db97f26 | Validate stored and wire values before use. | E engine/seal, engine/vault, server/test/items and server/test/server. Gap for generated malformed values across all boundaries. |

## Membership, migration and recovery

| Commits | Change and invariant | Evidence and limits |
|---|---|---|
| c199d49 eb6cb59 | Owner code migrates to secret storage once. | E leave covers cleanup. Gap for direct migration and interruption after writing the secret. |
| 1214019 8f16ea1 4b684e1 1664c85 fd1dae4 | Removed devices can export. One rotation suffices and stale recovery metadata remains readable. | E devices-export and keys. |
| f31ffb5 4547bcb | Leave must review kept deliveries. Moving preserves promised recovery kits. | E leave and keys. Gap for generated interrupted transitions. |
| aac6f82 a5d19ff | Exercise Move over the Worker wire and removed-device export. | E import/move-wire and devices-export. |
| 9135e90 558e5b9 9671b33 8d6b177 847a573 | Legacy writes are refused while reads remain available. Multipart readiness is checked on connection. | E server/test/server, move, rotation-session and itemsConnection. |
| 066c075 | Cursor, cleanup boundary and takeover must fence obsolete generations. | S, E server/test/move. |
| bf6d674 f9cec50 5fb3a91 a19bf15 14e07be | Allow authorized pre-table migration through token rotation and the implicit empty file cursor. | S for implicit cursor, E server/test/migration, move and import/move-wire. |
| 1024891 | Refresh returning membership before Move. | E keys, import/move, import/move-wire, import/obsidianMoveBackup and ui-small-move. |
| abca14b 6c4eb6c de6bfe8 | Preserve error details, distinguish path text from storage errors and give scope-specific advice. | S, E import/mobileBackup and ui-small-move. |
| 4a1ac5f 4a86559 4e795df 25f7cdb a4dd44e | Retry short backup writes, verify ambiguous publication against this manifest and preserve verified and unrelated files through cleanup failures. | S, E import/mobileBackup, import/writer and import/obsidianMoveBackup. |
| 6dd5482 09b529b 94f9d3a bb087cb 5130864 7ce73d0 9e3a3ce | Reverted Android sync experiment. Retry only observed empty writes, bind evidence to path, place and pending operation, invalidate on nonempty observations. | G closed note detects immediate short writes. HG interrupted download checks publication after replay; HG unsent startup preserves displaced text; HG replayed path intent checks ownership across restarts. **Gap** for Android empty-write retry/backoff, arbitrary path changes and fresh joins. The revert records two of two joins with missing notes despite synced status. The trees before the experiment and after the revert match. |

## Worker, protocol and packaging

| Commits | Change and invariant | Evidence and limits |
|---|---|---|
| 2c5b336 3304fef e0c15a2 0d501f6 b83ddda | Bound actual request bytes even without Content-Length. | E server/test/dashboard and server. |
| 85e3b45 0be9921 c6387d9 fda1046 | Sanitize stored names, admit correct setup proofs under pressure, gate and expire pairing rooms. | E server/test/dashboard, server and pairingAlarm. |
| 90eb8d1 95130de | Batched chunk probes retain order and reject missing chunks. | S, E server/test/items. |
| 1e11c9b f06029a | Cursor paging preserves legacy single-turn listings. | S, E server/test/items. |
| 34afd33 | Require owner authority to delete offline vaults. | E server/test/dashboard and server. |
| 93a02c9 8bef2e9 4d64f79 9ee1683 5fceaa8 5e0d976 50bebbc | Shared constants, session access and route helpers preserve refusal status and JSON responses. | E server/test/dashboard, server, itemsConnection and rotation-session. |
| 1685068 cdc39f1 8af9f7e 229cc73 a6506ab 8696805 fe8d639 b3a3e2c | Shared protocol helpers preserve encoding, leave proofs, snapshot and history formats. | E protocol/vectors.test.ts, leave and server/test/items. |
| 228a6b9 | Legacy import hashes remain interoperable without direct lib0 sharing. | E import/reader, import/writer and import/boundary. |
| bd1e6b5 bb4d605 a0eb042 60bc090 13eb4c2 | Updater export builds with only the server payload and excludes forbidden names recursively. | E server/test/packaging. |
| 0008c3d 32f61d7 d48c78e 1ba28c8 b0332aa | Lazy Move and QR loading preserve module resolution and keep legacy configuration in memory. | E import/boundary and plugin build. Gap for executing the built bundle in each host. |

## Release evidence and non-runtime changes

The annotated tags resolve to the commits below via `git rev-parse '0.2.14^{commit}'` and equivalents. Tags identify source snapshots only. The checked-in stress report describes 0.2.7 and cannot establish current performance or device behavior. The baseline is a root snapshot. Earlier fix history cannot be reconstructed from this range.

| Commits | Classification | Evidence and limits |
|---|---|---|
| 10c8932 | 0.2.12 baseline | Tag and manifest. Earlier changes are outside this ancestry. |
| fdcd671 b77bfc9 | 0.2.13 version bump and actual tagged preparation | Tag points to the second commit after audit fixes. |
| d9babdc | 0.2.14 preparation | Tag points to the hosted API and CSS review commit in the native table, two commits later. |
| e1e888e 619252a 053a734 | 0.2.15, 0.2.16 and 0.2.17 | Tags in order. The final release includes backup fixes and excludes the reverted sync experiment. |
| 8105c05 f9e7ac0 586b887 d8447e4 88be319 bad7142 b43b9c5 e91693a eeb12ff | Verification, review reproducibility, CI and release gates | Root verify, review:source and release workflow. Gap for actual hosted release execution. |
| 68d5353 a8840ce c2dfd98 16f6206 94641be | Dependency and lockfile hygiene | Clean CI installation and manifest sync. |
| 9658b0b d11b70b 7f9141f 7f2616a d8a4a14 | Test reliability, readiness deadlines and fixture setup | E server/test/device-status-ui and server package suite. |
| 15ece44 e89023d 0af0e57 40edde3 3a9ddd1 47c8d6a | Dead code, helper moves, reporting and restored cross-package exports | E server/test/rotation-session, plugin and server type checks. |
| 547a8e5 72ce10e | Measurement only | E engine/reconnect-bench and status-panel-bench. No end-to-end speed claim. |
| 0752d42 4d5514d 0e003cb | Updater and recovery guidance | Documentation review only. |
| b65ec63 b418e2c 1c735d5 a27c78d 25b0874 95400ba 2bba8ea 09a0ce7 8bec1b1 b768792 3f86e4c 2059008 e82bbcd 84396f5 809d799 1e9f3f7 6ee9112 | Plans and tracking | No runtime contract. |
| 53ea9b7 a1f7035 2cc41e6 ba6ca9b bef51cb 35a663e e89229d 109d1cc be47693 ca4c931 ebd339a 49a1ebc 01b961f 314105a 004b428 6030de3 859caf4 563aa09 02640e2 40b7276 2cccb81 72541fe | Plan updates and relocation | No runtime contract. |

## Round 222 generated gap checks

Scope remains the 213-commit ancestry of `053a734`; no earlier tag inventory or 14-recent-commit inventory is added here. The commit tables above are unchanged in membership.

**HG** identifies six properties in `plugin/test/history-gaps222.test.ts`, each with seeds 22201–22224 (144 cases total; the path-index property includes 80 mutations per seed, 1,920 total). Run `(cd plugin && node --import jiti/register test/history-gaps222.test.ts)`. These tests reuse the interrupted-download fixture and production session/client, stored-path and list-flow logic with simulated Obsidian ports and IndexedDB. They are synthetic checks, not Android or live-host evidence.

Existing generated properties in `plugin/test/reduction222.test.ts` exactly cover page transitions (32 seeds × 48 transitions) and late reads after clear/switch/close (three cases); they do not cover banner visibility/reconnect timers. The HG kept-review property adds stale delivery selection and confirmed destructive action coverage.

Remaining explicit **Gap** rows: **12** (originally 14; generated kept-review actions and path-index mutations now have coverage). Partial coverage leaves the startup-concurrency and Android rows open. Additional table limits retain example-only repeated-line ambiguity, a real pop-out host check, native rename event wiring and kept-review Show/preview rendering. Gap-row counts are not counts of independent bugs or assertions. Native trash/styling, system selection handles, arbitrary transport schedules, session replacement races, malformed boundaries, owner-secret migration, interrupted Leave/Move, built-host execution and hosted release execution remain open as stated above.

The final focused pass adds actual production index mutation and copyable-text checks. The index oracle independently tracks active item bindings; every step compares paths, byItem and byDisk, including moving an older incarnation to null after replacement. Destinations and attachment hashes are unique, so collisions and native rename event scheduling are not claimed. Selection uses a simulated DOM; touch selection handles are not exercised. Owner-code migration and concurrent startup priority received no new checks in this pass.
