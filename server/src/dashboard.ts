// The owner dashboard's API, run inside the Owner Durable Object (one per Worker) so passkeys, sessions and
// challenges live in one place. It shows only what the server knows without any key: nothing here opens a vault.
// docs/DESIGN.md section 6.

import {
	type AuthenticationResponseJSON,
	type RegistrationResponseJSON,
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { COMMIT, REPO } from "./repo.generated";
import { boundedBody } from "./wire";
import { b64url, hex, sha256, unhex } from "./ownsync";

// The integrator switches this on once automatic updates ship: the dashboard then says so.
export const AUTO_UPDATE = true;

/** What a Vault reports about itself (Vault.stats). */
export interface VaultStats {
	move?: { phase: string; generation: number; waiting: string[]; reclaimAt?: number };
	bytes: number;
	requestsToday: number;
	rowsWrittenToday: number;
	/** Up to 14 days, oldest first; `day` is days since the epoch (UTC). */
	history: { day: number; requests: number; rows: number }[];
	lastActivity: number | null;
	unidentifiedUpdateAt: number | null;
	/** What the vault is called in Obsidian, as a device reported it; empty if none has. */
	name: string;
	deleted: boolean;
	devices: { updateNeeded?: boolean; id: string; name: string; lastOnline: number; online: boolean; version: string; conflicts: number; mobile: boolean; notesOnly: boolean; left: boolean }[];
	settings: VaultSettings;
	migrationNeedsWrites?: number;
	migration?: "legacy" | "complete" | "failedToday";
	/** Complete vault snapshots, newest first: when the last part arrived, and their size. */
	snapshots: { at: number; size: number }[];
	/** History backup copies, all devices together. */
	historyCopies: { copies: number; bytes: number };
}

/**
 * Per vault, set on the dashboard (or carried over from a device's earlier setting); every device of the vault follows
 * them, and the Vault refuses uploads they turn off. Null: not chosen yet, each device follows its own earlier setting.
 */
export interface VaultSettings {
	snapshots: boolean | null;
	historyBackup: boolean | null;
}

/** What the dashboard asks a Vault over RPC. */
export interface VaultRpc {
	deleteOffline(): Promise<{ deleted: true } | { error: string }>;
	moveOwner(op: string, generation: number, id: string, vault: string): Promise<object>;
	stats(): Promise<VaultStats>;
	cleanupSizes(): Promise<{ at: number; old: number; deleted: number }[]>;
	cleanUp(ranges: unknown, zone: unknown, months: unknown): Promise<{ removed: number; more: boolean } | { error: string }>;
	setSettings(settings: unknown): Promise<{ ok: true } | { error: string }>;
	clearHistory(): Promise<{ ok: true } | { error: string }>;
	clearSnapshots(): Promise<{ ok: true } | { error: string }>;
}

/** The server's version, shown on the dashboard. */
export const VERSION = "0.3.0";

// Workers Free plan, from Cloudflare's pricing and limits pages (2026-11-13).
export const LIMITS = { storageBytes: 5e9, vaultBytes: 1e9, requestsPerDay: 100_000, rowsWrittenPerDay: 100_000 };

export const DASHBOARD_TABLES = `
	CREATE TABLE IF NOT EXISTS site (id INTEGER PRIMARY KEY CHECK (id = 0), origin TEXT NOT NULL, user_id BLOB NOT NULL, mac_key BLOB NOT NULL, setup_key BLOB NOT NULL);
	CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, public_key BLOB NOT NULL, counter INTEGER NOT NULL, created INTEGER NOT NULL);
	CREATE TABLE IF NOT EXISTS sessions (hash BLOB PRIMARY KEY, passkey TEXT NOT NULL, expires INTEGER NOT NULL);
	CREATE TABLE IF NOT EXISTS enrolments (hash BLOB PRIMARY KEY, setup_key BLOB NOT NULL, origin TEXT NOT NULL, expires INTEGER NOT NULL);
	CREATE TABLE IF NOT EXISTS used_challenges (nonce BLOB PRIMARY KEY, expires INTEGER NOT NULL);
	CREATE TABLE IF NOT EXISTS tries (at INTEGER NOT NULL, key BLOB NOT NULL, who BLOB NOT NULL);
	CREATE TABLE IF NOT EXISTS latest (id INTEGER PRIMARY KEY CHECK (id = 0), version TEXT NOT NULL, checked INTEGER NOT NULL);
	CREATE TABLE IF NOT EXISTS worker_updates (
		id INTEGER PRIMARY KEY CHECK (id = 0), hash BLOB, channel TEXT NOT NULL DEFAULT 'stable',
		generation INTEGER NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND 9007199254740991),
		phase TEXT, target TEXT, eligible_at INTEGER, reported_at INTEGER
	);
	CREATE TABLE IF NOT EXISTS device_labels (vault TEXT NOT NULL, device TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY (vault, device));
`;

// How often the dashboard asks GitHub for the newest release.
const LATEST_MS = 60 * 60 * 1000;
const SESSION_MS = 12 * 60 * 60 * 1000, CHALLENGE_MS = 5 * 60 * 1000, ENROL_MS = 10 * 60 * 1000, MAX_ENROLMENTS = 5;
// The setup key works this long after a deploy; then only a new SETUP_KEY (a new deploy) opens it again.
export const SETUP_WINDOW_MS = 10 * 60 * 1000;
// Wrong setup keys per connection per hour: this cap alone is the guess-rate brake.
const MAX_TRIES = 10, LOCK_MS = 60 * 60 * 1000;
const COOKIE = "__Host-vs";
const UNKNOWN_PASSKEY = "That passkey isn't one this dashboard knows.";
const LOST_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
// What a challenge was issued for: a signature made for one can't be used for another.
const PURPOSE = { enrol: 1, login: 2, confirm: 3, add: 4, deleteVault: 5 } as const;
type Purpose = keyof typeof PURPOSE;

const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
const json = (body: unknown, status = 200, headers: HeadersInit = {}) => Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
const fail = (status: number, error: string) => json({ error }, status);

type Site = { origin: string; user_id: ArrayBuffer; mac_key: ArrayBuffer; setup_key: ArrayBuffer };
type Passkey = { id: string; public_key: ArrayBuffer; counter: number; created: number };
export type SetupState = { state: "open" | "used" | "expired" | "no key"; until: number };

type UpdateChannel = "stable" | "immediate" | "conservative";
type UpdatePhase = "current" | "waiting" | "manual" | "deploying" | "failed";
type UpdateReport = { phase: UpdatePhase; target?: string; eligibleAt?: number };
type UpdateStatus = UpdateReport & { channel: UpdateChannel; reportedAt: number };
type UpdateRow = {
	hash: ArrayBuffer | null; channel: UpdateChannel; generation: number; phase: UpdatePhase | null;
	target: string | null; eligible_at: number | null; reported_at: number | null;
};
export type ReleaseInfo = { latest: string | null; updateStatus?: UpdateStatus };

const isChannel = (value: unknown): value is UpdateChannel =>
	value === "stable" || value === "immediate" || value === "conservative";
const isVersion = (value: unknown): value is string =>
	typeof value === "string" && value.length <= 32 && /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(value);
const onlyKeys = (body: Record<string, unknown>, keys: string[]) => Object.keys(body).every((key) => keys.includes(key));
function updateReport(body: Record<string, unknown>): UpdateReport | null {
	const { phase, target, eligibleAt } = body;
	if (phase !== "current" && phase !== "waiting" && phase !== "manual" && phase !== "deploying" && phase !== "failed") return null;
	if (!onlyKeys(body, ["phase", "target", "eligibleAt", "generation"])) return null;
	if (target === undefined ? phase !== "current" && phase !== "failed" : !isVersion(target)) return null;
	if (phase === "waiting") {
		if (typeof eligibleAt !== "number" || !Number.isSafeInteger(eligibleAt) || eligibleAt < 0 || eligibleAt > 8.64e15) return null;
	} else if (eligibleAt !== undefined) return null;
	return { phase, target: typeof target === "string" ? target : undefined, eligibleAt: typeof eligibleAt === "number" ? eligibleAt : undefined };
}

export class Dashboard {
	/** When this version was deployed (ms), set by the Owner object from CF_VERSION_METADATA.timestamp. */
	deployed: number | null = null;
	private latestRefresh?: Promise<string | null>;

	constructor(
		private readonly sql: SqlStorage,
		private readonly vault: (id: string) => VaultRpc,
		private readonly mint: () => Promise<string>,
		private readonly vaults: () => { id: string; created: number; label: string }[],
		private readonly vaultDeleted: (id: string) => void,
	) {
		sql.exec(DASHBOARD_TABLES);
	}

	/**
	 * Whether the setup key can add a passkey: only within SETUP_WINDOW_MS of the deploy, and only while no
	 * passkey was added with this setup key (a new SETUP_KEY is how an owner who lost every passkey gets back in).
	 */
	setupState(setupKey: Uint8Array | null, deployed: number): SetupState {
		const until = deployed + SETUP_WINDOW_MS;
		if (!setupKey) return { state: "no key", until };
		const site = this.site();
		if (site && same(new Uint8Array(site.setup_key), setupKey)) return { state: "used", until };
		return { state: Date.now() < until ? "open" : "expired", until };
	}

	/** The setup key, as a hash bound to this address: right, within the window, and not used, gives an enrol token. */
	async setup(given: Uint8Array, expected: Uint8Array, setupKey: Uint8Array, who: Uint8Array, deployed: number, origin: string): Promise<{ token?: string; error?: string }> {
		const now = Date.now();
		// Wrong tries count against the setup key they were made against: setting a new one starts afresh.
		this.sql.exec("DELETE FROM tries WHERE at < ? OR key != ?", now - LOCK_MS, setupKey);
		const mine = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tries WHERE who = ?", who).one().n;
		// The per-/64 cap alone is the brake: it bounds any single network's guess rate, a distributed attacker's
		// aggregate rate is bounded by their footprint, and the proof is a constant-time equality against a 12+
		// character passphrase — a global cap only ever rejected the legitimate owner.
		if (mine >= MAX_TRIES) return { error: "locked" };
		if (!same(given, expected)) {
			this.sql.exec("INSERT INTO tries (at, key, who) VALUES (?, ?, ?)", now, setupKey, who);
			return { error: "wrong key" };
		}
		// Only after the key checked out: nobody without it learns how setup stands.
		const { state } = this.setupState(setupKey, deployed);
		if (state !== "open") return { error: state };
		this.sql.exec("DELETE FROM enrolments WHERE expires < ?", now);
		if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM enrolments").one().n >= MAX_ENROLMENTS) return { error: "locked" };
		const token = crypto.getRandomValues(new Uint8Array(32));
		this.sql.exec("INSERT INTO enrolments (hash, setup_key, origin, expires) VALUES (?, ?, ?, ?)", await sha256(token), setupKey, origin, Math.min(now + ENROL_MS, deployed + SETUP_WINDOW_MS));
		return { token: b64url(token) };
	}

	// The shared shape of the vault-scoped routes: the vault must exist, and an RPC error becomes an HTTP one.
	// The refusal status stays per-route (move 409, the rest 400) because the dashboard's tests pin it.
	private vaultRoute(m: RegExpMatchArray, fn: (vault: VaultRpc) => Promise<unknown>, refusal = 409): Promise<Response> {
		const id = m[1]!;
		if (!this.vaults().some((v) => v.id === id)) return Promise.resolve(fail(404, "no such vault"));
		return fn(this.vault(id)).then((r) => "error" in (r as { error?: string }) ? fail(refusal, (r as { error: string }).error) : json(r));
	}

	async handle(req: Request): Promise<Response> {
		const url = new URL(req.url), path = url.pathname;
		if (path === "/api/update-run" && req.method === "POST") return this.updateRun(req, url);
		const site = this.site();
		if (req.method === "GET" && path === "/api/overview") {
			const session = await this.session(req);
			return session ? json(await this.overview(session, site!)) : fail(401, "signed out");
		}
		if (req.method !== "POST") return fail(405, "method not allowed");
		const bytes = await boundedBody(req, 64 * 1024);
		if (bytes.length > 64 * 1024) return fail(413, "too large");
		let body: Record<string, unknown>;
		try { body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>; } catch { body = {}; }
		const origin = req.headers.get("origin");

		// Adding the first passkey, with a token the setup key gave. A new setup key replaces every passkey: whoever
		// set it controls the Cloudflare account, and the old passkeys may be lost or in other hands.
		if (path === "/api/enrol/options" || path === "/api/enrol/verify") {
			const enrolment = await this.enrolment(String(body.token ?? ""));
			if (!enrolment) return fail(403, "This step expired. Reload the page and enter the setup key again.");
			if (origin !== enrolment.origin) return fail(403, "wrong origin");
			const s = this.siteFor(enrolment.origin);
			if (path === "/api/enrol/options") return json(await this.registrationOptions(s, "enrol"));
			const response = body.response as RegistrationResponseJSON;
			if (!(await this.checkRegistration(s, "enrol", response))) return fail(400, "The passkey couldn't be checked. Try again.");
			// From here on, no await until it's all written: one setup key adds one passkey, first come first served,
			// even if two people with the key got this far at once.
			const now = this.site();
			const taken = !this.sql.exec("SELECT 1 FROM enrolments WHERE hash = ?", enrolment.hash).toArray().length || (now && same(new Uint8Array(now.setup_key), enrolment.setupKey));
			if (taken) return fail(409, "Someone already added a passkey with this setup key. If it wasn't you, set a new SETUP_KEY in Cloudflare and start again.");
			for (const table of ["sessions", "passkeys", "enrolments", "used_challenges", "worker_updates"]) this.sql.exec(`DELETE FROM ${table}`);
			const passkey = this.register(response)!;
			// A fresh signing key too, so nothing issued before the new setup key still checks out.
			this.sql.exec("INSERT OR REPLACE INTO site (id, origin, user_id, mac_key, setup_key) VALUES (0, ?, ?, ?, ?)", s.origin, s.user_id, crypto.getRandomValues(new Uint8Array(32)), enrolment.setupKey);
			return this.signIn(passkey);
		}
		// Everything else happens on the site the first passkey was made for, from its own pages. Before there is one,
		// signing in looks the same and just fails: nobody learns whether this Worker is set up.
		if (origin !== (site?.origin ?? url.origin)) return fail(403, "wrong origin");
		if (!site?.setup_key.byteLength) {
			if (path === "/api/login/options") return json(await generateAuthenticationOptions({ rpID: url.hostname, challenge: crypto.getRandomValues(new Uint8Array(57)), userVerification: "required" }));
			return fail(401, path === "/api/login/verify" ? UNKNOWN_PASSKEY : "signed out");
		}

		if (path === "/api/login/options") return json(await this.authenticationOptions(site, "login"));
		if (path === "/api/login/verify") {
			const passkey = await this.authenticate(site, "login", body.response as AuthenticationResponseJSON);
			return passkey ? this.signIn(passkey) : fail(401, UNKNOWN_PASSKEY);
		}
		if (path === "/api/logout") {
			const hash = await this.cookieHash(req);
			if (hash) this.sql.exec("DELETE FROM sessions WHERE hash = ?", hash);
			return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0` });
		}

		const hash = await this.cookieHash(req);
		if (!this.currentSession(hash)) return fail(401, "signed out");
		if (path === "/api/update-link" || path === "/api/update-channel") {
			if (url.origin !== site.origin) return fail(403, "wrong origin");
			if (path === "/api/update-channel") {
				if (!body || !isChannel(body.channel) || !onlyKeys(body, ["channel"])) return fail(400, "invalid channel");
				this.sql.exec(`INSERT INTO worker_updates (id, channel) VALUES (0, ?)
					ON CONFLICT(id) DO UPDATE SET channel = excluded.channel, generation = generation + 1,
					phase = NULL, target = NULL, eligible_at = NULL, reported_at = NULL
					WHERE channel != excluded.channel`, body.channel);
				return json({ channel: body.channel });
			}
			if (!body || !onlyKeys(body, ["action"])) return fail(400, "invalid action");
			if (body.action === "revoke") {
				this.setUpdateLink(null);
				return json({ ok: true });
			}
			if (body.action !== "create") return fail(400, "invalid action");
			if (url.protocol !== "https:") return fail(403, "HTTPS required");
			const generation = this.updateRow()?.generation;
			const token = crypto.getRandomValues(new Uint8Array(32));
			const linkHash = await sha256(token);
			if (!this.currentSession(hash)) return fail(401, "signed out");
			if (this.updateRow()?.generation !== generation) return fail(409, "update settings changed");
			this.setUpdateLink(linkHash);
			return json({ link: `${site.origin}#${hex(token)}` });
		}
		const deletion = path.match(/^\/api\/vaults\/([0-9a-f]{32})\/delete(\/options)?$/);
		if (deletion) {
			const id = deletion[1]!;
			const registered = () => this.vaults().some((v) => v.id === id);
			if (!registered()) return fail(404, "no such vault");
			if (deletion[2]) return json(await this.authenticationOptions(site, "deleteVault", id));
			if (!(await this.authenticate(site, "deleteVault", body?.response as AuthenticationResponseJSON, id))) {
				return fail(401, "The passkey check failed.");
			}
			// Verification yields to other Owner requests, including logout and setup-key reset.
			if (!this.currentSession(hash)) return fail(401, "signed out");
			if (!registered()) return json({ deleted: true }); // another authorized deletion finished
			try {
				const result = await this.vault(id).deleteOffline();
				if ("error" in result) return fail(409, result.error);
				this.vaultDeleted(id);
				return json(result);
			} catch {
				return fail(503, "Couldn't confirm deletion. Try again.");
			}
		}
		const label = path.match(/^\/api\/vaults\/([0-9a-f]{32})\/label$/);
		if (label) return this.vaultRoute(label, async () => {
			this.sql.exec("UPDATE vaults SET label = ? WHERE id = ?", String(body.label ?? "").trim().slice(0, 40), label[1]!);
			return { ok: true };
		});
		// A name the owner gives a device here (the random ID stays its name otherwise). Typed on this page, so
		// stored readable, like a vault's label: devices never send their names to the server.
		const device = path.match(/^\/api\/vaults\/([0-9a-f]{32})\/devices\/([0-9A-F]{8})\/label$/);
		if (device) return this.vaultRoute(device, async () => {
			const name = String(body.label ?? "").trim().slice(0, 40);
			if (name) this.sql.exec("INSERT OR REPLACE INTO device_labels (vault, device, label) VALUES (?, ?, ?)", device[1]!, device[2]!, name);
			else this.sql.exec("DELETE FROM device_labels WHERE vault = ? AND device = ?", device[1]!, device[2]!);
			return { ok: true };
		});
		const move = path.match(/^\/api\/vaults\/([0-9a-f]{32})\/move$/);
		if (move) return this.vaultRoute(move, (v) => v.moveOwner(String(body.op), Number(body.generation), String(body.id ?? ""), move[1]!));
		// Clean up (DESIGN.md section 10): what can be removed, and removing it. The Vault checks the ranges on its own clock.
		const cleanup = path.match(/^\/api\/vaults\/([0-9a-f]{32})\/cleanup(\/sizes)?$/);
		if (cleanup) return this.vaultRoute(cleanup, (v) => cleanup[2] ? v.cleanupSizes() : v.cleanUp(body.ranges, body.zone, body.months), 400);
		// Daily vault snapshots and history backup, for every device of the vault. Turning one off deletes nothing.
		const settings = path.match(/^\/api\/vaults\/([0-9a-f]{32})\/settings$/);
		if (settings) return this.vaultRoute(settings, (v) => v.setSettings(body), 400);
		// Delete history backups, or all vault snapshots: everything of that kind on the Worker. Devices keep their notes.
		const clear = path.match(/^\/api\/vaults\/([0-9a-f]{32})\/(history|snapshots)\/clear$/);
		if (clear) return this.vaultRoute(clear, (v) => clear[2] === "history" ? v.clearHistory() : v.clearSnapshots(), 400);
		if (path === "/api/vault-code") {
			const owner = await this.mint();
			return json({ code: `${site.origin}#${owner}`, link: `obsidian://ownsync-setup?${new URLSearchParams({ host: site.origin, code: owner })}` });
		}
		if (path === "/api/passkeys/add/options") return json(await this.registrationOptions(site, "add"));
		if (path === "/api/passkeys/add") {
			const response = body.response as RegistrationResponseJSON;
			const ok = (await this.checkRegistration(site, "add", response)) && this.register(response);
			return ok ? json({ ok: true }) : fail(400, "The passkey couldn't be checked. Try again.");
		}
		if (path === "/api/passkeys/remove/options") return json(await this.authenticationOptions(site, "confirm"));
		if (path === "/api/passkeys/remove") {
			// A fresh passkey check, not only the session: removing one locks someone out.
			if (!(await this.authenticate(site, "confirm", body.response as AuthenticationResponseJSON))) return fail(401, "The passkey check failed.");
			const id = String(body.id ?? "");
			if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM passkeys").one().n <= 1) return fail(409, "That's your only passkey. Add another one first.");
			this.sql.exec("DELETE FROM sessions WHERE passkey = ?", id);
			this.sql.exec("DELETE FROM passkeys WHERE id = ?", id);
			return json({ ok: true });
		}
		return fail(404, "not found");
	}

	private setUpdateLink(hash: Uint8Array | null) {
		this.sql.exec(`INSERT INTO worker_updates (id, hash) VALUES (0, ?)
			ON CONFLICT(id) DO UPDATE SET hash = excluded.hash, generation = generation + 1,
			phase = NULL, target = NULL, eligible_at = NULL, reported_at = NULL`, hash);
	}

	private updateRow(): UpdateRow | undefined {
		return this.sql.exec<UpdateRow>("SELECT hash, channel, generation, phase, target, eligible_at, reported_at FROM worker_updates WHERE id = 0").toArray()[0];
	}

	private updateStatus(row: UpdateRow | undefined): UpdateStatus | undefined {
		if (!row?.hash || row.phase === null || row.reported_at === null) return undefined;
		return {
			channel: row.channel, phase: row.phase, reportedAt: row.reported_at,
			...(row.target === null ? {} : { target: row.target }),
			...(row.eligible_at === null ? {} : { eligibleAt: row.eligible_at }),
		};
	}

	private async updateRun(req: Request, url: URL): Promise<Response> {
		const token = req.headers.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
		if (!token || url.protocol !== "https:" || url.origin !== this.site()?.origin) return fail(401, "unauthorized");
		const initial = this.updateRow();
		if (!initial?.hash) return fail(401, "unauthorized");
		const hash = await sha256(unhex(token));
		if (!same(hash, new Uint8Array(initial.hash))) return fail(401, "unauthorized");

		const bytes = await boundedBody(req, 1024).catch(() => null);
		// Body reads and hashing can yield to dashboard changes. Use the current link
		// and generation, with no await between checking them and writing the report.
		const row = this.updateRow();
		if (!row?.hash || !same(hash, new Uint8Array(row.hash))) return fail(401, "unauthorized");
		if (!bytes) return fail(400, "invalid report");
		if (bytes.length > 1024) return fail(413, "too large");
		let body: Record<string, unknown> | null;
		try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)) as Record<string, unknown>; }
		catch { return fail(400, "invalid report"); }
		if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "invalid report");
		if (body.phase === "check" && onlyKeys(body, ["phase"])) return json({ channel: row.channel, generation: row.generation });
		const report = updateReport(body);
		const { generation } = body;
		if (!report || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return fail(400, "invalid report");
		if (generation !== row.generation) return fail(409, "generation changed");
		this.sql.exec("UPDATE worker_updates SET phase = ?, target = ?, eligible_at = ?, reported_at = ? WHERE id = 0",
			report.phase, report.target ?? null, report.eligibleAt ?? null, Date.now());
		return json({ ok: true });
	}

	async releaseInfo(): Promise<ReleaseInfo> {
		const latest = await this.latest();
		const updateStatus = this.updateStatus(this.updateRow());
		return { latest, ...(updateStatus ? { updateStatus } : {}) };
	}

	/** The newest published stable release, checked on demand at most once per hour. */
	async latest(): Promise<string | null> {
		const row = this.sql.exec<{ version: string; checked: number }>("SELECT version, checked FROM latest").toArray()[0];
		if (row && Date.now() - row.checked < LATEST_MS) return row.version || null;
		return this.latestRefresh ??= this.refreshLatest().finally(() => { this.latestRefresh = undefined; });
	}

	private async refreshLatest(): Promise<string | null> {
		const version = await self.fetch("https://api.github.com/repos/humanglitch191/ownsync/releases/latest", { headers: { "user-agent": "ownsync-server", accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(3000) })
			.then(async (r) => {
				if (!r.ok) return "";
				const release = await r.json<{ tag_name?: unknown; draft?: unknown; prerelease?: unknown }>();
				return release?.draft === false && release.prerelease === false && isVersion(release.tag_name) ? release.tag_name : "";
			}).catch(() => "");
		this.sql.exec("INSERT OR REPLACE INTO latest (id, version, checked) VALUES (0, ?, ?)", version, Date.now());
		return version || null;
	}

	private site(): Site | undefined {
		return this.sql.exec<Site>("SELECT origin, user_id, mac_key, setup_key FROM site").toArray()[0];
	}

	// The site being set up: the current one (keys and user ID kept), at the address the setup key was typed on.
	private siteFor(origin: string): Site {
		const site = this.site();
		if (site) return { ...site, origin };
		const fresh = { origin, user_id: crypto.getRandomValues(new Uint8Array(16)).buffer, mac_key: crypto.getRandomValues(new Uint8Array(32)).buffer, setup_key: new Uint8Array(0).buffer };
		// Kept now (not yet as used) so the challenge it signs checks out on the next request.
		this.sql.exec("INSERT INTO site (id, origin, user_id, mac_key, setup_key) VALUES (0, ?, ?, ?, ?)", origin, fresh.user_id, fresh.mac_key, fresh.setup_key);
		return fresh;
	}

	private async enrolment(token: string): Promise<{ hash: Uint8Array; setupKey: Uint8Array; origin: string } | null> {
		let raw: Uint8Array;
		try { raw = unb64url(token); } catch { return null; }
		if (raw.length !== 32) return null;
		const hash = await sha256(raw);
		const row = this.sql.exec<{ setup_key: ArrayBuffer; origin: string }>("SELECT setup_key, origin FROM enrolments WHERE hash = ? AND expires >= ?", hash, Date.now()).toArray()[0];
		return row ? { hash, setupKey: new Uint8Array(row.setup_key), origin: row.origin } : null;
	}

	// Challenges are signed by the Worker, not stored, so asking for one costs nothing; each is used once.
	private async challenge(site: Site, purpose: Purpose, target = ""): Promise<Uint8Array> {
		const head = new Uint8Array(25);
		head.set(crypto.getRandomValues(new Uint8Array(16)));
		new DataView(head.buffer).setBigUint64(16, BigInt(Date.now() + CHALLENGE_MS));
		head[24] = PURPOSE[purpose];
		return new Uint8Array([...head, ...(await this.mac(site, head, target))]);
	}

	private async mac(site: Site, head: Uint8Array, target: string): Promise<Uint8Array> {
		const key = await crypto.subtle.importKey("raw", site.mac_key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
		const data = target ? new Uint8Array([...head, ...new TextEncoder().encode(target)]) : head;
		return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
	}

	private async useChallenge(site: Site, purpose: Purpose, challenge: string, target = ""): Promise<boolean> {
		let raw: Uint8Array;
		try { raw = unb64url(challenge); } catch { return false; }
		if (raw.length !== 57 || raw[24] !== PURPOSE[purpose]) return false;
		const head = raw.slice(0, 25), now = Date.now();
		if (!same(raw.slice(25), await this.mac(site, head, target))) return false;
		const expires = Number(new DataView(head.buffer).getBigUint64(16));
		if (expires < now) return false;
		this.sql.exec("DELETE FROM used_challenges WHERE expires < ?", now);
		if (this.sql.exec("SELECT 1 FROM used_challenges WHERE nonce = ?", head.slice(0, 16)).toArray().length) return false;
		this.sql.exec("INSERT INTO used_challenges (nonce, expires) VALUES (?, ?)", head.slice(0, 16), expires);
		return true;
	}

	private async registrationOptions(site: Site, purpose: Purpose) {
		const host = new URL(site.origin).hostname;
		return generateRegistrationOptions({
			rpName: "Ownsync",
			rpID: host,
			userID: new Uint8Array(site.user_id),
			userName: `Ownsync (${host})`,
			userDisplayName: "Ownsync dashboard",
			challenge: await this.challenge(site, purpose),
			attestationType: "none",
			authenticatorSelection: { residentKey: "required", userVerification: "required" },
			supportedAlgorithmIDs: [-7, -257],
			excludeCredentials: this.sql.exec<{ id: string }>("SELECT id FROM passkeys").toArray().map((p) => ({ id: p.id })),
		});
	}

	// Verified once, kept by `register`: the two steps let the first passkey replace the old ones only once it checks out.
	private readonly verified = new Map<string, { publicKey: Uint8Array; counter: number }>();

	private async checkRegistration(site: Site, purpose: Purpose, response: RegistrationResponseJSON): Promise<boolean> {
		try {
			const { verified, registrationInfo } = await verifyRegistrationResponse({
				response,
				expectedChallenge: (c) => this.useChallenge(site, purpose, c),
				expectedOrigin: site.origin,
				expectedRPID: new URL(site.origin).hostname,
				requireUserVerification: true,
				supportedAlgorithmIDs: [-7, -257],
			});
			if (!verified || !registrationInfo) return false;
			this.verified.set(registrationInfo.credential.id, { publicKey: registrationInfo.credential.publicKey, counter: registrationInfo.credential.counter });
			return true;
		} catch {
			return false;
		}
	}

	private register(response: RegistrationResponseJSON): string | null {
		const credential = this.verified.get(response.id);
		this.verified.delete(response.id);
		if (!credential) return null;
		this.sql.exec("INSERT OR REPLACE INTO passkeys (id, public_key, counter, created) VALUES (?, ?, ?, ?)", response.id, credential.publicKey, credential.counter, Date.now());
		return response.id;
	}

	private async authenticationOptions(site: Site, purpose: Purpose, target = "") {
		return generateAuthenticationOptions({ rpID: new URL(site.origin).hostname, challenge: await this.challenge(site, purpose, target), userVerification: "required" });
	}

	private async authenticate(site: Site, purpose: Purpose, response: AuthenticationResponseJSON, target = ""): Promise<string | null> {
		try {
			const row = this.sql.exec<Passkey>("SELECT * FROM passkeys WHERE id = ?", String(response?.id ?? "")).toArray()[0];
			if (!row) return null;
			const { verified, authenticationInfo } = await verifyAuthenticationResponse({
				response,
				expectedChallenge: (c) => this.useChallenge(site, purpose, c, target),
				expectedOrigin: site.origin,
				expectedRPID: new URL(site.origin).hostname,
				credential: { id: row.id, publicKey: new Uint8Array(row.public_key), counter: row.counter },
				requireUserVerification: true,
			});
			if (!verified) return null;
			if (target && !this.sql.exec("SELECT 1 FROM passkeys WHERE id = ? AND public_key = ?", row.id, row.public_key).toArray().length) return null;
			this.sql.exec("UPDATE passkeys SET counter = ? WHERE id = ?", authenticationInfo.newCounter, row.id);
			return row.id;
		} catch {
			return null;
		}
	}

	private async signIn(passkey: string): Promise<Response> {
		const id = crypto.getRandomValues(new Uint8Array(32)), now = Date.now();
		this.sql.exec("DELETE FROM sessions WHERE expires < ?", now);
		this.sql.exec("INSERT INTO sessions (hash, passkey, expires) VALUES (?, ?, ?)", await sha256(id), passkey, now + SESSION_MS);
		return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=${b64url(id)}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}` });
	}

	private async cookieHash(req: Request): Promise<Uint8Array | null> {
		const value = (req.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
		if (!value) return null;
		try {
			const raw = unb64url(value);
			return raw.length === 32 ? sha256(raw) : null;
		} catch {
			return null;
		}
	}

	private async session(req: Request): Promise<{ passkey: string } | null> {
		return this.currentSession(await this.cookieHash(req));
	}

	private currentSession(hash: Uint8Array | null): { passkey: string } | null {
		if (!hash) return null;
		return this.sql.exec<{ passkey: string }>(
			"SELECT s.passkey AS passkey FROM sessions s JOIN passkeys p ON p.id = s.passkey WHERE s.hash = ? AND s.expires >= ?",
			hash, Date.now(),
		).toArray()[0] ?? null;
	}

	private async overview(session: { passkey: string }, site: Site) {
		const now = Date.now();
		const vaults = await Promise.all(this.vaults().map(async (v) => ({ ...v, stats: await this.vault(v.id).stats().catch(() => null) })));
		const live = vaults.filter((v) => v.stats && !v.stats.deleted);
		const sum = (f: (s: VaultStats) => number) => live.reduce((n, v) => n + f(v.stats!), 0);
		// Behind the newest version any device of this Worker runs: the closest thing to "an update is out".
		const devices = live.flatMap((v) => v.stats!.devices).filter(d => !d.left);
		const versions = devices.map((d) => d.version).filter(Boolean);
		const newest = versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop() ?? "";
		// The whole Worker's usage, day by day: what Cloudflare's daily limits count.
		const days = new Map<number, { day: number; requests: number; rows: number }>();
		for (const v of live) for (const d of v.stats!.history ?? []) {
			const t = days.get(d.day) ?? { day: d.day, requests: 0, rows: 0 };
			days.set(d.day, { day: d.day, requests: t.requests + d.requests, rows: t.rows + d.rows });
		}
		const latest = await this.latest();
		const updates = this.updateRow();
		const updateStatus = this.updateStatus(updates);
		const labels = new Map(this.sql.exec<{ vault: string; device: string; label: string }>("SELECT vault, device, label FROM device_labels").toArray().map((l) => [`${l.vault}/${l.device}`, l.label]));
		return {
			origin: site.origin,
			version: VERSION,
			worker: VERSION,
			latest,
			updateLinked: Boolean(updates?.hash),
			updateChannel: updates?.channel ?? "stable",
			...(updateStatus ? { updateStatus } : {}),
			deployed: this.deployed,
			repo: REPO,
			commit: COMMIT,
			autoUpdate: AUTO_UPDATE,
			// Newer than this server: the dashboard says how to update.
			update: latest && latest.localeCompare(VERSION, undefined, { numeric: true }) > 0 ? latest : null,
			limits: LIMITS,
			lastSync: devices.some((d) => d.online) ? now : Math.max(0, ...devices.map((d) => d.lastOnline)) || null,
			usage: { bytes: sum((s) => s.bytes), requestsToday: sum((s) => s.requestsToday), rowsWrittenToday: sum((s) => s.rowsWrittenToday), history: [...days.values()].sort((a, b) => a.day - b.day) },
			vaults: live.map((v) => ({
				id: v.id,
				label: v.label,
				name: v.stats!.name ?? "",
				created: v.created,
				bytes: v.stats!.bytes,
				lastActivity: v.stats!.lastActivity,
				unidentifiedUpdateAt: v.stats!.unidentifiedUpdateAt,
				conflicts: Math.max(0, ...v.stats!.devices.filter(d => !d.left).map((d) => d.conflicts)),
				move: v.stats!.move, settings: v.stats!.settings, migration: v.stats!.migration, migrationNeedsWrites: v.stats!.migrationNeedsWrites,
				snapshots: v.stats!.snapshots ?? [],
				historyCopies: v.stats!.historyCopies ?? { copies: 0, bytes: 0 },
				devices: v.stats!.devices.map((d) => ({ ...d, label: labels.get(`${v.id}/${d.id}`) ?? "", behind: !d.left && !!newest && d.version !== newest && d.version.localeCompare(newest, undefined, { numeric: true }) < 0, lost: !d.left && !d.online && now - d.lastOnline > LOST_AFTER_MS })),
			})),
			passkeys: this.sql.exec<{ id: string; created: number }>("SELECT id, created FROM passkeys ORDER BY created").toArray().map((p) => ({ ...p, current: p.id === session.passkey })),
		};
	}
}
