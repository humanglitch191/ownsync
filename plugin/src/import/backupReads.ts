import { KIND, MAX_HISTORY_ENVELOPE, concat, docTag, hex, openEnvelope, sha256, unhex, unpackHistory } from '../../../protocol/ownsync';
import { MAX_CHUNK } from '../../../server/src/wire';
import type { LegacyBackupSource } from './backup';
import { snapshotFrames } from './snapshotReader';

interface ReadPorts {
    vault: Uint8Array;
    /** False only when authenticated move status proves there are no backed-up copies. */
    hasBackedHistory?: boolean;
    openingBytes?: number;
    epochs: Iterable<readonly [number, Uint8Array]>;
    /** Authenticated POST against the old /history/list or /snapshot/get endpoint. */
    read(path: '/history/list' | '/snapshot/get', id: Uint8Array): Promise<ArrayBuffer>;
    /** Undefined means a matching legacy missing reply. Transport and refusal errors reject. */
    chunk(name: Uint8Array): Promise<Uint8Array | undefined>;
}

export function legacyBackupReads(port: ReadPorts): Pick<LegacyBackupSource, 'keyFor' | 'snapshotParts' | 'attachment' | 'backedHistory'> {
    const keys = new Map(port.epochs);
    const keyFor = (epoch: number) => keys.get(epoch);
    return {
        keyFor,
        async snapshotParts(id, entry) {
            if (!/^[a-f0-9]{32}$/.test(id) || !entry || !Array.isArray(entry.parts)) throw Error('Invalid snapshot ledger');
            return snapshotFrames(await port.read('/snapshot/get', unhex(id)), entry.parts.length);
        },
        async attachment(ref) {
            if (!Number.isSafeInteger(ref.n) || ref.n < 0 || ref.c.length !== Math.ceil(ref.n / MAX_CHUNK))
                throw Error('Invalid legacy attachment size');
            if (ref.n > (port.openingBytes ?? Infinity)) return undefined;
            const bytes = new Uint8Array(ref.n);
            for (const [i, id] of ref.c.entries()) {
                if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Invalid legacy chunk name');
                const name = unhex(id);
                const envelope = await port.chunk(name);
                if (envelope === undefined) return undefined;
                const { kind, plaintext } = await openEnvelope(envelope, port.vault, name, keyFor);
                if (kind !== KIND.chunk || plaintext.length !== Math.min(MAX_CHUNK, ref.n - i * MAX_CHUNK))
                    throw Error('Invalid legacy chunk');
                bytes.set(plaintext, i * MAX_CHUNK);
            }
            return bytes;
        },
        async *backedHistory(ids) {
            if (port.hasBackedHistory === false) return;
            for (const noteId of ids) for (const [epoch, vmk] of keys) {
                const tag = await docTag(vmk, port.vault, noteId);
                const buffer = await port.read('/history/list', tag), view = new DataView(buffer);
                let at = 0;
                while (at < buffer.byteLength) {
                    if (buffer.byteLength - at < 4) throw Error('Truncated legacy History');
                    const length = view.getUint32(at);
                    at += 4;
                    if (!length || length > MAX_HISTORY_ENVELOPE || at + length > buffer.byteLength) throw Error('Invalid legacy History frame');
                    const envelope = new Uint8Array(buffer, at, length);
                    at += length;
                    const opened = await openEnvelope(envelope, port.vault, tag, key => key === epoch ? vmk : undefined);
                    const copy = opened.kind === KIND.history && unpackHistory(opened.plaintext, noteId);
                    if (!copy) throw Error('Invalid legacy History copy');
                    yield { noteId, id: hex(await sha256(concat(tag, envelope))), ...copy };
                }
            }
        },
    };
}
