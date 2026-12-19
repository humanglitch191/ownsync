import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {ClientDatabase} from '../../src/engine/client/database.ts';
import {VaultClient} from '../../src/engine/client/vault.ts';
import {OpenBudget} from '../../src/engine/client/seal.ts';
import type {VaultKeys} from '../../src/keys';

const id=(n:number)=>n.toString(16).padStart(32,'0');
const key=(n:number)=>'item/'+JSON.stringify([id(0),id(n),id(1)]);
const body=(n:number)=>'untouched '+n+'\r\n';
function host(t:TestContext,name:string){
    const db=new ClientDatabase(name);
    t.after(()=>db.close());
    const keys={vaultId:new Uint8Array(16),epoch:0,keyFor:()=>new Uint8Array(32),state:{}} as unknown as VaultKeys;
    const problems:unknown[]=[],files=new Map<string,string>();
    const client=new VaultClient('',keys,db,{
        status(){},problem(_,error){problems.push(error)},
        async attach(h){
            const disk=files.get(h.item)??String(h.content);
            return {disk,adapter:{
                sample:()=>({value:disk,generation:0,diskGeneration:0}),
                prepare(){},alternatePath:()=>assert.fail('unexpected rename'),install:()=>assert.fail('unexpected projection')
            },merge:()=>assert.fail('unexpected merge')};
        }
    },'test',new OpenBudget(100000));
    async function seed(count:number){
        for(let n=0;n<count;n++){
            const writer=id(7),op=id(n+1000);
            const base={...client['initial'](id(n),id(1),'note'),rev:1,op,path:n+'.md',
                deleted:false,content:body(n),last:{[writer]:op}};
            await db.update(key(n),()=>({put:{base,pins:[],writer},result:undefined}));
        }
    }
    async function map(count:number){
        await client.openKnown();
        assert.deepEqual(problems,[]);
        assert.equal(client['sessions'].size,count);
    }
    return {db,client,files,problems,seed,map};
}

function counters(t:TestContext){
    const proto=IDBObjectStore.prototype;
    const get=t.mock.method(proto,'get'),put=t.mock.method(proto,'put'),cursor=t.mock.method(proto,'openCursor');
    const tx=t.mock.method(IDBDatabase.prototype,'transaction');
    return ()=>{
        const result={gets:get.mock.callCount(),puts:put.mock.callCount(),cursors:cursor.mock.callCount(),
            strict:tx.mock.calls.filter(c=>c.arguments[2]?.durability==='strict').length};
        get.mock.resetCalls();put.mock.resetCalls();cursor.mock.resetCalls();tx.mock.resetCalls();
        return result;
    };
}

test('mapping needs one cursor and one strict commit per ready group, including fresh rows',async t=>{
    const count=320,h=host(t,crypto.randomUUID());
    await h.seed(count);
    const read=counters(t);
    await h.map(count);
    const seen=read();
    t.diagnostic(JSON.stringify(seen));
    assert.deepEqual(seen,{gets:count,puts:count,cursors:10,strict:10});
    for(const n of [0,31,32,319]){
        const state=await (await h.client.item(id(n))).state();
        assert.equal(state.base.content,body(n));
        assert.equal(state.base.op,id(n+1000));
        assert.deepEqual(state.base.last,{[id(7)]:id(n+1000)});
        assert.equal(state.writer,id(7));
    }
});

test('scan skips intervening keys and preserves gaps, budgets and unordered lookups',async t=>{
    const db=new ClientDatabase(crypto.randomUUID());
    t.after(()=>db.close());
    for(const k of ['b','c','d','e','g'])await db.update(k,()=>({put:k.repeat(3),result:null}));
    const rows=(keys:string[],bytes=30)=>db.rows<string>(keys,bytes,v=>v.length);
    assert.deepEqual(await rows(['a','b','e','f','g','h']),[undefined,'bbb','eee',undefined,'ggg',undefined]);
    assert.deepEqual(await rows(['b','d','g'],6),['bbb','ddd']);
    assert.deepEqual(await rows(['b','d','g'],1),['bbb']);
    assert.deepEqual(await rows(['g','g','b']),['ggg','ggg','bbb']);
    assert.deepEqual(await rows([]),[]);
});

test('a failed scan retries one row and retains an outside edit with the next group',async t=>{
    const h=host(t,crypto.randomUUID());
    await h.seed(12);
    h.files.set(id(3),'outside\r\n');
    const proto=IDBObjectStore.prototype,scan=proto.openCursor;
    let abort=true;
    t.mock.method(proto,'openCursor',function(this:IDBObjectStore,...args:Parameters<typeof scan>){
        const request=scan.apply(this,args);
        if(abort){abort=false;request.addEventListener('success',()=>this.transaction.abort(),{once:true})}
        return request;
    });
    await h.map(12);
    assert.equal(abort,false);
    const state=await (await h.client.item(id(3))).state();
    assert.equal(state.mine,'outside\r\n');
    assert.equal(state.base.content,body(3));
});

test('a second connection takes ownership and rejects stale writes and save stamps',async t=>{
    const name=crypto.randomUUID(),a=host(t,name),b=host(t,name);
    await a.seed(32);
    await a.map(32);
    const prior=await a.client.item(id(0)),stamp=prior.captureDiskSave();
    await b.map(32);
    const next=await b.client.item(id(0));
    await assert.rejects(prior.diskSaved('stale'),/superseded/);
    await next.diskSaved('stale',stamp);
    assert.equal((await next.state()).disk,undefined);
    await next.diskSaved('new');
    assert.equal((await next.state()).disk,'new');
});

test('a failed file leaves the ready siblings committed without a timer', {timeout:5000},async t=>{
    const h=host(t,crypto.randomUUID());
    await h.seed(32);
    const adapter=h.client['adapter'],attach=adapter.attach;
    adapter.attach=async(head,...args)=>{
        if(head.item===id(3))throw Error('unreadable file');
        await new Promise(setImmediate);
        return attach(head,...args);
    };
    const read=counters(t);
    await h.client.openKnown();
    const seen=read();
    assert.deepEqual(h.problems.map(String),['Error: unreadable file']);
    assert.equal(seen.strict,1);
    assert.equal(seen.puts,31);
    const ready=await h.client.item(id(4));
    await ready.diskSaved('still writable');
    assert.equal((await ready.state()).disk,'still writable');
});
