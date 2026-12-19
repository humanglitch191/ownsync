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
async function fixture(t:TestContext){
    let now=Date.now(),disk=initial;
    t.mock.method(Date,'now',()=>now);
    const win=Object.assign(new EventTarget(),{navigator:{onLine:true}});
    const doc=Object.assign(new EventTarget(),{defaultView:win,hidden:false,querySelectorAll:()=>[]});
    const file={path,extension:'md'} as TFile;
    const vault={on(){},configDir:'.obsidian',getFileByPath:(p:string)=>p===path?file:null,adapter:{
        list:async()=>({files:[path],folders:[]}),stat:async()=>({type:'file',size:disk.length}),
        readBinary:async()=>new TextEncoder().encode(disk).buffer
    }};
    const view=Object.assign(new api.MarkdownView(),{file,containerEl:{ownerDocument:doc},getMode:()=>'source'});
    const leaf={view,getViewState:()=>({type:'markdown'})};
    const leaves=[leaf];
    const workspace={on(){},rootSplit:{doc},getLeavesOfType:()=>leaves,iterateAllLeaves:(visit:(l:typeof leaf)=>void)=>leaves.forEach(visit)};
    const app={vault,workspace} as unknown as App;
    const cm={hasFocus:true,state:EditorState.create({doc:disk,extensions:api.editorInfoField.init(()=>({app,file}))}),
        dispatch(spec:TransactionSpec){
            const tr=cm.state.update(spec);
            const update=Update.create(cm as unknown as EditorView,tr.state,[tr]);
            cm.state=tr.state;
            editor.update(update);
        }};
    view.editor={cm};

    const db=new ClientDatabase(crypto.randomUUID()),issues:unknown[]=[],puts:Put[]=[],notices:string[]=[];
    const typing=new TypingStore(crypto.randomUUID(),indexedDB,e=>issues.push(e));
    const keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>new Uint8Array(32),state:{}} as unknown as VaultKeys;
    const session=new VaultSession(app,'',keys,db,typing,'desktop',new OpenBudget(100000),{
        problem:(_,e)=>issues.push(e),status(){},notice:async n=>{notices.push(n.type)},
        durability:e=>{if(e)issues.push(e)},deviceName:()=>'desktop'
    });
    const client=session.client,connection=client.connection;
    t.after(async()=>{client.disconnect();await db.close();await typing.close();assert.deepEqual(issues,[])});
    const base={...client['initial'](item,inc,'note'),rev:1,op:'3'.repeat(32),deleted:false,path,content:initial};
    await db.update('item/'+JSON.stringify([client.codec.vault,item,inc]),()=>({
        put:{base,pins:[],writer:'4'.repeat(32)},result:undefined
    }));
    Object.assign(session,{load(){},registerEvent(){},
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
            void client['receive']({...frame,value:{...put,...slot,rev:frame.rev,seq:frame.rev,at:now}});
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
    const plugin=session.extension as unknown as {create(v:EditorView):{update(u:ViewUpdate):void}};
    const editor=plugin.create(cm as unknown as EditorView);
    client.connect();
    connection['setStatus']('synced');
    await settle();
    const local=await client.item(item);
    const clean=await local.state();
    assert.ok(!clean.dirty && !clean.intent && !clean.attempts?.length && !clean.pins.length);
    assert.equal(puts.length,0);
    const text=()=>cm.state.doc.toString();
    async function type(insert:string){
        cm.dispatch({changes:{from:cm.state.doc.length,insert},userEvent:'input.type'});
        await settle();
        assert.equal(local.sample().value,text());
    }
    async function save(value=text()){
        disk=value;
        await session['observe'](file,path,'modify');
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
        now+=600_000;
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
        await client['receive']({...put,t:'item',rev,seq:rev,at:now});
        if(connection.status==='catching up')connection['setStatus']('synced');
        await settle();
        assert.equal((await local.state()).base.op,put.op);
    }
    function split(){
        const second=Object.assign(new api.MarkdownView(),view,{editor:{cm:{state:cm.state}}});
        leaves.push({...leaf,view:second});
    }
    return {type,save,away,ack,echo,puts,local,text,notices,split,client};
}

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
    // The first keystroke trips the overdue flush clock. The editor advances
    // again before the host reports the intermediate save.
    await f.type(' a');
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
    const {ack,local,client,snapshot,text,puts,notices}=await resumeTyping(t);
    const base=(await local.state()).base,op='5'.repeat(32),rev=base.rev+1;
    const head={...base,op,rev,content:snapshot,last:{...base.last,['6'.repeat(32)]:op}};
    const wire=await client.codec.put({head,inc,item,op,epoch:0,expect:base.rev,path,deleted:false,
        hold:false,keep:[],release:[],chunks:[]},()=>assert.fail('inline note'));
    await client['receive']({...wire,t:'item',rev,seq:rev,at:Date.now()});
    await client.settled();
    assert.equal((await local.state()).base.op,op);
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
