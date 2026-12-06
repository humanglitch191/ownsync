import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { gzipVaultSnapshot, hex, KIND, packVaultSnapshotPart, sealEnvelope, sha256, unhex, VAULT_SNAPSHOT_PART_BYTES } from '../../../protocol/ownsync';
import { desktopBackup, desktopBackupDirectory } from '../../src/import/desktopBackup';
import { writeLegacyBackup, writeReturningBackup, type LegacyBackupSource } from '../../src/import/backup';
import { noteHash } from '../../src/import/noteHash';
import { openBackup, type BackupDestination } from '../../src/import/writer';

const encode = (s: string) => new TextEncoder().encode(s);
const decode = (s: Uint8Array) => new TextDecoder().decode(s);
const fixture = JSON.parse(readFileSync(new URL('./f7ee410.json', import.meta.url), 'utf8'), (_key, v) =>
    v && typeof v === 'object' && '$bytes' in v ? Uint8Array.from(Buffer.from(v.$bytes, 'base64')) : v);
const first = new Uint8Array(32).fill(7), vault = new Uint8Array(16);
const snap = '22'.repeat(16);
function result<T>(q: IDBRequest<T>) {
    return new Promise<T>((ok, fail) => { q.onsuccess = () => ok(q.result); q.onerror = () => fail(q.error) });
}
let snapshot: ReturnType<typeof makeSnapshot>;
async function makeSnapshot() {
    const note = randomBytes(VAULT_SNAPSHOT_PART_BYTES).toString('hex');
    const meta = { id: snap, day: 1, takenAt: 86400000 };
    const compressed = await gzipVaultSnapshot(encode(JSON.stringify({ v: 1, ...meta, notesOnly: true,
        notes: [{ id: 'note', path: 'Snapshot.md', text: note }], attachments: [] })));
    assert.equal(Math.ceil(compressed.length / VAULT_SNAPSHOT_PART_BYTES), 2);
    const parts: Uint8Array[] = [];
    for (const partIndex of [0, 1]) {
        const plaintext = packVaultSnapshotPart({ ...meta, partIndex, partCount: 2 },
            compressed.subarray(partIndex * VAULT_SNAPSHOT_PART_BYTES, (partIndex + 1) * VAULT_SNAPSHOT_PART_BYTES));
        parts.push(await sealEnvelope({ kind: KIND.vaultSnapshot, epoch: 0, deviceId: vault, vmk: first, vaultId: vault, docId: unhex(snap), plaintext }));
    }
    return { parts, entry: { ...meta, epoch: 0, notesOnly: true, parts: await Promise.all(parts.map(async p => hex(await sha256(p)))) } };
}
async function setup(t: TestContext, broken = false) {
    const made = await (snapshot ??= makeSnapshot());
    const factory = new IDBFactory(), db = factory.open('ownsync:test', 1);
    db.onupgradeneeded = () => {
        const kv = db.result.createObjectStore('kv');
        const index = new Y.Doc();
        try {
            for (const [key, value] of [...fixture.typed, ...fixture.attachment]) {
                if (key === 'index') Y.applyUpdate(index, value);
                else kv.add(broken && key.startsWith('table/note-state/') ? { id: 'damaged', diskPath: 'Plan.md' } : value, key);
            }
            index.getMap('snapshots').set(snap, made.entry);
            kv.add(Y.encodeStateAsUpdate(index), 'index');
        } finally { index.destroy() }
    };
    (await result(db)).close();
    const hist = factory.open('ownsync-history-history', 1);
    hist.onupgradeneeded = () => {
        const meta = hist.result.createObjectStore('meta', { keyPath: 'id' }), text = hist.result.createObjectStore('text');
        for (const [entry, body] of fixture.history) { meta.add(entry); text.add(body, entry.id) }
    };
    (await result(hist)).close();
    const temp = await fs.mkdtemp(path.join(tmpdir(), 'ownsync-import-test-'));
    t.after(() => fs.rm(temp, { recursive: true }));
    const vaultPath = path.join(temp, 'vault');
    await fs.mkdir(vaultPath);
    await fs.writeFile(path.join(vaultPath, 'Plan.md'), 'Plan');
    const stat = async (p: string) => {
        try { const s = await fs.stat(path.join(vaultPath, p)); return { path: p, size: s.size, mtime: s.mtimeMs } }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
    };
    const reads = { snapshots: 0, history: 0 };
    const source: LegacyBackupSource = {
        factory, vaultId: 'test', historyId: 'history', naming: { first, vault }, keyFor: () => first,
        files: { stat, async list() { return [await stat('Plan.md') as NonNullable<Awaited<ReturnType<typeof stat>>>] },
            readBinary: p => fs.readFile(path.join(vaultPath, p)) },
        editors: () => [{ view: 'one', path: 'Plan.md', text: 'unsaved' }],
        async *privateFiles() { yield { path: 'notes/displaced', bytes: encode('private scratch copy') } },
        async snapshotParts() { reads.snapshots++; return made.parts },
        async attachment() { throw Error('fixture attachment must come from its staged bytes') },
        async *backedHistory() { reads.history++; yield { noteId: 'note', id: 'backed', text: 'remote History', takenAt: 1 } },
    };
    const destination = await desktopBackup(fs, path, vaultPath, temp);
    return { source, destination, temp, vaultPath, reads };
}

test('desktop backup distinguishes a missing folder from a permission error', async () => {
    const vaultPath = path.resolve('vault'), parent = path.resolve('backup');
    for (const code of ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']) {
        const error = Object.assign(Error('Cannot resolve backup folder'), { code });
        const input = { ...fs, realpath: async (p: string) => {
            if (p === parent) throw error;
            return p;
        } } as typeof fs;
        await assert.rejects(desktopBackup(input, path, vaultPath, parent), cause => {
            if (code === 'ENOENT' || code === 'ENOTDIR') {
                assert.ok(cause instanceof Error);
                assert.equal(cause.message, 'No folder at ' + parent + '. Make the folder first, then type its full path.');
            } else assert.equal(cause, error);
            return true;
        });
    }
});

test('released store exports queues, plain files, buffers, History, private bytes and a two-part notes-only snapshot', async t => {
    const { source, destination, vaultPath, reads } = await setup(t);
    const result = await writeLegacyBackup(source, destination);
    assert.equal(result.state, 'verified', JSON.stringify(result));
    const dir = desktopBackupDirectory(fs, path, result.location);
    const opened = await openBackup(dir);
    assert.deepEqual(reads, { snapshots: 1, history: 1 });
    assert.equal(opened.scope, 'full');
    assert.equal(decode(await opened.read('files/Plan.md')), 'Plan');
    assert.equal(decode(await opened.read('editors/' + await noteHash('one') + '.md')), 'unsaved');
    assert.equal(decode(await opened.read('copies/scratch/notes/displaced')), 'private scratch copy');
    assert.equal(decode(await opened.read('history/backed/' + await noteHash('backed') + '.md')), 'remote History');
    assert.equal(JSON.parse(decode(await opened.read('snapshots/' + snap + '/snapshot.json'))).notesOnly, true);
    assert.equal(opened.files.filter(file => file.path.startsWith('snapshots/' + snap + '/parts/')).length, 2);
    assert.ok(opened.files.some(file => file.path.startsWith('attachments/staged/')));
    assert.ok(opened.files.some(file => file.path.startsWith('history/local/') && file.path.endsWith('.md')));
    assert.equal(result.required, opened.files.reduce((n, f) => n + f.size, (await dir.read('inventory.json')).length));
    assert.equal(await fs.readFile(path.join(vaultPath, 'Plan.md'), 'utf8'), 'Plan');
    await assert.rejects(desktopBackup(fs, path, vaultPath, vaultPath), /outside/);
    await fs.writeFile(path.join(result.location, 'snapshots', snap, 'parts', '1'), 'truncated');
    await assert.rejects(openBackup(dir), /Damaged backup file/);
});

for (const fault of ['truncated destination', 'source changed', 'preflight space', 'write space', 'publish space', 'damaged store'] as const) {
    test(fault + ' never verifies and leaves no partially written export', async t => {
        const { source, destination, temp, vaultPath } = await setup(t, fault === 'damaged store');
        const noSpace = Object.assign(Error('No space'), { code: 'ENOSPC' });
        const broken: BackupDestination = {
            ...destination,
            available: fault === 'preflight space' ? async () => 0 : destination.available,
            async begin() {
                const target = await destination.begin();
                return {
                    ...target,
                    async write(p, bytes) {
                        if (fault === 'write space' && p.startsWith('snapshots/')) throw noSpace;
                        await target.write(p, fault === 'truncated destination' && p.endsWith('/parts/1') ? bytes.subarray(1) : bytes);
                    },
                    async read(p) {
                        if (fault === 'source changed' && p === 'inventory.json') await fs.writeFile(path.join(vaultPath, 'Plan.md'), 'Edit');
                        return target.read(p);
                    },
                    async publish() {
                        if (fault === 'publish space') throw noSpace;
                        assert.fail('Unverified backup reached publish');
                    },
                };
            },
        };
        const result = await writeLegacyBackup(source, broken);
        assert.equal(result.state, 'not verified');
        if (fault === 'damaged store') assert.match(result.reason, /Plan\.md.*Start the move from another device/);
        if (fault.includes('space')) {
            assert.equal(result.needsAnotherDevice, true);
            assert.ok(result.required! > 0);
            assert.match(result.reason, new RegExp(String(result.required)));
        }
        assert.deepEqual(await fs.readdir(temp), ['vault']);
    });
}

test('the returning-device export uses its local evidence after the old endpoints retire', async t => {
    const { source, destination } = await setup(t);
    const result = await writeReturningBackup({ ...source }, destination);
    assert.equal(result.state, 'verified', JSON.stringify(result));
    const opened = await openBackup(desktopBackupDirectory(fs, path, result.location));
    assert.equal(opened.scope, 'returning device');
    assert.equal(opened.inventory.snapshots.size, 0);
    assert.ok(opened.inventory.queues.size > 0);
    assert.equal(decode(await opened.read('editors/' + await noteHash('one') + '.md')), 'unsaved');
    assert.ok(opened.files.some(file => file.path.startsWith('attachments/staged/')));
});

test('one backup survives retries, a short replacement and both rename crash windows',async t=>{
    const {source,destination,vaultPath,temp}=await setup(t);
    const key='a'.repeat(64),scope=()=>destination.forMove!(key,false);
    const first=await writeReturningBackup(source,await scope());assert.equal(first.state,'verified');
    const full=await fs.stat(path.join(first.location,'files/Plan.md'));
    const container=path.dirname(first.location),partial=path.join(container,'unverified'),previous=path.join(container,'previous');
    await fs.mkdir(partial);await fs.writeFile(path.join(partial,'unfinished'),'partial');
    const same=await writeReturningBackup(source,await scope());assert.equal(same.state,'verified');
    assert.equal(same.location,first.location);assert.equal((await fs.stat(path.join(same.location,'files/Plan.md'))).ino,full.ino);
    await assert.rejects(fs.stat(partial),{code:'ENOENT'});

    const other=await writeReturningBackup(source,await destination.forMove!('b'.repeat(64),false));assert.equal(other.state,'verified');
    await fs.writeFile(path.join(vaultPath,'Plan.md'),'a newer edit');
    const short=await scope(),begin=short.begin;
    const failed=await writeReturningBackup(source,{...short,begin:async()=>{
        const output=await begin();
        return {...output,write:async(p,b)=>output.write(p,b.subarray(0,1))};
    }});
    assert.equal(failed.state,'not verified');assert.equal(await fs.readFile(path.join(first.location,'files/Plan.md'),'utf8'),'Plan');
    assert.equal(failed.partial,undefined);
    await assert.rejects(fs.stat(partial),{code:'ENOENT'});
    await fs.rename(first.location,previous);
    const resumed=await writeReturningBackup(source,await scope());assert.equal(resumed.state,'verified');
    assert.equal(await fs.readFile(path.join(first.location,'files/Plan.md'),'utf8'),'a newer edit');
    await fs.cp(first.location,previous,{recursive:true});
    await scope();await assert.rejects(fs.stat(previous),{code:'ENOENT'});
    assert.equal(await fs.readFile(path.join(other.location,'files/Plan.md'),'utf8'),'Plan');
    assert.equal((await fs.readdir(temp)).filter(p=>p.startsWith('Ownsync backup ')).length,2);
});

test('desktop Move verifies a replacement even if previous cannot be removed yet',async t=>{
    const {source,vaultPath,temp}=await setup(t);
    let blockCleanup=false;
    const disk:typeof fs={...fs,async rm(p,options){
        if(blockCleanup && path.basename(String(p))==='previous')throw Error('Permission denied');
        await fs.rm(p,options);
    }};
    const destination=await desktopBackup(disk,path,vaultPath,temp);
    const move=()=>destination.forMove!('d'.repeat(64),false);
    const first=await writeReturningBackup(source,await move());
    assert.equal(first.state,'verified');
    const container=path.dirname(first.location);
    const previous=path.join(container,'previous');
    await fs.writeFile(path.join(vaultPath,'Plan.md'),'replacement');
    blockCleanup=true;

    const second=await writeReturningBackup(source,await move());
    assert.equal(second.state,'verified',JSON.stringify(second));
    assert.equal(second.location,first.location);
    const backup=await openBackup(desktopBackupDirectory(fs,path,second.location));
    assert.equal(decode(await backup.read('files/Plan.md')),'replacement');
    assert.equal(await fs.readFile(path.join(previous,'files/Plan.md'),'utf8'),'Plan');
    await assert.rejects(fs.stat(path.join(container,'unverified')),{code:'ENOENT'});

    blockCleanup=false;
    const retry=await writeReturningBackup(source,await move());
    assert.equal(retry.state,'verified');
    assert.equal(retry.location,second.location);
    await assert.rejects(fs.stat(previous),{code:'ENOENT'});
});

for(const fault of ['cleanup denied','already removed'] as const){
    test('desktop Move preserves its verified backup when discard finds the failed attempt '+fault,async t=>{
        const {source,vaultPath,temp}=await setup(t);
        const disk:typeof fs={...fs,async rm(p,options){
            if(fault==='cleanup denied' && path.basename(String(p))==='unverified')throw Error('Permission denied');
            await fs.rm(p,options);
        }};
        const destination=await desktopBackup(disk,path,vaultPath,temp);
        const move=()=>destination.forMove!('e'.repeat(64),false);
        const first=await writeReturningBackup(source,await move());
        assert.equal(first.state,'verified');
        const pending=path.join(path.dirname(first.location),'unverified');
        await fs.writeFile(path.join(vaultPath,'Plan.md'),'another edit');
        const next=await move();
        const failed=await writeReturningBackup(source,{...next,async begin(){
            const output=await next.begin();
            return {...output,async write(p,bytes){
                await output.write(p,bytes);
                if(fault==='already removed')await fs.rm(pending,{recursive:true});
                throw Error('Write failed');
            }};
        }});
        assert.equal(failed.state,'not verified');
        assert.equal(failed.reason,'Write failed'+(fault==='cleanup denied'?' An unconfirmed backup folder may remain at '+pending+'.':''));
        if(fault==='cleanup denied'){
            assert.equal(failed.partial,pending);
            assert.ok((await fs.stat(pending)).isDirectory());
        }else{
            assert.equal(failed.partial,undefined);
            await assert.rejects(fs.stat(pending),{code:'ENOENT'});
        }
        const backup=await openBackup(desktopBackupDirectory(fs,path,first.location));
        assert.equal(decode(await backup.read('files/Plan.md')),'Plan');
    });
}

test('standalone desktop backup keeps verified when publish completes but its rename rejects',async t=>{
    const {source,vaultPath,temp}=await setup(t);
    const disk:typeof fs={...fs,async rename(from,to){
        await fs.rename(from,to);
        throw Error('acknowledgement lost');
    }};
    const result=await writeReturningBackup(source,await desktopBackup(disk,path,vaultPath,temp));
    assert.equal(result.state,'verified',JSON.stringify(result));
    await openBackup(desktopBackupDirectory(fs,path,result.location));
});

test('an ambiguous standalone desktop publish that left an unrelated valid backup fails and keeps it',async t=>{
    const {source,vaultPath,temp}=await setup(t);
    const old=await writeReturningBackup(source,await desktopBackup(fs,path,vaultPath,temp));
    assert.equal(old.state,'verified');
    await fs.writeFile(path.join(vaultPath,'Plan.md'),'new content');
    const disk:typeof fs={...fs,async rename(from,to){
        await fs.cp(old.location,String(to),{recursive:true});
        throw Error('acknowledgement lost');
    }};
    const result=await writeReturningBackup(source,await desktopBackup(disk,path,vaultPath,temp));
    assert.equal(result.state,'not verified',JSON.stringify(result));
    const kept=await Promise.all((await fs.readdir(temp)).map(d=>fs.readFile(path.join(temp,d,'verified/files/Plan.md'),'utf8').catch(()=>undefined)));
    assert.ok(kept.includes('Plan'));
    assert.ok(!kept.includes('new content'));
});

test('an ambiguous first keyed desktop publish that completed counts as published',async t=>{
    const {source,vaultPath,temp}=await setup(t);
    const disk:typeof fs={...fs,async rename(from,to){
        await fs.rename(from,to);
        throw Error('acknowledgement lost');
    }};
    const destination=await desktopBackup(disk,path,vaultPath,temp);
    const result=await writeReturningBackup(source,await destination.forMove!('c'.repeat(64),false));
    assert.equal(result.state,'verified',JSON.stringify(result));
});

test('an identical desktop re-backup whose rename failed removes its staging folder',async t=>{
    const {source,vaultPath,temp}=await setup(t);
    const first=await writeReturningBackup(source,await desktopBackup(fs,path,vaultPath,temp));
    assert.equal(first.state,'verified');
    const disk:typeof fs={...fs,async rename(from,to){
        await fs.cp(first.location,String(to),{recursive:true});
        throw Error('acknowledgement lost');
    }};
    const result=await writeReturningBackup(source,await desktopBackup(disk,path,vaultPath,temp));
    assert.equal(result.state,'verified',JSON.stringify(result));
    for(const d of await fs.readdir(temp))await assert.rejects(fs.stat(path.join(temp,d,'unverified')),{code:'ENOENT'});
});
