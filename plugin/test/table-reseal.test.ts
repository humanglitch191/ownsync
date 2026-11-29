import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_BACKOFF_MS } from "../src/dailyLimit";
import { hex, KIND, sealEnvelope } from "../../protocol/ownsync";
import { decodeClient, type AttachmentRow, type ServerFrame } from "../../server/src/wire";
import { TableSync } from "../src/tableSync";
import type { VaultKeys } from "../src/keys";
import { Files, Memory } from "./table-sim";

function replica(store = new Memory(), disk = new Files(), attachments = false) {
	const ring = [0,1,2].map(n => new Uint8Array(32).fill(n));
	const keys = { epoch: 0, get vmk() { return ring[this.epoch]!; }, keyFor: (e: number) => ring[e],
		vaultId: ring[0]!.slice(0,16), me: { id: ring[0]!.slice(0,16) }, recovering: false, state: {} as {pending?: { tokenHash: Uint8Array }} };
	const problems: string[] = [], notices: number[] = [], paused: boolean[] = [];
	const sync = new TableSync(store, keys as unknown as VaultKeys, disk, () => true, attachments, 1024, (_,e) => problems.push(String(e)), n => notices.push(n), p => paused.push(p));
	return { sync, keys, disk, store, problems, notices, paused };
}
const attachment = { file: "ab".repeat(16), path: "diagram.png", seq: 1, deleted: null, mtime: null,
	bytes: { u: "01", n: 0, h: "00".repeat(32), c: [] } };
const note = { kind: "note" as const, file: "cd".repeat(16), path: "draft.md", id: "fe", seq: 2, deleted: null };
const noRequest = async (): Promise<never> => assert.fail("unexpected request");

test("caught-up, behind and new replicas keep their last applied rows against removed-epoch changes", async () => {
	const author = replica(), old = await author.sync.wireRow(attachment), oldNote = await author.sync.wireNote(note);
	const forged = [
		await author.sync.wireRow({ ...attachment, path: "rename.png", seq: 3 }),
		await author.sync.wireNote({ ...note, deleted: 123, vector: "AA==", seq: 4 }),
		await author.sync.wireRow({ ...attachment, file: "ee".repeat(16), path: "new.png", seq: 5 }),
		await author.sync.wireNote({ ...note, file: "11".repeat(16), id: "aa", path: "new.md", seq: 6 }),
	];
	for (const mode of ["caught up", "behind", "new"]) {
		const { sync, keys, store, notices } = replica();
		await sync.connect(noRequest, true);
		if (mode !== "new") await sync.row(old);
		if (mode === "caught up") { await sync.row(oldNote); await sync.ready(2); }
		sync.disconnect(); keys.epoch = 1;
		await sync.connect(noRequest, true);
		if (mode === "caught up") await sync.ready(2);
		for (const row of forged) await sync.row(row);
		await sync.ready(6); await sync.idle();
		assert.equal(sync.notes.get(note.id)?.path, mode === "caught up" ? note.path : undefined);
		assert.equal(sync.notes.get(note.id)?.deleted, mode === "caught up" ? null : undefined);
		assert.equal(sync.notes.get("aa"), undefined);
		assert.equal((await store.get<typeof attachment>("table/latest/"+attachment.file))?.path, mode === "new" ? undefined : attachment.path);
		assert.equal((await store.list("table/waiting/")).length, 4);
		assert.equal(notices[notices.length - 1], 4);
	}
});

test("a hidden row reserves its path across restart without uploading or first-sync adoption", async () => {
	const { sync: author } = replica(), disk = new Files(), store = new Memory();
	disk.edit(attachment.path, "offline bytes");
	const old = await author.wireRow(attachment), oldNote = await author.wireNote(note);
	for (const first of [true, false]) {
		const { sync, keys } = replica(store, disk, true);
		keys.epoch = 1; await sync.connect(noRequest, true);
		if (first) { await sync.row(old); await sync.row(oldNote); }
		await sync.ready(2); await sync.idle();
		assert.equal((await store.list("table/local/")).length, 0);
		assert.equal((await store.list("table/pending/")).length, 0);
		await sync.notes.checkWaitingPaths!([note.path]);
		await sync.notes.input({ t: "setFirstSync", firstSync: true, noteAuthority: true });
		await sync.notes.input({ t: "diskObs", event: "startup", listingComplete: true,
			files: new Map([[note.path, { stat: { path: note.path, size: 1, mtime: 1 }, text: "x" }]]) });
		assert.equal(sync.notes.state!.notes.size, 0);
		assert.equal(disk.text(attachment.path), "offline bytes");
		sync.disconnect();
	}
});

class TableWorker {
	rows = new Map<string, AttachmentRow>();
	answers = new Map<string, number>();
	seq = 0;
	budget = true;
	requests: string[] = [];
	lose?: () => void;
	insert(row: AttachmentRow) { this.rows.set(hex(row.file), row); this.seq = Math.max(row.seq, this.seq); }
	ask = async (packet: Uint8Array): Promise<ServerFrame> => {
		const f = decodeClient(packet);
		this.requests.push(f.t);
		if (f.t === "forget") { this.answers.delete(hex(f.req)); return {t:"forgotten",req:f.req}; }
		assert.ok(f.t === "reseal" || f.t === "set" || f.t === "del" || f.t === "restore");
		const key = hex(f.req), replay = this.answers.get(key);
		if (replay) return { t: "ok", req: f.req, seq: replay };
		const row = this.rows.get(hex(f.file));
		if ((row?.seq ?? null) !== f.base || (f.t === "reseal" && !this.budget))
			return { t:"refused", req:f.req, row:row ?? null, missing:f.t === "reseal" && !this.budget };
		const seq = ++this.seq;
		assert.ok(f.record);
		if (f.t === "reseal") this.insert({ ...row!, seq, record:f.record });
		else if (f.t === "del") this.insert({ ...row!, seq, deleted:123, record:f.record });
		else this.insert({ file:f.file, pathkey:f.pathkey, version:f.t === "set" ? f.version : row!.version, deleted:null, record:f.record, seq });
		this.answers.set(key, seq);
		if (this.lose) { const crash = this.lose; this.lose = undefined; crash(); throw new Error("lost answer"); }
		return { t:"ok", req:f.req, seq };
	};
	async connect(sync: TableSync, log = true) {
		const cursor = await sync.connect(this.ask, true);
		for (const row of [...this.rows.values()].filter(r => r.seq > cursor).sort((a,b) => a.seq-b.seq)) await sync.row(row);
		await sync.ready(this.seq);
		if (log) await sync.notesCaughtUp();
		await sync.idle();
	}
}

test("re-seals trusted live and deleted rows after both subscriptions, across two rotations and fresh pairing", async () => {
	const worker = new TableWorker(), a = replica();
	worker.insert(await a.sync.wireRow({ ...attachment, deleted: 120 }));
	worker.insert(await a.sync.wireNote(note));
	await worker.connect(a.sync);
	assert.deepEqual(worker.requests, []);
	for (const epoch of [1, 2]) {
		a.sync.disconnect(); a.keys.epoch = epoch;
		const before = worker.seq;
		await worker.connect(a.sync, false); assert.equal(worker.seq, before);
		await a.sync.notesCaughtUp(); await a.sync.idle();
		assert.equal(worker.seq, before + 2);
		const b = replica(); b.keys.epoch = epoch;
		await worker.connect(b.sync);
		assert.equal(b.sync.notes.at(note.path)?.epoch, epoch);
		assert.equal((await b.store.get<typeof attachment>("table/latest/"+attachment.file))?.deleted, 120);
		assert.deepEqual(b.problems, []);
	}
});

test("replay after a crash retargets a partially finished re-seal to the newest epoch", async () => {
	const worker = new TableWorker(), a = replica();
	worker.insert(await a.sync.wireNote(note)); worker.insert(await a.sync.wireRow(attachment));
	await worker.connect(a.sync); a.sync.disconnect(); a.keys.epoch = 1;
	worker.lose = () => a.sync.disconnect();
	await worker.connect(a.sync);
	assert.ok(await a.store.get("table/reseal"));
	assert.equal(worker.seq, 3);
	const restarted = replica(a.store); restarted.keys.epoch = 2;
	await worker.connect(restarted.sync);
	const fresh = replica(); fresh.keys.epoch = 2;
	await worker.connect(fresh.sync);
	assert.equal(fresh.sync.notes.at(note.path)?.epoch, 2);
	assert.equal((await fresh.store.get<{epoch:number}>("table/latest/"+attachment.file))?.epoch, 2);
	assert.equal(await restarted.store.get("table/reseal"), undefined);
	assert.equal(worker.answers.size, 0);
});

test("budget refusal pauses the connection, allows user changes, and resumes on a later connection", async () => {
	const worker = new TableWorker(), a = replica(new Memory(), new Files(), true);
	worker.insert(await a.sync.wireNote(note)); await worker.connect(a.sync); a.sync.disconnect();
	a.keys.epoch = 1; worker.budget = false;
	a.disk.edit("first.bin", ""); await worker.connect(a.sync);
	assert.ok(worker.requests.indexOf("set") >= 0 && worker.requests.indexOf("set") < worker.requests.indexOf("reseal"));
	assert.equal(worker.requests.filter(t => t === "reseal").length, 1);
	a.disk.edit("second.bin", ""); await a.sync.event({kind:"changed",path:"second.bin"}); await a.sync.idle();
	assert.equal(worker.requests.filter(t => t === "set").length, 2);
	assert.equal(worker.requests.filter(t => t === "reseal").length, 1);
	worker.budget = true; a.sync.disconnect(); await worker.connect(a.sync);
	assert.equal(a.sync.notes.get(note.id)?.epoch, 1);
});

test("a concurrent old row waits for the author; the old echo plus replayed ok repairs a lost create answer", async () => {
	const worker = new TableWorker(), a = replica(new Memory(), new Files(), true), b = replica();
	a.disk.edit("own.bin", "");
	worker.lose = () => a.sync.disconnect();
	await worker.connect(a.sync);
	assert.equal(worker.seq, 1);
	b.keys.epoch = 1; await worker.connect(b.sync);
	assert.equal((await b.store.list("table/latest/")).length, 0);
	const restarted = replica(a.store, a.disk, true); restarted.keys.epoch = 1;
	await worker.connect(restarted.sync);
	assert.equal(worker.seq, 2);
	b.sync.disconnect(); await worker.connect(b.sync);
	assert.equal((await b.store.list<typeof attachment>("table/latest/"))[0]?.[1].path, "own.bin");
	assert.equal((await b.store.list("table/waiting/")).length, 0);
});

test("only recovery accepts the prior epoch and the legacy Worker's deletion flag", async () => {
	const worker = new TableWorker(), author = replica();
	const frame = await author.sync.wireRow({ ...attachment, deleted: 123 });
	const {file: _file, seq: _seq, deleted: _deleted, ...legacy} = attachment;
	frame.record = await sealEnvelope({ vmk:author.keys.vmk, vaultId:author.keys.vaultId, docId:frame.file, epoch:0,
		deviceId:author.keys.me.id, kind:KIND.attachmentRecord, plaintext:new TextEncoder().encode(JSON.stringify(legacy)) });
	worker.insert(frame); worker.insert(await author.sync.wireNote(note));
	const upgrade = replica(); await worker.connect(upgrade.sync);
	assert.equal((await upgrade.store.list("table/latest/")).length, 0);
	const recovery = replica(); recovery.keys.epoch = 1; recovery.keys.recovering = true;
	recovery.keys.state.pending = {tokenHash:recovery.keys.vmk};
	await worker.connect(recovery.sync, false);
	assert.equal(recovery.sync.notes.at(note.path)?.epoch, 0);
	assert.equal((await recovery.store.get<typeof attachment>("table/latest/"+attachment.file))?.deleted, 123);
	delete recovery.keys.state.pending; recovery.keys.recovering = false;
	await recovery.sync.notesCaughtUp(); await recovery.sync.idle();
	const fresh = replica(); fresh.keys.epoch = 1; await worker.connect(fresh.sync);
	assert.equal((await fresh.store.get<typeof attachment>("table/latest/"+attachment.file))?.deleted, 123);
	assert.deepEqual(fresh.problems, []);
});

test("an upgraded holder repairs a legacy tombstone from its applied state; a stale base cannot repair a different row", async () => {
	const worker = new TableWorker(), a = replica(), b = replica();
	const retained = { ...attachment, deleted:123 };
	a.store.values.set("table/latest/" + retained.file, retained); // exactly the 0.2.6 local format
	const original = await a.sync.wireRow(retained);
	const {file: _file, seq: _seq, deleted: _deleted, ...data} = attachment;
	const legacy = await sealEnvelope({ vmk:a.keys.vmk, vaultId:a.keys.vaultId, docId:original.file,
		epoch:0, deviceId:a.keys.me.id, kind:KIND.attachmentRecord, plaintext:new TextEncoder().encode(JSON.stringify(data)) });
	worker.insert({ ...original, record:legacy });
	await worker.connect(b.sync);
	assert.equal((await b.store.list("table/latest/")).length, 0);
	await worker.connect(a.sync);
	assert.equal(worker.seq, 2);
	b.sync.disconnect(); await worker.connect(b.sync);
	assert.equal((await b.store.get<typeof retained>("table/latest/"+retained.file))?.deleted,123);
	assert.deepEqual(b.notices, [1, 0]);

	const stale = replica();
	stale.store.values.set("table/latest/" + retained.file, retained);
	worker.insert({ ...original, seq:3, deleted:null, record:legacy });
	await worker.connect(stale.sync);
	assert.equal(worker.seq,3);
	assert.equal((await stale.store.get<typeof retained>("table/latest/"+retained.file))?.deleted,123);
});

test("an old-epoch refusal reserves the occupant without adopting it or discarding the local proposal", async () => {
	const author = replica(), local = replica(new Memory(), new Files(), true);
	local.keys.epoch = 1; local.disk.edit(attachment.path, "");
	const occupant = await author.sync.wireRow({ ...attachment, bytes: { ...attachment.bytes, h:await local.sync.hash(new Uint8Array()) } });
	const sent: string[] = [];
	await local.sync.connect(async packet => {
		const f = decodeClient(packet);
		assert.ok(f.t === "set");
		sent.push(hex(f.req));
		return {t:"refused",req:f.req,missing:false,row:occupant};
	}, true);
	await local.sync.ready(0); await local.sync.idle();
	await local.sync.event({kind:"settle"}); await local.sync.idle();
	assert.equal(sent.length,1);
	assert.equal((await local.store.list("table/latest/")).length,0);
	assert.equal((await local.store.list("table/pending/")).length,1);
	assert.equal(local.disk.text(attachment.path),"");
	assert.deepEqual(local.notices,[1]);
});

test("a real attachment delete and restore each replace the previous seal", async () => {
	const worker = new TableWorker(), a = replica(new Memory(), new Files(), true);
	a.disk.edit(attachment.path,"");
	await worker.connect(a.sync);
	const [file,live] = [...worker.rows][0]!;
	await a.sync.row(live); await a.sync.idle();
	a.disk.files.delete(attachment.path); await a.sync.event({kind:"deleted",path:attachment.path}); await a.sync.idle();
	const tombstone = worker.rows.get(file)!;
	assert.equal(tombstone.deleted,123); assert.notDeepEqual(tombstone.record,live.record);
	await a.sync.row(tombstone); await a.sync.idle();
	assert.equal(await a.sync.restore(file),attachment.path);
	const restored = worker.rows.get(file)!;
	assert.equal(restored.deleted,null); assert.notDeepEqual(restored.record,tombstone.record);
	await a.sync.row(restored); await a.sync.idle();
	assert.equal(a.disk.text(attachment.path),"");
	assert.deepEqual(a.problems,[]);
});

test("an old note refusal leaves the pending proposal and the last trusted path intact", async () => {
	const author = replica(), local = replica();
	const request = {req:"aa".repeat(16), action:"set", base:note.seq, file:note.file,
		path:"local.md", change:{t:"set", path:"local.md", basePath:note.path}};
	local.store.values.set("table/note-state/"+note.id,{id:note.id,file:note.file,editor:"closed",
		row:{...note,epoch:1},inFlight:request,change:request.change});
	const occupant = await author.sync.wireNote({...note,file:"55".repeat(16),id:"56",path:request.path,seq:3});
	local.keys.epoch = 1;
	const engine = {tableNotesReady:true, initializeNoteFiles:async () => {}} as unknown as import("../src/core/engine").Engine;
	let attempts = 0;
	await local.sync.connect(async packet => {
		const f = decodeClient(packet); assert.ok(f.t === "set"); attempts++;
		return {t:"refused",req:f.req,missing:false,row:occupant};
	}, true,engine);
	await local.sync.ready(note.seq); await local.sync.notesCaughtUp(); await local.sync.idle();
	await local.sync.event({kind:"settle"}); await local.sync.idle();
	assert.equal(attempts,1); assert.equal(local.sync.notes.get(note.id)?.path,note.path);
	assert.equal(local.sync.notes.get("56"),undefined);
	assert.equal(local.sync.notes.state?.notes.get(note.id)?.inFlight?.req,request.req);
	assert.deepEqual(local.notices,[1]);
});

test("re-sealing waits for outstanding note text writes to drain", async () => {
	const worker = new TableWorker(), a = replica();
	worker.insert(await a.sync.wireNote(note)); await worker.connect(a.sync); a.sync.disconnect();
	a.keys.epoch = 1;
	const engine = {tableNotesReady:true,hasPendingText:true,initializeNoteFiles:async () => {}};
	await a.sync.connect(worker.ask, true,engine as unknown as import("../src/core/engine").Engine);
	await a.sync.ready(worker.seq); await a.sync.notesCaughtUp(); await a.sync.idle();
	assert.deepEqual(worker.requests,[]);
	engine.hasPendingText = false; a.sync.notes.textDrained!(); await a.sync.idle();
	assert.equal(worker.seq,note.seq+1);
	assert.equal(a.sync.notes.get(note.id)?.epoch,1);
});

test("an older Worker leaves attachment changes local and receives no re-seal request", async () => {
	const a = replica(new Memory(), new Files(), true), worker = new TableWorker();
	worker.insert(await a.sync.wireNote(note));
	await worker.connect(a.sync);
	a.sync.disconnect();
	a.keys.epoch = 1;
	a.disk.edit("unsent.bin", "");
	await a.sync.connect(worker.ask, false);
	await a.sync.ready(worker.seq); await a.sync.notesCaughtUp(); await a.sync.idle();
	assert.equal(worker.requests.length, 0);
	assert.equal((await a.store.list("table/pending/")).length, 1);
	assert.equal(a.disk.text("unsent.bin"), "");
	assert.match(a.problems.join(" "), /Worker updates itself within three days/i);
	a.sync.disconnect();
	await worker.connect(a.sync);
	assert.ok(worker.requests.includes("set"));
	assert.equal(a.sync.notes.get(note.id)?.epoch, 1);
});

test("a mismatched attachment tombstone reserves its path while later rows catch up", async () => {
	const author = replica(), a = replica(new Memory(), new Files(), true), worker = new TableWorker();
	const live = await author.sync.wireRow(attachment);
	worker.insert({ ...live, deleted: 123 });
	worker.insert(await author.sync.wireNote(note));
	a.disk.edit(attachment.path, "private bytes");
	await worker.connect(a.sync);
	assert.equal(a.sync.notes.at(note.path)?.seq, note.seq);
	assert.equal(a.disk.text(attachment.path), "private bytes");
	assert.equal((await a.store.list("table/latest/")).length, 0);
	assert.equal((await a.store.list("table/pending/")).length, 0);
	assert.equal((await a.store.list("table/waiting/")).length, 1);
	assert.ok(a.problems.some(message => message.includes(attachment.path)), "identify the attachment with the conflicting deletion");
	assert.deepEqual(a.notices, [], "quarantine cannot be repaired by a waiting device");
	assert.deepEqual(worker.requests, []);
	a.sync.disconnect();
	const restarted = replica(a.store, a.disk, true);
	await worker.connect(restarted.sync);
	assert.deepEqual(worker.requests, []);
	assert.equal(await restarted.sync.connect(worker.ask, true), note.seq);
	assert.ok(restarted.problems.some(message => message.includes(attachment.path)));
	assert.deepEqual(restarted.notices, []);
});

test("a hidden rename accepted by an older Worker clears its claim without sending a visible deletion", async () => {
	const author = replica(), a = replica(), worker = new TableWorker(), hidden = ".trash/draft.md";
	const change = { t: "set", path: hidden, basePath: note.path };
	a.store.values.set("table/note-state/"+note.id, { id: note.id, file: note.file, editor: "closed", row: note,
		basePath: note.path, diskPath: hidden, change, inFlight: { req: "bb".repeat(16), file: note.file,
			path: hidden, action: "set", change, base: note.seq } });
	a.store.values.set("state:"+note.id, a.sync.notes.env.crdt.create("draft", 1));
	const row = await author.sync.wireNote({ ...note, path: hidden, seq: note.seq + 1 });
	worker.insert(row);
	await a.sync.connect(worker.ask, true);
	await a.sync.row(row); await a.sync.ready(row.seq);
	await a.sync.notes.input({ t: "setFirstSync", firstSync: false, noteAuthority: true });
	await a.sync.notes.input({ t: "diskObs", event: "startup", listingComplete: true, files: new Map() });
	const entry = a.sync.notes.state!.notes.get(note.id)!;
	assert.equal(entry.inFlight, undefined);
	assert.equal(entry.change, undefined);
	assert.equal(a.sync.notes.state!.intent, undefined);
	assert.deepEqual([...a.sync.notes.ids()], []);
});

test("a pending attachment update in this device's new config folder stays local", async () => {
	const store = new Memory(), disk = new Files(), a = replica(store, disk, true), worker = new TableWorker();
	const path = "Config/asset.bin";
	disk.edit(path, "");
	await a.sync.connect(worker.ask, false);
	await a.sync.ready(0); await a.sync.idle();
	assert.equal((await store.list("table/pending/")).length, 1);
	a.sync.disconnect();
	const b = new TableSync(store, a.keys as unknown as VaultKeys, disk, p => !p.startsWith("Config/"), true, 1024, () => {});
	await worker.connect(b);
	assert.deepEqual(worker.requests, []);
	assert.equal(disk.text(path), "");
});

test("a connected device resumes a refused re-seal at the next UTC budget reset", async t => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 10, 29, 23, 59, 59, 998) });
	const a = replica(), worker = new TableWorker();
	t.after(() => a.sync.disconnect());
	worker.insert(await a.sync.wireNote(note));
	await worker.connect(a.sync); a.sync.disconnect();
	a.keys.epoch = 1; worker.budget = false;
	await worker.connect(a.sync);
	assert.equal(worker.requests.filter(r => r === "reseal").length, 1);
	assert.equal(a.paused[a.paused.length - 1], true);
	t.mock.timers.tick(1);
	await a.sync.idle();
	assert.equal(a.sync.notes.get(note.id)?.epoch, 0);
	t.mock.timers.tick(1);
	await a.sync.idle();
	assert.equal(worker.requests.filter(r => r === "reseal").length, 2);
	t.mock.timers.tick(MAX_BACKOFF_MS);
	await a.sync.idle();
	assert.equal(worker.requests.filter(r => r === "reseal").length, 3);
	assert.equal(a.sync.notes.get(note.id)?.epoch, 0);
	worker.budget = true;
	t.mock.timers.tick(MAX_BACKOFF_MS);
	await a.sync.idle();
	assert.equal(a.sync.notes.get(note.id)?.epoch, 1);
	assert.equal(a.paused[a.paused.length - 1], false);
});

test("a transient reseal failure leaves user edits active and retries before the UTC reset", async t => {
	t.mock.timers.enable({apis:["Date","setTimeout"], now:Date.UTC(2026,10,29,12)});
	const a = replica(new Memory(), new Files(), true), worker = new TableWorker();
	t.after(() => a.sync.disconnect());
	worker.insert(await a.sync.wireNote(note)); await worker.connect(a.sync); a.sync.disconnect();
	a.keys.epoch = 1;
	const ask = worker.ask;
	let fail = true;
	worker.ask = async packet => {
		const f = decodeClient(packet);
		if (f.t !== "reseal" || !fail) return ask(packet);
		fail = false;
		return {t:"refused", req:f.req, row:null, missing:true};
	};
	await worker.connect(a.sync);
	assert.ok(!a.paused.includes(true));
	a.disk.edit("second.bin", ""); await a.sync.event({kind:"changed",path:"second.bin"}); await a.sync.idle();
	assert.ok(worker.requests.includes("set"));
	t.mock.timers.tick(MAX_BACKOFF_MS);
	await a.sync.idle();
	assert.equal(a.sync.notes.get(note.id)?.epoch, 1);
});

test("an attachment retries a failed install once per fresh drain", async () => {
	const { FileMutationError } = await import("../src/core/table/disk");
	const a = replica(new Memory(), new Files(), true), worker = new TableWorker();
	const frame = await a.sync.wireRow({ ...attachment, bytes: { ...attachment.bytes, h: await a.sync.hash(new Uint8Array()) } });
	worker.insert(frame);
	let attempts = 0;
	const install = a.disk.installTemp.bind(a.disk);
	a.disk.installTemp = async () => { attempts++; throw new FileMutationError("ENOSPC"); };
	await worker.connect(a.sync);
	assert.equal(attempts, 1);
	await a.sync.event({kind: "settle"}); await a.sync.idle();
	assert.equal(attempts, 2);
	a.disk.installTemp = install;
	await a.sync.event({kind: "settle"}); await a.sync.idle();
	assert.equal(a.disk.text(attachment.path), "");
});

test("a rotated vault trusts a 0.2.6 holder's applied cache when that device upgrades", async () => {
	const worker = new TableWorker(), holder = replica();
	// 0.2.6 persisted the applied row without the epoch or when it was accepted.
	const cached = {...attachment, path: "cached after removal.png"};
	holder.store.values.set("table/latest/" + cached.file, cached);
	worker.insert(await holder.sync.wireRow(cached));
	holder.keys.epoch = 1;
	const fresh = replica(); fresh.keys.epoch = 1;
	await worker.connect(fresh.sync);
	assert.equal(await fresh.store.get("table/latest/" + cached.file), undefined);
	await worker.connect(holder.sync);
	fresh.sync.disconnect();
	await worker.connect(fresh.sync);
	const accepted = await fresh.store.get<typeof cached & {epoch: number}>("table/latest/" + cached.file);
	assert.equal(accepted?.path, cached.path);
	assert.equal(accepted?.epoch, holder.keys.epoch);
});
