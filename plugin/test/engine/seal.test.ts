import * as P from "../../../protocol/ownsync.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {randomBytes} from "node:crypto";
import {ItemSeal,OpenBudget,openedLink, type Opened, type Chunks} from "../../src/engine/client/seal.ts";
import {encodeItemClient,decodeItemClient,type Head} from "../../../server/src/itemsCodec.ts";
import type {VaultKeys} from "../../src/keys";

const id=()=>randomBytes(16).toString("hex");
function setup() {
    const ring=[randomBytes(32),randomBytes(32)];
    const keys={vaultId:randomBytes(16),epoch:0,keyFor:(e:number)=>ring[e],state:{}} as unknown as VaultKeys;
    function raw(): Chunks {
        const chunks=new Map<string,Uint8Array>();
        return {async read(n,stage){return chunks.get(stage+'/'+n)},async write(n,b,stage){chunks.set(stage+'/'+n,b.slice())},
            received:{async read(r,n){return chunks.get(r.hash+'/'+n)},async write(r,n,v){chunks.set(r.hash+'/'+n,v.slice())},
                async remove(r,n){chunks.delete(r.hash+'/'+n)},async file(){return undefined}}};
    }
    const limit=32*1024*1024, a=new ItemSeal(keys,raw(),new OpenBudget(limit)), b=new ItemSeal(keys,raw(),new OpenBudget(limit));
    const stored=new Map<string,Uint8Array>();
    const send=async(p:{id:string;sealed:Uint8Array})=>{if(!stored.has(p.id))stored.set(p.id,p.sealed)};
    const get=async(n:string)=>{const v=stored.get(n);if(!v)throw Error("Missing chunk");return v};
    const op=id(),writer=id(),h:Opened={vault:a.vault,item:id(),incarnation:id(),op,epoch:0,rev:1,
        kind:"note",version:1,path:"private/path.md",deleted:false,content:"private note",last:{[writer]:op}};
    const freeze=(h:Opened,keep:Opened[]=[])=>({item:h.item,inc:h.incarnation,op:h.op,epoch:h.epoch,expect:h.rev-1,
        path:h.path,deleted:h.deleted,hold:false,release:[],chunks:[],head:h,keep});
    const head=(p:Awaited<ReturnType<ItemSeal["put"]>>):Head=>({...p,seq:1,rev:p.expect+1,at:0});
    return {keys,a,b,limit,stored,send,get,h,freeze,head,raw,writer};
}
test("an actual binary put hides the text, path and writer on two fresh sealings",async()=>{
    const {a,b,h,writer,freeze,send,get,head}=setup();
    const p=await a.put(freeze(h),send), again=await a.put(freeze(h),send);
    assert.notDeepEqual(p.head,again.head);
    const wire=encodeItemClient({t:"put",...again});
    for(const s of [h.content as string,h.path!,writer]) assert.equal(Buffer.from(wire).includes(Buffer.from(s)),false);
    assert.equal(decodeItemClient(wire).t,"put");
    const good=head(p);
    assert.deepEqual(await b.open(good,0,get),h);
    for (const field of [{item:id()},{inc:id()},{op:id()},{rev:2},{epoch:1},{deleted:true},{path:"0".repeat(64)}])
        await assert.rejects(b.open({...good,...field},0,get));
    await assert.rejects(b.open(good,1,get));
    assert.deepEqual(await b.open(head(again),0,get),h);
    const altered=good.head.slice();altered[0]=altered[0]!^1;
    await assert.rejects(b.open({...good,head:altered},0,get));
    const other=setup();
    await assert.rejects(other.b.open(good,0,get));
});
test("the accepted coordinates and slot authenticate a kept live version beside a tombstone",async()=>{
    const {a,b,h,freeze,send,get,head}=setup();
    const deleted={...h,op:id(),rev:2,deleted:true,content:null};
    const p=await a.put(freeze(deleted,[h]),send);
    const archive={...head(p),...Array.from(p.keep)[0]!};
    assert.deepEqual(await b.open(head(p),0,get),deleted);
    assert.deepEqual(await b.open(archive,1,get),h);
    await assert.rejects(b.open(archive,0,get));
    await assert.rejects(b.open(archive,2,get));
    await assert.rejects(a.put(freeze({...deleted,content:"leak"}),send));
});
test("chunks survive resealing and rotation, and old versions open on another device",async()=>{
    const {a,b,keys,h,send,get,freeze,head,stored}=setup();
    const raw=randomBytes(600000),ref=await a.stageAttachment(raw);
    const attachment={...h,kind:"attachment",content:ref};
    const first=await a.put(freeze(attachment),send);
    const again=await a.put(freeze(attachment),send);
    assert.deepEqual(first.chunks,again.chunks);
    assert.equal(stored.size,2);
    (keys as unknown as {epoch:number}).epoch=1;
    const later=await a.put(freeze({...attachment,epoch:1,rev:2,op:id()}),send);
    assert.notDeepEqual(first.chunks,later.chunks);
    for(const put of [first,again,later]){
        const value=await b.open(head(put),0,get);
        assert.equal(typeof value.content,"object");
        assert.deepEqual(Buffer.from(await b.attachment(value.content as typeof ref)),raw);
    }
    assert.ok(structuredClone(openedLink(keys).open(attachment)));
    const names=first.chunks.slice().reverse();
    await assert.rejects(b.open({...head(first),chunks:names},0,get));
    await assert.rejects(b.open(head(first),0,()=>get(first.chunks[1]!)));
});
test("large notes use chunks and a small receiver refuses the plain size",async()=>{
    const {a,b,keys,raw,h,send,get,freeze,head}=setup();
    const note={...h,content:randomBytes(4800000).toString("base64")};
    const p=await a.put(freeze(note),send);
    assert.ok(p.chunks.length>1);
    assert.equal((await b.open(head(p),0,get)).content,note.content);
    const small=new ItemSeal(keys,raw(),new OpenBudget(2048));
    const repeated=await a.put(freeze({...h,content:"a".repeat(1000000)}),send);
    assert.equal(repeated.chunks.length,0);
    await assert.rejects(small.open(head(repeated),0,get));
});
test("relay, snapshot and head purposes are separate, including revision lists and epoch",async()=>{
    const {a,b,h,keys,send,get}=setup(), value={device:"public display name",open:true};
    const relay=await a.sealRelay(h.item,value);
    assert.deepEqual(await b.openRelay(h.item,relay),value);
    await assert.rejects(b.openRelay(id(),relay));
    const snap=await a.sealSnapshot(id(),[{item:h.item,rev:1}],[h.path],send);
    assert.deepEqual(await b.openSnapshot(snap,get),[h.path]);
    await assert.rejects(b.openSnapshot({...snap,refs:[{item:h.item,rev:2}]},get));
    await assert.rejects(b.openSnapshot({...snap,names:relay},get));
    (keys as unknown as {epoch:number}).epoch=1;
    await assert.rejects(b.openRelay(h.item,relay));
    assert.deepEqual(await b.openSnapshot(snap,get),[h.path]);
});

test("AES-GCM itself binds each coordinate and the kept slot",async()=>{
    const {a,h,keys,freeze,send}=setup();
    const p=await a.put(freeze(h),send);
    const key=await P.engineKey(keys.keyFor(h.epoch)!,keys.vaultId,"head");
    const coords=["ownsync/engine",1,"head",h.vault,h.epoch,h.item,h.incarnation,h.kind,h.rev,h.op,p.path,h.deleted,0,p.chunks];
    const open=(fields:unknown[])=>P.openAead(key,p.head.subarray(0,12),p.head.subarray(12),new TextEncoder().encode(JSON.stringify(fields)));
    await assert.doesNotReject(open(coords));
    for(const [index,other] of [[1,2],[2,"relay"],[3,id()],[4,1],[5,id()],[6,id()],[7,"attachment"],[8,2],[9,id()],
        [10,"0".repeat(64)],[11,true],[12,1],[13,["0".repeat(64)]]] as const){
        const wrong:unknown[]=coords.slice();wrong[index]=other;
        await assert.rejects(open(wrong),"coordinate "+index);
    }
});

test("equal-size public payloads expose only their unpadded byte length",async()=>{
    const {a,h}=setup();
    for(const value of ["a".repeat(4096),randomBytes(2048).toString("hex")]){
        const sealed=await a.sealRelay(h.item,value);
        assert.equal(sealed.length,28+Buffer.byteLength(JSON.stringify(value)));
    }
});
test("all file-bearing record types require portable visible paths",async()=>{
    const {a,h,send,freeze}=setup();
    for(const path of [".obsidian/config","a/../b","a".repeat(256),"a/CON.md","c:/folder","/root"]){
        const bad={...h,path};
        await assert.rejects(a.put(freeze(bad),send),/path/i);
        await assert.rejects(a.put(freeze(h,[bad]),send),/path/i);
        await assert.rejects(a.sealSnapshot(id(),[{item:h.item,rev:1}],[path],send),/path/i);
    }
});
test("an oversized piece manifest requests zero pieces",async()=>{
    const {a,h,keys,raw,send,freeze,head}=setup();
    const p=await a.put(freeze({...h,content:randomBytes(2000000).toString("hex")}),send);
    let requests=0;
    await assert.rejects(new ItemSeal(keys,raw(),new OpenBudget(1000)).open(head(p),0,async()=>{requests++;throw Error()}),/too large for this device/i);
    assert.equal(requests,0);
});
test("live epoch admission is separate from exact historical reads",async()=>{
    const {a,b,h,keys,freeze,send,get,head}=setup();
    const wire=head(await a.put(freeze(h),send));
    (keys as unknown as {epoch:number}).epoch=1;
    assert.deepEqual(await b.open(wire,0,get),h);
    await assert.rejects(b.openLive(wire,0,get),/epoch|rotation/i);
});

test("the shared host allowance queues concurrent assemblies and survives a refused read",async()=>{
    const {keys,a,h,freeze,send,head,raw,get}=setup();
    const wire=head(await a.put(freeze({...h,content:"z".repeat(1200000)}),send));
    const budget=new OpenBudget(8000000);
    const clients=[new ItemSeal(keys,raw(),budget),new ItemSeal(keys,raw(),budget)];
    let start!:()=>void,release!:()=>void,other=0;
    const started=new Promise<void>(ok=>start=ok),gate=new Promise<void>(ok=>release=ok);
    const first=clients[0]!.open(wire,0,async()=>{start();await gate;throw Error("Missing piece")});
    await started;
    const second=clients[1]!.open(wire,0,async n=>{other++;return get(n)});
    await new Promise(ok=>setTimeout(ok,0));assert.equal(other,0);
    release();await assert.rejects(first,/Missing piece/);await second;assert.ok(other>0);
    budget.resize(1500000);other=0;
    await assert.rejects(clients[1]!.open(wire,0,async n=>{other++;return get(n)}),/too large/);
    assert.equal(other,0);
});
test("rotation during the last piece fetch prevents live adoption",async()=>{
    const {keys,a,b,h,send,freeze,head,get}=setup();
    const wire=head(await a.put(freeze({...h,content:"note".repeat(300000)}),send));
    await assert.rejects(b.openLive(wire,0,async n=>{
        (keys as unknown as {epoch:number}).epoch=1;
        return get(n);
    }),/epoch/i);
    assert.equal((await b.open(wire,0,get)).op,h.op);
});
test("received pieces retire only after verified file readback",async()=>{
    const {keys,a,h,send,get,freeze,head,raw}=setup(),bytes=randomBytes(600000);
    const ref=await a.stageAttachment(bytes),wire=head(await a.put(freeze({...h,kind:"attachment",content:ref}),send));
    const received=new Map<string,Uint8Array>(),privatePieces=raw();
    let file:Uint8Array|undefined;
    const b=new ItemSeal(keys,{...privatePieces,received:{
        async read(_,n){return received.get(n)},async write(_,n,v){received.set(n,v)},
        async remove(_,n){received.delete(n)},async file(){return file}
    }},new OpenBudget(8000000));
    await b.open(wire,0,get);assert.equal(received.size,2);
    assert.equal(await b.attachmentWritten(ref,async()=>new Uint8Array(ref.size)),false);
    assert.equal(received.size,2);
    file=bytes;
    assert.equal(await b.attachmentWritten(ref,async()=>file),true);
    assert.equal(received.size,0);
    assert.deepEqual(Buffer.from(await b.attachment(ref)),bytes);
});
test("two portable names lists with equal serialized length have equal wire length",async()=>{
    const {a,h,send}=setup(),sizes=[];
    for(const part of ["z".repeat(160),randomBytes(80).toString("hex")]){
        const snap=await a.sealSnapshot(id(),[{item:h.item,rev:1}],[part],send);
        sizes.push(snap.names.length);
    }
    assert.equal(sizes[0],sizes[1]);
});

test("a delivery keeps its memory reservation until the durable consumer finishes",async()=>{
    const budget=new OpenBudget(1000);
    let start!:()=>void,release!:()=>void;
    const started=new Promise<void>(ok=>start=ok),gate=new Promise<void>(ok=>release=ok);
    const commit=budget.delivery(async owner=>{
        budget.retain(owner,700);
        await budget.run(async()=>assert.throws(()=>budget.check(301),/too large/),owner);
        start();await gate;
    });
    await started;
    let opened=false;
    const other=budget.run(async()=>{opened=true;budget.check(900)});
    void other.catch(()=>{});
    await new Promise(ok=>setTimeout(ok,0));assert.equal(opened,false);
    release();await commit;await other;assert.equal(opened,true);
});

test("an already sealed kept filename is validated upon opening",async()=>{
    const {a,b,h,keys,head,freeze,send,get}=setup();
    const p=await a.put(freeze(h,[h]),send);
    const k=Array.from(p.keep)[0]!, wire={...head(p),...k};
    const key=await P.engineKey(keys.keyFor(h.epoch)!,keys.vaultId,"head");
    const fields=["ownsync/engine",1,"head",h.vault,h.epoch,h.item,h.incarnation,h.kind,h.rev,h.op,p.path,h.deleted,1,k.chunks];
    const utf8=new TextEncoder(),iv=P.randomBytes(12);
    const original={...h,path:"q".repeat(256)};
    const data=P.concat(Uint8Array.of(0),utf8.encode(JSON.stringify(original)));
    const sealed=P.concat(iv,await P.sealAead(key,iv,data,utf8.encode(JSON.stringify(fields))));
    await assert.rejects(b.open({...wire,head:sealed},1,get),/Invalid vault path/);
});

test("an unsupported filename can yield its verified text without exposing a path",async()=>{
    const {b,h,keys,get}=setup(),path="q".repeat(256),encoder=new TextEncoder();
    const pathKey=await P.engineKey(keys.keyFor(0)!,keys.vaultId,"path");
    const pathTag=P.hex(await P.tablePathKey(pathKey,path));
    const wire={item:h.item,inc:h.incarnation,op:h.op,rev:h.rev,epoch:h.epoch,path:pathTag,
        deleted:false,seq:5,at:0,chunks:[],head:new Uint8Array(0) as Uint8Array};
    const key=await P.engineKey(keys.keyFor(h.epoch)!,keys.vaultId,"head");
    const aad=encoder.encode(JSON.stringify(["ownsync/engine",1,"head",h.vault,h.epoch,h.item,h.incarnation,h.kind,h.rev,h.op,pathTag,false,0,[]]));
    const iv=P.randomBytes(12),bytes=P.concat(Uint8Array.of(0),encoder.encode(JSON.stringify({...h,path})));
    wire.head=P.concat(iv,await P.sealAead(key,iv,bytes,aad));
    await assert.rejects(b.openLive(wire,0,get),/Invalid vault path/);
    assert.deepEqual(await b.recoverContent(wire,get),{kind:"note",content:h.content});
});

test('received attachments never consult anonymous staging rows',async()=>{
    const {keys,a,h,send,get,freeze,head}=setup(),data=randomBytes(99);
    const ref=await a.stageAttachment(data),wire=head(await a.put(freeze({...h,kind:'attachment',content:ref}),send));
    const pieces=new Map<string,Uint8Array>();
    const receiver=new ItemSeal(keys,{
        async read(){throw Error('unexpected read of anonymous staging')},async write(){throw Error('unexpected staging')},
        received:{async read(_,n){return pieces.get(n)},async write(_,n,v){pieces.set(n,v)},async remove(){},async file(){return undefined}}
    },new OpenBudget(100000));
    const opened=await receiver.open(wire,0,get);
    assert.deepEqual(Buffer.from(await receiver.attachment(opened.content as typeof ref)),data);
});
