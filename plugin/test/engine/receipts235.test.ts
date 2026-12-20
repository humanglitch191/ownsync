import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { ClientDatabase } from "../../src/engine/client/database.ts";
import type { UpgradeProgress } from "../../src/engine/client/upgrade.ts";

async function fixture(t: TestContext) {
	const factory = new IDBFactory();
	await new Promise<void>((resolve, reject) => {
		const request = factory.open("replica", 2);
		request.onupgradeneeded = () => request.result.createObjectStore("kv");
		request.onsuccess = () => { request.result.close(); resolve(); };
		request.onerror = () => reject(request.error);
	});
	return async (name = "replica") => {
		const phases: UpgradeProgress["phase"][] = [];
		let receipts = 0;
		const db = new ClientDatabase(name, factory, p => phases.push(p.phase), () => receipts++);
		t.after(() => db.close());
		await db.keys("item/", 1);
		return { db, phases, receipts: () => receipts };
	};
}

test("overlapping successful checks can both verify and ordinary opens only read the receipt", async t => {
	const open = await fixture(t);
	const [a, b] = await Promise.all([open(), open()]);
	assert.deepEqual(a.phases, ["checking"]);
	assert.deepEqual(b.phases, ["checking"]);
	await Promise.all([a.db.finishUpgrade(), b.db.finishUpgrade()]);
	assert.deepEqual(a.phases, ["checking", "verified"]);
	assert.deepEqual(b.phases, ["checking", "verified"]);
	const tx = t.mock.method(IDBDatabase.prototype, "transaction");
	const ordinary = await open();
	assert.deepEqual(ordinary.phases, []);
	assert.equal(ordinary.receipts(), 1);
	await ordinary.db.finishUpgrade();
	assert.ok(tx.mock.calls.every(call => call.arguments[1] !== "readwrite"));
	const fresh = await open("fresh replica");
	assert.deepEqual(fresh.phases, []);
	assert.equal(fresh.receipts(), 0);
});

for (const passFirst of [true, false]) {
	test(`attention leaves the replica due when it finishes ${passFirst ? "after" : "before"} an overlapping pass`, async t => {
		const open = await fixture(t);
		const [pass, failed] = await Promise.all([open(), open()]);
		assert.deepEqual(pass.phases, ["checking"]);
		assert.deepEqual(failed.phases, ["checking"]);
		if (passFirst) {
			await pass.db.finishUpgrade();
			await failed.db.finishUpgrade(true);
		} else {
			await failed.db.finishUpgrade(true);
			await pass.db.finishUpgrade();
		}
		assert.deepEqual(failed.phases, ["checking", "attention"]);
		assert.deepEqual(pass.phases, ["checking", passFirst ? "verified" : "attention"]);
		const retry = await open();
		assert.equal(retry.receipts(), 0);
		assert.deepEqual(retry.phases, ["checking"]);
		await retry.db.finishUpgrade();
		assert.deepEqual(retry.phases, ["checking", "verified"]);
		const ordinary = await open();
		assert.equal(ordinary.receipts(), 1);
		assert.deepEqual(ordinary.phases, []);
	});
}

test("a stale pass leaves a newer check's verified receipt intact", async t => {
	const open = await fixture(t);
	const [stale, failed] = await Promise.all([open(), open()]);
	await failed.db.finishUpgrade(true);
	const retry = await open();
	await retry.db.finishUpgrade();
	await stale.db.finishUpgrade();
	assert.deepEqual(stale.phases, ["checking", "attention"]);
	assert.equal((await open()).receipts(), 1);
});
