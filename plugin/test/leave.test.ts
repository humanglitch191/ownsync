import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createJiti } from 'jiti';
import { hex } from '../../protocol/ownsync';
import { IdbStore } from '../src/idbStore';
import { ClientDatabase } from "../src/engine/client/database";
import { ItemSeal, OpenBudget, type Opened } from "../src/engine/client/seal";
import { VaultKeys, vaultIdOf } from '../src/keys';

const stub = fileURLToPath(new URL('./leave-obsidian.cjs', import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { obsidian: stub, 'ownsync:move-reader': stub }, tryNative: false });
const { default: Ownsync } = jiti('../src/app/main.ts') as typeof import('../src/app/main');

const vaultId = '0123456789abcdef0123456789abcdef';
const host = 'https://worker.example';
const legacy = 'ownsync:' + vaultId;
const engine = 'ownsync-engine:installation:' + vaultId;
const ringId = 'ownsync-ring-' + vaultId;
const proofId = 'ownsync-pending-leaves';
const dismissal = 'ownsync-dismissed-device-update:' + JSON.stringify({ host, vaultId });

async function fixture(cut?: string, kind: 'matching' | 'other' | 'unfinished' = 'matching') {
    const db = new IDBFactory();
    const prepared = await VaultKeys.prepare(vaultId, new Map([[0, new Uint8Array(32).fill(7)]]), {});
    const prefix = engine + ':' + hex(prepared.state.me.id);
    const snapshot = 'ownsync-snapshot-day-' + hex(await vaultIdOf(vaultId)) + '-' + hex(prepared.state.me.id);
    const secrets = new Map<string, unknown>([[ringId, prepared.ring], ['ownsync-owner-code', 'owner']]);
    const local = new Map<string, unknown>([[snapshot, 'today'], [dismissal, true]]);
    let interrupted = false;
    function boundary(name: string) {
        if (name === cut && !interrupted) {
            interrupted = true;
            throw Error('Interrupted at ' + cut);
        }
    }
    const erase = db.deleteDatabase.bind(db);
    db.deleteDatabase = name => { boundary(name.replace(prefix, 'replica')); return erase(name); };
    Object.assign(globalThis, {
        indexedDB: db, IDBKeyRange, OWNSYNC_OPEN_BYTES: 100000,
        window: { localStorage: { removeItem(key: string) { boundary('snapshot marker'); local.delete(key); } } },
    });
    const plugin = new Ownsync({} as never, {} as never);
    plugin.settings = { ...plugin.settings, host, vaultId, createdHere: vaultId };
    Object.assign(plugin, {
        app: {
            appId: 'installation',
            secretStorage: {
                getSecret: (id: string) => secrets.get(id),
                setSecret(id: string, value: string) {
                    boundary(id === ringId ? 'ring' : id === 'ownsync-owner-code' ? 'owner' : 'proof');
                    secrets.set(id, value);
                },
            },
            saveLocalStorage(key: string) { boundary(key === dismissal ? 'dismissal' : 'owner'); local.delete(key); },
        },
        stopSession: async () => {},
        restartSession: async () => {},
        privateCopies: async () => [],
        retryLeaveReports: async () => {},
        saveData: async () => { boundary('settings'); },
    });
    const other = kind === 'other' ? (await VaultKeys.prepare(vaultId, new Map([[0, new Uint8Array(32).fill(9)]]), {})).state : undefined;
    for (const name of [legacy, ...(kind === 'unfinished' ? [] : [engine, prefix, prefix + '-typing']), 'ownsync-history-installation']) {
        const store = new IdbStore(name);
        try { await store.replaceReplica(name === legacy && other ? other : prepared.state); }
        finally { await store.close(); }
    }
    return { plugin, db, secrets, local, other, prefix };
}

test('Leave finishes after interruption at each persistent cleanup boundary', async t => {
    for (const cut of ['proof', legacy, 'replica-typing', 'replica', 'snapshot marker', 'ring', engine, 'owner', 'dismissal', 'settings']) {
        await t.test(cut, async () => {
            const { plugin, db, secrets, local } = await fixture(cut);
            await assert.rejects(plugin.leave(), error => error instanceof Error && error.message === 'Interrupted at ' + cut);
            assert.equal(plugin.settings.vaultId, vaultId);
            await plugin.leave();
            assert.equal(plugin.settings.vaultId, '');
            assert.equal(plugin.settings.createdHere, '');
            assert.equal(plugin.settings.host, host);
            assert.equal(secrets.get(ringId), '');
            assert.equal(secrets.get('ownsync-owner-code'), '');
            assert.equal(JSON.parse(secrets.get(proofId) as string).length, 1);
            assert.equal(local.size, 0);
            assert.deepEqual((await db.databases()).map(entry => entry.name), ['ownsync-history-installation']);
        });
    }
});

test('Leave still refuses a released identity without an engine identity', async () => {
    const { plugin, db, secrets, local } = await fixture(undefined, 'unfinished');
    assert.equal(await plugin.legacyLeave(vaultId), 'unfinished');
    await assert.rejects(plugin.leave(), /Finish the move, then leave/);
    assert.ok(secrets.get(ringId));
    assert.equal(secrets.get('ownsync-owner-code'), 'owner');
    assert.equal(plugin.settings.vaultId, vaultId);
    assert.equal(local.size, 2);
    assert.deepEqual((await db.databases()).map(entry => entry.name), [legacy, 'ownsync-history-installation']);
});

test('Leave with a different released identity resumes after every erase', async t => {
    for (const cut of ['replica-typing', 'replica', 'snapshot marker', 'ring', engine, 'owner', 'dismissal', 'settings']) {
        await t.test(cut, async () => {
            const { plugin, db, secrets, local, other } = await fixture(cut, 'other');
            assert.equal(await plugin.legacyLeave(vaultId), 'other');
            await assert.rejects(plugin.leave(), error => error instanceof Error && error.message === 'Interrupted at ' + cut);
            assert.equal(plugin.settings.vaultId, vaultId);
            if (cut === engine) {
                assert.equal(secrets.get(ringId), '');
                assert.ok((await db.databases()).some(entry => entry.name === engine));
            }
            await plugin.leave();
            assert.equal(plugin.settings.vaultId, '');
            assert.equal(secrets.get(ringId), '');
            assert.equal(local.size, 0);
            assert.deepEqual((await db.databases()).map(entry => entry.name), [legacy, 'ownsync-history-installation']);
            const store = new IdbStore(legacy);
            try { assert.deepEqual((await store.get<typeof other>('keys'))?.me.id, other?.me.id); }
            finally { await store.close(); }
        });
    }
});

test('a noncanonical saved vault ID cannot select the canonical ring or change any row', async () => {
    const { plugin, db, secrets, local } = await fixture();
    const databases = await db.databases();
    const before = [...secrets];
    db.open = () => { throw Error('Leave must refuse before opening any database'); };
    plugin.settings.vaultId = vaultId.toUpperCase();
    await assert.rejects(plugin.legacyLeave(plugin.settings.vaultId), /Invalid saved vault ID/);
    await assert.rejects(plugin.leave(), /Invalid saved vault ID/);
    assert.equal(plugin.settings.vaultId, vaultId.toUpperCase());
    assert.deepEqual([...secrets], before);
    assert.equal(local.size, 2);
    assert.deepEqual(await db.databases(), databases);
});

test('residual cleanup for an old-only identity with an already missing ring preserves its row', async () => {
    const { plugin, db, secrets } = await fixture(undefined, 'unfinished');
    secrets.delete(ringId);
    const before = await db.databases();
    await plugin.leave();
    assert.equal(plugin.settings.vaultId, '');
    assert.equal(secrets.has(ringId), false);
    assert.deepEqual(await db.databases(), before);
});

test('independent ring loss with remaining replica stores preserves the engine identity', async () => {
    const { plugin, db, secrets } = await fixture();
    secrets.delete(ringId);
    const before = await db.databases();
    await assert.rejects(plugin.leave(), /no key for the vault/);
    assert.equal(plugin.settings.vaultId, vaultId);
    assert.deepEqual(await db.databases(), before);
});

test('Leave reviews readable and damaged kept deliveries before erasing either', async () => {
    const { plugin, db, prefix, secrets } = await fixture();
    Reflect.deleteProperty(plugin, 'privateCopies');
    await IdbStore.erase(prefix + '-typing');
    const store = new ClientDatabase(prefix);
    const keys = await VaultKeys.open(vaultId, {
        load: async () => undefined, save: async () => {},
        loadRing: () => secrets.get(ringId) as string, saveRing: () => {},
    });
    const seal = new ItemSeal(keys, {
        read: async () => undefined, write: async () => assert.fail('inline note'),
    }, new OpenBudget(100000));
    const item = 'a'.repeat(32), inc = 'b'.repeat(32), op = 'c'.repeat(32);
    const head: Opened = {vault: seal.vault, item, incarnation: inc, op, version: 1, epoch: 0, rev: 1,
        kind: 'note', deleted: false, path: 'kept.md', content: 'private kept text', last: {}};
    const wire = await seal.put({head, item, inc, op, epoch: 0, expect: 0, path: head.path, deleted: false,
        hold: false, keep: [], release: [], chunks: []}, async () => assert.fail('inline note'));
    const kept = 'vault/' + seal.vault + '/unreadable/' + item + '/';
    await store.update(kept + '5', () => ({put: {head: {...wire, rev: 1, seq: 5, at: 0}, failures: -1, lastGeneration: 3}, result: undefined}));
    await store.update(kept + '6', () => ({put: {head: {...wire, head: new Uint8Array(), rev: 1, seq: 6, at: 0}, failures: -1, lastGeneration: 3}, result: undefined}));
    await store.close();

    const obsidian = jiti('obsidian') as {onModal?: (modal: {
        flow: import('../src/ui/flow').Flow<import('../src/ui/privateCopies').PrivateCopy>;
        buttons: Map<string, {onclick: () => void}>;
    }) => void};
    let review: Promise<void> | undefined;
    function choose(button: string) {
        obsidian.onModal = modal => {
            review = Promise.resolve().then(async () => {
                try {
                    const list = modal.flow.list;
                    const rows = await list.load() as import('../src/ui/privateCopies').PrivateCopy[];
                    assert.equal(rows.length, 2);
                    assert.match(list.name(rows[0]!), /Kept delivery/);
                    assert.equal(await list.preview!(rows[0]!), 'private kept text');
                    assert.match(list.detail(rows[1]!), /could not be recovered/i);
                    assert.equal(list.each[0]?.when?.([rows[1]!]), false);
                } finally {
                    modal.buttons.get(button)!.onclick();
                }
            });
            void review.catch(() => {});
        };
    }
    try {
        choose('Cancel');
        await plugin.leave();
        assert.ok(review, 'Leave erased the replica without opening a private-copy review');
        await review;
        assert.equal(plugin.settings.vaultId, vaultId);
        const check = new ClientDatabase(prefix);
        try { assert.deepEqual(await check.keys(kept), [kept + '5', kept + '6']); }
        finally { await check.close(); }
        assert.ok(secrets.get(ringId));
        choose('Leave and forget private copies');
        await plugin.leave();
        await review;
        assert.equal(plugin.settings.vaultId, '');
        assert.equal((await db.databases()).some(entry => entry.name === prefix), false);
    } finally { delete obsidian.onModal; }
});
