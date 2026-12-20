import assert from "node:assert/strict";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { authenticator } from "./passkey.ts";

const hooks = registerHooks({
	resolve(specifier, context, next) {
		if (specifier === "cloudflare:workers") {
			return next("data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }", context);
		}
		if (context.parentURL?.includes("/server/src/") && specifier.startsWith("./") && !specifier.endsWith(".ts")) {
			return next(specifier + ".ts", context);
		}
		return next(specifier, context);
	},
	load(url, context, next) {
		const result = next(url, context);
		if (url.includes("/server/src/") && url.endsWith(".ts")) {
			return { ...result, format: "module", source: transformSync(result.source!.toString(), { loader: "ts" }).code };
		}
		return result;
	},
});
const [{ default: worker, Owner, Vault }, { Dashboard, VERSION }] = await Promise.all([
	import("../src/index.ts"),
	import("../src/dashboard.ts"),
]).finally(() => hooks.deregister());
const ORIGIN = "https://worker.example";
const ID = "a".repeat(32);
const DEVICE = Buffer.alloc(32, 42);
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();

function storage(t: TestContext) {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	const sql = {
		exec(query: string, ...params: (string | number | Uint8Array | ArrayBuffer | null)[]) {
			let rows: ReturnType<ReturnType<DatabaseSync["prepare"]>["all"]> = [];
			if (!params.length && /^\s*(CREATE|ALTER|DROP)\b/i.test(query)) db.exec(query);
			else {
				const statement = db.prepare(query);
				const values = params.map((value) => value instanceof ArrayBuffer ? new Uint8Array(value) : value);
				if (statement.columns().length) rows = statement.all(...values);
				else statement.run(...values);
			}
			return { toArray: () => rows, one: () => rows[0] };
		},
	};
	return { sql, transactionSync: (fn: () => unknown) => fn() };
}

function fixture(t: TestContext) {
	Object.defineProperty(globalThis, "self", { configurable: true, value: globalThis });
	t.after(() => Reflect.deleteProperty(globalThis, "self"));
	Object.defineProperty(crypto.subtle, "timingSafeEqual", {
		configurable: true,
		value: (a: Uint8Array, b: Uint8Array) => timingSafeEqual(Buffer.from(new Uint8Array(a)), Buffer.from(new Uint8Array(b))),
	});
	t.after(() => Reflect.deleteProperty(crypto.subtle, "timingSafeEqual"));
	const github = t.mock.method(globalThis, "fetch", async () => Response.json({ tag_name: "1.2.3", draft: false, prerelease: false }));
	const ownerStorage = storage(t);
	const owner = new Owner({ storage: ownerStorage } as never, {} as never);
	// Node SQLite can bind an empty byte view as NULL. Seed the site as an in-progress enrolment.
	ownerStorage.sql.exec("INSERT INTO site VALUES (0, ?, zeroblob(16), zeroblob(32), x'')", ORIGIN);
	let rpcCalls = 0;
	let legacyOwner = false;
	const vaultStorage = storage(t);
	const env = {
		OWNER: { idFromName: (id: string) => id, get: () => ({
			fetch: owner.fetch.bind(owner),
			latest: (withStatus: true) => {
				rpcCalls++;
				return legacyOwner ? "1.1.1" : owner.latest(withStatus);
			},
		}) },
		VAULT: { idFromName: (id: string) => id, get: () => vault },
	};
	const context = { storage: vaultStorage, getWebSockets: () => [] } as never;
	new Vault(context, env as never)["schema"]();
	vaultStorage.sql.exec("INSERT INTO auth (id, token_hash) VALUES (0, ?)", hash(DEVICE));
	const vault = new Vault(context, env as never);
	const dispatch = (req: Request) => worker.fetch(req, env as never);
	const request = async (path: string, init: RequestInit = {}, host = ORIGIN) => {
		const r = await dispatch(new Request(host + path, init));
		return { status: r.status, body: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
	};
	const post = (path: string, body: unknown, headers: HeadersInit, host?: string) =>
		request(path, { method: "POST", headers, body: JSON.stringify(body) }, host);
	const signIn = async (keyByte: number) => {
		const bytes = Uint8Array.of(keyByte);
		const { token } = await owner.setup(bytes, bytes, bytes, Uint8Array.of(99), Date.now(), ORIGIN);
		assert.ok(token);
		const key = await authenticator(ORIGIN);
		const options = await post("/api/enrol/options", { token }, { origin: ORIGIN });
		assert.equal(options.status, 200);
		const enrolled = await post("/api/enrol/verify", { token, response: key.create(options.body) }, { origin: ORIGIN });
		assert.equal(enrolled.status, 200);
		assert.ok(enrolled.cookie);
		const headers = { origin: ORIGIN, cookie: enrolled.cookie };
		return {
			cookie: enrolled.cookie,
			post: (path: string, body: unknown) => post(path, body, headers),
			overview: async () => (await request("/api/overview", { headers })).body,
			create: async () => {
				const r = await post("/api/update-link", { action: "create" }, headers);
				assert.equal(r.status, 200);
				assert.deepEqual(Object.keys(r.body), ["link"]);
				assert.match(r.body.link, /^https:\/\/worker\.example#[0-9a-f]{64}$/);
				return r.body.link.split("#")[1] as string;
			},
		};
	};
	return {
		ownerStorage, github, request, post, signIn, dispatch,
		report: (token: string, body: unknown, host?: string) => post("/api/update-run", body, { authorization: `Bearer ${token}` }, host),
		names: (token = DEVICE) => request(`/vault/${ID}/names`, { method: "POST", body: Buffer.concat([token, Buffer.from("{}")]) }),
		rpcCalls: () => rpcCalls,
		useLegacyOwner: () => { legacyOwner = true; },
	};
}

test("passkey owner links, rotates, and revokes; callers only get update fields allowed by their role", async (t) => {
	const f = fixture(t);
	const owner = await f.signIn(1);
	const initial = await owner.overview();
	assert.equal(initial.updateLinked, false);
	assert.equal(initial.updateChannel, "stable");
	assert.equal(initial.worker, VERSION);
	assert.equal(initial.version, VERSION);
	assert.equal(initial.latest, "1.2.3");
	assert.equal(initial.update, "1.2.3");
	assert.ok(!("updateStatus" in initial));
	assert.equal((await f.post("/api/update-link", { action: "create" }, { origin: ORIGIN })).status, 401);
	assert.equal((await f.post("/api/update-link", { action: "create" }, { origin: "https://other.example", cookie: owner.cookie })).status, 403);
	assert.equal((await f.post("/api/update-channel", { channel: "immediate" }, { origin: ORIGIN })).status, 401);
	assert.equal((await f.post("/api/update-link", { action: "create" }, { origin: ORIGIN, cookie: owner.cookie }, "https://other.example")).status, 403);
	assert.equal((await owner.post("/api/update-channel", { channel: "other" })).status, 400);

	const token = await owner.create();
	const { hash: stored } = f.ownerStorage.sql.exec("SELECT hash FROM worker_updates").one()!;
	assert.deepEqual(Buffer.from(stored as Uint8Array), hash(Buffer.from(token, "hex")));
	assert.equal((await owner.overview()).updateLinked, true);
	assert.ok(!("updateStatus" in await owner.overview()));
	const bearer = { authorization: `Bearer ${token}` };
	assert.equal((await f.post("/api/update-channel", { channel: "immediate" }, { origin: ORIGIN, ...bearer })).status, 401);
	assert.equal((await f.request("/api/overview", { headers: bearer })).status, 401);
	assert.equal((await f.post("/api/update-run", { phase: "check" }, { cookie: owner.cookie, origin: ORIGIN })).status, 401);
	assert.equal((await f.post("/api/update-run", { phase: "check" }, { authorization: `Bearer  ${token}` })).status, 401);
	assert.deepEqual((await f.report("f".repeat(64), { phase: "check" })).body, { error: "unauthorized" });
	assert.equal((await f.report(token, { phase: "check" }, "http://worker.example")).status, 401);
	assert.equal((await f.report(token, { phase: "check" }, "https://other.example")).status, 401);
	const check = await f.report(token, { phase: "check" });
	assert.deepEqual(check.body, { channel: "stable", generation: 0 });

	assert.deepEqual((await owner.post("/api/update-channel", { channel: "immediate" })).body, { channel: "immediate" });
	const immediate = await f.report(token, { phase: "check" });
	assert.deepEqual(immediate.body, { channel: "immediate", generation: 1 });
	const before = Date.now();
	const report = { phase: "waiting", target: "1.2.3", eligibleAt: before + 3600_000, channel: "immediate" };
	const { channel, ...fields } = report;
	assert.deepEqual((await f.report(token, { ...fields, generation: immediate.body.generation })).body, { ok: true });
	const overview = await owner.overview();
	assert.ok(!("generation" in overview));
	const status = overview.updateStatus;
	assert.ok(status.reportedAt >= before && status.reportedAt <= Date.now());
	assert.deepEqual(status, { ...fields, channel, reportedAt: status.reportedAt });
	assert.deepEqual((await f.names(Buffer.alloc(32))).body, { error: "unauthorized" });
	const names = (await f.names()).body;
	assert.equal(names.worker, VERSION);
	assert.equal(names.latest, "1.2.3");
	assert.deepEqual(names.updateStatus, status);
	assert.ok(!("generation" in names));
	assert.equal(f.rpcCalls(), 1);
	assert.equal(f.github.mock.callCount(), 1);

	f.useLegacyOwner();
	const legacy = (await f.names()).body;
	assert.equal(legacy.latest, "1.1.1");
	assert.ok(!("updateStatus" in legacy));

	const rotated = await owner.create();
	assert.notEqual(rotated, token);
	assert.equal((await f.report(token, { phase: "deploying", target: "1.2.3" })).status, 401);
	assert.ok(!("updateStatus" in await owner.overview()));
	const rotatedCheck = await f.report(rotated, { phase: "check" });
	assert.deepEqual(rotatedCheck.body, { channel: "immediate", generation: 2 });
	const { generation } = rotatedCheck.body;
	assert.equal((await f.report(rotated, { phase: "manual", target: "1.2.3", generation })).status, 200);
	assert.equal((await f.report(rotated, { phase: "deploying", target: "1.2.3", generation })).status, 200);
	const deploying = await owner.overview();
	assert.equal(deploying.updateStatus.phase, "deploying");
	assert.equal(deploying.worker, VERSION);
	assert.deepEqual((await owner.post("/api/update-link", { action: "revoke" })).body, { ok: true });
	assert.equal((await f.report(rotated, { phase: "check" })).status, 401);
	const revoked = await owner.overview();
	assert.equal(revoked.updateLinked, false);
	assert.ok(!("updateStatus" in revoked));
});

test("reports enforce phase-specific fields and channel; a reset replaces the link and report", async (t) => {
	const f = fixture(t);
	const owner = await f.signIn(1);
	const token = await owner.create();
	const { generation } = (await f.report(token, { phase: "check" })).body;
	for (const invalid of [
		{ phase: "check", target: "1.2.3" }, { phase: "check" },
		{ phase: "installed", target: "1.2.3" }, { phase: "manual" }, { phase: "deploying", target: "https://site.example" },
		{ phase: "deploying", target: "1.2.3-rc.1" }, { phase: "current", target: "1.2.3\n" },
		{ phase: "current", target: `${"1".repeat(33)}.2.3` }, { phase: "failed", error: "private error" },
		{ phase: "waiting", target: "1.2.3" }, { phase: "waiting", target: "1.2.3", eligibleAt: -1 },
		{ phase: "waiting", target: "1.2.3", eligibleAt: 1.5 }, { phase: "waiting", target: "1.2.3", eligibleAt: 8.64e15 + 1 },
		{ phase: "failed", eligibleAt: 0 }, { phase: "failed", channel: "stable" },
	]) assert.equal((await f.report(token, { generation, ...invalid })).status, 400, JSON.stringify(invalid));
	for (const invalid of [
		null, [], 1, { phase: "check", channel: "stable" }, { phase: "failed" },
		...[null, -1, 0.5, "0", Number.MAX_SAFE_INTEGER + 1].map((value) => ({ phase: "failed", generation: value })),
	]) assert.equal((await f.report(token, invalid)).status, 400, JSON.stringify(invalid));
	assert.equal((await f.report(token, { phase: "x".repeat(1024) })).status, 413);
	assert.ok(!("updateStatus" in await owner.overview()));
	assert.equal((await f.report(token, { phase: "current", target: "0.3.0", generation })).status, 200);
	assert.equal((await owner.overview()).updateStatus.target, "0.3.0");

	await owner.post("/api/update-channel", { channel: "conservative" });
	const conservative = await f.report(token, { phase: "check" });
	assert.deepEqual(conservative.body, { channel: "conservative", generation: generation + 1 });
	assert.equal((await f.report(token, { phase: "failed", generation })).status, 409);
	assert.ok(!("updateStatus" in await owner.overview()));
	assert.equal((await f.report(token, { phase: "failed", generation: conservative.body.generation })).status, 200);
	assert.deepEqual(Object.keys((await owner.overview()).updateStatus).sort(), ["channel", "phase", "reportedAt"]);
	const replacement = await f.signIn(2);
	assert.equal((await f.report(token, { phase: "check" })).status, 401);
	assert.equal((await f.request("/api/overview", { headers: { cookie: owner.cookie } })).status, 401);
	const overview = await replacement.overview();
	assert.equal(overview.updateLinked, false);
	assert.equal(overview.updateChannel, "stable");
	assert.ok(!("updateStatus" in overview));
});

test("a delayed report is stale after stable switches to immediate and back to stable", async (t) => {
	const f = fixture(t);
	const owner = await f.signIn(1);
	const token = await owner.create();
	const previous = (await f.report(token, { phase: "check" })).body;
	await owner.post("/api/update-channel", { channel: "immediate" });
	await owner.post("/api/update-channel", { channel: "stable" });
	const current = (await f.report(token, { phase: "check" })).body;
	assert.deepEqual(current, { channel: previous.channel, generation: previous.generation + 2 });
	assert.equal(current.channel, "stable");
	assert.equal((await f.report(token, { phase: "current", generation: current.generation })).status, 200);
	const status = (await owner.overview()).updateStatus;
	assert.equal((await f.report(token, { phase: "failed", generation: previous.generation })).status, 409);
	assert.deepEqual((await owner.overview()).updateStatus, status);
});

test("the workflow post script reports a wait that both clients see and rejects a stale generation", async (t) => {
	const f = fixture(t);
	const owner = await f.signIn(1);
	const token = await owner.create();
	const workflow = readFileSync(new URL("../.github/workflows/update-ownsync.yml", import.meta.url), "utf8");
	const script = workflow.match(/^ +post\(\) \{\n[^]*?<<'JS'\n([^]*?)^ +JS$/m)?.[1];
	assert.ok(script, "expected a JavaScript heredoc in the workflow post function");

	async function post(generation: string, ...args: string[]) {
		let stdout = "";
		let stderr = "";
		let status: number | undefined;
		const process = {
			argv: ["node", "-", ...args],
			env: { UPDATE_ORIGIN: ORIGIN, UPDATE_TOKEN: token, CHECKED_GENERATION: generation },
			stdout: { write(chunk: string) { stdout += chunk; } },
			stderr: { write(chunk: string) { stderr += chunk; } },
			exitCode: 0,
		};
		async function fetch(input: string, init: RequestInit) {
			const request = new Request(input, init);
			assert.equal(request.url, ORIGIN + "/api/update-run");
			assert.equal(request.method, "POST");
			assert.equal(request.redirect, "manual");
			assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
			assert.equal(request.headers.get("accept"), "application/json");
			assert.equal(request.headers.get("user-agent"), "Ownsync updater");
			const response = await f.dispatch(request);
			status = response.status;
			return response;
		}
		await runInNewContext(`(async () => {\n${script}\n})()`, { process, fetch, AbortSignal, TextDecoderStream });
		return { stdout, stderr, status, exitCode: process.exitCode };
	}

	const checked = await post("", "check");
	assert.deepEqual(checked, { stdout: "stable 0", stderr: "", status: 200, exitCode: 0 });
	const [channel, generation] = checked.stdout.split(" ");
	const before = Date.now();
	const eligibleAt = before + 24 * 3600_000;
	assert.deepEqual(await post(generation!, "waiting", "1.2.3", String(eligibleAt)), { stdout: "", stderr: "", status: 200, exitCode: 0 });
	const status = (await owner.overview()).updateStatus;
	assert.ok(status.reportedAt >= before && status.reportedAt <= Date.now());
	assert.deepEqual(status, { channel, phase: "waiting", target: "1.2.3", eligibleAt, reportedAt: status.reportedAt });
	assert.deepEqual((await f.names()).body.updateStatus, status);

	assert.equal((await owner.post("/api/update-channel", { channel: "immediate" })).status, 200);
	assert.deepEqual(await post(generation!, "deploying", "1.2.3"), {
		stdout: "", stderr: "Ownsync dashboard report failed: HTTP 409 (update settings conflict).\n", status: 409, exitCode: 1,
	});
	assert.ok(!("updateStatus" in await owner.overview()));
	assert.ok(!("updateStatus" in (await f.names()).body));
});

test("a report awaiting its body cannot write across a channel change or link rotation", { timeout: 5000 }, async (t) => {
	const f = fixture(t);
	const owner = await f.signIn(1);
	const token = await owner.create();
	async function pausedReport(change: () => Promise<unknown>, expected: number) {
		const { generation } = (await f.report(token, { phase: "check" })).body;
		const reading = Promise.withResolvers<void>();
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		const body = new ReadableStream<Uint8Array>({
			start(value) { controller = value; },
			pull() { reading.resolve(); },
		}, { highWaterMark: 0 });
		const init = { method: "POST", headers: { authorization: `Bearer ${token}` }, body, duplex: "half" } as const;
		const report = f.dispatch(new Request(ORIGIN + "/api/update-run", init));
		await reading.promise;
		await change();
		controller.enqueue(Buffer.from(JSON.stringify({ phase: "failed", generation })));
		controller.close();
		assert.equal((await report).status, expected);
		assert.ok(!("updateStatus" in await owner.overview()));
	}
	await pausedReport(async () => {
		await owner.post("/api/update-channel", { channel: "immediate" });
		await owner.post("/api/update-channel", { channel: "stable" });
	}, 409);
	await pausedReport(owner.create, 401);
});

test("the published stable release is refreshed on demand at one hour and invalid refreshes are cached", async (t) => {
	const f = fixture(t);
	const dashboard = new Dashboard(f.ownerStorage.sql as never, () => { throw Error("unused"); }, async () => "", () => [], () => {});
	assert.deepEqual(await Promise.all([dashboard.latest(), dashboard.latest()]), ["1.2.3", "1.2.3"]);
	assert.equal(f.github.mock.callCount(), 1);
	f.ownerStorage.sql.exec("UPDATE latest SET checked = ?", Date.now() - 3600_000);
	f.github.mock.mockImplementationOnce(async () => Response.json({ tag_name: "2.0.0", draft: false, prerelease: true }));
	assert.equal(await dashboard.latest(), null);
	assert.equal(await dashboard.latest(), null);
	assert.equal(f.github.mock.callCount(), 2);
});
