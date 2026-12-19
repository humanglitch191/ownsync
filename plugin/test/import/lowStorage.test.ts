import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import test, {type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import 'fake-indexeddb/auto';
import {createJiti} from 'jiti';
import type {App, Stat} from 'obsidian';
import {ClientDatabase} from '../../src/engine/client/database';
import {ItemSeal, OpenBudget} from '../../src/engine/client/seal';
import {mobileBackup, mobileBackupDirectory} from '../../src/import/mobileBackup';
import {moveJournal} from '../../src/import/move';
import {noteHash} from '../../src/import/noteHash';
import {openBackup, writeBackup, type BackupFile} from '../../src/import/writer';
import type {VaultKeys} from '../../src/keys';

const stub = fileURLToPath(new URL('../devices-obsidian.cjs', import.meta.url));
const jiti = createJiti(import.meta.url, {alias: {obsidian: stub}, tryNative: false});
const obsidian = jiti(stub);
const {Files} = jiti('../../src/adapter/files.ts') as typeof import('../../src/adapter/files');
const {move, backupLocalWork} = jiti('../../src/import/obsidianMove.ts') as typeof import('../../src/import/obsidianMove');
const encode = (text: string) => new TextEncoder().encode(text);

async function seed(vaultId: string) {
    const request = indexedDB.open('ownsync:' + vaultId, 1);
    request.onupgradeneeded = () => {
        const store = request.result.createObjectStore('kv');
        store.put({cursor: 0, nextOut: 1, synced: true}, 'meta');
        store.put({cursor: 0}, 'table/meta');
        store.put({noteAuthority: true}, 'table/note-meta');
        store.put(true, 'table/migrated');
    };
    await new Promise<void>((resolve, reject) => {
        request.onsuccess = () => { request.result.close(); resolve(); };
        request.onerror = () => reject(request.error);
    });
}

async function phone(t: TestContext, publish: (to: string) => void) {
    const root = await fs.mkdtemp('/tmp/ownsync-low-storage-');
    t.after(() => fs.rm(root, {recursive: true}));
    const absolute = (p: string) => path.join(root, p);
    const adapter = {
        exists: async (p: string) => fs.access(absolute(p)).then(() => true, () => false),
        mkdir: (p: string) => fs.mkdir(absolute(p)),
        async list(p: string) {
            const entries = await fs.readdir(absolute(p), {withFileTypes: true});
            const names = (dir: boolean) => entries.filter(e => e.isDirectory() === dir)
                .map(e => p === '/' ? e.name : p + '/' + e.name);
            return {files: names(false), folders: names(true)};
        },
        async stat(p: string): Promise<Stat> {
            const s = await fs.stat(absolute(p));
            return {type: s.isDirectory() ? 'folder' : 'file', size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs};
        },
        readBinary: async (p: string) => Uint8Array.from(await fs.readFile(absolute(p))).buffer,
        write: (p: string, text: string) => fs.writeFile(absolute(p), text),
        writeBinary: (p: string, bytes: ArrayBuffer) => fs.writeFile(absolute(p), new Uint8Array(bytes)),
        async rename(from: string, to: string) {
            assert.equal(from, path.posix.dirname(to) + '/unverified');
            assert.ok(to.endsWith('/verified'));
            publish(to);
            await fs.rename(absolute(from), absolute(to));
        },
        rmdir: (p: string, recursive = false) => fs.rm(absolute(p), {recursive}),
    };
    return {adapter, absolute};
}

for (const full of [true, false]) test((full ? 'Move' : 'Back up local work') +
    ' on mobile preserves originals and retries after ENOSPC at publication', async t => {
    const {Platform, requestUrl, FileSystemAdapter} = obsidian;
    const platform = {...Platform};
    Object.assign(Platform, {isDesktopApp: false, isAndroidApp: true});
    obsidian.FileSystemAdapter = class {};
    t.after(() => {
        Object.assign(obsidian, {requestUrl, FileSystemAdapter});
        Reflect.deleteProperty(Platform, 'isAndroidApp');
        Object.assign(Platform, platform);
    });
    const vaultId = crypto.randomUUID();
    await seed(vaultId);
    let noRoom = true;
    const attempts: string[] = [];
    const {adapter, absolute} = await phone(t, to => {
        attempts.push(to);
        if (noRoom) throw Error('rename failed: ENOSPC (No space left on device)');
    });
    const originals = new Map([
        ['Plan.md', encode('\uFEFFcafé 🐦\r\nsecond line\r\n')],
        ['Photo.bin', Uint8Array.of(0, 255, 128, 13, 10, 0)],
    ]);
    for (const [p, bytes] of originals) await fs.writeFile(absolute(p), bytes);
    const pendingEdit = 'private edit 未送信';
    const files = new Map<string, {path: string; stat: Stat}>();
    for (const p of originals.keys()) files.set(p, {path: p, stat: await adapter.stat(p)});
    const view = Object.assign(new obsidian.MarkdownView(), {file: files.get('Plan.md'),
        editor: {lineCount: () => 1, getLine: () => pendingEdit, getValue: () => pendingEdit}});
    const app = {
        vault: {adapter, configDir: '.obsidian', getFileByPath: (p: string) => files.get(p), getFolderByPath: () => null},
        workspace: {getLeavesOfType: () => [{id: 'leaf', view}]},
        loadLocalStorage: () => null,
    } as unknown as App;
    const reader = new Files(app);
    const read = (p: string) => reader.read(p);
    const notices: string[] = [], ops: string[] = [];
    const show = (message: string) => notices.push(message);
    const id = new Uint8Array(16);
    const keys = {vaultId: id, me: {id}, epoch: 0, keyFor: () => new Uint8Array(32), token: async () => new Uint8Array(32),
        state: {head: {number: 0, epoch: 0, members: [{id}]}}} as unknown as VaultKeys;
    const db = new ClientDatabase(vaultId);
    t.after(() => db.close());
    const codec = new ItemSeal(keys, {read: async () => undefined, write: async () => assert.fail('unexpected stage')}, new OpenBudget(4096));
    // Stop at the first Worker mutation. Only the backup and the gate before claim are under test.
    const stop = Error('reached claim');
    obsidian.requestUrl = async ({body}: {body: ArrayBuffer}) => {
        const {op} = JSON.parse(new TextDecoder().decode(body.slice(32)));
        ops.push(op);
        if (op === 'claim') throw stop;
        assert.equal(op, 'status');
        const status = {phase: 'idle', generation: 0, docs: 0, files: 0, membership: 1, hasBackedHistory: false};
        return {status: 200, arrayBuffer: encode(JSON.stringify(status)).buffer};
    };
    const signal = new AbortController().signal, dir = '.obsidian/plugins/ownsync';
    const run = (budget?: number) => full ? move(app, dir, 'https://fixture.invalid', vaultId, keys, db, codec, null, read, show, undefined, signal, budget)
        : backupLocalWork(app, dir, vaultId, keys, codec, null, read, show, signal, budget);
    const checkOriginals = async () => {
        for (const [p, bytes] of originals) assert.deepEqual(await read(p), bytes, p);
    };

    await assert.rejects(run(), /Check free storage/);
    assert.deepEqual(ops, []);
    assert.deepEqual((await adapter.list('/')).folders, []);
    await assert.rejects(run(4096), /more than the space you confirmed/);
    assert.equal(attempts.length, 0);
    assert.deepEqual(ops.splice(0), full ? ['status'] : []);
    await checkOriginals();

    let reported = 0;
    await assert.rejects(run(1_000_000), (error: Error) => {
        const advice = full ? /Backup needs (\d+) bytes.*another device/ :
            /ran out of space.*Free up about (\d+) bytes.*try again.*unsent edits/;
        const match = advice.exec(error.message);
        assert.ok(match, error.message);
        reported = Number(match[1]);
        return true;
    });
    assert.equal(attempts.length, 1);
    assert.deepEqual(ops, full ? ['status'] : []);
    assert.equal(notices.length, 0);
    const container = path.posix.dirname(attempts[0]!);
    assert.deepEqual(await fs.readdir(absolute(container)), []);
    const journal = full ? await moveJournal(indexedDB, vaultId) : undefined;
    if (journal) assert.equal(await journal.load(), undefined);
    await checkOriginals();

    noRoom = false;
    if (full) {
        await assert.rejects(run(1_000_000), error => error === stop);
        assert.equal(attempts[1], attempts[0]);
        assert.equal((await journal!.load())?.backup, attempts[1]);
    } else {
        const location = await run(1_000_000);
        assert.equal(location, attempts[1]);
        assert.deepEqual(ops, []);
    }
    assert.equal(attempts.length, 2);
    const location = attempts[1]!;
    assert.equal(notices.length, 1);
    assert.ok(notices[0]!.includes(location));
    const directory = mobileBackupDirectory(adapter, location);
    const backup = await openBackup(directory);
    assert.equal(backup.scope, full ? 'full' : 'returning device');
    assert.equal(reported, backup.files.reduce((sum, f) => sum + f.size, (await directory.read('inventory.json')).length));
    for (const [p, bytes] of originals) assert.deepEqual(await backup.read('files/' + p), bytes, p);
    assert.deepEqual(await backup.read('editors/' + await noteHash('leaf') + '.md'), encode(pendingEdit));
    await checkOriginals();
});

test('one Android budget includes Worker history, inventory and the final delta', async t => {
    const published: string[] = [], writes: string[] = [];
    const {adapter} = await phone(t, to => published.push(to));
    const {writeBinary} = adapter;
    adapter.writeBinary = async (p, bytes) => {
        writes.push(path.basename(p));
        await writeBinary(p, bytes);
    };
    const key = 'a'.repeat(64), history = new Uint8Array(4097).fill(42);
    async function* capture(remote: boolean): AsyncIterable<BackupFile> {
        yield {source: 'files', path: 'Plan.md', bytes: encode('Plan')};
        if (remote) yield {source: 'history', path: 'old.md', worker: true, bytes: history};
    }
    // One block for the note, two for History, one for inventory.
    for (const blocks of [2, 3]) {
        const dest = mobileBackup(adapter, undefined, blocks * 4096);
        const result = await writeBackup(capture, await dest.forMove!(key, false));
        assert.equal(result.state, 'not verified');
        assert.match(result.reason, /more than the space you confirmed/);
        assert.deepEqual(writes.splice(0), blocks === 2 ? ['Plan.md'] : ['Plan.md', 'old.md']);
        assert.equal(published.length, 0);
    }
    const dest = mobileBackup(adapter, undefined, 5 * 4096);
    const first = await writeBackup(capture, await dest.forMove!(key, false));
    assert.equal(first.state, 'verified');
    assert.deepEqual(writes.splice(0), ['Plan.md', 'old.md', 'inventory.json']);
    const delta = await writeBackup(capture, await dest.forMove!(key, true));
    assert.equal(delta.state, 'not verified');
    assert.deepEqual(writes, ['Plan.md']);
    assert.deepEqual(published, [first.location]);
    const backup = await openBackup(mobileBackupDirectory(adapter, first.location));
    assert.deepEqual(await backup.read('history/old.md'), history);
});
