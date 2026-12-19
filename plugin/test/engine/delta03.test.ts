import "fake-indexeddb/auto";
import {memoryPorts} from "../sim.ts";
import {readFileSync} from "node:fs";
import * as P from "../../../protocol/ownsync.ts";
import {VaultClient} from "../../src/engine/client/vault.ts";
import {ClientDatabase} from "../../src/engine/client/database.ts";
import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {DatabaseSync, type SQLInputValue} from "node:sqlite";
import {createJiti} from "jiti";
import {VaultKeys} from "../../src/keys";
import {ItemSeal, OpenBudget, type Opened} from "../../src/engine/client/seal.ts";
import {applyNoteSplice, escapedNoteBytes, MAX_EDIT_UNITS, noteSplice} from "../../src/engine/client/noteSplice.ts";
import {decodeClient,encodeServer} from "../../../server/src/wire.ts";
import {decodeItemClient,encodeItemClient,encodeItemServer,decodeItemServer,isItemClientFrame,type Head,type ItemServerFrame,
    type Put as WirePut} from "../../../server/src/itemsCodec.ts";

const id = () => randomBytes(16).toString("hex");
const MiB = 1024 * 1024;
const markdown = ("## Section\r\n\r\n- entry with a [link](page.md) and an inline `code` span.\n\n")
    .repeat(16000).slice(0,MiB);
const middle = (s:string,insert:string) => s.slice(0,MiB/2) + insert + s.slice(MiB/2);
const frozen = (h:Opened,keep:Opened[]=[]) => ({head:h, expect:h.rev-1, inc:h.incarnation, item:h.item,
    epoch:h.epoch, path:h.path, op:h.op, deleted:h.deleted, hold:false, keep, release:[], chunks:[]});

function rig(t:TestContext, vaultKeys?:VaultKeys) {
    const db = new DatabaseSync(":memory:");
    t.after(()=>db.close());
    db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY,value)");
    const jiti = createJiti(import.meta.url);
    const {ItemStore} = jiti("../../../server/src/items.ts");
    const {dispatchItemFrame} = jiti("../../../server/src/itemsWire.ts");
    const store = new ItemStore({sql:{exec(query:string,...args:SQLInputValue[]) {
        const rows = db.prepare(query).all(...args);
        return Object.assign(rows,{toArray:()=>rows});
    }}, transactionSync(work:()=>unknown) {
        db.exec("BEGIN");
        try {const result = work(); db.exec("COMMIT"); return result}
        catch (e) {db.exec("ROLLBACK"); throw e}
    }},()=>100);
    store.init();
    const ring=[randomBytes(32),randomBytes(32)];
    const keys=vaultKeys ?? {vaultId:randomBytes(16),epoch:0,keyFor:(epoch:number)=>ring[epoch],state:{}} as unknown as VaultKeys;
    const writers = new WeakSet<ItemSeal>();
    const client = (mode=true, budget=32*MiB) => {
        const codec = new ItemSeal(keys,{
        read:async()=>undefined, write:async()=>assert.fail("Unexpected attachment")},
        new OpenBudget(budget));
        if (mode) writers.add(codec);
        return codec;
    };
    const writer=client(),op=id(),device=id();
    const h:Opened={vault:writer.vault,item:id(),incarnation:id(),epoch:0,rev:1,kind:"note",version:1,
        path:"Research.md",deleted:false,content:markdown,last:{[device]:op},op};
    function edit(h:Opened, content:string) {
        const op=id();
        return {...h,content,rev:h.rev+1,op,last:{[device]:op}};
    }
    // Each transfer counts actual application frames for the writer, plus one peer broadcast.
    // Chunk probes mirror VaultClient.upload, including a complete downloaded chunk on a hit.
    const traffic={client:0,replies:0,peer:0};
    const reset=()=>Object.assign(traffic,{client:0,replies:0,peer:0});
    function dispatch(bytes:Uint8Array,deliver:(out:Uint8Array)=>void) {
        traffic.client+=bytes.length;
        dispatchItemFrame(store,bytes,{epoch:()=>keys.epoch,recovery:false, send(reply:ItemServerFrame){
            const out=encodeItemServer(reply);
            traffic.replies+=out.length;
            deliver(out);
        },others(reply:ItemServerFrame){traffic.peer+=encodeItemServer(reply).length}});
    }
    function exchange(f:Parameters<typeof encodeItemClient>[0]) {
        const replies:ItemServerFrame[]=[];
        dispatch(encodeItemClient(f),out=>replies.push(decodeItemServer(out)));
        return replies[0]!;
    }
    async function get(name:string) {
        const reply=exchange({t:"chunkGet",id:name});
        if (reply.t!=="chunk") throw Error("Missing piece");
        return reply.sealed;
    }
    const current=(item:string)=>store.current(item) as Head;
    const prepare=(codec:ItemSeal,h:Opened,keep:Opened[]=[])=>codec.put(frozen(h,keep),async piece=>{
        const reply=exchange({t:"chunkGet",id:piece.id});
        if(reply.t==="chunk") await codec.verifyStoredPiece(piece.id,piece.epoch,reply.sealed);
        else {
            assert.equal(reply.t,"chunkMissing");
            assert.deepEqual(exchange({t:"chunkPut",...piece}),{t:"chunkAnswer",id:piece.id,reason:"ok"});
        }
    },writers.has(codec)?"checkpoint-or-splice":"legacy");
    const submit=(w:WirePut)=>exchange({t:"put",...w});
    function accept(codec:ItemSeal,w:WirePut) {
        assert.deepEqual(submit(w),{t:"ok",op:w.op,rev:w.expect+1});
        codec.confirmNotePut({...w,rev:w.expect+1,incarnation:w.inc});
        return store.current(w.item) as Head;
    }
    return {writer,client,h,edit,get,prepare,submit,accept,traffic,reset,db,keys,exchange,dispatch,current};
}

test("1 MiB Markdown: checkpoint, middle edit, warm/cold read and broad-edit costs",async t=>{
    assert.equal(Buffer.byteLength(markdown),MiB);
    const r=rig(t), w=r.writer;
    const initial=r.accept(w,await r.prepare(w,r.h));
    const checkpointCost={...r.traffic};
    assert.deepEqual(await r.client(false).open(initial,0,r.get),r.h);
    const reader=r.client();
    await reader.openLive(initial,0,r.get);
    const h=r.edit(r.h,middle(markdown,"✓"));
    r.reset();
    const delta=r.accept(w,await r.prepare(w,h));
    assert.deepEqual(delta.chunks,initial.chunks);
    assert.deepEqual(await reader.openLive(delta,0,async()=>assert.fail("warm reader fetched")),h);
    const warmCost={...r.traffic};
    assert.deepEqual(await r.client(false).open(delta,0,r.get),h);
    r.reset();
    assert.deepEqual(await r.client().recoverContent(delta,r.get),{kind:"note",content:h.content});
    const coldFetch={...r.traffic};
    r.reset();
    const replacement=r.edit(h,"x".repeat(MiB));
    r.accept(w,await r.prepare(w,replacement));
    const fallbackCost={...r.traffic};

    // The same edit under the shipping codec, with its preceding revision in a separate store.
    const old=rig(t),legacy=old.client(false);
    old.accept(legacy,await old.prepare(legacy,old.h));
    old.reset();
    old.accept(legacy,await old.prepare(legacy,old.edit(old.h,h.content)));
    const total=(n:typeof warmCost)=>n.client+n.replies+n.peer;
    assert.ok(total(old.traffic) >= total(warmCost)*100);
    assert.ok(old.traffic.client >= warmCost.client*100);
    t.diagnostic(JSON.stringify({initial:checkpointCost,warm:warmCost,coldFetch,fallback:fallbackCost,
        legacyEdit:old.traffic,ratio:total(old.traffic)/total(warmCost)}));
});

test("checkpoint recovery has depth one across retries, conflicts and restarts",async t=>{
    const r=rig(t), w=r.writer;
    const first=r.accept(w,await r.prepare(w,r.h));
    const other=r.client();
    await other.openLive(first,0,r.get);
    const h=r.edit(r.h,middle(markdown,"🐳\r\ne\u0301\ufeff\0\ud800"));
    const a=await r.prepare(w,h),retry=await r.prepare(w,h);
    assert.equal(w.confirmNotePut({...h,rev:999}),false);
    const rival=r.edit(r.h,middle(markdown,"another writer"));
    const loser=await r.prepare(other,rival);
    const saved=r.accept(w,retry);
    for(const put of [a,loser]){
        const answer=r.submit(put);
        assert.equal(answer.t,"refused");
        if(answer.t!=="refused")throw Error("Expected CAS refusal");
        assert.equal(answer.reason,"rev");
        assert.deepEqual(await r.client().openLive(answer.head!,0,r.get),h);
    }
    // The losing writer still holds revision 1. A revision 3 save must upload a checkpoint.
    const newer=r.edit(h,middle(markdown,"\udc00\r\n"));
    const stale=await r.prepare(other,newer);
    assert.notDeepEqual(stale.chunks,first.chunks);
    const restart=await r.prepare(r.client(),newer);
    assert.deepEqual(stale.chunks,restart.chunks);
    const update=await r.prepare(w,newer,[rival]);
    assert.deepEqual(update.chunks,first.chunks);
    const current=r.accept(w,update);
    assert.deepEqual(await r.client().openLive(current,0,r.get),newer);
    const kept=Array.from(update.keep)[0]!;
    assert.deepEqual(await r.client(false).open({...current,...kept},1,r.get),rival);
    assert.deepEqual(await r.client().open(saved,0,r.get),h);
    // Only current head and its named pieces are needed after restart.
    r.db.exec("DELETE FROM engine_versions");
    assert.deepEqual(await r.client().recoverContent(current,r.get),{kind:"note",content:newer.content});
});

test("missing, corrupted, truncated and reordered data fail closed; budget refuses before fetch",async t=>{
    const r=rig(t);
    r.accept(r.writer,await r.prepare(r.writer,r.h));
    const h=r.edit(r.h,middle(markdown,"abc"));
    const wire=await r.prepare(r.writer,h), current=r.accept(r.writer,wire);
    await assert.rejects(r.client().open(current,0,async()=>{throw Error("Missing piece")}),/missing/i);
    for (const change of [(b:Uint8Array)=>b.slice(0,-1),(b:Uint8Array)=>{const v=b.slice();v[12]=v[12]!^1;return v}]){
        await assert.rejects(r.client().open({...current,head:change(current.head)},0,r.get));
        await assert.rejects(r.client().open(current,0,async n=>change(await r.get(n))));
    }
    await assert.rejects(r.client().open({...current,chunks:current.chunks.slice().reverse()},0,r.get));
    let fetches=0;
    await assert.rejects(r.client(true,MiB).open(current,0,async n=>{fetches++;return r.get(n)}),/too large/);
    assert.equal(fetches,0);
    const next=r.edit(h,middle(markdown,"ab"));
    const candidate=await r.prepare(r.writer,next);
    r.db.prepare("DELETE FROM engine_chunks WHERE id=?").run(current.chunks[0]!);
    const refused=r.submit(candidate);
    assert.equal(refused.t==="refused" && refused.reason,"chunk");
    assert.equal(refused.t==="refused" && refused.head?.rev,current.rev);
});

test("bounded splice preserves exact JS strings and rejects invalid coordinates",()=>{
    const boundary="x".repeat(8191)+"🐳\udc00\r\n\u0000\ufeff\"\\";
    assert.equal(escapedNoteBytes(boundary),Buffer.byteLength(JSON.stringify(boundary))-2);
    for(const [before,after] of [["","\ufeff"],["\ud83d\udc36","\ud83d\udc31"],["abc",""],
        ["e\u0301\r\n\0","é\n\0"],["x".repeat(MAX_EDIT_UNITS),""]]){
        const splice=noteSplice(before!,after!);
        assert.ok(splice);
        assert.equal(applyNoteSplice(before!,splice),after);
    }
    assert.equal(noteSplice("x".repeat(MAX_EDIT_UNITS+1),""),undefined);
    for(const [offset,length] of [[-1,1],[1,-1],[0,1.5],[1,2],[NaN,0],[Number.MAX_SAFE_INTEGER,1]])
        assert.throws(()=>applyNoteSplice("ab",[offset!,length!,"x"]));
});

test("production put emits the pinned splice bytes and a fresh reader opens the committed ciphertext",async()=>{
    const vectors=JSON.parse(readFileSync(new URL("../../../protocol/vectors.json",import.meta.url),"utf8"));
    const i=vectors.inputs,v=vectors.outputs;
    const keys={vaultId:P.unhex(i.vaultId),epoch:0,keyFor:()=>P.unhex(i.vmk0),state:{}} as unknown as VaultKeys;
    const make=()=>new ItemSeal(keys,{read:async()=>undefined,write:async()=>assert.fail()},new OpenBudget(16*MiB));
    const codec=make(),pieces=new Map<string,Uint8Array>();
    const h={vault:i.vaultId,item:i.docId,incarnation:i.deviceA,epoch:0,rev:1,kind:"note",version:1,
        path:"Research.md",deleted:false,content:"a".repeat(262144),last:{},op:i.deviceB};
    const base=await codec.put(frozen(h),async p=>{pieces.set(p.id,p.sealed)},"checkpoint-or-splice");
    assert.deepEqual(base.chunks,[v.noteCheckpointChunk]);
    assert.equal(base.path,v.noteCheckpointPath);
    assert.ok(codec.confirmNotePut(h));
    const next={...h,rev:2,content:"a".repeat(131072)+"🐳\r\n"+"a".repeat(131072),op:i.deviceC};
    const delta=await codec.put(frozen(next),async()=>assert.fail(),"checkpoint-or-splice");
    const aad=new TextEncoder().encode(JSON.stringify(["ownsync/engine",1,"head",h.vault,0,h.item,h.incarnation,
        "note",2,next.op,delta.path,false,0,delta.chunks]));
    const key=await P.engineKey(keys.keyFor(0)!,keys.vaultId,"head");
    assert.equal(P.hex(await P.openAead(key,delta.head.subarray(0,12),delta.head.subarray(12),aad)),v.noteSpliceBody);
    const wire={...delta,head:P.unhex(v.noteSpliceHead),rev:2,seq:2,at:0};
    assert.deepEqual(await make().open(wire,0,async n=>pieces.get(n)!),next);
    const [header,length,splice]=JSON.parse(new TextDecoder().decode(P.unhex(v.noteSpliceBody).subarray(1)));
    for (const malformed of [[header,-1,splice],[header,100000001,splice],[header,length,[0,0,"x".repeat(MAX_EDIT_UNITS+1)]],
        [header,length,[length+1,0,""]],[header,length,[0,Number.MAX_SAFE_INTEGER,""]]]) {
        const iv=P.randomBytes(12);
        const raw=P.concat(Uint8Array.of(2),new TextEncoder().encode(JSON.stringify(malformed)));
        const head=P.concat(iv,await P.sealAead(key,iv,raw,aad));
        let requests=0;
        await assert.rejects(make().open({...wire,head},0,async n=>{requests++;return pieces.get(n)!}),/Invalid checkpoint manifest/);
        assert.equal(requests,0);
    }
    const compatible=await codec.put(frozen(next),async()=>assert.fail());
    assert.equal(compatible.chunks.length,0);
    assert.equal((await P.openAead(key,compatible.head.subarray(0,12),compatible.head.subarray(12),
        new TextEncoder().encode(JSON.stringify(["ownsync/engine",1,"head",h.vault,0,h.item,h.incarnation,
            "note",2,next.op,delta.path,false,0,[]]))))[0],0);
});

function variedMarkdown() {
    const lines:string[]=[];
    let bytes=0, seed=1;
    for(let row=0; bytes<MiB; row++){
        seed=(Math.imul(1664525,seed)+1013904223)>>>0;
        const line="- ["+row.toString(36)+"](notes/"+seed.toString(36)+".md) "+(seed^row).toString(36)+"\n";
        lines.push(line);
        bytes+=line.length;
    }
    return lines.join("").slice(0,MiB);
}

function vaultHost(t:TestContext, network:ReturnType<typeof rig>, initial:string){
    const database=new ClientDatabase(id());
    let text=initial, generation=0;
    const errors:unknown[]=[];
    const client=new VaultClient("http://fixture.invalid",network.keys,database,{
        status(){},problem(_,e){errors.push(e)},
        async attach(h){
            return {disk:text,adapter:{
                sample:()=>({value:text,generation,diskGeneration:generation}),
                prepare(){},alternatePath:()=>h.path!,
                install(q){text=String(q.target);return "installed"}
            },merge:()=>assert.fail("unexpected merge")};
        }
    },"Writer",new OpenBudget(32*MiB));
    t.after(async()=>{client.disconnect();await database.close()});
    async function change(item:string,target:string){
        const local=await client.item(item);
        text=target;
        generation++;
        await local.diskSaved(target,local.captureDiskSave());
        await client.flush(item);
    }
    return {client,change,database,errors};
}

function vaultRig(t:TestContext, network:ReturnType<typeof rig>, initial:string, policy:()=>boolean){
    const host=vaultHost(t,network,initial), {client,errors}=host;
    const answers:ItemServerFrame[]=[];
    client.connection.canSendCheckpointNotes=policy;
    client["status"]="synced";
    client.connection.send=f=>{
        const reply=network.exchange(f);
        if(reply.t==="ok" || reply.t==="refused") answers.push(reply);
        else if(reply.t==="chunk" || reply.t==="chunkMissing" || reply.t==="chunkAnswer")
            queueMicrotask(()=>void client["receive"](reply));
        else assert.fail("Unexpected reply "+reply.t);
        return true;
    };
    async function ack(){
        const reply=answers.shift();
        assert.ok(reply && (reply.t==="ok" || reply.t==="refused"));
        await client["receive"](reply);
        await client.settled();
        assert.deepEqual(errors,[]);
        return reply;
    }
    return {...host,ack};
}

test("VaultClient publish and durable ACK on nonrepeating 1 MiB notes, both directions",async t=>{
    const base=variedMarkdown();
    for(const offset of [0,MiB/2,MiB]){
        const target=base.slice(0,offset)+"§"+base.slice(offset);
        const costs=[];
        for(const enabled of [false,true]){
            const n=rig(t),r=vaultRig(t,n,base,()=>enabled);
            const item=await r.client.create("Research.md","note");
            await r.ack();
            const reader=n.client(false);
            await reader.openLive(n.current(item),0,n.get);
            const initial={...n.traffic};
            n.reset();
            await r.change(item,target);
            assert.equal((await r.ack()).t,"ok");
            assert.equal((await (await r.client.item(item)).state()).base.content,target);
            assert.equal((await reader.openLive(n.current(item),0,n.get)).content,target);
            const warm={...n.traffic};
            costs.push(warm.client+warm.replies+warm.peer);
            n.reset();
            assert.equal((await n.client(false).open(n.current(item),0,n.get)).content,target);
            t.diagnostic(JSON.stringify({offset,enabled,initial,warm,coldFetch:n.traffic}));
        }
        assert.ok(costs[0]! >= 100*costs[1]!);
    }
});

test("VaultClient policy revocation, reconnect, missing checkpoint refill and read-only recovery",async t=>{
    const base=variedMarkdown(),n=rig(t);
    let allowed=true, revoke=false;
    const r=vaultRig(t,n,base,()=>{
        if(revoke){revoke=false;allowed=false;return true}
        return allowed;
    });
    const item=await r.client.create("Research.md","note");
    await r.ack();
    const first=n.current(item);
    revoke=true;
    await r.change(item,base+"x");
    await r.ack();
    assert.notDeepEqual(n.current(item).chunks,first.chunks);
    allowed=true;
    await r.change(item,base+"xy"); // Full checkpoint after revocation.
    await r.ack();
    const checkpoint=n.current(item);
    await r.change(item,base+"xyz");
    await r.ack();
    const delta=n.current(item);
    assert.deepEqual(delta.chunks,checkpoint.chunks);

    // The review path constructs its own read-only codec and never joins a session.
    const prefix=r.client["prefix"]+"unreadable/"+item+"/"+delta.seq;
    await r.database.update(prefix,()=>({put:{head:delta,failures:-1,lastGeneration:0},result:undefined}));
    const {InventorySocket}=await import("../../src/engine/client/inventorySocket.ts");
    t.mock.method(InventorySocket,"use",async(_h:unknown,_k:unknown,_b:unknown,work:(s:unknown)=>unknown)=>work({chunk:n.get}));
    const review=VaultClient.keptReview("",n.keys,r.database,new OpenBudget(32*MiB),new AbortController().signal);
    assert.deepEqual(await review.recover(item,delta.seq),{kind:"note",content:base+"xyz"});

    // Simulate loss after commit: refusal carries a current head with missing pieces.
    // The retry must use the frozen full value without trying to open that damaged head.
    n.db.prepare("DELETE FROM engine_chunks WHERE id=?").run(delta.chunks[0]!);
    n.reset();
    await r.change(item,base+"xyzw");
    const rejected=await r.ack();
    assert.equal(rejected.t==="refused" && rejected.reason,"chunk");
    const retried=await r.ack();
    assert.equal(retried.op,rejected.op);
    assert.equal(retried.t,"ok");
    assert.equal((await n.client(false).open(n.current(item),0,n.get)).content,base+"xyzw");
    t.diagnostic(JSON.stringify({missingAndRefillWithColdRead:n.traffic}));
    const refilled=n.current(item);
    await r.change(item,base+"xyzwa");
    await r.ack();
    const beforeDisconnect=n.current(item);
    assert.deepEqual(beforeDisconnect.chunks,refilled.chunks);
    await r.change(item,base+"xyzwab");
    await r.ack();
    assert.deepEqual(n.current(item).chunks,beforeDisconnect.chunks);
    r.client.disconnect();
    r.client["status"]="synced";
    await r.change(item,base+"xyzw!");
    await r.ack();
    assert.notDeepEqual(n.current(item).chunks,beforeDisconnect.chunks);
});

test("40 MiB allowance saves and reopens a 6 MiB note after losing delta eligibility",async t=>{
    const n=rig(t),large=n.client(true,64*MiB);
    const h={...n.h,content:variedMarkdown().repeat(6)};
    n.accept(large,await n.prepare(large,h));
    large.allowance.resize(40*MiB);
    const next=n.edit(h,h.content+"!");
    const p=await n.prepare(large,next);
    assert.equal(large.isCheckpointDelta(p),false);
    const accepted=n.accept(large,p);
    assert.equal((await n.client(false,40*MiB).open(accepted,0,n.get)).content,next.content);
    // At 20 MiB the checkpoint encoder also exceeds the host allowance. The legacy path fits.
    large.allowance.resize(20*MiB);
    const later=n.edit(next,next.content+"?");
    const last=n.accept(large,await n.prepare(large,later));
    assert.equal((await n.client(false,20*MiB).open(last,0,n.get)).content,later.content);
});

test("a failed durable ACK, epoch change, and cache eviction never authorize reuse",async t=>{
    const n=rig(t),r=vaultRig(t,n,variedMarkdown(),()=>true);
    const item=await r.client.create("Research.md","note");
    const local=await r.client.item(item), confirmed=t.mock.method(r.client.codec,"confirmNotePut");
    const fail=t.mock.method(local,"receive",async()=>{throw Error("simulated IDB failure")});
    const current=n.current(item);
    await r.client["receive"]({t:"ok",rev:current.rev,op:current.op});
    await r.client.settled();
    assert.equal(confirmed.mock.callCount(),0);
    assert.ok(await local.enqueue());
    fail.mock.restore();
    const writer=n.writer,base=n.h;
    const p=await n.prepare(writer,base);
    Object.assign(n.keys,{epoch:1});
    assert.equal(writer.confirmNotePut(base),false);
    const rotated={...n.edit(base,markdown+"added"),epoch:1};
    assert.equal(writer.isCheckpointDelta(await n.prepare(writer,rotated)),false);
    Object.assign(n.keys,{epoch:0});
    await writer.open({...p,rev:1,seq:1,at:0},0,n.get);
    writer.allowance.resize(100);
    writer.allowance.resize(32*MiB);
    assert.equal(writer.isCheckpointDelta(await n.prepare(writer,n.edit(base,markdown+"added"))),false);
});

test("20-save editing sessions include the initial save and every reader fetch",async t=>{
    const base=variedMarkdown();
    for(const adjacent of [true,false]){
        for(const enabled of [false,true]){
            const n=rig(t),r=vaultRig(t,n,base,()=>enabled), reader=n.client(false);
            let text=base,deltaCount=0,fullCount=0;
            const item=await r.client.create("Research.md","note");
            await r.ack();
            assert.equal((await reader.openLive(n.current(item),0,n.get)).content,base);
            fullCount++;
            for(let edit=0;edit<20;edit++){
                const pos=adjacent ? MiB/2+edit : edit%2 ? text.length-8 : 8;
                text=text.slice(0,pos)+String.fromCharCode(65+edit)+text.slice(pos);
                await r.change(item,text);
                const flight=r.client["inflight"].get(item);
                assert.ok(flight);
                if (flight.delta) deltaCount++;
                else fullCount++;
                assert.equal((await r.ack()).t,"ok");
                const next=n.current(item);
                assert.equal((await reader.openLive(next,0,n.get)).content,text);
            }
            assert.equal(deltaCount,enabled ? adjacent ? 20 : 10 : 0);
            t.diagnostic(JSON.stringify({adjacent,enabled,deltaCount,fullCount,...n.traffic,
                total:n.traffic.client+n.traffic.replies+n.traffic.peer}));
        }
    }
});

test("socket negotiation controls actual VaultClient puts, refill and reconnect", {timeout:15000}, async t=>{
    const keys=await VaultKeys.fresh(id(),memoryPorts(),{},new Map([[0,randomBytes(32)]]));
    await keys.genesis();
    const genesis=keys.pendingOffer!;
    const token=await keys.token();
    const network=rig(t,keys), base=variedMarkdown().slice(0,320*1024);
    const {client,change,errors}=vaultHost(t,network,base);
    const sockets:Socket[]=[];
    const puts:{request:WirePut;reply:Extract<ItemServerFrame,{t:"ok"|"refused"}>}[]=[];
    class Socket {
        static OPEN=1;
        readyState=0;
        onopen?:()=>void;
        onmessage?:(event:{data:string|ArrayBuffer})=>void;
        handshake:string[]=[];
        constructor(readonly url:string) {
            sockets.push(this);
            queueMicrotask(()=>{this.readyState=Socket.OPEN;this.onopen?.()});
        }
        close(){this.readyState=3}
        deliver(data:string|Uint8Array){
            this.onmessage?.({data:typeof data==="string"?data:Uint8Array.from(data).buffer});
        }
        send(bytes:Uint8Array){
            if(!isItemClientFrame(bytes)){
                const frame=decodeClient(bytes);
                this.handshake.push(frame.t);
                if(frame.t==="fetch"){
                    assert.equal(frame.from,0);
                    this.deliver(encodeServer({t:"record",number:genesis.number,blob:genesis.blob}));
                    this.deliver(encodeServer({t:"records",recovery:new Uint8Array()}));
                    this.handshake.push("record","records");
                }else{
                    if(frame.t!=="hello")assert.fail("Unexpected membership frame "+frame.t);
                    assert.deepEqual(frame.token,token);
                    if(this===sockets[0]){
                        this.deliver("ownsync.checkpoint-notes.v1");
                        this.handshake.push("capability ACK");
                    }
                }
                return;
            }
            const request=decodeItemClient(bytes);
            if(request.t==="since")this.handshake.push("since");
            network.dispatch(bytes,out=>{
                const reply=decodeItemServer(out);
                if(request.t==="put" && (reply.t==="ok" || reply.t==="refused"))puts.push({request,reply});
                if(reply.t==="done")this.handshake.push("done");
                this.deliver(out);
            });
        }
    }
    const original=globalThis.WebSocket;
    globalThis.WebSocket=Socket as unknown as typeof WebSocket;
    t.after(()=>{globalThis.WebSocket=original});
    async function connect(){
        const caughtUp=new Promise<void>(resolve=>{client.afterCatchUp=async()=>resolve()});
        client.connect();
        await caughtUp;
        client.afterCatchUp=undefined;
        assert.equal(client.connection.status,"synced");
        assert.deepEqual(errors,[]);
    }
    await connect();
    assert.equal(new URL(sockets[0]!.url).searchParams.get("checkpointNotes"),"sync");
    assert.deepEqual(sockets[0]!.handshake,["fetch","record","records","hello","capability ACK","since","done"]);
    assert.equal(client.connection.canSendCheckpointNotes(),true);
    const item=await client.create("Research.md","note");
    const local=await client.item(item);
    async function accepted(rev:number,expected:string,representation:number){
        let state=await local.state();
        while(state.base.rev<rev){
            t.signal.throwIfAborted();
            assert.deepEqual(errors,[]);
            await new Promise(resolve=>setTimeout(resolve,5));
            state=await local.state();
        }
        await client.settled();
        assert.equal(state.base.rev,rev);
        assert.equal(state.base.content,expected);
        const h=network.current(item);
        assert.equal(h.op,state.base.op);
        assert.equal((await network.client(false).open(h,0,network.get)).content,expected);
        const aad=new TextEncoder().encode(JSON.stringify(["ownsync/engine",1,"head",P.hex(keys.vaultId),
            h.epoch,h.item,h.inc,"note",rev,h.op,h.path,h.deleted,0,h.chunks]));
        const key=await P.engineKey(keys.keyFor(h.epoch)!,keys.vaultId,"head");
        const body=await P.openAead(key,h.head.subarray(0,12),h.head.subarray(12),aad);
        assert.equal(body[0],representation);
        return h;
    }
    const checkpoint=await accepted(1,base,1);
    await change(item,base+"α");
    const splice=await accepted(2,base+"α",2);
    assert.deepEqual(splice.chunks,checkpoint.chunks);

    network.db.prepare("DELETE FROM engine_chunks WHERE id=?").run(checkpoint.chunks[0]!);
    await change(item,base+"αβ");
    await accepted(3,base+"αβ",1);
    assert.deepEqual(puts.map(({reply})=>reply.t==="ok"?"ok":reply.reason),["ok","ok","chunk","ok"]);
    assert.equal(puts[2]!.request.op,puts[3]!.request.op);
    assert.equal(puts[2]!.request.expect,puts[3]!.request.expect);
    assert.deepEqual(puts[2]!.request.chunks,checkpoint.chunks);
    assert.notDeepEqual(puts[3]!.request.chunks,checkpoint.chunks);
    await change(item,base+"αβγ");
    await accepted(4,base+"αβγ",2);

    client.disconnect();
    await connect();
    assert.equal(sockets.length,2);
    assert.equal(sockets[1]!.url,sockets[0]!.url);
    assert.deepEqual(sockets[1]!.handshake,["fetch","record","records","hello","since","done"]);
    assert.equal(client.connection.canSendCheckpointNotes(),false);
    // This note fits inline in 0.2. Two consecutive representation-0 saves distinguish
    // legacy publication from a cold checkpoint followed by a negotiated splice.
    await change(item,base+"αβγδ");
    await accepted(5,base+"αβγδ",0);
    await change(item,base+"αβγδε");
    await accepted(6,base+"αβγδε",0);
    assert.deepEqual(errors,[]);
});
