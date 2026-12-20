import { Setting, setIcon } from "obsidian";
import { formatResult, isOfflineError, shown, type Result } from "./flow";
import { emptyBody, FlowModal } from "./listModal";
import type { UpgradeProgress } from "../engine/client/upgrade";
import type { UpdateView } from "./updates";

export type ConnectionState = keyof typeof CONNECTIONS;
export type WaitingReason = keyof typeof REASONS;

type OpenTarget = "clashes" | "unsavedOffers" | "missingFiles";

export interface WaitingItem {
	id: string;
	name: string;
	sinceLabel: string;
	reason: WaitingReason;
	detail?: string;
}

interface OldDeviceInfo {
	name: string;
	lastSeenLabel: string;
}

interface DeviceInfo {
	id: string;
	name: string;
	here: boolean;
	editing?: string;
}

export interface SyncStatusState {
	localSaveFailed?:boolean;
	startupFailed?: boolean;
	upgrade?: UpgradeProgress;
	upgradeAttention?: UpgradeProgress;
	upgradeStarting?: boolean;
	worker?: string;
	updates?: UpdateView[];
	connection: ConnectionState;
	resetLabel?: string;
	waiting: WaitingItem[];
	unsavedOffers: number;
	missingFiles: number;
	oldDevices: OldDeviceInfo[];
	devices: DeviceInfo[];
}

interface StatusCallbacks {
	open: (what: OpenTarget) => void;
	retryNow: () => Promise<unknown>;
	showDetails: () => void;
	fetch: (id: string) => Promise<Result>;
	onOpenPanel?: () => void;
	updateAction?: (kind: UpdateView["kind"]) => void;
	releaseNotes?: (version: string) => void;
}

interface WaitingRow {
	id: string;
	name: string;
	sinceLabel: string;
	why: string;
	todo: string;
	canDownload: boolean;
}

interface UpgradeReview {
	issues: number;
	details: { path?: string; reason: string }[];
}

interface UpgradeStatusView {
	title: string;
	detail: string;
	review?: UpgradeReview;
}

interface StatusSummary {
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
	upgrade?: UpgradeStatusView;
	previousUpgrade?: UpgradeStatusView;
	worker?: string;
	updates?: UpdateView[];
}

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const count = (n: number, one: string, many: string) => n === 1 ? `1 ${one}` : `${n} ${many}`;

export function upgradeStatus(progress: UpgradeProgress, failed: boolean) {
	if (failed && progress.phase !== "verified" && progress.phase !== "attention") return { title: "Local upgrade failed", icon: "alert-circle",
		detail: "Try again. If the check still fails, keep this vault and its local data, and open diagnostics for support." };
	switch (progress.phase) {
		case "blocked": return { title: "Local upgrade blocked", icon: "pause-circle",
			detail: "Close any other Obsidian windows using this vault. The check resumes when they release local storage." };
		case "checking": return { title: "Checking local upgrade…", icon: "refresh-cw",
			detail: "Ownsync is checking this device’s saved sync data." };
		case "attention": return { title: "Local upgrade needs review", icon: "alert-circle",
			detail: "Keep this vault and its local data. Close and reopen the vault to retry the local check." };
		case "verified": return { title: "Local upgrade verified", icon: "check-circle",
			detail: "Ownsync checked this device’s saved sync data." };
	}
}

interface ConnectionStateInfo {
	short: string;
	icon: string;
	text: string;
	waiting?: string;
	tail?: "none" | "update" | "removed" | "deleted";
	hint?: string;
}

const CONNECTIONS = {
	"local review": {
		short: "Local upgrade needs review",
		icon: "alert-circle",
		text: "The sync connection caught up.",
		tail: "none",
	},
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
} satisfies Record<string, ConnectionStateInfo>;

interface WaitingReasonInfo {
	why: string;
	todo: string;
	retryTodo?: string;
	kind?: "problem" | "fetch";
}

const REASONS = {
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
} satisfies Record<string, WaitingReasonInfo>;

export function summarizeStatus(raw: unknown, isPhone = false): StatusSummary {
	const invalid = (): StatusSummary => ({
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
	});
	const state = raw as Partial<SyncStatusState> | null | undefined;
	if (!state || typeof state !== "object" || typeof state.connection !== "string" || !own(CONNECTIONS, state.connection)) {
		return invalid();
	}
	const s = state as SyncStatusState;
	const { oldDevices, waiting } = s;
	const progress = s.upgrade ?? s.upgradeAttention;
	const upgrade = progress && upgradeStatus(progress, !!s.startupFailed);
	const attention = progress?.phase === "attention" ? progress : undefined;
	const showUpgrade = upgrade && progress?.phase !== "verified" &&
		(s.startupFailed || s.connection === "connecting" || s.connection === "catching up" || s.connection === "synced");
	const conn = s.startupFailed ? "offline" : s.connection === "synced"
		? attention ? "local review"
			: showUpgrade || s.upgradeStarting ? "catching up" : s.connection
		: s.connection;
	const devicesHere = s.devices
		.filter(d => d.here)
		.map(d => ({ id: d.id, name: d.name, here: true, editing: d.editing || undefined }));

	let canRetry = s.startupFailed || (!s.upgradeStarting && (conn === "offline" || conn === "connecting"));
	const allowsRetry = canRetry || conn === "synced" || conn === "catching up";
	const tap = (txt: string) => isPhone ? txt.replace(/Click/g, "Tap").replace(/click/g, "tap") : txt;
	const problem: WaitingRow[] = [], fetchRows: WaitingRow[] = [], pending: WaitingRow[] = [];
	for (const w of waiting) {
		if (!own(REASONS, w.reason)) return invalid();
		const r: WaitingReasonInfo = REASONS[w.reason];
		if (allowsRetry && r.retryTodo) canRetry = true;
		const row: WaitingRow = {
			id: w.id,
			name: w.name,
			sinceLabel: w.sinceLabel,
			why: w.detail ?? r.why,
			todo: w.detail ? "" : tap(allowsRetry && r.retryTodo ? r.retryTodo : r.todo),
			canDownload: w.reason === "no room on this device",
		};
		(r.kind === "problem" ? problem : r.kind === "fetch" ? fetchRows : pending).push(row);
	}

	const meta: ConnectionStateInfo = CONNECTIONS[conn];
	const hasPending = pending.length > 0;
	const hasUnsaved = hasPending || problem.length > 0;
	const totalNeeds = problem.length + s.unsavedOffers + s.missingFiles + oldDevices.length;
	const needs = [
		problem.length && count(problem.length, "file needs you", "files need you"),
		s.unsavedOffers && count(s.unsavedOffers, "note has unsaved typing", "notes have unsaved typing"),
		s.missingFiles && count(s.missingFiles, "missing file", "missing files"),
		oldDevices.length && count(oldDevices.length, "device needs an update", "devices need an update"),
	].filter(Boolean) as string[];

	const shortText = [
		(!hasPending || conn !== "synced") && meta.short,
		hasPending && count(pending.length, "change not saved yet", "changes not saved yet"),
		needs.length > 1 ? count(totalNeeds, "thing needs you", "things need you") : needs[0],
		fetchRows.length && count(fetchRows.length, "file not downloaded", "files not downloaded"),
	].filter(Boolean).join(", ");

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
	const view = (data: UpgradeProgress, title: string, detail: string): UpgradeStatusView => ({
		title,
		detail: `${detail} ${data.checked} checked · ${data.pending} with pending work at startup · ${data.issues} unresolved`,
		review: data.phase === "attention" ? { issues: data.issues, details: data.details ?? [] } : undefined,
	});
	const previous = s.upgradeAttention && s.upgrade && (s.upgrade.phase === "blocked" || s.upgrade.phase === "checking")
		? s.upgradeAttention : undefined;
	return {
		valid: true,
		connection: conn,
		icon:s.localSaveFailed || s.startupFailed ? "alert-circle" : showUpgrade ? upgrade.icon : icon,
		shortText:s.localSaveFailed ? "Changes could not be saved" : s.startupFailed ? "Sync could not start" : showUpgrade ? upgrade.title : shortText,
		headline:s.localSaveFailed ? "Changes could not be saved" : s.startupFailed ? "Sync could not start" : showUpgrade && !attention ? "Sync waiting for local upgrade" : headline,
		explanation:s.localSaveFailed ? "Ownsync could not save changes on this device. Keep this vault open while you restore access to local storage." :
			s.startupFailed ? "Try again or open diagnostics for details." :
			showUpgrade && !attention ? "Check the local upgrade below." : explanation,
		actionHint: meta.hint && tap(meta.hint),
		canRetry,
		waiting: [...problem, ...named, ...pending],
		actionLinks,
		oldDevices,
		devicesHere,
		upgrade: upgrade && progress && view(progress, upgrade.title, upgrade.detail),
		previousUpgrade: previous && view(previous, "Previous local upgrade review",
			s.startupFailed ? upgradeStatus(previous, false).detail : "These items were flagged on the last local check."),
		worker: s.worker,
		updates: s.updates,
	};
}

export class StatusFlow {
	busy = false;
	message = "";
	limit = 50;
	summary: StatusSummary = summarizeStatus(undefined);
	redraw?: () => void;
	private updateBar?: (summary: StatusSummary) => void;

	constructor(readonly callbacks: StatusCallbacks, private readonly tell: (msg: string) => void, private readonly isPhone = false) {}

	mountBar(el: HTMLElement, onOpen = () => this.callbacks.onOpenPanel?.()) {
		this.updateBar = renderStatusBar(el, this.summary, onOpen);
	}

	update(raw: unknown) {
		this.summary = summarizeStatus(raw, this.isPhone);
		if (this.summary.waiting.length <= 50) this.limit = 50;
		this.updateBar?.(this.summary);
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
	const btn = el.createEl("button", { attr: { type: "button" } });
	const icon = btn.createSpan(), label = btn.createSpan();
	btn.addEventListener("click", onOpen);
	let previous: StatusSummary | undefined;
	function update(next: StatusSummary) {
		if (previous?.connection !== next.connection) btn.setAttribute("data-status", next.connection);
		if (previous?.icon !== next.icon) setIcon(icon, next.icon);
		if (previous?.shortText !== next.shortText) {
			btn.setAttribute("aria-label", `Ownsync: ${next.shortText}`);
			label.setText(next.shortText);
		}
		previous = next;
	}
	update(summary);
	return update;
}

export class StatusModal extends FlowModal<StatusFlow> {
	private moreUpgradeDetails = false;

	onOpen() {
		this.moreUpgradeDetails = false;
		this.titleEl.setText("Ownsync status");
		const draw = this.mount();
		draw();
	}

	protected draw(status: HTMLElement, bodyEl: HTMLElement) {
		const { flow } = this, { summary } = flow;
		status.setText(flow.busy ? "Working…" : flow.message);
		emptyBody(bodyEl, () => {
			const head = new Setting(bodyEl)
				.setDesc(summary.explanation + (summary.actionHint ? " " + summary.actionHint : ""));
			head.controlEl.addClass("ownsync-status-actions");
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
			this.button(head, "Show diagnostics", () => flow.callbacks.showDetails());
			for (const upgrade of [summary.upgrade, summary.previousUpgrade]) {
				if (!upgrade) continue;
				const { title, detail, review } = upgrade;
				if (title === summary.headline) head.descEl.createEl("p", { text: detail });
				else new Setting(bodyEl).setName(title).setDesc(detail);
				if (review) this.drawUpgradeReview(bodyEl, review);
			}
			if (!summary.upgrade?.review && !summary.previousUpgrade?.review) this.moreUpgradeDetails = false;
			if (summary.worker) new Setting(bodyEl).setName("Sync server").setDesc(summary.worker);
			for (const update of summary.updates ?? []) {
				const row = new Setting(bodyEl).setName(update.title).setDesc(update.detail);
				const { version, action } = update;
				if (action) this.button(row, action, () => flow.callbacks.updateAction?.(update.kind));
				if (version) this.button(row, "Release notes", () => flow.callbacks.releaseNotes?.(version));
			}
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
						this.button(row, "Download", () => void flow.run(() => flow.callbacks.fetch(w.id), "Downloaded."));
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

	private drawUpgradeReview(body: HTMLElement, review: UpgradeReview) {
		const { details, issues } = review;
		const batch = 5;
		if (!details.length) {
			body.createEl("p", { text: "No item details are available. If the review returns after reopening, use Show diagnostics for support." });
			return;
		}
		if (details.length < issues) {
			body.createEl("p", { text: `Details are available for ${details.length} of ${issues} unresolved items.` });
		}
		const list = (parent: HTMLElement, rows: typeof details) => {
			const ul = parent.createEl("ul");
			for (const { path, reason } of rows) {
				const item = ul.createEl("li");
				if (path) item.createDiv({ text: shown(path), cls: "ownsync-shown", attr: { dir: "auto" } });
				item.createDiv({ text: shown(reason), cls: "ownsync-shown", attr: { dir: "auto" } });
			}
		};
		list(body, details.slice(0, batch));
		if (details.length <= batch) return;
		const more = body.createEl("details");
		const label = count(details.length - batch, "more upgrade detail", "more upgrade details");
		const toggle = more.createEl("summary", { text: `Show ${label}` });
		const rest = more.createDiv();
		const update = () => {
			this.moreUpgradeDetails = more.open;
			toggle.setText(more.open ? `Hide ${label}` : `Show ${label}`);
			rest.empty();
			if (more.open) list(rest, details.slice(batch));
		};
		more.open = this.moreUpgradeDetails;
		update();
		more.addEventListener("toggle", () => { if (body.contains(more)) update(); });
	}
}
