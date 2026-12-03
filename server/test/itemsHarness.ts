// The items-family tests' shared plumbing: the worker bundle, the codec import, the Miniflare
// construction and a WebSocket session. Deliberately per-family, not a universal harness:
// the move and rotation harnesses keep their own peculiarities on top of this one.
// The bench workers' clock and fault hooks stay in the worker wrappers, driven by plain fetches.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

export type ItemCodec = typeof import("../src/itemsCodec.ts");
export type ItemReply = import("../src/itemsCodec.ts").ItemServerFrame | { t: "close"; code: number; reason: string };

type DurableObjects = Record<string, { className: string; useSQLite: boolean }>;

// `worker` either names the entry file of a DO-exporting worker wrapper to bundle, or carries a
// ready-made `script` (the move tests generate their wrapper inline instead of bundling a file).
// `extra` and `transform` are read at every (re)start, so closures over mutable test state keep working.
export async function benchHarness(worker: { entry?: string; script?: string }, options: {
	durableObjects?: DurableObjects;
	extra?: () => Record<string, unknown>;
	transform?: (script: string) => string;
} = {}) {
	const source = worker.script ?? (await build({ entryPoints: [new URL(worker.entry!, import.meta.url).pathname],
		bundle: true, format: "esm", external: ["cloudflare:workers"], write: false })).outputFiles[0]!.text;
	const codec = await import("data:text/javascript;base64," + Buffer.from(
		(await build({ entryPoints: [new URL("../src/itemsCodec.ts", import.meta.url).pathname],
			bundle: true, format: "esm", write: false })).outputFiles[0]!.contents).toString("base64")) as ItemCodec;
	const durableObjects = options.durableObjects ?? { BENCH: { className: "Bench", useSQLite: true }, OWNER: { className: "Owner", useSQLite: true } };
	const buildOptions = (script: string) => convertV4MiniflareOptions({ modules: true, compatibilityDate: "2026-03-02",
		script: options.transform?.(script) ?? script, durableObjects, ...options.extra?.() });
	const mf = new Miniflare(buildOptions(source));
	return {
		mf,
		codec,
		source,
		restart: (script = source) => mf.setOptions(buildOptions(script)),
		session: async (url: string) => {
			const response = await mf.dispatchFetch(url, { headers: { Upgrade: "websocket" } });
			assert.equal(response.status, 101);
			const ws = response.webSocket!;
			ws.accept();
			const next = () => new Promise<ItemReply>(resolve => {
				const clean = () => { ws.removeEventListener("message", message); ws.removeEventListener("close", close); };
				const message = (e: MessageEvent) => { clean(); resolve(codec.decodeItemServer(new Uint8Array(e.data))); };
				const close = (e: CloseEvent) => { clean(); resolve({ t: "close", code: e.code, reason: e.reason }); };
				ws.addEventListener("message", message);
				ws.addEventListener("close", close);
			});
			return { ws, next };
		},
	};
}
