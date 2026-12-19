import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { EditorState, StateEffect, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { createJiti } from "jiti";
import { createLiveLetters, createLiveSession } from "../src/ui/live";
import { CHANGED, Flow } from "../src/ui/flow";
import { missingList } from "../src/ui/missing";
import { FakeEl } from "./ui-small-obsidian";
import type { SyncStatusState } from "../src/ui/status";

const stub = fileURLToPath(new URL("./ui-small-obsidian.ts", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { obsidian: stub }, tryNative: false });
const { StatusFlow } = jiti("../src/ui/status.ts") as typeof import("../src/ui/status");

test("status changes preserve focus, accessible text and a single click target", () => {
	let opens = 0;
	const flow = new StatusFlow({
		open() {}, retryNow: async () => true, showDetails() {}, fetch: async () => "done",
	}, () => {});
	const bar = new FakeEl("div");
	flow.mountBar(bar as unknown as HTMLElement, () => { opens++; });
	const button = bar.children[0]!;
	button.focus();
	const connections = ["synced", "offline", "connecting", "removed"] as const;
	for (let i = 0; i < 1000; i++) {
		const state: SyncStatusState = {
			connection: connections[i % connections.length]!, localSaveFailed: i % 3 === 0,
			waiting: [], missingFiles: i % 5, unsavedOffers: i % 7, oldDevices: [], devices: [],
		};
		flow.update(state);
		flow.update(state);
		assert.equal(bar.children.length, 1);
		assert.equal(bar.children[0], button);
		assert.equal(FakeEl.active, button);
		assert.equal(button.attrs["aria-label"], "Ownsync: " + flow.summary.shortText);
		assert.equal(button.attrs["data-status"], state.connection);
		assert.equal(button.children[0]!.attrs["data-icon"], flow.summary.icon);
		assert.equal(button.children[1]!.text, flow.summary.shortText);
		button.onclick!();
		assert.equal(opens, i + 1);
	}
	bar.empty();
});

test("only pending confirmations need keys and every changed revision cancels the choice", async () => {
	for (const size of [1, 2, 7, 32]) {
		for (let changed = 0; changed < size; changed++) {
			let rows = Array.from({ length: size }, (_, i) => ({
				item: String(i), rev: 1, path: i + ".md", changed: "today",
			}));
			const list = missingList({
				missing: () => rows, bringBack: async () => "done", deleteEverywhere: async () => assert.fail(),
			});
			let keys = 0;
			const flow = new Flow({ ...list, key: row => { keys++; return list.key(row); } }, assert.fail);
			flow.redraw = () => {};
			await flow.refresh();
			assert.equal(keys, 0);
			await flow.press(list.all![1]!, flow.items);
			rows = rows.map(row => ({ ...row }));
			await flow.refresh();
			assert.ok(flow.asking);
			rows = rows.map((row, i) => i === changed ? { ...row, rev: row.rev + 1 } : row);
			await flow.refresh();
			assert.equal(flow.asking, undefined);
			assert.equal(flow.message, CHANGED);
		}
	}
});

test("peer membership changes dispatch once, duplicates and unrelated effects leave live state alone", () => {
	let note = "one.md";
	const live = createLiveLetters({ baseRev: 1, session: createLiveSession("self"), notePath: () => note });
	const unrelated = StateEffect.define<number>();
	let state = EditorState.create({ doc: "hello", extensions: live.extension });
	let calls = 0;
	const view = {
		get state() { return state; },
		dispatch(spec: TransactionSpec) { calls++; state = state.update(spec).state; },
	} as unknown as EditorView;
	const ids = ["a", "b", "c", "d"];
	const roster = (mask: number) => ids.filter((_, i) => mask & (1 << i));
	for (let from = 0; from < 16; from++) {
		for (let to = 0; to < 16; to++) {
			live.setPresent(view, roster(from));
			const before = calls;
			live.setPresent(view, ["self", ...roster(to), ...roster(to).reverse()]);
			assert.equal(calls - before, Number(from !== to));
			const snapshot = state.field(live.field);
			assert.deepEqual(snapshot.present, new Set(roster(to)));
			live.setPresent(view, roster(to).reverse());
			state = state.update({ effects: unrelated.of(to) }).state;
			assert.equal(state.field(live.field), snapshot);
		}
	}
	live.receiveParagraph(view, { baseRev: 1, session: "a", n: 1, block: 0 });
	assert.equal(state.field(live.field).peers.size, 1);
	note = "two.md";
	live.setPresent(view, ids);
	assert.equal(state.field(live.field).peers.size, 0);
	assert.equal(state.field(live.field).note, note);
});
