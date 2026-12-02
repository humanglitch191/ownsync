// Maintainers only. From server/: node test/fixtures/move-0.2.6/generate.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harness, id, token } from "../../moveHarness.ts";
import { encodeClient, genesisWrites } from "../../../src/wire.ts";

const revision = "f7ee4106034d191322233427cc3117f21a4205a0";
const dir = mkdtempSync(join(tmpdir(), "ownsync-shipped-"));
const write = (file: string, contents: string) => writeFileSync(new URL(file, import.meta.url), contents);
const worker = () => harness({legacySource:join(dir,"server/src/index.ts")});

async function recordVault() {
	const h = await worker();
	try {
		const peer = await h.open(), doc = new Uint8Array(16);
		const schema: {type:string; name:string; sql:string}[] = await h.meter({
			sql:"SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY rowid"
		});
		write("schema.sql", schema.map(row => row.sql + ";").join("\n") + "\n");
		// SQLite quote() preserves the type and exact bytes of every user column.
		async function dump(name: string) {
			const lines: string[] = [];
			for (const table of schema.filter(row => row.type === "table")) {
				const columns: {name:string}[] = await h.meter({sql:`PRAGMA table_info("${table.name}")`});
				const values = columns.map(c => `quote("${c.name}")`).join(" || ',' || ");
				const rows: {v:string}[] = await h.meter({sql:`SELECT ${values} AS v FROM "${table.name}" ORDER BY v`});
				for (const {v} of rows) lines.push(`INSERT INTO "${table.name}" VALUES(${v});`);
			}
			write(name, lines.join("\n") + "\n");
		}
		await dump("empty.sql");
		assert.equal((await h.post("history", doc, Uint8Array.of(40))).status, 200);
		assert.equal((await h.post("snapshot", doc, Uint8Array.of(0,0,0,1,41))).status, 200);
		await peer.send({t:"put",name:token,envelope:Uint8Array.of(91)},"stored");
		await peer.send({t:"publish",doc,id:1,envelope:Uint8Array.of(42)},"ack");
		const closed = new Promise(resolve => peer.ws.addEventListener("close",resolve,{once:true}));
		peer.ws.close(1000); await closed;
		await dump("saved.sql");
	} finally { await h.close(); }
}

async function recordDays() {
	const days = [];
	const start = Date.UTC(2026, 1, 2);
	const bytes = (n: number, len: number) => Buffer.from(id(n, len * 2), "hex");
	for (const attachments of [false, true]) {
		const h = await worker();
		try {
			const a = await h.open(), doc = bytes(1, 16);
			await a.send({ t: "table" }, "format");
			await a.send({ t: "migrationEstimate", writes: genesisWrites(0, 0, 0) }, "migrationBudget");
			await a.send({ t: "genesis", rows: 0, base: 0 }, "format");
			const b = await h.open(); await b.send({ t: "table" }, "format");
			await b.send({ t: "subscribe", after: 0 }, "synced");
			await b.send({ t: "since", after: 0 }, "tableSynced");
			await h.meter({ now: start, reset: true, step: 3000 });
			for (let i = 1; i <= 4800; i++) {
				const ack = await a.send({ t: "publish", doc, id: i, envelope: Uint8Array.of(1) }, "ack");
				if (i % 50 === 0) a.ws.send(encodeClient({ t: "snapshot", doc, base: ack.seq, envelope: Uint8Array.of(1) }));
				if (attachments && i % 10 === 0) {
					const f = bytes(i, 16), chunk = bytes(i, 32), record = Uint8Array.of(1);
					await a.send({ t: "vput", tag: chunk, name: chunk, envelope: new Uint8Array(32 * 1024) }, "stored");
					await a.send({ t: "set", base: null, version: chunk, req: f, file: f, pathkey: chunk, expectedChunks: 1, record }, "ok");
					await a.send({ t: "forget", req: f }, "forgotten");
				}
			}
			await a.send({ t: "fetch", from: 0 }, "records");
			for (const p of [a, b]) { const done = new Promise(res => p.ws.addEventListener("close", res, { once: true })); p.ws.close(1000); await done; }
			days.push({ legacyTyping: 4800, snapshots: 96, attachments: attachments ? 480 : 0, ...await h.meter() });
		} finally { await h.close(); }
	}
	write("workloads.json",JSON.stringify(days,null,2)+"\n");
}

try {
	execFileSync("tar",["-x","-C",dir],{input:execFileSync("git",["-C","..","archive",revision,"server/src"])});
	await recordVault();
	await recordDays();
} finally { rmSync(dir,{recursive:true,force:true}); }
