import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const stub = fileURLToPath(new URL("./obsidian-events.ts", import.meta.url));
const jiti = createJiti(import.meta.url, {alias: {obsidian: stub}, tryNative: false});
const load = <T>(path: string): T => jiti(path) as T;
const { Events, TFile, MarkdownView } = load<typeof import("./obsidian-events")>(stub);
const { Doc } = load<typeof import("yjs")>("yjs");
const Plugin = load<typeof import("../src/main")>("../src/main.ts").default;
const { Engine } = load<typeof import("../src/core/engine")>("../src/core/engine.ts");
const { IdbStore } = load<typeof import("../src/idbStore")>("../src/idbStore.ts");
const { TableDisk } = load<typeof import("../src/tableDisk")>("../src/tableDisk.ts");
const { VaultKeys } = load<typeof import("../src/keys")>("../src/keys.ts");
const { Transport } = load<typeof import("../src/transport")>("../src/transport.ts");
const { installHistory } = load<typeof import("../src/history")>("../src/history.ts");

function latch() {
	let release!: () => void;
	const done = new Promise<void>(resolve => { release = resolve; });
	return {done, release};
}

function sessionHost(t: TestContext) {
	const vault = Object.assign(new Events(), {configDir: ".settings"});
	const workspace = new Events();
	const app = {vault, workspace, loadLocalStorage: () => null, secretStorage: {getSecret: () => "ring"}};
	const plugin = new Plugin(app as never, {id:"ownsync"} as never);
	plugin.settings.host = "https://example.com"; plugin.settings.vaultId = "vault";
	Object.assign(plugin, {setStatus: (status: typeof plugin.status) => { plugin.status = status; }});
	const closed: string[] = [], sockets: string[] = [];
	Object.assign(globalThis, { window: globalThis, activeDocument: {visibilityState: "hidden"}, indexedDB: {open(name: string) {
		const req = {result: {close: () => closed.push(name)}, onsuccess: () => {}};
		queueMicrotask(() => req.onsuccess()); return req;
	}} });
	t.mock.method(VaultKeys, "open", async () => ({vaultId: new Uint8Array(16), me:{id:new Uint8Array(16)}, state:{}}));
	t.mock.method(Transport.prototype, "connect", async () => { sockets.push("connected"); });
	const listeners = () => vault.refs.size + workspace.refs.size;
	return {plugin, closed, sockets, listeners, vault, workspace};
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
		await engine.connected({send: message => outgoing.push(message)});
		assert.deepEqual(outgoing, [{t: "subscribe", after: 123}]);
		assert.equal(engine.hasPendingText, true);
		assert.equal(data.get("out:1"), pending);
	} finally {
		draft.destroy();
		await plugin.onunload();
	}
});

function dbRequest<T>(result: T) {
	const request = { result, onsuccess() {} };
	queueMicrotask(() => request.onsuccess());
	return request;
}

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
		const entries = new Map<string, { id: string; noteId?: string }>();
		const texts = new Map<string, string>();
		const db = { transaction() {
			const tx = { oncomplete() {}, objectStore(name: string) {
				return name === "meta" ? {
					getAll: () => dbRequest([...entries.values()]),
					put: (entry: {id: string}) => entries.set(entry.id, entry),
				} : { put: (text: string, id: string) => texts.set(id, text) };
			} };
			setImmediate(() => tx.oncomplete());
			return tx;
		} };
		Object.assign(globalThis, {indexedDB: {open: () => dbRequest(db)}});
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
		assert.deepEqual([...texts.values()], [text]);
		assert.deepEqual([...entries.values()].map(entry => entry.noteId), [outcome === "placed" ? id : undefined]);
		assert.deepEqual(uploads, outcome === "placed" ? [[id, text]] : []);
	});
}
