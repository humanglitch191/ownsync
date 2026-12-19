import 'fake-indexeddb/auto';
import '../sim.ts';
import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import type {App} from 'obsidian';
import type {EditorState,Transaction,TransactionSpec} from '@codemirror/state';
import type {EditorView,ViewUpdate} from '@codemirror/view';
import type {Opened,Value} from '../../src/engine/client/seal';
import type {State} from '../../src/engine/item';
import type {VaultKeys} from '../../src/keys';

const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false,moduleCache:false});
Object.assign(jiti(stub),jiti('../adapter/obsidian-api.cjs'));
const api=jiti('../adapter/obsidian-api.cjs');
const {EditorState:States}=jiti('@codemirror/state') as typeof import('@codemirror/state');
const {ViewUpdate:Update}=jiti('@codemirror/view') as {
    ViewUpdate:{create(v:EditorView,state:EditorState,transactions:Transaction[]):ViewUpdate}
};
const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');
const {ClientDatabase}=jiti('../../src/engine/client/database.ts') as typeof import('../../src/engine/client/database');
const {TypingStore}=jiti('../../src/adapter/typingCopy.ts') as typeof import('../../src/adapter/typingCopy');
const {OpenBudget}=jiti('../../src/engine/client/seal.ts') as typeof import('../../src/engine/client/seal');

type Row=State<Opened,Value>;
const hexId=(n:number)=>n.toString(16).padStart(32,'0'),VAULT='0'.repeat(32),encode=(s:string)=>new TextEncoder().encode(s);
const keyOf=(item:string,inc=hexId(1))=>'item/'+JSON.stringify([VAULT,item,inc]);
function row(n:number,path:string,content:string,extra:Partial<Row>={},base:Partial<Opened>={}):Row{
    return {base:{vault:VAULT,item:hexId(n),incarnation:hexId(1),kind:'note',version:1,rev:1,epoch:0,op:hexId(n+1e6),
        path,deleted:false,last:{},content,...base},pins:[],writer:hexId(9),...extra} as Row;
}
/** Count committed transactions and the strict ones among them that wrote. */
function transactions(t:TestContext){
    const seen={all:0,writes:0},proto=IDBDatabase.prototype,original=proto.transaction;
    t.mock.method(proto,'transaction',function(this:IDBDatabase,...args:Parameters<typeof original>){
        const tx=original.apply(this,args),store=tx.objectStore.bind(tx);
        let wrote=false;
        seen.all++;
        tx.objectStore=name=>{
            const kv=store(name),put=kv.put.bind(kv);
            kv.put=(...a)=>{if(!wrote){wrote=true;seen.writes++}return put(...a)};
            return kv;
        };
        return tx;
    });
    return seen;
}
function host(files:Map<string,string>,{name=crypto.randomUUID() as string,budget=40_000_000,
    indexed=(path:string)=>encode(files.get(path)!).length,reading=(_path:string):Promise<void>|void=>{}}={}){
    const doc=Object.assign(new EventTarget(),{hidden:false,querySelectorAll:()=>[]});
    const tfiles=new Map([...files.keys()].map(path=>[path,{path,extension:'md',stat:{mtime:1,get size(){return indexed(path)}}}]));
    const leaves:object[]=[];
    const load={now:0,most:0,reads:0};
    const app={workspace:{on(){},rootSplit:{doc},getLeavesOfType:()=>leaves,iterateAllLeaves:(visit:(leaf:object)=>void)=>leaves.forEach(visit)},vault:{on(){},configDir:'.obsidian',
        getFileByPath:(path:string)=>files.has(path)?tfiles.get(path):null,adapter:{
            list:async()=>({files:[],folders:[]}),
            stat:async(path:string)=>files.has(path)?{type:'file',mtime:1,size:encode(files.get(path)!).length}:null,
            readBinary:async(path:string)=>{
                const bytes=encode(files.get(path)!);
                load.reads++;load.now+=bytes.length;load.most=Math.max(load.most,load.now);
                await new Promise(setImmediate);await reading(path);
                load.now-=bytes.length;
                return bytes.buffer;
            }
        }}} as unknown as App;
    const db=new ClientDatabase(name),typing=new TypingStore(crypto.randomUUID(),indexedDB,()=>{});
    const keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>new Uint8Array(32),state:{}} as unknown as VaultKeys;
    const problems:string[]=[],statuses:string[]=[];
    const session=new VaultSession(app,'',keys,db,typing,'desktop',new OpenBudget(budget),{
        problem:(item,error)=>problems.push(item+': '+(error instanceof Error?error.message:String(error))),
        itemStatus:(item,status)=>statuses.push(item+': '+status),
        status(){},notice:async()=>{},durability(){},deviceName:()=>'desktop'});
    Object.assign(session,{load(){},registerEvent(){},registerDomEvent(){}});
    /** Show a note in one source editor, as Obsidian does before the session starts. */
    const edit=(path:string,shown=files.get(path)!)=>{
        const file=tfiles.get(path)!;
        const cm={hasFocus:true,composing:false,state:States.create({doc:shown,extensions:api.editorInfoField.init(()=>({app,file}))}),
            dispatch(spec:TransactionSpec){
                const tr=cm.state.update(spec),update=Update.create(cm as unknown as EditorView,tr.state,[tr]);
                cm.state=tr.state;plugin.update(update);
            }};
        leaves.push({view:Object.assign(new api.MarkdownView(),{file,containerEl:{ownerDocument:doc},getMode:()=>'source',editor:{cm}}),
            getViewState:()=>({type:'markdown'})});
        const plugin=(session.extension as unknown as {create(v:EditorView):{update(u:ViewUpdate):void}}).create(cm as unknown as EditorView);
        return {type:(insert:string)=>cm.dispatch({changes:{from:cm.state.doc.length,insert},userEvent:'input.type'}),
            text:()=>cm.state.doc.toString(),watch:()=>session['documents'].get(cm as unknown as EditorView)?.watch};
    };
    return {session,edit,client:session.client,db,typing,problems,statuses,load,
        seed:async(rows:Iterable<[string,unknown]>)=>{for(const [key,value] of rows)await db.update(key,()=>({put:value,result:undefined}))},
        mapped:()=>[...session['paths']].map(([path,loc])=>[path,loc.item,loc.inc,loc.disk]),
        close:async()=>{await db.close();await typing.close()}};
}

test('mapping settled notes costs a fraction of a transaction each and stays in key order',async t=>{
    const N=320,files=new Map(Array.from({length:N},(_,n)=>[`N${n}.md`,'note '+n]));
    const h=host(files);t.after(h.close);
    await h.seed([...files].map(([path,text],n)=>[keyOf(hexId(n)),row(n,path,text)]));
    const seen=transactions(t);
    await h.client.openKnown();
    assert.deepEqual(h.mapped(),[...files].map(([path,text],n)=>[path,hexId(n),hexId(1),text]));
    assert.deepEqual(h.problems,[]);
    assert.ok(seen.writes<=N/8,`${seen.writes} strict commits for ${N} notes`);
    assert.ok(seen.all<=N/4,`${seen.all} transactions for ${N} notes`);
    // Every opening is durable and every session still owns its row.
    for(const n of [0,31,32,N-1]){
        const local=await h.client.item(hexId(n));
        await local.diskSaved('note '+n);
        assert.equal((await local.state()).base.content,'note '+n);
    }
});

test('startup decides emptiness from one key',async t=>{
    const h=host(new Map());t.after(h.close);
    assert.deepEqual(await h.client.itemIds(false,1),[]);
    await h.seed([1,2,3].map(n=>[keyOf(hexId(n)),row(n,n+'.md','x')]));
    assert.deepEqual(await h.client.itemIds(false,1),[hexId(1)]);
    assert.equal((await h.client.itemIds()).length,3);
});

test('a mixed vault opens to the same mapping, rows and reports as opening every note alone',async()=>{
    let seed=7;
    const random=(n:number)=>{seed=seed*48271%0x7fffffff;return seed%n};
    for(let round=0;round<25;round++){
        const rows=new Map<string,unknown>(),files=new Map<string,string>();
        for(let n=0;n<90;n++){
            const path=`N${random(8)?n:random(90)}.md`,text='text '+n+'\nline',kind=random(16);
            if(random(12))files.set(path,random(9)?text:random(2)?'outside '+n:text+' grown'.repeat(40));
            let value:unknown=row(n,path,text),key=keyOf(hexId(n));
            const next=row(n,path,'incoming '+n,{}, {rev:2,op:hexId(n+2e6)});
            if(kind===0)value={...row(n,path,text),dirty:true,mine:'typed '+n};
            else if(kind===1)value={...next,disk:text,mine:text,dirty:true,previousPath:path,intent:{base:next.base,target:'incoming '+n,
                sample:{value:text,generation:0,diskGeneration:0},installed:false}};
            else if(kind===2)value=row(n,path,text,{placement:{id:hexId(5),path:'moved '+n+'.md',deleted:false,shown:text,basis:hexId(n+1e6)}} as Partial<Row>);
            else if(kind===3)value=row(n,path,'',{}, {path:null,deleted:true,content:null});
            else if(kind===4)key=keyOf(hexId(n-1),hexId(2)),value=row(n-1,path,text,{}, {incarnation:hexId(2)});
            else if(kind===5)value=row(n,'../'+n+'.md',text);
            else if(kind===6)value={...row(n,path,text),pins:[row(n,path,'kept '+n).base]};
            if(n>0||kind!==4)rows.set(key,value);
        }
        const run=async(alone:boolean)=>{
            const h=host(new Map(files));
            if(alone)h.client['adapter'].settledFile=()=>false;
            await h.seed(rows);
            await h.client.openKnown();
            await h.client.settled();
            const stored=await Promise.all([...rows.keys()].map(key=>h.db.update<Row&{session?:string},unknown>(key,s=>({result:s}))));
            const result={mapped:h.mapped(),problems:h.problems.sort(),statuses:h.statuses.sort(),
                // Session and generated operation identities differ between any two runs.
                stored:JSON.parse(JSON.stringify(stored,(k,v:unknown)=>k==='session'||k==='op'||k==='id'?undefined:v)) as unknown};
            await h.close();
            return result;
        };
        const [together,alone]=[await run(false),await run(true)];
        assert.deepEqual({...together,mapped:together.mapped.sort()},{...alone,mapped:alone.mapped.sort()},'round '+round);
    }
});

test('malformed and misfiled rows are reported alone and never stop their neighbours',async t=>{
    const files=new Map(Array.from({length:12},(_,n)=>[`N${n}.md`,'note '+n]));
    const h=host(files);t.after(h.close);
    const rows=new Map<string,unknown>([...files].map(([path,text],n)=>[keyOf(hexId(n)),row(n,path,text)]));
    rows.set(keyOf(hexId(2)),{base:null});
    rows.set(keyOf(hexId(4)),'garbage');
    const {pins:_,...noPins}=row(6,'N6.md','note 6');
    rows.set(keyOf(hexId(6)),noPins);
    // A row naming another item must not be opened on that item's fast path.
    rows.set(keyOf(hexId(8)),row(9,'N8.md','note 8'));
    await h.seed(rows);
    await h.client.openKnown();
    assert.deepEqual(h.problems.map(p=>p.split(':')[0]).filter(i=>i===hexId(2)||i===hexId(4)),[hexId(2),hexId(4)]);
    for(const n of [0,1,3,5,7,10,11])assert.equal(h.session.itemAt(`N${n}.md`),hexId(n));
});

test('two rows claiming one path: the first key owns it and the second is reported',async t=>{
    const h=host(new Map([['Same.md','text'],['Other.md','other']]));t.after(h.close);
    await h.seed([[keyOf(hexId(1)),row(1,'Same.md','text')],[keyOf(hexId(2)),row(2,'Same.md','text')],[keyOf(hexId(3)),row(3,'Other.md','other')]]);
    await h.client.openKnown();
    assert.equal(h.session.itemAt('Same.md'),hexId(1));
    assert.equal(h.session.itemAt('Other.md'),hexId(3));
    assert.deepEqual(h.problems,[hexId(2)+': Occupied path: Same.md']);
});

test('a file that grew past the shared budget is read again under its original reservation',async t=>{
    const files=new Map(Array.from({length:6},(_,n)=>[`N${n}.md`,'note '+n]));
    const h=host(files,{budget:4000,indexed:()=>6});t.after(h.close);
    await h.seed([...files].map(([path,text],n)=>[keyOf(hexId(n)),row(n,path,text)]));
    // The index still reports the old size. Two of these cannot be read at once, but each fits alone.
    const grown='grown '.repeat(150);
    files.set('N2.md',grown);files.set('N4.md',grown);
    const attached=t.mock.method(h.session as unknown as {attach(h:Opened):Promise<unknown>},'attach');
    await h.client.openKnown();
    assert.deepEqual(h.problems,[]);
    assert.equal(attached.mock.callCount(),6,'no note attaches twice');
    for(let n=0;n<6;n++)assert.equal(h.session.itemAt(`N${n}.md`),hexId(n));
    assert.equal((await (await h.client.item(hexId(4))).state()).mine,grown,'the outside edit is kept');
    assert.ok(h.load.most*3<=4000);
});

test('text held by notes opening together stays bounded',async t=>{
    const text='x'.repeat(300_000),files=new Map(Array.from({length:12},(_,n)=>[`N${n}.md`,text]));
    const h=host(files);t.after(h.close);
    await h.seed([...files].map(([path],n)=>[keyOf(hexId(n)),row(n,path,text)]));
    await h.client.openKnown();
    assert.equal(h.mapped().length,12);
    assert.ok(h.load.most<=1<<20,`${h.load.most} bytes read at once`);
});

test('an unfinished file read leaves the notes beside it open for saves',{timeout:5000},async t=>{
    const files=new Map([['A.md','a'],['B.md','b'],['C.md','c']]);
    let release!:()=>void,entered!:()=>void;
    const gate=new Promise<void>(r=>release=r),inside=new Promise<void>(r=>entered=r);
    const h=host(files,{reading:path=>{if(path==='B.md'){entered();return gate}}});t.after(h.close);
    await h.seed([...files].map(([path,text],n)=>[keyOf(hexId(n)),row(n,path,text)]));
    const opening=h.client.openKnown();
    await inside;
    const a=await h.client.item(hexId(0));
    await a.outsideSave('a edited');
    assert.equal((await a.state()).mine,'a edited');
    assert.equal((await h.db.keys('item/')).length,3);
    release();
    await opening;
    assert.equal((await a.state()).mine,'a edited','finishing startup keeps the save');
    assert.equal(h.mapped().length,3);
});

test('one failed shared commit gives every row its own answer, attached once',async t=>{
    const files=new Map(Array.from({length:8},(_,n)=>[`N${n}.md`,'note '+n]));
    const h=host(files);t.after(h.close);
    await h.seed([...files].map(([path,text],n)=>[keyOf(hexId(n)),row(n,path,text)]));
    let aborted=0;
    const proto=IDBObjectStore.prototype,put=proto.put;
    // Item 5 can never be written, as if its row alone hit a storage error.
    t.mock.method(proto,'put',function(this:IDBObjectStore,value:unknown,key?:IDBValidKey){
        const request=put.call(this,value,key);
        if(key===keyOf(hexId(5))){aborted++;this.transaction.abort()}
        return request;
    });
    const attached=t.mock.method(h.session as unknown as {attach(h:Opened):Promise<unknown>},'attach');
    await h.client.openKnown();
    assert.ok(aborted>=1);
    assert.equal(attached.mock.callCount(),8);
    assert.equal(h.problems.length,1);
    assert.ok(h.problems[0]!.startsWith(hexId(5)));
    for(const n of [0,1,2,3,4,6,7])assert.equal((await (await h.client.item(hexId(n))).state()).base.content,'note '+n);
});

test('an interrupted startup replays from its last complete commit',async t=>{
    const name=crypto.randomUUID(),files=new Map(Array.from({length:80},(_,n)=>[`N${n}.md`,'note '+n]));
    let stall!:()=>void;
    const stalled=new Promise<void>(r=>stall=r);
    const first=host(files,{name,reading:path=>{if(path==='N50.md'){stall();return new Promise<void>(()=>{})}}});
    await first.seed([...files].map(([path,text],n)=>[keyOf(hexId(n)),row(n,path,text,n===40?{dirty:true,mine:'unsent'}:{})]));
    void first.client.openKnown();
    await stalled;
    await first.close();
    const second=host(files,{name});t.after(second.close);
    await second.client.openKnown();
    assert.deepEqual(second.problems,[]);
    for(let n=0;n<80;n++)if(n!==40)assert.equal(second.session.itemAt(`N${n}.md`),hexId(n));
    const pending=await (await second.client.item(hexId(40))).state();
    assert.equal(pending.mine,'unsent');assert.equal(pending.dirty,true);
});

/** Five settled notes whose paths are reserved while other work owns the memory budget. */
async function reserved(t:TestContext,open:string,shown?:string,reading?:(path:string)=>void){
    const files=new Map(Array.from({length:5},(_,n)=>[`N${n}.md`,'note '+n]));
    const h=host(files,{reading});t.after(h.close);
    await h.seed([...files].map(([path,text],n)=>[keyOf(hexId(n)),row(n,path,text)]));
    const editor=h.edit(open,shown);
    let release!:()=>void;
    const held=new Promise<void>(r=>release=r);
    void h.session['budget'].delivery(()=>held);
    const started=h.session.start(false);
    for(let n=0;h.mapped().length<5;n++){assert.ok(n<5000,'startup never reserved every path');await new Promise(setImmediate)}
    assert.deepEqual(h.mapped().map(([,,,disk])=>disk),Array(5).fill(undefined));
    return {...h,files,editor,finish:async()=>{release();await started;await h.client.settled();await h.session.drainWrites()}};
}
for(const open of ['N0.md','N4.md'])test('a key typed before startup reads '+open+' is verified against the text it reads',async t=>{
    const h=await reserved(t,open),original=h.files.get(open)!;
    h.editor.type('!');
    assert.equal(h.editor.watch(),undefined,'nothing to judge the document by yet');
    await h.finish();
    assert.equal(h.editor.watch()?.verified,true);
    assert.equal(h.editor.watch()?.location.path,open);
    h.editor.type('?');
    await h.session.drainWrites();
    const local=await h.client.item(h.session.itemAt(open)!);
    await h.client.flush(h.session.itemAt(open)!);
    assert.equal(h.editor.text(),original+'!?');
    assert.equal((await local.state()).mine,original+'!?');
    // Both keys stay available to Restore if the editor is lost.
    const saved=await h.session.savedTypingCopies();
    assert.ok(JSON.stringify(saved).includes(original+'!?'));
    assert.deepEqual(h.problems,[]);
});
test('an editor that never matched the file stays unverified however it is bound',async t=>{
    const h=await reserved(t,'N4.md','draft or stale text');
    h.editor.type('!');
    await h.finish();
    assert.equal(h.editor.watch()?.verified,false);
    h.editor.type('?');
    assert.equal(h.editor.watch()?.verified,false);
    assert.equal(h.editor.text(),'draft or stale text!?');
});
test('text matching the disk only after typing does not verify the document',async t=>{
    const h=await reserved(t,'N4.md','note ');
    h.editor.type('4');
    await h.finish();
    assert.equal(h.editor.text(),'note 4');
    assert.equal(h.editor.watch()?.verified,false);
});
test('a note whose file cannot be read is still watched once startup ends',async t=>{
    const h=await reserved(t,'N4.md',undefined,path=>{if(path==='N4.md')throw Error('unreadable')});
    h.editor.type('!');
    await h.finish();
    assert.equal(h.editor.watch()?.verified,false);
    assert.equal(h.editor.text(),'note 4!');
    // Binding the editor looks the item up again, which may report the same file once more.
    assert.equal(h.problems[0],hexId(4)+': unreadable');
    assert.ok(h.problems.every(p=>p.endsWith(': unreadable')),String(h.problems));
});

// Online startup: the connection reports synced while startup is still opening rows.
type Host=ReturnType<typeof host>;
function online(h:Host){
    const sent:[string,unknown][]=[],v=h.client,seal=v.codec.put.bind(v.codec);
    v.codec.put=(put,upload)=>{
        if(put.head.op!=='f'.repeat(32))sent.push([put.item,put.deleted?null:put.head.content]);
        return seal(put,upload);
    };
    const puts:string[]=[],passes:Promise<void>[]=[],pass=v.syncPass.bind(v);
    v.syncPass=()=>{const run=pass();passes.push(run);return run};
    v.connection.send=frame=>{if(frame.t==='put')puts.push(frame.item);return true};
    return {sent,puts,
        // Resolves once the pass has queued its work, which settled() then waits for.
        sync:(status:'synced'|'daily limit'='synced')=>{v['changeStatus']('connecting');v['changeStatus'](status);return passes[passes.length-1]!},
        frame:async(n:number,path:string,content:string)=>{
            const base=row(n,path,content,{}, {rev:2,op:hexId(n+3e6)}).base;
            return {t:'item' as const,rev:2,seq:n+1,at:0,...await seal({head:base,inc:base.incarnation,item:base.item,op:base.op,epoch:0,
                expect:1,path,deleted:false,hold:false,keep:[],release:[],chunks:[]},()=>assert.fail('inline text'))};
        }};
}
/** Stop startup inside one note's attach, before it can touch the shared budget. */
function stallAt(t:TestContext,h:Host,path:string){
    let release!:()=>void,entered!:()=>void;
    const gate=new Promise<void>(r=>release=r),inside=new Promise<void>(r=>entered=r);
    const session=h.session as unknown as {attach(b:Opened,...rest:unknown[]):Promise<unknown>},attach=session.attach.bind(session);
    t.mock.method(session,'attach',async(b:Opened,...rest:unknown[])=>{
        if(b.path===path){entered();await gate}
        return attach(b,...rest);
    });
    return {release,inside};
}
async function until(done:()=>boolean,what:string){
    for(let n=0;!done();n++){assert.ok(n<20000,'never happened: '+what);await new Promise(setImmediate)}
}
const vault=(N:number)=>new Map(Array.from({length:N},(_,n)=>[`N${n}.md`,'note '+n]));
const settledRowsOf=(files:Map<string,string>)=>new Map<string,unknown>([...files].map(([path,text],n)=>[keyOf(hexId(n)),row(n,path,text)]));

for(const when of ['during','after'] as const)test('going online '+when+' mapping examines idle notes in groups and sends nothing',async t=>{
    const N=640,files=vault(N),h=host(files);t.after(h.close);
    await h.seed(settledRowsOf(files));
    const net=online(h),seen=transactions(t);
    if(when==='during'){
        const opening=h.client.openKnown();
        await net.sync();
        await opening;
    }else{await h.client.openKnown();await net.sync()}
    await h.client.settled();
    assert.equal(h.mapped().length,N);
    assert.equal(h.client['settledOnce'],true);
    assert.deepEqual(net.puts,[]);
    assert.deepEqual(h.problems,[]);
    assert.equal(h.client['touchedItems'].size,0);
    assert.ok(seen.writes<=N/8,`${seen.writes} strict commits for ${N} idle notes`);
    assert.ok(seen.all<=N/2,`${seen.all} transactions for ${N} idle notes`);
});

test('unsent edits, queued deliveries and uncovered outside edits never wait for mapping to finish',{timeout:10000},async t=>{
    const N=400,files=vault(N),h=host(files);t.after(h.close);
    const rows=settledRowsOf(files),net=online(h);
    // The file was changed while closed, in the first group. The last rows hold work from an earlier session.
    files.set('N3.md','outside 3');
    files.set('N399.md','unsent 399');
    rows.set(keyOf(hexId(399)),{...row(399,'N399.md','note 399'),dirty:true,mine:'unsent 399',disk:'unsent 399'});
    await h.seed(rows);
    await h.client['receive'](await net.frame(398,'N398.md','incoming 398'));
    const stall=stallAt(t,h,'N200.md');
    const opening=h.client.openKnown();
    await stall.inside;
    net.sync();
    await until(()=>net.puts.length===2&&files.size===N,'both edits sent while startup is stalled');
    await until(()=>h.client['current'].has(hexId(398)),'the queued delivery opened');
    assert.deepEqual(net.sent.sort(),[[hexId(3),'outside 3'],[hexId(399),'unsent 399']]);
    assert.equal(h.client['mapping']!.running,true);
    assert.ok(!h.client['current'].has(hexId(300)),'startup has not opened the rest');
    stall.release();
    await opening;await h.client.settled();
    assert.equal(net.puts.length,2,'each edit is sent once');
    assert.equal(h.mapped().length,N);
});

test('a sync pass during or after mapping leaves the same rows and uploads as passing over every note',async()=>{
    let seed=11;
    const random=(n:number)=>{seed=seed*48271%0x7fffffff;return seed%n};
    for(let round=0;round<20;round++){
        const rows=new Map<string,unknown>(),files=new Map<string,string>();
        for(let n=0;n<90;n++){
            const path=`N${n}.md`,text='text '+n,kind=random(14),settled=row(n,path,text);
            if(random(14))files.set(path,random(9)?text:'outside '+n);
            let value:unknown=settled;
            if(kind===0)files.set(path,'typed '+n),value={...settled,dirty:true,mine:'typed '+n,disk:'typed '+n};
            else if(kind===1){
                const op=hexId(n+4e6),head={...settled.base,op,rev:2,content:'frozen '+n};
                files.set(path,'frozen '+n);
                value={...settled,mine:'frozen '+n,disk:'frozen '+n,attempts:[{sending:true,mine:'frozen '+n,put:{op,item:hexId(n),inc:hexId(1),
                    epoch:0,expect:1,path,deleted:false,hold:false,keep:[],release:[],chunks:[],head}}]};
            }else if(kind===2)value=row(n,path,'',{}, {path:null,deleted:true,content:null});
            else if(kind===3)value={...settled,pins:[row(n,path,'kept '+n).base]};
            else if(kind===4)rows.set(keyOf(hexId(n),hexId(2)),row(n,`Second ${n}.md`,text,{}, {incarnation:hexId(2)}));
            rows.set(keyOf(hexId(n)),value);
        }
        const run=async(mode:'every note'|'after'|'during')=>{
            const h=host(new Map(files)),net=online(h);
            await h.seed(rows);
            const opening=h.client.openKnown();
            if(mode!=='during')await opening;
            if(mode==='every note')h.client['mapping']=undefined;
            await net.sync();
            await opening;await h.client.settled();
            const stored=await Promise.all([...rows.keys()].map(key=>h.db.update<Row,unknown>(key,s=>({result:s}))));
            const result={sent:net.sent.map(x=>JSON.stringify(x)).sort(),problems:h.problems.sort(),mapped:h.mapped().sort(),
                marks:[...h.client['touchedItems']].sort(),
                stored:JSON.parse(JSON.stringify(stored,(k,v:unknown)=>['session','op','id','generation','last'].includes(k)?undefined:v)) as unknown};
            await h.close();
            return result;
        };
        const full=await run('every note');
        assert.ok(full.sent.length>0);
        assert.deepEqual(await run('after'),full,'after, round '+round);
        const during=await run('during');
        assert.deepEqual([during.sent,during.problems,during.mapped,during.marks],[full.sent,full.problems,full.mapped,full.marks],'during, round '+round);
    }
});

test('work at the daily limit stays marked and goes out when the limit lifts',async t=>{
    const files=vault(100),rows=settledRowsOf(files),h=host(files);t.after(h.close);
    files.set('N70.md','unsent');
    rows.set(keyOf(hexId(70)),{...row(70,'N70.md','note 70'),dirty:true,mine:'unsent',disk:'unsent'});
    await h.seed(rows);
    const net=online(h),opening=h.client.openKnown();
    await net.sync('daily limit');
    await opening;await h.client.settled();
    assert.deepEqual(net.puts,[]);
    assert.deepEqual([...h.client['touchedItems']],[hexId(70)]);
    await net.sync();
    await h.client.settled();
    assert.deepEqual(net.sent,[[hexId(70),'unsent']]);
});

test('a connection lost during the first pass loses no work and repeats on the next one',{timeout:10000},async t=>{
    const files=vault(200),rows=settledRowsOf(files),h=host(files);t.after(h.close);
    files.set('N150.md','outside');
    await h.seed(rows);
    const net=online(h),stall=stallAt(t,h,'N100.md'),opening=h.client.openKnown();
    await stall.inside;
    net.sync();
    await new Promise(setImmediate);
    h.client['changeStatus']('offline');
    stall.release();
    await opening;await h.client.settled();
    assert.deepEqual(net.puts,[]);
    await net.sync();
    await h.client.settled();
    assert.deepEqual(net.sent,[[hexId(150),'outside']]);
});

test('an outside edit examined at the daily limit goes out when the limit lifts',async t=>{
    const files=vault(60),h=host(files);t.after(h.close);
    await h.seed(settledRowsOf(files));
    files.set('N30.md','outside');
    const net=online(h),opening=h.client.openKnown();
    await net.sync('daily limit');
    await opening;await h.client.settled();
    assert.deepEqual(net.puts,[]);
    await net.sync();
    await h.client.settled();
    assert.deepEqual(net.sent,[[hexId(30),'outside']]);
});

test('a note startup could not open is tried again by the pass',async t=>{
    const files=vault(40);
    let failures=0;
    const h=host(files,{reading:path=>{if(path==='N20.md'&&failures<2){failures++;throw Error('busy file')}}});t.after(h.close);
    await h.seed(settledRowsOf(files));
    await h.client.openKnown();
    assert.deepEqual(h.problems,[hexId(20)+': busy file']);
    const net=online(h);await net.sync();
    await h.client.settled();
    assert.equal(h.problems.length,1);
    assert.equal((await (await h.client.item(hexId(20))).state()).base.content,'note 20');
    assert.equal(h.client['unopenedItems'].size,0);
});

test('only a quiet note with matching text on screen is left out of the pass',async t=>{
    const files=vault(1),h=host(files);t.after(h.close);
    await h.seed(settledRowsOf(files));
    await h.client.openKnown();
    const v=h.client,item=hexId(0),key=keyOf(item),local=await v.item(item),stored=await local.state();
    const idle=(value:unknown=stored)=>v['provenIdle'](key,value as never,local);
    assert.equal(idle(),true);
    assert.equal(v['provenIdle'](key,stored as never,undefined),false);
    for(const change of [{dirty:true},{mine:'x'},{disk:'x'},{placement:{}},{intent:{}},{attempts:[{}]},{notices:[{}]},{pins:[{}]},{base:{...stored.base,item:hexId(5)}}])
        assert.equal(idle({...stored,...change}),false,JSON.stringify(change));
    for(const name of ['touchedItems','unopenedItems','focused','failed','blocked','noRoom'] as const){
        v[name].add(item);assert.equal(idle(),false,name);v[name].delete(item);
    }
    v.dirty(item);assert.equal(idle(),false,'typing is waiting');v['clocks'].delete(item);
    const held=v.serialize(item,async()=>{});assert.equal(idle(),false,'other work holds the chain');await held;await v.settled();
    const loc=h.session['paths'].get('N0.md')!;
    loc.disk='something else';assert.equal(idle(),false,'the screen differs');loc.disk='note 0';
    assert.equal(idle(),true);
});
