// Rotation authenticates live heads and unresolved copies. Historical reads use their own envelope.
import { concat, hex, PART_SIZE, randomBytes, sha256, unhex } from "../../../../protocol/ownsync";
import { MAX_MARK } from "../../../../server/src/wire";

export interface Position { epoch: number; opening: string; seq: number }
export interface HeadListRef extends Position { chunks: string[] }
export interface ListEntry { item: string; rev: number; n: number; digest: Uint8Array }
type Candidate = { item: string; rev: number; epoch: number; head: Uint8Array };
type Role = "live" | "unresolved";
export const listEntryBytes = 64; // item[16], accepting revision u64, slot u64, SHA-256[32]
const rowsPerPage = Math.floor(PART_SIZE / listEntryBytes);
const text = new TextEncoder();
const nat = (v: number) => Number.isSafeInteger(v) && v >= 0;

export async function listEntry(h: Pick<Candidate, "item" | "rev" | "head">, n: number): Promise<ListEntry> {
    return { item: h.item, rev: h.rev, n, digest: await sha256(h.head) };
}

export async function publicationEntry(epoch: number, h: Candidate, n: number,
    previous?: Awaited<ReturnType<typeof openHeadList>>) {
    if (!nat(h.epoch) || h.epoch > epoch || (previous && previous.epoch >= epoch)) throw Error("Wrong publication epoch");
    if (h.epoch === epoch) return undefined;
    if (previous && h.epoch < previous.epoch && !await previous.permits(previous.epoch, h, n, n ? "unresolved" : "live"))
        return undefined;
    return listEntry(h, n);
}

function checkEntry(e: ListEntry) {
    if (!/^[0-9a-f]{32}$/.test(e.item) || !nat(e.rev) || !e.rev || !nat(e.n) || e.digest.length !== 32)
        throw Error("Invalid rotation list entry");
}

async function key(vault: Uint8Array, vmk: Uint8Array, p: Position) {
    if (vault.length !== 16 || vmk.length !== 32 || !nat(p.epoch) || !p.epoch || !/^[0-9a-f]{64}$/.test(p.opening) || !nat(p.seq))
        throw Error("Invalid rotation coordinates");
    const raw = await crypto.subtle.importKey("raw", vmk, "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: vault, info: text.encode("ownsync/v1/engine/head-list") },
        raw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
function algo(vault: Uint8Array, p: Position, page: number, count: number, iv: Uint8Array) {
    return { name: "AES-GCM", iv, additionalData: text.encode(JSON.stringify(["ownsync/engine", 1, "head-list", hex(vault), p.epoch, p.opening, p.seq, page, count])) };
}
// Unsigned big-endian item, revision and slot are also the on-disk sort key.
function compare(a: Uint8Array, b: Uint8Array, length = 32) {
    for (let i = 0; i < length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
    return 0;
}
function checkOrder(pages: Uint8Array[]) {
    let prior: Uint8Array | undefined, head = 0;
    for (const page of pages) {
        const view = new DataView(page.buffer, page.byteOffset, page.length);
        for (let at = 16; at < page.length; at += listEntryBytes) {
            const row = page.subarray(at, at + listEntryBytes);
            if (prior && compare(prior, row) >= 0) throw Error("Unordered rotation coordinate");
            if (prior && compare(prior, row, 16)) head = 0;
            const rev = Number(view.getBigUint64(at + 16));
            const slot = Number(view.getBigUint64(at + 24));
            if (!rev || !nat(rev) || !nat(slot)) throw Error("Invalid rotation coordinate");
            if (!slot) {
                if (head) throw Error("Duplicate rotation head");
                head = rev;
            }
            prior = row;
        }
    }
}

export async function sealHeadList(vault: Uint8Array, vmk: Uint8Array, p: Position, entries: ListEntry[],
    upload: (id: string, sealed: Uint8Array) => Promise<void>, fetch: FetchPage, check = (_bytes:number) => {}): Promise<HeadListRef> {
    const count = Math.max(1, Math.ceil(entries.length / rowsPerPage));
    if (count > MAX_MARK) throw Error("Rotation list exceeds chunk capacity");
    const clearBytes = count * 16 + entries.length * listEntryBytes;
    const largestPage = Math.min(entries.length, rowsPerPage) * listEntryBytes + 16;
    check(clearBytes + largestPage + 28);
    entries = entries.slice().sort((a,b) => a.item < b.item ? -1 : a.item > b.item ? 1 : a.rev-b.rev || a.n-b.n);
    vault = vault.slice();
    p = { ...p };
    const listId = randomBytes(16), pages: Uint8Array[] = [], chunks: string[] = [];
    for (let page = 0; page < count; page++) {
        const slice = entries.slice(page * rowsPerPage, (page + 1) * rowsPerPage);
        const clear = new Uint8Array(16 + slice.length * listEntryBytes), view = new DataView(clear.buffer);
        clear.set(listId);
        for (const [i, e] of slice.entries()) {
            checkEntry(e);
            const at = 16 + i * listEntryBytes;
            clear.set(unhex(e.item), at);
            view.setBigUint64(at + 16, BigInt(e.rev));
            view.setBigUint64(at + 24, BigInt(e.n));
            clear.set(e.digest, at + 32);
        }
        pages.push(clear);
    }
    checkOrder(pages);
    const aes = await key(vault, vmk, p);
    for (const [page, clear] of pages.entries()) {
        const iv = randomBytes(12);
        const sealed = concat(iv, new Uint8Array(await crypto.subtle.encrypt(algo(vault, p, page, count, iv), aes, clear)));
        const id = hex(await sha256(sealed));
        await upload(id, sealed);
        chunks.push(id);
    }
    const ref = { ...p, chunks };
    pages.length = 0;
    await readPages(vault, vmk, ref, fetch);
    return ref;
}

type FetchPage = (id: string) => Promise<Uint8Array>;
// Atomically store the first valid reference for this vault and epoch, or return the one already stored.
type Remember = (ref: HeadListRef) => Promise<HeadListRef>;
export async function openHeadList(vault: Uint8Array, vmk: Uint8Array, ref: HeadListRef,
    fetch: FetchPage, verified: Pick<Position, "epoch" | "opening">, remember: Remember) {
    const { epoch, opening, seq } = ref, chunks = [...ref.chunks];
    if (opening !== verified.opening || epoch !== verified.epoch) throw Error("Wrong epoch-opening record");
    const snapshot = { epoch, opening, seq, chunks };
    const list = await readPages(vault, vmk, snapshot, fetch);
    const first = await remember(snapshot);
    if (first.epoch !== epoch || first.opening !== opening || first.seq !== seq ||
        first.chunks.length !== chunks.length || chunks.some((id, i) => id !== first.chunks[i])) throw Error("Competing rotation list");
    return list;
}

async function readPages(vault: Uint8Array, vmk: Uint8Array, ref: HeadListRef, fetch: FetchPage) {
    const { epoch, opening, seq } = ref, chunks = Array.from(ref.chunks), p = { epoch, opening, seq };
    if (!chunks.length || chunks.length > MAX_MARK) throw Error("Invalid rotation list length");
    vault = vault.slice();
    const aes = await key(vault, vmk, p), pages: Uint8Array[] = [];
    let listId: string | undefined;
    for (const [page, id] of chunks.entries()) {
        const bytes = await fetch(id);
        if (bytes.length < 44 || bytes.length > PART_SIZE + 44 || hex(await sha256(bytes)) !== id) throw Error("Invalid rotation chunk");
        const clear = await crypto.subtle.decrypt(algo(vault, p, page, chunks.length, bytes.subarray(0, 12)), aes, bytes.subarray(12));
        const data = new Uint8Array(clear);
        const stamp = hex(data.subarray(0, 16));
        if ((listId !== undefined && stamp !== listId) || (data.length - 16) % listEntryBytes ||
            (page + 1 < chunks.length && data.length !== 16 + rowsPerPage * listEntryBytes) ||
            (chunks.length > 1 && data.length === 16)) throw Error("Invalid rotation page");
        listId = stamp;
        pages.push(data);
    }
    checkOrder(pages);
    const length = (pages.length-1)*rowsPerPage + (pages[pages.length-1]!.length-16)/listEntryBytes;
    return {
        epoch, seq, async permits(currentEpoch: number, h: Candidate, n: number, role: Role) {
            if (currentEpoch !== epoch || !nat(h.epoch) || h.epoch > epoch || !nat(n) || ((n === 0) !== (role === "live"))) return false;
            if (h.epoch === epoch) return true; // The caller must still open and check the packet's AEAD.
            if (!/^[0-9a-f]{32}$/.test(h.item) || !nat(h.rev)) return false;
            const target = new Uint8Array(32), view = new DataView(target.buffer);
            target.set(unhex(h.item));
            view.setBigUint64(16, BigInt(h.rev));
            view.setBigUint64(24, BigInt(n));
            let lo = 0, hi = length;
            while (lo < hi) {
                const mid = Math.floor((lo + hi) / 2);
                const page = pages[Math.floor(mid / rowsPerPage)]!;
                const at = 16 + (mid % rowsPerPage) * listEntryBytes;
                const row = page.subarray(at, at + listEntryBytes), order = compare(row,target);
                if (order < 0) lo = mid + 1;
                else if (order > 0) hi = mid;
                else return compare(row.subarray(32), await sha256(h.head)) === 0;
            }
            return false;
        }
    };
}
