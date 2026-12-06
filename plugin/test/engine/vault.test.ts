import "fake-indexeddb/auto";
import "../sim.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {randomBytes} from "node:crypto";
import {DatabaseSync, type SQLInputValue} from "node:sqlite";
import {createJiti} from "jiti";
import {EditorState} from "@codemirror/state";
import {TypingCopy,TypingStore} from "../../src/adapter/typingCopy.ts";
import {ProjectionPort} from "../../src/adapter/files.ts";
import type {State} from "../../src/engine/item.ts";
import type {Value} from "../../src/engine/client/seal.ts";
import type {Put,VersionInfo,ItemClientFrame} from "../../../server/src/itemsCodec.ts";
import {VaultClient,type VaultAdapter} from "../../src/engine/client/vault.ts";
import {ClientDatabase} from "../../src/engine/client/database.ts";
import {LocalItem} from "../../src/engine/client/localItem.ts";
import {listEntry,sealHeadList} from "../../src/engine/client/headList.ts";
import {MissingOpening} from '../../src/engine/client/inventory.ts';
import {InventorySocket} from "../../src/engine/client/inventorySocket.ts";
import {ItemSeal,OpenBudget,InvalidPath,type Opened} from "../../src/engine/client/seal.ts";
import {SNAPSHOT_PAGE_REFS,type Head} from "../../../server/src/itemsCodec.ts";
import type {VaultKeys} from "../../src/keys";

const id=()=>randomBytes(16).toString("hex");
function rig(){
    const key=randomBytes(32),keys={vaultId:randomBytes(16),epoch:0,keyFor:()=>key,state:{}} as unknown as VaultKeys;
    const db=new ClientDatabase(id()),shown:unknown[]=[],states:string[]=[],problems:string[]=[];
    const adapter:VaultAdapter={
        async attach(){throw Error("Unexpected adapter attachment")},
        status(){},problem(_,e){problems.push(String(e))},relay(_,v){shown.push(v)},itemStatus(_,s){states.push(s)}
    };
    const client=(bytes:number)=>new VaultClient("",keys,db,adapter,"host",new OpenBudget(bytes));
    return {db,shown,states,problems,keys,client};
}
for(const scenario of ['pinned','unpublished','publication','supersession','supersession beside a paused item'] as const)
test('list wait on restart: '+scenario,async t=>{
    const {keys,db,client}=rig(),writer=client(10000),item=id(),inc=id(),opening='11'.repeat(32);
    t.after(()=>db.close());
    const base={...writer['initial'](item,inc,'note'),deleted:false,path:'note.md',content:'old',rev:1,op:id()};
    const frame=async(head:Opened)=>({t:'item' as const,rev:head.rev,seq:head.rev,at:0,...await writer.codec.put({
        head,inc,item,op:head.op,epoch:head.epoch,expect:head.rev-1,path:head.path,deleted:false,
        hold:false,keep:[],release:[],chunks:[]},()=>assert.fail('inline text'))});
    const old=await frame(base);
    const waiting=scenario!=='pinned' && scenario!=='unpublished';
    if(waiting)await writer['receive'](old);
    const paused=scenario==='supersession beside a paused item'?{...old,item:id()}:undefined;
    if(paused){await writer['receive'](paused);await writer['pauseSize'](paused.item)}
    Object.assign(keys,{epoch:1});
    const pages=new Map<string,Uint8Array>();
    const ref=await sealHeadList(keys.vaultId,keys.keyFor(1)!,{epoch:1,opening,seq:1},[await listEntry(old,0)],
        async(n,p)=>{pages.set(n,p)},async n=>pages.get(n)!);
    if(scenario==='pinned')await db.cacheInventory(writer['prefix']+'inventory/',ref,pages);
    const statuses:string[]=[];
    let text='',published=false;
    const reader=new VaultClient('',keys,db,{status:s=>statuses.push(s),problem:(_,e)=>assert.fail(String(e)),
        async attach(){return {disk:undefined,adapter:{sample:()=>({value:text,generation:0,diskGeneration:0}),
            prepare(){},alternatePath:()=>base.path,install(q){text=String(q.target);return 'installed'}},
            merge:()=>assert.fail('unexpected local edit')}}},'reader',new OpenBudget(10000));
    const inventory=t.mock.method(reader as unknown as {inventory(epoch:number):Promise<unknown>},'inventory');
    t.mock.method(reader.connection,'verifiedOpening',async()=>opening);
    t.mock.method(InventorySocket,'use',async(_h:string,_k:VaultKeys,_b:OpenBudget,act:(s:unknown)=>Promise<unknown>)=>
        act({reference:async()=>{if(!published)throw new MissingOpening();return ref},chunk:async(n:string)=>pages.get(n)!}));
    const recover=t.mock.method(reader as unknown as {recover():Promise<void>},'recover');
    for(const status of ['connecting','catching up','synced'] as const)reader['changeStatus'](status);
    await recover.mock.calls[0]!.result;
    await Promise.all(reader['tasks'].values());
    if(!waiting){
        assert.equal(statuses[statuses.length-1],'synced');
        await reader.flush(item);
        assert.equal(inventory.mock.callCount(),0);
        return;
    }
    assert.equal(statuses[statuses.length-1],'catching up');
    assert.equal(text,'');
    if(scenario==='publication'){
        published=true;
        await reader.flush(id()); // An ordinary pass can discover the list for another item.
        assert.equal(statuses[statuses.length-1],'synced');
        await reader.flush(item);
        assert.equal(text,'old');
    }else{
        await reader['receive'](await frame({...base,epoch:1,rev:2,op:id(),content:'current'}));
        await Promise.all(reader['tasks'].values());
        assert.equal(text,'current');
    }
    assert.deepEqual(await db.keys(reader['prefix']+'in/'),paused?[reader['inbox'](paused)]:[]);
    assert.equal(statuses[statuses.length-1],'synced');
    const reads=inventory.mock.callCount();
    await reader.flush(item);
    assert.equal(inventory.mock.callCount(),reads);
});

test("relay order and expiry survive a new receiver and cannot re-enable fast saves",async()=>{
    const {client,db,shown}=rig(),v=client(100000),session=id(),item=id();
    let now=Date.now()+1;
    const clock=Date.now;
    const receive=(c:VaultClient,b:Uint8Array)=>c["incomingRelay"](item,b);
    const presence=(order:number,open:boolean)=>v.codec.sealRelay(item,{session,order,expires:now+5000,
        value:{type:"presence",screen:session,open,ask:false}});
    try{
        Date.now=()=>now;
        const first=await presence(1,true),second=await presence(2,false);
        await receive(v,first);await receive(v,second);
        await receive(v,first);await receive(v,second);
        assert.equal(shown.length,2);assert.equal(v["peers"].has(item),false);
        const other=id();
        const earlierElsewhere=await v.codec.sealRelay(other,{session,order:1,expires:now+5000,value:"preview"});
        await v["incomingRelay"](other,earlierElsewhere);assert.equal(shown.length,2);
        const next=client(100000);
        await receive(next,first);assert.equal(shown.length,2);
        const expired=await presence(3,true);
        now+=5001;await receive(next,expired);assert.equal(shown.length,2);
        assert.equal(next["peers"].has(item),false);
    }finally{Date.now=clock;await db.close()}
});
test("a large item pauses durably without fetching chunks or projecting a missing note",async()=>{
    const {keys,db,client,states,problems}=rig();
    const writer=new ItemSeal(keys,{async read(){return undefined},async write(){}},new OpenBudget(16000000));
    const h:Opened={vault:writer.vault,item:id(),incarnation:id(),op:id(),version:1,epoch:0,rev:1,
        kind:"note",deleted:false,path:"large.md",content:"text".repeat(300000),last:{}};
    const saved=await writer.put({head:h,inc:h.incarnation,item:h.item,op:h.op,epoch:0,expect:0,
        path:h.path,deleted:false,hold:false,keep:[],release:[],chunks:[]},async()=>{});
    const wire:Head={...saved,rev:1,seq:1,at:0},v=client(3000);
    assert.ok(wire.chunks.length);
    await v["receive"]({t:"item",...wire});
    await v["drain"](h.item);
    assert.deepEqual(states,["too large for this device"]);
    const restarted=client(3000);
    assert.equal(await restarted.itemStatus(h.item),"too large for this device");
    let opens=0;
    const open=restarted.codec.openLive.bind(restarted.codec);
    restarted.codec.openLive=(...args)=>{opens++;return open(...args)};
    await restarted["drain"](h.item);
    assert.equal(opens,0);assert.equal((await db.keys("item/")).length,0);
    await restarted.retryItem(h.item);assert.equal(opens,1);
    assert.deepEqual(problems,[]);assert.equal((await db.keys(v["prefix"]+"in/")).length,1);
    await db.close();
});
test("a listing with a missing pointer page offers no snapshot",async()=>{
    const {client,db,problems}=rig(),c=client(32000000);
    const refs=Array.from({length:SNAPSHOT_PAGE_REFS},(_,n)=>({item:n.toString(16).padStart(32,"0"),rev:1}));
    const root={t:"snapshot" as const,at:0,id:id(),part:0,count:2,refs,names:new Uint8Array(),epoch:0,chunks:[]};
    c["snapshotRows"]=async(req)=>req.part===undefined?[root]:[];
    assert.deepEqual(await c.snapshots(),[]);assert.match(problems[0]!,/Incomplete snapshot/);
    await db.close();
});

type QuarantineRecord={head:Head;failures:number;lastGeneration:number};
const poison=(item:string,seq=2,head=Uint8Array.of(1,2,3))=>({t:"item" as const,item,inc:id(),op:id(),
    path:"0".repeat(64),rev:1,seq,at:0,epoch:0,deleted:false,chunks:[],head});

test("a path admission failure preserves the sealed delivery and never attaches it",async()=>{
    const {client,db,problems}=rig(),v=client(10000),item=id(),frame=poison(item);
    let attempts=0;
    v.codec.openLive=async()=>{attempts++;throw new InvalidPath("Invalid vault path")};
    await v["receive"](frame);
    const inbox=()=>db.keys(v["prefix"]+"in/");
    const record=async()=>(await db.entries<QuarantineRecord>(v["prefix"]+"unreadable/"+item+"/"))[0]!;
    // Cycles one and two: the row is retained, so the replay keeps re-attempting the delivery.
    await v["drain"](item);
    assert.equal((await inbox()).length,1);
    assert.deepEqual((await record()).head,frame);
    assert.equal((await record()).failures,1);
    assert.deepEqual(problems,["Error: Invalid vault path"]);
    assert.equal((await db.keys("item/")).length,0);
    await v["changeStatus"]("connecting");await v["drain"](item);
    assert.equal((await inbox()).length,1);
    assert.equal((await record()).failures,2);
    // Cycle three: quarantined once — the row is released, one notice, the replay ends.
    await v["changeStatus"]("connecting");await v["drain"](item);
    assert.deepEqual(await inbox(),[]);
    assert.equal((await record()).failures,-1);
    assert.deepEqual(problems,["Error: Invalid vault path","Error: Invalid vault path",
        "Error: A delivery for this item could not be applied; it is kept for review in Ownsync"]);
    // A simulated reconnect delivers nothing for that sequence: the cursor is no longer clamped.
    const attempted=attempts;
    await v["changeStatus"]("connecting");await v["drain"](item);
    assert.equal(attempts,attempted);
    assert.deepEqual(await v.quarantinedDeliveries(),[{item,seq:frame.seq}]);
    await db.close();
});

test("same-cycle retries of a poison frame do not burn the three-cycle budget",async()=>{
    const {client,db,problems}=rig(),v=client(10000),item=id(),frame=poison(item);
    v.codec.openLive=async()=>{throw new InvalidPath("Invalid vault path")};
    for(let n=0;n<3;n++){
        await v["receive"](frame); // a re-delivery inside one connection clears the failure mark
        await v["drain"](item);
    }
    const [record]=await db.entries<QuarantineRecord>(v["prefix"]+"unreadable/"+item+"/");
    assert.equal(record!.failures,1);
    assert.equal((await db.keys(v["prefix"]+"in/")).length,1);
    assert.equal(problems.length,3);
    await db.close();
});

test("transient MissingOpening failures never count toward quarantine",async()=>{
    const {client,db,problems}=rig(),v=client(10000),item=id(),frame=poison(item);
    v.codec.openLive=async()=>{throw new MissingOpening()};
    for(let n=0;n<4;n++){
        await v["receive"](frame);await v["drain"](item);
        await v["changeStatus"]("connecting");
    }
    assert.equal((await db.keys(v["prefix"]+"in/")).length,1);
    assert.deepEqual(await db.keys(v["prefix"]+"unreadable/"),[]);
    assert.deepEqual(problems,[]);
    await db.close();
});

test("a quarantined delivery stays recoverable and can be dropped",async()=>{
    const {client,db,problems}=rig(),v=client(100000),item=id(),inc=id();
    const h:Opened={vault:v.codec.vault,item,incarnation:inc,op:id(),version:1,epoch:0,rev:1,
        kind:"note",deleted:false,path:"kept.md",content:"sealed text",last:{}};
    const saved=await v.codec.put({head:h,item,inc,op:h.op,epoch:0,expect:0,path:h.path,deleted:false,
        hold:false,keep:[],release:[],chunks:[]},async()=>assert.fail("inline note"));
    const wire:Head={...saved,rev:1,seq:5,at:0};
    v.codec.openLive=async()=>{throw new InvalidPath("Invalid vault path")};
    await v["receive"]({t:"item",...wire});
    await v["drain"](item);await v["changeStatus"]("connecting");
    await v["drain"](item);await v["changeStatus"]("connecting");
    await v["drain"](item);
    assert.deepEqual(await db.keys(v["prefix"]+"in/"),[]);
    assert.deepEqual(await v.quarantinedDeliveries(),[{item,seq:5}]);
    const recovered=await v.recoverUnreadable(item,5);
    assert.equal(recovered.kind,"note");
    assert.equal(recovered.content,"sealed text");
    await v.dropQuarantined(item,5);
    assert.deepEqual(await db.keys(v["prefix"]+"unreadable/"),[]);
    await assert.rejects(v.recoverUnreadable(item,5),/Recovery version unavailable/);
    await db.close();
});

test("a legacy bare-Head quarantine record parses conservatively and needs two more cycles",async()=>{
    const {client,db,problems}=rig(),v=client(10000),item=id(),frame=poison(item);
    await db.update<Head,void>(v["prefix"]+"unreadable/"+item+"/"+frame.seq,()=>({put:frame,result:undefined}));
    v.codec.openLive=async()=>{throw new InvalidPath("Invalid vault path")};
    await v["receive"](frame);await v["drain"](item);
    const record=async()=>(await db.entries<QuarantineRecord>(v["prefix"]+"unreadable/"+item+"/"))[0]!;
    assert.equal((await record()).failures,2); // the legacy record already burned one honest cycle
    assert.equal((await db.keys(v["prefix"]+"in/")).length,1);
    await v["changeStatus"]("connecting");await v["drain"](item);
    assert.deepEqual(await db.keys(v["prefix"]+"in/"),[]);
    const kept=await record();
    assert.equal(kept.failures,-1);
    assert.deepEqual(kept.head,frame); // the sealed head survives the format upgrade
    await db.close();
});

test("a second incarnation of one item id opens its own session and a mismatched refused head stays out of the inbox",async t=>{
    const {db,texts,problems,client}=gateRig();
    const v=client();
    t.after(async()=>{void db.close()});
    const item=id();
    // The [0] row pick is the lexicographically first key, so fix the incarnations' order.
    const incA="0".repeat(31)+"1",incB="f".repeat(32);
    // Incarnation A: a settled row with a persisted pending attempt (an unacknowledged put).
    await seedNote(v,db,texts,item,incA,"a.md","A text","A pending edit");
    // Incarnation B: a second stored row for the SAME item id at a HIGHER revision.
    const baseB:Opened={...v["initial"](item,incB,"note"),deleted:false,path:"b.md",rev:5,op:id(),content:"B text"};
    await LocalItem.open(db,{device:"gate",initialBase:baseB,link:v["link"],
        adapter:{sample:()=>({value:"B text",generation:0,diskGeneration:0}),prepare(){},
            install(){return "installed" as const},alternatePath:()=>baseB.path!},
        merge:()=>assert.fail("unexpected merge")},"B text");
    // storedState's [0] pick ignores the higher revision: the item-id lookup opens incarnation A.
    const opened=await v.item(item);
    const openState=await opened.state();
    assert.equal(openState.base.incarnation,incA);
    assert.equal(openState.base.rev,1);
    // The server refuses A's pending put and attaches incarnation B's current head:
    // the head must not seed an inbox row this session can never apply.
    const rowA="item/"+JSON.stringify([v.codec.vault,item,incA]);
    const stored=await db.update<State<Opened,Value>,State<Opened,Value>|undefined>(rowA,s=>({result:s}));
    const op=stored!.attempts![0]!.put.op;
    v["inflight"].set(item,{op,key:item+"/"+incA});
    const seal=async(rev:number,content:string,seq:number):Promise<Head>=>{
        const h:Opened={...baseB,rev,op:id(),content};
        const saved=await v.codec.put({head:h,item,inc:incB,op:h.op,epoch:h.epoch,expect:h.rev-1,
            path:h.path,deleted:false,hold:false,keep:[],release:[],chunks:[]},async()=>assert.fail("inline note"));
        return {...saved,rev,seq,at:0};
    };
    const refusal=await seal(6,"B refusal head",20);
    await v["receive"]({t:"refused",op,reason:"rev",head:refusal});
    await v.settled();
    assert.deepEqual(await db.keys(v["prefix"]+"in/"),[]);
    assert.deepEqual(problems,["Error: Unsupported or mismatched item header"]);
    const record=async()=>(await db.entries<QuarantineRecord>(v["prefix"]+"unreadable/"+item+"/"))[0]!;
    assert.deepEqual((await record()).head,refusal,"the sealed head is kept for review, never silently dropped");
    assert.equal((await record()).failures,1);
    // A frame for incarnation B, higher-rev than the stored A row, applies in B's own session.
    // The host file now shows B's base text, as it would after the replay that seeded the row.
    texts.set(item,"B text");
    const frame=await seal(6,"B frame",30);
    await v["receive"]({t:"item",...frame});
    await v.flush(item);
    assert.deepEqual(await db.keys(v["prefix"]+"in/"),[]);
    assert.equal(texts.get(item),"B frame","the newer incarnation applied");
    assert.deepEqual(problems,["Error: Unsupported or mismatched item header"]);
    // The item-id lookup now resolves to the incarnation the delivery opened,
    // and incarnation A's row keeps its own pending work untouched.
    const current=await v.item(item);
    const currentState=await current.state();
    assert.equal(currentState.base.incarnation,incB);
    assert.equal(currentState.base.rev,6);
    const rowAAfter=await db.update<State<Opened,Value>,State<Opened,Value>|undefined>(rowA,s=>({result:s}));
    assert.equal(rowAAfter!.attempts!.length,1);
    // The refused head remains recoverable from its quarantine record.
    assert.deepEqual(await v.quarantinedDeliveries(),[{item,seq:20}]);
    assert.equal((await v.recoverUnreadable(item,20)).content,"B refusal head");
});

test("a put refusal is answered by the session that sent it even after a newer incarnation opened",async t=>{
    const {db,texts,problems,client}=gateRig();
    const v=client();
    t.after(async()=>{void db.close()});
    const item=id();
    const incA="0".repeat(31)+"1",incB="f".repeat(32);
    // Incarnation A: a settled row with a persisted pending attempt (an unacknowledged put).
    await seedNote(v,db,texts,item,incA,"a.md","A text","A pending edit");
    // Incarnation B: a second stored row for the SAME item id at a HIGHER revision.
    const baseB:Opened={...v["initial"](item,incB,"note"),deleted:false,path:"b.md",rev:5,op:id(),content:"B text"};
    await LocalItem.open(db,{device:"gate",initialBase:baseB,link:v["link"],
        adapter:{sample:()=>({value:"B text",generation:0,diskGeneration:0}),prepare(){},
            install(){return "installed" as const},alternatePath:()=>baseB.path!},
        merge:()=>assert.fail("unexpected merge")},"B text");
    // Open A's session first, then B's: the item-id lookup now resolves to B.
    await v.item(item);
    texts.set(item,"B text");
    const newer=await v["open"](baseB);
    assert.equal((await (await v.item(item)).state()).base.incarnation,incB,"the newer incarnation is current");
    // A's put is in flight; the server refuses it and attaches B's current head.
    const rowA="item/"+JSON.stringify([v.codec.vault,item,incA]);
    const storedA=await db.update<State<Opened,Value>,State<Opened,Value>|undefined>(rowA,s=>({result:s}));
    const op=storedA!.attempts![0]!.put.op;
    v["inflight"].set(item,{op,key:item+"/"+incA});
    const hB:Opened={...baseB,rev:6,op:id(),content:"B refusal head"};
    const saved=await v.codec.put({head:hB,item,inc:incB,op:hB.op,epoch:hB.epoch,expect:hB.rev-1,
        path:hB.path,deleted:false,hold:false,keep:[],release:[],chunks:[]},async()=>assert.fail("inline note"));
    const refusal:Head={...saved,rev:6,seq:40,at:0};
    await v["receive"]({t:"refused",op,reason:"rev",head:refusal});
    await v.settled();
    // The refusal reached A's session, not B's: the mismatched head is kept for
    // review, never inboxed, and one problem reports it.
    assert.deepEqual(await db.keys(v["prefix"]+"in/"),[]);
    assert.deepEqual(problems,["Error: Unsupported or mismatched item header"]);
    const record=async()=>(await db.entries<QuarantineRecord>(v["prefix"]+"unreadable/"+item+"/"))[0]!;
    assert.deepEqual((await record()).head,refusal);
    assert.equal((await record()).failures,1);
    // B's session handled nothing: its row keeps its settled state...
    const stateB=await newer.state();
    assert.equal(stateB.base.incarnation,incB);
    assert.equal(stateB.base.rev,5);
    assert.equal(stateB.attempts,undefined);
    // ...A's attempt stays pending in A's own row, and the item-id lookup still
    // resolves to B — the answer followed the binding, not the current session.
    const after=await db.update<State<Opened,Value>,State<Opened,Value>|undefined>(rowA,s=>({result:s}));
    assert.equal(after!.attempts!.length,1);
    assert.equal((await (await v.item(item)).state()).base.incarnation,incB);
    assert.equal((await v.recoverUnreadable(item,40)).content,"B refusal head");
});

test("an abandoned snapshot ID restarts the same pointer list under a fresh ID",async()=>{
    const {client,db}=rig(),c=client(100000),old=id(),item=id(),attempts:string[]=[];
    c["snapshotRows"]=async()=>[];
    c.connection.send=f=>{
        if(f.t!=="snapshotPut")return false;
        attempts.push(f.id);
        queueMicrotask(()=>void c["receive"]({t:"snapshotAnswer",id:f.id,reason:f.id===old?"id":"ok"}));
        return true;
    };
    const published=await c.snapshotPut([{item,rev:1}],["kept.md"],old);
    assert.notEqual(published,old);assert.deepEqual(attempts,[old,published]);
    assert.equal((await db.keys(c["prefix"]+"snapshot/")).length,0);
    await db.close();
});

test("a snapshot restores expired name chunks without changing its frozen manifest",async()=>{
    const {client,db}=rig(),c=client(16000000),refs=[],names=[];
    for(let i=0;i<280;i++){refs.push({item:id(),rev:1});names.push(("x".repeat(240)+"/").repeat(16)+i)}
    c["snapshotRows"]=async()=>[];
    const pieces=new Set<string>(),heads:Uint8Array[]=[];
    c["upload"]=async p=>{pieces.add(p.id)};
    c.connection.send=f=>{
        if(f.t!=="snapshotPut")return false;
        heads.push(f.names);assert.ok(f.chunks.length);
        if(heads.length===1)pieces.clear();
        const reason=f.chunks.every(n=>pieces.has(n))?"ok":"chunk";
        queueMicrotask(()=>void c["receive"]({t:"snapshotAnswer",id:f.id,reason}));
        return true;
    };
    await c.snapshotPut(refs,names);
    assert.equal(heads.length,2);assert.deepEqual(heads[0],heads[1]);
    await db.close();
});

test("the snapshot day record answers done days and trims to the newest 31",async()=>{
    const {client,db}=rig(),c=client(100000);
    try{
        assert.equal(await c.snapshotDayCached(100),false);
        await c.snapshotDayDone(100);
        assert.equal(await c.snapshotDayCached(100),true);
        assert.equal(await c.snapshotDayCached(101),false);
        for(let day=101;day<140;day++)await c.snapshotDayDone(day);
        const days=(await db.entries<{days:number[]}>(c["prefix"]+"snapshot-days"))[0]!.days;
        assert.equal(days.length,31);
        assert.equal(days[0],139);
        assert.equal(days[30],109);
        assert.equal(await c.snapshotDayCached(109),true);
        assert.equal(await c.snapshotDayCached(108),false);
        // The day record must not look like a pending snapshot to the resume scan.
        assert.equal((await db.keys(c["prefix"]+"snapshot/")).length,0);
    }finally{await db.close()}
});

test("a durable item epoch protects a clash before a new client has attached the item",async()=>{
    const {client,db}=rig(),c=client(3000),item=id(),inc=id();
    const row="item/"+JSON.stringify([c.codec.vault,item,inc]);
    await db.update(row,()=>({put:{base:{epoch:1,rev:2}},result:undefined}));
    const wire={item,inc,epoch:0,rev:4,seq:1,at:0,deleted:false,head:Uint8Array.of(0),
        chunks:[],path:"0".repeat(64),op:id()};
    let opened=false;c.codec.openLive=async()=>{opened=true;throw Error("unexpected open")};
    await assert.rejects(c["openCurrent"](wire,1,async()=>new Uint8Array()),/predates item epoch/);
    assert.equal(opened,false);await db.close();
});

test('confirmed local attachment pieces retire only after exact file readback',async()=>{
    const {db,keys}=rig();let disk:Uint8Array|undefined;
    const item=id(),inc=id(),c=new VaultClient('',keys,db,{
        readAttachment:async()=>disk,status(){},problem(){},async attach(){throw Error('unexpected')}
    },'writer',new OpenBudget(100000));
    try{
        const bytes=Uint8Array.of(1,2,3),ref=await c.codec.stageAttachment(bytes);
        const oldKey=keys.keyFor(0),newKey=randomBytes(32);
        Object.assign(keys,{epoch:1,keyFor:(epoch:number)=>epoch===0?oldKey:newKey});
        const base:Opened={vault:c.codec.vault,item,incarnation:inc,kind:'attachment',rev:1,epoch:1,
            op:id(),path:'file.bin',version:1,deleted:false,last:{},content:ref};
        const local=await LocalItem.open(db,{device:'writer',initialBase:base,link:c['link'],
            adapter:{sample:()=>({value:ref,generation:0,diskGeneration:0}),install:()=>'installed',prepare(){},alternatePath:()=>''},
            merge:(_,a)=>({value:a,hunks:[]})},ref);
        c['sessions'].set(item+"/"+base.incarnation,Promise.resolve(local));
        c['current'].set(item,item+"/"+base.incarnation);
        const pieces=()=>db.keys(c['prefix']+'chunk/');
        assert.equal((await pieces()).length,1);
        disk=Uint8Array.of(3,2,1);assert.equal(await c.attachmentWritten(item,ref),false);
        disk=undefined;assert.equal(await c.attachmentWritten(item,ref),false);
        assert.equal((await pieces()).length,1);
        const remote=new Map<string,Uint8Array>();
        const published=await c.codec.put({head:base,op:base.op,expect:0,epoch:1,path:base.path,item,inc,deleted:false,keep:[],release:[],hold:false,chunks:ref.chunks},
            async p=>{remote.set(p.id,p.sealed)});
        c['chunk']=async n=>{const bytes=remote.get(n);assert.ok(bytes);return bytes};
        assert.notEqual(published.chunks[0],ref.chunks[0]);
        const received=c['prefix']+'received/'+ref.hash+'/'+published.chunks[0];
        await db.update(received,()=>({put:bytes,result:undefined}));
        const [confirmedPiece]=await pieces();
        const privateCopy=await c.codec.stageAttachment(bytes);
        disk=bytes;assert.equal(await c.attachmentWritten(item,ref),true);
        assert.ok(!(await pieces()).includes(confirmedPiece!), 'confirmed staging bytes must be retired');
        assert.deepEqual(await db.keys(received),[]);
        assert.equal((await pieces()).length,1,'a second private upload owns its own staging bytes');
        disk=undefined;assert.deepEqual(await c.codec.attachment(ref),bytes);
        remote.clear();assert.deepEqual(await c.codec.attachment(privateCopy),bytes);
    }finally{await db.close()}
});
test('receiving live frames performs no per-frame database write',async()=>{
    const {client,db,shown}=rig(),v=client(100000),item=id(),session=id();
    const now=Date.now;
    try{
        const issued=now()+1;Date.now=()=>issued;
        for(let order=1;order<=3;order++)await v['incomingRelay'](item,await v.codec.sealRelay(item,{session,order,expires:issued+5000,value:'preview'}));
        assert.equal(shown.length,3);
        assert.deepEqual(await db.keys(v['prefix']+'live'),[]);
    }finally{Date.now=now;await db.close()}
});

test('packed rotation pages fit the supplied budget and are reused after restart',async t=>{
    const {keys,db,client}=rig(),epoch=1;
    Object.assign(keys,{epoch});
    const candidate={item:id(),rev:1,epoch:0,head:Uint8Array.of(1)};
    const probe=await listEntry(candidate,0);
    const rows=Array.from({length:99},(_,i)=>({...probe,item:i.toString(16).padStart(32,'0')})).concat(probe);
    const pages=new Map<string,Uint8Array>();
    const ref=await sealHeadList(keys.vaultId,keys.keyFor(epoch)!,{epoch,opening:"11".repeat(32),seq:1},rows,async(n,p)=>{pages.set(n,p)},async n=>pages.get(n)!);
    let reads=0;
    const mock={reference:async()=>ref,chunk:async(n:string)=>{reads++;return pages.get(n)!}};
    t.mock.method(InventorySocket,'use',async(_h:string,_k:VaultKeys,_b:OpenBudget,act:(s:typeof mock)=>Promise<unknown>)=>act(mock));
    try{
        for(const c of [client(30000),client(30000)])
            { t.mock.method(c.connection,'verifiedOpening',async()=> '11'.repeat(32));
                assert.equal(await c['permits'](epoch,candidate as Head,0),true); }
        assert.equal(reads,1);
    }finally{await db.close()}
});

test('a screen can open a quiet missing item offline and answer through the vault client',async()=>{
    const {keys,db}=rig(),item=id(),states:string[]=[];
    let file:string|undefined;
    const adapter={
        sample:()=>({value:file??'',generation:0,diskGeneration:0}),
        install(q:{target:unknown}){file=String(q.target);return 'installed' as const},
        prepare(){},alternatePath:()=>{throw Error('unexpected rename')}
    };
    const c=new VaultClient('',keys,db,{status(){},problem(){},itemStatus(_,s){states.push(s)},
        async attach(){return {disk:file,adapter,merge:(_,mine)=>({value:mine,hunks:[]})}}
    },'device',new OpenBudget(100000));
    try{
        const head:Opened={...c['initial'](item,id(),'note'),deleted:false,path:'n.md',rev:1,op:id(),content:'saved'};
        file='saved';
        await LocalItem.open(db,{device:'device',initialBase:head,link:c['link'],adapter,merge:(_,m)=>({value:m,hunks:[]})},'saved');
        file=undefined;
        const local=await c.item(item);
        assert.equal(local.missing,true);assert.equal(await c.itemStatus(item),'missing on this device');
        await c.answerMissing(item,'bring back');
        assert.equal(file,'saved');assert.equal(await local.enqueue(),undefined);
        assert.deepEqual(states,['missing on this device','ready']);
    }finally{await db.close()}
});

test('inventory caches verified pages and retires previous epochs even across late fetches',async t=>{
    const {readInventory}=await import('../../src/engine/client/inventory.ts');
    const {keys,db}=rig();t.after(()=>db.close());
    const prefix='review/',key=keys.keyFor(0)!,pages=new Map<string,Uint8Array>();
    const make=(epoch:number)=>sealHeadList(keys.vaultId,key,{epoch,opening:"11".repeat(32),seq:1},[],async(n,p)=>{pages.set(n,p)},async n=>pages.get(n)!);
    const load=(ref:Awaited<ReturnType<typeof make>>,bytes=key,chunk=async(n:string)=>pages.get(n)!)=>
        readInventory(db,prefix,keys.vaultId,bytes,ref.epoch,new OpenBudget(4096),async()=>ref.opening,read=>read({reference:async()=>ref,chunk}),()=>{});
    const old=await make(1),next=await make(2);
    await assert.rejects(load(old,new Uint8Array(32).fill(37)));
    assert.deepEqual(await db.keys(prefix+'inventory/'),[]);
    let fetched!:()=>void,resume!:()=>void;
    const paused=new Promise<void>(r=>fetched=r),gate=new Promise<void>(r=>resume=r);
    const late=load(old,key,async n=>{fetched();await gate;return pages.get(n)!});
    await paused;
    try{
        await load(old);assert.equal((await db.keys(prefix+'inventory/1')).length,2);
        await load(next);
    }finally{resume()}
    await assert.rejects(late);
    assert.deepEqual(await db.keys(prefix+'inventory/1'),[]);
    await assert.rejects(load(old),/superseded/);
    assert.equal((await db.keys(prefix+'inventory/2')).length,2);
    await db.update(prefix+'inventory/2/'+next.chunks[0],()=>({remove:true,result:undefined}));
    await readInventory(db,prefix,keys.vaultId,key,2,new OpenBudget(4096),
        ()=>assert.fail('the durable pin supplies its opening'),read=>read({
            reference:()=>assert.fail('a missing page cannot replace the pin'),
            chunk:async n=>{assert.equal(n,next.chunks[0]);return pages.get(n)!}
        }),()=>{});
    assert.equal((await db.keys(prefix+'inventory/2')).length,2);
});

test("a malformed pin survives first adoption, including a competing commit", async t=>{
    const {readInventory}=await import('../../src/engine/client/inventory.ts');
    const {keys,db}=rig();t.after(()=>db.close());
    const key=keys.keyFor(0)!,pages=new Map<string,Uint8Array>();
    const ref=await sealHeadList(keys.vaultId,key,{epoch:1,opening:"11".repeat(32),seq:1},[],
        async(n,p)=>{pages.set(n,p)},async n=>pages.get(n)!);
    for(const invalid of [undefined,null,{epoch:1,chunks:ref.chunks,seq:1}])for(const race of [false,true]){
        const prefix=id()+'/',pin=prefix+'inventory/1';
        const write=()=>db.update(pin,()=>({put:invalid,result:undefined}));
        if(!race)await write();
        let fetched=false;
        await assert.rejects(readInventory(db,prefix,keys.vaultId,key,1,new OpenBudget(4096),async()=>ref.opening,
            read=>read({reference:async()=>ref,chunk:async n=>{
                fetched=true;if(race)await write();return pages.get(n)!;
            }}),()=>{}));
        assert.equal(fetched,race);
        assert.deepEqual(await db.keys(prefix),[pin]);
        assert.deepEqual(await db.entries(IDBKeyRange.only(pin)),[invalid]);
    }
});

test("incomplete shared membership reads reconnect only their owning socket",async t=>{
    const {client,keys,db,problems}=rig(),link=client(4096).connection;
    const sockets:object[]=[];
    const WebSocket=globalThis.WebSocket;
    Object.assign(globalThis,{WebSocket:class {constructor(){sockets.push(this)}close(){}}});
    t.after(()=>Object.assign(globalThis,{WebSocket}));
    t.after(async()=>{link.disconnect();await db.close()});
    let release!:()=>void;
    let fail!:(error:Error)=>void;
    const opening=t.mock.fn(()=>new Promise<undefined>((resolve,reject)=>{release=()=>resolve(undefined);fail=reject}));
    Object.assign(keys,{openingHash:opening});
    link.connect();
    const a=link.verifiedOpening(0,[]),b=link.verifiedOpening(0,[]);
    await Promise.resolve();
    assert.equal(opening.mock.callCount(),1);
    release();assert.deepEqual(await Promise.all([a,b]),[undefined,undefined]);
    assert.deepEqual(problems,["Error: Missing verified epoch opening"]);
    await new Promise<void>(resolve=>{
        const connect=link.connect.bind(link);
        t.mock.method(link,'connect',()=>{connect();resolve()});
    });
    assert.equal(sockets.length,2);
    const obsolete=link.verifiedOpening(0,[]);
    await Promise.resolve();link.disconnect();link.connect();
    fail(Error('obsolete membership read'));await obsolete;
    assert.equal(link['socket'],sockets[2]);assert.equal(problems.length,1);
});

for (const dirty of [false, true]) test("typing Restore holds the replaced head in History; dirty editor " + dirty, async t => {
    const {db,client} = rig(), c = client(100000), drafts = new TypingStore(id(),indexedDB,e => { throw e; });
    const sql = new DatabaseSync(":memory:");
    t.after(async () => { sql.close(); await drafts.close(); await db.close(); });
    // Run the production Worker store on SQLite with its clock inside one History window.
    const {ItemStore} = createJiti(import.meta.url)("../../../server/src/items.ts");
    let now = Date.UTC(2026,0,1);
    const store = new ItemStore({
        sql:{exec(query:string,...args:SQLInputValue[]) {
            const rows = sql.prepare(query).all(...args);
            return Object.assign(rows,{toArray:()=>rows});
        }},
        transactionSync(run:()=>unknown) {
            sql.exec("BEGIN");
            try { const result = run(); sql.exec("COMMIT"); return result; }
            catch (e) { sql.exec("ROLLBACK"); throw e; }
        }
    },()=>now);
    store.init();
    const item = id(), inc = id(), noChunk = () => assert.fail("short notes fit inline");
    function accept(p:Put) {
        now += 2000;
        assert.deepEqual(store.put(p,0,false).answer,{t:"ok",rev:p.expect+1,op:p.op});
    }
    async function read(rev:number,n=0) {
        const version:Head|undefined = store.version(item,rev,n,false);
        assert.ok(version);
        const {content} = await c.codec.open(version,n,noChunk);
        assert.equal(typeof content,"string");
        return content as string;
    }
    const copy = new TypingCopy(drafts,item,inc);
    await copy.track(EditorState.create({doc:"Mon"}).update({changes:{from:0,to:3,insert:"Tue"}}));
    // The dirty editor will match an independently openable History version.
    const seed = dirty ? ["Mon","Fri!","Fri"] : ["Mon","Fri"];
    let head = c["initial"](item,inc,"note");
    for (const [i,content] of seed.entries()) {
        head = {...head,op:id(),rev:i+1,path:"note.md",deleted:false,content};
        accept(await c.codec.put({head,op:head.op,inc,item,epoch:0,path:head.path,deleted:false,expect:i,
            hold:dirty && content==="Fri",keep:[],release:[],chunks:[]},noChunk));
    }
    const disk = await read(head.rev);
    assert.equal(disk,"Fri");
    let editor = disk, generation = 0;
    const port = {sample:()=>({value:editor,generation,diskGeneration:0}),prepare(){},
        install(q:{target:Value}) { assert.ok(typeof q.target==="string"); editor=q.target; generation++; return "installed" as const; },
        alternatePath:()=>assert.fail("unexpected rename")};
    const local = await LocalItem.open(db,{device:"writer",initialBase:head,link:c["link"],adapter:port,
        merge:()=>assert.fail("guarded replacement must not merge")},disk);
    c["sessions"].set(item+"/"+head.incarnation,Promise.resolve(local));
    c["current"].set(item,item+"/"+head.incarnation);
    if (dirty) { editor += "!"; generation++; }
    const reviewed = port.sample(), source = dirty ? head.rev-1 : head.rev;
    const [offer] = await drafts.offers(async()=>[{open:()=>read(source)}]);
    assert.ok(offer);
    assert.equal(await read(source),reviewed.value);
    if (!dirty) assert.deepEqual(offer.missing,[{start:0,removed:"Fri",inserted:"Tue"}]);
    let target = reviewed.value;
    for (const {start,removed,inserted} of offer.missing.slice().reverse()) {
        assert.equal(target.slice(start,start+removed.length),removed);
        target = target.slice(0,start) + inserted + target.slice(start+removed.length);
    }
    assert.ok(target.includes("Tue"));
    assert.equal(await c.replace(item,target,reviewed,head.op),true);
    const put = await local.enqueue();
    assert.ok(put?.hold);
    assert.deepEqual(put.keep.map(p=>p.content),dirty ? [reviewed.value] : []);
    accept(await c.codec.put(put,noChunk));
    const history:VersionInfo[] = store.versions(item,false);
    assert.ok(history.some(v=>v.rev===head.rev && v.n===0 && v.reason==="hold"));
    assert.equal(await read(head.rev),"Fri");
    assert.equal(await read(head.rev+1),target);
    if (dirty) {
        assert.ok(history.some(v=>v.rev===head.rev+1 && v.n===1 && v.reason==="clash"));
        assert.equal(await read(head.rev+1,1),reviewed.value);
    }
});

test('initial enrolment waits for the final catch-up, a settled install, and a current connection',async t=>{
    const {db,keys,client}=rig();
    t.after(()=>db.close());
    const sender=client(100000),item=id(),inc=id();
    const h={...sender['initial'](item,inc,'note'),rev:1,op:id(),deleted:false,path:'preexisting.md',content:'same'};
    const wire={...await sender.codec.put({head:h,item,inc,op:h.op,expect:0,epoch:0,path:h.path,deleted:false,
        hold:false,keep:[],release:[],chunks:[]},async()=>assert.fail('small inline note')),t:'item' as const,rev:1,seq:1,at:0};
    let releaseRead!:()=>void, enteredAttach!:()=>void;
    const held=new Promise<void>(resolve=>{releaseRead=resolve});
    const attaching=new Promise<void>(resolve=>{enteredAttach=resolve});
    let released=0,joins=0;
    const writer=new VaultClient('',keys,db,{
        status(){},problem:(_,error)=>assert.fail(String(error)),
        async attach(_head,_read,stored){
            enteredAttach();
            await held;
            return {disk:stored?'same':undefined,join:stored?undefined:()=>{joins++;return 'same'},
                adapter:{sample:()=>({value:'same',generation:0,diskGeneration:0}),prepare(){},
                    alternatePath:()=>assert.fail('unexpected conflict path'),install:()=>assert.fail('joined file was written')},
                merge:()=>assert.fail('matching file was merged')};
        }
    },'reader',new OpenBudget(100000));
    writer.afterCatchUp=async()=>{released++;writer.afterCatchUp=undefined};
    const passes=t.mock.method(writer,'syncPass');
    writer['changeStatus']('catching up');
    await writer['receive'](wire);
    assert.equal(released,0);
    assert.equal(passes.mock.callCount(),0);
    writer['changeStatus']('synced'); // Connection emits this after the final checkpoint.
    await attaching;
    assert.equal(released,0);
    writer['changeStatus']('offline');
    releaseRead();
    await passes.mock.calls[0]!.result;
    assert.equal(released,0);
    writer['changeStatus']('connecting');
    writer['changeStatus']('synced');
    await passes.mock.calls[1]!.result;
    assert.equal(released,1);
    assert.equal(joins,1);
    assert.equal((await (await writer.item(item)).state()).base.op,h.op);
    assert.equal(await (await writer.item(item)).enqueue(),undefined);
    await writer.syncPass();
    await writer.settled();
    assert.equal(released,1);
    const reopened=new VaultClient('',keys,db,writer['adapter'],'restart',new OpenBudget(100000));
    await reopened.openKnown();
    assert.equal((await (await reopened.item(item)).state()).base.op,h.op);
    assert.equal(joins,1);
});
test("the versions listing pages once the Worker reports the paging release",async t=>{
    const {db,keys}=rig(),worker="0.2.13";
    t.after(()=>db.close());
    const c=new VaultClient('',keys,db,{status(){},problem:(_,e)=>assert.fail(String(e)),
        workerVersion:()=>worker,async attach(){throw Error("unexpected attachment")}},'gate',new OpenBudget(100000));
    const sent:ItemClientFrame[]=[];
    t.mock.method(c.connection,'send',(f:ItemClientFrame)=>{sent.push(f);return true});
    const item=id(),info=(n:number)=>({t:'versionInfo' as const,item,rev:2,n,at:0,reason:'clash',size:5});
    const listing=c.versions(item);
    // The gate opened with the paged request, whose cursor starts above the newest row.
    assert.deepEqual(sent[0],{t:"versionsPage",item,rev:Number.MAX_SAFE_INTEGER,n:Number.MAX_SAFE_INTEGER});
    for(let n=401;n>=2;n--)await c['receive'](info(n)); // the Worker's first page: a full row budget
    await c['receive']({t:"versionsMore",item,rev:2,n:2});
    // The continuation follows the cursor the Worker sent: the last row of the page.
    assert.deepEqual(sent[1],{t:"versionsPage",item,rev:2,n:2});
    await c['receive'](info(1));
    await c['receive']({t:"versionsDone",item});
    const rows=await listing;
    assert.equal(rows.length,401);
    assert.equal(rows[0]!.n,401);
    assert.equal(rows[rows.length-1]!.n,1);
});
test("an absent, older or malformed Worker version keeps the legacy single-turn versions request",async t=>{
    const {db,keys}=rig();
    t.after(()=>db.close());
    for(const worker of [undefined,"0.2.12","garbage"] as const) {
        // undefined means no hook at all; the rest report a version the gate refuses.
        const hook = worker===undefined ? {} : {workerVersion:()=>worker};
        const c=new VaultClient('',keys,db,{status(){},problem:(_,e)=>assert.fail(String(e)),
            ...hook,async attach(){throw Error("unexpected attachment")}},'gate',new OpenBudget(100000));
        const sent:ItemClientFrame[]=[];
        t.mock.method(c.connection,'send',(f:ItemClientFrame)=>{sent.push(f);return true});
        const item=id(),listing=c.versions(item);
        assert.deepEqual(sent,[{t:"versions",item}]);
        await c['receive']({t:"versionInfo",item,rev:2,n:2,at:0,reason:"clash",size:5});
        await c['receive']({t:"versionInfo",item,rev:2,n:1,at:0,reason:"clash",size:5});
        await c['receive']({t:"versionsDone",item});
        assert.equal((await listing).length,2);
        assert.equal(sent.length,1); // no paged request was ever sent
    }
});

test("presence renews every fifteen seconds only with a peer and stops on close", async t => {
    t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
    const {client,db}=rig(),v=client(100000),item=id(),session=id();
    const sent:{at:number;open:boolean;ask:boolean}[]=[];
    v.relay=async (_item,value)=>{
        const {open,ask}=value as {open:boolean;ask:boolean};
        sent.push({at:Date.now(),open,ask});
        return true;
    };
    t.after(async()=>{v["clearPresenceWake"]();await db.close()});
    const receive=async(order:number,value:unknown)=>v["incomingRelay"](item,await v.codec.sealRelay(item,{
        session,order,expires:Date.now()+5000,value
    }));
    await v.focus(item,true);
    assert.deepEqual(sent.splice(0),[{at:1000,open:true,ask:true}]);
    t.mock.timers.tick(30000);
    assert.deepEqual(sent,[]);
    await receive(1,{type:"presence",screen:session,open:true,ask:false});
    const joined=Date.now();
    t.mock.timers.tick(14999);
    assert.deepEqual(sent,[]);
    t.mock.timers.tick(1);
    assert.deepEqual(sent,[{at:joined+15000,open:true,ask:false}]);
    t.mock.timers.tick(5000);
    await receive(2,{session,baseRev:"head",n:1,block:0});
    t.mock.timers.tick(10000);
    assert.deepEqual(sent.slice(1),[{at:joined+30000,open:true,ask:false}]);
    await v.focus(item,false);
    assert.deepEqual(sent.slice(2),[{at:joined+30000,open:false,ask:false}]);
    t.mock.timers.tick(30000);
    assert.equal(sent.length,3);
    assert.equal(v["presenceWake"],undefined);
});

test("presence drops at thirty seconds, with fast-save eligibility held to five seconds", async t => {
    t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
    const {client,db}=rig(),v=client(100000),item=id(),session=id();
    v.relay=async()=>true;
    t.after(async()=>{v["clearPresenceWake"]();await db.close()});
    await v.focus(item,true);
    t.mock.timers.tick(1);
    await v["incomingRelay"](item,await v.codec.sealRelay(item,{
        session,order:1,expires:Date.now()+5000,value:{type:"presence",screen:session,open:true,ask:false}
    }));
    assert.equal(v["peers"].get(item)?.get(session)?.liveUntil,Date.now()+5000);
    t.mock.timers.tick(29999);
    assert.deepEqual(v.present(item),[session]);
    t.mock.timers.tick(1);
    assert.deepEqual(v.present(item),[]);
    assert.equal(v["peers"].has(item),false);
    assert.equal(v["presenceWake"],undefined);
});

test("a throwing presence handler still replies to an ask", async t => {
    t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
    const {client,db}=rig(),v=client(100000),item=id(),session=id();
    const sent:unknown[]=[];
    v.relay=async (_item,value)=>{sent.push(value);return true};
    t.after(async()=>{v["clearPresenceWake"]();await db.close()});
    await v.focus(item,true);
    v["adapter"].relay=()=>{throw Error("bad adapter")};
    t.mock.timers.tick(1);
    const sealed=await v.codec.sealRelay(item,{
        session,order:1,expires:Date.now()+5000,value:{type:"presence",screen:session,open:true,ask:true}
    });
    await assert.rejects(v["incomingRelay"](item,sealed),/bad adapter/);
    assert.deepEqual(sent.map(value=>(value as {ask:boolean}).ask),[true,false]);
});

type TestPresence={type:"presence";screen:string;open:boolean;ask:boolean};
function presenceFrame(session:string,ask=false):TestPresence {
    return {type:"presence",screen:session,open:true,ask};
}
test("disconnect and an offline status prevent further timed renewals",async t=>{
    t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
    const {client,db}=rig();
    t.after(()=>db.close());
    for(const stop of [(v:VaultClient)=>v.disconnect(),(v:VaultClient)=>v["changeStatus"]("offline")]){
        const v=client(100000),item=id(),session=id(),sent:unknown[]=[];
        v.relay=async (_item,value)=>{sent.push(value);return true};
        v.connection.disconnect=()=>{};
        await v.focus(item,true);
        t.mock.timers.tick(1);
        await v["incomingRelay"](item,await v.codec.sealRelay(item,{
            session,order:1,expires:Date.now()+5000,value:presenceFrame(session)
        }));
        assert.ok(v["presenceWake"]);
        stop(v);
        assert.equal(v["presenceWake"],undefined);
        t.mock.timers.tick(30000);
        assert.equal(sent.length,1);
    }
});

test("two focused notes renew on their own cadence through one timer",async t=>{
    t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
    const {client,db}=rig(),v=client(100000),a=id(),b=id(),session=id();
    t.after(async()=>{v["clearPresenceWake"]();await db.close()});
    const sent:[string,number][]=[];
    v.relay=async item=>{sent.push([item,Date.now()]);return true};
    async function open(item:string,order:number){
        await v.focus(item,true);
        t.mock.timers.tick(1);
        await v["incomingRelay"](item,await v.codec.sealRelay(item,{
            session,order,expires:Date.now()+5000,value:presenceFrame(session)
        }));
        return Date.now();
    }
    const atA=await open(a,1);
    t.mock.timers.tick(5000);
    const atB=await open(b,2);
    assert.equal(v["presenceWake"]?.at,atA+15000);
    sent.length=0;
    t.mock.timers.tick(atA+15000-Date.now());
    assert.deepEqual(sent,[[a,atA+15000]]);
    assert.equal(v["presenceWake"]?.at,atB+15000);
    t.mock.timers.tick(atB+15000-Date.now());
    assert.deepEqual(sent,[[a,atA+15000],[b,atB+15000]]);
});

test("two clients recover a collapsed roster with one ask and one reply",async t=>{
    t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
    const {client,db,shown}=rig(),a=client(100000),b=client(100000),item=id();
    t.after(async()=>{a["clearPresenceWake"]();b["clearPresenceWake"]();await db.close()});
    let drop=false;
    const packets:{sender:string;ask?:boolean}[]=[];
    function wire(src:VaultClient,dst:VaultClient){
        let order=0;
        src.relay=async (item,value)=>{
            const {type,ask}=value as {type?:string;ask?:boolean};
            packets.push({sender:src.sessionId,ask:type==="presence"?ask:undefined});
            assert.ok(packets.length<=6,"unexpected repeating presence reply");
            if(!drop)await dst["incomingRelay"](item,await src.codec.sealRelay(item,{
                session:src.sessionId,order:++order,expires:Date.now()+5000,value
            }));
            return true;
        };
    }
    wire(a,b);wire(b,a);
    t.mock.timers.tick(1);
    await a.focus(item,true);
    await b.focus(item,true);
    assert.deepEqual(a.present(item),[b.sessionId]);
    assert.deepEqual(b.present(item),[a.sessionId]);
    packets.length=0;
    drop=true;
    t.mock.timers.tick(15000);
    assert.equal(packets.length,2);
    assert.ok(packets.every(packet=>packet.ask===false));
    t.mock.timers.tick(15000);
    assert.deepEqual(a.present(item),[]);
    assert.deepEqual(b.present(item),[]);
    drop=false;
    packets.length=0;shown.length=0;
    const edit={session:b.sessionId,baseRev:"head",n:1,from:0,to:0,insert:"a"};
    await b.relay(item,edit);
    assert.deepEqual(packets,[
        {sender:b.sessionId,ask:undefined},{sender:a.sessionId,ask:true},{sender:b.sessionId,ask:false}
    ]);
    assert.deepEqual(a.present(item),[b.sessionId]);
    assert.deepEqual(b.present(item),[a.sessionId]);
    assert.deepEqual(shown,[presenceFrame(a.sessionId,true),presenceFrame(b.sessionId)]);
    await b.relay(item,{...edit,n:2,insert:"ab"});
    assert.deepEqual(shown[shown.length-1],{...edit,n:2,insert:"ab"});
    assert.equal(packets.length,4);
});

test("unknown activity probes only focused notes, and never admits the sender",async t=>{
    t.mock.timers.enable({apis:["Date","setTimeout"],now:1000});
    const {client,shown,db}=rig(),v=client(100000),item=id(),other=id(),session=id(),sent:unknown[]=[];
    t.after(async()=>{v["clearPresenceWake"]();await db.close()});
    v.relay=async (_item,value)=>{sent.push(value);return true};
    await v.focus(item,true);
    sent.length=0;
    t.mock.timers.tick(1);
    const move={session,baseRev:"head",n:1,block:0};
    const receive=async(item:string,order:number,value:unknown)=>v["incomingRelay"](item,await v.codec.sealRelay(item,{
        session,order,expires:Date.now()+5000,value
    }));
    await receive(other,1,move);
    await receive(item,2,{...move,session:id()});
    await receive(item,3,{...move,block:"invalid"});
    assert.deepEqual(sent,[]);
    await receive(item,4,move);
    await receive(item,5,{...move,n:2});
    assert.deepEqual(sent,[presenceFrame(v.sessionId,true)]);
    assert.deepEqual(shown,[]);
    assert.deepEqual(v.present(item),[]);
    assert.equal(v["live"].has(session),false);
    t.mock.timers.tick(15000);
    await receive(item,6,{...move,n:3});
    assert.equal(sent.length,2);
});

test("a transient empty editor during same-text catch-up does not strand the projection",async t=>{
    const {client,db}=rig(),c=client(100000),item=id(),inc=id(),mine="Right's saved text";
    t.after(()=>db.close());
    const base={...c["initial"](item,inc,"note"),op:id(),rev:2,path:"Passage.md",deleted:false,content:mine};
    const head={...base,op:id(),rev:3};
    let editor=mine,generation=0,opening=false,verifies=0,writes=0,puts=0;
    const port=new ProjectionPort<Opened,Value>(()=> {
        const value=opening?"":editor;
        opening=false;
        return {value,generation,diskGeneration:3};
    },()=>assert.fail("unexpected rename"),async q=>{
        assert.equal(q.target,mine);
        writes++;
        return {kind:"installed"};
    });
    const verify=port.verify.bind(port);
    port.verify=q=>{
        if(++verifies===1)opening=true; // The view is present but has not hydrated on the preflight sample.
        return verify(q);
    };
    const local=await LocalItem.open(db,{
        device:"right",initialBase:base,link:c["link"],adapter:port,merge:()=>assert.fail("unexpected merge"),
    },mine);
    c["sessions"].set(item+"/"+base.incarnation,Promise.resolve(local));
    c["current"].set(item,item+"/"+base.incarnation);
    c["status"]="synced";
    c.connection.send=frame=>{
        assert.equal(frame.t,"put");
        puts++;
        return true;
    };
    await local.pull(head);
    await c.flush(item);
    const settled=await local.state(), observed=local.sample();
    assert.equal(settled.base.op,head.op);
    assert.equal(settled.base.content,mine);
    assert.equal(observed.value,mine);
    assert.ok(!settled.dirty);
    assert.equal(await local.enqueue(),undefined);
    assert.equal(c["inflight"].has(item),false);
    assert.equal(puts,0);
    // An unrelated stale click cannot publish or leave another operation queued.
    assert.equal(await c.resolve(item,{...observed,value:mine},
        base.op,[0,mine.length],mine,"Left's text",[]),false);
    const waiting=await c.waitingReason(item,settled);
    const writesBeforeEdit=writes;

    editor += " plus a real edit";
    generation++;
    await c.flush(item);
    assert.equal((await local.enqueue())?.head.content,editor);
    assert.equal(puts,1);
    assert.equal(waiting,undefined);
    assert.equal(writesBeforeEdit,1);
});

// Reconnect-gate fixtures: a settled vault on a database that counts item-row
// transactions, an attach adapter whose host view is the texts map (the file
// session.ts reads from disk), and a client factory over the same storage.
class GateDatabase extends ClientDatabase{
    itemReads=0;keysScans=0;
    async update<T,R>(key:string,change:(old:T|undefined)=>{put?:T;remove?:true;result:R}):Promise<R>{
        if(key.startsWith('item/'))this.itemReads++;
        return super.update<T,R>(key,change);
    }
    async keys(prefix:string){this.keysScans++;return super.keys(prefix)}
}
function gateRig(merge:(base:Value,mine:Value)=>{value:Value;hunks:readonly unknown[]}=
    ()=>assert.fail('unexpected merge')){
    const key=randomBytes(32);
    const keys={vaultId:randomBytes(16),epoch:0,keyFor:()=>key,state:{}} as unknown as VaultKeys;
    const db=new GateDatabase(id());
    const texts=new Map<string,string>(),problems:string[]=[];
    const adapter:VaultAdapter={status(){},problem(_,e){problems.push(String(e))},
        async attach(h){
            return {disk:texts.get(h.item)??'',adapter:{sample:()=>({value:texts.get(h.item)??'',generation:0,diskGeneration:0}),
                prepare(){},alternatePath:()=>h.path!,
                install(q){texts.set(h.item,String(q.target));return 'installed'}},
                merge};
        }};
    const client=()=>new VaultClient('',keys,db,adapter,'gate',new OpenBudget(100000));
    return {keys,db,texts,problems,adapter,client};
}
// One settled note row; with `pending`, the row instead carries a persisted
// pending attempt the way an offline save leaves it (disk and mine at the new
// text, base at the old one, attempt left sending).
async function seedNote(v:VaultClient,db:ClientDatabase,texts:Map<string,string>,item:string,inc:string,
                        path:string,content:string,pending?:string){
    texts.set(item,pending??content);
    const base:Opened={...v['initial'](item,inc,'note'),deleted:false,path,rev:1,op:id(),content};
    await LocalItem.open(db,{device:'gate',initialBase:base,link:v['link'],
        adapter:{sample:()=>({value:texts.get(item)!,generation:0,diskGeneration:0}),prepare(){},
            install(q:{target:unknown}){texts.set(item,String(q.target));return 'installed' as const},
            alternatePath:()=>base.path!},
        merge:()=>assert.fail('unexpected merge')},pending??content);
    if(pending!==undefined){
        const rowKey='item/'+JSON.stringify([v.codec.vault,item,inc]);
        const stored=await db.update<State<Opened,Value>,State<Opened,Value>|undefined>(rowKey,s=>({result:s}));
        assert.ok(stored);
        const op=id();
        const attempt={put:{op,item,inc,epoch:0,expect:stored.base.rev,path:stored.base.path,deleted:false,
            hold:false,keep:[],release:[],chunks:[],
            head:{...stored.base,op,rev:stored.base.rev+1,content:pending}},
            mine:pending,sending:true};
        await db.update<State<Opened,Value>,void>(rowKey,s=>({put:{...s!,disk:pending,mine:pending,attempts:[attempt]},result:undefined}));
    }
    return base;
}

test('a persisted pending offline edit publishes on the first sweep after restart',async t=>{
    const {db,texts,problems,client}=gateRig();
    t.after(async()=>{void db.close()});
    const item=id(),inc=id();
    await seedNote(client(),db,texts,item,inc,'note.md','saved text','saved text typed offline before closing');
    const sent:{t:string;op?:string;expect?:number}[]=[];
    const reader=client();
    reader.connection.send=f=>{sent.push(f);return true};
    await reader.openKnown(); // restart: startup opens every item and publishes nothing
    assert.equal(sent.length,0);
    const passes=t.mock.method(reader,'syncPass');
    reader['changeStatus']('connecting');
    reader['changeStatus']('synced'); // the first post-startup sweep is full by design
    await passes.mock.calls[0]!.result;
    await reader.settled();
    const put=sent.find(f=>f.t==='put');
    assert.ok(put,'the first sweep publishes the persisted pending edit');
    // The worker's acknowledgement clears the attempt: the edit is fully sent.
    await reader['receive']({t:'ok',op:put.op!,rev:put.expect!+1});
    await reader.settled();
    assert.equal(await (await reader.item(item)).enqueue(),undefined);
    assert.deepEqual(problems,[]);
});

test('a second reconnect sweep performs no state reads for untouched items',async t=>{
    const {db,texts,problems,client}=gateRig();
    const v=client();
    t.after(async()=>{v.disconnect();await db.close()});
    const items:string[]=[];
    for(let n=0;n<4;n++)items.push(id()),await seedNote(v,db,texts,items[n]!,id(),`note ${n}.md`,'settled '+n);
    await v.openKnown();
    const passes=t.mock.method(v,'syncPass');
    const sweep=async()=>{v['changeStatus']('connecting');v['changeStatus']('synced');
        await passes.mock.calls[passes.mock.calls.length-1]!.result;await v.settled()};
    await sweep(); // the full startup pass settles the gate
    assert.equal(v['settledOnce'],true);
    db.itemReads=0;
    await sweep(); // a later reconnect with no mutations and no inbox rows
    assert.equal(db.itemReads,0,'untouched items cost zero state()/turn reads');
    for(const item of items)assert.equal(await v.itemStatus(item),'ready');
    assert.deepEqual(problems,[]);
});

test('a host-mutation flow with no marking-method call still publishes on reconnect',async t=>{
    const {db,texts,problems,client}=gateRig();
    const v=client();
    t.after(async()=>{v.disconnect();await db.close()});
    const item=id(),inc=id();
    await seedNote(v,db,texts,item,inc,'gate.md','saved');
    const marked=['create','replace','resolve','restoreVersion','answerMissing','retryItem'] as const;
    const spies=marked.map(name=>t.mock.method(v,name));
    const puts:{op:string;expect:number}[]=[];
    v.connection.send=f=>{if(f.t==='put')puts.push({op:f.op,expect:f.expect});return true};
    await v.openKnown();
    const passes=t.mock.method(v,'syncPass');
    v['changeStatus']('connecting');
    v['changeStatus']('synced');
    await passes.mock.calls[0]!.result;
    await v.settled(); // startup sync settles the gate
    assert.equal(v['settledOnce'],true);
    assert.equal(puts.length,0);
    // The Obsidian modify path (session.ts observe): a save while offline mutates
    // through LocalItem only — no marking method of the original list is involved.
    v['changeStatus']('offline');
    const local=await v.item(item);
    const text='saved then typed offline';
    texts.set(item,text);
    await local.diskSaved(text,local.captureDiskSave());
    await v.flush(item);
    for(const spy of spies)assert.equal(spy.mock.callCount(),0);
    assert.deepEqual(await db.keys(v['prefix']+'in/'),[]);
    const pending=await local.enqueue();
    assert.ok(pending && pending.head.content==='saved then typed offline');
    assert.equal(v['touchedItems'].has(item),true,'flush marks the host-mutation path');
    // Reconnect: the gated sweep must still publish it.
    v['changeStatus']('connecting');
    v['changeStatus']('synced');
    await passes.mock.calls[1]!.result;
    await v.settled();
    assert.equal(puts.length,1);
    assert.equal(puts[0]!.op,pending.op);
    await v['receive']({t:'ok',op:puts[0]!.op,rev:puts[0]!.expect+1});
    await v.settled();
    assert.equal(await local.enqueue(),undefined);
    assert.deepEqual(problems,[]);
});

test('a put sent during the settling pass and never acknowledged re-sends on reconnect',async t=>{
    const {db,texts,problems,client}=gateRig();
    const v=client();
    t.after(async()=>{v.disconnect();await db.close()});
    const item=id(),inc=id();
    await seedNote(v,db,texts,item,inc,'drop.md','saved','saved typed offline before the drop');
    const puts:{op:string;expect:number}[]=[];
    v.connection.send=f=>{if(f.t==='put')puts.push({op:f.op,expect:f.expect});return true};
    await v.openKnown();
    const passes=t.mock.method(v,'syncPass');
    const sweep=async()=>{v['changeStatus']('connecting');v['changeStatus']('synced');
        await passes.mock.calls[passes.mock.calls.length-1]!.result;await v.settled()};
    await sweep(); // the settling pass sends the persisted put
    assert.equal(puts.length,1);
    assert.equal(v['settledOnce'],true);
    assert.equal(v['touchedItems'].has(item),true,'the send site marks the item');
    // The connection drops before any ok arrives: the gated reconnect must
    // re-send the unacknowledged put rather than skip its item.
    await sweep();
    assert.equal(puts.length,2,'the gated sweep re-sends the unacknowledged put');
    assert.equal(puts[1]!.op,puts[0]!.op);
    await v['receive']({t:'ok',op:puts[1]!.op,rev:puts[1]!.expect+1});
    await v.settled();
    assert.equal(await (await v.item(item)).enqueue(),undefined);
    assert.deepEqual(problems,[]);
});

test('a put refused at its first dispatch re-sends on reconnect and retires after the acknowledgement',async t=>{
    const {db,texts,problems,client}=gateRig();
    const v=client();
    t.after(async()=>{v.disconnect();await db.close()});
    const item=id(),inc=id();
    await seedNote(v,db,texts,item,inc,'fail.md','saved','saved typed offline before the drop');
    const puts:{op:string;expect:number;refused:boolean}[]=[];
    // The settling pass prepares the put but the connection refuses the frame:
    // no dispatch, no inflight — and the settle clear already ran before it.
    let refuse=true;
    v.connection.send=f=>{if(f.t==='put'){puts.push({op:f.op,expect:f.expect,refused:refuse});if(refuse)return false}return true};
    await v.openKnown();
    const passes=t.mock.method(v,'syncPass');
    const sweep=async()=>{v['changeStatus']('connecting');v['changeStatus']('synced');
        await passes.mock.calls[passes.mock.calls.length-1]!.result;await v.settled()};
    await sweep(); // the settling pass: preparation mark, dispatch refused
    assert.equal(puts.length,1);
    assert.equal(puts[0]!.refused,true,'the settling-pass dispatch was refused');
    assert.equal(v['settledOnce'],true);
    assert.equal(v['touchedItems'].has(item),true,'the preparation mark survives the refused dispatch');
    // The gated reconnect re-sends the SAME operation, not a new one.
    refuse=false;
    await sweep();
    assert.equal(puts.length,2);
    assert.equal(puts[1]!.refused,false);
    assert.equal(puts[1]!.op,puts[0]!.op,'the gated sweep retries the refused op');
    // The acknowledgement clears the attempt and retires the mark.
    await v['receive']({t:'ok',op:puts[1]!.op,rev:puts[1]!.expect+1});
    await v.settled();
    assert.equal(await (await v.item(item)).enqueue(),undefined);
    assert.equal(v['touchedItems'].has(item),false,'a clean acknowledgement retires the mark');
    // A later clean sweep pays nothing for this item.
    db.itemReads=0;
    await sweep();
    assert.equal(db.itemReads,0);
    assert.deepEqual(problems,[]);
});

test('a chunk refusal keeps the pending put marked so reconnect re-sends it',async t=>{
    const {db,texts,problems,client}=gateRig();
    const v=client();
    t.after(async()=>{v.disconnect();await db.close()});
    const item=id(),inc=id();
    await seedNote(v,db,texts,item,inc,'chunk.md','saved','saved typed offline before the refusal');
    const puts:{op:string;expect:number}[]=[];
    v.connection.send=f=>{if(f.t==='put')puts.push({op:f.op,expect:f.expect});return true};
    await v.openKnown();
    const passes=t.mock.method(v,'syncPass');
    const sweep=async()=>{v['changeStatus']('connecting');v['changeStatus']('synced');
        await passes.mock.calls[passes.mock.calls.length-1]!.result;await v.settled()};
    await sweep(); // the settling pass sends the put
    assert.equal(puts.length,1);
    // The worker answers with a chunk refusal: the attempt stays pending, the
    // item is blocked, and the answer's retire check must keep the mark.
    await v['receive']({t:'refused',op:puts[0]!.op,reason:'chunk',head:null});
    await v.settled();
    assert.equal(v['touchedItems'].has(item),true,'a refusal keeping work keeps the mark');
    const pending=await (await v.item(item)).enqueue();
    assert.ok(pending && pending.op===puts[0]!.op,'the attempt stays pending');
    // Reconnect clears the block; the gated sweep re-sends the SAME operation.
    await sweep();
    assert.equal(puts.length,2);
    assert.equal(puts[1]!.op,puts[0]!.op);
    // The acknowledgement then clears the attempt and retires the mark.
    await v['receive']({t:'ok',op:puts[1]!.op,rev:puts[1]!.expect+1});
    await v.settled();
    assert.equal(await (await v.item(item)).enqueue(),undefined);
    assert.equal(v['touchedItems'].has(item),false);
    assert.deepEqual(problems,['Error: Put refused: chunk']);
});

test('a replacement queued behind a running answer keeps its mark across the offline drop',async t=>{
    const key=randomBytes(32);
    const keys={vaultId:randomBytes(16),epoch:0,keyFor:()=>key,state:{}} as unknown as VaultKeys;
    const db=new GateDatabase(id());
    const texts=new Map<string,string>(),problems:string[]=[];
    // Production keeps the editor view and the disk file separate: sample() reads
    // the editor, install writes the file, and a host save reports the file.
    const editor=new Map<string,string>(),file=new Map<string,string>();
    // A gate in the projection verify parks the answer's follow-up publish
    // mid-action, so a mutation can be queued behind it deterministically.
    let hold=false,parked=false,resume:(value:{kind:'installed'})=>void=()=>{};
    const adapter:VaultAdapter={status(){},problem(_,e){problems.push(String(e))},
        async attach(h){
            return {disk:file.get(h.item),adapter:{sample:()=>({value:editor.get(h.item)!,generation:0,diskGeneration:0}),
                prepare(){},alternatePath:()=>h.path!,
                install(q){file.set(h.item,String(q.target));return 'installed' as const},
                verify(){if(hold){hold=false;parked=true;return new Promise<{kind:'installed'}>(r=>{resume=r})}
                    return Promise.resolve({kind:'installed'})}},
                merge:()=>assert.fail('unexpected merge')};
        }};
    const v=new VaultClient('',keys,db,adapter,'gate',new OpenBudget(100000));
    t.after(async()=>{v.disconnect();await db.close()});
    const item=id(),inc=id();
    await seedNote(v,db,texts,item,inc,'race.md','saved','typed offline before the answer');
    editor.set(item,texts.get(item)!);file.set(item,texts.get(item)!);
    // The host save after an offline edit: Obsidian wrote the editor's text.
    const save=async()=>{file.set(item,editor.get(item)!);
        const local=await v.item(item);
        await local.diskSaved(file.get(item)!,local.captureDiskSave())};
    const puts:{op:string;expect:number}[]=[];
    v.connection.send=f=>{if(f.t==='put')puts.push({op:f.op,expect:f.expect});return true};
    await v.openKnown();
    const passes=t.mock.method(v,'syncPass');
    v['changeStatus']('connecting');
    v['changeStatus']('synced');
    await passes.mock.calls[0]!.result;
    await v.settled(); // the settling pass sends the put
    assert.equal(puts.length,1);
    // Park the answer's handler inside its follow-up publish.
    hold=true;
    await v['receive']({t:'ok',op:puts[0]!.op,rev:puts[0]!.expect+1});
    await new Promise<void>(resolve=>{const check=()=>{parked?resolve():setTimeout(check,0)};check()});
    // Queue the replacement behind the parked answer, then drop the connection
    // before the answer's tail (and retire) or the replacement's action can run.
    // The editor still shows the old text while the parked tail's freeze observes
    // it (a mid-flight answer must not capture not-yet-accepted editor text); the
    // screen passed to replace matches the editor at queue time.
    const observed={value:editor.get(item)!,generation:0,diskGeneration:0};
    const replacement=v.replace(item,'typed a replacement during the answer',observed,puts[0]!.op);
    v['changeStatus']('offline');
    resume({kind:'installed'}); // the answer's tail completes and retires — after the queue, before the replacement
    assert.equal(await replacement,true);
    // The host view now shows the accepted replacement; Obsidian's autosave
    // reports it as the new disk contents.
    editor.set(item,'typed a replacement during the answer');
    await save();
    await v.settled();
    // The replacement's action marked after the answer's retire; its offline
    // publish froze a durable held attempt (freeze runs before publish's offline
    // status guard) without ever reaching the preparation site.
    assert.equal(v['touchedItems'].has(item),true);
    const local=await v.item(item);
    const pending=await local.enqueue();
    assert.ok(pending && pending.head.content==='typed a replacement during the answer');
    assert.equal(pending.hold,true);
    assert.equal(puts.length,1);
    // The gated reconnect publishes the replacement; the acknowledgement clears
    // the attempt. The mark stays for now — the held replacement leaves dirty
    // set (the disk report is outstanding), which the retire condition counts
    // as pending work.
    v['changeStatus']('connecting');
    v['changeStatus']('synced');
    await passes.mock.calls[1]!.result;
    await v.settled();
    assert.equal(puts.length,2);
    assert.equal(puts[1]!.op,pending.op);
    await v['receive']({t:'ok',op:puts[1]!.op,rev:puts[1]!.expect+1});
    await v.settled();
    assert.equal(await local.enqueue(),undefined);
    assert.equal(v['touchedItems'].has(item),true,'dirty work keeps the mark past the ack');
    // The next host save clears dirty — the item is fully clean and retires at
    // the acknowledgement of the further edit it produces.
    editor.set(item,'typed a replacement during the answer, then more');
    await save();
    assert.equal((await local.state()).dirty,false);
    await v.flush(item);
    await v.settled();
    assert.equal(puts.length,3);
    await v['receive']({t:'ok',op:puts[2]!.op,rev:puts[2]!.expect+1});
    await v.settled();
    assert.equal(await local.enqueue(),undefined);
    assert.equal(v['touchedItems'].has(item),false);
    assert.deepEqual(problems,[]);
});

test('a daily-limit settle keeps the marks of items with durable pending work',async t=>{
    const {db,texts,problems,client}=gateRig();
    const v=client();
    t.after(async()=>{v.disconnect();await db.close()});
    const item=id(),inc=id();
    await seedNote(v,db,texts,item,inc,'limit.md','saved text');
    const puts:{op:string;expect:number}[]=[];
    v.connection.send=f=>{if(f.t==='put')puts.push({op:f.op,expect:f.expect});return true};
    await v.openKnown();
    // An Obsidian-style offline save: the host reports the new disk contents;
    // flush marks in-chain and freezes a durable attempt that cannot dispatch.
    const local=await v.item(item);
    texts.set(item,'saved text typed offline before the daily limit');
    await local.diskSaved(texts.get(item)!,local.captureDiskSave());
    await v.flush(item);
    await v.settled();
    assert.ok(await local.enqueue(),'the offline save froze a durable attempt');
    // The first sweep runs at daily limit: nothing dispatches, the attempt stays,
    // and the settle's retirement pass must keep the item's mark.
    const passes=t.mock.method(v,'syncPass');
    v['changeStatus']('connecting');
    v['changeStatus']('daily limit');
    await passes.mock.calls[0]!.result;
    await v.settled();
    assert.equal(puts.length,0);
    assert.equal(v['settledOnce'],true);
    assert.equal(v['touchedItems'].has(item),true,'the settle retirement pass keeps pending marks');
    // The gated sweep at synced publishes the durable attempt.
    v['changeStatus']('connecting');
    v['changeStatus']('synced');
    await passes.mock.calls[1]!.result;
    await v.settled();
    assert.equal(puts.length,1);
    await v['receive']({t:'ok',op:puts[0]!.op,rev:puts[0]!.expect+1});
    await v.settled();
    assert.equal(await local.enqueue(),undefined);
    assert.equal(v['touchedItems'].has(item),false);
    assert.deepEqual(problems,[]);
});

test('a created item is marked before its first durable placement',async t=>{
    const {db,problems,client}=gateRig();
    const v=client();
    t.after(async()=>{v.disconnect();await db.close()});
    // Prevent create's trailing flush from publishing: the mark must already
    // exist when the placement itself becomes durable. The no-op implementation
    // matters — a bare mock would call through to the real flush.
    const flush=t.mock.method(v,'flush',async()=>{});
    const item=await v.create('created.md','note');
    assert.equal(flush.mock.callCount(),1);
    assert.equal(v['touchedItems'].has(item),true,'the mark lands with the placement, before any publish');
    const state=await (await v.item(item)).state();
    assert.equal(state.placement?.path,'created.md');
    assert.equal(state.placement?.deleted,false);
    assert.deepEqual(problems,[]);
});

test('a fresh client marks disk-loaded pending work at its first pass',async t=>{
    const {db,texts,problems,client}=gateRig();
    const item=id(),inc=id();
    // Client A persists a pending offline edit, then closes.
    await seedNote(client(),db,texts,item,inc,'fresh.md','saved text','saved text typed offline before closing');
    // A fresh client B opens the same vault: the attempt is durable on disk and
    // B's in-memory mark set starts empty.
    const b=client();
    t.after(async()=>{b.disconnect();await db.close()});
    const puts:{op:string;expect:number}[]=[];
    b.connection.send=f=>{if(f.t==='put')puts.push({op:f.op,expect:f.expect});return true};
    await b.openKnown();
    assert.equal(b['touchedItems'].has(item),false);
    // B's first sweep runs at daily limit: nothing dispatches, but the first
    // pass's mark-or-retire reconciliation must claim the disk-loaded work.
    const passes=t.mock.method(b,'syncPass');
    b['changeStatus']('connecting');
    b['changeStatus']('daily limit');
    await passes.mock.calls[0]!.result;
    await b.settled();
    assert.equal(puts.length,0);
    assert.equal(b['settledOnce'],true);
    assert.equal(b['touchedItems'].has(item),true,'the first pass marks disk-loaded pending work');
    // The gated sweep at synced publishes it; the acknowledgement retires.
    b['changeStatus']('connecting');
    b['changeStatus']('synced');
    await passes.mock.calls[1]!.result;
    await b.settled();
    assert.equal(puts.length,1);
    await b['receive']({t:'ok',op:puts[0]!.op,rev:puts[0]!.expect+1});
    await b.settled();
    assert.equal(await (await b.item(item)).enqueue(),undefined);
    assert.equal(b['touchedItems'].has(item),false);
    assert.deepEqual(problems,[]);
});

test('a fresh client marks a drained inbox item whose attempt survives the first pass',async t=>{
    // A real merge: the drained delivery combines with the local pending text
    // instead of failing like the assert.fail default of the other rigs.
    const {db,texts,problems,client}=gateRig((base,mine)=>({value:mine,hunks:[]}));
    const item=id(),inc=id();
    // Client A persists a pending offline edit and a catch-up inbox frame, then closes.
    const a=client();
    await seedNote(a,db,texts,item,inc,'inbox.md','saved text','saved text typed offline before closing');
    const h:Opened={...a['initial'](item,inc,'note'),deleted:false,path:'inbox.md',rev:2,op:id(),
        content:'a newer delivery from another device'};
    const saved=await a.codec.put({head:h,item,inc,op:h.op,expect:1,epoch:0,path:h.path,deleted:false,
        hold:false,keep:[],release:[],chunks:[]},async()=>assert.fail('inline note'));
    await a['receive']({t:'item',...saved,rev:2,seq:3,at:0});
    await a.settled();
    // A fresh client B opens the same vault and runs its first sweep at daily limit.
    const b=client();
    t.after(async()=>{b.disconnect();await db.close()});
    const puts:{op:string;expect:number}[]=[];
    b.connection.send=f=>{if(f.t==='put')puts.push({op:f.op,expect:f.expect});return true};
    await b.openKnown();
    assert.equal(b['touchedItems'].has(item),false);
    const passes=t.mock.method(b,'syncPass');
    b['changeStatus']('connecting');
    b['changeStatus']('daily limit');
    await passes.mock.calls[0]!.result;
    await b.settled();
    // The inbox drained; the merged delivery left a durable attempt that could
    // not dispatch; the reconciliation marked the item.
    assert.deepEqual(await db.keys(b['prefix']+'in/'),[]);
    assert.equal(puts.length,0);
    const local=await b.item(item);
    const pending=await local.enqueue();
    assert.ok(pending,'the drained delivery leaves a durable attempt');
    assert.equal(pending.head.content,'saved text typed offline before closing');
    assert.equal(b['settledOnce'],true);
    assert.equal(b['touchedItems'].has(item),true,'the first pass reconciles inbox items too');
    // The gated sweep at synced publishes it; the acknowledgement retires.
    b['changeStatus']('connecting');
    b['changeStatus']('synced');
    await passes.mock.calls[1]!.result;
    await b.settled();
    assert.equal(puts.length,1);
    assert.equal(puts[0]!.op,pending.op);
    await b['receive']({t:'ok',op:puts[0]!.op,rev:puts[0]!.expect+1});
    await b.settled();
    assert.equal(await local.enqueue(),undefined);
    assert.equal(b['touchedItems'].has(item),false);
    assert.deepEqual(problems,[]);
});

test('a transient publish failure on the first pass strands no durable attempt',async t=>{
    const {db,texts,problems,client}=gateRig();
    const item=id(),inc=id();
    // One durable offline edit, loaded from disk by a fresh client.
    await seedNote(client(),db,texts,item,inc,'strand.md','saved text','saved text typed offline before the failure');
    const v=client();
    t.after(async()=>{v.disconnect();await db.close()});
    const puts:{op:string;expect:number}[]=[];
    v.connection.send=f=>{if(f.t==='put')puts.push({op:f.op,expect:f.expect});return true};
    await v.openKnown();
    // One transient startup failure: the first publish's prepare() fails ONCE.
    const real=LocalItem.prototype.prepare;
    let failing=true;
    t.mock.method(LocalItem.prototype,'prepare',function(this:LocalItem<Opened,Value>){
        if(failing){failing=false;throw Error('Transient startup failure')}
        return real.call(this);
    });
    const passes=t.mock.method(v,'syncPass');
    const sweep=async()=>{v['changeStatus']('connecting');v['changeStatus']('synced');
        await passes.mock.calls[passes.mock.calls.length-1]!.result;await v.settled()};
    await sweep();
    assert.equal(puts.length,0);
    assert.deepEqual(problems,['Error: Transient startup failure']);
    const local=await v.item(item);
    assert.ok(await local.enqueue(),'the durable attempt survives the failed publish');
    // Normal operation restored: the next sync pass must send the put.
    await sweep();
    assert.equal(puts.length,1,'the next pass publishes the durable attempt');
    await v['receive']({t:'ok',op:puts[0]!.op,rev:puts[0]!.expect+1});
    await v.settled();
    assert.equal(await local.enqueue(),undefined);
    assert.deepEqual(problems,['Error: Transient startup failure']);
});

async function pendingSiblings(t:import('node:test').TestContext){
    const {db,texts,problems,adapter,client}=gateRig();
    const v=client(),item=id(),incA="0".repeat(31)+"1",incB="f".repeat(32);
    t.after(async()=>{v.disconnect();await db.close()});
    const disk=new Map([[incA,'A pending edit'],[incB,'B pending edit']]);
    const attach=adapter.attach.bind(adapter);
    adapter.attach=async(h,...args)=>{
        const parts=await attach(h,...args);
        return {...parts,disk:disk.get(h.incarnation),adapter:{...parts.adapter,
            sample:()=>({value:disk.get(h.incarnation)!,generation:0,diskGeneration:0}),
            install(q){disk.set(h.incarnation,String(q.target));return 'installed'}}};
    };
    const seed=async(inc:string,path:string,content:string)=>{
        await seedNote(v,db,texts,item,inc,path,content,disk.get(inc)!);
        const row=await db.update<State<Opened,Value>,State<Opened,Value>|undefined>(
            'item/'+JSON.stringify([v.codec.vault,item,inc]),s=>({result:s}));
        return row!.attempts![0]!.put.op;
    };
    const opA=await seed(incA,'a.md','A text'),opB=await seed(incB,'b.md','B text');
    const passes=t.mock.method(v,'syncPass');
    const sweep=async()=>{v['changeStatus']('connecting');v['changeStatus']('synced');
        await passes.mock.calls[passes.mock.calls.length-1]!.result;await v.settled()};
    const answer=async(op:string)=>{await v['receive']({t:'ok',op,rev:2});await v.settled()};
    return {v,item,incA,incB,opA,opB,adapter,disk,problems,sweep,answer};
}

test('a first-pass attach failure leaves that incarnation eligible without stopping its sibling',async t=>{
    const {v,item,incA,opA,opB,adapter,problems,sweep,answer}=await pendingSiblings(t);
    const attach=adapter.attach.bind(adapter);
    let failed=false;
    adapter.attach=async(h,...args)=>{
        if(h.incarnation===incA && !failed){failed=true;throw Error('Transient attach failure')}
        return attach(h,...args);
    };
    const puts:string[]=[];
    v.connection.send=f=>{if(f.t==='put')puts.push(f.op);return true};
    await sweep();
    assert.equal(v['settledOnce'],true);
    assert.deepEqual(puts,[opB],'the sibling sends even though the first row failed to attach');
    await answer(opB);
    await sweep();
    assert.deepEqual(puts,[opB,opA],'the gated sweep retries the failed incarnation');
    await answer(opA);
    assert.equal(v['touchedItems'].has(item),false);
    assert.deepEqual(problems,['Error: Transient attach failure']);
});

test('an answer routes to a pending sibling and keeps its mark when dispatch fails',async t=>{
    const {v,item,opA,opB,problems,sweep,answer}=await pendingSiblings(t);
    const puts:string[]=[];
    let refuseSibling=true;
    v.connection.send=f=>{
        if(f.t!=='put')return true;
        puts.push(f.op);
        return f.op!==opA || !refuseSibling;
    };
    await sweep();
    assert.deepEqual(puts,[opB]);
    await answer(opB);
    assert.deepEqual(puts,[opB,opA],'the answer tail tries to dispatch the sibling');
    assert.equal(v['touchedItems'].has(item),true,'the sibling still needs to send');
    refuseSibling=false;
    await sweep();
    assert.deepEqual(puts,[opB,opA,opA],'the gated sweep retries the same sibling operation');
    await answer(opA);
    assert.equal(v['touchedItems'].has(item),false);
    assert.deepEqual(problems,[]);
});

test('a sibling path refusal publishes its follow-up without changing the host route',async t=>{
    const {v,item,incA,incB,opA,opB,disk,problems,sweep,answer}=await pendingSiblings(t);
    const puts:{op:string;inc:string;expect:number}[]=[];
    v.connection.send=f=>{if(f.t==='put')puts.push({op:f.op,inc:f.inc,expect:f.expect});return true};
    await sweep();
    await answer(opB);
    assert.deepEqual(puts,[{op:opB,inc:incB,expect:1},{op:opA,inc:incA,expect:1}]);
    assert.equal((await (await v.item(item)).state()).base.incarnation,incB);
    await v['receive']({t:'refused',op:opA,reason:'path',head:null});
    await v.settled();
    assert.equal(puts.length,3,'the answered sibling sends its follow-up without a reconnect');
    const follow=puts[2]!;
    assert.equal(follow.inc,incA);
    assert.equal(follow.expect,1);
    assert.notEqual(follow.op,opA);
    const a=await v['localFor'](item,incA);
    assert.equal((await a!.state()).attempts?.find(attempt=>attempt.put.op===follow.op)?.put.head.content,'A pending edit');
    await answer(follow.op);
    assert.equal((await a!.state()).base.content,'A pending edit');
    assert.equal((await (await v.item(item)).state()).base.incarnation,incB);
    assert.deepEqual(disk,new Map([[incA,'A pending edit'],[incB,'B pending edit']]));
    assert.deepEqual(problems,[]);
});

test('a second incarnation of one item id does not hide the first pending edit',async t=>{
    const key=randomBytes(32);
    const keys={vaultId:randomBytes(16),epoch:0,keyFor:()=>key,state:{}} as unknown as VaultKeys;
    const db=new GateDatabase(id());
    // The host view is per incarnation: one item id, two rows, two files.
    const disk=new Map<string,string>(),problems:string[]=[];
    const adapter:VaultAdapter={status(){},problem(_,e){problems.push(String(e))},
        async attach(h){
            const text=disk.get(h.incarnation)??'';
            return {disk:text,adapter:{sample:()=>({value:text,generation:0,diskGeneration:0}),
                prepare(){},alternatePath:()=>h.path!,
                install(q){disk.set(h.incarnation,String(q.target));return 'installed' as const}},
                merge:()=>assert.fail('unexpected merge')};
        }};
    const v=new VaultClient('',keys,db,adapter,'gate',new OpenBudget(100000));
    t.after(async()=>{v.disconnect();await db.close()});
    const item=id(),incA="0".repeat(31)+"1",incB="f".repeat(32);
    const seed=async(inc:string,path:string,content:string)=>{
        const base:Opened={...v['initial'](item,inc,'note'),deleted:false,path,rev:1,op:id(),content};
        disk.set(inc,content);
        await LocalItem.open(db,{device:'gate',initialBase:base,link:v['link'],
            adapter:{sample:()=>({value:disk.get(inc)!,generation:0,diskGeneration:0}),prepare(){},
                install(q:{target:unknown}){disk.set(inc,String(q.target));return 'installed' as const},
                alternatePath:()=>base.path!},
            merge:()=>assert.fail('unexpected merge')},content);
        return base;
    };
    // Incarnation A: a settled row carrying a persisted pending attempt (an
    // unacknowledged offline edit, the way a dropped acknowledgement leaves it).
    const baseA=await seed(incA,'a.md','A text');
    const rowA='item/'+JSON.stringify([v.codec.vault,item,incA]);
    const stored=await db.update<State<Opened,Value>,State<Opened,Value>|undefined>(rowA,s=>({result:s}));
    assert.ok(stored);
    const op=id();
    const attempt={put:{op,item,inc:incA,epoch:0,expect:stored.base.rev,path:stored.base.path,deleted:false,
        hold:false,keep:[],release:[],chunks:[],
        head:{...stored.base,op,rev:stored.base.rev+1,content:'A pending edit'}},
        mine:'A pending edit',sending:true};
    await db.update<State<Opened,Value>,void>(rowA,s=>({put:{...s!,disk:'A pending edit',mine:'A pending edit',attempts:[attempt]},result:undefined}));
    disk.set(incA,'A pending edit');
    // Incarnation B: a clean second row for the SAME item id, sorted after A so
    // startup's last-opened session (the item-id route) resolves to B.
    await seed(incB,'b.md','B text');
    const puts:{op:string;expect:number}[]=[];
    v.connection.send=f=>{if(f.t==='put')puts.push({op:f.op,expect:f.expect});return true};
    await v.openKnown();
    const passes=t.mock.method(v,'syncPass');
    const sweep=async()=>{v['changeStatus']('connecting');v['changeStatus']('synced');
        await passes.mock.calls[passes.mock.calls.length-1]!.result;await v.settled()};
    await sweep();
    assert.equal(puts.length,1,'the hidden incarnation sends its pending edit within the normal sweep');
    assert.equal(puts[0]!.op,op,'the put is the stored attempt, not a new one');
    // Without an acknowledgement the gated sweeps re-send the SAME attempt.
    await sweep();await sweep();
    assert.ok(puts.every(p=>p.op===op),'no sweep invents a new operation');
    assert.equal((await (await v.item(item)).state()).base.incarnation,incA,
        'the item id resolves to the incarnation with pending work');
    await v['receive']({t:'ok',op:puts[0]!.op,rev:puts[0]!.expect+1});
    await v.settled();
    assert.equal(await (await v.item(item)).enqueue(),undefined);
    const sent=puts.length;
    await sweep();
    assert.equal(puts.length,sent,'an acknowledged attempt is never re-sent');
    const rowB='item/'+JSON.stringify([v.codec.vault,item,incB]);
    const afterB=await db.update<State<Opened,Value>,State<Opened,Value>|undefined>(rowB,s=>({result:s}));
    assert.equal(afterB!.base.incarnation,incB);
    assert.equal(afterB!.attempts,undefined,'B keeps its settled state untouched');
    assert.deepEqual(problems,[]);
});

for(const route of ["receipt","restart"] as const)
test("a noticed replay with MissingOpening keeps the cursor released on "+route,async t=>{
    const {client,db,problems}=rig(),v=client(10000),item=id(),frame=poison(item);
    t.after(()=>db.close());
    v.codec.openLive=async()=>{throw new InvalidPath("Invalid vault path")};
    await v["receive"](frame);
    for(let cycle=0;cycle<3;cycle++){
        v["changeStatus"]("connecting");await v["drain"](item);
    }
    const inbox=()=>db.keys(v["prefix"]+"in/");
    const [record]=await db.entries<QuarantineRecord>(v["prefix"]+"unreadable/"+item+"/");
    assert.equal(record!.failures,-1);
    assert.deepEqual(await inbox(),[]);
    const reader=route==="restart"?client(10000):v;
    const open=t.mock.method(reader.codec,"openLive",async()=>{throw new MissingOpening()});
    if(route==="receipt")await reader["receive"](frame);
    else await db.update(reader["inbox"](frame),()=>({put:frame,result:undefined}));
    if(route==="receipt")assert.deepEqual(await inbox(),[]);
    const sink=reader.connection["sink"];
    await sink.checkpoint(frame.seq);
    assert.equal(await sink.cursor(),frame.seq,"the noticed replay cannot clamp the cursor");
    assert.deepEqual(await inbox(),[]);
    if(route==="restart")await db.update(reader["inbox"](frame),()=>({put:frame,result:undefined}));
    await reader["drain"](item);
    assert.deepEqual(await inbox(),[]);
    assert.equal(open.mock.callCount(),0);
    assert.equal(reader["waitingForList"],false);
    assert.equal(problems.filter(p=>p.includes("kept for review")).length,1);
    assert.equal(problems.length,3);
    assert.deepEqual(await db.entries(reader["prefix"]+"unreadable/"+item+"/"),[record]);
    if(route==="receipt"){
        // The same slot alone cannot prove that the sealed delivery is identical.
        const different={...frame,head:Uint8Array.of(4,5,6)};
        await reader["receive"](different);
        await reader["receive"](frame);
        await reader["drain"](item);
        assert.equal(open.mock.callCount(),1);
        assert.equal(await sink.cursor(),frame.seq-1);
        assert.equal(reader["waitingForList"],true);
        assert.deepEqual(await db.entries(reader["prefix"]+"unreadable/"+item+"/"),[record]);
    }
});

test("dropping a quarantine record releases its live inbox row too",async()=>{
    const {client,db}=rig(),v=client(10000),item=id(),frame=poison(item);
    let attempts=0;
    v.codec.openLive=async()=>{attempts++;throw new InvalidPath("Invalid vault path")};
    await v["receive"](frame);
    await v["drain"](item); // the first failure: counting, the inbox row retained
    assert.equal((await db.keys(v["prefix"]+"in/")).length,1);
    assert.equal((await db.entries<QuarantineRecord>(v["prefix"]+"unreadable/"+item+"/")).length,1);
    await v.dropQuarantined(item,frame.seq);
    // Drop clears both stores: the kept copy AND the live inbox row that would
    // otherwise re-pin the cursor and recreate the entry on the next cycle.
    assert.deepEqual(await db.keys(v["prefix"]+"unreadable/"),[]);
    assert.deepEqual(await db.keys(v["prefix"]+"in/"),[]);
    await v["changeStatus"]("connecting");
    await v["drain"](item);
    assert.equal(attempts,1);
    assert.deepEqual(await db.keys(v["prefix"]+"unreadable/"),[]);
    await db.close();
});

for(const matching of [false,true])
test("a noticed refusal head never re-opens or re-notifies (matching incarnation: "+matching+")",async t=>{
    const {db,texts,problems,client}=gateRig();
    const v=client();
    t.after(async()=>{void db.close()});
    const item=id(),incA="0".repeat(31)+"1",incB="f".repeat(32);
    await seedNote(v,db,texts,item,incA,"a.md","A text","A pending edit");
    await v.item(item); // open A's session; the item id resolves to A.
    // Quarantine the (item, seq) slot through the drain path: three honest cycles.
    const frame={...poison(item,7),inc:matching?incA:incB};
    v.codec.openLive=async()=>{throw new InvalidPath("Invalid vault path")};
    await v["receive"](frame);
    await v["drain"](item);
    await v["changeStatus"]("connecting");await v["drain"](item);
    await v["changeStatus"]("connecting");await v["drain"](item);
    assert.deepEqual(await db.keys(v["prefix"]+"in/"),[]);
    const noticed=problems.length; // two honest failures plus the one quarantine notice
    const rowA='item/'+JSON.stringify([v.codec.vault,item,incA]);
    const stored=await db.update<State<Opened,Value>,State<Opened,Value>|undefined>(rowA,s=>({result:s}));
    const op=stored!.attempts![0]!.put.op;
    v["inflight"].set(item,{op,key:item+"/"+incA});
    const open=t.mock.method(v.codec,"openLive",async()=>{throw new MissingOpening()});
    await v["receive"]({t:"refused",op,reason:"rev",head:frame});
    await v.settled();
    assert.equal(problems.length,noticed);
    assert.equal(open.mock.callCount(),0);
    assert.equal((await (await v.item(item)).enqueue())?.op,op);
    assert.deepEqual(await db.keys(v["prefix"]+"in/"),[]);
});

test('a deferred enrollment releases its mark and leaves no durable work',async t=>{
    const key=randomBytes(32);
    const keys={vaultId:randomBytes(16),epoch:0,keyFor:()=>key,state:{}} as unknown as VaultKeys;
    const db=new GateDatabase(id());
    const problems:string[]=[];
    let attached=0;
    const adapter:VaultAdapter={status(){},problem(_,e){problems.push(String(e))},
        // session.ts's enrollment bind: the editor and the disk file disagree,
        // so the enrollment defers and the host catches it.
        async attach(h){
            attached++;
            return {disk:undefined,adapter:{sample:()=>({value:'',generation:0,diskGeneration:0}),
                prepare(){},alternatePath:()=>h.path!,
                install(){return 'installed' as const}},
                merge:()=>assert.fail('unexpected merge'),
                bind:()=>{throw Error('Enrollment deferred')},
                unbind:()=>{}};
        }};
    const v=new VaultClient('',keys,db,adapter,'gate',new OpenBudget(100000));
    t.after(async()=>{v.disconnect();await db.close()});
    const puts:{op:string}[]=[];
    v.connection.send=f=>{if(f.t==='put')puts.push({op:f.op});return true};
    await assert.rejects(v.create('deferred.md','note'),/Enrollment deferred/);
    assert.equal(attached,1);
    assert.equal((await db.keys('item/')).length,0,'the deferral left no durable row');
    assert.equal(v['touchedItems'].size,0,'the creation chain releases the orphan mark');
    // The settle pass confirms it: no phantom item is swept or published.
    const passes=t.mock.method(v,'syncPass');
    v['changeStatus']('connecting');
    v['changeStatus']('synced');
    await passes.mock.calls[0]!.result;
    await v.settled();
    assert.equal(puts.length,0);
    assert.equal(v['touchedItems'].size,0);
    assert.deepEqual(problems,[]);
});

test('a transient open failure in the first pass strands no durable attempt',async t=>{
    const key=randomBytes(32);
    const keys={vaultId:randomBytes(16),epoch:0,keyFor:()=>key,state:{}} as unknown as VaultKeys;
    const db=new GateDatabase(id());
    const disk=new Map<string,string>(),problems:string[]=[];
    const item=id(),incA="0".repeat(31)+"1",incB="f".repeat(32);
    let attachFails=true;
    const adapter:VaultAdapter={status(){},problem(_,e){problems.push(String(e))},
        async attach(h){
            // One transient attachment failure for A's incarnation, then normal.
            if(h.incarnation===incA && attachFails){attachFails=false;throw Error('Transient attachment failure')}
            const text=disk.get(h.incarnation)??'';
            return {disk:text,adapter:{sample:()=>({value:text,generation:0,diskGeneration:0}),
                prepare(){},alternatePath:()=>h.path!,
                install(q){disk.set(h.incarnation,String(q.target));return 'installed' as const}},
                merge:()=>assert.fail('unexpected merge')};
        }};
    const v=new VaultClient('',keys,db,adapter,'gate',new OpenBudget(100000));
    t.after(async()=>{v.disconnect();await db.close()});
    const seed=async(inc:string,path:string,content:string)=>{
        const base:Opened={...v['initial'](item,inc,'note'),deleted:false,path,rev:1,op:id(),content};
        disk.set(inc,content);
        await LocalItem.open(db,{device:'gate',initialBase:base,link:v['link'],
            adapter:{sample:()=>({value:disk.get(inc)!,generation:0,diskGeneration:0}),prepare(){},
                install(q:{target:unknown}){disk.set(inc,String(q.target));return 'installed' as const},
                alternatePath:()=>base.path!},
            merge:()=>assert.fail('unexpected merge')},content);
        return base;
    };
    // A's row carries a persisted pending attempt; B's row is clean.
    const baseA=await seed(incA,'a.md','A text');
    const rowA='item/'+JSON.stringify([v.codec.vault,item,incA]);
    const stored=await db.update<State<Opened,Value>,State<Opened,Value>|undefined>(rowA,s=>({result:s}));
    assert.ok(stored);
    const op=id();
    const attempt={put:{op,item,inc:incA,epoch:0,expect:stored.base.rev,path:stored.base.path,deleted:false,
        hold:false,keep:[],release:[],chunks:[],
        head:{...stored.base,op,rev:stored.base.rev+1,content:'A pending edit'}},
        mine:'A pending edit',sending:true};
    await db.update<State<Opened,Value>,void>(rowA,s=>({put:{...s!,disk:'A pending edit',mine:'A pending edit',attempts:[attempt]},result:undefined}));
    disk.set(incA,'A pending edit');
    await seed(incB,'b.md','B text');
    const puts:{op:string;expect:number}[]=[];
    v.connection.send=f=>{if(f.t==='put')puts.push({op:f.op,expect:f.expect});return true};
    // No openKnown: the first pass itself opens the stored rows, and A's open fails once.
    const passes=t.mock.method(v,'syncPass');
    const sweep=async()=>{v['changeStatus']('connecting');v['changeStatus']('synced');
        await passes.mock.calls[passes.mock.calls.length-1]!.result;await v.settled()};
    await sweep();
    assert.equal(puts.length,0);
    assert.deepEqual(problems,['Error: Transient attachment failure']);
    assert.equal(v['touchedItems'].has(item),true,
        'the failed open still reconciles the durable attempt from its row');
    // Normal operation: the next sweep opens A and publishes its attempt.
    await sweep();
    assert.equal(puts.length,1,'the retry opens the failed incarnation and sends');
    assert.equal(puts[0]!.op,op);
    await v['receive']({t:'ok',op:puts[0]!.op,rev:puts[0]!.expect+1});
    await v.settled();
    assert.equal(await (await v.item(item)).enqueue(),undefined);
    assert.deepEqual(problems,['Error: Transient attachment failure']);
});

test("an active path claim names another item lifetime, never a tombstone's historical name",async t=>{
    const {client,db}=rig(),c=client(100000),item=id(),inc=id();
    t.after(()=>db.close());
    const row=async(state:State<Opened,Value>)=>db.update(
        "item/"+JSON.stringify([c.codec.vault,state.base.item,state.base.incarnation]),()=>({put:state,result:undefined}));
    const live=(i:string,n:string,path:string)=>({...c["initial"](i,n,"note"),op:id(),rev:2,path,deleted:false,content:"x"});
    await row({base:{...live(id(),id(),"Old.md"),deleted:true,deletedFrom:1,content:null},pins:[],writer:"w"});
    assert.equal(await c.pathClaimed("Old.md",item,inc),false); // A tombstone keeps only a historical name.
    await row({base:live(item,id(),"Same.md"),pins:[],writer:"w"});
    assert.equal(await c.pathClaimed("Same.md",item,inc),true); // Another incarnation of the same item id.
    await row({base:live(item,inc,"Mine.md"),pins:[],writer:"w"});
    assert.equal(await c.pathClaimed("Mine.md",item,inc),false); // This exact lifetime.
    const other=live(id(),id(),"From.md");
    await row({base:other,pins:[],writer:"w",previousPath:"From.md",intent:{sample:{value:"x",generation:0,diskGeneration:0},
        target:"x",base:{...other,path:"To.md",rev:3,op:id()},installed:false}});
    assert.equal(await c.pathClaimed("To.md",item,inc),true); // A pending projection's destination.
    assert.equal(await c.pathClaimed("From.md",item,inc),true); // Its file still sits at the old place.
});

test("an unfinished write retries on a bounded backoff, Try now and reconnect, not on its own disk events",async t=>{
    t.mock.timers.enable({apis:["setTimeout"]});
    const {keys,db,problems}=rig(),item=id(),inc=id();
    t.after(()=>db.close());
    let disk="old",writes=0,fail=true;
    const port=()=>new ProjectionPort<Opened,Value>(()=>({value:disk,generation:0,diskGeneration:0}),
        ()=>assert.fail("unexpected rename"),async q=>{
            writes++;
            if(fail){disk="";return {kind:"unfinished",reopen:true,reason:"read back empty"}}
            disk=String(q.target);return {kind:"installed"};
        });
    const c=new VaultClient("",keys,db,{status(){},problem:(_,e)=>problems.push(String(e)),
        async attach(){return {disk,adapter:port(),merge:(_b:Value,m:Value)=>({value:m,hunks:[]})}}},"phone",new OpenBudget(100000));
    t.mock.method(c.connection,"connect",()=>{});
    const base={...c["initial"](item,inc,"note"),op:id(),rev:1,path:"Note.md",deleted:false,content:"old"};
    const local=await LocalItem.open(db,{device:"phone",initialBase:base,link:c["link"],adapter:port(),
        merge:(_b,m)=>({value:m,hunks:[]})},disk);
    c["sessions"].set(item+"/"+inc,Promise.resolve(local));c["current"].set(item,item+"/"+inc);
    await local.pull({...base,op:id(),rev:2,content:"incoming"});
    await c.flush(item);
    assert.equal(writes,1);assert.ok(problems.includes("Error: File write unfinished"));
    for(let i=0;i<3;i++)await c.flush(item); // Late modify events from our own failed write.
    assert.equal(writes,1);
    for(const [wait,total] of [[10_000,2],[60_000,3],[180_000,4]] as const){
        t.mock.timers.tick(wait);await c.settled();
        assert.equal(writes,total);
    }
    t.mock.timers.tick(3_600_000);await c.settled();
    assert.equal(writes,4); // The backoff is bounded.
    c.connect(); // Try now on an existing connection.
    await c.settled();
    assert.equal(writes,5);
    fail=false;
    t.mock.timers.tick(10_000);await c.settled();
    assert.equal(writes,6);assert.equal(disk,"incoming");
    await c.flush(item);assert.equal(writes,6); // Installed: ordinary events run again, with nothing to write.
    assert.equal(c["unfinished"].size,0);
});
