// Runs the item protocol and store on workerd, with a test-only epoch source and fault injection.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { encodeClient, MAX_ENVELOPE, MAX_MARK } from "../src/wire.ts";
import type { ItemClientFrame, ItemServerFrame } from "../src/itemsWire.ts";

// Resolve the shared Worker modules in Node the same way Wrangler resolves their relative imports.
const workerSource = (url?: string) => /\/src\/items(?:Codec|History|Wire)?\.ts$/.test(url ?? "");
const resolver = registerHooks({
	resolve(specifier, context, next) {
		return next(workerSource(context.parentURL) && ["./items", "./itemsHistory", "./itemsCodec", "./wire", "./snapshots"].includes(specifier) ? specifier + ".ts" : specifier, context);
	},
});
const {HISTORY_COUNT}=await import("../src/itemsHistory.ts");
const { decodeItemServer, encodeItemClient, decodeItemClient, encodeVersionsPage, PAGE_ROWS, snapshotPages } = await import("../src/itemsWire.ts").finally(() => resolver.deregister());

// startDev uses a fixed entry point. Give it a separate tree so its build and this fixture cannot affect the deployed entry point.
const serverRoot = fileURLToPath(new URL("..", import.meta.url));
const fixtureRoot = mkdtempSync(join(tmpdir(), "ownsync-items-"));
const dev = await (async () => {
	try {
		for (const path of ["src", "../protocol", "public", "scripts", "wrangler.toml", "package.json"])
			cpSync(join(serverRoot, path), join(fixtureRoot, path), { recursive: true });
		symlinkSync(join(serverRoot, "node_modules"), join(fixtureRoot, "node_modules"), "dir");
		mkdirSync(join(fixtureRoot, "test"));
		for (const path of ["devServer.ts", "passkey.ts"])
			cpSync(join(serverRoot, "test", path), join(fixtureRoot, "test", path));
		cpSync(join(serverRoot, "test/itemsWorker.ts"), join(fixtureRoot, "test/statsWorker.ts"));
		const { startDev } = await import(pathToFileURL(join(fixtureRoot, "test/devServer.ts")).href) as typeof import("./devServer.ts");
		return await startDev();
	} catch (error) {
		rmSync(fixtureRoot, { recursive: true, force: true });
		throw error;
	}
})();
after(() => {
	dev.stop();
	rmSync(fixtureRoot, { recursive: true, force: true });
});

const id = (v: number, width = 32) => v.toString(16).padStart(width, "0");
const body = (s: string) => new TextEncoder().encode(s);
type Put = Extract<ItemClientFrame, { t: "put" }>;
const put = (op: number, expect = 0, extra: Partial<Put> = {}): Put => ({
	t: "put", item: id(1), inc: id(2), path: id(3, 64), op: id(op), epoch: 1, expect,
	deleted: false, hold: false, head: body("ciphertext " + op), chunks: [], keep: [], release: [], ...extra
});
function vault(t: TestContext) {
	const path = "/" + crypto.randomUUID();
	async function connect(capable = true) {
		const ws = new WebSocket(`ws://localhost:${dev.port}${path}${capable ? "?engine=2" : ""}`);
		ws.binaryType = "arraybuffer";
		const queue: ItemServerFrame[] = [], wake: (() => void)[] = [];
		ws.onmessage = e => {
			queue.push(decodeItemServer(new Uint8Array(e.data)));
			wake.shift()?.();
		};
		const closed = new Promise<number>(resolve => ws.onclose = e => {
			resolve(e.code);
			wake.shift()?.();
		});
		await new Promise<void>((resolve, reject) => {
			ws.onopen = () => resolve();
			ws.onerror = reject;
		});
		t.after(() => ws.close());
		async function next() {
			if (!queue.length) await new Promise<void>(resolve => wake.push(resolve));
			assert.ok(queue.length, "socket closed");
			return queue.shift()!;
		}
		function send(f: ItemClientFrame) { ws.send(encodeItemClient(f)); }
		function raw(bytes: Uint8Array) { ws.send(bytes); }
		return {
			next, send, raw, hello: () => ws.send(encodeClient({ t: "hello", token: new Uint8Array(32) })), ask: async (f: ItemClientFrame) => {
				send(f);
				return next();
			}, closed, close: () => ws.close(), queue
		};
	}
	const control = async (o: Record<string, unknown>) => {
		const r = await fetch(`http://localhost:${dev.port}${path}`, { method: "POST", body: JSON.stringify(o) });
		assert.ok(r.ok);
		return r.json();
	};
	return { connect, control };
}
test("CAS is atomic; path, epoch and capacity refusals leave the head and kept copies alone", { timeout: 20000 }, async t => {
	const v = vault(t), a = await v.connect(), b = await v.connect(), outside = await vault(t).connect();
	const p = put(1);
	assert.equal((await a.ask(p)).t, "ok");
	assert.deepEqual((await b.next()).t, "item");
	assert.deepEqual(await a.ask({ ...p, epoch: 0 }), { t: "refused", op: p.op, reason: "epoch", head: null });
	assert.equal((await a.ask(p) as { reason: string }).reason, "rev"); // no receipt
	const other = put(2, 0, { item: id(9), inc: id(8) });
	assert.equal((await a.ask(other) as { reason: string }).reason, "path");
	await v.control({ fail: true });
	const clash = put(3, 1, { path: id(4, 64), keep: [{ head: body("left"), chunks: [] }, { head: body("right"), chunks: [] }] });
	assert.equal((await a.ask(clash) as { reason: string }).reason, "full");
	assert.equal((await a.ask({ t: "versions", item: p.item })).t, "versionsDone");
	await v.control({ fail: false });
	assert.equal((await a.ask(clash)).t, "ok");
	await b.next();
	assert.equal((await a.ask(other)).t, "ok");
	await b.next(); // same previously refused frame
	const copy = await b.ask({ t: "version", item: p.item, rev: 2, n: 1 });
	assert.ok(copy.t === "version");
	assert.deepEqual(copy.value.head, body("left"));
	const relay = { t: "relay", item: p.item, sealed: body("opaque presence") } as const;
	a.send(relay);
	assert.deepEqual(await b.next(), relay);
	assert.deepEqual(await a.ask({ t: "since", seq: 3 }), { t: "done", seq: 3 });
	assert.equal(outside.queue.length, 0);
	const deleted = put(4, 2, { deleted: true, path: clash.path });
	assert.equal((await a.ask(deleted)).t, "ok");
	await b.next();
	assert.equal((await a.ask(put(7, 0, { item: id(10), path: clash.path }))).t, "ok");
	await b.next();
	assert.equal((await a.ask(put(8, 3, { path: clash.path })) as { reason: string }).reason, "path");
	assert.equal((await a.ask(put(5, 1))).t, "refused");
	assert.equal((await a.ask(put(6, 3, { path: id(7, 64) }))).t, "ok");
	await b.next();
	const saved = await a.ask({ t: "version", item: p.item, rev: 2, n: 0 });
	assert.ok(saved.t === "version");
	assert.deepEqual(saved.value.head, clash.head);
	const tooBig = put(10, 4, { head: new Uint8Array(MAX_ENVELOPE + 1) });
	assert.equal((await a.ask(tooBig) as { reason: string }).reason, "size");
	assert.equal((await v.control({})).cursor, 6);
});
test("one claimant wins when a rename and a create race", { timeout: 15000 }, async t => {
	const v = vault(t), a = await v.connect();
	assert.equal((await a.ask(put(1))).t, "ok");
	const b = await v.connect(), path = id(88, 64);
	a.send(put(2, 1, { path }));
	b.send(put(3, 0, { item: id(8), path }));
	const reply = async (p: typeof a) => {
		let f = await p.next();
		while (f.t === "item") f = await p.next();
		return f;
	};
	const result = await Promise.all([reply(a), reply(b)]);
	assert.equal(result.filter(f => f.t === "ok").length, 1);
	assert.ok(result.some(f => f.t === "refused" && f.reason === "path"));
});
test("snapshot pins exact revisions and name chunks; publication validates all pointers", { timeout: 15000 }, async t => {
	const v = vault(t), a = await v.connect(), key = id(77, 64), p = put(1, 0, { chunks: [key] });
	assert.equal((await a.ask(p) as { reason: string }).reason, "chunk");
	for (const k of [key, id(78, 64), id(79, 64)]) assert.equal((await a.ask({ t: "chunkPut", id: k, epoch: 1, sealed: body(k) }) as { reason: string }).reason, "ok");
	assert.equal((await a.ask(p)).t, "ok");
	const snap = { t: "snapshotPut" as const, id: id(23), epoch: 1, refs: [{ item: p.item, rev: 1 }], names: body("sealed manifest"), chunks: [id(78, 64)] };
	assert.equal((await a.ask({ ...snap, refs: [{ item: p.item, rev: 2 }] }) as { reason: string }).reason, "version");
	assert.equal((await a.ask(snap) as { reason: string }).reason, "ok");
	assert.equal((await a.ask(put(2, 1))).t, "ok");
	await v.control({ clock: Date.UTC(2026, 0, 10), maintenance: true });
	assert.equal((await a.ask({ t: "chunkGet", id: key })).t, "chunk");
	assert.equal((await a.ask({ t: "chunkGet", id: id(78, 64) })).t, "chunk");
	assert.equal((await a.ask({ t: "chunkGet", id: id(79, 64) })).t, "chunkMissing");
	const manifest = await a.ask({ t: "snapshots" });
	assert.ok(manifest.t === "snapshot");
	assert.deepEqual(manifest.refs, snap.refs);
	assert.equal((await a.next()).t, "snapshotsDone");
	const h = await a.ask({ t: "version", item: p.item, rev: 1, n: 0 });
	assert.ok(h.t === "version");
	assert.deepEqual(h.value.head, p.head);
	await a.ask({ t: "snapshotDelete", id: snap.id });
	await a.ask(put(3, 2)); // adds a history version and prunes the released pin
	assert.equal((await a.ask({ t: "version", item: p.item, rev: 1, n: 0 })).t, "missingVersion");
	assert.equal((await v.control({ clock:Date.UTC(2026,0,11), maintenance: true })).alarm, null);
	assert.equal((await a.ask({ t: "chunkGet", id: key })).t, "chunkMissing");
});
test("unresolved clashes survive the clock; only accepted release starts retention", { timeout: 15000 }, async t => {
	const v = vault(t), a = await v.connect(), p = put(1, 0, { keep: [{ head: body("clash"), chunks: [] }] });
	await a.ask(p);
	const ref = { rev: 1, n: 1 }, get = { t: "version" as const, item: p.item, ...ref };
	await v.control({ clock: Date.UTC(2026, 2, 1) });
	assert.equal((await a.ask(put(2, 0, { release: [ref] }))).t, "refused");
	await a.ask(put(3, 1));
	assert.equal((await a.ask(get)).t, "version");
	await a.ask(put(4, 2, { release: [ref] }));
	await v.control({ clock: Date.UTC(2026, 2, 9), recovery: true });
	await a.ask(put(5, 3));
	assert.equal((await a.ask(get)).t, "version");
	await v.control({ clock: Date.UTC(2026, 3, 2) });
	await a.ask(put(6, 4));
	assert.equal((await a.ask(get)).t, "missingVersion");
});
test("old client receives 4005; invalidated sessions cannot read or relay", { timeout: 15000 }, async t => {
	const v = vault(t), old = await v.connect(false);
	old.hello();
	assert.equal(await old.closed, 4005);
	const a = await v.connect();
	await v.control({ epoch: 2 });
	a.send({ t: "since", seq: 0 });
	assert.equal(await a.closed, 4003);
});
test("binary framing rejects truncation, trailing data, and unknown kinds", () => {
	const packet = encodeItemClient(put(1));
	assert.deepEqual(decodeItemClient(packet), put(1));
	for (const b of [packet.slice(0, -1), new Uint8Array([...packet, 0]), Uint8Array.of(255)]) assert.throws(() => decodeItemClient(b));
});
test("history keeps the displaced text of a long-quiet note; delete retains it for 30 days", { timeout: 15000 }, async t => {
	const v = vault(t), a = await v.connect(), day = 86_400_000, start = Date.UTC(2026, 0, 1);
	await a.ask(put(1));
	await v.control({ clock: start + 365 * day });
	await a.ask(put(2, 1));
	const get = (rev: number) => a.ask({ t: "version", item: id(1), rev, n: 0 });
	assert.equal((await get(1)).t, "version");
	await a.ask(put(3, 2, { deleted: true, head: body("sealed deletion") }));
	await a.ask(put(4, 3, { path: id(7, 64) }));
	await v.control({ clock: start + 394 * day });
	await a.ask(put(5, 4));
	assert.equal((await get(1)).t, "missingVersion");
	assert.equal((await get(2)).t, "version");
	await v.control({ clock: start + 395 * day });
	await a.ask(put(6, 5));
	assert.equal((await get(2)).t, "missingVersion");
});
test("old chunk upload is renewed; recovery disables unreferenced chunk cleanup", { timeout: 15000 }, async t => {
	const v = vault(t), a = await v.connect(), start = Date.UTC(2026, 0, 1), day = 86_400_000;
	const f = { t: "chunkPut", id: id(1, 64), epoch: 1, sealed: body("same sealed chunk") } as const;
	await a.ask(f);
	await v.control({ clock: start + day });
	await a.ask(f);
	await v.control({ clock: start + 2 * day + 1, maintenance: true });
	assert.equal((await a.ask({ t: "chunkGet", id: f.id })).t, "chunk");
	await v.control({ clock: start + 4 * day, recovery: true, maintenance: true });
	assert.equal((await a.ask({ t: "chunkGet", id: f.id })).t, "chunk");
	await v.control({ clock:start + 5*day, recovery: false, maintenance: true });
	assert.equal((await a.ask({ t: "chunkGet", id: f.id })).t, "chunkMissing");
});
test("a thousand-chunk put batches its size probes; a repeated id counts twice", { timeout: 60000 }, async t => {
	const v = vault(t), a = await v.connect();
	const ids = Array.from({ length: 1000 }, (_, i) => id(i + 1, 64));
	for (const k of ids) assert.equal((await a.ask({ t: "chunkPut", id: k, epoch: 1, sealed: body("x") }) as { reason: string }).reason, "ok");
	const chunks = [...ids.slice(0, 500), ids[0]!, ...ids.slice(500)];
	const p = put(1, 0, { chunks });
	assert.equal((await a.ask(p)).t, "ok");
	await a.ask(put(2, 1, { hold: true }));
	const held = await a.ask({ t: "versions", item: p.item });
	assert.ok(held.t === "versionInfo" && held.reason === "hold");
	assert.equal(held.size, chunks.length + p.head.length);
	assert.deepEqual(await a.next(), { t: "versionsDone", item: p.item });
	assert.equal((await a.ask(put(3, 2, { chunks: [ids[0]!, "ff".repeat(32), ids[1]!] })) as { reason: string }).reason, "chunk");
});
test("the 50-version cap excludes unresolved copies; the byte cap counts chunk bodies", { timeout: 25000 }, async t => {
	const v = vault(t), a = await v.connect(), start = Date.UTC(2026, 0, 1);
	await a.ask(put(1, 0, { keep: [{ head: body("hold"), chunks: [] }] }));
	for (let rev = 1; rev <= 51; rev++) {
		await v.control({ clock: start + rev * 600000 });
		await a.ask(put(rev + 1, rev));
	}
	async function list(item: string) {
		a.send({ t: "versions", item });
		let count = 0;
		for (; ;) {
			const f = await a.next();
			if (f.t === "versionsDone") return count;
			assert.equal(f.t, "versionInfo");
			count++;
		}
	}
	assert.equal(await list(id(1)), 51);
	assert.equal((await a.ask({ t: "version", item: id(1), rev: 1, n: 0 })).t, "missingVersion");
	assert.equal((await a.ask({ t: "version", item: id(1), rev: 1, n: 1 })).t, "version");
	const chunk = id(40, 64), item = id(200), path = id(200, 64);
	await a.ask({ t: "chunkPut", id: chunk, sealed: new Uint8Array(1_000_000), epoch: 1 });
	assert.equal((await a.ask(put(60, 0, { item, path, chunks: Array(101).fill(chunk) })) as { reason: string }).reason, "size");
	for (let i = 0; i < 3; i++) {
		await v.control({ clock: start + (52 + i) * 600000 });
		assert.equal((await a.ask(put(61 + i, i, { item, path, chunks: Array(13).fill(chunk) }))).t, "ok");
	}
	assert.equal(await list(item), 1);
});
test("a cursor-carrying versions request pages under the row budget; a plain request streams everything in one turn", { timeout: 20000 }, async t => {
	const v = vault(t), a = await v.connect(), p = put(1, 0);
	assert.equal((await a.ask(p)).t, "ok");
	// One put keeping a page plus one copies makes that many never-pruned clash rows.
	const copies = Array.from({ length: PAGE_ROWS + 1 }, () => ({ head: body("kept"), chunks: [] }));
	assert.equal((await a.ask(put(2, 1, { keep: copies }))).t, "ok");
	// The old wire: no cursor, one synchronous turn, no versionsMore — old plugins are unaffected.
	a.send({ t: "versions", item: p.item });
	let plain = 0;
	for (;;) {
		const f = await a.next();
		if (f.t === "versionsDone") break;
		assert.equal(f.t, "versionInfo");
		plain++;
	}
	assert.equal(plain, PAGE_ROWS + 1);
	// The paged wire: a page of rows, then versionsMore carrying the last row sent as the cursor.
	// The listing runs newest first, so a fresh page starts above the newest row.
	a.raw(encodeVersionsPage({ item: p.item, rev: Number.MAX_SAFE_INTEGER, n: Number.MAX_SAFE_INTEGER }));
	let rows = 0;
	for (;;) {
		const f = await a.next();
		if (f.t === "versionsDone") break;
		if (f.t === "versionInfo") { rows++; continue; }
		assert.equal(f.t, "versionsMore");
		assert.equal(rows, PAGE_ROWS);
		assert.deepEqual(f, { t: "versionsMore", item: p.item, rev: 2, n: 2 });
		a.raw(encodeVersionsPage({ item: f.item, rev: f.rev, n: f.n }));
	}
	assert.equal(rows, PAGE_ROWS + 1);
});
test("an admitted peer's encrypted head carries the outcome of a delayed put past a later edit", { timeout: 15000 }, async t => {
	const v = vault(t), a = await v.connect(), key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
	const iv = new Uint8Array(12);
	async function seal(op: number, text: string, last: Record<string, string>) {
		const nonce = iv.slice();
		new DataView(nonce.buffer).setUint32(8, op);
		const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: body(id(op)) }, key, body(JSON.stringify({ text, last })));
		return new Uint8Array(data);
	}
	const blocker = put(11, 0, { item: id(9), path: id(5, 64) });
	await a.ask(blocker);
	const frozen = put(12, 0, { path: blocker.path, head: await seal(12, "x", { A: id(12) }) });
	assert.equal((await a.ask(frozen) as { reason: string }).reason, "path");
	await a.ask({ ...blocker, op: id(13), expect: 1, path: id(6, 64) });
	await a.ask(frozen); // Simulate A losing this reply and recovering from the later head.
	const b = await v.connect();
	await b.ask(put(14, 1, { path: frozen.path, head: await seal(14, "", { A: id(12), B: id(14) }) }));
	const latest = await a.next();
	assert.ok(latest.t === "item");
	const nonce = iv.slice();
	new DataView(nonce.buffer).setUint32(8, 14);
	const opened = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: body(latest.op) }, key, latest.head)));
	assert.equal(opened.last.A, frozen.op);
	assert.equal(opened.text, "");
});
test("closing sockets leaves snapshots and chunks alone until a put", { timeout: 20000 }, async t => {
	const v = vault(t), a = await v.connect(), b = await v.connect(), day = 86_400_000, start = Date.UTC(2026, 0, 1);
	const key = id(99, 64);
	await a.ask({ t: "chunkPut", id: key, epoch: 1, sealed: body("orphan") });
	for (let d = 0; d < 40; d++) {
		await v.control({ clock: start + d * day });
		const answer = await a.ask({ t: "snapshotPut", id: id(d + 1), epoch: 1, refs: [], names: body("names"), chunks: [] });
		assert.ok(answer.t === "snapshotAnswer" && answer.reason === "ok");
	}
	a.close();
	await a.closed;
	assert.equal((await b.ask({ t: "chunkGet", id: key })).t, "chunk");
	b.close();
	await b.closed;
	const reader = await v.connect();
	assert.equal((await reader.ask({ t: "chunkGet", id: key })).t, "chunk");
	await reader.ask(put(1));
	assert.equal((await reader.ask({ t: "chunkGet", id: key })).t, "chunkMissing");
	reader.send({ t: "snapshots" });
	const dates: number[] = [];
	for (; ;) {
		const f = await reader.next();
		if (f.t === "snapshotsDone") break;
		assert.ok(f.t === "snapshot");
		dates.push((f.at - start) / day);
	}
	assert.deepEqual(dates.slice(0, 7), [39, 38, 37, 36, 35, 34, 33]);
	assert.ok(dates.length <= 11 && dates.length > 7);
	assert.ok(dates.every(d => d > 9));
});
test("workerd charges two rows for typing, three for rename, and one extra for a pin", { timeout: 15000 }, async t => {
	const v = vault(t), a = await v.connect(), cost = async (f: ItemClientFrame) => {
		const before = (await v.control({})).written;
		const answer = await a.ask(f), after = await v.control({});
		return answer.t==="ok" ? after.ownWrites : after.written-before;
	};
	assert.equal(await cost(put(1)), 3);
	assert.equal(await cost(put(2, 1)), 2);
	const path = id(60, 64);
	assert.equal(await cost(put(3, 2, { path })), 3);
	assert.equal(await cost(put(4, 0, { item: id(33), path })), 0);
	assert.equal(await cost({ t: "snapshotPut", id: id(5), epoch: 1, refs: [{ item: id(1), rev: 3 }], names: body("names"), chunks: [] }), 2);
	assert.equal(await cost(put(6, 3, { path })), 3);
	const keep = [{head:body("theirs"),chunks:[]},{head:body("mine"),chunks:[]}];
	assert.equal(await cost(put(7, 4, {path, keep})), 6);
	assert.equal(await cost(put(8, 5, {path, hold:true, release:[{rev:5,n:1},{rev:5,n:2}]})), 5);
	assert.equal(await cost(put(9, 6, {path, hold:true})), 3);
});

test("quiet history and recently deleted text expire on the next ordinary save", async t => {
	const v = vault(t), a = await v.connect();
	const other = {item: id(9), path: id(9, 64)};
	await a.ask(put(1));
	await a.ask(put(2, 0, other));
	await v.control({clock: Date.UTC(2026, 0, 2)});
	await a.ask(put(3, 1));
	await a.ask(put(4, 1, {...other, deleted: true}));
	await v.control({clock: Date.UTC(2026, 1, 2)});
	a.close();
	await a.closed;
	const b = await v.connect();
	assert.equal((await v.control({})).storedVersions,2);
	for (const item of [id(1), other.item])
		assert.equal((await b.ask({t:"version", item, rev:1, n:0})).t,"missingVersion");
	assert.equal((await b.ask(put(5,0,{item:id(5),path:id(5,64)}))).t,"ok");
	assert.equal((await v.control({})).storedVersions,0);
	for (const item of [id(1), other.item])
		assert.equal((await b.ask({t: "version", item, rev: 1, n: 0})).t, "missingVersion");
});

test("a frozen put can release an already pruned clash", async t => {
	const v = vault(t), a = await v.connect(), release = [{rev: 1, n: 1}];
	await a.ask(put(1, 0, {keep: [{head: body("clash"), chunks: []}]}));
	await a.ask(put(2, 1, {release}));
	await v.control({clock: Date.UTC(2026, 1, 2)});
	await a.ask(put(3, 2));
	assert.equal((await a.ask({t: "version", item: id(1), ...release[0]!})).t, "missingVersion");
	assert.deepEqual(await a.ask(put(4, 3, {release})), {t: "ok", op: id(4), rev: 4});
});

test("a resealed upload renews the chunk and preserves the first ciphertext", async t => {
	const v = vault(t), a = await v.connect(), key = id(1, 64);
	const f = {t: "chunkPut", epoch: 1, id: key, sealed: body("original")} as const;
	await a.ask(f);
	await v.control({clock: Date.UTC(2026, 0, 3)});
	assert.deepEqual(await a.ask({...f, sealed: body("resealed")}), {t: "chunkAnswer", id: key, reason: "ok"});
	await v.control({clock: Date.UTC(2026, 0, 4), maintenance: true});
	assert.deepEqual(await a.ask({t: "chunkGet", id: key}), {t: "chunk", id: key, sealed: f.sealed});
});

test("hold preserves each displaced head in the same window, including Resolve", async t => {
	const v = vault(t), a = await v.connect(), reader = await v.connect();
	const first = put(1, 0, {keep: [{head: body("disputed"), chunks: []}]});
	const restore = put(2, 1, {hold: true});
	const resolve = put(3, 2, {hold: true, release: [{rev: 1, n: 1}]});
	for (const p of [first, restore, resolve]) {
		assert.equal((await a.ask(p)).t, "ok");
		assert.equal((await reader.next()).t, "item");
	}
	for (const [rev, p] of [[1, first], [2, restore]] as const) {
		const copy = await reader.ask({t: "version", item: p.item, rev, n: 0});
		assert.equal(copy.t, "version");
		if (copy.t === "version") assert.deepEqual(copy.value.head, p.head);
	}
	await v.control({clock: Date.UTC(2026, 0, 9), maintenance: true});
	for (const rev of [1, 2])
		assert.equal((await reader.ask({t: "version", item: first.item, rev, n: 0})).t, "missingVersion");
});

test("held revisions still count toward the history limits", async t => {
	const v = vault(t), a = await v.connect();
	await a.ask(put(1));
	for (let rev=1; rev<=51; rev++) assert.equal((await a.ask(put(rev+1, rev, {hold:true}))).t, "ok");
	const get = (rev:number) => a.ask({t:"version",item:id(1),rev,n:0});
	assert.equal((await get(1)).t,"missingVersion");
	assert.equal((await get(2)).t,"version");
	assert.equal((await get(51)).t,"version");
});

test("both resolved copies, the held head and the automatic sample survive their shared window", async t => {
	const v = vault(t), a = await v.connect(), start = Date.UTC(2026, 0, 1);
	const copies = ["theirs", "mine"].map(text => ({head: body(text), chunks: []}));
	await a.ask(put(1, 0, {keep: copies}));
	await a.ask(put(2, 1, {release: [{rev:1,n:1},{rev:1,n:2}], hold:true}));
	await v.control({clock:start+720000});
	await a.ask(put(3, 2));
	for (const [rev, n, bytes] of [[1,1,copies[0]!.head],[1,2,copies[1]!.head],[1,0,put(1).head],[2,0,put(2).head]] as const) {
		const f = await a.ask({t:"version",item:id(1),rev,n});
		assert.ok(f.t === "version", rev + "#" + n);
		assert.deepEqual(f.value.head, bytes);
	}
});

test("a later head skips all 30 snapshot lists, and a rollover still protects earlier pins", async t => {
	const v = vault(t), a = await v.connect(), start = Date.UTC(2026, 0, 1), day = 86400000;
	await a.ask(put(1));
	for (let i=0; i<30; i++) {
		await v.control({clock:start+i*day});
		assert.equal((await a.ask({t:"snapshotPut",id:id(i+1),epoch:1,refs:[{item:id(1),rev:1}],names:body("names"),chunks:[]}) as {reason:string}).reason,"ok");
	}
	await a.ask(put(2,1));
	const before = await v.control({});
	await a.ask(put(3,2));
	const after = await v.control({});
	assert.ok(after.pinReads-before.pinReads <= 1, "an index seek returns no snapshot lists");
	assert.equal(after.read-before.read-1,4, "four save reads, excluding the fixture cursor lookup");
	await v.control({clock:start+40*day});
	await a.ask(put(4,3));
	assert.equal((await a.ask({t:"version",item:id(1),rev:1,n:0})).t,"version");
});

test("chunk sweep commits progress across refusal and removes at most MAX_MARK per day", async t => {
	const v = vault(t), n = 2*MAX_MARK+1;
	assert.equal((await v.control({chunkBacklog:n, maintenance:true})).chunks,n-2);
	assert.equal((await v.control({maintenance:true})).chunks,n-2);
	assert.equal((await v.control({chunkBacklog:"unblock",clock:Date.UTC(2026,0,2),maintenance:true})).chunks,n-2-MAX_MARK);
	assert.equal((await v.control({clock:Date.UTC(2026,0,3),maintenance:true})).chunks,0);
});

test("copy first preserves a displaced version larger than the whole history byte allowance", async t => {
	const v = vault(t), a = await v.connect(), chunk = id(2,64);
	await a.ask({t:"chunkPut",id:chunk,sealed:new Uint8Array(1_000_000),epoch:1});
	await a.ask(put(1,0,{chunks:Array(26).fill(chunk)}));
	assert.equal((await a.ask(put(2,1,{hold:true}))).t,"ok");
	const get = (rev:number) => a.ask({t:"version",item:id(1),rev,n:0});
	assert.equal((await get(1)).t,"version");
	await a.ask(put(3,2,{chunks:Array(26).fill(chunk)}));
	await a.ask(put(4,3,{hold:true}));
	assert.equal((await get(1)).t,"missingVersion");
	assert.equal((await get(3)).t,"version");
	// A pin on the newest held revision does not transfer the exemption to the next one.
	await a.ask(put(5,4,{chunks:Array(26).fill(chunk)}));
	await a.ask({t:"snapshotPut",id:id(6),epoch:1,refs:[{item:id(1),rev:5}],names:body("names"),chunks:[]});
	await a.ask(put(6,5,{hold:true}));
	assert.equal((await get(3)).t,"missingVersion");
	assert.equal((await get(5)).t,"version");
});

test("an oversized clash frame or chunk list is refused as size and the original put can be repacked", async t => {
	const v = vault(t), a = await v.connect();
	const head = new Uint8Array(Math.ceil(MAX_ENVELOPE/3));
	await a.ask(put(1,0,{head}));
	const p = put(2,1,{head,keep:[{head,chunks:[]},{head,chunks:[]}]});
	const size = async (f:Put) => {
		const answer = await a.ask(f);
		assert.ok(answer.t === "refused" && answer.reason === "size");
	};
	await size(p);
	await size({...p,head:body("descriptor"),keep:[],chunks:Array(MAX_MARK+1).fill(id(1,64))});
	assert.equal((await a.ask(put(2,1))).t,"ok");
});

test("a single large inline head is accepted or explicitly asks for chunking", async t => {
	const v=vault(t), a=await v.connect(), p=put(1);
	const head = new Uint8Array(MAX_ENVELOPE-encodeItemClient(p).length);
	const result = await a.ask({...p,head});
	assert.ok(result.t === "ok" || (result.t === "refused" && result.reason === "size"),
		result.t === "refused" ? result.reason : result.t);
});

test("an incomplete snapshot coordinate cannot silently encode a one-part publication", () => {
	assert.throws(() => encodeItemClient({t:"snapshotPut",id:id(1),epoch:1,names:body("sealed"),chunks:[],refs:[],count:2}), RangeError);
	assert.throws(() => encodeItemClient({t:"snapshots",id:id(1)}), RangeError);
});

test("split snapshot pins from its first part and publishes all parts together", async t => {
	const v = vault(t), a = await v.connect();
	const second = { item:id(2), path:id(2,64) };
	await a.ask(put(1));
	await a.ask(put(2,0,second));
	const snap = {t:"snapshotPut" as const, id:id(99), epoch:1, names:body("sealed manifest"), chunks:[], refs:[{item:id(1),rev:1}], part:0, count:2};
	const answer = (f: ItemClientFrame) => a.ask(f).then(r => "reason" in r ? r.reason : r.t);
	assert.equal(await answer(snap),"ok");
	assert.equal(await answer({t:"snapshots"}),"snapshotsDone");
	assert.equal(await answer(snap),"ok");
	await a.ask(put(3,1,second)); // still unnamed at this point
	assert.equal(await answer({t:"version",item:second.item,rev:1,n:0}),"version");
	const last = {...snap,part:1,names:new Uint8Array(),refs:[{item:second.item,rev:1}]};
	assert.equal(await answer({...last,refs:snap.refs}),"duplicate");
	assert.equal(await answer({...last,refs:[{item:second.item,rev:2}]}),"version");
	await v.control({failPublication:true});
	assert.equal(await answer(last),"temporary");
	assert.equal(await answer({t:"snapshots",id:snap.id,part:1}),"snapshotsDone");
	await v.control({failPublication:false});
	assert.equal(await answer(last),"ok");
	assert.equal(await answer(last),"ok");
	const first = await a.ask({t:"snapshots"});
	assert.ok(first.t==="snapshot"); assert.equal(first.count,2); assert.deepEqual(first.refs,snap.refs);
	assert.equal((await a.next()).t,"snapshotsDone");
	const page = await a.ask({t:"snapshots",id:snap.id,part:1});
	assert.ok(page.t==="snapshot"); assert.equal(page.part,1); assert.deepEqual(page.refs,last.refs);
	assert.equal((await a.next()).t,"snapshotsDone");
	assert.equal(await answer({t:"snapshotDelete",id:snap.id}),"ok");
	assert.equal(await answer({t:"snapshots",id:snap.id,part:1}),"snapshotsDone");
	assert.equal(await answer(last),"part");
	// All old parts disappear with the root, so the ID is available immediately.
	assert.equal(await answer(snap),"ok");
});

test("an uploader can finish a split snapshot after the last socket closes", async t => {
	const v=vault(t), a=await v.connect();
	await a.ask(put(1)); await a.ask(put(2,0,{item:id(2),path:id(2,64)}));
	const partial={t:"snapshotPut" as const,id:id(10),epoch:1,names:body("names"),chunks:[],refs:[{item:id(1),rev:1}],part:0,count:2};
	assert.equal((await a.ask(partial) as {reason:string}).reason,"ok");
	a.close(); await a.closed;
	const b=await v.connect();
	assert.equal((await b.ask({t:"snapshots"})).t,"snapshotsDone");
	assert.equal((await b.ask({...partial,part:1,names:new Uint8Array(),refs:[{item:id(2),rev:1}]}) as {reason:string}).reason,"ok");
});

test("a packed pointer list larger than a whole frame publishes and reads one page at a time", {timeout:60000}, async t => {
	const v = vault(t), a = await v.connect(), length = Math.floor(MAX_ENVELOPE/24)+1;
	await v.control({seedHeads:length});
	const snap = {t:"snapshotPut" as const,id:id(91),epoch:1,names:body("sealed names"),chunks:[]};
	function* sorted() { for (let i=1;i<=length;i++) yield {item:id(i),rev:1}; }
	const pages = snapshotPages(snap,sorted(),length);
	let count=0;
	for (const page of pages) {
		assert.ok(encodeItemClient(page).length < MAX_ENVELOPE);
		const f = await a.ask(page);
		assert.ok(f.t==="snapshotAnswer" && f.reason==="ok",JSON.stringify(f));
		count++;
	}
	let read=0;
	for (let part=0;part<count;part++) {
		const r=await a.ask(part ? {t:"snapshots",id:snap.id,part} : {t:"snapshots"});
		assert.ok(r.t==="snapshot");
		assert.equal(r.part,part); assert.equal(r.count,count);
		for (const p of r.refs) assert.deepEqual(p,{item:id(++read),rev:1});
		assert.equal((await a.next()).t,"snapshotsDone");
	}
	assert.equal(read,length);
});

test("starting a snapshot replaces all unfinished parts atomically on the same day", async t => {
	const v=vault(t), a=await v.connect();
	for (let i=1;i<=3;i++) await a.ask(put(i,0,{item:id(i),path:id(i,64)}));
	const page = (part:number) => ({t:"snapshotPut" as const,id:id(9),epoch:1,count:3,part,
		refs:[{item:id(part+1),rev:1}],names:part?new Uint8Array():body("manifest"),chunks:[]});
	const reason = async (f:ItemClientFrame) => (await a.ask(f) as {reason:string}).reason;
	assert.equal(await reason(page(0)),"ok"); assert.equal(await reason(page(1)),"ok");
	const next={...page(0),id:id(10)};
	assert.equal(await reason({...next,refs:[{item:id(1),rev:9}]}),"version");
	assert.equal(await reason(page(1)),"ok");
	assert.equal(await reason(next),"ok");
	assert.equal(await reason(page(1)),"part"); assert.equal(await reason(page(2)),"part");
});

test("an always-connected writer sweeps once daily for 30 days after its two-row save",async t=>{
	const v=vault(t), a=await v.connect(), day=86400000, start=Date.UTC(2026,0,1,0,5);
	await v.control({clock:start});
	let rev=0;
	const save=async()=>assert.equal((await a.ask(put(rev+1,rev++))).t,"ok");
	await save();
	const quiet={item:id(2),path:id(2,64)};
	await a.ask(put(1,0,quiet)); await a.ask(put(2,1,{...quiet,hold:true}));
	await a.ask({t:"chunkPut",id:id(1,64),epoch:1,sealed:body("unused")});
	let reads=0,writes=0;
	const daily:number[][]=[];
	for(let d=1;d<=30;d++) {
		await v.control({clock:start+d*day-1});
		await a.ask({t:"snapshotPut",id:id(d),epoch:1,refs:[{item:id(1),rev}],names:body("names"),chunks:[]});
		await save();
		assert.deepEqual((await v.control({})).sweepRows,[0,0]);
		await v.control({clock:start+d*day});
		await save();
		const stats=await v.control({});
		assert.equal(stats.ownWrites,2);
		assert.ok(stats.sweepRows[1]>0);
		reads+=stats.sweepRows[0]; writes+=stats.sweepRows[1];
		daily.push(stats.sweepRows);
	}
	assert.equal((await a.ask({t:"version",item:quiet.item,rev:1,n:0})).t,"missingVersion");
	assert.equal((await a.ask({t:"chunkGet",id:id(1,64)})).t,"chunkMissing");
	assert.ok((await v.control({})).snapshots < 30);
	t.diagnostic(JSON.stringify({reads,writes,daily}));
});

test("unfinished snapshot protects its cut while later history still expires", async t=>{
	const v=vault(t), a=await v.connect(), base=Date.UTC(2026,0,1), day=86400000;
	await a.ask(put(1));
	await a.ask({t:"snapshotPut",id:id(9),part:0,count:2,epoch:1,refs:[{item:id(1),rev:1}],names:body("names"),chunks:[]});
	for(let d=1;d<=10;d++) {
		await v.control({clock:base+d*day});
		assert.equal((await a.ask(put(d+1,d))).t,"ok");
	}
	assert.equal((await a.ask({t:"version",item:id(1),rev:1,n:0})).t,"version");
	assert.equal((await a.ask({t:"version",item:id(1),rev:2,n:0})).t,"missingVersion");
});

test("one daily page resumes inside a single item's unresolved copies",async t=>{
	const v=vault(t), a=await v.connect();
	await a.ask(put(9,0,{item:id(9),path:id(9,64)}));
	await a.ask(put(1,0,{keep:Array.from({length:MAX_MARK},()=>({head:body("c"),chunks:[]}))}));
	// A separate accepting revision places expired text after the first full page.
	await a.ask(put(2,1)); await a.ask(put(3,2,{hold:true}));
	const get=()=>a.ask({t:"version",item:id(1),rev:2,n:0});
	const save=(i:number)=>a.ask(put(i,0,{item:id(i),path:id(i,64)}));
	await v.control({clock:Date.UTC(2026,0,10)});
	await save(10); assert.equal((await get()).t,"missingVersion");
	assert.equal((await v.control({})).storedVersions,MAX_MARK+1);
	await v.control({clock:Date.UTC(2026,0,11)});
	await save(11); assert.equal((await v.control({})).storedVersions,MAX_MARK);
	assert.equal((await a.ask({t:"version",item:id(1),rev:1,n:MAX_MARK})).t,"version");
});

test("released snapshot pins expire by age or at the next version-adding save over the count limit",async t=>{
	const v=vault(t), a=await v.connect();
	const snap={t:"snapshotPut" as const,id:id(9),epoch:1,names:body("names"),refs:[{item:id(1),rev:1}],chunks:[]};
	const get=()=>a.ask({t:"version",item:id(1),rev:1,n:0});
	await a.ask(put(1)); await a.ask(snap);
	let rev=1; const hold=()=>a.ask(put(rev+1,rev++,{hold:true}));
	for(let i=0;i<=HISTORY_COUNT;i++) await hold();
	assert.equal((await get()).t,"version");
	await a.ask({t:"snapshotDelete",id:snap.id});
	await v.control({clock:Date.UTC(2026,0,2)});
	await a.ask(put(99,0,{item:id(99),path:id(99,64)}));
	assert.equal((await get()).t,"version","daily expiry ignores the count while still in age");
	await hold(); assert.equal((await get()).t,"missingVersion");

	const pin={...snap,id:id(10),refs:[{item:id(1),rev}]};
	await a.ask(pin); await hold();
	const pinned=()=>a.ask({t:"version",...pin.refs[0]!,n:0});
	await v.control({clock:Date.UTC(2026,0,10)}); await a.ask(put(100,1,{item:id(99),path:id(99,64)}));
	assert.equal((await pinned()).t,"version");
	await a.ask({t:"snapshotDelete",id:pin.id});
	await v.control({clock:Date.UTC(2026,0,11)}); await a.ask(put(101,2,{item:id(99),path:id(99,64)}));
	assert.equal((await pinned()).t,"missingVersion");
});

test("daily expiry keeps held text for its term, unresolved copies, snapshot pins and live chunks",async t=>{
	const v=vault(t), a=await v.connect(), b=await v.connect();
	const chunk=(i:number)=>id(i,64);
	for(const i of [1,2,3,4]) await a.ask({t:"chunkPut",epoch:1,id:chunk(i),sealed:body("sealed")});
	await v.control({rotationChunks:[chunk(1),chunk(2)]});
	const save=(i:number,rev:number,extra:Partial<Put>={})=>a.ask(put(rev+1,rev,{item:id(i),path:id(i,64),...extra}));
	for(let i=1;i<=6;i++) assert.equal((await save(i,0)).t,"ok");
	await save(2,1,{keep:[{head:body("first"),chunks:[]},{head:body("second"),chunks:[]}]});
	await save(3,1,{hold:true}); await save(3,2,{hold:true});
	await save(4,1,{chunks:[chunk(4)]}); await save(6,1,{deleted:true});
	await a.ask({t:"snapshotPut",id:id(9),epoch:1,names:body("names"),refs:[{item:id(1),rev:1}],chunks:[]});
	await save(1,1);
	const get=async(i:number,rev:number,n=0)=>(await a.ask({t:"version",item:id(i),rev,n})).t;
	for(const days of [3,9]) {
		await v.control({clock:Date.UTC(2026,0,1+days)});
		await save(7,days===3?0:1);
		for(const rev of [1,2]) assert.equal(await get(3,rev),days===3?"version":"missingVersion");
		for(const slot of [1,2]) assert.equal(await get(2,2,slot),"version");
		for(const i of [1,6]) assert.equal(await get(i,1),"version");
		for(const i of [1,2,3,4]) assert.equal((await a.ask({t:"chunkGet",id:chunk(i)})).t,i===3?"chunkMissing":"chunk");
	}
	let heard=await b.next();
	while(heard.t==="item" && (heard.item!==id(7) || heard.rev!==2)) heard=await b.next();
	assert.ok(heard.t==="item" && heard.item===id(7) && heard.rev===2);
});

test("a daily page reads each overlapping snapshot part once for all its expired versions",async t=>{
	const v=vault(t), a=await v.connect();
	const ids=Array.from({length:32},(_,i)=>i+1);
	await v.control({seedHeads:ids.length});
	const snap={t:"snapshotPut" as const,id:id(77),count:2,epoch:1,chunks:[]};
	for(const part of [0,1]) {
		const refs=ids.slice(part*16,(part+1)*16).filter(i=>i%2).map(i=>({item:id(i),rev:1}));
		assert.equal((await a.ask({...snap,part,names:part?new Uint8Array():body("names"),refs}) as {reason:string}).reason,"ok");
	}
	for(const i of ids) assert.equal((await a.ask(put(i,1,{item:id(i),inc:id(i),path:id(i,64),hold:true}))).t,"ok");
	await v.control({clock:Date.UTC(2026,0,10)});
	const before=await v.control({});
	await a.ask(put(77,0,{item:id(77),path:id(77,64)}));
	const after=await v.control({});
	assert.equal(after.pinReads-before.pinReads,2);
	for(const i of ids) assert.equal((await a.ask({t:"version",item:id(i),rev:1,n:0})).t,i%2?"version":"missingVersion");
});

for (const request of ["versions", "version"] as const) {
	for (const recovery of [false, true]) {
		test(request + " applies expiry before cleanup, recovery " + recovery, async t => {
			const v = vault(t), a = await v.connect(), item = id(1), start = Date.UTC(2026,0,1), day = 86_400_000;
			await v.control({clock:start, recovery});
			const first = put(1,0,{keep:[{head:body("resolved"),chunks:[]},{head:body("unresolved"),chunks:[]}]});
			assert.equal((await a.ask(first)).t,"ok");
			const snapshot = {t:"snapshotPut" as const,id:id(9),epoch:1,refs:[{item,rev:1}],names:body("manifest"),chunks:[]};
			assert.equal((await a.ask(snapshot) as {reason:string}).reason,"ok");
			for (const edit of [put(2,1,{hold:true,release:[{rev:1,n:1}]}),put(3,2,{hold:true}),put(4,3,{deleted:true})])
				assert.equal((await a.ask(edit)).t,"ok");

			const all = ["1/0","1/1","1/2","2/0","3/0"];
			async function visible() {
				const found: string[] = [];
				if (request === "versions") {
					a.send({t:request,item});
					for (;;) {
						const answer = await a.next();
						if (answer.t === "versionsDone") break;
						assert.ok(answer.t === "versionInfo");
						found.push(answer.rev+"/"+answer.n);
					}
				} else {
					for (const key of all) {
						const [rev,n] = key.split("/").map(Number);
						const answer = await a.ask({t:request,item,rev:rev!,n:n!});
						if (answer.t === "version") found.push(key);
						else assert.equal(answer.t,"missingVersion");
					}
				}
				return found.sort();
			}
			await v.control({clock:start+7*day-1});
			assert.deepEqual(await visible(),all);
			await v.control({clock:start+7*day});
			assert.deepEqual(await visible(),recovery?all:["1/0","1/2","3/0"]);
			await v.control({clock:start+30*day-1});
			assert.deepEqual(await visible(),recovery?all:["1/0","1/2","3/0"]);
			await v.control({clock:start+30*day});
			assert.deepEqual(await visible(),["1/0","1/2"]);
			const manifest = await a.ask({t:"snapshots"});
			assert.ok(manifest.t === "snapshot");
			assert.equal((await a.next()).t,"snapshotsDone");
			const exact = await a.ask({t:"version",...manifest.refs[0]!,n:0});
			assert.ok(exact.t === "version");
			assert.deepEqual(exact.value.head,first.head);
			assert.equal((await a.ask({t:"version",item,rev:4,n:0})).t,"version");
			await a.ask({t:"snapshotDelete",id:snapshot.id});
			assert.deepEqual(await visible(),["1/2"]);
			const staging = {...snapshot,id:id(10),part:0,count:2,refs:[{item,rev:4}]};
			assert.equal((await a.ask(staging) as {reason:string}).reason,"ok");
			assert.deepEqual(await visible(),["1/2"],"a pending cut must not expose unnamed expired text");
			assert.equal((await v.control({})).storedVersions,all.length);
		});
	}
}
