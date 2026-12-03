import { noteHash } from './noteHash';
import { visiblePath } from '../core/table/path';
import { combine } from '../merge/markdown';
import type { NoteSource } from './store';
import { combinedState, compareStates, coversDiskBase, hasDeletions, outsideDeletion, noteText } from './yState';

export type FileObservation = { kind: 'text'; text: string } | { kind: 'missing' | 'unreadable' };
export interface NoteCut { id: string; file: string; path: string; deleted: boolean; state: Uint8Array; snapshot?:string; vector?:string }
export type Placement = { kind: 'create' | 'rename' | 'restore' | 'recorded deletion'; path: string };
export type PlacementPlan = { kind: 'none' } | { kind: 'rename'; from: string; to: string } |
{ kind: 'restore'; path: string } | { kind: 'confirm recorded deletion' | 'placement clash'; path: string };
export type NoteAction = { kind: 'none' } | { kind: 'create'; path: string; text: string } |
{ kind: 'edit'; base: string; text: string; revive: boolean } |
{ kind: 'no provable base: clash copy'; reason: string; texts: string[] };
// null is a verified absence from the map; undefined is an unavailable cutover record.
export async function planNote(source: NoteSource, file: FileObservation, cut: NoteCut | null | undefined, editors: readonly string[] = []) {
    const { entry, body } = source, change = entry?.change ?? entry?.inFlight?.change;
    const placement: Placement | undefined = change && {
        path: change.path, kind: change.t === 'del' ? 'recorded deletion' :
            change.t === 'restore' ? 'restore' : entry?.row || change.basePath ? 'rename' : 'create'
    };
    const result = {
        source, file, editors, cut, placement, placementPlan: { kind: 'none' } as PlacementPlan, confirmed: undefined as string | undefined, localText: undefined as string | undefined,
        state: undefined as Uint8Array | undefined, proof: 'unproven' as 'unproven' | 'behind' | 'caught up' | 'new',
        fileEdit: 'unknown' as 'none' | 'changed' | 'unknown', action: { kind: 'none' } as NoteAction,
    };
    const copies = new Set<string>(editors);
    if (file.kind === 'text') copies.add(file.text);
    if (source.intendedWrite?.kind === 'write') copies.add(source.intendedWrite.text);
    if (entry?.heldText !== undefined) copies.add(entry.heldText);
    function clash(reason: string) {
        result.action = { kind: 'no provable base: clash copy', reason, texts: [...copies] }; return result;
    }
    try {
        const base = entry?.baseState ?? source.oldBase, baseHash = entry?.baseStat?.hash ?? source.oldMeta?.baseHash;
        let mismatchedBaseline = false;
        if (base) {
            const text = noteText(base); copies.add(text);
            mismatchedBaseline = !!baseHash && await noteHash(text) !== baseHash;
            if ((entry?.baseState && !source.oldMeta?.writing || baseHash) && (!baseHash || await noteHash(text) === baseHash)) result.confirmed = text;
        }
        const intended = entry?.intended ? noteText(entry.intended) :
            source.intendedWrite?.kind === 'write' ? source.intendedWrite.text : undefined;
        if (intended !== undefined) copies.add(intended);
        const out = source.queue.map(e => e.data);
        if (entry?.unpublished) out.push(entry.unpublished.update);
        if (body && base) {
            // A replaced document can have a valid Yjs encoding under the same item ID.
            // Independent histories must not be concatenated into plausible-looking text.
            if (!coversDiskBase([body, ...out], base)) throw Error('Stored document does not cover the disk baseline');
        }
        const inputs = [body, base, entry?.intended, ...out].filter((u): u is Uint8Array => u !== undefined);
        if (!inputs.length) return clash('No stored note state');
        const local = combinedState(inputs);
        result.state = local.state; result.localText = local.text; copies.add(local.text);
        if (mismatchedBaseline) return clash('Recorded file hash and baseline disagree');
        if (result.confirmed === undefined && baseHash) {
            // A hash alone cannot reconstruct text. An independently readable
            // candidate with the recorded digest can.
            for (const text of copies) if (await noteHash(text) === baseHash) { result.confirmed = text; break }
        }
        const unchanged = file.kind === 'missing' || (file.kind === 'text' && (file.text === result.confirmed ||
            file.text === intended && (!entry?.intendedHash || await noteHash(file.text) === entry.intendedHash)));
        if (unchanged) result.fileEdit = 'none';
        else if (file.kind === 'text' && result.confirmed !== undefined) result.fileEdit = 'changed';
        if (file.kind === 'unreadable') return clash('File could not be read');
        if (cut === undefined) return clash('Cutover state or mapping unavailable');
        if (cut && (cut.id !== source.id || entry && cut.file !== entry.file)) return clash('Different cutover item');
        if (cut === null && placement?.kind !== 'create') return clash('Missing cutover identity');
        if (placement && !visiblePath(placement.path) || cut && !visiblePath(cut.path)) return clash('Invalid legacy placement');
        let target = local.text, cutText: string | undefined, privateDelta = false;
        if (cut) {
            const incremental = source.queue.filter(e => e.kind === 'update').map(e => e.data);
            if (entry?.unpublished && !entry.unpublished.isSnapshot) incremental.push(entry.unpublished.update);
            const merged = compareStates(local.state, cut.state, incremental, base);
            privateDelta = merged.privateDelta;
            result.proof = merged.proof; cutText = merged.base; target = merged.text; copies.add(cutText);
            if (merged.proof === 'unproven') return clash('Confirmed local operations are not covered by the cut');
            copies.add(target);
        } else result.proof = 'new';
        if (file.kind === 'text' && !unchanged) {
            if (result.confirmed === undefined || source.oldMeta?.writing || source.intendedWrite && source.intendedWrite.kind !== 'write' || intended !== undefined && intended !== result.confirmed)
                return clash('Uncertain disk preimage');
            const merged = combine(result.confirmed, file.text, target);
            if (merged.hunks.length) return clash('Concurrent file and database changes');
            target = merged.text;
        }
        // An editor without a recorded preimage and a held conflict are private observations.
        if (editors.some(t => t !== target && t !== local.text) || entry?.heldText !== undefined && entry.heldText !== target)
            return clash('Separate private editor or held text');
        if (cut && placement) {
            if (placement.kind === 'recorded deletion' && !cut.deleted)
                result.placementPlan = { kind: cut.path === placement.path ? 'confirm recorded deletion' : 'placement clash', path: placement.path };
            else if (placement.kind === 'restore' && cut.deleted)
                result.placementPlan = { kind: 'restore', path: placement.path };
            else if (placement.kind !== 'recorded deletion' && placement.path !== cut.path) {
                const from = change?.t === 'set' ? change.basePath ?? entry?.basePath : undefined;
                result.placementPlan = from === cut.path && !cut.deleted
                    ? { kind: 'rename', from, to: placement.path } : { kind: 'placement clash', path: placement.path };
            }
        }
        if(cut?.deleted && placement?.kind!=='restore'){
            // A later deletion that includes this local document resolves that local work.
            const own=change?.t==='del' && change.snapshot && !outsideDeletion(change,local.state);
            if(own && file.kind==='missing')return result;
            const merged=privateDelta?combinedState([cut.state,local.state]).state:cut.state;
            const outside=outsideDeletion(cut,merged);
            if(!outside && result.fileEdit!=='changed'){
                if(cut.vector!==undefined && (out.some(hasDeletions) || privateDelta && hasDeletions(local.state)))
                    return clash('The old deletion vector cannot identify a deletion-only edit');
                return result;
            }
            result.action={kind:'edit',base:cutText!,text:target,revive:true};
            return result;
        }
        if (!cut && placement) result.action = { kind: 'create', path: placement.path, text: target };
        else if (cut && cutText !== undefined && target !== cutText) result.action = { kind: 'edit', base: cutText, text: target, revive: cut.deleted };
        return result;
    } catch (e) {
        // A damaged component must not conceal other independently readable versions.
        for (const state of [body, entry?.baseState, entry?.intended, source.oldBase, cut?.state]) {
            if (state) try { copies.add(noteText(state)) } catch {/* raw evidence remains on source */ }
        }
        return clash(e instanceof Error ? e.message : 'Unreadable legacy evidence');
    }
}
