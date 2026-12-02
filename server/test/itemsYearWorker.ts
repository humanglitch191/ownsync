import { DurableObject } from "cloudflare:workers";
import { ItemStore, type Put } from "../src/items";
import { MAX_MARK } from "../src/wire";
import { DAY, WINDOW } from "../src/itemsHistory";
import { dispatchItemFrame, encodeItemClient } from "../src/itemsWire";

const id = (n: number, width = 32) => n.toString(16).padStart(width, "0");
// Deterministic size fixtures, not sampled owner files. Nearest-rank percentiles
// interpolate through the supplied median/p95. The work median and tails are assumptions.
function noteBody(profile: string | null, item: number, rev: number) {
	if (!profile) return new Uint8Array(4096);
	const rank = (item + 49) % 100 + 1, high = profile === "work" ? 61000 : 8000;
	const size = Math.round(rank <= 50 ? 100 + (rank-1)*1200/49 : rank <= 95 ?
		1300 + (rank-50)*(high-1300)/45 : high + (rank-95)*high/5);
	const header = {vault:id(1),item:id(item),incarnation:id(123),kind:"note",version:1,epoch:1,
		rev,op:id(rev),path:"notes/"+item+".md",deleted:false,content:"",last:{[id(1)]:id(rev)}};
	// ASCII note, uncompressed JSON, inline marker, 12-byte nonce and 16-byte GCM tag.
	return new Uint8Array(size + JSON.stringify(header).length + 1 + 12 + 16);
}
const base = Date.UTC(2026, 0, 1);
export class Bench extends DurableObject {
	now = base; reads = 0; writes = 0; pruneReads = 0; pruneWrites = 0;
	store = new ItemStore(this.ctx.storage, () => this.now, (r, w, sql) => {
		this.reads += r;
		this.writes += w;
		if (sql?.startsWith("SELECT item,rev,n,saved at") || sql?.startsWith("DELETE FROM engine_versions")) {
			this.pruneReads += r;
			this.pruneWrites += w;
		}
	});
	chunkScan?: string;
	stats() { return [this.reads, this.writes, this.pruneReads, this.pruneWrites]; }
	reset() { this.reads = this.writes = this.pruneReads = this.pruneWrites = 0; }
	async fetch(req: Request) {
		const u = new URL(req.url), action = u.pathname.slice(1), n = Number(u.searchParams.get("n")), day = Number(u.searchParams.get("day"));
		const profile = u.searchParams.get("profile");
		const sql = this.ctx.storage.sql, head = noteBody(profile,0,1);
		const p: Put = { item: id(0), inc: id(123), op: id(0), epoch: 1, expect: 0, path: id(0, 64), deleted: false, hold: false, head, chunks: [], keep: [], release: [] };
		this.reset();
		if (action === "fullStore") {
			const chunk=id(1,64);
			sql.exec("INSERT INTO engine_chunks VALUES(?,x'01',?)", chunk,base);
			sql.exec("UPDATE engine_heads SET chunks=? WHERE item=?", JSON.stringify([chunk]), id(n));
			sql.exec(`INSERT INTO engine_versions SELECT item,rev,seq,at,inc,op,path,deleted,epoch,head,chunks,size,1,'clash',at
				FROM engine_heads ORDER BY item LIMIT ?`,MAX_MARK+1);
			sql.exec("CREATE TRIGGER full_put BEFORE INSERT ON engine_heads BEGIN SELECT RAISE(ABORT,'SQLITE_FULL'); END");
			sql.exec("CREATE TRIGGER full_setting BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT,'SQLITE_FULL'); END");
			return Response.json(true);
		}
		if (action === "coldPass") {
			// New store on the same database simulates losing the in-memory cooldown.
			this.now = base+day*DAY;
			let acknowledged=false, passReads=0, scanReads=0;
			const cold=new ItemStore(this.ctx.storage,()=>this.now,(r,_w,query)=>{
				if (acknowledged) passReads+=r;
				if (query?.startsWith("WITH used")) { scanReads+=r; this.chunkScan=query; }
			});
			dispatchItemFrame(cold,encodeItemClient({t:"put",...p}),{
				epoch:()=>1,recovery:false,others:()=>{},send:answer=>{
					if (answer.t!=="refused" || answer.reason!=="full") throw Error("expected capacity refusal");
					acknowledged=true;
				}
			});
			return Response.json({passReads,scanReads});
		}
		if (action === "scanOnly") {
			const cursor=sql.exec(this.chunkScan!,base+DAY,MAX_MARK);
			cursor.toArray();
			return Response.json({reads:cursor.rowsRead});
		}
		if (action === "sweepFault") {
			const pin = this.store.snapshotPut({id:id(1), epoch:1, refs:[{item:id(1), rev:1}], names:Uint8Array.of(1), chunks:[]}, 1);
			if (pin !== "ok") throw Error("snapshot refused: " + pin);
			// Refuse in the middle of the third item, after two complete items.
			sql.exec("CREATE TRIGGER refuse_cleanup BEFORE DELETE ON engine_versions WHEN OLD.item='" + id(3) +
				"' AND OLD.rev=25 BEGIN SELECT RAISE(ABORT,'daily row write limit exceeded'); END");
			return new Response(null, {status:204});
		}
		if (action === "sweepUnblock") {
			sql.exec("DROP TRIGGER refuse_cleanup");
			this.store.snapshotDelete(id(1));
			return new Response(null, {status:204});
		}
		if (action === "sweepState") {
			return Response.json({versions: sql.exec("SELECT count(*) AS n FROM engine_versions").one().n,
				firstVersion: !!this.store.version(id(1), 1, 0, false),
				completed: sql.exec("SELECT value FROM settings WHERE key='enginePrune'").toArray()[0]?.value ?? null});
		}
		if (action === "sweepTyping") {
			p.item = p.inc = id(0);
			const old = this.store.current(p.item);
			p.expect = old?.rev ?? 0;
			p.op = id(p.expect + 1);
			const {answer} = this.store.put(p, 1, false);
			return Response.json({answer: answer.t, writes: this.writes});
		}
		if (action === "sweep") {
			this.now = base + day * DAY;
			this.store.afterSave(false);
			return Response.json({reads: this.reads, writes: this.writes, more: !!sql.exec("SELECT 1 FROM settings WHERE key='enginePruneFrom'").toArray().length});
		}
		if (action === "sweepSeed") {
			const depth = Number(u.searchParams.get("depth"));
			sql.exec("CREATE TABLE settings(key TEXT PRIMARY KEY, value INTEGER NOT NULL)");
			this.store.init();
			// Use the real keys and indices. Tiny ciphertext isolates the metadata sweep.
			this.ctx.storage.transactionSync(() => {
				sql.exec(`WITH RECURSIVE notes(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM notes WHERE i<?)
					INSERT INTO engine_heads SELECT printf('%032x',i),?,?+i,?,printf('%032x',i),printf('%032x',?+i),
						printf('%064x',i),0,1,x'01','[]',1 FROM notes`, n, depth+1, depth*n, base, depth*n);
				for (let rev=1; rev<=depth; rev++) {
					const at = base-(depth-rev+1)*WINDOW;
					sql.exec(`INSERT INTO engine_versions SELECT item,?,seq-?,?,inc,printf('%032x',seq-?),path,deleted,
						epoch,head,chunks,size,0,'history',? FROM engine_heads`,
						rev,(depth-rev+1)*n,at,(depth-rev+1)*n,at+WINDOW);
				}
			});
			return Response.json(sql.exec("SELECT count(*) AS versions FROM engine_versions").one());
		}
		if (action === "seed") {
			this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value INTEGER NOT NULL)");
			this.store.init();
			this.ctx.storage.transactionSync(() => {
				const from = Number(u.searchParams.get("from") ?? 0), to = Number(u.searchParams.get("to") ?? n);
				for (let k = from; k < to; k++) {
					const result = this.store.put({ ...p, item: id(k), op: id(k + 1), path: id(k, 64), head:noteBody(profile,k,1) }, 1, false);
					if (result.answer.t !== "ok") throw Error("seed refused");
				}
			});
		} else if (action === "day" || action === "different") {
			const different = action === "different", count = different ? 500 : 4800;
			let inside: number[] | undefined, rollover: number[] | undefined;
			this.ctx.storage.transactionSync(() => {
				for (let k = 0; k < count; k++) {
					this.now = base + day * DAY + k * 3000;
					const item = different ? k : 0, total = day * 4800 + k;
					p.item = id(item);
					p.path = id(item, 64);
					p.expect = item === 0 ? total + 1 : 1;
					p.op = id(n + total + 1);
					if (profile && (different || !k || String(total+2).length !== String(total+1).length)) p.head = noteBody(profile,item,p.expect+1);
					new DataView(p.head.buffer).setUint32(0, total);
					const capture = day === 364 && (k === 0 || k === 1), start = capture ? this.stats() : [];
					const result = this.store.put(p, 1, false);
					if (result.answer.t !== "ok") throw new Error("unexpected refusal " + JSON.stringify(result.answer));
					if (capture) {
						const cost = this.stats().map((v, i) => v - start[i]!);
						if (k === 0) rollover = cost; else inside = cost;
					}
					this.store.afterSave(false);
				}
			});
			return Response.json({ stats: this.stats(), inside, rollover, bytes: sql.databaseSize });
		} else if (action === "extra") {
			this.now = base + 366 * DAY;
			p.item = id(n + 10);
			p.path = id(n + 10, 64);
			const costs: Record<string, number[]> = {};
			const measure = (name: string, fn: () => void) => {
				this.reset();
				fn();
				costs[name] = this.stats();
			};
			const save = (name: string) => measure(name, () => {
				p.op = id(n + 365 * 4800 + 600 + p.expect);
				if (this.store.put(p, 1, false).answer.t !== "ok") throw Error("probe refused");
				p.expect++;
			});
			save("create");
			save("ordinary");
			p.path = id(n + 11, 64);
			save("rename");
			const snap = { id: id(n + 12), epoch: 1, refs: [{ item: p.item, rev: p.expect }], names: new Uint8Array([1]), chunks: [] };
			measure("snapshot", () => { if (this.store.snapshotPut(snap, 1) !== "ok") throw Error("probe snapshot refused") });
			save("displacePinned");
			p.keep = [{ head: new Uint8Array([2]), chunks: [] }];
			save("oneKept");
			p.keep = [];
			p.release = [{ rev: p.expect, n: 1 }];
			save("resolveOne");
			p.release = [];
			const chunk = id(n + 13, 64);
			measure("chunkUpload", () => { this.store.chunkPut(chunk, head) });
			p.chunks = [chunk];
			save("publishAttachment");
			return Response.json(costs);
		} else if (action === "end") {
			const wakeStore = new ItemStore(this.ctx.storage, () => this.now, (r, w) => {
				this.reads += r;
				this.writes += w;
			});

			// Same schema initialization an admitted object performs upon wake.
			wakeStore.init();
			const wake = this.stats();
			const last = wakeStore.cursor();
			const reconnect = (after: number) => {
				let pages = 0, heads = 0, more: number | undefined = after;
				this.reset();
				while (more !== undefined) {
					const seq = more;
					more = undefined;
					pages++;
					dispatchItemFrame(wakeStore, encodeItemClient({ t: "since", seq }), {
						epoch: () => 1, recovery: false, others: () => { }, send: f => {
							if (f.t === "more") more = f.seq;
							if (f.t === "item") heads++;
						}
					});
				}
				return { reads: this.reads, pages, heads };
			};
			const idle = reconnect(last), near = reconnect(last - 1), fresh = reconnect(0);
			this.reset();
			const close = this.stats();
			return Response.json({
				wake, idle, near, fresh, close, bytes: sql.databaseSize,
				history: sql.exec("SELECT count(*) AS n FROM engine_versions").one().n,
				plans: ["SELECT * FROM engine_heads WHERE item=?", "SELECT * FROM engine_heads WHERE path=? AND deleted=0",
					"SELECT * FROM engine_heads WHERE seq>? ORDER BY seq", "SELECT * FROM engine_versions WHERE item=? AND rev=1 AND n=0"].map(q => sql.exec("EXPLAIN QUERY PLAN " + q, 0).one().detail)
			});
		}
		return Response.json(this.stats());
	}
}
export default { fetch(req: Request, env: { BENCH: DurableObjectNamespace<Bench> }) { return env.BENCH.get(env.BENCH.idFromName("year")).fetch(req); } };
