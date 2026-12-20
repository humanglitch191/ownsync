import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { IDBFactory } from "fake-indexeddb";
import { ClientDatabase } from "../src/engine/client/database";
import type { UpgradeProgress } from "../src/engine/client/upgrade";
import type { SyncStatusState } from "../src/ui/status";

const stub = fileURLToPath(new URL("./leave-obsidian.cjs", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { obsidian: stub, "ownsync:move-reader": stub }, tryNative: false });
const { default: Ownsync } = jiti("../src/app/main.ts") as typeof import("../src/app/main.ts");
const { StatusFlow, summarizeStatus } = jiti("../src/ui/status.ts") as typeof import("../src/ui/status.ts");

const state = { waiting: [], missingFiles: 0, oldDevices: [], unsavedOffers: 0, devices: [] };
const progress = (phase: UpgradeProgress["phase"], checked = 20): UpgradeProgress =>
	({ phase, checked, pending: 3, issues: phase === "attention" ? 1 : 0 });

test("local verification does not imply sync, and transport errors keep their status", () => {
	const summary = (connection: SyncStatusState["connection"], phase: UpgradeProgress["phase"], upgradeStarting = false) =>
		summarizeStatus({ ...state, connection, upgrade: progress(phase), upgradeStarting });
	assert.equal(summary("synced", "checking", true).shortText, "Checking local upgrade…");
	assert.equal(summary("synced", "verified", true).shortText, "Catching up…");
	assert.equal(summary("catching up", "verified").shortText, "Catching up…");
	assert.equal(summary("synced", "verified").shortText, "Synced");
	assert.equal(summary("offline", "verified").shortText, "Offline");
	assert.equal(summary("daily limit", "checking", true).shortText, "Daily limit reached");
	assert.equal(summary("update needed", "verified").shortText, "Update needed");
	const review = summary("synced", "attention");
	assert.equal(review.shortText, "Local upgrade needs review");
	assert.match(review.upgrade!.detail, /20 checked · 3 with pending work at startup · 1 unresolved/);
	const failed = summarizeStatus({ ...state, connection: "offline", upgrade: progress("checking"), startupFailed: true });
	assert.equal(failed.headline, "Sync could not start");
	assert.equal(failed.upgrade?.title, "Local upgrade failed");
	assert.equal(failed.canRetry, true);
});

function setup() {
	const plugin = new Ownsync({} as never, {} as never);
	const flow = new StatusFlow({ open() {}, retryNow: async () => {}, showDetails() {}, fetch: async () => "done" }, () => {});
	let label = "";
	Object.assign(plugin, { flow, ribbonEl: { setAttribute: (_: string, value: string) => { label = value; } } });
	return { plugin, flow, label: () => label };
}

test("blocked opens paint before a session, and checking coalesces without scanning an open panel", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
	Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout, clearTimeout } });
	t.after(() => {
		if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
		else Reflect.deleteProperty(globalThis, "window");
	});
	const { plugin, flow, label } = setup();
	const attempt = { active: true, ready: false };
	plugin["localUpgrade"] = attempt;
	plugin["setStatus"]("starting");
	plugin["reportUpgrade"](attempt, progress("blocked", 0));
	assert.match(label(), /Local upgrade blocked/);
	assert.equal(flow.summary.canRetry, false);

	let scans = 0, redraws = 0;
	flow.redraw = () => { redraws++; };
	plugin.session = {
		keys: { state: {} },
		client: { itemIds: async () => { scans++; return []; } },
		typingOffers: async () => [],
	} as unknown as NonNullable<typeof plugin.session>;
	plugin["reportUpgrade"](attempt, progress("checking", 1));
	assert.equal(redraws, 1);
	for (let i = 2; i <= 100; i++) plugin["reportUpgrade"](attempt, progress("checking", i));
	assert.equal(redraws, 1);
	t.mock.timers.tick(100);
	assert.match(flow.summary.upgrade!.detail, /100 checked/);
	assert.equal(redraws, 2);
	assert.equal(scans, 0);

	plugin["reportUpgrade"](attempt, progress("checking", 101));
	plugin["stopUpgradePaint"]();
	plugin.session = null;
	plugin["localUpgrade"] = { active: true, ready: false };
	plugin["setStatus"]("starting");
	plugin["reportUpgrade"](attempt, progress("verified", 101));
	t.mock.timers.tick(100);
	assert.equal(flow.summary.upgrade, undefined);
	assert.equal(scans, 0);
});

test("names replies distinguish an older compatible Worker, an unknown version and a failed check", async t => {
	const obsidian = jiti(stub) as Pick<typeof import("obsidian"), "requestUrl">;
	let reply: unknown = { status: 200, json: { worker: "0.2.17" } };
	const requests = t.mock.method(obsidian, "requestUrl", async () => reply);
	const { plugin, flow } = setup();
	const target = { host: "https://worker.example", vaultId: "0123456789abcdef0123456789abcdef" };
	Object.assign(plugin.settings, target);
	Object.assign(plugin, {
		app: { vault: { getName: () => "Notes" }, secretStorage: { setSecret() {} } },
		manifest: { version: "0.3.0" },
	});
	const transport = { status: "synced" };
	plugin.session = {
		target, transport,
		keys: { vaultId: new Uint8Array(16), me: { id: new Uint8Array(16) }, state: {}, token: async () => new Uint8Array(32) },
		rememberWorkerVersion() {},
	} as unknown as NonNullable<typeof plugin.session>;
	plugin.status = "synced";
	await plugin.reportNames();
	assert.equal(flow.summary.shortText, "Synced");
	assert.match(flow.summary.worker!, /^Worker 0\.2\.17 \(last known\) supports standard vault sync/);
	await plugin.reportNames();
	assert.equal(requests.mock.callCount(), 1);
	transport.status = "offline";
	plugin["setStatus"]("offline");
	transport.status = "synced";
	plugin["setStatus"]("synced");
	await plugin.reportNames();
	assert.equal(requests.mock.callCount(), 1, "ordinary reconnect keeps the hourly cache");
	assert.match(flow.summary.worker!, /\(last known\)/);

	reply = { status: 200, json: {} };
	await plugin.refreshNames();
	assert.match(flow.summary.worker!, /version unknown/);
	reply = { status: 503 };
	await plugin.refreshNames();
	assert.match(flow.summary.worker!, /Couldn’t confirm/);
	transport.status = "offline";
	plugin["setStatus"]("offline");
	assert.equal(flow.summary.shortText, "Offline");
	assert.match(flow.summary.worker!, /^Offline/);
	assert.equal(requests.mock.callCount(), 3);
});

test("an upgrade session rediscovers the Worker on reconnect and discards stale replies", async t => {
	const obsidian = jiti(stub) as Pick<typeof import("obsidian"), "requestUrl">;
	const replies: ((worker: string) => void)[] = [];
	const requests = t.mock.method(obsidian, "requestUrl", () =>
		new Promise(resolve => replies.push(worker => resolve({ status: 200, json: { worker } }))));
	const { plugin, flow } = setup();
	const target = { host: "https://worker.example", vaultId: "0123456789abcdef0123456789abcdef" };
	Object.assign(plugin.settings, target);
	Object.assign(plugin, {
		app: { vault: { getName: () => "Notes" }, secretStorage: { setSecret() {} } },
		manifest: { version: "0.3.0" },
	});
	const transport = { status: "synced" };
	const versions: (string | undefined)[] = [];
	plugin.session = {
		target, transport,
		keys: { vaultId: new Uint8Array(16), me: { id: new Uint8Array(16) }, state: {}, token: async () => new Uint8Array(32) },
		rememberWorkerVersion(worker?: string) { versions.push(worker); },
	} as unknown as NonNullable<typeof plugin.session>;
	const factory = new IDBFactory();
	await new Promise<void>((resolve, reject) => {
		const request = factory.open("upgrade", 2);
		request.onupgradeneeded = () => request.result.createObjectStore("kv");
		request.onsuccess = () => { request.result.close(); resolve(); };
		request.onerror = () => reject(request.error);
	});
	const attempt = { active: true, ready: false };
	plugin["localUpgrade"] = attempt;
	const db = new ClientDatabase("upgrade", factory, state => plugin["reportUpgrade"](attempt, state));
	t.after(() => db.close());
	await db.keys("item/", 1);
	await db.finishUpgrade();
	assert.equal(flow.summary.upgrade?.title, "Local upgrade verified");
	plugin["stopUpgradePaint"]();
	attempt.ready = true;
	plugin.status = "synced";
	const initial = plugin.reportNames();
	await new Promise(setImmediate);
	replies[0]!("0.2.17");
	await initial;
	assert.deepEqual(versions, ["0.2.17"]);

	transport.status = "offline";
	plugin["setStatus"]("offline");
	assert.deepEqual(versions, ["0.2.17", undefined]);
	transport.status = "connecting";
	plugin["setStatus"]("connecting");
	await plugin.reportNames();
	assert.equal(requests.mock.callCount(), 1);
	assert.match(flow.summary.worker!, /version unknown/);

	transport.status = "synced";
	plugin["setStatus"]("synced");
	await plugin.reportNames();
	await new Promise(setImmediate);
	assert.equal(requests.mock.callCount(), 2, "reconnect must bypass the hour cache and coalesce duplicate lookups");
	replies[1]!("0.3.0");
	await new Promise(setImmediate);
	assert.equal(flow.summary.worker, "Worker 0.3.0");

	const stale = plugin.refreshNames();
	await new Promise(setImmediate);
	transport.status = "offline";
	plugin["setStatus"]("offline");
	transport.status = "synced";
	plugin["setStatus"]("synced");
	await new Promise(setImmediate);
	assert.equal(requests.mock.callCount(), 4);
	replies[3]!("0.3.1");
	await new Promise(setImmediate);
	replies[2]!("0.2.17");
	await stale;
	assert.equal(flow.summary.worker, "Worker 0.3.1");
	assert.deepEqual(versions, ["0.2.17", undefined, "0.3.0", undefined, "0.3.1"]);
});
