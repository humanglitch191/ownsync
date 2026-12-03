// The Worker as deployed, plus things for tests only: routes for a Vault's dashboard stats and Clean up, which in
// production only the owner's dashboard reaches (over RPC), and headers standing in for a redeploy:
// `x-test-deployed-ago` (ms since this version was deployed) and `x-test-setup-key` (a new SETUP_KEY). `wrangler dev` runs this file in place of src/index.ts.

import worker, { Vault as ProductionVault } from "../src/index";
export { Owner, Pairing } from "../src/index";

export class Vault extends ProductionVault {
	override rowsWrittenToday() {
		return this.ctx.storage.sql.exec<{value:number}>("SELECT value FROM settings WHERE key='testRowsWrittenToday'").toArray()[0]?.value
			?? super.rowsWrittenToday();
	}
	failGenesisWrite() {
		this.ctx.storage.sql.exec("CREATE TRIGGER refuse_format BEFORE INSERT ON settings WHEN NEW.key='attachmentTable' BEGIN SELECT RAISE(ABORT,'daily row write limit exceeded'); END");
	}
	// For tests that seed a vault's database directly: discard the running object so the next request
	// constructs it fresh and re-reads its stored head and migrated flag. As with the move harness's kill,
	// the abort cuts this very request short (the outer test sees a 500) and the next one starts over.
	override async fetch(req: Request): Promise<Response> {
		if (req.method === "POST" && new URL(req.url).pathname === "/test-evict") {
			this.ctx.abort("a test evicted this vault to re-read its stored state");
			return new Response(null);
		}
		return super.fetch(req);
	}
	// For the abandoned-parts reclaim test: the table session ids the object currently holds, which a
	// test cannot read off a WebSocket's attachment.
	tableSessions(): (string | undefined)[] {
		return this.ctx.getWebSockets().filter(ws => ws.readyState === WebSocket.OPEN)
			.map(ws => (ws.deserializeAttachment() as { table?: string }).table);
	}
}

export default {
	async fetch(req: Request, env: { VAULT: DurableObjectNamespace<Vault> }): Promise<Response> {
		const failGenesis = new URL(req.url).pathname.match(/^\/test-fail-genesis\/([0-9a-f]{32})$/);
		if (req.method === "POST" && failGenesis) {
			await env.VAULT.get(env.VAULT.idFromName(failGenesis[1]!)).failGenesisWrite();
			return new Response(null, { status: 204 });
		}
		const evict = new URL(req.url).pathname.match(/^\/test-evict\/([0-9a-f]{32})$/);
		if (req.method === "POST" && evict) {
			try { await env.VAULT.get(env.VAULT.idFromName(evict[1]!)).fetch(new Request("http://vault/test-evict", { method: "POST" })); }
			catch { /* the eviction cuts the inner request short */ }
			return new Response(null, { status: 204 });
		}
		const sessions = new URL(req.url).pathname.match(/^\/test-sessions\/([0-9a-f]{32})$/);
		if (sessions) return Response.json(await env.VAULT.get(env.VAULT.idFromName(sessions[1]!)).tableSessions());
		const stats = new URL(req.url).pathname.match(/^\/test-stats\/([0-9a-f]{32})$/);
		if (stats) return Response.json(await env.VAULT.get(env.VAULT.idFromName(stats[1]!)).stats());
		// Clean up as the dashboard asks for it, with the Worker's clock and the per-request limit set by the test.
		const cleanup = new URL(req.url).pathname.match(/^\/test-cleanup\/([0-9a-f]{32})(\/sizes)?$/);
		if (cleanup) {
			const vault = env.VAULT.get(env.VAULT.idFromName(cleanup[1]!));
			if (cleanup[2]) return Response.json(await vault.cleanupSizes());
			const b = (await req.json()) as { ranges: unknown; zone: unknown; months: unknown; now?: number; limit?: number };
			return Response.json(await vault.cleanUp(b.ranges, b.zone, b.months, b.now, b.limit));
		}
		const ago = Number(req.headers.get("x-test-deployed-ago") ?? 0);
		const deployed = ago ? { CF_VERSION_METADATA: { id: "", tag: "", timestamp: new Date(Date.now() - ago).toISOString() } } : {};
		const key = req.headers.get("x-test-setup-key");
		return worker.fetch(req, { ...env, ...deployed, ...(key ? { SETUP_KEY: key } : {}) } as never);
	},
};
