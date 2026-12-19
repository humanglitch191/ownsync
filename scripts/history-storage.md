# Worker and mobile storage regressions

I traced the paths at `053a734` (0.2.17) with `git log 053a734 -- <path>` and inspected the relevant changes. The reachable history begins at `10c8932` (0.2.12). That commit establishes a baseline for several invariants whose original fixes are unavailable. Some later commits are optimizations or test restorations. The references below identify the evidence for each property.

## Worker

`server/test/history-storage.test.ts` bundles production code in memory and runs it over SQLite transactions. The adapter translates BLOBs and cursors and checks the 100-parameter limit. The test uses synthetic bytes and tags.

| Evidence | Generated cases and checks |
| --- | --- |
| `10c8932` baseline, ItemStore.put | SQLite triggers abort after the archive insert, head update, clash insert or release update. Each point gets a full, daily quota and temporary error. All 12 refusals must preserve the cursor, head, listing and clash bytes. One retry commits and replay fails the revision check. |
| `90eb8d1` chunk batching | Fresh and moved stores span 99–101 and 199–201 references. Missing chunks in heads and conflict copies must refuse without advancing. Successful writes preserve duplicates and order across engine and legacy tables. |
| `1e11c9b`, `f06029a` version paging | Four successive writes generate 399, 1, 401 and 800 clashes plus held heads. Each traversal through the frame dispatcher must match the independently sorted revision and copy keys, including page breaks within a revision. |
| `066c075` takeover coverage, `10c8932` VaultMove | Four generations exercise colliding paths and sequences, three bounded cancellation and reclaim cycles, stale generations, bad positions, inventory and batch refusals. The final publish must return the original cut, head and chunk bytes. |
| `10c8932` retention | All eight subsets of three items under both recovery policies exercise the instant before expiry, the 7 or 30 day boundary, lazy maintenance, snapshot removal and the next save-day sweep. An exact pin preserves only the referenced revision. |

## Mobile Move

`plugin/test/import/history-mobile.test.ts` drives the production mobile destination, rotation and backup writer over an in-memory adapter. Each retry reopens the inventory and compares bytes for a Unicode edit with CRLF and NUL, an empty note and carried-forward Worker history. A sibling file must survive cleanup.

| Evidence | Generated cases and checks |
| --- | --- |
| `4a1ac5f`, `4e795df`, `25f7cdb`, `a4dd44e` | 20 combinations cross main and delta folders, cleanup success or refusal, and five rename outcomes. These include a valid unrelated manifest and failure after parking the old backup. Check publication, reported staging leftovers, exact recovery on reopen, retry and isolation of the other folder. |
| `4a86559` | 36 combinations cross both folders, note or manifest, one to three injected failures and empty, short or same-size corrupt writes. Check bounded retries and retention of the previous backup on refusal. |
| `abca14b`, `6c4eb6c`, `de6bfe8` | Six cases cross full and returning-device scope with permission, quota and ambiguous create errors on a filename containing ENOSPC. Where space is implicated, compare the estimated requirement with the successful retry. |
| `a19bf15`, `b9707c0` | 75 combinations check that an implicit file cursor requires zero confirmed files and both authoritative migration flags set to boolean true. |

## Verification and limits

On Node 22.24.0 both commands passed. Running the files directly also reported six passing tests each. The mobile test passed a targeted strict TypeScript check.

```sh
(cd server && node --test test/history-*.test.ts)
(cd plugin && node --import jiti/register --test test/import/history-*.test.ts)
(cd plugin && node_modules/.bin/tsc --noEmit --strict --skipLibCheck --noUncheckedIndexedAccess --module esnext --target es2018 --moduleResolution bundler --lib DOM,ES2020 --allowImportingTsExtensions test/import/history-mobile.test.ts)
```

These are bounded model checks. No counterexample appeared in the enumerated cases. The SQLite shim does not model workerd billing, eviction or transport. Mobile faults model reported I/O outcomes and retries. Device-specific durability, process death, concurrent external edits, live Obsidian, membership refresh (`1024891`) and end-to-end legacy migration remain outside this evidence. No performance or code-size conclusion follows from these tests.
