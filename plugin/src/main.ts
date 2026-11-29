import { type App, type EventRef, Events, Modal, Notice, Platform, Plugin, PluginSettingTab, Setting, TFile, TFolder, debounce, apiVersion, normalizePath, requestUrl, setIcon } from "obsidian";
import { WORKER_AUTO_UPDATE } from "./noticeText";
import { say } from "./notice";
import { type VaultSettings, carryOver, cleanName, deviceNames, followedSettings, vaultSettings } from "./collab";
import { docTag, hex, leaveProof, randomBytes, sha256, unhex } from "../../protocol/ownsync";
import { Engine } from "./core/engine";
import { RecoverModal, chooseFork, createVault, removeDevice, replaceRecovery } from "./devices";
import { installConflictNotice } from "./conflicts";
import { installHistory } from "./history";
import { createHistoryBackup, type HistoryBackupDeps } from "./historyBackup";
import { redactProblem } from "./diagnostics";
import { Editors, editorBinding } from "./editors";
import { IdbStore } from "./idbStore";
import { type KeyPorts, type KeyState, VaultKeys, shortId, vaultIdOf } from "./keys";
import { noteUrl, parseOpenLink, parseSetupLink, trimHost } from "./links";
import { handlePairLink, showPairingCode, type PairingPreferences } from "./pairing";
import { SetupModal, openDashboard } from "./setup";
import { createSnapshots } from "./snapshots";
import { installSnapshots } from "./snapshotsView";
import { renameEvent, visiblePath } from "./core/table/path";
import { TableDisk } from "./tableDisk";
import { TableSync } from "./tableSync";
import { type Status, Transport, fetchRecords } from "./transport";
import { MAX_MARK, SHORT_ID_BYTES } from "../../server/src/wire";

type State = Status | "not set up" | "starting";
type VaultTarget = { host: string; vaultId: string };
type PendingLeave = VaultTarget & { device: string; proof: string };
const PENDING_LEAVES = "ownsync-pending-leaves";
const openPluginUpdate = () => window.open("obsidian://show-plugin?id=ownsync");
const STATUS_ICON: Record<State, string> = {
	"not set up": "circle-dashed",
	starting: "refresh-cw",
	connecting: "refresh-cw",
	"catching up": "refresh-cw",
	synced: "circle-check",
	offline: "cloud-off",
	"update needed": "download",
	"daily limit": "pause",
	unauthorized: "circle-alert",
	"needs owner code": "circle-alert",
	removed: "circle-alert",
	frozen: "circle-alert",
	deleted: "circle-alert",
};
/** The states only leaving the vault gets out of. */
const STUCK: State[] = ["unauthorized", "needs owner code", "deleted"];
const STATUS_TEXT: Record<State, string> = {
	"not set up": "not set up",
	starting: "starting",
	connecting: "connecting",
	"catching up": "catching up",
	synced: "synced",
	offline: "offline",
	"update needed": "Update needed",
	"daily limit": "Vault setup paused until the daily limit resets at midnight UTC",
	unauthorized: "the Worker rejected this vault's key",
	"needs owner code": "the Worker refused this vault's code",
	removed: "this device was removed from the vault",
	frozen: "paused: choose between two changes to the device list",
	deleted: "deleted on the Worker",
};

/** One running sync for the vault: its database, keys, the engine, the editors and the connection. */
interface Session {
	keys: VaultKeys;
	engine: Engine;
	editors: Editors;
	transport: Transport;
	historyBackup: ReturnType<typeof createHistoryBackup>;
	snapshots: ReturnType<typeof createSnapshots>;
	stop(): Promise<void>;
}

export default class OwnsyncPlugin extends Plugin {
	// createdHere: the vault this device created. Only then does it send the Worker's owner code: pairing joins a
	// vault and must never create one, or a pairing link could make it upload notes under someone else's key.
	// welcomed: the setup screen opened by itself once, on the first start.
	// backUpHistoryToWorker, snapshots: this device's choice from 0.2.x, followed until the vault has one (DESIGN.md sections 8, 9).
	settings = { host: "", vaultId: "", deviceName: "", createdHere: "", maxFileMB: 20, attachments: true, backUpHistoryToWorker: true, snapshots: false, welcomed: false, skipUpdate: "" };
	session: Session | null = null;
	private transitions = Promise.resolve();
	private setupAttempt?: symbol;
	private leaveReports = Promise.resolve();
	private lifetime = new AbortController();
	startupFailed = false;
	status: State = "not set up";
	private recentProblems: string[] = []; // the most recent, newest last
	private unidentifiedUpdateAt?: number;

	get problems(): string[] {
		if (this.unidentifiedUpdateAt === undefined) return this.recentProblems;
		const date = new Date(this.unidentifiedUpdateAt).toLocaleDateString();
		return [...this.recentProblems, `An older Ownsync device tried to connect on ${date} and needs updating. Update Ownsync on all your devices.`];
	}

	private get updateDismissalKey() {
		return "ownsync-dismissed-device-update:" + JSON.stringify(this.vaultTarget());
	}

	private unidentifiedUpdate(at: unknown) {
		if (typeof at !== "number" || !Number.isSafeInteger(at) || !Number.isFinite(new Date(at).getTime())) return;
		if (at <= Number(this.app.loadLocalStorage(this.updateDismissalKey) ?? 0) || at <= (this.unidentifiedUpdateAt ?? 0)) return;
		this.unidentifiedUpdateAt = at;
		this.setStatus(this.status);
	}
	private statusEl!: HTMLElement;
	private ribbonEl!: HTMLElement;
	private snapshotSyncEvents = new Events();
	onStatusChange: (() => void) | null = null; // the open settings tab, if any
	openDeleted?: () => void;
	openSnapshotsModal?: () => void;
	onDeletedReady = (open: () => void): void => { this.openDeleted = open; };
	onSnapshotsReady = (open: () => void): void => { this.openSnapshotsModal = open; };

	// The key ring lives in Obsidian's secret storage, not in the vault folder, so it never ends up in iCloud,
	// Dropbox or git along with the notes.
	private ringId(vaultId: string): string {
		return `ownsync-ring-${vaultId.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
	}

	hasKey(): boolean {
		return !!this.settings.vaultId && !!this.app.secretStorage.getSecret(this.ringId(this.settings.vaultId));
	}

	/** Shown next to this device's cursor on the others. It travels encrypted, like the notes. */
	/** Named while pairing ("Anna's iPhone 17 Pro"): shown next to its cursor and on the Worker's dashboard. */
	async setDeviceName(name: string): Promise<void> {
		this.settings.deviceName = name;
		await this.saveData(this.settings);
		this.session?.editors.setName(this.deviceName);
		this.namesChanged();
	}

	get deviceName(): string {
		const os = Platform.isIosApp ? "iOS" : Platform.isAndroidApp ? "Android" : Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : Platform.isLinux ? "Linux" : "";
		return cleanName(this.settings.deviceName) || (os ? `Obsidian on ${os}` : "Obsidian");
	}

	// The Worker's owner code: only needed to create a vault, and forgotten once the vault exists.
	get ownerCode(): string {
		return (this.app.loadLocalStorage("ownsync-owner-code") as string | null) ?? "";
	}

	async onload(): Promise<void> {
		const data = ((await this.loadData()) ?? {}) as Partial<typeof this.settings>;
		if (this.lifetime.signal.aborted) return;
		this.settings = { host: data.host ?? "", vaultId: data.vaultId ?? "", deviceName: data.deviceName ?? "", createdHere: data.createdHere ?? "", maxFileMB: data.maxFileMB ?? 20, attachments: data.attachments ?? true, backUpHistoryToWorker: data.backUpHistoryToWorker ?? true, snapshots: data.snapshots ?? false, welcomed: data.welcomed ?? !!data.host, skipUpdate: data.skipUpdate ?? "" };
		// Earlier versions kept the key (of epoch 0: there were no rotations) in local storage.
		const legacy = this.app.loadLocalStorage("ownsync-vault-key") as string | null;
		if (legacy) {
			if (this.settings.vaultId && !this.hasKey()) this.app.secretStorage.setSecret(this.ringId(this.settings.vaultId), JSON.stringify({ 0: legacy }));
			this.app.saveLocalStorage("ownsync-vault-key", null);
		}
		this.statusEl = this.addStatusBarItem();
		this.statusEl.addClass("mod-clickable");
		const showStatus = () => (this.hasKey() ? say(this.describe(), 10000) : this.openSetup());
		this.registerDomEvent(this.statusEl, "click", showStatus);
		// Phones hide the status bar: the ribbon (the menu there) carries the status.
		this.ribbonEl = this.addRibbonIcon(STATUS_ICON[this.status], "Ownsync", showStatus);
		this.addSettingTab(new OwnsyncSettingTab(this.app, this));
		installConflictNotice(this);
		this.addCommand({ id: "copy-diagnostics", name: "Copy diagnostics", callback: () => this.showDiagnostics() });
		this.registerEditorExtension(editorBinding.of([]));
		// Paired from a link opened elsewhere (a QR code, the browser): the Set up screen has nothing left to do.
		this.registerObsidianProtocolHandler("ownsync-pair", (params) => void handlePairLink(this, params).then((ok) => { if (ok) this.setup?.close(); }));
		// Any web page can open this link: it only ever opens a note of this vault.
		this.registerObsidianProtocolHandler("ownsync-open", (params) => void this.openNoteLink(params));
		this.addCommand({ id: "copy-url", name: "Copy URL", checkCallback: (checking) => {
			const file = this.app.workspace.getActiveFile(), id = file && this.noteAt(file.path);
			return !!id && (checking || this.copyUrl(id), true);
		} });
		this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
			const id = this.noteAt(file.path);
			if (id) menu.addItem((item) => item.setTitle("Copy URL").setIcon("link").onClick(() => this.copyUrl(id)));
		}));
		this.registerObsidianProtocolHandler("ownsync-setup", (params) => {
			if (this.hasKey()) return void say("This vault already syncs with Ownsync, so the setup link was ignored.", 8000);
			this.openSetup(parseSetupLink(params) ?? "");
		});
		this.addCommand({ id: "set-up", name: "Set up", checkCallback: (checking) => !this.hasKey() && (checking || this.openSetup(), true) });
		this.addCommand({ id: "pair-device", name: "Add a device", checkCallback: (checking) => this.hasKey() && (checking || void showPairingCode(this), true) });
		this.addCommand({ id: "open-dashboard", name: "Open dashboard", checkCallback: (checking) => this.hasKey() && (checking || openDashboard(this), true) });
		// Phones have no status bar, so the status is also a command.
		this.addCommand({ id: "review-held-deletions", name: "Review held deletions",
			checkCallback: checking => this.session?.engine.reviewHeldDeletions(checking) ?? false });
		this.addCommand({ id: "show-status", name: "Show sync status", callback: () => say(this.describe(), 10000) });
		this.addCommand({ id: "clear-problems", name: "Clear sync problems", checkCallback: (checking) => this.problems.length > 0 && (checking || (this.clearProblems(), true)) });
		// Phones suspend the app and drop its connection without telling it: reconnect when it comes back.
		const wake = () => {
			const transport = this.session?.transport;
			if (activeDocument.visibilityState !== "visible" || !navigator.onLine) transport?.suspended();
			else if (this.startupFailed) void this.retryStartup();
			else void transport?.wake().catch(err => this.problem("reconnecting to the Worker", err));
		};
		this.registerDomEvent(activeDocument, "visibilitychange", wake);
		this.registerDomEvent(window, "online", wake);
		this.registerDomEvent(window, "offline", wake);
		this.registerDomEvent(window, "online", () => { void this.retryLeaveReports(); });
		// Presence (cursors, avatars) goes out only while Obsidian is in view: each frame wakes the vault's Durable Object.
		const viewChanged = () => this.session?.editors.viewChanged();
		this.registerDomEvent(activeDocument, "visibilitychange", viewChanged);
		this.registerDomEvent(window, "focus", viewChanged);
		this.registerDomEvent(window, "blur", viewChanged);
		this.bindHistory = installHistory(this, () => {
			const session = this.session;
			return session && { client: session.historyBackup, connected: session.transport.status === "synced",
				settled: () => session.engine.idle() };
		});
		installSnapshots(this);
		// Asks the Worker again hourly, so a change on the dashboard reaches a device that stays connected.
		this.registerInterval(window.setInterval(() => void this.refreshNames(), 60 * 60 * 1000));
		this.app.workspace.onLayoutReady(async () => {
			await this.restart();
			void this.retryLeaveReports();
			if (!this.lifetime.signal.aborted && !this.hasKey() && !this.settings.welcomed) {
				this.settings.welcomed = true;
				await this.saveData(this.settings);
				if (!this.lifetime.signal.aborted && !this.hasKey()) this.openSetup();
			}
		});
	}

	get attachments(): boolean {
		return this.settings.attachments;
	}

	/** Attachments on or off for this device; a running sync restarts with the new choice. */
	async setAttachments(on: boolean): Promise<void> {
		return this.transition(async () => {
			if (this.settings.attachments === on) return;
			this.settings.attachments = on;
			await this.saveData(this.settings);
			if (this.session) await this.restartSession();
		});
	}

	// What was last told to the server, so it's only told again when something changes.
	/** The running engine, for the history screens (undefined while the vault isn't set up). */
	engine = () => this.session?.engine;
	snapshots = () => this.session?.snapshots;
	snapshotsSynced = () => this.status === "synced" && this.session?.transport.status === "synced";
	snapshotsOn = () => followedSettings(this.vaultSettings, this.settings).snapshots;
	historyBackupOn = () => followedSettings(this.vaultSettings, this.settings).historyBackup;
	onSnapshotSyncChange = (callback: () => void) => this.snapshotSyncEvents.on("change", callback);
	noteAt = (path: string) => this.session?.engine.noteAt(path);
	pathOf = (id: string) => this.session?.engine.pathOf(id);

	private sentNames = "";
	private namesAt = 0;
	private pendingPeerUpdates?: Map<string, boolean>;
	readonly namesChanged = debounce(() => void this.reportNames(), 1500, true);

	/** The vault's settings, from the Worker's last names reply; undefined from an older Worker (or before it answers). */
	private vaultSettings: VaultSettings | undefined;

	/**
	 * This device's name and the vault's, as Obsidian has them, for the owner's dashboard. Unlike the name next to
	 * the cursor, which travels encrypted, these are stored readable on the server. An older server (no such
	 * address) just doesn't show them.
	 */
	async reportNames(): Promise<void> {
		const session = this.session;
		if (!session) return;
		const { keys } = session;
		// Only while caught up, this device's earlier choice, which the Worker keeps if the vault has none yet.
		const settings = this.snapshotsSynced() ? carryOver(this.settings) : undefined;
		const removedDevice = keys.state.dashboardRemovals?.[0];
		const json = JSON.stringify({ device: shortId(keys.me.id), name: cleanName(this.settings.deviceName), vault: this.app.vault.getName(), settings, removedDevice });
		if (json === this.sentNames && Date.now() - this.namesAt < 60 * 60 * 1000) return; // and hourly, for `scoped`
		const body = new Uint8Array([...(await keys.token()), ...new TextEncoder().encode(json)]);
		if (session !== this.session) return;
		const receivedWhileReading = new Map<string, boolean>();
		this.pendingPeerUpdates = receivedWhileReading;
		const res = await requestUrl({ url: `${this.settings.host}/vault/${hex(keys.vaultId)}/names`, method: "POST", body: body.buffer, throw: false }).catch(() => null);
		if (this.pendingPeerUpdates !== receivedWhileReading) return;
		if (res?.status !== 200 || session !== this.session) { this.pendingPeerUpdates = undefined; return; }
		this.sentNames = json;
		this.namesAt = Date.now();
		const reply = res.json as { latest?: unknown; worker?: unknown; names?: unknown; settings?: unknown; left?: unknown; updateNeeded?: unknown; unidentifiedUpdateAt?: unknown; removedDevice?: unknown };
		if (removedDevice && reply.removedDevice === removedDevice) await keys.reportedDashboardRemoval(removedDevice);
		if (this.pendingPeerUpdates !== receivedWhileReading || session !== this.session) return;
		this.pendingPeerUpdates = undefined;
		this.vaultSettings = vaultSettings(reply.settings);
		if (!this.historyBackupOn()) this.session?.historyBackup.discardUploads();
		this.snapshotSyncEvents.trigger("change"); // a snapshot may be due now
		this.deviceNames = deviceNames(reply.names);
		this.unidentifiedUpdate(reply.unidentifiedUpdateAt);
		this.leftDevices = new Set(Array.isArray(reply.left) ? reply.left.filter((id): id is string => typeof id === "string" && /^[0-9A-F]{8}$/.test(id)) : []);
		if (Array.isArray(reply.updateNeeded)) {
			const refused = new Set(reply.updateNeeded.filter((id): id is string => typeof id === "string" && /^[0-9A-F]{8}$/.test(id) && !this.leftDevices.has(id)));
			for (const [id, needed] of receivedWhileReading) {
				if (needed && !this.leftDevices.has(id)) refused.add(id);
				else refused.delete(id);
			}
			for (const id of this.refusedDevices) if (!refused.has(id)) this.deviceUpdateNeeded(id, false);
			for (const id of refused) this.deviceUpdateNeeded(id, true);
		}
		this.offerUpdate(reply);
	}

	/** Names the devices gave themselves, by short ID, as the Worker last reported them (unverified, like "paired by"). */
	deviceNames = new Map<string, string>();
	leftDevices = new Set<string>();
	private refusedDevices = new Set<string>();
	private budgetPaused = false;

	private peerWarning(id: string) {
		return (this.deviceNames.get(id) || id) + " has stopped syncing until it’s updated.";
	}

	private deviceUpdateNeeded(id: string, needed: boolean) {
		if (this.refusedDevices.has(id) === needed) return;
		if (needed) {
			this.refusedDevices.add(id);
			say(this.peerWarning(id));
		} else this.refusedDevices.delete(id);
		this.onStatusChange?.();
	}

	/** Asks the Worker again, for the Devices list. True if a name or leave status changed. */
	async refreshNames(): Promise<boolean> {
		const before = JSON.stringify([[...this.deviceNames], [...this.leftDevices]]);
		this.sentNames = "";
		await this.reportNames().catch(() => {});
		return JSON.stringify([[...this.deviceNames], [...this.leftDevices]]) !== before;
	}

	/**
	 * One notice per new release. Obsidian doesn't let a plugin update itself, so the notice points to where Obsidian
	 * does it (or, when only the Worker is behind, to the dashboard). An older Worker sends no versions: nothing shows.
	 */
	private offerUpdate({ latest, worker }: { latest?: unknown; worker?: unknown }): void {
		const behind = (v: unknown) => typeof latest === "string" && /^\d+\.\d+\.\d+$/.test(latest) && typeof v === "string" && latest.localeCompare(v, undefined, { numeric: true }) > 0;
		const plugin = behind(this.manifest.version);
		if ((!plugin && !behind(worker)) || latest === this.settings.skipUpdate) return;
		const notice = new Notice(createFragment((f) => {
			f.createDiv({ text: plugin ? `Ownsync ${latest} is out.` : `Ownsync ${latest as string} is out. ${WORKER_AUTO_UPDATE}` });
			const row = f.createDiv({ cls: "ownsync-notice-actions" });
			row.createEl("button", { text: plugin ? "Update" : "Open dashboard", cls: "mod-cta" }).addEventListener("click", () => {
				if (plugin) openPluginUpdate();
				else openDashboard(this);
				notice.hide();
			});
			row.createEl("button", { text: "Not now" }).addEventListener("click", () => {
				this.settings.skipUpdate = latest as string;
				void this.saveData(this.settings);
				notice.hide();
			});
		}), 0);
	}

	/** A note's web link, for anyone who syncs this vault. */
	private copyUrl(noteId: string): void {
		const url = noteUrl(this.settings.host, this.settings.vaultId, noteId);
		void navigator.clipboard.writeText(url).then(() => say("Link copied. It opens this note for anyone in this vault."), () => say("Failed to copy the link.", 6000));
	}

	private async openNoteLink(params: Record<string, string>): Promise<void> {
		const link = parseOpenLink(params);
		if (!link) return void say("This Ownsync link is incomplete.", 6000);
		if (!this.hasKey() || link.vaultId !== this.settings.vaultId) return void say("This link is for another vault.", 6000);
		if (!this.session) return void say("Ownsync is still starting. Open the link again in a moment.", 6000);
		const path = this.pathOf(link.noteId), file = path ? this.app.vault.getFileByPath(path) : null;
		if (!file) return void say("That note was deleted. Look in Recently deleted.", 8000);
		await this.app.workspace.getLeaf().openFile(file);
	}

	private setup?: SetupModal;
	private bindHistory?: ReturnType<typeof installHistory>;
	openSetup(code = ""): void {
		this.setup?.close();
		(this.setup = new SetupModal(this, code)).open();
	}

	onunload(): Promise<void> {
		this.lifetime.abort();
		const stopped = this.stopSession();
		return Promise.all([this.transitions, stopped]).then(() => {});
	}

	private transition(work: () => Promise<void>) {
		const next = this.transitions.then(() => {
			if (!this.lifetime.signal.aborted) return work();
		});
		this.transitions = next.catch(() => {});
		return next;
	}

	private stopSession(): Promise<void> {
		if (!this.session) return Promise.resolve();
		const stopped = this.session.stop();
		this.setSession(null);
		return stopped;
	}

	private setSession(session: Session | null): void {
		this.session = session;
		this.snapshotSyncEvents.trigger("change");
	}

	restart(): Promise<void> {
		return this.transition(() => this.restartSession());
	}

	retryStartup(): Promise<void> {
		return this.transition(async () => {
			if (this.startupFailed) await this.restartSession();
		});
	}

	private async restartSession(): Promise<void> {
		await this.stopSession();
		if (this.lifetime.signal.aborted) return;
		this.startupFailed = false;
		this.recentProblems = [];
		this.vaultSettings = undefined;
		const { host, vaultId } = this.settings;
		if (!host || !vaultId || !this.hasKey()) return this.setStatus("not set up");
		this.setStatus("starting");
		try {
			const session = await this.start(host, vaultId);
			if (this.lifetime.signal.aborted) await session.stop();
			else this.setSession(session);
		} catch (err) {
			if (!this.lifetime.signal.aborted) {
				this.startupFailed = true;
				this.setStatus("offline");
				this.problem("starting sync", err);
			}
		}
	}

	private ports(store: IdbStore, vaultId: string): KeyPorts {
		const id = this.ringId(vaultId);
		return {
			load: () => store.get<KeyState>("keys"),
			save: (state) => store.commit(new Map([["keys", state]]), []),
			loadRing: () => this.app.secretStorage.getSecret(id),
			saveRing: (ring) => this.app.secretStorage.setSecret(id, ring),
		};
	}

	private fileTable(store: IdbStore, vaultId: string, keys: VaultKeys, waiting?: (count: number) => void, onBudgetPause?: (paused: boolean) => void) {
		const { vault } = this.app;
		const problem = (what: string, err: unknown) => this.problem(what, err);
		const visible = (p: string) => visiblePath(p) && normalizePath(p) === p && p !== vault.configDir && !p.startsWith(vault.configDir+"/");
		const allowed = (p: string) => visible(p) && !p.endsWith(".md");
		const scratch = (this.manifest.dir ?? vault.configDir+"/plugins/"+this.manifest.id)+"/attachments/"+vaultId;
		const rename = async (from: string, to: string) => {
			const file = vault.getFileByPath(from);
			if (file) await vault.rename(file, to);
			else await vault.adapter.rename(from, to);
		};
		const tableDisk: TableDisk = new TableDisk(vault.adapter, store, scratch, allowed,
			b => table.hash(b), (h,n) => table.suffix(h,n), "table/fs", problem, rename);
		const maxBytes = Math.min(this.settings.maxFileMB, MAX_MARK) * 2 ** 20;
		const table: TableSync = new TableSync(store, keys, tableDisk, allowed, this.settings.attachments, maxBytes, problem, waiting, onBudgetPause);
		const noteDisk = new TableDisk(vault.adapter, store, scratch + "/notes", p => visible(p) && p.endsWith(".md"),
			b => sha256(b).then(hex), (h,n) => table.suffix(h,n), "table/note-fs", problem, rename);
		return {visible, allowed, table, noteDisk, tableDisk};
	}

	private async restoreBeforeReset(store: IdbStore, vaultId: string) {
		// A new pairing has neither a replica nor a stored key yet.
		const parked = await store.list("table/parked/");
		const intent = (await store.get<{intent?: {kind: string}}>("table/meta"))?.intent;
		if (!parked.length && intent?.kind !== "park" && !(await store.list("table/fs")).length && !(await store.list("table/note-fs")).length) return;
		const keys = await VaultKeys.open(vaultId, this.ports(store, vaultId));
		const {noteDisk, tableDisk} = this.fileTable(store, vaultId, keys);
		await noteDisk.restoreDisplaced();
		await tableDisk.restoreDisplaced();
		await tableDisk.restoreParked();
	}

	private async start(host: string, vaultId: string): Promise<Session> {
		const { vault, workspace } = this.app;
		const store = new IdbStore(`ownsync:${vaultId}`);
		const problem = (what: string, err: unknown) => this.problem(what, err);
		const keys = await VaultKeys.open(vaultId, this.ports(store, vaultId), {
			onAlert: m => this.alert(m), onProblem: problem,
			onDashboardRemoval: () => { void this.reportNames().catch(() => {}); },
		}).catch(async (err) => {
			await store.close();
			throw err;
		});
		const signal = this.lifetime.signal;
		if (signal.aborted) { await store.close(); throw new Error("Sync stopped during startup"); }
		let waitingNotice: Notice | undefined;
		const {visible, allowed, noteDisk, table} = this.fileTable(store, vaultId, keys, count => {
			if (!count) { waitingNotice?.hide(); waitingNotice = undefined; return; }
			const message = `Ownsync: ${count === 1 ? "1 file is" : count + " files are"} waiting for another device to confirm the latest change.`;
			if (waitingNotice) waitingNotice.setMessage(message);
			else waitingNotice = new Notice(message, 0);
		}, paused => { this.budgetPaused = paused; this.setStatus(this.status); });
		const synced = (f: unknown): f is TFile => f instanceof TFile && visible(f.path);
		const engine = new Engine(store, {
			noteDisk,
			tableHistory: table,
			onLegacyNotePlacements: this.bindHistory,
			tableNotes: table.notes,
			onNoteWork: () => table.noteWork(),
			onBrake: (count, decide, items = []) => {
				const modal = new Modal(this.app);
				modal.titleEl.setText(`This would delete ${count} files. Continue?`);
				const list = modal.contentEl.createDiv({ cls: "ownsync-brake-list" });
				const addGroup = (heading: string, entries: { path: string; incoming: boolean }[]) => {
					if (!entries.length) return;
					list.createEl("p", { text: heading, cls: "ownsync-lead" });
					const ul = list.createEl("ul", { cls: "ownsync-steps" });
					for (const e of entries) ul.createEl("li", { text: e.path });
				};
				addGroup("Deleted on another device (will remove here):", items.filter(i => i.incoming));
				addGroup("Deleted on this device (will delete everywhere):", items.filter(i => !i.incoming));
				const buttons = modal.contentEl.createDiv({cls: "modal-button-container"});
				let approve = false;
				buttons.createEl("button", {text: "Keep files"}).onclick = () => modal.close();
				buttons.createEl("button", {text: "Continue", cls: "mod-warning"}).onclick = () => { approve = true; modal.close(); };
				modal.onClose = () => decide(approve);
				modal.open();
			},
			onNoteReady: () => refresh(),
			newId: () => hex(randomBytes(8)),
			attachments: this.settings.attachments,
			pace: 3000,
			onProblem: problem,
			onClosed: () => editors.refresh(),
		});
		const editors = new Editors(this.app, engine, problem, (note, update) => transport.presence(note, update), this.deviceName);
		const transport = new Transport(host, keys, engine, {
			attachments: table,
			onNotice: message => say(message),
			onDeviceUpdateNeeded: (id, needed) => {
				this.pendingPeerUpdates?.set(id, needed);
				this.deviceUpdateNeeded(id, needed);
			},
			onUnidentifiedUpdate: at => this.unidentifiedUpdate(at),
			tableCapable: async () => {
				const r = await requestUrl({url:trimHost(host)+"/vault/"+vaultId,method:"GET",throw:false});
				return Object.entries(r.headers).some(([k,v]) => k.toLowerCase() === "x-ownsync-table" && v === "1");
			},
			// Only the device creating the vault sends the owner code: pairing joins a vault and never creates one.
			owner: this.settings.createdHere === vaultId ? this.ownerCode : "",
			onStatus: (s) => {
				// The vault now exists on the Worker: the owner code that created it isn't needed again.
				if (s === "synced" && this.ownerCode) this.app.saveLocalStorage("ownsync-owner-code", null);
				if (s === "synced") void this.refreshNames();
				if (s === "synced") { editors.refresh(); editors.announce(); }
				this.setStatus(s);
				if (s === "frozen") void chooseFork(this);
			},
			onProblem: problem,
			onPresence: (note, update) => editors.receivePresence(note, update),
			// The dashboard shows a phone as a phone, and a notes-only device as one. Older servers show it as part of the version.
			version: `${this.manifest.version}${Platform.isMobile ? " mobile" : ""}${this.settings.attachments ? "" : " notes-only"}`,
			conflicts: () => vault.getFiles().filter((f) => synced(f) && (f.path.includes(" (conflict ") || f.path.includes(" (recovered "))).length,
		});
		const connected = () => this.session?.transport === transport && transport.status === "synced";
		let finishingClears = false;
		const backupConnection = {
			host, vaultId: keys.vaultId, keys, token: () => keys.token(),
			requestUrl: async (request: Parameters<HistoryBackupDeps["requestUrl"]>[0]) => {
				if (!connected() && !(finishingClears && request.url.endsWith("/history/clear"))) throw new Error("Ownsync is offline.");
				return requestUrl(request);
			},
		};
		const historyBackup = createHistoryBackup({
			...backupConnection,
			enabled: () => this.historyBackupOn(),
			docTag: (id) => docTag(keys.vmk, keys.vaultId, id),
			allDocTags: (id) => Promise.all(keys.vmks.map((vmk) => docTag(vmk, keys.vaultId, id))),
			noteIdForPath: (path) => engine.noteAt(path),
		});
		const snapshots = createSnapshots({
			...backupConnection,
			mobile: Platform.isMobile,
			ready: () => connected() && table.caughtUp && !keys.state.removed && !keys.state.fork,
			vmkFor: keys.keyFor,
			listNotes: () => engine.tableSnapshotNotes(),
			listAttachments: () => table.snapshotAttachments(),
			snapshotLedger: () => engine.snapshotLedger(),
			recordSnapshot: (id, entry) => engine.recordSnapshot(id, entry),
			forgetSnapshots: (ids) => engine.forgetSnapshots(ids),
			configDir: vault.configDir,
			normalizePath,
		});
		const refresh = debounce(() => { editors.refresh(); report(); }, 50, true);
		const report = debounce(() => transport.report(), 5000);
		const changed = (path: string, deleted = false) => {
			if (engine.tableActive && allowed(path)) void table.event({kind:deleted ? "deleted" : "changed",path});
			else engine.diskChanged(path, deleted);
		};
		const refs: [{ offref(ref: EventRef): void }, EventRef][] = [
			[vault, vault.on("create", (f) => { if (synced(f)) { changed(f.path); refresh(); } })],
			[vault, vault.on("modify", (f) => {
				if (!synced(f)) return;
				changed(f.path);
				if (f.path.endsWith(".md")) editors.refresh(f);
			})],
			[vault, vault.on("delete", (f) => { if (synced(f)) { changed(f.path,true); refresh(); } })],
			[vault, vault.on("rename", (f, from) => {
				if (!(f instanceof TFile || f instanceof TFolder) || !engine.tableActive) return;
				const folder = f instanceof TFolder;
				const attachment = renameEvent(from, f.path, folder ? visible : allowed);
				if (attachment) void table.event(attachment);
				const event = renameEvent(from, f.path, folder ? visible : p => visible(p) && p.endsWith(".md"));
				if (event?.kind === "renamed") {
					if (folder) engine.tableFolderRenamed(from, f.path);
					else engine.diskRenamed(from, f.path);
				} else if (event && !folder) engine.diskChanged(event.path, event.kind === "deleted");
				else if (event && folder) {
					if (event.kind === "deleted") engine.tableFolderDeleted(from);
					else for (const file of vault.getMarkdownFiles()) {
						if (visible(file.path) && file.path.startsWith(f.path + "/")) engine.diskChanged(file.path, false);
					}
				}
				refresh();
			})],
			[workspace, workspace.on("layout-change", () => editors.refresh())],
			[workspace, workspace.on("file-open", () => editors.refresh())],
			// A file reload can update the displayed text after the vault's modify callback.
			[workspace, workspace.on("editor-change", (_, {file}) => { if (file) editors.refresh(file); })],
			[workspace, workspace.on("active-leaf-change", () => editors.refresh())],
		];
		const initialize = async () => {
			await engine.start();
			if (engine.tableActive && !signal.aborted) await table.open();
		};
		const initialized = initialize();
		let stopping: Promise<void> | undefined;
		const stop = (): Promise<void> => {
			if (stopping) return stopping;
			waitingNotice?.hide();
			signal.removeEventListener("abort", onAbort);
			for (const [owner, ref] of refs) owner.offref(ref);
			refresh.cancel(); report.cancel();
			finishingClears = connected();
			// Pending history clears retain the connected vault's existing shutdown deadline.
			let timer: number | undefined;
			const deadline = new Promise<void>(done => { timer = window.setTimeout(done, 5000); });
			const backup = Promise.race([historyBackup.idle(), deadline]).finally(() => {
				window.clearTimeout(timer);
				finishingClears = false;
			});
			const unbound = editors.stop();
			transport.disconnect();
			engine.stop();
			stopping = (async () => {
				try {
					await Promise.all([unbound, backup, initialized.catch(() => {})]);
					await table.idle();
					await engine.idle();
				} finally { await store.close(); }
			})();
			return stopping;
		};
		const onAbort = () => { void stop().catch(problem => console.error("[ownsync] stopping sync", problem)); };
		signal.addEventListener("abort", onAbort);
		try {
			await initialized;
			if (!signal.aborted) {
				void transport.connect().catch(err => problem("connecting", err));
				editors.refresh();
			}
			return { keys, engine, editors, transport, historyBackup, snapshots, stop };
		} catch (err) {
			await stop();
			throw err;
		}
	}

	private async saveConnection(host: string, vaultId: string): Promise<void> {
		if (this.settings.host !== host || this.settings.vaultId !== vaultId) {
			this.deviceNames.clear(); this.leftDevices.clear(); this.refusedDevices.clear(); this.sentNames = "";
			this.unidentifiedUpdateAt = undefined;
		}
		this.settings = { ...this.settings, host, vaultId, createdHere: this.settings.createdHere === vaultId ? vaultId : "" };
		await this.saveData(this.settings);
		await this.restartSession();
	}

	// A new vault on the Worker, with a fresh vault ID and key; the Worker lets only its owner create one.
	async createVault(host: string, ownerCode: string): Promise<void> {
		await createVault(this, host, ownerCode);
	}

	/** This device stops syncing the vault and forgets its key ring. The notes stay as ordinary files. */
	leave(target: VaultTarget = this.vaultTarget()): Promise<void> {
		return this.transition(() => {
			this.requireVaultTarget(target);
			this.setupAttempt = undefined;
			return this.leaveSession(target);
		});
	}

	vaultTarget(): VaultTarget {
		const { host, vaultId } = this.settings;
		return { host: trimHost(host), vaultId };
	}

	private requireVaultTarget(target: VaultTarget): void {
		const current = this.vaultTarget();
		if (current.host !== target.host || current.vaultId !== target.vaultId) {
			throw new Error("The vault changed. Confirm again for the current vault.");
		}
	}

	private async leaveSession(report?: VaultTarget): Promise<void> {
		const { vaultId } = this.settings;
		const sessionKeys = this.session?.keys;
		await this.stopSession();
		if (vaultId) {
			const store = new IdbStore("ownsync:" + vaultId);
			let pending: PendingLeave | undefined;
			try {
				await this.restoreBeforeReset(store, vaultId);
				if (report) pending = await this.prepareLeaveReport(report, store, sessionKeys);
			} finally { await store.close(); }
			if (pending) {
				try { this.savePendingLeaves([...this.pendingLeaves().filter(p => p.proof !== pending.proof), pending]); }
				catch { /* Reporting storage must not block a local leave. */ }
			}
			await IdbStore.erase("ownsync:" + vaultId);
			this.app.secretStorage.setSecret(this.ringId(vaultId), "");
		}
		this.app.saveLocalStorage("ownsync-owner-code", null);
		this.recentProblems = [];
		await this.saveConnection(this.settings.host, "");
		if (report) void this.retryLeaveReports();
	}

	private async prepareLeaveReport(target: VaultTarget, store: IdbStore, sessionKeys?: VaultKeys): Promise<PendingLeave | undefined> {
		try {
			const keys = sessionKeys ?? (this.hasKey() && await store.get<KeyState>("keys")
				? await VaultKeys.open(target.vaultId, this.ports(store, target.vaultId)) : undefined);
			if (!keys) return;
			const host = new URL(target.host).origin, device = keys.me.id.subarray(0, SHORT_ID_BYTES);
			if (keys.state.head?.members.some(m => shortId(m.id) === shortId(keys.me.id) && hex(m.id) !== hex(keys.me.id))) return;
			const proof = await leaveProof(await sha256(await keys.token()), host, keys.vaultId, device);
			return { host, vaultId: hex(keys.vaultId), device: hex(device), proof: hex(proof) };
		} catch { /* Device reporting cannot prevent a local leave. */ }
	}

	private pendingLeaves(): PendingLeave[] {
		try {
			const raw: unknown = JSON.parse(this.app.secretStorage.getSecret(PENDING_LEAVES) || "[]");
			return Array.isArray(raw) ? raw : [];
		} catch { return []; }
	}

	private savePendingLeaves(reports: PendingLeave[]): void {
		this.app.secretStorage.setSecret(PENDING_LEAVES, reports.length ? JSON.stringify(reports) : "");
	}

	private async isCurrentInstallation(report: PendingLeave): Promise<boolean> {
		const {host, vaultId} = this.vaultTarget();
		if (!vaultId || host !== report.host || hex(await vaultIdOf(vaultId)) !== report.vaultId) return false;
		const matches = (id: Uint8Array) => hex(id.subarray(0, SHORT_ID_BYTES)) === report.device;
		if (this.session) return matches(this.session.keys.me.id);
		const store = new IdbStore("ownsync:" + vaultId);
		try {
			const state = await store.get<KeyState>("keys");
			return state ? matches(state.me.id) : this.hasKey();
		} catch { return true; }
		finally { await store.close().catch(() => {}); }
	}

	private retryLeaveReports(): Promise<void> {
		if (!navigator.onLine || this.lifetime.signal.aborted) return Promise.resolve();
		this.leaveReports = this.leaveReports.then(async () => {
			await this.transitions; // A report may already be saved while Leave is still cleaning up locally.
			if (!navigator.onLine || this.lifetime.signal.aborted) return;
			for (const report of this.pendingLeaves()) {
				if (this.lifetime.signal.aborted) return;
				if (await this.isCurrentInstallation(report)) continue;
				const body = new Uint8Array([...unhex(report.proof), ...unhex(report.device)]);
				const response = await requestUrl({ url: `${report.host}/vault/${report.vaultId}/leave`, method: "POST", body: body.buffer, throw: false }).catch(() => null);
				// The report is finished if accepted, the current vault token has changed, or the vault itself is gone.
				if (response?.status === 200 || response?.status === 401 || response?.status === 410) {
					this.savePendingLeaves(this.pendingLeaves().filter(p => p.proof !== report.proof));
				}
			}
		}).catch(() => {});
		return this.leaveReports;
	}

	/** Deletes the vault from the server, which stops sync on every device, then leaves it here. Notes stay on every device. */
	deleteFromServer(target: VaultTarget): Promise<void> {
		return this.transition(() => this.deleteCurrentVault(target));
	}

	private async deleteCurrentVault(target: VaultTarget): Promise<void> {
		this.requireVaultTarget(target);
		const session = this.session;
		if (!session) throw new Error("Ownsync isn't running for this vault");
		const workerVaultId = hex(await vaultIdOf(target.vaultId));
		if (workerVaultId !== hex(session.keys.vaultId)) throw new Error("The vault changed. Confirm again for the current vault.");
		this.setupAttempt = undefined;
		const token = await session.keys.token();
		session.transport.disconnect(); // this device leaves anyway: it needn't be told "deleted" like the others
		const res = await requestUrl({ url: `${target.host}/vault/${workerVaultId}/delete`, method: "POST", body: token.buffer.slice(token.byteOffset, token.byteOffset + token.byteLength) as ArrayBuffer, throw: false }).catch(() => null);
		// 410: already deleted, from another device.
		if (res?.status !== 200 && res?.status !== 410) {
			await this.restartSession();
			throw new Error(res?.status === 401 ? "the Worker rejected this vault's key" : "couldn't reach the Worker");
		}
		await this.leaveSession();
	}

	/** Starts this device afresh in a vault (created, paired or recovered): new device keys, then `init`. */
	async setUp(host: string, vaultId: string, ring: Map<number, Uint8Array>, init?: (keys: VaultKeys) => Promise<void>, pin?: KeyState["pin"], ownerCode?: string, preferences?: PairingPreferences): Promise<void> {
		const attempt = this.setupAttempt = Symbol();
		const before = this.vaultTarget();
		const checkPairing = () => {
			if (!pin) return;
			if (this.lifetime.signal.aborted || this.setupAttempt !== attempt) throw new Error("This pairing attempt is no longer current.");
			this.requireVaultTarget(before);
			if (this.session || this.hasKey()) throw new Error("Leave the current vault before pairing this device.");
		};
		checkPairing();
		// The Worker can stall. Keep its read out of the queue that protects local session and storage changes.
		const records = pin ? (await fetchRecords(host, await vaultIdOf(vaultId))).records : undefined;
		checkPairing();
		await this.transition(async () => {
			checkPairing();
			const initialize = records ? (keys: VaultKeys) => keys.validatePairing(records) : init;
			const prepared = await VaultKeys.prepare(vaultId, ring, {onProblem: (what, err) => this.problem(what, err)}, pin, initialize);
			checkPairing();
			if (this.lifetime.signal.aborted) return;
			await this.stopSession();
			if (this.lifetime.signal.aborted) return;
			const store = new IdbStore("ownsync:" + vaultId), ports = this.ports(store, vaultId);
			const prior = ports.loadRing();
			try {
				await this.restoreBeforeReset(store, vaultId);
				checkPairing();
			} catch (err) { await store.close(); throw err; }
			try {
				ports.saveRing(prepared.ring);
				await store.replaceReplica(prepared.state);
			} catch (err) {
				ports.saveRing(prior ?? "");
				await this.restartSession();
				throw err;
			} finally { await store.close(); }
			this.settings.createdHere = ownerCode !== undefined ? vaultId : "";
			if (preferences) {
				this.settings.attachments = preferences.attachments;
				if (preferences.name.trim()) this.settings.deviceName = preferences.name;
			}
			this.app.saveLocalStorage("ownsync-owner-code", ownerCode || null);
			await this.saveConnection(host, vaultId);
		});
		if (pin && this.lifetime.signal.aborted) throw new Error("This pairing attempt is no longer current.");
	}

	private get statusText() {
		return this.budgetPaused && this.status === "synced"
			? "File security update paused until the daily limit resets at midnight UTC. Your edits still sync."
			: STATUS_TEXT[this.status];
	}

	describe(problems = this.recentProblems): string {
		return [`Ownsync: ${this.statusText}`, ...Array.from(this.refusedDevices, id => this.peerWarning(id)), ...problems.slice(-5)].join("\n");
	}

	/** What a bug report may carry: no vault ID, server, device IDs, keys, or note names. */
	diagnostics(): string {
		const { vault } = this.app, notes = vault.getMarkdownFiles().length;
		const os = Platform.isIosApp ? "iOS" : Platform.isAndroidApp ? "Android" : Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : Platform.isLinux ? "Linux" : "other";
		const devices = this.session?.keys.state.head?.members.filter(member => !this.leftDevices.has(shortId(member.id))).length;
		return [
			`Ownsync ${this.manifest.version}`,
			`Obsidian API ${apiVersion}`,
			`Platform: ${Platform.isMobile ? "mobile" : "desktop"}, ${os}`,
			`Status: ${this.statusText}`,
			`Attachments: ${this.settings.attachments ? "on" : "off"}`,
			`Notes: ${notes}, attachments: ${vault.getFiles().length - notes}${devices ? `, devices: ${devices}` : ""}`,
			`Recent problems (details removed): ${this.problems.length ? "" : "none"}`,
			...this.problems.slice(-5).map((p) => `- ${redactProblem(p)}`),
		].join("\n");
	}

	showDiagnostics(): void {
		const report = this.diagnostics();
		const modal = new Modal(this.app);
		modal.titleEl.setText("Diagnostics");
		modal.contentEl.createEl("p", { text: "Nothing here names your vault, Worker, devices or notes. Read it, then copy it into your report." });
		const text = modal.contentEl.createEl("textarea");
		text.value = report;
		text.readOnly = true;
		text.rows = 10;
		const buttons = modal.contentEl.createDiv({ cls: "modal-button-container" });
		buttons.createEl("button", { text: "Copy", cls: "mod-cta" }).addEventListener("click", () => {
			void navigator.clipboard.writeText(report).then(() => say("Diagnostics copied."), () => say("Failed to copy the diagnostics.", 6000));
		});
		modal.open();
	}

	private setStatus(status: State): void {
		const changed = status !== this.status;
		this.status = status;
		setIcon(this.ribbonEl, STATUS_ICON[status]);
		this.ribbonEl.setAttribute("aria-label", `Ownsync: ${this.statusText}`);
		this.onStatusChange?.();
		this.statusEl.setText(`Ownsync: ${this.statusText}${this.problems.length ? ` (${this.problems.length} problem${this.problems.length > 1 ? "s" : ""})` : ""}`);
		if (!changed) return; // problems call this again in the same state: tell once per change
		this.snapshotSyncEvents.trigger("change");
		if (status === "update needed") {
			const notice = new Notice(createFragment(f => {
				f.createDiv({text: "Update needed. Update Ownsync on this device to resume syncing."});
				f.createDiv({cls: "ownsync-notice-actions"}).createEl("button", {text: "Update", cls: "mod-cta"})
					.addEventListener("click", () => { openPluginUpdate(); notice.hide(); });
			}), 0);
		}
		if (status === "unauthorized") say("Ownsync: the Worker rejected this vault's key. Pair this device again from one that syncs.", 15000);
		if (status === "needs owner code") say("Ownsync: the Worker refused this vault's code: it was already used or has expired. Use Settings → Ownsync → Leave this vault, then connect again with a new code from your Worker's dashboard.", 15000);
		if (status === "deleted") say("Ownsync: This vault was deleted from the Worker. Your notes stay on this device. Use Leave this vault, then set up again.", 15000);
	}

	// One note failing must not stop the rest, but the user must be able to find out.
	private problem(what: string, err: unknown): void {
		const line = `${what}: ${err instanceof Error ? err.message : String(err)}`;
		console.error("[ownsync]", what, err);
		if (!this.problems.includes(line)) say(`Ownsync: ${line}`, 10000);
		this.recentProblems = [...this.recentProblems.filter((p) => p !== line), line].slice(-20);
		this.setStatus(this.status);
	}

	clearProblems(): void {
		if (!this.problems.length) return;
		if (this.unidentifiedUpdateAt !== undefined) {
			this.app.saveLocalStorage(this.updateDismissalKey, this.unidentifiedUpdateAt);
			this.unidentifiedUpdateAt = undefined;
		}
		this.recentProblems = [];
		this.setStatus(this.status);
	}

	// About the vault's devices: stays on screen until dismissed.
	private alert(message: string): void {
		console.warn("[ownsync]", message);
		new Notice(`Ownsync: ${message}`, 0);
		this.recentProblems = [...this.recentProblems.filter((p) => p !== message), message].slice(-20);
		this.setStatus(this.status);
	}
}

class OwnsyncSettingTab extends PluginSettingTab {
	constructor(app: App, private readonly plugin: OwnsyncPlugin) {
		super(app, plugin);
	}

	private namesAsked = false; // the Worker is asked for device names once per opening of the settings

	hide(): void {
		this.plugin.onStatusChange = null;
		this.namesAsked = false;
	}

	display(): void {
		const { containerEl, plugin } = this;
		containerEl.empty();
		containerEl.addClass("ownsync-settings");
		plugin.onStatusChange = null;
		if (!plugin.hasKey()) {
			new Setting(containerEl)
				.setName("Set up Ownsync")
				.setDesc("Sync this vault between your devices, end-to-end encrypted, through your own Worker.")
				.addButton((b) => b.setButtonText("Set up").setCta().onClick(() => plugin.openSetup()));
			new Setting(containerEl)
				.setName("Recover a vault")
				.setDesc("Lost every device? Use the recovery kit you saved when you set up the vault.")
				.addButton((b) => b.setButtonText("Recover").onClick(() => new RecoverModal(plugin, () => this.display()).open()));
			this.thisDevice(containerEl);
			this.advanced(containerEl);
			return;
		}
		const status = new Setting(containerEl).setName("Status");
		const showStatus = () => {
			status.setDesc(`${plugin.describe(plugin.problems)}\nWorker: ${plugin.settings.host}`);
			status.controlEl.empty();
			if (plugin.status === "update needed") status.addButton(b => b.setButtonText("Update").setCta().onClick(() => { openPluginUpdate(); }));
			if (plugin.startupFailed) status.addButton((b) => b.setButtonText("Retry sync").onClick(() => plugin.retryStartup()));
			if (plugin.problems.length) status.addButton((b) => b.setButtonText("Clear problems").onClick(() => { plugin.clearProblems(); showStatus(); }));
			if (STUCK.includes(plugin.status)) status.addButton((b) => b.setButtonText("Leave this vault").setWarning().onClick(() => this.confirmLeave()));
		};
		showStatus();
		plugin.onStatusChange = showStatus;
		this.thisDevice(containerEl);
		this.devices(containerEl);
		this.history(containerEl);
		this.recovery(containerEl);
		this.advanced(containerEl);
		new Setting(containerEl).setName("Leave or delete").setHeading();
		new Setting(containerEl)
			.setName("Leave this vault")
			.setDesc("This device stops syncing and forgets the vault's key. Your notes stay here as ordinary files; your other devices keep syncing.")
			.addButton((b) => b.setButtonText("Leave").setWarning().onClick(() => this.confirmLeave()));
		this.deleteFromServer(containerEl);
	}

	private thisDevice(containerEl: HTMLElement): void {
		const { plugin } = this;
		new Setting(containerEl).setName("This device").setHeading();
		new Setting(containerEl)
			.setName("Device name")
			.setDesc("How your other devices, and your Worker's dashboard, show this one.")
			.addText((t) => t.setPlaceholder(plugin.deviceName).setValue(plugin.settings.deviceName).onChange((v) => plugin.setDeviceName(v)));
		new Setting(containerEl)
			.setName("Sync attachments")
			.setDesc("Images, PDFs and other files. Off: this device syncs notes only, and leaves attachments on your other devices alone.")
			.addToggle((t) => t.setValue(plugin.attachments).onChange(async (on) => { await plugin.setAttachments(on); this.display(); }));
	}

	private history(containerEl: HTMLElement): void {
		const { plugin } = this;
		const vault = async () => hex(await vaultIdOf(plugin.settings.vaultId)); // how the Worker and its dashboard know the vault
		new Setting(containerEl).setName("History").setHeading();
		new Setting(containerEl)
			.setName("Recently deleted and snapshots")
			.setDesc("Browse deleted files from the last 30 days, or inspect daily vault snapshots.")
			.addButton((b) => b.setButtonText("Recently deleted").onClick(() => plugin.openDeleted?.()))
			.addButton((b) => b.setButtonText("Vault snapshots").onClick(() => plugin.openSnapshotsModal?.()));
		new Setting(containerEl)
			.setName("Snapshots and history backup")
			.setDesc("Daily vault snapshots and history backups on your Worker are set for the whole vault, in your Worker's dashboard. Every device of this vault follows them.")
			.addButton((b) => b.setButtonText("Open dashboard").onClick(async () => openDashboard(plugin, `settings/${await vault()}`)));
		new Setting(containerEl)
			.setName("Storage on your Worker")
			.setDesc("Replaced and deleted attachments stay on your Worker until you remove them. Your dashboard shows how much, by month or year.")
			.addButton((b) => b.setButtonText("Clean up storage…").onClick(async () => openDashboard(plugin, `cleanup/${await vault()}`)));
	}

	private confirmLeave(): void {
		const target = this.plugin.vaultTarget();
		const modal = new Modal(this.app);
		modal.titleEl.setText("Leave this vault?");
		modal.contentEl.createEl("p", { text: "This device stops syncing and forgets the vault's key. To sync it again, add it from another device. If this is your only device, the copy on your Worker can no longer be opened." });
		modal.contentEl.createEl("p", { text: "Giving this device away? Remove it from another device instead." });
		const buttons = modal.contentEl.createDiv({ cls: "modal-button-container" });
		buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => modal.close());
		buttons.createEl("button", { text: "Leave", cls: "mod-warning" }).addEventListener("click", () => {
			modal.close();
			void this.plugin.leave(target).catch((err: unknown) => {
				say(`Ownsync: couldn't leave the vault: ${err instanceof Error ? err.message : String(err)}`, 10000);
			}).then(() => this.display());
		});
		modal.open();
	}

	private advanced(containerEl: HTMLElement): void {
		const { plugin } = this;
		new Setting(containerEl).setName("Advanced").setHeading();
		if (plugin.attachments) {
			let mb = String(plugin.settings.maxFileMB);
			new Setting(containerEl)
				.setName("Largest attachment (MB)")
				.setDesc("Larger files are reported and not synced. The Worker holds at most about 1 GB in all.")
				.addText((t) => { t.inputEl.addClass("ownsync-narrow"); t.setValue(mb).onChange((v) => { mb = v.trim(); }); })
				.addButton((b) => b.setButtonText("Save").onClick(async () => {
					const n = Number(mb);
					if (!(n > 0) || n > MAX_MARK) return void say(`Enter a number between 1 and ${MAX_MARK} MB.`);
					plugin.settings.maxFileMB = n;
					await plugin.saveData(plugin.settings);
					await plugin.restart();
					this.display();
				}));
		}
		if (plugin.hasKey()) new Setting(containerEl)
			.setName("Add another vault")
			.setDesc("Sync a different Obsidian vault through the same Worker. Your dashboard walks you through it.")
			.addButton((b) => b.setButtonText("Connect another vault").onClick(() => openDashboard(plugin, "connect")));
		this.vaultFacts(containerEl);
	}

	private vaultFacts(containerEl: HTMLElement): void {
		const { plugin } = this;
		if (!plugin.hasKey()) return;
		// The server, and its dashboard, know the vault by a hash of its ID; the short form is what the user types to delete it.
		const keys = plugin.session?.keys, short = keys ? shortId(keys.vaultId) : "";
		new Setting(containerEl).setName("Vault ID").setDesc(short ? `${plugin.settings.vaultId}\nOn the Worker and its dashboard: ${short}` : plugin.settings.vaultId);
		new Setting(containerEl)
			.setName("Copy diagnostics")
			.setDesc("A short report for a bug report. It names no vault, Worker, device or note, and you read it before copying.")
			.addButton((b) => b.setButtonText("Show").onClick(() => plugin.showDiagnostics()));
	}

	private deleteFromServer(containerEl: HTMLElement): void {
		if (this.plugin.session) new Setting(containerEl)
			.setName("Delete this vault from the Worker")
			.setDesc("Sync stops on every device, and the Worker's copy is gone for good. The notes on your devices stay.")
			.addButton((b) => b.setButtonText("Delete from Worker").setWarning().onClick(() => this.confirmDelete()));
	}

	private confirmDelete(): void {
		const { plugin } = this;
		const keys = plugin.session?.keys;
		if (!keys) return;
		const target = plugin.vaultTarget(), short = shortId(keys.vaultId);
		const modal = new Modal(this.app);
		modal.titleEl.setText("Delete this vault from the Worker?");
		modal.contentEl.createEl("p", { text: "Sync stops on every device of this vault. The notes on each device stay there as ordinary files. The copy on your Worker is deleted and can't be restored, and this vault can't be synced again: to sync these notes, set up a new vault." });
		modal.contentEl.createEl("p", { text: `To confirm, type the vault's short ID: ${short}` });
		new Setting(modal.contentEl).setName("Short ID").addText((t) => t.onChange((v) => { del.disabled = v.trim().toUpperCase() !== short; }));
		const buttons = modal.contentEl.createDiv({ cls: "modal-button-container" });
		buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => modal.close());
		const del = buttons.createEl("button", { text: "Delete from Worker", cls: "mod-warning" });
		del.disabled = true;
		del.addEventListener("click", () => {
			modal.close();
			void plugin.deleteFromServer(target).then(
				() => say("Ownsync: the vault was deleted from the Worker. Your notes stay on this device.", 10000),
				(err: unknown) => say(`Ownsync: couldn't delete the vault: ${err instanceof Error ? err.message : String(err)}`, 10000),
			).then(() => this.display());
		});
		modal.open();
	}

	private devices(containerEl: HTMLElement): void {
		const { plugin } = this;
		const keys = plugin.session?.keys, head = keys?.state.head;
		new Setting(containerEl).setName("Devices").setDesc("Who paired each device, and when, is what the pairing device reported; it isn't verified. A stolen device can pair others until you remove it.").setHeading();
		if (keys && head) {
			const me = hex(keys.me.id);
			const label = (id: Uint8Array) => { const short = shortId(id), given = plugin.deviceNames.get(short); return given ? `${given} (${short})` : short; };
			const name = (id: Uint8Array) => (hex(id) === me ? "this device" : label(id));
			if (!this.namesAsked) {
				this.namesAsked = true;
				void plugin.refreshNames().then((changed) => { if (changed) this.display(); });
			}
			for (const m of head.members) {
				const left = plugin.leftDevices.has(shortId(m.id)) ? "Left this vault. " : "";
				const paired = `Paired ${new Date(m.pairedAt).toLocaleString()} by ${hex(m.pairedBy) === hex(m.id) ? "itself" : name(m.pairedBy)}.`;
				const row = new Setting(containerEl)
					.setName(`${label(m.id)}${hex(m.id) === me ? " (this device)" : ""}`)
					.setDesc(left + paired);
				if (hex(m.id) !== me) row.addButton((b) => b.setButtonText("Remove").onClick(async () => { await removeDevice(plugin, m.id); this.display(); }));
			}
		}
		new Setting(containerEl)
			.setName("Add a device")
			.setDesc("Your phone, tablet or another computer. Anyone you add can read and change every note.")
			.addButton((b) => b.setButtonText("Add a device").setCta().onClick(() => void showPairingCode(plugin)));
		new Setting(containerEl)
			.setName("Dashboard")
			.setDesc("When each device last synced, conflicts, and how much of Cloudflare's free plan you use. Sign in with your passkey.")
			.addButton((b) => b.setButtonText("Open dashboard").onClick(() => openDashboard(plugin)));
	}

	private recovery(containerEl: HTMLElement): void {
		const head = this.plugin.session?.keys.state.head;
		if (!head) return;
		new Setting(containerEl).setName("Recovery key").setHeading();
		new Setting(containerEl)
			.setName(head.recoveryPub ? "Replace the recovery key" : "Set up a recovery key")
			.setDesc(head.recoveryPub ? "One is set up. Replace it if someone else may have seen it." : "Without one, losing every device loses the vault.")
			.addButton((b) => b.setButtonText(head.recoveryPub ? "Replace" : "Set up").onClick(async () => { await replaceRecovery(this.plugin); this.display(); }));
	}

}
