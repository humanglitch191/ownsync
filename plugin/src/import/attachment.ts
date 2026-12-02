import { chunkName, hex, scopedChunkName } from '../../../protocol/ownsync';
import { MAX_CHUNK } from '../../../server/src/wire';
import type { Ref } from './legacyTypes';
import { visiblePath } from '../core/table/path';
import type { Row } from './legacyTypes';
import type { AttachmentSource } from './store';

export interface NamingKey { first: Uint8Array; vault: Uint8Array }
type BinaryFile = { kind: 'bytes'; path: string; bytes: Uint8Array } | { kind: 'missing' | 'unreadable' };
const hash = (key: NamingKey, b: Uint8Array) => chunkName(key.first, key.vault, b).then(hex);

// Check both the whole file and the original format's ordered piece names.
// Never replace a legacy version by a freshly named one during inspection.
export async function verifyAttachment(ref: Ref, bytes: Uint8Array, key: NamingKey) {
    if (ref.n !== bytes.length || !ref.u || ref.s !== undefined && ref.s !== 1 ||
        ref.c.length !== Math.ceil(bytes.length / MAX_CHUNK) || await hash(key, bytes) !== ref.h) return false;
    for (const [i, name] of ref.c.entries()) {
        const part = bytes.subarray(i * MAX_CHUNK, (i + 1) * MAX_CHUNK);
        const actual = ref.s === 1 ? hex(await scopedChunkName(key.first, key.vault, ref.u, i, part)) : await hash(key, part);
        if (actual !== name) return false;
    }
    return true;
}

type BinaryAction = { kind: 'none' } | { kind: 'confirm recorded deletion'; path: string } |
{ kind: 'no provable base: clash copy'; reason: string } |
{ kind: 'create' | 'edit' | 'restore' | 'rename'; path: string; bytes: Uint8Array; ref?: Ref };

export async function planAttachment(source: AttachmentSource, disk: BinaryFile, cut: Row | null | undefined,
    stagedBytes: (version: string) => Promise<Uint8Array | undefined>, key: NamingKey) {
    const pending = source.pending?.request, ref = pending?.data.bytes;
    const confirmed = source.local?.base.bytes;
    const current = disk.kind === 'bytes' ? await hash(key, disk.bytes) : undefined;
    const staged = ref && await stagedBytes(ref.u);
    const evidence = { source, disk, confirmed, current, staged, cut };
    const result = (action: BinaryAction) => ({ ...evidence, action });
    const clash = (reason: string) => result({ kind: 'no provable base: clash copy', reason });
    const path = source.local?.path ?? pending?.data.path ?? source.legacy?.path ?? cut?.path;
    if (!visiblePath(path) || disk.kind === 'bytes' && disk.path !== path) return clash('Unverified attachment placement');
    if (cut === undefined || cut && cut.file !== source.file || pending && pending.file !== source.file)
        return clash('Missing or different cutover identity');
    if (disk.kind === 'unreadable') return clash('Unreadable file');
    if (staged && ref && !await verifyAttachment(ref, staged, key)) return clash('Damaged staged attachment');
    if (source.intent && current && current !== confirmed?.h &&
        !(source.intent.kind === 'write' && current === source.intent.data.bytes.h)) return clash('Uncertain file preimage');
    if (pending?.t === 'del' || source.local?.removed || source.legacy?.removed) {
        if (disk.kind === 'bytes') return clash('File exists alongside a recorded removal');
        return cut?.deleted === null ? result({ kind: 'confirm recorded deletion', path }) : result({ kind: 'none' });
    }
    const dirtyFile = current !== undefined && current !== confirmed?.h &&
        !(source.intent?.kind === 'write' && source.intent.data.bytes.h === current);
    if (ref && dirtyFile && current !== ref.h) return clash('Different file and pending versions');
    const desired = dirtyFile ? current : ref?.h;
    const bytes = desired === current && disk.kind === 'bytes' ? disk.bytes : staged;
    if (cut === null) {
        if (pending?.t === 'set' && pending.base === null && bytes && ref && await verifyAttachment(ref, bytes, key))
            return result({ kind: 'create', path, bytes, ref });
        return clash('No proven attachment creation');
    }
    const from = source.local?.base.path;
    const renamed = from !== undefined && from !== path;
    if (renamed && cut.path !== from && cut.path !== path) return clash('Different attachment renames');
    const to = renamed ? path : cut.path;
    if (desired === undefined || desired === cut.bytes.h) {
        if (pending?.t === 'restore' && cut.deleted !== null || renamed && to !== cut.path) {
            const exact = staged ?? (disk.kind === 'bytes' ? disk.bytes : undefined);
            if (!exact || !await verifyAttachment(cut.bytes, exact, key)) return clash('Placement needs verified bytes');
            return result({ kind: cut.deleted !== null ? 'restore' : 'rename', path: to, bytes: exact, ref: cut.bytes });
        }
        return result({ kind: 'none' });
    }
    if (!bytes || cut.bytes.h !== confirmed?.h) return clash('Missing bytes or concurrent attachment versions');
    return result({ kind: cut.deleted === null ? 'edit' : 'restore', path: to, bytes, ref: desired === ref?.h ? ref : undefined });
}
