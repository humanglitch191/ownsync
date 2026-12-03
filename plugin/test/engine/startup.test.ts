import 'fake-indexeddb/auto';
import {mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {ClientDatabase} from '../../src/engine/client/database.ts';
import {LocalItem} from '../../src/engine/client/localItem.ts';
import {VaultClient,type VaultAdapter} from '../../src/engine/client/vault.ts';
import {OpenBudget,type Opened} from '../../src/engine/client/seal.ts';
import type {VaultKeys} from '../../src/keys';
import type {Adapter, WorkerLink} from '../../src/engine/item.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {Item} from '../../src/engine/item.ts';
import type {Header,State} from '../../src/engine/item.ts';
import {markdownStrategy} from '../../src/merge/markdown.ts';
import {conflictName} from '../../src/core/places';
type B=Header&{payload:string;last?:Record<string,string>};
for(const stage of ['accepted','unanswered','incoming'])for(const outside of [false,true]){
 test(stage+' before host autosave, outside edit '+outside,()=>{
    const base:B={vault:'v',item:'n',incarnation:'00000000000000000000000000000001',rev:1,epoch:1,op:'seed',version:1,kind:'note',path:'p',deleted:false,payload:'Mon at ten.'};
    let disk=base.payload,editor=disk,generation=0,head=base;
    let state:State<B,string>={base,pins:[],writer:'test-writer'};
    const store={read:()=>state,transaction(fn:(s:State<B,string>)=>void){const s=structuredClone(state);fn(s);state=s}};
    const boot=()=>new Item('A',store,{epoch:()=>1,canWrite:()=>true,supports:()=>true,last:b=>b.last??{},open:b=>b.payload,seal:(h,payload,last)=>({...h,payload:payload??'',last})},{
        sample:()=>({value:editor,disk,generation,diskGeneration:0}),alternatePath:()=>'',prepare(){},
        install(q){editor=q.target;generation++;return 'installed'}
    },markdownStrategy);
    let d=boot();
    // Optional hook makes the exact same workload executable on the old core.
    const start=()=> (d as typeof d & {startup?:(disk:string)=>void}).startup?.(disk);
    start();d.dispatch();d.finish();
    if(stage==='incoming'){
        head={...base,payload:'Tue at ten.',rev:2,op:'B'};d.pull(head);d.dispatch();d.finish();
    }else{
        editor='Tue at ten.';generation++;d.freeze();const p=d.enqueue()!;head=p.head;
        if(stage==='accepted'){d.receive({kind:'ok',op:p.op,rev:head.rev});d.dispatch();d.finish()}
    }
    if(outside)disk='Mon at noon.';
    editor=disk;generation=0;state=structuredClone(state);d=boot();start();
    if(outside)assert.ok(state.pins.some(p=>p.payload===disk));
    for(let n=0;n<5;n++){
        d.dispatch();d.finish();d.freeze();const p=d.enqueue();
        if(p){if(head.op!==p.op){assert.equal(p.expect,head.rev);head=p.head}d.receive({kind:'ok',op:p.op,rev:head.rev})}
        else d.pull(head);
    }
    const expected='Tue at ten.';
    assert.equal(head.payload,expected,'accepted text survives restart and ambiguous outside edits are kept');
    assert.equal(editor,expected);
 });
}

const oldText = 'old first line\nold last line';
const incomingText = 'new first line\nnew last line';
const tornText = 'new first line\nold last line';

for (const [ending, remaining] of [
    ['torn file', tornText], ['old file', oldText], ['new file', incomingText],
    ['missing file, old sample', undefined], ['missing file, incoming sample', undefined],
] as const) {
    test('quiet note restarts during incoming install: ' + ending, async t => {
        const dir = mkdtempSync(join(tmpdir(), 'ownsync-startup-'));
        const file = join(dir, 'note.md'), database = crypto.randomUUID();
        let db = new ClientDatabase(database);
        t.after(async () => { await db.close(); rmSync(dir, {recursive:true, force:true}); });
        writeFileSync(file, oldText);
        const base: B = {vault:'v', item:'n', incarnation:'inc', kind:'note', version:1,
            rev:1, epoch:1, op:'original', path:'note.md', deleted:false, payload:oldText};
        let head = {...base, rev:2, op:'incoming', payload:incomingText};
        let shown = oldText, generation = 0, interrupt = true;
        const adapter: Adapter<B,string> = {
            sample: () => ({value:shown, generation, diskGeneration:generation}),
            alternatePath: () => { throw Error('unexpected rename'); },
            prepare() {},
            install(q) {
                if (q.sample.generation !== generation) return 'changed';
                if (interrupt) {
                    if (remaining === undefined) unlinkSync(file);
                    else writeFileSync(file, remaining);
                    throw Error('write interrupted before installation report');
                }
                writeFileSync(file, q.target);
                shown = q.target; generation++;
                return 'installed';
            },
        };
        const link: WorkerLink<B,string> = {
            epoch:()=>1, canWrite:()=>true, supports:()=>true, last:b=>b.last??{},
            open:b=>b.payload, seal:(h,text,last)=>({...h,payload:text??'',last}),
        };
        const parts = {device:'A', initialBase:base, link, adapter, merge:markdownStrategy};
        let item = await LocalItem.open(db, parts, readFileSync(file,'utf8'));
        await item.diskSaved(oldText, item.captureDiskSave());
        assert.equal((await item.state()).dirty, false);
        await item.pull(head);
        await assert.rejects(item.dispatch(), /write interrupted/);
        assert.equal((await item.state()).intent?.installed, false);

        if (remaining === undefined) {
            // A cleanup unlink may be reported with the last old observation, or after
            // the host has observed the new bytes but before install was confirmed.
            if (ending === 'missing file, incoming sample') {
                shown = incomingText; generation++;
                await item.freeze();
                assert.equal(await item.enqueue(), undefined);
            }
            await item.retry({path:null, deleted:true});
            await item.freeze();
            assert.equal(await item.enqueue(), undefined, 'a cleanup unlink must never send a tombstone');
        }
        await db.close();
        db = new ClientDatabase(database);
        interrupt = false; generation = 0;
        if (remaining === undefined) {
            assert.throws(()=>readFileSync(file), {code:'ENOENT'});
            item = await LocalItem.open(db,parts,undefined);
            const saved = await item.state();
            assert.equal(saved.base.payload, incomingText);
            assert.equal(saved.base.deleted, false);
            assert.ok(saved.notices?.some(n => n.type === 'delete-dropped'));
            await item.dispatch(); await item.finish(); await item.freeze();
            assert.equal(readFileSync(file,'utf8'), incomingText);
            assert.equal(await item.enqueue(), undefined);
            return;
        }
        shown = readFileSync(file,'utf8');
        item = await LocalItem.open(db,parts,shown);
        const kept: string[] = [];
        for (let i=0;i<3;i++) {
            await item.dispatch(); await item.finish(); await item.freeze();
            const put = await item.enqueue();
            if (!put) break;
            assert.equal(put.head.payload, incomingText, 'a partial write must never be published as an edit');
            assert.equal(put.deleted,false);
            assert.equal(put.expect,head.rev);
            head=put.head;
            kept.push(...put.keep.map(b=>b.payload));
            await item.pull(head);
        }
        assert.equal(await item.enqueue(),undefined);
        assert.equal(head.payload,incomingText);
        assert.equal(readFileSync(file,'utf8'),incomingText);
        assert.deepEqual(kept,remaining===tornText?[tornText]:[]);
        if (remaining === incomingText) {
            // Once installation is confirmed a subsequent delete remains an ordinary delete.
            await item.retry({path:null, deleted:true});
            await item.freeze();
            assert.equal((await item.enqueue())?.deleted, true);
        }
    });
}

// Plan 019: the connection now opens before openKnown finishes, so an incoming
// frame can arrive for an item whose reconciliation is still mid-flight. The
// per-item serialize chains must order that frame behind the open, apply it
// exactly once, and leave one deduped session. Exactly-once is COUNTED, not
// inferred from final state: this database classifies the inbox row's writes
// (the durable inbox keys are prefix+"in/<item>/<seq>"; a bare '/in/' match
// would also catch the codec's "chunk/in/<n>" staging keys), and the client's
// openCurrent/adopt are watched with node:test mocks that keep the originals.
class InboxCountingDatabase extends ClientDatabase{
    inboxPuts=0;inboxRemovals=0;
    async update<T,R>(key:string,change:(old:T|undefined)=>{put?:T;remove?:true;result:R}):Promise<R>{
        if(!/\/in\/[^/]+\/\d+$/.test(key))return super.update<T,R>(key,change);
        return super.update<T,R>(key,old=>{
            const applied=change(old);
            if(applied.remove===true)this.inboxRemovals++;
            else if('put' in applied)this.inboxPuts++; // drain's read-through is neither
            return applied;
        });
    }
}
test('an incoming frame for an item mid-reconciliation lands once, behind its open', async t => {
    const key=randomBytes(32);
    const keys={vaultId:randomBytes(16),epoch:0,keyFor:()=>key,state:{}} as unknown as VaultKeys;
    const db=new InboxCountingDatabase(crypto.randomUUID());
    t.after(async()=>{await db.close()});
    const a=randomBytes(16).toString('hex'),b=randomBytes(16).toString('hex');
    const texts=new Map<string,string>(),problems:string[]=[];
    let enteredB!:()=>void;const inB=new Promise<void>(r=>enteredB=r);
    let resumeB!:()=>void;const gateB=new Promise<void>(r=>resumeB=r);
    const adapter:VaultAdapter={
        status(){},problem(_,e){problems.push(String(e))},
        async attach(h){
            if(h.item===b){enteredB();await gateB}
            return {disk:texts.get(h.item),adapter:{sample:()=>({value:texts.get(h.item)??'',generation:0,diskGeneration:0}),
                prepare(){},alternatePath:()=>h.path!,
                install(q){texts.set(h.item,String(q.target));return 'installed'}},
                merge:()=>assert.fail('unexpected merge')};
        }
    };
    const v=new VaultClient('',keys,db,adapter,'bench',new OpenBudget(100000));
    v.connection.send=()=>true;
    const seed=async(item:string,text:string)=>{
        const base:Opened={...v['initial'](item,randomBytes(16).toString('hex'),'note'),
            deleted:false,path:`note ${item.slice(0,4)}.md`,rev:1,op:randomBytes(16).toString('hex'),content:text};
        texts.set(item,text);
        await LocalItem.open(db,{device:'bench',initialBase:base,link:v['link'],
            adapter:{sample:()=>({value:texts.get(item)!,generation:0,diskGeneration:0}),prepare(){},
                install(q:{target:unknown}){texts.set(item,String(q.target));return 'installed' as const},
                alternatePath:()=>base.path!},merge:()=>assert.fail('unexpected merge')},text);
        return base;
    };
    await seed(a,'settled a');
    const baseB=await seed(b,'settled b');
    const opening=v.openKnown();
    const decoded=t.mock.method(v as unknown as {openCurrent(wire:unknown,slot:number,
        fetch:(id:string)=>Promise<Uint8Array>,owner?:symbol):Promise<Opened>},'openCurrent');
    const adopted=t.mock.method(v as unknown as {adopt(local:unknown,h:Opened,owner?:symbol):Promise<void>},'adopt');
    await inB; // openKnown is mid-flight inside b's chain.
    // The connection goes live the way the reordered start() allows, then a
    // frame for the half-opened item arrives.
    v['changeStatus']('connecting');
    v['changeStatus']('synced');
    const head={...baseB,rev:2,op:randomBytes(16).toString('hex'),content:'frame text'};
    await v['receive']({t:'item',rev:head.rev,seq:head.rev,at:0,...await v.codec.put({
        head,inc:baseB.incarnation,item:b,op:head.op,epoch:head.epoch,expect:head.rev-1,path:head.path,
        deleted:false,hold:false,keep:[],release:[],chunks:[]},()=>assert.fail('inline text'))});
    resumeB();
    await opening;
    await v.settled();
    assert.deepEqual(problems,[]);
    const local=await v.item(b),state=await local.state();
    assert.equal(state.base.rev,2);
    assert.equal(state.base.content,'frame text');
    assert.equal(local.missing,false);
    assert.equal(texts.get(b),'frame text');
    assert.equal(v['sessions'].size,2,'one session per item, never two for the raced open');
    assert.deepEqual(await db.keys(v['prefix']+'in/'),[],'the buffered frame is consumed exactly once');
    // The exactly-once counts across the whole gated-connection scenario: one
    // inbox write, one decode, one adoption, one removal.
    assert.equal(db.inboxPuts,1,'the frame is buffered durably once');
    assert.equal(decoded.mock.callCount(),1,'the sealed frame is decoded exactly once');
    assert.equal(adopted.mock.callCount(),1,'the frame is adopted onto the item exactly once');
    assert.equal(db.inboxRemovals,1,'the buffered frame is removed exactly once');
});

// The displaced-copy deadlock pin. serialize() chains by item id alone while
// stored rows key by (item, incarnation), so openKnown's displaced-copy lookup
// can meet its own outer chain: the conflict-named copy can be a SECOND
// INCARNATION of the same item id. The same-id read must stay inline in the
// already-held chain. If this test times out, the lookup re-entered serialize
// for the same item id and openKnown deadlocked on itself.
test('openKnown completes when the displaced copy is a second incarnation of the same item id',{timeout:30000}, async t => {
    const key=randomBytes(32);
    const keys={vaultId:randomBytes(16),epoch:0,keyFor:()=>key,state:{}} as unknown as VaultKeys;
    const db=new ClientDatabase(crypto.randomUUID());
    t.after(async()=>{await db.close()});
    const item='ab'.repeat(16),inc1='11'.repeat(16),inc2='22'.repeat(16);
    const disk=new Map<string,string>(),problems:string[]=[];
    const adapter:VaultAdapter={
        status(){},problem(_,e){problems.push(String(e))},
        async attach(h){
            const text=disk.get(h.incarnation);
            return {disk:text,adapter:{sample:()=>({value:text??'',generation:0,diskGeneration:0}),
                prepare(){},alternatePath:()=>h.path!,
                install(q){disk.set(h.incarnation,String(q.target));return 'installed'}},
                merge:()=>assert.fail('unexpected merge')};
        }
    };
    const v=new VaultClient('',keys,db,adapter,'bench',new OpenBudget(100000));
    v.connection.send=()=>true;
    const content='moved head text',path='Moved.md',conflict=conflictName(path,item);
    const base=(inc:string,at:string):Opened=>({...v['initial'](item,inc,'note'),
        deleted:false,path:at,rev:1,op:randomBytes(16).toString('hex'),content});
    const rowKey=(inc:string)=>'item/'+JSON.stringify([v.codec.vault,item,inc]);
    // The live head at the original path is gone from disk; the displaced copy
    // at the conflict name is a second incarnation of the SAME item, present.
    await db.update(rowKey(inc1),()=>({put:{base:base(inc1,path),pins:[],writer:'bench'},result:undefined}));
    await db.update(rowKey(inc2),()=>({put:{base:base(inc2,conflict),pins:[],writer:'bench'},result:undefined}));
    disk.set(inc2,content);
    await v.openKnown(); // the pin: this call must complete
    assert.deepEqual(problems,[]);
    assert.equal(v['sessions'].size,2,'both incarnations opened, one session each');
    const head=await v['storedItem'](item,rowKey(inc1));
    assert.ok(head);
    assert.equal(head.missing,false,'the matching copy brought the head back');
    // The bring-back is an intent until the head's own dispatch installs it;
    // publish routes by the last-opened incarnation, so drive the head directly.
    await head.dispatch();await head.finish();
    assert.equal(disk.get(inc1),content);
    assert.equal(disk.get(inc2),content);
});
