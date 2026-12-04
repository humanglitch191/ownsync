import * as Y from 'yjs';
import type { IndexValue } from './legacyPlaces';
import type { Ref, SnapshotLedgerEntry } from './legacyTypes';

class MissingPrefix extends Error {}

function load(updates: readonly Uint8Array[]) {
    const d = new Y.Doc();
    try {
        for (const u of updates) Y.applyUpdate(d, u);
        if (d.store.pendingStructs || d.store.pendingDs) throw new MissingPrefix('Incomplete legacy Yjs state');
        return d;
    } catch (e) { d.destroy(); throw e }
}
function readText(d: Y.Doc) {
    if ([...d.share.keys()].some(key => key !== 't')) throw Error('Unexpected shared type in legacy note');
    const text = d.getText('t');
    const delta: unknown = text.toDelta();
    if (!Array.isArray(delta) || delta.some((part: unknown) =>
        !part || typeof part !== 'object' || !('insert' in part) || typeof part.insert !== 'string')) throw Error('Unreadable legacy text embed');
    return text.toString();
}
export function noteText(state: Uint8Array) {
    const doc = load([state]);
    try { return readText(doc) } finally { doc.destroy() }
}
export function readIndex(state: Uint8Array | undefined, queued: Uint8Array[]) {
    const doc = load([...(state ? [state] : []), ...queued]);
    try {
        return {
            names: new Map(doc.getMap<IndexValue>('notes').entries()),
            snapshots: new Map(doc.getMap<SnapshotLedgerEntry>('snapshots').entries()),
        }
    } finally { doc.destroy() }
}
export function combinedState(states: Uint8Array[]) {
    const doc = load(states);
    try {
        const state = Y.encodeStateAsUpdate(doc);
        const reverse = load([...states].reverse());
        try {
            if (!same(state, Y.encodeStateAsUpdate(reverse))) throw Error('Inconsistent stored Yjs identities');
        } finally { reverse.destroy() }
        return { state, text: readText(doc) };
    } finally { doc.destroy() }
}
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);
// An incremental backup may need its saved agreement as a prefix. A complete
// unrelated document under the same ID is a different case.
export function coversDiskBase(states: Uint8Array[], base: Uint8Array) {
    try { return covers(combinedState(states).state, base) }
    catch (error) {
        if (error instanceof MissingPrefix) return covers(combinedState([base, ...states]).state, base);
        throw error;
    }
}

// Compare serialized histories too: clock coverage alone accepts two copied
// writers which used the same clock for different characters.
export function covers(local: Uint8Array, other: Uint8Array) {
    const a = load([local]);
    try {
        if (!Y.snapshotContainsUpdate(Y.snapshot(a), other)) return false;
        const b = load([other, local]);
        try { return same(Y.encodeStateAsUpdate(a), Y.encodeStateAsUpdate(b)) } finally { b.destroy() }
    } finally { a.destroy() }
}

export function compareStates(local: Uint8Array, cut: Uint8Array, queued: Uint8Array[], confirmed?: Uint8Array) {
    const docs: Y.Doc[] = [];
    const open = (states: Uint8Array[]) => { const doc = load(states); docs.push(doc); return doc };
    try {
        const mine = open([local]), theirs = open([cut]);
        const a = open([cut, local]), b = open([local, cut]);
        // Equal clocks alone would also accept a copied identity with different contents.
        if (!same(Y.encodeStateAsUpdate(a), Y.encodeStateAsUpdate(b))) throw Error('Inconsistent legacy Yjs identities');
        const mineSnap = Y.snapshot(mine), cutSnap = Y.snapshot(theirs);
        // snapshotContainsUpdate includes the delete set, including deletes with no new clock.
        let proof: 'caught up' | 'behind' | 'unproven' = 'unproven';
        const hasCut = Y.snapshotContainsUpdate(mineSnap, cut);
        const allInCut = Y.snapshotContainsUpdate(cutSnap, local);
        if (allInCut) proof = hasCut ? 'caught up' : 'behind';
        else if (hasCut || [...mineSnap.sv.keys()].some(client => cutSnap.sv.has(client))) {
            // Every extra struct and deletion must be accounted for by a local pending change.
            const replay = open([cut, ...queued]);
            if (Y.snapshotContainsUpdate(Y.snapshot(replay), local)) proof = hasCut ? 'caught up' : 'behind';
        }
        if (proof === 'behind' && confirmed) {
            // Previously confirmed structs, their contents and their deletion ranges
            // must already be in the cut, even when an outbox entry repeats them.
            const applied = open([confirmed, cut]);
            if (!same(Y.encodeStateAsUpdate(applied), Y.encodeStateAsUpdate(theirs))) proof = 'unproven';
        } else if (proof === 'behind' && !allInCut) proof = 'unproven';
        return { proof, privateDelta: !allInCut, base: readText(theirs), text: readText(a) };
    } finally { for (const doc of docs) doc.destroy() }
}

export function attachmentVersions(states: Uint8Array[]) {
    const doc = load(states);
    try {
        if ([...doc.share.keys()].some(key => key !== 'v')) throw Error('Unexpected shared type in legacy attachment');
        return doc.getArray<Ref>('v').toArray();
    } finally { doc.destroy() }
}

/** The released note planner's outsideDeletion predicate. Legacy state vectors
 * count inserted structs, but do not record which of them had been deleted. */
export function outsideDeletion(row:{snapshot?:string;vector?:string},state:Uint8Array) {
    const bytes=(s:string)=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
    if(row.snapshot!==undefined)return !Y.snapshotContainsUpdate(Y.decodeSnapshot(bytes(row.snapshot)),state);
    if(row.vector===undefined)return false;
    const seen=Y.decodeStateVector(bytes(row.vector));
    return [...Y.decodeStateVector(Y.encodeStateVectorFromUpdate(state))].some(([id,clock])=>clock>(seen.get(id)??0));
}
export const hasDeletions=(update:Uint8Array)=>Y.decodeUpdate(update).ds.clients.size>0;
