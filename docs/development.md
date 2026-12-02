# Development

- `plugin/` contains the Obsidian plugin. `src/app/main.ts` is the entry point. `src/session.ts` connects Obsidian to `src/engine/`, and `src/import/` reads old vault data during a move.
- `server/` contains the Worker, the vault's Durable Object and the owner's dashboard.
- `protocol/` contains the shared cryptographic code. The Worker codecs define the frame layouts. See [Protocol](PROTOCOL.md).

Install dependencies in `plugin/` and `server/` separately. Run `npm test` in either directory. Run `npm run typecheck` in `server/`.

In `plugin/`, `npm run dev` watches the sources. A production `npm run build` requires a positive integer `OWNSYNC_OPEN_BYTES`. It is the release opening allowance in bytes. Releases use 41943040 (40 MiB), enough to open an attachment up to the default 20 MiB Largest attachment. The build writes `main.js` and bundles the lazy move reader inside it. The installed package also needs `manifest.json` and `styles.css`.
