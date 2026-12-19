// Transport for already sealed engine packets. The caller owns its durable outbox,
// verifies incoming items, and commits each callback before its promise resolves.
import { CHECKPOINT_ACK, checkpointQuery } from "../../../../server/src/checkpointCapability";
import { CLOSE, SHORT_ID_BYTES, decodeServer, encodeClient } from "../../../../server/src/wire";
import { decodeItemServer, encodeItemClient, isItemServerFrame, type ItemClientFrame, type ItemServerFrame } from "../../../../server/src/itemsCodec";
import { fetchRecords, vaultUrl } from "./membership";
import { MAX_BACKOFF_MS, retryDailyLimit } from "../../dailyLimit";
import type { Stored, VaultKeys } from "../../keys";

const backoff = (failures: number) => Math.min(100 * 2 ** failures, MAX_BACKOFF_MS);
declare const OWNSYNC_CREATE_CHECKPOINT_VAULT: boolean;
const buildCreatesCheckpointVault = typeof OWNSYNC_CREATE_CHECKPOINT_VAULT !== "undefined" && OWNSYNC_CREATE_CHECKPOINT_VAULT;

// The first Worker release whose engine dispatch accepts the legacy `status` frame (the dashboard's device
// list). An older one closes the whole socket on it, so it goes only to a Worker the names reply has shown.
const STATUS_WORKER = "0.2.13";
const takesStatus = (worker: string | undefined) =>
	!!worker && /^\d+\.\d+\.\d+$/.test(worker) && worker.localeCompare(STATUS_WORKER, undefined, { numeric: true }) >= 0;

type Request = Exclude<ItemClientFrame, {t: "since"}>;
type Delivery = Exclude<ItemServerFrame, {t: "more" | "done"}>;

/** What the dashboard shows for this device: its plugin version and kind, and the Worker's own release. */
export interface DeviceReport { version: string; worker(): string | undefined }

export type Status = "connecting" | "catching up" | "synced" | "offline" | "unauthorized" | "needs owner code" | "removed" | "frozen" | "deleted" | "update needed" | "daily limit";
export interface ConnectionSink {
	cursor(): number | Promise<number>;
	checkpoint(seq: number): void | Promise<void>;
	receive(frame: Delivery): void | Promise<void>;
	// On an item-local failure, commit the sealed frame (including seq) for retry before resolving.
	// Replay after a disconnect can repeat the same frame. Deduplicate in the local store.
	// Reject if durable storage itself failed: the stream must resume from its last checkpoint.
	defer(frame: Exclude<Delivery, {t: "relay"}>, error: unknown): void | Promise<void>;
	status(status: Status): void;
	problem(error: unknown): void;
}

export class EngineConnection {
	private socket?: WebSocket;
	private retry?: number;
	private reset?: number;
	private afterReset = false;
	private failures = 0;
	private ready = false;
	private caughtUp = false;
	private checkpointAcknowledged = false;
	private helloSent = false;
	private statusSent = false;
	private offered?: number;
	private writeRetry?: number;
	private writeFailures = 0;
	private state: Status = "offline";

	constructor(private host: string, private keys: VaultKeys, private sink: ConnectionSink, private owner?: Uint8Array, private report?: DeviceReport, private createCheckpointVault = buildCreatesCheckpointVault) {}

	canSendCheckpointNotes(): boolean {
		return this.checkpointAcknowledged && this.ready && this.socket?.readyState === WebSocket.OPEN;
	}

	epoch() { return this.keys.epoch; }
	canWrite(epoch: number) {
		return epoch === this.epoch() && !this.keys.state.pending && !this.keys.state.removed && !this.keys.state.fork;
	}
	get status() { return this.state; }
	// Called after hello and whenever the names reply reports the Worker's release.
	reportStatus() {
		const ws = this.socket;
		if (!this.helloSent || this.statusSent || ws?.readyState !== WebSocket.OPEN ||
			!this.report || !takesStatus(this.report.worker())) return;
		// The short ID matches /names. The engine has no durable count of kept copies.
		ws.send(encodeClient({t: "status", id: this.keys.me.id.subarray(0, SHORT_ID_BYTES), conflicts: 0, version: this.report.version}));
		this.statusSent = true;
	}
	private setStatus(s: Status) {
		if (s !== this.state) { this.state = s; this.sink.status(s); }
	}
	// A false return leaves a frozen packet with its caller for the next synced session.
	send(f: Request): boolean {
		const ws = this.socket;
		if (!this.ready || ws?.readyState !== WebSocket.OPEN) return false;
		if ("epoch" in f && (this.reset || this.writeRetry || !this.canWrite(f.epoch))) return false;
		if (f.t === "snapshotDelete" && (this.reset || this.writeRetry || !this.canWrite(this.epoch()))) return false;
		if (f.t === "relay" && this.keys.state.pending?.tokenHash) return false;
		ws.send(encodeItemClient(f));
		return true;
	}
	// Called when membership has a pending change, including a removal on this device.
	offer() {
		const p = this.keys.pendingOffer;
		if (!this.helloSent || !p || (!p.tokenHash && !this.caughtUp) || this.offered === p.number || this.socket?.readyState !== WebSocket.OPEN) return;
		this.offered = p.number;
		this.ready = false;
		this.setStatus("catching up");
		this.socket.send(encodeClient(p.tokenHash ? {t: "rotate", ...p, tokenHash: p.tokenHash} : {t: "append", ...p}));
	}
	// Shared with the initial older-key read, discarded on disconnect. The durable pin serves later readers.
	private opening?: { epoch: number; rows: Promise<Stored[]>; value: Promise<string | undefined> };
	verifiedOpening(epoch: number, records?: Stored[]) {
		const active = this.keys.epoch;
		const ws = this.socket;
		if (!ws || this.keys.state.fork || this.keys.state.removed || epoch > active) return Promise.resolve(undefined);
		const verify = (rows: Promise<Stored[]>, wanted: number) => rows.then(async chain => {
			const hash = await this.keys.openingHash(wanted, chain);
			if (ws !== this.socket || this.keys.epoch !== active) return;
			if (!hash) throw Error("Missing verified epoch opening");
			return hash;
		}).catch(error => {
			if (this.socket === ws) { this.reconnect(); this.sink.problem(error); }
			return undefined;
		});
		if (this.opening?.epoch !== active) {
			const rows = records ? Promise.resolve(records) : fetchRecords(this.host, this.keys.vaultId).then(r => r.records);
			this.opening = {epoch: active, rows, value: verify(rows, active)};
		}
		return epoch === active ? this.opening.value : verify(this.opening.rows, epoch);
	}
	private stopSocket() {
		this.opening=undefined;
		const ws = this.socket;
		this.socket = undefined;
		this.checkpointAcknowledged = false;
		this.ready = this.caughtUp = this.helloSent = this.statusSent = false;
		this.offered = undefined;
		ws?.close();
		window.clearTimeout(this.retry);
		window.clearTimeout(this.writeRetry);
		this.writeRetry = undefined;
	}
	disconnect() {
		this.stopSocket();
		window.clearTimeout(this.reset);
		this.reset = undefined;
		this.afterReset = false;
		this.setStatus("offline");
	}
	private synced() {
		if (!this.caughtUp || this.keys.state.pending) return;
		this.ready = true;
		this.failures = 0;
		this.setStatus(this.reset ? "daily limit" : this.writeRetry ? "catching up" : "synced");
	}
	private retryWrites() {
		if (this.writeRetry) return;
		this.writeRetry = window.setTimeout(() => {
			this.writeRetry = undefined;
			this.synced();
		}, backoff(this.writeFailures++));
		this.setStatus("catching up");
	}
	private reconnect(rekeyed = false) {
		this.stopSocket();
		this.setStatus("offline");
		this.retry = window.setTimeout(() => this.connect(), rekeyed ? 0 : backoff(this.failures++));
	}
	private dailyLimit() {
		if (this.reset) return;
		this.reset = retryDailyLimit(this.afterReset, () => {
			this.reset = undefined;
			this.afterReset = true;
			this.synced();
		});
		this.setStatus("daily limit");
	}
	connect() {
		if (this.socket) return;
		window.clearTimeout(this.retry);
		const ws = new WebSocket(vaultUrl(this.host, this.keys.vaultId) + checkpointQuery(this.owner && this.createCheckpointVault ? "create" : "sync"));
		this.socket = ws;
		ws.binaryType = "arraybuffer";
		this.setStatus("connecting");
		let receiving = Promise.resolve();
		const records: Stored[] = [];
		ws.onopen = () => { if (this.socket === ws) ws.send(encodeClient({t: "fetch", from: this.keys.fetchFrom()})); };
		ws.onmessage = e => {
			receiving = receiving.then(async () => {
				if (ws !== this.socket) return;
				if (e.data === CHECKPOINT_ACK) {
					if (!this.helloSent || this.caughtUp) throw Error("Unexpected checkpoint acknowledgement");
					this.checkpointAcknowledged = true;
					return;
				}
				const bytes = new Uint8Array(e.data as ArrayBuffer);
				if (!isItemServerFrame(bytes)) {
					const f = decodeServer(bytes);
					if (f.t === "record") { records.push(f); return; }
					if (f.t !== "records") throw Error("Unexpected membership response");
					await this.keys.receive(records.splice(0), true);
					if (this.socket !== ws) return;
					const { removed, fork } = this.keys.state;
					if (removed || fork) { this.disconnect(); this.setStatus(removed ? "removed" : "frozen"); return; }
					if (!this.helloSent) {
						if (this.keys.missingOlder) {
							const older = await fetchRecords(this.host, this.keys.vaultId);
							if (this.socket !== ws) return;
							await this.keys.learnOlder(older.records);
							if (this.keys.missingOlder) throw Error("Missing original vault key");
							if(this.socket!==ws || !await this.verifiedOpening(this.keys.epoch,older.records))return;
						}
						const token = await this.keys.token();
						if (ws !== this.socket) return;
						this.helloSent = true;
						ws.send(encodeClient({t: "hello", token, owner: this.owner}));
						this.reportStatus();
						this.setStatus("catching up");
						this.offer(); // Removal is independent of the item scan.
						const seq = await this.sink.cursor();
						if (ws !== this.socket) return;
						ws.send(encodeItemClient({t: "since", seq}));
					}
					this.offer();
					this.synced();
					return;
				}
				if (!this.helloSent) throw Error("Item arrived before hello");
				const f = decodeItemServer(bytes);
				if (f.t === "more" || f.t === "done") {
					await this.sink.checkpoint(f.seq);
					if (ws !== this.socket) return;
					if (f.t === "more") ws.send(encodeItemClient({t: "since", seq: f.seq}));
					else { this.caughtUp = true; this.offer(); this.synced(); }
					return;
				}
				if ("reason" in f && f.reason === "daily") this.dailyLimit();
				if ("reason" in f && (f.reason === "temporary" || f.reason === "full")) this.retryWrites();
				if (f.t === "ok" || ((f.t === "snapshotAnswer" || f.t === "chunkAnswer") && f.reason === "ok")) {
					this.afterReset = false;
					this.writeFailures = 0;
				}
				// The core keeps a full refusal pending. The reset time belongs to the connection.
				const delivery = f.t === "refused" && (f.reason === "daily" || f.reason === "temporary") ? {...f, reason: "full"} : f;
				try { await this.sink.receive(delivery); }
				catch (error) {
					if (delivery.t === "relay") this.sink.problem(error);
					else await this.sink.defer(delivery, error);
				}
				if (f.t === "item" && this.caughtUp && this.socket === ws) await this.sink.checkpoint(f.seq);
			}).catch(error => {
				if (this.socket === ws) {
					this.reconnect();
					this.sink.problem(error);
				}
			});
		};
		ws.onclose = e => {
			if (this.socket !== ws) return;
			const stopped = e.code === CLOSE.updateNeeded ? "update needed" : e.code === CLOSE.notOwner ? "needs owner code" :
				e.code === CLOSE.deleted ? "deleted" : undefined;
			if (stopped) { this.disconnect(); return this.setStatus(stopped); }
			if (e.code === 1013 && e.reason === "daily") this.dailyLimit();
			this.reconnect(e.code === CLOSE.rekeyed);
		};
	}
}
