import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import 'fake-indexeddb/auto';
import { IDBFactory, IDBDatabase } from 'fake-indexeddb';
import { openDevice, openHistory } from '../../src/import/store';
import { planNote } from '../../src/import/note';
import { planAttachment, verifyAttachment } from '../../src/import/attachment';

const fixture = JSON.parse(readFileSync(new URL('./f7ee410.json', import.meta.url), 'utf8'), (_key, v) =>
    v && typeof v === 'object' && '$bytes' in v ? Uint8Array.from(Buffer.from(v.$bytes, 'base64')) : v);
const id = '11'.repeat(16);
async function device(label: string) {
    const factory = new IDBFactory(), req = factory.open('ownsync:test', 1);
    req.onupgradeneeded = () => {
        const kv = req.result.createObjectStore('kv');
        for (const [key, value] of fixture[label]) kv.add(value, key);
    };
    await new Promise<void>((ok, fail) => { req.onsuccess = () => { req.result.close(); ok() }; req.onerror = () => fail(req.error) });
    return { factory, reader: await openDevice(factory, 'test') };
}
const disk = (text: string) => ({ kind: 'text' as const, text });
test('Plan on disk contributes zero edits after Plan plus paragraph reached the database', async () => {
    const { reader } = await device('incoming');
    try {
        const note = await reader.note(id);
        const result = await planNote(note, disk('Plan'), { id, state: fixture.cut, file: note.entry!.file, path: 'Plan.md', deleted: false });
        assert.equal(result.confirmed, 'Plan');
        assert.equal(result.localText, 'Plan plus paragraph');
        assert.equal(result.fileEdit, 'none');
        assert.equal(result.proof, 'caught up');
        assert.deepEqual(result.action, { kind: 'none' });
    } finally { reader.close() }
});

const mapped = (state: Uint8Array) => ({ id, file: '22'.repeat(16), state, path: 'Plan.md', deleted: false });
const missing = { kind: 'missing' as const };
async function inspect(label: string, observation: Parameters<typeof planNote>[1], cut: Parameters<typeof planNote>[2],
    editors: string[] = []) {
    const { reader } = await device(label);
    try {
        const catalog = await reader.catalog();
        assert.equal(catalog.noteIds.length, 1);
        return planNote(await reader.note(catalog.noteIds[0]!), observation, cut, editors);
    } finally { reader.close() }
}
for (const [label, file] of [['beforeIntent', 'Plan'], ['incoming', 'Plan plus paragraph'], ['landed', 'Plan plus paragraph']] as const) {
    test('kill at ' + label + ' leaves the accepted paragraph intact', async () => {
        const r = await inspect(label, disk(file), mapped(fixture.cut));
        assert.deepEqual(r.action, { kind: 'none' });
        assert.equal(r.fileEdit, 'none');
        assert.equal(r.localText, 'Plan plus paragraph');
    });
}
test('typing persisted only in the database is an edit against cutover text, even if disk is absent', async () => {
    for (const file of [missing, disk('Plan')]) {
        const r = await inspect('typed', file, mapped(fixture.base));
        assert.equal(r.proof, 'caught up');
        assert.equal(r.source.queue.length, 1);
        assert.deepEqual(r.action, { kind: 'edit', base: 'Plan', text: 'My Plan', revive: false });
    }
});
test('two diverged 0.2.6 devices and a third behind contribute only their own changes', async () => {
    const other = await inspect('landed', disk('Plan plus paragraph'), mapped(fixture.cut));
    const cut = mapped(other.state!);
    const local = await inspect('diverged', disk('Plan'), cut);
    assert.equal(local.proof, 'behind');
    assert.deepEqual(local.action, { kind: 'edit', base: 'Plan plus paragraph', text: 'My Plan plus paragraph', revive: false });
    const behind = await inspect('behind', disk('Plan'), cut);
    assert.equal(behind.proof, 'behind');
    assert.equal(behind.action.kind, 'none');
});
test('equal state vectors with different delete sets do not certify catch-up', async () => {
    const r = await inspect('localDeleteSet', disk('Plan'), mapped(fixture.deleteCut));
    assert.equal(r.proof, 'behind');
    assert.deepEqual(r.action, { kind: 'edit', base: 'Pla', text: 'la', revive: false });
});
test('a previously received operation absent from the cut and the local queue prevents behind replay', async () => {
    const r = await inspect('unrelated', disk('Plan'), mapped(fixture.cut));
    assert.equal(r.proof, 'unproven');
    assert.equal(r.action.kind, 'no provable base: clash copy');
    if (r.action.kind === 'no provable base: clash copy') assert.ok(r.action.texts.includes('unaccounted Plan'));
});
test('file difference uses confirmed text and revives a deleted cut when it adds typing', async () => {
    const r = await inspect('behind', disk('Changed plan'), { ...mapped(fixture.base), deleted: true });
    assert.equal(r.fileEdit, 'changed');
    assert.deepEqual(r.action, { kind: 'edit', base: 'Plan', text: 'Changed plan', revive: true });
});
test('a third file value during an unfinished write, and different editor views, all stay recoverable', async () => {
    const r = await inspect('incoming', disk('outside edit'), mapped(fixture.cut), ['unsaved 1', 'unsaved 2']);
    assert.equal(r.action.kind, 'no provable base: clash copy');
    if (r.action.kind === 'no provable base: clash copy')
        for (const text of ['unsaved 1', 'unsaved 2', 'Plan plus paragraph', 'outside edit']) assert.ok(r.action.texts.includes(text));
});
test('missing, unreadable, malformed and mismatched cut evidence never authorize a replacement', async () => {
    for (const cut of [undefined, null, { ...mapped(fixture.base), id: 'elsewhere' }, { ...mapped(fixture.base), file: 'elsewhere' },
        mapped(Uint8Array.of(255))]) {
        const r = await inspect('typed', disk('Plan'), cut);
        assert.equal(r.action.kind, 'no provable base: clash copy');
        assert.equal(r.localText, 'My Plan');
    }
    assert.equal((await inspect('behind', { kind: 'unreadable' }, mapped(fixture.base))).action.kind, 'no provable base: clash copy');
});
test('only a witnessed creation and verified map absence make a create', async () => {
    const r = await inspect('creation', disk('Private'), null);
    assert.deepEqual(r.action, { kind: 'create', path: 'Plan.md', text: 'Private' });
    assert.equal((await inspect('creation', disk('Private'), undefined)).action.kind, 'no provable base: clash copy');
});
test('rename is relative to cutover placement, including already landed and concurrent renames', async () => {
    const check = async (path: string) => (await inspect('rename', disk('Plan'), { ...mapped(fixture.base), path })).placementPlan;
    assert.deepEqual(await check('Plan.md'), { kind: 'rename', from: 'Plan.md', to: 'New.md' });
    assert.deepEqual(await check('New.md'), { kind: 'none' });
    assert.deepEqual(await check('Other.md'), { kind: 'placement clash', path: 'New.md' });
});
test('a missing file and the two indistinguishable legacy deletion histories never silently delete', async () => {
    assert.deepEqual(fixture.recordedDelete, fixture.startupMissing);
    for (const label of ['behind', 'recordedDelete', 'startupMissing']) {
        const r = await inspect(label, missing, mapped(fixture.base));
        assert.deepEqual(r.action, { kind: 'none' });
        assert.deepEqual(r.placementPlan, label === 'behind' ? { kind: 'none' } : { kind: 'confirm recorded deletion', path: 'Plan.md' });
    }
});

test('original staged binary remains usable after the file disappears and a later file is kept separately', async () => {
    const { reader } = await device('attachment');
    try {
        const ids = (await reader.catalog()).attachmentIds;
        assert.equal(ids.length, 1);
        const source = await reader.attachment(ids[0]!);
        const key = { first: new Uint8Array(32).fill(7), vault: new Uint8Array(16) };
        const r = await planAttachment(source, missing, null, reader.stagedBytes, key);
        assert.equal(r.action.kind, 'create');
        assert.deepEqual(r.staged, Uint8Array.of(0, 255, 17, 128));
        assert.ok(await verifyAttachment(source.pending!.request.data.bytes, r.staged!, key));
        const changed = await planAttachment(source, { kind: 'bytes', path: 'Asset.bin', bytes: Uint8Array.of(1) }, null, reader.stagedBytes, key);
        assert.equal(changed.action.kind, 'no provable base: clash copy');
        assert.deepEqual(changed.staged, r.staged);
        assert.equal((await planAttachment(source, missing, null, async () => undefined, key)).action.kind, 'no provable base: clash copy');
        assert.equal((await planAttachment(source, missing, null, async () => Uint8Array.of(0, 255, 18, 128), key)).action.kind, 'no provable base: clash copy');
        assert.equal(await verifyAttachment({ ...source.pending!.request.data.bytes, c: ['wrong'] }, r.staged!, key), false);
    } finally { reader.close() }
});
function request<T>(q: IDBRequest<T>): Promise<T> {
    return new Promise((ok, fail) => { q.onsuccess = () => ok(q.result); q.onerror = () => fail(q.error) });
}
async function rows(factory: IDBFactory, name: string) {
    const db = await request(factory.open(name));
    try {
        const tx = db.transaction(Array.from(db.objectStoreNames), 'readonly');
        return await Promise.all(Array.from(db.objectStoreNames).map(async n => {
            const s = tx.objectStore(n);
            return [n, ...await Promise.all([request(s.getAllKeys()), request(s.getAll())])];
        }));
    } finally { db.close() }
}
test('all reads leave both original stores byte-for-byte unchanged and never request a write transaction', async t => {
    const { factory, reader } = await device('typed');
    const h = factory.open('ownsync-history-history', 1);
    h.onupgradeneeded = () => {
        const meta = h.result.createObjectStore('meta', { keyPath: 'id' }), text = h.result.createObjectStore('text');
        for (const [entry, body] of fixture.history) { meta.add(entry); text.add(body, entry.id) }
    };
    (await request(h)).close();
    const capture = () => Promise.all(['ownsync:test', 'ownsync-history-history'].map(n => rows(factory, n)));
    const before = await capture();
    const transaction = IDBDatabase.prototype.transaction;
    t.mock.method(IDBDatabase.prototype, 'transaction', function(this: IDBDatabase, ...args: Parameters<typeof transaction>) {
        assert.equal(args[1] ?? 'readonly', 'readonly');
        return transaction.apply(this, args);
    });
    const hReader = await openHistory(factory, 'history');
    try {
        const [entry] = await hReader.records();
        assert.equal(await hReader.text(entry!.id), 'private history');
        await reader.catalog(); await reader.note(id); await reader.preTable(new Uint8Array(32));
        await reader.legacyUpload(id); await reader.attachment(id); await reader.parked(id); await reader.stagedBytes(id);
        assert.deepEqual(await capture(), before);
    } finally { reader.close(); hReader.close() }
});
test('absent and unsupported legacy stores stay absent or unchanged', async () => {
    const factory = new IDBFactory();
    await assert.rejects(openDevice(factory, 'missing'));
    await assert.rejects(openHistory(factory, 'missing'));
    assert.deepEqual(await factory.databases(), []);
    const q = factory.open('ownsync:newer', 2);
    q.onupgradeneeded = () => q.result.createObjectStore('kv').add('sentinel', 'evidence');
    (await request(q)).close();
    const before = await rows(factory, 'ownsync:newer');
    await assert.rejects(openDevice(factory, 'newer'), /Unsupported/);
    assert.deepEqual(before, await rows(factory, 'ownsync:newer'));
});

test('the host path reads the old file by recorded name and refuses an unstable read', async () => {
    const { inspectNote } = await import('../../src/import/file');
    const { reader } = await device('incoming');
    try {
        const note = await reader.note(id);
        let unstable = false, stamp = 1;
        const files = {
            stat: async (path: string) => { assert.equal(path, 'Plan.md'); return { path, size: 4, mtime: unstable ? ++stamp : stamp } },
            readBinary: async () => new TextEncoder().encode('Plan'),
        };
        const stable = await inspectNote(note, files, mapped(fixture.cut));
        assert.deepEqual(stable.observations.get('Plan.md'), disk('Plan'));
        assert.equal(stable.action.kind, 'none');
        unstable = true;
        const raced = await inspectNote(note, files, mapped(fixture.cut));
        assert.equal(raced.file.kind, 'unreadable');
        assert.equal(raced.action.kind, 'no provable base: clash copy');
    } finally { reader.close() }
});
test('a matching hash can identify an otherwise missing disk baseline, a contradictory one preserves a clash', async () => {
    const { reader } = await device('typed');
    try {
        const s = await reader.note(id);
        const without = { ...s, entry: { ...s.entry!, baseState: undefined } };
        const r = await planNote(without, disk('Plan'), mapped(fixture.base));
        assert.equal(r.confirmed, 'Plan');
        assert.equal(r.fileEdit, 'none');
        assert.deepEqual(r.action, { kind: 'edit', base: 'Plan', text: 'My Plan', revive: false });
        const mismatch = { ...s, entry: { ...s.entry!, baseStat: { ...s.entry!.baseStat!, hash: 'different' } } };
        assert.equal((await planNote(mismatch, missing, mapped(fixture.base))).action.kind, 'no provable base: clash copy');
    } finally { reader.close() }
});
test('a reset to an independent document under the same ID keeps both original texts', async () => {
    const { reader } = await device('behind'), other = await device('creation');
    try {
        const before = await reader.note(id);
        const [created] = (await other.reader.catalog()).noteIds;
        const unrelated = await other.reader.note(created!);
        const r = await planNote({ ...before, body: unrelated.body }, disk('Plan'), mapped(fixture.base));
        assert.equal(r.action.kind, 'no provable base: clash copy');
        if (r.action.kind === 'no provable base: clash copy') {
            assert.ok(r.action.texts.includes('Private')); assert.ok(r.action.texts.includes('Plan'));
        }
    } finally { reader.close(); other.reader.close() }
});

test('accepted binary has a confirmed base, a changed file is an edit and two different changes keep both',async()=>{
    const {reader}=await device('attachmentAccepted');
    try{
        const [file]=(await reader.catalog()).attachmentIds;
        const source=await reader.attachment(file!),cut=source.row!;
        const key={first:new Uint8Array(32).fill(7),vault:new Uint8Array(16)};
        const fileNow={kind:'bytes' as const,path:cut.path,bytes:Uint8Array.of(10,0,200)};
        assert.equal(source.local?.base.bytes?.h,cut.bytes.h);
        assert.equal((await planAttachment(source,missing,cut,reader.stagedBytes,key)).action.kind,'none');
        const r=await planAttachment(source,fileNow,cut,reader.stagedBytes,key);
        assert.deepEqual(r.action,{kind:'edit',path:cut.path,bytes:fileNow.bytes,ref:undefined});
        const concurrent={...cut,bytes:{...cut.bytes,h:'another content hash'}};
        assert.equal((await planAttachment(source,fileNow,concurrent,reader.stagedBytes,key)).action.kind,'no provable base: clash copy');
    }finally{reader.close()}
});

test('a missing Yjs prefix recoverable from the saved disk agreement replays exactly once', async () => {
    const { reader } = await device('typed');
    try {
        const source = await reader.note(id);
        const partial = { ...source, body: source.queue[0]!.data };
        const result = await planNote(partial, disk('Plan'), mapped(fixture.cut));
        assert.deepEqual(result.action, { kind: 'edit', base: 'Plan plus paragraph', text: 'My Plan plus paragraph', revive: false });
    } finally { reader.close() }
});
