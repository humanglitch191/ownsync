// A dedicated, authenticated socket. A disconnect rejects read() and discards this scan.
import { isItemServerFrame, decodeItemServer, decodeRotationAnswer, encodeClashPage, encodeItemClient, encodeRotation } from "../../../../server/src/itemsCodec";
import { listEntryBytes, openHeadList, publicationEntry, sealHeadList, type HeadListRef, type ListEntry } from "./headList";

interface RotationWire { send(bytes: Uint8Array): void; read(): Promise<Uint8Array> }
type Opened = Awaited<ReturnType<typeof openHeadList>>;
type ChainKeys = { vmk: Uint8Array; opening: string };
type ChainEntry = Pick<HeadListRef, "epoch" | "opening">;
type Remember = Parameters<typeof openHeadList>[5];

async function answer(w: RotationWire, includeHeads = false) {
    // A subscribed scanner can receive item broadcasts between request and reply.
    for (;;) {
        const bytes = await w.read();
        if (!isItemServerFrame(bytes)) return decodeRotationAnswer(bytes);
        const f = decodeItemServer(bytes);
        if (f.t !== "relay" && (includeHeads || f.t !== "item")) return f;
    }
}

export async function heads(w: RotationWire, epoch: number, previous?: Opened, check = (_bytes:number) => {}) {
    const entries = new Map<string, ListEntry>();
    let seq = 0;
    for (;;) {
        w.send(encodeItemClient({ t: "since", seq }));
        for (;;) {
            const f = await answer(w, true);
            if (f.t === "more") { seq = f.seq; break; }
            if (f.t === "done") return { seq: f.seq, entries: [...entries.values()] };
            if (f.t !== "item") throw Error("Incomplete rotation head scan");
            const e = await publicationEntry(epoch, f, 0, previous);
            if (e) {
                check((entries.size + Number(!entries.has(f.item))) * listEntryBytes);
                entries.set(f.item, e);
            }
            else entries.delete(f.item);
        }
    }
}
export async function clashes(w: RotationWire, epoch: number, previous?: Opened, check = (_bytes:number) => {}) {
    let after = { item: "0".repeat(32), rev: 0, n: 0 };
    const entries: ListEntry[] = [];
    for (;;) {
        w.send(encodeClashPage(after));
        for (;;) {
            const f = await answer(w);
            if (f.t === "more") break;
            if (f.t === "versionsDone") return entries;
            if (f.t !== "version") throw Error("Incomplete rotation clash scan");
            const e = await publicationEntry(epoch, f.value, f.n, previous);
            if (e) { check((entries.length + 1) * listEntryBytes); entries.push(e); }
            after = { item: f.item, rev: f.rev, n: f.n };
        }
    }
}
function pages(w: RotationWire) {
    return async (id: string) => {
        w.send(encodeItemClient({ t: "chunkGet", id }));
        const f = await answer(w);
        if (f.t !== "chunk" || f.id !== id) throw Error("Missing rotation page");
        return f.sealed;
    };
}
export async function stage(w: RotationWire, vault: Uint8Array, vmk: Uint8Array, position: Omit<HeadListRef, "chunks">, entries: ListEntry[], check = (_bytes:number) => {}) {
    return sealHeadList(vault, vmk, position, entries, async (id, sealed) => {
        w.send(encodeItemClient({ t: "chunkPut", id, sealed, epoch: position.epoch }));
        const f = await answer(w);
        if (f.t !== "chunkAnswer" || f.id !== id || f.reason !== "ok") throw Error("Rotation page upload failed");
    }, pages(w), check);
}

export async function lookup(w: RotationWire) {
    w.send(encodeRotation({t:"rotationList"}));
    const reply = await answer(w);
    if (reply.t !== "rotationList" && reply.t !== "noList") throw Error("Rotation lookup failed");
    return reply;
}
export async function install(w: RotationWire, ref: HeadListRef) {
    w.send(encodeRotation({ ...ref, t: "installList" }));
    const winner = await answer(w);
    if (winner.t !== "rotationList" || winner.activeEpoch !== ref.epoch || winner.epoch !== ref.epoch)
        throw Error("Rotation publication refused");
    return winner;
}
// Kept (the 026 sweep's grep covered only the plugin tree): the server's cross-package tests
// read the winning rotation list through this wrapper.
export function openWinner(w: RotationWire, vault: Uint8Array, vmk: Uint8Array, ref: HeadListRef, verified: ChainEntry, remember: Remember) {
    return openHeadList(vault, vmk, ref, pages(w), verified, remember);
}
// latest and remember use durable device storage, scoped to this vault. keysFor uses the verified membership chain.
export async function publishIfMissing(w: RotationWire, vault: Uint8Array, epoch: number,
    keysFor: (epoch: number) => ChainKeys | Promise<ChainKeys>, latest: HeadListRef | undefined,
    remember: (ref: HeadListRef, sealed: ReadonlyMap<string, Uint8Array>) => Promise<HeadListRef>, check = (_bytes:number) => {}) {
    const response = await lookup(w);
    if (response.activeEpoch !== epoch || !epoch) throw Error("Wrong active epoch");
    const stored = response.t === "rotationList" ? response : undefined;
    if ((stored && stored.epoch > epoch) || (latest && (!stored || latest.epoch > stored.epoch)))
        throw Error("Rotation list rollback");
    let retained = 0;
    const open = async (ref: HeadListRef) => {
        const {vmk, opening} = await keysFor(ref.epoch);
        const sealed = new Map<string, Uint8Array>();
        let sealedBytes = 0;
        const fetchPage = pages(w);
        return openHeadList(vault, vmk, ref, async id => {
            const bytes = await fetchPage(id);
            retained += bytes.byteLength;
            sealedBytes += bytes.byteLength;
            check(retained + sealedBytes);
            sealed.set(id, bytes);
            return bytes;
        }, {epoch:ref.epoch, opening}, candidate => remember(candidate, sealed));
    };
    const previous = stored ? await open(stored) : undefined;
    if (previous?.epoch === epoch) return previous;
    const {vmk, opening} = await keysFor(epoch);
    const scan = await heads(w, epoch, previous, bytes => check(retained + bytes));
    retained += scan.entries.length * listEntryBytes;
    const copies = await clashes(w, epoch, previous, bytes => check(retained + bytes));
    retained += copies.length * listEntryBytes;
    const ref = await stage(w, vault, vmk, {epoch, opening, seq:scan.seq}, scan.entries.concat(copies), bytes => check(retained + bytes));
    return open(await install(w, ref));
}
