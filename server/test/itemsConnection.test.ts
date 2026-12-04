// Browser connection + real membership crypto + the production Vault in local workerd.
// The socket shim only drops a selected incoming frame and closes its real socket.
import assert from "node:assert/strict";
import "../../plugin/test/sim.ts";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { WebSocket as Handshake } from "ws";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { existsSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { claim, startDev, stats } from "./devServer.ts";
import { decodeClient, encodeClient } from "../src/wire.ts";
import type { Head, ItemClientFrame, ItemServerFrame } from "../src/itemsCodec.ts";

const { outputFiles } = await build({
	stdin: { 		contents: `export {VaultClient} from "../plugin/src/engine/client/vault"; export {ClientDatabase} from "../plugin/src/engine/client/database";
        export {ItemSeal,OpenBudget} from "../plugin/src/engine/client/seal"; export * as lists from "../plugin/src/engine/client/rotation"; export {removeOnWorker,inbox} from "./test/headListHarness"; export { EngineConnection } from "../plugin/src/engine/client/connection";
		export {fetchRecords} from "../plugin/src/engine/client/membership"; export { VaultKeys,newRecovery } from "../plugin/src/keys"; export { unpackPairing } from "../protocol/ownsync";
		export { isItemServerFrame, decodeItemServer, encodeItemClient, encodeItemServer, encodeRotation, decodeRotationAnswer } from "./src/itemsCodec";`,
		resolveDir: new URL("..", import.meta.url).pathname }, bundle: true, format: "esm", write: false,
});
const { VaultClient,ClientDatabase,ItemSeal,OpenBudget,lists,fetchRecords,newRecovery,removeOnWorker, inbox, encodeRotation, decodeRotationAnswer, EngineConnection, VaultKeys, unpackPairing, isItemServerFrame, decodeItemServer, encodeItemClient, encodeItemServer } =
	await import("data:text/javascript;base64," + Buffer.from(outputFiles[0]!.contents).toString("base64"));
const dev = await startDev(), host = "http://localhost:" + dev.port;
after(() => dev.stop());
const id = (n: number, len = 32) => n.toString(16).padStart(len, "0");
const sealed = (n: number) => Uint8Array.of(n);
const random = () => crypto.getRandomValues(new Uint8Array(32));
const put = (item: number, expect = 0, epoch = 0) => ({t: "put" as const, op: id(item + expect * 10000), item: id(item), inc: id(item + 1),
	expect, epoch, path: id(item, 64), deleted: false, hold: false, head: sealed(item + expect), chunks: [], keep: [], release: []});
async function until(check: () => boolean, why: string) {
	for (let tries = 0; tries < 800; tries++) { if (check()) return; await delay(10); }
	assert.fail(why);
}
async function fresh(setting: string, vmk = random(), epoch = 0, pin?: unknown) {
	return VaultKeys.fresh(setting, {save: async () => {}, saveRing() {}}, {}, new Map([[epoch, vmk]]), pin);
}
function device(t: TestContext, keys: InstanceType<typeof VaultKeys>, owner?: Uint8Array, report?: { version: string; worker(): string | undefined }) {
	const frames: ItemServerFrame[] = [], states: string[] = [], cursors: number[] = [], errors: unknown[] = [];
	let seq = 0;
	const link = new EngineConnection(host, keys, {
		cursor: () => seq, checkpoint: (s: number) => { assert.ok(s >= seq); seq = s; cursors.push(s); },
		receive: async (f: ItemServerFrame) => { await Promise.resolve(); frames.push(f); },
		defer: (_f: ItemServerFrame, e: unknown) => { throw e; },
		status: (s: string) => states.push(s), problem: (e: unknown) => errors.push(e),
	}, owner, report);
	t.after(() => { link.disconnect(); assert.deepEqual(errors, []); });
	link.connect();
	const synced = () => until(() => states.at(-1) === "synced", "expected sync, got " + states);
	async function ask(f: ItemClientFrame, type: ItemServerFrame["t"]) {
		const start = frames.length;
		assert.equal(link.send(f), true);
		await until(() => frames.slice(start).some(x => x.t === type), "waiting for " + type);
		return frames.slice(start).find(x => x.t === type)!;
	}
	return {link, synced, ask, frames, states, cursors};
}
async function creator(t: TestContext) {
	const setting = crypto.randomUUID(), keys = await fresh(setting), owner = Buffer.from(await claim(host), "hex");
	const a = device(t, keys, owner);
	await a.synced();
	return {setting, keys, a};
}
function drop(t: TestContext, when: (f: ItemServerFrame, url: string) => boolean) {
	const Real = globalThis.WebSocket;
	t.mock.method(globalThis, "WebSocket", class extends Real {
		constructor(url: string) {
			super(url);
			this.addEventListener("message", e => {
				const bytes = new Uint8Array(e.data);
				if (isItemServerFrame(bytes) && when(decodeItemServer(bytes), url)) {
					e.stopImmediatePropagation();
					this.close();
				}
			});
		}
	});
}
async function refusedSocket(url: string, messages: Uint8Array[]) {
	const ws = new WebSocket(url);
	ws.onopen = () => { for (const bytes of messages) ws.send(bytes); };
	return new Promise<number>(resolve => { ws.onclose = e => resolve(e.code); });
}
test("admission, two devices, sealed operations, removal and the legacy gate", {timeout: 30000}, async t => {
	const {setting, keys, a} = await creator(t);
	const p = unpackPairing(keys.pairingPayload());
	const bKeys = await fresh(setting, p.vmk, p.epoch, {number: p.number, hash: p.hash, pairedBy: p.pairerId});
	const b = device(t, bKeys);
	await b.synced();
	const token = await bKeys.token(), url = host.replace("http", "ws") + "/vault/" + Buffer.from(keys.vaultId).toString("hex");
	const hello = encodeClient({t: "hello", token});
	await new Promise<void>((resolve,reject) => {
		const old = new Handshake(url);
		old.once("open", () => { old.close(); reject(Error("legacy socket opened")); });
		old.once("error", reject);
		old.once("unexpected-response", (_req, response) => {
			response.resume();
			if (response.statusCode === 426) resolve(); else reject(Error("unexpected HTTP " + response.statusCode));
		});
	});
	assert.equal(await refusedSocket(url + "?engine=2", [encodeItemClient({t: "since", seq: 0})]), 4001);
	const key = id(44, 64);
	assert.deepEqual(await a.ask({t: "chunkPut", id: key, epoch: 0, sealed: sealed(4)}, "chunkAnswer"), {t:"chunkAnswer",id:key,reason:"ok"});
	const edit = {...put(1), chunks: [key], keep: [{head: sealed(88), chunks: []}]};
	assert.deepEqual(await a.ask(edit, "ok"), {t:"ok", op:edit.op, rev:1});
	await until(() => b.frames.some(f => f.t === "item" && f.op === edit.op), "peer head");
	assert.deepEqual(await b.ask({t:"chunkGet", id:key}, "chunk"), {t:"chunk",id:key,sealed:sealed(4)});
	await b.ask({t:"versions",item:edit.item}, "versionsDone");
	assert.ok(b.frames.some(f=>f.t==="versionInfo" && f.n===1));
	const copy = await b.ask({t:"version",item:edit.item,rev:1,n:1}, "version");
	assert.ok(copy.t==="version"); assert.deepEqual(copy.value.head,sealed(88));
	const snap = {t:"snapshotPut" as const,id:id(19),epoch:0,refs:[{item:edit.item,rev:1}],names:sealed(9),chunks:[]};
	assert.deepEqual(await a.ask(snap,"snapshotAnswer"), {t:"snapshotAnswer",id:snap.id,reason:"ok"});
	await b.ask({t:"snapshots"},"snapshotsDone"); assert.ok(b.frames.some(f=>f.t==="snapshot" && f.id===snap.id));
	await b.ask({t:"snapshotDelete",id:snap.id},"snapshotAnswer");
	assert.ok(a.link.send({t:"relay",item:edit.item,sealed:sealed(6)}));
	await until(()=>b.frames.some(f=>f.t==="relay"), "relay to peer");
	assert.ok(!a.frames.some(f=>f.t==="relay"));
	await keys.removeFromEngine(bKeys.me.id);
	await removeOnWorker(host, keys);
	await until(()=>keys.epoch===1 && b.states.at(-1)==="removed","membership rotation");
	assert.equal(b.link.send(put(2)),false);
	assert.equal(await refusedSocket(url+"?engine=2",[hello]),4001);
	assert.equal(a.link.send(put(2)),false);
	assert.equal((await a.ask(put(2,0,1),"ok")).t,"ok");
	assert.ok(!b.frames.some(f=>f.t==="item" && f.item===id(2)));
});

// The dashboard's device list depends on the legacy status frame; since 0.2.7 only the engine client
// reports, so its dispatch must take the frame (an engine vault's devices report no other way).
test("an engine connection books its device for the dashboard right after hello", {timeout:30000}, async t => {
	const setting = crypto.randomUUID(), keys = await fresh(setting), owner = Buffer.from(await claim(host), "hex");
	const vault = Buffer.from(keys.vaultId).toString("hex");
	const a = device(t, keys, owner, {version: "9.9.9-test mobile notes-only", worker: () => "0.2.14"});
	await a.synced();
	const short = Array.from(keys.me.id.subarray(0, 4), b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
	let row: Awaited<ReturnType<typeof stats>>["devices"][number] | undefined;
	for (let i = 0; i < 800 && !row; i++) { row = (await stats(host, vault)).devices.find(d => d.id === short); if (!row) await delay(10); }
	assert.ok(row, "the device never appeared on the dashboard");
	assert.deepEqual([row.online, row.version, row.conflicts, row.mobile, row.notesOnly], [true, "9.9.9-test", 0, true, true]);
});

test("lost answer, ordered delivery, and a reconnect inside the second page", {timeout:30000}, async t=>{
	let lose = true, interrupt = false;
	drop(t, f=>{
		if(lose && f.t==="ok"){ lose=false; return true; }
		if(interrupt && f.t==="item" && f.seq===403){ interrupt=false; return true; }
		return false;
	});
	const {a,keys,setting} = await creator(t);
	assert.equal(a.link.send(put(1)),true);
	await until(()=>a.states.filter(s=>s==="synced").length===2,"automatic reconnect");
	assert.ok(!a.frames.some(f=>f.t==="ok"));
	assert.ok(a.frames.some(f=>f.t==="item" && f.op===id(1)));
	const replay=await a.ask(put(1),"refused");
	assert.ok(replay.t==="refused" && replay.reason==="rev" && replay.head?.rev===1);
	for(let n=2;n<=405;n++) assert.ok(a.link.send(put(n)));
	await until(()=>a.frames.filter(f=>f.t==="ok").length===404,"ordered acknowledgments");
	assert.deepEqual(a.frames.filter(f=>f.t==="ok").map(f=>f.op),Array.from({length:404},(_,i)=>id(i+2)));
	const p=unpackPairing(keys.pairingPayload());
	interrupt=true;
	const b=device(t,await fresh(setting,p.vmk,p.epoch,{number:p.number,hash:p.hash,pairedBy:p.pairerId}));
	await b.synced();
	assert.ok(!interrupt && b.states.includes("offline"));
	assert.deepEqual(b.cursors.slice(0,2),[400,405]);
	assert.equal(new Set(b.frames.filter(f=>f.t==="item").map(f=>f.item)).size,405);
});

async function creatorWithDb(t: TestContext) {
	const directory = join(dev.persistDir, "v3/do/ownsync-Vault");
	const before = new Set(existsSync(directory) ? readdirSync(directory) : []);
	const created = await creator(t);
	const file = readdirSync(directory).find(f => !before.has(f) && /^[a-f0-9]{64}\.sqlite$/.test(f));
	assert.ok(file);
	const db = new DatabaseSync(join(directory, file));
	t.after(() => db.close());
	return {...created, db};
}

test("a full writing day preserves the put, permits reads and resumes at the UTC reset", {timeout:20000}, async t=>{
	const {a,db}=await creatorWithDb(t);
	await a.ask(put(1),"ok");
	db.exec("CREATE TRIGGER item_daily BEFORE UPDATE ON engine_heads BEGIN SELECT RAISE(ABORT,'daily row write limit exceeded'); END");
	const frozen=put(1,1);
	t.mock.timers.enable({apis:["Date"],now:Date.UTC(2026,0,1,12)});
	const schedule=globalThis.setTimeout;
	let resume: (()=>void)|undefined;
	t.mock.method(globalThis,"setTimeout",(fn:()=>void,ms:number,...args:unknown[])=>{
		if(ms===12*60*60*1000) { resume=fn; return schedule(() => {}, 0); }
		return schedule(fn,ms,...args);
	});
	const r=await a.ask(frozen,"refused");
	assert.ok(r.t==="refused" && r.reason==="full" && r.head?.rev===1);
	assert.equal(a.states.at(-1),"daily limit");
	assert.equal(a.link.send(frozen),false);
	await a.ask({t:"version",item:id(1),rev:1,n:0},"version");
	assert.ok(resume);
	db.exec("DROP TRIGGER item_daily");
	t.mock.timers.tick(12*60*60*1000);
	resume();
	assert.deepEqual(await a.ask(frozen,"ok"),{t:"ok",rev:2,op:frozen.op});
});

test("an engine-capable connection gets 4005 on a legacy vault and leaves its mailbox readable", {timeout:15000}, async t=>{
	const keys=await fresh(crypto.randomUUID());
	const token=await keys.token(), owner=Buffer.from(await claim(host),"hex");
	const url=host.replace("http","ws")+"/vault/"+Buffer.from(keys.vaultId).toString("hex");
	const directory=join(dev.persistDir,"v3/do/ownsync-Vault");
	const before=new Set(existsSync(directory)?readdirSync(directory):[]);
	const ws=new WebSocket(url);
	t.after(()=>ws.close());
	ws.binaryType="arraybuffer";
	await new Promise<void>(resolve=>ws.onopen=()=>resolve());
	const closed=new Promise<number>(resolve=>ws.addEventListener("close",e=>resolve((e as CloseEvent).code),{once:true}));
	const {decodeServer,CLOSE}=await import("../src/wire.ts");
	ws.send(encodeClient({t:"hello",token,owner}));
	// A legacy write is refused now (plan 023): the update-needed close instead of an ack.
	ws.send(encodeClient({t:"publish",id:1,doc:new Uint8Array(16),envelope:sealed(6)}));
	assert.equal(await closed,CLOSE.updateNeeded);
	assert.deepEqual((await fetchRecords(host,keys.vaultId)).records,[]);
	const b=device(t,keys);
	await until(()=>b.states.at(-1)==="update needed","4005 on legacy vault");
	// The refused write stored nothing: the entry the read-back checks is a fixture, seeded straight
	// into the vault's own database the way the server suite seeds one (nothing legacy writes it).
	const file=readdirSync(directory).find(f=>!before.has(f)&&/^[a-f0-9]{64}\.sqlite$/.test(f));
	assert.ok(file);
	const db=new DatabaseSync(join(directory,file!));
	t.after(()=>db.close());
	db.prepare("INSERT INTO entries (seq, doc, snapshot, envelope) VALUES (1, ?, 0, ?)").run(new Uint8Array(16),sealed(6));
	const reader=new WebSocket(url);
	t.after(()=>reader.close());
	reader.binaryType="arraybuffer";
	const read=()=>new Promise<Uint8Array>(resolve=>reader.onmessage=e=>resolve(new Uint8Array(e.data)));
	await new Promise<void>(resolve=>reader.onopen=()=>resolve());
	const next=read();
	reader.send(encodeClient({t:"hello",token}));
	reader.send(encodeClient({t:"subscribe",after:0}));
	const row=decodeServer(await next);
	assert.ok(row.t==="entry"); assert.deepEqual(row.envelope,sealed(6));
});

test("the Vault meters engine writes, sweeps once per day and erases all four engine tables", {timeout:15000}, async t=>{
	const {a,keys,db} = await creatorWithDb(t);
	const vault = Buffer.from(keys.vaultId).toString("hex");
	const rows = async () => (await stats(host,vault)).rowsWrittenToday;
	assert.equal((await a.ask(put(1), "ok")).t, "ok");
	const before = await rows();
	await a.ask(put(1,1),"ok");
	assert.equal(await rows() - before, 2, "rows charged by the real Vault for a typing save");
	const key=id(1,64);
	await a.ask({t:"chunkPut",id:key,epoch:0,sealed:sealed(8)},"chunkAnswer");
	await a.ask({...put(1,2),deleted:true,chunks:[key]}, "ok");
	await a.ask({t:"snapshotPut",id:id(21),epoch:0,refs:[{item:id(1),rev:3}],names:sealed(4),chunks:[]}, "snapshotAnswer");
	const daily = () => db.prepare("SELECT value FROM settings WHERE key='enginePrune'").get()?.value;
	assert.ok(daily(),"an ordinary save must sweep without waiting for any socket to close");
	a.link.disconnect();
	const first = daily();
	a.link.connect();
	await a.synced();
	a.link.disconnect();
	a.link.connect();
	await a.synced();
	assert.equal(daily(), first);
	const tables = ["engine_heads","engine_versions","engine_snapshots","engine_chunks"];
	const count = (table:string) => db.prepare("SELECT count(*) AS n FROM "+table).get()!.n;
	assert.ok(tables.every(table=>Number(count(table))>0));
	const r=await fetch(host+"/vault/"+vault+"/delete",{method:"POST",body:await keys.token()});
	assert.equal(r.status,200);
	await until(()=>a.states.at(-1)==="deleted","socket closed after deletion");
	assert.ok(tables.every(table=>count(table)===0));
});

test("a failed head is retained before catch-up and live cursors pass it; other heads still arrive", {timeout:20000}, async t=>{
	const {a, keys} = await creator(t);
	for (const item of [1,2]) await a.ask(put(item),"ok");
	const pending = new DatabaseSync(join(dev.persistDir, "failed-items.sqlite"));
	t.after(() => pending.close());
	pending.exec("CREATE TABLE failed(seq INTEGER PRIMARY KEY, frame BLOB NOT NULL)");
	const applied: number[] = [], checkpoints: number[] = [], problems: unknown[] = [];
	const entered = Promise.withResolvers<void>(), allow = Promise.withResolvers<void>();
	const listener = new EngineConnection(host, keys, {
		cursor: () => checkpoints.at(-1) ?? 0,
		receive: (f: ItemServerFrame) => {
			if (f.t !== "item") return;
			if (f.item === id(1)) throw Error("could not open item");
			applied.push(f.seq);
		},
		defer: async (f: ItemServerFrame) => {
			assert.ok(f.t === "item");
			if (f.seq === 1) { entered.resolve(); await allow.promise; }
			pending.prepare("INSERT OR REPLACE INTO failed VALUES(?,?)").run(f.seq, encodeItemServer(f));
		},
		checkpoint: (seq:number) => { checkpoints.push(seq); },
		status() {}, problem: (e:unknown) => problems.push(e),
	});
	t.after(()=>listener.disconnect());
	listener.connect();
	await entered.promise;
	assert.deepEqual(checkpoints, []);
	allow.resolve();
	await until(()=>checkpoints.at(-1)===2,"catch-up after a failed item");
	await a.ask(put(1,1),"ok");
	await a.ask(put(3),"ok");
	await until(()=>checkpoints.at(-1)===4,"live delivery after a failed item");
	assert.deepEqual(applied,[2,4]);
	const retry = pending.prepare("SELECT seq,frame FROM failed ORDER BY seq").all();
	assert.deepEqual(retry.map(r=>r.seq),[1,3]);
	for (const r of retry) {
		const frame = decodeItemServer(r.frame);
		assert.equal(frame.seq,r.seq);
		assert.equal(frame.item,id(1));
		assert.deepEqual(frame.head, sealed(frame.rev));
	}
	assert.deepEqual(problems,[]);
});

test("an undecodable frame drops its page and automatically replays from the last checkpoint", {timeout:15000}, async t=>{
	const {a,keys} = await creator(t);
	await a.ask(put(1),"ok");
	let corrupt = true;
	const Real = globalThis.WebSocket;
	t.mock.method(globalThis,"WebSocket",class extends Real {
		constructor(url:string) {
			super(url);
			this.addEventListener("message", e=>{
				const bytes=new Uint8Array(e.data);
				if (corrupt && isItemServerFrame(bytes) && bytes.length>1) {
					corrupt = false;
					e.stopImmediatePropagation();
					this.dispatchEvent(new MessageEvent("message",{data:bytes.slice(0,1).buffer}));
				}
			});
		}
	});
	const states:string[]=[], errors:unknown[]=[], checkpoints:number[]=[];
	let deferred=0;
	const listener=new EngineConnection(host,keys,{
		cursor:()=>0, checkpoint:(seq:number)=>checkpoints.push(seq),
		receive() {}, defer:()=>{deferred++;}, status:(s:string)=>states.push(s), problem:(e:unknown)=>errors.push(e),
	});
	t.after(()=>listener.disconnect());
	listener.connect();
	await until(()=>states.includes("synced"),"malformed frame must reconnect and replay");
	assert.equal(errors.length,1);
	assert.equal(deferred,0);
	assert.deepEqual(checkpoints,[1]);
});

test("a local storage failure preserves the replay cursor across a new connection", {timeout:15000}, async t=>{
	const {a,keys}=await creator(t);
	await a.ask(put(1),"ok");
	let unavailable=true, cursor=0;
	const applied:number[]=[], errors:unknown[]=[], states:string[]=[];
	const listener=new EngineConnection(host,keys,{
		cursor:()=>cursor, checkpoint:(seq:number)=>{cursor=seq;},
		receive(f:ItemServerFrame) {
			if (unavailable) throw Error("local write failed");
			if (f.t==="item") applied.push(f.seq);
		},
		defer(){throw Error("retry storage unavailable");},
		status:(s:string)=>states.push(s), problem:(e:unknown)=>errors.push(e),
	});
	t.after(()=>listener.disconnect());
	listener.connect();
	await until(()=>errors.length>0,"storage failure must stop checkpointing");
	assert.equal(cursor,0);
	assert.match(String(errors[0]),/retry storage unavailable/);
	unavailable=false;
	await until(()=>states.at(-1)==="synced","resume after storage recovers");
	assert.deepEqual(applied,[1]);
	assert.equal(cursor,1);
});

test("a rotation between fetching records and hello triggers a fresh membership fetch", async t => {
	const {setting, keys, a} = await creator(t);
	const pair = unpackPairing(keys.pairingPayload());
	const memberKeys = await fresh(setting, pair.vmk, pair.epoch, {number:pair.number, hash:pair.hash, pairedBy:pair.pairerId});
	const member = device(t, memberKeys);
	await member.synced();
	member.link.disconnect();
	const token = memberKeys.token.bind(memberKeys);
	let calls = 0;
	t.mock.method(memberKeys, "token", async () => {
		const value = await token();
		if (!calls++) {
			await keys.removeFromEngine(memberKeys.me.id);
			await removeOnWorker(host, keys);
			await until(()=>keys.epoch===1,"rotation before hello");
		}
		return value;
	});
	member.link.connect();
	await until(()=>member.states.at(-1)==="removed","refetched records must confirm removal");
});

test("unknown storage failures during each write leave it pending on the same session", async t => {
	const {a,db} = await creatorWithDb(t);
	const key = id(5,64);
	const snap = {t:"snapshotPut" as const,id:id(7),epoch:0,refs:[],names:sealed(1),chunks:[]};
	await a.ask(snap,"snapshotAnswer");
	db.exec("UPDATE engine_snapshots SET at=0");
	const p = {...put(1), keep:[{head:sealed(2),chunks:[]}]};
	for (const [event, table, frame, type] of [
		["INSERT","engine_versions", p, "refused"],
		["INSERT","engine_chunks", {t:"chunkPut", id:key, epoch:0, sealed:sealed(1)}, "chunkAnswer"],
		["INSERT","engine_snapshots", {...snap,id:id(8)}, "snapshotAnswer"],
		["DELETE","engine_snapshots", {t:"snapshotDelete", id:snap.id}, "snapshotAnswer"],
	] as const) {
		db.exec("CREATE TRIGGER fail_write BEFORE "+event+" ON "+table+" BEGIN SELECT RAISE(ABORT,'backend unavailable'); END");
		const f = await a.ask(frame,type);
		assert.ok("reason" in f && f.reason===(f.t==="refused" ? "full" : "temporary"));
		assert.equal(a.link.send(p),false,"pause writes during the retry backoff");
		db.exec("DROP TRIGGER fail_write");
		await a.synced();
	}
	assert.equal((await a.ask(p,"ok")).t,"ok");
	assert.equal((await a.ask({t:"chunkGet", id:key},"chunkMissing")).t,"chunkMissing");
	assert.equal((await a.ask({t:"snapshots"},"snapshotsDone")).t,"snapshotsDone");
	assert.ok(a.frames.some(f=>f.t==="snapshot" && f.id===snap.id));
	assert.equal(a.states.filter(s=>s==="connecting").length,1);
});

test("a stale hello token gets 4001, fetches membership again and admits the surviving member", async t => {
	const {setting, keys, a} = await creator(t);
	const pair = unpackPairing(keys.pairingPayload());
	const bKeys = await fresh(setting,pair.vmk,pair.epoch,{number:pair.number,hash:pair.hash,pairedBy:pair.pairerId});
	const b = device(t,bKeys);
	await b.synced();
	const stale = await keys.token();
	await keys.removeFromEngine(bKeys.me.id);
	await removeOnWorker(host, keys);
	await until(()=>keys.epoch===1 && b.states.at(-1)==="removed","committed rotation");
	a.link.disconnect();
	const token = keys.token.bind(keys);
	const fetchFrom = t.mock.method(keys,"fetchFrom");
	let hellos=0;
	t.mock.method(keys,"token",()=>++hellos===1 ? stale : token());
	const closed:number[]=[];
	const Real = globalThis.WebSocket;
	t.mock.method(globalThis,"WebSocket",class extends Real {
		constructor(url:string) {
			super(url);
			this.addEventListener("close", event=>closed.push(event.code));
		}
	});
	a.link.connect();
	await a.synced();
	assert.ok(closed.includes(4001));
	assert.equal(fetchFrom.mock.callCount(),2);
	assert.equal(hellos,2);
	assert.equal((await a.ask(put(1,0,1),"ok")).t,"ok");
});

test("an unfinished callback on an old socket leaves the replacement free to replay", async t => {
	const {a,keys}=await creator(t);
	await a.ask(put(1),"ok");
	const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
	const cursors:number[]=[];
	let deliveries=0;
	const listener=new EngineConnection(host,keys,{
		cursor:()=>cursors.at(-1) ?? 0,
		checkpoint:(seq:number)=>cursors.push(seq),
		receive:async (frame:ItemServerFrame)=>{
			if(frame.t==="item" && ++deliveries===1){entered.resolve();await release.promise;}
		},
		defer:(_frame:ItemServerFrame,error:unknown)=>{throw error;},status(){},problem(){},
	});
	t.after(()=>{release.resolve();listener.disconnect();});
	listener.connect();
	await entered.promise;
	listener.disconnect();
	listener.connect();
	await until(()=>cursors.length>0,"replay while the old callback is still pending");
	assert.deepEqual(cursors,[1]);
	assert.equal(deliveries,2);
	release.resolve();
});

test("competing membership records freeze before hello without scheduling a reconnect", async t => {
	const {keys}=await creator(t);
	const fetchFrom=t.mock.method(keys,"fetchFrom");
	const receive=keys.receive.bind(keys);
	t.mock.method(keys,"receive",async (records:never[])=>{
		await receive(records);
		keys.state.fork=[];
	});
	const observer=device(t,keys);
	await until(()=>observer.states.includes("frozen"),"expected verified fork to freeze");
	await delay(200);
	assert.equal(observer.states.at(-1),"frozen");
	assert.equal(fetchFrom.mock.callCount(),1);
	assert.equal(observer.link.send(put(1)),false);
});

test("a failed removal leaves membership, token and engine epoch usable", async t => {
	const { keys, a, db } = await creatorWithDb(t);
	const chunk = id(1, 64);
	await a.ask({ t: "chunkPut", epoch: 0, id: chunk, sealed: sealed(1) }, "chunkAnswer");
	const item = { ...put(1), keep: [{ head: sealed(9), chunks: [] }] };
	await a.ask(item, "ok");
	const ws = new WebSocket(host.replace("http", "ws") + "/vault/" + Buffer.from(keys.vaultId).toString("hex") + "?engine=2");
	ws.binaryType = "arraybuffer"; const wire = inbox(ws);
	await new Promise(resolve => ws.onopen = resolve);
	t.after(() => ws.close());
	wire.send(encodeClient({ t: "hello", token: await keys.token() }));
	await a.ask({ ...put(1, 1), release: [{ rev: 1, n: 1 }] }, "ok");
	const m = encodeClient({ t: "rotate", number: keys.state.head.number + 1, tokenHash: random(), blob: sealed(1), recovery: new Uint8Array() });
	const previous = db.prepare("SELECT count(*) n FROM records").get()!.n;
	db.exec("CREATE TRIGGER forbid_rotation BEFORE UPDATE ON auth BEGIN SELECT RAISE(ABORT,'backend interrupted'); END");
	const closed = new Promise<number>(resolve => ws.onclose = e => resolve(e.code));
	wire.send(m);
	assert.equal(await closed, 1013);
	assert.equal(db.prepare("SELECT count(*) n FROM records").get()!.n, previous);
	assert.equal(db.prepare("SELECT value FROM settings WHERE key='engineEpoch'").get()!.value, 0);
	assert.equal(db.prepare("SELECT value FROM settings WHERE key='engineHeadList'").get(), undefined);
	assert.equal((await a.ask(put(1, 2), "ok")).t, "ok");
});

test("pairing and recovery fetch engine membership before admission",async t=>{
	const setting=crypto.randomUUID(),keys=await fresh(setting),kit=await newRecovery(keys.vaultId);
	await keys.genesis(kit);
	const a=device(t,keys,Buffer.from(await claim(host),"hex")); await a.synced();
	const p=unpackPairing(keys.pairingPayload());
	const paired=await fresh(setting,p.vmk,p.epoch,{number:p.number,hash:p.hash,pairedBy:p.pairerId});
	await paired.validatePairing((await fetchRecords(host,keys.vaultId)).records);
	const recovered=await fresh(setting), result=await fetchRecords(host,keys.vaultId);
	await recovered.recover(kit.code,result.recovery,result.records,await newRecovery(keys.vaultId));
	assert.ok(recovered.recovering);
});

test("a refused daily sweep cannot retract a put or close its connection",async t=>{
	const {a,db}=await creatorWithDb(t);
	db.prepare("INSERT INTO engine_chunks VALUES(?,x'01',0)").run(id(99,64));
	db.exec("CREATE TRIGGER stop_sweep BEFORE DELETE ON engine_chunks BEGIN SELECT RAISE(ABORT,'daily row write limit exceeded'); END");
	try {
		assert.equal((await a.ask(put(1),"ok")).t,"ok");
		assert.ok(Number(db.prepare("SELECT value FROM settings WHERE key='enginePrune'").get()?.value)>0);
		assert.equal((await a.ask({t:"version",item:id(1),rev:1,n:0},"version")).t,"version");
		assert.equal((await a.ask(put(1,1),"ok")).t,"ok");
		assert.equal(a.states.filter(s=>s==="connecting").length,1);
	} finally { db.exec("DROP TRIGGER stop_sweep"); }
});

test("only a capacity refusal reclaims space, even if both stamp writes fail",async t=>{
	const {keys,db}=await creatorWithDb(t);
	const {MAX_MARK}=await import("../src/wire.ts");
	const total=MAX_MARK+1;
	db.prepare("WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<?) INSERT INTO engine_chunks SELECT printf('%064x',i),x'01',0 FROM ids").run(total);
	const count=()=>db.prepare("SELECT count(*) n FROM engine_chunks").get()!.n;
	const refuse=(why:string)=>db.exec("CREATE TRIGGER refuse_put BEFORE INSERT ON engine_heads BEGIN SELECT RAISE(ABORT,'"+why+"'); END");
	const drop=()=>db.exec("DROP TRIGGER refuse_put");
	db.exec("CREATE TRIGGER full_stamp BEFORE INSERT ON settings WHEN NEW.key='enginePrune' BEGIN SELECT RAISE(ABORT,'SQLITE_FULL'); END");
	const ws=new WebSocket(host.replace("http","ws")+"/vault/"+Buffer.from(keys.vaultId).toString("hex")+"?engine=2");
	ws.binaryType="arraybuffer"; const wire=inbox(ws);
	await new Promise(resolve=>ws.onopen=resolve);
	async function attempt(){wire.send(encodeItemClient(put(1))); return decodeItemServer(await wire.read());}
	t.after(()=>ws.close());
	wire.send(encodeClient({t:"hello",token:await keys.token()}));
	refuse("daily row write limit exceeded");
	assert.equal((await attempt()).reason,"daily");assert.equal(count(),total);
	drop();refuse("SQLITE_FULL");
	assert.equal((await attempt()).reason,"full");assert.equal(count(),1);
	assert.equal((await attempt()).reason,"full");assert.equal(count(),1);
	assert.equal(db.prepare("SELECT value FROM settings WHERE key='enginePrune'").get(),undefined);
	drop(); db.exec("DROP TRIGGER full_stamp");
	assert.equal((await attempt()).t,"ok");
});

test("cleanup retries its daily stamp after the first deletion makes room",async t=>{
	const {a,db}=await creatorWithDb(t);
	db.prepare("INSERT INTO engine_chunks VALUES(?,x'01',0)").run(id(99,64));
	db.exec("CREATE TRIGGER no_stamp_space BEFORE INSERT ON settings WHEN NEW.key='enginePrune' AND EXISTS(SELECT 1 FROM engine_chunks) BEGIN SELECT RAISE(ABORT,'SQLITE_FULL'); END");
	assert.equal((await a.ask(put(1),"ok")).t,"ok");
	assert.equal(db.prepare("SELECT count(*) n FROM engine_chunks").get()!.n,0);
	assert.ok(Number(db.prepare("SELECT value FROM settings WHERE key='enginePrune'").get()?.value)>0);
});

test("two removals, a revoked publisher, lost replies and two publishers for the surviving epoch", {timeout:30000}, async t => {
    const {keys, setting, a} = await creator(t);
    async function pair() {
        const p = unpackPairing(keys.pairingPayload());
        const member = await fresh(setting,p.vmk,p.epoch,{number:p.number,hash:p.hash,pairedBy:p.pairerId});
        const d = device(t,member);
        await d.synced();
        await until(() => keys.state.head.members.some((m: {id: Uint8Array}) => Buffer.from(m.id).equals(member.me.id)), "enrollment");
        return {member,d};
    }
    const first = await pair(), scanning = await pair(), offline = await pair();
    const sealer=new ItemSeal(keys,{},new OpenBudget(100000));
    async function note(n:number,expect:number,text:string){
        const p=put(n,expect,keys.epoch),path=n+".md";
        const head={vault:sealer.vault,item:p.item,incarnation:p.inc,op:p.op,epoch:p.epoch,rev:expect+1,
            kind:"note",version:1,path,deleted:false,content:text,last:{}};
        return {t:"put",...await sealer.put({...p,head,path},()=>assert.fail("Expected an inline note"))};
    }
    await a.ask(await note(2,0,"untouched"),"ok");
    await a.ask({...await note(1,0,"first"), keep:[{head:sealed(44),chunks:[]}]}, "ok");
    await until(() => offline.d.frames.some(f => f.t === "item" && f.item === id(1)), "queued offline head");
    const dir = mkdtempSync(join(tmpdir(),"ownsync-inbox-"));
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    const local = join(dir,"offline.sqlite");
    const disk = new DatabaseSync(local);
    disk.exec("CREATE TABLE inbox(packet BLOB); CREATE TABLE pins(epoch INTEGER PRIMARY KEY, ref TEXT)");
    disk.prepare("INSERT INTO inbox VALUES(?)").run(encodeItemServer(offline.d.frames.find(f => f.t === "item" && f.item === id(1))!));
    disk.close();
    offline.d.link.disconnect();
    const url = host.replace("http","ws") + "/vault/" + Buffer.from(keys.vaultId).toString("hex") + "?engine=2";
    async function connect(token: Uint8Array) {
        const ws = new WebSocket(url); ws.binaryType = "arraybuffer";
        const w = inbox(ws);
        await new Promise<void>((resolve,reject) => { ws.onopen = () => resolve(); ws.onerror = reject; });
        t.after(() => ws.close());
        w.send(encodeClient({t:"hello",token}));
        return {w,ws};
    }
    const old = await first.member.token();
    async function remove(member: typeof keys, kit?: Awaited<ReturnType<typeof newRecovery>>) {
        const {w,ws} = await connect(await keys.token());
        await keys.removeFromEngine(member.me.id,kit);
        const p = keys.state.pending!, epoch = keys.epoch + 1;
        const hash = Buffer.from(p.hash).toString("hex");
        const closed = new Promise(resolve => ws.addEventListener("close",resolve,{once:true}));
        // Drop the whole answer at the socket. Confirmation uses a fresh fetch of the chain.
        ws.addEventListener("message", () => ws.close(),{once:true});
        w.send(encodeClient({t:"rotate", ...p, tokenHash:p.tokenHash}));
        await closed;
        await until(() => keys.epoch === epoch && !keys.state.pending,"lost removal answer");
        assert.equal(keys.state.seen[p.number],hash);
    }
    await first.d.ask(await note(1,1,"before removal"), "ok");
    const kit = await newRecovery(keys.vaultId);
    await remove(first.member,kit);
    assert.deepEqual((await fetchRecords(host,keys.vaultId)).recovery,kit.sealed);
    const writer = (async () => {
        const results = [];
        for (let i=0;i<4;i++) {
            await delay(250);
            results.push(await refusedSocket(url,[encodeClient({t:"hello",token:old}),encodeItemClient(put(50+i))]));
        }
        return results;
    })();
    await until(() => scanning.member.epoch === 1,"publisher received new key");
    const {w:delayed, ws:revoked} = await connect(await scanning.member.token());
    assert.deepEqual(await lists.lookup(delayed),{t:"noList",activeEpoch:1});
    const oldScan = await lists.heads(delayed,1);
    assert.equal(oldScan.entries.length,2);
    const firstOpening = await scanning.d.link.verifiedOpening(1);
    assert.ok(firstOpening);
    const staleRef = await lists.stage(delayed,keys.vaultId,scanning.member.vmk,
        {epoch:1,opening:firstOpening,seq:oldScan.seq},oldScan.entries);
    const paused = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const inProgress = lists.publishIfMissing({
        send:delayed.send, async read() {
            const bytes = await delayed.read();
            if (isItemServerFrame(bytes) && decodeItemServer(bytes).t === "item") {
                paused.resolve(); await resume.promise;
            }
            return bytes;
        }
    },keys.vaultId,1,() => ({opening:firstOpening,vmk:scanning.member.vmk}),undefined,
        async () => { throw Error("Revoked publisher reached installation"); });
    await paused.promise;
    const lostAccess = new Promise<number>(resolve => revoked.onclose = e => resolve(e.code));
    await remove(scanning.member);
    assert.equal(await lostAccess,4003);
    resume.resolve();
    await assert.rejects(inProgress,/socket closed|WebSocket is not open/i);
    assert.deepEqual(await writer,[4001,4001,4001,4001]);
    assert.equal(scanning.member.epoch,1);

    const {w:x,ws:dropAnswer} = await connect(await keys.token());
    const {w:y} = await connect(await keys.token());
    assert.deepEqual(await lists.lookup(x),{t:"noList",activeEpoch:2});
    x.send(encodeRotation({t:"installList",...staleRef}));
    assert.deepEqual(decodeRotationAnswer(await x.read()),{t:"rotationRefused",reason:"epoch"});
    const coords = {epoch:2,opening:await a.link.verifiedOpening(2)};
    assert.ok(coords.opening);
    x.send(encodeRotation({t:"installList",...coords,seq:0,chunks:[id(123,64)]}));
    assert.deepEqual(decodeRotationAnswer(await x.read()),{t:"rotationRefused",reason:"chunk"});
    // The old clash still needs a line even though its head is now current.
    // The offline reader missed both removals. Fail its first auxiliary membership read.
    createRequire(new URL("../../plugin/package.json",import.meta.url))("fake-indexeddb/auto");
    const db=new ClientDatabase(crypto.randomUUID()), files=new Map<string,string>(), statuses:string[]=[], problems:string[]=[];
    const reader=new VaultClient(host,offline.member,db,{
        status:(s:string)=>statuses.push(s), problem:(_:unknown,e:Error)=>problems.push(e.message),
        async attach(h:{item:string}){return {disk:files.get(h.item),adapter:{
            sample:()=>({value:files.get(h.item)??"",generation:0,diskGeneration:0}),
            install(q:{target:string}){files.set(h.item,q.target);return "installed"},
            prepare(){},alternatePath:()=>assert.fail("Unexpected rename")
        },merge:()=>assert.fail("Unexpected local edit")}}
    },"survivor",new OpenBudget(100000));
    t.after(async()=>{reader.disconnect();await db.close()});
    let dropped=0;
    const realSend=WebSocket.prototype.send;
    const fault=t.mock.method(WebSocket.prototype,"send",function(this:WebSocket,data:Uint8Array){
        if(!dropped && data[0]===encodeClient({t:"fetch",from:0})[0] && decodeClient(data).from===0){
            dropped++;this.close();return;
        }
        realSend.call(this,data);
    });
    reader.connect();
    await until(()=>dropped===1 && problems.length===1 && statuses.includes("offline") &&
        reader["status"]==="synced" && statuses.at(-1)==="catching up" && !reader["tasks"].size,"reader recovered from membership failure");
    fault.mock.restore();
    assert.deepEqual(problems,["the Worker closed the connection"]);
    assert.equal(statuses.at(-1),"catching up");
    assert.equal(files.size,0);
    const queued=()=>db.entries(reader["prefix"]+"in/");
    assert.deepEqual((await queued()).map((h:Head)=>h.item).sort(),[id(1),id(2)]);
    const disconnects=statuses.filter(s=>s==="offline").length;
    const currentEdit=await note(1,2,"current edit");
    await a.ask(currentEdit,"ok");
    await a.ask(await note(3,0,"new note"),"ok");
    await until(()=>files.get(id(1))==="current edit" && files.get(id(3))==="new note","current files before publication");
    await reader.flush(id(2));
    assert.equal(files.has(id(2)),false);
    assert.deepEqual((await queued()).map((h:Head)=>h.item),[id(2)]);
    assert.equal(statuses.at(-1),"catching up");
    async function prepare(w: typeof x) {
        const scan = await lists.heads(w,2);
        assert.deepEqual(scan.entries.map((e:{item:string})=>e.item),[id(2)]);
        const copies = await lists.clashes(w,2);
        assert.equal(copies.length,1);
        return lists.stage(w,keys.vaultId,keys.vmk,{...coords,seq:scan.seq},[...scan.entries,...copies]);
    }
    const left = await prepare(x), right = await prepare(y);
    assert.notDeepEqual(left.chunks,right.chunks);
    const lost = new Promise(resolve => dropAnswer.onclose = resolve);
    dropAnswer.addEventListener("message", () => dropAnswer.close(),{once:true});
    x.send(encodeRotation({...left,t:"installList"}));
    const winner = await lists.install(y,right);
    await lost;
    await reader.flush(id(1)); // Its current edit already superseded its last queued frame.
    assert.equal(statuses.at(-1),"synced");
    assert.equal(files.has(id(2)),false);
    await reader.flush(id(2));
    assert.equal(files.get(id(2)),"untouched");
    assert.deepEqual(await queued(),[]);
    assert.equal(statuses.at(-1),"synced");
    assert.equal(statuses.filter(s=>s==="offline").length,disconnects);
    assert.deepEqual(problems,["the Worker closed the connection"]);
    reader.disconnect();
    const {w:restart} = await connect(await keys.token());
    assert.deepEqual(await lists.lookup(restart),winner);
    assert.ok([left,right].some(r => r.chunks[0] === winner.chunks[0]));
    // The survivor was disconnected from both removals. Its own verified records determine the opening.
    offline.d.link.connect(); await offline.d.synced();
    const survivor = offline.member;
    assert.equal(survivor.epoch,2);
    const checked = {epoch:2,opening:await offline.d.link.verifiedOpening(2)};
    assert.deepEqual(checked,coords);
    const readLocal = new DatabaseSync(local);
    const packet = readLocal.prepare("SELECT packet FROM inbox").get()!.packet as Uint8Array;
    readLocal.close();
    const remember = async (ref: typeof winner) => {
        const db = new DatabaseSync(local);
        try {
            db.prepare("INSERT OR IGNORE INTO pins VALUES(?,?)").run(ref.epoch,JSON.stringify(ref));
            return JSON.parse(String(db.prepare("SELECT ref FROM pins WHERE epoch=?").get(ref.epoch)!.ref));
        } finally { db.close(); }
    };
    const {w:z} = await connect(await survivor.token());
    const list = await lists.publishIfMissing(z,keys.vaultId,2,() => ({vmk:survivor.vmk,opening:checked.opening}),undefined,remember);
    assert.equal(await list.permits(2,decodeItemServer(packet),0,"live"),false);
    assert.ok(await list.permits(2,{item:id(1),rev:1,epoch:0,head:sealed(44)},1,"unresolved"));
    const other = left.chunks[0] === winner.chunks[0] ? right : left;
    await assert.rejects(lists.openWinner(z,keys.vaultId,survivor.vmk,other,checked,remember),/Competing/);

    // An enrollment leaves the opening record and winner intact. The next removal retains this predecessor.
    const joined = await pair();
    const {w:enrolled} = await connect(await joined.member.token());
    assert.deepEqual(await lists.lookup(enrolled),winner);
    await remove(joined.member);
    const {w:next} = await connect(await keys.token());
    assert.deepEqual(await lists.lookup(next),{...winner,activeEpoch:3});
    const pin = await remember(winner);
    const thirdOpening = await a.link.verifiedOpening(3);
    assert.ok(thirdOpening);
    const successor = await lists.publishIfMissing(next,keys.vaultId,3,(epoch:number) => ({
        opening:epoch===pin.epoch ? pin.opening : thirdOpening,vmk:keys.keyFor(epoch)
    }),pin,remember);
    assert.equal(successor.epoch,3);
    assert.ok(await successor.permits(3,{item:id(1),rev:3,epoch:2,head:currentEdit.head},0,"live"));
    assert.ok(await successor.permits(3,{item:id(1),rev:1,epoch:0,head:sealed(44)},1,"unresolved"));
});

test("a pending removal lands even while the device's item cursor is unavailable", async t => {
    const {keys,a,setting} = await creator(t), p = unpackPairing(keys.pairingPayload());
    const peerKeys = await fresh(setting,p.vmk,p.epoch,{number:p.number,hash:p.hash,pairedBy:p.pairerId});
    const peer = device(t,peerKeys);
    await peer.synced();
    await until(() => keys.state.head.members.length === 2,"enrollment");
    a.link.disconnect();
    await keys.removeFromEngine(peerKeys.me.id);
    const opened = Promise.withResolvers<number>();
    const link = new EngineConnection(host,keys,{
        cursor:() => opened.promise, checkpoint() {}, receive() {}, defer() {}, status() {}, problem:assert.fail
    });
    t.after(() => { opened.resolve(0); link.disconnect(); });
    link.connect();
    await until(() => peer.states.at(-1) === "removed","removal before item cursor");
    const hash = Buffer.from(keys.pendingOffer.hash).toString("hex");
    opened.resolve(0);
    await until(() => keys.epoch === 1 && !keys.state.pending,"exact removal answer");
    assert.equal(Buffer.from(keys.state.head.hash).toString("hex"),hash);
});
