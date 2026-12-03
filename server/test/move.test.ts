import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { harness, id, note } from "./moveHarness.ts";

const secret = id(9, 64), proof = createHash("sha256").update(secret).digest("hex");
test("a shipped vault survives interruption at each move boundary, refusal, cancellation and retirement", async () => {
	const h = await harness({ fixture: "saved" });
	const restart = async () => { await h.kill(); await h.restart(); };
	const token = new Uint8Array(32), doc = new Uint8Array(16), holder = id(42, 64), member = { id: id(7), proof, grant: "YQ==" };
	try {
		let peer: Awaited<ReturnType<typeof h.open>>;
		await restart();
		const before = await h.call({ op: "status" });
		assert.equal(before.docs, 1, JSON.stringify(before));
		const claim = { ...before, op: "claim", epoch: 0, holder, clean: true, members: [member] };
		const first = await h.call(claim);
		assert.equal(first.phase, "stage", JSON.stringify(first));
		// Leave seven staging rows. This batch needs eight with its checkpoint.
		await h.meter({ spend: 75_000 - 7 - (await h.meter()).reported });
		assert.equal((await h.call({ ...claim, holder: id(99, 64) })).error, "generation");
		const batch = { op: "stage", generation: first.generation, batch: 0, holder, notes: [{ ...note(1), chunks: [id(0, 64)] }] };
		assert.equal((await h.call(batch)).error, "daily reserve");
		peer = await h.open();
		// Legacy writes are refused now (plan 023 Phase 1): the contender's entry is seeded straight into
		// storage below, and the open legacy socket is told to update instead of acknowledged.
		await assert.rejects(peer.send({ t: "publish", doc, id: 2, envelope: Uint8Array.of(43) }, "ack"), /closed 4005/);
		assert.deepEqual(await h.meter({ sql: `INSERT INTO entries VALUES(2, unhex('${Buffer.from(doc).toString("hex")}'), 0, x'2b')` }), []);
		peer.ws.close(1000);
		await h.meter({ now: Date.UTC(2026, 1, 2) });
		await restart();
		await h.meter({ sql: "CREATE TRIGGER fail_checkpoint BEFORE UPDATE OF value ON settings WHEN new.key='engineMove' BEGIN SELECT RAISE(ABORT,'storage refusal'); END" });
		assert.equal((await h.call(batch)).error, "temporary");
		assert.deepEqual(await h.meter({ sql: "SELECT count(*) n FROM engine_heads" }), [{ n: 0 }]);
		assert.equal((await h.call({ op: "status" })).phase, "stage");
		await h.meter({ sql: "DROP TRIGGER fail_checkpoint" });
		const staged = await h.call(batch);
		assert.equal(staged.batch, 1, JSON.stringify(staged));
		await restart();
		assert.equal((await h.call(batch)).error, "claim or batch");
		assert.equal((await h.call({ ...batch, batch: 1, parent: id(33, 64) })).error, "claim or batch");
		assert.equal((await h.call({ op: "status", holder })).tip, staged.tip);
		let freeze = { ...claim, op: "freeze", batch: 1, parent: staged.tip, generation: first.generation };
		assert.equal((await h.call({ ...freeze, docs: 3 })).error, "position");
		assert.equal((await h.call(freeze)).cut.docs, 2);
		freeze.docs = 2;
		await restart();
		assert.equal((await h.upgrade()).status, 503);
		assert.equal((await h.post("history/clear")).status, 409);
		assert.equal((await h.post("names", Buffer.from("{}"))).status, 200);
		assert.equal((await h.post("names", Buffer.from(JSON.stringify({ vault: "changed" })))).status, 409);
		assert.deepEqual([...new Uint8Array(await (await h.post("snapshot/get", doc)).arrayBuffer())], [0, 0, 0, 0, 0, 1, 41]);
		peer = await h.open("?move=read&engine=2");
		assert.equal((await peer.send({ t: "subscribe", after: 1 }, "entry")).envelope[0], 43);
		peer.ws.close(1000);
		assert.equal((await h.call({ op: "cancel", generation: first.generation })).error, "owner required");
		assert.equal((await h.admin({ op: "cancel", generation: first.generation })).error, "signed out");
		await h.login();
		assert.equal((await h.admin({ op: "cancel", generation: first.generation })).phase, "cancelled");
		await restart();
		peer = await h.open();
		assert.equal((await peer.send({ t: "get", name: token }, "chunk")).envelope[0], 91);
		peer.ws.close(1000);
		for (; ;) { const r = await h.admin({ op: "reclaim", generation: first.generation }); assert.ok(!r.error, JSON.stringify(r)); if (!r.more) break; }
		const second = await h.call({ ...claim, docs: 2, generation: first.generation, members: [member, { id: id(8), proof: id(8, 64), grant: "Yg==" }] });
		const generation = second.generation;
		assert.equal(second.phase, "stage", JSON.stringify(second));
		assert.equal((await h.call(batch)).error, "generation");
		const recent = { ...note(2), deleted: true, deletedAt: Date.UTC(2026, 0, 31), recent: { ...note(2), at: Date.UTC(2026, 0, 31) } };
		assert.equal((await h.call({ ...batch, generation, notes: [{ ...recent, recent: undefined }] })).error, "last text");
		const part = { id: id(13), sealed: "0012" };
		const piece = { id: id(12, 64), sealed: "bQ==" };
		assert.equal((await h.call({ ...batch, generation, parts: [part], notes: [{ ...recent, parts: [id(14)] }] })).error, "missing part");
		assert.deepEqual(await h.meter({ sql: "SELECT count(*) n FROM settings WHERE key GLOB 'cut:p:*'" }), [{ n: 0 }]);
		const result = await h.call({ ...batch, generation, parts: [part], pieces: [piece], notes: [...batch.notes, { ...recent, parts: [part.id], cut: "0012", chunks: [piece.id] }] });
		assert.equal(result.batch, 1, JSON.stringify(result));
		freeze.parent = result.tip;
		assert.equal((await h.call({ ...freeze, generation })).phase, "frozen");
		await h.meter({ alarm: true });
		const publish = { ...freeze, generation, op: "publish", count: 2, clean: true };
		await h.meter({ sql: "INSERT INTO attachments VALUES(zeroblob(16),x'',zeroblob(32),x'aa',NULL,1)" });
		assert.equal((await h.call({ ...publish, files: 1 })).error, "position");
		await h.meter({ sql: "DELETE FROM attachments" });
		assert.equal((await h.call({ ...publish, count: 3 })).error, "inventory");
		await h.meter({ sql: "DELETE FROM chunks" });
		assert.equal((await h.call(publish)).error, "chunk");
		await h.meter({ sql: "INSERT INTO chunks(name,envelope,uploaded_at) VALUES(zeroblob(32),x'5b',0)" });
		await h.meter({ sql: "CREATE TRIGGER fail_publish BEFORE UPDATE OF value ON settings WHEN new.key='engineMove' AND json_extract(new.value,'$.phase')='waiting' BEGIN SELECT RAISE(ABORT,'test interrupted publish'); END" });
		assert.equal((await h.call(publish)).error, "temporary");
		await restart();
		assert.equal((await h.call({ op: "status" })).phase, "frozen");
		assert.deepEqual(await h.meter({ sql: "SELECT key FROM settings WHERE key IN ('engineEpoch','movePublishedAt')" }), []);
		assert.ok(await h.meter({ readAlarm: true }));
		await h.meter({ sql: "DROP TRIGGER fail_publish" });
		const published = await h.call(publish); assert.equal(published.phase, "waiting", JSON.stringify(published));
		await restart();
		assert.equal(await h.meter({ readAlarm: true }), null);
		assert.equal((await h.upgrade()).status, 426);
		const engine = await h.open("?engine=2");
		assert.deepEqual([...(await engine.item({ t: "chunkGet", id: id(0, 64) })).sealed], [91]);
		assert.deepEqual([...(await engine.item({ t: "chunkGet", id: piece.id })).sealed], [109]);
		const oldText = await engine.item({ t: "version", item: id(2), rev: 1, n: 0 });
		assert.equal(oldText.t, "version"); engine.ws.close(1000);
		assert.equal((await h.call({ op: "status" })).phase, "waiting");
		assert.deepEqual(await h.call({ op: "keys", generation, after: "" }), [id(1), id(2)]);
		assert.equal(await h.call({ op: "cut", generation, id: id(1) }), "Yg==");
		assert.equal(await h.call({ op: "cut", generation, id: id(2) }), "0012");
		assert.equal(await h.call({ op: "part", generation, id: part.id }), "0012");
		assert.equal((await h.call({ op: "reclaim", generation })).error, "waiting");
		assert.equal((await h.call({ op: "done", generation, id: member.id, proof: "wrong" })).error, "member");
		const sql = (sql: string) => h.meter({ sql });
		assert.equal((await sql("SELECT count(*) n FROM entries"))[0].n, 2);
		assert.deepEqual(await sql("SELECT hex(envelope) bytes FROM history UNION ALL SELECT hex(envelope) FROM snapshot_parts"), [{ bytes: "28" }, { bytes: "29" }]);
		assert.deepEqual(await sql("SELECT reason,saved FROM engine_versions"), [{ reason: "deleted", saved: recent.recent.at }]);
		assert.equal((await h.call({ op: "done", generation, id: member.id, proof: secret })).waiting.length, 1);
		assert.equal((await h.call({ op: "gone", generation, id: id(8) })).error, "owner required");
		assert.equal((await h.call({ op: "reclaim", generation })).error, "waiting");
		assert.deepEqual((await h.admin({ op: "gone", generation, id: id(8) })).waiting, []);
		await restart();
		const [{ value: at }] = await sql("SELECT value FROM settings WHERE key='movePublishedAt'");
		const deadline = at + 30 * 86400000;
		await h.meter({ now: deadline - 1 });
		const beforeCleanup = await h.meter();
		assert.deepEqual(await h.call({ op: "reclaim", generation }), { phase: "waiting", reclaimAt: deadline });
		assert.equal((await h.meter()).writes, beforeCleanup.writes);
		assert.equal((await sql("SELECT count(*) n FROM entries"))[0].n, 2);
		assert.equal(await h.call({ op: "cut", generation, id: id(1) }), "Yg==");
		await h.meter({ now: deadline });
		for (; ;) { const r = await h.call({ op: "reclaim", generation }); if (!r.more) { assert.equal(r.phase, "finished", JSON.stringify(r)); break; } await restart(); }
		assert.deepEqual(await sql("SELECT count(*) n FROM entries"), [{ n: 0 }]);
		assert.deepEqual(await sql("SELECT hex(envelope) bytes FROM chunks"), [{ bytes: "5B" }]);
		const late = await h.open("?engine=2");
		assert.equal((await late.item({ t: "version", item: id(2), rev: 1, n: 0 })).t, "missingVersion");
		late.ws.close(1000);
	} finally { await h.close(); }
});
test("two moving vaults share the remaining daily budget, and a changed membership fences a claimant", async () => {
	const a = "http://workerd.invalid/vault/" + id(11), b = "http://workerd.invalid/vault/" + id(12);
	const h = await harness({targets:[a,b]});
	try {
		const requests = [];
		for (const target of [a, b]) {
			const p = await h.call({ op: "status" }, target), holder = id(5, 64);
			const claim = await h.call({ ...p, op: "claim", holder, clean: true, members: [], epoch: 0 }, target);
			assert.equal(claim.phase, "stage");
			requests.push({ op: "stage", holder, generation: claim.generation, batch: 0, notes: Array.from({ length: 100 }, (_, i) => note(i + 1)) });
		}
		// Exactly one hundred new notes (five rows each) and their three checkpoint/meter rows.
		const used = (await h.meter({}, a)).reported + (await h.meter({}, b)).reported;
		await h.meter({ spend: 75_000 - 503 - used }, a);
		const res = await Promise.all([h.call(requests[0]!, a), h.call(requests[1]!, b)]);
		assert.equal(res.filter(r => r.batch === 1).length, 1, JSON.stringify(res));
		assert.equal(res.filter(r => r.error === "daily reserve").length, 1);
		const peer = await h.open("", a);
		await peer.send({ t: "append", number: 0, blob: Uint8Array.of(1), recovery: new Uint8Array() }, "records");
		const status = await h.call({ op: "status" }, a);
		assert.equal((await h.call({ ...status, op: "freeze", holder: id(5, 64) }, a)).error, "claim or batch");
		peer.ws.close(1000);
	} finally { await h.close(); }
});

test("a spent reserve fences a frozen request for the day; a fresh claim takes the move over", async () => {
	const h = await harness();
	try {
		await h.restart();
		const p = await h.call({ op: "status" }), holder = id(4, 64);
		const { generation } = await h.call({ ...p, op: "claim", epoch: 0, members: [], holder, clean: true });
		const request = { ...p, holder, generation, batch: 0 };
		assert.equal((await h.call({ ...request, op: "freeze" })).phase, "frozen");
		await h.meter({ spend: 75_000 });
		assert.equal((await h.call({ ...request, op: "stage", notes: [note(1)] })).error, "daily reserve");
		// The day turns: the stale frozen request is fenced, and only the owner can hand the move to a
		// fresh claim — cancel, reclaim to idle, then a new holder with a generation of its own. The
		// restart after the clock moves also refreshes the Worker's deploy stamp for the owner's setup.
		await h.meter({ now: Date.UTC(2026, 1, 2) });
		await h.restart();
		assert.equal((await h.call({ ...request, op: "publish", count: 0, clean: true })).error, "claim or batch");
		assert.equal((await h.call({ op: "cancel", generation })).error, "owner required");
		await h.login();
		assert.equal((await h.admin({ op: "cancel", generation })).phase, "cancelled");
		for (;;) { const r = await h.admin({ op: "reclaim", generation }); assert.ok(!r.error, JSON.stringify(r)); if (!r.more) break; }
		const fresh = await h.call({ op: "status" });
		assert.equal(fresh.phase, "idle");
		const second = await h.call({ ...fresh, op: "claim", generation: fresh.generation, epoch: 0, members: [], holder: id(5, 64), clean: true });
		assert.equal(second.phase, "stage", JSON.stringify(second));
		assert.ok(second.generation !== fresh.generation, "the takeover claim has a generation of its own");
		const takeover = { ...fresh, holder: id(5, 64), generation: second.generation, batch: 0 };
		assert.equal((await h.call({ ...takeover, op: "freeze" })).phase, "frozen");
		await h.meter({ spend: 75_000 });
		assert.equal((await h.call({ ...takeover, op: "publish", count: 0, clean: true })).error, "daily reserve");
		assert.equal((await h.call({ op: "status" })).phase, "stage");
	} finally { await h.close(); }
});

test("publication age alone cannot retire a waiting device's cutover", async () => {
	const h = await harness({ fixture: "saved" });
	try {
		const pos = await h.call({ op: "status" }), holder = id(4, 64), member = { id: id(7), proof, grant: "YQ==" };
		const { generation } = await h.call({ ...pos, op: "claim", holder, epoch: 0, clean: true, members: [member] });
		const staged = await h.call({ op: "stage", holder, generation, batch: 0, notes: [note(1)] });
		const request = { ...pos, holder, generation, batch: staged.batch, parent: staged.tip };
		assert.equal((await h.call({ ...request, op: "freeze" })).phase, "frozen");
		assert.equal((await h.call({ ...request, op: "publish", count: 1, clean: true })).phase, "waiting");
		await h.meter({ now: Date.UTC(2026, 1, 1) + 30 * 86400000 });
		assert.equal((await h.call({ op: "reclaim", generation })).error, "waiting");
		assert.equal(await h.call({ op: "cut", generation, id: id(1) }), note(1).cut);
		assert.deepEqual(await h.meter({sql:"SELECT hex(envelope) payload FROM entries"}), [{payload:"2A"}]);
		assert.deepEqual((await h.call({ op:"done", generation, id:member.id, proof:secret })).waiting, []);
		assert.equal((await h.call({ op:"reclaim", generation })).more, true);
	} finally { await h.close(); }
});
