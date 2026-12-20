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
	assert.match(review.upgrade!.detail, /Close and reopen the vault to retry/);
	assert.deepEqual(review.upgrade?.review, { issues: 1, details: [] });
	assert.equal(summary("offline", "attention").headline, "Offline");
	assert.equal(summary("update needed", "attention").upgrade?.title, "Local upgrade needs review");
	assert.equal(summary("catching up", "attention").headline, "Catching up…");
	const failed = summarizeStatus({ ...state, connection: "offline", upgrade: progress("checking"), startupFailed: true });
	assert.equal(failed.headline, "Sync could not start");
	assert.equal(failed.upgrade?.title, "Local upgrade failed");
	assert.equal(failed.canRetry, true);
});

test("active attention survives transport catch-up and a status read failure while details stay private", async t => {
	// Let Node 26 emit jiti/register's deferred loader warning before capturing app errors.
	await new Promise(setImmediate);
	const { plugin, flow, label } = setup();
	const path = "Private folder/Diary.md", reason = "Private test explanation";
	const attention = { ...progress("attention"), details: [{ path, reason }] };
	Object.assign(plugin, { manifest: { version: "0.3.0" }, app: { secretStorage: { setSecret() {} } } });
	const requests = t.mock.method(plugin, "reportNames", async () => {});
	const problems = t.mock.method(console, "error", () => {});
	const attempt = { active: true, ready: false, vaultId: plugin.settings.vaultId };
	plugin["localUpgrade"] = attempt;
	plugin["setStatus"]("connecting");
	plugin["reportUpgrade"](attempt, attention);
	assert.deepEqual(flow.summary.upgrade?.review?.details, attention.details);
	plugin["setStatus"]("synced");
	assert.equal(flow.summary.connection, "local review");
	assert.equal(requests.mock.callCount(), 1);
	for (const output of [plugin.diagnostics(), plugin.describe(), label(), flow.summary.shortText]) {
		assert.equal(output.includes(path), false);
		assert.equal(output.includes(reason), false);
	}
	flow.redraw = () => {};
	let reads = 0;
	plugin.session = {
		keys: { state: {} },
		typingOffers: async () => { reads++; throw Error("Status read failed"); },
	} as unknown as NonNullable<typeof plugin.session>;
	attempt.ready = true;
	plugin["refreshStatus"]();
	await new Promise(setImmediate);
	assert.equal(reads, 1);
	assert.deepEqual(flow.summary.upgrade?.review?.details, attention.details);
	assert.equal(problems.mock.callCount(), 0, "the local status read failure should not log errors");
	attempt.ready = false;
	plugin["reportUpgrade"](attempt, progress("verified"));
	assert.equal(flow.summary.upgrade?.title, "Local upgrade verified");
	assert.equal(flow.summary.upgrade?.review, undefined);
	assert.equal(reads, 1);
});

test("same-replica restart retains review until verified, a receipt, or replacement attention", async t => {
	const { plugin, flow, label } = setup();
	Object.assign(plugin.settings, { host: "https://worker.example", vaultId: "vault" });
	t.mock.method(plugin, "hasKey", () => true);
	const subject = (path: string) => ({ ...progress("attention"), details: [{ path, reason: "Check access." }] });
	const first = { active: true, ready: true, vaultId: "vault", replica: "replica" };
	plugin["localUpgrade"] = first;
	plugin["reportUpgrade"](first, subject("original.md"));
	const callbacks: (() => void)[] = [];
	let finish = () => {};
	let replica = "replica";
	const start: typeof plugin["start"] = async (_host, _vaultId, attempt) => {
		assert.equal(flow.summary.upgrade?.review, undefined, "review waits for the replica identity");
		plugin["bindUpgradeReplica"](attempt, replica);
		callbacks.push(() => plugin["acceptUpgradeReceipt"](attempt));
		finish = () => plugin["reportUpgrade"](attempt, progress("verified"));
		return {} as NonNullable<typeof plugin.session>;
	};
	t.mock.method(plugin as unknown as { start: typeof start }, "start", start);
	await plugin.restart();
	assert.equal(flow.summary.upgrade?.review?.details[0]?.path, "original.md");
	const retry = plugin["localUpgrade"]!;
	plugin["reportUpgrade"](retry, progress("blocked"));
	assert.match(label(), /Local upgrade blocked/);
	assert.equal(flow.summary.previousUpgrade?.review?.details[0]?.path, "original.md");
	plugin["reportUpgrade"](retry, progress("checking"));
	assert.match(label(), /Checking local upgrade/);
	assert.equal(flow.summary.previousUpgrade?.review?.details[0]?.path, "original.md");
	plugin["reportUpgrade"](retry, subject("new.md"));
	assert.equal(flow.summary.previousUpgrade, undefined);
	assert.equal(flow.summary.upgrade?.review?.details[0]?.path, "new.md");

	await plugin.restart();
	callbacks[0]!();
	plugin["reportUpgrade"](retry, progress("verified"));
	assert.equal(flow.summary.upgrade?.review?.details[0]?.path, "new.md");
	callbacks[1]!();
	assert.equal(flow.summary.upgrade?.title, undefined, "a receipt clears prior review without a verified banner");

	plugin["reportUpgrade"](plugin["localUpgrade"]!, subject("again.md"));
	await plugin.restart();
	finish();
	assert.equal(flow.summary.upgrade?.title, "Local upgrade verified");
	assert.equal(flow.summary.upgrade?.review, undefined);

	for (const change of ["device", "vault"] as const) {
		plugin["reportUpgrade"](plugin["localUpgrade"]!, subject("private.md"));
		if (change === "device") replica = "other device replica";
		else plugin.settings.vaultId = "other vault";
		await plugin.restart();
		assert.equal(flow.summary.upgrade, undefined);
		assert.equal(flow.summary.previousUpgrade, undefined);
		assert.equal(plugin["localUpgrade"]?.prior, undefined);
	}
});

function setup() {
	const plugin = new Ownsync({} as never, {} as never);
	const flow = new StatusFlow({ open() {}, retryNow: async () => {}, showDetails() {}, fetch: async () => "done" }, () => {});
	let label = "";
	Object.assign(plugin, { flow, ribbonEl: { setAttribute: (_: string, value: string) => { label = value; } } });
	return { plugin, flow, label: () => label };
}

const localStorage = (values = new Map<string, unknown>()) => ({
	loadLocalStorage: (key: string) => values.get(key),
	saveLocalStorage: (key: string, value: unknown) => { values.set(key, value); },
});

test("blocked opens paint before a session, and checking coalesces without scanning an open panel", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
	Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout, clearTimeout } });
	t.after(() => {
		if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
		else Reflect.deleteProperty(globalThis, "window");
	});
	const { plugin, flow, label } = setup();
	const attempt = { active: true, ready: false, vaultId: plugin.settings.vaultId };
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
	plugin["localUpgrade"] = { active: true, ready: false, vaultId: plugin.settings.vaultId };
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
		app: { vault: { getName: () => "Notes" }, secretStorage: { setSecret() {} }, ...localStorage() },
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
		app: { vault: { getName: () => "Notes" }, secretStorage: { setSecret() {} }, ...localStorage() },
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
	const attempt = { active: true, ready: false, vaultId: target.vaultId };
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

test("Worker notice classes are independent, and a restart announces only observed installation", async t => {
	const obsidian = jiti(stub) as typeof import("obsidian");
	type Fragment = { copy: string[]; actions: { label: string; click: () => void }[] };
	const notices: { message: string | Fragment; duration: number; visible: boolean }[] = [];
	t.mock.method(obsidian, "Notice", function (message: string | Fragment, duration: number) {
		const notice = { message, duration, visible: true };
		notices.push(notice);
		return {
			containerEl: { get isConnected() { return notice.visible; } },
			hide() { notice.visible = false; },
			setMessage(next: Fragment) { notice.message = next; },
		};
	});
	function fragment(build: (fragment: DocumentFragment) => void) {
		const message: Fragment = { copy: [], actions: [] };
		build({
			createDiv(options: { text?: string }) {
				if (options.text) message.copy.push(options.text);
				return {
					createEl(_tag: string, { text }: { text: string }) {
						return { addEventListener: (_event: string, click: () => void) => message.actions.push({ label: text, click }) };
					},
				};
			},
		} as unknown as DocumentFragment);
		return message;
	}
	Object.defineProperty(globalThis, "createFragment", { configurable: true, value: fragment });
	t.after(() => Reflect.deleteProperty(globalThis, "createFragment"));
	const opened: string[] = [];
	Object.defineProperty(globalThis, "window", { configurable: true, value: { open: (url: string) => opened.push(url) } });
	t.after(() => Reflect.deleteProperty(globalThis, "window"));

	const target = { host: "https://worker.example", vaultId: "0123456789abcdef0123456789abcdef" };
	const stored = localStorage();
	const load = (version = "0.3.0", connection = target) => {
		const { plugin, flow } = setup();
		Object.assign(plugin.settings, connection);
		Object.assign(plugin, {
			app: { vault: { getName: () => "Notes" }, ...stored },
			manifest: { version },
		});
		const keys = {
			vaultId: new Uint8Array(16), me: { id: new Uint8Array(16) }, state: {},
			token: async () => new Uint8Array(32), removeEventListener() {},
		};
		plugin.session = {
			target: connection, keys, transport: { status: "synced" }, rememberWorkerVersion() {}, stop: async () => {},
		} as unknown as NonNullable<typeof plugin.session>;
		plugin.status = "synced";
		return { plugin, flow };
	};
	const now = Date.now();
	let worker = "0.2.17";
	let phase = "waiting";
	let latest = "0.3.1";
	const requests = t.mock.method(obsidian, "requestUrl", async () => ({
		status: 200, json: { worker, latest, updateStatus: {
			channel: "stable", phase, target: latest, reportedAt: now,
			...(phase === "waiting" ? { eligibleAt: now + 86_400_000 } : {}),
		} },
	}));
	const first = load();
	await first.plugin.reportNames();
	assert.equal(notices.length, 1);
	assert.equal(first.flow.summary.updates?.[1]?.action, "Update sooner");
	assert.match(first.flow.summary.worker!, /0\.2\.17/);
	const routine = notices[0]!.message as Fragment;
	assert.deepEqual(routine.actions.map(a => a.label), ["Update plugin", "Release notes", "Dismiss", "Update sooner", "Release notes", "Dismiss"]);
	routine.actions[0]!.click();
	routine.actions[3]!.click();
	routine.actions[4]!.click();
	assert.deepEqual(opened, [
		"obsidian://show-plugin?id=ownsync",
		"https://worker.example/#updates",
		"https://github.com/humanglitch191/ownsync/releases/tag/0.3.1",
	]);
	await first.plugin.refreshNames();
	assert.equal(notices.length, 1);
	routine.actions[5]!.click();
	assert.deepEqual((notices[notices.length - 1]!.message as Fragment).actions.map(a => a.label), ["Update plugin", "Release notes", "Dismiss"]);

	phase = "manual";
	await first.plugin.refreshNames();
	assert.match((notices[notices.length - 1]!.message as Fragment).copy[1]!, /manual update/);
	(notices[notices.length - 1]!.message as Fragment).actions[5]!.click();
	phase = "failed";
	await first.plugin.refreshNames();
	assert.match((notices[notices.length - 1]!.message as Fragment).copy[1]!, /failed/);
	phase = "current";
	await first.plugin.refreshNames();
	assert.equal(first.flow.summary.updates?.[1]?.title, "Waiting for Cloudflare deployment");
	assert.equal(notices.some(n => n.duration > 0), false);
	first.plugin.onunload();
	assert.equal(notices.some(n => n.visible), false);

	worker = latest;
	const restarted = load(latest);
	await restarted.plugin.reportNames();
	await restarted.plugin.refreshNames();
	assert.equal(restarted.flow.summary.updates?.[0]?.title, "Worker updated to 0.3.1");
	assert.deepEqual(notices.filter(n => n.duration > 0).map(n => n.message), ["Worker updated to 0.3.1."]);
	restarted.plugin.onunload();
	assert.equal(notices.some(n => n.visible), false);

	await load(latest, { ...target, host: "https://other.example" }).plugin.reportNames();
	assert.equal(notices.filter(n => n.duration > 0).length, 1, "first observation on another host is quiet");
	assert.equal(requests.mock.callCount(), 8);

	latest = "0.3.2";
	const required = load("0.3.1");
	required.plugin["setStatus"]("update needed");
	(notices[notices.length - 1]!.message as Fragment).actions[1]!.click();
	const later = load("0.3.2");
	later.plugin["setStatus"]("update needed");
	assert.match((notices[notices.length - 1]!.message as Fragment).copy[0]!, /resume syncing/);
	later.plugin.onunload();

	phase = "waiting";
	const unavailable = load("0.3.1", { ...target, host: "https://storage-unavailable.example" });
	const failStorage = () => { throw Error("Local storage unavailable"); };
	Object.assign(unavailable.plugin.app, { loadLocalStorage: failStorage, saveLocalStorage: failStorage });
	await unavailable.plugin.reportNames();
	const both = notices[notices.length - 1]!.message as Fragment;
	assert.equal(both.copy.length, 2);
	both.actions[5]!.click();
	const remaining = notices[notices.length - 1]!;
	assert.match((remaining.message as Fragment).copy[0]!, /Ownsync plugin/);
	assert.equal((remaining.message as Fragment).copy.length, 1);
	await unavailable.plugin.refreshNames();
	assert.equal(notices[notices.length - 1], remaining, "dismissal lasts for the session even when storage throws");
	unavailable.plugin.onunload();
});

test("hourly names polling requires a visible synced session and stops after unload", async t => {
	const { plugin } = setup();
	const now = 10 * 60 * 60 * 1000;
	t.mock.timers.enable({ apis: ["Date"], now });
	const document = { hidden: true };
	Object.defineProperty(globalThis, "activeDocument", { configurable: true, value: document });
	t.after(() => Reflect.deleteProperty(globalThis, "activeDocument"));
	const names = t.mock.method(plugin, "reportNames", async () => {});
	plugin.session = {} as NonNullable<typeof plugin.session>;
	plugin.status = "synced";
	plugin["pollNames"]();
	document.hidden = false;
	plugin.status = "offline";
	plugin["pollNames"]();
	assert.equal(names.mock.callCount(), 0);
	plugin.status = "synced";
	plugin["namesAt"] = now;
	plugin["pollNames"]();
	t.mock.timers.tick(60 * 60 * 1000 - 1);
	plugin["pollNames"]();
	assert.equal(names.mock.callCount(), 0);
	t.mock.timers.tick(1);
	plugin["pollNames"]();
	plugin["pollNames"]();
	assert.equal(names.mock.callCount(), 1);
	plugin.session = null;
	plugin.onunload();
	plugin.session = {} as NonNullable<typeof plugin.session>;
	t.mock.timers.tick(60 * 60 * 1000);
	plugin["pollNames"]();
	assert.equal(names.mock.callCount(), 1);
});

test("Worker reports have a strict shape and go stale only after three hours", () => {
	const { parseUpdateReport, releaseNotes, workerUpdate } = jiti("../src/ui/updates.ts") as typeof import("../src/ui/updates");
	const reportedAt = 1_000_000;
	const waiting = { channel: "conservative", phase: "waiting", target: "0.3.1", reportedAt, eligibleAt: reportedAt + 259_200_000 };
	const report = parseUpdateReport(waiting);
	assert.ok(report);
	assert.equal(workerUpdate("0.2.17", "0.3.1", report, false, reportedAt + 10_800_000)?.title, "Worker 0.3.1 is waiting");
	assert.equal(workerUpdate("0.2.17", "0.3.1", report, false, reportedAt + 10_800_001)?.title, "Worker 0.3.1 update status is stale");
	for (const invalid of [
		{ ...waiting, channel: "nightly" },
		{ ...waiting, target: "https://example.org/0.3.1" },
		{ ...waiting, target: undefined },
		{ ...waiting, eligibleAt: undefined },
		{ ...waiting, reportedAt: "yesterday" },
		{ ...waiting, phase: "failed" },
	]) assert.equal(parseUpdateReport(invalid), undefined);
	assert.equal(releaseNotes("0.3.1#other"), undefined);
	const fallback = workerUpdate("0.2.17", "0.3.1", undefined, false);
	assert.equal(fallback?.title, "Worker 0.3.1 is available");
	assert.equal(fallback?.action, "Open dashboard");
	assert.doesNotMatch(fallback?.detail ?? "", /day|scheduled|installed/);
	assert.equal(workerUpdate(undefined, "0.3.1", undefined, false), undefined);
});
