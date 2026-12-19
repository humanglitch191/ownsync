import assert from 'node:assert/strict';
import test from 'node:test';
import type { Stat } from 'obsidian';
import { mobileBackup } from '../../src/import/mobileBackup';
import { canUseImplicitFileCursor } from '../../src/import/moveSource';
import { openBackup, writeBackup, type BackupFile } from '../../src/import/writer';

const key = 'a'.repeat(64);
const container = '.ownsync-backup-2026-01-02T03-04-05-006Z-' + key;
const encode = (text: string) => new TextEncoder().encode(text);
const note = 'Notes/ENOSPC.md';
const original = encode('old\r\n');
const edit = encode('私のメモ 🐦\r\n\0');
const history = Uint8Array.of(0, 255, 128, 1);

function device() {
    // Null entries are directories. A rename can leave either or both names behind.
    const entries = new Map<string, Uint8Array | null>([[container, null], [container + '/unrelated', history]]);
    const tree = (root: string) => [...entries].filter(([path]) => path === root || path.startsWith(root + '/'));
    function copy(from: string, to: string) {
        if (!entries.has(from) || entries.has(to)) throw Error('Bad rename');
        for (const [path, data] of tree(from)) entries.set(to + path.slice(from.length), data?.slice() ?? null);
    }
    function remove(root: string) {
        for (const [path] of tree(root)) entries.delete(path);
    }
    const adapter = {
        exists: async (path: string) => entries.has(path),
        async mkdir(path: string) {
            if (entries.has(path)) throw Error('Already exists');
            entries.set(path, null);
        },
        async list(path: string) {
            const files: string[] = [], folders: string[] = [];
            for (const [name, data] of entries) {
                if ((name.slice(0, name.lastIndexOf('/') + 1) || '/') === (path === '/' ? '/' : path + '/'))
                    (data === null ? folders : files).push(name);
            }
            return { files, folders };
        },
        async stat(path: string): Promise<Stat | null> {
            const data = entries.get(path);
            return data === undefined ? null : { type: data === null ? 'folder' : 'file', size: data?.length ?? 0, mtime: 0, ctime: 0 };
        },
        async readBinary(path: string) {
            const data = entries.get(path);
            if (!data) throw Error('Missing file ' + path);
            return data.slice().buffer;
        },
        async write(path: string, text: string) { entries.set(path, encode(text)); },
        async writeBinary(path: string, data: ArrayBuffer) { entries.set(path, new Uint8Array(data.slice(0))); },
        async rename(from: string, to: string) { copy(from, to); remove(from); },
        async rmdir(path: string) { remove(path); },
    };
    const move = (delta: boolean) => mobileBackup(adapter).forMove!(key, delta);
    async function save(delta: boolean, bytes: Uint8Array, full = false) {
        return writeBackup(async function* (includeWorker): AsyncIterable<BackupFile> {
            yield { source: 'files', path: 'empty.md', bytes: new Uint8Array() };
            yield { source: 'files', path: note, bytes };
            if (full && includeWorker) yield { source: 'history', path: 'remote', worker: true, bytes: history };
        }, await move(delta), full ? 'full' : 'returning device');
    }
    async function check(delta: boolean, bytes: Uint8Array) {
        const existing = (await move(delta)).existing;
        assert.ok(existing);
        const backup = await openBackup(existing.directory);
        assert.equal(backup.scope, 'full');
        assert.equal(backup.files.length, 3);
        assert.deepEqual(await backup.read('files/' + note), bytes);
        assert.deepEqual(await backup.read('files/empty.md'), new Uint8Array());
        assert.deepEqual(await backup.read('history/remote'), history);
        assert.deepEqual(entries.get(container + '/unrelated'), history);
        assert.ok(![...entries.keys()].some(path => /\/(previous|unverified)(\/|$)/.test(path)));
    }
    return { adapter, copy, save, check };
}

for (const delta of [false, true]) {
    test('Move recovery across rename outcomes and cleanup refusals, delta=' + delta, async () => {
        for (const outcome of ['before', 'after', 'copied', 'other manifest', 'parked']) {
            for (const cleanupFails of [false, true]) {
                const { adapter, copy, save, check } = device();
                const root = container + (delta ? '/delta' : '');
                assert.equal((await save(!delta, original, true)).state, 'verified');
                assert.equal((await save(delta, original, true)).state, 'verified');
                const { rename, rmdir } = adapter;
                adapter.rename = async (from, to) => {
                    if (to === root + '/previous') {
                        await rename(from, to);
                        if (outcome !== 'parked') return;
                    } else if (outcome === 'after') await rename(from, to);
                    else if (outcome === 'copied') copy(from, to);
                    else if (outcome === 'other manifest') copy(root + '/previous', to);
                    throw Error('rename failed');
                };
                if (cleanupFails) adapter.rmdir = async () => { throw Error('busy'); };
                const result = await save(delta, edit);
                const published = outcome === 'after' || outcome === 'copied';
                assert.equal(result.state, published ? 'verified' : 'not verified', outcome);
                const staged = cleanupFails && outcome !== 'after';
                assert.equal(result.partial, staged ? root + '/unverified' : undefined, outcome);
                Object.assign(adapter, { rename, rmdir });
                await check(delta, published ? edit : original);
                assert.equal((await save(delta, edit)).state, 'verified');
                await check(delta, edit);
                await check(!delta, original);
            }
        }
    });

    test('short or corrupt writes cannot silently replace the last backup, delta=' + delta, async () => {
        for (const target of [note, 'inventory.json']) for (const fault of ['empty', 'short', 'corrupt']) {
            for (const failures of [1, 2, 3]) {
                const { adapter, save, check } = device();
                assert.equal((await save(delta, original, true)).state, 'verified');
                const { writeBinary } = adapter;
                let attempts = 0;
                adapter.writeBinary = async (path, data) => {
                    if (path.endsWith('/' + target) && ++attempts <= failures) {
                        data = data.slice(0, fault === 'short' ? -1 : fault === 'empty' ? 0 : data.byteLength);
                        if (fault === 'corrupt') new Uint8Array(data).fill(42);
                    }
                    await writeBinary(path, data);
                };
                const result = await save(delta, edit);
                const recovered = fault !== 'corrupt' && failures < 3;
                assert.equal(attempts, fault === 'corrupt' ? 1 : Math.min(failures + 1, 3));
                assert.equal(result.state, recovered ? 'verified' : 'not verified', target + ' ' + fault);
                if (result.state === 'not verified') assert.equal(result.needsAnotherDevice, false);
                adapter.writeBinary = writeBinary;
                await check(delta, recovered ? edit : original);
                assert.equal((await save(delta, edit)).state, 'verified');
                await check(delta, edit);
            }
        }
    });
}

test('a19bf15 only authoritative migrated vaults can infer an absent file cursor at zero', () => {
    const flags = [undefined, false, true, 1, 'true'];
    for (const migrated of flags) for (const noteAuthority of flags) for (const files of [0, 1, Number.MAX_SAFE_INTEGER]) {
        assert.equal(canUseImplicitFileCursor({ migrated, noteMeta: { noteAuthority } }, files),
            files === 0 && migrated === true && noteAuthority === true);
    }
});

test('a space-related filename cannot change error classification or the required byte count', async () => {
    for (const full of [false, true]) for (const code of ['EACCES', 'EDQUOT', 'FILE_NOTCREATED']) {
        const { adapter, save, check } = device();
        assert.equal((await save(false, original, true)).state, 'verified');
        const { writeBinary } = adapter;
        adapter.writeBinary = async (path, data) => {
            if (path.endsWith('/' + note)) throw Error('/storage/vault/' + path + ' ' + code);
            await writeBinary(path, data);
        };
        const failed = await save(false, edit, full);
        assert.equal(failed.state, 'not verified');
        assert.equal(failed.needsAnotherDevice, full && code === 'EDQUOT');
        if (code === 'EACCES') {
            assert.match(failed.reason, /EACCES/);
            assert.doesNotMatch(failed.reason, /space|another device/i);
        } else if (code === 'FILE_NOTCREATED') assert.match(failed.reason, /can mean/);
        else assert.match(failed.reason, full ? /another device/ : /unsent edits/);
        await check(false, original);
        adapter.writeBinary = writeBinary;
        const retry = await save(false, edit, full);
        assert.equal(retry.state, 'verified');
        if (code !== 'EACCES') assert.equal(failed.required, retry.required);
        await check(false, edit);
    }
});
