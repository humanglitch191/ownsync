// Runs the Worker under `wrangler dev` with fresh local storage and drives it over WebSockets.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readdirSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SNAPSHOT_BUDGET, snapshotsToPrune } from "../src/snapshots.ts";
import { CLOSE, GENESIS_PART_BYTES, estimateGenesis, genesisWrites, packGenesis, unpackGenesis, type ClientFrame, type ServerFrame, decodeClient, decodeServer, encodeClient, encodeServer } from "../src/wire.ts";
import { type Stats, claim, ownerOverview, startDev, stats } from "./devServer.ts";

const dev = await startDev();
after(() => dev.stop());
const PORT = dev.port;

const vault = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, "0")).join("");
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const doc = (n: number) => new Uint8Array(16).fill(n);
const name = (n: number) => new Uint8Array(32).fill(n);
const token = () => crypto.getRandomValues(new Uint8Array(32));

// Set by the first test: a fresh owner code from the dashboard for each vault a test creates.
let OWNER: (() => Promise<Uint8Array>) | undefined;

async function connect(vaultHex: string, tok?: Uint8Array, owner?: Uint8Array) {
	owner ??= await OWNER?.();
	const ws = new WebSocket(`ws://localhost:${PORT}/vault/${vaultHex}`);
	ws.binaryType = "arraybuffer";
	const inbox: ServerFrame[] = [];
	let wake: (() => void) | undefined;
	ws.onmessage = (e) => { inbox.push(decodeServer(new Uint8Array(e.data as ArrayBuffer))); wake?.(); };
	const closed = new Promise<number>((r) => { ws.onclose = (e) => r(e.code); });
	await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
	const send = (f: ClientFrame) => ws.send(encodeClient(f));
	if (tok) send(owner ? { t: "hello", token: tok, owner } : { t: "hello", token: tok });
	const next = async (): Promise<ServerFrame> => {
		while (!inbox.length) await new Promise<void>((r) => { wake = r; });
		return inbox.shift()!;
	};
	// Everything the Worker has after `after`, across as many pages as it takes.
	const catchUp = async (after: number) => {
		const got: string[] = [];
		let pages = 1;
		send({ t: "subscribe", after });
		for (;;) {
			const f = await next();
			if (f.t === "entry") got.push(`${f.seq}:${f.doc[0]}:${f.snapshot ? "S" : "u"}:${text(f.envelope)}`);
			else if (f.t === "more") { pages++; send({ t: "subscribe", after: f.seq }); }
			else if (f.t === "synced") return { got, head: f.seq, pages };
		}
	};
	// Membership records up to the end marker, as "number:blob", and the sealed recovery key.
	const records = async () => {
		const got: string[] = [];
		for (;;) {
			const f = await next();
			if (f.t === "record") got.push(`${f.number}:${text(f.blob)}`);
			else if (f.t === "records") return { got, recovery: text(f.recovery) };
		}
	};
	return { ws, closed, send, next, catchUp, records };
}
const sealedKey = (c: string) => bytes(c.repeat(113));

test("only a current owner code creates a vault, each code once; then devices of a vault get codes for more", async () => {
	const home = `http://localhost:${PORT}/`;
	assert.equal(await (await connect(vault(), token(), token())).closed, CLOSE.notOwner); // no code works yet
	const hexToBytes = (h: string) => Uint8Array.from(h.match(/../g)!, (x) => parseInt(x, 16));
	// Two codes from the dashboard (two vaults set up at the same moment): both create vaults.
	const first = await claim(`http://localhost:${PORT}`), second = await claim(`http://localhost:${PORT}`);
	assert.ok(first !== second);
	const other = await connect(vault(), token(), hexToBytes(first));
	assert.deepEqual(await other.catchUp(0), { got: [], head: 0, pages: 1 });
	other.ws.close();
	const code = hexToBytes(second);

	const v = vault(), tok = token();
	for (const bad of [undefined, token(), code.slice(0, 31)]) assert.equal(await (await connect(v, tok, bad)).closed, CLOSE.notOwner);
	const created = await connect(v, tok, code);
	assert.deepEqual(await created.catchUp(0), { got: [], head: 0, pages: 1 });
	// Once a vault exists its token is what counts, with or without the owner code.
	const device = await connect(v, tok, undefined);
	await device.catchUp(0);
	assert.equal(await (await connect(v, token(), code)).closed, CLOSE.unauthorized);
	for (const x of [created, device]) x.ws.close();
	// Each code makes one vault; codes come only from the dashboard (a device of a vault can't make one).
	assert.equal(await (await connect(vault(), token(), code)).closed, CLOSE.notOwner);
	assert.equal((await fetch(`${home}vault/${v}/mint`, { method: "POST", body: tok })).status, 404);
	OWNER = async () => hexToBytes(await claim(`http://localhost:${PORT}`));
});

test("every frame survives encoding and decoding", () => {
	const row = { file: doc(1), version: name(2), pathkey: name(3), record: bytes("sealed"), deleted: 0, seq: 2 ** 32 + 1 };
	const client: ClientFrame[] = [
		{ t: "table" }, { t: "since", after: row.seq }, { t: "stageRow", row, expectedChunks: null }, { t: "genesis", base: row.seq, rows: 1 },
		{ t: "set", req: doc(1), file: row.file, base: null, version: row.version, expectedChunks: 1, pathkey: row.pathkey, record: row.record },
		{ t: "reseal", req: doc(4), file: row.file, base: row.seq, record: row.record },
		{ t: "del", req: doc(2), file: row.file, base: row.seq }, { t: "restore", req: doc(3), file: row.file, base: row.seq, expectedChunks: 0, pathkey: row.pathkey, record: row.record },
		{ t: "hello", token: token() }, { t: "hello", token: token(), owner: token() }, { t: "subscribe", after: 2 ** 40 + 7 }, { t: "publish", id: 4_000_000_000, doc: doc(3), envelope: bytes("x") },
		{ t: "snapshot", doc: doc(4), base: 99, envelope: bytes("yy") }, { t: "live", doc: doc(5), envelope: bytes("z") },
		{ t: "fetch", from: 3 }, { t: "append", number: 2, recovery: bytes("r"), blob: bytes("rec") },
		{ t: "rotate", number: 5, tokenHash: token(), recovery: new Uint8Array(0), blob: bytes("rot") },
		{ t: "put", name: name(6), envelope: bytes("c") }, { t: "get", name: name(7) }, { t: "status", id: Uint8Array.of(1, 2, 3, 4), conflicts: 3, version: "0.1.0-beta" },
		{ t: "vput", tag: name(8), name: name(9), envelope: bytes("v") }, { t: "mark", id: 3, flags: 9, tags: [name(10), name(11)] }, { t: "mark", id: 4, flags: 6, tags: [] },
	];
	assert.throws(() => encodeClient({ t: "del", req: doc(1).slice(1), file: doc(2), base: 1 }), RangeError);
	assert.throws(() => encodeClient({ t: "del", req: doc(1), file: name(2), base: 1 }), RangeError);
	for (const f of client) assert.deepEqual(decodeClient(encodeClient(f)), f);
	const server: ServerFrame[] = [
		{ t: "unidentifiedUpdate", at: Date.now() },
		{ t: "format", table: true }, { t: "row", row }, { t: "stagedPart", seq: 1 }, { t: "tableMore", seq: row.seq }, { t: "tableSynced", seq: row.seq },
		{ t: "ok", req: doc(1), seq: row.seq }, { t: "refused", req: doc(2), row, missing: false }, { t: "refused", req: doc(3), row: null, missing: true },
		{ t: "entry", seq: 2 ** 40 + 1, doc: doc(1), snapshot: true, envelope: bytes("e") }, { t: "more", seq: 5 }, { t: "synced", seq: 6 },
		{ t: "ack", id: 7, seq: 8 }, { t: "live", doc: doc(2), envelope: bytes("l") },
		{ t: "record", number: 4, blob: bytes("rec") }, { t: "records", recovery: bytes("sealed") },
		{ t: "stored", name: name(3) }, { t: "chunk", name: name(4), envelope: bytes("k") }, { t: "missing", name: name(5) },
		{ t: "marked", id: 9, tags: [name(6)] }, { t: "marked", id: 10, tags: [] },
	];
	for (const f of server) assert.deepEqual(decodeServer(encodeServer(f)), f);
	assert.throws(() => decodeClient(Uint8Array.of(3, 0, 0)), RangeError); // a publish cut short
	assert.throws(() => decodeClient(Uint8Array.of(99)), RangeError);
	assert.throws(() => decodeClient(encodeClient({ t: "status", id: Uint8Array.of(1, 2, 3, 4), conflicts: 0, version: "v".repeat(33) })), RangeError);
});

// Plan 023 Phase 1: on a vault that has not moved to the item engine, a legacy session is read+membership
// only (ruling Option A, 2026-12-03). These are every legacy frame the current plugin still sends — hello,
// fetch, append, rotate, and the import reader's table/since/subscribe/get — plus the device report.
// The sanctioned pre-table migration frames (migrationEstimate, stagePart, genesis) are exempted: they are
// not ordinary sync writes but the one-time path a 0.2.6 device's vault takes to become move-eligible.
// Every other frame in the legacy dispatch is a pre-engine write and closes with the update-needed close.
test("a legacy vault closes every pre-engine write frame with the update-needed close", async () => {
	const v = vault(), tok = token();
	const first = await connect(v, tok);
	await first.catchUp(0);
	first.ws.close();
	const reason = (a: Awaited<ReturnType<typeof connect>>) => new Promise<string>(resolve => a.ws.addEventListener("close", e => resolve((e as CloseEvent).reason), { once: true }));
	const closed = async (f: ClientFrame) => {
		const a = await connect(v, tok);
		const why = reason(a);
		a.send(f);
		assert.equal(await a.closed, CLOSE.updateNeeded, f.t);
		assert.equal(await why, "update needed", f.t);
	};
	await closed({ t: "publish", id: 1, doc: doc(1), envelope: bytes("entry") });
	await closed({ t: "snapshot", doc: doc(1), base: 0, envelope: bytes("snapshot") });
	await closed({ t: "live", doc: doc(1), envelope: bytes("typing") });
	await closed({ t: "put", name: name(1), envelope: bytes("chunk") });
	await closed({ t: "vput", tag: name(2), name: name(3), envelope: bytes("scoped chunk") });
	await closed({ t: "mark", id: 1, flags: 2, tags: [name(4)] });
	await closed({ t: "set", req: doc(1), file: doc(2), base: null, expectedChunks: null, version: null, pathkey: name(5), record: bytes("sealed") });
	await closed({ t: "del", req: doc(2), file: doc(2), base: 1 });
	await closed({ t: "restore", req: doc(3), file: doc(2), base: 1, expectedChunks: null, pathkey: name(5), record: bytes("sealed") });
	await closed({ t: "reseal", req: doc(4), file: doc(2), base: 1, record: bytes("sealed") });
	await closed({ t: "stageUpdate", index: 0, envelope: bytes("part") });
	await closed({ t: "finishUpdate", count: 1, doc: doc(1), base: 0, publish: 2 });
	await closed({ t: "enableMultipart" });
	await closed({ t: "stageRow", row: { file: doc(1), version: null, pathkey: name(2), seq: 1, deleted: null, record: bytes("sealed") }, expectedChunks: null });
	await closed({ t: "forget", req: doc(5) });
	// The kept set still serves a reading session on the same vault, before and after the refusals.
	const reader = await connect(v, tok);
	reader.send({ t: "fetch", from: 0 });
	assert.deepEqual(await reader.records(), { got: [], recovery: "" });
	reader.send({ t: "table" });
	assert.deepEqual(await reader.next(), { t: "format", table: false });
	assert.deepEqual((await reader.catchUp(0)).got, []);
	reader.send({ t: "get", name: name(1) });
	assert.deepEqual(await reader.next(), { t: "missing", name: name(1) });
	reader.ws.close();
});

// The exempted frames are the sanctioned one-time path (see the gate test above): a pre-table vault —
// what a 0.2.6 device's vault is — completes its attachment-table migration through them, and ordinary
// legacy sync writes stay refused before and after.
test("the migration frames are accepted on a legacy vault and complete a table migration", async () => {
	const v = vault(), tok = token();
	const a = await tablePeer(v, tok, false);
	const row = { file: doc(1), version: null, pathkey: name(1), seq: 1, deleted: null, record: bytes("sealed") };
	const frames = [{ t: "stageRow" as const, row, expectedChunks: null }];
	// The 0.2.6 client's own sequence, as server/test/fixtures/move-0.2.6/generate.ts recorded it:
	// estimate, staged parts, transactional genesis.
	a.send({ t: "migrationEstimate", writes: await estimateGenesis(frames) });
	assert.deepEqual(await a.next(), { t: "migrationBudget", allowed: true });
	for (const [i, part] of (await Array.fromAsync(packGenesis(frames))).entries()) {
		a.send({ t: "stagePart", part: i + 1, data: part! });
		assert.deepEqual(await a.next(), { t: "stagedPart", seq: i + 1 });
	}
	a.send({ t: "genesis", base: 0, rows: 1 });
	assert.deepEqual(await a.next(), { t: "format", table: true });
	// The vault is migrated: a fresh session is told so, and the kept `since` reader serves the table.
	const b = await tablePeer(v, tok, true);
	b.send({ t: "since", after: 0 });
	assert.deepEqual(await b.next(), { t: "row", row });
	assert.deepEqual(await b.next(), { t: "tableSynced", seq: 1 });
	// Ordinary legacy sync stays refused (ruling Option A), before and after the migration.
	const writer = await connect(v, tok);
	writer.send({ t: "publish", id: 1, doc: doc(1), envelope: bytes("still on legacy sync") });
	assert.equal(await writer.closed, CLOSE.updateNeeded);
	a.ws.close(); b.ws.close();
});

test("a publish or a live frame from a legacy session closes update-needed; nothing is stored or relayed", async () => {
	const v = vault(), tok = token();
	const a = await connect(v, tok), b = await connect(v, tok);
	assert.deepEqual(await a.catchUp(0), { got: [], head: 0, pages: 1 });
	await b.catchUp(0);
	a.send({ t: "publish", id: 41, doc: doc(1), envelope: bytes("one") });
	assert.equal(await a.closed, CLOSE.updateNeeded);
	b.send({ t: "live", doc: doc(1), envelope: bytes("typing") });
	assert.equal(await b.closed, CLOSE.updateNeeded);
	const c = await connect(v, tok);
	assert.deepEqual((await c.catchUp(0)).got, []);
	c.ws.close();
});

test("a legacy snapshot closes update-needed; a catch-up behind it stays empty", async () => {
	const v = vault(), tok = token();
	const a = await connect(v, tok);
	await a.catchUp(0);
	a.send({ t: "snapshot", doc: doc(1), base: 0, envelope: bytes("A-upto-3") });
	assert.equal(await a.closed, CLOSE.updateNeeded);
	const fresh = await connect(v, tok);
	assert.deepEqual((await fresh.catchUp(0)).got, []);
	fresh.ws.close();
});

test("a seeded snapshot entry reaches the devices behind it, and not those past it", async () => {
	// The snapshot write is refused now (plan 023 Phase 1), so the sequence it left behind — the entries
	// it replaced gone, itself a place in the sequence — is a fixture, seeded straight into the vault's
	// database, and the Worker's object is evicted so the next connection re-reads the stored head.
	const directory = join(dev.persistDir, "v3/do/ownsync-Vault");
	const existing = new Set(readdirSync(directory));
	const v = vault(), tok = token();
	const a = await connect(v, tok);
	await a.catchUp(0);
	a.ws.close();
	await a.closed;
	const [file] = readdirSync(directory).filter((file) => /^[0-9a-f]{64}\.sqlite$/.test(file) && !existing.has(file));
	assert.ok(file);
	const db = new DatabaseSync(join(directory, file));
	try {
		db.exec("PRAGMA busy_timeout = 5000");
		const insert = db.prepare("INSERT INTO entries (seq, doc, snapshot, envelope) VALUES (?, ?, ?, ?)");
		insert.run(2, doc(2), 0, bytes("b1"));
		insert.run(4, doc(1), 1, bytes("A-upto-3")); // the snapshot: it replaced doc 1's older entries
		insert.run(5, doc(1), 0, bytes("a3"));
	} finally {
		db.close();
	}
	await fetch(`http://localhost:${PORT}/test-evict/${v}`, { method: "POST" });
	const fresh = await connect(v, tok);
	assert.deepEqual(await fresh.catchUp(0), { got: ["2:2:u:b1", "4:1:S:A-upto-3", "5:1:u:a3"], head: 5, pages: 1 });
	// A device that hasn't read past the snapshot gets it, wherever it was: its position doesn't prove it
	// holds the entries the snapshot replaced.
	const behind = await connect(v, tok);
	assert.deepEqual(await behind.catchUp(3), { got: ["4:1:S:A-upto-3", "5:1:u:a3"], head: 5, pages: 1 });
	const past = await connect(v, tok);
	assert.deepEqual(await past.catchUp(4), { got: ["5:1:u:a3"], head: 5, pages: 1 });
	for (const x of [fresh, behind, past]) x.ws.close();
});

test("catch-up comes in pages and still delivers everything in order", async () => {
	// Legacy writes are refused now (plan 023 Phase 1), so the pageful of entries is a fixture: rows go
	// straight into the vault's own database, as the lease and retention tests already do for snapshots,
	// and the Worker's object is evicted so the next connection re-reads the stored head.
	const directory = join(dev.persistDir, "v3/do/ownsync-Vault");
	const existing = new Set(readdirSync(directory));
	const v = vault(), tok = token();
	const a = await connect(v, tok);
	await a.catchUp(0);
	a.ws.close();
	await a.closed;
	const [file] = readdirSync(directory).filter((file) => /^[0-9a-f]{64}\.sqlite$/.test(file) && !existing.has(file));
	assert.ok(file, "the local Worker created a new SQLite database for this vault");
	const N = 950;
	const db = new DatabaseSync(join(directory, file));
	try {
		db.exec("PRAGMA busy_timeout = 5000");
		const insert = db.prepare("INSERT INTO entries (seq, doc, snapshot, envelope) VALUES (?, ?, 0, ?)");
		for (let i = 1; i <= N; i++) insert.run(i, doc(i % 7), bytes(`e${i}`));
	} finally {
		db.close();
	}
	await fetch(`http://localhost:${PORT}/test-evict/${v}`, { method: "POST" });
	const b = await connect(v, tok);
	const { got, head, pages } = await b.catchUp(0);
	assert.equal(head, N); // the terminal head, from the stored state the fresh object loaded
	assert.equal(pages, 3);
	assert.deepEqual(got.map((g) => g.split(":")[0]), Array.from({ length: N }, (_, i) => String(i + 1)));
	assert.equal(got[0], "1:1:u:e1"); // seq:doc:envelope, on the first page
	assert.equal(got[N - 1], `${N}:${N % 7}:u:e${N}`); // ...and on the last
	b.ws.close();
});

test("a legacy put closes update-needed; a kept get serves a seeded chunk and says missing", async () => {
	const directory = join(dev.persistDir, "v3/do/ownsync-Vault");
	const existing = new Set(readdirSync(directory));
	const v = vault(), tok = token();
	const a = await connect(v, tok), b = await connect(v, tok);
	await b.catchUp(0);
	a.send({ t: "put", name: name(1), envelope: bytes("chunk") });
	assert.equal(await a.closed, CLOSE.updateNeeded);
	// The gate runs before the put handler's own size policy: an oversized write is a refused write.
	const fat = await connect(v, tok);
	fat.send({ t: "put", name: name(3), envelope: new Uint8Array(1024 * 1024 + 65) });
	assert.equal(await fat.closed, CLOSE.updateNeeded);
	// The chunk that IS served was seeded, as nothing legacy writes it any more.
	const [file] = readdirSync(directory).filter((file) => /^[0-9a-f]{64}\.sqlite$/.test(file) && !existing.has(file));
	assert.ok(file);
	const db = new DatabaseSync(join(directory, file));
	db.prepare("INSERT INTO chunks (name, envelope, uploaded_at) VALUES (?, ?, ?)").run(name(1), bytes("served bytes"), Date.now());
	db.close();
	b.send({ t: "get", name: name(1) });
	assert.deepEqual(await b.next(), { t: "chunk", name: name(1), envelope: bytes("served bytes") });
	b.send({ t: "get", name: name(2) });
	assert.deepEqual(await b.next(), { t: "missing", name: name(2) });
	// Chunks are not entries: a catch-up doesn't carry them.
	assert.deepEqual((await b.catchUp(0)).got, []);
	const stranger = await connect(vault(), token()); // another vault's devices see nothing of this one
	stranger.send({ t: "get", name: name(1) });
	assert.deepEqual(await stranger.next(), { t: "missing", name: name(1) });
	for (const x of [b, fat, stranger]) x.ws.close();
});

test("wrong token, or anything before hello, is closed as unauthorized", async () => {
	const v = vault();
	const owner = await connect(v, token());
	await owner.catchUp(0); // claimed
	const wrong = await connect(v, token());
	assert.equal(await wrong.closed, CLOSE.unauthorized);
	const early = await connect(v);
	early.send({ t: "subscribe", after: 0 });
	assert.equal(await early.closed, CLOSE.unauthorized);
	owner.ws.close();
});

test("pairing mailbox: put once, get once, then gone", async () => {
	const url = `http://localhost:${PORT}/pair/${vault()}`;
	assert.equal((await fetch(url)).status, 404);
	assert.equal((await fetch(url, { method: "PUT", body: bytes("sealed vmk") })).status, 204);
	assert.equal((await fetch(url, { method: "PUT", body: bytes("replacement") })).status, 409);
	const got = await fetch(url);
	assert.equal(got.status, 200);
	assert.deepEqual(new Uint8Array(await got.arrayBuffer()), bytes("sealed vmk"));
	assert.equal((await fetch(url)).status, 410); // single use, and says someone took it
	assert.equal((await fetch(url, { method: "PUT", body: bytes("again") })).status, 409); // can't be refilled
	assert.equal((await fetch(`http://localhost:${PORT}/pair/${vault()}`, { method: "PUT", body: new Uint8Array(2000) })).status, 400);
});

test("a flood of pairing PUTs from one network is refused before any room is made", async () => {
	const home = `http://localhost:${PORT}`, ip = { "CF-Connecting-IP": "2001:db8:f00d::1" };
	// Twenty unique rooms from one /64 go through; the twenty-first within the hour is told to wait.
	for (let i = 0; i < 20; i++) assert.equal((await fetch(`${home}/pair/${vault()}`, { method: "PUT", headers: ip, body: bytes("sealed") })).status, 204);
	const refusedRoom = vault();
	const refused = await fetch(`${home}/pair/${refusedRoom}`, { method: "PUT", headers: ip, body: bytes("sealed") });
	assert.equal(refused.status, 429);
	assert.equal(await refused.text(), "try again later");
	// Nothing was left behind: the refused room was never made, and another network still pairs.
	assert.equal((await fetch(`${home}/pair/${refusedRoom}`, { method: "GET" })).status, 404);
	assert.equal((await fetch(`${home}/pair/${vault()}`, { method: "PUT", headers: { "CF-Connecting-IP": "2001:db8:f00d:1::1" }, body: bytes("sealed") })).status, 204);
});

test("membership records: readable without a token, stored in order, first come first served, shown to the others", async () => {
	const v = vault(), tok = token();
	const stranger = await connect(v);
	stranger.send({ t: "fetch", from: 0 });
	assert.deepEqual(await stranger.records(), { got: [], recovery: "" });
	stranger.send({ t: "append", number: 0, recovery: new Uint8Array(0), blob: bytes("forged") });
	assert.equal(await stranger.closed, CLOSE.unauthorized); // reading needs no token, writing does

	const a = await connect(v, tok), b = await connect(v, tok);
	await a.catchUp(0);
	await b.catchUp(0);
	a.send({ t: "append", number: 0, recovery: sealedKey("k"), blob: bytes("genesis") });
	assert.deepEqual(await a.records(), { got: ["0:genesis"], recovery: "k".repeat(113) });
	assert.deepEqual(await b.records(), { got: ["0:genesis"], recovery: "k".repeat(113) }); // pushed
	// Two devices add record 1 at once: the second gets the first one's record back, and nothing is stored.
	a.send({ t: "append", number: 1, recovery: new Uint8Array(0), blob: bytes("pair-x") });
	b.send({ t: "append", number: 1, recovery: new Uint8Array(0), blob: bytes("pair-y") });
	assert.deepEqual((await a.records()).got, ["1:pair-x"]);
	assert.deepEqual((await b.records()).got, ["1:pair-x"]); // the push
	assert.deepEqual((await b.records()).got, ["1:pair-x"]); // the answer to its own append
	b.send({ t: "append", number: 5, recovery: new Uint8Array(0), blob: bytes("gap") });
	b.send({ t: "append", number: 2, recovery: bytes("short"), blob: bytes("bad recovery size") });
	assert.deepEqual((await b.records()).got, []);
	assert.deepEqual((await b.records()).got, []);
	b.send({ t: "fetch", from: 1 });
	assert.deepEqual(await b.records(), { got: ["1:pair-x"], recovery: "k".repeat(113) });
	a.ws.close(); b.ws.close();
});

test("a rotation switches the vault to the new token, closes every other socket, and keeps the records readable", async () => {
	const v = vault(), oldTok = token(), newTok = token();
	const a = await connect(v, oldTok), b = await connect(v, oldTok);
	await a.catchUp(0);
	await b.catchUp(0);
	a.send({ t: "append", number: 0, recovery: new Uint8Array(0), blob: bytes("genesis") });
	await a.records();
	await b.records();
	const newHash = new Uint8Array(await crypto.subtle.digest("SHA-256", newTok));
	a.send({ t: "rotate", number: 1, tokenHash: newHash, recovery: sealedKey("n"), blob: bytes("rotation") });
	assert.deepEqual(await a.records(), { got: ["1:rotation"], recovery: "n".repeat(113) });
	assert.equal(await b.closed, CLOSE.rekeyed);
	// The rotating socket carries on as what a legacy session now is: read+membership. Its writes close.
	a.send({ t: "publish", id: 1, doc: doc(1), envelope: bytes("after") });
	assert.equal(await a.closed, CLOSE.updateNeeded);

	const stale = await connect(v); // the removed device, or one that missed the rotation
	stale.send({ t: "fetch", from: 1 });
	assert.deepEqual(await (await stale.records()).got, ["1:rotation"]);
	stale.send({ t: "hello", token: oldTok });
	assert.equal(await stale.closed, CLOSE.unauthorized);
	const back = await connect(v, newTok);
	assert.deepEqual((await back.catchUp(0)).got, []);
	// A rotation must come from a socket that holds the current token.
	const late = await connect(v, oldTok);
	late.send({ t: "rotate", number: 2, tokenHash: newHash, recovery: new Uint8Array(0), blob: bytes("hijack") });
	assert.equal(await late.closed, CLOSE.unauthorized);
	back.send({ t: "fetch", from: 0 });
	assert.deepEqual((await back.records()).got, ["0:genesis", "1:rotation"]);
	a.ws.close(); back.ws.close();
});

// The vault's stats as the dashboard reads them, once `ok` holds.
async function statsUntil(v: string, ok: (s: Stats) => boolean): Promise<Stats> {
	for (let i = 0; ; i++) {
		const s = await stats(`http://localhost:${PORT}`, v);
		if (ok(s)) return s;
		if (i > 200) assert.fail(`stats never settled: ${JSON.stringify(s)}`);
		await new Promise((r) => setTimeout(r, 20));
	}
}
const status = (id: number, conflicts = 0, version = "0.1.0"): ClientFrame => ({ t: "status", id: Uint8Array.of(0xab, 0xcd, id >> 8, id & 0xff), conflicts, version });

test("devices report a status: one short ID per connection, last online from the Worker's own record, at most 64 kept", async () => {
	const v = vault(), tok = token();
	const a = await connect(v, tok);
	await a.catchUp(0);
	a.send(status(1, 2));
	a.send(status(2, 9, "9.9.9")); // another ID on the same connection: ignored
	a.send(status(1, 3));
	let s = await statsUntil(v, (s) => s.devices[0]?.conflicts === 3);
	assert.deepEqual(s.devices.map(({ id, online, version, conflicts, mobile, notesOnly }) => ({ id, online, version, conflicts, mobile, notesOnly })), [{ id: "ABCD0001", online: true, version: "0.1.0", conflicts: 3, mobile: false, notesOnly: false }]);
	const reported = s.devices[0]!.lastOnline;
	// A phone that syncs notes only says so after its version (an older server just shows it as part of it).
	const phone = await connect(v, tok);
	phone.send(status(99, 0, "0.1.1 mobile notes-only"));
	const p = (await statsUntil(v, (s) => s.devices.some((d) => d.id === "ABCD0063"))).devices.find((d) => d.id === "ABCD0063")!;
	assert.deepEqual([p.version, p.mobile, p.notesOnly], ["0.1.1", true, true]);
	// Its name and the vault's, as Obsidian has them: with the vault's token only, and kept when it reports again.
	const names = (t: Uint8Array, json: unknown) => fetch(`http://localhost:${PORT}/vault/${v}/names`, { method: "POST", body: new Uint8Array([...t, ...bytes(JSON.stringify(json))]) });
	assert.equal((await names(token(), { device: "ABCD0063", name: "Anna's iPhone", vault: "Personal" })).status, 401);
	const named = await names(tok, { device: "ABCD0063", name: "  Anna's iPhone\u0007 ", vault: "Personal" });
	assert.equal(named.status, 200);
	// The reply says which Ownsync the Worker runs, and the newest release when it can be looked up (or null), for the plugin's update notice.
	const reply = (await named.json()) as { worker?: string; latest?: string | null; names?: Record<string, string> };
	assert.deepEqual(reply.names, { ABCD0063: "Anna's iPhone" }); // what each device shows in its list of devices
	assert.match(reply.worker ?? "", /^\d+\.\d+\.\d+$/);
	assert.ok(reply.latest === null || /^\d+\.\d+\.\d+$/.test(reply.latest ?? ""));
	phone.send(status(99, 1, "0.1.1 mobile notes-only"));
	s = await statsUntil(v, (s) => s.devices.find((d) => d.id === "ABCD0063")?.conflicts === 1);
	assert.deepEqual([s.name, s.devices.find((d) => d.id === "ABCD0063")!.name], ["Personal", "Anna's iPhone"]);
	phone.ws.close();
	await new Promise((r) => setTimeout(r, 20));
	a.ws.close();
	s = await statsUntil(v, (s) => !s.devices[0]?.online);
	assert.ok(s.devices[0]!.lastOnline > reported, "last online is when the connection closed");

	for (let i = 2; i <= 65; i++) {
		const d = await connect(v, tok);
		d.send(status(i));
		await statsUntil(v, (s) => s.devices.some((x) => x.id === `ABCD${i.toString(16).toUpperCase().padStart(4, "0")}`));
		d.ws.close();
	}
	s = await statsUntil(v, (s) => s.devices.every((d) => !d.online));
	assert.equal(s.devices.length, 64);
	assert.ok(!s.devices.some((d) => d.id === "ABCD0001"), "the device seen longest ago went");
});

test("names with bidi overrides and zero-width characters are stored stripped, as the plugin's own display path does", async () => {
	const v = vault(), tok = token();
	const a = await connect(v, tok);
	await a.catchUp(0);
	try {
		const names = (json: unknown) => fetch(`http://localhost:${PORT}/vault/${v}/names`, { method: "POST", body: new Uint8Array([...tok, ...bytes(JSON.stringify(json))]) });
		const home = `http://localhost:${PORT}`;
		// A bidi override (U+202E), a zero-width joiner (U+200D) and a normal word: only the word is stored.
		const spoofed = await names({ device: "ABCD0666", name: "\u202EP\u200Dixel\u202E", vault: "Perso\u202Enal" });
		assert.equal(spoofed.status, 200);
		assert.deepEqual(((await spoofed.json()) as { names?: Record<string, string> }).names, { ABCD0666: "Pixel" });
		const again = await names({ device: "ABCD0666", name: "\u202EP\u200Dixel", vault: "Perso\u202Enal" });
		assert.deepEqual(((await again.json()) as { names?: Record<string, string> }).names, { ABCD0666: "Pixel" });
		assert.equal((await stats(home, v)).name, "Personal");
	} finally { a.ws.close(); }
});

test("leaving reports just this installation on the dashboard and keeps the vault token and log", async () => {
	const v = vault(), tok = token(), home = `http://localhost:${PORT}`;
	const leaving = await connect(v, tok), remaining = await connect(v, tok);
	try {
		await leaving.catchUp(0);
		await remaining.catchUp(0);
		leaving.send(status(1));
		remaining.send(status(2, 0, "0.2.7"));
		remaining.send({t:"append", number:0, recovery:new Uint8Array(), blob:bytes("record")});
		assert.deepEqual((await remaining.records()).got, ["0:record"]);
		await statsUntil(v, s => s.devices.length === 2 && s.devices.every(d => d.online));
		const leave = (proof: Uint8Array, id: Uint8Array) => fetch(`${home}/vault/${v}/leave`, {method:"POST", body:new Uint8Array([...proof, ...id])});
		const id = Uint8Array.of(0xab, 0xcd, 0, 1);
		const proof = createHmac("sha256", createHash("sha256").update(tok).digest())
			.update(`ownsync/v1/leave\0${home}\0`).update(Buffer.from(v, "hex")).update(id).digest();
		assert.equal((await leave(proof, id)).status, 200);
		assert.equal((await leave(tok, id)).status, 401);
		assert.equal((await leave(proof, Uint8Array.of(0xab, 0xcd, 0, 2))).status, 401);
		assert.equal((await leave(proof, new Uint8Array())).status, 400);
		assert.equal((await leave(proof, id)).status, 200, "a retried report succeeds");
		assert.equal((await fetch(`${home}/vault/${v}/delete`, {method:"POST", body:proof})).status, 401);
		leaving.send(status(1)); // a report in flight must not wake up a left installation
		leaving.ws.close();
		await leaving.closed;
		const dashboard = (await ownerOverview(home)).vaults.find(vault => vault.id === v) as {devices: {id:string; left:boolean; online:boolean; lost:boolean}[]};
		assert.deepEqual(dashboard.devices.map(d => [d.id, d.left, d.online, d.lost]).sort(), [["ABCD0001", true, false, false], ["ABCD0002", false, true, false]]);
		const names = await fetch(`${home}/vault/${v}/names`, {method:"POST", body:new Uint8Array([...tok, ...bytes(JSON.stringify({device:"ABCD0002"}))])});
		const reply = await names.json() as {left: string[]; scoped: boolean};
		assert.deepEqual(reply.left, ["ABCD0001"]);
		assert.equal(reply.scoped, true, "left installations no longer block new attachment versions");
		// The remaining device is still connected as what a legacy session is: read+membership.
		const writer = await connect(v, tok);
		writer.send({ t: "publish", id: 1, doc: doc(1), envelope: bytes("still connected") });
		assert.equal(await writer.closed, CLOSE.updateNeeded);
		remaining.send({t:"fetch", from:0});
		assert.deepEqual((await remaining.records()).got, ["0:record"]);
		const rejoined = await connect(v, tok);
		try {
			rejoined.send(status(3, 0, "0.2.7"));
			const s = await statsUntil(v, s => s.devices.length === 3);
			assert.deepEqual(s.devices.filter(d => !(d as {left?: boolean}).left).map(d => d.id).sort(), ["ABCD0002", "ABCD0003"]);
		} finally { rejoined.ws.close(); }
		await rejoined.closed;
		const newToken = token();
		remaining.send({t:"rotate", number:1, tokenHash:new Uint8Array(createHash("sha256").update(newToken).digest()), recovery:new Uint8Array(), blob:bytes("rotation")});
		assert.deepEqual((await remaining.records()).got, ["1:rotation"]);
		const reportRemoval = (t: Uint8Array) => fetch(`${home}/vault/${v}/names`, {
			method:"POST", body:new Uint8Array([...t, ...bytes(JSON.stringify({device:"ABCD0002", removedDevice:"ABCD0001"}))]),
		});
		assert.equal((await reportRemoval(tok)).status, 401);
		assert.equal((await (await reportRemoval(newToken)).json() as {removedDevice:string}).removedDevice, "ABCD0001");
		const after = await stats(home, v);
		assert.deepEqual(after.devices.map(d => d.id).sort(), ["ABCD0002", "ABCD0003"], "the explicitly removed ID is gone and an unrelated offline ID remains");
	} finally { leaving.ws.close(); remaining.ws.close(); }
});

test("the dashboard's stats count today's requests and rows written, and the storage used", async () => {
	const v = vault(), tok = token(), home = `http://localhost:${PORT}`, root = `${home}/vault/${v}`;
	const a = await connect(v, tok);
	await a.catchUp(0);
	const before = await stats(home, v);
	// Writes live on the kept HTTP reports now: two sealed history copies spend from the day's counters.
	for (const envelope of [Uint8Array.of(1), Uint8Array.of(2)]) {
		const response = await fetch(`${root}/history`, { method: "POST", body: Buffer.concat([tok, doc(1), envelope]) });
		assert.equal(response.status, 200);
	}
	const s = await stats(home, v);
	assert.equal(s.requestsToday - before.requestsToday, 2, `${s.requestsToday} requests`);
	assert.ok(s.rowsWrittenToday - before.rowsWrittenToday >= 2, `${s.rowsWrittenToday} rows written`);
	assert.ok(s.bytes > 0);
	assert.equal(s.lastActivity, null); // no legacy write is accepted, so no activity has happened
	assert.deepEqual(s.history.at(-1), { day: Math.floor(Date.now() / 86_400_000), requests: s.requestsToday, rows: s.rowsWrittenToday }); // today, in the 14-day history
	assert.equal(s.deleted, false);
	a.ws.close();
});

test("sealed history is authenticated, listed newest first per document, and can be cleared", async () => {
	const v = vault(), tok = token(), home = `http://localhost:${PORT}`;
	const root = `${home}/vault/${v}`;
	const a = await connect(v, tok);
	await a.catchUp(0);
	const post = (path: string, ...parts: Uint8Array[]) => fetch(`${root}/${path}`, { method: "POST", body: Buffer.concat(parts) });
	const list = async (tag: Uint8Array) => {
		const response = await post("history/list", tok, tag);
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("content-type"), "application/octet-stream");
		return [...new Uint8Array(await response.arrayBuffer())];
	};
	const first = doc(1), other = doc(2);
	const older = Uint8Array.of(255), newer = Uint8Array.of(0, 42), elsewhere = Uint8Array.of(7);
	for (const path of ["history", "history/list", "history/clear"]) {
		assert.equal((await post(path, token(), first)).status, 401);
		assert.equal((await fetch(`${root}/${path}`)).status, 405);
	}
	assert.equal((await post("history", tok, first)).status, 413);
	assert.equal((await post("history", tok, first, new Uint8Array(1024 * 1024 + 65))).status, 413);
	const before = await stats(home, v);
	for (const [tag, envelope] of [[first, older], [first, newer], [other, elsewhere]] as const) {
		const response = await post("history", tok, tag, envelope);
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { ok: true });
	}
	const after = await stats(home, v);
	assert.equal(after.requestsToday - before.requestsToday, 3);
	assert.ok(after.rowsWrittenToday - before.rowsWrittenToday >= 3);
	assert.deepEqual(await list(first), [0, 0, 0, 2, 0, 42, 0, 0, 0, 1, 255]);
	assert.deepEqual(await list(other), [0, 0, 0, 1, 7]);
	assert.equal((await post("history/list", tok, first, Uint8Array.of(0))).status, 400);
	assert.equal((await post("history/clear", tok, first, Uint8Array.of(0))).status, 400);
	const clearDoc = await post("history/clear", tok, first);
	assert.equal(clearDoc.status, 200);
	assert.deepEqual(await clearDoc.json(), { ok: true });
	assert.deepEqual(await list(first), []);
	assert.deepEqual(await list(other), [0, 0, 0, 1, 7]);
	const clearAll = await post("history/clear", tok);
	assert.equal(clearAll.status, 200);
	assert.deepEqual(await clearAll.json(), { ok: true });
	assert.deepEqual(await list(other), []);
	assert.equal((await post("history", tok, first, newer)).status, 200);
	assert.equal((await post("delete", tok)).status, 200);
	assert.equal(await a.closed, CLOSE.deleted);
	assert.equal((await post("history", tok, first, newer)).status, 410);
	assert.equal((await post("history/list", tok, first)).status, 410);
	assert.equal((await post("history/clear", tok)).status, 410);
});

test("history evicts the oldest copy when uploads exceed the vault's 50 MiB limit", async () => {
	const v = vault(), tok = token();
	const a = await connect(v, tok);
	await a.catchUp(0);
	a.ws.close();
	const root = `http://localhost:${PORT}/vault/${v}/history`;
	const upload = async (body: Uint8Array) => {
		const response = await fetch(root, { method: "POST", body });
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { ok: true });
	};
	const marker = Buffer.concat([tok, doc(1)]);
	const listMarker = async () => {
		const response = await fetch(`${root}/list`, { method: "POST", body: marker });
		assert.equal(response.status, 200);
		return (await response.arrayBuffer()).byteLength;
	};
	await upload(Buffer.concat([marker, Uint8Array.of(1)]));
	const copy = Buffer.concat([tok, doc(2), new Uint8Array(1024 * 1024)]);
	for (let i = 0; i < 49; i++) await upload(copy);
	assert.equal(await listMarker(), 5);
	await upload(copy);
	assert.equal(await listMarker(), 0);
	// The running total follows a clear: a fresh copy is not evicted by bytes that are gone.
	assert.equal((await fetch(`${root}/clear`, { method: "POST", body: tok })).status, 200);
	await upload(Buffer.concat([marker, Uint8Array.of(1)]));
	await upload(copy);
	assert.equal(await listMarker(), 5);
});

const snapshotPost = (v: string, path: string, ...parts: Uint8Array[]) => fetch(`http://localhost:${PORT}/vault/${v}/${path}`, { method: "POST", body: Buffer.concat(parts) });
const snapshotPart = (id: Uint8Array, index: number, count: number, envelope: Uint8Array) => {
	const header = Buffer.alloc(4);
	header.writeUInt16BE(index, 0);
	header.writeUInt16BE(count, 2);
	return Buffer.concat([id, header, envelope]);
};
// A device's names report, with its earlier choice to carry over; the reply says the vault's settings.
const settingsOf = async (v: string, tok: Uint8Array, settings?: unknown) => ((await (await snapshotPost(v, "names", tok, bytes(JSON.stringify({ settings })))).json()) as { settings: unknown }).settings;

test("vault settings: unset takes uploads as 0.2.1 did; carry-over turns snapshots on and backup off; off refuses uploads", async () => {
	const v = vault(), tok = token(), a = await connect(v, tok);
	await a.catchUp(0);
	const post = (path: string, ...parts: Uint8Array[]) => snapshotPost(v, path, tok, ...parts);
	assert.deepEqual(await settingsOf(v, tok), { snapshots: null, historyBackup: null });
	assert.deepEqual((await stats(`http://localhost:${PORT}`, v)).settings, { snapshots: null, historyBackup: null });
	// Unset: a 0.2.1 device (no carry-over) keeps uploading both.
	assert.equal((await post("snapshot", snapshotPart(doc(1), 0, 1, Uint8Array.of(1)))).status, 200);
	assert.equal((await post("history", doc(1), Uint8Array.of(1))).status, 200);
	// Two devices disagree: snapshots off and backup on change nothing; snapshots on and backup off win, and stay.
	assert.deepEqual(await settingsOf(v, tok, { snapshots: false, historyBackup: true }), { snapshots: null, historyBackup: null });
	assert.deepEqual(await settingsOf(v, tok, { snapshots: true, historyBackup: false }), { snapshots: true, historyBackup: false });
	assert.deepEqual(await settingsOf(v, tok, { snapshots: false, historyBackup: true }), { snapshots: true, historyBackup: false });
	assert.deepEqual(await settingsOf(v, tok, { snapshots: "no", historyBackup: 1 }), { snapshots: true, historyBackup: false });
	const off = await post("history", doc(1), Uint8Array.of(2));
	assert.deepEqual([off.status, await off.json()], [403, { error: "off" }]);
	// Off deletes nothing: the copy made before is still listed, and can still be cleared.
	assert.deepEqual([...new Uint8Array(await (await post("history/list", doc(1))).arrayBuffer())], [0, 0, 0, 1, 1]);
	assert.equal((await post("snapshot/list")).status, 200);
	a.ws.close();
});

test("sealed vault snapshots authenticate, complete out of order, stream in order, and can be erased", async () => {
	const v = vault(), tok = token(), a = await connect(v, tok);
	await a.catchUp(0);
	const post = (path: string, ...parts: Uint8Array[]) => snapshotPost(v, path, tok, ...parts);
	const id = doc(1), other = doc(2);
	const envelopes = [Uint8Array.of(1, 1, 7, 1, 2, 3, 4, 30), Uint8Array.of(20, 21), Uint8Array.of(10)];
	const paths = ["snapshot", "snapshot/list", "snapshot/get", "snapshot/delete"];
	for (const path of paths) {
		assert.equal((await snapshotPost(v, path, token())).status, 401);
		assert.equal((await fetch(`http://localhost:${PORT}/vault/${v}/${path}`)).status, 405);
	}
	assert.equal((await post("snapshot/list", id)).status, 400);
	assert.equal((await post("snapshot/get", id.subarray(0, 15))).status, 400);
	assert.equal((await post("snapshot/delete", id.subarray(0, 15))).status, 400);
	assert.equal((await post("snapshot/get", id)).status, 404);
	for (const [index, count] of [[0, 0], [0, 513], [1, 1]]) {
		assert.equal((await post("snapshot", snapshotPart(id, index, count, envelopes[0]))).status, 400);
	}
	for (const length of [0, 1024 * 1024 + 257]) {
		assert.equal((await post("snapshot", snapshotPart(id, 0, 1, new Uint8Array(length)))).status, 413);
	}

	const home = `http://localhost:${PORT}`;
	const unknown = await post("snapshot", snapshotPart(id, 2, 3, envelopes[2]));
	assert.equal(unknown.status, 409);
	assert.deepEqual(await unknown.json(), { error: "restart" });
	const before = await stats(home, v);
	const first = snapshotPart(id, 0, 3, envelopes[0]);
	const response = await post("snapshot", first);
	assert.equal(response.status, 200);
	const started = await response.json() as { day: number };
	const day = started.day;
	assert.deepEqual(started, { ok: true, day, complete: false });
	const after = await stats(home, v);
	assert.equal(after.requestsToday - before.requestsToday, 1);
	assert.ok(after.rowsWrittenToday - before.rowsWrittenToday >= 2);
	const list = async () => {
		const r = await post("snapshot/list");
		assert.equal(r.status, 200);
		return await r.json() as { at: number }[];
	};
	const [row] = await list();
	assert.ok(row.at >= Date.now() - 60_000 && row.at <= Date.now());
	assert.equal(Math.floor(row.at / 86_400_000), day);
	const metadata = { id: Buffer.from(id).toString("hex"), day, epoch: 0x01020304, parts: 3, at: row.at };
	assert.deepEqual(row, { ...metadata, received: 1, size: 8, complete: false });
	assert.equal((await post("snapshot/get", id)).status, 404);
	const taken = await post("snapshot", snapshotPart(other, 0, 1, envelopes[0]));
	assert.equal(taken.status, 409);
	assert.deepEqual(await taken.json(), { error: "taken" });
	const retry = await post("snapshot", first);
	assert.equal(retry.status, 200);
	assert.deepEqual(await retry.json(), started);
	assert.equal((await post("snapshot", snapshotPart(id, 0, 3, Uint8Array.of(2, ...envelopes[0].subarray(1))))).status, 409);
	assert.equal((await post("snapshot", snapshotPart(id, 0, 2, envelopes[0]))).status, 409);
	for (const index of [2, 1]) {
		const upload = await post("snapshot", snapshotPart(id, index, 3, envelopes[index]));
		assert.equal(upload.status, 200);
		assert.deepEqual(await upload.json(), { ok: true, day, complete: index === 1 });
	}
	const [finished] = await list();
	assert.ok(finished.at >= row.at);
	assert.deepEqual(finished, { ...metadata, at: finished.at, received: 3, size: 11, complete: true });
	const get = await post("snapshot/get", id);
	assert.equal(get.status, 200);
	assert.equal(get.headers.get("content-type"), "application/octet-stream");
	assert.deepEqual(new Uint8Array(await get.arrayBuffer()), Uint8Array.of(
		0, 0, 0, 0, 0, 8, ...envelopes[0],
		0, 1, 0, 0, 0, 2, ...envelopes[1],
		0, 2, 0, 0, 0, 1, ...envelopes[2],
	));
	const retried = await post("snapshot", first);
	assert.equal(retried.status, 200);
	assert.deepEqual(await retried.json(), { ok: true, day, complete: true });

	assert.equal((await post("snapshot/delete", other)).status, 200);
	assert.equal((await post("snapshot/get", id)).status, 200);
	assert.equal((await post("snapshot/delete", id)).status, 200);
	assert.equal((await post("snapshot/get", id)).status, 404);
	const replacement = snapshotPart(id, 0, 1, envelopes[1]);
	assert.equal((await post("snapshot", replacement)).status, 200);
	assert.equal((await post("snapshot/delete")).status, 200);
	assert.deepEqual(await list(), []);
	assert.equal((await post("snapshot", replacement)).status, 200);
	assert.equal((await post("delete")).status, 200);
	assert.equal(await a.closed, CLOSE.deleted);
	for (const path of paths) assert.equal((await post(path)).status, 410);
});

async function snapshotVaultWithDb() {
	const directory = join(dev.persistDir, "v3/do/ownsync-Vault");
	const existing = new Set(readdirSync(directory));
	const v = vault(), tok = token(), a = await connect(v, tok);
	await a.catchUp(0);
	const [file] = readdirSync(directory).filter((file) => /^[0-9a-f]{64}\.sqlite$/.test(file) && !existing.has(file));
	assert.ok(file, "the local Worker created a new SQLite database for this vault");
	return { v, tok, a, db: new DatabaseSync(join(directory, file)) };
}

test("device-token deletion still erases migrated and engine storage and closes connected devices", async () => {
	const directory = join(dev.persistDir, "v3/do/ownsync-Vault");
	const home = `http://localhost:${PORT}`;
	for (const engine of [false, true]) {
		const existing = new Set(readdirSync(directory));
		const v = vault(), tok = token();
		const peer = await connect(v + (engine ? "?engine=2" : ""), tok);
		peer.send({ t: "fetch", from: 0 });
		await peer.records();
		const [file] = readdirSync(directory).filter(f => /^[0-9a-f]{64}\.sqlite$/.test(f) && !existing.has(f));
		assert.ok(file);
		const db = new DatabaseSync(join(directory, file));
		try {
			db.exec("PRAGMA busy_timeout = 5000");
			db.exec(`INSERT INTO settings VALUES ('attachmentTable',1), ('cut:n:fixture',1);
				INSERT INTO attachments(file,version,pathkey,record,deleted,seq) VALUES(zeroblob(16),zeroblob(32),zeroblob(32),x'aa',NULL,1);
				INSERT INTO genesis_parts VALUES('staging',1,x'bb');`);
			if (engine) db.exec(`INSERT INTO engine_chunks VALUES('chunk',x'cc',0);
				INSERT INTO engine_snapshots VALUES('staged',0,1,1,NULL,NULL,0,0,x'dd',x'ee','[]',0);`);
			// A device-token delete can still erase while its own authenticated connection is open.
			const post = (body: Uint8Array) => fetch(`${home}/vault/${v}/delete`, { method: "POST", body });
			assert.equal((await post(token())).status, 401);
			assert.deepEqual(await (await post(tok)).json(), { deleted: true });
			assert.equal(await peer.closed, CLOSE.deleted);
			await fetch(`${home}/test-evict/${v}`, { method: "POST" });
			assert.equal(await (await connect(v + (engine ? "?engine=2" : ""), tok)).closed, CLOSE.deleted);
			const tables = ["attachments", "genesis_parts", "settings", ...(engine ? ["engine_chunks", "engine_snapshots"] : [])];
			for (const table of tables) assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n, 0, table);
			assert.equal((await post(tok)).status, 410);
			assert.ok(!(await ownerOverview(home)).vaults.some(row => row.id === v));
		} finally {
			peer.ws.close();
			db.close();
		}
	}
});

test("snapshot leases renew on accepted parts, and expired uploads must restart", async () => {
	const { v, tok, a, db } = await snapshotVaultWithDb();
	try {
		const upload = (id: Uint8Array, index = 0) => snapshotPost(v, "snapshot", tok, snapshotPart(id, index, 3, Uint8Array.of(1)));
		const age = (id: Uint8Array, elapsed = 3_600_001) => {
			// The Worker runs in a separate process. Age the lease in its local database without a test route.
			assert.equal(db.prepare("UPDATE snapshots SET at = ? WHERE snapshot = ?").run(Date.now() - elapsed, id).changes, 1);
		};
		const first = doc(1), second = doc(2);
		assert.equal((await upload(first)).status, 200);
		assert.equal((await upload(second)).status, 409);
		for (const index of [0, 1]) {
			age(first, 3_000_000);
			const now = Date.now();
			assert.equal((await upload(first, index)).status, 200);
			assert.ok(Number(db.prepare("SELECT at FROM snapshots WHERE snapshot = ?").get(first)?.at) >= now);
		}
		age(first);
		const expired = await upload(first, 2);
		assert.equal(expired.status, 409);
		assert.deepEqual(await expired.json(), { error: "restart" });
		assert.equal((await upload(second)).status, 200);
		assert.equal(db.prepare("SELECT count(*) AS n FROM snapshot_parts WHERE snapshot = ?").get(first)?.n, 0);
		age(second);
		a.send({ t: "hello", token: tok });
		await a.catchUp(0);
		assert.equal(db.prepare("SELECT count(*) AS n FROM snapshots").get()?.n, 0);
		assert.equal(db.prepare("SELECT count(*) AS n FROM snapshot_parts").get()?.n, 0);
		assert.equal((await upload(first)).status, 200);
		assert.equal((await upload(first, 1)).status, 200);
		assert.equal((await upload(first, 2)).status, 200);
		db.exec("UPDATE snapshots SET day = day - 1, at = at - 86400000; UPDATE snapshot_parts SET day = day - 1, at = at - 86400000");
		assert.equal((await upload(second)).status, 200);
		const response = await snapshotPost(v, "snapshot/list", tok);
		assert.equal(response.status, 200);
		const listed = await response.json() as { id: string; complete: boolean }[];
		assert.deepEqual(listed.map(({ id, complete }) => [id, complete]), [[Buffer.from(second).toString("hex"), false], [Buffer.from(first).toString("hex"), true]]);
		assert.equal((await snapshotPost(v, "delete", tok)).status, 200);
		for (const table of ["history", "snapshots", "snapshot_parts"]) {
			assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0);
		}
	} finally {
		db.close();
		a.ws.close();
	}
});

test("the snapshot list names snapshots removed in the last 30 days", async () => {
	const { v, tok, a, db } = await snapshotVaultWithDb();
	try {
		const removed = async () => (await snapshotPost(v, "snapshot/list", tok)).headers.get("ownsync-removed")?.split(",").filter(Boolean).sort();
		const id = (n: number) => Buffer.from(doc(n)).toString("hex");
		assert.deepEqual(await removed(), []);
		assert.equal((await snapshotPost(v, "snapshot", tok, snapshotPart(doc(1), 0, 1, Uint8Array.of(1)))).status, 200);
		// One the 30-day rule expires is named too.
		const today = Math.floor(Date.now() / 86_400_000);
		const insert = db.prepare("INSERT INTO snapshots (snapshot, day, at, epoch, parts, received, size) VALUES (?, ?, ?, 0, 1, 1, 1)");
		insert.run(doc(2), today - 1, Date.now());
		insert.run(doc(3), today - 31, Date.now());
		assert.deepEqual(await removed(), [id(3)]);
		assert.equal((await snapshotPost(v, "snapshot/delete", tok)).status, 200);
		assert.deepEqual(await removed(), [id(1), id(2), id(3)]);
		db.prepare("UPDATE removed_snapshots SET at = ? WHERE snapshot = ?").run(Date.now() - 30 * 86_400_000, doc(3));
		assert.deepEqual(await removed(), [id(1), id(2)]);
		assert.equal(db.prepare("SELECT count(*) AS n FROM removed_snapshots").get()?.n, 2);
	} finally {
		db.close();
		a.ws.close();
	}
});

test("a seeded snapshot serves the kept HTTP read route, and an incomplete one does not", async () => {
	// Legacy uploads are refused now (plan 023 Phase 1), so the snapshot this reads is a fixture, seeded
	// straight into the vault's database the way the retention tests seed theirs; the read route is live.
	const { v, tok, a, db } = await snapshotVaultWithDb();
	try {
		const id = doc(1);
		const day = Math.floor(Date.now() / 86_400_000);
		db.prepare("INSERT INTO snapshots (snapshot, day, at, epoch, parts, received, size) VALUES (?, ?, ?, 0, 2, 2, 9)").run(id, day, Date.now());
		const part = db.prepare("INSERT INTO snapshot_parts (snapshot, part, count, day, at, size, envelope) VALUES (?, ?, 2, ?, ?, ?, ?)");
		part.run(id, 0, day, Date.now(), 4, bytes("AAAA"));
		part.run(id, 1, day, Date.now(), 5, bytes("BBBBB"));
		const got = await snapshotPost(v, "snapshot/get", tok, id);
		assert.equal(got.status, 200);
		assert.equal(got.headers.get("content-type"), "application/octet-stream");
		assert.deepEqual([...new Uint8Array(await got.arrayBuffer())], [0, 0, 0, 0, 0, 4, ...bytes("AAAA"), 0, 1, 0, 0, 0, 5, ...bytes("BBBBB")]);
		// One whose received count says a part is still missing is not served.
		db.prepare("INSERT INTO snapshots (snapshot, day, at, epoch, parts, received, size) VALUES (?, ?, ?, 0, 1, 0, 4)").run(doc(2), day - 1, Date.now());
		assert.equal((await snapshotPost(v, "snapshot/get", tok, doc(2))).status, 404);
	} finally {
		db.close();
		a.ws.close();
	}
});

test("a snapshot part prunes old complete rows for space or is refused without erasing uploads", async () => {
	const { v, tok, a, db } = await snapshotVaultWithDb();
	try {
		const today = Math.floor(Date.now() / 86_400_000);
		const insert = db.prepare("INSERT INTO snapshots (snapshot, day, at, epoch, parts, received, size) VALUES (?, ?, ?, 0, 2, ?, ?)");
		const size = SNAPSHOT_BUDGET / 8;
		for (let i = 1; i <= 8; i++) insert.run(doc(i), today - i, Date.now(), i <= 3 ? 2 : 1, size);
		const upload = (index: number) => snapshotPost(v, "snapshot", tok, snapshotPart(doc(9), index, 3, Uint8Array.of(1)));
		assert.equal((await upload(0)).status, 200);
		assert.equal(db.prepare("SELECT 1 FROM snapshots WHERE snapshot = ?").get(doc(3)), undefined); // the two newest complete stay
		assert.ok(db.prepare("SELECT 1 FROM snapshots WHERE snapshot = ?").get(doc(2)));
		assert.ok(db.prepare("SELECT 1 FROM snapshots WHERE snapshot = ?").get(doc(1)));
		insert.run(doc(10), today - 9, Date.now(), 1, size - 1);
		const refused = await upload(1);
		assert.equal(refused.status, 413);
		assert.deepEqual(await refused.json(), { error: "snapshot storage full" });
		assert.equal(db.prepare("SELECT sum(size) AS size FROM snapshots").get()?.size, SNAPSHOT_BUDGET);
		assert.equal(db.prepare("SELECT received FROM snapshots WHERE snapshot = ?").get(doc(9))?.received, 1);
		assert.ok(db.prepare("SELECT 1 FROM snapshots WHERE snapshot = ?").get(doc(1)));
	} finally {
		db.close();
		a.ws.close();
	}
});

test("a vault snapshot cannot exceed 50 MiB, and rejection leaves the final part available", async () => {
	const v = vault(), tok = token(), a = await connect(v, tok);
	await a.catchUp(0);
	a.ws.close();
	const id = doc(1), part = new Uint8Array(1024 * 1024 + 64);
	const upload = (index: number, envelope: Uint8Array) => snapshotPost(v, "snapshot", tok, snapshotPart(id, index, 50, envelope));
	for (let index = 0; index < 49; index++) assert.equal((await upload(index, part)).status, 200);
	const remaining = 50 * 1024 * 1024 - 49 * part.length;
	assert.equal((await upload(49, part.subarray(0, remaining + 1))).status, 413);
	const last = await upload(49, part.subarray(0, remaining));
	assert.equal(last.status, 200);
	const result = await last.json() as { complete: boolean };
	assert.equal(result.complete, true);
});

test("vault snapshot retention keeps daily and ISO-weekly representatives and trims oldest bytes first", () => {
	const today = Date.parse("2026-11-19") / 86_400_000; // Thursday
	const row = (age: number, size = 1, complete = true) => ({ day: today - age, size, complete });
	const retainedAges = (rows: ReturnType<typeof row>[]) => {
		const removed = snapshotsToPrune(rows, today);
		return rows.filter((item) => !removed.includes(item)).map((item) => today - item.day).sort((a, b) => a - b);
	};
	// Nothing older than 30 days: the weekly one 32 days back goes.
	assert.deepEqual(retainedAges(Array.from({ length: 45 }, (_, age) => row(age)).reverse()), [0, 1, 2, 3, 4, 5, 6, 11, 18, 25]);
	// Except the two newest complete ones, however old: a vault that stopped taking snapshots keeps its last two.
	assert.deepEqual(retainedAges([row(0, 1, false), row(45), row(46), row(47)]), [0, 45, 46]);
	// Within the 150 MiB budget: three of the largest (50 MiB) snapshots, the newest first.
	assert.deepEqual(retainedAges([0, 1, 2, 3, 4, 5, 6, 11, 18].map((age) => row(age, 50 * 1024 * 1024))), [0, 1, 2]);
});

// --- version-scoped chunks and Clean up (DESIGN.md section 10) ---

const cleanupPost = (v: string, body: unknown) => fetch(`http://localhost:${PORT}/test-cleanup/${v}`, { method: "POST", body: JSON.stringify(body) }).then((r) => r.json() as Promise<{ removed?: number; more?: boolean; error?: string }>);
const cleanupSizes = (v: string) => fetch(`http://localhost:${PORT}/test-cleanup/${v}/sizes`).then((r) => r.json() as Promise<{ at: number; old: number; deleted: number }[]>);

test("vput: a legacy session's scoped chunk upload closes update-needed, claiming nothing", async () => {
	const { v, tok, a, db } = await snapshotVaultWithDb();
	try {
		// The names reply says whether every recent device can read scoped chunks: not while a device reports an older version.
		const names = async () => (await (await fetch(`http://localhost:${PORT}/vault/${v}/names`, { method: "POST", body: new Uint8Array([...tok, ...bytes(JSON.stringify({ device: "0000AAAA" }))]) })).json() as { scoped: boolean }).scoped;
		assert.equal(await names(), true);
		a.send(status(7, 0, "0.1.5"));
		await statsUntil(v, (s) => s.devices.some((d) => d.version === "0.1.5"));
		assert.equal(await names(), false);
		a.send(status(7, 0, "0.2.0 mobile"));
		await statsUntil(v, (s) => s.devices.some((d) => d.version === "0.2.0"));
		assert.equal(await names(), true);
		a.send({ t: "vput", tag: name(101), name: name(2), envelope: bytes("v") });
		assert.equal(await a.closed, CLOSE.updateNeeded);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM version_chunks").get()!.n, 0);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chunks").get()!.n, 0);
	} finally {
		db.close();
	}
});

test("Clean up removes a seeded past-retired version's chunks, a bound at a time; bad ranges and zones refused", async () => {
	const { v, tok, a, db } = await snapshotVaultWithDb();
	try {
		// Pre-engine retirement reports are refused before any version is touched.
		a.send({ t: "mark", id: 2, flags: 2, tags: [name(101)] });
		assert.equal(await a.closed, CLOSE.updateNeeded);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM lists").get()!.n, 0);
		// The state the dashboard's Clean up works on is a fixture now (plan 023 closed the frames that
		// wrote it): a confirmed list, and versions retired in the past. A is retired, B retired and
		// deleted, C current, plus an old-style chunk nobody's.
		const year = new Date().getUTCFullYear() - 1, at = (month: number, day = 1) => Date.UTC(year, month, day);
		db.prepare("INSERT INTO lists (device, at) VALUES ('ABCD0001', ?)").run(Date.now());
		const version = db.prepare("INSERT INTO versions (tag, retired_at, deleted) VALUES (?, ?, ?)");
		const claim = db.prepare("INSERT INTO version_chunks (name, tag) VALUES (?, ?)");
		const chunk = db.prepare("INSERT INTO chunks (name, envelope, uploaded_at) VALUES (?, ?, ?)");
		version.run(name(101), at(0, 15), 0);
		claim.run(name(11), name(101)); claim.run(name(12), name(101));
		chunk.run(name(11), bytes("A, part one"), at(0, 15)); chunk.run(name(12), bytes("A, part two"), at(0, 15));
		version.run(name(102), at(1, 10), 1);
		claim.run(name(21), name(102));
		chunk.run(name(21), bytes("B is deleted"), at(1, 10));
		version.run(name(103), null, 0);
		claim.run(name(31), name(103));
		chunk.run(name(31), bytes("C is current"), Date.now());
		chunk.run(name(1), bytes("old-style"), Date.now());
		assert.deepEqual(await cleanupSizes(v), [
			{ at: at(0, 15), old: "A, part one".length + "A, part two".length, deleted: 0 },
			{ at: at(1, 10), old: 0, deleted: "B is deleted".length },
		]);
		// Only ranges that end by the start of the current period, on the Worker's clock, in the browser's time zone.
		const lastYear = [Date.UTC(year, 0, 1), Date.UTC(year + 1, 0, 1)];
		const refused = { error: "Only past periods can be cleaned up." };
		assert.deepEqual(await cleanupPost(v, { ranges: [[Date.UTC(year, 0, 1), Date.now() + 86_400_000]], zone: "UTC", months: 1 }), refused);
		assert.deepEqual(await cleanupPost(v, { ranges: [[Date.UTC(year, 0, 1), Date.UTC(year + 1, 0, 1) + 1]], zone: "UTC", months: 12 }), refused);
		assert.deepEqual(await cleanupPost(v, { ranges: [lastYear], zone: "Pacific/Kiritimati", months: 12 }), refused); // its year began 14 hours earlier
		assert.deepEqual(await cleanupPost(v, { ranges: [lastYear], zone: "Not/AZone", months: 12 }), { error: "bad time zone" });
		assert.deepEqual(await cleanupPost(v, { ranges: [], zone: "UTC", months: 12 }), refused);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chunks").get()!.n, 5);
		// A bounded amount a request: one of A's two chunks goes, and `more` says ask again.
		assert.deepEqual(await cleanupPost(v, { ranges: [[at(0, 1), at(2, 1)]], zone: "UTC", months: 12, limit: 1 }), { removed: 1, more: true });
		const halfGone = db.prepare("SELECT name FROM chunks WHERE name IN (?, ?)").all(name(11), name(12));
		assert.equal(halfGone.length, 1, "one of A's two chunks went");
		// The rest of last year: what remained of A goes, and B's; C is current, the old-style chunk nobody's.
		assert.deepEqual(await cleanupPost(v, { ranges: [[at(0, 1), at(2, 1)]], zone: "UTC", months: 12 }), { removed: 2, more: false });
		const left = db.prepare("SELECT name FROM chunks").all().map((r) => Buffer.from(r.name as Uint8Array)[0]).sort((x, y) => x! - y!);
		assert.deepEqual(left, [1, 31]);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM version_chunks").get()!.n, 4, "the claims stay: that is how a missing chunk is known later");
	} finally {
		db.close();
	}
});

const DAY = 86_400_000;

test("a retirement the device list has not confirmed yet survives the cleanup run", async () => {
	// The list that confirms retirements is a fixture now (plan 023 closed the mark frames that wrote
	// it): seeded as of last July, so a version retired before it is confirmed and cleaned, and a
	// version retired after it is not the dashboard's to remove yet.
	const { v, a, db } = await snapshotVaultWithDb();
	try {
		const year = new Date().getUTCFullYear() - 1;
		const confirmed = Date.UTC(year, 0, 15), listed = Date.UTC(year, 6, 1), unconfirmed = Date.UTC(year, 11, 1);
		db.prepare("INSERT INTO lists (device, at) VALUES ('ABCD0001', ?)").run(listed);
		const version = db.prepare("INSERT INTO versions (tag, retired_at, deleted) VALUES (?, ?, 0)");
		const claim = db.prepare("INSERT INTO version_chunks (name, tag) VALUES (?, ?)");
		const chunk = db.prepare("INSERT INTO chunks (name, envelope, uploaded_at) VALUES (?, ?, ?)");
		version.run(name(101), confirmed);
		claim.run(name(11), name(101)); chunk.run(name(11), bytes("confirmed gone"), confirmed);
		version.run(name(102), unconfirmed);
		claim.run(name(21), name(102)); chunk.run(name(21), bytes("not confirmed yet"), unconfirmed);
		assert.deepEqual(await cleanupSizes(v), [{ at: confirmed / 900_000 * 900_000, old: "confirmed gone".length, deleted: 0 }]);
		assert.deepEqual(await cleanupPost(v, { ranges: [[Date.UTC(year, 0, 1), Date.UTC(year + 1, 0, 1)]], zone: "UTC", months: 12 }), { removed: 1, more: false });
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE name = ?").get(name(11))!.n, 0, "the confirmed retirement's chunk went");
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE name = ?").get(name(21))!.n, 1, "the unconfirmed retirement's chunk stays");
	} finally {
		db.close();
		a.ws.close();
	}
});

test("a legacy mark frame closes update-needed, so no device list confirms anything", async () => {
	const { v, a, db } = await snapshotVaultWithDb();
	try {
		a.send(status(1, 0, "0.2.0"));
		await statsUntil(v, (s) => s.devices.some((d) => d.id === "ABCD0001"));
		a.send({ t: "mark", id: 2 | 4 | 16, flags: 2 | 4 | 16, tags: [] });
		assert.equal(await a.closed, CLOSE.updateNeeded);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM lists").get()!.n, 0);
	} finally {
		db.close();
	}
});

test("a device connected for over 30 days still counts as seen lately, for scoped uploads", async () => {
	const { v, tok, a, db } = await snapshotVaultWithDb();
	const b = await connect(v, tok);
	try {
		await b.catchUp(0);
		a.send(status(7, 0, "0.1.5"));
		b.send(status(8, 0, "0.2.0"));
		await statsUntil(v, (s) => s.devices.length === 2);
		db.prepare("UPDATE devices SET last_online = ? WHERE id = 'ABCD0007'").run(Date.now() - 40 * DAY); // a's connection opened long ago
		const names = await fetch(`http://localhost:${PORT}/vault/${v}/names`, { method: "POST", body: new Uint8Array([...tok, ...bytes(JSON.stringify({ device: "ABCD0008" }))]) });
		assert.equal(((await names.json()) as { scoped: boolean }).scoped, false); // a runs 0.1.5
		// What it can no longer do is retire versions: its mark frames close.
		b.send({ t: "mark", id: 2, flags: 2, tags: [name(101)] });
		assert.equal(await b.closed, CLOSE.updateNeeded);
	} finally {
		db.close();
		a.ws.close();
	}
});

test("a full list's dating no longer exists: every mark frame closes update-needed", async () => {
	const { a, db } = await snapshotVaultWithDb();
	try {
		a.send(status(1, 0, "0.2.0"));
		a.send({ t: "mark", id: 2 | 16, flags: 2 | 16, tags: [name(103)] });
		assert.equal(await a.closed, CLOSE.updateNeeded);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM lists").get()!.n, 0);
	} finally {
		db.close();
	}
});

test("deleting a vault takes its token; then its devices are told 4004, it can't be created again, and only a tombstone is left", async () => {
	const v = vault(), tok = token(), home = `http://localhost:${PORT}`;
	const a = await connect(v, tok), b = await connect(v, tok);
	await a.catchUp(0);
	await b.catchUp(0);
	a.send(status(1));
	await statsUntil(v, (s) => s.devices.length === 1);
	const post = (what: string, body: Uint8Array) => fetch(`${home}/vault/${v}/${what}`, { method: "POST", body }).then((r) => r.status);
	for (const wrong of [token(), new Uint8Array(0), new Uint8Array([...tok, 0])]) assert.equal(await post("delete", wrong), 401);
	assert.equal(await post("delete", tok), 200);
	assert.equal(await a.closed, CLOSE.deleted);
	assert.equal(await b.closed, CLOSE.deleted);
	// Not asked for an owner code, and a fresh one doesn't bring it back, with the old token or a new one.
	for (const t of [tok, token()]) assert.equal(await (await connect(v, t, await OWNER!())).closed, CLOSE.deleted);
	const bare = await connect(v);
	bare.send({ t: "hello", token: tok });
	assert.equal(await bare.closed, CLOSE.deleted);
	assert.equal(await post("delete", tok), 410);
	assert.equal(await post("names", new Uint8Array([...tok, ...bytes("{}")])), 410);
	assert.deepEqual({ ...(await stats(home, v)), bytes: 0 }, { bytes: 0, requestsToday: 0, rowsWrittenToday: 0, history: [], lastActivity: null, unidentifiedUpdateAt: null, name: "", deleted: true, devices: [], settings: { snapshots: null, historyBackup: null }, snapshots: [], historyCopies: { copies: 0, bytes: 0 } });
});

test("history expiry has an index on its time, so it doesn't scan the table", async () => {
	const { a, db } = await snapshotVaultWithDb();
	assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'history_at'").get());
	db.close();
	a.ws.close();
});

test("delete and names read at most a small body before checking the token", async () => {
	const v = vault(), tok = token();
	const a = await connect(v, tok);
	await a.catchUp(0);
	for (const path of ["delete", "names"]) {
		// A body that never ends: answered after the first bytes, not read to the end.
		// Announces 1 GB and sends only the start: answered without waiting for the rest.
		const status = await new Promise<number | undefined>((resolve, reject) => {
			const req = request({ port: PORT, host: "localhost", method: "POST", path: `/vault/${v}/${path}`, agent: false, headers: { "content-length": String(1 << 30) } });
			const timer = setTimeout(() => (req.destroy(), resolve(undefined)), 10_000);
			req.on("response", (res) => (clearTimeout(timer), req.destroy(), resolve(res.statusCode)));
			req.on("error", (err) => (clearTimeout(timer), reject(err)));
			req.write(new Uint8Array(64 * 1024));
		});
		assert.equal(status, 401);
	}
	const big = await fetch(`http://localhost:${PORT}/vault/${v}/names`, { method: "POST", body: new Uint8Array([...tok, ...bytes(JSON.stringify({ vault: "x".repeat(1100) }))]) });
	assert.equal(big.status, 413);
	a.ws.close();
});

test("a request for a vault that doesn't exist leaves no storage behind", async () => {
	const directory = join(dev.persistDir, "v3/do/ownsync-Vault");
	const existing = new Set(readdirSync(directory));
	const v = vault();
	assert.equal((await fetch(`http://localhost:${PORT}/vault/${v}/names`, { method: "POST", body: new Uint8Array(40) })).status, 401);
	assert.equal((await fetch(`http://localhost:${PORT}/vault/${v}/history/list`, { method: "POST", body: new Uint8Array(48) })).status, 401);
	const bare = await connect(v);
	bare.send({ t: "fetch", from: 0 });
	assert.deepEqual(await bare.records(), { got: [], recovery: "" });
	bare.send({ t: "hello", token: token() }); // no owner code
	assert.equal(await bare.closed, CLOSE.notOwner);
	for (const file of readdirSync(directory).filter((f) => f.endsWith(".sqlite") && !existing.has(f))) {
		const db = new DatabaseSync(join(directory, file));
		const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%'").all();
		db.close();
		assert.deepEqual(tables, []);
	}
});

async function tablePeer(v: string, tok: Uint8Array, migrated: boolean) {
	const peer = await connect(v, tok);
	peer.send({ t: "table" });
	assert.deepEqual(await peer.next(), { t: "format", table: migrated });
	return peer;
}

test("packed genesis streams across frame and length boundaries", async () => {
	const row = { file: doc(1), version: null, pathkey: name(2), seq: 1, deleted: null, record: new Uint8Array(GENESIS_PART_BYTES + 1) };
	const frames = [1, 2].map(seq => ({ t: "stageRow" as const, expectedChunks: null, row: { ...row, seq } }));
	const parts = await Array.fromAsync(packGenesis(frames));
	assert.equal(parts.length, 3);
	assert.equal(await estimateGenesis([frames[0]!, {...frames[1]!, dateAtCommit: true}]), genesisWrites(1,1,parts.length));
	assert.ok(parts.every(p => p.length <= GENESIS_PART_BYTES));
	assert.deepEqual([...unpackGenesis([parts[0]!.slice(0, 1), parts[0]!.slice(1), ...parts.slice(1)])], frames);
	assert.throws(() => [...unpackGenesis(parts.slice(0, -1))], /truncated/);
});

test("a table-negotiated session cannot stage or commit a migration without an estimate", async () => {
	const v = vault(), tok = token();
	let a = await tablePeer(v, tok, false);
	try {
		const rows = function* () {
			for (let seq = 1; seq <= 3; seq++) yield { t: "stageRow" as const, expectedChunks: null, row: { file: doc(seq), version: null, pathkey: name(seq), seq, deleted: null, record: bytes("sealed") } };
		};
		for (const f of rows()) {
			// stageRow stays a gate refusal: rows belong inside staged parts.
			a.send(f);
			assert.equal(await a.closed, CLOSE.updateNeeded, f.t);
			const b = await tablePeer(v, tok, false);
			a.ws.close();
			a = b;
		}
		// The migration frames reach their handlers, which still demand an estimate first.
		a.send({ t: "stagePart", part: 1, data: Uint8Array.of(0) });
		assert.deepEqual(await a.next(), { t: "migrationFailed", reason: "migration estimate required before staging" });
		a.send({ t: "genesis", base: 0, rows: 1 });
		assert.deepEqual(await a.next(), { t: "migrationFailed", reason: "migration estimate required before staging" });
		// Nothing was staged or installed: a fresh session still hears the vault is unmigrated.
		const fresh = await tablePeer(v, tok, false);
		fresh.ws.close();
	} finally {
		a.ws.close();
	}
});

test("a migration estimate is answered with a budget; staging without one stages nothing", async () => {
	const { v, tok, a: legacy, db } = await snapshotVaultWithDb();
	const a = await tablePeer(v, tok, false);
	try {
		a.send({ t: "migrationEstimate", writes: 1 });
		assert.deepEqual(await a.next(), { t: "migrationBudget", allowed: true });
		// A session without an estimate stages nothing: its parts are refused with a reply, not stored.
		const b = await tablePeer(v, tok, false);
		b.send({ t: "stagePart", part: 1, data: Uint8Array.of(0) });
		assert.deepEqual(await b.next(), { t: "migrationFailed", reason: "migration estimate required before staging" });
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM genesis_parts").get()!.n, 0);
		// Legacy sync is what the refusal says it is: the vault's ordinary writes still close.
		const writer = await connect(v, tok);
		writer.send({ t: "publish", id: 1, doc: doc(1), envelope: bytes("still on legacy sync") });
		assert.equal(await writer.closed, CLOSE.updateNeeded);
		writer.ws.close();
		b.ws.close();
	} finally { db.close(); a.ws.close(); legacy.ws.close(); }
});

test("a failed genesis leaves no partial table and no failure marker", async () => {
	const { v, tok, a: legacy, db } = await snapshotVaultWithDb();
	const a = await tablePeer(v, tok, false);
	try {
		a.send({ t: "migrationEstimate", writes: genesisWrites(0, 0, 0) });
		assert.deepEqual(await a.next(), { t: "migrationBudget", allowed: true });
		a.send({ t: "genesis", base: 0, rows: 2 }); // two rows it never staged
		assert.deepEqual(await a.next(), { t: "migrationFailed", reason: "incomplete genesis" });
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM attachments").get()!.n, 0);
		assert.equal(db.prepare("SELECT value FROM settings WHERE key='attachmentTable'").get(), undefined);
		assert.notEqual((await (await fetch(`http://localhost:${PORT}/test-stats/${v}`)).json()).migration, "failedToday");
	} finally { db.close(); a.ws.close(); legacy.ws.close(); }
});

test("a returning connection finds nothing to reclaim: unstimated staging stages nothing", async () => {
	const { v, tok, a: legacy, db } = await snapshotVaultWithDb();
	const a = await tablePeer(v, tok, false), b = await tablePeer(v, tok, false);
	try {
		for (const peer of [a, b]) {
			peer.send({ t: "stagePart", part: 1, data: Uint8Array.of(0) });
			assert.deepEqual(await peer.next(), { t: "migrationFailed", reason: "migration estimate required before staging" });
		}
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM genesis_parts").get()!.n, 0);
		const c = await tablePeer(v, tok, false);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM genesis_parts").get()!.n, 0);
		c.ws.close();
	} finally { db.close(); legacy.ws.close(); }
});

test("an unstimated genesis fails without installing, whatever its head or row count", async () => {
	const v = vault(), tok = token();
	const legacy = await connect(v, tok), a = await tablePeer(v, tok, false), b = await tablePeer(v, tok, false);
	try {
		await legacy.catchUp(0);
		a.send({ t: "genesis", base: 0, rows: 1 });
		assert.deepEqual(await a.next(), { t: "migrationFailed", reason: "migration estimate required before staging" });
		b.send({ t: "genesis", base: 0, rows: 0 });
		assert.deepEqual(await b.next(), { t: "migrationFailed", reason: "migration estimate required before staging" });
		// An old device's read still works: every legacy session is a moveReader now, in everything but name.
		const old = await connect(v, tok);
		assert.deepEqual((await old.catchUp(0)).got, []);
		old.ws.close();
	} finally { for (const x of [a, b, legacy]) x.ws.close(); }
});

test("a kept hello reclaims abandoned genesis parts and preserves a live session's", async () => {
	// Staging is refused now (plan 023 Phase 1), so the parts are a fixture — orphan sessions and one
	// belonging to the peer that still holds the table. The reclaim itself runs on every kept hello.
	const { v, tok, a: legacy, db } = await snapshotVaultWithDb();
	const peer = await tablePeer(v, tok, false);
	try {
		const [live] = (await (await fetch(`http://localhost:${PORT}/test-sessions/${v}`)).json()) as (string | undefined)[];
		assert.ok(live, "the table-negotiated peer holds a live session id");
		const part = db.prepare("INSERT INTO genesis_parts (session, part, data) VALUES (?, ?, ?)");
		part.run("orphan-one", 1, bytes("abandoned"));
		part.run("orphan-two", 1, bytes("abandoned"));
		part.run(live, 1, bytes("still staging"));
		const newcomer = await connect(v, tok);
		await newcomer.catchUp(0); // its hello runs the reclaim
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM genesis_parts WHERE session != ?").get(live)!.n, 0, "the orphans went");
		assert.deepEqual(db.prepare("SELECT part, lower(hex(data)) AS data FROM genesis_parts WHERE session = ?").all(live).map((r) => ({ ...r })),
			[{ part: 1, data: Buffer.from(bytes("still staging")).toString("hex") }]);
		newcomer.ws.close();
	} finally { db.close(); legacy.ws.close(); peer.ws.close(); }
});


test("set, del and restore frames close update-needed: the table's CAS is the engine's now", async () => {
	const { v, tok, a: legacy, db } = await snapshotVaultWithDb();
	const a = await tablePeer(v, tok, false);
	try {
		a.send({ t: "set", req: doc(1), file: doc(3), base: null, expectedChunks: null, version: null, pathkey: name(1), record: bytes("independently created note") });
		assert.equal(await a.closed, CLOSE.updateNeeded);
		const b = await tablePeer(v, tok, false);
		b.send({ t: "del", req: doc(2), file: doc(3), base: 1 });
		assert.equal(await b.closed, CLOSE.updateNeeded);
		const c = await tablePeer(v, tok, false);
		c.send({ t: "restore", req: doc(3), file: doc(3), base: 1, expectedChunks: null, pathkey: name(1), record: bytes("sealed") });
		assert.equal(await c.closed, CLOSE.updateNeeded);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM attachments").get()!.n, 0);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM attachment_answers").get()!.n, 0);
		// What the same vault's sessions can still do: read, and report a device.
		const reader = await connect(v, tok);
		reader.send({ t: "table" });
		assert.deepEqual(await reader.next(), { t: "format", table: false });
		reader.send(status(11, 0, "0.2.7"));
		await statsUntil(v, (s) => s.devices.some((d) => d.id === "ABCD000B"));
		reader.ws.close();
	} finally { db.close(); legacy.ws.close(); }
});


test("table CAS writes close update-needed; a 0.2.6-status device is marked update-needed on its refusal", async () => {
	const { v, tok, a: legacy, db } = await snapshotVaultWithDb();
	const a = await tablePeer(v, tok, false);
	try {
		const monitor = await connect(v + "?multipart&deviceUpdates", tok);
		try {
			monitor.send({t:"table"}); assert.equal((await monitor.next()).t,"multipart"); assert.equal((await monitor.next()).t,"format");
			a.send(status(9, 0, "0.2.6"));
			const reason = new Promise<string>(resolve => a.ws.addEventListener("close", event => resolve((event as CloseEvent).reason), {once:true}));
			a.send({ t: "del", req: doc(5), file: doc(1), base: 2 });
			assert.equal(await a.closed, CLOSE.updateNeeded);
			assert.equal(await reason, "update needed"); // the legacy close, not the attachment-deletion one
			assert.equal((await stats("http://localhost:"+PORT, v)).devices.find(d => d.id === "ABCD0009")?.updateNeeded, true);
			const warning = {t:"deviceUpdateNeeded",id:Uint8Array.of(0xab,0xcd,0,9),needed:true};
			assert.deepEqual(await monitor.next(),warning);
			const names = async () => (await (await fetch("http://localhost:"+PORT+"/vault/"+v+"/names", {
				method:"POST", body:Buffer.concat([tok,bytes("{}")])})).json() as {updateNeeded:string[]}).updateNeeded;
			assert.deepEqual(await names(), ["ABCD0009"]);
			monitor.send(status(9,0,"0.2.7"));
			assert.deepEqual(await monitor.next(), {...warning,needed:false});
			assert.deepEqual(await names(), []);
		} finally { monitor.ws.close(); }
		// The rest of the CAS family closes the same way.
		for (const f of [
			{ t: "vput", tag: name(10), name: name(20), envelope: bytes("chunk") },
			{ t: "reseal", req: doc(14), file: doc(1), base: 1, record: bytes("sealed tombstone") },
			{ t: "forget", req: doc(1) },
		] as ClientFrame[]) {
			const b = await tablePeer(v, tok, false);
			b.send(f);
			assert.equal(await b.closed, CLOSE.updateNeeded, f.t);
		}
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM attachment_answers").get()!.n, 0);
	} finally { db.close(); legacy.ws.close(); }
});


test("scoped declarations are the engine's now: vput and set close update-needed", async () => {
	const peer = await tablePeer(vault(), token(), false);
	try {
		peer.send({ t: "vput", tag: name(3), name: name(1), envelope: bytes("a") });
		assert.equal(await peer.closed, CLOSE.updateNeeded);
	} finally { peer.ws.close(); }
});

test("an unstimated genesis fails before any scoped or tombstone check", async () => {
	const { v, tok, a: old, db } = await snapshotVaultWithDb();
	const peer = await tablePeer(v, tok, false);
	try {
		peer.send({ t: "genesis", base: 0, rows: 4 });
		assert.deepEqual(await peer.next(), { t: "migrationFailed", reason: "migration estimate required before staging" });
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM attachments").get()!.n, 0);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM genesis_parts").get()!.n, 0);
		old.ws.close();
	} finally { db.close(); peer.ws.close(); }
});


test("a legacy del closes update-needed; since on an unmigrated vault still wants the table", async () => {
	const { v, tok, a: legacy, db } = await snapshotVaultWithDb();
	const peer = await tablePeer(v, tok, false);
	try {
		peer.send({ t: "del", req: doc(2), file: doc(1), base: 1, record: bytes("sealed deletion") });
		assert.equal(await peer.closed, CLOSE.updateNeeded);
		const reader = await tablePeer(v, tok, false);
		reader.send({ t: "since", after: 0 });
		assert.equal(await reader.closed, CLOSE.badMessage); // the vault never migrated: no attachment table
		reader.ws.close();
	} finally { db.close(); legacy.ws.close(); peer.ws.close(); }
});

test("since pages a seeded migrated table and resumes after the reader changes a row between pages", async () => {
	// The table's rows are a fixture now (plan 023 closed the CAS writes that made them), and the
	// migrated marker is seeded before the Worker's object is evicted, so the next construction reads
	// it back: a vault moved to the attachment-table era, serving the kept `since` reader.
	const directory = join(dev.persistDir, "v3/do/ownsync-Vault");
	const existing = new Set(readdirSync(directory));
	const v = vault(), tok = token();
	const creator = await connect(v, tok);
	try {
		await creator.catchUp(0);
	} finally {
		creator.ws.close();
		await creator.closed;
	}
	const [file] = readdirSync(directory).filter((f) => /^[0-9a-f]{64}\.sqlite$/.test(f) && !existing.has(f));
	assert.ok(file);
	const key = (i: number) => { const id = doc(0); new DataView(id.buffer).setUint32(0, i); return id; };
	const count = 402;
	// Workerd's storage transaction can briefly hold the lock after a socket response.
	const db = new DatabaseSync(join(directory, file));
	try {
		db.exec("PRAGMA busy_timeout = 5000");
		db.exec("INSERT INTO settings (key, value) VALUES ('attachmentTable', 1)");
		const ins = db.prepare("INSERT INTO attachments(file, version, pathkey, record, deleted, seq) VALUES (?, ?, ?, ?, NULL, ?)");
		for (let i = 1; i <= count; i++) {
			const pathkey = name(0);
			new DataView(pathkey.buffer).setUint32(0, i);
			ins.run(key(i), name(1), pathkey, bytes("sealed"), i);
		}
	} finally { db.close(); }
	await fetch(`http://localhost:${PORT}/test-evict/${v}`, { method: "POST" });
	const peer = await tablePeer(v, tok, true);
	try {
		peer.send({ t: "since", after: 0 });
		let last = 0;
		for (;;) {
			const f = await peer.next();
			if (f.t === "tableMore") { assert.equal(f.seq, last); break; }
			assert.equal(f.t, "row"); if (f.t === "row") assert.equal(f.row.seq, ++last);
		}
		// The reader changes a row between pages: the deletion the CAS write would have staged, seeded
		// as the same new-seq row it produced, on the file the first page already delivered.
		const db2 = new DatabaseSync(join(directory, file));
		try {
			db2.exec("PRAGMA busy_timeout = 5000");
			db2.prepare("UPDATE attachments SET deleted = ?, record = ?, seq = ? WHERE file = ?").run(Date.now(), bytes("sealed deletion"), count + 1, key(1));
		} finally { db2.close(); }
		peer.send({ t: "since", after: last });
		for (let i = last + 1; i <= count + 1; i++) {
			const f = await peer.next();
			assert.equal(f.t === "row" && f.row.seq, i);
		}
		assert.deepEqual(await peer.next(), { t: "tableSynced", seq: count + 1 });
	} finally { peer.ws.close(); }
});


test("the multipart reply says off on a legacy vault; its handshake and update frames close update-needed", async () => {
	const v = vault(), tok = token();
	// A ?multipart import reader still gets its negotiation answer: the frame is kept.
	const a = await connect(v + "?multipart&deviceUpdates", tok);
	a.send({ t: "table" });
	assert.deepEqual(await a.next(), { t: "multipart", enabled: false });
	assert.deepEqual(await a.next(), { t: "format", table: false });
	for (const f of [
		{ t: "enableMultipart" },
		{ t: "stageUpdate", index: 0, envelope: bytes("part") },
		{ t: "finishUpdate", count: 1, doc: doc(1), base: 0, publish: null },
	] as ClientFrame[]) {
		const b = await connect(v + "?multipart", tok);
		b.send(f);
		assert.equal(await b.closed, CLOSE.updateNeeded, f.t);
	}
	a.ws.close();
});


test("a legacy device that disconnects or leaves changes no negotiation state; its upload frames close update-needed", async () => {
	for (const exit of ["close", "leave"]) {
		const {v,tok,a:legacy,db} = await snapshotVaultWithDb();
		const old = await tablePeer(v,tok,false);
		let modern: Awaited<ReturnType<typeof connect>> | undefined;
		try {
			old.send(status(9,0,"0.2.6"));
			await statsUntil(v,s => s.devices.some(d => d.id === "ABCD0009"));
			modern = await connect(v+"?multipart&deviceUpdates",tok);
			modern.send({t:"table"});
			assert.deepEqual(await modern.next(),{t:"multipart",enabled:false});
			assert.deepEqual(await modern.next(),{t:"format",table:false});
			// The waiting list is unreachable now: enableMultipart itself closes.
			modern.send({t:"enableMultipart"});
			assert.equal(await modern.closed, CLOSE.updateNeeded);
			modern = undefined;
			if (exit === "close") {
				old.ws.close(); await old.closed;
			} else {
				const home = "http://localhost:"+PORT, device = Uint8Array.of(0xab,0xcd,0,9);
				const proof = createHmac("sha256", createHash("sha256").update(tok).digest())
					.update("ownsync/v1/leave\0"+home+"\0").update(Buffer.from(v,"hex")).update(device).digest();
				const reply = await fetch(home+"/vault/"+v+"/leave", {method:"POST",body:Buffer.concat([proof,device])});
				assert.equal(reply.status, 200);
			}
			// The exit itself is uneventful: a fresh reader still negotiates the same off answer.
			const fresh = await connect(v+"?multipart",tok);
			fresh.send({t:"table"});
			assert.deepEqual(await fresh.next(),{t:"multipart",enabled:false});
			assert.deepEqual(await fresh.next(),{t:"format",table:false});
			fresh.ws.close();
		} finally { db.close(); modern?.ws.close(); old.ws.close(); legacy.ws.close(); }
	}
});


test("an unidentified 4005 records and announces the first authenticated refusal of each UTC day", async () => {
	const {v, tok, a, db} = await snapshotVaultWithDb();
	a.ws.close(); await a.closed;
	const home = "http://localhost:"+PORT;
	const monitor = await connect(v+"?multipart&deviceUpdates", tok);
	try {
		monitor.send({t:"table"});
		assert.deepEqual(await monitor.next(), {t:"multipart",enabled:false});
		assert.deepEqual(await monitor.next(), {t:"format",table:false});
		const names = async () => (await (await fetch(home+"/vault/"+v+"/names", {
			method:"POST", body:Buffer.concat([tok,bytes("{}")])
		})).json()) as {unidentifiedUpdateAt:number|null;updateNeeded:string[]};
		// An unidentified session's refused write is what the gate closes on now.
		const refused = async () => {
			const writer = await connect(v, tok);
			writer.send({ t: "publish", id: 1, doc: doc(1), envelope: bytes("x") });
			assert.equal(await writer.closed, CLOSE.updateNeeded);
		};
		assert.equal(await (await connect(v, token())).closed, CLOSE.unauthorized);
		assert.equal((await names()).unidentifiedUpdateAt, null);
		assert.equal((await stats(home,v)).unidentifiedUpdateAt, null);
		let previous = 0;
		for (let i = 0; i < 2; i++) {
			await refused();
			const report = await names(), at = report.unidentifiedUpdateAt;
			assert.ok(at !== null && Number.isSafeInteger(at) && at > previous);
			assert.deepEqual(report.updateNeeded, []);
			assert.deepEqual(await monitor.next(), {t:"unidentifiedUpdate",at});
			const overview = await stats(home,v);
			assert.equal(overview.unidentifiedUpdateAt, at);
			const dashboard = (await ownerOverview(home)).vaults.find(vault => vault.id === v);
			assert.equal(dashboard?.unidentifiedUpdateAt, at);
			assert.deepEqual(overview.devices, []);
			previous = at;
			await refused();
			assert.equal((await names()).unidentifiedUpdateAt, at, "dismissal survives repeated refusals on the same UTC day");
			if (!i) {
				const yesterday = new Date(at);
				yesterday.setUTCDate(yesterday.getUTCDate() - 1);
				db.prepare("UPDATE settings SET value=? WHERE key='unidentifiedUpdateAt'").run(yesterday.getTime());
			}
		}
		assert.equal(await (await connect(v, token())).closed, CLOSE.unauthorized);
		assert.equal((await names()).unidentifiedUpdateAt, previous);
		assert.equal((await fetch(home + "/vault/" + v + "/delete", { method: "POST", body: tok })).status, 200);
		assert.equal((await stats(home, v)).unidentifiedUpdateAt, null);
	} finally { monitor.ws.close(); db.close(); }
});
