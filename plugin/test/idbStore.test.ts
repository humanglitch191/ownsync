import { test } from "node:test";
import assert from "node:assert/strict";
import { IdbStore } from "../src/idbStore";
import type { KeyState } from "../src/keys";

// An IDB transaction owns its writes until completion. The previous replica
// includes precisely the data that must not carry over into re-pairing.
test("replacing a replica clears the cursor and pending work atomically; leaving deletes its database", async () => {
	const name = "ownsync:vault";
	let data = new Map<string, unknown>([["out:1", "old edit"], ["table/meta", {cursor: 9}]]);
	let deleted: string | undefined;
	const success = <T>(result: T) => {
		const req = { result, onsuccess: () => {} };
		queueMicrotask(() => req.onsuccess());
		return req;
	};
	const db = {
		transaction(_store: string, mode: string) {
			assert.equal(mode, "readwrite");
			const staged = new Map(data);
			let aborted = false;
			const tx = { oncomplete: () => {}, abort: () => { aborted = true; }, objectStore: () => ({
				clear: () => staged.clear(), put: (value: unknown, key: string) => staged.set(key, structuredClone(value)),
			}) };
			queueMicrotask(() => { if (!aborted) { data = staged; tx.oncomplete(); } });
			return tx;
		},
		close() {},
	};
	const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
	Object.defineProperty(globalThis, "indexedDB", { configurable:true, value:{
		open: () => success(db), deleteDatabase: (key: string) => { deleted = key; return success(undefined); },
	} });
	try {
		const store = new IdbStore(name);
		await assert.rejects(store.replaceReplica({ invalid: () => {} } as unknown as KeyState), /clone/i);
		assert.deepEqual([...data.keys()], ["out:1", "table/meta"]);
		const keys = { seen: {} } as KeyState;
		await store.replaceReplica(keys);
		assert.deepEqual([...data], [["keys", keys]]);
		await store.close(); await IdbStore.erase(name);
		assert.equal(deleted, name);
	} finally {
		if (original) Object.defineProperty(globalThis, "indexedDB", original);
		else Reflect.deleteProperty(globalThis, "indexedDB");
	}
});
