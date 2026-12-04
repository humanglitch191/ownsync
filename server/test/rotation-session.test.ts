// Drive the production frame and rotation handlers with a suspended owner RPC.
// The socket returns a fresh attachment snapshot just as workerd does.
import { timingSafeEqual } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import ts from "typescript";
import { CLOSE, decodeServer, encodeClient, type ClientFrame, type ServerFrame } from "../src/wire.ts";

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

function legacyVault(otherVaultWritesToday: () => Promise<number>, migrated = false) {
	const oldToken = "previous token";
	const vault: InstanceType<typeof Vault> = Object.assign(Object.create(Vault.prototype), {
		token: oldToken, migrated,
		env: { OWNER: { idFromName: () => "owner", get: () => ({ otherVaultWritesToday }) } },
		// Omit peer close notifications so the resumed handler must enforce authorization itself.
		ctx: { getWebSockets: () => [], storage: { transactionSync: (run: () => void) => run() } },
		sql: { exec: () => ({ one: () => ({ n: 0 }), toArray: () => [] }) },
		count() {}, write() {}, sendRecords() {}, rowsWrittenToday: () => 0,
	});
	function socket() {
		let attachment = { token: oldToken, table: "table session", live: false };
		const closes: number[] = [], replies: ServerFrame[] = [];
		return { closes, replies, deserializeAttachment: () => structuredClone(attachment),
			serializeAttachment(value: typeof attachment) { attachment = structuredClone(value); },
			send(bytes: Uint8Array) { replies.push(decodeServer(bytes)); }, close(code: number) { closes.push(code); } };
	}
	const handle = (ws: ReturnType<typeof socket>, frame: ClientFrame) =>
		vault.webSocketMessage(ws as never, encodeClient(frame).buffer as ArrayBuffer);
	return { socket, handle };
}

test("a legacy reseal closes update-needed without asking the owner", async () => {
	let asked = false;
	const { socket, handle } = legacyVault(async () => { asked = true; return 0; }, true);
	const sender = socket();
	const id = new Uint8Array(16);
	await handle(sender, { t: "reseal", base: 1, req: id, file: id, record: id });
	assert.deepEqual(sender.closes, [CLOSE.updateNeeded]);
	assert.deepEqual(sender.replies, []);
	assert.equal(asked, false);
});

for (const rotatedHere of [true, false]) {
	test(`migrationEstimate resumes after rotation on ${rotatedHere ? "this socket" : "another socket"}`, async () => {
		const entered = Promise.withResolvers<void>(), usage = Promise.withResolvers<number>();
		const { socket, handle } = legacyVault(() => { entered.resolve(); return usage.promise; });
		const sender = socket(), rotating = rotatedHere ? sender : socket();
		const estimate = { t: "migrationEstimate", writes: 1 } as const;
		const budget = { t: "migrationBudget", allowed: true };
		const pending = handle(sender, estimate);
		try {
			const first = await Promise.race([entered.promise.then(() => "entered"), pending.then(() => "returned")]);
			assert.equal(first, "entered", "estimate enters the owner RPC before returning");
			assert.deepEqual(sender.closes, []);
			assert.deepEqual(sender.replies, [], "estimate is suspended on the owner RPC");
			const tokenHash = crypto.getRandomValues(new Uint8Array(32));
			await handle(rotating, { t: "rotate", number: 0, tokenHash, recovery: new Uint8Array(), blob: new Uint8Array(16) });
			assert.equal(rotating.deserializeAttachment().token, Buffer.from(tokenHash).toString("hex"));
			assert.deepEqual(sender.replies, [], "rotation completes before the owner replies");
		} finally { usage.resolve(0); }
		await pending;
		assert.deepEqual(sender.replies, rotatedHere ? [budget] : [], "a stale socket must receive no budget");
		assert.deepEqual(sender.closes, rotatedHere ? [] : [CLOSE.unauthorized]);
		await handle(rotating, estimate);
		assert.deepEqual(rotating.replies, rotatedHere ? [budget, budget] : [budget]);
		assert.deepEqual(rotating.closes, []);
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
