import * as P from "../../../../protocol/ownsync.ts";
import {MAX_CHUNK, CHUNK_OVERHEAD} from "../../../../server/src/wire.ts";
import type {VaultKeys} from "../../keys";

export interface LegacyVersion { u: string; s?: 1 }
export function validLegacy(v: LegacyVersion) {
    return !!v && typeof v.u === "string" && v.u.length > 0 && new TextEncoder().encode(v.u).length <= 64 && (v.s === undefined || v.s === 1);
}
export async function openLegacyChunk(keys: Pick<VaultKeys,"vaultId"|"keyFor">, version: LegacyVersion,
    index: number, name: string, length: number, sealed: Uint8Array) {
    if (length > MAX_CHUNK || sealed.length > length + CHUNK_OVERHEAD) throw Error("Invalid legacy chunk size");
    const first = keys.keyFor(0);
    if (!first) throw Error("Missing legacy naming key");
    const opened = await P.openEnvelope(sealed, keys.vaultId, P.unhex(name), epoch => keys.keyFor(epoch));
    if (opened.kind !== P.KIND.chunk || opened.plaintext.length !== length) throw Error("Invalid legacy chunk");
    const actual = version.s === 1
        ? await P.scopedChunkName(first, keys.vaultId, version.u, index, opened.plaintext)
        : await P.chunkName(first, keys.vaultId, opened.plaintext);
    if (P.hex(actual) !== name) throw Error("Legacy chunk hash mismatch");
    return opened.plaintext;
}
