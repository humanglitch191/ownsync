import assert from 'node:assert/strict';
import test from 'node:test';
import { keepBoth } from '../../src/merge/attachments.ts';
import { Item } from '../../src/engine/item.ts';
import type { Adapter, Header, MergeStrategy, State } from '../../src/engine/item.ts';
type Blob<C> = Header & {
    payload: C | null; last?: Record<string,string>;
};
function rig<C>(value: C, kind: string, merge: MergeStrategy<C>, equal: (a: C, b: C) => boolean = Object.is) {
    const base: Blob<C> = { vault: 'v', item: '00000000000000000000000000000001', incarnation:'00000000000000000000000000000001', rev: 1, op: 'seed',
        epoch: 1, version: 1, path: 'p', deleted: false, kind, payload: value };
    let state: State<Blob<C>, C> = { base, pins: [], writer:'test-writer' };
    const sample = { value, generation: 0, diskGeneration: 0 };
    const adapter: Adapter<Blob<C>, C> = {
        sample: () => ({ ...sample }), alternatePath: (original, refused) => original + '-' + refused,
        prepare() { }, install(q) { if (sample.generation !== q.sample.generation)
            return 'changed'; sample.value = q.target; return 'installed'; }
    };
    const core = new Item('A', { read: () => state, transaction(fn) { const s = structuredClone(state); fn(s); state = s; } }, { epoch: () => 1, supports: () => true, canWrite: () => true, last:b=>b.last??{},open: b => b.payload ?? value, seal: (header, payload,last) => ({ ...header, payload,last }) }, adapter, merge, equal);
    return { core, base, sample, read: () => state };
}
test('attachment conflicts retain exact binary versions through the same protocol', () => {
    const base = Uint8Array.of(255, 0), mine = Uint8Array.of(254, 0), theirs = Uint8Array.of(253, 0);
    const d = rig(base, 'attachment', keepBoth<Uint8Array>, (a, b) => a.length === b.length && a.every((n, i) => n === b[i]));
    d.sample.value = mine;
    d.core.freeze();
    const op = d.core.enqueue()!.op;
    d.core.receive({ kind: 'refused', reason: 'rev', op, rev: 2, head: { ...d.base, rev: 2, op: 'B', payload: theirs } });
    d.core.freeze();
    const put = d.core.enqueue()!;
    assert.deepEqual(put.head.payload, mine);
    assert.deepEqual(put.keep.map(b => b.payload), [theirs, mine]);
});
test('a stale delete drops its intent and adopts unseen content', () => {
    const d = rig('Mon', 'note', (_b, m) => ({ value: m, hunks: [] }));
    d.core.retry({ path: null, deleted: true });
    d.core.freeze();
    const p = d.core.enqueue()!;
    d.core.receive({ kind: 'refused', op: p.op, reason: 'rev', rev: 2, head: { ...d.base, rev: 2, payload: 'New edit', op: 'B' } });
    d.core.dispatch();
    d.core.finish();
    assert.equal(d.read().notices?.find(n => n.type === 'delete-dropped')?.rev, 2);
    assert.equal(d.sample.value, 'New edit');
    assert.equal(d.core.enqueue(), undefined);
});
test('a store refusal leaves no exposed put or advanced base', () => {
    const d = rig('old', 'note', (_b, m) => ({ value: m, hunks: [] }));
    const core = new Item('A', { read: d.read, transaction(fn) { fn(structuredClone(d.read())); throw Error('full'); } }, { epoch: () => 1, supports: () => true, canWrite: () => true, last:b=>b.last??{},open: b => b.payload ?? '', seal: (h, payload,last) => ({ ...h, payload,last }) }, { sample: () => ({ value: 'new', generation: 1, diskGeneration: 0 }), alternatePath: () => '', prepare() { }, install: () => 'installed' }, (_b, m) => ({ value: m, hunks: [] }));
    assert.throws(() => core.freeze(), /full/);
    assert.equal(core.enqueue(), undefined);
    assert.equal(d.read().base.rev, 1);
});
test('a rename alone allows an older delete to retry from the renamed head', () => {
    const d = rig('known', 'note', (_b, m) => ({ value: m, hunks: [] }));
    d.core.retry({ path: null, deleted: true });
    d.core.freeze();
    const old = d.core.enqueue()!;
    const head = { ...d.base, rev: 2, op: 'rename', path: 'moved' };
    d.core.receive({ kind: 'refused', reason: 'rev', op: old.op, rev: 2, head });
    d.core.dispatch();
    d.core.finish();
    d.core.freeze();
    const retry = d.core.enqueue()!;
    assert.equal(retry.deleted, true);
    assert.equal(retry.expect, 2);
    assert.equal(d.read().notices?.length ?? 0, 0);
});
test('typing after the delete was sent revives from its accepted tombstone', () => {
    const d = rig('prior', 'note', (_b, m) => ({ value: m, hunks: [] }));
    d.core.retry({ path: null, deleted: true });
    d.core.freeze();
    const del = d.core.enqueue()!;
    d.sample.value = 'later';
    d.sample.generation++;
    d.core.receive({ kind: 'ok', op: del.op, rev: del.head.rev });
    d.core.dispatch();
    d.core.finish();
    d.core.freeze();
    const revived = d.core.enqueue()!;
    assert.equal(revived.deleted, false);
    assert.equal(revived.path, 'p');
    assert.equal(revived.head.payload, 'later');
    assert.equal(del.head.deleted,true);
    assert.equal(del.head.payload,null);
});
test('a pure offline rename leaves a remote deletion in place', () => {
    const d = rig('known', 'note', (_b, m) => ({ value: m, hunks: [] }));
    d.core.retry({ path: 'moved', deleted: false });
    d.core.freeze();
    const rename = d.core.enqueue()!;
    const head = { ...d.base, rev: 2, op: 'delete', path: null, deleted: true };
    d.core.receive({ kind: 'refused', reason: 'rev', op: rename.op, rev: 2, head });
    d.core.dispatch();
    d.core.finish();
    d.core.freeze();
    assert.equal(d.core.enqueue(), undefined);
    assert.equal(d.read().base.deleted, true);
});

test('a headless capacity refusal preserves the frozen put',()=>{
    const d=rig('base','note',(_b,m)=>({value:m,hunks:[]}));
    d.sample.value='durable';d.core.freeze();const p=d.core.enqueue()!;
    d.core.receive({kind:'refused',op:p.op,head:null,reason:'full'});
    assert.deepEqual(d.core.enqueue(),p);
    assert.equal(d.read().base.rev,1);
    d.core.receive({kind:'refused',op:p.op,head:null,reason:'rev'});
    assert.deepEqual(d.core.enqueue(),p);
});

test('a human replacement holds the prior revision and keeps unsent screen text through a refusal', () => {
    const d = rig('published', 'note', (_base, mine) => ({value: mine, hunks: []}));
    d.sample.value = 'private';
    assert.equal(d.core.replace('chosen', {...d.sample}, 'stale'), false);
    assert.equal(d.core.replace('chosen', {...d.sample}, d.base.op, [{rev: 1, n: 2}]), true);
    d.core.freeze();
    const put = d.core.enqueue()!;
    assert.equal(put.hold, true);
    assert.deepEqual(put.release, [{rev: 1, n: 2}]);
    assert.deepEqual(put.keep.map(k => k.payload), ['private']);
    d.core.receive({kind: 'refused', op: put.op, reason: 'full', head: null});
    d.core.dispatch();
    assert.equal(d.sample.value, 'private');
    assert.deepEqual(d.core.enqueue(), put);
    d.core.receive({kind: 'ok', op: put.op, rev: put.head.rev});
    assert.equal(d.core.enqueue()?.op,put.op, 'a bare OK leaves the private copy in the outbox');
    assert.ok(d.core.enqueue()?.keep.some(k=>k.payload==='private'));
    d.core.pull(put.head);
    d.core.dispatch();
    d.core.finish();
    assert.equal(d.sample.value, 'chosen');
    d.sample.value = 'ordinary';
    d.core.freeze();
    assert.equal(d.core.enqueue()!.hold, false);
    assert.deepEqual(d.core.enqueue()!.release, []);
});

test("an item cannot go back an epoch when the revision is higher",()=>{
    const d=rig("current","note",(_base,mine)=>({value:mine,hunks:[]}));
    for(const deleted of [false,true]){
        d.core.pull({...d.base,rev:2,epoch:0,deleted,payload:deleted?null:"earlier",op:"other"});
        assert.equal(d.read().base.op,d.base.op);assert.equal(d.read().base.deleted,false);
    }
});

test('confirmed outside bytes can be edited through consecutive closed saves', () => {
    const d = rig('original', 'note', (_base, mine) => ({value:mine,hunks:[]}));
    for (const text of ['saved outside', 'first closed edit', 'second closed edit']) {
        d.sample.value = text;
        d.core.startup(text);
        d.core.freeze();
        const put = d.core.enqueue()!;
        assert.equal(put.head.payload, text);
        assert.deepEqual(put.keep, []);
        d.core.receive({kind:'ok', op:put.op, rev:put.head.rev});
        d.core.dispatch();
        d.core.finish();
        assert.equal(!!d.read().dirty, false, 'confirmed disk bytes, even without an editor save report');
    }
});

test('an accepted clash is announced once on verified readback', () => {
    const d = rig('base', 'note', keepBoth<string>);
    d.sample.value='left';
    d.core.freeze();
    const first=d.core.enqueue()!;
    d.core.receive({kind:'refused',reason:'rev',op:first.op,head:{...d.base,op:'peer',rev:2,payload:'right'}});
    d.core.freeze();
    const clash=d.core.enqueue()!;
    assert.deepEqual(clash.keep.map(b=>b.payload), ['right','left']);
    d.core.receive({kind:'ok',op:clash.op,rev:clash.head.rev});
    assert.equal(d.read().notices?.length??0,0);
    d.core.pull(clash.head);
    d.core.pull(clash.head);
    assert.deepEqual(d.read().notices?.map(n=>[n.type,n.op,n.path]),[['clash',clash.op,clash.path]]);
    d.core.acknowledgeNotice(clash.op);
    d.core.startup('left');
    d.core.receive({kind:'ok',op:clash.op,rev:clash.head.rev});
    d.core.pull(clash.head);
    assert.deepEqual(d.read().notices,[]);
});

test('reopening confirms a peer edit installed before its disk-save report', () => {
    const d=rig('before','note',(_base,_mine,remote)=>({value:remote,hunks:[]}));
    d.core.pull({...d.base,rev:2,op:'peer',payload:'after'});
    d.core.dispatch();
    d.core.finish();
    assert.equal(d.read().dirty,true);
    d.core.startup('after');
    assert.equal(!!d.read().dirty,false);
});
