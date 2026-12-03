// Restart the actual Durable Object on its saved database between admission and catalog discovery.
import assert from "node:assert/strict";
import test from "node:test";
import { encodeClient } from "../src/wire.ts";
import { benchHarness } from "./itemsHarness.ts";

test("an engine vault reopens its clash index and usage counters after a cold start", async t => {
    const item="0".repeat(32), token=new Uint8Array(32);
    const bench=await benchHarness({entry: "./itemsVaultBenchWorker.ts"});
    t.after(()=>bench.mf.dispose());
    for(const create of [true,false]){
        if (!create) await bench.restart(bench.source+"\n// restart");
        const {ws,next}=await bench.session("http://test.invalid/vault/"+item+"?engine=2");
        ws.send(encodeClient({t:"hello",token,owner:create ? token : undefined}));
        ws.send(bench.codec.encodeClashPage({item,rev:0,n:0}));
        assert.equal((await next()).t,"versionsDone");
        ws.close(1000);
        const probe=await bench.mf.dispatchFetch("http://test.invalid/",{method:"POST",body:JSON.stringify({legacyAlarm:create})});
        const {alarm}=await probe.json() as {alarm:number|null};
        assert.ok(alarm,"opening an engine vault must not touch its inherited alarm");
    }
});
