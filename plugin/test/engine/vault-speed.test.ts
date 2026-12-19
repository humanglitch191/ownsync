import "fake-indexeddb/auto";
import "../sim.ts";
import assert from "node:assert/strict";
import test,{type TestContext} from "node:test";
import {ClientDatabase} from "../../src/engine/client/database.ts";
import {OpenBudget} from "../../src/engine/client/seal.ts";
import {VaultClient} from "../../src/engine/client/vault.ts";
import type {VaultKeys} from "../../src/keys";

class CountedDatabase extends ClientDatabase {
    scans:string[]=[];
    onScan?:(prefix:string)=>void;
    async keys(prefix:string,...page:[limit?:number,after?:string]){
        this.scans.push(prefix);
        this.onScan?.(prefix);
        return super.keys(prefix,...page);
    }
}

class CountedClient extends VaultClient {
    queued=0;
    serialize<T>(item:string,action:()=>Promise<T>){
        this.queued++;
        return super.serialize(item,action);
    }
}

const id=(n:number)=>n.toString(16).padStart(32,"0");
const benchmark=process.env.OWNSYNC_VAULT_BENCH==="1";

async function settledVault(t:TestContext,count:number,expectedWrite?:string){
    const db=new CountedDatabase(crypto.randomUUID());
    const keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>new Uint8Array(32),state:{}} as unknown as VaultKeys;
    const problems:unknown[]=[];
    const texts=new Map<string,string>();
    const v=new CountedClient("",keys,db,{
        status(){},problem(_,e){problems.push(e)},
        async attach(h){
            const disk=String(h.content);
            texts.set(h.item,disk);
            return {disk,adapter:{sample:()=>({value:texts.get(h.item)!,generation:0,diskGeneration:0}),
                prepare(){},alternatePath:()=>h.path!,install(q){
                    assert.equal(q.target,expectedWrite);
                    texts.set(h.item,String(q.target));
                    return "installed";
                }},
                merge:()=>assert.fail("unexpected merge")};
        }
    },"bench",new OpenBudget(100000));
    t.after(async()=>{v.disconnect();await db.close()});
    for(let i=1;i<=count;i++){
        const item=id(i),inc=id(count+i);
        const base={...v["initial"](item,inc,"note"),rev:1,op:id(count*2+i),
            deleted:false,path:`notes/${i}.md`,content:`Settled note ${i}`};
        await db.update("item/"+JSON.stringify([v.codec.vault,item,inc]),
            ()=>({put:{base,pins:[],writer:id(0)},result:undefined}));
    }
    const passes=t.mock.method(v,"syncPass");
    async function reconnect(){
        v["changeStatus"]("connecting");
        v["changeStatus"]("synced");
        await passes.mock.calls[passes.mock.callCount()-1]!.result;
        await v.settled();
    }
    await reconnect();
    assert.equal(v["sessions"].size,count);
    assert.equal(v["touchedItems"].size,0);
    assert.deepEqual(problems,[]);
    return {v,db,texts,problems,reconnect,passes};
}

// Exercise the actual first pass, then measure the same syncPass + settled
// boundary on a quiet, reconnected client. Timing is diagnostic only.
for(const count of benchmark?[3000]:[0,1,17,128])
test(`idle reconnect schedules no item work across ${count} notes`,async t=>{
    const {v,db,problems,reconnect}=await settledVault(t,count);
    await reconnect(); // warm up
    db.scans=[];v.queued=0;
    const times:number[]=[];
    for(let i=0;i<(benchmark?21:1);i++){
        const start=performance.now();
        await reconnect();
        times.push(performance.now()-start);
    }
    assert.deepEqual(problems,[]);
    if(benchmark){
        times.sort((a,b)=>a-b);
        console.log({count,medianMs:times[10],passes:times.length,queued:v.queued,scans:db.scans.length});
    }
    assert.equal(v.queued,0);
    assert.deepEqual(db.scans, times.flatMap(()=>[v["prefix"]+"in/",v["prefix"]+"snapshot/"]));
});

for(const when of ["catching up","offline","in/","snapshot/"] as const)
test(`recovery applies a receipt committed during a scan (${when})`,async t=>{
    const {v,db,texts,problems}=await settledVault(t,1,"remote edit");
    const item=id(1),local=await v.item(item);
    const head={...(await local.state()).base,rev:2,op:id(4),content:"remote edit"};
    const frame={t:"item" as const,seq:2,rev:2,at:0,...await v.codec.put({
        head,item,inc:head.incarnation,op:head.op,epoch:0,expect:1,path:head.path,deleted:false,
        hold:false,keep:[],release:[],chunks:[]},()=>assert.fail("inline text"))};
    const startUnsynced=when==="catching up" || when==="offline";
    if(startUnsynced)v["changeStatus"](when);
    const read=db.keys.bind(db);
    db.keys=async (prefix,...page)=>{
        const captured=await read(prefix,...page);
        if(startUnsynced || prefix===v["prefix"]+when){
            db.keys=read;
            if(!startUnsynced)v["changeStatus"]("catching up");
            // This write cannot appear in the captured result. During catch-up
            // receive only persists it, so this sweep must discover it itself.
            await v["receive"](frame);
        }
        return captured;
    };
    await v.resumePending();
    await v.settled();
    assert.deepEqual(problems,[]);
    assert.equal((await local.state()).base.op,head.op);
    assert.equal(texts.get(item),head.content);
    assert.deepEqual(await db.keys(v["prefix"]+"in/"),[]);
});

test("leaving and reentering synced during a scan invalidates the original shortcut",async t=>{
    const {v,db,passes}=await settledVault(t,1);
    db.scans=[];
    db.onScan=()=>{
        db.onScan=undefined;
        v["changeStatus"]("catching up");
        v["changeStatus"]("synced");
    };
    await v.resumePending();
    await passes.mock.calls[passes.mock.callCount()-1]!.result;
    await v.settled();
    assert.ok(db.scans.some(prefix=>prefix.startsWith("item/")));
});

for(const delay of ["open","close","flush"])
test(`a newer layout wins during a delayed ${delay} and every close flushes`,async t=>{
    const {v,problems}=await settledVault(t,3);
    const [a,b,c]=[id(1),id(2),id(3)] as const;
    const closing=delay!=="open";
    v.relay=async()=>true;
    if(closing)await v.focusItems(new Set([a,b]));
    let release!:()=>void,started!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve});
    const waiting=new Promise<void>(resolve=>{started=resolve});
    const pause=async()=>{started();await gate};
    const flushed:string[]=[],flush=v.flush.bind(v);
    v.flush=async item=>{
        flushed.push(item);
        if(delay==="flush" && item===a)await pause();
        await flush(item);
    };
    v.relay=async item=>{
        if(delay!=="flush" && item===a)await pause();
        return true;
    };
    const older=v.focusItems(closing?new Set([c]):new Set([a,c]));
    await waiting;
    const latest=closing?new Set([b]):new Set([a]);
    await v.focusItems(latest);
    release();await older;
    assert.deepEqual(v["focused"],latest);
    assert.deepEqual(flushed,closing?[a]:[]);
    assert.deepEqual(problems,[]);
});

test("a clean tab close leaves subsequent reconnects idle",async t=>{
    const {v,db,problems,reconnect}=await settledVault(t,128);
    v.relay=async()=>true;
    await v.focusItems(new Set([id(1)]));
    await v.focusItems(new Set());
    await v.settled();
    assert.equal(v["touchedItems"].size,0);
    db.scans=[];v.queued=0;
    for(let i=0;i<3;i++)await reconnect();
    assert.equal(v.queued,0);
    assert.equal(db.scans.length,6);
    assert.deepEqual(problems,[]);
});

test("a close still flushes a pending edit when presence fails",async t=>{
    const {v,texts,reconnect}=await settledVault(t,1);
    const item=id(1),local=await v.item(item);
    v.relay=async()=>true;
    await v.focusItems(new Set([item]));
    texts.set(item,"last edit");
    await local.diskSaved("last edit",local.captureDiskSave());
    v.relay=async()=>{throw Error("presence failed")};
    v.connection.send=()=>false;
    await assert.rejects(v.focusItems(new Set()),/presence failed/);
    const attempt=await local.enqueue();
    assert.equal(attempt?.head.content,"last edit");
    assert.ok(v["touchedItems"].has(item));
    const sent:string[]=[];
    v.connection.send=f=>{if(f.t==="put")sent.push(f.op);return true};
    await reconnect();
    assert.deepEqual(sent,[attempt!.op]);
});

test("a clean close cannot retire another incarnation's work",async t=>{
    const {v,db}=await settledVault(t,1);
    const item=id(1),inc=id(10),local=await v.item(item);
    const base={...(await local.state()).base,incarnation:inc,path:"sibling.md"};
    const key="item/"+JSON.stringify([v.codec.vault,item,inc]);
    await db.update(key,()=>({put:{base,pins:[],writer:id(11),dirty:true,mine:"unsaved"},result:undefined}));
    v.relay=async()=>true;
    await v.focusItems(new Set([item]));
    await v.focusItems(new Set());
    assert.ok(v["touchedItems"].has(item));
    assert.equal((await v["storedState"](item,key))?.mine,"unsaved");
});

for(const [when,scan] of [["before recovery",""],["during the inbox scan","in/"],["during the snapshot scan","snapshot/"]] as const)
test(`recovery retries a save queued ${when}`,async t=>{
    const {v,db,texts,problems}=await settledVault(t,1);
    const item=id(1),local=await v.item(item),puts:string[]=[];
    texts.set(item,"typed");
    await local.diskSaved("typed",local.captureDiskSave());
    v.connection.send=f=>{
        assert.equal(f.t,"put");
        puts.push(f.op);
        return puts.length>1; // The host flush cannot dispatch. Recovery must retry.
    };
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve});
    let flush:Promise<void>|undefined;
    const queue=()=>{
        db.onScan=undefined;
        void v.serialize(item,()=>gate);
        flush=v.flush(item); // The mark is inside this queued callback.
    };
    if(!scan)queue();
    else db.onScan=prefix=>{if(prefix===v["prefix"]+scan)queue()};
    try{await v.syncPass()}finally{release()}
    await flush;
    await v.settled();
    assert.deepEqual(problems,[]);
    assert.equal(puts.length,2);
    assert.equal(puts[0],puts[1]);
});

test("an idle reconnect still retries a durable snapshot deletion after a scan failure",async t=>{
    const {v,db,problems,reconnect}=await settledVault(t,1);
    const key=v["prefix"]+"snapshot/";
    v.connection.send=()=>false;
    await assert.rejects(v.snapshotDelete(id(5)),/Connection unavailable/);
    await v.settled();
    db.onScan=prefix=>{if(prefix===key)throw Error("scan failed")};
    await assert.rejects(v.syncPass(),/scan failed/);
    db.onScan=undefined;
    assert.deepEqual(await db.keys(key),[key+id(5)]);
    v.connection.send=f=>{
        assert.deepEqual(f,{t:"snapshotDelete",id:id(5)});
        queueMicrotask(()=>void v["receive"]({t:"snapshotAnswer",id:id(5),reason:"ok"}));
        return true;
    };
    await reconnect();
    assert.deepEqual(await db.keys(key),[]);
    assert.deepEqual(problems,[]);
});
