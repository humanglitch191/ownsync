import {type App, Modal, Notice, Platform, Plugin, TFile, apiVersion, requestUrl, requireApiVersion, setIcon} from 'obsidian';
import {type Extension} from '@codemirror/state';
import {NAMES_INTERVAL,newerRelease,parseUpdateReport,pluginUpdate,releaseNotes,releaseVersion,reportStale,workerUpdate,type UpdateView} from '../ui/updates';
import {say} from '../notice';
import {type VaultSettings,carryOver,cleanName,deviceNames,followedSettings,vaultSettings} from '../ui/memberSettings';
import {hex,unhex} from '../../../protocol/ownsync';
import {createVault,showRemovedDevice,exportRemovedNotes} from '../devices';
import {redactProblem} from '../diagnostics';
import {IdbStore} from '../idbStore';
import {type KeyPorts,type KeyState,VaultKeys,shortId,vaultIdOf} from '../keys';
import {noteUrl,parseOpenLink,parseSetupLink,trimHost} from '../links';
import {handlePairLink,showPairingCode,type PairingPreferences} from '../pairing';
import {SetupModal,openDashboard} from '../setup';
import {selectableText} from '../ui/selectableText';
import {ListModal} from '../ui/listModal';
import {Flow} from '../ui/flow';
import {deletedList,historyList} from '../ui/recovery';
import {ClashBanners} from '../ui/clashBanners';
import {dayOf} from '../engine/calendar';
import {snapshotsToPrune} from '../../../server/src/snapshots';
import {mobileBackup,newUnsentExportFolder} from '../import/mobileBackup';
import {writePrivateExport} from '../import/writer';
import {confirmUnsentExport, reviewPrivateCopies, type PrivateCopy} from '../ui/privateCopies';
import {moveScreen} from './moveScreen';
import {Files} from '../adapter/files';
import {loadMoveReader} from 'ownsync:move-reader';
import {SessionScreens} from '../ui/sessionScreens';
import type {Status} from '../engine/client/connection';
import {SHORT_ID_BYTES} from '../../../server/src/wire';
import {VaultSession} from '../session';
import {TypingStore} from '../adapter/typingCopy';
import {ClientDatabase} from '../engine/client/database';
import type {UpgradeProgress} from '../engine/client/upgrade';
import {VaultClient} from '../engine/client/vault';
import {OpenBudget} from '../engine/client/seal';
import {fetchRecords} from '../engine/client/membership';
import {StatusFlow,StatusModal,upgradeStatus,type SyncStatusState} from '../ui/status';
import {OwnsyncSettingTab} from './settingsTab';
export {OwnsyncSettingTab};

declare const OWNSYNC_OPEN_BYTES:number;

type State = Status | "not set up" | "starting";
type VaultTarget = { host: string; vaultId: string };
type PendingLeave = VaultTarget & { device: string; proof: string };
export const UNFINISHED_MOVE = "The move isn’t finished on this device. Finish the move, then leave, or disable Ownsync. Your notes stay as ordinary files, and your private work and key stay here.";
export const OTHER_IDENTITY = "The 0.2.6 store belongs to another device identity and is being kept.";
async function identityIn(name:string){
    const store=new IdbStore(name);
    try{return await store.get<KeyState>('keys')}finally{await store.close()}
}
const PENDING_LEAVES = "ownsync-pending-leaves";
const deviceOS = () => Platform.isIosApp ? "iOS" : Platform.isAndroidApp ? "Android" : Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : Platform.isLinux ? "Linux" : "";
export const openPluginUpdate = () => window.open("obsidian://show-plugin?id=ownsync");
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
export const STUCK: State[] = ["unauthorized", "needs owner code", "deleted"];
const STATUS_TEXT: Partial<Record<State, string>> = {
	"update needed": "Update needed",
	"daily limit": "Vault setup paused until the daily limit resets at midnight UTC",
	unauthorized: "the Worker rejected this vault's key",
	"needs owner code": "the Worker refused this vault's code",
	removed: "this device was removed from the vault",
	frozen: "paused: choose between two changes to the device list",
	deleted: "deleted on the Worker",
};

type Session = VaultSession & { keys:VaultKeys; target:VaultTarget; transport:{readonly status:Status;offer():void;connect():void;disconnect():void} };
type LocalUpgrade = {
    active:boolean;
    ready:boolean;
    vaultId:string;
    replica?:string;
    prior?:{replica:string; progress:UpgradeProgress};
    progress?:UpgradeProgress;
    paint?:number;
};
type NamesReply = { latest?: unknown; worker?: unknown; names?: unknown; settings?: unknown; left?: unknown; updateNeeded?: unknown; unidentifiedUpdateAt?: unknown; removedDevice?: unknown; updateStatus?: unknown };
const unsafeExportName = new RegExp(String.raw`[<>:"|?*\\${String.fromCharCode(0)}-${String.fromCharCode(31)}]`, "g");

export function sanitizeExportName(name: string): string {
	return name.replace(unsafeExportName, "_");
}

export default class OwnsyncPlugin extends Plugin {
	// Only the creating device may send the owner code. Paired devices must never create a vault.
	settings = { host: "", vaultId: "", deviceName: "", createdHere: "", maxFileMB: 20, attachments: true, backUpHistoryToWorker: true, snapshots: false, welcomed: false };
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
		if (at <= Number(this.loadUpdateStorage(this.updateDismissalKey) ?? 0) || at <= (this.unidentifiedUpdateAt ?? 0)) return;
		this.unidentifiedUpdateAt = at;
		this.setStatus(this.status);
	}
	private ribbonEl!: HTMLElement;
	private settingsTab?: OwnsyncSettingTab;
	onStatusChange: (() => void) | null = null; // the open settings tab, if any

	private ringId(vaultId: string): string {
		return `ownsync-ring-${vaultId.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
	}

	hasKey(): boolean {
		return !!this.settings.vaultId && !!this.app.secretStorage.getSecret(this.ringId(this.settings.vaultId));
	}

	/** The name this device reports to the dashboard and the vault's device list. */
	async setDeviceName(name: string): Promise<void> {
		this.settings.deviceName = name;
		await this.saveData(this.settings);
		await this.reportNames();
	}

	get deviceName(): string {
		const os = deviceOS();
		return cleanName(this.settings.deviceName) || (os ? `Obsidian on ${os}` : "Obsidian");
	}

	async onload(): Promise<void> {
		const data = ((await this.loadData()) ?? {}) as Partial<typeof this.settings>;
		if (this.lifetime.signal.aborted) return;
		for (const [key, fallback] of Object.entries(this.settings)) {
			Object.assign(this.settings, { [key]: data[key as keyof typeof data] ?? fallback });
		}
		this.settings.welcomed = data.welcomed ?? !!data.host;


        if(typeof OWNSYNC_OPEN_BYTES!=='number'||!Number.isSafeInteger(OWNSYNC_OPEN_BYTES)||OWNSYNC_OPEN_BYTES<=0){
            new Notice("Ownsync cannot start without a configured memory allowance.",0);
            throw Error("Missing Ownsync memory allowance");
        }
        const show=()=>this.hasKey()?this.openStatus():this.openSetup();
        this.flow=new StatusFlow({
            open:target=>this.openList(target),
            retryNow:async()=>{if(this.session)this.session.client.connect();else await this.restart()},
            showDetails:()=>this.showDiagnostics(),
            updateAction:kind=>this.openUpdate(kind),
            releaseNotes:version=>this.openReleaseNotes(version),
            fetch:async id=>{await this.session?.client.retryItem(id);return 'done'}
        },s=>say(s),Platform.isPhone);
        this.flow.mountBar(this.addStatusBarItem(),show);
        this.ribbonEl=this.addRibbonIcon(STATUS_ICON[this.status],'Ownsync',show);
        this.settingsTab = new OwnsyncSettingTab(this.app, this);
        this.addSettingTab(this.settingsTab);
        this.registerEditorExtension(this.extensions);
        this.registerEvent(this.app.workspace.on('layout-change',()=>this.banners?.layout()));
        this.registerEvent(this.app.workspace.on('file-open',()=>this.banners?.layout()));
        this.registerDomEvent(window,'online',()=>{void this.retryLeaveReports()});
        this.registerDomEvent(activeDocument,'visibilitychange',()=>{
            if(!activeDocument.hidden){void this.reportNames().catch(()=>{});this.snapshotDue();this.refreshUpdateAge()}
        });
        this.registerInterval(window.setInterval(() => this.pollNames(), 60_000));
        this.addCommand({id:'show-note-history',name:'Show note history',callback:()=>this.openHistory()});
        this.addCommand({id:'recently-deleted-notes',name:'Recently deleted notes',callback:()=>this.openDeleted()});
        this.addCommand({id:'vault-snapshots',name:'Vault snapshots',callback:()=>this.openSnapshotsModal()});
        this.addCommand({id:'unsaved-typing',name:'Unsaved typing',callback:()=>this.screens?.openTyping()});
        this.addCommand({id:'missing-files',name:'Gone from this device',callback:()=>this.screens?.openMissing()});
        this.addCommand({id:'show-status',name:'Show sync status',callback:()=>this.hasKey()?this.openStatus():say('Ownsync: not set up')});
        this.addCommand({id:'review-clashes',name:'Review clashes',callback:()=>this.screens?.openClashes()});
		this.addCommand({ id: "copy-diagnostics", name: "Show diagnostics", callback: () => this.showDiagnostics() });
		// Paired from a link opened elsewhere (a QR code, the browser): the Set up screen has nothing left to do.
		this.registerObsidianProtocolHandler("ownsync-pair", (params) => void handlePairLink(this, params).then((ok) => { if (ok) this.setup?.close(); }));
		// Any web page can open this link: it only ever opens a note of this vault.
		this.registerObsidianProtocolHandler("ownsync-open", (params) => void this.openNoteLink(params));
		this.addCommand({ id: "copy-url", name: "Show note link", checkCallback: (checking) => {
			const file = this.app.workspace.getActiveFile(), id = file && this.noteAt(file.path);
			return !!id && (checking || this.showNoteLink(id), true);
		} });
		this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
			if(file instanceof TFile)menu.addItem(i=>i.setTitle("Show history").onClick(()=>this.openHistory(file.path)));
			const id = this.noteAt(file.path);
			if (id) menu.addItem((item) => item.setTitle("Show note link").setIcon("link").onClick(() => this.showNoteLink(id)));
		}));
		this.registerObsidianProtocolHandler("ownsync-setup", (params) => {
			if (this.hasKey()) return void say("This vault already syncs with Ownsync, so the setup link was ignored.", 8000);
			this.openSetup(parseSetupLink(params) ?? "");
		});
		this.addCommand({ id: "set-up", name: "Set up", checkCallback: (checking) => !this.hasKey() && (checking || this.openSetup(), true) });
		this.addCommand({ id: "pair-device", name: "Add a device", checkCallback: (checking) => this.hasKey() && (checking || void showPairingCode(this), true) });
		this.addCommand({ id: "open-dashboard", name: "Open dashboard", checkCallback: (checking) => this.hasKey() && (checking || openDashboard(this), true) });
		this.addCommand({ id: "clear-problems", name: "Clear sync problems", checkCallback: (checking) => this.problems.length > 0 && (checking || (this.clearProblems(), true)) });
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
			if (this.session){await this.restartSession();if(on)await this.session?.client.retrySizePaused()}
			else this.refreshSettingsDefinitions();
		});
	}


    private extensions:Extension[]=[];
    private flow!:StatusFlow;
    private panel?:StatusModal;
    private openStatus(){
        if(this.flow.redraw)return;
        void this.refreshNames().catch(()=>{});
        this.panel=new StatusModal(this.app,this.flow);this.panel.open();this.refreshStatus();
    }
    private screens?:SessionScreens;
    private banners?:ClashBanners;
    private snapshotSchedule?: {session:Session; completedDay?:number; taking?:Promise<void>};
    private snapshotDue(){
        const s=this.session;
        if(!s||this.status!=='synced'||!this.snapshotsOn())return;
        const day=dayOf(Date.now());
        const schedule=this.snapshotSchedule?.session===s
            ? this.snapshotSchedule
            : (this.snapshotSchedule={session:s});
        if(schedule.taking||schedule.completedDay===day)return;
        const active=()=>this.session===s&&this.status==='synced'&&this.snapshotsOn();
        const complete=async()=>{
            if(this.session!==s)return;
            await s.client.snapshotDayDone(day);
            schedule.completedDay=day;
        };
        // Install the guard before the client can reenter through a change notification.
        schedule.taking=Promise.resolve().then(async()=>{
            if(!active())return;
            await s.client.settled();
            if(!active())return;
            // A previous session may have completed the day for this device.
            if(await s.client.snapshotDayCached(day)){schedule.completedDay=day;return}
            if(!active())return;
            const snapshots=await s.client.snapshots(),refs:{item:string;rev:number}[]=[],names:string[]=[];
            if(!active())return;
            if(!snapshots.some(m=>dayOf(m.at)===day)){
                for(const item of (await s.ids()).sort()){
                    if(!active())return;
                    const {state,missing}=await s.review(item);
                    if(missing||state.placement||state.intent&&!state.intent.installed||state.attempts?.length)return;
                    if(state.base.path&&!state.base.deleted&&state.base.rev){refs.push({item,rev:state.base.rev});names.push(state.base.path)}
                }
                if(!refs.length||!active())return;
                try{await s.client.snapshotPut(refs,names)}
                catch(e){
                    // The Worker already holds today's snapshot: the listing was stale, and the day is done either way.
                    if(!(e instanceof Error && e.message==="Worker refused: day"))throw e;
                    await complete();return
                }
            }
            if(!active())return;
            for(const m of snapshotsToPrune(snapshots.map(m=>({id:m.id,day:dayOf(m.at),size:0,complete:true})),day)){
                if(!active())return;
                await s.client.snapshotDelete(m.id);
            }
            await complete();
        }).catch(e=>{if(this.session===s)this.problem('taking a snapshot',e)}).finally(()=>schedule.taking=undefined);
    }
    openDeleted(){return this.screens?this.screens.recovery('deleted'):this.showLocalHistory()}
    openSnapshotsModal(){return this.screens?this.screens.recovery('snapshots'):say('Set up Ownsync to view vault snapshots.')}
    private openList(name:string){
        if(name==='missingFiles')this.screens?.openMissing();
        else if(name==='unsavedOffers')this.screens?.openTyping(()=>this.refreshStatus());
        else if(name==='clashes')this.screens?.openClashes();
    }
    private localHistory?:Modal;
    private showLocalHistory(path?:string){
        if(this.localHistory)return;
        const file=path && this.app.vault.getFileByPath(path);
        const modal=file?new ListModal(this.app,new Flow(historyList({
            history:async()=>[{id:file.path,label:'Now',current:true,restorable:false}],
            previewVersion:async()=>this.app.vault.read(file),restoreVersion:async()=>'changed'
        }),say)):new ListModal(this.app,new Flow(deletedList({deleted:async()=>[],previewDeleted:async()=>undefined,restoreDeleted:async()=>'changed'}),say));
        const close=modal.onClose.bind(modal);modal.onClose=()=>{close();this.localHistory=undefined};
        this.localHistory=modal;modal.open();
    }
    private openHistory(path=this.app.workspace.getActiveFile()?.path){
        if(this.screens)this.screens.recovery('history',path?this.noteAt(path):undefined);else this.showLocalHistory(path);
    }
    snapshotsOn=()=>followedSettings(this.vaultSettings,this.settings).snapshots;
    noteAt=(path:string)=>this.session?.itemAt(path);
    pathOf=(id:string)=>this.session?.pathOf(id);
	private sentNames = "";
	private namesAt = 0;
	private namesRead?: { json: string };
	private namesReconnect = false;
	private workerReport?: string;
	private updateReport?: ReturnType<typeof parseUpdateReport>;
	private observedWorker?: string;
	private runningWorker?: string;
	private latestRelease?: string;
	private workerUpdated = false;
	private updateStale = false;
	private namesPollAt = 0;

	private pollNames() {
		if (this.lifetime.signal.aborted || activeDocument.hidden || this.status !== "synced" || !this.session) return;
		this.refreshUpdateAge();
		const now = Date.now();
		if (now - Math.max(this.namesAt, this.namesPollAt) < NAMES_INTERVAL) return;
		this.namesPollAt = now;
		void this.reportNames().catch(() => {});
	}

	private refreshUpdateAge() {
		const stale = reportStale(this.updateReport);
		if (stale === this.updateStale) return;
		this.updateStale = stale;
		this.refreshStatus();
		this.offerUpdates();
	}

	/** The vault's settings, from the Worker's last names reply; undefined from an older Worker (or before it answers). */
	private vaultSettings: VaultSettings | undefined;

	/** The owner's dashboard receives the device and vault names in plaintext. */
	async reportNames(): Promise<void> {
		const session = this.session;
		if (!session || (this.namesReconnect &&
			(this.status === "offline" || this.status === "connecting" || this.status === "catching up"))) return;
		const { keys, target: { host, vaultId } } = session;
		const current = () => session === this.session && host === this.settings.host && vaultId === this.settings.vaultId;
		if (!current()) return;
		// Only while caught up, this device's earlier choice, which the Worker keeps if the vault has none yet.
		const settings = this.status==="synced" ? carryOver(this.settings) : undefined;
		const removedDevice = keys.state.dashboardRemovals?.[0];
		const json = JSON.stringify({ device: shortId(keys.me.id), name: this.deviceName, vault: this.app.vault.getName(), settings, removedDevice });
		if (json === this.sentNames && Date.now() - this.namesAt < NAMES_INTERVAL) return;
		if (this.namesRead?.json === json) return;
		const read = this.namesRead = { json };
		const currentRead = () => this.namesRead === read && current();
		let reply: NamesReply | undefined;
		try {
			const token = await keys.token();
			if (!currentRead()) return;
			const body = new Uint8Array([...token, ...new TextEncoder().encode(json)]);
			const res = await requestUrl({ url: `${host}/vault/${hex(keys.vaultId)}/names`, method: "POST", body: body.buffer, throw: false }).catch(() => null);
			if (!currentRead()) return;
			try {
				const data: unknown = res?.status === 200 ? res.json : undefined;
				if (data && typeof data === "object" && !Array.isArray(data)) reply = data;
			} catch { /* The response could not be read as JSON. */ }
			if (removedDevice && reply?.removedDevice === removedDevice) await keys.reportedDashboardRemoval(removedDevice);
			if (!currentRead()) return;
		} finally {
			if (this.namesRead === read) this.namesRead = undefined;
		}
		if (!reply) {
			this.workerReport = "Couldn’t confirm the sync server version.";
			this.refreshStatus();
			return;
		}
		this.sentNames = json;
		this.namesAt = Date.now();
		this.vaultSettings = vaultSettings(reply.settings);this.snapshotDue();
		const worker = typeof reply.worker === "string" && /^\d+\.\d+\.\d+$/.test(reply.worker) ? reply.worker : undefined;
		this.runningWorker = releaseVersion(worker);
		const installed = this.runningWorker && this.observeWorker(this.runningWorker);
		this.latestRelease = releaseVersion(reply.latest);
		this.updateReport = parseUpdateReport(reply.updateStatus);
		this.updateStale = reportStale(this.updateReport);
		const description = `Worker ${worker}${this.localUpgrade?.progress ? "" : " (last known)"}`;
		this.workerReport = !worker ? "Sync server version unknown."
			: worker === "0.2.17" ? `${description} supports standard vault sync. Open the Worker dashboard for update options.`
			: description;
		session.rememberWorkerVersion(worker);
		const names = deviceNames(reply.names);
		const left = new Set(Array.isArray(reply.left) ? reply.left.filter((id): id is string => typeof id === "string" && /^[0-9A-F]{8}$/.test(id)) : []);
		const deviceListChanged = names.size !== this.deviceNames.size || left.size !== this.leftDevices.size ||
			[...names].some(([id, name]) => this.deviceNames.get(id) !== name) || [...left].some(id => !this.leftDevices.has(id));
		this.deviceNames = names;
		this.leftDevices = left;
		if (deviceListChanged) this.refreshSettingsDefinitions();
		this.refreshStatus();
		this.unidentifiedUpdate(reply.unidentifiedUpdateAt);
		if (Array.isArray(reply.updateNeeded)) {
			const refused = new Set(reply.updateNeeded.filter((id): id is string => typeof id === "string" && /^[0-9A-F]{8}$/.test(id) && !this.leftDevices.has(id)));
			for (const id of this.refusedDevices) if (!refused.has(id)) this.deviceUpdateNeeded(id, false);
			for (const id of refused) this.deviceUpdateNeeded(id, true);
		}
		this.offerUpdates(installed);
	}

	/** Names the devices gave themselves, by short ID, as the Worker last reported them (unverified, like "paired by"). */
	deviceNames = new Map<string, string>();
	leftDevices = new Set<string>();
	private refusedDevices = new Set<string>();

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

	private updateNotice?: { notice: Notice; keys: string[]; content: string };
	private updateSuccess?: Notice;
	private shownUpdates = new Set<string>();

	private loadUpdateStorage(key: string): unknown {
		try { return this.app.loadLocalStorage?.(key); }
		catch { return undefined; }
	}

	private saveUpdateStorage(key: string, value: string | number | boolean): void {
		try { this.app.saveLocalStorage?.(key, value); }
		catch { /* Update history and dismissals are optional. */ }
	}

	private observeWorker(running: string): string | undefined {
		const key = "ownsync-observed-worker:" + JSON.stringify(this.vaultTarget());
		const observed = this.observedWorker ?? releaseVersion(this.loadUpdateStorage(key));
		const advanced = newerRelease(running, observed);
		this.workerUpdated = advanced || (this.workerUpdated && running === observed);
		// Keep the highest observed version so a rollback and recovery cannot repeat a success notice.
		this.observedWorker = !observed || advanced ? running : observed;
		if (this.observedWorker !== observed) this.saveUpdateStorage(key, running);
		return advanced ? running : undefined;
	}

	private openUpdate(kind: UpdateView["kind"]) {
		if (kind === "plugin") openPluginUpdate();
		else openDashboard(this, "updates");
	}

	private openReleaseNotes(version: string) {
		const url = releaseNotes(version);
		if (url) window.open(url);
	}

	private updateViews(): UpdateView[] {
		const plugin = pluginUpdate(this.latestRelease, this.manifest?.version, this.status === "update needed");
		const worker = workerUpdate(this.runningWorker, this.latestRelease, this.updateReport, this.workerUpdated);
		return [plugin, worker].filter((view): view is UpdateView => !!view);
	}

	private hideUpdateNotice() {
		this.updateNotice?.notice.hide();
		this.updateNotice = undefined;
	}

	private offerUpdates(installed?: string, dismissed?: string) {
		const scope = JSON.stringify(this.vaultTarget());
		const previous = this.updateNotice;
		const rows = this.updateViews().flatMap(view => {
			if (!view.notice) return [];
			const version = view.notice === "required"
				? JSON.stringify([this.manifest?.version, view.version])
				: view.version ?? this.runningWorker;
			const key = `ownsync-dismissed-release:${scope}:${view.kind}:${view.notice}:${version ?? "unknown"}`;
			if (key === dismissed || this.loadUpdateStorage(key) === true) return [];
			const stillVisible = previous?.keys.includes(key) && previous.notice.containerEl?.isConnected;
			if (!stillVisible && this.shownUpdates.has(key)) return [];
			return [{ view, key }];
		});
		const keys = rows.map(row => row.key);
		const sameKeys = previous && JSON.stringify(keys) === JSON.stringify(previous.keys);
		const success = installed ? `Worker updated to ${installed}.` : undefined;
		const content = JSON.stringify([success, rows]);
		if (sameKeys && previous.content === content) return;
		if (!rows.length) {
			this.hideUpdateNotice();
			if (success) {
				this.updateSuccess?.hide();
				this.updateSuccess = new Notice(success, 4000);
			}
			return;
		}
		this.updateSuccess?.hide();
		this.updateSuccess = undefined;
		const fragment = createFragment(f => {
			if (success) f.createDiv({ text: success });
			for (const { view, key } of rows) {
				f.createDiv({ text: `${view.title}. ${view.detail}` });
				const actions = f.createDiv({ cls: "ownsync-notice-actions" });
				actions.createEl("button", { text: view.action, cls: "mod-cta" }).addEventListener("click", () => {
					this.openUpdate(view.kind);
					if (rows.length === 1) this.hideUpdateNotice();
				});
				if (view.version) {
					const release = view.version;
					actions.createEl("button", { text: "Release notes" }).addEventListener("click", () => this.openReleaseNotes(release));
				}
				actions.createEl("button", { text: "Dismiss" }).addEventListener("click", () => {
					this.saveUpdateStorage(key, true);
					this.offerUpdates(undefined, key);
				});
			}
		});
		if (sameKeys) {
			previous.notice.setMessage(fragment);
			previous.content = content;
			return;
		}
		this.hideUpdateNotice();
		for (const key of keys) {
			this.shownUpdates.add(key);
			if (this.shownUpdates.size > 32) this.shownUpdates.delete(this.shownUpdates.values().next().value!);
		}
		this.updateNotice = { notice: new Notice(fragment, 0), keys, content };
	}

	/** A note's web link, for anyone who syncs this vault. */
	private showNoteLink(noteId: string): void {
		const url = noteUrl(this.settings.host, this.settings.vaultId, noteId);
		const modal = new Modal(this.app);
		modal.titleEl.setText("Note link");
		modal.contentEl.createEl("p", { text: "This link opens the note for anyone in this vault." });
		selectableText(modal.contentEl, "Note link", url, 3);
		modal.open();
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
	openSetup(code = ""): void {
		this.setup?.close();
		(this.setup = new SetupModal(this, code)).open();
	}

	onunload(): void {
		this.lifetime.abort();this.hideUpdateNotice();this.updateSuccess?.hide();this.panel?.close();this.localHistory?.close();this.setup?.close();
		const stopped = this.stopSession();
		void Promise.all([this.transitions, stopped]).catch(error => console.error("Ownsync could not finish shutting down", error));
	}

	private transition(work: () => Promise<void>) {
		const next = this.transitions.then(() => {
			if (!this.lifetime.signal.aborted) return work();
		});
		this.transitions = next.catch(() => {});
		return next;
	}

	private refreshSettingsDefinitions = () => {
		if (this.lifetime.signal.aborted || !this.settingsTab) return;
		if (requireApiVersion("1.13.0")) this.settingsTab.update();
	};

	private setSession(session: Session | null): void {
		this.session?.keys.removeEventListener("membership", this.refreshSettingsDefinitions);
		// A replacement session needs its own Worker version discovery.
		this.sentNames = "";
		this.namesRead = undefined;
		this.namesReconnect = false;
		this.workerReport = undefined;
		this.runningWorker = this.observedWorker = this.latestRelease = undefined;
		this.updateReport = undefined;
		this.workerUpdated = this.updateStale = false;
		this.namesAt = this.namesPollAt = 0;
		this.hideUpdateNotice();
		this.updateSuccess?.hide();
		this.updateSuccess = undefined;
		this.session = session;
		this.snapshotSchedule = undefined;
		session?.keys.addEventListener("membership", this.refreshSettingsDefinitions);
		this.refreshSettingsDefinitions();
	}

	private stopSession(): Promise<void> {
		this.stopUpgradePaint();
		this.localUpgrade = undefined;
		if (!this.session) return Promise.resolve();
		const stopped = this.session.stop();
		this.setSession(null);
		return stopped;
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
		const previous = this.localUpgrade;
		await this.stopSession();
		if (this.lifetime.signal.aborted) return;
		this.startupFailed = false;
		this.recentProblems = [];
		this.vaultSettings = undefined;
		const { host, vaultId } = this.settings;
		if (!host || !vaultId || !this.hasKey()) return this.setStatus("not set up");
		this.setStatus("starting");
		const prior = previous?.vaultId === vaultId
			? previous.replica && previous.progress?.phase === 'attention'
				? {replica:previous.replica,progress:previous.progress}
				: previous.prior
			: undefined;
		const upgrade:LocalUpgrade = {active:true,ready:false,vaultId,prior};
		this.localUpgrade = upgrade;
		try {
			const session = await this.start(host, vaultId, upgrade);
			if (this.lifetime.signal.aborted) await session.stop();

		} catch (err) {
			if (!this.lifetime.signal.aborted) {
				this.stopUpgradePaint();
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

    private identityName(vaultId:string){
        // Obsidian uses this installation ID for the vault's local storage namespace.
        const id=(this.app as App & {appId:string}).appId;
        if(!id)throw Error('Vault installation identity unavailable');
        return 'ownsync-engine:'+id+':'+vaultId;
    }
    private requireLeaveVaultId(vaultId:string){
        if(!parseOpenLink({vaultId,note:vaultId}))throw Error('Invalid saved vault ID.');
    }
    async legacyLeave(vaultId:string){
        this.requireLeaveVaultId(vaultId);
        const name='ownsync:'+vaultId;
        const databases=await indexedDB.databases();
        if(!databases.some(db=>db.name===name))return;
        const old=await identityIn(name);
        if(!old)return;
        const engine=this.identityName(vaultId);
        const installed=databases.some(db=>db.name===engine)&&await identityIn(engine);
        if(!installed)return this.app.secretStorage.getSecret(this.ringId(vaultId))?'unfinished':undefined;
        return hex(old.me.id)===hex(installed.me.id) && hex(old.me.pub)===hex(installed.me.pub)?'moved':'other';
    }
    private localUpgrade?:LocalUpgrade;
    private get upgradeForVault(){
        const upgrade=this.localUpgrade;
        return upgrade?.vaultId===this.settings.vaultId ? upgrade : undefined;
    }
    private get priorUpgradeReview(){
        const upgrade=this.upgradeForVault;
        return upgrade?.prior && upgrade.replica===upgrade.prior.replica ? upgrade.prior.progress : undefined;
    }
    private isCurrentUpgrade(upgrade:LocalUpgrade){
        return upgrade.active && upgrade===this.localUpgrade && upgrade.vaultId===this.settings.vaultId && !this.lifetime.signal.aborted;
    }
    private stopUpgradePaint(){
        const upgrade=this.localUpgrade;
        if(!upgrade)return;
        upgrade.active=false;
        if(upgrade.paint!==undefined)window.clearTimeout(upgrade.paint);
        upgrade.paint=undefined;
    }
    private reportUpgrade(upgrade:LocalUpgrade,progress:UpgradeProgress){
        const current=()=>this.isCurrentUpgrade(upgrade);
        if(!current())return;
        const phaseChanged=upgrade.progress?.phase!==progress.phase;
        upgrade.progress=progress;
        if(progress.phase==='attention'||progress.phase==='verified')upgrade.prior=undefined;
        const paint=()=>{
            upgrade.paint=undefined;
            if(!current())return;
            this.refreshRibbon();
            this.refreshStatus();
        };
        if(phaseChanged){
            if(upgrade.paint!==undefined)window.clearTimeout(upgrade.paint);
            paint();
        }else if(upgrade.paint===undefined){
            upgrade.paint=window.setTimeout(paint,100);
        }
    }
    private acceptUpgradeReceipt(upgrade:LocalUpgrade){
        if(!this.isCurrentUpgrade(upgrade)||!upgrade.prior||upgrade.replica!==upgrade.prior.replica)return;
        upgrade.prior=undefined;
        upgrade.progress=undefined;
        this.refreshRibbon();
        this.refreshStatus();
    }
    private bindUpgradeReplica(upgrade:LocalUpgrade,replica:string){
        upgrade.replica=replica;
        if(upgrade.prior?.replica!==replica){
            upgrade.prior=undefined;
            return;
        }
        if(this.isCurrentUpgrade(upgrade)){
            this.refreshRibbon();
            this.refreshStatus();
        }
    }
    private async start(host:string,vaultId:string,upgrade:LocalUpgrade):Promise<Session>{
        const store=new IdbStore(this.identityName(vaultId));
        try{
            let state=await store.get<KeyState>('keys');
            const moving=!state;
            // Fail before reading legacy data, opening keys, enrolling or starting a session.
            const moveReader=moving?loadMoveReader():undefined;
            if(moving){
                state=await identityIn('ownsync:'+vaultId);
                if(!state)throw Error('This device has no saved vault identity.');
            }
            const ports=this.ports(store,vaultId);
            let stagingMove=moving, stagedRing:string|undefined;
            const keys=await VaultKeys.open(vaultId,{
                ...ports,load:async()=>state,
                save:async value=>{if(!stagingMove)await ports.save(value)},
                loadRing:()=>stagedRing??ports.loadRing(),
                saveRing:value=>{if(stagingMove)stagedRing=value;else ports.saveRing(value)}
            },{
                onAlert:m=>{if(stagingMove)new Notice(m,0);else this.alert(m)},onProblem:(what,e)=>this.problem(what,e)
            });
            const prefix=this.identityName(vaultId)+':'+hex(keys.me.id);
            this.bindUpgradeReplica(upgrade,prefix);
            const clientDB=new ClientDatabase(prefix,indexedDB,moving?undefined:progress=>this.reportUpgrade(upgrade,progress),
                moving?undefined:()=>this.acceptUpgradeReceipt(upgrade));
            // One-time migration: an installation interrupted mid-setup kept its owner code in localStorage.
            const storedCode=this.app.loadLocalStorage("ownsync-owner-code") as string|null;
            if(storedCode!==null){
                this.app.secretStorage.setSecret("ownsync-owner-code",storedCode);
                this.app.saveLocalStorage("ownsync-owner-code",null);
            }
            const ownerCode=this.app.secretStorage.getSecret("ownsync-owner-code")??"";
            // What the owner's dashboard shows for this device: the plugin's version, then what kind of device it is.
            const version=this.manifest.version+(Platform.isMobile?' mobile':'')+(this.settings.attachments?'':' notes-only');
            const engine=new VaultSession(this.app,host,keys,clientDB,new TypingStore(prefix+'-typing',indexedDB,error=>this.durability(error)),hex(keys.me.id),new OpenBudget(OWNSYNC_OPEN_BYTES),{
                deviceName:()=>this.deviceName,
                status:s=>{if(this.session===session)this.setStatus(s)},
                problem:(id,e)=>{if(this.session===session)this.problem(id && session.pathOf(id)||'sync',e)},
                itemStatus:()=>this.refreshStatus(),
                changed:(id,state)=>{if(this.session===session){this.banners?.changed(id,state.base.op);this.snapshotDue();if(this.flow.redraw)this.refreshStatus()}},
                notice:async n=>{
                    if(this.session!==session)throw Error('Vault closed before notice was shown');
                    if(n.type==='clash'){new Notice('Two versions of '+(n.path??n.item)+' were kept. Review them in Ownsync: Review clashes.');return}
                    const text={'restored':'Restored after deletion','delete-dropped':'Kept because it changed before deletion',
                        'name-taken':'Kept separately because the name is in use','identity-changed':'File identity changed'};
                    new Notice(text[n.type]+(n.path?' · '+n.path:''));
                },
                durability:e=>this.durability(e)
            },this.settings.createdHere===vaultId && ownerCode?unhex(ownerCode):undefined,
            {attachments:this.attachments,maxBytes:this.settings.maxFileMB*1024*1024},version);
            const stop=engine.stop.bind(engine);
            const session=Object.assign(engine,{keys,target:{host,vaultId},transport:engine.client.connection,stop:async()=>{
                this.banners?.close();this.banners=undefined;this.screens?.close();this.screens=undefined;this.durability(null);
                this.extensions.length=0;this.app.workspace.updateOptions();
                try{await stop()}finally{await store.close()}
            }});
            if(this.lifetime.signal.aborted){await session.stop();throw Error('Session stopped')}
            if(moving){
                try{
                    const reader=moveReader!,files=new Files(this.app);
                    const dir=this.manifest.dir??this.app.vault.configDir+'/plugins/'+this.manifest.id;
                    const readFile=(path:string)=>files.read(path);
                    const show=(message:string)=>{new Notice(message,0)};
                    const signal=this.lifetime.signal;
                    const moved=await moveScreen(this.app,reader.moveExplanation,async budget=>{
                        const {records}=await fetchRecords(host,keys.vaultId,signal);
                        await keys.verifyMembershipForMove(records);
                        signal.throwIfAborted();
                        return reader.move(this.app,dir,host,vaultId,keys,clientDB,engine.client.codec,
                            readFile,show,async n=>{
                                const record=await keys.recordForMove(n,records);
                                if(!record)throw Error('Missing verified membership record for this move.');
                                return record;
                            },signal,budget);
                    },signal,async budget=>{
                        const location=await reader.backupLocalWork(this.app,dir,vaultId,keys,engine.client.codec,readFile,show,signal,budget);
                        return 'Verified backup saved in '+location+'.';
                    },engine.client.codec.allowance.bytes);
                    if(!moved||this.lifetime.signal.aborted)throw Error('Move this vault to resume sync.');
                    await keys.resumeDeferredRecovery();
                    if(stagedRing!==undefined)ports.saveRing(stagedRing);
                    await store.commit(new Map([['keys',keys.state]]),[]);
                    stagingMove=false;
                    if(keys.state.nextRecoveryAfter && keys.pendingOffer)
                        new Notice('The replacement recovery kit you saved before the update will activate when its key rotation syncs.',0);
                }catch(e){await session.stop();throw e}
            }
            this.setSession(session);this.screens=new SessionScreens(this.app,session,()=>this.session===session,this.snapshotsOn);
            let started=false;
            this.banners=new ClashBanners(this.app,session,()=>this.session===session,
                ()=>started && (this.status==='synced'||this.status==='daily limit'));
            this.extensions.splice(0,this.extensions.length,session.extension,session.live.extension);
            this.app.workspace.updateOptions();
            try{
                await session.start();
                if(this.session!==session||this.lifetime.signal.aborted)return session;
                started=true;
                this.stopUpgradePaint();
                upgrade.ready=true;
                if(upgrade.progress||this.priorUpgradeReview){this.refreshRibbon();this.refreshStatus()}
                this.banners.layout();
            }catch(e){this.stopUpgradePaint();this.setSession(null);await session.stop();throw e}
            return session;
        }catch(e){await store.close();throw e}
    }
    private warning?:Notice;
    private durability(error:unknown){
        if(error && !this.warning)this.warning=new Notice('Ownsync could not save changes on this device.',0);
        else if(!error){this.warning?.hide();this.warning=undefined}
        this.refreshRibbon();
        this.refreshStatus();
    }
    private statusRead?:{again:boolean};
    private get upgradeStarting(){
        const upgrade=this.upgradeForVault;
        return !!upgrade && !upgrade.ready && !this.startupFailed &&
            (!!upgrade.progress || !!this.priorUpgradeReview);
    }
    private refreshStatus(){
        if(!this.flow)return;
        const running=this.session;
        const read=running && this.flow.redraw && !this.upgradeStarting;
        if(read && this.statusRead){this.statusRead.again=true;return}
        const keys=running?.keys;
        const connection=this.status==='starting'?'connecting':this.status==='not set up'?'offline':this.status;
        const worker=running && ((running.transport?.status??connection)==='offline' && !this.upgradeStarting
            ? 'Offline. Connect to check the sync server.'
            : this.workerReport ?? 'Sync server version unknown.');
        const state:SyncStatusState={connection,
            startupFailed:this.startupFailed,upgrade:this.upgradeForVault?.progress,upgradeAttention:this.priorUpgradeReview,
            upgradeStarting:this.upgradeStarting,worker:worker ?? undefined,
            updates:this.updateViews(),
            localSaveFailed:!!this.warning,waiting:[],missingFiles:0,unsavedOffers:0,oldDevices:[...this.refusedDevices].map(name=>({name,lastSeenLabel:''})),
            devices:(keys?.state.head?.members??[]).map(m=>({id:hex(m.id),here:true,name:hex(m.id)===hex(keys!.me.id)?this.deviceName+' (this device)':this.deviceNames.get(shortId(m.id))||'Device '+shortId(m.id)}))};
        if(!running||!read){this.flow.update(state);return}
        const pass=this.statusRead={again:false},panel=this.panel;
        const current=()=>!pass.again&&this.session===running&&this.panel===panel&&this.flow.redraw&&!this.upgradeStarting;
        void (async()=>{
            state.unsavedOffers=(await running.typingOffers()).length;
            if(!current())return;
            state.waiting=running.localWaiting();
            for(const id of await running.client.itemIds(true)){
                if(!current())return;
                const diskStatus=await running.client.itemStatus(id);
                if(diskStatus==='too large for this device'){
                    const name=running.pathOf(id)||'';
                    if(this.attachments || name.toLowerCase().endsWith('.md') || await running.client.itemKind(id)==='note')
                        state.waiting.push({id,name,reason:diskStatus,sinceLabel:''});
                    continue;
                }
                const observation=await running.review(id);
                if(observation.missing)state.missingFiles++;
                const reason=await running.client.waitingReason(id,observation.state);
                if(reason)state.waiting.push({id,name:running.pathOf(id)||observation.state.base.path||observation.state.previousPath||id,reason,sinceLabel:''});
            }
            if(current())this.flow.update(state);
        })().catch(()=>{
            if(current())this.flow.update(state.upgrade?.phase==='attention'||state.upgradeAttention ? state : undefined);
        }).finally(()=>{
            this.statusRead=undefined;if(pass.again)this.refreshStatus();
        });

    }
	private async saveConnection(host: string, vaultId: string): Promise<void> {
		if (this.settings.host !== host || this.settings.vaultId !== vaultId) {
			this.deviceNames.clear(); this.leftDevices.clear(); this.refusedDevices.clear(); this.sentNames = "";
			this.unidentifiedUpdateAt = undefined;
		}
		this.settings = { ...this.settings, host, vaultId, createdHere: this.settings.createdHere === vaultId ? vaultId : "" };
		await this.saveData(this.settings);
		this.refreshSettingsDefinitions();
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

    private async privateCopies(keys:VaultKeys,prefix:string,leaving=false){
        const drafts=new TypingStore(prefix+'-typing',indexedDB,error=>this.durability(error));
        const db=new ClientDatabase(prefix);
        try{
            const rows:PrivateCopy[]=[];
            for(const draft of await drafts.savedCopies()){
                const name=draft.item&&this.session?.pathOf(draft.item);
                rows.push({name:name||'Typing copy',text:draft.text});
            }
            if(leaving){
                const budget=new OpenBudget(OWNSYNC_OPEN_BYTES);
                const kept=VaultClient.keptReview(this.settings.host,keys,db,budget,this.lifetime.signal);
                let retainedBytes=0;
                for(const {item,seq} of await kept.deliveries()){
                    this.lifetime.signal.throwIfAborted();
                    const name='Kept delivery '+seq+' · '+item;
                    try{
                        const {content}=await kept.recover(item,seq);
                        if(typeof content!=='string'){
                            rows.push({name,detail:'This kept delivery has no note text to copy.'});
                        }else if(retainedBytes+2*content.length>budget.bytes){
                            rows.push({name,detail:'The text could not be included within this device’s review memory limit. Cancel to keep the delivery.'});
                        }else{
                            retainedBytes+=2*content.length;
                            rows.push({name,text:content});
                        }
                    }catch{
                        rows.push({name,detail:'The content could not be recovered for this review. Cancel to keep the delivery.'});
                    }
                }
            }
            if(keys.state.removed){
                await exportRemovedNotes(this.app,keys,db,async(path,text)=>{
                    const file=this.app.vault.getFileByPath(path);
                    if(!file || await this.app.vault.read(file)!==text)rows.push({name:path,text});
                });
            }
            return rows;
        }finally{await drafts.close();await db.close()}
    }

    private removedReview?:Promise<void>;
    removedOptions(){
        return this.removedReview??=this.showRemoved().finally(()=>{this.removedReview=undefined});
    }
    private async showRemoved(){
        const s=this.session;
        if(!s?.keys.state.removed)return;
        try{
            await s.drainWrites();
            const prefix=this.identityName(this.settings.vaultId)+':'+hex(s.keys.me.id);
            if(!Platform.isDesktopApp){
                const rows=await this.privateCopies(s.keys,prefix);
                if(this.session===s)await reviewPrivateCopies(this.app,rows,false,true,this.lifetime.signal);
                return;
            }
            await showRemovedDevice(this.app,s.keys,async()=>{
                const folder=newUnsentExportFolder(),signal=this.lifetime.signal;
                if(!await confirmUnsentExport(this.app,signal,folder+'/verified') || this.session!==s || signal.aborted)return;
                const target=mobileBackup(this.app.vault.adapter,undefined,undefined,folder);
                const db=new ClientDatabase(prefix);
                try{
                    const location=await writePrivateExport(target,()=>{
                        signal.throwIfAborted();
                        if(this.session!==s)throw Error('Vault changed during export');
                    },async save=>{
                        const write=(name:string,text:string)=>{
                            const safe=sanitizeExportName(name.split('/').pop()!);
                            const file=crypto.randomUUID()+'/'+(safe.toLowerCase().endsWith('.md')?'Note '+safe:'Note.md');
                            return save(file,new TextEncoder().encode(text));
                        };
                        await exportRemovedNotes(this.app,s.keys,db,write);
                        for(const row of await s.savedTypingCopies())await write('Typing copy.md',row.text);
                    });
                    new Notice('Saved unsent notes to '+location+' inside this vault.');
                }
                finally{await db.close()}
            });
        }catch(error){this.problem('Saving unsent notes',error)}
    }

    private async leaveSession(report?:VaultTarget){
        const {vaultId}=this.settings;
        this.requireLeaveVaultId(vaultId);
        const session=this.session,name=this.identityName(vaultId);
        const hasRing=this.hasKey();
        const databases=await indexedDB.databases();
        const installed=session?.keys.state??(databases.some(db=>db.name===name)?await identityIn(name):undefined);
        if(!installed && await this.legacyLeave(vaultId)==='unfinished')throw Error(UNFINISHED_MOVE);
        const prefix=installed?name+':'+hex(installed.me.id):'';
        if(installed && !hasRing && databases.some(db=>db.name===prefix || db.name===prefix+'-typing'))
            throw Error('This device has no key for the vault.');
        await session?.drainWrites();
        await session?.typingOffers();
        await this.stopSession();
        try{
            await session?.drainWrites();
            if(this.lifetime.signal.aborted)return;
            if(installed && hasRing){
                const store=new IdbStore(name);
                let keys:VaultKeys;
                try{
                    keys=session?.keys??await VaultKeys.open(vaultId,{...this.ports(store,vaultId),load:async()=>installed});
                }
                finally{await store.close()}
                const copies=await this.privateCopies(keys,prefix,true);
                if(copies.length && !await reviewPrivateCopies(this.app,copies,true,!!keys.state.removed&&!Platform.isDesktopApp,this.lifetime.signal)){
                    if(!this.lifetime.signal.aborted)await this.restartSession();
                    return;
                }
                if(this.lifetime.signal.aborted)return;
                if(report){
                    const pending=await keys.leaveReport(report.host);
                    if(pending)this.savePendingLeaves([...this.pendingLeaves().filter(p=>p.proof!==pending.proof),pending]);
                }
                const legacy=await this.legacyLeave(vaultId);
                if(legacy==='unfinished')throw Error(UNFINISHED_MOVE);
                if(legacy==='moved')await IdbStore.erase('ownsync:'+vaultId);
                if(legacy==='other')say(OTHER_IDENTITY);
                await IdbStore.erase(prefix+'-typing');
                await IdbStore.erase(prefix);
            }
            // Keep the engine identity until the ring is gone so a preserved legacy identity
            // cannot make an interrupted Leave look like a move that still has its key.
            if(hasRing){
                this.app.secretStorage.setSecret(this.ringId(vaultId),'');
                if(this.hasKey())throw Error('Could not clear the vault key.');
            }
            if(installed)await IdbStore.erase(name);
            this.app.secretStorage.setSecret("ownsync-owner-code","");
            this.app.saveLocalStorage(this.updateDismissalKey,null);
            this.recentProblems=[];
            const settings=this.settings;
            try{await this.saveConnection(settings.host,'')}
            catch(error){this.settings=settings;throw error}
            if(report)void this.retryLeaveReports();
        }catch(error){
            if(!this.lifetime.signal.aborted)await this.restartSession();
            throw error;
        }
    }

    private pendingLeaves(): PendingLeave[] {
		try {
			const raw: unknown = JSON.parse(this.app.secretStorage.getSecret(PENDING_LEAVES) || "[]");
			if (!Array.isArray(raw)) return [];
			return raw.filter((report: unknown): report is PendingLeave =>
				report !== null && typeof report === "object" &&
				"host" in report && typeof report.host === "string" &&
				"vaultId" in report && typeof report.vaultId === "string" &&
				"device" in report && typeof report.device === "string" &&
				"proof" in report && typeof report.proof === "string");
		} catch { return []; }
	}

	private savePendingLeaves(reports: PendingLeave[]): void {
		const value=reports.length?JSON.stringify(reports):"";
		this.app.secretStorage.setSecret(PENDING_LEAVES,value);
		if((this.app.secretStorage.getSecret(PENDING_LEAVES)??"")!==value)throw Error("Could not save the signed leave report");
	}

	private async isCurrentInstallation(report: PendingLeave): Promise<boolean> {
		const {host, vaultId} = this.vaultTarget();
		if (!vaultId || host !== report.host || hex(await vaultIdOf(vaultId)) !== report.vaultId) return false;
		const matches = (id: Uint8Array) => hex(id.subarray(0, SHORT_ID_BYTES)) === report.device;
		if (this.session) return matches(this.session.keys.me.id);
		try {
			const state = await identityIn(this.identityName(vaultId));
			return state ? matches(state.me.id) : this.hasKey();
		} catch { return true; }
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
		const res = await requestUrl({ url: `${target.host}/vault/${workerVaultId}/delete`, method: "POST", body: token.buffer.slice(token.byteOffset, token.byteOffset + token.byteLength), throw: false }).catch(() => null);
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
			const store = new IdbStore(this.identityName(vaultId)), ports = this.ports(store, vaultId);
			const prior = ports.loadRing();
			try {
				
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
            this.app.secretStorage.setSecret("ownsync-owner-code",ownerCode||"");
			await this.saveConnection(host, vaultId);
		});
		if (pin && this.lifetime.signal.aborted) throw new Error("This pairing attempt is no longer current.");
	}

	private get statusText() {
		return this.ribbonStatus.text;
	}

	private get ribbonStatus() {
		const progress = this.upgradeForVault?.progress ?? this.priorUpgradeReview;
		if (this.warning) return {icon:"circle-alert",text:"Changes could not be saved"};
		if (this.startupFailed) return {icon:"circle-alert",text:"Sync could not start"};
		if (progress && progress.phase !== "verified" &&
			(this.status === "starting" || this.status === "connecting" || this.status === "catching up" || this.status === "synced")) {
			const {icon,title} = upgradeStatus(progress,false);
			return {icon,text:title};
		}
		if (this.upgradeStarting && this.status === "synced") return {icon:STATUS_ICON["catching up"],text:"Catching up…"};
		return {icon:STATUS_ICON[this.status],text:STATUS_TEXT[this.status] ?? this.status};
	}

	private refreshRibbon() {
		if (!this.ribbonEl) return;
		const {icon,text} = this.ribbonStatus;
		setIcon(this.ribbonEl, icon);
		this.ribbonEl.setAttribute("aria-label", `Ownsync: ${text}`);
	}

	describe(problems = this.recentProblems): string {
		return [`Ownsync: ${this.statusText}`, ...Array.from(this.refusedDevices, id => this.peerWarning(id)), ...problems.slice(-5)].join("\n");
	}

	/** What a bug report may carry: no vault ID, server, device IDs, keys, or note names. */
	diagnostics(): string {
		const os = deviceOS() || "other";
		const devices = this.session?.keys.state.head?.members.filter(member => !this.leftDevices.has(shortId(member.id))).length;
		const upgrade = this.upgradeForVault?.progress ?? this.priorUpgradeReview;
		return [
			`Ownsync ${this.manifest.version}`,
			`Obsidian API ${apiVersion}`,
			`Platform: ${Platform.isMobile ? "mobile" : "desktop"}, ${os}`,
			`Status: ${this.statusText}`,
			...(upgrade ? [`Local upgrade: ${upgrade.phase}, ${upgrade.checked} checked, ${upgrade.pending} with pending work at startup, ${upgrade.issues} unresolved`] : []),
			`Attachments: ${this.settings.attachments ? "on" : "off"}`,
			...(devices === undefined ? [] : [`Devices: ${devices}`]),
			`Recent problems (details removed): ${this.problems.length ? "" : "none"}`,
			...this.problems.slice(-5).map((p) => `- ${redactProblem(p)}`),
		].join("\n");
	}

	showDiagnostics(): void {
		const report = this.diagnostics();
		const modal = new Modal(this.app);
		modal.titleEl.setText("Diagnostics");
		modal.contentEl.createEl("p", { text: "Nothing here names your vault, Worker, devices or notes. Read it, then copy it into your report." });
		selectableText(modal.contentEl, "Diagnostics report", report, 10);
		modal.open();
	}

	private setStatus(status: State): void {
		const changed = status !== this.status;
		this.status = status;
		if (changed && status === "offline" && this.session && this.localUpgrade?.progress) {
			this.namesReconnect = true;
			this.sentNames = "";
			this.namesRead = undefined;
			this.workerReport = undefined;
			this.session.rememberWorkerVersion(undefined);
		}
		if (status === "synced" && this.namesReconnect) {
			this.namesReconnect = false;
			this.sentNames = "";
		}
		this.refreshRibbon();
		this.onStatusChange?.();
		this.refreshStatus();
		if(changed)this.banners?.refresh();
		if(status==='synced' && changed){this.app.secretStorage.setSecret("ownsync-owner-code","");void this.reportNames().catch(()=>{})}
        if (!changed) return; // problems call this again in the same state: tell once per change
		if (status === "update needed" || this.updateNotice) this.offerUpdates();
		if(status==="removed")void this.removedOptions();
		if (status === "unauthorized") say("Ownsync: the Worker rejected this vault's key. Pair this device again from one that syncs.", 15000);
		if (status === "needs owner code") say("Ownsync: the Worker refused this vault's code: it was already used or has expired. Use Settings → Ownsync → Leave this vault, then connect again with a new code from your Worker's dashboard.", 15000);
		if (status === "deleted") say("Ownsync: This vault was deleted from the Worker. Your notes stay on this device. Use Leave this vault, then set up again.", 15000);
	}

	// Both reporters keep their own dedupe key in recentProblems; the Notice differs: transient and
	// one-at-a-time for problems, sticky (never auto-hides) for alerts about the vault's devices.
	private report(line: string, sticky: boolean): void {
		if (sticky) {
			console.warn("[ownsync]", line);
			new Notice(`Ownsync: ${line}`, 0);
		} else {
			console.error("[ownsync]", line);
			if (!this.problems.includes(line)) say(`Ownsync: ${line}`, 10000);
		}
		this.recentProblems = [...this.recentProblems.filter((p) => p !== line), line].slice(-20);
		this.setStatus(this.status);
	}

	// One note failing must not stop the rest, but the user must be able to find out.
	private problem(what: string, err: unknown): void {
		this.report(`${what}: ${err instanceof Error ? err.message : String(err)}`, false);
	}

	clearProblems(): void {
		if (!this.problems.length) return;
		if (this.unidentifiedUpdateAt !== undefined) {
			this.saveUpdateStorage(this.updateDismissalKey, this.unidentifiedUpdateAt);
			this.unidentifiedUpdateAt = undefined;
		}
		this.recentProblems = [];
		this.setStatus(this.status);
	}

	// About the vault's devices: stays on screen until dismissed.
	private alert(message: string): void {
		this.report(message, true);
	}
}
