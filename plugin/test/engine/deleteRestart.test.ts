import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {LocalItem} from '../../src/engine/client/localItem.ts';
import {ClientDatabase} from '../../src/engine/client/database.ts';
import type {Adapter,Header,WorkerLink} from '../../src/engine/item.ts';
import {markdownStrategy} from '../../src/merge/markdown.ts';

type Head=Header & {text:string;last?:Record<string,string>};
function device(initial='original'){
    const base:Head={vault:'v',item:'i',incarnation:'1',version:1,kind:'note',rev:1,epoch:1,
        op:'seed',path:'Plan.md',deleted:false,text:initial};
    let file:string|undefined=initial,view=initial,generation=0,blocked=false;
    const adapter:Adapter<Head,string>={
        sample:()=>({value:view,generation,diskGeneration:0}),alternatePath:()=>{throw Error('unexpected move')},prepare(){},
        install(q){
            if(blocked)return 'blocked';
            if(q.sample.generation!==generation)return 'changed';
            view=q.target;
            file=q.base.deleted?undefined:q.target;
            generation++;
            return 'installed';
        }
    };
    const link:WorkerLink<Head,string>={epoch:()=>1,supports:()=>true,canWrite:()=>true,last:h=>h.last??{},
        open:h=>h.deleted?'':h.text,seal:(h,text,last)=>({...h,text:text??'',last})};
    const name=crypto.randomUUID();
    let db=new ClientDatabase(name);
    return {base,file:()=>file,write:(s:string)=>{file=s},type:(s:string)=>{view=s;generation++},
        block:(v:boolean)=>{blocked=v},close:()=>db.close(),
        async boot(){
            await db.close();db=new ClientDatabase(name);generation=0;view=file??'';
            return LocalItem.open(db,{device:'phone',initialBase:base,adapter,link,merge:markdownStrategy},file);
        }};
}
const tomb=(h:Head):Head=>({...h,rev:h.rev+1,op:'remote-delete',deletedFrom:h.rev,deleted:true,path:null,text:''});
async function install(item:LocalItem<Head,string>){
    await item.prepare();await item.dispatch();await item.finish();
}

for(const cut of ['after pull','blocked removal','after removal'])test('remote deletion at restart: '+cut,async t=>{
    const d=device();t.after(d.close);let it=await d.boot();
    await it.pull(tomb(d.base));
    if(cut!=='after pull'){d.block(cut==='blocked removal');await install(it);await it.freeze()}
    it=await d.boot();d.block(false);await install(it);await it.freeze();
    assert.equal(await it.enqueue(),undefined);
    assert.equal(d.file(),undefined);
    assert.equal(!!(await it.state()).dirty,false);assert.equal((await it.state()).placement,undefined);
    assert.equal((await it.state()).intent,undefined);assert.equal((await it.state()).notices?.length??0,0);
});

for(const lastDisk of ['original','', 'torn fragment'])for(const unreported of [false,true]){
    test('delete compares '+JSON.stringify(lastDisk)+' on disk and unreported install '+unreported,async t=>{
        const d=device(lastDisk==='torn fragment'?'original':lastDisk);t.after(d.close);
        let it=await d.boot();const h={...d.base,text:'incoming',rev:2,op:'incoming'};
        await it.pull(h);
        if(lastDisk==='torn fragment'){
            d.write(lastDisk);it=await d.boot();
            assert.ok((await it.state()).pins.some(p=>p.text===lastDisk));
        }
        if(unreported)await install(it); // Successful write without diskSaved.
        await it.pull(tomb(h));it=await d.boot();it=await d.boot();
        await install(it);await it.freeze();
        const put=await it.enqueue();
        if(lastDisk==='torn fragment'){
            assert.equal(put?.deleted,true);assert.ok(put.keep.some(p=>p.text===lastDisk));
        }else assert.equal(put,undefined);
        assert.equal(d.file(),undefined);assert.equal((await it.state()).placement,undefined);
    });
}

test('an accepted private save before a remote deletion supplies the last live text',async t=>{
    const d=device();t.after(d.close);let it=await d.boot();
    d.type('private edit');await it.freeze();const save=(await it.enqueue())!;
    d.write('private edit'); // Neither an ACK nor a disk-save notification reached the client.
    await it.pull(tomb(save.head));assert.equal((await it.state()).textBeforeDelete,'private edit');
    it=await d.boot();await install(it);await it.freeze();
    assert.equal(await it.enqueue(),undefined);assert.equal(d.file(),undefined);
});

for(const replacement of ['','recreated'])test('different file during pending remote removal survives: '+JSON.stringify(replacement),async t=>{
    const d=device();t.after(d.close);let it=await d.boot();await it.pull(tomb(d.base));
    d.write(replacement);it=await d.boot();await install(it);await it.freeze();
    const p=await it.enqueue();assert.equal(p?.deleted,false);assert.equal(p.head.text,replacement);
    assert.equal(d.file(),replacement);
});

test('a file created after confirmed remote removal can reuse the old bytes',async t=>{
    const d=device();t.after(d.close);let it=await d.boot();
    await it.pull(tomb(d.base));await install(it);assert.equal(d.file(),undefined);
    d.write(d.base.text);it=await d.boot();await it.freeze();
    const p=await it.enqueue();assert.equal(p?.deleted,false);assert.equal(p.head.text,d.base.text);
});
