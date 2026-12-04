import { ItemStore } from "./items";
import { CHUNK_OVERHEAD, MAX_CHUNK, MAX_MARK } from "./wire";
import { DAY, DELETED_DAYS, FILE_BYTES } from "./itemsHistory";

type Write = (sql: string, ...args: SqlStorageValue[]) => void;
type Phase = "idle" | "stage" | "frozen" | "waiting" | "cancelled" | "finished";
type Member = { id: string; proof: string; grant: string };
type State = { phase: Phase; generation: number; holder: string; membership: number; epoch: number; next: number; tip: string; members: Member[]; cut?: Position };
export type Position = { docs: number; files: number; membership: number };
type Value = { sealed: string; chunks: string[] };
type Note = Value & {
	item: string; inc: string; op: string; path: string; seq: number; deleted: boolean; deletedAt?: number; cut: string;
	parts?: string[]; recent?: Value & { at: number; op: string; path: string }
};
export interface MoveRequest extends Record<string, unknown> { op: string }
export class MoveError extends Error { }
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new MoveError(message); }
const id = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{32}$/.test(s);
const tag = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const uint = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
function position(value: unknown): value is Position {
	return !!value && typeof value === "object" &&
		"docs" in value && uint(value.docs) && "files" in value && uint(value.files) &&
		"membership" in value && uint(value.membership);
}
function member(value: unknown): value is Member {
	return !!value && typeof value === "object" &&
		"id" in value && typeof value.id === "string" && "proof" in value && typeof value.proof === "string" &&
		"grant" in value && typeof value.grant === "string";
}
function phase(value: unknown): value is Phase {
	return value === "idle" || value === "stage" || value === "frozen" ||
		value === "waiting" || value === "cancelled" || value === "finished";
}
function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object";
}
function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string");
}
function sealedPiece(value: unknown): value is {id: string; sealed: string} {
	return object(value) && typeof value.id === "string" && typeof value.sealed === "string";
}
function moveNote(value: unknown): value is Note {
	if (!object(value)) return false;
	const {item, inc, op, path, seq, deleted, cut, sealed, chunks, deletedAt, parts, recent} = value;
	return typeof item === "string" && typeof inc === "string" && typeof op === "string" &&
		typeof path === "string" && typeof seq === "number" && typeof deleted === "boolean" &&
		typeof cut === "string" && typeof sealed === "string" && strings(chunks) &&
		(deletedAt === undefined || typeof deletedAt === "number") && (parts === undefined || strings(parts)) &&
		(recent === undefined || object(recent) && typeof recent.at === "number" && typeof recent.op === "string" &&
			typeof recent.path === "string" && typeof recent.sealed === "string" && strings(recent.chunks));
}
function blob(s: unknown) {
	check(typeof s === "string" && s.length, "sealed bytes");
	let raw: string;
	try { raw = atob(s); } catch { throw new MoveError("sealed bytes"); }
	check(raw.length && raw.length <= MAX_CHUNK + CHUNK_OVERHEAD, "size");
	return Uint8Array.from(raw, c => c.charCodeAt(0));
}
const initial = (): State => ({ phase: "idle", generation: 0, holder: "", membership: 0, epoch: 0, next: 0, tip: "", members: [] });
const fields = "item,rev,seq,at,inc,op,path,deleted,epoch,head,chunks,size";
const oldTables: [string, string][] = [
	["snapshot_parts", "rowid"], ["snapshots", "id"], ["removed_snapshots", "rowid"], ["history", "id"], ["entries", "seq"],
	["attachments", "file"], ["attachment_answers", "rowid"], ["version_chunks", "rowid"], ["versions", "rowid"], ["lists", "rowid"],
	["genesis_parts", "(session,part)"], ["update_parts", "(session,part)"]
];
export class VaultMove {
	private readonly storage: DurableObjectStorage;
	constructor(storage: DurableObjectStorage) { this.storage = storage; }
	private get sql() { return this.storage.sql; }
	state(): State {
		const row = this.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key='engineMove'").toArray()[0];
		if (!row) return initial();
		const value: unknown = JSON.parse(row.value);
		check(value && typeof value === "object" && "phase" in value && phase(value.phase) &&
			"generation" in value && uint(value.generation) && "holder" in value && typeof value.holder === "string" &&
			"membership" in value && uint(value.membership) && "epoch" in value && uint(value.epoch) &&
			"next" in value && uint(value.next) && "tip" in value && typeof value.tip === "string" &&
			"members" in value && Array.isArray(value.members) && value.members.every(member), "stored move state");
		const {phase: stage, generation, holder, membership, epoch, next, tip, members} = value;
		const cut = "cut" in value ? value.cut : undefined;
		check(cut === undefined || position(cut), "stored move cut");
		return {phase:stage, generation, holder, membership, epoch, next, tip, members, ...(cut ? {cut} : {})};
	}
	private save(s: State) {
		return this.sql.exec("INSERT INTO settings VALUES('engineMove',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify(s)).rowsWritten;
	}
	resumePreparation() {
		return this.storage.transactionSync(() => {
			const s = this.state();
			check(s.phase === "frozen", "phase");
			s.phase = "stage"; delete s.cut; s.next++;
			return this.save(s);
		});
	}
	status(holder?: unknown) {
		const s = this.state();
		return { generation: s.generation, phase: s.phase, batch: s.next, tip: s.tip, mine: !!s.holder && s.holder === holder, cut: s.cut, waiting: s.members.map(m => ({ id: m.id, grant: m.grant })) };
	}
	run(r: MoveRequest, pos: Position, available: number, accounted: (rows: number) => void) {
		return this.storage.transactionSync(() => {
			let written = 0;
			const s = this.state();
			const exec = (sql: string, ...args: SqlStorageValue[]) => { written += this.sql.exec(sql, ...args).rowsWritten; };
			const matches = r.membership === pos.membership && r.docs === pos.docs && r.files === pos.files;
			check(s.generation === r.generation, "generation");
			if (r.op === "claim") {
				check(s.phase === "idle" && matches && r.clean === true && tag(r.holder) && uint(r.epoch), "claim");
				check(Array.isArray(r.members) && r.members.every(member) && r.members.every(m => tag(m.proof) && id(m.id) && blob(m.grant)) &&
					new Set(r.members.map(m => m.id)).size === r.members.length && new Set(r.members.map(m => m.proof)).size === r.members.length, "members");
				// First claim installs four tables and their indexes. Workerd charges twelve
				// schema rows, two for settings(key,value), and two for the usage meter.
				check(available >= 12 + 2 + 2, "daily reserve");
				new ItemStore(this.storage, Date.now, (_, rows) => { written += rows; }).init();
				delete s.cut;
				Object.assign(s, { generation: s.generation + 1, phase: "stage", holder: r.holder, membership: pos.membership, epoch: r.epoch, next: 0, tip: "", members: r.members });
			} else if (r.op === "done" || r.op === "gone") {
				check(s.phase === "waiting", "phase");
				const member = s.members.find(m => m.id === r.id);
				if (!member) return this.status();
				check(r.op === "gone" || member.proof === r.proof, "member");
				s.members = s.members.filter(m => m !== member);
			} else if (r.op === "cancel") {
				check(s.phase === "stage" || s.phase === "frozen", "published");
				s.phase = "cancelled"; s.members = []; s.holder = "";
			} else if (r.op === "reclaim") {
				check(s.phase === "cancelled" || (s.phase === "waiting" && !s.members.length), "waiting");
				if (s.phase === "waiting") {
					const published = this.sql.exec<{ value: number }>("SELECT value FROM settings WHERE key='movePublishedAt'").one().value;
					const reclaimAt = published + DELETED_DAYS * DAY;
					if (Date.now() < reclaimAt) return { phase: s.phase, reclaimAt };
				}
				// The legacy attachment row has the most indexes (three). Allow for all
				// of them and for the progress and usage rows in this batch.
				const limit = Math.min(MAX_MARK, Math.floor((available - 3) / 4));
				check(limit > 0, "daily reserve");
				const tables: [string, string][] = s.phase === "cancelled" ? [["engine_versions", "(item,rev,n)"], ["engine_heads", "item"], ["engine_chunks", "id"]] : oldTables;
				for (const [table, key] of tables) {
					exec(`DELETE FROM ${table} WHERE ${key} IN (SELECT ${key.replace(/[()]/g, "")} FROM ${table} LIMIT ?)`, limit);
					if (written) { accounted(written); return { more: true }; }
				}
				exec("DELETE FROM settings WHERE key IN (SELECT key FROM settings WHERE key GLOB 'cut:*' LIMIT ?)", limit);
				if (written) { accounted(written); return { more: true }; }
				s.phase = s.phase === "waiting" ? "finished" : "idle"; s.holder = "";
			} else {
				check(s.holder === r.holder && s.membership === pos.membership && r.batch === s.next && (r.parent ?? "") === s.tip, "claim or batch");
				check(s.phase === "stage" || s.phase === "frozen", "phase");
				if (r.op === "stage") {
					this.stage(r, s.epoch, available - (s.phase === "frozen" ? 5 : 0), exec);
					check(tag(r.digest), "batch digest");
					s.next++; s.tip = r.digest;
				} else if (r.op === "freeze") {
					check(s.phase === "stage" && uint(r.docs) && r.docs <= pos.docs && uint(r.files) && r.files <= pos.files && r.membership === pos.membership, "position");
					// One state update now and five rows to publish the generation afterwards.
					check(available >= 6, "daily reserve");
					s.phase = "frozen"; s.cut = pos;
				} else if (r.op === "publish") {
					check(s.phase === "frozen" && matches && s.cut && r.docs === s.cut.docs && r.files === s.cut.files &&
						r.membership === s.cut.membership && r.clean === true, "position");
					check(available >= 5, "daily reserve");
					check(this.sql.exec<{ n: number }>("SELECT count(*) n FROM engine_heads").one().n === r.count, "inventory");
					check(!this.sql.exec(`SELECT 1 FROM (SELECT chunks FROM engine_heads UNION ALL SELECT chunks FROM engine_versions) h,json_each(h.chunks) j
                        WHERE NOT EXISTS(SELECT 1 FROM chunks c WHERE c.name=unhex(j.value)) AND NOT EXISTS(SELECT 1 FROM engine_chunks c WHERE c.id=j.value) LIMIT 1`).toArray().length, "chunk");
					exec("INSERT INTO settings VALUES('engineEpoch',?),('movePublishedAt',?)", s.epoch, Date.now());
					s.phase = "waiting"; s.holder = "";
				} else throw new MoveError("operation");
			}
			written += this.save(s);
			accounted(written);
			return this.status(r.holder);
		});
	}
	private stage(r: MoveRequest, epoch: number, available: number, exec: Write) {
		const notes = r.notes ?? [], parts = r.parts ?? [], pieces = r.pieces ?? [], remove = r.remove ?? [];
		check(Array.isArray(notes) && Array.isArray(parts) && Array.isArray(remove) && Array.isArray(pieces) && notes.length + parts.length + pieces.length + remove.length <= MAX_MARK, "batch");
		check(notes.every(moveNote) && parts.every(sealedPiece) && pieces.every(sealedPiece) && remove.every(id), "batch entries");
		check(new Set(notes.map(n => n.item)).size === notes.length, "duplicate item");
		// Upper bounds include physical index rows, replacements, progress and the two meter rows.
		check(available >= 3 + pieces.length + parts.length * 2 + remove.length * 6 + notes.reduce((n, x) => n + (
			this.sql.exec("SELECT 1 FROM engine_heads WHERE item=?", x.item).toArray().length ? 10 : 5) + (x.recent ? 1 : 0), 0), "daily reserve");
		for (const key of remove) {
			check(id(key), "item");
			exec("DELETE FROM engine_heads WHERE item=?", key);
			exec("DELETE FROM engine_versions WHERE item=?", key);
			exec("DELETE FROM settings WHERE key=?", "cut:n:" + key);
		}
		for (const piece of pieces) {
			check(tag(piece.id), "chunk");
			const sealed = blob(piece.sealed);
			if (!this.sql.exec("SELECT 1 FROM chunks WHERE name=unhex(?)", piece.id).toArray().length)
				exec("INSERT OR IGNORE INTO engine_chunks VALUES(?,?,?)", piece.id, sealed, Date.now());
		}
		for (const p of parts) {
			check(id(p.id), "part");
			const key = "cut:p:" + p.id, sealed = blob(p.sealed);
			const existing = this.sql.exec<{ same: number }>("SELECT value=? AS same FROM settings WHERE key=?", sealed, key).toArray()[0];
			if (existing) check(existing.same, "part already stored");
			else exec("INSERT INTO settings VALUES(?,?)", key, sealed);
		}
		for (const n of notes) this.stageNote(n, epoch, exec);
	}
	private headValues(n: Note, epoch: number, v: Value, rev: number, at: number, op: string, path: string, deleted: boolean) {
		const bytes = blob(v.sealed);
		check(Array.isArray(v.chunks) && v.chunks.length <= MAX_MARK && v.chunks.every(tag), "chunks");
		let size = bytes.length;
		for (const name of v.chunks) {
			const row = this.sql.exec<{ size: number }>("SELECT length(envelope) size FROM chunks WHERE name=unhex(?) UNION ALL SELECT length(sealed) FROM engine_chunks WHERE id=? LIMIT 1", name, name).toArray()[0];
			check(row, "chunk"); size += row.size;
		}
		check(size - bytes.length <= FILE_BYTES + v.chunks.length * CHUNK_OVERHEAD, "size");
		return [n.item, rev, n.seq, at, n.inc, op, path, +deleted, epoch, bytes, JSON.stringify(v.chunks), size];
	}
	private stageNote(n: Note, epoch: number, exec: Write) {
		check(id(n.item) && id(n.inc) && id(n.op) && tag(n.path) && uint(n.seq) && n.seq > 0 && typeof n.deleted === "boolean", "head");
		const cut = blob(n.cut);
		for (const part of n.parts ?? []) check(id(part) && this.sql.exec("SELECT 1 FROM settings WHERE key=?", "cut:p:" + part).toArray().length, "missing part");
		// Never REPLACE a colliding path or sequence: it can erase a different staged item.
		exec("DELETE FROM engine_versions WHERE item=?", n.item);
		exec("DELETE FROM engine_heads WHERE item=?", n.item);
		const now = Date.now(), deletedAt = n.deletedAt;
		if (n.deleted) {
			check(deletedAt !== undefined && uint(deletedAt) && deletedAt <= now, "deletion date");
			check(deletedAt <= now - DELETED_DAYS * DAY || n.recent, "last text");
		}
		if (n.recent) {
			const v = n.recent;
			check(n.deleted && v.at === deletedAt && id(v.op) && tag(v.path), "recent");
			if (v.at > now - DELETED_DAYS * DAY) exec(`INSERT INTO engine_versions(${fields},n,reason,saved) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,'deleted',?)`,
				...this.headValues(n, epoch, v, 1, v.at, v.op, v.path, false), v.at);
		}
		exec(`INSERT INTO engine_heads(${fields}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, ...this.headValues(n, epoch, n, n.deleted ? 2 : 1, n.deleted ? deletedAt! : now, n.op, n.path, n.deleted));
		exec("INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", "cut:n:" + n.item, cut);
	}
	read(r: MoveRequest) {
		const s = this.state();
		check(s.phase === "waiting" && s.generation === r.generation, "phase");
		if (r.op === "keys") {
			check(r.after === "" || id(r.after), "cursor");
			return this.sql.exec<{ id: string }>("SELECT substr(key,7) id FROM settings WHERE key>? AND key GLOB 'cut:n:*' ORDER BY key LIMIT ?", "cut:n:" + r.after, MAX_MARK).toArray().map(x => x.id);
		}
		check(id(r.id), "id");
		return this.sql.exec<{ value: ArrayBuffer }>("SELECT value FROM settings WHERE key=?", (r.op === "part" ? "cut:p:" : "cut:n:") + r.id).toArray()[0]?.value ?? null;
	}
}
