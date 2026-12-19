import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import type { FakeEl as FakeElType } from "./ui-small-obsidian";
import type { Result } from "../src/ui/flow";
import type { Unsaved } from "../src/ui/unsaved";

const stub = fileURLToPath(new URL("./ui-small-obsidian.ts", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { obsidian: stub }, tryNative: false });
const { FakeEl } = jiti("./ui-small-obsidian.ts") as typeof import("./ui-small-obsidian");
const { Flow } = jiti("../src/ui/flow.ts") as typeof import("../src/ui/flow");
const { ListModal } = jiti("../src/ui/listModal.ts") as typeof import("../src/ui/listModal");
const { unsavedList } = jiti("../src/ui/unsaved.ts") as typeof import("../src/ui/unsaved");

const tick = () => new Promise(r => setImmediate(r));

test("ListModal: buttons disabled while busy, confirm focused on Cancel, text only as text nodes, damaged hides Restore", async () => {
	let finish!: (r: Result) => void;
	const offers: Unsaved[] = [
		{
			session: "s1", change: 1,
			name: "<b>\u202E\u061CEvil</b>",
			path: "Folder/\u202BNote.md",
			saved: "today",
			text: "<script>x</script>\n",
		},
		{
			session: "s2", change: 1,
			name: "Broken", path: null, saved: "yesterday", text: "damaged <raw>", damaged: true,
		},
	];
	const flow = new Flow(unsavedList({
		offers: () => offers,
		restore: () => new Promise<Result>(r => { finish = r; }),
		discard: async () => "done",
	}), () => {});

	const modal = new ListModal({} as never, flow);
	modal.open();
	await tick();
	const content = modal.contentEl as unknown as FakeElType;
	const statusEl = content.all().find(e => e.attrs.role === "status");
	assert.ok(statusEl);
	const buttons = () => content.all().filter(e => e.tag === "button");

	// Row 1 can be restored or discarded; row 2 can only be discarded.
	assert.deepEqual(buttons().map(b => b.text), ["Discard", "Restore", "Discard"]);
	// Untrusted text kept as text only, BiDi stripped on name/detail, preserved on lazy preview.
	const names = content.all().filter(e => e.classes.includes("setting-item-name")).map(e => e.text);
	assert.equal(names[0], "<b>Evil</b>");
	const descs = content.all().filter(e => e.classes.includes("setting-item-description")).map(e => e.text);
	assert.equal(descs[0], "Folder/Note.md · today");
	const details = content.all().filter(e => e.tag === "details");
	for (const d of details) { d.open = true; d.ontoggle!(); }
	await tick();
	const fields = content.all().filter(e => e.tag === "textarea");
	assert.ok(fields.every(field => field.readOnly));
	assert.deepEqual(fields.map(field => field.value), ["<script>x</script>\n", "damaged <raw>"]);
	assert.equal(fields[0]!.attrs["aria-label"], "<b>Evil</b>");
	const select = buttons().find(b => b.text === "Select text")!;
	select.onclick!();
	assert.equal(FakeEl.active, fields[0]);
	assert.equal(fields[0]!.selectionStart, 0);
	assert.equal(fields[0]!.selectionEnd, fields[0]!.value.length);
	assert.equal(flow.busy, false);
	assert.equal(flow.asking, undefined);
	assert.equal(flow.message, "");
	assert.deepEqual(flow.items, offers);

	// Double-click (detail > 1) is ignored; keyboard Enter (detail === 0) opens confirm and keeps focus on Cancel.
	buttons()[0]!.focus();
	buttons()[0]!.onclick!({ detail: 2 });
	assert.equal(flow.asking, undefined);
	buttons()[0]!.onclick!({ detail: 0 });
	await tick();
	const confirmButtons = buttons();
	assert.deepEqual(confirmButtons.map(b => b.text), ["Cancel", "Discard"]);
	assert.equal(confirmButtons[0]!.focused, true);
	assert.strictEqual(FakeEl.active, confirmButtons[0]);
	confirmButtons[1]!.onclick!({ detail: 2 });
	assert.equal(flow.busy, false);
	confirmButtons[0]!.onclick!({ detail: 0 });
	await tick();
	assert.strictEqual(FakeEl.active, content.children[1]);
	assert.equal(content.children[1]!.attrs.tabindex, "-1");

	// Clicking Restore puts modal in busy state with every button disabled and bodyEl focused.
	buttons()[1]!.focus();
	buttons()[1]!.onclick!();
	assert.strictEqual(FakeEl.active, content.children[1]);
	assert.equal(flow.busy, true);
	assert.ok(buttons().length > 0);
	assert.ok(buttons().every(b => b.disabled));
	await tick();

	finish("done");
	await tick();
	assert.equal(flow.busy, false);
	assert.ok(buttons().every(b => !b.disabled));
	assert.strictEqual(content.all().find(e => e.attrs.role === "status"), statusEl);
	modal.close();
});

test("destructive actions use the warning style on 1.11.4 and destructive CTA on 1.13", t => {
	const obsidian = jiti(stub) as { requireApiVersion(version: string): boolean };
	const { destructiveButton } = jiti("../src/ui/listModal.ts") as typeof import("../src/ui/listModal");
	const { Setting } = jiti(stub) as typeof import("obsidian");
	const parent = new FakeEl("div");
	const row = new Setting(parent as unknown as HTMLElement);
	row.addButton(destructiveButton);
	let seenVersion: string | undefined;
	t.mock.method(obsidian, "requireApiVersion", (version: string) => { seenVersion = version; return true; });
	row.addButton(destructiveButton);
	assert.equal(seenVersion, "1.13.0");
	assert.deepEqual(parent.all().filter(e => e.tag === "button").map(e => e.classes), [
		["mod-warning"], ["mod-destructive", "mod-cta"],
	]);
});

test("Unsaved typing keeps the full unverified copy without offering either Restore action", async () => {
	const { SessionScreens } = jiti("../src/ui/sessionScreens.ts") as typeof import("../src/ui/sessionScreens");
	const text = "Shared line from desktop and Android\n<raw> 📝";
	const offer = { session: "old", change: 1, damaged: { text, unverified: true }, missing: [] };
	const discarded: unknown[] = [];
	const session = {
		typingOffers: async () => discarded.length ? [] : [{ offer, path: "Renamed.md" }],
		discardTyping: async (row: unknown) => { discarded.push(row); },
	};
	const screens = new SessionScreens({} as never, session as never, () => true, () => false);
	let refreshes = 0;
	screens.openTyping(() => { refreshes++; });
	await tick();
	const content = screens["modals"].get("typing")!.contentEl as unknown as FakeElType;
	const buttons = () => content.all().filter(e => e.tag === "button");
	assert.deepEqual(buttons().map(b => b.text), ["Discard"]);
	assert.ok(content.all().every(e => !e.text.includes("Renamed.md")));
	assert.ok(content.all().some(e => e.text.includes("Copy the text you need into a new note")));
	const details = content.all().find(e => e.tag === "details")!;
	details.open = true;
	details.ontoggle!();
	await tick();
	assert.equal(content.all().find(e => e.tag === "textarea")?.value, text);
	assert.deepEqual(buttons().map(b => b.text), ["Discard", "Select text"]);
	buttons()[0]!.onclick!();
	assert.deepEqual(discarded, []);
	assert.equal(refreshes, 0);
	assert.deepEqual(buttons().map(b => b.text), ["Cancel", "Discard"]);
	buttons()[1]!.onclick!();
	await tick();
	assert.deepEqual(discarded, [offer]);
	assert.equal(refreshes, 1);
	screens.close();
});
