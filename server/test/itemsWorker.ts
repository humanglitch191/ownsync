// The test endpoint substitutes an admitted session and a controllable Worker clock.
import { DurableObject } from "cloudflare:workers";
import { ItemStore } from "../src/items";
import { CLOSE } from "../src/wire";
import { dispatchItemFrame, encodeItemServer, itemEngineOffered, sendToOtherDevices } from "../src/itemsWire";
// The production gate lives in index.ts's fetch; this test double keeps the frame-level check to itself.
function requireItemEngine(engineVault: boolean, r: Request, ws: WebSocket) {
	if (!engineVault || itemEngineOffered(r)) return true;
	ws.close(CLOSE.updateNeeded, "Update needed");
	return false;
}
export { Owner, Pairing } from "../src/index";
type Env = { VAULT: DurableObjectNamespace<Vault> };
export class Vault extends DurableObject<Env> {
	clock = Date.UTC(2026, 0, 1); epoch = 1; recovery = false;
	ownWrites = 0; sweepRows = [0,0]; written = 0; read = 0; pinReads = 0;
	store = new ItemStore(this.ctx.storage, () => this.clock, (r, w, sql) => {
		this.read += r;
		this.written += w;
		if (sql?.startsWith("SELECT refs FROM engine_snapshots")) this.pinReads += r;
	});
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value INTEGER NOT NULL)");
		this.store.init();
	}
	fence = (s: WebSocket) => {
		const a = s.deserializeAttachment();
		return a.epoch === this.epoch && a.capable ? this.epoch : null;
	};
	async fetch(r: Request) {
		const u = new URL(r.url);
		if (r.headers.get("upgrade") === "websocket") {
			const pair = new WebSocketPair();
			this.ctx.acceptWebSocket(pair[1]);
			pair[1].serializeAttachment({ epoch: this.epoch, capable: u.searchParams.get("engine") === "2", url: r.url });
			return new Response(null, { status: 101, webSocket: pair[0] });
		}
		const { clock, epoch, recovery, fail, maintenance, failPublication, seedHeads, chunkBacklog, rotationChunks } = await r.json<{ rotationChunks?:string[]; failPublication?:boolean; seedHeads?: number; clock?: number; epoch?: number; recovery?: boolean; fail?: boolean; maintenance?: boolean; chunkBacklog?: number | "unblock" }>();
		if (clock !== undefined) this.clock = clock;
		if (epoch !== undefined) this.epoch = epoch;
		if (recovery !== undefined) this.recovery = recovery;
		if (fail === true) this.ctx.storage.sql.exec("CREATE TRIGGER fail_keep BEFORE INSERT ON engine_versions WHEN new.n=2 BEGIN SELECT RAISE(ABORT,'database or disk is full'); END");
		if (fail === false) this.ctx.storage.sql.exec("DROP TRIGGER fail_keep");
		const sql = this.ctx.storage.sql;
		if (failPublication === true) sql.exec("CREATE TRIGGER refuse_publication BEFORE UPDATE OF pending ON engine_snapshots BEGIN SELECT RAISE(ABORT,'refused publication'); END");
		if (failPublication === false) sql.exec("DROP TRIGGER refuse_publication");
		if (seedHeads) sql.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<?)
			INSERT INTO engine_heads SELECT printf('%032x',i),1,i,0,printf('%032x',i),printf('%032x',i),printf('%064x',i),0,1,x'01','[]',1 FROM ids`,seedHeads);
		if (typeof chunkBacklog === "number") {
			sql.exec("WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<?) INSERT INTO engine_chunks SELECT printf('%064x',i),x'01',0 FROM ids", chunkBacklog);
			sql.exec("CREATE TRIGGER chunk_block BEFORE DELETE ON engine_chunks WHEN OLD.id=printf('%064x',3) BEGIN SELECT RAISE(ABORT,'injected refusal'); END");
		}
		if (chunkBacklog === "unblock") sql.exec("DROP TRIGGER chunk_block");
		if (rotationChunks && this.store.installRotationList({epoch:this.epoch,opening:"00".repeat(32),seq:this.store.cursor(),chunks:rotationChunks}) !== "ok") throw Error("invalid test rotation");
		if (maintenance) this.store.afterSave(this.recovery);
		return Response.json({ storedVersions:sql.exec("SELECT count(*) n FROM engine_versions").one().n, snapshots:sql.exec("SELECT count(*) n FROM engine_snapshots WHERE part=0 AND pending=0").one().n,
			ownWrites:this.ownWrites,sweepRows:this.sweepRows,chunks: sql.exec("SELECT count(*) n FROM engine_chunks").one().n, written: this.written, read: this.read, pinReads: this.pinReads, cursor: this.store.cursor(), alarm: await this.ctx.storage.getAlarm() });
	}
	webSocketMessage(ws: WebSocket, m: ArrayBuffer | string) {
		if (!requireItemEngine(true, new Request(ws.deserializeAttachment().url), ws)) return;
		if (this.fence(ws) === null) return ws.close(4003, "stale session");
		try {
			if (typeof m === "string") throw Error("binary frame required");
			const before = this.written;
			let ack: number[] | undefined;
			dispatchItemFrame(this.store, new Uint8Array(m), {
				epoch: () => this.epoch, recovery: this.recovery,
				send: f => {
					ws.send(encodeItemServer(f));
					if (f.t==="ok") { this.ownWrites=this.written-before; ack=[this.read,this.written]; }
				}, others: f => sendToOtherDevices(ws, this.ctx.getWebSockets(), this.fence, f)
			});
			if (ack) this.sweepRows=[this.read-ack[0]!,this.written-ack[1]!];
		} catch (e) { ws.close(4000, String(e).slice(0, 100)); }
	}
	webSocketClose(ws: WebSocket) {
		try { ws.close(1000); } catch { }
	}
}
export default { fetch(r: Request, env: Env) { return env.VAULT.get(env.VAULT.idFromName(new URL(r.url).pathname)).fetch(r); } };
