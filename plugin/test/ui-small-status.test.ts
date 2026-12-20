import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import type { FakeEl } from "./ui-small-obsidian";
import type { Result } from "../src/ui/flow";
import type { ConnectionState, SyncStatusState, WaitingReason } from "../src/ui/status";

const stub = fileURLToPath(new URL("./ui-small-obsidian.ts", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { obsidian: stub }, tryNative: false });
const { FAILED, NO_ROOM, OFFLINE, UNKNOWN } = jiti("../src/ui/flow.ts") as typeof import("../src/ui/flow");
const { StatusFlow, StatusModal, summarizeStatus } = jiti("../src/ui/status.ts") as typeof import("../src/ui/status");

const tick = () => new Promise(r => setImmediate(r));
const base = (over: Partial<SyncStatusState> = {}): SyncStatusState => ({
	connection: "synced", waiting: [], unsavedOffers: 0, missingFiles: 0, oldDevices: [], devices: [], ...over,
});

test("status wording matches 21c728b across connection states and waiting reasons", () => {
	assert.equal(summarizeStatus(base()).shortText, "Synced");
	assert.equal(summarizeStatus(base()).explanation, "Everything is up to date.");
	assert.equal(
		summarizeStatus(base({ waiting: [{ id: "1", name: "big.bin", sinceLabel: "today", reason: "too large for this device" }] })).explanation,
		"Everything else is up to date. The file below is kept on your sync server and wasn't downloaded to this device.",
	);
	assert.equal(
		summarizeStatus(base({ waiting: [
			{ id: "1", name: "a.bin", sinceLabel: "today", reason: "too large for this device" },
			{ id: "2", name: "b.bin", sinceLabel: "today", reason: "no room on this device" },
		] })).explanation,
		"Everything else is up to date. The files below are kept on your sync server and weren't downloaded to this device.",
	);

	const expectedExplanations: Partial<Record<ConnectionState, string>> = {
		offline: "This device is offline. Your notes stay on this device and will sync when you are back online.",
		"daily limit": "Your sync server has used up today's free allowance. Sync resumes by itself at 00:00 UTC. Nothing is lost — your notes stay on this device.",
		full: "New changes can't be saved to the server until there is room. Nothing is lost — your notes stay on this device.",
		"update needed": "This version of Ownsync is too old to sync with your vault. Nothing is lost — your notes and changes stay on this device.",
		"needs owner code": "The owner code for this vault was already used or has expired, so setup couldn't finish. Nothing is lost — your notes stay on this device.",
		unauthorized: "This device couldn't sign in. Ownsync keeps trying. If it doesn't clear up, pair it again from a device that syncs. Nothing is lost — your notes stay on this device.",
		removed: "This device was removed from the vault, so sync has stopped here. Nothing is lost — the notes already on this device stay here.",
		deleted: "This vault was deleted from the sync server, so sync stopped on every device. The notes already on this device stay here.",
		frozen: "Two conflicting changes were made to this vault's device list, so sync is paused until you choose which one to keep. Nothing is lost — your notes stay on this device.",
	};
	for (const [conn, text] of Object.entries(expectedExplanations) as [ConnectionState, string][]) {
		const s = summarizeStatus(base({ connection: conn, resetLabel: "00:00 UTC" }));
		assert.equal(s.explanation, text, conn);
	}

	const reasons: [WaitingReason, string, string][] = [
		["sending", "Sending now.", "Wait a moment — this happens automatically."],
		["offline", "Waiting until this device is back online.", "Check your internet connection, then click Try now."],
		["refused", "The sync server refused this file.", "Click Try now. If it keeps happening, the details can help when asking for support."],
		["unsupported name", "This name cannot sync. The file stays on this device.", "Rename the file or folder to sync it."],
		["too large", "This file is too large to sync.", "Make the file smaller or move it out of the vault."],
		["too large for this device", "This file is too large for this device.", "Raise the limit or switch attachments on in Settings → Ownsync to get it."],
		["no room on this device", "There's no room for this file on this device.", "Free up space on this device, then download it."],
		["storage full on this device", "This device doesn't have enough free storage for this file.", "Free up space on this device, then click Try now."],
		["can't be read", "This file couldn't be read on this device.", "Check that the file still exists and isn't locked by another app, then click Try now."],
		["can't be opened", "This file couldn't be opened on this device.", "Check that no other app is locking the file and Obsidian has permission to write it, then click Try now."],
	];
	for (const [reason, why, todo] of reasons) {
		const s = summarizeStatus(base({ waiting: [{ id: "1", name: "a.md", sinceLabel: "now", reason }] }));
		assert.equal(s.waiting[0]!.why, why, reason);
		assert.equal(s.waiting[0]!.todo, todo, reason);
	}
	const phone = summarizeStatus(base({ connection: "offline", waiting: [{ id: "1", name: "a.md", sinceLabel: "now", reason: "refused" }] }), true);
	assert.equal(phone.actionHint, "Check your internet connection, then tap Try now.");
	assert.match(phone.waiting[0]!.todo, /^Tap Try now\./);
});

test("unknown connection state or unknown waiting reason never reads as Synced", () => {
	for (const bad of [null, {}, { ...base(), connection: "bogus" }, { ...base(), connection: "toString" }]) {
		const s = summarizeStatus(bad);
		assert.equal(s.valid, false);
		assert.equal(s.shortText, "Checking…");
		assert.doesNotMatch(s.shortText + s.headline + s.explanation, /Synced|up to date/);
	}
	for (const badReasonVal of ["unknown-why", "toString"]) {
		const badReason = summarizeStatus(base({ waiting: [{ id: "1", name: "a.md", sinceLabel: "now", reason: badReasonVal as WaitingReason }] }));
		assert.equal(badReason.shortText, "Checking…");
		assert.equal(badReason.headline, "Checking…");
		assert.doesNotMatch(badReason.shortText + badReason.headline + badReason.explanation, /Synced|up to date|Nothing is lost/);
	}
});

test("fetch only treats 'done' as Downloaded and uses RESULTS", async () => {
	let nextRes: unknown = undefined;
	const sf = new StatusFlow({
		open() {}, retryNow: async () => true, showDetails() {}, fetch: async () => nextRes as Result,
	}, () => {});
	for (const [res, msg] of [
		[undefined, UNKNOWN],
		[true, UNKNOWN],
		["failed", FAILED],
		["no room", NO_ROOM],
		["offline", OFFLINE],
		[{ partly: ["\u202Ex.bin"] }, "Done, except: x.bin."],
		["done", "Downloaded."],
	] as const) {
		nextRes = res;
		await sf.run(() => sf.callbacks.fetch("w1"), "Downloaded.");
		assert.equal(sf.message, msg);
	}
});

test("phone status shows private upgrade details as text with a native disclosure", async () => {
	const { FakeEl: FE } = await import("./ui-small-obsidian");
	const flow = new StatusFlow({
		open() {}, retryNow: async () => true, showDetails() {}, fetch: async () => "done",
	}, () => {}, true);
	const bar = new FE("div");
	flow.mountBar(bar as unknown as HTMLElement);
	const path = "folder/" + "long".repeat(30) + "<note>.md";
	const reason = "Could not confirm <saved changes>.";
	const details = [{ path: "\u202E" + path, reason }, { reason: "Could not read local storage." },
		...Array.from({ length: 4 }, (_, i) => ({ path: `file-${i}.md`, reason: "Check that this file is available." }))];
	const upgrade = { phase: "attention" as const, checked: 20, pending: 2, issues: 9, details };
	flow.update(base({ upgrade }));
	const modal = new StatusModal({} as never, flow);
	modal.open();
	const content = modal.contentEl as unknown as FakeEl;
	const has = (s: string) => content.all().some(e => e.text === s);
	assert.ok(has("Details are available for 6 of 9 unresolved items."));
	assert.equal(content.all().filter(e => e.text.trim() === "Local upgrade needs review").length, 1);
	assert.equal(content.all().filter(e => e.tag === "li").length, 5);
	const filename = content.all().find(e => e.text === path);
	assert.equal(filename?.attrs.dir, "auto");
	assert.ok(filename?.classes.includes("ownsync-shown"));
	assert.ok(has(reason));
	assert.ok(has("Could not read local storage."));
	assert.equal(has("file-3.md"), false);
	assert.ok(bar.all().every(e => !e.text.includes(path) && !e.text.includes(reason)));
	const more = content.all().find(e => e.tag === "details")!;
	assert.equal(more.children[0]?.tag, "summary");
	assert.equal(more.children[0]?.text, "Show 1 more upgrade detail");
	more.open = true;
	more.ontoggle!();
	assert.ok(has("file-3.md"));
	assert.ok(has("Hide 1 more upgrade detail"));

	flow.update(base({ connection: "offline", upgrade }));
	assert.ok(has(" Offline"));
	assert.ok(has("file-3.md"));
	flow.update(base({ upgrade: { ...upgrade, phase: "blocked", issues: 0 }, upgradeAttention: upgrade }));
	assert.ok(has("Local upgrade blocked"));
	assert.ok(has("Previous local upgrade review"));
	assert.ok(has(path));
	flow.update(base({ upgrade: { ...upgrade, details: [] } }));
	assert.ok(content.all().some(e => e.text.startsWith("No item details are available.")));
	assert.equal(has(path), false);
	flow.update(base({ upgrade: { ...upgrade, phase: "verified", issues: 0 } }));
	assert.ok(has("Local upgrade verified"));
	assert.equal(has(path), false);
	assert.equal(has(reason), false);
	assert.equal(content.all().some(e => e.tag === "details"), false);
});

test("StatusModal and status bar: one action at a time, Download, Try now, Show diagnostics, pagination, persistent statusEl, BiDi", async () => {
	let finishFetch!: (r: Result) => void;
	const calls: string[] = [];
	const told: string[] = [];
	const flow = new StatusFlow({
		open: t => calls.push("open:" + t),
		retryNow: async () => { calls.push("retry"); return true; },
		showDetails: () => { calls.push("diagnostics"); },
		fetch: id => { calls.push("fetch:" + id); return new Promise<Result>(r => { finishFetch = r; }); },
		onOpenPanel: () => calls.push("panel"),
	}, m => told.push(m));

	const { FakeEl: FE } = await import("./ui-small-obsidian");
	const barEl = new FE("div");
	flow.mountBar(barEl as unknown as HTMLElement);
	const waiting = Array.from({ length: 52 }, (_, i) => ({
		id: "w" + i, name: i === 0 ? "\u202Ebig.bin" : `file-${i}.md`, sinceLabel: "1m ago",
		reason: (i === 0 ? "no room on this device" : "sending") as WaitingReason,
	}));
	flow.update(base({
		connection: "offline", unsavedOffers: 2, missingFiles: 1,
		oldDevices: [{ name: "Old\u061CPhone", lastSeenLabel: "2d" }],
		devices: [{ id: "d1", name: "Laptop", here: true, editing: "Plan.md" }],
		waiting,
	}));
	assert.equal(barEl.children[0]!.children[1]!.text, "Offline, 51 changes not saved yet, 4 things need you, 1 file not downloaded");
	barEl.children[0]!.onclick!();
	assert.deepEqual(calls, ["panel"]);

	const modal = new StatusModal({} as never, flow);
	modal.open();
	const content = modal.contentEl as unknown as FakeEl;
	const statusEl = content.all().find(e => e.attrs.role === "status");
	assert.ok(statusEl);
	const firstHeadName = content.all().find(e => e.classes.includes("setting-item-name"))!;
	assert.equal(firstHeadName.children[0]!.attrs["data-icon"], "wifi-off");
	assert.equal(firstHeadName.children[1]!.text, " Offline");
	const actions = content.all().find(e => e.classes.includes("ownsync-status-actions"));
	assert.deepEqual(actions?.children.map(b => b.text), ["Try now", "Review clashes", "Show diagnostics"]);
	const buttons = () => content.all().filter(e => e.tag === "button");
	assert.ok(content.all().some(e => e.text === "big.bin"));
	assert.ok(content.all().some(e => e.text === "OldPhone"));
	buttons().find(b => b.text === "Show more (2 more)")!.onclick!();
	assert.ok(content.all().some(e => e.text === "file-51.md"));

	buttons().find(b => b.text === "Try now")!.onclick!();
	await tick();
	buttons().find(b => b.text === "Show diagnostics")!.onclick!();
	await tick();
	buttons().find(b => b.text === "Review clashes")!.onclick!();

	const dl = buttons().find(b => b.text === "Download")!;
	dl.onclick!();
	void flow.run(flow.callbacks.retryNow, "ok", "fail");
	assert.equal(flow.busy, true);
	assert.ok(buttons().filter(b => ["Try now", "Show diagnostics", "Download"].includes(b.text)).every(b => b.disabled));
	assert.strictEqual(content.all().find(e => e.attrs.role === "status"), statusEl);
	await tick();
	modal.close();
	finishFetch("failed");
	await tick();
	assert.deepEqual(told, [FAILED]);
	assert.deepEqual(calls, ["panel", "retry", "diagnostics", "open:clashes", "fetch:w0"]);
});
