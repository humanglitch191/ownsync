// Coordinates the durable table planner. Socket answers can arrive while the planner awaits
// bytes; the transport delivers those directly and queues live rows in wire order.
import { KIND, chunkName, hex, nameKey, openEnvelope, parseHeader, randomBytes, scopedChunkName, sealEnvelope, tablePathKey, unhex, versionTag } from "../../protocol/ownsync";
import { decodeClient, encodeClient, MAX_CHUNK, MAX_MARK, type AttachmentRow, type ClientFrame, type ServerFrame } from "../../server/src/wire";
import * as Y from "yjs";
import type { NoteRow } from "./core/table/notes";
import type { VaultKeys } from "./keys";
import type { Ref, Store } from "./core/ports";
import { TableDevice, applyRow, catchUp, conflictSuffix, packRequest, restore, type Answer, type RecordData, type Row } from "./core/table/device";
import { executeIntent, planDisk, type DiskInputs, type DiskPort, type Event } from "./core/table/disk";
import type { Engine } from "./core/engine";
import { NoteSession } from "./core/table/noteSession";
import { includedNote, noteRequestBlocked, type NoteRequest } from "./core/table/notePlanner";
import type { GenesisRow } from "./core/table/migration";
import { visiblePath } from "./core/table/path";

import { WORKER_AUTO_UPDATE } from "./noticeText";
import { MAX_BACKOFF_MS, retryDailyLimit } from "./dailyLimit";

class ExcludedRow extends Error {}

type TrustedRow = Row | NoteRow;
type Reseal = { req: string; row: TrustedRow; epoch: number };
type WaitingRow = { seq: number; pathkey: string; deleted: number | null; conflictingSeal?: string | true };
function proposedNote(doc: string, p: NoteRequest, seq: number, deleted: number | null): NoteRow {
	const deletion = p.action === "del" && p.change.t === "del" ? p.change : undefined;
	return { kind: "note", id: doc, file: p.file, path: p.path, seq, deleted,
		...(deletion ? { vector: deletion.vector, snapshot: deletion.snapshot } : {}) };
}

type Ask = (packet: Uint8Array, matches: (f: ServerFrame) => boolean) => Promise<ServerFrame>;
const id = () => hex(randomBytes(16));
const validHash = (h: unknown) => typeof h === "string" && /^[a-f0-9]{64}$/.test(h);
export class TableSync {
	readonly notes: NoteSession;
	private device?: TableDevice;
	private opening?: Promise<void>;
	private ask?: Ask;
	private synced = false;
	private supportsSealedRows = false;
	private initialized = false;
	private waiting = new Map<string, WaitingRow>();
	private waitingKeys = new Map<string, Set<string>>();
	private observedNotePaths = new Map<string, string>(); // path key to a local name, only while rows are withheld
	private reservedNotes = new Set<string>();
	private reportedWaiting = 0;
	private waitingForReseal = 0;
	private scanEpoch?: number;
	private candidates = new Set<string>();
	private resealAfterReset = false;
	private resealRetry?: ReturnType<typeof setTimeout>;
	private startup = true;
	private attachmentsDirty = true;
	private pendingAttachmentDrain = true;
	private queue: Promise<unknown> = Promise.resolve();
	private inputs: DiskInputs;
	private key?: Promise<Uint8Array>;
	constructor(private store: Store, private keys: VaultKeys, private disk: DiskPort, allowed: (p: string) => boolean,
		attachments: boolean, maxFileSize: number, private problem: (what: string, err: unknown) => void,
		private waitingNotice?: (count: number) => void, private onBudgetPause?: (paused: boolean) => void) {
		this.notes = new NoteSession(store);
		this.notes.beforeInventory = async () => {
			if (this.attachmentsDirty || this.notes.env.attachmentTotalLive === undefined) await this.planAttachments({kind:"settle"});
		};
		this.inputs = {
			id, attachments, maxFileSize, allowed, problem,
			holdRemove: (file, seq) => !!this.notes.state?.brakePaused?.declinedIds?.includes(`remove/${file}/${seq}`),
			hash: b => this.hash(b), suffix: (h, n) => this.suffix(h, n),
			readStage: r => store.get("table/blob/" + r.u), fetch: r => this.fetch(r), stage: async o => {
				const bytes = await disk.readBinary(o.path);
				if (!o.hash || bytes.length !== o.size) throw new Error("Attachment changed during staging");
				return this.stageBytes(bytes, o.hash);
			}, legacyVersion: async (path, ref) => {
				if (!this.synced) return;
				try {
					// Existing scoped chunks can be referenced by an ordinary set. An
					// unscoped version must be verified and uploaded as a new version.
					return ref.s ? ref : await this.stageBytes(await this.fetch(ref), ref.h);
				} catch (err) { this.problem("recovering " + path, err); }
			}, pack: r => packRequest(r, { pathkey: p => this.pathkey(p), version: r => this.version(r), seal: (f, d, deleted) => this.seal(f, d, deleted) })
		};
	}
	private async stageBytes(bytes: Uint8Array, expected: string) {
		const ref: Ref = { h: await this.hash(bytes), n: bytes.length, u: id(), s: 1, c: [] };
		if (ref.h !== expected) throw new Error("Attachment changed during staging");
		for (let at = 0; at < ref.n; at += MAX_CHUNK)
			ref.c.push(await this.chunk(ref, ref.c.length, bytes.subarray(at, at + MAX_CHUNK)));
		if (ref.c.length > MAX_MARK) throw new Error("Attachment exceeds scoped version limit");
		await this.store.commit(new Map<string, unknown>([["table/blob/" + ref.u, bytes], ["table/stage/" + ref.u, true]]), []);
		return ref;
	}
	private first() { const k = this.keys.keyFor(0); if (!k) throw new Error("Missing original vault key"); return k; }
	nameKey() { return this.key ??= nameKey(this.first(), this.keys.vaultId); }
	async suffix(h: string, n: number) { return conflictSuffix(await this.nameKey(), h, n); }
	async hash(b: Uint8Array) { return hex(await chunkName(this.first(), this.keys.vaultId, b)); }
	private async chunk(r: Ref, n: number, b: Uint8Array) {
		return r.s ? hex(await scopedChunkName(this.first(), this.keys.vaultId, r.u, n, b)) : this.hash(b);
	}
	private version(r: Ref) { return versionTag(this.first(), this.keys.vaultId, r.u); }
	private async pathkey(p: string) { return tablePathKey(await this.nameKey(), p); }
	private envelope(docId: Uint8Array, kind: number, plaintext: Uint8Array) {
		if (this.keys.state.pending?.tokenHash) throw new Error("Waiting for vault key rotation");
		return sealEnvelope({ docId, kind, plaintext, vmk: this.keys.vmk, epoch: this.keys.epoch, vaultId: this.keys.vaultId, deviceId: this.keys.me.id });
	}
	private seal(file: string, { path, bytes, mtime }: RecordData, deleted: boolean) {
		return this.envelope(unhex(file), KIND.attachmentRecord, new TextEncoder().encode(JSON.stringify({ path, bytes, mtime, deleted })));
	}
	async wireRow(r: GenesisRow): Promise<AttachmentRow> {
		return { file: unhex(r.file), version: await this.version(r.bytes), pathkey: await this.pathkey(r.path), record: await this.seal(r.file, r, !!r.dateAtCommit || r.deleted !== null), deleted: r.deleted, seq: r.seq };
	}
	async wireNote(row: NoteRow): Promise<AttachmentRow> {
		const { file, seq, deleted, epoch: _epoch, ...record } = row;
		return { file: unhex(file), version: null, seq, deleted, pathkey: await this.pathkey(row.path),
			record: await this.envelope(unhex(file), KIND.noteRecord, new TextEncoder().encode(JSON.stringify(record))) };
	}

	private async openNote(f: AttachmentRow): Promise<NoteRow> {
		const opened = await openEnvelope(f.record, this.keys.vaultId, f.file, this.keys.keyFor);
		if (opened.kind !== KIND.noteRecord) throw new Error("Invalid note envelope kind");
		const { kind, path, id, vector, snapshot } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(opened.plaintext));
		// Keep an authenticated hidden successor only for an already-known identity:
		// its sequence retires old rename proposals without exposing the hidden note.
		if (typeof path === "string" && (this.notes.state?.filesToDocs.get(hex(f.file)) !== id ||
			!path.split("/").some(part => part.startsWith("."))) && !visiblePath(path))
			throw new ExcludedRow("Excluded note path");
		if (kind !== "note" || typeof path !== "string" || !path.endsWith(".md") || /^[a-z]:|[\\\0]/i.test(path) ||
			path.split("/").some(part => !part || part === "." || part === "..") ||
			typeof id !== "string" || !/^(?:[0-9a-f]{2})+$/.test(id) ||
			hex(await this.pathkey(path)) !== hex(f.pathkey) ||
			(vector !== undefined && typeof vector !== "string") || (snapshot !== undefined && typeof snapshot !== "string") ||
			(f.deleted === null ? vector !== undefined || snapshot !== undefined : (vector === undefined) === (snapshot === undefined))) throw new Error("Invalid note record");
		if (snapshot !== undefined) Y.decodeSnapshot(Uint8Array.from(atob(snapshot), c => c.charCodeAt(0)));
		if (vector !== undefined) Y.decodeStateVector(Uint8Array.from(atob(vector), c => c.charCodeAt(0)));
		return { kind, path, id, epoch: opened.epoch, ...(vector === undefined ? {} : { vector }), ...(snapshot === undefined ? {} : { snapshot }), seq: f.seq, file: hex(f.file), deleted: f.deleted };
	}

	private async openRow(f: AttachmentRow): Promise<Row | { conflictingPath: string } | undefined> {
		if (f.version === null) throw new Error("Expected an attachment row");
		const opened = await openEnvelope(f.record, this.keys.vaultId, f.file, this.keys.keyFor);
		if (opened.kind !== KIND.attachmentRecord) throw new Error("Invalid attachment envelope kind");
		const { path, bytes, mtime, deleted } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(opened.plaintext)) as RecordData & { deleted?: boolean };
		// allowed() includes this device's private config directory. An excluded row must
		// still advance the cursor: the planner checks inclusion before touching disk.
		if (typeof path === "string" && !visiblePath(path)) throw new ExcludedRow("Excluded attachment path");
		if (typeof path !== "string" || path.endsWith(".md") || !bytes || !validHash(bytes.h) || !Number.isSafeInteger(bytes.n) || bytes.n < 0
			|| typeof bytes.u !== "string" || !bytes.u || (bytes.s !== undefined && bytes.s !== 1) || !Array.isArray(bytes.c) || !bytes.c.every(validHash)
			|| (mtime !== null && !Number.isFinite(mtime)) || hex(await this.pathkey(path)) !== hex(f.pathkey)
			|| hex(await this.version(bytes)) !== hex(f.version)) throw new Error("Invalid attachment record");
		if (deleted === undefined && !this.keys.recovering) return;
		if (deleted !== undefined && typeof deleted !== "boolean") throw new Error("Couldn’t confirm whether an attachment was deleted.");
		if (deleted !== undefined && deleted !== (f.deleted !== null)) return { conflictingPath: path };
		return { path, bytes, mtime, epoch: deleted === undefined ? undefined : opened.epoch, file: hex(f.file), seq: f.seq, deleted: f.deleted };
	}
	private request(f: ClientFrame, matches: (f: ServerFrame) => boolean) {
		if (!this.ask) throw new Error("Offline");
		return this.ask(encodeClient(f), matches);
	}
	private async fetch(ref: Ref) {
		const bytes = new Uint8Array(ref.n);
		let at = 0;
		for (const [n, h] of ref.c.entries()) {
			const name = unhex(h);
			const reply = await this.request({ t: "get", name }, f => (f.t === "chunk" || f.t === "missing") && hex(f.name) === h);
			if (reply.t !== "chunk") throw new Error("Attachment chunk is missing");
			const { kind, plaintext } = await openEnvelope(reply.envelope, this.keys.vaultId, name, this.keys.keyFor);
			if (kind !== KIND.chunk || await this.chunk(ref, n, plaintext) !== h) throw new Error("Invalid attachment chunk");
			bytes.set(plaintext, at); at += plaintext.length;
		}
		if (at !== bytes.length) throw new Error("Incomplete attachment");
		return bytes;
	}
	private async upload(ref: Ref) {
		const bytes = await this.inputs.readStage(ref);
		if (!bytes) return; // a rename may refer to a version already stored at the Worker
		const tag = await this.version(ref);
		for (const [n, h] of ref.c.entries()) {
			const name = unhex(h), data = bytes.subarray(n * MAX_CHUNK, (n + 1) * MAX_CHUNK);
			const envelope = await this.envelope(name, KIND.chunk, data);
			const reply = await this.request({ t: "vput", tag, name, envelope }, f => (f.t === "stored" || f.t === "missing") && hex(f.name) === h);
			if (reply.t !== "stored") throw new Error("Worker could not store attachment chunk");
		}
	}
	private run<T>(work: () => Promise<T>, context = "attachment sync") {
		const result = this.queue.then(work);
		this.queue = result.catch(err => this.problem(context, err));
		return result;
	}
	async idle() {
		let tail;
		do { tail = this.queue; await tail; } while (tail !== this.queue);
	}
	async open() {
		this.opening ??= this.load();
		try { await this.opening; } catch (error) { this.opening = undefined; throw error; }
	}
	private async load() {
		await this.notes.load();
		const device = await TableDevice.open(this.store);
		this.initialized = !!await this.store.get("table/initialized");
		for (const [key, row] of await this.store.list<WaitingRow>("table/waiting/")) {
			const file = key.slice("table/waiting/".length);
			this.indexWaiting(file, row);
			if (row.conflictingSeal) this.reportConflictingSeal(typeof row.conflictingSeal === "string" ? row.conflictingSeal : device.latest(file)?.path ?? file);
		}
		await this.refreshReservations();
		this.device = device;
	}
	async connect(ask: Ask, supportsSealedRows: boolean, engine?: Engine) {
		this.supportsSealedRows = supportsSealedRows;
		if (!supportsSealedRows) this.problem("file sync", new Error("Attachment changes are saved on this device while they wait. " + WORKER_AUTO_UPDATE));
		this.engine = engine; this.textCaughtUp = false; this.noteActive = false;
		this.scanEpoch = undefined; this.cancelResealRetry(); this.notes.textDrained = undefined;
		this.ask = ask; this.synced = false; if (!this.startup) this.attachmentsDirty = true;
		this.pendingAttachmentDrain = true; this.notes.env.catchingUp = !!engine;
		await this.open();
		return this.device!.change(s => s.cursor);
	}
	private cancelResealRetry() {
		this.resealAfterReset = false;
		if (this.resealRetry === undefined) return;
		clearTimeout(this.resealRetry);
		this.onBudgetPause?.(false);
		this.resealRetry = undefined;
	}
	disconnect() {
		this.cancelResealRetry();
		this.ask = undefined; this.synced = false; this.notes.env.catchingUp = false;
		if (this.engine?.tableNotesReady) this.attachmentsDirty = true;
	}
	private waitingPath = async (path: string) => this.waitingKeys.has(hex(await this.pathkey(path)));

	private indexWaiting(file: string, row?: WaitingRow) {
		const old = this.waiting.get(file);
		if (old) {
			if (!old.conflictingSeal) this.waitingForReseal--;
			const holders = this.waitingKeys.get(old.pathkey)!;
			holders.delete(file);
			if (!holders.size) this.waitingKeys.delete(old.pathkey);
			this.waiting.delete(file);
		}
		if (row) {
			if (!row.conflictingSeal) this.waitingForReseal++;
			this.waiting.set(file, row);
			const holders = this.waitingKeys.get(row.pathkey) ?? new Set<string>();
			holders.add(file); this.waitingKeys.set(row.pathkey, holders);
		}
	}
	private async refreshReservations(...changed: (string | undefined)[]) {
		if (this.waiting.size && !this.notes.checkWaitingPaths) {
			this.inputs.waitingPath = this.waitingPath;
			this.notes.env.waitingPaths = this.reservedNotes;
			this.notes.checkWaitingPaths = async paths => {
				for (const path of paths) {
					const key = hex(await this.pathkey(path));
					if (!this.waiting.size) return;
					this.observedNotePaths.set(key, path);
					if (this.waitingKeys.has(key)) this.reservedNotes.add(path);
				}
			};
			await this.notes.checkWaitingPaths(this.notes.state?.observed.keys() ?? []);
		}
		for (const key of changed) {
			const path = key && this.observedNotePaths.get(key);
			if (!key || !path) continue;
			if (this.waitingKeys.has(key)) this.reservedNotes.add(path);
			else if (this.reservedNotes.delete(path)) this.engine?.diskChanged(path, false);
		}
		if (!this.waiting.size) {
			this.inputs.waitingPath = undefined;
			this.notes.checkWaitingPaths = undefined;
			this.notes.env.waitingPaths = undefined;
			this.observedNotePaths.clear();
		}
		this.reportWaiting();
	}
	private reportConflictingSeal(path: string) {
		this.problem("attachment sync", new Error(`Couldn’t confirm whether “${path}” was deleted. Local changes to this attachment stay on this device. Other files keep syncing.`));
	}
	private reportWaiting() {
		if (!this.synced || this.reportedWaiting === this.waitingForReseal) return;
		this.reportedWaiting = this.waitingForReseal;
		this.waitingNotice?.(this.reportedWaiting);
	}
	private async readFrame(frame: AttachmentRow) {
		const epoch = parseHeader(frame.record).epoch;
		if (epoch > this.keys.epoch) throw new Error("Unknown file record epoch");
		let conflictingPath: string | undefined;
		if (epoch === this.keys.epoch || this.keys.recovering) {
			const row = frame.version === null ? await this.openNote(frame) : await this.openRow(frame);
			if (row && "conflictingPath" in row) conflictingPath = row.conflictingPath;
			else if (row && (epoch === this.keys.epoch || this.keys.recovering)) return row;
		}
		const file = hex(frame.file), prior = this.waiting.get(file);
		const applied = this.applied(file);
		if (applied && (applied.seq > frame.seq || (applied.seq === frame.seq && !conflictingPath))) {
			if (applied.seq === frame.seq && applied.epoch !== this.keys.epoch) this.candidates.add(file);
			return;
		}
		if (!prior || prior.seq < frame.seq || (prior.seq === frame.seq && conflictingPath && (prior.conflictingSeal === true || !prior.conflictingSeal))) {
			const row = { seq: frame.seq, pathkey: hex(frame.pathkey), deleted: frame.deleted, ...(conflictingPath ? { conflictingSeal: conflictingPath } : {}) };
			if (conflictingPath) this.reportConflictingSeal(conflictingPath);
			await this.store.commit(new Map([["table/waiting/" + file, row]]), []);
			this.indexWaiting(file, row);
			if (applied || this.device!.proposal(file) || this.notes.state?.filesToDocs.has(file)) this.candidates.add(file);
			await this.refreshReservations(prior?.pathkey, row.pathkey);
		}
	}
	private async pathHeldByOther(path: string, file: string) {
		if (!this.waiting.size) return false;
		const holders = this.waitingKeys.get(hex(await this.pathkey(path)));
		return !!holders && (holders.size > 1 || !holders.has(file));
	}
	private applied(file: string) {
		const doc = this.notes.state?.filesToDocs.get(file);
		return doc ? this.notes.state?.notes.get(doc)?.row : this.device!.latest(file);
	}
	private async release(file: string, seq: number) {
		const wait = this.waiting.get(file);
		if (!wait || wait.seq > seq) return;
		await this.store.commit(new Map(), ["table/waiting/" + file]);
		this.indexWaiting(file);
		await this.refreshReservations(wait.pathkey);
	}
	private async applyTrusted(row: TrustedRow) {
		if ("kind" in row) await this.notes.input({t:"row", row, catchUp:!!this.engine && !this.synced});
		else await this.device!.change(s => applyRow(s, row));
		await this.release(row.file, row.seq);
	}
	row(frame: AttachmentRow) {
		const session = this.ask;
		return this.run(async () => {
			if (!session || this.ask !== session) return;
			try {
				const row = await this.readFrame(frame);
				if (row) await this.applyTrusted(row);
				if (frame.version === null) {
					await this.device!.change(s => catchUp(s, { cursor: frame.seq }));
					if (this.noteActive) this.schedule(false);
					return;
				}
				this.attachmentsDirty = true;
				this.pendingAttachmentDrain = true;
				await this.device!.change(s => catchUp(s, { cursor: frame.seq }));
				if (this.synced) this.schedule();
			} catch (e) {
				if (e instanceof ExcludedRow) {
					await this.device!.change(s => catchUp(s, { cursor: frame.seq })); return;
				}
				// A later page-end marker must never commit past an unreadable row.
				this.disconnect();
				throw e;
			}
		}, `Cannot apply file table row at sequence ${frame.seq}`);
	}
	ready(cursor: number) {
		const session = this.ask;
		return this.run(async () => {
			if (!session || this.ask !== session) return;
			this.pendingAttachmentDrain = true;
			await this.device!.change(s => catchUp(s, { cursor }));
			if (!this.initialized) await this.store.commit(new Map([["table/initialized", true]]), []);
			if (this.ask !== session) return;
			this.initialized = true; this.synced = true;
			this.reportWaiting();
			await this.startNotesWhenReady();
			this.schedule();
		});
	}
	private engine?: Engine;
	private textCaughtUp = false;
	private noteActive = false;

	notesCaughtUp() {
		const session = this.ask;
		return this.run(async () => {
			if (!session || session !== this.ask) return;
			this.textCaughtUp = true; await this.startNotesWhenReady();
			this.schedule(false);
		});
	}
	private async startNotesWhenReady() {
		const session = this.ask;
		if (!session || !this.engine || !this.textCaughtUp || !this.synced || this.noteActive) return;
		this.notes.env.catchingUp = false;
		if (this.engine.tableNotesReady && this.attachmentsDirty) await this.planAttachments({kind: "settle"});
		await this.engine.initializeNoteFiles();
		await this.notes.input({t:"recheck"});
		if (this.ask !== session) return;
		if (!this.engine.tableNotesReady) throw new Error("Note handoff did not complete");
		this.noteActive = true;
		this.schedule();
	}
	noteWork() { if (this.synced && this.noteActive) this.schedule(false); }
	private async transmitNote(doc: string, p: NoteRequest) {
		if (await this.pathHeldByOther(p.path, p.file)) return;
		const {action, base, req} = p;
		const sealed = await this.wireNote(proposedNote(doc, p, 0, null));
		const common = { file: sealed.file, req: unhex(req), record: sealed.record, pathkey: sealed.pathkey, expectedChunks: null };
		const frame: ClientFrame = action === "set" ? { ...common, t: action, base, version: null } : { ...common, t: action, base: base! };
		const answer = await this.request(frame, f => (f.t === "ok" || f.t === "refused") && hex(f.req) === req);
		if (answer.t === "ok") {
			await this.notes.input({t: "answer", req, ok: answer.seq});
			if (this.waiting.has(p.file)) this.candidates.add(p.file);
		}
		else if (answer.t === "refused" && answer.row) {
			const row = await this.readFrame(answer.row);
			if (!row) return; // preserve the proposal until a trusted row can resolve its base or path
			if (!("kind" in row)) throw new Error("Expected a note refusal");
			await this.notes.input({t: "answer", req, refused: {row, missing: answer.missing}});
			await this.release(row.file, row.seq);
			if (answer.missing) throw new Error("Worker could not store the note change");
		}
		else if (answer.t === "refused") {
			await this.notes.input({ t: "answer", req, refused: { row: null, missing: answer.missing } });
			throw new Error("Worker could not store the note change");
		}
		else throw new Error("Worker could not store the note change");
	}
	// Scoped to one drain. A missing chunk must not starve other downloads or spin the socket.
	private failedDownloads = new Set<string>();
	private failedSends = new Set<string>();
	private failedNotes = new Set<string>();
	private passes = new Set<string>();
	private newDrain() {
		this.failedDownloads.clear();
		this.failedSends.clear();
		this.failedNotes.clear();
		this.passes.clear();
	}
	private scheduled = false;
	private schedule(newInput = true) {
		if (newInput) this.newDrain();
		if (this.scheduled) return;
		this.scheduled = true;
		void this.run(async () => { this.scheduled = false; if (this.synced) await this.drive({ kind: "settle" }); });
	}
	event(e: Event) {
		return this.run(async () => {
			if (!this.device) return;
			this.newDrain();
			this.attachmentsDirty = true;
			if (this.startup && !this.synced) {
				// A returning device knows its old file IDs. Keep explicit offline moves; D13
				// cannot infer them later when several files had identical bytes.
				if (this.initialized && !await this.store.get("table/fs")) await planDisk(this.device, this.disk, this.inputs, e);
				return;
			}
			await this.drive(e);
		});
	}
	private async forget(packet: Uint8Array) {
		const f = decodeClient(packet);
		if (f.t !== "forget" || !this.ask) return;
		const req = hex(f.req);
		await this.ask(packet, a => a.t === "forgotten" && hex(a.req) === req);
		await this.device!.forgotten(req);
	}
	private async send(file: string) {
		const d = this.device!;
		const path = d.proposal(file)?.request.data?.path ?? d.latest(file)?.path;
		if (!this.supportsSealedRows || this.waiting.get(file)?.conflictingSeal || (path && !this.inputs.allowed(path))) return { gone: false, missing: true };
		// Preserve the request ID on replay. An unsent record must use the new epoch
		// after removal, even if this proposal was prepared while offline.
		await d.change(async s => {
			const p = s.pending.get(file);
			if (!p) return;
			let request = p.request;
			// A 0.2.6 pending deletion stored only its base. Recover the tombstone
			// from that exact local row, or re-plan against a superseding row.
			if (request.t === "del" && !request.data) {
				const row = s.latest.get(file);
				if (row?.seq !== request.base) { s.pending.delete(file); s.forget.set(request.req, true); return; }
				request = { ...request, data: row };
			}
			const f = decodeClient(p.packet);
			if ((f.t === "set" || f.t === "restore" || f.t === "del") &&
				(!f.record || parseHeader(f.record).epoch !== this.keys.epoch || !p.sealedDeletion)) {
				const priorEpoch = p.priorEpoch !== undefined ? p.priorEpoch :
					p.sealedDeletion && f.record ? parseHeader(f.record).epoch : null;
				s.pending.set(file, { ...p, request, priorEpoch, sealedDeletion: true, packet: await this.inputs.pack(request) });
			}
		});
		const proposal = d.proposal(file);
		const pending = proposal?.request;
		if (pending?.data && await this.pathHeldByOther(pending.data.path, pending.file)) return { gone: false, missing: true };
		let gone = false, missing = false;
		await d.send(file, async packet => {
			const r = decodeClient(packet);
			if (!("req" in r) || !this.ask) throw new Error("Offline");
			const f = await this.ask(packet, a => (a.t === "ok" || a.t === "refused") && hex(a.req) === hex(r.req));
			if (f.t !== "ok" && f.t !== "refused") throw new Error("Wrong attachment answer");
			const req = hex(f.req);
			const row = f.t === "refused" && f.row ? await this.readFrame(f.row) : null;
			if (row === undefined) { missing = true; return; }
			if (row && "kind" in row) throw new Error("Expected an attachment refusal");
			const epoch = proposal?.priorEpoch !== undefined ? proposal.priorEpoch :
				"record" in r && r.record ? parseHeader(r.record).epoch : undefined;
			const answer: Answer = f.t === "ok" ? { req, ok: f.seq, epoch: epoch ?? undefined } : { req, missing: f.missing, row };
			missing = f.t === "refused" && f.missing;
			gone = await d.receive(answer, this.inputs, p => this.forget(p)) === "gone";
			if (row) await this.release(row.file, row.seq);
			if (f.t === "ok" && pending && this.waiting.has(pending.file)) this.candidates.add(pending.file);
		}, async r => { if (!pending || !this.waiting.has(pending.file)) await this.upload(r); });
		return { gone, missing };
	}
	private async planAttachments(event: Event) {
		await this.open();
		if (!this.inputs.attachments) return;
		const d = this.device!;
		if (this.startup) {
			await planDisk(d,this.disk,this.inputs,{kind:"startup"},this.failedDownloads,false);
			this.startup = false;
			if (event.kind !== "settle") await planDisk(d, this.disk, this.inputs, event, this.failedDownloads);
		} else {
			await planDisk(d, this.disk, this.inputs, event, this.failedDownloads);
		}
		const counts = await d.change(s => {
			const deletes: {key: string; incoming: boolean; path?: string}[] = [];
			const live = new Set(s.local.keys());
			for (const [file,row] of s.latest) {
				const local = s.local.get(file);
				if (row.deleted === null) live.add(file);
				if (!local || s.blocked.has(file) || s.pending.has(file)) continue;
				const hash = s.observed.get(local.path)?.hash;
				if (!hash) continue;
				const target = local.redundant && s.latest.get(local.redundant.target);
				if (target?.deleted === null && target.bytes.h === hash && local.redundant?.hash === hash)
					deletes.push({key: `remove/${file}/${target.seq}`, incoming: true, path: local.path});
				else if (row.deleted !== null && local.base.bytes?.h === hash)
					deletes.push({key: `remove/${file}/${row.seq}`, incoming: true, path: local.path});
			}
			for (const [file,p] of s.pending) if (p.request.t === "del" && p.acceptedDelete === undefined)
				deletes.push({key: `del/${file}/${p.request.req}`, incoming: false, path: s.local.get(file)?.path ?? s.latest.get(file)?.path});
			return {attachmentTotalLive:live.size, attachmentDeletes:deletes};
		});
		Object.assign(this.notes.env, counts);
		this.attachmentsDirty = false;
		this.pendingAttachmentDrain = true;
	}
	private async drive(event: Event) {
		const d = this.device!, before = d.revision;
		if (this.keys.state.pending?.tokenHash) return;
		const ranAttachments = this.attachmentsDirty || this.notes.env.attachmentTotalLive === undefined;
		if (ranAttachments) await this.planAttachments(event);
		if (this.engine && !this.noteActive) return;
		const state = this.notes.state;
		if (this.noteActive && ranAttachments && this.inputs.attachments && (this.notes.env.attachmentDeletes?.length ||
			state?.brakePaused || state?.pendingDeletes.size || state?.tombstonesOnDisk.size)) {
			await this.notes.input({ t: "attachmentInventory" });
		}
		const brake = this.notes.state?.brakePaused;
		if (brake?.awaiting) return;
		const held = new Set(brake?.declinedIds);
		if (held.size) {
			await d.change(s => {
				if (s.intent?.kind === "remove" && held.has(`remove/${s.intent.file}/${s.intent.seq}`)) s.intent = undefined;
				for (const [file,p] of s.pending) if (p.request.t === "del" && p.acceptedDelete === undefined && held.has(`del/${file}/${p.request.req}`)) {
					s.pending.delete(file); s.local.delete(file); // The confirmed row will be materialized again.
				}
			});
			if (d.revision !== before) this.attachmentsDirty = true;
		}
		if (this.noteActive && this.synced) {
			for (const req of this.notes.state!.forget.keys()) {
				await this.request({ t: "forget", req: unhex(req) }, f => f.t === "forgotten" && hex(f.req) === req);
				await this.notes.input({ t: "forgotten", req });
			}
			for (const id of this.notes.state!.inFlightNotes) {
				const n = this.notes.state!.notes.get(id);
				if (!n?.inFlight || n.inFlight.accepted !== undefined || this.failedNotes.has(n.id) || noteRequestBlocked(this.notes.state!, n) || !includedNote(this.notes.env, n.inFlight.path)) continue;
				try { await this.transmitNote(n.id, n.inFlight); }
				catch (err) { this.failedNotes.add(n.id); this.problem(n.inFlight.path, err); }
			}
		}
		if (!this.synced || !this.ask) return;
		if (!this.inputs.attachments) {
			this.attachmentsDirty = false;
			this.pendingAttachmentDrain = false;
			await d.sendForgets(p => this.forget(p));
			await this.resealNext();
			return;
		}
		if (!ranAttachments && !this.attachmentsDirty && !this.pendingAttachmentDrain) {
			await d.sendForgets(p => this.forget(p));
			await this.resealNext();
			return;
		}
		this.pendingAttachmentDrain = false;
		await d.sendForgets(p => this.forget(p));
		// An accepted delete waits for its ordered row. Let incoming rows run between passes.
		const files = await d.change(s => [...s.pending].filter(([, p]) => p.acceptedDelete === undefined).map(([file]) => file));
		for (const file of files) {
			if (!this.ask) break;
			if (this.failedSends.has(file)) continue;
			try { if ((await this.send(file)).missing) this.failedSends.add(file); }
			catch (e) { this.failedSends.add(file); this.problem("sending an attachment", e); }
		}
		if (await d.change(s => s.intent && !(s.intent.kind === "remove" && held.has(`remove/${s.intent.file}/${s.intent.seq}`)))) await executeIntent(d, this.disk, this.inputs, this.failedDownloads);
		await this.collectStages();
		const another = await d.needsAnotherPass(before, this.passes, [this.failedDownloads, this.failedSends]);
		this.attachmentsDirty = another;
		if (another) this.schedule(false);
		else { this.passes.clear(); await this.resealNext(); }
	}
	// The applied rows and accepted proposals are the durable source. The in-memory
	// index only saves rescanning the vault after each answer.
	private source(file: string): TrustedRow | undefined {
		const wait = this.waiting.get(file);
		if (wait?.conflictingSeal) return;
		const doc = this.notes.state?.filesToDocs.get(file);
		const p = doc ? this.notes.state?.notes.get(doc)?.inFlight : undefined;
		if (doc && p && wait && p.accepted === wait.seq)
			return proposedNote(doc, p, wait.seq, p.action === "del" ? wait.deleted ?? 0 : null);
		const row = this.applied(file);
		if (!doc && wait) {
			const deletion = this.device!.proposal(file);
			if (deletion?.acceptedDelete === wait.seq && deletion.request.t === "del") {
				const data = deletion.request.data ?? (row?.seq === deletion.request.base ? row : undefined);
				if (data && "bytes" in data) return { ...data, file, seq: wait.seq, deleted: wait.deleted ?? 0 };
			}
		}
		if (!row || !visiblePath(row.path) || (wait && wait.seq > row.seq)) return;
		const epoch = "kind" in row ? row.epoch ?? 0 : row.epoch;
		if (epoch !== this.keys.epoch || wait?.seq === row.seq) return row;
	}
	private async resealNext() {
		if (!this.supportsSealedRows || this.scheduled || !this.synced || !this.textCaughtUp || !this.ask || this.resealRetry !== undefined || this.keys.state.pending?.tokenHash) return;
		const epoch = this.keys.epoch, session = this.ask;
		if (this.scanEpoch !== epoch) {
			this.candidates = await this.device!.change(s => {
				const files = new Set<string>();
				for (const r of s.latest.values()) if (r.epoch !== epoch || this.waiting.has(r.file)) files.add(r.file);
				for (const [file,p] of s.pending) if (p.acceptedDelete !== undefined) files.add(file);
				return files;
			});
			for (const n of this.notes.state!.notes.values())
				if ((n.row && (n.row.epoch ?? 0) !== epoch) || n.inFlight?.accepted !== undefined)
					this.candidates.add(n.file);
			this.scanEpoch = epoch;
		}
		let job = await this.store.get<Reseal>("table/reseal");
		if (job && (!visiblePath(job.row.path) || this.waiting.get(job.row.file)?.conflictingSeal)) {
			await this.store.commit(new Map(), ["table/reseal"]);
			job = undefined;
		}
		if (!job && !this.candidates.size) return;
		while (!job) {
			const first = this.candidates.values().next();
			if (first.done) return;
			this.candidates.delete(first.value);
			const row = this.source(first.value);
			if (row && visiblePath(row.path)) {
				job = { req: id(), row, epoch };
				await this.store.commit(new Map([["table/reseal", job]]), []);
			}
		}
		const { row, req } = job;
		const record = "kind" in row ? (await this.wireNote(row)).record : await this.seal(row.file, row, row.deleted !== null);
		if (this.ask !== session || this.keys.epoch !== epoch || this.scheduled) return;
		if (this.engine?.hasPendingText) {
			this.notes.textDrained = () => { this.notes.textDrained = undefined; this.noteWork(); };
			return;
		}
		const answer = await this.request({ t: "reseal", req: unhex(req), file: unhex(row.file), base: row.seq, record },
			f => (f.t === "ok" || f.t === "refused") && hex(f.req) === req);
		if (answer.t === "refused") {
			if (answer.row) {
				const current = await this.readFrame(answer.row);
				if (current) await this.applyTrusted(current);
			}
			if (answer.missing) {
				if (this.ask === session) {
					const resume = (atReset: boolean) => {
						this.resealRetry = undefined;
						this.resealAfterReset = atReset;
						if (answer.row) this.onBudgetPause?.(false);
						if (this.ask === session) this.schedule();
					};
					if (answer.row) {
						this.onBudgetPause?.(true);
						this.resealRetry = retryDailyLimit(this.resealAfterReset, () => resume(true));
					} else {
						this.problem("updating file security", new Error("The Worker could not complete the file security update. It will try again."));
						this.resealRetry = setTimeout(() => resume(this.resealAfterReset), MAX_BACKOFF_MS);
					}
				}
				return;
			}
		} else if (answer.t === "ok") {
			// A replay may acknowledge the previous epoch's packet. Credit the
			// oldest possible seal and let the new epoch claim this exact seq.
			await this.applyTrusted({ ...row, seq: answer.seq, epoch: job.epoch });
			if (job.epoch !== this.keys.epoch) this.candidates.add(row.file);
			await this.device!.change(s => { s.forget.set(req, true); });
		} else throw new Error("The Worker could not confirm the file security update.");
		this.resealAfterReset = false;
		await this.store.commit(new Map(), ["table/reseal"]);
		await this.device!.sendForgets(p => this.forget(p));
		this.schedule(false);
	}
	private async collectStages() {
		const held = await this.device!.change(s => {
			const ids = new Set([...s.parked.values()].map(r => r.u));
			if (s.intent?.kind === "park") ids.add(s.intent.saved.u);
			for (const p of s.pending.values()) if (p.request.t !== "del") ids.add(p.request.data.bytes.u);
			return ids;
		});
		const old = (await this.store.list("table/stage/")).map(([k]) => k.slice("table/stage/".length)).filter(u => !held.has(u));
		if (old.length) await this.store.commit(new Map(), old.flatMap(u => ["table/blob/" + u, "table/stage/" + u]));
	}
	get caughtUp() { return this.synced && this.noteActive; }

	async snapshotAttachments() {
		if (!this.caughtUp) throw new Error("Waiting for the file table");
		if (!this.inputs.attachments) return undefined;
		return this.device!.change(s => [...s.latest.values()].filter(row => row.deleted === null)
			.map(row => ({ id: row.file, path: row.path, ref: row.bytes })));
	}
	async deleted() {
		if (!this.device || !this.inputs.attachments) return [];
		return this.device.change(s => [...s.latest.values()].filter(r => r.deleted !== null && r.deleted >= Date.now() - 30 * 86400000)
			.map(r => ({ id: r.file, path: r.path, deletedAt: r.deleted! })));
	}
	restore(file: string) {
		return this.run(async () => {
			if (!this.synced || !this.ask || !this.device) return "offline";
			const d = this.device;
			const row = await d.change(s => s.latest.get(file));
			if (!row || row.deleted === null) return;
			await d.change(s => restore(s, row, this.inputs));
			while (await d.change(s => s.pending.get(file)?.request.t === "restore")) {
				const result = await this.send(file);
				if (result.gone) return "gone";
				if (result.missing) return;
			}
			this.attachmentsDirty = true;
			this.schedule();
			return d.change(s => { const r = s.latest.get(file); return r?.deleted === null ? r.path : undefined; });
		});
	}
}
