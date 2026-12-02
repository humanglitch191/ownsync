// Probes of the move against the real planner, recoverySaves and engine Item.
// Nothing here changes product code.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import {ItemSeal,OpenBudget} from '../../src/engine/client/seal.ts';
import {MoveCuts,moveSnapshot} from '../../src/import/moveSource.ts';
import {planNote} from '../../src/import/note';
import {openDevice} from '../../src/import/store';
import {noteText,combinedState} from '../../src/import/yState.ts';
import { readFileSync } from 'node:fs';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { replayRecords } from '../../src/import/returnDevice.ts';
import { recoverySaves } from '../../src/import/recoverySaves.ts';
import { ClientDatabase } from '../../src/engine/client/database.ts';
import { Item, type State } from '../../src/engine/item.ts';
import { markdownStrategy } from '../../src/merge/markdown.ts';

const fixture = JSON.parse(readFileSync(new URL('./f7ee410.json', import.meta.url), 'utf8'), (_key, v) =>
    v && typeof v === 'object' && '$bytes' in v ? Uint8Array.from(Buffer.from(v.$bytes, 'base64')) : v);
const id = '11'.repeat(16), file = '22'.repeat(16);
const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
const enc = new TextEncoder();

async function legacy(label: string,extra:(store:IDBObjectStore)=>void=()=>{}) {
    const factory = new IDBFactory(), req = factory.open('ownsync:test', 1);
    req.onupgradeneeded = () => {
        const kv = req.result.createObjectStore('kv');
        for (const [key, value] of fixture[label]) kv.add(value, key);
        kv.put(true, 'table/migrated');extra(kv);
    };
    await new Promise<void>((ok, fail) => { req.onsuccess = () => { req.result.close(); ok() }; req.onerror = () => fail(req.error) });
    return factory;
}
function source(factory: IDBFactory, disk: Map<string, string>, editors: { view: string; path: string; text: string }[] = []) {
    const stat = async (p: string) => disk.has(p) ? { path: p, size: enc.encode(disk.get(p)!).length, mtime: 1 } : undefined;
    return {
        factory, vaultId: 'test', historyId: undefined, naming: { first: new Uint8Array(32), vault: new Uint8Array(16) },
        files: { stat, list: async () => (await Promise.all([...disk.keys()].map(stat))).map(s => s!), readBinary: async (p: string) => enc.encode(disk.get(p)!) },
        editors: () => editors, async *privateFiles() { },
    };
}
function saves() {
    const db = new ClientDatabase('probe-' + crypto.randomUUID());
    const keys = { keyFor: () => new Uint8Array(32).fill(7), vaultId: new Uint8Array(16), me: { id: new Uint8Array(16) } } as never;
    const codec = { vault: 'ab'.repeat(16), stageAttachment: async (b: Uint8Array) => ({ hash: 'h' + b.length, size: b.length, chunks: [] }) } as never;
    const seeds = async () => {
        const out: State<any, any>[] = [];
        for (const key of await db.keys('item/')) out.push(await db.update<State<any, any>, State<any, any>>(key, row => ({ result: row! })));
        return out;
    };
    return { submit: recoverySaves(db, codec, 0, keys), seeds };
}
const cut = (state: Uint8Array, deleted: number | null = null) => new Map([[id, {
    kind: 'note' as const, inc: 'aa'.repeat(16), op: 'bb'.repeat(16), state: b64(state),
    row: { kind: 'note' as const, id, file, path: 'Plan.md', seq: 1, deleted },
}]]);
// The session opens an item with the file as read now; a closed note samples the file.
function open(seed: State<any, any>, fileNow: string | undefined) {
    let state = structuredClone(seed), shown = fileNow ?? '';
    const store = { read: () => state, transaction(fn: (s: State<any, any>) => void) { const s = structuredClone(state); fn(s); state = s } };
    const item = new Item<any, any>('returning', store,
        { epoch: () => 0, canWrite: () => true, supports: () => true, last: (b: any) => b.last ?? {}, open: (b: any) => b.content ?? '', seal: (h: any, content: any, last: any) => ({ ...h, content, last }) },
        { sample: () => ({ value: shown, generation: 0, diskGeneration: 0 }), alternatePath: () => 'alt.md', prepare() { }, install(q: any) { shown = q.target; return 'installed' as const } },
        markdownStrategy);
    item.startup(fileNow);
    for (let i = 0; i < 3; i++) { item.dispatch(); item.finish() }
    item.freeze();
    return { item, put: item.enqueue(), get state() { return state }, get shown() { return shown } };
}

test('R0 control: behind device, file untouched: newer text is installed and nothing is sent', async () => {
    const disk = new Map([['Plan.md', 'Plan']]), s = saves();
    await replayRecords(source(await legacy('behind'), disk), cut(fixture.cut), s.submit);
    const [seed] = await s.seeds(), run = open(seed!, 'Plan');
    assert.equal(run.shown, 'Plan plus paragraph'); assert.equal(run.put, undefined);
});

test('R1: behind device, the note is edited between the replay and the engine start', async () => {
    const disk = new Map([['Plan.md', 'Plan']]), s = saves();
    await replayRecords(source(await legacy('behind'), disk), cut(fixture.cut), s.submit);
    const [seed] = await s.seeds();
    // The person types "My " while the return is still running; Obsidian saves the file.
    const run = open(seed!, 'My Plan');
    assert.equal(run.put?.head.content,'Plan plus paragraph');
    assert.deepEqual(run.put?.keep.map(k=>k.content),['My Plan']);
});

test('R2: a return interrupted after its seeds were stored, the note edited, the return tried again', async () => {
    const disk = new Map([['Plan.md', 'Plan']]), s = saves(), factory = await legacy('behind');
    await replayRecords(source(factory, disk), cut(fixture.cut), s.submit);   // then "done" fails / the app is closed
    disk.set('Plan.md', 'My Plan');
    await replayRecords(source(factory,disk),cut(fixture.cut),s.submit);
    await replayRecords(source(factory,disk),cut(fixture.cut),s.submit);
    const [recovered]=await s.seeds();
    assert.equal(recovered!.mine,'My Plan plus paragraph');
});

test('R3: the "unlisted" path on a device with nothing private (lost "done" answer, or marked gone)', async () => {
    for (const label of ['behind', 'landed']) {
        const text = label === 'behind' ? 'Plan' : 'Plan plus paragraph';
        const disk = new Map([['Plan.md', text]]), s = saves();
        await replayRecords(source(await legacy(label), disk), new Map(), s.submit, false);
        const seeds = await s.seeds();
        assert.equal(seeds.length,0);
    }
});

test('R4: a deletion recorded offline on the returning device, the note edited elsewhere before the move', async () => {
    const disk = new Map<string, string>(), s = saves();     // the file is gone here: the person deleted it
    await replayRecords(source(await legacy('recordedDelete'), disk), cut(fixture.cut), s.submit);
    const [seed] = await s.seeds(), run = open(seed!, undefined);
    assert.equal(seed!.placement!.shown,'Plan');assert.equal(seed!.placement!.basis,undefined);assert.notEqual(run.put?.deleted,true);
});

test('R5: typing on the moving device between the final check and the replay (cut equals its own state)', async () => {
    const disk = new Map([['Plan.md', 'Plan plus paragraph and a late word']]), s = saves();
    await replayRecords(source(await legacy('landed'), disk), cut(fixture.cut), s.submit);
    const [seed] = await s.seeds(), run = open(seed!, 'Plan plus paragraph and a late word');
    assert.equal(seed!.dirty??false,false);assert.equal(run.put?.head.content,'Plan plus paragraph and a late word');
    run.item.receive({kind:'ok',op:run.put!.op,rev:run.put!.head.rev});
    assert.equal(run.state.dirty??false,false);
    const next=open(run.state,'another closed edit');
    assert.equal(next.put?.head.content,'another closed edit');assert.deepEqual(next.put?.keep,[]);
});

test('R6: held text and an unsaved editor on a behind device', async () => {
    const disk = new Map([['Plan.md', 'Plan']]), s = saves();
    await replayRecords(source(await legacy('behind'), disk, [{ view: 'v1', path: 'Plan.md', text: 'Plan typed, not saved' }]), cut(fixture.cut), s.submit);
    const [seed] = await s.seeds();
    assert.ok(seed!.pins.some(p=>p.content==='Plan typed, not saved'));
});

test('R7: a returning phone that never fetched an attachment (attachments off, or over its limit)', async () => {
    const rows = fixture.attachmentAccepted.filter(([k]: [string]) => k.startsWith('table/latest/'));   // what live probe 3 found on the phone: the row only
    const factory = new IDBFactory(), req = factory.open('ownsync:test', 1);
    req.onupgradeneeded = () => { const kv = req.result.createObjectStore('kv'); for (const [k, v] of rows) kv.add(v, k); kv.put(true, 'table/migrated') };
    await new Promise<void>((ok, fail) => { req.onsuccess = () => { req.result.close(); ok() }; req.onerror = () => fail(req.error) });
    const row = rows[0][1], s = saves();
    await replayRecords(source(factory, new Map()), new Map([[row.file, { kind: 'attachment' as const, inc: 'aa'.repeat(16), op: 'bb'.repeat(16), hash: 'cc'.repeat(32), row }]]), s.submit);
    assert.equal((await s.seeds()).length,0);
});

const raw=new Uint8Array(32).fill(7),vault=new Uint8Array(16);
async function snapshot(label:string,epoch:number,delta?:Uint8Array,change?:(store:IDBObjectStore)=>void){
    const factory=await legacy(label,kv=>{
        kv.put({cursor:1,synced:true,nextOut:2},'meta');kv.put({cursor:1},'table/meta');
        kv.put({noteAuthority:true},'table/note-meta');change?.(kv);
    });
    const port=source(factory,new Map([['Plan.md','private disk text']]));
    const keys={vaultId:vault,epoch,keyFor:()=>raw,me:{id:vault},state:{head:{number:0,epoch}}} as never;
    const seal=new ItemSeal(keys,{read:async()=>undefined,write:async()=>{}},new OpenBudget(48*2**20));
    const pos={docs:1,files:1,membership:1},cuts=new MoveCuts(keys,1,epoch);
    const snap=await moveSnapshot(port,keys,seal,cuts,pos,async()=>undefined,
        delta?{start:pos,delta:{rows:new Map(),states:new Map([[id,delta]])}}:undefined);
    const sealed=await snap.items.get(id)!.seal(1,'aa'.repeat(16));
    const record=sealed.record!;
    assert.equal(record.kind,'note');
    return {factory,port,record,state:Uint8Array.from(Buffer.from(record.state,'base64'))};
}
async function planner(factory:IDBFactory,state:Uint8Array,deleted=false,text='Plan',deletion:{snapshot?:string;vector?:string}={}){
    const db=await openDevice(factory,'test');
    try{return planNote(await db.note(id),{kind:'text',text},{id,file,path:'Plan.md',deleted,state,...deletion})}finally{db.close()}
}

test('mover publishes its merged body once, including across rotation, and revives queued text on a frozen deletion',async()=>{
    for(const epoch of [0,1]){
        const a=await snapshot('typed',epoch);
        const db=await openDevice(a.factory,'test');
        const n=await db.note(id);db.close();
        const complete=combinedState([n.body!,...n.queue.map(q=>q.data)]).state;
        const merged=combinedState([complete,fixture.cut]).state;
        const b=await snapshot('typed',epoch,merged);
        assert.equal(noteText(b.state),'My Plan plus paragraph');
        assert.equal((await planner(b.factory,b.state)).action.kind,'none');
        const peer=await legacy('landed');
        assert.equal((await planner(peer,b.state,false,'Plan plus paragraph')).action.kind,'none');
        const livePeer=await legacy('typed',kv=>kv.put(merged,'state:'+id));
        assert.equal((await planner(livePeer,b.state)).action.kind,'none');
        const oldWish=fixture.recordedDelete.find(([k]:[string])=>k.startsWith('table/note-state/'))[1].change;
        const deleted=await planner(b.factory,b.state,true,'Plan',oldWish);
        assert.deepEqual(deleted.action,{kind:'edit',base:'My Plan plus paragraph',text:'My Plan plus paragraph',revive:true});
        const clean=await snapshot('landed',epoch);assert.equal(noteText(clean.state),'Plan plus paragraph');
        assert.equal((await planner(b.factory,b.state)).source.queue.length,1);
    }
});

test('an outbox edit absent from the local body becomes an ordinary edit after publication',async()=>{
    const a=await snapshot('typed',0,undefined,kv=>kv.put(fixture.base,'state:'+id));
    assert.equal(noteText(a.state),'Plan');
    const r=await planner(a.factory,a.state);
    assert.deepEqual(r.action,{kind:'edit',base:'Plan',text:'My Plan',revive:false});
});
test('concurrent edits within one word survive in released Yjs order exactly once',async()=>{
    const local=new Y.Doc(),peer=new Y.Doc();
    try{
        for(const d of [local,peer])Y.applyUpdate(d,fixture.base);
        local.getText('t').insert(2,'mine');peer.getText('t').insert(2,'peer');
        const mine=Y.encodeStateAsUpdate(local),theirs=Y.encodeStateAsUpdate(peer);
        const both=combinedState([mine,theirs]).state;
        const s=await snapshot('typed',0,both,kv=>{kv.put(mine,'state:'+id);kv.put({doc:id,kind:'update',data:mine},'out:1')});
        Y.applyUpdate(peer,mine);
        assert.equal(noteText(s.state),peer.getText('t').toString());
        assert.equal(noteText(s.state).split('mine').length,2);assert.equal(noteText(s.state).split('peer').length,2);
        assert.equal((await planner(s.factory,s.state)).action.kind,'none');
    }finally{local.destroy();peer.destroy()}
});
test('a note exceeding the released single-envelope limit seals through the move in parts',async()=>{
    const d=new Y.Doc();
    try{
        Y.applyUpdate(d,fixture.base);d.getText('t').insert(4,'x'.repeat(4*2**20));
        const bytes=Y.encodeStateAsUpdate(d);assert.ok(bytes.length>4*2**20);
        const a=await snapshot('typed',0,undefined,kv=>{kv.put(bytes,'state:'+id);kv.put({doc:id,kind:'update',data:bytes},'out:1')});
        assert.equal(noteText(a.state),d.getText('t').toString());
    }finally{d.destroy()}
});

test('unlisted retries stop on a record whose writer is not this move',async()=>{
    const factory=await legacy('behind'), local=source(factory,new Map([['Plan.md','Plan']]));
    const db=new ClientDatabase('foreign-'+crypto.randomUUID());
    const keys={keyFor:()=>raw,vaultId:vault,me:{id:vault}} as never;
    const submit=recoverySaves(db,{vault:'ab'.repeat(16)} as never,0,keys,1);
    await replayRecords(local,cut(fixture.cut),submit);
    const [key]=await db.keys('item/');
    await db.update<State<any,any>,void>(key!,row=>({put:{...row!,writer:'someone else'},result:undefined}));
    await assert.rejects(submit.priorSeeds(),/cannot be identified/);
    await assert.rejects(replayRecords(local,cut(fixture.cut),submit),/cannot be identified/);
});
test('a held sentence is private when the local disk still agrees with the frozen note',async()=>{
    const s=saves(),factory=await legacy('behind',kv=>{
        const [key,entry]=fixture.behind.find(([key]:[string])=>key.startsWith('table/note-state/'));
        kv.put({...entry,held:true,heldText:'held sentence'},key);
    });
    await replayRecords(source(factory,new Map([['Plan.md','Plan']])),cut(fixture.base),s.submit);
    const [row]=await s.seeds();assert.ok(row!.pins.some(p=>p.content==='held sentence'));
});
test('a stale binary deletion leaves the newer attachment for installation',async()=>{
    const rows=fixture.attachmentAccepted, [key,row]=rows.find(([k]:[string])=>k.startsWith('table/latest/'));
    const factory=await legacy('attachmentAccepted',kv=>{
        kv.put({path:row.path,removed:true,base:{path:row.path,bytes:{h:'older'}}},'table/local/'+row.file);
    });
    assert.ok(key);
    const s=saves();
    await replayRecords(source(factory,new Map()),new Map([[row.file,{kind:'attachment',inc:'aa'.repeat(16),op:'bb'.repeat(16),hash:'cc'.repeat(32),row}]]),s.submit);
    const [record]=await s.seeds();assert.equal(record!.placement,undefined);
    assert.equal(record!.notices![0]!.type,'delete-dropped');assert.equal(record!.intent!.installed,false);
});

test('deletion includes a live edit even when the outbox still awaits its answer',async()=>{
    const a=await snapshot('typed',0),entry=await planner(a.factory,a.state);
    const state=entry.state!,doc=new Y.Doc();
    try{
        Y.applyUpdate(doc,state);
        const deletion={snapshot:b64(Y.encodeSnapshot(Y.snapshot(doc)))};
        const record=Array.from(cut(state,1).values())[0]!;
        Object.assign(record.row,deletion);
        const s=saves();await replayRecords(source(a.factory,new Map([['Plan.md','Plan']])),new Map([[id,record]]),s.submit);
        const [row]=await s.seeds();assert.equal(row!.placement,undefined);assert.equal(row!.mine,undefined);
        const outsider=fixture.recordedDelete.find(([k]:[string])=>k.startsWith('table/note-state/'))[1].change;
        Object.assign(record.row,{snapshot:outsider.snapshot});
        const saved=saves();await replayRecords(source(a.factory,new Map([['Plan.md','Plan']])),new Map([[id,record]]),saved.submit);
        const [revived]=await saved.seeds();assert.equal(revived!.placement?.revival,true);
        const run=open(revived!,'Plan');assert.equal(run.put!.deleted,false);assert.equal(run.put!.head.content,'My Plan');
        run.item.receive({kind:'ok',op:run.put!.op,rev:run.put!.head.rev});
        assert.ok(run.state.notices?.some(n=>n.type==='restored'));
        const later=await legacy('typed',kv=>{
            const [k,n]=fixture.typed.find(([k]:[string])=>k.startsWith('table/note-state/'));
            kv.put({...n,change:{t:'del',path:'Plan.md',...deletion}},k);
        });
        const absent=saves();await replayRecords(source(later,new Map()),new Map([[id,record]]),absent.submit);
        assert.equal((await absent.seeds())[0]!.placement,undefined);
    }finally{doc.destroy()}
});
test('a legacy deletion vector cannot adjudicate a queued deletion-only edit',async()=>{
    const a=await snapshot('localDeleteSet',0);
    const db=await openDevice(a.factory,'test'),n=await db.note(id);db.close();
    const state=combinedState([n.body!,...n.queue.map(q=>q.data)]).state;
    const record=Array.from(cut(state,1).values())[0]!;
    Object.assign(record.row,{vector:b64(Y.encodeStateVectorFromUpdate(state))});
    const s=saves();await replayRecords(source(a.factory,new Map([['Plan.md','Plan']])),new Map([[id,record]]),s.submit);
    const [row]=await s.seeds();
    assert.equal(row!.placement,undefined);assert.ok(row!.pins.some(pin=>pin.content===noteText(state)));
});

for(const scenario of ['settled','case-folded','restored'] as const)
test('replay separates a tombstone from a reused path: '+scenario, async()=>{
    const oldPath='Plan.md',path=scenario==='settled'?oldPath:'plan.md', replacementId='33'.repeat(16), replacementFile='44'.repeat(16);
    const replacementText='Replacement on the same path', doc=new Y.Doc();
    doc.getText('t').insert(0,replacementText);
    const replacementBody=Y.encodeStateAsUpdate(doc);doc.destroy();
    const oldDoc=new Y.Doc();
    Y.applyUpdate(oldDoc,fixture.base);
    const deletion=b64(Y.encodeSnapshot(Y.snapshot(oldDoc)));oldDoc.destroy();
    const records=cut(fixture.base,2);
    const old=records.get(id)!;
    old.row={...old.row,snapshot:deletion} as typeof old.row;
    const replacement={...old,op:'cc'.repeat(16),state:b64(replacementBody),
        row:{kind:'note' as const,id:replacementId,file:replacementFile,path,seq:3,deleted:null}};
    records.set(replacementId,replacement);
    const disk=new Map([[path,replacementText]]);
    const factory=await legacy('behind',kv=>{
        const entry=fixture.behind.find(([k]:[string])=>k==='table/note-state/'+id)[1];
        // f7ee410 retains the acknowledged tombstone row and the old basePath.
        const {diskPath,...deletedEntry}=entry;
        kv.put({...deletedEntry,basePath:path,row:old.row,...(scenario==='restored'?{change:{t:'restore',path,base:old.row.seq}}:{})},'table/note-state/'+id);
        kv.put(fixture.base,'state:'+id);
        kv.put({...entry,diskPath:path,basePath:path,id:replacementId,file:replacementFile,row:replacement.row,baseState:replacementBody,
            baseStat:undefined},'table/note-state/'+replacementId);
        kv.put(replacementBody,'state:'+replacementId);
    });
    const s=saves();
    await replayRecords(source(factory,disk),records,s.submit);
    const seeds=await s.seeds();
    assert.equal(seeds.length,2);
    const tombstone=seeds.find(row=>row.base.item===id)!;
    assert.equal(tombstone.base.deleted,true);
    assert.equal(tombstone.base.path,oldPath);
    assert.equal(tombstone.textBeforeDelete,'Plan');
    assert.equal(tombstone.disk,undefined,'the reused disk file was never read as the old note');
    assert.equal(tombstone.mine,undefined);
    assert.equal(tombstone.placement,undefined);
    assert.equal(tombstone.intent,undefined);
    assert.equal(tombstone.previousPath,undefined);
    assert.deepEqual(tombstone.pins.map(pin=>pin.content),scenario==='restored'?['Plan']:[]);
    if(scenario!=='restored')assert.equal(open(tombstone,undefined).put,undefined);
    const live=seeds.find(row=>row.base.item===replacementId)!;
    assert.equal(live.base.path,path);
    assert.equal(live.base.deleted,false);
    assert.equal(live.base.content,replacementText);
    assert.equal(open(live,replacementText).shown,replacementText);
    assert.equal(disk.get(path),replacementText);
});
