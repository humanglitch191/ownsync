import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { benchHarness } from "./itemsHarness.ts";

test("a shared chunk skips the daily mark, then an uncovered upload expires on schedule", async t => {
	const script = (await build({
		stdin: { resolveDir: new URL("../src/", import.meta.url).pathname, contents: `
			import { DurableObject } from "cloudflare:workers";
			import { ItemStore } from "./items";
			import { CHUNK_GRACE, DAY } from "./itemsHistory";
			export class Bench extends DurableObject {
				fetch() {
					const sql = this.ctx.storage.sql;
					sql.exec("CREATE TABLE settings(key TEXT PRIMARY KEY,value)");
					let now = 0, reads = 0;
					const store = new ItemStore(this.ctx.storage, () => now, r => { reads += r; });
					store.init();
					const id = (i, width = 32) => i.toString(16).padStart(width, "0");
					const shared = id(1,64), upload = id(2,64), body = Uint8Array.of(1);
					if (store.chunkPut(shared, body) !== "ok") throw Error("seed chunk");
					for (let i = 1; i <= 1000; i++) {
						const put = { item:id(i), inc:id(i), op:id(i), path:id(i,64), expect:0,
							epoch:1, deleted:false, hold:false, head:body, chunks:[shared], keep:[], release:[] };
						if (store.put(put,1,false).answer.t !== "ok") throw Error("seed head");
					}
					now = CHUNK_GRACE + 1;
					reads = 0;
					store.afterSave(false);
					const dailyReads = reads;
					const stamp = sql.exec("SELECT value FROM settings WHERE key='enginePrune'").one().value;
					if (store.chunkPut(upload, body) !== "ok") throw Error("seed upload");
					now += CHUNK_GRACE;
					store.afterSave(false);
					const atBoundary = !!store.chunkGet(upload);
					now += DAY;
					store.afterSave(false);
					return Response.json({dailyReads, stamped:stamp === CHUNK_GRACE + 1,
						atBoundary, expired:!store.chunkGet(upload), shared:!!store.chunkGet(shared)});
				}
			}
			export default {fetch(req,env){return env.BENCH.getByName("vault").fetch(req)}};
		` },
		bundle: true, format: "esm", external: ["cloudflare:workers"], write: false,
	})).outputFiles[0]!.text;
	const { mf } = await benchHarness({ script }, { durableObjects: { BENCH: {className:"Bench",useSQLite:true} } });
	t.after(() => mf.dispose());
	const response = await mf.dispatchFetch("https://bench.invalid/");
	assert.equal(response.status, 200, await response.clone().text());
	const { dailyReads, ...state } = await response.json() as {
		dailyReads:number; stamped:boolean; atBoundary:boolean; expired:boolean; shared:boolean;
	};
	assert.deepEqual(state, {stamped:true, atBoundary:true, expired:true, shared:true});
	t.diagnostic(`Daily cleanup read ${dailyReads} rows with 1,000 heads and one shared chunk.`);
	assert.ok(dailyReads < 32, "daily cleanup should read a bounded number of rows for this vault");
});
