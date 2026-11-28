import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const stub = fileURLToPath(new URL("./obsidian-events.ts", import.meta.url));
const jiti = createJiti(import.meta.url, {alias: {obsidian: stub}, tryNative: false});
const load = <T>(path: string): T => jiti(path) as T;
const { Events, TFile } = load<typeof import("./obsidian-events")>(stub);
const Plugin = load<typeof import("../src/main")>("../src/main.ts").default;
const { Engine } = load<typeof import("../src/core/engine")>("../src/core/engine.ts");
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
	Object.assign(plugin, {setStatus: () => {}});
	const closed: string[] = [], sockets: string[] = [];
	Object.assign(globalThis, { window: globalThis, activeDocument: {visibilityState: "hidden"}, indexedDB: {open(name: string) {
		const req = {result: {close: () => closed.push(name)}, onsuccess: () => {}};
		queueMicrotask(() => req.onsuccess()); return req;
	}} });
	t.mock.method(VaultKeys, "open", async () => ({vaultId: new Uint8Array(16), me:{id:new Uint8Array(16)}, state:{}}));
	t.mock.method(Transport.prototype, "connect", async () => { sockets.push("connected"); });
	const listeners = () => vault.refs.size + workspace.refs.size;
	return {plugin, closed, sockets, listeners};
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

function dbRequest<T>(result: T) {
	const request = { result, onsuccess() {} };
	queueMicrotask(() => request.onsuccess());
	return request;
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
