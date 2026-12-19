import 'fake-indexeddb/auto';
import '../sim.ts';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ClientDatabase} from '../../src/engine/client/database.ts';
import {OpenBudget} from '../../src/engine/client/seal.ts';
import {VaultClient} from '../../src/engine/client/vault.ts';
import type {VaultKeys} from '../../src/keys';

const id=(n:number)=>n.toString(16).padStart(32,'0');
const prefix='item/'+JSON.stringify([id(0)]).slice(0,-1)+',';
const key=(n:number)=>'item/'+JSON.stringify([id(0),id(n),id(1)]);
const note=(n:number,path=n+'.md')=>({
    base:{version:1,vault:id(0),item:id(n),incarnation:id(1),kind:'note',rev:1,epoch:0,
        op:id(n+100000),path,deleted:false,last:{},content:'base'},writer:id(123),pins:[]
});
function gate(){
    let release!:()=>void;
    const wait=new Promise<void>(r=>release=r);
    return {wait,release};
}
async function beforeBulk(signal:Promise<void>){
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
        await Promise.race([signal,new Promise((_,reject)=>{
            timer=setTimeout(()=>reject(Error('priority waited on the bulk scan')),5000);
        })]);
    }finally{clearTimeout(timer)}
}
// Seed the original format. The upgrade itself is outside the warm-launch timing.
async function legacy(name:string,count:number){
    const open=indexedDB.open(name,1);
    open.onupgradeneeded=()=>open.result.createObjectStore('kv');
    const raw=await new Promise<IDBDatabase>((resolve,reject)=>{
        open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);
    });
    for(let start=0;start<count;start+=1000){
        const tx=raw.transaction('kv','readwrite'),store=tx.objectStore('kv');
        for(let n=start;n<Math.min(start+1000,count);n++)store.put(note(n),key(n));
        await new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error)});
    }
    raw.close();
}
function host(name:string,files:Map<string,string>){
    const db=new ClientDatabase(name),reads:string[]=[],puts:{item:string;op:string}[]=[],problems:unknown[]=[];
    const keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>new Uint8Array(32),state:{}} as unknown as VaultKeys;
    const v=new VaultClient('',keys,db,{
        status(){},problem(_,error){problems.push(error)},
        async attach(head){
            const path=head.path!;
            reads.push(path);
            const disk=files.get(path)??'base';
            return {disk,adapter:{
                sample:()=>({value:disk,generation:0,diskGeneration:0}),
                prepare(){},alternatePath:()=>assert.fail('rename'),install:()=>assert.fail('projection')
            },merge:()=>assert.fail('merge')};
        }
    },'test',new OpenBudget(100000));
    v.connection.send=frame=>{
        if(frame.t==='put')puts.push({item:frame.item,op:frame.op});
        return true;
    };
    return {v,db,reads,puts,problems};
}

const benchmark=process.env.OWNSYNC_PRIORITY_BENCH==='1';
test('relaunch opens the last note and sends its outside edit and an unsent edit before either bulk scan',async t=>{
    const count=benchmark?100000:200,name=crypto.randomUUID(),active=count-1,pending=count-2;
    await legacy(name,count);
    const writer=new ClientDatabase(name);
    await writer.update(key(pending),()=>({put:{...note(pending),mine:'pending',disk:'pending',dirty:true},result:null}));
    await writer.close();
    const files=new Map([[active+'.md','outside'],[pending+'.md','pending'],['3.md','other outside']]);
    let frozen:string|undefined;
    for(let launch=0;launch<2;launch++){
        const {v,db,reads,puts,problems}=host(name,files);
        const bulk=gate(),firstPair=gate(),keys=db.keys.bind(db);
        db.keys=async(p,limit,after)=>{
            if(p===prefix){
                await bulk.wait;
                // In measurement mode isolate priority latency; the ordinary
                // test releases this gate and verifies the whole reconciliation.
                if(benchmark)return [];
            }
            return keys(p,limit,after);
        };
        const expected=launch && !benchmark?[id(active),id(3),id(pending)]:[id(active),id(pending)];
        let firstMs=0;
        const send=v.connection.send.bind(v.connection);
        v.connection.send=frame=>{
            const result=send(frame);
            if(puts.length===1)firstMs=performance.now()-start;
            if(puts.length===expected.length)firstPair.release();
            return result;
        };
        const start=performance.now(),opening=v.openKnown(active+'.md');
        const pass=t.mock.method(v,'syncPass');
        v['changeStatus']('synced');
        const recovery=pass.mock.calls[0]!.result;
        try{
            await beforeBulk(firstPair.wait);
            t.diagnostic(count+' rows, launch '+(launch+1)+', first sealed put '+firstMs.toFixed(1)+
                ' ms, all priority puts '+(performance.now()-start).toFixed(1)+' ms');
            assert.deepEqual([...reads],expected.map(item=>parseInt(item,16)+'.md'));
            assert.deepEqual(puts.map(p=>p.item),expected);
            const op=puts.find(p=>p.item===id(pending))!.op;
            if(frozen)assert.equal(op,frozen);
            frozen=op;
        }finally{
            bulk.release();await opening;await recovery;await v.settled();await db.close();
        }
        if(!benchmark){
            assert.equal(reads.length,count);
            assert.ok(puts.some(p=>p.item===id(3)));
        }
        assert.deepEqual(problems,[]);
    }
});

test('missing, wrong and ambiguous path lookups leave the opening order intact',async()=>{
    for(const mode of ['missing','wrong','duplicate','incarnation'] as const){
        const {db,v,reads}=host(crypto.randomUUID(),new Map());
        try{
            for(let n=0;n<3;n++){
                const row=note(n,mode==='duplicate' && n===1?'2.md':n+'.md');
                await db.update(key(n),()=>({put:row,result:null}));
            }
            if(mode==='incarnation'){
                const row=note(2,'another.md');
                row.base.incarnation=id(2);
                await db.update('item/'+JSON.stringify([id(0),id(2),id(2)]),()=>({put:row,result:null}));
            }
            if(mode==='missing')db.uniquePathKey=async()=>undefined;
            if(mode==='wrong')db.uniquePathKey=async()=>key(1);
            await v.openKnown('2.md',()=>assert.deepEqual(reads,[]));
            assert.equal(reads[0],'0.md');
            assert.ok(reads.includes('2.md'));
        }finally{await db.close()}
    }
});

test('a missing pending hint and spurious candidates still recover the authoritative dirty row',async t=>{
    const {db,v,puts,problems}=host(crypto.randomUUID(),new Map([['2.md','edited']]));
    try{
        await db.update(key(0),()=>({put:note(0),result:null}));
        await db.update(key(2),()=>({put:{...note(2),mine:'edited',disk:'edited',dirty:true},result:null}));
        assert.deepEqual(await db.pendingItemKeys(id(0),8),[key(2)]);
        db.pendingItemKeys=async()=>[key(0),'item/broken',key(9)];
        const opening=v.openKnown();
        const pass=t.mock.method(v,'syncPass');
        v['changeStatus']('synced');
        await opening;await pass.mock.calls[0]!.result;await v.settled();
        assert.deepEqual(puts.map(p=>p.item),[id(2)]);
        assert.deepEqual(problems,[]);
    }finally{await db.close()}
});

test('the pending index follows committed grouped writes, aborts and removal',async()=>{
    const {db}=host(crypto.randomUUID(),new Map());
    const row=note(1),k=key(1);
    try{
        await db.openings([k]).update(k,()=>({put:{...row,dirty:true},result:null}));
        const pending=()=>db.pendingItemKeys(id(0),8);
        assert.deepEqual(await pending(),[k]);
        await assert.rejects(db.update(k,()=>{throw Error('abort')}),/abort/);
        assert.deepEqual(await pending(),[k]);
        await db.openings([k]).update(k,()=>({put:row,result:null}));
        assert.deepEqual(await pending(),[]);
        await db.update(k,()=>({put:{...row,dirty:true},result:null}));
        await db.update(k,()=>({remove:true,result:null}));
        assert.deepEqual(await pending(),[]);
    }finally{await db.close()}
});

test('only the device replica upgrades; identity, typing and non-item replica rows survive',async()=>{
    const {IdbStore}=await import('../../src/idbStore.ts');
    const {TypingStore}=await import('../../src/adapter/typingCopy.ts');
    const identity=crypto.randomUUID(),replica=identity+':'+id(1);
    const keys=new IdbStore(identity),old=new IdbStore(replica);
    const typing=new TypingStore(replica+'-typing',indexedDB,()=>assert.fail('typing store unavailable'));
    try{
        await keys.commit(new Map([['identity','original']]),[]);
        await old.commit(new Map<string,unknown>([[key(1),note(1)],['vault/cursor',77]]),[]);
        await old.close();
        await typing.savedCopies();
        const client=new ClientDatabase(replica),second=new ClientDatabase(replica);
        try{
            assert.equal(await client.uniquePathKey(id(0),'1.md'),key(1));
            assert.equal(await second.update('vault/cursor',old=>({result:old})),77);
            assert.equal(await keys.get('identity'),'original');
            assert.deepEqual(await typing.savedCopies(),[]);
        }finally{await client.close();await second.close()}
        const downgrade=indexedDB.open(replica,1);
        const error=await new Promise<string>((resolve,reject)=>{
            downgrade.onerror=()=>resolve(downgrade.error!.name);
            downgrade.onsuccess=()=>{downgrade.result.close();reject(Error('Expected a version error'))};
            downgrade.onblocked=()=>reject(Error('Replica handle still open'));
        });
        assert.equal(error,'VersionError');
    }finally{await keys.close();await typing.close()}
});

for(const failure of ['refused','transient'] as const)test('priority '+failure+' waits until the next sweep to retry',async t=>{
    const {v,db,problems}=host(crypto.randomUUID(),new Map([['1.md','edited']]));
    const calls:string[]=[],bulk=gate(),early=gate(),keys=db.keys.bind(db);
    try{
        await db.update(key(1),()=>({put:{...note(1),mine:'edited',disk:'edited',dirty:true},result:null}));
        db.keys=async(p,limit,after)=>{
            if(p===prefix)await bulk.wait;
            return keys(p,limit,after);
        };
        let failing=true;
        const {LocalItem}=await import('../../src/engine/client/localItem.ts');
        const prepare=LocalItem.prototype.prepare;
        t.mock.method(LocalItem.prototype,'prepare',function(this:typeof LocalItem.prototype){
            if(failing && failure==='transient'){early.release();throw Error('priority read failed')}
            return prepare.call(this);
        });
        v.connection.send=frame=>{
            if(frame.t==='put'){calls.push(frame.op);early.release();return !failing}
            return true;
        };
        const pass=t.mock.method(v,'syncPass'),opening=v.openKnown('1.md');
        const sweep=()=>{
            v['changeStatus']('connecting');v['changeStatus']('synced');
            return pass.mock.calls[pass.mock.callCount()-1]!.result;
        };
        const first=sweep();
        try{await beforeBulk(early.wait)}finally{bulk.release();await first;await opening;await v.settled()}
        assert.equal(calls.length,failure==='refused'?1:0);
        assert.deepEqual(problems.map(String),failure==='transient'?['Error: priority read failed']:[]);
        failing=false;await sweep();await v.settled();
        assert.equal(calls.length,failure==='refused'?2:1);
        assert.equal(new Set(calls).size,1);
    }finally{bulk.release();await db.close()}
});

test('a failed first V1 checkpoint leaves later legacy edits recoverable in ordinary reconciliation',async t=>{
    const name=crypto.randomUUID(),count=140,pending=count-2;
    await legacy(name,count);
    const old=await new Promise<IDBDatabase>((resolve,reject)=>{
        const req=indexedDB.open(name,1);
        req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
    });
    const tx=old.transaction('kv','readwrite');
    tx.objectStore('kv').put({...note(pending),mine:'unsent',disk:'unsent',dirty:true},key(pending));
    await new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error)});
    old.close();
    const {db,v,reads,puts,problems}=host(name,new Map([[pending+'.md','unsent']]));
    const proto=IDBObjectStore.prototype,put=proto.put;
    let aborts=0;
    t.mock.method(proto,'put',function(this:IDBObjectStore,...args:Parameters<typeof put>){
        const result=put.apply(this,args);
        if(this.name==='itemClaims' && args[1]==='through'){aborts++;this.transaction.abort()}
        return result;
    });
    try{
        const opening=v.openKnown((count-1)+'.md');
        const pass=t.mock.method(v,'syncPass');
        v['changeStatus']('synced');
        await opening;await pass.mock.calls[0]!.result;await v.settled();
        assert.equal(aborts,1);
        assert.equal(reads[0],(count-1)+'.md');
        assert.equal(new Set(reads).size,count);
        assert.deepEqual(puts.map(p=>p.item),[id(pending)]);
        assert.deepEqual(problems,[]);
    }finally{await db.close()}
});

test('restart with an incomplete index publishes the active and hinted edits before either bulk scan',async t=>{
    const name=crypto.randomUUID(),count=140,active=count-1,pending=count-2;
    await legacy(name,count);
    const interrupted=new ClientDatabase(name);
    try{
        assert.equal(await interrupted.uniquePathKey(id(0),active+'.md','active'),key(active));
        await interrupted.indexNextPage();
        await interrupted.update(key(pending),()=>({put:{...note(pending),mine:'queued',disk:'queued',dirty:true},result:null}));
    }finally{await interrupted.close()}
    const {db,v,reads,puts,problems}=host(name,new Map([[active+'.md','outside'],[pending+'.md','queued']]));
    const bulk=gate(),pair=gate(),keys=db.keys.bind(db),send=v.connection.send.bind(v.connection);
    db.keys=async(p,limit,after)=>{
        if(p===prefix)await bulk.wait;
        return keys(p,limit,after);
    };
    v.connection.send=frame=>{
        const sent=send(frame);
        if(puts.length===2)pair.release();
        return sent;
    };
    const opening=v.openKnown(active+'.md'),pass=t.mock.method(v,'syncPass');
    v['changeStatus']('synced');
    try{
        await beforeBulk(pair.wait);
        assert.deepEqual(reads,[active+'.md',pending+'.md']);
        assert.deepEqual(puts.map(p=>p.item),[id(active),id(pending)]);
    }finally{
        bulk.release();await opening;await pass.mock.calls[0]!.result;await v.settled();await db.close();
    }
    assert.deepEqual(problems,[]);
});

test('V1 reconciliation stays within the settled-note transaction budget',async t=>{
    const name=crypto.randomUUID(),count=320;
    await legacy(name,count);
    const {v,db,reads,problems}=host(name,new Map());
    try{
        const proto=IDBDatabase.prototype,transaction=proto.transaction;
        let all=0,writes=0;
        const written=new WeakSet<IDBTransaction>();
        t.mock.method(proto,'transaction',function(this:IDBDatabase,...args:Parameters<typeof transaction>){
            all++;
            return transaction.apply(this,args);
        });
        const put=IDBObjectStore.prototype.put;
        t.mock.method(IDBObjectStore.prototype,'put',function(this:IDBObjectStore,...args:Parameters<typeof put>){
            if(!written.has(this.transaction)){written.add(this.transaction);writes++}
            return put.apply(this,args);
        });
        await v.openKnown();
        assert.equal(reads.length,count);
        assert.deepEqual(problems,[]);
        t.diagnostic(count+' settled V1 items, '+all+' transactions, '+writes+' wrote');
        assert.ok(all<=count/4);
        assert.ok(writes<=count/8);
    }finally{await db.close()}
});
