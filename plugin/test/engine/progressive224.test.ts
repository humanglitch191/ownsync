import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ClientDatabase} from '../../src/engine/client/database.ts';

const key=(n:number)=>'item/'+String(n).padStart(5,'0');
const row=(n:number)=>({base:{vault:'v',path:n+'.md',content:'text '+n},dirty:true});
const side='itemClaims';
function request<T>(r:IDBRequest<T>){
    return new Promise<T>((resolve,reject)=>{
        r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
    });
}
function done(tx:IDBTransaction){
    return new Promise<void>((resolve,reject)=>{
        tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);
    });
}
async function seed(name:string,version:number,count:number){
    const open=indexedDB.open(name,version);
    open.onupgradeneeded=()=>{
        const kv=open.result.createObjectStore('kv');
        if(version===2){
            for(const field of ['base.path','previousPath','placement.path','intent.base.path'])
                kv.createIndex(field,['base.vault',field]);
            kv.createIndex('pendingVault','pendingVault');
        }
    };
    const raw=await request(open);
    try{
        const tx=raw.transaction('kv','readwrite'),kv=tx.objectStore('kv');
        for(let i=0;i<count;i++)kv.put({...row(i),pendingVault:version===2?'v':undefined},key(i));
        await done(tx);
    }finally{raw.close()}
}

test('V1 upgrade leaves kv unindexed; active lookup streams the suffix once across validation and restart',async t=>{
    const name=crypto.randomUUID();
    await seed(name,1,260);
    const db=new ClientDatabase(name);
    await db.keys('item/',1);
    const raw=await request(indexedDB.open(name));
    try{
        assert.equal(raw.version,3);
        assert.equal(raw.transaction('kv').objectStore('kv').indexNames.length,0);
        assert.equal(await request(raw.transaction(side).objectStore(side).count()),0);
    }finally{raw.close()}
    const proto=IDBObjectStore.prototype,cursor=proto.openCursor;
    const modes:IDBTransactionMode[]=[];
    t.mock.method(proto,'openCursor',function(this:IDBObjectStore,...args:Parameters<typeof cursor>){
        if(this.name==='kv')modes.push(this.transaction.mode);
        return cursor.apply(this,args);
    });
    const values=t.mock.method(proto,'getAll',()=>assert.fail('unbounded value load'));
    try{
        assert.equal(await db.uniquePathKey('v','259.md','active'),key(259));
        assert.equal(await db.uniquePathKey('v','259.md'),key(259));
    }finally{await db.close()}
    const second=new ClientDatabase(name),writer=new ClientDatabase(name);
    try{
        assert.equal(await second.uniquePathKey('v','259.md'),key(259));
        // The durable witness bounds only the still-unindexed claimants. New
        // interrupted moves and removal of the original must win immediately.
        await writer.update(key(1),()=>({put:{...row(1),previousPath:'259.md'},result:null}));
        assert.equal(await second.uniquePathKey('v','259.md'),undefined);
        await writer.update(key(259),()=>({remove:true,result:null}));
        assert.equal(await second.uniquePathKey('v','259.md'),key(1));
        assert.deepEqual(modes,['readonly']);
        assert.equal(values.mock.callCount(),0);
    }finally{await second.close();await writer.close()}
});

test('checkpoint abort rolls back repairs; lookup sees collisions on either side of a durable checkpoint',async t=>{
    const name=crypto.randomUUID();
    await seed(name,1,260);
    const db=new ClientDatabase(name);
    try{
        const proto=IDBObjectStore.prototype,put=proto.put;
        const fault=t.mock.method(proto,'put',function(this:IDBObjectStore,...args:Parameters<typeof put>){
            const result=put.apply(this,args);
            if(this.name===side && args[1]==='through')this.transaction.abort();
            return result;
        });
        await assert.rejects(db.indexNextPage());
        assert.deepEqual(await db.pendingItemKeys('v',300),[]);
        fault.mock.restore();
        await db.indexNextPage();
        assert.equal((await db.pendingItemKeys('v',300)).length,128);
        await db.openings([key(2)]).update(key(2),()=>({put:{...row(2),intent:{base:{path:'259.md'}}},result:null}));
        assert.equal(await db.uniquePathKey('v','259.md'),undefined);
    }finally{await db.close()}
    const next=new ClientDatabase(name);
    try{
        await next.indexNextPage();
        assert.equal((await next.pendingItemKeys('v',300)).length,256);
        await next.indexNextPage();
        assert.equal((await next.pendingItemKeys('v',300)).length,260);
        t.mock.method(IDBObjectStore.prototype,'openCursor',()=>assert.fail('completed index must seek'));
        assert.equal(await next.uniquePathKey('v','259.md'),undefined);
        assert.equal(await next.uniquePathKey('v','2.md'),key(2));
        await next.removeIf(key(2),[key(2)],()=>true);
        assert.equal(await next.uniquePathKey('v','259.md'),key(259));
        assert.equal(await next.uniquePathKey('v','2.md'),undefined);
        assert.equal((await next.pendingItemKeys('v',300)).length,259);
    }finally{await next.close()}
});

test('an interrupted projection rolls back a grouped mutation and its single-item retry',async t=>{
    const name=crypto.randomUUID();
    await seed(name,1,1);
    const db=new ClientDatabase(name);
    try{
        await db.indexNextPage();
        const proto=IDBObjectStore.prototype,put=proto.put;
        let faults=0;
        t.mock.method(proto,'put',function(this:IDBObjectStore,...args:Parameters<typeof put>){
            if(this.name===side){faults++;throw Error('side write failed')}
            return put.apply(this,args);
        });
        await assert.rejects(db.openings([key(0)]).update(key(0),()=>({put:row(9),result:null})),/side write failed/);
        assert.equal(faults,2);
        assert.equal(await db.uniquePathKey('v','0.md'),key(0));
        assert.equal(await db.uniquePathKey('v','9.md'),undefined);
        assert.equal(await db.update<ReturnType<typeof row>,string>(key(0),old=>({result:old!.base.content})),'text 0');
    }finally{await db.close()}
});

test('existing V2 and fresh replicas keep native index lookups',async t=>{
    for(const version of [2,0]){
        const name=crypto.randomUUID();
        if(version)await seed(name,version,1);
        const db=new ClientDatabase(name);
        try{
            if(!version)await db.update(key(0),()=>({put:row(0),result:null}));
            const cursor=t.mock.method(IDBObjectStore.prototype,'openCursor',()=>assert.fail('unexpected scan'));
            await db.indexNextPage();
            assert.equal(await db.uniquePathKey('v','0.md','active'),key(0));
            assert.deepEqual(await db.pendingItemKeys('v',8),[key(0)]);
            cursor.mock.restore();
        }finally{await db.close()}
    }
});

test('eight indexed pending hints share one suffix scan and still reject a concurrent collision',async t=>{
    const name=crypto.randomUUID();
    await seed(name,1,20);
    const db=new ClientDatabase(name);
    try{
        for(let i=0;i<8;i++)await db.update(key(i),()=>({put:row(i),result:null}));
        // The other claimant of 19.md is still beyond the checkpoint.
        const moved={...row(1),base:{...row(1).base,path:'19.md'}};
        await db.update(key(1),()=>({put:moved,result:null}));
        const scan=t.mock.method(IDBObjectStore.prototype,'openCursor');
        assert.equal((await db.pendingItemKeys('v',8,{})).length,8);
        await db.update(key(15),()=>({put:{...row(15),placement:{path:'2.md'}},result:null}));
        for(let i=0;i<8;i++)
            assert.equal(await db.uniquePathKey('v',i===1?'19.md':i+'.md','pending'),i===1 || i===2 ? undefined : key(i));
        assert.equal(scan.mock.callCount(),1);
    }finally{await db.close()}
});
