import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { MAX_MARK } from "../src/wire.ts";

test("a refused history sweep commits finished items and drains 500,000 versions across bounded save-days", async t => {
	const {outputFiles} = await build({entryPoints:[new URL("./itemsYearWorker.ts", import.meta.url).pathname],
		bundle:true, format:"esm", external:["cloudflare:workers"], write:false});
	const mf = new Miniflare(convertV4MiniflareOptions({modules:true, compatibilityDate:"2026-03-02",
		script:outputFiles[0]!.text, durableObjects:{BENCH:{className:"Bench",useSQLite:true}}}));
	t.after(() => mf.dispose());
	const call = async (action: string, day = 8) => {
		const r = await mf.dispatchFetch(`https://bench.invalid/${action}?n=10000&depth=50&day=${day}`);
		assert.ok(r.ok, action);
		return r.status === 204 ? null : r.json();
	};
	assert.equal((await call("sweepSeed")).versions, 500_000);
	await call("sweepFault");
	await call("sweep");
	const partial=await call("sweepState");
	assert.equal(partial.versions,500_000-(49+50+24));
	assert.ok(partial.firstVersion && partial.completed);
	assert.equal((await call("sweep")).writes,0);
	await call("sweepUnblock");
	assert.deepEqual(await call("sweepTyping"), {answer:"ok", writes:3});
	assert.deepEqual(await call("sweepTyping"), {answer:"ok", writes:2});

	let remaining=partial.versions, day=9;
	while (remaining>0) {
		const pass=await call("sweep",day++);
		assert.ok(pass.writes<=MAX_MARK+3,"one page of deletes, stamp and bookmark");
		remaining-=Math.min(MAX_MARK,remaining);
	}
	assert.equal((await call("sweepState")).versions,0);
	assert.equal((await call("sweep",day-1)).writes,0);
});
