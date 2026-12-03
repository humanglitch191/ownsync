import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const serverRequire = createRequire(new URL("../../../server/package.json", import.meta.url));
const serverDir = fileURLToPath(new URL("../../../server/", import.meta.url));
type Build = (options: unknown) => Promise<{ outputFiles: { text: string }[] }>;
type MiniflareLike = {
	ready: Promise<URL>;
	setOptions(options: unknown): Promise<void>;
	dispatchFetch(url: string, init?: { method?: string; body?: string }): Promise<{ json(): Promise<unknown> }>;
	dispose(): Promise<void>;
};
const { build } = serverRequire("esbuild") as { build: Build };
const { Miniflare, convertV4MiniflareOptions } = serverRequire("miniflare") as {
	Miniflare: new (options: unknown) => MiniflareLike;
	convertV4MiniflareOptions: (options: unknown) => unknown;
};

export async function moveWireHarness(vaultIds: readonly string[]) {
	const tmp = mkdtempSync(join(tmpdir(), "ownsync-move-wire-"));
	const workerSource = fileURLToPath(new URL("src/index.ts", new URL("../../../server/", import.meta.url)));
	const script = (await build({
		stdin: {
			contents: `
import worker, {Vault as Base, Owner as BaseOwner} from ${JSON.stringify(workerSource)};
export class Owner extends BaseOwner { create(){return true} latest(){return null} }
let now=Number("MOVE_TEST_DATE");
Date.now=()=>now;
export class Vault extends Base {
    async fetch(req){
        const path=new URL(req.url).pathname;
        if(path.endsWith("/test")) {
            const q=await req.json();
            if(q.restore) {
                this.ctx.storage.transactionSync(()=>this.ctx.storage.sql.exec(q.restore));
                await this.env.OWNER.get(this.env.OWNER.idFromName("owner")).vaultCreated(path.split("/")[2]);
                return Response.json(true);
            }
            return Response.json({ok:true});
        }
        return super.fetch(req);
    }
}
export default {fetch(req,env){const path=new URL(req.url).pathname; if(!path.endsWith("/test")) return worker.fetch(req,env); const id=path.split("/")[2];return env.VAULT.get(env.VAULT.idFromName(id)).fetch(req)}}`,
			resolveDir: serverDir, loader: "ts",
		},
		nodePaths: [join(serverDir, "node_modules")], bundle: true, format: "esm", external: ["cloudflare:workers"], write: false,
	})).outputFiles[0]!.text;
	let incarnation = 0;
	const date = Date.UTC(2026, 1, 1);
	const opts = () => convertV4MiniflareOptions({
		modules: true, compatibilityDate: "2026-03-02", host: "127.0.0.1", port: 0,
		isolatedResourcePersistencePath: join(tmp, "sqlite"),
		script: script.replace('"MOVE_TEST_DATE"', String(date)) + "\n// process " + (++incarnation),
		bindings: { SETUP_KEY: "move-test-setup-key", CF_VERSION_METADATA: { timestamp: new Date(date).toISOString() } },
		durableObjects: { VAULT: { className: "Vault", useSQLite: true }, OWNER: { className: "Owner", useSQLite: true } },
	});
	const mf = new Miniflare(opts());
	const restore = readFileSync(fileURLToPath(new URL("test/fixtures/move-0.2.6/schema.sql", new URL("../../../server/", import.meta.url))), "utf8") +
		readFileSync(fileURLToPath(new URL("test/fixtures/move-0.2.6/empty.sql", new URL("../../../server/", import.meta.url))), "utf8") +
		"INSERT INTO settings VALUES('attachmentTable',1);\n";
	for (const id of vaultIds) {
		const reply = await (await mf.dispatchFetch("http://workerd.invalid/vault/" + id + "/test", { method: "POST", body: JSON.stringify({ restore }) })).json();
		if (reply !== true) throw Error("Fixture restore failed for vault " + id + ".");
	}
	await mf.setOptions(opts());
	return {
		origin: async () => (await mf.ready).origin,
		close: async () => { await mf.dispose(); rmSync(tmp, { recursive: true, force: true }); },
	};
}
