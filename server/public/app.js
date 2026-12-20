// The owner's site: sign in, first-time setup, and the dashboard. Everything the server sends is shown as text,
// never as HTML.

/** @import { Bucket, Device, LabelPath, Overview, Passkey, Replies, Vault } from "../dashboard" */
/** @typedef {[string, Record<string, string>][]} Icon */
/** @typedef {Node | string | number | false | null | undefined} Child */
/** @typedef {Child | Child[] | (Child | Child[])[]} Content */

const root = window.document.getElementById("app");
if (!root) throw new Error("Missing dashboard root");
const app = root;
const pageDocument = app.ownerDocument;

// --- helpers ---
/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Record<string, string | number | boolean | null | ((event: Event) => void | Promise<void>)>} [props]
 * @param {...Content} children
 */
function h(tag, props = {}, ...children) {
	const el = pageDocument.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (k === "class") el.className = String(v);
		else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
		else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : String(v));
	}
	for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof window.Node ? c : String(c));
	return el;
}
const SVG_NS = "http://www.w3.org/2000/svg";
/** @param {Icon} parts */
function svg(parts, size = 15, stroke = 2) {
	const icon = pageDocument.createElementNS(SVG_NS, "svg");
	const attrs = {
		width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
		"stroke-width": stroke, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
	};
	for (const [name, value] of Object.entries(attrs)) icon.setAttribute(name, String(value));
	for (const [tag, attributes] of parts) {
		const part = pageDocument.createElementNS(SVG_NS, tag);
		for (const [name, value] of Object.entries(attributes)) part.setAttribute(name, value);
		icon.append(part);
	}
	return icon;
}
/** @type {Icon} */
const LOCK = [["rect", { x: "5", y: "11", width: "14", height: "10", rx: "2" }], ["path", { d: "M8 11V8a4 4 0 0 1 8 0v3" }]];
/** @type {Icon} */
const CHECK = [["path", { d: "m5 12 5 5 9-10" }]];
/** @type {Icon} */
const KEY = [["circle", { cx: "8", cy: "15", r: "4" }], ["path", { d: "M10.8 12.2 20 3m-3 3 3 3m-6 0 2 2" }]];
/** @type {Icon} */
const LAPTOP = [["rect", { x: "3", y: "4", width: "18", height: "12", rx: "2" }], ["path", { d: "M2 20h20" }]];
/** @type {Icon} */
const PHONE = [["rect", { x: "7", y: "2", width: "10", height: "20", rx: "2" }], ["path", { d: "M11 18h2" }]];
/** @type {Icon} */
const INFO = [["circle", { cx: "12", cy: "12", r: "9" }], ["path", { d: "M12 8v4m0 4h.01" }]];
const mark = () => h("span", { class: "mark" }, svg(LOCK));
const brand = () => h("div", { class: "brand" }, mark(), "Ownsync");
/** @param {Icon} icon @param {string} text */
const note = (icon, text) => h("p", { class: "note" }, svg(icon, 13), h("span", {}, text));

/** @param {...Node} nodes */
const show = (...nodes) => app.replaceChildren(...nodes.flat());
/** @param {string} hex */
const shortId = (hex) => hex.slice(0, 8).toUpperCase();
/** @param {number | null} t */
const ago = (t) => {
	if (!t) return "never";
	const s = Math.max(0, (Date.now() - t) / 1000);
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.floor(s / 60)} min ago`;
	if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
	const d = Math.floor(s / 86400);
	return d === 1 ? "yesterday" : `${d} days ago`;
};
/** @param {number} b */
const size = (b) => (b < 1e6 ? `${Math.max(0, Math.round(b / 1e3))} KB` : b < 1e9 ? `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB` : `${(b / 1e9).toFixed(2)} GB`);
/** @param {number} n */
const count = (n) => Math.round(n).toLocaleString();
/** @param {number} n @param {string} one */
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** @param {number} ms */
const delayPoll = (ms) => new Promise((r) => window.setTimeout(r, ms));

/**
 * Successful responses follow the dashboard route contract. Errors are handled before returning.
 * @template {keyof Replies} P
 * @overload
 * @param {P} path
 * @param {object} [body]
 * @returns {Promise<Replies[P]>}
 */
/** @param {string} path @param {object} [body] @returns {Promise<unknown>} */
async function api(path, body) {
	const res = await window.fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	/** @type {unknown} */
	const data = await res.json().catch(() => ({}));
	if (!res.ok) {
		const message = data && typeof data === "object" && "error" in data && data.error;
		throw Object.assign(new Error(message ? String(message) : `Something went wrong (${res.status}).`), { status: res.status });
	}
	return data;
}

// --- passkeys: the server's JSON options to the browser's binary ones, and back ---
/** @param {string} s */
const bin = (s) => Uint8Array.from(window.atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)).buffer;
/** @param {ArrayBuffer} buf */
const b64 = (buf) => window.btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Check the fields instead of requiring credentials from a password manager to share the page's prototypes.
/**
 * @param {Credential | null} cred
 * @returns {cred is Passkey}
 */
function isPasskey(cred) {
	if (!cred || !("rawId" in cred) || !("response" in cred)) return false;
	if (!("getClientExtensionResults" in cred) || typeof cred.getClientExtensionResults !== "function") return false;
	const r = cred.response;
	if (!r || typeof r !== "object" || !("clientDataJSON" in r)) return false;
	if ("attestationObject" in r) return !("getTransports" in r) || r.getTransports == null || typeof r.getTransports === "function";
	return "authenticatorData" in r && "signature" in r;
}

/** @param {Replies["/api/enrol/options"]} o */
async function createPasskey(o) {
	const cred = await window.navigator.credentials.create({ publicKey: {
		...o, challenge: bin(o.challenge), user: { ...o.user, id: bin(o.user.id) },
		excludeCredentials: (o.excludeCredentials || []).map((c) => ({ ...c, id: bin(c.id) })),
	} });
	if (!isPasskey(cred) || !("attestationObject" in cred.response)) throw new Error("Unexpected passkey response.");
	const r = cred.response;
	return {
		id: cred.id, rawId: b64(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults(),
		authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
		response: { clientDataJSON: b64(r.clientDataJSON), attestationObject: b64(r.attestationObject), transports: r.getTransports?.() ?? [] },
	};
}

/** @param {Replies["/api/login/options"]} o */
async function usePasskey(o) {
	const cred = await window.navigator.credentials.get({ publicKey: {
		...o, challenge: bin(o.challenge), allowCredentials: (o.allowCredentials || []).map((c) => ({ ...c, id: bin(c.id) })),
	} });
	if (!isPasskey(cred) || !("signature" in cred.response)) throw new Error("Unexpected passkey response.");
	const r = cred.response;
	return {
		id: cred.id, rawId: b64(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults(),
		authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
		response: { clientDataJSON: b64(r.clientDataJSON), authenticatorData: b64(r.authenticatorData), signature: b64(r.signature), userHandle: r.userHandle ? b64(r.userHandle) : undefined },
	};
}

/** @param {unknown} err */
function failure(err) {
	if (err && typeof err === "object") {
		const name = "name" in err && err.name;
		if (name === "NotAllowedError" || name === "AbortError") return "The passkey prompt was closed. Try again.";
		if (name === "InvalidStateError") return "This device already has a passkey for this Worker: sign in with it.";
		if ("message" in err && err.message) return String(err.message);
	}
	return String(err);
}

/** @param {unknown} err */
function showFailure(err) {
	if (err && typeof err === "object" && "status" in err && err.status === 401) welcome();
	else show(h("p", { class: "error" }, failure(err)));
}

// A button that runs `fn`, shows it's busy, and shows what went wrong under it.
/** @param {Content} label @param {() => Promise<void>} fn */
function action(label, fn, cls = "btn") {
	const error = h("p", { class: "error", hidden: true });
	const button = h("button", { class: cls, onclick: async () => {
		button.disabled = true;
		error.hidden = true;
		try { await fn(); } catch (err) { error.textContent = failure(err); error.hidden = false; } finally { button.disabled = false; }
	} }, label);
	return { button, error };
}

// The setup key never leaves the browser as typed: a hash of it bound to this address.
/** @param {string} key */
async function setupProof(key) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`ownsync-setup\n${window.location.origin}\n${key}`));
	return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** @type {Record<string, string>} */
const SETUP_ERRORS = {
	"wrong key": "That setup key isn't right. It's the passphrase you chose when you deployed.",
	locked: "Too many wrong setup keys from this connection. Try again in an hour, or set a new SETUP_KEY in Cloudflare.",
	expired: "The setup key works only in the first 10 minutes after you deploy. In your Cloudflare dashboard, open Workers → this Worker → Settings → Variables and Secrets, and set a new SETUP_KEY: that opens it again for 10 minutes.",
	used: "A passkey was already added with this setup key: sign in with it. Lost it? Set a new SETUP_KEY in Cloudflare, then come back here.",
	"no setup key": "This Worker has no setup key. In your Cloudflare dashboard, open Workers → this Worker → Settings → Variables and Secrets, and add a secret named SETUP_KEY.",
};

// --- first visit: the same page for everyone, set up or not ---
/** @param {string} [message] */
function welcome(message) {
	const key = h("input", { class: "field", type: "password", "aria-label": "Setup key", autocomplete: "off", placeholder: "The passphrase you chose when deploying" });
	const go = action("Continue", async () => {
		const res = await window.fetch("/api/setup", { method: "POST", body: await setupProof(key.value) });
		/** @type {unknown} */
		const data = await res.json().catch(() => ({}));
		if (!data || typeof data !== "object" || !("token" in data) || typeof data.token !== "string" || !data.token) {
			const reason = data && typeof data === "object" && "error" in data && data.error;
			throw new Error((typeof reason === "string" && SETUP_ERRORS[reason]) || `Something went wrong (${res.status}).`);
		}
		void setup(data.token);
	}, "btn primary");
	key.addEventListener("keydown", (e) => { if (e.key === "Enter") go.button.click(); });
	const keybox = h("div", { class: "keybox", hidden: true },
		h("span", { class: "label" }, "Setup key"),
		h("div", { class: "row" }, h("div", { class: "grow" }, key), go.button),
		go.error,
		note(LOCK, "It works once, in the first 10 minutes after you deploy. Only a hash of it leaves this browser."));
	const signIn = action([svg(KEY), "Sign in with passkey"], async () => {
		const options = await api("/api/login/options", {});
		await api("/api/login/verify", { response: await usePasskey(options) });
		await home();
	}, "btn primary");
	show(h("main", { class: "welcome" },
		brand(),
		h("h1", {}, "Your notes, in sync. ", h("span", {}, "Only you can read them.")),
		h("p", { class: "lead" }, "This is your own sync Worker. It relays your Obsidian vault between your devices and only ever sees scrambled data."),
		h("div", { class: "row" }, signIn.button, h("button", { class: "btn", onclick: () => { keybox.hidden = !keybox.hidden; if (!keybox.hidden) key.focus(); } }, "First time? Use setup key")),
		signIn.error,
		message ? h("p", { class: "quiet" }, message) : null,
		keybox,
		h("div", { class: "facts label" }, h("span", {}, "Encrypted on your devices"), h("span", {}, "Your own Worker"), h("span", {}, "No account, nothing collected"))));
}

// --- setup: one task per step on the left; the real dashboard filling in on the right ---
/** @param {"done" | "now" | "later"} state @param {string} title @param {string} detail */
function stepItem(state, title, detail) {
	return h("li", { class: state }, h("span", { class: "c" }, state === "done" ? svg(CHECK, 11, 3) : null), h("div", {}, h("b", {}, title), h("small", {}, detail)));
}

// First run (`token` from the setup key): passkey, connect, phone, done. Another vault (`token` null): the same
// steps from connect on, waiting for a vault that wasn't there before.
/** @param {string | null} token */
async function setup(token) {
	const another = !token;
	/** @type {(keyof typeof screens)[]} */
	const STEPS = another ? ["Connect", "Phone", "Done"] : ["Passkey", "Connect", "Phone", "Done"];
	let at = 0, known = -1, stop = false;
	/** @type {Overview | null} */
	let overview = null;
	/** @type {string | null} */
	let first = null; // first: the device that connected the vault
	const before = new Set(another ? (await api("/api/overview")).vaults.map((v) => v.id) : []);
	const dots = h("div", { class: "dots" }, STEPS.map(() => h("i")));
	const label = h("span", { class: "label" });
	const pane = h("div", { class: "step" });
	const live = h("div", { class: "inner" });
	show(h("main", { class: "setup-page" }, h("div", { class: "card setup" },
		h("div", { class: "form" }, h("div", { class: "stepper" }, mark(), h("div", { class: "row" }, dots, label)), pane),
		h("div", { class: "preview", "aria-hidden": "true" }, h("div", { class: "window" }, h("div", { class: "bar" }, h("i"), h("i"), h("i"), h("span", {}, window.location.host)), live)))));

	/** @param {keyof typeof screens} name */
	const step = (name) => STEPS.indexOf(name);
	/** @param {number} i */
	const go = (i) => {
		at = i;
		[...dots.children].forEach((d, j) => (d.className = j < at ? "done" : j === at ? "now" : ""));
		label.textContent = `${STEPS[at]} · ${at + 1}/${STEPS.length}`;
		const screen = STEPS[at];
		if (screen) pane.replaceChildren(...screens[screen]());
		preview();
	};
	const leave = () => { stop = true; void dashboard(); };
	// The vault this setup is about: the first one connected since it began.
	const target = () => (overview?.vaults ?? []).find((v) => !before.has(v.id) && activeDevices(v).length);
	// The right side: what the dashboard shows right now.
	const preview = () => {
		const vault = target();
		if (!vault) {
			if (STEPS[at] === "Passkey") live.replaceChildren(h("div", { class: "skel title" }), ...[1, 2, 3].map(() => h("div", { class: "devrow" }, h("span", { class: "ic ghost" }), h("div", {}, h("div", { class: "skel mid" }), h("div", { class: "skel short" })), h("span"))));
			else live.replaceChildren(h("h3", { class: "appear" }, another ? "Another vault" : "Your sync Worker"), h("div", { class: "card appear" }, h("div", { class: "devrow" }, h("span", { class: "ic ghost" }), h("div", {}, h("div", { class: "skel mid" })), h("span", { class: "label" }, "Waiting"))));
			return;
		}
		live.replaceChildren(h("h3", {}, vaultName(vault)), h("div", { class: "card" },
			activeDevices(vault).map((d) => deviceRow(d, "appear")),
			activeDevices(vault).length < 2 ? h("div", { class: "devrow" }, h("span", { class: "ic ghost" }), h("div", { class: "meta" }, "Your phone goes here"), h("span", { class: "label" }, "Next")) : null));
	};
	// Watches for the vault and devices to arrive, as Obsidian connects.
	const poll = async () => {
		while (!stop) {
			try { overview = await api("/api/overview"); } catch { /* signed out: the next step says so */ }
			if (!app.contains(pane)) return;
			const vault = target(), devices = vault ? activeDevices(vault).length : 0;
			if (devices !== known) { known = devices; go(at); }
			await delayPoll(2000);
		}
	};

	const screens = {
		Passkey: () => {
			const create = action("Create passkey", async () => {
				const options = await api("/api/enrol/options", { token });
				await api("/api/enrol/verify", { token, response: await createPasskey(options) });
				at = step("Connect");
				void poll();
			}, "btn primary");
			return [h("h2", {}, "Add a passkey"),
				h("p", { class: "sub" }, "From now on, this is how you sign in: your fingerprint, face or device PIN. The setup key stops working once it's added."),
				h("div", { class: "grow" }),
				note(INFO, "Your phone, laptop or password manager keeps it. Lost them all? A new setup key gets you back in."),
				h("div", { class: "row actions" }, create.button), create.error];
		},
		Connect: () => {
			const connected = target();
			first ??= connected ? activeDevices(connected)[0]?.id ?? null : null;
			const box = h("div");
			const open = action("Open in Obsidian", async () => {
				const { code, link } = await api("/api/vault-code", {});
				window.location.href = link;
				box.replaceChildren(h("div", { class: "code" }, h("span", {}, code), h("button", { class: "btn small", onclick: () => window.navigator.clipboard.writeText(code) }, "Copy code")));
			}, connected ? "btn" : "btn primary");
			return [h("h2", {}, another ? "Connect another vault" : "Connect your first vault"),
				h("p", { class: "sub" }, another ? "Each vault gets its own key. Its notes upload encrypted." : "Its notes upload encrypted. A few thousand notes take about a minute."),
				h("ol", { class: "checks" },
					stepItem(connected ? "done" : "now", "Install Ownsync in Obsidian", another ? "Already there? Skip ahead" : "Settings → Community plugins → Browse, search for Ownsync"),
					stepItem(connected ? "done" : "now", another ? "Open the other vault in Obsidian" : "Open the vault you want to sync", "A new, empty vault is fine too"),
					stepItem(connected ? "done" : "later", "Press Open in Obsidian, then Connect", "Obsidian shows this Worker before anything happens")),
				box,
				connected
					? h("div", { class: "waiting done" }, svg(CHECK, 13, 2.5), h("span", {}, `${vaultName(connected)} is syncing from ${first}`))
					: h("div", { class: "waiting" }, h("span", { class: "pulse" }), "Waiting for Obsidian…"),
				h("div", { class: "grow" }),
				h("div", { class: "row actions" }, connected ? h("button", { class: "btn primary", onclick: () => go(step("Phone")) }, "Continue") : null, open.button,
					another && !connected ? h("button", { class: "btn ghost", onclick: leave }, "Back to dashboard") : null), open.error];
		},
		Phone: () => {
			const vault = target(), devices = vault ? activeDevices(vault) : [], two = devices.length > 1;
			const joined = devices.find((d) => d.id !== first);
			return [h("h2", {}, another ? "Add your phone to it" : "Add your phone"),
				h("p", { class: "sub" }, "In Obsidian on your computer, in this vault: Settings → Ownsync → Add a device. Scan the code with your phone's camera."),
				h("ol", { class: "checks" },
					stepItem("done", `${vault ? vaultName(vault) : "Your vault"} is syncing`, first ? `From ${first}` : ""),
					stepItem(two ? "done" : "now", "Scan the code on your phone", "It hands over the key; this Worker never sees it"),
					stepItem(two ? "done" : "later", "Check both show the same ID", "So you know it's yours")),
				two ? h("div", { class: "waiting done" }, svg(CHECK, 13, 2.5), h("span", {}, `${joined?.name || joined?.id} joined`)) : h("div", { class: "waiting" }, h("span", { class: "pulse" }), "Waiting for your phone…"),
				h("div", { class: "grow" }),
				h("div", { class: "row actions" }, h("button", { class: two ? "btn primary" : "btn", onclick: () => go(step("Done")) }, two ? `Continue with ${plural(devices.length, "device")}` : "Skip for now"))];
		},
		Done: () => [
			h("div", { class: "badge" }, svg(CHECK, 20, 2.5)),
			h("h2", {}, "Nothing slips through now."),
			h("p", { class: "sub" }, "Your vault syncs between your devices, end to end encrypted."),
			h("div", { class: "nextup" },
				h("span", { class: "label" }, "Next up"),
				h("div", {}, h("span", {}, "Keep your recovery kit safe"), h("span", { class: "quiet" }, "Obsidian showed it")),
				h("div", {}, h("span", {}, "Another vault, like Work"), h("span", { class: "quiet" }, "From the dashboard"))),
			h("div", { class: "grow" }),
			h("div", { class: "row actions" }, h("button", { class: "btn primary", onclick: leave }, "Open dashboard")),
		],
	};
	go(0);
	if (another) void poll();
}

// --- dashboard: a sidebar (this vault, then your Worker) and one page at a time ---
// One device: its name (the random ID unless the owner gave it one here), what it is, and when it was last seen.
// `vault`: where it can be renamed (the dashboard, not the setup preview).
/** @param {Device} d @param {string} [extra] @param {string | null} [vault] */
function deviceRow(d, extra = "", vault = null) {
	const shown = d.label || d.name; // named here first, then as Obsidian has it; else the random ID
	const kind = [shown ? d.id : null, d.mobile ? "Phone" : "Computer", d.notesOnly ? "notes only" : null, d.version ? `Ownsync ${d.version}` : null].filter(Boolean).join(" · ");
	const name = h("div", { class: `name${shown ? " named" : ""}`, title: vault ? "Click to rename" : null }, shown || d.id);
	if (vault) name.addEventListener("click", () => rename(name, d.label, d.name || d.id, `/api/vaults/${vault}/devices/${d.id}/label`));
	const state = d.left ? h("span", { class: "state" }, "Left this vault")
		: d.updateNeeded ? h("span", { class: "state" }, `${shown || d.id} has stopped syncing until it's updated`)
		: d.online
		? h("span", { class: "state ok" }, h("span", { class: "dot ok" }), "Online now")
		: h("span", { class: "state" }, h("span", { class: "dot" }), `Last seen ${ago(d.lastOnline)}`,
			d.lost ? h("span", { title: "Not seen for 30 days. If it's lost, remove it in Obsidian: Settings → Ownsync → Devices." }, "· lost?") : null);
	if (!d.left && d.behind) state.append(" · ", h("a", { href: "obsidian://show-plugin?id=ownsync", title: "Another device runs a newer Ownsync" }, "update"));
	return h("div", { class: `devrow ${extra}` }, h("span", { class: "ic" }, svg(d.mobile ? PHONE : LAPTOP, 16, 1.75)), h("div", {}, name, h("div", { class: "meta" }, kind)), state);
}

// Swaps a name for a text box; saving an empty name goes back to the default.
/** @param {HTMLElement} el @param {string} current @param {string} placeholder @param {LabelPath} path */
function rename(el, current, placeholder, path) {
	const input = h("input", { class: "rename", maxlength: 40, value: current || "", "aria-label": "Name", placeholder });
	let done = false;
	const save = async () => { if (done) return; done = true; await api(path, { label: input.value }).catch(() => {}); await dashboard(); };
	input.addEventListener("keydown", (e) => { if (e.key === "Enter") void save(); if (e.key === "Escape") { done = true; void dashboard(); } });
	input.addEventListener("blur", () => void save());
	el.replaceWith(input);
	input.focus();
	input.select();
}

// Named here first, then as Obsidian calls it; else its short ID.
/** @param {Vault} v */
const vaultName = (v) => v.label || v.name || `Vault ${shortId(v.id)}`;
/** @param {Vault} v */
const activeDevices = (v) => v.devices.filter((d) => !d.left);
/** @param {Device[]} devices */
const lastSync = (devices) => (devices.some((d) => d.online) ? Date.now() : Math.max(0, ...devices.map((d) => d.lastOnline)) || null);
/** @template T @param {T[]} list @param {(item: T) => number} f */
const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
/** @param {string[]} items */
const listed = (items) => new Intl.ListFormat(undefined, { type: "conjunction" }).format(items);

/** @type {Icon} */
const GRID = [
	["rect", { x: "3", y: "3", width: "7", height: "7", rx: "1.5" }],
	["rect", { x: "14", y: "3", width: "7", height: "7", rx: "1.5" }],
	["rect", { x: "3", y: "14", width: "7", height: "7", rx: "1.5" }],
	["rect", { x: "14", y: "14", width: "7", height: "7", rx: "1.5" }],
];
/** @type {Icon} */
const DISK = [
	["ellipse", { cx: "12", cy: "5", rx: "8", ry: "3" }],
	["path", { d: "M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5" }],
	["path", { d: "M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" }],
];
/** @type {Icon} */
const LAYERS = [["path", { d: "m12 2 10 5-10 5L2 7z" }], ["path", { d: "m2 17 10 5 10-5M2 12l10 5 10-5" }]];
/** @type {Icon} */
const GAUGE = [["path", { d: "M12 14l4-4" }], ["path", { d: "M3.3 19a10 10 0 1 1 17.4 0" }]];
/** @type {Icon} */
const UPDATE = [["path", { d: "M21 12a9 9 0 1 1-3-6.7L21 8" }], ["path", { d: "M21 3v5h-5" }]];
/** @type {Icon} */
const OUT = [["path", { d: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" }], ["path", { d: "m16 17 5-5-5-5M21 12H9" }]];
/** @type {Icon} */
const UPDOWN = [["path", { d: "m7 15 5 5 5-5M7 9l5-5 5 5" }]];
/** @type {Icon} */
const MENU = [["path", { d: "M4 7h16M4 12h16M4 17h16" }]];
/** @type {Icon} */
const CAMERA = [
	["path", { d: "M3 8a2 2 0 0 1 2-2h2l2-2h6l2 2h2a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" }],
	["circle", { cx: "12", cy: "13", r: "3.5" }],
];
/** @type {Icon} */
const PLUS = [["path", { d: "M12 5v14M5 12h14" }]];

// What's on screen: the overview, the vault the sidebar is about, its page, and Clean up's period length.
/** @type {Overview} */
let o;
/** @type {{page: keyof typeof PAGES, vault: string | null}} */
let here = { page: "overview", vault: null };
let months = 12;
const VAULT_PAGES = /** @type {const} */ ([["overview", "Overview"], ["devices", "Devices"], ["storage", "Storage"]]);
/** @param {keyof typeof PAGES} page @returns {page is typeof VAULT_PAGES[number][0]} */
const isVaultPage = (page) => VAULT_PAGES.some(([p]) => p === page);
const vaultOf = () => o.vaults.find((v) => v.id === here.vault) ?? null;
pageDocument.addEventListener("click", () => { for (const m of pageDocument.querySelectorAll(".vmenu")) if (m instanceof window.HTMLElement) m.hidden = true; });

/** @param {keyof typeof PAGES} [page] @param {string | null} [vault] @param {number} [deferredCleanup] */
async function dashboard(page = here.page, vault = here.vault, deferredCleanup) {
	/** @type {Bucket[]} */
	let buckets = [];
	try {
		o = await api("/api/overview");
		here = { page, vault: (o.vaults.find((v) => v.id === vault) ?? o.vaults[0])?.id ?? null };
		if (!here.vault && isVaultPage(page)) here.page = "vaults";
		if (here.vault && (here.page === "overview" || here.page === "storage")) buckets = await api(`/api/vaults/${here.vault}/cleanup/sizes`, {});
	} catch (err) { return showFailure(err); }
	const moved = app.dataset.page !== here.page;
	const current = vaultOf();
	const content = !isVaultPage(here.page) ? PAGES[here.page]()
		: current ? PAGES[here.page](current, buckets, here.vault === vault ? deferredCleanup : undefined) : PAGES.vaults();
	show(shell(content));
	if (moved) scrollTo(0, 0);
	app.dataset.page = here.page;
}

// The vault switcher: this vault and how it syncs; its menu switches vaults or connects another.
/** @param {Vault | null} v */
function switcher(v, compact = false) {
	const devices = v ? activeDevices(v) : [], sync = lastSync(devices);
	const menu = h("div", { class: "vmenu", hidden: true },
		o.vaults.map((x) => h("button", { class: x.id === v?.id ? "on" : "", onclick: () => void dashboard(isVaultPage(here.page) ? here.page : "overview", x.id) }, vaultName(x))),
		h("button", { onclick: () => void setup(null) }, svg(PLUS, 14), "Connect a vault"));
	const button = h("button", { class: compact ? "vpm" : "vp", "aria-haspopup": "menu", onclick: (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; } },
		compact ? [v ? vaultName(v) : "No vaults yet", svg(UPDOWN, 13)]
			: [h("div", {}, h("b", {}, v ? vaultName(v) : "No vaults yet"), v ? h("small", {}, [plural(devices.length, "device"), sync ? `synced ${ago(sync)}` : null].filter(Boolean).join(" · ")) : null), svg(UPDOWN, 14)]);
	return h("div", { class: "vswitch" }, button, menu);
}

/** @param {Content} content */
function shell(content) {
	const v = vaultOf();
	/** @param {keyof typeof PAGES} page @param {Icon} icon @param {string} label @param {number | string} [n] */
	const nav = (page, icon, label, n) => h("button", { class: `nav${here.page === page ? " on" : ""}`, "aria-current": here.page === page ? "page" : null, onclick: () => void dashboard(page) }, svg(icon, 15, 1.8), label, n != null ? h("span", { class: "n" }, n) : null);
	const side = h("aside", { class: "sidebar" },
		h("div", { class: "brand" }, mark(), "Ownsync"),
		switcher(v),
		v ? [nav("overview", GRID, "Overview"), nav("devices", LAPTOP, "Devices", activeDevices(v).length), nav("storage", DISK, "Storage", size(v.bytes))] : null,
		h("div", { class: "nl" }, "Your Worker"),
		nav("vaults", LAYERS, "All vaults", o.vaults.length), nav("usage", GAUGE, "Usage"), nav("updates", UPDATE, "Updates", o.version),
		h("div", { class: "grow" }),
		nav("passkeys", KEY, "Passkeys"),
		h("button", { class: "nav", onclick: async () => { await api("/api/logout", {}).catch(() => {}); welcome("Signed out."); } }, svg(OUT, 15, 1.8), "Sign out"));
	/** @type {HTMLButtonElement} */
	const menu = h("button", { class: "menu", "aria-label": "Menu", "aria-expanded": "false", onclick: () => menu.setAttribute("aria-expanded", String(side.classList.toggle("open"))) }, svg(MENU, 20));
	return h("div", { class: "shell" },
		h("div", { class: "mtop" }, mark(), switcher(v, true), menu),
		v ? h("nav", { class: "mtabs" }, VAULT_PAGES.map(([p, label]) => h("button", { class: here.page === p ? "on" : "", onclick: () => void dashboard(p) }, label))) : null,
		h("div", { class: "app" }, side, h("main", {}, h("div", { class: "wrap" }, content))));
}

/** @param {string} crumb @param {string} title */
const head = (crumb, title) => [h("div", { class: "crumb" }, crumb), h("h1", {}, title)];
const flowOf = () => (o.repo ? `https://github.com/${o.repo}/actions/workflows/update-ownsync.yml` : null);
const upstream = "https://github.com/humanglitch191/ownsync";
const workflowFile = `${upstream}/blob/release/server/.github/workflows/update-ownsync.yml`;
/** @param {string} href @param {string} label */
const newTab = (href, label) => h("a", { href, target: "_blank", rel: "noopener noreferrer" }, label);
const actionsSecrets = () => o.repo ? newTab(`https://github.com/${o.repo}/settings/secrets/actions`, "Actions secrets") : "Settings → Secrets and variables → Actions";

function updateSummary(channelChanged = false) {
	const r = o.updateStatus;
	const available = o.update ? `Ownsync ${o.update} is available.` : "";
	if (o.updateLinked && channelChanged) return "Channel saved. Waiting for a report for the new channel.";
	if (!r) return [available, o.updateLinked ? "Link created. No workflow report received yet." : "No schedule confirmed. Check your GitHub workflow."].filter(Boolean).join(" ");
	if (Date.now() - r.reportedAt > 3 * 3600000) return "The last report is over three hours old. Check GitHub Actions for the latest run.";
	if (r.channel !== o.updateChannel) return "Channel saved. Waiting for a report for the new channel.";
	const newer = r.target && r.target.localeCompare(o.version, undefined, { numeric: true }) > 0;
	if (r.phase === "failed") return "The updater reported a failure. Open the latest run in GitHub Actions to see what happened.";
	if (!newer) return available || `Worker ${o.version} is running. No newer version was reported.`;
	if (r.phase === "manual") return `Version ${r.target} requires a Worker storage review. Check wrangler.toml, then choose Run workflow on GitHub.`;
	if (r.phase === "waiting") return `Version ${r.target} is eligible from ${new Date(r.eligibleAt).toLocaleString()}. A scheduled run can install it after that time.`;
	return `Your repository has ${r.target}. Waiting for Cloudflare to deploy it. If this persists, check the build log.`;
}

function updateStatusContent(channelChanged = false) {
	const r = o.updateStatus;
	const needsReport = o.updateLinked && (!r || r.channel !== o.updateChannel);
	return [
		h("p", {}, updateSummary(channelChanged)),
		r ? h("p", { class: "quiet" }, `Report received ${ago(r.reportedAt)}.`) : null,
		needsReport ? h("div", {},
			h("p", {}, "Confirm that ", h("code", {}, "OWNSYNC_UPDATE_LINK"), " is set in your GitHub repository’s ", actionsSecrets(), ". ",
				o.repo ? "Choose Open workflow → Run workflow" : "In GitHub Actions, open Update Ownsync → Run workflow",
				", select ", h("b", {}, "Check reporting only"),
				", and run it. When it finishes, select Refresh."),
			h("p", {}, "If the checkbox is missing, replace ", h("code", {}, ".github/workflows/update-ownsync.yml"), " once with ",
				newTab(workflowFile, "the workflow from a signed release"), " 0.3.1 or later."),
			h("p", { class: "quiet" }, "Scheduled installs stop if the workflow can’t confirm the linked channel. A manual run can succeed with warnings even if no report is received.")
		) : null,
	];
}

/** @param {() => void} onChannelChange */
function channels(onChannelChange) {
	const saved = h("span", { role: "status", class: "quiet" });
	/** @type {[Overview["updateChannel"], string, string][]} */
	const choices = [
		["stable", "Stable", "Wait 24 hours"],
		["immediate", "Immediate", "Next check"],
		["conservative", "Conservative", "Wait 72 hours"],
	];
	const options = choices.map(([value, label, wait]) => h("label", {},
		h("input", { type: "radio", name: "channel", value, checked: o.updateChannel === value }),
		h("span", {}, h("b", {}, label), h("br"), wait)));
	const select = h("fieldset", { class: "channels" }, h("legend", {}, "Update channel"), options);
	select.addEventListener("change", () => { saved.textContent = ""; });
	const save = action("Save channel", async () => {
		const checked = select.querySelector(":checked");
		const channel = checked && "value" in checked && checked.value;
		if (typeof channel !== "string" || !channel) return;
		saved.textContent = "";
		select.disabled = true;
		try {
			const reply = await api("/api/update-channel", { channel });
			if (reply.channel !== channel) throw Error(FAILED);
			const changed = o.updateChannel !== channel;
			o.updateChannel = reply.channel;
			saved.textContent = "Saved for the next linked check.";
			if (changed) {
				delete o.updateStatus;
				onChannelChange();
			}
		} finally { select.disabled = false; }
	}, "btn");
	return h("section", { class: "card panel" }, select,
		h("p", {}, "This choice applies only after linking GitHub Actions. The new workflow checks hourly. The wait starts when it first verifies the signed release. Storage changes always need a manual run."),
		h("div", { class: "row" }, save.button, saved), save.error);
}

function updateLink() {
	const box = h("div");
	const create = async () => {
		const { link } = await api("/api/update-link", { action: "create" });
		if (typeof link !== "string" || !link.startsWith(window.location.origin + "#")) throw Error(FAILED);
		const field = h("input", { type: "password", readonly: true, autocomplete: "off", "aria-label": "Private update link" });
		field.value = link;
		const copied = h("span", { role: "status", class: "quiet" });
		const copy = action("Copy", async () => {
			try {
				await window.navigator.clipboard.writeText(field.value);
				copied.textContent = "Copied";
			} catch {
				field.type = "text";
				field.select();
				copied.textContent = "Copy the selected link.";
			}
		}, "btn small");
		const done = h("button", { class: "btn", onclick: () => { field.value = ""; box.replaceChildren(); void dashboard("updates"); } }, "Done");
		box.replaceChildren(h("p", {}, "Link created. Copy this private link now. Save it as a repository secret named ", h("code", {}, "OWNSYNC_UPDATE_LINK"), " in ", actionsSecrets(), ". Anyone with the link can submit update reports."),
			h("div", { class: "row" }, field, copy.button, copied, done), copy.error);
		copy.button.focus();
	};
	const add = action("Create link", create, "btn primary");
	const rotate = () => confirmDialog("Replace update link?", "The old link will stop working immediately. Replace the secret on GitHub to resume scheduled updates.", "Cancel", "Replace link", create);
	const revoke = () => confirmDialog("Revoke update link?", "Remove OWNSYNC_UPDATE_LINK from GitHub too. Until you do, scheduled updates will stop. Removing the secret returns the workflow to its repository settings.", "Cancel", "Revoke link", async () => {
		await api("/api/update-link", { action: "revoke" });
		await dashboard("updates");
	});
	box.append(o.updateLinked ? h("div", { class: "row" },
		h("button", { class: "btn", onclick: rotate }, "Replace link"),
		h("button", { class: "btn danger", onclick: revoke }, "Revoke link")) : add.button, add.error);
	return h("section", { class: "card panel" },
		h("h4", {}, o.updateLinked ? "GitHub Actions link" : "Link GitHub Actions"),
		h("p", {}, "Link the workflow to choose a channel here and see update reports in Obsidian. The link only lets the workflow read the channel and report its status."),
		!o.updateLinked && h("p", {}, "First, add or replace ", h("code", {}, ".github/workflows/update-ownsync.yml"), " in your Worker repository with ",
			newTab(workflowFile, "the signed-release workflow"), ". Older workflows keep their existing delay. Then create a link and save it as a GitHub Actions secret."),
		box);
}

function updatesPage() {
	const flow = flowOf();
	const refresh = action("Refresh", () => dashboard("updates"), "btn small");
	const status = h("div", {}, updateStatusContent());
	const channelOptions = channels(() => status.replaceChildren(...updateStatusContent(true).filter((child) => child !== null)));
	const link = updateLink();
	return [head("Your Worker", "Updates"), h("div", { class: "stack updates" },
		h("section", { class: "card panel" },
			h("h4", {}, `Running Ownsync ${o.version}`),
			status,
			h("div", { class: "row" }, flow ? h("a", { class: "btn small primary", href: flow }, "Open workflow") : "GitHub → Actions → Update Ownsync",
				refresh.button, newTab(upstream + "/releases", "Release notes")), refresh.error),
		o.updateLinked ? [channelOptions, link] : [link, channelOptions],
		h("p", { class: "quiet" }, "For a manual install, use Run workflow with reporting only turned off. A manual install skips the wait and still checks the signature. Use it to approve storage changes. To stay on this version, disable the workflow in GitHub Actions. ", newTab(upstream + "/blob/release/docs/updating.md", "Update guide")))];
}

const NOTICE = "ownsync-notice-0.1.1";

// A newer Ownsync comes first; otherwise what's new in this one, until dismissed.
function notice() {
	if (o.update || o.updateStatus?.phase === "failed") return h("div", { class: "card notice" }, h("span", { class: "label" }, "Update"),
		h("p", {}, updateSummary()), h("button", { class: "btn small", onclick: () => void dashboard("updates") }, "View updates"));
	if (window.localStorage.getItem(NOTICE)) return null;
	return h("div", { class: "card notice" }, h("span", { class: "label" }, "New"),
		h("p", {}, "Phones can sync notes only now, and skip attachments: Settings → Ownsync → Sync attachments."),
		h("button", { "aria-label": "Dismiss", onclick: (e) => { window.localStorage.setItem(NOTICE, "1"); if (e.target instanceof window.Element) e.target.closest(".notice")?.remove(); } }, "×"));
}

/** @param {Vault} v */
const conflicts = (v) => (v.conflicts > 0 ? h("div", { class: "devrow flag" }, h("span", { class: "ic" }, "!"), h("div", {}, h("div", {}, `${plural(v.conflicts, "note")} ${v.conflicts === 1 ? "has" : "have"} a conflict copy`), h("div", { class: "meta" }, "Search for “(conflict” in Obsidian and keep what you want")), h("span")) : null);
/** @param {Vault} v */
function unidentifiedUpdate(v) {
	const at = v.unidentifiedUpdateAt, key = "ownsync-dismissed-device-update:" + v.id;
	if (!at || at <= Number(window.localStorage.getItem(key) || 0)) return null;
	const row = h("div", { class: "devrow" }, h("span", { class: "ic" }, svg(INFO)),
		h("div", {}, `An older Ownsync device tried to connect on ${new Date(at).toLocaleDateString()} and needs updating. Update Ownsync on all your devices.`),
		h("button", { class: "btn small", onclick: () => {
			window.localStorage.setItem(key, String(Math.max(at, Number(window.localStorage.getItem(key) || 0))));
			row.remove();
		} }, "Dismiss"));
	return row;
}
/** @param {Vault} v */
const deviceCard = (v) => h("section", { class: "card list" },
	v.devices.length ? v.devices.map((d) => deviceRow(d, "", v.id)) : h("div", { class: "devrow" }, h("span", { class: "ic ghost" }), h("div", { class: "meta" }, "No device has reported in yet."), h("span")),
	unidentifiedUpdate(v), conflicts(v));

// What the vault's storage is made of. Old attachment history: what Clean up lists (every period, the current one too).
/** @param {Vault} v @param {Bucket[]} buckets */
function sizeBar(v, buckets) {
	const old = sum(buckets, (b) => b.old + b.deleted), snap = sum(v.snapshots, (s) => s.size), back = v.historyCopies.bytes;
	/** @type {[string, string, number][]} */
	const parts = [["notes", "Notes and current attachments", Math.max(0, v.bytes - old - snap - back)], ["snap", "Snapshots", snap], ["back", "History backup", back], ["old", "Old attachment history", old]];
	// A style property, not a style attribute: the page's content security policy forbids those.
	return [h("div", { class: "split" }, parts.filter((p) => p[2] > 0).map(([c, , b]) => { const i = h("i", { class: c }); i.style.flex = String(b); return i; })),
		h("div", { class: "legend" }, parts.map(([c, label, b]) => h("div", {}, h("span", { class: `sw ${c}` }), label, h("b", {}, size(b)))))];
}

/** @param {string} title @param {number} used @param {number} limit @param {(value: number) => string} fmt @param {string} ctx @param {{v: number}[]} [history] */
function meterTile(title, used, limit, fmt, ctx, history) {
	const pct = Math.min(100, (used / limit) * 100);
	const tile = h("div", { class: `card tile${pct >= 80 ? " high" : ""}` }, h("span", { class: "label" }, title));
	const big = h("div", { class: "big" }, fmt(used), " ", h("small", {}, `of ${fmt(limit)}`));
	if (history) {
		const yesterday = history.at(-2)?.v, today = history.at(-1)?.v ?? 0;
		if (yesterday) {
			const change = Math.round((today / yesterday - 1) * 100);
			big.append(h("span", { class: `delta${change > 0 ? " up" : ""}`, title: "Compared with yesterday" }, `${change > 0 ? "+" : ""}${change}%`));
		}
	}
	tile.append(big, h("div", { class: "ctx" }, ctx));
	if (history) {
		const max = Math.max(1, ...history.map((d) => d.v));
		tile.append(h("div", { class: "bars", title: "The last 14 days" }, history.map((d) => { const b = h("i"); b.style.height = `${Math.max(4, (d.v / max) * 100)}%`; return b; })));
	} else {
		tile.append(h("div", { class: "segs", title: `${pct.toFixed(1)}% used` }, Array.from({ length: 24 }, (_, i) => h("i", { class: i < Math.max(1, Math.round((pct / 100) * 24)) ? "on" : "" }))));
	}
	return tile;
}

// The last 14 days, one value a day, today last; a day with nothing is zero.
/** @param {Overview["usage"]["history"]} history @param {"requests" | "rows"} key */
function days(history, key) {
	const today = Math.floor(Date.now() / 86400000), by = new Map(history.map((d) => [d.day, d[key]]));
	return Array.from({ length: 14 }, (_, i) => ({ v: by.get(today - 13 + i) ?? 0 }));
}

function connectPanel() {
	return h("div", { class: "stack" },
		h("div", { class: "card panel" },
			h("h4", {}, "Add a device"),
			h("ol", { class: "checks" },
				stepItem("now", "Install Ownsync on it", "Settings → Community plugins → Browse"),
				stepItem("later", "Show a code on a synced device", "Settings → Ownsync → Add a device"),
				stepItem("later", "Scan it and compare IDs", "Both show the new device's ID")),
			h("button", { class: "btn wide", onclick: () => void setup(null) }, "Connect another vault")),
		note(LOCK, "This page sees when devices connect and how much is stored. Never a note, a file name or a key."));
}

// --- Clean up: removable history by calendar period, in this browser's time zone (DESIGN.md section 10) ---
/** @type {[string, number][]} */
const VIEWS = [["Month", 1], ["Quarter", 3], ["Half-year", 6], ["Year", 12]];
const monthName = new Intl.DateTimeFormat(undefined, { month: "short" });
const monthYear = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });

// The month, quarter, half-year or year holding `t` here: its start and end (ms), and its name.
/** @param {number} t @param {number} months */
function period(t, months) {
	const d = new Date(t), y = d.getFullYear(), m = d.getMonth() - (d.getMonth() % months);
	const start = new Date(y, m, 1).getTime(), end = new Date(y, m + months, 1).getTime();
	const label = months === 12 ? String(y) : months === 1 ? monthYear.format(start) : `${monthName.format(start)}–${monthName.format(new Date(y, m + months - 1, 1))} ${y}`;
	return { start, end, label };
}

/** @typedef {ReturnType<typeof period> & {old: number, deleted: number}} PeriodRow */
const FAILED = "Couldn't save. Try again.";

// A small yes/no before deleting; `go` throws when it didn't work.
/** @param {string} title @param {string} text @param {string} keep @param {string} yes @param {() => Promise<void>} go */
function confirmDialog(title, text, keep, yes, go) {
	const trigger = pageDocument.activeElement;
	const cancel = h("button", { class: "btn", autofocus: true, onclick: () => dialog.close() }, keep);
	const error = h("div", { role: "alert" });
	const confirm = h("button", { class: "btn danger", onclick: async () => {
		error.textContent = "";
		confirm.disabled = cancel.disabled = true;
		try {
			await go();
			dialog.close();
		} catch (err) {
			confirm.disabled = cancel.disabled = false;
			confirm.focus();
			error.replaceChildren(h("p", { class: "error" }, failure(err)));
		}
	} }, yes);
	/** @type {HTMLDialogElement} */
	const dialog = h("dialog", { class: "card dlg", "aria-labelledby": "confirm-title", "aria-describedby": "confirm-detail" },
		h("h3", { id: "confirm-title" }, title), h("p", { id: "confirm-detail" }, text),
		error, h("div", { class: "row end" }, cancel, confirm));
	dialog.addEventListener("cancel", (e) => { if (confirm.disabled) e.preventDefault(); });
	dialog.addEventListener("close", () => {
		dialog.remove();
		if (trigger?.isConnected && (trigger instanceof window.HTMLElement || trigger instanceof window.SVGElement)) trigger.focus();
		else {
			const heading = app.querySelector("h1");
			heading?.setAttribute("tabindex", "-1");
			heading?.focus();
		}
	});
	dialog.ownerDocument.body.append(dialog);
	dialog.showModal();
}

/** @param {Vault} v */
function deleteVault(v) {
	/** @type {`/api/vaults/${string}/delete`} */
	const path = `/api/vaults/${v.id}/delete`;
	confirmDialog(`Delete ${vaultName(v)}?`,
		"This permanently deletes this vault’s copy and backups from your Worker. Local files stay on your devices. Disconnect any syncing devices before deleting.",
		"Cancel", "Delete vault", async () => {
			const options = await api(`${path}/options`, {});
			await api(path, { response: await usePasskey(options) });
			await dashboard("vaults");
		});
}

// Snapshots or history backup: an Off/On switch for every device of the vault (null: not chosen yet), what's kept,
// and deleting it all. A save or delete that fails says so under the card; the switch goes back.
/**
 * @param {Vault} v
 * @param {keyof Vault["settings"]} key
 * @param {string} title
 * @param {string} detail
 * @param {HTMLElement[] | null} lines
 * @param {string} total
 * @param {{label: string, path: "snapshots" | "history", ask: [string, string, string, string]} | null} del
 */
function settingCard(v, key, title, detail, lines, total, del) {
	let on = v.settings?.[key] ?? null;
	const error = h("p", { class: "error cerr", hidden: true }, FAILED);
	const unset = h("p", { class: "unset" }, "Not chosen yet — each device uses its own setting.");
	const buttons = [false, true].map((value) => h("button", { onclick: () => void set(value) }, value ? "On" : "Off"));
	const paint = () => { buttons.forEach((b, i) => { b.className = on === !!i ? "on" : ""; b.setAttribute("aria-pressed", String(on === !!i)); }); unset.hidden = on !== null; };
	/** @param {boolean} value */
	const set = async (value) => {
		if (value === on) return;
		const was = on;
		on = value;
		error.hidden = true;
		paint();
		try { await api(`/api/vaults/${v.id}/settings`, { [key]: value }); v.settings[key] = value; } catch { on = was; paint(); error.hidden = false; }
	};
	paint();
	const remove = del && h("button", { class: "btn small danger", onclick: () => confirmDialog(...del.ask, async () => {
		try { await api(`/api/vaults/${v.id}/${del.path}/clear`, {}); await dashboard("storage"); }
		catch (e) { error.textContent = e && typeof e === "object" && "message" in e && e.message === "vault moved or frozen" ? "These are kept until the move's cleanup, which removes them." : FAILED; error.hidden = false; }
	}) }, del.label);
	return h("section", { class: "card", id: `card-${key}` },
		h("div", { class: "ch" }, h("div", {}, h("h3", {}, title), h("p", {}, detail)), h("div", { class: "seg", role: "group", "aria-label": title }, buttons)),
		unset, lines, h("div", { class: "cf" }, total, remove), error);
}

/** @param {Icon} icon @param {Content} label @param {string} right */
const line = (icon, label, right) => h("div", { class: "lr" }, svg(icon, 14, 1.8), h("span", {}, label), h("span", { class: "r" }, right));
/** @param {number} t */
const dayOf = (t) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
/** @param {number} t */
const dayLabel = (t) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short" });
/** @param {number} t */
function when(t) {
	const back = Math.round((dayOf(Date.now()) - dayOf(t)) / 86400000), time = new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
	return `${back === 0 ? "Today" : back === 1 ? "Yesterday" : dayLabel(t)}, ${time}`;
}

/** @param {Vault} v @param {number} [deferredCleanup] */
function moveCard(v, deferredCleanup) {
	const move = v.move, error = h("p", { class: "error", hidden: true });
	if (!move) return null;
	/** @param {"gone" | "cancel" | "reclaim"} op @param {string} [id] */
	const action = async (op, id) => {
		try {
			/** @param {"gone" | "cancel" | "reclaim"} op */
			const send = (op) => api(`/api/vaults/${v.id}/move`, { op, generation: move.generation, id });
			let result = await send(op);
			if (op === "cancel" || (op === "gone" && result.waiting?.length === 0)) result = await send("reclaim");
			while (result.more) result = await send("reclaim");
			await dashboard("storage", v.id, result.reclaimAt);
		} catch (e) {
			error.textContent = e && typeof e === "object" && "message" in e && e.message === "daily reserve" ? "Cleanup will fit after the daily reset at midnight UTC." : FAILED;
			error.hidden = false;
		}
	};
	/** @param {string} label @param {() => void | Promise<void>} fn */
	const button = (label, fn) => h("button", { class: "btn small", onclick: fn }, label);
	const children = [];
	if (move.phase === "stage" || move.phase === "frozen")
		children.push(button("Cancel move", () => confirmDialog("Cancel the move?", "Devices can continue using the old vault.", "Keep moving", "Cancel move", () => action("cancel"))));
	const opens = move.phase === "waiting" && !move.waiting.length && move.reclaimAt !== undefined && move.reclaimAt > Date.now() ? new Date(move.reclaimAt).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" }) : null;
	const waitingForCleanup = move.phase === "waiting" && !move.waiting.length && !opens;
	if (waitingForCleanup && deferredCleanup && deferredCleanup === move.reclaimAt) {
		error.textContent = `Cleanup is possible from ${new Date(deferredCleanup).toLocaleDateString(undefined, { day: "numeric", month: "long" })}, 30 days after the move. Until then, your old data stays as a safety net.`;
		error.hidden = false;
	}
	if (move.phase === "cancelled" || waitingForCleanup)
		children.push(button("Finish cleanup", () => action("reclaim")));
	if (move.phase === "waiting") for (const id of move.waiting) {
		const device = v.devices.find(d => d.id === id.slice(0, 8).toUpperCase());
		const short = id.slice(0, 8);
		const unique = move.waiting.filter(other => other.startsWith(short)).length === 1;
		const label = unique && (device?.label || device?.name);
		const name = label ? `${label} (${id})` : id;
		children.push(h("p", {}, name, " ", button("Mark gone", () => confirmDialog("Mark this device gone?", name + " will lose access to its cutover data after cleanup.", "Keep waiting", "Mark gone", () => action("gone", id)))));
	}
	const said = opens ? `Every device has moved. The old data stays as a safety net until ${opens}. Then you can clean it up here.`
		: move.phase === "waiting" && !move.waiting.length ? "Every device has moved. You can clean up the old data now."
		: ({ stage: "Preparing while sync continues.", frozen: "Checking changes before switching.", waiting: "Waiting for devices to finish recovery.", cancelled: "Legacy sync has resumed." })[move.phase];
	return h("section", { class: "card" }, h("div", { class: "ch" }, h("div", {}, h("h3", {}, "Move to the new sync engine"), h("p", {}, said))),
		children.length ? h("div", { class: "cf move-actions" }, ...children) : null, error);
}

/** @param {Vault} v */
function migrationCard(v) {
	return h("section", { class: "card" }, h("h3", {}, "Vault sync migration"),
		h("p", {}, v.migrationNeedsWrites !== undefined ? `Vault setup needs ${count(v.migrationNeedsWrites)} writes. It is paused until the daily limit resets at midnight UTC.` : v.migration === "failedToday" ? "Migration could not complete today. Updated devices wait for migration." :
			"The first updated device will migrate this vault. Older devices will need to update before syncing again."));
}

/** @param {Vault} v @param {Bucket[]} buckets @param {number} [deferredCleanup] */
function storagePage(v, buckets, deferredCleanup) {
	const view = VIEWS.find(([, m]) => m === months)?.[0] ?? "period";
	const current = period(Date.now(), months), periods = new Map([[current.start, { ...current, old: 0, deleted: 0 }]]);
	for (const b of buckets) {
		const p = period(b.at, months);
		const row = periods.get(p.start) ?? { ...p, old: 0, deleted: 0 };
		periods.set(p.start, row);
		row.old += b.old;
		row.deleted += b.deleted;
	}
	const rows = [...periods.values()].sort((a, b) => b.start - a.start);
	/** @type {Set<PeriodRow>} */
	const selected = new Set();
	/** @param {PeriodRow} r */
	const bytes = (r) => r.old + r.deleted;
	const removable = rows.filter((r) => r.end <= current.start && bytes(r)); // only past periods can be removed
	const total = () => sum([...selected], bytes);
	const summary = h("span"), remove = h("button", { class: "btn primary", onclick: () => review(v, rows, selected) });
	const update = () => {
		summary.replaceChildren(h("b", {}, plural(selected.size, "period")), ` selected · ${size(total())}`);
		remove.textContent = `Remove ${size(total())} of history`;
		remove.disabled = !total();
	};
	const list = rows.map((r) => {
		const box = h("input", { type: "checkbox", class: "box", disabled: !removable.includes(r) });
		box.addEventListener("change", () => { if (box.checked) selected.add(r); else selected.delete(r); update(); });
		const parts = [r.old ? `Old attachment versions ${size(r.old)}` : null, r.deleted ? `Deleted attachments ${size(r.deleted)}` : null].filter(Boolean);
		return h("label", { class: `period${r.start === current.start ? " cur" : ""}` }, box,
			h("div", {}, h("b", {}, r.label), r.start === current.start ? h("span", { class: "tag" }, "current") : null, h("p", { class: "quiet" }, parts.join(" · ") || "Nothing to remove")),
			h("span", { class: "size" }, size(bytes(r))));
	});
	update();

	const snaps = v.snapshots, shown = snaps.length > 3 ? 2 : 3;
	const snapLines = snaps.slice(0, shown).map((s) => line(CAMERA, when(s.at), size(s.size)));
	if (snaps.length > 3 && snaps[2]) snapLines.push(line(CAMERA, [dayLabel(snaps[2].at), " ", h("span", { class: "m" }, `and ${snaps.length - 3} more`)], size(sum(snaps.slice(2), (s) => s.size))));
	const copies = v.historyCopies;
	return [head(vaultName(v), "Storage"),
		h("p", { class: "lede" }, h("b", {}, size(v.bytes)), " on your Worker.",
			removable.length ? [" ", h("b", {}, size(sum(removable, bytes))), ` of it is attachment history from ${listed(removable.map((r) => r.label).reverse())} that you can remove.`] : null),
		sizeBar(v, buckets),
	...(v.move ? [moveCard(v, deferredCleanup)] : []),
		...(v.migration === "failedToday" || v.migration === "legacy" ? [migrationCard(v)] : []),
		h("div", { class: "cols" },
			h("section", { class: "card" },
				h("div", { class: "ch col" }, h("div", {}, h("h3", {}, "Clean up"), h("p", {}, "Old versions of attachments and attachments you deleted, by period. Notes and current attachments are never touched.")),
					h("div", { class: "seg", role: "group", "aria-label": "Periods" }, VIEWS.map(([label, m]) => h("button", { class: m === months ? "on" : "", "aria-pressed": String(m === months), onclick: () => { months = m; void dashboard("storage"); } }, label)))),
				h("div", { class: "periods" }, list), // compact rows that scroll inside the card once there are many (months over years)
				h("p", { class: "cnote" }, `The current ${view.toLowerCase()} can be cleaned up once it is over. Past periods only.`),
				h("div", { class: "cf total" }, summary, remove)),
			h("div", { class: "stack" },
				settingCard(v, "snapshots", "Snapshots", "Once a day, an encrypted copy of the whole vault. Kept for 30 days.", snapLines,
					snaps.length ? `${plural(snaps.length, "snapshot")} · ${size(sum(snaps, (s) => s.size))}` : plural(0, "snapshot"),
					snaps.length ? { label: "Delete all", path: "snapshots", ask: ["Delete all snapshots?", "This permanently deletes all vault snapshots from your Worker.", "Cancel", "Delete all snapshots"] } : null),
				settingCard(v, "historyBackup", "History backup", "Encrypted copies of the notes each device edits, kept 30 days.", null,
					`${count(copies.copies)} ${copies.copies === 1 ? "copy" : "copies"}${copies.copies ? ` · ${size(copies.bytes)}` : ""}`,
					copies.copies ? { label: "Delete history backups", path: "history", ask: ["Delete history backups?", "This permanently deletes the history backups on your Worker, the copies from all your devices.", "Keep backups", "Delete backups"] } : null)))];
}

// The review before removing: how much goes, what goes and what stays; Remove waits for the tick.
/** @param {Vault} v @param {PeriodRow[]} rows @param {Set<PeriodRow>} selected */
function review(v, rows, selected) {
	const chosen = rows.filter((r) => selected.has(r)).reverse(), kept = rows.filter((r) => !selected.has(r) && r.old + r.deleted);
	const old = sum(chosen, (r) => r.old), deleted = sum(chosen, (r) => r.deleted);
	/** @param {string} k @param {string} v @param {boolean} [stay] */
	const l = (k, v, stay) => h("div", { class: `l${stay ? " stay" : ""}` }, h("span", {}, stay ? svg(CHECK, 13, 2.2) : null, k), h("span", {}, v));
	const tick = h("input", { type: "checkbox", class: "box" });
	const error = h("p", { class: "error", hidden: true }, FAILED);
	const go = h("button", { class: "btn primary", disabled: true, onclick: async () => {
		go.disabled = true;
		error.hidden = true;
		try {
			// Explicit ranges, all before the current period; the Worker checks that on its own clock, and removes a
			// bounded amount at a time.
			const body = { ranges: chosen.map((r) => [r.start, r.end]), zone: Intl.DateTimeFormat().resolvedOptions().timeZone, months };
			for (let more = true; more;) ({ more } = await api(`/api/vaults/${v.id}/cleanup`, body));
			dialog.remove();
			await dashboard("storage");
		} catch { error.hidden = false; go.disabled = !tick.checked; }
	} }, `Remove ${size(old + deleted)} of history`);
	tick.addEventListener("change", () => { go.disabled = !tick.checked; });
	/** @type {HTMLDialogElement} */
	const dialog = h("dialog", { class: "card dlg review", "aria-label": "Review" },
		h("h3", {}, "Review"),
		h("div", { class: "big" }, size(old + deleted)),
		h("p", { class: "lead" }, `leaves ${vaultName(v)}’s storage, from ${listed(chosen.map((r) => r.label))}.`),
		h("div", { class: "ledger" },
			h("div", { class: "k" }, "Removed"),
			old ? l("Old attachment versions", size(old)) : null,
			deleted ? l("Deleted attachments", size(deleted)) : null,
			h("div", { class: "k" }, "Stays"),
			l("Every note", "as is", true), l("Current attachments", "as is", true),
			kept.map((r) => l(`${r.label} history`, size(r.old + r.deleted), true))),
		h("label", { class: "confirm" }, tick, h("span", {}, "I understand old versions from these periods can’t be brought back.")),
		go, h("button", { class: "btn", onclick: () => dialog.remove() }, "Cancel"), error);
	dialog.addEventListener("close", () => dialog.remove()); // Esc
	dialog.ownerDocument.body.append(dialog);
	dialog.showModal();
}

const PAGES = {
	/** @param {Vault} v @param {Bucket[]} buckets */
	overview: (v, buckets) => {
		const devices = activeDevices(v), sync = lastSync(devices);
		return [head(vaultName(v), "Overview"), notice(),
			h("p", { class: "lede" }, h("b", {}, plural(devices.length, "device")), ". ", sync ? ["Last sync ", h("b", {}, ago(sync)), "."] : "No device has synced yet.", " ", h("b", {}, size(v.bytes)), " on your Worker."),
			sizeBar(v, buckets), deviceCard(v)];
	},
	/** @param {Vault} v */
	devices: (v) => [head(vaultName(v), "Devices"), h("div", { class: "cols" }, deviceCard(v), connectPanel())],
	storage: storagePage,
	vaults: () => {
		const devices = sum(o.vaults, (v) => activeDevices(v).length);
		return [head("Your Worker", "All vaults"),
			h("p", { class: "lede" }, o.vaults.length
				? [h("b", {}, plural(o.vaults.length, "vault")), " across ", h("b", {}, plural(devices, "device")), ". ", o.lastSync ? ["Last sync ", h("b", {}, ago(o.lastSync)), "."] : "No device has synced yet."]
				: ["No vaults yet. ", h("b", {}, "Connect your first one"), "."]),
			h("div", { class: "cols" },
				h("section", { class: "card list" }, o.vaults.length ? o.vaults.map((v) => {
					const title = h("div", { class: "name named", title: "Click to rename" }, vaultName(v));
					title.addEventListener("click", () => rename(title, v.label, v.name || "e.g. Personal", `/api/vaults/${v.id}/label`));
					return h("div", { class: "devrow" }, h("span", { class: "ic" }, svg(DISK, 16, 1.75)),
						h("div", {}, title, h("div", { class: "meta" }, [plural(activeDevices(v).length, "device"), size(v.bytes), v.lastActivity ? `changed ${ago(v.lastActivity)}` : null].filter(Boolean).join(" · "))),
						h("div", { class: "state" }, h("button", { class: "btn small", onclick: () => void dashboard("overview", v.id) }, "Open"), " ",
							h("button", { class: "btn small danger", "aria-label": `Delete vault ${vaultName(v)}`, onclick: () => deleteVault(v) }, "Delete vault")));
				}) : h("div", { class: "empty" }, h("p", { class: "quiet" }, "No vaults yet. Press Connect another vault to connect your first."))),
				connectPanel())];
	},
	usage: () => {
		const { usage, limits } = o;
		return [head("Your Worker", "Usage"),
			h("div", { class: "tiles" },
				meterTile("Storage", usage.bytes, limits.storageBytes, size, "Cloudflare free plan, all vaults together."),
				meterTile("Requests today", usage.requestsToday, limits.requestsPerDay, count, "Resets at midnight UTC.", days(usage.history ?? [], "requests")),
				meterTile("Rows written today", usage.rowsWrittenToday, limits.rowsWrittenPerDay, count, "Roughly one per saved edit.", days(usage.history ?? [], "rows"))),
			h("p", { class: "quiet" }, "Workers Free plan · ", h("a", { href: "https://github.com/humanglitch191/ownsync/blob/main/docs/cost-and-limits.md" }, "what Paid adds"))];
	},
	updates: updatesPage,
	passkeys: () => {
		const add = action("Add a passkey", async () => {
			const options = await api("/api/passkeys/add/options", {});
			await api("/api/passkeys/add", { response: await createPasskey(options) });
			await dashboard("passkeys");
		}, "btn");
		return [head("Your Worker", "Passkeys"),
			h("p", { class: "lede" }, h("b", {}, plural(o.passkeys.length, "passkey")), " can sign in here."),
			h("div", { class: "passkeys" },
				h("section", { class: "card list" }, o.passkeys.map((p) => {
					const remove = action("Remove", async () => {
						const options = await api("/api/passkeys/remove/options", {});
						await api("/api/passkeys/remove", { id: p.id, response: await usePasskey(options) });
						await dashboard("passkeys");
					}, "btn small danger");
					return h("div", { class: "devrow" }, h("span", { class: "ic" }, svg(KEY, 16, 1.75)), h("div", {}, h("div", {}, p.current ? "This one" : "Passkey"), h("div", { class: "meta" }, `Added ${ago(p.created)}`)), o.passkeys.length > 1 ? h("div", {}, remove.button, remove.error) : h("span"));
				})),
				h("div", { class: "row actions" }, add.button), add.error,
				h("p", { class: "quiet" }, "Lost every passkey? Set a new SETUP_KEY in your Cloudflare dashboard and use it here: that replaces all passkeys."))];
	},
};

// Obsidian's "Add another vault" opens /#connect: straight into the steps, once signed in. Its "Clean up storage…"
// (/#cleanup/<vault>) and "Snapshots and history backup" (/#settings/<vault>) open that vault's Storage page.
let pending = /^#(connect|updates|(?:cleanup|settings)\/[0-9a-f]{32})$/.exec(window.location.hash)?.[1] ?? null;
if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
async function home() {
	if (!pending) return dashboard();
	try { await api("/api/overview"); } catch (err) { return showFailure(err); }
	const start = pending;
	pending = null;
	const [page, id] = start.split("/");
	return page === "connect" ? setup(null) : page === "updates" ? dashboard(page) : dashboard("storage", id);
}

if (!window.PublicKeyCredential) show(h("main", { class: "welcome" }, brand(), h("p", { class: "error" }, "This browser doesn't support passkeys. Open this page in a current Safari, Chrome, Edge or Firefox.")));
else void home();
