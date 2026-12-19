import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { build } from "esbuild";
import type { Put } from "../src/items.ts";
import type { ItemServerFrame } from "../src/itemsCodec.ts";

// Bundle the Worker's extensionless imports like itemsHarness, without starting workerd.
const bundle = await build({
	stdin: { contents: 'export * from "./items"; export * from "./itemsWire"; export * from "./move";',
		resolveDir: new URL("../src/", import.meta.url).pathname },
	footer: { js: "//# sourceURL=history-worker.js" }, bundle: true, format: "esm", write: false,
});
const { ItemStore, VaultMove, dispatchItemFrame, encodeVersionsPage, PAGE_ROWS } = await import(
	"data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0]!.contents).toString("base64")
) as typeof import("../src/items.ts") & typeof import("../src/itemsWire.ts") & typeof import("../src/move.ts");

function memory(t: TestContext, moved = false) {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY,value); CREATE TABLE chunks(name BLOB PRIMARY KEY,envelope BLOB,uploaded_at INTEGER)");
	// SQLite supplies the transactions. Adapt only the cursor surface and workerd's BLOB representation.
	const storage = {
		sql: { exec(sql: string, ...args: SQLInputValue[]) {
			assert.ok(args.length <= 100, "Worker SQL binding limit");
			const rows = db.prepare(sql).all(...args);
			for (const row of rows) for (const [key, value] of Object.entries(row)) {
				if (value instanceof Uint8Array) row[key] = value.slice().buffer;
			}
			return { toArray: () => rows, one: () => assertOne(rows), [Symbol.iterator]: () => rows.values(),
				rowsWritten: /^(INSERT|DELETE|UPDATE)/i.test(sql) ? db.prepare("SELECT changes() AS n").get()!.n : 0 };
		} },
		transactionSync<T>(run: () => T) {
			db.exec("BEGIN");
			try { const result = run(); db.exec("COMMIT"); return result; }
			catch (error) { db.exec("ROLLBACK"); throw error; }
		},
	};
	function assertOne<T>(rows: T[]) { assert.equal(rows.length, 1); return rows[0]!; }
	let now = 100;
	const store = new ItemStore(storage, () => now, undefined, moved);
	store.init();
	return { db, store, move: new VaultMove(storage), advance(ms: number) { now += ms; } };
}

const id = (n: number) => n.toString(16).padStart(32, "0");
const tag = (n: number) => id(n).repeat(2);
const body = (n: number) => ({ head: Uint8Array.of(n >> 8, n), chunks: [] as string[] });
const put = (expect: number): Put => ({
	item: id(1), inc: id(2), op: id(expect + 3), path: tag(1), deleted: false, hold: true,
	epoch: 1, expect, keep: [], release: [], ...body(expect),
});

test("failed edits roll back the head, held bytes and conflict releases together", t => {
	const { store, db } = memory(t);
	const first = store.put({ ...put(0), keep: [body(7)] }, 1, false).changed!;
	assert.deepEqual(first.head, body(0).head);
	const edit = { ...put(1), keep: [body(8)], release: [{ rev: 1, n: 1 }] };
	const prior = store.versions(id(1), false);
	for (const [event, condition] of [
		["INSERT ON engine_versions", "NEW.n=0"], ["UPDATE ON engine_heads", "1"],
		["INSERT ON engine_versions", "NEW.n=1"], ["UPDATE ON engine_versions", "NEW.reason='resolved'"],
	]) for (const [error, reason] of [["SQLITE_FULL", "full"], ["daily write quota exceeded", "daily"], ["busy", "temporary"]]) {
		db.exec(`CREATE TEMP TRIGGER fail AFTER ${event} WHEN ${condition} BEGIN SELECT RAISE(ABORT,'${error}'); END`);
		const result = store.put(edit, 1, false);
		db.exec("DROP TRIGGER fail");
		assert.deepEqual(result.answer, { t: "refused", reason, op: edit.op, head: first });
		assert.equal(result.changed, undefined);
		assert.equal(store.cursor(), 1);
		assert.deepEqual([...store.since(0)], [first]);
		assert.deepEqual(store.versions(id(1), false), prior);
		assert.deepEqual(store.version(id(1), 1, 1, false)?.head, body(7).head);
	}
	const saved = store.put(edit, 1, false).changed!;
	assert.equal(saved.seq, 2);
	assert.deepEqual(store.put(edit, 1, false).answer, { t: "refused", reason: "rev", op: edit.op, head: saved });
	assert.deepEqual(store.version(id(1), 1, 0, false), first);
	assert.deepEqual(store.versions(id(1), false).map(v => [v.rev, v.n, v.reason]),
		[[2, 1, "clash"], [1, 1, "resolved"], [1, 0, "hold"]]);
});

for (const moved of [false, true]) test("90eb8d1 chunk batches preserve order and reject holes, moved=" + moved, t => {
	const { db, store } = memory(t, moved);
	for (let i = 0; i < 201; i++) {
		if (moved && i % 2) db.prepare("INSERT INTO chunks VALUES(unhex(?),?,0)").run(tag(i), body(i).head);
		else assert.equal(store.chunkPut(tag(i), body(i).head), "ok");
	}
	let rev = 0;
	for (const count of [99, 100, 101, 199, 200, 201]) {
		const chunks = Array.from({ length: count }, (_, i) => tag(i));
		for (const i of new Set([0, 99, 100, count - 1])) {
			if (i >= count) continue;
			const bad = chunks.with(i, tag(999));
			for (const patch of [{ chunks: bad }, { keep: [{ ...body(1), chunks: bad }] }]) {
				const { answer } = store.put({ ...put(rev), ...patch }, 1, false);
				assert.ok(answer.t === "refused" && answer.reason === "chunk");
				assert.equal(store.cursor(), rev);
			}
		}
		chunks.push(chunks[0]!);
		assert.equal(store.put({ ...put(rev++), chunks }, 1, false).answer.t, "ok");
		assert.deepEqual(store.current(id(1))?.chunks, chunks);
		assert.deepEqual(store.chunkGet(chunks[count - 1]!), body(count - 1).head);
	}
});

test("1e11c9b versions cursors resume inside a revision and across held heads", t => {
	const { store } = memory(t);
	const expected: number[][] = [];
	for (const [rev, count] of [PAGE_ROWS - 1, 1, PAGE_ROWS + 1, 2 * PAGE_ROWS].entries()) {
		const keep = Array.from({ length: count }, (_, n) => body(n + 1));
		assert.equal(store.put({ ...put(rev), keep }, 1, false).answer.t, "ok");
		if (rev) expected.push([rev, 0]);
		for (let n = 1; n <= count; n++) expected.push([rev + 1, n]);
		const seen: number[][] = [];
		let cursor = { item: id(1), rev: Number.MAX_SAFE_INTEGER, n: Number.MAX_SAFE_INTEGER };
		for (;;) {
			const frames: ItemServerFrame[] = [];
			dispatchItemFrame(store, encodeVersionsPage(cursor), {
				epoch: () => 1, recovery: false, send: f => frames.push(f), others: () => assert.fail("broadcast"),
			});
			const end = frames.pop();
			assert.ok(frames.length <= PAGE_ROWS);
			for (const frame of frames) {
				assert.equal(frame.t, "versionInfo");
				seen.push([frame.rev, frame.n]);
			}
			if (end?.t === "versionsDone") break;
			assert.equal(end?.t, "versionsMore");
			assert.ok(frames.length && seen.length < expected.length);
			assert.deepEqual([end.rev, end.n], seen.at(-1));
			cursor = { item: end.item, rev: end.rev, n: end.n };
		}
		assert.deepEqual(seen, expected.sort(([a, b], [c, d]) => c - a || d - b));
	}
});

test("066c075 cancelled Move generations stay fenced through reclaim and fresh claims", t => {
	const { move, store } = memory(t);
	const pos = { docs: 3, files: 0, membership: 1 };
	const run = (request: { op: string; [key: string]: unknown }, available = 100) =>
		move.run(request, pos, available, () => {});
	for (let generation = 1; generation <= 4; generation++) {
		const holder = tag(generation);
		run({ op: "claim", generation: generation - 1, holder, epoch: 1, members: [], clean: true, ...pos });
		const note = { item: id(1), inc: id(2), op: id(3), path: tag(1), seq: 1, deleted: false,
			sealed: "AQI=", cut: "AwQ=", chunks: [tag(5)] };
		const stage = { op: "stage", generation, holder, batch: 0, digest: tag(4),
			notes: [note], pieces: [{ id: tag(5), sealed: "BQY=" }] };
		for (const collision of [{ seq: 2 }, { path: tag(2) }]) {
			assert.throws(() => run({ ...stage, notes: [note, { ...note, item: id(2), ...collision }] }), /UNIQUE/);
			assert.equal(store.cursor(), 0);
			assert.equal(store.chunkGet(tag(5)), undefined);
			assert.equal(move.state().next, 0);
		}
		run(stage);
		const publish = { ...pos, op: "publish", generation, holder, batch: 1, parent: stage.digest, count: 1, clean: true };
		run({ ...publish, op: "freeze" });
		const frozen = move.state();
		for (let stale = 0; stale < generation; stale++) {
			assert.throws(() => run({ ...publish, generation: stale }), /generation/);
		}
		for (const mismatch of [{ docs: 2 }, { files: 1 }, { clean: false }, { count: 0 }, { batch: 0 }]) {
			assert.throws(() => run({ ...publish, ...mismatch }), /position|inventory|claim or batch/);
		}
		assert.deepEqual(move.state(), frozen);
		if (generation === 4) {
			run(publish);
			assert.equal(move.state().phase, "waiting");
			assert.deepEqual(new Uint8Array(move.read({ op: "cut", generation, id: note.item })), Uint8Array.of(3, 4));
			assert.deepEqual(store.current(note.item)?.head, Uint8Array.of(1, 2));
			assert.deepEqual(store.chunkGet(tag(5)), Uint8Array.of(5, 6));
			assert.throws(() => run({ op: "cancel", generation }), /published/);
		} else {
			run({ op: "cancel", generation });
			for (let i = 0; i < 5 && move.state().phase === "cancelled"; i++) run({ op: "reclaim", generation }, 7);
			assert.equal(move.state().phase, "idle");
			assert.equal(store.cursor(), 0);
			assert.equal(store.chunkGet(tag(5)), undefined);
		}
	}
});

test("only exact snapshot references protect expired history and its chunks across save-day sweeps", t => {
	const day = 86_400_000;
	for (const recovery of [false, true]) for (let mask = 0; mask < 8; mask++) {
		const { store, advance } = memory(t);
		const items = [1, 2, 3];
		const pinned = (i: number) => !!(mask & (1 << (i - 1)));
		for (const i of items) {
			assert.equal(store.chunkPut(tag(i), body(i).head), "ok");
			assert.equal(store.put({ ...put(0), item: id(i), path: tag(i), chunks: [tag(i)], head: body(i).head },
				1, recovery).answer.t, "ok");
		}
		const refs = items.filter(pinned).reverse().map(i => ({ item: id(i), rev: 1 }));
		const snapshot = { id: id(8), epoch: 1, names: body(8).head, chunks: [], refs };
		if (refs.length) assert.equal(store.snapshotPut(snapshot, 1), "ok");
		for (const i of items) for (const rev of [1, 2]) {
			assert.equal(store.put({ ...put(rev), item: id(i), path: tag(i), head: body(i + rev).head }, 1, recovery).answer.t, "ok");
		}
		advance((recovery ? 30 : 7) * day - 1);
		for (const i of items) assert.deepEqual(store.version(id(i), 1, 0, recovery)?.head, body(i).head);
		advance(1);
		for (const sweep of [false, true]) {
			if (sweep) store.afterSave(recovery);
			for (const i of items) {
				assert.equal(store.version(id(i), 2, 0, recovery), undefined);
				assert.deepEqual(store.version(id(i), 1, 0, recovery)?.head, pinned(i) ? body(i).head : undefined);
				assert.deepEqual(store.chunkGet(tag(i)), !sweep || recovery || pinned(i) ? body(i).head : undefined);
				assert.deepEqual(store.current(id(i))?.head, body(i + 2).head);
			}
		}
		store.snapshotDelete(snapshot.id);
		advance(day);
		store.afterSave(false);
		for (const i of items) {
			assert.equal(store.version(id(i), 1, 0, false), undefined);
			assert.equal(store.chunkGet(tag(i)), undefined);
		}
	}
});
