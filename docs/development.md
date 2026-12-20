# Development

- `plugin/` contains the Obsidian plugin. `src/app/main.ts` is the entry point, `src/session.ts` connects Obsidian to `src/engine/`, `src/keys.ts` handles the device list, key changes and recovery, and `src/import/` reads old vault data during a move.
- `server/` contains the Cloudflare Worker (one Durable Object per vault, a pairing mailbox, and the owner's dashboard). `npm test` runs it under `wrangler dev`. To deploy from a terminal: `npm install && npx wrangler login && npm run deploy`.
- `protocol/` contains the shared encryption and message format, with fixed test vectors (`npm test`). Specified in [Protocol](PROTOCOL.md).
- [DESIGN.md](DESIGN.md): architecture and known limits.

Node >= 22.18 is required (CI uses 26; `.nvmrc` pins 26). The server updater tests also need Bash and Python 3.11 or newer for the TOML storage check. Install `plugin/` first, then `server/` — server tests use the plugin's `fake-indexeddb`. Run `npm test` in `plugin/`, `server/` or `protocol/`, and `npm run typecheck` in `server/`; or run the whole sequence from the repo root with `npm run verify`. A production `plugin` build requires `OWNSYNC_OPEN_BYTES` (see below). GitHub Actions runs the suites on each push and pull request.

In `plugin/`, `npm run dev` watches the sources. A production `npm run build` requires a positive integer `OWNSYNC_OPEN_BYTES`. It is the release opening allowance in bytes. Releases use 41943040 (40 MiB), enough to open an attachment up to the default 20 MiB Largest attachment. The build writes `main.js` and bundles the lazy move reader inside it. The installed package also needs `manifest.json` and `styles.css`.

## Testing a 0.3 upgrade

Use a disposable profile for upgrade tests. The device replica opens at IndexedDB version 3. Fresh replicas and existing version 2 replicas use native indexes on the item rows. Version 1 replicas start with an empty index in a separate store. Startup fills it in pages and records progress in the same transactions. Until indexing finishes, a lookup must also check unindexed rows for competing path claims. A first launch on a large replica can still take longer than a relaunch.

Test both upgrade paths. Stop during mapping, reopen the active note, and check its identity, pending edits and any competing claims. Older builds that request version 1 or 2 receive a `VersionError` on an upgraded replica. Keep the upgraded client available to recover pending local work. Never clear the database to silence a version error. The vault identity and typing copies use separate databases.

## Experimental builds for 0.3

Use a disposable vault and a separate output file for each variant. Run these commands in `plugin/` after the normal typecheck.

```sh
out=$(mktemp -d)
export OWNSYNC_OPEN_BYTES=41943040
node esbuild.config.mjs --variant=daily --outfile="$out/daily.js"
node esbuild.config.mjs --checkpoint-notes --outfile="$out/checkpoints.js"
```

The daily variant omits the legacy migration reader. Use the complete build to migrate an old vault before switching to this variant. The default release includes the reader.

The checkpoint variant requests the [checkpoint note format](PROTOCOL.md#optional-checkpoint-notes-in-03) when creating a new vault. This is a permanent format choice on a supporting Worker. Every device that joins that vault needs a compatible client, including devices returning after being offline. Keep the Worker compatible for the lifetime of that vault. Ordinary 0.3 builds can join a checkpoint vault. Installing the variant on an existing vault leaves its format unchanged.

## Releasing

1. Run `node scripts/sync-manifest.mjs 0.3.1` with the new version and commit the generated changes. Keep public `main` on the published version. Obsidian offers whatever version it sees there, even if the downloads are missing.
2. On the signing machine, fast-forward local `main` to the tested commit. Run `scripts/sign-release.sh 0.3.1` with the new version. Push only the signed tag to start the **Release** workflow.
3. Wait for **Release** to succeed. Check that the release downloads for `main.js`, `manifest.json` and `styles.css` all work and that the manifest matches the tag. Then use the second command printed by the signing script to update public `main` and `release` together.
