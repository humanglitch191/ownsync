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

for (const operation of ["reseal", "migrationEstimate"] as const) for (const rotatedHere of [true, false]) {
	test(operation + " resumes after rotation on " + (rotatedHere ? "this socket" : "another socket"), async () => {
		const entered = Promise.withResolvers<void>(), usage = Promise.withResolvers<number>();
		const oldToken = "previous token", tokenHash = crypto.getRandomValues(new Uint8Array(32));
		const vault = Object.assign(Object.create(Vault.prototype), {
			token:oldToken, migrated:operation === "reseal",
			env:{OWNER:{idFromName:() => "owner", get:() => ({otherVaultWritesToday() { entered.resolve(); return usage.promise; }})}},
			ctx:{getWebSockets:() => [], storage:{transactionSync:(run:()=>void) => run()}}, sql:{exec:() => ({one:() => ({n:0})})},
			count() {}, write() {}, sendRecords() {}, rowsWrittenToday:() => 0,
			changeAttachment(ws: WebSocket, f: Extract<ClientFrame,{t:"reseal"}>) {
				ws.send(encodeServer({t:"ok", req:f.req, seq:f.base}));
			},
		});
		function socket() {
			let attachment = {token:oldToken, table:"table session", live:false};
			const closes: number[] = [], replies: string[] = [];
			return {closes, replies, deserializeAttachment:() => structuredClone(attachment),
				serializeAttachment:(a:typeof attachment) => { attachment = structuredClone(a); },
				send:(bytes:Uint8Array) => replies.push(decodeServer(bytes).t), close:(code:number) => closes.push(code)};
		}
		const sender = socket(), rotating = rotatedHere ? sender : socket();
		const id = new Uint8Array(16);
		const handle = (ws: ReturnType<typeof socket>, frame:ClientFrame) => vault.webSocketMessage(ws, encodeClient(frame).buffer);
		const pending = handle(sender, operation === "reseal" ? {t:operation, base:1, req:id, file:id, record:id} : {t:operation, writes:1});
		await entered.promise;
		await handle(rotating, {t:"rotate", number:0, tokenHash, recovery:new Uint8Array(), blob:id});
		assert.equal(rotating.deserializeAttachment().token, Buffer.from(tokenHash).toString("hex"));
		usage.resolve(0);
		await pending;
		assert.deepEqual(sender.closes, rotatedHere ? [] : [CLOSE.unauthorized]);
		assert.deepEqual(sender.replies, rotatedHere ? [operation === "reseal" ? "ok" : "migrationBudget"] : []);
		assert.equal(rotating.deserializeAttachment().token, Buffer.from(tokenHash).toString("hex"));
	});
}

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
