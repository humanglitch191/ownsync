import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_BACKOFF_MS } from "../src/dailyLimit";
import * as Y from "yjs";
import { hex, tableFileId, unhex } from "../../protocol/ownsync";
import { LegacyProjection, legacyBases } from "../src/core/table/migration";
import type { Entry, Ref, Store } from "../src/core/ports";
import type { Local, Row } from "../src/core/table/device";

const key = new Uint8Array(32);
const id = (n: number) => n.toString(16).padStart(16, "0");
const ref = (n: number): Ref => ({ h: n.toString(16).padStart(64, "0"), n, u: id(n), c: [] });
const versionDoc = (...refs: Ref[]) => {
	const doc = new Y.Doc();
	doc.getArray<Ref>("v").push(refs);
	return doc;
};
const entry = (doc: string, data: Uint8Array): Entry => ({ doc, kind: "update", data });

test("stored genesis preserves legacy names, collapses equal versions and retains each deleted version", async () => {
	const index = new Y.Doc(), notes = index.getMap("notes");
	notes.set(id(1), { p: "a.bin" }); notes.set(id(2), { p: "a.bin" });
	notes.set(id(3), { p: "removed", d: "AA==", t: 9 }); notes.set(id(4), { p: "empty", d: "AA==", t: 7 });
	notes.set(id(5), { p: "text.md" });
	const projection = new LegacyProjection();
	projection.applyIndex(entry("index", Y.encodeStateAsUpdate(index)));
	const docs = [versionDoc(ref(6), ref(6), ref(7)), versionDoc(ref(8)), versionDoc(ref(9), ref(10))];
	for (const [i, d] of docs.entries()) projection.applyDocument(entry(id(i + 1), Y.encodeStateAsUpdate(d)));
	const rows: Row[] = [];
	for await (const row of projection.rows(key)) rows.push(row);
	assert.equal(rows.length, 5);
	assert.equal(rows[0]!.path, "a.bin");
	assert.equal(rows[1]!.file, hex(await tableFileId(key, unhex(id(7)))));
	assert.match(rows[1]!.path, /^a \(conflict [a-f0-9]{6}\)\.bin$/);
	assert.equal(rows[2]!.path, "a (conflict 000000).bin");
	assert.deepEqual(rows.slice(3).map(r => [r.deleted, r.bytes.h]), [[9, ref(9).h], [9, ref(10).h]]);
	assert.equal(new Set(rows.map(r => r.file)).size, 5);
	projection.close(); index.destroy(); for (const d of docs) d.destroy();
});

test("handoff takes only confirmed byte and path baselines, including a pending deletion", async () => {
	const index = new Y.Doc(), notes = index.getMap("notes"), changes: Uint8Array[] = [];
	const dead = versionDoc(ref(4));
	for (let n = 1; n <= 4; n++) notes.set(id(n), { p: id(n) });
	index.on("update", u => changes.push(u));
	notes.set(id(1), { p: "renamed" });
	notes.set(id(4), { p: id(4), d: Buffer.from(Y.encodeStateVector(dead)).toString("base64"), t: 10 });
	const values = new Map<string, unknown>([
		["index", Y.encodeStateAsUpdate(index)], ["out:1", entry("index", Y.mergeUpdates(changes))],
		["out:2", entry(id(3), Y.encodeStateAsUpdate(dead))], ["state:" + id(4), Y.encodeStateAsUpdate(dead)],
		["up:" + id(2), { ref: ref(7), base: ref(2).h }],
	]);
	for (let n = 1; n <= 4; n++) values.set("note:" + id(n), { diskPath: n === 4 ? undefined : n === 1 ? "renamed" : id(n), baseHash: ref(7).h });
	const store: Store = {
		async get<T>(k: string) { return values.get(k) as T; },
		async list<T>(p: string) { return [...values].filter(([k]) => k.startsWith(p)) as [string, T][]; },
		async commit() { assert.fail("handoff must be committed by the caller"); }
	};
	const puts = await legacyBases(store, key);
	const local = async (n: number) => puts.get("table/local/" + hex(await tableFileId(key, unhex(id(n))))) as Local;
	assert.equal((await local(1)).base.path, undefined);
	assert.deepEqual((await local(2)).base, { path: id(2), bytes: { h: ref(2).h } });
	assert.equal((await local(3)).base.bytes, undefined);
	assert.equal((await local(4)).removed, true);
	assert.equal((await local(4)).base.bytes?.h, ref(4).h);
	index.destroy(); dead.destroy();
});

test("genesis dates undated tombstones at commit and preserves a replaced split version under a deterministic ID", async () => {
	for (const splitChild of [false, true]) {
		const index = new Y.Doc(), notes = index.getMap("notes"), projection = new LegacyProjection();
		notes.set(id(1), splitChild ? { p: "a.bin" } : { p: "a.bin", d: "AA==" });
		const parent = versionDoc(ref(4), ref(5)), child = versionDoc(ref(6));
		if (splitChild) notes.set(id(5), { p: "child.bin" });
		projection.applyIndex(entry("index", Y.encodeStateAsUpdate(index)));
		projection.applyDocument(entry(id(1), Y.encodeStateAsUpdate(parent)));
		if (splitChild) projection.applyDocument(entry(id(5), Y.encodeStateAsUpdate(child)));
		const rows = [];
		for await (const row of projection.rows(key)) rows.push(row);
		if (splitChild) {
			assert.equal(rows.find(r => r.bytes.h === ref(6).h)!.file, hex(await tableFileId(key, unhex(id(5)))));
			const replaced = rows.find(r => r.bytes.h === ref(5).h)!;
			assert.equal(replaced.dateAtCommit, true);
			assert.equal(replaced.file, hex(await tableFileId(key, unhex(id(5) + id(5)))));
		} else assert.ok(rows.every(r => r.dateAtCommit));
		projection.close(); parent.destroy(); child.destroy(); index.destroy();
	}
});

test("private backup and guarded installation preserve racing saves across restart", async () => {
	const { TableDisk } = await import("../src/tableDisk");
	const { attachmentFs } = await import("./table-fs");
	for (const race of ["before", "after", "both", "crash"] as const) {
		const { fs, store, files, bytes } = attachmentFs();
		const text = (s: string) => new TextEncoder().encode(s).buffer;
		const hash = async (b: Uint8Array) => new TextDecoder().decode(b);
		const open = () => new TableDisk(fs, store, ".private/scratch", p => !p.startsWith("."), hash, async () => "abcdef");
		const disk = open(), copy = fs.copy;
		await fs.writeBinary("x", text("agreed")); await disk.writeTemp(new Uint8Array(text("remote")));
		fs.copy = async (from, to) => {
			if (from !== "x") return copy(from, to);
			if (race === "before" || race === "both") await fs.writeBinary(from, text("first save"));
			await copy(from, to);
			if (race === "after" || race === "both") await fs.writeBinary(from, text("second save"));
			if (race === "crash") throw new Error("killed after backup");
		};
		if (race === "crash") await assert.rejects(disk.installTemp("x", "agreed"), /killed/);
		else assert.equal(await disk.installTemp("x", "agreed"), false);
		await open().discardTemp();
		assert.equal(await hash(bytes("x")), race === "crash" ? "remote" : race === "before" ? "first save" : "second save");
		if (race === "both") assert.equal(await hash(bytes("x (conflict abcdef)")), "first save");
		assert.ok([...files.keys()].every(p => !p.startsWith(".")));
	}
});

for (const recovery of ["discardTemp", "restoreDisplaced"] as const) {
	test(recovery + " discards an interrupted private copy only when its visible source survives", async () => {
		const { TableDisk } = await import("../src/tableDisk");
		const { attachmentFs } = await import("./table-fs");
		const encode = (s: string) => new TextEncoder().encode(s);
		const decode = (b: Uint8Array) => new TextDecoder().decode(b);
		for (const kind of ["install", "move"]) for (const original of ["present", "changed", "missing"]) {
			const {fs, store, files, bytes} = attachmentFs();
			const path = kind === "install" ? "Draft.md" : "Photo.png";
			const open = () => new TableDisk(fs, store, ".private", p => !p.startsWith("."), async b => decode(b), async () => "abcdef");
			const disk = open(), copy = fs.copy;
			const full = "original contents", partial = "origi";
			await fs.writeBinary(path, encode(full).buffer);
			await disk.writeTemp(encode("remote"));
			fs.copy = async (from, to) => {
				if (from !== path) return copy(from, to);
				await fs.writeBinary(to, encode(partial).buffer);
				throw new Error("interrupted during backup");
			};
			await assert.rejects(kind === "install" ? disk.installTemp(path, full) : disk.moveIf(path, "Renamed.png", full), /interrupted during backup/);
			fs.copy = copy;
			if (original === "missing") await fs.remove(path);
			if (original === "changed") await fs.writeBinary(path, encode("newer save").buffer);
			await open()[recovery]();
			assert.deepEqual([...files.keys()], [path], `${kind}, ${original}`);
			assert.equal(decode(bytes(path)), original === "missing" ? partial : original === "changed" ? "newer save" : full);
			assert.equal((await store.list("table/fs")).length, 0);
		}
	});
}

test("a notes-only device catches up across its excluded config path without touching disk", async () => {
	const { TableSync } = await import("../src/tableSync");
	const { attachmentFs } = await import("./table-fs");
	const { store } = attachmentFs();
	const keys = { vmk: key, epoch: 0, vaultId: new Uint8Array(16), me: { id: new Uint8Array(16) },
		keyFor: () => key, state: {} } as unknown as import("../src/keys").VaultKeys;
	const table = new TableSync(store, keys, new Proxy({} as import("../src/core/table/disk").DiskPort, {
		get() { assert.fail("notes-only device accessed disk"); }
	}), path => !path.startsWith("my-config/"), false, 20 * 2**20, () => {});
	await table.connect(async () => assert.fail("notes-only device requested chunks"), true);
	const row = { file: "01".repeat(16), bytes: ref(1), path: "my-config/example.bin", mtime: null, seq: 1, deleted: null };
	await table.row(await table.wireRow(row)); await table.ready(1); await table.idle();
	assert.equal((await store.get<{ cursor: number }>("table/meta"))?.cursor, 1);
	assert.equal((await store.get<Row>("table/latest/" + row.file))?.path, row.path);
});

test("the attachment record authenticates live and deleted state, including genesis tombstones", async () => {
	const { TableSync } = await import("../src/tableSync");
	const { Files, Memory } = await import("./table-sim");
	const keys = { vmk: key, epoch: 0, vaultId: key.slice(0,16), me: { id: key.slice(0,16) }, keyFor: () => key, state: {} };
	for (const state of ["live", "deleted", "date at commit"]) {
		const deleted = state === "live" ? null : 123;
		const store = new Memory();
		const table = new TableSync(store, keys as never, new Files(), () => true, false, 0, () => {});
		await table.connect(async () => assert.fail(), true);
		const row = await table.wireRow({ file: "01".repeat(16), path: "a.bin", bytes: ref(1), mtime: null, seq: 1,
			deleted: state === "date at commit" ? null : deleted, dateAtCommit: state === "date at commit" || undefined });
		await table.row({ ...row, deleted });
		await table.row({ ...row, seq: 2, deleted: deleted === null ? 123 : null });
		assert.equal((await store.list<{deleted: number | null}>("table/latest/"))[0]?.[1].deleted, deleted);
		assert.equal((await store.list("table/waiting/")).length, 1);
	}
});

test("the sync driver reports a repeated settlement state and retries on new input", async () => {
	const { TableSync } = await import("../src/tableSync");
	const { Files, Memory } = await import("./table-sim");
	const disk = new Files(), problems: string[] = [];
	const keys = { vmk: key, epoch: 0, vaultId: new Uint8Array(16), me: { id: new Uint8Array(16) },
		keyFor: () => key, state: {} } as unknown as import("../src/keys").VaultKeys;
	const table = new TableSync(new Memory(), keys, disk, () => true, true, 20 * 2**20,
		(_, error) => problems.push(String(error)));
	const install = disk.installTemp.bind(disk);
	disk.installTemp = async () => false;
	const bytes = { ...ref(1), n: 0, h: await table.hash(new Uint8Array()) };
	await table.connect(async () => assert.fail("empty version requested chunks"), true);
	await table.row(await table.wireRow({ file: "01".repeat(16), path: "a.bin", bytes, mtime: null, seq: 1, deleted: null }));
	await table.ready(1); await table.idle();
	assert.equal(problems.length, 1); assert.match(problems[0]!, /settlement repeated a state/);
	assert.equal(disk.files.size, 0);
	disk.installTemp = install;
	await table.event({ kind: "settle" }); await table.idle();
	assert.equal(disk.text("a.bin"), "");
	assert.equal(problems.length, 1);
});

test("two unsent legacy renames carry the first source path through restart and handoff", async () => {
	const { Memory } = await import("./table-sim");
	const store = new Memory(), index = new Y.Doc(), notes = index.getMap("notes"), file = id(1);
	notes.set(file,{p:"original.bin"});
	let from = "original.bin", seq = 0;
	index.on("update", data => store.values.set("out:" + ++seq,{...entry("index",data),renameSources:[[file,from]]}));
	for (const path of ["middle.bin","final.bin"]) {
		notes.set(file,{p:path});
		from = path;
	}
	store.values.set("index",Y.encodeStateAsUpdate(index));
	store.values.set("note:"+file,{diskPath:from,baseHash:ref(2).h});
	index.destroy();
	const puts = await legacyBases(store,key);
	const local = puts.get("table/local/"+hex(await tableFileId(key,unhex(file)))) as Local;
	assert.equal(local.path,"final.bin");
	assert.equal(local.base.path,"original.bin");
});

test("genesis rejects a version without its identity, even when the bytes repeat", async () => {
	const projection = new LegacyProjection(), index = new Y.Doc();
	index.getMap("notes").set(id(1), { p: "broken.bin" });
	const { u, ...invalid } = ref(2);
	const doc = versionDoc(ref(2), invalid as Ref);
	try {
		projection.applyIndex(entry("index", Y.encodeStateAsUpdate(index)));
		projection.applyDocument(entry(id(1), Y.encodeStateAsUpdate(doc)));
		await assert.rejects(async () => { for await (const _ of projection.rows(key)) { /* drain */ } },
			/Missing or invalid legacy version identity at broken.bin/);
	} finally { index.destroy(); doc.destroy(); projection.close(); }
});

test("a failed download retries with unchanged disk and row, including after restart", async () => {
	const { TableDevice, catchUp } = await import("../src/core/table/device");
	const { planDisk, executeIntent } = await import("../src/core/table/disk");
	const { TableDisk } = await import("../src/tableDisk");
	const { attachmentFs } = await import("./table-fs");
	for (const restart of [false, true]) {
		const { fs, store, bytes } = attachmentFs();
		const hash = async (b: Uint8Array) => hex(b);
		const disk = new TableDisk(fs, store, ".private/scratch", p => !p.startsWith("."), hash, async () => "abcdef");
		const data = new Uint8Array([42]);
		const row = { file: id(1), path: "a.png", bytes: { ...ref(1), h: await hash(data) }, mtime: null, seq: 1, deleted: null };
		let attempts = 0, device = await TableDevice.open(store);
		const inputs = { attachments: true, allowed: () => true, maxFileSize: data.length, hash,
			readStage: async () => undefined, fetch: async () => {
				if (++attempts === 1) throw new Error("disconnected");
				return data;
			}, id: () => assert.fail(), stage: async () => assert.fail(), pack: async () => assert.fail(), suffix: async () => assert.fail() };
		await device.change(s => catchUp(s, row));
		await planDisk(device, disk, inputs, { kind: "settle" });
		const failed = new Set<string>();
		assert.equal(await executeIntent(device, disk, inputs, failed), false);
		const second = { ...row, file: id(2), path: "b.png", seq: 2 };
		await device.change(s => catchUp(s, second));
		await planDisk(device, disk, inputs, { kind: "settle" }, failed);
		assert.equal(await device.change(s => s.intent?.file), second.file);
		assert.equal(await executeIntent(device, disk, inputs, failed), true);
		if (restart) device = await TableDevice.open(store);
		await planDisk(device, disk, inputs, { kind: restart ? "startup" : "settle" });
		assert.equal(await executeIntent(device, disk, inputs), true);
		assert.deepEqual(bytes(row.path), data);
		assert.equal(attempts, 3);
	}
});

test("partial genesis names gaps, installs complete notes and leaves the original stream available for repair", async () => {
	const projection = new LegacyProjection(), index = new Y.Doc(), lost = new Y.Doc(), body = new Y.Doc();
	const paths = async (p: LegacyProjection) => {
		const names: string[] = [];
		for await (const {row} of p.noteRows(key,0)) names.push(row.path);
		return names;
	};
	try {
		const notes = index.getMap("notes");
		notes.set(id(1), {p:"healthy.md"});
		notes.set(id(2), {p:"partial.md"});
		notes.set(id(3), {p:"absent.md"});
		projection.applyIndex(entry("index",Y.encodeStateAsUpdate(index)));
		const prefix = new Y.Doc();
		try {
			prefix.getText("t").insert(0,"stored");
			projection.applyDocument(entry(id(1),Y.encodeStateAsUpdate(prefix)));
		} finally { prefix.destroy(); }
		// The stored index entry and the stored body each need an earlier missing clock.
		lost.getMap("notes").set(id(4), {p:"earlier.md"});
		const indexBase = Y.encodeStateVector(lost);
		lost.getMap("notes").set(id(5), {p:"later.md"});
		projection.applyIndex(entry("index",Y.encodeStateAsUpdate(lost,indexBase)));
		body.getText("t").insert(0,"keep");
		const base = Y.encodeStateVector(body);
		body.getText("t").insert(4," both");
		projection.applyDocument(entry(id(2),Y.encodeStateAsUpdate(body,base)));
		const messages = projection.gaps();
		assert.ok(messages.includes("later.md") && messages.includes("partial.md") && messages.includes("absent.md"));
		assert.deepEqual(await paths(projection),["healthy.md"]);
		// The decoder checks the union at the captured head, independent of entry order.
		const repaired = new LegacyProjection();
		try {
			repaired.applyIndex(entry("index",Y.encodeStateAsUpdate(index)));
			repaired.applyDocument(entry(id(2),Y.encodeStateAsUpdate(body,base)));
			repaired.applyDocument(entry(id(2),Y.encodeStateAsUpdate(body)));
			assert.ok(!repaired.gaps().includes("partial.md"));
			assert.deepEqual(await paths(repaired),["partial.md"]);
		} finally { repaired.close(); }
	} finally { projection.close(); index.destroy(); lost.destroy(); body.destroy(); }
});

test("the device reports an over-budget estimate and sends no staged parts or commit", async t => {
	const { importGenesis } = await import("../src/genesis");
	const { decodeClient, encodeServer, genesisWrites } = await import("../../server/src/wire");
	type Frame = import("../../server/src/wire").ServerFrame;
	const sent: string[] = [];
	let estimate: Frame = {t:"migrationBudget", allowed:false};
	let failWrite = false;
	let committed!: () => void;
	class Socket {
		onopen?: () => void;
		onmessage?: (e: { data: ArrayBufferLike }) => void;
		constructor() { queueMicrotask(() => this.onopen?.()); }
		reply(f: Frame) { queueMicrotask(() => this.onmessage?.({ data: encodeServer(f).buffer })); }
		send(packet: Uint8Array) {
			const f = decodeClient(packet); sent.push(f.t);
			if (f.t === "table") this.reply({t:"format", table:false});
			if (f.t === "subscribe") this.reply({t:"synced",seq:0});
			if (f.t === "migrationEstimate") {
				assert.equal(f.writes, genesisWrites(0,0,0));
				this.reply(estimate);
			}
			if (f.t === "genesis") {
				if (failWrite) this.reply({t:"migrationWriteFailed"});
				else { this.reply({t:"format",table:true}); committed(); }
			}
		}
		close() {}
	}
	const original = globalThis.WebSocket;
	globalThis.WebSocket = Socket as unknown as typeof WebSocket;
	t.after(() => { globalThis.WebSocket = original; });
	const keys = { epoch:0, vmk:key, vmks:[key], vaultId:key.slice(0,16), state:{}, token:async () => key };
	const result = await new Promise<unknown>(resolve => importGenesis("ws://localhost",keys as never,
		{ nameKey:async () => key } as never, (_,err) => resolve(err)));
	assert.match(String(result),/paused until the daily limit resets at midnight UTC.*needs 2 writes.*paid plan has no daily write limit/);
	assert.deepEqual(sent,["hello","table","subscribe","subscribe","migrationEstimate"]);

	const {Transport} = await import("../src/transport");
	t.mock.timers.enable({apis:["Date","setTimeout"], now:Date.UTC(2026,10,29,23,59,59,998)});
	const sync = {nameKey: async () => key};
	let paused!: () => void;
	const budgetRefused = new Promise<void>(resolve => { paused = resolve; });
	const link = new Transport("https://worker.example", keys as never, {} as never, {
		attachments:sync as never, onStatus:status => { if (status === "daily limit") paused(); },
		onProblem:() => paused(),
	});
	const primary = {} as WebSocket;
	link["ws"] = primary;
	link["beginGenesis"](primary, sync as never);
	await budgetRefused;
	const attempts = sent.filter(f => f === "migrationEstimate").length;
	t.mock.timers.tick(1);
	assert.equal(link.status,"daily limit");
	t.mock.timers.tick(1);
	assert.equal(link.status,"catching up");
	await new Promise<void>(resolve => { paused = resolve; });
	assert.equal(sent.filter(f => f === "migrationEstimate").length, attempts + 1);
	estimate = {t:"migrationBudget", allowed:true};
	failWrite = true;
	const next = new Promise<void>(resolve => { paused = resolve; });
	t.mock.timers.tick(MAX_BACKOFF_MS);
	assert.equal(link.status,"catching up");
	await next;
	assert.equal(link.status, "daily limit", "an exhausted write in the granted migration pauses and retries");
	assert.equal(sent.filter(f => f === "migrationEstimate").length, attempts + 2);
	failWrite = false;
	const complete = new Promise<void>(resolve => { committed = resolve; });
	t.mock.timers.tick(MAX_BACKOFF_MS);
	assert.equal(link.status, "catching up");
	await complete;
	await new Promise<void>(resolve => setImmediate(resolve));
	const count = sent.length;
	t.mock.timers.tick(MAX_BACKOFF_MS);
	assert.equal(sent.length, count);

	// A failed usage read is a temporary error before staging. The connection can recover on its own.
	estimate = {t:"migrationFailed", reason:"could not read the Worker’s daily usage"};
	let problem!: () => void;
	const reported = new Promise<void>(resolve => { problem = resolve; });
	const second = new Transport("https://worker.example", keys as never, {} as never, {
		attachments:sync as never, onProblem:() => problem(),
		onStatus:s => assert.notEqual(s,"daily limit"),
	});
	second["ws"] = primary;
	second["beginGenesis"](primary, sync as never);
	await reported;
	estimate = {t:"migrationBudget", allowed:true};
	const recovered = new Promise<void>(resolve => { committed = resolve; });
	t.mock.timers.tick(MAX_BACKOFF_MS);
	assert.equal(second.status, "catching up");
	await recovered;
	second["stopGenesis"]?.();
});

test("a holder re-proposes an omitted attachment tombstone from unscoped chunks without a disk file", async () => {
	const { TableSync } = await import("../src/tableSync");
	const { Files, Memory } = await import("./table-sim");
	const { KIND, sealEnvelope, openEnvelope } = await import("../../protocol/ownsync");
	const { decodeClient } = await import("../../server/src/wire");
	const vaultId = key.slice(0,16), deviceId = vaultId;
	const keys = { vmk:key, vaultId, epoch:0, me:{id:deviceId}, keyFor:() => key, state:{} };
	const store = new Memory(), disk = new Files(), problems: unknown[] = [];
	const table = new TableSync(store, keys as never, disk, () => true, true, 1024, (_,e) => problems.push(e));
	const bytes = new TextEncoder().encode("deleted content"), h = await table.hash(bytes);
	const chunk = await sealEnvelope({ vmk:key, vaultId, epoch:0, deviceId, docId:unhex(h), kind:KIND.chunk, plaintext:bytes });
	const index = new Y.Doc(), doc = versionDoc({ h, n:bytes.length, u:id(2), c:[h] });
	index.getMap("notes").set(id(1),{p:"removed.bin",d:"AA=="});
	store.values.set("index", Y.encodeStateAsUpdate(index));
	store.values.set("state:"+id(1), Y.encodeStateAsUpdate(doc));
	index.destroy(); doc.destroy();
	await store.commit(await legacyBases(store, key),[]);
	const sent: string[] = [];
	await table.connect(async packet => {
		const f = decodeClient(packet); sent.push(f.t);
		switch (f.t) {
			case "get": assert.equal(hex(f.name),h); return {t:"chunk",name:f.name,envelope:chunk};
			case "vput": {
				const {plaintext} = await openEnvelope(f.envelope,vaultId,f.name,() => key);
				assert.deepEqual(plaintext,bytes);
				return {t:"stored",name:f.name};
			}
			case "set":
				assert.equal(f.base,null); assert.equal(f.expectedChunks,1);
				return {t:"ok",req:f.req,seq:1};
			case "del":
				assert.equal(f.base,1);
				return {t:"ok",req:f.req,seq:2};
			case "forget": return {t:"forgotten",req:f.req};
			default: assert.fail("unexpected "+f.t);
		}
	}, true);
	await table.ready(0); await table.idle();
	assert.deepEqual(problems,[]);
	assert.deepEqual(sent,["get","vput","set","forget","del","forget"]);
	assert.equal(disk.files.size,0);
	assert.equal((await store.list("table/legacy/")).length,0);
});

test("a locked destination blocks only that file and preserves displaced bytes across restart", async () => {
	const { TableDisk } = await import("../src/tableDisk");
	const { executeNote, noteHash } = await import("../src/core/table/noteFiles");
	const { attachmentFs } = await import("./table-fs");
	const { fs, store, files, bytes } = attachmentFs();
	const disk = () => new TableDisk(fs, store, ".private", p => !p.startsWith("."),
		async b => noteHash(new TextDecoder().decode(b)), async () => "abcdef");
	await fs.writeBinary("locked.md", new TextEncoder().encode("local").buffer);
	const process = fs.process;
	fs.process = async (path, change) => {
		if (path === "locked.md") throw new Error("Permission denied");
		return process(path, change);
	};
	const write = (path: string, expectedHash: string | null) =>
		({ kind: "write" as const, id: path, path, expectedHash, text: "remote", seq: 1 });
	let d = disk();
	assert.equal((await executeNote(d, write("locked.md", noteHash("local")))).outcome, "unreadable");
	d = disk(); await d.discardTemp();
	assert.ok((await d.list()).some(f => f.path === "locked.md"));
	await assert.rejects(() => d.readBinary("locked.md"));
	assert.equal((await executeNote(d, write("free.md", null))).outcome, "applied");
	assert.equal(new TextDecoder().decode(bytes("free.md")), "remote");
	assert.ok([...files.keys()].some(p => p.startsWith(".private/displaced") && new TextDecoder().decode(bytes(p)) === "local"));
	fs.process = process; await d.discardTemp();
	assert.equal(new TextDecoder().decode(bytes("locked.md")), "remote");
});

test("renaming across a hidden folder boundary emits only the visible endpoint", async () => {
	const { visiblePath, renameEvent } = await import("../src/core/table/path");
	assert.deepEqual(renameEvent("a.md", "work/.trash/a.md", visiblePath), {kind:"deleted",path:"a.md"});
	assert.deepEqual(renameEvent(".git/a.md", "a.md", visiblePath), {kind:"changed",path:"a.md"});
	assert.equal(renameEvent(".git/a", ".trash/a", visiblePath), undefined);
});

for (const path of ["Agenda.md", "photo.png", "document.pdf"]) {
	test("an open file keeps its identity across a remote edit and rename: " + path, async () => {
		const { TableDisk } = await import("../src/tableDisk");
		const { attachmentFs } = await import("./table-fs");
		const { fs, store, bytes } = attachmentFs();
		const encode = (s: string) => new TextEncoder().encode(s);
		const decode = (b: Uint8Array) => new TextDecoder().decode(b);
		const disk = new TableDisk(fs, store, ".private", p => !p.startsWith("."), async b => decode(b), async () => "abcdef");
		let open = path;
		const creates: string[] = [], rename = fs.rename, write = fs.writeBinary;
		fs.rename = async (from, to) => { await rename(from, to); if (open === from) open = to; };
		fs.writeBinary = async (to, data) => {
			if (!await fs.exists(to) && !to.startsWith(".")) creates.push(to);
			await write(to, data);
		};
		await fs.writeBinary(path, encode("old").buffer);
		await disk.writeTemp(encode("remote"));
		assert.equal(await disk.installTemp(path, "old"), true);
		assert.equal(open, path, "the original leaf and bookmark still refer to the visible file");
		assert.deepEqual(creates, [path], "an edit must not trigger create");
		assert.equal(decode(bytes(path)), "remote");
		const newPath = "folder/" + path;
		assert.equal(await disk.moveIf(path, newPath, "remote"), true);
		assert.equal(open, newPath, "the same leaf follows the single visible rename");
		assert.equal(decode(bytes(newPath)), "remote");
	});
}

test("an editor save between the private backup and the guarded update survives in the original tab", async () => {
	const { TableDisk } = await import("../src/tableDisk");
	const { attachmentFs } = await import("./table-fs");
	const { fs, store, bytes } = attachmentFs();
	const encode = (s: string) => new TextEncoder().encode(s), decode = (b: Uint8Array) => new TextDecoder().decode(b);
	const disk = new TableDisk(fs, store, ".private", p => !p.startsWith("."), async b => decode(b), async () => "abcdef");
	await fs.writeBinary("Agenda.md", encode("agreed").buffer);
	const copy = fs.copy;
	let saved = false;
	fs.copy = async (from, to) => {
		await copy(from, to);
		if (from === "Agenda.md" && to.startsWith(".")) {
			await fs.writeBinary(from, encode("my unsaved typing").buffer);
			saved = true;
		}
	};
	await disk.writeTemp(encode("their edit"));
	assert.equal(await disk.installTemp("Agenda.md", "agreed"), false);
	assert.equal(saved, true);
	assert.equal(decode(bytes("Agenda.md")), "my unsaved typing");
});

for (const file of ["Agenda.md", "photo.png"]) {
	test("replay preserves the original bytes after an interrupted in-place write to " + file, async () => {
		const { TableDisk } = await import("../src/tableDisk");
		const { attachmentFs } = await import("./table-fs");
		const {fs, store, files, bytes} = attachmentFs();
		const encode = (s: string) => new TextEncoder().encode(s), decode = (b: Uint8Array) => new TextDecoder().decode(b);
		const disk = () => new TableDisk(fs, store, ".private", path => !path.startsWith("."), async b => decode(b), async () => "abcdef");
		const d = disk();
		await fs.writeBinary(file, encode("original user bytes").buffer);
		await d.writeTemp(encode("replacement"));
		const write = fs.writeBinary;
		fs.writeBinary = async (path, data) => {
			if (path !== file) return write(path, data);
			await write(path, data.slice(0, 1));
			throw new Error("interrupted write");
		};
		await assert.rejects(d.installTemp(file, "original user bytes"), /interrupted write/);
		fs.writeBinary = write;
		await disk().discardTemp();
		assert.ok([...files.keys()].some(p => !p.startsWith(".") && decode(bytes(p)) === "original user bytes"));
	});
}

test("on an old Worker an empty or note-only vault migrates, but attachment identities and an incomplete index stay uncommitted", async t => {
	const { Transport } = await import("../src/transport");
	const { decodeClient, encodeServer, unpackGenesis } = await import("../../server/src/wire");
	const { docTag, packEntry, sealEnvelope, openEnvelope, unpackEntry, KIND } = await import("../../protocol/ownsync");
	const { TableSync } = await import("../src/tableSync");
	const { Files, Memory } = await import("./table-sim");
	type LogEntry = Extract<import("../../server/src/wire").ServerFrame, {t: "entry"}>;
	const vaultId = key.slice(0, 16), keys = { epoch: 0, vaultId, vmk: key, vmks: [key], me: {id: vaultId}, state: {}, token: async () => key, keyFor: () => key };
	const original = globalThis.WebSocket;
	t.after(() => { globalThis.WebSocket = original; });
	for (const scenario of ["empty", "note only", "live attachment", "attachment tombstone", "incomplete index"]) {
		const sent: string[] = [], staged: Uint8Array[] = [], log: LogEntry[] = [];
		const addEntry = async (doc: string, update: Uint8Array) => {
			const tag = await docTag(key, vaultId, doc);
			const envelope = await sealEnvelope({ kind: KIND.update, epoch: 0, vaultId, vmk: key, deviceId: vaultId, docId: tag,
				plaintext: packEntry(doc, update) });
			log.push({t: "entry", seq: log.length + 1, doc: tag, envelope, snapshot: false});
		};
		const noteId = id(1), path = "Folder/Kept.md", text = "A note written before the migration.\n";
		const index = new Y.Doc(), notes = index.getMap("notes");
		if (scenario === "incomplete index") {
			notes.set(id(2), {p: "unseen.png"});
			const missing = Y.encodeStateVector(index);
			notes.set(noteId, {p: path});
			await addEntry("index", Y.encodeStateAsUpdate(index, missing));
		} else if (scenario !== "empty") {
			const record = scenario === "note only" ? {p: path} : scenario === "attachment tombstone" ?
				{p: "kept.png", d: "AA==", t: 123} : {p: "kept.png"};
			notes.set(noteId, record);
			await addEntry("index", Y.encodeStateAsUpdate(index));
		}
		index.destroy();
		if (scenario === "note only") {
			const body = new Y.Doc();
			body.getText("t").insert(0, text);
			await addEntry(noteId, Y.encodeStateAsUpdate(body));
			body.destroy();
		}
		let finish!: (reason?: unknown) => void;
		const completed = new Promise<unknown>(resolve => { finish = resolve; });
		class Socket {
			onopen?: () => void;
			onmessage?: (e: {data: ArrayBufferLike}) => void;
			constructor() { queueMicrotask(() => this.onopen?.()); }
			reply(f: import("../../server/src/wire").ServerFrame) { queueMicrotask(() => this.onmessage?.({ data: encodeServer(f).buffer })); }
			send(packet: Uint8Array) {
				const f = decodeClient(packet);
				sent.push(f.t);
				if (f.t === "table") this.reply({t:"format", table:false});
				if (f.t === "subscribe") {
					for (const e of log) this.reply(e);
					this.reply({t:"synced",seq:log.length});
				}
				if (f.t === "migrationEstimate") this.reply({t:"migrationBudget",allowed:true});
				if (f.t === "stagePart") {
					staged.push(f.data);
					this.reply({t:"stagedPart",seq:f.part});
				}
				if (f.t === "genesis") {
					assert.equal(f.base, log.length);
					assert.equal(f.rows, [...unpackGenesis(staged)].length);
					this.reply({t:"format", table:true}); finish();
				}
			}
			close() {}
		}
		globalThis.WebSocket = Socket as unknown as typeof WebSocket;
		const table = new TableSync(new Memory(), keys as never, new Files(), () => true, false, 0, () => {});
		const link = new Transport("http://worker.test",keys as never,{} as never,{attachments:table,
			onProblem:(what: string, e: unknown) => { if (what !== "migration gap") finish(e); }} as never);
		const ws = {} as WebSocket;
		link["ws"] = ws;
		await link["receive"](ws,{t:"format",table:false});
		const error = await completed;
		const canMigrate = scenario === "empty" || scenario === "note only";
		assert.equal(sent.includes("genesis"), canMigrate, scenario);
		if (!canMigrate) {
			assert.match(String(error), /Worker updates itself within three days/i);
			assert.ok(!sent.includes("migrationEstimate") && !sent.includes("stagePart"));
		} else {
			assert.equal(error, undefined);
			const rows = [...unpackGenesis(staged)].map(f => f.row);
			assert.equal(rows.length, scenario === "empty" ? 0 : 1);
			if (scenario === "note only") {
				await table.connect(async () => assert.fail("reading the committed note sent a mutation"), false);
				await table.row(rows[0]!);
				const row = table.notes.at(path);
				assert.equal(row?.id, noteId);
				assert.equal(row.deleted, null);
				const bodyTag = await docTag(key, vaultId, row.id);
				const body = new Y.Doc();
				for (const entry of log.filter(e => hex(e.doc) === hex(bodyTag))) {
					const opened = await openEnvelope(entry.envelope, vaultId, bodyTag, keys.keyFor);
					const stored = unpackEntry(opened.plaintext);
					assert.equal(stored.docId, row.id);
					Y.applyUpdate(body, stored.update);
				}
				assert.equal(body.getText("t").toString(), text);
				body.destroy();
			}
		}
	}
});

test("stat treats an ENOENT from the adapter as an absent file", async () => {
	const { TableDisk } = await import("../src/tableDisk");
	const { attachmentFs } = await import("./table-fs");
	const { fs, store } = attachmentFs();
	const disk = new TableDisk(fs, store, ".private/scratch", p => !p.startsWith("."), async () => "", async () => "abcdef");
	fs.stat = async () => { throw Object.assign(new Error("ENOENT: no such file or directory, stat 'gone.md'"), { code: "ENOENT" }); };
	assert.equal(await disk.stat("gone.md"), undefined);
	fs.stat = async () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); };
	await assert.rejects(disk.stat("locked.md"), /EACCES/);
});
