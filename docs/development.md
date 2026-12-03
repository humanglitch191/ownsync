# Development

- `plugin/` contains the Obsidian plugin. `src/app/main.ts` is the entry point, `src/session.ts` connects Obsidian to `src/engine/`, `src/keys.ts` handles the device list, key changes and recovery, and `src/import/` reads old vault data during a move.
- `server/` contains the Cloudflare Worker (one Durable Object per vault, a pairing mailbox, and the owner's dashboard). `npm test` runs it under `wrangler dev`. To deploy from a terminal: `npm install && npx wrangler login && npm run deploy`.
- `protocol/` contains the shared encryption and message format, with fixed test vectors (`npm test`). Specified in [Protocol](PROTOCOL.md).
- [DESIGN.md](DESIGN.md): architecture and known limits.

Node >= 22.18 is required (CI uses 26; `.nvmrc` pins 26). Install `plugin/` first, then `server/` — server tests use the plugin's `fake-indexeddb`. Run `npm test` in `plugin/`, `server/` or `protocol/`, and `npm run typecheck` in `server/`; or run the whole sequence from the repo root with `npm run verify`. A production `plugin` build requires `OWNSYNC_OPEN_BYTES` (see below). GitHub Actions runs the suites on each push and pull request.

In `plugin/`, `npm run dev` watches the sources. A production `npm run build` requires a positive integer `OWNSYNC_OPEN_BYTES`. It is the release opening allowance in bytes. Releases use 41943040 (40 MiB), enough to open an attachment up to the default 20 MiB Largest attachment. The build writes `main.js` and bundles the lazy move reader inside it. The installed package also needs `manifest.json` and `styles.css`.

## Releasing

`node scripts/sync-manifest.mjs 0.2.7` sets the version in `plugin/manifest.json` and `plugin/package.json`, updates `server/src/dashboard.ts`, and updates `manifest.json` and `versions.json` at the root. Commit, then sign and tag with `scripts/sign-release.sh` and push the tag: the release workflow builds the plugin and publishes `main.js`, `manifest.json` and `styles.css` with build provenance, where Obsidian's plugin browser picks them up.
