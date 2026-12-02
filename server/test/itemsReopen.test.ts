// Restart the actual Durable Object on its saved database between admission and catalog discovery.
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { encodeClient } from "../src/wire.ts";

test("an engine vault reopens its clash index and usage counters after a cold start", async t => {
    const bundle = async (file: string) => (await build({entryPoints:[new URL(file, import.meta.url).pathname],
        bundle:true,format:"esm",external:["cloudflare:workers"],write:false})).outputFiles[0]!.text;
    const source=await bundle("./itemsVaultBenchWorker.ts");
    const options=(script:string)=>convertV4MiniflareOptions({modules:true,compatibilityDate:"2026-03-02",script,
        durableObjects:{BENCH:{className:"Bench",useSQLite:true},OWNER:{className:"Owner",useSQLite:true}}});
    const {encodeClashPage,decodeItemServer}=await import("data:text/javascript;base64,"+Buffer.from(await bundle("../src/itemsCodec.ts")).toString("base64"));
    const item="0".repeat(32), token=new Uint8Array(32);
    const mf=new Miniflare(options(source));
    t.after(()=>mf.dispose());
    for(const create of [true,false]){
        if (!create) await mf.setOptions(options(source+"\n// restart"));
        const response=await mf.dispatchFetch("http://test.invalid/vault/"+item+"?engine=2",{headers:{Upgrade:"websocket"}});
        assert.equal(response.status,101);
        const ws=response.webSocket!;
        ws.accept();
        const result=new Promise<Uint8Array>((resolve,reject)=>{
            ws.addEventListener("message",e=>resolve(new Uint8Array(e.data as ArrayBuffer)),{once:true});
            ws.addEventListener("close",e=>reject(Error("catalog connection closed, create="+create+" code="+e.code+" "+e.reason)),{once:true});
        });
        ws.send(encodeClient({t:"hello",token,owner:create ? token : undefined}));
        ws.send(encodeClashPage({item,rev:0,n:0}));
        assert.equal(decodeItemServer(await result).t,"versionsDone");
        ws.close(1000);
        const probe=await mf.dispatchFetch("http://test.invalid/",{method:"POST",body:JSON.stringify({legacyAlarm:create})});
        const {alarm}=await probe.json() as {alarm:number|null};
        assert.ok(alarm,"opening an engine vault must not touch its inherited alarm");
    }
});
