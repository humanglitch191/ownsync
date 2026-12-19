import 'fake-indexeddb/auto';
import '../sim.ts';
import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import type {App,TFile} from 'obsidian';
import type {EditorView,ViewUpdate} from '@codemirror/view';
import type {Transaction,TransactionSpec} from '@codemirror/state';
import type {Put} from '../../../server/src/itemsCodec';
import type {VaultKeys} from '../../src/keys';

const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false,moduleCache:false});
const api=jiti('../adapter/obsidian-api.cjs');
Object.assign(jiti(stub),api);
const {EditorState}=jiti('@codemirror/state') as typeof import('@codemirror/state');
const {ViewUpdate:Update}=jiti('@codemirror/view') as {
    ViewUpdate:{create(v:EditorView,state:typeof EditorState.prototype,transactions:Transaction[]):ViewUpdate}
};
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');
const {ClientDatabase}=jiti('../../src/engine/client/database.ts') as typeof import('../../src/engine/client/database');
const {TypingStore}=jiti('../../src/adapter/typingCopy.ts') as typeof import('../../src/adapter/typingCopy');
const {OpenBudget}=jiti('../../src/engine/client/seal.ts') as typeof import('../../src/engine/client/seal');

const item='1'.repeat(32),inc='2'.repeat(32),path='Trip.md',initial='Trip',first='Trip north',latest='Trip north again';

// One clean, already synced note. The same session and source editor stay open throughout.
async function fixture(t:TestContext,reopen?:{name:string;disk:string},sharedClock=false,offline=false){
    let disk=reopen?.disk??initial;
    if(!reopen&&!sharedClock)t.mock.timers.enable({apis:['Date','setTimeout'],now:100000});
    const win=Object.assign(new EventTarget(),{navigator:{onLine:true}});
    const doc=Object.assign(new EventTarget(),{defaultView:win,hidden:false,querySelectorAll:()=>[]});
    const file={path,extension:'md'} as TFile;
    const vault={on(){},configDir:'.obsidian',getFileByPath:(p:string)=>p===file.path?file:null,
        async process(_:TFile,edit:(value:string)=>string){disk=edit(disk)},adapter:{
        list:async()=>({files:[path],folders:[]}),stat:async()=>({type:'file',size:disk.length}),
        readBinary:async()=>new TextEncoder().encode(disk).buffer
    }};
    const view=Object.assign(new api.MarkdownView(),{file,containerEl:{ownerDocument:doc},getMode:()=>'source'});
    const leaf={view,getViewState:()=>({type:'markdown'})};
    const leaves=[leaf];
    const workspace={on(){},rootSplit:{doc},getLeavesOfType:()=>leaves,iterateAllLeaves:(visit:(l:typeof leaf)=>void)=>leaves.forEach(visit)};
    const app={vault,workspace} as unknown as App;
    const cm={hasFocus:true,composing:false,state:EditorState.create({doc:disk,extensions:api.editorInfoField.init(()=>({app,file}))}),
        dispatch(spec:TransactionSpec){
            const tr=cm.state.update(spec);
            const update=Update.create(cm as unknown as EditorView,tr.state,[tr]);
            cm.state=tr.state;
            editor.update(update);
        }};
    view.editor={cm};

    const name=reopen?.name??crypto.randomUUID();
    const db=new ClientDatabase(name),issues:unknown[]=[],puts:Put[]=[],notices:string[]=[];
    const typing=new TypingStore(crypto.randomUUID(),indexedDB,e=>issues.push(e));
    const keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>new Uint8Array(32),state:{}} as unknown as VaultKeys;
    const session=new VaultSession(app,'',keys,db,typing,'desktop',new OpenBudget(100000),{
        problem:(_,e)=>issues.push(e),status(){},notice:async n=>{notices.push(n.type)},
        durability:e=>{if(e)issues.push(e)},deviceName:()=>'desktop'
    });
    const client=session.client,connection=client.connection;
    async function close(){
        client.disconnect();
        await db.close();
        await typing.close();
        assert.deepEqual(issues,[]);
        return {name,disk};
    }
    t.after(async()=>{await close()});
    const base={...client['initial'](item,inc,'note'),rev:1,op:'3'.repeat(32),deleted:false,path,content:initial};
    if(!reopen)await db.update('item/'+JSON.stringify([client.codec.vault,item,inc]),()=>({
        put:{base,pins:[],writer:(sharedClock?'8':'4').repeat(32)},result:undefined
    }));
    Object.assign(session,{load(){},unload(){},registerEvent(){},
        registerDomEvent:(target:EventTarget,event:string,fn:EventListener)=>target.addEventListener(event,fn)});
    connection.connect=()=>connection['setStatus']('connecting');
    connection.send=frame=>{
        if(connection.status!=='synced')return false;
        if(frame.t==='put')puts.push(frame);
        else if(frame.t==='version'){
            // Read back the actual sealed head and kept slots when a conflict put is acknowledged.
            const put=puts.find(p=>p.expect+1===frame.rev);
            assert.ok(put);
            const slot=frame.n===0?put:Array.from(put.keep)[frame.n-1];
            assert.ok(slot);
            void client['receive']({...frame,value:{...put,...slot,rev:frame.rev,seq:frame.rev,at:Date.now()}});
        }else assert.equal(frame.t,'relay');
        return true;
    };
    const focus=t.mock.method(client,'focusItems'),passes=t.mock.method(client,'syncPass');
    async function settle(){
        await Promise.all([...focus.mock.calls,...passes.mock.calls].map(c=>c.result));
        await session.drainWrites();
        assert.deepEqual(issues,[]);
    }
    await session.start(false);
    const plugin=session.extension as unknown as {create(v:EditorView):{update(u:ViewUpdate):void;destroy():void}};
    const editor=plugin.create(cm as unknown as EditorView);
    function connect(){
        client.connect();
        connection['setStatus']('synced');
    }
    if(!offline)connect();
    await settle();
    const local=await client.item(item);
    if(!reopen){
        const clean=await local.state();
        assert.ok(!clean.dirty && !clean.intent && !clean.attempts?.length && !clean.pins.length);
        assert.equal(puts.length,0);
    }
    const text=()=>cm.state.doc.toString();
    async function type(insert:string){
        cm.dispatch({changes:{from:cm.state.doc.length,insert},userEvent:'input.type'});
        await settle();
        assert.equal(local.sample().value,text());
    }
    async function deleteSuffix(){
        cm.dispatch({changes:{from:first.length,to:cm.state.doc.length},userEvent:'delete.backward'});
        await settle();
        assert.equal(text(),first);
    }
    async function save(value=text()){
        disk=value;
        await session['observe'](file,file.path,'modify');
        await settle();
    }
    async function away(hidden:boolean){
        cm.hasFocus=false;
        win.dispatchEvent(new Event('blur'));
        if(hidden){
            doc.hidden=true;
            doc.dispatchEvent(new Event('visibilitychange'));
            await settle();
        }
        assert.equal(connection.status,hidden?'offline':'synced');
        t.mock.timers.tick(600_000);
        if(hidden){
            doc.hidden=false;
            doc.dispatchEvent(new Event('visibilitychange'));
            await settle();
            assert.equal(connection.status,'connecting');
            connection['setStatus']('catching up');
        }
        cm.hasFocus=true;
        win.dispatchEvent(new Event('focus'));
    }
    async function ack(put:Put){
        await client['receive']({t:'ok',op:put.op,rev:put.expect+1});
        await settle();
        assert.equal((await local.state()).base.op,put.op);
    }
    async function echo(put:Put){
        const rev=put.expect+1;
        await client['receive']({...put,t:'item',rev,seq:rev,at:Date.now()});
        if(connection.status==='catching up')connection['setStatus']('synced');
        await settle();
        assert.equal((await local.state()).base.op,put.op);
    }
    function split(){
        const second=Object.assign(new api.MarkdownView(),view,{editor:{cm:{state:cm.state}}});
        leaves.push({...leaf,view:second});
    }
    async function competing(content:string){
        const base=(await local.state()).base,op='5'.repeat(32),rev=base.rev+1;
        const head={...base,op,rev,content,last:{...base.last,['6'.repeat(32)]:op}};
        const wire=await client.codec.put({head,inc,item,op,epoch:0,expect:base.rev,path,deleted:false,
            hold:false,keep:[],release:[],chunks:[]},()=>assert.fail('inline note'));
        return {...wire,rev,seq:rev,at:Date.now()};
    }
    async function advance(ms:number){
        t.mock.timers.tick(ms);
        await settle();
    }
    return {type,save,away,ack,echo,puts,local,text,notices,split,client,deleteSuffix,close,competing,
        settle,advance,cm,file,session,editor,view,connect,vault};
}

for(const incoming of [false,true])
test('tab switch with a host save queued inside '+(incoming?'incoming drain':'timer flush'),async t=>{
    const f=await fixture(t);
    await f.type(' north');
    await f.advance(200);
    await f.ack(f.puts[0]!);
    await f.type(' again');
    const drain=f.client['drain'].bind(f.client);
    let saving:Promise<void>|undefined;
    const leave=()=>{
        if(saving)return;
        saving=f.save();
        f.view.file={path:'Other.md'};
    };
    f.client['drain']=async id=>{
        if(incoming)leave();
        const empty=await drain(id);
        leave();
        return empty;
    };
    if(incoming){
        const head=await f.competing(first+' remote');
        await f.client['receive']({...head,t:'item'});
        await f.settle();
    }else await f.advance(3000);
    assert.ok(saving);
    await saving;
    const pending=await f.local.enqueue();
    assert.equal(pending?.head.content,latest);
    assert.deepEqual(pending.keep.map(h=>h.content),incoming?[first+' remote',latest]:[]);
    assert.equal(f.puts.length,2);
    await f.ack(f.puts[1]!);
    assert.equal((await f.local.state()).base.content,latest);
    assert.equal(f.puts.length,2);
});

for(const saved of [false,true])
test('offline typing, '+(saved?'explicit host save':'undo')+' and reconnect',async t=>{
    const f=await fixture(t,undefined,false,true);
    await f.type(' north');
    await f.advance(3500);
    assert.equal(await f.local.enqueue(),undefined);
    if(saved)await f.save();
    else f.cm.dispatch({changes:{from:initial.length,to:first.length},userEvent:'undo'});
    await f.advance(3500);
    assert.equal((await f.local.enqueue())?.head.content,saved?first:undefined);
    f.connect();
    await f.settle();
    await f.advance(3500);
    assert.equal(f.puts.length,saved?1:0);
    assert.equal(f.local.sample().value,saved?first:initial);
});

test('offline whole-document restore then openFile without a modify event cannot freeze the discarded draft',async t=>{
    const f=await fixture(t,undefined,false,true);
    for(let i=0;i<110;i++){
        f.cm.dispatch({changes:{from:f.cm.state.doc.length,insert:'x'},userEvent:'input.type'});
        await f.advance(34);
    }
    assert.equal(f.text(),initial+'x'.repeat(110));
    assert.equal(await f.local.enqueue(),undefined);
    f.cm.dispatch({changes:{from:0,to:f.cm.state.doc.length,insert:initial}});
    // Saving identical bytes produces no modify. No engine sample between
    // restoring the document and reusing the leaf for another note.
    await f.advance(1000);
    assert.equal(f.text(),initial);
    assert.equal(new TextDecoder().decode(await f.vault.adapter.readBinary()),initial);
    f.view.file={path:'Other.md'};
    await f.client.focusItems(new Set());
    await f.settle();
    assert.equal((await f.local.enqueue())?.head.content,undefined);
    f.connect();
    await f.settle();
    await f.advance(3000);
    assert.equal(f.puts.length,0);
});

for(const getterFirst of [false,true])
test('an unrelated whole-document load cannot replace outgoing typing, getter first '+getterFirst,async t=>{
    const f=await fixture(t,undefined,false,true);
    await f.type(' north');
    const other={path:'Other.md'} as TFile;
    // A different file can have the same bytes as the original on disk.
    if(getterFirst)(f.cm.state.field(api.editorInfoField) as {file:TFile}).file=other;
    f.cm.dispatch({changes:{from:0,to:first.length,insert:getterFirst?initial:'other note'}});
    f.view.file=other;
    await f.client.focusItems(new Set());
    assert.equal((await f.local.enqueue())?.head.content,first);
});

test('a key following a verified whole-document restore survives immediate detachment',async t=>{
    const f=await fixture(t,undefined,false,true);
    await f.type(' north');
    f.cm.dispatch({changes:{from:0,to:first.length,insert:initial}});
    f.cm.dispatch({changes:{from:initial.length,insert:' south'},userEvent:'input.type'});
    f.view.file={path:'Other.md'};
    await f.client.focusItems(new Set());
    assert.equal((await f.local.enqueue())?.head.content,'Trip south');
});

test('detached editor keeps its last verified edit through a duplicate and a delayed disk report',async t=>{
    const f=await fixture(t);
    await f.type(' north');
    await f.advance(200);
    await f.ack(f.puts[0]!);
    await f.type(' again');
    f.view.file={path:'Other.md'};
    await f.save(initial);
    assert.equal((await f.local.enqueue())?.head.content,latest);
    await f.save(first);
    assert.equal((await f.local.enqueue())?.head.content,latest);
    assert.equal(f.local.sample().value,latest);
    await f.save(latest);
    await f.ack(f.puts[1]!);
    assert.equal((await f.local.state()).base.content,latest);
    assert.equal(f.local.sample().value,latest);
    assert.equal(f.session['paths'].get(path)?.pendingEditor,undefined);
});

test('detached editor releases its fallback on host save and accepts a later outside edit',async t=>{
    const f=await fixture(t);
    await f.type(' north');
    f.view.file={path:'Other.md'};
    await f.save(first);
    await f.ack(f.puts[0]!);
    await f.save('external');
    assert.equal(f.local.sample().value,'external');
    assert.equal((await f.local.enqueue())?.head.content,'external');
});

test('a detached unsaved draft and a different disk edit both survive until a real save',async t=>{
    const f=await fixture(t);
    await f.type(' north');
    await f.advance(200);
    await f.ack(f.puts[0]!);
    f.view.file={path:'Other.md'};
    await f.client.flush(item);
    await f.save('External edit');
    const pending=await f.local.enqueue();
    assert.equal(pending?.head.content,first);
    assert.deepEqual(pending.keep.map(copy=>copy.content),['External edit']);
    await f.ack(f.puts[1]!);
    await f.save(first);
    assert.equal(f.session['paths'].get(path)?.pendingEditor,undefined);
    assert.equal(f.puts.length,2);
    assert.deepEqual(f.notices,['clash']);
});

for(const delayed of [false,true])
test('undo to original disk, detach and outside edit, intervening delayed save '+delayed,async t=>{
    const f=await fixture(t);
    await f.type(' north');
    await f.advance(200);
    await f.ack(f.puts[0]!);
    f.cm.dispatch({changes:{from:initial.length,to:first.length},userEvent:'undo'});
    await f.settle();
    if(delayed)await f.save(first);
    else await f.advance(3000);
    assert.equal((await f.local.enqueue())?.head.content,initial);
    await f.ack(f.puts[1]!);
    f.view.file={path:'Other.md'};
    await f.client.flush(item);
    assert.equal(f.local.sample().value,initial);
    assert.equal(f.puts.length,2);
    if(delayed)await f.save(initial);
    assert.equal(f.session['paths'].get(path)?.pendingEditor,undefined);
    await f.save('External edit');
    assert.equal((await f.local.enqueue())?.head.content,'External edit');
    assert.deepEqual(f.puts.map(p=>p.keep.length),[0,0,0]);
    await f.ack(f.puts[2]!);
    assert.equal((await f.local.state()).base.content,'External edit');
});

test('undo and peer projection replace the fallback before detaching',async t=>{
    const f=await fixture(t);
    await f.type(' north');
    f.cm.dispatch({changes:{from:initial.length,to:first.length},userEvent:'undo'});
    f.view.file={path:'Other.md'};
    assert.equal(f.local.sample().value,initial);
    f.view.file=f.file;
    const head=await f.competing('Trip remote');
    await f.client['receive']({...head,t:'item'});
    await f.settle();
    assert.equal(f.text(),'Trip remote');
    f.view.file={path:'Other.md'};
    await f.client.flush(item);
    assert.equal(f.local.sample().value,'Trip remote');
    assert.equal(f.puts.length,0);
});

test('a full host load wins over the fallback and cannot revive the old document on close',async t=>{
    const f=await fixture(t);
    await f.type(' north');
    f.cm.dispatch({changes:{from:0,to:first.length,insert:'new host document'}});
    assert.equal(f.local.sample().value,'new host document');
    await f.advance(200);
    assert.equal(f.puts.length,0);
    f.view.file={path:'Other.md'};
    assert.equal(f.local.sample().value,initial);
});

test('a reopened live editor wins over the detached fallback before any host report',async t=>{
    const f=await fixture(t);
    await f.type(' north');
    f.view.file={path:'Other.md'};
    f.editor.destroy();
    await f.settle();
    assert.equal(f.local.sample().value,first);
    const state=f.cm.state.update({changes:{from:first.length,insert:' reopened'}}).state;
    f.view.editor={cm:{state}};
    f.view.file=f.file;
    assert.equal(f.local.sample().value,first+' reopened');
    assert.equal(f.session['paths'].get(path)?.pendingEditor,undefined);
    await f.save(first+' reopened');
    f.view.file={path:'Elsewhere.md'};
    assert.equal(f.local.sample().value,first+' reopened');
});

test('detached fallback follows a native rename of the same file, never a replacement',async t=>{
    const f=await fixture(t);
    await f.type(' north');
    f.view.file={path:'Other.md'};
    f.file.path='Moved.md';
    assert.equal(f.local.sample().value,first);
    const loc=f.session['paths'].get(path)!;
    f.session['move'](loc,f.file.path);
    assert.equal(f.local.sample().value,first);
    f.vault.getFileByPath=()=>({...f.file} as TFile);
    assert.equal(f.local.sample().value,initial);
    assert.equal(loc.pendingEditor,undefined);
});

test('alternating single edits reach the other editor before either host autosaves',async t=>{
    const a=await fixture(t),b=await fixture(t,undefined,true);
    const advance=async(ms:number)=>{
        t.mock.timers.tick(ms);
        await Promise.all([a.settle(),b.settle()]);
    };
    await advance(1);
    for(const [from,to] of [[a,b],[b,a]] as const){
        const session=from.client.sessionId;
        await to.client['incomingRelay'](item,await from.client.codec.sealRelay(item,{
            session,order:1,expires:Date.now()+5000,value:{type:'presence',screen:session,open:true,ask:false}
        }));
    }
    await advance(1200);
    // Like the paired trial, wait for both hosts to save before switching sides.
    // Model 25 ms for transport and 2 s from each editor change to its disk event.
    const times:number[]=[];
    let expected=initial;
    for(const letter of 'abcdefghijklmnopqrstuvwxyzabcdefghijklmn'){
        const [from,to]=times.length%2?[b,a] as const:[a,b] as const;
        const start=Date.now(),sent=from.puts.length;
        from.cm.dispatch({changes:{from:from.text().length,insert:letter}});
        await from.settle();
        expected+=letter;
        assert.equal(from.text(),expected);
        while(from.puts.length===sent && Date.now()-start<2000)await advance(20);
        const saved=Date.now()-start===2000;
        if(saved)await from.save();
        const put=from.puts[sent]!;
        assert.ok(put);
        await advance(25);
        await from.ack(put);
        await to.echo(put);
        assert.equal(to.text(),expected);
        const elapsed=Date.now()-start;
        times.push(elapsed);
        if(!saved){
            await advance(2000-elapsed);
            await from.save();
            await advance(elapsed);
        }else await advance(2000);
        await to.save();
        await advance(450);
        assert.equal(from.puts.length,sent+1);
        assert.equal(a.puts.length+b.puts.length,times.length);
    }
    t.diagnostic('Simulated edit to remote model (ms) '+JSON.stringify(times));
    assert.ok(times.every(ms=>ms<1000));
});

test('a burst waits for quiet, an early disk report consumes it, and solo repeats stay bounded',async t=>{
    const {type,advance,save,puts,ack,local,text}=await fixture(t);
    const freeze=t.mock.method(local,'freeze');
    await type('a');
    await advance(150);
    await type('b');
    await advance(199);
    assert.equal(puts.length,0);
    await advance(1);
    assert.equal(puts.length,1);
    assert.equal((await local.enqueue())?.head.content,text());
    await ack(puts[0]!);
    await type('c');
    await advance(2999);
    assert.equal(puts.length,1);
    await advance(1);
    assert.equal(puts.length,2);
    assert.equal((await local.enqueue())?.head.content,text());
    await ack(puts[1]!);
    await advance(4000);
    await type('d');
    await advance(199);
    await save();
    assert.equal(puts.length,3);
    const count=freeze.mock.callCount();
    await advance(4000);
    assert.equal(freeze.mock.callCount(),count);
});

for(const reply of ['ACK','echo','ACK then echo'] as const)
test('continuous typing and peer activity respect the active interval with a late '+reply,async t=>{
    const {type,advance,puts,ack,echo,client,local,text}=await fixture(t);
    for(let i=0;i<6;i++){
        await type('x');
        await advance(i===5?99:100);
    }
    assert.equal(puts.length,0);
    await advance(1);
    assert.equal(puts.length,1);
    assert.equal(client['clocks'].get(item)?.wake,undefined);
    await advance(50);
    await type('y');
    await advance(50);
    if(reply!=='echo')await ack(puts[0]!);
    if(reply!=='ACK')await echo(puts[0]!);
    assert.equal(puts.length,1,'confirmation must not start a save for each new key');
    const session='7'.repeat(32);
    await client['incomingRelay'](item,await client.codec.sealRelay(item,{
        session,order:1,expires:Date.now()+5000,value:{type:'presence',screen:session,open:true,ask:false}
    }));
    await advance(1099);
    assert.equal(puts.length,1);
    await advance(1);
    assert.equal(puts.length,2);
    assert.equal((await local.enqueue())?.head.content,text());
    await ack(puts[1]!);
    // Remain present, but lose fast eligibility exactly at the next deadline.
    await advance(2700);
    await type('z');
    await advance(200);
    assert.equal(puts.length,3);
    await ack(puts[2]!);
    await type('!');
    await advance(1200);
    assert.equal(puts.length,3);
    await advance(1800);
    assert.equal(puts.length,4);
});

test('a timer queued behind another item turn rechecks the latest keystroke',async t=>{
    const {type,advance,client,cm,puts,local,text}=await fixture(t);
    await type('a');
    let release!:()=>void;
    const paused=new Promise<void>(resolve=>{release=resolve});
    void client.serialize(item,()=>paused);
    t.mock.timers.tick(200);
    cm.dispatch({changes:{from:text().length,insert:'b'},userEvent:'input.type'});
    release();
    await advance(199);
    assert.equal(puts.length,0);
    await advance(1);
    assert.equal(puts.length,1);
    assert.equal((await local.enqueue())?.head.content,text());
});

for(const action of ['composition','path switch','close','unload'] as const)
test('pending editor wake during '+action,async t=>{
    const {type,advance,session,cm,file,editor,local,puts}=await fixture(t);
    const freeze=t.mock.method(local,'freeze');
    await type('a');
    await advance(199);
    if(action==='composition')cm.composing=true;
    if(action==='path switch')file.path='Other.md';
    if(action==='close')editor.destroy();
    if(action==='unload')await session.stop();
    await advance(4000);
    const expected=action==='close'?1:0;
    assert.equal(puts.length,expected);
    assert.equal(freeze.mock.callCount(),expected);
});

test('when transport declines a timed put, reconnect retries the same sealed operation',async t=>{
    const {type,advance,client,settle,puts,local,ack}=await fixture(t);
    const send=client.connection.send;
    client.connection.send=f=>f.t==='put'?false:send(f);
    await type('a');
    await advance(200);
    const pending=await local.enqueue();
    assert.ok(pending);
    assert.equal(puts.length,0);
    client.disconnect();
    client.connection.send=send;
    client.connect();
    client.connection['setStatus']('synced');
    await settle();
    assert.deepEqual(puts.map(p=>p.op),[pending.op]);
    await ack(puts[0]!);
    await advance(4000);
    assert.equal(puts.length,1);
});

test('disconnect invalidates a queued wake and a late tick; reconnect recovers the edit',async t=>{
    const {type,advance,client,settle,puts,local,text}=await fixture(t);
    await type('a');
    let release!:()=>void;
    const paused=new Promise<void>(resolve=>{release=resolve});
    void client.serialize(item,()=>paused);
    t.mock.timers.tick(200);
    client.disconnect();
    await client.tick(item);
    release();
    await advance(4000);
    assert.equal(await local.enqueue(),undefined);
    assert.equal(client['clocks'].get(item)?.wake,undefined);
    client.connect();
    client.connection['setStatus']('synced');
    await settle();
    await advance(1);
    assert.equal(puts.length,1);
    assert.equal((await local.enqueue())?.head.content,text());
});

for(const hidden of [false,true])for(const acked of [false,true])
test('open note after ten minutes, '+(hidden?'hidden':'blur only')+', '+(acked?'acknowledged':'missing ACK'),async t=>{
    const {type,save,away,ack,echo,puts,local,text,notices}=await fixture(t);
    await type(' north');
    await save();
    assert.equal(puts.length,1);
    const original=puts[0]!;
    assert.equal((await local.enqueue())?.head.content,first);
    if(acked)await ack(original);
    await away(hidden);
    await type(' again');
    await echo(original);
    await save();
    assert.equal(text(),latest);
    assert.equal(puts.length,2);
    assert.equal(puts[1]!.expect,2);
    assert.deepEqual(puts.map(p=>p.keep.length),[0,0]);
    await ack(puts[1]!);
    const state=await local.state();
    assert.equal(state.base.content,latest);
    assert.deepEqual(state.pins,[]);
    assert.deepEqual(notices,[]);
    assert.ok(!state.dirty && !state.intent && !state.attempts?.length);
});

async function resumeTyping(t:TestContext){
    const f=await fixture(t);
    await f.type(' north');
    await f.save();
    await f.ack(f.puts[0]!);
    await f.away(false);
    // Let the editor flush before the host reports the intermediate save.
    await f.type(' a');
    await f.advance(200);
    const snapshot=f.text(),intermediate=f.puts[1]!;
    assert.equal((await f.local.enqueue())?.head.content,snapshot);
    await f.type('gain');
    return {...f,snapshot,intermediate};
}

for(const order of ['before ACK','after ACK','after own echo','other prefix','split view'])
test('intermediate disk save after blur: '+order,async t=>{
    const {save,ack,echo,puts,local,text,notices,split,snapshot,intermediate}=await resumeTyping(t);
    if(order==='after ACK')await ack(intermediate);
    if(order==='after own echo')await echo(intermediate);
    if(order==='split view')split();
    // Both values are prefixes. Only the snapshot was actually typed here.
    const reported=order==='other prefix'?'Trip north ag':snapshot;
    await save(reported);
    assert.equal(text(),latest);
    const delayed=await local.state();
    assert.equal(delayed.disk??delayed.base.content,reported);
    assert.equal(delayed.mine??delayed.base.content,latest);
    assert.equal(delayed.dirty,true);
    await save();
    if(order!=='after ACK' && order!=='after own echo')await ack(intermediate);
    const pending=await local.enqueue();
    assert.equal(pending?.head.content,latest);
    assert.equal(puts.length,3);
    await ack(puts[2]!);
    assert.equal(text(),latest);
    const final=await local.state();
    assert.equal(final.base.content,latest);
    assert.ok(!final.dirty && !final.intent && !final.attempts?.length && !final.pins.length);
    const conflict=order==='other prefix' || order==='split view';
    assert.deepEqual({copies:pending.keep.map(h=>h.content),kept:puts[2]!.keep.length,notices},
        conflict?{copies:[reported],kept:1,notices:['clash']}:{copies:[],kept:0,notices:[]});
});

test('a newer disk save ends the evidence for an older editor snapshot',async t=>{
    const {save,type,snapshot,local,text}=await resumeTyping(t);
    await save();
    await type('!');
    await save(snapshot);
    assert.equal(text(),latest+'!');
    assert.deepEqual((await local.state()).pins.map(h=>h.content),[snapshot]);
});

test('a competing remote revision with the intermediate text still preserves both edits',async t=>{
    const {ack,local,client,snapshot,text,puts,notices,competing}=await resumeTyping(t);
    const remote=await competing(snapshot);
    await client['receive']({...remote,t:'item'});
    await client.settled();
    assert.equal((await local.state()).base.op,remote.op);
    assert.equal(text(),latest);
    assert.deepEqual((await local.enqueue())?.keep.map(h=>h.content),[snapshot,latest]);
    await ack(puts[2]!);
    assert.deepEqual(notices,['clash']);
});

for(const action of ['delete','replace'])
test('a delayed modify cannot bypass a pending '+action,async t=>{
    const {local,snapshot,save,notices}=await resumeTyping(t);
    if(action==='delete')await local.retry({path:null,deleted:true});
    else assert.ok(await local.replace('replacement',local.sample(),(await local.state()).base.op));
    await save(snapshot);
    const state=await local.state();
    if(action==='delete'){
        assert.deepEqual(notices,['delete-dropped']);
        assert.ok(!state.placement?.deleted);
    }else{
        assert.ok(state.replacement);
        assert.ok(state.pins.some(h=>h.content===snapshot));
    }
});

for(const order of ['refusal','restart then refusal','save then restart then pull'])
test('recover a delayed disk snapshot when the put loses: '+order,async t=>{
    const f=await resumeTyping(t);
    await f.deleteSuffix();
    await f.save(f.snapshot);
    if(order==='save then restart then pull')await f.save();
    const current=order==='refusal'?f:await fixture(t,await f.close());
    const {client,local,puts,competing,text,save,ack,notices}=current;
    assert.equal(puts[puts.length-1]?.op,f.intermediate.op);
    assert.equal(text(),first);
    const head=await competing('Trip north remote');
    if(order==='save then restart then pull')await client['receive']({t:'item',...head});
    else await client['receive']({t:'refused',reason:'rev',op:f.intermediate.op,head});
    await client.settled();
    assert.equal(text(),'Trip north remote');
    await save();
    const pending=await local.enqueue();
    assert.deepEqual(pending?.keep.map(h=>h.content),[f.snapshot]);
    assert.equal(pending?.head.content,text());
    await ack(puts[puts.length-1]!);
    assert.deepEqual(notices,['clash']);
    assert.deepEqual((await local.state()).pins,[]);
});

for(const duplicate of [false,true])
test('successive delayed editor saves, duplicate observation '+duplicate,async t=>{
    const {type,save,ack,local,text,puts,notices,snapshot,intermediate}=await resumeTyping(t);
    if(duplicate)await save(first);
    await save(snapshot);
    await ack(intermediate);
    await type('!');
    if(duplicate)await save(snapshot);
    await save(latest);
    await save();
    await ack(puts[2]!);
    assert.equal((await local.enqueue())?.head.content,latest+'!');
    assert.deepEqual(puts.map(p=>p.keep.length),[0,0,0,0]);
    await ack(puts[3]!);
    assert.equal(text(),latest+'!');
    assert.equal((await local.state()).base.content,text());
    assert.deepEqual(notices,[]);
});

test('a split opening while the disk report waits for IndexedDB invalidates the editor match',async t=>{
    const {local,save,snapshot,split}=await resumeTyping(t);
    const outside=local.outsideSave.bind(local);
    t.mock.method(local,'outsideSave',(...args:Parameters<typeof outside>)=>{
        const transaction=outside(...args);
        split();
        return transaction;
    });
    await save(snapshot);
    assert.deepEqual((await local.state()).pins.map(h=>h.content),[snapshot]);
});
