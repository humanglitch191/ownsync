import type { RotationRef } from "./itemsCodec";
import { CHUNK_OVERHEAD, MAX_CHUNK, MAX_ENVELOPE, MAX_MARK } from "./wire";
import { CHUNK_GRACE, DAY, DELETED_DAYS, FILE_BYTES, HISTORY_BYTES, HISTORY_COUNT, WINDOW, expiredSnapshots, type Snapshot } from "./itemsHistory";

import { snapshotPageCapacity, packRefs, unpackRefs, type Content, type Put, type Head, type PutAnswer, type VersionInfo, type VersionKey } from "./itemsCodec";
export { packRefs, unpackRefs, type Content, type Head, type ItemList, type Put, type PutAnswer, type VersionInfo, type VersionKey } from "./itemsCodec";
export type RecoveryPolicy = boolean | (() => boolean);
const recoveryEnabled = (policy: RecoveryPolicy) => typeof policy === "function" ? policy() : policy;
export type Metrics = (read: number, written: number, sql?: string) => void;
type HeadRow = { item: string; rev: number; seq: number; at: number; inc: string; op: string; path: string; deleted: number; epoch: number; head: ArrayBuffer; chunks: string; size: number };
type SnapshotRow = { part: number; count: number; id: string; epoch: number; at: number; refs: ArrayBuffer; names: ArrayBuffer; chunks: string };
const fields = "item,rev,seq,at,inc,op,path,deleted,epoch,head,chunks,size";
function isStringList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string");
}
function readChunks(json: string): string[] {
	const chunks: unknown = JSON.parse(json);
	if (!isStringList(chunks)) throw Error("Invalid stored chunk list");
	return chunks;
}
const headFrom = (r: HeadRow): Head => ({
	item: r.item, rev: r.rev, seq: r.seq, at: r.at, inc: r.inc, op: r.op, path: r.path,
	deleted: !!r.deleted, epoch: r.epoch, head: new Uint8Array(r.head), chunks: readChunks(r.chunks),
});
function expiredVersion(reason: string, saved: number, now: number, recovery: boolean) {
	const days = reason === "deleted" ? DELETED_DAYS : recovery ? 30 : 7;
	return reason !== "clash" && saved <= now - days * DAY;
}
class ContentTooLarge extends Error {}
export function dailyWriteLimit(error: unknown) {
	const text = String(error);
	return /\b(?:daily|today)\b|per[- ]day|for (?:the |this )?day/i.test(text) && /writes?|rows written/i.test(text) && /limit|quota|exceed/i.test(text);
}
export function storageRefusal(error: unknown) {
	if (dailyWriteLimit(error)) return "daily";
	if (/\bSQLITE_FULL\b|database or disk is full/i.test(String(error))) return "full";
	return "temporary";
}
function contentRefusal(error: unknown) {
	if (error instanceof MissingChunk) return "chunk";
	if (error instanceof ContentTooLarge) return "size";
	return storageRefusal(error);
}
// The Vault supplies its authenticated session epoch synchronously before each request.
// All operations below are synchronous, including each conditional write transaction.
export class ItemStore {
	private storage: DurableObjectStorage;
	private now: () => number;
	private metrics?: Metrics;
	private readonly moved: boolean;
	constructor(storage: DurableObjectStorage, now = Date.now, metrics?: Metrics, moved = false) {
		this.moved = moved;
		this.storage = storage;
		this.now = now;
		this.metrics = metrics;
	}
	private query<T extends Record<string, SqlStorageValue>>(sql: string, ...args: SqlStorageValue[]): T[] {
		const c = this.storage.sql.exec<T>(sql, ...args);
		const rows = c.toArray();
		this.metrics?.(c.rowsRead, c.rowsWritten, sql);
		return rows;
	}
	init() {
		const schema = `
			CREATE TABLE IF NOT EXISTS engine_heads(item TEXT PRIMARY KEY,rev INTEGER NOT NULL,seq INTEGER NOT NULL,at INTEGER NOT NULL,
				inc TEXT NOT NULL,op TEXT NOT NULL,path TEXT NOT NULL,deleted INTEGER NOT NULL,epoch INTEGER NOT NULL,
				head BLOB NOT NULL,chunks TEXT NOT NULL,size INTEGER NOT NULL) WITHOUT ROWID;
			CREATE UNIQUE INDEX IF NOT EXISTS engine_seq ON engine_heads(seq);
			CREATE UNIQUE INDEX IF NOT EXISTS engine_path ON engine_heads(path) WHERE deleted=0;
			CREATE TABLE IF NOT EXISTS engine_versions(item TEXT NOT NULL,rev INTEGER NOT NULL,seq INTEGER NOT NULL,at INTEGER NOT NULL,
				inc TEXT NOT NULL,op TEXT NOT NULL,path TEXT NOT NULL,deleted INTEGER NOT NULL,epoch INTEGER NOT NULL,
				head BLOB NOT NULL,chunks TEXT NOT NULL,size INTEGER NOT NULL,n INTEGER NOT NULL,reason TEXT NOT NULL,saved INTEGER NOT NULL,
				PRIMARY KEY(item,rev,n)) WITHOUT ROWID;
			CREATE INDEX IF NOT EXISTS engine_clashes ON engine_versions(item,rev,n) WHERE reason='clash';
			CREATE TABLE IF NOT EXISTS engine_chunks(id TEXT PRIMARY KEY, sealed BLOB NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
			CREATE TABLE IF NOT EXISTS engine_snapshots(id TEXT NOT NULL,part INTEGER NOT NULL,count INTEGER NOT NULL,pending INTEGER NOT NULL,lo TEXT,hi TEXT,epoch INTEGER NOT NULL,at INTEGER NOT NULL,
				refs BLOB NOT NULL,names BLOB NOT NULL,chunks TEXT NOT NULL,seq INTEGER NOT NULL,PRIMARY KEY(id,part)) WITHOUT ROWID;
			CREATE INDEX IF NOT EXISTS engine_snapshot_seq ON engine_snapshots(seq);
		`;
		for (const ddl of schema.split(";")) if (ddl.trim()) this.query(ddl);
	}
	cursor() { return this.query<{ seq: number }>("SELECT coalesce(max(seq),0) seq FROM engine_heads")[0]!.seq; }
	private row(item: string) { return this.query<HeadRow>("SELECT * FROM engine_heads WHERE item=?", item)[0]; }
	current(item: string) {
		const r = this.row(item);
		return r && headFrom(r);
	}
	*since(seq: number) {
		const c = this.storage.sql.exec<HeadRow>("SELECT * FROM engine_heads WHERE seq>? ORDER BY seq", seq);
		try { for (const r of c) yield headFrom(r); }
		finally { this.metrics?.(c.rowsRead, c.rowsWritten); }
	}
	*clashes(after: { item: string; rev: number; n: number }) {
		const cursor = this.storage.sql.exec<HeadRow & { n: number }>(`SELECT * FROM engine_versions INDEXED BY engine_clashes
			WHERE reason='clash' AND (item,rev,n)>(?,?,?) ORDER BY item,rev,n`, after.item, after.rev, after.n);
		try { for (const row of cursor) yield { value: headFrom(row), n: row.n }; }
		finally { this.metrics?.(cursor.rowsRead, cursor.rowsWritten); }
	}
	rotationList(): RotationRef | undefined {
		const row = this.query<{ value: string }>("SELECT value FROM settings WHERE key='engineHeadList'")[0];
		if (!row) return;
		const value: unknown = JSON.parse(row.value);
		if (!value || typeof value !== "object" ||
			!("epoch" in value) || typeof value.epoch !== "number" ||
			!("opening" in value) || typeof value.opening !== "string" ||
			!("seq" in value) || typeof value.seq !== "number" ||
			!("chunks" in value) || !isStringList(value.chunks)) throw Error("Invalid stored rotation list");
		return {epoch:value.epoch, opening:value.opening, seq:value.seq, chunks:value.chunks};
	}
	// Called inside the publication transaction, after checking the socket's current authority.
	installRotationList(ref: RotationRef) {
		const { chunks } = ref;
		if (this.rotationList()?.epoch === ref.epoch) return "ok";
		if (!chunks.length || new Set(chunks).size !== chunks.length) return "list";
		for (const id of chunks) if (!this.chunkSize(id)) return "chunk";
		this.query("INSERT INTO settings(key,value) VALUES('engineHeadList',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
			JSON.stringify(ref));
		return "ok";
	}
	private pinned(item: string, fromSeq: number, includeCut = true) {
		const cut = includeCut ? "pending" : "0";
		let pendingCut = -1;
		const pins = new Set<number>();
		const id = new DataView(packRefs([{ item, rev: 1 }]).buffer);
		const first = id.getBigUint64(0), second = id.getBigUint64(8);
		// Compare aligned IDs directly in the packed list. Decode no names or unrelated pointers.
		const cursor = this.storage.sql.exec<{refs: ArrayBuffer; staging:number}>(`SELECT CASE WHEN ${cut} THEN NULL ELSE refs END AS refs,CASE WHEN ${cut} THEN seq ELSE -1 END AS staging FROM engine_snapshots
			WHERE seq>=? AND (${cut} OR lo IS NULL OR ? BETWEEN lo AND hi)`, fromSeq, item);
		for (const {refs,staging} of cursor) {
			// A later page may name any revision present at the first page's cut.
			if (staging >= 0) { pendingCut = staging; continue; }
			const view = new DataView(refs);
			for (let offset = 0; offset < refs.byteLength; offset += 24) {
				if (view.getBigUint64(offset) === first && view.getBigUint64(offset + 8) === second) {
					pins.add(Number(view.getBigUint64(offset + 16)));
					break; // Publication enforces a unique item per snapshot.
				}
			}
		}
		this.metrics?.(cursor.rowsRead, cursor.rowsWritten, "SELECT refs FROM engine_snapshots");
		return { pins, pendingCut };
	}
	private size(c: Content, file: boolean, sharedSizes?: Map<string, number>) {
		if (!c.head.length || c.head.length > MAX_ENVELOPE || c.chunks.length > MAX_MARK) throw new ContentTooLarge();
		const sizes = sharedSizes ?? this.chunkSizes(c.chunks);
		let size = 0;
		for (const id of c.chunks) {
			const s = sizes.get(id);
			if (s === undefined) throw new MissingChunk();
			size += s;
		}
		// The client enforces the uncompressed file size before sealing.
		if (file && size > FILE_BYTES + CHUNK_OVERHEAD * c.chunks.length) throw new ContentTooLarge();
		return size + c.head.length;
	}
	private chunkSizes(ids: string[]) {
		const found = new Map<string, number>();
		// workerd's SQLite caps a statement at 100 bound parameters; batch inside it.
		for (let i = 0; i < ids.length; i += 100) {
			const batch = ids.slice(i, i + 100);
			const rows = this.query<{ id: string; size: number }>(`SELECT id, length(sealed) size FROM engine_chunks WHERE id IN (${batch.map(() => "?").join(",")})`, ...batch);
			for (const r of rows) found.set(r.id, r.size);
		}
		if (this.moved) for (const id of new Set(ids.filter(id => !found.has(id)))) {
			const r = this.query<{ size: number }>("SELECT length(envelope) size FROM chunks WHERE name=unhex(?)", id)[0];
			if (r) found.set(id, r.size);
		}
		return found;
	}
	put(p: Put, currentEpoch: number, recovery: RecoveryPolicy): { answer: PutAnswer; changed?: Head; capacity?: boolean } {
		const refuse = (reason: string, head?: Head): { answer: PutAnswer } => ({ answer: { t: "refused", op: p.op, reason, head: head ?? null } });
		if (p.epoch !== currentEpoch) return refuse("epoch");
		let old: HeadRow | undefined;
		try {
			return this.storage.transactionSync(() => {
				old = this.row(p.item);
				const rejected = (why: string) => refuse(why, old && headFrom(old));
				if ((old?.rev ?? 0) !== p.expect || (old && old.inc !== p.inc)) return rejected("rev");
				const pathChanged = !old || old.path !== p.path || !!old.deleted !== p.deleted;
				if (!p.deleted && pathChanged && this.query("SELECT item FROM engine_heads WHERE path=? AND deleted=0 AND item<>?", p.path, p.item).length) return rejected("path");
				// Conflict copies commonly share chunks with the proposed head. Fetch each
				// chunk size once, while keeping every content and missing-chunk check.
				// Preserve the decoder's lazy list for large conflict sets.
				const sharedSizes = p.keep.length && p.keep.length <= 4 ? this.chunkSizes([...new Set([p, ...p.keep].flatMap(c => c.chunks))]) : undefined;
				const size = this.size(p, true, sharedSizes);
				const keptSizes = Array.from(p.keep, c => this.size(c, true, sharedSizes));
				const rev = p.expect + 1, seq = this.cursor() + 1, now = this.now();
				if (!Number.isSafeInteger(rev) || !Number.isSafeInteger(seq)) return rejected("full");

				const deleting = p.deleted && old && !old.deleted;
				let archive = !!old && (p.hold || !!deleting || Math.floor(old.at / WINDOW) !== Math.floor(now / WINDOW));
				if (old && !archive) {
					const {pendingCut, pins} = this.pinned(p.item, old.seq);
					archive = old.seq <= pendingCut || pins.has(old.rev);
				}
				if (archive) {
					this.query(`INSERT INTO engine_versions SELECT ${fields},0,?,? FROM engine_heads WHERE item=?`,
						deleting ? "deleted" : p.hold ? "hold" : "history", now, p.item);
				}
				const chunks = JSON.stringify(p.chunks);
				if (!old) this.query(`INSERT INTO engine_heads (${fields}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
					p.item, rev, seq, now, p.inc, p.op, p.path, +p.deleted, p.epoch, p.head, chunks, size);
				else {
					// Omitting unchanged path/deleted columns avoids rewriting their partial index.
					const pathSql = pathChanged ? ",path=?,deleted=?" : "";
					this.query(`UPDATE engine_heads SET rev=?,seq=?,at=?,op=?,epoch=?,head=?,chunks=?,size=?${pathSql} WHERE item=?`,
						rev, seq, now, p.op, p.epoch, p.head, chunks, size, ...(pathChanged ? [p.path, +p.deleted] : []), p.item);
				}
				let index = 0;
				for (const kept of p.keep) {
					this.query("INSERT INTO engine_versions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
						p.item, rev, seq, now, p.inc, p.op, p.path, +p.deleted, p.epoch, kept.head, JSON.stringify(kept.chunks), keptSizes[index]!, index+1, "clash", now);
					index++;
				}
				for (const key of p.release) if (key.rev <= p.expect) this.query("UPDATE engine_versions SET reason='resolved',saved=? WHERE item=? AND rev=? AND n=? AND reason='clash'", now, p.item, key.rev, key.n);
				if (archive || p.keep.length || p.release.length) this.prune(p.item, now, recoveryEnabled(recovery));
				const changed = { item: p.item, inc: p.inc, op: p.op, path: p.path, deleted: p.deleted, epoch: p.epoch, rev, seq, at: now, head: p.head, chunks: p.chunks };
				return { answer: { t: "ok" as const, op: p.op, rev }, changed };
			});
		} catch (e) {
			const reason = contentRefusal(e);
			return { ...refuse(reason, old && headFrom(old)), capacity: reason === "full" };
		}
	}
	private versionRows(item: string) {
		return this.query<VersionInfo & {seq:number}>("SELECT item,rev,n,saved at,at AS headAt,reason,size,seq FROM engine_versions WHERE item=? ORDER BY rev DESC,n DESC", item);
	}
	// Physical rows may outlive their retention. Only an exact snapshot pointer
	// makes expired text readable. An unfinished cut can retain additional rows.
	private visible(item: string, fromSeq: number, policy: RecoveryPolicy) {
		const now = this.now(), recovery = recoveryEnabled(policy);
		let pins: Set<number> | undefined;
		return (v: {reason:string;rev:number;n:number}, saved: number) =>
			!expiredVersion(v.reason, saved, now, recovery) || (!v.n && (pins ??= this.pinned(item, fromSeq, false).pins).has(v.rev));
	}
	// The listing runs newest first (rev DESC, n DESC), so a cursor resumes strictly past the row that carried it.
	versions(item: string, recovery: RecoveryPolicy, after?: VersionKey) {
		const copies = this.versionRows(item);
		const visible = this.visible(item, copies.at(-1)?.seq ?? 0, recovery);
		return copies.filter(v => visible(v, v.at) && (!after || v.rev < after.rev || (v.rev === after.rev && v.n < after.n)));
	}
	version(item: string, rev: number, n: number, recovery: RecoveryPolicy) {
		if (!n) {
			const r = this.row(item);
			if (r?.rev === rev) return headFrom(r);
		}
		const r = this.query<HeadRow & {reason:string;saved:number;n:number}>("SELECT * FROM engine_versions WHERE item=? AND rev=? AND n=?", item, rev, n)[0];
		return r && this.visible(item, r.seq, recovery)(r, r.saved) ? headFrom(r) : undefined;
	}
	private prune(item: string, now: number, recovery: boolean) {
		const sampleTime = (v: VersionInfo) => v.reason === "resolved" || v.reason === "hold" ? v.at : v.headAt;
		// Only automatic history shares a sampling window.
		const copies = this.versionRows(item); // newest revision first
		const newestHold = copies.find(v => v.reason === "hold");
		copies.sort((a, b) => sampleTime(b) - sampleTime(a) || b.rev - a.rev);
		let first = Infinity;
		for (const v of copies) if (!v.n) first = Math.min(first, v.seq);
		const { pins, pendingCut } = Number.isFinite(first) ? this.pinned(item, first) : { pins: undefined, pendingCut: -1 };
		let count = 0, bytes = 0;
		const windows = new Set<number>();
		for (const v of copies) {
			if (v.reason === "clash" || (v.n === 0 && (v.seq <= pendingCut || pins?.has(v.rev)))) continue;
			if (!expiredVersion(v.reason, v.at, now, recovery)) {
				if (v.reason === "deleted") continue;
				const window = Math.floor(sampleTime(v) / WINDOW);
				if (count < HISTORY_COUNT && (v === newestHold || bytes + v.size <= HISTORY_BYTES) && (v.reason !== "history" || !windows.has(window))) {
					count++;
					if (v !== newestHold) bytes += v.size;
					if (v.reason === "history") windows.add(window);
					continue;
				}
			}
			this.query("DELETE FROM engine_versions WHERE item=? AND rev=? AND n=?", item, v.rev, v.n);
		}
	}
	private chunkSize(id: string) {
		return this.query<{ size: number }>("SELECT length(sealed) size FROM engine_chunks WHERE id=?", id)[0]
			?? (this.moved ? this.query<{ size: number }>("SELECT length(envelope) size FROM chunks WHERE name=unhex(?)", id)[0] : undefined);
	}
	chunkGet(id: string) {
		const r = this.query<{ sealed: ArrayBuffer }>("SELECT sealed FROM engine_chunks WHERE id=?", id)[0]
			?? (this.moved ? this.query<{ sealed: ArrayBuffer }>("SELECT envelope sealed FROM chunks WHERE name=unhex(?)", id)[0] : undefined);
		return r && new Uint8Array(r.sealed);
	}
	chunkPut(id: string, sealed: Uint8Array) {
		if (!sealed.length || sealed.length > MAX_CHUNK + CHUNK_OVERHEAD) return "size";
		try {
			if (this.moved && this.query("SELECT 1 FROM chunks WHERE name=unhex(?)", id).length)
				this.query("UPDATE chunks SET uploaded_at=? WHERE name=unhex(?)", this.now(), id);
			else this.query("INSERT INTO engine_chunks VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET at=excluded.at", id, sealed, this.now());
			return "ok";
		} catch (e) {
			return contentRefusal(e);
		}
	}
	snapshotPut(s: Omit<Snapshot, "at">, epoch: number) {
		if (s.epoch !== epoch) return "epoch";
		const part = s.part ?? 0, count = s.count ?? 1;
		if (part >= count || (count === 1 && s.part !== undefined)) return "part";
		if (s.refs.length > snapshotPageCapacity(s.names,s.chunks)) return "size";
		if (count > 1 && (!s.refs.length || (part && (s.names.length || s.chunks.length)))) return "part";
		try {
			return this.storage.transactionSync(() => {
				const refs = packRefs(s.refs), chunks = JSON.stringify(s.chunks);
				const existing = this.query<{ same: number }>("SELECT (count=? AND epoch=? AND refs=? AND names=? AND chunks=?) AS same FROM engine_snapshots WHERE id=? AND part=?", count, epoch, refs, s.names, chunks, s.id, part)[0];
				if (existing) return existing.same ? "ok" : "id";
				let at: number, seq: number, previous = "";
				if (!part) {

					at = this.now();
					const day = Math.floor(at / DAY) * DAY;
					if (this.query("SELECT 1 FROM engine_snapshots WHERE part=0 AND pending=0 AND at>=? AND at<? LIMIT 1", day, day + DAY).length) return "day";
					this.size({ head:s.names, chunks:s.chunks }, false);
					seq = this.cursor();
				} else {
					const prior = this.query<{at:number;seq:number;hi:string}>(`SELECT at,seq,hi FROM engine_snapshots WHERE id=? AND part=? AND count=? AND epoch=?`,
						s.id, part-1, count, epoch)[0];
					if (!prior) return "part";
					({at,seq} = prior);
					previous = prior.hi;
				}
				const seen = new Set<string>();
				for (const p of s.refs) {
					if (count > 1 ? p.item <= previous : seen.has(p.item)) return "duplicate";
					if (count === 1) seen.add(p.item);
					previous = p.item;
				}
				// Indexed lookups, in batches, without expanding an entire vault in SQL.
				for (let i=0; i<s.refs.length; i+=MAX_MARK) {
					const missing = this.query(`SELECT 1 FROM json_each(?) p WHERE
						NOT EXISTS(SELECT 1 FROM engine_heads WHERE item=p.value->>0 AND rev=p.value->>1 AND seq<=?) AND
						NOT EXISTS(SELECT 1 FROM engine_versions WHERE item=p.value->>0 AND rev=p.value->>1 AND n=0 AND seq<=?) LIMIT 1`,
						JSON.stringify(s.refs.slice(i,i+MAX_MARK).map(p=>[p.item,p.rev])),seq,seq);
					if (missing.length) return "version";
				}
				if (!part) this.discardPendingSnapshot();
				this.query(`INSERT INTO engine_snapshots(id,part,count,pending,lo,hi,epoch,at,refs,names,chunks,seq)
					VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, s.id,part,count,Number(!part && count>1),count>1?s.refs[0]!.item:null,
					count>1?previous:null,epoch,at,refs,s.names,chunks,seq);
				if (part && part === count-1) this.query("UPDATE engine_snapshots SET pending=0 WHERE id=? AND part=0",s.id);
				return "ok";
			});
		} catch (e) {
			return contentRefusal(e);
		}
	}
	*snapshots(id?: string, part = 0): Iterable<Snapshot> {
		const cursor = id === undefined ? this.storage.sql.exec<SnapshotRow>("SELECT * FROM engine_snapshots WHERE part=0 AND pending=0 ORDER BY at DESC") :
			this.storage.sql.exec<SnapshotRow>(`SELECT p.* FROM engine_snapshots p JOIN engine_snapshots root USING(id)
				WHERE p.id=? AND p.part=? AND root.part=0 AND root.pending=0`, id,part);
		try { for (const r of cursor) yield { id:r.id,epoch:r.epoch,at:r.at,refs:unpackRefs(new Uint8Array(r.refs)),
			names:new Uint8Array(r.names),chunks:readChunks(r.chunks), ...(r.count>1 ? {part:r.part,count:r.count} : {}) }; }
		finally { this.metrics?.(cursor.rowsRead, cursor.rowsWritten); }
	}
	snapshotDelete(id: string) {
		this.query("DELETE FROM engine_snapshots WHERE id=?", id);
	}
	private discardPendingSnapshot() {
		this.query("DELETE FROM engine_snapshots WHERE id IN (SELECT id FROM engine_snapshots WHERE pending=1)");
	}
	private sweepVersions(now: number, recovery: boolean) {
		const start = this.query<{value:string}>("SELECT value FROM settings WHERE key='enginePruneFrom'")[0]?.value;
		const cursor: unknown = start ? JSON.parse(start) : ["", 0, 0];
		if (!Array.isArray(cursor) || typeof cursor[0] !== "string" || typeof cursor[1] !== "number" ||
			typeof cursor[2] !== "number") throw Error("Invalid stored prune cursor");
		const [item, rev, n]: [string, number, number] = [cursor[0], cursor[1], cursor[2]];
		type Entry = {item:string; rev:number; n:number; seq:number; saved:number; reason:string};
		const batch = this.query<Entry>(`SELECT item,rev,n,seq,saved,reason FROM engine_versions
			WHERE (item,rev,n)>(?,?,?) ORDER BY item,rev,n LIMIT ?`, item, rev, n, MAX_MARK);
		const expired = batch.filter(v => expiredVersion(v.reason, v.saved, now, recovery));
		const candidates = new Map<bigint, Set<number>>();
		let minSeq = Infinity;
		for (const v of expired) if (!v.n) {
			const id = BigInt("0x" + v.item);
			if (!candidates.has(id)) candidates.set(id, new Set());
			candidates.get(id)!.add(v.rev);
			minSeq = Math.min(minSeq, v.seq);
		}
		let pendingCut = -1;
		if (candidates.size) {
			const pages = this.storage.sql.exec<{refs:ArrayBuffer; pending:number; seq:number; lo:string}>(`SELECT
				CASE WHEN pending THEN NULL ELSE refs END refs,pending,seq,lo FROM engine_snapshots
				WHERE seq>=? AND (pending OR lo IS NULL OR (lo<=? AND hi>=?))`, minSeq, expired.at(-1)!.item, expired[0]!.item);
			const last = BigInt("0x" + expired.at(-1)!.item);
			for (const page of pages) {
				if (page.pending) { pendingCut = Math.max(pendingCut, page.seq); continue; }
				// Multipart pages are ordered. A one-part snapshot may be in any order.
				const view = new DataView(page.refs);
				for (let offset = 0; offset < view.byteLength; offset += 24) {
					const id = (view.getBigUint64(offset) << 64n) | view.getBigUint64(offset + 8);
					if (page.lo && id > last) break;
					candidates.get(id)?.delete(Number(view.getBigUint64(offset + 16)));
				}
			}
			this.metrics?.(pages.rowsRead, pages.rowsWritten, "SELECT refs FROM engine_snapshots");
		}
		let removed = 0;
		for (const v of expired) {
			if (!v.n && (v.seq <= pendingCut || !candidates.get(BigInt("0x" + v.item))!.has(v.rev))) continue;
			this.query("DELETE FROM engine_versions WHERE item=? AND rev=? AND n=?", v.item, v.rev, v.n);
			removed++;
		}
		const last = batch.at(-1);
		try {
			if (last && batch.length === MAX_MARK) this.query("INSERT INTO settings VALUES('enginePruneFrom',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify([last.item,last.rev,last.n]));
			else if (start) this.query("DELETE FROM settings WHERE key='enginePruneFrom'");
		} catch (error) {
			if (storageRefusal(error) !== "full") throw error; // A full bookmark must still allow chunk reclamation.
		}
		return MAX_MARK - removed;
	}
	private nextWriteSweep = -Infinity;
	afterSave(policy: RecoveryPolicy) {
		const now = this.now();
		if (now < this.nextWriteSweep) return;
		this.nextWriteSweep = now + DAY;
		try {
			const last = this.query<{value:number}>("SELECT value FROM settings WHERE key='enginePrune'")[0];
			if (last && now < last.value + DAY) {
				this.nextWriteSweep = last.value + DAY;
				return;
			}
			const stamp = () => this.query("INSERT INTO settings VALUES('enginePrune',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", now);
			let stamped = false;
			try { stamp(); stamped = true; }
			catch (error) { if (storageRefusal(error) !== "full") throw error; }
			try {
				const recovery = recoveryEnabled(policy);
				const complete = this.query<{id:string;at:number}>("SELECT id,at FROM engine_snapshots WHERE part=0 AND pending=0 ORDER BY at DESC");
				for (const s of expiredSnapshots(complete,now)) this.snapshotDelete(s.id);
				const remaining = this.sweepVersions(now,recovery);
				if (!recovery && remaining) this.sweepChunks(now,remaining);
			} finally { if (!stamped) stamp(); }
		} catch { /* The put already has its answer. Retry maintenance on a later save-day. */ }
	}
	private sweepChunks(now: number, remaining: number) {
		const cutoff = now - CHUNK_GRACE;
		if (this.moved && !this.query("SELECT 1 FROM settings WHERE key='engineMove' AND json_extract(value,'$.phase')='finished'").length) return;
		const source = this.moved ? "(SELECT id,at FROM engine_chunks UNION ALL SELECT lower(hex(name)),coalesce(uploaded_at,(SELECT value FROM settings WHERE key='movePublishedAt')) FROM chunks)" : "engine_chunks";
		if (!this.query(`SELECT 1 FROM ${source} WHERE at<? LIMIT 1`, cutoff).length) return;
		// If the newest head covers the entire native chunk table, there is
		// nothing to reclaim. Chunk IDs are unique, so the probe visits at most
		// one more chunk row than the number of IDs in that single head.
		if (!this.moved && !this.query(`SELECT 1 FROM engine_chunks WHERE id NOT IN (
			SELECT j.value FROM (SELECT chunks FROM engine_heads ORDER BY seq DESC LIMIT 1) h,
			json_each(h.chunks) j WHERE j.type='text') LIMIT 1`).length) return;
		// One pass over packed chunk lists, without reading ciphertext.
		const unused = this.query<{id:string}>(`WITH used(id) AS (
			SELECT j.value FROM engine_heads h,json_each(h.chunks) j WHERE h.chunks!='[]' UNION
			SELECT j.value FROM engine_versions v,json_each(v.chunks) j WHERE v.chunks!='[]' UNION
			SELECT j.value FROM engine_snapshots s,json_each(s.chunks) j WHERE s.chunks!='[]' UNION
			SELECT j.value FROM settings s,json_each(s.value,'$.chunks') j WHERE s.key='engineHeadList'
		) SELECT id FROM ${source} WHERE at<? AND id NOT IN (SELECT id FROM used) ORDER BY id LIMIT ?`, cutoff, remaining);
		// Deleted IDs are the bookmark. The next pass selects only surviving candidates.
		for (const {id} of unused) this.storage.transactionSync(() => {
			this.query("DELETE FROM engine_chunks WHERE id=?", id);
			if (this.moved) this.query("DELETE FROM chunks WHERE name=unhex(?)", id);
		});
	}
}
class MissingChunk extends Error { }
