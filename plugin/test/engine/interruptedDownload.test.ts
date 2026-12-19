import 'fake-indexeddb/auto';
import '../sim.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import type {App} from 'obsidian';
import type {VaultKeys} from '../../src/keys';
import type {TypingStore} from '../../src/adapter/typingCopy';
import type {Opened,Value} from '../../src/engine/client/seal';
import {storedPath,type State} from '../../src/engine/item.ts';

const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false});
Object.assign(jiti(stub),{MarkdownView:class {},FileSystemAdapter:class {}});
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');
const {OpenBudget}=jiti('../../src/engine/client/seal.ts') as typeof import('../../src/engine/client/seal');
const {ClientDatabase}=jiti('../../src/engine/client/database.ts') as typeof import('../../src/engine/client/database');

const item='1'.repeat(32),inc='2'.repeat(32),path='Journal.md';
const downloaded='First download',edited=downloaded+'\nEdited outside Obsidian\n';

function device(){
    const name=crypto.randomUUID();
    const keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>new Uint8Array(32),state:{}} as unknown as VaultKeys;
    type File={path:string;extension:string;text:string};
    let file:File|undefined,db:InstanceType<typeof ClientDatabase>,sends=0,writes=0;
    let session:InstanceType<typeof VaultSession>;
    const issues:unknown[]=[];
    const vault={configDir:'.obsidian',getFileByPath:(p:string)=>p===path?file:null,
        adapter:{exists:async(p:string)=>p===path&&!!file,stat:async(p:string)=>p===path&&file?{type:'file',size:file.text.length}:null,
            readBinary:async()=>new TextEncoder().encode(file!.text).buffer},
        create:async(p:string,text:string)=>{
            assert.equal(p,path);assert.equal(file,undefined);
            return file={path,extension:'md',text};
        },
        process:async(f:File,change:(text:string)=>string)=>{f.text=change(f.text);writes++}};
    const app={vault,workspace:{rootSplit:{doc:{querySelectorAll:()=>[]}},iterateAllLeaves(){},getLeavesOfType:()=>[]}} as unknown as App;
    async function boot(outside?:string|null){
        await db?.close();
        if(outside===null)file=undefined;
        else if(outside!==undefined)file!.text=outside;
        db=new ClientDatabase(name);
        session=new VaultSession(app,'',keys,db,{} as TypingStore,'phone',new OpenBudget(100000),{
            problem:(_,e)=>issues.push(e),status(){},notice:async()=>{},durability(e){if(e)issues.push(e)},deviceName:()=>'phone'});
        const {client}=session;
        client['status']='synced';
        client.connection.canWrite=()=>true;
        client.connection.send=frame=>{assert.equal(frame.t,'put');sends++;return true};
        await client.openKnown();
        return client;
    }
    async function interrupt(cut:'verify'|'dispatch'){
        const client=await boot();
        const head={...client['initial'](item,inc,'note'),rev:1,op:'3'.repeat(32),deleted:false,path,content:downloaded};
        const local=await client['open'](head);
        await local.pull(head);
        const q=await local.prepare();
        assert.equal((await local.verify(q!))?.kind,'installed');
        if(cut==='dispatch')await local.dispatch();
        assert.equal(file?.text,downloaded);
        assert.equal((await local.state()).intent?.installed,cut==='dispatch');
        // Stop before finish and before the host can report its create event.
        return local;
    }
    async function unsent(mine:string,configure?:(row:State<Opened,Value>)=>void){
        const client=await boot();
        file={path,extension:'md',text:downloaded};
        const base={...client['initial'](item,inc,'note'),rev:1,op:'3'.repeat(32),deleted:false,path,content:downloaded};
        const row:State<Opened,Value>={base,pins:[],writer:'4'.repeat(32),dirty:true,mine};
        configure?.(row);
        await db.update('item/'+JSON.stringify([base.vault,item,inc]),()=>({put:row,result:undefined}));
    }
    return {boot,interrupt,unsent,owner:(p=path)=>session.itemAt(p),close:()=>db.close(),disk:()=>file?.text,issues,sends:()=>sends,writes:()=>writes};
}

for(const outside of [undefined,edited])test('interrupted startup keeps the unsent note bound, outside edit '+!!outside,async t=>{
    const phone=device();t.after(phone.close);
    await phone.unsent('unsent');
    const first=await phone.boot(),row=await (await first.item(item)).state();
    assert.equal(row.intent?.installed,false);
    assert.equal(row.intent?.target,'unsent');
    assert.equal(phone.disk(),downloaded);
    // Stop after the opening transaction, before the first guarded install.
    const client=await phone.boot(outside),local=await client.item(item);
    assert.equal(phone.owner(),item);
    assert.equal(storedPath(row),path);
    assert.equal(phone.disk(),outside??downloaded);
    await client.syncPass();await client.settled();
    const put=await local.enqueue();
    assert.equal(put?.expect,1);
    assert.equal(put?.head.content,'unsent');
    assert.deepEqual(put?.keep.map(h=>h.content),outside?[outside]:[]);
    assert.equal(phone.disk(),'unsent');
    assert.equal(phone.writes(),1);
    assert.equal((await local.state()).intent,undefined);
    assert.deepEqual(phone.issues,[]);
});

test('an absent unsent note still requires a missing-file decision',async t=>{
    const phone=device();t.after(phone.close);
    await phone.unsent('unsent');
    const client=await phone.boot(null),local=await client.item(item);
    assert.ok(local.missing);
    assert.equal((await local.state()).intent,undefined);
    assert.equal((await local.state()).mine,'unsent');
    assert.equal(phone.disk(),undefined);
});

test('an interrupted first download cannot claim an unrelated file at the destination',async t=>{
    const phone=device();t.after(phone.close);
    await phone.interrupt('verify');
    const client=await phone.boot(edited),local=await client.item(item);
    assert.equal(phone.owner(),undefined);
    assert.equal(storedPath(await local.state()),null);
    assert.equal((await local.verify((await local.prepare())!))?.kind,'blocked');
    assert.equal(phone.disk(),edited);
    assert.equal(phone.writes(),0);
    assert.deepEqual(phone.issues,[]);
});

for(const previous of [path,null,undefined])test('replay retains the original binding '+previous+' without claiming the destination',async t=>{
    const phone=device();t.after(phone.close);
    const destination=previous===path?'Moved.md':path;
    await phone.unsent('unsent',row=>{
        row.base.path=destination;
        if(previous!==undefined)row.previousPath=previous;
        row.intent={base:row.base,target:'unsent',installed:false,sample:{value:downloaded,generation:0,diskGeneration:0}};
    });
    for(let i=0;i<2;i++){
        const client=await phone.boot(),row=await (await client.item(item)).state();
        assert.equal(row.previousPath,previous);
        assert.equal(storedPath(row),previous??null);
        assert.equal(phone.owner(destination),undefined);
        if(previous)assert.equal(phone.owner(previous),item);
        assert.equal(phone.disk(),downloaded);
        assert.deepEqual(phone.issues,[]);
    }
});

for(const cut of ['verify','dispatch'] as const){
    test('an interrupted first download settles after '+cut+' without another disk event',async t=>{
        const phone=device();t.after(phone.close);
        await phone.interrupt(cut);
        const client=await phone.boot(),local=await client.item(item);
        assert.equal((await local.state()).intent?.installed,false,'still verify the guarded replay');
        for(let n=0;n<2;n++){await client.syncPass();await client.settled()}
        const state=await local.state();
        assert.equal(state.intent,undefined);
        assert.equal(await local.enqueue(),undefined);
        assert.equal(await client.waitingReason(item,state),undefined);
        assert.ok(!state.dirty);
        assert.equal(phone.disk(),downloaded);
        assert.equal(phone.sends(),0);assert.equal(phone.writes(),0);
        assert.deepEqual(phone.issues,[]);
    });

    test('an outside edit after recovery from '+cut+' stays current and publishes without a conflict',async t=>{
        const phone=device();t.after(phone.close);
        await phone.interrupt(cut);
        const replay=await phone.boot();
        await replay.syncPass();await replay.settled();
        const client=await phone.boot(edited);
        await client.syncPass();await client.settled();
        const local=await client.item(item),put=await local.enqueue();
        assert.equal(phone.disk(),edited);
        assert.equal(put?.head.content,edited);
        assert.equal(put?.expect,1);
        assert.deepEqual(put?.keep,[]);
        assert.deepEqual((await local.state()).pins,[]);
        assert.equal(phone.sends(),1);assert.equal(phone.writes(),0);
        assert.deepEqual(phone.issues,[]);
    });
}

test('a same-session outside save is not fresh startup evidence',async t=>{
    const phone=device();t.after(phone.close);
    const local=await phone.interrupt('verify');
    await local.outsideSave(downloaded);
    assert.equal((await local.state()).dirty,true);
    assert.equal((await local.state()).intent?.installed,false);
});

test('typing after replay verification invalidates a matching older save report',async t=>{
    const phone=device();t.after(phone.close);
    await phone.interrupt('verify');
    const client=await phone.boot(),local=await client.item(item);
    const stamp=local.captureDiskSave();
    assert.equal((await local.verify((await local.prepare())!))?.kind,'installed');
    // An edit and undo returned the bytes to the same value in a newer generation.
    const previous=local.sample();
    t.mock.method(local['parts'].adapter,'sample',()=>({...previous,generation:previous.generation+2}));
    await local.dispatch();await local.finish();
    await local.diskSaved(downloaded,stamp);
    assert.equal((await local.state()).dirty,true);
    await local.diskSaved(downloaded,local.captureDiskSave());
    assert.equal((await local.state()).dirty,false);
});

for(const cut of ['verify','dispatch'] as const)
test('missing file after '+cut+' is recreated without a host save and a later outside edit wins',async t=>{
    const phone=device();t.after(phone.close);
    await phone.interrupt(cut);
    const client=await phone.boot(null),local=await client.item(item);
    await client.syncPass();await client.settled();
    if(cut==='dispatch'){
        assert.equal(local.missing,true);
        assert.equal(phone.disk(),undefined);
        assert.equal(await client.answerMissing(item,'bring back'),true);
    }
    assert.equal(local.missing,false);
    assert.equal(phone.disk(),downloaded);
    const recovered=await local.state();
    assert.equal(recovered.intent,undefined);
    assert.equal(await local.enqueue(),undefined);
    assert.equal(phone.sends(),0);
    const again=await phone.boot(edited);
    await again.syncPass();await again.settled();
    const put=await (await again.item(item)).enqueue();
    assert.equal(phone.disk(),edited);
    assert.equal(put?.head.content,edited);
    assert.deepEqual(put?.keep,[]);
    assert.ok(!recovered.dirty);
    assert.deepEqual(phone.issues,[]);
});

test('a missing confirmed download can still be deleted everywhere',async t=>{
    const phone=device();t.after(phone.close);
    await phone.interrupt('dispatch');
    const client=await phone.boot(null),local=await client.item(item);
    assert.equal(local.missing,true);
    assert.equal(await client.answerMissing(item,'delete everywhere'),true);
    assert.equal((await local.enqueue())?.deleted,true);
    assert.equal(phone.disk(),undefined);
    assert.deepEqual(phone.issues,[]);
});

for(const cut of ['dispatch','finish'] as const)for(const outside of [edited,''])
test('confirmed '+cut+' followed by an outside edit before first restart, length '+outside.length,async t=>{
    const phone=device();t.after(phone.close);
    const local=await phone.interrupt('dispatch');
    if(cut==='finish')await local.finish();
    const client=await phone.boot(outside);
    await client.syncPass();await client.settled();
    const put=await (await client.item(item)).enqueue();
    assert.equal(phone.disk(),outside);
    assert.equal(put?.head.content,outside);
    assert.deepEqual(put?.keep,[]);
    assert.equal(phone.writes(),0);
    assert.deepEqual(phone.issues,[]);
});

for(const cut of ['dispatch','finish'] as const)
test('without disk confirmation at '+cut+' the divergent file is kept through replay',async t=>{
    const phone=device();t.after(phone.close);
    const local=await phone.interrupt('verify');
    // An editor installation can confirm the text without confirming a disk write.
    const sample=local.sample();
    t.mock.method(local['parts'].adapter,'sample',()=>({...sample,diskGeneration:0}));
    await local.dispatch();
    if(cut==='finish')await local.finish();
    const client=await phone.boot('different bytes');
    const reopened=await client.item(item),state=await reopened.state();
    assert.equal(state.dirty,true);
    assert.deepEqual(state.pins.map(p=>p.content),['different bytes']);
    assert.equal(state.intent?.target,downloaded);
    await client.syncPass();await client.settled();
    const put=await reopened.enqueue();
    assert.equal(phone.disk(),downloaded);
    assert.equal(put?.head.content,downloaded);
    assert.deepEqual(put?.keep.map(p=>p.content),['different bytes']);
    assert.deepEqual(phone.issues,[]);
});

test('edit and undo after closed-file read-back prevent dispatch from confirming that generation',async t=>{
    const phone=device();t.after(phone.close);
    const local=await phone.interrupt('verify');
    const sample=local.sample();
    assert.equal(sample.diskGeneration,1);
    t.mock.method(local['parts'].adapter,'sample',()=>({...sample,generation:sample.generation+2}));
    await local.dispatch();await local.finish();
    assert.equal((await local.state()).dirty,true);
    const client=await phone.boot('unreported save');
    await client.syncPass();await client.settled();
    const put=await (await client.item(item)).enqueue();
    assert.equal(put?.head.content,downloaded);
    assert.deepEqual(put?.keep.map(h=>h.content),['unreported save']);
    assert.deepEqual(phone.issues,[]);
});
