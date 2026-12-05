import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { hex } from "../../protocol/ownsync";
import { ClientDatabase } from "../src/engine/client/database";
import type { App } from "obsidian";
import type { VaultKeys } from "../src/keys";
import type { State } from "../src/engine/item";
import type { Opened, Value } from "../src/engine/client/seal";

const stub = fileURLToPath(new URL("./devices-obsidian.cjs", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { obsidian: stub }, tryNative: false });
const { exportRemovedNotes } = jiti("../src/devices.ts") as typeof import("../src/devices.ts");
const { MarkdownView } = createRequire(import.meta.url)("./devices-obsidian.cjs") as {
	MarkdownView: new (file: { path: string } | undefined, editor: { getValue(): string }) => { file?: { path: string }; editor: { getValue(): string } };
};

const vaultId = new Uint8Array(16).fill(1);
const keys = { vaultId, state: { removed: "removed by the owner" } } as unknown as VaultKeys;
const memberKeys = { vaultId, state: {} } as unknown as VaultKeys;
const prefix = "item/" + JSON.stringify([hex(vaultId)]).slice(0, -1) + ",";

const opened = (item: string, content: Value): Opened => ({
	vault: hex(vaultId), item, incarnation: "i" + item, kind: "note", version: 1, epoch: 0, rev: 1,
	op: ("o" + item).padEnd(32, "0").slice(0, 32), path: null, deleted: false, content, last: {},
});

const rich: State<Opened, Value> = {
	base: { ...opened("r1", "base one"), path: "Somewhere.md" },
	pins: [{ ...opened("r1", "base one"), content: "pin one" }, { ...opened("r1", "base one"), content: "base one" }],
	mine: "mine one", disk: "disk one", textBeforeDelete: "before one",
	intent: { base: opened("r1", "base one"), sample: { value: "sample one", generation: 0, diskGeneration: 0 }, target: "target one", installed: false },
	attempts: [{
		put: {
			op: "a".repeat(32), item: "r1", inc: "ir1", epoch: 0, path: "Moved.md", deleted: false, expect: 0,
			head: opened("r1", "base one"), keep: [{ ...opened("r1", "base one"), content: "kept one" }, { ...opened("r1", "base one"), content: "kept two" }],
			hold: false, release: [], chunks: [],
		},
		mine: "attempt one", sending: false,
	}],
	placement: { path: "Moved.md", deleted: false, shown: "shown one", id: "p1" },
	writer: "w",
};
const plain: State<Opened, Value> = { base: { ...opened("r2", "plain base"), path: "Plain.md" }, pins: [], mine: "plain mine", writer: "w" };
const attachmentRow: State<Opened, Value> = { base: { ...opened("r3", "never"), kind: "attachment", path: "Skip.md" }, pins: [], mine: "never", writer: "w" };
const unchanged: State<Opened, Value> = { base: { ...opened("r4", "ghost text"), path: "Ghost.md" }, pins: [], mine: "ghost text", writer: "w" };
const renamed: State<Opened, Value> = { base: { ...opened("r5", "old base"), path: null }, pins: [], mine: "old mine", previousPath: "Old.md", writer: "w" };

function fakeApp(disk: ReadonlyMap<string, string>, editors: readonly { path: string | undefined; text: string }[]): App {
	const views = editors.map(editor => new MarkdownView(editor.path === undefined ? undefined : { path: editor.path }, { getValue: () => editor.text }));
	const files = new Map([...disk.keys()].map(path => [path, { path }]));
	return {
		vault: {
			configDir: ".obsidian",
			adapter: {
				list: async (dir: string) => {
					const prefix = dir.replace(/^\/+|\/+$/g, "");
					const direct = (path: string) => prefix
						? path.startsWith(prefix + "/") && !path.slice(prefix.length + 1).includes("/")
						: !path.includes("/");
					return { files: [...disk.keys()].filter(direct), folders: [] };
				},
			},
			getFileByPath: (path: string) => files.get(path) ?? null,
			getFolderByPath: () => null,
			read: async (file: { path: string }) => disk.get(file.path)!,
		},
		workspace: { getLeavesOfType: () => views.map(view => ({ view })) },
	} as unknown as App;
}

test("devices-export: a removed device writes every distinct recovered text exactly once", async () => {
	const factory = new IDBFactory();
	const db = new ClientDatabase("devices-export", factory);
	const rows: [string, State<Opened, Value>][] = [["r1", rich], ["r2", plain], ["r3", attachmentRow], ["r4", unchanged], ["r5", renamed]];
	for (const [item, row] of rows) await db.update<State<Opened, Value>, void>(prefix + JSON.stringify([item, "i" + item]), () => ({ put: row, result: undefined }));
	const app = fakeApp(new Map([["Moved.md", "file one"], ["Lone.md", "lone disk"]]), [
		{ path: "Moved.md", text: "editor one" },
		{ path: "Lone.md", text: "lone editor" },
	]);
	const writes: [string, string][] = [];
	await exportRemovedNotes(app, keys, db, async (path, text) => { writes.push([path, text]) });
	await db.close();
	assert.deepEqual(writes, [
		["Moved.md", "mine one"], ["Moved.md", "disk one"], ["Moved.md", "shown one"], ["Moved.md", "sample one"],
		["Moved.md", "before one"], ["Moved.md", "attempt one"], ["Moved.md", "kept one"], ["Moved.md", "kept two"],
		["Moved.md", "pin one"], ["Moved.md", "base one"], ["Moved.md", "file one"], ["Moved.md", "editor one"],
		["Plain.md", "plain mine"],
		["Old.md", "old mine"],
		["Lone.md", "lone disk"], ["Lone.md", "lone editor"],
	]);
	assert.equal(writes.some(([, text]) => text === "target one"), false);
});

test("devices-export: a device that is still a member is refused", async () => {
	const factory = new IDBFactory();
	const db = new ClientDatabase("devices-export-member", factory);
	const app = fakeApp(new Map(), []);
	await assert.rejects(exportRemovedNotes(app, memberKeys, db, async () => { throw Error("unexpected write") }), { message: "This device is still a member." });
	await db.close();
});
