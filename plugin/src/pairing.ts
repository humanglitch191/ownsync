// Pairing a new device: the existing device seals the vault key, with its newest membership record's hash and
// its own ID, under a one-time 16-byte code, leaves it in the Worker's single-use mailbox (2 minutes), and shows
// a QR code / link with the server, vault ID and code. A button requests another code. The link never contains the vault key; the Worker never
// sees the code. The new device then adds itself to the membership log (keys.ts).

import { type App, Modal, Setting, requestUrl } from "obsidian";
import { say } from "./notice";
import { hex, openFromPairing, pairingRoom, randomBytes, sealForPairing, unhex, unpackPairing } from "../../protocol/ownsync";
import type { VaultKeys } from "./keys";
import { shortId } from "./keys";
import { parsePairLink, trimHost } from "./links";

export interface PairingPreferences { attachments: boolean; name: string; }

export interface PairingHost {
	app: App;
	settings: { host: string; vaultId: string };
	session: { keys: VaultKeys } | null;
	hasKey(): boolean;
	setUp(host: string, vaultId: string, ring: Map<number, Uint8Array>, init?: (keys: VaultKeys) => Promise<void>, pin?: VaultKeys["state"]["pin"], ownerCode?: string, preferences?: PairingPreferences): Promise<void>;
	createVault(host: string, ownerCode: string): Promise<void>;
	/** Whether this device syncs attachments too, or notes only. */
	attachments: boolean;
	setAttachments(on: boolean): Promise<void>;
	/** This device's name, given while pairing. */
	deviceName: string;
	/** Names the devices gave themselves, by short ID, as the Worker last reported them. */
	deviceNames: Map<string, string>;
	refreshNames(): Promise<boolean>;
}

// A phone's camera opens web links, not obsidian:// ones, so the QR code goes through the server's own
// add-device page. The pairing code stays in the part after "#", which the browser never sends to a server.
const pairPage = (link: string) => {
	const p = new URL(link).searchParams;
	return `${p.get("host")}/add-device/#${new URLSearchParams({ vaultId: p.get("vaultId")!, code: p.get("code")! })}`;
};
const toArrayBuffer = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

async function createPairingLink(host: PairingHost, renewal = false): Promise<string | null> {
	const server = trimHost(host.settings.host);
	const vaultId = host.settings.vaultId, keys = host.session?.keys;
	const payload = keys?.pairingPayload(renewal);
	if (!server || !payload) return null;
	const code = randomBytes(16);
	const res = await requestUrl({
		url: `${server}/pair/${await pairingRoom(code)}`,
		method: "PUT",
		body: toArrayBuffer(await sealForPairing(code, payload)),
		throw: false,
	});
	if (res.status !== 204) throw new Error(`pairing upload failed (${res.status})`);
	if (host.session?.keys !== keys || trimHost(host.settings.host) !== server || host.settings.vaultId !== vaultId) return null;
	return `obsidian://ownsync-pair?${new URLSearchParams({ host: server, vaultId, code: hex(code) })}`;
}

export async function showPairingCode(host: PairingHost): Promise<void> {
	try {
		const link = await createPairingLink(host);
		if (!link) return void say("Wait until Ownsync shows synced, then try again.", 7000);
		new PairDeviceModal(host, link).open();
	} catch (err) {
		say(`Could not start pairing: ${String(err)}`, 8000);
	}
}

// New device. Any web page can open an obsidian:// link, so nothing changes without the user's confirmation.
export async function handlePairLink(host: PairingHost, params: Record<string, string>): Promise<boolean> {
	const link = parsePairLink(params);
	if (!link) {
		say("This pairing link is incomplete or uses an insecure Worker address. Show a new code on your other device.", 8000);
		return false;
	}
	const { host: server, vaultId, code: codeHex } = link;
	// A device that already syncs takes no pairing link, not even one for its own vault: a link from anywhere could
	// otherwise replace its keys with ones someone else holds. To pair it again, leave the vault first.
	if (host.hasKey()) {
		say("This device already syncs a vault, so the pairing link was ignored. To pair it again, use Settings → Ownsync → Leave this vault first.", 12000);
		return false;
	}
	let attachments = host.attachments, name = "";
	const ok = await confirm(host.app, "Pair this device?", (el) => {
		el.createEl("p", { cls: "ownsync-server", text: `Worker: ${server}` });
		el.createEl("p", { cls: "ownsync-lead", text: "This vault's notes will be encrypted and synced through that Worker. Only continue if you got this code just now, from your own device or from the person whose vault this is." });
		new Setting(el)
			.setName("Device name")
			.setDesc("How your other devices show this one. For example: Anna's iPhone 17 Pro.")
			.addText((t) => t.setPlaceholder(host.deviceName).onChange((v) => (name = v)));
		attachmentsToggle(el, attachments, (on) => (attachments = on));
	});
	if (!ok) {
		say("Pairing cancelled. Nothing changed.", 6000);
		return false;
	}

	const code = unhex(codeHex);
	const res = await requestUrl({ url: `${server}/pair/${await pairingRoom(code)}`, method: "GET", throw: false });
	if (res.status === 410) {
		say("Someone else already used this pairing code, so they may hold the vault key. On a device that syncs, open Settings → Ownsync → Recovery key and press Replace (or Set up): the vault then gets a new key they don't have.", 20000);
		return false;
	}
	if (res.status !== 200) {
		say("This pairing code has run out. Choose New code on your other device, then scan it.", 10000);
		return false;
	}
	let p: ReturnType<typeof unpackPairing>;
	try {
		p = unpackPairing(await openFromPairing(code, new Uint8Array(res.arrayBuffer)));
	} catch {
		say("Pairing failed: the Worker returned something this code can't open. Both devices need the same Ownsync version.", 8000);
		return false;
	}
	try {
		await host.setUp(server, vaultId, new Map([[p.epoch, p.vmk]]), undefined,
			{ number: p.number, hash: p.hash, pairedBy: p.pairerId }, undefined, { attachments, name });
	} catch (err) {
		say(`Pairing failed: ${err instanceof Error ? err.message : String(err)}`, 8000);
		return false;
	}
	const me = host.session?.keys.me.id;
	say(`Paired and syncing.${me ? ` This device's ID is ${shortId(me)}: check that your other device shows the same.` : ""}`, 15000);
	return true;
}

/** "Sync attachments too": asked whenever a device starts syncing a vault, and changeable in Settings later. */
export function attachmentsToggle(el: HTMLElement, on: boolean, set: (on: boolean) => void): void {
	new Setting(el)
		.setName("Sync attachments too")
		.setDesc("Images, PDFs and other files, up to 20 MB each. Off: this device syncs notes only, and leaves attachments on your other devices alone.")
		.addToggle((t) => t.setValue(on).onChange(set));
}

function confirm(app: App, title: string, body: (el: HTMLElement) => void): Promise<boolean> {
	return new Promise((resolve) => {
		const modal = new Modal(app);
		let answer = false;
		modal.modalEl.addClass("ownsync-setup");
		modal.titleEl.setText(title);
		body(modal.contentEl);
		const buttons = modal.contentEl.createDiv({ cls: "modal-button-container" });
		buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => modal.close());
		buttons.createEl("button", { text: "Pair", cls: "mod-cta" }).addEventListener("click", () => { answer = true; modal.close(); });
		modal.onClose = () => resolve(answer);
		modal.open();
	});
}

const CODE_MS = 2 * 60 * 1000;

class PairDeviceModal extends Modal {
	private known: Set<string>;
	private expires = Date.now() + CODE_MS;
	private readonly keys: VaultKeys;

	constructor(private readonly host: PairingHost, private link: string) {
		super(host.app);
		this.keys = host.session!.keys;
		this.known = new Set(this.members());
		this.modalEl.addClass("ownsync-setup");
	}

	private members(): string[] {
		return (this.keys.state.head?.members ?? []).filter(m => hex(m.pairedBy) === hex(this.keys.me.id)).map(m => hex(m.id));
	}

	onOpen(): void {
		this.keys.addEventListener("membership", this.showJoin);
		void this.showCode();
	}

	onClose(): void {
		this.keys.removeEventListener("membership", this.showJoin);
		this.contentEl.empty();
	}

	private async showCode(): Promise<void> {
		this.titleEl.setText("Add a device");
		const el = this.contentEl;
		el.empty();
		el.createEl("p", { cls: "ownsync-lead", text: "Scan this code with the new device's camera, or copy the link and open it there." });
		const qr = el.createDiv({ cls: "ownsync-qr" });
		const canvas = qr.createEl("canvas");
		canvas.setAttr("aria-label", "One-time pairing code");
		const QRCode = await import("qrcode");
		void QRCode.toCanvas(canvas, pairPage(this.link), { width: 220, margin: 2 }).catch(() => canvas.replaceWith(createEl("p", { text: "Could not draw the QR code; use the link instead." })));
		const copy = el.createDiv({ cls: "ownsync-center" }).createEl("button", { text: "Copy link", cls: "mod-cta" });
		copy.addEventListener("click", () => {
			void navigator.clipboard.writeText(this.link).then(() => {
				copy.setText("Copied");
			}, () => say("Failed to copy the pairing link.", 6000));
		});
		this.newCodeButton(el);
		el.createEl("p", { cls: "ownsync-quiet", text: "Ownsync not on the new device yet? Scanning shows how to install it." });
		el.createEl("p", { cls: "ownsync-quiet", text: "Anyone who uses this code before your device does gets your notes. Don't share or screenshot it." });
	}

	private newCodeButton(el: HTMLElement) {
		const button = el.createEl("button", { text: "New code" });
		const renew = async () => {
			if (this.host.session?.keys !== this.keys) return this.close();
			if (Date.now() < this.expires) return void say("This code is still valid. Use it before it expires.");
			button.disabled = true;
			try {
				const link = await createPairingLink(this.host, true);
				if (!link) throw Error("Wait until Ownsync shows synced.");
				this.link = link;
				this.expires = Date.now() + CODE_MS;
				this.known = new Set(this.members());
				await this.showCode();
			} catch (err) { say(String(err), 6000); }
			finally { button.disabled = false; }
		};
		button.addEventListener("click", () => { void renew(); });
	}

	private showJoin = () => {
		const joined = this.members().find(id => !this.known.has(id));
		if (!joined) return;
		const id = shortId(unhex(joined));
		const el = this.contentEl;
		this.expires = 0;
		this.known.add(joined);
		el.empty();
		this.titleEl.setText("A new device joined");
		el.createEl("p", { text: "This code was used. Check that the new device shows the same ID." });
		el.createDiv({ cls: "ownsync-id", text: id });
		el.createEl("p", { text: "If the ID differs, remove the unfamiliar device in Settings → Ownsync → Devices." });
		this.newCodeButton(el);
		el.createEl("button", { text: "Done", cls: "mod-cta" }).addEventListener("click", () => this.close());
	};
}
