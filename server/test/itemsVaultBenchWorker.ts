// Isolated clock and SQL counters around the production Vault, including its usage flushes.
import { DurableObject } from "cloudflare:workers";
import { Vault } from "../src/index";
const realNow = Date.now;
let clock: number | undefined;
Date.now = () => clock ?? realNow();
export class Bench extends Vault {
	reads = 0;
	writes = 0;
	private queries: ReturnType<typeof SqlStorage.exec>[] = [];
	step = 0;
	fault?: string;
	// The production Vault has no alarm handler any more (plan 010: its multipart alarm is gone, stale
	// stored alarms are simply dropped), but this harness still sets one to prove a reopen keeps it.
	async alarm(): Promise<void> {}
	constructor(ctx: DurableObjectState, env: ConstructorParameters<typeof Vault>[1]) {
		super(ctx, env);
		const sql = ctx.storage.sql, exec = sql.exec.bind(sql);
		sql.exec = ((...args: Parameters<typeof exec>) => {
			if (this.fault && args[0].startsWith("INSERT OR REPLACE INTO usage (")) {
				const fault = this.fault; this.fault = undefined;
				if (fault === "unknown") exec("SELECT * FROM missing_test_table");
				throw Error(fault);
			}
			const c = exec(...args);
			this.queries.push(c);
			return c;
		}) as typeof exec;
	}
	private countQueries() {
		for (const cursor of this.queries) {
			this.reads += cursor.rowsRead;
			this.writes += cursor.rowsWritten;
		}
		this.queries.length = 0;
	}
	override async fetch(req: Request) {
		if (req.method === "POST") {
			const {now, step, fault, legacyAlarm} = await req.json<{now?:number; step?:number; fault?:string; legacyAlarm?:boolean}>();
			if (legacyAlarm) await this.ctx.storage.setAlarm(realNow() + 86_400_000);
			if (legacyAlarm !== undefined) return Response.json({alarm:await this.ctx.storage.getAlarm()});
			this.fault = fault;
			this.countQueries();
			if (now !== undefined) { clock = now; this.step = step ?? 0; this.reads = this.writes = 0; }
			return Response.json({reads: this.reads, writes: this.writes});
		}
		return super.fetch(req);
	}
	override async webSocketMessage(ws: WebSocket, m: ArrayBuffer | string) {
		await super.webSocketMessage(ws, m);
		this.countQueries();
		if (clock !== undefined && typeof m !== "string") {
			const bytes = new Uint8Array(m);
			if (bytes[0] === 128) clock += this.step;
		}
	}
}
export class Owner extends DurableObject {
	create() { return true; } // This benchmark measures an already authorized local vault.
	vaultCreated() {}
}
export default {
	fetch(req: Request, env: {BENCH: DurableObjectNamespace<Bench>}) {
		return env.BENCH.get(env.BENCH.idFromName("cost")).fetch(req);
	}
};
