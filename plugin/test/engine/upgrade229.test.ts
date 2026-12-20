import 'fake-indexeddb/auto';
import '../sim.ts';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import type {App} from 'obsidian';
import type {EditorView,ViewUpdate} from '@codemirror/view';
import type {Transaction} from '@codemirror/state';
import {ClientDatabase} from '../../src/engine/client/database.ts';
import {OpenBudget,type Opened,type Value} from '../../src/engine/client/seal.ts';
import type {UpgradeProgress} from '../../src/engine/client/upgrade.ts';
import {VaultClient,type VaultAdapter} from '../../src/engine/client/vault.ts';
import type {State} from '../../src/engine/item.ts';
import type {VaultKeys} from '../../src/keys.ts';

type Row=State<Opened,Value>;
const id=(n:number)=>n.toString(16).padStart(32,'0');
const key=(n:number)=>'item/'+JSON.stringify([id(0),id(n),id(1)]);
function note(n:number,extra:Partial<Row>={}):Row{
    return {base:{version:1,vault:id(0),item:id(n),incarnation:id(1),kind:'note',rev:1,epoch:0,
        op:id(10000+n),path:n+'.md',deleted:false,last:{},content:'text'},writer:id(42),pins:[],...extra};
}
async function seed(version:1|2,rows:Row[]){
    const name=crypto.randomUUID(),req=indexedDB.open(name,version);
    req.onupgradeneeded=()=>{
        const kv=req.result.createObjectStore('kv');
        if(version===2){
            for(const field of ['base.path','previousPath','placement.path','intent.base.path'])
                kv.createIndex(field,['base.vault',field]);
            kv.createIndex('pendingVault','pendingVault');
        }
        rows.forEach((row,n)=>kv.put(row,key(n)));
    };
    const raw=await new Promise<IDBDatabase>((resolve,reject)=>{
        req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
    });
    return {name,raw};
}
function host(name:string,read:(path:string)=>string|undefined=()=>'text',extra:Partial<VaultAdapter>={}){
    const progress:UpgradeProgress[]=[],reads:string[]=[],errors:unknown[]=[];
    const db=new ClientDatabase(name,indexedDB,state=>progress.push(state));
    const keys={vaultId:new Uint8Array(16),epoch:0,state:{}} as VaultKeys;
    const client=new VaultClient('',keys,db,{
        status(){},problem(_,error){errors.push(error)},
        async attach(h){
            const path=h.path!;
            reads.push(path);
            const disk=read(path);
            return {path,disk,adapter:{sample:()=>({value:disk??'',generation:0,diskGeneration:0}),
                prepare(){},alternatePath:()=>assert.fail(),install:()=>assert.fail()},merge:()=>assert.fail()};
        },...extra
    },'test',new OpenBudget(100000));
    return {db,client,progress,reads,errors,last:()=>progress[progress.length-1]};
}

for(const version of [1,2] as const)test('v'+version+' blocked open resumes, checks offline and retires only after mapping',async()=>{
    const rows=Array.from({length:140},(_,n)=>note(n));
    rows[139]=note(139,{dirty:true,mine:'unsent',disk:'unsent'});
    const {name,raw}=await seed(version,rows);
    const phases:string[]=[];
    const db=new ClientDatabase(name,indexedDB,state=>{
        phases.push(state.phase);
        if(state.phase==='blocked')raw.close();
        throw Error('broken display');
    });
    await db.keys('item/',1);
    await db.close();
    assert.deepEqual(phases,['blocked','checking']);
    const h=host(name,path=>path==='139.md'?'unsent':'text');
    try{
        await h.client.openKnown('139.md',()=>assert.deepEqual(h.reads,['139.md']));
        assert.equal(h.reads.length,140);
        assert.deepEqual(h.errors,[]);
        assert.deepEqual(h.progress.map(p=>p.checked),[0,128,140,140]);
        assert.deepEqual(h.last(),{phase:'verified',checked:140,pending:1,issues:0});
        assert.equal((await h.client.review(id(139))).state.mine,'unsent');
    }finally{await h.db.close()}
    const next=host(name);
    try{
        await next.client.openKnown();
        assert.deepEqual(next.progress,[]);
    }finally{await next.db.close()}
});

test('fresh database and ordinary reopen never report an upgrade',async()=>{
    const name=crypto.randomUUID();
    for(let i=0;i<2;i++){
        const h=host(name);
        try{await h.client.openKnown();assert.deepEqual(h.progress,[])}finally{await h.db.close()}
    }
});

test('missing, changed, unreadable, duplicated and displaced files require review',async()=>{
    const rows=Array.from({length:6},(_,n)=>note(n));
    rows[4]!.base.path='3.md';
    const {name,raw}=await seed(1,rows);raw.close();
    const h=host(name,path=>{
        if(path==='0.md')return undefined;
        if(path==='1.md')return 'unexplained';
        if(path==='2.md')throw Error('unavailable');
        return 'text';
    },{ownsPath:path=>path!=='5.md'});
    try{
        await h.client.openKnown();
        assert.deepEqual(h.last(),{phase:'attention',checked:6,pending:0,issues:5});
        assert.equal(h.errors.length,1);
    }finally{await h.db.close()}
});

test('failed mapping and optional receipt writes leave the check due and data intact',async t=>{
    const {name,raw}=await seed(2,[note(0)]);raw.close();
    const h=host(name);
    await h.db.keys('item/',1);
    h.db.keys=async()=>{throw Error('mapping failed')};
    try{
        await assert.rejects(h.client.openKnown(),/mapping failed/);
        assert.equal(h.last()?.phase,'attention');
    }finally{await h.db.close()}
    const retry=host(name);
    const put=IDBObjectStore.prototype.put;
    const fault=t.mock.method(IDBObjectStore.prototype,'put',function(this:IDBObjectStore,...args:Parameters<typeof put>){
        const result=put.apply(this,args);
        if(this.name==='upgradeCheck')this.transaction.abort();
        return result;
    });
    try{
        await retry.client.openKnown();
        assert.equal(retry.last()?.phase,'attention');
        assert.equal((await retry.client.review(id(0))).state.base.content,'text');
    }finally{fault.mock.restore();await retry.db.close()}
    const last=host(name);
    try{
        await last.client.openKnown();
        assert.equal(last.last()?.phase,'verified');
    }finally{await last.db.close()}
});

test('an opening that loses a pending draft cannot verify even if its file was observed',async t=>{
    const {name,raw}=await seed(1,[note(0,{mine:'private',dirty:true})]);raw.close();
    const h=host(name);
    const put=IDBObjectStore.prototype.put;
    t.mock.method(IDBObjectStore.prototype,'put',function(this:IDBObjectStore,...args:Parameters<typeof put>){
        if(args[1]===key(0) && this.name==='kv')args[0]={...args[0],mine:'wrong'};
        return put.apply(this,args);
    });
    try{
        await h.client.openKnown();
        assert.deepEqual(h.last(),{phase:'attention',checked:1,pending:1,issues:1});
    }finally{await h.db.close()}
});

test('a pending row removed after its opening fails the completion check',async()=>{
    const {name,raw}=await seed(1,[note(0,{dirty:true,mine:'unsent',disk:'unsent'}),note(1)]);raw.close();
    const h=host(name,path=>path==='0.md'?'unsent':'text');
    const checkpoint=h.db.indexNextPage.bind(h.db);
    h.db.indexNextPage=async()=>{
        await checkpoint();
        await h.db.update(key(0),()=>({remove:true,result:null}));
    };
    try{
        await h.client.openKnown();
        assert.deepEqual(h.last(),{phase:'attention',checked:2,pending:1,issues:1});
    }finally{await h.db.close()}
});

test('failed projection checkpoint keeps verification due without blocking the file mapping',async()=>{
    const {name,raw}=await seed(1,[note(0)]);raw.close();
    const h=host(name);
    h.db.indexNextPage=async()=>{throw Error('checkpoint failed')};
    try{
        await h.client.openKnown();
        assert.deepEqual(h.reads,['0.md']);
        assert.deepEqual(h.last(),{phase:'attention',checked:1,pending:0,issues:1});
    }finally{await h.db.close()}
    const retry=host(name);
    try{
        await retry.client.openKnown();
        assert.deepEqual(retry.last(),{phase:'verified',checked:1,pending:0,issues:0});
    }finally{await retry.db.close()}
});

for(const change of ['replaced','frozen','typed after freeze','accepted','unrelated receipt'] as const)
test('completion requires the original draft or its upload, '+change,async()=>{
    const {name,raw}=await seed(2,[note(0,{dirty:true,mine:'unsent',disk:'unsent'})]);raw.close();
    const h=host(name,()=>'unsent');
    const checkpoint=h.db.indexNextPage.bind(h.db);
    h.db.indexNextPage=async()=>{
        await checkpoint();
        if(change!=='replaced'){
            const local=await h.client.item(id(0));
            await local.freeze();
            const put=await local.enqueue();
            assert.equal(put?.head.content,'unsent');
            if(change==='accepted' || change==='unrelated receipt')
                await local.receive({kind:'ok',op:put!.op,rev:put!.head.rev});
        }
        if(change==='replaced' || change==='typed after freeze' || change==='unrelated receipt')
            await h.db.update<Row,void>(key(0),row=>{
                if(change==='unrelated receipt')row!.base.content='different';
                else row!.mine='different';
                return {put:row,result:undefined};
            });
    };
    try{
        await h.client.openKnown();
        const lost=change==='replaced' || change==='unrelated receipt';
        assert.deepEqual(h.last(),{phase:lost?'attention':'verified',checked:1,pending:1,issues:lost?1:0});
    }finally{await h.db.close()}
});

test('draft evidence includes the last UTF-16 unit across block boundaries',async()=>{
    const prefix='x'.repeat(16384),mine=prefix+'\ud800';
    const {name,raw}=await seed(1,[note(0,{mine,dirty:true,disk:mine})]);raw.close();
    const h=host(name,()=>mine);
    const checkpoint=h.db.indexNextPage.bind(h.db);
    h.db.indexNextPage=async()=>{
        await checkpoint();
        await h.db.update<Row,void>(key(0),row=>({put:{...row!,mine:prefix+'\ud801'},result:undefined}));
    };
    try{
        await h.client.openKnown();
        assert.deepEqual(h.last(),{phase:'attention',checked:1,pending:1,issues:1});
    }finally{await h.db.close()}
});

for(const mode of ['blocked','unblocked','unattributed','remote then local','unattributed then local'] as const)
test('autosave during an upgrade, '+mode,async()=>{
    const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
    const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false,moduleCache:false});
    const api=jiti('../adapter/obsidian-api.cjs');
    Object.assign(jiti(stub),api);
    const {EditorState,Transaction:Change}=jiti('@codemirror/state') as typeof import('@codemirror/state');
    const {ViewUpdate:Update}=jiti('@codemirror/view') as {
        ViewUpdate:{create(v:EditorView,state:typeof cm.state,transactions:Transaction[]):ViewUpdate}
    };
    const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');
    const {TypingStore}=jiti('../../src/adapter/typingCopy.ts') as typeof import('../../src/adapter/typingCopy');
    const {name,raw}=await seed(1,[note(0)]);
    if(mode==='unblocked')raw.close();
    let signal!:()=>void;
    const started=new Promise<void>(resolve=>signal=resolve);
    const progress:UpgradeProgress[]=[];
    const db=new ClientDatabase(name,indexedDB,state=>{
        progress.push(state);
        if(state.phase===(mode==='unblocked'?'checking':'blocked'))signal();
    });
    const typing=new TypingStore(crypto.randomUUID(),indexedDB,()=>assert.fail());
    let disk='text';
    const file={path:'0.md',extension:'md',stat:{mtime:1,get size(){return disk.length}}};
    const doc=Object.assign(new EventTarget(),{hidden:false,querySelectorAll:()=>[]});
    const app={workspace:{on(){},activeEditor:{file},getActiveFile:()=>file,rootSplit:{doc},
        getLeavesOfType:()=>[leaf],iterateAllLeaves:(visit:(leaf:object)=>void)=>visit(leaf)},
        vault:{on(){},configDir:'.obsidian',getFileByPath:(p:string)=>p===file.path?file:null,
            adapter:{list:async()=>({files:[file.path],folders:[]}),
                stat:async()=>({type:'file',mtime:1,size:disk.length}),
                readBinary:async()=>new TextEncoder().encode(disk).buffer}}} as unknown as App;
    const cm={state:EditorState.create({doc:disk,extensions:api.editorInfoField.init(()=>({app,file}))})};
    const leaf={view:Object.assign(new api.MarkdownView(),{file,containerEl:{ownerDocument:doc},
        getMode:()=>'source',editor:{cm}}),getViewState:()=>({type:'markdown'})};
    const keys={vaultId:new Uint8Array(16),epoch:0,state:{},keyFor:()=>new Uint8Array(32)} as unknown as VaultKeys;
    const problems:unknown[]=[];
    const session=new VaultSession(app,'',keys,db,typing,'desktop',new OpenBudget(100000),{
        problem:(_,error)=>problems.push(error),status(){},notice:async()=>{},durability(){},deviceName:()=>'test'});
    Object.assign(session,{load(){},registerEvent(){},registerDomEvent(){}});
    const view=cm as unknown as EditorView;
    const plugin=(session.extension as unknown as {create(v:EditorView):{update(u:ViewUpdate):void}}).create(view);
    const checkpoint=db.indexNextPage.bind(db);
    db.indexNextPage=async()=>{
        await checkpoint();
        const local=await session.client.item(id(0));
        await local.freeze();
        const put=await local.enqueue();
        assert.equal(put?.head.content,'text12345678');
        await local.receive({kind:'ok',op:put!.op,rev:2});
    };
    try{
        const opening=session.start(false);
        await started;
        for(const insert of '12345678'){
            const unattributed=mode==='unattributed' || mode==='unattributed then local' && insert==='4';
            const remote=mode==='remote then local' && insert==='4';
            const tr=cm.state.update({changes:{from:cm.state.doc.length,insert},
                userEvent:unattributed?undefined:'input.type',annotations:remote?Change.remote.of(true):[]});
            cm.state=tr.state;
            plugin.update(Update.create(view,cm.state,[tr]));
        }
        disk=cm.state.doc.toString();
        raw.close();
        await opening;
        await session.drainWrites();
        const {state}=await session.client.review(id(0));
        assert.equal(state.base.rev,2);
        assert.equal(state.base.content,'text12345678');
        assert.deepEqual(problems,[]);
        assert.equal(db.checkingUpgrade,false);
        assert.deepEqual(progress[progress.length-1],mode==='blocked' || mode==='unblocked'
            ? {phase:'verified',checked:1,pending:1,issues:0}
            : {phase:'attention',checked:1,pending:0,issues:1});
    }finally{raw.close();session.client.disconnect();await db.close();await typing.close()}
});

test('editor evidence cannot excuse an unexplained disk change for a pending draft',async()=>{
    const {name,raw}=await seed(1,[note(0,{dirty:true,mine:'private'})]);raw.close();
    let consulted=false;
    const h=host(name,()=>'different',{startupEdit:()=>{consulted=true;return true}});
    try{
        await h.client.openKnown();
        assert.equal(consulted,false);
        assert.deepEqual(h.last(),{phase:'attention',checked:1,pending:1,issues:1});
        assert.equal((await h.client.review(id(0))).state.mine,'private');
    }finally{await h.db.close()}
});
