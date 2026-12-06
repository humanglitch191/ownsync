import 'fake-indexeddb/auto';
import {IDBObjectStore} from 'fake-indexeddb';
import assert from 'node:assert/strict';
import test from 'node:test';
import type {Adapter,Header,State,WorkerLink} from '../../src/engine/item.ts';
import {emptiedWrite} from '../../src/engine/item.ts';
import {ClientDatabase} from '../../src/engine/client/database.ts';
import {LocalItem} from '../../src/engine/client/localItem.ts';
import {markdownStrategy} from '../../src/merge/markdown.ts';
import {keepBoth} from '../../src/merge/attachments.ts';

type B=Header & {text:string;last?:Record<string,string>};
function host() {
    const initialBase:B={vault:'vault',item:'id',incarnation:'00000000000000000000000000000001',kind:'note',version:1,
        epoch:1,rev:1,op:'first',path:'p',deleted:false,text:'Mon at ten.'};
    let disk=initialBase.text,editor=disk,generation=0,installed='',writes=0;
    const adapter:Adapter<B,string>={
        sample:()=>({value:editor,generation,diskGeneration:0}),
        alternatePath:()=>{throw Error('unexpected rename')},prepare(){},
        install(intent){
            const stamp=JSON.stringify([intent.base.op,intent.sample.generation,intent.target]);
            if(installed===stamp)return 'installed';
            if(generation!==intent.sample.generation)return 'changed';
            editor=intent.target;generation++;writes++;installed=stamp;return 'installed';
        }
    };
    const link:WorkerLink<B,string>={epoch:()=>1,canWrite:()=>true,supports:()=>true,
        last:b=>b.last??{},open:b=>b.text,seal:(h,text,last)=>({...h,text:text??'',last})};
    const name=crypto.randomUUID(),parts={device:'A',initialBase,link,adapter,merge:markdownStrategy};
    let db=new ClientDatabase(name);
    return {initialBase,parts,db:()=>db,open:()=>LocalItem.open(db,parts,disk),
        async crash(outside?:string){await db.close();db=new ClientDatabase(name);if(outside!==undefined)disk=outside;
            editor=disk;generation=0;installed='';return LocalItem.open(db,parts,disk)},
        type:(value:string)=>{editor=value;generation++},save:()=>disk=editor,
        read:()=>db.entries<State<B,string>>('item/'),editor:()=>editor,writes:()=>writes,close:()=>db.close()};
}
for(const stage of ['accepted','unanswered','incoming'])for(const outside of [false,true]){
    test('IDB restart '+stage+' with outside edit '+outside,async()=>{
        const h=host();let item=await h.open();let head=h.initialBase;
        if(stage==='incoming'){
            head={...head,text:'Tue at ten.',op:'foreign',rev:2};
            await item.pull(head);await item.dispatch();await item.finish();
        }else{
            h.type('Tue at ten.');await item.freeze();
            const put=(await item.enqueue())!;head=put.head;
            if(stage==='accepted'){
                await item.receive({kind:'ok',op:put.op,rev:head.rev});await item.dispatch();await item.finish();
            }
        }
        item=await h.crash(outside?'Mon at noon.':undefined);
        if(outside)assert.ok((await item.state()).pins.some(v=>v.text==='Mon at noon.'));
        item=await h.crash(); // Die again after the startup transaction.
        for(let pass=0;pass<4;pass++){
            await item.dispatch();await item.finish();await item.freeze();
            const p=await item.enqueue();
            if(p){if(p.op!==head.op){assert.equal(p.expect,head.rev);head=p.head}
                await item.receive({kind:'ok',op:p.op,rev:head.rev});if(p.keep.length)await item.pull(head)}
        }
        assert.equal(head.text,'Tue at ten.');assert.equal(h.editor(),head.text);
        await h.close();
    });
}
test('a completed host save before freeze is still a local edit after two crashes',async()=>{
    const h=host();let item=await h.open();h.type('Tue at ten.');await item.diskSaved(h.save());
    item=await h.crash();item=await h.crash();
    await item.freeze();assert.equal((await item.enqueue())?.head.text,'Tue at ten.');await h.close();
});
test('typing during a reopened projection is applied to the recovered head',async()=>{
    const h=host();let item=await h.open();h.type('Tue at ten.');await item.freeze();
    const p=(await item.enqueue())!;await item.receive({kind:'ok',op:p.op,rev:p.head.rev});await item.dispatch();await item.finish();
    item=await h.crash();h.type('Mon at noon.');await item.dispatch();await item.dispatch();await item.finish();
    assert.equal(h.editor(),'Tue at noon.');await item.freeze();
    assert.equal((await item.enqueue())?.head.text,'Tue at noon.');await h.close();
});
test('typing while the database opens is merged against the disk sample',async()=>{
    const h=host();let item=await h.open();h.type('Tue at ten.');await item.freeze();
    const p=(await item.enqueue())!;await item.receive({kind:'ok',op:p.op,rev:p.head.rev});await item.dispatch();await item.finish();
    await h.crash();const opening=h.open();h.type('Mon at noon.');item=await opening;
    await item.dispatch();await item.dispatch();await item.finish();assert.equal(h.editor(),'Tue at noon.');await h.close();
});
test('a put request can succeed and its transaction still abort before publication',async(t)=>{
    const h=host();const item=await h.open();h.type('new');
    const original=IDBObjectStore.prototype.put;
    const fault=t.mock.method(IDBObjectStore.prototype,'put',function(this:IDBObjectStore,value:unknown,key?:IDBValidKey){
        const request=original.call(this,value,key);
        request.addEventListener('success',()=>this.transaction.abort());
        return request;
    });
    const attempted=item.freeze();
    const visible=item.enqueue();
    await assert.rejects(attempted);
    assert.equal(await visible,undefined);
    assert.equal((await h.read())[0]!.attempts?.length??0,0);
    fault.mock.restore();
    await item.freeze();const frozen=await item.enqueue();assert.ok(frozen);
    const boot=await h.crash();assert.deepEqual(await boot.enqueue(),frozen);
    await h.close();
});
test('failed install marker replays a durable intent without a second host edit',async(t)=>{
    const h=host(),item=await h.open();
    await item.pull({...h.initialBase,op:'other',rev:2,text:'new head'});
    const fault=t.mock.method(IDBObjectStore.prototype,'put',()=>{throw new DOMException('full','QuotaExceededError')});
    await assert.rejects(item.dispatch(),{name:'QuotaExceededError'});fault.mock.restore();
    assert.equal(h.writes(),1);assert.equal((await h.read())[0]!.intent?.installed,false);
    await item.dispatch();await item.finish();assert.equal(h.writes(),1);
    assert.equal((await h.read())[0]!.base.rev,2);await h.close();
});
test('separate connections serialize read-modify-write on the same record',async()=>{
    const name=crypto.randomUUID(),db=new ClientDatabase(name),peer=new ClientDatabase(name);
    await Promise.all(Array.from({length:12},(_,i)=>(i%2?db:peer).update<number,void>('n',n=>({put:(n??0)+1,result:undefined}))));
    assert.deepEqual(await peer.entries('n'),[12]);await db.close();await peer.close();
});

test('a writer replacement survives restart and is confined to its item',async()=>{
    const h=host(),first=await h.open();
    const otherBase={...h.initialBase,item:'second'};
    const second=await LocalItem.open(h.db(),{...h.parts,initialBase:otherBase},otherBase.text);
    const original=(await first.state()).writer,secondWriter=(await second.state()).writer;
    assert.notEqual(original,secondWriter);
    h.type('other item draft');await second.freeze();const delayed=(await second.enqueue())!;
    await first.pull({...h.initialBase,rev:2,op:'unknown',last:{[original]:'unknown'}});
    const replacement=(await first.state()).writer!;
    assert.notEqual(replacement,original);
    await second.retry();await second.freeze();
    const fresh=(await second.enqueue())!;
    assert.equal(fresh.head.last?.[secondWriter],fresh.op);
    assert.equal(fresh.head.last?.[replacement],undefined);
    assert.equal((await second.state()).attempts?.length,2);
    // The other item's original put can still win the CAS after the rotation.
    await second.pull(delayed.head);
    assert.equal((await second.state()).writer,secondWriter);
    assert.equal((await second.state()).attempts,undefined);
    assert.equal((await second.state()).notices?.length??0,0);
    const reopened=await h.crash();
    assert.equal((await reopened.state()).writer,replacement);
    await h.close();
});

test('an unanswered save cannot replace newer disk text after two full startup passes',async()=>{
    const h=host();
    try {
        let item=await h.open();
        h.type('three'); await item.freeze();
        const earlier=await item.enqueue();
        h.type('three four'); await item.diskSaved(h.save());
        for (let restarts=0; restarts<2; restarts++){
            item=await h.crash();
            await item.prepare(); await item.dispatch(); await item.finish(); await item.freeze();
            assert.equal(h.editor(),'three four');
            assert.equal((await item.enqueue())?.op,earlier?.op);
        }
    } finally { await h.close(); }
});

test('only the current serialized host save can clear dirty after words return',async()=>{
    const h=host();
    try{
        let item=await h.open();
        h.type('keep');const stale=item.captureDiskSave(),first=h.save();await item.freeze();
        h.type('');h.save();await item.freeze();
        h.type('keep');await item.freeze();
        await item.diskSaved(first,stale);
        assert.equal((await item.state()).dirty,true);
        item=await h.crash();
        assert.equal((await item.state()).dirty,true);
        assert.ok((await item.state()).pins.some(p=>p.text===''));
        await item.dispatch();await item.finish();assert.equal(h.editor(),'keep');
        const latest=item.captureDiskSave();await item.diskSaved(h.save(),latest);
        assert.equal((await item.state()).dirty,false);
        await item.diskSaved('',stale);
        assert.equal((await item.state()).disk,'keep');
        item=await h.crash('outside');
        assert.equal((await item.state()).mine,'outside');
    }finally{await h.close()}
});
test('untagged and reordered disk events cannot confirm an older save',async()=>{
    const h=host();
    try{
        const item=await h.open();h.type('changed');await item.freeze();
        const a=item.captureDiskSave(),b=item.captureDiskSave();
        await item.diskSaved(h.save(),b);await item.diskSaved('old',a);
        assert.equal((await item.state()).disk,'changed');
        const pending=item.captureDiskSave();await item.diskSaved(h.save());
        await item.diskSaved('changed',pending);
        assert.equal((await item.state()).dirty,true);
        const again=await h.crash();assert.equal((await again.state()).dirty,true);
    }finally{await h.close()}
});

test('a freeze sees intervening typing even when the original bytes return',async()=>{
    const h=host();
    try{
        let item=await h.open();
        const original=h.editor();await item.diskSaved(h.save(),item.captureDiskSave());
        h.type('');h.save(); // No host notification, no intermediate freeze.
        h.type(original);await item.freeze();
        item=await h.crash();await item.dispatch();await item.finish();
        const state=await item.state();assert.equal(h.editor(),original);
        assert.ok(state.pins.some(p=>p.text===''),'the unreported empty file is also kept');
    }finally{await h.close()}
});

for (const sent of [false,true]) test('missing file continues the recorded delete, sent '+sent,async()=>{
    const h=host();
    try {
        let it=await h.open();
        await it.retry({path:null,deleted:true});
        if(sent) await it.freeze();
        const before=await it.enqueue();
        it=await LocalItem.open(h.db(),h.parts,undefined);
        await it.freeze();
        const put=await it.enqueue();
        assert.ok(put?.deleted);
        if(before) assert.equal(put.op,before.op);
        await it.receive({kind:'ok',op:put.op,rev:put.head.rev});
        it=await LocalItem.open(h.db(),h.parts,undefined);
        await it.freeze();
        assert.equal(await it.enqueue(),undefined);
    } finally { await h.close() }
});
for(const answer of ['delete everywhere','bring back'] as const) test('quiet missing note waits for '+answer,async()=>{
    const h=host();
    try {
        await h.open(); h.type('');
        const it=await LocalItem.open(h.db(),h.parts,undefined);
        assert.equal(it.missing,true);
        await it.freeze(true); assert.equal(await it.enqueue(),undefined);
        await it.answerMissing(answer); await it.dispatch(); await it.finish(); await it.freeze();
        if(answer==='delete everywhere')assert.equal((await it.enqueue())?.deleted,true);
        else {assert.equal(h.editor(),h.initialBase.text);assert.equal(await it.enqueue(),undefined)}
    } finally {await h.close()}
});
for(const sent of [false,true]) for(const timing of ['before delete','after delete','after restart'] as const)
test('delete of a fully shown merge, save sent '+sent+', acknowledgement '+timing,async()=>{
    const h=host();
    try {
        const base={...h.initialBase,text:'Milk\nBread\nEggs\n'};
        h.type(base.text);
        const parts={...h.parts,initialBase:base};
        let it=await LocalItem.open(h.db(),parts,base.text);
        h.type('Milk\nEggs\n');
        await it.pull({...base,rev:2,op:'laptop',text:base.text+'Cheese\n'});
        await it.dispatch();await it.finish();
        assert.equal(h.editor(),'Milk\nEggs\nCheese\n');
        if(sent)await it.freeze();
        const save=await it.enqueue();
        const ack=async()=>{if(save)await it.receive({kind:'ok',op:save.op,rev:save.head.rev})};
        if(timing==='before delete')await ack();
        await it.retry({path:null,deleted:true});
        if(timing==='after delete')await ack();
        if(timing==='after restart'){it=await LocalItem.open(h.db(),parts,undefined);await ack()}
        await it.freeze(); assert.equal((await it.enqueue())?.deleted,true);
    } finally {await h.close()}
});
test('the deleting device hears that the other writer revived its note',async()=>{
    const h=host();
    try{
        const it=await h.open(); await it.retry({path:null,deleted:true});await it.freeze();
        const put=(await it.enqueue())!;
        await it.pull(put.head);await it.dispatch();await it.finish();
        await it.pull({...put.head,op:'reviver',deleted:false,path:'p',text:'unseen edit',rev:put.head.rev+1});
        assert.ok((await it.state()).notices?.some(n=>n.type==='restored'));
    }finally{await h.close()}
});

test('a quiet durable row stores the head text once and no session generation',async()=>{
    const h=host();
    try{
        const it=await h.open();await it.freeze();
        const row=await it.state();
        assert.equal(Object.prototype.hasOwnProperty.call(row,'disk'),false);assert.equal(Object.prototype.hasOwnProperty.call(row,'mine'),false);
        assert.equal(Object.prototype.hasOwnProperty.call(row,'mineGeneration'),false);
    }finally{await h.close()}
});
test('an unreported final word on disk is offered from the kept startup version',async()=>{
    const h=host();
    try{
        let it=await h.open();h.type('first word');await it.freeze();
        h.type('first word last');h.save(); // The host wrote these bytes but its notification never committed.
        it=await h.crash();await it.dispatch();await it.finish();
        assert.equal(h.editor(),'first word');
        assert.ok((await it.state()).pins.some(b=>b.text==='first word last'));
    }finally{await h.close()}
});

test('a fully shown edit can be deleted in every order of answer, head, delete and restart',async()=>{
    type Event='answer'|'head'|'delete'|'restart';
    function* orders(events:Event[]):Generator<Event[]>{
        if(!events.length)yield [];
        for(const e of events)for(const rest of orders(events.filter(x=>x!==e)))yield [e,...rest];
    }
    for(const order of orders(['answer','head','delete','restart'])){
        const h=host();
        try{
            const base={...h.initialBase,text:'Milk\nBread\nEggs\n'},parts={...h.parts,initialBase:base};
            h.type(base.text);
            let it=await LocalItem.open(h.db(),parts,base.text),missing=false;
            h.type('Milk\nEggs\n');
            await it.pull({...base,text:base.text+'Cheese\n',op:'laptop',rev:2});
            await it.dispatch();await it.finish();
            const visible=h.save();assert.equal(visible,'Milk\nEggs\nCheese\n');
            await it.freeze();
            const own=(await it.enqueue())!;
            for(const event of order){
                if(event==='answer')await it.receive({kind:'ok',op:own.op,rev:own.head.rev});
                if(event==='head')await it.pull(own.head);
                if(event==='delete'){missing=true;await it.retry({path:null,deleted:true})}
                if(event==='restart')it=await LocalItem.open(h.db(),parts,missing?undefined:visible);
            }
            await it.freeze();
            const tombstone=await it.enqueue();
            assert.equal(tombstone?.deleted,true,order.join(', '));
            assert.equal(tombstone.expect,own.head.rev);
            await it.pull(tombstone.head);
            it=await LocalItem.open(h.db(),parts,undefined);
            await it.freeze();
            assert.equal((await it.state()).base.deleted,true);
            assert.equal(await it.enqueue(),undefined);
        }finally{await h.close()}
    }
});

test('typing after freeze drops a restarted delete is sent and survives another restart',async t=>{
    const h=host();t.after(()=>h.close());
    let item=await h.open();
    const incoming={...h.initialBase,op:'remote',rev:2,text:'incoming'};
    await item.pull(incoming);await item.dispatch();await item.finish();
    item=await h.crash(); // Old file until the repaint.
    await item.retry({deleted:true,path:null});
    item=await LocalItem.open(h.db(),h.parts,undefined);
    await item.freeze();await item.dispatch();await item.finish();
    h.type('incoming and more');await item.diskSaved(h.save(),item.captureDiskSave());
    await item.freeze();assert.equal((await item.enqueue())?.head.text,'incoming and more');
    item=await h.crash();await item.dispatch();assert.equal(h.editor(),'incoming and more');
});

for(const phase of ['recorded','sent','accepted'] as const)for(const text of ['recreated','', 'Mon at ten.']){
    test('file at start after delete '+phase+' is the new note '+JSON.stringify(text),async t=>{
        const h=host();t.after(()=>h.close());
        let item=await h.open();
        h.type('old private typing');await item.freeze();
        await item.retry({deleted:true,path:null});
        const before=await item.state();
        let del;
        if(phase!=='recorded'){await item.freeze();del=(await item.enqueue())!;}
        if(phase==='accepted')await item.pull(del!.head);
        item=await h.crash(text);
        assert.equal((await item.state()).placement?.deleted??false,false);
        assert.equal((await item.enqueue())?.deleted??false,false);
        if(phase==='sent')await item.pull(del!.head); // A delayed acceptance cannot undo the new file.
        await item.dispatch();
        assert.equal(h.editor(),text);
        await item.freeze();
        const p=await item.enqueue();
        if(p){assert.equal(p.deleted,false);assert.equal(p.head.text,text);}
        else {assert.equal((await item.state()).base.deleted,false);assert.equal((await item.state()).base.text,text);}
        assert.ok(before.placement?.deleted);
    });
}

test('both published deleters get one restored notice across a later tombstone and restart',async t=>{
    const a=host(),b=host(),observer=host();
    t.after(async()=>{await a.close();await b.close();await observer.close()});
    const first=await a.open(),second=await b.open(),peer=await observer.open();
    await first.retry({deleted:true,path:null});await first.freeze();
    const del1=(await first.enqueue())!.head;
    await first.pull(del1);await second.pull(del1);await second.dispatch();await second.finish();
    await second.retry({deleted:true,path:null});await second.freeze();
    const del2=(await second.enqueue())!.head;
    for(const d of [first,second,peer])await d.pull(del2);
    const reopened=await LocalItem.open(a.db(),a.parts,undefined);
    const restored={...a.initialBase,text:'returned',last:del2.last,op:'revival',rev:4};
    for(const d of [reopened,second,peer]){await d.pull(restored);await d.pull(restored);}
    for(const d of [reopened,second])assert.equal((await d.state()).notices?.filter(n=>n.type==='restored').length,1);
    assert.equal((await peer.state()).notices?.length??0,0);
});

test('a copied writer on a deleted note publishes its private copy even after restarting without a file',async t=>{
    const h=host();t.after(()=>h.close());let item=await h.open();
    const writer=(await item.state()).writer;
    await item.pull({...h.initialBase,rev:2,op:'lost-delete',deleted:true,path:null,text:'',last:{[writer]:'lost-delete'}});
    item=await LocalItem.open(h.db(),h.parts,undefined);
    await item.freeze();const p=(await item.enqueue())!;
    assert.ok(p);assert.equal(p.deleted,true);
    assert.deepEqual(p.keep.map(b=>b.text),[h.initialBase.text]);
    await item.receive({kind:'ok',op:p.op,rev:p.head.rev});
    assert.equal((await item.state()).pins.length,1);
    await item.pull(p.head);await item.freeze();
    assert.equal((await item.state()).pins.length,0);assert.equal(await item.enqueue(),undefined);
});

test('a recreated file can publish immediately when an outstanding delete expected a live revision above one',async t=>{
    const h=host();t.after(()=>h.close());
    const parts={...h.parts,link:{...h.parts.link,canFetchDeletedVersion:true}};
    let item=await LocalItem.open(h.db(),parts,h.editor());
    const head={...h.initialBase,text:'published edit',rev:2,op:'second'};
    await item.pull(head);await item.dispatch();await item.finish();
    await item.retry({deleted:true,path:null});await item.freeze();
    const del=(await item.enqueue())!;assert.equal(del.deleted,true);
    h.type('new file');
    item=await LocalItem.open(h.db(),parts,h.save());
    await item.freeze();
    const p=await item.enqueue();
    assert.equal(p?.head.text,'new file');assert.equal(p?.expect,2);
});

test('concurrent matching deletes tell both people when an unseen edit brings the note back',async t=>{
    const a=host(),b=host();t.after(async()=>{await a.close();await b.close()});
    const first=await a.open(),other=await b.open();
    for(const item of [first,other])await item.retry({deleted:true,path:null});
    await first.freeze();const tomb=(await first.enqueue())!.head;
    for(const item of [first,other]){
        await item.pull(tomb);await item.dispatch();await item.finish();
        await item.pull({...a.initialBase,rev:3,op:'returned',last:tomb.last,text:'returned'});
        assert.equal((await item.state()).notices?.filter(n=>n.type==='restored').length,1);
    }
});

test('outside edit during dirty restart remains available as a kept copy when a peer deletes',async t=>{
    const h=host();t.after(()=>h.close());
    let item=await h.open();
    const incoming={...h.initialBase,op:'incoming',rev:2,text:'incoming text'};
    await item.pull(incoming);await item.dispatch();await item.finish();
    item=await h.crash('outside text');
    await item.pull({...incoming,op:'delete',rev:3,path:null,deleted:true,text:''});
    await item.dispatch();await item.finish();await item.freeze();
    const put=(await item.enqueue())!;
    assert.equal(put.deleted,true);
    assert.ok(put.keep.some(copy=>copy.text==='outside text'));
});

test('typing after a live path is claimed ends the missing session',async t=>{
    const h=host();t.after(()=>h.close());
    let item=await h.open();await item.retry({deleted:true,path:null});await item.freeze();
    await item.pull((await item.enqueue())!.head);
    item=await LocalItem.open(h.db(),h.parts,undefined);
    h.type('new file');await item.retry({deleted:false,path:'p'});
    h.type('new file and more');await item.freeze();
    assert.equal((await item.enqueue())?.head.text,'new file and more');
});

for (const sawDelete of [true,false]) test('later tombstone proves a published delete had been undone, saw acceptance '+sawDelete,async t=>{
    const h=host();t.after(()=>h.close());const item=await h.open();
    await item.retry({deleted:true,path:null});await item.freeze();
    const mine=(await item.enqueue())!.head;
    if(sawDelete)await item.pull(mine);
    // Revision three had to be live for another deletion to name it.
    const later={...mine,op:'later delete',rev:4,deletedFrom:3};
    await item.pull(later);await item.pull(later);
    assert.equal((await item.state()).notices?.filter(n=>n.type==='restored').length,1);
    await item.pull({...h.initialBase,op:'next revival',rev:5,last:mine.last});
    assert.equal((await item.state()).notices?.filter(n=>n.type==='restored').length,1);
});

test('missing file during revival retains typing saved after the file was recreated',async t=>{
    const h=host();t.after(()=>h.close());
    let item=await h.open();
    await item.retry({deleted:true,path:null});await item.freeze();
    const delayed=(await item.enqueue())!;
    item=await h.crash('recreated');
    h.type('recreated and edited');await item.diskSaved(h.save(),item.captureDiskSave());
    item=await LocalItem.open(h.db(),h.parts,undefined);
    await item.receive({kind:'ok',op:delayed.op,rev:delayed.head.rev});
    await item.freeze();const recovered=(await item.enqueue())!;
    assert.equal(recovered.head.text,'recreated and edited');
});

for(const end of ['install','delete'] as const)test('restart between blocked renames before '+end,async t=>{
    const h=host();t.after(()=>h.close());
    let local=await h.open();
    const install=h.parts.adapter.install;
    h.parts.adapter.install=()=> 'blocked';
    for(const [index,path] of ['B.md','folder/C.md'].entries()){
        await local.pull({...h.initialBase,op:path,rev:index+2,path});
        for(const turn of ['prepare','dispatch','finish'] as const){
            local=await h.crash();
            await local[turn]();
            assert.equal((await local.state()).previousPath,h.initialBase.path);
        }
    }
    if(end==='delete'){
        await local.pull({...h.initialBase,op:'delete',rev:4,path:null,deleted:true,text:''});
        local=await h.crash();
        assert.equal((await local.state()).previousPath,h.initialBase.path);
    }
    h.parts.adapter.install=install;
    await local.prepare();await local.dispatch();
    assert.equal((await local.state()).previousPath,end==='delete'?h.initialBase.path:'folder/C.md');
    local=await h.crash();assert.equal((await local.state()).previousPath,end==='delete'?h.initialBase.path:'folder/C.md');
});

test('two pending swap destinations retain their own source paths across restart',async t=>{
    const h=host();t.after(()=>h.close());
    const rows=[{...h.initialBase,item:'first',path:'A.md',text:'left'},
        {...h.initialBase,item:'second',path:'B.md',text:'right'}];
    const name=crypto.randomUUID();
    let db=new ClientDatabase(name);
    t.after(()=>db.close());
    const open=(row:B)=>LocalItem.open(db,{...h.parts,initialBase:row,adapter:{...h.parts.adapter,
        sample:()=>({value:row.text,generation:0,diskGeneration:0}),install:()=> 'blocked'}},row.text);
    for(const [i,row] of rows.entries()){
        const it=await open(row);
        await it.pull({...row,rev:2,op:'move-'+i,path:rows[1-i]!.path});
        await it.prepare();await it.dispatch();await it.finish();
        await db.close();db=new ClientDatabase(name);
    }
    for(const [i,row] of rows.entries()){
        const state=await (await open(row)).state();
        assert.equal(state.previousPath,row.path);
        assert.equal(state.intent?.base.path,rows[1-i]!.path);
        assert.equal(state.intent?.target,row.text);
    }
});

test('an offline deletion does not turn a peer edit into an empty note or a clash', async t => {
    const writer = host(), deleter = host();
    t.after(async () => { await writer.close(); await deleter.close(); });
    const editing = await writer.open(), deleting = await deleter.open();
    await deleting.diskRemoved(deleter.parts.adapter.sample());
    deleter.type(''); // The host samples an absent file as empty after recording the delete.
    await deleting.freeze();
    assert.equal((await deleting.enqueue())?.deleted, true);

    const edited = 'Mon at ten. Bring the drawings.';
    writer.type(edited);
    await editing.freeze();
    const put = (await editing.enqueue())!;
    await editing.receive({kind: 'ok', op: put.op, rev: put.head.rev});
    for (const item of [editing, deleting]) {
        if (item === deleting) await item.pull(put.head);
        await item.dispatch();
        await item.finish();
        await item.freeze();
        const state = await item.state();
        assert.equal(state.base.text, edited);
        assert.deepEqual(state.pins, []);
        assert.equal(await item.enqueue(), undefined);
    }
    assert.equal(writer.editor(), edited);
    assert.equal(deleter.editor(), edited);
    assert.ok((await deleting.state()).notices?.some(n => n.type === 'delete-dropped'));
});

test('a confirmed deletion of a file already gone clears its unsaved mark', async t => {
    const h = host();
    t.after(() => h.close());
    const item = await h.open();
    h.type('private edit before delete');
    await item.freeze();
    assert.equal((await item.state()).dirty, true);
    await item.diskRemoved(h.parts.adapter.sample());
    h.type('');
    await item.freeze();
    const put = (await item.enqueue())!;
    assert.equal(put.deleted, true);
    await item.receive({kind: 'ok', op: put.op, rev: put.head.rev});

    const state = await item.state();
    assert.equal(state.base.deleted, true);
    assert.equal(state.intent, undefined);
    assert.equal(state.dirty, undefined);
    assert.equal(await item.enqueue(), undefined);
});

// Android can resolve a write and leave a 0-byte file. After the adapter's bounded rewrites
// still read back empty, the host records that on the projection and reopens the item from disk.
function emptyHost(kind:'note'|'attachment'){
    const initialBase:B={vault:'vault',item:'id',incarnation:'00000000000000000000000000000001',kind,version:1,
        epoch:1,rev:1,op:'first',path:'p',deleted:false,text:'Mon at ten.'};
    let disk=initialBase.text,editor:string|undefined,writes=0;
    const io={silentEmpty:true,editorOpen:false,result:undefined as 'changed'|'blocked'|undefined};
    const adapter:Adapter<B,string>={sample:()=>({value:editor??disk,generation:0,diskGeneration:0}),empty:'',
        alternatePath:()=>{throw Error('unexpected rename')},prepare(){},
        install(q){
            if(io.result)return io.result;
            if(io.editorOpen){editor=q.target;return 'installed'} // The native save comes later.
            writes++;if(io.silentEmpty){disk='';return 'blocked'}disk=q.target;return 'installed';
        }};
    const link:WorkerLink<B,string>={epoch:()=>1,canWrite:()=>true,supports:()=>true,
        last:b=>b.last??{},open:b=>b.text,seal:(h,text,last)=>({...h,text:text??'',last})};
    const parts={device:'A',initialBase,link,adapter,merge:kind==='note'?markdownStrategy:keepBoth<string>};
    const db=new ClientDatabase(crypto.randomUUID()),key='item/'+JSON.stringify(['vault','id',initialBase.incarnation]);
    return {io,db,initialBase,writes:()=>writes,disk:()=>disk,save:(value:string)=>{disk=value},type:(value:string)=>{editor=value},
        // The host reads the item's file at 'p' unless a test says it read another path.
        open:()=>{editor=undefined;return LocalItem.open(db,parts,disk,undefined,'p')},
        openFrom:(observedPath:string|null|undefined)=>{editor=undefined;return LocalItem.open(db,parts,disk,undefined,observedPath)},
        clean:()=>db.update<State<B,string>,void>(key,old=>{const {dirty:_,...rest}=old!;return {put:rest,result:undefined}})};
}
const kept=(s:State<B,string>)=>s.pins.some(p=>p.text==='')||s.mine===''||s.intent?.target==='';
for(const kind of ['note','attachment'] as const)for(const row of ['dirty','clean'] as const){
    test('an empty file our own '+kind+' install recorded is never published ('+row+' row)',async t=>{
        const h=emptyHost(kind);t.after(()=>h.db.close());
        let item=await h.open();
        await item.pull({...h.initialBase,op:'peer',rev:2,text:'Tue at ten.'});
        if(row==='clean')await h.clean();
        await item.dispatch(); // The host's write resolved, then read back empty every time.
        await item.emptied((await item.state()).intent!); // What the host records on 'unfinished' with emptied.
        assert.equal(h.disk(),'');
        item=await h.open(); // The reopen after 'File write unfinished'.
        const reopened=await item.state();
        assert.deepEqual(reopened.pins,[]);
        assert.equal(reopened.intent?.target,'Tue at ten.');
        assert.equal(reopened.intent?.sample.value,'');
        assert.equal(emptiedWrite(reopened,'p'),true); // The record stays with this operation until install.
        await item.freeze();
        assert.equal(await item.enqueue(),undefined);
        h.io.silentEmpty=false;
        await item.dispatch();await item.finish();await item.freeze();
        assert.equal(h.disk(),'Tue at ten.');
        assert.equal(await item.enqueue(),undefined);
        const state=await item.state();
        assert.equal(state.base.text,'Tue at ten.');assert.deepEqual(state.pins,[]);assert.equal(state.notices,undefined);
    });
    test('a deliberate empty '+kind+' saved before any write is kept after a restart ('+row+' row)',async t=>{
        const h=emptyHost(kind);t.after(()=>h.db.close());
        const item=await h.open();
        await item.pull({...h.initialBase,op:'peer',rev:2,text:'Tue at ten.'});
        if(row==='clean')await h.clean();
        h.save(''); // The user empties the file. Ownsync has not written anything.
        assert.equal(h.writes(),0);
        const restarted=await h.open();
        assert.ok(kept(await restarted.state()),'the empty edit is kept as a copy or as the local text');
        h.io.silentEmpty=false;
        await restarted.dispatch();await restarted.finish();await restarted.freeze();
        const put=await restarted.enqueue();
        assert.ok(put && (put.head.text==='' || put.keep.some(v=>v.text==='')),'the empty edit is published, never discarded');
    });
}
test('an empty-write record from a superseded projection does not cover a later one',async t=>{
    const h=emptyHost('note');t.after(()=>h.db.close());
    let item=await h.open();
    await item.pull({...h.initialBase,op:'peer',rev:2,text:'Tue at ten.'});
    await item.dispatch();
    const failed=(await item.state()).intent!;
    await item.pull({...h.initialBase,op:'peer2',rev:3,text:'Wed at ten.'});
    await item.emptied(failed); // A stale report names a projection that no longer exists.
    assert.equal(emptiedWrite(await item.state(),'p'),false);
    item=await h.open();
    assert.ok((await item.state()).pins.some(p=>p.text===''));
});
test('an empty disk after an open-editor install and a restart is kept as a copy, not as the text',async t=>{
    const h=emptyHost('note');t.after(()=>h.db.close());
    let item=await h.open();
    h.io.editorOpen=true;
    await item.pull({...h.initialBase,op:'peer',rev:2,text:'Tue at ten.'});
    await item.dispatch();await item.finish();
    assert.equal((await item.state()).intent,undefined);
    h.io.editorOpen=false;h.save(''); // A native autosave left 0 bytes, then the app died.
    item=await h.open();
    const state=await item.state();
    assert.ok(state.pins.some(p=>p.text===''),'the unexplained empty file is kept as a clash copy');
    assert.equal(state.mine??state.base.text,'Tue at ten.');
    h.io.silentEmpty=false;
    await item.dispatch();await item.finish();
    assert.equal(h.disk(),'Tue at ten.');
});
test('a recorded empty write survives two consecutive restarts before its install',async t=>{
    const h=emptyHost('note');t.after(()=>h.db.close());
    let item=await h.open();
    await item.pull({...h.initialBase,op:'peer',rev:2,text:'Tue at ten.'});
    await item.dispatch();
    await item.emptied((await item.state()).intent!);
    for(const restart of [1,2]){
        item=await h.open(); // Each crash comes before any dispatch.
        const state=await item.state();
        assert.equal(emptiedWrite(state,'p'),true,'restart '+restart+' keeps the record that binds the path');
        assert.deepEqual(state.pins,[]);
    }
    h.io.silentEmpty=false;
    await item.dispatch();await item.finish();await item.freeze();
    assert.equal(h.disk(),'Tue at ten.');
    assert.equal(await item.enqueue(),undefined);
    assert.equal((await item.state()).intent,undefined);
});
test('a non-empty file at reopen ends an empty-write record and is kept as an edit',async t=>{
    const h=emptyHost('note');t.after(()=>h.db.close());
    let item=await h.open();
    await item.pull({...h.initialBase,op:'peer',rev:2,text:'Tue at ten.'});
    await item.dispatch();
    await item.emptied((await item.state()).intent!);
    h.save('Typed after the failure.');
    item=await h.open();
    const state=await item.state();
    assert.equal(emptiedWrite(state,'p'),false);
    assert.ok(state.pins.some(p=>p.text==='Typed after the failure.'));
    h.save('');item=await h.open(); // A later empty file has no record and is kept too.
    assert.ok((await item.state()).pins.some(p=>p.text===''));
});
for(const kind of ['note','attachment'] as const)for(const seen of ['diskSaved','outsideSave'] as const)
test('a deliberate empty '+kind+' after an observed recovery ('+seen+') is kept after a restart',async t=>{
    const h=emptyHost(kind);t.after(()=>h.db.close());
    let item=await h.open();
    await item.pull({...h.initialBase,op:'peer',rev:2,text:'Tue at ten.'});
    await item.dispatch();
    await item.emptied((await item.state()).intent!);
    item=await h.open(); // The reopen after the recorded failure.
    assert.equal(emptiedWrite(await item.state(),'p'),true);
    h.save('Tue at ten.'); // The file recovers, and Ownsync observes it.
    await item[seen]('Tue at ten.');
    const observed=await item.state();
    assert.equal(observed.disk??observed.base.text,'Tue at ten.');
    assert.equal(emptiedWrite(observed,'p'),false,'a non-empty observation ends the record');
    h.save(''); // A deliberate empty edit, then a restart before its save notification.
    item=await h.open();
    assert.ok(kept(await item.state()),'the empty edit is kept as a copy or as the local text');
    h.io.silentEmpty=false;
    await item.dispatch();await item.finish();await item.freeze();
    const put=await item.enqueue();
    assert.ok(put && (put.head.text==='' || put.keep.some(v=>v.text==='')),'the empty edit is published, never overwritten');
});

// Lifecycle of the empty-write record: one row per event that must end it (see the lab report).
async function marked(kind:'note'|'attachment'){
    const h=emptyHost(kind);
    let item=await h.open();
    await item.pull({...h.initialBase,op:'peer',rev:2,text:'Tue at ten.'});
    await item.dispatch();
    await item.emptied((await item.state()).intent!);
    item=await h.open(); // The reopen after the recorded failure.
    assert.equal(emptiedWrite(await item.state(),'p'),true);
    return {h,item};
}
type Marked=Awaited<ReturnType<typeof marked>>;
const ends:Record<string,(m:Marked)=>Promise<LocalItem<B,string>|void>>={
    'reopen with a non-empty file':async({h})=>{h.save('typed');return h.open()},
    'reopen with the file missing':async({h})=>{h.save(undefined as unknown as string);return h.open()},
    'outsideSave of non-empty content':async({item})=>item.outsideSave('typed'),
    'outsideSave of an empty file':async({h,item})=>{h.type('typed in the editor');await item.outsideSave('')},
    'diskSaved of non-empty content':async({h,item})=>{h.save('typed');await item.diskSaved('typed')},
    'diskRemoved':async({item})=>item.diskRemoved(item.sample()),
    'observed rename away from the path':async({item})=>item.retry({path:'renamed',deleted:false}),
    'observed move out of the vault (delete)':async({item})=>item.retry({path:null,deleted:true}),
    'a newer head supersedes the write':async({h,item})=>item.pull({...h.initialBase,op:'peer2',rev:3,text:'Wed at ten.'}),
    'dispatch reports changed':async({h,item})=>{h.io.result='changed';await item.dispatch()},
    'freeze after typing changes the sample':async({h,item})=>{h.type('typed');await item.freeze()},
    'install and finish':async({h,item})=>{h.io.silentEmpty=false;await item.dispatch();await item.finish()},
    'the host unbinds the file':async({item})=>item.unbound(),
    'a name-taken refusal moves the item':async({item})=>{
        await item.freeze(true);const put=(await item.enqueue())!;
        await item.receive({kind:'refused',op:put.op,reason:'path',head:null});
    },
};
for(const kind of ['note','attachment'] as const)for(const [event,act] of Object.entries(ends))
test('the empty-write record ends on: '+event+' ('+kind+')',async t=>{
    const m=await marked(kind);t.after(()=>m.h.db.close());
    const item=(await act(m))||m.item;
    const state=await item.state();
    assert.equal(emptiedWrite(state,'p'),false);
    assert.equal(state.intent?.emptied,undefined,'the raw record is gone too');
});
for(const kind of ['note','attachment'] as const)
test('the empty-write record survives only evidence that changes nothing ('+kind+')',async t=>{
    const {h,item}=await marked(kind);t.after(()=>h.db.close());
    await item.diskSaved(''); // A late notification of our own empty write.
    h.io.result='blocked';await item.dispatch(); // A write that did not run.
    await item.retry(); // A resend without a new place.
    assert.equal(emptiedWrite(await item.state(),'p'),true);
});
test('the empty-write record names one item lifetime, operation and path',()=>{
    const intent={sample:{value:'',generation:0,diskGeneration:0},target:'x',installed:false,
        base:{vault:'v',item:'i',incarnation:'n',kind:'note',version:1,epoch:1,rev:2,op:'o',path:'p',deleted:false}};
    const state={base:intent.base,pins:[],writer:'w',intent:{...intent,emptied:{item:'i',incarnation:'n',op:'o',path:'p'}}};
    assert.equal(emptiedWrite(state,'p'),true);
    for(const wrong of [{item:'j'},{incarnation:'m'},{op:'q'},{path:'r'}])
        assert.equal(emptiedWrite({...state,intent:{...state.intent,emptied:{...state.intent.emptied,...wrong}}},'p'),false);
    assert.equal(emptiedWrite({...state,intent:{...state.intent,emptied:'p' as never}},'p'),false); // An older string record.
    assert.equal(emptiedWrite({...state,placement:{id:'x',path:'renamed',deleted:false,shown:''}},'p'),false);
    assert.equal(emptiedWrite({...state,intent:{...state.intent,installed:true}},'p'),false);
});
for(const kind of ['note','attachment'] as const)
test('an empty file read from any path but the recorded one is never taken as our failed write ('+kind+')',async t=>{
    for(const observed of ['elsewhere',null,undefined]){
        const {h}=await marked(kind);
        const item=await h.openFrom(observed); // The disk is empty, but the bytes came from another path.
        const state=await item.state();
        assert.equal(emptiedWrite(state,'p'),false,'the record ends when another path supplied the bytes');
        assert.ok(kept(state),'the empty edit is kept as a copy or as the local text ('+observed+')');
        await h.db.close();
    }
    const {h}=await marked(kind);t.after(()=>h.db.close());
    assert.equal(emptiedWrite(await (await h.openFrom('p')).state(),'p'),true); // The recorded path still holds.
});
