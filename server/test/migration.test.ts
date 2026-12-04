// The pre-table upgrade path (the blocker fix): the tagged 0.2.6 plugin completes a vault's attachment-
// table migration with exactly three frames — migrationEstimate, stagePart, genesis — which the 0.2.13
// write gate exempts from the Option A refusal, because they are the sanctioned one-time migration path,
// not ordinary legacy sync writes. The vault here is seeded from the RAW fixtures/move-0.2.6/empty.sql:
// pre-table by default, unlike the move-wire harness's copy, which appends the attachmentTable marker.
// The frame sequence is the one server/test/fixtures/move-0.2.6/generate.ts recorded from the shipped
// 0.2.6 worker, so this is the old client's own wire behavior against the production 0.2.13 Worker.
import test from "node:test";
import assert from "node:assert/strict";
import { harness } from "./moveHarness.ts";
import { genesisWrites, packGenesis } from "../src/wire.ts";

test("a 0.2.6 client migrates a raw pre-table fixture vault through the exempted frames", { timeout: 60_000 }, async () => {
	const h = await harness({ fixture: "empty" });
	try {
		// The raw fixture is pre-table: no marker, and the first session is told so.
		assert.deepEqual(await h.meter({ sql: "SELECT count(*) n FROM settings WHERE key='attachmentTable'" }), [{ n: 0 }]);
		const a = await h.open();
		assert.deepEqual(await a.send({ t: "table" }, "format"), { t: "format", table: false });
		// The 0.2.6 sequence for an empty vault: estimate, then genesis of zero rows.
		assert.deepEqual(await a.send({ t: "migrationEstimate", writes: genesisWrites(0, 0, 0) }, "migrationBudget"), { t: "migrationBudget", allowed: true });
		assert.deepEqual(await a.send({ t: "genesis", base: 0, rows: 0 }, "format"), { t: "format", table: true });
		assert.deepEqual(await h.meter({ sql: "SELECT value FROM settings WHERE key='attachmentTable'" }), [{ value: 1 }]);
		// A returning device finds the vault migrated, and the kept since reader serves the (empty) table.
		const b = await h.open();
		assert.deepEqual(await b.send({ t: "table" }, "format"), { t: "format", table: true });
		assert.deepEqual(await b.send({ t: "since", after: 0 }, "tableSynced"), { t: "tableSynced", seq: 0 });
		// Ordinary legacy sync stays refused (ruling Option A): a publish still closes update-needed.
		await assert.rejects(b.send({ t: "publish", doc: new Uint8Array(16), id: 1, envelope: Uint8Array.of(1) }, "ack"), /closed 4005/);
		a.ws.close(1000); b.ws.close(1000);
	} finally { await h.close(); }
});

test("a 0.2.6 client stages a one-row migration and the vault serves the row after", { timeout: 60_000 }, async () => {
	const h = await harness({ fixture: "empty" });
	try {
		const a = await h.open();
		assert.deepEqual(await a.send({ t: "table" }, "format"), { t: "format", table: false });
		// One attachment row, packed the way the 0.2.6 client packs staged parts.
		const row = { file: new Uint8Array(16).fill(1), version: null, pathkey: new Uint8Array(32).fill(2), seq: 1, deleted: null, record: new Uint8Array(113).fill(3) };
		const frames = [{ t: "stageRow" as const, row, expectedChunks: null }];
		const parts = await Array.fromAsync(packGenesis(frames));
		const writes = genesisWrites(1, 0, parts.length);
		assert.deepEqual(await a.send({ t: "migrationEstimate", writes }, "migrationBudget"), { t: "migrationBudget", allowed: true });
		for (const [i, part] of parts.entries())
			assert.deepEqual(await a.send({ t: "stagePart", part: i + 1, data: part! }, "stagedPart"), { t: "stagedPart", seq: i + 1 });
		assert.deepEqual(await a.send({ t: "genesis", base: 0, rows: 1 }, "format"), { t: "format", table: true });
		assert.deepEqual(await h.meter({ sql: "SELECT count(*) n FROM attachments" }), [{ n: 1 }]);
		const b = await h.open();
		assert.deepEqual(await b.send({ t: "table" }, "format"), { t: "format", table: true });
		const since = await b.send({ t: "since", after: 0 }, "row");
		assert.deepEqual(since.row, { file: new Uint8Array(16).fill(1), version: null, pathkey: new Uint8Array(32).fill(2), record: new Uint8Array(113).fill(3), deleted: null, seq: 1 });
		// The reader resumes from the row it got, as the 0.2.6 client does from its cursor.
		assert.deepEqual(await b.send({ t: "since", after: 1 }, "tableSynced"), { t: "tableSynced", seq: 1 });
		a.ws.close(1000); b.ws.close(1000);
	} finally { await h.close(); }
});
