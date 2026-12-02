import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import {EditorState,Transaction} from '@codemirror/state';
import {TypingCopy,TypingStore} from '../../src/adapter/typingCopy.ts';

const store=(name:string)=>new TypingStore(name,indexedDB,e=>assert.fail(e.message));
const readable=(...texts:string[])=>async()=>texts.map(text=>({open:async()=>text}));

test('changes coalesce behind the active write and reuse unchanged reference bytes',async()=>{
    const writes:{text:string;base?:string}[]=[];
    let release!:()=>void;
    const sink={async write(d:{text:string},base?:string){writes.push({text:d.text,base});if(writes.length===1)await new Promise<void>(r=>release=r)}};
    const copy=new TypingCopy(sink,'i','v');let state=EditorState.create({doc:'old'});let end:Promise<void>;
    for(const insert of ['a','b','c']){const t=state.update({changes:{from:state.doc.length,insert}});state=t.state;end=copy.track(t)}
    assert.equal(writes.length,1);release();await end!;
    assert.deepEqual(writes,[{text:'olda',base:'old'},{text:'oldabc',base:undefined}]);
});

test('offers contain missing local edits and exclude newer incoming lines',async()=>{
    const db=store(crypto.randomUUID()),copy=new TypingCopy(db,'i','v');
    let state=EditorState.create({doc:'Local\nMonday'});
    async function edit(from:number,to:number,insert:string,remote=false){
        const t=state.update({changes:{from,to,insert},annotations:Transaction.remote.of(remote)});state=t.state;await copy.track(t);
    }
    await edit(5,5,'x');await edit(7,13,'Friday',true);await edit(6,6,'y');
    const [offer]=await db.offers(readable('Localx\nMonday'));
    assert.deepEqual(offer?.missing,[{start:6,removed:'',inserted:'y'}]);
    assert.deepEqual(await db.offers(readable('Localxy\nMonday')),[]);
    await edit(5,7,'');const deletion=await db.offers(readable('Local\nMonday'));assert.deepEqual(deletion,[]);
    await db.close();
});
test('a deliberate removal is offered and a stale dismissal keeps newer typing',async()=>{
    const db=store(crypto.randomUUID()),copy=new TypingCopy(db,'i','v');
    const t=EditorState.create({doc:'abc'}).update({changes:{from:1,to:2}});await copy.track(t);
    const [offer]=await db.offers(readable('abc'));assert.deepEqual(offer?.missing,[{start:1,removed:'b',inserted:''}]);
    await copy.track(t.state.update({changes:{from:2,insert:'d'}}));await db.discard(offer!);
    assert.equal((await db.offers(readable('abc'))).length,1);await db.close();
});

test('a missing item waits for an openable version before offering the user addition',async()=>{
    const db=store(crypto.randomUUID()),copy=new TypingCopy(db,'missing','v');
    const t=EditorState.create({doc:'original'}).update({changes:{from:8,insert:'!'}});await copy.track(t);
    assert.deepEqual(await db.offers(async()=>[]),[]);
    assert.deepEqual((await db.offers(readable('original')))[0]?.missing,[{start:8,removed:'',inserted:'!'}]);
    assert.deepEqual(await db.offers(readable('original!')),[]);
    await copy.track(t.state.update({changes:{from:9,insert:'?'}}));
    assert.deepEqual((await db.offers(readable('original!')))[0]?.missing,[{start:9,removed:'',inserted:'?'}]);
    await db.close();
});

test('attaching after a local edit retains earlier typing and reuses an equal reference',async()=>{
    const db=store(crypto.randomUUID()),bases:(string|undefined)[]=[];
    const copy=new TypingCopy({write:(d,b,recover)=>{bases.push(b);return db.write(d,b,recover)}},'late','v');
    const disk=EditorState.create({doc:'A\nB'}).doc;
    let state=EditorState.create({doc:'Ax\nB'});
    await copy.attach(disk,state.doc);
    assert.deepEqual((await db.offers(readable('A\nB')))[0]?.missing,[{start:1,removed:'',inserted:'x'}]);
    for(const insert of ['C','B']){
        const t=state.update({changes:{from:3,to:4,insert},annotations:Transaction.remote.of(true)});
        state=t.state;await copy.track(t);
    }
    await copy.track(state.update({changes:{from:2,insert:'y'}}));
    assert.deepEqual(bases,['A\nB',undefined]);await db.close();
});

async function alter(name:string,storeName:string,fn:(s:IDBObjectStore)=>void){
    await new Promise<void>((resolve,reject)=>{
        const r=indexedDB.open(name);
        r.onsuccess=()=>{const tx=r.result.transaction(storeName,'readwrite');fn(tx.objectStore(storeName));
            tx.oncomplete=()=>{r.result.close();resolve()};tx.onabort=()=>reject(tx.error)};
        r.onerror=()=>reject(r.error);
    });
}
test('a lost base and a malformed draft each expose their remaining data alongside healthy offers',async()=>{
    const name=crypto.randomUUID(),db=store(name);
    await db.write({session:'a',item:'damaged',incarnation:'v',text:'base + typing',change:1},'base');
    await db.write({session:'b',item:'healthy',incarnation:'v',text:'B!',change:1},'B');
    await alter(name,'bases',s=>s.delete('a'));
    await alter(name,'drafts',s=>s.put({text:'surviving fragment'},'c'));
    const rows=await db.offers(readable('B'));
    assert.deepEqual(rows.map(r=>r.session),['a','b','c']);
    assert.equal(rows[0]?.damaged?.text,'base + typing');assert.equal(rows[2]?.damaged?.text,'surviving fragment');
    assert.deepEqual(rows[0]?.damaged,{text:'base + typing'});
    assert.deepEqual(rows[1]?.missing,[{start:1,removed:'',inserted:'!'}]);
    assert.deepEqual(rows[2]?.damaged,{text:'surviving fragment'});
    assert.equal((await db.offers(async()=>[])).length,2);await db.close();
});
test('copying resumes in the same editor after another window upgrades the database',async()=>{
    const name=crypto.randomUUID(),db=store(name),copy=new TypingCopy(db,'i','v');
    const first=EditorState.create({doc:'a'}).update({changes:{from:1,insert:'b'}});await copy.track(first);
    await new Promise<void>((resolve,reject)=>{const r=indexedDB.open(name,2);
        r.onsuccess=()=>{r.result.close();resolve()};r.onerror=()=>reject(r.error)});
    await copy.track(first.state.update({changes:{from:2,insert:'c'}}));
    assert.deepEqual((await db.offers(readable('a')))[0]?.missing,[{start:1,removed:'',inserted:'bc'}]);
    await db.close();
});
test('a cached string or expired history entry cannot dispose of a typing offer',async()=>{
    const db=store(crypto.randomUUID());
    await db.write({session:'a',item:'i',incarnation:'v',text:'typed',change:1},'');
    // @ts-expect-error Raw cached history text is not an openable version.
    const cached=await db.offers(async()=>['typed']);assert.equal(cached.length,0);
    let opened=false;const expired={open:async()=>{opened=true;throw Error('pruned')}};
    assert.equal((await db.offers(async()=>[expired])).length,0);assert.ok(opened);
    assert.equal((await db.offers(readable(''))).length,1);
    assert.deepEqual(await db.offers(readable('typed')),[]);assert.deepEqual(await db.offers(async()=>[]),[]);
    await db.close();
});
test('incompatible storage after an upgrade reports that copying is unavailable',async()=>{
    const name=crypto.randomUUID(),errors:Error[]=[];
    const db=new TypingStore(name,indexedDB,e=>errors.push(e));
    const row={session:'s',change:1,text:'one',item:'i',incarnation:'v'};await db.write(row,'');
    await new Promise<void>((resolve,reject)=>{const r=indexedDB.open(name,2);
        r.onupgradeneeded=()=>r.result.deleteObjectStore('bases');
        r.onsuccess=()=>{r.result.close();resolve()};r.onerror=()=>reject(r.error)});
    await assert.rejects(db.write({...row,text:'two'},''));
    assert.match(errors[0]!.message,/Typing copies unavailable/);
    await db.close();
});

test('dismiss a damaged counterless row without dismissing newer surviving text',async()=>{
    const name=crypto.randomUUID(),db=store(name);
    await db.offers(async()=>[]);await alter(name,"drafts",s=>s.put({text:"first"},"bad"));
    const [first]=await db.offers(async()=>[]);
    await alter(name,'drafts',s=>s.put({text:'second'},'bad'));
    await db.discard(first!);
    const [second]=await db.offers(async()=>[]);
    assert.deepEqual(second?.damaged,{text:'second'});
    await db.discard(second!);assert.deepEqual(await db.offers(async()=>[]),[]);
    await db.close();
});
test('undoing the last local edit removes both rows immediately and the session can write again',async()=>{
    const name=crypto.randomUUID(),db=store(name),copy=new TypingCopy(db,'i','v');
    const first=EditorState.create({doc:'a'}).update({changes:{from:1,insert:'b'}});await copy.track(first);
    const undo=first.state.update({changes:{from:1,to:2}});await copy.track(undo);
    for(const nameOfStore of ['bases','drafts']){
        let count=-1;await alter(name,nameOfStore,s=>{const req=s.count();req.onsuccess=()=>{count=req.result}});
        assert.equal(count,0);
    }
    await copy.track(undo.state.update({changes:{from:1,insert:'c'}}));
    assert.deepEqual((await db.offers(readable('a')))[0]?.missing,[{start:1,removed:'',inserted:'c'}]);
    await db.close();
});
test('recovery clears an equal legacy base and draft even without an openable version',async()=>{
    const name=crypto.randomUUID(),db=store(name);
    const draft={session:'s',item:'i',incarnation:'v',change:1,text:'old!'};
    await db.write(draft,'old');await alter(name,'drafts',s=>s.put({...draft,text:'old'},'s'));
    assert.deepEqual(await db.offers(async()=>[]),[]);
    for(const nameOfStore of ['drafts','bases']){
        let count=-1;await alter(name,nameOfStore,s=>{const r=s.count();r.onsuccess=()=>{count=r.result}});
        assert.equal(count,0);
    }
    await db.close();
});

test('two healthy editor sessions for one note both offer their missing typing after restart', async () => {
    const name = crypto.randomUUID(), first = store(name);
    for (const text of ['A', 'B']) {
        const copy = new TypingCopy(first, 'note', 'life');
        await copy.track(EditorState.create({doc:'base'}).update({changes:{from:4,insert:text}}));
    }
    await first.close();
    const reopened = store(name);
    try {
        const offers = await reopened.offers(readable('base'));
        assert.equal(new Set(offers.map(o => o.session)).size, 2);
        assert.deepEqual(offers.map(o => o.missing[0]?.inserted).sort(), ['A', 'B']);
    } finally { await reopened.close(); }
});

test('quota refusal leaves the completed draft readable and the next edit writes again', async t => {
    const errors:Error[] = [], db = new TypingStore(crypto.randomUUID(), indexedDB, e => errors.push(e));
    t.after(() => db.close());
    const copy = new TypingCopy(db, 'note', 'life');
    const a = EditorState.create({doc:'base'}).update({changes:{from:4,insert:'A'}});
    await copy.track(a);
    const b = a.state.update({changes:{from:5,insert:'B'}});
    const fault = t.mock.method(IDBObjectStore.prototype, 'put', () => { throw new DOMException('Full', 'QuotaExceededError'); });
    await assert.rejects(copy.track(b), {name:'QuotaExceededError'});
    fault.mock.restore();
    assert.match(errors[0]!.message, /Typing copies unavailable/);
    const missing = async () => (await db.offers(readable('base')))[0]?.missing;
    assert.deepEqual(await missing(), [{start:4,removed:'',inserted:'A'}]);
    await copy.track(b.state.update({changes:{from:6,insert:'C'}}));
    assert.deepEqual(await missing(), [{start:4,removed:'',inserted:'ABC'}]);
});
