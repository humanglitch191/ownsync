import 'fake-indexeddb/auto';
import {mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ClientDatabase} from '../../src/engine/client/database.ts';
import {LocalItem} from '../../src/engine/client/localItem.ts';
import type {Adapter, WorkerLink} from '../../src/engine/item.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import {Item} from '../../src/engine/item.ts';
import type {Header,State} from '../../src/engine/item.ts';
import {markdownStrategy} from '../../src/merge/markdown.ts';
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
