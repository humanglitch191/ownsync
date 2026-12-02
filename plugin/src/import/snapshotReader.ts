import {
    KIND, MAX_VAULT_SNAPSHOT_ENVELOPE, MAX_VAULT_SNAPSHOT_PARTS, gunzipVaultSnapshot,
    openEnvelope, unhex, unpackVaultSnapshotPart,
} from '../../../protocol/ownsync';
import { visiblePath } from '../core/table/path';
import { checkSnapshotParts } from './export';
import type { Ref, SnapshotLedgerEntry } from './legacyTypes';

type SnapshotBody = {
    v: 1; id: string; day: number; takenAt: number; notesOnly: boolean;
    notes: { id: string; path: string; text: string }[];
    attachments: { id: string; path: string; ref: Omit<Ref, 'u'> & { u?: string } }[];
};

export function snapshotFrames(buffer: ArrayBuffer, count: number) {
    const parts: Uint8Array[] = [], view = new DataView(buffer);
    let offset = 0;
    while (offset < buffer.byteLength) {
        if (buffer.byteLength - offset < 6) throw Error('Truncated snapshot frame');
        const index = view.getUint16(offset), length = view.getUint32(offset + 2);
        offset += 6;
        if (index >= count || parts[index] || !length || length > MAX_VAULT_SNAPSHOT_ENVELOPE || offset + length > buffer.byteLength)
            throw Error('Invalid snapshot frame');
        parts[index] = new Uint8Array(buffer, offset, length);
        offset += length;
    }
    return parts;
}

export async function openSnapshot(id: string, entry: SnapshotLedgerEntry, parts: Uint8Array[],
    vault: Uint8Array, keyFor: (epoch: number) => Uint8Array | undefined, jsonLimit?: number) {
    if (!/^[a-f0-9]{32}$/.test(id) || !entry || !Array.isArray(entry.parts) ||
        entry.parts.length > MAX_VAULT_SNAPSHOT_PARTS || !await checkSnapshotParts(entry, parts))
        throw Error('Incomplete or damaged snapshot ' + id);
    const key = keyFor(entry.epoch);
    if (!key) throw Error('Missing key for snapshot ' + id);
    async function* opened() {
        for (const [index, envelope] of parts.entries()) {
            const part = await openEnvelope(envelope, vault, unhex(id), epoch => epoch === entry.epoch ? key : undefined);
            if (part.kind !== KIND.vaultSnapshot) throw Error('Invalid snapshot kind');
            const meta = unpackVaultSnapshotPart(part.plaintext);
            if (meta.id !== id || meta.day !== entry.day || meta.takenAt !== entry.takenAt ||
                meta.partIndex !== index || meta.partCount !== parts.length) throw Error('Invalid snapshot part order or identity');
            yield meta.bytes;
        }
    }
    const body = JSON.parse(await gunzipVaultSnapshot(opened(), jsonLimit)) as SnapshotBody;
    if (!body || body.v !== 1 || body.id !== id || body.day !== entry.day || body.takenAt !== entry.takenAt ||
        body.notesOnly !== entry.notesOnly || !Array.isArray(body.notes) || !Array.isArray(body.attachments) ||
        body.notesOnly && body.attachments.length) throw Error('Invalid snapshot contents');
    const paths = new Set<string>(), ids = new Set<string>();
    for (const [list, note] of [[body.notes, true], [body.attachments, false]] as const) {
        for (const item of list) {
            if (!item || typeof item.id !== 'string' || !item.id || !visiblePath(item.path) || item.path.endsWith('.md') !== note ||
                paths.has(item.path) || ids.has(item.id)) throw Error('Invalid snapshot file');
            paths.add(item.path); ids.add(item.id);
        }
    }
    if (body.notes.some(item => typeof item.text !== 'string') || body.attachments.some(({ ref }) => !ref))
        throw Error('Missing snapshot content');
    return body;
}
