import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import type { App, Modal } from "obsidian";
import type { FakeEl } from "./ui-small-obsidian";
import { Flow, type List, type Result } from "../src/ui/flow";
import type { DeletedItem, HistoryVersion, RecoveryHost, SnapshotNote, SnapshotSummary } from "../src/ui/recovery";

const stub = fileURLToPath(new URL("./ui-small-obsidian.ts", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { obsidian: stub }, tryNative: false });
const { LOAD_FAILED, OFFLINE, UNKNOWN } = jiti("../src/ui/flow.ts") as typeof import("../src/ui/flow");
const { historyList, recoveryTabs } = jiti("../src/ui/recovery.ts") as typeof import("../src/ui/recovery");
const { ListModal } = jiti("../src/ui/listModal.ts") as typeof import("../src/ui/listModal");

const createRecoveryFlow = (host: RecoveryHost, tell: (msg: string) => void): Flow<unknown> =>
	new Flow(historyList(host) as List<unknown>, tell);

const recoveryModal = (app: App, flow: Flow<unknown>, host: RecoveryHost): Modal =>
	new ListModal(app, flow, recoveryTabs(host));

const tick = () => new Promise(r => setImmediate(r));

function rig() {
	const calls: string[] = [];
	const told: string[] = [];
	let pendingRestore: ((r: Result) => void) | undefined;
	let rejectRestore: ((e: unknown) => void) | undefined;
	const historyPages: Record<string, { items: HistoryVersion[]; next?: string }> = {
		"": { items: [
			{ id: "v1", label: "Today 10:00", current: true, restorable: false },
			{ id: "v2", label: "Today 09:00", clash: true, source: "Phone", size: "2 KB", expires: "7 days", restorable: true },
		], next: "p2" },
		p2: { items: [{ id: "v3", label: "Yesterday", restorable: true }] },
	};
	const deleted: DeletedItem[] = [
		{ id: "d1", name: "Old\u202E.md", deleted: "1d ago", restorable: true },
		{ id: "c1", name: "Plan.md", deleted: "2d ago", clash: true, restorable: true },
	];
	const snapshots: SnapshotSummary[] = [
		{ id: "s1", label: "Mon", count: "2 notes", limit: "Cap: 50 MB", restorable: true },
		{ id: "s2", label: "Tue", count: "2 notes", restorable: true },
	];
	const snapNotes: SnapshotNote[] = [{ id: "n1", path: "Folder/Note.md", size: "1 KB" }];

	const host: RecoveryHost = {
		history: async (c = "") => { calls.push("history:" + c); return historyPages[c]!; },
		previewVersion: async v => { calls.push("pv:" + v.id); return v.id === "v3" ? undefined : "text of " + v.id; },
		restoreVersion: v => { calls.push("rv:" + v.id); return new Promise((res, rej) => { pendingRestore = res; rejectRestore = rej; }); },
		deleted: async () => ({ items: deleted }),
		previewDeleted: async d => { calls.push("pd:" + d.id); return "deleted " + d.id; },
		restoreDeleted: async d => { calls.push("rd:" + d.id); return "done"; },
		snapshots: async () => ({ items: snapshots }),
		snapshotNotes: async s => { calls.push("sn:" + s.id); return { items: snapNotes }; },
		previewSnapshotNote: async (s, n) => { calls.push("psn:" + s.id + ":" + n.id); return "text in " + s.label; },
		restoreSnapshot: async s => { calls.push("rs:" + s.id); return { partly: ["A.md", "\u202EB.md"] }; },
	};
	const flow = createRecoveryFlow(host, m => told.push(m));
	return { flow, host, calls, told, finish: (r: Result) => pendingRestore?.(r), fail: (e: unknown) => rejectRestore?.(e) };
}

test("recovery: History load more, on-demand preview, newest text kept wording, error hidden, single restore across close/reopen", async () => {
	const r = rig();
	const modal = recoveryModal({} as never, r.flow, r.host);
	modal.open();
	await tick();
	const content = modal.contentEl as unknown as FakeEl;
	const statusEl = content.all().find(e => e.attrs.role === "status");
	assert.ok(statusEl);
	const buttons = () => content.all().filter(e => e.tag === "button");

	assert.ok(content.all().some(e => e.classes.includes("setting-item-description") && e.text.includes("Unresolved clash")));
	assert.equal(buttons().filter(b => b.text === "Restore").length, 1);
	buttons().find(b => b.text === "Load more")!.onclick!();
	await tick();
	assert.equal(buttons().filter(b => b.text === "Restore").length, 2);

	assert.equal(r.calls.some(c => c.startsWith("pv:")), false);
	const details = content.all().filter(e => e.tag === "details");
	details[1]!.open = true;
	details[1]!.ontoggle!();
	await tick();
	assert.deepEqual(r.calls.filter(c => c.startsWith("pv:")), ["pv:v2"]);
	assert.equal(details[1]!.all().find(e => e.tag === "pre")!.text, "text of v2");
	details[2]!.open = true;
	details[2]!.ontoggle!();
	await tick();
	assert.equal(details[2]!.all().find(e => e.tag === "pre")!.text, "No text preview.");

	buttons().find(b => b.text === "Restore")!.onclick!();
	assert.ok(content.all().some(e => e.text.includes("The note's newest text is kept before restoring.")));
	buttons().find(b => b.text === "Restore")!.onclick!();
	await tick();
	assert.equal(r.flow.busy, true);

	modal.close();
	const reopened = recoveryModal({} as never, r.flow, r.host);
	reopened.open();
	const reopenedContent = reopened.contentEl as unknown as FakeEl;
	assert.equal(reopenedContent.all().find(e => e.attrs.role === "status")?.text, "Working…");
	assert.ok(reopenedContent.all().filter(e => e.tag === "button").every(b => b.disabled));
	reopened.close();

	r.finish("done");
	await tick();
	assert.deepEqual(r.told, ["Restored. The note's newest text was kept."]);

	reopened.open();
	await tick();
	reopenedContent.all().filter(e => e.tag === "button").find(b => b.text === "Restore")!.onclick!();
	reopenedContent.all().filter(e => e.tag === "button").find(b => b.text === "Restore")!.onclick!();
	await tick();
	r.fail(new Error("secret internal path /var/vault"));
	await tick();
	assert.equal(reopenedContent.all().find(e => e.attrs.role === "status")?.text, UNKNOWN);
	assert.doesNotMatch(reopenedContent.all().map(e => e.text).join(" "), /secret internal path/);
	reopened.close();
	assert.strictEqual(content.all().find(e => e.attrs.role === "status"), statusEl);
});

test("recovery: failed load shows no empty text; restore result survives failed reload", async () => {
	const r = rig();
	let failHistory = true;
	r.host.history = async () => {
		if (failHistory) throw { offline: true };
		return { items: [{ id: "v2", label: "Today 09:00", restorable: true }] };
	};
	const modal = recoveryModal({} as never, r.flow, r.host);
	modal.open();
	await tick();
	const content = modal.contentEl as unknown as FakeEl;
	assert.equal(content.all().find(e => e.attrs.role === "status")?.text, OFFLINE);
	assert.equal(content.all().some(e => e.text === "No saved versions yet."), false);

	failHistory = false;
	await r.flow.refresh();
	await tick();
	const restoreBtn = () => content.all().filter(e => e.tag === "button").find(b => b.text === "Restore")!;
	restoreBtn().onclick!();
	restoreBtn().onclick!();
	await tick();
	failHistory = true;
	r.finish("done");
	await tick();
	await tick();
	assert.equal(content.all().find(e => e.attrs.role === "status")?.text, "Restored. The note's newest text was kept.");
	assert.equal(content.all().some(e => e.text === "No saved versions yet."), false);
	modal.close();
});

test("recovery: same note across two snapshots loads fresh preview; limitLabel in confirm; partly lists failed names", async () => {
	const r = rig();
	r.host.previewDeleted = async () => { throw new Error("boom"); };
	const modal = recoveryModal({} as never, r.flow, r.host);
	modal.open();
	await tick();
	const content = modal.contentEl as unknown as FakeEl;
	const buttons = () => content.all().filter(e => e.tag === "button");

	buttons().find(b => b.text === "Recently deleted")!.onclick!();
	await tick();
	const names = content.all().filter(e => e.classes.includes("ownsync-row")).flatMap(row => row.all().filter(e => e.classes.includes("setting-item-name")).map(e => e.text));
	assert.deepEqual(names, ["Old.md", "Plan.md"]);
	assert.ok(content.all().some(e => e.classes.includes("setting-item-description") && e.text.includes("Unresolved clash copy")));

	const d = content.all().find(e => e.tag === "details")!;
	d.open = true; d.ontoggle!();
	await tick();
	assert.equal(d.all().find(e => e.tag === "pre")!.text, LOAD_FAILED);

	// Snapshots: browse Mon then Tue; same note ID loads Mon then Tue preview (not stale Mon).
	buttons().find(b => b.text === "Snapshots")!.onclick!();
	await tick();
	buttons().filter(b => b.text === "Browse")[0]!.onclick!();
	await tick();
	let nd = content.all().find(e => e.tag === "details")!;
	nd.open = true; nd.ontoggle!();
	await tick();
	assert.equal(nd.all().find(e => e.tag === "pre")!.text, "text in Mon");

	// Limit label appears in snapshot restore confirm.
	buttons().find(b => b.text === "Restore snapshot")!.onclick!();
	assert.ok(content.all().some(e => e.text === 'Restore all items from "Mon"? Cap: 50 MB'));
	buttons().find(b => b.text === "Cancel")!.onclick!();

	buttons().find(b => b.text === "Back")!.onclick!();
	await tick();
	buttons().filter(b => b.text === "Browse")[1]!.onclick!();
	await tick();
	nd = content.all().find(e => e.tag === "details")!;
	nd.open = true; nd.ontoggle!();
	await tick();
	assert.equal(nd.all().find(e => e.tag === "pre")!.text, "text in Tue");

	// Partial snapshot restore lists failed names through shown().
	buttons().find(b => b.text === "Restore snapshot")!.onclick!();
	buttons().find(b => b.text === "Restore snapshot")!.onclick!();
	await tick();
	assert.equal(content.all().find(e => e.attrs.role === "status")?.text, "Done, except: A.md, B.md.");
	modal.close();
});
