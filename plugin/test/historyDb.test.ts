import { test } from "node:test";
import assert from "node:assert/strict";
import { indexedDB, IDBObjectStore } from "fake-indexeddb";
import { HistoryDb } from "../src/historyDb";

test("saving another note reads its history without listing the vault again", async t => {
	Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: indexedDB });
	const name = crypto.randomUUID();
	const open = () => new HistoryDb(name, err => { throw err; });
	const db = open(), secondWindow = open();
	const save = (target: HistoryDb, path: string) => target.edit(({ add }) =>
		add({ path, text: path, mtime: Date.now() }, Date.now()), [path]);
	try {
		await save(db, "First.md");
		const spy = t.mock.method(IDBObjectStore.prototype, "getAll");
		await save(db, "Second.md");
		assert.equal(spy.mock.calls.filter(call => (call.this as IDBObjectStore).name === "meta").length, 0);
		spy.mock.restore();
		await save(secondWindow, "Other window.md");
		await save(db, "Third.md");
		assert.deepEqual((await db.entries()).map(e => e.path).sort(), ["First.md", "Other window.md", "Second.md", "Third.md"]);
	} finally {
		await db.close();
		await secondWindow.close();
		Reflect.deleteProperty(globalThis, "indexedDB");
	}
});
