import 'fake-indexeddb/auto';
import '../sim.ts';
import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import type {App,TFile} from 'obsidian';
import type {EditorView,ViewUpdate} from '@codemirror/view';
import type {Transaction,TransactionSpec} from '@codemirror/state';
import type {Put} from '../../../server/src/itemsCodec';
import type {VaultKeys} from '../../src/keys';

const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false,moduleCache:false});
export const api=jiti('../adapter/obsidian-api.cjs');
Object.assign(jiti(stub),api);
const {EditorState}=jiti('@codemirror/state') as typeof import('@codemirror/state');
const {ViewUpdate:Update}=jiti('@codemirror/view') as {
    ViewUpdate:{create(v:EditorView,state:typeof EditorState.prototype,transactions:Transaction[]):ViewUpdate}
};
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');
const {ClientDatabase}=jiti('../../src/engine/client/database.ts') as typeof import('../../src/engine/client/database');
const {TypingStore}=jiti('../../src/adapter/typingCopy.ts') as typeof import('../../src/adapter/typingCopy');
const {OpenBudget}=jiti('../../src/engine/client/seal.ts') as typeof import('../../src/engine/client/seal');

export const item='1'.repeat(32),inc='2'.repeat(32),path='Trip.md',initial='Trip',first='Trip north',latest='Trip north again';

// One clean, already synced note. The same session and source editor stay open throughout.
export async function fixture(t:TestContext,reopen?:{name:string;disk:string},sharedClock=false,offline=false){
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
