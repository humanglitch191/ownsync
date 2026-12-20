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
import {UpgradeCheck,type UpgradeProgress} from '../../src/engine/client/upgrade.ts';
import {VaultClient,type VaultAdapter} from '../../src/engine/client/vault.ts';
import type {State} from '../../src/engine/item.ts';
import type {VaultKeys} from '../../src/keys.ts';

type Row=State<Opened,Value>;
const pendingDetails=[{path:'0.md',reason:'Could not verify local changes. Compare this file with its saved versions.'}];
const changedDetails=[{path:'0.md',reason:'File changed on disk. Compare it with the synced version.'}];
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
        pathExists:async()=>false,
        async attach(h){
            const path=h.path;
            if(path!==null)reads.push(path);
            const disk=path===null?undefined:read(path);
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

// Shapes left by 0.2.17 after receive(ok) or pull, dispatch and finish.
function removed(n:number,local=false):Row {
    const {base,writer}=note(n), op=id(20000+n);
    return {writer,pins:[],previousPath:base.path,disk:'retained text',textBeforeDelete:'retained text',
        ...local && {deletedHere:true},
        base:{...base,op,rev:2,deleted:true,deletedFrom:1,path:null,content:null,last:local?{[writer]:op}:{}}};
}

const attachment={hash:'a'.repeat(64),size:10,chunks:['b'.repeat(64)],stage:crypto.randomUUID()};
function removedAttachment(n:number,local=false):Row {
    const row=removed(n,local);
    return {...row,base:{...row.base,kind:'attachment'},previousPath:n+'.png',
        disk:attachment,textBeforeDelete:structuredClone(attachment)};
}

// The peer deleted revision two before the local edit's acknowledgement
// arrived. The disk had changed and returned to those bytes under a new stage.
function restagedDeletion(){
    const row=removedAttachment(0);
    const prior={...attachment,size:530000,chunks:['b'.repeat(64),'c'.repeat(64)]};
    const disk={...structuredClone(prior),stage:crypto.randomUUID()};
    const base={...row.base,rev:3,deletedFrom:2,last:{[row.writer]:id(11),[id(67)]:row.base.op}};
    return {...row,base,disk,textBeforeDelete:prior};
}

for(const change of ['none','disk','textBeforeDelete','swap'] as const)
test('peer deletion of a restaged attachment rechecks both stages, change '+change,async()=>{
    const row=restagedDeletion();
    assert.notEqual(row.disk.stage,row.textBeforeDelete.stage);
    const {name,raw}=await seed(2,[row]);raw.close();
    const h=host(name);
    const checkpoint=h.db.indexNextPage.bind(h.db);
    h.db.indexNextPage=async()=>{
        await checkpoint();
        if(change==='none')return;
        await h.db.update<typeof row,void>(key(0),saved=>{
            if(change==='swap')
                [saved!.disk.stage,saved!.textBeforeDelete.stage]=[saved!.textBeforeDelete.stage,saved!.disk.stage];
            else saved![change].stage=crypto.randomUUID();
            return {put:saved,result:undefined};
        });
    };
    try{
        await h.client.openKnown();
        assert.deepEqual(h.errors,[]);
        if(change!=='none'){
            assert.deepEqual(h.last(),{phase:'attention',checked:1,pending:1,issues:1,
                details:[{path:'0.png',reason:'Could not verify deletion. Check for local changes or a restored file.'}]});
            return;
        }
        assert.deepEqual(h.last(),{phase:'verified',checked:1,pending:0,issues:0});
        const {state}=await h.client.review(id(0));
        assert.deepEqual(state.disk,row.disk);
        assert.deepEqual(state.textBeforeDelete,row.textBeforeDelete);
    }finally{await h.db.close()}
    const next=host(name);
    try{await next.client.openKnown();assert.deepEqual(next.progress,[])}finally{await next.db.close()}
});

for(const version of [1,2] as const)test('v'+version+' completed local and peer deletions verify without removing recovery evidence',async()=>{
    const rows:Row[]=[removed(0,true),removed(1),removedAttachment(2,true),removedAttachment(3),
        {...removed(4),deletedHere:true}];
    const {name,raw}=await seed(version,rows);raw.close();
    // Leave the existing v3 upgrade store without a receipt, as after 0.3.0 attention.
    const old=host(name);
    try{
        await old.db.keys('item/',1);
        await old.db.finishUpgrade(true);
        assert.equal(old.last()?.phase,'attention');
    }finally{await old.db.close()}
    const h=host(name);
    try{
        await h.client.openKnown();
        assert.deepEqual(h.errors,[]);
        assert.deepEqual(h.reads,[]);
        assert.deepEqual(h.progress,[{phase:'checking',checked:0,pending:0,issues:0},
            {phase:'checking',checked:5,pending:0,issues:0},{phase:'verified',checked:5,pending:0,issues:0}]);
        for(const [n,row] of rows.entries()){
            const {state}=await h.client.review(id(n));
            const {session,lastReport,...saved}=state as Row & {session:string;lastReport:number};
            assert.deepEqual(saved,row);
        }
    }finally{await h.db.close()}
    const next=host(name);
    try{await next.client.openKnown();assert.deepEqual(next.progress,[])}finally{await next.db.close()}
});

test('retained bytes require an unbound committed deletion with intact identity and no outstanding work',async()=>{
    const row=removed(0),base=row.base;
    const restaged=restagedDeletion();
    const cases:Partial<Row>[]=[
        {mine:'private draft'},{dirty:true},{disk:'different text'},{textBeforeDelete:undefined},
        {previousPath:undefined},{previousPath:'../unsafe'},{writer:'invalid'},
        {deletedHere:true,base:{...base,last:{[row.writer]:id(7)}}},
        {deletedHere:true,base:{...base,last:{[id(7)]:base.op,[id(8)]:base.op}}},
        {pins:[note(0).base]},{replacement:{id:id(5),release:[]}},
        {placement:{id:id(5),path:'move.md',deleted:false,shown:'private'}},
        {intent:{base,target:'',installed:true,sample:{value:'private',generation:0,diskGeneration:0}}},
        {attempts:[{mine:'private',sending:true,put:{op:base.op,item:base.item,inc:base.incarnation,
            epoch:0,path:null,deleted:true,expect:1,head:base,keep:[],hold:false,release:[],chunks:[]}}]},
        {notices:[{type:'clash',op:base.op,item:base.item,device:'device',path:'0.md',rev:2}]},
        ...(['disk','textBeforeDelete'] as const).flatMap(field=>[
            {stage:undefined},{stage:'bad'},{stage:'00000000-0000-1000-8000-000000000000'},
            {hash:'d'.repeat(64)},{size:530001},{chunks:[...restaged.disk.chunks].reverse()},
            {chunks:restaged.disk.chunks.slice(1)},{legacy:{u:'old'}},
        ].map(patch=>({...restaged,[field]:{...restaged[field],...patch}}))),
        {...removedAttachment(0),disk:{...attachment,chunks:['c'.repeat(64)]}},
        ...[{hash:'bad'},{size:-1},{stage:'bad'},{chunks:[]},{chunks:['bad']}].map(patch=>{
            const value={...attachment,...patch};
            return {...removedAttachment(0),disk:value,textBeforeDelete:value};
        }),
        ...[{item:id(2)},{vault:id(2)},{incarnation:id(2)},{rev:0},{rev:1.5},{deletedFrom:undefined},
            {deletedFrom:0},{deletedFrom:2},{epoch:-1},{op:'bad'},{path:'0.md'},{content:'private'},
            {last:{bad:'bad'}},{last:{[row.writer]:base.op}},{kind:'attachment'}].map(patch=>({base:{...base,...patch}})),
    ];
    async function rejects(change:Partial<Row>,path:string|null|undefined,disk?:string) {
        const input={...row,...change},before=structuredClone(input);
        let result!:UpgradeProgress;
        const check=new UpgradeCheck(state=>result=state);
        check.inspect(key(0),input);
        await check.observe(key(0),input,path,disk,async()=>({state:input,missing:false}));
        await check.confirm(async()=>input,async()=>true);
        check.finish();
        assert.deepEqual(input,before);
        assert.deepEqual([result.phase,result.issues,result.pending],['attention',1,1],JSON.stringify(change));
        assert.equal(result.details?.length,1);
        assert.doesNotMatch(JSON.stringify(result),/private|retained text|different text|unsafe|[a-f0-9]{32}/);
    }
    for(const change of cases)await rejects(change,null);
    await rejects({},undefined);
    await rejects({},'0.md');
    await rejects({},null,'');
});

for(const change of ['rebound','replaced','unknown','new work'] as const)test('deletion proof must survive mapping, '+change,async()=>{
    const {name,raw}=await seed(2,[removed(0)]);raw.close();
    const h=host(name,undefined,{ownsPath:(path,item,inc)=>change==='rebound' && path==='0.md' && item===id(0) && inc===id(1),
        ...change==='unknown' && {pathExists:undefined},
        ...change==='new work' && {pathExists:async()=>{
            await h.db.update<Row,void>(key(0),row=>({put:{...row!,mine:'new draft'},result:undefined}));
            return false;
        }}});
    const checkpoint=h.db.indexNextPage.bind(h.db);
    h.db.indexNextPage=async()=>{
        await checkpoint();
        if(change==='replaced')
            await h.db.update<Row,void>(key(0),row=>({put:{...row!,disk:'other',textBeforeDelete:'other'},result:undefined}));
    };
    try{
        await h.client.openKnown();
        assert.deepEqual(h.last(),{phase:'attention',checked:1,pending:1,issues:1,
            details:[{path:'0.md',reason:'Could not verify deletion. Check for local changes or a restored file.'}]});
    }finally{await h.db.close()}
});

test('session checks the old path without binding or reading a restored file, including a peer-fulfilled delete',async()=>{
    const stub=fileURLToPath(new URL('../leave-obsidian.cjs',import.meta.url));
    const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false,moduleCache:false});
    Object.assign(jiti(stub),jiti('../adapter/obsidian-api.cjs'));
    const {VaultSession}=jiti('../../src/session.ts') as typeof import('../../src/session');
    const {TypingStore}=jiti('../../src/adapter/typingCopy.ts') as typeof import('../../src/adapter/typingCopy');
    for(const mode of ['absent','restored','folder','indexed','open','unreadable','reuse before','reuse after']){
        const reuse=mode.startsWith('reuse'),n=mode==='reuse before'?1:0;
        const deleted:Row={...removed(n),previousPath:'old.md',deletedHere:true};
        deleted.base.last={[id(67)]:deleted.base.op};
        const other=note(1-n);
        other.base.path='old.md';
        const rows=reuse?(n?[other,deleted]:[deleted,other]):[deleted];
        const {name,raw}=await seed(1,rows);raw.close();
        let last!:UpgradeProgress,reads=0;
        const db=new ClientDatabase(name,indexedDB,state=>last=state);
        const typing=new TypingStore(crypto.randomUUID(),indexedDB,()=>assert.fail());
        const file={path:'old.md',extension:'md',stat:{mtime:1,size:4}};
        const doc={querySelectorAll:()=>[]};
        const app={workspace:{rootSplit:{doc},iterateAllLeaves(){},activeEditor:mode==='open'?{file}:null},
            vault:{configDir:'.obsidian',getFileByPath:()=>reuse||mode==='indexed'?file:null,
                adapter:{stat:async(path:string)=>{
                    assert.equal(path,'old.md');
                    if(mode==='unreadable')throw Error('private device error');
                    if(mode==='folder')return {type:'folder'};
                    return reuse||mode==='restored'?{type:'file',...file.stat}:null;
                },readBinary:async()=>{reads++;return new TextEncoder().encode('text').buffer}}}} as unknown as App;
        const keys={vaultId:new Uint8Array(16),epoch:0,state:{}} as VaultKeys;
        const problems:unknown[]=[];
        const session=new VaultSession(app,'',keys,db,typing,'desktop',new OpenBudget(100000),{
            problem:(_,error)=>problems.push(error),status(){},notice:async()=>{},durability(){},deviceName:()=>'test'});
        try{
            await session.client.openKnown();
            assert.deepEqual(problems,[],mode);
            assert.equal(reads,reuse?1:0,mode);
            assert.equal(session.itemAt('old.md'),reuse?id(1-n):undefined,mode);
            assert.deepEqual(last,reuse||mode==='absent'?{phase:'verified',checked:rows.length,pending:0,issues:0}
                :{phase:'attention',checked:1,pending:1,issues:1,details:[{path:'old.md',
                    reason:'Could not verify deletion. Check for local changes or a restored file.'}]},mode);
        }finally{session.client.disconnect();await db.close();await typing.close()}
    }
});

test('only attention carries bounded local details, with full issue counts across pages',async()=>{
    const {name,raw}=await seed(2,Array.from({length:140},(_,n)=>note(n)));raw.close();
    const h=host(name,()=>undefined);
    try{
        await h.client.openKnown();
        assert.ok(h.progress.slice(0,-1).every(state=>!('details' in state)));
        assert.deepEqual(h.last(),{phase:'attention',checked:140,pending:0,issues:140,
            details:Array.from({length:50},(_,n)=>({path:n+'.md',
                reason:'File missing on this device. Review whether to restore or delete it.'}))});
    }finally{await h.db.close()}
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
        const last=h.last()!;
        assert.deepEqual({...last,details:last.details?.slice().sort((a,b)=>a.path!.localeCompare(b.path!))},
            {phase:'attention',checked:6,pending:0,issues:5,details:[
                {path:'0.md',reason:'File missing on this device. Review whether to restore or delete it.'},
                {path:'1.md',reason:'File changed on disk. Compare it with the synced version.'},
                {path:'2.md',reason:'Could not read this file. Check access and reopen the vault.'},
                {path:'3.md',reason:'Multiple sync records claim this path. Check for conflicting copies.'},
                {path:'5.md',reason:'The file location changed. Check for a move or a conflicting copy.'},
            ]});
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
        assert.deepEqual(h.last(),{phase:'attention',checked:0,pending:0,issues:1,
            details:[{reason:'Could not scan all local records. Reopen the vault to retry.'}]});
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
        assert.deepEqual(retry.last(),{phase:'attention',checked:1,pending:0,issues:1,
            details:[{reason:'Could not save verification. Check local storage and reopen the vault.'}]});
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
        assert.deepEqual(h.last(),{phase:'attention',checked:1,pending:1,issues:1,details:pendingDetails});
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
        assert.deepEqual(h.last(),{phase:'attention',checked:2,pending:1,issues:1,details:pendingDetails});
    }finally{await h.db.close()}
});

test('failed projection checkpoint keeps verification due without blocking the file mapping',async()=>{
    const {name,raw}=await seed(1,[note(0)]);raw.close();
    const h=host(name);
    h.db.indexNextPage=async()=>{throw Error('checkpoint failed')};
    try{
        await h.client.openKnown();
        assert.deepEqual(h.reads,['0.md']);
        assert.deepEqual(h.last(),{phase:'attention',checked:1,pending:0,issues:1,
            details:[{reason:'Could not update the local file index. Reopen the vault to retry.'}]});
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
        assert.deepEqual(h.last(),{phase:lost?'attention':'verified',checked:1,pending:1,issues:lost?1:0,...lost && {details:pendingDetails}});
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
        assert.deepEqual(h.last(),{phase:'attention',checked:1,pending:1,issues:1,details:pendingDetails});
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
            : {phase:'attention',checked:1,pending:0,issues:1,details:changedDetails});
    }finally{raw.close();session.client.disconnect();await db.close();await typing.close()}
});

test('editor evidence cannot excuse an unexplained disk change for a pending draft',async()=>{
    const {name,raw}=await seed(1,[note(0,{dirty:true,mine:'private'})]);raw.close();
    let consulted=false;
    const h=host(name,()=>'different',{startupEdit:()=>{consulted=true;return true}});
    try{
        await h.client.openKnown();
        assert.equal(consulted,false);
        assert.deepEqual(h.last(),{phase:'attention',checked:1,pending:1,issues:1,details:changedDetails});
        assert.equal((await h.client.review(id(0))).state.mine,'private');
    }finally{await h.db.close()}
});
