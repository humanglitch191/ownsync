import { IDBFactory } from "fake-indexeddb";
import { HistoryDb } from "../src/historyDb";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const stub = fileURLToPath(new URL("./obsidian-events.ts", import.meta.url));
const jiti = createJiti(import.meta.url, {alias: {obsidian: stub}, tryNative: false});
const load = <T>(path: string): T => jiti(path) as T;
const obsidian = load<typeof import("./obsidian-events")>(stub);
const { Events, TFile, MarkdownView } = obsidian;
const { Doc } = load<typeof import("yjs")>("yjs");
const Plugin = load<typeof import("../src/main")>("../src/main.ts").default;
const { Engine } = load<typeof import("../src/core/engine")>("../src/core/engine.ts");
const { IdbStore } = load<typeof import("../src/idbStore")>("../src/idbStore.ts");
const { TableDisk } = load<typeof import("../src/tableDisk")>("../src/tableDisk.ts");
const { VaultKeys, vaultIdOf } = load<typeof import("../src/keys")>("../src/keys.ts");
const { Transport } = load<typeof import("../src/transport")>("../src/transport.ts");
const { installHistory } = load<typeof import("../src/history")>("../src/history.ts");
const { hex, recordHash, unpackStored } = load<typeof import("../../protocol/ownsync")>("../../protocol/ownsync.ts");
const { encodeServer } = load<typeof import("../../server/src/wire")>("../../server/src/wire.ts");

function latch() {
	let release!: () => void;
	const done = new Promise<void>(resolve => { release = resolve; });
	return {done, release};
}

function sessionHost(t: TestContext) {
	const vault = Object.assign(new Events(), {configDir: ".settings"});
	const workspace = new Events();
	const app = {vault, workspace, loadLocalStorage: () => null, saveLocalStorage: () => {}, secretStorage: {getSecret: () => "ring", setSecret: (_id: string, _value: string) => {}}};
	const plugin = new Plugin(app as never, {id:"ownsync"} as never);
	plugin.settings.host = "https://example.com"; plugin.settings.vaultId = "vault";
	Object.assign(plugin, {setStatus: (status: typeof plugin.status) => { plugin.status = status; }});
	const closed: string[] = [], sockets: string[] = [];
	Object.assign(globalThis, { window: globalThis, activeDocument: {visibilityState: "hidden"}, indexedDB: {open(name: string) {
		const req = {result: {close: () => closed.push(name)}, onsuccess: () => {}};
		queueMicrotask(() => req.onsuccess()); return req;
	}} });
	t.mock.method(VaultKeys, "open", async (vaultId: string) => ({vaultId: await vaultIdOf(vaultId), me:{id:new Uint8Array(16)}, state:{}, token: async () => new Uint8Array(32)}));
	t.mock.method(Transport.prototype, "connect", async () => { sockets.push("connected"); });
	const listeners = () => vault.refs.size + workspace.refs.size;
	return {plugin, app, closed, sockets, listeners, vault, workspace};
}

test("concurrent restart and attachment setting changes serialize; shutdown detaches before history drains", async t => {
	const {plugin, sockets, closed, listeners} = sessionHost(t);
	const starting = latch(), allowStart = latch();
	let starts = 0;
	t.mock.method(Engine.prototype, "start", async () => {
		starts++; starting.release(); await allowStart.done;
	});
	const first = plugin.restart(); await starting.done;
	const refs = listeners(); assert.ok(refs > 0);
	const toggle = plugin.setAttachments(false);
	allowStart.release(); await Promise.all([first, toggle]);
	assert.equal(starts, 2);
	assert.equal(closed.length, 1); assert.equal(listeners(), refs);
	assert.equal(sockets.length, 2);
	const draining = latch(), allowDrain = latch();
	t.mock.method(plugin.session!.historyBackup, "idle", () => { draining.release(); return allowDrain.done; });
	const restart = plugin.restart(); await draining.done;
	assert.equal(listeners(), 0);
	const again = plugin.restart(), unload = plugin.onunload();
	allowDrain.release(); await Promise.all([restart, again, unload]);
	assert.equal(closed.length, 2); assert.equal(starts, 2);
	assert.equal(plugin.session, null);
});

test("unload during startup detaches synchronously and prevents a late connection", async t => {
	const {plugin, listeners, closed, sockets} = sessionHost(t);
	const started = latch(), resume = latch();
	t.mock.method(Engine.prototype, "start", async () => { started.release(); await resume.done; });
	const restart = plugin.restart(); await started.done;
	assert.ok(listeners() > 0);
	const unload = plugin.onunload();
	assert.equal(listeners(), 0);
	resume.release(); await Promise.all([unload, restart]);
	assert.deepEqual(sockets, []); assert.equal(closed.length, 1); assert.equal(plugin.session, null);
});

test("a failed startup releases its listeners and database before the next restart", async t => {
	const {plugin, listeners, closed, sockets} = sessionHost(t);
	const failed = new Error("startup failed");
	const problems: unknown[] = [];
	Object.assign(plugin, {problem: (_: string, err: unknown) => problems.push(err)});
	const start = t.mock.method(Engine.prototype, "start", async () => { throw failed; });
	await plugin.restart();
	assert.deepEqual(problems, [failed]);
	assert.equal(listeners(), 0);
	assert.equal(closed.length, 1);
	assert.deepEqual(sockets, []);
	start.mock.mockImplementation(async () => {});
	await plugin.restart();
	assert.ok(plugin.session);
	assert.equal(sockets.length, 1);
	await plugin.onunload();
	assert.equal(closed.length, 2);
});

test("a scratch cleanup failure keeps the saved cursor and pending edit offline until retry", async t => {
	const {plugin, listeners, closed, sockets, vault} = sessionHost(t);
	const draft = new Doc();
	draft.getText("t").insert(0, "unsent edit");
	const { encodeStateAsUpdate } = load<typeof import("yjs")>("yjs");
	const pending = {doc: "draft", kind: "update", data: encodeStateAsUpdate(draft)};
	const data = new Map<string, unknown>([["table/migrated", true], ["meta", {cursor: 123, synced: true, nextOut: 2}], ["out:1", pending]]);
	t.mock.method(IdbStore.prototype, "get", async (key: string) => data.get(key));
	t.mock.method(IdbStore.prototype, "list", async (prefix: string) => [...data].filter(([key]) => key.startsWith(prefix)));
	const writes = t.mock.method(IdbStore.prototype, "commit", async () => {});
	const failed = new Error("scratch directory is locked");
	const cleanup = t.mock.method(TableDisk.prototype, "discardTemp", async () => { throw failed; });
	const problems: unknown[] = [];
	Object.assign(plugin, {problem: (_: string, err: unknown) => problems.push(err)});
	try {
		await plugin.restart();
		vault.trigger("modify", new TFile("draft.md"));
		assert.deepEqual(sockets, []);
		assert.equal(plugin.status, "offline");
		assert.deepEqual(problems, [failed]);
		assert.equal(plugin.session, null);
		assert.equal(listeners(), 0);
		assert.equal(closed.length, 1);
		assert.equal(writes.mock.callCount(), 0);
		cleanup.mock.mockImplementation(async () => {});
		await plugin.retryStartup();
		assert.deepEqual(sockets, ["connected"]);
		const engine = plugin.session!.engine;
		const outgoing: unknown[] = [];
		await engine.connected({send: message => { outgoing.push(message); }});
		assert.deepEqual(outgoing, [{t: "subscribe", after: 123}]);
		assert.equal(engine.hasPendingText, true);
		assert.equal(data.get("out:1"), pending);
	} finally {
		draft.destroy();
		await plugin.onunload();
	}
});

test("Settings keeps the pairing date and pairing device visible for a device that left", async t => {
	const {plugin} = sessionHost(t);
	const me = new Uint8Array(16).fill(1), left = new Uint8Array(16).fill(2), pairedAt = Date.UTC(2026, 0, 1);
	const members = [{id:me, pairedAt, pairedBy:me}, {id:left, pairedAt, pairedBy:me}];
	t.mock.method(VaultKeys, "open", async () => ({vaultId: await vaultIdOf(plugin.settings.vaultId), me:{id:me}, state:{head:{members}}}));
	t.mock.method(Engine.prototype, "start", async () => {});
	t.mock.method(plugin, "refreshNames", async () => false);
	const captured = new Error("Captured Settings tab");
	let tab: {devices(rows: InstanceType<typeof obsidian.Setting>[]): void} | undefined;
	Object.assign(plugin, {
		loadData: async () => plugin.settings, addStatusBarItem: () => ({addClass() {}}),
		registerDomEvent() {}, addRibbonIcon() {},
		addSettingTab(added: typeof tab) { tab = added; throw captured; },
	});
	try {
		await assert.rejects(plugin.onload(), caught => caught === captured);
		await plugin.restart();
		plugin.deviceNames.set("02020202", "iPad");
		plugin.leftDevices.add("02020202");
		const rows: InstanceType<typeof obsidian.Setting>[] = [];
		tab!.devices(rows);
		const row = rows.find(setting => setting.name === "iPad (02020202)");
		assert.equal(row?.description, `Left this vault. Paired ${new Date(pairedAt).toLocaleString()} by this device.`);
		assert.deepEqual(row?.buttons, ["Remove"]);
	} finally { await plugin.onunload(); }
});

test("pairing validates the pinned membership record for the target vault before replacing its replica", async t => {
	const {plugin, app} = sessionHost(t);
	const host = "https://worker.example", vaultId = "feedfacefeedfacefeedfacefeedface";
	const vmk = new Uint8Array(32).fill(5), ring = new Map([[0, vmk]]);
	const prepared = await VaultKeys.prepare(vaultId, ring, {}, undefined, keys => keys.genesis());
	const blob = prepared.state.pending!.blob;
	const pin = {number: 0, hash: await recordHash(unpackStored(blob).record), pairedBy: prepared.state.me.id};
	t.mock.method(IdbStore.prototype, "get", async () => undefined);
	t.mock.method(IdbStore.prototype, "list", async () => []);
	const replaced = t.mock.method(IdbStore.prototype, "replaceReplica", async () => {});
	const savedRing = t.mock.method(app.secretStorage, "setSecret");
	t.mock.method(app.secretStorage, "getSecret", () => "");
	t.mock.method(Engine.prototype, "start", async () => {});
	const requests: string[] = [];
	class RecordSocket {
		onopen?: () => void;
		onmessage?: (event: {data: Uint8Array}) => void;
		constructor(url: string) { requests.push(url); queueMicrotask(() => this.onopen?.()); }
		send() {
			this.onmessage?.({data: encodeServer({t: "record", number: 0, blob})});
			this.onmessage?.({data: encodeServer({t: "records", recovery: new Uint8Array()})});
		}
		close() {}
	}
	t.mock.method(plugin, "saveData", async () => {});
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
	Object.defineProperty(globalThis, "WebSocket", {configurable: true, value: RecordSocket});
	t.after(() => { if (descriptor) Object.defineProperty(globalThis, "WebSocket", descriptor); else Reflect.deleteProperty(globalThis, "WebSocket"); });
	try {
		const preferences = { attachments: false, name: "Laptop" };
		await assert.rejects(plugin.setUp(host, vaultId, new Map([[0, new Uint8Array(32)]]), undefined, pin, undefined, preferences));
		assert.equal(plugin.settings.vaultId, "vault");
		assert.equal(plugin.settings.attachments, true);
		assert.equal(plugin.settings.deviceName, "");
		assert.equal(savedRing.mock.callCount(), 0);
		assert.equal(replaced.mock.callCount(), 0);
		await plugin.setUp(host, vaultId, ring, undefined, pin, undefined, preferences);
		assert.equal(plugin.settings.vaultId, vaultId);
		assert.equal(plugin.settings.attachments, false);
		assert.equal(plugin.settings.deviceName, "Laptop");
		assert.equal(savedRing.mock.callCount(), 1);
		assert.equal(replaced.mock.callCount(), 1);
		assert.deepEqual(requests, Array(2).fill(`wss://worker.example/vault/${hex(await vaultIdOf(vaultId))}`));
	} finally { await plugin.onunload(); }
});

for (const interrupt of ["unload", "leave", "a newer invitation"] as const) {
	const title = interrupt === "a newer invitation" ? "a newer invitation supersedes a stalled pairing pin fetch"
		: `a stalled pairing pin fetch cannot block ${interrupt} or later change the vault`;
	test(title, async t => {
		const {plugin, app} = sessionHost(t);
		plugin.settings.vaultId = "";
		t.mock.method(app.secretStorage, "getSecret", () => "");
		t.mock.method(IdbStore.prototype, "get", async () => undefined);
		t.mock.method(IdbStore.prototype, "list", async () => []);
		t.mock.method(Engine.prototype, "start", async () => {});
		const replace = t.mock.method(IdbStore.prototype, "replaceReplica", async () => {});
		const erase = t.mock.method(IdbStore, "erase", async () => {});
		const host = "https://worker.example", vaultId = "feedfacefeedfacefeedfacefeedface";
		const ring = new Map([[0, new Uint8Array(32).fill(5)]]);
		const prepared = await VaultKeys.prepare(vaultId, ring, {}, undefined, keys => keys.genesis());
		const blob = prepared.state.pending!.blob;
		const pin = {number:0, hash:await recordHash(unpackStored(blob).record), pairedBy:prepared.state.me.id};
		const fetching = latch(), complete = latch();
		let fetched = false;
		class RecordSocket {
			onopen?: () => void;
			onmessage?: (event: {data: Uint8Array}) => void;
			constructor() { queueMicrotask(() => this.onopen?.()); }
			send() {
				const reply = () => {
					this.onmessage?.({data: encodeServer({t: "record", number: 0, blob})});
					this.onmessage?.({data: encodeServer({t: "records", recovery: new Uint8Array()})});
				};
				if (fetched) reply();
				else { fetched = true; fetching.release(); void complete.done.then(reply); }
			}
			close() {}
		}
		const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
		Object.defineProperty(globalThis, "WebSocket", {configurable:true, value:RecordSocket});
		t.after(() => { if (descriptor) Object.defineProperty(globalThis, "WebSocket", descriptor); else Reflect.deleteProperty(globalThis, "WebSocket"); });
		const pairing = plugin.setUp(host, vaultId, ring, undefined, pin);
		const result = Promise.allSettled([pairing]);
		let other: Promise<unknown> | undefined;
		try {
			await fetching.done;
			other = interrupt === "unload" ? plugin.onunload() : interrupt === "leave" ? plugin.leave() :
				assert.rejects(plugin.setUp(host, vaultId, new Map([[0, new Uint8Array(32)]]), undefined, pin));
			if (interrupt !== "a newer invitation") {
				const ready = await Promise.race([other.then(() => true), new Promise<boolean>(resolve => setImmediate(() => resolve(false)))]);
				assert.equal(ready, true, `${interrupt} must finish before the first Worker replies`);
			}
			complete.release();
			await other;
			await assert.rejects(pairing, /pairing|vault changed/i);
			assert.equal(plugin.settings.vaultId, "");
			assert.equal(replace.mock.callCount(), 0);
			assert.equal(erase.mock.callCount(), 0);
		} finally {
			complete.release();
			await Promise.allSettled([result, other]);
			await plugin.onunload();
		}
	});
}

for (const action of ["leave", "deleteFromServer"] as const) {
	for (const field of ["host", "vaultId"] as const) {
		test(`${action} checks the confirmed ${field} inside the transition`, async t => {
			const {plugin} = sessionHost(t);
			const target = {host: plugin.settings.host, vaultId: plugin.settings.vaultId};
			const starting = latch(), proceed = latch();
			t.mock.method(Engine.prototype, "start", async () => { starting.release(); await proceed.done; });
			const erase = t.mock.method(IdbStore, "erase", async () => {});
			const request = t.mock.method(obsidian, "requestUrl");
			const restart = plugin.restart();
			await starting.done;
			const confirmed = plugin[action](target);
			plugin.settings[field] = field === "host" ? "https://other.example" : "other-vault";
			proceed.release();
			await restart;
			try {
				await assert.rejects(confirmed, /vault changed/i);
				assert.equal(erase.mock.callCount(), 0);
				assert.equal(request.mock.callCount(), 0);
				assert.ok(plugin.session);
			} finally { await plugin.onunload(); }
		});
	}
}

test("offline leave clears the replica immediately and retries only the scoped report after rejoining", async t => {
	const {plugin, app} = sessionHost(t);
	const id = new Uint8Array(16).fill(7), token = new Uint8Array(32).fill(8);
	const vaultId = plugin.settings.vaultId, workerId = await vaultIdOf(vaultId), host = plugin.settings.host;
	const proof = createHmac("sha256", createHash("sha256").update(token).digest())
		.update(`ownsync/v1/leave\0${host}\0`).update(workerId).update(id.subarray(0, 4)).digest("hex");
	t.mock.method(VaultKeys, "open", async () => ({vaultId: await vaultIdOf(vaultId), me: {id}, state: {}, token: async () => token}));
	t.mock.method(Engine.prototype, "start", async () => {});
	t.mock.method(IdbStore.prototype, "get", async (key: string) => key === "keys" ? {me: {id}} : undefined);
	t.mock.method(IdbStore.prototype, "list", async () => []);
	const pendingKey = "ownsync-pending-leaves";
	const secrets = new Map([["ownsync-ring-" + vaultId, "ring"]]);
	let eraseBlocked = true;
	const erase = t.mock.method(IdbStore, "erase", async () => {
		assert.ok(secrets.get(pendingKey), "persist the retryable report before erasing the account");
		if (eraseBlocked) throw new Error("replica busy");
	});
	Object.assign(app.secretStorage, {getSecret: (key: string) => secrets.get(key) ?? "", setSecret: (key: string, value: string) => { secrets.set(key, value); }});
	let online = false, requestStatus = 503;
	const request = t.mock.method(obsidian, "requestUrl", async () => ({status: requestStatus}));
	const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
	Object.defineProperty(globalThis, "navigator", {configurable:true, value: { get onLine() { return online; } }});
	t.after(() => Object.defineProperty(globalThis, "navigator", navigatorDescriptor));
	try {
		await plugin.restart();
		await assert.rejects(plugin.leave(), /replica busy/);
		online = true;
		await plugin["retryLeaveReports"]();
		assert.equal(request.mock.callCount(), 0, "a failed local Leave must not report a still-configured installation");
		assert.equal(secrets.get("ownsync-ring-" + vaultId), "ring");
		eraseBlocked = false;
		online = false;
		await plugin.leave();
		assert.equal(request.mock.callCount(), 0);
		assert.deepEqual(erase.mock.calls[0]?.arguments, ["ownsync:" + vaultId]);
		assert.equal(secrets.get("ownsync-ring-" + vaultId), "");
		assert.equal(plugin.settings.vaultId, "");
		const saved = [{host, vaultId:hex(workerId), device:hex(id.subarray(0, 4)), proof}];
		assert.deepEqual(JSON.parse(secrets.get(pendingKey) ?? "null"), saved);
		plugin.settings.host = "https://other.example";
		plugin.settings.vaultId = "another-vault";
		online = true;
		await plugin["retryLeaveReports"]();
		assert.deepEqual(JSON.parse(secrets.get(pendingKey) ?? "null"), saved);
		requestStatus = 200;
		await plugin["retryLeaveReports"]();
		assert.equal(request.mock.callCount(), 2);
		for (const call of request.mock.calls) {
			const [raw] = call.arguments;
			const req = raw as {url:string; method:string; body:ArrayBuffer};
			assert.equal(req.url, `${host}/vault/${hex(workerId)}/leave`);
			assert.equal(req.method, "POST");
			assert.equal(hex(new Uint8Array(req.body)), proof + hex(id.subarray(0, 4)));
		}
		assert.equal(secrets.get(pendingKey), "");
	} finally { await plugin.onunload(); }
});

for (const last of ["disk reconciliation", "editor reload"]) {
	test("a visible editor binds after " + last + " resolves a save mismatch", async t => {
		const {plugin, vault, workspace} = sessionHost(t);
		t.mock.method(Engine.prototype, "start", async () => {});
		await plugin.restart();
		const {engine} = plugin.session!;
		const note = new Doc(), file = new TFile("open.md");
		const text = note.getText("t");
		text.insert(0, "base");
		let displayed = "base edited";
		const dispatch = t.mock.fn(), save = t.mock.fn(async () => {});
		const view = Object.assign(new MarkdownView(), {file, save, getMode: () => "source",
			editor: {cm: {state: {doc: {toString: () => displayed}}, dispatch}},
			containerEl: {querySelector: () => null},
		});
		Object.assign(workspace, {getLeavesOfType: () => [{view}]});
		Object.defineProperty(engine, "readyForEditors", {get: () => true});
		t.mock.method(engine, "noteAt", () => "note");
		const open = t.mock.method(engine, "open", async () => note);
		const close = t.mock.method(engine, "close", async () => {});
		const settled = latch();
		t.mock.method(engine, "idle", () => settled.done);
		try {
			workspace.trigger("file-open", file);
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.equal(close.mock.callCount(), 1);
			assert.equal(dispatch.mock.callCount(), 0);
			vault.trigger("modify", new TFile("unrelated.md"));
			vault.trigger("modify", file);
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.equal(open.mock.callCount(), 1);
			text.insert(text.length, last === "disk reconciliation" ? " edited" : " merged");
			settled.release();
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.equal(open.mock.callCount(), 2);
			if (last === "editor reload") {
				assert.equal(dispatch.mock.callCount(), 0);
				displayed = text.toString();
				workspace.trigger("editor-change", view.editor, {file});
				await new Promise<void>(resolve => setImmediate(resolve));
			}
			assert.equal(dispatch.mock.callCount(), 1);
			assert.equal(save.mock.callCount(), 1);
		} finally {
			settled.release();
			await plugin.onunload();
			note.destroy();
		}
	});
}

// The save goes through the real history transaction and registered editor and vault listeners.
for (const outcome of ["placed", "file replaced", "session replaced"] as const) {
	test("first edited history copy while placement is pending: " + outcome, async () => {
		Object.assign(globalThis, {indexedDB: new IDBFactory()});
		const file = new TFile("new.md"), text = "first edit";
		let current = file, id: string | undefined;
		const vault = Object.assign(new Events(), {cachedRead: async () => text, getFileByPath: () => current});
		const workspace = Object.assign(new Events(), {onLayoutReady() {}});
		const app = {vault, workspace, loadLocalStorage: () => "history"};
		const host = {app, manifest: {id: "ownsync"}, registerEditorExtension() {}, registerEvent() {}, register() {}, addCommand() {}};
		const uploads: string[][] = [];
		let client = {
			enabled: () => true, supported: () => true, noteIdForPath: () => id,
			upload: async (id: string, text: string) => { uploads.push([id, text]); },
		};
		const placing = latch(), placed = latch();
		const bind = installHistory(host as never, () => ({client: client as never, connected: true,
			settled: () => { placing.release(); return placed.done; },
		}));
		workspace.trigger("editor-change", {cm: {state: {doc: text, field: () => true}}}, {file});
		vault.trigger("modify", file);
		await placing.done;
		id = "placed-id";
		if (outcome === "file replaced") current = new TFile(file.path);
		if (outcome === "session replaced") client = {...client};
		placed.release();
		await bind(new Map());
		const db = new HistoryDb("ownsync-history-history", err => { throw err; });
		const entries = await db.entries();
		assert.deepEqual(await Promise.all(entries.map(entry => db.text(entry.id))), [text]);
		assert.deepEqual(entries.map(entry => entry.noteId), [outcome === "placed" ? id : undefined]);
		await db.close();
		assert.deepEqual(uploads, outcome === "placed" ? [[id, text]] : []);
	});
}

for (const signal of ["caught up", "foreground"]) {
	test("an editor refused during catch-up retries on " + signal + " without reopening", async t => {
		const {plugin, workspace} = sessionHost(t);
		t.mock.method(Engine.prototype, "start", async () => {});
		Object.assign(plugin, {reportNames: async () => {}});
		await plugin.restart();
		const {engine, editors, transport} = plugin.session!;
		const file = new TFile("open.md"), note = new Doc();
		const dispatch = t.mock.fn(), view = Object.assign(new MarkdownView(), {
			file, save: async () => {}, getMode: () => "source",
			editor: {cm: {state: {doc: {toString: () => ""}}, dispatch}},
			containerEl: {querySelector: () => null},
		});
		Object.assign(workspace, {getLeavesOfType: () => [{view}]});
		Object.defineProperty(engine, "readyForEditors", {get: () => true});
		t.mock.method(engine, "noteAt", () => "note");
		let catchingUp = true;
		const open = t.mock.method(engine, "open", async () => catchingUp ? undefined : note);
		t.mock.method(engine, "close", async () => {});
		try {
			workspace.trigger("file-open", file);
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.equal(open.mock.callCount(), 1);
			assert.equal(dispatch.mock.callCount(), 0);
			catchingUp = false;
			if (signal === "caught up") (transport as unknown as {set(s: string): void}).set("synced");
			else {
				Object.assign(activeDocument, {visibilityState: "visible", hasFocus: () => true});
				editors.viewChanged();
			}
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.equal(dispatch.mock.callCount(), 1);
		} finally { await plugin.onunload(); note.destroy(); }
	});
}

for (const transition of ["leave", "re-pair"]) for (const locked of [true, false]) {
	test(transition + " preserves displaced drafts and parked attachments, locked=" + locked, async t => {
		const {plugin, vault} = sessionHost(t);
		const {fs, store, bytes, files} = await import("./table-fs").then(m => m.attachmentFs());
		const {IdbStore} = load<typeof import("../src/idbStore")>("../src/idbStore.ts");
		const {hex, chunkName} = load<typeof import("../../protocol/ownsync")>("../../protocol/ownsync.ts");
		const key = new Uint8Array(32), vid = new Uint8Array(16);
		t.mock.method(VaultKeys, "open", async () => ({vaultId: vid, keyFor: () => key}));
		t.mock.method(VaultKeys, "prepare", async () => ({state: {}, ring: "replacement"}));
		Object.assign(plugin, {restartSession: async () => {}, saveConnection: async () => {}});
		Object.assign(plugin.app, {saveLocalStorage() {}});
		const setSecret = t.mock.fn();
		Object.assign(plugin.app.secretStorage, {setSecret});
		Object.assign(vault, {adapter: fs});
		t.mock.method(IdbStore.prototype, "get", store.get);
		t.mock.method(IdbStore.prototype, "list", store.list);
		t.mock.method(IdbStore.prototype, "commit", store.commit);
		const erase = t.mock.method(IdbStore, "erase", async () => {});
		const replace = t.mock.method(IdbStore.prototype, "replaceReplica", async () => {});
		const scratch = ".settings/plugins/ownsync/attachments/vault/notes";
		const saved = new TextEncoder().encode("parked bytes");
		const h = hex(await chunkName(key, vid, saved));
		const op = {kind: "install", from: "draft.md", expected: "earlier hash"};
		await store.commit(new Map<string, unknown>([
			["table/note-fs-stranded", op],
			["table/parked/file", {h, n: saved.length, u: "version", c: []}],
			["table/latest/file", {path: "photo.png"}],
			["table/blob/version", saved],
		]), []);
		await fs.writeBinary(scratch + "/displaced-stranded", new TextEncoder().encode("my draft").buffer);
		await fs.writeBinary("draft.md", new TextEncoder().encode("occupied").buffer);
		const copy = fs.copy;
		fs.copy = async (from, to) => {
			if (locked && !to.startsWith(".")) throw new Error("locked destination");
			await copy(from, to);
		};
		const reset = () => transition === "leave" ? plugin.leave() : plugin.setUp("https://example.com", "vault", new Map());
		if (locked) {
			await assert.rejects(reset, /locked/);
			assert.equal(erase.mock.callCount() + replace.mock.callCount(), 0);
			assert.equal(setSecret.mock.calls.some(c => c.arguments.includes("replacement") || c.arguments.includes("")), false);
			assert.deepEqual(await store.get("table/note-fs-stranded"), op);
		} else {
			await reset();
			assert.equal(erase.mock.callCount() + replace.mock.callCount(), 1);
			const visible = [...files.keys()].filter(p => !p.startsWith("."));
			assert.ok(visible.some(p => p.startsWith("draft (conflict ") && new TextDecoder().decode(bytes(p)) === "my draft"));
			assert.equal(new TextDecoder().decode(bytes("draft.md")), "occupied");
			assert.deepEqual(bytes("photo.png"), saved);
		}
	});
}

test("sync renames keep the observed file without rewriting links or opening a link-update prompt", async t => {
	const {plugin, vault, app} = sessionHost(t);
	const {fs, store, bytes} = await import("./table-fs").then(m => m.attachmentFs());
	const {noteHash} = load<typeof import("../src/core/table/noteFiles")>("../src/core/table/noteFiles.ts");
	const {chunkName} = load<typeof import("../../protocol/ownsync")>("../../protocol/ownsync.ts");
	const key = new Uint8Array(32), vaultId = new Uint8Array(16);
	const keys = {keyFor: () => key, vaultId} as never;
	const text = new TextEncoder().encode("contents");
	for (const [from, to] of [["note.md", "folder/note.md"], ["image.png", "image (conflict abcdef).png"]] as const) {
		const file = new TFile(from), leaf = {file}, bookmark: {path: string} = {path: from};
		await fs.writeBinary(from, text.buffer);
		const link = `[[${from}]]`;
		await fs.writeBinary("index.md", new TextEncoder().encode(link).buffer);
		Object.assign(vault, {adapter: fs, getFileByPath: (path: string) => path === file.path ? file : null,
			rename: async (target: typeof file, path: string) => {
				assert.equal(target, file);
				await fs.rename(target.path, path);
				target.path = bookmark.path = path;
			}});
		Object.assign(app, {fileManager: {renameFile() { assert.fail("this API can rewrite backlinks or open a prompt"); }}});
		const {noteDisk, tableDisk} = plugin["fileTable"](store as never, "vault", keys);
		const note = from.endsWith(".md");
		const expected = note ? noteHash("contents") : hex(await chunkName(key, vaultId, text));
		assert.equal(await (note ? noteDisk : tableDisk).moveIf(from, to, expected), true);
		assert.equal(leaf.file.path, to);
		assert.equal(bookmark.path, to);
		assert.equal(new TextDecoder().decode(bytes("index.md")), link);
	}
});

test("switching to reading removes live cursor and typing handlers from the retained editor", async t => {
	const {plugin, workspace} = sessionHost(t);
	t.mock.method(Engine.prototype, "start", async () => {});
	await plugin.restart();
	const {engine} = plugin.session!;
	const note = new Doc(), file = new TFile("open.md");
	let mode = "source";
	const dispatch = t.mock.fn(), view = Object.assign(new MarkdownView(), {
		file, save: async () => {}, getMode: () => mode,
		editor: {cm: {state: {doc: {toString: () => ""}}, dispatch}},
		containerEl: {querySelector: () => null},
	});
	Object.assign(workspace, {getLeavesOfType: () => [{view}]});
	Object.defineProperty(engine, "readyForEditors", {get: () => true});
	t.mock.method(engine, "noteAt", () => "note");
	t.mock.method(engine, "open", async () => note);
	t.mock.method(engine, "close", async () => {});
	try {
		workspace.trigger("file-open", file);
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(dispatch.mock.callCount(), 1);
		mode = "preview";
		workspace.trigger("layout-change");
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(dispatch.mock.callCount(), 2, "remove the old binding before reusing this CodeMirror view");
	} finally { await plugin.onunload(); note.destroy(); }
});

test("a failed capability probe followed by 4005 leaves the connection retryable", async t => {
	const {plugin} = sessionHost(t);
	t.mock.method(Engine.prototype, "start", async () => {});
	await plugin.restart();
	const {transport} = plugin.session!;
	Object.assign(transport["keys"], {receive: async () => {}});
	Object.assign(transport["opts"], {tableCapable: async () => false, onProblem() {}});
	const frames: string[] = [];
	const {decodeClient} = load<typeof import("../../server/src/wire")>("../../server/src/wire.ts");
	const socket = {send: (data: Uint8Array) => frames.push(decodeClient(data).t)} as unknown as WebSocket;
	try {
		transport["ws"] = socket;
		transport["wanted"] = true;
		await transport["records"](socket);
		assert.deepEqual(frames, ["hello"]);
		transport["closed"](socket, 4005);
		assert.equal(transport.status, "offline");
		assert.equal(transport["wanted"], true);
		assert.ok(transport["retry"], "the existing reconnect backoff retries the probe");
	} finally { await plugin.onunload(); }
});

test("a Worker refusal on 4005 offers the plugin update and stops reconnecting", async t => {
	const {plugin} = sessionHost(t);
	t.mock.method(Engine.prototype, "start", async () => {});
	await plugin.restart();
	const {transport} = plugin.session!;
	const buttons = new Map<string, () => void>();
	const fragment = {
		createDiv: () => fragment,
		createEl: (_tag: string, {text}: {text: string}) => ({addEventListener: (_name: string, action: () => void) => buttons.set(text, action)}),
	};
	const opened: string[] = [];
	for (const key of ["createFragment", "open"]) {
		const original = Object.getOwnPropertyDescriptor(globalThis, key);
		t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key); });
	}
	Object.assign(globalThis, {createFragment: (build: (f: typeof fragment) => void) => { build(fragment); return fragment; },
		open: (url: string) => opened.push(url)});
	Reflect.deleteProperty(plugin, "setStatus");
	Object.assign(plugin, {ribbonEl: {setAttribute() {}}, statusEl: {setText() {}}});
	try {
		const socket = {send() {}} as unknown as WebSocket;
		Object.assign(transport["keys"], {receive: async () => {}});
		Object.assign(transport["opts"], {tableCapable: async () => true, conflicts: () => 0});
		transport["ws"] = socket;
		await transport["records"](socket);
		transport["wanted"] = true;
		transport["closed"](socket, 4005);
		assert.match(plugin.describe(), /Update needed/);
		assert.equal(transport["wanted"], false);
		assert.ok(buttons.has("Update")); buttons.get("Update")!();
		assert.deepEqual(opened, ["obsidian://show-plugin?id=ownsync"]);
	} finally { await plugin.onunload(); }
});

test("the status names a refused peer from the Worker and clears it when it resumes", async t => {
	const {plugin, vault} = sessionHost(t);
	t.mock.method(Engine.prototype, "start", async () => {});
	Object.assign(vault, {getName: () => "Vault"});
	const request = t.mock.method(obsidian, "requestUrl", async () => ({
		status: 200, json: {names: {ABCD0001: "iPad"}, updateNeeded: ["ABCD0001"]},
	}));
	try {
		await plugin.restart();
		await plugin.refreshNames();
		assert.match(plugin.describe(), /iPad has stopped syncing until it.s updated/);
		request.mock.mockImplementation(async () => ({status: 200, json: {names: {ABCD0001:"iPad"}, updateNeeded: []}}));
		await plugin.refreshNames();
		assert.doesNotMatch(plugin.describe(), /stopped syncing/);
	} finally { await plugin.onunload(); }
});

test("live device updates and recoveries supersede an older names response", async t => {
	const {plugin, vault} = sessionHost(t);
	t.mock.method(Engine.prototype, "start", async () => {});
	Object.assign(vault, {getName: () => "Vault"});
	const requested = latch(), reply = latch();
	t.mock.method(obsidian, "requestUrl", async () => {
		requested.release(); await reply.done;
		return {status: 200, json: {names: {ABCD0001: "iPad", ABCD0002: "Laptop"}, updateNeeded: ["ABCD0002"]}};
	});
	try {
		await plugin.restart();
		const refresh = plugin.refreshNames();
		await requested.done;
		const changed = plugin.session!.transport["opts"].onDeviceUpdateNeeded!;
		changed("ABCD0001", true);
		changed("ABCD0002", false);
		reply.release();
		await refresh;
		assert.match(plugin.describe(), /iPad has stopped syncing/);
		assert.doesNotMatch(plugin.describe(), /Laptop has stopped syncing/);
		changed("ABCD0001", false);
		assert.doesNotMatch(plugin.describe(), /stopped syncing/);
	} finally { await plugin.onunload(); }
});

test("a daily security update pause appears in status while note sync continues", async t => {
	const {plugin} = sessionHost(t);
	t.mock.method(Engine.prototype, "start", async () => {});
	try {
		await plugin.restart();
		plugin.status = "synced";
		const pause = plugin.session!.transport["opts"].attachments["onBudgetPause"]!;
		pause(true);
		assert.match(plugin.describe(), /paused until the daily limit resets/);
		assert.equal(plugin.status, "synced");
		pause(false);
		assert.doesNotMatch(plugin.describe(), /daily limit/);
	} finally { await plugin.onunload(); }
});

test("an unidentified refusal is a quiet problem dismissed per vault and Worker through restart", async t => {
	const {plugin, vault, app} = sessionHost(t);
	const local = new Map<string, unknown>();
	Object.assign(app, {loadLocalStorage: (key: string) => local.get(key), saveLocalStorage: (key: string, value: unknown) => local.set(key, value)});
	Object.assign(vault, {getName: () => "Vault"});
	t.mock.method(Engine.prototype, "start", async () => {});
	const at = Date.UTC(2026, 5, 20);
	let responseAt = at;
	t.mock.method(obsidian, "requestUrl", async () => ({status: 200, json: {unidentifiedUpdateAt: responseAt}}));
	const message = (time: number) => `An older Ownsync device tried to connect on ${new Date(time).toLocaleDateString()} and needs updating. Update Ownsync on all your devices.`;
	const shown = obsidian.Notice.shown.length;
	try {
		await plugin.restart(); await plugin.refreshNames();
		assert.deepEqual(plugin.problems, [message(at)]);
		assert.ok(plugin.describe(plugin.problems).includes(message(at)), "The settings problem list includes the dated warning");
		assert.ok(!plugin.describe().includes(message(at)), "Show sync status must keep the quiet problem out of its popup");
		plugin.clearProblems();
		await plugin.restart(); await plugin.refreshNames();
		assert.deepEqual(plugin.problems, []);
		const otherHost = "https://other.example";
		const {host, vaultId} = plugin.settings;
		await plugin["saveConnection"](otherHost, vaultId); await plugin.refreshNames();
		assert.deepEqual(plugin.problems, [message(at)]);
		await plugin["saveConnection"](host, "other-vault"); await plugin.refreshNames();
		assert.deepEqual(plugin.problems, [message(at)]);
		await plugin["saveConnection"](host, vaultId); await plugin.refreshNames();
		assert.deepEqual(plugin.problems, []);
		plugin.session!.transport["opts"].onUnidentifiedUpdate!(at + 1);
		assert.deepEqual(plugin.problems, [message(at + 1)]);
		plugin.clearProblems();
		responseAt = at;
		await plugin.refreshNames();
		assert.deepEqual(plugin.problems, []);
		assert.equal(obsidian.Notice.shown.length, shown);
	} finally { await plugin.onunload(); }
});
