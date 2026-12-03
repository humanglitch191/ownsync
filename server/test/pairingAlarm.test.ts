// The pairing room's two alarm firings, under a controllable Worker clock (the model of itemsReopen.test.ts):
// the first drops the sealed key and keeps a week-long tombstone; the second wipes the room to nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const DAY = 24 * 60 * 60 * 1000;
const room = (n: number) => n.toString(16).padStart(2, "0").repeat(16);

test("a pairing room's alarm drops the sealed key, then wipes the room a week later", { timeout: 60_000 }, async (t) => {
	const server = new URL("..", import.meta.url).pathname;
	// The Worker's clock is a module-level `now`, set through a route inside the Pairing DO itself, so the room's
	// own PUT, alarm and GET all read it wherever the isolate boundaries fall. The alarm timestamps it produces
	// sit in the real past, so workerd fires them without waiting.
	const wrapper = `
import worker, { Owner, Vault, Pairing as Base } from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).pathname)};
let now = Number("PAIRING_TEST_NOW");
Date.now = () => now;
export { Owner, Vault };
export class Pairing extends Base {
	async fetch(req) {
		const url = new URL(req.url);
		if (url.pathname.startsWith("/introspect")) {
			const box = await this.ctx.storage.get("box");
			return Response.json({ box: box ? { sealed: !!box.sealed, expires: box.expires, used: box.used } : null, alarm: await this.ctx.storage.getAlarm() });
		}
		if (url.pathname.startsWith("/clock")) {
			const q = await req.json();
			if (q.now) now = q.now;
			return Response.json(now);
		}
		return super.fetch(req);
	}
}
export default {
	async fetch(req, env) {
		const url = new URL(req.url);
		const probe = url.pathname.match(/^\\/(?:clock|introspect)\\/([0-9a-f]{32})$/);
		if (probe) return env.PAIRING.get(env.PAIRING.idFromName(probe[1])).fetch(req);
		return worker.fetch(req, env);
	},
};`;
	const script = (await build({
		stdin: { contents: wrapper.replace('"PAIRING_TEST_NOW"', String(Date.now())), resolveDir: server, loader: "ts" },
		nodePaths: [join(server, "node_modules")], bundle: true, format: "esm", external: ["cloudflare:workers"], write: false,
	})).outputFiles[0]!.text;
	const options = () => convertV4MiniflareOptions({
		modules: true, compatibilityDate: "2026-03-02", script,
		bindings: { CF_VERSION_METADATA: { id: "", tag: "", timestamp: new Date().toISOString() } },
		durableObjects: {
			PAIRING: { className: "Pairing", useSQLite: true },
			OWNER: { className: "Owner", useSQLite: true },
			VAULT: { className: "Vault", useSQLite: true },
		},
	});
	const mf = new Miniflare(options());
	t.after(() => mf.dispose());
	const pair = (id: string, init?: RequestInit) => mf.dispatchFetch(`http://test.invalid/pair/${id}`, init);
	const clock = (id: string, now: number) => mf.dispatchFetch(`http://test.invalid/clock/${id}`, { method: "POST", body: JSON.stringify({ now }) });
	const introspect = async (id: string) => (await (await mf.dispatchFetch(`http://test.invalid/introspect/${id}`)).json()) as { box: { sealed: boolean; expires: number; used: boolean } | null; alarm: number | null };
	const until = async (id: string, ok: (s: { box: { sealed: boolean } | null; alarm: number | null }) => boolean) => {
		for (let i = 0; ; i++) {
			const s = await introspect(id);
			if (ok(s)) return s;
			if (i > 300) assert.fail(`room ${id} never settled: ${JSON.stringify(s)}`);
			await new Promise((r) => setTimeout(r, 50));
		}
	};

	// A room that expired yesterday (nobody took its key): the first firing is due, the second is a week out.
	const a = room(1);
	await clock(a, Date.now() - DAY);
	assert.equal((await pair(a, { method: "PUT", body: "sealed vmk" })).status, 204);
	const tombstone = await until(a, (s) => s.box && !s.box.sealed);
	assert.deepEqual([tombstone.box!.used, tombstone.alarm !== null], [false, true]); // the tombstone, and its week-long alarm
	assert.equal((await pair(a)).status, 404); // expired
	assert.equal((await pair(a, { method: "PUT", body: "refill" })).status, 409); // an old link can't be refilled yet

	// A room whose expiry sits in the past: the first firing is due now, and the second becomes due once the
	// Worker's clock has moved a week on — that clock is what tells the two firings apart.
	const b = room(2);
	await clock(b, Date.now() - 10 * DAY);
	assert.equal((await pair(b, { method: "PUT", body: "sealed vmk" })).status, 204);
	await until(b, (s) => s.box && !s.box.sealed); // the first firing dropped the sealed key and kept the tombstone
	await clock(b, Date.now()); // a week later, as the Worker's clock counts it
	const wiped = await until(b, (s) => !s.box && s.alarm === null);
	assert.deepEqual(wiped, { box: null, alarm: null });
	assert.equal((await pair(b)).status, 404);
	// The room is pristine again: refillable 7 days after expiry — the pairing code it hashed is long dead by then.
	assert.equal((await pair(b, { method: "PUT", body: "a new pairing" })).status, 204);
});
