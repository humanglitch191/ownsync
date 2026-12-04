// Drive the production frame and rotation handlers with a suspended owner RPC.
// The socket returns a fresh attachment snapshot just as workerd does.
import { timingSafeEqual } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import ts from "typescript";
import { CLOSE, encodeServer, decodeServer, encodeClient, type ClientFrame } from "../src/wire.ts";

const hooks = registerHooks({resolve(specifier, context, next) {
	if (specifier === "cloudflare:workers") return {url:"data:text/javascript,export class DurableObject { constructor(ctx, env) {this.ctx=ctx; this.env=env} }", shortCircuit:true};
	if (context.parentURL?.includes("/server/src/") && specifier.startsWith("./")) return next(specifier + ".ts", context);
	return next(specifier, context);
}, load(url, context, next) {
	if (url.endsWith("/server/src/dashboard.ts")) return {format:"module", shortCircuit:true,
		// Its constructor has parameter properties, which Node's own type stripping refuses.
		source:ts.transpileModule(readFileSync(new URL(url), "utf8"), {compilerOptions:{module:ts.ModuleKind.ESNext, target:ts.ScriptTarget.ESNext}}).outputText};
	return next(url, context);
}});
const {Vault} = await import("../src/index.ts");
const {encodeItemClient} = await import("../src/itemsCodec.ts");
hooks.deregister();

test("a legacy reseal closes update-needed; a migration estimate suspends on the owner and survives it", async () => {
	// These four tests used to be "reseal/migrationEstimate resumes after rotation on this/another socket".
	// Plan 023 closed reseal (it still closes here), but the pre-table migration exemption re-opened
	// migrationEstimate — the one legacy frame left that awaits an owner RPC — so the suspension it
	// covers is live again: the handler re-checks the socket's token after the await.
	for (const operation of ["reseal", "migrationEstimate"] as const) {
		let asked = false;
		const oldToken = "previous token";
		const vault = Object.assign(Object.create(Vault.prototype), {
			token:oldToken, migrated:operation === "reseal",
			env:{OWNER:{idFromName:() => "owner", get:() => ({otherVaultWritesToday() { asked = true; return Promise.resolve(0); }})}},
			ctx:{getWebSockets:() => [], storage:{transactionSync:(run:()=>void) => run()}}, sql:{exec:() => ({one:() => ({n:0}), toArray:() => []})},
			count() {}, write() {}, sendRecords() {}, rowsWrittenToday:() => 0,
		});
		function socket() {
			let attachment = {token:oldToken, table:"table session", live:false};
			const closes: number[] = [], replies: string[] = [];
			return {closes, replies, deserializeAttachment:() => structuredClone(attachment),
				serializeAttachment:(a:typeof attachment) => { attachment = structuredClone(a); },
				send:(bytes:Uint8Array) => replies.push(decodeServer(bytes).t), close:(code:number) => closes.push(code)};
		}
		const sender = socket();
		const id = new Uint8Array(16);
		const handle = (instance: object, ws: ReturnType<typeof socket>, frame:ClientFrame) =>
			(instance as {webSocketMessage(ws: unknown, bytes: ArrayBuffer): Promise<void>}).webSocketMessage(ws, encodeClient(frame).buffer);
		if (operation === "reseal") {
			await handle(vault, sender, {t:operation, base:1, req:id, file:id, record:id});
			assert.deepEqual(sender.closes, [CLOSE.updateNeeded]);
			assert.deepEqual(sender.replies, []);
			assert.equal(asked, false, "reseal must not ask the owner");
		} else {
			// No rotation during the await: the estimate is answered with a budget.
			await handle(vault, sender, {t:operation, writes:1});
			assert.deepEqual(sender.closes, []);
			assert.deepEqual(sender.replies, ["migrationBudget"]);
			assert.equal(asked, true, "the estimate asks the owner for the shared budget");
			// A rotation that lands while the estimate awaits the owner is caught after it.
			const rotated = Object.assign(Object.create(Vault.prototype), vault, {});
			rotated.token = "rotated token";
			rotated.env = {OWNER:{idFromName:() => "owner", get:() => ({otherVaultWritesToday() {
				rotated.token = "rotated anyway"; return Promise.resolve(0);
			}})}};
			const stale = socket();
			await handle(rotated, stale, {t:operation, writes:1});
			assert.deepEqual(stale.closes, [CLOSE.unauthorized], "the rotated socket is closed after the await");
			assert.deepEqual(stale.replies, []);
		}
	}
});


// Production dispatch is synchronous except for gated hello. Inject a rotation at
// its boundaries, including reentrant schedules workerd itself serializes.
async function engineVault() {
	const token = crypto.getRandomValues(new Uint8Array(32));
	let hash = new Uint8Array(await crypto.subtle.digest("SHA-256", token));
	const hashHex = () => Buffer.from(hash).toString("hex");
	let record = 0;
	const hooks: {readAuth?(): void; peers?(): void; records?(): void} = {};
	const sql = {exec(query: string) {
		if (query.includes("sqlite_master")) return {toArray: () => []};
		if (query.includes("token_hash FROM auth")) return {one: () => {
			hooks.readAuth?.();
			return {token_hash: hash};
		}};
		return {one: () => ({n: record})};
	}};
	const ctx = {storage: {sql, transactionSync: (run: () => void) => run()},
		blockConcurrencyWhile: (run: () => Promise<number>) => run(),
		getWebSockets() { hooks.peers?.(); return []; }};
	const vault = new Vault(ctx as never, {} as never);
	Object.assign(vault, {token: hashHex(), engineEpoch: 0,
		items: {since: () => [], cursor: () => 0},
		count() {}, flush() {}, engineRecovery: () => false, sendRecords() { hooks.records?.(); },
		write(query: string, param: Uint8Array) {
			if (query.includes("INSERT INTO records")) record++;
			if (query.includes("UPDATE auth")) hash = param;
		},
	});
	function socket(admitted = true) {
		let state = {token: admitted ? hashHex() : null, epoch: 0, engine: true, live: false};
		return {closes: [] as number[], deserializeAttachment: () => structuredClone(state),
			serializeAttachment(value: typeof state) {state = structuredClone(value);},
			send(_frame: Uint8Array) {}, close(code: number) {this.closes.push(code);}};
	}
	const handle = (s: ReturnType<typeof socket>, bytes: Uint8Array) => vault.webSocketMessage(s as never, bytes.buffer as ArrayBuffer);
	const rotate = (s: ReturnType<typeof socket>) => handle(s, encodeClient({t:"rotate", number:record,
		tokenHash:crypto.getRandomValues(new Uint8Array(32)), recovery:new Uint8Array(), blob:token}));
	return {vault, token, hooks, hashHex, socket, handle, rotate};
}

test("hello installs only the token whose digest was checked", async t => {
	// Supply workerd's byte comparison in this Node handler fixture.
	Object.defineProperty(crypto.subtle, "timingSafeEqual", {configurable:true, value:timingSafeEqual});
	t.after(() => Reflect.deleteProperty(crypto.subtle, "timingSafeEqual"));
	const v = await engineVault(), joining = v.socket(false), rotating = v.socket();
	const original = v.hashHex();
	v.hooks.readAuth = () => queueMicrotask(() => { void v.rotate(rotating); });
	await v.handle(joining, encodeClient({t:"hello", token:v.token}));
	assert.notEqual(v.hashHex(), original);
	assert.equal(joining.deserializeAttachment().token, original);
	assert.equal(joining.deserializeAttachment().epoch, 0);
	await v.handle(joining, encodeItemClient({t:"since",seq:0}));
	assert.deepEqual(joining.closes, [CLOSE.unauthorized]);
});

for (const same of [true, false]) {
	test("rotation at engine done, append reply and close boundaries, rotating " + (same ? "here" : "elsewhere"), async () => {
		for (const boundary of ["done","append","close"] as const) {
			const v = await engineVault(), sender = v.socket(), rotating = same ? sender : v.socket();
			const run = () => { void v.rotate(rotating); };
			if (boundary === "done") {
				sender.send = run;
				await v.handle(sender, encodeItemClient({t:"since",seq:0}));
			} else if (boundary === "append") {
				v.hooks.records = () => { delete v.hooks.records; run(); };
				await v.handle(sender, encodeClient({t:"append",number:0,recovery:new Uint8Array(),blob:v.token}));
			} else {
				v.hooks.peers = () => { delete v.hooks.peers; run(); };
				await v.vault.webSocketClose(sender as never, 1000);
			}
			assert.equal(rotating.deserializeAttachment().token, v.hashHex(), boundary);
			assert.equal(rotating.deserializeAttachment().epoch, 1, boundary);
			assert.equal(sender.deserializeAttachment().token === v.hashHex(), same, boundary);
		}
	});
}

test("a second rotation during peer notification leaves the newest binding on the rotating socket", async () => {
	const v = await engineVault(), sender = v.socket(), oldPeer = v.socket();
	v.hooks.peers = () => {
		delete v.hooks.peers;
		void v.rotate(oldPeer);
		void v.rotate(sender);
	};
	await v.rotate(sender);
	assert.equal(sender.deserializeAttachment().epoch, 2);
	assert.equal(sender.deserializeAttachment().token, v.hashHex());
	assert.equal(oldPeer.deserializeAttachment().epoch, 0);
	assert.deepEqual(oldPeer.closes, [CLOSE.unauthorized]);
});
