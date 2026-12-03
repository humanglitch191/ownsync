import { setUpDashboard } from "./passkey.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { encodeClient, decodeServer, type ClientFrame } from "../src/wire.ts";

export const vault = "01".repeat(16), url = "http://workerd.invalid/vault/" + vault, token = new Uint8Array(32);
export const id = (n: number, len = 32) => n.toString(16).padStart(len, "0");
export const note = (n: number) => ({ item: id(n), seq: n, inc: id(n), op: id(n), path: id(n, 64), deleted: false, sealed: "YQ==", cut: "Yg==", chunks: [] as string[] });
export async function harness(options: { legacySource?: string; fixture?: "empty" | "saved"; targets?: string[] } = {}) {
	const tmp = mkdtempSync(join(tmpdir(), "ownsync-move-"));
	const codec = (await build({ entryPoints: [resolve("src/itemsCodec.ts")], format: "esm", bundle: true, write: false })).outputFiles[0]!.contents;
	const { encodeItemClient, decodeItemServer } = await import("data:text/javascript;base64," + Buffer.from(codec).toString("base64"));
	const script = (await build({
		stdin: {
			contents: `
import worker, {Vault as Base, Owner as BaseOwner} from ${JSON.stringify(options.legacySource ?? resolve("src/index.ts"))};
export class Owner extends BaseOwner { create(){return true} latest(){return null} }
let now=Number("MOVE_TEST_DATE"), step=0;
Date.now=()=>now;
export class Vault extends Base {
    writes=0;
    constructor(ctx,env){ super(ctx,env); const sql=ctx.storage.sql, exec=sql.exec.bind(sql);
        sql.exec=(...args)=>{const r=exec(...args);this.writes+=r.rowsWritten;return r;}; }
    // The production Vault has no alarm handler any more (plan 010 removed its multipart alarm), but this
    // harness still sets one below to prove a move's publish clears a stale stored alarm.
    async alarm(): Promise<void> {}
    async webSocketMessage(ws,msg) { if(step && new Uint8Array(msg)[0]===3) now+=step; return super.webSocketMessage(ws,msg); }
    async fetch(req){
        const path=new URL(req.url).pathname;
        if(path.endsWith("/test")) {
            const q=await req.json();
            if(q.restore) {
                this.ctx.storage.transactionSync(()=>this.ctx.storage.sql.exec(q.restore));
                await this.env.OWNER.get(this.env.OWNER.idFromName("owner")).vaultCreated(path.split("/")[2]);
                return Response.json(true);
            }
            if(q.spend) this.count(0,q.spend,false);
            if(q.kill) this.ctx.abort("migration test interrupted this vault");
            if(q.now) now=q.now;
            if(q.step!==undefined) step=q.step;
            if(q.seed){this.ctx.storage.transactionSync(()=>{for(let i=q.seed[0];i<=q.seed[1];i++){this.ctx.storage.sql.exec("INSERT INTO entries VALUES(?,unhex(?),0,x\x27aa\x27)",i,i.toString(16).padStart(32,"0"));}}); }
            if(q.reset) this.writes=0;
            if(q.alarm) await this.ctx.storage.setAlarm(new Date().getTime()+86400000);
            if(q.readAlarm) return Response.json(await this.ctx.storage.getAlarm());
            if(q.sql) return Response.json(this.ctx.storage.sql.exec(q.sql,...(q.args??[])).toArray());
            return Response.json({writes:this.writes,reported:this.rowsWrittenToday()});
        }
        return super.fetch(req);
    }
}
export default {fetch(req,env){const path=new URL(req.url).pathname; if(!path.endsWith("/test")) return worker.fetch(req,env); const id=path.split("/")[2];return env.VAULT.get(env.VAULT.idFromName(id)).fetch(req)}}`, resolveDir: process.cwd(), loader: "ts"
		},
		nodePaths: [resolve("node_modules")], bundle: true, format: "esm", external: ["cloudflare:workers"], write: false
	})).outputFiles[0]!.text;
	let incarnation = 0;
	let date = Date.UTC(2026,1,1);
	const opts = () => convertV4MiniflareOptions({
		modules: true, compatibilityDate: "2026-03-02", host: "0.0.0.0",
		isolatedResourcePersistencePath: join(tmp, "sqlite"), script: script.replace('"MOVE_TEST_DATE"', String(date)) + "\n// process " + (++incarnation), bindings: { SETUP_KEY: "move-test-setup-key", CF_VERSION_METADATA: { timestamp: new Date(date).toISOString() } },
		durableObjects: { VAULT: { className: "Vault", useSQLite: true }, OWNER: { className: "Owner", useSQLite: true } }
	});
	const mf = new Miniflare(opts());
	const origin = "https://workerd.invalid";
	let cookie = "";
	const json = async (path: string, b: unknown, target = url) => (await mf.dispatchFetch(target + path, { method: "POST", body: JSON.stringify(b) })).json() as Promise<any>;
	const restart = () => mf.setOptions(opts());
	if (!options.legacySource) {
		const fixture = (name: string) => readFileSync(new URL("./fixtures/move-0.2.6/" + name + ".sql", import.meta.url),"utf8");
		const restore = fixture("schema") + fixture(options.fixture ?? "empty");
		for (const target of options.targets ?? [url]) assert.equal(await json("/test",{restore},target),true);
		await restart(); // First production wake sees the shipped schema and data.
	}
	return {
		login: async () => {
			const fetchRemote = globalThis.fetch;
			try {
				globalThis.fetch = ((url: string, init: RequestInit) => String(url).startsWith(origin + "/") ? mf.dispatchFetch(url, init) : fetchRemote(url, init)) as typeof fetch;
				cookie = (await setUpDashboard(origin, "move-test-setup-key")).cookie;
			} finally { globalThis.fetch = fetchRemote; }
		},
		admin: async (body: object) => (await mf.dispatchFetch(origin + "/api/vaults/" + vault + "/move", { method: "POST", headers: { origin, cookie, "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>,
		kill: async () => {
			const result = await mf.dispatchFetch(url + "/test", { method: "POST", body: JSON.stringify({ kill: true }) });
			assert.equal(result.status, 500);
		},
		restart,
		close: async () => { await mf.dispose(); rmSync(tmp, { recursive: true, force: true }); },
		post: (path: string, ...body: Uint8Array[]) => mf.dispatchFetch(url + "/" + path, { method: "POST", body: Buffer.concat([token, ...body]) }),
		call: async (r: object, target = url) => {
			const res = await mf.dispatchFetch(target + "/move", { method: "POST", body: Buffer.concat([token, Buffer.from(JSON.stringify(r))]) });
			if (res.headers.get("content-type") === "application/octet-stream") return res.ok ? Buffer.from(await res.arrayBuffer()).toString("base64") : null;
			return res.json() as Promise<any>;
		},
		meter: (body: {now?:number; [key:string]:unknown} = {}, target = url) => {
			if (body.now !== undefined) date = body.now;
			return json("/test", body, target);
		},
		upgrade: (query = "") => mf.dispatchFetch(url + query, { headers: { Upgrade: "websocket" } }),
		open: async (query = "", target = url) => {
			const res = await mf.dispatchFetch(target + query, { headers: { Upgrade: "websocket" } });
			assert.equal(res.status, 101); const ws = res.webSocket!; ws.accept();
			const next = (t: string) => new Promise<any>((resolve, reject) => {
				const close = (e: any) => { cleanup(); reject(Error(t + ": closed " + e.code + " " + e.reason)) };
				const msg = (e: any) => { const f = decodeServer(new Uint8Array(e.data)); if (f.t === t) { cleanup(); resolve(f) } };
				const cleanup = () => { ws.removeEventListener("close", close); ws.removeEventListener("message", msg) };
				ws.addEventListener("close", close); ws.addEventListener("message", msg);
			});
			const send = async (f: ClientFrame, t: string) => { const answer = next(t); ws.send(encodeClient(f)); return answer };
			ws.send(encodeClient({ t: "hello", token, owner: token }));
			await send({ t: "fetch", from: 0 }, "records");
			const item = (frame: object) => new Promise<any>((resolve, reject) => {
				ws.addEventListener("message", e => { try { resolve(decodeItemServer(new Uint8Array(e.data as ArrayBuffer))); } catch (err) { reject(err); } }, { once: true });
				ws.send(encodeItemClient(frame));
			});
			return { ws, send, next, item };
		}
	};
}
