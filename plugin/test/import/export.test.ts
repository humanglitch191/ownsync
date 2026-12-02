import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { checkCollection, checkSnapshotParts, exportSources, recentlyDeleted } from '../../src/import/export';
import type { Inventory } from '../../src/import/export';

test('every export source has to be inventoried and independently matched, including empty sources', () => {
    const empty: Inventory = Object.fromEntries(Object.keys(exportSources).map(s => [s, new Map()]));
    assert.deepEqual(checkCollection(empty, empty, 0, 0), { state: 'verified' });
    for (const s of Object.keys(exportSources) as (keyof Inventory)[]) {
        const partial = { ...empty }; delete partial[s];
        assert.deepEqual(checkCollection(partial, empty, 0, 0), { state: 'incomplete', incomplete: [s] });
        assert.equal(checkCollection({ ...empty, [s]: new Map([['version', 'digest1']]) },
            { ...empty, [s]: new Map([['version', 'digest2']]) }, 1, 1).state, 'incomplete');
    }
    assert.deepEqual(checkCollection(empty, empty, 9, 8), { state: 'needs another device', required: 9, shortfall: 1 });
});
test('snapshot envelopes must match the ledger in order and notes-only status must be known', async () => {
    const parts = [Uint8Array.of(1), Uint8Array.of(2)];
    const entry = { parts: parts.map(p => createHash('sha256').update(p).digest('hex')), day: 1, epoch: 0, notesOnly: true, takenAt: 1 };
    assert.ok(await checkSnapshotParts(entry, parts));
    for (const wrong of [[parts[0]!], [...parts].reverse(), [parts[0]!, parts[0]!]])
        assert.equal(await checkSnapshotParts(entry, wrong), false);
});
test('Recently Deleted uses the remaining original 30 days', () => {
    const day = 86400000;
    assert.deepEqual(recentlyDeleted(day, 30 * day), { deleted: day, expires: 31 * day, remaining: day });
    assert.equal(recentlyDeleted(day, 32 * day).remaining, 0);
    assert.throws(() => recentlyDeleted(2, 1));
});
