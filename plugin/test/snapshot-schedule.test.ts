import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { IDBFactory } from 'fake-indexeddb';
import { createJiti } from 'jiti';
import { ClientDatabase } from '../src/engine/client/database';
import { OpenBudget } from '../src/engine/client/seal';
import { VaultClient, type VaultAdapter } from '../src/engine/client/vault';
import type { VaultKeys } from '../src/keys';

const stub = fileURLToPath(new URL('./leave-obsidian.cjs', import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { obsidian: stub, 'ownsync:move-reader': stub }, tryNative: false });
const { default: Ownsync } = jiti('../src/app/main.ts') as typeof import('../src/app/main');

function fixture() {
    const factory = new IDBFactory();
    const plugin = new Ownsync({} as never, {} as never);
    plugin.status = 'synced';
    plugin.settings.snapshots = true;
    Object.assign(plugin, { problem: (_: string, error: unknown) => assert.fail(String(error)) });

    function session(name: string) {
        const db = new ClientDatabase(name, factory);
        const keys = { vaultId: new Uint8Array(16), epoch: 0, state: {},
            addEventListener() {}, removeEventListener() {} } as unknown as VaultKeys;
        const client = new VaultClient('', keys, db, {} as VaultAdapter, '', new OpenBudget(100000));
        const value = {
            keys, client,
            ids: async () => ['item'],
            review: async () => ({ state: { base: { path: 'note.md', rev: 1 } } }),
        } as unknown as NonNullable<typeof plugin.session>;
        return { db, client, value };
    }

    const start = () => {
        plugin['snapshotDue']();
        return plugin['snapshotSchedule']?.taking;
    };
    return { plugin, session, start };
}

for (const outcome of ['published', 'already listed', 'day refused']) {
    test('the daily snapshot guard survives restart after ' + outcome, async t => {
        const { plugin, session, start } = fixture();
        const first = session('vault:device');
        t.after(() => first.db.close());
        plugin['setSession'](first.value);
        const at = Date.UTC(2026, 2, 7, 12);
        t.mock.method(Date, 'now', () => at);
        const list = t.mock.method(first.client, 'snapshots', async () =>
            outcome === 'already listed' ? [{ id: 'existing', at }] : []);
        const put = t.mock.method(first.client, 'snapshotPut', async () => {
            if (outcome === 'day refused') throw Error('Worker refused: day');
            return 'published';
        });
        t.mock.method(first.client, 'settled', async () => { assert.equal(start(), running); });
        const running = start();
        assert.ok(running);
        assert.equal(start(), running);
        await running;
        assert.equal(start(), undefined);
        assert.equal(list.mock.callCount(), 1);
        assert.equal(put.mock.callCount(), outcome === 'already listed' ? 0 : 1);

        await first.db.close();
        const restarted = session('vault:device');
        t.after(() => restarted.db.close());
        plugin['setSession'](restarted.value);
        const listAfterRestart = t.mock.method(restarted.client, 'snapshots', async () => []);
        await start();
        assert.equal(listAfterRestart.mock.callCount(), 0);
    });
}

test('a session switch during listing fences old work and keeps the new guard in flight', async t => {
    const { plugin, session, start } = fixture();
    const previous = session('previous:device'), next = session('next:device');
    t.after(() => Promise.all([previous.db.close(), next.db.close()]));
    let finishPrevious!: () => void, finishNext!: () => void;
    const previousListing = new Promise<void>(resolve => { finishPrevious = resolve; });
    const nextListing = new Promise<void>(resolve => { finishNext = resolve; });
    let beganPrevious!: () => void, beganNext!: () => void;
    const previousStarted = new Promise<void>(resolve => { beganPrevious = resolve; });
    const nextStarted = new Promise<void>(resolve => { beganNext = resolve; });
    t.mock.method(previous.client, 'snapshots', async () => { beganPrevious(); await previousListing; return []; });
    t.mock.method(next.client, 'snapshots', async () => { beganNext(); await nextListing; return []; });
    const oldPut = t.mock.method(previous.client, 'snapshotPut', async () => 'old');
    const newPut = t.mock.method(next.client, 'snapshotPut', async () => 'new');

    plugin['setSession'](previous.value);
    const oldRun = start();
    await previousStarted;
    plugin['setSession'](next.value);
    const newRun = start();
    await nextStarted;
    finishPrevious();
    await oldRun;
    assert.equal(start(), newRun);
    assert.equal(oldPut.mock.callCount(), 0);
    finishNext();
    await newRun;
    assert.equal(newPut.mock.callCount(), 1);
    assert.equal(start(), undefined);
});
