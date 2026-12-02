// Metering is advisory. Exercise the production Vault with its usage flush unavailable.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { encodeClient } from "../src/wire.ts";
import type { ItemClientFrame, ItemServerFrame } from "../src/itemsCodec.ts";

type Reply = ItemServerFrame | { t: "close"; code: number; reason: string };

test("a failed usage flush neither refuses a save nor closes a read", {timeout: 20000}, async t => {
	const bundle = async (file: string) => (await build({entryPoints:[new URL(file,import.meta.url).pathname],
		bundle:true,format:"esm",external:["cloudflare:workers"],write:false})).outputFiles[0]!.text;
	const mf = new Miniflare(convertV4MiniflareOptions({modules:true,compatibilityDate:"2026-03-02",
		script:await bundle("./itemsVaultBenchWorker.ts"),durableObjects:{BENCH:{className:"Bench",useSQLite:true},OWNER:{className:"Owner",useSQLite:true}}}));
	t.after(()=>mf.dispose());
	const {encodeItemClient,decodeItemServer} = await import("data:text/javascript;base64,"+Buffer.from(await bundle("../src/itemsCodec.ts")).toString("base64"));
	const item = "1".repeat(32), tag = item+item, bytes = Uint8Array.of(1);
	const url = "http://bench.invalid/vault/"+item;
	const put: ItemClientFrame = {t:"put",op:item,item,inc:item,expect:0,epoch:0,path:tag,deleted:false,hold:false,head:bytes,chunks:[],keep:[],release:[]};
	let now=Date.now();
	const meter = (fault?:string) => mf.dispatchFetch(url,{method:"POST",body:JSON.stringify({now:now+=120000,fault})});
	const session = async () => {
		const ws=(await mf.dispatchFetch(url+"?engine=2",{headers:{Upgrade:"websocket"}})).webSocket!;
		ws.accept();
		const next=()=>new Promise<Reply>(resolve=>{
			const clean=()=>{ws.removeEventListener("message",message);ws.removeEventListener("close",close);};
			const message=(e:MessageEvent)=>{clean();resolve(decodeItemServer(new Uint8Array(e.data)));};
			const close=(e:CloseEvent)=>{clean();resolve({t:"close",code:e.code,reason:e.reason});};
			ws.addEventListener("message",message);ws.addEventListener("close",close);
		});
		const ready=next();
		ws.send(encodeClient({t:"hello",token:new Uint8Array(32),owner:new Uint8Array(32)}));
		ws.send(encodeItemClient({t:"since",seq:0}));
		assert.equal((await ready).t,"done");
		return {ws,next};
	};
	// SQLITE_FULL is Cloudflare's documented DO capacity error. The daily text is simulated.
	// The unknown case executes a missing-table query and propagates workerd's own SQL exception.
	const {ws,next}=await session();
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
