// Metering is advisory. Exercise the production Vault with its usage flush unavailable.
import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeClient } from "../src/wire.ts";
import type { ItemClientFrame } from "../src/itemsCodec.ts";
import { benchHarness } from "./itemsHarness.ts";

test("a failed usage flush neither refuses a save nor closes a read", {timeout: 20000}, async t => {
	const {mf, codec: {encodeItemClient}, session} = await benchHarness({entry: "./itemsVaultBenchWorker.ts"});
	t.after(()=>mf.dispose());
	const item = "1".repeat(32), tag = item+item, bytes = Uint8Array.of(1);
	const url = "http://bench.invalid/vault/"+item;
	const put: ItemClientFrame = {t:"put",op:item,item,inc:item,expect:0,epoch:0,path:tag,deleted:false,hold:false,head:bytes,chunks:[],keep:[],release:[]};
	let now=Date.now();
	const meter = (fault?:string) => mf.dispatchFetch(url,{method:"POST",body:JSON.stringify({now:now+=120000,fault})});
	const open = async () => {
		const {ws,next} = await session(url+"?engine=2");
		const ready = next();
		ws.send(encodeClient({t:"hello",token:new Uint8Array(32),owner:new Uint8Array(32)}));
		ws.send(encodeItemClient({t:"since",seq:0}));
		assert.equal((await ready).t,"done");
		return {ws,next};
	};
	// SQLITE_FULL is Cloudflare's documented DO capacity error. The daily text is simulated.
	// The unknown case executes a missing-table query and propagates workerd's own SQL exception.
	const {ws,next}=await open();
	try {
		let rev=0;
		for (const fault of ["database or disk is full: SQLITE_FULL","daily row write limit exceeded","unknown"]) {
			await meter(fault);
			const saved=next();
			ws.send(encodeItemClient({...put,expect:rev,op:(rev+1).toString(16).padStart(32,"0")}));
			assert.equal((await saved).t,"ok",fault);
			await meter(fault);
			const read=next();
			ws.send(encodeItemClient({t:"version",item,rev:++rev,n:0}));
			const f=await read;
			assert.ok(f.t==="version" && f.rev===rev,fault);
		}
	} finally {ws.close(1000);}
});
