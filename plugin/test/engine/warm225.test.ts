import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {ClientDatabase} from '../../src/engine/client/database.ts';

const key=(n:number)=>'item/'+String(n).padStart(5,'0');
const side='itemClaims';
type Row={
    base:{vault:string;path:string;content:string};
    previousPath?:string;
    placement?:{path?:string;shown?:string};
    intent?:{base?:{path?:string};target?:string};
    dirty?:boolean;
    attempts?:unknown[];
    replacement?:{id?:string;release?:unknown[]};
    writer?:string;
    pins?:string[];
};
const row=(n:number,extra:Partial<Row>={}):Row=>({
    base:{vault:'v',path:n+'.md',content:'text '+n},
    ...extra,
});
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
async function seed(name:string,count:number,rowAt:(n:number)=>Row=row){
    const open=indexedDB.open(name,1);
    open.onupgradeneeded=()=>open.result.createObjectStore('kv');
    const raw=await request(open);
    try{
        const tx=raw.transaction('kv','readwrite'),kv=tx.objectStore('kv');
        for(let i=0;i<count;i++)kv.put(rowAt(i),key(i));
        await done(tx);
    }finally{raw.close()}
}
async function complete(db:ClientDatabase,count:number){
    for(let i=0;i<=count;i++)await db.indexNextPage();
}
async function warm(name:string,count:number,rowAt?:(n:number)=>Row){
    await seed(name,count,rowAt);
    const first=new ClientDatabase(name);
    await complete(first,count);
    await first.close();
    return new ClientDatabase(name);
}
function trackProjectionPuts(t:TestContext){
    const proto=IDBObjectStore.prototype,put=proto.put,keys:string[]=[];
    const mock=t.mock.method(proto,'put',function(this:IDBObjectStore,...args:Parameters<typeof put>){
        const result=put.apply(this,args);
        if(this.name===side && typeof args[1]==='string')keys.push(args[1]);
        return result;
    });
    return {keys,restore:()=>mock.mock.restore()};
}
async function load<T>(db:ClientDatabase,k:string){
    return db.update<T|undefined,T|undefined>(k,old=>({result:old}));
}

test('warm V1 replica skips itemClaims puts for unchanged writes through openings and update',async t=>{
    const name=crypto.randomUUID();
    const db=await warm(name,4);
    try{
        const puts=trackProjectionPuts(t);
        const opening=db.openings([key(1),key(2)]);
        await Promise.all([
            opening.update<Row,void>(key(1),old=>({put:{...old!,writer:'open-1',pins:['a'],base:{...old!.base,content:'changed 1'}},result:undefined})),
            opening.update<Row,void>(key(2),old=>({put:{...old!,base:{...old!.base,content:'changed 2'}},result:undefined})),
        ]);
        assert.deepEqual(puts.keys,[],'unchanged openings must not project');
        await db.update<Row,void>(key(3),old=>({put:{...old!,writer:'single',base:{...old!.base,content:'changed 3'}},result:undefined}));
        assert.deepEqual(puts.keys,[],'unchanged update must not project');
        puts.restore();
        const rows=await Promise.all([1,2,3].map(n=>load<Row>(db,key(n))));
        assert.equal(rows[0]!.writer,'open-1');
        assert.equal(rows[0]!.base.content,'changed 1');
        assert.equal(rows[1]!.base.content,'changed 2');
        assert.equal(rows[2]!.writer,'single');
        assert.equal(rows[2]!.base.content,'changed 3');
        assert.equal(await db.uniquePathKey('v','1.md'),key(1));
        assert.equal(await db.uniquePathKey('v','2.md'),key(2));
        assert.equal(await db.uniquePathKey('v','3.md'),key(3));
    }finally{await db.close()}
});

test('in-place nested mutation reprojects all claims, vault and pending flags',async()=>{
    const name=crypto.randomUUID();
    const db=await warm(name,10,n=>{
        if(n===1)return row(n,{previousPath:'prev1-old.md'});
        if(n===2)return row(n,{placement:{path:'place2-old.md'}});
        if(n===3)return row(n,{intent:{base:{path:'intent3-old.md'}}});
        if(n===6)return row(n,{attempts:[]});
        return row(n);
    });
    const mutate=async(n:number,change:(r:Row)=>void)=>{
        await db.update<Row,void>(key(n),old=>{change(old!);return {put:old,result:undefined}});
    };
    try{
        await mutate(0,r=>{r.base.path='moved0.md'});
        assert.equal(await db.uniquePathKey('v','0.md'),undefined);
        assert.equal(await db.uniquePathKey('v','moved0.md'),key(0));
        await mutate(1,r=>{r.previousPath='prev1-new.md'});
        assert.equal(await db.uniquePathKey('v','prev1-old.md'),undefined);
        assert.equal(await db.uniquePathKey('v','prev1-new.md'),key(1));
        assert.equal(await db.uniquePathKey('v','1.md'),key(1));
        await mutate(2,r=>{r.placement!.path='place2-new.md'});
        assert.equal(await db.uniquePathKey('v','place2-old.md'),undefined);
        assert.equal(await db.uniquePathKey('v','place2-new.md'),key(2));
        await mutate(3,r=>{r.intent!.base!.path='intent3-new.md'});
        assert.equal(await db.uniquePathKey('v','intent3-old.md'),undefined);
        assert.equal(await db.uniquePathKey('v','intent3-new.md'),key(3));
        await mutate(4,r=>{r.base.vault='other'});
        assert.equal(await db.uniquePathKey('v','4.md'),undefined);
        assert.equal(await db.uniquePathKey('other','4.md'),key(4));
        await mutate(5,r=>{r.dirty=true});
        await mutate(6,r=>{r.attempts!.push({op:'a'})});
        await mutate(7,r=>{r.placement={path:'place7.md'}});
        await mutate(8,r=>{r.intent={base:{path:'intent8.md'}}});
        await mutate(9,r=>{r.replacement={id:'r',release:[]}});
        const pending=await db.pendingItemKeys('v',100);
        for(const n of [5,6,7,8,9])assert.ok(pending.includes(key(n)),'pending flag '+n);
        assert.equal(await db.uniquePathKey('v','place7.md'),key(7));
        assert.equal(await db.uniquePathKey('v','intent8.md'),key(8));
        await mutate(5,r=>{r.dirty=false});
        await mutate(6,r=>{r.attempts!.length=0});
        await mutate(7,r=>{delete r.placement});
        await mutate(8,r=>{delete r.intent});
        await mutate(9,r=>{delete r.replacement});
        const cleared=await db.pendingItemKeys('v',100);
        for(const n of [5,6,7,8,9])assert.ok(!cleared.includes(key(n)),'cleared flag '+n);
        assert.equal(await db.uniquePathKey('v','place7.md'),undefined);
        assert.equal(await db.uniquePathKey('v','intent8.md'),undefined);
    }finally{await db.close()}
});

test('insert after complete mapping, removal and recreation replace claims',async()=>{
    const name=crypto.randomUUID();
    const db=await warm(name,2);
    try{
        await db.update<Row,void>(key(9),()=>({put:{...row(9),dirty:true},result:undefined}));
        assert.equal(await db.uniquePathKey('v','9.md'),key(9));
        assert.ok((await db.pendingItemKeys('v',20)).includes(key(9)));
        assert.equal((await load<Row>(db,key(9)))!.base.path,'9.md');
        await db.update<Row,void>(key(9),()=>({remove:true,result:undefined}));
        assert.equal(await load<Row>(db,key(9)),undefined);
        assert.equal(await db.uniquePathKey('v','9.md'),undefined);
        assert.ok(!(await db.pendingItemKeys('v',20)).includes(key(9)));
        await db.update<Row,void>(key(9),()=>({put:row(9,{base:{vault:'v',path:'reborn9.md',content:'new'}}),result:undefined}));
        assert.equal(await db.uniquePathKey('v','9.md'),undefined);
        assert.equal(await db.uniquePathKey('v','reborn9.md'),key(9));
        assert.ok(!(await db.pendingItemKeys('v',20)).includes(key(9)));
        assert.equal((await load<Row>(db,key(9)))!.base.path,'reborn9.md');
    }finally{await db.close()}
});

test('an uncovered row during a partial checkpoint still projects on write',async t=>{
    const name=crypto.randomUUID();
    await seed(name,130);
    const first=new ClientDatabase(name);
    await first.indexNextPage();
    await first.close();
    const db=new ClientDatabase(name);
    try{
        const puts=trackProjectionPuts(t);
        await db.update<Row,void>(key(129),old=>({put:{...old!,writer:'partial'},result:undefined}));
        assert.deepEqual(puts.keys,[key(129)]);
        puts.restore();
        assert.equal(await db.uniquePathKey('v','129.md'),key(129));
        assert.equal((await load<Row>(db,key(129)))!.writer,'partial');
    }finally{await db.close()}
});

test('aborted warm write retried individually leaves no stale path claim',async t=>{
    const name=crypto.randomUUID();
    const db=await warm(name,2);
    try{
        const proto=IDBObjectStore.prototype,put=proto.put;
        let aborted=false;
        const fault=t.mock.method(proto,'put',function(this:IDBObjectStore,...args:Parameters<typeof put>){
            const result=put.apply(this,args);
            if(!aborted && this.name===side && String(args[1])===key(0)){
                aborted=true;
                this.transaction.abort();
            }
            return result;
        });
        await db.openings([key(0)]).update<Row,void>(key(0),old=>{
            old!.base.path='new0.md';
            return {put:old,result:undefined};
        });
        fault.mock.restore();
        assert.equal(aborted,true);
        assert.equal(await db.uniquePathKey('v','0.md'),undefined);
        assert.equal(await db.uniquePathKey('v','new0.md'),key(0));
        assert.equal((await load<Row>(db,key(0)))!.base.path,'new0.md');
    }finally{await db.close()}
});

test('an aborted completion check keeps the conservative write path',async t=>{
    const name=crypto.randomUUID();
    await seed(name,1);
    const first=new ClientDatabase(name);
    await first.indexNextPage();
    await first.close();
    const proto=IDBObjectStore.prototype,get=proto.get;
    let aborted=false;
    const probe=t.mock.method(proto,'get',function(this:IDBObjectStore,k:IDBValidKey|IDBKeyRange){
        const req=get.call(this,k);
        if(!aborted && this.name===side && k==='through'){
            req.addEventListener('success',()=>{this.transaction.abort();aborted=true});
        }
        return req;
    });
    const db=new ClientDatabase(name);
    try{
        const puts=trackProjectionPuts(t);
        await db.update<Row,void>(key(0),old=>({put:{...old!,writer:'updated'},result:undefined}));
        assert.equal(aborted,true);
        assert.deepEqual(puts.keys,[key(0)]);
        assert.equal((await load<Row>(db,key(0)))!.writer,'updated');
    }finally{probe.mock.restore();await db.close()}
});
