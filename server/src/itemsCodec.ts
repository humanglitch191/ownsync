// Binary item frames shared by the device and the Worker.
import { MAX_CHUNK, MAX_MARK } from "./wire";
import type { Pointer } from "./itemsHistory";

export type Content = { head: Uint8Array; chunks: string[] };
export type ItemList<T> = Iterable<T> & { readonly length: number };
export type VersionKey = { rev: number; n: number };
export type Put = Content & {
	item: string; inc: string; op: string; path: string; deleted: boolean; hold: boolean; epoch: number; expect: number;
	keep: ItemList<Content>; release: ItemList<VersionKey>;
};
export type Head = Content & Omit<Put, keyof Content | "expect" | "hold" | "keep" | "release"> & { rev: number; seq: number; at: number };
export type VersionInfo = VersionKey & { item: string; reason: string; at: number; headAt: number; size: number };
export type PutAnswer = { t: "ok"; op: string; rev: number } |
{ t: "refused"; op: string; reason: string; head: Head | null };
export function packRefs(refs: Pointer[]) {
	const result = new Uint8Array(refs.length * 24), view = new DataView(result.buffer);
	for (const [i, ref] of refs.entries()) {
		if (!/^[a-f0-9]{32}$/.test(ref.item) || !Number.isSafeInteger(ref.rev) || ref.rev < 1) throw new RangeError("bad snapshot pointer");
		for (let j = 0; j < 16; j++) result[i * 24 + j] = parseInt(ref.item.slice(j * 2, j * 2 + 2), 16);
		view.setBigUint64(i * 24 + 16, BigInt(ref.rev));
	}
	return result;
}
export function unpackRefs(data: Uint8Array): Pointer[] {
	if (data.length % 24) throw new RangeError("partial snapshot pointer");
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	return Array.from({ length: data.length / 24 }, (_, i) => {
		const rev = Number(view.getBigUint64(i * 24 + 16));
		if (!Number.isSafeInteger(rev) || !rev) throw new RangeError("invalid revision");
		return { item: Array.from(data.subarray(i * 24, i * 24 + 16), b => b.toString(16).padStart(2, "0")).join(""), rev };
	});
}

type Field = "putFlags" | "id" | "tag" | "uint" | "bool" | "blob" | "text" | "refs" | "tags" | "currentHead";
type Shape = { readonly [field: string]: Field | Shape | readonly [Shape] };
function isList(field: Shape | readonly [Shape]): field is readonly [Shape] {
	return Array.isArray(field);
}
type Value<F> = F extends "id" | "tag" | "text" ? string : F extends "uint" ? number : F extends "bool" | "putFlags" ? boolean :
	F extends "currentHead" ? Head | null : F extends "blob" ? Uint8Array : F extends "refs" ? Pointer[] : F extends "tags" ? string[] :
	F extends readonly [infer S] ? ItemList<Value<S>> : F extends Shape ? { -readonly [K in keyof F]: Value<F[K]> } : never;
type Frames<T extends Record<string, Shape>> = { [K in keyof T]: { t: K } & Value<T[K]> & (T[K] extends {deleted: "putFlags"} ? {hold: boolean} : unknown) }[keyof T];

const content = { head: "blob", chunks: "tags" } as const;
const key = { rev: "uint", n: "uint" } as const;
const head = { item: "id", inc: "id", op: "id", path: "tag", deleted: "bool", epoch: "uint", rev: "uint", seq: "uint", at: "uint", ...content } as const;
const snapshot = { id: "id", epoch: "uint", refs: "refs", names: "blob", chunks: "tags" } as const;
const client = {
	put: { op: "id", epoch: "uint", item: "id", inc: "id", expect: "uint", path: "tag", deleted: "putFlags", ...content, keep: [content], release: [key] },
	since: { seq: "uint" }, versions: { item: "id" }, version: { item: "id", ...key },
	chunkPut: { id: "tag", epoch: "uint", sealed: "blob" }, chunkGet: { id: "tag" },
	snapshotPut: snapshot, snapshots: {}, snapshotDelete: { id: "id" }, relay: { item: "id", sealed: "blob" },
} as const satisfies Record<string, Shape>;
const server = {
	ok: { op: "id", rev: "uint" }, refused: { op: "id", reason: "text", head: "currentHead" },
	item: head, more: { seq: "uint" }, done: { seq: "uint" },
	versionInfo: { item: "id", ...key, at: "uint", reason: "text", size: "uint" }, versionsDone: { item: "id" },
	version: { item: "id", ...key, value: head }, missingVersion: { item: "id", ...key },
	chunk: { id: "tag", sealed: "blob" }, chunkMissing: { id: "tag" }, chunkAnswer: { id: "tag", reason: "text" },
	snapshot: { ...snapshot, at: "uint" }, snapshotsDone: {}, snapshotAnswer: { id: "id", reason: "text" },
	relay: { item: "id", sealed: "blob" },
	// Appended last (code 176): never renumber the entries above. The rotation answer table
	// begins at 176 in its own code space, so this one code is shared; isItemServerFrame
	// tells the two apart by frame length.
	versionsMore: { item: "id", ...key },
} as const satisfies Record<string, Shape>;
type SnapshotParts<F> = F extends { t: "snapshotPut" | "snapshot" } ? F & { part?: number; count?: number } :
	F extends { t: "snapshots" } ? F & { id?: string; part?: number } : F;
// A paged versions request on its own code, with the clash page's keyset cursor style.
// The plain versions frame is unchanged so pre-paging plugins keep their exact wire form.
export type VersionsPage = { t: "versionsPage"; item: string; rev: number; n: number };
export type ItemClientFrame = SnapshotParts<Frames<typeof client>> | VersionsPage;
export type ItemServerFrame = SnapshotParts<Frames<typeof server>>;

// Codes run in declaration order in this protocol version. The legacy wire ends below 128.
const CLIENT_BASE = 128, SERVER_BASE = 160;
const hex = Array.from({ length: 256 }, (_, n) => n.toString(16).padStart(2, "0"));
const utf8 = new TextEncoder(), readText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class Writer {
	parts: Uint8Array[] = [];
	uint(n: number, width: 1 | 4 | 8) {
		if (!Number.isSafeInteger(n) || n < 0 || (width < 8 && n >= 2 ** (8 * width))) throw new RangeError("integer out of range");
		const b = new Uint8Array(width), v = new DataView(b.buffer);
		if (width === 8) v.setBigUint64(0, BigInt(n)); else if (width === 4) v.setUint32(0, n); else b[0] = n;
		this.parts.push(b);
	}
	id(s: string, width: number) {
		if (typeof s !== "string" || s.length !== width * 2 || !/^[a-f0-9]+$/.test(s)) throw new RangeError("bad ID");
		this.parts.push(Uint8Array.from(s.match(/../g)!, v => parseInt(v, 16)));
	}
	blob(b: Uint8Array) {
		this.uint(b.length, 4);
		this.parts.push(b);
	}
	object(shape: Shape, o: Record<string, unknown>) {
		for (const [k, f] of Object.entries(shape)) {
			const v = o[k];
			switch (f) {
				case "currentHead":
					this.uint(v === null ? 0 : 1, 1);
					if (v !== null) this.object(head, v as Record<string, unknown>);
					break;
				case "id":
					this.id(v as string, 16);
					break;
				case "tag":
					this.id(v as string, 32);
					break;
				case "uint":
					this.uint(v as number, 8);
					break;
				case "putFlags":
					// Bit zero is the original deletion flag. Older decoders reject the hold bit.
					this.uint(Number(v) | (o.hold ? 2 : 0), 1);
					break;
				case "bool":
					this.uint(Number(v), 1);
					break;
				case "text":
					this.blob(utf8.encode(v as string));
					break;
				case "blob":
					this.blob(v as Uint8Array);
					break;
				case "refs":
					this.blob(packRefs(v as Pointer[]));
					break;
				case "tags": {
					const tags = v as string[];
					this.uint(tags.length, 4);
					for (const tag of tags) this.id(tag, 32);
					break;
				}
				default:
					if (isList(f)) {
						const list = v as ItemList<Record<string, unknown>>;
						this.uint(list.length, 4);
						for (const entry of list) this.object(f[0], entry);
					} else this.object(f, v as Record<string, unknown>);
			}
		}
	}
	finish() {
		const b = new Uint8Array(this.parts.reduce((n, p) => n + p.length, 0));
		let pos = 0;
		for (const p of this.parts) {
			b.set(p, pos);
			pos += p.length;
		}
		return b;
	}
}
export class ItemSizeError extends RangeError {}

class Reader {
	at = 1;
	private data: Uint8Array;
	constructor(data: Uint8Array) { this.data = data; }
	take(n: number) {
		const at = this.at;
		this.at += n;
		if (this.at > this.data.length) throw new RangeError("truncated frame");
		return this.data.subarray(at, this.at);
	}
	uint(n: 1 | 4 | 8) {
		const b = this.take(n), v = new DataView(b.buffer, b.byteOffset, b.length);
		const result = n === 1 ? b[0]! : n === 4 ? v.getUint32(0) : Number(v.getBigUint64(0));
		if (!Number.isSafeInteger(result)) throw new RangeError("unsafe integer");
		return result;
	}
	id(width: number) { return Array.from(this.take(width), v => hex[v]).join(""); }
	blob() { return this.take(this.uint(4)); }
	// A valid frame can contain many small clash copies. Retain only its bytes,
	// and walk the list again inside the transaction rather than allocating every object at once.
	private list(shape: Shape): ItemList<Record<string, unknown>> {
		const length = this.uint(4);
		if (!length) return [];
		const start = this.at, bytes = this.data;
		for (let i = 0; i < length; i++) this.object(shape);
		return { length, *[Symbol.iterator]() {
			const reader = new Reader(bytes);
			reader.at = start;
			for (let i = 0; i < length; i++) yield reader.object(shape);
		} };
	}
	object(shape: Shape): Record<string, unknown> {
		const result: Record<string, unknown> = {};
		for (const [k, f] of Object.entries(shape)) {
			switch (f) {
				case "currentHead": {
					const flag = this.uint(1);
					if (flag > 1) throw new RangeError("bad head flag");
					result[k] = flag ? this.object(head) : null;
					break;
				}
				case "id":
					result[k] = this.id(16);
					break;
				case "tag":
					result[k] = this.id(32);
					break;
				case "uint":
					result[k] = this.uint(8);
					break;
				case "putFlags": {
					const flags = this.uint(1);
					if (flags > 3) throw new RangeError("bad put flags");
					result[k] = !!(flags & 1);
					result.hold = !!(flags & 2);
					break;
				}
				case "bool": {
					const flag = this.uint(1);
					if (flag > 1) throw new RangeError("bad flag");
					result[k] = !!flag;
					break;
				}
				case "text":
					result[k] = readText.decode(this.blob());
					break;
				case "blob":
					result[k] = this.blob();
					break;
				case "refs":
					result[k] = unpackRefs(this.blob());
					break;
				case "tags": {
					const count = this.uint(4);
					if (count * 32 > this.data.length - this.at) throw new RangeError("bad chunk list");
					if (count > MAX_MARK) throw new ItemSizeError("too many chunks");
					result[k] = Array.from({ length: count }, () => this.id(32));
					break;
				}
				default:
					result[k] = isList(f) ? this.list(f[0]) : this.object(f);
			}
		}
		return result;
	}
	end() { if (this.at !== this.data.length) throw new RangeError("trailing bytes"); }
}
function encode(shapes: Record<string, Shape>, base: number, f: { t: string }) {
	const shape = shapes[f.t];
	if (!shape) throw new RangeError("unknown frame");
	const w = new Writer();
	w.uint(base + Object.keys(shapes).indexOf(f.t), 1);
	w.object(shape, f);
	return w.finish();
}
function decode<S extends Record<string, Shape>>(shapes: S, base: number, b: Uint8Array): Frames<S> {
	const t = Object.keys(shapes)[b[0]! - base];
	if (!t) throw new RangeError("unknown frame");
	const r = new Reader(b), v = r.object(shapes[t]!);
	r.end();
	return { t, ...v } as Frames<S>;
}
// A single-part snapshot keeps the original frame. A multipart frame ends in
// its zero-based part and total. Listing returns part zero; other parts are pulled.
function encodeItem(shapes: Record<string, Shape>, base: number, f: ItemClientFrame | ItemServerFrame) {
	if (f.t === "versionsPage") return encode(versionsPage, 140, f);
	const bytes = encode(shapes, base, f);
	if (f.t !== "snapshotPut" && f.t !== "snapshot" && f.t !== "snapshots") return bytes;
	const trailer = f.t === "snapshots" ? f.id : f.count;
	if ((trailer === undefined) !== (f.part === undefined)) throw new RangeError("incomplete snapshot coordinates");
	if (f.part === undefined) return bytes;
	const w = new Writer();
	w.parts.push(bytes);
	if (f.t === "snapshots") w.id(f.id!, 16);
	w.uint(f.part, 8);
	if (f.t !== "snapshots") w.uint(f.count!, 8);
	return w.finish();
}
function decodeItem<S extends Record<string, Shape>>(shapes: S, base: number, bytes: Uint8Array) {
	const t = Object.keys(shapes)[bytes[0]! - base];
	if (!t || !["snapshotPut", "snapshot", "snapshots"].includes(t)) return decode(shapes, base, bytes) as SnapshotParts<Frames<S>>;
	const r = new Reader(bytes), value = r.object(shapes[t]!);
	if (r.at < bytes.length) {
		if (t === "snapshots") value.id = r.id(16);
		value.part = r.uint(8);
		if (t !== "snapshots") value.count = r.uint(8);
	}
	r.end();
	return {t, ...value} as SnapshotParts<Frames<S>>;
}
export const encodeItemClient = (f: ItemClientFrame) => encodeItem(client, CLIENT_BASE, f);
export const encodeItemServer = (f: ItemServerFrame) => encodeItem(server, SERVER_BASE, f);
export const decodeItemClient = (b: Uint8Array) => decodeItem(client, CLIENT_BASE, b);
export const decodeItemServer = (b: Uint8Array) => decodeItem(server, SERVER_BASE, b);

// One existing chunk allowance per pointer page. The sealed manifest is supplied
// once, inline or through its name chunks. Callers stream pointers in item order.
export const SNAPSHOT_PAGE_REFS = Math.floor(MAX_CHUNK / 24);
export function snapshotPageCapacity(names: Uint8Array, chunks: string[]) {
	return Math.floor((MAX_CHUNK - names.length - JSON.stringify(chunks).length) / 24);
}
export function* snapshotPages(s: Omit<Extract<ItemClientFrame,{t:"snapshotPut"}>, "refs" | "part" | "count">, refs: Iterable<Pointer>, length: number) {
	if (!Number.isSafeInteger(length) || length < 0) throw RangeError("invalid pointer count");
	const capacity = snapshotPageCapacity(s.names,s.chunks);
	if (capacity < (length ? 1 : 0)) throw RangeError("upload the sealed names in chunks first");
	const count = 1 + Math.ceil(Math.max(0, length-capacity) / SNAPSHOT_PAGE_REFS);
	const it = refs[Symbol.iterator]();
	let prev = "";
	for (let part=0; part<count; part++) {
		const page: Pointer[] = [];
		const start = part ? capacity + (part-1)*SNAPSHOT_PAGE_REFS : 0;
		const end = Math.min(length, start + (part ? SNAPSHOT_PAGE_REFS : capacity));
		for (let i=start; i<end; i++) {
			const next = it.next();
			if (next.done || (count > 1 && next.value.item <= prev)) throw RangeError("missing or unordered snapshot pointer");
			prev = next.value.item;
			page.push(next.value);
		}
		if (part === count-1 && !it.next().done) throw RangeError("unexpected snapshot pointer");
		yield {...s, refs:page, ...(count>1 ? {part,count} : {}), ...(part ? {names:new Uint8Array(), chunks:[]} : {})};
	}
}
// versionsMore shares code 176 with the rotation list answer (the rotation table's own
// base): the two never meet on one socket, and the length split is exact — a paged
// versions reply is always 33 bytes, a rotation list answer never is — the same split
// decodeClashPage makes on code 130.
export const isItemServerFrame = (b: Uint8Array) => b[0] !== undefined && b[0] >= SERVER_BASE && b[0] < SERVER_BASE + Object.keys(server).length &&
	(b[0] !== SERVER_BASE + Object.keys(server).indexOf("versionsMore") || b.length === 33);
export const isItemClientFrame = (b: Uint8Array) => b[0] !== undefined &&
	(b[0] >= CLIENT_BASE && b[0] < CLIENT_BASE + Object.keys(client).length || b[0] === 140);

// Read only the fixed prefix, including for a put larger than the frame allowance.
export function writeRefusal(bytes: Uint8Array, reason: string, epoch?: number, current?: (id: string) => Head | undefined): ItemServerFrame | undefined {
	const r = new Reader(bytes), kind = Object.keys(client)[bytes[0]! - CLIENT_BASE];
	if (kind === "put") {
		const op = r.id(16), sentEpoch = r.uint(8);
		if (epoch !== undefined && sentEpoch !== epoch) return { t: "refused", op, reason: "epoch", head: null };
		return { t: "refused", op, reason, head: current?.(r.id(16)) ?? null };
	}
	if (kind === "chunkPut" || kind === "snapshotPut" || kind === "snapshotDelete") {
		const id = r.id(kind === "chunkPut" ? 32 : 16);
		if (epoch !== undefined && kind !== "snapshotDelete" && r.uint(8) !== epoch) reason = "epoch";
		return { t: kind === "chunkPut" ? "chunkAnswer" : "snapshotAnswer", id, reason };
	}
}

// A versions request with a keyset cursor lists unresolved copies across the vault.
const clashPage = { versions: { item: "id", rev: "uint", n: "uint" } } as const;
export const encodeClashPage = (after: { item: string; rev: number; n: number }) => encode(clashPage, 130, { t: "versions", ...after });
export const decodeClashPage = (bytes: Uint8Array) => bytes[0] === 130 && bytes.length === 33 ? decode(clashPage, 130, bytes) : undefined;

// A paged versions request with the same keyset cursor style, on its own code: the clash
// page above already owns the plain versions code with this 33-byte form. Code 140 follows
// the rotation requests (138-139) at the end of the client code space.
const versionsPage = { versionsPage: { item: "id", ...key } } as const;
export const encodeVersionsPage = (after: { item: string; rev: number; n: number }) => encode(versionsPage, 140, { t: "versionsPage", ...after });
export const decodeVersionsPage = (bytes: Uint8Array) => bytes[0] === 140 && bytes.length === 33 ? decode(versionsPage, 140, bytes) : undefined;

const listRef = { epoch: "uint", opening: "tag", seq: "uint", chunks: "tags" } as const;
export type RotationRef = { epoch: number; opening: string; seq: number; chunks: string[] };
const rotation = { installList: listRef, rotationList: {} } as const;
const rotationAnswer = { rotationList: { activeEpoch: "uint", ...listRef }, rotationRefused: { reason: "text" }, noList: { activeEpoch: "uint" } } as const;
export const encodeRotation = (f: Frames<typeof rotation>) => encode(rotation, 138, f);
export const decodeRotation = (b: Uint8Array) => decode(rotation, 138, b);
export const isRotation = (b: Uint8Array) => b[0] === 138 || b[0] === 139;
export const encodeRotationAnswer = (f: Frames<typeof rotationAnswer>) => encode(rotationAnswer, 176, f);
export const decodeRotationAnswer = (b: Uint8Array) => decode(rotationAnswer, 176, b);
