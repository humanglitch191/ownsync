import 'fake-indexeddb/auto';
import '../sim.ts';
import type {VaultKeys} from '../../src/keys';
import type {TypingStore} from '../../src/adapter/typingCopy';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import type {App,TFile} from 'obsidian';
import type {Opened} from '../../src/engine/client/seal';

const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false});
class MarkdownView {}
Object.assign(jiti(stub),{MarkdownView,FileSystemAdapter:class {},parseLinktext:(src:string)=>({path:src.split('#')[0]})});
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');
const {hasOpenNote,openNotePaths,noteEditors}=jiti('../../src/adapter/editor.ts') as typeof import('../../src/adapter/editor');
const {EditorView}=jiti('@codemirror/view') as typeof import('@codemirror/view');

function fixture(){
    const leaves:object[]=[],doc={querySelectorAll:()=>[]},events=new Map<string,()=>void>();
    let passes=0,focused=new Set<string>();
    const watched:object[]=[];
    const workspace={rootSplit:{doc},activeEditor:{file:{path:'active.md'}},
        on:(event:string,callback:()=>void)=>events.set(event,callback),
        iterateAllLeaves:(visit:(leaf:object)=>void)=>{passes++;leaves.forEach(visit)}};
    const app={workspace,vault:{on(){},configDir:'.obsidian'}} as unknown as App;
    const session:InstanceType<typeof VaultSession>=Object.assign(Object.create(VaultSession.prototype),{
        app,paths:new Map(),byItem:new Map(),byDisk:new Map(),load(){},registerEvent(){},
        inventory:{refresh:async()=>{},files:()=>[]},watch:(view:object)=>watched.push(view),
        read:async()=>'',client:{itemIds:async()=>['a'],openKnown:async()=>{},focusItems:async(ids:Set<string>)=>{focused=ids}},
    });
    const attach=(item:string,path:string|null)=>{
        const base={item,path,rev:1,kind:'note',deleted:path===null,content:''} as Opened;
        return session['attach'](base,{base,pins:[],writer:'device'});
    };
    return {app,doc,leaves,session,events,watched,workspace,attach,passes:()=>passes,focused:()=>focused};
}

test('startup, focus and reopen avoid walking closed paths and preserve split and framed editors',async t=>{
    const h=fixture(),{session,app}=h;
    for(let i=0;i<1000;i++)await h.attach('n'+i,i+'.md');
    await h.attach('active','active.md');
    const paths=session['paths'];
    paths.set('image.png',{...paths.get('0.md')!,kind:'attachment',item:'image',path:'image.png'});
    session['byItem'].set('image','image.png');
    const scan=()=>assert.fail('unexpected full vault scan');
    Object.assign(paths,{values:scan,entries:scan,[Symbol.iterator]:scan,keys:function*(){scan()}});
    const source={state:{doc:'source'}},second={state:{doc:'second'}};
    const frame={state:{doc:'frame',field:()=>({app,file:{path:'1.md'}}),facet:()=>true},dom:{getClientRects:()=>[{}]}};
    const inner={querySelectorAll:(s:string)=>s==='.cm-editor'?[frame]:[]};
    const popup={querySelectorAll:(s:string)=>s==='iframe,frame'?[{contentDocument:inner}]:[]};
    t.mock.method(EditorView,'findFromDOM',(el:object)=>el);
    for(const cm of [source,second])h.leaves.push({
        isDeferred:true,view:Object.assign(new MarkdownView(),{file:{path:'0.md'},containerEl:{ownerDocument:h.doc,querySelectorAll:()=>[]},editor:{cm},getMode:()=>'source'}),
        getViewState:()=>({type:'markdown',state:{file:'0.md'}})});
    h.leaves.push({isDeferred:true,view:{containerEl:{ownerDocument:popup,querySelectorAll:()=>[]}},
        getViewState:()=>({type:'markdown',state:{file:'1.md'}})});
    await session.start(false);
    assert.equal(h.passes(),3); // editor discovery, focus, deferred embeds
    assert.deepEqual(h.watched,[source,second,frame]);
    assert.deepEqual([...noteEditors(app,'0.md')],[source,second]);
    assert.equal(hasOpenNote(app,'1.md'),true);
    assert.equal(session['sample']({...paths.get('0.md')!,view:second as unknown as import('@codemirror/view').EditorView}).value,'second');
    for(const event of ['layout-change','file-open','active-leaf-change']){
        h.workspace.activeEditor.file.path='image.png';
        h.events.get(event)!();
        assert.deepEqual(h.focused(),new Set(['n0','n1']));
        for(let i=2;i<16;i++){
            h.workspace.activeEditor.file.path=i+'.md';
            h.events.get(event)!();
            assert.deepEqual(h.focused(),new Set(['n0','n1','n'+i]));
        }
    }
    await h.attach('n0','moved.md');
    h.events.get('layout-change')!();
    assert.deepEqual(h.focused(),new Set(['n1','n15']));
    assert.equal(session.itemAt('0.md'),undefined);
    assert.equal(session.pathOf('n0'),'moved.md');
});

test('a deferred tab widens focus on unresolved embeds but guards only its own path',()=>{
    for(const deferred of [false,true])for(const resolved of [false,true]){
        const {app,doc,leaves}=fixture();
        const parent={getAttribute:()=>'sub/parent'};
        const child={parentElement:{closest:()=>parent},getAttribute:()=>'child#section'};
        Object.assign(app,{metadataCache:{getFirstLinkpathDest:(link:string,source:string)=>{
            if(link==='sub/parent')return {path:'sub/parent.md'};
            assert.equal(source,'sub/parent.md');
            return resolved?{path:'sub/child.md'}:null;
        }}});
        leaves.push({view:{file:{path:'host.md'},containerEl:{ownerDocument:doc,querySelectorAll:()=>[parent,child]}},
            getViewState:()=>({type:'markdown'})});
        if(deferred)leaves.push({isDeferred:true,view:{containerEl:{ownerDocument:doc,querySelectorAll:()=>[]}},
            getViewState:()=>({type:'markdown',state:{file:'sub/child.md'}})});
        const open=openNotePaths(app,['sub/child.md','closed.md']);
        for(const path of ['active.md','host.md','sub/child.md','closed.md']){
            const guarded=path==='active.md'||path==='host.md'||deferred&&path==='sub/child.md';
            assert.equal(hasOpenNote(app,path),guarded);
            assert.equal(open.has(path),guarded||deferred&&!resolved);
        }
    }
});

test('a delayed open cannot reclaim a replaced reservation or displace another item',async()=>{
    for(const next of ['a.md','b.md',null]){
        const {session,attach}=fixture();
        const first=attach('item','a.md');
        await attach('item',next);
        await assert.rejects(first,/Path changed/);
        if(next!=='a.md')await attach('other','a.md');
        await assert.rejects(attach('third','a.md'),/Occupied/);
        assert.equal(session.itemAt('a.md'),next==='a.md'?'item':'other');
        assert.equal(session.pathOf('item'),next??undefined);
        assert.equal(session['paths'].size,next==='b.md'?2:1);
    }
});

test('a stale reverse lookup cannot evict the actual path owner',async()=>{
    const {session,attach}=fixture();
    await attach('owner','owned.md');
    session['byItem'].set('stale','owned.md');
    await attach('stale','new.md');
    assert.equal(session.itemAt('owned.md'),'owner');
    assert.equal(session.pathOf('owner'),'owned.md');
    assert.equal(session.pathOf('stale'),'new.md');
});

test('an attachment read or deferred note bind cannot overwrite a newer binding',async()=>{
    for(const kind of ['attachment','note'])for(const samePath of [true,false]){
        const {session,app,attach}=fixture(),path=kind==='note'?'new.md':'new.bin';
        const file={path};
        Object.assign(app.vault,{getFileByPath:()=>file});
        const pending=session['attach']({item:'local',path,kind,rev:0} as Opened);
        const winner=samePath?'remote':'local',destination=samePath?path:'existing.md';
        await attach(winner,destination);
        if(kind==='note')assert.throws((await pending).bind!);
        else await assert.rejects(pending,/Path changed/);
        assert.equal(session.itemAt(destination),winner);
        assert.equal(session.pathOf(winner),destination);
        assert.equal(session['paths'].size,1);
    }
});

test('reopening clears every incarnation even after the latest path was detached',async()=>{
    for(const removed of [0,1,2,3,4,5,6,7]){
        const {session,attach}=fixture();
        await attach('other','other.md');
        const ports=['a','b','c'].map(inc=>({item:'item',inc,path:null as string|null,kind:'note',disk:'',generation:0,diskGeneration:0}));
        for(const port of ports){
            session['move'](port,port.inc+'.md');
            assert.deepEqual(session.displayedNotes(),['other.md',port.inc+'.md']);
        }
        ports.forEach((port,i)=>{if(removed & (1<<i))session['move'](port,null)});
        await attach('item','next.md');
        assert.deepEqual(session.displayedNotes(),['other.md','next.md']);
        for(const port of ports)assert.equal(port.path,null);
        assert.equal(session.pathOf('item'),'next.md');
    }
});

for(const reopen of [false,true])
test('saving B cannot change A’s durable state '+(reopen?'after a failed projection':'before reopening A'),async t=>{
    const {ClientDatabase}=jiti('../../src/engine/client/database.ts') as typeof import('../../src/engine/client/database');
    const {OpenBudget}=jiti('../../src/engine/client/seal.ts') as typeof import('../../src/engine/client/seal');
    type File={path:string;text:string;extension:string};
    const files=new Map<string,File>(),problems:string[]=[],db=new ClientDatabase(crypto.randomUUID());
    t.after(()=>db.close());
    let fail=false;
    const vault={configDir:'.obsidian',getFileByPath:(p:string)=>files.get(p),adapter:{
        exists:async(p:string)=>files.has(p),stat:async(p:string)=>files.has(p)?{type:'file',size:files.get(p)!.text.length}:null,
        readBinary:async(p:string)=>new TextEncoder().encode(files.get(p)!.text).buffer},
        create:async(path:string,text:string)=>{
            assert.ok(!files.has(path));const file={path,text,extension:'md',
                get stat(){return {ctime:1,mtime:1,size:new TextEncoder().encode(this.text).length}}};
            files.set(path,file);return file;
        },
        process:async(file:File,fn:(text:string)=>string)=>{
            const next=fn(file.text);
            if(fail)throw Error('temporary write failure');
            file.text=next;
        }};
    const app={workspace:{rootSplit:{doc:{querySelectorAll:()=>[]}},iterateAllLeaves(){},getLeavesOfType:()=>[]},vault} as unknown as App;
    const keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>new Uint8Array(32),state:{}} as unknown as VaultKeys;
    const session=new VaultSession(app,'',keys,db,{} as TypingStore,'device',new OpenBudget(100000),{
        problem:(_,e)=>problems.push(String(e)),status(){},notice:async()=>{},durability(){},deviceName:()=>'device'});
    const v=session.client,item='1'.repeat(32);
    for(const char of ['a','b']){
        const inc=char.repeat(32),path=char+char+'.md';
        const base={...v['initial'](item,inc,'note'),deleted:false,path,content:path,rev:1,op:inc};
        await vault.create(path,path);
        await db.update('item/'+JSON.stringify([v.codec.vault,item,inc]),()=>({put:{base,pins:[],writer:'0'.repeat(32)},result:undefined}));
    }
    await v.openKnown();
    for(const rev of reopen?[2,3]:[2]){
        fail=rev===3;
        const inc='a'.repeat(32),path='a2.md',op=String(rev-1).repeat(32);
        const head={...v['initial'](item,inc,'note'),deleted:false,path,content:path+rev,rev,op};
        const wire=await v.codec.put({head,inc,item,op,epoch:0,expect:rev-1,path,deleted:false,hold:false,keep:[],release:[],chunks:[]},()=>assert.fail());
        await v['receive']({t:'item',rev,seq:rev-1,at:0,...wire});
        await v.flush(item);await v.settled();
    }
    fail=false;
    assert.deepEqual(problems,reopen?['Error: File write unfinished']:[]);
    assert.deepEqual(session.displayedNotes(),['a2.md']);
    const before=(await (await v.item(item)).state()).disk;
    const file=files.get('bb.md')!;
    file.text='LOCAL B';
    await session['observe'](file as unknown as TFile,file.path,'modify');await v.settled();
    assert.equal((await (await v.item(item)).state()).disk,before);
    const b=session.itemAt(file.path);
    assert.ok(b && b!==item);
    assert.equal((await (await v.item(b)).state()).disk,file.text);
});

test('modify racing rename retries only the same moved file and preserves errors and exact text',async()=>{
    for(const outcome of ['moved','edited','inspect','stat','verify','permission','unchanged','occupied','replaced','during','changed','missing','failed']){
        const {session,app,attach,leaves,doc}=fixture();
        const before='Alpha.md',after='Renamed.md',file={path:before,stat:{mtime:1,size:3}};
        const saved='\uFEFFélan 🪶 e\u0301  \r\n',external='external edit\r\n';
        const reads:string[]=[],reports:unknown[]=[];
        await attach('a',before);
        if(outcome==='occupied')await attach('b',after);
        let indexed=file;
        const original=Object.assign(Error('read failed'),{code:outcome==='permission'?'EACCES':'ENOENT'});
        const failed=Object.assign(Error('new read failed'),{code:'EIO'});
        const local={captureDiskSave:()=>1,diskSaved:(text:string)=>reports.push(['saved',text]),
            outsideSave:(text:string)=>reports.push(['outside',text])};
        Object.assign(session.client,{item:async()=>local,pausedForDisk:()=>false,flush:async()=>{},
            serialize:async(_:string,run:()=>Promise<void>)=>run()});
        Object.assign(app.vault,{adapter:{stat:async(path:string)=>{
            if(path===before && outcome==='inspect'){file.path=after;return null}
            return {type:'file'};
        }},getFileByPath:(path:string)=>indexed.path===path?indexed:null});
        if(outcome==='edited')leaves.push({view:Object.assign(new MarkdownView(),{file,containerEl:{ownerDocument:doc},
            editor:{cm:{state:{doc:saved}}},getMode:()=>'source'})});
        Object.assign(session,{read:async(path:string)=>{
            reads.push(path);
            if(path===before){
                if(outcome!=='unchanged')file.path=after;
                if(outcome==='replaced')indexed={...file};
                if(outcome==='stat')return;
                if(outcome==='verify')throw Error('Unverified file');
                throw original;
            }
            if(outcome==='during')indexed={...file};
            if(outcome==='changed')file.stat.mtime++;
            if(outcome==='failed')throw failed;
            if(outcome==='missing')return;
            return outcome==='edited'?external:saved;
        }});
        const event=session['observe'](file as TFile,before,'modify');
        if(['moved','edited','inspect','stat','verify'].includes(outcome)){
            await event;
            assert.deepEqual(reports,[outcome==='edited'?['outside',external]:['saved',saved]]);
            assert.equal(session['sample'](session['paths'].get(before)!).value,saved);
        }else{
            await assert.rejects(event,error=>error===(outcome==='failed'?failed:original));
            assert.deepEqual(reports,[]);
        }
        assert.deepEqual(reads,outcome==='inspect'?[after]:['permission','unchanged','occupied','replaced'].includes(outcome)?[before]:[before,after]);
        assert.equal(session.pathOf('a'),before,'only the queued rename may move the binding');
    }
});
