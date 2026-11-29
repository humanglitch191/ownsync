// The encrypted connection between the sync engine and the Worker. The engine speaks in plain documents
// and updates; everything that leaves this file is sealed, and filed under an opaque tag. Every connection
// starts by reading the membership records, so a device takes in a new epoch, or learns it was removed,
// before it says hello with the epoch's token. Editors' presence (cursors) travels as live frames, but
// never reaches the engine.

import { WORKER_AUTO_UPDATE } from "./noticeText";
import { importGenesis } from "./genesis";
import { MAX_BACKOFF_MS, MigrationDailyLimit, MigrationUsageUnavailable, retryDailyLimit } from "./dailyLimit";
import type { TableSync } from "./tableSync";
import type { Engine } from "./core/engine";
import type { ClientMsg, Entry } from "./core/ports";
import type { Stored, VaultKeys } from "./keys";
import { ENVELOPE_OVERHEAD, KIND, PART_SIZE, concat, parsePart, splitUpdate, docTag, hex, openEnvelope, packEntry, parseHeader, sealEnvelope, unhex, unpackEntry } from "../../protocol/ownsync";
import { CLOSE, MAX_ENVELOPE, MAX_VERSION, SHORT_ID_BYTES, type ClientFrame, type ServerFrame, decodeServer, encodeClient } from "../../server/src/wire";

export type Status = "connecting" | "catching up" | "synced" | "offline" | "unauthorized" | "needs owner code" | "removed" | "frozen" | "deleted" | "update needed" | "daily limit";

const PRESENCE_MS = 150;
type Presence = { t: "presence"; note: string; data: Uint8Array };
const vaultUrl = (host: string, vaultId: Uint8Array) => `${host.replace(/\/$/, "").replace(/^http/, "ws")}/vault/${hex(vaultId)}`;

/** Every membership record and the sealed recovery key, without a token: what a recovering device starts from. */
export function fetchRecords(host: string, vaultId: Uint8Array): Promise<{ records: Stored[]; recovery: Uint8Array }> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(vaultUrl(host, vaultId));
		ws.binaryType = "arraybuffer";
		const records: Stored[] = [];
		ws.onopen = () => ws.send(encodeClient({ t: "fetch", from: 0 }));
		ws.onmessage = (e: MessageEvent) => {
			const f = decodeServer(new Uint8Array(e.data as ArrayBuffer));
			if (f.t === "record") records.push(f);
			else if (f.t === "records") {
				resolve({ records, recovery: f.recovery });
				ws.close();
			}
		};
		ws.onclose = () => reject(new Error("the Worker closed the connection"));
		ws.onerror = () => reject(new Error("could not reach the Worker"));
	});
}

export interface TransportOptions {
	attachments: TableSync;
	tableCapable?(): Promise<boolean>;
	/** The Worker's owner code (64 hex characters): needed only to create the vault on the Worker. */
	owner?: string;
	onStatus?(status: Status): void;
	onNotice?(message: string): void;
	onUnidentifiedUpdate?(at: number): void;
	onDeviceUpdateNeeded?(id: string, needed: boolean): void;
	onProblem?(what: string, err: unknown): void;
	/** Another device's presence in a note: an awareness update, still to be validated. */
	onPresence?(note: string, update: Uint8Array): void;
	/** This plugin's version, and how many conflict and recovered copies the vault has: for the owner's dashboard. */
	version?: string;
	conflicts?(): number;
}

export class Transport {
	status: Status = "offline";
	private ws: WebSocket | null = null;
	private wakeSocket: WebSocket | null = null;
	private wanted = false;
	private attempts = 0;
	private retry: number | null = null;
	private tags = new Map<string, Promise<Uint8Array>>(); // "<epoch>:<document>" → tag
	private authed = false; // this socket has said hello
	private sentTable = false;
	private batch: Stored[] = []; // records arriving, until the end marker
	private offered = -1; // number of the record last offered to the Worker on this socket
	private sending: Promise<void> = Promise.resolve(); // seal and send strictly in order
	private receiving: Promise<void> = Promise.resolve(); // open and deliver strictly in order
	private presenceOut = new Map<string, Uint8Array>(); // note → newest presence not yet sent
	private held: ClientMsg[] = []; // waiting for this device's own key change (see send)
	private presenceTimer: number | null = null;
	private reported = -1; // the conflict count last reported on this socket

	private blockedBy?: string;
	private deferredLarge = new Map<string, Extract<ClientMsg, {t:"publish" | "snapshot"}>>();
	private announcedWait = new Map<string,string>();
	private multipart?: boolean; // undefined on a Worker predating the feature
	private partReply?: { type: "multipart" | "partStored"; resolve(): void; reject(e: Error): void };
	private incoming?: { group: string; tag: string; count: number; last: number; parts: Uint8Array[] };
	private engineConnected = false;
	private textCaughtUp = false;
	private switched = false;
	private stopGenesis?: () => void;
	private waiting?: { matches: (f: ServerFrame) => boolean; resolve: (f: ServerFrame) => void; reject: (err: Error) => void };
	constructor(private readonly host: string, private readonly keys: VaultKeys, private readonly engine: Engine, private readonly opts: TransportOptions) {}

	async connect(): Promise<void> {
		this.wanted = true;
		if (this.ws) return;
		const ws = new WebSocket(vaultUrl(this.host, this.keys.vaultId) + "?multipart&deviceUpdates");
		ws.binaryType = "arraybuffer";
		this.ws = ws;
		this.authed = false; this.sentTable = false; this.engineConnected = false; this.switched = false;
		this.blockedBy = undefined; this.deferredLarge.clear(); this.announcedWait.clear();
		this.batch = []; this.textCaughtUp = false; this.multipart = undefined; this.incoming = undefined;
		this.held = []; // the engine sends what it still needs again on the new connection
		this.offered = -1;
		this.reported = -1;
		this.set("connecting");
		ws.onopen = () => {
			if (ws !== this.ws) return;
			this.attempts = 0;
			ws.send(encodeClient({ t: "fetch", from: this.keys.fetchFrom() }));
		};
		ws.onmessage = (e: MessageEvent) => {
			if (ws !== this.ws) return;
			let frame: ServerFrame;
			try { frame = decodeServer(new Uint8Array(e.data as ArrayBuffer)); }
			catch (err) { this.receiveFailed(ws, err); return; }
			// A rotation can be waiting for an upload inside the engine's receive queue.
			// Upload receipts have no engine effects and must be delivered independently.
			if (frame.t === "unidentifiedUpdate") {
				this.opts.onUnidentifiedUpdate?.(frame.at);
				return;
			}
			if (frame.t === "deviceUpdateNeeded") {
				this.opts.onDeviceUpdateNeeded?.(hex(frame.id).toUpperCase(), frame.needed);
				return;
			}
			if (frame.t === "multipartBlocked") {
				this.blockedBy = frame.device;
				if (this.partReply?.type === "multipart") { this.partReply.resolve(); this.partReply = undefined; }
				for (const msg of this.deferredLarge.values()) this.noticeWait(msg);
				return;
			}
			if (frame.t === "multipart") {
				this.multipart = frame.enabled;
				if (frame.enabled && this.blockedBy) {
					this.blockedBy = undefined;
					const pending = [...this.deferredLarge.values()];
					this.deferredLarge.clear(); this.announcedWait.clear();
					for (const msg of pending) if (msg.t === "publish" || !this.keys.state.resnapshot) void this.send(ws,msg);
					if (this.keys.state.resnapshot) void Promise.resolve(this.resnapshotting).then(() => this.resnapshot())
						.catch(err => this.opts.onProblem?.("resuming snapshots",err));
				}
			}
			if (frame.t === "partStored" || frame.t === "multipart") {
				if (this.partReply?.type === frame.t && (frame.t !== "multipart" || frame.enabled)) {
					this.partReply.resolve(); this.partReply = undefined;
				}
				return;
			}
			this.receiving = this.receiving.then(() => this.receive(ws, frame)).catch(err => this.receiveFailed(ws, err));
		};
		ws.onclose = (e: CloseEvent) => this.closed(ws, e.code);
	}

	disconnect(): void {
		this.wanted = false;
		if (this.retry) window.clearTimeout(this.retry);
		const ws = this.ws;
		if (!ws) return;
		ws.close();
		this.closed(ws, 1000); // don't wait for the close handshake
	}

	/** A hide or network loss starts a new wake cycle, even during a previous wake's handshake. */
	suspended(): void {
		this.wakeSocket = null;
	}

	/** Both visible and online may fire on return. Replace the pre-sleep socket only once. */
	async wake(): Promise<void> {
		if (!this.wanted || (this.ws && this.ws === this.wakeSocket)) return;
		this.disconnect();
		const connecting = this.connect();
		this.wakeSocket = this.ws;
		await connecting;
	}

	/** Relay this device's presence in a note to the others. At most one batch per PRESENCE_MS; only the newest per note goes. */
	presence(note: string, update: Uint8Array): void {
		if (!this.switched) return;
		this.presenceOut.set(note, update);
		this.presenceTimer ??= window.setTimeout(() => {
			this.presenceTimer = null;
			const ws = this.ws;
			if (ws && this.authed) for (const [note, data] of this.presenceOut) this.send(ws, { t: "presence", note, data });
			this.presenceOut.clear();
		}, PRESENCE_MS);
	}

	/** Offers the Worker the record the keys want added. A rotation waits until this device has caught up: its snapshots must hold everything. */
	offer(): void {
		const p = this.keys.state.pending, ws = this.ws;
		if (!p || !ws || !this.authed || p.number === this.offered || (p.tokenHash && (this.status !== "synced" || !this.opts.attachments.caughtUp))) return;
		this.offered = p.number;
		const { number, recovery, blob, tokenHash } = p;
		ws.send(encodeClient(tokenHash ? { t: "rotate", number, tokenHash, recovery, blob } : { t: "append", number, recovery, blob }));
	}

	/**
	 * Tells the Worker this device's short ID, version and conflict count, once caught up (`now`: it just has) and again
	 * when the count changes.
	 */
	report(now = false): void {
		const ws = this.ws, conflicts = this.opts.conflicts?.() ?? 0;
		if (!ws || ws.readyState !== WebSocket.OPEN || (!now && this.status !== "synced") || conflicts === this.reported) return;
		this.reported = conflicts;
		ws.send(encodeClient({ t: "status", id: this.keys.me.id.slice(0, SHORT_ID_BYTES), conflicts, version: (this.opts.version ?? "").slice(0, MAX_VERSION) }));
	}

	private set(status: Status): void {
		if (this.status === status) return;
		this.status = status;
		this.opts.onStatus?.(status);
	}

	private closed(ws: WebSocket, code: number): void {
		if (this.ws !== ws) return;
		this.ws = null;
		this.wakeSocket = null;
		this.partReply?.reject(new Error("Note upload interrupted")); this.partReply = undefined;
		this.opts.attachments.disconnect();
		this.waiting?.reject(new Error("Attachment connection closed")); this.waiting = undefined;
		this.stopGenesis?.(); this.stopGenesis = undefined;
		void this.engine.disconnected();
		if (code === CLOSE.updateNeeded && this.sentTable) {
			this.wanted = false;
			return this.set("update needed");
		}
		if (code === CLOSE.unauthorized || code === CLOSE.notOwner || code === CLOSE.deleted) {
			this.wanted = false;
			return this.set(code === CLOSE.notOwner ? "needs owner code" : code === CLOSE.deleted ? "deleted" : "unauthorized");
		}
		if (code === CLOSE.rekeyed) this.attempts = 0; // another device rotated: come back at once for the new key
		this.set("offline");
		if (this.wanted) this.retry = window.setTimeout(() => void this.connect().catch(() => {}), Math.min(100 * 2 ** this.attempts++, MAX_BACKOFF_MS));
	}

	private tag(epoch: number, vmk: Uint8Array, doc: string): Promise<Uint8Array> {
		const key = `${epoch}:${doc}`;
		let tag = this.tags.get(key);
		if (!tag) this.tags.set(key, (tag = docTag(vmk, this.keys.vaultId, doc)));
		return tag;
	}

	private send(ws: WebSocket, msg: ClientMsg | Presence): Promise<boolean> {
		// While this device's own key change is waiting, nothing new is sealed under the old key, which a device
		// being removed (or, when recovering, every other device) can still read. Stored messages wait for the new
		// key; live ones go, since what they carry follows in the stored ones anyway.
		if (this.keys.state.pending?.tokenHash && msg.t !== "subscribe") {
			if (msg.t === "publish" || msg.t === "snapshot") this.held.push(msg);
			return Promise.resolve(false);
		}
		const sent = this.sending.then(async () => {
			if (ws !== this.ws || ws.readyState !== WebSocket.OPEN) return false;
			return this.sendSealed(ws, msg);
		}).catch(err => { this.opts.onProblem?.("sending to the Worker", err); return false; });
		this.sending = sent.then(() => {});
		return sent;
	}

	private uploadFrame(ws: WebSocket, frame: ClientFrame, type: "multipart" | "partStored") {
		if (ws !== this.ws || ws.readyState !== WebSocket.OPEN) throw new Error("Note upload interrupted");
		return new Promise<void>((resolve, reject) => {
			this.partReply = { type, resolve, reject };
			try { ws.send(encodeClient(frame)); }
			catch (e) { this.partReply = undefined; ws.close(); reject(e); }
		});
	}

	private noticeWait(msg: Extract<ClientMsg, {t:"publish" | "snapshot"}>) {
		const doc = msg.t === "publish" ? msg.entry.doc : msg.doc;
		if (!this.blockedBy || this.announcedWait.get(doc) === this.blockedBy) return;
		this.announcedWait.set(doc,this.blockedBy);
		this.opts.onNotice?.((this.engine.pathOf(doc) ?? "A large note") + " waits until " + this.blockedBy + " updates. Everything else is syncing.");
	}

	private async sendSealed(ws: WebSocket, msg: ClientMsg | Presence): Promise<boolean> {
		if (msg.t === "subscribe") { ws.send(encodeClient(msg)); return true; }
		const { vaultId, epoch, vmk } = this.keys;
		const entry: Entry = msg.t === "snapshot" ? { doc: msg.doc, kind: "snapshot", data: msg.data } : msg.t === "presence" ? { doc: msg.note, kind: "update", data: msg.data } : msg.entry;
		const doc = await this.tag(epoch, vmk, entry.doc);
		const kind = msg.t === "presence" ? KIND.presence : entry.kind === "snapshot" ? KIND.snapshot : KIND.update;
		const payload = packEntry(entry.doc, entry.data);
		const header = { vmk, vaultId, docId: doc, epoch, deviceId: this.keys.me.id };
		if (payload.length + ENVELOPE_OVERHEAD > MAX_ENVELOPE) {
			if (msg.t !== "publish" && msg.t !== "snapshot") return false; // the stored update follows
			if (this.multipart === undefined) throw new Error((this.engine.pathOf(entry.doc) ?? "This large note") + " is saved on this device. " + WORKER_AUTO_UPDATE);
			if (!this.multipart) {
				if (!this.blockedBy) await this.uploadFrame(ws, { t: "enableMultipart" }, "multipart");
				if (!this.multipart) {
					this.deferredLarge.set(msg.t === "publish" ? "publish/"+msg.id : "snapshot/"+entry.doc, msg);
					this.noticeWait(msg);
					return false;
				}
			}
			const parts = splitUpdate(concat(Uint8Array.of(kind), payload));
			for (const [index, plaintext] of parts.entries()) {
				const envelope = await sealEnvelope({ ...header, kind: KIND.updatePart, plaintext });
				if (this.keys.epoch !== epoch || this.keys.state.pending?.tokenHash) { ws.close(); return false; }
				await this.uploadFrame(ws, { t: "stageUpdate", index, envelope }, "partStored");
			}
			if (this.keys.epoch !== epoch || this.keys.state.pending?.tokenHash) { ws.close(); return false; }
			await this.uploadFrame(ws, { t: "finishUpdate", doc, count: parts.length,
				publish: msg.t === "publish" ? msg.id : null, base: msg.t === "snapshot" ? msg.base : 0 }, "partStored");
			return true;
		}
		const envelope = await sealEnvelope({ ...header, kind, plaintext: payload });
		if (ws !== this.ws || ws.readyState !== WebSocket.OPEN) return false;
		ws.send(encodeClient(msg.t === "publish" ? { t: "publish", id: msg.id, doc, envelope } :
			msg.t === "snapshot" ? { t: "snapshot", doc, base: msg.base, envelope } : { t: "live", doc, envelope }));
		return true;
	}

	private connectNotes(ws: WebSocket) {
		if (this.engineConnected) return;
		this.engineConnected = true;
		return this.engine.connected({send:msg => this.send(ws,msg)});
	}

	private ask(ws: WebSocket, packet: Uint8Array, matches: (f: ServerFrame) => boolean): Promise<ServerFrame> {
		return new Promise((resolve,reject) => {
			if (this.waiting || this.ws !== ws || ws.readyState !== WebSocket.OPEN || this.keys.state.pending?.tokenHash)
				return reject(new Error("Attachment connection unavailable"));
			this.waiting = {matches,resolve,reject};
			try { ws.send(packet); } catch (e) { this.waiting = undefined; reject(e); }
		});
	}

	private receiveFailed(ws: WebSocket, err: unknown) {
		if (ws !== this.ws) return;
		this.opts.onProblem?.("a message from the Worker", err);
		ws.close();
	}

	private async receive(ws: WebSocket, f: ServerFrame): Promise<void> {
		if (ws !== this.ws) return;
		if (this.incoming && f.t === "more") {
			// Page cursor is volatile until the whole group reaches the engine.
			ws.send(encodeClient({ t: "subscribe", after: f.seq })); return;
		}
		if (this.incoming && (f.t === "synced" || f.t === "ack")) throw new Error("Note upload changed during catch-up");
		if (this.waiting?.matches(f)) {
			const waiter = this.waiting; this.waiting = undefined; waiter.resolve(f); return;
		}
		const sync = this.opts.attachments;
		if (f.t === "format") {
			try {
				if (f.table && !this.switched) {
					this.switched = true; this.stopGenesis?.();
					this.set("catching up");
					await this.engine.useTable(await sync.nameKey());
					const after = await sync.connect((p,match) => this.ask(ws,p,match), this.multipart !== undefined, this.engine);
					if (ws !== this.ws) return;
					ws.send(encodeClient({t:"since",after}));
				} else if (!f.table && this.engine.tableActive) throw new Error("Worker no longer holds the migrated attachment table");
				if (f.table) await this.connectNotes(ws);
				else this.beginGenesis(ws, sync);
			} catch (e) { ws.close(); throw e; }
			return;
		}
		if (this.switched) {
			if (f.t === "row" || f.t === "tableSynced") {
				const apply = f.t === "row" ? sync.row(f.row) : sync.ready(f.seq);
				void apply.then(() => this.finishCatchUp(ws)).catch(err => this.receiveFailed(ws, err)); return;
			}
			if (f.t === "tableMore") { ws.send(encodeClient({t:"since",after:f.seq})); return; }
			if (f.t === "stored" || f.t === "chunk" || f.t === "missing" || f.t === "marked") return;
		}
		if (f.t === "record") return void this.batch.push(f);
		if (f.t === "records") return this.records(ws);
		if (!this.switched) return;
		if (f.t !== "entry" && f.t !== "live") {
			if (f.t !== "more" && f.t !== "synced" && f.t !== "ack") return;
			// Report device status as soon as the text subscription catches up.
			if (f.t === "synced") {
				this.report(true);
			}
			await this.engine.receive(f);
			if (f.t === "synced") {
				this.textCaughtUp = true;
				void sync.notesCaughtUp().then(() => this.finishCatchUp(ws)).catch(err => this.receiveFailed(ws, err));
			}
			return;
		}
		// Sealed before a rotation this device accepted. The rotation's snapshots hold what came before it, and
		// accepting these would let a removed device, with the server's help, slip in edits under the old key.
		if (parseHeader(f.envelope).epoch < this.keys.epoch) return;
		// Fails if the envelope was altered, or filed under another document's tag.
		let { kind, plaintext, deviceId } = await openEnvelope(f.envelope, this.keys.vaultId, f.doc, this.keys.keyFor);
		if (kind === KIND.updatePart) {
			if (f.t !== "entry") throw new Error("The Worker sent an incomplete live note");
			const part = parsePart(plaintext), tag = hex(f.doc) + hex(deviceId);
			if (!part.bytes.length || part.bytes.length > PART_SIZE || (part.index + 1 < part.count && part.bytes.length !== PART_SIZE))
				throw new Error("Part of a large note could not be read");
			if (!this.incoming && !part.index) this.incoming = { group: part.groupId, tag, count: part.count, last: f.seq - 1, parts: [] };
			const group = this.incoming;
			if (!group || group.group !== part.groupId || group.tag !== tag || group.count !== part.count ||
				group.parts.length !== part.index || group.last + 1 !== f.seq) throw new Error("Part of a large note is missing");
			group.parts.push(part.bytes); group.last = f.seq;
			if (group.parts.length < part.count) return;
			this.incoming = undefined;
			const whole = concat(...group.parts);
			kind = whole[0]!; plaintext = whole.subarray(1);
		} else if (this.incoming && f.t === "entry") throw new Error("The large note changed while it was downloading");
		const { docId, update } = unpackEntry(plaintext);
		if (kind === KIND.presence && f.t === "live") return this.opts.onPresence?.(docId, update);
		// Anything else (presence replayed as a stored entry, say) must not reach the engine as a document update.
		if (kind !== KIND.update && kind !== KIND.snapshot) throw new Error(`unexpected envelope kind ${kind}`);
		const entry: Entry = { doc: docId, kind: kind === KIND.snapshot ? "snapshot" : "update", data: update };
		await this.engine.receive(f.t === "entry" ? { t: "entry", seq: f.seq, entry } : { t: "live", entry });
	}

	// The text subscription and table catch-up finish independently. Rotation must
	// enumerate the confirmed note rows before it declares the new epoch backed up.
	private async finishCatchUp(ws: WebSocket) {
		if (ws !== this.ws || !this.textCaughtUp || this.status !== "catching up" ||
			!this.opts.attachments.caughtUp) return;
		this.set("synced");
		this.report();
		this.offer();
		if (this.keys.state.resnapshot) await this.resnapshot();
	}

	private beginGenesis(ws: WebSocket, sync: TableSync, afterReset = false) {
		if (this.stopGenesis || this.switched || this.ws !== ws) return;
		this.stopGenesis = importGenesis(vaultUrl(this.host,this.keys.vaultId),this.keys,sync,(stale,err) => {
			this.stopGenesis = undefined;
			if (err instanceof MigrationDailyLimit || err instanceof MigrationUsageUnavailable) {
				const budget = err instanceof MigrationDailyLimit;
				if (budget) {
					this.set("daily limit");
					if (!afterReset) this.opts.onNotice?.(err.message);
				} else this.opts.onProblem?.("migrating the vault", err);
				const resume = () => {
					this.stopGenesis = undefined;
					this.set("catching up");
					this.beginGenesis(ws, sync, budget || afterReset);
				};
				const retry = budget ? retryDailyLimit(afterReset, resume) : setTimeout(resume, MAX_BACKOFF_MS);
				this.stopGenesis = () => { clearTimeout(retry); this.stopGenesis = undefined; };
			} else if (err) this.opts.onProblem?.("migrating the vault",err);
			if (stale) this.beginGenesis(ws, sync);
		}, message => this.opts.onProblem?.("migration gap", new Error(message)));
	}

	private async records(ws: WebSocket): Promise<void> {
		const batch = this.batch;
		this.batch = [];
		const priorEpoch = this.keys.epoch;
		await this.keys.receive(batch);
		if (ws !== this.ws) return;
		if (!this.keys.state.pending?.tokenHash && this.held.length) {
			const held = this.held;
			this.held = [];
			for (const msg of held) this.send(ws, msg);
		}
		const k = this.keys.state;
		if (k.removed || k.fork) {
			this.disconnect(); // stop publishing until the user has seen it
			return this.set(k.removed ? "removed" : "frozen");
		}
		if (!this.authed) {
			// Joined after a rotation: first the older keys, which attachments uploaded before then are sealed with.
			if (this.keys.missingOlder) {
				try {
					const { records } = await fetchRecords(this.host, this.keys.vaultId);
					if (ws !== this.ws) return;
					await this.keys.learnOlder(records);
				} catch (err) {
					if (ws !== this.ws) return;
					this.opts.onProblem?.("fetching older keys", err);
					ws.close();
					return;
				}
				if (ws !== this.ws) return;
				if (this.keys.missingOlder) {
					this.opts.onProblem?.("fetching older keys", new Error("Missing original vault key"));
					ws.close();
					return;
				}
			}
			const token = await this.keys.token();
			if (ws !== this.ws) return;
			let capable: boolean;
			try {
				capable = this.engine.tableActive || !!await this.opts.tableCapable?.();
			} catch (e) { ws.close(); throw e; }
			if (ws !== this.ws) return;
			this.authed = true;
			// The owner code goes along only when this device is creating the vault (see main.ts).
			ws.send(encodeClient(this.opts.owner ? { t: "hello", token, owner: unhex(this.opts.owner) } : { t: "hello", token }));
			this.set("catching up");
			if (capable) {
				ws.send(encodeClient({t:"table"}));
				this.sentTable = true;
				this.report(true);
			} else this.opts.onProblem?.("migration",new Error("Vault sync is waiting for a Worker update. " + WORKER_AUTO_UPDATE));
		}
		this.offer();
		if (this.keys.epoch !== priorEpoch) this.opts.attachments.noteWork();
		if (k.resnapshot && this.status === "synced") await this.resnapshot();
	}

	private resnapshotting?: Promise<void>;
	// After taking in a new epoch, every device sends all it holds under it: the rotating device's snapshots
	// lack whatever other devices wrote under the old key that it hadn't seen.
	private resnapshot(): Promise<void> {
		return this.resnapshotting ??= (async () => {
			try {
				if (!this.keys.state.resnapshot) return;
				if (!(await this.engine.snapshotAll())) return;
				await this.sending;
				await this.keys.snapshotted();
			} finally { this.resnapshotting = undefined; }
		})();
	}
}
