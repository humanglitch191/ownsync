import 'fake-indexeddb/auto';
import '../sim.ts';
import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import type {App} from 'obsidian';
import type {Opened} from '../../src/engine/client/seal';

const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false,moduleCache:false});
const api=jiti('./obsidian-api.cjs');
class TFile {constructor(public path:string){}}
class TFolder {constructor(public path:string){}}
Object.assign(jiti(stub),api,{TFile,TFolder});
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');
const {EditorView}=jiti('@codemirror/view') as typeof import('@codemirror/view');

function host(t:TestContext){
    const observed=new Set<object>();
    let dirty=false;
    const previous=Object.getOwnPropertyDescriptor(globalThis,'MutationObserver');
    Object.defineProperty(globalThis,'MutationObserver',{configurable:true,value:class {
        observe(doc:object){observed.add(doc)}
        disconnect(){observed.clear();dirty=false}
        takeRecords(){return dirty?[{}]:[]}
    }});
    t.after(()=>{
        if(previous)Object.defineProperty(globalThis,'MutationObserver',previous);
        else Reflect.deleteProperty(globalThis,'MutationObserver');
    });
    const counts={walks:0,queries:0,lookups:0,focus:0};
    const events=new Map<string,()=>void>(),leaves:object[]=[];
    function document(){
        const editors:object[]=[],frames:object[]=[];
        return {editors,frames,querySelectorAll(selector:string){
            counts.queries++;
            return selector==='.cm-editor'?editors:frames;
        }};
    }
    const doc=document(),workspace={rootSplit:{doc},activeEditor:{file:{path:'0.md'}},
        on:(name:string,fn:()=>void)=>events.set(name,fn),
        iterateAllLeaves:(visit:(leaf:object)=>void)=>{counts.walks++;leaves.forEach(visit)}};
    let rename!:(file:TFile|TFolder,from:string)=>void;
    const vault={on(name:string,fn:typeof rename){if(name==='rename')rename=fn},configDir:'.obsidian'};
    const app={workspace,vault} as unknown as App;
    let focus=new Set<string>(),pending:Promise<void>|undefined;
    const moves:string[]=[],flushes:string[]=[];
    const session:InstanceType<typeof VaultSession>=Object.assign(Object.create(VaultSession.prototype),{
        app,paths:new Map(),byItem:new Map(),byDisk:new Map(),buffered:[],load(){},registerEvent(){},
        inventory:{refresh:async()=>{},files:()=>[],rename(){},renameTree(){}},watch(){},read:async()=>'disk',
        client:{itemIds:async()=>['0'],focusItems:async(ids:Set<string>)=>{counts.focus++;focus=ids},
            serialize:async(_:string,run:()=>Promise<void>)=>run(),flush:async(id:string)=>flushes.push(id),
            item:async(id:string)=>({retry:async({path}:{path:string})=>moves.push(id+' '+path)})},
    });
    const attach=async(n:number,path=n+'.md')=>{
        const base={item:String(n),path,rev:1,content:'disk',kind:'note'} as Opened;
        return (await session['attach'](base,{base,pins:[],writer:'device'})).adapter;
    };
    const start=async(openKnown:()=>Promise<void>)=>{
        Object.assign(session.client,{openKnown});
        await session.start(false);
    };
    function source(path:string,text:string,ownerDocument=doc){
        const file={path},cm={state:{doc:text}};
        const view=Object.assign(new api.MarkdownView(),{file,containerEl:{ownerDocument},editor:{cm},getMode:()=>'source'});
        leaves.push({view,getViewState:()=>({type:'markdown'})});
        return {file,cm,view};
    }
    t.mock.method(EditorView,'findFromDOM',(el:object)=>{counts.lookups++;return el});
    function embed(path:string,text:string){
        const info={app,file:{path}};
        return {state:{doc:text,field:()=>info,facet:()=>true},dom:{getClientRects:()=>[{}]},info};
    }
    async function move(file:TFile|TFolder,from:string){
        Object.assign(session,{event:(run:()=>Promise<void>)=>{pending=run()}});
        rename(file,from);
        await pending;
    }
    function mutate(doc:object){
        assert.ok(observed.has(doc));
        dirty=true;
    }
    return {doc,document,source,embed,attach,start,counts,events,workspace,focus:()=>focus,session,move,moves,flushes,mutate,observed};
}

test('10,000 startup samples across awaits share editor discovery',async t=>{
    const h=host(t);
    for(let i=0;i<8;i++)h.source(i+'.md','source');
    h.doc.editors.push(h.embed('9.md','embedded'));
    await h.start(async()=>{
        for(let i=0;i<10_000;i++){
            const adapter=await h.attach(i);
            assert.equal(adapter.sample().value,i<8?'source':i===9?'embedded':'disk');
        }
    });
    t.diagnostic(JSON.stringify(h.counts));
    assert.ok(h.counts.walks<=100 && h.counts.queries<=200 && h.counts.lookups<=100);
});

test('a tab event burst applies the last layout with bounded work',async t=>{
    const h=host(t);
    await h.start(async()=>{await h.attach(0);await h.attach(1);await h.attach(2)});
    const before={...h.counts};
    h.workspace.activeEditor.file.path='1.md';
    for(let i=0;i<10;i++){
        h.events.get('file-open')!();
        h.events.get('active-leaf-change')!();
        if(i===9)h.source('2.md','new split');
        h.events.get('layout-change')!();
    }
    await Promise.resolve();
    assert.deepEqual(h.focus(),new Set(['1','2']));
    t.diagnostic(JSON.stringify({walks:h.counts.walks-before.walks,focus:h.counts.focus-before.focus}));
    assert.ok(h.counts.walks-before.walks<=2 && h.counts.focus-before.focus<=2);
});

test('a single native rename looks up only its own path, folder moves snapshot descendants',async t=>{
    const h=host(t);
    await h.start(async()=>{
        for(let i=0;i<10_000;i++)await h.attach(i);
        await h.attach(10000,'sub/a.md');
        await h.attach(10001,'sub/deep/b.md');
        await h.attach(10002,'submarine/c.md');
    });
    const paths=h.session['paths'],get=paths.get.bind(paths),entries=paths.entries.bind(paths);
    let visits=0,gets=0;
    Object.assign(paths,{get(path:string){gets++;return get(path)},*[Symbol.iterator](){
        for(const pair of entries()){visits++;yield pair}
    }});
    await h.move(new TFile('new.md'),'9999.md');
    t.diagnostic(JSON.stringify({visits,gets}));
    const cost=visits+gets;
    assert.equal(h.session.itemAt('9999.md'),undefined);
    assert.equal(h.session.itemAt('new.md'),'9999');
    assert.equal(h.session.pathOf('9999'),'new.md');
    // A newly enrolled file under the original name is outside the move snapshot.
    const moving=h.move(new TFolder('other'),'sub');
    await h.attach(10003,'sub/late.md');
    await moving;
    assert.equal(h.session.itemAt('sub/late.md'),'10003');
    assert.deepEqual(h.moves,['9999 new.md','10000 other/a.md','10001 other/deep/b.md']);
    assert.deepEqual(h.flushes,['9999','10000','10001']);
    assert.equal(h.session.itemAt('submarine/c.md'),'10002');
    assert.equal(h.session.itemAt('other/deep/b.md'),'10001');
    assert.equal(paths.size,10004);
    assert.equal(visits,10003,'only the folder rename traverses existing paths');
    assert.ok(cost<=5);
});

test('startup rechecks file getters, split selection, frame navigation and pending DOM changes',async t=>{
    const h=host(t),popup=h.document(),inner=h.document();
    const tab=h.source('1.md','draft',popup);
    const frame={contentDocument:inner};
    popup.frames.push(frame);
    const embedded=h.embed('3.md','embedded');
    inner.editors.push(embedded);
    await h.start(async()=>{
        const a=await h.attach(1),b=await h.attach(2),c=await h.attach(3);
        assert.equal(b.sample().value,'disk');
        assert.equal(a.sample().value,'draft');
        await Promise.resolve();
        tab.file.path='2.md';
        tab.cm.state.doc='second';
        assert.equal(b.sample().value,'second');
        assert.equal(a.sample().value,'disk');
        const split=h.source('2.md','split');
        h.events.get('layout-change')!();
        Object.assign(h.session['paths'].get('2.md')!,{view:split.cm});
        assert.equal(b.sample().value,'split');
        assert.equal(c.sample().value,'embedded');
        await Promise.resolve();
        embedded.info.file.path='1.md';
        assert.equal(a.sample().value,'embedded');
        embedded.dom.getClientRects=()=>[];
        assert.equal(a.sample().value,'disk');
        frame.contentDocument=h.document();
        frame.contentDocument.editors.push(h.embed('3.md','navigated'));
        assert.equal(c.sample().value,'navigated');
        h.mutate(frame.contentDocument);
        frame.contentDocument.editors.push(h.embed('1.md','late'));
        assert.equal(a.sample().value,'late');
        const current=await h.attach(5);
        h.workspace.activeEditor.file.path='5.md';
        h.source('5.md','active before layout notification');
        assert.equal(current.sample().value,'active before layout notification');
        const newWindow=h.document();
        h.source('4.md','popout',newWindow);
        h.events.get('window-open')!();
        assert.equal((await h.attach(4)).sample().value,'popout');
        assert.ok(h.observed.has(newWindow));
    });
    assert.equal(h.observed.size,0);
});

test('failed startup also releases document observers',async t=>{
    const h=host(t);
    await assert.rejects(h.start(async()=>{
        (await h.attach(1)).sample();
        assert.ok(h.observed.has(h.doc));
        throw Error('mapping failed');
    }),/mapping failed/);
    assert.equal(h.observed.size,0);
});

test('stopping during the first item lookup installs no workspace listeners',async t=>{
    const {session,events,start}=host(t);
    let release!:(ids:string[])=>void,failInventory!:(error:Error)=>void;
    const ids=new Promise<string[]>(resolve=>{release=resolve});
    const inventory=new Promise<void>((_,reject)=>{failInventory=reject});
    const lookup=t.mock.fn(()=>ids),openKnown=t.mock.fn(async()=>{});
    Object.assign(session,{unload(){},writes:new Set(),typing:{close(){}},db:{close(){}}});
    Object.assign(session.client,{itemIds:lookup,disconnect(){},settled:async()=>{}});
    Object.assign(session['inventory'],{refresh:()=>inventory});
    const starting=start(openKnown);
    assert.equal(lookup.mock.callCount(),1);
    await session.stop();
    release([]);
    await Promise.resolve();
    failInventory(Error('late discovery failure'));
    await starting;
    assert.equal(events.size,0);
    assert.equal(openKnown.mock.callCount(),0);
    assert.equal(session.client.afterCatchUp,undefined);
});
