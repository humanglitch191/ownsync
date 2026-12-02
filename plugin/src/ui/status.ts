import { Modal, Setting, setIcon, type App } from "obsidian";
import { formatResult, isOfflineError, shown, type Result } from "./flow";
import { emptyBody } from "./listModal";

export type ConnectionState =
	| "synced"
	| "connecting"
	| "catching up"
	| "offline"
	| "daily limit"
	| "full"
	| "update needed"
	| "needs owner code"
	| "unauthorized"
	| "removed"
	| "deleted"
	| "frozen";

export type WaitingReason =
	| "sending"
	| "offline"
	| "refused"
	| "unsupported name"
	| "too large"
	| "too large for this device"
	| "no room on this device"
	| "storage full on this device"
	| "can't be read"
	| "can't be opened";

export type OpenTarget = "clashes" | "unsavedOffers" | "missingFiles";

export interface WaitingItem {
	id: string;
	name: string;
	sinceLabel: string;
	reason: WaitingReason;
	detail?: string;
}

export interface OldDeviceInfo {
	name: string;
	lastSeenLabel: string;
}

export interface DeviceInfo {
	id: string;
	name: string;
	here: boolean;
	editing?: string;
}

export interface SyncStatusState {
	localSaveFailed?:boolean;
	connection: ConnectionState;
	resetLabel?: string;
	waiting: WaitingItem[];
	unsavedOffers: number;
	missingFiles: number;
	oldDevices: OldDeviceInfo[];
	devices: DeviceInfo[];
}

export interface StatusCallbacks {
	open: (what: OpenTarget) => void;
	retryNow: () => Promise<unknown>;
	copyDetails: () => Promise<unknown>;
	fetch: (id: string) => Promise<Result>;
	onOpenPanel?: () => void;
}

export interface WaitingRow {
	id: string;
	name: string;
	sinceLabel: string;
	why: string;
	todo: string;
	canDownload: boolean;
}

export interface StatusSummary {
	valid: boolean;
	connection: ConnectionState | "unknown";
	icon: string;
	shortText: string;
	headline: string;
	explanation: string;
	actionHint?: string;
	canRetry: boolean;
	waiting: WaitingRow[];
	actionLinks: { target: OpenTarget; label: string }[];
	oldDevices: OldDeviceInfo[];
	devicesHere: DeviceInfo[];
}

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const count = (n: number, one: string, many: string) => n === 1 ? `1 ${one}` : `${n} ${many}`;

const CONNECTIONS: Record<ConnectionState, {
	short: string;
	icon: string;
	text: string;
	waiting?: string;
	tail?: "none" | "update" | "removed" | "deleted";
	hint?: string;
}> = {
	synced: {
		short: "Synced",
		icon: "check-circle",
		text: "Everything is up to date.",
		tail: "none",
	},
	connecting: {
		short: "Connecting…",
		icon: "refresh-cw",
		text: "Connecting to your sync server. Your notes stay on this device.",
		waiting: "Connecting to your sync server. Your waiting changes stay on this device until they finish syncing.",
		tail: "none",
	},
	"catching up": {
		short: "Catching up…",
		icon: "refresh-cw",
		text: "Catching up with changes from your other devices.",
		waiting: "Catching up with changes from your other devices. Your waiting changes stay on this device until they finish syncing.",
		tail: "none",
	},
	offline: {
		short: "Offline",
		icon: "wifi-off",
		text: "This device is offline. Your notes stay on this device and will sync when you are back online.",
		waiting: "This device is offline. Your waiting changes stay on this device and haven't synced to your other devices yet.",
		tail: "none",
		hint: "Check your internet connection, then click Try now.",
	},
	"daily limit": {
		short: "Daily limit reached",
		icon: "pause-circle",
		text: "Your sync server has used up today's free allowance. Sync resumes by itself when it resets.",
	},
	full: {
		short: "Vault storage full",
		icon: "alert-circle",
		text: "New changes can't be saved to the server until there is room.",
	},
	"update needed": {
		short: "Update needed",
		icon: "download",
		text: "This version of Ownsync is too old to sync with your vault.",
		tail: "update",
		hint: "Update the Ownsync plugin on this device to resume syncing.",
	},
	"needs owner code": {
		short: "Needs owner code",
		icon: "alert-circle",
		text: "The owner code for this vault was already used or has expired, so setup couldn't finish.",
		hint: "Leave this vault in Ownsync settings, then connect again with a new owner code from your Ownsync dashboard.",
	},
	unauthorized: {
		short: "Not authorized",
		icon: "alert-circle",
		text: "This device couldn't sign in. Ownsync keeps trying. If it doesn't clear up, pair it again from a device that syncs.",
	},
	removed: {
		short: "Device removed",
		icon: "alert-circle",
		text: "This device was removed from the vault, so sync has stopped here.",
		tail: "removed",
		hint: "To sync this device again, leave this vault in Ownsync settings and pair it from a syncing device.",
	},
	deleted: {
		short: "Vault deleted",
		icon: "alert-circle",
		text: "This vault was deleted from the sync server, so sync stopped on every device.",
		tail: "deleted",
		hint: "Leave this vault in Ownsync settings, or set up sync again.",
	},
	frozen: {
		short: "Sync paused",
		icon: "pause-circle",
		text: "Two conflicting changes were made to this vault's device list, so sync is paused until you choose which one to keep.",
		hint: "Choose which device list to keep in Ownsync settings to resume syncing.",
	},
};

const REASONS: Record<WaitingReason, {
	why: string;
	todo: string;
	retryTodo?: string;
	kind?: "problem" | "fetch";
}> = {
	sending: {
		why: "Sending now.",
		todo: "Wait a moment — this happens automatically.",
	},
	offline: {
		why: "Waiting until this device is back online.",
		retryTodo: "Check your internet connection, then click Try now.",
		todo: "Check your internet connection. It will sync once sync can resume.",
	},
	refused: {
		why: "The sync server refused this file.",
		retryTodo: "Click Try now. If it keeps happening, the details can help when asking for support.",
		todo: "If it keeps happening, the details can help when asking for support.",
		kind: "problem",
	},
    "unsupported name": {
        why: "This name cannot sync. The file stays on this device.",
        todo: "Rename the file or folder to sync it.",
        kind: "problem",
    },
	"too large": {
		why: "This file is too large to sync.",
		todo: "Make the file smaller or move it out of the vault.",
		kind: "problem",
	},
	"too large for this device": {
		why: "This file is too large for this device.",
		todo: "Raise the limit or switch attachments on in Settings → Ownsync to get it.",
		kind: "fetch",
	},
	"no room on this device": {
		why: "There's no room for this file on this device.",
		todo: "Free up space on this device, then download it.",
		kind: "fetch",
	},
	"storage full on this device": {
		why: "This device doesn't have enough free storage for this file.",
		retryTodo: "Free up space on this device, then click Try now.",
		todo: "Free up space on this device so sync can finish saving it.",
		kind: "problem",
	},
	"can't be read": {
		why: "This file couldn't be read on this device.",
		retryTodo: "Check that the file still exists and isn't locked by another app, then click Try now.",
		todo: "Check that the file still exists and isn't locked by another app.",
		kind: "problem",
	},
	"can't be opened": {
		why: "This file couldn't be opened on this device.",
		retryTodo: "Check that no other app is locking the file and Obsidian has permission to write it, then click Try now.",
		todo: "Check that no other app is locking the file and Obsidian has permission to write it.",
		kind: "problem",
	},
};

export function summarizeStatus(raw: unknown, isPhone = false): StatusSummary {
	const invalid: StatusSummary = {
		valid: false,
		connection: "unknown",
		icon: "more-horizontal",
		shortText: "Checking…",
		headline: "Checking…",
		explanation: "Checking sync status. Your notes stay on this device.",
		canRetry: false,
		waiting: [],
		actionLinks: [],
		oldDevices: [],
		devicesHere: [],
	};
	const state = raw as Partial<SyncStatusState> | null | undefined;
	if (!state || typeof state !== "object" || typeof state.connection !== "string" || !own(CONNECTIONS, state.connection)) {
		return invalid;
	}
	const s = state as SyncStatusState;
	for (const w of s.waiting) {
		if (!own(REASONS, w.reason)) return invalid;
	}
	const { oldDevices, waiting } = s;
	const devicesHere = s.devices
		.filter(d => d.here)
		.map(d => ({ id: d.id, name: d.name, here: true, editing: d.editing || undefined }));

	const conn = s.connection;
	const canRetry = conn === "offline" || conn === "connecting" ||
		((conn === "synced" || conn === "catching up") && waiting.some(w => REASONS[w.reason].retryTodo !== undefined));
	const tap = (txt: string) => isPhone ? txt.replace(/Click/g, "Tap").replace(/click/g, "tap") : txt;
	const problem: WaitingRow[] = [], fetchRows: WaitingRow[] = [], pending: WaitingRow[] = [];
	for (const w of waiting) {
		const r = REASONS[w.reason];
		const row: WaitingRow = {
			id: w.id,
			name: w.name,
			sinceLabel: w.sinceLabel,
			why: w.detail ?? r.why,
			todo: w.detail ? "" : tap(canRetry && r.retryTodo ? r.retryTodo : r.todo),
			canDownload: w.reason === "no room on this device",
		};
		(r.kind === "problem" ? problem : r.kind === "fetch" ? fetchRows : pending).push(row);
	}

	const meta = CONNECTIONS[conn];
	const hasPending = pending.length > 0;
	const hasUnsaved = hasPending || problem.length > 0;
	const totalNeeds = problem.length + s.unsavedOffers + s.missingFiles + oldDevices.length;
	const needs = [
		problem.length && count(problem.length, "file needs you", "files need you"),
		s.unsavedOffers && count(s.unsavedOffers, "note has unsaved typing", "notes have unsaved typing"),
		s.missingFiles && count(s.missingFiles, "missing file", "missing files"),
		oldDevices.length && count(oldDevices.length, "device needs an update", "devices need an update"),
	].filter(Boolean) as string[];

	const baseShort = hasPending
		? (conn === "synced"
			? count(pending.length, "change not saved yet", "changes not saved yet")
			: `${meta.short}, ${count(pending.length, "change not saved yet", "changes not saved yet")}`)
		: meta.short;
	const shortText = `${baseShort}${
		!needs.length ? "" : needs.length === 1 ? `, ${needs[0]}` : `, ${count(totalNeeds, "thing needs you", "things need you")}`
	}${fetchRows.length ? `, ${count(fetchRows.length, "file not downloaded", "files not downloaded")}` : ""}`;

	const unsavedTail = " Your waiting changes stay on this device and haven't synced to other devices yet.";
	const reset = s.resetLabel ? shown(s.resetLabel).trim() : "";
	const explanation = conn === "synced" ? (
		!hasUnsaved && !totalNeeds && !fetchRows.length ? meta.text
		: hasPending ? (
			totalNeeds
				? "Sync is still saving your waiting changes, and the items below need your attention."
				: "Sync is still saving your waiting changes."
		)
		: totalNeeds ? "Everything else is up to date. The items below need your attention."
		: `Everything else is up to date. ${
			fetchRows.length === 1 ? "The file below is kept on your sync server and wasn't" : "The files below are kept on your sync server and weren't"
		} downloaded to this device.`
	) : (
		(conn === "daily limit" && reset
			? `Your sync server has used up today's free allowance. Sync resumes by itself at ${reset}.`
			: hasUnsaved && meta.waiting ? meta.waiting : meta.text) +
		(meta.tail === "none" ? ""
		: meta.tail === "update" ? (
			hasUnsaved
				? " Changes you made stay on this device and haven't synced to other devices yet."
				: " Nothing is lost — your notes and changes stay on this device."
		)
		: meta.tail === "removed" ? (hasUnsaved ? unsavedTail : " Nothing is lost — the notes already on this device stay here.")
		: meta.tail === "deleted" ? (
			hasUnsaved
				? " Waiting changes stay on this device and haven't synced anywhere else."
				: " The notes already on this device stay here."
		)
		: (hasUnsaved ? unsavedTail : " Nothing is lost — your notes stay on this device."))
	);

	const actionLinks: StatusSummary["actionLinks"] = [];
	if (s.unsavedOffers) {
		actionLinks.push({ target: "unsavedOffers", label: `${count(s.unsavedOffers, "note has unsaved typing", "notes have unsaved typing")} — review` });
	}
	if (s.missingFiles) actionLinks.push({ target: "missingFiles", label: `${count(s.missingFiles, "missing file", "missing files")} — review` });

	const icon = conn !== "synced" ? meta.icon
		: problem.length || s.unsavedOffers || s.missingFiles ? "alert-circle"
		: oldDevices.length ? "download"
		: hasPending ? "refresh-cw"
		: "check-circle";
	const headline = conn === "synced" && (hasPending || totalNeeds || fetchRows.length) ? shortText : meta.short;
	const named=fetchRows.filter(w=>w.name || w.canDownload), unnamed=fetchRows.length-named.length;
	if(unnamed)named.push({id:'',name:count(unnamed,'file from another device is','files from other devices are')+' too large for this device.',
		sinceLabel:'',why:REASONS['too large for this device'].todo.replace('get it.',unnamed===1?'get it.':'get them.'),todo:'',canDownload:false});
	return {
		valid: true,
		connection: conn,
		icon:s.localSaveFailed?"alert-circle":icon,
		shortText:s.localSaveFailed?"Changes could not be saved":shortText,
		headline:s.localSaveFailed?"Changes could not be saved":headline,
		explanation:s.localSaveFailed?"Ownsync could not save changes on this device. Keep this vault open while you restore access to local storage.":explanation,
		actionHint: meta.hint && tap(meta.hint),
		canRetry,
		waiting: [...problem, ...named, ...pending],
		actionLinks,
		oldDevices,
		devicesHere,
	};
}

export class StatusFlow {
	busy = false;
	message = "";
	limit = 50;
	summary: StatusSummary = summarizeStatus(undefined);
	redraw?: () => void;
	private barEl?: HTMLElement;
	private onBarOpen?: () => void;

	constructor(readonly callbacks: StatusCallbacks, private readonly tell: (msg: string) => void, private readonly isPhone = false) {}

	mountBar(el: HTMLElement, onOpen = () => this.callbacks.onOpenPanel?.()) {
		this.barEl = el;
		this.onBarOpen = onOpen;
		renderStatusBar(el, this.summary, onOpen);
	}

	update(raw: unknown) {
		this.summary = summarizeStatus(raw, this.isPhone);
		if (this.summary.waiting.length <= 50) this.limit = 50;
		if (this.barEl && this.onBarOpen) renderStatusBar(this.barEl, this.summary, this.onBarOpen);
		this.redraw?.();
	}

	async run(op: () => Promise<unknown>, okMsg: string, failMsg?: string) {
		if (this.busy) return;
		this.busy = true;
		this.message = "";
		this.redraw?.();
		let res: unknown;
		try {
			res = await op();
		} catch (e) {
			res = isOfflineError(e) ? "offline" : false;
		}
		this.busy = false;
		if (failMsg) {
			const okObj = typeof res === "object" && res !== null && (res as { ok?: unknown }).ok === true;
			this.message = res === true || res === undefined || okObj ? okMsg : failMsg;
		} else {
			this.message = formatResult(res, okMsg);
		}
		if (this.redraw) this.redraw();
		else this.tell(this.message);
	}

	showMore() {
		this.limit += 50;
		this.redraw?.();
	}

	close() {
		this.redraw = undefined;
		this.message = "";
	}
}

export function renderStatusBar(el: HTMLElement, summary: StatusSummary, onOpen: () => void) {
	el.empty();
	const btn = el.createEl("button", {
		attr: { type: "button", "aria-label": `Ownsync: ${summary.shortText}`, "data-status": summary.connection },
	});
	setIcon(btn.createSpan(), summary.icon);
	btn.createSpan({ text: summary.shortText });
	btn.addEventListener("click", onOpen);
}

export class StatusModal extends Modal {
	private statusEl!: HTMLElement;
	private bodyEl!: HTMLElement;

	constructor(app: App, private readonly flow: StatusFlow) {
		super(app);
	}

	onOpen() {
		this.flow.redraw = () => this.draw();
		this.contentEl.empty();
		this.titleEl.setText("Ownsync status");
		this.statusEl = this.contentEl.createEl("p", { attr: { role: "status" }, cls: "ownsync-status" });
		this.bodyEl = this.contentEl.createDiv();
		this.draw();
	}

	onClose() {
		this.flow.close();
	}

	private draw() {
		const { flow, bodyEl } = this, { summary } = flow;
		this.statusEl.setText(flow.busy ? "Working…" : flow.message);
		emptyBody(bodyEl, () => {
			const head = new Setting(bodyEl)
				.setDesc(summary.explanation + (summary.actionHint ? " " + summary.actionHint : ""));
			setIcon(head.nameEl.createSpan(), summary.icon);
			head.nameEl.createSpan({ text: " " + summary.headline });
			if (summary.canRetry) {
				head.addButton(b => b
					.setButtonText("Try now")
					.setCta()
					.setDisabled(flow.busy)
					.onClick(() => void flow.run(flow.callbacks.retryNow, "Sync check requested.", "Couldn't try again right now.")));
			}
			head.addButton(b => b.setButtonText("Review clashes").onClick(() => flow.callbacks.open("clashes")));
			head.addButton(b => b
				.setButtonText("Copy details")
				.setDisabled(flow.busy)
				.onClick(() => void flow.run(flow.callbacks.copyDetails, "Details copied.", "Couldn't copy details right now.")));
			if (summary.actionLinks.length) {
				new Setting(bodyEl).setName("Needs your attention").setHeading();
				for (const l of summary.actionLinks) {
					new Setting(bodyEl)
						.setName(l.label)
						.addButton(b => b.setButtonText("Open").onClick(() => flow.callbacks.open(l.target)));
				}
			}
			if (summary.waiting.length) {
				new Setting(bodyEl).setName(`Waiting to sync (${summary.waiting.length})`).setHeading();
				for (const w of summary.waiting.slice(0, flow.limit)) {
					const row = new Setting(bodyEl)
						.setName(shown(w.name))
						.setDesc(`${shown(w.sinceLabel) ? shown(w.sinceLabel) + " · " : ""}${w.why} ${w.todo}`);
					if (w.canDownload) {
						row.addButton(b => b
							.setButtonText("Download")
							.setDisabled(flow.busy)
							.onClick(() => void flow.run(() => flow.callbacks.fetch(w.id), "Downloaded.")));
					}
				}
				if (summary.waiting.length > flow.limit) {
					new Setting(bodyEl).addButton(b => b
						.setButtonText(`Show more (${summary.waiting.length - flow.limit} more)`)
						.onClick(() => flow.showMore()));
				}
			}
			if (summary.oldDevices.length) {
				new Setting(bodyEl).setName("Devices needing an update").setHeading();
				for (const d of summary.oldDevices) {
					new Setting(bodyEl)
						.setName(shown(d.name))
						.setDesc(`Needs the update; it shows 'offline' until then${d.lastSeenLabel ? " · Last seen " + shown(d.lastSeenLabel) : ""}`);
				}
			}
			new Setting(bodyEl).setName("Devices").setHeading();
			if (!summary.devicesHere.length) {
				bodyEl.createEl("p", { text: "No devices here right now.", cls: "setting-item-description" });
			}
			for (const d of summary.devicesHere) {
				new Setting(bodyEl).setName(shown(d.name)).setDesc(d.editing ? `Editing ${shown(d.editing)}` : "");
			}
		});
	}
}
